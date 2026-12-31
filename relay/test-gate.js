'use strict';
// relay/test-gate.js — 第146条：施工与验收之间的自动测试关（纯本地 Node，无模型调用）
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');
const audit = require('./audit');

const GATE_VERSION = '1';
const SNAPSHOT_SCOPE = 'worktree-v1';
const MAX_COMMANDS = 10;
const MAX_CMD_TIMEOUT_SEC = 600;
const DEFAULT_CMD_TIMEOUT_SEC = 120;
const MAX_TOTAL_MS = 900 * 1000;
const LOG_LIMIT_BYTES = 1024 * 1024;
const EXCLUDE_PREFIXES = ['dialogue', 'outbox', 'tmp', 'logs', 'data', 'node_modules', '.git', '_backup', 'exam'];
const EXCEPTIONS = new Set(['dialogue/PROTOCOL.md']);
const FORBIDDEN_ARG = /^(?:-e|--eval|-p|--print|-r|--require|--loader|--experimental-loader)(?:=|$)/;

let __runSeq = 0;
function sha(buf) { return require('crypto').createHash('sha256').update(buf).digest('hex'); }
function normTaskNo(v) { const m = String(v == null ? '' : v).match(/\d+/); return m ? String(parseInt(m[0], 10)) : null; }
function readJsonSafe(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; } }
function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }

function resolveTaskDir(projectRoot, taskNo) {
  const no = normTaskNo(taskNo);
  const dlg = path.join(projectRoot, 'dialogue');
  if (!no || !exists(dlg)) return null;
  let ds = [];
  try { ds = fs.readdirSync(dlg); } catch (_) { return null; }
  for (const d of ds) {
    if (new RegExp('^0*' + no + '(?:-|$)').test(d)) {
      try { if (fs.statSync(path.join(dlg, d)).isDirectory()) return path.join(dlg, d); } catch (_) {}
    }
  }
  return null;
}

function readStatusPhase(taskDir) {
  try {
    const s = fs.readFileSync(path.join(taskDir, 'STATUS.md'), 'utf8');
    const m = /^阶段：\s*(.*)$/m.exec(s);
    return m ? m[1].trim() : '';
  } catch (_) { return ''; }
}

function readLegacyWhitelist(projectRoot) {
  const f = path.join(projectRoot, 'relay', 'test-gate-legacy.json');
  if (!exists(f)) return { ok: true, tasks: [], missing: true, sha256: null };
  let doc;
  try { doc = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return { ok: false, error: 'legacy_whitelist_json_invalid' }; }
  if (!doc || doc.version !== 1 || !Array.isArray(doc.tasks)) return { ok: false, error: 'legacy_whitelist_schema_invalid' };
  const seen = new Set();
  const tasks = [];
  for (const t of doc.tasks) {
    if (!t || typeof t !== 'object') return { ok: false, error: 'legacy_whitelist_item_invalid' };
    const no = normTaskNo(t.task_no);
    if (!no || typeof t.board_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(t.board_sha256)) return { ok: false, error: 'legacy_whitelist_item_invalid' };
    if (seen.has(no)) return { ok: false, error: 'legacy_whitelist_duplicate_task_no' };
    seen.add(no);
    tasks.push({ task_no: no, board_sha256: t.board_sha256.toLowerCase() });
  }
  return { ok: true, tasks, sha256: sha(fs.readFileSync(f)) };
}

function isLegacyTask({ projectRoot, taskNo, status, itemDir }) {
  const no = normTaskNo(taskNo || (status && status.itemNo));
  try {
    const wl = readLegacyWhitelist(projectRoot);
    if (!wl.ok) return { decision: 'required', legacy: false, reason: wl.error };
    const hit = wl.tasks.find((t) => t.task_no === no);
    if (!hit) return { decision: 'required', legacy: false, reason: 'not_in_whitelist' };
    const dir = itemDir || resolveTaskDir(projectRoot, no);
    const board = dir ? path.join(dir, '11-拍板.md') : null;
    if (!board || !exists(board)) return { decision: 'required', legacy: false, reason: 'board11_missing' };
    const h = sha(fs.readFileSync(board));
    if (h !== hit.board_sha256) return { decision: 'required', legacy: false, reason: 'board_sha256_mismatch' };
    const phase = status && status.phase ? String(status.phase) : (dir ? readStatusPhase(dir) : '');
    if (phase === '待测试') return { decision: 'required', legacy: false, reason: 'phase_waiting_test_not_exempt' };
    return { decision: 'legacy_exempt', legacy: true, reason: 'legacy_exempt', task_no: no, board_sha256: h };
  } catch (e) {
    return { decision: 'required', legacy: false, reason: 'legacy_check_error:' + (e && e.message ? e.message : String(e)) };
  }
}

function inExcludedScope(p) {
  if (EXCEPTIONS.has(p)) return false;
  for (const pref of EXCLUDE_PREFIXES) {
    if (p === pref || p.startsWith(pref + '/')) return true;
  }
  return false;
}

function assertNoSymlink(projectRoot, rel) {
  const segs = rel.split('/');
  let cur = projectRoot;
  for (const s of segs) {
    cur = path.join(cur, s);
    let st;
    try { st = fs.lstatSync(cur); } catch (e) { throw new Error('snapshot_stat_failed:' + rel); }
    if (st.isSymbolicLink()) throw new Error('symlink_forbidden:' + rel);
  }
}

function gitHeadFile(projectRoot, gitRunner, gitRel) {
  const args = ['-C', projectRoot, 'show', 'HEAD:' + gitRel];
  const r = gitRunner ? gitRunner(args) : execFileSync('git', args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
  const buf = Buffer.isBuffer(r) ? r : Buffer.from(r && r.stdout ? r.stdout : '');
  return sha(buf);
}

function createWorktreeSnapshot(projectRoot, opts) {
  const o = opts || {};
  const root = path.resolve(projectRoot);
  const gitRunner = typeof o.gitRunner === 'function' ? o.gitRunner : null;
  const fail = (err) => ({ ok: false, scope: SNAPSHOT_SCOPE, digest: null, files: [], error: String(err) });
  try {
    if (!gitRunner) {
      try {
        const inside = execFileSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        if (inside !== 'true') return fail('snapshot_not_git_repo');
      } catch (e) { return fail('snapshot_not_git_repo'); }
      try {
        execFileSync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) { return fail('snapshot_no_head'); }
    }
    const args = ['-C', root, '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'];
    let raw;
    if (gitRunner) {
      const r = gitRunner(args);
      raw = Buffer.isBuffer(r) ? r : Buffer.from(r && r.stdout ? r.stdout : r);
    } else {
      raw = execFileSync('git', args, { encoding: 'buffer', maxBuffer: 128 * 1024 * 1024 });
    }
    if (!raw.length) return { ok: true, scope: SNAPSHOT_SCOPE, digest: sha(JSON.stringify({ scope: SNAPSHOT_SCOPE, files: [] })), files: [] };
    if (raw[raw.length - 1] !== 0) return fail('snapshot_truncated_no_nul');
    const segs = raw.toString('utf8').split('\0');
    if (segs.length && segs[segs.length - 1] === '') segs.pop();
    const entries = [];
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (seg.length < 4 || seg[2] !== ' ') return fail('snapshot_bad_entry');
      const xy = seg.slice(0, 2);
      const p1 = seg.slice(3);
      if (!p1 || /^\?$/.test(xy) && false) return fail('snapshot_bad_path');
      if (/[\\]/.test(p1) || p1.startsWith('/') || p1.split('/').includes('..')) return fail('snapshot_path_escape:' + p1);
      const isRename = /[RC]/.test(xy);
      let oldPath = null;
      if (isRename) {
        i++;
        if (i >= segs.length) return fail('snapshot_rename_missing_old_path');
        oldPath = segs[i];
        if (!oldPath) return fail('snapshot_rename_empty_old_path');
      }
      const status = xy.replace(/ +/g, '') || '?';
      for (const [p, isOld] of [[p1, false], [oldPath, true]]) {
        if (!p) continue;
        if (inExcludedScope(p)) continue;
        if (isOld) continue; // old path only bound via old_sha256 on the new entry
        entries.push({ path: p, status, oldPath });
      }
    }
    const files = [];
    for (const e of entries) {
      const full = path.join(root, ...e.path.split('/'));
      const rec = { path: e.path, status: e.status };
      if (e.oldPath) {
        rec.old_path = e.oldPath;
        rec.status = 'R';
      }
      if (e.status === 'D') {
        rec.deleted = true;
        rec.sha256 = null;
        try { rec.old_sha256 = gitHeadFile(root, gitRunner, e.path); } catch (err) { return fail('snapshot_head_object_missing:' + e.path); }
      } else {
        assertNoSymlink(root, e.path);
        let st;
        try { st = fs.lstatSync(full); } catch (err) { return fail('snapshot_stat_failed:' + e.path); }
        if (st.isSymbolicLink()) return fail('symlink_forbidden:' + e.path);
        if (!st.isFile()) return fail('snapshot_not_regular_file:' + e.path);
        let buf;
        try { buf = fs.readFileSync(full); } catch (err) { return fail('snapshot_read_failed:' + e.path); }
        rec.sha256 = sha(buf);
        if (e.oldPath) {
          try { rec.old_sha256 = gitHeadFile(root, gitRunner, e.oldPath); } catch (err) { return fail('snapshot_head_object_missing:' + e.oldPath); }
        }
      }
      files.push(rec);
    }
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const norm = files.map((f) => Object.assign({}, f, { old_path: f.old_path, old_sha256: f.old_sha256, deleted: f.deleted }));
    const digest = sha(JSON.stringify({ scope: SNAPSHOT_SCOPE, files: norm }));
    return { ok: true, scope: SNAPSHOT_SCOPE, digest, files: norm };
  } catch (e) {
    return fail('snapshot_error:' + (e && e.message ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 300));
  }
}

function needsNetwork(src) {
  if (/@test-scope:\s*local/.test(src)) return false;
  return /\baxios\b|\bhttps?\s*[:=]|\bfetch\(|\brequest\(|\.get\(['"]https?:/.test(src)
    || /require\(['"]https?['"]\)/.test(src);
}

function checkArgv1(projectRoot, argv1) {
  if (typeof argv1 !== 'string' || !argv1 || argv1.includes('\0')) return { ok: false, error: 'argv1_empty_or_nul' };
  if (argv1.includes('\\')) return { ok: false, error: 'argv1_backslash_rejected' };
  if (argv1.includes(':')) return { ok: false, error: 'argv1_colon_rejected' };
  if (argv1.startsWith('/') || path.posix.isAbsolute(argv1)) return { ok: false, error: 'argv1_absolute_rejected' };
  if (/^[A-Za-z]:/.test(argv1)) return { ok: false, error: 'argv1_drive_rejected' };
  const segs = argv1.split('/');
  if (!segs.length || segs.some((s) => !s || s === '.' || s === '..')) return { ok: false, error: 'argv1_segment_rejected' };
  if (path.posix.extname(argv1) !== '.js') return { ok: false, error: 'argv1_not_js' };
  const scriptsRoot = path.resolve(projectRoot, 'scripts');
  const candidate = path.resolve(projectRoot, ...segs);
  const rel = path.relative(scriptsRoot, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: 'argv1_outside_scripts' };
  try {
    const lst = fs.lstatSync(candidate);
    if (lst.isSymbolicLink()) return { ok: false, error: 'argv1_symlink_rejected' };
    if (!lst.isFile()) return { ok: false, error: 'argv1_not_file' };
    const realRoot = fs.realpathSync.native(scriptsRoot);
    const realCand = fs.realpathSync.native(candidate);
    const rrel = path.relative(realRoot, realCand);
    if (!rrel || rrel.startsWith('..') || path.isAbsolute(rrel)) return { ok: false, error: 'argv1_realpath_outside_scripts' };
  } catch (e) {
    return { ok: false, error: 'argv1_missing_or_unreadable' };
  }
  return { ok: true, candidate };
}

function validateManifest(projectRoot, manifest, opts) {
  const o = opts || {};
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return { ok: false, error: 'manifest_not_object', errors: ['manifest_not_object'] };
  if (manifest.version !== 1) errors.push('version_must_be_1');
  if (!Array.isArray(manifest.commands) || !manifest.commands.length) errors.push('commands_empty');
  else if (manifest.commands.length > MAX_COMMANDS) errors.push('commands_exceed_max');
  const commands = [];
  let totalSec = 0;
  const allowNetwork = manifest.allow_network === true;
  if (allowNetwork) {
    const texts = [o.taskCardText || '', o.planText || ''].join('\n');
    if (!/网络测试豁免|网络豁免|allow_network/.test(texts)) errors.push('network_exemption_not_documented');
  }
  for (let i = 0; Array.isArray(manifest.commands) && i < manifest.commands.length; i++) {
    const c = manifest.commands[i];
    const tag = 'commands[' + i + ']';
    if (!c || typeof c !== 'object') { errors.push(tag + ':not_object'); continue; }
    if (typeof c.name !== 'string' || !c.name.trim()) errors.push(tag + ':name_empty');
    if (!Array.isArray(c.argv) || c.argv.length < 2) { errors.push(tag + ':argv_invalid'); continue; }
    if (c.argv.some((x) => typeof x !== 'string' || !x.trim())) errors.push(tag + ':argv_element_empty');
    if (c.argv[0] !== 'node') errors.push(tag + ':argv0_must_be_node');
    for (const a of c.argv.slice(1)) {
      if (FORBIDDEN_ARG.test(a)) errors.push(tag + ':forbidden_node_arg');
    }
    let timeout = DEFAULT_CMD_TIMEOUT_SEC;
    if (Object.prototype.hasOwnProperty.call(c, 'timeout_sec')) {
      if (typeof c.timeout_sec !== 'number' || !Number.isFinite(c.timeout_sec) || c.timeout_sec < 1 || c.timeout_sec > MAX_CMD_TIMEOUT_SEC) {
        errors.push(tag + ':timeout_sec_invalid');
      } else timeout = c.timeout_sec;
    }
    if (c.covers !== undefined && (!Array.isArray(c.covers) || c.covers.some((x) => typeof x !== 'string'))) errors.push(tag + ':covers_invalid');
    const a1 = checkArgv1(projectRoot, c.argv[1]);
    if (!a1.ok) errors.push(tag + ':' + a1.error);
    if (a1.ok) {
      let src = '';
      try { src = fs.readFileSync(a1.candidate, 'utf8'); } catch (_) {}
      if (needsNetwork(src) && !allowNetwork) errors.push(tag + ':network_test_not_exempted');
    }
    totalSec += timeout;
    commands.push({ name: c.name, argv: c.argv.slice(), timeout_sec: timeout, covers: Array.isArray(c.covers) ? c.covers.slice() : [], candidate: a1.candidate || null });
  }
  if (totalSec > MAX_TOTAL_MS / 1000) errors.push('total_timeout_exceeded');
  if (errors.length) return { ok: false, error: errors[0], errors, commands };
  return { ok: true, commands, totalSec };
}

function parseAcceptanceItems(taskCardText) {
  const text = String(taskCardText || '');
  const m = /^##\s*验收标准\s*$/m.exec(text);
  if (!m) return [];
  const after = text.slice(m.index + m[0].length);
  const next = after.search(/^##\s+/m);
  const block = next === -1 ? after : after.slice(0, next);
  const items = [];
  for (const line of block.split(/\r?\n/)) {
    const mm = /^\s*[-*]\s+(.+?)\s*$/.exec(line);
    if (mm) items.push(mm[1]);
  }
  return items;
}

function buildCoverage(taskCardText, commands) {
  const items = parseAcceptanceItems(taskCardText).map((item) => ({ item, covered_by: [] }));
  for (const c of commands) {
    for (const cov of (c.covers || [])) {
      for (const it of items) {
        if (it.item.includes(cov) || cov.includes(it.item) || it.item.startsWith(cov)) it.covered_by.push(c.name);
      }
      if (!items.length) items.push({ item: cov, covered_by: [c.name] });
    }
  }
  const uncovered = items.filter((x) => !x.covered_by.length).map((x) => x.item);
  return { items, uncovered };
}

function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch (_) {}
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {}
    try { child.kill('SIGKILL'); } catch (_) {}
  }
}

function runCommand({ projectRoot, cmd, timeoutMs, logDir, logName }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const args = [cmd.candidate].concat(cmd.argv.slice(2));
    let child;
    try {
      child = spawn(process.execPath, args, { cwd: projectRoot, shell: false, windowsHide: true, detached: process.platform !== 'win32' });
    } catch (e) {
      resolve({ exit_code: -1, duration_ms: 0, timed_out: false, stdout: '', stderr: String(e && e.message || e), error: 'spawn_failed' });
      return;
    }
    let out = Buffer.alloc(0), err = Buffer.alloc(0), timedOut = false;
    const appendCap = (cur, chunk) => {
      const next = Buffer.concat([cur, chunk]);
      return next.length > LOG_LIMIT_BYTES ? next.slice(next.length - LOG_LIMIT_BYTES) : next;
    };
    child.stdout.on('data', (d) => { out = appendCap(out, d); });
    child.stderr.on('data', (d) => { err = appendCap(err, d); });
    let timer = setTimeout(() => { timedOut = true; killTree(child); }, Math.max(1, timeoutMs));
    let done = false;
    const finish = (code) => {
      if (done) return; done = true; clearTimeout(timer);
      let outBuf = out, errBuf = err;
      let truncated = false;
      if (outBuf.length >= LOG_LIMIT_BYTES) truncated = true;
      if (errBuf.length >= LOG_LIMIT_BYTES) truncated = true;
      const stdout = outBuf.toString('utf8');
      const stderr = errBuf.toString('utf8');
      try {
        fs.mkdirSync(logDir, { recursive: true });
        fs.writeFileSync(path.join(logDir, logName + '.stdout.log'), (truncated ? '[truncated tail 1MB]\n' : '') + stdout, 'utf8');
        fs.writeFileSync(path.join(logDir, logName + '.stderr.log'), (truncated ? '[truncated tail 1MB]\n' : '') + stderr, 'utf8');
      } catch (_) {}
      resolve({ exit_code: typeof code === 'number' ? code : -1, duration_ms: Date.now() - started, timed_out: timedOut, stdout, stderr });
    };
    child.on('close', (code) => finish(code));
    child.on('error', (e) => { err = Buffer.from(String(e && e.message || e), 'utf8'); finish(-1); });
  });
}

function appendAsk(itemDir, text) {
  try {
    const f = path.join(itemDir, 'ASK.md');
    const pre = exists(f) ? fs.readFileSync(f, 'utf8') : '# ASK\n';
    if (pre.includes(text.slice(0, 80))) return;
    audit.writeAtomic(f, pre + (pre.endsWith('\n') ? '' : '\n') + '\n## ' + audit.nowIso() + ' · test-gate\n' + text + '\n');
  } catch (_) {}
}

function resolveBuilder(projectRoot, status) {
  try {
    const S = require('./scheduler-v16');
    const r = S.resolveConstructionAgent(status && (status.raw || status.waiting) || '', { projectRoot });
    if (r && r.ok && r.name) return r.name;
  } catch (_) {}
  try { const ar = require('./agent-roster'); return ar.firstWithRole(ar.loadRoster(projectRoot, { noSnapshot: true, noAlert: true }), 'builder') || '豆包'; } catch (_) { return '豆包'; }
}

function resolveAcceptor(projectRoot, status) {
  const raw = String(status && (status.raw || status.waiting) || '');
  let m = /验收方\s*[=:：]\s*([^\s；;，,。\n]+)/.exec(raw) || /验收方[（(]\s*([^\s）)；;，,。]+)/.exec(raw);
  if (m && m[1]) return m[1];
  try { const ar = require('./agent-roster'); return ar.firstWithRole(ar.loadRoster(projectRoot, { noSnapshot: true, noAlert: true }), 'acceptor') || 'Trae'; } catch (_) { return 'Trae'; }
}

function writeLatestAtomic(itemDir, latest, latestMd) {
  const dir = path.join(itemDir, 'outbox', 'test-gate');
  fs.mkdirSync(dir, { recursive: true });
  audit.writeAtomic(path.join(dir, 'latest.json'), JSON.stringify(latest, null, 2) + '\n');
  audit.writeAtomic(path.join(dir, 'latest.md'), latestMd);
}

function addWake(projectRoot, task, rowSpec) {
  try {
    const router = require('./router');
    const sc = require('./scanner');
    const dialogueDir = task.dialogueDir || path.join(projectRoot, 'dialogue');
    const lock = router.acquireWakeLock(dialogueDir, 'test-gate');
    if (!lock.ok) return { ok: false, error: 'wake_lock_busy' };
    try {
      const f = path.join(dialogueDir, 'WAKE.md');
      let text = exists(f) ? fs.readFileSync(f, 'utf8') : '';
      // 证据过期拒收/重跑恢复后：旧的同条同事由待接行（依据旧 STATUS）必须先置过期，
      // 否则幂等逻辑只会更新旧行而保留旧 basis，调度器永远判 L1 过期。
      let changed = false;
      for (const row of sc.parseWake(text)) {
        if (!row.ok) continue;
        if (row.item !== rowSpec.item || row.reason !== rowSpec.reason) continue;
        if (sc.isTerminal(row.state)) continue;
        if (row.basis !== rowSpec.basis) {
          const u = router.setWakeState(text, row.lineNo, '过期', '自动测试关重跑，旧依据作废');
          if (u && u.ok) { text = u.text; changed = true; }
        }
      }
      const r = router.addWakeRowIdempotent(text, rowSpec, { relay: true });
      if (r && r.ok && r.text !== text) { text = r.text; changed = true; }
      if (changed) audit.writeAtomic(f, text);
      return r || { ok: true };
    } finally { router.releaseWakeLock(dialogueDir, 'test-gate'); }
  } catch (e) { return { ok: false, error: e.message }; }
}

function applyGateOutcome({ projectRoot, task, status, result, nowMs }) {
  const itemDir = task.itemDir;
  const statusFile = path.join(itemDir, 'STATUS.md');
  const wr = require('./writer');
  const sc = require('./scanner');
  const router = require('./router');
  const time = audit.nowIso(nowMs ? new Date(nowMs) : new Date());
  const cur = sc.readStatus(statusFile);
  const phase = result.ok ? '待验收' : '待执行';
  const who = result.ok ? ('验收方(' + resolveAcceptor(projectRoot, cur) + ')') : ('施工方(' + resolveBuilder(projectRoot, cur) + ')');
  const rawStatus = exists(statusFile) ? fs.readFileSync(statusFile, 'utf8') : '';
  const tr = wr.applyStatusTransition(rawStatus, phase, who, time);
  if (tr.ok) audit.writeAtomic(statusFile, tr.text);
  if (tr.ok) {
    // 第 148 条：STATUS 写回成功后 fail-soft 刷新统一任务状态清单（失败只告警）
    try {
      const ts = require('./task-status');
      const rr = ts.refreshTaskStatus(projectRoot, { reason: 'test-gate.applyGateOutcome' });
      if (rr && rr.ok === false) console.warn('[task-status] 刷新失败（不影响 STATUS 写回）：' + rr.error);
    } catch (e) {
      console.warn('[task-status] 刷新异常（不影响 STATUS 写回）：' + (e && e.message ? e.message : String(e)));
    }
  }
  const after = sc.readStatus(statusFile);
  const basis = router.statusBasisOf(after);
  if (result.ok) {
    addWake(projectRoot, task, {
      time, target: who, reason: '验收', item: task.itemLabel, state: '待接', basis,
      note: '自动测试关通过（' + result.runId + '）；证据 outbox/test-gate/latest.json；请按 13-任务卡与 00-原话验收'
    });
  } else {
    addWake(projectRoot, task, {
      time, target: who, reason: '返工', item: task.itemLabel, state: '待接', basis,
      note: '自动测试关失败（' + result.runId + '）：' + String(result.failure_summary || result.error || 'unknown').slice(0, 300) + '；修复后置回 待测试 / 等自动测试关 重跑 entry'
    });
  }
  return { phase, waiting: who, basis };
}

async function runTaskGate({ projectRoot, task, status, nowMs, applyStatus }) {
  const root = path.resolve(projectRoot);
  const itemDir = task.itemDir || resolveTaskDir(root, task.itemNo || task.taskNo);
  const taskNo = normTaskNo(task.itemNo || task.taskNo);
  const statusObj = status || { phase: itemDir ? readStatusPhase(itemDir) : '' };
  const startedMs = typeof nowMs === 'number' ? nowMs : Date.now();
  const started_at = audit.nowIso(new Date(startedMs));
  const runId = started_at.replace(/[-: ]/g, '').replace(/^(\d{8})T?(\d{6})$/, '$1-$2') + '-' + String(startedMs % 1000).padStart(3, '0') + '-' + (++__runSeq);
  const taskDir = itemDir;
  const outbox = path.join(taskDir, 'outbox', 'test-gate');
  const runDir = path.join(outbox, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const latestPath = path.join(outbox, 'latest.json');
  const prev = readJsonSafe(latestPath) || {};
  const failure = (summary, extra) => Object.assign({
    version: 1, task_no: taskNo, run_id: runId, status: 'fail', started_at, finished_at: audit.nowIso(new Date()),
    finished_at_ms: Date.now(), manifest_sha256: null, manifest_mtime_ms: null,
    progress_sha256: null, progress_mtime_ms: null, task_card_sha256: null, plan_sha256: null,
    board_sha256: null, snapshot_scope: SNAPSHOT_SCOPE, snapshot_error: null,
    worktree_snapshot: { scope: SNAPSHOT_SCOPE, digest: null, files: [] },
    commands: [], coverage: { items: [], uncovered: [] }, failure_summary: String(summary || 'fail'), gate_version: GATE_VERSION
  }, extra || {});
  let latest = null;
  try {
    const progressFile = path.join(taskDir, 'progress.md');
    if (!exists(progressFile)) {
      latest = failure('progress_missing', {});
    } else {
      const manifestFile = path.join(taskDir, 'test-gate.json');
      if (!exists(manifestFile)) {
        latest = failure('manifest_missing');
      } else {
        const rawManifest = fs.readFileSync(manifestFile);
        const mtimeMs = fs.statSync(manifestFile).mtimeMs;
        const progressBuf = fs.readFileSync(progressFile);
        const progressStat = fs.statSync(progressFile);
        const taskCardBuf = exists(path.join(taskDir, '13-任务卡.md')) ? fs.readFileSync(path.join(taskDir, '13-任务卡.md')) : null;
        const planBuf = exists(path.join(taskDir, '07-最终方案.md')) ? fs.readFileSync(path.join(taskDir, '07-最终方案.md')) : null;
        const boardFile = path.join(taskDir, '11-拍板.md');
        const boardBuf = exists(boardFile) ? fs.readFileSync(boardFile) : null;
        const fields = {
          manifest_sha256: sha(rawManifest), manifest_mtime_ms: mtimeMs,
          progress_sha256: sha(progressBuf), progress_mtime_ms: progressStat.mtimeMs,
          task_card_sha256: taskCardBuf ? sha(taskCardBuf) : null,
          plan_sha256: planBuf ? sha(planBuf) : null,
          board_sha256: boardBuf ? sha(boardBuf) : null
        };
        let manifest;
        try { manifest = JSON.parse(rawManifest.toString('utf8')); } catch (e) { manifest = null; }
        const val = validateManifest(root, manifest, {
          taskCardText: taskCardBuf ? taskCardBuf.toString('utf8') : '',
          planText: planBuf ? planBuf.toString('utf8') : ''
        });
        if (!val.ok) {
          latest = failure('manifest_invalid:' + val.error, Object.assign({ manifest_errors: val.errors }, fields));
        } else {
          const coverage = buildCoverage(taskCardBuf ? taskCardBuf.toString('utf8') : '', val.commands);
          const snap = createWorktreeSnapshot(root, { gitRunner: task && task._gitRunner });
          if (!snap.ok) {
            const latest0 = failure('snapshot_failed:' + snap.error, Object.assign({ snapshot_error: snap.error, worktree_snapshot: { scope: SNAPSHOT_SCOPE, digest: null, files: [] } }, fields));
            latest = latest0;
            appendAsk(taskDir, '自动测试关快照失败，已按 fail-closed 判失败并返工：' + snap.error);
          } else {
            const commands = [];
            let failureSummary = null;
            const gateStart = Date.now();
            let totalExceeded = false;
            for (let i = 0; i < val.commands.length; i++) {
              const cmd = val.commands[i];
              const remaining = MAX_TOTAL_MS - (Date.now() - gateStart);
              if (remaining <= 0) { totalExceeded = true; failureSummary = 'total_timeout_exceeded(900s)'; break; }
              const timeoutMs = Math.min(cmd.timeout_sec * 1000, remaining);
              const r = await runCommand({ projectRoot: root, cmd, timeoutMs, logDir: runDir, logName: String(i + 1).padStart(2, '0') });
              const rec = {
                name: cmd.name, argv: cmd.argv, exit_code: r.exit_code, duration_ms: r.duration_ms,
                timed_out: r.timed_out, log_path: path.relative(root, path.join(runDir, String(i + 1).padStart(2, '0'))).split(path.sep).join('/'),
                stdout_tail: r.stdout.slice(-4000), stderr_tail: r.stderr.slice(-4000)
              };
              commands.push(rec);
              if (r.timed_out) { failureSummary = 'command_timeout:' + cmd.name; break; }
              if (r.exit_code !== 0) { failureSummary = 'command_failed:' + cmd.name + ':exit_' + r.exit_code; break; }
              if (timeoutMs < cmd.timeout_sec * 1000) {
                // 受总闸截断：已超时或刚好用完都按总超限处理
                if (Date.now() - gateStart >= MAX_TOTAL_MS) { totalExceeded = true; failureSummary = 'total_timeout_exceeded(900s)'; break; }
              }
            }
            if (totalExceeded && !failureSummary) failureSummary = 'total_timeout_exceeded(900s)';
            const ok = !failureSummary;
            const finishedMs = Math.max(Date.now(), startedMs);
            latest = Object.assign({
              version: 1, task_no: taskNo, run_id: runId, status: ok ? 'pass' : 'fail',
              started_at, finished_at: audit.nowIso(new Date(finishedMs)), finished_at_ms: finishedMs,
              snapshot_scope: SNAPSHOT_SCOPE, snapshot_error: null, worktree_snapshot: snap,
              commands, coverage, failure_summary: failureSummary, gate_version: GATE_VERSION
            }, fields);
            if (!ok) {
              const last = commands[commands.length - 1];
              const tail = last ? (last.stderr_tail || last.stdout_tail || '').slice(-1000) : '';
              latest.failure_summary = String(failureSummary) + (tail ? ' | ' + tail.replace(/\s+/g, ' ') : '');
            }
          }
        }
      }
    }
  } catch (e) {
    latest = failure('gate_internal_error:' + (e && e.message ? e.message : String(e)));
  }
  if (!latest) latest = failure('gate_unknown_error');
  latest.run_id = runId;
  latest.started_at = started_at;
  latest.finished_at_ms = latest.finished_at_ms || Date.now();
  latest.finished_at = audit.nowIso(new Date(latest.finished_at_ms));
  const md = [
    '# 自动测试关结果 · 第 ' + taskNo + ' 条', '',
    '- 状态：' + latest.status, '- 运行：' + runId, '- 完成时间：' + latest.finished_at,
    '- 快照：' + (latest.snapshot_error ? ('snapshot_error=' + latest.snapshot_error) : (latest.worktree_snapshot && latest.worktree_snapshot.digest) || ''),
    '- 失败摘要：' + (latest.failure_summary || '无'), '',
    '## 命令', latest.commands.map((c) => '- ' + c.name + '：exit=' + c.exit_code + '，' + c.duration_ms + 'ms' + (c.timed_out ? '（超时）' : '')).join('\n') || '（未执行）', '',
    '## 覆盖摘要（13 验收项 ↔ test-gate）', latest.coverage.items.length ? latest.coverage.items.map((it) => '- ' + it.item + ' → ' + (it.covered_by.length ? it.covered_by.join('、') : '未覆盖')).join('\n') : '（无验收标准条目）', '',
    '未覆盖差集：' + (latest.coverage.uncovered.length ? latest.coverage.uncovered.join('；') : '无'), ''
  ].join('\n');
  try {
    audit.writeAtomic(path.join(runDir, 'manifest.json'), JSON.stringify({ run_id: runId, snapshot: latest.worktree_snapshot, result: latest }, null, 2) + '\n');
  } catch (_) {}
  writeLatestAtomic(taskDir, latest, md);
  const result = { ok: latest.status === 'pass', runId, latest, failure_summary: latest.failure_summary };
  if (applyStatus !== false) {
    const tr = applyGateOutcome({ projectRoot: root, task: { itemNo: taskNo, itemLabel: '第 ' + taskNo + ' 条', itemDir: taskDir, dialogueDir: task && task.dialogueDir || path.join(root, 'dialogue') }, status: statusObj, result, nowMs: latest.finished_at_ms });
    result.status_after = tr;
  }
  return result;
}

function latestPathOf(taskDir) { return path.join(taskDir, 'outbox', 'test-gate', 'latest.json'); }

function verifyTestGateEvidence({ projectRoot, taskNo, status, itemDir, snapshotProvider }) {
  const root = path.resolve(projectRoot || path.join(__dirname, '..'));
  const no = normTaskNo(taskNo);
  // 顺序硬规则：先判 legacy；命中立即返回，不计算/校验 snapshot，不读/伪造 latest pass 证据
  const lg = isLegacyTask({ projectRoot: root, taskNo: no, status, itemDir });
  if (lg.legacy) return { ok: true, legacy: true, reason: 'legacy_exempt' };
  const dir = itemDir || resolveTaskDir(root, no);
  if (!dir) return { ok: false, error: 'task_dir_missing' };
  const latestFile = latestPathOf(dir);
  if (!exists(latestFile)) return { ok: false, error: 'test_gate_evidence_missing' };
  let rep;
  try { rep = JSON.parse(fs.readFileSync(latestFile, 'utf8')); } catch (e) { return { ok: false, error: 'test_gate_latest_invalid_json' }; }
  if (!rep || rep.version !== 1) return { ok: false, error: 'test_gate_latest_bad_version' };
  if (String(rep.task_no) !== no) return { ok: false, error: 'test_gate_task_no_mismatch' };
  if (rep.status !== 'pass') return { ok: false, error: 'test_gate_not_passed' };
  if (rep.snapshot_error !== null) return { ok: false, error: 'test_gate_snapshot_error' };
  if (rep.snapshot_scope !== SNAPSHOT_SCOPE || !rep.worktree_snapshot || rep.worktree_snapshot.scope !== SNAPSHOT_SCOPE) return { ok: false, error: 'test_gate_snapshot_scope_bad' };
  const manifestFile = path.join(dir, 'test-gate.json');
  if (!exists(manifestFile)) return { ok: false, error: 'test_gate_manifest_missing' };
  const raw = fs.readFileSync(manifestFile);
  if (sha(raw) !== rep.manifest_sha256) return { ok: false, error: 'test_gate_manifest_changed' };
  if (Number(rep.finished_at_ms) < Number(rep.manifest_mtime_ms)) return { ok: false, error: 'test_gate_manifest_newer_than_run' };
  const progressFile = path.join(dir, 'progress.md');
  if (!exists(progressFile)) return { ok: false, error: 'test_gate_progress_missing' };
  const pbuf = fs.readFileSync(progressFile);
  if (sha(pbuf) !== rep.progress_sha256) return { ok: false, error: 'test_gate_progress_changed' };
  if (Number(rep.finished_at_ms) < Number(rep.progress_mtime_ms)) return { ok: false, error: 'test_gate_progress_newer_than_run' };
  const tcFile = path.join(dir, '13-任务卡.md');
  if (!exists(tcFile)) return { ok: false, error: 'test_gate_task_card_missing' };
  if (sha(fs.readFileSync(tcFile)) !== rep.task_card_sha256) return { ok: false, error: 'test_gate_task_card_changed' };
  const planFile = path.join(dir, '07-最终方案.md');
  if (!exists(planFile)) return { ok: false, error: 'test_gate_plan_missing' };
  if (sha(fs.readFileSync(planFile)) !== rep.plan_sha256) return { ok: false, error: 'test_gate_plan_changed' };
  const boardFile = path.join(dir, '11-拍板.md');
  const boardHash = exists(boardFile) ? sha(fs.readFileSync(boardFile)) : null;
  if (rep.board_sha256 !== undefined && rep.board_sha256 !== boardHash) return { ok: false, error: 'test_gate_board11_changed' };
  let snap;
  if (typeof snapshotProvider === 'function') snap = snapshotProvider(root);
  else snap = createWorktreeSnapshot(root);
  if (!snap || !snap.ok) return { ok: false, error: 'test_gate_snapshot_failed:' + (snap && snap.error || 'unknown') };
  if (snap.digest !== rep.worktree_snapshot.digest) return { ok: false, error: 'test_gate_worktree_changed' };
  return { ok: true, legacy: false, reason: 'checked', digest: snap.digest, finished_at_ms: rep.finished_at_ms };
}

module.exports = {
  GATE_VERSION, SNAPSHOT_SCOPE, MAX_COMMANDS, MAX_TOTAL_MS,
  createWorktreeSnapshot, validateManifest, isLegacyTask, readLegacyWhitelist,
  verifyTestGateEvidence, runTaskGate, applyGateOutcome, buildCoverage, checkArgv1, needsNetwork,
  resolveTaskDir, normTaskNo
};