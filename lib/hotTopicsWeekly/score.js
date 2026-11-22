/**
 * 板块舆情热度周榜 · 可用数据合并分（任务卡 #033）
 * --------------------------------------------------------------
 * 规则：缺失指标不补 0，不进入分母；按当前可用指标重新分配权重。
 * 全指标：A0.4 / B0.4 / D0.1 / E0.1（与旧版一致）
 * 只有 A/D：A0.8 / D0.2（旧版社区全挂降级）
 * 只有 B/E：B0.8 / E0.2
 * 单指标：1.0
 * 其它组合：在全权重基础上按可用项归一化。
 * 本模块只做确定性数学，不判断内容真假、不做情绪或投资判断。
 */
'use strict';

const BASIS_LABELS = {
  full: '全指标',
  partial: '部分指标',
  weekly_only: '仅周榜',
  topic_only: '仅社区',
  single: '单指标',
  none: '无数据',
};

function round4(v) { return Math.round(v * 10000) / 10000; }
function sameKeys(keys, want) {
  return keys.length === want.length && want.every(k => keys.includes(k));
}

function computeAvailableScore(values, availability, cfg) {
  const v = values || {};
  const av = availability || {};
  const keys = ['A', 'B', 'D', 'E'].filter(k => av[k] === true && v[k] != null && Number.isFinite(Number(v[k])));
  if (!keys.length) {
    return { score: null, basis: 'none', keys: [], weightsUsed: {}, components: [] };
  }

  const fullWeights = (cfg && cfg.weights) || { A: 0.4, B: 0.4, D: 0.1, E: 0.1 };
  const degradeWeights = (cfg && cfg.degradeWeights) || { A: 0.8, D: 0.2 };
  const topicOnlyWeights = (cfg && cfg.topicOnlyWeights) || { B: 0.8, E: 0.2 };

  let selected = fullWeights;
  let basis = 'partial';
  if (keys.length === 4) {
    selected = fullWeights;
    basis = 'full';
  } else if (keys.length === 1) {
    selected = { [keys[0]]: 1 };
    basis = 'single';
  } else if (sameKeys(keys, ['A', 'D'])) {
    selected = degradeWeights;
    basis = 'weekly_only';
  } else if (sameKeys(keys, ['B', 'E'])) {
    selected = topicOnlyWeights;
    basis = 'topic_only';
  } else {
    selected = fullWeights;
    basis = 'partial';
  }

  let denom = 0;
  for (const k of keys) denom += Number(selected[k] || 0);
  if (denom <= 0) { denom = keys.length; selected = Object.fromEntries(keys.map(k => [k, 1])); }

  let base = 0;
  const used = {};
  for (const k of keys) {
    const w = Number(selected[k] || 0) / denom;
    used[k] = round4(w);
    base += Number(v[k]) * w;
  }
  return {
    score: Math.max(0, Math.min(100, base)),
    basis,
    basisLabel: BASIS_LABELS[basis] || basis,
    keys,
    weightsUsed: used,
    components: keys.map(k => ({ key: k, value: Number(v[k]), weight: used[k] })),
  };
}

module.exports = { BASIS_LABELS, computeAvailableScore };
