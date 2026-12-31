/**
 * lib/examIngest.js — 第 135 条 试卷化 P0：只读校验器（02 §2.1 / §2.3 + 07 v1 §2.2 / §2.6 S-T21–S-T22）
 * 职责：卷首三行剥离与 paperSha256 重算、examId / 文件名 / 路径安全、答案机器判分（结构 / 数值闭合 / 来源 / 日期 / 注入文本）、TTL 与窗口计算。
 * 边界：**只读**——不写 feed、不改 modules.json / state、不写错题集（由调用方拿结果去调 examMistakes / feedIngest / examLedger）。不调用任何模型。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const cnCal = require('./cnTradingCalendar');
const U = require('./examUtil');
const RP = require('./examRulePack');

class ExamError extends Error {
  constructor(code, message, extra) { super(message); this.code = code; this.name = 'ExamError'; if (extra) Object.assign(this, extra); }
}
const fail = (code, message, extra) => { throw new ExamError(code, message, extra); };

const MODULE_RE = /^M\d{3}$/;
const TARGET_RE = /^[A-Za-z0-9._-]{1,64}$/;
const PAPER_ID_RE = /^(M\d{3})-([A-Za-z0-9._-]+)-(\d{8})$/;
const EXAM_ID_RE = /^[A-Za-z0-9._-]{8,120}$/;
const TEACHER_RE = /^[a-z0-9_-]{2,20}$/;
const HEADER_KEYS = ['examId', 'paperId', 'paperSha256'];
const URL_RE = /^https?:\/\/[^\s"'<>]+$/i;
const PRIVATE_HOST_RE = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\]|\[fc|\[fd|.*\.local)$/i;
const HTML_TAG_RE = /<\/?[a-zA-Z][^>]*>/;

// ---------------- 卷子：规范化 / 卷首剥离 / 哈希 ----------------
/** 规范化（02 §2.1-0）：UTF-8 去 BOM → CRLF/CR 统一为 LF → Unicode NFC → 去每行行尾空白 → 去首尾空行 → 末尾单个 \n */
function normalizePaperBody(text) {
  let s = String(text);
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  s = s.replace(/\r\n?/g, '\n').normalize('NFC');
  s = s.split('\n').map((l) => l.replace(/[\t \u00a0]+$/g, '')).join('\n');
  s = s.replace(/^\n+/, '').replace(/\n+$/, '');
  return s + '\n';
}
function shaOfBody(body) { return U.sha256(Buffer.from(body, 'utf8')); }

/** 卷首区剥离（07 S-T21）：第 1 行必须是 examId:；首个单独成行 `---` 之前只允许三键、不重复；缺 `---` 拒收 */
function parsePaper(text) {
  let s = String(text);
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  s = s.replace(/\r\n?/g, '\n');
  const lines = s.split('\n');
  const sepIdx = lines.findIndex((l) => l === '---');
  if (sepIdx < 0) fail('PAPER_NO_SEPARATOR', '卷子缺少单独成行的 --- 分隔线');
  const head = lines.slice(0, sepIdx);
  if (!head.length || !/^examId:\s*/.test(head[0])) fail('PAPER_HEADER_FIRST_LINE', '卷首第 1 行必须是 examId:');
  const header = {};
  for (const raw of head) {
    const m = raw.match(/^([A-Za-z0-9_]+):\s*(.*?)\s*$/);
    if (!m || !HEADER_KEYS.includes(m[1])) fail('PAPER_HEADER_KEY', `卷首区只允许 examId/paperId/paperSha256 三行，发现：「${raw}」`);
    if (Object.prototype.hasOwnProperty.call(header, m[1])) fail('PAPER_HEADER_DUP', `卷首键重复：${m[1]}`);
    header[m[1]] = m[2];
  }
  for (const k of HEADER_KEYS) if (!header[k]) fail('PAPER_HEADER_MISSING', `卷首缺 ${k}:`);
  const body = normalizePaperBody(lines.slice(sepIdx + 1).join('\n'));
  return { examId: header.examId, paperId: header.paperId, paperSha256: header.paperSha256, body };
}

function splitPaperId(paperId) {
  const m = String(paperId || '').match(PAPER_ID_RE);
  if (!m) fail('PAPER_ID_FORMAT', `paperId 格式须为 <module>-<targetSlug>-<YYYYMMDD>，module=M+3位数字，slug 只许 [A-Za-z0-9._-]：「${paperId}」`);
  if (!U.isSafeSegment(m[1]) || !U.isSafeSegment(m[2])) fail('PAPER_ID_UNSAFE', `paperId 含不安全片段：「${paperId}」`);
  return { module: m[1], targetSlug: m[2], date: m[3] };
}

function validateExamId(examId) {
  const s = String(examId || '');
  if (!EXAM_ID_RE.test(s) || s.includes('..') || s.split(/[-.]/).some((seg) => U.WINDOWS_RESERVED.test(seg))) fail('EXAM_ID_UNSAFE', `examId 不合法（只许 [A-Za-z0-9._-]，8–120 位，不含 .. 与保留名）：「${examId}」`);
  const i = s.lastIndexOf('-');
  if (i < 0) fail('EXAM_ID_FORMAT', `examId 须为 <paperId>-<sha8>：「${examId}」`);
  return { paperId: s.slice(0, i), sha8: s.slice(i + 1) };
}
function examIdFor(paperId, sha) { return `${paperId}-${String(sha).slice(0, 8)}`; }

/** 判分表 / 作答模板：正文内唯一一个 ```exam-schema 代码块（JSON） */
function parseSchema(body) {
  const re = /```exam-schema[^\n]*\n([\s\S]*?)```/g;
  const blocks = []; let m;
  while ((m = re.exec(body))) blocks.push(m[1]);
  if (blocks.length !== 1) fail('SCHEMA_BLOCK_COUNT', `卷子正文须恰有 1 个 exam-schema 代码块，实际 ${blocks.length}`);
  let schema;
  try { schema = JSON.parse(blocks[0]); } catch (e) { fail('SCHEMA_JSON', 'exam-schema 不是合法 JSON：' + e.message); }
  if (!Array.isArray(schema.fields) || !schema.fields.length) fail('SCHEMA_FIELDS', 'exam-schema.fields 须为非空数组');
  const names = new Set();
  for (const f of schema.fields) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(String(f.name || ''))) fail('SCHEMA_FIELD_NAME', `字段名不合法：${f.name}`);
    if (names.has(f.name)) fail('SCHEMA_FIELD_DUP', `字段名重复：${f.name}`);
    names.add(f.name);
    if (!['string', 'string[]', 'number', 'integer', 'boolean'].includes(f.type)) fail('SCHEMA_FIELD_TYPE', `字段类型不支持：${f.name}:${f.type}`);
    if (f.kind === 'fact' && !['fact', 'opinion'].includes(f.kind)) fail('SCHEMA_FIELD_KIND', `字段 kind 须为 fact|opinion：${f.name}`);
  }
  schema.partialPolicy = schema.partialPolicy === 'degrade' ? 'degrade' : 'reject';
  schema.ttl = schema.ttl && ['opinion', 'market'].includes(schema.ttl.kind) ? schema.ttl : { kind: 'opinion' };
  schema.window = schema.window && U.loadRules().windows[schema.window.kind] ? schema.window : { kind: 'default' };
  schema.allowedDomains = Array.isArray(schema.allowedDomains) && schema.allowedDomains.length ? schema.allowedDomains : U.loadRules().sources.defaultAllowedDomains;
  schema.sources = schema.sources === 'required' ? 'required' : 'perFactField';
  return schema;
}

/** 完整核卷：结构 → examId / paperSha256 一致 → 判分表可解析。返回 {ok, paper}；失败抛 ExamError */
function verifyPaper(text, opts = {}) {
  const p = parsePaper(text);
  const { module: sp, targetSlug, date } = splitPaperId(p.paperId);
  const sha = shaOfBody(p.body);
  if (sha !== p.paperSha256) fail('PAPER_SHA_MISMATCH', `paperSha256 不一致：卷首 ${p.paperSha256.slice(0, 8)}… / 重算 ${sha.slice(0, 8)}…`);
  const expected = examIdFor(p.paperId, sha);
  if (p.examId !== expected) fail('EXAM_ID_MISMATCH', `examId 不一致：卷首 ${p.examId} / 应为 ${expected}`);
  validateExamId(p.examId);
  const schema = parseSchema(p.body);
  if (schema.module && schema.module !== sp) fail('SCHEMA_MODULE', `exam-schema.module(${schema.module}) 与 paperId(${sp}) 不一致`);
  const paper = { examId: p.examId, paperId: p.paperId, paperSha256: sha, module: sp, targetSlug, date, body: p.body, schema };
  const p2 = RP.getQuestionByModule(sp);
  if (p2) {
    if (!RP.validateTarget(p2.targetKind, targetSlug)) fail('TARGET_INVALID', `${sp} 的 targetSlug 不符合规则包(${p2.targetKind})：${targetSlug}`);
    const d8 = String(date || '');
    const iso = `${d8.slice(0, 4)}-${d8.slice(4, 6)}-${d8.slice(6, 8)}`;
    if (!RP.validateYmd(iso)) fail('DATE_FORMAT', `paperId 日期非法：${date}`);
    const rf = new Set((p2.fields || []).map((f) => f.name));
    for (const sf of schema.fields) if (!rf.has(sf.name)) fail('SCHEMA_RULE_MISMATCH', `${sp} 的 schema 含规则包外字段：${sf.name}`);
    for (const f of p2.fields || []) if (!schema.fields.some((sf) => sf.name === f.name)) fail('SCHEMA_RULE_MISMATCH', `${sp} 的 schema 缺规则包字段：${f.name}`);
  }
  if (opts.expectPath) assertPaperPath(paper, opts.expectPath);
  return { ok: true, paper };
}

function assertPaperPath(paper, filePath) {
  const dir = path.basename(path.dirname(String(filePath)));
  const base = path.basename(String(filePath));
  if (dir !== paper.module || base !== paper.examId + '.md') fail('PAPER_PATH', `卷子落盘路径须为 exam/papers/${paper.module}/${paper.examId}.md，实际 ${dir}/${base}`);
}

// ---------------- 文件名 / 路径 ----------------
function paperPath(paper) { return U.assertInside(U.PATHS.examDir, path.join(U.PATHS.papers, paper.module, paper.examId + '.md')); }
function takerSuffix(takerPlatform) {
  // 第 157 条 C1：考生平台后缀统一走 examPlatforms 登记表（deepseek 无后缀；qwen/glm/chatgpt 各有后缀）
  return require('./examPlatforms').legacySuffix(takerPlatform || 'deepseek');
}
function answerPath(paper, takerPlatform) {
  return U.assertInside(U.PATHS.examDir, path.join(U.PATHS.answers, paper.module, paper.examId + takerSuffix(takerPlatform) + '.json'));
}
function rawPath(examId, round, takerPlatform) {
  const r = Math.max(1, parseInt(round, 10) || 1);
  return U.assertInside(U.PATHS.examDir, path.join(U.PATHS.raw, `${examId}-r${r}${takerSuffix(takerPlatform)}.md`));
}
/** 阅卷路径（07 H2）：exam/reviews/<module>/<examId>-<teacherSlug>.md，完整 examId；teacherSlug=[a-z0-9_-]{2,20}；qwen 考生追加 -qwen 后缀 */
function reviewPath(paper, teacherSlug, takerPlatform) {
  if (!TEACHER_RE.test(String(teacherSlug || ''))) fail('TEACHER_SLUG', `阅卷老师 slug 不合法（[a-z0-9_-]{2,20}）：${teacherSlug}`);
  if (!MODULE_RE.test(paper.module)) fail('MODULE_SLUG', `module 不合法：${paper.module}`);
  return U.assertInside(U.PATHS.examDir, path.join(U.PATHS.reviews, paper.module, `${paper.examId}-${teacherSlug}${takerSuffix(takerPlatform)}.md`));
}
/** 校验任意相对路径不越界（../ → 拒） */
function assertExamRelative(rel) {
  if (typeof rel !== 'string' || rel.includes('..') || path.isAbsolute(rel)) fail('PATH_ESCAPE', `路径越界：${rel}`);
  for (const seg of rel.split(/[\\/]+/)) if (seg && !U.isSafeSegment(seg)) fail('PATH_UNSAFE_SEG', `路径含不安全片段：${rel}`);
  return U.assertInside(U.PATHS.examDir, path.join(U.PATHS.examDir, rel));
}

// ---------------- 日期 / 窗口 / TTL ----------------
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function assertDate(s, what) { if (!DATE_RE.test(String(s || '')) || Number.isNaN(new Date(s + 'T00:00:00Z').getTime())) fail('DATE_FORMAT', `${what} 日期格式须为 YYYY-MM-DD：${s}`); }

function prevTradingDayOnOrBefore(dateStr) {
  let d = dateStr;
  for (let i = 0; i < 30; i++) { if (cnCal.isTradingDay(d)) return d; d = U.addDays(d, -1); }
  return d;
}
function nextTradingDayAfter(dateStr) {
  let d = U.addDays(dateStr, 1);
  for (let i = 0; i < 30; i++) { if (cnCal.isTradingDay(d)) return d; d = U.addDays(d, 1); }
  return d;
}
/** 时效窗口起点（02 §2.1 来源时效）。返回 'YYYY-MM-DD' 或 null（macro：以官方发布日为起点，机器不设下界） */
function windowStart(kind, collectDate) {
  assertDate(collectDate, '收卷日');
  const w = U.loadRules().windows[kind] || U.loadRules().windows.default;
  if (w.kind === 'calendarDays') return U.addDays(collectDate, -(Math.max(1, w.days) - 1));
  if (w.kind === 'tradingDays') return prevTradingDayOnOrBefore(collectDate);
  return null;
}
/** TTL 双口径（02 §2.1 / S-T22）。opinion：收卷日+30 自然日 23:59:59；market：下一交易日 09:15（北京时间字符串） */
function computeValidUntil(kind, collectDate) {
  assertDate(collectDate, '收卷日');
  const t = U.loadRules().ttl[kind] || U.loadRules().ttl.opinion;
  if (t.kind === 'calendarDays') return { validUntil: `${U.addDays(collectDate, t.days)} 23:59:59`, tz: '+08:00', kind: 'calendarDays' };
  return { validUntil: `${nextTradingDayAfter(collectDate)} ${t.time}`, tz: '+08:00', kind: 'nextTradingDay' };
}
function isExpired(validUntil, now = new Date()) { return U.parseBj(validUntil.slice(0, 10), validUntil.slice(11)).getTime() <= now.getTime(); }

// ---------------- 来源 / 文本安全 ----------------
function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (_) { return null; }
}
function isPrivateUrl(url) { const h = hostOf(url); return !h || PRIVATE_HOST_RE.test(h); }
function domainAllowed(host, domains) { return domains.some((d) => { const dd = String(d).toLowerCase(); return host === dd || host.endsWith('.' + dd); }); }
function looksLikeInstruction(text) {
  const s = String(text || '');
  return U.loadRules().injectionPatterns.some((p) => new RegExp(p, 'i').test(s));
}

// ---------------- 答案机器判分 ----------------
function typeCheck(field, v) {
  const t = field.type;
  if (t === 'string') return typeof v === 'string';
  if (t === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (t === 'integer') return typeof v === 'number' && Number.isInteger(v);
  if (t === 'boolean') return typeof v === 'boolean';
  if (t === 'string[]') return Array.isArray(v) && v.every((x) => typeof x === 'string');
  return false;
}
function withinTolerance(field, v) {
  if (field.kind !== 'fact' || field.expected === undefined || field.expected === null) return { ok: true, skipped: true };
  const tol = field.tolerance || {};
  const T = U.loadRules().tolerance;
  if (tol.type === 'percent') return { ok: Math.abs(v - field.expected) <= T.percent + 1e-9 };
  if (tol.type === 'multiple') return { ok: Math.abs(v - field.expected) <= T.multiple + 1e-9 };
  if (tol.type === 'integer' || field.type === 'integer') return { ok: v === field.expected };
  return { ok: Math.abs(v - field.expected) <= (Number(tol.abs) || 0) + 1e-9 };
}

/**
 * 机器判分。answer = 已解析 JSON 对象或字符串；ctx = {paper, collectDate, now?}
 * 返回 {ok:true, level:'pass'} | {ok:true, level:'degrade', reasons} | {ok:false, level:'reject', code, reasons, fieldErrors}
 * 机器硬拒收项：examId 不一致 / 结构不可解析 / 来源不在清单或私网 / date 超窗 / 注入文本 / HTML 标签。
 */
function checkAnswer(answer, ctx) {
  const paper = ctx.paper;
  if (!paper || !paper.schema) fail('CTX_PAPER', 'checkAnswer 需要已核验的 paper');
  const collectDate = ctx.collectDate || U.bjDate(ctx.now);
  assertDate(collectDate, '收卷日');
  const reasons = []; const fieldErrors = [];
  const reject = (code, msg, extra) => Object.assign({ ok: false, level: 'reject', code, reasons: [msg].concat(reasons), fieldErrors }, extra || {});
  let ans = answer;
  if (typeof ans === 'string') { try { ans = JSON.parse(ans); } catch (e) { return reject('ANSWER_JSON', '答案不是合法 JSON：' + e.message); } }
  if (!ans || typeof ans !== 'object' || Array.isArray(ans)) return reject('ANSWER_SHAPE', '答案须为 JSON 对象');
  if (ans.examId !== paper.examId) return reject('EXAM_ID_MISMATCH', `答案 examId(${ans.examId}) 与卷子(${paper.examId}) 不一致`);
  // 第 138 条 S1.1：考生平台身份一致性（qwen 考生必须 platform.id==='qwen'；deepseek 缺省旧答案无 platform 时保持兼容）
  const _EP = require('./examPlatforms');
  const expectedTaker = String(ctx.takerPlatform || 'deepseek').toLowerCase();
  if (!_EP.isKnownTaker(expectedTaker)) return reject('BAD_TAKER_PLATFORM', `未知考生平台：${expectedTaker}`);
  if (expectedTaker === 'qwen') {
    if (!ans.platform || ans.platform.id !== 'qwen') return reject('PLATFORM_MISMATCH', `考生平台不一致：期望 qwen，答案 platform.id=${ans.platform && ans.platform.id}`);
  } else if (expectedTaker === 'deepseek') {
    if (ans.platform && ans.platform.id && ans.platform.id !== 'deepseek') return reject('PLATFORM_MISMATCH', `考生平台不一致：期望 deepseek，答案 platform.id=${ans.platform.id}`);
  } else if (!ans.platform || String(ans.platform.id || '').toLowerCase() !== expectedTaker) {
    // 第 157 条新增平台（glm/chatgpt）：身份必须显式且一致，缺省不兼容旧 deepseek 语义
    return reject('PLATFORM_MISMATCH', `考生平台不一致：期望 ${expectedTaker}，答案 platform.id=${ans.platform && ans.platform.id}`);
  }
  if (ans.fields && typeof ans.fields === 'object' && looksLikeInstruction(Object.values(ans.fields).flat(5).join('\n'))) return reject('INJECTION', '答案含指令性文本，按格式错拒收（提示注入=格式错）');
  const fields = ans.fields && typeof ans.fields === 'object' ? ans.fields : ans;
  const schema = paper.schema;
  const sources = Array.isArray(ans.sources) ? ans.sources : [];
  // 来源逐条核：URL 规范 / 非私网 / 命中清单 / date 窗口
  const srcOk = [];
  for (const s of sources) {
    const url = String(s && s.url || ''); const date = String(s && s.date || '');
    if (!URL_RE.test(url)) { fieldErrors.push({ field: s && s.field, type: 'source_url', reason: 'URL 不符合 ^https?://' }); continue; }
    if (isPrivateUrl(url)) { fieldErrors.push({ field: s && s.field, type: 'source_private', reason: '私网/本机 URL' }); continue; }
    const h = hostOf(url);
    if (!domainAllowed(h, schema.allowedDomains)) { fieldErrors.push({ field: s && s.field, type: 'source_domain', reason: `来源不在允许清单：${h}` }); continue; }
    if (!DATE_RE.test(date)) { fieldErrors.push({ field: s && s.field, type: 'source_date', reason: 'source.date 格式错' }); continue; }
    if (date > collectDate) { fieldErrors.push({ field: s && s.field, type: 'source_date_future', reason: `source.date(${date}) 晚于收卷日(${collectDate})` }); continue; }
    const ws = windowStart(schema.window.kind, collectDate);
    if (ws && date < ws) { fieldErrors.push({ field: s && s.field, type: 'source_date_stale', reason: `source.date(${date}) 早于窗口起点(${ws})` }); continue; }
    srcOk.push(s);
  }
  const p2Rule = RP.getQuestionByModule(paper.module);
  const ignoredFields = [];
  if (p2Rule) {
    const schemaNames = new Set(schema.fields.map((f) => f.name));
    const forbidden = new Set(p2Rule.forbiddenFields || []);
    for (const k of Object.keys(fields || {})) {
      if (schemaNames.has(k)) continue;
      if (p2Rule.mode === 'field_ext_read' || forbidden.has(k)) {
        try { require('./examMistakes').appendMistake({ examId: paper.examId, module: paper.module, field: k, type: '格式错', reason: '禁止字段：' + k, disposition: '机器拒收' }); } catch (e) { /* 错题本失败不掩盖拒收 */ }
        return reject('ANSWER_INVALID', `禁止字段：${k}`, { reasonCode: 'FORBIDDEN_FIELD', field: k, ignoredFields });
      }
      if (p2Rule.unknownFieldsPolicy === 'ignore') ignoredFields.push(k);
    }
  }
  const missing = []; const partial = [];
  const normalized = {};
  for (const f of schema.fields) {
    const v = fields[f.name];
    const present = v !== undefined && v !== null && v !== '';
    if (!present) { (f.required ? missing : partial).push(f.name); continue; }
    if (!typeCheck(f, v)) { fieldErrors.push({ field: f.name, type: 'type', reason: `类型应为 ${f.type}` }); partial.push(f.name); continue; }
    const text = Array.isArray(v) ? v.join('\n') : String(v);
    if (HTML_TAG_RE.test(text)) { fieldErrors.push({ field: f.name, type: 'html', reason: '含 HTML 标签' }); partial.push(f.name); continue; }
    if (looksLikeInstruction(text)) { fieldErrors.push({ field: f.name, type: 'injection', reason: '含指令性文本' }); partial.push(f.name); continue; }
    if (f.type === 'string' && f.minLen && v.length < f.minLen) { fieldErrors.push({ field: f.name, type: 'too_short', reason: `长度 ${v.length} < ${f.minLen}` }); partial.push(f.name); continue; }
    if (f.type === 'string' && f.maxLen && v.length > f.maxLen) { fieldErrors.push({ field: f.name, type: 'too_long', reason: `长度 ${v.length} > ${f.maxLen}` }); partial.push(f.name); continue; }
    if (f.type === 'string[]') {
      if (f.minLen && v.length < f.minLen) { fieldErrors.push({ field: f.name, type: 'too_few', reason: `条数 ${v.length} < ${f.minLen}` }); partial.push(f.name); continue; }
      if (f.itemMinLen && v.some((x) => x.length < f.itemMinLen)) { fieldErrors.push({ field: f.name, type: 'too_short', reason: `有条目短于 ${f.itemMinLen} 字` }); partial.push(f.name); continue; }
      if (f.itemMaxLen && v.some((x) => x.length > f.itemMaxLen)) { fieldErrors.push({ field: f.name, type: 'too_long', reason: `有条目超 ${f.itemMaxLen} 字` }); partial.push(f.name); continue; }
    }
    if (f.kind === 'fact') {
      const tol = withinTolerance(f, v);
      if (!tol.ok) { fieldErrors.push({ field: f.name, type: 'closure', reason: `数值不闭合：答案 ${v} / 卷面 ${f.expected}` }); partial.push(f.name); continue; }
      const fs2 = srcOk.filter((s) => s.field === f.name);
      if (!fs2.length) { fieldErrors.push({ field: f.name, type: 'source_missing', reason: '事实字段缺来源' }); partial.push(f.name); continue; }
    }
    normalized[f.name] = v;
  }
  if (p2Rule && p2Rule.validation && p2Rule.validation.maxUnsourcedOpinionRatio != null) {
    const presentSchema = schema.fields.filter((f) => { const v = fields[f.name]; return v !== undefined && v !== null && v !== ''; });
    const presentOpinions = presentSchema.filter((f) => f.kind === 'opinion');
    const unsourced = presentOpinions.filter((f) => !srcOk.some((s) => s.field === f.name));
    const limit = Number(p2Rule.validation.maxUnsourcedOpinionRatio);
    if (presentSchema.length && (unsourced.length / presentSchema.length) > limit + 1e-9) {
      try { require('./examMistakes').appendMistake({ examId: paper.examId, module: paper.module, field: unsourced.map((f) => f.name).join(',') || '*', type: '格式错', reason: '无来源观点占比超限', disposition: '机器拒收' }); } catch (e) { /* 同上 */ }
      return reject('ANSWER_INVALID', `无来源观点字段占比 ${unsourced.length}/${presentSchema.length} 超过 ${limit}`, { reasonCode: 'UNSOURCED_OPINION_LIMIT', unsourcedFields: unsourced.map((f) => f.name), ignoredFields });
    }
  }
  if (missing.length) { fieldErrors.push({ field: missing.join(','), type: 'missing', reason: '缺必填字段' }); reasons.push(`缺必填字段：${missing.join(', ')}`); }
  if (schema.sources === 'required' && !srcOk.length) { fieldErrors.push({ field: '*', type: 'source_missing', reason: '本卷要求至少 1 条合法来源' }); reasons.push('缺合法来源'); }
  if (missing.length || (partial.length && schema.partialPolicy === 'reject')) {
    return reject('ANSWER_INVALID', reasons.concat(partial.length ? [`不合法字段：${partial.join(', ')}`] : []), { ignoredFields });
  }
  if (partial.length) return { ok: true, level: 'degrade', examId: paper.examId, reasons: [`部分字段不合法（整卡降级「不标」+「部分参考」）：${partial.join(', ')}`], fieldErrors, normalized, sources: srcOk, collectDate, ignoredFields };
  return { ok: true, level: 'pass', examId: paper.examId, reasons, fieldErrors, normalized, sources: srcOk, collectDate, ignoredFields, ttl: computeValidUntil(schema.ttl.kind, collectDate) };
}

module.exports = {
  ExamError, normalizePaperBody, shaOfBody, parsePaper, splitPaperId, validateExamId, examIdFor, parseSchema, verifyPaper,
  assertPaperPath, paperPath, answerPath, rawPath, reviewPath, assertExamRelative,
  assertDate, windowStart, computeValidUntil, isExpired, prevTradingDayOnOrBefore, nextTradingDayAfter,
  isPrivateUrl, domainAllowed, looksLikeInstruction, checkAnswer,
  _re: { MODULE_RE, TARGET_RE, PAPER_ID_RE, EXAM_ID_RE, TEACHER_RE },
};
