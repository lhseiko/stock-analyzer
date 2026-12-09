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

  const lines = [`# 第39条 收盘后任务 · ${today} · ${new Date().toISOString()}`, ''];
  for (const j of jobs) {
    lines.push(`## ${j.name}｜退出码 ${j.code}｜${j.ms}ms`);
    lines.push('```');
    lines.push(j.out);
    lines.push('```', '');
  }
  fs.writeFileSync(path.join(logDir, `r39-jobs-${today}.log`), lines.join('\n'), 'utf8');
  console.log(lines.join('\n'));
  process.exitCode = jobs.some(j => j.code !== 0) ? 1 : 0;
}

main();
