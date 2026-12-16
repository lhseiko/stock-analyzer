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
 *   [第69条] **判定逻辑内化（批次一）**：
 *            - 每项由「一个计分点 + 若干解释点/供料点」组成，项分由计分点聚合而来（`aggregatePoints`）；
 *            - v1 每项**只有 1 个计分点**，规则③ 单点等价性保证**分数与今日逐股完全一致**；
 *            - 每项渲染为 `<details>` 折叠：标题行只留「项名 + 项分 + 一句结论 + 可判 X/Y 点」，
 *              判定解释收进展开区（用户 69 条第 1 轮原话：长解释做成隐藏展示）；
 *            - 折叠正文由固定模板填现有字段值产出，**不出现方法论原文、不调 AI 生成解释**（第 2 轮两行明令）；
 *            - ⑥ 参考锚点块：不打分、不进总分，落在段③（见 `buildAnchorBlock`）。
 *            口径版本号：`G2_DECISION_SCHEMA_VERSION = '20261215-a'`（07 §四 S1）。
 *
 * 与 G1 的关系（13 卡 H6，不得越线）：
 *   - G1 模块（stockDecisionRules.js）**不删、不改**，SAFETY_MARGIN / FUNDAMENTAL_SCORE_THRESHOLD 常量**不迁移**；
 *   - G2 仅在 window.StockDecisionG2 加载成功时接管段① 主判定；未加载时 newStockDecision.js 回落到 G1.decide()（降级展示）；
 *   - 段③ 进场锚仍用 G1 的 SAFETY_MARGIN（常量留在 G1），G2 不碰价位计算（⑥ 块只读它算好的值）。
 *
 * 五标准（每一项三值打分或不可判，不可判的**不进总分也不进分母**，绝不默认给 0 分）：
 *   ① 估值      **位置法优先**（第55条）：深析快照价 vs 合理区间 → 低于下沿 +1 / 区间内 0 / 高于上沿 -1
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
 * 导出：window.StockDecisionG2 = { judge, summaryText, buildVerdictBlock, buildChecklistHtml,
 *                                  buildAnchorBlock, aggregatePoints, css, ENUMS, SCORE_TABLE,
 *                                  VERSION, G2_DECISION_SCHEMA_VERSION }
 */
(function () {
  'use strict';

  var VERSION = 'r55-v1';
  // [第69条 S1] 判定口径版本号：改「计分点身份 / 聚合规则 / 折叠模板」= 改口径，必须升这里。
  //   与 APP_VERSION（服务+页面缓存戳）、DECISION_SCHEMA_VERSION（决策链）三个版本号互不同步。
  // [第70条] 升 a→b：feed 点折叠模板从「恒 FEED_TEXT」变为「有供料值时显示值 + 日期 + 来源」。
  // [第71条] 升 b→c：val.peers 由「恒等外部供料」改为四态（外部同行均值 / 内部东财行业均值 / 双双无效回落），
  //   显示名改「PE 行业均值」；折叠模板本身未变，改的是取值来源与文案口径。
  // [第72条] 升 c→d：tech.pattern 由「恒等外部供料（role=feed）」改为内部现成数据四态对拍，
  //   role 静态改 'explain'（不进聚合分母，分数零变动）；两指标方向冲突不仲裁，走态 2'。
  var G2_DECISION_SCHEMA_VERSION = '20261215-d';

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

  // [第69条] 「等外部供料」统一文案：一个字都不许改成 0 / 「未取数」/ 估算
  var FEED_TEXT = '等外部供料，未取到';
  // [第69条] 逻辑止损与退出条件：静态清单（纯文本方框，不渲染 input，物理上无法联动）
  var LOGIC_STOP_LIST = ['业绩证伪', '行业逻辑逆转', '护城河实质性侵蚀', '估值透支需减仓', '盈利达标分批兑现', '行业集中度超限'];

  /**
   * [第55条] 估值位置法：深析快照价 vs 合理区间。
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

  function fmt2(n) {
    var v = numOf(n);
    return v == null ? null : String(Math.round(v * 100) / 100);
  }

  function inEnum(list, v) {
    return typeof v === 'string' && list.indexOf(v) >= 0;
  }

  function numOf(v) {
    if (v == null || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  // ---------------------------------------------------------------- 考察点模型（第69条）

  /**
   * 一个考察点。
   *   role = 'score'   → 参与项内聚合（v1 每项最多 1 个）
   *   role = 'explain' → 只展示，不参与判定
   *   role = 'feed'    → 需外部供料（第70条起可接上 data/feed/decision/<symbol>.json）
   * verdict ∈ {1, 0, -1, null}；explain / feed 的 verdict 恒为 null，**不代表不可判**。
   * [第70条 N7] feed 点另挂三个展示字段（feedValue / feedAsOf / feedSource）：
   *   **供料值绝不写进 verdict**（verdict 只收 ±1/0/null，口径不破）。
   */
  function mkPoint(key, label, role, verdict, note, source, feedMeta, title) {
    var fm = feedMeta || null;
    return {
      key: key, label: label, role: role,
      verdict: (verdict === 1 || verdict === 0 || verdict === -1) ? verdict : null,
      note: note == null ? '' : String(note),
      source: source == null ? '' : String(source),
      feedValue: (fm && fm.value != null) ? String(fm.value) : null,
      feedAsOf: (fm && fm.asOf) ? String(fm.asOf) : '',
      feedSource: (fm && fm.source) ? String(fm.source) : '',
      feedUrl: (fm && fm.url) ? String(fm.url) : '',
      // [第74条 S3] 悬停解释（只加属性不占版面）；缺省空串 → 渲染层不输出 title 属性
      title: title == null ? '' : String(title)
    };
  }

  /**
   * [第69条 S2] 项内聚合，四条规则钉死（07 §四 S2）：
   *   ① 不可判计分点 / 计分点总数 >= 1/2 → 项分 = null（整项不可判，不进总分分母）
   *   ② 否则 项分 = sign(Σ verdict)
   *   ③ 单点等价性：计分点仅 1 个时，项分 == 该点 verdict（= 今日口径）
   *   ④ 不加权重、不加一票否决、不加置信度系数
   *
   * 【分母口径·必须看清】规则① 的分母取**计分点数**，不取全部考察点数：
   *   07 §三 给每项挂了 5–7 个解释/供料点，若按全部考察点算「不可判过半」，六项会全被判 null，
   *   与 07 §二第 1 条、§四 S2③（v1 分数零变动）直接冲突。按「不产生分数变动」的一侧解读。
   */
  function aggregatePoints(points) {
    var list = Array.isArray(points) ? points : [];
    var scoring = [];
    for (var k = 0; k < list.length; k++) {
      if (list[k] && list[k].role === 'score') scoring.push(list[k]);
    }
    if (!scoring.length) return null;
    var nullCount = 0;
    var sum = 0;
    var avail = 0;
    for (var j = 0; j < scoring.length; j++) {
      var v = scoring[j].verdict;
      if (v === null || v === undefined) { nullCount += 1; continue; }
      sum += v;
      avail += 1;
    }
    if (nullCount / scoring.length >= 0.5) return null;   // 规则①
    if (avail === 0) return null;
    return sum > 0 ? 1 : (sum < 0 ? -1 : 0);              // 规则②
  }

  /**
   * 一条标准。score 由聚合规则算出（不再直接传入），hit 为兼容字段：
   *   +1→true、-1→false、0 与不可判→null；**渲染一律按 score 走**。
   */
  function mkItem(no, key, label, points, note, source) {
    var score = aggregatePoints(points);
    return {
      no: no, key: key, label: label,
      score: score,
      hit: score === 1 ? true : (score === -1 ? false : null),
      note: note, source: source,
      points: points || []
    };
  }

  /** 区间带描述：低于下沿 / 区间内 / 高于上沿（与位置法同族，不发明分位数字） */
  function bandOf(value, stats) {
    var v = numOf(value);
    if (v == null || !stats) return null;
    var lo = numOf(stats.low);
    var hi = numOf(stats.high);
    if (lo == null || hi == null || !(hi > lo)) return null;
    var tag = lo + '–' + hi + (numOf(stats.mean) != null ? '，均值 ' + stats.mean : '');
    if (v < lo) return v + '，低于历史区间下沿（' + tag + '）';
    if (v > hi) return v + '，高于历史区间上沿（' + tag + '）';
    return v + '，处于历史区间内（' + tag + '）';
  }

  /**
   * 输入约定（第55条起 ① 为位置法；第69条起新增 ext 解释点原料，全部**只读现有接口字段**）：
   *   fairValueLow/High  : deep-analysis sections.conclusion.fairValueRange[0]/[1]（① 位置法主依据）
   *   currentPrice       : deep-analysis sections.conclusion.currentPrice（缺则用 analysis quote.price 兜底）
   *   rating             : deep-analysis sections.conclusion.overallRating（① 无区间时的词表兜底）
   *   fundamentalScore   : analysis fundamental.score
   *   techVerdict        : price-action longTerm.verdict（第53条起只用这一项）
   *   prosperityTone     : industry-prosperity verdict.tone（bull/neutral/bear）
   *   prosperityError    : industry-prosperity 的 error（如 NO_SW2_SECTOR → 不可判）
   *   longTermVerdict    : long-term-judgment judgment.verdict
   *   ext                : [第69条] 解释点原料，字段全可选，缺即「等外部供料 / 未取到」
   *     .pe .pb .peg .roe .debtToEquity .ocfPerShare .netMargin
   *     .peStats{low,high,mean} .pbStats{low,high,mean}
   *     .dcfPerShare .dcfPremium .companyType .companyTypeName .debtLine
   *     .ma250{value,positionPct,slopeState} .ma120{value,position}
   *     .volRatio .bias5 .support{low,high,center}
   *     .prosperityDrivers[]（② 的驱动文本，原样透传）
   *     .entryAnchor（段③ 已算好的进场价，⑥ 块只读它，不重算）
   * 注：samedayVerdict 入参已按第53条 16:32:56 修订**退出本模型**，传了也不读。
   */
  function judge(input) {
    var i = input || {};
    var ext = i.ext || {};
    var rating = i.rating == null ? null : String(i.rating);
    var tech = i.techVerdict == null ? null : String(i.techVerdict);
    var lt = i.longTermVerdict == null ? null : String(i.longTermVerdict);
    var fscore = numOf(i.fundamentalScore);
    var tone = i.prosperityTone == null ? null : String(i.prosperityTone);

    // ---------------------------------------------------------------- [第70条] 外部供料消费
    // 消费条件（WB-C3）：ext.feed 可能整体缺失（服务端 READ_FAILED 响应无该键），
    //   故一律写 (i.ext && i.ext.feed)，绝不写 ext.feed.ok —— undefined.ok 会抛 TypeError 打断整页。
    // expired:true = 整份不可判（过期），8 个已接点全部回落 FEED_TEXT。
    var feed = (i.ext && i.ext.feed) ? i.ext.feed : null;
    var feedOn = !!(feed && feed.ok === true && feed.expired !== true);
    var feedAsOf = (feedOn && feed.asOf) ? String(feed.asOf) : '';
    var feedSource = (feedOn && feed.source) ? String(feed.source) : '';

    /** 取一个「真有值」的供料点：整份不可用 / 过期 / 点缺席 / verdict 空 / confidence=unavailable → null */
    function feedPointOf(key) {
      if (!feedOn || !feed || !feed.points) return null;
      var p = feed.points[key];
      if (!p || typeof p !== 'object') return null;
      if (p.parts) {   // fun.m4：1 点 3 段，只要有一段有值就算「已供料」
        var any = false;
        for (var kk in p.parts) {
          if (p.parts[kk] && typeof p.parts[kk].verdict === 'string' && p.parts[kk].verdict) any = true;
        }
        return any ? p : null;
      }
      if (typeof p.verdict !== 'string' || !p.verdict) return null;
      if (p.confidence === 'unavailable') return null;
      return p;
    }

    /** 造一个 feed 点：有供料值 → 值 + 日期/来源三字段；否则**一个字不改**回落原 FEED_TEXT 文案 */
    function mkFeedPoint(key, label, noFeedNote) {
      var p = feedPointOf(key);
      if (!p) return mkPoint(key, label, 'feed', null, noFeedNote, '需外部供料');
      return mkPoint(key, label, 'feed', null, label + '：' + p.verdict, '外部供料 · 未经本系统核验', {
        value: p.verdict, asOf: feedAsOf, source: feedSource, url: p.sourceUrl || ''
      });
    }

    var items = [];

    // ---------------------------------------------------------------- [第71条 S1] PE 行业均值·四态显示矩阵
    // 07 §三 3.1（显示矩阵）/ 3.2（算术公式钉死）/ 3.3（来源标签随数据源切换）/ 3.4（内部兜底不连坐 feed）。
    // 定位：本点 role 仍是 'feed'、verdict 恒 null —— 不参与聚合、不进分母，分数零变动（§三 3.5）。
    var PEERS_LABEL = 'PE 行业均值';
    var PEERS_NOFEED = PEERS_LABEL + '：' + FEED_TEXT;

    /** 有效正数才返回数值；null/非数/0/负 一律 null（态 0 有效性闸用，M1/W1） */
    function peersPos(v) {
      var n = numOf(v);
      return (n == null || n <= 0) ? null : n;
    }

    /** 外部文案里抠第一个正数（抠不到返回 null，绝不替外部编数） */
    function peersNumIn(text) {
      var m = String(text == null ? '' : text).match(/-?\d+(?:\.\d+)?/);
      return m ? peersPos(parseFloat(m[0])) : null;
    }

    /** 相对倍数：ratio = 行业均值 ÷ 个股 PE；持平带 [0.95,1.05] → 「接近行业均值」（§三 3.2，禁写「相对低 1.01×」）*/
    function peersRelText(pe, avg) {
      var ratio = avg / pe;
      if (ratio >= 0.95 && ratio <= 1.05) return '接近行业均值';
      return (pe < avg ? '相对低 ' : '相对高 ') + fmt2(ratio) + '×（约 ' + (pe / avg * 100).toFixed(0) + '%）';
    }

    /** val.peers 四态：态 0 闸 → 态 1/3 外部优先 → 态 2 内部兜底 → 原文案 */
    function mkPeersPoint() {
      var pe = peersPos(ext.pe);           // 个股 PE（g2Ext.pe ← fundamental.metrics.pe）
      var avgIn = peersPos(ext.industryPe); // 内部东财行业均值（g2Ext.industryPe ← analysis.comparison）
      var pEx = feedPointOf('val.peers');   // 外部同行样本（可能 null / 过期不连坐内部）
      var exText = pEx ? pEx.verdict : '';
      // 态 0：个股 PE 无效，或内外均值全无 → 原文案。优先级最高，禁渲染「PE -8.20 vs 15.93」
      if (pe == null || (avgIn == null && !pEx)) {
        return mkPoint('val.peers', PEERS_LABEL, 'feed', null, PEERS_NOFEED, '需外部供料');
      }
      // 态 1 / 3：外部优先（同行样本），内部有值则作尾注（不并列两行）
      if (pEx) {
        var exNum = peersNumIn(exText);
        var noteEx = 'PE ' + fmt2(pe) + ' 倍 · 同行均值 ' + exText;
        if (exNum != null) noteEx += ' · ' + peersRelText(pe, exNum);
        noteEx += '（外部供料' + (feedAsOf ? ' · ' + feedAsOf : '') + '）';
        if (avgIn != null) noteEx += ' · 东财行业均值 ' + fmt2(avgIn);
        return mkPoint('val.peers', PEERS_LABEL, 'feed', null, noteEx, '外部供料 · 未经本系统核验', {
          value: exText, asOf: feedAsOf, source: feedSource, url: pEx.sourceUrl || ''
        });
      }
      // 态 2：内部有值、外部无 —— 只搬算术，不写任何结论词（§三 3.6）
      var noteIn = 'PE ' + fmt2(pe) + ' 倍 · 行业均值 ' + fmt2(avgIn) + ' 倍（东财行业估值）· ' + peersRelText(pe, avgIn);
      return mkPoint('val.peers', PEERS_LABEL, 'feed', null, noteIn, 'analysis · comparison.industryAvg（东财行业均值）');
    }

    // ================= [第72条 20261215-d] 形态识别 × 多指标金叉对拍 =================
    // 定位：④ 技术面第 6 点由「恒等外部供料（role=feed）」改为内部现成数据四态对拍。
    // 取数（全部只读现成字段，不新增请求、不新增计算）：
    //   形态 ← price-action · shortTerm.pattern（实指 capitalFlow.computeVolumeIndicators 的
    //          breakout.pattern，capitalFlow.js:700-706 四值；「（近20日）」是判定窗口说明，源值不带）
    //   指标 ← analysis · technical.signals.macdSignal / kdjSignal（analysis.js:443-467）
    // **方向取自源模块 trendScore 的符号，本处不自行解释**（下表即全部映射，禁临时加同义词）。
    // role 恒 'explain'（静态，不随输入变）：不进 aggregatePoints 分母，分数零变动。
    var PATTERN_TITLE = '形态识别与多指标金叉对拍';
    var PATTERN_SRC = 'price-action · shortTerm.pattern + analysis · technical.signals';
    var PATTERN_SIGN = { '放量突破前高': 1, '放量跌破前低': -1, '缩量新高': -1, '无显著形态': 0 };
    var MACD_SIGN = { '金叉': 1, '多头': 1, '死叉': -1, '空头': -1, '中性': 0 };
    var KDJ_SIGN = { '偏多': 1, '超卖': 1, '偏空': -1, '超买': -1, '中性': 0 };
    // 三个非零形态枚举统一带「（近20日）」；「无显著形态」不加（它是结论，不是窗口描述）
    var PATTERN_20D = { '放量突破前高': 1, '放量跌破前低': 1, '缩量新高': 1 };

    function patternTextOf(raw) {
      var s = String(raw);
      return PATTERN_20D[s] ? (s + '（近20日）') : s;
    }
    /** 符号查表：不在表内返回 null（= 取值不在枚举内，绝不静默降级为 0） */
    function signOf(map, raw) {
      var v = map[String(raw)];
      return (v == null) ? null : v;
    }
    /**
     * 关系词（07 §三 3.2，2026-12-15 用户裁定后修正）：只说事实，不写「另一侧未给出方向」这类含糊话。
     *   同向（共振）/ 方向相反（不写「背离」）/ 形态为中性，仅指标给出方向 / 指标为中性，仅形态给出方向 / 均为中性，无共振
     */
    function relTextOf(p, s) {
      if (p === 0 && s === 0) return '形态与指标均为中性，无共振';
      if (p === 0) return '形态为中性，仅指标给出方向';
      if (s === 0) return '指标为中性，仅形态给出方向';
      return (p === s) ? '同向（共振）' : '方向相反';
    }

    /**
     * tech.pattern 四态 + 态 2'（07 §三 3.1）：
     *   态 0  两侧全缺 → 逐字回落 FEED_TEXT（与其余 9 个 feed 点同一文案）；
     *   态 1  形态 + 指标方向齐 → 对拍关系词；
     *   态 2  只有一侧 → 缺的一侧写「无法对拍」；形态侧缺=「形态数据未取到」，
     *         与源模块的「无显著形态」（明确结论）严格区分，禁互相退化；
     *   态 2' 两指标方向相反 → 「指标内部方向不一致，无法对拍」，不仲裁、不给方向词。
     */
    function mkPatternPoint() {
      var rawP = (ext.pattern == null) ? '' : String(ext.pattern);
      var rawM = (ext.macdSignal == null) ? '' : String(ext.macdSignal);
      var rawK = (ext.kdjSignal == null) ? '' : String(ext.kdjSignal);
      var pHas = !!rawP;
      var mHas = !!rawM;
      var kHas = !!rawK;

      // 态 0：全缺 → 原文案逐字（页面「等外部供料，未取到」字样因此点保留）
      if (!pHas && !mHas && !kHas) {
        return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
          PATTERN_TITLE + '：' + FEED_TEXT, '需外部供料');
      }

      var pTxt = pHas ? patternTextOf(rawP) : '形态数据未取到';
      var idxTxt = [mHas ? ('MACD ' + rawM) : '', kHas ? ('KDJ ' + rawK) : '']
        .filter(function (x) { return !!x; }).join(' / ');

      // 态 3：形态侧缺（指标有值也不冒充形态结论）
      if (!pHas) {
        var mS3 = mHas ? signOf(MACD_SIGN, rawM) : null;
        var kS3 = kHas ? signOf(KDJ_SIGN, rawK) : null;
        if (mS3 !== null && kS3 !== null && mS3 !== 0 && kS3 !== 0 && mS3 !== kS3) {
          return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
            PATTERN_TITLE + '：形态数据未取到；指标：' + idxTxt + ' → 指标内部方向不一致，无法对拍', PATTERN_SRC);
        }
        return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
          PATTERN_TITLE + '：形态数据未取到；指标：' + (idxTxt || '未取到') + ' → 缺形态侧，无法对拍', PATTERN_SRC);
      }

      // 态 2（形态有、指标侧不齐，含全缺）：不臆测方向
      if (!mHas || !kHas) {
        var missTxt = (!mHas && !kHas) ? 'MACD / KDJ 均未取到' : ((mHas ? 'KDJ' : 'MACD') + ' 未取到');
        return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
          PATTERN_TITLE + '：形态：' + pTxt + '；指标：' + (idxTxt ? (idxTxt + '，' + missTxt) : missTxt)
            + ' → 缺指标侧方向，无法对拍', PATTERN_SRC);
      }

      // 态 2'：两指标方向相反 → 不仲裁
      var mS = signOf(MACD_SIGN, rawM);
      var kS = signOf(KDJ_SIGN, rawK);
      if (mS !== null && kS !== null && mS !== 0 && kS !== 0 && mS !== kS) {
        return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
          PATTERN_TITLE + '：形态：' + pTxt + '；指标：' + idxTxt + ' → 指标内部方向不一致，无法对拍', PATTERN_SRC);
      }

      // 态 1：指标侧聚合（同号取号，中性不参与方向）+ 与形态对拍
      var pS = signOf(PATTERN_SIGN, rawP);
      var iS = (mS !== null && mS !== 0) ? mS : kS;
      if (pS === null || iS === null) {
        return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
          PATTERN_TITLE + '：形态：' + pTxt + '；指标：' + idxTxt + ' → 取值不在枚举内，无法对拍', PATTERN_SRC);
      }
      return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
        PATTERN_TITLE + '：形态：' + pTxt + '；指标：' + idxTxt + ' → ' + relTextOf(pS, iS), PATTERN_SRC);
    }
    // ================= [第72条 结束] =================


    // ① 估值：位置法优先（第55条）→ 词表兜底 → 不可判。位置法解决「评级词被覆盖成买入/卖出导致整项作废」。
    var vpos = valuationByPosition(i.fairValueLow, i.fairValueHigh, i.currentPrice);
    var vPoints = [];
    var vScoreVerdict = null;
    var vNote;
    var vSource;
    var vTitle = '';   // [第74条 S3] 悬停解释，只在位置法分支填
    if (vpos) {
      vScoreVerdict = vpos.score;
      // [第74条 S2] 主标签改「数据时点」，不再把快照价说成「现价」（07 v1.2 A-2 / W1）：
      //   插入位置＝数值之后、「位于/低于/高于」之前；数字后的空格原样保留 → 恰好一个空格接关系词。
      // [第79条 A] 盘中/收盘判定（07 §2.1 A1 修正表）——按**抓取时刻**判，不猜本机时钟：
      //   ① 当日抓当日价（fetchTime 日 == dataTime 日）：fetchTime 的 UTC+8 钟点 ≥ 15:00 → 收盘价，< 15:00 → 盘中价（取等归收盘）
      //   ② 跨日抓（fetchTime 日 > dataTime 日）：价已冻结（收盘后不再变，停牌冻结价同为最后收盘）→ 收盘价
      //   ③ fetchTime 日 < dataTime 日（未来价不可信）/ fetchTime 缺失或解析失败 → 退 A3 中立文案「数据时点」
      //   实现钉死：fetchTime 是 UTC ISO，阈值用 UTC 07:00 表示（07:00Z ≡ 15:00 北京），**禁止** getHours()（浏览器本地时区）
      //   与 new Date() 当前时刻参与判定（07 §2.1 实现约束）。
      var asOfTxt = (function () {
        if (!i.priceAsOf) return '数据时点未取到';
        var day = String(i.priceAsOf).slice(0, 10);
        var dayTxt = String(i.priceAsOf).slice(5) + ' ';
        var ft = i.priceFetchAt ? String(i.priceFetchAt) : '';
        var ftDay = /^\d{4}-\d{2}-\d{2}/.test(ft) ? ft.slice(0, 10) : '';
        var ftHm = ftDay ? ft.slice(11, 16) : '';
        if (!ftDay || !/^\d{2}:\d{2}$/.test(ftHm)) return dayTxt + '数据时点';   // 缺失/不可解析 → A3
        if (ftDay > day) return dayTxt + '收盘价';                                // 跨日抓 → 已冻结
        if (ftDay < day) return dayTxt + '数据时点';                              // 未来价 → A3
        return dayTxt + (ftHm >= '07:00' ? '收盘价' : '盘中价');                  // 同日按时点分（15:00 取等归收盘）
      })();
      vNote = vpos.note.replace(/^现价 ([\d.]+)/, '深析快照价 $1（' + asOfTxt + '）');
      // [第74条 R2] 时点不进来源串（只在主标签出现一次）；但必须保留「位置法」字样——
      //   test_r55_val_position 有「source 标注位置法，便于追溯与词表路径区分」的守卫断言（R2 的边界）
      vSource = 'deep-analysis · 深析快照价（位置法，非实时）';
      // 口径理由 + 生成时刻（生成时刻只此一处，不进主标签）
      vTitle = '判定与综合估值卡同源（第 55 条 S2），故用深析快照价'
        + (i.genAt ? ('；生成于 ' + i.genAt) : '');
    } else if (!rating) {
      vNote = '深度分析未就绪';
      vSource = 'deep-analysis · overallRating';
    } else if (rating in VALUATION_SCORE) {
      vScoreVerdict = VALUATION_SCORE[rating];
      vNote = rating;
      vSource = 'deep-analysis · overallRating';
    } else {
      vNote = '取值不在枚举内：' + rating;
      vSource = 'deep-analysis · overallRating';
    }
    vPoints.push(mkPoint('val.pos', '深析快照价 vs 合理区间（位置法）', 'score', vScoreVerdict, vNote, vSource, null, vTitle));
    // 解释点：PE 历史区间带（区间带描述，不发明分位百分数）
    if (numOf(ext.pe) != null) {
      var peBand = bandOf(ext.pe, ext.peStats);
      vPoints.push(mkPoint('val.pe', 'PE 历史区间位置', 'explain', null,
        peBand ? ('PE ' + peBand) : ('PE ' + ext.pe + '（历史区间未取到，只列现值）'),
        'deep-analysis · sections.valuation.peStats + fundamental.metrics.pe'));
    } else {
      vPoints.push(mkPoint('val.pe', 'PE 历史区间位置', 'feed', null, 'PE：' + FEED_TEXT, 'fundamental.metrics.pe'));
    }
    // 解释点：PEG（只作初筛提示，不硬判分）
    if (numOf(ext.peg) != null) {
      var pegV = numOf(ext.peg);
      vPoints.push(mkPoint('val.peg', 'PEG 初筛', 'explain', null,
        'PEG ' + pegV + (pegV < 1 ? ' < 1，初筛偏便宜；按口径只作提示，不作硬判分' : ' ≥ 1，初筛不占优；只作提示，不作硬判分'),
        'analysis · fundamental.metrics.peg'));
    } else {
      vPoints.push(mkPoint('val.peg', 'PEG 初筛', 'explain', null, 'PEG 未取到', 'fundamental.metrics.peg'));
    }
    // 解释点：PB 与行业类型
    if (numOf(ext.pb) != null) {
      var pbBand = bandOf(ext.pb, ext.pbStats);
      vPoints.push(mkPoint('val.pb', 'PB 与行业类型', 'explain', null,
        'PB ' + (pbBand || ext.pb) + '；行业类型 ' + (ext.companyTypeName || '未标注')
          + '（PB 主要服务重资产 / 周期低谷，其余类型只作参考）',
        'deep-analysis · pbStats + conclusion.companyTypeName'));
    } else {
      vPoints.push(mkPoint('val.pb', 'PB 与行业类型', 'explain', null, 'PB 未取到', 'fundamental.metrics.pb'));
    }
    // 解释点：DCF 保守锚（理论锚，不作硬判分）
    if (numOf(ext.dcfPerShare) != null) {
      vPoints.push(mkPoint('val.dcf', 'DCF 保守锚', 'explain', null,
        'DCF 每股 ' + fmt2(ext.dcfPerShare) + ' 元'
          + (numOf(ext.dcfPremium) != null ? '（现价相对其溢价 ' + fmt2(ext.dcfPremium) + '%）' : '')
          + '；DCF 高度依赖假设，只作理论锚',
        'deep-analysis · sections.dcf.perShareValue/premium'));
    } else {
      vPoints.push(mkPoint('val.dcf', 'DCF 保守锚', 'explain', null, 'DCF 明细未取到', 'deep-analysis · sections.dcf'));
    }
    // 供料点：PE 行业均值（[第71条] 内部东财行业均值兜底）、增速修正
    //   （第70条起接 data/feed/decision/<symbol>.json；无值/过期一律回落原句）
    vPoints.push(mkPeersPoint());
    vPoints.push(mkFeedPoint('val.revise', '增速修正 / PEG 陷阱', '增速修正 / PEG 陷阱：' + FEED_TEXT));
    items.push(mkItem('①', 'valuation', '估值', vPoints, vNote, vSource));

    // ② 行业景气（[第52条 S3] 双层判定：note 由后端合成表给出，前端不再二次判断）
    var pPoints = [];
    var pVerdict = null;
    var pNote;
    if (tone && (tone === 'bull' || tone === 'neutral' || tone === 'bear')) {
      pVerdict = tone === 'bull' ? 1 : (tone === 'bear' ? -1 : 0);
      pNote = i.prosperityNote ? String(i.prosperityNote)
        : (tone === 'bull' ? '景气上行' : (tone === 'bear' ? '景气下行' : '景气中性'));
    } else {
      pNote = i.prosperityError === 'NO_SW2_SECTOR' ? '无申万二级归属，不可判'
        : (i.prosperityError === 'PROSPERITY_ANALYSIS_UNKNOWN' ? '外部证据不足，景气不可判' : '景气度未取到，不可判');
    }
    pPoints.push(mkPoint('pro.tone', '景气方向（研报 tone）', 'score', pVerdict, pNote,
      'industry-prosperity · verdict.tone（合成档）'));
    // 解释点：供需与产能（取后端给出的驱动文本原文；不给就不编）
    var pDrivers = Array.isArray(ext.prosperityDrivers) ? ext.prosperityDrivers.filter(function (s) { return s; }) : [];
    if (pDrivers.length) {
      pPoints.push(mkPoint('pro.supply', '供需格局与产能', 'explain', null,
        '驱动原文：' + pDrivers.slice(0, 3).join('；'),
        'industry-prosperity · analysis.drivers'));
    } else {
      pPoints.push(mkPoint('pro.supply', '供需格局与产能', 'explain', null,
        '本条景气结论未附驱动原文（研报未取到结构化驱动）',
        'industry-prosperity · analysis.drivers'));
    }
    pPoints.push(mkFeedPoint('pro.stage', '渗透率阶段', '渗透率阶段：' + FEED_TEXT));
    pPoints.push(mkFeedPoint('pro.capex', '资本开支周期', '资本开支周期：' + FEED_TEXT));
    pPoints.push(mkFeedPoint('pro.tech', '技术路线替代风险', '技术路线替代风险：' + FEED_TEXT));
    pPoints.push(mkFeedPoint('pro.chain', '产业链位置与利润分配', '产业链位置与利润分配：' + FEED_TEXT));
    pPoints.push(mkFeedPoint('pro.trend', '真趋势 vs 一次性主题', '真趋势 vs 一次性主题：' + FEED_TEXT));
    items.push(mkItem('②', 'prosperity', '行业景气', pPoints, pNote,
      'industry-prosperity · verdict.tone（合成档）'));

    // ③ 基本面：≥60 记 +1，<60 记 -1（第53条保留「低于 60 记 -1」）
    var fPoints = [];
    var fVerdict = null;
    var fNote;
    if (fscore == null) {
      fNote = '评分未取到';
    } else {
      fVerdict = fscore >= FUNDAMENTAL_MIN ? 1 : -1;
      fNote = fscore + ' 分（阈值 ' + FUNDAMENTAL_MIN + '）';
    }
    fPoints.push(mkPoint('fun.score', '基本面评分', 'score', fVerdict, fNote, 'analysis · fundamental.score'));
    if (numOf(ext.roe) != null) {
      var roe = numOf(ext.roe);
      fPoints.push(mkPoint('fun.roe', 'ROE 水平', 'explain', null,
        'ROE ' + fmt2(roe) + '%，' + (roe >= 10 ? '长期不低于 10% 的门槛之上' : '低于 10% 门槛，盈利质量需打折'),
        'analysis · fundamental.metrics.roe'));
    } else {
      fPoints.push(mkPoint('fun.roe', 'ROE 水平', 'explain', null, 'ROE 未取到', 'fundamental.metrics.roe'));
    }
    if (numOf(ext.ocfPerShare) != null) {
      fPoints.push(mkPoint('fun.cash', '经营现金流', 'explain', null,
        '每股经营现金流 ' + fmt2(ext.ocfPerShare) + ' 元（为正）；现金流与净利润的匹配度需 CFO 总额与净利润比值，'
          + '本页只取到每股口径，不据此判「匹配」',
        'analysis · fundamental.metrics.operatingCashFlowPerShare'));
    } else {
      fPoints.push(mkPoint('fun.cash', '经营现金流', 'explain', null, '经营现金流未取到', 'fundamental.metrics.operatingCashFlowPerShare'));
    }
    if (ext.debtLine) {
      fPoints.push(mkPoint('fun.debt', '资产负债率与行业相称', 'explain', null,
        String(ext.debtLine), 'analysis · fundamental.dimensionLogic.health'));
    } else if (numOf(ext.debtToEquity) != null) {
      fPoints.push(mkPoint('fun.debt', '资产负债率与行业相称', 'explain', null,
        '资产负债率 ' + fmt2(ext.debtToEquity) + '%（未取到该行业合理区间，只列现值）',
        'analysis · fundamental.metrics.debtToEquity'));
    } else {
      fPoints.push(mkPoint('fun.debt', '资产负债率与行业相称', 'explain', null, '资产负债率未取到', 'fundamental.metrics.debtToEquity'));
    }
    // 供料点：4M 三段（1 点 3 段逐项列，缺段写「未供料」，不合并成一个判定值、不因缺一段整点丢弃）
    var m4 = feedPointOf('fun.m4');
    if (!m4) {
      fPoints.push(mkPoint('fun.m4', '商业模式 / 护城河 / 管理层', 'feed', null,
        '商业模式 / 护城河 / 管理层（4M）：' + FEED_TEXT, '需外部供料'));
    } else {
      var m4segs = [['businessModel', '商业模式'], ['moat', '护城河'], ['management', '管理层']];
      var m4parts = [];
      var m4url = '';
      for (var mi = 0; mi < m4segs.length; mi += 1) {
        var pp = m4.parts[m4segs[mi][0]];
        var pv = (pp && typeof pp.verdict === 'string' && pp.verdict && pp.confidence !== 'unavailable') ? pp.verdict : '未供料';
        m4parts.push(m4segs[mi][1] + '：' + pv);
        if (pp && pp.sourceUrl && !m4url) m4url = pp.sourceUrl;
      }
      var m4txt = '4M：' + m4parts.join('；');
      fPoints.push(mkPoint('fun.m4', '商业模式 / 护城河 / 管理层', 'feed', null, m4txt,
        '外部供料 · 未经本系统核验', { value: m4txt, asOf: feedAsOf, source: feedSource, url: m4url }));
    }
    items.push(mkItem('③', 'fundamental', '基本面', fPoints, fNote, 'analysis · fundamental.score'));

    // ④ 技术面：只看技术面长期（上行 +1 / 震荡 0 / 下行 -1）；当日方向不进判定/note/source
    var tPoints = [];
    var tVerdict = null;
    var tNote;
    if (inEnum(ENUMS.tech, tech)) {
      tVerdict = TECH_SCORE[tech];
      tNote = '长期' + tech;
    } else {
      tNote = tech ? ('取值不在枚举内：' + tech) : '技术面长期未取到';
    }
    tPoints.push(mkPoint('tech.verdict', '技术面长期趋势', 'score', tVerdict, tNote,
      'price-action · data.longTerm.verdict'));
    var ma250 = ext.ma250 || null;
    var ma120 = ext.ma120 || null;
    if (ma250 && numOf(ma250.value) != null) {
      tPoints.push(mkPoint('tech.ma', '长期均线结构', 'explain', null,
        '年线 ' + fmt2(ma250.value) + (ma250.slopeState ? '（' + ma250.slopeState + '）' : '')
          + (numOf(ma250.positionPct) != null ? '，价格偏离 ' + fmt2(ma250.positionPct) + '%' : '')
          + (ma120 && numOf(ma120.value) != null ? '；半年线 ' + fmt2(ma120.value) + (ma120.position ? '（价格在其' + ma120.position + '）' : '') : ''),
        'price-action · longTerm.ma250/ma120'));
    } else {
      tPoints.push(mkPoint('tech.ma', '长期均线结构', 'explain', null, '长期均线未取到', 'price-action · longTerm.ma250'));
    }
    var volRatio = numOf(ext.volRatio);
    if (volRatio != null) {
      tPoints.push(mkPoint('tech.vol', '量价配合', 'explain', null,
        '量比 ' + volRatio + (volRatio < 1 ? '（缩量）' : '（放量）')
          + (volRatio >= 1.5 ? '，放量但需与价格方向同向才算确认' : '，未出现放量突破'),
        'price-action · shortTerm.volRatio'));
    } else {
      tPoints.push(mkPoint('tech.vol', '量价配合', 'explain', null, '量比未取到', 'price-action · shortTerm.volRatio'));
    }
    var bias5 = numOf(ext.bias5);
    if (bias5 != null) {
      tPoints.push(mkPoint('tech.chase', '追高陷阱', 'explain', null,
        '5 日乖离 ' + fmt2(bias5) + '%' + (Math.abs(bias5) >= 8 ? '，已明显远离短期均线，属追高区' : '，未远离均线，未触发追高'),
        'price-action · shortTerm.bias5'));
    } else {
      tPoints.push(mkPoint('tech.chase', '追高陷阱', 'explain', null, '乖离率未取到', 'price-action · shortTerm.bias5'));
    }
    if (volRatio != null) {
      tPoints.push(mkPoint('tech.break', '放量跌破支撑', 'explain', null,
        volRatio < 1.5 ? '当前缩量（量比 ' + volRatio + '），未构成放量跌破' : '当前放量，需盯关键支撑是否失守',
        'price-action · shortTerm.volRatio + supports'));
    } else {
      tPoints.push(mkPoint('tech.break', '放量跌破支撑', 'explain', null, '量比未取到，无法判', 'price-action · shortTerm'));
    }
    // [第72条] 原「恒等外部供料（role=feed）」→ 内部现成数据四态对拍（role 恒 explain，不进聚合分母）
    tPoints.push(mkPatternPoint());
    items.push(mkItem('④', 'tech', '技术面', tPoints, tNote, 'price-action · data.longTerm.verdict'));

    // ⑤ 长期走势（[第52条 S6-c] 三态分开说：计算中 / 未取到（数据不足）/ 未就绪）
    var lPoints = [];
    var lVerdict = null;
    var lNote;
    if (!inEnum(ENUMS.longTerm, lt)) {
      lNote = '长期判断未就绪';
      if (i.longTermNote) lNote = String(i.longTermNote);
      else if (i.longTermState === 'pending') lNote = '长期判断计算中（最长约 60s，算完自动刷新）';
      else if (i.longTermState === 'failed') lNote = '长期判断未取到（数据不足）';
      if (lt) lNote = '取值不在枚举内：' + lt;
    } else {
      lVerdict = LONGTERM_SCORE[lt];
      lNote = lt;
    }
    lPoints.push(mkPoint('lt.verdict', '长期走势判断', 'score', lVerdict, lNote,
      'long-term-judgment · judgment.verdict'));
    // 解释点：与 ①–④ 的互证/反证一句话（只解释不重判，本地分值拼句）
    var prev = items.slice(0, 4);
    var agree = 0;
    var clash = 0;
    var parts = [];
    for (var q = 0; q < prev.length; q++) {
      var sPrev = prev[q].score;
      parts.push(prev[q].no + (sPrev == null ? '—' : fmtScore(sPrev)));
      if (lVerdict != null && sPrev != null) {
        if (sPrev === lVerdict || (sPrev >= 0 && lVerdict >= 0)) agree += 1;
        else clash += 1;
      }
    }
    lPoints.push(mkPoint('lt.cross', '与前四项的互证', 'explain', null,
      '前四项分值 ' + parts.join(' / ') + '；同向 ' + agree + ' 项、反向 ' + clash + ' 项（只做互证说明，不重判分值）',
      '本页 ①–④ 项分（本地拼句）'));
    items.push(mkItem('⑤', 'longTerm', '长期走势', lPoints, lNote,
      'long-term-judgment · judgment.verdict'));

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
      schemaVersion: G2_DECISION_SCHEMA_VERSION,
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
      prosperityDetail: i.prosperityDetail || null,
      // [第70条] 供料状态摘要（只给「段② 底部一行」用；不参与打分、不进 items）
      feedInfo: feed ? {
        ok: feed.ok === true,
        expired: feed.expired === true,
        asOf: feed.asOf || null,
        source: feed.source || null,
        problems: Array.isArray(feed.problems) ? feed.problems : []
      } : null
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
   *  「不新增第 6 行、不改表结构」——它插在 ② 项展开区内，仍属同一个 sd-g2-box。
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

  /** 点值渲染：+1 / 0 / −1 / 缺口 / 已供料（[第70条] 供料不是 ±1 判定，用中性色，不得用红绿） */
  function pointMark(p) {
    if (p.role === 'feed') {
      return p.feedValue ? { cls: 'sd-g2-pt-feed', text: '已供料' } : { cls: 'sd-g2-pt-na', text: '缺口' };
    }
    if (p.role === 'explain') return { cls: 'sd-g2-pt-na', text: '说明' };
    if (p.verdict === null) return { cls: 'sd-g2-pt-na', text: '—' };
    if (p.verdict > 0) return { cls: 'sd-g2-pt-ok', text: '+1' };
    if (p.verdict < 0) return { cls: 'sd-g2-pt-no', text: '-1' };
    return { cls: 'sd-g2-pt-mid', text: '0' };
  }

  /** [第70条] 供料四要素之一二：日期 + 来源（+ 原文链接，仅 http(s)）；文本一律过 esc */
  function feedMetaHtml(p) {
    if (!p || !p.feedValue) return '';
    var out = '<span class="sd-g2-ptfeed">供料日期 ' + esc(p.feedAsOf || '—')
      + ' · 来源 ' + esc(p.feedSource || '—');
    if (p.feedUrl && /^https?:\/\//i.test(String(p.feedUrl))) {
      out += ' · <a class="sd-g2-ext-a" href="' + esc(p.feedUrl) + '" target="_blank" rel="noopener">原文</a>';
    }
    out += ' · 外部供料 · 未经本系统核验</span>';
    return out;
  }

  /**
   * [第70条] 段② 底部「供料状态」一行（同屏至多一行，优先级：整份错误 > 过期 > 字段无效）。
   *   整份错误码 → 「供料文件无法读取（code）」；过期 → 「供料已过期（asOf）」；
   *   字段无效 → 「供料有 N 项字段无效（字段:码；…）」，只列字段名+原因码，不列原始值、不含路径。
   *   file-missing / bad-symbol / ignored-by-scope 不上页面。
   */
  function buildFeedLine(fi) {
    if (!fi) return '';
    var probs = Array.isArray(fi.problems) ? fi.problems : [];
    var fatalCodes = ['too-large', 'bad-json', 'symbol-mismatch', 'bad-asof', 'bad-source'];
    var fatal = null;
    for (var a = 0; a < probs.length; a += 1) {
      if (fatalCodes.indexOf(probs[a].code) >= 0) { fatal = probs[a].code; break; }
    }
    if (fatal) return '<div class="sd-g2-feedline">供料文件无法读取（' + esc(fatal) + '）</div>';
    if (fi.expired) return '<div class="sd-g2-feedline">供料已过期（' + esc(fi.asOf || '—') + '）</div>';
    var counted = probs.filter(function (q) { return q.code === 'enum-invalid' || q.code === 'unknown-field'; });
    if (counted.length) {
      var list = counted.slice(0, 3).map(function (q) { return esc(q.field) + ':' + esc(q.code); }).join('；');
      if (counted.length > 3) list += '；…';
      return '<div class="sd-g2-feedline">供料有 ' + counted.length + ' 项字段无效（' + list + '）</div>';
    }
    return '';
  }

  /** 展开区：考察点逐条（点值 + 一句解释 + 来源字段名）；extHtml = ② 的外部证据块（可为空） */
  function buildPointsHtml(it, extHtml) {
    var pts = Array.isArray(it.points) ? it.points : [];
    var rows = pts.map(function (p) {
      var m = pointMark(p);
      return '<div class="sd-g2-ptline">'
        + '<span class="sd-g2-ptv ' + m.cls + '">' + esc(m.text) + '</span>'
        + '<span class="sd-g2-ptl">' + esc(p.label) + '：</span>'
        + '<span class="sd-g2-ptn"' + (p.title ? ' title="' + esc(p.title) + '"' : '') + '>' + esc(p.note) + '</span>'
        + (p.source ? '<span class="sd-g2-ptsrc">' + esc(p.source) + '</span>' : '')
        + feedMetaHtml(p)
        + '</div>';
    }).join('');
    var cov = '可判 ' + pts.filter(function (p) { return p.role === 'score' && p.verdict !== null; }).length
      + '/' + pts.filter(function (p) { return p.role === 'score'; }).length + ' 计分点 · 共 ' + pts.length + ' 个考察点';
    return '<div class="sd-g2-body">'
      + '<div class="sd-g2-bh">' + esc(it.label) + ' · ' + esc(cov) + '</div>'
      + rows
      + '<div class="sd-g2-psrc">判定来源：' + esc(it.source) + '</div>'
      + (it.no === '②' ? (extHtml || '') : '')
      + '</div>';
  }

  /** 段② 五标准逐条核对（[第69条] 每项一个折叠：标题行常显、解释收进展开区）
   *  标题行四要素：项名 + 项分 + 一句结论 + 可判 X/Y 点（07 §四 S5 / S7-3）。
   *  保留 `<div class="sd-g2-row">` 字面结构（5 行，既有守卫按它计数）。 */
  function buildChecklistHtml(input) {
    var g = (input && input.items && input.score != null) ? input : judge(input);
    var extHolder = buildExtBlock(g.prosperityDetail);
    var rows = g.items.map(function (it) {
      var s = (it.score === undefined) ? null : it.score;
      var mark = s === null ? '—' : (s > 0 ? '✓' : (s < 0 ? '✗' : '·'));
      var cls = s === null ? 'sd-g2-na' : (s > 0 ? 'sd-g2-ok' : (s < 0 ? 'sd-g2-no' : 'sd-g2-mid'));
      var pts = Array.isArray(it.points) ? it.points : [];
      var scoring = pts.filter(function (p) { return p.role === 'score'; });
      var okScoring = scoring.filter(function (p) { return p.verdict !== null; });
      var sum = fmtScore(s == null ? 0 : s);
      return '<details class="sd-g2-fold" data-no="' + esc(it.no) + '">'
        + '<summary class="sd-g2-sum">'
        + '<div class="sd-g2-row">'
        + '<span class="sd-g2-mark ' + cls + '">' + mark + '</span>'
        + '<span class="sd-g2-no">' + esc(it.no) + '</span>'
        + '<span class="sd-g2-label">' + esc(it.label) + '</span>'
        + '<span class="sd-g2-note">' + esc(it.note) + '</span>'
        + '<span class="sd-g2-pt">' + (s === null ? '不可判' : sum) + '</span>'
        + '<span class="sd-g2-cov">可判 ' + okScoring.length + '/' + scoring.length + ' 点</span>'
        + '<span class="sd-g2-src">' + esc(it.source) + '</span>'
        + '</div></summary>'
        + buildPointsHtml(it, extHolder)
        + '</details>';
    }).join('');
    var meta = ['可判 ' + g.judged + '/共 ' + g.total];
    if (g.neutral) meta.push('中性 ' + g.neutral + ' 项');
    if (g.total - g.judged) meta.push((g.total - g.judged) + ' 项不可判');
    var foot = '<div class="sd-g2-foot">得分 ' + fmtScore(g.score) + ' / ' + SCORE_MAX + '（' + meta.join('，') + '）'
      + '<span class="sd-g2-ver">口径 ' + esc(G2_DECISION_SCHEMA_VERSION) + '</span></div>';
    // [第70条] 供料状态行：`.sd-g2-foot` 之前、同屏至多一行（优先级见 buildFeedLine）
    var feedLine = buildFeedLine(g.feedInfo);
    return '<div class="sd-g2-box"><div class="sd-g2-h">五标准逐条核对</div>' + rows + feedLine + foot + '</div>';
  }

  /**
   * [第69条 S4] ⑥ 参考锚点块：不打分、不进总分，落在段③ 内部（不是段② 的第六行），
   *   因为段③ 已有「进场参考锚」常显行，再挂一个含进场价的块会让同页出现两个进场价。
   * 三行静态展示 + 仓位上限：①技术止损位 ②逻辑止损与退出条件（静态清单）③仓位上限；
   *   进场价参考由段③ 既有行承担，这里只标注去重。
   * 按 11-拍板 §三 第 3 项：**不实现「逻辑止损已触发」结论区灰字提示**，勾选不产生任何跨区联动。
   */
  function buildAnchorBlock(input) {
    var i = input || {};
    var ext = i.ext || {};
    var sup = ext.support || null;
    var supC = sup ? numOf(sup.center) : null;
    if (supC == null && sup) {
      var sl = numOf(sup.low), sh = numOf(sup.high);
      if (sl != null && sh != null) supC = Math.round((sl + sh) / 2 * 1000) / 1000;
    }
    var rows = [];
    rows.push('<div class="sd-g2-ptline"><span class="sd-g2-ptv sd-g2-pt-na">1</span>'
      + '<span class="sd-g2-ptl">进场价参考：</span><span class="sd-g2-ptn">'
      + (numOf(ext.entryAnchor) != null
        ? ('¥' + fmt2(ext.entryAnchor) + '（合理区间下沿 × 安全边际，已在上方「进场参考锚」行给出）')
        : '等估值区间（上方进场参考锚未取到）')
      + '</span><span class="sd-g2-ptsrc">段③·进场参考锚</span></div>');
    rows.push('<div class="sd-g2-ptline"><span class="sd-g2-ptv sd-g2-pt-na">2</span>'
      + '<span class="sd-g2-ptl">技术止损位：</span><span class="sd-g2-ptn">'
      + (supC != null
        ? ('¥' + fmt2(supC) + '（关键支撑带' + (sup.low != null && sup.high != null ? ' ' + fmt2(sup.low) + '~' + fmt2(sup.high) : '') + '中线），跌破即技术止损；MA20 未取到，未参与取低')
        : '未取到关键支撑位')
      + '</span><span class="sd-g2-ptsrc">price-action · shortTerm.supports</span></div>');
    rows.push('<div class="sd-g2-ptline"><span class="sd-g2-ptv sd-g2-pt-na">3</span>'
      + '<span class="sd-g2-ptl">逻辑止损与退出条件：</span><span class="sd-g2-ptn">'
      + LOGIC_STOP_LIST.map(function (x) { return '□ ' + x; }).join('　')
      + '（静态清单，勾选不产生任何联动、不改档、不改分）'
      + '</span><span class="sd-g2-ptsrc">用户在买入前自行确认</span></div>');
    rows.push('<div class="sd-g2-ptline"><span class="sd-g2-ptv sd-g2-pt-na">4</span>'
      + '<span class="sd-g2-ptl">仓位上限：</span><span class="sd-g2-ptn">需手工填写（未配置）——工作台没有总资金与风险偏好数据，不推算、不默认</span>'
      + '<span class="sd-g2-ptsrc">未接入</span></div>');
    return '<details class="sd-g2-fold sd-g2-anchor" data-no="⑥">'
      + '<summary class="sd-g2-sum"><div class="sd-g2-arow">'
      + '<span class="sd-g2-mark sd-g2-na">·</span>'
      + '<span class="sd-g2-no">⑥</span>'
      + '<span class="sd-g2-label">参考锚点</span>'
      + '<span class="sd-g2-note">进场价 / 技术止损 / 逻辑止损清单 / 仓位上限</span>'
      + '<span class="sd-g2-pt">不计分</span>'
      + '<span class="sd-g2-cov">执行层</span>'
      + '</div></summary>'
      + '<div class="sd-g2-body"><div class="sd-g2-bh">参考锚点 · 不打分、不进总分</div>' + rows.join('') + '</div>'
      + '</details>';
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
      + '#sdRoot .sd-g2-mid{color:#d9c07a}'
      + '#sdRoot .sd-g2-no2{color:#8b98a8}'
      + '#sdRoot .sd-g2-label{min-width:64px;color:#cfd9e4}'
      + '#sdRoot .sd-g2-note{color:#9aa7b6;flex:1 1 140px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
      + '#sdRoot .sd-g2-src{color:#6f7c8c;margin-left:auto;font-size:11px}'
      + '#sdRoot .sd-g2-foot{margin-top:6px;font-size:11px;color:#7f8b9a}'
      + '#sdRoot .sd-g2-ver{color:#5d6a79;margin-left:8px}'
      // [第69条 S5] 折叠：原生 details/summary，默认收起，窄屏纵向流
      + '#sdRoot .sd-g2-fold{border-bottom:1px dashed #1d2430}'
      + '#sdRoot .sd-g2-fold:last-of-type{border-bottom:none}'
      + '#sdRoot .sd-g2-sum{display:block;cursor:pointer;list-style:none;padding:2px 0}'
      + '#sdRoot .sd-g2-sum::-webkit-details-marker{display:none}'
      + '#sdRoot .sd-g2-sum::marker{display:none;content:""}'
      + '#sdRoot .sd-g2-sum .sd-g2-row{border-bottom:none;padding:2px 0}'
      + '#sdRoot .sd-g2-sum:hover .sd-g2-label{color:#e6edf5}'
      + '#sdRoot .sd-g2-pt{color:#cfd9e4;font-weight:700;font-variant-numeric:tabular-nums}'
      + '#sdRoot .sd-g2-cov{color:#6f7c8c;font-size:11px;white-space:nowrap}'
      + '#sdRoot .sd-g2-fold[open] > .sd-g2-sum .sd-g2-label{color:#e6edf5}'
      + '#sdRoot .sd-g2-body{margin:2px 0 8px 22px;padding:6px 8px;border-left:2px solid #26313f;background:rgba(255,255,255,.02);font-size:11px;color:#9aa7b6;line-height:1.65}'
      + '#sdRoot .sd-g2-bh{color:#cfd9e4;margin-bottom:3px}'
      + '#sdRoot .sd-g2-ptline{display:flex;flex-wrap:wrap;gap:4px;align-items:baseline;margin-top:3px}'
      + '#sdRoot .sd-g2-ptv{min-width:34px;font-weight:700;flex:0 0 auto}'
      + '#sdRoot .sd-g2-pt-ok{color:#7ad0a2}'
      + '#sdRoot .sd-g2-pt-no{color:#e08b8b}'
      + '#sdRoot .sd-g2-pt-mid{color:#d9c07a}'
      + '#sdRoot .sd-g2-pt-na{color:#6f7c8c}'
      // [第70条] 已供料：中性色（供料不是 ±1 判定，严禁复用 ok/no 红绿）
      + '#sdRoot .sd-g2-pt-feed{color:#8fb6d9}'
      + '#sdRoot .sd-g2-ptfeed{color:#5b8fb9;font-size:10px;flex:1 1 100%;margin-top:1px}'
      + '#sdRoot .sd-g2-feedline{margin-top:6px;font-size:11px;color:#d9c07a}'
      + '#sdRoot .sd-g2-ptl{color:#cfd9e4;flex:0 0 auto}'
      + '#sdRoot .sd-g2-ptn{color:#9aa7b6;flex:1 1 160px;min-width:0;word-break:break-word}'
      + '#sdRoot .sd-g2-ptsrc{color:#5d6a79;font-size:10px;flex:0 0 auto;margin-left:auto}'
      + '#sdRoot .sd-g2-psrc{color:#5d6a79;margin-top:4px}'
      + '#sdRoot .sd-g2-anchor .sd-g2-mark{color:#6f7c8c}'
      // ⑥ 锚点标题行：与五标准行同观感，但独立类名（避免与段② 的 5 行计数混杂）
      + '#sdRoot .sd-g2-arow{display:flex;flex-wrap:wrap;gap:8px;align-items:baseline;font-size:12px;padding:2px 0}'
      // 段② 口径长行折叠（默认收起，文本一字未改）
      + '#sdRoot .sd-g2-meth{margin-top:6px}'
      + '#sdRoot .sd-g2-meth-s{cursor:pointer;font-size:11px;color:#8b98a8;list-style:none}'
      + '#sdRoot .sd-g2-meth-s::-webkit-details-marker{display:none}'
      + '#sdRoot .sd-g2-meth[open] > .sd-g2-meth-s{color:#cfd9e4}'
      // [第52条 S3] ② 展开区（外部证据），落在 ② 项展开区内
      + '#sdRoot .sd-g2-ext{margin:6px 0 2px;padding:6px 8px;border-left:2px solid #26313f;background:rgba(255,255,255,.03);font-size:11px;color:#9aa7b6;line-height:1.6}'
      + '#sdRoot .sd-g2-ext-h{color:#cfd9e4;margin-bottom:2px}'
      + '#sdRoot .sd-g2-ext-line{margin-top:2px}'
      + '#sdRoot .sd-g2-ext-a{color:#5b8fb9;text-decoration:none}'
      // 375px 窄屏：标题行不溢出、展开区纵向流
      + '@media(max-width:420px){#sdRoot .sd-g2-row{gap:6px}#sdRoot .sd-g2-label{min-width:52px}'
      + '#sdRoot .sd-g2-note{flex:1 1 80px}#sdRoot .sd-g2-body{margin-left:8px}}';
  }

  var API = {
    VERSION: VERSION,
    G2_DECISION_SCHEMA_VERSION: G2_DECISION_SCHEMA_VERSION,
    ENUMS: ENUMS,
    SCORE_TABLE: SCORE_TABLE,
    FUNDAMENTAL_MIN: FUNDAMENTAL_MIN,
    SCORE_MIN: SCORE_MIN,
    SCORE_MAX: SCORE_MAX,
    FEED_TEXT: FEED_TEXT,
    LOGIC_STOP_LIST: LOGIC_STOP_LIST,
    // [第55条] ① 位置法（导出供守卫与其它模块复用，避免第二处实现漂移）
    valuationByPosition: valuationByPosition,
    // [第69条] 聚合规则（导出供等价性 / 四分支守卫直接测）
    aggregatePoints: aggregatePoints,
    mkPoint: mkPoint,
    judge: judge,
    summaryText: summaryText,
    buildVerdictBlock: buildVerdictBlock,
    buildChecklistHtml: buildChecklistHtml,
    buildAnchorBlock: buildAnchorBlock,
    css: css
  };

  if (typeof window !== 'undefined') window.StockDecisionG2 = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})();
