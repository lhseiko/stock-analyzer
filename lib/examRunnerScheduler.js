'use strict';
/**
 * 第 157 条 C8：工作台进程内唯一 timer 调度器（startup_catch_up_and_tick）。
 * - require 零副作用（不建目录、不启 timer）；
 * - 事件时间线：boundary(E 09:00) → preopen(prevTrade(E) 09:20) → TTL → 末尾 sweep(now)；
 * - overflow / replayPending 时只跑本地事件，不 spawn runner；
 * - Windows 计划任务不参与本实现。
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const CT = require('./cnTradingCalendar');
const Ops = require('./examV17Ops');
const Plan = require('./examRunnerPlan');
const Auth = require('./examRunnerAuth');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const EVENT_ORDER = { boundary: 0, preopen: 1, ttl: 2 };
let _active = null;

function bjDateStr(d) { return new Date(new Date(d).getTime() + 8 * 3600000).toISOString().slice(0, 10); }
function bjHm(d) { return new Date(new Date(d).getTime() + 8 * 3600000).toISOString().slice(11, 16); }
function bjIso(date, hm) { return date + 'T' + hm + ':00+08:00'; }
function readJson(file) { if (!fs.existsSync(file)) return null; try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { __corrupt: true, error: e.message }; } }
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return obj;
}
function rotateLog(file, maxBytes = 5 * 1024 * 1024, maxFiles = 7) {
  try {
    if (!fs.existsSync(file)) return;
    if (fs.statSync(file).size < maxBytes) return;
    for (let i = maxFiles - 1; i >= 1; i--) {
      const a = file + '.' + i, b = file + '.' + (i + 1);
      if (fs.existsSync(a)) { try { fs.renameSync(a, b); } catch (_) { /* ignore */ } }
    }
    try { fs.renameSync(file, file + '.1'); } catch (_) { /* ignore */ }
  } catch (_) { /* best-effort */ }
}
function appendEvent(file, rec, opts = {}) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    rotateLog(file, Number(opts.maxBytes || 5 * 1024 * 1024), Number(opts.maxFiles || 7));
    fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
  } catch (_) { /* 事件日志不影响调度 */ }
}

function schedulerStatePath(root, cfg) {
  const p = cfg && cfg.scheduler && cfg.scheduler.schedulerStatePath;
  return p ? path.resolve(root, p) : path.join(root, 'exam', 'ledger', 'v17-scheduler-state.json');
}
function schedulerEventsPath(root, cfg) {
  const p = cfg && cfg.scheduler && cfg.scheduler.schedulerEventsPath;
  return p ? path.resolve(root, p) : path.join(root, 'exam', 'run', 'scheduler-events.jsonl');
}
function readSchedulerState(file) {
  const s = readJson(file);
  if (s && s.__corrupt) throw Object.assign(new Error('CATCH_UP_STATE_CORRUPT'), { code: 'CATCH_UP_STATE_CORRUPT' });
  return s;
}
function maxReplayDays(cfg) {
  return Number((cfg && cfg.scheduler && cfg.scheduler.startupCatchUp && cfg.scheduler.startupCatchUp.maxBoundaryReplayTradingDays) || 10);
}
function latestBounds(now) {
  const d = new Date(now);
  const today = bjDateStr(d);
  const hm = bjHm(d);
  const isTd = CT.isTradingDay(today);
  const latestBoundaryDue = (isTd && hm >= '09:00') ? today : CT.previousTradingDay(today);
  const latestPreopenEventDay = (isTd && hm >= '09:20') ? today : CT.previousTradingDay(today);
  return { today, hm, isTd, latestBoundaryDue, latestPreopenEventDay };
}
function tradingDaysAfter(cursor, end) {
  const out = [];
  if (!cursor || !end) return out;
  let d = CT.nextTradingDay(cursor);
  let guard = 0;
  while (d && d <= end && guard++ < 5000) { out.push(d); d = CT.nextTradingDay(d); }
  return out;
}
function pendingForState(state, cfg, now) {
  const b = latestBounds(now);
  return {
    boundary: tradingDaysAfter(state.boundaryClosedThrough, b.latestBoundaryDue),
    preopen: tradingDaysAfter(state.preopenEvaluatedThrough, b.latestPreopenEventDay),
    bounds: b,
  };
}

function initState(cfg, now) {
  const first = String(cfg && cfg.firstOperatingDate || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(first)) return { error: 'CATCH_UP_CURSOR_UNINITIALIZED' };
  const prev = CT.previousTradingDay(first);
  if (!prev) return { error: 'CATCH_UP_CURSOR_UNINITIALIZED' };
  return {
    schemaVersion: 'v17-scheduler-state-v1',
    boundaryClosedThrough: prev,
    preopenEvaluatedThrough: prev,
    overflow: null,
    initializedAt: new Date(now).toISOString(),
    initializedFromFirstOperatingDate: first,
    lastRunAt: null,
    recentEvents: [],
  };
}

function parseValidUntil(v) {
  if (v == null) return NaN;
  let s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s)) s += ':00';
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return new Date(s.replace(' ', 'T') + '+08:00').getTime();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(s)) return new Date(s).getTime();
  const t = new Date(s).getTime();
  return t;
}
function terminalSet() { return Ops.TERMINAL || new Set(['已回填', '已拒收', '未交卷']); }
// 第 157 条：退役卷归档标记（只读历史证据）。标记存在即不再进入调度/发卷/收卷/校验；不删除原卷。
function retiredDir(root) { return path.join(root, 'exam', 'run', 'retired'); }
function retiredMarkerPath(root, examId) {
  const id = String(examId || '');
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return null;
  return path.join(retiredDir(root), id + '.json');
}
function isRetired(root, examId) {
  const f = retiredMarkerPath(root, examId);
  try { return !!f && fs.existsSync(f); } catch (_) { return false; }
}
function listRetired(root) {
  const out = new Set();
  try {
    const dir = retiredDir(root);
    if (!fs.existsSync(dir)) return out;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -5);
      if (/^[A-Za-z0-9._-]+$/.test(id)) out.add(id);
    }
  } catch (_) { /* best-effort */ }
  return out;
}
function retireExam(root, examId, meta = {}) {
  const f = retiredMarkerPath(root, examId);
  if (!f) throw Object.assign(new Error('BAD_EXAM_ID'), { code: 'BAD_EXAM_ID' });
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const body = Object.assign({
    schemaVersion: 'exam-retired-v1',
    examId: String(examId),
    retired: true,
    retiredAt: new Date().toISOString(),
    keepAs: 'read_only_history',
  }, meta || {});
  writeJsonAtomic(f, body);
  return f;
}
function listPapers(ops) {
  try { if (ops && typeof ops._listPapers === 'function') return ops._listPapers() || []; } catch (_) { /* ignore */ }
  try {
    const dir = path.join(ops.root, 'exam', 'papers', 'v17');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { return null; } }).filter(Boolean);
  } catch (_) { return []; }
}

/** 构造事件时间线；返回 overflow 时 timeline 为空，调用方不得执行任何回放（含 TTL） */
function buildTimeline(opts = {}) {
  const root = path.resolve(opts.root || DEFAULT_ROOT);
  const now = opts.now ? new Date(opts.now) : new Date();
  const state = opts.state;
  const cfg = opts.config || {};
  const ops = opts.ops || {};
  const b = latestBounds(now);
  const boundaryDays = tradingDaysAfter(state.boundaryClosedThrough, b.latestBoundaryDue);
  const preopenDays = tradingDaysAfter(state.preopenEvaluatedThrough, b.latestPreopenEventDay);
  const union = new Set(boundaryDays.concat(preopenDays));
  const max = maxReplayDays(cfg);
  if (union.size > max) {
    const sorted = Array.from(union).sort();
    return {
      overflow: {
        kind: boundaryDays.length >= preopenDays.length ? 'boundary' : 'preopen',
        count: union.size, limit: max,
        boundaryCount: boundaryDays.length, preopenCount: preopenDays.length,
        from: sorted[0], to: sorted[sorted.length - 1],
        detectedAt: now.toISOString(),
      },
      timeline: [],
    };
  }
  const events = [];
  for (const d of boundaryDays) {
    const hm = '09:00';
    events.push({ type: 'boundary', date: d, operatingDate: d, ts: Date.parse(bjIso(d, hm)), at: bjIso(d, hm), payload: { operatingDate: d } });
  }
  for (const E of preopenDays) {
    const target = CT.previousTradingDay(E);
    if (!target) continue;
    const hm = '09:20';
    events.push({ type: 'preopen', date: E, targetDate: target, operatingDate: target, ts: Date.parse(bjIso(E, hm)), at: bjIso(E, hm), payload: { operatingDate: target } });
  }
  // TTL：当前 PaperStore 非终态卷 validUntil <= now，按时间戳去重
  const ttlTs = new Map();
  const term = terminalSet();
  const retired = listRetired(root);
  for (const p of listPapers(ops)) {
    if (!p || !p.examId || term.has(p.state)) continue;
    if (retired.has(p.examId)) continue;
    const meta = (ops.readPaperMeta && ops.readPaperMeta(p.examId)) || {};
    const vu = meta.validUntil || p.validUntil;
    const ts = parseValidUntil(vu);
    if (!Number.isFinite(ts) || ts > now.getTime()) continue;
    if (!ttlTs.has(ts)) ttlTs.set(ts, { type: 'ttl', ts, validUntil: vu, at: new Date(ts).toISOString(), payload: {} });
  }
  for (const ev of ttlTs.values()) events.push(ev);
  events.sort((a, c) => (a.ts - c.ts) || (EVENT_ORDER[a.type] - EVENT_ORDER[c.type]));
  return { overflow: null, timeline: events };
}

function publishState(state, file, nowIso) {
  state.updatedAt = nowIso;
  state.lastRunAt = nowIso;
  if (Array.isArray(state.recentEvents) && state.recentEvents.length > 50) state.recentEvents = state.recentEvents.slice(-50);
  writeJsonAtomic(file, state);
}

function makeEventLogger(file, opts) {
  return (rec) => appendEvent(file, Object.assign({ ts: new Date().toISOString() }, rec), opts);
}

function executeCatchUp(opts = {}, mode = 'startup') {
  const root = path.resolve(opts.root || DEFAULT_ROOT);
  let cfg = opts.config || null;
  if (!cfg) {
    const EP = require('./examPlatforms');
    cfg = EP.safeLoadRunnerConfig({ configPath: opts.configPath || path.join(root, 'config', 'exam-runner.json') }) || {};
  }
  const now = opts.now ? new Date(opts.now) : new Date();
  const ops = opts.ops || Ops.createV17Ops({ root, config: cfg, configPath: opts.configPath });
  const sf = schedulerStatePath(root, cfg);
  const ef = schedulerEventsPath(root, cfg);
  const log = opts.log || makeEventLogger(ef, cfg.scheduler && cfg.scheduler.events);
  let state;
  try { state = readSchedulerState(sf); } catch (e) {
    return { ok: false, mode, code: 'CATCH_UP_STATE_CORRUPT', replayPending: true, overflow: null, eventsProcessed: [] };
  }
  if (!state) {
    const init = initState(cfg, now);
    if (init.error) {
      log({ type: 'catch_up_blocked', mode, code: 'CATCH_UP_CURSOR_UNINITIALIZED' });
      return { ok: false, mode, code: 'CATCH_UP_CURSOR_UNINITIALIZED', replayPending: true, overflow: null, eventsProcessed: [] };
    }
    state = init;
    writeJsonAtomic(sf, state);
  }
  const triggeredBy = opts.reason || (mode === 'startup' ? 'startup' : 'timer');
  log({ type: 'catch_up_start', mode, triggeredBy, now: now.toISOString(), boundaryClosedThrough: state.boundaryClosedThrough, preopenEvaluatedThrough: state.preopenEvaluatedThrough });

  // 持久 overflow：挡住所有回放（含 TTL），不推进游标，仅等待 /ops/scheduler-resume
  if (state.overflow) {
    log({ type: 'catch_up_blocked', mode, code: 'CATCH_UP_OVERFLOW', overflow: state.overflow });
    return { ok: false, mode, code: 'CATCH_UP_OVERFLOW', replayPending: true, overflow: state.overflow, eventsProcessed: [], statePath: sf, eventsPath: ef };
  }
  const built = buildTimeline({ now, state, config: cfg, ops });
  if (built.overflow) {
    state.overflow = built.overflow;
    publishState(state, sf, now.toISOString());
    log({ type: 'catch_up_overflow', mode, overflow: built.overflow });
    return { ok: false, mode, code: 'CATCH_UP_OVERFLOW', replayPending: true, overflow: built.overflow, eventsProcessed: [], statePath: sf, eventsPath: ef };
  }

  const maxCatchUpMs = Number(opts.maxCatchUpMs || (cfg.scheduler && cfg.scheduler.maxCatchUpMs) || 60000);
  const wallStart = Date.now();
  const processed = [];
  let stopCode = null;
  for (const ev of built.timeline) {
    if (Date.now() - wallStart > maxCatchUpMs) { stopCode = 'CATCH_UP_BUDGET_EXCEEDED'; break; }
    if (ev.type === 'boundary') {
      let r;
      try { r = ops.onBoundary(ev.date, { now: ev.at, trigger: triggeredBy, offlineBoot: mode === 'startup', idempotencyKey: undefined }); }
      catch (e) { r = { ok: false, code: e.code || 'BOUNDARY_FAILED', errors: [{ code: e.code || 'BOUNDARY_FAILED' }] }; }
      const success = !!(r && r.ok === true && (!Array.isArray(r.errors) || r.errors.length === 0));
      log({ type: 'boundary_replay', mode, operatingDate: ev.date, ok: success, code: r && r.code || null, processedCount: r && Array.isArray(r.processed) ? r.processed.length : 0 });
      processed.push({ type: 'boundary', date: ev.date, ok: success, code: r && r.code || null, processed: r && r.processed || [] });
      if (!success) { stopCode = (r && r.code) || 'BOUNDARY_REPLAY_FAILED'; break; }
      state.boundaryClosedThrough = ev.date;
      publishState(state, sf, now.toISOString());
    } else if (ev.type === 'preopen') {
      let r;
      try { r = ops.onPreopen(ev.targetDate, { now: ev.at, trigger: triggeredBy, idempotencyKey: undefined }); }
      catch (e) { r = { ok: false, code: e.code || 'PREOPEN_FAILED', errors: [{ code: e.code || 'PREOPEN_FAILED' }] }; }
      const success = !!(r && r.ok === true && r.evaluated !== false && r.code !== 'PREOPEN_NOT_YET_DUE' && (!Array.isArray(r.errors) || r.errors.length === 0));
      log({ type: 'preopen_replay', mode, eventDay: ev.date, operatingDate: ev.targetDate, ok: success, code: r && r.code || null });
      processed.push({ type: 'preopen', eventDay: ev.date, date: ev.targetDate, ok: success, code: r && r.code || null });
      if (!success) { stopCode = (r && r.code) || 'PREOPEN_REPLAY_FAILED'; break; }
      state.preopenEvaluatedThrough = ev.date;
      publishState(state, sf, now.toISOString());
    } else if (ev.type === 'ttl') {
      let r;
      try { r = ops.sweep(new Date(ev.ts)); }
      catch (e) { r = { ok: false, code: e.code || 'TTL_REPLAY_FAILED' }; }
      const success = !!(r && r.ok === true);
      log({ type: 'ttl_expired', mode, validUntil: ev.validUntil, ok: success, code: r && r.code || null });
      processed.push({ type: 'ttl', validUntil: ev.validUntil, ts: ev.ts, ok: success, code: r && r.code || null });
      if (!success) { stopCode = (r && r.code) || 'TTL_REPLAY_FAILED'; break; }
    }
  }

  const pending = pendingForState(state, cfg, now);
  let replayPending = !!(pending.boundary.length || pending.preopen.length || stopCode);
  let finalSweep = null;
  if (!stopCode && !replayPending && !state.overflow && opts.finalSweep !== false) {
    let sw;
    try { sw = ops.sweep(now); } catch (e) { sw = { ok: false, code: e.code || 'SWEEP_FAILED' }; }
    finalSweep = sw;
    if (!sw || sw.ok !== true) stopCode = (sw && sw.code) || 'SWEEP_FAILED';
    log({ type: 'ttl_expired', mode, finalSweep: true, ok: sw && sw.ok === true, code: sw && sw.code || null });
  }
  state.recentEvents = Array.isArray(state.recentEvents) ? state.recentEvents : [];
  state.recentEvents.push({ type: 'catch_up', mode, at: now.toISOString(), events: built.timeline.length, processed: processed.length, replayPending, overflow: state.overflow || null, stopCode });
  publishState(state, sf, now.toISOString());
  log({ type: 'catch_up_end', mode, events: built.timeline.length, processed: processed.length, replayPending, stopCode, finalSweepOk: finalSweep ? finalSweep.ok === true : null });
  return {
    ok: !stopCode && !replayPending && !state.overflow,
    mode, code: stopCode || null, events: built.timeline.length, eventsProcessed: processed,
    ttl: processed.filter((x) => x.type === 'ttl'), finalSweep,
    replayPending, overflow: state.overflow || null,
    boundaryClosedThrough: state.boundaryClosedThrough, preopenEvaluatedThrough: state.preopenEvaluatedThrough,
    statePath: sf, eventsPath: ef,
  };
}

function runStartupCatchUp(opts = {}) {
  return executeCatchUp(Object.assign({}, opts, { reason: opts.reason || 'startup' }), 'startup');
}

/** 只读枚举到期任务（PaperStore 非终态卷 + planDay 到期未建卷任务） */
function enumerateDueTasks(opts = {}) {
  const root = path.resolve(opts.root || DEFAULT_ROOT);
  const now = opts.now ? new Date(opts.now) : new Date();
  const cfg = opts.config || {};
  const ops = opts.ops || Ops.createV17Ops({ root, config: cfg, configPath: opts.configPath });
  const operatingDate = opts.operatingDate || bjDateStr(now);
  const term = terminalSet();
  const retired = listRetired(root);
  const byId = new Map();
  const seenPaperIds = new Set();
  for (const p of listPapers(ops)) {
    if (!p || !p.examId) continue;
    seenPaperIds.add(p.examId);
    if (term.has(p.state)) continue;
    if (retired.has(p.examId)) continue;
    const meta = ops.readPaperMeta(p.examId) || {};
    const opDate = meta.operatingDate || p.operatingDate || p.tradeDate || null;
    const dueAt = meta.dueAt ? new Date(meta.dueAt).getTime() : (opDate && (meta.slot || p.slot) ? Date.parse(bjIso(opDate, meta.slot || p.slot)) : null);
    byId.set(p.examId, {
      examId: p.examId, moduleId: p.moduleId || meta.moduleId || null,
      operatingDate: opDate, slot: meta.slot || p.slot || null, priorityClass: meta.priorityClass || p.priorityClass || 'normal',
      state: p.state, dueAt, meta, paper: p, hasPaper: true, source: 'paper_store',
    });
  }
  // 第12轮 13 v4 §4：开机补派覆盖 10 个交易日窗口内（不早于 firstOperatingDate）历史计划日，
  // 只枚举已到点任务，且已有 PaperStore 记录（含终态）的 examId 不重复入列。
  const plans = [];
  if (opts.plan) {
    plans.push(opts.plan);
  } else if (opts.includePlan !== false) {
    const firstOp = /^\d{4}-\d{2}-\d{2}$/.test(String(cfg.firstOperatingDate || '')) ? cfg.firstOperatingDate : operatingDate;
    const maxDays = maxReplayDays(cfg);
    const days = [];
    for (let d = firstOp, guard = 0; d <= operatingDate && guard < 400; guard++) {
      if (CT.isTradingDay(d)) days.push(d);
      const next = CT.nextTradingDay(d);
      if (!next || next <= d) break;
      d = next;
    }
    const recent = days.slice(-Math.max(1, maxDays));
    for (const d of recent) {
      try {
        const pd = Plan.planDay({ operatingDate: d, profile: opts.profile || 'normal', schedule: opts.schedule, schedulePath: opts.schedulePath });
        if (pd) plans.push(pd);
      } catch (_) { /* 单日计划失败不阻断其他日 */ }
    }
  }
  for (const plan of plans) {
    for (const t of (plan && plan.tasks) || []) {
      if (!t || !t.examId || byId.has(t.examId) || seenPaperIds.has(t.examId)) continue;
      if (retired.has(t.examId)) continue;
      // feed 类任务由工作台本地采集链处理，不进外部考生派发/校验队列
      if (t.isFeed === true || t.owner === 'workbench-feed-ingest' || t.isAi === false) continue;
      const tDate = t.operatingDate || (plan && plan.operatingDate) || operatingDate;
      if (tDate < (cfg.firstOperatingDate || tDate) || tDate > operatingDate) continue;
      const dueAt = t.dueAt ? new Date(t.dueAt).getTime() : (tDate && t.slot ? Date.parse(bjIso(tDate, t.slot)) : null);
      if (dueAt == null || dueAt > now.getTime()) continue; // 未到点不建卷（未来槽不提前派）
      byId.set(t.examId, {
        examId: t.examId, moduleId: t.moduleId, operatingDate: tDate, slot: t.slot || null,
        priorityClass: t.priorityClass || 'normal', state: '待出卷', dueAt: dueAt || null,
        meta: {}, paper: null, hasPaper: false, source: 'plan', task: t,
      });
    }
  }
  const out = Array.from(byId.values()).filter((x) => x.operatingDate && (!opts.operatingDate || x.operatingDate === opts.operatingDate || x.source === 'paper_store' || withinCatchUpDays(x.operatingDate, operatingDate, maxReplayDays(cfg))));
  out.sort((a, b) => {
    const pa = a.priorityClass === 'priority' ? 0 : 1, pb = b.priorityClass === 'priority' ? 0 : 1;
    if (pa !== pb) return pa - pb;
    if ((a.dueAt || 0) !== (b.dueAt || 0)) return (a.dueAt || 0) - (b.dueAt || 0);
    return String(a.examId).localeCompare(String(b.examId));
  });
  return out.map((x) => {
    const grace = Number((cfg.scheduler && cfg.scheduler.onTimeGraceMs) || 120000);
    return Object.assign({}, x, {
      onTime: x.dueAt == null ? true : (now.getTime() <= x.dueAt + grace),
      late: x.dueAt != null && now.getTime() > x.dueAt + grace,
    });
  });
}
function withinCatchUpDays(opDate, endDate, maxDays) {
  if (!opDate || !endDate || opDate > endDate) return false;
  let n = 0, d = opDate;
  try {
    for (let guard = 0; d <= endDate && guard < 400; guard++) {
      if (CT.isTradingDay(d)) n++;
      if (d === endDate) break;
      const next = CT.nextTradingDay(d);
      if (!next || next <= d) break;
      d = next;
    }
    return n <= Math.max(1, Number(maxDays || 10));
  } catch (_) { return false; }
}
function runningLate(operatingDate, now) {
  // 上一运营日尚在下一交易日 09:00 硬截止前的可补派窗口（旧规则辅助，保留向后兼容）
  try {
    const next = CT.nextTradingDay(operatingDate);
    return !!next && now.getTime() < Date.parse(bjIso(next, '09:00'));
  } catch (_) { return false; }
}

class ExamRunnerScheduler {
  constructor(opts = {}) {
    this.opts = opts;
    this.root = path.resolve(opts.root || DEFAULT_ROOT);
    const EP = require('./examPlatforms');
    this.config = opts.config || EP.safeLoadRunnerConfig({ configPath: opts.configPath || path.join(this.root, 'config', 'exam-runner.json') }) || {};
    this.timer = null;
    this.child = null;
    this.childAlive = false;
    this.stopped = false;
    this._ticking = false;
    this.startupResult = null;
    this.lastTick = null;
    this.eventsPath = schedulerEventsPath(this.root, this.config);
    this._log = opts.log || makeEventLogger(this.eventsPath, this.config.scheduler && this.config.scheduler.events);
  }
  _timerMs() {
    const s = Number(this.config.scheduler && this.config.scheduler.tickMs);
    if (Number.isFinite(s) && s > 0) return s;
    return Number(this.config.runner && this.config.runner.tickMs) || 60000;
  }
  _isRunnerAlive() {
    if (this.opts.runnerSupervisor && typeof this.opts.runnerSupervisor.isAlive === 'function') {
      try { return this.opts.runnerSupervisor.isAlive() === true; } catch (_) { return false; }
    }
    return this.childAlive === true;
  }
  start() {
    if (this.config.enabled !== true) return null;
    const sc = this.config.scheduler || {};
    if (sc.owner !== 'workbench_process' || sc.mode !== 'startup_catch_up_and_tick' || sc.runnerProcess !== 'child_bounded_pass') return null;
    if (_active && !_active.stopped) return _active;
    _active = this;
    this.stopped = false;
    if (sc.startupCheck !== false) {
      this.startupResult = runStartupCatchUp({
        root: this.root, config: this.config, configPath: this.opts.configPath, now: this.opts.now,
        ops: this.opts.ops, log: this._log, reason: 'startup', maxCatchUpMs: this.opts.maxCatchUpMs,
      });
    }
    this._log({ type: 'scheduler_start', tickMs: this._timerMs(), startupOk: !!(this.startupResult && this.startupResult.ok) });
    const tick = () => { try { this.tick(); } catch (e) { this._log({ type: 'tick_error', code: e.code || 'TICK_FAILED' }); } };
    this.timer = setInterval(tick, this._timerMs());
    if (typeof this.timer.unref === 'function') this.timer.unref();
    // 第12轮 13 v4：启动后立即尝试一次受控补跑，不等第一个 60s tick；不设固定开工窗口
    if (sc.startupCheck !== false) {
      try { this.tick(); } catch (e) { this._log({ type: 'tick_error', code: e.code || 'TICK_FAILED' }); }
    }
    return this;
  }
  _spawnPass() {
    const sc = this.config.scheduler || {};
    const maxTasks = Number(sc.maxTasksPerPass || 50);
    const maxMs = Number(sc.maxCatchUpMs || 60000);
    const args = [path.join(this.root, 'scripts', 'exam_runner.js'), '--catch-up-pass', '--reason', 'scheduler', '--max-tasks', String(maxTasks), '--max-ms', String(maxMs), '--json'];
    // 注意：脚本始终从项目代码目录执行，test root 由环境注入
    const script = this.opts.runnerScript || path.join(path.resolve(__dirname, '..'), 'scripts', 'exam_runner.js');
    const finalArgs = [script].concat(args.slice(1));
    try {
      if (this.opts.runnerSupervisor) {
        const sup = this.opts.runnerSupervisor;
        const fn = sup.startPass || sup.spawn || sup.start;
        if (typeof fn !== 'function') return { ok: false, code: 'RUNNER_SUPERVISOR_INVALID' };
        const r = fn.call(sup, { args: finalArgs, maxTasks, maxMs, reason: 'scheduler' });
        if (r && typeof r.then === 'function') r.catch(() => {});
        if (!sup.isAlive) this.childAlive = true;
        this._log({ type: 'runner_spawn', via: 'supervisor', args: finalArgs.map((a) => path.basename(String(a))) });
        return { ok: true, via: 'supervisor' };
      }
      const spawnFn = this.opts.spawn || cp.spawn;
      const child = spawnFn(process.execPath, finalArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: Object.assign({}, process.env, this.opts.env || {}) });
      this.child = child;
      this.childAlive = true;
      this._log({ type: 'runner_spawn', pid: child.pid || 0, args: finalArgs.map((a) => path.basename(String(a))) });
      const done = (code, signal, errCode) => {
        if (this.child === child) { this.child = null; this.childAlive = false; }
        this._log({ type: 'runner_exit', pid: child.pid || 0, code: code == null ? null : code, signal: signal || null, error: errCode || null });
      };
      if (typeof child.on === 'function') {
        child.on('exit', (code, signal) => done(code, signal, null));
        child.on('error', (e) => done(null, null, e && e.code || 'SPAWN_ERROR'));
      }
      return { ok: true, via: 'child', pid: child.pid || 0 };
    } catch (e) {
      this.childAlive = false;
      this._log({ type: 'runner_spawn_error', code: e.code || 'SPAWN_FAILED' });
      return { ok: false, code: e.code || 'SPAWN_FAILED' };
    }
  }
  tick() {
    if (this.stopped) return { ok: false, code: 'SCHEDULER_STOPPED' };
    if (this._ticking) return { ok: false, code: 'TICK_IN_PROGRESS' };
    this._ticking = true;
    try {
      const r = executeCatchUp({
        root: this.root, config: this.config, configPath: this.opts.configPath, now: this.opts.now,
        ops: this.opts.ops, log: this._log, reason: 'timer', maxCatchUpMs: this.opts.maxCatchUpMs,
      }, 'tick');
      this.lastTick = r;
      this._log({ type: 'tick', ok: r.ok === true, code: r.code || null, replayPending: r.replayPending === true, overflow: r.overflow || null });
      const alive = this._isRunnerAlive();
      if (alive) { this._log({ type: 'runner_skip', reason: 'RUNNER_ALREADY_ALIVE' }); return r; }
      if (!r.ok || r.replayPending || r.overflow) { this._log({ type: 'runner_skip', reason: 'CATCH_UP_NOT_READY', code: r.code || null }); return r; }
      let gate;
      if (typeof this.opts.autoGate === 'function') gate = this.opts.autoGate({ root: this.root, config: this.config, configPath: this.opts.configPath });
      else gate = Auth.startupCatchUpGate({ root: this.root, taskDir: this.opts.taskDir, config: this.config, configPath: this.opts.configPath });
      if (!gate || gate.ok !== true || gate.mode !== 'authorized') {
        this._log({ type: 'runner_skip', reason: 'LOCAL_ONLY', code: gate && gate.code || 'LOCAL_ONLY' });
        return r;
      }
      if (gate.startupCatchUp && gate.startupCatchUp.localPassEnabled !== true) {
        this._log({ type: 'runner_skip', reason: 'LOCAL_PASS_DISABLED' });
        return r;
      }
      const sp = this._spawnPass();
      r.runner = sp;
      return r;
    } finally { this._ticking = false; }
  }
  stop() {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    try {
      if (this.child && typeof this.child.kill === 'function') this.child.kill('SIGTERM');
    } catch (_) { /* ignore */ }
    this.child = null;
    this.childAlive = false;
    if (_active === this) _active = null;
    this._log({ type: 'scheduler_stop' });
  }
}

function startExamRunnerScheduler(opts = {}) {
  if (_active && !_active.stopped) return _active;
  const s = new ExamRunnerScheduler(opts);
  const started = s.start();
  return started;
}
function _resetForTests() {
  if (_active && _active.timer) clearInterval(_active.timer);
  _active = null;
}

module.exports = {
  startExamRunnerScheduler,
  runStartupCatchUp,
  enumerateDueTasks,
  buildTimeline,
  executeCatchUp,
  latestBounds,
  pendingForState,
  readSchedulerState,
  schedulerStatePath,
  schedulerEventsPath,
  appendEvent,
  retiredDir,
  retiredMarkerPath,
  isRetired,
  listRetired,
  retireExam,
  ExamRunnerScheduler,
  _resetForTests,
};
