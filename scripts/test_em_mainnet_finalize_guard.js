#!/usr/bin/env node
// scripts/test_em_mainnet_finalize_guard.js — 第45条 S1 定稿时刻守卫（A1 五例）
//
// 覆盖 13-任务卡 §4 A1：
//   ① 13:00 跑当日 → 拒（退出码 3 口径）
//   ② 15:39:10 跑当日 → 拒
//   ③ 15:39:40 跑当日 → 过
//   ④ --date 2026-12-09（历史日）→ 过
//   ⑤ --dry-run 盘中 → 过
// 另加：非交易日回退后按回退日判时刻（放行）、CLI 退出码 3 冒烟。
//
// 纯函数，零网络：不调 fetchFlowKline，只测 checkFinalizedWindow / isFinalizedAt。
// @test-scope: local
'use strict';

const path = require('path');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '..');
const G = require(path.join(ROOT, 'lib', 'emMainnetFetch'));

let pass = 0; let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};

// 用「固定日期 + 固定北京时刻」构造 now（Asia/Shanghai = UTC+8）
const bj = (dateStr, hh, mm, ss = 0) => new Date(
  `${dateStr}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}+08:00`
);

const TODAY = '2026-12-10';

console.log('=== 第45条 S1 · 定稿时刻守卫（A1） ===');
console.log(`  定稿时刻 ${G.FINALIZE_HOUR}:${String(G.FINALIZE_MINUTE).padStart(2, '0')}｜容差 ${G.FINALIZE_TOLERANCE_SEC}s`);

// ① 13:00 当日
{
  const r = G.checkFinalizedWindow({ tradeDate: TODAY, now: bj(TODAY, 13, 0) });
  ok('A1-1 13:00 跑当日 → 拒写', r.rejected === true && r.reason === '未到定稿时刻', JSON.stringify(r));
}

// ② 15:39:10 当日
{
  const r = G.checkFinalizedWindow({ tradeDate: TODAY, now: bj(TODAY, 15, 39, 10) });
  ok('A1-2 15:39:10 跑当日 → 拒写', r.rejected === true, JSON.stringify(r));
}

// ③ 15:39:40 当日
{
  const r = G.checkFinalizedWindow({ tradeDate: TODAY, now: bj(TODAY, 15, 39, 40) });
  ok('A1-3 15:39:40 跑当日 → 放行', r.rejected === false, JSON.stringify(r));
}

// ④ 历史日
{
  const r = G.checkFinalizedWindow({ tradeDate: '2026-12-09', now: bj(TODAY, 10, 30) });
  ok('A1-4 --date 2026-12-09 盘中 → 放行', r.rejected === false, JSON.stringify(r));
}

// ⑤ dry-run 盘中
{
  const r = G.checkFinalizedWindow({ tradeDate: TODAY, now: bj(TODAY, 10, 30), dryRun: true });
  ok('A1-5 --dry-run 盘中 → 放行', r.rejected === false, JSON.stringify(r));
}

// 附加 1：15:40 整点
{
  const r = G.checkFinalizedWindow({ tradeDate: TODAY, now: bj(TODAY, 15, 40, 0) });
  ok('附加 15:40:00 → 放行', r.rejected === false);
}

// 附加 2：未来日（异常数据）拒写
{
  const r = G.checkFinalizedWindow({ tradeDate: '2026-12-11', now: bj(TODAY, 20, 0) });
  ok('附加 未来日 → 拒写', r.rejected === true);
}

// 附加 3：非交易日回退后放行（12-06 周六 → 回退 12-04 周五，历史日）
{
  const { previousTradingDay } = require(path.join(ROOT, 'lib', 'cnTradingCalendar'));
  const back = previousTradingDay('2026-12-06');
  const r = G.checkFinalizedWindow({ tradeDate: back, now: bj('2026-12-06', 10, 0) });
  ok(`附加 非交易日回退 ${back} → 放行`, r.rejected === false, JSON.stringify(r));
}

// 附加 4：跨时区不敏感（UTC 机器上同一时刻结果一致）
{
  const utcNow = new Date('2026-12-10T07:39:10Z'); // 北京 15:39:10
  const r = G.checkFinalizedWindow({ tradeDate: TODAY, now: utcNow });
  ok('附加 UTC 07:39:10Z（北京 15:39:10）→ 拒写', r.rejected === true);
  const utcNow2 = new Date('2026-12-10T07:39:40Z'); // 北京 15:39:40
  ok('附加 UTC 07:39:40Z（北京 15:39:40）→ 放行', G.checkFinalizedWindow({ tradeDate: TODAY, now: utcNow2 }).rejected === false);
}

// 附加 5：fetchAndUpsert 在守卫拒写时不发任何请求（网络零调用）
(async () => {
  try {
    const r = await G.fetchAndUpsert({ targetDate: TODAY, now: bj(TODAY, 13, 0) });
    ok('附加 fetchAndUpsert 盘中当日 → exitCode 3 且无取数', r.exitCode === 3 && r.ok.length === 0 && r.failed.length === 0, JSON.stringify(r.summary));
  } catch (e) {
    ok('附加 fetchAndUpsert 盘中当日 → exitCode 3 且无取数', false, e && e.message);
  }

  console.log(`\n结果：${pass}/${pass + fail} 通过，${fail} 失败`);
  process.exitCode = fail ? 1 : 0;
})();
