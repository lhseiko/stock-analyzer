'use strict';
/**
 * 第 157 条 C7：本地 fileBridge 通用操作者 stub（默认禁用）。
 * 只读写本地目录 outbox/inbox；路径严格限制在该目录内；不联网、不调模型。
 */
const fs = require('fs');
const path = require('path');

function safeId(id) {
  const s = String(id || '');
  if (!/^[A-Za-z0-9._-]{4,120}$/.test(s) || s.includes('..')) throw Object.assign(new Error('BAD_BRIDGE_ID'), { code: 'BAD_BRIDGE_ID' });
  return s;
}

class FileBridgeTransport {
  constructor(opts = {}) {
    if (opts.enabled !== true) throw Object.assign(new Error('FILE_BRIDGE_DISABLED'), { code: 'FILE_BRIDGE_DISABLED' });
    if (!opts.dir) throw Object.assign(new Error('FILE_BRIDGE_DIR_REQUIRED'), { code: 'FILE_BRIDGE_DIR_REQUIRED' });
    this.dir = path.resolve(opts.dir);
    this.outbox = path.join(this.dir, 'outbox');
    this.inbox = path.join(this.dir, 'inbox');
    fs.mkdirSync(this.outbox, { recursive: true });
    fs.mkdirSync(this.inbox, { recursive: true });
  }
  _path(dir, id) {
    const p = path.join(dir, safeId(id) + '.json');
    const abs = path.resolve(p);
    if (!abs.startsWith(path.resolve(dir) + path.sep)) throw Object.assign(new Error('BRIDGE_PATH_ESCAPE'), { code: 'BRIDGE_PATH_ESCAPE' });
    return abs;
  }
  async send(msg) {
    if (!msg || !msg.idempotencyKey) throw Object.assign(new Error('IDEMPOTENCY_KEY_REQUIRED'), { code: 'IDEMPOTENCY_KEY_REQUIRED' });
    const id = safeId(msg.idempotencyKey);
    const file = this._path(this.outbox, id);
    if (fs.existsSync(file)) {
      const old = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (JSON.stringify(old.payload) !== JSON.stringify(msg.payload || null)) {
        throw Object.assign(new Error('OUTBOX_CONFLICT'), { code: 'OUTBOX_CONFLICT' });
      }
      return { ok: true, receiptId: id, duplicate: true, file };
    }
    const doc = { idempotencyKey: id, payload: msg.payload || null, createdAt: new Date().toISOString(), status: 'queued' };
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
    fs.renameSync(tmp, file);
    return { ok: true, receiptId: id, duplicate: false, file };
  }
  async fetchReply(idempotencyKey) {
    const file = this._path(this.inbox, idempotencyKey);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  _quarantine(id, reason, payload) {
    const qdir = path.join(this.dir, 'quarantine');
    fs.mkdirSync(qdir, { recursive: true });
    const qid = safeId(id) + '-q-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
    const file = path.join(qdir, qid + '.json');
    const doc = { idempotencyKey: safeId(id), reason, payload, quarantinedAt: new Date().toISOString() };
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
    fs.renameSync(tmp, file);
    return file;
  }
  putReply(idempotencyKey, payload) {
    const key = safeId(idempotencyKey);
    const file = this._path(this.inbox, key);
    const now = Date.now();
    const expRaw = payload && (payload.expiresAt || payload.leaseExpiresAt || payload.validUntil);
    if (expRaw) {
      const exp = new Date(String(expRaw).replace(' ', 'T').replace(/(\d{2}:\d{2}:\d{2})$/, '$1+08:00')).getTime();
      if (Number.isFinite(exp) && exp <= now) {
        const qfile = this._quarantine(key, 'RECEIPT_LEASE_EXPIRED', payload);
        return { ok: true, quarantined: true, code: 'RECEIPT_LEASE_EXPIRED', file: qfile };
      }
    }
    if (fs.existsSync(file)) {
      let old = null;
      try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { old = null; }
      if (old && JSON.stringify(old.payload) === JSON.stringify(payload)) {
        return { ok: true, duplicate: true, quarantined: false, file };
      }
      const qfile = this._quarantine(key, 'QUARANTINED_DUPLICATE', payload);
      return { ok: true, duplicate: false, quarantined: true, code: 'QUARANTINED_DUPLICATE', file: qfile, original: file };
    }
    const doc = { idempotencyKey: key, payload, receivedAt: new Date().toISOString() };
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
    fs.renameSync(tmp, file);
    return { ok: true, duplicate: false, quarantined: false, file };
  }
  cleanupTemps(maxAgeMs = 24 * 3600 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const dir of [this.dir, this.outbox, this.inbox]) {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (!f.includes('.tmp-')) continue;
        const p = path.join(dir, f);
        try { if (fs.statSync(p).mtimeMs < cutoff) { fs.unlinkSync(p); removed += 1; } } catch (_) { /* ignore */ }
      }
    }
    return { ok: true, removed };
  }
  async close() { return { ok: true }; }
}

module.exports = { FileBridgeTransport, safeId };
