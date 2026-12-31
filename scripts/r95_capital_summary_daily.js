#!/usr/bin/env node
/**
 * scripts/r95_capital_summary_daily.js — 第 144 条 P3 清理节点 B
 * ---------------------------------------------------------------------------
 * 原第 95 条「资金总结日更」依赖的本地 AI 总结链（M083）已按第 144 条清理下线。
 * 本文件保留为永久停用壳：
 *   - 顶层仅使用内置模块，不 require 任何业务模块 / 台账 / 模型 / 锁 / 数据源；
 *   - 不论参数与环境变量如何（EXAM_OUTSOURCE on/off、台账缺失/损坏等），
 *     只向 stdout 输出固定停用提示（含 local-summary-removed 与 M083），exit 0；
 *   - 不取数、不加锁、不调模型、不写 data/r95_capital_summary_run.json、不写日志/缓存。
 */
'use strict';

const SKIP_REASON = 'local-summary-removed';
const NOTICE = `[skip] ${SKIP_REASON} module=M083 capital-card-summary daily job permanently disabled; no fetch, no lock, no model, no write`;

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  return { dryRun: args.includes('--dry-run'), symbols: null, disabled: true };
}

async function main(_now, depsInput) {
  const deps = depsInput && typeof depsInput === 'object' ? depsInput : {};
  const out = typeof deps.log === 'function' ? deps.log : (...a) => console.log(...a);
  try { out(NOTICE); } catch (_) { /* 输出异常也不改变停用结果 */ }
  return { exitCode: 0, reason: SKIP_REASON, skipped: true, disabled: true, results: {} };
}

if (require.main === module) {
  console.log(NOTICE);
  process.exitCode = 0;
}

module.exports = {
  SKIP_REASON,
  NOTICE,
  parseArgs,
  main,
};
