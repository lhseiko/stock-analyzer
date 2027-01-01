'use strict';
/**
 * 第161条 P4：外部考生账号风控熔断。
 * 只统计明确账号/通道风控信号；答题中、未到期、材料缺、待阅卷等业务等待不计入。
 * 不做高频探测，不自动重置；恢复必须有用户确认或一次低风险试探成功。
 */
const fs = require('fs');
const path = require('path');
const E = require('./examEmergency');

const RISK_SIGNALS = new Set([
  'LOGIN_REQUIRED',
  'CAPTCHA_REQUIRED',
  'ACCOUNT_BLOCKED',
  'RATE_LIMITED',
  'PLATFORM_BLOCKED',
]);
const NON_RISK_SIGNALS = new Set([
  'REPLY_PENDING',
  'TASK_NOT_DUE',
  'MATERIAL_BLOCKED',
  'REVIEW_PENDING',
  'NOT_DUE',
]);
const DEFAULT_THRESHOLD = 2;
const MAX_CONFIGURED_THRESHOLD = 20;

function normalizeThreshold(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_THRESHOLD;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_CONFIGURED_THRESHOLD) return DEFAULT_THRESHOLD;
  return n;
}

// 传输/CDP 错误码到第161条 P4 风控信号的映射。
// 注意：CAPTCHA_AFTER_SEND 仍保持 unknown_after_send 不重发，熔断只负责停止后续自动派发。
const ERROR_SIGNAL_MAP = {
  LOGIN_REQUIRED: 'LOGIN_REQUIRED',
  CAPTCHA_REQUIRED: 'CAPTCHA_REQUIRED',
  CAPTCHA_REQUIRED_AFTER_SEND: 'CAPTCHA_REQUIRED',
  ACCOUNT_BLOCKED: 'ACCOUNT_BLOCKED',
  RATE_LIMITED: 'RATE_LIMITED',
  PLATFORM_BLOCKED: 'PLATFORM_BLOCKED',
};

function signalFromCode(code) {
  return ERROR_SIGNAL_MAP[String(code || '')] || null;
}

class BreakerStore {
  constructor(opts = {}) {
    this.root = opts.root || process.env.SA_EXAM_RUNNER_TEST_ROOT || path.resolve(__dirname, '..');
    this.file = path.join(this.root, 'exam', 'manual-transport', 'breaker-state.json');
    this.threshold = normalizeThreshold(
      opts.threshold !== undefined ? opts.threshold : process.env.SA_EXAM_BREAKER_THRESHOLD,
    );
    this.state = this._read();
  }
  _read() {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (_) { return { schemaVersion: 'r161-breaker-v1', targets: {} }; }
  }
  _write() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.file);
  }
  key(platformKey, accountKey) { return `${platformKey || 'unknown'}::${accountKey || 'default'}`; }
  get(platformKey, accountKey) {
    return this.state.targets[this.key(platformKey, accountKey)] || { consecutiveRisk: 0, open: false, events: [] };
  }
  isOpen(platformKey, accountKey) {
    return this.get(platformKey, accountKey).open === true;
  }
  /** 从发送/预检异常码记录熔断；非明确风控码返回 ignored，不把业务等待误计为风控。 */
  recordError(input = {}) {
    const code = input.code || (input.error && input.error.code) || null;
    const signal = signalFromCode(code);
    if (!signal) return { ok: true, ignored: true, code: code || null };
    const result = this.recordSignal({
      platformKey: input.platformKey,
      accountKey: input.accountKey,
      signal,
      examId: input.examId || null,
      at: input.at,
      threshold: input.threshold,
    });
    return Object.assign({ signal, code: code || null }, result);
  }
  recordSignal(input = {}) {
    const key = this.key(input.platformKey, input.accountKey);
    const cur = this.get(input.platformKey, input.accountKey);
    const signal = String(input.signal || '');
    const at = input.at || new Date().toISOString();
    cur.events = Array.isArray(cur.events) ? cur.events : [];
    if (RISK_SIGNALS.has(signal)) {
      cur.consecutiveRisk = (cur.consecutiveRisk || 0) + 1;
      cur.lastRiskSignal = signal;
      cur.lastRiskAt = at;
      cur.events.push({ at, signal, examId: input.examId || null });
      const threshold = normalizeThreshold(input.threshold || this.threshold);
      if (cur.consecutiveRisk >= threshold) {
        cur.open = true;
        cur.openedAt = at;
        cur.openReason = signal;
        cur.dispatchMode = 'manual_or_emergency_only';
      }
    } else if (NON_RISK_SIGNALS.has(signal)) {
      cur.events.push({ at, signal, ignoredForBreaker: true, examId: input.examId || null });
    } else {
      throw Object.assign(new Error('UNKNOWN_BREAKER_SIGNAL'), { code: 'UNKNOWN_BREAKER_SIGNAL' });
    }
    this.state.targets[key] = cur;
    this._write();
    return { ok: true, key, ...cur };
  }
  /** 已发送/unknown_after_send 不自动重发；未发送才可改道。 */
  canAutoResend(sendState) {
    return sendState === 'not_sent';
  }
  /** 未开闸时，后续新任务真实发送成功可清零连续风险计数；开闸后不得由普通成功回调自动关闸。 */
  recordSuccess(input = {}) {
    const key = this.key(input.platformKey, input.accountKey);
    const cur = this.get(input.platformKey, input.accountKey);
    if (cur.open === true) return { ok: true, ignored: true, open: true, key };
    if (!(Number(cur.consecutiveRisk || 0) > 0)) return { ok: true, changed: false, key };
    cur.consecutiveRisk = 0;
    cur.lastSuccessAt = input.at || new Date().toISOString();
    cur.events = Array.isArray(cur.events) ? cur.events : [];
    cur.events.push({ at: cur.lastSuccessAt, signal: 'LOW_RISK_PROBE_SUCCESS', examId: input.examId || null });
    this.state.targets[key] = cur;
    this._write();
    return { ok: true, changed: true, key, ...cur };
  }
  userResume(input = {}) {
    if (!input.userQuote || !input.anchor) throw Object.assign(new Error('USER_RESUME_QUOTE_REQUIRED'), { code: 'BAD_GRANT' });
    const key = this.key(input.platformKey, input.accountKey);
    const cur = this.get(input.platformKey, input.accountKey);
    cur.open = false;
    cur.consecutiveRisk = 0;
    cur.resumedAt = input.at || new Date().toISOString();
    cur.resumeQuote = input.userQuote;
    cur.resumeAnchor = input.anchor;
    cur.resumeMode = input.mode || 'user_confirmed';
    cur.events = cur.events || [];
    cur.events.push({ at: cur.resumedAt, signal: 'USER_CONFIRMED_RESUME', anchor: input.anchor });
    this.state.targets[key] = cur;
    this._write();
    return { ok: true, key, ...cur };
  }
  lowRiskProbeSuccess(input = {}) {
    const key = this.key(input.platformKey, input.accountKey);
    const cur = this.get(input.platformKey, input.accountKey);
    const wasOpen = cur.open === true;
    if (wasOpen && (!input.userQuote || !String(input.userQuote).trim())) {
      throw Object.assign(new Error('USER_RESUME_QUOTE_REQUIRED'), { code: 'USER_RESUME_QUOTE_REQUIRED' });
    }
    if (wasOpen && (!input.anchor || !String(input.anchor).trim())) {
      throw Object.assign(new Error('USER_RESUME_ANCHOR_REQUIRED'), { code: 'USER_RESUME_ANCHOR_REQUIRED' });
    }
    const at = input.at || new Date().toISOString();
    cur.open = false;
    cur.consecutiveRisk = 0;
    cur.lastProbeSuccessAt = at;
    if (wasOpen) {
      cur.probeQuote = String(input.userQuote);
      cur.probeAnchor = String(input.anchor);
      cur.probeResumeMode = 'authorized_low_risk_probe';
    }
    cur.events = Array.isArray(cur.events) ? cur.events : [];
    cur.events.push({
      at,
      signal: wasOpen ? 'AUTHORIZED_LOW_RISK_PROBE_SUCCESS' : 'LOW_RISK_PROBE_SUCCESS',
      anchor: input.anchor || null,
    });
    this.state.targets[key] = cur;
    this._write();
    return { ok: true, key, ...cur };
  }
}

module.exports = {
  RISK_SIGNALS,
  NON_RISK_SIGNALS,
  ERROR_SIGNAL_MAP,
  DEFAULT_THRESHOLD,
  MAX_CONFIGURED_THRESHOLD,
  normalizeThreshold,
  signalFromCode,
  BreakerStore,
};
