/**
 * 重大财务变化 AI 归因与历史留存
 * -------------------------------------------------------------
 * 扫描深度分析结果中的关键时间序列，识别同比发生重大变化的指标，
 * 并调用外部搜索 + LLM 生成归因解释，结果持久化到 data/change-analysis/
 * 供后续复盘与前端展示。
 */
const fs = require('fs');
const path = require('path');
const {
  searchAnnouncements,
  searchAnnouncementsByCode,
  interpretReport,
} = require('./cnscraperAdapter');
const { searchFinancial } = require('./miaoxiangSearch');
const { callLLM, loadConfig } = require('./aiAugment');
const fsUtil = require('./fsUtil');

const DATA_DIR = path.join(__dirname, '..', 'data');
const CHANGE_DIR = path.join(DATA_DIR, 'change-analysis');
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 分析结果缓存 7 天
const CHANGE_THRESHOLD_PCT = 30; // 同比变化绝对值超过 30% 视为重大变化
const MAX_CHANGES = 5; // 单次最多分析 5 个最显著变化

const ensureDir = () => fsUtil.ensureDir(CHANGE_DIR);

function historyFile(symbol) {
  return path.join(CHANGE_DIR, `${symbol}.json`);
}

function readHistory(symbol) {
  const f = historyFile(symbol);
  if (!fs.existsSync(f)) return null;
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
}

function writeHistory(symbol, data) {
  ensureDir();
  fs.writeFileSync(historyFile(symbol), JSON.stringify(data, null, 2), 'utf8');
}

function fmtYi(v) {
  if (v == null || Number.isNaN(v)) return '-';
  return `${(Math.round(v * 100) / 100).toFixed(2)}亿`;
}

function pctChange(cur, prev) {
  if (prev == null || prev === 0) return null;
  return Math.round(((cur - prev) / Math.abs(prev)) * 10000) / 100;
}

/**
 * 从各 sections 中扫描重大同比变化
 */
function detectChanges(sections) {
  const changes = [];
  const add = (metric, year, prevYear, cur, prev, unit, chartId, note = '') => {
    const p = pctChange(cur, prev);
    if (p == null || Math.abs(p) < CHANGE_THRESHOLD_PCT) return;
    changes.push({
      metric,
      year,
      prevYear,
      current: Math.round(cur * 100) / 100,
      previous: Math.round(prev * 100) / 100,
      changePct: p,
      unit,
      chartId,
      note,
      summary: `${year}年${metric} ${fmtYi(cur)}，较${prevYear}年${p > 0 ? '增长' : '下降'}${Math.abs(p).toFixed(1)}%`,
    });
  };

  // 仅比较「最近一期 vs 上一期」，聚焦最新年度数据；
  // 若当年尚无年报（最末期为 TTM 还原口径），则自动以 TTM 口径对比，
  // 不再遍历全历史年份两两对比，避免重大变化归因集中在去年。
  const compareLatest = (arr, metric, field, unit, chartId) => {
    if (!arr || arr.length < 2) return;
    const cur = arr[arr.length - 1];
    const prev = arr[arr.length - 2];
    const note = cur.ttm ? 'TTM 还原（当年无年报，滚动累计）' : '';
    add(metric, cur.year, prev.year, cur[field], prev[field], unit, chartId, note);
  };

  compareLatest(sections.revenueCostData, '营业总收入', 'revenue', '亿元', 'deepRevenueCost');
  compareLatest(sections.revenueCostData, '归母净利润', 'netProfit', '亿元', 'deepRevenueCost');
  compareLatest(sections.revenueCostData, '营运利润', 'operatingProfit', '亿元', 'deepRevenueCost');
  compareLatest(sections.cashFlowData, '经营现金流净额', 'operatingCashFlow', '亿元', 'deepRevVsCash');
  compareLatest(sections.expenseData, '销售费用', 'saleExpense', '亿元', 'deepRevVsExp');
  compareLatest(sections.expenseData, '管理费用', 'manageExpense', '亿元', 'deepRevVsExp');
  compareLatest(sections.expenseData, '研发费用', 'researchExpense', '亿元', 'deepRevVsExp');

  // 按变化幅度降序，取前 N
  changes.sort((a, b) => Math.abs(b.changePct) - Math.abs(a.changePct));
  return changes.slice(0, MAX_CHANGES);
}

/**
 * 收集公开信息证据：公告、研报解读、妙想搜索
 */
async function searchEvidence(symbol, name, change) {
  const evidence = [];
  const keyword = `${name || symbol} ${change.year} ${change.metric}`;
  try {
    const annCode = await searchAnnouncementsByCode(symbol, 20);
    if (annCode && annCode.ok && annCode.items && annCode.items.length) evidence.push(annCode);
  } catch (e) {
    console.error('[ChangeAnalysis] searchAnnouncementsByCode failed:', e.message);
  }
  try {
    const annKw = await searchAnnouncements(keyword, 15);
    if (annKw && annKw.ok && annKw.items && annKw.items.length) evidence.push(annKw);
  } catch (e) {
    console.error('[ChangeAnalysis] searchAnnouncements failed:', e.message);
  }
  try {
    const rep = await interpretReport(symbol);
    if (rep && rep.ok) evidence.push(rep);
  } catch (e) {
    console.error('[ChangeAnalysis] interpretReport failed:', e.message);
  }
  try {
    const mx = await searchFinancial(`${keyword} 原因`);
    if (mx) evidence.push({ ok: true, source: 'miaoxiang', content: mx });
  } catch (e) {
    console.error('[ChangeAnalysis] miaoxiang search failed:', e.message);
  }
  return evidence;
}

const MAX_EVIDENCE_ITEMS = 8;
const MAX_ANNOUNCEMENTS_PER_SOURCE = 3;
const REPORT_FIELDS = [
  'name', 'code', 'revenue', 'net_profit', 'eps', 'roe', 'gross_margin',
  'revenue_yoy', 'profit_yoy', 'revenue_qoq', 'profit_qoq', 'cash_per_share',
  'cash_ratio', 'bps', 'score', 'rating',
];
const METRIC_TERMS = {
  营业总收入: ['营业收入', '营收', '收入'],
  归母净利润: ['归母净利润', '净利润', '业绩'],
  营运利润: ['营运利润', '营业利润', '利润'],
  经营现金流净额: ['经营现金流', '现金流'],
  销售费用: ['销售费用'],
  管理费用: ['管理费用'],
  研发费用: ['研发费用', '研发'],
};

function clipEvidenceContent(value, limit) {
  const text = String(value == null ? '' : value).trim();
  return text.length > limit ? `${text.slice(0, limit)}（已截断）` : text;
}

function evidenceTime(value) {
  const time = Date.parse(value || '');
  return Number.isNaN(time) ? 0 : time;
}

function evidenceRelevance(item, context) {
  const change = context.change || {};
  const metric = change.metric || '';
  const text = `${item.title || ''} ${item.category || ''} ${item.content || ''}`;
  const terms = METRIC_TERMS[metric] || [metric];
  let score = 0;
  if (metric && text.includes(metric)) score += 8;
  else if (terms.some(term => term && text.includes(term))) score += 5;
  if (change.year && text.includes(String(change.year))) score += 3;
  if (context.name && text.includes(context.name)) score += 2;
  if (context.symbol && text.includes(context.symbol)) score += 1;
  if (/年报|年度报告|业绩|利润|营收|现金流|费用|审计|减值/.test(text)) score += 2;
  if (item.source === 'interpretReport') score += 5;
  if (item.source === 'miaoxiang') score += 4;
  return score;
}

function reportEvidenceFields(e, limit) {
  const out = {
    source: e.source || 'interpretReport',
    date: e.report_date || e.date || '',
    url: e.url || '',
  };
  for (const key of REPORT_FIELDS) {
    const value = e[key];
    if (value != null && value !== '') out[key] = value;
  }
  if (e.trend) out.trend = clipEvidenceContent(e.trend, limit);
  for (const key of ['highlights', 'risks']) {
    const value = e[key];
    if (!value || (Array.isArray(value) && !value.length)) continue;
    const text = Array.isArray(value) ? value.join('；') : value;
    out[key] = clipEvidenceContent(text, limit);
  }
  return out;
}

function formatEvidenceForPrompt(evidence, context = {}) {
  const rows = [];
  const compare = (a, b) =>
    evidenceRelevance(b, context) - evidenceRelevance(a, context) ||
    evidenceTime(b.date) - evidenceTime(a.date);

  for (const e of evidence || []) {
    if (!e || e.ok === false) continue;
    if (Array.isArray(e.items)) {
      const source = e.source || (e.keyword === context.symbol ? 'announcements_by_code' : 'announcements_by_keyword');
      const announcements = e.items.map(item => ({
        source,
        title: item.title || '',
        date: item.date || item.publish_date || '',
        category: Array.isArray(item.category)
          ? item.category.map(c => typeof c === 'string' ? c : (c.column_name || c.name || '')).filter(Boolean).join('/')
          : (item.category || item.columnName || ''),
        url: item.url || '',
      })).filter(item => item.title);
      rows.push(...announcements.sort(compare).slice(0, MAX_ANNOUNCEMENTS_PER_SOURCE));
      continue;
    }
    if (e.report_date || e.highlights || e.risks) {
      rows.push({
        kind: 'report',
        raw: e,
        source: e.source || 'interpretReport',
        title: `${e.name || context.name || context.symbol || ''} ${e.report_date || ''} 财报解读`,
        date: e.report_date || e.date || '',
      });
      continue;
    }
    rows.push({
      source: e.source || 'public_information',
      title: e.title || '',
      date: e.date || e.publish_date || '',
      url: e.url || '',
      content: e.content || e.text || e.summary || '',
    });
  }

  const selected = rows.sort(compare).slice(0, MAX_EVIDENCE_ITEMS);
  if (!selected.length) return '无可用公开信息证据。';
  return selected.map((item, idx) => {
    const limit = idx === 0 ? 1500 : 700;
    let fields;
    if (item.kind === 'report') {
      fields = reportEvidenceFields(item.raw, limit);
    } else {
      fields = {
        source: item.source,
        title: item.title,
        date: item.date,
        url: item.url,
      };
      if (item.category) fields.category = item.category;
      if (item.content) fields.content = clipEvidenceContent(item.content, limit);
    }
    return `[证据${idx + 1}] ${JSON.stringify(fields)}`;
  }).join('\n---\n');
}

/**
 * 用 LLM 对变化和证据做归因总结
 */
async function explainWithAI(symbol, name, change, evidence) {
  const cfg = loadConfig();
  if (!cfg.apiKey) {
    return {
      source: 'no-key',
      text: '未配置 AI API Key，无法自动联网归因。请在「AI 设置」中配置 Key 后重新分析。',
    };
  }

  const evidenceText = formatEvidenceForPrompt(evidence, { symbol, name, change });

  const direction = change.changePct > 0 ? '增长' : '下降';
  const prompt = `你是资深财务分析师，熟悉 A 股年报与现金流量表。

请分析：${name || symbol} 在 ${change.year} 年的「${change.metric}」较 ${change.prevYear} 年 ${direction} ${Math.abs(change.changePct).toFixed(1)}%（从 ${fmtYi(change.previous)} 到 ${fmtYi(change.current)}）的主要原因。${change.note ? `备注：${change.note}。` : ''}

可参考以下公开信息片段（可能包含年报、公告、研报、新闻）：
${evidenceText}

要求：
1) 用简体中文，分 2-4 条核心原因；
2) 区分一次性/结构性因素与持续性经营因素；
3) 对每条原因说明证据强弱（年报明确披露 / 媒体分析 / 推断）；
4) 若数据不足以解释，明确写“公开信息未能完全解释该变化”；
5) 总长度控制在 400 字以内。
6) 推演结构：先列事实，再写机制（为什么会这样），再写反证（哪些证据会推翻上面的机制），最后给结论。四段缺一不可。
7) 数值边界：数值结论只能引用工作台代码算出的字段；不得自行加减推算、不得用检索到的行业均值替代本股口径。`;

  try {
    // 20260904a：妙想东财资讯补事实源（公告/新闻/研报对财务归因覆盖度足够），失败自动回退通用搜索
    const mxAttributionQuery = `${name || symbol}（${symbol}）${change.year}年${change.metric} ${direction}原因 财报 公告`;
    const text = await callLLM(cfg.provider, cfg.apiKey, cfg.modelWeb, [
      { role: 'system', content: '你是专业财务分析师，只基于公开信息分析，不编造数据。先列事实，再写机制（为什么会这样），再写反证（哪些证据会推翻上面的机制），最后给结论。四段缺一不可。数值结论只能引用工作台代码算出的字段；不得自行加减推算、不得用检索到的行业均值替代本股口径。' },
      { role: 'user', content: prompt },
    ], { webSearch: true, mxQuery: mxAttributionQuery });
    return { source: 'ai', text: text || 'AI 返回为空' };
  } catch (e) {
    console.error('[ChangeAnalysis] callLLM failed:', e.message);
    return { source: 'error', text: `AI 归因失败：${e.message}` };
  }
}

/**
 * 对单一变化执行分析（含缓存复用）。
 * 为不阻塞深度分析主流程，未命中缓存的变化先返回 pending 占位，
 * 真正的联网搜索与 LLM 归因放入 setImmediate 后台完成。
 */
async function analyzeOneChange(symbol, name, change, history) {
  const key = `${change.metric}-${change.year}`;
  const now = Date.now();
  // 20260919d：仅「成功产出 AI 归因」的结果（explanationSource==='ai'）可作为缓存复用。
  // 失败/占位（error/pending/no-key）绝不能被当作有效缓存 —— 否则单次模型 400 会被冻结 7 天，
  // 用户重启、重跑深度分析都无法自愈（2026-09-19 圣湘/士兰微「AI 归因失败」长期不消失即此因）。
  const reusable = (a) => !!a && a.explanationSource === 'ai';
  const existing = (history.analyses || []).find(
    (a) => a.key === key && reusable(a) && now - new Date(a.date).getTime() < CACHE_TTL_MS
  );
  if (existing) return { ...existing, cached: true };

  // 未命中缓存：立即返回 pending，由调用方触发后台分析
  return {
    key,
    ...change,
    explanation: '正在后台联网归因分析中，请稍后刷新查看结果。',
    explanationSource: 'pending',
    evidenceCount: 0,
    evidence: [],
    date: new Date().toISOString(),
  };
}

/**
 * 后台完成单一变化的联网归因分析
 */
async function runBackgroundAnalysis(symbol, name, change, history) {
  const key = `${change.metric}-${change.year}`;
  // 第149条：M039/M046/M052 共用变化归因链，on 时后台也不再调用检索/模型
  const _g = require('./examGate');
  if (_g.localAiBlocked('M039') || _g.localAiBlocked('M046') || _g.localAiBlocked('M052')) return null;
  try {
    const evidence = await searchEvidence(symbol, name, change);
    const explanation = await explainWithAI(symbol, name, change, evidence);
    const item = {
      key,
      ...change,
      explanation: explanation.text,
      explanationSource: explanation.source,
      evidenceCount: evidence.filter((e) => e.ok).length,
      evidence,
      date: new Date().toISOString(),
    };
    history.analyses = history.analyses.filter((a) => a.key !== key);
    history.analyses.push(item);
    history.name = name || history.name || symbol;
    history.updatedAt = new Date().toISOString();
    writeHistory(symbol, history);
    return item;
  } catch (e) {
    console.error('[ChangeAnalysis] background analysis failed:', e.message);
    return null;
  }
}

/**
 * 入口：为某只股票扫描并分析重大变化，结果持久化并返回。
 * 主流程同步快速返回；未命中缓存的变化在后台异步完成 AI 归因。
 */
async function analyzeChangesForSymbol(symbol, name, sections) {
  // 第149条：EXAM_OUTSOURCE=on 时短路 M039/M046/M052 本地生成（不读缓存写盘、不触发后台模型）
  const _gate = require('./examGate');
  if (_gate.localAiBlocked('M039') || _gate.localAiBlocked('M046') || _gate.localAiBlocked('M052')) {
    return { changes: [], analyses: [], hasChanges: false, skipped: true, examOutsource: true, code: 'EXAM_OUTSOURCE_ON', error: 'EXAM_OUTSOURCE_ON' };
  }
  ensureDir();
  const changes = detectChanges(sections);
  if (!changes.length) {
    return { changes: [], analyses: [], hasChanges: false };
  }

  let history = readHistory(symbol);
  if (!history || !history.analyses) {
    history = { symbol, name: name || symbol, createdAt: new Date().toISOString(), analyses: [] };
  }

  const analyses = [];
  const pending = [];
  for (const change of changes) {
    try {
      const item = await analyzeOneChange(symbol, name, change, history);
      // 先把 pending 占位写入历史，便于前端感知“进行中”
      history.analyses = history.analyses.filter((a) => a.key !== item.key);
      history.analyses.push(item);
      analyses.push(item);
      if (item.explanationSource === 'pending') {
        pending.push(change);
      }
    } catch (e) {
      console.error('[ChangeAnalysis] analyzeOneChange failed:', e.message);
    }
  }

  history.name = name || history.name || symbol;
  history.updatedAt = new Date().toISOString();
  writeHistory(symbol, history);

  // 后台异步完成真正的联网 AI 归因（不阻塞当前请求）
  if (pending.length) {
    setImmediate(() => {
      pending.forEach((change) => {
        runBackgroundAnalysis(symbol, name, change, history).catch(() => {});
      });
    });
  }

  return { changes, analyses, hasChanges: true };
}

/**
 * 只读读取某只股票的历史变化分析（用于前端直接展示）
 */
function loadChangeAnalysis(symbol) {
  const history = readHistory(symbol);
  if (!history) return { hasChanges: false, analyses: [] };
  return {
    hasChanges: true,
    analyses: history.analyses || [],
    updatedAt: history.updatedAt || null,
  };
}

module.exports = {
  analyzeChangesForSymbol,
  loadChangeAnalysis,
  detectChanges,
  formatEvidenceForPrompt,
  CHANGE_THRESHOLD_PCT,
};
