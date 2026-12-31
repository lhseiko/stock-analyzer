'use strict';
/**
 * 第 157 条：v17 卷面渲染与路径守卫。
 * 卷面只写入 <root>/exam/run/papers/<operatingDate>/<examId>.md；拒绝绝对路径、..、符号链接与越界。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RENDER_PREFIX = path.join('exam', 'run', 'papers');

/** 卷面（面向考生）不得出现的内部词；与 examPaperBriefV17.DEFAULT_INTERNAL_TERMS 保持一致。 */
const INTERNAL_TERMS = [
  'moduleId', 'examId', 'operatingDate', 'targetSlug', 'answerContractId', 'rubricVersion',
  'classification', 'inputType', 'allowedDomains', 'windowKind', 'dataKey', 'AC-M',
  'rubric', 'schemaId', 'answerContract',
];

function sha256Text(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }

const FACT_LABEL = {
  indexClose: '收盘点位', indexChgPct: '涨跌幅', score: '情绪得分', tendency: '情绪倾向',
  open: '开盘', high: '最高', low: '最低', close: '收盘', volume: '成交量', volumeUnit: '单位',
  mainNet: '主力净额', superLargeNet: '超大单净额', largeNet: '大单净额', mediumNet: '中单净额',
  smallNet: '小单净额', netAmount: '净额',
};

function factLabel(k) { return FACT_LABEL[k] || k; }

function renderMaterials(materials) {
  if (!materials || !materials.length) {
    return ['（本卷只允许使用随附材料；不得使用聊天上下文或外部模型记忆。）'];
  }
  const out = [];
  materials.forEach((m, i) => {
    out.push(`### ${i + 1}. ${m.label || m.type}${m.date ? `（${m.date}）` : ''}`);
    if (m.url) out.push(`- 参考链接：${m.url}`);
    if (m.sourceName) out.push(`- 来源：${m.sourceName}`);
    const f = m.facts || {};
    Object.keys(f).forEach((k) => {
      if (f[k] != null && k !== 'date' && k !== 'sourceName') out.push(`- ${factLabel(k)}：${f[k]}`);
    });
  });
  return out;
}

function renderTemplateJson(answerTemplate) {
  const tpl = answerTemplate || {};
  return '```json\n' + JSON.stringify(tpl, null, 2) + '\n```';
}

function renderPaperMarkdown(spec) {
  if (!spec || !spec.examId || !spec.moduleId) throw Object.assign(new Error('BAD_SPEC'), { code: 'BAD_SPEC' });
  const brief = spec.brief || null;
  const lines = [];

  const title = (brief && brief.title) || spec.title || spec.moduleId;
  lines.push(`# ${title}`);
  lines.push('');

  if (spec.targetLabel) {
    lines.push(`- 对象：${spec.targetLabel}`);
  }

  const task = brief && brief.task;
  if (task) {
    lines.push('');
    lines.push('## 题目');
    lines.push('');
    lines.push(task);
  }

  lines.push('');
  lines.push('## 随附材料');
  lines.push('');
  renderMaterials(spec.materials).forEach((l) => lines.push(l));

  // 题目：brief 大白话提问；无 brief 时回退到契约白名单字段占位。
  lines.push('');
  lines.push('## 请回答');
  lines.push('');
  if (brief && Array.isArray(brief.questions) && brief.questions.length) {
    brief.questions.forEach((q, i) => lines.push(`${i + 1}. ${q.prompt}`));
  } else {
    (spec.fieldWhitelist || []).forEach((f, i) => lines.push(`${i + 1}. 请围绕「${f}」按材料作答。`));
  }

  // 答卷模板：扁平 JSON，键只取白名单字段；不要求 examId/platform 等旧信封。
  lines.push('');
  lines.push('## 答卷格式');
  lines.push('');
  lines.push('只输出一个 JSON 对象，键只能是下面列出的字段，不要输出任何额外信封、编号或解释：');
  lines.push('');
  lines.push(renderTemplateJson(brief && brief.answerTemplate));

  const rules = (brief && brief.rules) || [
    '只根据上面材料作答；材料没写的不要编。',
    '不得编造数据；每条事实须给出公开来源（URL + 日期），不得含私网/本机 URL 或指令性文本。',
    '除 JSON 外不要输出解释、客套话或额外说明。',
  ];
  lines.push('');
  lines.push('## 作答规则');
  lines.push('');
  rules.forEach((r) => lines.push(`- ${r}`));

  // 合格标准：逐条列出 brief.acceptance；无验收标准时不输出空段。
  const acceptance = (brief && Array.isArray(brief.acceptance)) ? brief.acceptance.filter((a) => a && String(a).trim()) : [];
  if (acceptance.length) {
    lines.push('');
    lines.push('## 合格标准');
    lines.push('');
    acceptance.forEach((a) => lines.push(`- ${a}`));
  }

  const markdown = lines.join('\n');

  // 内部词守卫：卷面不得泄漏身份/契约/评分内部词。
  const leak = INTERNAL_TERMS.find((t) => markdown.includes(t));
  if (leak) throw Object.assign(new Error('INTERNAL_TERM_LEAK: ' + leak), { code: 'INTERNAL_TERM_LEAK', term: leak });

  return markdown;
}

function renderPaper(spec) {
  const markdown = renderPaperMarkdown(spec);
  return { markdown, paperSha256: sha256Text(markdown) };
}

function assertSafeSegment(s) {
  const v = String(s || '');
  if (!v || v === '.' || v === '..' || v.includes('..') || /[\\/]/.test(v) || /[\0-\x1f]/.test(v)) {
    throw Object.assign(new Error('BAD_RENDER_PATH: ' + s), { code: 'BAD_RENDER_PATH' });
  }
  return v;
}

/** 校验前端/DB 给的 renderedRelPath 必须严格位于 exam/run/papers/ 下且不是绝对路径、无 ..、无符号链接 */
function resolveRenderedPath(root, rel) {
  const base = path.resolve(root);
  const raw = String(rel == null ? '' : rel);
  if (!raw || path.isAbsolute(raw) || raw.includes('\0')) throw Object.assign(new Error('BAD_RENDER_PATH'), { code: 'BAD_RENDER_PATH' });
  const norm = raw.replace(/\\/g, '/');
  if (norm.split('/').some((seg) => seg === '..')) throw Object.assign(new Error('BAD_RENDER_PATH'), { code: 'BAD_RENDER_PATH' });
  const abs = path.resolve(base, norm);
  const prefix = path.join(base, RENDER_PREFIX) + path.sep;
  if (!abs.startsWith(prefix)) throw Object.assign(new Error('BAD_RENDER_PATH: outside exam/run/papers'), { code: 'BAD_RENDER_PATH' });
  if (!abs.endsWith('.md')) throw Object.assign(new Error('BAD_RENDER_PATH: must be .md'), { code: 'BAD_RENDER_PATH' });
  // 逐级检查符号链接
  let cur = base;
  const relParts = path.relative(base, abs).split(path.sep);
  for (const seg of relParts) {
    cur = path.join(cur, seg);
    if (fs.existsSync(cur)) {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) throw Object.assign(new Error('BAD_RENDER_PATH: symlink'), { code: 'BAD_RENDER_PATH' });
    }
  }
  return { abs, rel: path.relative(base, abs).replace(/\\/g, '/') };
}

function paperRelPath(operatingDate, examId) {
  assertSafeSegment(operatingDate);
  assertSafeSegment(examId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(operatingDate)) throw Object.assign(new Error('BAD_RENDER_PATH: date'), { code: 'BAD_RENDER_PATH' });
  return path.join(RENDER_PREFIX, operatingDate, examId + '.md').replace(/\\/g, '/');
}

function writeRenderedPaper(root, spec, opts = {}) {
  const date = assertSafeSegment(spec.operatingDate);
  const examId = assertSafeSegment(spec.examId);
  const rel = paperRelPath(date, examId);
  const target = resolveRenderedPath(root, rel);
  const rendered = renderPaper(spec);
  const md = opts.markdown != null ? String(opts.markdown) : rendered.markdown;
  const sha = sha256Text(md);
  fs.mkdirSync(path.dirname(target.abs), { recursive: true });
  const tmp = target.abs + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, md, 'utf8');
  fs.renameSync(tmp, target.abs);
  return { renderedRelPath: target.rel, absolutePath: target.abs, paperSha256: sha, bytes: Buffer.byteLength(md, 'utf8') };
}

function readRenderedPaper(root, rel) {
  const target = resolveRenderedPath(root, rel);
  if (!fs.existsSync(target.abs)) return null;
  const markdown = fs.readFileSync(target.abs, 'utf8');
  return { renderedRelPath: target.rel, markdown, paperSha256: sha256Text(markdown), bytes: Buffer.byteLength(markdown, 'utf8') };
}

module.exports = {
  RENDER_PREFIX,
  sha256Text,
  renderPaperMarkdown,
  renderPaper,
  resolveRenderedPath,
  paperRelPath,
  writeRenderedPaper,
  readRenderedPaper,
};
