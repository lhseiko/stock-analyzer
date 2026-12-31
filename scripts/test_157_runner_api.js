'use strict';
const T = require('./test_157_helpers');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const feedDir = T.tmp('apifeed');
process.env.SA_EXAM_FEED_DIR = feedDir;
const F = require('../lib/feedIngest');
const Spec = require('../lib/examPaperSpecV17');
const Render = require('../lib/examPaperRenderV17');
const Routes = require('../lib/examRunnerRoutes');

function req(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {} }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { s += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(s); } catch (e) { /* raw */ } resolve({ status: res.statusCode, json, raw: s }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

T.test('runner_api', async () => {
  const root = T.tmp('apiroot');
  let server = null;
  try {
    T.copyConfigs(root);
    const ledger = path.join(root, 'exam', 'ledger');
    const app = express();
    app.use('/api/exam/runner', Routes.createRouter({ root, ledgerDir: ledger, configPath: path.join(root, 'config', 'exam-runner.json') }));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    const port = server.address().port;
    const base = '/api/exam/runner';

    // --- feed API 校验 ---
    let r = await req(port, 'GET', base + '/feed/M037/M037-601318-20261231-1530');
    T.ok(r.status === 400 && r.json.code === 'TAKER_PLATFORM_REQUIRED', 'takerPlatform required');
    r = await req(port, 'GET', base + '/feed/M037/M037-601318-20261231-1530?takerPlatform=evil');
    T.ok(r.status === 400 && r.json.code === 'BAD_TAKER_PLATFORM', 'bad platform');
    r = await req(port, 'GET', base + '/feed/M999/M037-601318-20261231-1530?takerPlatform=glm');
    T.ok(r.status === 400 && r.json.code === 'BAD_MODULE', 'bad module');
    r = await req(port, 'GET', base + '/feed/M037/M037-601318-20261231-1530?takerPlatform=glm');
    T.ok(r.status === 404 && r.json.code === 'FEED_NOT_FOUND', 'feed not found');
    const examId = 'M037-601318-20261231-1530';
    F.ingestExamFeed({
      channel: 'exam', examId, takerPlatform: 'glm',
      paper: { examId, module: 'M037', targetSlug: '601318', paperId: 'P-1', paperSha256: 'a'.repeat(64) },
      collectDate: '2026-12-31', validUntil: '2027-01-01 09:15:00', review: { reviewPass: true, decision: 'pass' },
      ingest: { ok: true, level: 'pass', examId, normalized: { valuationConclusion: 'ok', assumptions: ['a'], sources: [] }, sources: [], ttl: { kind: 'market', validUntil: '2027-01-01 09:15:00' } },
    });
    r = await req(port, 'GET', base + '/feed/M037/' + examId + '?takerPlatform=glm');
    T.ok(r.status === 200 && r.json.ok === true && r.json.feedId === examId + '-glm', 'feed read glm');
    r = await req(port, 'GET', base + '/feed/M037/' + examId + '?takerPlatform=chatgpt');
    T.ok(r.status === 404, 'chatgpt feed absent separately');

    // --- POST /papers ---
    const plan = require('../lib/examRunnerPlan').planDay({ operatingDate: '2026-12-31', profile: 'normal' });
    const task = plan.tasks.find((t) => t.examId === 'M004-601318-20261231-1530');
    const spec = Spec.buildPaperSpec(task);
    const wr = Render.writeRenderedPaper(root, spec);
    const body = {
      examId: task.examId, moduleId: 'M004', routeId: 'M004-daily', subjectKey: '601318', operatingDate: '2026-12-31',
      slot: '15:30', idempotencyKey: 'idem-api-1', renderedRelPath: wr.renderedRelPath, paperSha256: wr.paperSha256,
    };
    r = await req(port, 'POST', base + '/papers', { examId: task.examId, moduleId: 'M004', routeId: 'M004-daily', subjectKey: '601318', operatingDate: '2026-12-31', idempotencyKey: 'x' });
    T.ok(r.status === 400 && r.json.code === 'PAPER_RENDER_REQUIRED', 'render required');
    r = await req(port, 'POST', base + '/papers', Object.assign({}, body, { idempotencyKey: 'idem-badpath', renderedRelPath: '../escape.md' }));
    T.ok(r.status === 400 && r.json.code === 'BAD_RENDER_PATH', 'bad render path');
    r = await req(port, 'POST', base + '/papers', Object.assign({}, body, { idempotencyKey: 'idem-badhash', paperSha256: '0'.repeat(64) }));
    T.ok(r.status === 422 && r.json.code === 'PAPER_HASH_MISMATCH', 'hash mismatch');
    r = await req(port, 'POST', base + '/papers', body);
    T.ok(r.status === 200 && r.json.ok === true && r.json.paper && r.json.paper.examId === task.examId, 'paper created: ' + r.raw.slice(0, 200));
    T.ok(fs.existsSync(path.join(ledger, 'v17-paper-meta', task.examId + '.json')), 'paper meta frozen');
    const rReplay = await req(port, 'POST', base + '/papers', body);
    T.ok(rReplay.status === 200 && rReplay.json.noop === true, 'idempotent replay');
    r = await req(port, 'POST', base + '/papers', Object.assign({}, body, { paperSha256: '1'.repeat(64) }));
    T.ok(r.status === 409 && r.json.code === 'IDEMPOTENCY_CONFLICT', 'same idem key different content conflict');

    // GET paper
    r = await req(port, 'GET', base + '/papers/' + encodeURIComponent(task.examId));
    T.ok(r.status === 200 && r.json.ok === true && r.json.paper.state === '待出卷', 'get paper');
    r = await req(port, 'GET', base + '/papers/M004-NOPE-20261231-1530');
    T.ok(r.status === 404 && r.json.code === 'PAPER_NOT_FOUND', 'paper not found');

    // M036 依赖未满足 → 409 DEPENDENCY_UNMET（不建半卷）
    const t36 = plan.tasks.find((t) => t.examId === 'M036-601318-20261231-1555');
    const s36 = Spec.buildPaperSpec(t36);
    const w36 = Render.writeRenderedPaper(root, s36);
    r = await req(port, 'POST', base + '/papers', {
      examId: t36.examId, moduleId: 'M036', routeId: 'M036-daily', subjectKey: '601318', operatingDate: '2026-12-31',
      slot: '15:55', idempotencyKey: 'idem-m036', renderedRelPath: w36.renderedRelPath, paperSha256: w36.paperSha256, priorityClass: 'priority',
    });
    T.ok(r.status === 409 && r.json.code === 'DEPENDENCY_UNMET' && /^DEPENDENCY_UNMET:/.test(r.json.blockedReason || ''), 'M036 dependency blocked: ' + r.raw.slice(0, 200));
    T.ok(!fs.existsSync(path.join(root, 'exam', 'papers', 'v17', t36.examId + '.json')), 'no half paper for M036');

    // ops endpoints
    r = await req(port, 'POST', base + '/ops/boundary', { operatingDate: '2026-12-31', now: '2026-12-31T09:00:00+08:00', idempotencyKey: 'api-b1' });
    T.ok(r.status === 200 && r.json.ok === true, 'boundary api');
    r = await req(port, 'POST', base + '/ops/preopen', { operatingDate: '2026-12-31', now: '2026-12-31T09:21:00+08:00', idempotencyKey: 'api-p1' });
    T.ok(r.status === 200 && r.json.ok === true && r.json.evaluated === true, 'preopen api');
    r = await req(port, 'POST', base + '/ops/ttl', { now: '2026-12-31T10:00:00+08:00' });
    T.ok(r.status === 200 && r.json.ok === true, 'ttl api');
    r = await req(port, 'GET', base + '/ops/status');
    T.ok(r.status === 200 && r.json.ok === true && r.json.paperCount === 1, 'ops status');
    r = await req(port, 'GET', base + '/ops/projection');
    T.ok(r.status === 200 && r.json.ok === true && r.json.projection.moduleCount === 24, 'projection');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    T.rm(root); T.rm(feedDir);
  }
});

T.test('runner_api_r6', async () => {
  const V = require('../lib/examV17');
  const RP = require('../lib/examRulePack');
  const root = T.tmp('apiroot2');
  let server = null;
  try {
    T.copyConfigs(root);
    const ledger = path.join(root, 'exam', 'ledger');
    const router = Routes.createRouter({ root, ledgerDir: ledger, configPath: path.join(root, 'config', 'exam-runner.json') });
    // LOOPBACK_ONLY 403（中间件层对非回环地址直接拒）
    const mw = router.stack.find((l) => !l.route && typeof l.handle === 'function' && l.handle.toString().includes('LOOPBACK_ONLY'));
    let statusCode = null; let out = {};
    const fakeRes = { status(s) { statusCode = s; return this; }, json(o) { out = o; return this; } };
    mw.handle({ socket: { remoteAddress: '192.168.1.50' }, connection: { remoteAddress: '192.168.1.50' } }, fakeRes, () => { out.passed = true; });
    T.ok(statusCode === 403 && out.code === 'LOOPBACK_ONLY', 'non-loopback rejected 403 LOOPBACK_ONLY');
    const app = express();
    app.use('/api/exam/runner', router);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    const port = server.address().port;
    const base = '/api/exam/runner';
    // 24 模块与契约集合一致
    const contracts = JSON.parse(fs.readFileSync(path.join(T.ROOT, 'exam', 'answer-contracts.json'), 'utf8'));
    T.eq(V.MODULE_IDS_24.length, 24, '24 modules');
    T.eq(new Set(V.MODULE_IDS_24).size, 24, '24 unique');
    T.eq(Object.keys(contracts.modules).sort().join(), V.MODULE_IDS_24.slice().sort().join(), 'contract modules == 24 modules');
    // 四平台 feed 独立读取（deepseek/qwen/glm/chatgpt）
    const feedExamId = 'M037-600519-20261231-1530';
    const platforms = ['deepseek', 'qwen', 'glm', 'chatgpt'];
    for (const p of platforms) {
      F.ingestExamFeed({
        channel: 'exam', examId: feedExamId, takerPlatform: p,
        paper: { examId: feedExamId, module: 'M037', targetSlug: '601318', paperId: 'P-' + p, paperSha256: 'a'.repeat(64) },
        collectDate: '2026-12-31', validUntil: '2027-01-01 09:15:00', review: { reviewPass: true, decision: 'pass' },
        ingest: { ok: true, level: 'pass', examId: feedExamId, normalized: { valuationConclusion: 'ok-' + p, assumptions: ['a'], sources: [] }, sources: [], ttl: { kind: 'market', validUntil: '2027-01-01 09:15:00' } },
      });
    }
    for (const p of platforms) {
      const r = await req(port, 'GET', base + '/feed/M037/' + feedExamId + '?takerPlatform=' + p);
      T.ok(r.status === 200 && r.json.ok === true && r.json.feed.takerPlatform === p, 'feed read ' + p + ': ' + r.raw.slice(0, 120));
    }
    // M046/M052 落盘 + 读取（resolveFeedModule -> M039）
    for (const mod of ['M046', 'M052']) {
      const eid = mod + '-601318-20261231-1000';
      F.ingestExamFeed({
        channel: 'exam', examId: eid, takerPlatform: 'deepseek',
        paper: { examId: eid, module: mod, targetSlug: '601318', paperId: 'P-' + mod, paperSha256: 'b'.repeat(64) },
        collectDate: '2026-12-31', validUntil: '2027-01-01 09:15:00', review: { reviewPass: true, decision: 'pass' },
        ingest: { ok: true, level: 'pass', examId: eid, normalized: { conclusion: 'ok-' + mod }, sources: [], ttl: { kind: 'market', validUntil: '2027-01-01 09:15:00' } },
      });
      T.ok(fs.existsSync(path.join(feedDir, 'M039', eid + '.json')), mod + ' feed persisted to M039');
      const r = await req(port, 'GET', base + '/feed/' + mod + '/' + eid + '?takerPlatform=deepseek');
      T.ok(r.status === 200 && r.json.ok === true && r.json.feed.examId === eid, mod + ' feed read back');
    }
    // MODULE_REGISTRY_MISMATCH
    const origResolve = RP.resolveFeedModule;
    RP.resolveFeedModule = () => null;
    try {
      const r = await req(port, 'GET', base + '/feed/M037/' + feedExamId + '?takerPlatform=deepseek');
      T.ok(r.status === 400 && r.json.code === 'MODULE_REGISTRY_MISMATCH', 'module registry mismatch 400');
    } finally { RP.resolveFeedModule = origResolve; }
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    T.rm(root);
  }
});
