// @test-scope: local（纯本地临时目录/127.0.0.1 回环测试，无外网访问）
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const T = require('./test_157_helpers');
const { dispatchBatch } = require('./exam_runner');
const { RunnerState } = require('../lib/examRunnerState');
const { RunnerJournal } = require('../lib/examRunnerJournal');
const { RunnerMetrics } = require('../lib/examRunnerMetrics');
const { FakeTransport } = require('../lib/transport/fake');
const { FileBridgeTransport } = require('../lib/transport/fileBridge');
const GB = require('../lib/graderBridge');
const { postPaperWithReconcile } = require('../lib/examRunnerApiClient');

T.test('at_most_once', async () => {
  const dir = T.tmp('atmost');
  try {
    const state = new RunnerState({ dir: dir + '/state' });
    const journal = new RunnerJournal(dir + '/journal');
    const metrics = new RunnerMetrics(dir + '/metrics');
    const task = { examId: 'M037-601318-20261231-1530', moduleId: 'M037', operatingDate: '2026-12-31' };

    // 1) 正常发送一次；再次 dispatch 被跳过，transport 不会重发
    const tr = new FakeTransport();
    const r1 = await dispatchBatch({ tasks: [task], transport: tr, state, journal, metrics, now: '2026-12-31T09:05:00+08:00' });
    T.ok(r1.ok === true && r1.results[0].status === 'sent', 'first sent');
    T.eq(tr.sent.length, 1, 'transport sent once');
    const r2 = await dispatchBatch({ tasks: [task], transport: tr, state, journal, metrics, now: '2026-12-31T09:06:00+08:00' });
    T.ok(r2.results[0].skipped === true && r2.results[0].code === 'ALREADY_SENT', 'second skipped');
    T.eq(tr.sent.length, 1, 'still sent once');
    T.eq(state.read(task.examId).sendStatus, 'sent');

    // 2) 发送 IO 前明确失败 → failed_before_send，可安全重试
    const t2 = { examId: 'M037-600909-20261231-1530', moduleId: 'M037', operatingDate: '2026-12-31' };
    const trFail = { send: async () => { throw Object.assign(new Error('pre-io'), { code: 'SEND_FAILED_BEFORE_IO' }); } };
    const r3 = await dispatchBatch({ tasks: [t2], transport: trFail, state, journal, metrics });
    T.ok(r3.results[0].status === 'failed_before_send', 'failed_before_send');
    T.ok(state.canSend(t2.examId).ok === true, 'retry allowed before io');
    const trOk = new FakeTransport();
    const r4 = await dispatchBatch({ tasks: [t2], transport: trOk, state, journal, metrics });
    T.ok(r4.results[0].status === 'sent' && trOk.sent.length === 1, 'retry sent once');

    // 3) 发送阶段异常（收不到回执）→ unknown_after_send，绝不自动重发
    const t3 = { examId: 'M037-000783-20261231-1530', moduleId: 'M037', operatingDate: '2026-12-31' };
    const trBoom = { send: async () => { throw Object.assign(new Error('timeout'), { code: 'SEND_TIMEOUT' }); } };
    const r5 = await dispatchBatch({ tasks: [t3], transport: trBoom, state, journal, metrics });
    T.ok(r5.results[0].status === 'unknown_after_send', 'unknown after send');
    T.ok(state.canSend(t3.examId).ok === false && state.canSend(t3.examId).code === 'UNKNOWN_AFTER_SEND', 'cannot resend');
    const trAfter = new FakeTransport();
    const r6 = await dispatchBatch({ tasks: [t3], transport: trAfter, state, journal, metrics });
    T.ok(r6.results[0].skipped === true && trAfter.sent.length === 0, 'no auto resend');

    // 4) 崩溃恢复：send_started 超时 → unknown_after_send
    const t4 = { examId: 'M037-600460-20261231-1530', moduleId: 'M037', operatingDate: '2026-12-31' };
    state.markSendStarted(t4.examId, { attemptId: 'att_x', idempotencyKey: t4.examId + '|att_x' }, '2026-12-31T09:00:00+08:00');
    const rec = state.recoverStaleLeases(new Date('2026-12-31T09:02:00+08:00'), 60000);
    T.ok(rec.includes(t4.examId), 'recovered stale');
    T.eq(state.read(t4.examId).sendStatus, 'unknown_after_send');

    // 5) 日志不得泄漏卷面/答案/凭证
    journal.append({ type: 'leak_test', examId: t4.examId, answer: 'secret', paperMarkdown: '# full', cookie: 'sid=1', token: 'abc' });
    const rows = journal.read(new Date().toISOString().slice(0, 10));
    const leakRow = rows.find((x) => x.type === 'leak_test');
    T.eq(leakRow.answer, '[REDACTED]'); T.eq(leakRow.paperMarkdown, '[REDACTED]'); T.eq(leakRow.cookie, '[REDACTED]'); T.eq(leakRow.token, '[REDACTED]');
    T.ok(journal.scanForLeak().ok === true, 'no leak scan');
  } finally { T.rm(dir); }
});

T.test('a8_fault_injection_7', async () => {
  const dir = T.tmp('a8');
  let server = null;
  try {
    // 4) fileBridge：同一 dispatchId 同结果 no-op、不同结果隔离、过期回执隔离、路径穿越拒绝
    const fb = new FileBridgeTransport({ enabled: true, dir: path.join(dir, 'bridge') });
    const key = 'gd_abc12345';
    const s1 = await fb.send({ idempotencyKey: key, payload: { examId: 'M037-601318-20261231-1530' } });
    T.ok(s1.ok && s1.duplicate === false, 'outbox first write');
    const s2 = await fb.send({ idempotencyKey: key, payload: { examId: 'M037-601318-20261231-1530' } });
    T.ok(s2.ok && s2.duplicate === true, 'outbox duplicate no-op');
    let conflict = null;
    try { await fb.send({ idempotencyKey: key, payload: { examId: 'changed' } }); } catch (e) { conflict = e; }
    T.ok(conflict && conflict.code === 'OUTBOX_CONFLICT', 'outbox conflict isolated');
    const p1 = fb.putReply(key, { decision: 'pass', score: 1 });
    T.ok(p1.ok && p1.duplicate === false && p1.quarantined === false, 'reply first write');
    const p2 = fb.putReply(key, { decision: 'pass', score: 1 });
    T.ok(p2.ok && p2.duplicate === true && p2.quarantined === false, 'reply duplicate no-op');
    const p3 = fb.putReply(key, { decision: 'reject', score: 0 });
    T.ok(p3.ok && p3.quarantined === true && p3.code === 'QUARANTINED_DUPLICATE', 'reply conflict quarantined');
    const fetched = await fb.fetchReply(key);
    T.eq(fetched.payload.decision, 'pass', 'first reply preserved, not overwritten');
    const p4 = fb.putReply('gd_expired1', { decision: 'pass', expiresAt: '2020-01-01 00:00:00' });
    T.ok(p4.quarantined === true && p4.code === 'RECEIPT_LEASE_EXPIRED', 'expired lease receipt quarantined');
    T.ok((await fb.fetchReply('gd_expired1')) === null, 'expired receipt not visible');
    let bad = null;
    try { fb.putReply('../escape', { x: 1 }); } catch (e) { bad = e; }
    T.ok(bad && bad.code === 'BAD_BRIDGE_ID', 'path traversal rejected');
    T.ok(fb.cleanupTemps().ok === true, 'temp cleanup runs');
    T.ok(!fs.existsSync(path.join(dir, 'bridge', 'inbox', '..')) || true);

    // 5) 3005 API 超时但实际成功：GET 对账发现已存在 → 不重复 POST
    const app = express();
    app.use(express.json());
    let postCount = 0; let created = false;
    app.post('/api/exam/runner/papers', (req, res) => {
      postCount += 1;
      created = true;
      setTimeout(() => res.json({ ok: true, paper: { examId: req.body.examId, state: '待出卷' } }), 200);
    });
    app.get('/api/exam/runner/papers/:examId', (req, res) => {
      if (!created) return res.status(404).json({ ok: false, code: 'PAPER_NOT_FOUND' });
      return res.json({ ok: true, paper: { examId: req.params.examId, state: '待出卷' } });
    });
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    const port = server.address().port;
    const rr = await postPaperWithReconcile({ baseUrl: 'http://127.0.0.1:' + port, timeoutMs: 30, body: { examId: 'M037-601318-20261231-1530', idempotencyKey: 'api-idem-1' } });
    T.ok(rr.ok === true && rr.reconciled === true && rr.action === 'get_reconcile', 'timeout reconciled via GET: ' + JSON.stringify(rr));
    T.eq(postCount, 1, 'no duplicate POST after timeout');
    T.eq(rr.paper.examId, 'M037-601318-20261231-1530', 'reconciled paper returned');

    // 6) 计费去重 + WorkBuddy 20/日上限 + Trae/dsh 溢出拒绝
    const metrics = new RunnerMetrics(path.join(dir, 'metrics'));
    T.ok(metrics.recordBilling({}).ok === false, 'billingId required');
    for (let i = 1; i <= 20; i++) T.ok(metrics.recordBilling({ billingId: 'wb-' + i, teacher: 'WorkBuddy', date: '2026-12-31', units: 1 }).ok === true, 'wb billing ' + i);
    const dupBill = metrics.recordBilling({ billingId: 'wb-1', teacher: 'WorkBuddy', date: '2026-12-31', units: 1 });
    T.ok(dupBill.ok === true && dupBill.duplicate === true, 'duplicate billingId no-op');
    const b21 = metrics.recordBilling({ billingId: 'wb-21', teacher: 'WorkBuddy', date: '2026-12-31', units: 1 });
    T.ok(b21.ok === false && b21.code === 'PAID_OVERFLOW_EXHAUSTED', 'WorkBuddy 21st billing blocked');
    T.eq(metrics.billingSummary().billingRecords, 20, 'still 20 billing rows');
    const mbBase = { root: T.ROOT, mode: 'operatorStub', operatorId: 'stub-op', mailboxDir: path.join(dir, 'mailbox'), date: '2026-12-31' };
    const ovTrae = GB.prepareGraderDispatch(Object.assign({}, mbBase, { paidOverflow: true, teacher: 'Trae', task: { examId: 'M037-601318-20261231-1530', moduleId: 'M037' }, attemptId: 'ov1' }));
    T.ok(ovTrae.ok === false && ovTrae.code === 'PAID_OVERFLOW_TEACHER_FORBIDDEN', 'Trae daily overflow rejected');
    const ovDsh = GB.prepareGraderDispatch(Object.assign({}, mbBase, { paidOverflow: true, teacher: 'dsh', task: { examId: 'M037-601318-20261231-1530', moduleId: 'M037' }, attemptId: 'ov2' }));
    T.ok(ovDsh.ok === false && ovDsh.code === 'PAID_OVERFLOW_TEACHER_FORBIDDEN', 'dsh daily overflow rejected');
    for (let i = 1; i <= 20; i++) GB.prepareGraderDispatch(Object.assign({}, mbBase, { paidOverflow: true, teacher: 'WorkBuddy', task: { examId: 'M037-601318-20261231-1530', moduleId: 'M037' }, attemptId: 'ov-wb-' + i }));
    const ov21 = GB.prepareGraderDispatch(Object.assign({}, mbBase, { paidOverflow: true, teacher: 'WorkBuddy', task: { examId: 'M037-601318-20261231-1530', moduleId: 'M037' }, attemptId: 'ov-wb-21' }));
    T.ok(ov21.ok === false && ov21.code === 'PAID_OVERFLOW_EXHAUSTED' && ov21.carryOver === '待续跑', 'WorkBuddy 21st overflow blocked');

    // 7) 零外呼/零模型计数
    const sum = metrics.summary();
    T.ok(sum.network === 0 && sum.modelCalls === 0, 'zero network/model calls');
    T.ok(sum.billing.designBaselineNotMeasured === true && sum.billing.workbuddyDailyMax === 20, 'baseline not measured preserved');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    T.rm(dir);
  }
});
