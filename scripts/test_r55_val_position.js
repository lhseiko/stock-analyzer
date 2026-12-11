// scripts/test_r55_val_position.js — 第 55 条 S4 守卫：① 估值位置法（零网络、零副作用、零 AI）
// 覆盖：位置法三档与边界（低于下沿 / 等于下沿 / 区间中 / 等于上沿 / 高于上沿）/
//   区间倒挂与现价缺失回退 / 词表兜底（无区间）/ 两者皆无才不可判 /
//   600460 真实数值（22.46–34.89 / 23.18 → 合理 0、分位 6%）/
//   渲染三态（0 分黄点不打叉）/ 页面传参与口径长行 / 版本锚点
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const G2 = require(path.join(ROOT, 'public/js/stockDecisionG2.js'));
const NSD = fs.readFileSync(path.join(ROOT, 'public/js/newStockDecision.js'), 'utf8');
const NSD_CODE = NSD.split('\n').filter(l => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n');

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }

// 一条能单独看 ① 的入参：其它四项全部不可判 → judged 只有 ①，便于逐点断言
function onlyValuation(extra) {
  return Object.assign({
    rating: null,
    prosperityTone: null,
    fundamentalScore: null,
    techVerdict: null,
    longTermVerdict: null
  }, extra || {});
}
function item1(g) { return g.items.find(x => x.key === 'valuation'); }

console.log('\n[用例1 位置法三档逐点]');
{
  const lo = 22.46, hi = 34.89;
  const cases = [
    [20.00, 1, '低估', '低于下沿'],
    [22.45, 1, '低估', '差 1 分钱也算低于下沿'],
    [22.46, 0, '合理', '等于下沿 → 区间内（闭区间）'],
    [23.18, 0, '合理', '600460 现价'],
    [34.89, 0, '合理', '等于上沿 → 区间内（闭区间）'],
    [34.90, -1, '高估', '高于上沿'],
    [50.00, -1, '高估', '远高于上沿']
  ];
  for (const [price, wantScore, wantTier, why] of cases) {
    const p = G2.valuationByPosition(lo, hi, price);
    ok(p && p.score === wantScore && p.tier === wantTier, `1 现价 ${price} → ${wantTier}（${wantScore}）｜${why}`);
  }
  const g = G2.judge(onlyValuation({ fairValueLow: lo, fairValueHigh: hi, currentPrice: 23.18 }));
  const it = item1(g);
  ok(it.score === 0 && it.hit === null, '1 judge 层：区间内 → score 0 且 hit=null（0 分不算命中也不算未命中）');
  ok(/分位 6%/.test(it.note), '1 note 带分位 6%（与 deepCharts.js:963 同式）');
  ok(/位置法/.test(it.source), '1 source 标注位置法，便于追溯与词表路径区分');
  ok(g.judged === 1 && g.score === 0, '1 只有 ① 可判时：可判 1、总分 0');
  ok(g.total === 5 && g.skipped === 4, '1 其余四项仍计为不可判（不进分母）');
}

console.log('\n[用例2 分位与百分比文案]');
{
  const p = G2.valuationByPosition(22.46, 34.89, 23.18);
  ok(p.pct === 6, '2 (23.18−22.46)/(34.89−22.46) → 6%');
  const lowCase = G2.valuationByPosition(10, 20, 9);
  ok(/低 10%/.test(lowCase.note), '2 低于下沿按「占下沿百分比」表述（9 vs 10 → 低 10%）');
  const highCase = G2.valuationByPosition(10, 20, 22);
  ok(/高 10%/.test(highCase.note), '2 高于上沿按「占上沿百分比」表述（22 vs 20 → 高 10%）');
}

console.log('\n[用例3 不可用 → 回退词表 → 再不可判]');
{
  ok(G2.valuationByPosition(null, 34.89, 23.18) === null, '3 下沿缺失 → 位置法返回 null');
  ok(G2.valuationByPosition(22.46, null, 23.18) === null, '3 上沿缺失 → null');
  ok(G2.valuationByPosition(22.46, 34.89, null) === null, '3 现价缺失 → null');
  ok(G2.valuationByPosition(34.89, 22.46, 30) === null, '3 区间倒挂（low>high）→ null，不硬判');
  ok(G2.valuationByPosition(30, 30, 30) === null, '3 上下沿相等（等宽）→ null');
  ok(G2.valuationByPosition('abc', 34.89, 23.18) === null, '3 非数字 → null');

  // 无区间 → 词表兜底，行为与第 53 条一致
  const g1 = G2.judge(onlyValuation({ rating: '低估' }));
  ok(item1(g1).score === 1 && item1(g1).source === 'deep-analysis · overallRating', '3 无区间 + 低估 → +1，source 仍是 overallRating');
  const g2 = G2.judge(onlyValuation({ rating: '高估' }));
  ok(item1(g2).score === -1, '3 无区间 + 高估 → −1（仍不前置否决，只扣分）');
  const g3 = G2.judge(onlyValuation({ rating: '买入' }));
  ok(item1(g3).score === null && /取值不在枚举内：买入/.test(item1(g3).note), '3 无区间 + 买入 → 仍不可判（不猜、不做同义词映射）');
  const g4 = G2.judge(onlyValuation({ rating: '买入', fairValueLow: 22.46, fairValueHigh: 34.89, currentPrice: 23.18 }));
  ok(item1(g4).score === 0, '3 有区间 + 买入 → 位置法生效得 0（本条要修的正事）');
  const g5 = G2.judge(onlyValuation({}));
  ok(item1(g5).score === null && /未就绪/.test(item1(g5).note), '3 无区间且无评级 → 深度分析未就绪');
  ok(g5.judged === 0 && g5.verdictText === '观察', '3 全不可判 → 观察（不硬给档位）');
}

console.log('\n[用例4 端到端：位置法不影响三档总分口径]');
{
  // 600460 真实形态：① 合理 0 ② 景气上行 +1 ③ 48 分 −1 ④ 长期震荡 0 ⑤ 中性 0 → 0 分 → 审慎买入
  const g = G2.judge({
    rating: '买入', fairValueLow: 22.46, fairValueHigh: 34.89, currentPrice: 23.18,
    prosperityTone: 'bull', fundamentalScore: 48, techVerdict: '震荡', longTermVerdict: '中性'
  });
  ok(g.judged === 5, '4 600460：五项全部可判（旧口径是 4/5）');
  ok(g.score === 0, '4 600460：总分 0');
  ok(g.verdictText === '审慎买入' && g.tone === 'watch', '4 600460：0 分仍归「审慎买入」（三档分界未变）');
  ok(g.positive === 1 && g.negative === 1 && g.neutral === 3, '4 600460：正面 1 / 负面 1 / 中性 3');
  // 位置法给出低估时能顶到 +3 → 建议买入（证明位置法确实参与打分）
  const g2 = G2.judge({
    rating: '买入', fairValueLow: 30, fairValueHigh: 40, currentPrice: 25,
    prosperityTone: 'bull', fundamentalScore: 70, techVerdict: '上行', longTermVerdict: '中性'
  });
  ok(item1(g2).score === 1 && g2.score === 4 && g2.verdictText === '建议买入', '4 低于下沿 +1 → 总分 4 → 建议买入');
}

console.log('\n[用例5 渲染三态：0 分是黄点，不是叉也不是横线]');
{
  const g = G2.judge(onlyValuation({ fairValueLow: 22.46, fairValueHigh: 34.89, currentPrice: 23.18 }));
  const html = G2.buildChecklistHtml(g);
  // 注意：序号 span 恒带 sd-g2-no 类（历史命名，管的是序号颜色），判定只能看 mark span
  ok(/sd-g2-mark sd-g2-mid/.test(html), '5 0 分项用 sd-g2-mark sd-g2-mid（黄点）');
  ok(!/sd-g2-mark sd-g2-no/.test(html), '5 本条无 0 分项被打叉（mark span 上不得出现 sd-g2-no）');
  ok(/class="sd-g2-mark sd-g2-mid">·</.test(html), '5 0 分的符号是「·」不是「✗」');
  ok(/得分 0 \/ 5/.test(html), '5 脚注「得分 0 / 5」');
  ok(/可判 1\/共 5/.test(html), '5 脚注可判 1/共 5（其余四项不可判）');
  const gLow = G2.judge(onlyValuation({ fairValueLow: 30, fairValueHigh: 40, currentPrice: 25 }));
  ok(/sd-g2-mark sd-g2-ok/.test(G2.buildChecklistHtml(gLow)), '5 +1 项打勾（sd-g2-ok）');
  const gHigh = G2.judge(onlyValuation({ fairValueLow: 10, fairValueHigh: 20, currentPrice: 25 }));
  ok(/sd-g2-mark sd-g2-no/.test(G2.buildChecklistHtml(gHigh)), '5 −1 项打叉（sd-g2-no）');
}

console.log('\n[用例6 页面接线与版本锚点]');
{
  ok(/fairValueLow:/.test(NSD_CODE) && /fairValueHigh:/.test(NSD_CODE) && /currentPrice: valPrice/.test(NSD_CODE),
    '6 newStockDecision 把区间上下沿与现价传进 G2');
  ok(/concl\.currentPrice/.test(NSD_CODE), '6 现价优先取 conclusion.currentPrice（与综合估值卡同源）');
  ok(/valPrice == null\) valPrice = price/.test(NSD_CODE), '6 缺失时才回退 analysis quote.price');
  ok(/位置判定/.test(NSD_CODE), '6 口径长行写明估值按位置判定');
  ok(/低于下沿=低估/.test(NSD_CODE), '6 口径长行写明三档对应关系');
  ok(G2.VERSION === 'r55-v1', '6 G2 VERSION = r55-v1');
  ok(typeof G2.valuationByPosition === 'function', '6 valuationByPosition 已导出（避免第二处实现漂移）');
  ok(G2.SCORE_MIN === -5 && G2.SCORE_MAX === 5 && G2.FUNDAMENTAL_MIN === 60, '6 计分常量未被动过');
  ok(G2.SCORE_TABLE.length === 3 && G2.SCORE_TABLE[0].verdictText === '建议买入', '6 三档表仍是 3 行、未新增第四档');
}

const pass = results.filter(r => r.pass).length;
console.log('\n===== r55 估值位置法守卫：' + pass + '/' + results.length + ' =====');
process.exit(pass === results.length ? 0 : 1);
