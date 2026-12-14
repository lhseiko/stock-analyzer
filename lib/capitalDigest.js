'use strict';

/**
 * 第 63 条 · 资金量能综合判断的加权聚合层
 *
 * 定位：纯函数，不查库、不联网、不 require 业务模块。输入已备好的原始字段，
 * 输出可展示、可判定、可回放的完整结构。判定口径的单一真值源在这里，
 * capitalFlow 只负责取数与接线，前端只负责渲染，不再各自算一套。
 *
 * 依据：dialogue/63-闸门披露/07-最终方案.md v1 §三 S1、13-任务卡.md 第 1 项。
 */

// ---- 权重表（15 分制）----
// 短期主力与量价是最直接的证据，权重 3；中期主力次之，2；其余各 1。
// MFI 权重 0：用户 2026-12-14 19:1x 裁定「本卡不据此实际加减分」，永不进分母。
const WEIGHTS = {
  volumePrice: 3,
  net5d: 3,
  net20d: 2,
  obv: 1,
  vr: 1,
  mfi: 0,
  marginRz: 1,
  marginRq: 1,
  chip: 1,
  behavior: 1,
  position: 1,
};

const FULL_WEIGHT = 15;      // 权重表总和（MFI 为 0）
const CONF_AVAIL_MIN = 12;   // 可计权重低于此值 → 按比例收缩，防「数据越少越极端」
const RANK_CUTS = [0.45, 0.15, -0.15, -0.45];
// 档位 ↔ 分数固定映射：三段账的第三段由此反查，永远与最终档同向。
const RANK_SCORE = { 4: 1.0, 3: 0.5, 2: 0, 1: -0.5, 0: -1.0 };
const RANK_LABELS = [
  '资金面偏空，注意风险',
  '资金面中性偏空',
  '资金面中性，方向不明',
  '资金面中性偏多',
  '资金面偏多，量能支撑上涨',
];

// 各档短名（提炼句与网格用，不带「资金面」前缀）
const RANK_SHORT = ['偏空', '中性偏空', '中性不明', '中性偏多', '偏多'];

const LABELS = {
  volumePrice: '今日量价',
  net5d: '短期主力（5日）',
  net20d: '中期主力（20日）',
  obv: 'OBV 趋势',
  vr: 'VR 信号',
  mfi: 'MFI',
  marginRz: '融资变化',
  marginRq: '融券变化',
  chip: '筹码转移',
  behavior: '资金行为',
  position: '支撑/压力位置',
};

// ---- 闸门阈值（与 capitalFlow.GATE_THRESHOLDS 同值；此处只为算出 veto 明细，不参与判定）----
const GATE = {
  reactDownPct: -2.0,
  noBullRatio: 1.0,
  sourceCap: 2,
};

const num = (v) => (typeof v === 'number' && isFinite(v));
const round = (v, d = 3) => (num(v) ? Math.round(v * Math.pow(10, d)) / Math.pow(10, d) : v);

/** 量价信号 → 方向值（沿用 capitalFlow 的 vpScore 映射，再归一为 ±1 / ±0.5） */
function volumePriceDir(signal, positionLabel, changePct) {
  const s = String(signal == null ? '' : signal);
  if (!s) return null;
  if (positionLabel === '高位区间' && ['放量上涨', '量价齐升', '缩量上涨'].includes(s)) return -1;
  if (['放量上涨', '量价齐升', '量价温和偏多'].includes(s)) return 1;
  if (s === '缩量下跌') return 0.5;
  if (s === '缩量回调') {
    if (!num(changePct)) return 0;
    if (changePct <= GATE.reactDownPct / 2) return 0; // <= -1.0 视为实质回落，不给多头分
    return changePct < 0 ? 0.5 : 0;
  }
  if (['上涨缩量', '量价温和偏弱'].includes(s)) return -0.5;
  if (['巨量下跌', '放量下跌'].includes(s)) return -1;
  return 0;
}

/** 按占基准比三档归一：>=hi → ±1，>=lo → ±0.5，其余 0 */
function ratioDir(signedRatioPct, hi = 1.0, lo = 0.3) {
  if (!num(signedRatioPct)) return 0;
  const a = Math.abs(signedRatioPct);
  const sign = signedRatioPct > 0 ? 1 : signedRatioPct < 0 ? -1 : 0;
  if (!sign) return 0;
  if (a >= hi - 1e-9) return sign;
  if (a >= lo - 1e-9) return sign * 0.5;
  return 0;
}

/** 融资/融券强度档（07 §二 Q4：>=0.15% ±1、>=0.05% ±0.5、其余 0） */
function marginDir(changeYi, fmcYi, invert) {
  if (!num(changeYi) || !num(fmcYi) || fmcYi <= 0) return null; // 无市值基准 → 视为缺数据
  const pct = (Math.abs(changeYi) / fmcYi) * 100;
  const sign = changeYi > 0 ? 1 : changeYi < 0 ? -1 : 0;
  let d = 0;
  if (pct >= 0.15 - 1e-9) d = sign;
  else if (pct >= 0.05 - 1e-9) d = sign * 0.5;
  return invert ? -d : d;
}

/** 位置：距支撑 <=1% → +0.5；距压力 <=1% → -0.5；两侧都 <=1% → 0 */
function positionDir(support, resistance, price) {
  if (!num(support) || !num(resistance) || !num(price) || price <= 0) return null;
  const nearSupport = Math.abs(price - support) / price <= 0.01;
  const nearResistance = Math.abs(resistance - price) / price <= 0.01;
  if (nearSupport && nearResistance) return 0;
  if (nearSupport) return 0.5;
  if (nearResistance) return -0.5;
  return 0;
}

function toneDir(tone) {
  if (tone === 'bull') return 1;
  if (tone === 'bear') return -1;
  if (tone === 'neutral') return 0;
  return null;
}

function rankOf(netRate) {
  if (!num(netRate)) return 2;
  if (netRate >= RANK_CUTS[0]) return 4;
  if (netRate >= RANK_CUTS[1]) return 3;
  if (netRate > RANK_CUTS[2]) return 2;
  if (netRate > RANK_CUTS[3]) return 1;
  return 0;
}

/**
 * 前置否决明细（7 条非死代码判定点）。
 * 只描述事实与阈值，不在这里压档——压档仍由 capitalFlow 的 cap 链执行，
 * 本函数的作用是让前端「小字常驻」有数据源、让回放能统计每条命中频次。
 */
function buildVeto(input) {
  const changePct = num(input.changePct) ? input.changePct : null;
  const ratio20 = num(input.ratio20) ? input.ratio20 : null;
  const dayFinal = input.dayFinal === true;
  const autoFetched = !!(input.mainNetMeta && input.mainNetMeta.autoFetched === true);

  const rows = [
    {
      key: 'missingData',
      label: '当日行情/量能缺失',
      value: (changePct === null || ratio20 === null) ? '缺失' : '齐备',
      threshold: '两者均须有值',
      hit: (changePct === null || ratio20 === null),
      capTo: null, // 命中即整条结论改「方向不明」，不进档位
    },
    {
      key: 'dropNoTop',
      label: '当日下跌',
      value: changePct === null ? '—' : `${changePct.toFixed(2)}%`,
      threshold: '< 0%',
      hit: (changePct !== null && changePct < 0),
      capTo: 3,
    },
    {
      key: 'dropShrinkNoBull',
      label: '跌且缩量',
      value: (changePct === null || ratio20 === null) ? '—' : `${changePct.toFixed(2)}% / ${ratio20.toFixed(2)}倍`,
      threshold: '跌且量能 < 1.0 倍',
      hit: (changePct !== null && ratio20 !== null && changePct < 0 && ratio20 < GATE.noBullRatio),
      capTo: 1,
    },
    {
      key: 'deepDrop',
      label: '实质回落',
      value: changePct === null ? '—' : `${changePct.toFixed(2)}%`,
      threshold: `≤ ${GATE.reactDownPct.toFixed(1)}%`,
      hit: (changePct !== null && changePct <= GATE.reactDownPct),
      capTo: 0,
    },
    {
      key: 'notFinal',
      label: '当日未定稿',
      value: dayFinal ? '已定稿' : '未定稿',
      threshold: '定稿才认平盘',
      hit: (!dayFinal && changePct === 0 && ratio20 !== null && ratio20 < GATE.noBullRatio),
      capTo: 1,
    },
    {
      key: 'sourceUnconfirmed',
      label: '主力来源未确认',
      value: autoFetched ? '已确认真值' : '未确认',
      threshold: '主力须为东财自动取数',
      hit: !autoFetched,
      capTo: GATE.sourceCap,
    },
    {
      key: 'zeroDay',
      label: '平盘且缩量',
      value: (changePct === null || ratio20 === null) ? '—' : `${changePct.toFixed(2)}% / ${ratio20.toFixed(2)}倍`,
      threshold: '收盘后 0.00% 且量能 < 1.0 倍',
      hit: (dayFinal && changePct === 0 && ratio20 !== null && ratio20 < GATE.noBullRatio),
      capTo: 2,
    },
  ];
  return rows;
}

/**
 * 常驻观测位（前端「前置否决」小字条只渲染这 4 个，其余 7 条走悬停）。
 * 设计意图：让用户一眼看到「判定依据的四个前提此刻是什么值」，而不是事后一句「已禁用」。
 * [第68条 20261214d] 新增 level 字段，供前端分两档上色（前端不做判定）：
 *   veto＝该位命中即独立构成一条生效否决（changePct → dropNoTop，source → sourceUnconfirmed，均带 capTo）；
 *   warn＝敏感区提示，单独命中不构成否决（ratio20 < 1.0 倍须与「当日下跌/平盘未定稿」同时才生效；
 *          finalize 未定稿本身也不是否决）。档位是静态口径，不随其他位联动。
 */
function buildObservations(input) {
  const src = input || {};
  const changePct = num(src.changePct) ? src.changePct : null;
  const ratio20 = num(src.ratio20) ? src.ratio20 : null;
  const autoFetched = !!(src.mainNetMeta && src.mainNetMeta.autoFetched === true);
  const dayFinal = src.dayFinal === true;
  return [
    {
      key: 'changePct',
      label: '当日涨跌',
      value: changePct === null ? '—' : `${changePct >= 0 ? '+' : ''}${changePct.toFixed(2)}%`,
      hit: changePct !== null && changePct < 0,
      level: 'veto',
      hint: '跌即禁用「量能支撑上涨」',
    },
    {
      key: 'ratio20',
      label: '量能倍数',
      value: ratio20 === null ? '—' : `${ratio20.toFixed(2)} 倍`,
      hit: ratio20 !== null && ratio20 < GATE.noBullRatio,
      level: 'warn',
      hint: '低于 1.0 倍且当日下跌时禁用一切「偏多」',
    },
    {
      key: 'source',
      label: '主力来源',
      value: autoFetched ? '东财API自动取数（已确认）' : '未确认为真值',
      hit: !autoFetched,
      level: 'veto',
      hint: '未确认时结论最高只到「中性，方向不明」',
    },
    {
      key: 'finalize',
      label: '当日定稿',
      value: dayFinal ? '已定稿' : '未定稿（盘中/非交易日）',
      hit: !dayFinal,
      level: 'warn',
      hint: '未定稿的 0.00% 不认作平盘',
    },
  ];
}

/**
 * 主入口。
 * 所有入参均可缺省：缺省即视为该项无数据，整项剔除，不补 0、不按 0 分算。
 */
function buildDigest(input) {
  const src = input || {};

  const fmc = num(src.floatMarketCapYi) && src.floatMarketCapYi > 0 ? src.floatMarketCapYi : null;
  const price = num(src.price) && src.price > 0 ? src.price : null;

  const items = [];
  const push = (key, raw, dir, note, missing) => {
    const weight = WEIGHTS[key];
    const miss = missing === true || dir === null || typeof dir === 'undefined';
    items.push({
      key,
      label: LABELS[key],
      raw: raw == null ? '—' : String(raw),
      weight,
      dir: miss ? null : dir,
      points: miss || weight === 0 ? 0 : round(dir * weight, 3),
      missing: !!miss,
      note: note || null,
    });
  };

  // 1 今日量价
  {
    const d = volumePriceDir(src.vpSignal, src.positionLabel, src.changePct);
    push('volumePrice', src.vpSignal || '—', d, d === null ? '量价信号缺失' : null);
  }

  // 2 短期主力（5 日）：|净额| ÷ 近 5 日累计成交额
  {
    const mainNet = num(src.net5dMainNet) ? src.net5dMainNet : null;
    const amt = num(src.amt5dYi) && src.amt5dYi > 0 ? src.amt5dYi : null;
    let d = null; let note = null; let raw = '—';
    if (mainNet === null) { note = '主力净额缺失'; }
    else if (amt === null) { note = '近 5 日成交额缺失'; raw = `${mainNet.toFixed(2)}亿`; }
    else {
      const ratio = (Math.abs(mainNet) / amt) * 100;
      const signed = mainNet > 0 ? ratio : mainNet < 0 ? -ratio : 0;
      d = ratioDir(signed);
      raw = `${mainNet >= 0 ? '+' : ''}${mainNet.toFixed(2)}亿（${ratio.toFixed(2)}%）`;
      if (d === 0) note = '噪声级（<0.3%）';
    }
    push('net5d', raw, d, note);
  }

  // 3 中期主力（20 日）：|净额| ÷ 流通市值
  {
    const mainNet = num(src.net20dMainNet) ? src.net20dMainNet : null;
    let d = null; let note = null; let raw = '—';
    if (mainNet === null) { note = '主力净额缺失'; }
    else if (fmc === null) { note = '流通市值缺失'; raw = `${mainNet.toFixed(2)}亿`; }
    else {
      const ratio = (Math.abs(mainNet) / fmc) * 100;
      const signed = mainNet > 0 ? ratio : mainNet < 0 ? -ratio : 0;
      d = ratioDir(signed);
      raw = `${mainNet >= 0 ? '+' : ''}${mainNet.toFixed(2)}亿（${ratio.toFixed(2)}%）`;
      if (d === 0) note = '噪声级（<0.3%）';
    }
    push('net20d', raw, d, note);
  }

  // 4 OBV
  {
    const t = src.obvTrend;
    const d = t === '上升趋势' ? 1 : t === '下降趋势' ? -1 : (t ? 0 : null);
    push('obv', t || '—', d, t ? null : 'OBV 缺失');
  }

  // 5 VR
  {
    const v = src.vrSignal;
    let d = null; let note = null;
    if (!v) note = 'VR 缺失';
    else if (String(v).includes('多')) d = 1;
    else if (String(v).includes('空')) d = -1;
    else d = 0;
    push('vr', v || '—', d, note);
  }

  // 6 MFI（权重 0，永不进分母；只做展示与悬停说明）
  {
    const v = src.mfiSignal;
    const val = num(src.mfiValue) ? src.mfiValue : null;
    const raw = v ? `${v}${val !== null ? `（${val}）` : ''}` : '—';
    items.push({
      key: 'mfi',
      label: LABELS.mfi,
      raw,
      weight: 0,
      dir: null,
      points: 0,
      missing: !v,            // 只有真没取到才算缺数据；取到了但权重 0 不是缺失
      counted: false,         // 明确标记「有值但不计分」，前端据此显示「不计分」而非「未取到」
      // [第68条 20261214d] 原 note 末句是套娃（在自己格的悬停里叫用户去看自己的悬停），已整句删除；
      // MFI 格的悬停文本由前端 buildDigestItems 统一填 MFI_HINT 全文（单一来源，见 capitalCharts.js）。
      note: null,
    });
  }

  // 7 融资变化
  {
    const chgYi = num(src.rzChange) ? src.rzChange / 1e8 : null;
    const d = marginDir(chgYi, fmc, false);
    let note = null;
    if (chgYi === null) note = '融资变化缺失';
    else if (d === null) note = '流通市值缺失';
    else if (d === 0) note = '强度不足（<0.05%）';
    const raw = chgYi === null ? '—' : `${chgYi >= 0 ? '+' : ''}${chgYi.toFixed(2)}亿`;
    push('marginRz', raw, d, note);
  }

  // 8 融券变化（方向取反）
  {
    const chgYi = num(src.rqChange) ? src.rqChange / 1e8 : null;
    const d = marginDir(chgYi, fmc, true);
    let note = null;
    if (chgYi === null) note = '融券变化缺失';
    else if (d === null) note = '流通市值缺失';
    else if (d === 0) note = '强度不足（<0.05%）';
    const raw = chgYi === null ? '—' : `${chgYi >= 0 ? '+' : ''}${chgYi.toFixed(2)}亿`;
    push('marginRq', raw, d, note);
  }

  // 9 筹码转移
  push('chip', src.chipText || '—', toneDir(src.chipTone), src.chipText ? null : '筹码转移缺失');

  // 10 资金行为
  push('behavior', src.behaviorText || '—', toneDir(src.behaviorTone), src.behaviorText ? null : '资金行为缺失');

  // 11 支撑/压力位置
  {
    const d = positionDir(src.supportPrice, src.resistancePrice, price);
    let note = null;
    let raw = '—';
    if (d === null) note = '支撑/压力或现价缺失';
    else {
      const sup = d >= 0 ? `距支撑 ${((Math.abs(price - src.supportPrice) / price) * 100).toFixed(2)}%` : '';
      const res = d <= 0 ? `距压力 ${((Math.abs(src.resistancePrice - price) / price) * 100).toFixed(2)}%` : '';
      raw = [sup, res].filter(Boolean).join(' / ') || '位于支撑压力之间';
      if (d === 0) note = '不靠近关键位';
    }
    push('position', raw, d, note);
  }

  // ---- 汇总 ----
  let weightedBull = 0;
  let weightedBear = 0;
  let avail = 0;
  let bullCount = 0;
  let bearCount = 0;
  let neutralCount = 0;
  const bullNames = [];
  const bearNames = [];

  for (const it of items) {
    if (it.weight > 0 && !it.missing) avail += it.weight;
    if (it.missing) continue;
    if (it.points > 0) {
      weightedBull += it.points;
      bullCount += 1;
      bullNames.push(`${it.label}${it.points >= 0 ? '+' : ''}${it.points}`);
    } else if (it.points < 0) {
      weightedBear += -it.points;
      bearCount += 1;
      bearNames.push(`${it.label}${it.points}`);
    } else {
      neutralCount += 1;
    }
  }

  const rawNetRate = avail > 0 ? (weightedBull - weightedBear) / avail : 0;
  const confidence = avail >= CONF_AVAIL_MIN ? 1 : (avail / FULL_WEIGHT);
  const netRate = rawNetRate * confidence;
  const scoreRank = avail === 0 ? 2 : rankOf(netRate);

  const veto = buildVeto({
    changePct: src.changePct,
    ratio20: src.ratio20,
    dayFinal: src.dayFinal,
    mainNetMeta: src.mainNetMeta,
  });

  const observations = buildObservations({
    changePct: src.changePct,
    ratio20: src.ratio20,
    dayFinal: src.dayFinal,
    mainNetMeta: src.mainNetMeta,
  });

  const digestLine = buildDigestLine({
    bullCount, bearCount, neutralCount, bullNames, bearNames,
    weightedBull, weightedBear, avail, rawNetRate, confidence, netRate, scoreRank, veto,
  });

  return {
    items,
    weightedBull: round(weightedBull, 3),
    weightedBear: round(weightedBear, 3),
    avail,
    rawNetRate: round(rawNetRate, 4),
    confidence: round(confidence, 4),
    netRate: round(netRate, 4),
    scoreRank,
    digestLine,
    veto,
    observations,
  };
}

function buildDigestLine(ctx) {
  if (ctx.avail === 0) return '可计项为空，本卡不出方向结论';
  const parts = [];
  parts.push(`加权 +${ctx.weightedBull.toFixed(1)} / −${ctx.weightedBear.toFixed(1)}（可计 ${ctx.avail}/${FULL_WEIGHT}，净 ${ctx.netRate >= 0 ? '+' : ''}${ctx.netRate.toFixed(3)}）落「${RANK_SHORT[ctx.scoreRank]}」`);
  const hit = (ctx.veto || []).filter(v => v.hit && v.capTo !== null);
  if (hit.length) {
    parts.push(`前置否决 ${hit.length} 项生效（${hit.map(v => v.label).join('、')}）`);
  } else {
    parts.push('前置否决未生效');
  }
  return parts.join('；');
}

/** 三段账：由 scoreRank 与 finalRank 推导档位折损，禁止前端写死 -1.5 */
function buildThreeStage({ digest, finalRank }) {
  if (!digest || typeof digest.scoreRank !== 'number' || typeof finalRank !== 'number') return null;
  const scoreRank = digest.scoreRank;
  const loss = Math.round((RANK_SCORE[finalRank] - RANK_SCORE[scoreRank]) * 100) / 100;
  return {
    evidence: {
      netRate: digest.netRate,
      avail: digest.avail,
      scoreRank,
      score: RANK_SCORE[scoreRank],
    },
    constraint: {
      finalRank,
      score: RANK_SCORE[finalRank],
      loss,
      hitLabels: (digest.veto || []).filter(v => v.hit && v.capTo !== null).map(v => v.label),
    },
    conclusion: {
      finalRank,
      score: RANK_SCORE[finalRank],
      label: RANK_LABELS[finalRank],
    },
  };
}

module.exports = {
  WEIGHTS,
  GATE,
  FULL_WEIGHT,
  CONF_AVAIL_MIN,
  RANK_CUTS,
  RANK_SCORE,
  RANK_LABELS,
  RANK_SHORT,
  LABELS,
  buildDigest,
  buildVeto,
  buildObservations,
  buildThreeStage,
  rankOf,
  volumePriceDir,
  ratioDir,
  marginDir,
  positionDir,
};
