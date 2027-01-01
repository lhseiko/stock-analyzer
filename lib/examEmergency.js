'use strict';
/**
 * 第 161 条：外部考生失效预案领域核心。
 * 纯本地文件/计划/阅卷策略/候选 feed 逻辑；不联网、不调用付费模型、不修改操作系统任务。
 * 新命名空间默认与旧 data/feed/exam、旧试卷 meta 隔离。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CAP_FILES_PER_EVENT = 20;
const MAX_QUESTIONS_PER_FILE = 4;
const MAX_CHINESE_UNITS_PER_FILE = 8000;

const EMERGENCY_PLATFORMS = Object.freeze([
  { id: 'manual_external', name: '人工转运外部考生', suffix: '-manual', enabled: true, free: true, emergency: true },
  { id: 'manual_transport', name: '人工转运通道', suffix: '-mt', enabled: true, free: true, emergency: true },
  { id: 'doubao_emergency', name: '授权豆包应急考生', suffix: '-doubao-emergency', enabled: true, free: true, emergency: true },
]);

const EMERGENCY_ATTESTATIONS = Object.freeze([
  'manual_transport',
  'doubao_emergency_file',
  'doubao_emergency_http',
]);

const MANUAL_STATES = Object.freeze([
  'NOT_EXPORTED',
  'EXPORTED',
  'ANSWER_MISSING',
  'ANSWER_NEEDS_REPAIR',
  'IMPORTED',
  'IN_REVIEW',
  'REVIEW_REJECTED',
  'CANDIDATE_READY',
  'ADOPTED',
  'BACKFILLED',
]);

const ERROR_CODES = Object.freeze({
  NOT_EXPORTED_FILE_CAP: 409,
  EMERGENCY_EVENT_NOT_FOUND: 404,
  PACKAGE_NOT_FOUND: 404,
  FILE_NOT_FOUND: 404,
  BAD_PACKAGE_ID: 400,
  BAD_GRANT: 400,
  EMERGENCY_GRANT_MISSING: 403,
  EMERGENCY_GRANT_EXPIRED: 403,
  EMERGENCY_GRANT_SCOPE_MISMATCH: 403,
  EMERGENCY_REVIEWER_NOT_ALLOWED: 403,
  SELF_REVIEW_FORBIDDEN: 403,
  REVIEWER_IDENTITY_INVALID: 403,
  REVIEWER_NOT_ALLOWED_FOR_MODE: 403,
  DOUBLE_REVIEW_INCOMPLETE: 409,
  REVIEW_DISPUTED: 409,
  CANDIDATE_CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  IMPORT_HAS_BLOCKING_ISSUES: 422,
  EMERGENCY_GRANT_QUOTA_EXCEEDED: 429,
  AUTO_REVIEW_SUBMIT_DISABLED: 403,
});

const ZH_NUMBERS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text == null ? '' : text), 'utf8').digest('hex');
}
function nowIso(now) { return (now ? new Date(now) : new Date()).toISOString(); }
function beijingDay(value) {
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function safeId(id, max = 120) {
  const s = String(id || '');
  return /^[A-Za-z0-9._:-]{4,120}$/.test(s) && s.length <= max && !s.includes('..');
}
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); return dir; }
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function writeJsonAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return file;
}
function normalizeActor(value) {
  return String(value == null ? '' : value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_\-./\\()（）【】\[\]]+/g, '');
}
function isDoubaoActor(value) {
  const n = normalizeActor(value);
  return n.includes('doubao') || n.includes('豆包');
}
function sameReviewActor(a, b) {
  const na = normalizeActor(a);
  const nb = normalizeActor(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // 豆包2、豆包-应急、doubao-emergency-reviewer 等仿名/后缀不能绕过同一考生自阅。
  return isDoubaoActor(na) && isDoubaoActor(nb);
}
function chineseUnits(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const nonCjk = s.replace(/[\u4e00-\u9fff]/g, '').length;
  return cjk + Math.ceil(nonCjk / 4);
}
function zhNo(n) {
  if (n >= 1 && n <= 10) return ZH_NUMBERS[n - 1];
  if (n < 20) return '十' + (n % 10 ? ZH_NUMBERS[(n % 10) - 1] : '');
  const tens = Math.floor(n / 10);
  const rest = n % 10;
  return ZH_NUMBERS[tens - 1] + '十' + (rest ? ZH_NUMBERS[rest - 1] : '');
}
function answerModeOf(task) {
  return task.answerMode || (task.route && (task.route.answerMode || task.route.mode)) || task.schemaId || 'default';
}
function dueStartOf(task) {
  const date = task.operatingDate || task.collectDate;
  const slot = task.slot || task.dueSlot || '15:30';
  return `${date} ${slot}`;
}
function compareTasks(a, b) {
  const da = dueStartOf(a); const db = dueStartOf(b);
  if (da !== db) return da < db ? -1 : 1;
  const pa = Number(a.priorityRank == null ? (a.priorityClass === 'priority' ? 0 : 100) : a.priorityRank);
  const pb = Number(b.priorityRank == null ? (b.priorityClass === 'priority' ? 0 : 100) : b.priorityRank);
  if (pa !== pb) return pa - pb;
  const ca = String(a.createdAt || a.updatedAt || `${a.operatingDate || ''} ${a.slot || '15:30'}:00`);
  const cb = String(b.createdAt || b.updatedAt || `${b.operatingDate || ''} ${b.slot || '15:30'}:00`);
  if (ca !== cb) return ca < cb ? -1 : 1;
  return String(a.examId || a.taskId || '').localeCompare(String(b.examId || b.taskId || ''));
}

/**
 * 按 13 任务卡 P1 规则生成转运文件（不考虑事件已用额度）。
 * 分组键：operatingDate + module + answerMode + slot；每文件最多4题/8000汉字当量。
 */
function buildTransportFiles(tasks = [], opts = {}) {
  const statusByExamId = opts.statusByExamId || {};
  const excludedStates = new Set(opts.excludedStates || [
    'ALREADY_BACKFILLED', 'REVIEW_PENDING', 'COLLECTING', 'INTERNAL_REVIEW_PENDING',
    'UNKNOWN_AFTER_SEND', 'MANUAL_REVIEW', 'RENDER_BLOCKED', 'MATERIAL_BLOCKED',
    'INGEST_MAPPING_MISSING', 'VALIDATION_REJECTED_NEEDS_REPAIR', 'FUTURE_TASK', 'NOT_DUE',
  ]);
  const excluded = [];
  const eligible = [];
  for (const t of tasks) {
    const examId = String(t.examId || t.taskId || '');
    const st = statusByExamId[examId];
    if (t.isAi === false || t.owner === 'workbench-feed-ingest' || t.isFeed === true) {
      excluded.push({ examId, reason: 'NOT_AI_TAKER_TASK' });
    } else if (st && excludedStates.has(st)) {
      excluded.push({ examId, reason: st });
    } else if (opts.now && dueStartOf(t).replace(' ', 'T') + ':00+08:00' > new Date(opts.now).toISOString()) {
      excluded.push({ examId, reason: 'FUTURE_TASK/NOT_DUE' });
    } else {
      eligible.push(t);
    }
  }
  eligible.sort(compareTasks);
  const groups = new Map();
  for (const t of eligible) {
    const key = [t.operatingDate, t.moduleId, answerModeOf(t), t.slot].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const files = [];
  const oversize = [];
  for (const [groupKey, groupTasks] of groups) {
    const [operatingDate, moduleId, mode, slot] = groupKey.split('|');
    let chunk = [];
    let units = 0;
    const flush = () => {
      if (!chunk.length) return;
      const fileNo = files.length + 1;
      const questions = chunk.map((task, idx) => ({
        zhNo: idx + 1,
        examId: task.examId || task.taskId,
        attemptIdPlaceholder: `ATTEMPT_${fileNo}_${idx + 1}`,
        questionHash: sha256Text([task.examId || task.taskId, operatingDate, slot, answerModeOf(task), idx].join('|')),
        prompt: task.promptText || task.prompt || null,
        targetSlug: task.targetSlug || null,
        targetName: task.targetName || task.name || task.targetNameCn || null,
        platformKey: task.platformKey || (task.route && task.route.platformKey) || null,
        targetLane: task.targetLane || (task.route && task.route.targetLane) || null,
        routeId: task.routeId || (task.route && task.route.routeId) || null,
        owner: task.owner || null,
        dueStart: dueStartOf(task),
        priorityClass: task.priorityClass || 'normal',
        createdAtFallback: !task.createdAt,
      }));
      const estimatedUnits = units;
      files.push({
        fileNo,
        groupKey,
        operatingDate,
        moduleId,
        answerMode: mode,
        slot,
        questionCount: questions.length,
        estimatedChineseUnits: estimatedUnits,
        overSize: estimatedUnits > MAX_CHINESE_UNITS_PER_FILE,
        questions,
      });
      chunk = [];
      units = 0;
    };
    for (const task of groupTasks) {
      const u = chineseUnits(task.promptText || task.prompt || '');
      if (chunk.length >= MAX_QUESTIONS_PER_FILE || (chunk.length && units + u > MAX_CHINESE_UNITS_PER_FILE)) flush();
      chunk.push(task);
      units += u;
      if (u > MAX_CHINESE_UNITS_PER_FILE) oversize.push({ examId: task.examId || task.taskId, reason: 'SINGLE_QUESTION_OVER_8000_UNITS' });
    }
    flush();
  }
  files.sort((a, b) => compareTasks({ dueStart: a.questions[0] && a.questions[0].dueStart, priorityRank: a.questions[0] && a.questions[0].priorityClass === 'priority' ? 0 : 100 }, { dueStart: b.questions[0] && b.questions[0].dueStart, priorityRank: b.questions[0] && b.questions[0].priorityClass === 'priority' ? 0 : 100 }));
  files.forEach((f, i) => { f.fileNo = i + 1; });
  return { files, excluded, oversize, groupCount: groups.size };
}

function allocateCap(plannedFiles, alreadyExportedFiles = 0, cap = CAP_FILES_PER_EVENT) {
  const remain = Math.max(0, cap - alreadyExportedFiles);
  const exported = plannedFiles.slice(0, remain);
  const notExported = plannedFiles.slice(remain).map((f) => ({
    fileNo: f.fileNo,
    groupKey: f.groupKey,
    moduleId: f.moduleId,
    slot: f.slot,
    examIds: (f.questions || []).map((q) => q.examId),
    reason: 'NOT_EXPORTED_FILE_CAP',
  }));
  return { exported, notExported, cap, alreadyExportedFiles, remainingCap: remain };
}

function m023Template(opts = {}) {
  const name = opts.targetName || '中国平安';
  const code = opts.targetCode || '601318';
  const policy = opts.materialPolicy === 'attached_only'
    ? '请仅依据本题随附材料作答；材料没有的内容请写“无法确认”。'
    : '可以使用你自己的公开数据源或联网检索，但每条关键判断都要在第三题写明来源名称、链接和日期；无法确认的内容请写“无法确认”，不要编造。';
  return `${name}（${code}）技术面观察——应急人工答卷\n\n` +
    `说明：请用自然中文在每题下方作答，写清依据、来源与日期。${policy}除中文题号外无需填写任何内部编号。\n\n` +
    `一、技术面整体表现\n请说明${name}近期技术面整体强弱，以及均线、量价关系大致处于什么状态。\n\n【作答区】\n\n` +
    `二、关键价位观察\n请说明你认为需要重点关注的支撑位、压力位大概在哪里，依据是什么。\n\n【作答区】\n\n` +
    `三、判断证据与来源\n请列出支持上述判断的主要盘面证据（如价格走势、成交量、指标或公开信息），并逐条附上来源名称、链接与日期。\n\n【作答区】\n\n` +
    `四、数据截止日期\n请写明上述分析所用数据截至哪一天（YYYY-MM-DD）。\n\n【作答区】\n`;
}

function m023QuestionCode(q) {
  return q.targetSlug || String(q.examId || '').match(/(\d{6})/)?.[1] || '';
}

function m023MultiTemplate(file, opts = {}) {
  const policy = opts.materialPolicy === 'attached_only'
    ? '请仅依据本题随附材料作答；材料没有的内容请写“无法确认”。'
    : '可以使用你自己的公开数据源或联网检索，但每条关键判断都要在“判断证据与来源”中写明来源名称、链接和日期；无法确认的内容请写“无法确认”，不要编造。';
  const blocks = (file.questions || []).map((q, i) => {
    const code = m023QuestionCode(q);
    const name = q.targetName || code || `标的${i + 1}`;
    return [
      `# 第${i + 1}家：${name}（${code}）`,
      '',
      '## 一、技术面整体表现',
      `请说明${name}近期技术面整体强弱，以及均线、量价关系大致处于什么状态。`,
      '',
      '【作答区】',
      '',
      '## 二、关键价位观察',
      '请说明你认为需要重点关注的支撑位、压力位大概在哪里，依据是什么。',
      '',
      '【作答区】',
      '',
      '## 三、判断证据与来源',
      '请列出支持上述判断的主要盘面证据（如价格走势、成交量、指标或公开信息），并逐条附上来源名称、链接与日期。',
      '',
      '【作答区】',
      '',
      '## 四、数据截止日期',
      '请写明上述分析所用数据截至哪一天（YYYY-MM-DD）。',
      '',
      '【作答区】',
    ].join('\n');
  });
  return [
    `M023 多标的技术面应急人工答卷（第${file.fileNo}份）`,
    '',
    `本卷共 ${file.questions.length} 家公司。${policy}`,
    '请严格保留每家公司的一级标题，并在该标题下作答；不要把多家公司合并成一段。除公司名称和代码外，无需填写任何内部编号。',
    '',
    blocks.join('\n\n---\n\n'),
    '',
  ].join('\n');
}

function renderChinesePaper(file, opts = {}) {
  if (file.moduleId === 'M023' && file.questions.length === 1) {
    const q = file.questions[0];
    return m023Template({ targetName: opts.targetName || q.targetName, targetCode: opts.targetCode || q.targetSlug, materialPolicy: opts.materialPolicy });
  }
  if (file.moduleId === 'M023' && file.questions.length > 1) {
    return m023MultiTemplate(file, opts);
  }
  const lines = [`应急人工答卷（第${file.fileNo}份）`, '', '说明：请按中文题号作答；无法确认请写“无法确认”，不要编造。', ''];
  file.questions.forEach((q, i) => {
    lines.push(`${zhNo(i + 1)}、${q.prompt || '请作答本题。'}`);
    lines.push('', '【作答区】', '');
  });
  return lines.join('\n');
}

function buildManifest(pkg) {
  const files = (pkg.files || []).map((f) => ({
    fileNo: f.fileNo,
    groupKey: f.groupKey,
    operatingDate: f.operatingDate,
    moduleId: f.moduleId,
    answerMode: f.answerMode,
    slot: f.slot,
    paperSha256: f.paperSha256,
    templateVersion: pkg.templateVersion || 'r161-zh-v1',
    questions: f.questions.map((q, i) => ({
      zhNo: zhNo(i + 1),
      questionIndex: i + 1,
      examId: q.examId,
      attemptIdPlaceholder: q.attemptIdPlaceholder,
      questionHash: q.questionHash,
      targetSlug: q.targetSlug || null,
      targetName: q.targetName || null,
      platformKey: q.platformKey || null,
      targetLane: q.targetLane || null,
      routeId: q.routeId || null,
      fieldMapping: null,
    })),
  }));
  return {
    schemaVersion: 'r161-manifest-v1',
    packageId: pkg.packageId,
    eventId: pkg.eventId,
    operatingDate: pkg.operatingDate,
    materialPolicy: pkg.materialPolicy || 'external_self_search',
    answerContractId: 'AC-M023',
    answerContractVersion: 'v1',
    rubricVersion: 'rv-v17-1',
    createdAt: pkg.createdAt,
    files,
  };
}

function parseChineseReply(raw, manifestFile) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  const questions = manifestFile.questions || [];
  const byZh = new Map(questions.map((q, i) => [zhNo(i + 1), q]));
  const headRe = /(?:^|\n)\s*([一二三四五六七八九十]+)[、.．]\s*/g;
  const marks = [];
  let m;
  while ((m = headRe.exec(text))) marks.push({ zh: m[1], start: m.index, contentStart: headRe.lastIndex });
  const answers = {};
  const issues = [];
  const seen = new Set();
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i];
    const end = i + 1 < marks.length ? marks[i + 1].start : text.length;
    let body = text.slice(mark.contentStart, end);
    body = body.replace(/【作答区】/g, '').trim();
    const q = byZh.get(mark.zh);
    if (!q) {
      issues.push({ code: 'UNKNOWN_QUESTION', zhNo: mark.zh, excerpt: body.slice(0, 80) });
      continue;
    }
    if (seen.has(q.examId)) {
      issues.push({ code: 'DUPLICATE_ANSWER', examId: q.examId, zhNo: mark.zh });
      continue;
    }
    seen.add(q.examId);
    if (!body || /^(无法确认|无|未提供|暂无)\s*[。.]?$/.test(body)) {
      issues.push({ code: 'MISSING_ANSWER', examId: q.examId, zhNo: mark.zh });
    }
    answers[q.examId] = { zhNo: mark.zh, text: body, questionHash: q.questionHash };
  }
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    if (!seen.has(q.examId)) issues.push({ code: 'MISSING_HEADING', examId: q.examId, zhNo: zhNo(i + 1) });
  }
  return { answers, issues, ok: issues.length === 0 };
}

function m023Fields(parsedForExam) {
  // parsedForExam is one answer text only when one M023 paper contains four Chinese headings.
  // parseChineseReply maps each heading to a question only for multi-question files; M023 one prompt
  // has four internal subheadings, so use parseM023Subheadings for the real template.
  return parseM023Subheadings(parsedForExam);
}
function normalizeM023Date(value) {
  const compact = String(value || '').match(/(20\d{2})(\d{2})(\d{2})/);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  const dashed = String(value || '').match(/20\d{2}-\d{2}-\d{2}/);
  return dashed ? dashed[0] : null;
}

function parseM023Levels(section) {
  const levels = [];
  let group = '关键价位';
  for (const line of String(section || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (/^[-*]\s+/.test(t)) {
      const body = t.replace(/^[-*]\s+/, '').trim();
      const split = body.match(/^([^：:]{1,100})[：:]\s*([\s\S]+)$/);
      levels.push({
        group,
        label: split ? split[1].trim() : body.slice(0, 100),
        note: split ? split[2].trim() : body,
      });
    } else if (/[：:]\s*$/.test(t) && t.length <= 40) {
      group = t.replace(/[：:]\s*$/, '').trim();
    } else {
      levels.push({ group, label: '说明', note: t });
    }
  }
  return levels;
}

function parseM023Evidence(section) {
  const text = String(section || '');
  const marks = [...text.matchAll(/(?:^|\n)\s*\d+[.、]\s*/g)];
  const blocks = marks.map((m, i) => text.slice(m.index + m[0].length, i + 1 < marks.length ? marks[i + 1].index : text.length).trim())
    .filter(Boolean);
  const evidence = [];
  for (const block of blocks) {
    const titleMatch = block.match(/《([^》]+)》/);
    const retrievalMatch = block.match(/检索日期\s*(20\d{2}[-/]?\d{2}[-/]?\d{2}|20\d{8})/);
    const dataDateMatch = block.match(/(?:数据日期|指标日期|年份|日期)\s*(20\d{2}[-/]?\d{2}[-/]?\d{2}|20\d{8})/);
    const retrievalDate = retrievalMatch ? normalizeM023Date(retrievalMatch[1]) : null;
    const date = dataDateMatch ? normalizeM023Date(dataDateMatch[1]) : null;
    const urls = [...block.matchAll(/https?:\/\/[^\s，,。；;）)】\]]+/g)].map((m) => m[0]);
    const sourceTitle = titleMatch ? titleMatch[1] : null;
    const publicLink = urls.length > 0;
    if (urls.length) {
      for (const url of urls) evidence.push({ sourceTitle, url, date, retrievalDate, publicLink, note: block });
    } else {
      evidence.push({ sourceTitle, url: null, date, retrievalDate, publicLink, note: block });
    }
  }
  return evidence;
}

const M023_PARSER_VERSION = 'r161-m023-zh-v1.4';

function parseM023Subheadings(text) {
  const raw = String(text || '');
  const headings = [
    ['technicalSummary', /(?:^|\n)\s*#{0,6}\s*(?:一[、.]\s*)?(?:技术面整体表现|技术综述|技术面综述)\s*#*\s*(?=\n|$)/],
    ['levels', /(?:^|\n)\s*#{0,6}\s*(?:二[、.]\s*)?(?:关键价位观察|关键价位)\s*#*\s*(?=\n|$)/],
    ['evidence', /(?:^|\n)\s*#{0,6}\s*(?:三[、.]\s*)?(?:判断证据与来源|证据来源)\s*#*\s*(?=\n|$)/],
    ['asOf', /(?:^|\n)\s*#{0,6}\s*(?:四[、.]\s*)?(?:数据截止日期|数据截止日)\s*#*\s*(?=\n|$)/],
  ];
  const positions = headings.map(([field, re]) => {
    const m = raw.match(re);
    return { field, index: m ? m.index : -1, end: m ? m.index + m[0].length : -1 };
  }).filter((x) => x.index >= 0).sort((a, b) => a.index - b.index);
  const out = { technicalSummary: '', levels: '', evidence: '', asOf: '' };
  const issues = [];
  positions.forEach((p, i) => {
    const end = i + 1 < positions.length ? positions[i + 1].index : raw.length;
    out[p.field] = raw.slice(p.end, end).replace(/【作答区】/g, '').trim();
    if (!out[p.field]) issues.push({ code: 'MISSING_ANSWER', field: p.field });
  });
  for (const [field] of headings) if (!positions.some((p) => p.field === field)) issues.push({ code: 'MISSING_HEADING', field });
  if (out.asOf) {
    const asOfDate = normalizeM023Date(out.asOf);
    if (asOfDate) {
      // 第四题允许在日期后补充休市/检索时间说明；结构化合同只保留数据日期，全文仍在原件中。
      out.asOf = asOfDate;
    } else {
      issues.push({ code: 'BAD_DATE', field: 'asOf' });
    }
  }
  if (out.levels) out.levels = parseM023Levels(out.levels);
  if (out.evidence) out.evidence = parseM023Evidence(out.evidence);
  if (Array.isArray(out.levels) && !out.levels.length) issues.push({ code: 'MISSING_ANSWER', field: 'levels' });
  if (Array.isArray(out.evidence) && !out.evidence.length) issues.push({ code: 'MISSING_ANSWER', field: 'evidence' });
  return { fields: out, issues, ok: issues.length === 0, parserVersion: M023_PARSER_VERSION };
}

function parseM023CompanyBlocks(text) {
  const raw = String(text || '').replace(/\r\n/g, '\n');
  const headRe = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]+|第\s*[0-9一二三四]+\s*[家只股][：:．.\s]*|(?:公司|股票|标的)\s*[：:]\s*)([^\n]{1,80}?)[（(](\d{6})[）)]\s*(?=\n|$)/g;
  const marks = [];
  let m;
  while ((m = headRe.exec(raw))) {
    let name = m[1].trim()
      .replace(/^第\s*[0-9一二三四]+\s*[家只股]\s*[：:．.\s]*/, '')
      .replace(/^(?:公司|股票|标的)\s*[：:]\s*/, '')
      .trim();
    marks.push({ name, code: m[2], start: m.index, contentStart: headRe.lastIndex });
  }
  return marks.map((mark, i) => ({
    name: mark.name,
    code: mark.code,
    text: raw.slice(mark.contentStart, i + 1 < marks.length ? marks[i + 1].start : raw.length).trim(),
  }));
}

function parseM023MultiReply(raw, manifestFile) {
  const questions = manifestFile.questions || [];
  const blocks = parseM023CompanyBlocks(raw);
  const answers = {};
  const examResults = [];
  const issues = [];
  const seenExamIds = new Set();

  if (!blocks.length) {
    for (const q of questions) {
      const issue = { code: 'MISSING_COMPANY_SECTION', examId: q.examId, targetCode: m023QuestionCode(q) };
      issues.push(issue);
      examResults.push({ examId: q.examId, targetCode: m023QuestionCode(q), fields: null, issues: [issue], ok: false });
    }
    return { answers, examResults, issues, ok: false, parserVersion: M023_PARSER_VERSION };
  }

  for (const block of blocks) {
    const q = questions.find((item) => m023QuestionCode(item) === block.code);
    if (!q) {
      issues.push({ code: 'UNKNOWN_COMPANY_CODE', targetCode: block.code, targetName: block.name });
      continue;
    }
    if (seenExamIds.has(q.examId)) {
      const issue = { code: 'DUPLICATE_COMPANY_SECTION', examId: q.examId, targetCode: block.code };
      issues.push(issue);
      examResults.push({ examId: q.examId, targetCode: block.code, fields: null, issues: [issue], ok: false });
      continue;
    }
    seenExamIds.add(q.examId);
    const parsed = parseM023Subheadings(block.text);
    const examIssues = parsed.issues.map((issue) => ({ ...issue, examId: q.examId, targetCode: block.code }));
    issues.push(...examIssues);
    answers[q.examId] = { text: block.text, fields: parsed.fields, targetCode: block.code, targetName: block.name };
    examResults.push({ examId: q.examId, targetCode: block.code, targetName: block.name, fields: parsed.fields, issues: examIssues, ok: examIssues.length === 0 });
  }

  for (const q of questions) {
    if (!seenExamIds.has(q.examId)) {
      const issue = { code: 'MISSING_COMPANY_SECTION', examId: q.examId, targetCode: m023QuestionCode(q) };
      issues.push(issue);
      examResults.push({ examId: q.examId, targetCode: m023QuestionCode(q), fields: null, issues: [issue], ok: false });
    }
  }

  return { answers, examResults, issues, ok: issues.length === 0, parserVersion: M023_PARSER_VERSION };
}

class EmergencyStore {
  constructor(opts = {}) {
    this.root = opts.root ? path.resolve(opts.root) : (process.env.SA_EXAM_RUNNER_TEST_ROOT ? path.resolve(process.env.SA_EXAM_RUNNER_TEST_ROOT) : path.resolve(__dirname, '..'));
    this.base = path.join(this.root, 'exam', 'manual-transport');
    this.grantDir = path.join(this.root, 'exam', 'review-emergency-grants');
    this.candidateDir = path.join(this.root, 'data', 'feed', 'exam-candidates');
    ensureDir(this.base); ensureDir(this.grantDir); ensureDir(this.candidateDir);
  }
  eventFile(eventId) {
    if (!safeId(eventId)) throw Object.assign(new Error('BAD_EVENT_ID'), { code: 'BAD_PACKAGE_ID' });
    return path.join(this.base, 'events', `${eventId}.json`);
  }
  packageDir(packageId) {
    if (!safeId(packageId)) throw Object.assign(new Error('BAD_PACKAGE_ID'), { code: 'BAD_PACKAGE_ID' });
    return path.join(this.base, packageId);
  }
  packageFile(packageId) { return path.join(this.packageDir(packageId), 'package.json'); }
  createEvent(input = {}) {
    const eventId = String(input.eventId || `evt_${Date.now()}`);
    const file = this.eventFile(eventId);
    if (fs.existsSync(file)) return readJson(file);
    const ev = {
      schemaVersion: 'r161-event-v1', eventId, status: 'open', capFiles: CAP_FILES_PER_EVENT,
      userQuote: input.userQuote || null, anchor: input.anchor || null, createdAt: nowIso(input.now), closedAt: null,
      packageIds: [], exportedFiles: 0,
    };
    writeJsonAtomic(file, ev);
    return ev;
  }
  closeEvent(eventId, input = {}) {
    const ev = this.getEvent(eventId);
    ev.status = 'closed'; ev.closedAt = nowIso(input.now); ev.closeQuote = input.userQuote || null;
    writeJsonAtomic(this.eventFile(eventId), ev);
    return ev;
  }
  getEvent(eventId) {
    const ev = readJson(this.eventFile(eventId));
    if (!ev) throw Object.assign(new Error('EMERGENCY_EVENT_NOT_FOUND'), { code: 'EMERGENCY_EVENT_NOT_FOUND' });
    return ev;
  }
  createPackage(input = {}) {
    const eventId = String(input.eventId || '');
    const packageId = String(input.packageId || `pkg_${Date.now()}`);
    if (!safeId(packageId)) throw Object.assign(new Error('BAD_PACKAGE_ID'), { code: 'BAD_PACKAGE_ID' });
    const ev = this.getEvent(eventId);
    if (ev.status !== 'open') throw Object.assign(new Error('EVENT_CLOSED'), { code: 'EVENT_CLOSED' });
    const pkgDir = this.packageDir(packageId);
    if (fs.existsSync(this.packageFile(packageId))) {
      const existingPkg = readJson(this.packageFile(packageId));
      const existingManifest = readJson(path.join(pkgDir, 'manifest.json'));
      return {
        pkg: existingPkg,
        manifest: existingManifest,
        allocation: { exported: existingPkg.files || [], notExported: existingPkg.notExported || [], alreadyExisted: true },
      };
    }
    const allocated = allocateCap(input.plannedFiles || [], ev.exportedFiles, ev.capFiles);
    if (!allocated.exported.length) {
      throw Object.assign(new Error('NOT_EXPORTED_FILE_CAP'), { code: 'NOT_EXPORTED_FILE_CAP', notExported: allocated.notExported });
    }
    const createdAt = nowIso(input.now);
    const pkg = {
      schemaVersion: 'r161-package-v1', packageId, eventId, operatingDate: input.operatingDate,
      profile: input.profile || 'normal', materialPolicy: input.materialPolicy || 'external_self_search',
      targetCode: input.targetCode || null, targetName: input.targetName || null,
      templateVersion: 'r161-zh-v1', createdAt, status: 'EXPORTED',
      files: allocated.exported.map((f) => {
        const text = renderChinesePaper(f, { materialPolicy: input.materialPolicy, targetName: input.targetName, targetCode: input.targetCode });
        const paperSha256 = sha256Text(text);
        return Object.assign({}, f, { paperSha256, renderedPath: `outbox/${String(f.fileNo).padStart(3, '0')}-${f.moduleId}-${f.slot.replace(':', '')}.md` });
      }),
      notExported: allocated.notExported,
      imports: [],
    };
    ensureDir(path.join(pkgDir, 'outbox'));
    ensureDir(path.join(pkgDir, 'inbox'));
    ensureDir(path.join(pkgDir, 'originals'));
    for (const f of pkg.files) {
      fs.writeFileSync(path.join(pkgDir, f.renderedPath), renderChinesePaper(f, input), 'utf8');
    }
    const manifest = buildManifest(pkg);
    writeJsonAtomic(path.join(pkgDir, 'manifest.json'), manifest);
    writeJsonAtomic(this.packageFile(packageId), pkg);
    ev.packageIds.push(packageId);
    ev.exportedFiles += pkg.files.length;
    writeJsonAtomic(this.eventFile(eventId), ev);
    return { pkg, manifest, allocation: allocated };
  }
  getPackage(packageId) {
    const pkg = readJson(this.packageFile(packageId));
    if (!pkg) throw Object.assign(new Error('PACKAGE_NOT_FOUND'), { code: 'PACKAGE_NOT_FOUND' });
    return pkg;
  }
  savePackage(pkg) { writeJsonAtomic(this.packageFile(pkg.packageId), pkg); return pkg; }
  ingestReply(input = {}) {
    const packageId = String(input.packageId || '');
    const fileNo = Number(input.fileNo || 1);
    const pkg = this.getPackage(packageId);
    const manifest = readJson(path.join(this.packageDir(packageId), 'manifest.json'));
    const f = pkg.files.find((x) => Number(x.fileNo) === fileNo);
    const mf = manifest.files.find((x) => Number(x.fileNo) === fileNo);
    if (!f || !mf) throw Object.assign(new Error('FILE_NOT_FOUND'), { code: 'FILE_NOT_FOUND' });
    const raw = input.raw != null ? String(input.raw) : (input.filePath ? fs.readFileSync(input.filePath, 'utf8') : '');
    if (!raw.trim()) throw Object.assign(new Error('ANSWER_EMPTY'), { code: 'ANSWER_MISSING' });
    const sourceHash = sha256Text(raw);
    const legacyAttemptId = input.attemptId || `att_${sha256Text(packageId + fileNo + sourceHash).slice(0, 16)}`;
    const legacyIdemKey = [packageId, mf.questions[0] && mf.questions[0].examId, legacyAttemptId, sourceHash].join('|');
    const existing = pkg.imports.find((x) => x.idempotencyKey === legacyIdemKey || (x.sourceReplyHash === sourceHash && x.fileNo === fileNo));
    if (existing) {
      const importRecords = pkg.imports.filter((x) => x.fileNo === fileNo && x.sourceReplyHash === sourceHash);
      return { ok: true, noop: true, importRecord: existing, importRecords: importRecords.length ? importRecords : [existing], packageId, fileNo };
    }

    const originalName = input.sourceFileName || `reply-${fileNo}-${sourceHash.slice(0, 10)}.txt`;
    const originalRel = path.join('originals', originalName);
    fs.writeFileSync(path.join(this.packageDir(packageId), originalRel), raw, 'utf8');

    const isMultiM023 = f.moduleId === 'M023' && f.questions.length > 1;
    let parsed;
    if (f.moduleId === 'M023' && f.questions.length === 1) {
      const fields = parseM023Subheadings(raw);
      parsed = {
        answers: { [f.questions[0].examId]: { text: raw, fields: fields.fields } },
        issues: fields.issues,
        ok: fields.ok,
        parserVersion: fields.parserVersion,
      };
    } else if (isMultiM023) {
      parsed = parseM023MultiReply(raw, mf);
    } else {
      parsed = parseChineseReply(raw, mf);
    }

    const commonImport = {
      packageId,
      fileNo,
      source: input.source || 'manual_transport',
      transport: input.transport || 'M_A_FILE',
      takerPlatform: input.takerPlatform || null,
      attestation: input.attestation || null,
      sourceFileName: originalName,
      originalPath: originalRel,
      sourceReplyHash: sourceHash,
      sourceUrl: input.sourceUrl || null,
      answeredAt: input.answeredAt || nowIso(input.now),
      importedAt: nowIso(input.now),
    };

    if (isMultiM023) {
      const importBatchId = `imp_${sourceHash.slice(0, 16)}`;
      const records = mf.questions.map((q) => {
        const code = m023QuestionCode(q);
        const examResult = parsed.examResults.find((x) => x.examId === q.examId);
        const examOk = !!(examResult && examResult.ok && examResult.fields);
        const attemptId = input.attemptId
          ? `${input.attemptId}_${code}`
          : `att_${sha256Text([packageId, fileNo, q.examId, sourceHash].join('|')).slice(0, 16)}`;
        const importId = `${importBatchId}_${sha256Text(q.examId).slice(0, 8)}`;
        const issues = examResult ? examResult.issues : [{ code: 'MISSING_COMPANY_SECTION', examId: q.examId, targetCode: code }];
        return {
          ...commonImport,
          importId,
          importBatchId,
          idempotencyKey: [packageId, q.examId, attemptId, sourceHash].join('|'),
          attemptId,
          examIds: [q.examId],
          targetCode: code || null,
          targetName: q.targetName || (examResult && examResult.targetName) || null,
          parserVersion: parsed.parserVersion || null,
          issues,
          state: examOk ? 'IMPORTED' : 'ANSWER_NEEDS_REPAIR',
          normalized: examOk ? { [q.examId]: examResult.fields } : null,
        };
      });
      pkg.imports.push(...records);
      this.savePackage(pkg);
      return {
        ok: records.every((r) => r.state === 'IMPORTED'),
        noop: false,
        importBatchId,
        importRecord: records[0],
        importRecords: records,
        packageId,
        fileNo,
        issues: parsed.issues,
      };
    }

    const record = {
      ...commonImport,
      importId: `imp_${sourceHash.slice(0, 16)}`,
      idempotencyKey: legacyIdemKey,
      attemptId: legacyAttemptId,
      examIds: mf.questions.map((q) => q.examId),
      parserVersion: parsed.parserVersion || null,
      issues: parsed.issues,
      state: parsed.ok ? 'IMPORTED' : 'ANSWER_NEEDS_REPAIR',
      normalized: parsed.ok ? Object.fromEntries(Object.entries(parsed.answers).map(([examId, a]) => [examId, a.fields || { answerText: a.text }])) : null,
    };
    pkg.imports.push(record);
    this.savePackage(pkg);
    return { ok: parsed.ok, noop: false, importRecord: record, packageId, fileNo, issues: parsed.issues };
  }
  reparseImport(packageId, importId) {
    const pkg = this.getPackage(packageId);
    const record = pkg.imports.find((x) => x.importId === importId);
    if (!record) throw Object.assign(new Error('IMPORT_NOT_FOUND'), { code: 'IMPORT_NOT_FOUND' });
    const manifest = readJson(path.join(this.packageDir(packageId), 'manifest.json'));
    const mf = manifest.files.find((x) => Number(x.fileNo) === Number(record.fileNo));
    const raw = fs.readFileSync(path.join(this.packageDir(packageId), record.originalPath), 'utf8');
    let parsed;
    if (mf && mf.moduleId === 'M023' && mf.questions.length > 1) {
      const multi = parseM023MultiReply(raw, mf);
      const examId = record.examIds && record.examIds[0];
      const examResult = multi.examResults.find((x) => x.examId === examId);
      const examOk = !!(examResult && examResult.ok && examResult.fields);
      record.issues = examResult ? examResult.issues : [{ code: 'MISSING_COMPANY_SECTION', examId }];
      record.state = examOk ? 'IMPORTED' : 'ANSWER_NEEDS_REPAIR';
      record.normalized = examOk ? { [examId]: examResult.fields } : null;
      record.parserVersion = multi.parserVersion;
    } else if (mf && mf.moduleId === 'M023' && mf.questions.length === 1) {
      const fields = parseM023Subheadings(raw);
      parsed = {
        answers: { [mf.questions[0].examId]: { text: raw, fields: fields.fields } },
        issues: fields.issues,
        ok: fields.ok,
        parserVersion: fields.parserVersion,
      };
      record.issues = parsed.issues;
      record.state = parsed.ok ? 'IMPORTED' : 'ANSWER_NEEDS_REPAIR';
      record.normalized = parsed.ok
        ? Object.fromEntries(Object.entries(parsed.answers).map(([examId, a]) => [examId, a.fields || { answerText: a.text }]))
        : null;
      record.parserVersion = parsed.parserVersion || record.parserVersion || null;
    } else {
      parsed = parseChineseReply(raw, mf);
      record.issues = parsed.issues;
      record.state = parsed.ok ? 'IMPORTED' : 'ANSWER_NEEDS_REPAIR';
      record.normalized = parsed.ok
        ? Object.fromEntries(Object.entries(parsed.answers).map(([examId, a]) => [examId, a.fields || { answerText: a.text }]))
        : null;
      record.parserVersion = parsed.parserVersion || record.parserVersion || null;
    }
    record.reparsedAt = nowIso();
    this.savePackage(pkg);
    return { ok: record.state === 'IMPORTED', importRecord: record, issues: record.issues };
  }
  grantFile(grantId) {
    if (!safeId(grantId)) throw Object.assign(new Error('BAD_GRANT_ID'), { code: 'BAD_GRANT' });
    return path.join(this.grantDir, `${grantId}.json`);
  }
  createGrant(input = {}) {
    if (!input.userQuote || !input.anchor) throw Object.assign(new Error('USER_QUOTE_REQUIRED'), { code: 'BAD_GRANT' });
    if (!Array.isArray(input.reviewerPool) || !input.reviewerPool.length) throw Object.assign(new Error('REVIEWER_POOL_REQUIRED'), { code: 'BAD_GRANT' });
    const grantId = input.grantId || `grant_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const grant = {
      schemaVersion: 'r161-grant-v1', grantId, status: 'active',
      authorizedBy: 'user', userQuote: input.userQuote, anchor: input.anchor,
      createdAt: nowIso(input.now), expiresAt: input.expiresAt || null,
      scope: {
        eventIds: input.eventIds || [], packageIds: input.packageIds || [], examIds: input.examIds || [],
        sources: input.sources || ['manual_transport', 'doubao_emergency'], transports: input.transports || ['M_A_FILE', 'M_B_DIR', 'M_B_HTTP'],
      },
      reviewerPool: input.reviewerPool, dailyLimit: input.dailyLimit || 20, used: [], revokedAt: null,
      // 自动提交必须逐 grant 显式开启；旧 grant/手工 CLI 不受影响。
      autoSubmit: input.autoSubmit === true,
      autoSubmitReviewerPool: Array.isArray(input.autoSubmitReviewerPool) ? input.autoSubmitReviewerPool : null,
    };
    writeJsonAtomic(this.grantFile(grantId), grant);
    return grant;
  }
  getGrant(grantId) { return readJson(this.grantFile(grantId)); }
  recordGrantUse(grantId, use) {
    const g = this.getGrant(grantId);
    if (!g) throw Object.assign(new Error('EMERGENCY_GRANT_MISSING'), { code: 'EMERGENCY_GRANT_MISSING' });
    g.used.push(Object.assign({ at: nowIso() }, use));
    writeJsonAtomic(this.grantFile(grantId), g);
    return g;
  }
  candidatePath(moduleId, feedId) {
    if (!/^M\d{3}$/.test(moduleId) || !safeId(feedId)) throw Object.assign(new Error('BAD_CANDIDATE_ID'), { code: 'BAD_PACKAGE_ID' });
    return path.join(this.candidateDir, moduleId, `${feedId}.json`);
  }
  writeCandidate(doc = {}) {
    if (!doc.module || !doc.examId || !doc.feedId) throw Object.assign(new Error('CANDIDATE_FIELDS_REQUIRED'), { code: 'BAD_PACKAGE_ID' });
    const file = this.candidatePath(doc.module, doc.feedId);
    const candidate = Object.assign({
      schemaVersion: 'r161-candidate-v1', status: 'candidate', createdAt: nowIso(), adoptedAt: null, rejectedAt: null,
    }, doc);
    if (fs.existsSync(file)) {
      const old = readJson(file);
      const key = (x) => JSON.stringify({ examId: x.examId, module: x.module, fields: x.fields, review: x.review, source: x.source, packageId: x.packageId, status: x.status });
      if (key(old) === key(candidate)) return { ok: true, noop: true, file, candidate: old };
      throw Object.assign(new Error('CANDIDATE_CONFLICT'), { code: 'CANDIDATE_CONFLICT', file });
    }
    writeJsonAtomic(file, candidate);
    return { ok: true, noop: false, file, candidate };
  }
  readCandidate(moduleId, feedId) { return readJson(this.candidatePath(moduleId, feedId)); }
  listCandidates(moduleId, examId) {
    const dir = path.join(this.candidateDir, moduleId);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => readJson(path.join(dir, f))).filter((d) => d && (!examId || d.examId === examId));
  }
}

function authorizeEmergencyReview(input = {}) {
  const { grant, reviewer, examId, packageId, eventId, source, transport, now } = input;
  if (!reviewer || !String(reviewer).trim()) return { ok: false, code: 'REVIEWER_IDENTITY_INVALID' };
  if (!grant || grant.status !== 'active') return { ok: false, code: 'EMERGENCY_GRANT_MISSING' };
  if (grant.expiresAt && new Date(grant.expiresAt).getTime() <= new Date(now || Date.now()).getTime()) {
    return { ok: false, code: 'EMERGENCY_GRANT_EXPIRED' };
  }
  const pool = (grant.reviewerPool || []).map(normalizeActor);
  if (!pool.includes(normalizeActor(reviewer))) return { ok: false, code: 'EMERGENCY_REVIEWER_NOT_ALLOWED' };
  const s = grant.scope || {};
  const inList = (arr, v) => !Array.isArray(arr) || !arr.length || arr.includes(v);
  if (!inList(s.examIds, examId) || !inList(s.packageIds, packageId) || !inList(s.eventIds, eventId)) {
    return { ok: false, code: 'EMERGENCY_GRANT_SCOPE_MISMATCH' };
  }
  if (source && Array.isArray(s.sources) && s.sources.length && !s.sources.includes(source)) return { ok: false, code: 'EMERGENCY_GRANT_SCOPE_MISMATCH' };
  if (transport && Array.isArray(s.transports) && s.transports.length && !s.transports.includes(transport)) return { ok: false, code: 'EMERGENCY_GRANT_SCOPE_MISMATCH' };
  const dailyLimit = Number(grant.dailyLimit || 0);
  if (dailyLimit > 0) {
    const day = beijingDay(now || Date.now());
    const usedToday = (Array.isArray(grant.used) ? grant.used : [])
      .filter((u) => !u.at || beijingDay(u.at) === day).length;
    if (usedToday >= dailyLimit) return { ok: false, code: 'EMERGENCY_GRANT_QUOTA_EXCEEDED' };
  }
  return { ok: true, grantId: grant.grantId };
}

/**
 * 服务端阅卷策略。新应急/双阅记录不得借用 legacy direct_internal 绕过授权与自阅。
 */
function evaluateReview(input = {}) {
  const review = input.review || {};
  const takerIdentity = input.takerIdentity || review.takerIdentity || review.takerPlatform || null;
  const reviewer = review.reviewer || review.reviewerId || input.reviewerIdentity || null;
  const mode = review.reviewMode || review.mode || 'legacy_direct_internal';
  const emergency = input.emergency === true || mode === 'emergency_single' ||
    String(takerIdentity || '').startsWith('doubao_emergency') || String(takerIdentity || '').startsWith('manual_');

  if (emergency && takerIdentity && reviewer && sameReviewActor(takerIdentity, reviewer)) {
    return { ok: false, code: 'SELF_REVIEW_FORBIDDEN', reviewPass: false };
  }
  if (mode === 'emergency_single') {
    const auth = authorizeEmergencyReview({
      grant: input.grant, reviewer, examId: input.examId, packageId: input.packageId, eventId: input.eventId,
      source: input.source || review.source, transport: input.transport || review.transport, now: input.now,
    });
    if (!auth.ok) return { ok: false, code: auth.code, reviewPass: false };
    if (review.decision === 'reject') return { ok: true, code: null, reviewPass: false, mode };
    if (review.decision !== 'pass') return { ok: false, code: 'REVIEWER_NOT_ALLOWED_FOR_MODE', reviewPass: false };
    return { ok: true, code: null, reviewPass: true, mode, grantId: auth.grantId };
  }
  if (mode === 'normal_double_v17' || review.reviewMode === 'double') {
    const votes = Array.isArray(review.votes) ? review.votes : (Array.isArray(review.reviewers) ? review.reviewers.map((r) => typeof r === 'string' ? { reviewer: r, decision: review.result || review.decision } : r) : []);
    if (review.dispute === true || votes.some((v) => v.decision === 'reject') || review.decision === 'reject') {
      return { ok: false, code: 'REVIEW_DISPUTED', reviewPass: false, mode };
    }
    const passVotes = votes.filter((v) => v && v.decision === 'pass' && v.reviewer);
    const distinct = new Set(passVotes.map((v) => normalizeActor(v.reviewer)));
    if (distinct.size < 2 || passVotes.length < 2) return { ok: false, code: 'DOUBLE_REVIEW_INCOMPLETE', reviewPass: false, mode };
    if (takerIdentity && passVotes.some((v) => sameReviewActor(takerIdentity, v.reviewer))) {
      return { ok: false, code: 'SELF_REVIEW_FORBIDDEN', reviewPass: false, mode };
    }
    return { ok: true, code: null, reviewPass: true, mode };
  }
  // 仅旧记录兼容；161 应急来源不允许落到此分支。
  if (emergency) return { ok: false, code: 'REVIEWER_NOT_ALLOWED_FOR_MODE', reviewPass: false };
  const legacyPass = review.mode === 'direct_internal_review' && review.decision === 'pass';
  return { ok: true, code: null, reviewPass: legacyPass, mode: 'legacy_direct_internal' };
}

function capacitySnapshot() {
  return {
    disclaimer: '配置上限与计划算术，不是实测吞吐或账单。',
    normalAiTasks: 66,
    heaviestAiTasks: 70,
    filesWithSlotNormal: 21,
    filesWithSlotHeaviest: 25,
    capFilesPerEvent: CAP_FILES_PER_EVENT,
    notExportedNormal: 1,
    notExportedHeaviest: 5,
    reviewerDailyConfig: { workbuddy: 20, doubao: 50, traeOverflow: 0, dshOverflow: 0 },
    doubleReviewMaxWithWbDoubao: 20,
    reviewerPoolTotal: 70,
    doubaoAsTakerBacklogAtWb20: { normal: 46, heaviest: 50 },
    normalDoubleDefaultEnabled: false,
    quotaExpansionApproved: false,
  };
}

module.exports = {
  CAP_FILES_PER_EVENT, MAX_QUESTIONS_PER_FILE, MAX_CHINESE_UNITS_PER_FILE,
  EMERGENCY_PLATFORMS, EMERGENCY_ATTESTATIONS, MANUAL_STATES, ERROR_CODES,
  sha256Text, beijingDay, normalizeActor, isDoubaoActor, sameReviewActor, chineseUnits, zhNo, answerModeOf, dueStartOf, compareTasks,
  buildTransportFiles, allocateCap, renderChinesePaper, m023Template, m023MultiTemplate, m023QuestionCode, buildManifest,
  parseChineseReply, parseM023Subheadings, parseM023CompanyBlocks, parseM023MultiReply, m023Fields, M023_PARSER_VERSION, EmergencyStore,
  authorizeEmergencyReview, evaluateReview, capacitySnapshot,
};
