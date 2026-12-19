/**
 * [第104条] 运行健康汇聚层 · 统一告警模型 / 持久化 / 查询（只读 API）
 * ----------------------------------------------------------------------------
 * 台账：<healthDir>/alerts.json 与 <healthDir>/state.json（默认 data/health/）。
 * 生命周期（R1 显式恢复合同）：采集器只返回本次权威完整观测；失败/未知不恢复旧 open。
 * 原子写：同目录 .tmp → rename；rename 失败保留旧完整文件，禁止回退直接覆写目标。
 * 容量：resolved 30 天后清理；open > MAX_OPEN_TOTAL 按 category 聚合 <category>:overflow；
 *      文件 > MAX_FILE_BYTES 只清最旧 resolved，不动 open，全部计数写 state。
 * 并发限制（已知）：仅单进程串行 `_running`；GET 只读，可读新旧任一完整版本，不做读锁；
 *      多进程/人工脚本并发写不受保护，v1 明确不支持。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const collectors = require('./collectors');
const { sanitizeText, sanitizeError } = collectors;

const CATEGORIES = [...collectors.ALL_COLLECTORS, 'collector'];
const CATEGORY_SET = new Set(CATEGORIES);
const SEVERITIES = new Set(['high', 'medium', 'low']);
const MAX_OPEN_TOTAL = 300;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const RESOLVED_RETENTION_DAYS = 30;
const RESOLVED_RETENTION_MS = RESOLVED_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const DEFAULT_HEALTH_DIR = process.env.SA_HEALTH_DIR
  ? path.resolve(process.env.SA_HEALTH_DIR)
  : path.join(__dirname, '..', '..', 'data', 'health');

const COLLECTOR_PREFIXES = {
  channel: ['channel:', 'channel_incident:'],
  arrival: ['arrival:'],
  source_health: ['source_health:'],
  cache_expiry: ['cache_expiry:'],
  valuation_expiry: ['valuation_expiry:'],
  request_anomaly: ['request_anomaly:'],
  global_error: ['global_error:'],
};

let _running = false;
let _pendingSkip = null;

function nowOf(opts) {
  if (opts && typeof opts.now === 'function') {
    const n = Number(opts.now());
    if (Number.isFinite(n)) return n;
  }
  if (opts && Number.isFinite(Number(opts.now))) return Number(opts.now);
  return Date.now();
}

function healthDirOf(opts) {
  return (opts && opts.healthDir) || process.env.SA_HEALTH_DIR || DEFAULT_HEALTH_DIR;
}

function defaultDirs(overrides) {
  const root = path.join(__dirname, '..', '..');
  const o = overrides || {};
  let logsDir = o.logsDir;
  if (!logsDir) {
    try { logsDir = require('../requestLogger').LOGS_DIR; } catch (e) { logsDir = process.env.SA_LOGS_DIR || path.join(root, 'logs'); }
  }
  let aiCacheDir = o.aiCacheDir;
  if (!aiCacheDir) {
    try { aiCacheDir = require('../ai/config').CACHE_DIR; } catch (e) { aiCacheDir = path.join(root, 'data', 'ai_cache'); }
  }
  return {
    incidentsDir: o.incidentsDir || path.join(root, 'data', 'incidents'),
    sourceHealthFile: o.sourceHealthFile || path.join(root, 'data', 'hotTopics', 'source-health.json'),
    aiCacheDir,
    valuationDir: o.valuationDir || path.join(root, 'data', 'valuation'),
    logsDir,
  };
}

function zeroCounts() {
  return { open: 0, resolvedRecent: 0, high: 0, medium: 0, low: 0, byCategory: {} };
}

function emptyAlertsDoc() {
  return { version: 1, updatedAt: null, lastRunAt: null, lastSlowRunAt: null, alerts: [] };
}

function emptyStateDoc() {
  return {
    version: 1,
    lastRunAt: null,
    lastSlowRunAt: null,
    collectors: {},
    lastSkip: { valuation: {} },
    cleanup: { at: null, removedCount: 0, remaining: 0 },
    overflowCounts: {},
  };
}

function validAlertsDoc(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
    && v.version === 1 && Array.isArray(v.alerts);
}

function validStateDoc(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && v.version === 1;
}

function readFileForRun(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    try {
      return { exists: true, ok: true, value: JSON.parse(raw) };
    } catch (e) {
      return { exists: true, ok: false, error: 'JSON_PARSE_ERROR' };
    }
  } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false, ok: false, missing: true };
    return { exists: true, ok: false, error: 'READ_FAILED' };
  }
}

function backupBadFile(file, now) {
  const ts = new Date(now).toISOString().replace(/[:.]/g, '-');
  let bad = `${file}.bad-${ts}`;
  let i = 1;
  while (fs.existsSync(bad)) {
    bad = `${file}.bad-${ts}-${i}`;
    i++;
  }
  try {
    fs.copyFileSync(file, bad);
    return { ok: true, path: bad };
  } catch (e) {
    return { ok: false };
  }
}

/**
 * 本地原子写：tmp → rename。rename 失败返回 ok:false（且清 tmp），绝不直接覆写目标。
 * opts._renameSync 仅用于测试模拟失败。
 */
function atomicWriteJson(file, obj, opts) {
  const o = opts || {};
  const dir = path.dirname(file);
  const tmp = file + '.tmp';
  let data;
  try {
    fs.mkdirSync(dir, { recursive: true });
    data = JSON.stringify(obj, null, 2);
  } catch (e) {
    return { ok: false, error: 'WRITE_PREPARE_FAILED' };
  }
  try {
    fs.writeFileSync(tmp, data, 'utf8');
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    return { ok: false, error: 'TMP_WRITE_FAILED' };
  }
  try {
    const renameFn = typeof o._renameSync === 'function' ? o._renameSync : fs.renameSync;
    renameFn(tmp, file);
    return { ok: true, bytes: Buffer.byteLength(data, 'utf8') };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    return { ok: false, error: 'RENAME_FAILED' };
  }
}

function normalizeAlert(a, nowIso) {
  const obj = a && typeof a === 'object' ? a : {};
  const id = String(obj.id || '');
  const category = CATEGORY_SET.has(obj.category) ? obj.category : 'collector';
  const severity = SEVERITIES.has(obj.severity) ? obj.severity : 'medium';
  const status = obj.status === 'resolved' ? 'resolved' : 'open';
  return {
    id,
    category,
    source: truncateStr(obj.source || '', 80),
    severity,
    status,
    title: sanitizeText(obj.title || id, 120),
    detail: sanitizeText(obj.detail || '', 500),
    firstSeenAt: obj.firstSeenAt || nowIso,
    lastSeenAt: obj.lastSeenAt || nowIso,
    resolvedAt: status === 'resolved' ? (obj.resolvedAt || obj.lastSeenAt || nowIso) : null,
    reopenedCount: Number.isFinite(Number(obj.reopenedCount)) ? Math.max(0, Number(obj.reopenedCount)) : 0,
    meta: sanitizeMetaValue(obj.meta && typeof obj.meta === 'object' ? obj.meta : {}),
  };
}

function truncateStr(s, n) {
  const str = String(s == null ? '' : s);
  return str.length > n ? str.slice(0, n) : str;
}

function sanitizeMetaValue(v, depth) {
  const d = depth || 0;
  if (v == null) return v;
  if (typeof v === 'string') return sanitizeText(v, 200);
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (d >= 4) return null;
  if (Array.isArray(v)) return v.slice(0, 50).map(x => sanitizeMetaValue(x, d + 1));
  if (typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).slice(0, 50)) out[k] = sanitizeMetaValue(v[k], d + 1);
    return out;
  }
  return null;
}

function validIso(s) {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function mergeStatePatch(target, patch) {
  if (!patch || typeof patch !== 'object') return;
  for (const k of Object.keys(patch)) {
    if (k === 'lastSkip') {
      const ls = patch.lastSkip && typeof patch.lastSkip === 'object' ? patch.lastSkip : {};
      target.lastSkip = target.lastSkip && typeof target.lastSkip === 'object' ? target.lastSkip : {};
      for (const sk of Object.keys(ls)) target.lastSkip[sk] = ls[sk];
    } else {
      target[k] = patch[k];
    }
  }
}

function applyOverflow(alerts, nowIso, stateDraft, now) {
  const isOverflowId = id => /^[a-z_]+:overflow$/.test(String(id || ''));
  const open = alerts.filter(a => a.status === 'open');
  const nonOverflow = open.filter(a => !isOverflowId(a.id));
  const overflowOpen = open.filter(a => isOverflowId(a.id));

  if (nonOverflow.length <= MAX_OPEN_TOTAL) {
    // 不再超限：旧聚合行收口为 resolved（不作为业务来源告警）
    for (const a of overflowOpen) {
      a.status = 'resolved';
      a.resolvedAt = nowIso;
      a.lastSeenAt = nowIso;
    }
    return alerts;
  }

  const cats = [...new Set(nonOverflow.map(a => a.category || 'collector'))];
  const keepQuota = Math.max(0, MAX_OPEN_TOTAL - cats.length);
  const rank = { high: 3, medium: 2, low: 1 };
  const sorted = [...nonOverflow].sort((a, b) => {
    const s = (rank[b.severity] || 0) - (rank[a.severity] || 0);
    if (s !== 0) return s;
    const t = (Date.parse(b.lastSeenAt) || 0) - (Date.parse(a.lastSeenAt) || 0);
    if (t !== 0) return t;
    return String(a.id).localeCompare(String(b.id));
  });
  const kept = new Set(sorted.slice(0, keepQuota).map(a => a.id));
  const dropped = nonOverflow.filter(a => !kept.has(a.id));
  const groups = {};
  for (const a of dropped) {
    const c = a.category || 'collector';
    (groups[c] = groups[c] || []).push(a);
  }
  const synthetic = [];
  for (const cat of Object.keys(groups)) {
    const arr = groups[cat];
    let sev = 'low';
    let earliest = null;
    for (const a of arr) {
      if ((rank[a.severity] || 0) > (rank[sev] || 0)) sev = a.severity;
      const t = Date.parse(a.firstSeenAt);
      if (Number.isFinite(t) && (!earliest || t < earliest)) earliest = t;
    }
    synthetic.push({
      id: `${cat}:overflow`,
      category: CATEGORY_SET.has(cat) ? cat : 'collector',
      source: 'overflow',
      severity: sev,
      status: 'open',
      title: `${cat} 未恢复告警超出容量上限（聚合）`,
      detail: `${cat} 共 ${arr.length} 条未恢复告警因容量上限 ${MAX_OPEN_TOTAL} 已聚合到本行；计数见 state.overflowCounts`,
      firstSeenAt: earliest ? new Date(earliest).toISOString() : nowIso,
      lastSeenAt: nowIso,
      resolvedAt: null,
      reopenedCount: 0,
      meta: { overflow: true, collapsedCount: arr.length },
    });
    const prev = stateDraft.overflowCounts && stateDraft.overflowCounts[cat];
    const prevTotal = prev && typeof prev === 'object' ? (Number(prev.total) || 0) : 0;
    stateDraft.overflowCounts = stateDraft.overflowCounts || {};
    stateDraft.overflowCounts[cat] = {
      at: nowIso,
      count: arr.length,
      total: prevTotal + arr.length,
    };
  }
  const out = [];
  for (const a of alerts) {
    if (a.status === 'open') {
      if (isOverflowId(a.id)) continue;
      if (kept.has(a.id)) out.push(a);
    } else {
      out.push(a);
    }
  }
  out.push(...synthetic);
  return out;
}

function buildAlertsDoc(alerts, nowIso, lastSlowRunAt) {
  return {
    version: 1,
    updatedAt: nowIso,
    lastRunAt: nowIso,
    lastSlowRunAt: lastSlowRunAt || null,
    alerts,
  };
}

function enforceFileCap(alerts, nowIso, lastSlowRunAt, stateDraft, now) {
  let current = alerts;
  let doc = buildAlertsDoc(current, nowIso, lastSlowRunAt);
  let bytes = Buffer.byteLength(JSON.stringify(doc, null, 2), 'utf8');
  if (bytes <= MAX_FILE_BYTES) return { alerts: current, doc, bytes, removedCount: 0 };
  // 只清最旧 resolved（不动 open）；用二分查找最少移除条数，避免大台账 O(n²) 序列化
  const resolvedOldest = current
    .filter(a => a.status === 'resolved')
    .sort((a, b) => (Date.parse(a.resolvedAt || a.lastSeenAt || 0) || 0) - (Date.parse(b.resolvedAt || b.lastSeenAt || 0) || 0) || String(a.id).localeCompare(String(b.id)));
  const openList = current.filter(a => a.status !== 'resolved');
  const n = resolvedOldest.length;
  if (n) {
    const buildAfterRemoving = (k) => {
      const drop = new Set(resolvedOldest.slice(0, k).map(a => a.id));
      const arr = current.filter(a => !drop.has(a.id));
      const d = buildAlertsDoc(arr, nowIso, lastSlowRunAt);
      return { arr, d, b: Buffer.byteLength(JSON.stringify(d, null, 2), 'utf8') };
    };
    // 先看移除全部 resolved 是否已达标
    const resAll = buildAfterRemoving(n);
    let lo = 0, hi = n, best = resAll;
    if (resAll.b <= MAX_FILE_BYTES) {
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        const r = buildAfterRemoving(mid);
        if (r.b <= MAX_FILE_BYTES) { best = r; hi = mid; } else { lo = mid + 1; }
      }
      if (lo !== n) best = buildAfterRemoving(lo);
      const removed = lo;
      current = best.arr;
      doc = best.d;
      bytes = best.b;
      const info = { at: nowIso, removedCount: removed, remainingBytes: bytes };
      stateDraft.fileCap = info;
      stateDraft.cleanup = Object.assign({}, stateDraft.cleanup || {}, { fileCap: info });
      return { alerts: current, doc, bytes, removedCount: removed };
    }
    // 即使清空全部 resolved 仍超限：全部 resolved 移除，open 保持不动
    current = openList;
    doc = buildAlertsDoc(current, nowIso, lastSlowRunAt);
    bytes = Buffer.byteLength(JSON.stringify(doc, null, 2), 'utf8');
    const info = { at: nowIso, removedCount: n, remainingBytes: bytes };
    stateDraft.fileCap = info;
    stateDraft.cleanup = Object.assign({}, stateDraft.cleanup || {}, { fileCap: info });
    return { alerts: current, doc, bytes, removedCount: n };
  }
  const info = { at: nowIso, removedCount: 0, remainingBytes: bytes };
  stateDraft.fileCap = info;
  stateDraft.cleanup = Object.assign({}, stateDraft.cleanup || {}, { fileCap: info });
  return { alerts: current, doc, bytes, removedCount: 0 };
}

function runOnceInner(opts) {
  _pendingSkip = null;
  const o = opts || {};
  const now = nowOf(o);
  const nowIso = new Date(now).toISOString();
  const healthDir = healthDirOf(o);
  const dirs = defaultDirs(o.dirs);
  const alertsFile = path.join(healthDir, 'alerts.json');
  const stateFile = path.join(healthDir, 'state.json');

  // 1) 读取旧台账（坏档先备份 .bad-<时间>，再以空台账继续并出 collector:ledger_load）
  const aRead = readFileForRun(alertsFile);
  const sRead = readFileForRun(stateFile);
  const bothMissing = !aRead.exists && !sRead.exists;
  let alertsDoc;
  let stateDoc;
  let ledgerLoadError = false;
  const badParts = [];
  if (bothMissing) {
    alertsDoc = emptyAlertsDoc();
    stateDoc = emptyStateDoc();
  } else {
    if (aRead.exists) {
      if (aRead.ok && validAlertsDoc(aRead.value)) alertsDoc = aRead.value;
      else {
        const bk = backupBadFile(alertsFile, now);
        if (!bk.ok) return { ok: false, error: 'BAD_LEDGER_BACKUP_FAILED' };
        alertsDoc = emptyAlertsDoc();
        ledgerLoadError = true;
        badParts.push('alerts_bad');
      }
    } else {
      alertsDoc = emptyAlertsDoc();
      ledgerLoadError = true;
      badParts.push('alerts_missing');
    }
    if (sRead.exists) {
      if (sRead.ok && validStateDoc(sRead.value)) stateDoc = sRead.value;
      else {
        const bk = backupBadFile(stateFile, now);
        if (!bk.ok) return { ok: false, error: 'BAD_LEDGER_BACKUP_FAILED' };
        stateDoc = emptyStateDoc();
        ledgerLoadError = true;
        badParts.push('state_bad');
      }
    } else {
      stateDoc = emptyStateDoc();
      ledgerLoadError = true;
      badParts.push('state_missing');
    }
  }

  const existingAlerts = Array.isArray(alertsDoc.alerts) ? alertsDoc.alerts : [];
  const existingOpen = existingAlerts.filter(a => a && a.status === 'open');
  const includeSlow = o.includeSlow !== false;
  const collectorNames = includeSlow
    ? [...collectors.FAST_COLLECTORS, ...collectors.SLOW_COLLECTORS]
    : [...collectors.FAST_COLLECTORS];
  const budget = Number.isFinite(Number(o.collectorBudgetMs)) ? Number(o.collectorBudgetMs) : 5000;

  const ctx = {
    now,
    dirs,
    healthDir,
    existingAlerts: existingOpen,
  };
  for (const k of ['channelSnapshot', 'arrivalSnapshot', 'writeFailures', 'aggregateRecent']) {
    if (Object.prototype.hasOwnProperty.call(o, k)) ctx[k] = o[k];
  }

  const stateDraft = {
    lastSkip: stateDoc && stateDoc.lastSkip ? JSON.parse(JSON.stringify(stateDoc.lastSkip)) : { valuation: {} },
    overflowCounts: stateDoc && stateDoc.overflowCounts ? JSON.parse(JSON.stringify(stateDoc.overflowCounts)) : {},
    cleanup: stateDoc && stateDoc.cleanup ? JSON.parse(JSON.stringify(stateDoc.cleanup)) : { at: null, removedCount: 0, remaining: 0 },
  };
  if (!stateDraft.lastSkip || typeof stateDraft.lastSkip !== 'object') stateDraft.lastSkip = { valuation: {} };
  if (!stateDraft.lastSkip.valuation || typeof stateDraft.lastSkip.valuation !== 'object') stateDraft.lastSkip.valuation = {};

  const stateCollectors = {};
  const observations = [];
  const resolvedIdsGlobal = [];
  const failedCollectors = new Set();
  const succeededCollectors = new Set();
  const overrides = o.collectors && typeof o.collectors === 'object' ? o.collectors : {};

  // 2) 逐个采集器 try/catch + 预算；异常只生成 collector:<name>，不恢复其旧业务告警
  for (const name of collectorNames) {
    const startMs = Date.now();
    let result = null;
    let errText = null;
    try {
      const fn = typeof overrides[name] === 'function' ? overrides[name] : null;
      result = fn ? fn(ctx) : collectors.run(name, ctx);
      if (result && typeof result.then === 'function') throw new Error('ASYNC_COLLECTOR_UNSUPPORTED');
      if (!result || result.ok !== true || !Array.isArray(result.observations) || !Array.isArray(result.resolvedIds)) {
        throw new Error('INVALID_COLLECTOR_RESULT');
      }
      const elapsed = Date.now() - startMs;
      if (elapsed > budget) throw new Error('COLLECTOR_TIMEOUT');
      for (const ob of result.observations) {
        if (!ob || typeof ob.id !== 'string' || !ob.id) throw new Error('INVALID_OBSERVATION');
      }
    } catch (e) {
      errText = sanitizeError(e);
    }
    const ms = Date.now() - startMs;
    if (errText != null) {
      failedCollectors.add(name);
      stateCollectors[name] = { ok: false, at: nowIso, ms, error: errText, emitted: 1 };
      observations.push({
        id: 'collector:' + name,
        category: 'collector',
        source: 'collector',
        severity: 'medium',
        title: `采集器 ${name} 执行失败`,
        detail: `${name} 本轮未完成权威观测：${errText}；该来源旧告警保留`,
        meta: { collector: name, error: errText },
      });
      continue;
    }
    succeededCollectors.add(name);
    stateCollectors[name] = { ok: true, at: nowIso, ms, error: null, emitted: result.observations.length };
    const allowed = COLLECTOR_PREFIXES[name] || [];
    const localResolved = new Set();
    for (const rid of result.resolvedIds) {
      if (typeof rid !== 'string' || !rid) continue;
      if (!allowed.some(p => rid.startsWith(p))) continue; // 只允许恢复本采集器负责的子范围
      localResolved.add(rid);
      resolvedIdsGlobal.push(rid);
    }
    // collector 自检成功 → 可清自己的 collector:<name>；不代表业务旧告警被清
    resolvedIdsGlobal.push('collector:' + name);
    for (const ob of result.observations) {
      observations.push({
        id: ob.id,
        category: ob.category,
        source: ob.source,
        severity: ob.severity,
        title: ob.title,
        detail: ob.detail,
        firstSeenAt: validIso(ob.firstSeenAt) || undefined,
        meta: ob.meta,
      });
    }
    if (result.statePatch) mergeStatePatch(stateDraft, result.statePatch);
  }

  // ledger_load 自检
  let ledgerLoadActive = false;
  if (ledgerLoadError) {
    ledgerLoadActive = true;
    observations.push({
      id: 'collector:ledger_load',
      category: 'collector',
      source: 'collector',
      severity: 'medium',
      title: '台账损坏或半初始化，已备份坏档并重建',
      detail: `检测到 ${badParts.join(',') || 'ledger'}；坏档已另存 .bad-<时间>，本轮以空台账继续`,
      meta: { parts: badParts },
    });
  } else {
    // 仅在读取正常时允许恢复旧 ledger_load 告警
    resolvedIdsGlobal.push('collector:ledger_load');
  }

  // 3) 合并 observations / resolvedIds（R1：失败采集器 observations 不会进入此阶段）
  const map = new Map();
  for (const raw of existingAlerts) {
    if (!raw || !raw.id) continue;
    const a = normalizeAlert(raw, nowIso);
    map.set(a.id, a);
  }
  const observedIds = new Set();
  const dedupObs = new Map();
  for (const ob of observations) {
    if (!ob || !ob.id) continue;
    dedupObs.set(ob.id, ob);
  }
  for (const ob of dedupObs.values()) {
    observedIds.add(ob.id);
    const prev = map.get(ob.id);
    const sev = SEVERITIES.has(ob.severity) ? ob.severity : 'medium';
    const cat = CATEGORY_SET.has(ob.category) ? ob.category : 'collector';
    const obsFirst = validIso(ob.firstSeenAt);
    if (prev) {
      const wasResolved = prev.status === 'resolved';
      const firstSeen = prev.firstSeenAt && validIso(prev.firstSeenAt) ? prev.firstSeenAt : (obsFirst || nowIso);
      map.set(ob.id, {
        id: ob.id,
        category: cat,
        source: truncateStr(ob.source || prev.source || '', 80),
        severity: sev,
        status: 'open',
        title: sanitizeText(ob.title || prev.title || ob.id, 120),
        detail: sanitizeText(ob.detail || '', 500),
        firstSeenAt: firstSeen,
        lastSeenAt: nowIso,
        resolvedAt: null,
        reopenedCount: wasResolved ? (Number(prev.reopenedCount) || 0) + 1 : (Number(prev.reopenedCount) || 0),
        meta: sanitizeMetaValue(ob.meta && typeof ob.meta === 'object' ? ob.meta : (prev.meta || {})),
      });
    } else {
      map.set(ob.id, {
        id: ob.id,
        category: cat,
        source: truncateStr(ob.source || '', 80),
        severity: sev,
        status: 'open',
        title: sanitizeText(ob.title || ob.id, 120),
        detail: sanitizeText(ob.detail || '', 500),
        firstSeenAt: obsFirst || nowIso,
        lastSeenAt: nowIso,
        resolvedAt: null,
        reopenedCount: 0,
        meta: sanitizeMetaValue(ob.meta && typeof ob.meta === 'object' ? ob.meta : {}),
      });
    }
  }
  for (const rid of resolvedIdsGlobal) {
    if (observedIds.has(rid)) continue; // 观察到的告警不得被同轮解析
    const prev = map.get(rid);
    if (!prev || prev.status !== 'open') continue;
    prev.status = 'resolved';
    prev.resolvedAt = nowIso;
    prev.lastSeenAt = nowIso;
  }
  let alerts = [...map.values()];

  // 4) resolved 满 30 天清理（open 永不清）；清理前把计数写入 state.cleanup
  const cleanupCutoff = now - RESOLVED_RETENTION_MS;
  let removedByAge = 0;
  alerts = alerts.filter(a => {
    if (a.status !== 'resolved') return true;
    const ts = Date.parse(a.resolvedAt || a.lastSeenAt || 0);
    if (Number.isFinite(ts) && ts <= cleanupCutoff) {
      removedByAge++;
      return false;
    }
    return true;
  });
  stateDraft.cleanup = Object.assign({}, stateDraft.cleanup || {}, {
    at: nowIso,
    removedCount: removedByAge,
    remaining: alerts.length,
  });

  // 5) 容量上限：open > MAX_OPEN_TOTAL 按 category 聚合 <category>:overflow
  alerts = applyOverflow(alerts, nowIso, stateDraft, now);

  // 6) 测试注入：重入锁在 _duringRun 内再次调用 runOnce 时应返回 skipped 且不并发写
  if (typeof o._duringRun === 'function') o._duringRun();
  if (_pendingSkip) {
    stateDraft.lastReentrySkip = _pendingSkip;
    _pendingSkip = null;
  }

  const lastSlowRunAt = includeSlow ? nowIso : (stateDoc.lastSlowRunAt || null);
  // 7) 文件 2MB 上限：只清最旧 resolved，不动 open；登记 state
  const capped = enforceFileCap(alerts, nowIso, lastSlowRunAt, stateDraft, now);
  alerts = capped.alerts;
  let doc = capped.doc;
  if (stateDraft.cleanup) stateDraft.cleanup.remaining = alerts.length;

  const oldState = stateDoc && typeof stateDoc === 'object' ? stateDoc : {};
  const stateOut = Object.assign({}, oldState, {
    version: 1,
    lastRunAt: nowIso,
    lastSlowRunAt,
    collectors: Object.assign({}, oldState.collectors || {}, stateCollectors),
    lastSkip: stateDraft.lastSkip,
    cleanup: stateDraft.cleanup,
    overflowCounts: stateDraft.overflowCounts || {},
  });
  for (const k of ['cacheScan', 'sourceHealthScan', 'valuationScan', 'requestScan', 'globalErrorScan', 'fileCap', 'lastReentrySkip']) {
    if (stateDraft[k] !== undefined) stateOut[k] = stateDraft[k];
  }

  // 8) 先原子写 alerts，成功后再写 state；任一 rename 失败保留旧档、不直接覆写
  const writeAlerts = atomicWriteJson(alertsFile, doc, { _renameSync: o._renameSync });
  if (!writeAlerts.ok) {
    return { ok: false, error: writeAlerts.error, stage: 'alerts_write' };
  }
  const writeState = atomicWriteJson(stateFile, stateOut, { _renameSync: o._renameSync });
  if (!writeState.ok) {
    return { ok: false, error: writeState.error, stage: 'state_write' };
  }

  // 9) 重读确认两文件一致可读后才发布 checked:true
  const checkA = readFileForRun(alertsFile);
  const checkS = readFileForRun(stateFile);
  if (!checkA.ok || !validAlertsDoc(checkA.value) || !checkS.ok || !validStateDoc(checkS.value)
      || String(checkA.value.lastRunAt || '') !== String(checkS.value.lastRunAt || '')) {
    return { ok: false, error: 'LEDGER_VERIFY_FAILED', stage: 'verify' };
  }

  const counts = computeCounts(checkA.value.alerts);
  return {
    ok: true,
    checked: true,
    skipped: false,
    updatedAt: doc.updatedAt,
    lastRunAt: doc.lastRunAt,
    lastSlowRunAt: doc.lastSlowRunAt,
    alerts: doc.alerts,
    state: stateOut,
    counts,
    collectors: stateCollectors,
    removedByAge,
    fileCapRemoved: capped.removedCount,
  };
}

/**
 * 单进程串行入口：若上一轮尚未完成，直接跳过（不并发写台账）；外层轮次会把跳过记录写入 state.lastReentrySkip。
 */
function runOnce(opts) {
  const o = opts || {};
  if (_running) {
    _pendingSkip = {
      at: new Date(nowOf(o)).toISOString(),
      reason: 'RUN_IN_PROGRESS',
      count: (_pendingSkip && _pendingSkip.count ? _pendingSkip.count : 0) + 1,
    };
    return { ok: true, skipped: true, reason: 'RUN_IN_PROGRESS' };
  }
  _running = true;
  try {
    return runOnceInner(o);
  } catch (e) {
    return { ok: false, error: sanitizeError(e) };
  } finally {
    _running = false;
  }
}

function computeCounts(alerts) {
  const counts = zeroCounts();
  for (const a of (alerts || [])) {
    if (!a) continue;
    if (a.status === 'open') {
      counts.open++;
      if (SEVERITIES.has(a.severity)) counts[a.severity]++;
      const c = a.category || 'collector';
      counts.byCategory[c] = (counts.byCategory[c] || 0) + 1;
    } else if (a.status === 'resolved') {
      counts.resolvedRecent++;
    }
  }
  return counts;
}

function parseQuery(query) {
  const q = query && typeof query === 'object' ? query : {};
  const get = k => (Object.prototype.hasOwnProperty.call(q, k) ? q[k] : undefined);
  const statusRaw = get('status');
  let status = 'open';
  if (statusRaw !== undefined) {
    if (!['open', 'resolved', 'all'].includes(String(statusRaw))) return { error: 'INVALID_STATUS' };
    status = String(statusRaw);
  } else if (String(get('include_resolved')) === '1') {
    status = 'all';
  }
  const categoryRaw = get('category');
  let category = null;
  if (categoryRaw !== undefined) {
    category = String(categoryRaw);
    if (!CATEGORY_SET.has(category)) return { error: 'INVALID_CATEGORY' };
  }
  const severityRaw = get('severity');
  let severity = null;
  if (severityRaw !== undefined) {
    severity = String(severityRaw);
    if (!SEVERITIES.has(severity)) return { error: 'INVALID_SEVERITY' };
  }
  const limitRaw = get('limit');
  let limit = 100;
  if (limitRaw !== undefined) {
    const s = String(limitRaw);
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      limit = Math.min(500, Math.max(1, n));
    } else {
      limit = 100; // 非整数 → 默认 100（规则写死）
    }
  }
  return { status, category, severity, limit };
}

function prepareAlertForApi(a) {
  return {
    id: a.id,
    category: a.category,
    source: a.source,
    severity: a.severity,
    status: a.status,
    title: sanitizeText(a.title, 120),
    detail: sanitizeText(a.detail, 500),
    firstSeenAt: a.firstSeenAt || null,
    lastSeenAt: a.lastSeenAt || null,
    resolvedAt: a.resolvedAt || null,
    reopenedCount: Number(a.reopenedCount) || 0,
    meta: sanitizeMetaValue(a.meta && typeof a.meta === 'object' ? a.meta : {}),
  };
}

/**
 * GET /api/health/alerts 的只读实现：不写盘、不触发采集；返回 {status, body}。
 * 首次两文件都缺 → 200 checked:false 空态；仅一只存在/坏/版本不符/lastRunAt 不一致 → 500 LEDGER_READ_FAILED。
 */
function getAlertsForApi(opts) {
  const o = opts || {};
  const healthDir = healthDirOf(o);
  const parsed = parseQuery(o.query);
  if (parsed.error) return { status: 400, body: { ok: false, error: parsed.error } };
  const alertsFile = path.join(healthDir, 'alerts.json');
  const stateFile = path.join(healthDir, 'state.json');
  const a = readFileForRun(alertsFile);
  const s = readFileForRun(stateFile);

  if (!a.exists && !s.exists) {
    return {
      status: 200,
      body: {
        ok: true,
        checked: false,
        counts: zeroCounts(),
        alertCount: 0,
        alerts: [],
        note: '首轮巡检尚未完成',
      },
    };
  }
  if (!a.exists || !s.exists || !a.ok || !s.ok || !validAlertsDoc(a.value) || !validStateDoc(s.value)) {
    return { status: 500, body: { ok: false, error: 'LEDGER_READ_FAILED' } };
  }
  const doc = a.value;
  const state = s.value;
  if (String(doc.lastRunAt || '') !== String(state.lastRunAt || '')) {
    return { status: 500, body: { ok: false, error: 'LEDGER_READ_FAILED' } };
  }
  const counts = computeCounts(doc.alerts);
  let filtered = doc.alerts.filter(x => x && typeof x === 'object');
  if (parsed.status !== 'all') filtered = filtered.filter(x => x.status === parsed.status);
  if (parsed.category) filtered = filtered.filter(x => x.category === parsed.category);
  if (parsed.severity) filtered = filtered.filter(x => x.severity === parsed.severity);
  const outAlerts = filtered.slice(0, parsed.limit).map(prepareAlertForApi);
  const body = {
    ok: true,
    updatedAt: doc.updatedAt || null,
    lastRunAt: doc.lastRunAt || null,
    lastSlowRunAt: doc.lastSlowRunAt || null,
    counts,
    alertCount: doc.alerts.length,
    alerts: outAlerts,
    checked: true,
  };
  if (state.lastSkip) body.lastSkip = state.lastSkip;
  return { status: 200, body };
}

module.exports = {
  CATEGORIES,
  MAX_OPEN_TOTAL,
  MAX_FILE_BYTES,
  RESOLVED_RETENTION_DAYS,
  DEFAULT_HEALTH_DIR,
  atomicWriteJson,
  runOnce,
  getAlertsForApi,
  computeCounts,
  parseQuery,
  _private: { applyOverflow, defaultDirs, healthDirOf, readFileForRun },
};