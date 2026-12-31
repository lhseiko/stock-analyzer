'use strict';
/** 第 157 条：runner 度量与计费台账（本地 JSONL，幂等去重，不联网）。 */
const fs = require('fs');
const path = require('path');

class RunnerMetrics {
  constructor(dir) {
    if (!dir) throw Object.assign(new Error('METRICS_DIR_REQUIRED'), { code: 'METRICS_DIR_REQUIRED' });
    this.dir = path.resolve(dir);
    fs.mkdirSync(this.dir, { recursive: true });
    this.billingFile = path.join(this.dir, 'billing.jsonl');
    this.eventsFile = path.join(this.dir, 'events.jsonl');
  }
  _read(file) {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  }
  _append(file, rec) { fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8'); }
  recordEvent(type, data = {}) {
    const rec = Object.assign({ ts: new Date().toISOString(), type }, data);
    this._append(this.eventsFile, rec);
    return rec;
  }
  recordDispatch(data = {}) { return this.recordEvent('dispatch', data); }
  recordSendAttempt(data = {}) { return this.recordEvent('send_attempt', data); }
  recordCollect(data = {}) { return this.recordEvent('collect', { data }); }
  recordBilling(entry = {}) {
    if (!entry.billingId) return { ok: false, code: 'BILLING_ID_REQUIRED' };
    const old = this._read(this.billingFile);
    if (old.some((x) => x.billingId === entry.billingId)) return { ok: true, duplicate: true, billingId: entry.billingId };
    if (entry.teacher === 'WorkBuddy') {
      const day = String(entry.date || new Date().toISOString().slice(0, 10));
      const used = old.filter((x) => x.teacher === 'WorkBuddy' && String(x.date || '') === day && x.billingStatus !== 'voided').length;
      if (used >= 20) return { ok: false, code: 'PAID_OVERFLOW_EXHAUSTED', teacher: 'WorkBuddy', date: day, used, max: 20 };
    }
    const rec = Object.assign({ ts: new Date().toISOString(), basis: 'actual_usage', billingStatus: entry.billingStatus || 'billed' }, entry);
    this._append(this.billingFile, rec);
    return { ok: true, duplicate: false, billingId: entry.billingId };
  }
  billingSummary() {
    const rows = this._read(this.billingFile);
    const byTeacher = {};
    for (const r of rows) {
      const t = r.teacher || 'unknown';
      byTeacher[t] = (byTeacher[t] || 0) + Number(r.units || 0);
    }
    return {
      designBaselineNotMeasured: true,
      billingRecords: rows.length,
      totalUnits: rows.reduce((a, r) => a + Number(r.units || 0), 0),
      byTeacher,
      workbuddyDailyMax: 20,
      note: '设计基线：WorkBuddy 溢出按实际用量、20 份/日上限，非金额承诺；当前 live 未授权，台账为空/0。',
    };
  }
  summary() {
    const events = this._read(this.eventsFile);
    const byType = {};
    for (const e of events) byType[e.type] = (byType[e.type] || 0) + 1;
    return { events: events.length, byType, billing: this.billingSummary(), network: 0, modelCalls: 0 };
  }
}

module.exports = { RunnerMetrics };
