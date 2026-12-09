// lib/externalClaims.js — 外部 AI 观点表（第 35 条步 1 · R1 拍板并入；原 08 写「由第 33 条建」，已按 20 号卡第五节作废）
//
// 设计边界（防绕过 08 §6 / 07 L153 D6）：
//   1. 本表只存「观点」自由文本 + 证据引用，**不设 rating / direction / grade / target_price 列**——
//      评级/方向/档位一律由代码枚举生成，外部观点无法通过本表写进事实库。
//   2. 六元组唯一：UNIQUE(symbol, claim_date, agent_name, model_name, prompt_version, version_seq)
//      同一五元组再次写入 → version_seq 自动 +1，旧版本保留（不覆盖、不 delete）。
//   3. 写入必须带 X-Feed-Token（与原料入口同一 token，source 绑死 external_agent）。
const { getDb } = require('./db');
const feedIngest = require('./feedIngest');

const MAX_TEXT = 2000;
const MAX_EVIDENCE = 4000;

function nowIso() { return new Date().toISOString(); }

// ---------- 内容闸：与原料入口同一标准（08 §6，C2 补齐）----------
// 观点正文允许陈述事实与推理（「两融连增三日」「估值处近一年中位」），
// 但不许把判断结论写进文本：方向/评级词（value_blacklist 已含）、带数值的价格结论、操作建议一律 400。
// URL 先剥离，避免 https://x.com/buy 这类路径被 ASCII 词边界误判。
const stripUrls = (s) => String(s).replace(/https?:\/\/[^\s"'<>]+/gi, ' ');
const PRICE_NEAR = /(合理价|止损价?|止盈价?|建仓价|买入价|卖出价|fair value|target price)[^0-9]{0,12}\d/i;
const ADVICE_ACTION = /(建议|宜|可|应当|择机|不妨)[^。；;\n]{0,8}(买入|卖出|加仓|减仓|清仓|离场|上车|抄底|逃顶)/;
function textGate(text) {
  const s = stripUrls(text);
  // E-3＝丙（2026-12-09 三票 2:1）：事实词放行、命令词仍拦，命中事实词打台账告警
  const c = feedIngest.classifyHits(s);
  if (c.command.length) return '含方向/评级词（' + c.command.slice(0, 5).join(',') + '），判断须由代码枚举生成';
  if (c.fact.length) {
    if (c.commandSentence) return '含操作建议表述（事实词＋命令动词），属判断产物';
    console.warn(`[externalClaims][fact-allow] 事实词放行 ${c.fact.slice(0, 5).join(',')}`);
  }
  if (PRICE_NEAR.test(s)) return '含带数值的价格结论（合理价/止损止盈/买卖价），属判断产物';
  if (ADVICE_ACTION.test(s)) return '含操作建议表述，属判断产物';
  return '';
}

function nextSeq(db, k) {
  const r = db.prepare(`SELECT MAX(version_seq) AS m FROM external_claims
    WHERE symbol=? AND claim_date=? AND agent_name=? AND model_name=? AND prompt_version=?`)
    .get(k.symbol, k.claim_date, k.agent_name, k.model_name, k.prompt_version);
  return (r && r.m ? r.m : 0) + 1;
}

function normalize(row) {
  const out = {
    symbol: row.symbol == null ? '' : String(row.symbol).trim(),
    claim_date: String(row.claim_date || '').trim(),
    agent_name: String(row.agent_name || '').trim(),
    model_name: String(row.model_name || '').trim(),
    prompt_version: String(row.prompt_version || '').trim(),
    claim_type: String(row.claim_type || 'opinion').trim(),
    claim_text: String(row.claim_text == null ? '' : row.claim_text).trim(),
    evidence_json: row.evidence == null ? null : JSON.stringify(row.evidence),
    asof: row.asof ? String(row.asof) : nowIso(),
  };
  return out;
}

function validate(n) {
  if (!n.claim_date) return 'claim_date 必填（交易/观察日，YYYY-MM-DD）';
  if (!n.agent_name) return 'agent_name 必填（哪个外部 AI）';
  if (!n.model_name) return 'model_name 必填（哪个模型）';
  if (!n.prompt_version) return 'prompt_version 必填（提示词版本号）';
  if (!n.claim_text) return 'claim_text 必填（观点正文，不许空）';
  if (n.claim_text.length > MAX_TEXT) return `claim_text 超长（>${MAX_TEXT} 字）`;
  if (n.evidence_json && n.evidence_json.length > MAX_EVIDENCE) return `evidence 超长（>${MAX_EVIDENCE} 字节）`;
  if (!/^\d{4}-\d{2}-\d{2}/.test(n.claim_date)) return 'claim_date 须为 YYYY-MM-DD';
  // 观点表禁收「评级/方向/等级/目标价」这类结论字段的键名（防把判断伪装成观点塞进来）
  const banned = /rating|direction|grade|target[_ ]?price|fair[_ ]?value|verdict/i;
  const evKeys = n.evidence_json ? n.evidence_json : '';
  if (banned.test(evKeys)) return '证据里出现评级/方向/目标价类键名，属判断，不得写入观点表';
  // C2：正文/证据的内容闸（与原料入口同一 value_blacklist + 目标价闸）
  const tg = textGate(n.claim_text);
  if (tg) return 'claim_text：' + tg;
  if (n.evidence_json) {
    const eg = textGate(n.evidence_json);
    if (eg) return 'evidence：' + eg;
  }
  return null;
}

function writeClaim(row, token) {
  const a = feedIngest.authorize(token);
  if (a.code !== 200) return { ok: false, code: a.code, reason: a.reason };
  if (a.source !== 'external_agent') return { ok: false, code: 401, reason: '观点写入只接受 external_agent token' };
  const n = normalize(row);
  const bad = validate(n);
  if (bad) return { ok: false, code: 400, reason: bad };
  const db = getDb();
  const seq = nextSeq(db, n);
  db.prepare(`INSERT INTO external_claims
    (symbol, claim_date, agent_name, model_name, prompt_version, version_seq,
     claim_type, claim_text, evidence_json, asof, entry_time)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(n.symbol, n.claim_date, n.agent_name, n.model_name, n.prompt_version, seq,
      n.claim_type, n.claim_text, n.evidence_json, n.asof, nowIso());
  return { ok: true, version_seq: seq, code: 200 };
}

function listClaims(symbol, opts) {
  const db = getDb();
  const limit = (opts && opts.limit) || 50;
  return db.prepare(`SELECT symbol, claim_date, agent_name, model_name, prompt_version,
      version_seq, claim_type, claim_text, evidence_json, asof, entry_time
    FROM external_claims WHERE symbol = ? ORDER BY claim_date DESC, id DESC LIMIT ?`).all(String(symbol == null ? '' : symbol), limit);
}

// 最近版本（同五元组取 max(version_seq)）
function latestClaims(symbol, limit) {
  const db = getDb();
  return db.prepare(`SELECT c.* FROM external_claims c
    JOIN (SELECT symbol, claim_date, agent_name, model_name, prompt_version, MAX(version_seq) AS mv
          FROM external_claims GROUP BY symbol, claim_date, agent_name, model_name, prompt_version) m
      ON m.symbol=c.symbol AND m.claim_date=c.claim_date AND m.agent_name=c.agent_name
     AND m.model_name=c.model_name AND m.prompt_version=c.prompt_version AND m.mv=c.version_seq
    WHERE c.symbol = ? ORDER BY c.claim_date DESC, c.id DESC LIMIT ?`)
    .all(String(symbol == null ? '' : symbol), limit || 20);
}

module.exports = { writeClaim, listClaims, latestClaims, validate, textGate, MAX_TEXT };
