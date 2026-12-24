'use strict';
// relay/secretary.js — 第117条 秘书/收件箱/记录主账扩展/派生视图/巡检
// M8: audit.jsonl 为主账（扩展事件类型，单消费者 seq）；ledger 仅 _generated 派生、可删可重建。
// M9/M10: 四家统一报告 schema + 幂等键 + --report 只原子写事件（不抢任务锁、不改 STATUS/WAKE/预算）。
const fs = require('fs');
const path = require('path');
const audit = require('./audit');
const sc = require('./scanner');
const st = require('./ai-state');

const REPORT_SCHEMA = 'ai-consensus-report/v1';
const REPORT_VERSION = 1;
const TRIGGERS = ['cli', 'user', 'watchdog'];
const STALE_TOLERANCE_MS = 2000;
const AUDIT_RECORD_EVENTS = ['report_received', 'duplicate_ack', 'report_rejected', 'report_superseded', 'report_missing', 'report_stale_pending', 'inspection', 'dispatch', 'card_issued', 'watchdog', 'stop', 'worker_event_consumed'];

function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }
function nowMs(v) { return st.nowMs(v !== undefined ? v : Date.now()); }

// 第120条：阶段A秘书总开关（默认关闭；env SA_SECRETARY_TRIGGER=1 仅测试/授权后显式开启）
function loadSecretaryConfig(projectRoot, env) {
  const e = env || process.env;
  const candidates = [];
  if (projectRoot) candidates.push(path.join(projectRoot, 'relay', 'secretary.config.json'));
  candidates.push(path.join(__dirname, 'secretary.config.json'));
  let fileCfg = null;
  for (const f of candidates) {
    if (!exists(f)) continue;
    try { const o = JSON.parse(fs.readFileSync(f, 'utf8')); if (o && typeof o === 'object') fileCfg = o; break; } catch (_) { fileCfg = null; }
  }
  const scfg = fileCfg && fileCfg.secretaryTrigger && typeof fileCfg.secretaryTrigger === 'object' ? fileCfg.secretaryTrigger : {};
  let enabled = scfg.enabled === true;
  if (e.SA_SECRETARY_TRIGGER !== undefined) {
    const v = String(e.SA_SECRETARY_TRIGGER);
    enabled = v === '1' || v === 'true';
  }
  return {
    enabled,
    watchIntervalMs: Number.isFinite(scfg.watchIntervalMs) ? scfg.watchIntervalMs : 5 * 60 * 1000,
    heartbeatStaleMs: Number.isFinite(scfg.heartbeatStaleMs) ? scfg.heartbeatStaleMs : 15 * 60 * 1000,
    t3Ms: Number.isFinite(scfg.t3Ms) ? scfg.t3Ms : 60 * 60 * 1000,
    discussionTimeoutMs: Number.isFinite(scfg.discussionTimeoutMs) ? scfg.discussionTimeoutMs : 24 * 60 * 60 * 1000
  };
}

// ---------- 基础 ----------
function canonicalJSON(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonicalJSON).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJSON(v[k])).join(',') + '}';
}
function utf8Compare(a, b) { return Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8')); }
function loadAgents(projectRoot) {
  try {
    const ar = require('./agent-roster');
    const roster = ar.loadRoster(projectRoot, { noSnapshot: true, noAlert: true });
    const names = (roster.agents || []).map((a) => a && a.name).filter(Boolean);
    if (names.length) return names;
  } catch (_) {}
  return [];
}
function defaultAgents() { return loadAgents(path.join(__dirname, '..')); }
function resolveItemDir(projectRoot, itemArg) {
  const dialogueDir = path.join(projectRoot, 'dialogue');
  const want = String(itemArg == null ? '' : itemArg).trim();
  if (!want) throw new Error('item_required');
  let name = want;
  if (!exists(path.join(dialogueDir, name))) {
    const n = /^第?\s*(\d+)\s*条?$/.exec(want);
    const num = n ? n[1] : (/^\d+$/.test(want) ? want : null);
    if (!num) throw new Error('item_not_found:' + want);
    const cands = exists(dialogueDir) ? fs.readdirSync(dialogueDir) : [];
    const hit = cands.find((d) => new RegExp('^0*' + num + '(?:-|$)').test(d) && fs.statSync(path.join(dialogueDir, d)).isDirectory());
    if (!hit) throw new Error('item_not_found:' + want);
    name = hit;
  }
  const itemDir = path.join(dialogueDir, name);
  const m = /^(\d+)-/.exec(name);
  if (!m) throw new Error('item_dir_bad_name:' + name);
  const itemNo = String(parseInt(m[1], 10));
  return { itemDir, dialogueDir, dirName: name, itemNo, itemLabel: '第 ' + itemNo + ' 条' };
}

// ---------- 路径与结果文件（M9） ----------
function repoRelativePosix(projectRoot, p) {
  const root = path.resolve(projectRoot);
  const abs = path.resolve(root, String(p));
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Object.assign(new Error('path_outside_repo:' + p), { code: 'path_outside_repo' });
  return rel.split(path.sep).join('/');
}
function normalizeResultFiles(projectRoot, files) {
  const arr = Array.isArray(files) ? files : (files ? [files] : []);
  const pairs = [];
  for (const f of arr) {
    const rel = repoRelativePosix(projectRoot, f);
    const abs = path.join(path.resolve(projectRoot), rel.split('/').join(path.sep));
    if (!exists(abs) || !fs.statSync(abs).isFile()) throw Object.assign(new Error('missing_artifact:' + rel), { code: 'missing_artifact', path: rel });
    const sha = audit.sha256(fs.readFileSync(abs));
    pairs.push([rel, sha]);
  }
  pairs.sort((a, b) => utf8Compare(a[0], b[0]));
  return pairs;
}

// M9: CLI 键=task_no|agent|wake_id|trigger|stage；无 wake(user) 键=SHA256(canonicalJSON([task,agent,stage,'user',sorted pairs]))，空结果固定空数组
function computeEventKey(report, projectRoot) {
  const r = report || {};
  const taskNo = String(r.task_no || '');
  const agent = String(r.agent || '');
  const stage = String(r.stage || '');
  if (r.wake_id) {
    const trig = r.trigger || 'cli';
    return [taskNo, agent, r.wake_id, 'trigger=' + trig, stage].join('|');
  }
  if (r.trigger && r.trigger !== 'user') throw Object.assign(new Error('wake_id_required_for_trigger:' + r.trigger), { code: 'wake_id_required' });
  let pairs;
  if (Array.isArray(r.result_files) && r.result_files.length && r.result_files[0] && typeof r.result_files[0] === 'object' && r.result_files[0].path && r.result_files[0].sha256) {
    pairs = r.result_files.map((x) => [repoRelativePosix(projectRoot, x.path), x.sha256]);
    pairs.sort((a, b) => utf8Compare(a[0], b[0]));
  } else {
    pairs = normalizeResultFiles(projectRoot, r.result_files || []);
  }
  const payload = [taskNo, agent, stage, 'user', pairs];
  return audit.sha256(canonicalJSON(payload));
}

// ---------- 第130条 S2：需求代际（requirement_generation）固定口径 ----------
const REQUIREMENT_GENERATION_SCHEMA = 'ai-consensus-requirement-generation/v1';
const TASK_CARD_SENTINEL = 'NO_TASK_CARD';
const ARTIFACT_SENTINEL = 'MISSING';
function fileShaOr(file, sentinel) {
  try {
    if (!exists(file) || !fs.statSync(file).isFile()) return sentinel;
    return audit.sha256(fs.readFileSync(file));
  } catch (_) { return sentinel; }
}
// 期望 STATUS 摘要：只保留实质字段，明确排除更新时间/上一动作/mtime
function statusRequirementDigest(status) {
  const s = status || {};
  return audit.sha256(canonicalJSON({
    phase: String(s.phase || ''),
    waiting: String(s.waiting || ''),
    task: String(s.task || ''),
    participants: String(s.participants || '')
  }));
}
function computeRequirementGeneration(input) {
  const i = input || {};
  let expectedStatusSha = i.expected_status_sha256;
  if (!expectedStatusSha) expectedStatusSha = i.expected_status ? statusRequirementDigest(i.expected_status) : '';
  const payload = {
    schema: REQUIREMENT_GENERATION_SCHEMA,
    phase_before: String(i.phase_before || ''),
    waiting_before: String(i.waiting_before || ''),
    expected_file: String(i.expected_file || ''),
    expected_status_sha256: String(expectedStatusSha || ''),
    expected_artifact_sha256: String(i.expected_artifact_sha256 || ARTIFACT_SENTINEL),
    task_card_sha256: String(i.task_card_sha256 || TASK_CARD_SENTINEL)
  };
  return audit.sha256(canonicalJSON(payload));
}
function requirementPartsFor(itemDir, status, expectedFile) {
  const s = status || {};
  const ef = String(expectedFile || '');
  let artifactSha = ARTIFACT_SENTINEL;
  if (ef && itemDir) {
    const f = path.join(itemDir, path.basename(ef));
    artifactSha = fileShaOr(f, ARTIFACT_SENTINEL);
  }
  return {
    phase_before: String(s.phase || ''),
    waiting_before: String(s.waiting || ''),
    expected_file: ef,
    expected_status_sha256: statusRequirementDigest(s),
    expected_artifact_sha256: artifactSha,
    task_card_sha256: itemDir ? fileShaOr(path.join(itemDir, '13-任务卡.md'), TASK_CARD_SENTINEL) : TASK_CARD_SENTINEL
  };
}
function currentRequirementGeneration(itemDir, status, expectedFile) {
  return computeRequirementGeneration(requirementPartsFor(itemDir, status, expectedFile));
}
function appendAskLine(itemDir, subject, body) {
  try {
    const f = path.join(itemDir, 'ASK.md');
    const text = '\n## ' + subject + '\n\n' + String(body || '').trim() + '\n';
    fs.appendFileSync(f, text, 'utf8');
    return f;
  } catch (_) { return null; }
}
function moveToSuperseded(itemDir, file) {
  const destDir = path.join(reportsDir(itemDir), 'superseded');
  ensureDir(destDir);
  const dest = path.join(destDir, path.basename(file));
  try { fs.renameSync(file, dest); return dest; } catch (_) {
    try { fs.copyFileSync(file, dest); fs.unlinkSync(file); return dest; } catch (_) { return file; }
  }
}

// ---------- 报告构造/校验 ----------
function statusSnapshot(itemDir) {
  const f = path.join(itemDir, 'STATUS.md');
  if (!exists(f)) return { sha256: null, mtime_ms: null };
  const raw = fs.readFileSync(f);
  return { sha256: audit.sha256(raw), mtime_ms: fs.statSync(f).mtimeMs };
}
function buildReport(projectRoot, input, opts) {
  const o = opts || {};
  const item = resolveItemDir(projectRoot, input.item);
  const from = String(input.from || '');
  const agents = loadAgents(projectRoot);
  if (!agents.includes(from)) throw Object.assign(new Error('bad_agent:' + from), { code: 'bad_schema', detail: 'agent_not_exact_in_agents_json' });
  const stage = String(input.stage || '').trim();
  if (!stage) throw Object.assign(new Error('stage_required'), { code: 'bad_schema' });
  const wakeId = input.wake_id ? String(input.wake_id) : null;
  let trigger = input.trigger ? String(input.trigger) : (wakeId ? 'cli' : 'user');
  if (!TRIGGERS.includes(trigger)) throw Object.assign(new Error('bad_trigger:' + trigger), { code: 'bad_schema' });
  if (!wakeId && trigger !== 'user') throw Object.assign(new Error('wake_id_required_for_trigger:' + trigger), { code: 'wake_id_required' });
  const pairs = normalizeResultFiles(projectRoot, input.result || []);
  const stat = statusSnapshot(item.itemDir);
  const resultFiles = pairs.map((p) => p[0]);
  const artifactHashes = {};
  for (const p of pairs) artifactHashes[p[0]] = p[1];
  let curStatusForGen = null;
  try { curStatusForGen = exists(path.join(item.itemDir, 'STATUS.md')) ? sc.readStatus(path.join(item.itemDir, 'STATUS.md')) : null; } catch (_) { curStatusForGen = null; }
  const expectedFileForGen = resultFiles.length ? path.basename(resultFiles[0]) : '';
  const requirementGen = input.requirement_generation || (curStatusForGen ? currentRequirementGeneration(item.itemDir, curStatusForGen, expectedFileForGen) : null);
  const report = {
    schema: REPORT_SCHEMA, version: REPORT_VERSION, task_no: item.itemNo, agent: from, role: input.role || null,
    trigger, wake_id: wakeId, stage, attempt: input.attempt || 1,
    completed_at: st.iso(o.now !== undefined ? o.now : Date.now()),
    phase: curStatusForGen ? curStatusForGen.phase : null,
    waiting: curStatusForGen ? curStatusForGen.waiting : null,
    requirement_generation: requirementGen,
    result_files: resultFiles, artifact_hashes: artifactHashes,
    status_sha256: input.status_sha256 || stat.sha256,
    status_mtime: input.status_mtime || (stat.mtime_ms !== null ? st.iso(stat.mtime_ms) : null),
    note: input.summary || input.note || ''
  };
  report.event_key = computeEventKey(report, projectRoot);
  return { report, item, event_key: report.event_key };
}
function validateReport(report, projectRoot, opts) {
  if (!report || typeof report !== 'object') return { ok: false, error_code: 'bad_schema', error: 'not_object' };
  if (report.schema !== REPORT_SCHEMA) return { ok: false, error_code: 'bad_schema', error: 'schema_mismatch' };
  const agents = loadAgents(projectRoot);
  if (!agents.includes(report.agent)) return { ok: false, error_code: 'bad_schema', error: 'bad_agent' };
  if (!TRIGGERS.includes(report.trigger)) return { ok: false, error_code: 'bad_schema', error: 'bad_trigger' };
  if (!report.stage) return { ok: false, error_code: 'bad_schema', error: 'stage_missing' };
  if (!report.wake_id && report.trigger !== 'user') return { ok: false, error_code: 'bad_schema', error: 'wake_id_required' };
  if (!Array.isArray(report.result_files)) return { ok: false, error_code: 'bad_schema', error: 'result_files_not_array' };
  // 结果文件与哈希核对：缺失→missing_artifact；哈希不一致→stale
  const hashes = report.artifact_hashes || {};
  for (const rf of report.result_files) {
    let rel;
    try { rel = repoRelativePosix(projectRoot, rf); } catch (e) { return { ok: false, error_code: 'bad_schema', error: e.message }; }
    const abs = path.join(path.resolve(projectRoot), rel.split('/').join(path.sep));
    if (!exists(abs)) return { ok: false, error_code: 'missing_artifact', error: rel };
    const cur = audit.sha256(fs.readFileSync(abs));
    if (hashes[rel] && hashes[rel] !== cur) return { ok: false, error_code: 'stale', error: 'artifact_hash_mismatch:' + rel };
  }
  let key;
  try { key = computeEventKey(report, projectRoot); } catch (e) { return { ok: false, error_code: e.code || 'bad_schema', error: e.message }; }
  if (report.event_key && report.event_key !== key) return { ok: false, error_code: 'bad_schema', error: 'event_key_mismatch' };
  return { ok: true, event_key: key };
}

// M10: --report 入口只写事件文件（tmp+rename、唯一名、不抢任务实例锁），标 consumed:false，不改 WAKE/STATUS/预算
function reportsDir(itemDir) { return path.join(itemDir, 'outbox', 'reports'); }
function writeReportEntry(projectRoot, input, opts) {
  const o = opts || {};
  const sw = o.switches || st.resolveSwitches(o.switchesCfg || {});
  if (!sw.reportWrite) return { ok: false, error: 'report_write_disabled' };
  const built = buildReport(projectRoot, input, o);
  const dir = reportsDir(built.item.itemDir);
  ensureDir(dir);
  const stamp = st.iso(o.now !== undefined ? o.now : Date.now()).replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', 'T');
  const nonce = audit.sha256([built.event_key, String(o.nowMs || Date.now()), String(Math.random())].join('|')).slice(0, 8);
  const base = built.item.itemNo + '-' + built.report.agent + '-' + stamp + '-' + nonce + '.json';
  const file = path.join(dir, base);
  const doc = Object.assign({}, built.report, { event_key: built.event_key, consumed: false, consumed_at: null });
  audit.writeAtomic(file, JSON.stringify(doc, null, 2) + '\n');
  return { ok: true, event_key: built.event_key, file, report: doc, consumed: false, itemDir: built.item.itemDir, dirName: built.item.dirName };
}

// ---------- 时钟与 stale（M5） ----------
function classifyStale(report, currentStatus, currentMtimeMs, now, toleranceMs, opts) {
  const o = opts || {};
  const tol = typeof toleranceMs === 'number' ? toleranceMs : STALE_TOLERANCE_MS;
  const curHash = currentStatus && currentStatus.hash ? currentStatus.hash : null;
  if (report.status_sha256 && curHash && report.status_sha256 === curHash) return { kind: 'applied', reason: 'hash_equal' };
  // 第130条 S2：旧报告缺 phase/waiting/requirement_generation 一律严格 superseded，不再 stale_pending 兜底
  if (!report.requirement_generation || !report.phase || !report.waiting) {
    return { kind: 'superseded', reason: 'requirement_generation_missing' };
  }
  // 以当前 STATUS/等待项/任务卡/期望产物重算的代际为准；相等才允许同阶段 rebase
  if (o.requirement_generation) {
    if (report.requirement_generation !== o.requirement_generation) {
      return { kind: 'superseded', reason: 'requirement_generation_mismatch' };
    }
    return { kind: 'applied', reason: 'same_phase_rebase' };
  }
  // 兼容直接单测：无当前代际入参时按旧时钟规则判定，但不放宽缺字段报告
  if (!report.status_sha256 || !report.status_mtime) return { kind: 'stale_pending', pending: true, reason: 'status_hash_or_mtime_missing' };
  const repM = Date.parse(report.status_mtime);
  const curM = Number(currentMtimeMs);
  if (Number.isNaN(repM) || !Number.isFinite(curM)) return { kind: 'stale_pending', pending: true, reason: 'mtime_unparsable' };
  const delta = curM - repM;
  if (delta > tol) return { kind: 'superseded', reason: 'current_status_newer_by_' + Math.round(delta) + 'ms' };
  if (Math.abs(delta) <= tol) return { kind: 'stale_pending', pending: true, reason: 'within_tolerance_same_second' };
  return { kind: 'stale_pending', pending: true, reason: 'clock_skew_or_report_ahead' };
}

// ---------- 审计主账（M8）：单消费者串行 seq ----------
function maxAuditSeq(outboxDir) {
  let max = 0;
  for (const e of audit.readJsonl(path.join(outboxDir, 'audit.jsonl'))) {
    if (e && typeof e.seq === 'number' && e.seq > max) max = e.seq;
  }
  return max;
}
function withConsumerLock(outboxDir, owner, fn) {
  const dir = path.join(outboxDir, 'reports');
  ensureDir(dir);
  const lockPath = path.join(dir, '.consume.lock');
  const lock = st.acquireFileLock(lockPath, owner || 'secretary', 60000);
  if (!lock.ok) return { ok: false, error: 'consumer_lock_busy' };
  try { return fn(); } finally { st.releaseFileLock(lockPath, lock.owner); }
}
function logEvent(outboxDir, auditObj, event, data, seqBox) {
  const a = auditObj || audit.createAudit(outboxDir);
  const box = seqBox || { n: maxAuditSeq(outboxDir) + 1 };
  const d = Object.assign({}, data || {});
  // 防止载荷里的 event 字段覆盖主账事件名（如 worker_finished 的 event 字段）
  if (Object.prototype.hasOwnProperty.call(d, 'event')) { d.worker_event = d.event; delete d.event; }
  const rec = a.log(event, Object.assign({ seq: box.n }, d));
  box.n++;
  return rec;
}
function auditHasEventKey(outboxDir, event, eventKey) {
  if (!eventKey) return false;
  return audit.readJsonl(path.join(outboxDir, 'audit.jsonl')).some((e) => e && e.event === event && e.event_key === eventKey);
}
function moveToConsumed(itemDir, file) {
  const destDir = path.join(reportsDir(itemDir), 'consumed');
  ensureDir(destDir);
  const dest = path.join(destDir, path.basename(file));
  try { fs.renameSync(file, dest); return dest; } catch (_) { try { fs.copyFileSync(file, dest); fs.unlinkSync(file); return dest; } catch (_) { return file; } }
}
function appendReportFailure(outboxDir, rec) {
  try {
    const L = require('../lib/runtimeBugLedger');
    const root = L.rootFromOutboxDir(outboxDir);
    if (L.hookEnabled(root)) L.recordFailureHook(rec, { source: 'scheduler', component: 'secretary' });
  } catch (_) {}
  try { audit.appendJsonl(path.join(outboxDir, 'failures.jsonl'), rec); return true; } catch (_) { return false; }
}

// 消费 outbox/reports/*.json（仅 reportConsume 开启时）；只记账，不直接改 STATUS/WAKE/预算
function consumeReports(projectRoot, task, opts) {
  const o = opts || {};
  const sw = o.switches || st.resolveSwitches(o.switchesCfg || {});
  if (!sw.reportConsume) return { ok: true, skipped: true, reason: 'report_consume_disabled', consumed: 0, duplicate: 0, rejected: 0, superseded: 0, pending: 0 };
  const itemDir = task.itemDir;
  const outboxDir = path.join(itemDir, 'outbox');
  const dir = reportsDir(itemDir);
  if (!exists(dir)) return { ok: true, consumed: 0, duplicate: 0, rejected: 0, superseded: 0, pending: 0 };
  ensureDir(outboxDir);
  return withConsumerLock(outboxDir, 'consume-' + process.pid, () => {
    const auditObj = o.audit || audit.createAudit(outboxDir);
    const seqBox = { n: maxAuditSeq(outboxDir) + 1 };
    const now = nowMs(o.now !== undefined ? o.now : Date.now());
    const statusFile = path.join(itemDir, 'STATUS.md');
    const curStatus = exists(statusFile) ? sc.readStatus(statusFile) : null;
    const curMtime = exists(statusFile) ? fs.statSync(statusFile).mtimeMs : null;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(utf8Compare);
    const out = { ok: true, consumed: 0, duplicate: 0, rejected: 0, superseded: 0, pending: 0, events: [] };
    for (const f of files) {
      const full = path.join(dir, f);
      let report;
      try { report = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (e) {
        logEvent(outboxDir, auditObj, 'report_rejected', { file: f, error_code: 'bad_schema', error: 'json_parse:' + e.message }, seqBox);
        appendReportFailure(outboxDir, { ts: st.iso(now), item: task.itemNo, agent: null, action_type: 'report', error: 'bad_schema:json_parse', error_class: 'bad_schema', stage: 'report_reject', retried: false });
        out.rejected++; moveToConsumed(itemDir, full); continue;
      }
      const v = validateReport(report, projectRoot, o);
      if (!v.ok) {
        logEvent(outboxDir, auditObj, 'report_rejected', { file: f, agent: report && report.agent || null, error_code: v.error_code, error: v.error, event_key: report && report.event_key || null }, seqBox);
        appendReportFailure(outboxDir, { ts: st.iso(now), item: task.itemNo, agent: report && report.agent || null, action_type: 'report', error: v.error_code + ':' + v.error, error_class: v.error_code, stage: 'report_reject', event_key: report && report.event_key || null, retried: false });
        out.rejected++; moveToConsumed(itemDir, full); continue;
      }
      const key = v.event_key;
      // 幂等：同 event_key 已收 → duplicate_ack
      if (auditHasEventKey(outboxDir, 'report_received', key)) {
        logEvent(outboxDir, auditObj, 'duplicate_ack', { event_key: key, agent: report.agent, wake_id: report.wake_id || null, stage: report.stage, file: f }, seqBox);
        out.duplicate++; moveToConsumed(itemDir, full); continue;
      }
      const expectedFileForGen = (report.result_files && report.result_files[0]) ? path.basename(report.result_files[0]) : '';
      const curReq = curStatus ? currentRequirementGeneration(itemDir, curStatus, expectedFileForGen) : null;
      const cls = classifyStale(report, curStatus, curMtime, now, o.toleranceMs, { requirement_generation: curReq });
      if (cls.kind === 'applied') {
        // hash 与当前 STATUS 相等，或同阶段仅更新时间/上一动作变化且 requirement_generation 相等：已应用，无需再推进；
        // 同 event_key 的重复投递在上方 duplicate_ack 已拦截。
        logEvent(outboxDir, auditObj, 'report_received', { event_key: key, agent: report.agent, wake_id: report.wake_id || null, stage: report.stage, trigger: report.trigger, source: report.trigger === 'user' ? 'user_report' : 'report_file', applied: true, status_hash_equal: cls.reason === 'hash_equal', same_phase_rebase: cls.reason === 'same_phase_rebase', requirement_generation: report.requirement_generation || null, file: f }, seqBox);
        out.consumed++; moveToConsumed(itemDir, full); continue;
      }
      if (cls.kind === 'superseded') {
        // 第130条 S2：被拒报告保全到 outbox/reports/superseded/ 并写 ASK，不应用、不回写旧等待名单
        const preserved = moveToSuperseded(itemDir, full);
        const askFile = appendAskLine(itemDir, 'report_superseded · ' + f, [
          '- 原因：' + cls.reason,
          '- 保全路径：' + preserved,
          '- 处理：不应用该报告、不回写旧等待名单；请核对当前 STATUS/等待项/13-任务卡后重发报告。',
          '- 恢复提示：报告原文未删除，可从 outbox/reports/superseded/ 复盘。'
        ].join('\n'));
        logEvent(outboxDir, auditObj, 'report_superseded', { event_key: key, agent: report.agent, wake_id: report.wake_id || null, stage: report.stage, reason: cls.reason, file: f, preserved_path: preserved, ask_file: askFile }, seqBox);
        out.superseded++; continue;
      }
      // stale_pending：待核，不推进、不写 failures、不自动重试；文件留在原地，事件只记一次
      if (auditHasEventKey(outboxDir, 'report_stale_pending', key)) { out.pending++; continue; }
      logEvent(outboxDir, auditObj, 'report_stale_pending', { event_key: key, agent: report.agent, wake_id: report.wake_id || null, stage: report.stage, reason: cls.reason, pending: true, file: f }, seqBox);
      out.pending++; continue;
    }
    out.seq_last = seqBox.n - 1;
    return out;
  });
}

// ---------- M11 report_missing：只提醒/记 audit，不阻断派发、不伪造 ----------
function recordReportMissing(projectRoot, task, expected, opts) {
  const o = opts || {};
  const outboxDir = path.join(task.itemDir, 'outbox');
  ensureDir(outboxDir);
  const auditObj = o.audit || audit.createAudit(outboxDir);
  const seqBox = { n: maxAuditSeq(outboxDir) + 1 };
  const out = [];
  for (const e of (expected || [])) {
    const key = e.event_key || (e.wake_id ? [task.itemNo, e.agent, e.wake_id, 'trigger=' + (e.trigger || 'cli'), e.stage || ''].join('|') : null);
    if (key && auditHasEventKey(outboxDir, 'report_received', key)) continue;
    if (key && auditHasEventKey(outboxDir, 'report_missing', key)) continue;
    const rec = logEvent(outboxDir, auditObj, 'report_missing', { agent: e.agent, wake_id: e.wake_id || null, stage: e.stage || null, event_key: key, reminder_only: true, blocks_dispatch: false }, seqBox);
    out.push(rec);
  }
  return { ok: true, missing: out.length, events: out, blocked: false };
}

// ---------- M12 T3 能力标注 ----------
function t3Mode(switches) {
  const sw = switches || {};
  if (sw.t3Watchdog) {
    return { mode: 'worker_active_timer+recheck_on_wake', realtime_external: false, text: 'T3 由运行中 worker 活动期计时执行；调度器每次被唤醒补查 worker 崩溃/重启遗留；宿主定时器/独立看门狗未部署：T3非实时/仅活动期或唤醒时检查' };
  }
  return { mode: 'disabled', realtime_external: false, text: 'T3 子开关关闭：不执行无回复看门狗（仅保留人工/下次唤醒检查能力，未宣称实时兜底）' };
}

// ---------- 派生视图（generated，可删可重建） ----------
const GEN_HEADER = '<!-- generated by relay/secretary.js · do not edit · rebuildable from STATUS/WAKE/ai-state/audit/reports -->';
function readAiStateSafe(itemDir) { try { return st.loadAiState(itemDir, ''); } catch (_) { return st.emptyAiState(''); } }
function buildProgressMarkdown(projectRoot, task, opts) {
  const o = opts || {};
  const itemDir = task.itemDir;
  const status = exists(path.join(itemDir, 'STATUS.md')) ? sc.readStatus(path.join(itemDir, 'STATUS.md')) : { phase: null, waiting: null, basis: null };
  const wakeText = exists(path.join(projectRoot, 'dialogue', 'WAKE.md')) ? fs.readFileSync(path.join(projectRoot, 'dialogue', 'WAKE.md'), 'utf8') : '';
  const rows = sc.parseWake(wakeText).filter((r) => r.ok && r.item === task.itemLabel);
  const ai = readAiStateSafe(itemDir);
  const lines = [];
  lines.push(GEN_HEADER);
  lines.push('# progress（派生）· ' + task.itemLabel);
  lines.push('');
  lines.push('- 阶段：' + (status.phase || '未知'));
  lines.push('- 等谁：' + (status.waiting || '未知'));
  lines.push('- STATUS 更新时间：' + (status.basis || '未知'));
  lines.push('- ai-state version：' + (ai.version || 0) + ' / updated_at：' + (ai.updated_at || '无'));
  lines.push('- T3 说明：' + (o.t3_text || t3Mode(o.switches).text));
  lines.push('');
  lines.push('## ai-state wakes');
  const wakes = Object.values(ai.wakes || {}).sort((a, b) => String(a.wake_id).localeCompare(String(b.wake_id)));
  if (!wakes.length) lines.push('- （无）');
  for (const w of wakes) {
    lines.push('- ' + w.wake_id + ' | ' + w.agent + ' | ' + w.state + ' | last_reply_at=' + (w.last_reply_at || '-') + ' | last_heartbeat_at=' + (w.last_heartbeat_at || '-') + ' | pid=' + (w.worker_pid || '-'));
  }
  lines.push('');
  lines.push('## WAKE 行（本条）');
  const relevant = rows.filter((r) => r.state !== '已接' && r.state !== '过期');
  if (!relevant.length) lines.push('- （无未终态行）');
  for (const r of relevant.slice(-20)) {
    lines.push('- L' + r.lineNo + ' | ' + r.time + ' | ' + r.target + ' | ' + r.reason + ' | ' + r.state + ' | ' + (r.note || ''));
  }
  return lines.join('\n') + '\n';
}
function buildSecretaryLatest(projectRoot, task, opts) {
  const o = opts || {};
  const md = buildProgressMarkdown(projectRoot, task, o);
  const t3 = o.t3 || t3Mode(o.switches);
  let userReport = '第 ' + task.itemNo + ' 条进度：' + md.split('\n').find((l) => l.startsWith('- 阶段：')) + '；' + md.split('\n').find((l) => l.startsWith('- 等谁：')) + '。' + t3.text;
  const json = { _generated: true, generator: 'relay/secretary.js', task_no: task.itemNo, generated_at: st.iso(o.now !== undefined ? o.now : Date.now()), t3, user_report: userReport };
  if (o.secretaryEnabled) {
    // D2=A 知情边界：仅在开启态扩展报告字段（默认关闭时旧报告字节不变）
    const watch = o.watch || { running: false, pid: null, heartbeat_age_ms: null };
    json.watch = watch;
    json.t3_mode = t3.mode;
    json.secretary_boundary = '阶段A：活跃期看护+下次触发补查；非宿主 hook、非全自动、非实时';
    userReport += ' 看护 watch.running=' + String(!!watch.running) + '（t3_mode=' + t3.mode + '，非实时；下次触发补查）。';
    json.user_report = userReport;
  }
  return { md, json };
}
function writeGeneratedViews(projectRoot, task, opts) {
  const o = opts || {};
  const sw = o.switches || st.resolveSwitches(o.switchesCfg || {});
  if (!sw.generatedViews) return { ok: true, skipped: true, reason: 'generated_views_disabled' };
  const dir = path.join(task.itemDir, 'outbox', '_generated');
  ensureDir(dir);
  const t3 = t3Mode(sw);
  const prog = buildProgressMarkdown(projectRoot, task, Object.assign({}, o, { t3_text: t3.text }));
  const latest = buildSecretaryLatest(projectRoot, task, Object.assign({}, o, { t3 }));
  const files = {
    progress: path.join(dir, 'progress.md'),
    latestMd: path.join(dir, 'secretary-latest.md'),
    latestJson: path.join(dir, 'secretary-latest.json')
  };
  audit.writeAtomic(files.progress, prog);
  audit.writeAtomic(files.latestMd, latest.md);
  audit.writeAtomic(files.latestJson, JSON.stringify(latest.json, null, 2) + '\n');
  return { ok: true, files, t3, user_report: latest.json.user_report };
}
// ledger 仅派生：从 audit 的消费流水确定性生成；可删可重建（不含时间戳/随机数）
function deriveLedger(outboxDir, opts) {
  const o = opts || {};
  const entries = audit.readJsonl(path.join(outboxDir, 'audit.jsonl')).filter((e) => e && AUDIT_RECORD_EVENTS.includes(e.event));
  const lines = entries.map((e, i) => {
    const copy = {}; Object.keys(e).sort().forEach((k) => { if (k !== 'ts') copy[k] = e[k]; });
    return JSON.stringify(Object.assign({ _generated: true, ledger_seq: i + 1, audit_seq: typeof e.seq === 'number' ? e.seq : null, event: e.event, event_ts: e.ts || null }, copy));
  });
  const text = lines.join('\n') + (lines.length ? '\n' : '');
  if (o.write) {
    const dir = path.join(outboxDir, '_generated');
    ensureDir(dir);
    audit.writeAtomic(path.join(dir, 'ledger.jsonl'), text);
    return { ok: true, path: path.join(dir, 'ledger.jsonl'), lines: lines.length, sha256: audit.sha256(text), text };
  }
  return { ok: true, lines: lines.length, sha256: audit.sha256(text), text };
}

// ---------- 巡检（秘书每次被唤醒检查进度/卡点） ----------
function runInspection(projectRoot, task, opts) {
  const o = opts || {};
  const outboxDir = path.join(task.itemDir, 'outbox');
  ensureDir(outboxDir);
  const auditObj = o.audit || audit.createAudit(outboxDir);
  const seqBox = { n: maxAuditSeq(outboxDir) + 1 };
  const statusFile = path.join(task.itemDir, 'STATUS.md');
  const status = exists(statusFile) ? sc.readStatus(statusFile) : { phase: null, waiting: null, basis: null };
  const ai = readAiStateSafe(task.itemDir);
  const wakes = Object.values(ai.wakes || {});
  const active = wakes.filter((w) => !st.isTerminalWake(w.state));
  const terminal = wakes.filter((w) => st.isTerminalWake(w.state));
  logEvent(outboxDir, auditObj, 'inspection', {
    task_no: task.itemNo, phase: status.phase, waiting: status.waiting, status_basis: status.basis,
    active_wakes: active.map((w) => w.wake_id), terminal_wakes: terminal.map((w) => w.wake_id),
    t3_mode: t3Mode(o.switches).mode
  }, seqBox);
  const snap = { task_no: task.itemNo, phase: status.phase, waiting: status.waiting, status_basis: status.basis, active, terminal, t3: t3Mode(o.switches) };
  return { ok: true, snapshot: snap, seq: seqBox.n - 1 };
}

module.exports = {
  REPORT_SCHEMA, REPORT_VERSION, get DEFAULT_AGENTS() { return defaultAgents(); }, TRIGGERS, STALE_TOLERANCE_MS, AUDIT_RECORD_EVENTS, GEN_HEADER,
  loadSecretaryConfig,
  canonicalJSON, utf8Compare, loadAgents, resolveItemDir, repoRelativePosix, normalizeResultFiles, computeEventKey,
  statusSnapshot, buildReport, validateReport, reportsDir, writeReportEntry,
  REQUIREMENT_GENERATION_SCHEMA, TASK_CARD_SENTINEL, ARTIFACT_SENTINEL,
  computeRequirementGeneration, requirementPartsFor, currentRequirementGeneration, statusRequirementDigest,
  appendAskLine, moveToSuperseded,
  classifyStale, maxAuditSeq, withConsumerLock, logEvent, auditHasEventKey, moveToConsumed, appendReportFailure,
  consumeReports, recordReportMissing, t3Mode, buildProgressMarkdown, buildSecretaryLatest, writeGeneratedViews,
  deriveLedger, runInspection
};