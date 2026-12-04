'use strict';
/**
 * lib/ai/cacheVersion.js — 缓存版本门控基类（第 10 条 2-3 · 20261203d）
 * ============================================================
 * 12 段版本号拼接，任一段变化即触发缓存 flush（不返回旧值）。
 * 段清单（语义）：
 *   1. modelVer        AI 模型版本
 *   2. promptVer       提示词版本
 *   3. schemaVer       数据 Schema 版本
 *   4. caliberVer      指标口径版本（dataContract 权威函数变更时递增）
 *   5. ruleVer         规则引擎版本
 *   6. featureVer      特征集版本
 *   7. sourceOrderVer  取数通道顺序版本（2-0 换源时递增）
 *   8. metaVer         结论自证头版本（2-2）
 *   9. outputVer       输出格式版本
 *  10. qualityVer      质量门禁版本
 *  11. fallbackVer     回退策略版本
 *  12. build           全局构建号（= 版本串 20261203d）
 *
 * 用途：cache.js read/write 必须传入 cacheVersion；不一致则 flush。
 */

const SEGMENT_NAMES = [
  'modelVer', 'promptVer', 'schemaVer', 'caliberVer', 'ruleVer', 'featureVer',
  'sourceOrderVer', 'metaVer', 'outputVer', 'qualityVer', 'fallbackVer', 'build',
];

/**
 * 构建 12 段版本号字符串。
 * @param {object} segs 各段值；未提供的段默认为 '0'
 * @returns {string} 12 段用 '.' 连接
 */
function buildVersion(segs = {}) {
  const parts = SEGMENT_NAMES.map(name => {
    const v = segs[name];
    return v === undefined || v === null ? '0' : String(v);
  });
  return parts.join('.');
}

/**
 * 比对存储版本与当前版本。
 * @param {string} stored  缓存中存的版本号
 * @param {string} current 当前版本号
 * @returns {boolean} true = 一致；false = 不一致（应 flush）
 */
function isMatch(stored, current) {
  return stored === current;
}

/**
 * 若版本不一致，返回 true（调用方据此 flush / 丢弃旧缓存）。
 * @param {string} stored
 * @param {string} current
 * @returns {boolean} true = 需要 flush
 */
function flushIfMismatch(stored, current) {
  return !isMatch(stored, current);
}

/** 段名清单（供测试断言 12 段完整性）。 */
function segmentNames() { return [...SEGMENT_NAMES]; }

module.exports = { SEGMENT_NAMES, buildVersion, isMatch, flushIfMismatch, segmentNames };
