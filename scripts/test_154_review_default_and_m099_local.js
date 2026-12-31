#!/usr/bin/env node
'use strict';
/**
 * 第154条 S4：本地零网络回归测试（业务模型调用 0）
 * 覆盖：
 *  A. asOfTradingDate 与 server.js history defaultDate 契约
 *  B. /api/exam/config 旧字段不变、只增 m099Local（内存调用 router handler，不监听端口）
 *  C. N1 门禁单一权威：shortCircuitLocalM099 / localAiBlocked / localAiBlockResult 三函数同源
 *  D. desktop_launcher 第三标记可选/继承/重复/非法 fail-closed + apply_outsource_switch 保留第三标记
 *  E. stockReviewUI 默认日期、404 空态清旧卡片、手动历史日期、loadHistory 契约、m099Outsource 解耦
 *  F. 151 重试调度器放行/拦截；runWatchlistBatch/runPoolBatch 测试钩子空批次不短路不调模型
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TASK_DIR = path.join(ROOT, 'dialogue', '154-复盘日期失败');
const results = [];
let pass = 0;
let fail = 0;

function ok(cond, msg) {
  if (cond) { pass++; results.push({ status: 'pass', msg }); console.log('  ✓ ' + msg); }
  else { fail++; results.push({ status: 'fail', msg }); console.log('  ✗ ' + msg); }
}
function eq(actual, expected, msg) {
  let same = true;
  try { assert.deepStrictEqual(actual, expected); } catch (e) { same = false; }
  ok(same, msg + (same ? '' : '（实际=' + JSON.stringify(actual) + ' 期望=' + JSON.stringify(expected) + '）'));
}
function throwsCode(fn, code, msg) {
  let got = null;
  try { fn(); } catch (e) { got = e && e.code ? e.code : String(e && e.message || e); }
  ok(got === code, msg + (got === code ? '' : '（实际=' + got + ' 期望=' + code + '）'));
}
function shaFile(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* 临时目录清理失败不影响结论 */ } }

/* ══════════ A. 默认日期函数与 history 契约 ══════════ */
console.log('\n[A] asOfTradingDate 与 server.js history defaultDate');
{
  const cal = require('../lib/cnTradingCalendar');
  eq(cal.asOfTradingDate('2026-12-29'), '2026-12-29', '2026-12-29 交易日 → defaultDate=2026-12-29');
  eq(cal.asOfTradingDate('2026-12-28'), '2026-12-28', '2026-12-28 交易日 → defaultDate=2026-12-28');
  eq(cal.asOfTradingDate('2026-12-27'), '2026-12-25', '2026-12-27 周日 → 上一交易日 2026-12-25');
  eq(cal.asOfTradingDate('2026-12-26'), '2026-12-25', '2026-12-26 周六 → 上一交易日 2026-12-25');
  eq(cal.asOfTradingDate('2026-10-01'), '2026-09-30', '2026-10-01 国庆休市 → 上一交易日 2026-09-30');

  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const idx = srv.indexOf("app.get('/api/stock-review/:symbol/history'");
  const block = idx >= 0 ? srv.slice(idx, idx + 900) : '';
  ok(idx > 0, 'server.js 存在 GET /api/stock-review/:symbol/history');
  ok(block.includes('req.query.today') && block.includes('validReviewDate(todayParam)'), 'history 支持可选 today 并校验日期');
  ok(block.includes("const { asOfTradingDate } = require('./lib/cnTradingCalendar')"), 'history 复用 lib/cnTradingCalendar.asOfTradingDate');
  ok(block.includes('const defaultDate = asOfTradingDate(today)'), 'history 计算 defaultDate = asOfTradingDate(today)');
  ok(/res\.json\(\{ success: true, symbol: req\.params\.symbol, reviews: stockReview\.listReviews\(req\.params\.symbol\), defaultDate, today \}\)/.test(block), 'history 保留 reviews 并新增 defaultDate/today');
}

/* ══════════ B. /api/exam/config 旧字段不变、只增 m099Local ══════════ */
console.log('\n[B] /api/exam/config（内存调用，不监听端口）');
{
  const router = require('../lib/examRoutes');
  const layer = router.stack.find((l) => l.route && l.route.path === '/config');
  ok(!!layer, 'examRoutes 存在 /config 路由');
  const handler = layer.route.stack[0].handle;
  const saved = { EXAM_OUTSOURCE: process.env.EXAM_OUTSOURCE, EXAM_M099_LOCAL: process.env.EXAM_M099_LOCAL, EXAM_M008_LOCAL_CARD: process.env.EXAM_M008_LOCAL_CARD };
  function callConfig(over) {
    for (const k of Object.keys(saved)) delete process.env[k];
    for (const k of Object.keys(over)) if (over[k] !== undefined) process.env[k] = over[k];
    let out = null;
    handler({ query: {}, body: {}, headers: {} }, { json(x) { out = x; }, status() { return this; } });
    for (const k of Object.keys(saved)) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    return out;
  }
  const cfgOff = callConfig({});
  const cfgOn = callConfig({ EXAM_OUTSOURCE: 'on' });
  const cfgLocal = callConfig({ EXAM_OUTSOURCE: 'on', EXAM_M099_LOCAL: 'on' });
  eq(Object.keys(cfgOff).sort(), ['asOf', 'badge', 'm008LocalCard', 'm099Local', 'outsource', 'reviewCycle'], 'config 字段集合=旧 5 字段 + m099Local');
  eq(cfgOff.outsource, false, '默认 outsource=false');
  eq(cfgOff.m099Local, false, '默认 m099Local=false（无新标记）');
  eq(cfgOn.outsource, true, 'EXAM_OUTSOURCE=on → outsource=true');
  eq(cfgOn.m099Local, false, 'EXAM_OUTSOURCE=on 且无 EXAM_M099_LOCAL → m099Local=false');
  eq(cfgLocal.outsource, true, 'EXAM_OUTSOURCE=on + EXAM_M099_LOCAL=on → outsource=true（全局字段不变）');
  eq(cfgLocal.m099Local, true, 'EXAM_OUTSOURCE=on + EXAM_M099_LOCAL=on → m099Local=true');
  eq(cfgLocal.m008LocalCard, cfgOn.m008LocalCard, 'm008LocalCard 旧字段值不变');
  eq(cfgLocal.badge, { done_ext: '外', local: '本', other: '不标' }, 'badge 旧字段值不变');
  eq(cfgLocal.asOf, cfgOn.asOf, 'asOf 旧字段值不变');
  eq(cfgLocal.reviewCycle, cfgOn.reviewCycle, 'reviewCycle 旧字段值不变');
}

/* ══════════ C. N1 门禁单一权威 ══════════ */
console.log('\n[C] N1 三函数同源 + 其他 12 done_ext/A 类仍拦');
{
  const G = require('../lib/examGate');
  eq(G.DONE_EXT_IDS.length, 16, 'done_ext 仍为 16 个');
  eq(G.GATED_LOCAL_MODULES.length, 13, 'GATED_LOCAL_MODULES 仍为 13 个');
  eq(G.DELETED_LOCAL_MODULES.slice().sort(), ['M023', 'M036', 'M083'], 'A 类永拦集合 M023/M036/M083 不变');

  const envOff = { EXAM_OUTSOURCE: 'off', EXAM_M099_LOCAL: 'on' };
  const envOn = { EXAM_OUTSOURCE: 'on' };
  const envLocal = { EXAM_OUTSOURCE: 'on', EXAM_M099_LOCAL: 'on' };

  eq(typeof G.m099LocalEnabled, 'function', 'examGate 导出 m099LocalEnabled');
  for (const v of ['on', 'ON', ' on ', '1', ' 1 ', 'On']) ok(G.m099LocalEnabled({ EXAM_M099_LOCAL: v }) === true, 'm099LocalEnabled("' + v + '")=true');
  for (const v of ['off', '0', 'yes', '', '   ', 'false']) ok(G.m099LocalEnabled({ EXAM_M099_LOCAL: v }) === false, 'm099LocalEnabled("' + v + '")=false');
  eq(G.m099LocalEnabled({}), false, '缺省无 EXAM_M099_LOCAL → false（fail-closed）');

  // 无新标记：149 原行为不变
  eq(G.shortCircuitLocalM099(envOn), true, 'EXAM_OUTSOURCE=on 无新标记：shortCircuitLocalM099=true');
  eq(G.localAiBlocked('M099', envOn), true, 'EXAM_OUTSOURCE=on 无新标记：localAiBlocked(M099)=true');
  ok(G.localAiBlockResult('M099', envOn) !== null, 'EXAM_OUTSOURCE=on 无新标记：localAiBlockResult(M099) 非 null');
  eq(G.shortCircuitLocalM099({ EXAM_OUTSOURCE: 'off' }), false, 'EXAM_OUTSOURCE=off 无新标记：shortCircuitLocalM099=false');

  // 有新标记：三函数同源放行 M099
  eq(G.shortCircuitLocalM099(envLocal), false, 'on+EXAM_M099_LOCAL=on：shortCircuitLocalM099=false');
  eq(G.localAiBlocked('M099', envLocal), false, 'on+EXAM_M099_LOCAL=on：localAiBlocked(M099)=false');
  eq(G.localAiBlockResult('M099', envLocal), null, 'on+EXAM_M099_LOCAL=on：localAiBlockResult(M099)=null');
  eq(G.shortCircuitLocalM099({ EXAM_OUTSOURCE: 'on', EXAM_M099_LOCAL: '1' }), false, 'on+EXAM_M099_LOCAL=1 同样放行');

  // 其他 12 个 done_ext 仍拦
  const others = G.GATED_LOCAL_MODULES.filter((id) => id !== 'M099');
  eq(others.length, 12, '除 M099 外仍有 12 个受控本地模块');
  for (const id of others) {
    ok(G.localAiBlocked(id, envLocal) === true, 'on+EXAM_M099_LOCAL=on：' + id + ' 仍 blocked');
    ok(G.localAiBlockResult(id, envLocal) !== null, 'on+EXAM_M099_LOCAL=on：' + id + ' localAiBlockResult 仍非 null');
  }
  // A 类永拦（即使 EXAM_OUTSOURCE=off 且新标记 on）
  for (const id of G.DONE_EXT_A) ok(G.localAiBlocked(id, envOff) === true, 'EXAM_OUTSOURCE=off+M099标记 on：A 类 ' + id + ' 永拦');
  // EXAM_OUTSOURCE=off 无副作用
  for (const id of G.GATED_LOCAL_MODULES) ok(G.localAiBlocked(id, envOff) === false, 'EXAM_OUTSOURCE=off+M099标记 on：' + id + ' 不拦（无副作用）');

  // 统一入口顺序：A 类 → GATED → M099 → M008/outsource
  const gateSrc = fs.readFileSync(path.join(ROOT, 'lib', 'examGate.js'), 'utf8');
  const iDel = gateSrc.indexOf('DELETED_LOCAL_MODULES.includes(id)');
  const iGated = gateSrc.indexOf('GATED_LOCAL_MODULES.includes(id)');
  const iM099 = gateSrc.indexOf("id === 'M099' && m099LocalEnabled(env)");
  const iM008 = gateSrc.indexOf("id === 'M008'");
  ok(iDel > 0 && iGated > iDel && iM099 > iGated && iM008 > iM099, 'M099 例外位于 localAiBlocked 统一入口内（A 类之后、GATED 之后、M008/outsource 之前）');
  ok(/function shortCircuitLocalM099\(env\) \{\s*return localAiBlocked\('M099', env\);\s*\}/.test(gateSrc), 'shortCircuitLocalM099 保持 thin wrapper 同源');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  ok((srv.match(/shortCircuitLocalM099\(\)/g) || []).length >= 5, 'server.js 仍保留 >=5 个 shortCircuitLocalM099() 调用点');
  ok(srv.includes('EXAM_M099_LOCAL 未开启'), 'N6：server.js 跳过日志区分标记状态');
}

/* ══════════ D. desktop_launcher 第三标记 + apply_outsource_switch 保留 ══════════ */
console.log('\n[D] desktop_launcher 第三标记与 apply_outsource_switch 保留');
{
  const L = require('../scripts/desktop_launcher');
  function makeVbs(out, m008, m099) {
    const lines = [
      'Option Explicit',
      'WshShell.Environment("PROCESS")("EXAM_OUTSOURCE") = "' + out + '"',
      'WshShell.Environment("PROCESS")("EXAM_M008_LOCAL_CARD") = "' + m008 + '"',
    ];
    if (m099 !== undefined) lines.push('WshShell.Environment("PROCESS")("EXAM_M099_LOCAL") = "' + m099 + '"');
    lines.push('');
    return lines.join('\r\n');
  }
  eq(L.parseStartMarkers(makeVbs('on', 'on')), { examOutsource: 'on', m008LocalCard: 'on' }, '无第三标记仍返回两键对象（兼容 test_153）');
  eq(L.parseStartMarkers(makeVbs('on', 'off', 'on')), { examOutsource: 'on', m008LocalCard: 'off', m099Local: 'on' }, '第三标记 on → 追加 m099Local=on');
  eq(L.parseStartMarkers(makeVbs('off', 'on', 'off')), { examOutsource: 'off', m008LocalCard: 'on', m099Local: 'off' }, '第三标记 off → 追加 m099Local=off');
  throwsCode(() => L.parseStartMarkers(makeVbs('on', 'on', 'on') + 'WshShell.Environment("PROCESS")("EXAM_M099_LOCAL") = "off"\r\n'), 'MARKER_DUPLICATE_EXAM_M099_LOCAL', '第三标记重复 → MARKER_DUPLICATE_EXAM_M099_LOCAL');
  throwsCode(() => L.parseStartMarkers(makeVbs('on', 'on', 'maybe')), 'MARKER_INVALID_EXAM_M099_LOCAL', '第三标记非法值 → MARKER_INVALID_EXAM_M099_LOCAL');
  throwsCode(() => L.parseStartMarkers([
    'Option Explicit',
    "' WshShell.Environment(\"PROCESS\")(\"EXAM_M099_LOCAL\") = \"on\"",
    'WshShell.Environment("PROCESS")("EXAM_OUTSOURCE") = "on"',
    'WshShell.Environment("PROCESS")("EXAM_M008_LOCAL_CARD") = "on"',
    '',
  ].join('\r\n')), 'MARKER_INVALID_EXAM_M099_LOCAL', '第三标记被注释 → MARKER_INVALID_EXAM_M099_LOCAL');

  const envBase = { EXAM_M099_LOCAL: 'off', PATH: 'x' };
  const envWith = L.buildLaunchEnv(envBase, { examOutsource: 'on', m008LocalCard: 'on', m099Local: 'on' });
  eq(envWith.EXAM_M099_LOCAL, 'on', 'buildLaunchEnv 有第三标记时强制覆盖冲突的父 env');
  const envNoBaseKey = L.buildLaunchEnv({ PATH: 'x' }, { examOutsource: 'on', m008LocalCard: 'on' });
  ok(!Object.prototype.hasOwnProperty.call(envNoBaseKey, 'EXAM_M099_LOCAL'), 'buildLaunchEnv 无第三标记时不写 EXAM_M099_LOCAL 键');
  const envNoMarkerKeepsBase = L.buildLaunchEnv({ EXAM_M099_LOCAL: 'off', PATH: 'x' }, { examOutsource: 'on', m008LocalCard: 'on' });
  eq(envNoMarkerKeepsBase.EXAM_M099_LOCAL, 'off', 'buildLaunchEnv 无第三标记时不强改父 env（继承）');

  const vbsReal = fs.readFileSync(path.join(ROOT, 'start.vbs'), 'utf8');
  const batReal = fs.readFileSync(path.join(ROOT, 'start.bat'), 'utf8');
  const realMarkers = L.parseStartMarkers(vbsReal);
  eq(realMarkers.m099Local, 'on', '生产 start.vbs 第三标记=on');
  ok(/^set "EXAM_M099_LOCAL=on"$/m.test(batReal), '生产 start.bat 第三标记=on');
  ok(/^set "EXAM_OUTSOURCE=on"$/m.test(batReal) && /^set "EXAM_M008_LOCAL_CARD=on"$/m.test(batReal), 'start.bat 原两行标记仍在');
  const check = L.buildCheckResult({ root: ROOT, execPath: process.execPath, env: { PATH: '' } });
  eq(check.markers.m099Local, 'on', 'buildCheckResult 回显 markers.m099Local=on');
  eq(check.env.EXAM_M099_LOCAL, 'on', 'buildCheckResult 回显 env.EXAM_M099_LOCAL=on');

  // apply_outsource_switch.js：on/off 替换只改前两标记，第三标记原样保留
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r154-apply-'));
  const switchScript = path.join(ROOT, 'scripts', 'apply_outsource_switch.js');
  const prodVbsHashBefore = shaFile(path.join(ROOT, 'start.vbs'));
  const prodBatHashBefore = shaFile(path.join(ROOT, 'start.bat'));
  try {
    for (const mode of ['off', 'on']) {
      fs.copyFileSync(path.join(ROOT, 'start.vbs'), path.join(tmp, 'start.vbs'));
      fs.copyFileSync(path.join(ROOT, 'start.bat'), path.join(tmp, 'start.bat'));
      const evDir = path.join(tmp, 'ev-' + mode);
      const args = [switchScript, '--mode', mode, '--root', tmp, '--evidence-dir', evDir];
      if (mode === 'on') args.push('--confirm-production-switch', '--user-authorization', '测试授权', '--authorization-anchor', 'test_154 临时副本', '--accept-empty-feed');
      const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', windowsHide: true });
      ok(r.status === 0, 'apply_outsource_switch --mode ' + mode + ' 临时副本退出码 0' + (r.status === 0 ? '' : '（' + String(r.stderr || r.stdout || '').slice(0, 160) + '）'));
      const vbs = fs.readFileSync(path.join(tmp, 'start.vbs'), 'utf8');
      const bat = fs.readFileSync(path.join(tmp, 'start.bat'), 'utf8');
      ok(vbs.includes('WshShell.Environment("PROCESS")("EXAM_OUTSOURCE") = "' + mode + '"'), 'apply ' + mode + '：start.vbs EXAM_OUTSOURCE=' + mode);
      ok(bat.includes('set "EXAM_OUTSOURCE=' + mode + '"'), 'apply ' + mode + '：start.bat EXAM_OUTSOURCE=' + mode);
      ok(vbs.includes('WshShell.Environment("PROCESS")("EXAM_M099_LOCAL") = "on"'), 'apply ' + mode + '：start.vbs 第三标记保留=on');
      ok(bat.includes('set "EXAM_M099_LOCAL=on"'), 'apply ' + mode + '：start.bat 第三标记保留=on');
      ok(fs.existsSync(evDir) && fs.readdirSync(evDir).length >= 1, 'apply ' + mode + '：证据仅写入临时 evidence-dir');
    }
    eq(shaFile(path.join(ROOT, 'start.vbs')), prodVbsHashBefore, 'apply 临时副本测试不改生产 start.vbs');
    eq(shaFile(path.join(ROOT, 'start.bat')), prodBatHashBefore, 'apply 临时副本测试不改生产 start.bat');
    ok(shaFile(path.join(ROOT, 'scripts', 'apply_outsource_switch.js')) === 'c680d40f6d257ed420916a95cd5be8267c1e83adac756210774530ca64602700', 'apply_outsource_switch.js 未被修改（sha256 不变）');
  } finally { rmrf(tmp); }
}

/* ══════════ E. 前端 stockReviewUI（vm 仿真，零网络） ══════════ */
console.log('\n[E] stockReviewUI 默认日期 / 404 空态 / 契约 / m099Outsource');
function makeUi(config, routes) {
  const ids = ['tab-stockreview', 'sr-style', 'srDate', 'srRun', 'srPrev', 'srNext', 'srCard', 'srMeta', 'srBanner', 'srStatus', 'srExamFeed', 'srMistakes'];
  const els = {};
  for (const id of ids) {
    els[id] = {
      id, innerHTML: '', value: '', max: '', min: '', title: '', textContent: '', disabled: false, hidden: false,
      style: {}, _handlers: {},
      addEventListener(ev, fn) { this._handlers[ev] = fn; },
      removeAttribute(k) { this[k] = ''; },
      querySelector(sel) { return String(this.innerHTML).includes('sr-loading') ? {} : null; },
    };
  }
  const root = els['tab-stockreview'];
  root.querySelector = function (sel) {
    const id = String(sel || '').replace('#', '');
    return els[id] || { addEventListener() {} };
  };
  const document = {
    getElementById(id) { return els[id] || null; },
    createElement() { return { id: '', textContent: '', appendChild() {} }; },
    head: { appendChild() {} },
    addEventListener() {},
  };
  const calls = [];
  const badgeCalls = [];
  const sandbox = {
    window: null, document,
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, encodeURIComponent, Date,
    ExamBadge: { applyM099Lookup(x) { badgeCalls.push(x); }, doubleOk() { return true; } },
  };
  sandbox.window = sandbox;
  sandbox['fetch'] = async function (url, opts) {
    const u = String(url);
    calls.push({ url: u, method: (opts && opts.method) || 'GET', body: opts && opts.body });
    const m = routes(u, opts || {});
    if (!m) return { ok: false, status: 404, json: async () => ({ success: false, error: 'unmatched stub: ' + u }) };
    return { ok: m.status >= 200 && m.status < 300, status: m.status, json: async () => m.body };
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public', 'js', 'stockReviewUI.js'), 'utf8'), sandbox);
  const UI = sandbox.window.StockReviewUI;
  const T = UI && UI.__test;
  return { els, root, document, calls, badgeCalls, UI, T, config };
}
function baseRoutes(cfg, extra) {
  return function (url, opts) {
    if (extra && typeof extra === 'function') {
      const hit = extra(url, opts);
      if (hit) return hit;
    }
    if (url === '/api/exam/config') return { status: 200, body: cfg };
    if (url.indexOf('/api/exam/mistakes?module=M099') === 0) return { status: 200, body: { ok: true, list: [], freq: [], highFreq: [], caliber: {} } };
    if (url.indexOf('/api/exam/feed/M099/lookup?') === 0) return { status: 404, body: { ok: false, availableDates: ['2026-12-21', '2026-12-22', '2026-12-23'] } };
    if (url === '/api/stock-review/601318/history') return { status: 200, body: { success: true, symbol: '601318', reviews: [{ date: '2026-12-28' }, { date: '2026-12-21' }], defaultDate: '2026-12-29', today: '2026-12-29' } };
    if (url === '/api/stock-review/601318/2026-12-29') return { status: 404, body: { success: false, error: '该日期无复盘记录' } };
    return null;
  };
}

(async function main() {
  try {
    // E1：m099Local=on（全局 outsource 仍 on）→ 默认读 29、404 置今日空态清旧卡、外部答案仍查询、手动 12-28 可看、runToday 走本地生成
    const runReview = { date: '2026-12-29', symbol: '601318', name: '中国平安', markdown: '29号生成正文', marks: {}, llm: { model: 'fake', degraded: false } };
    const histReview28 = { date: '2026-12-28', symbol: '601318', name: '中国平安', markdown: '28号历史复盘正文', marks: {}, llm: { model: 'fake', degraded: false } };
    let historyPayload = { success: true, symbol: '601318', reviews: [{ date: '2026-12-28' }, { date: '2026-12-21' }], defaultDate: '2026-12-29', today: '2026-12-29' };
    const ui1 = makeUi({ outsource: true, m099Local: true }, baseRoutes({ outsource: true, m099Local: true }, function (url, opts) {
      if (url === '/api/stock-review/601318/history') return { status: 200, body: historyPayload };
      if (url === '/api/stock-review/601318/2026-12-28' && (!opts.method || opts.method === 'GET')) return { status: 200, body: { success: true, review: histReview28 } };
      if (url === '/api/stock-review/601318/run' && opts.method === 'POST') return { status: 200, body: { success: true, review: runReview } };
      return null;
    }));
    ok(ui1.T && typeof ui1.T.loadHistory === 'function' && typeof ui1.T.viewDate === 'function' && typeof ui1.T.todayStr === 'function', 'stockReviewUI 导出测试入口 loadHistory/viewDate/todayStr');
    ui1.els.srDate.value = '2026-12-28'; // 模拟脏的旧日期
    ui1.els.srCard.innerHTML = '<div class="sr-cache">旧卡片 2026-12-28 残留</div>';
    ui1.els.srMeta.innerHTML = '<span class="sr-chip">旧 meta</span>';
    ui1.els.srBanner.style.display = 'block'; ui1.els.srBanner.innerHTML = '旧横幅';
    ui1.els.srRun.disabled = false; ui1.els.srRun.textContent = '旧按钮';
    await ui1.UI.onTabSwitch('601318', '中国平安');
    eq(ui1.T.state.symbol, '601318', 'onTabSwitch 写入当前股票 601318');
    eq(ui1.els.srDate.value, '2026-12-29', '打开 601318 默认日期=2026-12-29（不回落 12-28）');
    eq(ui1.T.state.defaultDate, '2026-12-29', 'state.defaultDate=2026-12-29');
    eq(ui1.T.todayStr(), '2026-12-29', 'todayStr() 与后端 defaultDate 同口径');
    ok(ui1.calls.some((c) => c.url === '/api/stock-review/601318/history'), 'onTabSwitch 调用 history');
    ok(ui1.calls.some((c) => c.url === '/api/stock-review/601318/2026-12-29' && c.method === 'GET'), 'onTabSwitch 走按日期 GET /601318/2026-12-29');
    ok(!ui1.calls.some((c) => c.url === '/api/stock-review/601318'), 'onTabSwitch 不再调用 latest GET /api/stock-review/:symbol');
    ok(String(ui1.els.srCard.innerHTML).includes('今日（2026-12-29）暂无复盘'), '404 显式置「今日（2026-12-29）暂无复盘」空态');
    ok(!String(ui1.els.srCard.innerHTML).includes('旧卡片'), '404 清空 #srCard 旧卡片残留');
    eq(ui1.els.srMeta.innerHTML, '', '404 清空旧 #srMeta');
    eq(ui1.els.srBanner.innerHTML, '', '404 清空旧 #srBanner');
    eq(ui1.els.srBanner.style.display, 'none', '404 隐藏旧 #srBanner');
    eq(ui1.T.state.m099Local, true, 'state.m099Local=true');
    eq(ui1.T.state.m099Outsource, false, 'state.m099Outsource=false（全局 on + m099Local on）');
    eq(ui1.els.srRun.disabled, false, 'm099Local on：生成按钮可用（与 m099Outsource 解耦）');
    eq(ui1.els.srRun.textContent, '生成今日复盘', 'm099Local on：按钮文案恢复正常');
    ok(ui1.calls.some((c) => c.url.indexOf('/api/exam/feed/M099/lookup?target=601318&date=2026-12-29') === 0), '外部答案仍按全局 examOutsource 只读查询（m099Local 不关闭外部查询）');

    // loadHistory 契约与不覆盖手动选日
    ui1.els.srDate.value = '2026-12-28';
    const histRet = await ui1.T.loadHistory('601318');
    ok(histRet && typeof histRet === 'object' && !Array.isArray(histRet), 'loadHistory 返回契约对象（非数组）');
    ok(Array.isArray(histRet.reviews) && histRet.reviews.length === 2, 'loadHistory 返回 reviews 数组');
    eq(histRet.defaultDate, '2026-12-29', 'loadHistory 返回 defaultDate');
    eq(histRet.today, '2026-12-29', 'loadHistory 返回 today');
    eq(ui1.els.srDate.value, '2026-12-28', 'loadHistory 不回落/不覆盖当前手动选中的 2026-12-28');
    eq(ui1.els.srDate.max, '2026-12-29', 'loadHistory 将日历 max 设为 today=2026-12-29');

    // 手动选 12-28 仍可看历史卡
    await ui1.T.viewDate('601318', '2026-12-28');
    eq(ui1.els.srDate.value, '2026-12-28', '手动查看 12-28 时 #srDate 同步为 2026-12-28');
    ok(String(ui1.els.srCard.innerHTML).includes('28号历史复盘正文'), '手动选 12-28 渲染历史卡正文');
    ok(!String(ui1.els.srCard.innerHTML).includes('暂无复盘'), '手动选 12-28 有记录时不显示空态');

    // m099Local on 时 runToday 不被外部模式短路：按钮点击触发 POST /run
    ui1.els.srDate.value = '2026-12-29';
    ui1.T.syncRunButtonLabel();
    eq(ui1.els.srRun.textContent, '生成今日复盘', '选回今日按钮文案=生成今日复盘');
    if (ui1.els.srRun._handlers.click) await ui1.els.srRun._handlers.click();
    ok(ui1.calls.some((c) => c.url === '/api/stock-review/601318/run' && c.method === 'POST'), 'm099Local on：点击生成走 POST /run（未短路）');
    ok(String(ui1.els.srCard.innerHTML).includes('29号生成正文'), 'm099Local on：本地生成结果正常渲染');

    // E2：m099Local=false（外部模式）→ 按钮停用、空态为外部文案、外部查询仍保留
    const ui2 = makeUi({ outsource: true, m099Local: false }, baseRoutes({ outsource: true, m099Local: false }));
    ui2.els.srDate.value = '2026-12-28';
    ui2.els.srCard.innerHTML = '<div class="sr-cache">旧卡片残留</div>';
    await ui2.UI.onTabSwitch('601318', '中国平安');
    eq(ui2.T.state.m099Outsource, true, 'm099Local=false + outsource=true → state.m099Outsource=true');
    eq(ui2.els.srDate.value, '2026-12-29', '外部模式默认日期仍=2026-12-29');
    eq(ui2.els.srRun.disabled, true, 'm099Outsource=true：生成按钮停用');
    eq(ui2.els.srRun.textContent, '本地生成已停用（外部试卷模式）', 'm099Outsource=true：按钮文案=本地生成已停用（外部试卷模式）');
    ok(String(ui2.els.srCard.innerHTML).includes('今日（2026-12-29）暂无复盘'), '外部模式 404 仍置「今日（2026-12-29）暂无复盘」空态');
    ok(!String(ui2.els.srCard.innerHTML).includes('旧卡片'), '外部模式 404 清空旧卡片');
    ok(String(ui2.els.srCard.innerHTML).includes('外部试卷模式不新调本地模型'), '外部模式空态文案含外部模式说明');
    ok(ui2.calls.some((c) => c.url.indexOf('/api/exam/feed/M099/lookup?target=601318&date=2026-12-29') === 0), '外部模式仍只读查询 M099 外部答案');
    eq(ui2.calls.filter((c) => c.method === 'POST' && c.url.indexOf('/run') >= 0).length, 0, '外部模式 onTabSwitch 不触发任何 /run POST');
  } catch (e) {
    fail++; results.push({ status: 'fail', msg: '前端测试异常：' + String(e && e.stack || e) });
    console.log('  ✗ 前端测试异常：' + String(e && e.stack || e));
  }

  /* ══════════ F. 151 调度器放行 / 批量测试钩子不调模型 ══════════ */
  console.log('\n[F] 151 重试调度器与批量测试钩子（不调模型）');
  try {
    const { createStockReviewRetryScheduler } = require('../lib/stockReviewRetry');
    const savedOut = process.env.EXAM_OUTSOURCE, savedLocal = process.env.EXAM_M099_LOCAL;
    const mkTimer = () => { const timers = []; return { timers, setTimeout(fn, delay) { timers.push({ fn, delay }); return timers.length; } }; };
    const flush = () => new Promise((r) => setTimeout(r, 0));
    try {
      // 拦截：EXAM_OUTSOURCE=on 无新标记
      delete process.env.EXAM_M099_LOCAL; process.env.EXAM_OUTSOURCE = 'on';
      const tm1 = mkTimer(); const calls1 = []; const logs1 = []; const warns1 = [];
      const s1 = createStockReviewRetryScheduler({
        runWatchlist: async (d) => { calls1.push(['watchlist', d]); return { generated: 1, degraded: 0, skipped: 0, failed: 0, retryRound: true, skipReasons: {} }; },
        runPool: async (d) => { calls1.push(['pool', d]); return { generated: 1, degraded: 0, skipped: 0, failed: 0, retryRound: true, skipReasons: {} }; },
        setTimeout: tm1.setTimeout, log: (m) => logs1.push(String(m)), warn: (m) => warns1.push(String(m)),
      });
      eq(s1.schedule('watchlist', '2026-12-29'), true, '无新标记：watchlist 排程成功');
      tm1.timers[0].fn(); await flush();
      eq(calls1.length, 0, '无新标记：到点被 gate 短路，不调 runner');
      ok(logs1.some((l) => l.includes('跳过：EXAM_OUTSOURCE=on')), '无新标记：跳过日志含 EXAM_OUTSOURCE=on（兼容 test_151）');
      ok(logs1.some((l) => l.includes('EXAM_M099_LOCAL 未开启')), 'N6：跳过日志区分第三标记状态');
      eq(warns1.length, 0, '无新标记跳过无异常 warn');

      // 放行：EXAM_OUTSOURCE=on + EXAM_M099_LOCAL=on
      process.env.EXAM_OUTSOURCE = 'on'; process.env.EXAM_M099_LOCAL = 'on';
      const tm2 = mkTimer(); const calls2 = []; const logs2 = []; const warns2 = [];
      const s2 = createStockReviewRetryScheduler({
        runWatchlist: async (d) => { calls2.push(['watchlist', d]); return { generated: 1, degraded: 0, skipped: 0, failed: 0, retryRound: true, skipReasons: {} }; },
        runPool: async (d) => { calls2.push(['pool', d]); return { generated: 1, degraded: 0, skipped: 0, failed: 0, retryRound: true, skipReasons: {} }; },
        setTimeout: tm2.setTimeout, log: (m) => logs2.push(String(m)), warn: (m) => warns2.push(String(m)),
      });
      s2.schedule('pool', '2026-12-29'); tm2.timers[0].fn(); await flush();
      eq(JSON.stringify(calls2), JSON.stringify([['pool', '2026-12-29']]), 'EXAM_M099_LOCAL=on：默认 gate 放行，到点仅调 runPool');
      eq(warns2.length, 0, 'EXAM_M099_LOCAL=on：到点执行无 warn');
      ok(!logs2.some((l) => l.includes('跳过：EXAM_OUTSOURCE=on')), 'EXAM_M099_LOCAL=on：不写跳过日志');
    } finally {
      if (savedOut === undefined) delete process.env.EXAM_OUTSOURCE; else process.env.EXAM_OUTSOURCE = savedOut;
      if (savedLocal === undefined) delete process.env.EXAM_M099_LOCAL; else process.env.EXAM_M099_LOCAL = savedLocal;
    }

    // 批量入口：空测试钩子不触网不调模型；EXAM_M099_LOCAL=on 下 gate 为放行态
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'r154-stockreview-'));
    const savedDir = process.env.SA_STOCK_REVIEW_DIR;
    try {
      process.env.SA_STOCK_REVIEW_DIR = tmpData;
      process.env.EXAM_OUTSOURCE = 'on'; process.env.EXAM_M099_LOCAL = 'on';
      const sr = require('../lib/stockReview');
      const G = require('../lib/examGate');
      eq(G.shortCircuitLocalM099(), false, 'EXAM_M099_LOCAL=on：运行时 gate 对 M099 放行');
      sr.__setTestHooks({ watchlistRows: [], poolRows: [] });
      const w = await sr.runWatchlistBatch('2026-12-29', { retryRound: true });
      const p = await sr.runPoolBatch('2026-12-29', { retryRound: true });
      ok(w && w.total === 0 && w.generated === 0 && w.failed === 0 && w.retryRound === true, 'runWatchlistBatch 放行可执行（空测试钩子：total=0/无模型）');
      ok(p && p.total === 0 && p.generated === 0 && p.failed === 0 && p.retryRound === true, 'runPoolBatch 放行可执行（空测试钩子：total=0/无模型）');
      sr.__setTestHooks(null);
    } finally {
      if (savedDir === undefined) delete process.env.SA_STOCK_REVIEW_DIR; else process.env.SA_STOCK_REVIEW_DIR = savedDir;
      delete process.env.EXAM_OUTSOURCE; delete process.env.EXAM_M099_LOCAL;
      rmrf(tmpData);
    }

    // 静态契约：server 五处调用均经过同源 gate，未新增裸标记判断
    const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    ok(!/process\.env\.EXAM_M099_LOCAL|env\.EXAM_M099_LOCAL/.test(srv), 'server.js 不直接读取 EXAM_M099_LOCAL（统一走 lib/examGate，日志文字除外）');
    const uiSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'stockReviewUI.js'), 'utf8');
    ok(/function todayStr\(\)[\s\S]{0,120}state\.defaultDate/.test(uiSrc), '前端 todayStr() 优先取后端 state.defaultDate');
    ok(/state\.m099Outsource = state\.examOutsource && !state\.m099Local/.test(uiSrc), '前端 m099Outsource 定义 = examOutsource && !m099Local');
    ok(/if \(state\.examOutsource\) \{\s*if \(!state\.m099Local\) \{[\s\S]{0,240}loadM099Feed\(symbol, targetDate\);[\s\S]{0,40}return;/.test(uiSrc), 'runToday 短路按 m099Local 解耦（保留外部答案刷新）');
    ok(/const is404 = \(e && e\.status === 404\)/.test(uiSrc) && /if \(card\) card\.innerHTML = '<div class="sr-empty">' \+ esc\(emptyMsg\) \+ '<\/div>';/.test(uiSrc), '前端 404 显式清空并写空态');
    const viewStart = uiSrc.indexOf('async function viewDate(');
    const iLoadFalse = viewStart >= 0 ? uiSrc.indexOf('setLoading(false);', viewStart) : -1;
    const iEmptyWrite = viewStart >= 0 ? uiSrc.indexOf("if (card) card.innerHTML = '<div class=\"sr-empty\">' + esc(emptyMsg) + '</div>';", viewStart) : -1;
    ok(iLoadFalse > viewStart && iEmptyWrite > iLoadFalse, '空态写入顺序在 setLoading(false) 之后');
  } catch (e) {
    fail++; results.push({ status: 'fail', msg: 'F 测试异常：' + String(e && e.stack || e) });
    console.log('  ✗ F 测试异常：' + String(e && e.stack || e));
  }

  // 结果与证据
  const summary = { task: 154, kind: 'local-zero-network', node: process.version, ts: new Date().toISOString(), pass, fail, total: pass + fail, zeroNetwork: true, modelCalls: 0, results };
  try {
    const evDir = path.join(TASK_DIR, 'outbox', 'evidence');
    fs.mkdirSync(evDir, { recursive: true });
    fs.writeFileSync(path.join(evDir, 'r154-local-tests.json'), JSON.stringify(summary, null, 2), 'utf8');
  } catch (e) { console.log('  ⚠ 测试证据落盘失败（不影响退出码）：' + (e && e.message || e)); }
  console.log('\n== 第154条本地测试：通过 ' + pass + ' / 失败 ' + fail + ' ==');
  process.exit(fail ? 1 : 0);
})();