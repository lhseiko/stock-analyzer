'use strict';
/**
 * 第 157 条：v17 试卷规格生成（24 模块全映射）。
 * 试卷正文只允许来自本地契约/材料（DB/文件），不携带 AI 聊天上下文、不调用模型。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const CONTRACTS_PATH = path.join(ROOT, 'exam', 'answer-contracts.json');

const MODULE_TITLES = {
  M004: '热点快评', M006: '盘面异动', M008: '资金流向', M010: '主力资金解读',
  M014: '市场热点原始供料', M015: '行业周报', M016: '公告快讯原始供料', M023: '涨跌停复盘',
  M036: '综合研判', M037: '估值分析', M038: '财报解读', M039: '财报延伸分析',
  M046: '分部估值', M052: '财报问答', M064: '周度复盘', M065: '事件点评',
  M079: '行业比较', M080: '行业景气', M083: '趋势研判', M097: '评级快讯原始供料',
  M099: '主力资金', M104: '全市场情绪', M112: '按需个股分析', M124: '交易计划',
};

// 与 02 v11 §二.9 21 答题模块清单对齐；3 供料模块 M014/M016/M097 不发答题卷。
const MODULE_MATERIALS = {
  M004: ['market_snapshot'], M006: ['market_snapshot'], M008: ['fund_flow_snapshot'],
  M010: ['fund_flow_snapshot', 'market_snapshot'], M014: ['external_news_feed'],
  M015: ['industry_weekly'], M016: ['announcement_feed'], M023: ['market_snapshot'],
  M036: ['input_snapshots'], M037: ['valuation_snapshot'], M038: ['financial_report'],
  M039: ['financial_report'], M046: ['financial_report'], M052: ['financial_report'],
  M064: ['weekly_snapshot'], M065: ['event_snapshot'], M079: ['industry_snapshot'],
  M080: ['industry_snapshot'], M083: ['trend_snapshot'], M097: ['rating_feed'],
  M099: ['fund_flow_snapshot', 'market_snapshot'], M104: ['market_snapshot'],
  M112: ['symbol_request'], M124: ['weekly_snapshot'],
};

function loadContracts(p) {
  return JSON.parse(fs.readFileSync(p || process.env.SA_EXAM_CONTRACTS || CONTRACTS_PATH, 'utf8'));
}

function fieldSpec(name) {
  if (name === 'sources') return { name, type: 'array<string|object>', required: true, description: '公开来源清单（URL + 日期，不得私网/本机）' };
  if (name === 'asOf') return { name, type: 'string', required: true, description: '数据截止时间（北京时间/交易日）' };
  if (name === 'period') return { name, type: 'string', required: true, description: '报告期/统计期间' };
  if (name === 'keyMetrics') return { name, type: 'array<object>', required: true, description: 'keyMetrics：仅指回材料 metricRef + 文字 interpretation，禁止写数值' };
  if (name === 'events' || name === 'items' || name === 'claims') return { name, type: 'array', required: true, description: '按材料逐条摘录，不得补造事实或数值' };
  return { name, type: 'string|array|object', required: true, description: '按契约字段填写：' + name };
}

/**
 * 生成一张卷子的规格。task 至少含 examId/moduleId/operatingDate/slot/targetSlug。
 * opts:{contractsPath, inputSnapshots, materialRefs, promptVersion, schemaVersion}
 */
function buildPaperSpec(task, opts = {}) {
  if (!task || !task.examId) throw Object.assign(new Error('BAD_TASK'), { code: 'BAD_TASK' });
  const contracts = opts.contracts || loadContracts(opts.contractsPath);
  const c = contracts.modules && contracts.modules[task.moduleId];
  if (!c) throw Object.assign(new Error('MODULE_REGISTRY_MISMATCH: ' + task.moduleId), { code: 'MODULE_REGISTRY_MISMATCH', moduleId: task.moduleId });
  const fields = Array.isArray(c.fieldWhitelist) && c.fieldWhitelist.length
    ? c.fieldWhitelist.slice()
    : (c.requiredFields || []).slice();
  if (task.moduleId === 'M036' && opts.inputSnapshots) {
    // 校验 7 字段（C5）；缺字段直接抛错，不静默降级
    const req = ['sourceModuleId', 'sourceExamId', 'sourceAttemptId', 'backfillRef', 'sourceDataDate', 'ttlExpiry', 'contentHash'];
    for (const s of opts.inputSnapshots) {
      if (!s || typeof s !== 'object') throw Object.assign(new Error('INPUT_SNAPSHOT_INVALID'), { code: 'INPUT_SNAPSHOT_INVALID' });
      const miss = req.filter((k) => !(k in s) || s[k] == null || s[k] === '');
      if (miss.length) throw Object.assign(new Error('INPUT_SNAPSHOT_INVALID: missing ' + miss.join(',')), { code: 'INPUT_SNAPSHOT_INVALID', missing: miss });
    }
  }
  const spec = {
    specVersion: 'v17',
    examId: task.examId,
    paperId: 'P-' + task.examId,
    moduleId: task.moduleId,
    title: MODULE_TITLES[task.moduleId] || task.moduleId,
    operatingDate: task.operatingDate || null,
    targetSlug: task.targetSlug || null,
    slot: task.slot || null,
    routeId: task.routeId || null,
    promptId: c.promptId || task.promptId || null,
    promptVersion: opts.promptVersion || 'v1',
    schemaId: c.schemaId || task.schemaId || null,
    schemaVersion: opts.schemaVersion || 'v1',
    answerContractId: c.answerContractId || null,
    answerContractVersion: c.answerContractVersion || 'v1',
    rubricVersion: c.rubricVersion || 'rv-v17-1',
    classification: c.classification || (task.isFeed ? 'feed' : 'full'),
    inputType: c.inputType || (task.isFeed ? 'feed_raw' : 'ai_answer'),
    fields: fields.map(fieldSpec),
    fieldWhitelist: fields.slice(),
    forbiddenFields: Array.isArray(c.forbiddenFields) ? c.forbiddenFields.slice() : [],
    sourcesRequired: fields.includes('sources'),
    partialPolicy: task.moduleId === 'M038' ? 'partial_on_field_failure' : null,
    materialRefs: Array.isArray(opts.materialRefs) ? opts.materialRefs.slice() : [],
    inputSnapshots: Array.isArray(opts.inputSnapshots) ? opts.inputSnapshots.map((s) => Object.assign({}, s)) : [],
    brief: opts.brief || null,
    materials: Array.isArray(opts.materials) ? opts.materials.slice() : [],
    targetLabel: opts.targetLabel || null,
    noModelCall: true,
    boundary: 'db_file_only',
  };
  return spec;
}

module.exports = { MODULE_TITLES, MODULE_MATERIALS, loadContracts, fieldSpec, buildPaperSpec, CONTRACTS_PATH };
