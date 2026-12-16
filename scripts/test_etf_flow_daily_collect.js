#!/usr/bin/env node
/**
 * scripts/test_etf_flow_daily_collect.js — 20261204a 第 17 条 S1/S2/S3/S5 零网络回归
 * 用注入 now / isTradingDay / collect / snapshotState 与隔离 data 目录验证：
 *   ①交易日到点触发、非交易日 0 次、已有 settled 不重复采、缺口双口径差集；
 *   ②反例：跨日守卫 ok:true 不算成功、attempt 上限 4 次。
 * 不改系统时间、不删真实快照、不调用业务模型、不发网络请求。
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const ETF_PATH = path.join(ROOT, 'lib', 'etfFlow.js');

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.error('  ✗ ' + name); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const write = (p, obj) => fs.writeFileSync(p, JSON.stringify(obj), 'utf8');
const bjNoon = (hm) => new Date('2026-12-04T' + hm + ':00Z');   // UTC+8：07:35Z = 北京 15:35

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etf-daily-test-'));
  fs.mkdirSync(path.join(dir, 'pcf-cache'), { recursive: true });
  return dir;
}
function writeSnap(dir, file, date, shareDate) {
  write(path.join(dir, file), {
    date, shareDate, settled: true, partial: false,
    etfs: [{
      code: '510300', name: '沪深300ETF', group: 'csi300', groupLabel: '沪深300',
      nav: 4, navPerCu: 4, cash: 0.032, unit: 1000000, shares: 1e10, comps: [],
    }],
  });
}

(async () => {
  const realDir = path.join(ROOT, 'data', 'etf-flow');
  const realBefore = fs.existsSync(realDir) ? fs.readdirSync(realDir).sort().join('|') : '';
  const etfFlow = require(ETF_PATH);

  console.log('=== §1 shouldCollectEtfSnapshot 四类断言 ===');
  const trading = () => true;
  const holiday = () => ({ is_trading_day: false });
  const base = { date: null, settled: false, attempt: 0 };
  {
    const r = etfFlow.shouldCollectEtfSnapshot({ now: bjNoon('07:34'), isTradingDay: trading, snapshotState: base });
    ok(!r.shouldCollect && r.reason === 'before-first-slot', '15:34 未到首槽 → 不采集');
  }
  {
    const r = etfFlow.shouldCollectEtfSnapshot({ now: bjNoon('07:35'), isTradingDay: trading, snapshotState: base });
    ok(r.shouldCollect === true && r.attempt === 1, '交易日 15:35 首槽 → 触发，attempt=1');
  }
  {
    const r = etfFlow.shouldCollectEtfSnapshot({ now: bjNoon('07:35'), isTradingDay: holiday, snapshotState: base });
    ok(!r.shouldCollect && r.reason === 'non-trading-day' && r.attempt === 0, '非交易日 → 0 次，reason=non-trading-day');
  }
  {
    const r = etfFlow.shouldCollectEtfSnapshot({
      now: bjNoon('07:35'), isTradingDay: trading,
      snapshotState: { date: '20261204', settled: true, attempt: 1 },
    });
    ok(!r.shouldCollect && r.reason === 'already-settled', '当日快照已定稿 → 早退，不重复采');
  }
  {
    const r = etfFlow.shouldCollectEtfSnapshot({
      now: bjNoon('08:10'), isTradingDay: trading, snapshotState: { date: null, settled: false, attempt: 1 },
    });
    ok(r.shouldCollect === true && r.attempt === 2, '16:10 第二槽、attempt=1 → 触发，attempt=2');
    const r2 = etfFlow.shouldCollectEtfSnapshot({
      now: bjNoon('08:10'), isTradingDay: trading, snapshotState: { date: null, settled: false, attempt: 2 },
    });
    ok(!r2.shouldCollect && r2.reason === 'slot-consume', '同一槽已试过 → 不重复触发');
  }
  {
    const r = etfFlow.shouldCollectEtfSnapshot({
      now: bjNoon('12:00'), isTradingDay: trading, snapshotState: { date: null, settled: false, attempt: 4 },
    });
    ok(!r.shouldCollect && r.reason === 'attempt-exhausted' && r.attempt === 4, '反例：attempt 已 4 次 → 上限封顶，不再采集');
  }
  {
    const r = etfFlow.shouldCollectEtfSnapshot({
      now: bjNoon('07:35'), isTradingDay: () => { throw new Error('calendar down'); }, snapshotState: base,
    });
    ok(!r.shouldCollect && r.reason === 'calendar-unavailable', '交易日历不可用 → fail safe，不采集');
  }

  console.log('=== §2 反例：跨日守卫 ok:true 不算成功 ===');
  const crossDay = {
    ok: true, date: '20261202', settled: true,
    gaps: ['节假日/跨日重采：tradeDate 20261202 已有定稿快照，保留原快照，不覆盖'],
  };
  ok(etfFlow.isEtfSnapshotCollectSuccess(crossDay, '20261204') === false, 'ok:true + 跨日重采 + 日期不是今日 → 判失败');
  ok(etfFlow.isEtfSnapshotCollectSuccess({ ok: true, date: '20261204', settled: true, gaps: [] }, '20261204') === true,
    'date=今日 + settled=true + 无跨日 gaps → 判成功');
  ok(etfFlow.isEtfSnapshotCollectSuccess({ ok: true, date: '20261204', settled: false, gaps: [] }, '20261204') === false,
    'settled=false → 判失败（盘中读数不算定稿）');

  console.log('=== §3 runEtfDailyCollect 编排（注入 collect，零外呼）===');
  {
    let called = 0;
    const r = await etfFlow.runEtfDailyCollect({
      now: bjNoon('07:35'), isTradingDay: trading,
      snapshotState: { date: null, settled: false, attempt: 0 },
      collectFn: async () => { called++; return { ok: true, date: '20261204', settled: true, gaps: [] }; },
    });
    ok(r.attempted && r.ok && r.attempt === 1 && called === 1, '15:35 注入 collect 成功 → 采 1 次、ok=true');
    const r2 = await etfFlow.runEtfDailyCollect({
      now: bjNoon('08:10'), isTradingDay: trading,
      snapshotState: { date: '20261204', settled: true, attempt: 1 },
      collectFn: async () => { called++; return { ok: true, date: '20261204', settled: true, gaps: [] }; },
    });
    ok(!r2.attempted && called === 1, '已定稿后重复触发 → collect 调用数仍为 1');
    const r3 = await etfFlow.runEtfDailyCollect({
      now: bjNoon('09:00'), isTradingDay: trading,
      snapshotState: { date: null, settled: false, attempt: 2 },
      collectFn: async () => { called++; return crossDay; },
    });
    ok(r3.attempted && r3.ok === false && r3.attempt === 3 && called === 2, '注入跨日假成功 → ok=false，attempt 递增到 3');
  }

  console.log('=== §4 双口径缺口差集（隔离 data 目录）===');
  {
    const fx = makeFixture();
    process.env.SA_ETF_FLOW_DIR = fx;
    delete require.cache[require.resolve(ETF_PATH)];
    const isolated = require(ETF_PATH);
    // 点日期 shareDate：20261201 / 20261204 来自快照；20261202 来自 ratio-history（历史快照已被清理）
    writeSnap(fx, '20261202.json', '20261202', '20261201');
    writeSnap(fx, '20261204.json', '20261204', '20261204');
    write(path.join(fx, 'ratio-history.json'), {
      points: [{ date: '20261202', snapshotDate: '20261202', settled: true, cashRatioPct: 0.82, stockRatioPct: 99.18, etfCount: 34 }],
    });
    const rows = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'].map(d => ({ date: d, is_trading_day: 1 }));
    let seenEnd = '';
    const r = isolated.cashPositionTrend({
      now: bjNoon('07:30'),   // 北京 15:30 < 15:35 → 窗口截止 12-03
      getTradingDays: (q) => { seenEnd = q.end; return rows; },
    });
    ok(seenEnd === '20261203', '未到 15:35 → 缺口窗口截止 20261203（不把今天算缺口）');
    ok(same(r.missingTradingDays, ['20261201', '20261203']), "[20261218a 第78条] 双口径合一后 missingTradingDays 与运维口径同值=['20261201','20261203']（12-01 清单未落盘→报，原错报点变真缺口）");
    ok(same(r.missingSnapshotDates, ['20261201', '20261203']), "运维口径 missingSnapshotDates=['20261201','20261203']");
    ok(r.ok === true && r.points.length === 3, '合并点数 3，未新增推算点');

    // 真实 getRange() 把 SQLite 0/1 归一成 boolean，注入 1 与 true 两种口径都要识别
    const rb = isolated.cashPositionTrend({
      now: bjNoon('07:30'),
      getTradingDays: () => rows.map(x => ({ date: x.date, is_trading_day: true })),
    });
    ok(same(rb.missingTradingDays, ['20261201', '20261203']) && same(rb.missingSnapshotDates, ['20261201', '20261203']), '[20261218a 第78条] boolean true 同样识别为交易日，且两口径同值');

    const r0 = isolated.cashPositionTrend({
      now: bjNoon('07:30'), getTradingDays: () => [],
    });
    ok(same(r0.missingTradingDays, []) && same(r0.missingSnapshotDates, []), '日历 0 行 → 两字段均为空数组（不误报）');
    delete process.env.SA_ETF_FLOW_DIR;
    delete require.cache[require.resolve(ETF_PATH)];
  }

  console.log('=== §5 接线与 S4 守卫（只读）===');
  {
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const page = fs.readFileSync(path.join(ROOT, 'public', 'js', 'etfFlowPage.js'), 'utf8');
    const health = fs.readFileSync(path.join(ROOT, 'routes', 'healthRoutes.js'), 'utf8');
    // [A2 20261205d] 判据与文案同改 d：bump 脚本只改判据不改中文文案，故此处手工对齐。
    // [第24条 20261206c] 改成「与 server.js 同源比对」：bump 只覆盖带版本断言语境的行，
    // 写死字面量会在每次升戳后误报（本轮 a→b 就红了一次）。改为运行时读 server.js 的
    // APP_VERSION 再与 healthRoutes 比对——比原来是更严的「两处必须一致」，不是放宽。
    const curVer = (server.match(/const APP_VERSION = '(\d{8}[a-z])'/) || [])[1];
    ok(!!curVer, `server.js 能解析出 APP_VERSION（实际 ${curVer}）`);
    ok(curVer && health.includes(curVer), `healthRoutes.js 版本串与 server.js 同源一致（${curVer}）`);
    ok(server.includes('startEtfSnapshotScheduler()') && server.includes('runEtfDailyCollectTick'), 'server.js 已接 S1 调度与 S2 启动补偿');
    ok(page.includes('etfTrendGap') && page.includes('renderTrendGap'), '前端黄条为图表兄弟节点，由 renderTrendGap 更新');
    const hist = JSON.parse(fs.readFileSync(path.join(realDir, 'ratio-history.json'), 'utf8'));
    const pts = Array.isArray(hist.points) ? hist.points : [];
    ok(!pts.some(p => p && p.date === '20261203'), 'S4=A：ratio-history 无 20261203 推算点');
  }
  const realAfter = fs.existsSync(realDir) ? fs.readdirSync(realDir).sort().join('|') : '';
  ok(realAfter === realBefore, '真实 data/etf-flow 文件清单零变化（测试全在临时目录）');

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常:', e && e.message); process.exit(1); });
