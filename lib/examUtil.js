/**
 * lib/examUtil.js — 第 135 条 试卷化 P0 公共工具（路径 / 文件锁 / 原子写 / 日期）
 * 性质：纯基础设施，不含任何判定口径；不调用模型、不写生产 DB。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
// 测试/沙箱可重定向（与 SA_TRADE_CALENDAR_DB 同一做法）；生产不设置即默认仓库内路径
const EXAM_DIR = process.env.SA_EXAM_DIR ? path.resolve(process.env.SA_EXAM_DIR) : path.join(ROOT, 'exam');
const FEED_DIR = process.env.SA_EXAM_FEED_DIR ? path.resolve(process.env.SA_EXAM_FEED_DIR) : path.join(ROOT, 'data', 'feed', 'exam');
const MISTAKES_DATA_DIR = process.env.SA_EXAM_DATA_DIR ? path.resolve(process.env.SA_EXAM_DATA_DIR) : path.join(ROOT, 'data', 'exam');
const PATHS = {
  examDir: EXAM_DIR,
  papers: path.join(EXAM_DIR, 'papers'),       // exam/papers/<module>/<examId>.md
  answers: path.join(EXAM_DIR, 'answers'),     // exam/answers/<module>/<examId>.json
  raw: path.join(EXAM_DIR, 'raw'),             // exam/raw/<examId>-r<round>.md
  reviews: path.join(EXAM_DIR, 'reviews'),     // exam/reviews/<module>/<examId>-<teacherSlug>.md
  audit: path.join(EXAM_DIR, 'audit'),         // exam/audit/<examId>-export.json
  ledger: path.join(EXAM_DIR, 'ledger'),
  modules: path.join(EXAM_DIR, 'modules.json'),
  stateLog: path.join(EXAM_DIR, 'state-log.jsonl'),
  tasks: path.join(EXAM_DIR, 'tasks.json'),    // 任务状态表（02 §2.6；文件名由施工方定，见 progress.md）
  mistakesJsonl: path.join(MISTAKES_DATA_DIR, 'mistakes.jsonl'), // append-only
  mistakesMd: path.join(EXAM_DIR, 'mistakes'), // exam/mistakes/<module>.md（只读派生）
  feedDir: FEED_DIR,                           // data/feed/exam/<module>/<examId>.json
  rules: process.env.SA_EXAM_RULES || path.join(ROOT, 'config', 'exam-rules.json'),
};

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }

/** 原子写：先写 <file>.tmp 再 rename（Windows 上 rename 覆盖已存在文件由 fs.renameSync 完成） */
function writeFileAtomic(file, content) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

function appendLineSync(file, obj) {
  ensureDir(path.dirname(file));
  const fd = fs.openSync(file, 'a');
  try { fs.writeSync(fd, JSON.stringify(obj) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l, i) => {
    try { return JSON.parse(l); } catch (e) { return { _parseError: true, line: i + 1 }; }
  });
}

/**
 * 文件锁（与 WAKE.lock 同协议思想）：O_EXCL 创建 exam/.lock，带 holder 与时间；超时自动视为陈旧锁。
 * 用法：withLock(fn, {timeoutMs}) → 返回 fn 的结果；finally 必删锁。
 */
function withLock(fn, opts = {}) {
  const timeoutMs = opts.timeoutMs || 15000;
  const staleMs = opts.staleMs || 60000;
  const lockFile = path.join(EXAM_DIR, '.lock');
  ensureDir(EXAM_DIR);
  const t0 = Date.now();
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lockFile, 'wx');
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > staleMs) { fs.unlinkSync(lockFile); continue; }
      } catch (_) { continue; }
      if (Date.now() - t0 > timeoutMs) throw new Error('exam lock busy: ' + lockFile);
      const until = Date.now() + 50;
      while (Date.now() < until) { /* 自旋等待（同步脚本用） */ }
    }
  }
  try {
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, t: new Date().toISOString() }));
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch (_) { /* ignore */ }
    try { fs.unlinkSync(lockFile); } catch (_) { /* ignore */ }
  }
}

let _rules = null;
function loadRules() {
  if (_rules) return _rules;
  _rules = JSON.parse(fs.readFileSync(PATHS.rules, 'utf8'));
  return _rules;
}
function resetRulesCache() { _rules = null; }

/** 北京时间 YYYY-MM-DD（按 UTC+8 固定偏移计算，不依赖本机时区） */
function bjDate(d = new Date()) {
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function bjDateTime(d = new Date()) {
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
}
/** 把「北京时间 YYYY-MM-DD HH:mm:ss」解析为 Date */
function parseBj(dateStr, time = '00:00:00') {
  return new Date(dateStr + 'T' + time + '+08:00');
}
function addDays(dateStr, delta) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** 路径安全：每一段只许 [A-Za-z0-9._-]，不许 `..`、不许 Windows 保留名 */
function isSafeSegment(s) {
  return typeof s === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(s) && !s.includes('..') && !WINDOWS_RESERVED.test(s);
}
/** 解析后必须仍在 exam/（或指定根）之下 */
function assertInside(rootDir, p) {
  const resolved = path.resolve(p);
  const root = path.resolve(rootDir);
  if (!(resolved + path.sep).startsWith(root + path.sep) && resolved !== root) {
    throw new Error('path escapes root: ' + p);
  }
  return resolved;
}

module.exports = {
  ROOT, PATHS, WINDOWS_RESERVED,
  sha256, ensureDir, writeFileAtomic, appendLineSync, readJsonl, withLock,
  loadRules, resetRulesCache, bjDate, bjDateTime, parseBj, addDays,
  isSafeSegment, assertInside,
};
