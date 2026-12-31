'use strict';
/** 第 157 条：runner 事件日志。只落摘要；卷面全文/答案/凭证一律拒绝落日志。 */
const fs = require('fs');
const path = require('path');

const FORBIDDEN_KEY_RE = /^(answer|answers|paperMarkdown|paperText|promptText|cookie|cookies|token|password|authorization|secret)$/i;
const MAX_STRING = 500;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const WIN_PATH_RE = /\b[A-Za-z]:\\[^\s"']+/g;
function maskPii(s) {
  return String(s)
    .replace(EMAIL_RE, '[EMAIL_REDACTED]')
    .replace(PHONE_RE, '[PHONE_REDACTED]')
    .replace(WIN_PATH_RE, '[PATH_REDACTED]');
}

function sanitize(value, depth = 0) {
  if (depth > 4) return '[TRUNCATED]';
  if (value == null) return value;
  if (typeof value === 'string') {
    const masked = maskPii(value);
    return masked.length > MAX_STRING ? masked.slice(0, MAX_STRING) + '…[TRUNCATED]' : masked;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => sanitize(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) {
      if (FORBIDDEN_KEY_RE.test(k)) { out[k] = '[REDACTED]'; continue; }
      out[k] = sanitize(value[k], depth + 1);
    }
    return out;
  }
  return String(value);
}

class RunnerJournal {
  constructor(dir) {
    if (!dir) throw Object.assign(new Error('JOURNAL_DIR_REQUIRED'), { code: 'JOURNAL_DIR_REQUIRED' });
    this.dir = path.resolve(dir);
    fs.mkdirSync(this.dir, { recursive: true });
  }
  _file(date) { return path.join(this.dir, 'journal-' + String(date || new Date().toISOString().slice(0, 10)).replace(/[^0-9-]/g, '') + '.jsonl'); }
  append(event, opts = {}) {
    const rec = sanitize(Object.assign({ ts: new Date().toISOString() }, event || {}));
    const file = this._file(opts.date || rec.date);
    fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
    return { ok: true, file, record: rec };
  }
  read(date) {
    const file = this._file(date);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  }
  listFiles() {
    return fs.existsSync(this.dir) ? fs.readdirSync(this.dir).filter((f) => f.endsWith('.jsonl')).sort() : [];
  }
  scanForLeak() {
    const bad = [];
    for (const f of this.listFiles()) {
      const txt = fs.readFileSync(path.join(this.dir, f), 'utf8');
      if (/```exam-runner-auth|paperMarkdown"\s*:\s*"#|cookie\s*[:=]|Bearer\s+[A-Za-z0-9._-]{10,}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|(?<!\d)1[3-9]\d{9}(?!\d)|\b[A-Za-z]:\\/i.test(txt)) bad.push(f);
    }
    return { ok: bad.length === 0, files: bad };
  }
}

module.exports = { RunnerJournal, sanitize, maskPii, FORBIDDEN_KEY_RE };
