#!/usr/bin/env node
// @test-scope: local
'use strict';
/** 第155条 R4 夹具合并入口：test-gate 单份清单最多 10 条命令，本脚本顺序跑 v13/v14 两份回归夹具，均需 exit=0。 */
const path = require('path');
const { spawnSync } = require('child_process');

const scripts = ['test_155_v13_fixtures.js', 'test_155_v14_fixtures.js'];
for (const s of scripts) {
  const r = spawnSync(process.execPath, [path.join(__dirname, s)], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error('[v13+v14 fixtures] ' + s + ' FAILED exit=' + String(r.status));
    process.exit(r.status || 1);
  }
}
console.log('[v13+v14 fixtures] BOTH OK (v13=8, v14=8; total 16/0)');