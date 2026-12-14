/**
 * Capital Flow Charts Module
 * 资金量能分析前端渲染
 */

/**
 * 20261106f：「20日涨跌日量能比」数值解读逻辑下拉面板（用户截图指令）。
 * 纯前端确定性规则 —— 结论一律由代码按规则表计算输出，不调用 LLM、不估算数值；
 * 供 app.js（资金量能页五联行）与 capitalCharts.js（资金概要兼容渲染路径）两条链路共用单一真值源。
 *
 * 三条口径铁律：
 *  ① 三档解读是「参考表」→ 仅当前命中行保留方向色（红/绿/琥珀），其余行中性灰徽标，
 *     表下附「仅高亮行是当前命中判定」对照说明（20261101f 参考表着色铁律）。
 *  ② 今日结合结论 = 历史结构（ratio 三档）× 当日量价信号（vp.signal）确定性比对，
 *     规则表写死；契合→可信度高，相反→警惕诱多/结构转弱，中性/数据不足→诚实降级。
 *  ③ ratio = 近20日上涨日均量 ÷ 下跌日均量（与「量价判定」⑤量价健康度同源，量能口径为成交量·手）；
 *     ≈1 的 0.95~1.05 只是「解读分档容差」，不改变指标算法，也不是新口径。
 */
const VpRatioInterpret = (function () {
  'use strict';

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const EQ_LO = 0.95, EQ_HI = 1.05; // 「≈1」解读分档容差

  // 三档解读（用户提供的文案原样保留，仅按命中与否着色）
  const BAND_ROWS = [
    {
      key: 'gt', label: '＞1', tone: 'bull',
      lines: [
        '上涨日均量 > 下跌日均量',
        '上涨时花钱更多、放量拉；下跌时舍不得砸、缩量跌。',
        '典型多头偏好结构：放量上涨、缩量回调，是趋势票健康的量价特征。',
        '数值越高，代表多头发力明显强于空头抛压。',
        '例：比值 1.8 → 上涨那天平均资金，差不多是下跌那天平均资金的 1.8 倍。',
      ],
    },
    {
      key: 'eq', label: '≈1', tone: 'neutral',
      lines: ['多空出手体量差不多，涨也放量、跌也放量，震荡拉锯、分歧均衡，没有明显倾向性。'],
    },
    {
      key: 'lt', label: '＜1', tone: 'bear',
      lines: [
        '上涨日均量 < 下跌日均量',
        '上涨惜量、拉不动；一旦下跌就放量出逃。',
        '空头占优结构：缩量反弹、放量杀跌，是弱势、风险结构，反弹容易是诱多。',
      ],
    },
  ];

  const HIST_TEXT = {
    bull: '涨放量、跌缩量（典型多头偏好结构）',
    bear: '涨缩量、跌放量（空头占优结构）',
    neutral: '涨也放量、跌也放量（分歧均衡）',
    na: '量能比数据不足，无法归纳历史习惯',
  };

  function ratioBand(r) {
    if (typeof r !== 'number' || !isFinite(r)) return { key: 'na', bias: 'na', label: '数据不足' };
    if (r > EQ_HI) return { key: 'gt', bias: 'bull', label: '＞1' };
    if (r < EQ_LO) return { key: 'lt', bias: 'bear', label: '＜1' };
    return { key: 'eq', bias: 'neutral', label: '≈1' };
  }

  // 当日量价信号 → 今日量能结构倾向（站在「上涨日 vs 下跌日谁更活跃」的视角）
  function signalBias(signal) {
    const s = String(signal || '');
    if (!s) return { direction: 'na', vol: 'na', bias: 'na' };
    const up = /上涨|齐升/.test(s);
    const down = /下跌|回调/.test(s);
    const amp = /放量|巨量|齐升/.test(s);
    const dry = /缩量|地量/.test(s);
    if (up && amp) return { direction: 'up', vol: 'up-amp', bias: 'bull' };   // 上涨日放量
    if (up && dry) return { direction: 'up', vol: 'up-dry', bias: 'bear' };   // 上涨惜量
    if (down && amp) return { direction: 'down', vol: 'dn-amp', bias: 'bear' }; // 下跌日放量
    if (down && dry) return { direction: 'down', vol: 'dn-dry', bias: 'bull' }; // 缩量回调、抛压有限
    return { direction: up ? 'up' : down ? 'down' : 'na', vol: 'flat', bias: 'flat' }; // 平量/温和/量价平衡
  }

  const TODAY_TEXT = {
    'up-amp': '上涨方向放量，与「涨放量」同侧',
    'up-dry': '上涨惜量，与「涨缩量」同侧',
    'dn-amp': '下跌方向放量，与「跌放量」同侧',
    'dn-dry': '下跌缩量、抛压有限，与「跌缩量」同侧',
    'flat': '量能平量/温和，未明显放大',
    'na': '当日量价信号数据不足',
  };

  // 确定性比对：历史结构 × 今日信号
  function combine(band, sig, ratio, signal) {
    const r = (typeof ratio === 'number' && isFinite(ratio)) ? ratio.toFixed(2) : '--';
    const s = signal ? String(signal) : '数据不足';
    const base = {
      ratioText: r, signalText: s, band: band.key, bias: band.bias, sigBias: sig.bias,
      histText: HIST_TEXT[band.bias] || HIST_TEXT.na,
      todayText: TODAY_TEXT[sig.vol] || TODAY_TEXT.na,
    };
    if (band.bias === 'na' || sig.bias === 'na') {
      return Object.assign(base, {
        tone: 'neutral', alignment: 'na',
        verdict: '量能比或当日量价信号数据不足，无法做历史结构与今日信号的结构比对；上方数值解读逻辑仍可照常参考。',
      });
    }
    if (sig.bias === 'flat') {
      return Object.assign(base, {
        tone: 'neutral', alignment: 'flat',
        verdict: `历史习惯是「${base.histText}」；今日「${s}」量能未明显放大，对固有结构的印证有限，先按当日信号本身看待，不宜据此下强结论。`,
      });
    }
    if (band.bias === 'neutral') {
      return Object.assign(base, {
        tone: 'neutral', alignment: 'flat',
        verdict: `近20日比值 ${r} ≈1，多空出手体量接近、没有明显倾向性；今日「${s}」按当日信号独立看待，历史结构对本次的印证有限。`,
      });
    }
    if (band.bias === sig.bias) {
      const bullOK = band.bias === 'bull';
      return Object.assign(base, {
        tone: bullOK ? 'bull' : 'bear', alignment: 'match',
        // 20261106f 实测修正：结论不得写死「放量上涨」——今日信号可能是「缩量回调」「缩量上涨」等，
        // 契合判定只表示与历史结构同侧，不代表今日一定是放量上涨。措辞随 ${s} 动态代入、后半句保持中性。
        verdict: `历史习惯是「${base.histText}」（${r}）→ 这次「${s}」，`
          + (bullOK
            ? '契合它本身的多头量能习惯，本次量价信号的可信度高。'
            : '与固有的空头占优结构一致，弱势延续；反弹容易是诱多，别把单次放量当成反转。'),
      });
    }
    const todayBull = sig.bias === 'bull';
    return Object.assign(base, {
      tone: 'warn', alignment: 'diverge',
      verdict: `历史习惯是「${base.histText}」（${r}）→ 这次「${s}」，和它固有结构相反，`
        + (todayBull
          ? '要警惕诱多：上涨日一贯不活跃，今日量能却偏向多头一侧，需验证是否有真实增量资金。'
          : '要警惕结构转弱：上涨日一贯更活跃，今日量能却偏向空头一侧（下跌放量或上涨惜量），抛压可能真实。'),
    });
  }

  // [任务卡 #022] 第二参数 id 可选：首卡不传 → 输出与旧版逐字一致（事件委托仍走 row.nextElementSibling）；
  // 新卡传 id → 触发器带 data-interpret-id，事件委托按 id 找同配对面板，实现一行两卡各自独立开合。
  function buildTrigger(open, id) {
    return `<button type="button" class="cm-interpret-trigger${open ? ' is-open' : ''}"`
      + (id ? ` data-interpret-id="${esc(id)}"` : '')
      + ` data-action="toggle-vp-interpret" aria-expanded="${open ? 'true' : 'false'}"`
      + ` title="展开/收起「数值解读逻辑」与今日量价结构比对">解读 <span class="cmi-chev">▾</span></button>`;
  }

  function buildPanel(vp, opts) {
    const o = opts || {};
    const ratio = vp && typeof vp.ratio === 'number' && isFinite(vp.ratio) ? vp.ratio : null;
    const signal = vp && vp.signal ? vp.signal : null;
    const band = ratioBand(ratio);
    const sig = signalBias(signal);
    const c = combine(band, sig, ratio, signal);

    const rows = BAND_ROWS.map(row => {
      const hit = row.key === band.key;
      const badge = hit ? `cmi-badge cmi-hit-${row.tone}` : 'cmi-badge cmi-ref';
      return `<div class="cmi-row${hit ? ' cmi-row-hit' : ''}">`
        + `<span class="${badge}">${row.label}</span>`
        + `<div class="cmi-lines">${row.lines.map(t => `<div>${esc(t)}</div>`).join('')}</div>`
        + `</div>`;
    }).join('');

    return `<div class="cm-interpret-panel" data-cm-interpret="1"${o.id ? ` data-interpret-id="${esc(o.id)}"` : ''}${o.open ? '' : ' hidden'}>`
      + `<div class="cmi-head">数值解读逻辑<span class="cmi-head-sub">20日涨跌日量能比 = 近20日上涨日均量 ÷ 下跌日均量</span></div>`
      + `<div class="cmi-rows">${rows}</div>`
      + `<div class="cmi-foot">仅高亮行是当前命中判定（当前比值 ${esc(c.ratioText)}，${esc(band.label)}）；其余为参考说明。</div>`
      + `<div class="cmi-today">`
      + `<div class="cmi-today-title">区分同是放量，结构好不好 · 结合今日量价关系判定</div>`
      + `<div class="cmi-facts">`
      + `<div class="cmi-fact"><span>近20日比值</span><b>${esc(c.ratioText)}</b><em>${esc(band.label)} · ${esc(c.histText)}</em></div>`
      + `<div class="cmi-fact"><span>今日量价信号</span><b>${esc(c.signalText)}</b><em>${esc(c.todayText)}</em></div>`
      + `</div>`
      + `<div class="cmi-verdict cmi-${c.tone}"><span class="cmi-verdict-tag">${c.alignment === 'match' ? '结构契合' : c.alignment === 'diverge' ? '结构相反' : '中性／待观察'}</span>${esc(c.verdict)}</div>`
      + `<div class="cmi-example">对照示例：A 票比值 1.7 + 放量上涨 → 契合多头习惯，可信度高；B 票比值 0.6 + 放量上涨 → 与固有结构相反，要警惕诱多。</div>`
      + `</div>`
      + `<div class="cmi-caliber">口径说明：本卡为成交量（手）比值，与「量价判定」⑤量价健康度同源；「≈1」按 ${EQ_LO}~${EQ_HI} 容差仅用于解读分档，不改变指标算法；与「当日量/20日均量」（135 格归格口径）是不同分母的独立口径，数值不应相等；20261106n 起 60 日均量口径已整体退役，全量价判定与文字分析统一 ÷20 日均量；20261106o 起涨跌判定也与 135 格走势档同源（大涨≥5% / 上涨≥1.2% / 震荡 |涨跌|<1.2% / 下跌 / 大跌≤-5%），震荡档信号 = 量能档+震荡（如「缩量震荡」），判定结论直接引用 135 格归格文本。</div>`
      + `</div>`;
  }

  // ── [任务卡 #022] 20日均量比（当日量 ÷ 前20日均量）独立解读面板 ──────────────
  // 与首卡「涨跌日量能比」是**不同分母的独立口径**，三档语义不同（放量/平量/缩量），
  // 故另建确定性规则，不复用上方 ratioBand/BAND_ROWS，避免给出错误口径解读。
  // 阈值与 lib/volumeCaliber.js 单一权威源同值：放量 >1.3 / 平量 0.8~1.3 / 缩量 <0.8。
  const R20_AMP = 1.3, R20_SHRINK = 0.8;
  const R20_BANDS = [
    { key: 'amp', label: '＞1.3 放量', tone: 'bull',
      lines: ['今日成交量 > 前20日均量的 1.3 倍', '交投明显活跃，资金参与度高。', '配合上涨＝增量资金进场、上攻有量能确认；配合下跌＝抛压集中释放。'] },
    { key: 'flat', label: '0.8~1.3 平量', tone: 'neutral',
      lines: ['今日成交量与前20日常态接近', '量能未明显放大或萎缩，方向更多由价格本身决定，不宜单看量能给强结论。'] },
    { key: 'shrink', label: '＜0.8 缩量', tone: 'bear',
      lines: ['今日成交量 < 前20日均量的 0.8 倍', '交投清淡、观望为主。', '配合上涨＝上攻乏力、买盘不足；配合下跌＝抛压衰减、杀跌动能有限。'] },
  ];
  function ratio20Band(r) {
    if (typeof r !== 'number' || !isFinite(r)) return { key: 'na', tone: 'neutral', label: '数据不足' };
    if (r > R20_AMP) return { key: 'amp', tone: 'bull', label: '＞1.3 放量' };
    if (r < R20_SHRINK) return { key: 'shrink', tone: 'bear', label: '＜0.8 缩量' };
    return { key: 'flat', tone: 'neutral', label: '0.8~1.3 平量' };
  }
  function buildRatio20Panel(ratio20, dayChgPct, opts) {
    const o = opts || {};
    const rv = (typeof ratio20 === 'number' && isFinite(ratio20)) ? ratio20 : null;
    const rTxt = rv === null ? '--' : rv.toFixed(2);
    const chg = (typeof dayChgPct === 'number' && isFinite(dayChgPct)) ? dayChgPct : null;
    const chgTxt = chg === null ? '数据不足' : (chg > 0 ? '+' : '') + chg.toFixed(2) + '%';
    const band = ratio20Band(rv);
    const rows = R20_BANDS.map(row => {
      const hit = row.key === band.key;
      const badge = hit ? `cmi-badge cmi-hit-${row.tone}` : 'cmi-badge cmi-ref';
      return `<div class="cmi-row${hit ? ' cmi-row-hit' : ''}">`
        + `<span class="${badge}">${row.label}</span>`
        + `<div class="cmi-lines">${row.lines.map(t => `<div>${esc(t)}</div>`).join('')}</div>`
        + `</div>`;
    }).join('');
    // 确定性结合：量能档 × 当日涨跌方向 → 一句结论（着色遵循红涨绿跌语义）
    let tone = 'neutral', tag = '中性／待观察', verdict;
    if (band.key === 'na' || chg === null) {
      verdict = '量能比或当日涨跌数据不足，无法做量能与价格的结合判断；上方三档仅作参考。';
    } else if (band.key === 'amp') {
      if (chg > 0) { tone = 'bull'; tag = '放量上涨'; verdict = `今日量 ${rTxt} 倍（放量）且收涨 ${chgTxt}，量价同向、增量资金进场，上攻有量能确认。`; }
      else if (chg < 0) { tone = 'bear'; tag = '放量下跌'; verdict = `今日量 ${rTxt} 倍（放量）但收跌 ${chgTxt}，抛压集中释放、弱势信号，不宜视为缩量回踩。`; }
      else { verdict = `今日量 ${rTxt} 倍（放量）但价格平盘，量能放大未转化为方向，观望。`; }
    } else if (band.key === 'shrink') {
      if (chg > 0) { tone = 'warn'; tag = '缩量上涨'; verdict = `今日量 ${rTxt} 倍（缩量）却收涨 ${chgTxt}，上攻缺乏量能确认、买盘不足，谨防冲高回落。`; }
      else if (chg < 0) { tone = 'neutral'; tag = '缩量下跌'; verdict = `今日量 ${rTxt} 倍（缩量）且收跌 ${chgTxt}，抛压衰减、杀跌动能有限，不是放量出逃。`; }
      else { verdict = `今日量 ${rTxt} 倍（缩量）且价格平盘，观望情绪浓。`; }
    } else {
      verdict = `今日量 ${rTxt} 倍，与前20日常态接近（平量）；收${chg > 0 ? '涨' : chg < 0 ? '跌' : '平'} ${chgTxt}，方向主要由价格本身决定，量能未给额外确认。`;
    }
    return `<div class="cm-interpret-panel" data-cm-interpret="1"${o.id ? ` data-interpret-id="${esc(o.id)}"` : ''}${o.open ? '' : ' hidden'}>`
      + `<div class="cmi-head">数值解读逻辑<span class="cmi-head-sub">20日均量比 = 当日成交量 ÷ 前20日均量（不含当日）</span></div>`
      + `<div class="cmi-rows">${rows}</div>`
      + `<div class="cmi-foot">仅高亮行是当前命中判定（当前 ${esc(rTxt)} 倍，${esc(band.label)}）；其余为参考说明。</div>`
      + `<div class="cmi-today">`
      + `<div class="cmi-today-title">区分同是放量，结构好不好 · 结合当日涨跌判定</div>`
      + `<div class="cmi-facts">`
      + `<div class="cmi-fact"><span>20日均量比</span><b>${esc(rTxt)}</b><em>${esc(band.label)}</em></div>`
      + `<div class="cmi-fact"><span>当日涨跌</span><b>${esc(chgTxt)}</b><em>红涨绿跌</em></div>`
      + `</div>`
      + `<div class="cmi-verdict cmi-${tone}"><span class="cmi-verdict-tag">${tag}</span>${esc(verdict)}</div>`
      + `<div class="cmi-example">对照示例：A 票 1.8 倍 + 收涨 → 放量上涨、量价同向；B 票 0.6 倍 + 收涨 → 缩量上涨、买盘不足。</div>`
      + `</div>`
      + `<div class="cmi-caliber">口径说明：本卡 = 当日成交量 ÷ 前20日均量（不含当日），与全站量价判定、135 格归格统一同源；放量 &gt;${R20_AMP} / 平量 ${R20_SHRINK}~${R20_AMP} / 缩量 &lt;${R20_SHRINK} 与 lib/volumeCaliber.js 同值。与「20日涨跌日量能比」（近20日涨日均量 ÷ 跌日均量）是不同分母的独立口径，数值不应相等；盘中成交量为半天累计、收盘后以全日成交量定论。</div>`
      + `</div>`;
  }

  return { esc, ratioBand, signalBias, combine, buildTrigger, buildPanel, buildRatio20Panel, ratio20Band, R20_AMP, R20_SHRINK, EQ_LO, EQ_HI };
})();

// [第13条 重开第2轮·S2] 多空拆解（纯数据）：固定五键白名单，scoreBreakdown 是稀疏数组——
// 一律按 key 查、禁止按下标取（000902 就缺 obv 键）。缺键输出「—」，不臆造分数。
const BREAKDOWN_KEYS = [
  ['volumePrice', '量价'], ['net5d', '净额'], ['obv', 'OBV'], ['vr', 'VR'], ['margin', '融资'],
];
function buildBreakdownItems(conclusion) {
  const arr = conclusion && Array.isArray(conclusion.scoreBreakdown) ? conclusion.scoreBreakdown : null;
  if (!arr) return null;
  const map = {};
  for (const it of arr) {
    if (it && typeof it.key === 'string') map[it.key] = it;
  }
  return BREAKDOWN_KEYS.map(([key, label]) => {
    const it = map[key];
    if (!it) return { key, label, display: '—', tone: 'muted' };
    const n = (typeof it.score === 'number' && isFinite(it.score)) ? it.score : null;
    const base = n === null ? '—' : (n > 0 ? '+' + n : String(n));
    const note = typeof it.note === 'string' ? it.note : '';
    let display = base;
    if (it.capped === true) display = base + '（已封顶）';
    else if (note && note.includes('不计强度分')) display = base + '（估算·不计分）';
    else if (it.raw && it.raw !== '—') display = base + '（' + it.raw + '）';
    return {
      key, label, display, raw: it.raw || null,
      tone: n === null ? 'muted' : (n > 0 ? 'bull' : n < 0 ? 'bear' : 'neutral'),
    };
  });
}

// [第63条 S3] 加权计分网格：11 格展示数据，由后端 digest.items 直接映射，前端不做任何判定。
// 三态必须分清：缺数据「—（未取到）」、有值但不计分（MFI）「不计分」、计分项出分数。
function buildDigestItems(digest) {
  if (!digest || !Array.isArray(digest.items)) return null;
  return digest.items.map((it) => {
    const missing = it.missing === true;
    const counted = typeof it.weight === 'number' && it.weight > 0 && !missing;
    let display;
    if (missing) display = '—（未取到）';
    else if (!counted) display = '不计分';
    else {
      const p = (typeof it.points === 'number' && isFinite(it.points)) ? it.points : 0;
      display = (p > 0 ? '+' : '') + (Number.isInteger(p) ? String(p) : p.toFixed(1));
    }
    const tone = (missing || !counted) ? 'neutral'
      : (it.points > 0 ? 'bull' : it.points < 0 ? 'bear' : 'neutral');
    // [第68条 20261214d] MFI 格的悬停文本统一取 MFI_HINT 全文（与 MFI 瓦片同一常量、零改写），
    // 不再采用后端旧 note（那句末段是套娃：在格里提示去看自己的悬停）。
    const note = it.key === 'mfi' ? MFI_HINT : (it.note || null);
    return {
      key: it.key,
      label: it.label || it.key,
      raw: it.raw || '—',
      weight: it.weight,
      points: it.points,
      display,
      missing,
      counted,
      tone,
      note,
    };
  });
}

// 20261212f（第 56 条 S1）：MFI 着色的唯一真值源。
// 反转语义（用户 2026-12-12 裁定）：超买（MFI>80）→bear 绿、超卖（MFI<20）→bull 红；
// 资金流入/流出/中性沿用原正则口径。80/50/40/20 只在 lib/capitalFlow.js:652-657 判定，前端不得再判一遍。
// 结论卡 rows（buildConclusionParts）与指标网格卡（renderVolIndicators）都必须调这里，禁止出现第二份实现。
function mfiTone(signal) {
  const s = String(signal == null ? '' : signal);
  if (s === '超卖') return 'bull';
  if (s === '超买') return 'bear';
  if (/流入|多/.test(s)) return 'bull';
  if (/流出|空/.test(s)) return 'bear';
  return 'neutral';
}
function mfiSignalClass(signal) {
  const tone = mfiTone(signal);
  return tone === 'bull' ? 'cap-pos' : tone === 'bear' ? 'cap-neg' : '';
}

// [第63条 S4] 第 56 条写在结论卡底部的两句 MFI 长文，整体迁到 MFI 瓦片的悬停提醒。
// 用户原话：「MFI 两段长文直接做成 mfi 卡片的悬停提醒就好」。文本零改写，只换承载位置。
const MFI_HINT = 'MFI 不纳入打分：与 OBV、VR 同属量价资金族，是震荡指标、带反转属性——MFI>80 是超买，往往意味着短线见顶（该扣分而不是加分）；MFI<20 是超卖，可能是见底（该加分）。\n'
  + '注：「该扣分/该加分」说的是反转属性的应然方向，本卡不据此实际加减分。颜色：MFI 在 50-80 为「资金流入」档显红，按 A 股涨红跌绿标示资金流入方向，不代表判定为利好；只有超买（>80）按反转语义判绿、超卖（<20）判红。';

const CapitalCharts = {
  instances: {},

  // 20260916：统一的容错 init —— ECharts（本地 vendor/echarts.min.js）缺失/未就绪时不再抛错中断
  // 整个 renderAll，只在该容器内提示，其余图表继续渲染。
  _safeInit(id) {
    const el = document.getElementById(id);
    if (!el) return null;
    if (typeof echarts === 'undefined') {
      el.innerHTML = '<div class="data-empty">⚠️ 图表库（ECharts）未加载成功，请检查网络后刷新页面。</div>';
      return null;
    }
    try {
      let chart = echarts.init(el, 'softDark');
      if (window.SA_CHART) chart = SA_CHART.attach(chart); // setOption 自动过视觉修补
      return chart;
    }
    catch (e) {
      console.error('Capital chart init error:', id, e);
      el.innerHTML = `<div class="data-empty">图表渲染失败（${(e && e.message) || e}）。</div>`;
      return null;
    }
  },

  disposeAll() {
    Object.values(this.instances).forEach(c => { try { c.dispose(); } catch {} });
    this.instances = {};
  },

  renderAll(data) {
    this.disposeAll();

    if (!data) return;

    this.lastData = data;
    // 20261024i：量价关系分析已合并进「量能分析」卡（app.renderVolumeEngine），
    // 原独立 #capVolumePrice 卡已删除，此处不再单独渲染（renderVolumePrice 保留以兼容/单测）。
    this.renderMoneyFlow(data.moneyFlow);
    this.renderFlowSummary(data.moneyFlow?.summary, data.moneyFlow?.source, data.moneyFlow);
    // 20261103m：每日量比趋势（用户指令：主力资金流向卡正下方，记录每日量比变化）
    this.renderVolRatio(data.volumeIndicators);
    this.renderVolIndicators(data.volumeIndicators);
    this.renderOBV(data.volumeIndicators);
    this.renderVR(data.volumeIndicators);
    this.renderVolume(data.volumeIndicators);
    this.renderMargin(data.marginTrading);
    this.renderMarginSummary(data.marginTrading);
    // 20261101k：「资金量能综合判断」卡上移进「量能分析」卡（app.renderVolumeEngine 调
    // buildConclusionParts），原 #capConclusion 独立卡删除，此处不再渲染。
  },

  // ── [20261109d] 每日20日量能比趋势（原 20261103m「每日量比趋势」，用户指令改为 ÷20 口径）──
  //   数据口径：当日成交量 ÷ 前 20 日均量（**不含当日**），与判定层 ratio20（lib/volumeCaliber.js /
  //   volumeEngine.avgOf(20)）同源；量能缺失 → null（不臆造）。
  //   阈值（与全工作台唯一真值源一致）：>1.3 放量、<0.8 缩量 → 图上画阈值虚线。
  //   ⚠️ 量能阈值参考线 ≠ 方向信号：放量/缩量仅表示量能高低、不判利好/利空 → 颜色用琥珀橙中性色，
  //   禁止红绿方向色（颜色语义铁律）。
  //   序列由后端 volumeIndicators.series.ratio20Series 用完整历史（~320 根）预计算并切片到近 60 日，
  //   前端优先直接消费；computeVolRatioSeries 仅作前端兜底（老后端无此字段时本地用 volumes 重算）。
  computeVolRatioSeries(volumes) {
    const vols = Array.isArray(volumes) ? volumes : [];
    return vols.map((v, i) => {
      if (i < 20 || v == null || !(v > 0)) return null;
      let sum = 0, ok = true;
      for (let k = i - 20; k < i; k++) {
        const p = vols[k];
        if (p == null || !(p > 0)) { ok = false; break; }
        sum += p;
      }
      if (!ok || !(sum > 0)) return null;
      return Math.round((v / (sum / 20)) * 100) / 100;
    });
  },

  renderVolRatio(vi) {
    const el = document.getElementById('capVolRatioChart');
    if (!el || !vi) return;
    const s = vi.series;
    if (!s || !Array.isArray(s.dates) || s.dates.length === 0) return;
    const chart = this._safeInit('capVolRatioChart');
    if (!chart) return;
    this.instances.volRatio = chart;
    // 优先消费后端用完整历史预计算的 ÷20 序列（同源、无空窗）；老后端兜底用 volumes 本地算
    const ratios = (Array.isArray(s.ratio20Series) && s.ratio20Series.length === s.dates.length)
      ? s.ratio20Series
      : this.computeVolRatioSeries(s.volumes);
    const dates = s.dates;
    const last = ratios[ratios.length - 1];
    chart.setOption({
      title: { text: `20日量能比 = 当日量 ÷ 前20日均量（不含当日）· 最新 ${last == null ? '—' : last}`, left: 'center', top: 2, textStyle: { fontSize: 10, color: '#8b939c', fontWeight: 'normal' } },
      tooltip: {
        trigger: 'axis',
        formatter: (ps) => {
          const p = Array.isArray(ps) ? ps[0] : ps;
          if (!p || p.value == null) return `${p && p.axisValue || ''}<br/>20日量能比：数据不足`;
          const v = Number(p.value);
          const tier = v > 1.3 ? '放量' : v < 0.8 ? '缩量' : '平量';
          return `${p.axisValue}<br/>20日量能比：<b>${v.toFixed(2)}</b>（${tier}）`;
        },
      },
      grid: { left: '8%', right: '5%', bottom: '10%', top: '24%' },
      xAxis: { type: 'category', data: dates, axisLabel: { rotate: 45, fontSize: 10 } },
      yAxis: { type: 'value', scale: true, name: '20日量能比', axisLabel: { formatter: v => Number(v).toFixed(1) } },
      series: [
        {
          name: '20日量能比', type: 'line', data: ratios, smooth: true, symbol: 'circle', symbolSize: 4,
          lineStyle: { width: 2, color: '#F5A524' }, itemStyle: { color: '#F5A524' },
          connectNulls: false,
          markLine: {
            silent: true, symbol: 'none',
            lineStyle: { type: 'dashed', width: 1 },
            label: { fontSize: 10, formatter: (p) => p.name },
            data: [
              // 放量 / 缩量是量能阈值参考线，不等于利好/利空 → 琥珀橙（颜色语义铁律）
              { name: '放量 1.3', yAxis: 1.3, lineStyle: { color: 'rgba(240,185,123,0.55)' }, label: { color: 'rgba(240,185,123,0.85)' } },
              { name: '缩量 0.8', yAxis: 0.8, lineStyle: { color: 'rgba(217,166,102,0.55)' }, label: { color: 'rgba(217,166,102,0.85)' } },
            ],
          },
        },
      ],
    });
  },

  renderVolumePrice(vi) {
    const el = document.getElementById('capVolumePrice');
    if (!el) return; // 20261024i：卡片已合并进「量能分析」，元素不存在时安全退出
    if (!vi || !vi.volumePrice) {
      el.innerHTML = '<p style="color:var(--text-secondary);text-align:center;padding:20px;">暂无数据</p>';
      return;
    }
    const vp = vi.volumePrice;
    const lastDate = vi.series?.dates?.length ? vi.series.dates[vi.series.dates.length - 1] : '';
    const dateNote = lastDate ? `统计截止 ${lastDate} · K线 · 本地计算` : 'K线 · 本地计算';
    // 20260902m：主信号为当日量价口径；涨跌配色红涨绿跌
    const signalClass = {
      '放量上涨': 'cap-positive',
      '量价齐升': 'cap-positive',
      '大涨平量': 'cap-neutral',
      '温和上涨': 'cap-positive',
      '缩量上涨': 'cap-negative',
      '地量上涨': 'cap-neutral',
      '巨量下跌': 'cap-negative',
      '放量下跌': 'cap-negative',
      '显著下跌': 'cap-negative',
      '缩量下跌': 'cap-negative',
      '地量下跌': 'cap-negative',
      '温和回调': 'cap-neutral',
      '缩量回调': 'cap-neutral',
      '地量回调': 'cap-neutral',
      '量价平衡': 'cap-neutral',
      // 20261106o：震荡档（与 135 格走势档同源）一律中性色——震荡=观察，无方向语义
      '巨量震荡': 'cap-neutral',
      '放量震荡': 'cap-neutral',
      '平量震荡': 'cap-neutral',
      '缩量震荡': 'cap-neutral',
      '地量震荡': 'cap-neutral',
    };
    const dayPct = typeof vp.dayChangePct === 'number' ? vp.dayChangePct : null;
    const dayPctHtml = dayPct !== null
      ? `<span class="cm-value ${dayPct > 0 ? 'cap-pos' : dayPct < 0 ? 'cap-neg' : ''}">${dayPct > 0 ? '+' : ''}${dayPct.toFixed(2)}%</span>`
      : '<span class="cm-value">--</span>';
    const dayVolRatio = typeof vp.dayVolRatio === 'number' ? vp.dayVolRatio : null;
    // 20261017i：统一量能口径。此前本卡用「当日量 ÷ 前20日均量」判放量/缩量，
    // 量能分析卡（引擎）用「÷5日均量 + 60日均量确认」，两处各算一套导致同屏互斥。
    // 现两卡均引自引擎 unifiedTier，此处优先显示统一口径并显示口径来源；
    // 未接入引擎（unified 为 null）时退回原 20 日口径，行为与改动前一致。
    const un = vp.unified || null;
    const ratioVal = (un && typeof un.ratio5 === 'number') ? un.ratio5 : dayVolRatio;
    const ratioLabel = un ? '量比(÷5日均量)' : '今日量比';
    const ratioCls = ratioVal !== null ? (ratioVal > 1.3 ? 'cap-pos' : (ratioVal < 0.7 ? 'cap-neg' : '')) : '';
    // 20261106d（用户截图指令）：20日涨跌日卡按「涨天数 vs 跌天数」着色——涨多红、跌多绿、持平中性。
    // 全站红涨绿跌语义；与「20日净涨跌」的数值方向色同源（cap-pos / cap-neg）。
    const daysCls = (typeof vp.upDays === 'number' && typeof vp.downDays === 'number')
      ? (vp.upDays > vp.downDays ? 'cap-pos' : vp.upDays < vp.downDays ? 'cap-neg' : '') : '';
    const basisNote = un
      ? `量能口径（与「量能分析」同源）：${un.basis}${un.confirm ? `　当前 60 日均量口径：${un.confirm}` : ''}${un.divergenceNote ? `　${un.divergenceNote}` : ''}`
      : '';
    // 20261106f：数值解读下拉面板。展开状态在静默轮询 innerHTML 全量重建前读取、重建后恢复，
    // 避免每 60s 刷新把用户点开的面板自动收起（20261104j 轮询渲染铁律同源）。
    const interpretOpen = !!el.querySelector('.cm-interpret-panel[data-cm-interpret]:not([data-interpret-id]):not([hidden])');
    const interpretTrigger = VpRatioInterpret.buildTrigger(interpretOpen);
    const interpretPanel = VpRatioInterpret.buildPanel(vp, { open: interpretOpen });
    // [任务卡 #022] 兼容路径同步新增「20日均量比」卡：unified.ratio20 优先，回退 ratio20Series 末值。
    const r20Open = !!el.querySelector('.cm-interpret-panel[data-interpret-id="r20"]:not([hidden])');
    const r20Trigger = VpRatioInterpret.buildTrigger(r20Open, 'r20');
    const s20 = vi.series || null;
    const series20 = s20 && Array.isArray(s20.ratio20Series) ? s20.ratio20Series : [];
    const r20FromSeries = series20.length ? series20[series20.length - 1] : null;
    const un20 = vp.unified || null;
    const r20Val = (un20 && typeof un20.ratio20 === 'number') ? un20.ratio20
      : (typeof r20FromSeries === 'number' ? r20FromSeries : null);
    const r20Panel = VpRatioInterpret.buildRatio20Panel(r20Val, dayPct, { open: r20Open, id: 'r20' });
    el.innerHTML = `
      <div class="cap-signal-box ${signalClass[vp.signal] || ''}">
        <div class="cap-signal-label">量价信号（当日）</div>
        <div class="cap-signal-value">${vp.signal}</div>
        <div class="cap-signal-desc">${vp.description}</div>
      </div>
      <div class="cap-metrics-row">
        <div class="cap-metric cm-has-interpret"><span class="cm-label" title="当日成交量 ÷ 前20日均量（不含当日），全站量价判定统一口径">20日均量比${r20Trigger}</span><span class="cm-value ${r20Val !== null ? (r20Val > 1.3 ? 'cap-pos' : r20Val < 0.8 ? 'cap-neg' : '') : ''}">${r20Val !== null ? r20Val.toFixed(2) : '--'}<span class="cm-sub" title="当日成交量 ÷ 前20日均量（不含当日）；放量 >1.3 / 平量 0.8~1.3 / 缩量 <0.8">当日量 ÷ 前20日均量</span></span></div>
        <div class="cap-metric"><span class="cm-label">今日涨跌</span>${dayPctHtml}</div>
        <div class="cap-metric"><span class="cm-label">${ratioLabel}</span><span class="cm-value ${ratioCls}">${ratioVal !== null ? ratioVal.toFixed(2) : '--'}</span></div>
        <div class="cap-metric"><span class="cm-label" title="近20日上涨天数 / 下跌天数；涨天数多于跌天数标红，反之标绿（全站红涨绿跌）">20日涨跌日</span><span class="cm-value ${daysCls}">${vp.upDays}天/${vp.downDays}天</span></div>
        <div class="cap-metric cm-has-interpret"><span class="cm-label" title="近20日上涨日均量 ÷ 下跌日均量，衡量量价健康度（与「量价判定」⑤量价健康度同源）">20日涨跌日量能比${interpretTrigger}</span><span class="cm-value ${vp.ratio > 1 ? 'cap-pos' : 'cap-neg'}">${vp.ratio}<span class="cm-sub" title="近20日上涨日平均成交量 ÷ 下跌日平均成交量 = ${vp.ratio}；≥1.15 视为量价健康">近20日涨日均量 ÷ 跌日均量</span></span></div>
        <div class="cap-metric"><span class="cm-label">20日净涨跌</span><span class="cm-value ${vp.netChangePct > 0 ? 'cap-pos' : vp.netChangePct < 0 ? 'cap-neg' : ''}">${vp.netChangePct > 0 ? '+' : ''}${vp.netChangePct}%</span></div>
        <div class="cap-metric"><span class="cm-label">量能热度</span><span class="cm-value">${vp.heatLevel || '--'}</span></div>
      </div>
      ${r20Panel}
      ${interpretPanel}
      <div class="cap-date-note">${dateNote}${basisNote ? `<br>${basisNote}` : ''}</div>
    `;
  },

  renderMoneyFlow(mf) {
    const el = document.getElementById('capMoneyFlowChart');
    if (!el) return;
    const daily = mf?.daily || [];
    if (daily.length === 0) {
      el.innerHTML = '<p style="color:var(--text-secondary);text-align:center;padding:40px;">暂无资金流向数据</p>';
      return;
    }

    // [第22条 20261205d] 资金流口径由「东财主力 f62」改「新浪四档 + 全单净额」。
    // [第27条 20261206d] 图表已只留主力单系列：原「netAmount 全单主柱 + 四档线」全部裁掉，
    // 主力柱升为主系列。全单/四档数据仍在库与接口里（第 23 条 v4 档 `direction` 受保护，前端零消费）。
    // [第24条 20261206b] 主力净额来自外部回补的逐日 mainNet，`getDaysMerged` 已逐行带出该字段（免后端）。
    // 缺数日 data 置 null（禁止填 0 或部分和）；3D 分支经 bar3D 的 keepNull 保留该语义。
    const isUnavailable = mf?.source === 'unavailable';
    const sourceBadge = isUnavailable
      ? '<span style="display:inline-block;margin-left:8px;padding:2px 8px;border-radius:4px;background:rgba(239,68,68,0.15);color:#ef4444;font-size:11px;">资金流不可用</span>'
      : '<span style="display:inline-block;margin-left:8px;padding:2px 8px;border-radius:4px;background:rgba(59,130,246,0.15);color:#3B82F6;font-size:11px;">外部回补主力</span>';

    const chart = this._safeInit('capMoneyFlowChart');
    if (!chart) return;
    this.instances.moneyFlow = chart;

    const toYi = (v) => (typeof v === 'number' && isFinite(v)) ? Math.round(v / 1e8 * 100) / 100 : null;
    const dates = daily.map(d => d.date);
    // [第27条 20261206d] 全单净额与四档（netAmount/superLarge/large/medium/small）的 daily.map 已删：
    // 用户要求图表只留主力净流向，这些数组不再有任何 series 消费（数据仍由 summarizeMoneyFlow 产出、仍在接口里）。
    // 主力净额：缺数日保持 null，交给图表现 null（2D）或 keepNull 跳过（3D）
    const mainNet = daily.map(d => toYi(d.mainNet));
    // [第27条 20261206d] 单系列：原 6 项缩为 1 项（第 24 条的 0-4 索引随全单/四档裁剪一并取消）。
    const SERIES_NAMES = ['主力净额（实心）'];

    // 角落副标注：覆盖区间必须按 mainNetMeta 动态实算，禁止写死「20 个交易日」（第 23 条 Q3 同款纪律）；
    // 文案要能承受将来时——回补只到 lastDate，之后主力柱断档属如实呈现。
    const _meta = (mf && mf.mainNetMeta) || null;
    // [第39条 20261209a] 主力来源二态：em-api（东财 fflow/kline 自动取数）/ 外部回补（人工抄录）。
    // 角标必须随来源走，不能把「机器取」标成「人抄」。
    const _auto = !!(_meta && _meta.autoFetched);
    const _srcName = _auto ? '东财API自动取数' : '外部回补';
    const mainNote = (_meta && _meta.available)
      ? (_auto
        ? `主力为东财API自动取数，覆盖 ${_meta.firstDate}~${_meta.lastDate}（${_meta.days} 个交易日），此后待下一次回补（fflow/kline，定稿后取）`
        : `主力为外部回补，覆盖 ${_meta.firstDate}~${_meta.lastDate}（${_meta.days} 个交易日），此后待下一次回补${_meta.approx ? '；按亿两位小数抄录，含舍入' : ''}`)
      : '主力回补未覆盖，主力柱暂不显示';
    const unavailTitle = {
      text: isUnavailable ? '资金流向（源不可用）' : '',
      subtext: mainNote,
      left: 'center',
      top: 0,
      textStyle: { fontSize: 12, color: isUnavailable ? '#ef4444' : 'rgba(201,209,217,0.85)' },
      subtextStyle: { fontSize: 10, color: '#8B949E' },
    };

    let moneyOpt;
    const estTitle = unavailTitle;
    const use3D = !!(window.SA3D && SA3D.glb());
    if (use3D) {
      moneyOpt = SA3D.bar3D({
        xData: dates,
        yName: '亿元',
        unit: ' 亿',
        title: estTitle,
        series: [
          // [第27条 20261206d] 只保留主力单系列：全单柱与四档线已按用户要求裁掉，主力柱升为 SERIES_NAMES[0]。
          // 单系列无需 offsetY（去掉即回 bar3D 默认布局，maxOY=0 时不传 yCat）；keepNull 必须保留——
          // 缺数日不产 0 高度柱是第 24 条 AC-1 纪律，不随系列裁剪一并丢掉。
          {
            name: SERIES_NAMES[0], data: mainNet, barSize: [10, 10], keepNull: true,
            color: function (v) { return v >= 0 ? '#F6465D' : '#0ECB81'; },
          },
        ],
        legend: { data: SERIES_NAMES, top: 28, left: 'center', itemWidth: 14, itemHeight: 10, textStyle: { fontSize: 11 } },
        view: { alpha: 14, beta: -32, distance: 240 },
      });
      moneyOpt.tooltip.axisPointer = undefined;
    } else {
      moneyOpt = {
        title: estTitle,
        tooltip: { trigger: 'axis', axisPointer: { type: 'cross' } },
        legend: { data: SERIES_NAMES, top: 28, left: 'center', itemWidth: 14, itemHeight: 10, textStyle: { fontSize: 11 } },
        grid: { left: '8%', right: '5%', bottom: '10%', top: '24%' },
        xAxis: { type: 'category', data: dates, axisLabel: { rotate: 45, fontSize: 10 } },
        yAxis: { type: 'value', name: '亿元', axisLabel: { formatter: '{value}' } },
        series: [
          // [第27条 20261206d] 只保留主力单系列（全单柱与四档线已裁）；宽度取原全单柱 18（单系列 12 偏窄）。
          // 实心色保留（同色系靠明度区分，不引入第 6 色相）；缺数日为 null，ECharts 不渲染柱体（不填 0）。
          {
            name: SERIES_NAMES[0], type: 'bar', data: mainNet, barMaxWidth: 18,
            itemStyle: {
              color: function(p) { return p.value >= 0 ? '#F6465D' : '#0ECB81'; },
              borderRadius: [2, 2, 0, 0],
            },
          },
        ],
      };
    }
    chart.setOption(moneyOpt);

    // Add source badge to the section header
    const sectionEl = el.closest('.cap-section');
    if (sectionEl) {
      const titleEl = sectionEl.querySelector('.cap-section-title');
      if (titleEl && !titleEl.querySelector('.source-badge')) {
        const badge = document.createElement('span');
        badge.className = 'source-badge';
        badge.innerHTML = sourceBadge;
        titleEl.appendChild(badge);
      }
    }
  },

  renderFlowSummary(summary, source, mf) {
    const el = document.getElementById('capFlowSummary');
    if (!el) return;
    if (!summary) {
      el.innerHTML = '<p style="color:var(--text-secondary);text-align:center;padding:20px;">暂无数据</p>';
      return;
    }

    // [第22条 20261205d] 表内口径改「全单净额」，并按 [G2] 未满窗口显式 `--`：
    // 原实现对不存在的周期直接渲染 data.mainNet（undefined → 「undefined亿」），把「缺」写成「有」。
    // [第23条 20261206a] 主力净额走外部回补独立源，与全单净额**分列展示、互不顶替**；
    // 主力列带「外部回补」角标，601318 这类亿级近似值再加「近似」。
    const lastDate = summary.recent5?.length ? summary.recent5[summary.recent5.length - 1].date : '';
    const meta = (mf && mf.mainNetMeta) ? mf.mainNetMeta : null;
    // [第45条 S2 20261211d] 窗口锚点＝最近已定稿交易日（后端 asOf），今日未定稿行不进累计。
    const intraday = (mf && mf.intraday) ? mf.intraday : null;
    const asOfShown = (summary && summary.asOf) ? summary.asOf : lastDate;
    const mainAvail = !!(meta && meta.available);
    const approx = !!(meta && meta.approx);
    // [第39条 20261209a] 来源角标：em-api 与人工抄录分开，标题/角标不共用一套文案。
    const autoFetch = !!(meta && meta.autoFetched);
    const srcName = autoFetch ? '东财API自动取数' : '外部回补';
    const covText = (meta && meta.firstDate && meta.lastDate)
      ? `${meta.firstDate} ~ ${meta.lastDate}（${meta.days} 个交易日）` : '';
    // [第27条 20261206d] 顶部说明只说主力覆盖：原「新浪资金流四档 · 本地逐日账本」与 mf.actualDays 账本天数已移除。
    // 理由：去全单后若仍显示四档积累天数，用户会把「四档攒了 N 天」误读成「主力覆盖 N 天」。
    // 「已积累」改取 mainNetMeta.days（与 covText 同源、不写死）；主力未回补时不显示天数。
    const daysText = (mainAvail && meta && typeof meta.days === 'number') ? `已积累 ${meta.days} 个交易日` : '主力未回补';
    let dateNote = `${asOfShown ? `截止 ${asOfShown} · ` : ''}${daysText}`;
    if (mainAvail) dateNote += ` · 主力：${srcName} ${covText}${approx ? '（亿级两位小数近似）' : ''}`;
    if (source === 'unavailable') dateNote += ' · 源不可用（东财主力源封锁）';
    // [第45条 S2] 止血文案：今日未到 15:40 定稿线时，明确告知「今日这一格稍后自己会补」，别让人以为断源
    if (intraday && intraday.date) dateNote += ` · 今日（${intraday.date}）主力数据 15:40 自动取数后更新`;
    const fmtYi = (v) => ((typeof v === 'number' && isFinite(v)) ? `${v > 0 ? '+' : ''}${v}亿` : '--');
    const mutedStyle = 'color:var(--text-secondary)';
    const badgeStyle = 'font-size:11px;font-weight:400;opacity:.8;margin-left:4px;border:1px solid currentColor;border-radius:3px;padding:0 3px;white-space:nowrap;';
    const mainBadge = mainAvail ? `<span style="${badgeStyle}">${srcName}${approx ? '·近似' : ''}</span>` : '';
    // [第25条 20261206c] 主力方向取值（07 §〇③ 裁决：前端必须容错旧接口）。
    // 三值判据与后端 capitalFlow.mainDirOf 逐字同义：只认显示值（亿元两位小数），0 或非数 → null。
    // 注意：入参是 mainNet 的显示值（后端已换算），不是原始元值——否则 0.00 会配上一个方向，自相矛盾。
    const mainDirOf = (v) => ((typeof v === 'number' && isFinite(v) && v !== 0) ? (v > 0 ? '净流入' : '净流出') : null);
    // 正式字段在位就信它（含显式 null = 主力净额为 0）；字段缺失（旧缓存/半发布）才按 mainNet 符号兜底。
    const mainDirOfRow = (o) => {
      if (!o) return null;
      if (Object.prototype.hasOwnProperty.call(o, 'mainDirection')) return o.mainDirection || null;
      return mainDirOf(o.mainNet);
    };
    // 主力方向单元格：有方向按红涨绿跌着色；null 给 `--`（标题区分「为 0」与「数据不齐」两种原因）。
    const mainDirCellOf = (dir, titleWhenNull, titleWhenZero) => {
      if (dir === '净流入' || dir === '净流出') {
        return `<span class="${dir === '净流入' ? 'cap-pos' : 'cap-neg'}">${dir}</span>`;
      }
      const t = titleWhenZero && typeof titleWhenZero === 'string' ? titleWhenZero : titleWhenNull;
      return `<span style="${mutedStyle}" title="${t}">--</span>`;
    };

    let html = `<div class="cap-date-note">${dateNote}</div>`;
    html += '<div class="cap-table">';
    html += '<div class="cap-table-header"><span>周期</span><span>主力净额</span><span>主力方向</span></div>';
    for (const period of ['5d', '10d', '20d', '60d']) {
      const data = summary.summary ? summary.summary[period] : null;
      const periodLabel = { '5d': '近5日', '10d': '近10日', '20d': '近20日', '60d': '近60日' }[period];
      // [第27条 20261206d] hasNet 随全单净额列一并移除（本块内已无消费方）。
      const hasMain = !!(data && typeof data.mainNet === 'number' && isFinite(data.mainNet));
      if (!data) {
        // [第27条 20261206d] 单列化：只保留主力方向列写「未满窗口」，不再出现两个「未满窗口」。
        html += `<div class="cap-table-row"><span>${periodLabel}</span><span style="${mutedStyle}">--</span><span style="${mutedStyle}">未满窗口</span></div>`;
        continue;
      }
      // [第27条 20261206d] netCell（全单净额）与 dirCell（全单方向）已删，只留主力两列。
      const mainCell = hasMain
        ? `<span class="${data.mainNet > 0 ? 'cap-pos' : 'cap-neg'}">${fmtYi(data.mainNet)}${mainBadge}</span>`
        : `<span style="${mutedStyle}" title="该窗口主力数据不齐">--</span>`;
      // [第25条 20261206c] 主力方向独立成列（07 §〇① 裁决：不做同格双段）。
      // 取值走 mainDirOfRow（正式字段优先、旧结构兜底）；0 值给 `--` 并说明「为 0」而非「无数据」。
      const mainDir = mainDirOfRow(data);
      const mainDirCell = hasMain
        ? (mainDir
          ? `<span class="${mainDir === '净流入' ? 'cap-pos' : 'cap-neg'}" title="口径=外部回补（东方财富网页人工抄录），非新浪四档">${mainDir}</span>`
          : `<span style="${mutedStyle}" title="主力净额为 0，方向无意义">--</span>`)
        : `<span style="${mutedStyle}" title="该窗口主力数据不齐">--</span>`;
      html += `<div class="cap-table-row"><span>${periodLabel}</span>${mainCell}${mainDirCell}</div>`;
    }
    html += '</div>';

    html += '<div class="cap-recent-title">最近5日明细</div>';
    html += '<div class="cap-table">';
    html += '<div class="cap-table-header"><span>日期</span><span>主力净额</span><span>主力方向</span></div>';
    for (const d of (summary.recent5 || [])) {
      // [第27条 20261206d] dirClass（全单方向着色）与 hasNet 随全单两列一并移除。
      // [第24条 20261206b] 明细表主力列改真实值：后端 recent5 已补 mainNet 字段。
      // 旧实现恒渲染 '—' + title「主力见上方周期行」，在主力有 20 天逐日值后已成废话。
      const hasMain = typeof d.mainNet === 'number' && isFinite(d.mainNet);
      const mainCls = hasMain ? (d.mainNet > 0 ? 'cap-pos' : 'cap-neg') : '';
      const mainCell = hasMain
        ? `<span class="${mainCls}" title="口径=外部回补（东方财富网页人工抄录），非新浪四档">${fmtYi(d.mainNet)}</span>`
        : `<span style="${mutedStyle}" title="该日主力无回补数据">--</span>`;
      // [第25条 20261206c] 主力方向独立成列（第27条起为明细表最后一列，全单方向列已裁）。
      const mainDir = mainDirOfRow(d);
      const mainDirCell = hasMain
        ? (mainDir
          ? `<span class="${mainDir === '净流入' ? 'cap-pos' : 'cap-neg'}" title="口径=外部回补（东方财富网页人工抄录），非新浪四档">${mainDir}</span>`
          : `<span style="${mutedStyle}" title="主力净额为 0，方向无意义">--</span>`)
        : `<span style="${mutedStyle}" title="该日主力无回补数据">--</span>`;
      // [第27条 20261206d] 单列化：只留日期 + 主力净额 + 主力方向（全单净额 cell 与全单方向 cell 已删）。
      html += `<div class="cap-table-row"><span>${d.date}</span>` + mainCell + mainDirCell + `</div>`;
    }
    html += '</div>';

    el.innerHTML = html;
  },

  renderVolIndicators(vi) {
    const el = document.getElementById('capVolIndicators');
    if (!el || !vi) {
      el.innerHTML = '<p style="color:var(--text-secondary);text-align:center;padding:20px;">暂无数据</p>';
      return;
    }
    const ind = vi.indicators;
    const lastDate = vi.series?.dates?.length ? vi.series.dates[vi.series.dates.length - 1] : '';
    const dateNote = lastDate ? `截止 ${lastDate} · K线 · 本地计算` : 'K线 · 本地计算';
    const items = [
      { label: 'OBV能量潮', value: this.formatVol(ind.obv), trend: ind.obvTrend, trendClass: ind.obvTrend === '上升趋势' ? 'cap-pos' : ind.obvTrend === '下降趋势' ? 'cap-neg' : '' },
      { label: 'VR容量比率', value: ind.vr || '--', signal: ind.vrSignal, signalClass: ind.vrSignal.includes('多') ? 'cap-pos' : ind.vrSignal.includes('空') ? 'cap-neg' : '' },
      { label: 'MFI资金指数', value: ind.mfi || '--', signal: ind.mfiSignal, signalClass: mfiSignalClass(ind.mfiSignal), hint: MFI_HINT },
      { label: '5日均量', value: this.formatVol(ind.volMA5) },
      { label: '10日均量', value: this.formatVol(ind.volMA10) },
      { label: '20日均量', value: this.formatVol(ind.volMA20) },
      { label: '量比(3日/20日)', value: ind.volRatio, signalClass: ind.volRatio > 1.5 ? 'cap-pos' : ind.volRatio < 0.5 ? 'cap-neg' : '' },
      { label: '换手率', value: ind.turnover + '%' + (ind.turnoverAvg > 0 ? `（月均${ind.turnoverAvg}%）` : ''), level: ind.turnoverLevel, signalClass: (ind.turnoverRatio != null && ind.turnoverRatio > 1.5) ? 'cap-pos' : (ind.turnoverRatio != null && ind.turnoverRatio < 0.5 ? 'cap-neg' : '') },
    ];

    el.innerHTML = `<div class="cap-date-note">${dateNote}</div>` + items.map(i => `
      <div class="cap-indicator-item"${i.hint ? ` title="${i.hint.replace(/"/g, '&quot;')}"` : ''}>
        <span class="ci-label">${i.label}</span>
        <span class="ci-value ${i.trendClass || i.signalClass || ''}">${i.value}</span>
        ${i.trend ? `<span class="ci-signal ${i.trendClass}">${i.trend}</span>` : ''}
        ${i.signal ? `<span class="ci-signal ${i.signalClass}">${i.signal}</span>` : ''}
        ${i.level ? `<span class="ci-signal">${i.level}</span>` : ''}
      </div>
    `).join('');
  },

  renderOBV(vi) {
    const el = document.getElementById('capOBVChart');
    if (!el || !vi) return;
    const chart = this._safeInit('capOBVChart');
    if (!chart) return;
    this.instances.obv = chart;

    const s = vi.series;
    chart.setOption({
      tooltip: { trigger: 'axis' },
      grid: { left: '10%', right: '5%', bottom: '10%', top: '10%' },
      xAxis: { type: 'category', data: s.dates, axisLabel: { rotate: 45, fontSize: 10 } },
      yAxis: { type: 'value', scale: true, axisLabel: { formatter: v => CapitalCharts.formatVol(v) } },
      series: [{
        name: 'OBV', type: 'line', data: s.obv, smooth: true, symbol: 'none',
        areaStyle: { color: window.SA_CHART ? SA_CHART.grad('#3B82F6', 0.22, 0) : { opacity: 0.1 } },
        lineStyle: { width: 2, color: '#3B82F6' },
      }],
    });
  },

  renderVR(vi) {
    const el = document.getElementById('capVRChart');
    if (!el || !vi) return;
    const chart = this._safeInit('capVRChart');
    if (!chart) return;
    this.instances.vr = chart;

    const s = vi.series;
    chart.setOption({
      tooltip: { trigger: 'axis' },
      grid: { left: '10%', right: '5%', bottom: '10%', top: '10%' },
      xAxis: { type: 'category', data: s.dates, axisLabel: { rotate: 45, fontSize: 10 } },
      yAxis: { type: 'value', axisLabel: { formatter: '{value}' } },
      series: [{
        name: 'VR', type: 'line', data: s.vr, smooth: true,
        lineStyle: { width: 2, color: '#F5A524' },
        markLine: {
          data: [
            { yAxis: 200, lineStyle: { color: '#cf8e8e', type: 'dashed' }, label: { formatter: '超买200' } },
            { yAxis: 80, lineStyle: { color: '#8fb89a', type: 'dashed' }, label: { formatter: '超卖80' } },
          ],
        },
      }],
    });
  },

  renderVolume(vi) {
    const el = document.getElementById('capVolumeChart');
    if (!el || !vi) return;
    const chart = this._safeInit('capVolumeChart');
    if (!chart) return;
    this.instances.volume = chart;

    const s = vi.series;
    chart.setOption({
      tooltip: { trigger: 'axis' },
      legend: { data: ['成交量', 'MA5', 'MA10', 'MA20'], top: 0 },
      grid: { left: '8%', right: '5%', bottom: '10%', top: '15%' },
      xAxis: { type: 'category', data: s.dates, axisLabel: { rotate: 45, fontSize: 10 } },
      yAxis: { type: 'value', scale: true, axisLabel: { formatter: v => CapitalCharts.formatVol(v) } },
      series: [
        {
          name: '成交量', type: 'bar', data: s.volumes, barMaxWidth: 12,
          itemStyle: { color: 'rgba(59,130,246,0.60)', borderRadius: [2, 2, 0, 0] },
        },
        { name: 'MA5', type: 'line', data: s.volMA5, smooth: true, symbol: 'none', lineStyle: { width: 1.5, color: '#F5A524' } },
        { name: 'MA10', type: 'line', data: s.volMA10, smooth: true, symbol: 'none', lineStyle: { width: 1.5, color: '#A855F7' } },
        { name: 'MA20', type: 'line', data: s.volMA20, smooth: true, symbol: 'none', lineStyle: { width: 1.5, color: '#38BDF8' } },
      ],
    });
  },

  renderMargin(margin) {
    const el = document.getElementById('capMarginChart');
    if (!el) return;
    if (!margin || !margin.hasData) {
      el.innerHTML = (margin && margin.degraded)
        ? '<p style="color:var(--text-secondary);text-align:center;padding:40px;">融资融券数据获取超时（数据源响应慢），已降级跳过，其余维度正常。</p>'
        : '<p style="color:var(--text-secondary);text-align:center;padding:40px;">该股票暂无融资融券数据（可能非融资融券标的）</p>';
      return;
    }

    const chart = this._safeInit('capMarginChart');
    if (!chart) return;
    this.instances.margin = chart;

    const data = margin.data;
    const dates = data.map(d => d.tradeDate);
    const rzBalance = data.map(d => Math.round(d.rzBalance / 1e8 * 100) / 100);
    const rqBalance = data.map(d => Math.round(d.rqBalance / 1e8 * 100) / 100);

    let marginOpt;
    if (window.SA3D && SA3D.glb()) {
      marginOpt = SA3D.bar3D({
        xData: dates,
        yName: '亿元',
        unit: ' 亿',
        legend: { data: ['融资余额(亿)', '融券余额(亿)'], top: 0 },
        view: { alpha: 14, beta: -32, distance: 240 },
        series: [
          // [20261109b] 融资/融券余额是「存量序列」，不是方向信号 → 方案 A 亮蓝 / 琥珀橙，
          // 避免把「柱子是红色」误读成利好；该卡的增减方向语义由 renderMarginSummary 的 cap-pos/cap-neg 单独承担。
          { name: '融资余额(亿)', data: rzBalance, barSize: [16, 16], color: '#3B82F6' },
          { name: '融券余额(亿)', kind: 'line', data: rqBalance, color: '#F5A524' },
        ],
      });
      marginOpt.tooltip.axisPointer = undefined;
    } else {
      marginOpt = {
        tooltip: { trigger: 'axis' },
        legend: { data: ['融资余额(亿)', '融券余额(亿)'], top: 0 },
        grid: { left: '8%', right: '5%', bottom: '10%', top: '15%' },
        xAxis: { type: 'category', data: dates, axisLabel: { rotate: 45, fontSize: 10 } },
        yAxis: { type: 'value', scale: true, axisLabel: { formatter: '{value}' } },
        series: [
          {
            name: '融资余额(亿)', type: 'bar', data: rzBalance, barMaxWidth: 16,
            itemStyle: { color: 'rgba(59,130,246,0.78)', borderRadius: [2, 2, 0, 0] },
          },
          { name: '融券余额(亿)', type: 'line', data: rqBalance, smooth: true, symbol: 'none', lineStyle: { width: 2, color: '#F5A524' } },
        ],
      };
    }
    chart.setOption(marginOpt);
  },

  renderMarginSummary(margin) {
    const el = document.getElementById('capMarginSummary');
    if (!el) return;
    if (!margin || !margin.hasData) {
      el.innerHTML = (margin && margin.degraded)
        ? '<p style="color:var(--text-secondary);text-align:center;padding:20px;">融资融券数据获取超时，已降级（不影响资金量能/资金热度评分）</p>'
        : '<p style="color:var(--text-secondary);text-align:center;padding:20px;">暂无融资融券数据</p>';
      return;
    }
    const l = margin.latest;
    const lastDate = margin.data?.length ? margin.data[margin.data.length - 1].tradeDate : '';
    const dateNote = lastDate ? `截止 ${lastDate} · 东方财富融资融券` : '东方财富融资融券';
    const rzChangeClass = l.rzChange > 0 ? 'cap-pos' : l.rzChange < 0 ? 'cap-neg' : '';
    const rzNetBuyClass = l.rzNetBuy > 0 ? 'cap-pos' : l.rzNetBuy < 0 ? 'cap-neg' : '';
    const items = [
      { label: '融资余额', value: (l.rzBalance / 1e8).toFixed(2) + '亿', change: l.rzChange >= 0 ? '+' + (l.rzChange / 1e8).toFixed(2) + '亿' : (l.rzChange / 1e8).toFixed(2) + '亿', changeClass: rzChangeClass },
      { label: '融资买入额', value: (l.rzBuy / 1e8).toFixed(2) + '亿' },
      { label: '融资净买入', value: (l.rzNetBuy / 1e8).toFixed(2) + '亿', signalClass: rzNetBuyClass },
      { label: '融券余额', value: (l.rqBalance / 1e8).toFixed(2) + '亿', change: l.rqChange >= 0 ? '+' + (l.rqChange / 1e8).toFixed(2) + '亿' : (l.rqChange / 1e8).toFixed(2) + '亿', changeClass: l.rqChange > 0 ? 'cap-neg' : 'cap-pos' },
      { label: '融券余量', value: (l.rqVolume / 1e4).toFixed(0) + '万股' },
      { label: '融资融券余额', value: (l.rzrqBalance / 1e8).toFixed(2) + '亿' },
      { label: '占流通市值比', value: (l.rzRatio || 0).toFixed(2) + '%' },
      { label: '趋势', value: margin.trend, signalClass: margin.trend.includes('增加') ? 'cap-pos' : margin.trend.includes('减少') ? 'cap-neg' : '' },
    ];
    el.innerHTML = `<div class="cap-date-note">${dateNote}</div>` + items.map(i => `
      <div class="cap-indicator-item">
        <span class="ci-label">${i.label}</span>
        <span class="ci-value">${i.value}</span>
        ${i.change ? `<span class="ci-signal ${i.changeClass}">${i.change}</span>` : ''}
        ${i.signalClass ? `<span class="ci-signal ${i.signalClass}">${i.value}</span>` : ''}
      </div>
    `).join('');
  },

  // 20261101k：「资金量能综合判断」内容构建器（原 renderConclusion 改造）。
  // 渲染位置上移至「量能分析」卡顶部（app.renderVolumeEngine），本方法只负责从
  // data.volumeIndicators / moneyFlow / marginTrading / conclusion 生成行数组，
  // 优先复用后端统一结论，与判断引擎因子保持一致。
  // 20261101p（用户截图指令，uicraft 重排版）：返回值改为结构化 { rows, verdict }——
  // rows 为指标条目（icon/label/text/wide），verdict 为多空结论（label/tone/bull/bear），
  // 排版（结论横幅 + 指标网格）由 app.renderVolumeEngine 完成；各条目文字口径与 p 版前完全一致。
  buildConclusionParts(data) {
    const rows = [];
    const vi = data.volumeIndicators;
    const mf = data.moneyFlow;
    const margin = data.marginTrading;

    // 20261103f（用户截图指令：利好/利空内容按红/绿语义着色）：每行带 tone（bull=红/bear=绿/neutral=灰），
    // 方向判定与 buildConclusionParts 底部多空打分同口径（单一语义源）。
    const VP_TONE = {
      '放量上涨': 'bull', '量价齐升': 'bull', '温和上涨': 'bull', '缩量回调': 'bull',
      '缩量上涨': 'bear', '温和回调': 'bear', '地量上涨': 'bear', '地量回调': 'bear', '缩量下跌': 'bear', '地量下跌': 'bear',
      '巨量下跌': 'bear', '放量下跌': 'bear', '显著下跌': 'bear',
      // 20261106o：震荡档与 135 格「震荡=观察」同源 → neutral（缺省亦为 neutral，显式列出防漏）
      '巨量震荡': 'neutral', '放量震荡': 'neutral', '平量震荡': 'neutral', '缩量震荡': 'neutral', '地量震荡': 'neutral',
    };
    const moneyTone = (v) => v > 0 ? 'bull' : v < 0 ? 'bear' : 'neutral';

    // 量价关系（长文本 → 网格通栏）
    if (vi?.volumePrice) {
      const vp = vi.volumePrice;
      rows.push({ icon: '📊', label: '今日量价关系判定（唯一结论）', text: `${vp.signal} — ${vp.description}`, wide: true, tone: VP_TONE[vp.signal] || 'neutral' });
    }

    // 资金流向（第22条 20261205d：口径改「新浪四档 + 全单净额」；东财主力 f62 已无源）
    if (mf && mf.summary) {
      const sm = (mf.summary.summary && typeof mf.summary.summary === 'object') ? mf.summary.summary : {};
      const actualDays = (typeof mf.actualDays === 'number') ? mf.actualDays
        : (typeof mf.summary.actualDays === 'number' ? mf.summary.actualDays : 0);
      // [第27条 20261206d] caliberNote（「新浪四档·全单净额」）已删：结论只讲主力口径。
      // actualDays 保留——下方 :1006 兜底分支（mainAvail=false 且全单/主力皆无值）仍需它指账本天数，AC-4 已明确豁免。
      // [G2] 满位才出「近N日」；不满则显式 `--` + 已积累交易日数。
      // 原实现只要字段在就渲染，源断后 mainNet 为 undefined 会打出「undefined亿」，把「缺」伪装成「有」。
      // [第23条 20261206a] 主力净额走外部回补独立源：有值按形态 A 出数并带口径标注；
      // 该窗口主力不齐时按形态 B 说清「覆盖到哪天 / 为什么没数 / 补录后会自动恢复」，
      // 不用一句「重新进入积累期」含糊过去（那容易被读成清空或从零重算，v3 外审条件 3）。
      const meta = (mf && mf.mainNetMeta) ? mf.mainNetMeta : null;
      const mainAvail = !!(meta && meta.available);
      const approxTag = (meta && meta.approx) ? '·近似' : '';
      // [第39条 20261209a] 主力来源角标随 mainSource 走（em-api / 人工抄录），不写死一句。
      const srcTag = (meta && meta.autoFetched) ? '东财API自动取数' : `外部回补${approxTag}`;
      const covText = (meta && meta.firstDate && meta.lastDate) ? `${meta.firstDate} ~ ${meta.lastDate}` : '（覆盖区间未知）';
      const renderPeriod = (s, days, label, icon) => {
        // [第27条 20261206d] 只判主力：原 hasNet（全单净额/超大单/大单/日均）分支整段删除。
        // 这是「定时炸弹」：当前 hasNet=false 看不出问题，但四档满 5 个交易日后 hasNet 转 true，全单文案会自动冒出。
        const hasMain = !!(s && typeof s.mainNet === 'number' && isFinite(s.mainNet));
        if (hasMain) {
          const md = s.mainNet > 0 ? '净流入' : s.mainNet < 0 ? '净流出' : '持平';
          rows.push({
            icon,
            label: `${label}（主力口径）`,
            text: `近${days}日主力${md}${Math.abs(s.mainNet)}亿〔${srcTag}〕`,
            tone: moneyTone(s.mainNet),
          });
        } else if (mainAvail) {
          rows.push({
            icon,
            label,
            text: `主力累计暂不可用：外部回补覆盖至 ${covText}，最新交易日主力数据未回补；${days} 日窗口需连续覆盖，补录后自动恢复（副：之后窗口重新进入积累期）`,
            tone: 'neutral',
          });
        } else {
          rows.push({ icon, label, text: `--（未满 ${days} 日窗口，已积累 ${actualDays} 个交易日；主力未回补）`, tone: 'neutral' });
        }
      };
      renderPeriod(sm['5d'], 5, '短期资金', '💰');
      renderPeriod(sm['20d'], 20, '中期资金', '📈');
    }

    // 量能指标
    if (vi?.indicators) {
      const ind = vi.indicators;
      const obvTone = ind.obvTrend === '上升趋势' ? 'bull' : ind.obvTrend === '下降趋势' ? 'bear' : 'neutral';
      if (ind.obvTrend !== '中性') rows.push({ icon: '📐', label: 'OBV趋势', text: ind.obvTrend, tone: obvTone });
      if (ind.vrSignal !== '中性') rows.push({ icon: '🔍', label: 'VR信号', text: `${ind.vrSignal}（VR=${ind.vr}）`, tone: ind.vrSignal.includes('多') ? 'bull' : ind.vrSignal.includes('空') ? 'bear' : 'neutral' });
      if (ind.mfiSignal !== '中性') {
        // 20261212f（第 56 条 S3）：超买/超卖行加方向后缀，防止反转配色被误读；档位仍由后端给，前端不新增阈值判断。
        const mfiSuffix = ind.mfiSignal === '超买' ? ' · 短线见顶风险' : ind.mfiSignal === '超卖' ? ' · 留意见底机会' : '';
        rows.push({ icon: '💸', label: 'MFI信号', text: `${ind.mfiSignal}（MFI=${ind.mfi}）${mfiSuffix}`, tone: mfiTone(ind.mfiSignal) });
      }
      // 20261101o（用户截图指令）：「换手率」条目不输出——换手率已移至个股标题卡信息行
      // （20261101n），本区块不再重复展示。
    }

    // 融资融券
    if (margin?.hasData) {
      const l = margin.latest;
      // 20261104d（用户截图报障）：「（占流通市值X%）」指的是融资余额的占比，原拼接顺序跟在「净买入」后
      // 产生歧义（读成净买入占流通市值 4.46%）→ 调整为紧贴「融资余额」之后：融资余额15.7亿（占流通市值4.46%），净买入0.27亿
      const ratioStr = l.rzRatio ? `（占流通市值${l.rzRatio.toFixed(2)}%）` : '';
      const netBuyStr = l.rzNetBuy !== undefined ? `，净买入${(l.rzNetBuy / 1e8).toFixed(2)}亿` : '';
      // [任务卡 #024] 融资融券卡补齐融券侧：融资一行 + 融券一行（卡内两行）。
      // 融资行原文逐字不变；融券行显示余额/占流通市值比/余额变化/趋势。
      // 方向色按语义：融资增加=利好红、减少=利空绿；融券增加=利空绿、减少=利好红（两者相反，不用 moneyTone）。
      // 融券占比 = 融券余额 ÷ 融资余额 × 融资占比（同一流通市值分母，确定性计算，不新增数据源）。
      const rzLine = `融资余额${(l.rzBalance / 1e8).toFixed(1)}亿${ratioStr}${netBuyStr}，${margin.trend}`;
      const rzTone = moneyTone(l.rzChange);
      let rqLine, rqTone;
      // 字段存在即为有效（含余额 0，如实显示）；仅 undefined/null/非数才判缺失。
      const rqValid = typeof l.rqBalance === 'number' && isFinite(l.rqBalance);
      if (rqValid) {
        // 融券余额为 0 的合规标的也如实显示 0，不臆造；余额字段缺失才显示缺失。
        const rqRatio = (typeof l.rzRatio === 'number' && l.rzRatio > 0 && l.rzBalance > 0)
          ? (l.rqBalance / l.rzBalance) * l.rzRatio : null;
        const rqRatioStr = rqRatio != null ? `，占流通市值${rqRatio.toFixed(2)}%` : '';
        const rqChg = typeof l.rqChange === 'number' ? l.rqChange : null;
        // 余额变化：正=融券增加=利空，负=融券减少=利好（与融资相反）。
        // 融券余额本身小（常为几千万），变化常不足 0.01 亿 → 用「万」为单位避免显示成 0.00 亿误导。
        const rqChgAbs = rqChg == null ? null : Math.abs(rqChg);
        const rqChgTxt = rqChgAbs == null ? ''
          : rqChgAbs < 1e7 ? `，${rqChg > 0 ? '增加' : rqChg < 0 ? '减少' : '持平'}${Math.round(rqChgAbs / 1e4)}万`
            : `，${rqChg > 0 ? '增加' : rqChg < 0 ? '减少' : '持平'}${(rqChgAbs / 1e8).toFixed(2)}亿`;
        rqLine = `融券余额${(l.rqBalance / 1e8).toFixed(2)}亿${rqRatioStr}${rqChgTxt}`;
        rqTone = rqChg == null ? 'neutral' : (rqChg > 0 ? 'bear' : rqChg < 0 ? 'bull' : 'neutral');
      } else {
        rqLine = '融券数据缺失（本股非两融标的或源数据不全）';
        rqTone = 'neutral';
      }
      rows.push({
        icon: '🏦', label: '融资融券',
        // tone 用融资侧（整卡计票口径不变），融券侧单独用一个 span 精确着色
        text: `<span class="ve-margin-line ve-tone-${rzTone}">${rzLine}</span>`
          + `<br><span class="ve-margin-line ve-tone-${rqTone}">${rqLine}</span>`,
        tone: rzTone,
      });
    }

    // 综合判断（优先复用后端统一结论，与判断引擎因子保持一致）→ verdict
    let overall, bs = 0, br = 0;
    if (data.conclusion && typeof data.conclusion.bullScore === 'number') {
      overall = data.conclusion.label;
      bs = data.conclusion.bullScore;
      br = data.conclusion.bearScore;
    } else {
      // [第13条 S2] 删前端自算（原 :891-913）：结论只认后端 data.conclusion，前后端只留一套计分口径。
      // 禁止用 volumeEngine.signal 冒充结论（那是 dirScore 归一化值，属第三套口径）；
      // 指标数字仍照常渲染，仅结论横幅显示占位并留 warn 便于定位 schema 漂移。
      console.warn('[CapitalFlow] conclusion missing');
      overall = '结论暂不可用（后端未返回）';
    }

    // 语义色调：偏多→bull（红晕）、偏空→bear（绿晕）、中性→neutral（灰底）
    const tone = /偏空|注意风险/.test(overall) ? 'bear' : /偏多|支撑上涨/.test(overall) ? 'bull' : 'neutral';
    // 20261106n（用户裁决）：20261106m 的「全模块综合总结（代码聚合）」行整体删除——
    // 用户实测反馈「总结的输出十分不理想」（点名式票型罗列冗长、与结论横幅信息重复且
    // 把「融资融券净买入」等中性信息也计票，可读性差）。恢复 m 版前的 rows/verdict 结构。

    // [第13条 重开第2轮·S2] verdict 只产出纯数据，DOM 由 app.js 渲染。
    const breakdown = data.conclusion ? buildBreakdownItems(data.conclusion) : null;
    const gateNote = (data.conclusion && typeof data.conclusion.gateNote === 'string' && data.conclusion.gateNote)
      ? data.conclusion.gateNote : null;
    const flowSourceLabel = (data.conclusion && typeof data.conclusion.flowSourceLabel === 'string' && data.conclusion.flowSourceLabel)
      ? data.conclusion.flowSourceLabel : null;
    // [第63条 S3] 加权聚合层透传：digest 供网格与提炼句，threeStage 供三段账，veto 供前置否决小字条。
    const c = data.conclusion || {};
    const digest = c.digest || null;
    const digestItems = buildDigestItems(digest);
    return {
      rows,
      verdict: {
        label: overall, tone, bull: bs, bear: br, breakdown, gateNote, flowSourceLabel,
        digest,
        digestItems,
        threeStage: c.threeStage || null,
        scoreRank: (typeof c.scoreRank === 'number') ? c.scoreRank : null,
        finalRank: (typeof c.finalRank === 'number') ? c.finalRank : null,
        rankDropped: (typeof c.rankDropped === 'number') ? c.rankDropped : null,
        veto: Array.isArray(c.veto) ? c.veto : null,
      },
    };
  },

  formatVol(v) {
    if (!v || v === 0) return '--';
    if (v >= 1e8) return (v / 1e8).toFixed(2) + '亿';
    if (v >= 1e4) return (v / 1e4).toFixed(0) + '万';
    return v.toFixed(0);
  },

  /**
   * 计算资金热度评分（0-100）与等级
   * 基于：量价关系、资金流向（5日/20日主力净流入）、OBV/VR/MFI 量能指标、融资融券余额变化
   */
  flowScoreByRatio(ratioPct, maxUp) {
    const mag = Math.abs(ratioPct);
    let base;
    if (mag > 0.5) base = maxUp;
    else if (mag > 0.2) base = Math.round(maxUp * 0.66);
    else if (mag > 0) base = Math.round(maxUp * 0.33);
    else base = 0;
    return ratioPct >= 0 ? base : -base;
  },

  calculateScore(data) {
    if (!data) data = this.lastData;
    if (!data) return null;

    // 优先复用后端统一结论（与判断引擎因子同一份数据，保证跨页面一致）
    if (data.conclusion && typeof data.conclusion.score === 'number') {
      const c = data.conclusion;
      const className = c.grade === '非常活跃' ? 'strong-bullish'
        : c.grade === '活跃' ? 'bullish'
        : c.grade === '低迷' ? 'bearish'
        : c.grade === '极度低迷' ? 'strong-bearish'
        : 'neutral';
      return {
        score: c.score,
        grade: c.grade,
        className,
        reasons: c.reasons || [],
        summary: `资金热度 ${c.score} 分 — ${c.grade}`,
        raw: { volumePrice: data.volumeIndicators?.volumePrice, moneyFlow: data.moneyFlow?.summary?.summary, indicators: data.volumeIndicators?.indicators, margin: data.marginTrading?.latest },
      };
    }

    const vi = data.volumeIndicators || {};
    const mf = data.moneyFlow || {};
    const margin = data.marginTrading || {};
    const summary = mf.summary?.summary || {};
    // [第45条 S2 20261211d] 资金窗口末端＝接口 asOf（已定稿交易日）；评分理由必须写清截止日，
    // 否则盘中「近5日」与收盘后「近5日」字面相同、含义不同，事后无法复核。
    const flowAsOf = mf.summary?.asOf || null;
    const asOfTag = flowAsOf ? `（截至 ${flowAsOf}）` : '';

    let score = 50; // 中性起点
    const reasons = [];

    // 量能（交易量）水平（±15，方向无关：只衡量成交量多少，不再因股价涨跌而加减分）
    if (vi.volumePrice) {
      const vp = vi.volumePrice;
      const HEAT_MAP = { '显著放量': 13, '温和放量': 8, '量能平稳': 0, '缩量': -6, '地量': -10 };
      const heat = vp.heatLevel || '量能平稳';
      const d = HEAT_MAP[heat] != null ? HEAT_MAP[heat] : 0;
      score += d;
      reasons.push(d ? `量能（交易量）：${heat}，${d > 0 ? '+' : ''}${d}` : `量能（交易量）：${heat}，0`);
    }

    // 流通市值（亿元），用于把"主力净额"归一化为占市值比
    const fmc = (typeof data.floatMarketCapYi === 'number' && data.floatMarketCapYi > 0) ? data.floatMarketCapYi : 0;

    // 短期资金流向（±15，按占流通市值比分级）
    // [第22条 20261205d] 主力 f62 无源 → s5.mainNet 恒 undefined，下方 ±15 / ±10 两项自然跳过
    // （与后端 computeCapitalConclusion 同一守卫逻辑，双端一致）。这不是漏改：既定口径就是
    // 不用新浪四档近似冒充主力，缺则不给分；资金卡会同步显示「口径不可用」。
    const s5 = summary['5d'];
    if (s5 && typeof s5.mainNet === 'number') {
      const amt = Math.abs(s5.mainNet);
      const ratio = fmc > 0 ? (s5.mainNet / fmc) * 100 : null;
      if (ratio === null) {
        if (s5.mainNet > 0) { score += 15; reasons.push(`近5日主力净流入${amt.toFixed(2)}亿${asOfTag}，+15`); }
        else { score -= 15; reasons.push(`近5日主力净流出${amt.toFixed(2)}亿${asOfTag}，-15`); }
      } else {
        const sc = this.flowScoreByRatio(ratio, 15);
        score += sc;
        reasons.push(`近5日主力${s5.mainNet > 0 ? '净流入' : '净流出'}${amt.toFixed(2)}亿(占流通市值${ratio.toFixed(2)}%)${asOfTag}${sc > 0 ? '，+' : '，'}${sc}`);
      }
    }

    // 中期资金流向（±10，同上归一化）
    const s20 = summary['20d'];
    if (s20 && typeof s20.mainNet === 'number') {
      const amt = Math.abs(s20.mainNet);
      const ratio = fmc > 0 ? (s20.mainNet / fmc) * 100 : null;
      if (ratio === null) {
        if (s20.mainNet > 0) { score += 10; reasons.push(`近20日主力净流入${amt.toFixed(2)}亿${asOfTag}，+10`); }
        else { score -= 10; reasons.push(`近20日主力净流出${amt.toFixed(2)}亿${asOfTag}，-10`); }
      } else {
        const sc = this.flowScoreByRatio(ratio, 10);
        score += sc;
        reasons.push(`近20日主力${s20.mainNet > 0 ? '净流入' : '净流出'}${amt.toFixed(2)}亿(占流通市值${ratio.toFixed(2)}%)${asOfTag}${sc > 0 ? '，+' : '，'}${sc}`);
      }
    }

    // 量能指标（±10）
    const ind = vi.indicators || {};
    if (ind.obvTrend === '上升趋势') { score += 6; reasons.push('OBV 上升趋势，+6'); }
    else if (ind.obvTrend === '下降趋势') { score -= 6; reasons.push('OBV 下降趋势，-6'); }
    if (ind.vrSignal && ind.vrSignal.includes('多')) { score += 4; reasons.push(`VR 信号${ind.vrSignal}，+4`); }
    else if (ind.vrSignal && ind.vrSignal.includes('空')) { score -= 4; reasons.push(`VR 信号${ind.vrSignal}，-4`); }

    // 融资融券（变化按占流通市值比归一化分级；存量杠杆按余额占比评级）
    if (margin.hasData && margin.latest) {
      const l = margin.latest;
      if (typeof l.rzChange === 'number') {
        const rzYi = l.rzChange / 1e8;
        const rzChgPct = fmc > 0 ? (rzYi / fmc) * 100 : null;
        if (rzChgPct === null) {
          if (l.rzChange > 0) { score += 6; reasons.push(`融资余额增加${Math.abs(rzYi).toFixed(2)}亿，+6`); }
          else { score -= 6; reasons.push(`融资余额减少${Math.abs(rzYi).toFixed(2)}亿，-6`); }
        } else {
          const sc = this.flowScoreByRatio(rzChgPct, 6);
          score += sc;
          reasons.push(`融资余额${l.rzChange > 0 ? '增加' : '减少'}${Math.abs(rzYi).toFixed(2)}亿(占流通市值${rzChgPct.toFixed(2)}%)${sc > 0 ? '，+' : '，'}${sc}`);
        }
      }
      if (typeof l.rqChange === 'number') {
        const rqYi = l.rqChange / 1e8;
        const rqChgPct = fmc > 0 ? (rqYi / fmc) * 100 : null;
        if (rqChgPct === null) {
          if (l.rqChange > 0) { score -= 6; reasons.push(`融券余额增加${Math.abs(rqYi).toFixed(2)}亿，-6`); }
          else { score += 6; reasons.push(`融券余额减少${Math.abs(rqYi).toFixed(2)}亿，+6`); }
        } else {
          const sc = this.flowScoreByRatio(rqChgPct, 6);
          const delta = -sc;
          score += delta;
          reasons.push(`融券余额${l.rqChange > 0 ? '增加' : '减少'}${Math.abs(rqYi).toFixed(2)}亿(占流通市值${rqChgPct.toFixed(2)}%)${delta > 0 ? '，+' : '，'}${delta}`);
        }
      }
      if (l.rzRatio > 5) { score += 4; reasons.push(`融资余额占流通市值${l.rzRatio.toFixed(2)}%，杠杆活跃，+4`); }
      else if (l.rzRatio > 2) { score += 2; reasons.push(`融资余额占流通市值${l.rzRatio.toFixed(2)}%，+2`); }
    }

    // 换手率加成（±5，相对月均换手率：以个股自身近一个月活跃度为基准，替代绝对阈值）
    if (ind.turnover) {
      const t = parseFloat(ind.turnover);
      const ratio = (typeof ind.turnoverRatio === 'number' && ind.turnoverRatio > 0) ? ind.turnoverRatio : null;
      if (ratio !== null) {
        const avgStr = (ind.turnoverAvg > 0) ? `月均${ind.turnoverAvg.toFixed(2)}%的${ratio.toFixed(1)}倍` : `月均参考缺失`;
        if (ratio >= 2.0) { score += 5; reasons.push(`换手率${t.toFixed(2)}%（${avgStr}）异常活跃，+5`); }
        else if (ratio >= 1.5) { score += 3; reasons.push(`换手率${t.toFixed(2)}%（${avgStr}）高度活跃，+3`); }
        else if (ratio < 0.5) { score -= 3; reasons.push(`换手率${t.toFixed(2)}%（${avgStr}）低迷，-3`); }
      } else {
        if (t > 10) { score += 5; reasons.push(`换手率${t.toFixed(2)}% 极高，+5`); }
        else if (t > 5) { score += 3; reasons.push(`换手率${t.toFixed(2)}% 较高，+3`); }
        else if (t < 1) { score -= 3; reasons.push(`换手率${t.toFixed(2)}% 较低，-3`); }
      }
    }

    score = Math.max(0, Math.min(100, score));

    let grade, className;
    if (score >= 80) { grade = '非常活跃'; className = 'strong-bullish'; }
    else if (score >= 65) { grade = '活跃'; className = 'bullish'; }
    else if (score >= 45) { grade = '中性'; className = 'neutral'; }
    else if (score >= 30) { grade = '低迷'; className = 'bearish'; }
    else { grade = '极度低迷'; className = 'strong-bearish'; }

    return {
      score,
      grade,
      className,
      reasons,
      summary: `资金热度 ${score} 分 — ${grade}`,
      raw: { volumePrice: vi.volumePrice, moneyFlow: summary, indicators: ind, margin: margin.latest },
    };
  },
};

// 20261106f：Node 守卫可 require 本文件做纯函数实测（浏览器顶层 const 仍是全局词法绑定，
// app.js 在同页可直接访问 CapitalCharts 与 VpRatioInterpret，无需额外 script 标签）。
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { CapitalCharts, VpRatioInterpret, mfiTone, mfiSignalClass };
}
