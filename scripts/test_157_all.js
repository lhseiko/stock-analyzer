#!/usr/bin/env node
'use strict';
/**
 * 第 157 条自动测试总入口：顺序跑 13 个 test_157_*.js（不含 helpers），任一失败即非 0。
 * 全部测试只用本地临时目录/loopback stub，0 外呼 / 0 模型 / 0 计费。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const dir = __dirname;
const files = fs.readdirSync(dir)
  .filter((f) => /^test_157_.*\.js$/.test(f) && f !== 'test_157_helpers.js' && f !== 'test_157_all.js')
  .sort();
let failed = 0;
const results = [];
for (const f of files) {
  const r = spawnSync(process.execPath, [path.join(dir, f)], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
  const ok = r.status === 0;
  if (!ok) failed++;
  results.push({ file: f, ok, exitCode: r.status, signal: r.signal || null });
  console.log((ok ? 'PASS ' : 'FAIL ') + f + (ok ? '' : '\n' + (r.stdout || '') + (r.stderr || '')));
}
console.log(JSON.stringify({ ok: failed === 0, total: files.length, failed, results }));
process.exit(failed === 0 && files.length >= 13 ? 0 : 1);
