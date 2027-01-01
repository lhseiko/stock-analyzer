'use strict';
/**
 * 第 157 条 C8：有界 catch-up pass（child_bounded_pass）。
 * - local_only：只做只读门检、短租约、只读枚举，不构造 transport、不发送、不 fetch；
 * - authorized：建卷/渲染 → POST /papers 幂等 → dispatchBatch（send_started 前落盘）→ fetchReply 一次
 *   → validateV17Answer → 阅卷/会审 → ingestValidatedFeed + 3005 受控 API 回填；
 * - send_started 之后异常只标 unknown_after_send，绝不重发；每任务记录有界 passSteps。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Auth = require('./examRunnerAuth');
const Ops = require('./examV17Ops');
const V = require('./examV17');
const EP = require('./examPlatforms');
const GB = require('./graderBridge');
const Bridge = require('./examV17IngestBridge');
const E161 = require('./examEmergency');
const EmergencyBreaker = require('./examEmergencyBreaker');
const F = require('./feedIngest');
const Render = require('./examPaperRenderV17');
const Spec = require('./examPaperSpecV17');
const Brief = require('./examPaperBriefV17');
const Mat = require('./examMaterialV17');
const CT = require('./cnTradingCalendar');
const Scheduler = require('./examRunnerScheduler');
const Api = require('./examRunnerApiClient');
const Factory = require('./examRunnerTransportFactory');
const { RunnerState } = require('./examRunnerState');
const { RunnerJournal } = require('./examRunnerJournal');
const { RunnerMetrics } = require('./examRunnerMetrics');
const { dispatchBatch } = require('../scripts/exam_runner');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const LOCK_TTL_MS = 300000;

function sha256Text(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }
/** 仅接受 158 起“材料已装配进卷面”的卷面；旧占位卷/薄模板卷一律不得复用发送。 */
function paperHasAttachedMaterials(markdown) {
  return /##\s*随附材料[\s\S]*?###\s*1\./.test(String(markdown || ''));
}
function bjDateStr(d) { return new Date(new Date(d).getTime() + 8 * 3600000).toISOString().slice(0, 10); }
function bjHm(d) { return new Date(new Date(d).getTime() + 8 * 3600000).toISOString().slice(11, 16); }
function bjIso(date, hm) { return date + 'T' + hm + ':00+08:00'; }
function tradingDaysBetween(fromDate, toDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fromDate || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(toDate || ''))) return 0;
  if (fromDate >= toDate) return 0;
  let n = 0, d = fromDate;
  try {
    for (let guard = 0; guard < 400; guard++) {
      const next = CT.nextTradingDay(d);
      if (!next || next <= d || next > toDate) break;
      n++;
      d = next;
    }
    return n;
  } catch (_) { return 0; }
}
function resolveFromRoot(root, p, fallback) { return path.isAbsolute(String(p || '')) ? p : path.resolve(root, p || fallback); }
function readJsonSafe(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } }
function err(code, extra) { return Object.assign({ ok: false, code, ...extra }, extra || {}); }

// 第 157 条：不经 graderMailbox 的受控内部阅卷通道（工作台内文件直连，不依赖邮箱/operatorId/SLA）
function internalReviewPaths(root) {
  const base = path.join(root, 'exam', 'run', 'internal-review');
  return { base, pending: path.join(base, 'pending'), replies: path.join(base, 'replies') };
}
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw e;
  }
}
function internalReviewRequestId(examId, attemptId) {
  return 'ir_' + sha256Text(examId + '|' + attemptId).slice(0, 16);
}
function writeInternalReviewRequest(root, req) {
  const paths = internalReviewPaths(root);
  const file = path.join(paths.pending, req.requestId + '.json');
  if (!fs.existsSync(file)) writeJsonAtomic(file, req);
  return file;
}
function readInternalReviewReply(root, requestId) {
  if (!requestId || !/^[A-Za-z0-9._-]+$/.test(String(requestId))) return null;
  const file = path.join(internalReviewPaths(root).replies, requestId + '.json');
  const raw = readJsonSafe(file);
  if (!raw || typeof raw !== 'object') return null;
  if (raw.requestId && raw.requestId !== requestId) return null;
  const decision = String(raw.decision || '').toLowerCase();
  if (decision !== 'pass' && decision !== 'reject') return null;
  const reviewer = String(raw.reviewer || '').trim();
  if (!reviewer || /^(operatorStub|stub-operator)$/i.test(reviewer)) return null;
  return {
    requestId,
    decision,
    reviewer,
    comment: String(raw.comment || '').slice(0, 2000),
    reviewedAt: String(raw.reviewedAt || new Date().toISOString()),
  };
}
function isDirectInternalReviewEnabled(cfg, testFake) {
  return !!(cfg && cfg.internalReview && cfg.internalReview.enabled === true)
    && !(cfg.graderMailbox && cfg.graderMailbox.authorized === true)
    && (!testFake || cfg.internalReview.allowTestFakeTransport === true);
}
function reviewObjectFromInternalReply(reply) {
  const emergencyMode = reply.reviewMode === 'emergency_single' || reply.mode === 'emergency_single';
  return {
    decision: reply.decision,
    reviewer: reply.reviewer,
    reviewedAt: reply.reviewedAt,
    ...(reply.comment ? { comment: reply.comment } : {}),
    mode: emergencyMode ? 'emergency_single' : 'direct_internal_review',
    reviewMode: emergencyMode ? 'emergency_single' : 'direct_internal_review',
    ...(reply.grantId ? { grantId: reply.grantId } : {}),
    ...(reply.eventId ? { eventId: reply.eventId } : {}),
    ...(reply.packageId ? { packageId: reply.packageId } : {}),
    ...(reply.transport ? { transport: reply.transport } : {}),
    ...(reply.transportSource ? { source: reply.transportSource } : {}),
    requestId: reply.requestId,
    reviewPass: reply.reviewPass === true || (!emergencyMode && reply.decision === 'pass'),
    serverDerived: reply.serverDerived === true,
  };
}

async function runBackfill(opts) {
  const { apiBase, examId, attemptId, platform, transportName, answerMeta, answerAttemptBody, v, review, paperForValidate, opDate, jlog, passId } = opts;
  let emergencyGrant = null;
  if (review && review.grantId) {
    try { emergencyGrant = new E161.EmergencyStore({ root: opts.root || DEFAULT_ROOT }).getGrant(review.grantId); } catch (_) { emergencyGrant = null; }
  }
  const ans1 = await Api.postAnswer(apiBase, Object.assign({}, answerMeta, { idempotencyKey: 'v17pass:answer:' + examId + ':' + attemptId }), { timeoutMs: 3000 });
  if (!ans1.ok) {
    const code = ans1.code || 'ANSWER_API_FAILED';
    jlog({ type: 'pass_step', passId, examId, step: 'backfill_answer', ok: false, code });
    return { ok: false, step: 'backfill_answer', code };
  }
  const ansId = (ans1.body && ans1.body.answerId) || answerMeta.answerId;
  const ans2 = await Api.postAnswerAttempt(apiBase, ansId, Object.assign({}, answerAttemptBody, { idempotencyKey: 'v17pass:answer-attempt:' + examId + ':' + attemptId }), { timeoutMs: 3000 });
  if (!ans2.ok) {
    const code = ans2.code || 'ANSWER_ATTEMPT_API_FAILED';
    jlog({ type: 'pass_step', passId, examId, step: 'backfill_answer_attempt', ok: false, code });
    return { ok: false, step: 'backfill_answer_attempt', code };
  }
  const att = await Api.postAttempt(apiBase, examId, {
    attemptId, state: 'submitted', platform, transport: transportName || platform,
    transportMetaDigest: v.transportMetaDigest, validationLevel: v.level,
    answerId: ansId, rawAnswerRef: answerAttemptBody.rawAnswerRef, formattedAnswerRef: answerAttemptBody.formattedAnswerRef,
    idempotencyKey: 'v17pass:attempt:' + examId + ':' + attemptId,
  }, { timeoutMs: 3000 });
  if (!att.ok) {
    const code = att.code || 'ATTEMPT_API_FAILED';
    jlog({ type: 'pass_step', passId, examId, step: 'backfill_attempt', ok: false, code });
    return { ok: false, step: 'backfill_attempt', code };
  }
  const ing = Bridge.ingestValidatedFeed({
    validation: v, review, paper: paperForValidate, takerPlatform: platform,
    validUntil: v.validUntil, collectDate: v.collectDate || opDate, ttlKind: v.ttl && v.ttl.kind || null,
    root: opts.root || DEFAULT_ROOT, emergencyGrant, attemptId,
    packageId: review && review.packageId, eventId: review && review.eventId,
    source: review && review.source, transport: review && review.transport,
  });
  if (!ing || ing.ok !== true) {
    const code = (ing && ing.code) || 'FEED_INGEST_FAILED';
    jlog({ type: 'pass_step', passId, examId, step: 'ingest_feed', ok: false, code });
    return { ok: false, step: 'ingest_feed', code };
  }
  const toChecking = await Api.postTransition(apiBase, examId, { to: '校验中', reason: 'runner_validated' }, { idempotencyKey: 'v17pass:transition-checking:' + examId });
  if (!toChecking.ok) {
    const code = toChecking.code || 'TRANSITION_CHECKING_FAILED';
    jlog({ type: 'pass_step', passId, examId, step: 'transition_checking', ok: false, code });
    return { ok: false, step: 'transition_checking', code };
  }
  const rev = await Api.postReview(apiBase, examId, { attemptId, review, idempotencyKey: 'v17pass:review:' + examId + ':' + attemptId }, { timeoutMs: 3000 });
  if (!rev.ok) {
    const code = rev.code || 'REVIEW_API_FAILED';
    jlog({ type: 'pass_step', passId, examId, step: 'backfill_review', ok: false, code });
    return { ok: false, step: 'backfill_review', code };
  }
  if (!(rev.body && rev.body.reviewPass === true)) {
    jlog({ type: 'pass_step', passId, examId, step: 'backfill_review', ok: false, code: 'REVIEW_NOT_PASSED' });
    return { ok: false, step: 'backfill_review', code: 'REVIEW_NOT_PASSED' };
  }
  return { ok: true };
}

function acquirePassLock(root, now, opts = {}) {
  const dir = path.join(root, 'exam', 'run');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '.runner.lock');
  const token = process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  const t = now ? new Date(now).getTime() : Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      const body = { pid: process.pid, token, startedAt: new Date(t).toISOString(), heartbeatAt: new Date(t).toISOString() };
      fs.writeSync(fd, JSON.stringify(body));
      fs.closeSync(fd);
      return { ok: true, file, token };
    } catch (e) {
      if (e.code !== 'EEXIST') return { ok: false, code: 'RUNNER_LOCK_FAILED', message: e.message };
    }
    let old = null;
    try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { old = null; }
    const hb = old ? new Date(old.heartbeatAt || old.startedAt || 0).getTime() : 0;
    const ttl = Number(opts.lockTtlMs || LOCK_TTL_MS);
    if (!old || !Number.isFinite(hb) || t - hb > ttl) {
      try { fs.unlinkSync(file); } catch (_) { /* ignore */ }
      continue;
    }
    return { ok: false, code: 'RUNNER_BUSY', holder: old.pid || null };
  }
  return { ok: false, code: 'RUNNER_BUSY' };
}
function releasePassLock(lock) {
  if (!lock || !lock.ok) return;
  try {
    const cur = JSON.parse(fs.readFileSync(lock.file, 'utf8'));
    if (cur && cur.token === lock.token) fs.unlinkSync(lock.file);
  } catch (_) { /* ignore */ }
}

function loadRulesDomains(root) {
  try {
    const r = readJsonSafe(path.join(root, 'config', 'exam-rules.json'));
    const d = r && r.sources && r.sources.defaultAllowedDomains;
    if (Array.isArray(d) && d.length) return d;
  } catch (_) { /* fallback */ }
  try {
    const r = readJsonSafe(path.join(DEFAULT_ROOT, 'config', 'exam-rules.json'));
    const d = r && r.sources && r.sources.defaultAllowedDomains;
    if (Array.isArray(d) && d.length) return d;
  } catch (_) { /* ignore */ }
  return [];
}

function readSchedulerReadOnly(root, cfg, now) {
  const file = Scheduler.schedulerStatePath(root, cfg);
  if (!fs.existsSync(file)) return { exists: false, overflow: null, replayPending: false, state: null };
  let st;
  try { st = Scheduler.readSchedulerState(file); } catch (e) { return { exists: true, corrupt: true, code: 'CATCH_UP_STATE_CORRUPT', overflow: null, replayPending: true }; }
  const overflow = st && st.overflow ? st.overflow : null;
  let replayPending = false;
  try {
    const p = Scheduler.pendingForState(st, cfg, now);
    replayPending = !!(p.boundary.length || p.preopen.length);
  } catch (_) { replayPending = true; }
  return { exists: true, overflow, replayPending, state: st };
}

function platformFromConversationUrl(url) {
  if (!url) return null;
  try {
    const host = new URL(String(url)).hostname.toLowerCase();
    if (host === 'chat.deepseek.com' || host.endsWith('.deepseek.com')) return 'deepseek';
    if (host === 'chatglm.cn' || host.endsWith('.chatglm.cn') || host === 'agentmore.chatglm.cn') return 'glm';
    if (host === 'www.qianwen.com' || host.endsWith('.qianwen.com')) return 'qwen';
    if (host === 'chatgpt.com' || host.endsWith('.chatgpt.com')) return 'chatgpt';
  } catch (_) { /* ignore bad url */ }
  return null;
}

function pickPlatform(descriptor, cfg, runnerState) {
  const meta = descriptor.meta || {};
  if (meta.takerPlatform) return String(meta.takerPlatform).toLowerCase();
  if (descriptor.platform) return String(descriptor.platform).toLowerCase();
  const rs = runnerState || descriptor.state || {};
  const convUrl = rs.conversationUrl || (rs.receipt && rs.receipt.conversationUrl) || null;
  const fromUrl = platformFromConversationUrl(convUrl);
  if (fromUrl) return fromUrl;
  const plats = Array.isArray(cfg.platforms) ? cfg.platforms : [];
  const enabled = plats.filter((p) => p && p.enabled === true && p.id).map((p) => String(p.id).toLowerCase());
  if (!enabled.length) return 'deepseek';
  if (enabled.length === 1) return enabled[0];
  // 已进入发送态但尚未留下会话 URL 的存量任务，保持原有首个启用平台，不中途改投避免丢线程。
  if (rs.sendStatus && ['sent', 'send_started', 'unknown_after_send', 'backfilled'].includes(rs.sendStatus)) return enabled[0];
  // 新任务按 examId 稳定分流到多个启用考生，同一任务每次重算结果一致。
  const h = sha256Text(String(descriptor.examId || ''));
  const idx = parseInt(h.slice(0, 8), 16) % enabled.length;
  return enabled[idx];
}

function resolveAccountKey({ descriptor, meta, rs, cfg, platform }) {
  const task = (descriptor && descriptor.task) || {};
  const platformCfg = Array.isArray(cfg && cfg.platforms)
    ? cfg.platforms.find((p) => p && p.id === platform) || {}
    : {};
  return descriptor.accountKey
    || meta.accountKey
    || descriptor.targetLane
    || meta.targetLane
    || task.accountKey
    || task.targetLane
    || (rs && rs.accountKey)
    || platformCfg.accountKey
    || platformCfg.profileId
    || platformCfg.lane
    || (cfg && cfg.accountKey)
    || null;
}

function resolveBreakerThreshold({ opts = {}, cfg = {} } = {}) {
  return opts.breakerThreshold
    || (cfg.emergency && cfg.emergency.breakerThreshold)
    || cfg.breakerThreshold
    || (cfg.runner && cfg.runner.breakerThreshold)
    || undefined;
}

function answerMetaFromContract(task, contract, attemptId, ttlExpiry) {
  const examId = task.examId;
  const answerId = 'ans_' + sha256Text(examId).slice(0, 16);
  return {
    answerId,
    answerKey: examId + '|' + task.moduleId + '|' + task.operatingDate,
    questionKey: task.moduleId + '|' + task.operatingDate + '|' + (task.targetSlug || task.subjectKey || 'all'),
    answerContractId: contract.answerContractId,
    answerContractVersion: contract.answerContractVersion,
    rubricVersion: contract.rubricVersion,
    scope: 'exam',
    period: task.operatingDate,
    materialHash: task.materialHash || null,
    sourceModuleId: task.moduleId,
    sourceExamId: examId,
    attemptId,
    ttlExpiry: ttlExpiry || null,
  };
}

function unwrapExternalEnvelope(rawAnswer, expectedExamId) {
  let obj = null;
  if (typeof rawAnswer === 'string') {
    const s = rawAnswer.trim();
    if (!s.startsWith('{')) return rawAnswer;
    try { obj = JSON.parse(s); } catch (_) { return rawAnswer; }
  } else if (rawAnswer && typeof rawAnswer === 'object' && !Array.isArray(rawAnswer)) {
    obj = rawAnswer;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return rawAnswer;
  if (!obj.fields || typeof obj.fields !== 'object' || Array.isArray(obj.fields)) return rawAnswer;
  if (obj.examId != null && String(obj.examId) !== String(expectedExamId)) return rawAnswer;
  return obj.fields;
}

function normalizeReply(reply, transportName, platform, attemptId) {
  if (!reply || typeof reply !== 'object') return null;
  const r = reply.payload && typeof reply.payload === 'object' ? reply.payload : reply;
  const rawAnswer = r.rawAnswer !== undefined ? r.rawAnswer : r.answer;
  const tm = r.transportMeta && typeof r.transportMeta === 'object' ? Object.assign({}, r.transportMeta) : {
    attestedPlatform: platform,
    attestation: transportName === 'fake' ? 'fake_fixture' : 'webCdp_session',
    dispatchId: attemptId,
  };
  if (!tm.attestedPlatform) tm.attestedPlatform = platform;
  if (!tm.attestation) tm.attestation = transportName === 'fake' ? 'fake_fixture' : 'webCdp_session';
  if (!tm.dispatchId) tm.dispatchId = attemptId;
  return { rawAnswer, transportMeta: tm, collectDate: r.collectDate || null, allowedDomains: r.allowedDomains || null, raw: r };
}

async function runCatchUpPass(opts = {}) {
  const root = path.resolve(opts.root || DEFAULT_ROOT);
  const now = opts.now ? new Date(opts.now) : new Date();
  const maxTasks = Math.max(1, Number(opts.maxTasks || 50));
  const maxMs = Math.max(1, Number(opts.maxMs || opts.maxCatchUpMs || 60000));
  const passId = 'pass_' + sha256Text(now.toISOString() + '|' + process.pid + '|' + Math.random()).slice(0, 12);
  const cfgPath = opts.configPath || path.join(root, 'config', 'exam-runner.json');
  const cfg = opts.config || EP.safeLoadRunnerConfig({ configPath: cfgPath }) || {};
  const taskDir = opts.taskDir || path.join(root, 'dialogue', '157-生产执行器');
  const journalDir = resolveFromRoot(root, cfg.runner && cfg.runner.journalDir, 'exam/run/journal');
  const stateDir = resolveFromRoot(root, cfg.runner && cfg.runner.stateDir, 'exam/run/state');
  const metricsDir = resolveFromRoot(root, cfg.runner && cfg.runner.metricsDir, 'exam/run/metrics');
  const journal = opts.journal || new RunnerJournal(journalDir);
  const state = opts.state || new RunnerState({ dir: stateDir });
  const metrics = opts.metrics || new RunnerMetrics(metricsDir);
  const breakerThreshold = resolveBreakerThreshold({ opts, cfg });
  const breaker = opts.breaker || new EmergencyBreaker.BreakerStore({ root, threshold: breakerThreshold });
  const testFake = opts.testTransport === 'fake';
  const testAllowed = testFake && Factory.fakeTestAllowed({ root: opts.testRoot || root, testMode: true });
  const jlog = (ev) => { try { journal.append(ev); } catch (_) { /* ignore */ } };

  const gate = opts.gate || Auth.startupCatchUpGate({ root, taskDir, config: cfg, configPath: cfgPath, extraFiles: opts.extraFiles });
  const policyFail = new Set(['STARTUP_CATCH_UP_POLICY_MISMATCH', 'LATE_BOOT_NOT_AUTHORIZED']);
  const mode = gate && gate.ok ? 'authorized' : (policyFail.has(gate && gate.code) ? 'fail_closed' : 'local_only');
  jlog({ type: 'pass_gate', passId, mode, code: gate && gate.code || null, reasons: gate && gate.reasons || [] });
  if (mode === 'fail_closed') {
    return { ok: false, passId, mode, code: gate.code, reasons: gate.reasons || [], sent: 0, backfilled: 0, externalCalls: 0, modelCalls: 0, billingCalls: 0 };
  }
  if (testFake && !testAllowed) {
    return { ok: false, passId, mode: 'fail_closed', code: 'TEST_TRANSPORT_FORBIDDEN', sent: 0, backfilled: 0, externalCalls: 0, modelCalls: 0, billingCalls: 0 };
  }

  const lock = acquirePassLock(root, now, { lockTtlMs: Number(cfg.runner && cfg.runner.leaseTtlMs || LOCK_TTL_MS) });
  if (!lock.ok) {
    jlog({ type: 'pass_end', passId, mode, ok: false, code: lock.code });
    return { ok: false, passId, mode, code: lock.code, sent: 0, backfilled: 0, externalCalls: 0, modelCalls: 0, billingCalls: 0 };
  }
  let externalCalls = 0, sentCount = 0, backfilledCount = 0;
  let transport = null, transportName = null, transportPlatform = null;
  const transports = new Map();
  try {
    const stCheck = readSchedulerReadOnly(root, cfg, now);
    if (stCheck.corrupt) {
      jlog({ type: 'pass_end', passId, mode, ok: false, code: 'CATCH_UP_STATE_CORRUPT' });
      return { ok: false, passId, mode, code: 'CATCH_UP_STATE_CORRUPT', sent: 0, backfilled: 0, externalCalls: 0, modelCalls: 0, billingCalls: 0 };
    }
    if (stCheck.overflow) {
      jlog({ type: 'pass_overflow', passId, mode, code: 'CATCH_UP_OVERFLOW' });
      return { ok: false, passId, mode, code: 'CATCH_UP_OVERFLOW', overflow: stCheck.overflow, sent: 0, backfilled: 0, externalCalls: 0, modelCalls: 0, billingCalls: 0 };
    }
    if (stCheck.replayPending) {
      jlog({ type: 'pass_end', passId, mode, ok: false, code: 'CATCH_UP_REPLAY_PENDING' });
      return { ok: false, passId, mode, code: 'CATCH_UP_REPLAY_PENDING', sent: 0, backfilled: 0, externalCalls: 0, modelCalls: 0, billingCalls: 0 };
    }

    const ops = opts.ops || Ops.createV17Ops({ root, config: cfg, configPath: cfgPath });
    state.recoverStaleLeases(now, Number(cfg.runner && cfg.runner.leaseTtlMs || 300000));
    const tasks = opts.tasks || Scheduler.enumerateDueTasks({ root, now, config: cfg, ops, configPath: cfgPath, plan: opts.plan });
    jlog({ type: 'pass_start', passId, mode, dueCount: tasks.length, maxTasks, maxMs });

    if (mode === 'local_only') {
      const summary = [];
      for (const t of tasks.slice(0, maxTasks)) {
        const cur = state.read(t.examId) || {};
        state.recordPassStep(t.examId, { passId, step: 'local_enumerate', status: 'local_only', code: gate && gate.code || 'LOCAL_ONLY', state: t.state }, now);
        summary.push({ examId: t.examId, status: 'local_only', code: gate && gate.code || 'LOCAL_ONLY', state: t.state, sendStatus: cur.sendStatus || 'not_sent' });
      }
      jlog({ type: 'pass_end', passId, mode, ok: true, due: tasks.length, processed: summary.length, sent: 0, backfilled: 0 });
      return { ok: true, passId, mode: 'local_only', code: gate && gate.code || 'LOCAL_ONLY', due: tasks.length, processed: summary, sent: 0, backfilled: 0, transport: 0, externalCalls: 0, modelCalls: 0, billingCalls: 0 };
    }

    // authorized：按平台懒构造 transport（唯一条件 allowLiveDispatch=true，gate 已校验）
    const gateData = gate;
    if (gateData.transportAllowed !== true) {
      jlog({ type: 'pass_end', passId, mode: 'local_only', ok: false, code: 'TRANSPORT_NOT_AUTHORIZED' });
      return { ok: false, passId, mode: 'local_only', code: 'TRANSPORT_NOT_AUTHORIZED', sent: 0, backfilled: 0, transport: 0, externalCalls: 0, modelCalls: 0, billingCalls: 0 };
    }
    const getTransport = async (platform) => {
      if (transports.has(platform)) {
        const cached = transports.get(platform);
        transport = cached.transport; transportName = cached.name; transportPlatform = platform;
        return { ok: true, name: cached.name, transport: cached.transport };
      }
      const made = Factory.createRunnerTransport({
        root, config: cfg, configPath: cfgPath, platform,
        testTransport: testFake ? 'fake' : undefined, testRoot: opts.testRoot || root,
        fakeReplies: opts.fakeReplies, cdpClient: opts.cdpClient, spawnImpl: opts.spawnImpl, assumeReady: opts.assumeReady,
        allowFileBridge: opts.allowFileBridge,
      });
      if (!made.ok) return made;
      const pf = made.transport.preflight ? await made.transport.preflight() : { ok: true };
      if (pf && pf.ok === false) return { ok: false, code: pf.code || 'TRANSPORT_PREFLIGHT_FAILED' };
      transports.set(platform, { name: made.name, transport: made.transport });
      transport = made.transport; transportName = made.name; transportPlatform = platform;
      return made;
    };

    const apiBase = String(opts.apiBaseUrl || process.env.SA_EXAM_RUNNER_API_URL || 'http://127.0.0.1:3005');
    const domains = loadRulesDomains(root);
    const contracts = V.loadAnswerContracts().modules || {};
    const results = [];
    const wallStart = Date.now();
    let processedCount = 0;
    for (const descriptor of tasks) {
      if (processedCount >= maxTasks) break;
      if (Date.now() - wallStart > maxMs) break;
      processedCount++;
      const examId = descriptor.examId;
      const owner = 'pass:' + passId;
      const lease = state.acquireLease(examId, owner, Number(cfg.runner && cfg.runner.leaseTtlMs || LOCK_TTL_MS), now);
      if (!lease.ok) {
        results.push({ examId, status: 'skipped', code: lease.code || 'LEASE_HELD' });
        continue;
      }
      let out = null;
      try {
        out = await processTask({ root, cfg, cfgPath, ops, state, journal, metrics, breaker, apiBase, gate: gateData, descriptor, now, passId, testFake, domains, contracts, getTransport, onSent: () => { sentCount++; }, onBackfilled: () => { backfilledCount++; }, dispatchBatch: opts.dispatchBatch || dispatchBatch });
      } catch (e) {
        out = { examId, status: 'failed', code: e && e.code || 'PASS_TASK_FAILED', message: e && e.message };
        jlog({ type: 'pass_step', passId, examId, step: 'exception', ok: false, code: out.code });
      } finally {
        try { state.releaseLease(examId, owner, now); } catch (_) { /* ignore */ }
      }
      if (out) {
        state.recordPassStep(examId, { passId, step: out.step || out.status || 'done', status: out.status || (out.ok ? 'ok' : 'failed'), code: out.code || null }, now);
        results.push(out);
      }
    }
    const anyFailed = results.some((x) => x.status === 'failed');
    jlog({ type: 'pass_end', passId, mode: 'authorized', ok: !anyFailed, due: tasks.length, processed: results.length, sent: sentCount, backfilled: backfilledCount });
    return {
      ok: !anyFailed, passId, mode: 'authorized', due: tasks.length, processed: results,
      sent: sentCount, backfilled: backfilledCount, transport: transportName,
      externalCalls: testFake ? 0 : externalCalls, modelCalls: 0, billingCalls: 0,
    };
  } finally {
    for (const cached of transports.values()) {
      if (cached.transport && typeof cached.transport.close === 'function') { try { await cached.transport.close(); } catch (_) { /* ignore */ } }
    }
    releasePassLock(lock);
  }
}

async function processTask(ctx) {
  const { root, cfg, ops, state, journal, metrics, breaker, apiBase, gate, descriptor, now, passId, testFake, domains, contracts, getTransport, onSent, onBackfilled, dispatchBatch } = ctx;
  const examId = descriptor.examId;
  const meta = descriptor.meta || {};
  const taskDir = ctx.taskDir || path.join(root, 'dialogue', '157-生产执行器');
  const jlog = (ev) => { try { journal.append(ev); } catch (_) { /* ignore */ } };
  let paper = descriptor.paper || null;
  const firstOperatingDate = String(cfg.firstOperatingDate || '');
  // 1) 只读状态：已发送过的 attempt 不得重发
  const rs = state.read(examId) || {};
  const platform = pickPlatform(descriptor, cfg, rs);
  const accountKey = resolveAccountKey({ descriptor, meta, rs, cfg, platform });
  const recordBreakerError = (code) => {
    if (!breaker || typeof breaker.recordError !== 'function') return null;
    try {
      return breaker.recordError({ platformKey: platform, accountKey, code, examId, at: new Date(now).toISOString() });
    } catch (e) {
      jlog({ type: 'breaker_record_failed', examId, code: e.code || 'BREAKER_RECORD_FAILED' });
      return null;
    }
  };
  let attemptId = rs.attemptId || null;
  let idempotencyKey = rs.idempotencyKey || null;
  const statusOf = (step, status, code) => ({ examId, ok: status === 'ok' || status === 'sent' || status === 'backfilled' || status === 'waiting_reply' || status === 'local_only', step, status, code: code || null });

  // 第 157 条：已退役归档卷只作历史证据，不进入建卷/transport/收卷/校验/回填。
  if (Scheduler.isRetired(root, examId)) return statusOf('retired_archived', 'skipped', 'RETIRED_ARCHIVED');

  // 2) 建卷/渲染 POST /papers 幂等（缺失 paper 或 待出卷）
  const opDate = descriptor.operatingDate || meta.operatingDate || (paper && paper.tradeDate) || bjDateStr(now);
  // 未来槽不提前派发（开机补跑只处理已到点任务）
  if (descriptor.dueAt != null) {
    const dueMs = typeof descriptor.dueAt === 'number' ? descriptor.dueAt : new Date(descriptor.dueAt).getTime();
    if (Number.isFinite(dueMs) && now.getTime() < dueMs) return statusOf('dispatch', 'skipped', 'TASK_NOT_DUE');
  }
  const alreadyDispatched = ['sent', 'send_started', 'unknown_after_send', 'backfilled'].includes(rs.sendStatus);
  if (paper) {
    let existingRendered = null;
    try { existingRendered = Render.readRenderedPaper(root, meta.renderedRelPath || paper.renderedRelPath); } catch (_) { existingRendered = null; }
    if (!existingRendered || !paperHasAttachedMaterials(existingRendered.markdown)) {
      jlog({ type: 'pass_step', passId, examId, step: 'build_paper', ok: false, code: 'LEGACY_PAPER_REQUIRES_RERENDER' });
      return statusOf('build_paper', 'skipped', 'LEGACY_PAPER_REQUIRES_RERENDER');
    }
  }
  if (!paper || paper.state === '待出卷') {
    if (gate.sendAllowed !== true) return statusOf('build_paper', 'skipped', 'NEW_ATTEMPT_NOT_AUTHORIZED');
    if (firstOperatingDate && opDate === firstOperatingDate && gate.startupCatchUp && gate.startupCatchUp.allowFirstRunLateStart !== true) {
      return statusOf('build_paper', 'skipped', 'FIRST_RUN_MANUAL_ONLY');
    }
    let body = null;
    if (descriptor.hasPaper === false && descriptor.task) {
      let brief = null;
      try { brief = Brief.loadBrief(descriptor.task.moduleId).brief; } catch (e) { brief = null; }
      let bundle;
      try {
        bundle = Mat.assembleMaterials({
          moduleId: descriptor.task.moduleId,
          symbol: descriptor.task.targetSlug || (descriptor.task.assignedSymbols && descriptor.task.assignedSymbols[0]),
          scope: descriptor.task.scope || 'watchlist',
          materialTypes: Spec.MODULE_MATERIALS[descriptor.task.moduleId] || [],
          inputSnapshots: descriptor.task.inputSnapshots,
        });
      } catch (e) {
        // 装配异常按阻断处理：不回退空材料继续建占位卷。
        jlog({ type: 'pass_step', passId, examId, step: 'build_paper', ok: false, code: 'MATERIAL_ASSEMBLY_FAILED' });
        return statusOf('build_paper', 'skipped', 'MATERIAL_ASSEMBLY_FAILED');
      }
      // 生产发卷阻断：canSend≠是 或存在任一阻断码，不渲染真实卷面、不生成占位卷、不 POST 卷面。
      const canSend = Mat.resolveCanSend(bundle.blockers);
      if (canSend !== '是' || bundle.blockers.length > 0) {
        const firstCode = bundle.blockers[0] ? bundle.blockers[0].code : 'BLOCKED';
        jlog({ type: 'pass_step', passId, examId, step: 'build_paper', ok: false, code: firstCode, canSend });
        return statusOf('build_paper', 'skipped', firstCode);
      }
      let spec;
      try { spec = Spec.buildPaperSpec(descriptor.task, { brief, materials: bundle.materials, targetLabel: descriptor.task.targetSlug }); } catch (e) { return statusOf('render_paper', 'failed', e.code || 'PAPER_SPEC_FAILED'); }
      let rendered;
      try { rendered = Render.writeRenderedPaper(root, spec); } catch (e) { return statusOf('render_paper', 'failed', e.code || 'PAPER_RENDER_FAILED'); }
      body = {
        examId, moduleId: spec.moduleId, routeId: spec.routeId,
        subjectKey: descriptor.task.targetSlug || (descriptor.task.assignedSymbols && descriptor.task.assignedSymbols[0]) || 'market',
        operatingDate: spec.operatingDate, slot: spec.slot || descriptor.slot || null,
        renderedRelPath: rendered.renderedRelPath, paperSha256: rendered.paperSha256,
        promptId: spec.promptId || null, schemaId: spec.schemaId || null,
        priorityClass: descriptor.priorityClass || 'normal', countsPreopen: meta.countsPreopen !== false,
        idempotencyKey: 'v17pass:paper:' + examId + ':' + opDate,
        routeVersion: meta.routeVersion || null,
      };
    } else if (meta.renderedRelPath && meta.paperSha256) {
      body = {
        examId, moduleId: meta.moduleId || paper.moduleId || descriptor.moduleId, routeId: meta.routeId || paper.routeId,
        subjectKey: meta.subjectKey || paper.scopeKey || 'market', operatingDate: opDate, slot: meta.slot || paper.slot || descriptor.slot || null,
        renderedRelPath: meta.renderedRelPath, paperSha256: meta.paperSha256,
        promptId: paper.promptId || null, schemaId: paper.schemaId || null,
        priorityClass: meta.priorityClass || paper.priorityClass || descriptor.priorityClass || 'normal',
        countsPreopen: meta.countsPreopen !== false,
        idempotencyKey: 'v17pass:paper:' + examId + ':' + opDate,
        routeVersion: meta.routeVersion || null,
      };
    } else {
      return statusOf('build_paper', 'failed', 'PAPER_META_INCOMPLETE');
    }
    const pr = await Api.postPaperWithReconcile({ baseUrl: apiBase, body, timeoutMs: 3000 });
    if (!pr.ok) return statusOf('build_paper', 'failed', pr.code || 'PAPER_CREATE_FAILED');
    paper = pr.paper || (ops.store.read ? ops.store.read(examId) : null);
    const savedMeta = ops.readPaperMeta(examId) || meta;
    descriptor.meta = savedMeta;
    if (paper && paper.state === '待出卷') {
      const tr = await Api.postTransition(apiBase, examId, { to: '已出卷', reason: 'runner_issued' }, { idempotencyKey: 'v17pass:transition-issued:' + examId });
      if (!tr.ok) return statusOf('transition_issued', 'failed', tr.code || 'TRANSITION_FAILED');
      paper = (tr.body && tr.body.paper) || paper;
    }
  }
  if (!paper) paper = ops.store.read ? ops.store.read(examId) : null;
  if (!paper) return statusOf('load_paper', 'failed', 'PAPER_NOT_FOUND');

  // 2.5) 直接内部阅卷通道（graderMailbox=false 的受控替代）：进入 pending 后不再走 transport/fetch，
  //      下一轮只读内部阅卷老师的真实 reply，再完成 feed + 最终回填。
  if (rs.phase === 'internal_review_rejected') return statusOf('internal_review', 'failed', 'REVIEW_REJECTED');
  if (rs.phase === 'internal_review_pending' && rs.pendingReview && rs.pendingReview.requestId) {
    const pd = rs.pendingReview;
    if (paper.state === '已回填') {
      state.setPhase(examId, 'backfilled', { lastAttemptId: pd.attemptId, backfilledAt: new Date(now).toISOString(), feedOk: true, pendingReview: null }, new Date(now).toISOString());
      return statusOf('backfill', 'backfilled', null);
    }
    const reply = readInternalReviewReply(root, pd.requestId);
    if (!reply) return statusOf('internal_review', 'waiting_reply', 'INTERNAL_REVIEW_PENDING');
    const review = reviewObjectFromInternalReply(reply);
    const emergencyPlatform = String(pd.platform || '').startsWith('manual_') || String(pd.platform || '').startsWith('doubao_emergency');
    if (emergencyPlatform || review.reviewMode === 'emergency_single') {
      const emergencyStore = new E161.EmergencyStore({ root });
      const grant = review.grantId ? emergencyStore.getGrant(review.grantId) : null;
      const policy = E161.evaluateReview({
        review,
        takerIdentity: pd.platform,
        grant,
        examId,
        packageId: review.packageId || pd.packageId,
        eventId: review.eventId || pd.eventId,
        source: review.source,
        transport: review.transport,
      });
      if (!policy.ok) {
        state.setPhase(examId, 'internal_review_rejected', {
          lastAttemptId: pd.attemptId,
          pendingReview: null,
          emergencyPolicyError: policy.code,
        }, new Date(now).toISOString());
        jlog({ type: 'pass_step', passId, examId, step: 'internal_review', ok: false, code: policy.code });
        return statusOf('internal_review', 'failed', policy.code);
      }
      review.reviewPass = policy.reviewPass;
      review.serverDerived = true;
    }
    if (reply.decision !== 'pass') {
      state.setPhase(examId, 'internal_review_rejected', {
        lastAttemptId: pd.attemptId,
        lastInternalReview: { requestId: pd.requestId, reviewer: reply.reviewer, decision: reply.decision },
        pendingReview: null,
      }, new Date(now).toISOString());
      jlog({ type: 'pass_step', passId, examId, step: 'internal_review', ok: false, code: 'REVIEW_REJECTED' });
      return statusOf('internal_review', 'failed', 'REVIEW_REJECTED');
    }
    if (!pd.validation || !pd.answerMeta || !pd.answerAttemptBody || !pd.paperForValidate || !pd.attemptId) {
      return statusOf('internal_review', 'failed', 'PENDING_REVIEW_STATE_INVALID');
    }
    const bf = await runBackfill({
      apiBase, examId, attemptId: pd.attemptId, platform: pd.platform, transportName: pd.transportName, root,
      answerMeta: pd.answerMeta, answerAttemptBody: pd.answerAttemptBody, v: pd.validation,
      review, paperForValidate: Object.assign({}, pd.paperForValidate, {
        targetSlug: pd.paperForValidate.targetSlug || descriptor.meta.targetSlug || (descriptor.task && descriptor.task.targetSlug) || descriptor.meta.subjectKey || null,
      }), opDate: pd.operatingDate || opDate, jlog, passId,
    });
    if (!bf.ok) return statusOf(bf.step, 'failed', bf.code);
    state.setPhase(examId, 'backfilled', {
      lastAttemptId: pd.attemptId, backfilledAt: new Date(now).toISOString(), feedOk: true, pendingReview: null,
      lastInternalReview: { requestId: pd.requestId, reviewer: reply.reviewer, decision: reply.decision },
    }, new Date(now).toISOString());
    onBackfilled();
    jlog({ type: 'pass_step', passId, examId, step: 'backfilled', ok: true, sentThisPass: false, attemptId: pd.attemptId, reviewer: reply.reviewer });
    return statusOf('backfill', 'backfilled', null);
  }
  if (Ops.TERMINAL.has(paper.state)) return statusOf('done', 'skipped', 'PAPER_TERMINAL');

  // 3) 已 sent/unknown：只 fetch（如允许）不重发
  let sentThisPass = false;
  if (rs.sendStatus === 'sent' || (paper.state === '已出卷' && rs.sendStatus === 'sent')) {
    // fallthrough to reply collection with existing attempt
    if (!attemptId) attemptId = rs.attemptId || ('att_' + sha256Text(examId + '|1').slice(0, 12));
    idempotencyKey = idempotencyKey || (rs.idempotencyKey || (`v17pass:send:${examId}:${attemptId}`));
  } else if (rs.sendStatus === 'send_started' || rs.sendStatus === 'unknown_after_send' || rs.sendStatus === 'failed_before_send') {
    attemptId = rs.attemptId || attemptId || ('att_' + sha256Text(examId + '|1').slice(0, 12));
    idempotencyKey = idempotencyKey || rs.idempotencyKey || (`v17pass:send:${examId}:${attemptId}`);
  }
  const needSend = !(rs.sendStatus === 'sent' || rs.sendStatus === 'send_started' || rs.sendStatus === 'unknown_after_send');
  if (needSend) {
    if (gate.sendAllowed !== true) return statusOf('dispatch', 'skipped', 'NEW_ATTEMPT_NOT_AUTHORIZED');
    const grace = Number(cfg.scheduler && cfg.scheduler.onTimeGraceMs || 120000);
    if (descriptor.late === true && gate.lateBootCatchUp !== true) return statusOf('dispatch', 'skipped', 'LATE_BOOT_NOT_AUTHORIZED');
    if (opDate !== bjDateStr(now)) {
      if (gate.lateBootCatchUp !== true) return statusOf('dispatch', 'skipped', 'LATE_BOOT_NOT_AUTHORIZED');
      // 第12轮 13 v4 §4：10 个交易日窗口内的开机/历史补跑不受下一交易日 09:00 一般 cutoff 阻断
      const maxWin = Number(gate.startupCatchUp && gate.startupCatchUp.maxBoundaryReplayTradingDays || gate.maxBoundaryReplayTradingDays || 10);
      const days = tradingDaysBetween(opDate, bjDateStr(now));
      if (days > maxWin) return statusOf('dispatch', 'skipped', 'CATCH_UP_CUTOFF_PASSED');
      try {
        const cutoff = CT.nextTradingDay(opDate);
        if (cutoff && now.getTime() >= Date.parse(bjIso(cutoff, '09:00')) && days > maxWin) return statusOf('dispatch', 'skipped', 'CATCH_UP_CUTOFF_PASSED');
      } catch (_) { /* ignore */ }
    } else if (descriptor.dueAt && now.getTime() > descriptor.dueAt + grace && gate.lateBootCatchUp !== true) {
      return statusOf('dispatch', 'skipped', 'LATE_BOOT_NOT_AUTHORIZED');
    }
    if (breaker && typeof breaker.isOpen === 'function' && breaker.isOpen(platform, accountKey)) {
      jlog({ type: 'dispatch_skipped', examId, reason: 'BREAKER_OPEN_MANUAL_OR_EMERGENCY_ONLY', platform, accountKey });
      return statusOf('dispatch', 'skipped', 'BREAKER_OPEN_MANUAL_OR_EMERGENCY_ONLY');
    }
    // 渲染文件必须可读（不存在则失败，不静默）
    let rendered;
    try { rendered = Render.readRenderedPaper(root, descriptor.meta.renderedRelPath || (paper && paper.renderedRelPath)); } catch (e) { return statusOf('render_paper', 'failed', e.code || 'BAD_RENDER_PATH'); }
    if (!rendered) return statusOf('render_paper', 'failed', 'RENDERED_PAPER_MISSING');
    const made = await getTransport(platform);
    if (!made.ok) {
      recordBreakerError(made.code);
      return statusOf('transport', 'failed', made.code || 'NO_AUTHORIZED_TRANSPORT');
    }
    const tr = made.transport;
    const attemptIdFor = () => 'att_' + sha256Text(examId + '|1|' + (cfg.firstOperatingDate || '')).slice(0, 12);
    const idemFor = (t, aid) => `v17pass:send:${examId}:${aid}`;
    if (paper.state === '待出卷') {
      const ti = await Api.postTransition(apiBase, examId, { to: '已出卷', reason: 'runner_issued' }, { idempotencyKey: 'v17pass:transition-issued:' + examId });
      if (!ti.ok) return statusOf('transition_issued', 'failed', ti.code || 'TRANSITION_FAILED');
      paper = (ti.body && ti.body.paper) || paper;
    }
    const dispatchTask = Object.assign({}, descriptor.task || {}, {
      examId, moduleId: paper.moduleId || descriptor.moduleId, operatingDate: opDate,
      paperMarkdown: rendered.markdown, paperSha256: rendered.paperSha256,
      platformKey: platform, accountKey,
      idempotencyKey: undefined,
    });
    const dr = await dispatchBatch({
      transport: tr, state, journal, metrics, breaker, config: cfg, now: new Date(now).toISOString(),
      tasks: [dispatchTask], attemptIdFor, idempotencyKeyFor: idemFor,
    });
    const own = (dr.results || []).find((x) => x.examId === examId) || (dr.results || [])[0];
    if (!own || own.ok !== true) {
      const code = own && own.code || 'DISPATCH_FAILED';
      jlog({ type: 'pass_step', passId, examId, step: 'dispatch', ok: false, code });
      return statusOf('dispatch', 'failed', code);
    }
    attemptId = own.attemptId; idempotencyKey = idemFor(dispatchTask, attemptId);
    sentThisPass = true;
    onSent();
    const rsNow = state.read(examId) || {};
    state.setPhase(examId, 'waiting_reply', { lastAttemptId: attemptId }, new Date(now).toISOString());
    const toDoing = await Api.postTransition(apiBase, examId, { to: '作答中', reason: 'runner_dispatched' }, { idempotencyKey: 'v17pass:transition-doing:' + examId });
    if (toDoing.ok && toDoing.body && toDoing.body.paper) paper = toDoing.body.paper;
    // 重新读取 paper 状态（已出卷→作答中）
    if (ops.store.read) paper = ops.store.read(examId) || paper;
    if (!rsNow) { /* noop */ }
  }

  // 4) fetchReply 一次（受 collectExistingReplies / allowLiveDispatch 约束；绝不重发）
  if (gate.fetchReplyAllowed !== true) return statusOf('fetch_reply', 'skipped', 'COLLECT_EXISTING_REPLIES_DISABLED');
  const made2 = await getTransport(platform);
  if (!made2.ok) {
    recordBreakerError(made2.code);
    return statusOf('transport', 'failed', made2.code || 'NO_AUTHORIZED_TRANSPORT');
  }
  const tr2 = made2.transport;
  attemptId = attemptId || rs.attemptId || ('att_' + sha256Text(examId + '|1').slice(0, 12));
  idempotencyKey = idempotencyKey || (`v17pass:send:${examId}:${attemptId}`);
  let reply = null;
  const rsLatest = state.read(examId) || {};
  const conversationUrl = rsLatest.conversationUrl || (rsLatest.receipt && rsLatest.receipt.conversationUrl) || null;
  try { reply = await tr2.fetchReply({ examId, attemptId, idempotencyKey, platform, conversationUrl }); }
  catch (e) { return statusOf('fetch_reply', 'failed', e.code || 'FETCH_REPLY_FAILED'); }
  if (!reply) {
    state.setPhase(examId, 'collecting', { lastAttemptId: attemptId }, new Date(now).toISOString());
    jlog({ type: 'pass_step', passId, examId, step: 'fetch_reply', ok: false, code: 'REPLY_PENDING' });
    return statusOf('fetch_reply', 'waiting_reply', 'REPLY_PENDING');
  }
  const norm = normalizeReply(reply, testFake ? 'fake' : tr2.name, platform, attemptId);
  if (!norm) return statusOf('validate_answer', 'failed', 'REPLY_INVALID');

  // 5) validateV17Answer
  const moduleId = paper.moduleId || descriptor.moduleId;
  const contract = contracts[moduleId];
  if (!contract) return statusOf('validate_answer', 'failed', 'CONTRACT_MISSING');
  const paperForValidate = Object.assign({}, paper, {
    module: moduleId, takerPlatform: platform, allowedDomains: norm.allowedDomains || descriptor.meta.allowedDomains || domains,
    paperSha256: descriptor.meta.paperSha256 || paper.paperSha256 || null,
    targetSlug: paper.targetSlug || descriptor.meta.targetSlug || (descriptor.task && descriptor.task.targetSlug) || descriptor.meta.subjectKey || null,
  });
  const v = bridgeValidate({
    rawAnswer: unwrapExternalEnvelope(norm.rawAnswer, examId), contract, paper: paperForValidate, transportMeta: norm.transportMeta,
    collectDate: norm.collectDate || opDate, now, task: { examId, dispatchId: norm.transportMeta.dispatchId, sessionId: norm.transportMeta.sessionId || null, paperSha256: paperForValidate.paperSha256 },
    expectedPlatform: platform, renderedPaperSha256: paperForValidate.paperSha256,
  });
  if (!v || v.ok !== true) {
    const code = (v && v.code) || 'VALIDATION_FAILED';
    state.setPhase(examId, 'validation_rejected', { lastAttemptId: attemptId, lastValidationCode: code }, new Date(now).toISOString());
    jlog({ type: 'pass_step', passId, examId, step: 'validate_answer', ok: false, code });
    return statusOf('validate_answer', 'failed', code);
  }
  const answerMeta = answerMetaFromContract(Object.assign({}, descriptor.task || {}, {
    examId, moduleId, operatingDate: opDate,
    targetSlug: descriptor.meta.targetSlug || (descriptor.task && descriptor.task.targetSlug) || descriptor.meta.subjectKey || null,
    subjectKey: descriptor.meta.subjectKey || null,
  }), contract, attemptId, descriptor.meta.validUntil || null);
  const answerAttemptBody = {
    attemptId, state: 'submitted',
    rawAnswerRef: answerMeta.answerId + '#raw',
    formattedAnswerRef: answerMeta.answerId + '#' + attemptId,
    formattedAnswer: v.normalized,
    validationLevel: v.level,
    transportMetaDigest: v.transportMetaDigest,
  };

  // 6) 阅卷/会审一次：优先受控直连内部阅卷通道（配置 internalReview.enabled=true 且 graderMailbox=false）；
  //    否则沿用原 graderBridge（生产 graderMailbox / 测试 operatorStub）。
  let review = null;
  if (isDirectInternalReviewEnabled(cfg, testFake)) {
    const requestId = internalReviewRequestId(examId, attemptId);
    const request = {
      schemaVersion: 'internal-review-request-v1', requestId, examId, moduleId, attemptId,
      platform, transportName: tr2.name || transportName || 'fake', operatingDate: opDate,
      paperRenderedRelPath: descriptor.meta.renderedRelPath || (paper && paper.renderedRelPath) || null,
      paperSha256: paperForValidate.paperSha256 || null,
      answer: v.normalized,
      validationLevel: v.level,
      createdAt: new Date(now).toISOString(),
      instructions: '内部阅卷老师：阅读卷面与答卷后，使用 scripts/exam_internal_review.js 提交 decision=pass 或 reject；必须真实阅卷，不得代答。',
    };
    const reqFile = writeInternalReviewRequest(root, request);
    state.setPhase(examId, 'internal_review_pending', {
      lastAttemptId: attemptId,
      pendingReview: {
        requestId, examId, attemptId, platform, transportName: request.transportName,
        operatingDate: opDate, validation: v, answerMeta, answerAttemptBody, paperForValidate,
      },
    }, new Date(now).toISOString());
    jlog({ type: 'pass_step', passId, examId, step: 'internal_review', ok: false, code: 'INTERNAL_REVIEW_PENDING', requestId: path.basename(reqFile, '.json') });
    return statusOf('internal_review', 'waiting_reply', 'INTERNAL_REVIEW_PENDING');
  }
  const graderMode = testFake && !(cfg.graderMailbox && cfg.graderMailbox.authorized === true) ? 'operatorStub' : 'live';  const mailboxDir = path.join(root, 'exam', 'run', graderMode === 'operatorStub' ? 'test-mailbox' : 'grader-mailbox');
  const teacher = (cfg.billing && cfg.billing.paidOverflowTeacher) || 'WorkBuddy';
  const taskForGrader = { examId, moduleId, operatingDate: opDate, attemptId };
  const prep = GB.prepareGraderDispatch({
    root, config: cfg, taskDir, mode: graderMode, operatorId: graderMode === 'operatorStub' ? 'stub-operator' : (cfg.graderMailbox && cfg.graderMailbox.operatorId),
    mailboxDir, task: taskForGrader, teacher, attemptId: '1', quotaDate: opDate, now: new Date(now).toISOString(),
    slaMinutes: 60, maxBacklog: 0,
  });
  if (!prep || prep.ok !== true) {
    const code = (prep && prep.code) || 'GRADER_DISPATCH_FAILED';
    state.setPhase(examId, 'grader_pending', { lastAttemptId: attemptId, lastGraderCode: code }, new Date(now).toISOString());
    jlog({ type: 'pass_step', passId, examId, step: 'grader_prepare', ok: false, code });
    return statusOf('grader_prepare', 'failed', code);
  }
  const col = GB.collectGraderReply({
    root, config: cfg, taskDir, mode: graderMode, operatorId: graderMode === 'operatorStub' ? 'stub-operator' : (cfg.graderMailbox && cfg.graderMailbox.operatorId),
    mailboxDir, dispatchId: prep.dispatchId, teacher, now: new Date(now).toISOString(),
  });
  if (!col || col.ok !== true) {
    const code = (col && col.code) || 'GRADER_REPLY_PENDING';
    state.setPhase(examId, 'grader_pending', { lastAttemptId: attemptId, lastGraderCode: code }, new Date(now).toISOString());
    jlog({ type: 'pass_step', passId, examId, step: 'grader_collect', ok: false, code });
    return statusOf('grader_collect', 'waiting_reply', code);
  }
  review = col.reply && typeof col.reply === 'object' ? col.reply : null;
  if (!review || review.decision !== 'pass') {
    const code = review && review.decision === 'reject' ? 'REVIEW_REJECTED' : 'REVIEW_NOT_PASSED';
    jlog({ type: 'pass_step', passId, examId, step: 'grader_collect', ok: false, code });
    return statusOf('grader_collect', 'failed', code);
  }

  // 7) 3005 受控 API 回填 + feed ingest（全部幂等键固定；不重试 409/404）
  const bf = await runBackfill({
    apiBase, examId, attemptId, platform, transportName: tr2.name || transportName || 'fake',
    answerMeta, answerAttemptBody, v, review, paperForValidate, opDate, jlog, passId,
  });
  if (!bf.ok) return statusOf(bf.step, 'failed', bf.code);
  state.setPhase(examId, 'backfilled', { lastAttemptId: attemptId, backfilledAt: new Date(now).toISOString(), feedOk: true }, new Date(now).toISOString());
  onBackfilled();
  jlog({ type: 'pass_step', passId, examId, step: 'backfilled', ok: true, sentThisPass, attemptId });
  return statusOf(sentThisPass ? 'dispatch_backfill' : 'backfill', 'backfilled', null);
}

let _bridgeValidate = Bridge.validateV17Answer;
function bridgeValidate(input) { return _bridgeValidate(input); }

module.exports = {
  runCatchUpPass,
  acquirePassLock,
  releasePassLock,
  readSchedulerReadOnly,
  normalizeReply,
  answerMetaFromContract,
  pickPlatform,
  resolveAccountKey,
  resolveBreakerThreshold,
  _setValidator: (fn) => { _bridgeValidate = fn; },
};
