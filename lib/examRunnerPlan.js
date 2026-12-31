'use strict';
/**
 * 第 157 条：确定性运行计划。只读 exam/schedule.json + answer-contracts + 配置，不写生产状态、不联网。
 * normal = 当日日常卷（69 任务 / 66 AI 卷 / 3 feed）；heaviest = normal + 4 张季度卷（73 / 70）。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_SCHEDULE = path.join(ROOT, 'exam', 'schedule.json');
const DEFAULT_CONTRACTS = path.join(ROOT, 'exam', 'answer-contracts.json');

function loadSchedule(p) { return JSON.parse(fs.readFileSync(p || DEFAULT_SCHEDULE, 'utf8')); }
function loadContracts(p) { return JSON.parse(fs.readFileSync(p || DEFAULT_CONTRACTS, 'utf8')); }
function compactDate(d) { return String(d).replace(/-/g, ''); }
function slotCompact(s) { return String(s).replace(':', ''); }

function buildExamId(route, symbol, operatingDate, slot) {
  const md = route.moduleId;
  const cd = compactDate(operatingDate);
  const sl = slotCompact(slot);
  if (route.examIdPattern === '{moduleId}-{symbol}-{operatingDate}-{slot}') {
    return symbol ? `${md}-${symbol}-${cd}-${sl}` : `${md}-${cd}-${sl}`;
  }
  if (route.examIdPattern === 'M038-{symbol}-{quarter}-{disclosureDate}' || String(route.examIdPattern).includes('{quarter}')) {
    const y = operatingDate.slice(0, 4); const m = Number(operatingDate.slice(5, 7));
    const q = y + 'Q' + Math.ceil(m / 3);
    return `${md}-${symbol || 'ALL'}-${q}-${cd}`;
  }
  // 兜底保持可读且唯一
  return `${md}-${symbol || 'ALL'}-${cd}-${sl}`;
}

function routeSlots(route) {
  const arr = Array.isArray(route.slots) && route.slots.length ? route.slots : [route.slot];
  return arr.filter((s) => /^\d{2}:\d{2}$/.test(String(s)));
}

function taskFromRoute(route, symbol, operatingDate, slot, extra = {}) {
  const moduleId = route.moduleId;
  const examId = buildExamId(route, symbol, operatingDate, slot);
  const isFeed = route.owner === 'workbench-feed-ingest' || String(route.promptId || '').startsWith('FEED-');
  const isAi = route.owner === 'taker';
  const task = {
    taskId: examId,
    examId,
    moduleId,
    routeId: route.routeId,
    frequency: route.frequency,
    scope: route.scope || null,
    scopeSource: route.scopeSource || null,
    targetSlug: symbol || null,
    assignedSymbols: symbol ? [symbol] : [],
    operatingDate,
    slot,
    priorityClass: route.priorityClass || 'normal',
    priorityRank: route.priorityRank == null ? null : route.priorityRank,
    owner: route.owner || 'taker',
    isAi: isAi,
    isFeed: isFeed,
    promptId: route.promptId || null,
    schemaId: route.schemaId || null,
    platformKey: route.platformKey || null,
    targetLane: route.targetLane || null,
    dependsOn: Array.isArray(route.dependsOn) ? route.dependsOn.slice() : [],
    inputCards: Array.isArray(route.inputCards) ? route.inputCards.slice() : [],
    carryOverPolicy: route.carryOverPolicy || null,
    countsPreopen: route.countsPreopen !== false,
    countsT: route.countsT !== false,
    countsGlobal102: route.countsGlobal102 !== false,
    countsQuotaD: route.countsQuotaD === true,
    route,
    examIdPattern: route.examIdPattern || null,
  };
  if (moduleId === 'M036') {
    // 13 C5：M036 主槽 15:55，18:45 复用同卷，不再出第二张卷
    task.slot = '15:55';
    task.reuseSlots = routeSlots(route).filter((s) => s !== '15:55');
    task.examId = buildExamId(route, symbol, operatingDate, '15:55');
    task.taskId = task.examId;
    task.inputSnapshotsRequired = ['M037', 'M038', 'M064', 'M065'];
  }
  if (route.routeId === 'M014-feed') {
    task.feedSlots = routeSlots(route);
    task.reuseSlots = [];
  }
  return Object.assign(task, extra);
}

/**
 * @param {object} opts {operatingDate, profile:'normal'|'heaviest', schedulePath, contractsPath, allowAnyDate}
 */
function planDay(opts = {}) {
  const operatingDate = String(opts.operatingDate || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(operatingDate)) throw Object.assign(new Error('BAD_OPERATING_DATE'), { code: 'BAD_OPERATING_DATE' });
  const profile = String(opts.profile || 'normal');
  if (!['normal', 'heaviest'].includes(profile)) throw Object.assign(new Error('BAD_PROFILE'), { code: 'BAD_PROFILE' });
  if (!opts.allowAnyDate) {
    let cal;
    try { cal = require('./cnTradingCalendar'); } catch (e) { cal = null; }
    if (cal && cal.isTradingDay && !cal.isTradingDay(operatingDate)) {
      throw Object.assign(new Error('NON_TRADING_DAY: ' + operatingDate), { code: 'NON_TRADING_DAY' });
    }
  }
  const schedule = opts.schedule || loadSchedule(opts.schedulePath);
  const routes = Array.isArray(schedule.routes) ? schedule.routes : [];
  const watchlist = (schedule.scope && schedule.scope.watchlist) || [];
  const excluded = new Set((schedule.scope && schedule.scope.excluded) || []);
  const obs = new Set((schedule.scope && schedule.scope.observationPoolExcluded) || []);
  const tasks = [];
  for (const route of routes) {
    if (['event', 'on_demand'].includes(route.frequency)) continue; // 非日常计划，不进入每日计划
    if (['weekly', 'periodic', 'quarterly'].includes(route.frequency)) continue; // 另行触发/季度窗口
    const symbols = route.scopeSource === 'watchlist' && (Array.isArray(route.assignedSymbols) ? route.assignedSymbols.length : 0)
      ? route.assignedSymbols
      : [null];
    const slots = routeSlots(route);
    if (!slots.length) continue;
    if (route.routeId === 'M036-daily') {
      // 单卷主槽 15:55；18:45 复用
      for (const sym of symbols) {
        if (sym && (excluded.has(sym) || obs.has(sym))) continue;
        tasks.push(taskFromRoute(route, sym, operatingDate, '15:55'));
      }
      continue;
    }
    if (route.routeId === 'M014-feed') {
      for (const slot of slots) tasks.push(taskFromRoute(route, null, operatingDate, slot, { feedSlots: slots }));
      continue;
    }
    for (const slot of slots) {
      for (const sym of symbols) {
        if (sym && (excluded.has(sym) || obs.has(sym))) continue;
        tasks.push(taskFromRoute(route, sym, operatingDate, slot));
      }
    }
  }
  if (profile === 'heaviest') {
    // 最重日：4 张季度卷（每模块 1 张，按披露后 90 天窗口规则 `min(4,K)`）
    const quarterly = routes.filter((r) => r.frequency === 'quarterly').slice(0, 4);
    for (const route of quarterly) {
      const sym = (route.assignedSymbols || watchlist).find((s) => !excluded.has(s) && !obs.has(s)) || watchlist[0];
      tasks.push(taskFromRoute(route, sym, operatingDate, routeSlots(route)[0] || '15:30', { quarterlyProfile: true }));
    }
  }
  const aiTasks = tasks.filter((t) => t.isAi);
  const feedTasks = tasks.filter((t) => t.isFeed);
  const priority = tasks.filter((t) => t.priorityClass === 'priority');
  const normal = tasks.filter((t) => t.priorityClass !== 'priority');
  return {
    operatingDate,
    profile,
    tasks,
    aiTasks,
    feedTasks,
    counts: {
      total: tasks.length,
      ai: aiTasks.length,
      feed: feedTasks.length,
      priority: priority.length,
      normal: normal.length,
      priorityAi: priority.filter((t) => t.isAi).length,
      normalAi: normal.filter((t) => t.isAi).length,
    },
    watchlist,
    excluded: Array.from(excluded),
    observationPoolExcluded: Array.from(obs),
  };
}

module.exports = { planDay, loadSchedule, loadContracts, buildExamId, routeSlots, compactDate, slotCompact };
