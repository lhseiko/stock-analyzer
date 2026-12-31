'use strict';
/** 第 157 条：纯内存假传输（测试/干跑用）。0 网络、0 模型、0 计费。 */
class FakeTransport {
  constructor(opts = {}) {
    this.opts = opts;
    this.sent = [];
    this.replies = new Map();
    this.closed = false;
    this.failNext = !!opts.failNext;
  }
  async send(msg) {
    if (this.closed) throw Object.assign(new Error('TRANSPORT_CLOSED'), { code: 'TRANSPORT_CLOSED' });
    if (this.failNext) { this.failNext = false; throw Object.assign(new Error('SEND_FAILED_STUB'), { code: 'SEND_FAILED_STUB' }); }
    if (!msg || !msg.idempotencyKey) throw Object.assign(new Error('IDEMPOTENCY_KEY_REQUIRED'), { code: 'IDEMPOTENCY_KEY_REQUIRED' });
    const old = this.sent.find((x) => x.idempotencyKey === msg.idempotencyKey);
    if (old) return { ok: true, receiptId: old.receiptId, duplicate: true, stub: true };
    const receiptId = 'fr_' + String(this.sent.length + 1).padStart(4, '0');
    this.sent.push({ idempotencyKey: msg.idempotencyKey, receiptId, msg });
    return { ok: true, receiptId, duplicate: false, stub: true };
  }
  async fetchReply(idempotencyKey) {
    return this.replies.get(idempotencyKey) || null;
  }
  putReply(idempotencyKey, payload) { this.replies.set(idempotencyKey, payload); }
  async close() { this.closed = true; }
  stats() { return { sent: this.sent.length, closed: this.closed, network: 0, modelCalls: 0 }; }
}

module.exports = { FakeTransport };
