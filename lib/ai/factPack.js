/**
 * lib/ai/factPack.js — 事实包构建器（20261203d · 第 3 期 3-1）
 * ====================================================================
 * 背景：AI 调用点此前把原始文本直接塞进 prompt，模型可能自行编造数字（如
 *   新洋丰资产负债率凭空写出 48.60%，实际 39.76%）。本模块把确定性事实
 *   打包成结构化数组，每条含来源标注，prompt 侧逐字引用、不得模型补数。
 *
 * 用法：
 *   const fp = require('./factPack');
 *   // 1. 逐条打包
 *   const entries = [
 *     fp.pack('主力净流入5日', s5.mainNet, { unit: '亿', source: '东财资金流', asOf: '2026-12-03' }),
 *     fp.pack('流通市值', fmc, { unit: '亿', source: '流通市值接口' }),
 *     fp.pack('资产负债率', null, { source: '财务接口', missing: true }),  // 缺失标 unavailable
 *   ];
 *   // 2. 预算裁剪（防挤占上下文）
 *   const pack = fp.buildPack(entries);
 *   // 3. prompt 侧格式化
 *   const text = fp.formatForPrompt(pack);
 */
'use strict';

const CALIBER_VERSION = '20261203d';

// 预算常量（progress.md 会记录实际生效值）
const FACT_BUDGET = {
  maxBytes: 4000,
  maxEntries: 50,
};

/**
 * 打包单条事实
 * @param {string} key       事实名称（人类可读）
 * @param {*} value          事实值（数字/字符串/null=null 自动转 unavailable）
 * @param {object} opts      unit/asOf/source/fetchedAt/freshness
 */
function pack(key, value, opts = {}) {
  const missing = value === null || value === undefined || value === '';
  const val = missing ? 'unavailable' : value;
  return {
    key,
    value: val,
    unit: opts.unit || null,
    asOf: opts.asOf || null,
    source: opts.source || null,
    fetchedAt: opts.fetchedAt || null,
    freshness: opts.freshness || null,
    caliberVersion: CALIBER_VERSION,
    missing,
  };
}

/**
 * 预算裁剪：按 maxEntries / maxBytes 截断
 */
function buildPack(entries, opts = {}) {
  const maxEntries = opts.maxEntries || FACT_BUDGET.maxEntries;
  const maxBytes = opts.maxBytes || FACT_BUDGET.maxBytes;

  const trimmed = entries.slice(0, maxEntries);
  let totalBytes = 0;
  const result = [];
  for (const e of trimmed) {
    const bytes = Buffer.byteLength(JSON.stringify(e));
    if (totalBytes + bytes > maxBytes) break;
    result.push(e);
    totalBytes += bytes;
  }
  return {
    facts: result,
    totalBytes,
    truncated: result.length < trimmed.length,
    caliberVersion: CALIBER_VERSION,
  };
}

/**
 * 格式化给 prompt：每条 `- key: value unit（源：xxx）`
 * 缺失值用 `[缺失，模型不得编造]` 占位
 */
function formatForPrompt(pack) {
  if (!pack || !pack.facts || !pack.facts.length) return '';
  return pack.facts.map(f => {
    const v = f.missing ? '[缺失，模型不得编造]' : String(f.value);
    const u = f.unit ? ` ${f.unit}` : '';
    const src = f.source ? `（源：${f.source}）` : '';
    return `- ${f.key}: ${v}${u}${src}`;
  }).join('\n');
}

module.exports = { pack, buildPack, formatForPrompt, CALIBER_VERSION, FACT_BUDGET };
