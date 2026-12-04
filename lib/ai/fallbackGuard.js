/**
 * lib/ai/fallbackGuard.js — 统一兜底（20261203d · 第 3 期 3-3）
 * ====================================================================
 * G3 四态表（只修「真空白」，其余三态保留诚实标注）：
 *   ① 结构化失败   — 抛异常/空响应，现有 catch 已处理，不改
 *   ② 缓存保护     — 走缓存路径，不改
 *   ③ 纯推理降级   — 无 LLM 时用本地规则，已有 degraded 标注，不改
 *   ④ 真空白       — 输出完全为空/undefined/null → 本模块拦截并填充兜底文案
 *
 * 硬约束：兜底文案必须保留 2-2 自证头（dataTime/source/channelUsed/finality 不丢）
 */
'use strict';

const GUARD_VERSION = '20261203d';

/**
 * 兜底填充：只处理输出完全为空的情况
 * @param {*} output        原始输出（任意类型）
 * @param {object} ctx       上下文 { taskId, reason, _meta? }
 * @returns {{result:*, degraded:boolean, degradedReason:string|null}}
 */
function guard(output, ctx = {}) {
  // 不是真空白，原样返回（保留诚实降级标注）
  if (output !== null && output !== undefined && output !== '' && !(typeof output === 'string' && !output.trim())) {
    return { result: output, degraded: false, degradedReason: null };
  }

  // 真空白：填充降级结果 + 原因
  const taskId = ctx.taskId || 'unknown';
  const reason = ctx.reason || '输出为空（可能原因：模型额度耗尽 / 断网 / 上游超时）';

  // 构造降级文案（带自证头）
  const degradedResult = {
    degraded: true,
    degradedReason: reason,
    note: `【降级结果】本任务（${taskId}）输出为空，已自动填充降级占位。请稍后重试或检查模型/网络状态。`,
    _meta: ctx._meta || null, // 保留自证头
    guardVersion: GUARD_VERSION,
    at: new Date().toISOString(),
  };

  return { result: degradedResult, degraded: true, degradedReason: reason };
}

/**
 * 命中率表建议（只出建议不自动改权重）
 * marketEmotionWatch.js 已经是「只展示、不打分」模式，此处作为显式声明与未来扩展点
 * 不修改任何既有因子权重
 */
function hitRateSuggestion(watchData) {
  // 空实现：本期 marketEmotionWatch 已满足「只出建议不自动改权重」约束
  // 此函数作为显式接口，后续如需把命中率数据接入更细的建议逻辑再扩展
  return null;
}

module.exports = { guard, hitRateSuggestion, GUARD_VERSION };
