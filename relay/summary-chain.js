'use strict';
// relay/summary-chain.js — 第121条 07 v16 §二M8：05-汇总.md 12 字段段头、supersedes 唯一 head 链、
// 历史段只读解析、--resolve-summary-conflict append-only 人工出口。
const fs = require('fs');
const path = require('path');
const { sha256, writeAtomic, nowIso } = require('./audit');

const BEGIN = '<!-- relay-summary-segment-begin -->';
const END = '<!-- relay-summary-segment-end -->';
const HEADER_FIELDS = [
  '状态', '汇总段序号', 'task_no', 'chain_id', 'segment_id',
  '对07版本', '13-任务卡版本', 'wake_id', 'round',
  '段body_sha256', 'supersedes', '生成时间'
];
const V6_MARKERS = ['段body_sha256', '汇总段序号', 'supersedes'];

function canonicalBody(text) {
  return String(text == null ? '' : text).replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
}
function bodyHash(text) { return sha256(Buffer.from(canonicalBody(text), 'utf8')); }
function fileSha(file) { return fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null; }
function readJson(file, fallback) {
  try { if (!fs.existsSync(file)) return fallback; return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function safeWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify(obj, null, 2) + '\n');
}
function auditLog(projectRoot, event, data) {
  try {
    const f = path.join(projectRoot, 'dialogue', '.scheduler', 'secretary-audit.jsonl');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, JSON.stringify(Object.assign({ at: nowIso(), event }, data || {})) + '\n');
  } catch (_) {}
}
function resolutionFile(itemDir) { return path.join(itemDir, 'outbox', 'summary-conflict-resolution.json'); }

function buildSummarySegment(input) {
  const i = input || {};
  const body = canonicalBody(i.body || '');
  const bSha = bodyHash(body);
  const segId = i.segment_id || ('seg-' + bSha.slice(0, 16));
  const header = [
    BEGIN,
    `状态=${i.status || '当前有效'}`,
    `汇总段序号=${i.seq}`,
    `task_no=${i.task_no}`,
    `chain_id=${i.chain_id}`,
    `segment_id=${segId}`,
    `对07版本=v${i.version07}+${i.sha07}`,
    `13-任务卡版本=v${i.version13}`,
    `wake_id=${i.wake_id}`,
    `round=r${i.round}`,
    `段body_sha256=${bSha}`,
    `supersedes=${i.supersedes || 'ROOT'}`,
    `生成时间=${i.at || nowIso()}`,
    '---'
  ].join('\n');
  return header + '\n' + body + '\n' + END + '\n';
}

function splitSegments(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const segments = [];
  const legacy = [];
  let cur = null;
  let buffer = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line === BEGIN) {
      if (cur) { cur.raw = buffer.join('\n'); cur.unclosed = true; segments.push(cur); }
      cur = { headerLines: [], bodyLines: [], startLine: idx + 1 };
      buffer = [line];
      continue;
    }
    if (line === END) {
      buffer.push(line);
      if (!cur) { legacy.push({ line: idx + 1, text: line }); continue; }
      cur.raw = buffer.join('\n');
      segments.push(cur);
      cur = null;
      buffer = [];
      continue;
    }
    if (cur) {
      buffer.push(line);
      if (!cur.inBody && line === '---') { cur.inBody = true; continue; }
      if (cur.inBody) cur.bodyLines.push(line);
      else cur.headerLines.push(line);
    } else {
      legacy.push({ line: idx + 1, text: line });
    }
  }
  if (cur) { cur.raw = buffer.join('\n'); cur.unclosed = true; segments.push(cur); }
  return { segments, legacy };
}

function parseHeader(headerLines) {
  const map = {};
  for (const line of headerLines) {
    const m = /^([^=]+)=(.*)$/.exec(line);
    if (!m) continue;
    const k = m[1].trim();
    if (Object.prototype.hasOwnProperty.call(map, k)) return { ok: false, error: 'duplicate_header_field', field: k };
    map[k] = m[2].trim();
  }
  for (const f of HEADER_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(map, f) || map[f] === '') return { ok: false, error: 'missing_header_field', field: f };
  }
  if (!['当前有效', '历史'].includes(map['状态'])) return { ok: false, error: 'invalid_status' };
  if (!/^[1-9]\d*$/.test(map['汇总段序号'])) return { ok: false, error: 'invalid_seq' };
  if (map.segment_id === 'ROOT') return { ok: false, error: 'invalid_segment_id' };
  const v07 = /^v(\d+)\+([0-9a-f]{64})$/.exec(map['对07版本']);
  if (!v07) return { ok: false, error: 'invalid_07_ref' };
  const v13 = /^v(\d+)$/.exec(map['13-任务卡版本']);
  if (!v13) return { ok: false, error: 'invalid_13_ref' };
  if (!/^r[1-9]\d*$/.test(map.round)) return { ok: false, error: 'invalid_round' };
  if (Number.isNaN(Date.parse(map['生成时间'].replace(' ', 'T')))) return { ok: false, error: 'invalid_timestamp' };
  return {
    ok: true,
    header: map,
    seq: Number(map['汇总段序号']),
    version07: Number(v07[1]),
    sha07: v07[2],
    version13: Number(v13[1]),
    round: Number(map.round.slice(1))
  };
}

function getResolutions(itemDir, fileHash) {
  const doc = readJson(resolutionFile(itemDir), null);
  const list = Array.isArray(doc) ? doc : (doc && Array.isArray(doc.history) ? doc.history : []);
  return list.filter((r) => r && r.kind === 'resolution' && r['05_file_hash'] === fileHash);
}

function parseSummaryFile(opts) {
  const o = opts || {};
  const file = o.file || (o.itemDir ? path.join(o.itemDir, '05-汇总.md') : null);
  if (!file || !fs.existsSync(file)) return { ok: false, error: 'summary_active_conflict', reason: 'file_missing', candidates: [], history: [] };
  const text = fs.readFileSync(file, 'utf8');
  const fileHash = sha256(fs.readFileSync(file));
  const { segments, legacy } = splitSegments(text);
  const parsed = [];
  const byId = new Map();
  const history = legacy.map((x) => ({ kind: 'legacy', line: x.line, text: x.text }));

  for (const seg of segments) {
    if (seg.unclosed) return { ok: false, error: 'summary_active_conflict', reason: 'truncated_segment', file_hash: fileHash, candidates: [], history };
    const rawHead = seg.headerLines.join('\n');
    const hasV6 = V6_MARKERS.some((k) => rawHead.includes(k));
    const h = parseHeader(seg.headerLines);
    if (!h.ok) {
      // 无 v6+ 特征的纯叙述段按 legacy 忽略；有 v6+ 特征则整份 fail-closed
      if (!hasV6) { history.push({ kind: 'legacy', line: seg.startLine, raw: seg.raw }); continue; }
      return { ok: false, error: 'summary_active_conflict', reason: h.error, field: h.field || null, line: seg.startLine, file_hash: fileHash, candidates: [], history };
    }
    const body = canonicalBody(seg.bodyLines.join('\n'));
    const actualBodySha = bodyHash(body);
    if (actualBodySha !== h.header['段body_sha256']) {
      return { ok: false, error: 'summary_active_conflict', reason: 'body_sha256_mismatch', line: seg.startLine, file_hash: fileHash, candidates: [], history };
    }
    if (byId.has(h.header.segment_id)) {
      return { ok: false, error: 'summary_active_conflict', reason: 'duplicate_segment_id', segment_id: h.header.segment_id, file_hash: fileHash, candidates: [], history };
    }
    const rec = Object.assign({ line: seg.startLine, body, body_sha256: actualBodySha, raw: seg.raw }, h);
    parsed.push(rec);
    byId.set(rec.header.segment_id, rec);
  }

  const supersededBy = new Map();
  for (const rec of parsed) {
    const sup = rec.header.supersedes;
    if (sup !== 'ROOT') {
      if (!byId.has(sup)) {
        return { ok: false, error: 'summary_active_conflict', reason: 'broken_supersedes_chain', segment_id: rec.header.segment_id, missing: sup, file_hash: fileHash, candidates: [], history };
      }
      if (supersededBy.has(sup)) {
        return { ok: false, error: 'summary_active_conflict', reason: 'forked_chain', segment_id: sup, file_hash: fileHash, candidates: [], history };
      }
      supersededBy.set(sup, rec.header.segment_id);
    }
  }

  let candidates = parsed.filter((r) => r.header['状态'] === '当前有效' && !supersededBy.has(r.header.segment_id));
  // 人工解决记录仅对当前 05 文件 hash 且 keep_body_sha256 仍一致时生效
  const resolutions = getResolutions(o.itemDir, fileHash);
  let activeResolution = null;
  if (resolutions.length) {
    const last = resolutions[resolutions.length - 1];
    const keep = byId.get(last.keep_segment);
    if (keep && keep.body_sha256 === last.keep_body_sha256) {
      activeResolution = last;
      candidates = [keep];
    }
  }

  if (candidates.length !== 1) {
    return {
      ok: false, error: 'summary_active_conflict',
      reason: candidates.length === 0 ? 'no_active_head' : 'multiple_active_heads',
      candidates: candidates.map((r) => r.header.segment_id),
      segments: parsed.map((r) => ({ segment_id: r.header.segment_id, body_sha256: r.body_sha256, seq: r.seq, status: r.header['状态'], version07: r.version07, sha07: r.sha07, version13: r.version13 })),
      file_hash: fileHash, history
    };
  }

  let head = candidates[0];
  // 沿 supersedes 回溯 ROOT：序号严格 +1、无环、task_no/chain_id 一致、wake/round 单调
  const chain = [];
  const seen = new Set();
  let cur = head;
  while (cur) {
    if (seen.has(cur.header.segment_id)) return { ok: false, error: 'summary_active_conflict', reason: 'cycle', file_hash: fileHash, candidates: [head.header.segment_id], history };
    seen.add(cur.header.segment_id);
    chain.push(cur);
    const sup = cur.header.supersedes;
    if (sup === 'ROOT') break;
    cur = byId.get(sup);
  }
  chain.reverse();
  for (let i = 1; i < chain.length; i++) {
    const prev = chain[i - 1], next = chain[i];
    if (next.seq !== prev.seq + 1) return { ok: false, error: 'summary_active_conflict', reason: 'seq_gap', file_hash: fileHash, candidates: [head.header.segment_id], history };
    if (next.header.task_no !== prev.header.task_no || next.header.chain_id !== prev.header.chain_id) {
      return { ok: false, error: 'summary_active_conflict', reason: 'chain_identity_mismatch', file_hash: fileHash, candidates: [head.header.segment_id], history };
    }
    if (next.round < prev.round) return { ok: false, error: 'summary_active_conflict', reason: 'round_not_monotonic', file_hash: fileHash, candidates: [head.header.segment_id], history };
  }
  for (const rec of parsed) {
    if (o.task_no && rec.header.task_no !== String(o.task_no)) return { ok: false, error: 'summary_active_conflict', reason: 'task_no_mismatch', file_hash: fileHash, candidates: [], history };
    if (o.chain_id && rec.header.chain_id !== o.chain_id) return { ok: false, error: 'summary_active_conflict', reason: 'chain_id_mismatch', file_hash: fileHash, candidates: [], history };
  }

  // 引用版本核对：不符自动降历史并 fail-closed summary_ref_mismatch
  if (o.current07Hash && head.sha07 !== o.current07Hash) {
    auditLog(o.projectRoot, 'stale-summary', { segment_id: head.header.segment_id, expected_07: o.current07Hash, actual_07: head.sha07 });
    return { ok: false, error: 'summary_ref_mismatch', reason: '07_hash_mismatch', head: head.header.segment_id, candidates: [head.header.segment_id], file_hash: fileHash, history };
  }
  if (o.current07Version && head.version07 !== Number(o.current07Version)) {
    auditLog(o.projectRoot, 'stale-summary', { segment_id: head.header.segment_id, expected_07_version: o.current07Version, actual_07_version: head.version07 });
    return { ok: false, error: 'summary_ref_mismatch', reason: '07_version_mismatch', head: head.header.segment_id, candidates: [head.header.segment_id], file_hash: fileHash, history };
  }
  if (o.current13Version && head.version13 !== Number(o.current13Version)) {
    auditLog(o.projectRoot, 'stale-summary', { segment_id: head.header.segment_id, expected_13_version: o.current13Version, actual_13_version: head.version13 });
    return { ok: false, error: 'summary_ref_mismatch', reason: '13_version_mismatch', head: head.header.segment_id, candidates: [head.header.segment_id], file_hash: fileHash, history };
  }

  for (const rec of parsed) {
    if (rec === head) continue;
    history.push({ kind: supersededBy.has(rec.header.segment_id) ? 'superseded' : 'historical', segment_id: rec.header.segment_id, seq: rec.seq, body_sha256: rec.body_sha256, raw: rec.raw });
  }
  return {
    ok: true, file_hash: fileHash,
    current_head: head.header.segment_id,
    head: { segment_id: head.header.segment_id, seq: head.seq, body_sha256: head.body_sha256, body: head.body, version07: head.version07, sha07: head.sha07, version13: head.version13, wake_id: head.header.wake_id, round: head.round, generated_at: head.header['生成时间'] },
    chain: chain.map((r) => r.header.segment_id),
    history, segments: parsed.length, resolution: activeResolution
  };
}

function candidateSegments(itemDir, opts) {
  const o = opts || {};
  const file = path.join(itemDir, '05-汇总.md');
  if (!fs.existsSync(file)) return { ok: false, error: 'summary_conflict_resolve_failed', reason: 'file_missing' };
  const parsed = parseSummaryFile(Object.assign({}, o, { itemDir, file }));
  const { segments } = splitSegments(fs.readFileSync(file, 'utf8'));
  const map = new Map();
  for (const seg of segments) {
    if (seg.unclosed) continue;
    const h = parseHeader(seg.headerLines);
    if (!h.ok) continue;
    const bodySha = bodyHash(canonicalBody(seg.bodyLines.join('\n')));
    if (bodySha !== h.header['段body_sha256']) continue;
    map.set(h.header.segment_id, { segment_id: h.header.segment_id, body_sha256: bodySha, seq: h.seq, version07: h.version07, sha07: h.sha07, version13: h.version13, status: h.header['状态'], body: canonicalBody(seg.bodyLines.join('\n')) });
  }
  let candidates = [];
  if (parsed.ok) candidates = [parsed.head.segment_id];
  else if (Array.isArray(parsed.candidates) && parsed.candidates.length) candidates = parsed.candidates;
  else candidates = Array.from(map.keys());
  return { ok: true, file_hash: sha256(fs.readFileSync(file)), map, candidates, parsed };
}

function resolveSummaryConflict(opts) {
  const o = opts || {};
  const projectRoot = o.projectRoot, itemDir = o.itemDir;
  const keep = o.keep_segment, expectHead = o.expect_head, expectFileHash = o.expect_file_hash;
  if (!o.confirm || !o.actor) return { ok: false, error: 'summary_conflict_resolve_failed', reason: 'confirm_and_actor_required' };
  if (!keep || !expectHead || keep !== expectHead || !expectFileHash) return { ok: false, error: 'summary_conflict_resolve_failed', reason: 'invalid_args' };
  const info = candidateSegments(itemDir, o);
  if (!info.ok) return info;
  if (info.file_hash !== expectFileHash) return { ok: false, error: 'summary_conflict_resolve_failed', reason: 'file_hash_mismatch' };

  // 决定终局性：同一 05 文件 hash 只能人工裁决一次；同决定重复调用幂等 noop，不同决定一律拒绝
  const rf = resolutionFile(itemDir);
  const doc = readJson(rf, null);
  const history = Array.isArray(doc) ? doc.slice() : (doc && Array.isArray(doc.history) ? doc.history.slice() : []);
  const prev = history.find((r) => r['05_file_hash'] === info.file_hash);
  if (prev) {
    if (prev.keep_segment === keep && prev.expect_head === expectHead) {
      auditLog(projectRoot, 'summary_conflict_resolve_noop', { actor: o.actor, resolution_id: prev.resolution_id, decision_hash: prev.decision_hash });
      return { ok: true, noop: true, command: 'resolve-summary-conflict', resolution_id: prev.resolution_id, decision_hash: prev.decision_hash };
    }
    auditLog(projectRoot, 'summary_conflict_already_resolved', { actor: o.actor, resolution_id: prev.resolution_id });
    return { ok: false, error: 'summary_conflict_already_resolved', resolution_id: prev.resolution_id };
  }

  if (!info.candidates.includes(keep)) return { ok: false, error: 'summary_conflict_resolve_failed', reason: 'keep_not_candidate' };
  const keepSeg = info.map.get(keep);
  if (!keepSeg) return { ok: false, error: 'summary_conflict_resolve_failed', reason: 'keep_segment_invalid' };
  if (o.current07Hash && keepSeg.sha07 !== o.current07Hash) return { ok: false, error: 'summary_conflict_resolve_failed', reason: 'keep_07_ref_stale' };
  if (o.current13Version && keepSeg.version13 !== Number(o.current13Version)) return { ok: false, error: 'summary_conflict_resolve_failed', reason: 'keep_13_ref_stale' };

  const demote = info.candidates.filter((x) => x !== keep).sort();
  const decisionObj = { '05_file_hash': info.file_hash, keep_segment: keep, keep_body_sha256: keepSeg.body_sha256, demote_segments: demote };
  const decisionHash = sha256(Buffer.from(JSON.stringify(decisionObj), 'utf8'));
  const resolutionId = sha256(Buffer.from('resolution|' + decisionHash, 'utf8'));
  const askId = o.ask_id || sha256(Buffer.from('summary_active_conflict|' + (o.task_no || '') + '|' + info.file_hash, 'utf8'));
  const rec = {
    schema: 'ai-consensus-summary-conflict-resolution/v2', kind: 'resolution',
    resolution_id: resolutionId, decision_hash: decisionHash,
    '05_file_hash': info.file_hash, keep_segment: keep, expect_head: expectHead,
    keep_body_sha256: keepSeg.body_sha256, demote_segments: demote,
    prev_heads: info.candidates.slice().sort(), actor: o.actor, at: nowIso(),
    ask_id: askId, closed_by_resolution_id: resolutionId
  };
  history.push(rec);
  safeWriteJson(rf, { schema: 'ai-consensus-summary-conflict-resolution/v2', current_head: resolutionId, history });
  try {
    const askFile = path.join(itemDir, 'ASK.md');
    if (fs.existsSync(askFile)) {
      const txt = fs.readFileSync(askFile, 'utf8');
      const tag = `closed_by=decision:keep;resolution_id=${resolutionId}`;
      if (txt.includes('summary_active_conflict') && !txt.includes(tag)) {
        fs.appendFileSync(askFile, `\n- [已答] summary_active_conflict / ${tag} / ${askId} / ${nowIso()}\n`, 'utf8');
      }
    }
  } catch (_) {}
  auditLog(projectRoot, 'summary_conflict_resolved', { actor: o.actor, resolution_id: resolutionId, decision_hash: decisionHash, keep_segment: keep, ask_id: askId, closed_by: 'decision:keep', manual_exception: true });
  return { ok: true, command: 'resolve-summary-conflict', resolution_id: resolutionId, decision_hash: decisionHash, rec, current_head: resolutionId, ask_id: askId };
}

module.exports = {
  BEGIN, END, HEADER_FIELDS, canonicalBody, bodyHash, fileSha, buildSummarySegment,
  parseSummaryFile, candidateSegments, resolveSummaryConflict, resolutionFile
};
