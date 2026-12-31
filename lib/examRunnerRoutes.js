'use strict';
/**
 * 第 157 条：/api/exam/runner 受控接口（非 G4；不修改 lib/examRoutes.js）。
 * 仅 loopback；试卷只从渲染文件重算 hash；ops 写操作幂等；错误码按 13/02 约定。
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const V = require('./examV17');
const EP = require('./examPlatforms');
const F = require('./feedIngest');
const RP = require('./examRulePack');
const Ops = require('./examV17Ops');

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const CODE_STATUS = {
  PAPER_RENDER_REQUIRED: 400, BAD_RENDER_PATH: 400, PAPER_HASH_MISMATCH: 422,
  EXAM_ID_CONFLICT: 409, INPUT_SNAPSHOT_CONFLICT: 409, IDEMPOTENCY_CONFLICT: 409,
  BAD_EXAM_ID: 400, MODULE_REGISTRY_MISMATCH: 400, BAD_OPERATING_DATE: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400, PAPER_META_REQUIRED: 400, BAD_MODULE: 400,
  TAKER_PLATFORM_REQUIRED: 400, BAD_TAKER_PLATFORM: 400, FEED_NOT_FOUND: 404,
  FEED_READ_FAILED: 500, LOOPBACK_ONLY: 403, DEPENDENCY_UNMET: 409,
  DEPENDENCY_SOURCE_AMBIGUOUS: 409, CONFIG_MISSING: 500, PAPER_NOT_FOUND: 404,
  IDEMPOTENCY_KEY_INVALID: 400, RUNNER_TRANSITION_NOT_ALLOWED: 403,
  ILLEGAL_TRANSITION: 409, ATTEMPT_CONFLICT: 409, REVIEW_CONFLICT: 409,
  ANSWER_ATTEMPT_CONFLICT: 409, DUP_ANSWER_FETCH: 409, ANSWER_KEY_CONTRACT_MISMATCH: 409,
  ATTEMPT_NOT_FOUND: 404, ANSWER_NOT_FOUND: 404, ATTEMPT_NOT_ALLOWED_IN_STATE: 409,
  RESUME_NOT_READY: 409, RESUME_INCOMPLETE: 409, SCHEDULER_STATE_CORRUPT: 409,
};
function statusFor(code) { return CODE_STATUS[code] || 500; }
const IDEM_RE = /^[A-Za-z0-9._:-]{8,128}$/;
function idemFromReq(req) {
  const h = String((req.get && req.get('x-idempotency-key')) || '').trim();
  const b = req.body && req.body.idempotencyKey != null ? String(req.body.idempotencyKey).trim() : '';
  return h || b || '';
}
function finish(res, r, okStatus = 200) {
  const status = r.status || (r.ok ? okStatus : statusFor(r.code));
  return res.status(status).json(r);
}

function createRouter(opts = {}) {
  const router = express.Router();
  let opsInstance = opts.ops || null;
  const getOps = () => {
    if (!opsInstance) opsInstance = Ops.createV17Ops({ root: opts.root, ledgerDir: opts.ledgerDir, store: opts.store, answerStore: opts.answerStore, config: opts.config, configPath: opts.configPath });
    return opsInstance;
  };
  const cfg = opts.config || EP.safeLoadRunnerConfig({ configPath: opts.configPath }) || {};
  router.use(express.json({ limit: '1mb' }));
  router.use((req, res, next) => {
    const remote = (req.socket && req.socket.remoteAddress) || (req.connection && req.connection.remoteAddress) || '';
    if (!opts.allowRemote && !LOOPBACK.has(remote)) return res.status(403).json({ ok: false, error: 'LOOPBACK_ONLY', code: 'LOOPBACK_ONLY' });
    return next();
  });

  // C1：平台化 feed 读取
  router.get('/feed/:module/:examId', (req, res) => {
    try {
      const module = String(req.params.module || '').toUpperCase();
      if (!/^M\d{3}$/.test(module) || !V.MODULE_IDS_24.includes(module)) return res.status(400).json({ ok: false, error: 'BAD_MODULE', code: 'BAD_MODULE' });
      const taker = String(req.query.takerPlatform == null ? '' : req.query.takerPlatform).trim().toLowerCase();
      if (!taker) return res.status(400).json({ ok: false, error: 'TAKER_PLATFORM_REQUIRED', code: 'TAKER_PLATFORM_REQUIRED' });
      if (!EP.isKnownTaker(taker, { config: cfg })) return res.status(400).json({ ok: false, error: 'BAD_TAKER_PLATFORM', code: 'BAD_TAKER_PLATFORM' });
      let examId;
      try { examId = F.feedIdFor(req.params.examId, taker, { config: cfg }); } catch (e) {
        return res.status(400).json({ ok: false, error: e.code || 'BAD_EXAM_ID', code: e.code || 'BAD_EXAM_ID' });
      }
      const canonical = String(req.params.examId);
      if (!/^[A-Za-z0-9._-]{8,120}$/.test(canonical) || canonical.includes('..')) return res.status(400).json({ ok: false, error: 'BAD_EXAM_ID', code: 'BAD_EXAM_ID' });
      const fm = RP.resolveFeedModule(module);
      if (!fm || !/^M\d{3}$/.test(String(fm))) return res.status(400).json({ ok: false, error: 'MODULE_REGISTRY_MISMATCH', code: 'MODULE_REGISTRY_MISMATCH' });
      let feed;
      try { feed = F.readExamFeed(module, examId); } catch (e) { return res.status(500).json({ ok: false, error: 'FEED_READ_FAILED', code: 'FEED_READ_FAILED', message: e.message }); }
      if (!feed || String(feed.examId) !== canonical) return res.status(404).json({ ok: false, error: 'FEED_NOT_FOUND', code: 'FEED_NOT_FOUND' });
      return res.json({ ok: true, module: fm, requestedModule: module, examId: canonical, takerPlatform: taker, feedId: examId, expired: !!feed.expired, feed });
    } catch (e) { return res.status(500).json({ ok: false, error: 'FEED_READ_FAILED', code: 'FEED_READ_FAILED', message: e.message }); }
  });

  // C6：受控建卷
  router.post('/papers', (req, res) => {
    try {
      const r = getOps().createPaperFromRequest(req.body || {});
      if (!r.ok) return res.status(statusFor(r.code)).json({ ok: false, error: r.code, code: r.code, blockedReason: r.blockedReason || null });
      return res.json(r);
    } catch (e) { return res.status(500).json({ ok: false, error: 'OPS_INTERNAL_ERROR', message: e.message }); }
  });
  router.get('/papers/:examId', (req, res) => {
    const r = getOps().getPaper(req.params.examId);
    if (!r.ok) return res.status(statusFor(r.code)).json({ ok: false, error: r.code, code: r.code });
    return res.json(r);
  });

  // C8：Runner 受控写端点（全部 loopback + 幂等账本；不改 G4 /examRoutes）
  function requireIdem(req, res, next) {
    const key = idemFromReq(req);
    if (!key) return res.status(400).json({ ok: false, error: 'IDEMPOTENCY_KEY_REQUIRED', code: 'IDEMPOTENCY_KEY_REQUIRED' });
    if (!IDEM_RE.test(key)) return res.status(400).json({ ok: false, error: 'IDEMPOTENCY_KEY_INVALID', code: 'IDEMPOTENCY_KEY_INVALID' });
    req.runnerIdemKey = key;
    return next();
  }
  router.post('/papers/:examId/transition', requireIdem, (req, res) => {
    try {
      const b = Object.assign({}, req.body || {}, { idempotencyKey: req.runnerIdemKey });
      return finish(res, getOps().runnerTransition(req.params.examId, b));
    } catch (e) { return res.status(500).json({ ok: false, error: 'OPS_INTERNAL_ERROR', code: 'OPS_INTERNAL_ERROR', message: e.message }); }
  });
  router.post('/papers/:examId/attempts', requireIdem, (req, res) => {
    try {
      const b = Object.assign({}, req.body || {}, { idempotencyKey: req.runnerIdemKey });
      return finish(res, getOps().runnerAttempt(req.params.examId, b));
    } catch (e) { return res.status(500).json({ ok: false, error: 'OPS_INTERNAL_ERROR', code: 'OPS_INTERNAL_ERROR', message: e.message }); }
  });
  router.post('/papers/:examId/review', requireIdem, (req, res) => {
    try {
      const b = Object.assign({}, req.body || {}, { idempotencyKey: req.runnerIdemKey });
      return finish(res, getOps().runnerReview(req.params.examId, b));
    } catch (e) { return res.status(500).json({ ok: false, error: 'OPS_INTERNAL_ERROR', code: 'OPS_INTERNAL_ERROR', message: e.message }); }
  });
  router.post('/answers', requireIdem, (req, res) => {
    try {
      const b = Object.assign({}, req.body || {}, { idempotencyKey: req.runnerIdemKey });
      return finish(res, getOps().runnerAnswer(b), 201);
    } catch (e) { return res.status(500).json({ ok: false, error: 'OPS_INTERNAL_ERROR', code: 'OPS_INTERNAL_ERROR', message: e.message }); }
  });
  router.post('/answers/:answerId/attempts', requireIdem, (req, res) => {
    try {
      const b = Object.assign({}, req.body || {}, { idempotencyKey: req.runnerIdemKey });
      return finish(res, getOps().runnerAnswerAttempt(req.params.answerId, b));
    } catch (e) { return res.status(500).json({ ok: false, error: 'OPS_INTERNAL_ERROR', code: 'OPS_INTERNAL_ERROR', message: e.message }); }
  });
  router.post('/ops/scheduler-resume', requireIdem, (req, res) => {
    try {
      const b = Object.assign({}, req.body || {}, { idempotencyKey: req.runnerIdemKey });
      return finish(res, getOps().resumeCatchUp(b));
    } catch (e) { return res.status(500).json({ ok: false, error: 'OPS_INTERNAL_ERROR', code: 'OPS_INTERNAL_ERROR', message: e.message }); }
  });

  // C6：ops 受控接口
  router.post('/ops/boundary', (req, res) => {
    const b = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.operatingDate || ''))) return res.status(400).json({ ok: false, error: 'BAD_OPERATING_DATE', code: 'BAD_OPERATING_DATE' });
    const r = getOps().onBoundary(b.operatingDate, { now: b.now || undefined, trigger: b.trigger || 'api', idempotencyKey: b.idempotencyKey || undefined });
    return res.status(r.ok ? 200 : 500).json(r);
  });
  router.post('/ops/preopen', (req, res) => {
    const b = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.operatingDate || ''))) return res.status(400).json({ ok: false, error: 'BAD_OPERATING_DATE', code: 'BAD_OPERATING_DATE' });
    const r = getOps().onPreopen(b.operatingDate, { now: b.now || undefined, idempotencyKey: b.idempotencyKey || undefined });
    return res.json(r);
  });
  router.post('/ops/ttl', (req, res) => {
    const b = req.body || {};
    const r = getOps().onTtl({ now: b.now || undefined });
    return res.json(r);
  });
  router.get('/ops/status', (req, res) => res.json(getOps().status()));
  router.get('/ops/preopen/:operatingDate', (req, res) => {
    const r = getOps().readPreopen(req.params.operatingDate);
    if (!r) return res.status(404).json({ ok: false, error: 'PREOPEN_NOT_FOUND', code: 'PREOPEN_NOT_FOUND' });
    return res.json({ ok: true, ...r });
  });
  router.get('/ops/projection', (req, res) => {
    const p = getOps().readProjection();
    if (!p) return res.status(404).json({ ok: false, error: 'PROJECTION_NOT_FOUND', code: 'PROJECTION_NOT_FOUND' });
    return res.json({ ok: true, projection: p });
  });
  router.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ ok: false, error: 'BAD_JSON', code: 'BAD_JSON' });
    return res.status(500).json({ ok: false, error: 'OPS_INTERNAL_ERROR', message: err && err.message });
  });
  return router;
}

const defaultRouter = createRouter();
defaultRouter.createRouter = createRouter;
module.exports = defaultRouter;
module.exports.createRouter = createRouter;
