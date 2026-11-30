/**
 * lib/announcementEvents.js —— [任务卡 #064-C] 公告驱动事件解析（减持 / 股权质押）
 * ---------------------------------------------------------------------------
 * 为什么单独一个模块：valueTrap 引擎必须是纯函数（零网络、确定性），
 * 公告/质押是「有网络、有失败可能」的取数层，混进引擎会让判定不可复现。
 * 因此本模块只负责「取数 + 解析成结构化事件」，由 server.js 调完后作为
 * holdingRisk 传入 evaluateValueTrap，引擎仍然只做确定性判断。
 *
 * 三个数据源（均已实测可用）：
 *   ① 东财公告列表 np-anotice-stock /api/security/ann —— 带 art_code + 交易所官方分类
 *   ② 东财公告正文 np-cnotice-stock /api/content/ann —— 含「计划减持比例 不超过：X%」等结构化字段
 *   ③ 中登股权质押 RPT_CSDC_LIST —— 按代码取最近交易日快照（不是历史事件流）
 *
 * 关键口径（用户 2026-11-29 裁决）：
 *   - 减持：必须区分「拟减持（计划期内）」/「已减持（结果）」/「届满未减持（了结）」。
 *     实测 600909 华安：2026-06-30 计划减持不超过 0.9952%，2026-10-22 公告时间届满**未减持**。
 *     若只按「标题出现减持」判定，会把已了结的计划当成现存的减持利空 → 假阳性。
 *   - 质押：只认「最新状态」，不累加历史质押事件。实测 600909 最后一条质押记录是 2021-01-29
 *     且比例为 0，此后不在中登名单内 → 当前质押比例应为 0，而不是把早年 4.7% 当成现在。
 */
'use strict';

const axios = require('axios');
const { UA } = require('./deep/shared');

const ANN_LIST_URL = 'https://np-anotice-stock.eastmoney.com/api/security/ann';
const ANN_TEXT_URL = 'https://np-cnotice-stock.eastmoney.com/api/content/ann';
const DC_URL = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const HDR = { 'User-Agent': UA || 'Mozilla/5.0', Referer: 'https://data.eastmoney.com/' };

// 质押「新鲜度」窗口：最近一条中登记录距今超过该天数，视为「已无质押」
const PLEDGE_FRESH_DAYS = 45;
// 覆盖率门槛（用户裁决：低于 95% 一律退回 uncovered，宁可说不知道也不给结论）
const COVERAGE_MIN = 0.95;

const _cache = new Map();
const _get = (k) => _cache.get(k);
const _set = (k, v) => { _cache.set(k, v); return v; };

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[,，]/g, ''));
  return Number.isFinite(n) ? n : null;
}
function d10(v) { return String(v || '').slice(0, 10); }
function normCode(symbol) {
  return String(symbol || '').replace(/^(SH|SZ|BJ)/i, '').replace(/\.(SS|SZ|BJ)$/i, '').trim();
}

// ── 分类：交易所官方 column_name 优先，标题正则兜底 ──────────────────────────
const RE_PLAN = /(减持股份计划|减持计划|拟减持|计划减持|减持股份预披露|减持预披露)/;
const RE_PROGRESS = /(减持进展|减持股份进展|减持计划进展|减持时间过半|减持数量过半)/;
const RE_RESULT = /(减持结果|减持计划.*(届满|期限届满|时间届满)|减持.*实施完毕|减持.*完成|提前终止减持|减持计划.*终止)/;
const RE_UNSOLD = /(未减持|未实施|尚未减持|未进行减持|未减持公司股份|届满暨未减持)/;
const RE_TERMINATED = /(提前终止|终止实施|决定终止)/;

/** 是否属于「股东减持」类公告：官方分类命中，或标题命中且不是增持 */
function isReductionAnn(item) {
  const col = String(item.columnName || item.column_name || '');
  const title = String(item.title || '');
  // 增持类一律排除（含「增持预披露」）：只含「增持」不含「减持」即为增持公告。
  // 不能用「增持 + 未命中 RE_PLAN」判定——那样「增持预披露」会因命中 RE_PLAN 被误认成减持。
  if (/增持/.test(title) && !/减持/.test(title)) return false;
  if (/股东.*股份减持|实际控制人.*减持|股份减持/.test(col)) return true;
  return RE_PLAN.test(title) || RE_PROGRESS.test(title) || RE_RESULT.test(title);
}

/** 公告类型：plan / progress / result / other */
function annKind(item) {
  const t = String(item.title || '');
  if (RE_UNSOLD.test(t) || RE_RESULT.test(t)) return 'result';
  if (RE_PROGRESS.test(t)) return 'progress';
  if (RE_PLAN.test(t)) return 'plan';
  return 'other';
}

// ── 正文解析 ────────────────────────────────────────────────────────────────
/**
 * 计划减持比例：真实公告有三种写法，按可靠性从高到低取。
 *   ① 表格版（华安）「计划减持比例 不超过：0.9952%」
 *   ② 「不超过：X%」
 *   ③ 「减持股份不超过 N 股，…占公司总股本的 X%」——必须先锚定「不超过 N 股」，
 *      再在**其后切片**里找「占公司总股本 X%」，否则会先撞上文中更早的「持股占公司总股本 10.29%」
 *      或紧邻的「占其持有公司股份 29.05%」，两种都是错的。
 */
function parsePlanRatio(text) {
  const s = String(text || '').replace(/\s+/g, ' ');
  let m = s.match(/计划减持比例[^0-9%]{0,20}?([0-9]+(?:\.[0-9]+)?)\s*%/);
  if (m) return num(m[1]);
  m = s.match(/不超过[：: ]*([0-9]+(?:\.[0-9]+)?)\s*%/);
  if (m) return num(m[1]);
  const anchor = s.match(/(?:减持|转让)[^。；]{0,40}?不超过\s*([0-9,，.]+)\s*股/);
  if (anchor) {
    const after = s.slice(anchor.index + anchor[0].length, anchor.index + anchor[0].length + 160);
    const r = after.match(/占公司总股本(?:的|比例)?\s*([0-9]+(?:\.[0-9]+)?)\s*%/);
    if (r) return num(r[1]);
  }
  return null;
}
function parsePlanShares(text) {
  const s = String(text || '').replace(/\s+/g, ' ');
  const m = s.match(/计划减持数量[^0-9]{0,20}?([0-9,，]+)\s*股/)
    || s.match(/(?:减持|转让)[^。；]{0,40}?不超过\s*([0-9,，.]+)\s*股/);
  if (!m) return null;
  const raw = String(m[1]).replace(/[,，]/g, '');
  const v = Number(raw);
  if (!Number.isFinite(v)) return null;
  // 「1,893.5561 万股」这种带「万」的单位要 ×10000，否则量级错 4 个数量级
  return /万\s*股/.test(m[0]) ? Math.round(v * 10000) : v;
}
/**
 * 股东名称：优先显式标签，其次「XXX（以下简称」；必须排除上市公司自身。
 * 实测踩过两个坑：①「系巨人网络集团股份有限公司」把前缀「系」和上市公司名一起抓走；
 * ② 格力那条只有结果公告，抓成了「珠海格力电器股份有限公司」——那是发行人不是减持主体。
 */
function parseShareholder(text, issuer) {
  const s = String(text || '').replace(/\s+/g, ' ');
  const cands = [];
  // 显式标签：冒号版「股东名称：X」与表格版「股东名称 X」（无冒号）都要覆盖。
  // 表格版必须用「公司后缀」做右边界，否则会把表头「股东名称 减持方式 减持期间…」整串抓走。
  const SUFFIX = '(?:有限责任公司|股份有限公司|有限公司|合伙企业[（(]有限合伙[）)])';
  const m1 = s.match(new RegExp('(?:股东名称|拟减持主体|减持主体|减持股东)\\s*[：:]?\\s*([\\u4e00-\\u9fa5（）()A-Za-z]{2,40}?' + SUFFIX + ')'));
  if (m1) cands.push(m1[1]);
  const m2 = s.match(/([\u4e00-\u9fa5A-Za-z]{2,30}(?:有限责任公司|股份有限公司|有限公司|合伙企业|资产管理|投资基金|集团))[（(]以下简称/);
  if (m2) cands.push(m2[1]);
  const m3 = s.match(/([\u4e00-\u9fa5]{2,30}(?:有限责任公司|股份有限公司|有限公司|合伙企业))\s*系/);
  if (m3) cands.push(m3[1]);
  // 「股东珠海明骏投资合伙企业（有限合伙）保证向本公司提供…」——格力这类开头句式
  const m4 = s.match(/股东([\u4e00-\u9fa5（）()]{4,40}?(?:有限责任公司|股份有限公司|有限公司|合伙企业(?:[（(]有限合伙[）)])?))\s*保证/);
  if (m4) cands.push(m4[1]);
  const clean = (x) => String(x || '')
    .replace(/^[系为是．.\s\d]+/, '')
    .replace(/[（(]\s*$/, '')
    .replace(/^.*?名称[：:]/, '')
    .trim();
  for (const c of cands) {
    const v = clean(c);
    if (!v || v.length < 4) continue;
    if (issuer && (v.indexOf(issuer) !== -1 || issuer.indexOf(v) !== -1)) continue; // 排除发行人本身
    if (/股份有限公司$/.test(v) && issuer && v.indexOf(issuer) !== -1) continue;
    return v;
  }
  return null;
}
/** 减持期间：2026 年 7 月 21 日～2026 年 10 月 21 日（也兼容 2026/7/16—2026/8/7） */
function parsePeriod(text) {
  const s = String(text || '').replace(/\s+/g, ' ');
  let m = s.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*[～~\-—至]+\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (m) {
    const p = (a, b, c) => `${a}-${String(b).padStart(2, '0')}-${String(c).padStart(2, '0')}`;
    return { start: p(m[1], m[2], m[3]), end: p(m[4], m[5], m[6]) };
  }
  m = s.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})\s*[～~\-—至]+\s*(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  if (m) {
    const p = (a, b, c) => `${a}-${String(b).padStart(2, '0')}-${String(c).padStart(2, '0')}`;
    return { start: p(m[1], m[2], m[3]), end: p(m[4], m[5], m[6]) };
  }
  return null;
}
/**
 * 已减持比例：结果公告会**先复述计划上限、末尾才给实际结果**，所以不能取第一个命中的百分比。
 * 实测 002558：正文里先出现「不超过 56,806,974 股，占公司总股本的 2.99%」（这是计划上限），
 * 后面才是「合计减持公司股份 1,893.5561 万股，占公司总股本比例 0.9963%」（这才是已减）。
 * 策略：按 。； 切句，只认「含减持 + 含占公司总股本 + 不含不超过/拟减持/计划」的句子，取第一个。
 */
function parseSoldRatio(text) {
  const s = String(text || '').replace(/\s+/g, ' ');
  const m0 = s.match(/累计减持[^。；]{0,40}?([0-9]+(?:\.[0-9]+)?)\s*%/);
  if (m0) return num(m0[1]);
  const sents = s.split(/[。；;]/);
  for (const raw of sents) {
    const t = raw.trim();
    if (!t) continue;
    if (!/减持/.test(t)) continue;
    if (/不超过|拟减持|计划减持|预披露/.test(t)) continue;   // 计划口吻，不是实际结果
    const m = t.match(/占公司总股本(?:的|比例)?\s*([0-9]+(?:\.[0-9]+)?)\s*%/);
    if (m) return num(m[1]);
    const m2 = t.match(/减持[^0-9%]{0,30}?([0-9]+(?:\.[0-9]+)?)\s*%/);
    if (m2) return num(m2[1]);
  }
  const m3 = s.match(/已减持[^。；]{0,40}?([0-9]+(?:\.[0-9]+)?)\s*%/);
  return m3 ? num(m3[1]) : null;
}

// ── 网络取数（带缓存，失败即如实返回） ──────────────────────────────────────
async function fetchAnnouncements(code, max = 60) {
  const c = normCode(code);
  const key = 'ann:' + c + ':' + max;
  const hit = _get(key);
  if (hit) return hit;
  try {
    const n = Math.min(Math.max(max, 10), 60);
    const url = `${ANN_LIST_URL}?sr=-1&page_size=${n}&page_index=1&ann_type=A&client_source=web&stock_list=${c}&f_node=0&s_node=0`;
    const resp = await axios.get(url, { headers: HDR, timeout: 12000 });
    const list = resp.data?.data?.list || [];
    const items = list.map(a => ({
      title: a.title || a.title_ch || '',
      date: d10(a.notice_date || a.eiTime || a.display_time),
      art_code: a.art_code || '',
      columnName: Array.isArray(a.columns) && a.columns[0] ? String(a.columns[0].column_name || '') : '',
    })).filter(x => x.title && x.date);
    return _set(key, { ok: true, items });
  } catch (e) {
    return _set(key, { ok: false, error: String(e.message || e).slice(0, 200), items: [] });
  }
}

async function fetchAnnouncementText(artCode) {
  if (!artCode) return { ok: false, error: '缺少 art_code' };
  const key = 'anntext:' + artCode;
  const hit = _get(key);
  if (hit) return hit;
  try {
    const resp = await axios.get(`${ANN_TEXT_URL}?art_code=${artCode}&client_source=web&page_index=1`,
      { headers: HDR, timeout: 15000 });
    const d = resp.data?.data || {};
    const text = d.notice_content || d.content || '';
    if (!text) return _set(key, { ok: false, error: '正文为空' });
    return _set(key, { ok: true, text: String(text) });
  } catch (e) {
    return _set(key, { ok: false, error: String(e.message || e).slice(0, 200) });
  }
}

/** 中登质押比例：按代码取最近一条快照；过旧即视为「当前无质押」 */
async function fetchPledgeLatest(code) {
  const c = normCode(code);
  const key = 'pledge:' + c;
  const hit = _get(key);
  if (hit) return hit;
  try {
    const filter = `(SECURITY_CODE="${c}")`;
    const url = `${DC_URL}?reportName=RPT_CSDC_LIST&columns=ALL&filter=${encodeURIComponent(filter)}`
      + `&sortColumns=TRADE_DATE&sortTypes=-1&pageSize=3&pageNumber=1&source=WEB&client=WEB`;
    const resp = await axios.get(url, { headers: HDR, timeout: 12000 });
    const rows = resp.data?.result?.data;
    if (!Array.isArray(rows) || !rows.length) {
      // 名单里没有 = 从未质押或已全部解押。这是「无该项」语义，不是缺数据。
      return _set(key, { ok: true, ratio: 0, tradeDate: null, stale: true, note: '中登质押名单中无该股记录（视为当前无质押）', source: '中登·RPT_CSDC_LIST' });
    }
    const top = rows[0];
    const tradeDate = d10(top.TRADE_DATE);
    const days = tradeDate ? Math.floor((Date.now() - Date.parse(tradeDate)) / 86400000) : null;
    const stale = days === null || days > PLEDGE_FRESH_DAYS;
    const latestRatio = num(top.PLEDGE_RATIO);
    return _set(key, {
      ok: true,
      ratio: stale ? 0 : latestRatio,
      rawRatio: latestRatio,
      tradeDate,
      stale,
      daysAgo: days,
      note: stale
        ? `最近一条中登质押记录为 ${tradeDate}（比例 ${latestRatio}%），距今 ${days} 天未更新且已在名单外 → 视为当前无质押`
        : `${tradeDate} 中登质押比例 ${latestRatio}%`,
      source: '中登·RPT_CSDC_LIST',
    });
  } catch (e) {
    return _set(key, { ok: false, error: String(e.message || e).slice(0, 200) });
  }
}

// ── 减持事件归并 ────────────────────────────────────────────────────────────
/**
 * 把「计划 + 进展/结果」归并成一个当前有效的减持状态。
 * 返回 status 语义：
 *   none              无减持类公告
 *   planned_active    计划期内、尚未见结果公告 → 现存风险
 *   planned_expired_unsold  计划届满但未减持/未实施 → 已了结，不算利空
 *   terminated        提前终止 → 已了结
 *   executed          已实际减持 → 已发生的事实
 */
function resolveReduction(anns, texts) {
  const rel = (anns || []).filter(isReductionAnn);
  if (!rel.length) return { status: 'none', events: [] };

  const plans = rel.filter(a => annKind(a) === 'plan');
  const results = rel.filter(a => annKind(a) === 'result');
  const latestPlan = plans[0] || null;
  const latestResult = results[0] || null;

  const planText = latestPlan && texts[latestPlan.art_code] ? texts[latestPlan.art_code] : '';
  const resultText = latestResult && texts[latestResult.art_code] ? texts[latestResult.art_code] : '';

  // 发行人简称：标题格式固定为「简称:标题」，用于把「抓成上市公司自己」的结果剔除
  const issuer = String((latestPlan || latestResult || {}).title || '').split(':')[0].trim();
  const shareholder = parseShareholder(planText, issuer) || parseShareholder(resultText, issuer);
  // 部分股票近一年内没有「计划公告」（如 000651 只剩结果公告），计划比例/期间需回落到结果公告正文
  const planSrc = planText || resultText;
  const planRatio = parsePlanRatio(planSrc);
  const planShares = parsePlanShares(planSrc);
  const period = parsePeriod(planSrc);

  let status = 'none';
  let soldRatio = null;
  if (latestResult) {
    const rt = String(latestResult.title || '');
    soldRatio = parseSoldRatio(resultText);
    if (RE_UNSOLD.test(rt) || (soldRatio !== null && soldRatio === 0)) status = 'planned_expired_unsold';
    else if (RE_TERMINATED.test(rt) || RE_TERMINATED.test(resultText)) status = 'terminated';
    else status = 'executed';
  } else if (latestPlan) {
    const today = new Date().toISOString().slice(0, 10);
    status = period && period.end && today > period.end ? 'planned_expired_unsold' : 'planned_active';
  }

  return {
    status,
    shareholder: shareholder || null,
    planRatio,
    planShares,
    soldRatio,
    period,
    planDate: latestPlan ? latestPlan.date : null,
    resultDate: latestResult ? latestResult.date : null,
    planTitle: latestPlan ? latestPlan.title : null,
    resultTitle: latestResult ? latestResult.title : null,
    eventCount: rel.length,
  };
}

/**
 * 对外主函数：取数 + 解析 + 覆盖率自检。
 * 覆盖率 = 能被成功解析出正文的减持类公告数 ÷ 减持类公告数。
 * 低于 COVERAGE_MIN 一律 ok:false（退回 uncovered），因为漏解析会把「有减持」判成「安全」。
 */
async function buildHoldingRisk(symbol, opts = {}) {
  const max = opts.max || 60;
  const [annRes, pledge] = await Promise.all([fetchAnnouncements(symbol, max), fetchPledgeLatest(symbol)]);
  if (!annRes.ok) {
    return { ok: false, error: '公告列表取数失败：' + (annRes.error || '未知'), pledge: pledge.ok ? pledge : null };
  }
  const rel = annRes.items.filter(isReductionAnn);

  // 只对与减持状态判定相关的公告取正文（计划 + 结果），控制请求数
  const need = rel.filter(a => annKind(a) === 'plan' || annKind(a) === 'result').slice(0, 6);
  const texts = {};
  let textOk = 0;
  for (const a of need) {
    if (!a.art_code) continue;
    const r = await fetchAnnouncementText(a.art_code);
    if (r.ok) { texts[a.art_code] = r.text; textOk++; }
  }
  const coverage = need.length === 0 ? 1 : textOk / need.length;

  if (rel.length > 0 && coverage < COVERAGE_MIN) {
    return {
      ok: false,
      error: `减持公告正文解析覆盖率 ${(coverage * 100).toFixed(1)}% < ${(COVERAGE_MIN * 100).toFixed(0)}%，按 uncovered 处理（宁可说不知道，也不给可能漏判的结论）`,
      coverage,
      pledge: pledge.ok ? pledge : null,
      reductionCount: rel.length,
    };
  }

  return {
    ok: true,
    reduction: resolveReduction(annRes.items, texts),
    reductionCount: rel.length,
    coverage,
    pledge: pledge.ok ? pledge : { ok: false, error: pledge.error },
    source: '东财公告(np-anotice/np-cnotice) + 中登质押(RPT_CSDC_LIST)',
  };
}

module.exports = {
  buildHoldingRisk, fetchAnnouncements, fetchAnnouncementText, fetchPledgeLatest,
  isReductionAnn, annKind, resolveReduction,
  parsePlanRatio, parsePlanShares, parseShareholder, parsePeriod, parseSoldRatio,
  PLEDGE_FRESH_DAYS, COVERAGE_MIN,
};
