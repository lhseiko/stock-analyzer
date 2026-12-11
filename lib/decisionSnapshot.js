// lib/decisionSnapshot.js — 第 47 条 S2：决策页快照持久化（秒开 + 三档节流 + 单飞）
// ==================================================================================
// 干什么：把决策页「6 个源接口的原始返回」落成 data/decision_snapshots/<symbol>.json 单文件，
//         下次打开决策页时先读快照秒开；只有「用户点重新生成」或「指纹失效」才重算。
//
// 三条设计铁律（07 §二 2.1 / 13 卡 H1-H4）：
//   H1 存 6 源原始 res 数组，**不存** buildHtml 组装结果——组装在前端（newStockDecision.js:buildHtml），
//      存组装结果等于把渲染层复制一份到后端，两处维护必分叉。
//   H2 门控三件套：sessionSlot（盘前/盘中/收盘后）+ appVersion + decisionSchemaVersion。
//      任一项不符即视为陈旧：封堵「盘中变了但快照还是早上那份」「代码升级了旧快照静默返回」
//      「节流把更新封存到次日」三处漏失效。
//   H4 指纹只读本地元信息：一次 GET 的判陈旧只做「版本串比较 + 时刻比较 + 文件读」，<10ms，不重拉任何源。
//
// 指纹双轨（施工披露，见 dialogue/47-.../progress.md §3）：
//   - fingerprints[6] = res[i] 的 SHA-256 前 16 位 —— 07 §二 2.1 明文要求，用于「存的是哪一份」自证与交接比对；
//   - stale 判定不重算全量指纹，只用 H4 允许的本地元信息（slotStartAt / appVersion / schema 版本）。
//     两者结合：身份用哈希自证，新鲜度用时刻判，既满足 schema 又不违反 10ms 预算。
//
// 边界（不得越线）：
//   - 不写库、不建表（N9 介质=单文件）、不碰 feed_data / capital_flow_daily；
//   - 不在服务端重拉 6 源（组装在前端；服务端重拉会二次触发 long-term 的 AI 联网，白耗额度）；
//   - 只做「读 / 写 / 判陈旧 / 节流授权 / 单飞登记」五件事，其余交给路由与前端。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'data', 'decision_snapshots');
const DECISION_SCHEMA_VERSION = 'v1';
// 6 源固定顺序（与前端 APIS 数组一一对应，顺序变更=快照整体失效，故升 decisionSchemaVersion）
const SOURCE_KEYS = ['deep-analysis', 'sameday-judgment', 'analysis', 'price-action', 'industry-analysis', 'long-term-judgment'];
const SLOT_PRE = '盘前';
const SLOT_INTRADAY = '盘中';
const SLOT_CLOSED = '收盘后';
const B = (h, m) => h * 3600 + m * 60; // 北京时区当日秒数
const SLOT_OPEN_SEC = B(9, 30);
const SLOT_CLOSE_SEC = B(15, 40);

/** 归一化股票代码：只留数字与交易所字母，去 sh/sz 前缀与 .SS/.SZ 后缀 */
function normSymbol(symbol) {
  return String(symbol == null ? '' : symbol)
    .trim()
    .replace(/\.(SS|SZ|BJ|HK)$/i, '')
    .replace(/^(SH|SZ|BJ|HK)/i, '')
    .toUpperCase();
}

function fileOf(symbol) {
  const sym = normSymbol(symbol).replace(/[^0-9A-Za-z_-]/g, '');
  if (!sym) throw new Error('symbol 为空或非法');
  return path.join(DIR, sym + '.json');
}

function ensureDir() {
  if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
}

/**
 * 当前时刻落在哪一档（H2 第一件门控）。
 * 北京时区固定 UTC+8（无夏令时），用算术取，不读宿主机时区。
 * @returns {{slot:string, slotStartAt:number, dayStartAt:number, secsOfDay:number}}
 */
function sessionSlot(now) {
  const t = (now instanceof Date) ? now.getTime() : new Date(now == null ? Date.now() : now).getTime();
  const dayStartAt = Math.floor((t + 8 * 3600 * 1000) / 86400000) * 86400000 - 8 * 3600 * 1000;
  const secsOfDay = Math.floor((t - dayStartAt) / 1000);
  if (secsOfDay < SLOT_OPEN_SEC) return { slot: SLOT_PRE, slotStartAt: dayStartAt, dayStartAt, secsOfDay };
  if (secsOfDay < SLOT_CLOSE_SEC) return { slot: SLOT_INTRADAY, slotStartAt: dayStartAt + SLOT_OPEN_SEC * 1000, dayStartAt, secsOfDay };
  return { slot: SLOT_CLOSED, slotStartAt: dayStartAt + SLOT_CLOSE_SEC * 1000, dayStartAt, secsOfDay };
}

/** 单源指纹：完整 JSON 字符串的 SHA-256 前 16 位（07 §二 2.1）；空源记 null，不伪造成「有数据」 */
function fingerprintOf(value) {
  if (value == null) return null;
  try {
    return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
  } catch (e) {
    return null;
  }
}

function fingerprintsOf(res) {
  const arr = Array.isArray(res) ? res : [];
  const out = [];
  for (let i = 0; i < SOURCE_KEYS.length; i += 1) out.push(fingerprintOf(arr[i]));
  return out;
}

/** 读快照文件（不存在返回 null；解析失败当无快照，不抛——一个坏文件不该让决策页 500） */
function readFile(symbol) {
  const p = fileOf(symbol);
  if (!fs.existsSync(p)) return null;
  try {
    const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!obj || typeof obj !== 'object') return null;
    return obj;
  } catch (e) {
    return null;
  }
}

/**
 * 写快照（原子：先写 .tmp 再 rename，避免半截 JSON 被读到）。
 * @param {string} symbol
 * @param {{res:Array, prosperity?:object, appVersion?:string, now?:number|Date}} payload
 */
function save(symbol, payload) {
  const p = payload || {};
  const res = Array.isArray(p.res) ? p.res : [];
  if (res.length !== SOURCE_KEYS.length) {
    throw new Error(`res 必须是 ${SOURCE_KEYS.length} 个源的原始数组（收到 ${res.length} 个）`);
  }
  const nowMs = p.now == null ? Date.now() : new Date(p.now).getTime();
  const cur = sessionSlot(nowMs);
  // [第52条 S6-b] resNullAt：记录「本次落盘时哪些源是 null」，**只作记录，永不作补拉判据**
  // （用户 12:45 拍板：null 源每会话首读补拉一次、nullAt 仅记录；不得据此永久放弃补拉）
  const resNullAt = {};
  for (let i = 0; i < SOURCE_KEYS.length; i += 1) {
    if (res[i] == null) resNullAt[i] = nowMs;
  }
  const snap = {
    symbol: normSymbol(symbol),
    at: nowMs,
    appVersion: p.appVersion == null ? null : String(p.appVersion),
    decisionSchemaVersion: DECISION_SCHEMA_VERSION,
    sessionSlot: cur.slot,
    slotStartAt: cur.slotStartAt,
    sourceKeys: SOURCE_KEYS.slice(),
    res,
    fingerprints: fingerprintsOf(res),
    // 五标准② 的行业景气度单独存（它不在 6 源 res 里，见 progress.md §3 施工披露）
    prosperity: p.prosperity == null ? null : p.prosperity,
    // [第52条 S6-b] null 源时刻记录（仅记录；判据仍是「每会话首读补拉一次」，不看这个字段）
    resNullAt,
    stale: false,
  };
  ensureDir();
  const target = fileOf(symbol);
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(snap), 'utf8');
  fs.renameSync(tmp, target);
  return snap;
}

/**
 * 判陈旧（H2 三件门控 + H4 预算内），只读本地元信息，不拉任何源。
 * @returns {{snapshot:object|null, stale:boolean, fresh:boolean, reasons:string[], current:object}}
 */
function read(symbol, opts) {
  const o = opts || {};
  const nowMs = o.now == null ? Date.now() : new Date(o.now).getTime();
  const cur = sessionSlot(nowMs);
  const snap = readFile(symbol);
  if (!snap) return { snapshot: null, stale: true, fresh: false, reasons: ['no-snapshot'], current: cur };

  const reasons = [];
  if (snap.decisionSchemaVersion !== DECISION_SCHEMA_VERSION) reasons.push('schema-version');
  if (o.appVersion != null && snap.appVersion !== String(o.appVersion)) reasons.push('app-version');
  if (snap.sessionSlot !== cur.slot) reasons.push('slot');
  // 跨档/跨日：快照生成时刻早于当前档起点 → 必然来自上一档或前一日
  if (Number(snap.at) < cur.slotStartAt) reasons.push('expired');
  const stale = reasons.length > 0;
  return { snapshot: snap, stale, fresh: !stale, reasons, current: cur };
}

// ---- 三档节流：同 symbol 同档自动重算上限 1 次（H3）----
const autoGrants = new Map(); // key = symbol|slot → 次数

function grantAuto(symbol, now) {
  const key = normSymbol(symbol) + '|' + sessionSlot(now).slot;
  const used = autoGrants.get(key) || 0;
  if (used >= 1) return false;
  autoGrants.set(key, used + 1);
  return true;
}

function autoUsed(symbol, now) {
  return autoGrants.get(normSymbol(symbol) + '|' + sessionSlot(now).slot) || 0;
}

// ---- 单飞：同 symbol 只允许一把在飞（H4 的「连点只触发一把锁」）----
const inflight = new Map(); // symbol → { startedAt, kind }

// ---- 手动重算去重：同 symbol 3 秒内只受理一次（「重新生成」按钮幂等，13 卡 P3）----
const manualGrants = new Map(); // symbol → 上次受理时刻
const MANUAL_WINDOW_MS = 3000;

function grantManual(symbol, now, windowMs) {
  const key = normSymbol(symbol);
  const t = now == null ? Date.now() : new Date(now).getTime();
  const w = windowMs == null ? MANUAL_WINDOW_MS : windowMs;
  const last = manualGrants.get(key) || 0;
  if (last && (t - last) < w) return false;
  manualGrants.set(key, t);
  return true;
}

function beginFlight(symbol, kind) {
  const key = normSymbol(symbol);
  if (inflight.has(key)) return false;
  inflight.set(key, { startedAt: Date.now(), kind: kind || 'recompute' });
  return true;
}

function endFlight(symbol) { inflight.delete(normSymbol(symbol)); }
function flightState(symbol) {
  const f = inflight.get(normSymbol(symbol));
  return f ? { running: true, kind: f.kind, startedAt: f.startedAt } : { running: false };
}

/** 仅供测试/排障：清空内存态（节流、单飞、手动去重），不动磁盘快照 */
function _resetRuntime() { autoGrants.clear(); inflight.clear(); manualGrants.clear(); }

/**
 * [第52条 S6-b / M4] 单源局部回写：只改 res[index]，其余源与元信息原样保留。
 * 为什么必须局部：第 6 源（长期判断）慢于首屏，整份 save() 会把用户已经看到的
 * 其他 5 源覆盖成前端当前 partial（可能更旧/更空），也会重算全部指纹。
 * 铁律：res 长度仍必须是 6；index 越界/值非法 → 抛错由路由转 4xx，不静默写坏文件。
 * @param {string} symbol
 * @param {number} index 0..5
 * @param {*} value 该源原始返回（允许 null，用于如实回写失败态）
 * @returns {object|null} 回写后的快照；无快照文件时返回 null（不凭空造快照）
 */
function patchSource(symbol, index, value) {
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= SOURCE_KEYS.length) {
    throw new Error(`index 必须是 0..${SOURCE_KEYS.length - 1} 的整数（收到 ${index}）`);
  }
  const snap = readFile(symbol);
  if (!snap) return null;
  const res = Array.isArray(snap.res) ? snap.res.slice() : [];
  if (res.length !== SOURCE_KEYS.length) {
    throw new Error(`快照 res 长度不是 ${SOURCE_KEYS.length}（收到 ${res.length}），拒绝局部回写`);
  }
  res[idx] = value == null ? null : value;
  snap.res = res;
  snap.fingerprints = fingerprintsOf(res);
  snap.sourceKeys = SOURCE_KEYS.slice();
  if (value == null) {
    snap.resNullAt = Object.assign({}, snap.resNullAt || {}, { [idx]: Date.now() });
  } else if (snap.resNullAt && snap.resNullAt[idx] != null) {
    const next = Object.assign({}, snap.resNullAt);
    delete next[idx];                 // 补上了就从 null 记录里摘掉（历史不再有意义）
    snap.resNullAt = next;
  }
  snap.patchedAt = Date.now();
  snap.stale = false;
  ensureDir();
  const target = fileOf(symbol);
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(snap), 'utf8');
  fs.renameSync(tmp, target);
  return snap;
}

module.exports = {
  DECISION_SCHEMA_VERSION,
  SOURCE_KEYS,
  DIR,
  SLOT_PRE,
  SLOT_INTRADAY,
  SLOT_CLOSED,
  normSymbol,
  sessionSlot,
  fingerprintOf,
  fingerprintsOf,
  fileOf,
  save,
  patchSource,
  read,
  grantAuto,
  autoUsed,
  grantManual,
  MANUAL_WINDOW_MS,
  beginFlight,
  endFlight,
  flightState,
  _resetRuntime,
};
