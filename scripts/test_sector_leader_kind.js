#!/usr/bin/env node
/**
 * @test-scope: local —— 零外网；仅 127.0.0.1 随机端口，数据层全部受控桩。
 * 第15条：leaderKind 映射 → 真实路由源码透传 → 前端真实渲染方法。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const childProcess = require('child_process');
const express = require('express');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail === undefined ? '' : ' → ' + JSON.stringify(detail))); }
}
function section(name) { console.log('\n== ' + name + ' =='); }
function stub(file, exports) {
  const p = require.resolve(file);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
  return p;
}
const parseSwSectorName = (raw) => ({
  name: String(raw || '').replace(/Ⅱ$/, ''), rawName: String(raw || ''), swLevel: '二级',
});
const thsRanking = {
  sectorDate: '2026-12-03',
  allSectors: [{ name: '软件开发Ⅱ', swLevel: '二级', changePct: 2.1, netInflow: 1.23, leader: 'THS领涨股' }],
};
const stockDataPath = stub(path.join(ROOT, 'lib/stockData.js'), {
  parseSwSectorName,
  SW_LEVEL_UNIFIED: '二级',
  getEastmoneySectorRanking: async () => ({ allSectors: [] }),
  getThsSectorRanking: async () => thsRanking,
});

let curlMode = 'ok';
const originalExecFile = childProcess.execFile;
childProcess.execFile = function (file, args, options, cb) {
  process.nextTick(() => {
    if (curlMode === 'fail') return cb(new Error('受控 push2 断源'));
    const u = new URL(args[args.length - 1]);
    const stat = u.searchParams.get('stat');
    const row = stat === '1'
      ? { f14: '半导体Ⅱ', f3: 1.2, f62: 2e8, f84: 5e7, f66: 1e8, f72: 1e8, f204: 'Push今日股' }
      : { f14: '半导体Ⅱ', f3: 1.2, f164: 5e8, f172: 1e8, f257: 'Push五日股' };
    cb(null, JSON.stringify({ data: { diff: [row] } }));
  });
};

function get(port, route) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: route }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    }).on('error', reject);
  });
}

const mkEl = () => ({
  innerHTML: '', textContent: '', style: {}, dataset: {},
  classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; },
  appendChild() {}, insertAdjacentHTML() {},
});
function appSandbox() {
  const els = {};
  const s = {
    console, URL, Date, Math, JSON, Number, String, Array, Object, Promise, RegExp, Error,
    isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    fetch: () => Promise.resolve({ json: () => ({}) }),
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    navigator: { userAgent: 'node' }, location: { href: '', search: '' },
    document: {
      addEventListener() {}, getElementById(id) { return els[id] || (els[id] = mkEl()); },
      querySelector() { return null; }, querySelectorAll() { return []; },
      createElement() { return mkEl(); }, body: mkEl(),
    },
    Chart: function () { return {}; }, echarts: { init() { return { setOption() {}, resize() {} }; } },
    alert() {},
  };
  s.window = s; s.globalThis = s; s.self = s;
  vm.createContext(s);
  return s;
}

(async () => {
  let server = null;
  try {
    section('1. 映射层：东财 DC / push2 f204+f257 / 同花顺');
    stub(path.join(ROOT, 'lib/emDataCenter.js'), {
      REPORTS: { INDUSTRY_FUNDFLOW: 'RPT_INDUSTRY_FUNDFLOW' },
      latestTradeDate: async () => '2026-12-03', shiftDate: () => '2026-11-18',
      fetchReport: async () => [{
        TRADE_DATE: '2026-12-03', BOARD_NAME: '半导体Ⅱ', CHANGE_RATE: 1.2,
        NET_INFLOW: 2e8, SMALLDEAL_NET: 5e7, SUPERDEAL_NET: 1e8, BIGDEAL_NET: 1e8,
        MAX_NETINFLOW_SEC: 'DC净流入股',
      }],
    });
    const dcPath = require.resolve(path.join(ROOT, 'lib/sectorFundFlowEmDc.js'));
    delete require.cache[dcPath];
    const dc = await require(dcPath).getEmDcSectorCapitalFlow();
    ok(dc.todayInflowTop5[0].leader === 'DC净流入股' && dc.todayInflowTop5[0].leaderKind === 'inflowMax',
      'DC 实际 tile：MAX_NETINFLOW_SEC → inflowMax', dc.todayInflowTop5[0]);
    ok(!Object.prototype.hasOwnProperty.call(dc.fiveDayMaxInflow, 'leaderKind'),
      'DC 近5日 sumTile 不标 kind');

    stub(dcPath, { getEmDcSectorCapitalFlow: async () => { throw new Error('受控 DC 不可用'); } });
    const scPath = require.resolve(path.join(ROOT, 'lib/sectorCapitalFlow.js'));
    delete require.cache[scPath];
    const sc = require(scPath);
    const push2 = await sc.getSectorCapitalFlow(true);
    ok(push2.todayInflowTop5[0].leader === 'Push今日股' && push2.todayInflowTop5[0].leaderKind === 'inflowMax',
      'push2 今日 f204 → inflowMax', push2.todayInflowTop5[0]);
    ok(push2.fiveDayMaxInflow && push2.fiveDayMaxInflow.leader === 'Push五日股'
      && push2.fiveDayMaxInflow.leaderKind === 'inflowMax'
      && typeof push2.fiveDayMaxInflow.leader === 'string',
    'push2 五日 f257 → inflowMax，leader 仍是字符串', push2.fiveDayMaxInflow);

    curlMode = 'fail';
    const ths = await sc.getSectorCapitalFlow(true);
    ok(ths.source.includes('同花顺') && ths.todayInflowTop5[0].leaderKind === 'gainLead',
      '受控双东财源失败 → 同花顺真领涨 → gainLead', ths.todayInflowTop5[0]);

    section('2. 路由层：执行 server.js 中真实路由源码，spread 原样透传');
    const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const route = serverSrc.match(/app\.get\('\/api\/sector-capital-flow',[\s\S]*?\n\}\);/);
    ok(!!route, '找到 /api/sector-capital-flow 真实路由源码');
    const app = express();
    const mockedPayload = { ok: true, source: '受控源', todayInflowTop5: [{ name: '软件开发', leader: 'THS领涨股', leaderKind: 'gainLead' }] };
    new Function('app', 'getSectorCapitalFlow', route[0])(app, async () => mockedPayload);
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    const routed = await get(server.address().port, '/api/sector-capital-flow');
    ok(routed.status === 200 && routed.body.success === true
      && routed.body.todayInflowTop5[0].leaderKind === 'gainLead',
    'GET /api/sector-capital-flow 保留嵌套 leaderKind', routed.body);
    await new Promise((resolve) => server.close(resolve));
    server = null;

    section('3. 渲染层：真实 App.buildCapitalFlowHtml 五例 + 五日防回归');
    const sandbox = appSandbox();
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8') + '\n;globalThis.__App = App;', sandbox, { timeout: 10000 });
    const App = sandbox.__App;
    const render = (tile, fiveDay) => App.buildCapitalFlowHtml({
      ok: true, source: '受控源', date: '2026-12-03',
      todayInflowTop5: tile ? [tile] : [], todayOutflowTop5: [], retailInflowTop5: [], retailOutflowTop5: [],
      fiveDayMaxInflow: fiveDay || null, fiveDayMaxOutflow: null,
      retailFiveDayMaxInflow: null, retailFiveDayMaxOutflow: null,
    });
    const base = { name: '软件开发', swLevel: '二级', mainNet: 1, changePct: 1.2 };
    ok(render({ ...base, leader: '甲', leaderKind: 'gainLead' }).includes('领涨：甲'), 'gainLead → 领涨');
    ok(render({ ...base, leader: '乙', leaderKind: 'inflowMax' }).includes('净流入最大：乙'), 'inflowMax → 净流入最大');
    ok(render({ ...base, leader: '丙' }).includes('净流入最大：丙'), '缺失 kind → 保守净流入最大');
    ok(render({ ...base, leader: '丁', leaderKind: 'futureKind' }).includes('净流入最大：丁'), '未知枚举 → 保守净流入最大');
    const emptyLeader = render({ ...base, leader: '', leaderKind: 'gainLead' });
    ok(emptyLeader.includes('主力净流：+1.00亿') && !emptyLeader.includes('领涨：'), 'leader 空 → 主力净流回退，不带个股前缀');
    const fiveDayHtml = render(null, { ...base, mainNet: 5, leader: '五日股', leaderKind: 'inflowMax' });
    ok(fiveDayHtml.includes('近5日净流入最大') && !/领涨：|净流入最大：/.test(fiveDayHtml), '五日卡不渲染个股前缀');

    section('4. 静态边界与 quick 分类');
    const appSrc = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
    ok((appSrc.match(/it\.leaderKind === 'gainLead'/g) || []).length === 2,
      '资金流卡与涨跌幅卡两个渲染器都按同一白名单判断');
    const stockSrc = fs.readFileSync(stockDataPath, 'utf8');
    ok(/leader: d\.f128 \|\| '',\s*leaderKind: 'gainLead'/.test(stockSrc)
      && /leader: s\.leader \|\| '',\s*leaderKind: 'gainLead'/.test(stockSrc)
      && /MAX_NETINFLOW_SEC[\s\S]{0,100}leaderKind: 'inflowMax'/.test(stockSrc),
    'stockData 三处行映射：f128/THS=gainLead，DC=inflowMax');
    const runnerSrc = fs.readFileSync(path.join(ROOT, 'scripts/run_all_tests.js'), 'utf8');
    const classifier = runnerSrc.match(/function needsNetwork\(src\) \{[\s\S]*?\n\}/);
    const box = {};
    vm.createContext(box);
    vm.runInContext(classifier[0] + '\nthis.result = needsNetwork(' + JSON.stringify(fs.readFileSync(__filename, 'utf8')) + ');', box);
    ok(box.result === false, 'run_all_tests quick 分类 net=false，新用例会被实际执行');
  } catch (e) {
    fail++;
    console.error('  ✗ 未捕获异常：', e && e.stack || e);
  } finally {
    childProcess.execFile = originalExecFile;
    if (server) await new Promise((resolve) => server.close(resolve));
  }
  console.log(`\n===== 第15条 leaderKind 零网络测试：${pass} 通过 / ${fail} 失败 =====`);
  process.exitCode = fail ? 1 : 0;
})();
