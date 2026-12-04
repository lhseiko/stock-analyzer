#!/usr/bin/env node
/**
 * scripts/test_etf_flow_sharedate_collision.js — 第06条 V1-V7 守卫
 * 场景：两份快照 shareDate 相同但份额已变（11-27/11-30 事故，19.7 亿被吞）。
 * 全部在隔离目录 SA_ETF_FLOW_DIR 内构造快照，不碰生产 data/。
 *
 * V1 碰撞 → overlap:true 且 dShares 全 null（不许估算值）
 * V2 gap 含「披露日」关键词
 * V3 重标后 510300 dShares = −1,973,700,000（±0.5%）
 * V4 再跑一次台账不重复入账（幂等）
 * V5 baselineOnly 字段仍存在且 server.js:1283 消费逻辑不变（源码守卫）
 * V6 全量重标未发生（生产 20261117~20261127 快照 md5 与脚本基线一致）
 * V7 12-01 场景 Δ 不含 −19.7 亿（不二次计入）
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.error('  ✗ ' + name); }
}
const write = (p, obj) => fs.writeFileSync(p, JSON.stringify(obj), 'utf8');
const md5 = (p) => crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex');

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etf-collision-test-'));
  fs.mkdirSync(path.join(dir, 'pcf-cache'), { recursive: true });
  return dir;
}
function loadEtf(dir) {
  process.env.SA_ETF_FLOW_DIR = dir;
  delete require.cache[require.resolve(path.join(ROOT, 'lib/etfFlow.js'))];
  return require(path.join(ROOT, 'lib/etfFlow.js'));
}
function releaseEtf() {
  delete process.env.SA_ETF_FLOW_DIR;
  delete require.cache[require.resolve(path.join(ROOT, 'lib/etfFlow.js'))];
}

// 单只 510300 的快照夹具（份额取真实事故值）
const SHARES_BASE = 57637387700;   // 11-27
const SHARES_NOW = 55663687700;    // 11-30
const UNIT = 900000;
const NAV = 4.1397;
function makeSnap(date, shareDate, shares, extra) {
  return Object.assign({
    date, shareDate, savedAt: `2026-${date.slice(4, 6)}-${date.slice(6)}T15:56:00.000Z`,
    settled: true, partial: false,
    etfs: [{ code: '510300', name: '沪深300ETF', group: 'csi300', groupLabel: '沪深300', nav: NAV, unit: UNIT, shares, comps: [] }],
  }, extra || {});
}

(async () => {
  console.log('=== V1/V2 碰撞场景：shareDate 相同、份额已变 ===');
  const dir1 = makeFixture();
  {
    write(path.join(dir1, '20261127.json'), makeSnap('20261127', '20261127', SHARES_BASE));
    write(path.join(dir1, '20261130.json'), makeSnap('20261130', '20261127', SHARES_NOW)); // 故意撞车（重标前）
    const etf = loadEtf(dir1);
    const c = etf.computeFromSnapshots('20261130');
    ok(c.ok === false && c.overlap === true, 'V1：碰撞返回 overlap:true');
    ok((c.etfs || []).every(e => e.dShares == null && e.baskets == null && e.netAmount == null), 'V1：所有 dShares/baskets/netAmount 为 null（无估算值）');
    ok((c.reason || '').indexOf('披露日') >= 0, 'V2：reason 含「披露日」关键词');
    ok((c.reason || '').indexOf('疑披露日标注冲突') >= 0, 'V2：reason 标注「疑披露日标注冲突」（份额已变分支）');
    ok(c.degradedReason === 'overlap', 'V1：calc.degradedReason = overlap');
    releaseEtf();
  }

  console.log('=== V3/V4 重标后：份额差正确入账 + 台账幂等 ===');
  const dir2 = makeFixture();
  {
    write(path.join(dir2, '20261127.json'), makeSnap('20261127', '20261127', SHARES_BASE));
    write(path.join(dir2, '20261130.json'), makeSnap('20261130', '20261130', SHARES_NOW)); // 重标后
    const etf = loadEtf(dir2);
    const c = etf.computeFromSnapshots('20261130');
    ok(c.ok === true, 'V3：重标后 ok:true（守卫放行）');
    const e = (c.etfs || []).find(x => x.code === '510300');
    const expected = SHARES_NOW - SHARES_BASE;   // −1,973,700,000
    ok(e && e.dShares != null && Math.abs(e.dShares - expected) / Math.abs(expected) <= 0.005,
      `V3：510300 dShares=${e && e.dShares}（期望 ${expected}，±0.5%）`);
    const ledger = JSON.parse(fs.readFileSync(path.join(dir2, 'ledger.json'), 'utf8'));
    const daysAfter1 = ledger.days, cumAfter1 = JSON.stringify(ledger.cum || {});
    etf.computeFromSnapshots('20261130');
    const ledger2 = JSON.parse(fs.readFileSync(path.join(dir2, 'ledger.json'), 'utf8'));
    ok(ledger2.days === daysAfter1 && JSON.stringify(ledger2.cum || {}) === cumAfter1,
      `V4：再跑台账不重复入账（days=${daysAfter1} 不变）`);
    releaseEtf();
  }

  console.log('=== V5 baselineOnly 字段保留 + server.js 消费守卫 ===');
  {
    const src = fs.readFileSync(path.join(ROOT, 'lib/etfFlow.js'), 'utf8');
    ok(/baselineOnly:\s*true/.test(src), 'V5：降级路径 baselineOnly: true 仍在');
    const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    ok(/baselineOnly:\s*!!r\.baselineOnly/.test(srv), 'V5：server.js:1283 baselineOnly 透传未改');
    // getEtfFlow() 会触发实时 collect（盘中采集会新建当日快照，无法稳定复现静态降级场景），
    // 故 V5 用源码契约守卫：降级路径 factor 必须带 baselineOnly:true + etfFlowStatus，且该字段取 calc.overlap。
    // 实际降级行为由 V1（calc.degradedReason='overlap'）与线上 API 抽检（验收项）覆盖。
    ok(/baselineOnly:\s*true[\s\S]{0,300}etfFlowStatus:\s*statusMeta\([^)]*calc\.overlap/.test(src),
      'V5：降级 factor 同时带 baselineOnly:true 与 etfFlowStatus(degradedReason=overlap)');
    ok(/etfFlowStatus:\s*statusMeta\(calc\.snapshotDate,\s*null\)/.test(src),
      'V5：正常路径 factor 带 etfFlowStatus（前端状态条数据源，随 factor 原样透传）');
    releaseEtf();
  }

  console.log('=== V6 生产历史快照防篡改（时间无关断言） ===');
  {
    // 20261204 第 4 期返工 D1：原断言硬编码「必须是 20261118~20261127 共 8 份」，
    // 随 lib/etfFlow.js KEEP_DAYS=10 滚动清理必然反复过期。
    // 改为时间无关：(1) 现存日期快照数量 ≥ 8；(2) baseline 里有记录的日期，md5 必须逐位一致（防篡改）；
    // baseline 里没记录的日期（滚动新增）只记录不校验——不伪造缺失快照，也不依赖具体哪 8 份。
    const prodDir = path.join(ROOT, 'data', 'etf-flow');
    const baseline = {
      '20261118': '37cdcadc75f3e77388a88b16d4c2ca36',
      '20261119': 'dd7ff80821a03bd498ee96b55e53c20f',
      '20261120': '62fc4ae5ef6e8ee8287933c1814aeb82',
      '20261123': '237269d609ef866cbeee2d23e8e8605e',
      '20261124': '26970daca78f6b0d2a3b6b7747696d7c',
      '20261125': '489d49ad9948080a9c557d17a1a62ab8',
      '20261126': '59e9cc1a43ac44c6e5d92d450e32d2be',
      '20261127': 'dbfa5ca0f733f7e265feb86ea00d4a66',
    };
    // 动态收集目录内现存的日期快照（8 位数字 .json，排除 .backup / ledger / ratio-history / stock-*）
    const existing = fs.readdirSync(prodDir)
      .filter(f => /^\d{8}\.json$/.test(f))
      .map(f => f.replace(/\.json$/, ''))
      .sort();
    ok(existing.length >= 8, `V6：现存日期快照数量 ≥ 8（防篡改下限；实际 ${existing.length} 份：${existing.join(',')}）`);
    let allSame = true;
    let checked = 0;
    for (const date of existing) {
      if (!baseline[date]) continue; // 滚动新增快照，不在动工基线内，不校验
      const p = path.join(prodDir, date + '.json');
      const actual = md5(p);
      if (actual !== baseline[date]) {
        allSame = false;
        console.error(`    ${date} md5 不符：实际 ${actual}，基线 ${baseline[date]}`);
      }
      checked++;
    }
    ok(checked > 0 && allSame,
      `V6：baseline 覆盖的 ${checked} 份快照 md5 与动工前逐位一致（全量重标未发生；滚动清理的日期不伪造）`);
    const s30 = JSON.parse(fs.readFileSync(path.join(prodDir, '20261130.json'), 'utf8'));
    ok(s30.shareDate === '20261130', 'V6：仅 20261130.json shareDate 改为 20261130');

    // O-D1：baseline 缺失日期显式列出 + 断言只允许出现在 KEEP_DAYS 窗口外
    const etfSrc = fs.readFileSync(path.join(ROOT, 'lib/etfFlow.js'), 'utf8');
    const keepDaysMatch = etfSrc.match(/const\s+KEEP_DAYS\s*=\s*(\d+)/);
    const KEEP_DAYS = keepDaysMatch ? parseInt(keepDaysMatch[1], 10) : 10;
    const missingDates = Object.keys(baseline).filter(d => !existing.includes(d)).sort();
    console.log(`    O-D1 baseline 缺失日期：${missingDates.length ? missingDates.join(', ') : '（无）'}`);
    console.log(`    O-D1 KEEP_DAYS=${KEEP_DAYS}（取自 lib/etfFlow.js 源码）`);
    const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const todayMs = new Date(todayStr.slice(0, 4), todayStr.slice(4, 6) - 1, todayStr.slice(6, 8)).getTime();
    ok(missingDates.every(d => {
      const dMs = new Date(d.slice(0, 4), d.slice(4, 6) - 1, d.slice(6, 8)).getTime();
      return Math.floor((todayMs - dMs) / 86400000) > KEEP_DAYS;
    }), `O-D1：baseline 缺失日期（${missingDates.join(',') || '无'}）全部在 KEEP_DAYS=${KEEP_DAYS} 窗口外（today=${todayStr}）`);
  }

  console.log('=== V7 12-01 场景：19.7 亿不二次计入 ===');
  const dir4 = makeFixture();
  {
    write(path.join(dir4, '20261127.json'), makeSnap('20261127', '20261127', SHARES_BASE));
    write(path.join(dir4, '20261130.json'), makeSnap('20261130', '20261130', SHARES_NOW));
    // 12-01 快照：按 4e 指纹规则收盘后标当日 20261201；份额与 11-30 相同（12-01 白天实测未变）。
    // 基期 11-30 的 shareDate=20261130 < 20261201 → 跨日成立；Δ=0，−19.7 亿只在 11-30 入账一次。
    write(path.join(dir4, '20261201.json'), makeSnap('20261201', '20261201', SHARES_NOW, { savedAt: '2026-12-01T07:00:00.000Z' }));
    const etf = loadEtf(dir4);
    const c = etf.computeFromSnapshots('20261201');
    const e = (c.etfs || []).find(x => x.code === '510300');
    ok(c.ok === true, 'V7：12-01 快照可计算（基期 11-30 披露日跨日）');
    ok(e && e.dShares === 0, `V7：12-01 dShares=${e && e.dShares}（份额未变，不含 −19.7 亿二次计入）`);
    releaseEtf();
  }

  console.log(`\n结果：通过 ${pass} / 失败 ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e && e.stack || e); process.exit(2); });
