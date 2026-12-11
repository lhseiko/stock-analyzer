/**
 * public/js/stockDecisionG2.js — 第 47 条 S3：G2 可买判定（五标准）
 * ==================================================================================
 * 为什么要有它：G1（stockDecisionRules.js）只做「高估→不建议 / 低估+非看跌+基本面≥60→可考虑」的三档查表，
 * 不看行业景气、不看技术面、不看长期走势，用户 47 条的要求是「可买判定要讲清楚哪几条标准满足了」。
 * G2 在同一批既有数据上加两条标准（行业景气 / 技术面长期），并把结论从「黑箱一句话」变成「逐条核对」。
 *
 * 口径演进：
 *   [第51条] 命中数 → 六档直映（5→优质股…0→远离地雷），且「高估」一票否决。
 *   [第53条] 命中数 → **计分制**：正面 +1（打勾）/ 中性 0（不打勾也不打叉）/ 负面 -1（打叉），
 *            总分 -5~+5，按总分出三档：3~5 建议买入 / 0~2 审慎买入 / -5~-1 不建议买入；
 *            **高估前置否决删除**——「高估」只记 -1 分，五标准照常打分、按总分出档（用户 16:33:46 裁决）。
 *   [第55条] ① 估值 → **位置法**：`fairValueRange` + `currentPrice` 比位置（与 deepCharts.js:963 同式算分位）。
 *            原因：600460 专属估值引擎在「预期涨幅 ≥20%」时把评级覆盖成「买入」，不是三档位置词，
 *            旧字典匹配直接把 ① 判成不可判，而同一张综合估值卡上明明有区间和 6% 分位。
 *            位置法**不做同义词映射**（不把「买入」翻译成低估），只换用另一组原始字段；
 *            这一步是固定公式的一步派生（原始字段：区间上下沿、现价），无外部输入。
 *
 * 与 G1 的关系（13 卡 H6，不得越线）：
 *   - G1 模块（stockDecisionRules.js）**不删、不改**，SAFETY_MARGIN / FUNDAMENTAL_SCORE_THRESHOLD 常量**不迁移**；
 *   - G2 仅在 window.StockDecisionG2 加载成功时接管段① 主判定；未加载时 newStockDecision.js 回落到 G1.decide()（降级展示）；
 *   - 段③ 进场锚仍用 G1 的 SAFETY_MARGIN（常量留在 G1），G2 不碰价位计算。
 *
 * 五标准（每一项三值打分或不可判，不可判的**不进总分也不进分母**，绝不默认给 0 分）：
 *   ① 估值      **位置法优先**（第55条）：现价 vs 合理区间 → 低于下沿 +1 / 区间内 0 / 高于上沿 -1
 *               回退：overallRating ∈ {低估,合理,高估} → +1/0/-1（无区间的老路径行为不变）
 *               两者都不可用 → 不可判
 *   ② 行业景气   industry-prosperity verdict.tone：bull +1 / neutral 0 / bear -1（NO_SW2_SECTOR 等 → 不可判）
 *   ③ 基本面    analysis fundamental.score：≥60 记 +1 / <60 记 -1               （无分数 → 不可判）
 *   ④ 技术面    price-action data.longTerm.verdict：上行 +1 / 震荡 0 / 下行 -1    （未取到 → 不可判）
 *               [第53条 16:32:56] **只看长期**；当日方向（看涨/看跌/震荡）不进判定、不进 note、不进 source
 *   ⑤ 长期走势   long-term-judgment verdict：看多 +1 / 中性 0 / 看空 -1          （AI 未算完/无数据 → 不可判）
 *
 * 兜底（第51条 ③A 保留）：一条都判不了（judged === 0）→ 「观察」，不硬给档位。
 *
 * 三套枚举锚点（H8，严禁混用；只认下列字面值，其它一律按「不可判」处理，不猜测、不做同义词映射）：
 *   当日方向（stockDecisionRules.js）  看涨 / 看跌 / 震荡      ← 第53条起 G2 不再使用（ENUMS 常量保留导出）
 *   技术面长期（priceAction.js）        上行 / 下行 / 震荡
 *   长期判断（longTermJudgment.js）     看多 / 看空 / 中性
 *
 * 导出：window.StockDecisionG2 = { judge, summaryText, buildVerdictBlock, buildChecklistHtml, css, ENUMS, SCORE_TABLE, VERSION }
 */
(function () {
  'use strict';

  var VERSION = 'r55-v1';

  // 三套枚举：逐字锚定既有模块，改这里=改口径，必须同步升 DECISION_SCHEMA_VERSION
  // [第53条] sameday 仅保留导出（其它模块口径），G2 判定不再读取
  var ENUMS = {
    sameday: ['看涨', '看跌', '震荡'],   // stockDecisionRules.js VERDICTS
    tech: ['上行', '下行', '震荡'],       // priceAction.js longTerm.verdict
    longTerm: ['看多', '看空', '中性']    // longTermJudgment.js VERDICT_LABEL
  };

  // [第53条 S1] 三档总分表：按总分区间取文案与色调（满分 +5、最低 -5；0 分归「审慎买入」）
  var SCORE_TABLE = [
    { min: 3, max: 5, verdictText: '建议买入', tone: 'yes' },
    { min: 0, max: 2, verdictText: '审慎买入', tone: 'watch' },
    { min: -5, max: -1, verdictText: '不建议买入', tone: 'no' }
  ];
  var FUNDAMENTAL_MIN = 60;   // 与 G1 同值（只读比对，不迁移常量）
  var SCORE_MIN = -5;
  var SCORE_MAX = 5;

  // 三值映射（不认识的取值一律 null = 不可判，不做同义词映射）
  var VALUATION_SCORE = { '低估': 1, '合理': 0, '高估': -1 };
  var TECH_SCORE = { '上行': 1, '震荡': 0, '下行': -1 };
  var LONGTERM_SCORE = { '看多': 1, '中性': 0, '看空': -1 };

  /**
   * [第55条] 估值位置法：现价 vs 合理区间。
   *   price <  low        → 低估 +1
   *   low ≤ price ≤ high  → 合理  0
   *   price >  high       → 高估 -1
   * 区间不可用（非数 / 倒挂 / 现价缺失）→ 返回 null，由调用方回退词表。
   * 分位 p = (price − low) / (high − low) × 100，取整；与 deepCharts.js:963 同式，避免两卡口径打架。
   */
  function valuationByPosition(low, high, price) {
    var lo = numOf(low);
    var hi = numOf(high);
    var p = numOf(price);
    if (lo == null || hi == null || p == null) return null;
    if (!(hi > lo)) return null;                      // 倒挂或等宽：不可用，不硬判
    var pct = Math.round((p - lo) / (hi - lo) * 100);
    var tag = '区间 ' + lo + '–' + hi;
    if (p < lo) {
      var below = Math.round((lo - p) / lo * 1000) / 10;   // 低于下沿百分比，保留 1 位
      return { score: 1, note: '现价 ' + p + ' 低于' + tag + '下沿（低 ' + below + '%）', pct: pct, tier: '低估' };
    }
    if (p > hi) {
      var above = Math.round((p - hi) / hi * 1000) / 10;
      return { score: -1, note: '现价 ' + p + ' 高于' + tag + '上沿（高 ' + above + '%）', pct: pct, tier: '高估' };
    }
    return { score: 0, note: '现价 ' + p + ' 位于' + tag + '（分位 ' + pct + '%）', pct: pct, tier: '合理' };
  }

  function tierOfScore(score) {
    for (var t = 0; t < SCORE_TABLE.length; t++) {
      if (score >= SCORE_TABLE[t].min && score <= SCORE_TABLE[t].max) return SCORE_TABLE[t];
    }
    return { verdictText: '观察', tone: 'watch' };   // 理论不可达：score ∈ [-5,5]
  }

  function fmtScore(n) {
    return (n > 0 ? '+' : '') + n;
  }

  function inEnum(list, v) {
    return typeof v === 'string' && list.indexOf(v) >= 0;
  }

  function numOf(v) {
    if (v == null || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  /**
   * 一条标准。score ∈ {1, 0, -1, null}（null=不可判，不进总分也不进分母）。
   * hit 为兼容字段（其它模块/旧守卫可能读它）：+1→true、-1→false、0 与不可判→null，
   *   **渲染一律按 score 走**（0 分既不是命中也不是未命中，见 buildChecklistHtml）。
   */
  function mkItem(no, key, label, score, note, source) {
    return {
      no: no, key: key, label: label,
      score: score,
      hit: score === 1 ? true : (score === -1 ? false : null),
      note: note, source: source
    };
  }

  /**
   * 输入约定（第55条起 ① 为位置法；除 ① 那一步固定公式派生外，其余各条直接用接口原始字段）：
   *   fairValueLow/High  : deep-analysis sections.conclusion.fairValueRange[0]/[1]（① 位置法主依据）
   *   currentPrice       : deep-analysis sections.conclusion.currentPrice（缺则用 analysis quote.price 兜底）
   *   rating             : deep-analysis sections.conclusion.overallRating（① 无区间时的词表兜底）
   *   fundamentalScore   : analysis fundamental.score
   *   techVerdict        : price-action data.longTerm.verdict（第53条起只用这一项）
   *   prosperityTone     : industry-prosperity verdict.tone（bull/neutral/bear）
   *   prosperityError    : industry-prosperity 的 error（如 NO_SW2_SECTOR → 不可判）
   *   longTermVerdict    : long-term-judgment judgment.verdict
   * 注：samedayVerdict 入参已按第53条 16:32:56 修订**退出本模型**，传了也不读。
   */
  function judge(input) {
    var i = input || {};
    var rating = i.rating == null ? null : String(i.rating);
    var tech = i.techVerdict == null ? null : String(i.techVerdict);
    var lt = i.longTermVerdict == null ? null : String(i.longTermVerdict);
    var fscore = numOf(i.fundamentalScore);
    var tone = i.prosperityTone == null ? null : String(i.prosperityTone);

    var items = [];

    // ① 估值：位置法优先（第55条）→ 词表兜底 → 不可判。
    //    位置法解决「评级词被覆盖成买入/卖出导致整项作废」，不做同义词映射。
    var vpos = valuationByPosition(i.fairValueLow, i.fairValueHigh, i.currentPrice);
    if (vpos) {
      items.push(mkItem('①', 'valuation', '估值', vpos.score, vpos.note,
        'deep-analysis · fairValueRange/currentPrice（位置法）'));
    } else if (!rating) {
      items.push(mkItem('①', 'valuation', '估值', null, '深度分析未就绪', 'deep-analysis · overallRating'));
    } else if (rating in VALUATION_SCORE) {
      items.push(mkItem('①', 'valuation', '估值', VALUATION_SCORE[rating], rating, 'deep-analysis · overallRating'));
    } else {
      items.push(mkItem('①', 'valuation', '估值', null, '取值不在枚举内：' + rating, 'deep-analysis · overallRating'));
    }

    // ② 行业景气（[第52条 S3] 双层判定：note 由后端合成表给出，前端不再二次判断；
    //    prosperityNote 为空时回退到三词文案，保证老调用零变化）
    if (tone && (tone === 'bull' || tone === 'neutral' || tone === 'bear')) {
      items.push(mkItem('②', 'prosperity', '行业景气',
        tone === 'bull' ? 1 : (tone === 'bear' ? -1 : 0),
        (i.prosperityNote ? String(i.prosperityNote) : (tone === 'bull' ? '景气上行' : (tone === 'bear' ? '景气下行' : '景气中性'))),
        'industry-prosperity · verdict.tone（合成档）'));
    } else {
      items.push(mkItem('②', 'prosperity', '行业景气', null,
        i.prosperityError === 'NO_SW2_SECTOR' ? '无申万二级归属，不可判'
          : (i.prosperityError === 'PROSPERITY_ANALYSIS_UNKNOWN' ? '外部证据不足，景气不可判' : '景气度未取到，不可判'),
        'industry-prosperity · verdict.tone'));
    }

    // ③ 基本面：≥60 记 +1，<60 记 -1（第53条保留「低于 60 记 -1」）
    if (fscore == null) {
      items.push(mkItem('③', 'fundamental', '基本面', null, '评分未取到', 'analysis · fundamental.score'));
    } else {
      items.push(mkItem('③', 'fundamental', '基本面', fscore >= FUNDAMENTAL_MIN ? 1 : -1,
        fscore + ' 分（阈值 ' + FUNDAMENTAL_MIN + '）', 'analysis · fundamental.score'));
    }

    // ④ 技术面：只看技术面长期（上行 +1 / 震荡 0 / 下行 -1）；当日方向不进判定/note/source
    if (inEnum(ENUMS.tech, tech)) {
      items.push(mkItem('④', 'tech', '技术面', TECH_SCORE[tech], '长期' + tech, 'price-action · data.longTerm.verdict'));
    } else {
      items.push(mkItem('④', 'tech', '技术面', null,
        tech ? ('取值不在枚举内：' + tech) : '技术面长期未取到',
        'price-action · data.longTerm.verdict'));
    }

    // ⑤ 长期走势（[第52条 S6-c] 三态分开说：计算中 / 未取到（数据不足）/ 未就绪）
    if (!inEnum(ENUMS.longTerm, lt)) {
      var ltNote = '长期判断未就绪';
      if (i.longTermNote) ltNote = String(i.longTermNote);
      else if (i.longTermState === 'pending') ltNote = '长期判断计算中（最长约 60s，算完自动刷新）';
      else if (i.longTermState === 'failed') ltNote = '长期判断未取到（数据不足）';
      items.push(mkItem('⑤', 'longTerm', '长期走势', null, lt ? ('取值不在枚举内：' + lt) : ltNote, 'long-term-judgment · judgment.verdict'));
    } else {
      items.push(mkItem('⑤', 'longTerm', '长期走势', LONGTERM_SCORE[lt], lt, 'long-term-judgment · judgment.verdict'));
    }

    var judged = 0;
    var score = 0;
    var positive = 0;
    var neutral = 0;
    var negative = 0;
    for (var k = 0; k < items.length; k++) {
      var s = items[k].score;
      if (s === null || s === undefined) continue;
      judged += 1;
      score += s;
      if (s > 0) positive += 1;
      else if (s < 0) negative += 1;
      else neutral += 1;
    }
    var total = items.length;

    var verdictText;
    var tone_;
    if (judged === 0) {
      verdictText = '观察';       // [第51条 ③A] 一条都判不了 → 不硬给档位
      tone_ = 'watch';
    } else {
      // [第53条 S1] 三档总分查表：3~5 建议买入 / 0~2 审慎买入 / -5~-1 不建议买入
      var tier = tierOfScore(score);
      verdictText = tier.verdictText;
      tone_ = tier.tone;
    }

    return {
      version: VERSION,
      verdictText: verdictText,
      tone: tone_,
      score: score,          // [第53条] 总分（可判项之和）
      hits: positive,        // 兼容字段：正面项数（=旧 hits 语义）
      judged: judged,
      positive: positive,
      neutral: neutral,
      negative: negative,
      total: total,
      skipped: total - judged,
      items: items,
      // [第52条 S3] ② 的展开区数据（原样透传，渲染时才转义；null = 不出展开区）
      prosperityDetail: i.prosperityDetail || null
    };
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  /**
   * 主判定一句话（结论文案口径固定）
   * [第50条 S1-2] 预留未渲染：页面自第 50 条起不再渲染该行（见 buildVerdictBlock）。
   * 保留理由：scripts/test_r47_g2_rules.js 的文案守卫仍直接调用 G2.summaryText() 校验口径文案。
   * [第53条 S2] 文案改计分口径，前置否决分支删除。
   */
  function summaryText(g) {
    var r = g || judge({});
    if (r.judged === 0) return '五标准均不可判：' + r.total + ' 项数据未就绪，暂不给结论';
    return '得分 ' + fmtScore(r.score) + '（可判 ' + r.judged + '/共 ' + r.total + '）：' + r.verdictText;
  }

  /** 段① 主判定块（只保留结论主句；明细已按第50条 S1 迁出） */
  function buildVerdictBlock(input) {
    var g = judge(input);
    // [第50条 S1-1] 只保留 sd-verdict 结论主句 div。
    // 原 sd-g2-sum（summaryText 渲染行）与 sd-g2-meta（口径行）两行已删除：
    //   口径行随判定口径长行移入段②（第50条 S2-2），summaryText 行按用户裁决整行不再展示。
    // 对应 CSS（.sd-g2-sum / .sd-g2-meta）暂留不删，见第 50 条 progress.md D3。
    return {
      g: g,
      text: g.verdictText,
      tone: 'sd-v-' + (g.tone === 'yes' ? 'yes' : (g.tone === 'no' ? 'no' : 'watch')),
      html: '<div class="sd-verdict sd-v-' + (g.tone === 'yes' ? 'yes' : (g.tone === 'no' ? 'no' : 'watch')) + '">' + esc(g.verdictText) + '</div>'
    };
  }

  /** [第52条 S3] ② 展开区：3 条驱动 + 2 条证伪信号 + 来源链接 + asOf。
   *  「不新增第 6 行、不改表结构」——它插在 ② 行下方，仍是同一个 sd-g2-box 内的附注块。
   *  无证据时只说「未取到外部证据」，绝不出空壳（不渲染空 <ul>）。 */
  function buildExtBlock(det) {
    if (!det) return '';
    var ev = Array.isArray(det.evidence) ? det.evidence : [];
    var drivers = Array.isArray(det.drivers) ? det.drivers : [];
    var falsify = Array.isArray(det.falsify) ? det.falsify : [];
    var parts = [];
    var tierText = { up: '扩张', flat: '持平', down: '收缩', unknown: '证据不足' }[det.tier] || '未知';
    parts.push('<div class="sd-g2-ext-h">② 外部证据：' + esc(tierText)
      + (det.confidence ? '（置信 ' + esc(det.confidence) + '）' : '')
      + (det.asOf ? ' · 截至 ' + esc(det.asOf) : '') + '</div>');
    if (det.headline) parts.push('<div class="sd-g2-ext-line">结论：' + esc(det.headline) + '</div>');
    if (drivers.length) parts.push('<div class="sd-g2-ext-line">驱动：' + esc(drivers.slice(0, 3).join('；')) + '</div>');
    if (falsify.length) parts.push('<div class="sd-g2-ext-line">证伪信号：' + esc(falsify.slice(0, 2).join('；')) + '</div>');
    if (ev.length) {
      var links = ev.slice(0, 6).map(function (e) {
        var okUrl = /^https?:\/\//i.test(String(e.url || ''));
        return okUrl
          ? '<a class="sd-g2-ext-a" href="' + esc(e.url) + '" target="_blank" rel="noopener">' + esc(e.title) + '</a>（' + esc(e.date) + '）'
          : esc(e.title) + '（' + esc(e.date) + '）';
      }).join('；');
      parts.push('<div class="sd-g2-ext-line">来源：' + links + '</div>');
    } else {
      parts.push('<div class="sd-g2-ext-line">未取到外部证据' + (det.unknownReason ? '（' + esc(det.unknownReason) + '）' : '') + '</div>');
    }
    return '<div class="sd-g2-ext">' + parts.join('') + '</div>';
  }

  /** 段② 五标准逐条核对表（[第53条] 三态渲染：✓ +1 / · 0 分 / ✗ -1 / — 不可判） */
  function buildChecklistHtml(input) {
    var g = (input && input.items && input.score != null) ? input : judge(input);
    var ext = buildExtBlock(g.prosperityDetail);
    var rows = g.items.map(function (it) {
      var s = (it.score === undefined) ? null : it.score;
      var mark = s === null ? '—' : (s > 0 ? '✓' : (s < 0 ? '✗' : '·'));
      var cls = s === null ? 'sd-g2-na' : (s > 0 ? 'sd-g2-ok' : (s < 0 ? 'sd-g2-no' : 'sd-g2-mid'));
      return '<div class="sd-g2-row"><span class="sd-g2-mark ' + cls + '">' + mark + '</span>'
        + '<span class="sd-g2-no">' + esc(it.no) + '</span>'
        + '<span class="sd-g2-label">' + esc(it.label) + '</span>'
        + '<span class="sd-g2-note">' + esc(it.note) + '</span>'
        + '<span class="sd-g2-src">' + esc(it.source) + '</span></div>'
        + (it.no === '②' ? ext : '');
    }).join('');
    var meta = ['可判 ' + g.judged + '/共 ' + g.total];
    if (g.neutral) meta.push('中性 ' + g.neutral + ' 项');
    if (g.total - g.judged) meta.push((g.total - g.judged) + ' 项不可判');
    var foot = '<div class="sd-g2-foot">得分 ' + fmtScore(g.score) + ' / ' + SCORE_MAX + '（' + meta.join('，') + '）</div>';
    return '<div class="sd-g2-box"><div class="sd-g2-h">五标准逐条核对</div>' + rows + foot + '</div>';
  }

  function css() {
    return ''
      + '#sdRoot .sd-g2-sum{font-size:13px;color:#cfd9e4;margin:-4px 0 4px}'
      + '#sdRoot .sd-g2-meta{font-size:11px;color:#7f8b9a;margin-bottom:8px}'
      + '#sdRoot .sd-g2-box{margin-top:10px;border-top:1px dashed #232b36;padding-top:8px}'
      + '#sdRoot .sd-g2-h{font-size:12px;color:#8b98a8;margin-bottom:4px}'
      + '#sdRoot .sd-g2-row{display:flex;flex-wrap:wrap;gap:8px;align-items:baseline;font-size:12px;padding:3px 0;border-bottom:1px dashed #1d2430}'
      + '#sdRoot .sd-g2-row:last-child{border-bottom:none}'
      + '#sdRoot .sd-g2-mark{width:14px;text-align:center;font-weight:700}'
      + '#sdRoot .sd-g2-ok{color:#7ad0a2}'
      + '#sdRoot .sd-g2-no{color:#e08b8b}'
      + '#sdRoot .sd-g2-na{color:#6f7c8c}'
      + '#sdRoot .sd-g2-mid{color:#d9c07a}'   // [第53条] 中性 0 分：黄点，不打勾不打叉
      + '#sdRoot .sd-g2-no2{color:#8b98a8}'
      + '#sdRoot .sd-g2-label{min-width:64px;color:#cfd9e4}'
      + '#sdRoot .sd-g2-note{color:#9aa7b6}'
      + '#sdRoot .sd-g2-src{color:#6f7c8c;margin-left:auto;font-size:11px}'
      + '#sdRoot .sd-g2-foot{margin-top:6px;font-size:11px;color:#7f8b9a}'
      // [第52条 S3] ② 展开区（外部证据），插在 ② 行下方、同属 sd-g2-box
      + '#sdRoot .sd-g2-ext{margin:4px 0 6px 22px;padding:6px 8px;border-left:2px solid #26313f;background:rgba(255,255,255,.02);font-size:11px;color:#9aa7b6;line-height:1.6}'
      + '#sdRoot .sd-g2-ext-h{color:#cfd9e4;margin-bottom:2px}'
      + '#sdRoot .sd-g2-ext-line{margin-top:2px}'
      + '#sdRoot .sd-g2-ext-a{color:#5b8fb9;text-decoration:none}';
  }

  var API = {
    VERSION: VERSION,
    ENUMS: ENUMS,
    SCORE_TABLE: SCORE_TABLE,
    FUNDAMENTAL_MIN: FUNDAMENTAL_MIN,
    SCORE_MIN: SCORE_MIN,
    SCORE_MAX: SCORE_MAX,
    // [第55条] ① 位置法（导出供守卫与其它模块复用，避免第二处实现漂移）
    valuationByPosition: valuationByPosition,
    judge: judge,
    summaryText: summaryText,
    buildVerdictBlock: buildVerdictBlock,
    buildChecklistHtml: buildChecklistHtml,
    css: css
  };

  if (typeof window !== 'undefined') window.StockDecisionG2 = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})();
