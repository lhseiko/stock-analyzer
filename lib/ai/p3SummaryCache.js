/**
 * lib/ai/p3SummaryCache.js — 第 144 条 P3 清理节点 B：三张整页总结卡（M023/M083/M036）的只读缓存层
 * ----------------------------------------------------------------------------
 * 本地提示词与生成调用已随第 144 条清理删除；本模块只负责：
 *   - 保留三个缓存版本常量原值（capital/tech 原值迁入；deep 仍由 lib/ai/cache.js 单一实现并 re-export）
 *   - 读取 data/ai_cache 下三卡旧缓存（只读、不写盘、不建目录、不删除旧缓存、不调用任何模型）
 *   - 缺失文件 / 坏 JSON / 读取异常一律返回 null
 * 红线：不得 require 已删除的 *Summary.js，不得 require llm，不得写任何文件。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { CACHE_DIR } = require('./config');
const {
  DEEP_SUMMARY_VERSION,
  readDeepSummaryCache,
} = require('./cache');

const CAPITAL_CARD_SUMMARY_VERSION = '20261214c';
const TECH_CARD_SUMMARY_VERSION = '20261218a';

function normalizeSymbol(symbol) {
  return String(symbol == null ? '' : symbol).trim().replace(/^(sh|sz|bj)/i, '');
}

function capitalCardSummaryCacheFile(symbol) {
  const sym = normalizeSymbol(symbol);
  if (!sym) return '';
  return path.join(CACHE_DIR, `${sym}_capital_card_summary.json`);
}

function techCardSummaryCacheFile(symbol) {
  const sym = normalizeSymbol(symbol);
  if (!sym) return '';
  return path.join(CACHE_DIR, `${sym}_tech_card_summary.json`);
}

function readJsonFileReadonly(file) {
  if (!file) return null;
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function readCapitalCardSummaryCache(symbol) {
  return readJsonFileReadonly(capitalCardSummaryCacheFile(symbol));
}

function readTechCardSummaryCache(symbol) {
  return readJsonFileReadonly(techCardSummaryCacheFile(symbol));
}

module.exports = {
  CAPITAL_CARD_SUMMARY_VERSION,
  TECH_CARD_SUMMARY_VERSION,
  DEEP_SUMMARY_VERSION,
  readDeepSummaryCache,
  readCapitalCardSummaryCache,
  readTechCardSummaryCache,
  // 仅只读路径辅助（测试/诊断用）；不暴露任何写入或生成能力
  _capitalCardSummaryCacheFile: capitalCardSummaryCacheFile,
  _techCardSummaryCacheFile: techCardSummaryCacheFile,
  _normalizeSymbol: normalizeSymbol,
};