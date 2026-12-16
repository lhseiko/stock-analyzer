#!/usr/bin/env node
'use strict';
/**
 * scripts/warm-sw.js — 第 86 条手动预热入口（申万二级成分白名单 6 个）
 * 用途：15:25 槽位没跑到 / 需要补抓时手动跑一次；也是 test_r32 报「members 为空」时提示的命令。
 * 行为：先 index-only 保当日清单存在，再抓 6 个行业 members；失败只打印并写当日 failed[]，不抛。
 * 用法：node scripts/warm-sw.js [--codes 801053.SI,801081.SI]
 */
const sw = require('../lib/swConstituents');

(async () => {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--codes');
  const codes = i >= 0 && argv[i + 1] ? String(argv[i + 1]).split(',').map(s => s.trim()).filter(Boolean) : undefined;
  const r = await sw.warmMembers(codes && codes.length ? { codes } : {});
  console.log('[warm-sw] ' + JSON.stringify({
    ok: r.ok, skipped: !!r.skipped, date: r.date, filled: r.filled, total: (r.codes || []).length,
    failed: r.failed, elapsedMs: r.elapsedMs, reason: r.reason || '',
  }, null, 2));
  process.exit(r.ok ? 0 : 1);
})().catch((e) => {
  console.error('[warm-sw] 异常：', e && e.message);
  process.exit(2);
});
