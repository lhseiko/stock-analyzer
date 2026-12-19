'use strict';
/**
 * 第 63 条 20261214d：闸门披露 —— 加权聚合层（capitalDigest）与前端五段渲染断言。
 *
 * 覆盖（编号与 07-最终方案 v1 §三 / 13-任务卡 一致）：
 *   A1 权重表：11 项、合计 15、MFI 权重 0（Q1 裁定）
 *   A2 档位映射：全多 → 4 档；空输入 → 2 档且不出数值结论
 *   A3 Q6 口径 A：MFI 不进分母（有值/无值，avail 与 netRate 完全相同）
 *   A4 Q9 缺项折扣：avail < 12 时 confidence = avail/15，netRate 按比例收缩
 *   A5 前置否决 7 条命中矩阵（每条至少一命中、一不命中）
 *   A6 三段账：折损由 RANK_SCORE 反查，禁止写死 −1.5（4→1 得 −1.5；4→4 得 0）
 *   A7 601318 夹具（库内真实值）——**与 07 §三 S5-3 的 0.464/档4 不一致，见 progress.md 偏离披露 ①**
 *   A8 前端静态：两枚计分胶囊已删、MFI 长文已移出、三段账/否决条/网格在位
 *
 * @test-scope: local
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const D = require(path.join(root, 'lib', 'capitalDigest'));

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.error(`  ✗ ${name}`); }
}
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }

const ALL_BULL = {
  vpSignal: '放量上涨',
  positionLabel: '低位区间',
  changePct: 2.0,
  net5dMainNet: 5,
  amt5dYi: 100,
  net20dMainNet: 60,
  floatMarketCapYi: 6000,
  obvTrend: '上升趋势',
  vrSignal: '偏多',
  mfiSignal: '资金流入',
  mfiValue: 70,
  rzChange: 12e8,
  rqChange: -5e8,
  chipTone: 'bull',
  behaviorTone: 'bull',
  supportPrice: 99.5,
  resistancePrice: 130,
  price: 100,
};

console.log('=== A1 权重表（Q1 裁定）===');
{
  const keys = Object.keys(D.WEIGHTS);
  ok(keys.length === 11, `权重表 11 项（实际 ${keys.length}）`);
  ok(D.WEIGHTS.mfi === 0, `MFI 权重为 0（实际 ${D.WEIGHTS.mfi}）`);
  const sum = keys.reduce((s, k) => s + D.WEIGHTS[k], 0);
  ok(sum === D.FULL_WEIGHT && sum === 15, `权重合计 = FULL_WEIGHT = 15（实际 ${sum}）`);
  ok(D.WEIGHTS.volumePrice === 3 && D.WEIGHTS.net5d === 3 && D.WEIGHTS.net20d === 2,
    '短期主力 3 / 量价 3 / 中期主力 2（07 §二 Q1）');
  ok(['obv', 'vr', 'marginRz', 'marginRq', 'chip', 'behavior', 'position'].every(k => D.WEIGHTS[k] === 1),
    '其余 7 项各 1 分');
  ok(Array.isArray(D.RANK_LABELS) && D.RANK_LABELS.length === 5 && D.RANK_LABELS[1] === '资金面中性偏空',
    '5 档文案与 CONCLUSION_LABELS 同序（档 1 = 资金面中性偏空）');
}

console.log('\n=== A2 档位映射 ===');
{
  const d = D.buildDigest(ALL_BULL);
  ok(d.avail === 15, `全多夹具 avail = 15（实际 ${d.avail}）`);
  ok(d.scoreRank === 4, `全多 → 4 档（实际 ${d.scoreRank}，netRate=${d.netRate}）`);
  ok(d.netRate > 0.9, `全多 netRate > 0.9（实际 ${d.netRate}）`);

  const e = D.buildDigest({});
  ok(e.avail === 0, `空输入 avail = 0（实际 ${e.avail}）`);
  ok(e.scoreRank === 2, `空输入 → 2 档（不猜方向，实际 ${e.scoreRank}）`);
  ok(e.digestLine === '可计项为空，本卡不出方向结论', `空输入提炼句为特判（实际「${e.digestLine}」）`);
  ok(e.items.length === 11, '空输入仍输出 11 格骨架（前端不用补位）');
}

console.log('\n=== A3 Q6 口径 A：MFI 不进分母 ===');
{
  const withMfi = D.buildDigest(ALL_BULL);
  const noMfi = D.buildDigest(Object.assign({}, ALL_BULL, { mfiSignal: undefined, mfiValue: undefined }));
  ok(withMfi.avail === noMfi.avail, `MFI 有值/无值 avail 相同（${withMfi.avail} vs ${noMfi.avail}）`);
  ok(withMfi.netRate === noMfi.netRate, `MFI 有值/无值 netRate 相同（${withMfi.netRate} vs ${noMfi.netRate}）`);
  const mi = withMfi.items.find(i => i.key === 'mfi');
  ok(mi && mi.weight === 0 && mi.points === 0 && mi.counted === false,
    'MFI 格 weight=0 / points=0 / counted=false');
  ok(mi && mi.missing === false, '取到 MFI 值时 missing=false（与「未取到」区分）');
  const mi2 = noMfi.items.find(i => i.key === 'mfi');
  ok(mi2 && mi2.missing === true, '未取到 MFI 时 missing=true');
  ok(mi2 && mi2.points === 0, '未取到 MFI 也不倒扣分');
}

console.log('\n=== A4 Q9 缺项折扣 ===');
{
  // 只给 4 项满权重（3+3+2+1=9），其余缺 → avail 9 < 12
  const part = D.buildDigest({
    vpSignal: '放量上涨',
    net5dMainNet: 5, amt5dYi: 100,
    net20dMainNet: 60, floatMarketCapYi: 6000,
    vrSignal: '偏多',
  });
  ok(part.avail === 9, `部分输入 avail = 9（实际 ${part.avail}）`);
  ok(Math.abs(part.confidence - 9 / 15) < 1e-4, `confidence = 9/15 = 0.6（实际 ${part.confidence}）`);
  ok(Math.abs(part.netRate - part.rawNetRate * (9 / 15)) < 1e-3,
    `netRate = rawNetRate × confidence（${part.netRate} = ${part.rawNetRate} × ${part.confidence}）`);
  ok(part.netRate < part.rawNetRate, '收缩后 netRate 必须小于 rawNetRate（数据越少结论越收敛）');

  const full = D.buildDigest(ALL_BULL);
  ok(full.confidence === 1, `avail 15 >= 12 → confidence = 1（实际 ${full.confidence}）`);
}

console.log('\n=== A5 前置否决 7 条命中矩阵 ===');
{
  const hit = (input, key) => {
    const rows = D.buildVeto(input);
    const r = rows.find(x => x.key === key);
    return !!(r && r.hit);
  };
  ok(D.buildVeto({}).length === 7, 'veto 恒为 7 条（前端小字条与回放统计的固定基数）');

  ok(hit({ changePct: null, ratio20: null }, 'missingData'), 'missingData：两项皆缺 → 命中');
  ok(!hit({ changePct: 1, ratio20: 1.2 }, 'missingData'), 'missingData：两项齐备 → 不命中');

  ok(hit({ changePct: -0.3, ratio20: 0.4 }, 'dropNoTop'), 'dropNoTop：当日下跌 → 命中');
  ok(!hit({ changePct: 0.3, ratio20: 0.4 }, 'dropNoTop'), 'dropNoTop：当日上涨 → 不命中');

  ok(hit({ changePct: -0.3, ratio20: 0.4 }, 'dropShrinkNoBull'), 'dropShrinkNoBull：跌且量能 0.40 倍 → 命中（cap 1）');
  ok(!hit({ changePct: -0.3, ratio20: 1.4 }, 'dropShrinkNoBull'), 'dropShrinkNoBull：跌但放量 1.40 倍 → 不命中');

  ok(hit({ changePct: -2.5, ratio20: 1.2 }, 'deepDrop'), 'deepDrop：−2.50% ≤ −2.0% → 命中（cap 0）');
  ok(!hit({ changePct: -2.0, ratio20: 1.2 }, 'deepDrop') === false, 'deepDrop：−2.00% 恰在阈值上 → 命中（≤ 含等号）');

  ok(hit({ dayFinal: false, changePct: 0, ratio20: 0.5 }, 'notFinal'), 'notFinal：未定稿 + 0.00% + 缩量 → 命中');
  ok(!hit({ dayFinal: true, changePct: 0, ratio20: 0.5 }, 'notFinal'), 'notFinal：已定稿 → 不命中');

  ok(hit({ dayFinal: true, changePct: 0, ratio20: 0.5 }, 'zeroDay'), 'zeroDay：已定稿 + 0.00% + 缩量 → 命中（cap 2）');
  ok(!hit({ dayFinal: false, changePct: 0, ratio20: 0.5 }, 'zeroDay'), 'zeroDay：未定稿 → 不命中（交 notFinal 处理）');

  ok(hit({ mainNetMeta: { autoFetched: false } }, 'sourceUnconfirmed'), 'sourceUnconfirmed：非东财自动取数 → 命中（cap 2）');
  ok(!hit({ mainNetMeta: { autoFetched: true } }, 'sourceUnconfirmed'), 'sourceUnconfirmed：已确认真值 → 不命中');

  // 第 5 条死代码必须不存在：不允许出现「独立于 L0-2 的第二套跌缩量判据」
  const cf = read('lib/capitalFlow.js');
  ok(!/shrinkDownPct\s*&&\s*ratio20\s*<\s*GATE_THRESHOLDS\.shrinkDownRatio/.test(cf),
    'capitalFlow 第 5 条死代码分支已删（不得残留 shrinkDownPct && ratio20 < shrinkDownRatio）');
  ok(/autoFetched\s*===\s*true/.test(cf), '第 7 条判据改走 mainNetMeta.autoFetched（不再用永真的 flowSource !== api）');
}

console.log('\n=== A6 三段账：折损反查，禁止写死 ===');
{
  const dg = D.buildDigest(ALL_BULL); // scoreRank 4
  const t1 = D.buildThreeStage({ digest: dg, finalRank: 1 });
  ok(t1 && t1.constraint.loss === -1.5, `4 档 → 1 档折损 −1.5（实际 ${t1 && t1.constraint.loss}）`);
  ok(t1.evidence.scoreRank === 4 && t1.conclusion.finalRank === 1, '证据段记 scoreRank、结论段记 finalRank（两者不混）');
  ok(t1.evidence.score === D.RANK_SCORE[4] && t1.conclusion.score === D.RANK_SCORE[1],
    '两段分数由 RANK_SCORE 反查（+1.0 → −0.5）');

  const t2 = D.buildThreeStage({ digest: dg, finalRank: 4 });
  ok(t2.constraint.loss === 0, `未压档时折损为 0（实际 ${t2.constraint.loss}）`);

  const t3 = D.buildThreeStage({ digest: dg, finalRank: 3 });
  ok(t3.constraint.loss === -0.5, `4 → 3 折损 −0.5（实际 ${t3.constraint.loss}）`);

  ok(D.buildThreeStage({ digest: dg, finalRank: null }) === null, 'finalRank 非数 → 三段账为 null（L0-3 不输出数值账）');
  ok(D.buildThreeStage({ digest: null, finalRank: 1 }) === null, 'digest 缺失 → 三段账为 null');

  const src = read('lib/capitalDigest.js');
  ok(!/-1\.5/.test(src.slice(src.indexOf('function buildThreeStage'), src.indexOf('function buildThreeStage') + 600)),
    'buildThreeStage 函数体内不得出现字面量 −1.5');
}

console.log('\n=== A7 601318 夹具（库内真实值；与 07 基准不一致，见 progress 偏离披露 ①）===');
{
  // 数据来源：tmp/t63_probe_data.js 于 2026-12-14 读取 data/stock_analyzer.db
  // 5 日 main_net 合计 +1.06 亿 / 5 日 amount 124.30 亿；20 日 main_net 合计 +4.90 亿；
  // 流通市值按「融资余额 331.7 亿 ÷ 5.66%」反算 ≈ 5860 亿；close 55.05、支撑 54.52、压力 57.12。
  const f = D.buildDigest({
    vpSignal: '上涨缩量',
    positionLabel: '中位区间',
    changePct: -0.33,
    net5dMainNet: 1.06,
    amt5dYi: 124.30,
    net20dMainNet: 4.90,
    floatMarketCapYi: 5860,
    obvTrend: undefined,
    vrSignal: '偏多',
    mfiSignal: '资金流入',
    mfiValue: 56,
    rzChange: 0.27e8,
    rqChange: 0.96e6,
    chipTone: 'neutral',
    behaviorTone: 'neutral',
    supportPrice: 54.52,
    resistancePrice: 57.12,
    price: 55.05,
    mainNetMeta: { autoFetched: true },
    ratio20: 0.46,
    dayFinal: true,
  });
  ok(f.avail === 14, `avail = 14（OBV 缺失扣 1；MFI 不进分母；实际 ${f.avail}）`);
  ok(f.items.find(i => i.key === 'net20d').dir === 0,
    `中期主力 dir = 0：4.90/5860 = 0.08% 属噪声级（实际 dir ${f.items.find(i => i.key === 'net20d').dir}）`);
  ok(f.items.find(i => i.key === 'obv').missing === true, 'OBV 缺失 → missing=true（实测该股无 OBV 档）');
  ok(f.scoreRank === 2, `scoreRank = 2（07 期望 4，实测 2；实际 ${f.scoreRank}）`);
  ok(Math.abs(f.netRate - 0.1071) < 1e-4, `netRate ≈ 0.1071（07 期望 0.464；实际 ${f.netRate}）`);
  ok(f.confidence === 1, `confidence = 1（avail 14 >= 12；实际 ${f.confidence}）`);

  const t = D.buildThreeStage({ digest: f, finalRank: 1 });
  ok(t.constraint.loss === -0.5, `2 档 → 1 档折损 −0.5（实际 ${t.constraint.loss}）`);
  ok(D.RANK_LABELS[1] === '资金面中性偏空', '最终档文案仍是「资金面中性偏空」（与用户截图一致，结论未变、依据链自洽）');

  const obs = f.observations;
  ok(Array.isArray(obs) && obs.length === 4, `常驻观测位 4 个（实际 ${obs && obs.length}）`);
  ok(obs.map(o => o.key).join(',') === 'changePct,ratio20,source,finalize', '观测位顺序固定：涨跌/量能/来源/定稿');
  ok(obs.find(o => o.key === 'changePct').hit === true, '当日 −0.33% → 涨跌位命中（上色）');
  ok(obs.find(o => o.key === 'ratio20').hit === true, '量能 0.46 倍 < 1.0 → 量能位命中');
  ok(obs.find(o => o.key === 'source').hit === false, '主力为东财自动取数 → 来源位不命中');
  ok(obs.find(o => o.key === 'finalize').hit === false, '已定稿 → 定稿位不命中');
  // [第68条 20261214d] 观测位配色分档：veto＝命中即独立构成生效否决；warn＝敏感区提示，单独不构成否决。
  ok(obs.every(o => o.level === 'veto' || o.level === 'warn'), '观测位 4 个全部带 level（veto/warn）');
  ok(obs.find(o => o.key === 'changePct').level === 'veto' && obs.find(o => o.key === 'source').level === 'veto',
    '当日涨跌 / 主力来源 → veto（命中即独立生效否决）');
  ok(obs.find(o => o.key === 'ratio20').level === 'warn' && obs.find(o => o.key === 'finalize').level === 'warn',
    '量能倍数 / 当日定稿 → warn（敏感区提示，单独不构成否决）');
}

console.log('\n=== A8 前端静态断言 ===');
{
  const app = read('public/js/app.js');
  const cc = read('public/js/capitalCharts.js');

  ok(!/看多计分/.test(app) && !/看空计分/.test(app), '「看多计分 N / 看空计分 M」两枚胶囊已删');
  ok(!/mfiNoteHtml/.test(app), '结论卡内的 MFI 两句长文已移除（改挂 MFI 瓦片悬停）');
  ok(/ve-three-stage/.test(app), '三段账容器在位');
  ok(/ve-veto-note/.test(app), '前置否决小字条在位');
  ok(/ve-digest-grid/.test(app), '加权计分网格在位');
  ok(/digestLine/.test(app), '提炼句在位');

  ok(/const MFI_HINT = /.test(cc), 'MFI 长文以常量 MFI_HINT 承载（文本零改写）');
  ok(/hint: MFI_HINT/.test(cc), 'MFI 瓦片挂了 hint');
  ok(/title="\$\{i\.hint\.replace/.test(cc), '瓦片模板把 hint 渲染成 title 并转义双引号');
  ok(/function buildDigestItems\(digest\)/.test(cc), 'buildDigestItems 已新增');
  ok(/digestItems,/.test(cc) && /observations|threeStage:/.test(cc), 'verdict 已透传聚合层字段');

  // [第68条 20261214d] 网格 MFI 格悬停 = MFI_HINT 全文；旧「详见 MFI 卡悬停」套娃句全仓不得残留
  ok(/it\.key === 'mfi' \? MFI_HINT/.test(cc), '网格 MFI 格悬停取 MFI_HINT 全文（与瓦片同源，零改写）');
  ok(cc.includes('该扣分而不是加分') && cc.includes('该加分'), 'MFI_HINT 内两句用户原话逐字仍在');
  ok(!read('lib/capitalDigest.js').includes('详见 MFI 卡悬停'), '后端旧「详见 MFI 卡悬停」套娃句已删');
  ok(!cc.includes('详见 MFI 卡悬停'), '前端无「详见 MFI 卡悬停」残留');

  // [第68条 20261214d] 网格悬停改 data-tip 自定义浮层；「资金行为」格内截断短语
  ok(/data-tip="\$\{esc\(tip\)\}"/.test(app), '网格改 data-tip（不再用原生 title）');
  ok(/it\.key === 'behavior' && full\.length > VE_RAW_MAX/.test(app), '「资金行为」格按 VE_RAW_MAX（12 字）截断');
  ok(/const VE_RAW_MAX = 12;/.test(app), '截断阈值常量为 12 字');
  ok(/function initVeTip\(\)/.test(app) && /className = 've-tip'/.test(app), '自定义悬停浮层 initVeTip 已实现并挂 .ve-tip');
  ok(/pointer-events: none;/.test(read('public/css/style.css')) && /\.ve-tip\s*\{/.test(read('public/css/style.css')),
    '.ve-tip 浮层样式在位且 pointer-events:none（不遮挡相邻格）');
  ok(/\.ve-veto-item\.is-veto\s*\{/.test(read('public/css/style.css'))
    && /\.ve-veto-item\.is-warn\s*\{/.test(read('public/css/style.css')), '观测位两档色 is-veto / is-warn 已定义');
  ok(/o\.level === 'veto' \? ' is-veto' : ' is-warn'/.test(app), '前端按后端 level 上色，不再自行判定');

  // 网格必须 11 格：由后端 items 决定，前端不得写死 5 键白名单
  const dg = D.buildDigest(ALL_BULL);
  ok(dg.items.length === 11, `后端 items 11 格（实际 ${dg.items.length}）`);
  ok(!/BREAKDOWN_KEYS/.test(cc.slice(cc.indexOf('function buildDigestItems'), cc.indexOf('function buildDigestItems') + 800)),
    'buildDigestItems 不复用旧的 5 键白名单');

  // CSS 三类新样式齐备
  const css = read('public/css/style.css');
  ok(/\.ve-three-stage\s*\{/.test(css) && /\.ve-veto-note\s*\{/.test(css) && /\.ve-digest-grid\s*\{/.test(css),
    '三段账 / 否决条 / 网格三组 CSS 已定义');

  // 版本锚点
  const hr = read('routes/healthRoutes.js');
  ok(/APP_VERSION = '20261219r'/.test(hr), 'healthRoutes APP_VERSION 已升 20261219r');
  ok(!/20261211k/.test(read('public/index.html')), 'index.html 资源戳已同步 20261214d（无残留旧戳）');
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
