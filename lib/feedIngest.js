// lib/feedIngest.js — 第 35 条 采集事实表摄入服务（唯一写入口）
//
// 职责：外部供料 / 同步器 / 本机计算三条写入路径共用同一套闸，落 feed_data。
//   闸序：写入鉴权（仅 HTTP 路径）→ 黑名单 token → 白名单完整 key → 值类型闸 → 递归值扫
// 口径来源：08-外审包.md v15 §3.2 §6（09 冻结版），运行时白名单读 config/feed_keypath_whitelist.json（与 08-附件 同源）
// 零 LLM：本文件不 require 任何模型模块，也不发任何外网请求。

const fs = require('fs');
const path = require('path');
const { getDb } = require('./db');
const { doubleOk } = require('./examReviewGate');

const WL_PATH = path.join(__dirname, '..', 'config', 'feed_keypath_whitelist.json');
let WL = null;
function whitelist() {
  if (!WL) WL = JSON.parse(fs.readFileSync(WL_PATH, 'utf8'));
  return WL;
}

// ---------- 闸 1：黑名单 token（对 external_agent / sync_from_station 生效）----------
const normKey = (s) => String(s).toLowerCase().replace(/[_\-.\s]/g, '');
function blackHits(keyPath) {
  const n = normKey(keyPath);
  const toks = whitelist().blacklist_tokens.map((t) => t.toLowerCase());
  const hard = toks.filter((t) => t && n.includes(t));
  const aux = (whitelist().aux_tokens || []).filter((t) =>
    new RegExp(`(^|[^a-z])${t}($|[^a-z])`).test(String(keyPath).toLowerCase()) && /price|target/i.test(keyPath));
  return hard.concat(aux);
}

// ---------- 闸 2：白名单完整 key + 后缀枚举 + ASCII + BK\d+ ----------
// [第48条 2026-12-10] 新增 <slug> 占位，macro 事件身份进 key_path 用。
// 只改本函数一处：prefixes / text_keys / numeric_keys 三张清单共用同一 keyRe，禁止各处各写正则。
// 占位正则取「英文小写缩写(2-8) + '-' + 年月(YYYYMM) 或发布日(YYYYMMDD)」= [a-z]{2,8}-(\d{6}|\d{8})：
// 13 卡 A2 要求「cpi（缺年月）必须 400」，而字面 [a-z0-9-]+ 会放行 cpi —— 两者冲突，按 A2 实质取严（见 progress D1）。
const SLUG_RE_SRC = '[a-z]{2,8}-(?:[0-9]{6}|[0-9]{8})';
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function keyRe(prefix) {
  const withCode = prefix.split('<code>').map((p) => p.split('<slug>').map(escRe).join(SLUG_RE_SRC)).join('BK[0-9]+');
  return new RegExp('^' + withCode + '$');
}
function keyAllowed(keyPath, dataType, source) {
  if (source !== 'external_agent' && source !== 'sync_from_station') return true; // 本机计算不设白名单
  if (!/^[A-Za-z0-9._-]+$/.test(keyPath)) return false;                            // 只允许 ASCII
  const wl = whitelist();
  const list = (wl.prefixes || {})[dataType] || [];
  if (list.some((p) => keyRe(p).test(keyPath))) return true;
  const dot = keyPath.lastIndexOf('.');
  if (dot < 0) return false;
  const head = keyPath.slice(0, dot);
  const tail = keyPath.slice(dot + 1).toLowerCase();
  const sfx = new Set((wl.suffix_whitelist || []).map((s) => s.toLowerCase()));
  return sfx.has(tail) && list.some((p) => keyRe(p).test(head));
}

// ---------- 闸 3/4：值类型 + 递归值扫 ----------
const isNumKey = (kp) => (whitelist().numeric_keys || []).some((k) => keyRe(k).test(kp));
const isTextKey = (kp) => (whitelist().text_keys || []).some((k) => keyRe(k).test(kp));
function wordHits(str) {
  const words = (whitelist().value_blacklist || []).map((w) => w.toLowerCase());
  return words.filter((w) => (/[\u4e00-\u9fff]/.test(w)
    ? str.includes(w)
    : new RegExp('\\b' + escRe(w) + '\\b', 'i').test(str)));
}

// ---------- 词表分层：事实词 vs 命令词（E-3＝丙，2026-12-09 三票 2:1 表决通过）----------
// 背景：原 `value_blacklist` 把「涨停/大涨」这类**客观事实**与「建议买入/目标价」这类**判断**同拦，
// 逼得供料方把「涨停」改写成「涨20%」，事实口径被改写。
// 口径（WorkBuddy 丙票边界）：
//   ① 命令/评级/目标价类词（命令词集合）命中 → 一律拦（含无动词命令句兜底）；
//   ② 只有事实类词命中 → 若同句出现命令动词（建议/推荐/宜/应当…）仍拦，否则**放行并打台账告警**；
//   ③ 命令词集合 = 词表全集减去事实词集合（词表只加不减，兜底能力不退化）。
const FACT_WORDS = new Set([
  '涨停', '跌停', '上涨', '下跌', '大涨', '暴跌', '暴涨', '利好', '利空',
  '超预期', '不及预期', '强于预期', '弱于预期',
]);
const CMD_VERB_RE = /(建议|推荐|应当|应该|不妨|宜|值得|可考虑|考虑|适合|不宜|务必|必须|请)/;

function classifyHits(str) {
  const s = String(str == null ? '' : str);
  const hits = wordHits(s);
  const command = hits.filter((w) => !FACT_WORDS.has(w.toLowerCase()));
  const fact = hits.filter((w) => FACT_WORDS.has(w.toLowerCase()));
  return { hits, command, fact, commandSentence: fact.length > 0 && CMD_VERB_RE.test(s) };
}
function collectStrings(v, out) {
  if (v === null || v === undefined) return;
  if (typeof v === 'string') { out.push(v); return; }
  if (Array.isArray(v)) { v.forEach((x) => collectStrings(x, out)); return; }
  if (typeof v === 'object') { for (const [k, x] of Object.entries(v)) { out.push(k); collectStrings(x, out); } }
}
// 后缀键继承基础 key 的类型（news.title.last 视同 news.title）
function kindOf(keyPath) {
  const cands = [keyPath];
  const d = keyPath.lastIndexOf('.');
  if (d > 0) cands.push(keyPath.slice(0, d));
  for (const c of cands) {
    if (isTextKey(c)) return 'text';
    if (isNumKey(c)) return 'number';
  }
  return 'number';
}
function valueGate(keyPath, valueJson) {
  let v;
  try { v = JSON.parse(valueJson); } catch (e) { return '值闸：不是合法 JSON（不收裸文本）'; }
  const kind = kindOf(keyPath);
  if (kind === 'number') {
    const wrapped = v && typeof v === 'object' && !Array.isArray(v) && typeof v.value === 'number';
    if (typeof v !== 'number' && !wrapped) return '值闸：数值叶子只收 number 或 {value:number}';
  } else {
    const wrapped = v && typeof v === 'object' && !Array.isArray(v) && typeof v.value === 'string';
    if (typeof v !== 'string' && !wrapped) return '值闸：文本叶子只收 string 或 {value:string}';
  }
  const strs = [];
  collectStrings(v, strs);
  const bad = [];
  const facts = [];
  for (const s of strs) {
    const c = classifyHits(s);
    if (c.command.length) bad.push(...c.command);
    else if (c.fact.length) {
      if (c.commandSentence) bad.push(...c.fact.map((w) => w + '（命令句式）'));
      else facts.push(...c.fact);
    }
  }
  if (facts.length) {
    // 台账告警（不拒收）：事实词放行必须留痕，供事后审计
    console.warn(`[feedIngest][fact-allow] 事实词放行 ${[...new Set(facts)].join(',')} len=${strs.length}`);
  }
  const hits = [...new Set(bad)];
  return hits.length ? '值闸：命中方向词 ' + hits.join(',') : '';
}

// ---------- 判断权统一入口（S12/S13 语义，供测试直接调用）----------
function rejectJudgment(keyPath, dataType, source) {
  const s = source || 'external_agent';
  if (s !== 'external_agent' && s !== 'sync_from_station') return { reject: false };
  const b = blackHits(keyPath);
  if (b.length) return { reject: true, reason: '黑名单 token: ' + b.join(',') };
  if (!keyAllowed(keyPath, dataType, s)) return { reject: true, reason: '白名单未登记（完整 key + 后缀枚举）' };
  return { reject: false };
}

// ---------- 写入鉴权（仅 HTTP 路径）----------
const TOKEN_MAP = () => ({
  [process.env.FEED_TOKEN_EXTERNAL || 'dev-external']: 'external_agent',
  [process.env.FEED_TOKEN_SYNC || 'dev-sync']: 'sync_from_station',
});
function authorize(token) {
  const s = TOKEN_MAP()[token];
  if (!s) return { code: 401, reason: '未登记 token' };
  return { code: 200, source: s };
}

// ---------- 落库 ----------
function nowIso() { return new Date().toISOString(); }
function nextSeq(db, symbol, dataType, keyPath, asof, source) {
  const r = db.prepare(`SELECT MAX(version_seq) AS m FROM feed_data
    WHERE source=? AND symbol=? AND data_type=? AND key_path=? AND asof=?`)
    .get(source, symbol, dataType, keyPath, asof);
  return (r && r.m ? r.m : 0) + 1;
}
// ---------- 第 84 条：asof 口径（quote 行取「行情时点」，不取采集时刻）----------
// 口径来源：dialogue/84-供料asof口径/07-最终方案.md v1.1 §四 S2/S3 + 11-拍板（用户 2026-12-16 23:10「三条都按推荐来」）。
// 三条边界（评审已证）：①asof 格式钉死北京时间秒级（21-供料模板.md:22），禁 ISO；
// ②标记走独立键 quote.asof_source / quote.asof_stale，**禁改 value_json 形状**（实测 quote.price 是裸数字，塞对象即把标量变对象）；
// ③写入闸只对 external_agent 的 quote.* 叶子生效（sync 路径有 147 行 date-only 历史，靠归一不发 400）。
const ASOF_SEC_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const QUOTE_MARKER_KEYS = new Set(['quote.asof_source', 'quote.asof_stale']);
const MARKER_SOURCES = new Set(['external_agent', 'sync_from_station']);

/** 北京时点，格式 'YYYY-MM-DD HH:mm:ss'（禁 toISOString：会把 T/Z 带进 asof，违反模板 :22） */
function bjNow() {
  const s = new Date(Date.now() + 8 * 3600 * 1000).toISOString();
  return s.slice(0, 10) + ' ' + s.slice(11, 19);
}
function isQuoteLeaf(dataType, keyPath) {
  return dataType === 'quote' && /^quote\./.test(String(keyPath)) && !QUOTE_MARKER_KEYS.has(String(keyPath));
}
function normalizeRow(row) {
  const symbol = row.symbol == null ? '' : String(row.symbol);
  const dataType = row.data_type;
  const keyPath = row.key_path;
  const valueJson = typeof row.value_json === 'string' ? row.value_json : JSON.stringify(row.value_json);
  const threeState = row.three_state || 'observed';
  // asof 原样保留（不做兜底），兜底与格式判定统一在 insertRow 里做，避免两处口径
  const asof = row.asof == null ? '' : String(row.asof).trim();
  return { symbol, dataType, keyPath, valueJson, threeState, asof, ttl: row.ttl == null ? null : row.ttl, coverageKey: row.coverage_key || null };
}
function writeMarker(db, source, n, keyPath, valueJson, asof) {
  const seq = nextSeq(db, n.symbol, n.dataType, keyPath, asof, source);
  db.prepare(`INSERT INTO feed_data
    (symbol,data_type,key_path,value_json,three_state,coverage_key,source,ingest_token,asof,ttl,version_seq,status,entry_time)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(n.symbol, n.dataType, keyPath, valueJson, 'observed', null, source,
      null, asof, null, seq, 'ok', nowIso());
  return seq;
}
function insertRow(source, tokenName, row) {
  const n = normalizeRow(row);
  if (!n.dataType || !n.keyPath) return { ok: false, code: 400, reason: 'data_type / key_path 必填' };
  if ((source === 'external_agent' || source === 'sync_from_station')) {
    const rej = rejectJudgment(n.keyPath, n.dataType, source);
    if (rej.reject) return { ok: false, code: 400, reason: rej.reason };
  }
  const quoteLeaf = isQuoteLeaf(n.dataType, n.keyPath);
  const nowBj = bjNow();
  let asof = n.asof;
  let asofSource = 'quote';
  if (!asof) {
    asof = nowBj;                       // 兜底：缺失 → 采集时刻（北京秒级）
    asofSource = 'collected';
  } else if (DATE_ONLY_RE.test(asof)) {
    asof = asof + ' 00:00:00';          // sync 旧格式归一（sync_facts 147 行 date-only），不拒收
  } else if (!ASOF_SEC_RE.test(asof) && quoteLeaf && source === 'external_agent') {
    return {
      ok: false, code: 400,
      reason: 'asof 必须是北京时间秒级 YYYY-MM-DD HH:mm:ss（见 21-供料模板.md:22），收到「' + asof.slice(0, 32) + '」',
    };
  }
  const vg = valueGate(n.keyPath, n.valueJson);
  if (vg) return { ok: false, code: 400, reason: vg };
  const db = getDb();
  const seq = nextSeq(db, n.symbol, n.dataType, n.keyPath, asof, source);
  const status = n.threeState === 'missing' ? 'missing' : 'ok';
  db.prepare(`INSERT INTO feed_data
    (symbol,data_type,key_path,value_json,three_state,coverage_key,source,ingest_token,asof,ttl,version_seq,status,entry_time)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(n.symbol, n.dataType, n.keyPath, n.valueJson, n.threeState, n.coverageKey, source,
      tokenName || null, asof, n.ttl, seq, status, nowIso());
  // 标记只对供料方写入的 quote.* 叶子落（本机 local_deterministic 不打标记，避免噪音）；missing 行不标
  let stale = '';
  if (quoteLeaf && MARKER_SOURCES.has(source) && n.threeState !== 'missing') {
    if (asofSource === 'collected') writeMarker(db, source, n, 'quote.asof_source', '"collected"', asof);
    if (asofSource === 'quote' && asof.slice(0, 10) !== nowBj.slice(0, 10)) {
      stale = '1';
      writeMarker(db, source, n, 'quote.asof_stale', '"1"', asof);
    }
  }
  return { ok: true, version_seq: seq, status, asof, asof_source: asofSource, asof_stale: stale };
}

function ingestExternal(row, token, tokenName) {
  const a = authorize(token);
  if (a.code !== 200) return { ok: false, code: a.code, reason: a.reason };
  if (row.source && row.source !== a.source) return { ok: false, code: 400, reason: '自报 source 与 token 绑定不一致' };
  // 08：ingest_token 存「token 名」而非密钥本体（由 HTTP 网关传入，如 'external'）
  return insertRow(a.source, tokenName || 'external', row);
}
function ingestSync(row) {
  return insertRow('sync_from_station', null, Object.assign({}, row, { source: 'sync_from_station' }));
}
function ingestLocal(row) {
  return insertRow('local_deterministic', null, Object.assign({}, row, { source: 'local_deterministic' }));
}

// ---------- 读侧：只读仲裁视图 ----------
function readField(symbol, dataType, keyPath) {
  const db = getDb();
  const r = db.prepare(`SELECT value_json, three_state, effective_status, rep_source FROM feed_data_arbitrated
    WHERE symbol=? AND data_type=? AND key_path=? ORDER BY asof DESC LIMIT 1`)
    .get(symbol == null ? '' : String(symbol), dataType, keyPath);
  if (!r) return null;
  if (r.effective_status !== 'ok' && r.effective_status !== 'single_source') return null;
  let value = null;
  try { value = JSON.parse(r.value_json); } catch (e) { value = null; }
  return { value, status: r.effective_status, source: r.rep_source, three_state: r.three_state };
}

// ---------- 双源差异：超阈值写 diff_log + 源行 degraded ----------
function compareAndLog(keyPath, internal, external, thresholdPct, symbol) {
  const i = Number(internal), e = Number(external);
  if (!Number.isFinite(i) || !Number.isFinite(e)) return { degraded: false, reason: '非数值不可比' };
  const base = Math.abs(i) || 1;
  const diffPct = Math.abs(i - e) / base * 100;
  const isDeg = diffPct > thresholdPct;
  const log = {
    key: keyPath, internal_value: i, external_value: e,
    diff_pct: Number(diffPct.toFixed(4)), threshold_pct: thresholdPct,
    verdict: isDeg ? 'degraded' : 'ok', is_degraded: isDeg,
  };
  if (isDeg) {
    const db = getDb();
    db.prepare(`UPDATE feed_data SET status='degraded', diff_log_json=?
      WHERE symbol=? AND key_path=? AND source IN ('external_agent','sync_from_station')`)
      .run(JSON.stringify(log), symbol == null ? '' : String(symbol), keyPath);
  }
  return { degraded: isDeg, diff_pct: log.diff_pct, diff_log: log };
}

// ---------- 单源清单落库（由 11-盘点表 设计值播种，幂等）----------
const SINGLE_SOURCE = [
  ['macro_event', 'macro_event.name'], ['macro_event', 'macro_event.date'],
  ['macro_event', 'macro_event.actual'], ['macro_event', 'macro_event.forecast'],
  ['macro_event', 'macro_event.previous'],
  // [第48条 2026-12-10] macro 事件身份进 key_path 后，slug 变体键（macro_event.<slug>.*）也要算单源，
  // 否则 source_cnt=1 且不在清单 → effective_status 误判 degraded → readRows 过滤掉新事件。
  // 本表按 GLOB 匹配（db.js:161 `x.key_path GLOB s.key_path_prefix`），故用 `macro_event.*` 覆盖整族；
  // 注意：这里**不能**照抄 keyRe 的 <slug> 占位符（GLOB 语法不认）。
  ['macro_event', 'macro_event.*'],
  ['fund_holding', 'fund_holding.fund_name'], ['fund_holding', 'fund_holding.shares'],
  ['fund_holding', 'fund_holding.weight'], ['fund_holding', 'fund_holding.report_period'],
  ['company_profile', 'company_profile.main_business'], ['company_profile', 'company_profile.business_mix'],
  ['company_profile', 'company_profile.shareholders'], ['company_profile', 'company_profile.intro'],
  ['company_profile', 'company_profile.products'],
  ['sector_hot', 'sector_hot.BK[0-9]*.B.posts_raw'], ['sector_hot', 'sector_hot.BK[0-9]*.C.guba_raw'],
  ['sector_hot', 'sector_hot.BK[0-9]*.D.topics_raw'], ['sector_hot', 'sector_hot.BK[0-9]*.E.seen'],
  // 第十七次裁定 1-a（3:0 全票）：news 为文章级天然单源，六键按叶子键补登记（18 行 → 24 行）
  ['news', 'news.title'], ['news', 'news.text'], ['news', 'news.source'],
  ['news', 'news.published_at'], ['news', 'news.url'], ['news', 'news.sector_tags'],
];
function seedSingleSource() {
  const db = getDb();
  const st = db.prepare('INSERT OR IGNORE INTO feed_single_source (data_type,key_path_prefix,reason) VALUES (?,?,?)');
  for (const [dt, kp] of SINGLE_SOURCE) st.run(dt, kp, '外部 AI 唯一来源（11-盘点表 设计值）');
  return SINGLE_SOURCE.length;
}

// ---------- 供同步器读取旧表（避免 sync 直接 import db，P2-5）----------
function readLegacySnapshot(limit) {
  const db = getDb();
  const rows = db.prepare(`SELECT symbol, key, value, as_of, source, fetched_at FROM data_points
    ORDER BY fetched_at DESC LIMIT ?`).all(limit || 200);
  return rows;
}

// ---------- 第 135 条 试卷化：exam 文件 feed 通道（新增；不改既有入口、不写 DB feed_data）----------
// 落盘：data/feed/exam/<module>/<examId>.json（带 examId / collectDate / validUntil / ttl）。只接受 examIngest 机器通过（level=pass）且 examId 一致的 normalized 结果。
const EXAM_FEED_DIR = require('./examUtil').PATHS.feedDir; // 生产=data/feed/exam；测试可用 SA_EXAM_FEED_DIR 重定向
function examFeedPath(module, examId) {
  const RP = require('./examRulePack');
  const fm = RP.resolveFeedModule(String(module));
  if (!/^M\d{3}$/.test(String(fm))) throw new Error('exam feed: bad module ' + module);
  if (!/^[A-Za-z0-9._-]{8,120}$/.test(String(examId)) || String(examId).includes('..')) throw new Error('exam feed: bad examId ' + examId);
  const p = path.join(EXAM_FEED_DIR, fm, examId + '.json');
  const abs = path.resolve(p); const root = path.resolve(EXAM_FEED_DIR) + path.sep;
  if (!abs.startsWith(root)) throw new Error('exam feed: path escapes ' + p);
  return abs;
}
function feedIdFor(examId, platform, opts = {}) {
  const EP = require('./examPlatforms');
  const id = String(examId || '');
  if (!/^[A-Za-z0-9._-]{8,120}$/.test(id) || id.includes('..')) throw Object.assign(new Error('BAD_EXAM_ID'), { code: 'BAD_EXAM_ID' });
  const p = String(platform == null ? '' : platform).trim().toLowerCase();
  const suffix = EP.suffixFor(p, opts);
  if (suffix == null) throw Object.assign(new Error('BAD_TAKER_PLATFORM'), { code: 'BAD_TAKER_PLATFORM' });
  return id + suffix;
}
function _feedContentKey(doc) {
  // 同内容 no-op / 不同内容 FEED_CONFLICT 的比较口径：忽略 ingestedAt 与落盘路径。
  return JSON.stringify({
    channel: doc.channel || 'exam', examId: doc.examId, feedId: doc.feedId, module: doc.module,
    targetSlug: doc.targetSlug || null, paperId: doc.paperId || null, paperSha256: doc.paperSha256 || null,
    collectDate: doc.collectDate, validUntil: doc.validUntil, ttlKind: doc.ttlKind || null,
    takerPlatform: doc.takerPlatform || 'deepseek', fields: doc.fields, sources: doc.sources || [],
    review: doc.review || null, ingestLevel: doc.ingestLevel,
  });
}
function ingestExamFeed(payload) {
  const E = require('./examIngest');
  const EP = require('./examPlatforms');
  if (!payload || !payload.ingest || payload.ingest.ok !== true || payload.ingest.level !== 'pass') throw new Error('exam feed: 只接受 examIngest level=pass 的结果');
  if (!payload.paper || payload.paper.examId !== payload.examId || payload.ingest.examId !== payload.examId) throw new Error('exam feed: examId 不一致（答案 / feed / 卷子）');
  const vu = payload.validUntil || (payload.ingest.ttl && payload.ingest.ttl.validUntil);
  if (!vu || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(vu)) throw new Error('exam feed: validUntil 须为 YYYY-MM-DD HH:mm:ss（北京时间）');
  if (!payload.collectDate) throw new Error('exam feed: 缺 collectDate');
  const takerPlatform = String(payload.takerPlatform || 'deepseek').toLowerCase();
  if (!EP.isKnownTaker(takerPlatform)) throw Object.assign(new Error('BAD_TAKER_PLATFORM'), { code: 'BAD_TAKER_PLATFORM' });
  const feedId = payload.feedId || feedIdFor(payload.examId, takerPlatform);
  const file = examFeedPath(payload.paper.module, feedId);
  const feedModule = require('./examRulePack').resolveFeedModule(payload.paper.module);
  const doc = {
    channel: payload.channel || 'exam', examId: payload.examId, feedId, module: feedModule, targetSlug: payload.paper.targetSlug,
    paperId: payload.paper.paperId, paperSha256: payload.paper.paperSha256, collectDate: payload.collectDate,
    validUntil: vu, tz: '+08:00', ttlKind: payload.ingest.ttl ? payload.ingest.ttl.kind : null,
    takerPlatform,
    fields: payload.ingest.normalized, sources: payload.ingest.sources || [],
    review: payload.review || null, ingestedAt: new Date().toISOString(), ingestLevel: 'pass',
    notice: '结构与来源为机器校验，内容正确性由阅卷老师复核',
  };
  // 第 157 条 C1：同 foodId 落盘幂等；同内容 no-op，不同内容 FEED_CONFLICT（不覆盖既有 feed）
  if (fs.existsSync(file)) {
    let old = null;
    try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { old = null; }
    if (old && _feedContentKey(old) === _feedContentKey(doc)) {
      return { file, feedId, examId: payload.examId, takerPlatform, validUntil: vu, noop: true };
    }
    throw Object.assign(new Error('FEED_CONFLICT: feedId=' + feedId + ' 已存在且内容不同，拒绝覆盖'), { code: 'FEED_CONFLICT', feedId, file });
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n'); fs.renameSync(tmp, file);
  return { file, feedId, examId: payload.examId, takerPlatform, validUntil: vu, noop: false };
}
const E2 = require('./examIngest');
function readExamFeed(module, examId, now) {
  const f = examFeedPath(module, examId);
  if (!fs.existsSync(f)) return null;
  const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
  return E2.isExpired(doc.validUntil, now || new Date()) ? Object.assign({}, doc, { expired: true }) : doc;
}
function listExamFeeds(module) {
  const RP = require('./examRulePack'); const fm = RP.resolveFeedModule(String(module || ''));
  const dir = path.join(EXAM_FEED_DIR, String(fm || ''));
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
}
/**
 * 第 137 条 P0.5（H1）：按 module + targetSlug + collectDate 查已通过（level=pass）的 exam feed。
 * 同股同日多份时取 ingestedAt 最新的一份（字符串 ISO 比较；相同则取 examId 字典序大者，保证确定性）。
 * 返回 feed 文档（含 expired 标记）或 null；只读、不写盘、不调模型。
 */
function findExamFeed(module, targetSlug, collectDate, now) {
  const RP = require('./examRulePack'); const fm = RP.resolveFeedModule(module);
  if (!/^M\d{3}$/.test(String(fm))) return null;
  const target = String(targetSlug || ''); const date = String(collectDate || '');
  if (!target || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const dir = path.join(EXAM_FEED_DIR, fm);
  if (!fs.existsSync(dir)) return null;
  let best = null;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    let doc;
    try { doc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { continue; }
    if (!doc || doc.module !== fm || String(doc.targetSlug) !== target || String(doc.collectDate) !== date) continue;
    if (doc.ingestLevel !== 'pass') continue;
    if (!best || String(doc.ingestedAt || '') > String(best.ingestedAt || '') || (String(doc.ingestedAt || '') === String(best.ingestedAt || '') && String(doc.examId) > String(best.examId))) best = doc;
  }
  if (!best) return null;
  return E2.isExpired(best.validUntil, now || new Date()) ? Object.assign({}, best, { expired: true }) : Object.assign({}, best, { expired: false });
}
/**
 * 第 138 条 S1.4：展示选卷（只读）。与 findExamFeed 既有语义完全隔离：
 *   - 先按有效期分「有效 / 仅过期」；
 *   - 有效卷中双阅通过优先 deepseek，其次 qwen；同类取 ingestedAt 最新；
 *   - 有效卷均未双阅通过 → 取最新一份（供路由返回 display:false/fields:null，不展示正文）；
 *   - 仅过期 → 取最新一份标 expired:true（不筛 null，由路由按过期形状返回）；
 *   - 无卷 → null。
 */
function selectExamFeed(module, targetSlug, collectDate, now) {
  const RP = require('./examRulePack'); const fm = RP.resolveFeedModule(module);
  if (!/^M\d{3}$/.test(String(fm))) return null;
  const target = String(targetSlug || ''); const date = String(collectDate || '');
  if (!target || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const dir = path.join(EXAM_FEED_DIR, fm);
  if (!fs.existsSync(dir)) return null;
  const valid = []; const expired = [];
  const at = now || new Date();
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    let doc;
    try { doc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { continue; }
    if (!doc || doc.module !== fm || String(doc.targetSlug) !== target || String(doc.collectDate) !== date) continue;
    if (doc.ingestLevel !== 'pass') continue;
    if (E2.isExpired(doc.validUntil, at)) expired.push(doc); else valid.push(doc);
  }
  const newer = (a, b) => String(a.ingestedAt || '') > String(b.ingestedAt || '')
    || (String(a.ingestedAt || '') === String(b.ingestedAt || '') && String(a.examId || '') > String(b.examId || ''));
  const latest = (arr) => arr.reduce((best, x) => (!best || newer(x, best) ? x : best), null);
  if (valid.length) {
    const doubles = valid.filter((x) => doubleOk(x.review));
    if (doubles.length) {
      const rank = (x) => {
        const p = x.takerPlatform || (x.review && x.review.takerPlatform) || 'deepseek';
        return p === 'deepseek' ? 0 : (p === 'qwen' ? 1 : 2);
      };
      const minRank = Math.min(...doubles.map(rank));
      const chosen = latest(doubles.filter((x) => rank(x) === minRank));
      return Object.assign({}, chosen, { expired: false });
    }
    return Object.assign({}, latest(valid), { expired: false });
  }
  if (expired.length) return Object.assign({}, latest(expired), { expired: true });
  return null;
}
/** 只读：某模块+个股已有通过 feed 的交易日列表（升序）；仅用于前端提示可选日期，不跨日绑定 */
function listExamFeedDates(module, targetSlug) {
  const RP = require('./examRulePack'); const fm = RP.resolveFeedModule(module);
  if (!/^M\d{3}$/.test(String(fm))) return [];
  const dir = path.join(EXAM_FEED_DIR, fm);
  if (!fs.existsSync(dir)) return [];
  const dates = new Set();
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (doc && doc.module === fm && String(doc.targetSlug) === String(targetSlug) && doc.ingestLevel === 'pass' && doc.collectDate) dates.add(doc.collectDate);
    } catch (e) { /* 忽略坏文件 */ }
  }
  return [...dates].sort();
}

module.exports = {
  whitelist, blackHits, keyAllowed, valueGate, wordHits, classifyHits, FACT_WORDS, rejectJudgment, authorize,
  ingestExternal, ingestSync, ingestLocal, readField, compareAndLog,
  seedSingleSource, readLegacySnapshot, SINGLE_SOURCE,
  // 第 135 条 P0 新增（exam 文件 feed 通道）
  // 第 157 条 C1 新增（平台化 feedId 与幂等冲突）
  feedIdFor, ingestExamFeed, readExamFeed, listExamFeeds, examFeedPath, EXAM_FEED_DIR,
  // 第 137 条 P0.5 新增（多卷绑定只读查询）
  findExamFeed, listExamFeedDates,
  // 第 138 条 P1 新增（展示选卷，不改 findExamFeed 既有语义）
  selectExamFeed,
};
