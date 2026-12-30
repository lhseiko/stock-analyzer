/**
 * lib/examReviewGate.js — 第 138 条 S1.4：双阅展示门禁纯函数（零依赖，避免 feedIngest ↔ examDoubleReview 循环 require）
 * 口径：只有 reviewMode==='double'、reviewers 去重后 ≥2、doublePass===true、dispute!==true、result==='pass' 才可进入展示层。
 */
'use strict';

function deriveReviewPass(review) {
  return !!(review && review.reviewMode === 'double'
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