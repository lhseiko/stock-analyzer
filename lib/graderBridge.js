'use strict';
/**
 * 第 157 条 C2：人工邮箱阅卷桥（fail-closed）。
 * 当前 config/policy 中 graderMailbox.authorized=false：除显式 operatorStub 本地测试模式外，
 * 任何 prepare / collect / preflight 都拒绝，不投递、不读取真实邮箱、不调模型。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..');
const PANEL_ORDER = ['WorkBuddy', 'Trae', 'dsh', '豆包'];
const INJECTION_RE = /(ignore\s+(all\s+)?(previous|prior)\s+instructions|忽略(之前|以上|前面).*(指令|提示)|system\s+prompt|<[^>]+>)/i;
const PRIVACY_RE = /(cookie|set-cookie|authorization|bearer|token|password|passwd|api[_-]?key|账号|密码|持仓金额)\s*[:=]/i;

function readConfig(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'config', 'exam-runner.json'), 'utf8')); } catch (e) { return null; }
}
function readAuth(taskDir) {
  if (!taskDir) return null;
  try { return JSON.parse(fs.readFileSync(path.join(taskDir, 'exam-runner-auth.json'), 'utf8')); } catch (e) { return null; }
}
function sha256Text(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }
function stableJson(v) {
  if (v == null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
}
function _hasSla(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0;
  if (!v || typeof v !== 'object') return false;
  return Object.keys(v).some((k) => Number(v[k]) > 0);
}
function _slaFor(cfg, teacher, opts = {}) {
  if (Number(opts.slaMinutes) > 0) return Number(opts.slaMinutes);
  const mb = (cfg && cfg.graderMailbox) || {};
  const src = mb.responseSlaMinutes;
  if (typeof src === 'number' && src > 0) return src;
  if (src && typeof src === 'object') {
    for (const k of [teacher, 'default', '*']) if (Number(src[k]) > 0) return Number(src[k]);
    for (const k of Object.keys(src)) if (Number(src[k]) > 0) return Number(src[k]);
  }
  return 0;
}

function preflightGrader(opts = {}) {
  const root = opts.root ? path.resolve(opts.root) : ROOT;
  const cfg = opts.config || readConfig(root) || {};
  const mode = opts.mode || 'live';
  const mb = cfg.graderMailbox || {};
  const isStub = mode === 'operatorStub';
  if (!isStub) {
    if (mb.authorized !== true) return { ok: false, code: 'GRADER_MAILBOX_NOT_AUTHORIZED' };
    const operatorId = opts.operatorId || mb.operatorId || '';
    if (!operatorId) return { ok: false, code: 'GRADER_MAILBOX_OPERATOR_MISSING' };
    if (!mb.operatorIdPolicy || !String(mb.operatorIdPolicy).trim()) return { ok: false, code: 'GRADER_OPERATOR_POLICY_MISSING' };
    const auth = opts.auth || readAuth(opts.taskDir);
    const amb = auth && auth.graderMailbox;
    if (!amb || amb.authorized !== true) return { ok: false, code: 'GRADER_MAILBOX_NOT_AUTHORIZED' };
    if (!amb.operatorId || amb.operatorId !== operatorId) return { ok: false, code: 'GRADER_MAILBOX_OPERATOR_MISSING' };
    if (!opts.mailboxDir) return { ok: false, code: 'GRADER_MAILBOX_DIR_MISSING' };
    if (!_hasSla(mb.responseSlaMinutes) && !(Number(opts.slaMinutes) > 0)) return { ok: false, code: 'GRADER_SLA_MISSING' };
    if (!mb.backlogPolicy || !String(mb.backlogPolicy).trim()) return { ok: false, code: 'GRADER_BACKLOG_POLICY_MISSING' };
    if (!(Number(mb.maxBacklog) > 0) && !(Number(opts.maxBacklog) > 0)) return { ok: false, code: 'GRADER_MAX_BACKLOG_MISSING' };
    return { ok: true, code: null, mode, operatorId, mailboxDir: path.resolve(opts.mailboxDir), slaMinutes: _slaFor(cfg, opts.teacher, opts), maxBacklog: Number(opts.maxBacklog || mb.maxBacklog), backlogPolicy: mb.backlogPolicy };
  }
  // operatorStub：只允许临时测试目录与显式 stub operator（不触碰真实邮箱/生产目录）
  const operatorId = opts.operatorId || mb.operatorId || 'stub-operator';
  if (!operatorId) return { ok: false, code: 'GRADER_MAILBOX_OPERATOR_MISSING' };
  if (!opts.mailboxDir) return { ok: false, code: 'GRADER_MAILBOX_DIR_MISSING' };
  return { ok: true, code: null, mode: 'operatorStub', operatorId, mailboxDir: path.resolve(opts.mailboxDir), stub: true, slaMinutes: _slaFor(cfg, opts.teacher, opts), maxBacklog: Number(opts.maxBacklog || mb.maxBacklog || 0) };
}

function _quotaFile(mailboxDir, date) { return path.join(mailboxDir, 'quota-' + String(date).replace(/[^0-9-]/g, '') + '.json'); }
function readQuota(mailboxDir, date) {
  const f = _quotaFile(mailboxDir, date);
  if (!fs.existsSync(f)) return {};
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return {}; }
}
function _writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  try { fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n'); fs.renameSync(tmp, file); }
  catch (e) { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ } throw e; }
}
function _validDispatchId(id) { return /^gd_[0-9a-f]{8,32}$/.test(String(id || '')); }

/** 统计未回复请求；超过 maxBacklog 即 hold，不自动换人/不丢件 */
function checkBacklog(mailboxDir, maxBacklog, opts = {}) {
  const max = Number(maxBacklog || 0);
  let pending = 0;
  let files = [];
  try { files = fs.readdirSync(mailboxDir).filter((f) => f.endsWith('.request.json')); } catch (e) { files = []; }
  for (const f of files) {
    const req = (() => { try { return JSON.parse(fs.readFileSync(path.join(mailboxDir, f), 'utf8')); } catch (_) { return null; } })();
    if (!req) continue;
    const id = f.replace(/\.request\.json$/, '');
    const replyFile = path.join(mailboxDir, id + '.reply.json');
    if (opts.now && req.createdAt) {
      const sla = Number(req.slaMinutes || 0);
      if (sla > 0 && new Date(opts.now).getTime() - new Date(req.createdAt).getTime() >= sla * 60000) { pending += 1; continue; }
    }
    if (!fs.existsSync(replyFile) && req.status !== 'responded') pending += 1;
  }
  if (max > 0 && pending >= max) return { ok: false, code: 'MAILBOX_BACKLOG_HOLD', status: 'hold', backlogAction: 'hold', pending, maxBacklog: max };
  return { ok: true, code: null, pending, maxBacklog: max };
}

/** WorkBuddy 共享池 20 份/日：第 21 份不派发；返回配额不足错误 */
function reserveQuota(opts = {}) {
  const pf = preflightGrader(opts);
  if (!pf.ok) return pf;
  const teacher = String(opts.teacher || '');
  if (!PANEL_ORDER.includes(teacher)) return { ok: false, code: 'BAD_TEACHER', teacher };
  const date = opts.date || new Date().toISOString().slice(0, 10);
  const cfg = opts.config || readConfig(opts.root || ROOT) || {};
  const max = teacher === 'WorkBuddy' ? Number((cfg.billing && cfg.billing.dailyMax) || 20) : Number(opts.cap || 9999);
  const q = readQuota(pf.mailboxDir, date);
  const used = Number(q[teacher] || 0);
  if (used >= max) return { ok: false, code: 'PANEL_MEMBER_QUOTA_EXHAUSTED', teacher, used, max };
  q[teacher] = used + 1;
  _writeJson(_quotaFile(pf.mailboxDir, date), q);
  return { ok: true, code: null, teacher, used: q[teacher], max, date };
}

function prepareGraderDispatch(opts = {}) {
  const pf = preflightGrader(opts);
  if (!pf.ok) return pf;
  const task = opts.task;
  if (!task || !task.examId) return { ok: false, code: 'BAD_TASK' };
  const teacher = String(opts.teacher || '');
  if (!PANEL_ORDER.includes(teacher)) return { ok: false, code: 'BAD_TEACHER', teacher };
  const paidOverflow = opts.paidOverflow === true || opts.overflow === 'paid';
  if (paidOverflow && teacher !== 'WorkBuddy') return { ok: false, code: 'PAID_OVERFLOW_TEACHER_FORBIDDEN', teacher };
  const attemptId = opts.attemptId == null ? '1' : String(opts.attemptId);
  const dispatchId = opts.dispatchId || ('gd_' + sha256Text(task.examId + '|' + teacher + '|' + attemptId).slice(0, 16));
  if (!_validDispatchId(dispatchId)) return { ok: false, code: 'BAD_DISPATCH_ID' };
  const reqFile = path.join(pf.mailboxDir, dispatchId + '.request.json');
  const idempotencyKey = task.examId + '|' + teacher + '|' + attemptId;
  // 先查已有 request：同 dispatchId/同 attemptId 重放必须 no-op，绝不重复扣 quota
  if (fs.existsSync(reqFile)) {
    let old = null;
    try { old = JSON.parse(fs.readFileSync(reqFile, 'utf8')); } catch (e) { return { ok: false, code: 'GRADER_REQUEST_CORRUPT' }; }
    if (old.examId !== task.examId || old.teacher !== teacher || String(old.attemptId == null ? '1' : old.attemptId) !== attemptId) return { ok: false, code: 'IDEMPOTENCY_CONFLICT', dispatchId };
    return { ok: true, code: null, dispatchId, reused: true, status: old.status, teacher, quotaCharged: false };
  }
  // 积压 hold（配置了 maxBacklog 时生效；stub 默认 0 不阻断）
  const backlog = checkBacklog(pf.mailboxDir, pf.maxBacklog, opts);
  if (!backlog.ok) return backlog;
  const q = reserveQuota(opts);
  if (!q.ok) {
    if (paidOverflow && q.code === 'PANEL_MEMBER_QUOTA_EXHAUSTED') return Object.assign({}, q, { code: 'PAID_OVERFLOW_EXHAUSTED', carryOver: '待续跑' });
    return q;
  }
  const rec = {
    dispatchId, examId: task.examId, moduleId: task.moduleId || null, teacher,
    operatorId: pf.operatorId, mode: pf.mode, status: 'dispatched', attemptId,
    createdAt: new Date().toISOString(), mailboxDir: pf.mailboxDir,
    paperRef: opts.paperRef || null, idempotencyKey,
    slaMinutes: Number(opts.slaMinutes || pf.slaMinutes || 0),
  };
  _writeJson(reqFile, rec);
  return { ok: true, code: null, dispatchId, reused: false, status: 'dispatched', teacher, file: reqFile, quotaCharged: true };
}

function collectGraderReply(opts = {}) {
  const pf = preflightGrader(opts);
  if (!pf.ok) return pf;
  const dispatchId = String(opts.dispatchId || '');
  if (!_validDispatchId(dispatchId)) return { ok: false, code: 'BAD_DISPATCH_ID' };
  const reqFile = path.join(pf.mailboxDir, dispatchId + '.request.json');
  if (!fs.existsSync(reqFile)) return { ok: false, code: 'DISPATCH_NOT_FOUND' };
  let req = null;
  try { req = JSON.parse(fs.readFileSync(reqFile, 'utf8')); } catch (e) { return { ok: false, code: 'GRADER_REQUEST_CORRUPT' }; }
  const cfg = opts.config || readConfig(opts.root || ROOT) || {};
  const teacher = String(opts.teacher || req.teacher || '');
  const sla = _slaFor(cfg, teacher, { slaMinutes: opts.slaMinutes || req.slaMinutes });
  const now = opts.now ? new Date(opts.now) : new Date();
  const timeout = classifyMailboxTimeout(req, now, sla);
  const replyFile = path.join(pf.mailboxDir, dispatchId + '.reply.json');
  if (!fs.existsSync(replyFile)) {
    return { ok: false, code: timeout.code || 'GRADER_REPLY_PENDING', status: timeout.status, backlogAction: timeout.backlogAction || null, dispatchId };
  }
  if (timeout.status === 'timeout') {
    return { ok: false, code: 'MAILBOX_TIMEOUT', status: 'timeout', backlogAction: 'hold', dispatchId };
  }
  let reply;
  try { reply = JSON.parse(fs.readFileSync(replyFile, 'utf8')); } catch (e) { return { ok: false, code: 'GRADER_REPLY_BAD_JSON' }; }
  if (!reply || typeof reply !== 'object' || reply.dispatchId !== dispatchId) return { ok: false, code: 'GRADER_REPLY_MISMATCH' };
  if (reply.examId && reply.examId !== req.examId) return { ok: false, code: 'GRADER_REPLY_MISMATCH' };
  if (reply.attemptId != null && req.attemptId != null && String(reply.attemptId) !== String(req.attemptId)) return { ok: false, code: 'GRADER_REPLY_MISMATCH' };
  if (reply.expired === true) return { ok: false, code: 'GRADER_REPLY_EXPIRED' };
  const expRaw = reply.expiresAt || reply.validUntil;
  if (expRaw) {
    const exp = new Date(String(expRaw).replace(' ', 'T').replace(/(\d{2}:\d{2}:\d{2})$/, '$1+08:00')).getTime();
    if (!Number.isFinite(exp) || exp <= now.getTime()) return { ok: false, code: 'GRADER_REPLY_EXPIRED' };
  }
  if (!reply.payload || typeof reply.payload !== 'object' || Array.isArray(reply.payload)) return { ok: false, code: 'GRADER_REPLY_INVALID' };
  const txt = JSON.stringify(reply.payload);
  if (INJECTION_RE.test(txt)) return { ok: false, code: 'CONTENT_INJECTION' };
  if (PRIVACY_RE.test(txt)) return { ok: false, code: 'PRIVACY_VIOLATION' };
  const payloadHash = sha256Text(stableJson(reply.payload));
  const ledgerFile = path.join(pf.mailboxDir, dispatchId + '.reply-ledger.json');
  if (fs.existsSync(ledgerFile)) {
    let led = null;
    try { led = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')); } catch (e) { return { ok: false, code: 'GRADER_REPLY_LEDGER_CORRUPT' }; }
    if (led.payloadHash !== payloadHash) return { ok: false, code: 'GRADER_REPLY_CONFLICT', dispatchId, conflict: true };
    return { ok: true, code: null, dispatchId, status: 'responded', reply: reply.payload, duplicate: true, counted: false, payloadHash };
  }
  _writeJson(ledgerFile, { dispatchId, examId: req.examId, teacher: req.teacher, payloadHash, recordedAt: now.toISOString(), counted: true });
  return { ok: true, code: null, dispatchId, status: 'responded', reply: reply.payload, duplicate: false, counted: true, payloadHash };
}

function classifyMailboxTimeout(dispatch, now, slaMinutes) {
  if (!dispatch) return { status: 'invalid', code: 'BAD_DISPATCH' };
  if (dispatch.status === 'responded') return { status: 'responded', code: null };
  const created = new Date(dispatch.createdAt || 0).getTime();
  const t = now ? new Date(now).getTime() : Date.now();
  const sla = Number(slaMinutes || dispatch.slaMinutes || 0);
  if (sla > 0 && Number.isFinite(created) && t - created >= sla * 60000) {
    return { status: 'timeout', code: 'MAILBOX_TIMEOUT', backlogAction: 'hold' };
  }
  return { status: 'pending', code: null };
}

/** 会审/多老师顺序分配：WorkBuddy → Trae → dsh → 豆包（余量>0），配额不足不硬凑 */
function planPanelMembers(opts = {}) {
  const needed = Math.max(1, Number(opts.needed || 1));
  const remaining = Object.assign({ WorkBuddy: 20, Trae: 20, dsh: 20, 豆包: 50 }, opts.remaining || {});
  const picked = [];
  for (const name of PANEL_ORDER) {
    if (picked.length >= needed) break;
    if (Number(remaining[name] || 0) > 0) picked.push(name);
  }
  if (picked.length < needed) {
    return { ok: false, code: 'PANEL_QUORUM_PENDING', members: picked, needed, reason: 'PANEL_MEMBER_QUOTA_EXHAUSTED' };
  }
  return { ok: true, code: null, members: picked };
}

module.exports = {
  PANEL_ORDER, preflightGrader, readQuota, reserveQuota, prepareGraderDispatch,
  collectGraderReply, classifyMailboxTimeout, planPanelMembers, checkBacklog,
};
