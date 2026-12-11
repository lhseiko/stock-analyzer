/**
 * 估值模型哈希（20261204d 自 server.js 拆出·第 4 期 Strangler 依赖解耦）
 * ----------------------------------------------------------------------------
 * 原 server.js L1680-1715：VALUATION_MODEL_FILES 列表 + computeValuationModelHash() +
 * VALUATION_MODEL_HASH 常量。抽离后 server.js 与 healthRoutes.js 共享同一模块。
 * FNV-1a 哈希（fnv32）：只读文件算哈希，零副作用；异常计入哈希而非阻断。
 */
const fs = require('fs');
const path = require('path');

// __dirname 在本模块里指向 lib/，server.js 和 routes/ 都是它的兄弟目录
const ROOT = path.resolve(__dirname, '..');

const VALUATION_MODEL_FILES = [
  'lib/ai/valuation.js', 'lib/ai/cache.js', 'lib/valuationHub.js',
  'lib/deep/conclusion.js', 'lib/insuranceAnalysis.js', 'lib/analysis.js',
  // 2026-11-30 裁决 B：PS(TTM) 月末快照改了五维输出，但不动 APP_VERSION
  // （项目里 19 个守卫测试写死版本戳，升戳会集体误报）。按 G5 设计把分析链路
  // 两个文件纳入哈希，改动即自动失效旧缓存，避免用户仍看到「无同比口径」旧文案。
  'lib/metricAnalysis.js', 'lib/financeHistory.js',
];

function computeValuationModelHash() {
  const files = VALUATION_MODEL_FILES.slice();
  try {
    // 专属估值模型目录：新增/修改任一模型自动纳入
    const dir = path.join(ROOT, 'lib', 'valuation');
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.js')) files.push('lib/valuation/' + f);
    }
  } catch (e) {
    // 不静默吞错：目录读不到说明专属估值模型缺失，属异常情况，必须留痕
    console.warn('[估值哈希] 读取 lib/valuation 目录失败，该目录未纳入哈希：', e.message);
  }
  try {
    // 20261210a：深度分析链路（财务取数/口径组装/pipeline）改动同样会让结论变化，
    // 纳入哈希使估值缓存随深析代码一起失效（此前只扫 lib/valuation/*.js 与固定名单）。
    const deepDir = path.join(ROOT, 'lib', 'deep');
    for (const f of fs.readdirSync(deepDir)) {
      if (f.endsWith('.js')) files.push('lib/deep/' + f);
    }
  } catch (e) {
    console.warn('[估值哈希] 读取 lib/deep 目录失败，该目录未纳入哈希：', e.message);
  }
  let h = 0x811c9dc5;
  const feed = (s) => {
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  };
  for (const rel of files.sort()) {
    try {
      feed(rel);
      feed(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    } catch (e) {
      feed(rel + ':UNREADABLE');
    }
  }
  return 'vmh' + h.toString(16);
}

const VALUATION_MODEL_HASH = computeValuationModelHash();

module.exports = { VALUATION_MODEL_HASH, computeValuationModelHash };
