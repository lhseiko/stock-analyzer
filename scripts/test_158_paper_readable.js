'use strict';
// @test-scope: local
/** 第 158 条：试卷可读化离线夹具。0 联网 / 0 模型 / 0 计费，只读本地 DB 与文件。 */
const T = require('./test_157_helpers');
const path = require('path');
const ROOT = T.ROOT;
const Brief = require(path.join(ROOT, 'lib', 'examPaperBriefV17.js'));
const Mat = require(path.join(ROOT, 'lib', 'examMaterialV17.js'));
const Spec = require(path.join(ROOT, 'lib', 'examPaperSpecV17.js'));
const Render = require(path.join(ROOT, 'lib', 'examPaperRenderV17.js'));
const Bridge = require(path.join(ROOT, 'lib', 'examV17IngestBridge.js'));
const Scheduler = require(path.join(ROOT, 'lib', 'examRunnerScheduler.js'));

const INTERNAL = ['moduleId', 'examId', 'operatingDate', 'targetSlug', 'answerContractId', 'rubricVersion',
  'classification', 'inputType', 'allowedDomains', 'windowKind', 'dataKey', 'AC-M', 'rubric', 'schemaId', 'answerContract'];

function leakTerms(markdown) { return INTERNAL.filter((t) => markdown.includes(t)); }

const NOW = Date.parse('2026-12-31T10:00:00+08:00');
function ass(mid, sym, scope, types, extra) {
  return Mat.assembleMaterials(Object.assign({ moduleId: mid, symbol: sym, scope, materialTypes: types, now: NOW }, extra || {}));
}

T.test('brief_valid_M010', () => {
  const r = Brief.loadBrief('M010');
  T.ok(r.ok, 'M010 brief 校验通过: ' + JSON.stringify(r.errors));
  T.eq(r.whitelist, ['marketRead', 'fundFlow', 'sentiment', 'sources', 'asOf']);
});

T.test('brief_invalid_rejects_whitelist_and_leak', () => {
  const contracts = Brief.loadContracts();
  const contract = contracts.modules.M010;
  const bad = {
    moduleId: 'M010', title: 't', task: '任务里写了 examId 泄漏',
    questions: [{ key: 'nopeField', prompt: 'x' }],
    answerTemplate: { marketRead: 'x' },
    forbiddenFields: ['indexQuote'],
  };
  const v = Brief.validateBrief(bad, contract);
  T.ok(!v.ok, '非法 brief 应被拒');
  T.ok(v.errors.some((e) => e.includes('QUESTION_KEY_NOT_IN_WHITELIST')), '越界字段报错: ' + JSON.stringify(v.errors));
  T.ok(v.errors.some((e) => e.includes('TEMPLATE_MISSING_FIELD')), '模板缺字段报错: ' + JSON.stringify(v.errors));
  T.ok(v.errors.some((e) => e.includes('INTERNAL_TERM_LEAK')), '内部词泄漏报错: ' + JSON.stringify(v.errors));
});

T.test('material_url_templates_and_whitelist', () => {
  T.eq(Mat.quoteUrl('600909'), 'https://quote.eastmoney.com/sh600909.html');
  T.eq(Mat.zjlxUrl('600909'), 'https://data.eastmoney.com/zjlx/600909.html');
  T.eq(Mat.quoteUrl('000783'), 'https://quote.eastmoney.com/sz000783.html');
  T.eq(Mat.zjlxUrl('000783'), 'https://data.eastmoney.com/zjlx/000783.html');
  T.ok(Mat.isAllowedUrl(Mat.zjlxUrl('600909')), '东财资金流页在白名单');
  T.ok(!Mat.isAllowedUrl('https://legulegu.com/stockdata/600909'), 'legulegu 不在白名单');
});

T.test('material_can_send_matrix', () => {
  T.eq(Mat.resolveCanSend([]), '是');
  T.eq(Mat.resolveCanSend([{ code: Mat.BLOCKER.SOURCE_URL_MISSING, reason: 'x' }]), '条件性');
  T.eq(Mat.resolveCanSend([{ code: Mat.BLOCKER.MATERIAL_MISSING, reason: 'x' }]), '否');
  T.eq(Mat.resolveCanSend([
    { code: Mat.BLOCKER.SOURCE_URL_MISSING, reason: 'x' },
    { code: Mat.BLOCKER.MATERIAL_MISSING, reason: 'x' },
  ]), '否');
});

T.test('material_assemble_market_blocked', () => {
  const bundle = Mat.assembleMaterials({ moduleId: 'M010', scope: 'all_market', materialTypes: ['market_snapshot', 'fund_flow_snapshot'], now: NOW });
  T.eq(Mat.resolveCanSend(bundle.blockers), '否');
  T.ok(bundle.blockers.some((b) => b.code === Mat.BLOCKER.MATERIAL_MISSING), '大盘资金聚合行缺失阻断');
});

T.test('render_clean_paper_no_internal_leak', () => {
  const brief = Brief.loadBrief('M010').brief;
  const bundle = Mat.assembleMaterials({ moduleId: 'M010', scope: 'all_market', materialTypes: ['market_snapshot'], now: NOW });
  const task = { examId: 'M010-ALL-20261231-0900', moduleId: 'M010', operatingDate: '2026-12-31', targetSlug: 'ALL' };
  const spec = Spec.buildPaperSpec(task, { brief, materials: bundle.materials, targetLabel: '全市场（大盘）' });
  const out = Render.renderPaper(spec);
  T.eq(leakTerms(out.markdown), [], '卷面无内部词泄漏');
  ['marketRead', 'fundFlow', 'sentiment', 'sources', 'asOf'].forEach((k) => {
    T.ok(out.markdown.includes('"' + k + '"'), '模板含字段 ' + k);
  });
  T.ok(!/examId|platform/.test(out.markdown), '不含旧信封 examId/platform 要求句');
});

T.test('render_internal_guard_throws', () => {
  const badBrief = { title: 't', task: '任务含 examId', questions: [{ key: 'marketRead', prompt: 'p' }], answerTemplate: { marketRead: 'x' } };
  const task = { examId: 'M010-ALL-20261231-0900', moduleId: 'M010', operatingDate: '2026-12-31' };
  const spec = Spec.buildPaperSpec(task, { brief: badBrief, materials: [] });
  let thrown = null;
  try { Render.renderPaper(spec); } catch (e) { thrown = e; }
  T.ok(thrown && thrown.code === 'INTERNAL_TERM_LEAK', '内部词守卫抛 INTERNAL_TERM_LEAK: ' + (thrown && thrown.message));
});

T.test('brief_all_21_pass', () => {
  const all = Brief.loadAllBriefs();
  T.ok(all.ok, '全部 brief 校验通过: ' + JSON.stringify(all.errors));
  T.eq(Object.keys(all.briefs).length, 21, '21 个答题模块均有 brief');
});

T.test('render_fallback_without_brief', () => {
  const task = { examId: 'M004-601318-20261231-1530', moduleId: 'M004', operatingDate: '2026-12-31', targetSlug: '601318' };
  const spec = Spec.buildPaperSpec(task);
  const out = Render.renderPaper(spec);
  T.eq(leakTerms(out.markdown), [], '回退卷面也无内部词泄漏');
});

// ---------- B-1：21 份卷面均含合格标准段 ----------

T.test('render_all_21_have_acceptance', () => {
  const all = Brief.loadAllBriefs();
  T.ok(all.ok, 'brief 全绿: ' + JSON.stringify(all.errors));
  const ids = Object.keys(all.briefs);
  T.eq(ids.length, 21, '21 份 brief');
  ids.forEach((mid) => {
    const brief = all.briefs[mid].brief;
    const task = { examId: mid + '-T-20261231', moduleId: mid, operatingDate: '2026-12-31', targetSlug: '600909' };
    const spec = Spec.buildPaperSpec(task, { brief, materials: [], targetLabel: '夹具标的' });
    const out = Render.renderPaper(spec);
    T.ok(out.markdown.includes('## 合格标准'), mid + ' 含「合格标准」段');
    (brief.acceptance || []).forEach((a) => T.ok(out.markdown.includes(String(a)), mid + ' 合格标准条目出现: ' + String(a).slice(0, 20)));
    T.eq(leakTerms(out.markdown), [], mid + ' 无内部词泄漏');
  });
});

// ---------- B-3：模块材料映射与 14 类装配阻断码 ----------

T.test('spec_module_materials_alignment', () => {
  const m = Spec.MODULE_MATERIALS;
  const answer = ['M004', 'M006', 'M008', 'M010', 'M015', 'M023', 'M036', 'M037', 'M038', 'M039',
    'M046', 'M052', 'M064', 'M065', 'M079', 'M080', 'M083', 'M099', 'M104', 'M112', 'M124'];
  answer.forEach((id) => T.ok(Array.isArray(m[id]) && m[id].length, id + ' 映射存在'));
  T.eq(m.M010, ['fund_flow_snapshot', 'market_snapshot']);
  T.eq(m.M099, ['fund_flow_snapshot', 'market_snapshot']);
  ['M014', 'M016', 'M097'].forEach((id) => T.ok(Mat.FEED_MATERIAL_TYPES.has(m[id][0]), id + ' 供料材料类型'));
});

T.test('assemble_blocker_codes_and_states', () => {
  // M083 趋势：无落盘，双阻断码并存
  const m083 = ass('M083', '600909', 'watchlist', ['trend_snapshot']);
  T.eq(Mat.resolveCanSend(m083.blockers), '否');
  T.ok(m083.blockers.some((b) => b.code === Mat.BLOCKER.MATERIAL_MISSING), 'M083 缺件阻断');
  T.ok(m083.blockers.some((b) => b.code === Mat.BLOCKER.SOURCE_URL_MISSING), 'M083 无合规 URL 阻断');
  T.ok(m083.blockers.length >= 2, '多阻断码并存: ' + m083.blockers.map((b) => b.code).join(','));

  // M036 上游快照缺件
  const m036 = ass('M036', '600909', 'watchlist', ['input_snapshots']);
  T.eq(Mat.resolveCanSend(m036.blockers), '否');
  T.ok(m036.blockers.some((b) => b.code === Mat.BLOCKER.DEPENDENCY_MISSING), 'M036 依赖缺件阻断');

  // M037 估值偏旧
  const m037 = ass('M037', '600909', 'watchlist', ['valuation_snapshot']);
  T.eq(Mat.resolveCanSend(m037.blockers), '否');
  T.ok(m037.blockers.some((b) => b.code === Mat.BLOCKER.MATERIAL_STALE), 'M037 过期阻断');

  // M065 模块级阻断：事件点评只走阻断分支
  const m065 = ass('M065', '600909', 'watchlist', ['event_snapshot']);
  T.eq(Mat.resolveCanSend(m065.blockers), '否');
  T.ok(m065.blockers.some((b) => b.code === Mat.BLOCKER.MATERIAL_MISSING), 'M065 模块级阻断');

  // M064/M124 研报无 URL；M015 周报无 URL
  ['M064', 'M124'].forEach((mid) => {
    const b = ass(mid, '600909', 'watchlist', ['weekly_snapshot']);
    T.ok(b.blockers.some((x) => x.code === Mat.BLOCKER.SOURCE_URL_MISSING), mid + ' 研报无合规 URL');
  });
  const m015 = ass('M015', '600909', 'industry', ['industry_weekly']);
  T.ok(m015.blockers.some((x) => x.code === Mat.BLOCKER.SOURCE_URL_MISSING), 'M015 周报无合规 URL');

  // 条件性 / 否 都不等于可发
  T.ok(Mat.resolveCanSend([{ code: Mat.BLOCKER.SOURCE_URL_MISSING, reason: 'x' }]) !== '是', '仅 URL 缺件不可发');
  T.ok(Mat.resolveCanSend([{ code: Mat.BLOCKER.MATERIAL_STALE, reason: 'x' }]) !== '是', '过期不可发');
});

T.test('assemble_input_snapshot_expired_and_dependency', () => {
  const expired = ass('M036', '600909', 'watchlist', ['input_snapshots'], {
    inputSnapshots: [{
      sourceModuleId: 'M037', sourceExamId: 'E1', sourceAttemptId: 'A1', backfillRef: 'R1',
      sourceDataDate: '2026-12-30', ttlExpiry: '2026-12-30T00:00:00+08:00', contentHash: 'h',
    }],
  });
  T.ok(expired.blockers.some((b) => b.code === Mat.BLOCKER.INPUT_SNAPSHOT_EXPIRED), '上游快照过期阻断');
  const noRef = ass('M036', '600909', 'watchlist', ['input_snapshots'], {
    inputSnapshots: [{
      sourceModuleId: 'M037', sourceExamId: 'E2', sourceAttemptId: 'A2', backfillRef: 'R2',
      sourceDataDate: '2026-12-31', ttlExpiry: '2027-01-30T00:00:00+08:00', contentHash: 'h',
    }],
  });
  T.ok(noRef.blockers.some((b) => b.code === Mat.BLOCKER.SOURCE_URL_MISSING), '上游无合规来源阻断');
});

T.test('url_date_positive_negative', () => {
  T.ok(Mat.isAllowedUrl(Mat.quoteUrl('600909')), '行情模板合规');
  T.ok(Mat.isAllowedUrl(Mat.zjlxUrl('600909')), '资金流模板合规');
  T.ok(!Mat.isAllowedUrl('https://legulegu.com/stockdata/600909'), 'legulegu 不合规');
  T.ok(!Mat.isAllowedUrl('http://127.0.0.1/x'), '私网 IP 不合规');
  T.ok(!Mat.isAllowedUrl('http://localhost/x'), '本机不合规');
  T.ok(!Mat.isAllowedUrl('https://evil.com/x'), '非白名单域不合规');
  T.ok(!Mat.isAllowedUrl(''), '空 URL 不合规');
  T.eq(Mat.hostOf('https://data.eastmoney.com/zjlx/1.html'), 'data.eastmoney.com');
  T.eq(Mat.hostOf('https://quote.eastmoney.com/sh600909.html'), 'quote.eastmoney.com');
});

// ---------- B-2：生产闸门阻断时不写出占位卷 ----------

T.test('production_gate_blocks_without_paper', () => {
  // 复刻 runner 建卷前闸门：装配 → 阻断码判定；阻断则不进入 buildPaperSpec/writeRenderedPaper。
  const bundle = ass('M064', '600909', 'watchlist', ['weekly_snapshot']);
  const canSend = Mat.resolveCanSend(bundle.blockers);
  let paperWritten = false;
  if (canSend === '是' && bundle.blockers.length === 0) {
    // 仅非阻断分支才允许建卷/渲染卷面（夹具占位，离线不写真实 papers 目录）
    paperWritten = true;
  }
  T.ok(!paperWritten, '阻断模块不写出占位卷面');
  T.ok(bundle.blockers.length > 0, '阻断码留痕: ' + bundle.blockers.map((b) => b.code).join(','));
});

// ---------- B-4：契约正负例（Bridge 校验） ----------

const CONTRACTS = Spec.loadContracts().modules;
const BRIDGE_PAPER = {
  examId: 'M010-ALL-20261231-0900', module: 'M010', paperSha256: 'a'.repeat(64),
  takerPlatform: 'glm', allowedDomains: ['example.com'], windowKind: 'market', ttlKind: 'market', collectDate: '2026-12-31',
};
const BRIDGE_TM = { attestedPlatform: 'glm', attestation: 'fake_fixture', dispatchId: 'gd_1', sessionId: 's1' };
const BRIDGE_NOW = '2026-12-31T10:00:00+08:00';

T.test('contract_flat_answer_pass', () => {
  const good = {
    marketRead: '结构偏强', fundFlow: '资金偏券商方向', sentiment: '情绪偏暖',
    sources: [{ url: 'https://example.com/a', date: '2026-12-31' }], asOf: '2026-12-31',
  };
  const r = Bridge.validateV17Answer({ contract: CONTRACTS.M010, paper: BRIDGE_PAPER, answer: good, transportMeta: BRIDGE_TM, now: BRIDGE_NOW, collectDate: '2026-12-31' });
  T.ok(r.ok === true, '合法 M010 扁平答案通过: ' + JSON.stringify(r).slice(0, 160));
});

T.test('contract_envelope_fields_rejected', () => {
  const good = {
    marketRead: '结构偏强', fundFlow: '资金偏券商', sentiment: '情绪偏暖',
    sources: [{ url: 'https://example.com/a', date: '2026-12-31' }], asOf: '2026-12-31',
  };
  const rExamId = Bridge.validateV17Answer({ contract: CONTRACTS.M010, paper: BRIDGE_PAPER, answer: Object.assign({ examId: 'M010-X' }, good), transportMeta: BRIDGE_TM, now: BRIDGE_NOW, collectDate: '2026-12-31' });
  T.ok(['EXAM_ID_MISMATCH', 'FIELD_NOT_ALLOWED'].includes(rExamId.code), '顶层 examId 信封字段拒收: ' + JSON.stringify(rExamId));
  const rFields = Bridge.validateV17Answer({ contract: CONTRACTS.M010, paper: BRIDGE_PAPER, answer: Object.assign({ fields: [] }, good), transportMeta: BRIDGE_TM, now: BRIDGE_NOW, collectDate: '2026-12-31' });
  T.eq(rFields.code, 'FIELD_NOT_ALLOWED', '顶层 fields 拒收: ' + JSON.stringify(rFields));
});

T.test('contract_sources_string_rejected', () => {
  const bad = {
    marketRead: '结构偏强', fundFlow: '资金偏券商', sentiment: '情绪偏暖',
    sources: 'https://example.com/a', asOf: '2026-12-31',
  };
  const r = Bridge.validateV17Answer({ contract: CONTRACTS.M010, paper: BRIDGE_PAPER, answer: bad, transportMeta: BRIDGE_TM, now: BRIDGE_NOW, collectDate: '2026-12-31' });
  T.ok(r.ok === false, 'sources 字符串拒收: ' + JSON.stringify(r));
  T.ok(['CONTENT_MISSING', 'SOURCE_INVALID'].includes(r.code), '拒收码: ' + r.code);
});

T.test('contract_m038_keymetrics_positive_negative', () => {
  const good = {
    earningsSummary: '摘要', keyMetrics: [{ metricRef: 'revenue', interpretation: '同比增长' }],
    period: '2026Q3', sources: [{ url: 'https://example.com/r', date: '2026-12-31' }],
  };
  const paper38 = Object.assign({}, BRIDGE_PAPER, { module: 'M038', examId: 'M038-600909-2026Q3', takerPlatform: 'chatgpt' });
  const tm38 = Object.assign({}, BRIDGE_TM, { attestedPlatform: 'chatgpt' });
  const pass38 = Bridge.validateV17Answer({ contract: CONTRACTS.M038, paper: paper38, answer: good, transportMeta: tm38, now: BRIDGE_NOW, collectDate: '2026-12-31' });
  T.ok(pass38.ok === true, 'M038 合法 keyMetrics 数组通过: ' + JSON.stringify(pass38).slice(0, 160));

  const badNum = {
    earningsSummary: 'x', keyMetrics: [{ metricRef: 'm', interpretation: 'y', value: 123 }],
    period: '2026Q3', sources: [{ url: 'https://example.com/r', date: '2026-12-31' }],
  };
  const g8 = Bridge.validateV17Answer({ contract: CONTRACTS.M038, paper: paper38, answer: badNum, transportMeta: tm38, now: BRIDGE_NOW, collectDate: '2026-12-31' });
  T.eq(g8.code, 'G8_VIOLATION', 'keyMetrics 数值/多余键拒收: ' + JSON.stringify(g8));
});

T.test('assembly_source_not_history_or_cache', () => {
  // 装配材料不得引用历史回填件（data/feed/exam）或模型产出缓存（ai_cache）。
  const bundle = ass('M038', '600909', 'watchlist', ['financial_report']);
  const dump = JSON.stringify(bundle.materials) + JSON.stringify(bundle.refs);
  T.ok(!/data\/feed\/exam/.test(dump), '材料不含历史回填件路径');
  T.ok(!/ai_cache/.test(dump), '材料不含模型缓存路径');
  const src = require('fs').readFileSync(path.join(ROOT, 'lib', 'examMaterialV17.js'), 'utf8');
  T.ok(!/require\(['"].*feed\/exam/.test(src), '装配库不 require 历史回填模块');
});

T.test('retired_exam_id_marker', () => {
  const dir = T.tmp('retired158');
  try {
    T.ok(Scheduler.isRetired(dir, 'RET-1') === false, '未退役');
    Scheduler.retireExam(dir, 'RET-1', { reason: 'fixture' });
    T.ok(Scheduler.isRetired(dir, 'RET-1') === true, '退役标记命中');
    T.ok(Scheduler.isRetired(dir, 'RET-2') === false, '其他卷未退役');
  } finally { T.rm(dir); }
});
