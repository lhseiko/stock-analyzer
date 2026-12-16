#!/usr/bin/env node
/**
 * scripts/test_etf_struct_gap.js — 20261218a 第 78 条 S1'/S2'/S3' 零网络守卫
 * 用隔离 data 目录 + 注入交易日历验证：
 *   §1 S1' 单一清单口径三态：清单无→报；清单有点有→不报；清单有点被剔除→不报（进 gaps/missingPointDates）
 *   §2 S3' 幽灵点收窄版去重：有同 snapshotDate 定稿点→丢弃；无对偶（盘中先行）→保留；末点不回退
 *   §3 报警窗口收窄：最近 10 个交易日逐一报，更早折叠成 olderCount
 *   §4 前端/后端关键文案与判据静态断言（含 shareShifted 推断分支、空心 symbol）
 * 不联网、不改系统时间、不碰真实 data/etf-flow（除只读静态断言）、业务 AI 调用 0。
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const ETF_PATH = path.join(ROOT, 'lib', 'etfFlow.js');
const PAGE_PATH = path.join(ROOT, 'public', 'js', 'etfFlowPage.js');

let pass = 0, fail = 0;
const ok = (cond, name) => { if (cond) { pass++; console.log('  ✓ ' + name); } else { fail++; console.error('  ✗ ' + name); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const write = (p, obj) => fs.writeFileSync(p, JSON.stringify(obj), 'utf8');

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etf-struct-gap-'));
  fs.mkdirSync(path.join(dir, 'pcf-cache'), { recursive: true });
  return dir;
}
function snapObj(date, shareDate, opts) {
  const o = opts || {};
  return {
    date, shareDate, settled: o.settled !== false, partial: false,
    etfs: o.invalid ? [{
      code: '510300', name: '沪深300ETF', group: 'csi300', groupLabel: '沪深300',
      nav: 4, navPerCu: null, cash: null, unit: 1000000, shares: 1e10, comps: [],
    }] : [{
      code: '510300', name: '沪深300ETF', group: 'csi300', groupLabel: '沪深300',
      nav: 4, navPerCu: 4, cash: 0.032, unit: 1000000, shares: 1e10, comps: [],
    }],
  };
}
const point = (date, snapshotDate, settled) => ({
  date, snapshotDate, settled, cashRatioPct: 0.8, stockRatioPct: 99.2, etfCount: 34,
});
const TRADING = ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-14', '2026-12-15', '2026-12-16']
  .map(d => ({ date: d, is_trading_day: true }));
const at = (iso) => new Date(iso);   // 北京 15:40 = 07:40Z（过 15:35 截止线）

(function run() {
  const fx = makeFixture();
  process.env.SA_ETF_FLOW_DIR = fx;
  delete require.cache[require.resolve(ETF_PATH)];
  const lib = require(ETF_PATH);

  // 快照：12-10 正常、12-11 数据被剔除、12-16 定稿（无 12-09/12-14/12-15 清单）
  write(path.join(fx, '20261210.json'), snapObj('20261210', '20261210'));
  write(path.join(fx, '20261211.json'), snapObj('20261211', '20261211', { invalid: true }));
  write(path.join(fx, '20261216.json'), snapObj('20261216', '20261216'));
  // 历史：12-09 有历史点但无清单（原盲区）；12-15 幽灵点（未定稿、溯源 12-16）
  write(path.join(fx, 'ratio-history.json'), {
    points: [point('20261209', '20261209', true), point('20261215', '20261216', false)],
  });

  const r = lib.cashPositionTrend({ now: at('2026-12-16T07:40:00Z'), getTradingDays: () => TRADING });

  console.log('=== §1 S1\' 单一清单口径三态 ===');
  ok(same(r.missingTradingDays, ['20261209', '20261214', '20261215']),
    "清单未落盘的 3 天报出（12-09 原盲区、12-14 双缺、12-15 幽灵同源）");
  ok(same(r.missingSnapshotDates, r.missingTradingDays),
    '双口径已合一：missingSnapshotDates ≡ missingTradingDays');
  ok(!r.missingTradingDays.includes('20261211'),
    '清单在、点被剔除的 12-11 不进黄条（不误报）');
  ok(same(r.missingPointDates, ['20261211']),
    '12-11 进 missingPointDates 防御位（admin 提示，不进黄条）');
  ok(r.gaps.some(g => String(g).includes('20261211')),
    '12-11 在 gaps 明细分流里可见（数据质量问题不吞掉）');
  ok(!r.missingTradingDays.includes('20261216'),
    '清单在、点由同日定稿快照生成的 12-16 不报（原误报已修）');

  console.log('=== §2 S3\' 幽灵点收窄版去重 ===');
  ok(!r.points.some(p => p.date === '20261215'),
    '幽灵点 12-15（settled:false 且存在同 snapshotDate=20261216 定稿点）已丢弃');
  ok(r.points.some(p => p.date === '20261216' && p.settled === true),
    '对偶定稿点 12-16 在位');
  ok(!r.unsettledDates.includes('20261215'), 'unsettledDates 不再残留 12-15');
  ok(String(r.points[r.points.length - 1].date) === '20261216', '末点 = 12-16，未回退');

  // 反例：无同源定稿点的盘中先行点必须保留（展示不断档）
  write(path.join(fx, 'ratio-history.json'), {
    points: [point('20261209', '20261209', true), point('20261217', '20261218', false)],
  });
  const r2 = lib.cashPositionTrend({ now: at('2026-12-16T07:40:00Z'), getTradingDays: () => TRADING });
  ok(r2.points.some(p => p.date === '20261217' && p.settled === false),
    '反例：12-17 盘中先行点无双源定稿点 → 保留，不被误删');

  console.log('=== §3 报警窗口收窄（最近 10 个交易日逐一报，更早折叠） ===');
  const many = [];
  for (let i = 2; i <= 24; i++) many.push('2026-11-' + String(i).padStart(2, '0'));
  const rowsMany = many.concat(['2026-12-15', '2026-12-16']).map(d => ({ date: d, is_trading_day: true }));
  // 起点往前挪到 11-02（有历史点、无清单），窗口才覆盖 30 个交易日、才有"更早"可折叠
  write(path.join(fx, 'ratio-history.json'), {
    points: [point('20261102', '20261102', true), point('20261209', '20261209', true)],
  });
  const r3 = lib.cashPositionTrend({ now: at('2026-12-16T07:40:00Z'), getTradingDays: () => rowsMany });
  ok(r3.missingTradingDays.length > 10, '构造出 >10 个缺失日（' + r3.missingTradingDays.length + '），折叠才有意义');
  ok(r3.missingTradingRecentDays.length <= 10,
    'recent 最多 10 个交易日（实际 ' + r3.missingTradingRecentDays.length + '）');
  ok(r3.missingTradingOlderCount === r3.missingTradingDays.length - r3.missingTradingRecentDays.length,
    'olderCount = 总数 − recent（折叠数可见，N 不丢）');
  ok(r3.missingTradingOlderCount > 0, '更早的缺失日确实被折叠（olderCount > 0）');

  console.log('=== §4 前端/后端静态断言 ===');
  const libSrc = fs.readFileSync(ETF_PATH, 'utf8');
  const pageSrc = fs.readFileSync(PAGE_PATH, 'utf8');
  ok(libSrc.includes('missingTradingDays = window.filter(d => !snapDates.has(d))'),
    'lib 判据逐字为单一清单口径 !snapDates.has(d)');
  ok(!libSrc.includes('missingTradingDays = window.filter(d => !pointDates.has(d))'),
    '旧点口径判据已不存在');
  ok(libSrc.includes('_settledSnaps') && libSrc.includes('lastCand >= lastRaw'),
    'lib 去重带通用式断言（不硬编码具体日期），末点回退即拒');
  const dedupStart = libSrc.indexOf('[20261218a 第78条 S3');
  const dedupSeg = libSrc.slice(dedupStart, libSrc.indexOf('  try {', dedupStart));
  ok(dedupSeg.length > 200 && !/(['"])2026\d{4}\1/.test(dedupSeg),
    '去重段无「具体日期字符串字面量」（按 snapshotDate 通用式判定，防一次性验收条件变永久死检查）');
  ok(pageSrc.includes('推断：份额未前进到标签日（置信度未记录）'),
    '前端 tooltip 推断分支文案在位');
  ok(pageSrc.includes('emptyCircle') && pageSrc.includes("String(p.date) !== String(p.snapshotDate"),
    'shareShifted=false 用空心 symbol（前端即时派生、后端零新字段）');
  ok(pageSrc.includes('结构缺口：') && pageSrc.includes('的申赎清单未落盘（该日结构缺失）'),
    '黄条文案改为「结构缺口 / 申赎清单未落盘」');
  ok(pageSrc.includes('另有 ${older} 天结构缺失'), '黄条折叠文案含 older 计数（N 可见）');
  ok(!pageSrc.includes('按口径不做推算填充'), '旧黄条文案已移除');

  delete process.env.SA_ETF_FLOW_DIR;
  try { fs.rmSync(fx, { recursive: true, force: true }); } catch (e) {}
  console.log('\n===== 第78条守卫：' + pass + ' 通过 / ' + fail + ' 失败 =====');
  process.exit(fail ? 1 : 0);
})();
