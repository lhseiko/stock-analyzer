#!/usr/bin/env node
// @test-scope: local
'use strict';
/** 第155条 v17 R1 行为测试：数据库单一真源 / 共享答卷去重 / 投影 / PaperStore（零模型） */
const fs = require('fs');
const os = require('os');
const path = require('path');
const H = require('./helpers/test155_v17');
const V = require('../lib/examV17');
const S = H.makeSuite('test_155_v15_db_single_source');

function tmpDir(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), 'exam155-' + tag + '-')); }
function throwsCode(fn, code) { try { fn(); return false; } catch (e) { return e && e.code === code; } }

const contracts = V.loadAnswerContracts();
const good038 = { earningsSummary: '营收同比增长', keyMetrics: [{ metricRef: 'revenue', interpretation: '增速回升' }], period: '2026Q3', sources: ['公司公告'] };

(async () => {
  // --- DataSingleSource single-flight & 重复取数拦截 ---
  const ds = new V.DataSingleSource();
  let fetchCount = 0;
  const fetcher = async () => { fetchCount++; await new Promise((r) => setTimeout(r, 10)); return { close: 10.5 }; };
  const key = V.DataSingleSource.dataKey('601318', 'close', '2026-12-30', 'em-api', 'daily');
  const [a, b] = await Promise.all([ds.getOrFetch(key, fetcher, { moduleId: 'M099' }), ds.getOrFetch(key, fetcher, { moduleId: 'M099' })]);
  S.ok(fetchCount === 1, '并发同 key 仅取数 1 次（single-flight）');
  S.ok((a.cached === false && b.cached === true && b.deduped === true) || (b.cached === false && a.cached === true && a.deduped === true), '并发第二请求复用结果并标 deduped');
  S.ok(ds.duplicateWarnings.some((w) => w.code === 'DUP_DATA_FETCH'), '重复取数记 DUP_DATA_FETCH 告警');
  const c = await ds.refetch(key, fetcher, { moduleId: 'M099' });
  S.ok(c.cached === true && c.duplicateBlocked === true && fetchCount === 1, '有效缓存存在时 refetch 被拦并复用，不二次取数');
  const ds2 = new V.DataSingleSource();
  let n2 = 0;
  await ds2.getOrFetch('k-exp', async () => ({ v: ++n2 }), { ttl: 1 });
  const fresh = await ds2.getOrFetch('k-exp', async () => ({ v: ++n2 }), { ttl: 1, now: new Date(Date.now() + 5000) });
  S.ok(fresh.cached === false && n2 === 2, 'TTL 过期后才允许重新取数');

  // --- buildQuestionKey / buildAnswerKey ---
  const qInput = {
    questionFamily: 'open_analysis', promptFamily: 'ai_answer_family', promptVersion: 'v1',
    questionText: '请解读最新财报', promptText: '按 schema 输出', scope: { symbol: '601318' }, period: { asOf: '2026-12-30' },
    materials: [{ dataKey: 'b', valueHash: 'h2', source: 'local', asOf: '2026-12-30' }, { dataKey: 'a', valueHash: 'h1', source: 'local', asOf: '2026-12-30' }],
    answerContractId: 'AC-M038', answerContractVersion: 'v1', rubricVersion: 'rv-v17-1',
  };
  const qk = V.buildQuestionKey(qInput, contracts);
  S.ok(/^[0-9a-f]{64}$/.test(qk.questionKey) && qk.core.v === 'qk-v1', 'buildQuestionKey 生成 64 位哈希与核心字段');
  const qk2 = V.buildQuestionKey(Object.assign({}, qInput, { materials: qInput.materials.slice().reverse() }), contracts);
  S.ok(qk.questionKey === qk2.questionKey, '材料顺序不影响 questionKey');
  S.ok(throwsCode(() => V.buildQuestionKey(Object.assign({}, qInput, { questionFamily: 'M038_analysis' }), { questionFamilies: ['M038_analysis'], promptFamilies: contracts.promptFamilies }), 'MODULE_BOUND_QUESTION_FAMILY'), '负向：模块绑定题型族被 MODULE_BOUND_QUESTION_FAMILY 拒收');
  S.ok(throwsCode(() => V.buildQuestionKey(Object.assign({}, qInput, { questionFamily: 'unknown_family' }), contracts), 'UNKNOWN_QUESTION_FAMILY'), '负向：未知题型族被 UNKNOWN_QUESTION_FAMILY 拒收');
  const akInput = { questionKey: qk.questionKey, answerContractId: 'AC-M038', answerContractVersion: 'v1', rubricVersion: 'rv-v17-1' };
  const ak = V.buildAnswerKey(akInput);
  S.ok(/^ans_[0-9a-f]{16}$/.test(ak.answerId) && ak.answerId === 'ans_' + ak.answerKey.slice(0, 16), 'buildAnswerKey 生成 answerKey/answerId');
  S.ok(throwsCode(() => V.buildAnswerKey(Object.assign({}, akInput, { questionMeta: { answerContractId: 'AC-X', answerContractVersion: 'v1', rubricVersion: 'rv-v17-1' } })), 'ANSWER_KEY_CONTRACT_MISMATCH'), '负向：合同版本不匹配被 ANSWER_KEY_CONTRACT_MISMATCH 拒收');

  // --- AnswerStore 共享答卷去重 / 追加 attempt / 绑定与投影 ---
  const dir = tmpDir('answer');
  const store = new V.AnswerStore(path.join(dir, 'shared'));
  const meta = {
    answerKey: ak.answerKey, answerId: ak.answerId, questionKey: qk.questionKey,
    answerContractId: 'AC-M038', answerContractVersion: 'v1', rubricVersion: 'rv-v17-1',
    sourceModuleId: 'M038', sourceExamId: 'EX-A', questionMeta: { answerContractId: 'AC-M038', answerContractVersion: 'v1', rubricVersion: 'rv-v17-1' },
  };
  const first = store.requestAnswer(meta, { now: '2026-12-30T10:00:00+08:00', attemptId: 'att_1' });
  S.ok(first.reused === false && first.object.attempts.length === 1 && first.object.state === 'active', '首次共享答卷创建 active attempt');
  S.ok(throwsCode(() => store.requestAnswer(meta, { now: '2026-12-30T10:01:00+08:00' }), 'DUP_ANSWER_FETCH'), '负向：活动答卷重复请求被 DUP_ANSWER_FETCH 拦截');
  S.ok(store.read(ak.answerId).duplicateRequestCount === 1, '重复请求计数落盘');
  const rejected = store.appendAttempt(ak.answerId, { attemptId: 'att_rej', state: 'rejected' });
  S.ok(rejected.state === 'rejected' && rejected.attempts.length === 2, '追加拒收 attempt 后状态 rejected');
  const again = store.requestAnswer(meta, { now: '2026-12-30T10:05:00+08:00', attemptId: 'att_2' });
  S.ok(again.reused === true && again.appendedAttempt === true && again.object.attempts.length === 3 && again.object.state === 'active', '拒收后同 answerId 追加新 attempt，旧 attempt 只读保留');
  S.ok(again.object.attempts.filter((x) => x.attemptId === 'att_rej')[0].state === 'rejected', '旧 attempt 状态保持 rejected');
  S.ok(throwsCode(() => store.requestAnswer(Object.assign({}, meta, { rubricVersion: 'rv-v2' }), { now: '2026-12-30T10:06:00+08:00' }), 'ANSWER_KEY_CONTRACT_MISMATCH'), '负向：同 answerId 换 rubricVersion 被 ANSWER_KEY_CONTRACT_MISMATCH 拒收');
  const m038 = H.readJSON('exam/schemas/S-M038-v1.v1.json').value;
  const bound = store.bindModule(ak.answerId, {
    moduleId: 'M038', examId: 'EX-A', answerContractId: 'AC-M038', answerContractVersion: 'v1',
    projectionSchema: m038, data: good038,
  }, m038);
  S.ok(bound.moduleBindings.some((x) => x.moduleId === 'M038' && x.examId === 'EX-A'), 'bindModule 投影通过并登记模块绑定');
  S.ok(throwsCode(() => store.bindModule(ak.answerId, { moduleId: 'M038', examId: 'EX-X', projectionSchema: m038, data: { earningsSummary: '缺字段' } }, m038), 'PROJECTION_INVALID'), '负向：绑定投影缺字段被 PROJECTION_INVALID 拒收');

  S.ok(V.deriveReviewPass({ decision: 'pass', reviewPass: false }) === true && V.deriveReviewPass({ decision: 'reject', reviewPass: true }) === false, 'deriveReviewPass 只认 decision=pass，忽略调用方 reviewPass');
  let view = V.projectForDisplay({ attempts: [{ attemptId: 'a1', formattedAnswer: good038, review: { decision: 'reject', reviewPass: true } }], activeAttemptId: 'a1' }, m038, m038);
  S.ok(view.reviewPass === false && view.fields === null, '负向：review.decision=reject 即使带 reviewPass:true 投影仍拒展示');
  view = V.projectForDisplay({ attempts: [{ attemptId: 'a1', formattedAnswer: good038, review: { decision: 'pass' } }], activeAttemptId: 'a1' }, m038, m038);
  S.ok(view.reviewPass === true && view.fields && view.fields.earningsSummary === good038.earningsSummary, 'decision=pass 投影展示外部字段');
  S.ok(throwsCode(() => V.projectForDisplay({ attempts: [{ attemptId: 'a1' }], activeAttemptId: 'a1' }, m038, m038), 'BACKFILL_NOT_READY'), '负向：无 formattedAnswer 投影被 BACKFILL_NOT_READY 拒收');

  // --- PaperStore ---
  const ps = new V.PaperStore(path.join(dir, 'papers'));
  const p1 = ps.createPaper({ examId: 'EX-B', moduleId: 'M038', priorityClass: 'normal' });
  S.ok(p1.reused === false && p1.paper.state === '待出卷', 'PaperStore 创建试卷初始态待出卷');
  S.ok(ps.createPaper({ examId: 'EX-B', moduleId: 'M038' }).reused === true, '同 examId 重复创建幂等复用');
  S.ok(throwsCode(() => ps.transition('EX-B', '已回填'), 'ILLEGAL_TRANSITION'), '负向：待出卷→已回填 被 ILLEGAL_TRANSITION 拒收');
  ps.transition('EX-B', '已出卷', { reason: 'issued' });
  const pAfterAttempt = ps.addAttempt('EX-B', { attemptId: 'a1', formattedAnswer: good038 });
  S.ok(pAfterAttempt.state === '校验中' && pAfterAttempt.activeAttemptId === 'a1', '已出卷收答卷转校验中并记录 activeAttemptId');
  const pRejected = ps.attachReview('EX-B', 'a1', { decision: 'reject', reviewPass: true, graderId: 'Trae' });
  S.ok(pRejected.state === '已拒收' && pRejected.reviewPass === false && pRejected.attempts[0].review.reviewPass === false, '负向：attachReview reject + reviewPass:true 派生 false 并进已拒收');
  const ps2 = new V.PaperStore(path.join(dir, 'papers'));
  const p2 = ps2.createPaper({ examId: 'EX-C', moduleId: 'M038' });
  ps2.transition('EX-C', '已出卷');
  ps2.addAttempt('EX-C', { attemptId: 'a1', formattedAnswer: good038 });
  const pPass = ps2.attachReview('EX-C', 'a1', { decision: 'pass', graderId: 'Trae' });
  S.ok(pPass.state === '已回填' && pPass.reviewPass === true && p2.paper.state === '待出卷', 'attachReview pass 转已回填且 reviewPass 派生 true');

  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  S.finish();
})().catch((e) => { S.fail('异步测试抛错：' + (e && e.stack || e)); S.finish(); });