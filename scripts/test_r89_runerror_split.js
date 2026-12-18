// scripts/test_r89_runerror_split.js — 第 89 条守卫：整批失败 code:'*' 拆为顶层 runError + failed[] 同码合并
// 口径来源：dialogue/89-整批失败混装/07-最终方案.md v1 §五 A1–A7 + §四 C1–C6
// 全脱网：只读回放 tmp/r88-run/…partial.json 与 data/sw_constituents/2026-12-16.json（只读、断言字节不变）；
// 写入类断言全部在 tmp/r89-guard/ 沙箱副本里做（DATA_DIR 指向沙箱）；绝不写 data/ 与 tmp/r88-run/。
// 本守卫不抠 server.js 源码字符串；warmMembers 的 runScript / readFile / commitWarmResult 全注入。
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const sw = require('../lib/swConstituents');
const SAMPLE = path.join(ROOT, 'tmp', 'r88-run', '2026-12-17-partial.json');
const CLEAN = path.join(ROOT, 'data', 'sw_constituents', '2026-12-16.json');
const TMP = path.join(ROOT, 'tmp', 'r89-guard');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; } else { fail += 1; console.log('FAIL', name, extra == null ? '' : JSON.stringify(extra).slice(0, 500)); }
}
function ensureDir(p) { if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true }); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
const NOW = '2026-12-17T04:00:00.000Z';

(async () => {
  // ===== A1 样本回放（只读 tmp/r88-run/2026-12-17-partial.json）=====
  {
    const before = fs.readFileSync(SAMPLE, 'utf8');
    const raw = JSON.parse(before);
    const out = sw.reconcileWarmResult(raw, { nodeFailed: [], okCodes: [], nowIso: NOW });
    const codes = (out.failed || []).map(f => String(f.code));
    ok('A1 回放：failed.length===4 且每码恰好 1 条、无 *',
      out.failed.length === 4 && new Set(codes).size === 4 && codes.indexOf('*') === -1, codes);
    ok('A1 回放：runError 为单对象且 reason 含 script-failed',
      !!out.runError && typeof out.runError === 'object' && !Array.isArray(out.runError) && /script-failed/.test(String(out.runError.reason)), out.runError);
    ok('A1 回放：至少 1 条保留 pyReason 原文 ValueError: No tables found',
      out.failed.filter(f => f.pyReason === 'ValueError: No tables found').length >= 1, out.failed.map(f => f.pyReason));
    ok('A1 回放：Node reason 的 site-empty: 前缀不重复（至多 1 层）',
      out.failed.every(f => (String(f.reason || '').match(/site-empty:/g) || []).length <= 1), out.failed.map(f => f.reason));
    ok('A1 回放：原样本文件只读未改（字节一致）', fs.readFileSync(SAMPLE, 'utf8') === before);
    ok('A1 回放：入参不被原地修改（raw.failed 仍 9 条）', raw.failed.length === 9, raw.failed.length);
  }

  // ===== A2 干净日回放（只读 data/sw_constituents/2026-12-16.json）=====
  {
    const before = fs.readFileSync(CLEAN, 'utf8');
    const raw = JSON.parse(before);
    const out = sw.reconcileWarmResult(raw, { nodeFailed: [], okCodes: [], runError: null, nowIso: NOW });
    ok('A2 干净日：failed===[] 且无 runError 键、无 failedAt 键',
      Array.isArray(out.failed) && out.failed.length === 0 && !('runError' in out) && !('failedAt' in out), { failed: out.failed, keys: Object.keys(out) });
    ok('A2 干净日：原文件本来就没有 runScope 键则输出也没有', ('runScope' in out) === ('runScope' in raw), Object.keys(out));
    const withScope = sw.reconcileWarmResult(Object.assign(clone(raw), { runScope: 'only:801053.SI' }), { nodeFailed: [], okCodes: [], runError: null, nowIso: NOW });
    ok('A2 runScope 保留不被清', withScope.runScope === 'only:801053.SI', withScope.runScope);
    ok('A2 干净日：原文件只读未改（字节一致）', fs.readFileSync(CLEAN, 'utf8') === before);
    // warmMembers 全 ok 的返回形状：runError===null / failed===[]（读内存视图，不写盘）
    const commits = [];
    const env = { commits, read: () => sw._indexFromRaw(clone(raw), '2026-12-16'), commitWarmResult: (d, ctx) => { commits.push(ctx); return true; } };
    const r = await sw.warmMembers({ today: '2026-12-16', runScript: async () => ({ ok: true, summary: { failed: 0 } }), readFile: env.read, commitWarmResult: env.commitWarmResult });
    ok('A2 warmMembers 干净日返回：runError===null、failed===[]、ok===true', r.runError === null && Array.isArray(r.failed) && r.failed.length === 0 && r.ok === true, { runError: r.runError, failed: r.failed, ok: r.ok });
    ok('A2 warmMembers 干净日：不改盘（commitWarmResult 被调 1 次且 runError 传 null）', env.commits.length === 1 && env.commits[0].runError === null, env.commits);
  }

  // ===== A3 同码合并（python 原文 + Node 判定各留一份，落盘只 1 条）=====
  {
    const raw = { runScope: 'only:801081.SI', failed: [{ code: '801081.SI', name: '半导体', reason: 'ValueError: No tables found' }], industries: [] };
    const out = sw.reconcileWarmResult(raw, { nodeFailed: [{ code: '801081.SI', name: '半导体', reason: 'site-empty: 站点返空或限流' }], okCodes: [], runError: null, nowIso: NOW });
    const e = out.failed[0] || {};
    ok('A3 同码合并：两条输入 → 输出仅 1 条', out.failed.length === 1 && e.code === '801081.SI', out.failed);
    ok('A3 同码合并：pyReason 原文与 Node 判定分列（reason===nodeReason）',
      e.pyReason === 'ValueError: No tables found' && /^site-empty: /.test(String(e.nodeReason || '')) && e.reason === e.nodeReason, e);
    ok('A3 同码合并：reason 中 site-empty: 前缀至多 1 层', (String(e.reason).match(/site-empty:/g) || []).length <= 1, e.reason);
    ok('A3 同码合并：无 times 键（不做跨次计数）', !('times' in e) && !('times' in out), Object.keys(e));
    const out2 = sw.reconcileWarmResult({ failed: [] }, { nodeFailed: [{ code: '801081.SI', reason: 'site-empty: site-empty: 站点返空或限流' }], okCodes: [], runError: null, nowIso: NOW });
    ok('A3 前缀归一：重复 site-empty: 只留一层', out2.failed[0].reason === 'site-empty: 站点返空或限流', out2.failed[0]);
    const long = 'E'.repeat(260);
    const out3 = sw.reconcileWarmResult({ failed: [{ code: '801193.SI', reason: long }] }, { nodeFailed: [], okCodes: [], runError: null, nowIso: NOW });
    ok('A3 pyReason 超 200 字截断为 200 且标 truncated:true', out3.failed[0].pyReason.length === 200 && out3.failed[0].truncated === true, { len: out3.failed[0].pyReason.length, tr: out3.failed[0].truncated });
  }

  // ===== A4 三类整批失败分支（env-missing / base-missing / script-failed）+ 采纳 python runError =====
  {
    const mkSandbox = () => { const st = { commits: [] }; return { st, commitWarmResult: (d, ctx) => { st.commits.push(ctx); return true; } }; };

    // a) env-missing
    {
      const env = mkSandbox();
      const run = async () => ({ ok: false, envMissing: true, reason: '未找到 Python 解释器' });
      const r = await sw.warmMembers({ today: '2026-12-17', runScript: run, readFile: () => null, commitWarmResult: env.commitWarmResult });
      ok('A4 env-missing：runError 前缀 env-missing、含 at/source、failed.length===0',
        r.ok === false && r.failed.length === 0 && !!r.runError && /^env-missing: /.test(r.runError.reason) && !!r.runError.at && r.runError.source === 'node', r.runError);
      const log = sw.formatWarmLog(r);
      ok('A4 env-missing：日志含 failed=0 与 runError=1、不含 failed=1', /failed=0\b/.test(log) && /runError=1\(/.test(log) && !/failed=1\b/.test(log), log);
    }

    // b) base-missing
    {
      const env = mkSandbox();
      const run = async () => ({ ok: true, summary: {} });
      const r = await sw.warmMembers({ today: '2026-12-17', runScript: run, readFile: () => null, commitWarmResult: env.commitWarmResult });
      ok('A4 base-missing：runError 前缀 base-missing、含 at/source、failed.length===0',
        r.ok === false && r.failed.length === 0 && !!r.runError && /^base-missing: /.test(r.runError.reason) && !!r.runError.at && r.runError.source === 'node', r.runError);
      const log = sw.formatWarmLog(r);
      ok('A4 base-missing：日志含 failed=0 与 runError=1', /failed=0\b/.test(log) && /runError=1\(/.test(log), log);
    }

    // c) script-failed（members）—— index 成功、members 脚本失败
    {
      const env = mkSandbox();
      const raw = { industries: [{ code: '801053.SI', name: '贵金属', count: 1, members: [{ code: 'a', name: 'x' }], match: true }], failed: [] };
      const read = () => sw._indexFromRaw(clone(raw), '2026-12-17');
      const run = async (mode) => (mode === 'index' ? { ok: true } : { ok: false, reason: 'boom' });
      const r = await sw.warmMembers({ today: '2026-12-17', runScript: run, readFile: read, commitWarmResult: env.commitWarmResult });
      ok('A4 script-failed：runError 前缀 script-failed、含 at/source、failed.length===0',
        r.ok === false && r.failed.length === 0 && !!r.runError && /^script-failed: /i.test(r.runError.reason) && !!r.runError.at && r.runError.source === 'node', r.runError);
      const log = sw.formatWarmLog(r);
      ok('A4 script-failed：日志含 failed=0 与 runError=1', /failed=0\b/.test(log) && /runError=1\(/.test(log), log);
    }

    // d) 采纳 python 侧 runError（source:'python' 保留，不被 Node 覆盖）
    {
      const env = mkSandbox();
      const raw = { industries: [{ code: '801053.SI', name: '贵金属', count: 1, members: [{ code: 'a', name: 'x' }], match: true }], failed: [],
        runError: { at: '2026-12-17T01:00:00Z', stage: 'members', reason: 'HTTPError: 504 Gateway Timeout', source: 'python' } };
      const read = () => sw._indexFromRaw(clone(raw), '2026-12-17');
      const run = async (mode) => (mode === 'index' ? { ok: true } : { ok: false, reason: '脚本执行失败：Traceback（已落盘 runError）' });
      const r = await sw.warmMembers({ today: '2026-12-17', runScript: run, readFile: read, commitWarmResult: env.commitWarmResult });
      ok('A4 采纳 python runError：source 保持 python、reason 用 python 原文',
        !!r.runError && r.runError.source === 'python' && r.runError.reason === 'HTTPError: 504 Gateway Timeout' && r.ok === false && r.failed.length === 0, r.runError);
    }
  }

  // ===== A5/A6 沙箱副本：commitWarmResult 单次原子写（runError 写/清、failedAt 写/清）=====
  ensureDir(TMP);
  const sandboxDir = path.join(TMP, 'data');
  ensureDir(sandboxDir);
  const srcPath = path.join(ROOT, 'lib', 'swConstituents.js');
  const src = fs.readFileSync(srcPath, 'utf8');
  const fromLine = "const DATA_DIR = path.join(ROOT, 'data', 'sw_constituents');";
  ok('A5 沙箱：lib 中 DATA_DIR 行可定位（r88 守卫同款替换串）', src.indexOf(fromLine) !== -1);
  const sandboxJs = path.join(TMP, 'swConstituents.sandbox89.js');
  fs.writeFileSync(sandboxJs, src.replace(fromLine, 'const DATA_DIR = process.env.R89_DATA_DIR;'), 'utf8');
  process.env.R89_DATA_DIR = sandboxDir;
  const sb = require(sandboxJs);
  const DATE = '2026-12-17';
  const dateFile = path.join(sandboxDir, DATE + '.json');
  if (fs.existsSync(dateFile)) fs.unlinkSync(dateFile);

  {
    const seed = { updatedAt: '2026-12-16T08:00:00Z', source: 'guard', industryCount: 1, runScope: 'only:801081.SI', industries: [], failed: [] };
    fs.writeFileSync(dateFile, JSON.stringify(seed), 'utf8');
    const err1 = { at: NOW, stage: 'index', source: 'node', reason: 'script-failed: boom' };
    let wrote = sb.commitWarmResult(DATE, { nodeFailed: [{ code: '801081.SI', name: '半导体', reason: 'site-empty: 站点返空或限流' }], runError: err1, okCodes: [], nowIso: NOW });
    let disk = JSON.parse(fs.readFileSync(dateFile, 'utf8'));
    ok('A5-1 先整批失败：盘上 runError 为单对象、failed 1 条、failedAt 已写',
      wrote === true && !!disk.runError && disk.runError.reason === 'script-failed: boom' && disk.failed.length === 1 && disk.failedAt === NOW, disk);

    wrote = sb.commitWarmResult(DATE, { nodeFailed: [], runError: null, okCodes: ['801081.SI'], nowIso: NOW });
    disk = JSON.parse(fs.readFileSync(dateFile, 'utf8'));
    ok('A5-2 后全 ok：runError 键被删、failed=[]、failedAt 被清、runScope 保留',
      wrote === true && !('runError' in disk) && disk.failed.length === 0 && !('failedAt' in disk) && disk.runScope === 'only:801081.SI', disk);

    wrote = sb.commitWarmResult(DATE, { nodeFailed: [], runError: null, okCodes: [], nowIso: NOW });
    ok('A5-3 无变化时不写盘（返回 false）', wrote === false, wrote);

    const err2 = { at: NOW, stage: 'members', source: 'node', reason: 'script-failed: again' };
    sb.commitWarmResult(DATE, { nodeFailed: [], runError: null, okCodes: ['801081.SI'], nowIso: NOW });
    sb.commitWarmResult(DATE, { nodeFailed: [], runError: err2, okCodes: [], nowIso: NOW });
    disk = JSON.parse(fs.readFileSync(dateFile, 'utf8'));
    ok('A5-4 反向（先 ok 后整批失败）：runError 正常写入', !!disk.runError && disk.runError.reason === 'script-failed: again', disk.runError);

    fs.writeFileSync(dateFile, JSON.stringify({ industries: [], failed: [] }), 'utf8');
    wrote = sb.commitWarmResult(DATE + '-absent', { nodeFailed: [], runError: err2, okCodes: [], nowIso: NOW });
    ok('A5-5 当日文件不存在：返回 false 不新建', wrote === false && !fs.existsSync(path.join(sandboxDir, DATE + '-absent.json')), wrote);

    // A6 老文件（带 * 的 failed[]）读时归一：不抛、* 进 runError、行业条去重、不写盘
    const legacy = { updatedAt: '2026-12-16T08:00:00Z', failed: [
      { code: '*', reason: 'script-failed: boom' },
      { code: '801081.SI', name: '半导体', reason: 'ValueError: No tables found' },
      { code: '801081.SI', name: '半导体', reason: 'site-empty: ValueError: No tables found' },
    ] };
    const snapshot = JSON.stringify(legacy);
    let res = null, threw = null;
    try { res = sw.normalizeLegacyFailed(legacy); } catch (e) { threw = String(e && e.message); }
    ok('A6 老文件兼容：带 * 老对象过归一函数不抛错', threw === null && !!res, threw);
    ok('A6 老文件兼容：* 条进入 runError、行业条去重保留 1 条',
      !!res && res.failed.length === 1 && res.failed[0].code === '801081.SI' && !!res.runError && /script-failed/.test(res.runError.reason), res);
    ok('A6 老文件兼容：归一函数不写盘、不改入参（纯函数）', JSON.stringify(legacy) === snapshot);
    const two = sw.normalizeLegacyFailed({ failed: [{ code: '*', reason: 'a' }, { code: '*', reason: 'b' }] });
    ok('A6 多条 *：合并 reason 并记 legacyCount=2', !!two.runError && two.runError.legacyCount === 2 && /a/.test(two.runError.reason) && /b/.test(two.runError.reason), two.runError);
    const starIn = sw.reconcileWarmResult({ failed: [] }, { nodeFailed: [{ code: '*', reason: 'x' }], okCodes: [], runError: null, nowIso: NOW });
    ok('A6 failed[] 永不接受 code:*（Node 传入也丢弃）', starIn.failed.length === 0, starIn.failed);
  }

  // ===== A7 formatWarmLog 纯函数两例（直接调导出函数，不抠 server.js 源码）=====
  {
    const l1 = sw.formatWarmLog({ failed: [{ code: '801081.SI' }], runError: null });
    ok('A7 日志：failed=1 runError=0', /failed=1\b/.test(l1) && /runError=0\b/.test(l1), l1);
    const longReason = 'script-failed: ' + 'x'.repeat(80);
    const l2 = sw.formatWarmLog({ failed: [], runError: { reason: longReason } });
    const want = 'runError=1(' + longReason.slice(0, 40) + ')';
    ok('A7 日志：runError 非空含截断原因（前 40 字）且 failed=0', /failed=0\b/.test(l2) && l2.indexOf(want) !== -1 && !/failed=1\b/.test(l2), { l2, want });
    ok('A7 formatWarmLog 为导出纯函数（不依赖 server.js）', typeof sw.formatWarmLog === 'function');
  }

  // ===== 导出与兼容 =====
  {
    ok('导出齐全：新增 5 个纯函数 + r88 依赖的 appendFailed/pruneFailed 仍导出',
      ['normalizeReason', 'normalizeLegacyFailed', 'reconcileWarmResult', 'commitWarmResult', 'formatWarmLog', 'appendFailed', 'pruneFailed', '_indexFromRaw']
        .every(k => typeof sw[k] === 'function'), Object.keys(sw).filter(k => typeof sw[k] === 'function'));
    const norm = sw.normalizeReason('site-empty: site-empty: base-missing: 某错');
    ok('normalizeReason 剥尽多层已知前缀 → 某错', norm === '某错', norm);
  }

  console.log('[test_r89_runerror_split] ' + pass + '/' + (pass + fail) + ' 通过，失败 ' + fail);
  process.exit(fail === 0 ? 0 : 1);
})();