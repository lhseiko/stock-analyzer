'use strict';
// 第127条：调度器 / 轮询宿主运行期 bug 台账（SQLite runtime_bug_ledger）
// 原则：自动钩子 best-effort（失败不抛）；手工登记/查询做输入校验；落库前脱敏，原始日志不入库。

const crypto = require('crypto');
const dbMod = require('./db');

const SOURCES = ['scheduler', 'secretary_daemon', 'watch_host', 'host_watchdog', 'manual'];
const COMPONENTS = ['entry', 'scheduler-v16', 'router', 'worker', 'secretary', 'reject-recovery', 'cosign-handoff', 'regenerate-08', 'secretary-trigger', 'daemon', 'watch', 'host_watchdog', 'manual'];
const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const STATUSES = ['open', 'triaged', 'fixing', 'fixed', 'verified', 'ignored'];
const REOPENABLE = new Set(['fixed', 'verified', 'ignored']);
const UPDATABLE = ['status', 'severity', 'summary', 'fix_ref', 'note'];
const LIMITS = { title: 200, summary: 1000, error_text: 2000, fix_ref: 300, note: 1000, event: 200 };
const MAX_RECENT = 10;
const MAX_EVIDENCE_BYTES = 16384;
let lastWarnAt = 0;

function nowIso() { return new Date().toISOString(); }
function sha256(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }
function str(v) { return v === null || v === undefined ? '' : String(v); }
function fail(code, error) { return { ok: false, code, error }; }
const PROD_ROOT = require('path').resolve(__dirname, '..');
function hookEnabled(root) {
  if (process.env.SA_RUNTIME_BUG_LEDGER === '0') return false;
  // 离线测试唯一接缝：SA_DB_PATH 已设时必须同时 SA_RUNTIME_BUG_LEDGER_TEST_ROOT=1
  if (process.env.SA_DB_PATH) return process.env.SA_RUNTIME_BUG_LEDGER_TEST_ROOT === '1';
  try { return require('path').resolve(String(root || '')) === PROD_ROOT; } catch (_) { return false; }
}
function warnThrottled(msg) {
  const t = Date.now();
  if (t - lastWarnAt < 60000) return;
  lastWarnAt = t;
  try { console.error('[runtime-bug-ledger] 写入降级：' + msg); } catch (_) {}
}

// 脱敏：去密钥/token/cookie/密码与绝对路径（落库、API、页面均不得泄漏）
function redactText(input) {
  let s = str(input);
  s = s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  s = s.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9._-]{8,}\b/gi, '[REDACTED]');
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  s = s.replace(/\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|pwd|authorization|cookie)\b\s*[:=]\s*["']?[^"'\s;,]+["']?/gi, (m, k) => String(m).split(/[:=]/)[0] + '=[REDACTED]');
  s = s.replace(/(?:^|\s)(?:Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi, ' Cookie: [REDACTED]');
  // 绝对路径（Windows 盘符 / UNC / 常见 POSIX 用户目录）
  s = s.replace(/\b[A-Za-z]:[\\/](?:[^\s"'`<>|]+[\\/]?)+/g, '<path>');
  s = s.replace(/\\\\(?:[^\s"'`<>|]+[\\/]?)+/g, '<path>');
  s = s.replace(/(?:^|[\s"'(=])\/(?:Users|home|root|tmp|var|opt|etc|private)\/[^\s"'`<>),;]+/g, (m) => (m.match(/^[\s"'(=]/) ? m[0] + '<path>' : '<path>'));
  // 末尾残留的盘符/临时目录片段
  s = s.replace(/(?:[A-Za-z]:\\|\\\\|(?:^|\s)\/)(?:AppData|Users|Temp|tmp)[^\s]*/gi, ' <path>');
  return s;
}

// 指纹标准化：在脱敏基础上再去时间戳/PID/易变数字，压缩空白
function normalizeError(input) {
  let s = redactText(input);
  s = s.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<ts>');
  s = s.replace(/\b\d{4}-\d{2}-\d{2}\b/g, '<date>');
  s = s.replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<time>');
  s = s.replace(/\b(pid|PID)\s*[=:]?\s*\d+\b/g, 'pid=<n>');
  s = s.replace(/\(pid\s+\d+\)/gi, '(pid <n>)');
  s = s.replace(/\b(?:tmp|temp)[-_]?[A-Za-z0-9._-]*[\\/][^\s]*/gi, '<path>');
  s = s.replace(/\d+/g, '<n>');
  return s.replace(/\s+/g, ' ').trim().slice(0, 2000);
}

function clip(v, max) {
  const s = redactText(v);
  return s.length > max ? s.slice(0, max) : s;
}

function requireEnum(name, val, allowed) {
  if (!allowed.includes(val)) return `${name} 非法，允许：${allowed.join('/')}`;
  return null;
}

function validatePayload(payload, opts) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const manual = opts && opts.manual === true;
  const auto = opts && opts.auto === true;
  const source = p.source === undefined || p.source === null || p.source === '' ? 'manual' : String(p.source);
  const component = p.component === undefined || p.component === null || p.component === '' ? 'manual' : String(p.component);
  let err = requireEnum('source', source, SOURCES) || requireEnum('component', component, COMPONENTS);
  if (err) return { error: err };
  const severity = p.severity === undefined || p.severity === null || p.severity === '' ? 'medium' : String(p.severity);
  err = requireEnum('severity', severity, SEVERITIES);
  if (err) return { error: err };
  const source0 = p.source === undefined || p.source === null || p.source === '' ? 'manual' : String(p.source);
  const effectiveManual = manual || (!auto && source0 === 'manual');
  const rawTitle = clip(p.title === undefined ? '' : String(p.title), LIMITS.title).trim();
  if (effectiveManual && !rawTitle) return { error: 'title 不能为空' };
  const event = clip(p.event === undefined ? '' : String(p.event), LIMITS.event).trim();
  const title = rawTitle || clip(`${source}/${component}:${event || 'error'}`, LIMITS.title).trim();
  if (!title) return { error: 'title 不能为空' };
  const summary = clip(p.summary === undefined ? '' : String(p.summary), LIMITS.summary);
  const errorText = clip(p.error_text !== undefined ? p.error_text : (p.error || ''), LIMITS.error_text);
  const fixRef = clip(p.fix_ref === undefined ? '' : String(p.fix_ref), LIMITS.fix_ref);
  const note = clip(p.note === undefined ? '' : String(p.note), LIMITS.note);
  if (p.error_text !== undefined && clip(p.error_text, LIMITS.error_text).length > LIMITS.error_text) { /* 截断而非拒绝（自动长日志） */ }
  // 手工传了枚举/超长关键字段做严格校验；截断类长文本只截断
  if (effectiveManual && p.event !== undefined && redactText(p.event).length > LIMITS.event) return { error: `event 超长（上限${LIMITS.event}）` };
  if (effectiveManual && p.title !== undefined && redactText(p.title).length > LIMITS.title) return { error: `title 超长（上限${LIMITS.title}）` };
  if (effectiveManual && p.summary !== undefined && redactText(p.summary).length > LIMITS.summary) return { error: `summary 超长（上限${LIMITS.summary}）` };
  if (effectiveManual && p.error_text !== undefined && redactText(p.error_text).length > LIMITS.error_text) return { error: `error_text 超长（上限${LIMITS.error_text}）` };
  if (effectiveManual && p.fix_ref !== undefined && redactText(p.fix_ref).length > LIMITS.fix_ref) return { error: `fix_ref 超长（上限${LIMITS.fix_ref}）` };
  if (effectiveManual && p.note !== undefined && redactText(p.note).length > LIMITS.note) return { error: `note 超长（上限${LIMITS.note}）` };
  if (p.method && effectiveManual && !p.title) return { error: 'title 不能为空' };

  let bugKey = p.bug_key !== undefined && p.bug_key !== null && p.bug_key !== '' ? String(p.bug_key).trim().toLowerCase() : '';
  if (bugKey && !/^[a-f0-9]{64}$/.test(bugKey)) return { error: 'bug_key 必须是 sha256 64 位十六进制' };
  const useManualFp = manual || (!auto && source === 'manual');
  if (!bugKey) {
    if (useManualFp) bugKey = sha256(title + component);
    else bugKey = sha256([source, component, event, normalizeError(errorText)].join('|'));
  }
  return { source, component, event, severity, title, summary, error_text: errorText, fix_ref: fixRef, note, bug_key: bugKey };
}

function parseEvidence(raw) {
  try {
    const o = raw ? JSON.parse(raw) : {};
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch (_) { return {}; }
}

function buildEvidence(next, isNew, existing, row, now) {
  const ev = isNew ? { first: { at: now, event: next.event, error: next.error_text.slice(0, 500) }, recent: [] } : (existing || {});
  if (isNew) {
    ev.recent.push({ at: now, event: next.event, error: next.error_text.slice(0, 300) });
  } else {
    if (!ev.first) ev.first = { at: row.first_seen_at || now, event: next.event, error: next.error_text.slice(0, 500) };
    if (!Array.isArray(ev.recent)) ev.recent = [];
    ev.recent.push({ at: now, event: next.event, error: next.error_text.slice(0, 300) });
  }
  const reopened = !isNew && REOPENABLE.has(row.status);
  if (reopened) {
    ev.reopened_from = row.status;
    ev.reopened_at = now;
    ev.reopen_count = Number(row.reopen_count || 0) + 1;
    ev.reopen_marker = `reopened_from:${row.status}`;
  }
  if (ev.recent.length > MAX_RECENT) ev.recent = ev.recent.slice(ev.recent.length - MAX_RECENT);
  let json = JSON.stringify(ev);
  while (Buffer.byteLength(json, 'utf8') > MAX_EVIDENCE_BYTES && ev.recent.length > 0) {
    ev.recent.shift();
    json = JSON.stringify(ev);
  }
  try {
    if (Buffer.byteLength(json, 'utf8') > MAX_EVIDENCE_BYTES) {
      ev.recent = [];
      delete ev.first;
      json = JSON.stringify(ev);
    }
  } catch (_) {}
  return { json, reopened };
}

// 自动钩子 / 手工登记统一入口。永不抛出；成功返回 {ok:true,id,created,reopened}
function recordBug(payload, opts) {
  try {
    const v = validatePayload(payload, opts || {});
    if (v.error) return fail('VALIDATION', v.error);
    const conn = dbMod.getLedgerDb();
    const now = nowIso();
    const row = conn.prepare('SELECT * FROM runtime_bug_ledger WHERE bug_key = ?').get(v.bug_key);
    if (!row) {
      const ev = buildEvidence(v, true, null, null, now);
      const info = conn.prepare(`INSERT INTO runtime_bug_ledger
        (bug_key, source, component, event, severity, title, summary, error_text, evidence_json, status,
         occurrence_count, reopen_count, first_seen_at, last_seen_at, last_reopened_at, created_at, updated_at, fix_ref, note)
        VALUES (?,?,?,?,?,?,?,?,?,'open',1,0,?,?,NULL,?,?,?,?)`).run(
        v.bug_key, v.source, v.component, v.event, v.severity, v.title, v.summary, v.error_text, ev.json,
        now, now, now, now, v.fix_ref, v.note
      );
      return { ok: true, id: Number(info.lastInsertRowid), created: true, reopened: false };
    }
    const existing = parseEvidence(row.evidence_json);
    const ev = buildEvidence(v, false, existing, row, now);
    const reopened = ev.reopened;
    const newStatus = reopened ? 'open' : row.status;
    const newReopen = reopened ? Number(row.reopen_count || 0) + 1 : Number(row.reopen_count || 0);
    const lastReopened = reopened ? now : row.last_reopened_at;
    const fixRef = v.fix_ref || row.fix_ref || '';
    const note = v.note || row.note || '';
    const summary = v.summary || row.summary || '';
    const errText = v.error_text || row.error_text || '';
    conn.prepare(`UPDATE runtime_bug_ledger SET
      severity=?, title=?, summary=?, error_text=?, evidence_json=?, status=?,
      occurrence_count=occurrence_count+1, reopen_count=?, last_seen_at=?, last_reopened_at=?, updated_at=?,
      fix_ref=?, note=? WHERE id=?`).run(
      v.severity, v.title, summary, errText, ev.json, newStatus,
      newReopen, now, lastReopened, now, fixRef, note, row.id
    );
    return { ok: true, id: Number(row.id), created: false, reopened };
  } catch (e) {
    warnThrottled(e && e.message ? e.message : String(e));
    return fail('DB', e && e.message ? e.message : String(e));
  }
}

function updateBug(id, patch) {
  try {
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) return fail('VALIDATION', 'id 非法');
    const p = patch && typeof patch === 'object' ? patch : {};
    for (const k of Object.keys(p)) {
      if (!UPDATABLE.includes(k)) return fail('VALIDATION', `不允许修改字段：${k}`);
    }
    const sets = [];
    const vals = [];
    if (p.status !== undefined) {
      const e = requireEnum('status', String(p.status), STATUSES);
      if (e) return fail('VALIDATION', e);
      sets.push('status=?'); vals.push(String(p.status));
    }
    if (p.severity !== undefined) {
      const e = requireEnum('severity', String(p.severity), SEVERITIES);
      if (e) return fail('VALIDATION', e);
      sets.push('severity=?'); vals.push(String(p.severity));
    }
    if (p.summary !== undefined) {
      if (redactText(p.summary).length > LIMITS.summary) return fail('VALIDATION', `summary 超长（上限${LIMITS.summary}）`);
      sets.push('summary=?'); vals.push(clip(p.summary, LIMITS.summary));
    }
    if (p.fix_ref !== undefined) {
      if (redactText(p.fix_ref).length > LIMITS.fix_ref) return fail('VALIDATION', `fix_ref 超长（上限${LIMITS.fix_ref}）`);
      sets.push('fix_ref=?'); vals.push(clip(p.fix_ref, LIMITS.fix_ref));
    }
    if (p.note !== undefined) {
      if (redactText(p.note).length > LIMITS.note) return fail('VALIDATION', `note 超长（上限${LIMITS.note}）`);
      sets.push('note=?'); vals.push(clip(p.note, LIMITS.note));
    }
    if (!sets.length) return fail('VALIDATION', '没有可更新字段');
    const conn = dbMod.getLedgerDb();
    const row = conn.prepare('SELECT * FROM runtime_bug_ledger WHERE id=?').get(n);
    if (!row) return fail('NOT_FOUND', '记录不存在');
    sets.push('updated_at=?'); vals.push(nowIso());
    vals.push(n);
    conn.prepare(`UPDATE runtime_bug_ledger SET ${sets.join(', ')} WHERE id=?`).run(...vals);
    return { ok: true, id: n, bug: mapRow(conn.prepare('SELECT * FROM runtime_bug_ledger WHERE id=?').get(n)) };
  } catch (e) {
    return fail('DB', e && e.message ? e.message : String(e));
  }
}

function mapRow(r) {
  if (!r) return null;
  const out = { ...r };
  out.evidence = parseEvidence(r.evidence_json);
  delete out.evidence_json;
  return out;
}

function getBugStats() {
  const conn = dbMod.getLedgerDb();
  const by = (col) => {
    const o = {};
    for (const r of conn.prepare(`SELECT ${col} AS k, COUNT(*) AS n FROM runtime_bug_ledger GROUP BY ${col}`).all()) o[r.k] = Number(r.n);
    return o;
  };
  const total = Number(conn.prepare('SELECT COUNT(*) AS n FROM runtime_bug_ledger').get().n || 0);
  const by_status = by('status');
  const by_source = by('source');
  const by_severity = by('severity');
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const last24h = Number(conn.prepare('SELECT COUNT(*) AS n FROM runtime_bug_ledger WHERE first_seen_at >= ?').get(since).n || 0);
  const reopened = Number(conn.prepare('SELECT COALESCE(SUM(reopen_count),0) AS n FROM runtime_bug_ledger').get().n || 0);
  return {
    total, open: by_status.open || 0, triaged: by_status.triaged || 0, fixing: by_status.fixing || 0,
    fixed: by_status.fixed || 0, verified: by_status.verified || 0, ignored: by_status.ignored || 0,
    reopened_total: reopened, last_24h_new: last24h,
    window: { hours: 24, basis: 'first_seen_at', since },
    by_status, by_source, by_severity,
  };
}

function intArg(v, def, min, max, name) {
  if (v === undefined || v === null || v === '') return { val: def };
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || (max !== undefined && n > max)) return { error: `${name} 非法` };
  return { val: n };
}

function listBugs(filters) {
  const f = filters && typeof filters === 'object' ? filters : {};
  for (const [k, allowed] of [['source', SOURCES], ['status', STATUSES], ['severity', SEVERITIES]]) {
    if (f[k] !== undefined && f[k] !== null && f[k] !== '') {
      const e = requireEnum(k, String(f[k]), allowed);
      if (e) return fail('VALIDATION', e);
    }
  }
  const lim = intArg(f.limit, 50, 1, 200, 'limit');
  if (lim.error) return fail('VALIDATION', lim.error);
  const off = intArg(f.offset, 0, 0, undefined, 'offset');
  if (off.error) return fail('VALIDATION', off.error);
  const where = [];
  const vals = [];
  for (const k of ['source', 'status', 'severity']) {
    if (f[k] !== undefined && f[k] !== null && f[k] !== '') { where.push(`${k} = ?`); vals.push(String(f[k])); }
  }
  if (f.since !== undefined && f.since !== null && f.since !== '') {
    const t = Date.parse(String(f.since));
    if (Number.isNaN(t)) return fail('VALIDATION', 'since 不是合法时间');
    where.push('last_seen_at >= ?'); vals.push(new Date(t).toISOString());
  }
  if (f.q !== undefined && f.q !== null && String(f.q).trim() !== '') {
    const kw = '%' + String(f.q).trim().slice(0, 100) + '%';
    where.push('(title LIKE ? OR summary LIKE ? OR error_text LIKE ? OR event LIKE ? OR fix_ref LIKE ? OR note LIKE ? OR component LIKE ?)');
    vals.push(kw, kw, kw, kw, kw, kw, kw);
  }
  const wSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const conn = dbMod.getLedgerDb();
  const total = Number(conn.prepare('SELECT COUNT(*) AS n FROM runtime_bug_ledger' + wSql).get(...vals).n || 0);
  const rows = conn.prepare(`SELECT * FROM runtime_bug_ledger${wSql} ORDER BY last_seen_at DESC, id DESC LIMIT ? OFFSET ?`).all(...vals, lim.val, off.val).map(mapRow);
  return { ok: true, rows, total, limit: lim.val, offset: off.val, stats: getBugStats() };
}

// 自动钩子辅助：从 outboxDir（<root>/dialogue/<item>/outbox）反推项目根
function rootFromOutboxDir(outboxDir) {
  try { return require('path').resolve(String(outboxDir), '..', '..', '..'); } catch (_) { return ''; }
}

// 将 failures.jsonl 风格记录转成台账自动登记；仅真实项目根或显式测试接缝生效
function recordFailureHook(rec, meta) {
  try {
    const m = meta || {};
    const r = rec && typeof rec === 'object' ? rec : { error: String(rec || '') };
    const event = String(r.stage || r.type || r.kind || r.error_class || m.event || 'failure').slice(0, 200);
    const errText = r.error !== undefined ? String(r.error) : (r.message !== undefined ? String(r.message) : JSON.stringify(r).slice(0, 500));
    return recordBug({
      source: m.source || 'scheduler', component: m.component || 'router', event,
      severity: m.severity || 'high', title: m.title || `${m.component || 'router'}:${event}`,
      summary: r.error_class ? `error_class=${r.error_class}` : '', error_text: errText,
    }, { auto: true });
  } catch (e) { return fail('DB', e && e.message ? e.message : String(e)); }
}

module.exports = {
  SOURCES, COMPONENTS, SEVERITIES, STATUSES, LIMITS,
  redactText, normalizeError, validatePayload,
  recordBug, updateBug, listBugs, getBugStats,
  rootFromOutboxDir, recordFailureHook, hookEnabled,
};