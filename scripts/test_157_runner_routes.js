'use strict';
const T = require('./test_157_helpers');
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const express = require('express');
const V = require('../lib/examV17');
const Ops = require('../lib/examV17Ops');
const Routes = require('../lib/examRunnerRoutes');

function req(port, method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const hs = Object.assign({}, headers);
    if (data) { hs['Content-Type'] = 'application/json'; hs['Content-Length'] = data.length; }
    const r = http.request({ host: '127.0.0.1', port, path: '/api/exam/runner' + p, method, headers: hs }, (res) => {
      let s = ''; res.setEncoding('utf8'); res.on('data', (c) => { s += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (_) { /* ignore */ } resolve({ status: res.statusCode, json: j, raw: s }); });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}
function listen(app) {
  return new Promise((resolve) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => resolve(s)); });
}

T.test('runner_routes_controlled_c8', async () => {
  const root = T.tmp('routes');
  let server = null;
  try {
    T.copyConfigs(root);
    const contracts = V.loadAnswerContracts();
    const c = contracts.modules.M037;
    const store = new V.PaperStore(path.join(root, 'exam', 'papers', 'v17'));
    const ledger = path.join(root, 'exam', 'ledger');
    const ops = Ops.createV17Ops({ root, store, ledgerDir: ledger });
    const examId = 'M037-601318-20261231-1530';
    store.createPaper({ examId, moduleId: 'M037', routeId: 'M037-daily', scopeKey: '601318', tradeDate: '2026-12-31', priorityClass: 'normal' });
    const metaDir = path.join(ledger, 'v17-paper-meta');
    fs.mkdirSync(metaDir, { recursive: true });
    fs.writeFileSync(path.join(metaDir, examId + '.json'), JSON.stringify({
      examId, moduleId: 'M037', operatingDate: '2026-12-31', priorityClass: 'normal', validUntil: '2027-01-02 09:15:00',
    }, null, 2));
    const app = express();
    app.use('/api/exam/runner', Routes.createRouter({ root, ops, config: ops.config || JSON.parse(fs.readFileSync(path.join(root, 'config', 'exam-runner.json'), 'utf8')) }));
    server = await listen(app);
    const port = server.address().port;
    const H = (k) => ({ 'X-Idempotency-Key': k });
    const id1 = 'route-idem-0001';

    // 全部受控写端点必须带幂等键，且格式正确
    let r = await req(port, 'POST', `/papers/${examId}/transition`, { to: '已出卷' });
    T.ok(r.status === 400 && r.json.code === 'IDEMPOTENCY_KEY_REQUIRED', 'missing idempotency rejected');
    r = await req(port, 'POST', `/papers/${examId}/transition`, { to: '已出卷' }, H('short'));
    T.ok(r.status === 400 && r.json.code === 'IDEMPOTENCY_KEY_INVALID', 'short idempotency rejected');

    // transition：合法、幂等重放、同键异体冲突、禁止目标 403
    r = await req(port, 'POST', `/papers/${examId}/transition`, { to: '已出卷', reason: 'runner_issued' }, H(id1));
    T.ok(r.status === 200 && r.json.ok === true && r.json.replay === false && r.json.paper.state === '已出卷', 'transition ok: ' + r.raw);
    r = await req(port, 'POST', `/papers/${examId}/transition`, { to: '已出卷', reason: 'runner_issued' }, H(id1));
    T.ok(r.status === 200 && r.json.replay === true && r.json.paper.state === '已出卷', 'transition replay');
    r = await req(port, 'POST', `/papers/${examId}/transition`, { to: '已出卷', reason: 'changed' }, H(id1));
    T.ok(r.status === 409 && r.json.code === 'IDEMPOTENCY_CONFLICT', 'transition idempotency conflict');
    r = await req(port, 'POST', `/papers/${examId}/transition`, { to: '未交卷', reason: 'forbidden' }, H('route-idem-forbidden-01'));
    T.ok(r.status === 403 && r.json.code === 'RUNNER_TRANSITION_NOT_ALLOWED', 'forbidden transition');
    r = await req(port, 'POST', '/papers/M037-missing-000/transition', { to: '已出卷' }, H('route-idem-missing-01'));
    T.ok(r.status === 404 && r.json.code === 'PAPER_NOT_FOUND', 'missing paper 404');
    r = await req(port, 'POST', `/papers/${examId}/transition`, '{bad json', H('route-idem-badjson-01'));
    T.ok(r.status === 400 && r.json.code === 'BAD_JSON', 'bad json 400: ' + r.status + ' ' + r.raw);

    // attempts：状态合法性、幂等重放、冲突
    r = await req(port, 'POST', `/papers/${examId}/transition`, { to: '作答中' }, H('route-idem-doing-01'));
    T.ok(r.status === 200 && r.json.paper.state === '作答中', 'transition doing');
    r = await req(port, 'POST', `/papers/${examId}/attempts`, { attemptId: 'att_route_1', state: 'submitted', platform: 'glm', transport: 'fake' }, H('route-idem-attempt-01'));
    T.ok(r.status === 200 && r.json.ok === true && r.json.replay === false && r.json.attempt.attemptId === 'att_route_1', 'attempt ok: ' + r.raw);
    T.ok(r.json.paper.state === '校验中', 'attempt moves paper to checking');
    r = await req(port, 'POST', `/papers/${examId}/attempts`, { attemptId: 'att_route_1', state: 'submitted', platform: 'glm', transport: 'fake' }, H('route-idem-attempt-02'));
    T.ok(r.status === 200 && r.json.replay === true, 'attempt existing replay: ' + r.status + ' ' + r.raw);
    r = await req(port, 'POST', `/papers/${examId}/attempts`, { attemptId: 'att_route_1', state: 'submitted', platform: 'qwen' }, H('route-idem-attempt-03'));
    T.ok(r.status === 409 && r.json.code === 'ATTEMPT_CONFLICT', 'attempt conflict');

    // answers + answer attempts
    const answerId = 'ans_route_test_0001';
    const meta = {
      answerId, answerKey: 'ak_route_0001', questionKey: 'qk_route_0001',
      answerContractId: c.answerContractId, answerContractVersion: c.answerContractVersion, rubricVersion: c.rubricVersion,
      scope: 'exam', period: '2026-12-31', sourceModuleId: 'M037', sourceExamId: examId, attemptId: 'att_route_1', ttlExpiry: '2027-01-02 09:15:00',
    };
    r = await req(port, 'POST', '/answers', meta, H('route-idem-answer-01'));
    T.ok(r.status === 201 && r.json.ok === true && r.json.answerId === answerId, 'answer create: ' + r.raw);
    r = await req(port, 'POST', '/answers', meta, H('route-idem-answer-01'));
    T.ok(r.status === 201 && r.json.replay === true, 'answer replay');
    const attemptBody = {
      attemptId: 'att_route_1', state: 'submitted', rawAnswerRef: answerId + '#raw', formattedAnswerRef: answerId + '#att_route_1',
      formattedAnswer: { valuationConclusion: '估值合理', assumptions: ['假设A'], sources: [{ url: 'https://www.cninfo.com.cn/x', date: '2026-12-31' }] },
      validationLevel: 'pass', transportMetaDigest: 'a'.repeat(64),
    };
    r = await req(port, 'POST', `/answers/${answerId}/attempts`, attemptBody, H('route-idem-answer-attempt-01'));
    T.ok(r.status === 200 && r.json.ok === true && r.json.replay === false, 'answer attempt fill: ' + r.raw);
    r = await req(port, 'POST', `/answers/${answerId}/attempts`, attemptBody, H('route-idem-answer-attempt-02'));
    T.ok(r.status === 200 && r.json.replay === true, 'answer attempt replay');
    r = await req(port, 'POST', '/answers/ans_missing_0001/attempts', attemptBody, H('route-idem-answer-attempt-03'));
    T.ok(r.status === 404 && r.json.code === 'ANSWER_NOT_FOUND', 'answer not found');

    // review：缺 attempt 404、合法通过、冲突 409
    r = await req(port, 'POST', `/papers/${examId}/review`, { attemptId: 'att_nope', review: { decision: 'pass' } }, H('route-idem-review-00'));
    T.ok(r.status === 404 && r.json.code === 'ATTEMPT_NOT_FOUND', 'review attempt missing');
    const review = { decision: 'pass', panel: { quorum: true } };
    r = await req(port, 'POST', `/papers/${examId}/review`, { attemptId: 'att_route_1', review }, H('route-idem-review-01'));
    T.ok(r.status === 200 && r.json.ok === true && r.json.reviewPass === true && r.json.replay === false, 'review pass: ' + r.raw);
    T.ok(r.json.paper && r.json.paper.state === '已回填', 'review pass auto backfilled');
    r = await req(port, 'POST', `/papers/${examId}/review`, { attemptId: 'att_route_1', review }, H('route-idem-review-02'));
    T.ok(r.status === 200 && r.json.reviewPass === true && r.json.replay === true, 'review replay');
    r = await req(port, 'POST', `/papers/${examId}/review`, { attemptId: 'att_route_1', review: { decision: 'reject' } }, H('route-idem-review-03'));
    T.ok(r.status === 409 && r.json.code === 'REVIEW_CONFLICT', 'review conflict');

    // scheduler-resume：缺 confirm/operator/reason 409；非 overflow 状态幂等 noop
    r = await req(port, 'POST', '/ops/scheduler-resume', { confirm: false }, H('route-idem-resume-01'));
    T.ok(r.status === 409 && r.json.code === 'RESUME_NOT_READY', 'resume requires confirm/operator/reason');
    const cfgFile = path.join(root, 'config', 'exam-runner.json');
    const cfgObj = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    const sf = path.resolve(root, cfgObj.scheduler.schedulerStatePath);
    fs.mkdirSync(path.dirname(sf), { recursive: true });
    const prev = require('../lib/cnTradingCalendar').previousTradingDay('2026-12-31');
    fs.writeFileSync(sf, JSON.stringify({ boundaryClosedThrough: prev, preopenEvaluatedThrough: prev, overflow: null }, null, 2));
    r = await req(port, 'POST', '/ops/scheduler-resume', { confirm: true, operatorId: 'op1', reason: 'test', idempotencyKey: 'route-idem-resume-02' }, H('route-idem-resume-02'));
    T.ok(r.status === 200 && r.json.ok === true && r.json.noop === true, 'resume no overflow noop');
    // 缺口 11 个交易日且无任何成功 ops 证据 → 不得跳缺/清空，返回 409 RESUME_NOT_READY
    fs.writeFileSync(sf, JSON.stringify({ boundaryClosedThrough: '2026-12-01', preopenEvaluatedThrough: '2026-12-01', overflow: { count: 11, limit: 10 } }, null, 2));
    r = await req(port, 'POST', '/ops/scheduler-resume', { confirm: true, operatorId: 'op1', reason: 'test', idempotencyKey: 'route-idem-resume-03' }, H('route-idem-resume-03'));
    T.ok(r.status === 409 && r.json.code === 'RESUME_NOT_READY', 'resume without evidence refused: ' + r.raw);
    const stAfter = JSON.parse(fs.readFileSync(sf, 'utf8'));
    T.eq(stAfter.boundaryClosedThrough, '2026-12-01', 'resume did not skip gaps');
    T.ok(stAfter.overflow && stAfter.overflow.count === 11, 'resume did not clear overflow');

    // 非 loopback 拒绝（若本机有非内部 IPv4，经该地址访问预期 403）
    const lan = Object.values(os.networkInterfaces()).flat().find((x) => x && x.family === 'IPv4' && !x.internal);
    if (lan) {
      const s2 = await new Promise((resolve) => { const s = http.createServer(app); s.listen(0, '0.0.0.0', () => resolve(s)); });
      try {
        const rl = await new Promise((resolve, reject) => {
          const q = http.request({ host: lan.address, port: s2.address().port, path: `/api/exam/runner/papers/${examId}`, method: 'GET' }, (res) => { let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve({ status: res.statusCode, raw: s })); });
          q.on('error', reject); q.end();
        });
        T.ok(rl.status === 403 && /LOOPBACK_ONLY/.test(rl.raw), 'non-loopback rejected');
      } catch (_) { /* 宿主网络不可达时跳过 */ } finally { await new Promise((r2) => s2.close(r2)); }
    }
  } finally {
    if (server) await new Promise((r2) => server.close(r2));
    T.rm(root);
  }
});

T.test('runner_api_timeout_reconcile_contract', async () => {
  // 仅验证 API 客户端契约：POST 一次、超时只 GET 对账、409 不重试
  const Api = require('../lib/examRunnerApiClient');
  const root = T.tmp('apic');
  let server = null;
  try {
    T.copyConfigs(root);
    const store = new V.PaperStore(path.join(root, 'exam', 'papers', 'v17'));
    const ledger = path.join(root, 'exam', 'ledger');
    const ops = Ops.createV17Ops({ root, store, ledgerDir: ledger });
    const examId = 'M037-601318-20261231-1530';
    store.createPaper({ examId, moduleId: 'M037', routeId: 'M037-daily', scopeKey: '601318', tradeDate: '2026-12-31', priorityClass: 'normal' });
    let posts = 0;
    const app = express();
    app.use(express.json());
    app.use('/api/exam/runner', (req2, res, next) => { if (req2.method === 'POST') posts++; return next(); });
    app.use('/api/exam/runner', Routes.createRouter({ root, ops, config: ops.config }));
    server = await listen(app);
    const base = 'http://127.0.0.1:' + server.address().port;
    let r = await Api.postTransition(base, examId, { to: '已出卷', reason: 'runner_issued' }, { idempotencyKey: 'api-idem-0001', timeoutMs: 1000 });
    T.ok(r.ok === true && r.postCount === 1 && posts === 1, 'normal POST once');
    // 409 不重试：同键异体
    const before = posts;
    r = await Api.postTransition(base, examId, { to: '已出卷', reason: 'other' }, { idempotencyKey: 'api-idem-0001', timeoutMs: 1000 });
    T.ok(r.ok === false && r.status === 409 && r.code === 'IDEMPOTENCY_CONFLICT' && posts === before + 1 && r.retryable === false, '409 not retried');
    // 超时 GET 对账：用一个延迟 50ms 的代理，POST 已落盘后调用方 10ms 超时
    const proxy = http.createServer((q, s) => {
      const chunks = [];
      q.on('data', (c) => chunks.push(c));
      q.on('end', () => {
        const data = Buffer.concat(chunks);
        const fwd = http.request({ host: '127.0.0.1', port: server.address().port, path: q.url, method: q.method, headers: q.headers }, (rs) => {
          const rsChunks = []; rs.on('data', (c) => rsChunks.push(c));
          rs.on('end', () => { const out = () => { s.writeHead(rs.statusCode, rs.headers); s.end(Buffer.concat(rsChunks)); }; if (q.method === 'POST') setTimeout(out, 120); else out(); });
        });
        fwd.on('error', () => { s.writeHead(502); s.end('{}'); });
        if (data.length) fwd.write(data); fwd.end();
      });
    });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      const pbase = 'http://127.0.0.1:' + proxy.address().port;
      const pbefore = posts;
      r = await Api.postTransition(pbase, examId, { to: '作答中', reason: 'runner_dispatched' }, { idempotencyKey: 'api-idem-0002', timeoutMs: 50 });
      T.ok(r.ok === true && r.reconciled === true && r.postCount === 1 && posts === pbefore + 1, 'timeout reconciled via GET once, postCount=1: ' + JSON.stringify(r));
      const pstate = ops.getPaper(examId);
      T.ok(pstate.ok === true && pstate.paper.state === '作答中', 'paper transitioned to doing');
    } finally { await new Promise((resolve) => proxy.close(resolve)); }
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    T.rm(root);
  }
});
