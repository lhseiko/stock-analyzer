// scripts/test_r53_score_mapping.js — 第 53 条 S4 守卫：五标准计分制（零网络、零副作用、零 AI）
// 覆盖：三档边界逐点（-5/-1/0/2/3/5）/ 四类中性项记 0 且渲染不打叉 / 不可判不进总分 /
//   高估不再前置否决（只记 -1）/ ④ 只看技术面长期（当日方向不进判定·note·source）/
//   页面口径长行与 G2 版本锚点 / 旧六档与 gate 字段彻底消失
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const G2 = require(path.join(ROOT, 'public/js/stockDecisionG2.js'));
const NSD = fs.readFileSync(path.join(ROOT, 'public/js/newStockDecision.js'), 'utf8');
// 只对代码行做口径/负断言；注释里的考古说明（「第51条曾用前置否决」）不算实现面
const NSD_CODE = NSD.split('\n').filter(l => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n');

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }

// 构造一条入参：s 为五标准目标分值（null=不可判），按各档代表值反推
function inputOf(s1, s2, s3, s4, s5) {
  const RAT = { 1: '低估', 0: '合理', '-1': '高估' };
  const TONE = { 1: 'bull', 0: 'neutral', '-1': 'bear' };
  const TECH = { 1: '上行', 0: '震荡', '-1': '下行' };
  const LT = { 1: '看多', 0: '中性', '-1': '看空' };
  return {
    rating: s1 === null ? null : RAT[s1],
    prosperityTone: s2 === null ? null : TONE[s2],
    fundamentalScore: s3 === null ? null : (s3 > 0 ? 70 : 55),
    techVerdict: s4 === null ? null : TECH[s4],
    longTermVerdict: s5 === null ? null : LT[s5]
  };
}

console.log('\n[用例1 三档边界逐点：+5 / +3 / +2 / 0 / -1 / -5]');
{
  const cases = [
    [[1, 1, 1, 1, 1], 5, '建议买入', 'yes'],
    [[1, 1, 1, 0, 0], 3, '建议买入', 'yes'],
    [[0, 0, 1, 0, 1], 2, '审慎买入', 'watch'],
    [[0, 0, -1, 0, 1], 0, '审慎买入', 'watch'],
    [[0, 0, -1, 0, 0], -1, '不建议买入', 'no'],
    [[-1, -1, -1, -1, -1], -5, '不建议买入', 'no']
  ];
  for (const c of cases) {
    const g = G2.judge(inputOf.apply(null, c[0]));
    ok(g.score === c[1], '五标准 ' + c[0].join('/') + ' → 总分 ' + c[1] + '（实测 ' + g.score + '）');
    ok(g.verdictText === c[2] && g.tone === c[3], '总分 ' + c[1] + ' → ' + c[2] + '（tone=' + c[3] + '）');
  }
}

console.log('\n[用例2 四类中性项一律 0 分，且不打叉（用户核心诉求）]');
{
  const g = G2.judge({ rating: '合理', prosperityTone: 'neutral', fundamentalScore: 70, techVerdict: '震荡', longTermVerdict: '中性' });
  const by = {};
  g.items.forEach(x => { by[x.no] = x; });
  ok(by['①'].score === 0, '① 估值「合理」→ 0 分（不是 -1）');
  ok(by['②'].score === 0, '② 行业景气「neutral」→ 0 分');
  ok(by['④'].score === 0, '④ 技术面长期「震荡」→ 0 分');
  ok(by['⑤'].score === 0, '⑤ 长期走势「中性」→ 0 分');
  ok(g.neutral === 4, '中性项计数 = 4（实测 ' + g.neutral + '）');
  ok(g.score === 1 && g.verdictText === '审慎买入', '唯一正面项 ③ → 总分 +1 → 审慎买入');
  const html = G2.buildChecklistHtml(g);
  ok(/sd-g2-mid/.test(html), '中性行用 sd-g2-mid 样式（黄点）');
  const rows = html.split('<div class="sd-g2-row">');
  ok(!/✗/.test(rows[1] || '') && !/✗/.test(rows[2] || '') && !/✗/.test(rows[4] || '') && !/✗/.test(rows[5] || ''),
    '①②④⑤ 四个中性行内均无 ✗（逐行切片核）');
  ok(/中性 4 项/.test(html), '脚注明文写「中性 4 项」');
}

console.log('\n[用例3 不可判：不进总分也不进分母，全不可判 → 观察]');
{
  const g = G2.judge({});
  ok(g.judged === 0 && g.score === 0, '五项全不可判 → 可判 0、总分 0');
  ok(g.verdictText === '观察' && g.tone === 'watch', '全不可判 → 「观察」（不硬给档位，第51条 ③A 保留）');
  ok(g.skipped === 5, 'skipped=5 如实计入');
  const g2 = G2.judge({ rating: '低估', prosperityTone: null, fundamentalScore: 70, techVerdict: '上行', longTermVerdict: '看多' });
  ok(g2.score === 4 && g2.judged === 4, '单项不可判 → 总分只算其余四项（4/4）');
  ok(/可判 4\/共 5/.test(G2.buildChecklistHtml(g2)), '脚注只写 4/共 5，不把不可判当 0 分混入');
  ok(/1 项不可判/.test(G2.buildChecklistHtml(g2)), '脚注明文写「1 项不可判」');
}

console.log('\n[用例4 高估不再前置否决（只记 -1，可被正面项拉回）]');
{
  const g1 = G2.judge(inputOf(-1, 1, 1, 1, 1));
  ok(g1.score === 3 && g1.verdictText === '建议买入', '高估 + 四项正面 → +3 → 建议买入（用户明确允许）');
  const g2 = G2.judge(inputOf(-1, 0, 1, 1, 1));
  ok(g2.score === 2 && g2.verdictText === '审慎买入', '高估 + 三项正面 → +2 → 审慎买入');
  ok(typeof g1.gate === 'undefined', '返回对象无 gate 字段（前置闸分支已删）');
  ok(!/前置否决/.test(G2.summaryText(g1)) && !/前置否决/.test(G2.buildChecklistHtml(g1)), '文案与表内均不再出现「前置否决」');
  ok(/✗/.test(G2.buildChecklistHtml(g1)), '高估行仍按 -1 打叉（负面才打叉）');
}

console.log('\n[用例5 ④ 只看技术面长期：当日方向彻底退出]');
{
  const base = inputOf(0, 0, 1, 1, 0);
  const a = G2.judge(Object.assign({}, base, { samedayVerdict: '看跌' }));
  const b = G2.judge(Object.assign({}, base, { samedayVerdict: '看涨' }));
  ok(a.score === b.score && a.score === 2, '当日看跌 / 看涨对总分零影响（均 +2）');
  const i4 = a.items.find(x => x.no === '④');
  ok(i4.note === '长期上行', '④ note 只写「长期上行」');
  ok(!/当日|看涨|看跌/.test(i4.note), '④ note 不含当日方向字样');
  ok(i4.source === 'price-action · data.longTerm.verdict', '④ source 只有 price-action');
  const down = G2.judge(Object.assign({}, base, { techVerdict: '下行', samedayVerdict: '看涨' }));
  ok(down.items.find(x => x.no === '④').score === -1, '长期下行 → -1（当日看涨不能抵消）');
  ok(G2.ENUMS.sameday.length === 3 && G2.ENUMS.sameday.join(',') === '看涨,看跌,震荡', 'ENUMS.sameday 常量保留（导出面兼容）');
}

console.log('\n[用例6 ③ 基本面 60 分界（<60 记 -1）]');
{
  ok(G2.judge({ fundamentalScore: 60 }).items.find(x => x.no === '③').score === 1, '60 分 → +1（含等号）');
  ok(G2.judge({ fundamentalScore: 59 }).items.find(x => x.no === '③').score === -1, '59 分 → -1');
  ok(G2.judge({ fundamentalScore: 0 }).items.find(x => x.no === '③').score === -1, '0 分 → -1（不因假值当缺失）');
  ok(G2.judge({ fundamentalScore: null }).items.find(x => x.no === '③').score === null, 'null → 不可判（不记 0）');
}

console.log('\n[用例7 页面口径长行与版本锚点]');
{
  ok(/正面 \+1 分、中性 0 分、负面 -1 分/.test(NSD_CODE), '口径长行 = 正面 +1 / 中性 0 / 负面 -1');
  ok(/总分 3~5→建议买入/.test(NSD_CODE) && /0~2→审慎买入/.test(NSD_CODE) && /-5~-1→不建议买入/.test(NSD_CODE), '口径长行三档区间逐档');
  ok(/高估<\/b>只记 -1 分（不再一票否决）/.test(NSD_CODE), '口径长行写明高估只记 -1（前置否决表述已清）');
  ok(!/前置否决/.test(NSD_CODE), 'newStockDecision.js 代码行不再出现「前置否决」');
  ok(!/优质股建议买入|远离地雷/.test(NSD_CODE), '旧六档文案已清（不留双口径）');
  ok(G2.VERSION === 'r55-v1', 'G2 VERSION = r55-v1（第55条自本条起接续版本号）');
  ok(G2.SCORE_TABLE.length === 3 && typeof G2.VERDICT_TABLE === 'undefined', 'SCORE_TABLE 三档、VERDICT_TABLE 已删');
  ok(/score/.test(G2.buildChecklistHtml(G2.judge({}))) || /得分/.test(G2.buildChecklistHtml(G2.judge({}))), '表脚注按得分口径渲染');
}

const bad = results.filter(r => !r.pass);
console.log('\n结果：' + (results.length - bad.length) + '/' + results.length + ' 通过');
process.exit(bad.length ? 1 : 0);
