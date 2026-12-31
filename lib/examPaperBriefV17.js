'use strict';
/**
 * 第 158 条：v17 试卷 brief（通俗模板）读取与校验。
 * brief 只描述面向外部考生的题目、字段说明与答卷模板；内部身份/契约字段不进卷面。
 * 校验只对照本地 answer-contracts，不联网、不调模型。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const BRIEF_DIR = path.join(ROOT, 'exam', 'briefs', 'v17');
const CONTRACTS_PATH = path.join(ROOT, 'exam', 'answer-contracts.json');

/** 卷面（面向考生）不得出现的内部词；brief 配置列在 paperForbiddenTerms，不在此重复校验。 */
const DEFAULT_INTERNAL_TERMS = [
  'moduleId', 'examId', 'operatingDate', 'targetSlug', 'answerContractId', 'rubricVersion',
  'classification', 'inputType', 'allowedDomains', 'windowKind', 'dataKey', 'AC-M',
  'rubric', 'schemaId', 'answerContract',
];

function loadContracts(p) {
  return JSON.parse(fs.readFileSync(p || CONTRACTS_PATH, 'utf8'));
}

function whitelistOf(contract) {
  if (!contract) return [];
  return contract.fieldWhitelist || contract.requiredFields || [];
}

/** 收集面向考生的文本（不含配置项 paperForbiddenTerms / forbiddenFields）。 */
function collectHumanText(brief) {
  const parts = [];
  if (brief.title) parts.push(brief.title);
  if (brief.task) parts.push(brief.task);
  if (brief.materials && brief.materials.note) parts.push(brief.materials.note);
  (brief.questions || []).forEach((q) => { if (q.prompt) parts.push(q.prompt); });
  (brief.rules || []).forEach((r) => parts.push(r));
  (brief.acceptance || []).forEach((a) => parts.push(a));
  return parts.join('\n');
}

function validateBrief(brief, contract) {
  const errors = [];
  if (!brief || typeof brief !== 'object') return { ok: false, errors: ['BRIEF_NOT_OBJECT'], whitelist: [] };
  if (!brief.moduleId) errors.push('BRIEF_MODULE_ID_MISSING');
  if (!contract) errors.push('CONTRACT_NOT_FOUND: ' + brief.moduleId);

  const wl = whitelistOf(contract);

  if (!brief.title || !String(brief.title).trim()) errors.push('TITLE_EMPTY');
  if (!brief.task || !String(brief.task).trim()) errors.push('TASK_EMPTY');

  (brief.questions || []).forEach((q) => {
    if (!q.key) errors.push('QUESTION_KEY_MISSING');
    else if (!wl.includes(q.key)) errors.push('QUESTION_KEY_NOT_IN_WHITELIST: ' + q.key);
    if (!q.prompt || !String(q.prompt).trim()) errors.push('QUESTION_PROMPT_EMPTY: ' + (q.key || ''));
  });

  const tplKeys = Object.keys(brief.answerTemplate || {});
  wl.forEach((k) => { if (!tplKeys.includes(k)) errors.push('TEMPLATE_MISSING_FIELD: ' + k); });
  tplKeys.forEach((k) => { if (!wl.includes(k)) errors.push('TEMPLATE_FIELD_NOT_IN_WHITELIST: ' + k); });

  const local = (contract && (contract.localDeterministicFields || contract.forbiddenFields)) || [];
  (brief.forbiddenFields || []).forEach((f) => {
    if (local.length && !local.includes(f)) errors.push('FORBIDDEN_FIELD_NOT_LOCAL: ' + f);
  });

  const terms = Array.isArray(brief.paperForbiddenTerms) && brief.paperForbiddenTerms.length
    ? brief.paperForbiddenTerms
    : DEFAULT_INTERNAL_TERMS;
  const text = collectHumanText(brief);
  terms.forEach((t) => { if (t && text.includes(t)) errors.push('INTERNAL_TERM_LEAK: ' + t); });

  return { ok: errors.length === 0, errors, whitelist: wl };
}

function loadBrief(moduleId, opts = {}) {
  const contracts = opts.contracts || loadContracts(opts.contractsPath);
  const contract = contracts.modules && contracts.modules[moduleId];
  const dir = opts.briefDir || BRIEF_DIR;
  const file = path.join(dir, moduleId + '.json');
  let brief;
  try {
    brief = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw Object.assign(new Error('BRIEF_NOT_FOUND: ' + moduleId), { code: 'BRIEF_NOT_FOUND', moduleId });
  }
  const v = validateBrief(brief, contract);
  return { brief, contract, ok: v.ok, errors: v.errors, whitelist: v.whitelist };
}

function loadAllBriefs(opts = {}) {
  const contracts = opts.contracts || loadContracts(opts.contractsPath);
  const dir = opts.briefDir || BRIEF_DIR;
  const briefs = {};
  const errors = [];
  let files = [];
  if (fs.existsSync(dir)) files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  files.forEach((f) => {
    const moduleId = f.slice(0, -5);
    const r = loadBrief(moduleId, { contracts, briefDir: dir });
    briefs[moduleId] = r;
    if (!r.ok) errors.push(...r.errors.map((e) => moduleId + ': ' + e));
  });
  return { briefs, ok: errors.length === 0, errors };
}

module.exports = {
  BRIEF_DIR,
  DEFAULT_INTERNAL_TERMS,
  loadContracts,
  whitelistOf,
  collectHumanText,
  validateBrief,
  loadBrief,
  loadAllBriefs,
};
