/**
 * lib/ai/earnings.js —— 财报解读外部供料的只读兼容入口（第 103 条）
 * ---------------------------------------------------------------------------
 * 2026-12-19：个股页财报解读已改为「外部供料」，本模块不再调用模型、不联网、不写缓存。
 * - analyzeEarningsReport(symbol)：只读 data/feed/earnings/<6位代码>.json（经 lib/earningsFeed）。
 * - 旧提示词已迁 docs/earnings-feed-供料模板.md；旧纯格式/提取函数保留导出以兼容旧调用与测试。
 * - buildLocalEarningsContext 仍被估值/判断引擎引用，原样保留（纯本地财务数据读取，不写不调模型）。
 */
'use strict';

const { readEarningsFeedDetailed, normalizeReportPeriod, buildSummaryDigest } = require('../earningsFeed');

// [20261118a] 兼容旧行为：去前缀；新代码统一用 earningsFeed.normalizeEarningsSymbol（严格 6 位校验）。
function normalizeSymbol(symbol) {
  return String(symbol == null ? '' : symbol).trim().replace(/^(sh|sz|bj)/i, '');
}

/**
 * 构建「本地财报上下文」——供估值/判断引擎读取本地财务数据，不联网、不调模型。
 * 数据来源（规则一 · 指标级单源）：东方财富 F10 财报（lrbAjaxNew），经 lib/financeHub 输出五要素 + 同比 + 边际。
 * @param {string} symbol 6 位股票代码（或 sh600000 形式）
 * @returns {{ok:boolean, text?:string, reportDate?:string, series?:Array, docs?:Array, reason?:string}}
 */
// 从资料库文档中挑选与最新报告期最匹配的财报 PDF（20260902j）。
// 匹配优先级：同期完整报告 > 同期摘要 > 最近一期同类型完整报告 > 最近一期同类型摘要。
// 报告期从文件名/标题解析（如 603288_2026-08-27_海天味业2026年半年度报告.pdf → 2026年中报）。
// 注意：doc.year 是披露年份（年报比报告期晚一年），因此一律以文件名中的报告期年份为准。
function pickReportDoc(docs, reportDate) {
  if (!Array.isArray(docs) || !docs.length || !reportDate) return null;
  const rd = String(reportDate).slice(0, 10);
  const md = rd.slice(5); // MM-DD
  const targetYear = rd.slice(0, 4);
  const targetStage = md === '12-31' ? 'annual' : md === '06-30' ? 'semi'
    : md === '03-31' ? 'q1' : md === '09-30' ? 'q3' : '';
  if (!targetStage) return null;

  const STAGE_PAT = {
    semi: /(\d{4})年(?:半年度|中期)报告/,
    annual: /(\d{4})年年度报告/,
    q1: /(\d{4})年第?一季/,
    q3: /(\d{4})年第?三季/,
  };
  const STAGE_LABEL = { annual: '年报', semi: '中报', q1: '一季报', q3: '三季报' };

  const parsed = docs.map(d => {
    const fn = `${d.fileName || ''} ${d.title || ''}`;
    let stage = null, year = '';
    for (const [st, pat] of Object.entries(STAGE_PAT)) {
      const m = fn.match(pat);
      if (m) { stage = st; year = m[1]; break; }
    }
    return { doc: d, stage, year, isAbstract: /摘要/.test(fn) };
  }).filter(p => p.stage && p.year && /\.pdf$/i.test(String(p.doc.fileName || '')));

  const sameStage = parsed.filter(p => p.stage === targetStage);
  if (!sameStage.length) return null;

  const exact = sameStage.filter(p => p.year === targetYear);
  const pool = exact.length ? exact : sameStage.filter(p => p.year < targetYear);
  if (!pool.length) return null;
  // 报告期年份最新优先；完整报告优先于摘要
  pool.sort((a, b) => (Number(b.year) - Number(a.year)) || (a.isAbstract - b.isAbstract));
  const best = pool[0];
  return {
    doc: best.doc,
    periodLabel: `${best.year}年${STAGE_LABEL[best.stage]}`,
    exactMatch: best.year === targetYear,
  };
}

async function buildLocalEarningsContext(symbol, opts = {}) {
  const { pdfCharCap = 28000 } = opts; // 0 = 不注入 PDF（本地模型上下文装不下且无 modelWeb 可升级时）
  try {
    // 延迟 require：deepAnalysis 顶层依赖 aiAugment（readCache），此处顶层 require 会形成循环依赖
    const { fetchFinancialData } = require('../deepAnalysis');
    const { getFinanceHub } = require('../financeHub');
    const docStore = require('../docStore');

    const emCode = /^(sh|sz|bj)/i.test(String(symbol))
      ? String(symbol).toUpperCase()
      : (String(symbol).startsWith('6') ? `SH${symbol}` : `SZ${symbol}`);

    const finData = await fetchFinancialData(emCode);
    const hub = getFinanceHub(finData);
    if (!hub || !hub.ok) {
      return { ok: false, reason: (hub && hub.error) || '本地财务数据不可用' };
    }

    // 近 8 期营收 / 归母净利润明细（供本地模型自行计算同比与环比）
    const rows = (finData.income || [])
      .slice()
      .sort((a, b) => String(a.REPORT_DATE || '').localeCompare(String(b.REPORT_DATE || '')))
      .slice(-8)
      .map(r => ({
        reportDate: String(r.REPORT_DATE || '').slice(0, 10),
        periodName: r.REPORT_DATE_NAME || '',
        revenue: Number(r.TOTAL_OPERATE_INCOME),
        netProfit: Number(r.PARENT_NETPROFIT),
        deduct: (r.DEDUCT_PARENT_NETPROFIT != null && r.DEDUCT_PARENT_NETPROFIT !== '')
          ? Number(r.DEDUCT_PARENT_NETPROFIT) : null,
      }))
      .filter(r => r.reportDate && (isFinite(r.revenue) || isFinite(r.netProfit)));
    if (!rows.length) return { ok: false, reason: '本地财报无可用明细行' };

    const yi = v => (isFinite(v) ? (v / 1e8).toFixed(2) : '--');
    const table = rows.map(r =>
      `- ${r.reportDate}（${r.periodName || '—'}）：营业收入 ${yi(r.revenue)} 亿元；归母净利润 ${yi(r.netProfit)} 亿元` +
      (r.deduct != null && isFinite(r.deduct) ? `；扣非归母净利润 ${yi(r.deduct)} 亿元` : '')
    ).join('\n');

    // 20260906（v4）：现金流量表 + 资产负债表关键科目注入
    const cfRows = (finData.cashflow || [])
      .slice()
      .sort((a, b) => String(a.REPORT_DATE || '').localeCompare(String(b.REPORT_DATE || '')))
      .slice(-8)
      .map(r => ({
        reportDate: String(r.REPORT_DATE || '').slice(0, 10),
        periodName: r.REPORT_DATE_NAME || '',
        operating: Number(r.NETCASH_OPERATE),
        salesCash: Number(r.SALES_SERVICES),
      }))
      .filter(r => r.reportDate && (isFinite(r.operating) || isFinite(r.salesCash)));
    const cfTable = cfRows.length
      ? cfRows.map(r =>
          `- ${r.reportDate}（${r.periodName || '—'}）：经营现金流净额 ${yi(r.operating)} 亿元` +
          (isFinite(r.salesCash) ? `；销售商品收现 ${yi(r.salesCash)} 亿元` : '')
        ).join('\n')
      : '（现金流量表暂无可用明细行）';

    const latestBal = (finData.balance || [])
      .slice()
      .sort((a, b) => String(a.REPORT_DATE || '').localeCompare(String(b.REPORT_DATE || '')))
      .pop();
    let balBlock = '';
    if (latestBal) {
      const balItems = [
        ['总资产', latestBal.TOTAL_ASSETS], ['总负债', latestBal.TOTAL_LIABILITIES], ['归母净资产', latestBal.TOTAL_PARENT_EQUITY],
        ['货币资金', latestBal.MONETARYFUNDS], ['应收账款', latestBal.ACCOUNTS_RECE], ['存货', latestBal.INVENTORY],
        ['商誉', latestBal.GOODWILL], ['固定资产', latestBal.FIXED_ASSET], ['短期借款', latestBal.SHORT_LOAN],
      ];
      const balDate = String(latestBal.REPORT_DATE || '').slice(0, 10);
      const balName = latestBal.REPORT_DATE_NAME || balDate;
      const balLines = balItems
        .filter(([, v]) => v != null && v !== '' && isFinite(Number(v)))
        .map(([k, v]) => `${k} ${yi(Number(v))} 亿元`).join('；');
      balBlock = `■ 资产负债表关键科目（最新报告期 ${balDate}（${balName}），单位：亿元）\n- ${balLines || '（无可用科目）'}`;
    }

    // 已上传财报清单（资料库）——文档库 stockCode 为裸码（如 688289），带前缀 symbol 须归一化
    let docs = [];
    try { docs = docStore.listCompanyDocuments(String(symbol).replace(/^(sh|sz|bj)/i, '')) || []; } catch (e) { docs = []; }
    const docLine = docs.length
      ? docs.slice(0, 12).map(d => `${d.typeName || d.type}｜${d.title || d.fileName}${d.year ? `（${d.year}年）` : ''}`).join('；')
      : '本地资料库暂无已上传财报文件';

    // ---- 同期财报 PDF 正文节选（20260902j） ----
    let docInfo = null;
    let pdfExcerpt = null;
    const picked = pdfCharCap > 0 ? pickReportDoc(docs, hub.reportDate) : null;
    if (picked && picked.doc) {
      try {
        const { getDocumentPath } = docStore;
        const resolved = getDocumentPath(picked.doc.id);
        // [第07条 S1-1] 冷归档后原文件不在：把降级事实写进 prompt（不只 console.warn），
        if (resolved && resolved.missing) {
          pdfExcerpt = `■ ${resolved.archivedHint || '同期财报原文缺失，本节正文不可用'}`;
        }
        const pdfPath = resolved && !resolved.missing && resolved.fullPath;
        if (pdfPath) {
          const pdf = require('../pdfText');
          const ext = await pdf.extractPdfText(pdfPath, { maxPages: 40, charCap: pdfCharCap });
          if (ext.ok && ext.text && ext.text.replace(/\s/g, '').length >= 300) {
            docInfo = {
              fileName: picked.doc.fileName,
              periodLabel: picked.periodLabel,
              exactMatch: picked.exactMatch,
              pages: ext.pages,
              totalPages: ext.total_pages,
              truncated: !!ext.truncated,
              cached: !!ext.cached,
            };
            pdfExcerpt = [
              `■ 同期财报原文节选（本地资料库：${picked.doc.fileName}，覆盖报告期 ${picked.periodLabel}${picked.exactMatch ? '' : '（非最新一期，为最近可得同期报告）'}）`,
              `（节选前 ${ext.pages} 页${ext.truncated ? '，已截断' : ''}；本节用于业务构成、经营讨论、风险提示等定性背景；其中数字仅当与结构化表一致时方可引用，冲突时以结构化表为准）`,
              ext.text,
            ].join('\n');
          } else if (!ext.ok) {
            console.warn(`[财报解读PDF] ${symbol} 提取失败: ${ext.error}`);
          }
        }
      } catch (e) {
        console.warn(`[财报解读PDF] ${symbol} 注入异常（不影响解读主流程）: ${e.message}`);
      }
    }

    const gm = hub.growthMarginal || {};
    const labelOf = k => (k === 'TOTAL_OPERATE_INCOME' ? '营业收入' : '归母净利润');
    const marginalLines = ['TOTAL_OPERATE_INCOME', 'PARENT_NETPROFIT']
      .map(k => (gm[k] && gm[k].available
        ? `  · ${gm[k].text}`
        : `  · ${labelOf(k)}：${(gm[k] && gm[k].reason) || '不足三期，无法计算增速的边际'}`))
      .join('\n');

    const text = [
      `【本地财报数据｜公司代码 ${symbol}】`,
      `数据来源：${hub.source}；最新报告期（数据时间）：${hub.reportDate}；获取时间：${hub.fetchedAt}`,
      hub.staleNote ? `⚠️ ${hub.staleNote}` : '',
      '',
      '■ 近 8 期核心指标（单位：亿元）',
      table,
      '',
      '■ 系统已计算的同比与边际（规则三：变化率 = 同比增速；边际 = 本期同比 − 上期同比）',
      marginalLines,
      '',
      '■ 近 8 期现金流量表（单位：亿元）',
      cfTable,
      '',
      balBlock || '■ 资产负债表暂无可用数据',
      '',
      pdfExcerpt || '■ 本地资料库已上传财报文件（未匹配到本期 PDF，仅登记文件名）',
      pdfExcerpt ? '' : docLine,
    ].filter(Boolean).join('\n');

    return { ok: true, text, reportDate: hub.reportDate, series: rows, docs, fetchedAt: hub.fetchedAt, docInfo };
  } catch (e) {
    return { ok: false, reason: e.message || '本地财报上下文构建失败' };
  }
}

// [20261118c] 报告期文本规范化（任务卡 #026）：统一转出 earningsFeed 的纯函数。
function _normalizeReportPeriod(text) {
  if (!text) return null;
  const v = normalizeReportPeriod(text);
  return v || null;
}

function _extractReportPeriod(content) {
  if (!content) return null;
  const m = String(content).match(/^\s*报告期[：:]\s*(.+?)\s*(?:\n|\r|$)/m);
  if (!m) return null;
  return m[1].replace(/[\s\u3000]+/g, ' ').trim();
}

function _extractEarningsTarget(content) {
  if (!content) return null;
  const m = String(content).match(/标的[：:]\s*(.+?)\s*(?:\n|\r|$)/);
  if (!m) return null;
  const raw = m[1].replace(/[\s\u3000]+/g, ' ').trim();
  if (!raw) return null;
  const codeM = raw.match(/\(?\s*(\d{6})\s*\)?/);
  const code = codeM ? codeM[1] : null;
  const name = raw.replace(/[（(]\s*\d{6}\s*[)）]/, '').replace(/[（）()]/g, '').trim();
  return { raw, name, code };
}

function _reportDateToLabel(reportDate) {
  if (!reportDate) return null;
  const s = String(reportDate).slice(0, 10);
  const md = s.slice(5);
  const y = s.slice(0, 4);
  if (md === '12-31') return `${y}年年报`;
  if (md === '06-30') return `${y}年中报`;
  if (md === '03-31') return `${y}年一季报`;
  if (md === '09-30') return `${y}年三季报`;
  return `${y}年（${md}）`;
}

function _detectCitedYear(text) {
  if (!text) return null;
  const m = String(text).match(/(20\d{2})\s*年(?:[半一三]|度)?报?/);
  return m ? parseInt(m[1], 10) : null;
}

// 从历史解读文本提取结构化信号（[-1,1]）：旧测试/旧缓存兼容，不再用于新供料（新供料直接给 signal）。
function _extractEarningsSignal(content) {
  if (!content) return 0;
  const m = content.match(/综合信号[：:]\s*([+-]?\d+)/);
  if (m) {
    const n = Math.max(-3, Math.min(3, parseInt(m[1], 10)));
    return Math.max(-1, Math.min(1, n / 3));
  }
  const concl = (content.match(/综合结论[：:]\s*(.+?)(?:\n|\r|$)/) || [])[1] || '';
  const scope = concl.trim().length ? concl : content.slice(0, 240);
  const negRe = /放缓|下滑|恶化|承压|向下|走弱|不及|收窄|负增长|转负|亏损|隐忧|压力加大|拐点向下|边际向下|低于预期|不及预期/;
  const posRe = /超预期|改善|加速|向好|转正|回升|拐点向上|边际向上|高于预期|超预期改善/;
  const negCnt = (scope.match(negRe) || []).length;
  const posCnt = (scope.match(posRe) || []).length;
  if (posCnt > negCnt) return 0.5;
  if (negCnt > posCnt) return -0.5;
  return 0;
}

function _extractEarningsVerdict(content) {
  if (!content) return null;
  const m = content.match(/综合结论[：:]\s*(.+?)\s*(?:\n|\r|$)/);
  if (m) return m[1].replace(/[\s\u3000]+/g, ' ').trim();
  return null;
}

// 旧后处理保留供旧测试/迁移工具使用；新供料读取不经过此函数。
const SUMMARY_DETAIL_MAX_CHARS = 2200;
const SUMMARY_DIGEST_MAX_CHARS = 900;

function _postProcessEarningsSummary(text, maxChars = SUMMARY_DETAIL_MAX_CHARS) {
  if (!text) return text;
  const lines = String(text).split(/\r?\n/);
  const groups = [];
  for (const ln of lines) {
    const t = ln.trim();
    if (!t) {
      groups.push({ kind: 'blank', raw: ln });
      continue;
    }
    const last = groups[groups.length - 1];
    if (last && last.kind === 'dup' && last.text === t) {
      last.count++;
      continue;
    }
    groups.push({ kind: 'dup', text: t, count: 1, raw: ln });
  }
  const merged = [];
  for (const g of groups) {
    if (g.kind == 'blank') { merged.push(g.raw); continue; }
    merged.push(g.raw);
    if (g.count > 1) {
      merged.push(`（同上×${g.count}，已折叠以避免重复占用篇幅）`);
    }
  }
  let out = merged.join('\n').trim();
  out = out.replace(/^#{1,6}\s+/gm, '');
  if (out.length > maxChars) {
    const cut = out.slice(0, maxChars);
    const lastStop = Math.max(
      cut.lastIndexOf('。'),
      cut.lastIndexOf('；'),
      cut.lastIndexOf('）'),
    );
    const safeCut = lastStop >= maxChars * 0.7 ? cut.slice(0, lastStop + 1) : cut;
    out = safeCut + '\n\n（…正文超出安全长度上限，已被截断。正常情况下 AI 会自动精简提炼到 1000 字左右；如反复出现请点击「重新解读」重试。）';
  }
  return out;
}

// 20261202 S2b：摘要档 ≤maxChars；兼容转出 earningsFeed 的纯函数。
function _buildSummaryDigest(text, maxChars = SUMMARY_DIGEST_MAX_CHARS) {
  return buildSummaryDigest(text, maxChars);
}

// ===== 20260909i：单季拆解（纯函数，旧测试/工具兼容） =====
const Q_METRICS = [
  { key: 'TOTAL_OPERATE_INCOME', label: '营业收入' },
  { key: 'PARENT_NETPROFIT', label: '归母净利润' },
  { key: 'DEDUCT_PARENT_NETPROFIT', label: '扣非归母净利润' },
];
const Q_ORDER = ['Q1', 'Q2', 'Q3', 'Q4'];
const Q_CUM_MD = { Q1: '03-31', Q2: '06-30', Q3: '09-30', Q4: '12-31' };
const Q_PREV = { Q1: null, Q2: 'Q1', Q3: 'Q2', Q4: 'Q3' };

function buildQuarterlyFacts(income) {
  if (!Array.isArray(income) || !income.length) return null;
  const byDate = {};
  income.forEach(r => {
    const d = String(r.REPORT_DATE || '').slice(0, 10);
    if (d) byDate[d] = r;
  });
  const dates = Object.keys(byDate).sort();
  const latest = dates[dates.length - 1];
  const y = latest.slice(0, 4);
  const md = latest.slice(5);
  const stageOf = m => (m === '03-31' ? 'Q1' : m === '06-30' ? 'Q2' : m === '09-30' ? 'Q3' : m === '12-31' ? 'Q4' : null);
  const latestQ = stageOf(md);
  if (!latestQ) return null;

  const val = (d, k) => {
    const r = byDate[d];
    if (!r) return null;
    const v = Number(r[k]);
    return isFinite(v) ? v : null;
  };
  const cumDate = q => `${y}-${Q_CUM_MD[q]}`;

  const single = {};
  Q_METRICS.forEach(m => {
    single[m.key] = {};
    Q_ORDER.forEach(q => {
      const cur = val(cumDate(q), m.key);
      const p = Q_PREV[q];
      const prev = p ? val(cumDate(p), m.key) : 0;
      single[m.key][q] = (cur == null || prev == null) ? null : (cur - prev);
    });
  });

  const idx = Q_ORDER.indexOf(latestQ);
  let qoq = null;
  if (idx >= 1) {
    const curQ = Q_ORDER[idx], prevQn = Q_ORDER[idx - 1];
    qoq = { curLabel: `${y}年${curQ}单季`, prevLabel: `${y}年${prevQn}单季`, items: {} };
    Q_METRICS.forEach(m => {
      const c = single[m.key][curQ], p = single[m.key][prevQn];
      if (c == null || p == null) { qoq.items[m.key] = null; return; }
      const rate = (p !== 0) ? ((c - p) / Math.abs(p)) * 100 : null;
      qoq.items[m.key] = { label: m.label, cur: c, prev: p, diff: c - p, rate };
    });
  }
  return { latestReportDate: latest, latestQ, year: y, single, qoq };
}

function formatQuarterlyFacts(f) {
  if (!f || !f.qoq) return null;
  const yi = v => (v == null || !isFinite(v) ? '—' : (v / 1e8).toFixed(2));
  const lines = [
    `■ 系统已核算的单季数据与环比（已核实｜来源：东方财富F10财报，报告期 ${f.latestReportDate}）`,
    `（口径：由「累计值相减」拆出单季。最新一期为 ${f.year}年${f.latestQ}，故环比 = ${f.qoq.curLabel} vs ${f.qoq.prevLabel}）`,
  ];
  let any = false;
  Q_METRICS.forEach(m => {
    const it = f.qoq.items[m.key];
    if (!it) return;
    any = true;
    const rate = (it.rate == null) ? '—' : `${it.rate >= 0 ? '+' : ''}${it.rate.toFixed(2)}%`;
    const diffStr = (it.diff >= 0 ? '+' : '') + yi(it.diff);
    lines.push(`  · ${m.label}：${f.qoq.curLabel} ${yi(it.cur)} 亿元，${f.qoq.prevLabel} ${yi(it.prev)} 亿元，环比 ${rate}（差额 ${diffStr} 亿元）`);
  });
  if (!any) return null;
  lines.push('（以上由确定性代码计算，属「已核实」数据；环比必须直接采用，严禁改用「本期累计 vs 上一年年报」等跨口径比较）');
  return lines.join('\n');
}

/**
 * 外部供料时代的只读包装：不读旧缓存、不调模型、不联网、不写任何文件。
 * @returns {{success:boolean, ...}} 合法 → { success:true, ...feed }；无供料 → NO_FEED；坏供料 → BAD_FEED + problems
 */
function analyzeEarningsReport(symbol) {
  const d = readEarningsFeedDetailed(symbol);
  if (d.ok) return { success: true, ...d.feed };
  const missing = d.problems.length === 1 && d.problems[0].code === 'file-missing';
  if (missing) return { success: false, error: 'NO_FEED' };
  return { success: false, error: 'BAD_FEED', problems: d.problems };
}

module.exports = {
  analyzeEarningsReport,
  normalizeSymbol,
  buildLocalEarningsContext,
  buildQuarterlyFacts,
  formatQuarterlyFacts,
  SUMMARY_DETAIL_MAX_CHARS,
  _extractReportPeriod,
  _normalizeReportPeriod,
  _extractEarningsTarget,
  _reportDateToLabel,
  _detectCitedYear,
  _extractEarningsSignal,
  _extractEarningsVerdict,
  _postProcessEarningsSummary,
  _buildSummaryDigest,
};