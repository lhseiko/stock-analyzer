#!/usr/bin/env node
/**
 * scripts/test_r81_etf_rebuild_after_collect.js — 20261218b 第 81 条 A 方案守卫
 * 验证「ETF 定稿后自动重建趋势」：
 *   §1 代码落点：triggerEtfTrendRebuild 存在、调的是 cashPositionTrend、两处调用（定稿文件命中 / 本槽新采成功）、每日去重、异常不阻断
 *   §2 幂等：连续两次重建点数不增、文件内容不重复写（同一份快照不会产生重复点）
 *   §3 语义：未定稿分支不接线（只在 snap.settled===true 与 r.ok 两处）
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server.js');
const ETF_PATH = path.join(ROOT, 'lib', 'etfFlow.js');

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.error('  ✗ ' + n); } };

const src = fs.readFileSync(SERVER, 'utf8');

console.log("=== §1 代码落点 ===");
const fnStart = src.indexOf('function triggerEtfTrendRebuild');
ok(fnStart > 0, 'triggerEtfTrendRebuild 已定义');
const fnBody = fnStart > 0 ? src.slice(fnStart, src.indexOf('async function runEtfDailyCollectTick')) : '';
ok(fnBody.includes('etfFlow.cashPositionTrend()'), '重建调用的就是唯一写盘函数 cashPositionTrend()（不另起口径）');
ok(fnBody.includes('_etfRebuildDate') && fnBody.includes('if (_etfRebuildDate === today) return;'), '每日去重：同一交易日最多重建一次');
ok(fnBody.includes('catch (e)') && fnBody.includes('[ETF趋势]'), '异常捕获并记日志（不阻断采集调度）');
ok(fnBody.includes('if (!r || !r.ok) return;'), '重建失败不标记已重建（下个槽会再试）');

console.log('=== §2 调用点 ===');
const tickStart = src.indexOf('async function runEtfDailyCollectTick');
const tickBody = src.slice(tickStart, src.indexOf('function startEtfSnapshotScheduler'));
const calls = (tickBody.match(/triggerEtfTrendRebuild\(source\)/g) || []).length;
ok(calls === 2, '采集 tick 内两处调用（定稿文件命中 + 本槽新采成功），实际 ' + calls + ' 处');
ok(/if \(snap && snap\.settled === true\) triggerEtfTrendRebuild\(source\);/.test(tickBody),
  '已定稿场景：读到当日 settled=true 快照即重建（覆盖「本槽 attempted=false 早退」那条路径）');
ok(/triggerEtfTrendRebuild\(source\);\s*\n\s*return;/.test(tickBody),
  '新采成功场景：写盘定稿后先重建再 return');
ok(!/settled === false[^\n]*triggerEtfTrendRebuild/.test(tickBody), '未定稿分支不触发重建');

console.log('=== §3 幂等（隔离目录实跑） ===');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r81-rebuild-'));
  fs.mkdirSync(path.join(dir, 'pcf-cache'), { recursive: true });
  const snap = (date) => ({
    date, shareDate: date, settled: true, partial: false,
    etfs: [{ code: '510300', name: '沪深300ETF', group: 'csi300', groupLabel: '沪深300', nav: 4, navPerCu: 4, cash: 0.032, unit: 1000000, shares: 1e10, comps: [] }],
  });
  fs.writeFileSync(path.join(dir, '20261215.json'), JSON.stringify(snap('20261215')), 'utf8');
  fs.writeFileSync(path.join(dir, 'ratio-history.json'), JSON.stringify({ points: [] }), 'utf8');
  process.env.SA_ETF_FLOW_DIR = dir;
  delete require.cache[require.resolve(ETF_PATH)];
  const lib = require(ETF_PATH);
  const r1 = lib.cashPositionTrend();
  const after1 = fs.readFileSync(path.join(dir, 'ratio-history.json'), 'utf8');
  const r2 = lib.cashPositionTrend();
  const after2 = fs.readFileSync(path.join(dir, 'ratio-history.json'), 'utf8');
  ok(r1.points.length === r2.points.length, '两次重建点数相同（' + r1.points.length + '），无重复点');
  ok(after1 === after2, '第二次重建检测到内容未变 → 不重复写盘（幂等）');
  ok(r1.points.length === 1 && r1.points[0].date === '20261215', '点由同日定稿快照生成，日期口径未漂移');
  delete process.env.SA_ETF_FLOW_DIR;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}

console.log('\n===== 第81条守卫：' + pass + ' 通过 / ' + fail + ' 失败 =====');
process.exit(fail ? 1 : 0);
