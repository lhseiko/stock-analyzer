#!/usr/bin/env node
// scripts/r39_daily_jobs.js — 第39条 收盘后并列子任务入口（同一个 cron trigger：交易日 ≥15:40）
//
// 为什么是并列而不是串行三件套（07 §二.C.2）：
//   主力取数（写 capital_flow_daily，源=东财 fflow）与日K持久化（写 daily_bars，源=同花顺/腾讯）
//   数据源、表、幂等键完全不同；串行在任一步失败时会拖垮另一件事的降级链。
//   这里逐个 spawn 各自进程，各自单实例锁（锁在子脚本里），失败互不影响，最终汇总退出码。
//
// 用法：node scripts/r39_daily_jobs.js           正常跑（非交易日直接跳过）
//       node scripts/r39_daily_jobs.js --force   非交易日也跑（补跑/演练用）
'use strict';

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { isTradingDay } = require(path.join(ROOT, 'lib', 'cnTradingCalendar'));
const { localDate } = require(path.join(ROOT, 'lib', 'localDate'));

function runSub(name, script, args) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 10 * 60 * 1000,
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
  return { name, code: r.status, ms: Date.now() - started, out: out.split('\n').slice(-6).join('\n') };
}

/**
 * [第62条 S2] 对账 + 触发自愈。
 * 判据从「子任务退出码 0」换成「库里真有这一行」（07 §一）。
 * 本函数任何异常都只记日志、不抛——定时任务不能因为对账挂掉而丢掉「任务已跑完」这个事实。
 */
function runReconcile(today) {
  try {
    const dataArrival = require(path.join(ROOT, 'lib', 'dataArrival'));
    const { loadWatchlist } = require(path.join(ROOT, 'lib', 'emMainnetFetch'));
    const { asOfTradingDate } = require(path.join(ROOT, 'lib', 'cnTradingCalendar'));
    const dueDate = asOfTradingDate(today);
    const watch = Array.from(loadWatchlist().keys()).filter(Boolean);
    if (!watch.length) return { skipped: true, reason: 'watchlist 为空' };

    const dailyBars = dataArrival.arrivalOf('daily_bars', { symbols: watch, dueDate });
    const capitalFlow = dataArrival.arrivalOf('capital_flow_daily', { symbols: watch, dueDate });
    const totalMissing = dailyBars.missing.length + capitalFlow.missing.length;
    const result = {
      dueDate,
      dailyBars: { expected: dailyBars.expected, present: dailyBars.present, missing: dailyBars.missing, ok: dailyBars.ok },
      capitalFlow: { expected: capitalFlow.expected, present: capitalFlow.present, missing: capitalFlow.missing, ok: capitalFlow.ok },
      totalMissing,
    };

    // 可选审计文件（07 §二 S1：health 不读它，只给人工追溯）
    try {
      const dir = path.join(ROOT, 'data', 'arrivals');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${today}.json`), JSON.stringify(Object.assign({ checkedAt: new Date().toISOString() }, result), null, 2), 'utf8');
    } catch (e) { void e; /* 审计文件失败不影响对账结论 */ }

    if (totalMissing > 0) {
      console.error(`[ALERT] ${dueDate} 日K 缺 ${dailyBars.missing.length} 只：${dailyBars.missing.join(',') || '无'}；主力缺 ${capitalFlow.missing.length} 只：${capitalFlow.missing.join(',') || '无'}`);
    }

    // [第62条 S4 / WB H1 阻塞级] 对账不 ok → 当场异步补一次（覆盖「服务常驻不重启、当天就补」）
    if (!dailyBars.ok) {
      try {
        require(path.join(ROOT, 'lib', 'dailyBarsGapHeal')).healOnce()
          .then((r) => console.log(`[对账后自愈] ${r.action}｜应到位日 ${r.date || '?'}｜第 ${r.attempt || 0} 次${r.reason ? `｜${r.reason}` : ''}`))
          .catch((e) => console.error('[对账后自愈] 异常:', (e && e.message) || e));
      } catch (e) { console.error('[对账后自愈] 触发失败:', (e && e.message) || e); }
    }
    return result;
  } catch (e) {
    console.error('[对账] 执行异常:', (e && e.message) || e);
    return { error: String((e && e.message) || e) };
  }
}

function main() {
  const today = localDate();
  if (!isTradingDay(today) && !process.argv.includes('--force')) {
    console.log(`[SKIP] ${today} 非交易日，两个子任务均不跑`);
    return;
  }
  const logDir = path.join(ROOT, 'data', 'logs');
  fs.mkdirSync(logDir, { recursive: true });

  const jobs = [
    runSub('主力取数(em-api)', 'r39_mainnet_fetch.js', []),
    runSub('日K增量(daily_bars)', 'r39_daily_bars.js', ['--incremental']),
  ];

  // [第62条 S2] 子任务跑完再对账：退出码 0 只说明「进程成功退出」，不说明「库里真有当日那一行」
  const recon = runReconcile(today);

  const lines = [`# 第39条 收盘后任务 · ${today} · ${new Date().toISOString()}`, ''];
  for (const j of jobs) {
    lines.push(`## ${j.name}｜退出码 ${j.code}｜${j.ms}ms`);
    lines.push('```');
    lines.push(j.out);
    lines.push('```', '');
  }
  if (recon && !recon.skipped) {
    lines.push(`## 数据到位对账｜应到位日 ${recon.dueDate || '?'}｜缺失合计 ${recon.totalMissing || 0}`);
    lines.push('```');
    lines.push(recon.error
      ? `对账异常：${recon.error}`
      : `日K 应有 ${recon.dailyBars.expected} 只 / 实有 ${recon.dailyBars.present} 只 / 缺 ${recon.dailyBars.missing.join(',') || '无'}\n主力 应有 ${recon.capitalFlow.expected} 只 / 实有 ${recon.capitalFlow.present} 只 / 缺 ${recon.capitalFlow.missing.join(',') || '无'}`);
    lines.push('```', '');
  }
  fs.writeFileSync(path.join(logDir, `r39-jobs-${today}.log`), lines.join('\n'), 'utf8');
  console.log(lines.join('\n'));
  const subFailed = jobs.some((j) => j.code !== 0);
  const arrivalMissing = !!(recon && !recon.skipped && Number(recon.totalMissing) > 0);
  process.exitCode = (subFailed || arrivalMissing) ? 1 : 0;
}

main();
