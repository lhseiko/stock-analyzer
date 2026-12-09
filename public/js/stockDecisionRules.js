/**
 * public/js/stockDecisionRules.js — 第 34 条「个股决策试点」G1 汇总规则（唯一裁决入口）
 * ==================================================================================
 * 规则来源：dialogue/34-个股决策试点/07-最终方案.md v3 §1.1（G1 代码级钉死三档）。
 * 本轮定位：只做「展示层汇总查表」，不吃任何行情接口、不做评分、不产生新指标。
 * 上一批决策引擎（lib/decisionEngine.js）已回滚，本文件不复活其任何逻辑。
 *
 * 三档（照 07 §1.1 原文，不得私自调参；改阈值须走 ai-consensus 协商）：
 *   高估                                   → 不建议
 *   低估 && verdict 非「看跌」 && 基本面分≥60 → 可考虑
 *   其余（含任何入参缺失）                    → 观察
 *
 * verdict 取值域实测：lib/sameDayJudgment.js:243 → 涨='看涨' / 跌='看跌' / 震荡='震荡'
 * （API GET /api/sameday-judgment/:symbol 的 judgment.verdict 同源；无「看多」一词）
 *
 * 双导出：浏览器挂 window.StockDecisionRules；Node 单测走 module.exports（抄 logicModel.js:536 范式）
 */
(function (root) {
  'use strict';

  // ---- 顶部集中常量（07 §1.1，改动须走协商）----
  /** M3：安全边际系数，回提案方原型值 0.85；v1 曾改 0.9 无出处，v2/v3 已回退。经验系数，非模型输出。 */
  var SAFETY_MARGIN = 0.85;
  /** G1：基本面评分阈值 60（判据 >=60）。经验阈值，非模型输出。 */
  var FUNDAMENTAL_SCORE_THRESHOLD = 60;
  /** V1：judgment.verdict 取值域里的「反对」档（唯一）；看涨=正向 / 震荡=中性。 */
  var VERDICT_AGAINST = ['看跌'];
  /** V1：完整取值域枚举，供 UI 与单测共用（不参与判定，只用于校对口径）。 */
  var VERDICTS = ['看涨', '看跌', '震荡'];

  /**
   * 三档汇总裁决（纯函数：只吃入参，不读全局、不 fetch、不算分）。
   * @param {{overallRating?:string, verdict?:string, fundamentalScore?:number}} input
   * @returns {'可考虑'|'观察'|'不建议'}
   */
  function decide(input) {
    var o = input || {};
    var rating = o.overallRating == null ? null : String(o.overallRating);
    var verdict = o.verdict == null ? null : String(o.verdict);
    var score = o.fundamentalScore == null ? null : Number(o.fundamentalScore);

    // 任一入参缺失 → 不瞎判，统一落「观察」（07 §1.1 用例 7）
    if (rating === null || verdict === null || score === null || !isFinite(score)) return '观察';

    if (rating === '高估') return '不建议';
    if (rating === '低估' && VERDICT_AGAINST.indexOf(verdict) === -1 && score >= FUNDAMENTAL_SCORE_THRESHOLD) {
      return '可考虑';
    }
    return '观察';
  }

  var API = {
    decide: decide,
    SAFETY_MARGIN: SAFETY_MARGIN,
    FUNDAMENTAL_SCORE_THRESHOLD: FUNDAMENTAL_SCORE_THRESHOLD,
    VERDICT_AGAINST: VERDICT_AGAINST.slice(),
    VERDICTS: VERDICTS.slice()
  };

  root.StockDecisionRules = API;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = API;
  }
})(typeof window !== 'undefined' ? window : this);
