#!/usr/bin/env node
// @test-scope: local
'use strict';
/** 第155条 v17 R1+R2 行为/HTTP 测试：车道/路由校验 + /api/exam 运行时接口真实接线（临时目录，零模型、零网络外部请求） */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const H = require('./helpers/test155_v17');
const S = H.makeSuite('test_155_v15_routes_platform');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'exam155-http-'));
process.env.SA_EXAM_DIR = tmp;
const V = require('../lib/examV17');
const examRoutes = require('../lib/examRoutes');

function req(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {};
    const r = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => { let parsed = null; try { parsed = JSON.parse(buf); } catch (_) { parsed = buf; } resolve({ status: res.statusCode, body: parsed }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  // --- 车道/路由/键行为 ---
  const limits = V.loadExamLimits();
  S.ok(V.validateLanes({ lanes: limits.lanes }).ok === true, '默认 4 平台车道行为校验通过');
  const dup = JSON.parse(JSON.stringify(limits.lanes)); dup[1].platformKey = dup[0].platformKey;
  S.ok(V.validateLanes({ lanes: dup }).errors.some((e) => e.code === 'LANE_PLATFORM_DUPLICATE'), '负向：重复 platformKey 被拒收');
  const dupW = JSON.parse(JSON.stringify(limits.lanes)); dupW[1].windows[0].windowId = dupW[0].windows[0].windowId;
  S.ok(V.validateLanes({ lanes: dupW }).errors.some((e) => e.code === 'TAKER_IDENTITY_DUPLICATE'), '负向：重复窗口身份被拒收');
  const no603014 = JSON.parse(JSON.stringify(limits.lanes)); no603014.find((x) => x.laneId === 'chatgpt-D').assignedSymbols = ['603288'];
  S.ok(V.validateLanes({ lanes: no603014 }).ok === false, '负向：chatgpt-D 缺 603014 被拒收');
  let threw = null; try { V.deriveKProfile(8); } catch (e) { threw = e.code; }
  S.ok(threw === 'K_OUT_OF_RANGE', '负向：K=8 被 K_OUT_OF_RANGE 拒收');
  const contracts = V.loadAnswerContracts();
  const qk = V.buildQuestionKey({
    questionFamily: 'single_stock_qualitative', promptFamily: 'ai_answer_family', promptVersion: 'v1',
    questionText: '个股定性', promptText: '按 schema', scope: { symbol: '601318' }, period: { asOf: '2026-12-30' },
    materials: [], answerContractId: 'AC-M038', answerContractVersion: 'v1', rubricVersion: 'rv-v17-1',
  }, contracts);
  S.ok(/^[0-9a-f]{64}$/.test(qk.questionKey), 'buildQuestionKey 行为输出合法哈希');
  let qErr = null; try { V.buildQuestionKey({ questionFamily: 'M038_open', promptFamily: 'ai_answer_family', questionText: 'x', promptText: 'y' }, { questionFamilies: ['M038_open'], promptFamilies: contracts.promptFamilies }); } catch (e) { qErr = e.code; }
  S.ok(qErr === 'MODULE_BOUND_QUESTION_FAMILY', '负向：模块绑定题型族被拒收');

  // --- /api/exam 运行时 HTTP 接线 ---
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/exam', examRoutes);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (m, p, b) => req(port, m, p, b);

  let res = await call('GET', '/api/exam/config');
  S.ok(res.status === 200 && res.body && res.body.examMode === 'paper_only_v17' && res.body.noLocalFallback === true, 'HTTP GET /api/exam/config 200 examMode=paper_only_v17/noLocalFallback=true');
  res = await call('GET', '/api/exam/trust/verify');
  S.ok(res.status === 200 && res.body.ok === true && typeof res.body.digest === 'string', 'HTTP GET /api/exam/trust/verify 200 G4 信任锚校验通过');
  res = await call('GET', '/api/exam/plan/baselines');
  S.ok(res.status === 200 && res.body.baselines.priority29.e2e === 725, 'HTTP GET /api/exam/plan/baselines 返回容量基线 priority29=725');
  res = await call('POST', '/api/exam/plan/primary-review', { normalCount: 37 });
  S.ok(res.status === 200 && res.body.doubao === 21 && res.body.paid.WorkBuddy === 16 && res.body.paid.total === 16 && res.body.paid.Trae === undefined, 'HTTP POST /api/exam/plan/primary-review 返回主审规划 21+WB16 total16');

  // 共享答卷：去重/拒收追加/格式修复/投影
  const ak = V.buildAnswerKey({ questionKey: qk.questionKey, answerContractId: 'AC-M038', answerContractVersion: 'v1', rubricVersion: 'rv-v17-1' });
  const meta = { answerKey: ak.answerKey, answerId: ak.answerId, questionKey: qk.questionKey, answerContractId: 'AC-M038', answerContractVersion: 'v1', rubricVersion: 'rv-v17-1', sourceModuleId: 'M038', sourceExamId: 'HTTP-EX' };
  const good038 = { earningsSummary: '营收同比增长', keyMetrics: [{ metricRef: 'revenue', interpretation: '增速回升' }], period: '2026Q3', sources: ['公司公告'] };
  res = await call('POST', '/api/exam/answers', meta);
  S.ok(res.status === 201 && res.body.ok === true && res.body.reused === false && res.body.object.attempts.length === 1, 'HTTP POST /api/exam/answers 首次创建共享答卷 201');
  res = await call('POST', '/api/exam/answers', meta);
  S.ok(res.status === 409 && res.body.error === 'DUP_ANSWER_FETCH', 'HTTP 负向：活动答卷重复请求 409 DUP_ANSWER_FETCH');
  res = await call('POST', '/api/exam/answers/' + ak.answerId + '/attempts', { attemptId: 'att_rej', state: 'rejected' });
  S.ok(res.status === 200 && res.body.answer.state === 'rejected' && res.body.answer.attempts.length === 2, 'HTTP POST /api/exam/answers/:id/attempts 拒收追加 200');
  res = await call('POST', '/api/exam/answers', Object.assign({}, meta, { attemptId: 'att_new' }));
  S.ok(res.status === 200 && res.body.reused === true && res.body.appendedAttempt === true && res.body.object.attempts.length === 3, 'HTTP 拒收后同 answerId 追加新 attempt 200');
  res = await call('POST', '/api/exam/answers/repair-format', { moduleId: 'M038', rawAnswer: '```json\n{"earnings_summary":"营收同比增长","keyMetrics":[{"metricRef":"revenue","interpretation":"增速回升"}],"period":"2026Q3","sources":["公司公告"]}\n```' });
  S.ok(res.status === 200 && res.body.ok === true && res.body.formattedAnswer.earningsSummary === '营收同比增长' && res.body.repairer.noNewFacts === true, 'HTTP POST /api/exam/answers/repair-format 格式修复 200');
  res = await call('POST', '/api/exam/answers/repair-format', { moduleId: 'M038', rawAnswer: JSON.stringify({ earningsSummary: '营收同比增长', keyMetrics: [{ metricRef: 'revenue', interpretation: '增', value: 1 }], period: '2026Q3', sources: [] }) });
  S.ok(res.status === 422 && res.body.ok === false, 'HTTP 负向：格式修复遇 G8 数值返回 422 不通过');
  res = await call('POST', '/api/exam/answers/' + ak.answerId + '/bind', { moduleId: 'M038', examId: 'HTTP-EX', projectionSchema: H.readJSON('exam/schemas/S-M038-v1.v1.json').value, data: good038 });
  S.ok(res.status === 200 && res.body.ok === true && res.body.moduleBindings.some((x) => x.moduleId === 'M038'), 'HTTP POST /api/exam/answers/:id/bind 投影校验通过并绑定模块');
  res = await call('POST', '/api/exam/answers/' + ak.answerId + '/bind', { moduleId: 'M038', examId: 'HTTP-EX2', projectionSchema: H.readJSON('exam/schemas/S-M038-v1.v1.json').value, data: { earningsSummary: '缺字段' } });
  S.ok(res.status === 409 && res.body.error === 'PROJECTION_INVALID', 'HTTP 负向：投影缺字段 409 PROJECTION_INVALID');

  // Paper/attempt/CAS 流程
  res = await call('POST', '/api/exam/papers', { examId: 'HTTP-EX-1', moduleId: 'M038' });
  S.ok(res.status === 201 && res.body.reused === false && res.body.paper.state === '待出卷', 'HTTP POST /api/exam/papers 创建试卷 201');
  res = await call('POST', '/api/exam/papers/HTTP-EX-1/transition', { to: '已出卷', reason: 'issued' });
  S.ok(res.status === 200 && res.body.paper.state === '已出卷', 'HTTP POST /api/exam/papers/:id/transition 待出卷→已出卷');
  res = await call('POST', '/api/exam/papers/HTTP-EX-1/attempts', { attemptId: 'a1', formattedAnswer: good038 });
  S.ok(res.status === 200 && res.body.paper.state === '校验中' && res.body.paper.activeAttemptId === 'a1', 'HTTP POST /api/exam/papers/:id/attempts 收卷转校验中');
  res = await call('POST', '/api/exam/papers/HTTP-EX-1/review', { attemptId: 'a1', review: { decision: 'reject', reviewPass: true, graderId: 'Trae' } });
  S.ok(res.status === 200 && res.body.paper.state === '已拒收' && res.body.paper.reviewPass === false, 'HTTP 负向：review reject + reviewPass:true 派生 false 并转已拒收');
  res = await call('POST', '/api/exam/papers', { examId: 'HTTP-EX-2', moduleId: 'M038' });
  await call('POST', '/api/exam/papers/HTTP-EX-2/transition', { to: '已出卷' });
  await call('POST', '/api/exam/papers/HTTP-EX-2/attempts', { attemptId: 'a1', formattedAnswer: good038 });
  res = await call('POST', '/api/exam/papers/HTTP-EX-2/review', { attemptId: 'a1', review: { decision: 'pass', graderId: 'Trae' } });
  S.ok(res.status === 200 && res.body.paper.state === '已回填' && res.body.paper.reviewPass === true, 'HTTP attachReview pass 转已回填并派生 reviewPass=true');
  res = await call('GET', '/api/exam/papers/HTTP-EX-2/display');
  S.ok(res.status === 200 && res.body.ok === true && res.body.reviewPass === true && res.body.fields.earningsSummary === good038.earningsSummary, 'HTTP GET /api/exam/papers/:id/display 投影展示外部字段');
  res = await call('GET', '/api/exam/papers/HTTP-EX-1/display');
  S.ok(res.status === 200 && res.body.reviewPass === false && res.body.fields === null, 'HTTP 负向：拒收试卷投影展示 reviewPass=false 且 fields=null（不因带 formattedAnswer 泄露）');

  // CAS 单主审占位 + G4 fail-closed
  res = await call('POST', '/api/exam/graders/claim', { examId: 'HTTP-EX-2', attemptId: 'a1', graderId: 'Trae' });
  S.ok(res.status === 200 && res.body.ok === true && /^lease_/.test(res.body.lease.leaseId) && res.body.lease.claimedAt && res.body.lease.expiresAt && res.body.lease.graderRole === 'primary', 'HTTP POST /api/exam/graders/claim 首次单主审占位成功返回租约');
  res = await call('POST', '/api/exam/graders/claim', { examId: 'HTTP-EX-2', attemptId: 'a1', graderId: 'WorkBuddy' });
  S.ok(res.status === 409 && res.body.error === 'SINGLE_PRIMARY_MULTIPLE_GRADERS', 'HTTP 负向：第二次并发主审占位 409 SINGLE_PRIMARY_MULTIPLE_GRADERS');

  // 会审
  res = await call('POST', '/api/exam/panel/select', { primaryGraderId: 'WorkBuddy', needAdditional: 3, quotas: { WorkBuddy: 20, Trae: 20, dsh: 20, 豆包: 50 }, panelEnabled: { WorkBuddy: true, Trae: true, dsh: true, 豆包: true } });
  S.ok(res.status === 200 && JSON.stringify(res.body.members) === JSON.stringify(['Trae', 'dsh', '豆包']), 'HTTP POST /api/exam/panel/select 按 WorkBuddy→Trae→dsh→豆包 选员');
  res = await call('POST', '/api/exam/panel/tally', { votes: [{ graderId: 'WorkBuddy', decision: 'pass' }, { graderId: 'Trae', decision: 'pass' }, { graderId: 'dsh', decision: 'pass' }, { graderId: '豆包', decision: 'reject' }] });
  S.ok(res.status === 200 && res.body.decision === 'pass' && res.body.reviewPass === true, 'HTTP POST /api/exam/panel/tally 4票3pass1reject→pass');

  // 单一真源 / 运营日边界
  res = await call('POST', '/api/exam/data/single-source', { dataKey: '601318|close|2026-12-30|em-api|daily', value: { close: 10.5 }, opts: { ttl: 60, moduleId: 'M099' } });
  S.ok(res.status === 200 && res.body.row.value.close === 10.5 && res.body.row.cached === false, 'HTTP POST /api/exam/data/single-source 首次取数返回 10.5');
  res = await call('POST', '/api/exam/data/single-source', { dataKey: '601318|close|2026-12-30|em-api|daily', value: { close: 99 }, opts: { ttl: 60, moduleId: 'M099' } });
  S.ok(res.status === 200 && res.body.row.cached === true && res.body.row.value.close === 10.5 && res.body.warnings.length >= 1, 'HTTP 同 key 第二次取数复用缓存并记 DUP_DATA_FETCH 告警');
  res = await call('POST', '/api/exam/ops/operating-day-boundary', { tasks: [{ examId: 'P1', priorityClass: 'priority', state: '作答中', attempts: [{ attemptId: 'a1' }] }], operatingDate: '2026-12-30' });
  S.ok(res.status === 200 && res.body.tasks[0].state === '未交卷' && res.body.tasks[0].reason === 'OPERATING_DAY_CUTOFF', 'HTTP POST /api/exam/ops/operating-day-boundary priority 09:00 未完成→未交卷');
  res = await call('POST', '/api/exam/ops/preopen-backfill', { tasks: [{ examId: 'N1', priorityClass: 'normal', state: '待续跑', operatingDate: '2026-12-30' }], now: '2026-12-30T09:19:00+08:00', targetDate: '2026-12-30' });
  S.ok(res.status === 200 && res.body.evaluated === false && res.body.preopenBackfillMissed === null, 'HTTP POST /api/exam/ops/preopen-backfill 09:20 前不判定');
  res = await call('POST', '/api/exam/ops/preopen-backfill', { tasks: [{ examId: 'N1', moduleId: 'M006', priorityClass: 'normal', state: '待续跑', operatingDate: '2026-12-30' }], now: '2026-12-30T09:20:01+08:00', targetDate: '2026-12-30' });
  S.ok(res.status === 200 && res.body.evaluated === true && res.body.preopenBackfillMissed === true && JSON.stringify(res.body.normalNotBackfilledAt0920) === JSON.stringify(['N1']), 'HTTP POST /api/exam/ops/preopen-backfill 09:20 后登记 normal 未回填');
  res = await call('POST', '/api/exam/ops/soft-target', { tasks: [{ examId: 'P2', priorityClass: 'priority', state: '校验中' }] });
  S.ok(res.status === 200 && res.body.missed.prioritySoftTargetMissed === true, 'HTTP POST /api/exam/ops/soft-target 24:00 软目标只记 missed');

  await new Promise((r) => server.close(r));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  S.finish();
})().catch((e) => { S.fail('HTTP 行为测试异常：' + (e && e.stack || e)); S.finish(); });