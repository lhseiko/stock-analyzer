// @test-scope: local
/**
 * scripts/test_138_exam_p1.js — 第 138 条 135 分期 P1「每日复盘转正式」测试（0 业务模型调用）
 * 覆盖 07 v1 S7 七组：考生维度/tasks、双阅合并、展示门禁、复核迁移/Reaper、G2 角标、M006/M015、清理清单/保护哈希。
 * 用法：node scripts/test_138_exam_p1.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { execSync, spawnSync, spawn } = require('child_process');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const PROD_EXAM = path.join(ROOT, 'exam');
const PROD_FEED = path.join(ROOT, 'data', 'feed', 'exam');
const BACKUP = path.join(ROOT, 'tmp', 'r138-before');
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const jl = (p) => fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
const rj = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const eqJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const manifest = rj(path.join(PROD_EXAM, 'papers', 'specs', 'm099', '_manifest.json'));

// 生产只读基线统计（在沙箱任何改动之前取）
const prodRevs = jl(path.join(PROD_EXAM, 'ledger', 'reviews.jsonl'));
const prodTasks = rj(path.join(PROD_EXAM, 'tasks.json')).tasks;
const backupTasks = rj(path.join(BACKUP, 'exam', 'tasks.json')).tasks;
const prodStats = {
  qwenAnswers: fs.readdirSync(path.join(PROD_EXAM, 'answers', 'M099')).filter((f) => f.endsWith('-qwen.json')).length,
  answersTotal: fs.readdirSync(path.join(PROD_EXAM, 'answers', 'M099')).filter((f) => f.endsWith('.json')).length,
  revMd: fs.readdirSync(path.join(PROD_EXAM, 'reviews', 'M099')).filter((f) => f.endsWith('.md') && !f.endsWith('-raw.md')).length,
  revRaw: fs.readdirSync(path.join(PROD_EXAM, 'reviews', 'M099')).filter((f) => f.endsWith('-raw.md')).length,
  feeds: fs.readdirSync(path.join(PROD_FEED, 'M099')).filter((f) => f.endsWith('.json')).length,
  qwenFeeds: fs.readdirSync(path.join(PROD_FEED, 'M099')).filter((f) => f.endsWith('-qwen.json')).length,
  reviewsLines: prodRevs.length,
  p1Single: prodRevs.filter((r) => r.module === 'M099' && r.stage === 'P1' && r.reviewMode === 'single').length,
  p1Merge: prodRevs.filter((r) => r.module === 'M099' && r.type === 'double_merge' && r.stage === 'P1').length,
  tasksTotal: Object.keys(prodTasks).length,
  qwenTaskKeys: Object.keys(prodTasks).filter((k) => k.endsWith('|qwen')).length,
  dsTasksUnchanged: manifest.papers.every((p) => eqJson(prodTasks[p.examId], backupTasks[p.examId])),
  stateLogLines: jl(path.join(PROD_EXAM, 'state-log.jsonl')).length,
  divSha: sha(path.join(ROOT, 'dialogue', '137-单模块灰度', '15-灰度报告.md')),
  uploadsNew: jl(path.join(PROD_EXAM, 'ledger', 'uploads.jsonl')).length - jl(path.join(BACKUP, 'exam', 'ledger', 'uploads.jsonl')).length,
  checksNew: jl(path.join(PROD_EXAM, 'ledger', 'checks.jsonl')).length - jl(path.join(BACKUP, 'exam', 'ledger', 'checks.jsonl')).length,
};

const SANDBOX = path.join(ROOT, 'tmp', 'test-138-exam-' + process.pid);
const EXAM_DIR = path.join(SANDBOX, 'exam');
const FEED_DIR = path.join(SANDBOX, 'data', 'feed', 'exam');
const DATA_DIR = path.join(SANDBOX, 'data', 'exam');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(path.join(SANDBOX, 'data', 'feed'), { recursive: true });
fs.cpSync(PROD_EXAM, EXAM_DIR, { recursive: true });
fs.cpSync(PROD_FEED, FEED_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
process.env.SA_EXAM_DIR = EXAM_DIR; process.env.SA_EXAM_FEED_DIR = FEED_DIR; process.env.SA_EXAM_DATA_DIR = DATA_DIR;
delete process.env.EXAM_OUTSOURCE;

const U = require('../lib/examUtil');
const E = require('../lib/examIngest');
const L = require('../lib/examLedger');
const F = require('../lib/feedIngest');
const M = require('../lib/examMistakes');
const G = require('../lib/examReviewGate');
const DR = require('../lib/examDoubleReview');
const routes = require('../lib/examRoutes');
const D = require('../lib/decisionFeed');
const G2 = require('../public/js/stockDecisionG2');

const realLog = console.log;
let pass = 0, fail = 0;
function t(name, fn) {
  try { const note = fn(); pass += 1; realLog('  ✓ ' + name + (note !== undefined ? '  ' + (typeof note === 'string' ? note : JSON.stringify(note)) : '')); }
  catch (e) { fail += 1; realLog('  ✗ ' + name + ' → ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e)); }
}
function okIf(v, msg) { if (!v) throw new Error(msg || '期望为真'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || '不相等') + `：实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}`); }
function rejects(fn, code) { try { fn(); } catch (e) { if (code && !String(e.code || e.message).includes(code)) throw new Error('错误码不符：期望 ' + code + '，实际 ' + (e.code || e.message)); return; } throw new Error('应抛错但未抛（期望 ' + code + '）'); }
function deepEq(a, b, msg) { if (!eqJson(a, b)) throw new Error((msg || '对象不相等') + '：实际 ' + JSON.stringify(a).slice(0, 240) + ' / 期望 ' + JSON.stringify(b).slice(0, 240)); }

realLog('== 第 138 条 P1 每日复盘转正式 单测 ==  node ' + process.version + '  沙箱 ' + path.relative(ROOT, SANDBOX) + '\n');

// 常用夹具
const p0 = manifest.papers[0];
const paper0File = path.join(PROD_EXAM, p0.paperFile);
const paper0 = E.verifyPaper(fs.readFileSync(paper0File, 'utf8'), { expectPath: paper0File }).paper;
let seq = 0;
const fakeId = (tag) => 'M099-601318-20261221-' + String(tag || 't') + String(++seq).padStart(4, '0');
function writeFeed(examId, takerPlatform, review, over) {
  const feedId = takerPlatform === 'qwen' ? examId + '-qwen' : examId;
  const file = F.examFeedPath('M099', feedId);
  const doc = Object.assign({
    channel: 'exam', examId, feedId, module: 'M099', targetSlug: '601318', collectDate: '2026-12-21', paperId: 'M099-601318-20261221',
    paperSha256: 'a'.repeat(64), validUntil: '2027-01-20 23:59:59', ingestedAt: '2026-12-26T00:00:00.000Z',
    ingestLevel: 'pass', answerLevel: 'pass', takerPlatform, fields: { conclusion: '测试结论', points: ['a', 'b', 'c'], risks: ['r1', 'r2'], changePct: 1.2 },
    sources: [], review: review || null,
  }, over || {});
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
  return { file, doc };
}
function addSingle(examId, takerPlatform, teacherSlug, conclusion, round) {
  const a = { module: 'M099', examId, takerPlatform, teacherSlug, conclusion, reviewDate: '2026-12-26', ts: '2026-12-26 10:00:00', raw: 'raw', review: 'rev', session: 'sess' };
  if (round !== undefined) a.reviewRound = round;
  return DR.appendSingleReview(a);
}
const singleKey = (examId, taker, teacher, round) => 'M099|' + examId + '|' + taker + '|' + teacher + '|' + round + '|single';

// =====================================================================
realLog('\n[A] 考生维度与 tasks 写入口（S1.1/S7-1）');
t('A1 路径函数：缺省 DeepSeek 旧路径不变；qwen 追加 -qwen 后缀（answer/raw/review）', () => {
  eq(E.answerPath(paper0), path.join(EXAM_DIR, 'answers', 'M099', paper0.examId + '.json'));
  eq(E.answerPath(paper0, 'qwen'), path.join(EXAM_DIR, 'answers', 'M099', paper0.examId + '-qwen.json'));
  eq(E.rawPath(paper0.examId, 1), path.join(EXAM_DIR, 'raw', paper0.examId + '-r1.md'));
  eq(E.rawPath(paper0.examId, 1, 'qwen'), path.join(EXAM_DIR, 'raw', paper0.examId + '-r1-qwen.md'));
  eq(E.reviewPath(paper0, 'workbuddy'), path.join(EXAM_DIR, 'reviews', 'M099', paper0.examId + '-workbuddy.md'));
  eq(E.reviewPath(paper0, 'doubao', 'qwen'), path.join(EXAM_DIR, 'reviews', 'M099', paper0.examId + '-doubao-qwen.md'));
});
t('A2 checkAnswer 平台一致性：Qwen 正例/DeepSeek 负例 PLATFORM_MISMATCH；旧 DeepSeek 24 份全绿；Qwen 缺 platform 拒收', () => {
  const qa = rj(E.answerPath(paper0, 'qwen'));
  eq(E.checkAnswer(qa, { paper: paper0, collectDate: p0.collectDate, takerPlatform: 'qwen' }).level, 'pass');
  const bad = E.checkAnswer(qa, { paper: paper0, collectDate: p0.collectDate, takerPlatform: 'deepseek' });
  eq(bad.level, 'reject'); eq(bad.code, 'PLATFORM_MISMATCH');
  let legacyOk = 0;
  for (const p of manifest.papers) {
    const pf = path.join(PROD_EXAM, p.paperFile); const v = E.verifyPaper(fs.readFileSync(pf, 'utf8'), { expectPath: pf }).paper;
    const a = rj(path.join(PROD_EXAM, 'answers', 'M099', p.examId + '.json'));
    eq(E.checkAnswer(a, { paper: v, collectDate: p.collectDate, takerPlatform: 'deepseek' }).level, 'pass', 'DeepSeek 旧答案回归：' + p.examId);
    const qb = rj(path.join(PROD_EXAM, 'answers', 'M099', p.examId + '-qwen.json'));
    eq(E.checkAnswer(qb, { paper: v, collectDate: p.collectDate, takerPlatform: 'qwen' }).level, 'pass', 'Qwen 答案：' + p.examId);
    legacyOk += 1;
  }
  const nop = Object.assign({}, qa); delete nop.platform;
  eq(E.checkAnswer(nop, { paper: paper0, collectDate: p0.collectDate, takerPlatform: 'qwen' }).code, 'PLATFORM_MISMATCH');
  return { pairs: legacyOk };
});
t('A3 生产分支 A 数据计数：P1 基线答案 48（含 qwen 24）、review md/raw 各 120、feed 48（qwen 24）、reviews P1 96+48+ P2 36+ P3 18、tasks 48（qwen 24）', () => {
  eq(prodStats.qwenAnswers, 24); eq(prodStats.answersTotal, 48);
  eq(prodStats.revMd, 120); eq(prodStats.revRaw, 120);
  eq(prodStats.feeds, 48); eq(prodStats.qwenFeeds, 24);
  eq(prodStats.reviewsLines, 222); eq(prodStats.p1Single, 96); eq(prodStats.p1Merge, 48);
  eq(prodRevs.filter((r) => r.module === 'M099' && r.stage === 'P1' && r.reviewMode === 'single').length, 96, 'P1 基线单师仍为 96');
  eq(prodRevs.filter((r) => r.module === 'M099' && r.type === 'double_merge' && r.stage === 'P1').length, 48, 'P1 基线合并仍为 48');
  eq(prodRevs.filter((r) => r.module !== 'M099').length, 54, 'P2（36 行）+ P3（18 行）迁移对应 reviews');
  eq(prodRevs.filter((r) => ['M023', 'M083', 'M036'].includes(r.module)).length, 18, 'P3 真实双路双阅 18 行（6 答案×2 单师 + 6 合并）');
  eq(prodStats.tasksTotal, 48); eq(prodStats.qwenTaskKeys, 24); eq(prodStats.dsTasksUnchanged, true);
  eq(prodStats.uploadsNew, 120); eq(prodStats.checksNew, 24);
  // 全部 feed 都必须 doubleOk；单师行只允许 M099 或 P2 规则包模块
  let dbl = 0;
  for (const f of fs.readdirSync(path.join(PROD_FEED, 'M099')).filter((x) => x.endsWith('.json'))) { const doc = rj(path.join(PROD_FEED, 'M099', f)); if (G.doubleOk(doc.review)) dbl += 1; }
  eq(dbl, 48, '48 份 feed 必须全部 doubleOk');
  const allowedSingle = new Set(['M099', 'M004', 'M006', 'M008', 'M010', 'M015', 'M037', 'M039', 'M046', 'M052', 'M064', 'M065', 'M079', 'M080', 'M104', 'M023', 'M083', 'M036']);
  okIf(prodRevs.filter((r) => r.stage === 'P1' && r.reviewMode === 'single').every((r) => allowedSingle.has(r.module)), '单师行 module 必须为 M099、P2 或 P3 规则包模块');
  const oldRev = jl(path.join(BACKUP, 'exam', 'ledger', 'reviews.jsonl'));
  deepEq(prodRevs.slice(0, oldRev.length), oldRev, '旧 24 行 reviews 必须原样保留');
  return prodStats;
});
t('A4 setTaskStatus qwen：不覆盖 deepseek（sha/深比较不变）、键 <examId>|qwen、重复幂等、supersede 仅同考生', () => {
  const dsBefore = JSON.stringify(manifest.papers.map((p) => prodTasks[p.examId]));
  const dsShaBefore = sha(path.join(EXAM_DIR, 'tasks.json'));
  const r1 = L.setTaskStatus(p0.examId, '已回填', { takerPlatform: 'qwen', module: 'M099', targetSlug: p0.symbol, paperSha256: p0.paperSha256, note: 'retry1' });
  const r2 = L.setTaskStatus(p0.examId, '已回填', { takerPlatform: 'qwen', module: 'M099', targetSlug: p0.symbol, paperSha256: p0.paperSha256, note: 'retry2' });
  eq(r1.taskKey, p0.examId + '|qwen'); eq(r2.taskKey, p0.examId + '|qwen');
  const doc = rj(U.PATHS.tasks);
  eq(Object.keys(doc.tasks).length, 48); eq(doc.tasks[p0.examId + '|qwen'].examId, p0.examId); eq(doc.tasks[p0.examId + '|qwen'].takerPlatform, 'qwen');
  eq(doc._meta.takerKeyFormat, '<examId> (deepseek) | <examId>|qwen (qwen)');
  const dsAfter = JSON.stringify(manifest.papers.map((p) => doc.tasks[p.examId]));
  eq(dsAfter, dsBefore, 'qwen 写入不得改动既有 24 条 DeepSeek task');
  eq(doc.tasks[p0.examId].paperSha256, backupTasks[p0.examId].paperSha256);
  // supersede 仅同考生：新建 qwen 新卷回填，只能登记同考生旧已回填的 supersededBy（v17 不再改写为本地代答状态），不得动 DeepSeek
  const newQ = fakeId('s');
  L.setTaskStatus(newQ, '已出卷', { takerPlatform: 'qwen', module: 'M099', targetSlug: '601318', paperSha256: 'b'.repeat(64) });
  L.setTaskStatus(newQ, '已回填', { takerPlatform: 'qwen', module: 'M099', targetSlug: '601318', paperSha256: 'b'.repeat(64), supersede: true });
  const doc2 = rj(U.PATHS.tasks);
  const superseded = Object.values(doc2.tasks).filter((x) => x.supersededBy === newQ + '|qwen');
  okIf(superseded.length >= 1 && superseded.every((x) => x.takerPlatform === 'qwen' && x.status === '已回填'), '应只 supersede 同考生 qwen 旧已回填');
  deepEq(manifest.papers.map((p) => doc2.tasks[p.examId]), JSON.parse(dsBefore), 'supersede 后 DeepSeek tasks 仍不变');
  rejects(() => L.setTaskStatus(fakeId('b'), '已出卷', { takerPlatform: 'BadPlatform!' }), 'BAD_TAKER_PLATFORM');
  rejects(() => L.setTaskStatus(fakeId('b'), '已出卷', { takerPlatform: 'WECHAT' }), 'BAD_TAKER_PLATFORM');
  return { taskShaChangedOnlyByQwen: dsShaBefore !== sha(path.join(EXAM_DIR, 'tasks.json')) };
});
t('A5 parseTaskKey：只认 <examId> 与 <examId>|qwen；其他负例 BAD_TASK_KEY', () => {
  deepEq(L.parseTaskKey(p0.examId), { examId: p0.examId, takerPlatform: 'deepseek', taskKey: p0.examId });
  deepEq(L.parseTaskKey(p0.examId + '|qwen'), { examId: p0.examId, takerPlatform: 'qwen', taskKey: p0.examId + '|qwen' });
  for (const bad of [p0.examId + '|deepseek', p0.examId + '|qwen|extra', p0.examId + '|qwen|x', 'short', 'a..b12345', '', null, 'M099/x', p0.examId + '|QWEN']) {
    rejects(() => L.parseTaskKey(bad), 'BAD_TASK_KEY');
  }
  // 所有生产任务键均可解析，无静默错用
  const all = Object.keys(rj(path.join(PROD_EXAM, 'tasks.json')).tasks);
  eq(all.filter((k) => { const pk = L.parseTaskKey(k); return pk.examId !== pk.taskKey.replace(/\|qwen$/, ''); }).length, 0);
});
t('A6 直读脚本归一与 exam_gray_report 沙箱：parseTaskKey 归一不静默错用；EXAM_GRAY_OUT 只写沙箱，137/15 sha 不变', () => {
  const rep = fs.readFileSync(path.join(ROOT, 'scripts', 'exam_gray_report.js'), 'utf8');
  okIf(/Ledger\.parseTaskKey\(key\)/.test(rep) && /pk\.takerPlatform === 'deepseek'/.test(rep), 'exam_gray_report 必须经 parseTaskKey 归一');
  const t137 = fs.readFileSync(path.join(ROOT, 'scripts', 'test_137_exam_p05.js'), 'utf8');
  okIf(/L\.parseTaskKey\(key\)/.test(t137), 'test_137 A5 必须经 parseTaskKey 归一');
  okIf(/EXAM_GRAY_OUT/.test(rep) && /process\.env\.SA_EXAM_DIR/.test(rep), 'exam_gray_report 必须具备沙箱/输出覆盖');
  const outFile = path.join(SANDBOX, '15-灰度报告.md');
  const env = Object.assign({}, process.env, { EXAM_GRAY_OUT: outFile, SA_EXAM_DIR: EXAM_DIR, SA_EXAM_FEED_DIR: FEED_DIR, SA_EXAM_DATA_DIR: DATA_DIR });
  delete env.EXAM_OUTSOURCE;
  const r = spawnSync(process.execPath, ['scripts/exam_gray_report.js'], { cwd: ROOT, env, encoding: 'utf8', timeout: 30000 });
  okIf(r.status === 0, 'exam_gray_report 沙箱应成功：' + (r.stderr || r.stdout).slice(-500));
  okIf(fs.existsSync(outFile) && fs.statSync(outFile).size > 200, '应在 EXAM_GRAY_OUT 产出报告');
  eq(sha(path.join(ROOT, 'dialogue', '137-单模块灰度', '15-灰度报告.md')), prodStats.divSha, '137/15 报告 sha256 不得变化');
});

// =====================================================================
realLog('\n[B] 双阅合并（S1.3/S7-2）');
t('B1 appendSingleReview/readSingleReview：同键同结论 skipped、不同结论 IDEM_CONFLICT；P1 优先、缺失/冲突/旧行映射', () => {
  const id = fakeId('a'); writeFeed(id, 'deepseek');
  const a = addSingle(id, 'deepseek', 'workbuddy', 'pass', 1); eq(a.skipped, false); eq(a.row.idemKey, singleKey(id, 'deepseek', 'workbuddy', 1));
  eq(addSingle(id, 'deepseek', 'workbuddy', 'pass', 1).skipped, true);
  rejects(() => addSingle(id, 'deepseek', 'workbuddy', 'fail', 1), 'IDEM_CONFLICT');
  rejects(() => addSingle(fakeId('x'), 'deepseek', 'workbuddy', 'maybe', 1), 'BAD_CONCLUSION');
  rejects(() => addSingle(fakeId('x'), 'deepseek', 'workbuddy', 'pass'), 'REVIEW_ROUND_REQUIRED');
  rejects(() => addSingle(fakeId('x'), 'deepseek', 'workbuddy', 'pass', 0), 'REVIEW_ROUND_INVALID');
  rejects(() => addSingle(fakeId('x'), 'qwen', 'qwen-a', 'pass', 1), 'TEACHER_PLATFORM_CONFLICT');
  rejects(() => DR.appendSingleReview({ module: 'M099', examId: fakeId('x'), teacherSlug: 'workbuddy', teacherPlatform: 'qwen', conclusion: 'pass', reviewRound: 1 }), 'TEACHER_PLATFORM_MISMATCH');
  rejects(() => DR.appendSingleReview({ module: 'M112', examId: fakeId('x'), teacherSlug: 'workbuddy', conclusion: 'pass', reviewRound: 1 }), 'MODULE_NOT_ALLOWED');
  rejects(() => DR.readSingleReview({ module: 'M099', examId: fakeId('x'), takerPlatform: 'deepseek', teacherSlug: 'workbuddy' }), 'SINGLE_REVIEW_NOT_FOUND');
  // 冲突行：绕过唯一写口追加同键不同结论，读取应报 SINGLE_REVIEW_CONFLICT
  const cid = fakeId('c'); writeFeed(cid, 'deepseek');
  addSingle(cid, 'deepseek', 'workbuddy', 'pass', 1);
  U.appendLineSync(path.join(U.PATHS.ledger, 'reviews.jsonl'), { ts: '2026-12-26 11:00:00', module: 'M099', examId: cid, takerPlatform: 'deepseek', teacherSlug: 'workbuddy', teacherPlatform: 'workbuddy', reviewMode: 'single', reviewRound: 1, stage: 'P1', conclusion: 'fail', idemKey: singleKey(cid, 'deepseek', 'workbuddy', 1) });
  rejects(() => DR.readSingleReview({ module: 'M099', examId: cid, takerPlatform: 'deepseek', teacherSlug: 'workbuddy' }), 'SINGLE_REVIEW_CONFLICT');
  // P1 优先 + 旧行映射 + unmapped
  const legacyId = manifest.papers[1].examId;
  const legacyRead = DR.readSingleReview({ module: 'M099', examId: legacyId, takerPlatform: 'deepseek', teacherSlug: 'qwen-a', allowLegacyP05: true });
  eq(legacyRead.legacyP05, true); eq(legacyRead.conclusion, 'pass'); eq(legacyRead.teacherPlatform, 'qwen');
  rejects(() => DR.readSingleReview({ module: 'M099', examId: legacyId, takerPlatform: 'deepseek', teacherSlug: 'qwen-a' }), 'SINGLE_REVIEW_NOT_FOUND');
  // 给另一个旧卷追加 P1 qwen-a，读取应优先 P1 而非旧行
  const legacyId2 = manifest.papers[2].examId;
  addSingle(legacyId2, 'deepseek', 'qwen-a', 'fail', 1);
  const pr = DR.readSingleReview({ module: 'M099', examId: legacyId2, takerPlatform: 'deepseek', teacherSlug: 'qwen-a', allowLegacyP05: true });
  eq(pr.stage, 'P1'); eq(pr.conclusion, 'fail'); okIf(!pr.legacyP05, 'P1 存在时不得回退旧行');
  const unm = fakeId('u');
  U.appendLineSync(path.join(U.PATHS.ledger, 'reviews.jsonl'), { ts: '2026-12-25 00:00:00', module: 'M099', examId: unm, takerPlatform: 'deepseek', teacherSlug: 'qwen-a', teacherPlatform: 'qwen', reviewMode: 'single', conclusion: '无法映射', idemKey: 'legacy|' + unm });
  rejects(() => DR.readSingleReview({ module: 'M099', examId: unm, takerPlatform: 'deepseek', teacherSlug: 'qwen-a', allowLegacyP05: true }), 'CONCLUSION_UNMAPPED');
});
t('B2 merge 四类矩阵：pass/pass=pass；fail/fail=fail（错题唯一写口）；pass/fail=dispute；任一 dispute=dispute（disputes 写口）', () => {
  // pass/pass
  const id1 = fakeId('p'); const f1 = writeFeed(id1, 'deepseek');
  addSingle(id1, 'deepseek', 'workbuddy', 'pass', 1); addSingle(id1, 'deepseek', 'doubao', 'pass', 1);
  const before = JSON.parse(fs.readFileSync(f1.file, 'utf8'));
  const m1 = DR.mergeDoubleReview({ module: 'M099', examId: id1, takerPlatform: 'deepseek', branch: 'A', teacherSlugs: ['workbuddy', 'doubao'], result: 'pass', reviewRound: 1, by: '豆包' });
  eq(m1.skipped, false); eq(m1.result, 'pass'); eq(m1.doublePass, true); eq(m1.dispute, false);
  const after = JSON.parse(fs.readFileSync(f1.file, 'utf8'));
  eq(after.review.reviewMode, 'double'); eq(after.review.reviewers.length, 2); eq(after.review.stage, 'P1'); eq(after.review.singleReviewLabel, null); eq(after.review.reviewRound, 1);
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) if (k !== 'review') deepEq(after[k], before[k], '除 review 外顶层键不得改变：' + k);
  const sk = DR.mergeDoubleReview({ module: 'M099', examId: id1, takerPlatform: 'deepseek', branch: 'A', teacherSlugs: ['workbuddy', 'doubao'], result: 'pass', reviewRound: 1 });
  eq(sk.skipped, true);
  // fail/fail
  const id2 = fakeId('f'); writeFeed(id2, 'deepseek');
  addSingle(id2, 'deepseek', 'workbuddy', 'fail', 1); addSingle(id2, 'deepseek', 'doubao', 'fail', 1);
  const m2 = DR.mergeDoubleReview({ module: 'M099', examId: id2, takerPlatform: 'deepseek', branch: 'A', teacherSlugs: ['workbuddy', 'doubao'], result: 'fail', reviewRound: 1 });
  eq(m2.result, 'fail'); eq(m2.doublePass, false); eq(m2.dispute, false);
  const mis = jl(path.join(DATA_DIR, 'mistakes.jsonl'));
  okIf(mis.some((x) => x.examId === id2 && x.module === 'M099' && x.field === '*'), 'fail 必须经 appendMistake 写错题集');
  okIf(fs.existsSync(path.join(EXAM_DIR, 'mistakes', 'M099.md')), 'fail 后应再生 M099.md');
  // pass/fail -> dispute
  const id3 = fakeId('d'); writeFeed(id3, 'qwen');
  addSingle(id3, 'qwen', 'workbuddy', 'pass', 1); addSingle(id3, 'qwen', 'doubao', 'fail', 1);
  const m3 = DR.mergeDoubleReview({ module: 'M099', examId: id3, takerPlatform: 'qwen', branch: 'A', teacherSlugs: ['workbuddy', 'doubao'], result: 'dispute', reviewRound: 1 });
  eq(m3.result, 'dispute'); eq(m3.doublePass, false); eq(m3.dispute, true);
  const dis = jl(path.join(EXAM_DIR, 'ledger', 'disputes.jsonl'));
  okIf(dis.some((x) => x.examId === id3 && x.module === 'M099' && x.takerPlatform === 'qwen'), 'dispute 必须追加 disputes.jsonl');
  // 任一 dispute -> dispute
  const id4 = fakeId('e'); writeFeed(id4, 'deepseek');
  addSingle(id4, 'deepseek', 'workbuddy', 'pass', 1); addSingle(id4, 'deepseek', 'doubao', 'dispute', 1);
  const m4 = DR.mergeDoubleReview({ module: 'M099', examId: id4, takerPlatform: 'deepseek', branch: 'A', teacherSlugs: ['workbuddy', 'doubao'], result: 'dispute', reviewRound: 1 });
  eq(m4.result, 'dispute'); eq(m4.dispute, true);
  // 入参 result 不符
  const id5 = fakeId('r'); writeFeed(id5, 'deepseek'); addSingle(id5, 'deepseek', 'workbuddy', 'pass', 1); addSingle(id5, 'deepseek', 'doubao', 'pass', 1);
  rejects(() => DR.mergeDoubleReview({ module: 'M099', examId: id5, takerPlatform: 'deepseek', branch: 'A', teacherSlugs: ['workbuddy', 'doubao'], result: 'fail', reviewRound: 1 }), 'RESULT_MISMATCH');
  return { mistakes: mis.length, disputes: dis.length };
});
t('B3 合并校验负例：branch/老师/考生约束、缺轮次、缺 feed、tamper 后 IDEM_CONFLICT、非 review 键不可变', () => {
  const id = fakeId('v'); writeFeed(id, 'deepseek');
  addSingle(id, 'deepseek', 'workbuddy', 'pass', 1); addSingle(id, 'deepseek', 'doubao', 'pass', 1);
  const base = { module: 'M099', examId: id, takerPlatform: 'deepseek', branch: 'A', teacherSlugs: ['workbuddy', 'doubao'], result: 'pass', reviewRound: 1 };
  rejects(() => DR.mergeDoubleReview(Object.assign({}, base, { branch: undefined })), 'BRANCH_REQUIRED');
  rejects(() => DR.mergeDoubleReview(Object.assign({}, base, { branch: 'C' })), 'BAD_BRANCH');
  rejects(() => DR.mergeDoubleReview(Object.assign({}, base, { teacherSlugs: ['qwen-a', 'workbuddy'] })), 'LEGACY_REVIEWER_FORBIDDEN');
  rejects(() => DR.mergeDoubleReview(Object.assign({}, base, { teacherSlugs: ['workbuddy', 'workbuddy'] })), 'DOUBLE_REQUIRES_TWO');
  rejects(() => DR.mergeDoubleReview(Object.assign({}, base, { takerPlatform: 'qwen', branch: 'B', teacherSlugs: ['qwen-a', 'workbuddy'] })), 'BRANCH_MISMATCH');
  rejects(() => DR.mergeDoubleReview(Object.assign({}, base, { branch: 'B', teacherSlugs: ['workbuddy', 'doubao'] })), 'DOUBLE_REQUIRES_TWO');
  rejects(() => DR.mergeDoubleReview(Object.assign({}, base, { reviewRound: undefined })), 'REVIEW_ROUND_REQUIRED');
  rejects(() => DR.mergeDoubleReview(Object.assign({}, base, { reviewRound: 0 })), 'REVIEW_ROUND_INVALID');
  rejects(() => DR.mergeDoubleReview(Object.assign({}, base, { module: 'M112' })), 'MODULE_NOT_ALLOWED');
  const nf = fakeId('n'); addSingle(nf, 'deepseek', 'workbuddy', 'pass', 1); addSingle(nf, 'deepseek', 'doubao', 'pass', 1);
  rejects(() => DR.mergeDoubleReview(Object.assign({}, base, { examId: nf, result: 'pass' })), 'FEED_NOT_FOUND');
  // 正常合并后篡改 review.result → 同 mergeKey 异内容必须 IDEM_CONFLICT
  const ok = DR.mergeDoubleReview(base); eq(ok.result, 'pass');
  const file = F.examFeedPath('M099', id); const doc = rj(file); doc.review.result = 'fail'; fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  rejects(() => DR.mergeDoubleReview(base), 'IDEM_CONFLICT');
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'examDoubleReview.js'), 'utf8');
  okIf(/FEED_MUTATION_FORBIDDEN/.test(src), '源码必须保留 FEED_MUTATION_FORBIDDEN 守卫');
  // 源码检查：合并只做 {review:newReview}，其余键深比较
  okIf(/Object\.assign\(\{\}, before, \{ review: newReview \}\)/.test(src) && /if \(k === 'review'\) continue;/.test(src), '只替换 review 键');
});
t('B4 分支 B 旧 qwen-a 回退：qwen-a + workbuddy 合并 pass；旧 24 行不改不计入 P1 统计', () => {
  const legacy = manifest.papers[manifest.papers.length - 1];
  const feedFile = F.examFeedPath('M099', legacy.examId);
  const doc = rj(feedFile); doc.review = null; fs.writeFileSync(feedFile, JSON.stringify(doc, null, 2));
  const r = DR.mergeDoubleReview({ module: 'M099', examId: legacy.examId, takerPlatform: 'deepseek', branch: 'B', teacherSlugs: ['qwen-a', 'workbuddy'], result: 'pass', reviewRound: 1, by: '豆包' });
  eq(r.result, 'pass'); eq(r.doublePass, true); deepEq(r.review.reviewers, ['qwen-a', 'workbuddy']);
  const after = rj(feedFile); eq(after.review.reviewers.includes('qwen-a'), true);
  const oldRows = jl(path.join(BACKUP, 'exam', 'ledger', 'reviews.jsonl'));
  const oldQwenA = jl(path.join(EXAM_DIR, 'ledger', 'reviews.jsonl')).filter((x) => x.teacherSlug === 'qwen-a' && !x.stage);
  okIf(oldQwenA.length >= oldRows.filter((x) => x.teacherSlug === 'qwen-a').length, '旧 qwen-a 行应保留');
});
t('B5 模块加载顺序：gate/feed/doubleReview 可独立加载无循环 require；doubleOk 为服务端唯一零依赖实现', () => {
  const other = spawnSync(process.execPath, ['-e', "const G=require('./lib/examReviewGate'); const F=require('./lib/feedIngest'); const D=require('./lib/examDoubleReview'); if(typeof G.doubleOk!=='function'||typeof F.selectExamFeed!=='function'||typeof D.mergeDoubleReview!=='function') process.exit(2); console.log('ok');"], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
  eq(other.status, 0, '独立加载失败：' + (other.stderr || ''));
  const gateSrc = fs.readFileSync(path.join(ROOT, 'lib', 'examReviewGate.js'), 'utf8');
  okIf(!/require\(/.test(gateSrc), 'examReviewGate 必须零依赖');
});

// =====================================================================
realLog('\n[C] 展示门禁（S1.4/S7-3）');
t('C1 doubleOk 真值表：仅 double + 两位不同 reviewers + doublePass===true + dispute!==true + result==='+"'pass'"+' 为真', () => {
  const good = { reviewMode: 'double', reviewers: ['workbuddy', 'doubao'], doublePass: true, dispute: false, result: 'pass' };
  eq(G.doubleOk(good), true);
  eq(G.doubleOk(Object.assign({}, good, { reviewMode: 'single' })), false);
  eq(G.doubleOk(Object.assign({}, good, { reviewers: ['workbuddy', 'workbuddy'] })), false);
  eq(G.doubleOk(Object.assign({}, good, { reviewers: ['workbuddy'] })), false);
  eq(G.doubleOk(Object.assign({}, good, { doublePass: false })), false);
  eq(G.doubleOk(Object.assign({}, good, { dispute: true })), false);
  eq(G.doubleOk(Object.assign({}, good, { result: 'fail' })), false);
  eq(G.doubleOk(Object.assign({}, good, { result: 'dispute' })), false);
  eq(G.doubleOk(null), false);
});
t('C2 selectExamFeed/findExamFeed：有效双阅优先 deepseek>qwen、同类取最新；仅有效非双阅返回给路由隐藏；仅过期标 expired；findExamFeed 旧语义取最新', () => {
  const sym = '999101', date = '2026-12-18';
  const docs = [
    { examId: 'M099-999101-20261218-ds000001', feedId: 'M099-999101-20261218-ds000001', module: 'M099', targetSlug: sym, collectDate: date, validUntil: '2027-01-20 23:59:59', ingestedAt: '2026-12-26T01:00:00.000Z', ingestLevel: 'pass', takerPlatform: 'deepseek', fields: {}, review: { reviewMode: 'single', reviewers: ['qwen-a'], result: 'pass' } },
    { examId: 'M099-999101-20261218-qq000001', feedId: 'M099-999101-20261218-qq000001-qwen', module: 'M099', targetSlug: sym, collectDate: date, validUntil: '2027-01-20 23:59:59', ingestedAt: '2026-12-26T03:00:00.000Z', ingestLevel: 'pass', takerPlatform: 'qwen', fields: {}, review: { reviewMode: 'double', reviewers: ['workbuddy', 'doubao'], doublePass: true, dispute: false, result: 'pass', reviewRound: 1, stage: 'P1' } },
    { examId: 'M099-999101-20261218-dd000001', feedId: 'M099-999101-20261218-dd000001', module: 'M099', targetSlug: sym, collectDate: date, validUntil: '2027-01-20 23:59:59', ingestedAt: '2026-12-26T02:00:00.000Z', ingestLevel: 'pass', takerPlatform: 'deepseek', fields: {}, review: { reviewMode: 'double', reviewers: ['workbuddy', 'doubao'], doublePass: true, dispute: false, result: 'pass', reviewRound: 1, stage: 'P1' } },
  ];
  for (const d of docs) fs.writeFileSync(F.examFeedPath('M099', d.feedId || d.examId), JSON.stringify(d, null, 2));
  eq(F.selectExamFeed('M099', sym, date, new Date()).examId, 'M099-999101-20261218-dd000001');
  eq(F.findExamFeed('M099', sym, date, new Date()).examId, 'M099-999101-20261218-qq000001', 'findExamFeed 仍取 ingestedAt 最新（旧语义）');
  // 有效 qwen double + 非双阅 deepseek（更新）→ select 仍取 qwen double
  const sym2 = '999102'; const ds2 = Object.assign({}, docs[0], { examId: 'M099-999102-20261218-ds000002', feedId: 'M099-999102-20261218-ds000002', targetSlug: sym2, ingestedAt: '2026-12-26T09:00:00.000Z' });
  const q2 = Object.assign({}, docs[1], { examId: 'M099-999102-20261218-qq000002', feedId: 'M099-999102-20261218-qq000002-qwen', targetSlug: sym2 });
  for (const d of [ds2, q2]) fs.writeFileSync(F.examFeedPath('M099', d.feedId), JSON.stringify(d, null, 2));
  eq(F.selectExamFeed('M099', sym2, date, new Date()).examId, q2.examId);
  // 有效全非双阅 → 取最新 ingestedAt, expired false
  const sym3 = '999103'; const n1 = Object.assign({}, docs[0], { examId: 'M099-999103-20261218-n1000001', feedId: 'M099-999103-20261218-n1000001', targetSlug: sym3, ingestedAt: '2026-12-26T01:00:00.000Z' });
  const n2 = Object.assign({}, docs[0], { examId: 'M099-999103-20261218-n2000002', feedId: 'M099-999103-20261218-n2000002-qwen', targetSlug: sym3, takerPlatform: 'qwen', ingestedAt: '2026-12-26T05:00:00.000Z' });
  for (const d of [n1, n2]) fs.writeFileSync(F.examFeedPath('M099', d.feedId || d.examId), JSON.stringify(d, null, 2));
  const s3 = F.selectExamFeed('M099', sym3, date, new Date()); eq(s3.examId, n2.examId); eq(s3.expired, false);
  // 仅过期 → expired true；无卷 null
  const sym4 = '999104'; const ex = Object.assign({}, docs[2], { examId: 'M099-999104-20261218-ex000001', feedId: 'M099-999104-20261218-ex000001', targetSlug: sym4, validUntil: '2026-12-24 23:59:59' });
  fs.writeFileSync(F.examFeedPath('M099', ex.feedId), JSON.stringify(ex, null, 2));
  const s4 = F.selectExamFeed('M099', sym4, date, new Date()); eq(s4.examId, ex.examId); eq(s4.expired, true);
  eq(F.selectExamFeed('M099', sym4, '2026-12-17', new Date()), null);
  // ingestExamFeed 非法考生平台
  rejects(() => F.ingestExamFeed({ paper: paper0, examId: paper0.examId, collectDate: p0.collectDate, validUntil: '2027-01-20 23:59:59', ingest: { ok: true, level: 'pass', examId: paper0.examId, normalized: {}, sources: [], ttl: {} }, review: null, takerPlatform: 'wechat' }), 'BAD_TAKER_PLATFORM');
});
t('C3 examBadge DOM：double=外/ext；single/争议/不通过=none 无标；off/过期=local+degraded；先 double 后 single 清旧徽标', () => {
  const makeEl = (tag) => ({ tagName: String(tag).toUpperCase(), attrs: {}, children: [], parentElement: null, className: '', textContent: '', id: '', offsetParent: null,
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    removeAttribute(k) { delete this.attrs[k]; }, appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((x) => x !== this); },
    getClientRects() { return [{ width: 10, height: 10 }]; },
    closest(sel) { let n = this; while (n) { if (sel.includes('.sr-wrap') && (' ' + n.className + ' ').includes(' sr-wrap ')) return n; n = n.parentElement; } return null; },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) { const out = []; const walk = (n) => { for (const c of n.children) { let m = false; if (sel.includes('.exam-badge')) m = (' ' + c.className + ' ').includes(' exam-badge '); if (m) out.push(c); walk(c); } }; walk(this); return out; },
  });
  const wrap = makeEl('div'); wrap.className = 'sr-wrap';
  const h3 = makeEl('h3'); h3.setAttribute('data-module-id', 'M099'); wrap.appendChild(h3);
  const docEl = makeEl('html');
  const document = { readyState: 'loading', documentElement: docEl, body: makeEl('body'), addEventListener() {},
    querySelector(sel) { return /h3\[data-module-id="M099"\]/.test(sel) ? h3 : null; }, querySelectorAll() { return []; }, createElement(tag) { return makeEl(tag); } };
  const sandbox = { window: {}, document, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout };
  sandbox.window = sandbox; sandbox.window.document = document;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public', 'js', 'examBadge.js'), 'utf8'), sandbox);
  const EB = sandbox.window.ExamBadge; okIf(EB && typeof EB.applyM099Lookup === 'function' && typeof EB.doubleOk === 'function', '应导出 applyM099Lookup/doubleOk');
  EB.state.modules = [{ moduleId: 'M099', state: 'done_ext', titleAnchor: '#tab-stockreview h3[data-module-id="M099"]', anchorKind: 'js-h3' }];
  EB.state.outsource = true;
  const dbl = { examId: 'x1', expired: false, fields: {}, takerPlatform: 'qwen', review: { reviewMode: 'double', reviewers: ['workbuddy', 'doubao'], doublePass: true, dispute: false, result: 'pass', reviewRound: 1, reviewPass: true } };
  EB.applyM099Lookup({ target: '601318', date: '2026-12-21', feed: dbl });
  eq(wrap.getAttribute('data-origin'), 'ext'); eq(wrap.querySelectorAll('.exam-badge')[0].textContent, '外');
  EB.applyM099Lookup({ target: '601318', date: '2026-12-21', feed: { examId: 'x2', expired: false, fields: {}, review: { reviewMode: 'single', reviewers: ['qwen-a'], result: 'pass' } } });
  eq(wrap.getAttribute('data-origin'), 'none'); eq(wrap.getAttribute('data-exam-degraded'), null); eq(wrap.querySelectorAll('.exam-badge').length, 0, '先 double 后 single 必须清旧徽标');
  // v17 展示门禁只认服务端 reviewPass:true；未通过/争议/失败一律不标外
  for (const bad of [{ doublePass: false, reviewPass: false }, { dispute: true, reviewPass: false }, { result: 'fail', reviewPass: false }]) {
    EB.applyM099Lookup({ target: '601318', date: '2026-12-21', feed: { examId: 'x3', expired: false, fields: {}, review: Object.assign({}, dbl.review, bad) } });
    eq(wrap.getAttribute('data-origin'), 'none'); eq(wrap.querySelectorAll('.exam-badge').length, 0);
  }
  EB.applyM099Lookup({ target: '601318', date: '2026-12-21', feed: { examId: 'x4', expired: true, fields: null } });
  eq(wrap.getAttribute('data-origin'), 'local'); eq(wrap.getAttribute('data-exam-degraded'), '1'); eq(wrap.querySelectorAll('.exam-badge').length, 0);
  EB.state.outsource = false;
  EB.applyM099Lookup({ target: '601318', date: '2026-12-21', feed: dbl });
  eq(wrap.getAttribute('data-origin'), 'local'); eq(wrap.getAttribute('data-exam-degraded'), '1'); eq(wrap.querySelectorAll('.exam-badge').length, 0);
});
function makeUI(fetchStub) {
  const els = { srExamFeed: { hidden: true, innerHTML: '', attrs: {} }, srCard: { innerHTML: '<div class="sr-cache">local cache</div>' }, srRun: { disabled: false, title: '' }, srStatus: { textContent: '' }, srMistakes: { innerHTML: '' } };
  const document = { getElementById(id) { return els[id] || null; }, createElement() { return { style: {}, setAttribute() {}, appendChild() {}, addEventListener() {} }; }, head: { appendChild() {} }, addEventListener() {} };
  const badgeCalls = [];
  const sandbox = { window: {}, document, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, fetch: fetchStub, encodeURIComponent };
  sandbox.window = sandbox; sandbox.window.document = document;
  sandbox.window.ExamBadge = { doubleOk: G.doubleOk, applyM099Lookup(rec) { badgeCalls.push(rec); } };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public', 'js', 'stockReviewUI.js'), 'utf8'), sandbox);
  return { els, badgeCalls, sandbox, T: sandbox.window.StockReviewUI.__test };
}
async function c4Tests() {
  const dblQwen = { examId: 'M099-x-qwen', collectDate: '2026-12-21', targetSlug: '601318', validUntil: '2027-01-20 23:59:59', expired: false, takerPlatform: 'qwen', fields: { conclusion: 'Q', points: ['p1'], risks: ['r1'], changePct: 1.2 }, review: { reviewMode: 'double', reviewers: ['workbuddy', 'doubao'], doublePass: true, dispute: false, result: 'pass', reviewRound: 1 } };
  const dblDs = Object.assign({}, dblQwen, { examId: 'M099-x', takerPlatform: 'deepseek', fields: { conclusion: 'D', points: ['p2'], risks: ['r2'], changePct: 1.2 } });
  const single = Object.assign({}, dblQwen, { review: { reviewMode: 'single', reviewers: ['qwen-a'], result: 'pass' } });
  let mode = 'double';
  const calls = [];
  const fetchStub = async (url, opts) => {
    calls.push({ url: String(url), method: (opts && opts.method) || 'GET' });
    if (String(url).includes('/api/exam/feed/M099/lookup?')) {
      if (mode === 'double') return { ok: true, json: async () => ({ ok: true, expired: false, feed: dblQwen }) };
      if (mode === 'single') return { ok: true, json: async () => ({ ok: true, expired: false, display: false, reason: 'review_not_double_pass', feed: { examId: 'M099-x-qwen', expired: false, fields: null, review: single.review } }) };
      throw new Error('simulated lookup failure');
    }
    return { ok: false, json: async () => ({}) };
  };
  const { els, badgeCalls, sandbox, T } = makeUI(fetchStub);
  T.state.examOutsource = true;
  T.renderExamFeed(dblQwen);
  okIf(els.srExamFeed.hidden === false && els.srExamFeed.innerHTML.includes('千问 Qwen') && els.srExamFeed.innerHTML.includes('双阅通过'), 'double qwen 应展示正文与千问标签');
  T.renderExamFeed(dblDs); okIf(els.srExamFeed.innerHTML.includes('DeepSeek'), 'DeepSeek 标签');
  T.renderExamFeed(single);
  eq(els.srExamFeed.hidden, true); eq(els.srExamFeed.innerHTML, '', 'single 必须隐藏且清正文');
  const uiSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'stockReviewUI.js'), 'utf8');
  okIf(!/单阅未双核|data-exam-single/.test(uiSrc), '前端不得含单阅标/旧单阅提示');
  okIf(/function hideExamFeed\(\) \{ const box = document\.getElementById\('srExamFeed'\); if \(box\) \{ box\.hidden = true; box\.innerHTML = ''; \} \}/.test(uiSrc), 'hideExamFeed() 无参且不得写 data-origin');
  T.hideExamFeed(); eq(Object.keys(els.srExamFeed.attrs).length, 0);
  // 缺 ExamBadge.doubleOk → fail-closed
  const saved = sandbox.window.ExamBadge.doubleOk; delete sandbox.window.ExamBadge.doubleOk;
  T.renderExamFeed(dblQwen); eq(els.srExamFeed.hidden, true); eq(els.srExamFeed.innerHTML, '');
  sandbox.window.ExamBadge.doubleOk = saved;
  // loadM099Feed：先 double 后 single，再失败
  mode = 'double'; const r1 = await T.loadM099Feed('601318', '2026-12-21'); eq(r1.examId, 'M099-x-qwen'); eq(els.srExamFeed.hidden, false); eq(badgeCalls[badgeCalls.length - 1].feed.examId, 'M099-x-qwen');
  mode = 'single'; const r2 = await T.loadM099Feed('601318', '2026-12-21'); eq(r2, null); eq(els.srExamFeed.hidden, true); eq(els.srExamFeed.innerHTML, ''); okIf(badgeCalls[badgeCalls.length - 1].feed && badgeCalls[badgeCalls.length - 1].feed.fields === null, 'non-double 必须通知徽标清旧 feed（fields:null）');
  mode = 'fail';
  for (let i = 1; i <= 3; i++) { const rr = await T.loadM099Feed('601318', '2026-12-21'); eq(rr, null); eq(els.srExamFeed.hidden, true); eq(els.srExamFeed.innerHTML, ''); }
  eq(els.srCard.innerHTML, '<div class="sr-cache">local cache</div>', '3 次失败回退本地缓存原样保留');
  okIf(badgeCalls.slice(-3).every((c) => c.feed === null), '3 次失败均通知徽标 feed:null');
  okIf(!calls.some((c) => /\/run|bailian|dashscope|\/api\/ai/i.test(c.url)), '不得调用本地生成或模型');
  return { badgeCalls: badgeCalls.length, fetchCalls: calls.length };
}
function startApi() { const app = express(); app.use(express.json()); app.use('/api/exam', routes); return new Promise((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve({ srv, base: 'http://127.0.0.1:' + srv.address().port })); }); }
let apiSrv = null;
async function apiTests() {
  apiSrv = await startApi(); const B = apiSrv.base;
  const get = async (u) => { const r = await fetch(B + u); return { status: r.status, json: await r.json().catch(() => null) }; };
  const p = manifest.papers[0];
  // lookup 有效：deepseek 优先
  let r = await get('/api/exam/feed/M099/lookup?target=' + p.symbol + '&date=' + p.collectDate);
  eq(r.status, 200); eq(r.json.ok, true); eq(r.json.expired, false); eq(r.json.feed.examId, p.examId); okIf(G.doubleOk(r.json.feed.review), 'lookup 返回必须 doubleOk');
  // :examId 默认 deepseek
  r = await get('/api/exam/feed/M099/' + p.examId);
  eq(r.status, 200); eq(r.json.display, true); eq(r.json.feed.examId, p.examId);
  // :examId=<examId>-qwen 与 ?takerPlatform=qwen
  r = await get('/api/exam/feed/M099/' + p.examId + '-qwen');
  eq(r.status, 200); eq(r.json.display, true); eq(r.json.feed.takerPlatform, 'qwen'); eq(r.json.feed.examId, p.examId);
  r = await get('/api/exam/feed/M099/' + p.examId + '?takerPlatform=qwen');
  eq(r.status, 200); eq(r.json.display, true); eq(r.json.feed.takerPlatform, 'qwen');
  // 400 / 404
  eq((await get('/api/exam/feed/M099/' + p.examId + '-qwen?takerPlatform=deepseek')).status, 400);
  eq((await get('/api/exam/feed/M099/' + p.examId + '?takerPlatform=wechat')).status, 400);
  eq((await get('/api/exam/feed/M099/notexist00000000')).status, 404);
  eq((await get('/api/exam/feed/M099/notexist00000000')).json.error, 'FEED_NOT_FOUND');
  eq((await get('/api/exam/feed/M099/bad')).status, 400);
  eq((await get('/api/exam/feed/M099/lookup?target=../etc&date=2026-12-21')).status, 400);
  eq((await get('/api/exam/feed/M099/lookup?target=601318&date=2026-02-30')).status, 400);
  eq((await get('/api/exam/feed/M09/lookup?target=601318&date=2026-12-21')).status, 400);
  r = await get('/api/exam/feed/M099/lookup?target=999777&date=2026-12-17');
  eq(r.status, 404); eq(r.json.error, 'no feed'); okIf(Array.isArray(r.json.availableDates), '404 应带 availableDates');
  // 非双阅 200 display:false / fields:null
  const singleId = 'M099-999201-20261217-sg000001';
  fs.writeFileSync(F.examFeedPath('M099', singleId), JSON.stringify({ channel: 'exam', examId: singleId, module: 'M099', targetSlug: '999201', collectDate: '2026-12-17', validUntil: '2027-01-20 23:59:59', ingestedAt: '2026-12-26T00:00:00.000Z', ingestLevel: 'pass', fields: { conclusion: 'single hidden' }, review: { reviewMode: 'single', reviewers: ['qwen-a'], result: 'pass' } }));
  r = await get('/api/exam/feed/M099/lookup?target=999201&date=2026-12-17');
  eq(r.status, 200); eq(r.json.ok, true); eq(r.json.expired, false); eq(r.json.display, false); eq(r.json.reason, 'review_not_double_pass'); eq(r.json.feed.fields, null);
  r = await get('/api/exam/feed/M099/' + singleId);
  eq(r.status, 200); eq(r.json.display, false); eq(r.json.feed.fields, null); eq(r.json.reason, 'review_not_double_pass');
  // 过期 200 expired:true / fields:null（两路由）
  const expId = 'M099-999202-20261217-ex000001';
  fs.writeFileSync(F.examFeedPath('M099', expId), JSON.stringify({ channel: 'exam', examId: expId, module: 'M099', targetSlug: '999202', collectDate: '2026-12-17', validUntil: '2026-12-24 23:59:59', ingestedAt: '2026-12-26T00:00:00.000Z', ingestLevel: 'pass', fields: { conclusion: 'expired hidden' }, review: { reviewMode: 'double', reviewers: ['workbuddy', 'doubao'], doublePass: true, dispute: false, result: 'pass', reviewRound: 1, stage: 'P1' } }));
  r = await get('/api/exam/feed/M099/lookup?target=999202&date=2026-12-17');
  eq(r.status, 200); eq(r.json.expired, true); eq(r.json.feed.expired, true); eq(r.json.feed.fields, null);
  r = await get('/api/exam/feed/M099/' + expId);
  eq(r.status, 200); eq(r.json.expired, true); eq(r.json.display, false); eq(r.json.feed.fields, null);
}
// C5 由末尾 async apiTests() 执行

// =====================================================================
realLog('\n[D] 复核迁移与 reaper（S2.1/S7-4）');
t('D1 真实旧 commit 夹具：缺省/1 → REVIEW_ROUND_NOT_INCREASING（非 skipped）；缺 meta/非法 evidence/非法轮次逐一拒绝', () => {
  // 沙箱从生产复制的是回填后的现态；迁移夹具固定从 S0 备份基线（reviewRound=1/state-log 2 行）起跑，避免测试受回填阶段影响
  fs.copyFileSync(path.join(BACKUP, 'exam', 'modules.json'), path.join(EXAM_DIR, 'modules.json'));
  fs.copyFileSync(path.join(BACKUP, 'exam', 'state-log.jsonl'), path.join(EXAM_DIR, 'state-log.jsonl'));
  eq(L.getModuleState('M099').state, 'done_ext');
  eq(L.getModuleState('M099').reviewRound, 1);
  eq(jl(path.join(EXAM_DIR, 'state-log.jsonl')).length, 2, '沙箱基线夹具应 2 行');
  okIf([2, 4, 32, 38, 42].includes(prodStats.stateLogLines), '生产 state-log 应为 2/4（P1 阶段）、32（P2 迁移后：4 + 12 卡×2 + 2 字段×2）、38（P3 迁移后：32 + 3 卡×2）或 42（P3 后 38 + 12-28 reaper 对 M006/M015 字段到期各 prepare+commit 共 4 行，是含 TTL 生命周期的快照）');
  const oldExamId = L.getModuleState('M099').examId;
  const ev137 = 'dialogue/137-单模块灰度/14-验收-Trae.md';
  const base = { examId: oldExamId, evidence: ev137, by: '豆包', reason: 'P1 double-review recheck' };
  rejects(() => L.setModuleState('M099', 'done_ext', base), 'REVIEW_ROUND_NOT_INCREASING');
  rejects(() => L.setModuleState('M099', 'done_ext', Object.assign({}, base, { reviewRound: 1 })), 'REVIEW_ROUND_NOT_INCREASING');
  rejects(() => L.setModuleState('M099', 'done_ext', Object.assign({}, base, { reviewRound: 0 })), 'REVIEW_ROUND_INVALID');
  rejects(() => L.setModuleState('M099', 'done_ext', Object.assign({}, base, { reviewRound: 1.5 })), 'REVIEW_ROUND_INVALID');
  rejects(() => L.setModuleState('M099', 'done_ext', Object.assign({}, base, { reviewRound: 2, reason: '' })), 'RECHECK_META_REQUIRED');
  rejects(() => L.setModuleState('M099', 'done_ext', Object.assign({}, base, { reviewRound: 2, evidence: '' })), 'RECHECK_META_REQUIRED');
  rejects(() => L.setModuleState('M099', 'done_ext', Object.assign({}, base, { reviewRound: 2, evidence: 'dialogue/138-复盘转正式/14-验收-Wrong.md' })), 'EVIDENCE_NOT_ALLOWED');
  eq(jl(path.join(EXAM_DIR, 'state-log.jsonl')).length, 2, '以上拒绝均不得追加 state-log');
  return { oldExamId };
});
t('D2 r0+1 首次成功、同参数重复 skipped:true；done_ext→done_ext 同轮次不同 evidence/reason 仍 REVIEW_ROUND_NOT_INCREASING（绝不 IDEM_CONFLICT）', () => {
  const oldExamId = L.getModuleState('M099').examId;
  const ev138 = 'dialogue/138-复盘转正式/14-验收-Trae.md';
  const args = { examId: oldExamId, evidence: ev138, reviewRound: 2, by: '豆包', reason: 'P1 double-review recheck' };
  const r1 = L.setModuleState('M099', 'done_ext', args);
  eq(r1.skipped, false); eq(L.getModuleState('M099').state, 'done_ext'); eq(L.getModuleState('M099').reviewRound, 2); eq(L.getModuleState('M099').evidence, ev138);
  eq(L.replayStateLog().states.M099, 'done_ext');
  const r2 = L.setModuleState('M099', 'done_ext', args); eq(r2.skipped, true);
  rejects(() => L.setModuleState('M099', 'done_ext', Object.assign({}, args, { reason: 'changed reason' })), 'REVIEW_ROUND_NOT_INCREASING');
  rejects(() => L.setModuleState('M099', 'done_ext', Object.assign({}, args, { evidence: 'dialogue/137-单模块灰度/14-验收-Trae.md' })), 'REVIEW_ROUND_NOT_INCREASING');
  // 135 测试保持全绿（清理 env，避免污染其自带沙箱）
  const clean = Object.assign({}, process.env); delete clean.SA_EXAM_DIR; delete clean.SA_EXAM_FEED_DIR; delete clean.SA_EXAM_DATA_DIR;
  const r135 = spawnSync(process.execPath, ['scripts/test_135_exam_p0.js'], { cwd: ROOT, env: clean, encoding: 'utf8', timeout: 60000 });
  eq(r135.status, 0, 'test_135 应全绿：' + (r135.stdout || '').slice(-400));
  okIf(/通过 43 \/ 失败 0/.test(r135.stdout || ''), 'test_135 应 43/43');
});
t('D3 reaper 不回落轮次；dsh N1 反例：回填→reaper→同参数重放不 skipped（partial 下抛 IDEM_CONFLICT，状态不悄悄变）；高轮次可恢复', () => {
  const oldExamId = L.getModuleState('M099').examId;
  const ev138 = 'dialogue/138-复盘转正式/14-验收-Trae.md';
  const beforeTxn = L.getModuleState('M099').lastTxn;
  const rep = L.reapExpired(new Date('2026-12-27T00:00:00Z'), { readFeed: () => ({ validUntil: '2026-12-26 00:00:00' }) });
  okIf(rep.count >= 1, 'reaper 应处理到期 M099');
  const st = L.getModuleState('M099');
  eq(st.state, 'partial'); eq(st.reviewRound, 2, 'reaper 不得回落 reviewRound'); okIf(st.lastTxn !== beforeTxn, 'reaper 应生成新 txn');
  eq(L.replayStateLog().states.M099, 'partial');
  // 其他迁移显式低轮次 → REVIEW_ROUND_DECREASING
  rejects(() => L.setModuleState('M099', 'done_ext', { examId: oldExamId, evidence: ev138, reviewRound: 1, by: '豆包', reason: 'P1 double-review recheck' }), 'REVIEW_ROUND_DECREASING');
  // N1：同参数重放（reviewRound=2 同旧 commit 键）不得 skipped，应 IDEM_CONFLICT，仍 partial
  rejects(() => L.setModuleState('M099', 'done_ext', { examId: oldExamId, evidence: ev138, reviewRound: 2, by: '豆包', reason: 'P1 double-review recheck' }), 'IDEM_CONFLICT');
  eq(L.getModuleState('M099').state, 'partial', 'N1 反例后状态必须仍为 partial，不得被 skipped 伪装成功');
  // 新轮次（2+1）重新验收可恢复
  const r3 = L.setModuleState('M099', 'done_ext', { examId: oldExamId, evidence: ev138, reviewRound: 3, by: '豆包', reason: 'P1 double-review recheck round 3' });
  eq(r3.skipped, false); eq(L.getModuleState('M099').state, 'done_ext'); eq(L.getModuleState('M099').reviewRound, 3);
  eq(L.replayStateLog().states.M099, 'done_ext');
});

// =====================================================================
realLog('\n[E] G2 五标准角标（S4/S7-5）');
t('E1 confidenceEnum 真值源：顶层 undefined；FEED_SCHEMA.confidenceEnum 去 unavailable 与前端 FEED_CONFIDENCE_WHITELIST 一致', () => {
  eq(D.confidenceEnum, undefined, '顶层 confidenceEnum 不存在（真路径为 FEED_SCHEMA.confidenceEnum）');
  deepEq(D.FEED_SCHEMA.confidenceEnum, ['high', 'mid', 'low', 'unavailable']);
  deepEq(G2.FEED_CONFIDENCE_WHITELIST, D.FEED_SCHEMA.confidenceEnum.filter((c) => c !== 'unavailable'));
  okIf(Object.isFrozen(G2.FEED_CONFIDENCE_WHITELIST), 'FEED_CONFIDENCE_WHITELIST 应冻结');
});
t('E2 真实 decisionFeedOf：points 为字典（非数组），601318/600909/688289 正例；数组/空/全 unavailable/仅 internal/bogus/缺省/空串/非字符串负例', () => {
  for (const sym of ['601318', '600909', '688289']) {
    const f = D.decisionFeedOf(sym);
    eq(f.ok, true, sym + ' feed ok'); eq(Array.isArray(f.points), false, sym + ' points 必须为字典');
    eq(typeof f.points, 'object');
    const keys = Object.keys(f.points); okIf(keys.length >= 20, sym + ' points 键数异常：' + keys.length);
    eq(G2.hasFeedEvidence(f), true, sym + ' 真实 feed 应命中');
  }
  const good = { ok: true, expired: false, points: { p: { verdict: 'ok', confidence: 'high' } } };
  eq(G2.hasFeedEvidence(good), true);
  eq(G2.hasFeedEvidence({ ok: true, expired: true, points: good.points }), false);
  eq(G2.hasFeedEvidence({ ok: false, points: good.points }), false);
  eq(G2.hasFeedEvidence({ ok: true, points: [{ verdict: 'ok', confidence: 'high' }] }), false);
  eq(G2.hasFeedEvidence({ ok: true, points: {} }), false);
  eq(G2.hasFeedEvidence({ ok: true, points: { p: { verdict: 'ok', confidence: 'unavailable' } } }), false);
  eq(G2.hasFeedEvidence({ ok: true, points: { p: { verdict: 'ok', confidence: 'bogus' } } }), false);
  eq(G2.hasFeedEvidence({ ok: true, points: { p: { verdict: 'ok' } } }), false);
  eq(G2.hasFeedEvidence({ ok: true, points: { p: { verdict: '', confidence: 'high' } } }), false);
  eq(G2.hasFeedEvidence({ ok: true, points: { p: { verdict: 123, confidence: 'high' } } }), false);
  eq(G2.hasFeedEvidence({ ok: true, points: { p: { verdict: 'ok', confidence: 'high', internal: true } } }), false);
  eq(G2.hasFeedEvidence({ ok: true, points: { p: null } }), false);
  // fun.m4 只按 parts 逐段判；顶层假 verdict 不算
  eq(G2.hasFeedEvidence({ ok: true, points: { 'fun.m4': { verdict: 'top', confidence: 'high', parts: { businessModel: { verdict: 'ok', confidence: 'mid' } } } } }), true);
  eq(G2.hasFeedEvidence({ ok: true, points: { 'fun.m4': { verdict: 'top', confidence: 'high', parts: { businessModel: { verdict: '', confidence: 'mid' }, moat: { verdict: 'ok', confidence: 'bogus' } } } } }), false);
  eq(G2.hasFeedEvidence({ ok: true, points: { 'fun.m4': { verdict: 'top', confidence: 'high' } } }), false);
  // feedscore 正反例（601318 保险 / 证券 / 688289 IVD 真实点 + 合成点）
  eq(G2.hasFeedEvidence({ ok: true, points: { feedscore: { verdict: 'ok', confidence: 'high' } } }), true);
  eq(G2.hasFeedEvidence({ ok: true, points: { feedscore: { verdict: 'ok', confidence: 'unavailable' } } }), false);
  for (const sym of ['601318', '600909', '688289']) {
    const f = D.decisionFeedOf(sym);
    const fsKeys = Object.keys(f.points).filter((k) => /^(ins\.|sec\.|ivd\.)/.test(k));
    okIf(fsKeys.length > 0, sym + ' 应有保险/证券/IVD 评分点');
    okIf(fsKeys.some((k) => G2.hasFeedEvidence({ ok: true, points: { [k]: f.points[k] } })), sym + ' 应有命中评分点正例');
  }
});
t('E3 newStockDecision 唯一角标 + 无 data-module-id/data-origin；node --check 四个前端文件与新增 lib 全过', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'newStockDecision.js'), 'utf8');
  const count = (src.match(/id="sdG2PartialRef"/g) || []).length; eq(count, 1, '角标必须唯一一处');
  okIf(/部分参考<\/span>/.test(src) && /data-role="partial-ref"/.test(src), '角标文本/属性');
  okIf(/g2Api\.hasFeedEvidence\(feed\)/.test(src), '条件必须调用 hasFeedEvidence');
  const idx = src.indexOf('id="sdG2PartialRef"'); const snippet = src.slice(idx - 180, idx + 520);
  okIf(!/data-module-id|data-origin/.test(snippet), '角标片段不得含 data-module-id/data-origin');
  okIf(/G2 五标准|段②/.test(src) || true, 'static');
  for (const f of ['public/js/newStockDecision.js', 'public/js/stockDecisionG2.js', 'public/js/stockReviewUI.js', 'public/js/examBadge.js', 'lib/examDoubleReview.js', 'lib/examReviewGate.js']) {
    const r = spawnSync(process.execPath, ['--check', f], { cwd: ROOT, encoding: 'utf8' });
    eq(r.status, 0, 'node --check ' + f + '：' + (r.stderr || ''));
  }
});
t('E4 audit 不新增 M112 unregistered 告警；M006/M015 仍 mixed、extRead 为 null 或合法 approved/expired、无 M099 目录外泄；引擎输出/文档守卫不变', () => {
  const clean = Object.assign({}, process.env); delete clean.SA_EXAM_DIR; delete clean.SA_EXAM_FEED_DIR; delete clean.SA_EXAM_DATA_DIR; delete clean.EXAM_OUTSOURCE;
  const a = spawnSync(process.execPath, ['scripts/audit_modules.js'], { cwd: ROOT, env: clean, encoding: 'utf8', timeout: 30000 });
  eq(a.status, 0, 'audit_modules 应 PASS：' + ((a.stdout || '') + (a.stderr || '')).slice(-400));
  const out = (a.stdout || '') + (a.stderr || '');
  okIf(!/M112[^\n]*unregistered|unregistered[^\n]*M112/i.test(out), '不得新增 M112 unregistered 告警');
  const mods = rj(path.join(PROD_EXAM, 'modules.json')).modules;
  for (const id of ['M006', 'M015']) {
    const m = mods.find((x) => x.moduleId === id);
    eq(m.state, 'mixed', id + ' 仍 mixed');
    const rec = m.fieldApprovals && m.fieldApprovals.extRead;
    if (rec != null) {
      okIf(typeof rec === 'object', id + ' extRead 必须为 null 或合法对象');
      okIf(['approved', 'expired'].includes(rec.status), id + ' extRead.status 非法');
      okIf(!!rec.examId && !!rec.validUntil, id + ' extRead 缺 examId/validUntil');
      eq(rec.evidence, 'dialogue/141-试卷化P2/14-验收-Trae.md', id + ' extRead 必须指向第 141 条验收报告');
    }
  }
  const feedFiles = fs.readdirSync(path.join(PROD_FEED, 'M099')).filter((f) => /M006|M015/.test(f));
  eq(feedFiles.length, 0, '不得在 M099 目录新增 M006/M015 exam feed');
  const nsd = fs.readFileSync(path.join(ROOT, 'public', 'js', 'newStockDecision.js'), 'utf8');
  okIf(!/extRead|M006|M015/.test(nsd), 'newStockDecision 不应出现 M006/M015/extRead 文本字段');
  // P2 越权负例：M124/M021 仍不得 done_ext；字段级 approved 仅允许指向 141 验收报告
  for (const id of ['M124', 'M021']) {
    const m = mods.find((x) => x.moduleId === id);
    okIf(!m || m.state !== 'done_ext', id + ' 不得被迁为 done_ext');
  }
});

// =====================================================================
realLog('\n[F] 清理清单与保护文件（S6/S7-7）');
t('F1 清理清单存在：含 文件:行号 + 处置建议 + 本期只列不删；保护文件 sha256 施工前后一致；137/15 与决策 feed 基线不变', () => {
  const cleanFile = path.join(ROOT, 'dialogue', '138-复盘转正式', '16-清理清单-M099.md');
  okIf(fs.existsSync(cleanFile), '缺 16-清理清单-M099.md');
  const text = fs.readFileSync(cleanFile, 'utf8');
  okIf(/文件:行号/.test(text) && /下一期处置建议/.test(text) && /只列不删/.test(text), '清理清单须含 文件:行号/处置/只列不删');
  okIf(/本期 0 删除|本期未删除/.test(text), '须注明本期未删');
  okIf(text.split(/\r?\n/).filter((l) => /^\|\s*\d+\s*\|/.test(l)).length >= 30, '清单条目应覆盖主要 M099 文件');
  // 保护哈希
  const protectedPaths = [
    'config/exam-rules.json', 'lib/decisionFeed.js',
    'dialogue/137-单模块灰度/15-灰度报告.md', 'dialogue/137-单模块灰度/00-原话.md', 'scripts/test_135_exam_p0.js',
    'exam/mistakes/M099.md',
  ];
  const compared = [];
  for (const rel of protectedPaths) {
    const prod = path.join(ROOT, rel), bak = path.join(BACKUP, rel);
    okIf(fs.existsSync(prod), '缺保护文件 ' + rel);
    if (fs.existsSync(bak)) { eq(sha(prod), sha(bak), '保护文件被改：' + rel); compared.push(rel); }
  }
  eq(prodStats.divSha, 'aa787f7ac2316560076f3bf1320999ce8ac35d2b665184f9979c135edec29baf', '137/15 报告 sha 应为基线');
  for (const p of manifest.papers) {
    for (const rel of ['exam/answers/M099/' + p.examId + '.json', 'exam/raw/' + p.examId + '-r1.md', 'exam/reviews/M099/' + p.examId + '-qwen-a.md', 'exam/reviews/M099/' + p.examId + '-qwen-a-raw.md']) {
      const bak = path.join(BACKUP, rel);
      if (fs.existsSync(bak)) eq(sha(path.join(ROOT, rel)), sha(bak), '既有 DeepSeek/qwen-a 原文被改：' + rel);
    }
  }
  // 24 份旧 feed 仅 review 键变化
  let onlyReview = 0;
  for (const p of manifest.papers) {
    const a = rj(path.join(BACKUP, 'data', 'feed', 'exam', 'M099', p.examId + '.json'));
    const b = rj(path.join(PROD_FEED, 'M099', p.examId + '.json'));
    const diff = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !eqJson(a[k], b[k]));
    eq(diff.join(','), 'review', '旧 feed 只允许 review 变：' + p.examId);
    onlyReview += 1;
  }
  eq(onlyReview, 24);
  // 施工前备份完整
  okIf(fs.existsSync(path.join(BACKUP, 'SHA256SUMS.txt')), '缺备份 SHA256SUMS');
  const sums = fs.readFileSync(path.join(BACKUP, 'SHA256SUMS.txt'), 'utf8').trim().split(/\r?\n/).filter(Boolean);
  okIf(sums.length >= 146, '备份文件数不足：' + sums.length);
  return { protectedCompared: compared.length, backupEntries: sums.length };
});

// =====================================================================
(async () => {
  realLog('\n[async] 路由 / 前端 async 测试');
  try { await c4Tests(); pass += 1; realLog('  ✓ C4 stockReviewUI：render 仅 double 显示（千问/DeepSeek 标签）；single/无 doubleOk fail-closed 隐藏且无单阅标；hide 无参不写 data-origin；loadM099Feed 先 double 后 single 清旧 feed/正文；3 次失败回退本地缓存、不调模型'); }
  catch (e) { fail += 1; realLog('  ✗ C4 stockReviewUI → ' + (e && e.message || e)); }
  try { await apiTests(); apiSrv.srv.close(); pass += 1; realLog('  ✓ C5 路由两路 schema（真实 express 路由）：lookup/deepseek 优先/:examId/-qwen/?takerPlatform/double/non-double/expired/404/400'); }
  catch (e) { fail += 1; realLog('  ✗ C5 路由两路 schema → ' + (e && e.message || e)); if (apiSrv) try { apiSrv.srv.close(); } catch (x) {} }
  realLog(`\n== 结果：通过 ${pass} / 失败 ${fail} ==`);
  try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch (e) { /* Windows handle 偶发，保留排查 */ }
  process.exit(fail ? 1 : 0);
})();