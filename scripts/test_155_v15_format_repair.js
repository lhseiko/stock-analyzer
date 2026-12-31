#!/usr/bin/env node
// @test-scope: local
'use strict';
/** 第155条 v17 R1 行为测试：仅格式修复不造事实/不补缺失/不改数字结论 + G8 红线（零模型） */
const H = require('./helpers/test155_v17');
const V = require('../lib/examV17');
const S = H.makeSuite('test_155_v15_format_repair');

const m038 = H.readJSON('exam/schemas/S-M038-v1.v1.json').value;
const m023 = H.readJSON('exam/schemas/S-M023-v1.v1.json').value;

const raw038 = '```json\n{"earnings_summary":"营收同比增长","keyMetrics":[{"metricRef":"revenue","interpretation":"增速回升"}],"period":"2026Q3","sources":["公司公告"]}\n```';
let out = V.repairFormat(raw038, m038);
S.ok(out.ok === true && out.formattedAnswer && out.formattedAnswer.earningsSummary === '营收同比增长', '去围栏 + snake_case 键名映射为 earningsSummary');
S.ok(out.repairer && out.repairer.noNewFacts === true && out.repairer.noNewNumbers === true && out.repairer.noConclusionChange === true && out.stillNeedsDeterministicCheck === true && out.stillNeedsGraderReview === true, '修复回执声明不改事实/数字/结论且仍需确定性校验与阅卷');
S.ok(typeof out.diff === 'string' && out.diff.includes('earnings_summary->earningsSummary'), 'diff 展示字段映射');

out = V.repairFormat('前缀说明 {"earningsSummary":"营收同比增长","keyMetrics":[{"metricRef":"revenue","interpretation":"增速回升"}],"period":"2026Q3","sources":["公司公告"]} 后缀', m038);
S.ok(out.ok === true && out.formattedAnswer.earningsSummary === '营收同比增长', '包裹说明文字中抽取 JSON 并修复');

const rawMissing = JSON.stringify({ earningsSummary: '营收同比增长', period: '2026Q3', sources: ['公司公告'] });
out = V.repairFormat(rawMissing, m038);
S.ok(out.ok === false && out.code === 'CONTENT_MISSING', '负向：缺 keyMetrics 被 CONTENT_MISSING 拒收（绝不补写）');

const rawExtra = JSON.stringify({ earningsSummary: '营收同比增长', keyMetrics: [{ metricRef: 'revenue', interpretation: '增速回升' }], period: '2026Q3', sources: ['公司公告'], extraField: 'x' });
out = V.repairFormat(rawExtra, m038);
S.ok(out.ok === false && out.code === 'FIELD_NOT_ALLOWED', '负向：未在 schema 的字段被 FIELD_NOT_ALLOWED 拒收（绝不新增字段）');

const rawEmpty = JSON.stringify({ earningsSummary: '   ', keyMetrics: [{ metricRef: 'revenue', interpretation: '增速回升' }], period: '2026Q3', sources: ['公司公告'] });
out = V.repairFormat(rawEmpty, m038);
S.ok(out.ok === false && out.code === 'CONTENT_MISSING', '负向：空字符串被 CONTENT_MISSING 拒收');

const rawG8 = JSON.stringify({ earningsSummary: '营收同比增长', keyMetrics: [{ metricRef: 'revenue', interpretation: '增速回升', value: 12.5 }], period: '2026Q3', sources: ['公司公告'] });
out = V.repairFormat(rawG8, m038);
S.ok(out.ok === false && (out.code === 'G8_VIOLATION' || (out.errors || []).some((e) => e.code === 'G8_VIOLATION')), '负向：keyMetrics 数字值被 G8 红线拒收');

const raw023 = JSON.stringify({ technical_summary: '均线多头', levels: { support: 10.5, resistance: 12.3 }, evidence: ['日线'], as_of: '2026-12-30' });
out = V.repairFormat(raw023, m023);
S.ok(out.ok === true && out.formattedAnswer.technicalSummary === '均线多头' && out.formattedAnswer.levels.support === 10.5 && out.formattedAnswer.levels.resistance === 12.3, 'M023 格式修复保留数值 levels 原值');
const changedNumber = JSON.stringify({ technicalSummary: '均线多头', levels: { support: 10.6, resistance: 12.3 }, evidence: ['日线'], asOf: '2026-12-30' });
out = V.repairFormat(raw023, m023, { repairerOutput: changedNumber });
S.ok(out.ok === false && out.code === 'FORMAT_REPAIR_CONTENT_VIOLATION', '负向：修复器改数字 10.5→10.6 被 FORMAT_REPAIR_CONTENT_VIOLATION 拒收');
const same023 = JSON.stringify({ technicalSummary: '均线多头', levels: { support: 10.5, resistance: 12.3 }, evidence: ['日线'], asOf: '2026-12-30' });
out = V.repairFormat(raw023, m023, { repairerOutput: same023 });
S.ok(out.ok === true, '修复器输出等价规范 JSON 时通过');
const rawUnparsable = '这不是 JSON';
out = V.repairFormat(rawUnparsable, m038);
S.ok(out.ok === false && out.code === 'CONTENT_MISSING', '负向：不可解析文本不造内容，CONTENT_MISSING');

for (const mid of V.MODULE_IDS_24) {
  const schemaRes = H.readJSON('exam/schemas/S-' + mid + '-v1.v1.json');
  const prompt = H.read('exam/prompts/' + (V.loadAnswerContracts().modules[mid] || {}).promptId + '.v1.md');
  if (!schemaRes.ok || !prompt || prompt.length < 20) S.fail(mid + ' 资产缺件');
}
S.ok(H.exists('exam/prompts/P-M038-v1.v1.md') && H.exists('exam/schemas/S-M038-v1.v1.json'), '24 模块 prompt/schema 资产落盘（全部实测存在）');
const m006 = H.readJSON('exam/schemas/S-M006-v1.v1.json').value;
const req006 = V.schemaFieldNames(m006);
S.ok(req006.length === 1 && req006[0] === 'extRead', '混合模块 M006 仅外部字段 extRead，本地同字段不混入 schema');

S.finish();