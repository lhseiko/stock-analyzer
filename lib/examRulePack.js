/**
 * lib/examRulePack.js — 第 141 条 试卷化 P2：规则包加载/定位/校验
 * 唯一事实源：exam/rules/index.json + exam/rules/<questionId>.json
 * 边界：只读、无副作用、不调模型；M099 不在规则包内（旧路径保持独立）。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const RULES_DIR = path.join(__dirname, '..', 'exam', 'rules');
const INDEX_FILE = path.join(RULES_DIR, 'index.json');
const MODULE_RE = /^M\d{3}$/;
const TARGET_RE = /^[A-Za-z0-9._-]{1,64}$/;

let _cache = null;
function ruleErr(code, message) { const e = new Error(code + ': ' + message); e.code = code; return e; }

function normalizeIndex(raw) {
  const idx = raw && typeof raw === 'object' ? raw : {};
  const questions = Array.isArray(idx.questions) ? idx.questions.slice() : [];
  const moduleToQuestion = {};
  for (const q of questions) {
    if (!q || !q.questionId || !Array.isArray(q.moduleIds) || !q.moduleIds.length) throw ruleErr('RULE_INDEX_INVALID', 'index.json 的 questions 项缺 questionId/moduleIds');
    for (const m of q.moduleIds) {
      if (!MODULE_RE.test(String(m))) throw ruleErr('RULE_MODULE_INVALID', `非法模块号：${m}`);
      if (moduleToQuestion[m]) throw ruleErr('RULE_MODULE_DUP', `模块重复登记：${m}`);
      moduleToQuestion[m] = q.questionId;
    }
  }
  return { version: idx.version || 1, questions, moduleToQuestion };
}

function loadAll(opts = {}) {
  if (_cache && !opts.reload) return _cache;
  if (!fs.existsSync(INDEX_FILE)) throw ruleErr('RULE_INDEX_MISSING', '缺少 exam/rules/index.json');
  const raw = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
  const index = normalizeIndex(raw);
  const rules = {};
  for (const q of index.questions) {
    const file = path.join(RULES_DIR, String(q.file || (q.questionId + '.json')));
    if (!fs.existsSync(file)) throw ruleErr('RULE_FILE_MISSING', `缺少规则包：${q.file || q.questionId + '.json'}`);
    const rule = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (rule.questionId !== q.questionId) throw ruleErr('RULE_ID_MISMATCH', `规则包 questionId(${rule.questionId}) 与索引(${q.questionId})不一致`);
    if (!Array.isArray(rule.moduleIds) || rule.moduleIds.join(',') !== q.moduleIds.join(',')) throw ruleErr('RULE_MODULES_MISMATCH', `规则包 moduleIds 与索引不一致：${q.questionId}`);
    if (!['card_ext', 'field_ext_read'].includes(rule.mode)) throw ruleErr('RULE_MODE_INVALID', `mode 非法：${rule.mode}`);
    if (!MODULE_RE.test(String(rule.feedModule || ''))) throw ruleErr('RULE_FEED_MODULE_INVALID', `feedModule 非法：${rule.feedModule}`);
    if (!rule.moduleIds.includes(rule.feedModule)) throw ruleErr('RULE_FEED_MODULE_NOT_IN_MODULES', `feedModule(${rule.feedModule}) 不在 moduleIds 内：${q.questionId}`);
    rules[q.questionId] = rule;
  }
  _cache = { index, rules };
  return _cache;
}

function resolveFeedModule(moduleId) {
  const { index, rules } = loadAll();
  const qid = index.moduleToQuestion[moduleId];
  if (!qid) return moduleId;
  return rules[qid].feedModule || moduleId;
}

function getQuestionByModule(moduleId) {
  const { index, rules } = loadAll();
  const qid = index.moduleToQuestion[moduleId];
  return qid ? rules[qid] : null;
}

function getRule(questionId) { return loadAll().rules[questionId] || null; }
function isP2Module(moduleId) { return !!loadAll().index.moduleToQuestion[moduleId]; }
function getP2Modules() { return Object.keys(loadAll().index.moduleToQuestion); }
function getCardModules() { return getP2Modules().filter((m) => getQuestionByModule(m).mode === 'card_ext'); }
function getFieldModules() { return getP2Modules().filter((m) => getQuestionByModule(m).mode === 'field_ext_read'); }
function getModulesForQuestion(questionId) { const r = getRule(questionId); return r ? r.moduleIds.slice() : []; }
function getModuleMode(moduleId) { const r = getQuestionByModule(moduleId); return r ? r.mode : null; }
function isFieldModule(moduleId) { return getModuleMode(moduleId) === 'field_ext_read'; }
function canTransitionToDoneExt(moduleId) { const r = getQuestionByModule(moduleId); return !!r && r.mode === 'card_ext'; }

function validateTarget(kind, target) {
  const s = String(target == null ? '' : target);
  if (!TARGET_RE.test(s) || /^\.+$/.test(s) || s.includes('..')) return false;
  if (kind === 'market') return s === 'MKT-ALL';
  if (kind === 'stock') return /^\d{6}$/.test(s);
  if (kind === 'sector') return /^IND-[A-Za-z0-9._-]{1,60}$/.test(s);
  if (kind === 'week') return /^WEEK-\d{4}-W\d{2}$/.test(s);
  return false;
}

function validateYmd(date) {
  const v = String(date == null ? '' : date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return !isNaN(t.getTime()) && t.getUTCFullYear() === y && t.getUTCMonth() + 1 === m && t.getUTCDate() === d;
}

function validateModuleRule(moduleId, opts = {}) {
  const rule = getQuestionByModule(moduleId);
  if (!rule) throw ruleErr('MODULE_NOT_REGISTERED', `模块未登记规则包：${moduleId}`);
  const state = opts.state;
  if (state != null) {
    if (rule.mode === 'card_ext') {
      const allowed = opts.initial ? ['suggest'] : ['suggest', 'done_ext', 'partial'];
      if (!allowed.includes(state)) throw ruleErr('RULE_STATE_INVALID', `${moduleId} 在 ${opts.initial ? '导入/初始态' : '运行态'} 不允许 state=${state}`);
    } else if (state !== 'mixed') throw ruleErr('RULE_STATE_INVALID', `字段级模块 ${moduleId} 始终须为 mixed，实际 ${state}`);
  }
  return rule;
}

function validateRulePack(doc) {
  const d = doc || (fs.existsSync(path.join(__dirname, '..', 'exam', 'modules.json')) ? JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'exam', 'modules.json'), 'utf8')) : { modules: [] });
  const byId = {}; for (const m of d.modules || []) byId[m.moduleId] = m;
  const { rules } = loadAll();
  const errors = [];
  for (const qid of Object.keys(rules)) {
    const r = rules[qid];
    for (const m of r.moduleIds) {
      const mod = byId[m];
      if (!mod) { errors.push({ module: m, code: 'MODULE_MISSING' }); continue; }
      if (r.mode === 'card_ext' && mod.state === 'done_ext' && mod.examId == null) errors.push({ module: m, code: 'DONE_EXT_NO_EXAM' });
      if (r.mode === 'field_ext_read' && mod.state !== 'mixed') errors.push({ module: m, code: 'FIELD_MODULE_NOT_MIXED', state: mod.state });
    }
  }
  for (const id of ['M124', 'M021']) if (rules[id]) errors.push({ module: id, code: 'FORBIDDEN_MODULE_IN_RULES' });
  return { ok: errors.length === 0, errors };
}

module.exports = {
  RULES_DIR, INDEX_FILE, TARGET_RE, MODULE_RE,
  loadAll, resolveFeedModule, getQuestionByModule, getRule, isP2Module, getP2Modules,
  getCardModules, getFieldModules, getModulesForQuestion, getModuleMode, isFieldModule,
  canTransitionToDoneExt, validateTarget, validateYmd, validateModuleRule, validateRulePack,
  _clearCache() { _cache = null; },
};