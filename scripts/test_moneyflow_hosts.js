'use strict';
/**
 * 原「第 18 条 S5：资金流多主机（东财）」测试。
 *
 * ⚠️ 2026-12-05 第 22 条换源后，被测对象已不存在：
 *   `capitalFlow.fetchDailyMoneyFlow` 不再请求东财 fflow daykline（该路径在 push2/push2his
 *   全主机 ECONNRESET，路径级封锁），改走「新浪四档 + 本地账本」。
 * 因此原「四主机 axios/curl 轮询回退」「push2his 单独接管」等断言全部作废。
 *
 * 本文件保留原名（回归脚本按名调用），改为守卫换源后必须成立的几条负向约束：
 *   1. 资金流主链路不再出现东财 fflow / 东财主机常量
 *   2. 东财主机常量本身**不删**（stockData 的日K兜底、channelGateway 仍在用）
 *   3. 新浪四档成为唯一当日源
 * 正向行为断言见 scripts/test_capital_flow_ledger.js。
 *
 * @test-scope: local
 */
const fs = require('fs');
const path = require('path');

let pass = 0;
let fail = 0;
function ok(condition, name) {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.error(`  ✗ ${name}`); }
}

const root = path.join(__dirname, '..');
const cfSrc = fs.readFileSync(path.join(root, 'lib', 'capitalFlow.js'), 'utf8');
const healthSrc = fs.readFileSync(path.join(root, 'lib', 'channelHealth.js'), 'utf8');

console.log('[22] 资金流主链路已摘东财');
// 只判「是否仍构造该接口的请求串」（带 ?secid 的模板字面量），不判注释里是否提到它——
// 本文件头部与本模块说明都会引用该路径作为「已退役」的证据，字面命中会造成假红。
ok(!/fflow\/daykline\/get\?secid/.test(cfSrc), 'capitalFlow 不再构造东财 fflow daykline 请求');
ok(!/EM_KLINE_HOSTS/.test(cfSrc), 'capitalFlow 不再引用东财主机常量');
ok(/MoneyFlow\.ssi_ssfx_flzjtj/.test(cfSrc), 'capitalFlow 已接新浪四档接口');
ok(/capitalFlowLedger/.test(cfSrc), 'capitalFlow 已接本地账本');

console.log('\n[22] 东财常量保留（别处仍在用，不得误删）');
const { EM_KLINE_HOSTS } = require(path.join(root, 'lib', 'stockData.js'));
ok(JSON.stringify(EM_KLINE_HOSTS) === JSON.stringify([
  'push2.eastmoney.com', '82.push2.eastmoney.com', '16.push2.eastmoney.com', 'push2his.eastmoney.com',
]), '四主机常量原样保留');

console.log('\n[22] health 探针不再探东财');
ok(!/eastmoney/.test(healthSrc), 'channelHealth 源码已无东财探针');

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
