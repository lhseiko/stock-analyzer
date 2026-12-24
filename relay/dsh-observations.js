'use strict';
// relay/dsh-observations.js — 114: best-effort, read-only observations of a dsh CLI session.
// Never changes the CLI result, argv, timeout, budget, audit or usage. No session text is persisted.
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');

const UNAVAILABLE = '不可得';
const BASIS = 'completed_steps_with_assistant_message_only';
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const DEFAULT_SESSION_ROOT = path.join(os.homedir(), '.dsh', 'sessions');
const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const MAX_SESSION_DIRS = 100;

function isNum(v) { return typeof v === 'number' && Number.isFinite(v); }
function round4(v) { return Math.round(v * 10000) / 10000; }

function localStamp(d) {
  const x = d instanceof Date ? d : new Date(d == null ? Date.now() : d);
  const p = (n) => String(n).padStart(2, '0');
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())} ${p(x.getHours())}:${p(x.getMinutes())}:${p(x.getSeconds())}`;
}

// DSH stores sessions under a slug derived from cwd (e.g. D:\stock analyzer\stock-analyzer
// -> --D-stock~0020analyzer-stock-analyzer--). We also resolve the directory
// case-insensitively because Windows paths preserve casing inconsistently.
function sessionDirName(cwd) {
  const p = path.resolve(String(cwd || ''))
    .replace(/:/g, '')
    .replace(/[\\/]+/g, '-')
    .replace(/ /g, '~0020');
  return '--' + p + '--';
}

function resolveSessionGroup(sessionRoot, cwd) {
  const root = sessionRoot || DEFAULT_SESSION_ROOT;
  const wanted = sessionDirName(cwd);
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return null; }
  const exact = entries.find((e) => e.isDirectory() && e.name === wanted);
  if (exact) return path.join(root, exact.name);
  const ci = entries.find((e) => e.isDirectory() && e.name.toLowerCase() === wanted.toLowerCase());
  return ci ? path.join(root, ci.name) : null;
}

function findZstdFrames(buf) {
  const pos = [];
  let at = 0;
  while (at <= buf.length - 4) {
    const i = buf.indexOf(MAGIC, at);
    if (i < 0) break;
    pos.push(i);
    at = i + 4;
  }
  return pos;
}

// Parse only DSH's JSONL frame stream. We deliberately do not surface any field
// from prompts/reasoning/tool output: the summary function never reads those fields.
function decodeFrames(buf) {
  if (typeof zlib.zstdDecompressSync !== 'function') return { ok: false, error: 'zstd_unavailable' };
  const pos = findZstdFrames(buf);
  if (!pos.length) return { ok: false, error: 'zstd_frames_missing' };
  const records = [];
  for (let i = 0; i < pos.length; i++) {
    const slice = buf.subarray(pos[i], i + 1 < pos.length ? pos[i + 1] : buf.length);
    let text;
    try { text = zlib.zstdDecompressSync(slice).toString('utf8'); }
    catch (_) { return { ok: false, error: 'zstd_decompress_failed' }; }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch (_) { return { ok: false, error: 'session_json_invalid' }; }
      records.push(obj);
    }
  }
  return { ok: true, records, frames: pos.length };
}

function getSessionMeta(records) {
  const s = records.find((r) => r && r.type === 'session');
  if (!s) return null;
  return { id: s.id || null, createdAt: s.createdAt, cwd: s.cwd || null };
}

// Locate by cwd + the first session record's createdAt inside the actual call window.
// Session mtime can be earlier than endedAt (111: about 4.56s), so mtime is not used as a filter.
function findSessionCandidates(options) {
  const o = options || {};
  const cwd = o.cwd;
  const startedAt = Number(o.startedAt);
  const endedAt = Number(o.endedAt);
  if (!cwd || !Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt) {
    return { ok: false, error: 'invalid_window' };
  }
  let group;
  try { group = resolveSessionGroup(o.sessionRoot, cwd); } catch (_) { return { ok: false, error: 'session_group_unreadable' }; }
  if (!group) return { ok: false, error: 'session_group_missing' };
  let entries;
  try { entries = fs.readdirSync(group, { withFileTypes: true }); } catch (_) { return { ok: false, error: 'session_group_unreadable' }; }
  const dirs = entries.filter((e) => e.isDirectory())
    .map((e) => { let m = 0; try { m = fs.statSync(path.join(group, e.name)).mtimeMs; } catch (_) {} return { name: e.name, m }; })
    .sort((a, b) => b.m - a.m).slice(0, MAX_SESSION_DIRS);
  const candidates = [];
  let sawSessionFile = false;
  let headerError = false;
  let decodeError = null;
  for (const d of dirs) {
    const folder = path.join(group, d.name);
    let names = [];
    try { names = fs.readdirSync(folder).filter((n) => /\.jsonl\.zstd$/i.test(n)); } catch (_) { continue; }
    if (!names.length) continue;
    const fname = names.find((n) => /^session\.v\d+\.jsonl\.zstd$/i.test(n)) || names.sort()[0];
    const file = path.join(folder, fname);
    let buf;
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > MAX_SESSION_BYTES) { headerError = true; continue; }
      buf = fs.readFileSync(file);
      sawSessionFile = true;
    } catch (_) { headerError = true; continue; }
    const dec = decodeFrames(buf);
    if (!dec.ok) { headerError = true; decodeError = dec.error; continue; }
    const meta = getSessionMeta(dec.records);
    if (!meta || !isNum(meta.createdAt) || !meta.cwd) { headerError = true; decodeError = decodeError || 'session_header_invalid'; continue; }
    const sameCwd = path.resolve(String(meta.cwd)).toLowerCase() === path.resolve(String(cwd)).toLowerCase();
    if (!sameCwd) continue;
    if (meta.createdAt < startedAt || meta.createdAt > endedAt) continue;
    candidates.push({ file, ref: d.name, records: dec.records, frames: dec.frames, meta });
  }
  if (candidates.length === 1) return { ok: true, candidate: candidates[0] };
  if (candidates.length > 1) return { ok: false, error: 'ambiguous_session_candidates' };
  if (headerError) return { ok: false, error: decodeError || (sawSessionFile ? 'session_header_unreadable' : 'session_file_missing') };
  return { ok: false, error: 'no_session_in_window' };
}

function summarizeDshRecords(records, options) {
  const endedAt = Number(options && options.endedAt);
  const stepStarts = new Map();
  const stepEnds = new Map();
  const assistants = new Map();
  let retryEvents = 0;
  let retryWaitMs = 0;
  let provider = UNAVAILABLE;
  let model = UNAVAILABLE;
  for (const r of records || []) {
    if (!r || typeof r !== 'object') continue;
    const d = r.data || {};
    const key = String(d.turn) + ':' + String(d.step);
    if (r.type === 'step/start') {
      if (!stepStarts.has(key) || isNum(r.time)) stepStarts.set(key, r.time);
    } else if (r.type === 'step/end') {
      if (!stepEnds.has(key) || isNum(r.time)) stepEnds.set(key, r.time);
    } else if (r.type === 'assistant/message') {
      assistants.set(key, { time: r.time, usage: d.usage || null });
    } else if (r.type === 'llm/retry') {
      retryEvents++;
      if (isNum(d.delayMs)) retryWaitMs += d.delayMs;
    } else if (r.type === 'request/context') {
      if (typeof d.provider === 'string' && d.provider) provider = d.provider;
      if (typeof d.model === 'string' && d.model) model = d.model;
    }
  }
  const startedKeys = Array.from(stepStarts.keys());
  const endedKeys = Array.from(stepEnds.keys());
  let pairedSteps = 0;
  let modelWaitMs = 0;
  let toolWallMs = 0;
  for (const key of endedKeys) {
    if (!stepStarts.has(key) || !assistants.has(key)) continue;
    const a = assistants.get(key);
    const start = stepStarts.get(key);
    const end = stepEnds.get(key);
    if (!isNum(a.time) || !isNum(start) || !isNum(end)) continue;
    pairedSteps++;
    modelWaitMs += Math.max(0, a.time - start);
    toolWallMs += Math.max(0, end - a.time);
  }
  let usageCovered = 0;
  let usageMissing = 0;
  let outputTokens = 0;
  let lastUsage = null;
  let lastAssistantTime = -Infinity;
  for (const a of assistants.values()) {
    if (isNum(a.time) && a.time > lastAssistantTime) { lastAssistantTime = a.time; lastUsage = a.usage; }
    if (a.usage && isNum(a.usage.outputTokens)) { usageCovered++; outputTokens += a.usage.outputTokens; }
    else usageMissing++;
  }
  let lastStartKey = null;
  let lastStartTime = -Infinity;
  for (const [key, t] of stepStarts.entries()) if (isNum(t) && t > lastStartTime) { lastStartTime = t; lastStartKey = key; }
  const lastStepHasAssistant = lastStartKey !== null && assistants.has(lastStartKey);
  let cutoffMs = 0;
  if (!lastStepHasAssistant && lastStartKey !== null && Number.isFinite(endedAt)) cutoffMs = Math.max(0, endedAt - lastStartTime);
  let lastStepStartedAt = null;
  if (lastStartKey !== null && isNum(lastStartTime)) lastStepStartedAt = new Date(lastStartTime).toISOString();
  const missingCompletedUsage = endedKeys.filter((k) => {
    const a = assistants.get(k);
    return !(a && a.usage && isNum(a.usage.outputTokens));
  }).length;
  const usageMissingSteps = Math.max(usageMissing, missingCompletedUsage);
  const status = (usageMissingSteps > 0 || (usageCovered === 0 && startedKeys.length > 0)) ? 'partial' : 'ok';
  const finalTotal = lastUsage && isNum(lastUsage.totalTokens) ? lastUsage.totalTokens : UNAVAILABLE;
  const finalCache = lastUsage && isNum(lastUsage.cacheReadTokens) ? lastUsage.cacheReadTokens : UNAVAILABLE;
  return {
    steps_started: startedKeys.length,
    steps_completed: endedKeys.length,
    output_tokens: usageCovered > 0 ? outputTokens : UNAVAILABLE,
    paired_steps: pairedSteps,
    model_wait_ms: pairedSteps > 0 ? Math.round(modelWaitMs) : UNAVAILABLE,
    model_wait_basis: BASIS,
    model_wait_coverage: startedKeys.length > 0 ? round4(pairedSteps / startedKeys.length) : UNAVAILABLE,
    tool_wall_ms: pairedSteps > 0 ? Math.round(toolWallMs) : UNAVAILABLE,
    cutoff_ms: cutoffMs,
    provider,
    model,
    status,
    error: status === 'partial' ? 'usage_missing_on_some_assistant_messages' : null,
    unpaired_steps: startedKeys.filter((k) => !(stepEnds.has(k) && assistants.has(k))).length,
    retry_events: retryEvents,
    retry_wait_ms: retryEvents > 0 ? Math.round(retryWaitMs) : 0,
    usage_steps_covered: usageCovered,
    usage_steps_missing: usageMissingSteps,
    final_total_tokens: finalTotal,
    final_cache_read_tokens: finalCache,
    last_step_started_at: lastStepStartedAt
  };
}

function emptyRecord(o) {
  return {
    ts: localStamp(o && o.now),
    agent: 'dsh',
    call_id: (o && o.callId) || UNAVAILABLE,
    session_found: false,
    session_ref: null,
    steps_started: UNAVAILABLE,
    steps_completed: UNAVAILABLE,
    output_tokens: UNAVAILABLE,
    paired_steps: UNAVAILABLE,
    model_wait_ms: UNAVAILABLE,
    model_wait_basis: BASIS,
    model_wait_coverage: UNAVAILABLE,
    tool_wall_ms: UNAVAILABLE,
    cutoff_ms: UNAVAILABLE,
    provider: UNAVAILABLE,
    model: UNAVAILABLE,
    status: 'unavailable',
    error: 'no_session',
    unpaired_steps: UNAVAILABLE,
    retry_events: UNAVAILABLE,
    retry_wait_ms: UNAVAILABLE,
    usage_steps_covered: UNAVAILABLE,
    usage_steps_missing: UNAVAILABLE,
    final_total_tokens: UNAVAILABLE,
    final_cache_read_tokens: UNAVAILABLE,
    last_step_started_at: null
  };
}

// Try to observe one dsh call. Always resolves (never throws); a failure is
// reported as a record with status unavailable/error and does not affect the caller.
function observeDshCall(options) {
  const o = options || {};
  let record = emptyRecord(o);
  try {
    if (!o.cwd) { record.error = 'invalid_window'; }
    else {
      const found = findSessionCandidates({ cwd: o.cwd, startedAt: o.startedAt, endedAt: o.endedAt, sessionRoot: o.sessionRoot });
      if (!found.ok) {
        record.error = found.error || 'no_session';
      } else {
        const c = found.candidate;
        const s = summarizeDshRecords(c.records, { endedAt: o.endedAt });
        record = Object.assign(record, s, {
          session_found: true,
          session_ref: c.ref,
          last_step_started_at: s.last_step_started_at
        });
      }
    }
  } catch (_) {
    record = emptyRecord(o);
    record.status = 'error';
    record.error = 'observation_internal_error';
  }
  try {
    if (!o.outboxDir) return { ok: false, error: 'missing_outbox', record };
    fs.appendFileSync(path.join(o.outboxDir, 'dsh-observations.jsonl'), JSON.stringify(record) + '\n', 'utf8');
    return { ok: true, record };
  } catch (_) {
    return { ok: false, error: 'observation_write_failed', record };
  }
}

module.exports = {
  UNAVAILABLE, BASIS, DEFAULT_SESSION_ROOT, MAGIC,
  sessionDirName, resolveSessionGroup, decodeFrames, getSessionMeta,
  findSessionCandidates, summarizeDshRecords, observeDshCall
};
