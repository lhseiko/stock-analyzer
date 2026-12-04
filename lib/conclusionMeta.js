'use strict';
/**
 * lib/conclusionMeta.js — 结论卡数据自证头（第 10 条 2-2 · 20261203d）
 * ============================================================
 * 为每张结论卡附加统一的「数据自证头」：
 *   - dataTime    : 数据生成时间（ISO）
 *   - source      : 数据来源口径（如 moneyFlow.source = 'api' | 'estimated'）
 *   - channelUsed : 实际命中的取数通道（来自 requestLogger.noteSource，与 2-0 换源后真实命中一致）
 *   - finality    : 数据是否收盘定稿（复用第 14 条 dayFinal，盘中=false）
 *
 * 前端统一渲染为灰字行（.conclusion-meta），375px 不溢出。
 * 硬约束：channelUsed 不得写死「东财」，必须取真实命中源。
 */
const { getCurrentSources } = require('./requestLogger');

const CHANNEL_LABELS = {
  ths: '同花顺',
  tencent: '腾讯',
  eastmoney: '东财',
  sina: '新浪',
  yahoo: '雅虎',
};

/**
 * 构建结论自证头。
 * @param {object} opts
 * @param {string} [opts.source]      数据来源口径（如 flowSource）
 * @param {boolean} [opts.finality]   是否收盘定稿（dayFinal）
 * @param {string} [opts.channel]     真实命中通道（响应体自带的 source 字段，优先于 ALS）
 * @param {string} [opts.channelHint] 若 ALS 无上下文时的兜底通道
 * @returns {{dataTime:string, source:string, channelUsed:string, finality:boolean}}
 */
function buildMeta(opts = {}) {
  const sources = getCurrentSources();
  // [D2 返工] channelUsed 取真实命中源：显式 channel > ALS 末位 > channelHint > unknown
  const channelKey = opts.channel || (sources.length ? sources[sources.length - 1] : (opts.channelHint || ''));
  return {
    dataTime: new Date().toISOString(),
    source: opts.source || 'unknown',
    channelUsed: CHANNEL_LABELS[channelKey] || channelKey || 'unknown',
    finality: opts.finality === true,
  };
}

/** 前端灰字行 HTML（375px 单行不溢出）。 */
function renderMetaHtml(meta) {
  if (!meta) return '';
  const finalityText = meta.finality ? '已收盘定稿' : '盘中（未定稿）';
  return `<div class="conclusion-meta" style="color:var(--text-secondary,#888);font-size:11px;line-height:1.4;padding:2px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${meta.source} · ${meta.channelUsed} · ${finalityText}">${meta.source} · ${meta.channelUsed} · ${finalityText}</div>`;
}

module.exports = { buildMeta, renderMetaHtml, CHANNEL_LABELS };
