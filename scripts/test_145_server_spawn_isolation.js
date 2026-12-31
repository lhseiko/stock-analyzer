'use strict';

/**
 * 第145条 · 测试隔离守卫
 * 1) 静态守卫：递归扫描 scripts/test*.js（排除 scripts/archive/ 与本文件），
 *    以“调用点级”解析识别启动顶层 server.js 的 spawn/spawnSync/execFile/execFileSync，
 *    要求每个调用点的 env 显式包含 SA_NO_MUSE_HELPER: '1' 且 SA_NO_SERVER_MARKERS: '1'；
 *    4 个已知目标必须全部命中，命中数不等于 4 硬失败，防止零命中假通过。
 * 2) 双键纯函数单测：lib/serverMarkers.js 的 4 组合。
 * 3) 行为守卫：启动前/后快照两标记、helper.lock、bridge.log、supervisor.log，
 *    在真实 ROOT 以临时端口 + 临时 SA_DB_PATH 启动 server.js（仅 5 项隔离 env），
 *    等待 /api/health 后结束本次子进程；窗口内变化按 3005/既有 helper 归因，不删不杀生产态。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS_DIR = path.join(ROOT, 'scripts');
const SELF = path.resolve(__filename);
const TARGET_RELS = [
  'scripts/test_137_exam_p05.js',
  'scripts/test_progress_board.js',
  'scripts/test_runtime_bug_ledger.js',
  'scripts/test_api_smoke.js'
];
const TARGET_SET = new Set(TARGET_RELS.map((s) => s.replace(/\\/g, '/')));
const MO_MUSE = 'SA_NO_MUSE_HELPER';
const MO_MARKERS = 'SA_NO_SERVER_MARKERS';

let passed = 0;
const failures = [];
function check(cond, label, detail) {
  if (cond) { passed += 1; console.log('  ✓ ' + label); }
  else { failures.push({ label, detail: detail || null }); console.log('  ✗ ' + label + (detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); }
}

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------- JS 轻量解析（去注释 + 字符串感知 + 绑定/调用点/对象属性） ----------

function stripComments(src) {
  let out = '';
  let i = 0;
  let st = 'code';
  let quote = '';
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (st === 'code') {
      if (c === '/' && n === '/') { st = 'line'; out += '  '; i += 2; continue; }
      if (c === '/' && n === '*') { st = 'block'; out += '  '; i += 2; continue; }
      if (c === '\'' || c === '"' || c === '`') { st = 'str'; quote = c; out += c; i += 1; continue; }
      out += c; i += 1; continue;
    }
    if (st === 'line') {
      if (c === '\n') { st = 'code'; out += '\n'; } else out += (c === '\r' ? '\r' : ' ');
      i += 1; continue;
    }
    if (st === 'block') {
      if (c === '*' && n === '/') { st = 'code'; out += '  '; i += 2; continue; }
      out += (c === '\n' ? '\n' : (c === '\r' ? '\r' : ' ')); i += 1; continue;
    }
    // string / template
    out += c;
    if (c === '\\') { if (i + 1 < src.length) { out += src[i + 1]; i += 2; continue; } }
    if (c === quote) { st = 'code'; quote = ''; }
    i += 1;
  }
  return out;
}

function skipString(src, i) {
  const q = src[i];
  i += 1;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === q) return i + 1;
    i += 1;
  }
  return i;
}

function readExprUntilSemicolon(src, start) {
  let i = start;
  let depth = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '\'' || c === '"' || c === '`') { i = skipString(src, i); continue; }
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth -= 1; }
    else if (c === ';' && depth === 0) break;
    else if (c === '\n' && depth === 0) {
      // 无分号简单绑定可跨行：若下一非空行以 . 或 (, {, [, +, ? : 开头继续
      const rest = src.slice(i + 1);
      const m = /^\s*([^\n]*)/.exec(rest);
      const nxt = m ? m[1].trim() : '';
      if (!nxt || !/^[.(\[{+?:]/.test(nxt)) break;
    }
    i += 1;
  }
  return src.slice(start, i).trim();
}

function extractBindings(src) {
  const map = new Map();
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g;
  let m;
  while ((m = re.exec(src))) {
    const start = re.lastIndex;
    const expr = readExprUntilSemicolon(src, start);
    if (expr) map.set(m[1], expr);
    re.lastIndex = Math.max(start, re.lastIndex);
  }
  return map;
}

function stripOuterParens(s) {
  let t = String(s || '').trim();
  while (t.startsWith('(') && t.endsWith(')')) {
    // 确认最外层括号确实配对
    let depth = 0; let ok = true;
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (c === '\'' || c === '"' || c === '`') { i = skipString(t, i) - 1; continue; }
      if (c === '(') depth += 1;
      else if (c === ')') { depth -= 1; if (depth === 0 && i < t.length - 1) { ok = false; break; } }
    }
    if (!ok) break;
    t = t.slice(1, -1).trim();
  }
  return t;
}

function unquoteLiteral(s) {
  const t = String(s || '').trim();
  if (t.length >= 2 && ((t[0] === '\'' && t[t.length - 1] === '\'') || (t[0] === '"' && t[t.length - 1] === '"'))) {
    return t.slice(1, -1).replace(/\\(['"\\])/g, '$1');
  }
  if (t.length >= 2 && t[0] === '`' && t[t.length - 1] === '`' && !/\$\{/.test(t)) {
    return t.slice(1, -1).replace(/\\(['"\\`])/g, '$1');
  }
  return null;
}

function splitTopLevel(s, sep) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '\'' || c === '"' || c === '`') {
      const j = skipString(s, i);
      cur += s.slice(i, j);
      i = j; continue;
    }
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    if (c === sep && depth === 0) { parts.push(cur.trim()); cur = ''; i += 1; continue; }
    cur += c; i += 1;
  }
  if (cur.trim() || parts.length) parts.push(cur.trim());
  return parts;
}

function parseCallArgs(src, openPos) {
  // openPos 指向 '('
  let i = openPos + 1;
  let depth = 1;
  let start = i;
  const args = [];
  while (i < src.length) {
    const c = src[i];
    if (c === '\'' || c === '"' || c === '`') { i = skipString(src, i); continue; }
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) {
        const piece = src.slice(start, i).trim();
        if (piece || args.length) args.push(piece);
        return { args, end: i + 1 };
      }
    } else if (c === ',' && depth === 1) {
      args.push(src.slice(start, i).trim());
      start = i + 1;
    }
    i += 1;
  }
  return { args, end: i };
}

function findSpawnCalls(src) {
  const calls = [];
  const re = /(?:^|[^\w$])(?:[A-Za-z_$][\w$]*\s*\.\s*)?(spawn|spawnSync|execFile|execFileSync)\s*\(/g;
  let m;
  while ((m = re.exec(src))) {
    const name = m[1];
    const openPos = m.index + m[0].lastIndexOf('(');
    // 跳过函数声明/对象方法定义（形参列表后紧跟 {）
    const before = src.slice(Math.max(0, openPos - 40), openPos);
    if (/(?:^|\W)(?:function|async\s+function)\s+[A-Za-z_$][\w$]*\s*$/.test(before) || /(?:^|\W)function\s*$/.test(before)) continue;
    const argRes = parseCallArgs(src, openPos);
    const tail = src.slice(argRes.end).replace(/^\s+/, '');
    if (/^\{/.test(tail)) continue; // 函数声明/对象方法定义
    let line = 1;
    for (let p = 0; p < m.index; p++) if (src[p] === '\n') line += 1;
    calls.push({ name, line, openPos, args: argRes.args });
    re.lastIndex = Math.max(re.lastIndex, argRes.end);
  }
  return calls;
}

function normalizeParts(parts) {
  const out = [];
  for (const p of parts) {
    for (const seg of String(p).split(/[\\/]+/)) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (out.length && out[out.length - 1] !== '..') out.pop();
        else out.push('..');
      } else out.push(seg);
    }
  }
  return out;
}

function resolvePathParts(expr, bindings, depth) {
  const d = depth || 0;
  if (d > 12) return null;
  let t = stripOuterParens(expr);
  if (!t) return null;
  const lit = unquoteLiteral(t);
  if (lit !== null) return normalizeParts([lit]);
  if (/^[A-Za-z_$][\w$]*$/.test(t)) {
    if (t === '__dirname') return ['<scripts>'];
    if (t === 'ROOT') return []; // 本文件/测试内 ROOT 均指项目根
    if (bindings.has(t)) return resolvePathParts(bindings.get(t), bindings, d + 1);
    return null;
  }
  const m = /^(?:(?:path\.)?(?:posix\.)?(join|resolve)|require\(\s*['"]path['"]\s*\)\.(join|resolve))\s*\(/.exec(t);
  if (m) {
    const open = t.indexOf('(', m.index);
    const argRes = parseCallArgs(t, open);
    if (argRes.end !== t.length) return null;
    const parts = [];
    for (const a of argRes.args) {
      const sub = resolvePathParts(a, bindings, d + 1);
      if (sub === null) return null;
      parts.push(...sub);
    }
    return normalizeParts(parts);
  }
  return null;
}

function resolveNodeExec(expr, bindings, depth) {
  const d = depth || 0;
  if (d > 12) return false;
  const t = stripOuterParens(expr);
  if (t === 'process.execPath') return true;
  const lit = unquoteLiteral(t);
  if (lit !== null) return /^node(\.exe)?$/i.test(lit.trim());
  if (/^[A-Za-z_$][\w$]*$/.test(t) && bindings.has(t)) return resolveNodeExec(bindings.get(t), bindings, d + 1);
  return false;
}

function extractObjectProps(objText) {
  let t = stripOuterParens(objText);
  if (!t.startsWith('{') || !t.endsWith('}')) return null;
  const inner = t.slice(1, -1);
  const segs = splitTopLevel(inner, ',');
  const props = new Map();
  for (const seg of segs) {
    if (!seg.trim()) continue;
    const s = seg.trim();
    // 找顶层冒号
    let idx = -1; let depth = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '\'' || c === '"' || c === '`') { i = skipString(s, i) - 1; continue; }
      if (c === '(' || c === '[' || c === '{') depth += 1;
      else if (c === ')' || c === ']' || c === '}') depth -= 1;
      else if (c === ':' && depth === 0) { idx = i; break; }
    }
    if (idx < 0) {
      if (/^[A-Za-z_$][\w$]*$/.test(s)) props.set(s, s);
      else if (/^\.\.\./.test(s)) props.set('...' + s.slice(3).trim(), s.slice(3).trim());
      continue;
    }
    let key = s.slice(0, idx).trim();
    const kLit = unquoteLiteral(key);
    if (kLit !== null) key = kLit;
    const val = s.slice(idx + 1).trim();
    if (/^\.\.\./.test(key)) props.set('...' + key.slice(3).trim(), val);
    else props.set(key, val);
  }
  return props;
}

function resolveEnvExpr(optionsExpr, bindings, depth) {
  const d = depth || 0;
  if (d > 10) return null;
  const t = stripOuterParens(optionsExpr);
  if (!t) return null;
  let expr = t;
  if (/^[A-Za-z_$][\w$]*$/.test(t)) {
    if (!bindings.has(t)) return null;
    expr = stripOuterParens(bindings.get(t));
  }
  const props = extractObjectProps(expr);
  if (!props) return null;
  if (props.has('env')) {
    const ev = props.get('env');
    const evT = stripOuterParens(ev);
    if (/^[A-Za-z_$][\w$]*$/.test(evT)) {
      if (!bindings.has(evT)) return null;
      return stripOuterParens(bindings.get(evT));
    }
    return evT;
  }
  // 支持 options 是变量且其对象内部含 env；已处理。若 Object.assign({...},...)? 暂不需要。
  return null;
}

function hasExplicitKey1(envText, key) {
  if (!envText) return false;
  const re = new RegExp('([\'"]?)' + key + '\\1\\s*:\\s*([\'"])1\\2');
  return re.test(envText);
}

function analyzeSource(fileAbs, rawSrc) {
  const src = stripComments(rawSrc);
  const bindings = extractBindings(src);
  const rel = path.relative(ROOT, fileAbs).replace(/\\/g, '/');
  const calls = findSpawnCalls(src);
  const hits = [];
  for (const call of calls) {
    if (!call.args || call.args.length < 2) continue;
    const isNode = resolveNodeExec(call.args[0], bindings, 0);
    if (!isNode) continue;
    const arg1 = stripOuterParens(call.args[1]);
    let arrExpr = arg1;
    if (/^[A-Za-z_$][\w$]*$/.test(arg1) && bindings.has(arg1)) arrExpr = stripOuterParens(bindings.get(arg1));
    let elems = null;
    if (arrExpr.startsWith('[') && arrExpr.endsWith(']')) {
      elems = splitTopLevel(arrExpr.slice(1, -1), ',');
    }
    if (!elems || !elems.length) continue;
    let targetsServer = false;
    for (const el of elems) {
      const parts = resolvePathParts(el, bindings, 0);
      if (parts && parts.length === 1 && parts[0] === 'server.js') { targetsServer = true; break; }
    }
    if (!targetsServer) continue;
    const optionsExpr = call.args[2] || '';
    const envText = optionsExpr ? resolveEnvExpr(optionsExpr, bindings, 0) : null;
    const hasMuse = hasExplicitKey1(envText, MO_MUSE);
    const hasMarkers = hasExplicitKey1(envText, MO_MARKERS);
    const reasons = [];
    if (!optionsExpr) reasons.push('缺少 options/env');
    else if (!envText) reasons.push('无法解析 env 构造（需内联对象/Object.assign/同文件变量）');
    else {
      if (!hasMuse) reasons.push('env 缺 SA_NO_MUSE_HELPER: \'1\'');
      if (!hasMarkers) reasons.push('env 缺 SA_NO_SERVER_MARKERS: \'1\'');
    }
    hits.push({
      file: rel, line: call.line, fn: call.name,
      ok: reasons.length === 0, reasons,
      hasMuse, hasMarkers
    });
  }
  return hits;
}

function analyzeFile(fileAbs) {
  return analyzeSource(fileAbs, fs.readFileSync(fileAbs, 'utf8'));
}

function walkTestFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
    if (ent.isDirectory()) {
      if (/^archive$/i.test(ent.name)) continue;
      out.push(...walkTestFiles(abs));
    } else if (/^test.*\.js$/i.test(ent.name)) {
      if (path.resolve(abs) === SELF) continue;
      out.push(rel);
    }
  }
  return out;
}

// ---------- 静态守卫 ----------

function runStaticGuard() {
  console.log('\n=== S3-a 静态守卫（调用点级） ===');
  const files = walkTestFiles(SCRIPTS_DIR);
  const allHits = [];
  for (const rel of files) {
    const hits = analyzeFile(path.join(ROOT, rel));
    for (const h of hits) allHits.push(h);
  }
  const hitCounts = new Map();
  for (const h of allHits) hitCounts.set(h.file, (hitCounts.get(h.file) || 0) + 1);
  console.log('  扫描 scripts/test*.js（排除 archive）文件数：' + files.length);
  console.log('  命中调用点：' + allHits.length + ' 个 → ' + allHits.map((h) => h.file + ':' + h.line).join(', '));
  check(allHits.length === 4, '命中调用点总数必须 === 4（防止零命中/多命中假通过）', '实际=' + allHits.length);
  for (const t of TARGET_RELS) {
    const h = allHits.filter((x) => x.file === t);
    check(h.length >= 1, '目标命中：' + t, 'hits=' + h.length);
  }
  const actualFiles = Array.from(new Set(allHits.map((h) => h.file))).sort();
  const expectedFiles = Array.from(TARGET_SET).sort();
  check(JSON.stringify(actualFiles) === JSON.stringify(expectedFiles), '命中文件集合严格等于 4 个目标', { actualFiles, expectedFiles });
  for (const h of allHits) {
    check(h.ok, '调用点 env 显式含双键：' + h.file + ':' + h.line, h.reasons);
  }
  // test_142 零命中
  const test142 = 'scripts/test_142_helper_supervisor.js';
  const h142 = analyzeFile(path.join(ROOT, test142));
  check(h142.length === 0, 'test_142_helper_supervisor.js 零命中', h142);
  // 生产包装不在扫描范围
  check(!files.includes('scripts/start_server.js') && !files.includes('scripts/launch_hidden.js'), '扫描范围不含生产包装（start_server.js / launch_hidden.js）');
  check(!files.some((f) => /\.vbs$/i.test(f)), '扫描范围不含 .vbs 生产启动脚本');
  // 临时夹具正反例
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa145-static-'));
  try {
    const badSrc = [
      'const path = require("path");',
      'const { spawn } = require("child_process");',
      'const ROOT = path.join(__dirname, "..");',
      'spawn(process.execPath, [path.join(ROOT, "server.js")], { cwd: ROOT, env: Object.assign({}, process.env, { PORT: "12345" }) });',
      ''
    ].join('\n');
    const goodSrc = [
      'const path = require("path");',
      'const NODE = process.execPath;',
      'const SERVER = path.join(__dirname, "..", "server.js");',
      'const { spawn } = require("child_process");',
      'const env = Object.assign({}, process.env, { PORT: "12345", SA_NO_MUSE_HELPER: "1", SA_NO_SERVER_MARKERS: "1" });',
      'spawn(NODE, [SERVER], { cwd: __dirname, env });',
      ''
    ].join('\n');
    const badFile = path.join(tmp, 'bad_fixture.js');
    const goodFile = path.join(tmp, 'good_fixture.js');
    fs.writeFileSync(badFile, badSrc, 'utf8');
    fs.writeFileSync(goodFile, goodSrc, 'utf8');
    const badHits = analyzeFile(badFile);
    const goodHits = analyzeFile(goodFile);
    check(badHits.length === 1 && badHits[0].ok === false && badHits[0].reasons.some((r) => /SA_NO_MUSE_HELPER/.test(r)) && badHits[0].reasons.some((r) => /SA_NO_SERVER_MARKERS/.test(r)),
      '缺开关夹具必须命中并报错（双键均缺失）', badHits);
    check(goodHits.length === 1 && goodHits[0].ok === true, '双键齐全夹具必须命中并通过', goodHits);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
  return allHits;
}

// ---------- 双键纯函数单测 ----------

function runMarkerUnitTests() {
  console.log('\n=== S1 双键纯函数 4 组合 ===');
  const { shouldWriteServerMarkers } = require('../lib/serverMarkers');
  const cases = [
    { name: '{}（生产默认）', env: {}, expect: true },
    { name: '仅 SA_NO_SERVER_MARKERS=1（单键继承）', env: { SA_NO_SERVER_MARKERS: '1' }, expect: true },
    { name: '仅 SA_NO_MUSE_HELPER=1（单键）', env: { SA_NO_MUSE_HELPER: '1' }, expect: true },
    { name: '双键均为 1（测试隔离）', env: { SA_NO_SERVER_MARKERS: '1', SA_NO_MUSE_HELPER: '1' }, expect: false }
  ];
  for (const c of cases) {
    const got = shouldWriteServerMarkers(c.env);
    check(got === c.expect, 'shouldWriteServerMarkers(' + c.name + ') === ' + c.expect, 'got=' + got);
  }
  check(shouldWriteServerMarkers({ SA_NO_SERVER_MARKERS: '0', SA_NO_MUSE_HELPER: '1' }) === true, '非字符串 1 不触发跳过');
  check(shouldWriteServerMarkers(null) === true, 'env 为空仍写标记');
}

// ---------- 行为守卫 ----------

function fileSnapshot(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return { path: rel, exists: false };
  const st = fs.statSync(abs);
  const buf = fs.readFileSync(abs);
  return { path: rel, exists: true, size: st.size, mtime_ms: st.mtimeMs, mtime: st.mtime.toISOString(), sha256: sha256(buf) };
}

function readLock() {
  const abs = path.join(ROOT, 'relay', 'muse-bridge', 'helper.lock');
  if (!fs.existsSync(abs)) return { exists: false, raw: null, obj: null };
  const raw = fs.readFileSync(abs, 'utf8');
  let obj = null;
  try { obj = JSON.parse(raw); } catch (_) { obj = null; }
  return { exists: true, raw, obj };
}

function findListenPid(port) {
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    const lines = out.split(/\r?\n/);
    for (const ln of lines) {
      if (!/LISTENING/i.test(ln)) continue;
      const cols = ln.trim().split(/\s+/);
      const local = cols[1] || '';
      if (!local.endsWith(':' + port)) continue;
      const pid = Number(cols[cols.length - 1]);
      if (Number.isFinite(pid) && pid > 0) return pid;
    }
  } catch (_) {}
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = require('net').createServer();
    srv.unref();
    srv.on('error', (e) => reject(e));
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function httpHealth(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function parseLockOf(snapRaw) {
  if (!snapRaw || !snapRaw.exists) return { exists: false, obj: null };
  let obj = null;
  try { obj = JSON.parse(snapRaw.raw); } catch (_) {}
  return { exists: true, obj };
}

function compareMarkers(before, after) {
  const errs = [];
  for (const p of ['data/.server-port', 'data/.server-ready']) {
    const b = before[p]; const a = after[p];
    if (!b.exists && !a.exists) continue;
    if (b.exists !== a.exists) { errs.push(p + ' 存在性变化：' + b.exists + ' → ' + a.exists); continue; }
    if (b.sha256 !== a.sha256 || b.size !== a.size || b.mtime_ms !== a.mtime_ms) {
      errs.push(p + ' 发生变化（hash/mtime/size）：before=' + JSON.stringify(b) + ' after=' + JSON.stringify(a));
    }
  }
  return errs;
}

function summarizeDelta(beforeBuf, afterBuf) {
  if (afterBuf.length >= beforeBuf.length && afterBuf.subarray(0, beforeBuf.length).equals(beforeBuf)) {
    return { prefixPreserved: true, added: afterBuf.subarray(beforeBuf.length).toString('utf8'), addedBytes: afterBuf.length - beforeBuf.length };
  }
  return { prefixPreserved: false, added: afterBuf.toString('utf8'), addedBytes: afterBuf.length };
}

function hasTestTrace(added, testPid, tempPort) {
  const s = String(added || '');
  if (s.includes(String(testPid))) return '出现测试子进程 PID ' + testPid;
  if (new RegExp('(^|[^0-9])' + String(tempPort) + '([^0-9]|$)').test(s)) return '出现测试临时端口 ' + tempPort;
  // ensure_helper_spawned 的 parentPid 指向测试子进程
  const re = /"parentPid"\s*:\s*(\d+)/g;
  let m;
  while ((m = re.exec(s))) { if (Number(m[1]) === Number(testPid)) return 'ensure_helper_spawned 的 parentPid 是测试子进程'; }
  // bridge 行 “pid=<testPid>”
  if (new RegExp('pid\\s*=\\s*' + String(testPid) + '(\\D|$)').test(s)) return '日志出现测试子进程 pid=' + testPid;
  return null;
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve({ stopped: true, alreadyExited: true });
    let done = false;
    const finish = (how) => { if (done) return; done = true; resolve({ stopped: true, how }); };
    const t = setTimeout(() => {
      try {
        if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 8000 });
        else try { process.kill(child.pid, 'SIGKILL'); } catch (_) {}
      } catch (_) {}
      finish('kill_timeout');
    }, 3500);
    child.once('exit', () => { clearTimeout(t); finish('exit'); });
    try { child.kill('SIGTERM'); } catch (_) { clearTimeout(t); finish('kill_error'); }
  });
}

async function runBehaviorGuard() {
  console.log('\n=== S3-b 行为守卫（前后快照 + 归因） ===');
  const filesToSnap = [
    'relay/muse-bridge/bridge.log',
    'relay/muse-bridge/supervisor.log',
    'relay/muse-bridge/helper.lock',
    'data/.server-port',
    'data/.server-ready'
  ];
  const before = {};
  for (const f of filesToSnap) before[f] = fileSnapshot(f);
  const lockBefore = readLock();
  const pid3005Before = findListenPid(3005);
  const report = {
    guard_started_at: new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' '),
    guard_ended_at: null,
    port_3005_pid_before: pid3005Before,
    lock_before: lockBefore.obj ? { pid: lockBefore.obj.pid, parent_pid: lockBefore.obj.parent_pid } : null,
    before,
    child_pid: null,
    temp_port: null,
    health_ok: false,
    external_write_detected: false,
    log_changes: {},
    lock_change: null,
    errors: [],
    warnings: []
  };
  let tmpDir = null;
  let child = null;
  let childPid = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa145-behavior-'));
    const dbPath = path.join(tmpDir, 'guard.db');
    const port = await getFreePort();
    report.temp_port = port;
    const env = Object.assign({}, process.env, {
      PORT: String(port),
      SA_DB_PATH: dbPath,
      SA_NO_MUSE_HELPER: '1',
      SA_NO_SERVER_MARKERS: '1',
      SA_NO_AUTO_OPEN: '1',
      SA_NO_BG_AI: '1',
      SA_NO_SECRETARY_DAEMON: '1'
    });
    child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    childPid = child.pid;
    report.child_pid = childPid;
    let childOut = ''; let childErr = '';
    child.stdout.on('data', (d) => { childOut += d.toString('utf8'); });
    child.stderr.on('data', (d) => { childErr += d.toString('utf8'); });
    let up = false;
    const t0 = Date.now();
    while (Date.now() - t0 < 45000) {
      if (child.exitCode !== null) break;
      if (await httpHealth(port)) { up = true; break; }
      await sleep(300);
    }
    report.health_ok = up;
    check(up, '行为守卫子进程以隔离 env 启动并在 45s 内 /api/health 200（temp port=' + port + ', pid=' + childPid + '）', childErr.slice(-400));
    if (!up) report.child_output_tail = (childOut + '\n' + childErr).slice(-1200);
  } catch (e) {
    report.errors.push('child_launch_error:' + (e && e.message || e));
    check(false, '行为守卫子进程启动异常', e && e.message || e);
  } finally {
    try { await stopChild(child); } catch (_) {}
    // 等待进程退出落盘后再做后快照
    await sleep(300);
    const after = {};
    for (const f of filesToSnap) after[f] = fileSnapshot(f);
    report.after = after;
    report.guard_ended_at = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' ');

    // 1) 两标记必须严格一致
    const markerErrs = compareMarkers(Object.fromEntries(filesToSnap.filter((f) => /^data\//.test(f)).map((f) => [f, before[f]])),
      Object.fromEntries(filesToSnap.filter((f) => /^data\//.test(f)).map((f) => [f, after[f]])));
    for (const e of markerErrs) report.errors.push(e);
    check(markerErrs.length === 0, 'data/.server-port 与 data/.server-ready 与启动前快照完全一致', markerErrs);

    // 2) helper.lock 归因
    const lockAfter = readLock();
    const lockChanged = JSON.stringify(lockBefore.raw) !== JSON.stringify(lockAfter.raw);
    report.lock_change = lockChanged ? { before: lockBefore.raw, after: lockAfter.raw } : null;
    if (!lockChanged) {
      check(true, 'helper.lock 与启动前一致');
    } else {
      const lb = lockBefore.obj || {}; const la = lockAfter.obj || {};
      const pid3005After = findListenPid(3005);
      const badReasons = [];
      if (!lockAfter.exists) badReasons.push('helper.lock 消失');
      else if (!lockAfter.obj) badReasons.push('helper.lock 不可解析/被重置');
      else {
        if (childPid && Number(la.pid) === Number(childPid)) badReasons.push('helper.lock.pid == 测试子进程 pid');
        const allowedParents = [Number(lb.parent_pid), Number(pid3005Before), Number(pid3005After)].filter((x) => Number.isFinite(x) && x > 0);
        if (!allowedParents.includes(Number(la.parent_pid))) badReasons.push('helper.lock.parent_pid 既非原生产 PID 也非当前 3005 PID：' + la.parent_pid + '（允许=' + allowedParents.join(',') + '）');
        if (lb.pid && Number(la.pid) !== Number(lb.pid) && Number(la.parent_pid) !== Number(pid3005After || pid3005Before)) badReasons.push('helper.lock 被重置为不明 pid');
      }
      if (badReasons.length) {
        report.errors.push(...badReasons);
        check(false, 'helper.lock 变化可归因于 3005/既有 helper', badReasons);
      } else {
        report.external_write_detected = true;
        report.warnings.push('helper.lock 在守卫窗口内被外部写入，仍归属 3005/既有 helper；未删除未恢复');
        check(true, 'helper.lock 变化归属 3005/既有 helper（记 externalWriteDetected=true，不删不重置）', report.lock_change);
      }
    }

    // 3) 日志归因（bridge.log / supervisor.log）
    for (const rel of ['relay/muse-bridge/bridge.log', 'relay/muse-bridge/supervisor.log']) {
      const b = before[rel]; const a = after[rel];
      if (!b.exists && !a.exists) { report.log_changes[rel] = { changed: false, exists: false }; continue; }
      if (!b.exists && a.exists) {
        const afterBuf = fs.readFileSync(path.join(ROOT, rel));
        const added = afterBuf.toString('utf8');
        const trace = hasTestTrace(added, childPid, report.temp_port);
        const owned = (pid3005Before && added.includes(String(pid3005Before))) || (lockBefore.obj && added.includes(String(lockBefore.obj.pid)));
        if (trace || !owned) {
          const msg = rel + ' 原不存在→出现且无 3005 归属证据' + (trace ? '，且' + trace : '');
          report.errors.push(msg); check(false, rel + ' 新增归属检查', msg);
        } else {
          report.external_write_detected = true;
          report.warnings.push(rel + ' 原不存在→出现，归属 3005（警告，未清理）');
          check(true, rel + ' 新增归属 3005（警告）');
        }
        continue;
      }
      if (b.exists && !a.exists) {
        const msg = rel + ' 原存在→消失';
        report.errors.push(msg); check(false, rel + ' 存在性保持不变', msg); continue;
      }
      if (b.sha256 === a.sha256) {
        report.log_changes[rel] = { changed: false, exists: true };
        check(true, rel + ' 与启动前一致');
        continue;
      }
      const afterBuf = fs.readFileSync(path.join(ROOT, rel));
      const deltaBuf = afterBuf.length >= b.size ? afterBuf.subarray(b.size) : afterBuf;
      const deltaText = deltaBuf.toString('utf8');
      const trace = hasTestTrace(deltaText, childPid, report.temp_port);
      // 对 supervisor.log 额外检查 ensure_helper_spawned 行里 parentPid 是否为测试 PID（hasTestTrace 已覆盖）
      const owned = (pid3005Before && deltaText.includes(String(pid3005Before))) || (lockBefore.obj && deltaText.includes(String(lockBefore.obj.pid)));
      report.log_changes[rel] = { changed: true, before_size: b.size, after_size: a.size, before_sha: b.sha256, after_sha: a.sha256, trace: trace || null, owned_by_3005_hint: !!owned, delta_preview: deltaText.slice(-600) };
      if (trace) {
        const msg = rel + ' 窗口内新增出现测试子进程痕迹：' + trace;
        report.errors.push(msg); check(false, rel + ' 变化不得出现测试 PID/端口/helper 启动痕迹', msg);
      } else {
        report.external_write_detected = true;
        report.warnings.push(rel + ' 窗口内有外部增量（无测试 PID/端口痕迹，按 3005/既有 helper 合法活动归因警告，未清理）');
        check(true, rel + ' 变化无测试特征：记警告+增量摘要后通过（externalWriteDetected=true）');
      }
    }

    // 结束核对 3005 PID
    const pid3005After = findListenPid(3005);
    report.port_3005_pid_after = pid3005After;
    check(!pid3005Before || pid3005After === pid3005Before, '3005 监听 PID 未变（before=' + pid3005Before + ', after=' + pid3005After + '）');

    // 清理本次守卫自建临时目录/DB（绝不碰生产文件）
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {} }
  }
  console.log('  行为守卫报告（JSON）：');
  console.log(JSON.stringify(report, null, 2));
  return report;
}

if (require.main === module) {
  (async () => {
    console.log('=== 第145条 测试隔离守卫（scripts/test_145_server_spawn_isolation.js） ===');
    runStaticGuard();
    runMarkerUnitTests();
    await runBehaviorGuard();
    console.log('\n=== 汇总 ===');
    console.log('通过项：' + passed + '；失败项：' + failures.length);
    if (failures.length) {
      for (const f of failures) console.log(' - ' + f.label + (f.detail ? ' :: ' + (typeof f.detail === 'string' ? f.detail : JSON.stringify(f.detail)) : ''));
      process.exitCode = 1;
    } else {
      console.log('全部通过（exit 0）');
      process.exitCode = 0;
    }
  })().catch((e) => {
    console.error('守卫未捕获异常：', e && e.stack || e);
    process.exitCode = 2;
  });
}

module.exports = {
  stripComments, extractBindings, findSpawnCalls, resolvePathParts,
  resolveNodeExec, resolveEnvExpr, analyzeSource, analyzeFile,
  fileSnapshot, readLock, findListenPid, hasTestTrace
};