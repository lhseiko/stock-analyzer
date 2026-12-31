#!/usr/bin/env node
'use strict';
// scripts/task_status.js — 第 148 条统一任务状态清单 CLI
// 用法：
//   node scripts/task_status.js --answer            实时重算并打印标准答案（唯一权威；不写文件、不读旧快照）
//   node scripts/task_status.js --json              实时重算并输出完整 JSON（meta/counts/tasks/anomalies/index_audit）
//   node scripts/task_status.js --write             重扫全部 STATUS 并写 dialogue/TASK_STATUS.md 快照
//   node scripts/task_status.js --check             重算并校验现有快照 meta/digest/counts/标准答案；0=一致，非0=缺失或过期
//   node scripts/task_status.js --root <dir>        指定项目根（默认仓库根）
const path = require('path');
const ts = require('../relay/task-status');

function usage() {
  return [
    '用法: node scripts/task_status.js <--answer | --json | --write | --check> [--root <dir>]',
    '  --answer  实时重算并打印标准答案（唯一权威，不读旧快照）',
    '  --json    实时重算并输出完整 JSON',
    '  --write   重扫全部任务 STATUS 并写入 dialogue/TASK_STATUS.md',
    '  --check   校验 dialogue/TASK_STATUS.md 是否与实时 STATUS 一致；退出 0 一致，非 0 过期/缺失',
    '  --root    项目根目录（默认：本仓库根）'
  ].join('\n');
}

function parseArgs(argv) {
  const a = { answer: false, json: false, write: false, check: false, help: false, root: null };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--answer') a.answer = true;
    else if (x === '--json') a.json = true;
    else if (x === '--write') a.write = true;
    else if (x === '--check') a.check = true;
    else if (x === '--help' || x === '-h') a.help = true;
    else if (x === '--root') {
      if (i + 1 >= argv.length) throw new Error('--root 缺少目录参数');
      a.root = argv[++i];
    } else throw new Error('未知参数: ' + x);
  }
  return a;
}

function main() {
  let a;
  try { a = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error('[task_status] ' + e.message);
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  if (a.help) { console.log(usage()); return; }
  const root = a.root ? path.resolve(a.root) : path.join(__dirname, '..');
  const any = a.answer || a.json || a.write || a.check;
  if (!any) { console.error(usage()); process.exitCode = 2; return; }

  if (a.json) {
    try {
      const res = ts.buildTaskStatus(root);
      console.log(JSON.stringify(ts.toJsonResult(res), null, 2));
    } catch (e) {
      console.error('[task_status] 实时重算失败: ' + ts.sanitizeError(e, root));
      process.exitCode = 1;
    }
    return;
  }

  if (a.answer) {
    const r = ts.answerTaskStatus(root);
    if (!r.ok) {
      console.error('[task_status] 实时重算失败: ' + r.error);
      process.exitCode = 1;
      return;
    }
    console.log(r.answer);
    return;
  }

  if (a.write) {
    const r = ts.refreshTaskStatus(root);
    if (!r.ok) {
      console.error('[task_status] 写入失败: ' + r.error);
      process.exitCode = 1;
      return;
    }
    console.log('[task_status] 已写入 ' + ts.SNAPSHOT_REL + '（任务总数 ' + (r.counts.in_progress + r.counts.paused + r.counts.unknown + r.counts.closed) + '，digest=' + r.source_digest + '）');
  }

  if (a.check) {
    const c = ts.checkTaskStatus(root);
    if (c.ok) {
      console.log('[task_status] 快照一致（digest=' + c.source_digest + '）');
    } else {
      console.error('[task_status] 快照不可用：' + c.error + (c.diffs ? '（差异字段：' + c.diffs.join(',') + '）' : ''));
      console.error('[task_status] 请运行 node scripts/task_status.js --write 重建并再次 --check 退出 0 后再引用。');
      process.exitCode = 1;
    }
  }
}

main();