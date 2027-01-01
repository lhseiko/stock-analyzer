'use strict';

/**
 * 第161条：应急阅卷结果服务端提交核心。
 *
 * CLI 与常驻 review watcher 共用本模块：只做 grant/自阅/结构校验、候选写入、
 * review 审计落盘、package 状态与 grant 使用台账更新。本模块不生成阅卷结论，
 * decision/comment/reviewedAt 必须来自授权阅卷方已落盘的原文或显式参数。
 */

const fs = require('fs');
const path = require('path');
const E161 = require('./examEmergency');
const Spec = require('./examPaperSpecV17');
const Bridge = require('./examV17IngestBridge');
const Util = require('./examUtil');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function targetOfExam({ pkg, manifest, fileNo, examId }) {
  const mf = manifest.files.find((x) => Number(x.fileNo) === Number(fileNo));
  const q = mf && (mf.questions || []).find((x) => x.examId === examId);
  const code = (q && (q.targetSlug || String(examId || '').match(/(\d{6})/)?.[1])) ||
    pkg.targetCode || pkg.targetSlug || String(examId || '').split('-')[1] || null;
  const name = (q && q.targetName) || pkg.targetName || pkg.targetCode || code;
  return { code, name };
}

function answerCollectDate({ explicit, reply, pkg, manifest, answer }) {
  const fromAnswer = answer && typeof answer.asOf === 'string' ? answer.asOf.slice(0, 10) : null;
  return explicit
    || (reply && reply.collectDate)
    || (pkg && pkg.collectDate)
    || (manifest && manifest.collectDate)
    || fromAnswer
    || null;
}

function validateAnswer({ root, pkg, record, manifest, fileNo, examId, collectDate }) {
  const effectiveExamId = examId || record.examIds[0];
  const answer = record.normalized && record.normalized[effectiveExamId];
  if (!answer) {
    return { ok: false, code: 'NO_NORMALIZED_ANSWER', issues: record.issues };
  }
  const mf = manifest.files.find((x) => Number(x.fileNo) === Number(fileNo));
  const question = (mf.questions || []).find((x) => x.examId === effectiveExamId) || mf.questions[0];
  const paperFile = pkg.files.find((x) => Number(x.fileNo) === Number(fileNo));
  const contract = Spec.loadContracts().modules[mf.moduleId];
  const allowedDomains = Util.loadRules().sources.defaultAllowedDomains;
  const paper = {
    examId: effectiveExamId,
    module: mf.moduleId,
    questionHash: question && question.questionHash,
    paperSha256: paperFile && paperFile.paperSha256,
    allowedDomains,
    collectDate,
    windowKind: 'market',
    ttlKind: 'market',
  };
  const validation = Bridge.validateV17Answer({
    contract,
    paper,
    answer,
    transportMeta: {
      attestedPlatform: record.takerPlatform || 'manual_external',
      attestation: record.attestation || 'manual_transport',
      dispatchId: pkg.packageId,
      sessionId: record.importId,
      transport: record.transport,
      source: record.source,
    },
    collectDate,
  });
  return {
    ok: validation.ok === true && validation.level === 'pass',
    validation,
    paper,
    examId: effectiveExamId,
    moduleId: mf.moduleId,
    collectDate: validation.collectDate || collectDate || null,
  };
}

/**
 * 提交一份已由阅卷方形成的应急 review。
 *
 * @param {object} options
 * @param {string} [options.root] 数据根；测试可传临时目录。
 * @param {object} [options.reply] 阅卷方 JSON 回执。
 * @param {object} [options.args] CLI 风格覆盖参数。
 * @param {string} [options.comment] 已读取的评论正文。
 * @param {string} [options.collectDate] 显式采集日期 YYYY-MM-DD。
 * @returns {object} 成功结果；重复提交返回 idempotentReplay=true。
 */
function submitEmergencyReview(options = {}) {
  const root = options.root ? path.resolve(options.root) : path.resolve(__dirname, '..');
  const args = options.args || {};
  const reply = options.reply || {};
  const store = options.store || new E161.EmergencyStore({ root });

  const packageId = args.package || reply.packageId;
  const importId = args.import || reply.importId;
  const grantId = args.grant || reply.grantId;
  const reviewer = args.reviewer || reply.reviewer;
  const decision = String(args.decision || reply.decision || '').toLowerCase();
  const comment = options.comment !== undefined
    ? options.comment
    : (args.comment || reply.comment || '');
  const explicitCollectDate = options.collectDate
    || args['collect-date']
    || reply.collectDate
    || null;

  if (!packageId || !importId || !grantId || !reviewer || !['pass', 'reject'].includes(decision)) {
    const err = new Error('required package/import/grant/reviewer/decision pass|reject');
    err.code = 'USAGE';
    throw err;
  }

  const pkg = store.getPackage(packageId);
  const record = pkg.imports.find((x) => x.importId === importId);
  if (!record) {
    throw Object.assign(new Error('IMPORT_NOT_FOUND'), { code: 'IMPORT_NOT_FOUND' });
  }
  if (record.emergencyReview && !args.replace && !options.replace) {
    return {
      ok: true,
      idempotentReplay: true,
      packageId,
      importId,
      examId: record.emergencyReview.examId || (record.examIds && record.examIds[0]) || null,
      grantId: record.emergencyReview.grantId || grantId,
      review: record.emergencyReview,
    };
  }

  const grant = store.getGrant(grantId);
  if (!grant) {
    throw Object.assign(new Error('EMERGENCY_GRANT_MISSING'), { code: 'EMERGENCY_GRANT_MISSING' });
  }

  const manifest = readJson(path.join(store.packageDir(packageId), 'manifest.json'));
  const fileNo = record.fileNo;
  const examId = args.examId || options.examId || reply.examId || record.examIds[0];
  if (!Array.isArray(record.examIds) || !record.examIds.includes(examId)) {
    const err = new Error('EXAM_NOT_IN_IMPORT_RECORD');
    err.code = 'EXAM_SCOPE_MISMATCH';
    throw err;
  }

  const target = targetOfExam({ pkg, manifest, fileNo, examId });
  const review = {
    reviewer,
    decision,
    comment,
    reviewMode: 'emergency_single',
    grantId,
    reviewedAt: reply.reviewedAt || options.reviewedAt || new Date().toISOString(),
  };

  const policy = E161.evaluateReview({
    review,
    takerIdentity: record.takerPlatform || 'manual_external',
    grant,
    eventId: pkg.eventId,
    packageId,
    examId,
    source: record.source,
    transport: record.transport,
  });
  if (!policy.ok) {
    const err = new Error(policy.code);
    err.code = policy.code;
    throw err;
  }

  const answerForDate = record.normalized && record.normalized[examId];
  const collectDate = answerCollectDate({
    explicit: explicitCollectDate,
    reply,
    pkg,
    manifest,
    answer: answerForDate,
  });
  const checked = validateAnswer({
    root,
    pkg,
    record,
    manifest,
    fileNo,
    examId,
    collectDate,
  });
  if (decision === 'pass' && !checked.ok) {
    const err = new Error((checked.validation && checked.validation.code) || 'VALIDATION_FAILED');
    err.code = (checked.validation && checked.validation.code) || 'VALIDATION_FAILED';
    err.errors = checked.validation && checked.validation.errors;
    throw err;
  }

  let candidateResult = null;
  if (decision === 'pass') {
    candidateResult = Bridge.ingestValidatedFeed({
      root,
      validation: checked.validation,
      paper: checked.paper,
      takerPlatform: record.takerPlatform || 'manual_external',
      emergencyGrant: grant,
      review,
      eventId: pkg.eventId,
      packageId,
      attemptId: record.attemptId,
      transport: record.transport,
      source: record.source,
      targetSlug: target.code,
      targetName: target.name,
      collectDate: checked.collectDate || collectDate,
      sourceAudit: reply.sourceAudit || {
        status: 'warning_manual_review',
        note: '应急批来源需由授权阅卷方按卷人工核验；未自动加入域名白名单。若阅卷 JSON 给出 sourceAudit，则以阅卷方原文结论为准。',
      },
    });
    if (!candidateResult.ok) {
      const err = new Error(candidateResult.code || 'CANDIDATE_WRITE_FAILED');
      err.code = candidateResult.code || 'CANDIDATE_WRITE_FAILED';
      err.policy = candidateResult.policy;
      throw err;
    }
  }

  const reviewId = `rev_${importId}_${String(reviewer).toLowerCase().replace(/[^a-z0-9一-龥_-]+/g, '-')}`;
  const reviewDir = path.join(store.packageDir(packageId), 'reviews');
  const reviewFileName = `${reviewId}.json`;
  const reviewRel = path.join('reviews', reviewFileName);
  fs.mkdirSync(reviewDir, { recursive: true });
  const reviewDoc = {
    schemaVersion: 'r161-emergency-review-v1',
    reviewId,
    packageId,
    importId,
    examId,
    eventId: pkg.eventId,
    attemptId: record.attemptId,
    reviewer,
    decision,
    reviewPass: decision === 'pass',
    reviewMode: 'emergency_single',
    grantId,
    comment,
    sourceWarningDecision: 'keep_warning_human_judgment',
    collectDate: checked.collectDate || collectDate || null,
    validation: decision === 'pass' ? {
      ok: checked.validation.ok,
      level: checked.validation.level,
      collectDate: checked.validation.collectDate,
      validUntil: checked.validation.validUntil,
      transportMetaDigest: checked.validation.transportMetaDigest,
    } : null,
    candidate: candidateResult ? {
      feedId: candidateResult.feedId || (candidateResult.candidate && candidateResult.candidate.feedId),
      file: candidateResult.file,
      namespace: 'exam-candidates',
      noop: !!candidateResult.noop,
    } : null,
    reviewedAt: review.reviewedAt,
    submittedAt: new Date().toISOString(),
    submittedBy: options.submittedBy || 'service',
    serverDerived: true,
  };
  fs.writeFileSync(path.join(reviewDir, reviewFileName), JSON.stringify(reviewDoc, null, 2) + '\n', 'utf8');

  record.emergencyReview = {
    reviewId,
    reviewer,
    decision,
    reviewPass: reviewDoc.reviewPass,
    reviewMode: 'emergency_single',
    grantId,
    examId,
    reviewedAt: review.reviewedAt,
    reviewFile: reviewRel,
    candidateFeedId: reviewDoc.candidate && reviewDoc.candidate.feedId,
    candidateFile: reviewDoc.candidate && reviewDoc.candidate.file,
  };
  if (decision === 'reject') record.state = 'REVIEW_REJECTED';
  else record.state = 'CANDIDATE_WRITTEN';
  store.savePackage(pkg);
  store.recordGrantUse(grantId, {
    at: new Date().toISOString(),
    packageId,
    importId,
    examId,
    reviewer,
    decision,
    reviewId,
    candidateFeedId: reviewDoc.candidate && reviewDoc.candidate.feedId,
    submittedBy: options.submittedBy || 'service',
  });

  return {
    ok: true,
    packageId,
    importId,
    examId,
    grantId,
    review: reviewDoc,
    candidateResult,
  };
}

module.exports = {
  submitEmergencyReview,
  answerCollectDate,
  targetOfExam,
  validateAnswer,
};
