#!/usr/bin/env node
'use strict';
/**
 * 第 157 条：不经 graderMailbox 的受控内部阅卷通道 CLI。
 * 用途：
 *   node scripts/exam_internal_review.js --list
 *   node scripts/exam_internal_review.js --show <requestId|examId>
 *   node scripts/exam_internal_review.js --submit <requestId> --reviewer 豆包 --decision pass --comment "阅卷意见"
 * 说明：reviewer 必须是真实阅卷老师（豆包/WorkBuddy 等），禁止 operatorStub；CLI 只写本地 reply 文件，不调用模型、不代答。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = process.env.SA_EXAM_RUNNER_TEST_ROOT ? path.resolve(process.env.SA_EXAM_RUNNER_TEST_ROOT) : path.resolve(__dirname, '..');
const BASE = path.join(ROOT, 'exam', 'run', 'internal-review');
const PENDING = path.join(BASE, 'pending');
const REPLIES = path.join(BASE, 'replies');

function safeId(s) { return /^[A-Za-z0-9._-]{4,140}$/.test(String(s || '')) && !String(s).includes('..'); }
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } }
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw e;
  }
}
function argValue(args, name) {
  const i = args.indexOf(name);
  if (i < 0) return null;
  return i + 1 < args.length ? args[i + 1] : null;
}
function readPending() {
  if (!fs.existsSync(PENDING)) return [];
  return fs.readdirSync(PENDING).filter((f) => f.endsWith('.json')).sort().map((f) => readJson(path.join(PENDING, f))).filter(Boolean);
}
function findRequest(key) {
  const list = readPending();
  return list.find((r) => r.requestId === key) || list.find((r) => r.examId === key) || null;
}
function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h') || args.length === 0 || args.includes('--list')) {
    const rows = readPending().map((r) => {
      const rep = fs.existsSync(path.join(REPLIES, r.requestId + '.json')) ? '已提交阅卷' : '待阅卷';
      return { requestId: r.requestId, examId: r.examId, moduleId: r.moduleId, attemptId: r.attemptId, platform: r.platform, status: rep, createdAt: r.createdAt };
    });
    console.log(JSON.stringify({ ok: true, pendingDir: PENDING, repliesDir: REPLIES, count: rows.length, rows }, null, 2));
    return 0;
  }
  if (args.includes('--show')) {
    const key = argValue(args, '--show');
    const req = findRequest(key);
    if (!req) { console.error('REQUEST_NOT_FOUND: ' + key); return 2; }
    const repFile = path.join(REPLIES, req.requestId + '.json');
    const reply = fs.existsSync(repFile) ? readJson(repFile) : null;
    const out = { ok: true, request: req, reply };
    if (args.includes('--with-paper') && req.paperRenderedRelPath) {
      try { out.paperMarkdown = fs.readFileSync(path.join(ROOT, req.paperRenderedRelPath), 'utf8'); } catch (e) { out.paperReadError = e.message; }
    }
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }
  if (args.includes('--submit')) {
    const key = argValue(args, '--submit');
    const reviewer = String(argValue(args, '--reviewer') || '').trim();
    const decision = String(argValue(args, '--decision') || '').trim().toLowerCase();
    const comment = String(argValue(args, '--comment') || '').trim();
    const replace = args.includes('--replace');
    const req = findRequest(key);
    if (!req) { console.error('REQUEST_NOT_FOUND: ' + key); return 2; }
    if (!reviewer || /^(operatorStub|stub-operator)$/i.test(reviewer)) { console.error('REVIEWER_REQUIRED: 必须填写真实内部阅卷老师'); return 2; }
    if (decision !== 'pass' && decision !== 'reject') { console.error('DECISION_INVALID: 只能是 pass 或 reject'); return 2; }
    const replyFile = path.join(REPLIES, req.requestId + '.json');
    const old = fs.existsSync(replyFile) ? readJson(replyFile) : null;
    if (old && !replace) {
      if (old.decision === decision && old.reviewer === reviewer && String(old.comment || '') === comment) {
        console.log(JSON.stringify({ ok: true, idempotentReplay: true, requestId: req.requestId, reply: old }, null, 2));
        return 0;
      }
      console.error('REPLY_EXISTS: 已存在不同阅卷意见；如确需修改请加 --replace');
      return 3;
    }
    const reply = {
      schemaVersion: 'internal-review-reply-v1',
      requestId: req.requestId,
      examId: req.examId,
      moduleId: req.moduleId,
      attemptId: req.attemptId,
      reviewer,
      decision,
      comment,
      reviewedAt: new Date().toISOString(),
      source: 'internal_review_cli',
    };
    writeJsonAtomic(replyFile, reply);
    console.log(JSON.stringify({ ok: true, requestId: req.requestId, replyFile, reply }, null, 2));
    return 0;
  }
  console.error('UNKNOWN_ARGS: 支持 --list / --show / --submit');
  return 2;
}
if (require.main === module) process.exit(main());
module.exports = { PENDING, REPLIES, findRequest };
