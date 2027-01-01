/**
 * lib/examV17.js — 第 155 条 v17 全量试卷化核心（纯本地、零网络、零模型调用）
 *
 * 覆盖 02 提案 v17 / 07 最终方案 v12 / 13 任务卡 v1.5 的运行时契约：
 *  - S1 状态机（无本地代答状态）
 *  - S2 试卷仓库 paper + attempts[] + activeAttemptId、共享答卷键、投影校验
 *  - S3 字段白名单 / 本地定量字段隔离 / 仅格式修复
 *  - S4 车道、路由、容量 E2E、09:00/09:20 运营日
 *  - S5 单主审租约 CAS、会审票型/唯一顺序/配额
 *  - G4 远程信任锚与 manifest 校验
 *
 * 本模块不发起任何外部请求，不调用 LLM；所有函数均可由本地测试直接调用。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const U = require('./examUtil');
const E161 = require('./examEmergency');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_DIR = path.join(ROOT, 'config');

const WATCHLIST_7 = Object.freeze(['601318', '600909', '000783', '600460', '688289', '603288', '603014']);
const OBSERVATION_POOL = Object.freeze(['002212', '000555', '000837']);
const REMOVED_SYMBOLS = Object.freeze(['000902']);

const TASK_STATES = Object.freeze(['待出卷', '已出卷', '作答中', '校验中', '已回填', '已拒收', '未交卷', '待续跑']);
const LEGAL_TRANSITIONS = Object.freeze({
  '待出卷': ['已出卷', '未交卷'],
  '已出卷': ['作答中', '校验中', '未交卷', '待续跑'],
  '作答中': ['校验中', '未交卷', '待续跑'],
  '校验中': ['已回填', '已拒收', '未交卷', '待续跑'],
  '待续跑': ['作答中', '校验中', '已回填', '已拒收', '未交卷'],
  '已回填': [],
  '已拒收': [],
  '未交卷': [],
});

const ERROR_CODES = Object.freeze({
  LANE_PLATFORM_DUPLICATE: 'LANE_PLATFORM_DUPLICATE',
  TAKER_IDENTITY_DUPLICATE: 'TAKER_IDENTITY_DUPLICATE',
  TAKER_NOT_REGISTERED: 'TAKER_NOT_REGISTERED',
  ROUTE_UNRESOLVED: 'ROUTE_UNRESOLVED',
  ROUTE_CONFLICT: 'ROUTE_CONFLICT',
  ROUTE_TARGET_INVALID: 'ROUTE_TARGET_INVALID',
  POOL_STOCK_FORBIDDEN: 'POOL_STOCK_FORBIDDEN',
  FEED_ROUTE_INVALID: 'FEED_ROUTE_INVALID',
  DUP_DATA_FETCH: 'DUP_DATA_FETCH',
  DUP_ANSWER_FETCH: 'DUP_ANSWER_FETCH',
  PROJECTION_INVALID: 'PROJECTION_INVALID',
  ANSWER_KEY_CONTRACT_MISMATCH: 'ANSWER_KEY_CONTRACT_MISMATCH',
  UNKNOWN_QUESTION_FAMILY: 'UNKNOWN_QUESTION_FAMILY',
  MODULE_BOUND_QUESTION_FAMILY: 'MODULE_BOUND_QUESTION_FAMILY',
  FIELD_NOT_ALLOWED: 'FIELD_NOT_ALLOWED',
  FORMAT_REPAIR_CONTENT_VIOLATION: 'FORMAT_REPAIR_CONTENT_VIOLATION',
  CONTENT_MISSING: 'CONTENT_MISSING',
  SINGLE_PRIMARY_MULTIPLE_GRADERS: 'SINGLE_PRIMARY_MULTIPLE_GRADERS',
  G4_TRUST_ANCHOR_INVALID: 'G4_TRUST_ANCHOR_INVALID',
  G4_MANIFEST_MISMATCH: 'G4_MANIFEST_MISMATCH',
  CAPACITY_EXCEEDED: 'CAPACITY_EXCEEDED',
  CARRYOVER_EXPIRED: 'CARRYOVER_EXPIRED',
  OPERATING_DAY_CUTOFF: 'OPERATING_DAY_CUTOFF',
  PANEL_EXTRA_VOTE_LIMIT: 'PANEL_EXTRA_VOTE_LIMIT',
  PANEL_INSUFFICIENT_QUOTA: 'PANEL_INSUFFICIENT_QUOTA',
  PAID_OVERFLOW_TEACHER_FORBIDDEN: 'PAID_OVERFLOW_TEACHER_FORBIDDEN',
  PAID_OVERFLOW_EXHAUSTED: 'PAID_OVERFLOW_EXHAUSTED',
});

function examErr(code, detail) {
  const e = new Error(code + (detail ? ': ' + detail : ''));
  e.code = code;
  return e;
}

function readJsonSafe(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

// ============================================================================
// 1. 规范化 / JCS / 哈希
// ============================================================================
function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** RFC 8785 JCS：固定键排序（UTF-16 code units）、无多余空白、拒绝 NaN/Infinity */
function canonicalize(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('JCS: non-finite number');
    if (Object.is(value, -0)) return '0';
    return JSON.stringify(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  if (t === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
  }
  throw new TypeError('JCS: unsupported type ' + t);
}

function normalizeText(s) {
  return String(s == null ? '' : s).normalize('NFC').trim().replace(/\s+/g, ' ');
}

function hashText(s) { return sha256Hex(normalizeText(s)); }

// ============================================================================
// 2. 配置读取 / 车道 / 路由 / 容量
// ============================================================================
function loadExamLimits(root) {
  return readJsonSafe(path.join(root || ROOT, 'config', 'exam-limits.json'), null);
}
function loadSchedule(root) {
  return readJsonSafe(path.join(root || ROOT, 'exam', 'schedule.json'), null);
}
function loadAnswerContracts(root) {
  return readJsonSafe(path.join(root || ROOT, 'exam', 'answer-contracts.json'), null);
}

function validateWatchlist(symbols) {
  const arr = Array.isArray(symbols) ? symbols.slice() : [];
  const badRemoved = arr.filter((s) => REMOVED_SYMBOLS.includes(s));
  const badPool = arr.filter((s) => OBSERVATION_POOL.includes(s));
  const uniq = new Set(arr);
  const ok = arr.length === 7 && uniq.size === 7 && badRemoved.length === 0 && badPool.length === 0 && WATCHLIST_7.every((s) => uniq.has(s));
  return {
    ok,
    code: ok ? null : (badRemoved.length || badPool.length ? 'POOL_STOCK_FORBIDDEN' : 'WATCHLIST_SCOPE_INVALID'),
    symbols: arr, badRemoved, badPool,
  };
}

function accountFingerprintHash(platformKey, loginAccountHash, profileDirHash) {
  return sha256Hex(String(platformKey) + '|' + String(loginAccountHash) + '|' + String(profileDirHash));
}

const PLATFORM_KEY_RE = /^[a-z][a-z0-9_-]{1,31}$/;

/**
 * 校验平台车道：K∈[3,7]、每条 1–3 只、7 只全覆盖不重叠、platformKey 唯一、
 * 同平台/同账号多窗口拒收；chatgpt-D 必选且含 603014。
 */
function validateLanes(cfg) {
  const c = cfg || {};
  const lanes = (Array.isArray(c.lanes) ? c.lanes : []).filter((l) => l && l.enabled !== false);
  const errors = [];
  const K = lanes.length;
  if (K < 3 || K > 7) errors.push({ code: 'K_OUT_OF_RANGE', detail: K });
  const seenPlatforms = new Set();
  const seenSymbols = new Map();
  const seenIdentities = new Set();
  for (const lane of lanes) {
    if (!PLATFORM_KEY_RE.test(String(lane.platformKey || ''))) errors.push({ code: 'PLATFORM_KEY_INVALID', laneId: lane.laneId });
    if (seenPlatforms.has(lane.platformKey)) errors.push({ code: ERROR_CODES.LANE_PLATFORM_DUPLICATE, laneId: lane.laneId, platformKey: lane.platformKey });
    seenPlatforms.add(lane.platformKey);
    const syms = Array.isArray(lane.assignedSymbols) ? lane.assignedSymbols : [];
    if (syms.length < 1 || syms.length > 3) errors.push({ code: 'LANE_SYMBOL_COUNT_INVALID', laneId: lane.laneId, count: syms.length });
    for (const s of syms) {
      if (REMOVED_SYMBOLS.includes(s) || OBSERVATION_POOL.includes(s) || !WATCHLIST_7.includes(s)) errors.push({ code: ERROR_CODES.POOL_STOCK_FORBIDDEN, laneId: lane.laneId, symbol: s });
      if (seenSymbols.has(s)) errors.push({ code: 'LANE_SYMBOL_OVERLAP', laneId: lane.laneId, symbol: s, other: seenSymbols.get(s) });
      seenSymbols.set(s, lane.laneId);
    }
    const windows = Array.isArray(lane.windows) ? lane.windows : null;
    if (windows) {
      for (const w of windows) {
        const fp = w.accountFingerprintHash || accountFingerprintHash(lane.platformKey, w.loginAccountHash || lane.laneId, w.profileDirHash || 'default');
        const key = String(w.windowId || lane.laneId);
        if (seenIdentities.has(key)) errors.push({ code: ERROR_CODES.TAKER_IDENTITY_DUPLICATE, laneId: lane.laneId, windowId: key });
        seenIdentities.add(key);
        if ((w.platformKey || lane.platformKey) !== lane.platformKey) errors.push({ code: ERROR_CODES.LANE_PLATFORM_DUPLICATE, laneId: lane.laneId });
        w.accountFingerprintHash = fp;
      }
    }
    if (lane.accountFingerprintHash) {
      if (seenIdentities.has(lane.accountFingerprintHash)) errors.push({ code: ERROR_CODES.TAKER_IDENTITY_DUPLICATE, laneId: lane.laneId });
      seenIdentities.add(lane.accountFingerprintHash);
    }
  }
  if (WATCHLIST_7.some((s) => !seenSymbols.has(s))) errors.push({ code: 'WATCHLIST_NOT_COVERED' });
  const d = lanes.find((l) => l.laneId === 'chatgpt-D');
  if (!d) errors.push({ code: 'CHATGPT_D_REQUIRED' });
  else if (!(d.assignedSymbols || []).includes('603014')) errors.push({ code: 'CHATGPT_D_MISSING_603014' });
  const quotaSum = lanes.reduce((a, l) => a + (Number(l.quota) || 0), 0);
  return { ok: errors.length === 0, errors, K, quotaSum, platformKeys: [...seenPlatforms] };
}

/** K=3 固定分配；K=4 默认；K=5/6/7 负载均衡并给出显式 quota（Σ≤102） */
function deriveKProfile(K) {
  const symbols = WATCHLIST_7.slice();
  if (K === 3) {
    return {
      K: 3, T: 3, assignmentMode: 'platform_group', windowPolicy: 'per_lane',
      lanes: [
        { laneId: 'deepseek-A', platformKey: 'deepseek', assignedSymbols: ['601318', '600909', '000783'], quota: 34, maxConcurrent: 1 },
        { laneId: 'qwen-B', platformKey: 'qwen', assignedSymbols: ['600460', '688289'], quota: 34, maxConcurrent: 1 },
        { laneId: 'chatgpt-D', platformKey: 'chatgpt', assignedSymbols: ['603288', '603014'], quota: 34, maxConcurrent: 1 },
      ],
      auxLane: 'chatgpt-D',
      stockLoads: { 'deepseek-A': 27, 'qwen-B': 18, 'chatgpt-D': 21 },
      auxLoads: { 'deepseek-A': 0, 'qwen-B': 0, 'chatgpt-D': 4 },
      maxQuarterlyPapersPerDay: 3,
      maxQuarterlyPapersPerWindowPerDay: 1,
      heaviestDay: { aiPapers: 69, tasks: 72 },
      emergencyOnly: true,
      productionDefault: false,
    };
  }
  if (K === 4) {
    return {
      K: 4, T: 4, assignmentMode: 'platform_group', windowPolicy: 'per_lane',
      lanes: [
        { laneId: 'deepseek-A', platformKey: 'deepseek', assignedSymbols: ['601318', '600909'], quota: 26, maxConcurrent: 1 },
        { laneId: 'qwen-B', platformKey: 'qwen', assignedSymbols: ['000783', '600460'], quota: 26, maxConcurrent: 1 },
        { laneId: 'glm-C', platformKey: 'glm', assignedSymbols: ['688289', '603288'], quota: 25, maxConcurrent: 1 },
        { laneId: 'chatgpt-D', platformKey: 'chatgpt', assignedSymbols: ['603014'], quota: 25, maxConcurrent: 1 },
      ],
      auxLane: 'chatgpt-D',
      stockLoads: { 'deepseek-A': 18, 'qwen-B': 18, 'glm-C': 18, 'chatgpt-D': 12 },
      auxLoads: { 'deepseek-A': 0, 'qwen-B': 0, 'glm-C': 0, 'chatgpt-D': 4 },
      maxQuarterlyPapersPerDay: 4,
      maxQuarterlyPapersPerWindowPerDay: 1,
      heaviestDay: { aiPapers: 70, tasks: 73 },
      emergencyOnly: false,
      productionDefault: true,
    };
  }
  if (!Number.isInteger(K) || K < 3 || K > 7) throw examErr('K_OUT_OF_RANGE', String(K));
  const laneIds = ['deepseek-A', 'qwen-B', 'glm-C', 'chatgpt-D', 'kimi-E', 'yuanbao-F', 'doubao-G'].slice(0, K);
  // 除 chatgpt-D 外按顺序均分 6 只（每 lane 1–3 只）；chatgpt-D 固定 603014
  const others = symbols.filter((s) => s !== '603014');
  const lanes = laneIds.map((id, i) => ({ laneId: id, platformKey: id.split('-')[0], assignedSymbols: [], quota: 0, maxConcurrent: 1 }));
  const d = lanes.find((l) => l.laneId === 'chatgpt-D');
  d.assignedSymbols.push('603014');
  const nonD = lanes.filter((l) => l !== d);
  others.forEach((s, i) => { nonD[i % nonD.length].assignedSymbols.push(s); });
  // 每 lane 1–3 只；K=5 时 4 个非 D 车道分 6 只 -> 2/2/1/1；K=6 -> 2/1/1/1/1；K=7 -> 1/1/1/1/1/1
  const base = Math.floor(102 / K);
  let rem = 102 - base * K;
  lanes.forEach((l) => { l.quota = base + (rem-- > 0 ? 1 : 0); });
  return {
    K, T: K, assignmentMode: 'platform_group', windowPolicy: 'per_lane', lanes,
    auxLane: 'chatgpt-D', maxQuarterlyPapersPerDay: Math.min(4, K), maxQuarterlyPapersPerWindowPerDay: 1,
    emergencyOnly: false, productionDefault: false,
  };
}

function e2eMinutes({ maxW, batches, overhead }) {
  return maxW * 30 + batches * 60 + overhead;
}

function addMinutesToTime(startHHMM, minutes, baseDate) {
  const [hh, mm] = String(startHHMM).split(':').map(Number);
  const d = baseDate ? new Date(baseDate + 'T00:00:00+08:00') : new Date('2026-01-01T00:00:00+08:00');
  d.setTime(d.getTime() + hh * 3600000 + mm * 60000 + minutes * 60000);
  const bj = new Date(d.getTime() + 8 * 3600000);
  return { dayOffset: Math.floor((hh * 60 + mm + minutes) / 1440), time: bj.toISOString().slice(11, 16), isoDate: bj.toISOString().slice(0, 10) };
}

const PAID_OVERFLOW_MAX_PER_DAY = 20;
const PAID_OVERFLOW_TEACHERS = Object.freeze(['WorkBuddy']);
const QUOTA_PRIORITY_RANK = Object.freeze({ priority_hard: 0, normal_overflow: 1, substitute: 2, panel: 3 });

function computeBaselines() {
  // 第156条：S_cap=6 / overhead=ceil(T/2)+ceil(S_cap/2)；K=4 与 K=3 同公式均为 5
  const ovDefault = Math.ceil(4 / 2) + Math.ceil(6 / 2);
  const ovK3 = Math.ceil(3 / 2) + Math.ceil(6 / 2);
  const b = {};
  const pri1530 = addMinutesToTime('15:30', 725);
  const pri1555 = addMinutesToTime('15:55', 725);
  b.priority29 = { n: 29, maxW: 8, batches: 8, doubao: 29, paid: 0, rawMinutes: 725, e2e: 725, finalMinutes: 725, end1530: pri1530, end1555: pri1555, final1530: pri1530, final1555: pri1555, end1845: addMinutesToTime('18:45', 725), terminalState: '已回填', preempted: false };
  const k4 = {};
  const add4 = (key, def) => {
    const o = Object.assign({ n: def.n, maxW: def.maxW, batches: def.batches, doubao: def.doubao, paid: def.paid }, def.extra || {});
    o.rawMinutes = e2eMinutes({ maxW: def.maxW, batches: def.batches, overhead: ovDefault });
    o.e2e = o.rawMinutes;
    o.finalMinutes = def.finalMinutes;
    o.final1530 = addMinutesToTime('15:30', def.finalMinutes);
    o.final1555 = addMinutesToTime('15:55', def.finalMinutes);
    o.afterPriority1530 = o.final1530;
    o.afterPriority1555 = o.final1555;
    o.preempted = true;
    o.terminalState = def.terminalState || '已回填';
    o.submissionTime1530 = o.terminalState === '已回填' ? (o.final1530.dayOffset ? 'D+' + o.final1530.dayOffset + ' ' + o.final1530.time : o.final1530.time) : null;
    o.reasonCodes = def.reasonCodes || [];
    b[key] = o; k4[key] = o; return o;
  };
  add4('normal36', { n: 36, maxW: 10, batches: 8, doubao: 20, paid: { WorkBuddy: 16, total: 16 }, finalMinutes: 2235 });
  add4('normal37', { n: 37, maxW: 10, batches: 8, doubao: 21, paid: { WorkBuddy: 16, total: 16 }, finalMinutes: 2235 });
  add4('normal41', { n: 41, maxW: 11, batches: 10, doubao: 21, paid: { WorkBuddy: 20, total: 20 }, finalMinutes: 2385 });
  add4('day66', { n: 66, maxW: 10, batches: 8, finalMinutes: 2235, extra: { rawDayMinutes: 725 + 785 } });
  add4('day70', { n: 70, maxW: 11, batches: 10, finalMinutes: 2385, extra: { rawDayMinutes: 725 + 935 } });
  b.day66.rawMinutes = 1510; b.day66.e2e = 1510; k4.day66.rawMinutes = 1510; k4.day66.e2e = 1510;
  b.day70.rawMinutes = 1660; b.day70.e2e = 1660; k4.day70.rawMinutes = 1660; k4.day70.e2e = 1660;
  b.day66.end = addMinutesToTime('15:30', 1510);
  b.day70.end = addMinutesToTime('15:30', 1660);
  b.day70.end1555 = addMinutesToTime('15:55', 1660);
  b.m036 = { maxW: 2, batches: 2, rawMinutes: e2eMinutes({ maxW: 2, batches: 2, overhead: ovDefault }), e2e: e2eMinutes({ maxW: 2, batches: 2, overhead: ovDefault }), end1845: addMinutesToTime('18:45', 185), finalMinutes: 185, terminalState: '已回填' };
  b.k4 = { T: 4, S_cap: 6, overhead: ovDefault, priority29: b.priority29, normal36: b.normal36, normal37: b.normal37, normal41: b.normal41, day66: b.day66, day70: b.day70, m036: b.m036 };
  const k3fail = { reasonCodes: ['CARRYOVER_EXPIRED', 'CAPACITY_EXCEEDED'], terminalState: '未交卷' };
  b.k3 = {
    T: 3, S_cap: 6, overhead: ovK3,
    stockLoads: { 'deepseek-A': 27, 'qwen-B': 18, 'chatgpt-D': 21 },
    auxLane: 'chatgpt-D', dLoadWithAuxMax: 25,
    priority29: { maxW: 12, batches: 8, rawMinutes: e2eMinutes({ maxW: 12, batches: 8, overhead: ovK3 }), e2e: e2eMinutes({ maxW: 12, batches: 8, overhead: ovK3 }), finalMinutes: 845, final1530: addMinutesToTime('15:30', 845), final1555: addMinutesToTime('15:55', 845), end1530: addMinutesToTime('15:30', 845), end1555: addMinutesToTime('15:55', 845), end1845: addMinutesToTime('18:45', 845), terminalState: '已回填', preempted: false },
    normal37: { maxW: 15, batches: 8, rawMinutes: e2eMinutes({ maxW: 15, batches: 8, overhead: ovK3 }), e2e: e2eMinutes({ maxW: 15, batches: 8, overhead: ovK3 }), finalMinutes: 2625, final1530: addMinutesToTime('15:30', 2625), final1555: addMinutesToTime('15:55', 2625), afterPriority1530: addMinutesToTime('15:30', 2625), afterPriority1555: addMinutesToTime('15:55', 2625), terminalState: '未交卷', submissionTime1530: null, reasonCodes: k3fail.reasonCodes, capacityExceeded: true, preempted: true },
    m036: { maxW: 3, batches: 2, rawMinutes: e2eMinutes({ maxW: 3, batches: 2, overhead: ovK3 }), e2e: e2eMinutes({ maxW: 3, batches: 2, overhead: ovK3 }), end1845: addMinutesToTime('18:45', 215), finalMinutes: 215, terminalState: '已回填' },
    heaviest: { aiPapers: 69, tasks: 72, normal40: { maxW: 16, batches: 10, rawMinutes: e2eMinutes({ maxW: 16, batches: 10, overhead: ovK3 }), e2e: e2eMinutes({ maxW: 16, batches: 10, overhead: ovK3 }), finalMinutes: 2775, final1530: addMinutesToTime('15:30', 2775), final1555: addMinutesToTime('15:55', 2775), raw192: addMinutesToTime('15:30', 1085), terminalState: '未交卷', submissionTime1530: null, reasonCodes: k3fail.reasonCodes, capacityExceeded: true, preempted: true } },
  };
  return b;
}

function _assertSingleWorkBuddy(teachers, mode) {
  const ids = Array.isArray(teachers) && teachers.length ? teachers : ['WorkBuddy'];
  const m = mode == null ? 'single_workbuddy' : String(mode);
  if (m !== 'single_workbuddy' || ids.length !== 1 || ids[0] !== 'WorkBuddy') {
    throw examErr('PAID_OVERFLOW_TEACHER_FORBIDDEN', 'mode=' + m + ' teachers=' + ids.join(','));
  }
  return true;
}

/** 收费溢出池：唯一模式 single_workbuddy，唯一教师 WorkBuddy；最多 20/日 */
function allocatePaidPool(totalPaid, teachers, mode) {
  _assertSingleWorkBuddy(teachers, mode);
  const requested = Math.max(0, Number(totalPaid) || 0);
  const allocated = Math.min(requested, PAID_OVERFLOW_MAX_PER_DAY);
  const excess = requested - allocated;
  const out = { WorkBuddy: allocated, total: allocated };
  if (excess > 0) { out.requested = requested; out.excess = excess; out.exhaustedCodes = ['PAID_OVERFLOW_EXHAUSTED', 'CAPACITY_EXCEEDED']; }
  return out;
}

/** 主审规划（第156条：豆包余量用尽后只能溢出给 WorkBuddy；超 20/日转待续跑，不转 Trae/dsh/本地） */
function planPrimaryReview(normalCount, opts = {}) {
  if (opts.dshDailyOverflowEnabled || opts.dshExplicitEnabled) throw examErr('PAID_OVERFLOW_TEACHER_FORBIDDEN', 'dsh daily overflow retired');
  if (opts.dailyOverflowTeachers != null) _assertSingleWorkBuddy(opts.dailyOverflowTeachers, opts.mode || 'single_workbuddy');
  if (opts.mode != null && opts.mode !== 'single_workbuddy') throw examErr('PAID_OVERFLOW_TEACHER_FORBIDDEN', 'mode=' + opts.mode);
  const doubaoQuota = opts.doubaoQuota == null ? 50 : opts.doubaoQuota;
  const priorityCount = opts.priorityCount == null ? 29 : opts.priorityCount;
  const teachers = ['WorkBuddy'];
  const doubaoRemaining = opts.doubaoRemaining == null ? Math.max(0, doubaoQuota - Math.min(priorityCount, doubaoQuota)) : opts.doubaoRemaining;
  const doubao = Math.min(doubaoRemaining, normalCount);
  const paidTotal = Math.max(0, normalCount - doubao);
  const paid = allocatePaidPool(paidTotal, teachers, 'single_workbuddy');
  const excess = paid.excess || 0;
  const out = { doubao, paid: { WorkBuddy: paid.WorkBuddy, total: paid.total }, paidTotal, requestedPaid: paidTotal, teachers, dshEnabled: false, mode: 'single_workbuddy' };
  if (excess > 0) out.carryOver = { count: excess, state: '待续跑', codes: ['PAID_OVERFLOW_EXHAUSTED', 'CAPACITY_EXCEEDED'], notRoutedTo: ['Trae', 'dsh', 'local'] };
  return out;
}

/** 同日共享配额扣减：priority硬截止(含必要替补) > normal日常溢出 > 其他替补 > panel额外票 */
function planSharedQuota(requests, opts = {}) {
  const quota = opts.dailyQuota == null ? PAID_OVERFLOW_MAX_PER_DAY : Number(opts.dailyQuota);
  const list = (Array.isArray(requests) ? requests : []).map((r, i) => ({ id: r.id, category: r.category || 'normal_overflow', count: Number(r.count == null ? 1 : r.count), _i: i }));
  const rank = (c) => (QUOTA_PRIORITY_RANK[c] == null ? 99 : QUOTA_PRIORITY_RANK[c]);
  list.sort((a, b) => rank(a.category) - rank(b.category) || a._i - b._i);
  let remaining = quota;
  const allocations = []; const rejected = [];
  for (const r of list) {
    if (r.count <= remaining) { remaining -= r.count; allocations.push({ id: r.id, category: r.category, granted: r.count }); }
    else {
      const codes = r.category === 'normal_overflow' ? ['PAID_OVERFLOW_EXHAUSTED', 'CAPACITY_EXCEEDED'] : (r.category === 'panel' ? ['PANEL_INSUFFICIENT_QUOTA'] : ['CAPACITY_EXCEEDED']);
      rejected.push({ id: r.id, category: r.category, requested: r.count, granted: 0, codes });
    }
  }
  return { dailyQuota: quota, used: quota - remaining, remaining, allocations, rejected };
}

/** 第156条确定性事件模拟（零模型、零网络）；供 CLI 产物与测试共用 */
function simulate156Overflow(baselines) {
  const b = baselines || computeBaselines();
  const pick = (k, v) => {
    const raw = v.rawMinutes;
    const term = v.terminalState || '已回填';
    return {
      profile: k, rawMinutes: raw, final1530: v.final1530 ? (v.final1530.dayOffset ? 'D+' + v.final1530.dayOffset + ' ' + v.final1530.time : v.final1530.time) : null,
      final1555: v.final1555 ? (v.final1555.dayOffset ? 'D+' + v.final1555.dayOffset + ' ' + v.final1555.time : v.final1555.time) : null,
      finalMinutes: v.finalMinutes, terminalState: term, submissionTime: term === '已回填' ? (v.final1530 && !(v.reasonCodes || []).length ? (v.final1530.dayOffset ? 'D+' + v.final1530.dayOffset + ' ' + v.final1530.time : v.final1530.time) : null) : null,
      reasonCodes: v.reasonCodes || [], preempted: !!v.preempted,
    };
  };
  return {
    schema: '156-event-simulation-v1', modelCalls: 0, generatedBy: 'lib/examV17.js#simulate156Overflow', startPoints: ['15:30', '15:55'],
    assumption: 'design_baseline_not_measured；60min/批、豆包4并发、WB/Trae 2并发为设计假设，首轮生产实跑后回填',
    k4: { S_cap: 6, overhead: 5, scenarios: [pick('priority29', b.priority29), pick('normal36', b.normal36), pick('normal37', b.normal37), pick('normal41', b.normal41), pick('day66', b.day66), pick('day70', b.day70), pick('m036', b.m036)] },
    k3: { S_cap: 6, overhead: 5, scenarios: [pick('priority29', b.k3.priority29), pick('normal37', b.k3.normal37), pick('normal40', b.k3.heaviest.normal40), pick('m036', b.k3.m036)] },
  };
}
// ============================================================================
// 3. 路由矩阵（24 模块 / 25 条 routeId）
// ============================================================================
const MODULE_IDS_24 = Object.freeze(['M004', 'M006', 'M008', 'M010', 'M014', 'M015', 'M016', 'M023', 'M036', 'M037', 'M038', 'M039', 'M046', 'M052', 'M064', 'M065', 'M079', 'M080', 'M083', 'M097', 'M099', 'M104', 'M112', 'M124']);

function validateRoutes(schedule) {
  const s = schedule || loadSchedule();
  const routes = (s && Array.isArray(s.routes)) ? s.routes : [];
  const errors = [];
  const ids = new Set();
  for (const r of routes) {
    if (!r || !r.routeId) { errors.push({ code: ERROR_CODES.ROUTE_UNRESOLVED }); continue; }
    if (ids.has(r.routeId)) errors.push({ code: ERROR_CODES.ROUTE_CONFLICT, routeId: r.routeId });
    ids.add(r.routeId);
    if (!MODULE_IDS_24.includes(r.moduleId)) errors.push({ code: ERROR_CODES.ROUTE_UNRESOLVED, routeId: r.routeId, moduleId: r.moduleId });
    if (r.owner === 'workbench-feed-ingest') {
      if ((r.targetLane && r.targetLane !== 'workbench-feed-ingest') || r.targetWindow != null) errors.push({ code: ERROR_CODES.FEED_ROUTE_INVALID, routeId: r.routeId });
      if (r.countsTakerQuota || r.countsT || r.counts102 || r.countsGlobal102) errors.push({ code: ERROR_CODES.FEED_ROUTE_INVALID, routeId: r.routeId });
    } else if (Array.isArray(r.assignedSymbols)) {
      for (const sym of r.assignedSymbols) if (OBSERVATION_POOL.includes(sym) || REMOVED_SYMBOLS.includes(sym)) errors.push({ code: ERROR_CODES.POOL_STOCK_FORBIDDEN, routeId: r.routeId, symbol: sym });
    }
    if (r.moduleId === 'M112') {
      if (r.owner === 'workbench-feed-ingest') errors.push({ code: ERROR_CODES.ROUTE_TARGET_INVALID, routeId: r.routeId });
      if (!r.countsQuotaD || !r.countsGlobal102 || r.countsT !== false) errors.push({ code: ERROR_CODES.ROUTE_TARGET_INVALID, routeId: r.routeId });
    }
  }
  for (const mid of MODULE_IDS_24) if (!routes.some((r) => r.moduleId === mid)) errors.push({ code: ERROR_CODES.ROUTE_UNRESOLVED, moduleId: mid });
  const m010 = routes.filter((r) => r.moduleId === 'M010').map((r) => r.routeId);
  if (m010.length !== 2) errors.push({ code: ERROR_CODES.ROUTE_CONFLICT, moduleId: 'M010', routeIds: m010 });
  const m014 = routes.filter((r) => r.moduleId === 'M014');
  if (m014.length !== 1 || !Array.isArray(m014[0].slots) || m014[0].slots.length !== 2) errors.push({ code: ERROR_CODES.ROUTE_CONFLICT, moduleId: 'M014' });
  if (routes.length !== 25) errors.push({ code: ERROR_CODES.ROUTE_CONFLICT, detail: 'routes=' + routes.length });
  return { ok: errors.length === 0, errors, count: routes.length, moduleCount: new Set(routes.map((r) => r.moduleId)).size };
}

// ============================================================================
// 4. 共享答卷（questionKey / answerKey / answerId / attempts / 投影）
// ============================================================================
function familyAllowed(family, whitelist, moduleId) {
  const f = String(family || '');
  if (!Array.isArray(whitelist) || !whitelist.includes(f)) return { ok: false, code: ERROR_CODES.UNKNOWN_QUESTION_FAMILY };
  if (/^M\d{3}$/i.test(f) || /M\d{3}/i.test(f) || (moduleId && f.toLowerCase().includes(String(moduleId).toLowerCase()))) return { ok: false, code: ERROR_CODES.MODULE_BOUND_QUESTION_FAMILY };
  return { ok: true, code: null };
}

function buildQuestionKey(input, contracts) {
  const i = input || {};
  const c = contracts || loadAnswerContracts();
  const qwhitelist = (c && c.questionFamilies) || [];
  const pwhitelist = (c && c.promptFamilies) || [];
  const qf = familyAllowed(i.questionFamily, qwhitelist, i.moduleId);
  if (!qf.ok) throw examErr(qf.code, 'questionFamily=' + i.questionFamily);
  const pf = familyAllowed(i.promptFamily, pwhitelist, i.moduleId);
  if (!pf.ok) throw examErr(pf.code, 'promptFamily=' + i.promptFamily);
  const scope = i.scope || {};
  const period = i.period || {};
  const materials = Array.isArray(i.materials) ? i.materials.slice() : [];
  const matNorm = materials.map((m) => m && m.dataKey ? { dataKey: m.dataKey, valueHash: m.valueHash, source: m.source, asOf: m.asOf } : { feedId: m && m.feedId, contentHash: m && m.contentHash, asOf: m && m.asOf });
  matNorm.sort((a, b) => String(a.dataKey || a.feedId).localeCompare(String(b.dataKey || b.feedId)));
  const materialHash = sha256Hex(canonicalize(matNorm));
  const core = {
    v: 'qk-v1',
    questionFamily: i.questionFamily,
    questionTextHash: hashText(i.questionText),
    promptFamily: i.promptFamily,
    promptVersion: i.promptVersion,
    promptTextHash: hashText(i.promptText),
    scope,
    period,
    materialHash,
    answerContractId: i.answerContractId,
    answerContractVersion: i.answerContractVersion,
    rubricVersion: i.rubricVersion,
  };
  return { questionKey: sha256Hex(canonicalize(core)), materialHash, core };
}

function buildAnswerKey(input) {
  const i = input || {};
  const meta = i.questionMeta || null;
  if (meta) {
    if (meta.answerContractId !== i.answerContractId || meta.answerContractVersion !== i.answerContractVersion) throw examErr(ERROR_CODES.ANSWER_KEY_CONTRACT_MISMATCH, 'contract mismatch');
    if (meta.rubricVersion !== i.rubricVersion) throw examErr(ERROR_CODES.ANSWER_KEY_CONTRACT_MISMATCH, 'rubricVersion mismatch');
  }
  const core = { v: 'ak-v1', questionKey: i.questionKey, answerContractId: i.answerContractId, answerContractVersion: i.answerContractVersion, rubricVersion: i.rubricVersion };
  const answerKey = sha256Hex(canonicalize(core));
  return { answerKey, answerId: 'ans_' + answerKey.slice(0, 16), core };
}

function schemaFieldNames(schema) {
  const rs = schema && schema.requiredSchema;
  if (!rs) return [];
  if (Array.isArray(rs)) return rs.map((x) => typeof x === 'string' ? x : x && x.name).filter(Boolean);
  return Object.keys(rs);
}

function _valueEmpty(v) {
  if (v === undefined || v === null) return true;
  if (typeof v === 'string' && v.trim() === '') return true;
  if (Array.isArray(v) && v.length === 0) return false; // 可选空数组允许；必填空由类型/业务判断
  return false;
}

function _hasNumericLeaves(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return true;
  if (Array.isArray(v)) return v.some(_hasNumericLeaves);
  if (v && typeof v === 'object') return Object.values(v).some(_hasNumericLeaves);
  return false;
}

/** 确定性字段白名单/schema 校验（不调用模型） */
function validateAnswer(schema, data, opts = {}) {
  const errors = [];
  const s = schema || {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, errors: [{ code: 'CONTENT_MISSING', detail: 'not object' }] };
  const req = schemaFieldNames(s);
  const reqSet = new Set(req);
  const forbidden = new Set([...(s.forbiddenFields || []), ...(s.localDeterministicFields || [])]);
  for (const k of Object.keys(data)) {
    if (!reqSet.has(k)) errors.push({ code: ERROR_CODES.FIELD_NOT_ALLOWED, field: k });
    else if (forbidden.has(k)) errors.push({ code: ERROR_CODES.FIELD_NOT_ALLOWED, field: k });
  }
  for (const k of req) if (!(k in data) || _valueEmpty(data[k])) errors.push({ code: opts.projection ? ERROR_CODES.PROJECTION_INVALID : ERROR_CODES.CONTENT_MISSING, field: k });
  // G8 字段红线
  const mid = s.moduleId;
  if (mid === 'M038' && Array.isArray(data.keyMetrics)) {
    for (const item of data.keyMetrics) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) { errors.push({ code: 'G8_VIOLATION', field: 'keyMetrics' }); continue; }
      const keys = Object.keys(item);
      if (keys.some((k) => k !== 'metricRef' && k !== 'interpretation')) errors.push({ code: 'G8_VIOLATION', field: 'keyMetrics' });
      if (typeof item.metricRef !== 'string' || typeof item.interpretation !== 'string') errors.push({ code: 'G8_VIOLATION', field: 'keyMetrics' });
      if ('value' in item || 'number' in item || _hasNumericLeaves(item)) errors.push({ code: 'G8_VIOLATION', field: 'keyMetrics', detail: 'numeric value forbidden' });
    }
  }
  if (mid === 'M010') {
    if ('fundFlow' in data && typeof data.fundFlow !== 'string') errors.push({ code: 'G8_VIOLATION', field: 'fundFlow', detail: 'qualitative only' });
  }
  return { ok: errors.length === 0, errors };
}

function checkProjection(contractSchema, projectionSchema, data) {
  const allowed = new Set(schemaFieldNames(contractSchema));
  const projReq = schemaFieldNames(projectionSchema);
  if (!projReq.length || projReq.some((f) => !allowed.has(f))) return { ok: false, code: ERROR_CODES.ANSWER_KEY_CONTRACT_MISMATCH };
  return validateAnswer(projectionSchema, data, { projection: true });
}

class AnswerStore {
  constructor(dir) {
    this.dir = dir || path.join(U.PATHS.answers, 'shared');
  }
  _file(answerId) { return path.join(this.dir, String(answerId).replace(/[^A-Za-z0-9_-]/g, '') + '.json'); }
  read(answerId) {
    const f = this._file(answerId);
    if (!fs.existsSync(f)) return null;
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; }
  }
  write(obj) {
    U.ensureDir(this.dir);
    U.writeFileAtomic(this._file(obj.answerId), JSON.stringify(obj, null, 2) + '\n');
    return obj;
  }
  _isExpired(obj, now) { return !!(obj && obj.ttlExpiry && new Date(obj.ttlExpiry).getTime() <= new Date(now || Date.now()).getTime()); }

  /** 创建或复用共享答卷；活动答卷重复请求抛 DUP_ANSWER_FETCH；TTL 过期/拒收时同 answerId 追加 attempt */
  requestAnswer(meta, opts = {}) {
    const now = opts.now ? new Date(opts.now) : new Date();
    const { answerKey, answerId, questionKey, answerContractId, answerContractVersion, rubricVersion, scope, period, materialHash, sourceModuleId, sourceExamId } = meta;
    if (!answerId || !answerKey || !questionKey) throw examErr('BAD_ANSWER_META');
    if (meta.questionMeta && (meta.questionMeta.answerContractId !== answerContractId || meta.questionMeta.answerContractVersion !== answerContractVersion || meta.questionMeta.rubricVersion !== rubricVersion)) throw examErr(ERROR_CODES.ANSWER_KEY_CONTRACT_MISMATCH);
    let obj = this.read(answerId);
    if (!obj) {
      const attemptId = opts.attemptId || ('att_' + crypto.randomBytes(6).toString('hex'));
      obj = {
        answerId, answerKey, questionKey, answerContractId, answerContractVersion, rubricVersion,
        scope: scope || null, period: period || null, materialHash: materialHash || null,
        sourceModuleId: sourceModuleId || null, sourceExamId: sourceExamId || null, sourceAttemptId: attemptId,
        attempts: [], activeAttemptId: attemptId, rawAnswerRef: null, formattedAnswerRef: null, backfillRef: null,
        reviewPass: false, state: 'active', ttlExpiry: opts.ttlExpiry || null,
        moduleBindings: [], createdAt: now.toISOString(), updatedAt: now.toISOString(),
      };
      obj.attempts.push({ attemptId, state: 'active', createdAt: now.toISOString() });
      return { object: this.write(obj), reused: false, appendedAttempt: false, answerId };
    }
    if (obj.answerKey !== answerKey || obj.questionKey !== questionKey) throw examErr(ERROR_CODES.ANSWER_KEY_CONTRACT_MISMATCH, 'key collision');
    if (obj.answerContractId !== answerContractId || obj.answerContractVersion !== answerContractVersion || obj.rubricVersion !== rubricVersion) throw examErr(ERROR_CODES.ANSWER_KEY_CONTRACT_MISMATCH);
    const terminal = obj.state === 'rejected' || obj.state === 'expired' || this._isExpired(obj, now);
    if (!terminal && obj.state === 'active') {
      obj.duplicateRequestCount = (obj.duplicateRequestCount || 0) + 1;
      this.write(obj);
      throw examErr(ERROR_CODES.DUP_ANSWER_FETCH, answerId);
    }
    // TTL 过期或拒收：同一 answerId 追加新 attempt，旧 attempt 只读保留
    const attemptId = opts.attemptId || ('att_' + crypto.randomBytes(6).toString('hex'));
    for (const a of obj.attempts) if (a.state === 'active') a.state = terminal ? (obj.state === 'rejected' ? 'rejected' : 'expired') : a.state;
    obj.attempts.push({ attemptId, state: 'active', createdAt: now.toISOString(), previousState: obj.state });
    obj.activeAttemptId = attemptId;
    obj.state = 'active';
    obj.reviewPass = false;
    obj.ttlExpiry = opts.ttlExpiry || obj.ttlExpiry || null;
    obj.updatedAt = now.toISOString();
    return { object: this.write(obj), reused: true, appendedAttempt: true, answerId };
  }

  appendAttempt(answerId, attempt = {}) {
    const obj = this.read(answerId);
    if (!obj) throw examErr('ANSWER_NOT_FOUND', answerId);
    const attemptId = attempt.attemptId || ('att_' + crypto.randomBytes(6).toString('hex'));
    const copy = Object.assign({ attemptId, createdAt: new Date().toISOString(), state: 'submitted' }, attempt);
    obj.attempts.push(copy);
    obj.activeAttemptId = attemptId;
    obj.state = copy.state === 'rejected' ? 'rejected' : (copy.state === 'expired' ? 'expired' : 'active');
    obj.updatedAt = new Date().toISOString();
    return this.write(obj);
  }

  bindModule(answerId, binding = {}, contractSchema) {
    const obj = this.read(answerId);
    if (!obj) throw examErr('ANSWER_NOT_FOUND', answerId);
    if (binding.answerContractId && binding.answerContractId !== obj.answerContractId) throw examErr(ERROR_CODES.ANSWER_KEY_CONTRACT_MISMATCH);
    if (binding.answerContractVersion && binding.answerContractVersion !== obj.answerContractVersion) throw examErr(ERROR_CODES.ANSWER_KEY_CONTRACT_MISMATCH);
    if (binding.projectionSchema && contractSchema) {
      const chk = checkProjection(contractSchema, binding.projectionSchema, binding.data || binding.answer || {});
      if (!chk.ok) throw examErr(chk.code || ERROR_CODES.PROJECTION_INVALID, binding.moduleId);
    }
    const rec = {
      moduleId: binding.moduleId, examId: binding.examId || null, projectionId: binding.projectionId || null,
      projectionSchemaHash: binding.projectionSchemaHash || null, requiredFieldsSatisfied: binding.requiredFieldsSatisfied !== false,
      boundAt: new Date().toISOString(),
    };
    if (!obj.moduleBindings.some((b) => b.moduleId === rec.moduleId && b.examId === rec.examId)) obj.moduleBindings.push(rec);
    obj.updatedAt = new Date().toISOString();
    return this.write(obj);
  }
}

function deriveReviewPass(review) {
  if (!review || typeof review !== 'object') return false;
  // 服务端唯一派生：只认最终决策 pass；绝不相信调用方直接传入的 reviewPass 字段
  return review.decision === 'pass';
}

function projectForDisplay(answer, schema, contractSchema) {
  const active = answer && Array.isArray(answer.attempts) ? answer.attempts.find((a) => a.attemptId === answer.activeAttemptId) : null;
  if (!active || !active.formattedAnswer) throw examErr('BACKFILL_NOT_READY');
  const data = active.formattedAnswer;
  const chk = schemaFieldNames(schema).length && contractSchema ? checkProjection(contractSchema, schema, data) : validateAnswer(schema, data);
  if (!chk.ok) throw examErr((chk.errors && chk.errors[0] && chk.errors[0].code) || ERROR_CODES.PROJECTION_INVALID);
  // 服务端由 review.decision 派生，绝不采信调用方/前端传入的 reviewPass 字段
  const pass = deriveReviewPass(active.review);
  return { reviewPass: pass === true, fields: pass === true ? data : null };
}

// ============================================================================
// 5. 数据库单一真源 / single-flight
// ============================================================================
class DataSingleSource {
  constructor() {
    this.rows = new Map();
    this.inflight = new Map();
    this.duplicateWarnings = [];
    this.fetchLog = [];
  }
  static dataKey(symbol, metric, asOfDate, source, granularity) {
    const norm = (x) => normalizeText(x).toLowerCase();
    return [norm(symbol), norm(metric), norm(asOfDate), norm(source), norm(granularity)].join('|');
  }
  _valid(row, now) {
    if (!row) return false;
    if (!row.ttl) return true;
    return new Date(row.fetchedAt).getTime() + Number(row.ttl) * 1000 > new Date(now || Date.now()).getTime();
  }
  get(dataKey, now) { const r = this.rows.get(dataKey); return this._valid(r, now) ? r : null; }
  /** 唯一取数入口：先查库；缺失/过期才取一次；并发 single-flight；重复请求记 DUP_DATA_FETCH 并复用 */
  async getOrFetch(dataKey, fetcher, opts = {}) {
    if (!dataKey || typeof dataKey !== 'string') throw examErr('BAD_DATA_KEY');
    const now = opts.now ? new Date(opts.now) : new Date();
    const hits = this.get(dataKey, now);
    if (hits) {
      if (opts.moduleId && hits.lastModuleId === opts.moduleId) {
        this.duplicateWarnings.push({ code: ERROR_CODES.DUP_DATA_FETCH, dataKey, moduleId: opts.moduleId, at: new Date().toISOString() });
      }
      return Object.assign({ cached: true, value: hits.value }, hits, { cached: true });
    }
    if (this.inflight.has(dataKey)) {
      this.duplicateWarnings.push({ code: ERROR_CODES.DUP_DATA_FETCH, dataKey, moduleId: opts.moduleId || null, at: new Date().toISOString() });
      const row = await this.inflight.get(dataKey);
      return Object.assign({}, row, { cached: true, deduped: true });
    }
    const p = Promise.resolve().then(() => fetcher(dataKey)).then((value) => {
      const row = {
        dataKey, value, unit: opts.unit || null, source: opts.source || null, sourceUrl: opts.sourceUrl || null,
        asOf: opts.asOf || null, fetchedAt: new Date().toISOString(), ttl: opts.ttl == null ? 0 : opts.ttl,
        methodVersion: opts.methodVersion || 'v1', hash: sha256Hex(canonicalize(value)),
        lastModuleId: opts.moduleId || null,
      };
      this.rows.set(dataKey, row);
      this.fetchLog.push({ dataKey, moduleId: opts.moduleId || null, at: row.fetchedAt });
      return row;
    }).finally(() => { this.inflight.delete(dataKey); });
    this.inflight.set(dataKey, p);
    const row = await p;
    return Object.assign({}, row, { cached: false });
  }
  /** 重复取数拦截：同 key 有效缓存存在时绝不二次请求，直接告警并复用；force=true 仅用于显式 TTL 过期重取 */
  async refetch(dataKey, fetcher, opts = {}) {
    const now = opts.now ? new Date(opts.now) : new Date();
    const hits = this.get(dataKey, now);
    if (hits && !opts.ttlExpired) {
      this.duplicateWarnings.push({ code: ERROR_CODES.DUP_DATA_FETCH, dataKey, moduleId: opts.moduleId || null, at: new Date().toISOString() });
      return Object.assign({}, hits, { cached: true, duplicateBlocked: true });
    }
    this.rows.delete(dataKey);
    return this.getOrFetch(dataKey, fetcher, opts);
  }
}

// ============================================================================
// 6. 仅格式修复
// ============================================================================
function _tryParseJson(raw) {
  if (raw && typeof raw === 'object') return { ok: true, value: raw };
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return { ok: false };
  // 去除 Markdown 代码围栏
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  try { return { ok: true, value: JSON.parse(s) }; } catch (_) { /* continue */ }
  const first = s.indexOf('{'); const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return { ok: true, value: JSON.parse(s.slice(first, last + 1)) }; } catch (_) { /* continue */ }
  }
  return { ok: false };
}

function _camel(name) { return String(name).replace(/[_\-\s]+([a-zA-Z0-9])/g, (_, c) => c.toUpperCase()).replace(/^[A-Z]/, (c) => c.toLowerCase()); }

function _numbersOf(v, out = []) {
  if (typeof v === 'number') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => _numbersOf(x, out));
  else if (v && typeof v === 'object') Object.keys(v).sort().forEach((k) => _numbersOf(v[k], out));
  return out;
}
function _structureShape(v, prefix = '') {
  if (Array.isArray(v)) return v.map((x, i) => _structureShape(x, prefix + '[' + i + ']')).sort();
  if (v && typeof v === 'object') return Object.keys(v).sort().map((k) => prefix + '.' + k + ':' + _structureShape(v[k], prefix + '.' + k));
  return [prefix + ':' + typeof v];
}

/**
 * 仅格式修复：支持代码围栏/包裹说明/字段名大小写中英文别名/数值字符串格式。
 * 绝不新增字段、改数字、改结论、补缺失内容；修复结果仍需确定性校验和阅卷。
 */
function repairFormat(rawAnswer, schema, opts = {}) {
  const rawText = typeof rawAnswer === 'string' ? rawAnswer : canonicalize(rawAnswer);
  const parsed = _tryParseJson(rawAnswer);
  if (!parsed.ok) return { ok: false, code: ERROR_CODES.CONTENT_MISSING, reason: 'JSON 不可解析', rawAnswer: rawText };
  let obj = parsed.value;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, code: ERROR_CODES.CONTENT_MISSING, reason: '顶层必须为对象', rawAnswer: rawText };
  const req = schemaFieldNames(schema);
  const reqLower = new Map(req.map((f) => [f.toLowerCase(), f]));
  const normalized = {};
  for (const k of Object.keys(obj)) {
    const canonicalKey = reqLower.get(k.toLowerCase()) || reqLower.get(_camel(k).toLowerCase()) || k;
    if (canonicalKey in normalized) return { ok: false, code: ERROR_CODES.FORMAT_REPAIR_CONTENT_VIOLATION, reason: '字段映射冲突', rawAnswer: rawText };
    normalized[canonicalKey] = obj[k];
  }
  // 内容缺失/空内容/未在 schema 的字段：不是格式问题，不补写
  for (const f of req) {
    if (!(f in normalized) || normalized[f] === undefined || normalized[f] === null || (typeof normalized[f] === 'string' && !normalized[f].trim())) {
      return { ok: false, code: ERROR_CODES.CONTENT_MISSING, reason: '缺必填字段或空内容: ' + f, rawAnswer: rawText };
    }
  }
  const chk = validateAnswer(schema, normalized);
  if (!chk.ok) {
    const onlyFormat = chk.errors.every((e) => e.code === ERROR_CODES.CONTENT_MISSING || e.code === ERROR_CODES.FIELD_NOT_ALLOWED);
    return { ok: false, code: onlyFormat ? (chk.errors[0].code || ERROR_CODES.CONTENT_MISSING) : 'G8_VIOLATION', errors: chk.errors, rawAnswer: rawText };
  }
  // 事实/数字/结论不变：数字集合与结构必须与原始解析对象一致（只允许键名映射，不允许改值）
  const numsBefore = _numbersOf(obj);
  const numsAfter = _numbersOf(normalized);
  const shapeBefore = _structureShape(obj).length;
  const shapeAfter = _structureShape(normalized).length;
  if (numsBefore.length !== numsAfter.length || numsBefore.some((n, i) => n !== numsAfter[i]) || shapeBefore !== shapeAfter) {
    return { ok: false, code: ERROR_CODES.FORMAT_REPAIR_CONTENT_VIOLATION, reason: '修复改变了数字/结构/结论', rawAnswer: rawText };
  }
  if (opts.repairerOutput) {
    const ai = _tryParseJson(opts.repairerOutput);
    if (!ai.ok) return { ok: false, code: ERROR_CODES.FORMAT_REPAIR_CONTENT_VIOLATION, reason: 'reparer 输出不可解析' };
    const a = ai.value;
    if (canonicalize(a) !== canonicalize(normalized)) {
      // 只允许格式等价或键名映射；任何值差异都视为越界
      return { ok: false, code: ERROR_CODES.FORMAT_REPAIR_CONTENT_VIOLATION, reason: 'reparer 修改了内容/数字/结论' };
    }
  }
  const formatted = canonicalize(normalized);
  const diff = [
    '- raw: ' + normalizeText(rawText).slice(0, 400),
    '+ formatted: ' + formatted.slice(0, 400),
    'fieldMap: ' + Object.keys(obj).map((k) => k + '->' + (reqLower.get(k.toLowerCase()) || _camel(k))).join(','),
  ].join('\n');
  return {
    ok: true,
    rawAnswer: rawText,
    formattedAnswer: normalized,
    formatted,
    diff,
    repairer: {
      repairerId: opts.repairerId || 'deterministic-formatter',
      repairerRole: opts.repairerRole || 'format_repair',
      repairedAt: new Date().toISOString(),
      reason: opts.reason || '仅格式整理：解析/字段名映射/数值字面量格式',
      noNewFacts: true, factsUnchanged: true, noNewNumbers: true, noConclusionChange: true,
    },
    stillNeedsDeterministicCheck: true,
    stillNeedsGraderReview: true,
  };
}

// ============================================================================
// 7. 阅卷：单主审租约 / 会审判定 / 票源顺序
// ============================================================================
const PANEL_ORDER = Object.freeze(['WorkBuddy', 'Trae', 'dsh', '豆包']);
const PANEL_ORDER_TEXT = 'WorkBuddy→Trae→dsh→豆包';
const PANEL_LIMITS = Object.freeze({ panelMaxExtraVotesPerDay: 24, panelTimeBoundMinutes: 720 });

function tallyPanel(votes) {
  const v = Array.isArray(votes) ? votes.filter((x) => x && x.decision) : [];
  const n = v.length;
  const pass = v.filter((x) => x.decision === 'pass').length;
  const reject = v.filter((x) => x.decision === 'reject').length;
  const disputed = v.filter((x) => x.decision === 'disputed').length;
  let decision;
  if (n === 3) decision = pass >= 2 ? 'pass' : (reject >= 2 ? 'reject' : 'disputed');
  else if (n === 4) decision = pass >= 3 ? 'pass' : (reject >= 3 ? 'reject' : 'disputed');
  else decision = 'disputed';
  return { n, pass, reject, disputed, decision, reviewPass: decision === 'pass' };
}

function _quotaKey(id) { return id === '豆包' ? 'doubao' : id; }

/** 会审延请：唯一顺序 WorkBuddy→Trae→dsh→豆包（豆包仅剩余配额>0）；考生/外部 AI 不可任阅卷 */
function selectPanelMembers(opts = {}) {
  const primary = opts.primaryGraderId;
  const need = Number(opts.needAdditional) || 0;
  const usedToday = Number(opts.extraVotesUsedToday) || 0;
  const maxExtra = opts.panelMaxExtraVotesPerDay != null ? Number(opts.panelMaxExtraVotesPerDay) : (opts.maxExtraVotesPerDay == null ? PANEL_LIMITS.panelMaxExtraVotesPerDay : Number(opts.maxExtraVotesPerDay));
  const quotas = opts.quotas || {};
  const used = opts.usedQuotas || {};
  const panelEnabled = opts.panelEnabled || {};
  if (usedToday + need > maxExtra) return { open: false, terminal: 'disputed', code: ERROR_CODES.PANEL_EXTRA_VOTE_LIMIT, members: [], extraVotes: 0 };
  const candidates = Array.isArray(opts.candidates) ? opts.candidates : [];
  const members = [];
  for (const who of PANEL_ORDER) {
    if (members.length >= need) break;
    if (who === primary) continue;
    if (candidates.length && !candidates.includes(who)) continue;
    if (panelEnabled[who] === false) continue;
    const key = _quotaKey(who);
    const total = Number(quotas[who] != null ? quotas[who] : (quotas[key] != null ? quotas[key] : 0));
    const spent = Number(used[who] != null ? used[who] : (used[key] || 0));
    const remain = total - spent;
    if (who === '豆包' && remain <= 0) continue; // 豆包仅剩余配额>0 才可作为第 4 票源
    if (remain <= 0 && total > 0) continue;
    if (total <= 0) continue;
    members.push(who);
  }
  if (members.length < need) return { open: false, terminal: 'disputed', code: ERROR_CODES.PANEL_INSUFFICIENT_QUOTA, members, extraVotes: 0 };
  return { open: true, members, extraVotes: need, order: PANEL_ORDER.slice(), panelTimeBoundMinutes: Math.ceil(maxExtra / 2) * 60 };
}

function panelTimeUpperBoundMinutes(extraVotes = 24, c = 2) { return Math.ceil(extraVotes / Math.max(1, c)) * 60; }

function validatePanelVotes(votes, opts = {}) {
  const seen = new Set();
  for (const v of votes || []) {
    const id = v && v.graderId;
    if (!id || seen.has(id)) return { ok: false, code: 'PANEL_DUPLICATE_VOTE' };
    seen.add(id);
    if (v.candidate === true || v.external === true || v.role === 'candidate' || v.role === 'external' || (opts.candidateId && v.graderIdentity === opts.candidateId)) return { ok: false, code: 'PANEL_INVALID_GRADER' };
    if (!PANEL_ORDER.includes(id)) return { ok: false, code: 'PANEL_UNREGISTERED_GRADER' };
  }
  return { ok: true };
}

/** 单主审原子占位（CAS + lease）。依赖 G4 信任锚；第二次占位抛 SINGLE_PRIMARY_MULTIPLE_GRADERS */
function claimPrimaryGrader(store, req = {}, opts = {}) {
  const now = opts.now ? new Date(opts.now) : new Date();
  // G4 信任锚必须是可校验状态；未提供校验函数时使用本地 verifyG4Trust
  const trust = typeof opts.verifyTrust === 'function' ? opts.verifyTrust() : verifyG4Trust(opts.root || ROOT);
  if (!trust || !trust.ok) throw examErr(ERROR_CODES.G4_TRUST_ANCHOR_INVALID, trust && trust.code);
  const examId = req.examId; const attemptId = req.attemptId; const graderId = req.graderId;
  if (!examId || !attemptId || !graderId) throw examErr('BAD_CLAIM_REQUEST');
  const key = examId + '|' + attemptId;
  if (!store.leases) store.leases = new Map();
  const prev = store.leases.get(key);
  if (prev && new Date(prev.expiresAt).getTime() > now.getTime()) {
    const e = examErr(ERROR_CODES.SINGLE_PRIMARY_MULTIPLE_GRADERS, key + ' already claimed by ' + prev.graderId);
    e.existing = prev;
    throw e;
  }
  const leaseMs = req.leaseMs || opts.leaseMs || 15 * 60 * 1000;
  const lease = {
    examId, attemptId, graderId, graderIdentity: req.graderIdentity || null,
    leaseId: 'lease_' + crypto.randomBytes(8).toString('hex'),
    claimedAt: now.toISOString(), expiresAt: new Date(now.getTime() + leaseMs).toISOString(),
    graderRole: req.graderRole || 'primary',
  };
  store.leases.set(key, lease);
  return lease;
}

// ============================================================================
// 8. 试卷仓库（paper + attempts[] + activeAttemptId）
// ============================================================================
class PaperStore {
  constructor(dir) { this.dir = dir || path.join(U.PATHS.examDir, 'papers', 'v17'); }
  _file(examId) { return path.join(this.dir, String(examId).replace(/[^A-Za-z0-9._-]/g, '') + '.json'); }
  read(examId) {
    const f = this._file(examId);
    if (!fs.existsSync(f)) return null;
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; }
  }
  write(obj) { U.ensureDir(this.dir); U.writeFileAtomic(this._file(obj.examId), JSON.stringify(obj, null, 2) + '\n'); return obj; }
  createPaper(meta = {}) {
    if (!meta.examId) throw examErr('BAD_EXAM_ID');
    const old = this.read(meta.examId);
    if (old) return { paper: old, reused: true };
    const now = new Date().toISOString();
    const paper = {
      examId: meta.examId, moduleId: meta.moduleId, routeId: meta.routeId || null, scopeKey: meta.scopeKey || null,
      tradeDate: meta.tradeDate || null, slot: meta.slot || null, examIdempotencyKey: meta.examIdempotencyKey || meta.examId,
      promptId: meta.promptId || null, promptVersion: meta.promptVersion || 'v1', schemaId: meta.schemaId || null, schemaVersion: meta.schemaVersion || 'v1',
      priorityClass: meta.priorityClass || 'normal', priorityRank: meta.priorityRank || null,
      state: '待出卷', assignedSymbols: meta.assignedSymbols || [], targetLane: meta.targetLane || null,
      dataRefs: meta.dataRefs || [], answerRefs: meta.answerRefs || [], moduleBindings: meta.moduleBindings || [],
      attempts: [], activeAttemptId: null, reviewPass: false, history: [],
      createdAt: now, updatedAt: now,
    };
    return { paper: this.write(paper), reused: false };
  }
  transition(examId, to, meta = {}) {
    const p = this.read(examId);
    if (!p) throw examErr('PAPER_NOT_FOUND', examId);
    if (!TASK_STATES.includes(to)) throw examErr('UNKNOWN_STATE', to);
    if (!LEGAL_TRANSITIONS[p.state].includes(to)) throw examErr('ILLEGAL_TRANSITION', p.state + '→' + to);
    const from = p.state;
    p.state = to;
    p.history.push({ from, to, at: new Date().toISOString(), reason: meta.reason || null, code: meta.code || null });
    if (meta.code) p.transitionCode = meta.code;
    p.updatedAt = new Date().toISOString();
    return this.write(p);
  }
  addAttempt(examId, attempt = {}) {
    const p = this.read(examId);
    if (!p) throw examErr('PAPER_NOT_FOUND', examId);
    const attemptId = attempt.attemptId || ('att_' + crypto.randomBytes(6).toString('hex'));
    const rec = Object.assign({ attemptId, createdAt: new Date().toISOString(), state: 'submitted' }, attempt, { attemptId });
    p.attempts.push(rec);
    p.activeAttemptId = attemptId;
    p.updatedAt = new Date().toISOString();
    if (p.state === '已出卷' || p.state === '作答中' || p.state === '待续跑') {
      const t = this.transition(examId, '校验中', { reason: 'attempt_received' });
      p.state = t.state; p.history = t.history;
    }
    return this.write(p);
  }
  attachReview(examId, attemptId, review) {
    const p = this.read(examId);
    if (!p) throw examErr('PAPER_NOT_FOUND', examId);
    const a = p.attempts.find((x) => x.attemptId === attemptId);
    if (!a) throw examErr('ATTEMPT_NOT_FOUND', attemptId);
    const takerIdentity = a.takerPlatform || a.platform || p.takerPlatform || p.lanePlatform || null;
    const reviewMode = review.reviewMode || review.mode || null;
    const emergency = review.emergency === true || reviewMode === 'emergency_single' ||
      String(takerIdentity || '').startsWith('manual_') || String(takerIdentity || '').startsWith('doubao_emergency');
    if (emergency || reviewMode === 'normal_double_v17') {
      const grant = review.grantId ? new E161.EmergencyStore().getGrant(review.grantId) : null;
      const policy = E161.evaluateReview({
        review,
        takerIdentity,
        grant,
        examId,
        packageId: review.packageId || a.packageId,
        eventId: review.eventId || a.eventId,
        source: review.source,
        transport: review.transport,
      });
      if (!policy.ok) {
        throw Object.assign(new Error(policy.code), { code: policy.code, statusCode: E161.ERROR_CODES[policy.code] || 400 });
      }
      review.reviewMode = policy.mode;
      review.serverDerived = true;
      review.reviewPass = policy.reviewPass;
      if (policy.grantId) review.grantId = policy.grantId;
    }
    a.review = review;
    a.review.reviewPass = deriveReviewPass(review);
    p.reviewPass = a.review.reviewPass === true;
    p.updatedAt = new Date().toISOString();
    if (p.state === '校验中') {
      const t = this.transition(examId, p.reviewPass ? '已回填' : '已拒收', { reason: review.decision || 'review' });
      p.state = t.state; p.history = t.history;
    }
    return this.write(p);
  }
}

// ============================================================================
// 9. G4 信任锚 / manifest
// ============================================================================
function manifestDigest(manifest) {
  const m = manifest || {};
  const files = (Array.isArray(m.files) ? m.files.slice() : []).map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes })).sort((a, b) => String(a.path).localeCompare(String(b.path)));
  return sha256Hex(canonicalize({ version: m.version || 'g4-v1', files }));
}

function verifyG4Trust(root, opts = {}) {
  const r = root || ROOT;
  const trustFile = path.join(r, 'config', 'g4-trust.json');
  const trust = readJsonSafe(trustFile, null);
  if (!trust || !trust.g4TrustRemote) return { ok: false, code: ERROR_CODES.G4_TRUST_ANCHOR_INVALID, reason: 'missing trust config' };
  const tr = trust.g4TrustRemote;
  if (tr.enabled !== true) return { ok: false, code: ERROR_CODES.G4_TRUST_ANCHOR_INVALID, reason: 'g4TrustRemote disabled' };
  if (!tr.remoteRef || !tr.frozenTag || !/^[0-9a-f]{64}$/i.test(String(tr.manifestSha256 || ''))) return { ok: false, code: ERROR_CODES.G4_TRUST_ANCHOR_INVALID, reason: 'remoteRef/frozenTag/manifestSha256 invalid' };
  const mf = path.join(r, 'exam', 'g4-manifest.json');
  const manifest = readJsonSafe(mf, null);
  if (!manifest || !Array.isArray(manifest.files) || !manifest.files.length) return { ok: false, code: ERROR_CODES.G4_TRUST_ANCHOR_INVALID, reason: 'missing g4-manifest' };
  const digest = manifestDigest(manifest);
  if (manifest.manifestSha256 !== digest || String(tr.manifestSha256).toLowerCase() !== digest) return { ok: false, code: ERROR_CODES.G4_TRUST_ANCHOR_INVALID, reason: 'manifestSha256 mismatch' };
  if (opts.checkFiles !== false) {
    for (const f of manifest.files) {
      if (!f || !f.path || String(f.path).includes('..') || path.isAbsolute(f.path)) return { ok: false, code: ERROR_CODES.G4_TRUST_ANCHOR_INVALID, reason: 'bad path ' + (f && f.path) };
      const abs = path.join(r, f.path);
      if (!fs.existsSync(abs)) return { ok: false, code: ERROR_CODES.G4_MANIFEST_MISMATCH, reason: 'missing ' + f.path };
      const buf = fs.readFileSync(abs);
      if (sha256Hex(buf) !== f.sha256 || (f.bytes != null && buf.length !== f.bytes)) return { ok: false, code: ERROR_CODES.G4_MANIFEST_MISMATCH, reason: 'hash mismatch ' + f.path };
    }
  }
  return { ok: true, code: null, manifest, digest, trust: tr };
}

// ============================================================================
// 10. 运营日：08:30 归属 / 09:00 边界 / 09:20 三态 / 24:00 软目标
// ============================================================================
function operatingDateOfSlot(slot, naturalDate) {
  if (String(slot) === '08:30') return U.addDays(naturalDate, -1);
  return naturalDate;
}

function applyOperatingDayBoundary(tasks, opts = {}) {
  const boundaryDate = opts.operatingDate || opts.date || null;
  const list = Array.isArray(tasks) ? tasks : [];
  const out = [];
  for (const t of list) {
    if (!t || typeof t !== 'object') continue;
    const copy = Object.assign({}, t);
    const terminal = ['已回填', '已拒收', '未交卷'].includes(copy.state);
    if (boundaryDate && copy.operatingDate && copy.operatingDate !== boundaryDate) { out.push(copy); continue; }
    if (terminal) { copy._boundary = 'terminal_untouched'; out.push(copy); continue; }
    if (copy.priorityClass === 'priority') {
      copy.previousState = copy.state;
      copy.state = '未交卷';
      copy.reason = copy.reason || (copy.capacityExceeded ? ERROR_CODES.CAPACITY_EXCEEDED : ERROR_CODES.OPERATING_DAY_CUTOFF);
      if (copy.capacityExceeded && copy.reason === ERROR_CODES.OPERATING_DAY_CUTOFF) copy.reason = ERROR_CODES.CAPACITY_EXCEEDED;
      copy.priorityHardMissed = true;
      // 已收答卷只读保留
      if (Array.isArray(copy.attempts)) copy.attempts.forEach((a) => { a.readonly = true; });
      if (copy.copyText) copy.copyText = '已收到答卷因优先级截止未完成阅卷，无需重复粘贴原答卷；等待补阅或按指示换考';
    } else if (copy.state === '待续跑' || copy.carriedOver) {
      if ((copy.carryOverDays || 0) >= 1 || copy.ttlExpired) {
        copy.previousState = copy.state;
        copy.state = '未交卷';
        copy.reason = ERROR_CODES.CARRYOVER_EXPIRED;
        copy.capacityExceeded = true;
        copy.reasonCodes = [ERROR_CODES.CARRYOVER_EXPIRED, ERROR_CODES.CAPACITY_EXCEEDED];
      }
    } else {
      copy.previousState = copy.state;
      copy.state = '待续跑';
      copy.carriedOver = true;
      copy.carryOverDays = (copy.carryOverDays || 0) + 1;
      if (copy.paidOverflowExhausted || copy.capacityExceeded) {
        copy.capacityExceeded = true;
        copy.reasonCodes = [ERROR_CODES.PAID_OVERFLOW_EXHAUSTED, ERROR_CODES.CAPACITY_EXCEEDED];
        if (!copy.reason) copy.reason = ERROR_CODES.PAID_OVERFLOW_EXHAUSTED;
      }
    }
    out.push(copy);
  }
  return out;
}

/** 09:20 三态最终判定：09:20 前绝不置 true；priority 已未交卷不进分母；normal 不判未交卷 */
function evaluatePreopenBackfill(tasks, opts = {}) {
  const now = opts.now ? new Date(opts.now) : new Date();
  const targetDate = opts.targetDate || null; // 目标运营日 D
  const deadline = new Date((targetDate || U.bjDate(now)) + 'T09:20:00+08:00');
  if (now.getTime() < deadline.getTime()) {
    return { evaluated: false, preopenBackfillMissed: null, preopenBackfillSummary: null, normalNotBackfilledAt0920: [], items: [] };
  }
  const list = Array.isArray(tasks) ? tasks : [];
  const daily = list.filter((t) => {
    if (!t) return false;
    if (targetDate && t.operatingDate && t.operatingDate !== targetDate) return false;
    if (t.countsPreopen === false) return false;
    if (['quarterly', 'periodic', 'event', 'on_demand'].includes(t.frequency)) return false;
    if (t.moduleId === 'M097' || t.moduleId === 'M112') return false;
    return true;
  });
  // priority 已未交卷不进分母
  const denom = daily.filter((t) => !(t.priorityClass === 'priority' && t.state === '未交卷'));
  const items = denom.map((t) => {
    const done = t.backfillStatus === 'done' || !!t.backfillCompletedAt || t.state === '已回填';
    return {
      examId: t.examId, moduleId: t.moduleId, priorityClass: t.priorityClass, frequency: t.frequency,
      backfillCompletedAt: done ? (t.backfillCompletedAt || t.updatedAt || null) : null,
      backfillStatus: done ? 'done' : 'missed',
    };
  });
  const completed = items.filter((x) => x.backfillStatus === 'done').length;
  const missed = items.length - completed;
  const normalNotBackfilled = items.filter((x) => x.priorityClass !== 'priority' && x.backfillStatus === 'missed').map((x) => x.examId);
  const priorityDone = items.filter((x) => x.priorityClass === 'priority' && x.backfillStatus === 'done').length;
  const normalDone = items.filter((x) => x.priorityClass !== 'priority' && x.backfillStatus === 'done').length;
  const feedDone = denom.filter((t) => t.owner === 'workbench-feed-ingest' && (t.backfillStatus === 'done' || t.state === '已回填')).length;
  const preopenBackfillMissed = items.length === 0 ? 'n/a' : (missed > 0 ? true : false);
  return {
    evaluated: true,
    preopenBackfillMissed,
    preopenBackfillSummary: { denominator: items.length, completed, missed, priorityDone, normalDone, feedDone, normalNotBackfilledAt0920: normalNotBackfilled },
    normalNotBackfilledAt0920: normalNotBackfilled,
    items,
  };
}

function softTargetStatus(tasks, opts = {}) {
  // 24:00 软目标：只记 prioritySoftTargetMissed，不改变状态、不作硬失败
  const list = Array.isArray(tasks) ? tasks : [];
  const missed = list.filter((t) => t && t.priorityClass === 'priority' && !['已回填', '已拒收', '未交卷'].includes(t.state));
  return { prioritySoftTargetMissed: missed.length > 0, pendingPriority: missed.map((t) => t.examId) };
}

module.exports = {
  ROOT, CONFIG_DIR, WATCHLIST_7, OBSERVATION_POOL, REMOVED_SYMBOLS,
  TASK_STATES, LEGAL_TRANSITIONS, ERROR_CODES, PANEL_ORDER, PANEL_ORDER_TEXT, MODULE_IDS_24,
  examErr, canonicalize, normalizeText, hashText, sha256Hex,
  loadExamLimits, loadSchedule, loadAnswerContracts, validateWatchlist, accountFingerprintHash,
  validateLanes, deriveKProfile, e2eMinutes, addMinutesToTime, computeBaselines, allocatePaidPool, planPrimaryReview,
  PAID_OVERFLOW_MAX_PER_DAY, PAID_OVERFLOW_TEACHERS, planSharedQuota, simulate156Overflow,
  validateRoutes, familyAllowed, buildQuestionKey, buildAnswerKey, schemaFieldNames, validateAnswer, checkProjection,
  AnswerStore, deriveReviewPass, projectForDisplay, DataSingleSource, repairFormat,
  tallyPanel, selectPanelMembers, panelTimeUpperBoundMinutes, validatePanelVotes, claimPrimaryGrader,
  PaperStore, manifestDigest, verifyG4Trust, operatingDateOfSlot, applyOperatingDayBoundary, evaluatePreopenBackfill, softTargetStatus,
};