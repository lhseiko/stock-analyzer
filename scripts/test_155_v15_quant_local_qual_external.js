#!/usr/bin/env node
// @test-scope: local
'use strict';
/** 第155条 v17 R1 行为测试：定量本地 / 定性外部 / G8 红线 / 24 schema 合同对齐（零模型） */
const H = require('./helpers/test155_v17');
const V = require('../lib/examV17');
const G = require('../lib/examGate');
const S = H.makeSuite('test_155_v15_quant_local_qual_external');

const contracts = V.loadAnswerContracts();
const keysContracts = Object.keys(contracts.modules || {});
S.ok(keysContracts.length === 24, '答卷合同覆盖 24 模块');
for (const mid of V.MODULE_IDS_24) {
  const c = contracts.modules[mid];
  const schemaRes = H.readJSON('exam/schemas/S-' + mid + '-v1.v1.json');
  const prompt = H.read('exam/prompts/' + c.promptId + '.v1.md');
  const ok = !!c && schemaRes.ok && typeof prompt === 'string' && prompt.length > 20;
  if (!ok) S.fail(mid + ' prompt/schema/合同缺件');
  else {
    const schema = schemaRes.value;
    const req = V.schemaFieldNames(schema).sort();
    const wl = (c.requiredFields || []).slice().sort();
    const local = new Set(c.localDeterministicFields || []);
    const noLocal = req.every((f) => !local.has(f));
    const aligned = JSON.stringify(req) === JSON.stringify(wl) && JSON.stringify(req) === JSON.stringify((c.fieldWhitelist || []).slice().sort());
    if (!aligned) S.fail(mid + ' requiredSchema 与合同 requiredFields/fieldWhitelist 不一致');
    if (!noLocal) S.fail(mid + ' requiredSchema 混入本地确定性字段');
    if (aligned && noLocal) S.ok(true, mid + ' 合同/schema/prompt 齐备且外部字段不混本地字段');
  }
}

const m038 = H.readJSON('exam/schemas/S-M038-v1.v1.json').value;
const m023 = H.readJSON('exam/schemas/S-M023-v1.v1.json').value;
const m010 = H.readJSON('exam/schemas/S-M010-v1.v1.json').value;
const good038 = { earningsSummary: '营收同比增长', keyMetrics: [{ metricRef: 'revenue', interpretation: '增速回升' }], period: '2026Q3', sources: ['公司公告'] };
let r = V.validateAnswer(m038, good038);
S.ok(r.ok === true, 'M038 合法外部解读字段校验通过');
const badNumMetric = JSON.parse(JSON.stringify(good038)); badNumMetric.keyMetrics[0].value = 12.5;
r = V.validateAnswer(m038, badNumMetric);
S.ok(!r.ok && r.errors.some((e) => e.code === 'G8_VIOLATION'), '负向：M038 keyMetrics 填数值被 G8_VIOLATION 拒收');
const badNumInText = JSON.parse(JSON.stringify(good038)); badNumInText.keyMetrics[0].interpretation = 123;
r = V.validateAnswer(m038, badNumInText);
S.ok(!r.ok && r.errors.some((e) => e.code === 'G8_VIOLATION'), '负向：M038 keyMetrics interpretation 非字符串/数值被 G8_VIOLATION 拒收');
const badLocal = Object.assign({}, good038, { revenue: 123456 });
r = V.validateAnswer(m038, badLocal);
S.ok(!r.ok && r.errors.some((e) => e.code === 'FIELD_NOT_ALLOWED'), '负向：M038 填本地财报数值 revenue 被 FIELD_NOT_ALLOWED 拒收');
const missing = Object.assign({}, good038); delete missing.earningsSummary;
r = V.validateAnswer(m038, missing);
S.ok(!r.ok && r.errors.some((e) => e.code === 'CONTENT_MISSING'), '负向：M038 缺必填 earningsSummary 被 CONTENT_MISSING 拒收');

r = V.validateAnswer(m023, { technicalSummary: '均线多头', levels: { support: 10.5, resistance: 12.3 }, evidence: ['日线'], asOf: '2026-12-30' });
S.ok(r.ok === true, 'M023 levels 允许定性判断数值且校验通过');
const bad023 = { technicalSummary: '均线多头', evidence: ['日线'], asOf: '2026-12-30' };
r = V.validateAnswer(m023, bad023);
S.ok(!r.ok && r.errors.some((e) => e.code === 'CONTENT_MISSING'), '负向：M023 缺 levels 被 CONTENT_MISSING 拒收');
r = V.validateAnswer(m010, { marketRead: '震荡', fundFlow: '主力净流入', sentiment: '平稳', sources: ['东财'], asOf: '2026-12-30' });
S.ok(r.ok === true, 'M010 fundFlow 字符串定性字段校验通过');
r = V.validateAnswer(m010, { marketRead: '震荡', fundFlow: 123456, sentiment: '平稳', sources: ['东财'], asOf: '2026-12-30' });
S.ok(!r.ok && r.errors.some((e) => e.code === 'G8_VIOLATION'), '负向：M010 fundFlow 填数字被 G8_VIOLATION 拒收');

S.ok(G.m099LocalEnabled() === false, 'M099 本地生成链停用（恒定 false）');
S.ok(G.m008LocalCardOn() === false, 'M008 本地卡停用（恒定 false）');
S.ok(G.localAiBlocked('M099') && G.localAiBlocked('M006') && G.localAiBlocked('M015') && G.localAiBlocked('M124') && G.localAiBlocked('M038'), '外部化/混合模块本地生成全部 blocked');
S.ok(G.localAiBlocked('M112') === false, '非外部化模块不误拦');
S.ok(G.outsourceOn({ EXAM_OUTSOURCE: 'on' }) === true && G.outsourceOn({ EXAM_OUTSOURCE: 'off' }) === false, 'EXAM_OUTSOURCE 开关解析 on/off');
S.ok(G.localAiBlockResult('M099').code === 'EXAM_OUTSOURCE_ON' && G.localAiBlockResult('M008').code === 'M008_LOCAL_OFF', '短路返回码 M099/EXAM_OUTSOURCE_ON、M008/M008_LOCAL_OFF');

S.finish();