// scripts/test_r74_val_snapshot.js — 第 74 条守卫：① 估值行「深析快照价 + 数据时点」（零网络、零副作用、零 AI）
// 覆盖：
//   用例1 形状五条 A-5a～A-5e（三条分支各跑）——落点写死为 G2.judge() 输出（07 v1.2 W3/§3 A-5）
//   用例2 反向断言：valuationByPosition() 三档 note 原文仍为「现价 …」（独立支，不引用用例1 夹具）
//   用例3 逐位不变：7 条既有夹具 score/tier 与改前逐位相同、pct 不变
//   用例4 降级：priceAsOf 空 → 「（数据时点未取到）」，title 不含生成时刻
//   用例5 页面接线：newStockDecision 把数据时点与生成时刻分开传，且不得用生成/落盘时刻顶替
//   用例6 渲染：title 只在有值时输出属性（不占版面）
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const G2 = require(path.join(ROOT, 'public/js/stockDecisionG2.js'));
const NSD = fs.readFileSync(path.join(ROOT, 'public/js/newStockDecision.js'), 'utf8');
const NSD_CODE = NSD.split('\n').filter(l => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n');
const G2_SRC = fs.readFileSync(path.join(ROOT, 'public/js/stockDecisionG2.js'), 'utf8');

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }

// 只让 ① 可判：其它四项全部不可判
function onlyValuation(extra) {
  return Object.assign({
    rating: null,
    prosperityTone: null,
    fundamentalScore: null,
    techVerdict: null,
    longTermVerdict: null
  }, extra || {});
}
// 落点写死：只读 G2.judge() 的输出（W3）
function valOut(inp) {
  const g = G2.judge(onlyValuation(inp));
  const it = g.items.find(x => x.key === 'valuation');
  return { item: it, pt: it && it.points ? it.points.find(p => p.key === 'val.pos') : null };
}

const ASOF = '2026-12-14';
const GEN = '12-15 00:51';
// [第79条 A] 抓取时刻（固定 UTC 串，禁依赖本机时钟）：09:30Z ≡ 北京 17:30 ≥15:00 → 收盘价
const FETCH = '2026-12-14T09:30:00Z';

console.log('\n[用例1 形状五条（三条分支各跑）]');
{
  const branches = [
    ['区间内', { fairValueLow: 43.47, fairValueHigh: 95.55, currentPrice: 54.8 }, '位于'],
    ['低于下沿', { fairValueLow: 22.46, fairValueHigh: 34.89, currentPrice: 20 }, '低于'],
    ['高于上沿', { fairValueLow: 22.46, fairValueHigh: 34.89, currentPrice: 34.90 }, '高于']
  ];
  for (const [tag, inp, rel] of branches) {
    const { item, pt } = valOut(Object.assign({ priceAsOf: ASOF, genAt: GEN, priceFetchAt: FETCH }, inp));
    const note = item ? item.note : '';
    ok(/^深析快照价 [\d.]+（12-14 收盘价） (位于|低于|高于)/.test(note),
      `A-5a ${tag}｜首个「（」紧跟数值、括后单空格接关系词`);
    ok(note.indexOf(rel) > 0, `A-5a ${tag}｜关系词为「${rel}」`);
    ok(pt && item.note === pt.note, `A-5b ${tag}｜项级与点级 note 逐字相同（同一 vNote 源）`);
    ok(!/））/.test(note) && !/） （/.test(note), `A-5c ${tag}｜无「））」与「） （」连排`);
    ok(!/^现价 /.test(note), `A-5d ${tag}｜不以裸「现价 」开头`);
    ok(pt && /生成于 12-15 00:51/.test(pt.title || ''), `A-5e ${tag}｜生成时刻只在 title`);
    ok(pt && !/生成于/.test(note), `A-5e ${tag}｜主标签不含生成时刻`);
  }
}

console.log('\n[用例2 反向：valuationByPosition 内部原文不动（独立支）]');
{
  // 与用例1 不共用夹具：直接调函数，防有人图省事改函数内部达成形状
  const a = G2.valuationByPosition(22.46, 34.89, 20);
  const b = G2.valuationByPosition(22.46, 34.89, 23.18);
  const c = G2.valuationByPosition(22.46, 34.89, 50);
  ok(/^现价 20 低于区间 22\.46–34\.89下沿（低 11%）$/.test(a.note), '2 低于下沿分支原文未改');
  ok(/^现价 23\.18 位于区间 22\.46–34\.89（分位 6%）$/.test(b.note), '2 区间内分支原文未改（分位 6%）');
  ok(/^现价 50 高于区间 22\.46–34\.89上沿（高 43\.3%）$/.test(c.note), '2 高于上沿分支原文未改');
}

console.log('\n[用例3 逐位不变：7 条既有夹具]');
{
  const lo = 22.46, hi = 34.89;
  const cases = [
    [20.00, 1], [22.45, 1], [22.46, 0], [23.18, 0], [34.89, 0], [34.90, -1], [50.00, -1]
  ];
  for (const [price, wantScore] of cases) {
    const p = G2.valuationByPosition(lo, hi, price);
    ok(p && p.score === wantScore, `3 现价 ${price} → score ${p && p.score}（期望 ${wantScore}）`);
  }
  const { item, pt } = valOut({ fairValueLow: lo, fairValueHigh: hi, currentPrice: 23.18, priceAsOf: ASOF, genAt: GEN, priceFetchAt: FETCH });
  ok(item && item.score === 0, '3 23.18 项分仍 0');
  ok(/分位 6%/.test(pt.note), '3 23.18 分位仍写 6%（未因改文案漂移）');
}

console.log('\n[用例4 降级：数据时点未取到]');
{
  const { item, pt } = valOut({ fairValueLow: 43.47, fairValueHigh: 95.55, currentPrice: 54.8, priceAsOf: null, genAt: null });
  ok(/^深析快照价 54\.8（数据时点未取到） 位于/.test(item.note), '4 priceAsOf 空 → 明确降级文案');
  ok(!/生成于/.test(pt.title || ''), '4 genAt 空 → title 只留口径理由');
  ok(item.note === pt.note, '4 降级下双读仍逐字相同');
}

console.log('\n[用例5 页面接线：两个入参分开取]');
{
  ok(/priceAsOf: deepDataTime/.test(NSD_CODE), '5 priceAsOf 传的是数据时点变量');
  ok(/genAt: deepGenAt/.test(NSD_CODE), '5 genAt 传的是生成时刻变量');
  ok(/quoteRules/.test(NSD_CODE) && /latest\.price\.dataTime/.test(NSD_CODE), '5 数据时点取自 sections.quoteRules.latest.price.dataTime');
  ok(/fmtTime\(deep\.timestamp\)/.test(NSD_CODE), '5 生成时刻取自 fmtTime(deep.timestamp)');
  // 硬禁止：priceAsOf 不得用生成/落盘时刻顶替
  ok(!/priceAsOf:\s*(deepTime|deep\.timestamp|deep\.cachedAt)/.test(NSD_CODE), '5 priceAsOf 未用 deepTime/timestamp/cachedAt 顶替');
  // 硬禁止：两键不得进 ext（第72条 27 键基线）
  ok(!/ext[\s\S]{0,400}priceAsOf\s*:/.test(NSD_CODE), '5 priceAsOf 未被塞进 ext');
  ok(/priceAsOf: deepDataTime,\s*\n\s*genAt: deepGenAt,/.test(NSD_CODE), '5 两键相邻落在 g2Input 顶层');
  // [第79条 A] 抓取时刻单独传，禁顶替
  ok(/priceFetchAt: deepFetchAt/.test(NSD_CODE), '5 priceFetchAt 传的是抓取时刻变量');
  ok(/latest\.price\.fetchTime/.test(NSD_CODE), '5 抓取时刻取自 sections.quoteRules.latest.price.fetchTime');
  ok(!/priceFetchAt:\s*(deepDataTime|deepGenAt|deep\.timestamp)/.test(NSD_CODE), '5 priceFetchAt 未用 dataTime/genAt/timestamp 顶替');
}

console.log('\n[用例6 渲染：title 只加属性]');
{
  ok(/p\.title \? ' title="' \+ esc\(p\.title\) \+ '"' : ''/.test(G2_SRC), '6 只有 title 非空才输出 title 属性');
  ok(!/sd-g2-ptn[^']*' \+ esc\(p\.title\)/.test(G2_SRC), '6 title 未作为可见文本落到 span 内');
}

console.log('\n[用例7 盘中/收盘判定四分支（第79条 A，固定 UTC 夹具）]');
{
  const base = { fairValueLow: 43.47, fairValueHigh: 95.55, currentPrice: 54.8 };
  const cases = [
    ['当日盘中（04:26Z ≡ 北京 12:26）', '2026-12-16', '2026-12-16T04:26:00Z', '（12-16 盘中价）'],
    ['当日收盘（12:00Z ≡ 北京 20:00）', '2026-12-16', '2026-12-16T12:00:00Z', '（12-16 收盘价）'],
    ['同日 15:00 整取等归收盘（07:00Z）', '2026-12-16', '2026-12-16T07:00:00Z', '（12-16 收盘价）'],
    ['同日 14:59 归盘中（06:59Z）', '2026-12-16', '2026-12-16T06:59:00Z', '（12-16 盘中价）'],
    ['跨日抓（12-13 抓 12-11 价 → 已冻结）', '2026-12-11', '2026-12-13T03:23:00Z', '（12-11 收盘价）'],
    ['缺 priceFetchAt → A3', '2026-12-16', null, '（12-16 数据时点）'],
    ['priceFetchAt 不可解析 → A3', '2026-12-16', 'not-a-date', '（12-16 数据时点）'],
    ['未来价（fetchTime 日 < dataTime 日）→ A3', '2026-12-16', '2026-12-15T02:00:00Z', '（12-16 数据时点）']
  ];
  for (const [tag, asof, ft, want] of cases) {
    const { item } = valOut(Object.assign({ priceAsOf: asof, genAt: GEN, priceFetchAt: ft }, base));
    ok(item && item.note.indexOf(want) > 0, `7 ${tag}｜含「${want}」（实得：${item ? item.note : 'no-item'}）`);
  }
  const { item: it2 } = valOut(Object.assign({ priceAsOf: null, genAt: GEN, priceFetchAt: '2026-12-16T04:26:00Z' }, base));
  ok(it2 && /（数据时点未取到）/.test(it2.note), '7 priceAsOf 缺失优先走原降级文案（不被 fetchTime 救回）');
  // 实现约束：UTC 基准，禁 getHours / new Date() 当前时刻（07 §2.1）
  const blk = (G2_SRC.match(/var asOfTxt = \(function \(\) \{[\s\S]*?\}\)\(\);/) || [''])[0];
  ok(/ftHm >= '07:00'/.test(blk), '7 阈值以 UTC 07:00 ≡ 北京 15:00 表示');
  ok(!/getHours\s*\(/.test(blk), '7 判定块未用 getHours（浏览器本地时区）');
  ok(!/new Date\s*\(/.test(blk), '7 判定块未用 new Date() 当前时刻');
  ok(/ft\.slice\(11, 16\)/.test(blk), '7 钟点取自 fetchTime 字符串切片（定长 ISO）');
}

const pass = results.filter(r => r.pass).length;
console.log('\n===== r74 估值快照价守卫：' + pass + '/' + results.length + ' =====');
if (pass !== results.length) {
  console.log('失败项：');
  results.filter(r => !r.pass).forEach(r => console.log('  - ' + r.name));
  process.exit(1);
}
