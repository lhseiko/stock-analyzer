#!/usr/bin/env node
'use strict';
/**
 * 第 161 条人工转运答卷导入 CLI（M-A 一次性人工保存 / M-B 目录桥手动补跑）。
 * 不联网、不发题、不调用模型；只把用户保存的中文答卷解析进隔离命名空间。
 *
 * 用法：
 *   node scripts/exam_manual_import.js --package <pkgId> --file-no 1 --file <reply.md>
 *   node scripts/exam_manual_import.js --scan-inbox [--root <repo>]
 */
const path = require('path');
const E161 = require('../lib/examEmergency');
const Inbox = require('../lib/examEmergencyInbox');

function argValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function main(argv = process.argv.slice(2)) {
  const args = argv;
  const root = argValue(args, '--root') || process.env.SA_EXAM_RUNNER_TEST_ROOT || path.resolve(__dirname, '..');
  const store = new E161.EmergencyStore({ root });

  if (args.includes('--scan-inbox')) {
    const r = Inbox.scanOnce({ store });
    console.log(JSON.stringify(r, null, 2));
    return r.processed.some((x) => !x.ok) ? 2 : 0;
  }

  const packageId = argValue(args, '--package');
  const fileNo = Number(argValue(args, '--file-no') || 1);
  const file = argValue(args, '--file');
  if (!packageId || !file) {
    console.error('USAGE: --package <id> --file-no <n> --file <reply.md> | --scan-inbox');
    return 2;
  }
  const result = store.ingestReply({
    packageId,
    fileNo,
    filePath: path.resolve(file),
    sourceFileName: path.basename(file),
    source: 'manual_transport',
    transport: args.includes('--http') ? 'M_B_HTTP' : 'M_A_FILE',
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) return 422;
  return result.noop ? 0 : 0;
}

if (require.main === module) process.exit(main());
module.exports = { main };
