/**
 * lib/examGate.js — EXAM_OUTSOURCE 全局开关 + done_ext 本地 AI 统一门禁（纯函数，0 模型）
 *
 * 口径（第 149 条 02 v3 / 07 v2）：
 *   - EXAM_OUTSOURCE 默认 off；仅当环境变量为 'on' 或 '1'（忽略大小写）时为 on。
 *   - on 时短路 A 类以外 13 个 done_ext 的本地生成/刷新入口；off 恢复旧行为。
 *   - A 类 M023/M036/M083 本地链已删除：永不复活，始终视为 blocked。
 *   - M008 双开关：EXAM_M008_LOCAL_CARD 默认 on；置 off 或 EXAM_OUTSOURCE=on 均挡。
 *   - 只挡生成/刷新，不挡只读缓存、确定性估值、非目标模块。
 */
'use strict';

// 第 149 条审计口径：16 个 done_ext = A3 + B3 + C6 + D4
const DONE_EXT_A = Object.freeze(['M023', 'M036', 'M083']); // 本地链已删
const DONE_EXT_B = Object.freeze(['M099', 'M104', 'M008']);
const DONE_EXT_C = Object.freeze(['M004', 'M010', 'M037', 'M064', 'M065', 'M079']);
const DONE_EXT_D = Object.freeze(['M039', 'M046', 'M052', 'M080']);
const DONE_EXT_IDS = Object.freeze([...DONE_EXT_A, ...DONE_EXT_B, ...DONE_EXT_C, ...DONE_EXT_D]);
const GATED_LOCAL_MODULES = Object.freeze([...DONE_EXT_B, ...DONE_EXT_C, ...DONE_EXT_D]); // 13 个有本地链
const DELETED_LOCAL_MODULES = DONE_EXT_A;
// v17：混合模块也只保留外部字段，本地生成入口一律停用
const MIXED_OUTSOURCE_IDS = Object.freeze(['M006', 'M015', 'M124']);
const V17_LOCAL_PAUSED_MODULES = Object.freeze([...GATED_LOCAL_MODULES, ...MIXED_OUTSOURCE_IDS]);

function outsourceOn(env) {
  const v = String((env || process.env).EXAM_OUTSOURCE || '').trim().toLowerCase();
  return v === 'on' || v === '1';
}

/** v17：M008 本地卡已停用（保留导出供旧调用点编译，恒定 false） */
function m008LocalCardOn() { return false; }

/** v17：M099 本地生成链按 G-06=A 暂停（保留导出供旧调用点编译，恒定 false，不读取任何本地开关） */
function m099LocalEnabled() { return false; }

/** 所有外部化模块（16 全外包 + 3 混合 + M038 仅外部解读字段）本地 AI 生成/刷新一律停用 */
function localAiBlocked(moduleId) {
  const id = String(moduleId || '').trim().toUpperCase();
  if (!/^M\d{3}$/.test(id)) return false;
  if (V17_LOCAL_PAUSED_MODULES.includes(id)) return true;
  if (id === 'M038') return true; // 仅外部解读字段；本地财报数值仍由确定性计算提供
  return false;
}

/** 兼容旧导出：M099 本地生成短路判定 */
function shortCircuitLocalM099(env) {
  return localAiBlocked('M099', env);
}

/** 统一短路返回码：M008 本地卡关闭优先报既有 M008_LOCAL_OFF，其余报 EXAM_OUTSOURCE_ON */
function localAiBlockCode(moduleId) {
  if (String(moduleId || '').toUpperCase() === 'M008') return 'M008_LOCAL_OFF';
  return 'EXAM_OUTSOURCE_ON';
}

/** 供 lib 返回对象使用的统一短路对象；未拦截时返回 null */
function localAiBlockResult(moduleId, env, opts) {
  if (!localAiBlocked(moduleId, env, opts)) return null;
  const code = localAiBlockCode(moduleId, env);
  return {
    success: false,
    ok: false,
    skipped: true,
    examOutsource: true,
    code,
    error: code,
    module: String(moduleId || '').toUpperCase(),
    message: code === 'M008_LOCAL_OFF'
      ? 'M008 本地亮点/雷点已停用（EXAM_M008_LOCAL_CARD=off）'
      : '外部试卷模式（EXAM_OUTSOURCE=on）：该模块本地 AI 生成已停用，仅展示已通过校验的外部答案或空态，不新调用本地模型。',
  };
}

/** 前端/接口提示语（保留旧 M099 文案以兼容既有测试） */
const SHORT_CIRCUIT_NOTICE = '第 155 条 v17 试卷模式：M099 本地生成链已停用，仅展示已校验并通过的外部答案；无答案时展示空态，不调用本地模型、不本地代答。';
const LOCAL_AI_PAUSED_NOTICE = '第 155 条 v17 试卷模式：该模块本地 AI 生成已停用，仅展示外部答案或空态。';

module.exports = {
  outsourceOn,
  shortCircuitLocalM099,
  m008LocalCardOn,
  m099LocalEnabled,
  localAiBlocked,
  localAiBlockCode,
  localAiBlockResult,
  DONE_EXT_IDS,
  DONE_EXT_A,
  DONE_EXT_B,
  DONE_EXT_C,
  DONE_EXT_D,
  GATED_LOCAL_MODULES,
  DELETED_LOCAL_MODULES,
  MIXED_OUTSOURCE_IDS,
  V17_LOCAL_PAUSED_MODULES,
  SHORT_CIRCUIT_NOTICE,
  LOCAL_AI_PAUSED_NOTICE,
};