'use strict';
/**
 * scripts/test_data_contract.js — 口径登记守卫（第 10 条 2-1）
 * --------------------------------------------------------------
 * 1. 三个首批指标各有唯一 authority（文件:行号）；
 * 2. forbidden 口径不得出现在 scripts/test_*.js 断言中；
 * 3. dataContract.js 被本测试引用（防文档垃圾）。
 * 运行：node scripts/test_data_contract.js
 */
const fs = require('fs');
const path = require('path');
const { REGISTRY, list, authorityOf, isForbidden } = require('../lib/dataContract');

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name); }
}

(async () => {
  console.log('== §1 登记完整性 ==');
  const names = list();
  ok(names.length === 4, '登记 4 项（ratio20 / changePct / moneyFlowSource / dailyKlineChain），实际 ' + names.length);
  for (const n of names) {
    const r = REGISTRY[n];
    ok(r && typeof r.authority === 'string' && /:\d+$/.test(r.authority),
      `${n} 有唯一权威函数（文件:行号），实际 ${r && r.authority}`);
    ok(Array.isArray(r.forbidden) && r.forbidden.length > 0,
      `${n} 有禁用口径列表`);
  }

  console.log('\n== §2 authorityOf / isForbidden API ==');
  ok(authorityOf('ratio20') === 'lib/volumeEngine.js:276', 'authorityOf(ratio20) 返回正确行号');
  ok(authorityOf('dailyKlineChain') === 'lib/klineChain.js:7', 'authorityOf(dailyKlineChain) 指向唯一链登记');
  ok(isForbidden('ratio20', '用 60日均量 算 ratio20') === true, 'isForbidden 命中 ÷60 日均量');
  ok(isForbidden('ratio20', '20 日均量') === false, 'isForbidden 不误伤合法口径');

  console.log('\n== §3 禁用口径静态扫描（scripts/test_*.js） ==');
  const scriptsDir = path.join(__dirname);
  const testFiles = fs.readdirSync(scriptsDir)
    .filter(f => f.startsWith('test_') && f.endsWith('.js') && f !== 'test_data_contract.js');
  let forbiddenHits = [];
  for (const f of testFiles) {
    const lines = fs.readFileSync(path.join(scriptsDir, f), 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // 跳过注释行（// 或 * 或 /*）
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
      for (const n of names) {
        for (const fb of REGISTRY[n].forbidden) {
          if (line.includes(fb)) {
            // 跳过负断言：ok(!...includes(...)) 或 .not. 是验证禁用口径不存在，合法
            if (/ok\(\s*!/.test(line) || /\.not\./.test(line)) continue;
            forbiddenHits.push(`${f}:${i + 1}: 指标=${n} 禁用口径="${fb}"`);
          }
        }
      }
    }
  }
  ok(forbiddenHits.length === 0,
    '测试断言中无禁用口径，命中数 ' + forbiddenHits.length + (forbiddenHits.length ? '\n    ' + forbiddenHits.join('\n    ') : ''));

  console.log('\n===== 口径登记守卫：' + pass + ' 通过 / ' + fail + ' 失败 =====');
  process.exit(fail ? 1 : 0);
})();
