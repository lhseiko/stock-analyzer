/**
 * 板块舆情热度周榜 · 同覆盖集历史基线（任务卡 #037 · 20261121）
 * --------------------------------------------------------------
 * 页面声明「历史比较只在相同覆盖集合下有效」——本模块让这句话真正落地：
 * - 只有 coverageKey（可计分平台集合）完全相同的两周，才计算分数变化与倍率；
 * - 覆盖集合不同 / 上周存档缺失 / 旧存档无 coverageKey → 返回 comparable=false，如实标注不可比；
 * - 纯函数、零 LLM、零联网；只读已落盘的 weekly 存档，不臆造历史。
 */
'use strict';

function normKey(k) { return String(k == null ? '' : k) || 'none'; }

/**
 * 生成同覆盖集对比结果。
 * @param {object} current 当期报告 { coverageKey, rows:[{name,code,score}], weekKey }
 * @param {object|null} previous 上周存档（同结构；旧存档可能无 coverageKey）
 * @returns {{comparable:boolean, reason:string, changes:Array, summary:object}}
 */
function compareSameCoverage(current, previous) {
  const empty = { comparable: false, reason: '', changes: [], summary: {} };
  const curKey = normKey(current && current.coverageKey);
  if (!previous) {
    return Object.assign(empty, { reason: '无上周存档（首周或旧格式），不比较' });
  }
  const prevKey = normKey(previous.coverageKey);
  if (!prevKey || prevKey === 'none') {
    return Object.assign(empty, { reason: '上周存档无覆盖集合标识（旧格式），不可比' });
  }
  if (curKey !== prevKey) {
    return Object.assign(empty, {
      reason: `覆盖集合已变化（上周 ${prevKey} → 本周 ${curKey}），不同口径不可比`,
    });
  }

  const prevRows = Array.isArray(previous.rows) ? previous.rows : [];
  const curRows = Array.isArray(current.rows) ? current.rows : [];
  const prevByCode = new Map(prevRows.map(r => [String(r.code), r]));
  const prevByName = new Map(prevRows.map(r => [String(r.name), r]));
  const changes = [];
  let up = 0, down = 0, flat = 0, added = 0;

  for (const r of curRows) {
    const p = prevByCode.get(String(r.code)) || prevByName.get(String(r.name));
    const cs = Number(r.score);
    if (!p || !Number.isFinite(Number(p.score))) {
      changes.push({ name: r.name, code: r.code, score: cs, prev: null, delta: null, ratio: null, added: true });
      added++;
      continue;
    }
    const ps = Number(p.score);
    const delta = Math.round((cs - ps) * 10) / 10;
    const ratio = ps > 0 ? Math.round((cs / ps) * 100) / 100 : null;
    changes.push({ name: r.name, code: r.code, score: cs, prev: ps, delta, ratio, added: false });
    if (delta > 0) up++;
    else if (delta < 0) down++;
    else flat++;
  }
  // 按变化幅度绝对值降序，便于看"谁变得最多"
  changes.sort((a, b) => Math.abs(b.delta || 0) - Math.abs(a.delta || 0));
  return {
    comparable: true,
    reason: `同覆盖集合 ${curKey} 可比`,
    coverageKey: curKey,
    changes,
    summary: { total: changes.length, up, down, flat, added },
  };
}

module.exports = { compareSameCoverage, normKey };
