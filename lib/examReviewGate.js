/**
 * lib/examReviewGate.js — 第 138 条 S1.4：双阅展示门禁纯函数（零依赖，避免 feedIngest ↔ examDoubleReview 循环 require）
 * 口径：只有 reviewMode==='double'、reviewers 去重后 ≥2、doublePass===true、dispute!==true、result==='pass' 才可进入展示层。
 */
'use strict';

function deriveReviewPass(review) {
  if (!review || typeof review !== 'object') return false;
  // 第161条：应急单阅只认写口校验后留下的服务端盖章与 grantId；前端自报 reviewPass 不生效。
  if (review.reviewMode === 'emergency_single' || review.mode === 'emergency_single') {
    return review.decision === 'pass' && review.serverDerived === true &&
      review.reviewPass === true && !!review.grantId;
  }
  // 第161条：normal_double_v17 以两张不同 pass 票为准；争议/缺票不通过。
  if (review.reviewMode === 'normal_double_v17' || review.mode === 'normal_double_v17') {
    const votes = Array.isArray(review.votes) ? review.votes : [];
    const passReviewers = new Set(votes.filter((v) => v && v.decision === 'pass' && v.reviewer).map((v) => String(v.reviewer).trim().toLowerCase()));
    return review.dispute !== true && review.decision !== 'reject' && passReviewers.size >= 2;
  }
  // 第157条 v17 受控内部阅卷（graderMailbox=false）：阅卷结论 pass 且服务端已盖 reviewPass=true，允许进入展示层。
  if (review.mode === 'direct_internal_review' && review.decision === 'pass' && review.reviewPass === true) return true;
  return !!(review.reviewMode === 'double'
    && Array.isArray(review.reviewers) && new Set(review.reviewers).size >= 2
    && review.doublePass === true && review.dispute !== true && review.result === 'pass');
}

/** 展示门禁：服务端派生 reviewPass；若调用方显式传 reviewPass:false 则保持 false，不接受客户端直接置 true */
function doubleOk(review) {
  if (!review) return false;
  if (review.reviewPass === false) return false;
  return deriveReviewPass(review);
}

function stampFeed(feed) {
  if (feed && feed.review) feed.review = Object.assign({}, feed.review, { reviewPass: deriveReviewPass(feed.review) });
  return feed;
}

module.exports = { doubleOk, deriveReviewPass, stampFeed };