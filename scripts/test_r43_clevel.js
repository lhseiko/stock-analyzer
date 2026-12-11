/**
 * 第 43 条自检：士兰微 C 级数据补全 + 完整度计分（固定 fixture，不联网）
 * 覆盖任务卡 A1-A7。测的是线上真实导出的 cLevelOk 纯函数与模型输出，不复制判据逻辑。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const model = require(path.join(ROOT, 'lib/valuation/silan600460.js'));

let pass = 0, fail = 0;
function t(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

const FIXED_NOW = Date.parse('2026-12-10T00:00:00Z');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/valuation/600460.json'), 'utf8'));
const CL = cfg.inputs.cLevel;
const src = fs.readFileSync(path.join(ROOT, 'lib/valuation/silan600460.js'), 'utf8');

console.log('\n[A1] 配置四项齐全 + asOf 单值');
t('cLevel 四项齐全', !!CL && model.C_KEYS.every(k => CL[k] != null), JSON.stringify(Object.keys(CL || {})));
t('rdProgress.asOf 单值 2026-09-30', CL.rdProgress.asOf === '2026-09-30');
t('四项 asOf 均为 YYYY-MM-DD', model.C_KEYS.every(k => /^\d{4}-\d{2}-\d{2}$/.test(String(CL[k].asOf))));
t('四项均带 source/period/status/value', model.C_KEYS.every(k => CL[k].value != null && CL[k].source && CL[k].period && CL[k].status));

console.log('\n[A2] 未来日期上限（施工必改项）');
t('真实配置 cOk=true', model.cLevelOk(CL, FIXED_NOW) === true);
const bad2099 = JSON.parse(JSON.stringify(CL)); bad2099.customerConcentration.asOf = '2099-12-31';
t('2099-12-31 → cOk=false（80分）', model.cLevelOk(bad2099, FIXED_NOW) === false);
t('源码含 Date.parse(asOf) <= now 校验', /Date\.parse\(it\.asOf\)\s*<=\s*now/.test(src));

console.log('\n[A3] 缺字段与非法日期');
const badNoSrc = JSON.parse(JSON.stringify(CL)); delete badNoSrc.rampProgress.source;
t('任一项缺 source → cOk=false', model.cLevelOk(badNoSrc, FIXED_NOW) === false);
const badEmpty = JSON.parse(JSON.stringify(CL)); badEmpty.capacityUtilization.asOf = '';
t('asOf 空串 → cOk=false', model.cLevelOk(badEmpty, FIXED_NOW) === false);
const badFormat = JSON.parse(JSON.stringify(CL)); badFormat.rdProgress.asOf = '2026年9月';
t('asOf 格式非法 → cOk=false', model.cLevelOk(badFormat, FIXED_NOW) === false);

console.log('\n[A4-A6] 模型输出：台账/矩阵/自检/文案');
(async () => {
  const r = await model.run('600460', { price: 24.18 });
  t('模型非终止态', r.ok === true && !r.terminated, r.decisionNote);
  t('完整度=100/100', r.completeness === 100, '实际=' + r.completeness);
  const cLedger = (r.dataLedgerRows || []).filter(x => x.label.includes('[C级]'));
  t('台账拆成 4 条 C 级行', cLedger.length === 4, '实际=' + cLedger.length);
  const mc = (r.levelMatrixRows || []).find(x => x.level === 'C');
  t('矩阵 C 行 period=2026-09-30', mc && mc.period === '2026-09-30', JSON.stringify(mc));
  t('矩阵 C 行 synced=true + note 含逐项见台账', mc && mc.synced === true && mc.note.includes('逐项见台账'));
  const cc = (r.checklistRows || []).find(x => x.name === 'C级补充');
  t('自检项名为 C级补充 且 pass', cc && cc.pass === true, JSON.stringify(cc));
  t('cLevelNote 含 2025 年报披露且声明不进公式', /客户集中度为 2025 年报值/.test(r.cLevelNote || '') && /不进入 PE\/PB\/PS\/DCF 公式/.test(r.cLevelNote || ''));
  t('全文件无「搜索受限」「沿用最近年报」', !/搜索受限|沿用最近年报/.test(src));

  console.log('\n[A7] 公式权重与三情景未变');
  t('权重 PE40/DCF30/PB20/PS10', cfg.inputs.weights.pe === 0.4 && cfg.inputs.weights.dcf === 0.3 && cfg.inputs.weights.pb === 0.2 && cfg.inputs.weights.ps === 0.1);
  t('三情景 pe=70/55/40', cfg.inputs.scenarios.optimistic.pe === 70 && cfg.inputs.scenarios.base.pe === 55 && cfg.inputs.scenarios.pessimistic.pe === 40);
  t('景气度五项齐全', model.C_KEYS.length === 4 && ['leadTime','priceTrend','inventory','capacity','demand'].every(k => cfg.inputs.cycScore[k] && cfg.inputs.cycScore[k].score != null));

  console.log('\n=== 结果 ' + pass + '/' + (pass + fail) + ' ===');
  if (fail > 0) process.exitCode = 1;
})();
