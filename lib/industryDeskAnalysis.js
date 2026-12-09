/**
 * 行业分析卡片·外部研究内容（20261209 新增）
 * ----------------------------------------------------------------------------
 * 背景：行业分析 tab 的「行业分析总览」卡片原本由 lib/ai/market.js 的联网 AI 摘要
 *   填充（按行业代码缓存 industry_index_<key>.json）。本次改为「外部研究产出」：
 *   由行业分析技能逐只自选股写出行业基本面分析，落在 data/industry-analysis/<code>.json
 *   （纯数据文件，人工/AI 技能产物，不联网、不自动生成）。
 * 读取优先级：symbol 级外部文件 > 行业级 AI 缓存（路由层实现）。
 * 字段与 AI 缓存保持同一套键（indexName/indexCode/currentLevel/asOf/ytdChangePct/
 *   recentTrend/keyDrivers/outlook/valuationNote/source），另加 external/stockFit/
 *   industryName/industryLevel，前端据此切换小标题与「对个股的含义」。
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data', 'industry-analysis');

function normalizeSymbol(symbol) {
  return String(symbol || '').replace(/[^\d]/g, '').slice(-6);
}

function deskAnalysisFile(symbol) {
  const code = normalizeSymbol(symbol);
  if (!code) return null;
  return path.join(DATA_DIR, `${code}.json`);
}

function loadDeskAnalysis(symbol) {
  try {
    const file = deskAnalysisFile(symbol);
    if (!file || !fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || !raw.symbol) return null;
    const updatedAt = raw.updatedAt || raw.date || '';
    return Object.assign({}, raw, {
      success: true,
      cached: false,
      hasContent: true,
      status: 'done',
      external: true,
      kind: raw.kind || 'industry-analysis',
      date: updatedAt || undefined,
    });
  } catch {
    return null;
  }
}

module.exports = { loadDeskAnalysis, deskAnalysisFile, normalizeSymbol, DATA_DIR };
