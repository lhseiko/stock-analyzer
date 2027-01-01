#!/usr/bin/env node
// @test-scope: local（纯本地临时目录/127.0.0.1 回环测试，无外网访问）
'use strict';
/**
 * 第161条 P1/P2/P3 本地真实行为测试（非静态 grep）：
 * - 真实 planDay 分组/4题分块/20文件上限/M010 slot
 * - 临时目录真实写中文卷/manifest/答案/幂等/sidecar
 * - loopback HTTP 路由真实监听和状态码
 * - 应急 grant、豆包自阅拦截、双阅票数、候选 feed 隔离
 * - 内部阅卷 CLI 子进程真实退出码与落盘
 * 不联网、不发题、不调用付费模型、不碰生产 data/feed。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(ROOT, 'tmp', 'r161-test-'));
process.env.SA_EXAM_RUNNER_TEST_ROOT = TMP;
process.env.SA_EXAM_DIR = path.join(TMP, 'exam');
process.env.SA_EXAM_FEED_DIR = path.join(TMP, 'data', 'feed', 'exam');
process.env.SA_EXAM_DATA_DIR = path.join(TMP, 'data', 'exam');

const E = require(path.join(ROOT, 'lib', 'examEmergency'));
const EP = require(path.join(ROOT, 'lib', 'examPlatforms'));
const F = require(path.join(ROOT, 'lib', 'feedIngest'));
const Breaker = require(path.join(ROOT, 'lib', 'examEmergencyBreaker'));
const Bridge = require(path.join(ROOT, 'lib', 'examV17IngestBridge'));
const Plan = require(path.join(ROOT, 'lib', 'examRunnerPlan'));
const Inbox = require(path.join(ROOT, 'lib', 'examEmergencyInbox'));
const ReviewWatcher = require(path.join(ROOT, 'lib', 'examEmergencyReviewWatcher'));
const ReviewSubmit = require(path.join(ROOT, 'lib', 'examEmergencyReviewSubmit'));
const { createEmergencyRouter } = require(path.join(ROOT, 'lib', 'examEmergencyRoutes'));
const V = require(path.join(ROOT, 'lib', 'examV17'));
const { ExamV17Ops: Ops } = require(path.join(ROOT, 'lib', 'examV17Ops'));
const examRoutes = require(path.join(ROOT, 'lib', 'examRoutes'));

const checks = [];
function ok(name, cond, extra) {
  if (!cond) {
    const e = new Error('ASSERT_FAILED: ' + name);
    e.extra = extra;
    throw e;
  }
  checks.push({ name, ok: true, ...(extra ? { extra } : {}) });
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });
}
function listen(app) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}
async function api(port, method, urlPath, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: payload ? { 'content-type': 'application/json' } : {},
    body: payload,
  });
  let json = null;
  try { json = await res.json(); } catch (_) {}
  return { status: res.status, json };
}
async function waitFor(predicate, timeoutMs = 3000, intervalMs = 20) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      if (await predicate()) return true;
    } catch (e) { lastError = e; }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const e = new Error('WAIT_FOR_TIMEOUT');
  e.lastError = lastError;
  throw e;
}

function m023Answer(code = '601318') {
  const support = code === '600909' ? '8.20 元' : '45 元';
  const pressure = code === '600909' ? '8.80 元' : '50 元';
  return [
    '一、技术面整体表现',
    '近期震荡偏强，均线初步修复，成交量温和放大。',
    '',
    '二、关键价位观察',
    `支撑参考 ${support}附近，压力参考 ${pressure}附近；依据是近期成交密集区。`,
    '',
    '三、判断证据与来源',
    `1. ${code} 示例行情数据，来源：https://example.com/${code} ，日期：2027-01-01。`,
    '',
    '四、数据截止日期',
    '2027-01-01',
  ].join('\n');
}

function m023CompanyBlock(index, code, name) {
  return `# 第${index}家：${name}（${code}）\n\n${m023Answer(code)}`;
}

function m023MultiAnswer() {
  return [
    m023CompanyBlock(1, '601318', '中国平安'),
    '',
    '---',
    '',
    m023CompanyBlock(2, '600909', '华安证券'),
  ].join('\n');
}

function planCount(profile) {
  const p = Plan.planDay({ operatingDate: '2027-01-04', allowAnyDate: true, profile });
  const built = E.buildTransportFiles(p.aiTasks, {});
  const m010 = built.files.flatMap((f) => f.questions.filter((q) => String(q.examId).includes('M010')).map((q) => ({
    examId: q.examId, slot: f.slot, platformKey: q.platformKey, targetLane: q.targetLane,
  })));
  return { aiTasks: p.aiTasks.length, files: built.files.length, groups: built.groupCount, m010 };
}

async function main() {
  // A1/A2：身份、slot 分组、4题分块、容量算术、M010 活卷 lane 不丢。
  ok('identity.doubao_emergency', EP.isKnownTaker('doubao_emergency') && EP.suffixFor('doubao_emergency') === '-doubao-emergency');
  ok('identity.manual_transport', EP.isKnownTaker('manual_transport') && EP.suffixFor('manual_transport') === '-mt');
  const feedExamId = 'M023-601318-20270101-1530';
  eq('identity.feedIdManual', F.feedIdFor(feedExamId, 'manual_transport'), feedExamId + '-mt');
  const attestMismatch = Bridge.validateV17Answer({
    contract: { moduleId: 'M023', requiredFields: [] }, answer: {},
    transportMeta: { attestedPlatform: 'deepseek', attestation: 'manual_transport' }, paper: {},
  });
  eq('identity.attestationBinding', attestMismatch.code, 'PLATFORM_ATTESTATION_MISMATCH');

  const breaker = new Breaker.BreakerStore({ root: TMP });
  breaker.recordSignal({ platformKey: 'deepseek', accountKey: 'old', signal: 'RATE_LIMITED' });
  const breakerOpen = breaker.recordSignal({ platformKey: 'deepseek', accountKey: 'old', signal: 'LOGIN_REQUIRED' });
  ok('breaker.twoRiskOpens', breakerOpen.open === true && breakerOpen.dispatchMode === 'manual_or_emergency_only');
  const waiting = breaker.recordSignal({ platformKey: 'qwen', signal: 'REPLY_PENDING' });
  ok('breaker.waitingNotRisk', waiting.open === false && waiting.consecutiveRisk === 0);
  ok('breaker.unknownAfterSendNoResend', breaker.canAutoResend('unknown_after_send') === false && breaker.canAutoResend('not_sent') === true);
  let resumeNeedsQuote = false;
  try { breaker.userResume({ platformKey: 'deepseek', accountKey: 'old' }); } catch (e) { resumeNeedsQuote = e.code === 'BAD_GRANT'; }
  ok('breaker.userResumeRequiresQuote', resumeNeedsQuote);
  breaker.userResume({ platformKey: 'deepseek', accountKey: 'old', userQuote: '恢复', anchor: 'user-test' });
  ok('breaker.userResumeCloses', breaker.get('deepseek', 'old').open === false);

  const normal = planCount('normal');
  const heavy = planCount('heaviest');
  eq('plan.normal.aiTasks', normal.aiTasks, 66);
  eq('plan.normal.files', normal.files, 21);
  eq('plan.heaviest.aiTasks', heavy.aiTasks, 70);
  eq('plan.heaviest.files', heavy.files, 25);
  ok('plan.m010.twoSlots', normal.m010.some((x) => x.slot === '09:35') && normal.m010.some((x) => x.slot === '15:30'), normal.m010);
  ok('plan.m010.lanePreserved', normal.m010.every((x) => x.platformKey && x.targetLane), normal.m010);

  const cap21 = E.allocateCap(Array.from({ length: 21 }, (_, i) => ({ fileNo: i + 1, questions: [] })), 0, 20);
  eq('cap.first20Exported', cap21.exported.length, 20);
  eq('cap.21stNotExported', cap21.notExported.length, 1);
  const capSecond = E.allocateCap([{ fileNo: 1 }], 20, 20);
  eq('cap.eventHardStop', capSecond.notExported[0].reason, 'NOT_EXPORTED_FILE_CAP');

  // A3/A10：中文卷面、manifest、解析、缺题/重复/幂等。
  const store = new E.EmergencyStore({ root: TMP });
  const ev = store.createEvent({ eventId: 'evt_test_001', userQuote: '测试授权', anchor: 'test-anchor' });
  const task = {
    examId: 'M023-20270101-TEST', moduleId: 'M023', operatingDate: '2027-01-01', slot: '15:30',
    answerMode: 'S-M023-v1', platformKey: 'doubao_emergency', targetLane: 'doubao-emergency-A',
  };
  const built = E.buildTransportFiles([task]);
  const created = store.createPackage({
    eventId: ev.eventId, packageId: 'pkg_m023_001', operatingDate: '2027-01-01',
    targetName: '中国平安', targetCode: '601318', plannedFiles: built.files,
  });
  ok('paper.chineseNoInternalIds', !/M023-2027|examId|attemptId/.test(fs.readFileSync(path.join(store.packageDir('pkg_m023_001'), created.pkg.files[0].renderedPath), 'utf8')));
  ok('manifest.internalMapping', created.manifest.files[0].questions[0].examId === task.examId && created.manifest.rubricVersion === 'rv-v17-1');
  const imp = store.ingestReply({ packageId: 'pkg_m023_001', fileNo: 1, raw: m023Answer(), transport: 'M_A_FILE' });
  ok('import.m023Parsed', imp.ok && imp.importRecord.normalized[task.examId].technicalSummary.includes('震荡偏强'), imp.issues);
  const impAgain = store.ingestReply({ packageId: 'pkg_m023_001', fileNo: 1, raw: m023Answer(), transport: 'M_A_FILE' });
  ok('import.idempotentSameHash', impAgain.noop === true);
  const bad = store.ingestReply({ packageId: 'pkg_m023_001', fileNo: 1, raw: '一、只有第一题\n内容', attemptId: 'att_repair_1' });
  ok('import.missingMarkedRepair', !bad.ok && bad.importRecord.state === 'ANSWER_NEEDS_REPAIR' && bad.issues.some((x) => x.code === 'MISSING_HEADING'));

  const shortAnswer = m023Answer()
    .replace('一、技术面整体表现', '## 技术综述')
    .replace('二、关键价位观察', '## 关键价位')
    .replace('三、判断证据与来源', '## 证据来源')
    .replace('四、数据截止日期', '## 数据截止日');
  const impShort = store.ingestReply({
    packageId: 'pkg_m023_001', fileNo: 1, raw: shortAnswer, attemptId: 'att_short_heading_alias',
    source: 'doubao_emergency', transport: 'M_B_DIR', takerPlatform: 'doubao_emergency', attestation: 'doubao_emergency_file',
  });
  ok('import.m023ShortHeadingAliases', impShort.ok &&
    impShort.importRecord.parserVersion === E.M023_PARSER_VERSION &&
    impShort.importRecord.normalized[task.examId].technicalSummary.includes('震荡偏强') &&
    Array.isArray(impShort.importRecord.normalized[task.examId].levels) &&
    Array.isArray(impShort.importRecord.normalized[task.examId].evidence),
  impShort.issues);

  // 多股同卷：4+3 分组中的单文件多标的必须逐股解析、逐 import 记录、逐候选映射。
  const multiTasks = [
    {
      examId: 'M023-601318-20270104-1530', moduleId: 'M023', operatingDate: '2027-01-04', slot: '15:30',
      answerMode: 'S-M023-v1', targetSlug: '601318', targetName: '中国平安', platformKey: 'doubao_emergency',
    },
    {
      examId: 'M023-600909-20270104-1530', moduleId: 'M023', operatingDate: '2027-01-04', slot: '15:30',
      answerMode: 'S-M023-v1', targetSlug: '600909', targetName: '华安证券', platformKey: 'doubao_emergency',
    },
  ];
  const multiBuilt = E.buildTransportFiles(multiTasks);
  eq('multi.planOneFileTwoQuestions', [multiBuilt.files.length, multiBuilt.files[0].questions.length], [1, 2]);
  const multiCreated = store.createPackage({
    eventId: ev.eventId, packageId: 'pkg_m023_multi', operatingDate: '2027-01-04',
    plannedFiles: multiBuilt.files,
  });
  const multiPaperText = fs.readFileSync(path.join(store.packageDir('pkg_m023_multi'), multiCreated.pkg.files[0].renderedPath), 'utf8');
  ok('multi.paperHasCompanySeparators', multiPaperText.includes('中国平安（601318）') && multiPaperText.includes('华安证券（600909）') && multiPaperText.includes('# 第1家') && multiPaperText.includes('# 第2家'));
  ok('multi.paperNoInternalExamId', !multiPaperText.includes('M023-601318-20270104'));
  const multiRaw = m023MultiAnswer();
  const multiImp = store.ingestReply({
    packageId: 'pkg_m023_multi', fileNo: 1, raw: multiRaw,
    source: 'doubao_emergency', transport: 'M_B_DIR', takerPlatform: 'doubao_emergency', attestation: 'doubao_emergency_file',
  });
  ok('multi.importTwoRecords', multiImp.ok && Array.isArray(multiImp.importRecords) && multiImp.importRecords.length === 2, multiImp.issues);
  eq('multi.importExamIds', multiImp.importRecords.map((x) => x.examIds[0]).sort(), multiTasks.map((x) => x.examId).sort());
  ok('multi.eachNormalized', multiImp.importRecords.every((r) => r.state === 'IMPORTED' &&
    r.normalized[r.examIds[0]].asOf === '2027-01-01' &&
    Array.isArray(r.normalized[r.examIds[0]].levels) &&
    Array.isArray(r.normalized[r.examIds[0]].evidence)), multiImp.issues);
  const multiCountBeforeReplay = store.getPackage('pkg_m023_multi').imports.length;
  const multiReplay = store.ingestReply({ packageId: 'pkg_m023_multi', fileNo: 1, raw: multiRaw, transport: 'M_B_DIR' });
  ok('multi.idempotentSameHash', multiReplay.noop === true && store.getPackage('pkg_m023_multi').imports.length === multiCountBeforeReplay);

  const missingBuilt = E.buildTransportFiles(multiTasks);
  store.createPackage({ eventId: ev.eventId, packageId: 'pkg_m023_multi_missing', operatingDate: '2027-01-04', plannedFiles: missingBuilt.files });
  const missingRaw = m023CompanyBlock(1, '601318', '中国平安');
  const missingImp = store.ingestReply({ packageId: 'pkg_m023_multi_missing', fileNo: 1, raw: missingRaw, transport: 'M_B_DIR' });
  const missingByExam = Object.fromEntries(missingImp.importRecords.map((r) => [r.examIds[0], r]));
  eq('multi.missingStatesByExam', {
    p601318: missingByExam['M023-601318-20270104-1530'].state,
    p600909: missingByExam['M023-600909-20270104-1530'].state,
  }, { p601318: 'IMPORTED', p600909: 'ANSWER_NEEDS_REPAIR' });
  ok('multi.missingIssueCode', missingByExam['M023-600909-20270104-1530'].issues.some((x) => x.code === 'MISSING_COMPANY_SECTION'));
  const unknownParsed = E.parseM023MultiReply(`# 第1家：未知公司（999999）\n\n${m023Answer('999999')}`, multiCreated.manifest.files[0]);
  ok('multi.unknownCodeRejected', unknownParsed.issues.some((x) => x.code === 'UNKNOWN_COMPANY_CODE'));

  // M-B 目录轮询真实 sidecar。
  const inboxFile = path.join(store.packageDir('pkg_m023_001'), 'inbox', '001-auto.md');
  fs.writeFileSync(inboxFile, m023Answer(), 'utf8');
  const scan = Inbox.scanOnce({ store });
  ok('inbox.scanIdempotent', scan.processed.length === 1 && scan.processed[0].noop === true, scan);
  ok('inbox.sidecarWritten', fs.existsSync(inboxFile + '.import.json'));

  // B 生产常驻桥最小行为：启动即补扫 inbox，自动写入运输身份、状态文件和内存计数；停止后不留定时器。
  const residentExamId = 'M023-600909-20270101-WATCH';
  const residentTask = {
    examId: residentExamId, moduleId: 'M023', operatingDate: '2027-01-01', slot: '15:30',
    answerMode: 'S-M023-v1', targetSlug: '600909', targetName: '华安证券',
    platformKey: 'doubao_emergency', targetLane: 'doubao-emergency-A',
  };
  const residentBuilt = E.buildTransportFiles([residentTask]);
  store.createPackage({
    eventId: ev.eventId, packageId: 'pkg_watch_resident', operatingDate: '2027-01-01',
    targetName: '华安证券', targetCode: '600909', plannedFiles: residentBuilt.files,
  });
  const residentInbox = path.join(store.packageDir('pkg_watch_resident'), 'inbox');
  fs.mkdirSync(residentInbox, { recursive: true });
  const residentAnswerFile = path.join(residentInbox, '001-resident-auto.md');
  fs.writeFileSync(residentAnswerFile, m023Answer('600909'), 'utf8');
  const residentStatusFile = path.join(TMP, 'exam', 'manual-transport', 'resident-watcher-status.json');
  const residentMonitor = Inbox.createInboxMonitor({
    store, intervalMs: 50, statusFile: residentStatusFile,
  });
  residentMonitor.start();
  try {
    await waitFor(() => store.getPackage('pkg_watch_resident').imports.some((x) =>
      Array.isArray(x.examIds) && x.examIds.includes(residentExamId) &&
      x.state === 'IMPORTED' && x.transport === 'M_B_DIR' && x.source === 'doubao_emergency'));
    const residentStatus = residentMonitor.status();
    ok('resident.startupCatchup', residentStatus.active === true && residentStatus.totals.freshFiles >= 1, residentStatus);
    ok('resident.statusFileWritten', fs.existsSync(residentStatusFile));
    const residentRecord = store.getPackage('pkg_watch_resident').imports.find((x) => x.examIds.includes(residentExamId));
    eq('resident.identity', [residentRecord.source, residentRecord.transport, residentRecord.attestation], [
      'doubao_emergency', 'M_B_DIR', 'doubao_emergency_file',
    ]);
    const beforeNoopTotals = { ...residentMonitor.status().totals };
    await new Promise((r) => setTimeout(r, 120));
    const afterNoopTotals = residentMonitor.status().totals;
    eq('resident.noRepeatedFreshCount', afterNoopTotals.freshFiles, beforeNoopTotals.freshFiles);
  } finally {
    residentMonitor.stop();
  }
  eq('resident.stopped', residentMonitor.status().active, false);

  // WB review watcher：逐 grant 自动授权、幂等、旧 grant 不自动提交、硬门禁失败不扣次数。
  const residentImport = store.getPackage('pkg_watch_resident').imports
    .find((x) => Array.isArray(x.examIds) && x.examIds.includes(residentExamId));
  const reviewAutoGrant = store.createGrant({
    grantId: 'grant_wb_review_watcher_auto', userQuote: '授权 watcher 自动提交 WB 阅卷', anchor: 'test',
    reviewerPool: ['WorkBuddy'], eventIds: [ev.eventId], packageIds: ['pkg_watch_resident'],
    examIds: [residentExamId], dailyLimit: 2, autoSubmit: true,
  });
  const residentReviewDir = path.join(store.packageDir('pkg_watch_resident'), 'reviews');
  fs.mkdirSync(residentReviewDir, { recursive: true });
  fs.writeFileSync(path.join(residentReviewDir, 'wb-review-600909.template.json'), JSON.stringify({
    grantId: 'grant_template_placeholder', reviewer: 'WorkBuddy', decision: 'pass',
  }, null, 2));
  const residentReviewFile = path.join(residentReviewDir, 'wb-review-600909.json');
  fs.writeFileSync(residentReviewFile, JSON.stringify({
    schemaVersion: 'r161-emergency-review-reply-v1',
    packageId: 'pkg_watch_resident',
    importId: residentImport.importId,
    examId: residentExamId,
    grantId: reviewAutoGrant.grantId,
    reviewer: 'WorkBuddy',
    decision: 'pass',
    comment: 'watcher 自动提交临时目录测试',
    reviewedAt: '2027-01-01T18:10:00+08:00',
  }, null, 2));
  const reviewStates = {};
  const reviewScan1 = await ReviewWatcher.scanReviewFiles({
    store, root: TMP, packageIds: ['pkg_watch_resident'], stableMs: 0, force: true, fileStates: reviewStates,
  });
  const submittedOutcome = reviewScan1.results.find((r) => r.file === 'wb-review-600909.json');
  eq('reviewWatcher.ignoresTemplateFiles', reviewScan1.counts.files, 1);
  eq('reviewWatcher.stateIdentityPersisted', reviewStates['pkg_watch_resident/wb-review-600909.json'].packageId, 'pkg_watch_resident');
  eq('reviewWatcher.submitCount', reviewScan1.counts.submitted, 1);
  eq('reviewWatcher.submitStatus', submittedOutcome && submittedOutcome.status, 'submitted');
  ok('reviewWatcher.candidateFile', submittedOutcome && fs.existsSync(submittedOutcome.candidateFile), submittedOutcome);
  eq('reviewWatcher.grantUsed', store.getGrant(reviewAutoGrant.grantId).used.length, 1);
  eq('reviewWatcher.candidateCount', store.listCandidates('M023', residentExamId).length, 1);
  const reviewScan2 = await ReviewWatcher.scanReviewFiles({
    store, root: TMP, packageIds: ['pkg_watch_resident'], stableMs: 0, force: true, fileStates: reviewStates,
  });
  eq('reviewWatcher.idempotentCount', reviewScan2.counts.idempotent, 1);
  eq('reviewWatcher.grantStillUsedOnce', store.getGrant(reviewAutoGrant.grantId).used.length, 1);
  eq('reviewWatcher.candidateStillOne', store.listCandidates('M023', residentExamId).length, 1);

  const missingPkgId = 'pkg_m023_multi_missing';
  const missingExamId = 'M023-601318-20270104-1530';
  const missingPkg = store.getPackage(missingPkgId);
  const missingImport = missingPkg.imports.find((x) => Array.isArray(x.examIds) && x.examIds.includes(missingExamId));
  const manualOnlyGrant = store.createGrant({
    grantId: 'grant_wb_review_manual_only', userQuote: '未开启 autoSubmit 的旧 grant', anchor: 'test',
    reviewerPool: ['WorkBuddy'], eventIds: [ev.eventId], packageIds: [missingPkgId],
    examIds: [missingExamId], dailyLimit: 1, autoSubmit: false,
  });
  const missingReviewDir = path.join(store.packageDir(missingPkgId), 'reviews');
  fs.mkdirSync(missingReviewDir, { recursive: true });
  const manualReviewFile = path.join(missingReviewDir, 'wb-review-601318-manual.json');
  fs.writeFileSync(manualReviewFile, JSON.stringify({
    packageId: missingPkgId, importId: missingImport.importId, examId: missingExamId,
    grantId: manualOnlyGrant.grantId, reviewer: 'WorkBuddy', decision: 'pass',
    comment: '旧 grant 不得被 watcher 自动核销', reviewedAt: '2027-01-01T18:11:00+08:00',
  }, null, 2));
  const missingStates = {};
  const manualScan = await ReviewWatcher.scanReviewFiles({
    store, root: TMP, packageIds: [missingPkgId], stableMs: 0, force: true, fileStates: missingStates,
  });
  const manualOutcome = manualScan.results.find((r) => r.file === 'wb-review-601318-manual.json');
  eq('reviewWatcher.manualGrantSkipped', manualOutcome && manualOutcome.status, 'skipped');
  eq('reviewWatcher.manualGrantCode', manualOutcome && manualOutcome.code, 'AUTO_SUBMIT_NOT_ENABLED');
  eq('reviewWatcher.manualGrantUnused', store.getGrant(manualOnlyGrant.grantId).used.length, 0);
  ok('reviewWatcher.manualReviewNotServerWritten', !fs.existsSync(path.join(missingReviewDir, `rev_${missingImport.importId}_workbuddy.json`)));

  const wrongScopeGrant = store.createGrant({
    grantId: 'grant_wb_review_wrong_scope_auto', userQuote: '错误 exam scope 的自动 grant', anchor: 'test',
    reviewerPool: ['WorkBuddy'], eventIds: [ev.eventId], packageIds: [missingPkgId],
    examIds: ['M023-600909-20270104-1530'], dailyLimit: 1, autoSubmit: true,
  });
  const wrongScopeFile = path.join(missingReviewDir, 'wb-review-601318-scope.json');
  fs.writeFileSync(wrongScopeFile, JSON.stringify({
    packageId: missingPkgId, importId: missingImport.importId, examId: missingExamId,
    grantId: wrongScopeGrant.grantId, reviewer: 'WorkBuddy', decision: 'pass',
    comment: 'scope 不符必须阻断且不扣 grant', reviewedAt: '2027-01-01T18:12:00+08:00',
  }, null, 2));
  const scopeScan = await ReviewWatcher.scanReviewFiles({
    store, root: TMP, packageIds: [missingPkgId], stableMs: 0, force: true, fileStates: missingStates,
  });
  const scopeOutcome = scopeScan.results.find((r) => r.file === 'wb-review-601318-scope.json');
  eq('reviewWatcher.scopeBlocked', scopeOutcome && scopeOutcome.status, 'blocked');
  eq('reviewWatcher.scopeCode', scopeOutcome && scopeOutcome.code, 'EMERGENCY_GRANT_SCOPE_MISMATCH');
  eq('reviewWatcher.scopeGrantUnused', store.getGrant(wrongScopeGrant.grantId).used.length, 0);

  const quotaGrant = store.createGrant({
    grantId: 'grant_wb_review_quota_one', userQuote: '限次 grant 超额测试', anchor: 'test',
    reviewerPool: ['WorkBuddy'], eventIds: [ev.eventId], packageIds: [missingPkgId],
    examIds: [missingExamId], dailyLimit: 1, autoSubmit: true,
  });
  store.recordGrantUse(quotaGrant.grantId, {
    at: new Date().toISOString(), packageId: missingPkgId, importId: 'imp_existing_use', examId: missingExamId,
  });
  const quotaPolicy = E.evaluateReview({
    review: { reviewer: 'WorkBuddy', decision: 'pass', reviewMode: 'emergency_single' },
    takerIdentity: 'manual_external', grant: store.getGrant(quotaGrant.grantId),
    eventId: ev.eventId, packageId: missingPkgId, examId: missingExamId,
  });
  eq('reviewWatcher.dailyQuotaEnforced', quotaPolicy.code, 'EMERGENCY_GRANT_QUOTA_EXCEEDED');

  // A4/A5/A6：自阅、grant、双阅。
  const selfPolicy = E.evaluateReview({
    review: { reviewer: '豆包2', decision: 'pass', reviewMode: 'emergency_single' },
    takerIdentity: 'doubao_emergency', grant: {}, examId: task.examId,
  });
  eq('review.doubaoSelfForbidden', selfPolicy.code, 'SELF_REVIEW_FORBIDDEN');
  const grant = store.createGrant({
    grantId: 'grant_wb_only', userQuote: '授权 WorkBuddy 应急单阅', anchor: '11-拍板.md#test',
    reviewerPool: ['WorkBuddy'], eventIds: [ev.eventId], transports: ['M_A_FILE', 'M_B_DIR', 'M_B_HTTP'],
  });
  const noGrant = E.evaluateReview({ review: { reviewer: 'WorkBuddy', decision: 'pass', reviewMode: 'emergency_single' }, takerIdentity: 'manual_external', examId: task.examId });
  eq('review.grantRequired', noGrant.code, 'EMERGENCY_GRANT_MISSING');
  const wbPass = E.evaluateReview({
    review: { reviewer: 'WorkBuddy', decision: 'pass', reviewMode: 'emergency_single' },
    takerIdentity: 'manual_external', grant, eventId: ev.eventId, examId: task.examId, transport: 'M_B_HTTP',
  });
  ok('review.grantedSinglePass', wbPass.ok && wbPass.reviewPass === true, wbPass);
  const oneVote = E.evaluateReview({ review: { reviewMode: 'normal_double_v17', votes: [{ reviewer: 'WorkBuddy', decision: 'pass' }] }, takerIdentity: 'qwen' });
  eq('review.doubleIncomplete', oneVote.code, 'DOUBLE_REVIEW_INCOMPLETE');
  const twoVotes = E.evaluateReview({
    review: { reviewMode: 'normal_double_v17', votes: [{ reviewer: 'WorkBuddy', decision: 'pass' }, { reviewer: 'Trae', decision: 'pass' }] },
    takerIdentity: 'qwen',
  });
  ok('review.doubleTwoDistinct', twoVotes.ok && twoVotes.reviewPass);

  // A7/A8：Bridge 应急通过后只进候选命名空间，不写正式 feed。
  const paper = { examId: task.examId, module: 'M023', paperSha256: created.pkg.files[0].paperSha256 };
  const validation = {
    ok: true, level: 'pass', collectDate: '2027-01-01', validUntil: '2099-01-02 00:00:00',
    ttl: { kind: 'market' }, normalized: imp.importRecord.normalized[task.examId],
    attestedPlatform: 'manual_external', platform: 'manual_external',
  };
  const fed = Bridge.ingestValidatedFeed({
    root: TMP, validation, paper, takerPlatform: 'manual_external', emergencyGrant: grant,
    review: { reviewer: 'WorkBuddy', decision: 'pass', reviewMode: 'emergency_single' },
    eventId: ev.eventId, packageId: 'pkg_m023_001', transport: 'M_B_HTTP',
  });
  ok('bridge.candidateWritten', fed.ok && fed.candidate && fs.existsSync(path.join(TMP, 'data', 'feed', 'exam-candidates', 'M023', path.basename(fed.file))), fed);
  ok('bridge.officialFeedUntouched', !fs.existsSync(path.join(TMP, 'data', 'feed', 'exam', 'M023')));
  const bridgeSelf = Bridge.ingestValidatedFeed({
    root: TMP, validation, paper, takerPlatform: 'doubao_emergency', grant,
    review: { reviewer: '豆包', decision: 'pass', reviewMode: 'emergency_single' },
  });
  eq('bridge.selfBlocked', bridgeSelf.code, 'SELF_REVIEW_FORBIDDEN');

  // A9：内部阅卷 CLI 子进程真实拦截/通过。
  const reqDir = path.join(TMP, 'exam', 'run', 'internal-review', 'pending');
  const replyDir = path.join(TMP, 'exam', 'run', 'internal-review', 'replies');
  fs.mkdirSync(reqDir, { recursive: true }); fs.mkdirSync(replyDir, { recursive: true });
  const requestId = 'ir_161_cli_test';
  fs.writeFileSync(path.join(reqDir, requestId + '.json'), JSON.stringify({
    requestId, examId: task.examId, moduleId: 'M023', attemptId: 'att_cli_1', platform: 'doubao_emergency',
  }, null, 2));
  const cli = path.join(ROOT, 'scripts', 'exam_internal_review.js');
  const selfRun = spawnSync(process.execPath, [cli, '--submit', requestId, '--reviewer', '豆包2', '--decision', 'pass', '--grant', grant.grantId], {
    env: { ...process.env, SA_EXAM_RUNNER_TEST_ROOT: TMP }, encoding: 'utf8',
  });
  ok('cli.selfExit4', selfRun.status === 4 && !fs.existsSync(path.join(replyDir, requestId + '.json')), { status: selfRun.status, stderr: selfRun.stderr });
  const wbGrant = store.createGrant({
    grantId: 'grant_wb_cli', userQuote: '授权WB CLI', anchor: 'test', reviewerPool: ['WorkBuddy'], eventIds: [ev.eventId],
  });
  const wbRun = spawnSync(process.execPath, [cli, '--submit', requestId, '--reviewer', 'WorkBuddy', '--decision', 'pass', '--grant', wbGrant.grantId, '--event', ev.eventId], {
    env: { ...process.env, SA_EXAM_RUNNER_TEST_ROOT: TMP }, encoding: 'utf8',
  });
  ok('cli.wbReplyWritten', wbRun.status === 0 && fs.existsSync(path.join(replyDir, requestId + '.json')), { status: wbRun.status, stdout: wbRun.stdout, stderr: wbRun.stderr });
  const reply = JSON.parse(fs.readFileSync(path.join(replyDir, requestId + '.json'), 'utf8'));
  ok('cli.replyServerDerived', reply.reviewPass === true && reply.reviewMode === 'emergency_single' && reply.grantId === wbGrant.grantId);

  // A12 提交器 CLI：真实 WB JSON 回执、候选写入和包内相对 review 指针。
  const submitGrant = store.createGrant({
    grantId: 'grant_wb_submit_cli', userQuote: '授权WB提交器测试', anchor: 'test',
    reviewerPool: ['WorkBuddy'], eventIds: [ev.eventId], packageIds: ['pkg_m023_001'], examIds: [task.examId],
  });
  const wbReplyFile = path.join(TMP, 'wb-submit-reply.json');
  fs.writeFileSync(wbReplyFile, JSON.stringify({
    packageId: 'pkg_m023_001',
    importId: imp.importRecord.importId,
    grantId: submitGrant.grantId,
    reviewer: 'WorkBuddy',
    decision: 'pass',
    comment: 'CLI 临时目录行为测试',
    reviewedAt: '2027-01-01T14:40:00+08:00',
  }, null, 2));
  const submitRun = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'exam_emergency_submit_review.js'),
    '--root', TMP,
    '--collect-date', '2027-01-01',
    '--reply-file', wbReplyFile,
  ], { encoding: 'utf8' });
  ok('submitCli.exit0', submitRun.status === 0, { status: submitRun.status, stdout: submitRun.stdout, stderr: submitRun.stderr });
  const submitOut = JSON.parse(submitRun.stdout);
  const expectedReviewRel = path.join('reviews', `${submitOut.review.reviewId}.json`);
  ok('submitCli.reviewFileResolves', fs.existsSync(path.join(store.packageDir('pkg_m023_001'), expectedReviewRel)));
  const pkgAfterSubmit = store.getPackage('pkg_m023_001');
  const importAfterSubmit = pkgAfterSubmit.imports.find((x) => x.importId === imp.importRecord.importId);
  eq('submitCli.packageReviewPointer', importAfterSubmit.emergencyReview.reviewFile, expectedReviewRel);
  ok('submitCli.candidateWritten', !!submitOut.review.candidate && fs.existsSync(submitOut.review.candidate.file), submitOut.review.candidate);
  eq('submitCli.grantUsedOnce', store.getGrant(submitGrant.grantId).used.length, 1);
  const replaySubmit = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'exam_emergency_submit_review.js'),
    '--root', TMP,
    '--collect-date', '2027-01-01',
    '--reply-file', wbReplyFile,
  ], { encoding: 'utf8' });
  const replayOut = JSON.parse(replaySubmit.stdout);
  ok('submitCli.idempotentReplay', replaySubmit.status === 0 && replayOut.idempotentReplay === true);
  eq('submitCli.grantStillUsedOnce', store.getGrant(submitGrant.grantId).used.length, 1);

  // 多股同卷：每个子 import 独立授权使用、独立 review、独立候选，不覆盖另一股。
  const multiGrant = store.createGrant({
    grantId: 'grant_wb_multi_cli', userQuote: '授权WB多股同卷提交器测试', anchor: 'test',
    reviewerPool: ['WorkBuddy'], eventIds: [ev.eventId], packageIds: ['pkg_m023_multi'], examIds: multiTasks.map((x) => x.examId),
    dailyLimit: 2,
  });
  const multiSubmitOutputs = [];
  for (const record of multiImp.importRecords) {
    const replyFile = path.join(TMP, `wb-multi-${record.targetCode}.json`);
    fs.writeFileSync(replyFile, JSON.stringify({
      packageId: 'pkg_m023_multi',
      importId: record.importId,
      grantId: multiGrant.grantId,
      reviewer: 'WorkBuddy',
      decision: 'pass',
      comment: `多股子卷 ${record.targetCode} CLI 测试通过`,
      reviewedAt: '2027-01-01T16:05:00+08:00',
    }, null, 2));
    const run = spawnSync(process.execPath, [
      path.join(ROOT, 'scripts', 'exam_emergency_submit_review.js'),
      '--root', TMP,
      '--collect-date', '2027-01-01',
      '--reply-file', replyFile,
    ], { encoding: 'utf8' });
    ok(`multi.submit.${record.targetCode}`, run.status === 0, { status: run.status, stdout: run.stdout, stderr: run.stderr });
    const out = JSON.parse(run.stdout);
    ok(`multi.candidate.${record.targetCode}`, !!out.review.candidate && fs.existsSync(out.review.candidate.file), out.review.candidate);
    eq(`multi.examId.${record.targetCode}`, out.review.examId, record.examIds[0]);
    multiSubmitOutputs.push(out);
  }
  eq('multi.grantUsedTwoExams', store.getGrant(multiGrant.grantId).used.map((x) => x.examId).sort(), multiTasks.map((x) => x.examId).sort());
  for (const task of multiTasks) {
    eq(`multi.candidateQuery.${task.targetSlug}`, store.listCandidates('M023', task.examId).length, 1);
  }
  const multiReplayFile = path.join(TMP, 'wb-multi-601318.json');
  const multiReplayRun = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'exam_emergency_submit_review.js'), '--root', TMP, '--reply-file', multiReplayFile,
  ], { encoding: 'utf8' });
  const multiReplayOut = JSON.parse(multiReplayRun.stdout);
  ok('multi.submitIdempotentReplay', multiReplayRun.status === 0 && multiReplayOut.idempotentReplay === true);
  eq('multi.grantStillUsedTwo', store.getGrant(multiGrant.grantId).used.length, 2);

  // A6：Ops 生产写口同样不能被别名自阅绕过，授权 WB 后才落 reviewPass。
  const paperStore = new V.PaperStore();
  function seedPaper(examId, attemptId, platform) {
    const at = new Date().toISOString();
    paperStore.write({
      examId, moduleId: 'M023', state: '校验中', activeAttemptId: attemptId, reviewPass: false, history: [],
      attempts: [{ attemptId, takerPlatform: platform, state: 'submitted', createdAt: at }], createdAt: at, updatedAt: at,
    });
  }
  seedPaper('M023-20270101-OPS', 'att_ops_self', 'doubao_emergency');
  const ops = new Ops({ root: TMP });
  const opsSelf = ops.runnerReview('M023-20270101-OPS', {
    attemptId: 'att_ops_self', idempotencyKey: 'idem_ops_self_1', grantId: wbGrant.grantId, eventId: ev.eventId,
    review: { reviewer: '豆包3', decision: 'pass', reviewMode: 'emergency_single' },
  });
  eq('ops.selfBlocked', opsSelf.code, 'SELF_REVIEW_FORBIDDEN');
  ok('ops.noReviewWritten', !(paperStore.read('M023-20270101-OPS').attempts[0].review));
  const opsWb = ops.runnerReview('M023-20270101-OPS', {
    attemptId: 'att_ops_self', idempotencyKey: 'idem_ops_wb_1', grantId: wbGrant.grantId, eventId: ev.eventId,
    review: { reviewer: 'WorkBuddy', decision: 'pass', reviewMode: 'emergency_single' },
  });
  ok('ops.wbPassWritten', opsWb.ok && opsWb.reviewPass === true && paperStore.read('M023-20270101-OPS').attempts[0].review.grantId === wbGrant.grantId, opsWb);

  // A12 接收侧 HTTP E2E（不是桌面技能自动作答 E2E；后者仍需用户真实样卷）。
  const httpInboxMonitor = Inbox.createInboxMonitor({ root: TMP, intervalMs: 60000, statusFile: false });
  const httpReviewMonitor = ReviewWatcher.createReviewMonitor({
    root: TMP, intervalMs: 60000, immediate: false, unref: false,
    statusFile: false, packageIds: ['pkg_http_001'], stableMs: 0,
  });
  const app = require('express')();
  app.use(require('express').json({ limit: '50mb' }));
  app.use('/api/exam/emergency', createEmergencyRouter({
    root: TMP, inboxMonitor: httpInboxMonitor, reviewMonitor: httpReviewMonitor,
  }));
  app.use('/api/exam', examRoutes);
  const { server, port } = await listen(app);
  try {
    const cap = await api(port, 'GET', '/api/exam/emergency/capacity');
    eq('http.capacity', cap.status, 200);
    const watcherBefore = await api(port, 'GET', '/api/exam/emergency/inbox-watcher');
    eq('http.inboxWatcherStatus', watcherBefore.status, 200);
    ok('http.inboxWatcherNotStartedInTest', watcherBefore.json.watcher.active === false, watcherBefore.json);
    const watcherScan = await api(port, 'POST', '/api/exam/emergency/inbox-watcher/scan');
    eq('http.inboxWatcherManualScan', watcherScan.status, 200);
    ok('http.inboxWatcherScanSuccess', watcherScan.json.ok === true && !!watcherScan.json.watcher.lastSuccessAt, watcherScan.json);
    const createdHttp = await api(port, 'POST', `/api/exam/emergency/events/${ev.eventId}/packages`, {
      packageId: 'pkg_http_001', operatingDate: '2027-01-01', tasks: [task], targetName: '中国平安', targetCode: '601318',
    });
    eq('http.createPackage', createdHttp.status, 201);
    const delivered = await api(port, 'POST', '/api/exam/emergency/bridge/deliver', {
      packageId: 'pkg_http_001', fileNo: 1, raw: m023Answer(), transport: 'M_B_HTTP',
    });
    eq('http.deliver', delivered.status, 201);
    ok('http.imported', delivered.json.importRecord.state === 'IMPORTED');
    eq('http.deliverIdentity', [
      delivered.json.importRecord.source,
      delivered.json.importRecord.transport,
      delivered.json.importRecord.takerPlatform,
      delivered.json.importRecord.attestation,
    ], ['doubao_emergency', 'M_B_HTTP', 'doubao_emergency', 'doubao_emergency_http']);
    const httpReplay = await api(port, 'POST', '/api/exam/emergency/bridge/deliver', {
      packageId: 'pkg_http_001', fileNo: 1, raw: m023Answer(), transport: 'M_B_HTTP',
    });
    eq('http.replayStatus', httpReplay.status, 200);
    ok('http.replayNoop', httpReplay.json.noop === true);
    eq('http.replaySameImport', httpReplay.json.importRecord.importId, delivered.json.importRecord.importId);

    const httpReviewGrant = store.createGrant({
      grantId: 'grant_http_review_auto', userQuote: 'HTTP watcher 自动提交测试', anchor: 'test',
      eventIds: [ev.eventId], packageIds: ['pkg_http_001'],
      examIds: [task.examId], reviewerPool: ['WorkBuddy'], dailyLimit: 2, autoSubmit: true,
    });
    const httpReviewDir = path.join(TMP, 'exam', 'manual-transport', 'pkg_http_001', 'reviews');
    fs.mkdirSync(httpReviewDir, { recursive: true });
    const httpReviewFile = path.join(httpReviewDir, 'wb-review-http.json');
    fs.writeFileSync(httpReviewFile, JSON.stringify({
      schemaVersion: 'r161-emergency-review-reply-v1',
      packageId: 'pkg_http_001',
      importId: delivered.json.importRecord.importId,
      examId: task.examId,
      grantId: httpReviewGrant.grantId,
      reviewer: 'WorkBuddy',
      decision: 'pass',
      comment: 'HTTP review watcher 真实落盘扫描测试',
      reviewedAt: new Date().toISOString(),
    }, null, 2));
    const reviewStatusBefore = await api(port, 'GET', '/api/exam/emergency/review-watcher');
    eq('http.reviewWatcherStatus', reviewStatusBefore.status, 200);
    ok('http.reviewWatcherAttached', reviewStatusBefore.json.watcher && reviewStatusBefore.json.watcher.autoSubmitGrantRequired === true);
    const reviewScan = await api(port, 'POST', '/api/exam/emergency/review-watcher/scan?force=1', {});
    eq('http.reviewScanStatus', reviewScan.status, 200);
    eq('http.reviewScanSubmitted', reviewScan.json.counts && reviewScan.json.counts.submitted, 1);
    const httpGrantAfter = store.getGrant(httpReviewGrant.grantId);
    eq('http.reviewGrantUsed', httpGrantAfter.used.length, 1);
    const reviewReplayScan = await api(port, 'POST', '/api/exam/emergency/review-watcher/scan?force=1', {});
    eq('http.reviewReplayScanStatus', reviewReplayScan.status, 200);
    eq('http.reviewReplayIdempotent', reviewReplayScan.json.counts && reviewReplayScan.json.counts.idempotent, 1);
    eq('http.reviewGrantStillOne', store.getGrant(httpReviewGrant.grantId).used.length, 1);

    const candidates = await api(port, 'GET', `/api/exam/emergency/candidates/M023?examId=${encodeURIComponent(task.examId)}`);
    eq('http.candidates', candidates.status, 200);
    ok('http.candidateListHasBridgeDoc', candidates.json.candidates.some((c) => c.examId === task.examId && c.status === 'candidate'));
    const forbidden = await api(port, 'POST', '/api/exam/emergency/grants', { reviewerPool: ['X'] });
    eq('http.grantRequiresQuote', forbidden.status, 400);

    seedPaper('M023-20270101-HTTP', 'att_http_self', 'doubao_emergency');
    const httpSelf = await api(port, 'POST', '/api/exam/papers/M023-20270101-HTTP/review', {
      attemptId: 'att_http_self', grantId: wbGrant.grantId, eventId: ev.eventId,
      review: { reviewer: '豆包仿名', decision: 'pass', reviewMode: 'emergency_single' },
    });
    eq('http.reviewSelf403', httpSelf.status, 403);
    eq('http.reviewSelfCode', httpSelf.json && httpSelf.json.code, 'SELF_REVIEW_FORBIDDEN');
    const httpWb = await api(port, 'POST', '/api/exam/papers/M023-20270101-HTTP/review', {
      attemptId: 'att_http_self', grantId: wbGrant.grantId, eventId: ev.eventId,
      review: { reviewer: 'WorkBuddy', decision: 'pass', reviewMode: 'emergency_single' },
    });
    eq('http.reviewWb200', httpWb.status, 200);
    ok('http.reviewPassDerived', httpWb.json.paper.reviewPass === true && httpWb.json.paper.attempts[0].review.serverDerived === true);
  } finally {
    await new Promise((r) => server.close(r));
  }

  return {
    ok: true,
    at: new Date().toISOString(),
    tempRoot: TMP,
    checkCount: checks.length,
    normal,
    heavy,
    checks,
    limitation: '仅证明工作台接收/门禁/导入/候选侧真实可用；桌面豆包技能自动作答、自动写盘或POST仍需A12/A17真实用户触发证据。',
  };
}

main().then((r) => {
  console.log(JSON.stringify(r, null, 2));
}).catch((e) => {
  console.error(JSON.stringify({ ok: false, code: e.code, message: e.message, stack: e.stack, extra: e.extra || null }, null, 2));
  process.exit(1);
});
