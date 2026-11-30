/**
 * lib/metricAnalysis.js — 「指标分析」确定性引擎（20260919a）
 *
 * 替代原「分析师评级」模块。对个股页左侧「关键财务指标」做确定性五维对比：
 *   ① 同比（去年同期同报告期）② 环比（较上一披露期，累计口径标注）
 *   ③ 行业均值对比 ④ 历史百分位对比 ⑤ 边际变化（趋势/加速·减速）
 * 并给出「判定依据」——20261103d 起按「五维多数决」出总体判定（可用维度≥2 时多数方向为准，
 * 与 evaluateSignals 信号冲突时显式标注并以多数决为准），左卡徽标/顶栏着色同步消费同一 judgment。
 *
 * 设计原则（承接 stock-analyzer 铁律）：
 *   - 全部为确定性代码计算，不做任何 LLM 估算；
 *   - 缺数据的维度如实标注「不可得」，绝不编造数值；
 *   - 五维取数与左侧「关键财务指标」卡、深度分析同数据源（quote.fundamentals / zyzbHistory / comparison）。
 *
 * ★ 20260923l 三项修复（用户反馈「左卡与右卡顺序不对应 + 右卡漏扣非净利润」）：
 *   1) **单一权威顺序**：新增 `METRIC_ORDER`，与左卡「关键财务指标」(`public/js/app.js` 的 rows 数组)
 *      逐项对齐（估值前置）。前端 `renderMetricAnalysis` 只按数组顺序渲染、不排序，
 *      所以**改这里的顺序就等于同时改两边**——以后两卡顺序必须由本常量唯一决定。
 *      ⚠️ 改 `METRIC_ORDER` 时**必须同步改** `public/js/app.js` 的 `rows` 数组（现为 15 项字面量 + 条件插入、顺序一致），
 *         否则两卡再次错位；这属展示结构变化 → 需手动升 `LAYOUT_VERSION` 强制重算当日判断缓存。
 *   2) **修「扣非净利润增长」死代码**：旧代码读 `f.deductedProfitGrowth`（= quote.fundamentals），
 *      但该字段唯一生产点是 lib/fundamentalScore.js 的 `result.metrics.deductedProfitGrowth`
 *      （= `m` / fundamental.metrics），导致恒为 undefined、该项**对所有股票都永不渲染**。
 *      现统一走 `val()` 双源取值，并**无条件构建**（两卡项数保持一致）。
 *   3) **补 PEG**：左卡有 PEG、右卡原先完全没有 → 补上第 14 项，使两卡一一对应。
 *      当前数据源未提供 PEG 字段 → 如实标注不可得，不做估算。
 *   4) **统一 0 与 `--` 的口径**：生产端（stockData.js:1319-1332 / analysis.js:741 /
 *      fundamentalScore.js:290,312）用 `|| 0` 兜底，使「取不到」与「真实 0」不可区分。
 *      对 `ZERO_AS_MISSING` 列出的比率类字段，0 一律判为「数据缺失」→ 显示 `--`、维度标不可得
 *      （此前右卡对券商毛利率会输出无依据的「0.0%」，而左卡显示 `--`，两卡自相矛盾）。
 *   5) **统一小数位（20260923n）**：右卡原为「估值 2 位、其余 1 位」的混合精度，左卡整表统一 2 位
 *      → 同一指标两卡读数看着不同（如左卡 `123.28%` vs 右卡 `123.3%`）。现右卡所有百分比/增速/倍数
 *      一律 `toFixed(2)`，与左卡逐项一致。⚠️ 改精度时左卡（public/js/app.js rows）与本文 `valueText`/
 *      维度文案要同步；左卡 `行业均值` 亦为 2 位（app.js 的 `Number(ind[...]).toFixed(2)`）。
 */
'use strict';

const { getGrowthCaliber, growthCaliberLabel, orderedYoYFields } = require('./growthCaliber'); // 20261104b 增长口径一键切换
const financeHistory = require('./financeHistory'); // [任务卡 #062] 月末快照同比/环比（仅财报不披露的滚动指标）

// ===== 单一权威顺序（20260923l；20261029a 扩至 16 项；20261117a #018 商誉扩至 17 项）=====
// ⚠️ 必须与左卡「关键财务指标」(`public/js/app.js` 的 rows 数组) 完全一致、同序。
// 估值 → 盈利 → 成长（+ 营运利润/NBV 20261029a）→ 偿债/现金流，与用户熟悉的左卡阅读顺序一致。
const METRIC_ORDER = [
  'pe', 'pb', 'ps', 'peg',
  'roe', 'grossMargin', 'netMargin',
  'growth', 'profitGrowth', 'dedProfitGrowth', 'opProfit', 'nbv',
  'debt', 'currentRatio', 'div', 'ocf',
  'goodwill', // 20261117a #018：商誉固定最下方，与左卡新增行同序
];

// ===== 0 值哨兵（20260923l）=====
// 生产端以 `|| 0` / `!= null ? x : 0` 兜底 → 0 既可能是「真实值」也可能是「取不到」。
// 下列字段的 0 在实务上**不是可信数值**（估值 PE/PB/PS 为 0 不可能、券商/银行无毛利率概念、
// 0% 增长、0 负债率、0 流动比率、0 股息率）→ 统一判为「数据缺失」：显示 `--` 且五维标不可得，
// 绝不把兜底 0 当数据展示（项目铁律：缺数据如实标注「不可得」，绝不编造数值）。
// ⚠️ 已核实这些字段的生产端都会用 0 兜底：stockData.js:1319-1332（roe/grossMargin/netMargin/
//    revenueYoy/profitYoy/debtToEquity/currentRatio）、analysis.js:741,767,795、
//    fundamentalScore.js:290,312,313 —— 故 0 与「真实 0」不可区分，按缺失处理更诚实。
// ⚠️ 左卡（public/js/app.js 的 rows）对这些字段同样用「真值判定」（0 → `--`），两边口径一致；
//    改本集合时**必须同步改左卡对应行的判定写法**，否则两卡又会不一致。
const ZERO_AS_MISSING = new Set([
  'pe', 'pb', 'ps',
  'roe', 'grossMargin', 'netMargin',
  'growth', 'profitGrowth', 'dedProfitGrowth',
  'debt', 'currentRatio', 'div', 'ocf', 'peg',
]);

// 是否属于「兜底 0」哨兵
function isSentinel(v, key) {
  return v === 0 && ZERO_AS_MISSING.has(key);
}
// 归一：缺失 / 非数值 / 兜底 0 → null
function norm(v, key) {
  const n = (typeof v === 'number') ? v : parseFloat(v);
  if (!isFinite(n)) return null;
  return isSentinel(n, key) ? null : n;
}

function toNum(v) {
  const n = parseFloat(v);
  return isNaN(n) ? null : n;
}

// 同比：取最新披露期 vs 去年同期同一报告期（REPORT_DATE 年份-1 精确匹配，避免跨期误比）。
// 20261102a（用户指令：增长指标优先最新单季口径）：fields 支持数组（逐行按序取首个非空值）——
// 增长类优先 DJD_*_YOY（东财主要指标自带单季同比），缺失回退累计口径 *_TZ；比率/水平类仍传单一字段。
function samePeriodPair(zy, fields) {
  const fl = Array.isArray(fields) ? fields : [fields];
  const pickV = (row) => { if (!row) return null; for (const k of fl) { const n = toNum(row[k]); if (n != null) return n; } return null; };
  if (!Array.isArray(zy) || !zy.length) return { cur: null, prev: null };
  const latest = zy[0];
  const ld = String(latest.REPORT_DATE || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}/.test(ld)) return { cur: pickV(latest), prev: null };
  const tgt = (parseInt(ld.slice(0, 4), 10) - 1) + ld.slice(4);
  const prev = zy.find(x => String(x.REPORT_DATE || '').slice(0, 10) === tgt);
  return { cur: pickV(latest), prev: prev != null ? pickV(prev) : null };
}

// 环比：取最新披露期 vs 上一相邻披露期（zyzbHistory 降序，zy[0] vs zy[1]）
function consecutivePair(zy, field) {
  if (!Array.isArray(zy) || zy.length < 2) return { cur: null, prev: null };
  return { cur: toNum(zy[0][field]), prev: toNum(zy[1][field]) };
}

// 方向信号：delta 在「有利方向」上为 bull，相反为 bear，近零为 neutral
function deltaSignal(delta, higherBetter) {
  if (delta == null) return null;
  if (Math.abs(delta) < 0.05) return 'neutral';
  return (delta > 0) === higherBetter ? 'bull' : 'bear';
}

// 维度：缺失
function na(text) { return { available: false, text: text || '不可得', signal: null }; }
// 维度：可用
function ok(text, signal) { return { available: true, text, signal: signal || null }; }

// ===== 五维多数决（20261103d，用户指令：五维中多数方向 = 指标总体判定）=====
// 规则：统计 dims 中 available 且带 signal 的维度票数（利好/利空/中性）；
//   利空票 > 利好票 → 利空；利好票 > 利空票 → 利好；持平 → 中性；
//   可用维度 < 2 时数据不足以投票 → 沿用原判定（fallback，即 evaluateSignals 信号）。
// 与原判定冲突时显式标注「已按多数决为准」并保留原判定依据——绝不静默改判。
// ===== 五维多数决 v2：水平锚定（20261104a，用户指令：便宜股/稳健指标因历史百分位口径被误判为利空）=====
// v1（20261103d）两处缺陷（六只自选股实测）：
//   ① 「水平判定」（绝对水平好坏，来自 evaluateSignals）不参与投票，而变化维度
//      （同比/环比/历史百分位/边际）最多 4 票且高度同源（均来自同一历史序列的近期变化），
//      绝对水平健康但边际走弱的稳健指标被变化票洪流覆盖成利空——
//      实测：圣湘负债率 26.4%（稳健）被判利空、万润 29.4% 同、海天/万润/圣湘流动比率
//      2.2~4.5（偿债能力强）被判利空、圣湘毛利率 72.3% / 海天净利率 23.8% 同理；
//   ② 计票忽略中性票数（bear 1 票可压 neutral 2 票直接判 bear）。
// v2 规则（全部确定性，代码执行）：
//   1) 水平票 lv = 原判定 signal，参与计票（水平是锚，回答「绝对好坏」）；
//   2) 变化维度（yoy/qoq/pct/marginal）信号与 lv 相反 → 降级为 neutral（水平锚定：
//      「绝对水平健康但边际走弱」不投利空票，反之亦然），降级数在 reason 显式标注；
//      industry 是横向水平对比（非变化维度）不降级；
//   3) 成长类指标（CHANGE_INHERENT_KEYS：指标值本身就是变化量，如营收增速 %）不锚定，
//      20261103d「三项利空维度 → 总体利空」规则对成长类原样保留；
//   4) 计票后：neutral 需严格多于方向票最大者才单独定中性；否则方向票多者胜；
//      方向票平票 → 以 lv 兜底（lv 不可得 → neutral）；
//   5) 可用票（含 lv）<2 → 沿用原判定不投票；
//   6) 与原判定不一致时 reason 显式标注并保留原判定依据（绝不静默改判）。
const VOTE_CHANGE_DIMS = ['yoy', 'qoq', 'pct', 'marginal'];
const CHANGE_INHERENT_KEYS = new Set(['growth', 'profitGrowth', 'dedProfitGrowth', 'opProfit']);
function dimsVote(dims, fallback, opts) {
  const d = dims || {};
  const fb = fallback || { signal: 'neutral', reason: '数据不足，无法判定' };
  const lv = fb.signal || 'neutral';
  const anchorOn = !(opts && opts.anchorChange === false);
  let bull = 0, bear = 0, neutral = 0, anchored = 0;
  // 水平票入局
  if (lv === 'bull') bull++; else if (lv === 'bear') bear++; else neutral++;
  for (const k of ['yoy', 'qoq', 'industry', 'pct', 'marginal']) {
    const dim = d[k];
    if (!dim || !dim.available || !dim.signal) continue;
    let sig = dim.signal;
    // 水平锚定：变化维度与水平信号方向相反 → 降级为中性票
    if (anchorOn && sig !== 'neutral' && sig !== lv && lv !== 'neutral' && VOTE_CHANGE_DIMS.indexOf(k) >= 0) {
      sig = 'neutral'; anchored++;
    }
    if (sig === 'bull') bull++;
    else if (sig === 'bear') bear++;
    else neutral++;
  }
  const votes = bull + bear + neutral;
  if (votes < 2) return { judgment: fb, conflict: false, votes: null };
  const max3 = Math.max(bull, bear, neutral);
  let signal;
  if (neutral === max3 && neutral > bull && neutral > bear) signal = 'neutral';
  else if (bull > bear) signal = 'bull';
  else if (bear > bull) signal = 'bear';
  else signal = lv; // 方向票平票 → 水平锚兜底
  if (signal === lv) {
    if (!anchored) return { judgment: fb, conflict: false, votes: { bull, bear, neutral, anchored } };
    return { judgment: { signal, reason: `${fb.reason || '—'}（${anchored} 项变化维度与水平锚相反，不改变方向判定）` }, conflict: false, votes: { bull, bear, neutral, anchored } };
  }
  const label = { bull: '利好', bear: '利空', neutral: '中性' };
  const anchorNote = anchored ? `，其中 ${anchored} 项变化维度与水平锚相反已降级中性` : '';
  const reason = `五维多数决·水平锚定（${bull}利好/${bear}利空/${neutral}中性${anchorNote}）判为${label[signal]}，与信号判定（${label[lv]}）不一致——已按多数决为准。原判定依据：${fb.reason || '—'}`;
  return { judgment: { signal, reason }, conflict: true, votes: { bull, bear, neutral, anchored } };
}

// ===== 单季值差分（20261103d，用户指令：环比无法从财报直接获得时，用季报累计值本机计算并标注）=====
// zyzbHistory 的绝对额字段（TOTALOPERATEREVE / PARENTNETPROFIT / KCFJCXSYJLR，元）为**累计口径**。
// 单季 = 本期累计 − 上期累计（同一年度内相邻报告期；Q1 单季 = 累计本身；Q4 单季 = FY − 9M）。
// 返回按报告期降序的 [{ date, sq }]，sq=null 表示该期缺上期累计无法差分。
function sqSeries(zy, field) {
  if (!Array.isArray(zy) || !zy.length) return [];
  const rows = [];
  for (const r of zy) {
    const date = String(r.REPORT_DATE || '').slice(0, 10);
    const cum = toNum(r[field]);
    if (/^\d{4}-\d{2}-\d{2}/.test(date) && cum != null) rows.push({ date, cum });
  }
  const byYear = {};
  for (const r of rows) {
    const y = r.date.slice(0, 4);
    (byYear[y] = byYear[y] || []).push(r);
  }
  const out = [];
  for (const y of Object.keys(byYear)) {
    const chain = byYear[y].slice().sort((a, b) => a.date.localeCompare(b.date));
    for (let i = 0; i < chain.length; i++) {
      const cur = chain[i];
      const isQ1 = cur.date.slice(5, 7) === '03';
      const prevCum = i > 0 ? chain[i - 1].cum : null;
      const sq = isQ1 ? cur.cum : (prevCum != null ? cur.cum - prevCum : null);
      out.push({ date: cur.date, sq });
    }
  }
  out.sort((a, b) => b.date.localeCompare(a.date));
  return out;
}

// 成长类指标的环比维度（20261103d）：增长率本身为同比口径，但「单季绝对额环比增速」
// 可由季报累计值差分**本机计算**（非财报直供，标注「本机计算」）；跨年相邻季含季节性，如实提示。
function sqQoqDim(zy, cumField) {
  const s = sqSeries(zy, cumField).filter(x => x.sq != null);
  if (s.length < 2) return na('不可得（累计值不足两期，无法差分单季）');
  const cur = s[0], prev = s[1];
  if (prev.sq === 0) return na('不可得（上季单季为 0，环比不可比）');
  const pct = (cur.sq - prev.sq) / Math.abs(prev.sq) * 100;
  const sig = pct > 0.5 ? 'bull' : pct < -0.5 ? 'bear' : 'neutral';
  const crossYear = cur.date.slice(0, 4) !== prev.date.slice(0, 4);
  const yi = (v) => (v / 1e8).toFixed(2) + '亿';
  return ok(`单季环比 ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%（${cur.date} 单季 ${yi(cur.sq)} vs ${prev.date} 单季 ${yi(prev.sq)}；季报累计值差分·本机计算${crossYear ? '·跨年相邻季含季节性' : ''}）`, sig);
}

// 同比维度（水平型指标：ROE/毛利率/净利率/负债率/流动比率/股息率）
// 20261029i 格式统一（用户指令）：全部对齐图二「本报告期 X（去年同期 Y，边际 ±Z）」三段式；
// 百分比口径的差值单位用 pp（避免「-4.54%」与增长率%混淆），非百分比口径（如流动比率）用原单位。
function yoyDim(cur, prev, higherBetter, unit) {
  if (cur == null) return na('不可得');
  const du = (unit === '%') ? 'pp' : unit;
  if (prev == null) return ok(`本报告期 ${cur.toFixed(2)}${unit}（缺去年同期对比）`, null);
  const delta = cur - prev;
  const sig = deltaSignal(delta, higherBetter);
  const dir = delta >= 0 ? '+' : '';
  return ok(`本报告期 ${cur.toFixed(2)}${unit}（去年同期 ${prev.toFixed(2)}${unit}，边际 ${dir}${delta.toFixed(2)}${du}）`, sig);
}

// 环比维度（较上一披露期，累计口径标注）
function qoqDim(cur, prev, higherBetter, unit) {
  if (cur == null) return na('不可得');
  if (prev == null) return ok(`${cur.toFixed(2)}${unit}（缺上一披露期，无法比较）`, null);
  const delta = cur - prev;
  const sig = deltaSignal(delta, higherBetter);
  const dir = delta >= 0 ? '+' : '';
  const du = (unit === '%') ? 'pp' : unit;
  // ★ 20261029i 修复：旧文案硬编码「%」→ 流动比率（unit=''）被显示成「4.54% vs 4.88%」（单位错误）
  return ok(`环比(较上一披露期·累计口径) ${dir}${delta.toFixed(2)}${du}（${cur.toFixed(2)}${unit} vs ${prev.toFixed(2)}${unit}）`, sig);
}

// 行业均值维度
function industryDim(cur, indVal, higherBetter, unit) {
  if (indVal == null || cur == null) return na('不可得（无行业均值）');
  const ratio = cur / indVal;
  let sig;
  if (higherBetter) sig = ratio >= 1.1 ? 'bull' : ratio <= 0.9 ? 'bear' : 'neutral';
  else sig = ratio <= 0.9 ? 'bull' : ratio >= 1.1 ? 'bear' : 'neutral';
  const relTxt = ratio >= 1 ? `高 ${ratio.toFixed(2)}×` : `低 ${(1 / ratio).toFixed(2)}×`;
  return ok(`行业均值 ${indVal.toFixed(2)}${unit}，相对${relTxt}`, sig);
}

// 历史百分位维度
function pctDim(p, higherBetter) {
  if (p == null) return na('不可得');
  let sig;
  if (higherBetter) sig = p >= 80 ? 'bull' : p <= 20 ? 'bear' : 'neutral';
  else sig = p <= 20 ? 'bull' : p >= 80 ? 'bear' : 'neutral';
  return ok(`处自身历史 ${p}% 分位`, sig);
}

// 边际变化维度（水平型：综合同比+环比方向）
function marginalLevelDim(yoy, qoq) {
  const ys = yoy.signal, qs = qoq.signal;
  if (ys == null && qs == null) return na('不可得');
  if (ys === 'bull' && qs === 'bull') return ok('同比/环比同步改善，趋势向上', 'bull');
  if (ys === 'bear' && qs === 'bear') return ok('同比/环比同步走弱，趋势向下', 'bear');
  if (ys === 'bull' && qs !== 'bull') return ok('同比改善，但近期环比未同步走强，持续性待观察', 'neutral');
  if (ys === 'bear' && qs === 'bull') return ok('同比仍弱，但环比已转正，边际企稳', 'neutral');
  if (ys === 'neutral' && qs === 'bull') return ok('同比持平、环比改善', 'neutral');
  if (ys === 'neutral' && qs === 'bear') return ok('同比持平、环比走弱', 'neutral');
  return ok('趋势平稳', 'neutral');
}

// ===== 20261130a（03-指标体检）：每股类指标的四维真算 =====
// 背景：每股经营现金流的五个维度曾一行写死为 na()，从未参与计算（lib/metricAnalysis.js 原 :603-612）。
// 本轮把数据层补齐，并纠正「净额 ÷ 当前股本」反推每股的口径缺陷（改取东财 MGJYXJJE 多期字段）。

// 增长率维度（百分比口径）。每股类指标的 yoy/qoq 用增长率而不是差值：
// 差值与增长率在业务上是两种说法（0.55 vs 1.09 差 -0.54 元，与 -49.79% 不等价），
// 与网页版对照时不写百分比就无法核。基数为 0 或负时降级，不算出误导性的百分比。
function growthPctDim(cur, prev, higherBetter, label) {
  if (cur == null) return na('不可得');
  if (prev == null) return ok(`${cur.toFixed(2)}（缺基数，无法算${label}）`, null);
  if (prev <= 0) return ok(`${cur.toFixed(2)}（基数为 ${prev.toFixed(2)}，增长率无意义）`, null);
  const p = (cur / prev - 1) * 100;
  const dir = p >= 0 ? '+' : '';
  return ok(`${label} ${dir}${p.toFixed(2)}%（${cur.toFixed(2)} vs ${prev.toFixed(2)}）`, deltaSignal(p, higherBetter));
}

// 单季差分维度：本期累计 − 上期累计。
// 为什么本机算：东财不给「单季每股」字段，但累计值相减即单季（与「净额相减 ÷ 股本」不同，
// 这里两个累计值各用各自报告期的股本，不会因股本变动而偏）。必须标「单季」，
// 否则会被读成累计值——网页版 AI 正是把累计差说成单季降，才得出「Q3 骤降」的误导结论。
function singleQDiffDim(curRow, prevRow, higherBetter, unit) {
  if (!curRow || curRow.v == null) return na('不可得（无本期累计值）');
  if (!prevRow || prevRow.v == null) return ok(`${curRow.v.toFixed(2)}${unit}（缺上一披露期，无法差分单季）`, null);
  const sq = curRow.v - prevRow.v;
  const sig = deltaSignal(sq, higherBetter);
  const sign = sq >= 0 ? '+' : '';
  const crossYear = curRow.date.slice(0, 4) !== prevRow.date.slice(0, 4);
  return ok(
    `单季 ${sign}${sq.toFixed(2)}${unit}（${curRow.date} 累计 ${curRow.v.toFixed(2)} − ${prevRow.date} 累计 ${prevRow.v.toFixed(2)}；本机计算·单季${crossYear ? '·跨年含季节性' : ''}）`,
    sig,
  );
}

// 序列历史百分位：当前值在本序列中的分位。样本 < minN 期一律降级——
// 不许拿 4 个数冒充分位（方案「排不掉的风险」第 3 条）。
function pctFromSeries(rows, cur, higherBetter, minN) {
  if (cur == null) return na('不可得');
  const list = Array.isArray(rows) ? rows.filter((r) => r && r.v != null) : [];
  const need = minN || 8;
  if (list.length < need) return na(`样本不足（仅 ${list.length} 期，需 ${need} 期）`);
  const below = list.filter((r) => r.v <= cur).length;
  return pctDim(Math.round((below / list.length) * 100), higherBetter);
}

// 行业均值三态（R5）：禁止笼统「不可得（无行业均值）」，必须说清缺的是哪一环。
//   hasPipeline=false → 未接入（本指标暂无行业均值管线）
//   有管线但无行业归属 → 无板块归属
//   有归属但样本不足 → 板块样本不足（N 家）
function industryTriState(indVal, cur, higherBetter, unit, ctx) {
  const c = ctx || {};
  if (indVal != null && cur != null) return industryDim(cur, indVal, higherBetter, unit);
  if (!c.hasPipeline) return na('未接入（本指标暂无行业均值管线）');
  if (!c.sector) return na('无板块归属（未匹配到申万行业）');
  return na(`板块样本不足（${c.sector} 仅 ${c.sampleCount || 0} 家）`);
}

/**
 * 构建指标分析
 * @param {object} quote 行情对象（含 .fundamentals）
 * @param {object} comparison buildFundamentalComparison 结果（含 .percentiles / .industryAvg）
 * @param {object} companyType 公司类型（含 .isFinancial）
 * @param {Array} signals evaluateSignals 输出 signal 数组（提供权威判定依据）
 * @param {object} fundamental fundamentalAnalysis 结果（含 .metrics，与左侧「关键财务指标」卡同源）
 * @param {object|null} opProfit 20261029a：fetchOpProfitSnippet 结果（{cur,prev,yoyPct}），null=取不到→整行不渲染
 * @param {object|null} insuranceNBV 20261029a：latestNbvSnapshot 结果（仅保险股非 null）
 * @param {object|null} goodwill 20261117a #018：最新一期商誉快照（null=不渲染；available=false=渲染不可得）
 */
function buildMetricAnalysis(quote, comparison, companyType, signals, fundamental, opProfit, insuranceNBV, goodwill) {
  const f = (quote && quote.fundamentals) || {};
  const m = (fundamental && fundamental.metrics) || {};
  // [任务卡 #062] 历史快照按个股代码 + 行情真实数据日读取；缺 asOf 时不读库，绝不用运行日冒充数据日。
  const histSymbol = String((quote && (quote.symbol || quote.code)) || '').replace(/^(sh|sz|bj)/i, '').slice(0, 6);
  const histAsOf = String((quote && quote.date) || f.date || '').slice(0, 10);
  const comp = comparison || {};
  const pct = comp.percentiles || {};
  const ind = comp.industryAvg || {};
  const zyzb = Array.isArray(f.zyzbHistory) ? f.zyzbHistory : [];
  const isFinancial = !!(companyType && companyType.isFinancial);

  // 双源取值（20260923l 修正）：quote.fundamentals（f）优先 → fundamental.metrics（m，与左卡同源）兜底。
  // `key` 为上表所用的指标键，用于识别「兜底 0」哨兵并**穿透到另一源**继续找真实值，
  // 避免 f 里的哨兵 0 把 m 里的真实值挡住（旧版 val 只看 `!= null`，0 会被误当有效值）。
  const val = (fk, mk, key) => {
    const k = key || fk;
    const a = f[fk];
    if (a != null && !isSentinel(a, k)) return a;
    const b = m[mk];
    if (b != null && !isSentinel(b, k)) return b;
    return null;
  };

  const sigMap = {};
  (Array.isArray(signals) ? signals : []).forEach(s => { sigMap[s.key] = s; });

  // 收集容器：先按 key 收，最后按 METRIC_ORDER 统一输出（保证两卡顺序一致，且与 push 先后解耦）
  const collected = new Map();
  const metrics = { push: (mm) => { if (mm && mm.key) collected.set(mm.key, mm); } };

  // —— 估值指标（lowerBetter = false：估值越低越好）——
  const buildVal = (key, label, cur, indKey, pctKey) => {
    const c = norm(cur, key);
    const curText = c != null ? c.toFixed(2) : '--';
    // [任务卡 #062] PE/PS(TTM) 是「财报不披露、免费平台不保历史」的滚动值 → 同比/环比读月末快照。
    // 2026-11-30 用户裁决 B：PS(TTM) 与 PE(TTM) 同为「每日市值 ÷ 滚动 12 个月财务数」，同口径纳入。
    // PB 仍沿用原口径（不在本地历史白名单），不被本改动波及。
    // PS 本地兜底（总市值÷营业收入）不是 TTM，禁止与月末 PS(TTM) 快照混算。
    const histKey = key === 'pe' ? 'pe_ttm' : key === 'ps' ? 'ps_ttm' : null;
    const psTtm = key !== 'ps' || /PS_TTM/.test(String(f.psSource || ''));
    const hist = (histKey && psTtm && /^\d{6}$/.test(histSymbol) && histAsOf)
      ? financeHistory.dimsFor(histSymbol, histKey, c, histAsOf) : null;
    metrics.push({
      key, label, valueText: curText, unit: '×',
      dims: {
        yoy: hist ? hist.yoy : na('—（估值随行情每日变动，无同比口径）'),
        qoq: hist ? hist.qoq : na('—（随行情实时变动）'),
        industry: industryDim(c, ind[indKey], false, '×'),
        pct: pctDim(pct[pctKey], false),
        marginal: hist ? hist.marginal : na('—（随行情实时变动）'),
      },
      judgment: sigMap[key] || { signal: 'neutral', reason: '数据不足，无法判定' },
      note: hist ? '同比/环比/边际基于本地月末快照（as_of=真实交易日）；历史不足时明确标注期数，不估算。' : undefined,
    });
  };
  buildVal('pe', '市盈率(PE·TTM)', val('pe', 'pe', 'pe'), 'pe', 'pe');
  buildVal('pb', '市净率(PB)', val('pb', 'pb', 'pb'), 'pb', 'pb');
  // PS 标签与左卡保持一字不差：左卡在 psSource 含 'PS_TTM' 时显示「市销率(PS·TTM)」，否则「市销率(PS)」
  buildVal('ps', (f.psSource && String(f.psSource).indexOf('PS_TTM') >= 0) ? '市销率(PS·TTM)' : '市销率(PS)', val('ps', 'ps', 'ps'), 'ps', 'ps');
  // PEG（20260923l 新增）：左卡有此项、右卡原先缺失 → 补上以保持两卡一一对应。
  // ⚠️ 当前行情/财报数据源均未提供 PEG 字段（fundamentalScore 用 `num(f.peg) || 0` 兜底），
  //    按项目铁律「不做估算」→ 如实标注不可得，绝不输出推算值。
  {
    const c = norm(val('peg', 'peg', 'peg'), 'peg');
    // [任务卡 #062] PEG 已由 #061 接入东财估值，历史快照同样只在月末留档；不足期数如实提示。
    const hist = /^\d{6}$/.test(histSymbol) && histAsOf ? financeHistory.dimsFor(histSymbol, 'peg', c, histAsOf) : null;
    metrics.push({
      key: 'peg', label: 'PEG', valueText: (c != null && c > 0) ? c.toFixed(2) : '--', unit: '×',
      dims: {
        yoy: hist ? hist.yoy : na('不可得（数据源未提供 PEG）'),
        qoq: hist ? hist.qoq : na('不可得（数据源未提供 PEG）'),
        industry: industryTriState(null, null, true, '', { hasPipeline: false }),
        pct: na('不可得（无 PEG 历史序列）'),
        marginal: hist ? hist.marginal : na('不可得（数据源未提供 PEG）'),
      },
      judgment: sigMap.peg || { signal: 'neutral', reason: 'PEG 数据源未提供，本工具不做估算' },
      note: hist ? '同比/环比/边际基于本地月末快照（as_of=真实交易日）；行业均值/历史百分位仍不可得，不估算。' : undefined,
    });
  }

  // —— 水平型盈利能力/质量指标（higherBetter = true）——
  // ROE
  // ★ 20261104k：环比维度改为 TTM 同口径优先（roeTtmPrevQ，20261104k 新增），与毛利率/净利率同口径排查；
  //   roeTtmPrevQ 不可得时回退累计口径 ROEJQ（qoqDim 原范式）。
  {
    const cur = norm(val('roeTtm', 'roe', 'roe'), 'roe');
    const curText = cur != null ? cur.toFixed(2) + '%' : '--';
    const roePrevTtm = (typeof f.roeTtmPrev === 'number' && !isSentinel(f.roeTtmPrev, 'roe')) ? f.roeTtmPrev : null;
    const roePrevQ = (typeof f.roeTtmPrevQ === 'number' && !isSentinel(f.roeTtmPrevQ, 'roe')) ? f.roeTtmPrevQ : null;
    const yoy = (cur != null && roePrevTtm != null)
      ? (() => { const d = cur - roePrevTtm; return ok(`本报告期 ${cur.toFixed(2)}%（去年同期 ${roePrevTtm.toFixed(2)}%，边际 ${d >= 0 ? '+' : ''}${d.toFixed(2)}pp；TTM 同口径）`, deltaSignal(d, true)); })()
      : yoyDim(norm(samePeriodPair(zyzb, 'ROEJQ').cur, 'roe'), norm(samePeriodPair(zyzb, 'ROEJQ').prev, 'roe'), true, '%');
    const qoq = (cur != null && roePrevQ != null)
      ? (() => { const d = cur - roePrevQ; return ok(`近12个月环比 ${d >= 0 ? '+' : ''}${d.toFixed(2)}pp（${cur.toFixed(2)}% vs 上一报告期TTM ${roePrevQ.toFixed(2)}%；TTM 同口径）`, deltaSignal(d, true)); })()
      : qoqDim(norm(consecutivePair(zyzb, 'ROEJQ').cur, 'roe'), norm(consecutivePair(zyzb, 'ROEJQ').prev, 'roe'), true, '%');
    metrics.push({
      key: 'roe', label: 'ROE', valueText: curText, unit: '%',
      dims: { yoy, qoq, industry: industryDim(cur, ind.roe, true, '%'), pct: pctDim(pct.roe, true), marginal: marginalLevelDim(yoy, qoq) },
      judgment: sigMap.roe || { signal: 'neutral', reason: '数据不足，无法判定' },
    });
  }
  // 毛利率
  // ★ 20261104k（用户报障「左卡 TTM 37.78% vs 右卡同比 41.47% 口径不一致」）：同比/环比维度改为
  //   TTM 同口径优先（grossMarginTtmPrev / grossMarginTtmPrevQ，与左卡主值同一权威源 computeTtmMetrics），
  //   复刻 ROE roeTtmPrev 范式；TTM prev 不可得时回退报告期累计口径并保留 yoyDim/qoqDim 原标注。
  {
    const cur = norm(val('grossMarginTtm', 'grossMargin', 'grossMargin'), 'grossMargin');
    const curText = cur != null ? cur.toFixed(2) + '%' : '--';
    const gmPrevTtm = (typeof f.grossMarginTtmPrev === 'number' && !isSentinel(f.grossMarginTtmPrev, 'grossMargin')) ? f.grossMarginTtmPrev : null;
    const gmPrevQ = (typeof f.grossMarginTtmPrevQ === 'number' && !isSentinel(f.grossMarginTtmPrevQ, 'grossMargin')) ? f.grossMarginTtmPrevQ : null;
    const yoy = (cur != null && gmPrevTtm != null)
      ? (() => { const d = cur - gmPrevTtm; return ok(`本报告期 ${cur.toFixed(2)}%（去年同期TTM ${gmPrevTtm.toFixed(2)}%，边际 ${d >= 0 ? '+' : ''}${d.toFixed(2)}pp；TTM 同口径）`, deltaSignal(d, true)); })()
      : yoyDim(norm(samePeriodPair(zyzb, 'XSMLL').cur, 'grossMargin'), norm(samePeriodPair(zyzb, 'XSMLL').prev, 'grossMargin'), true, '%');
    const qoq = (cur != null && gmPrevQ != null)
      ? (() => { const d = cur - gmPrevQ; return ok(`近12个月环比 ${d >= 0 ? '+' : ''}${d.toFixed(2)}pp（${cur.toFixed(2)}% vs 上一报告期TTM ${gmPrevQ.toFixed(2)}%；TTM 同口径）`, deltaSignal(d, true)); })()
      : qoqDim(norm(consecutivePair(zyzb, 'XSMLL').cur, 'grossMargin'), norm(consecutivePair(zyzb, 'XSMLL').prev, 'grossMargin'), true, '%');
    metrics.push({
      key: 'grossMargin', label: '毛利率', valueText: curText, unit: '%',
      dims: { yoy, qoq, industry: industryTriState(null, null, true, '', { hasPipeline: false }), pct: pctDim(pct.grossMargin, true), marginal: marginalLevelDim(yoy, qoq) },
      judgment: sigMap.grossMargin || { signal: 'neutral', reason: '数据不足，无法判定' },
      note: '口径说明：本卡主值与同比/环比维度均为 TTM 滚动口径（近12个月毛利÷近12个月营收），与左卡数值完全一致；「去年同期/上一报告期」对比值同为 TTM 同口径滚动。仅行业均值/历史百分位维度如有差异见对应标注。',
    });
  }
  // 净利率（20261104k：与毛利率同口径排查——TTM 同口径优先，同上）
  {
    const cur = norm(val('netMarginTtm', 'netMargin', 'netMargin'), 'netMargin');
    const curText = cur != null ? cur.toFixed(2) + '%' : '--';
    const nmPrevTtm = (typeof f.netMarginTtmPrev === 'number' && !isSentinel(f.netMarginTtmPrev, 'netMargin')) ? f.netMarginTtmPrev : null;
    const nmPrevQ = (typeof f.netMarginTtmPrevQ === 'number' && !isSentinel(f.netMarginTtmPrevQ, 'netMargin')) ? f.netMarginTtmPrevQ : null;
    const yoy = (cur != null && nmPrevTtm != null)
      ? (() => { const d = cur - nmPrevTtm; return ok(`本报告期 ${cur.toFixed(2)}%（去年同期TTM ${nmPrevTtm.toFixed(2)}%，边际 ${d >= 0 ? '+' : ''}${d.toFixed(2)}pp；TTM 同口径）`, deltaSignal(d, true)); })()
      : yoyDim(norm(samePeriodPair(zyzb, 'XSJLL').cur, 'netMargin'), norm(samePeriodPair(zyzb, 'XSJLL').prev, 'netMargin'), true, '%');
    const qoq = (cur != null && nmPrevQ != null)
      ? (() => { const d = cur - nmPrevQ; return ok(`近12个月环比 ${d >= 0 ? '+' : ''}${d.toFixed(2)}pp（${cur.toFixed(2)}% vs 上一报告期TTM ${nmPrevQ.toFixed(2)}%；TTM 同口径）`, deltaSignal(d, true)); })()
      : qoqDim(norm(consecutivePair(zyzb, 'XSJLL').cur, 'netMargin'), norm(consecutivePair(zyzb, 'XSJLL').prev, 'netMargin'), true, '%');
    metrics.push({
      key: 'netMargin', label: '净利率', valueText: curText, unit: '%',
      dims: { yoy, qoq, industry: industryTriState(null, null, true, '', { hasPipeline: false }), pct: pctDim(pct.netMargin, true), marginal: marginalLevelDim(yoy, qoq) },
      judgment: sigMap.netMargin || { signal: 'neutral', reason: '数据不足，无法判定' },
      note: '口径说明：本卡主值与同比/环比维度均为 TTM 滚动口径（近12个月净利÷近12个月营收），与左卡数值完全一致；「去年同期/上一报告期」对比值同为 TTM 同口径滚动。仅行业均值/历史百分位维度如有差异见对应标注。',
    });
  }

  // —— 成长指标（值本身为同比 %）——
  // 20261103d：新增 cumField 参数（累计绝对额字段）——环比维度改为「单季绝对额环比增速」
  // （季报累计值差分·本机计算，替代原「环比不适用」占位；用户指令：环比无法直供时本机计算并标注）。
  const buildGrowth = (key, label, cur, pctKey, field, cumField) => {
    // 20261104b（用户指令：单季/累计一键切换）：同比取数字段按口径重排；主值也随口径取数
    // （zyzb 序列口径值优先，快照 f.revenueYoy/profitYoy（DJD 优先落库）兜底），与左卡/信号判定同口径。
    const of = orderedYoYFields(field);
    const calTx = growthCaliberLabel();
    const pair = samePeriodPair(zyzb, of);
    const c = (pair.cur != null) ? norm(pair.cur, key) : norm(cur, key);
    const curText = c != null ? c.toFixed(2) + '%' : '--';
    const prev = norm(pair.prev, key);
    let yoy, marginal;
    if (c == null) { yoy = na('不可得'); marginal = na('不可得'); }
    else if (prev == null) {
      yoy = ok(`本报告期(${calTx}) ${c.toFixed(2)}%（缺去年同期对比）`, c > 0 ? 'bull' : c < 0 ? 'bear' : 'neutral');
      marginal = ok(c > 0 ? '正增长' : '负增长', c > 0 ? 'bull' : 'bear');
    } else {
      const dpp = c - prev;
      const sig = dpp > 0.5 ? 'bull' : dpp < -0.5 ? 'bear' : 'neutral';
      yoy = ok(`本报告期(${calTx}) ${c.toFixed(2)}%（去年同期 ${prev.toFixed(2)}%，边际 ${dpp >= 0 ? '+' : ''}${dpp.toFixed(2)}pp）`, sig);
      marginal = ok(`增速同比${dpp > 0 ? '加速' : '放缓'} ${Math.abs(dpp).toFixed(2)}pp`, sig);
    }
    metrics.push({
      key, label, valueText: curText, unit: '%',
      dims: { yoy, qoq: cumField ? sqQoqDim(zyzb, cumField) : na('不可得（无累计值字段，无法差分单季）'), industry: industryTriState(null, null, true, '', { hasPipeline: false }), pct: pctKey ? pctDim(pct[pctKey], true) : na('不可得（无增速历史百分位）'), marginal },
      judgment: sigMap[key] || { signal: 'neutral', reason: '数据不足，无法判定' },
      note: `口径说明：① 当前增长口径为「${calTx}」（20261102a 默认单季优先；20261104b 起可在左卡「关键财务指标」卡头一键切换 单季↔累计）——同比主值/去年同期/历史百分位序列/信号判定/左卡数值全链路同口径，组内单季↔累计自动回退。② 环比维度始终为「单季绝对额环比增速」（20261103d 起）：由季报累计值差分出单季（单季=本期累计−上期累计，Q1=累计）后本机计算，非财报直供，不随口径切换；单季环比存在季节性（跨年相邻季尤甚），参考即可。`,
    });
  };
  buildGrowth('growth', '营收增长', val('revenueYoy', 'revenueGrowth', 'growth'), 'revenueGrowth', ['DJD_TOI_YOY', 'TOTALOPERATEREVETZ'], 'TOTALOPERATEREVE');
  // 20261104k：显示名「利润增长」→「归母净利润」（用户指令：本指标就是归母净利润同比，名称直指口径）
  buildGrowth('profitGrowth', '归母净利润', val('profitYoy', 'profitGrowth', 'profitGrowth'), 'profitGrowth', ['DJD_DPNP_YOY', 'PARENTNETPROFITTZ'], 'PARENTNETPROFIT');
  // ★ 20260923l 修复：旧版 `if (f.deductedProfitGrowth != null)` 读 quote.fundamentals（该键从不写入）
  //   → 该项对所有股票恒不渲染。现改为 val() 双源（真实值在 fundamental.metrics）+ 无条件构建。
  buildGrowth('dedProfitGrowth', '扣非净利润增长', val('deductedProfitGrowth', 'deductedProfitGrowth', 'dedProfitGrowth'), null, ['DJD_DEDUCTDPNP_YOY', 'KCFJCXSYJLRTZ'], 'KCFJCXSYJLR');

  // ─── 营运利润（20261029a 新增，全个股；数据源 F10 利润表 lrbAjaxNew OPERATE_PROFIT）───
  // 绝对额指标（亿）。20261102a（用户指令）：优先「单季」口径（sqCur = 本期累计 − 上期累计；Q1 单季=累计），
  // 上期累计缺失导致单季不可得时回退累计并如实标注；判定为确定性代码按同比符号给出（非 LLM）。
  // opProfit 为 null（利润表取不到/缺科目）→ 整行不渲染（左右两卡一致），绝不编造。
  if (opProfit && opProfit.cur && typeof opProfit.cur.opProfitYi === 'number') {
    const useSq = !!(opProfit.sqCur && typeof opProfit.sqCur.opProfitYi === 'number');
    const curYi = useSq ? opProfit.sqCur.opProfitYi : opProfit.cur.opProfitYi;
    const prevObj = useSq ? opProfit.sqPrev : opProfit.prev;
    const prevYi = (prevObj && typeof prevObj.opProfitYi === 'number') ? prevObj.opProfitYi : null;
    const yoyPct = useSq
      ? ((typeof opProfit.sqYoyPct === 'number') ? opProfit.sqYoyPct : null)
      : ((typeof opProfit.yoyPct === 'number') ? opProfit.yoyPct : null);
    const calTx = useSq ? '单季' : '累计（单季值不可得，缺上期累计，如实回退）';
    const sig = (yoyPct == null) ? null : (yoyPct > 0.5 ? 'bull' : yoyPct < -0.5 ? 'bear' : 'neutral');
    const dir = (yoyPct != null && yoyPct >= 0) ? '+' : '';
    // 20261029i 格式统一（图二三段式）：本报告期 X 亿（去年同期 Y 亿，边际 ±Z 亿）；同比%移入边际维度
    const dYi = (prevYi != null) ? curYi - prevYi : null;
    const yoy = (yoyPct != null && prevYi != null)
      ? ok(`本报告期(${calTx}) ${curYi.toFixed(2)}亿（去年同期 ${prevYi.toFixed(2)}亿，边际 ${dYi >= 0 ? '+' : ''}${dYi.toFixed(2)}亿）`, sig)
      : (prevYi == null
        ? ok(`${curYi.toFixed(2)}亿（缺去年同期，无法比较）`, null)
        : na('不可得（去年同期为负/零，同比不可比）'));
    // 20261117b #019：单季环比——上季单季由同年度更早累计值差分（本机计算），只展示不改判定。
    // 上季单季为 0 / 缺上上期累计 / Q1 年初第一期 → 如实不可得；负基数用 |上季单季| 避免符号翻转。
    const sqCurForQoq = (opProfit.sqCur && typeof opProfit.sqCur.opProfitYi === 'number') ? opProfit.sqCur.opProfitYi : null;
    const sqPrevQ = (opProfit.sqPrevQuarter && typeof opProfit.sqPrevQuarter.opProfitYi === 'number') ? opProfit.sqPrevQuarter : null;
    const qoq = (typeof opProfit.sqQoqPct === 'number' && sqCurForQoq != null && sqPrevQ)
      ? (() => {
          const qv = opProfit.sqQoqPct;
          const qsig = qv > 0.5 ? 'bull' : qv < -0.5 ? 'bear' : 'neutral';
          const qdir = qv >= 0 ? '+' : '';
          return ok(`单季环比 ${qdir}${qv.toFixed(2)}%（本期单季 ${sqCurForQoq.toFixed(2)}亿 vs 上季单季 ${sqPrevQ.opProfitYi.toFixed(2)}亿；财报累计值差分·本机计算）`, qsig);
        })()
      : na('不可得（年初第一期/缺上季累计/上季单季为 0，无法差分单季环比）');
    metrics.push({
      key: 'opProfit', label: '营运利润', valueText: curYi.toFixed(2) + '亿', unit: '亿',
      dims: {
        yoy,
        qoq,
        industry: industryTriState(null, null, true, '', { hasPipeline: false }),
        pct: na('不可得（无历史序列）'),
        marginal: (yoyPct != null) ? ok(`同比 ${dir}${yoyPct.toFixed(2)}%，同比${yoyPct > 0 ? '增长' : yoyPct < 0 ? '下降' : '持平'}`, sig) : na('不可得'),
      },
      judgment: {
        signal: sig || 'neutral',
        reason: (yoyPct != null)
          ? `营业利润${useSq ? '单季' : '累计'}同比 ${dir}${yoyPct.toFixed(2)}%（${opProfit.cur.date} 报告期，${useSq ? '单季=本期累计−上期累计' : '累计口径'}）`
          : `营业利润 ${curYi.toFixed(2)}亿（${opProfit.cur.date}，${useSq ? '单季' : '累计'}口径，缺同比基数，无法判定方向）`,
      },
      note: '口径说明：本行取自利润表「营业利润」科目（通用会计口径，全个股统一）。20261102a 起「单季优先」——单季值 = 本期累计 − 上期累计（Q1 报告期单季=累计），上期累计缺失时如实回退累计口径。20261117b 补「单季环比」：上季单季同样由同年度更早累计差分（Q2 上季=Q1 累计；Q3 上季=H1−Q1；Q4 上季=9M−H1），环比为相邻两单季的百分比变化；年初 Q1、缺上上期累计或上季单季为 0 时如实标不可得。该环比只作展示，不改变本行判定（判定仍按单季同比符号）。它与「扣非净利润」的区别：① 位置不同——营业利润位于利润表中段（营业收入−营业成本−税金及附加−期间费用+投资收益等），尚未扣除所得税与少数股东损益；扣非净利润位于末端（归母净利润再剔除非经常性损益）。② 含义不同——营业利润看的是经营盘面的整体盈利（含投资收益/公允价值变动/减值等波动项，银行/保险/券商的利息与投资收入都计入其中）；扣非净利润看的是落到归母股东手里的经常性盈利。注：中国平安等公司财报另披露一个非通用口径的「营运利润」（剔除短期投资波动等），本工具不采用该口径。',
    });
  }

  // ─── NBV(新业务价值)（20261029a 新增，保险股专属）───
  // 数据源=INSURANCE_REAL_DATA 备查库（当前仅 601318 有数据）；非保险股 insuranceNBV=null → 整行不渲染。
  // 同比=去年同期同累计阶段（如 2026H1 vs 2025H1），跨阶段不可比。
  if (insuranceNBV && typeof insuranceNBV.valueYi === 'number') {
    const curYi = insuranceNBV.valueYi;
    const yoyPct = (typeof insuranceNBV.yoyPct === 'number') ? insuranceNBV.yoyPct : null;
    const prevYi = (typeof insuranceNBV.prevValueYi === 'number') ? insuranceNBV.prevValueYi : null;
    const sig = (yoyPct == null) ? null : (yoyPct > 0.5 ? 'bull' : yoyPct < -0.5 ? 'bear' : 'neutral');
    const dir = (yoyPct != null && yoyPct >= 0) ? '+' : '';
    // 20261029i 格式统一（图二三段式）：本报告期 X 亿（去年同期 Y 亿，边际 ±Z 亿）；同比%移入边际维度
    const dYi = (prevYi != null) ? curYi - prevYi : null;
    const yoy = (yoyPct != null && prevYi != null)
      ? ok(`本报告期 ${curYi.toFixed(2)}亿（去年同期 ${prevYi.toFixed(2)}亿，边际 ${dYi >= 0 ? '+' : ''}${dYi.toFixed(2)}亿）`, sig)
      : na('不可得（缺去年同期同阶段数据）');
    metrics.push({
      key: 'nbv', label: 'NBV(新业务价值)', valueText: curYi.toFixed(2) + '亿', unit: '亿',
      dims: {
        yoy,
        qoq: na('—（累计口径，跨阶段环比不可比）'),
        industry: industryTriState(null, null, true, '', { hasPipeline: false }),
        pct: na('不可得（无历史百分位）'),
        marginal: (yoyPct != null) ? ok(`同比 ${dir}${yoyPct.toFixed(2)}%，同比${yoyPct > 0 ? '增长' : yoyPct < 0 ? '下降' : '持平'}`, sig) : na('不可得'),
      },
      judgment: {
        signal: sig || 'neutral',
        reason: (yoyPct != null)
          ? `NBV 同比 ${dir}${yoyPct.toFixed(2)}%（${insuranceNBV.periodText} 累计口径，与去年同期同阶段可比）`
          : `NBV ${curYi.toFixed(2)}亿（${insuranceNBV.periodText}，缺同比基数，无法判定方向）`,
      },
      note: `口径说明：NBV（新业务价值）= 新签保单在未来可贡献利润的折现值，是寿险公司「新业务造血能力」的核心指标，为保险股专属（非保险股无此概念，其余财务指标均不适用衡量卖保单的盈利模式）。它衡量的是「未来利润的现值」而非当期现金流，与净利润/扣非净利润口径完全不同。数据来源：${insuranceNBV.source || '备查库'}。${insuranceNBV.assumptionNote || ''}`,
    });
  }

  // —— 偿债/质量指标 ——
  // 资产负债率（lowerBetter = false；金融业高负债为常态，判定由 signals 层处理）
  {
    const cur = norm(val('debtToEquity', 'debtToEquity', 'debt'), 'debt');
    const unit = f.debtMetricPct ? '%' : '';
    const curText = cur != null ? cur.toFixed(2) + unit : '--';
    const yoy = yoyDim(cur, norm(samePeriodPair(zyzb, 'ZCFZL').prev, 'debt'), false, unit);
    const qoq = qoqDim(norm(consecutivePair(zyzb, 'ZCFZL').cur, 'debt'), norm(consecutivePair(zyzb, 'ZCFZL').prev, 'debt'), false, unit);
    metrics.push({
      key: 'debt', label: '资产负债率', valueText: curText, unit,
      dims: { yoy, qoq, industry: industryTriState(null, cur, false, unit, { hasPipeline: false, sector: f.industryName || f.industry || null }), pct: pctDim(pct.debtToEquity, false), marginal: marginalLevelDim(yoy, qoq) },
      judgment: sigMap.debt || { signal: 'neutral', reason: isFinancial ? '金融业高负债为经营常态，不视为利空' : '数据不足，无法判定' },
    });
  }
  // 流动比率（higherBetter = true）
  {
    const cur = norm(val('currentRatio', 'currentRatio', 'currentRatio'), 'currentRatio');
    const curText = cur != null ? cur.toFixed(2) : '--';
    const yoy = yoyDim(cur, norm(samePeriodPair(zyzb, 'LD').prev, 'currentRatio'), true, '');
    const qoq = qoqDim(norm(consecutivePair(zyzb, 'LD').cur, 'currentRatio'), norm(consecutivePair(zyzb, 'LD').prev, 'currentRatio'), true, '');
    metrics.push({
      key: 'currentRatio', label: '流动比率', valueText: curText, unit: '',
      dims: { yoy, qoq, industry: industryTriState(null, cur, true, '', { hasPipeline: false, sector: f.industryName || f.industry || null }), pct: pctDim(pct.currentRatio, true), marginal: marginalLevelDim(yoy, qoq) },
      judgment: sigMap.currentRatio || { signal: 'neutral', reason: '数据不足，无法判定' },
    });
  }
  // 股息率（higherBetter = true；同比用每股股息同比）
  // ⚠️ 'div' 已在 ZERO_AS_MISSING：生产端（fundamentalScore.js:313）同样 `|| 0` 兜底，
  //    无法区分「真 0（不分红）」与「取不到」→ 与左卡 `m.dividendYield ? : '--'` 保持同口径，
  //    0 一律显示 `--`（宁可不显示，也不把兜底 0 当「不分红」事实展示）。
  {
    const cur = norm(val('dividendYield', 'dividendYield', 'div'), 'div');
    const curText = cur != null ? cur.toFixed(2) + '%' : '--';
    const dyYoy = typeof f.dividendYoyPct === 'number' ? f.dividendYoyPct : null;
    const yoy = dyYoy != null
      ? ok(`每股股息同比 ${dyYoy >= 0 ? '+' : ''}${dyYoy.toFixed(2)}%`, deltaSignal(dyYoy, true))
      : na('不可得（无分红同比）');
    metrics.push({
      key: 'div', label: '股息率(TTM)', valueText: curText, unit: '%',
      dims: { yoy, qoq: na('—（分红为离散事件，环比不适用）'), industry: industryTriState(null, cur, true, '%', { hasPipeline: false, sector: f.industryName || f.industry || null }), pct: na('样本不足（无多年股息率序列，现仅近两期）'), marginal: yoy.available ? ok(dyYoy > 0 ? '分红加码' : '分红缩减', yoy.signal) : na('不可得') },
      judgment: sigMap.div || { signal: 'neutral', reason: '数据不足，无法判定' },
    });
  }
  // 每股经营现金流（higherBetter = true）
  // 20261130a：五维从硬编码「不可得」改为真算；数据源 = 东财 MGJYXJJE 多期序列（R2：禁止净额 ÷ 股本反推）。
  {
    const cur = norm(val('operatingCashFlowPerShare', 'operatingCashFlowPerShare', 'ocf'), 'ocf');
    const curText = cur != null ? cur.toFixed(2) : '--';
    const rows = (Array.isArray(f.operatingCashFlowPerShareHistory) ? f.operatingCashFlowPerShareHistory : [])
      .map((r) => ({ date: String(r.reportDate || '').slice(0, 10), v: toNum(r.ocfps) }))
      .filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.date) && r.v != null)
      .sort((a, b) => new Date(b.date) - new Date(a.date));
    const latest = rows[0] || null;
    // 同比：本期 vs 去年同期「同一报告期」（年份-1，其余月日不变），避免跨期误比
    const yoyRow = latest
      ? (rows.find((r) => r.date === (parseInt(latest.date.slice(0, 4), 10) - 1) + latest.date.slice(4)) || null)
      : null;
    // 环比：本期 vs 上一相邻披露期（累计口径，与 qoqDim 口径一致）
    const qoqRow = rows[1] || null;
    const c0 = latest ? latest.v : cur;

    const yoy = growthPctDim(c0, yoyRow ? yoyRow.v : null, true, '同比(较去年同期同报告期)');
    const qoq = growthPctDim(c0, qoqRow ? qoqRow.v : null, true, '环比(较上一披露期·累计口径)');
    const singleQ = singleQDiffDim(latest, qoqRow, true, '');
    const pctSeries = pctFromSeries(rows, c0, true, 8);
    const industry = industryTriState(null, c0, true, '', {
      hasPipeline: false,
      sector: f.industryName || f.industry || null,
      sampleCount: 0,
    });
    metrics.push({
      key: 'ocf', label: '每股经营现金流', valueText: curText, unit: '',
      dims: { yoy, qoq, industry, pct: pctSeries, marginal: marginalLevelDim(yoy, qoq), singleQ },
      judgment: sigMap.ocf || { signal: 'neutral', reason: '数据不足，无法判定' },
      note: rows.length
        ? `口径说明：每股值直接取东财「每股经营活动现金流量净额」，不用「净额÷股本」反推（历史各期股本不同，反推会偏）。序列表 ${rows.length} 期（${rows[rows.length - 1].date} 至 ${rows[0].date}）；「单季」由本期累计减上期累计本机计算，与累计口径不同，勿混读。`
        : '口径说明：未取到每股经营现金流历史序列，四个维度降级为不可得。',
    });
  }

  // 商誉（20261117a 任务卡 #018）：入参存在即渲染（覆盖所有个股），取数失败渲染不可得而非静默丢行。
  // 判定阈值由 lib/goodwill.js 单一权威给出，本处只负责五维对比与直白专项说明。
  if (goodwill) {
    const gwOk = !!(goodwill.available && goodwill.ratio != null && goodwill.goodwillYi != null);
    const gwRatio = gwOk ? Number(goodwill.ratio) : null;
    const gwValueText = gwOk
      ? `${Number(goodwill.goodwillYi).toFixed(2)}亿 · ${gwRatio.toFixed(2)}%`
      : '--';
    const gwYoy = gwOk
      ? (goodwill.priorRatio != null
          ? yoyDim(gwRatio, Number(goodwill.priorRatio), false, '%')
          : ok(`本报告期 ${gwRatio.toFixed(2)}%（缺去年同期对比）`, null))
      : na('不可得（商誉取数失败）');
    const gwQoq = gwOk
      ? (goodwill.prevPeriodRatio != null
          ? qoqDim(gwRatio, Number(goodwill.prevPeriodRatio), false, '%')
          : na('不可得（无可比上一披露期）'))
      : na('不可得（商誉取数失败）');
    const gwReason = gwOk
      ? (goodwill.reason || '按商誉占归母净资产比例三档判定')
      : (goodwill.reason || '商誉取数失败，不参与评分');

    let gwNote;
    if (!gwOk) {
      gwNote = `商誉专项说明：最新一期资产负债表未取得有效商誉/归母净资产，按项目规则显示「--」，不参与财务健康评分，也不编造估算值。数据源：东方财富 F10 资产负债表（zcfzbAjaxNew）。`;
    } else if (goodwill.noGoodwill) {
      gwNote = `商誉专项说明：主要来源／形成原因——公司最新一期资产负债表没有商誉科目（或商誉为 0），说明没有因历史并购形成未摊销的收购溢价；占总资产 0.00%、占归母净资产 0.00%（报告期 ${goodwill.date || '—'}）。潜在减值风险——当前无商誉，不存在商誉一次性减值冲减利润和净资产的风险。对财务健康的影响——按你定的规则，0% 归入「<5%」档，商誉这一项得 5/5 分，属于加分项。来源：${goodwill.source || '东方财富 F10 资产负债表'}。`;
    } else {
      const assetTxt = goodwill.assetRatio != null ? `${Number(goodwill.assetRatio).toFixed(2)}%` : '--';
      const riskTxt = gwRatio > 10
        ? '占比超过 10%，一旦被收购公司业绩不达预期，商誉减值会直接冲减当期利润和净资产，是明确的财务健康风险，本项得 0/5 分。'
        : (gwRatio >= 5
          ? '占比处于 5%~10%（含边界）中性区间，减值风险需要持续关注，但尚不足以单独判为高风险，本项得 3/5 分。'
          : '占比低于 5%，相对总资产和净资产规模较小，即使发生减值对整体财务健康的冲击也相对可控，本项得 5/5 分。');
      gwNote = `商誉专项说明：主要来源／形成原因——商誉是过去收购其他公司时，支付对价高于被收购方可辨认净资产公允价值的部分，属于历史并购形成的合并商誉；具体收购对象以财报附注为准，本数据源未提供明细，本工具不编造来源名称。最新报告期 ${goodwill.date || '—'} 商誉 ${Number(goodwill.goodwillYi).toFixed(2)} 亿元，占总资产 ${assetTxt}、占归母净资产 ${gwRatio.toFixed(2)}%（分母为归母净资产 TOTAL_PARENT_EQUITY，与市净率、深度分析同源）。潜在减值风险——${riskTxt}对财务健康的影响——该项已与资产负债率、流动比率、每股经营现金流、股息率一起纳入财务健康 25 分，五项各 5 分；本次商誉项得分已同步反映在总分与评级中。来源：${goodwill.source || '东方财富 F10 资产负债表'}。`;
    }

    metrics.push({
      key: 'goodwill', label: '商誉', valueText: gwValueText, unit: '',
      dims: {
        yoy: gwYoy,
        qoq: gwQoq,
        industry: industryTriState(null, null, true, '', { hasPipeline: false }),
        pct: na('不可得（无商誉占比历史序列）'),
        marginal: marginalLevelDim(gwYoy, gwQoq),
      },
      judgment: { signal: gwOk ? (goodwill.signal || 'neutral') : 'neutral', reason: gwReason },
      note: gwNote,
    });
  }

  // ===== 按 METRIC_ORDER 输出（20260923l）：保证与左卡「关键财务指标」逐项同序 =====
  const ordered = [];
  for (const k of METRIC_ORDER) {
    const mm = collected.get(k);
    if (mm) { ordered.push(mm); collected.delete(k); }
  }
  // 防御：若未来新增了指标却忘了登记进 METRIC_ORDER，**不静默丢弃**（追加末尾并告警）
  if (collected.size) {
    console.warn('[metricAnalysis] 以下指标未登记进 METRIC_ORDER，已追加到末尾：', [...collected.keys()].join(', '));
    for (const mm of collected.values()) ordered.push(mm);
  }

  // ===== 五维多数决·水平锚定统一覆盖 judgment（20261103d 多数决 → 20261104a 水平锚定 v2）=====
  // 「判定依据」不再无条件引用 evaluateSignals：可用票（含水平票）≥2 时按多数方向出总体判定。
  // 20261104a 水平锚定：变化维度（同比/环比/历史百分位/边际）与水平信号方向相反 → 降级为中性票，
  // 修复「稳健指标（低负债/高流动比率/高毛利率）因历史分位与同比变化被误判利空」；
  // 成长类指标（营收/利润/扣非增速、营运利润）指标值本身是变化量，不锚定——
  // 20261103d「三项利空维度 → 总体利空」规则对成长类原样保留。
  // 左卡徽标 / 顶栏 tiles / 右卡三处消费同一 judgment（单一数据源，杜绝左右判定打架）。
  let voteConflicts = 0;
  for (const mm of ordered) {
    // 20261117a #018：商誉三档阈值是用户硬规则（<5% 利好 / 5%~10% 中性 / >10% 利空 / 无商誉 0% 利好），
    // 不允许同比/环比「占比上升」把低商誉股改判利空。该指标只展示五维对比，判定始终沿用阈值信号。
    if (mm.key === 'goodwill') continue;
    // 20261117b #019：营运利润单季环比按用户裁决「只展示不改判定」——
    // 投票时把 qoq 维度替换为不可得，避免新补的环比票改写由单季同比得出的原判定。
    let voteDims = mm.dims;
    if (mm.key === 'opProfit' && mm.dims && mm.dims.qoq && mm.dims.qoq.available) {
      voteDims = Object.assign({}, mm.dims, { qoq: na('—（单季环比仅展示，不参与判定）') });
    }
    const v = dimsVote(voteDims, mm.judgment, { anchorChange: !CHANGE_INHERENT_KEYS.has(mm.key) });
    if (v.conflict) voteConflicts++;
    mm.judgment = v.judgment;
  }

  return {
    metrics: ordered,
    order: METRIC_ORDER.slice(),
    isFinancial,
    voteConflicts,
    growthCaliber: getGrowthCaliber(), // 20261104b：当前增长口径（'sq'|'cum'），前端切换按钮单一数据源
    note: '指标分析为确定性代码计算，覆盖同比/环比(较上一披露期·累计口径)/行业均值/历史百分位/边际变化五维；总体判定 20261104a 起按「五维多数决·水平锚定」：水平判定（绝对水平好坏）作为锚票参与计票，变化维度（同比/环比/历史百分位/边际）与水平信号方向相反时降级为中性票——绝对水平健康但边际走弱的稳健指标（如低负债率、高流动比率、高毛利率）不再被历史分位/同比变化误判为利空；成长类指标（增速本身即变化量）不锚定，多数决原样生效；可用票≥2 时以多数方向为准，与信号判定冲突时显式标注并以多数决为准（左卡徽标/顶栏着色同步消费同一判定）。成长类指标环比为季报累计值差分本机计算（非财报直供）。缺数据维度如实标注「不可得」。指标顺序与左侧「关键财务指标」逐项对齐（单一权威顺序 METRIC_ORDER）。',
    generatedAt: new Date().toISOString(),
  };
}

module.exports = { buildMetricAnalysis, METRIC_ORDER, ZERO_AS_MISSING, dimsVote, sqSeries, sqQoqDim };
