'use strict';
/**
 * 第 161 条 M-B 目录桥：轮询 exam/manual-transport/<pkg>/inbox。
 * 文件名前三位数字作为 fileNo（001-*.md）；重复内容由 EmergencyStore 幂等键去重。
 * 不移动用户原文件，只写 .import.json 侧车结果，避免误删证据。
 *
 * createInboxMonitor 是可挂到 3005 工作台进程内的常驻轮询器：
 * - 启动立即补扫一次（由定时器异步触发，不阻塞 listen 回调）；
 * - 只做自动导入，不自动阅卷、不自动写候选；
 * - 内存状态 + 重要变化落 inbox-watcher.status.json，便于 HTTP/外部 AI 核验；
 * - 不创建 Windows 计划任务、服务或启动项。
 */
const fs = require('fs');
const path = require('path');
const E161 = require('./examEmergency');

const DEFAULT_IDENTITY = Object.freeze({
  source: 'doubao_emergency',
  transport: 'M_B_DIR',
  takerPlatform: 'doubao_emergency',
  attestation: 'doubao_emergency_file',
});

function fileNoFromName(name) {
  const m = String(name).match(/^0*(\d{1,3})(?:[-_.].*)?\.(md|txt)$/i);
  return m ? Number(m[1]) : null;
}

function scanOnce(opts = {}) {
  const store = opts.store || new E161.EmergencyStore(opts.root ? { root: opts.root } : {});
  const base = store.base;
  if (!fs.existsSync(base)) return { ok: true, processed: [], skipped: [] };
  const processed = [];
  const skipped = [];
  const onlyPackages = Array.isArray(opts.packageIds) && opts.packageIds.length
    ? new Set(opts.packageIds)
    : null;
  for (const packageId of fs.readdirSync(base)) {
    if (packageId === 'events' || packageId.startsWith('.') || !fs.statSync(path.join(base, packageId)).isDirectory()) continue;
    if (onlyPackages && !onlyPackages.has(packageId)) continue;
    const inbox = path.join(base, packageId, 'inbox');
    if (!fs.existsSync(inbox) || !fs.statSync(inbox).isDirectory()) continue;
    let pkg;
    try { pkg = store.getPackage(packageId); } catch (_) { skipped.push({ packageId, reason: 'PACKAGE_NOT_FOUND' }); continue; }
    for (const name of fs.readdirSync(inbox)) {
      const full = path.join(inbox, name);
      if (!fs.statSync(full).isFile() || name.endsWith('.import.json')) continue;
      const fileNo = fileNoFromName(name);
      if (!fileNo || !pkg.files.some((f) => Number(f.fileNo) === fileNo)) {
        skipped.push({ packageId, file: name, reason: 'BAD_FILE_NAME_OR_NO_MATCHING_FILE' });
        continue;
      }
      const sidecar = full + '.import.json';
      const raw = fs.readFileSync(full, 'utf8');
      const result = store.ingestReply({
        packageId, fileNo, raw, sourceFileName: name,
        source: opts.source || DEFAULT_IDENTITY.source,
        transport: opts.transport || DEFAULT_IDENTITY.transport,
        takerPlatform: opts.takerPlatform || DEFAULT_IDENTITY.takerPlatform,
        attestation: opts.attestation || DEFAULT_IDENTITY.attestation,
      });
      const shouldWriteSidecar = !result.noop || !fs.existsSync(sidecar);
      if (shouldWriteSidecar) {
        fs.writeFileSync(sidecar, JSON.stringify({ scannedAt: new Date().toISOString(), file: name, ...result }, null, 2) + '\n', 'utf8');
      }
      const childRecords = Array.isArray(result.importRecords) ? result.importRecords : (result.importRecord ? [result.importRecord] : []);
      processed.push({
        packageId, fileNo, file: name, ok: result.ok, noop: !!result.noop,
        state: result.importRecord && result.importRecord.state,
        states: childRecords.map((r) => ({ examId: r.examIds && r.examIds[0], importId: r.importId, state: r.state })),
        importIds: childRecords.map((r) => r.importId),
        issues: result.issues || [],
      });
    }
  }
  return { ok: true, processed, skipped };
}

function summarizeScan(result) {
  const processed = Array.isArray(result.processed) ? result.processed : [];
  const skipped = Array.isArray(result.skipped) ? result.skipped : [];
  const fresh = processed.filter((x) => !x.noop);
  const states = fresh.flatMap((x) => Array.isArray(x.states) ? x.states : []);
  return {
    at: new Date().toISOString(),
    processedFiles: processed.length,
    freshFiles: fresh.length,
    noopFiles: processed.filter((x) => x.noop).length,
    acceptedFiles: fresh.filter((x) => x.ok !== false).length,
    needsRepairFiles: fresh.filter((x) => x.ok === false).length,
    skippedCount: skipped.length,
    packages: [...new Set(fresh.map((x) => x.packageId))],
    examStates: states,
    fresh: fresh.map((x) => ({
      packageId: x.packageId,
      file: x.file,
      ok: x.ok,
      state: x.state,
      states: x.states,
      issueCodes: (x.issues || []).map((i) => i.code).filter(Boolean),
    })),
    skipped,
  };
}

function skipKey(x) {
  return `${x.packageId || ''}\u0000${x.file || ''}\u0000${x.reason || ''}`;
}

function writeMonitorStatusFile(file, state) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch (_) {
    // 状态落盘失败不能影响 inbox 导入主链路；内存状态和 HTTP 仍可读。
  }
}

function createInboxMonitor(opts = {}) {
  const root = opts.root ? path.resolve(opts.root) : path.resolve(__dirname, '..');
  const store = opts.store || new E161.EmergencyStore({ root });
  const intervalMs = Math.max(500, Number(opts.intervalMs || 3000));
  const heartbeatMs = Math.max(1000, Number(opts.heartbeatMs || 10000));
  const statusFile = opts.statusFile === false
    ? null
    : (opts.statusFile || path.join(store.base, 'inbox-watcher.status.json'));
  const identity = {
    source: opts.source || DEFAULT_IDENTITY.source,
    transport: opts.transport || DEFAULT_IDENTITY.transport,
    takerPlatform: opts.takerPlatform || DEFAULT_IDENTITY.takerPlatform,
    attestation: opts.attestation || DEFAULT_IDENTITY.attestation,
  };

  let timer = null;
  let scanInFlight = false;
  const knownSkipped = new Set();
  const state = {
    schemaVersion: 'r161-inbox-monitor-v1',
    mode: 'resident_polling',
    active: false,
    scanInFlight: false,
    root,
    intervalMs,
    heartbeatMs,
    identity,
    startedAt: null,
    stoppedAt: null,
    lastScanAt: null,
    lastSuccessAt: null,
    lastErrorAt: null,
    lastError: null,
    consecutiveErrors: 0,
    totals: {
      scans: 0,
      processedFiles: 0,
      freshFiles: 0,
      acceptedFiles: 0,
      needsRepairFiles: 0,
      noopFiles: 0,
      skippedSeen: 0,
      skippedNew: 0,
      errors: 0,
    },
    lastSummary: null,
    recentEvents: [],
    statusFile,
  };

  function pushEvent(type, detail) {
    state.recentEvents.unshift({ at: new Date().toISOString(), type, ...(detail || {}) });
    if (state.recentEvents.length > 20) state.recentEvents.length = 20;
  }

  function persist() {
    state.lastPersistedAt = new Date().toISOString();
    writeMonitorStatusFile(statusFile, getStatus());
  }

  function heartbeatDue() {
    if (!state.lastPersistedAt) return true;
    const last = Date.parse(state.lastPersistedAt);
    return !Number.isFinite(last) || Date.now() - last >= heartbeatMs;
  }

  function getStatus() {
    return JSON.parse(JSON.stringify(state));
  }

  async function scanNow() {
    if (scanInFlight) {
      return { ok: true, skipped: 'SCAN_IN_FLIGHT', watcher: getStatus() };
    }
    scanInFlight = true;
    state.scanInFlight = true;
    state.lastScanAt = new Date().toISOString();
    state.totals.scans += 1;
    try {
      const result = scanOnce({
        store,
        packageIds: opts.packageIds,
        ...identity,
      });
      const summary = summarizeScan(result);
      state.lastSuccessAt = summary.at;
      state.lastError = null;
      state.lastErrorAt = null;
      state.consecutiveErrors = 0;
      state.lastSummary = summary;

      state.totals.processedFiles += summary.processedFiles;
      state.totals.freshFiles += summary.freshFiles;
      state.totals.acceptedFiles += summary.acceptedFiles;
      state.totals.needsRepairFiles += summary.needsRepairFiles;
      state.totals.noopFiles += summary.noopFiles;
      state.totals.skippedSeen += summary.skippedCount;

      const currentSkippedKeys = new Set((result.skipped || []).map(skipKey));
      const newSkipped = (result.skipped || []).filter((x) => {
        const k = skipKey(x);
        if (knownSkipped.has(k)) return false;
        knownSkipped.add(k);
        return true;
      });
      for (const k of [...knownSkipped]) {
        if (!currentSkippedKeys.has(k)) knownSkipped.delete(k);
      }
      state.totals.skippedNew += newSkipped.length;

      const important = summary.freshFiles > 0 || newSkipped.length > 0 || state.totals.scans === 1;
      if (summary.freshFiles > 0) {
        pushEvent('fresh_import', {
          freshFiles: summary.freshFiles,
          acceptedFiles: summary.acceptedFiles,
          needsRepairFiles: summary.needsRepairFiles,
          packages: summary.packages,
          examStates: summary.examStates,
        });
      }
      if (newSkipped.length > 0) {
        pushEvent('skipped_new', { skipped: newSkipped });
      }
      if (typeof opts.onResult === 'function') opts.onResult(result, summary);
      if (important || heartbeatDue()) persist();
      return { ok: true, ...result, summary, watcher: getStatus() };
    } catch (error) {
      const at = new Date().toISOString();
      state.lastErrorAt = at;
      state.lastError = { at, code: error.code || 'INBOX_SCAN_ERROR', message: error.message };
      state.consecutiveErrors += 1;
      state.totals.errors += 1;
      pushEvent('scan_error', state.lastError);
      persist();
      if (typeof opts.onError === 'function') opts.onError(error);
      return { ok: false, error: state.lastError, watcher: getStatus() };
    } finally {
      scanInFlight = false;
      state.scanInFlight = false;
    }
  }

  function tick() {
    Promise.resolve(scanNow()).catch(() => {});
  }

  function start() {
    if (state.active || timer) return getStatus();
    state.active = true;
    state.startedAt = new Date().toISOString();
    state.stoppedAt = null;
    pushEvent('started', { intervalMs, packageIds: opts.packageIds || null });
    persist();
    if (opts.immediate !== false) setImmediate(tick);
    timer = setInterval(tick, intervalMs);
    if (timer.unref && opts.unref !== false) timer.unref();
    return getStatus();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    state.active = false;
    state.stoppedAt = new Date().toISOString();
    pushEvent('stopped', {});
    persist();
    return getStatus();
  }

  return { start, stop, scanNow, status: getStatus };
}

function startWatcher(opts = {}) {
  const monitor = createInboxMonitor(opts);
  monitor.start();
  return {
    stop: () => monitor.stop(),
    scanNow: () => monitor.scanNow(),
    status: () => monitor.status(),
  };
}

module.exports = {
  DEFAULT_IDENTITY,
  fileNoFromName,
  scanOnce,
  summarizeScan,
  createInboxMonitor,
  startWatcher,
};
