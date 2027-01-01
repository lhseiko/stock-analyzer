'use strict';
/**
 * 第 161 条：应急人工转运 / M-B 本地桥 HTTP 路由。
 * 仅允许 loopback；不提供公网发送、不调用外部模型、不覆盖正式 exam feed。
 */
const express = require('express');
const path = require('path');
const E161 = require('./examEmergency');
const Inbox = require('./examEmergencyInbox');

function isLoopback(req) {
  const ip = String(req.socket && req.socket.remoteAddress || req.ip || '');
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function createEmergencyRouter(opts = {}) {
  const router = express.Router();
  const root = opts.root ? path.resolve(opts.root) : path.resolve(__dirname, '..');
  const store = opts.store || new E161.EmergencyStore({ root });
  const inboxMonitor = opts.inboxMonitor || null;
  const reviewMonitor = opts.reviewMonitor || null;
  router.use(express.json({ limit: '50mb' }));
  router.use((req, res, next) => {
    if (!isLoopback(req)) return res.status(403).json({ ok: false, error: 'LOOPBACK_ONLY' });
    next();
  });

  function sendError(res, e) {
    const code = (e && e.code) || 'EMERGENCY_API_ERROR';
    const status = E161.ERROR_CODES[code] || 400;
    res.status(status).json({ ok: false, error: code, code, message: e && e.message ? e.message : String(e), ...(e.notExported ? { notExported: e.notExported } : {}) });
  }

  router.get('/capacity', (req, res) => {
    res.json({ ok: true, capacity: E161.capacitySnapshot() });
  });

  router.get('/inbox-watcher', (req, res) => {
    if (!inboxMonitor || typeof inboxMonitor.status !== 'function') {
      return res.json({
        ok: true,
        watcher: { active: false, mode: 'not_attached', message: '当前进程未挂载 M-B inbox 常驻扫描器。' },
      });
    }
    res.json({ ok: true, watcher: inboxMonitor.status() });
  });

  router.post('/inbox-watcher/scan', async (req, res) => {
    if (!inboxMonitor || typeof inboxMonitor.scanNow !== 'function') {
      return res.status(409).json({ ok: false, error: 'INBOX_WATCHER_NOT_ATTACHED', code: 'INBOX_WATCHER_NOT_ATTACHED' });
    }
    try {
      const result = await inboxMonitor.scanNow();
      res.status(result.ok === false ? 500 : 200).json(result);
    } catch (e) {
      sendError(res, e);
    }
  });

  router.get('/review-watcher', (req, res) => {
    if (!reviewMonitor || typeof reviewMonitor.status !== 'function') {
      return res.json({
        ok: true,
        watcher: { active: false, mode: 'not_attached', message: '当前进程未挂载 WB 阅卷自动提交扫描器。' },
      });
    }
    res.json({ ok: true, watcher: reviewMonitor.status() });
  });

  router.post('/review-watcher/scan', async (req, res) => {
    if (!reviewMonitor || typeof reviewMonitor.scanNow !== 'function') {
      return res.status(409).json({ ok: false, error: 'REVIEW_WATCHER_NOT_ATTACHED', code: 'REVIEW_WATCHER_NOT_ATTACHED' });
    }
    try {
      const force = (req.body && req.body.force === true) || req.query.force === '1';
      const result = await reviewMonitor.scanNow({ force });
      const blocked = result && result.counts && result.counts.blocked > 0;
      res.status(result.ok === false ? 500 : (blocked ? 422 : 200)).json(result);
    } catch (e) {
      sendError(res, e);
    }
  });

  router.post('/events', (req, res) => {
    try {
      const b = req.body || {};
      const ev = store.createEvent({ eventId: b.eventId, userQuote: b.userQuote, anchor: b.anchor, now: b.now });
      res.status(201).json({ ok: true, event: ev });
    } catch (e) { sendError(res, e); }
  });

  router.post('/events/:eventId/close', (req, res) => {
    try {
      const b = req.body || {};
      res.json({ ok: true, event: store.closeEvent(req.params.eventId, { userQuote: b.userQuote, now: b.now }) });
    } catch (e) { sendError(res, e); }
  });

  router.post('/events/:eventId/packages/plan', (req, res) => {
    try {
      const b = req.body || {};
      const planned = E161.buildTransportFiles(b.tasks || [], {
        operatingDate: b.operatingDate, statusByExamId: b.statusByExamId, now: b.now,
      });
      const ev = store.getEvent(req.params.eventId);
      const allocation = E161.allocateCap(planned.files, ev.exportedFiles, ev.capFiles);
      res.json({ ok: true, ...planned, allocation });
    } catch (e) { sendError(res, e); }
  });

  router.post('/events/:eventId/packages', (req, res) => {
    try {
      const b = req.body || {};
      let plannedFiles = b.files;
      let planMeta = null;
      if (!Array.isArray(plannedFiles)) {
        const built = E161.buildTransportFiles(b.tasks || [], { operatingDate: b.operatingDate, statusByExamId: b.statusByExamId, now: b.now });
        plannedFiles = built.files;
        planMeta = { groupCount: built.groupCount, excluded: built.excluded, oversize: built.oversize };
      }
      const out = store.createPackage({
        eventId: req.params.eventId,
        packageId: b.packageId,
        operatingDate: b.operatingDate,
        profile: b.profile,
        materialPolicy: b.materialPolicy,
        targetName: b.targetName,
        targetCode: b.targetCode,
        plannedFiles,
        now: b.now,
      });
      res.status(201).json({ ok: true, ...out, planMeta });
    } catch (e) { sendError(res, e); }
  });

  router.get('/packages/:packageId', (req, res) => {
    try {
      const pkg = store.getPackage(req.params.packageId);
      const manifest = require('fs').existsSync(path.join(store.packageDir(pkg.packageId), 'manifest.json'))
        ? JSON.parse(require('fs').readFileSync(path.join(store.packageDir(pkg.packageId), 'manifest.json'), 'utf8'))
        : null;
      res.json({ ok: true, package: pkg, manifest });
    } catch (e) { sendError(res, e); }
  });

  function deliver(req, res) {
    try {
      const b = req.body || {};
      const transport = b.transport || 'M_B_HTTP';
      const isHttpBridge = transport === 'M_B_HTTP';
      const result = store.ingestReply({
        packageId: req.params.packageId || b.packageId,
        fileNo: b.fileNo,
        raw: b.raw || b.answerText || b.text,
        sourceFileName: b.sourceFileName,
        source: b.source || (isHttpBridge ? 'doubao_emergency' : 'manual_transport'),
        transport,
        takerPlatform: b.takerPlatform || (isHttpBridge ? 'doubao_emergency' : null),
        attestation: b.attestation || (isHttpBridge ? 'doubao_emergency_http' : null),
        sourceUrl: b.sourceUrl,
        attemptId: b.attemptId,
        answeredAt: b.answeredAt,
        now: b.now,
      });
      res.status(result.ok ? (result.noop ? 200 : 201) : 422).json(result);
    } catch (e) { sendError(res, e); }
  }
  router.post('/packages/:packageId/replies', deliver);
  router.post('/bridge/deliver', deliver);

  router.post('/grants', (req, res) => {
    try {
      const b = req.body || {};
      const grant = store.createGrant({
        grantId: b.grantId, userQuote: b.userQuote, anchor: b.anchor,
        reviewerPool: b.reviewerPool, eventIds: b.eventIds, packageIds: b.packageIds, examIds: b.examIds,
        sources: b.sources, transports: b.transports, expiresAt: b.expiresAt, dailyLimit: b.dailyLimit, now: b.now,
        autoSubmit: b.autoSubmit, autoSubmitReviewerPool: b.autoSubmitReviewerPool,
      });
      res.status(201).json({ ok: true, grant });
    } catch (e) { sendError(res, e); }
  });

  router.get('/grants/:grantId', (req, res) => {
    const g = store.getGrant(req.params.grantId);
    if (!g) return res.status(404).json({ ok: false, error: 'EMERGENCY_GRANT_MISSING' });
    res.json({ ok: true, grant: g });
  });

  router.get('/candidates/:module', (req, res) => {
    if (!/^M\d{3}$/.test(req.params.module)) return res.status(400).json({ ok: false, error: 'BAD_MODULE' });
    res.json({ ok: true, module: req.params.module, candidates: store.listCandidates(req.params.module, req.query.examId) });
  });
  router.get('/candidates/:module/:feedId', (req, res) => {
    try {
      const c = store.readCandidate(req.params.module, req.params.feedId);
      if (!c) return res.status(404).json({ ok: false, error: 'CANDIDATE_NOT_FOUND' });
      res.json({ ok: true, candidate: c });
    } catch (e) { sendError(res, e); }
  });

  router.post('/candidates/:module/:feedId/adopt', (req, res) => {
    try {
      const c = store.readCandidate(req.params.module, req.params.feedId);
      if (!c) return res.status(404).json({ ok: false, error: 'CANDIDATE_NOT_FOUND' });
      c.status = 'adopted_pointer_only';
      c.adoption = { adoptedAt: new Date().toISOString(), userQuote: (req.body || {}).userQuote || null, note: '仅记录候选采用指针；不覆盖正式 feed，页面切换归第160条。' };
      require('fs').writeFileSync(store.candidatePath(req.params.module, req.params.feedId), JSON.stringify(c, null, 2) + '\n', 'utf8');
      res.json({ ok: true, candidate: c });
    } catch (e) { sendError(res, e); }
  });

  return router;
}

module.exports = { createEmergencyRouter, isLoopback };
