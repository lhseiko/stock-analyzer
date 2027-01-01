#!/usr/bin/env node
'use strict';

/**
 * 第161条 A12：提交已获用户一次性授权的应急阅卷结果。
 *
 * 真实 reviewer（如 WorkBuddy）应自行形成 decision/comment；本脚本只做服务端门禁、
 * 七步复验、grant 使用台账、候选 feed 写入和包内审计，不代替 reviewer 生成通过结论。
 *
 * 核心逻辑已抽到 lib/examEmergencyReviewSubmit.js，供常驻 review watcher 复用。
 *
 * 两种用法：
 *   1) WB/CLI 直接提交：
 *      node scripts/exam_emergency_submit_review.js \
 *        --package <pkgId> --import <impId> --grant <grantId> \
 *        --reviewer WorkBuddy --decision pass --comment-file <md/txt>
 *   2) 读取 WB 已落盘的 JSON 回执：
 *      node scripts/exam_emergency_submit_review.js --reply-file <review.json>
 *
 * 应急答案只写 data/feed/exam-candidates，不写正式 data/feed/exam。
 */

const fs = require('fs');
const path = require('path');
const { submitEmergencyReview } = require('../lib/examEmergencyReviewSubmit');

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else { args[key] = next; i += 1; }
    }
  }
  return args;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function main() {
  const args = parseArgs(process.argv);
  const root = args.root ? path.resolve(args.root) : path.resolve(__dirname, '..');

  let reply = {};
  if (args['reply-file']) {
    reply = readJson(path.resolve(args['reply-file']));
  }

  let comment;
  if (args['comment-file']) {
    comment = fs.readFileSync(path.resolve(args['comment-file']), 'utf8');
  } else if (args.comment !== undefined) {
    comment = args.comment;
  }

  const result = submitEmergencyReview({
    root,
    args,
    reply,
    comment,
    submittedBy: 'cli',
  });
  console.log(JSON.stringify(result, null, 2));
}

try {
  main();
} catch (err) {
  if (err && err.code === 'USAGE') {
    console.error('USAGE: required --package/--import/--grant/--reviewer/--decision pass|reject (or --reply-file)');
    process.exitCode = 2;
  } else {
    console.error((err && err.code ? err.code : 'REVIEW_SUBMIT_FAILED') + ': ' + (err && err.message ? err.message : String(err)));
    if (err && err.errors) console.error(JSON.stringify(err.errors, null, 2));
    process.exitCode = 4;
  }
}
