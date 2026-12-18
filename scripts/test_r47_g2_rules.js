// scripts/test_r47_g2_rules.js — 第 47 条 S3 守卫：G2 可买判定纯函数（零网络、零副作用）
// 覆盖：五标准三值打分 / 总分三档 / 不可判不进总分 / 三套枚举互不串用 / 无数据不给结论 / 渲染三态
// [第51条 S3-1] 曾改为六档直映（命中数 5→0）。
// [第53条 S3-1] 六档直映与「高估前置否决」双双作废：改 ±1/0 计分 + 三档总分查表，
//   本文件按新口径**改写**既有断言（不删断言、不放宽：原断言要么等价替换、要么改为新口径的正反双向断言）。
const path = require('path');
const ROOT = path.join(__dirname, '..');
const G2 = require(path.join(ROOT, 'public/js/stockDecisionG2.js'));

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }

const FULL_HIT = {
  rating: '低估',
  fundamentalScore: 70,
  techVerdict: '上行',
  prosperityTone: 'bull',
  longTermVerdict: '看多'
};

console.log('\n[用例1 高估不再前置否决：只记 -1 分，其余照常打分按总分出档]');
{
  const g = G2.judge({
    rating: '高估', fundamentalScore: 99,
    techVerdict: '上行', prosperityTone: 'bull', longTermVerdict: '看多'
  });
  ok(typeof g.gate === 'undefined', 'gate 字段已删除（前置闸分支随第53条 16:33:46 移除）');
  ok(g.items.find(x => x.no === '①').score === -1, '① 高估 → 记 -1 分（不是否决）');
  ok(g.items.find(x => x.no === '①').note === '高估', '① note 仍如实写「高估」');
  ok(g.score === 3 && g.judged === 5, '总分 = -1+1+1+1+1 = +3（实测 ' + g.score + '），五项全判');
  ok(g.verdictText === '建议买入' && g.tone === 'yes', '总分 +3 → 建议买入（高估被正面项拉回，用户明确允许）');
  ok(!/前置否决/.test(G2.summaryText(g)), 'summaryText 不再出现「前置否决」字样');
  ok(G2.summaryText(g) === '得分 +3（可判 5/共 5）：建议买入', '文案 = 得分 +3（可判 5/共 5）：建议买入');
}

console.log('\n[用例2 五标准全正面 → 满分 +5 首档「建议买入」]');
{
  const g = G2.judge(FULL_HIT);
  ok(g.score === 5 && g.judged === 5 && g.total === 5, '总分 +5 / 可判 5 / 共 5（实测 ' + g.score + '/' + g.judged + '/' + g.total + '）');
  ok(g.positive === 5 && g.neutral === 0 && g.negative === 0, '正 5 / 中 0 / 负 0');
  ok(g.verdictText === '建议买入' && g.tone === 'yes', '+5 → 建议买入（tone=yes）');
  ok(G2.summaryText(g) === '得分 +5（可判 5/共 5）：建议买入', '文案 = 得分 +5（可判 5/共 5）：建议买入');
}

console.log('\n[用例3 NO_SW2_SECTOR → ② 不可判、不进总分，仍 +4 建议买入]');
{
  const g = G2.judge(Object.assign({}, FULL_HIT, { prosperityTone: null, prosperityError: 'NO_SW2_SECTOR' }));
  const item2 = g.items.find(x => x.no === '②');
  ok(item2 && item2.score === null, '② 记为不可判（null），不默认记 0 分');
  ok(/无申万二级/.test(item2.note), '② 说明 = 无申万二级归属，不可判');
  ok(g.judged === 4 && g.score === 4, '分母降为 4、总分 +4（实测 ' + g.score + '/' + g.judged + '）');
  ok(g.verdictText === '建议买入', '+4 → 建议买入（不可判项不改档位）');
  ok(/可判 4\/共 5/.test(G2.summaryText(g)), '文案如实标 可判 4/共 5（1 项不可判不进分母）');
}

console.log('\n[用例4 三套枚举互不串用；当日方向已退出 ④]');
{
  // 当日方向塞任何值都不得影响 ④（第53条 16:32:56：当日方向不进判定/note/source）
  const a = G2.judge(Object.assign({}, FULL_HIT, { samedayVerdict: '看跌' }));
  const i4 = a.items.find(x => x.no === '④');
  ok(a.score === 5, '传 sameday=看跌 也不扣分（实测总分 ' + a.score + '）');
  ok(i4.score === 1 && i4.note === '长期上行', '④ 只按技术面长期（上行）记 +1，note = 长期上行');
  ok(!/看跌|当日/.test(i4.note), '④ note 不含当日方向字样');
  ok(i4.source === 'price-action · data.longTerm.verdict', '④ source 只剩 price-action（不再出现 sameday-judgment）');
  ok(G2.ENUMS.sameday.join(',') === '看涨,看跌,震荡', 'ENUMS.sameday 常量保留导出（兼容其它模块）');

  // 技术面长期塞「看涨」（当日枚举）→ 不可判
  const b = G2.judge(Object.assign({}, FULL_HIT, { techVerdict: '看涨' }));
  const i4b = b.items.find(x => x.no === '④');
  ok(i4b.score === null && /取值不在枚举内/.test(i4b.note), '④ 技术面取值越界 → 不可判并明示');

  // 长期判断塞「上行」（技术面枚举）→ ⑤ 不可判
  const c = G2.judge(Object.assign({}, FULL_HIT, { longTermVerdict: '上行' }));
  const i5 = c.items.find(x => x.no === '⑤');
  ok(i5.score === null, '⑤ 取值不在长期枚举内 → 不可判');
  ok(/取值不在枚举内/.test(i5.note), '⑤ note 明示取值越界');

  // 估值塞未知值 → ① 不可判（不猜同义词）
  const d = G2.judge(Object.assign({}, FULL_HIT, { rating: '偏高' }));
  const i1 = d.items.find(x => x.no === '①');
  ok(i1.score === null && /取值不在枚举内/.test(i1.note), '① 估值取值越界 → 不可判（不默认算命中/未命中）');
}

console.log('\n[用例5 全空入参：一条都判不了 → 「观察」]');
{
  const g = G2.judge({});
  ok(g.judged === 0, '可判项 0');
  ok(g.score === 0, '总分 0（不可判项不加不减）');
  ok(g.verdictText === '观察', '结论 = 观察（不硬给买入/不建议）');
  ok(/均不可判/.test(G2.summaryText(g)), '文案标明五标准均不可判');
  const g2 = G2.judge();
  ok(g2.verdictText === '观察', '无入参也不抛（judge() 兜底）');
}

console.log('\n[用例6 三档边界逐点：+5 / +3 / +2 / 0 / -1 / -5]');
{
  const g5 = G2.judge(FULL_HIT);
  ok(g5.score === 5 && g5.verdictText === '建议买入', '+5 → 建议买入');

  const g3 = G2.judge({ rating: '低估', fundamentalScore: 70, techVerdict: '震荡', prosperityTone: 'bull', longTermVerdict: '中性' });
  ok(g3.score === 3 && g3.verdictText === '建议买入' && g3.tone === 'yes', '+3 → 建议买入（下边界）');

  const g2 = G2.judge({ rating: '合理', fundamentalScore: 70, techVerdict: '震荡', prosperityTone: 'neutral', longTermVerdict: '看多' });
  ok(g2.score === 2 && g2.verdictText === '审慎买入' && g2.tone === 'watch', '+2 → 审慎买入（上边界）');

  const g0 = G2.judge({ rating: '合理', fundamentalScore: 10, techVerdict: '震荡', prosperityTone: 'neutral', longTermVerdict: '看多' });
  ok(g0.score === 0 && g0.verdictText === '审慎买入', '0 → 审慎买入（0 分归中档，用户裁决）');

  const gm1 = G2.judge({ rating: '合理', fundamentalScore: 10, techVerdict: '震荡', prosperityTone: 'neutral', longTermVerdict: '中性' });
  ok(gm1.score === -1 && gm1.verdictText === '不建议买入' && gm1.tone === 'no', '-1 → 不建议买入（上边界）');

  const gm5 = G2.judge({ rating: '高估', fundamentalScore: 10, techVerdict: '下行', prosperityTone: 'bear', longTermVerdict: '看空' });
  ok(gm5.score === -5 && gm5.verdictText === '不建议买入', '-5 → 不建议买入（最低分）');
}

console.log('\n[用例7 中性项一律 0 分（用户核心诉求：不再打叉）]');
{
  const g = G2.judge({ rating: '合理', fundamentalScore: 59, techVerdict: '震荡', prosperityTone: 'neutral', longTermVerdict: '中性' });
  const by = {};
  g.items.forEach(x => { by[x.no] = x; });
  ok(by['①'].score === 0 && by['②'].score === 0 && by['④'].score === 0 && by['⑤'].score === 0, '① 合理 / ② 中性 / ④ 震荡 / ⑤ 中性 → 均 0 分');
  ok(by['③'].score === -1, '③ 基本面 59 分（<60）→ -1 分（用户裁决保留）');
  ok(g.neutral === 4 && g.negative === 1 && g.score === -1, '中性 4 / 负 1 / 总分 -1（实测 ' + g.neutral + '/' + g.negative + '/' + g.score + '）');
  ok(g.verdictText === '不建议买入', '总分 -1 → 不建议买入');
  const g60 = G2.judge({ fundamentalScore: 60 });
  ok(g60.items.find(x => x.no === '③').score === 1, '③ 基本面 60 分（≥60）→ +1 分（边界含等号）');
}

console.log('\n[用例8 表结构与导出面]');
{
  ok(Array.isArray(G2.SCORE_TABLE) && G2.SCORE_TABLE.length === 3, '三档总分表存在且恰好 3 档');
  ok(G2.SCORE_TABLE.map(t => t.min + '~' + t.max).join(',') === '3~5,0~2,-5~-1', '区间 3~5 / 0~2 / -5~-1 逐档');
  ok(G2.SCORE_TABLE.map(t => t.verdictText).join('|') === '建议买入|审慎买入|不建议买入', '三档文案逐字');
  ok(G2.SCORE_TABLE.map(t => t.tone).join(',') === 'yes,watch,no', '三档色调 yes/watch/no');
  ok(typeof G2.VERDICT_TABLE === 'undefined', '旧六档表 VERDICT_TABLE 已删除（不留双口径）');
  ok(G2.FUNDAMENTAL_MIN === 60, '基本面门槛 = 60（与 G1 同值，只读比对）');
  ok(G2.SCORE_MIN === -5 && G2.SCORE_MAX === 5, '总分范围 -5~+5');
  ok(G2.VERSION === 'r55-v1', 'G2 版本锚点 r55-v1（第55条估值位置法）');
}

console.log('\n[用例9 渲染块：三态符号 + 得分脚注 + 无前置否决]');
{
  const block = G2.buildVerdictBlock(FULL_HIT);
  ok(/建议买入/.test(block.html), '主判定块含结论「建议买入」');
  ok(!/得分 \+5（可判/.test(block.html), '主判定块不再含统计行（第50条 S1-1）');
  ok(!/sd-g2-meta/.test(block.html), '主判定块不再含口径行（第50条 S1-1）');
  ok(/sd-verdict/.test(block.html) && /sd-v-yes/.test(block.html), '主判定沿用 sd-verdict + sd-v-yes');

  const list = G2.buildChecklistHtml(G2.judge(FULL_HIT));
  ok(/①/.test(list) && /⑤/.test(list), '逐条表含 ①②③④⑤');
  ok(/得分 \+5 \/ 5/.test(list), '逐条表脚注 = 得分 +5 / 5');
  ok(!/前置否决/.test(list), '逐条表不再出现「前置否决」');
  ok(/sd-g2-ok/.test(list) && !/✗/.test(list), '全正面 → 只有勾，无叉');

  // 中性项渲染：· + sd-g2-mid，且该行不得出现叉
  const midList = G2.buildChecklistHtml(G2.judge({
    rating: '合理', fundamentalScore: 70, techVerdict: '震荡', prosperityTone: 'neutral', longTermVerdict: '中性'
  }));
  ok(/sd-g2-mid/.test(midList) && /·/.test(midList), '中性项渲染为「·」（sd-g2-mid），不是叉');
  const midRow1 = (midList.split('sd-g2-row')[1] || '');
  ok(!/✗/.test(midRow1), '① 合理（中性）行内不出现 ✗');
  ok(/sd-g2-na/.test(G2.buildChecklistHtml(G2.judge({}))), '不可判项渲染 — 且用 sd-g2-na 灰字');
  ok(/✗/.test(G2.buildChecklistHtml(G2.judge({ rating: '高估' }))), '高估（-1）渲染为 ✗（负面才打叉）');
}

// =====================================================================================
// [第69条 S7-1/S7-2] 判定逻辑内化：单点等价性 + 聚合四分支（13 卡 S2 规则①②③④）
//   为什么单列：本条的硬要求是「v1 上线分数与今日逐股完全一致」，所以先用「仅该计分点可判」的
//   五条夹具钉住「项分 == 旧口径该点值」，再用聚合四分支钉住规则本身；两处任一漂移都必须红。
console.log('\n[用例10 单点等价性：仅某一条可判时，项分必须等于旧口径该点的值]');
{
  // ① 位置法：区间 + 现价 → 与第55条 valuationByPosition 同值
  const a1 = G2.judge({ fairValueLow: 6.96, fairValueHigh: 8.57, currentPrice: 6.62 });
  ok(a1.items[0].score === 1 && a1.judged === 1, '① 现价低于下沿 → +1（实测 ' + a1.items[0].score + '）');
  // ② 景气 tone
  const a2 = G2.judge({ prosperityTone: 'bear' });
  ok(a2.items[1].score === -1 && a2.judged === 1, '② bear → -1');
  // ③ 基本面阈值
  const a3 = G2.judge({ fundamentalScore: 59.9 });
  ok(a3.items[2].score === -1 && a3.judged === 1, '③ 59.9 < 60 → -1（边界不模糊）');
  const a3b = G2.judge({ fundamentalScore: 60 });
  ok(a3b.items[2].score === 1, '③ 恰好 60 → +1（阈值含等号，与旧口径一致）');
  // ④ 技术面长期
  const a4 = G2.judge({ techVerdict: '震荡' });
  ok(a4.items[3].score === 0 && a4.judged === 1, '④ 震荡 → 0（可判，不是不可判）');
  // ⑤ 长期判断
  const a5 = G2.judge({ longTermVerdict: '看空' });
  ok(a5.items[4].score === -1 && a5.judged === 1, '⑤ 看空 → -1');
  // 五项全可判：总分 == 逐点直接相加（−1+1−1+0+1 = 0）
  const all = G2.judge({ rating: '高估', fundamentalScore: 70, techVerdict: '上行', prosperityTone: 'bull', longTermVerdict: '看多' });
  ok(all.score === 3 && all.judged === 5 && all.total === 5, '五项全可判：总分 = -1+1+1+1+1 = +3');
  const mix = G2.judge({ fairValueLow: 10, fairValueHigh: 20, currentPrice: 30, fundamentalScore: 10, techVerdict: '震荡', prosperityTone: 'neutral', longTermVerdict: '中性' });
  ok(mix.score === -2 && mix.judged === 5, '混合：(-1)+0+(-1)+0+0 = -2');
}

console.log('\n[用例10b 口径版本号（第69条 S1 / AC7）]');
{
  ok(G2.G2_DECISION_SCHEMA_VERSION === '20261215-g', 'G2 导出口径版本号 20261215-g');
  ok(G2.VERSION === 'r55-v1', 'G2.VERSION 仍 r55-v1（4 支守卫硬断言；本条不动它，只新增口径版本号）');
  ok(typeof G2.aggregatePoints === 'function' && typeof G2.buildAnchorBlock === 'function', '新增函数已导出（聚合 / 锚点块）');
  ok(G2.FEED_TEXT === '等外部供料，未取到', '缺口文案常量逐字一致（不许改成 0 / 估算）');
  ok(Array.isArray(G2.LOGIC_STOP_LIST) && G2.LOGIC_STOP_LIST.length === 6, '逻辑止损静态清单 6 条');
}

console.log('\n[用例11 聚合四分支（直接测导出的 aggregatePoints）]');
{
  const P = G2.mkPoint;
  const sc = (k, v) => P(k, k, 'score', v, 'x', 'test');
  // ① 不可判过半 → null
  ok(G2.aggregatePoints([sc('a', 1), sc('b', null)]) === null, '① 1/2 不可判（>=1/2）→ 项分 null');
  ok(G2.aggregatePoints([sc('a', 1), sc('b', 1), sc('c', null)]) === 1, '① 1/3 不可判（<1/2）→ 按剩余求和');
  ok(G2.aggregatePoints([sc('a', null)]) === null, '① 唯一计分点不可判 → null（= 今日「整项不可判」）');
  ok(G2.aggregatePoints([]) === null && G2.aggregatePoints(null) === null, '① 无计分点 → null（不臆造 0 分）');
  // ② 净票符号
  ok(G2.aggregatePoints([sc('a', 1), sc('b', 1)]) === 1, '② 净票 +2 → +1');
  ok(G2.aggregatePoints([sc('a', -1), sc('b', -1)]) === -1, '② 净票 -2 → -1');
  ok(G2.aggregatePoints([sc('a', 1), sc('b', -1)]) === 0, '② 净票 0 → 0（不是不可判）');
  ok(G2.aggregatePoints([sc('a', 0), sc('b', 0)]) === 0, '② 全中性 → 0');
  // ③ 单点等价性
  ok(G2.aggregatePoints([sc('a', 1)]) === 1 && G2.aggregatePoints([sc('a', 0)]) === 0 && G2.aggregatePoints([sc('a', -1)]) === -1,
    '③ 单点等价：项分 == 该点 verdict');
  // ④ 解释点/供料点不参与
  ok(G2.aggregatePoints([sc('a', 1), P('b', 'b', 'explain', -1, 'x', 't'), P('c', 'c', 'feed', -1, 'x', 't')]) === 1,
    '④ explain / feed 点即使带 verdict 也不参与聚合（不加权、不加否决）');
  ok(G2.aggregatePoints([P('b', 'b', 'explain', -1, 'x', 't')]) === null, '④ 只有解释点 → null');
  // judge 出来的五项在 v1 都恰好 1 个计分点（身份钉死，防有人偷偷加点改口径）
  const g = G2.judge(FULL_HIT);
  ok(g.items.every(it => it.points.filter(p => p.role === 'score').length === 1), 'v1 每项恰好 1 个计分点（5 项全核）');
  ok(g.items.every(it => it.points.length >= 2), 'v1 每项至少 1 个解释点（折叠区不空壳）');
}
const bad = results.filter(r => !r.pass);
console.log('\n结果：' + (results.length - bad.length) + '/' + results.length + ' 通过');
process.exit(bad.length ? 1 : 0);
