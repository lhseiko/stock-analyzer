'use strict';

/**
 * 第161条：WB 阅卷 JSON 落盘后的服务端自动提交 watcher。
 *
 * 边界：
 * - 只读取授权阅卷方已写出的 wb-review*.json，不生成/改写 decision、comment、reviewedAt；
 * - 只有 grant.autoSubmit === true 且全局开关未关闭时才调用提交服务；
 * - 已提交 import 幂等跳过，不重复消耗 grant；
 * - 不创建 Windows 计划任务/服务/启动项，只随用户自有 3005 进程轮询，停机后下次补扫。
 */

const fs = require('fs');
const path = require('path');
const E161 = require('./examEmergency');
const { submitEmergencyReview } = require('./examEmergencyReviewSubmit');

const REVIEW_FILE_RE = /^wb-review.*\.json$/i;
const DEFAULT_REVIEWERS = Object.freeze(['WorkBuddy']);
const STABLE_MS = 1500;
const RETRY_DELAY_MS = 10_000;
const BLOCKED_RETRY_MS = 5 * 60_000;

const HARD_BLOCK_CODES = new Set([
  'USAGE',
  'EMERGENCY_GRANT_EXPIRED',
  'EMERGENCY_GRANT_SCOPE_MISMATCH',
  'EMERGENCY_REVIEWER_NOT_ALLOWED',
  'EMERGENCY_GRANT_QUOTA_EXCEEDED',
  'SELF_REVIEW_FORBIDDEN',
  'REVIEWER_IDENTITY_INVALID',
  'REVIEWER_NOT_ALLOWED_FOR_MODE',
  'EXAM_SCOPE_MISMATCH',
  'VALIDATION_FAILED',
  'NO_NORMALIZED_ANSWER',
  'CANDIDATE_CONFLICT',
  'CANDIDATE_WRITE_FAILED',
  'REVIEW_JSON_INVALID',
  'REVIEW_FIELDS_MISSING',
  'AUTO_REVIEWER_NOT_ALLOWED',
]);

function isReviewSourceFile(name) {
  return REVIEW_FILE_RE.test(name)
    && !name.endsWith('.tmp')
    && !/\.template\.json$/i.test(name)
    && !name.startsWith('rev_');
}

function reviewKey(packageId, name) {
  return `${packageId}/${name}`;
}

function writeMonitorStatusFile(file, state) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch (_) {
    // 状态落盘失败不能影响提交主链路；内存状态和 HTTP 仍可读。
  }
}

function outcomeBase({ packageId, file, key, stat, hash }) {
  return {
    packageId,
    file,
    key,
    size: stat ? stat.size : null,
    mtimeMs: stat ? stat.mtimeMs : null,
    reviewSha256: hash || null,
    at: new Date().toISOString(),
  };
}

function classifyError(code) {
  return HARD_BLOCK_CODES.has(code) ? 'blocked' : 'retry';
}

function reviewerAllowed(reply, grant, allowedReviewers) {
  const normalized = E161.normalizeActor(reply.reviewer);
  if (!normalized) return false;
  const grantPool = Array.isArray(grant && grant.autoSubmitReviewerPool) && grant.autoSubmitReviewerPool.length
    ? grant.autoSubmitReviewerPool
    : allowedReviewers;
  return (grantPool || DEFAULT_REVIEWERS).some((x) => E161.normalizeActor(x) === normalized);
}

function processReviewFile({ store, root, packageId, name, full, stat, hash, fileState, options = {} }) {
  const key = reviewKey(packageId, name);
  const base = outcomeBase({ packageId, file: name, key, stat, hash });
  const now = options.now ? new Date(options.now).getTime() : Date.now();

  let reply;
  try {
    reply = JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch (e) {
    return {
      ...base,
      status: 'blocked',
      code: 'REVIEW_JSON_INVALID',
      message: e.message,
      attempts: (fileState.attempts || 0) + 1,
      nextRetryAt: new Date(now + BLOCKED_RETRY_MS).toISOString(),
    };
  }

  if (!reply || !reply.packageId || !reply.importId || !reply.grantId || !reply.reviewer ||
      !['pass', 'reject'].includes(String(reply.decision || '').toLowerCase())) {
    return {
      ...base,
      status: 'blocked',
      code: 'REVIEW_FIELDS_MISSING',
      message: 'review JSON 必须包含 packageId/importId/grantId/reviewer/decision(pass|reject)',
      attempts: (fileState.attempts || 0) + 1,
      nextRetryAt: new Date(now + BLOCKED_RETRY_MS).toISOString(),
    };
  }

  if (reply.packageId !== packageId) {
    return {
      ...base,
      status: 'blocked',
      code: 'PACKAGE_SCOPE_MISMATCH',
      message: `文件位于 ${packageId}/reviews，但 packageId=${reply.packageId}`,
      attempts: (fileState.attempts || 0) + 1,
      nextRetryAt: new Date(now + BLOCKED_RETRY_MS).toISOString(),
    };
  }

  let pkg;
  try {
    pkg = store.getPackage(packageId);
  } catch (e) {
    const status = classifyError(e.code);
    return {
      ...base,
      status,
      code: e.code || 'PACKAGE_NOT_FOUND',
      message: e.message,
      attempts: (fileState.attempts || 0) + 1,
      nextRetryAt: new Date(now + (status === 'blocked' ? BLOCKED_RETRY_MS : RETRY_DELAY_MS)).toISOString(),
    };
  }

  const record = pkg.imports.find((x) => x.importId === reply.importId);
  if (!record) {
    return {
      ...base,
      status: 'retry',
      code: 'IMPORT_NOT_FOUND',
      message: '答案导入记录尚未出现，等待 inbox 桥或导入器完成',
      attempts: (fileState.attempts || 0) + 1,
      nextRetryAt: new Date(now + RETRY_DELAY_MS).toISOString(),
    };
  }

  if (record.emergencyReview) {
    return {
      ...base,
      status: 'idempotent',
      code: 'ALREADY_SUBMITTED',
      reviewId: record.emergencyReview.reviewId,
      candidateFeedId: record.emergencyReview.candidateFeedId || null,
      grantId: record.emergencyReview.grantId || reply.grantId,
    };
  }

  const grant = store.getGrant(reply.grantId);
  if (!grant) {
    return {
      ...base,
      status: 'retry',
      code: 'EMERGENCY_GRANT_MISSING',
      message: 'grant 尚未落盘；若已撤销或 ID 错误，文件不会被自动提交',
      attempts: (fileState.attempts || 0) + 1,
      nextRetryAt: new Date(now + RETRY_DELAY_MS).toISOString(),
    };
  }

  if (grant.autoSubmit !== true) {
    return {
      ...base,
      status: 'skipped',
      code: 'AUTO_SUBMIT_NOT_ENABLED',
      grantId: grant.grantId,
      message: 'grant.autoSubmit 未显式开启；保留人工 CLI 提交路径，watcher 不消耗授权次数',
    };
  }

  if (!reviewerAllowed(reply, grant, options.allowedReviewers)) {
    return {
      ...base,
      status: 'blocked',
      code: 'AUTO_REVIEWER_NOT_ALLOWED',
      grantId: grant.grantId,
      message: `自动提交 reviewer 不在允许池：${reply.reviewer}`,
      attempts: (fileState.attempts || 0) + 1,
      nextRetryAt: new Date(now + BLOCKED_RETRY_MS).toISOString(),
    };
  }

  try {
    const result = submitEmergencyReview({
      root,
      store,
      reply,
      collectDate: options.collectDate,
      submittedBy: options.submittedBy || 'review_watcher',
    });
    if (result.idempotentReplay) {
      return {
        ...base,
        status: 'idempotent',
        code: 'IDEMPOTENT_REPLAY',
        reviewId: result.review && result.review.reviewId,
        candidateFeedId: result.review && result.review.candidateFeedId,
        grantId: result.grantId,
      };
    }
    return {
      ...base,
      status: 'submitted',
      code: null,
      reviewId: result.review && result.review.reviewId,
      candidateFeedId: result.review && result.review.candidate && result.review.candidate.feedId,
      candidateFile: result.review && result.review.candidate && result.review.candidate.file,
      grantId: result.grantId,
      examId: result.examId,
      decision: result.review && result.review.decision,
    };
  } catch (e) {
    const code = e.code || 'REVIEW_SUBMIT_FAILED';
    const status = classifyError(code);
    return {
      ...base,
      status,
      code,
      message: e.message,
      errors: e.errors || undefined,
      attempts: (fileState.attempts || 0) + 1,
      nextRetryAt: new Date(now + (status === 'blocked' ? BLOCKED_RETRY_MS : RETRY_DELAY_MS)).toISOString(),
    };
  }
}

/**
 * 扫描一次 reviews 目录。fileStates 用于跨扫描保存 hash/attempt/nextRetry；
 * 不传时仅按文件 mtime 稳定性处理，适合一次性脚本/测试。
 */
async function scanReviewFiles(options = {}) {
  const root = options.root ? path.resolve(options.root) : path.resolve(__dirname, '..');
  const store = options.store || new E161.EmergencyStore({ root });
  const stableMs = Math.max(0, Number(options.stableMs ?? STABLE_MS));
  const now = options.now ? new Date(options.now).getTime() : Date.now();
  const fileStates = options.fileStates || {};
  const onlyPackages = Array.isArray(options.packageIds) && options.packageIds.length
    ? new Set(options.packageIds)
    : null;

  const results = [];
  if (!fs.existsSync(store.base)) {
    return { ok: true, results, counts: emptyCounts() };
  }

  for (const packageId of fs.readdirSync(store.base).sort()) {
    if (packageId === 'events' || packageId.startsWith('.') || !fs.statSync(path.join(store.base, packageId)).isDirectory()) continue;
    if (onlyPackages && !onlyPackages.has(packageId)) continue;
    const reviewDir = path.join(store.base, packageId, 'reviews');
    if (!fs.existsSync(reviewDir) || !fs.statSync(reviewDir).isDirectory()) continue;

    for (const name of fs.readdirSync(reviewDir).sort()) {
      const full = path.join(reviewDir, name);
      if (!fs.statSync(full).isFile() || !isReviewSourceFile(name)) continue;
      const stat = fs.statSync(full);
      const content = fs.readFileSync(full);
      const hash = E161.sha256Text(content);
      const key = reviewKey(packageId, name);
      const prev = fileStates[key] || {};

      if (prev.reviewSha256 !== hash) {
        fileStates[key] = {
          reviewSha256: hash,
          firstSeenAt: new Date(now).toISOString(),
          attempts: 0,
        };
      }
      const fileState = fileStates[key];
      const ageMs = now - stat.mtimeMs;
      if (!options.force && ageMs < stableMs) {
        results.push({
          ...outcomeBase({ packageId, file: name, key, stat, hash }),
          status: 'waiting_stable',
          code: 'FILE_NOT_STABLE',
          ageMs,
          stableMs,
        });
        continue;
      }

      if (!options.force && fileState.nextRetryAt && Date.parse(fileState.nextRetryAt) > now) {
        results.push({
          ...outcomeBase({ packageId, file: name, key, stat, hash }),
          status: 'waiting_retry',
          code: fileState.lastErrorCode || 'BACKOFF',
          nextRetryAt: fileState.nextRetryAt,
        });
        continue;
      }

      const previousStatus = fileState.lastStatus || null;
      const outcome = processReviewFile({
        store,
        root,
        packageId,
        name,
        full,
        stat,
        hash,
        fileState,
        options,
      });
      outcome.transition = previousStatus !== outcome.status;

      fileStates[key] = {
        ...fileState,
        packageId,
        file: name,
        key,
        reviewSha256: hash,
        firstSeenAt: fileState.firstSeenAt || new Date(now).toISOString(),
        lastAttemptAt: new Date(now).toISOString(),
        lastStatus: outcome.status,
        lastErrorCode: outcome.code || null,
        lastMessage: outcome.message || null,
        nextRetryAt: outcome.nextRetryAt || null,
        attempts: outcome.attempts || fileState.attempts || 0,
        reviewId: outcome.reviewId || null,
        candidateFeedId: outcome.candidateFeedId || null,
        grantId: outcome.grantId || null,
      };
      results.push(outcome);
    }
  }

  return { ok: true, results, counts: summarizeResults(results), at: new Date(now).toISOString() };
}

function emptyCounts() {
  return {
    files: 0,
    submitted: 0,
    idempotent: 0,
    skipped: 0,
    blocked: 0,
    retry: 0,
    waiting: 0,
  };
}

function summarizeResults(results) {
  const counts = emptyCounts();
  counts.files = results.length;
  for (const r of results) {
    if (r.status === 'submitted') counts.submitted += 1;
    else if (r.status === 'idempotent') counts.idempotent += 1;
    else if (r.status === 'skipped') counts.skipped += 1;
    else if (r.status === 'blocked') counts.blocked += 1;
    else if (r.status === 'retry') counts.retry += 1;
    else if (String(r.status).startsWith('waiting')) counts.waiting += 1;
  }
  return counts;
}

function createReviewMonitor(opts = {}) {
  const root = opts.root ? path.resolve(opts.root) : path.resolve(__dirname, '..');
  const store = opts.store || new E161.EmergencyStore({ root });
  const intervalMs = Math.max(1000, Number(opts.intervalMs || 5000));
  const heartbeatMs = Math.max(1000, Number(opts.heartbeatMs || 10000));
  const stableMs = opts.stableMs === undefined ? STABLE_MS : Number(opts.stableMs);
  const statusFile = opts.statusFile === false
    ? null
    : (opts.statusFile || path.join(store.base, 'review-watcher.status.json'));

  let timer = null;
  let scanInFlight = false;
  const state = {
    schemaVersion: 'r161-review-monitor-v1',
    mode: 'resident_review_polling',
    active: false,
    scanInFlight: false,
    root,
    intervalMs,
    heartbeatMs,
    stableMs,
    autoSubmitGrantRequired: true,
    allowedReviewers: opts.allowedReviewers || DEFAULT_REVIEWERS,
    startedAt: null,
    stoppedAt: null,
    lastScanAt: null,
    lastSuccessAt: null,
    lastErrorAt: null,
    lastError: null,
    consecutiveErrors: 0,
    totals: {
      scans: 0,
      submitted: 0,
      idempotent: 0,
      skipped: 0,
      blocked: 0,
      retry: 0,
      errors: 0,
    },
    lastSummary: null,
    files: {},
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

  function getStatus() {
    return JSON.parse(JSON.stringify(state));
  }

  async function scanNow(scanOpts = {}) {
    if (scanInFlight) return { ok: true, skipped: 'SCAN_IN_FLIGHT', watcher: getStatus() };
    scanInFlight = true;
    state.scanInFlight = true;
    state.lastScanAt = new Date().toISOString();
    state.totals.scans += 1;
    try {
      const result = await scanReviewFiles({
        store,
        root,
        packageIds: opts.packageIds,
        allowedReviewers: opts.allowedReviewers,
        collectDate: opts.collectDate,
        stableMs,
        fileStates: state.files,
        force: scanOpts.force === true,
      });
      state.lastSuccessAt = result.at;
      state.lastError = null;
      state.lastErrorAt = null;
      state.consecutiveErrors = 0;
      state.lastSummary = { at: result.at, counts: result.counts };
      // totals 只累计状态跃迁，避免每 5 秒把同一批稳定幂等文件重复累加成“提交了几百次”。
      const transitionCounts = summarizeResults(result.results.filter((r) => r.transition));
      state.totals.submitted += transitionCounts.submitted;
      state.totals.idempotent += transitionCounts.idempotent;
      state.totals.skipped += transitionCounts.skipped;
      state.totals.blocked += transitionCounts.blocked;
      state.totals.retry += transitionCounts.retry;

      const fresh = result.results.filter((r) => r.transition && ['submitted', 'blocked', 'retry'].includes(r.status));
      for (const r of fresh) {
        if (r.status === 'submitted') {
          pushEvent('review_submitted', {
            packageId: r.packageId, file: r.file, reviewId: r.reviewId,
            candidateFeedId: r.candidateFeedId, grantId: r.grantId, examId: r.examId,
          });
        } else if (r.status === 'blocked') {
          pushEvent('review_blocked', { packageId: r.packageId, file: r.file, code: r.code, message: r.message });
        } else {
          pushEvent('review_retry', { packageId: r.packageId, file: r.file, code: r.code });
        }
      }
      if (typeof opts.onResult === 'function') opts.onResult(result);
      persist();
      return { ...result, watcher: getStatus() };
    } catch (error) {
      const at = new Date().toISOString();
      state.lastErrorAt = at;
      state.lastError = { at, code: error.code || 'REVIEW_SCAN_ERROR', message: error.message };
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
  const monitor = createReviewMonitor(opts);
  monitor.start();
  return {
    stop: () => monitor.stop(),
    scanNow: (scanOpts) => monitor.scanNow(scanOpts),
    status: () => monitor.status(),
  };
}

module.exports = {
  REVIEW_FILE_RE,
  DEFAULT_REVIEWERS,
  isReviewSourceFile,
  summarizeResults,
  scanReviewFiles,
  createReviewMonitor,
  startWatcher,
};
