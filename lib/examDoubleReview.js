/**
 * lib/examDoubleReview.js — 第 138 条 P1：双阅唯一写口与读取器（S1.3）
 * 职责：appendSingleReview（单师行唯一写口）/ readSingleReview（优先 P1，分支 B 允许回退旧 P0.5 qwen-a 行）/
 *       mergeDoubleReview（固定合并表 + 只替换 feed.review + 幂等键 + fail/dispute 落台账）。
 * 边界：不调模型、不改判分表、不改 config/exam-rules.json；仅 M099 开放；feed 路径统一走 FI.examFeedPath。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const U = require('./examUtil');
const FI = require('./feedIngest');
const RP = require('./examRulePack');

const TEACHER_PLATFORM = Object.freeze({ 'qwen-a': 'qwen', workbuddy: 'workbuddy', doubao: 'doubao' });
const CONCLUSIONS = Object.freeze(['pass', 'fail', 'dispute']);
const LEGACY_MAP = Object.freeze({ '通过': 'pass', '不通过': 'fail', '争议': 'dispute' });

function drErr(code, message) { const e = new Error(code + ': ' + message); e.code = code; return e; }
function bjNowStr(now) {
  if (now instanceof Date) return new Date(now.getTime() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  if (typeof now === 'string' && now) return now.slice(0, 19).replace('T', ' ');
  return U.bjDateTime();
}
function assertModule(module) {
  if (module === 'M099') return;
  if (!RP.isP2Module(module)) throw drErr('MODULE_NOT_ALLOWED', `双阅仅开放 M099 与 P2 规则包模块，实际：${module}`);
}
function assertTaker(takerPlatform) {
  if (!['deepseek', 'qwen'].includes(takerPlatform)) throw drErr('BAD_TAKER_PLATFORM', `takerPlatform 只允许 deepseek|qwen：${takerPlatform}`);
}
function assertRound(reviewRound, required) {
  if (reviewRound == null) {
    if (required) throw drErr('REVIEW_ROUND_REQUIRED', '必须显式传入 reviewRound（双阅合并轮次；P1=1）');
    throw drErr('REVIEW_ROUND_INVALID', 'reviewRound 须为正整数');
  }
  if (!Number.isInteger(reviewRound) || reviewRound <= 0) throw drErr('REVIEW_ROUND_INVALID', `reviewRound 须为正整数：${reviewRound}`);
}
function checkTeacher(takerPlatform, teacherSlug, teacherPlatform) {
  const expected = TEACHER_PLATFORM[teacherSlug];
  if (!expected) throw drErr('TEACHER_UNKNOWN', `未知阅卷老师 slug：${teacherSlug}`);
  if (teacherPlatform && teacherPlatform !== expected) throw drErr('TEACHER_PLATFORM_MISMATCH', `${teacherSlug} 的 teacherPlatform 应为 ${expected}，实际 ${teacherPlatform}`);
  if (takerPlatform === expected) throw drErr('TEACHER_PLATFORM_CONFLICT', `考生与阅卷老师同平台，违回避嫌：taker=${takerPlatform} teacher=${teacherSlug}(${expected})`);
  return expected;
}
function reviewsFile() { return path.join(U.PATHS.ledger, 'reviews.jsonl'); }
function readReviewRows() { return U.readJsonl(reviewsFile()).filter((r) => r && !r._parseError); }

/** 单师行唯一写口：reviewRound = 双阅合并轮次（P1=1）；同键同内容 skipped，同键不同结论 IDEM_CONFLICT */
function appendSingleReview(input) {
  const a = input || {};
  const rawModule = a.module || 'M099';
  assertModule(rawModule);
  const module = RP.resolveFeedModule(rawModule);
  const examId = String(a.examId || '');
  if (!/^[A-Za-z0-9._-]{8,120}$/.test(examId) || examId.includes('..')) throw drErr('BAD_EXAM_ID', `examId 非法：${a.examId}`);
  const takerPlatform = a.takerPlatform || 'deepseek';
  assertTaker(takerPlatform);
  const teacherSlug = String(a.teacherSlug || '');
  const expectedTeacher = TEACHER_PLATFORM[teacherSlug];
  if (!expectedTeacher) throw drErr('TEACHER_UNKNOWN', `未知阅卷老师 slug：${teacherSlug}`);
  if (a.teacherPlatform && a.teacherPlatform !== expectedTeacher) throw drErr('TEACHER_PLATFORM_MISMATCH', `${teacherSlug} 的 teacherPlatform 应为 ${expectedTeacher}，实际 ${a.teacherPlatform}`);
  if (takerPlatform === expectedTeacher) throw drErr('TEACHER_PLATFORM_CONFLICT', `考生与阅卷老师同平台：taker=${takerPlatform} teacher=${teacherSlug}`);
  if (!CONCLUSIONS.includes(a.conclusion)) throw drErr('BAD_CONCLUSION', `conclusion 只允许 pass|fail|dispute：${a.conclusion}`);
  assertRound(a.reviewRound, true);
  const singleKey = `${module}|${examId}|${takerPlatform}|${teacherSlug}|${a.reviewRound}|single`;
  return U.withLock(() => {
    const rows = readReviewRows();
    const hit = rows.find((r) => r.idemKey === singleKey);
    if (hit) {
      if (hit.conclusion !== a.conclusion) throw drErr('IDEM_CONFLICT', `单师幂等键已存在但结论不同：${singleKey} ${hit.conclusion} vs ${a.conclusion}`);
      return { skipped: true, idemKey: singleKey, row: hit };
    }
    const ts = a.ts || U.bjDateTime();
    const row = {
      ts, examId, module, teacherSlug, teacherPlatform: expectedTeacher, takerPlatform,
      reviewMode: 'single', reviewRound: a.reviewRound, stage: a.stage || 'P1', conclusion: a.conclusion,
      idemKey: singleKey, batch: a.batch || null, reviewDate: a.reviewDate || String(ts).slice(0, 10),
      session: a.session || null, raw: a.raw || null, review: a.review || null, sourceCheck: a.sourceCheck || null,
    };
    U.appendLineSync(reviewsFile(), row);
    return { skipped: false, idemKey: singleKey, row };
  });
}

/** 单师读取：优先 P1 最新行；仅 allowLegacyP05===true 时回退旧 24 条 qwen-a 中文结论行 */
function readSingleReview(input) {
  const a = input || {};
  const module = RP.resolveFeedModule(a.module || 'M099');
  const examId = String(a.examId || '');
  const takerPlatform = a.takerPlatform || 'deepseek';
  const teacherSlug = String(a.teacherSlug || '');
  const allowLegacyP05 = a.allowLegacyP05 === true;
  const rows = readReviewRows();
  const p1 = rows.filter((r) => r.module === module && r.examId === examId && r.teacherSlug === teacherSlug
    && r.reviewMode === 'single' && r.stage === 'P1' && (r.takerPlatform || 'deepseek') === takerPlatform);
  if (p1.length) {
    const conclusions = new Set(p1.map((r) => r.conclusion));
    if (conclusions.size > 1) throw drErr('SINGLE_REVIEW_CONFLICT', `${examId} ${teacherSlug} 存在互斥结论：${[...conclusions].join(',')}`);
    const c = p1[p1.length - 1].conclusion;
    if (!CONCLUSIONS.includes(c)) throw drErr('SINGLE_CONCLUSION_INVALID', `单师结论非法：${c}`);
    const row = p1.slice().sort((x, y) => String(x.ts || '').localeCompare(String(y.ts || ''))).pop();
    if (!CONCLUSIONS.includes(row.conclusion)) throw drErr('SINGLE_CONCLUSION_INVALID', `单师结论非法：${row.conclusion}`);
    const expected = checkTeacher(takerPlatform, teacherSlug, row.teacherPlatform);
    return Object.assign({}, row, { teacherPlatform: expected, takerPlatform, stage: 'P1', conclusion: row.conclusion });
  }
  if (allowLegacyP05) {
    if (!(takerPlatform === 'deepseek' && teacherSlug === 'qwen-a')) throw drErr('SINGLE_REVIEW_NOT_FOUND', `未找到单师记录：${examId} ${takerPlatform}/${teacherSlug}`);
    const old = rows.filter((r) => r.module === module && r.examId === examId && r.teacherSlug === 'qwen-a'
      && r.reviewMode === 'single' && !r.stage && (r.takerPlatform || 'deepseek') === 'deepseek');
    if (!old.length) throw drErr('SINGLE_REVIEW_NOT_FOUND', `未找到单师记录（含旧 P0.5 回退）：${examId} ${teacherSlug}`);
    if (old.some((r) => r.teacherPlatform !== 'qwen')) throw drErr('TEACHER_PLATFORM_MISMATCH', `旧 qwen-a 行 teacherPlatform 应为 qwen：${examId}`);
    const mapped = old.map((r) => ({ row: r, c: LEGACY_MAP[String(r.conclusion)] }));
    if (mapped.some((x) => !x.c)) throw drErr('CONCLUSION_UNMAPPED', `旧行结论无法映射：${old.map((x) => x.conclusion).join(',')}`);
    const cs = new Set(mapped.map((x) => x.c));
    if (cs.size > 1) throw drErr('SINGLE_REVIEW_CONFLICT', `${examId} qwen-a 旧行存在互斥结论：${[...cs].join(',')}`);
    const latest = mapped.slice().sort((x, y) => String(x.row.ts || '').localeCompare(String(y.row.ts || ''))).pop();
    checkTeacher(takerPlatform, teacherSlug, latest.row.teacherPlatform);
    return Object.assign({}, latest.row, { teacherPlatform: 'qwen', takerPlatform: 'deepseek', conclusion: latest.c, legacyP05: true });
  }
  throw drErr('SINGLE_REVIEW_NOT_FOUND', `未找到单师记录：${examId} ${takerPlatform}/${teacherSlug}`);
}

function computeMerge(c1, c2) {
  if (!CONCLUSIONS.includes(c1) || !CONCLUSIONS.includes(c2)) throw drErr('SINGLE_CONCLUSION_INVALID', `单师结论非法：${c1},${c2}`);
  if (c1 === 'dispute' || c2 === 'dispute') return { result: 'dispute', doublePass: false, dispute: true };
  if (c1 === 'pass' && c2 === 'pass') return { result: 'pass', doublePass: true, dispute: false };
  if (c1 === 'fail' && c2 === 'fail') return { result: 'fail', doublePass: false, dispute: false };
  return { result: 'dispute', doublePass: false, dispute: true };
}
function deepEqual(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

/** 双阅合并：合并表写死；只替换 feed.review；fail→appendMistake；dispute→disputes.jsonl；幂等键 mergeKey */
function mergeDoubleReview(input) {
  const a = input || {};
  const rawModule = a.module || 'M099';
  assertModule(rawModule);
  const module = RP.resolveFeedModule(rawModule);
  const examId = String(a.examId || '');
  if (!/^[A-Za-z0-9._-]{8,120}$/.test(examId) || examId.includes('..')) throw drErr('BAD_EXAM_ID', `examId 非法：${a.examId}`);
  const takerPlatform = a.takerPlatform || 'deepseek';
  assertTaker(takerPlatform);
  const branch = a.branch;
  if (branch == null) throw drErr('BRANCH_REQUIRED', '必须显式传 branch（A|B）');
  if (!['A', 'B'].includes(branch)) throw drErr('BAD_BRANCH', `branch 只允许 A|B：${branch}`);
  const reviewRound = a.reviewRound;
  assertRound(reviewRound, true);
  if (!Array.isArray(a.teacherSlugs) || a.teacherSlugs.length !== 2 || a.teacherSlugs[0] === a.teacherSlugs[1]) {
    throw drErr('DOUBLE_REQUIRES_TWO', '双阅必须恰有两位不同老师');
  }
  const teacherSlugs = a.teacherSlugs.slice();
  if (branch === 'A') {
    if (teacherSlugs.includes('qwen-a')) throw drErr('LEGACY_REVIEWER_FORBIDDEN', '分支 A（双考生）不得再由 qwen-a 阅卷；请用 workbuddy + doubao');
  } else {
    if (takerPlatform !== 'deepseek') throw drErr('BRANCH_MISMATCH', '分支 B（仅 DeepSeek 单考生）要求 takerPlatform=deepseek');
    if (!teacherSlugs.includes('qwen-a') || teacherSlugs.filter((s) => s === 'qwen-a').length !== 1) {
      throw drErr('DOUBLE_REQUIRES_TWO', '分支 B 两位老师须为 qwen-a + 一位非 qwen-a');
    }
  }
  const singles = [];
  for (const slug of teacherSlugs) {
    if (!TEACHER_PLATFORM[slug]) throw drErr('TEACHER_UNKNOWN', `未知阅卷老师 slug：${slug}`);
  }
  for (const slug of teacherSlugs) {
    const allowLegacyP05 = branch === 'B' && takerPlatform === 'deepseek' && slug === 'qwen-a';
    const s = readSingleReview({ module, examId, takerPlatform, teacherSlug: slug, allowLegacyP05 });
    checkTeacher(takerPlatform, slug, s.teacherPlatform);
    singles.push({ slug, conclusion: s.conclusion, teacherPlatform: s.teacherPlatform });
  }
  const computed = computeMerge(singles[0].conclusion, singles[1].conclusion);
  if (a.result != null && a.result !== computed.result) throw drErr('RESULT_MISMATCH', `入参 result=${a.result} 与两位单师记录推算=${computed.result} 不符`);
  const mergeKey = `${module}|${examId}|${takerPlatform}|${reviewRound}|double`;
  const feedKey = takerPlatform === 'qwen' ? `${examId}-qwen` : examId;
  const file = FI.examFeedPath(module, feedKey);
  if (!fs.existsSync(file)) throw drErr('FEED_NOT_FOUND', `feed 不存在：${file}`);
  const before = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (before.examId !== examId) throw drErr('FEED_NOT_FOUND', `feed.examId(${before.examId}) 与 examId(${examId}) 不一致`);
  const nowStr = bjNowStr(a.now);
  const newReview = {
    reviewMode: 'double', reviewers: teacherSlugs.slice(), doublePass: computed.doublePass, dispute: computed.dispute,
    result: computed.result, reviewRound, stage: 'P1', mergedAt: nowStr, by: a.by || '豆包', mergeKey, singleReviewLabel: null,
  };
  if (before.review && before.review.mergeKey === mergeKey) {
    const same = before.review.reviewMode === 'double' && before.review.result === computed.result
      && before.review.doublePass === computed.doublePass && before.review.dispute === computed.dispute
      && before.review.reviewRound === reviewRound && Array.isArray(before.review.reviewers)
      && before.review.reviewers.length === 2 && new Set(before.review.reviewers).size === 2
      && teacherSlugs.every((s) => before.review.reviewers.includes(s));
    if (same) return { skipped: true, mergeKey, feedFile: file, result: computed.result, doublePass: computed.doublePass, dispute: computed.dispute, reviewers: before.review.reviewers };
    throw drErr('IDEM_CONFLICT', `mergeKey 已存在但内容不同：${mergeKey}`);
  }
  const after = Object.assign({}, before, { review: newReview });
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (k === 'review') continue;
    if (!deepEqual(before[k], after[k])) throw drErr('FEED_MUTATION_FORBIDDEN', `除 review 外顶层键不得改变：${k}`);
  }
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(after, null, 2) + '\n');
  fs.renameSync(tmp, file);
  // 追加 reviews.jsonl double_merge 行（同 mergeKey 不重复追加）
  const rows = readReviewRows();
  if (!rows.some((r) => r.type === 'double_merge' && r.idemKey === mergeKey)) {
    U.appendLineSync(reviewsFile(), {
      ts: U.bjDateTime(), type: 'double_merge', module, examId, takerPlatform, reviewRound,
      reviewers: teacherSlugs.slice(), result: computed.result, doublePass: computed.doublePass,
      dispute: computed.dispute, idemKey: mergeKey, stage: 'P1', at: nowStr, by: a.by || '豆包',
    });
  }
  // fail → 唯一写口 appendMistake；dispute → disputes.jsonl（追加）；随后再生只读派生 M099.md
  if (computed.result === 'fail') {
    const M = require('./examMistakes');
    M.appendMistake({
      examId, module, field: '*', type: '口径错',
      reason: `双阅一致不通过（${teacherSlugs.join(' + ')}）`, by: teacherSlugs.join(' + '),
      platform: takerPlatform, disposition: 'P1 双阅不通过：不进展示层，待同窗重答或复核',
    });
    M.writeModuleMarkdown(module);
  } else if (computed.result === 'dispute') {
    const conclusions = {};
    for (const s of singles) conclusions[s.slug] = s.conclusion;
    U.appendLineSync(path.join(U.PATHS.ledger, 'disputes.jsonl'), {
      ts: U.bjDateTime(), module, examId, takerPlatform, reviewRound, reviewers: teacherSlugs.slice(),
      conclusions, result: 'dispute', mergeKey, note: '双阅争议：不得计为通过、不进展示层；交用户或第三人复核',
    });
  }
  return { skipped: false, mergeKey, feedFile: file, result: computed.result, doublePass: computed.doublePass, dispute: computed.dispute, reviewers: teacherSlugs.slice(), review: newReview };
}

module.exports = {
  TEACHER_PLATFORM, CONCLUSIONS, LEGACY_MAP,
  appendSingleReview, readSingleReview, mergeDoubleReview,
};