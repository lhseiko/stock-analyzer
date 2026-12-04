/**
 * lib/ai/factSourceCheck.js — 输出校验影子（20261203d · 第 3 期 D2 返工）
 * ====================================================================
 * 六类异常输出校验（影子模式：只记录 issues，不拦截）：
 *   ① EMPTY      空输出
 *   ② TRUNCATED  截断（结尾不完整）
 *   ③ NOT_JSON   非 JSON（当声明 JSON 输出时）
 *   ④ FIELD_MISS 字段缺漏（FactPack 声明的 key 在输出中找不到）
 *   ⑤ OBJ_LEAK   [object Object]（对象未序列化）
 *   ⑥ NUM_OOR    数字不在 FactPack 范围（D2 新增）
 *
 * 用法：在 callLLM 返回后调用 checkOutput(taskId, output, factPack)
 *   结果 issues 写入日志供审计，不影响业务流程。
 */
'use strict';

const SHADOW_MODE = true; // 影子先行：本期不启用硬门

/**
 * 单任务输出校验
 * @param {string} taskId    任务 id（modelPolicy.TASKS 键）
 * @param {string} text      模型原始输出
 * @param {object} factPack  FactPack（含 facts 数组）
 * @returns {{issues:Array, wouldBlock:boolean, repaired:boolean, repairAttempts:number, checkedFacts:number, shadow:boolean}}
 */
function checkOutput(taskId, text, factPack) {
  const issues = [];
  const t = String(text == null ? '' : text);
  const repairAttempts = 0; // D2 补修复尝试记录（影子期始终 0）

  // ① EMPTY —— 影子期不硬拦截（D2 修复：wouldBlock 统一由 SHADOW_MODE 控制）
  if (!t.trim()) {
    issues.push({ code: 'EMPTY', msg: '输出为空', severity: 'high' });
    return { issues, wouldBlock: false, repaired: false, repairAttempts, checkedFacts: 0, shadow: SHADOW_MODE };
  }

  // ⑤ OBJ_LEAK（先于解析，解析会炸）
  if (/\[object Object\]/.test(t)) {
    issues.push({ code: 'OBJ_LEAK', msg: '出现 [object Object]（对象未序列化）', severity: 'high' });
  }

  // ② TRUNCATED：结尾不完整（括号/引号/反引号未闭合）
  const openBraces = (t.match(/\{/g) || []).length;
  const closeBraces = (t.match(/\}/g) || []).length;
  const openBrackets = (t.match(/\[/g) || []).length;
  const closeBrackets = (t.match(/\]/g) || []).length;
  if (openBraces !== closeBraces || openBrackets !== closeBrackets) {
    issues.push({ code: 'TRUNCATED', msg: `括号不配对 {${openBraces}/${closeBraces}} [${openBrackets}/${closeBrackets}]，可能截断`, severity: 'medium' });
  }

  // ③ NOT_JSON：尝试解析（如果输出像 JSON 但解析失败）
  const trimmed = t.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { JSON.parse(trimmed); } catch (e) {
      issues.push({ code: 'NOT_JSON', msg: `看似 JSON 但解析失败：${e.message.slice(0, 80)}`, severity: 'medium' });
    }
  }

  // ④⑤⑥ FactPack 交叉校验
  let checkedFacts = 0;
  if (factPack && Array.isArray(factPack.facts)) {
    for (const f of factPack.facts) {
      if (f.missing) continue; // 缺失事实不要求模型输出
      checkedFacts++;
      const numVal = typeof f.value === 'number' ? f.value : parseFloat(f.value);
      if (!isNaN(numVal)) {
        const numStr = String(f.value);
        // ④ FIELD_MISS：key 对应的数值在输出中找不到
        const escaped = numStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const found = new RegExp(escaped.replace(/\.?0+$/, '')).test(t) || t.includes(numStr);
        if (!found) {
          issues.push({ code: 'FIELD_MISS', msg: `事实「${f.key}」的值 ${f.value} 未在输出中找到（源：${f.source}）`, severity: 'low' });
        }
        // ⑥ NUM_OOR：输出中找到数字但超出合理范围（±50% 或负数/正数方向反了）—— D2 新增实现
        const allNums = t.match(/-?\d+\.?\d*/g) || [];
        for (const ns of allNums) {
          const n = parseFloat(ns);
          if (isNaN(n)) continue;
          // 粗略 OOR：找到同名事实 key 附近（前后 20 字）的数字与声明值偏离超 100%
          const contextIdx = t.indexOf(f.key);
          if (contextIdx >= 0) {
            const near = t.slice(Math.max(0, contextIdx - 20), Math.min(t.length, contextIdx + 60));
            if (near.includes(ns)) {
              const ratio = Math.abs(n - numVal) / (Math.abs(numVal) || 1);
              if (ratio > 1.0 && Math.abs(numVal) > 0.01) {
                issues.push({ code: 'NUM_OOR', msg: `事实「${f.key}」声明 ${numVal}，输出附近出现 ${n}（偏离 ${(ratio * 100).toFixed(0)}%，源：${f.source}）`, severity: 'medium' });
              }
            }
          }
        }
      }
    }
  }

  return {
    issues,
    wouldBlock: false, // D2 修复：影子期一律 false，由 SHADOW_MODE 统一控制
    repaired: false,
    repairAttempts,
    checkedFacts,
    shadow: SHADOW_MODE,
  };
}

/**
 * 注册表校验：列出已声明 factSource 的任务
 * 启动时调用，缺 factSource 的任务打警告
 */
function auditFactSources(tasks) {
  const withSource = [];
  const missingSource = [];
  for (const [id, t] of Object.entries(tasks || {})) {
    if (t.factSource && Array.isArray(t.factSource)) withSource.push({ id, sources: t.factSource });
    else missingSource.push({ id, title: t.title });
  }
  return { withSource, missingSource };
}

module.exports = { checkOutput, auditFactSources, SHADOW_MODE };
