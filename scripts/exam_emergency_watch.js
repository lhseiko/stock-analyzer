#!/usr/bin/env node
'use strict';

/**
 * 第161条 A17 M-B 目录桥临时 watcher。
 *
 * 只轮询指定应急包 inbox 并调用 EmergencyStore.ingestReply；不自动阅卷、不写候选。
 * 这是用户已登录 Windows 会话中的临时 Node 进程，不是 Windows 服务/计划任务/启动项。
 *
 * 用法：
 *   node scripts/exam_emergency_watch.js --once \
 *     --package pkg_a --package pkg_b
 *   node scripts/exam_emergency_watch.js --interval 3000 \
 *     --package pkg_a --package pkg_b
 */

const path = require('path');
const Inbox = require('../lib/examEmergencyInbox');

function parseArgs(argv) {
  const args = { package: [], intervalMs: 3000 };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--once') args.once = true;
    else if (a === '--package') { args.package.push(argv[++i]); }
    else if (a === '--interval') { args.intervalMs = Number(argv[++i]); }
    else if (a === '--root') { args.root = argv[++i]; }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.package.length) {
    console.error('USAGE: --package <packageId> [--package ...] [--once] [--interval 3000] [--root <repo>]');
    process.exitCode = 2;
    return;
  }
  const root = args.root ? path.resolve(args.root) : path.resolve(__dirname, '..');
  const opts = {
    root,
    packageIds: args.package,
    source: 'doubao_emergency',
    transport: 'M_B_DIR',
    takerPlatform: 'doubao_emergency',
    attestation: 'doubao_emergency_file',
  };

  const emit = (event, payload) => {
    console.log(JSON.stringify({ at: new Date().toISOString(), event, ...payload }));
  };

  if (args.once) {
    const result = Inbox.scanOnce(opts);
    emit('scan_once', result);
    return result.processed.some((x) => x.ok === false) ? 1 : 0;
  }

  emit('watcher_started', {
    root,
    packageIds: args.package,
    intervalMs: Math.max(500, args.intervalMs),
    identity: {
      source: opts.source,
      transport: opts.transport,
      takerPlatform: opts.takerPlatform,
      attestation: opts.attestation,
    },
    note: '仅自动导入；不会自动授权阅卷或写候选。Ctrl+C 停止，不修改系统启动项。',
  });

  const watcher = Inbox.startWatcher({
    ...opts,
    unref: false,
    intervalMs: args.intervalMs,
    onResult: (r) => {
      const hasNewImport = Array.isArray(r.processed) && r.processed.some((x) => !x.noop);
      const hasSkipped = Array.isArray(r.skipped) && r.skipped.length > 0;
      if (hasNewImport || hasSkipped) {
        emit('scan_result', r);
      }
    },
    onError: (error) => emit('scan_error', { code: error.code || 'WATCHER_ERROR', message: error.message }),
  });

  const stop = () => {
    watcher.stop();
    emit('watcher_stopped', {});
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (require.main === module) process.exitCode = main();
module.exports = { parseArgs };
