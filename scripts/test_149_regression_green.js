#!/usr/bin/env node
'use strict';
/**
 * 第149条本地回归包装器：串行运行已确认绿灯的既有回归（不联网、不写生产数据）。
 * @test-scope: local
 */
const { spawnSync } = require('child_process');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const tests = [
  ['test_137_exam_p05', ['scripts/test_137_exam_p05.js']],
  ['test_144_cleanup_b', ['scripts/test_144_cleanup_b.js']],
  ['exam_vertical_slice', ['scripts/exam_vertical_slice.js']],
];
let failed = 0;
for (const [name, args] of tests) {
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  const tail = String((r.stdout || '') + (r.stderr || '')).trim().split(/\r?\n/).slice(-2).join(' | ');
  console.log((r.status === 0 ? '[PASS] ' : '[FAIL] ') + name + ' exit=' + r.status + ' :: ' + tail);
  if (r.status !== 0) failed++;
}
console.log('149-regression-green summary: total=' + tests.length + ' failed=' + failed);
process.exit(failed ? 1 : 0);