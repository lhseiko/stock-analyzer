'use strict';
/**
 * 第 158 条：v17 只读材料装配与四态判定。
 * - 材料只从本地 DB/文件只读摘录；不联网、不调模型、不读 data/feed/exam 历史回填件、不读 ai_cache 模型缓存。
 * - 每类材料给出合规 {url,date} 或落到阻断码；四态判定严格按 02 v11 §二.9 矩阵：是 / 条件性 / 部分 / 否。
 * - 14 类材料映射见 02 v11 §二.8；21 答题模块清单见 §二.9。
 * 阻断码：MATERIAL_MISSING / SOURCE_URL_MISSING / MATERIAL_STALE / DEPENDENCY_MISSING / INPUT_SNAPSHOT_EXPIRED。
 */
const fs = require('fs');
const path = require('path');
const U = require('./examUtil');
const Ingest = require('./examIngest');

const ROOT = path.resolve(__dirname, '..');

const BLOCKER = {
  MATERIAL_MISSING: 'MATERIAL_MISSING',
  SOURCE_URL_MISSING: 'SOURCE_URL_MISSING',
  MATERIAL_STALE: 'MATERIAL_STALE',
  DEPENDENCY_MISSING: 'DEPENDENCY_MISSING',
  INPUT_SNAPSHOT_EXPIRED: 'INPUT_SNAPSHOT_EXPIRED',
};

// 新鲜度阈值（口径来自 02 v11 §二.8；离线确定性判定，不写死当日行情值）。
const VALUATION_MAX_AGE_DAYS = 30;
const INDUSTRY_MAX_AGE_DAYS = 14;
const DECISION_MAX_AGE_DAYS = 7;

function loadDb() {
  const db = require('./db');
  return db.getDb ? db.getDb() : db.db;
}

function allowedDomains(rules) {
  return (rules && rules.sources && rules.sources.defaultAllowedDomains) || U.loadRules().sources.defaultAllowedDomains;
}

function marketPrefix(code) {
  const c = String(code || '');
  if (/^6/.test(c)) return 'sh';
  if (/^(0|3)/.test(c)) return 'sz';
  return 'sh';
}

/** 个股行情公开页（白名单 eastmoney.com）。 */
function quoteUrl(code) {
  return `https://quote.eastmoney.com/${marketPrefix(code)}${String(code)}.html`;
}

/** 个股资金流向公开页（纯 6 位代码，无 sh/sz 前缀；白名单子域 data.eastmoney.com）。 */
function zjlxUrl(code) {
  return `https://data.eastmoney.com/zjlx/${String(code)}.html`;
}

function hostOf(url) {
  try { return new URL(String(url)).hostname.toLowerCase(); } catch (e) { return ''; }
}

/** URL 合规：非私网、域名命中白名单。复用 examIngest 判定。 */
function isAllowedUrl(url, rules) {
  if (!url || Ingest.isPrivateUrl(url)) return false;
  const host = hostOf(url);
  return !!host && Ingest.domainAllowed(host, allowedDomains(rules));
}

function readLatestBar(db, code) {
  const row = db.prepare("SELECT * FROM daily_bars WHERE symbol=? ORDER BY trade_date DESC LIMIT 1").get(String(code));
  return row || null;
}

function readCapitalFlow(db, code) {
  const raw = String(code || '');
  const bare = raw.replace(/^(sh|sz)/i, '');
  const candidates = Array.from(new Set([raw, bare, 'sh' + bare, 'sz' + bare]));
  const marks = candidates.map(() => '?').join(',');
  const row = db.prepare("SELECT * FROM capital_flow_daily WHERE symbol IN (" + marks + ") ORDER BY trade_date DESC LIMIT 1").get(...candidates);
  return row || null;
}

function readFactRow(db, key, code) {
  const row = db.prepare("SELECT * FROM data_points WHERE key=? AND symbol=? ORDER BY as_of DESC LIMIT 1").get(String(key), String(code));
  return row || null;
}

function readEmotionSnapshot(root) {
  const p = path.join(root || ROOT, 'data', 'market-emotion', 'snapshots.json');
  let arr;
  try { arr = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
  const list = Array.isArray(arr) ? arr : (arr.snapshots || []);
  return list.length ? list[list.length - 1] : null;
}

function readJsonFile(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

/** 多阻断码并存：不去重，同一材料可同时落缺件/过期/无链接等多条阻断。 */
function pushBlocker(blockers, code, reason) {
  blockers.push({ code, reason });
}

function _daysBetween(dateStr, now) {
  if (!dateStr) return null;
  const t = new Date(String(dateStr) + 'T00:00:00Z').getTime();
  if (Number.isNaN(t)) return null;
  return Math.round((now - t) / 86400000);
}

function _rowIsFresh(row, now) {
  if (!row || !row.valid_until) return true; // 行内无 TTL 不据此判过期
  const t = new Date(row.valid_until).getTime();
  if (Number.isNaN(t)) return true;
  return now <= t;
}

function _factsOf(valueText) {
  let v;
  try { v = JSON.parse(valueText); } catch (e) { return null; }
  if (Array.isArray(v)) return v;
  return v;
}

/* ---------- 各材料类型装配 ---------- */

function _marketSnapshot(o, blockers, materials, refs, now) {
  const { db, code, rules, root } = o;
  if (o.scope === 'all_market') {
    const snap = readEmotionSnapshot(root);
    if (!snap || !snap.date) { pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, '大盘情绪快照缺失'); return; }
    // 大盘指数 OHLC/实时点位本地未落盘；情绪/指数公开 URL 模板尚未钉定 → SOURCE_URL_MISSING。
    pushBlocker(blockers, BLOCKER.SOURCE_URL_MISSING, '大盘情绪/指数公开页面 URL 模板未落定');
    materials.push({
      type: 'market_snapshot', label: '大盘情绪快照', date: snap.date, url: null,
      sourceName: 'market-emotion/snapshots.json',
      facts: { date: snap.date, indexClose: snap.indexClose, indexChgPct: snap.indexChgPct, score: snap.score, tendency: snap.tendency },
    });
    return;
  }
  const bar = readLatestBar(db, code);
  if (!bar) { pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, `个股盘面缺 ${code} 日 K 记录`); return; }
  const url = quoteUrl(code);
  if (!isAllowedUrl(url, rules)) { pushBlocker(blockers, BLOCKER.SOURCE_URL_MISSING, '行情页 URL 域名不合规'); return; }
  materials.push({
    type: 'market_snapshot', label: '个股盘面', date: bar.trade_date, url, sourceName: 'daily_bars',
    facts: { open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume, volumeUnit: bar.volume_unit },
  });
  refs.push({ url, date: bar.trade_date });
}

function _fundFlowSnapshot(o, blockers, materials, refs) {
  const { db, code, rules } = o;
  if (o.scope === 'all_market') {
    pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, '本地无大盘资金聚合净额行');
    return;
  }
  const cf = readCapitalFlow(db, code);
  if (!cf) { pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, `个股资金流缺 ${code} 当日记录`); return; }
  const url = zjlxUrl(code);
  if (!isAllowedUrl(url, rules)) { pushBlocker(blockers, BLOCKER.SOURCE_URL_MISSING, '资金流页 URL 域名不合规'); return; }
  materials.push({
    type: 'fund_flow_snapshot', label: '个股资金流向', date: cf.trade_date, url, sourceName: 'capital_flow_daily',
    facts: { mainNet: cf.main_net != null ? cf.main_net : ((Number.isFinite(Number(cf.super_large_net)) && Number.isFinite(Number(cf.large_net))) ? Number(cf.super_large_net) + Number(cf.large_net) : null), superLargeNet: cf.super_large_net, largeNet: cf.large_net, mediumNet: cf.medium_net, smallNet: cf.small_net, netAmount: cf.net_amount },
  });
  refs.push({ url, date: cf.trade_date });
}

/** 财报三表：本地无 revenue/cost/经营现金流/三费序列；segment/research 仅文字材料且多无合规 URL。 */
function _financialReport(o, blockers, materials) {
  const { db, code, rules } = o;
  // 三表科目序列缺件（M039/M046/M052 无完整材料；M038 partial 同口径）。
  pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, '本地无三表科目序列（营收/成本/现金流/三费）');
  const seg = readFactRow(db, 'fact:segment', code);
  const research = readFactRow(db, 'fact:research', code);
  let hasSegmentText = false;
  if (seg) {
    const v = _factsOf(seg.value_text);
    if (v && (v.dims || v.asOf)) hasSegmentText = true;
  }
  // segment/research 无现存合规公开 URL；announcements items[].url 才可能合规。
  if (seg || research) pushBlocker(blockers, BLOCKER.SOURCE_URL_MISSING, '主营构成/研报文字无合规公开 URL');
  if (seg && !_rowIsFresh(seg, o.now)) pushBlocker(blockers, BLOCKER.MATERIAL_STALE, '主营构成材料已过 TTL');
  if (research && !_rowIsFresh(research, o.now)) pushBlocker(blockers, BLOCKER.MATERIAL_STALE, '研报材料已过 TTL');
  if (hasSegmentText) {
    materials.push({
      type: 'financial_report', label: '主营构成（文字，无合规来源链接）', date: seg && seg.as_of, url: null,
      sourceName: 'fact:segment', facts: { period: seg && seg.as_of, note: '仅主营构成文字；三表数值由系统本地填，答卷不填三表数值' },
    });
  }
}

function _valuationSnapshot(o, blockers, materials, refs) {
  const { code, rules, root, now } = o;
  const file = path.join(root, 'data', 'valuation', String(code) + '.json');
  const v = fs.existsSync(file) ? readJsonFile(file) : null;
  if (!v) { pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, `估值快照缺 ${code} 文件`); return; }
  const date = v.dataAsOf || null;
  if (!date) { pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, '估值快照缺数据日期'); return; }
  const age = _daysBetween(date, now);
  if (age == null || age > VALUATION_MAX_AGE_DAYS) pushBlocker(blockers, BLOCKER.MATERIAL_STALE, `估值快照偏旧（dataAsOf=${date}）`);
  // 文件内无现存 URL；按个股行情固定模板构造（白名单 eastmoney.com）。
  const url = quoteUrl(code);
  if (!isAllowedUrl(url, rules)) { pushBlocker(blockers, BLOCKER.SOURCE_URL_MISSING, '估值来源行情页 URL 域名不合规'); return; }
  materials.push({
    type: 'valuation_snapshot', label: '估值快照', date, url, sourceName: 'data/valuation',
    facts: { name: v.name, kind: v.kind, dataAsOf: date },
  });
  refs.push({ url, date });
}

function _industrySnapshot(o, blockers, materials) {
  const { code, rules, root, now } = o;
  const dir = path.join(root, 'data', 'cache', 'industry_prosperity');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch (e) { files = []; }
  let hit = null;
  for (const f of files) {
    const j = readJsonFile(path.join(dir, f));
    if (j && String(j.symbol) === String(code)) { hit = { file: f, j }; break; }
  }
  if (!hit) { pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, `未命中 ${code} 行业景气缓存`); return; }
  const date = hit.j.date || null;
  if (date) {
    const age = _daysBetween(date, now);
    if (age == null || age > INDUSTRY_MAX_AGE_DAYS) pushBlocker(blockers, BLOCKER.MATERIAL_STALE, `行业景气缓存偏旧（${date}）`);
  }
  // 现有缓存内 URL 域名 legulegu.com 不在白名单；无现存合规 URL。
  pushBlocker(blockers, BLOCKER.SOURCE_URL_MISSING, '行业景气缓存无合规公开 URL（现有外部域名不在白名单）');
  materials.push({
    type: 'industry_snapshot', label: '行业景气缓存', date, url: null, sourceName: 'industry_prosperity',
    facts: { industry: hit.j.industry && hit.j.industry.sectorName, verdict: hit.j.verdict, date },
  });
}

function _industryWeekly(o, blockers, materials) {
  const { code, root, now } = o;
  const weeklyDir = path.join(root, 'data', 'hotTopics', 'weekly');
  let weeklyFiles = [];
  try { weeklyFiles = fs.readdirSync(weeklyDir).filter((f) => /^\d{4}-W\d+\.json$/.test(f)); } catch (e) { weeklyFiles = []; }
  weeklyFiles.sort();
  const latest = weeklyFiles.length ? readJsonFile(path.join(weeklyDir, weeklyFiles[weeklyFiles.length - 1])) : null;
  const bgFile = path.join(root, 'data', 'industry-analysis', String(code) + '.json');
  const bg = fs.existsSync(bgFile) ? readJsonFile(bgFile) : null;
  if (!latest && !bg) { pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, '周度热点与行业背景均缺件'); return; }
  // weekly.sources 是平台采集状态、industry-analysis.source 是文献名串，均非条目 URL。
  pushBlocker(blockers, BLOCKER.SOURCE_URL_MISSING, '周报/行业背景无合规公开条目 URL');
  if (latest && latest.date) {
    const age = _daysBetween(latest.date, now);
    if (age == null || age > INDUSTRY_MAX_AGE_DAYS) pushBlocker(blockers, BLOCKER.MATERIAL_STALE, `周度热点偏旧（${latest.date}）`);
  }
  materials.push({
    type: 'industry_weekly', label: '行业周报与背景', date: (latest && latest.date) || (bg && bg.updatedAt) || null,
    url: null, sourceName: 'hotTopics/weekly + industry-analysis',
    facts: { weekKey: latest && latest.weekKey, completeness: latest && latest.completeness, industryName: bg && bg.industryName },
  });
}

function _inputSnapshots(o, blockers, materials, refs) {
  const snaps = Array.isArray(o.inputSnapshots) ? o.inputSnapshots : [];
  if (!snaps.length) { pushBlocker(blockers, BLOCKER.DEPENDENCY_MISSING, '上游交卷快照缺件'); return; }
  let hasRef = false;
  snaps.forEach((s) => {
    const miss = ['sourceModuleId', 'sourceExamId', 'sourceAttemptId', 'backfillRef', 'sourceDataDate', 'ttlExpiry', 'contentHash']
      .filter((k) => !(s && k in s) || s[k] == null || s[k] === '');
    if (miss.length) { pushBlocker(blockers, BLOCKER.DEPENDENCY_MISSING, `上游快照字段缺 ${miss.join(',')}`); return; }
    const expired = s.ttlExpiry && new Date(s.ttlExpiry).getTime() <= o.now;
    if (expired) pushBlocker(blockers, BLOCKER.INPUT_SNAPSHOT_EXPIRED, '上游快照已过 ttlExpiry');
    const refUrl = s.sourceUrl || (s.refs && s.refs[0] && s.refs[0].url);
    const refDate = s.sourceDate || (s.refs && s.refs[0] && s.refs[0].date);
    if (!refUrl || !refDate) pushBlocker(blockers, BLOCKER.SOURCE_URL_MISSING, '上游答卷无合规来源 URL/日期');
    else hasRef = true;
    materials.push({
      type: 'input_snapshots', label: '上游交卷快照', date: s.sourceDataDate, url: refUrl || null,
      sourceName: 'upstream-snapshot', facts: { sourceModuleId: s.sourceModuleId, sourceExamId: s.sourceExamId },
    });
  });
  if (hasRef) refs.push({ url: (snaps[0].sourceUrl || snaps[0].refs[0].url), date: snaps[0].sourceDataDate });
}

function _weeklySnapshot(o, blockers, materials) {
  const { db, code, rules } = o;
  const row = readFactRow(db, 'fact:research', code);
  if (!row) { pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, `研报材料缺 ${code} 行`); return; }
  if (!_rowIsFresh(row, o.now)) pushBlocker(blockers, BLOCKER.MATERIAL_STALE, '研报材料已过 TTL');
  // source=eastmoney:reportapi 非 URL，items[] 无 URL 字段 → SOURCE_URL_MISSING。
  pushBlocker(blockers, BLOCKER.SOURCE_URL_MISSING, '研报条目无可抄合规公开 URL');
  const v = _factsOf(row.value_text);
  const items = Array.isArray(v) ? v : (v && v.items) || [];
  const titles = items.slice(0, 3).map((x) => x && x.title).filter(Boolean);
  materials.push({
    type: 'weekly_snapshot', label: '研报点评（文字，无合规来源链接）', date: row.as_of, url: null,
    sourceName: 'fact:research', facts: { titles, asOf: row.as_of },
  });
}

function _eventSnapshot(o, blockers, materials, refs) {
  const { db, code, rules } = o;
  const row = readFactRow(db, 'fact:announcements', code);
  if (!row) { pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, `公告材料缺 ${code} 行`); return; }
  if (!_rowIsFresh(row, o.now)) pushBlocker(blockers, BLOCKER.MATERIAL_STALE, '公告材料已过 TTL');
  const v = _factsOf(row.value_text);
  const items = Array.isArray(v) ? v : (v && v.items) || [];
  const valid = items.filter((x) => x && x.url && isAllowedUrl(x.url, rules));
  if (!valid.length) pushBlocker(blockers, BLOCKER.SOURCE_URL_MISSING, '公告条目无合规公开 URL');
  valid.slice(0, 3).forEach((x) => {
    materials.push({
      type: 'event_snapshot', label: '公告事件', date: x.date || row.as_of, url: x.url,
      sourceName: x.source || 'fact:announcements', facts: { title: x.title, category: x.category, date: x.date || row.as_of },
    });
    refs.push({ url: x.url, date: x.date || row.as_of });
  });
}

function _trendSnapshot(blockers) {
  // 无落盘趋势快照；运行时联网结果与判断/统计函数均非只读材料源。
  pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, '无本地落盘趋势快照');
  pushBlocker(blockers, BLOCKER.SOURCE_URL_MISSING, '趋势依据无落盘合规公开 URL');
}

function _symbolRequest(o, blockers, materials) {
  const { code, root, now } = o;
  const file = path.join(root, 'data', 'feed', 'decision', String(code) + '.json');
  const v = fs.existsSync(file) ? readJsonFile(file) : null;
  if (!v) { pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, `按需请求件缺 ${code}`); return; }
  const date = v.asOf || null;
  if (date) {
    const age = _daysBetween(date, now);
    if (age == null || age > DECISION_MAX_AGE_DAYS) pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, `请求件为历史件（asOf=${date}，非当日有效）`);
  } else {
    pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, '请求件缺有效日期');
  }
  // 请求件为本地 on_demand 提问记录，无公开 URL 字段。
  pushBlocker(blockers, BLOCKER.SOURCE_URL_MISSING, '按需请求件无合规公开 URL');
  materials.push({
    type: 'symbol_request', label: '按需个股请求', date, url: null, sourceName: 'data/feed/decision',
    facts: { note: '用户在请求件中提出的待答问题原文', asOf: date },
  });
}

const FEED_MATERIAL_TYPES = new Set(['announcement_feed', 'external_news_feed', 'rating_feed']);

/**
 * 装配指定材料类型。
 * @param {object} o
 * @param {string} o.moduleId
 * @param {string} [o.symbol] 个股代码；大盘/行业类可空
 * @param {string} [o.scope] watchlist|all_market|industry|symbol
 * @param {string[]} o.materialTypes 来自 examPaperSpecV17 MODULE_MATERIALS
 * @param {string} [o.operatingDate]
 * @param {object} [o.db] 可注入测试 DB
 * @param {string} [o.root] 项目根
 * @param {object} [o.rules] 可注入规则
 * @param {Array} [o.inputSnapshots] M036 上游快照
 * @param {number} [o.now] 可注入当前时间戳（离线确定性）
 */
function assembleMaterials(o) {
  const db = o.db || loadDb();
  const root = o.root || ROOT;
  const rules = o.rules || U.loadRules();
  const now = o.now || Date.now();
  const materials = [];
  const blockers = [];
  const refs = [];
  const scope = o.scope || 'watchlist';
  const code = o.symbol ? String(o.symbol) : '';
  const ctx = Object.assign({}, o, { db, code, rules, root, now });

  const feed = (o.materialTypes || []).every((t) => FEED_MATERIAL_TYPES.has(t));

  // M065 模块级阻断：按 02 v11 §二.9 事件点评只走阻断分支，不渲染真实发卷；
  // 不因个别标的公告新鲜/URL 合规而局部放行。
  if (o.moduleId === 'M065') {
    pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, 'M065 模块级阻断：事件点评按 §二.9 只走阻断分支');
  }

  (o.materialTypes || []).forEach((type) => {
    switch (type) {
      case 'market_snapshot': return _marketSnapshot(ctx, blockers, materials, refs, now);
      case 'fund_flow_snapshot': return _fundFlowSnapshot(ctx, blockers, materials, refs);
      case 'financial_report': return _financialReport(ctx, blockers, materials);
      case 'valuation_snapshot': return _valuationSnapshot(ctx, blockers, materials, refs);
      case 'industry_snapshot': return _industrySnapshot(ctx, blockers, materials);
      case 'industry_weekly': return _industryWeekly(ctx, blockers, materials);
      case 'input_snapshots': return _inputSnapshots(ctx, blockers, materials, refs);
      case 'weekly_snapshot': return _weeklySnapshot(ctx, blockers, materials);
      case 'event_snapshot': return _eventSnapshot(ctx, blockers, materials, refs);
      case 'trend_snapshot': return _trendSnapshot(blockers);
      case 'symbol_request': return _symbolRequest(ctx, blockers, materials);
      case 'announcement_feed':
      case 'external_news_feed':
      case 'rating_feed':
        // 供料通道不发答题卷；装配层不产出答题材料块。
        return;
      default:
        pushBlocker(blockers, BLOCKER.MATERIAL_MISSING, `材料类型 ${type} 只读源未在装配库落地`);
    }
  });

  return { materials, blockers, refs, feed };
}

/**
 * 四态解析（§二.9 矩阵）：
 * - 无阻断码 → 是
 * - 阻断码仅为 SOURCE_URL_MISSING（前置可落定）→ 条件性
 * - 其余任一阻断码 → 否
 * 「部分」须有契约允许缺省/部分材料证据，装配库不自动判定。
 */
function resolveCanSend(blockers) {
  const codes = new Set((blockers || []).map((b) => b.code));
  if (codes.size === 0) return '是';
  if (codes.size === 1 && codes.has(BLOCKER.SOURCE_URL_MISSING)) return '条件性';
  return '否';
}

module.exports = {
  BLOCKER,
  ROOT,
  FEED_MATERIAL_TYPES,
  loadDb,
  marketPrefix,
  quoteUrl,
  zjlxUrl,
  hostOf,
  isAllowedUrl,
  readLatestBar,
  readCapitalFlow,
  readFactRow,
  readEmotionSnapshot,
  assembleMaterials,
  resolveCanSend,
};
