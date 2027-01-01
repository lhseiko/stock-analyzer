'use strict';
/**
 * 第 157 条 C6：v17 3005 进程内独占运行态（边界 / preopen / TTL / 投影 / 受控建卷）。
 * 运行账目录（固定 exam/ledger/ 下，不入 G4）：
 *   v17-ops-state/<examId>.json
 *   v17-preopen/<operatingDate>.json
 *   v17-modules-projection.json
 *   v17-paper-meta/<examId>.json
 * 所有写入为原子写；不联网、不调模型。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const V = require('./examV17');
const EP = require('./examPlatforms');
const R = require('./examPaperRenderV17');
const LM = require('./examLocalMaterials');
const CT = require('./cnTradingCalendar');
const E161 = require('./examEmergency');

const RULE_VERSION = 'v17ops-v1';
const TERMINAL = new Set(['已回填', '已拒收', '未交卷']);
const DEP_MODULES = ['M037', 'M038', 'M064', 'M065'];

function sha256Text(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }
function nowIso(n) { return (n ? new Date(n) : new Date()).toISOString(); }
function readJson(file) { if (!fs.existsSync(file)) return null; try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; } }
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    if (e && e.code) throw e;
    throw Object.assign(new Error('OPS_PERSIST_FAILED'), { code: 'OPS_PERSIST_FAILED', cause: e });
  }
  return obj;
}
function safeId(id, code = 'BAD_EXAM_ID') {
  const s = String(id || '');
  if (!/^[A-Za-z0-9._-]{4,140}$/.test(s) || s.includes('..')) throw Object.assign(new Error(code), { code });
  return s;
}
function bjDateStr(d) {
  // 以北京时间取 YYYY-MM-DD
  const t = new Date(d).getTime() + 8 * 3600000;
  return new Date(t).toISOString().slice(0, 10);
}
function addDaysStr(date, days) {
  const d = new Date(String(date) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
}
function endOfDayBj(date) { return date + ' 23:59:59'; } // 口径字符串（与 feed validUntil 一致）

const RUNNER_ERROR_STATUS = Object.freeze({
  BAD_EXAM_ID: 400, BAD_ANSWER_META: 400, IDEMPOTENCY_KEY_REQUIRED: 400, IDEMPOTENCY_KEY_INVALID: 400,
  PAPER_NOT_FOUND: 404, ANSWER_NOT_FOUND: 404, ATTEMPT_NOT_FOUND: 404,
  ILLEGAL_TRANSITION: 409, ATTEMPT_CONFLICT: 409, REVIEW_CONFLICT: 409, ANSWER_ATTEMPT_CONFLICT: 409,
  DUP_ANSWER_FETCH: 409, ANSWER_KEY_CONTRACT_MISMATCH: 409, IDEMPOTENCY_CONFLICT: 409,
  ATTEMPT_NOT_ALLOWED_IN_STATE: 409, RESUME_NOT_READY: 409, RESUME_INCOMPLETE: 409,
  RUNNER_TRANSITION_NOT_ALLOWED: 403, SCHEDULER_STATE_CORRUPT: 409,
  SELF_REVIEW_FORBIDDEN: 403, EMERGENCY_GRANT_MISSING: 403, EMERGENCY_GRANT_EXPIRED: 403,
  EMERGENCY_GRANT_SCOPE_MISMATCH: 403, EMERGENCY_REVIEWER_NOT_ALLOWED: 403,
  REVIEWER_IDENTITY_INVALID: 403, REVIEWER_NOT_ALLOWED_FOR_MODE: 403,
  DOUBLE_REVIEW_INCOMPLETE: 409, REVIEW_DISPUTED: 409,
});
function runnerHttpStatus(code) { return RUNNER_ERROR_STATUS[code] || 400; }
function stableJson(v) {
  if (v == null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
}
function stripVolatileReview(r) {
  if (!r || typeof r !== 'object') return r;
  const o = Object.assign({}, r);
  delete o.reviewPass;
  return o;
}

class ExamV17Ops {
  constructor(opts = {}) {
    this.root = path.resolve(opts.root || path.join(__dirname, '..'));
    this.ledgerDir = path.resolve(opts.ledgerDir || path.join(this.root, 'exam', 'ledger'));
    this.opsStateDir = path.join(this.ledgerDir, 'v17-ops-state');
    this.preopenDir = path.join(this.ledgerDir, 'v17-preopen');
    this.paperMetaDir = path.join(this.ledgerDir, 'v17-paper-meta');
    this.idemDir = path.join(this.paperMetaDir, '_idempotency');
    this.ttlIdemDir = path.join(this.ledgerDir, 'v17-ops-idempotency');
    this.runnerIdemDir = path.join(this.ledgerDir, 'v17-runner-api-idem');
    this.schedulerStateFile = path.join(this.ledgerDir, 'v17-scheduler-state.json');
    this.projectionFile = path.join(this.ledgerDir, 'v17-modules-projection.json');
    this.store = opts.store || new V.PaperStore(path.join(this.root, 'exam', 'papers', 'v17'));
    this.answerStore = opts.answerStore || new V.AnswerStore(path.join(this.root, 'exam', 'answers', 'shared'));
    this.config = opts.config || EP.safeLoadRunnerConfig({ configPath: opts.configPath }) || {};
    this._rulesCache = opts.rules || null;
    this._mappingCache = opts.mapping || null;
    this._lock = Promise.resolve();
    for (const d of [this.opsStateDir, this.preopenDir, this.paperMetaDir, this.idemDir, this.ttlIdemDir, this.runnerIdemDir]) fs.mkdirSync(d, { recursive: true });
  }

  _withLock(fn) {
    // 本模块所有操作均为同步文件 I/O + 内存计算，在 Node 单线程内天然串行；直接执行并返回结果（不返回 Promise）。
    return fn();
  }
  _opsFile(examId) { return path.join(this.opsStateDir, safeId(examId) + '.json'); }
  _metaFile(examId) { return path.join(this.paperMetaDir, safeId(examId) + '.json'); }
  _preopenFile(date) { return path.join(this.preopenDir, String(date).replace(/[^0-9-]/g, '') + '.json'); }
  readOpsState(examId) { return readJson(this._opsFile(examId)); }
  readPaperMeta(examId) { return readJson(this._metaFile(examId)); }
  readPreopen(date) { return readJson(this._preopenFile(date)); }

  _rules() {
    if (this._rulesCache) return this._rulesCache;
    try { this._rulesCache = JSON.parse(fs.readFileSync(path.join(this.root, 'config', 'exam-rules.json'), 'utf8')); } catch (e) { this._rulesCache = {}; }
    return this._rulesCache;
  }
  _mapping() {
    if (this._mappingCache) return this._mappingCache;
    const r = LM.loadTtlMapping({ root: this.root, config: this.config, rules: this._rules() });
    this._mappingCache = r.ok ? r.mapping : null;
    return this._mappingCache;
  }

  _listPapers() {
    const dir = this.store && this.store.dir;
    if (!dir || !fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => readJson(path.join(dir, f))).filter(Boolean);
  }
  _writeOpsState(examId, patch) {
    const old = this.readOpsState(examId) || { examId, createdAt: nowIso() };
    const next = Object.assign(old, patch, { updatedAt: nowIso() });
    writeJsonAtomic(this._opsFile(examId), next);
    return next;
  }

  // -------------------- 投影 --------------------
  updateProjection(now) {
    const papers = this._listPapers();
    const modules = {};
    for (const m of V.MODULE_IDS_24) modules[m] = { moduleId: m, total: 0, states: {}, terminal: 0, nonTerminal: 0, updatedAt: nowIso(now) };
    for (const p of papers) {
      const m = modules[p.moduleId];
      if (!m) continue;
      m.total += 1;
      m.states[p.state] = (m.states[p.state] || 0) + 1;
      if (TERMINAL.has(p.state)) m.terminal += 1; else m.nonTerminal += 1;
    }
    const proj = {
      schemaVersion: 'v17-modules-projection-v1', generatedAt: nowIso(now),
      ruleVersion: RULE_VERSION, moduleCount: V.MODULE_IDS_24.length, modules,
    };
    writeJsonAtomic(this.projectionFile, proj);
    return proj;
  }
  readProjection() { return readJson(this.projectionFile); }

  // -------------------- TTL 计算 --------------------
  _computeValidUntil(moduleId, operatingDate) {
    const rules = this._rules();
    const ttl = (rules.ttl && rules.ttl.market) || { kind: 'calendarDays', days: 1 };
    const opinion = (rules.ttl && rules.ttl.opinion) || { kind: 'calendarDays', days: 30, endOfDay: true };
    if (['M038', 'M039', 'M046', 'M052'].includes(moduleId)) return endOfDayBj(addDaysStr(operatingDate, opinion.days || 30));
    // 行情类：下一交易日 09:15；失败则 24h 后
    try {
      const C = require('./cnTradingCalendar');
      const next = C.nextTradingDay(operatingDate);
      return next + ' ' + (ttl.time || '09:15') + ':00';
    } catch (e) {
      return endOfDayBj(addDaysStr(operatingDate, 1));
    }
  }

  _computeSnapshotTtlExpiry(moduleId, sourceDate) {
    const mp = this._mapping() || {};
    const x = mp[moduleId];
    if (!x) return null;
    const rules = this._rules();
    if (x.mode === 'sameDay') return endOfDayBj(sourceDate);
    if (x.days) return endOfDayBj(addDaysStr(sourceDate, x.days));
    // 逐项按 ttlKey 映射 G4 rules.ttl
    const ttl = rules.ttl && rules.ttl[x.ttlKey];
    if (!ttl) return null;
    if (ttl.kind === 'nextTradingDay') {
      try { const C = require('./cnTradingCalendar'); return C.nextTradingDay(sourceDate) + ' ' + (ttl.time || '09:15') + ':00'; } catch (e) { return endOfDayBj(addDaysStr(sourceDate, 1)); }
    }
    if (Number(ttl.days) > 0) return endOfDayBj(addDaysStr(sourceDate, ttl.days));
    return null;
  }

  _safeRelativeFile(rel) {
    const raw = String(rel == null ? '' : rel).trim();
    if (!raw || path.isAbsolute(raw) || raw.includes('\0')) return null;
    const norm = raw.replace(/\\/g, '/');
    if (norm.split('/').some((s) => s === '..')) return null;
    let abs = path.resolve(this.root, norm);
    const roots = [path.resolve(this.root) + path.sep];
    if (!roots.some((r) => abs.startsWith(r))) return null;
    if (!fs.existsSync(abs)) {
      // 兼容相对 exam/ 的持久路径写法
      const alt = path.resolve(this.root, 'exam', norm);
      if (alt.startsWith(path.resolve(this.root) + path.sep) && fs.existsSync(alt)) abs = alt; else return null;
    }
    try { if (fs.lstatSync(abs).isSymbolicLink() || !fs.statSync(abs).isFile()) return null; } catch (_) { return null; }
    return { abs, rel: path.relative(this.root, abs).replace(/\\/g, '/') };
  }

  _readBackfillContent(abs, attemptId) {
    let raw;
    try { raw = fs.readFileSync(abs, 'utf8'); } catch (e) { return null; }
    let parsed;
    try { parsed = JSON.parse(raw); } catch (e) { return null; }
    let content = parsed;
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.attempts)) {
      const att = parsed.attempts.find((a) => a && a.attemptId === attemptId) || null;
      if (att) {
        for (const k of ['formattedAnswer', 'answer', 'data', 'content', 'backfill']) {
          if (att[k] !== undefined && att[k] !== null) { content = att[k]; break; }
        }
        if (content === parsed) { content = Object.assign({}, att); delete content.review; }
      }
    } else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const k of ['formattedAnswer', 'backfill', 'content', 'data']) {
        if (parsed[k] !== undefined && parsed[k] !== null) { content = parsed[k]; break; }
      }
    }
    let contentHash;
    try { contentHash = V.sha256Hex(V.canonicalize(content)); } catch (e) { return null; }
    return { contentHash, contentDigestSource: 'jcs' };
  }

  /** 从 Paper/attempt/meta/answerRefs/AnswerStore 解析实际落盘回填路径（相对路径，禁合成） */
  _resolveBackfillPath(p, meta, attemptId) {
    const rels = [];
    const push = (v) => {
      if (v == null) return;
      if (typeof v === 'string') { if (v.trim()) rels.push(v.trim()); return; }
      if (typeof v === 'object') {
        for (const k of ['backfillRef', 'path', 'ref', 'formattedAnswerRef', 'answerRef', 'file']) {
          if (typeof v[k] === 'string' && v[k].trim()) { rels.push(v[k].trim()); break; }
        }
      }
    };
    push(p && p.backfillRef); push(p && p.backfillPath); push(meta && meta.backfillRef);
    const attempts = [].concat(Array.isArray(p && p.attempts) ? p.attempts : [], [Object.assign({}, p || {})]);
    for (const a of attempts) {
      if (a && attemptId && a.attemptId && a.attemptId !== attemptId) continue;
      if (a) { push(a.backfillRef); push(a.backfillPath); push(a.formattedAnswerRef); push(a.contentRef); }
    }
    if (Array.isArray(p && p.answerRefs)) {
      for (const ar of p.answerRefs) {
        if (ar && attemptId && ar.attemptId && ar.attemptId !== attemptId) continue;
        push(ar);
      }
    }
    // AnswerStore 扫描：按 sourceExamId/moduleBindings + attempt 匹配唯一答卷文件
    const dir = this.answerStore && this.answerStore.dir;
    if (dir && fs.existsSync(dir)) {
      let files = [];
      try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch (e) { files = []; }
      for (const f of files) {
        const abs = path.join(dir, f);
        let obj = null;
        try { obj = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch (e) { continue; }
        if (!obj || typeof obj !== 'object') continue;
        const examMatch = obj.sourceExamId === p.examId || obj.sourceExamId === p.examId + '.json' ||
          (Array.isArray(obj.moduleBindings) && obj.moduleBindings.some((b) => b && b.examId === p.examId));
        if (!examMatch) continue;
        const attMatch = !attemptId || obj.sourceAttemptId === attemptId || obj.activeAttemptId === attemptId ||
          (Array.isArray(obj.attempts) && obj.attempts.some((a) => a && a.attemptId === attemptId));
        if (!attMatch) continue;
        rels.push(path.relative(this.root, abs).replace(/\\/g, '/'));
      }
    }
    const resolved = [];
    const seen = new Set();
    for (const r of rels) {
      const s = this._safeRelativeFile(r);
      if (!s) continue;
      if (seen.has(s.abs)) continue;
      seen.add(s.abs);
      resolved.push(s);
    }
    return resolved;
  }

  /**
   * 3005 服务端重算 M036 inputSnapshots；不信任 runner 自带 snapshots。
   * backfillRef 指向真实落盘回填文件；contentHash 从该文件内容按 JCS 重算。
   */
  recomputeInputSnapshots(subjectKey, operatingDate, now) {
    if (!this._mapping()) return { ok: false, code: 'CONFIG_MISSING', blockedModules: DEP_MODULES.slice(), blockedReason: 'CONFIG_MISSING' };
    const papers = this._listPapers();
    const t = now ? new Date(now).getTime() : Date.now();
    const snaps = [];
    const missing = [];
    for (const m of DEP_MODULES) {
      let cands = papers.filter((p) => p && p.moduleId === m && p.state === '已回填');
      if (subjectKey) cands = cands.filter((p) => !p.scopeKey || p.scopeKey === subjectKey);
      const withDate = cands.map((p) => ({ p, meta: this.readPaperMeta(p.examId) || {} }))
        .map((x) => Object.assign(x, { date: x.meta.operatingDate || x.p.operatingDate || x.p.tradeDate || null }))
        .filter((x) => x.date);
      let pool = withDate;
      if (m === 'M037') pool = withDate.filter((x) => x.date === operatingDate);
      else {
        if (!pool.length) { missing.push(m); continue; }
        const maxDate = pool.map((x) => x.date).sort().pop();
        pool = pool.filter((x) => x.date === maxDate);
      }
      if (!pool.length) { missing.push(m); continue; }
      const resolvedPool = [];
      for (const x of pool) {
        const p = x.p;
        const attemptId = p.activeAttemptId || (Array.isArray(p.attempts) && p.attempts.length ? p.attempts[p.attempts.length - 1].attemptId : null);
        if (!attemptId) continue;
        const files = this._resolveBackfillPath(p, x.meta, attemptId);
        if (!files.length) continue;
        const variants = [];
        for (const f of files) {
          const c = this._readBackfillContent(f.abs, attemptId);
          if (!c) continue;
          variants.push({ file: f, contentHash: c.contentHash });
        }
        if (!variants.length) continue;
        const uniqHashes = new Set(variants.map((v) => v.contentHash));
        if (uniqHashes.size > 1 || variants.length > 1) {
          // 同一候选卷解析到多个落盘路径/内容：歧义
          if (variants.length > 1) return { ok: false, code: 'DEPENDENCY_SOURCE_AMBIGUOUS', blockedModules: [m], blockedReason: 'DEPENDENCY_SOURCE_AMBIGUOUS:' + m };
        }
        const v = variants[0];
        const ttlExpiry = this._computeSnapshotTtlExpiry(m, x.date);
        if (!ttlExpiry) return { ok: false, code: 'CONFIG_MISSING', blockedModules: [m], blockedReason: 'CONFIG_MISSING' };
        resolvedPool.push({
          p, date: x.date, attemptId, backfillRef: v.file.rel, contentHash: v.contentHash, ttlExpiry,
        });
      }
      if (!resolvedPool.length) { missing.push(m); continue; }
      const uniq = new Set(resolvedPool.map((x) => x.p.examId + '|' + x.attemptId + '|' + x.contentHash));
      if (uniq.size > 1) return { ok: false, code: 'DEPENDENCY_SOURCE_AMBIGUOUS', blockedModules: [m], blockedReason: 'DEPENDENCY_SOURCE_AMBIGUOUS:' + m };
      const x = resolvedPool[0];
      const expMs = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(x.ttlExpiry)
        ? new Date(x.ttlExpiry.replace(' ', 'T') + '+08:00').getTime() : new Date(x.ttlExpiry).getTime();
      if (!Number.isFinite(expMs) || expMs <= t) { missing.push(m); continue; }
      snaps.push({
        sourceModuleId: m, sourceExamId: x.p.examId, sourceAttemptId: x.attemptId,
        backfillRef: x.backfillRef, sourceDataDate: x.date, ttlExpiry: x.ttlExpiry, contentHash: x.contentHash,
      });
    }
    if (missing.length) return { ok: false, code: 'DEPENDENCY_UNMET', blockedModules: missing, blockedReason: 'DEPENDENCY_UNMET:' + missing.join(',') };
    const digest = V.sha256Hex(V.canonicalize(snaps));
    return { ok: true, code: null, snapshots: snaps, digest, blockedModules: [], blockedReason: null };
  }

  // -------------------- 受控建卷 --------------------
  createPaperFromRequest(body = {}, opts = {}) {
    return this._withLock(() => this._createPaperFromRequestUnlocked(body, opts));
  }
  _createPaperFromRequestUnlocked(body, opts = {}) {
    const examId = String(body.examId || '');
    try { safeId(examId); } catch (e) { return { ok: false, code: 'BAD_EXAM_ID' }; }
    const moduleId = String(body.moduleId || '');
    if (!V.MODULE_IDS_24.includes(moduleId)) return { ok: false, code: 'MODULE_REGISTRY_MISMATCH' };
    if (!body.routeId || !body.subjectKey || !body.operatingDate) return { ok: false, code: 'PAPER_META_REQUIRED' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.operatingDate))) return { ok: false, code: 'BAD_OPERATING_DATE' };
    const idemKey = String(body.idempotencyKey || body.idempotency_key || '');
    if (!idemKey) return { ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED' };
    const reqHash = sha256Text(V.canonicalize({
      examId, moduleId, routeId: body.routeId, subjectKey: body.subjectKey, operatingDate: body.operatingDate,
      slot: body.slot || null, renderedRelPath: body.renderedRelPath || null, paperSha256: body.paperSha256 || null,
    }));
    const idemFile = path.join(this.idemDir, sha256Text(idemKey) + '.json');
    const oldIdem = readJson(idemFile);
    if (oldIdem) {
      if (oldIdem.requestHash !== reqHash) return { ok: false, code: 'IDEMPOTENCY_CONFLICT' };
      return Object.assign({}, oldIdem.response, { noop: true, idempotentReplay: true });
    }
    if (!body.renderedRelPath || !body.paperSha256) return { ok: false, code: 'PAPER_RENDER_REQUIRED' };
    let rendered;
    try { rendered = R.readRenderedPaper(this.root, body.renderedRelPath); } catch (e) { return { ok: false, code: 'BAD_RENDER_PATH', message: e.message }; }
    if (!rendered) return { ok: false, code: 'PAPER_HASH_MISMATCH', message: 'rendered file missing' };
    if (rendered.paperSha256 !== String(body.paperSha256).toLowerCase()) return { ok: false, code: 'PAPER_HASH_MISMATCH' };

    const now = opts.now || new Date();
    let snapshots = [];
    let snapshotDigest = null;
    let blockedReason = null;
    if (moduleId === 'M036') {
      const sr = this.recomputeInputSnapshots(body.subjectKey, body.operatingDate, now);
      if (!sr.ok) {
        if (sr.code === 'CONFIG_MISSING') return { ok: false, code: 'CONFIG_MISSING', blockedReason: 'CONFIG_MISSING' };
        if (sr.code === 'DEPENDENCY_SOURCE_AMBIGUOUS') return { ok: false, code: sr.code, blockedReason: sr.blockedReason || 'DEPENDENCY_SOURCE_AMBIGUOUS' };
        return { ok: false, code: 'DEPENDENCY_UNMET', blockedReason: sr.blockedReason || ('DEPENDENCY_UNMET:' + sr.blockedModules.join(',')) };
      }
      snapshots = sr.snapshots; snapshotDigest = sr.digest;
    }
    const validUntil = this._computeValidUntil(moduleId, body.operatingDate);
    const meta = {
      schemaVersion: 'v17-paper-meta-v1', examId, moduleId, routeId: body.routeId, subjectKey: body.subjectKey,
      operatingDate: body.operatingDate, slot: body.slot || null,
      renderedRelPath: rendered.renderedRelPath, paperSha256: rendered.paperSha256,
      inputSnapshots: snapshots, inputSnapshotDigest: snapshotDigest,
      validUntil, computedAt: nowIso(now), routeVersion: body.routeVersion || null,
      countsPreopen: body.countsPreopen !== false, priorityClass: body.priorityClass || 'normal',
    };
    const oldMeta = this.readPaperMeta(examId);
    if (oldMeta) {
      if (oldMeta.paperSha256 !== meta.paperSha256 || oldMeta.moduleId !== moduleId || oldMeta.routeId !== meta.routeId || oldMeta.subjectKey !== meta.subjectKey) {
        return { ok: false, code: 'EXAM_ID_CONFLICT' };
      }
      if ((oldMeta.inputSnapshotDigest || null) !== meta.inputSnapshotDigest) return { ok: false, code: 'INPUT_SNAPSHOT_CONFLICT' };
      const existingPaper = this.store.read(examId);
      const response = { ok: true, code: null, paper: existingPaper, meta: oldMeta, noop: true };
      writeJsonAtomic(idemFile, { idemKey, requestHash: reqHash, response, createdAt: nowIso(now) });
      return response;
    }
    writeJsonAtomic(this._metaFile(examId), meta);
    const created = this.store.createPaper({
      examId, moduleId, routeId: body.routeId, scopeKey: body.subjectKey, tradeDate: body.operatingDate,
      slot: body.slot || null, examIdempotencyKey: idemKey, promptId: body.promptId || null,
      schemaId: body.schemaId || null, priorityClass: body.priorityClass || 'normal',
      assignedSymbols: body.subjectKey && /^\d{6}$/.test(String(body.subjectKey)) ? [body.subjectKey] : [],
    });
    this._writeOpsState(examId, { examId, moduleId, routeId: body.routeId, operatingDate: body.operatingDate, priorityClass: body.priorityClass || 'normal', boundaryBranch: null, undispatchedClosed: false });
    this.updateProjection(now);
    const response = { ok: true, code: null, paper: created.paper, meta, noop: created.reused === true };
    writeJsonAtomic(idemFile, { idemKey, requestHash: reqHash, response, createdAt: nowIso(now) });
    return response;
  }

  getPaper(examId) {
    try { safeId(examId); } catch (e) { return { ok: false, code: 'BAD_EXAM_ID' }; }
    const paper = this.store.read(examId);
    const meta = this.readPaperMeta(examId);
    if (!paper && !meta) return { ok: false, code: 'PAPER_NOT_FOUND' };
    return { ok: true, paper, meta, opsState: this.readOpsState(examId) };
  }

  // -------------------- 09:00 边界（R3-B2 例外写死） --------------------
  _journalHasSendStarted(examId, journal, operatingDate) {
    try {
      if (journal && typeof journal.hasSendStarted === 'function') return !!journal.hasSendStarted(examId);
      if (journal && Array.isArray(journal.read)) { /* noop */ }
      if (journal && typeof journal.listFiles === 'function' && typeof journal.read === 'function') {
        const files = journal.listFiles();
        for (const f of files) {
          const date = f.replace(/^journal-/, '').replace(/\.jsonl$/, '');
          const rows = journal.read(date) || [];
          if (rows.some((r) => r && r.examId === examId && (r.type === 'send_started' || r.event === 'send_started' || r.sendStatus === 'send_started'))) return true;
        }
      }
      if (Array.isArray(journal)) return journal.some((r) => r && r.examId === examId && (r.type === 'send_started' || r.event === 'send_started' || r.sendStatus === 'send_started'));
    } catch (e) { /* 日志读失败不推翻 PaperStore 权威 */ }
    return false;
  }
  _paperOperatingDate(p) {
    const meta = this.readPaperMeta(p.examId) || {};
    return meta.operatingDate || p.operatingDate || p.tradeDate || (p.createdAt || '').slice(0, 10) || null;
  }
  _neverDispatchedInPaperStore(p) {
    if (!p) return false;
    if (Array.isArray(p.attempts) && p.attempts.length > 0) return false;
    if (p.activeAttemptId) return false;
    const bad = new Set(['已出卷', '作答中', '校验中', '待续跑']);
    if (Array.isArray(p.history) && p.history.some((h) => bad.has(h && (h.to || h.state)))) return false;
    return p.state === '待出卷';
  }
  // 第12轮 13 v4 §4：离线开机延后窗口按交易日计数（不含起始运营日，含当前边界日）
  _tradingDaysSince(fromDate, toDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fromDate || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(toDate || ''))) return 0;
    if (fromDate >= toDate) return 0;
    let cur = toDate;
    let n = 0;
    try {
      for (let i = 0; i < 400 && cur > fromDate; i++) {
        if (CT.isTradingDay(cur)) n++;
        const prev = CT.previousTradingDay(cur);
        if (!prev || prev >= cur) break;
        cur = prev;
      }
      return n;
    } catch (e) {
      const ms = new Date(toDate + 'T00:00:00Z').getTime() - new Date(fromDate + 'T00:00:00Z').getTime();
      return Math.max(0, Math.round(ms / 86400000));
    }
  }
  _offlineBootSource(opts = {}) {
    return opts.offlineBoot === true || opts.trigger === 'startup' || opts.source === 'startup' || opts.bootSource === 'startup';
  }
  _transitionSafely(examId, to, meta, errors) {
    try {
      return { ok: true, paper: this.store.transition(examId, to, meta) };
    } catch (e) {
      errors.push({ examId, to, code: e.code || 'TRANSITION_FAILED', message: e.message });
      return { ok: false, code: e.code || 'TRANSITION_FAILED', message: e.message };
    }
  }

  onBoundary(operatingDate, opts = {}) {
    return this._withLock(() => this._onBoundaryUnlocked(operatingDate, opts));
  }
  _onBoundaryUnlocked(operatingDate, opts = {}) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(operatingDate || ''))) return { ok: false, code: 'BAD_OPERATING_DATE' };
    const idemKey = opts.idempotencyKey || sha256Text('v17ops|boundary|' + operatingDate + '|' + RULE_VERSION);
    const file = this._preopenFile(operatingDate);
    const old = readJson(file);
    if (old && old.boundary && old.boundary.idempotencyKey === idemKey) {
      return Object.assign({ ok: true, noop: true, idempotencyKey: idemKey }, old.boundary.result || {});
    }
    const now = opts.now || new Date();
    const errors = [];
    const processed = [];
    const papers = this._listPapers();
    for (const p of papers) {
      if (!p || !p.examId) continue;
      const pDate = this._paperOperatingDate(p);
      // 只处理前运营日（严格早于当前边界运营日）记录
      if (!pDate || pDate >= operatingDate) continue;
      if (TERMINAL.has(p.state)) continue;
      const meta = this.readPaperMeta(p.examId) || {};
      const priorityClass = (meta.priorityClass || p.priorityClass || 'normal');
      // B-1：执行 G4 前从持久 ops-state 回填，避免连续边界/重跑丢失历史 carry / TTL 证据
      const prior = this.readOpsState(p.examId) || {};
      const priorCarryDays = Number(prior.carryOverDays || 0);
      const priorReasonCodes = Array.isArray(prior.reasonCodes) ? prior.reasonCodes.filter(Boolean) : [];
      let task = Object.assign({}, p, {
        moduleId: p.moduleId, priorityClass, operatingDate: pDate,
        countsPreopen: meta.countsPreopen !== false,
      });
      if (Number.isFinite(priorCarryDays) && priorCarryDays > 0) {
        task.carryOverDays = priorCarryDays;
        task.carriedOver = true;
      }
      if (priorReasonCodes.length) task.reasonCodes = priorReasonCodes.slice();
      if (prior.ttlExpired === true) task.ttlExpired = true;
      if (prior.priorityHardMissed === true) task.priorityHardMissed = true;
      // 第12轮 13 v4 §4：离线开机 startup 补跑的 09:00 边界不关闭从未派发的 normal，只持久化延后标记
      const offlineSource = this._offlineBootSource(opts);
      if (priorityClass !== 'priority' && this._neverDispatchedInPaperStore(p)) {
        const deferred = prior.offlineBootDeferred === true;
        if (offlineSource) {
          const merged = Array.from(new Set(priorReasonCodes.concat(['OFFLINE_BOOT_DEFERRED'])));
          this._writeOpsState(p.examId, {
            examId: p.examId, moduleId: p.moduleId, operatingDate: pDate,
            offlineBootDeferred: true,
            offlineBootDeferredAt: prior.offlineBootDeferredAt || nowIso(now),
            offlineBootDeferredOperatingDate: operatingDate,
            reasonCodes: merged,
            boundaryBranch: 'offline_boot_deferred',
            undispatchedClosed: false, carriedOver: false, carryOverDays: 0,
            boundaryProcessedAt: nowIso(now), boundaryOperatingDate: operatingDate,
          });
          processed.push({ examId: p.examId, from: p.state, to: p.state, branch: 'offline_boot_deferred', code: 'OFFLINE_BOOT_DEFERRED' });
          continue;
        }
        if (deferred) {
          const maxWin = Number((this.config && this.config.scheduler && this.config.scheduler.startupCatchUp && this.config.scheduler.startupCatchUp.maxBoundaryReplayTradingDays) || 10);
          const days = this._tradingDaysSince(pDate, operatingDate);
          if (days > maxWin) {
            const codes = Array.from(new Set(priorReasonCodes.concat(['OFFLINE_BOOT_WINDOW_EXCEEDED'])));
            const tr = this._transitionSafely(p.examId, '未交卷', { reason: 'OFFLINE_BOOT_WINDOW_EXCEEDED', code: 'OFFLINE_BOOT_WINDOW_EXCEEDED' }, errors);
            if (tr.ok) {
              this._writeOpsState(p.examId, {
                examId: p.examId, moduleId: p.moduleId, operatingDate: pDate,
                reasonCodes: codes, transitionCode: 'OFFLINE_BOOT_WINDOW_EXCEEDED',
                carriedOver: false, carryOverDays: Number(priorCarryDays || 0),
                undispatchedClosed: true, boundaryBranch: 'offline_boot_window_exceeded',
                offlineBootDeferred: true, offlineBootWindowExceeded: true,
                offlineBootWindowDays: days, offlineBootClosedAt: nowIso(now),
                boundaryProcessedAt: nowIso(now), boundaryOperatingDate: operatingDate,
              });
              processed.push({ examId: p.examId, from: p.state, to: '未交卷', branch: 'offline_boot_window_exceeded', code: 'OFFLINE_BOOT_WINDOW_EXCEEDED', days });
            }
            continue;
          }
          // 仍处于窗口内：即使后续 online boundary 也不能按普通未派发关闭
          this._writeOpsState(p.examId, {
            examId: p.examId, moduleId: p.moduleId, operatingDate: pDate,
            offlineBootDeferred: true,
            boundaryBranch: 'offline_boot_deferred_kept',
            undispatchedClosed: false,
            boundaryProcessedAt: nowIso(now), boundaryOperatingDate: operatingDate,
          });
          processed.push({ examId: p.examId, from: p.state, to: p.state, branch: 'offline_boot_deferred_kept', days });
          continue;
        }
        // 在线边界 R3-B2 例外：normal 且 待出卷 且从未派发 → 直接合法迁移 待出卷→未交卷
        const journalSays = this._journalHasSendStarted(p.examId, opts.journal, operatingDate);
        const sourceConflict = journalSays ? { journalSendStarted: true, paperStoreAuthoritative: 'never_dispatched', evidence: 'PaperStore attempts/activeAttemptId/history' } : null;
        const tr = this._transitionSafely(p.examId, '未交卷', { reason: 'UNDISPATCHED_NORMAL_NOT_CARRIED', code: 'UNDISPATCHED_NORMAL_NOT_CARRIED' }, errors);
        if (tr.ok) {
          this._writeOpsState(p.examId, {
            examId: p.examId, moduleId: p.moduleId, operatingDate: pDate,
            reasonCodes: ['UNDISPATCHED_NORMAL_NOT_CARRIED'], transitionCode: 'UNDISPATCHED_NORMAL_NOT_CARRIED',
            carriedOver: false, carryOverDays: 0, undispatchedClosed: true,
            boundaryBranch: 'undispatched_normal_close', priorityHardMissed: false,
            sourceConflict, boundaryProcessedAt: nowIso(now), boundaryOperatingDate: operatingDate,
          });
          processed.push({ examId: p.examId, from: p.state, to: '未交卷', branch: 'undispatched_normal_close', code: 'UNDISPATCHED_NORMAL_NOT_CARRIED' });
        }
        continue;
      }
      // 其余交 V.applyOperatingDayBoundary 计算（按 155 原语义）
      const out = V.applyOperatingDayBoundary([task], { operatingDate: pDate, date: pDate, now })[0];
      if (!out || out.state === p.state) continue;
      const reason = out.reason || (priorityClass === 'priority' ? 'OPERATING_DAY_CUTOFF' : (out.state === '待续跑' ? 'OPERATING_DAY_CARRIED_OVER' : 'OPERATING_DAY_CUTOFF'));
      const tr = this._transitionSafely(p.examId, out.state, { reason, code: out.reason || null }, errors);
      if (!tr.ok) continue;
      const branch = priorityClass === 'priority' ? 'priority_cutoff' : (out.state === '待续跑' ? 'normal_carryover' : 'normal_terminal');
      const outCodes = Array.isArray(out.reasonCodes) ? out.reasonCodes.slice() : (out.reason ? [out.reason] : []);
      const mergedCodes = [];
      for (const c of priorReasonCodes.concat(outCodes)) {
        if (c && !mergedCodes.includes(c)) mergedCodes.push(c);
      }
      const newTtlExpired = prior.ttlExpired === true || out.ttlExpired === true;
      if (out.state === '待续跑' && mergedCodes.includes('TTL_EXPIRED') === false && newTtlExpired === true) mergedCodes.push('TTL_EXPIRED');
      if (out.state === '未交卷' && newTtlExpired === true && mergedCodes.includes('TTL_EXPIRED') === false) mergedCodes.push('TTL_EXPIRED');
      if (out.state === '未交卷' && mergedCodes.includes('CARRYOVER_EXPIRED') === false && Number(priorCarryDays || 0) >= 1 && out.reason === 'CARRYOVER_EXPIRED') mergedCodes.push('CARRYOVER_EXPIRED');
      const newCarryDays = Number(out.carryOverDays || 0) > 0 ? Number(out.carryOverDays) : (out.state === '待续跑' ? Math.max(1, Number(priorCarryDays || 0)) : Number(priorCarryDays || 0));
      const patch = {
        examId: p.examId, moduleId: p.moduleId, operatingDate: pDate,
        boundaryBranch: branch, boundaryProcessedAt: nowIso(now), boundaryOperatingDate: operatingDate,
        reasonCodes: Array.from(new Set(mergedCodes)),
        transitionCode: out.reason || null,
        carriedOver: out.state === '待续跑' ? true : false,
        carryOverDays: newCarryDays,
        priorityHardMissed: out.priorityHardMissed === true || prior.priorityHardMissed === true,
        undispatchedClosed: false,
        ttlExpired: newTtlExpired,
        capacityExceeded: out.capacityExceeded === true || prior.capacityExceeded === true,
      };
      this._writeOpsState(p.examId, patch);
      processed.push({ examId: p.examId, from: p.state, to: out.state, branch, reason: out.reason || null });
    }
    const projection = this.updateProjection(now);
    const result = { ok: errors.length === 0, code: errors.length ? 'BOUNDARY_TRANSITION_FAILED' : null, idempotencyKey: idemKey, operatingDate, processed, errors, projectionAt: projection.generatedAt };
    const next = Object.assign({}, old || {}, {
      operatingDate,
      boundary: { idempotencyKey: idemKey, ruleVersion: RULE_VERSION, finishedAt: nowIso(now), result },
    });
    // 含 errors 的失败结果不得永久缓存为幂等成功，允许下一 tick 重试
    if (errors.length === 0) {
      try { writeJsonAtomic(file, next); }
      catch (e) { return Object.assign({ noop: false }, result, { ok: false, code: 'OPS_PERSIST_FAILED', errors: errors.concat([{ examId: null, code: 'OPS_PERSIST_FAILED', message: e && e.message }]) }); }
    }
    return Object.assign({ noop: false }, result);
  }

  // -------------------- 09:20 三态 --------------------
  onPreopen(operatingDate, opts = {}) {
    return this._withLock(() => this._onPreopenUnlocked(operatingDate, opts));
  }
  _onPreopenUnlocked(operatingDate, opts = {}) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(operatingDate || ''))) return { ok: false, code: 'BAD_OPERATING_DATE' };
    const idemKey = opts.idempotencyKey || sha256Text('v17ops|preopen|' + operatingDate + '|' + RULE_VERSION);
    const file = this._preopenFile(operatingDate);
    const old = readJson(file);
    if (old && old.preopen && old.preopen.idempotencyKey === idemKey) {
      return Object.assign({ ok: true, noop: true, idempotencyKey: idemKey }, old.preopen.result || {});
    }
    const now = opts.now ? new Date(opts.now) : new Date();
    const tasks = [];
    const metaBy = new Map();
    for (const p of this._listPapers()) {
      const meta = this.readPaperMeta(p.examId) || {};
      metaBy.set(p.examId, meta);
      const pDate = meta.operatingDate || p.operatingDate || p.tradeDate || null;
      if (pDate !== operatingDate) continue;
      tasks.push(Object.assign({}, p, {
        moduleId: p.moduleId, priorityClass: meta.priorityClass || p.priorityClass || 'normal',
        operatingDate: pDate, countsPreopen: meta.countsPreopen !== false,
        backfillStatus: p.state === '已回填' ? 'done' : undefined,
      }));
    }
    const ev = V.evaluatePreopenBackfill(tasks, { now, targetDate: operatingDate });
    if (!ev.evaluated) {
      // 09:20 前绝不落幂等结果；否则会锁死后续 09:20 的正式判定
      return {
        ok: true, noop: false, code: 'PREOPEN_NOT_YET_DUE', idempotencyKey: idemKey, operatingDate,
        evaluated: false, preopenBackfillMissed: null, preopenBackfillSummary: null,
        normalNotBackfilledAt0920: [], items: [],
      };
    }
    const perPaper = {};
    for (const item of (ev.items || [])) {
      const st = this.readOpsState(item.examId) || {};
      const missed = item.backfillStatus === 'missed';
      const isNormal = item.priorityClass !== 'priority';
      this._writeOpsState(item.examId, {
        examId: item.examId, operatingDate,
        preopenBackfill: { status: item.backfillStatus, backfillCompletedAt: item.backfillCompletedAt || null, evaluatedAt: ev.evaluated ? nowIso(now) : null },
        preopenBackfillMissed: missed,
        normalNotBackfilledAt0920: isNormal && missed,
        undispatchedClosed: st.undispatchedClosed === true,
      });
      perPaper[item.examId] = { backfillStatus: item.backfillStatus, preopenBackfillMissed: missed, normalNotBackfilledAt0920: isNormal && missed, undispatchedClosed: st.undispatchedClosed === true };
    }
    const result = {
      ok: true, code: null, idempotencyKey: idemKey, operatingDate,
      evaluated: ev.evaluated, preopenBackfillMissed: ev.preopenBackfillMissed,
      preopenBackfillSummary: ev.preopenBackfillSummary,
      normalNotBackfilledAt0920: ev.normalNotBackfilledAt0920 || [],
      items: ev.items || [], perPaper,
    };
    const next = Object.assign({}, old || {}, {
      operatingDate,
      preopen: { idempotencyKey: idemKey, ruleVersion: RULE_VERSION, finishedAt: nowIso(now), result },
    });
    writeJsonAtomic(file, next);
    return Object.assign({ noop: false }, result);
  }

  // -------------------- TTL --------------------
  _ttlIdemFile(key) { return path.join(this.ttlIdemDir, sha256Text(key) + '.json'); }
  onTtl(opts = {}) {
    return this._withLock(() => this._onTtlUnlocked(opts));
  }
  _onTtlUnlocked(opts = {}) {
    const now = opts.now ? new Date(opts.now) : new Date();
    const globalKey = opts.idempotencyKey ? String(opts.idempotencyKey) : null;
    const globalFile = globalKey ? this._ttlIdemFile(globalKey) : null;
    if (globalKey) {
      const oldG = readJson(globalFile);
      if (oldG && oldG.result) return Object.assign({}, oldG.result, { noop: true, idempotencyKey: globalKey });
    }
    const expired = [];
    const noopPapers = [];
    const processed = [];
    const errors = [];
    for (const p of this._listPapers()) {
      if (!p || !p.examId || TERMINAL.has(p.state)) continue;
      const meta = this.readPaperMeta(p.examId) || {};
      const validUntil = meta.validUntil;
      if (!validUntil) continue;
      const expMs = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(validUntil)
        ? new Date(validUntil.replace(' ', 'T') + '+08:00').getTime() : new Date(validUntil).getTime();
      if (!Number.isFinite(expMs) || expMs > now.getTime()) continue;
      const perKey = 'v17ops|ttl|' + p.examId + '|' + validUntil;
      const idemFile = globalFile || this._ttlIdemFile(perKey);
      const oldIdem = readJson(idemFile);
      if (oldIdem && oldIdem.result) { expired.push(p.examId); noopPapers.push(p.examId); continue; }
      const original = JSON.parse(JSON.stringify(p));
      try {
        const oldState = this.readOpsState(p.examId);
        let nextPaper;
        try {
          nextPaper = this.store.transition(p.examId, '未交卷', { reason: 'TTL_EXPIRED', code: 'TTL_EXPIRED' });
        } catch (te) {
          errors.push({ examId: p.examId, code: te.code || 'TTL_TRANSITION_FAILED', message: te.message });
          continue;
        }
        const reasonCodes = Array.from(new Set(
          (Array.isArray(oldState && oldState.reasonCodes) ? oldState.reasonCodes : []).concat(['CARRYOVER_EXPIRED', 'TTL_EXPIRED'])
        ));
        this._writeOpsState(p.examId, {
          examId: p.examId, ttlExpired: true, ttlExpiredAt: nowIso(now), ttlExpiry: validUntil,
          ttlClosed: true, reasonCodes, transitionCode: 'TTL_EXPIRED', boundaryBranch: 'ttl_expired',
          previousState: original.state,
        });
        writeJsonAtomic(this._ttlIdemFile(perKey), {
          key: perKey, examId: p.examId, validUntil, finishedAt: nowIso(now),
          result: { ok: true, examId: p.examId, from: original.state, to: '未交卷', reasonCodes },
        });
        expired.push(p.examId);
        processed.push({ examId: p.examId, from: original.state, to: nextPaper.state, reasonCodes });
      } catch (e) {
        // 回滚已落盘 PaperStore/ops-state，且不写幂等，下次 tick/启动 sweep 可重试
        try { this.store.write(original); } catch (_) { /* best-effort rollback */ }
        try {
          const cur = this.readOpsState(p.examId);
          if (cur) {
            const restored = Object.assign({}, cur, { ttlExpired: false, ttlClosed: false, lastTtlError: 'OPS_PERSIST_FAILED' });
            this._writeOpsState(p.examId, restored);
          }
        } catch (_) { /* ignore */ }
        errors.push({ examId: p.examId, code: (e && e.code) || 'OPS_PERSIST_FAILED', message: e && e.message });
      }
    }
    if (expired.length || processed.length) {
      try { this.updateProjection(now); } catch (e) { errors.push({ examId: null, code: 'OPS_PERSIST_FAILED', message: e && e.message }); }
    }
    const persistFailed = errors.some((e) => e.code === 'OPS_PERSIST_FAILED' || e.code === 'TTL_TRANSITION_FAILED');
    const result = {
      ok: errors.length === 0,
      code: errors.length ? (persistFailed ? 'OPS_PERSIST_FAILED' : 'TTL_TRANSITION_FAILED') : null,
      expired, processed, noopPapers, noop: expired.length > 0 && noopPapers.length === expired.length,
      errors, checkedAt: nowIso(now),
    };
    if (globalKey && errors.length === 0) {
      try { writeJsonAtomic(globalFile, { key: globalKey, finishedAt: nowIso(now), result }); }
      catch (e) { result.ok = false; result.code = 'OPS_PERSIST_FAILED'; result.errors.push({ examId: null, code: 'OPS_PERSIST_FAILED', message: e && e.message }); }
    }
    return result;
  }

  // -------------------- Runner 受控 API（3005 独占写） --------------------
  _runnerIdemFile(key) { return path.join(this.runnerIdemDir, sha256Text(String(key)) + '.json'); }
  _runnerExec(idempotencyKey, route, resourceId, body, fn) {
    if (!idempotencyKey) return fn();
    return this._withLock(() => {
      const key = String(idempotencyKey);
      const file = this._runnerIdemFile(key);
      const reqDigest = sha256Text(stableJson(body == null ? {} : body));
      const old = readJson(file);
      if (old) {
        if (old.route !== route || old.resourceId !== resourceId || old.requestDigest !== reqDigest) {
          return { ok: false, code: 'IDEMPOTENCY_CONFLICT', status: 409 };
        }
        return Object.assign({}, old.response || {}, { replay: true, status: old.status });
      }
      let resp;
      try { resp = fn(); } catch (e) {
        const code = (e && e.code) || 'RUNNER_OP_FAILED';
        return { ok: false, code, status: runnerHttpStatus(code), message: e && e.message };
      }
      if (resp && resp.ok === false) return Object.assign({}, resp, { status: resp.status || runnerHttpStatus(resp.code) });
      const status = resp.status || 200;
      const response = Object.assign({}, resp, { ok: true, status });
      writeJsonAtomic(file, {
        key, route, resourceId, requestDigest: reqDigest, status, response,
        createdAt: nowIso(new Date()),
      });
      return Object.assign({}, response, { replay: resp && resp.replay === true });
    });
  }

  runnerTransition(examId, body = {}) {
    const to = body.to;
    const allowed = new Set(['已出卷', '作答中', '校验中']);
    if (!to || !allowed.has(to)) {
      return { ok: false, code: 'RUNNER_TRANSITION_NOT_ALLOWED', status: 403, from: null, to: to || null };
    }
    return this._runnerExec(body.idempotencyKey, 'POST /papers/:examId/transition', String(examId), body, () => {
      let pid;
      try { pid = safeId(examId); } catch (e) { return { ok: false, code: 'BAD_EXAM_ID', status: 400 }; }
      const p = this.store.read(pid);
      if (!p) return { ok: false, code: 'PAPER_NOT_FOUND', status: 404 };
      if (p.state === to) return { ok: true, status: 200, noop: true, paper: p, from: p.state, to };
      const from = p.state;
      const okFrom = (from === '待出卷' && to === '已出卷')
        || (from === '已出卷' && to === '作答中')
        || (['已出卷', '作答中', '待续跑'].includes(from) && to === '校验中');
      if (!okFrom) {
        // G4 合法但非 runner 允许的目标，统一 403；其余非法迁移 409
        if (['未交卷', '已回填', '已拒收', '待续跑'].includes(to)) return { ok: false, code: 'RUNNER_TRANSITION_NOT_ALLOWED', status: 403, from, to };
        return { ok: false, code: 'ILLEGAL_TRANSITION', status: 409, from, to };
      }
      try {
        const paper = this.store.transition(pid, to, { reason: body.reason || 'runner_transition', code: body.code || null, meta: body.meta || null });
        return { ok: true, status: 200, paper, from, to };
      } catch (e) {
        const code = (e && e.code) || 'ILLEGAL_TRANSITION';
        return { ok: false, code, status: runnerHttpStatus(code), from, to };
      }
    });
  }

  runnerAttempt(examId, body = {}) {
    const attemptId = String(body.attemptId || '');
    if (!attemptId) return { ok: false, code: 'BAD_REQUEST', status: 400 };
    return this._runnerExec(body.idempotencyKey, 'POST /papers/:examId/attempts', String(examId), body, () => {
      let pid;
      try { pid = safeId(examId); } catch (e) { return { ok: false, code: 'BAD_EXAM_ID', status: 400 }; }
      const p = this.store.read(pid);
      if (!p) return { ok: false, code: 'PAPER_NOT_FOUND', status: 404 };
      const attemptBody = Object.assign({}, body);
      delete attemptBody.idempotencyKey;
      const digest = sha256Text(stableJson(attemptBody));
      const old = (p.attempts || []).find((a) => a.attemptId === attemptId);
      if (old) {
        if (old.runnerDigest && old.runnerDigest !== digest) return { ok: false, code: 'ATTEMPT_CONFLICT', status: 409 };
        return { ok: true, status: 200, paper: p, attempt: old, replay: true };
      }
      if (p.state === '校验中') return { ok: false, code: 'ATTEMPT_NOT_ALLOWED_IN_STATE', status: 409, state: p.state };
      if (!['已出卷', '作答中', '待续跑'].includes(p.state)) {
        return { ok: false, code: 'ATTEMPT_NOT_ALLOWED_IN_STATE', status: 409, state: p.state };
      }
      try {
        const rec = Object.assign({}, attemptBody, { attemptId, runnerDigest: digest });
        const paper = this.store.addAttempt(pid, rec);
        const attempt = paper.attempts.find((a) => a.attemptId === attemptId) || rec;
        return { ok: true, status: 200, paper, attempt, replay: false };
      } catch (e) {
        const code = (e && e.code) || 'ATTEMPT_CONFLICT';
        return { ok: false, code, status: runnerHttpStatus(code) };
      }
    });
  }

  runnerReview(examId, body = {}) {
    const attemptId = String(body.attemptId || '');
    if (!attemptId || !body.review || typeof body.review !== 'object') return { ok: false, code: 'BAD_REQUEST', status: 400 };
    return this._runnerExec(body.idempotencyKey, 'POST /papers/:examId/review', String(examId), body, () => {
      let pid;
      try { pid = safeId(examId); } catch (e) { return { ok: false, code: 'BAD_EXAM_ID', status: 400 }; }
      const p = this.store.read(pid);
      if (!p) return { ok: false, code: 'PAPER_NOT_FOUND', status: 404 };
      const a = (p.attempts || []).find((x) => x.attemptId === attemptId);
      if (!a) return { ok: false, code: 'ATTEMPT_NOT_FOUND', status: 404 };
      const incoming = body.review;
      const takerIdentity = a.takerPlatform || a.platform || p.takerPlatform || p.lanePlatform || null;
      const reviewMode = incoming.reviewMode || incoming.mode || null;
      const emergency = body.emergency === true || incoming.emergency === true || reviewMode === 'emergency_single' ||
        String(takerIdentity || '').startsWith('manual_') || String(takerIdentity || '').startsWith('doubao_emergency');
      if (emergency || reviewMode === 'normal_double_v17') {
        const grantId = body.grantId || incoming.grantId || null;
        const grantStore = new E161.EmergencyStore({ root: this.root });
        const grant = grantId ? grantStore.getGrant(grantId) : null;
        const policy = E161.evaluateReview({
          review: incoming,
          takerIdentity,
          grant,
          examId: pid,
          packageId: body.packageId || incoming.packageId || a.packageId,
          eventId: body.eventId || incoming.eventId || a.eventId,
          source: body.source || incoming.source,
          transport: body.transport || incoming.transport,
        });
        if (!policy.ok) return { ok: false, code: policy.code, status: runnerHttpStatus(policy.code), policy };
        incoming.reviewMode = policy.mode;
        incoming.reviewPass = policy.reviewPass;
        incoming.serverDerived = true;
        if (policy.grantId) incoming.grantId = policy.grantId;
        if (body.eventId) incoming.eventId = body.eventId;
        if (body.packageId) incoming.packageId = body.packageId;
        if (body.source) incoming.source = body.source;
        if (body.transport) incoming.transport = body.transport;
      }
      const incomingDigest = sha256Text(stableJson(stripVolatileReview(incoming)));
      if (a.review) {
        const oldDigest = sha256Text(stableJson(stripVolatileReview(a.review)));
        if (oldDigest !== incomingDigest) return { ok: false, code: 'REVIEW_CONFLICT', status: 409 };
        return { ok: true, status: 200, paper: p, reviewPass: a.review.reviewPass === true, replay: true };
      }
      try {
        const paper = this.store.attachReview(pid, attemptId, Object.assign({}, incoming));
        const saved = (paper.attempts || []).find((x) => x.attemptId === attemptId);
        return { ok: true, status: 200, paper, reviewPass: paper.reviewPass === true, replay: false, reviewDigest: incomingDigest, review: saved && saved.review };
      } catch (e) {
        const code = (e && e.code) || 'REVIEW_CONFLICT';
        return { ok: false, code, status: runnerHttpStatus(code) };
      }
    });
  }

  runnerAnswer(body = {}) {
    const payload = body.answer && typeof body.answer === 'object' ? body.answer : body;
    return this._runnerExec(body.idempotencyKey, 'POST /answers', String(payload.answerId || ''), body, () => {
      const meta = Object.assign({}, payload);
      delete meta.idempotencyKey;
      const attemptId = meta.attemptId; delete meta.attemptId;
      const ttlExpiry = meta.ttlExpiry; delete meta.ttlExpiry;
      try {
        const r = this.answerStore.requestAnswer(meta, { now: body.now || undefined, attemptId, ttlExpiry });
        return { ok: true, status: r.reused ? 200 : 201, answerId: r.answerId, answer: r.object, reused: r.reused === true, appendedAttempt: r.appendedAttempt === true };
      } catch (e) {
        const code = (e && e.code) || 'ANSWER_KEY_CONTRACT_MISMATCH';
        return { ok: false, code, status: runnerHttpStatus(code) };
      }
    });
  }

  runnerAnswerAttempt(answerId, body = {}) {
    return this._runnerExec(body.idempotencyKey, 'POST /answers/:answerId/attempts', String(answerId), body, () => {
      const a = this.answerStore.read(answerId);
      if (!a) return { ok: false, code: 'ANSWER_NOT_FOUND', status: 404 };
      const attempt = Object.assign({}, body.attempt || body);
      delete attempt.idempotencyKey;
      if (!attempt.attemptId) return { ok: false, code: 'BAD_REQUEST', status: 400 };
      const digestFields = Object.assign({}, attempt);
      delete digestFields.createdAt;
      const digest = sha256Text(stableJson(digestFields));
      const old = (a.attempts || []).find((x) => x.attemptId === attempt.attemptId);
      if (old) {
        const oldDigest = sha256Text(stableJson(Object.assign({}, old, { runnerDigest: undefined })));
        if (old.runnerDigest && old.runnerDigest !== digest && oldDigest !== digest) return { ok: false, code: 'ANSWER_ATTEMPT_CONFLICT', status: 409 };
        if (old.rawAnswer !== undefined || old.formattedAnswer !== undefined || old.formattedAnswerRef) {
          if (oldDigest !== digest && old.runnerDigest !== digest && old.runnerDigest) return { ok: false, code: 'ANSWER_ATTEMPT_CONFLICT', status: 409 };
          return { ok: true, status: 200, answerId, answer: a, attemptId: attempt.attemptId, replay: true };
        }
        // 首次 requestAnswer 生成的 active 占位 attempt：一次追加填充（不改 attemptId，不重复追加）
        Object.assign(old, attempt, { runnerDigest: digest });
        old.state = attempt.state || 'submitted';
        a.updatedAt = new Date().toISOString();
        this.answerStore.write(a);
        return { ok: true, status: 200, answerId, answer: a, attemptId: attempt.attemptId, replay: false };
      }
      try {
        const rec = Object.assign({}, attempt, { runnerDigest: digest });
        const updated = this.answerStore.appendAttempt(answerId, rec);
        return { ok: true, status: 200, answerId, answer: updated, attemptId: attempt.attemptId, replay: false };
      } catch (e) {
        const code = (e && e.code) || 'ANSWER_ATTEMPT_CONFLICT';
        return { ok: false, code, status: runnerHttpStatus(code) };
      }
    });
  }

  _schedulerStatePath() {
    const cfgP = this.config && this.config.scheduler && this.config.scheduler.schedulerStatePath;
    return cfgP ? path.resolve(this.root, cfgP) : this.schedulerStateFile;
  }
  _schedulerEventsPath() {
    const cfgP = this.config && this.config.scheduler && this.config.scheduler.schedulerEventsPath;
    return cfgP ? path.resolve(this.root, cfgP) : path.join(this.root, 'exam', 'run', 'scheduler-events.jsonl');
  }
  _appendSchedulerResumeEvent(payload) {
    try {
      const f = this._schedulerEventsPath();
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.appendFileSync(f, JSON.stringify(Object.assign({ ts: new Date().toISOString() }, payload)) + '\n', 'utf8');
    } catch (_) { /* 事件日志尽力而为，不回滚游标 */ }
  }

  resumeCatchUp(body = {}) {
    const confirm = body.confirm === true;
    const operatorId = String(body.operatorId || '').trim();
    const reason = String(body.reason || '').trim();
    if (!confirm || !operatorId || !reason) return { ok: false, code: 'RESUME_NOT_READY', status: 409 };
    return this._runnerExec(body.idempotencyKey, 'POST /ops/scheduler-resume', 'scheduler', body, () => {
      const sf = this._schedulerStatePath();
      const old = readJson(sf);
      if (!old || typeof old !== 'object' || !old.overflow) {
        if (!old) return { ok: false, code: 'SCHEDULER_STATE_CORRUPT', status: 409 };
        return { ok: true, status: 200, advanced: { boundary: [], preopen: [] }, remaining: { boundary: [], preopen: [] }, overflow: null, noop: true };
      }
      const nowD = body.now ? new Date(body.now) : new Date();
      if (Number.isNaN(nowD.getTime())) return { ok: false, code: 'BAD_REQUEST', status: 400 };
      const today = bjDateStr(nowD);
      const hhmm = new Date(nowD.getTime() + 8 * 3600000).toISOString().slice(11, 16);
      const isTd = CT.isTradingDay(today);
      const latestBoundaryDue = (isTd && hhmm >= '09:00') ? today : CT.previousTradingDay(today);
      const latestPreopenEvent = (isTd && hhmm >= '09:20') ? today : CT.previousTradingDay(today);
      const state = JSON.parse(JSON.stringify(old));
      const advanced = { boundary: [], preopen: [] };
      let boundaryCursor = state.boundaryClosedThrough;
      let preopenCursor = state.preopenEvaluatedThrough;
      const pendingBoundary = [];
      if (boundaryCursor) {
        let d = CT.nextTradingDay(boundaryCursor);
        while (d && d <= latestBoundaryDue) { pendingBoundary.push(d); d = CT.nextTradingDay(d); }
      }
      const pendingPreopen = [];
      if (preopenCursor) {
        let d = CT.nextTradingDay(preopenCursor);
        while (d && d <= latestPreopenEvent) { pendingPreopen.push(d); d = CT.nextTradingDay(d); }
      }
      for (const d of pendingBoundary) {
        const ev = this.readPreopen(d);
        const b = ev && ev.boundary;
        const expected = sha256Text('v17ops|boundary|' + d + '|' + RULE_VERSION);
        const okEvidence = !!(b && b.idempotencyKey === expected && b.result && b.result.ok === true && (!Array.isArray(b.result.errors) || b.result.errors.length === 0));
        if (!okEvidence) break;
        boundaryCursor = d;
        advanced.boundary.push(d);
      }
      for (const E of pendingPreopen) {
        const target = CT.previousTradingDay(E);
        const ev = this.readPreopen(target);
        const p = ev && ev.preopen;
        const expected = sha256Text('v17ops|preopen|' + target + '|' + RULE_VERSION);
        const okEvidence = !!(p && p.idempotencyKey === expected && p.result && p.result.ok === true && p.result.evaluated !== false && p.result.code !== 'PREOPEN_NOT_YET_DUE' && (!Array.isArray(p.result.errors) || p.result.errors.length === 0));
        if (!okEvidence) break;
        preopenCursor = E;
        advanced.preopen.push(E);
      }
      const remBoundary = pendingBoundary.filter((d) => d > boundaryCursor);
      const remPreopen = pendingPreopen.filter((d) => d > preopenCursor);
      if (!advanced.boundary.length && !advanced.preopen.length) {
        return { ok: false, code: 'RESUME_NOT_READY', status: 409, remaining: { boundary: remBoundary, preopen: remPreopen }, overflow: state.overflow };
      }
      state.boundaryClosedThrough = boundaryCursor;
      state.preopenEvaluatedThrough = preopenCursor;
      if (!remBoundary.length && !remPreopen.length) {
        state.overflow = null;
        state.recoveredAt = nowD.toISOString();
        state.recoveredBy = operatorId;
        state.recoveredReason = reason;
      } else {
        state.overflow = Object.assign({}, state.overflow, { remaining: { boundary: remBoundary, preopen: remPreopen } });
      }
      state.updatedAt = nowD.toISOString();
      writeJsonAtomic(sf, state);
      if (Array.isArray(state.recentEvents)) {
        state.recentEvents.push({ type: 'resume_catch_up', ts: nowD.toISOString(), advanced, remaining: { boundary: remBoundary, preopen: remPreopen } });
        writeJsonAtomic(sf, state);
      }
      this._appendSchedulerResumeEvent({
        type: 'resume_catch_up', operatorId, reason,
        advanced, remaining: { boundary: remBoundary, preopen: remPreopen }, overflowCleared: state.overflow === null,
      });
      if (remBoundary.length || remPreopen.length) {
        return { ok: false, code: 'RESUME_INCOMPLETE', status: 409, advanced, remaining: { boundary: remBoundary, preopen: remPreopen }, overflow: state.overflow };
      }
      return { ok: true, status: 200, advanced, remaining: { boundary: [], preopen: [] }, overflow: null };
    });
  }

  sweep(now) {
    return this._withLock(() => {
      // 控制 API 幂等记录保留 7 天（按 mtime/createdAt，尽力清理）
      try {
        const cutoff = Date.now() - 7 * 86400000;
        for (const f of fs.readdirSync(this.runnerIdemDir)) {
          if (!f.endsWith('.json')) continue;
          const fp = path.join(this.runnerIdemDir, f);
          const st = fs.statSync(fp);
          if (st.mtimeMs < cutoff) fs.unlinkSync(fp);
        }
      } catch (_) { /* cleanup best effort */ }
      const ttl = this._onTtlUnlocked({ now });
      const projection = this.updateProjection(now);
      return { ok: ttl.ok, ttl, projectionAt: projection.generatedAt };
    });
  }

  status(now) {
    const papers = this._listPapers();
    const states = {};
    for (const p of papers) states[p.state] = (states[p.state] || 0) + 1;
    return {
      ok: true, ruleVersion: RULE_VERSION, generatedAt: nowIso(now), paperCount: papers.length,
      states, moduleCount: V.MODULE_IDS_24.length,
      opsStateCount: fs.existsSync(this.opsStateDir) ? fs.readdirSync(this.opsStateDir).filter((f) => f.endsWith('.json')).length : 0,
      paperMetaCount: fs.existsSync(this.paperMetaDir) ? fs.readdirSync(this.paperMetaDir).filter((f) => f.endsWith('.json')).length : 0,
      projection: this.readProjection() || null,
    };
  }
}

function createV17Ops(opts) { return new ExamV17Ops(opts); }

module.exports = { ExamV17Ops, createV17Ops, RULE_VERSION, TERMINAL, DEP_MODULES, bjDateStr, addDaysStr, sha256Text, runnerHttpStatus };
