'use strict';

/**
 * WAKE 台账解析与字节级读改写（P1 核心，独立于 Stock Analyzer 业务）。
 *
 * 设计约束：
 * - 未转义 `|` 切列，理解 `\|` / `\\` 转义；
 * - 保留未触行原始字节（含混合 CRLF/LF、尾部空行、BOM）；
 * - 只改目标行的字段 5（状态），回收/失败备注仅追加到字段 7；
 * - 写回：独占 WAKE.lock → 重读校验 → 同目录 tmp → rename → 删锁 → 重读确认；
 * - 不使用 mtime 作为 CAS，不持有 WAKE.lock 调用适配器；
 * - 非法 UTF-8 拒绝改写（只读报告可用 replacement 摘要）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KNOWN_ROLES = ['施工方', '评审方', '汇总方', '验收方', '提案方', '会签方'];

function pad2(n) {
  return String(n).padStart(2, '0');
}

function toDate(value) {
  if (value instanceof Date) return value;
  if (typeof value === 'function') return toDate(value());
  if (typeof value === 'number') return new Date(value);
  if (typeof value === 'string' && value.trim()) {
    const p = parseBeijing(value);
    if (p) return p;
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

function formatBeijing(value) {
  const d = toDate(value);
  const b = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${b.getUTCFullYear()}-${pad2(b.getUTCMonth() + 1)}-${pad2(b.getUTCDate())} ${pad2(b.getUTCHours())}:${pad2(b.getUTCMinutes())}:${pad2(b.getUTCSeconds())}`;
}

function beijingDay(value) {
  return formatBeijing(value).slice(0, 10);
}

function parseBeijing(raw) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(String(raw || '').trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const s = Number(m[6]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const ms = Date.UTC(y, mo - 1, d, h, mi, s) - 8 * 3600 * 1000;
  if (Number.isNaN(ms)) return null;
  // 校验 2026-02-31 这类溢出
  if (formatBeijing(ms) !== `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`) return null;
  return new Date(ms);
}

function splitLinesPreserve(text) {
  const lines = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\r') {
      const eol = text[i + 1] === '\n' ? '\r\n' : '\r';
      lines.push({ raw: text.slice(start, i), eol });
      i += eol.length;
      start = i;
    } else if (ch === '\n') {
      lines.push({ raw: text.slice(start, i), eol: '\n' });
      i += 1;
      start = i;
    } else {
      i += 1;
    }
  }
  if (start < text.length) lines.push({ raw: text.slice(start), eol: '' });
  return lines;
}

function splitColumnsRaw(line) {
  const cols = [];
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === '|') {
      cols.push(line.slice(start, i));
      start = i + 1;
    }
  }
  cols.push(line.slice(start));
  return cols;
}

function unescapeField(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      out += raw[i + 1];
      i += 1;
    } else {
      out += raw[i];
    }
  }
  return out;
}

function escapeField(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function classifyTarget(rawTarget, dispatchableNames) {
  const raw = String(rawTarget || '').trim();
  const names = Array.isArray(dispatchableNames) ? dispatchableNames : [];
  if (raw === '用户') return { kind: 'user', name: '用户', raw, dispatchable: false };
  if (!raw) return { kind: 'invalid', raw, why: 'empty-target', dispatchable: false };
  if (raw.includes('|')) return { kind: 'invalid', raw, why: 'contains-pipe', dispatchable: false };
  if (/[()（）]/.test(raw)) {
    const m = /^([^()（）]+)[（(]([^()（）]+)[)）]$/.exec(raw);
    if (!m) return { kind: 'invalid', raw, why: 'malformed-role-target', dispatchable: false };
    const inner = m[2].trim();
    if (!inner || inner.includes(',') || inner.includes('，')) {
      return { kind: 'invalid', raw, why: 'multi-name-set', dispatchable: false };
    }
    if (!names.includes(inner)) {
      return { kind: 'invalid', raw, why: 'unknown-name-in-parens', dispatchable: false };
    }
    return { kind: 'role-name', name: inner, role: m[1].trim(), raw, dispatchable: true };
  }
  if (names.includes(raw)) return { kind: 'name', name: raw, raw, dispatchable: true };
  if (KNOWN_ROLES.includes(raw)) return { kind: 'invalid', raw, why: 'bare-role', dispatchable: false };
  if (/方$/.test(raw)) return { kind: 'invalid', raw, why: 'bare-role-or-unknown', dispatchable: false };
  return { kind: 'invalid', raw, why: 'unknown-name', dispatchable: false };
}

function parseLineObject(raw, eol, lineNo, dispatchableNames) {
  const blank = raw.trim() === '';
  const colsRaw = splitColumnsRaw(raw);
  const valid7 = colsRaw.length === 7;
  if (blank) {
    return { lineNo, raw, eol, blank: true, colsRaw, colCount: colsRaw.length, valid7: false };
  }
  if (!valid7) {
    return { lineNo, raw, eol, blank: false, colsRaw, colCount: colsRaw.length, valid7: false };
  }
  const timeRaw = colsRaw[0].trim();
  const targetRaw = colsRaw[1].trim();
  const reasonRaw = colsRaw[2].trim();
  const taskRaw = colsRaw[3].trim();
  const statusRaw = colsRaw[4].trim();
  const basisRaw = colsRaw[5].trim();
  const noteRaw = colsRaw[6];
  const note = unescapeField(noteRaw).trim();
  const parsedTime = parseBeijing(timeRaw);
  return {
    lineNo,
    raw,
    eol,
    blank: false,
    colsRaw,
    colCount: 7,
    valid7: true,
    timeRaw,
    targetRaw,
    reasonRaw,
    taskRaw,
    statusRaw,
    status: statusRaw,
    basisRaw,
    noteRaw,
    note,
    timeText: timeRaw,
    time: parsedTime,
    target: targetRaw,
    reason: reasonRaw,
    task: taskRaw,
    basis: basisRaw,
    key: `${taskRaw}|${reasonRaw}|${targetRaw}`,
    targetClass: classifyTarget(targetRaw, dispatchableNames),
  };
}

function parseTextLines(text, dispatchableNames) {
  const rawLines = splitLinesPreserve(text);
  return rawLines.map((entry, index) => parseLineObject(entry.raw, entry.eol, index + 1, dispatchableNames));
}

function rebuildLine(raw, newStatus, appendNote) {
  const cols = splitColumnsRaw(raw);
  if (cols.length !== 7) throw codedError('NOT_SEVEN_COLS', '目标行不是 7 列，拒绝改写');
  const out = cols.slice();
  if (newStatus !== undefined && newStatus !== null) {
    if (/[\r\n|]/.test(String(newStatus))) throw codedError('INVALID_STATUS', '状态串非法');
    out[4] = ` ${String(newStatus)} `;
  }
  if (appendNote !== undefined && appendNote !== null && String(appendNote) !== '') {
    out[6] = `${out[6]} ‖ ${escapeField(String(appendNote))}`;
  }
  return out.join('|');
}

function codedError(code, message, extra) {
  const err = new Error(message || code);
  err.code = code;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

function isTerminalStatus(status) {
  const s = String(status || '').trim();
  if (s === '已接' || s === '过期' || s === '失败' || s === '额度暂停') return true;
  // 「已接 WorkBuddy」「已接（回执）」等已接自由文本也算终态
  if (/^已接(?:\s|：|:|（|\(|$)/.test(s) && s !== '已接') return true;
  // 历史自由文本终态（只用于同键幂等判定，不改写旧行）：已完成/已完成（…）、已结案、已办、完成、已归档、已关闭
  if (/^(?:已完成|已结案|已归档|已关闭)(?:$|[\s（(：:，,。])/.test(s)) return true;
  if (/^(?:完成|已办)(?:$|\s)/.test(s)) return true;
  return false;
}

function parseOwnedClaim(status, owner) {
  const s = String(status || '').trim();
  const m = /^派发中\s+(.+?)\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})$/.exec(s);
  if (!m) return null;
  if (m[1] !== owner) return null;
  const t = parseBeijing(m[2]);
  if (!t) return null;
  return { owner: m[1], time: t, timeRaw: m[2] };
}

function parseRecoveryCount(noteText) {
  const s = String(noteText || '');
  const matches = [...s.matchAll(/派发超时回收（第(\d+)次）/g)];
  if (!matches.length) return 0;
  return Math.max(...matches.map((m) => Number(m[1]) || 0));
}

function safeMtimeMs(stat) {
  return stat && typeof stat.mtimeMs === 'number' ? stat.mtimeMs : 0;
}

class WakeStore {
  /**
   * @param {object} opts
   * @param {string} opts.wakePath WAKE.md 路径
   * @param {string} [opts.lockPath] 默认同目录 WAKE.lock
   * @param {number} [opts.lockStaleSec=60]
   * @param {function} [opts.now]
   * @param {function} [opts.sleep]
   * @param {object} [opts.hooks] { beforeLockRemove, beforeRename, beforeReadInLock }（仅测试注入）
   */
  constructor(opts) {
    if (!opts || !opts.wakePath) throw codedError('BAD_ARGS', 'wakePath 必填');
    this.wakePath = path.resolve(opts.wakePath);
    this.lockPath = opts.lockPath ? path.resolve(opts.lockPath) : path.join(path.dirname(this.wakePath), 'WAKE.lock');
    this.lockStaleSec = opts.lockStaleSec === undefined ? 60 : Number(opts.lockStaleSec);
    this.now = opts.now || (() => new Date());
    this.sleep = opts.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.hooks = opts.hooks || {};
    this.lockRetryDelayMs = opts.lockRetryDelayMs === undefined ? 30 : Number(opts.lockRetryDelayMs);
    this.lockMaxAttempts = opts.lockMaxAttempts === undefined ? 2 : Number(opts.lockMaxAttempts);
  }

  nowDate() {
    return toDate(this.now);
  }

  read() {
    const buffer = fs.readFileSync(this.wakePath);
    const text = buffer.toString('utf8');
    const roundtrip = Buffer.from(text, 'utf8');
    if (!roundtrip.equals(buffer)) {
      throw codedError('INVALID_UTF8', 'WAKE.md 不是合法 UTF-8，拒绝解析/改写');
    }
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    return { buffer, text, sha256, bytes: buffer.length };
  }

  readParsed(dispatchableNames) {
    const snap = this.read();
    const lines = parseTextLines(snap.text, dispatchableNames);
    return { ...snap, lines };
  }

  _lockAgeMs(lockPath, text) {
    try {
      let created = null;
      try {
        const parsed = JSON.parse(text);
        if (parsed && parsed.createdAt) created = new Date(parsed.createdAt);
      } catch (_) {
        // 旧格式锁：用 mtime
      }
      if (!created || Number.isNaN(created.getTime())) {
        const st = fs.statSync(lockPath);
        created = new Date(safeMtimeMs(st));
      }
      return Math.max(0, this.nowDate().getTime() - created.getTime());
    } catch (_) {
      return 0;
    }
  }

  async _acquireWakeLock() {
    const token = crypto.randomBytes(8).toString('hex');
    const payload = JSON.stringify({
      owner: 'wake-scheduler',
      pid: process.pid,
      token,
      createdAt: this.nowDate().toISOString(),
    });
    let lastErr = null;
    let staleTakeoverUsed = false;
    const maxAttempts = Math.max(1, this.lockMaxAttempts);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx', 0o600);
        fs.writeSync(fd, payload, 0, 'utf8');
        fs.closeSync(fd);
        return {
          token,
          release: () => {
            try {
              const cur = fs.readFileSync(this.lockPath, 'utf8');
              let curToken = null;
              try { curToken = JSON.parse(cur).token; } catch (_) { curToken = null; }
              if (!curToken || curToken === token) {
                if (this.hooks && typeof this.hooks.beforeLockRemove === 'function') {
                  this.hooks.beforeLockRemove(this.lockPath);
                }
                fs.unlinkSync(this.lockPath);
              }
            } catch (e) {
              if (!e || e.code !== 'ENOENT') {
                // 释放失败不覆盖业务结果；保留错误在调用方可观测处
              }
            }
          },
        };
      } catch (e) {
        if (!e || e.code !== 'EEXIST') {
          lastErr = codedError('WAKE_LOCK_ERROR', `WAKE.lock 创建失败: ${e && e.code ? e.code : 'UNKNOWN'}`);
          break;
        }
        let lockText = '';
        try { lockText = fs.readFileSync(this.lockPath, 'utf8'); } catch (_) { lockText = ''; }
        const age = this._lockAgeMs(this.lockPath, lockText);
        if (age > this.lockStaleSec * 1000 && !staleTakeoverUsed) {
          // 陈旧锁可接管；删除与新建之间有极小竞态，接受。只尝试一次，避免 unlink 失败时死循环。
          staleTakeoverUsed = true;
          try {
            fs.unlinkSync(this.lockPath);
          } catch (ue) {
            if (!ue || ue.code !== 'ENOENT') {
              lastErr = codedError('WAKE_LOCK_ERROR', `陈旧 WAKE.lock 清除失败: ${ue && ue.code ? ue.code : 'UNKNOWN'}`);
              break;
            }
          }
          attempt -= 1;
          continue;
        }
        lastErr = codedError('WAKE_LOCK_BUSY', 'WAKE.lock 被占用');
        if (attempt < maxAttempts) await this.sleep(this.lockRetryDelayMs);
      }
    }
    throw lastErr || codedError('WAKE_LOCK_BUSY', 'WAKE.lock 被占用');
  }

  async withLock(fn) {
    const lock = await this._acquireWakeLock();
    try {
      if (this.hooks && typeof this.hooks.beforeReadInLock === 'function') {
        this.hooks.beforeReadInLock();
      }
      return await fn();
    } finally {
      lock.release();
    }
  }

  _writeAtomic(text) {
    const dir = path.dirname(this.wakePath);
    const base = path.basename(this.wakePath);
    const tmpPath = path.join(dir, `.${base}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    const buf = Buffer.from(text, 'utf8');
    let fd = null;
    try {
      fd = fs.openSync(tmpPath, 'wx', 0o600);
      fs.writeSync(fd, buf, 0, buf.length, 0);
      try { fs.fsyncSync(fd); } catch (_) { /* 某些文件系统不支持 fsync */ }
      fs.closeSync(fd);
      fd = null;
      if (this.hooks && typeof this.hooks.beforeRename === 'function') {
        this.hooks.beforeRename(tmpPath, this.wakePath);
      }
      fs.renameSync(tmpPath, this.wakePath);
    } catch (e) {
      if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
      try { fs.unlinkSync(tmpPath); } catch (_) { /* ignore */ }
      throw codedError('RENAME_FAILED', `WAKE 写入失败（旧文件保留）: ${e && e.code ? e.code : 'UNKNOWN'}`);
    }
  }

  async modifyLine(spec) {
    const {
      lineNo,
      expectRaw,
      expectStatus,
      expectStatusRegex,
      expectStatusPrefix,
      newStatus,
      appendNote,
    } = spec;
    if (!Number.isInteger(lineNo) || lineNo < 1) throw codedError('BAD_ARGS', 'lineNo 非法');
    return this.withLock(async () => {
      const snap = this.read();
      const lines = splitLinesPreserve(snap.text);
      const entry = lines[lineNo - 1];
      if (!entry) throw codedError('LINE_CHANGED', '目标行不存在');
      if (expectRaw !== undefined && entry.raw !== expectRaw) {
        throw codedError('LINE_CHANGED', '目标行已被其他写者修改，放弃覆盖');
      }
      const parsed = parseLineObject(entry.raw, entry.eol, lineNo, []);
      if (!parsed.valid7) throw codedError('NOT_SEVEN_COLS', '目标行不是 7 列');
      const curStatus = parsed.status;
      if (expectStatus !== undefined && curStatus !== expectStatus) {
        throw codedError('STATUS_CHANGED', '目标行状态已变化，放弃覆盖');
      }
      if (expectStatusRegex && !expectStatusRegex.test(curStatus)) {
        throw codedError('STATUS_CHANGED', '目标行状态不匹配，放弃覆盖');
      }
      if (expectStatusPrefix && !curStatus.startsWith(expectStatusPrefix)) {
        throw codedError('STATUS_CHANGED', '目标行状态前缀不匹配，放弃覆盖');
      }
      const nextRaw = rebuildLine(entry.raw, newStatus, appendNote);
      if (nextRaw === entry.raw) {
        return { lineNo, before: entry.raw, after: nextRaw, changed: false };
      }
      const outLines = lines.slice();
      outLines[lineNo - 1] = { raw: nextRaw, eol: entry.eol };
      const newText = outLines.map((l) => l.raw + l.eol).join('');
      this._writeAtomic(newText);
      return { lineNo, before: entry.raw, after: nextRaw, changed: true };
    });
  }

  getLine(lineNo) {
    const snap = this.read();
    const lines = splitLinesPreserve(snap.text);
    const entry = lines[lineNo - 1];
    if (!entry) return null;
    return parseLineObject(entry.raw, entry.eol, lineNo, []);
  }

  async claimLine({ lineNo, expectRaw, owner, now }) {
    if (!owner || /[\s|]/.test(owner)) throw codedError('BAD_ARGS', 'owner 非法');
    const nowText = formatBeijing(now === undefined ? this.nowDate() : now);
    const newStatus = `派发中 ${owner} ${nowText}`;
    const res = await this.modifyLine({
      lineNo,
      expectRaw,
      expectStatus: '待接',
      newStatus,
    });
    // 删锁后重读确认
    const post = this.getLine(lineNo);
    return {
      ...res,
      claimedStatus: newStatus,
      post,
      confirmed: Boolean(post && post.valid7 && post.status === newStatus),
    };
  }

  async renewClaim({ lineNo, expectRaw, owner, now }) {
    const nowText = formatBeijing(now === undefined ? this.nowDate() : now);
    const newStatus = `派发中 ${owner} ${nowText}`;
    const ownerPattern = new RegExp(
      `^派发中\\s+${owner.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}$`
    );
    const res = await this.modifyLine({
      lineNo,
      expectRaw,
      expectStatusRegex: ownerPattern,
      newStatus,
    });
    const post = this.getLine(lineNo);
    return { ...res, claimedStatus: newStatus, post, confirmed: Boolean(post && post.valid7 && post.status === newStatus) };
  }

  async setClaimOutcome({ lineNo, expectRaw, owner, newStatus, appendNote }) {
    const ownerPattern = new RegExp(
      `^派发中\\s+${owner.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}$`
    );
    return this.modifyLine({
      lineNo,
      expectRaw,
      expectStatusRegex: ownerPattern,
      newStatus,
      appendNote,
    });
  }

  async recoverClaim({ lineNo, expectRaw, owner, newStatus, appendNote }) {
    return this.setClaimOutcome({ lineNo, expectRaw, owner, newStatus, appendNote });
  }
}

function isPidAliveDefault(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e && e.code === 'EPERM') return true;
    return false;
  }
}

/**
 * 单实例锁（同步）：独占创建 scheduler.lock；陈旧条件=超过 staleSec 且原 PID 不是活进程。
 * @returns {{acquired:boolean, token?:string, lockPath?:string, release?:function, reason?:string}}
 */
function acquireSchedulerLock(opts) {
  const lockPath = path.resolve(opts.lockPath);
  const owner = opts.owner || 'wake-scheduler';
  const now = toDate(opts.now || new Date());
  const staleSec = opts.staleSec === undefined ? 300 : Number(opts.staleSec);
  const isPidAlive = opts.isPidAlive || isPidAliveDefault;
  const fsOps = opts.fsOps || fs;
  const token = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({
    owner,
    pid: process.pid,
    token,
    createdAt: now.toISOString(),
    createdAtBeijing: formatBeijing(now),
  });

  function tryCreate() {
    let fd;
    try {
      fd = fsOps.openSync(lockPath, 'wx', 0o600);
      fsOps.writeSync(fd, payload, 0, 'utf8');
      fsOps.closeSync(fd);
      fd = null;
      return { acquired: true, lockPath, token, lockPathResolved: lockPath, release: () => releaseLock(lockPath, token, fsOps) };
    } catch (e) {
      if (fd !== undefined && fd !== null) { try { fsOps.closeSync(fd); } catch (_) { /* ignore */ } }
      if (!e || e.code !== 'EEXIST') {
        return { acquired: false, lockPath, token, reason: `LOCK_ERROR_${e && e.code ? e.code : 'UNKNOWN'}` };
      }
      return { acquired: false, lockPath, token, reason: 'EEXIST' };
    }
  }

  function releaseLock(p, t, ops) {
    try {
      const txt = ops.readFileSync(p, 'utf8');
      let parsed = null;
      try { parsed = JSON.parse(txt); } catch (_) { parsed = null; }
      if (!parsed || parsed.token === t) ops.unlinkSync(p);
    } catch (e) {
      if (!e || e.code !== 'ENOENT') { /* ignore release error */ }
    }
  }

  let res = tryCreate();
  if (res.acquired) return res;

  let existing = null;
  let existingText = '';
  try {
    existingText = fsOps.readFileSync(lockPath, 'utf8');
    existing = JSON.parse(existingText);
  } catch (_) {
    existing = null;
  }
  let ageMs = Infinity;
  try {
    const st = fsOps.statSync(lockPath);
    const created = existing && existing.createdAt ? new Date(existing.createdAt) : new Date(safeMtimeMs(st));
    ageMs = now.getTime() - created.getTime();
    if (Number.isNaN(ageMs)) ageMs = 0;
  } catch (_) {
    ageMs = Infinity;
  }
  const pid = existing && Number(existing.pid);
  const alive = pid ? isPidAlive(pid) : false;
  const stale = ageMs > staleSec * 1000 && !alive;
  if (stale) {
    try { fsOps.unlinkSync(lockPath); } catch (e) { if (!e || e.code !== 'ENOENT') return { acquired: false, lockPath, reason: 'STALE_REMOVE_FAILED' }; }
    res = tryCreate();
    if (res.acquired) return res;
  }
  return { acquired: false, lockPath, reason: alive ? 'OWNER_ALIVE' : 'LOCK_BUSY' };
}

module.exports = {
  WakeStore,
  parseBeijing,
  formatBeijing,
  beijingDay,
  splitLinesPreserve,
  splitColumnsRaw,
  unescapeField,
  escapeField,
  classifyTarget,
  parseLineObject,
  parseTextLines,
  rebuildLine,
  isTerminalStatus,
  parseOwnedClaim,
  parseRecoveryCount,
  acquireSchedulerLock,
  isPidAliveDefault,
  codedError,
};