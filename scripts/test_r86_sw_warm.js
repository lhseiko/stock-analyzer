// scripts/test_r86_sw_warm.js — 第 86 条守卫：申万成分白名单预热 4 条（纯桩，不联网、不跑 python）
// 口径来源：dialogue/86-申万成分明细补数/07-最终方案.md §四 S3（会签三签齐）+ 11-拍板两项全 A
// ①python 侧 {failed:1} → 不抛错、返回值带 failed 明细 ②合并后每码 members.length===count
// ③白名单为空 → {skipped:true} 不空转 ④白名单恰为 6 个（锁名单，防回退）
const fs = require('fs');
const path = require('path');
const sw = require('../lib/swConstituents');

const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'sw-warm-fixture.json'), 'utf8'));
const DATE = '2026-12-16';
const EXPECT = ['801053.SI', '801081.SI', '801125.SI', '801153.SI', '801193.SI', '801194.SI'];

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; } else { fail += 1; console.log('FAIL', name, extra == null ? '' : JSON.stringify(extra).slice(0, 400)); }
}
function clone(o) { return JSON.parse(JSON.stringify(o)); }
/** 假文件层：current 可变，read 返回当前 raw 的索引视图；写 failed 只动内存 */
function mkEnv() {
  const st = { raw: clone(FIXTURE), writes: [] };
  const read = () => sw._indexFromRaw(clone(st.raw), DATE);
  const appendFailed = (date, entries) => { st.writes.push({ date, entries }); return true; };
  return { st, read, appendFailed };
}

(async () => {
  // ===== ① python 侧 1 个码失败（failed:1）→ 不抛错、返回值带明细 =====
  {
    const env = mkEnv();
    env.st.raw.industries.find(i => i.code === '801081.SI').members = [];
    env.st.raw.industries.find(i => i.code === '801081.SI').match = null;
    env.st.raw.failed = [{ code: '801081.SI', name: '半导体', reason: 'Timeout: 30s' }];
    const calls = [];
    const run = async (mode) => { calls.push(mode); return { ok: true, summary: { failed: 1, membersFilled: 5 } }; };
    let threw = null, r = null;
    try { r = await sw.warmMembers({ today: DATE, runScript: run, readFile: env.read, appendFailed: env.appendFailed }); } catch (e) { threw = String(e && e.message); }
    ok('① 有失败也不抛错', !threw, threw);
    ok('① 返回值带 failed 明细（点名 801081.SI + 原因）',
      !!r && r.failed.some(f => f.code === '801081.SI' && /site-empty|Timeout/.test(String(f.reason))), r && r.failed);
    ok('① 其余 5 码算 filled', !!r && r.filled === 5, r && { filled: r.filled, total: r.codes.length });
    ok('① 失败进了当日 failed[]（留痕不静默）', env.st.writes.length === 1 && env.st.writes[0].entries.length >= 1, env.st.writes);
    ok('① 只调 members、因当日文件已在故不跑 index', calls.length === 1 && calls[0] === 'members', calls);
  }

  // ===== ② 合并后每码 members.length === count =====
  {
    const env = mkEnv();
    const run = async () => ({ ok: true, summary: { failed: 0, membersFilled: 6 } });
    const r = await sw.warmMembers({ today: DATE, runScript: run, readFile: env.read, appendFailed: env.appendFailed });
    ok('② 6 码全 filled 且 ok=true', r.ok === true && r.filled === 6 && r.failed.length === 0, { ok: r.ok, filled: r.filled, failed: r.failed });
    const bad = r.detail.filter(d => !d.ok || d.members !== d.count);
    ok('② 每码 members.length === count', bad.length === 0, bad);
  }

  // ===== ③ 白名单为空 → skipped，不空转 =====
  {
    const env = mkEnv();
    let called = 0;
    const run = async () => { called += 1; return { ok: true, summary: {} }; };
    const r = await sw.warmMembers({ codes: [], today: DATE, runScript: run, readFile: env.read, appendFailed: env.appendFailed });
    ok('③ 空名单返回 skipped:true', r.ok === true && r.skipped === true && r.filled === 0, r);
    ok('③ 空名单不调脚本、不写 failed[]', called === 0 && env.st.writes.length === 0, { called, writes: env.st.writes.length });
  }

  // ===== ④ 白名单恰为 6 个（锁名单防回退）=====
  ok('④ WARM_CODES 恰为 6 个', Array.isArray(sw.WARM_CODES) && sw.WARM_CODES.length === 6, sw.WARM_CODES);
  ok('④ 名单内容与 11-拍板并集逐字一致', JSON.stringify(sw.WARM_CODES) === JSON.stringify(EXPECT), sw.WARM_CODES);

  // ===== 补：当日清单缺失 → 先 index-only 再 members（Trae M1 硬前置）=====
  {
    const env = mkEnv();
    let missing = true;
    const read = () => (missing ? null : env.read());
    const calls = [];
    const run = async (mode) => {
      calls.push(mode);
      if (mode === 'index') { missing = false; return { ok: true, summary: { industryCount: 131 } }; }
      return { ok: true, summary: { failed: 0, membersFilled: 6 } };
    };
    const r = await sw.warmMembers({ today: DATE, runScript: run, readFile: read, appendFailed: env.appendFailed });
    ok('补 缺当日清单时先 index-only 再 members（顺序锁死）',
      JSON.stringify(calls) === JSON.stringify(['index', 'members']) && r.filled === 6, { calls, filled: r.filled });
  }

  // ===== 补：python env 缺失 → failed 写明 env-missing，不静默、不抛 =====
  {
    const env = mkEnv();
    const run = async () => ({ ok: false, envMissing: true, reason: '未找到 Python 解释器（scripts/sw_constituents.py 无法运行）' });
    const r = await sw.warmMembers({ today: DATE, runScript: run, readFile: () => null, appendFailed: env.appendFailed });
    ok('补 env 缺失 → failed[0] 点明 env-missing 且不抛',
      r.ok === false && r.failed.length === 1 && /env-missing/.test(r.failed[0].reason), r.failed);
    ok('补 env 缺失也要留痕（appendFailed 被调用）', env.st.writes.length === 1, env.st.writes.length);
  }

  // ===== 补：全部补齐 → 清掉「已补齐的码」的假失败记录（真跑发现的坑，动手动脚点见 lib 注释）=====
  {
    const env = mkEnv();
    const pruned = [];
    const run = async () => ({ ok: true, summary: { failed: 1, membersFilled: 6 } });
    const r = await sw.warmMembers({ today: DATE, runScript: run, readFile: env.read, appendFailed: env.appendFailed, pruneFailed: (d, codes) => { pruned.push({ d, codes }); return 1; } });
    ok('补 全补齐时按「仅 ok 的码」清假失败', pruned.length === 1 && JSON.stringify(pruned[0].codes) === JSON.stringify(EXPECT), pruned);
    ok('补 全补齐时不写 failed[]，且 prune 与 appendFailed 不并存',
      r.ok === true && r.failed.length === 0 && env.st.writes.length === 0, { writes: env.st.writes.length, ok: r.ok });
  }

  // ===== 补：仍有失败 → 不得 prune（不许粉饰）=====
  {
    const env = mkEnv();
    env.st.raw.industries.find(i => i.code === '801081.SI').members = [];
    env.st.raw.industries.find(i => i.code === '801081.SI').match = null;
    let pruned = 0;
    const run = async () => ({ ok: true, summary: { failed: 1, membersFilled: 5 } });
    const r = await sw.warmMembers({ today: DATE, runScript: run, readFile: env.read, appendFailed: env.appendFailed, pruneFailed: () => { pruned += 1; return 0; } });
    ok('补 有失败就不 prune（失败记录必须留着）', pruned === 0 && r.ok === false && env.st.writes.length === 1, { pruned, writes: env.st.writes.length, ok: r.ok });
  }

  console.log('[test_r86_sw_warm] ' + pass + '/' + (pass + fail) + ' 通过，失败 ' + fail);
  process.exit(fail === 0 ? 0 : 1);
})();
