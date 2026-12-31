'use strict';
/**
 * 第 157 条：runner 单写者状态 + 租约 + 发送前落盘（at-most-once）。
 * 状态机关键：send_started 一旦落盘，崩溃/超时后只能标 unknown_after_send，绝不自动重发。
 */
const fs = require('fs');
const path = require('path');

function nowIso(now) { return (now ? new Date(now) : new Date()).toISOString(); }
function safeId(id) {
  const s = String(id || '');
  if (!/^[A-Za-z0-9._-]{4,140}$/.test(s) || s.includes('..')) throw Object.assign(new Error('BAD_EXAM_ID'), { code: 'BAD_EXAM_ID' });
  return s;
}

class RunnerState {
  constructor(opts = {}) {
    if (!opts.dir) throw Object.assign(new Error('STATE_DIR_REQUIRED'), { code: 'STATE_DIR_REQUIRED' });
    this.dir = path.resolve(opts.dir);
    fs.mkdirSync(this.dir, { recursive: true });
  }
  _file(examId) { return path.join(this.dir, safeId(examId) + '.json'); }
  _readFile(file) {
    if (!fs.existsSync(file)) return null;
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
  }
  _sleep(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (_) { const end = Date.now() + ms; while (Date.now() < end) { /* spin */ } } }
  /** 跨进程原子锁（O_EXCL lockfile）：保护租约竞争与 send_started 单写者判定 */
  _withFileLock(examId, fn) {
    const lock = this._file(examId) + '.lock';
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    let fd = null;
    for (let i = 0; i < 400; i++) {
      try { fd = fs.openSync(lock, 'wx'); break; }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        this._sleep(5);
      }
    }
    if (fd == null) throw Object.assign(new Error('STATE_LOCK_TIMEOUT'), { code: 'STATE_LOCK_TIMEOUT' });
    try { fs.writeSync(fd, String(process.pid)); } catch (_) { /* ignore */ }
    try { fs.closeSync(fd); } catch (_) { /* ignore */ }
    try { return fn(); }
    finally { try { if (fs.existsSync(lock)) fs.unlinkSync(lock); } catch (_) { /* ignore */ } }
  }
  _write(file, obj) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);
    try {
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
      fs.renameSync(tmp, file);
    } catch (e) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
      throw e;
    }
    return obj;
  }
  read(examId) { return this._readFile(this._file(examId)); }
  list() {
    return fs.existsSync(this.dir) ? fs.readdirSync(this.dir).filter((f) => f.endsWith('.json')).map((f) => this._readFile(path.join(this.dir, f))).filter(Boolean) : [];
  }
  init(examId, meta = {}) {
    const old = this.read(examId);
    if (old) return old;
    return this._write(this._file(examId), Object.assign({
      examId: safeId(examId), phase: 'planned', sendStatus: 'not_sent', attemptId: null,
      idempotencyKey: null, lease: null, attempts: 0, lastError: null,
      createdAt: nowIso(), updatedAt: nowIso(),
    }, meta));
  }
  acquireLease(examId, owner, ttlMs = 300000, now) {
    return this._withFileLock(examId, () => {
      const p = this.init(examId);
      const t = now ? new Date(now).getTime() : Date.now();
      if (p.lease && p.lease.owner && p.lease.owner !== owner && new Date(p.lease.expiresAt).getTime() > t) {
        return { ok: false, code: 'LEASE_HELD', holder: p.lease.owner, expiresAt: p.lease.expiresAt };
      }
      if (p.lease && p.lease.owner === owner && new Date(p.lease.expiresAt).getTime() > t) {
        return { ok: true, code: null, renewed: true, expiresAt: p.lease.expiresAt };
      }
      p.lease = { owner, acquiredAt: nowIso(t), expiresAt: new Date(t + Number(ttlMs || 300000)).toISOString() };
      p.updatedAt = nowIso(t);
      this._write(this._file(examId), p);
      return { ok: true, code: null, renewed: false, expiresAt: p.lease.expiresAt };
    });
  }
  releaseLease(examId, owner, now) {
    return this._withFileLock(examId, () => {
      const p = this.read(examId);
      if (!p) return { ok: false, code: 'STATE_NOT_FOUND' };
      if (p.lease && p.lease.owner !== owner) return { ok: false, code: 'LEASE_OWNER_MISMATCH' };
      p.lease = null; p.updatedAt = nowIso(now);
      this._write(this._file(examId), p);
      return { ok: true };
    });
  }
  canSend(examId) {
    const p = this.read(examId);
    if (!p) return { ok: true, code: null };
    if (p.sendStatus === 'not_sent') return { ok: true, code: null };
    if (p.sendStatus === 'failed_before_send') return { ok: true, code: null };
    if (p.sendStatus === 'send_started') return { ok: false, code: 'SEND_ALREADY_STARTED' };
    if (p.sendStatus === 'unknown_after_send') return { ok: false, code: 'UNKNOWN_AFTER_SEND' };
    return { ok: false, code: 'ALREADY_SENT' };
  }
  /** 发送前同步落盘：任何 send 之前必须调用；与租约竞争同锁保证单写者 */
  markSendStarted(examId, attempt = {}, now) {
    return this._withFileLock(examId, () => {
      const p = this.init(examId);
      const gate = this.canSend(examId);
      if (!gate.ok) return { ok: false, code: gate.code };
      p.phase = 'dispatching';
      p.sendStatus = 'send_started';
      p.attemptId = attempt.attemptId || ('att_' + Date.now().toString(36));
      p.idempotencyKey = attempt.idempotencyKey || (p.examId + '|' + p.attemptId);
      p.attempts = Number(p.attempts || 0) + 1;
      p.sendStartedAt = nowIso(now);
      p.updatedAt = nowIso(now);
      this._write(this._file(examId), p);
      return { ok: true, attemptId: p.attemptId, idempotencyKey: p.idempotencyKey };
    });
  }
  markSent(examId, receipt = {}, now) {
    const p = this.read(examId);
    if (!p) return { ok: false, code: 'STATE_NOT_FOUND' };
    if (p.sendStatus !== 'send_started') return { ok: false, code: 'SEND_NOT_STARTED' };
    p.sendStatus = 'sent'; p.phase = 'waiting_reply';
    const rec = { receiptId: receipt.receiptId || null, sentAt: nowIso(now) };
    if (receipt.conversationUrl) { rec.conversationUrl = String(receipt.conversationUrl); p.conversationUrl = rec.conversationUrl; }
    p.receipt = rec;
    p.updatedAt = nowIso(now);
    this._write(this._file(examId), p);
    return { ok: true };
  }
  markFailedBeforeSend(examId, code, now) {
    const p = this.read(examId);
    if (!p) return { ok: false, code: 'STATE_NOT_FOUND' };
    if (p.sendStatus !== 'send_started') return { ok: false, code: 'NOT_STARTED' };
    p.sendStatus = 'failed_before_send'; p.phase = 'planned'; p.lastError = code || 'SEND_FAILED_BEFORE_IO';
    p.updatedAt = nowIso(now);
    this._write(this._file(examId), p);
    return { ok: true };
  }
  /** 崩溃/超时恢复：send_started → unknown_after_send（禁止自动重发） */
  markUnknownAfterSend(examId, reason, now) {
    const p = this.read(examId);
    if (!p) return { ok: false, code: 'STATE_NOT_FOUND' };
    if (p.sendStatus !== 'send_started') return { ok: false, code: 'SEND_NOT_STARTED' };
    p.sendStatus = 'unknown_after_send'; p.phase = 'manual_review';
    p.lastError = reason || 'SEND_OUTCOME_UNKNOWN';
    p.updatedAt = nowIso(now);
    this._write(this._file(examId), p);
    return { ok: true };
  }
  recoverStaleLeases(now, graceMs = 60000) {
    const t = now ? new Date(now).getTime() : Date.now();
    const recovered = [];
    for (const p of this.list()) {
      if (p.sendStatus === 'send_started' && p.sendStartedAt && t - new Date(p.sendStartedAt).getTime() >= graceMs) {
        this.markUnknownAfterSend(p.examId, 'STALE_SEND_MARKED_UNKNOWN', now);
        recovered.push(p.examId);
      } else if (p.lease && new Date(p.lease.expiresAt).getTime() <= t) {
        p.lease = null; p.updatedAt = nowIso(now);
        this._write(this._file(p.examId), p);
        recovered.push(p.examId);
      }
    }
    return recovered;
  }
  setPhase(examId, phase, meta = {}, now) {
    const p = this.init(examId);
    p.phase = phase;
    Object.assign(p, meta, { updatedAt: nowIso(now) });
    this._write(this._file(examId), p);
    return p;
  }
  recordPassStep(examId, step = {}, now, meta = {}) {
    return this._withFileLock(examId, () => {
      const p = this.init(examId);
      const rec = Object.assign({ at: nowIso(now) }, step, meta);
      p.passSteps = Array.isArray(p.passSteps) ? p.passSteps : [];
      p.passSteps.push(rec);
      if (p.passSteps.length > 30) p.passSteps = p.passSteps.slice(-30);
      p.updatedAt = nowIso(now);
      this._write(this._file(examId), p);
      return { ok: true, record: rec, count: p.passSteps.length };
    });
  }
}

module.exports = { RunnerState };
