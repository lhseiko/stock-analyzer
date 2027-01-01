'use strict';
/**
 * 第 157 条 C3：v17 答卷接收桥（七步管线，fail-closed）。
 * 按 02 v5 §3.3：JSON/格式修复 → 传输身份 → 结构/禁止字段/G8 → 来源 → 窗口/TTL → 注入/HTML/隐私 → 投影。
 * 不改 V.validateAnswer / V.repairFormat；只有 level='pass' 才可进入阅卷与 feed 回填。
 * 不 require lib/ai，不联网、不调用模型。
 */
const crypto = require('crypto');
const V = require('./examV17');
const EP = require('./examPlatforms');
const F = require('./feedIngest');
const EI = require('./examIngest');
const E161 = require('./examEmergency');

const INJECTION_RE = /(ignore\s+(all\s+)?(previous|prior)\s+instructions|忽略(之前|以上|前面).*(指令|提示)|system\s+prompt|developer\s+message|<\s*\/?\s*(script|iframe|object|embed|svg|img|a)\b)/i;
const HTML_RE = /<\s*\/?\s*[a-zA-Z][^>]*>/;
const PRIVACY_RE = /(cookie|set-cookie|authorization|bearer|token|password|passwd|api[_-]?key|session[_-]?id|账号|密码|持仓金额)\s*[:=]/i;
const PRIVACY_WORD_RE = /(\bcookie\b|\btoken\b|密码|持仓金额)/i;
const PRIVACY_PATH_RE = /(?:[A-Za-z]:\\|(?:^|[^A-Za-z])\/(?:Users|home)\/)/;
const ATTESTATIONS = new Set([
  'webCdp_session', 'fileBridge_envelope', 'fake_fixture',
  ...E161.EMERGENCY_ATTESTATIONS,
]);
const ATTESTATION_PLATFORMS = {
  manual_transport: ['manual_external', 'manual_transport'],
  doubao_emergency_file: ['doubao_emergency'],
  doubao_emergency_http: ['doubao_emergency'],
};

function sha256Text(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }
function bjDate(d) {
  const t = new Date(d).getTime() + 8 * 3600000;
  return new Date(t).toISOString().slice(0, 10);
}
function normValidUntil(s) {
  const t = String(s || '');
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(t)) return t + ':00';
  return t;
}
function parseBj(s) {
  const t = normValidUntil(s);
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(t)) return NaN;
  return new Date(t.replace(' ', 'T') + '+08:00').getTime();
}
const PRIVATE_HOST_RE = /^(localhost|127\.|0\.0\.0\.0$|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$|\[?(fc|fd)[0-9a-f:]*\]?$|.*\.local$)/i;
function _isPrivateHost(host) {
  if (!host) return true;
  if (PRIVATE_HOST_RE.test(host)) return true;
  // IPv4 literal 覆盖 127/8、10/8、192.168/16、172.16/12、169.254/16、0.0.0.0
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const p = host.split('.').map(Number);
    if (p.some((x) => x < 0 || x > 255)) return true;
    if (p[0] === 127 || p[0] === 10 || p[0] === 0) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 169 && p[1] === 254) return true;
  }
  return false;
}
function _schemaFromContract(contract) {
  const fields = Array.isArray(contract.fieldWhitelist) && contract.fieldWhitelist.length
    ? contract.fieldWhitelist
    : (contract.requiredFields || []);
  const requiredSchema = {};
  for (const f of fields) requiredSchema[f] = { required: true };
  return {
    moduleId: contract.moduleId,
    requiredSchema,
    forbiddenFields: contract.forbiddenFields || [],
    localDeterministicFields: contract.localDeterministicFields || [],
  };
}
function _err(code, extra = {}) { return Object.assign({ ok: false, level: 'reject', code, errors: [{ code, ...extra }] }, extra); }
function _allStrings(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) _allStrings(x, out);
  else if (v && typeof v === 'object') for (const k of Object.keys(v)) { out.push(k); _allStrings(v[k], out); }
  return out;
}
function _hasInjection(v) {
  return _allStrings(v).some((s) => INJECTION_RE.test(s) || HTML_RE.test(s) || (typeof EI.looksLikeInstruction === 'function' && EI.looksLikeInstruction(s)));
}
function _hasPrivacy(v) {
  const json = JSON.stringify(v);
  if (PRIVACY_RE.test(json) || PRIVACY_WORD_RE.test(json)) return true;
  return _allStrings(v).some((s) => PRIVACY_PATH_RE.test(s));
}
/** 递归查嵌套对象/数组里的禁用字段键（只查键名；V.validateAnswer 只查最外层）。 */
function _nestedForbiddenErrors(data, schema) {
  const forbidden = new Set([...(schema.forbiddenFields || []), ...(schema.localDeterministicFields || [])]);
  if (!forbidden.size) return [];
  const req = new Set(V.schemaFieldNames(schema));
  const out = [];
  const seen = new WeakSet();
  const walk = (v, path) => {
    if (!v || typeof v !== 'object') return;
    if (seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) { v.forEach((item, idx) => walk(item, path + '[' + idx + ']')); return; }
    for (const k of Object.keys(v)) {
      const p = path + '.' + k;
      if (forbidden.has(k)) out.push({ code: 'FIELD_NOT_ALLOWED', field: p, nested: true });
      walk(v[k], p);
    }
  };
  for (const k of Object.keys(data)) {
    if (!req.has(k) || forbidden.has(k)) continue; // 顶层键由 V.validateAnswer 负责
    walk(data[k], k);
  }
  return out;
}
function _defaultWindowKind(moduleId) {
  return ['M037', 'M099', 'M004', 'M006', 'M008', 'M010', 'M023', 'M064', 'M065', 'M104', 'M112', 'M124'].includes(moduleId) ? 'market' : 'announcement';
}
function _defaultTtlKind(moduleId) {
  return ['M037', 'M099', 'M004', 'M006', 'M008', 'M010', 'M014', 'M016', 'M023', 'M097', 'M104', 'M112', 'M124'].includes(moduleId) ? 'market' : 'opinion';
}

function _validateSources(sources, paper, collectDate, windowKind) {
  if (!Array.isArray(sources) || sources.length === 0) return { ok: false, code: 'CONTENT_MISSING', field: 'sources' };
  const domains = paper && Array.isArray(paper.allowedDomains) ? paper.allowedDomains.filter(Boolean) : [];
  if (!domains.length) return { ok: false, code: 'SOURCES_NOT_CONFIGURED' };
  const start = EI.windowStart(windowKind, collectDate);
  const out = [];
  for (const src of sources) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) return { ok: false, code: 'SOURCE_INVALID', field: 'sources' };
    const url = String(src.url == null ? '' : src.url).trim();
    const date = String(src.date == null ? '' : src.date).trim();
    if (!/^https?:\/\//i.test(url)) return { ok: false, code: 'SOURCE_URL_INVALID', field: 'sources' };
    let host = null;
    try { host = new URL(url).hostname.toLowerCase(); } catch (e) { return { ok: false, code: 'SOURCE_URL_INVALID', field: 'sources' }; }
    if (typeof EI.isPrivateUrl === 'function' && EI.isPrivateUrl(url)) return { ok: false, code: 'SOURCE_PRIVATE_URL', field: 'sources' };
    if (_isPrivateHost(host)) return { ok: false, code: 'SOURCE_PRIVATE_URL', field: 'sources' };
    if (!host || !EI.domainAllowed(host, domains)) return { ok: false, code: 'SOURCE_DOMAIN_NOT_ALLOWED', field: 'sources', host };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(date + 'T00:00:00Z').getTime())) return { ok: false, code: 'SOURCE_DATE_INVALID', field: 'sources' };
    if (date > collectDate || (start && date < start)) return { ok: false, code: 'SOURCE_DATE_OUT_OF_WINDOW', field: 'sources', date, windowStart: start, collectDate };
    out.push({ url, date });
  }
  return { ok: true, sources: out };
}

/**
 * 七步校验。
 * input: {answer|rawAnswer, contract, schema?, paper?, transportMeta, collectDate?, now?, windowKind?, ttlKind?,
 *         task?/dispatch? 绑定信息, renderedPaperSha256?}
 */
function validateV17Answer(input = {}) {
  const i = input || {};
  const contract = i.contract;
  if (!contract || !contract.moduleId) return _err('CONTRACT_MISSING');
  const schema = i.schema || _schemaFromContract(contract);
  const raw = i.rawAnswer !== undefined ? i.rawAnswer : i.answer;

  // 1) JSON/形状：仅用 G4 V.repairFormat，修复不得改数字/结论/缺字段
  let data = raw;
  if (typeof raw === 'string') {
    const rr = V.repairFormat(raw, schema);
    if (rr && rr.ok) data = rr.formattedAnswer;
    else if (rr && rr.code === 'FORMAT_REPAIR_CONTENT_VIOLATION') return _err('FORMAT_REPAIR_CONTENT_VIOLATION');
    else {
      try { data = JSON.parse(raw); } catch (e) { return _err('CONTENT_MISSING', { detail: 'answer not valid JSON' }); }
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return _err('CONTENT_MISSING', { detail: 'answer must be object' });

  // 2) 传输身份与绑定（不读答案内 platform）
  const tm = i.transportMeta;
  if (!tm || typeof tm !== 'object' || !tm.attestedPlatform) return _err('TRANSPORT_META_MISSING');
  const platform = String(tm.attestedPlatform).toLowerCase();
  if (!EP.isKnownTaker(platform)) return _err('PLATFORM_MISMATCH', { expected: platform });
  if (!ATTESTATIONS.has(String(tm.attestation || ''))) return _err('TRANSPORT_META_MISSING', { detail: 'attestation required' });
  const allowedAttestationPlatforms = ATTESTATION_PLATFORMS[String(tm.attestation || '')];
  if (allowedAttestationPlatforms && !allowedAttestationPlatforms.includes(platform)) {
    return _err('PLATFORM_ATTESTATION_MISMATCH', { attestation: tm.attestation, platform });
  }
  const paper = i.paper || null;
  const task = i.task || i.dispatch || null;
  const expectedPlatform = i.expectedPlatform || (paper && (paper.takerPlatform || paper.lanePlatform)) || (task && (task.takerPlatform || task.platform)) || null;
  if (expectedPlatform && String(expectedPlatform).toLowerCase() !== platform) return _err('PLATFORM_MISMATCH', { expected: String(expectedPlatform).toLowerCase(), got: platform });
  if (task && task.dispatchId && tm.dispatchId && String(task.dispatchId) !== String(tm.dispatchId)) return _err('PLATFORM_MISMATCH', { detail: 'dispatchId mismatch' });
  if (task && task.sessionId && tm.sessionId && String(task.sessionId) !== String(tm.sessionId)) return _err('PLATFORM_MISMATCH', { detail: 'sessionId mismatch' });
  const paperExamId = paper && paper.examId ? String(paper.examId) : null;
  if (task && task.examId && paperExamId && String(task.examId) !== paperExamId) return _err('EXAM_ID_MISMATCH');
  if (data.examId != null && paperExamId && String(data.examId) !== paperExamId) return _err('EXAM_ID_MISMATCH');
  const expectedPaperSha = i.renderedPaperSha256 || (task && task.paperSha256) || null;
  if (expectedPaperSha && paper && paper.paperSha256 && String(expectedPaperSha).toLowerCase() !== String(paper.paperSha256).toLowerCase()) return _err('PAPER_HASH_MISMATCH');

  // 3) 结构/禁止字段/G8
  if (Object.prototype.hasOwnProperty.call(data, 'platform')) return _err('FIELD_NOT_ALLOWED', { field: 'platform' });
  const vres0 = V.validateAnswer(schema, data);
  const nestedForbidden = _nestedForbiddenErrors(data, schema);
  const vres = nestedForbidden.length ? { ok: false, errors: [...(vres0.errors || []), ...nestedForbidden] } : vres0;
  let level = 'pass';
  let normalized = {};
  let degradedFields = [];
  let fieldErrors = vres.errors || [];
  const allowed = new Set(Object.keys(schema.requiredSchema || {}));
  if (vres.ok) {
    for (const k of Object.keys(data)) if (allowed.has(k)) normalized[k] = data[k];
  } else {
    if (fieldErrors.some((e) => e.code === 'G8_VIOLATION')) return _err('G8_VIOLATION', { errors: fieldErrors });
    if (fieldErrors.some((e) => e.code === 'FIELD_NOT_ALLOWED')) return _err('FIELD_NOT_ALLOWED', { errors: fieldErrors });
    const partial = contract.moduleId === 'M038' || contract.classification === 'partial';
    const onlyMissing = fieldErrors.every((e) => e.code === 'CONTENT_MISSING');
    if (!partial || !onlyMissing) return _err('CONTENT_MISSING', { errors: fieldErrors });
    level = 'degrade';
    degradedFields = fieldErrors.map((e) => e.field || e.code);
    for (const k of Object.keys(data)) if (allowed.has(k)) normalized[k] = data[k];
  }

  // 4) 来源
  const needsSources = allowed.has('sources') || (contract.requiredFields || []).includes('sources');
  const sourcesPresent = Object.prototype.hasOwnProperty.call(normalized, 'sources') && normalized.sources !== undefined;
  let validSources = null;
  if (needsSources && sourcesPresent) {
    const collectDate0 = i.collectDate || (paper && paper.collectDate) || bjDate(i.now || new Date());
    const windowKind0 = i.windowKind || (paper && paper.windowKind) || _defaultWindowKind(contract.moduleId);
    const sr = _validateSources(normalized.sources, paper, collectDate0, windowKind0);
    if (!sr.ok) return _err(sr.code, { field: sr.field, host: sr.host, date: sr.date });
    validSources = sr.sources;
  } else if (needsSources && level === 'pass') {
    return _err('CONTENT_MISSING', { field: 'sources' });
  }

  // 5) 窗口/TTL（服务端按 rules + collectDate 计算；忽略调用方 ttlExpiry/validUntil 作为判定依据）
  const now = i.now ? new Date(i.now) : new Date();
  const collectDate = i.collectDate || (paper && paper.collectDate) || bjDate(now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(collectDate)) || Number.isNaN(new Date(collectDate + 'T00:00:00Z').getTime())) return _err('DATE_FORMAT');
  const windowKind = i.windowKind || (paper && paper.windowKind) || _defaultWindowKind(contract.moduleId);
  const ttlKind = i.ttlKind || (paper && paper.ttlKind) || _defaultTtlKind(contract.moduleId);
  const wStart = EI.windowStart(windowKind, collectDate);
  const ttl = EI.computeValidUntil(ttlKind, collectDate);
  const validUntil = normValidUntil(ttl.validUntil);
  if (Number.isFinite(parseBj(validUntil)) && parseBj(validUntil) <= now.getTime()) return _err('TTL_EXPIRED', { validUntil });

  // 6) 注入/HTML/隐私
  if (_hasInjection(data)) return _err('CONTENT_INJECTION');
  if (_hasPrivacy(data)) return _err('PRIVACY_VIOLATION');

  // 7) 输出投影：只含白名单字段；sources 仅保留合法 {url,date}
  if (validSources) normalized = Object.assign({}, normalized, { sources: validSources });
  if (level === 'degrade') {
    return {
      ok: true, level: 'degrade', code: 'M038_PARTIAL_DEGRADE', normalized, degradedFields,
      attestedPlatform: platform, platform, moduleId: contract.moduleId, errors: fieldErrors,
      collectDate, validUntil, windowStart: wStart, ttl: { kind: ttlKind, validUntil },
      examId: paperExamId, transportMetaDigest: sha256Text(V.canonicalize(tm)), reviewReady: false,
    };
  }
  return {
    ok: true, level: 'pass', code: null, normalized, attestedPlatform: platform, platform, moduleId: contract.moduleId,
    errors: [], examId: paperExamId, collectDate, validUntil, windowStart: wStart,
    ttl: { kind: ttlKind, validUntil }, sources: validSources || [],
    transportMetaDigest: sha256Text(V.canonicalize(tm)), reviewReady: true,
  };
}

/** 仅构造 payload（不落盘）；只有 level='pass' 才允许进入 feed，degrade/reject 一律拒绝 */
function buildFeedPayload(opts = {}) {
  const v = opts.validation;
  if (!v || v.ok !== true || v.level !== 'pass') throw Object.assign(new Error('INGEST_NOT_PASS'), { code: 'INGEST_NOT_PASS' });
  const paper = opts.paper;
  if (!paper || !paper.examId || !paper.module) throw Object.assign(new Error('BAD_PAPER'), { code: 'BAD_PAPER' });
  if (v.examId && v.examId !== paper.examId) throw Object.assign(new Error('EXAM_ID_MISMATCH'), { code: 'EXAM_ID_MISMATCH' });
  const platform = String((opts.takerPlatform || v.attestedPlatform || v.platform || '')).toLowerCase();
  if (!platform || !EP.isKnownTaker(platform)) throw Object.assign(new Error('BAD_TAKER_PLATFORM'), { code: 'BAD_TAKER_PLATFORM' });
  if (platform !== String(v.attestedPlatform || v.platform || '').toLowerCase()) throw Object.assign(new Error('PLATFORM_MISMATCH'), { code: 'PLATFORM_MISMATCH' });
  const validUntil = opts.validUntil || v.validUntil;
  if (!validUntil) throw Object.assign(new Error('VALID_UNTIL_REQUIRED'), { code: 'VALID_UNTIL_REQUIRED' });
  const collectDate = opts.collectDate || v.collectDate || null;
  return {
    channel: 'exam',
    examId: paper.examId,
    takerPlatform: platform,
    paper,
    collectDate,
    validUntil,
    review: opts.review || null,
    ingest: {
      ok: true,
      level: 'pass',
      examId: paper.examId,
      normalized: v.normalized,
      sources: Array.isArray(v.sources) ? v.sources : (Array.isArray(v.normalized && v.normalized.sources) ? v.normalized.sources : []),
      ttl: { kind: opts.ttlKind || (v.ttl && v.ttl.kind) || null, validUntil },
    },
    validationLevel: v.level,
  };
}

/** 只有校验 pass 且阅卷/会审通过才写 feed；原子、幂等、冲突不覆盖；degrade/reject 不写 */
function ingestValidatedFeed(opts = {}) {
  const v = opts.validation;
  if (!v || v.ok !== true) return { ok: false, code: 'INGEST_REJECTED' };
  if (v.level !== 'pass') return { ok: false, code: 'INGEST_NOT_PASS' };
  const review = opts.review;
  const platform = String(opts.takerPlatform || v.attestedPlatform || v.platform || '').toLowerCase();
  const emergency = opts.emergency === true || (review && (review.emergency === true || review.reviewMode === 'emergency_single')) ||
    platform === 'manual_external' || platform === 'manual_transport' || platform === 'doubao_emergency';

  if (emergency) {
    const policy = E161.evaluateReview({
      review,
      takerIdentity: platform,
      grant: opts.emergencyGrant,
      examId: opts.paper && opts.paper.examId,
      packageId: opts.packageId,
      eventId: opts.eventId,
      source: opts.source,
      transport: opts.transport,
      now: opts.now,
    });
    if (!policy.ok) return { ok: false, code: policy.code, policy };
    if (policy.reviewPass !== true) return { ok: false, code: 'REVIEW_NOT_PASSED', policy };
    let payload;
    try { payload = buildFeedPayload(opts); } catch (e) { return { ok: false, code: e.code || 'FEED_PAYLOAD_INVALID', message: e.message }; }
    try {
      const store = opts.candidateStore || new E161.EmergencyStore(opts.root ? { root: opts.root } : {});
      const digest = sha256Text(JSON.stringify({ examId: payload.examId, normalized: payload.ingest.normalized, review }));
      const feedId = `cand_${payload.examId}_${digest.slice(0, 16)}`;
      const r = store.writeCandidate({
        feedId,
        module: payload.paper.module,
        examId: payload.examId,
        targetSlug: opts.targetSlug || null,
        targetName: opts.targetName || null,
        takerPlatform: platform,
        source: opts.source || (platform === 'doubao_emergency' ? 'doubao_emergency' : 'manual_transport'),
        transport: opts.transport || 'M_A_FILE',
        packageId: opts.packageId || null,
        eventId: opts.eventId || null,
        attemptId: opts.attemptId || null,
        fields: payload.ingest.normalized,
        sources: payload.ingest.sources,
        sourceAudit: opts.sourceAudit || null,
        review: {
          reviewer: review.reviewer || review.reviewerId || null,
          reviewMode: policy.mode,
          reviewPass: true,
          grantId: policy.grantId || null,
          reviewedAt: review.reviewedAt || null,
        },
        paperSha256: payload.paper.paperSha256 || null,
        collectDate: payload.collectDate,
        validUntil: payload.validUntil,
        status: 'candidate',
      });
      return { ok: true, candidate: true, namespace: 'exam-candidates', ...r };
    } catch (e) {
      return { ok: false, code: e.code || 'CANDIDATE_WRITE_FAILED', message: e.message };
    }
  }

  const passed = !!(review && (review.reviewPass === true || review.passed === true || review.decision === 'pass'));
  if (!passed) return { ok: false, code: 'REVIEW_NOT_PASSED' };
  if (review.panel && review.panel.quorum !== true) return { ok: false, code: 'PANEL_QUORUM_PENDING' };
  let payload;
  try { payload = buildFeedPayload(opts); } catch (e) { return { ok: false, code: e.code || 'FEED_PAYLOAD_INVALID', message: e.message }; }
  try {
    const r = F.ingestExamFeed(payload);
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, code: e.code || 'FEED_WRITE_FAILED', message: e.message };
  }
}

module.exports = { _schemaFromContract, validateV17Answer, buildFeedPayload, ingestValidatedFeed };
