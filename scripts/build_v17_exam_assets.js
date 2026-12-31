#!/usr/bin/env node
'use strict';
/**
 * scripts/build_v17_exam_assets.js — 第 155 条 v17 资产生成器（纯本地、零模型调用）
 * 生成 config/exam-limits.json、exam/schedule.json、exam/limits.json、
 * exam/answer-contracts.json、24 套 exam/prompts + exam/schemas。
 * 用法：node scripts/build_v17_exam_assets.js [--out <root>]
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const outIdx = process.argv.indexOf('--out');
const OUT = outIdx > 0 ? path.resolve(process.argv[outIdx + 1]) : ROOT;
const U = require(path.join(ROOT, 'lib', 'examUtil'));
const V = require(path.join(ROOT, 'lib', 'examV17'));

const WATCHLIST = ['601318', '600909', '000783', '600460', '688289', '603288', '603014'];

const MODULES = {
  M004: { inputType: 'ai_answer', type: 'full', title: '热点新闻', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', slot: '15:30', required: { hotSummary: 'string', events: 'array', sources: 'array', asOf: 'string' }, local: ['marketRank', 'priceChangePct', 'turnoverRate'], forbidden: ['本地排序字段', '本地统计字段'], prompt: '概括当日与自选股相关的热点事件、来源与时间，只做定性归纳。' },
  M008: { inputType: 'ai_answer', type: 'full', title: '亮点/雷点', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', slot: '15:30', required: { highlights: 'array', risks: 'array', sources: 'array', asOf: 'string' }, local: ['userNotes', 'localScore'], forbidden: ['本地用户笔记', '本地评分字段'], prompt: '给出亮点与雷点的定性清单及来源；不得引用本地用户笔记或本地评分。' },
  M010: { inputType: 'ai_answer', type: 'full', title: '大盘/情绪解读', frequency: 'daily', scope: 'all_market', scopeSource: 'all', slot: '09:35,15:30', required: { marketRead: 'string', fundFlow: 'string', sentiment: 'string', sources: 'array', asOf: 'string' }, local: ['indexQuote', 'turnover', 'fundFlowNumbers'], forbidden: ['本地行情数值字段', 'fundFlowNumbers 数值字段'], prompt: '对大盘与情绪做定性解读；fundFlow 只允许定性文字，任何资金流数值不得填写。', g8: ['fundFlow 仅定性字符串；数值由本地 fundFlowNumbers 提供，外部不得改写'] },
  M023: { inputType: 'ai_answer', type: 'full', title: '技术面解读', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', slot: '15:30', required: { technicalSummary: 'string', levels: 'array', evidence: 'array', asOf: 'string' }, local: ['ma5', 'ma10', 'ma20', 'volumeRatio', 'macd'], forbidden: ['本地技术指标字段', '均线数值字段'], prompt: '对技术形态、关键价位与依据做分析判断；levels 为分析判断，可包含价位数值。', g8: ['levels 属分析判断可为数值；ma5/ma10/ma20/volumeRatio/macd 等本地指标不得重答'] },
  M036: { inputType: 'ai_answer', type: 'full', title: '全卡总结', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', slot: '15:55/18:45', required: { allCardSummary: 'string', inputRefs: 'array4', sources: 'array' }, local: ['currentPrice', '_conclusions'], forbidden: ['其他外部卡', '旧卡旧答案', '未回填或过期前置', '本地模型补写'], prompt: '仅依据已回填且有效的 M038/M037/M064/M065 四张前置卡做全卡总结，必须逐条引用 inputRefs[4]。', g8: ['inputRefs 必须恰好 4 项且仅含 M038/M037/M064/M065'] },
  M037: { inputType: 'ai_answer', type: 'full', title: '估值结论', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', slot: '15:30', required: { valuationConclusion: 'string', assumptions: 'array', sources: 'array' }, local: ['pe', 'pb', 'marketCap', 'valuationFormula'], forbidden: ['本地估值计算数值', '估值公式字段'], prompt: '输出估值结论、关键假设与来源；不得重新计算或改写本地估值数值与公式。' },
  M038: { inputType: 'ai_answer', type: 'partial', title: '财报解读', frequency: 'quarterly', scope: 'watchlist', scopeSource: 'watchlist', slot: '披露后90自然日内分散', required: { earningsSummary: 'string', keyMetrics: 'array', period: 'string', sources: 'array' }, local: ['revenue', 'netProfit', 'eps', 'roe', 'reportPeriod'], forbidden: ['本地财报表数值', '预测字段', 'keyMetrics 内数值'], prompt: '基于本地财报数值做解读；keyMetrics 每项只能引用本地 metricRef 并给出定性 interpretation，任何数值不得填写。', g8: ['keyMetrics 每项仅允许 {metricRef, interpretation} 两个字符串字段；数值禁填；metricRef 只能引用本地指标'] },
  M039: { inputType: 'ai_answer', type: 'full', title: '营收成本趋势', frequency: 'quarterly', scope: 'watchlist', scopeSource: 'watchlist', slot: '跟随 M038 披露窗口', required: { revenueCostTrend: 'string', evidence: 'array', period: 'string', sources: 'array' }, local: ['revenue', 'cost', 'eps'], forbidden: ['本地财务图表原始数值'], prompt: '解读营收与成本变化趋势及依据；不得重填本地财务数值。' },
  M046: { inputType: 'ai_answer', type: 'full', title: '现金流分析', frequency: 'quarterly', scope: 'watchlist', scopeSource: 'watchlist', slot: '跟随 M038 披露窗口', required: { cashFlowAnalysis: 'string', evidence: 'array', period: 'string', sources: 'array' }, local: ['operatingCashFlow', 'capex', 'freeCashFlow'], forbidden: ['本地财务图表原始数值'], prompt: '解读经营、投资、筹资现金流质量及依据；不得重填本地财务数值。' },
  M052: { inputType: 'ai_answer', type: 'full', title: '费用分析', frequency: 'quarterly', scope: 'watchlist', scopeSource: 'watchlist', slot: '跟随 M038 披露窗口', required: { expenseAnalysis: 'string', evidence: 'array', period: 'string', sources: 'array' }, local: ['sellingExpense', 'adminExpense', 'rdExpense', 'financeExpense'], forbidden: ['本地财务图表原始数值'], prompt: '解读销售、管理、研发、财务费用变化及依据；不得重填本地财务数值。' },
  M064: { inputType: 'ai_answer', type: 'full', title: '研报摘要', frequency: 'periodic', scope: 'watchlist', scopeSource: 'watchlist', slot: '每周一 09:00', required: { researchSummary: 'string', valuationView: 'string', sources: 'array', asOf: 'string' }, local: ['researchReportList', 'ratingRaw'], forbidden: ['本地研报列表字段', '评级原文完整性字段'], prompt: '总结近期研报观点、估值看法与来源；不得改写本地研报列表或评级原文。' },
  M065: { inputType: 'ai_answer', type: 'full', title: '公告解读', frequency: 'event', scope: 'watchlist', scopeSource: 'watchlist', slot: '事件触发/18:00轮询', required: { announcementSummary: 'string', events: 'array', sources: 'array', asOf: 'string' }, local: ['announcementList', 'announcementDate'], forbidden: ['公告原文完整性字段', '本地筛选标记'], prompt: '概括公告要点、事件与影响；不得改写本地公告原文完整性字段。' },
  M079: { inputType: 'ai_answer', type: 'full', title: '行业分析', frequency: 'periodic', scope: 'industry', scopeSource: 'watchlist_industries', slot: '每周五 18:00', required: { industryAnalysis: 'string', drivers: 'array', sources: 'array' }, local: ['industryIndexQuote', 'industryPE'], forbidden: ['行业指数本地数值'], prompt: '分析自选股所属行业景气与驱动因素；不得重填本地行业指数数值。' },
  M080: { inputType: 'ai_answer', type: 'full', title: '景气判断', frequency: 'periodic', scope: 'industry', scopeSource: 'watchlist_industries', slot: '每周五 18:00', required: { prosperityJudgement: 'string', evidence: 'array', sources: 'array' }, local: ['prosperityIndex', 'industryRevenue'], forbidden: ['本地景气指标数值'], prompt: '给出行业景气判断与证据；不得重填本地景气指标数值。' },
  M083: { inputType: 'ai_answer', type: 'full', title: '量能总结', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', slot: '15:30', required: { volumeSummary: 'string', evidence: 'array', asOf: 'string' }, local: ['volume', 'amount', 'turnoverRate', 'volumeRatio'], forbidden: ['量能引擎 11 卡本地数值', '量能红线字段'], prompt: '总结量能变化与证据；所有量能数值由本地量能引擎提供，外部不得填写或改写。' },
  M099: { inputType: 'ai_answer', type: 'full', title: '每日复盘', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', slot: '15:30', required: { whatHappened: 'string', why: 'string', whatNext: 'string', sources: 'array', asOf: 'string' }, local: ['open', 'high', 'low', 'close', 'volume', 'amount', 'turnoverRate', 'pctChange'], forbidden: ['本地行情数值', '价格成交数值', '旧本地复盘'], prompt: '复盘当日发生了什么、原因与后续关注点；不得填写本地行情/价格/成交数值。' },
  M104: { inputType: 'ai_answer', type: 'full', title: '大盘每日复盘', frequency: 'daily', scope: 'all_market', scopeSource: 'all', slot: '15:30', required: { marketSummary: 'string', drivers: 'array', sources: 'array', asOf: 'string' }, local: ['indexOpen', 'indexHigh', 'indexLow', 'indexClose', 'indexVolume', 'indexPctChange'], forbidden: ['本地指数行情数值', '旧本地复盘'], prompt: '复盘大盘走势、驱动与展望；不得填写本地指数行情数值。' },
  M006: { inputType: 'ai_answer', type: 'mixed', title: '当日判断外部解读', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', slot: '15:30', required: { extRead: 'string' }, local: ['sameDayJudgment', 'score', 'rank'], forbidden: ['本地打分字段', '本地排名字段', '本地判断字段'], prompt: '仅输出 extRead 文字解读（长度上限），不得输出或改写本地 sameDayJudgment/score/rank。', maxLength: { extRead: 1200 } },
  M015: { inputType: 'ai_answer', type: 'mixed', title: '行业热度外部解读', frequency: 'weekly', scope: 'industry', scopeSource: 'watchlist_industries', slot: '每周五 18:00', required: { extRead: 'string' }, local: ['heatScore', 'rank'], forbidden: ['本地热度排名', '评分聚合字段'], prompt: '仅输出 extRead 文字解读（长度上限），不得输出或改写本地 heatScore/rank。', maxLength: { extRead: 1200 } },
  M124: { inputType: 'ai_answer', type: 'mixed', title: '自记亮点雷点外部补充', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', slot: '15:30', required: { extHighlights: 'array', extRisks: 'array', sources: 'array' }, local: ['userNotes', 'localScore'], forbidden: ['本地用户自记字段', '本地评分', '整卡本地评分'], prompt: '仅给出可选的 extHighlights/extRisks/sources（可为空数组）；不得触碰本地用户自记与评分，不得改整卡本地评分。', optionalEmpty: ['extHighlights', 'extRisks', 'sources'] },
  M014: { inputType: 'feed_raw', type: 'feed', title: '热点原始 feed', frequency: 'daily', scope: 'all_market', scopeSource: 'all', slot: '08:30,16:00', required: { items: 'array' }, itemFields: ['title', 'url', 'publishedAt', 'summary'], local: ['filter', 'tags', 'rank'], forbidden: ['本地筛选结果', '本地标签', '本地排序结果'], prompt: '原始外部 feed 采集（非 AI 答卷）：仅采集 items[] 的 title/url/publishedAt/summary 原文。' },
  M016: { inputType: 'feed_raw', type: 'feed', title: '美宏观事件原始 feed', frequency: 'daily', scope: 'all_market', scopeSource: 'all', slot: '08:30', required: { events: 'array' }, itemFields: ['event', 'date', 'source', 'url'], local: ['impactLevel', 'localFilter'], forbidden: ['本地等级判断', '本地影响判断字段'], prompt: '原始外部 feed 采集（非 AI 答卷）：仅采集 events[] 的 event/date/source/url 原文。' },
  M097: { inputType: 'feed_raw', type: 'feed', title: '外部观点原始 feed', frequency: 'event', scope: 'watchlist', scopeSource: 'watchlist', slot: '事件/手动触发', required: { claims: 'array' }, itemFields: ['text', 'source', 'date'], local: ['rating', 'impactLevel'], forbidden: ['本地判断字段', '本地评级字段'], prompt: '原始外部 feed 采集（非 AI 答卷）：仅采集 claims[] 的 text/source/date 原文，不做评级。' },
  M112: { inputType: 'feed_raw', type: 'mixed_external_fetch', title: '按需外部原料', frequency: 'on_demand', scope: 'symbol', scopeSource: 'request_symbol', slot: '显式 symbol 按需', required: { cells: 'array' }, itemFields: ['cellId', 'rawText', 'source', 'asOf'], local: ['score', 'grade', 'weight', 'rank'], forbidden: ['score', 'grade', 'weight', 'rank', '本地计分内核字段'], prompt: '按需采集外部原料 cells[]（仅原料，非 AI 答卷）；严禁输出或改写本地 score/grade/weight/rank 计分内核。', g8: ['G2 本地计分内核 score/grade/weight/rank 红线永不接受外部改写'] },
};

const WS = WATCHLIST;
const L = 'stock-lane'; // watchlist 路由按股票映射主车道；platformKey 必填且小写
const CHAT = 'chatgpt';
const FEED = 'workbench-feed-ingest';

function routeRows() {
  const r = [];
  const add = (o) => r.push(Object.assign({
    routeId: null, moduleId: null, promptId: null, schemaId: null, owner: 'taker', targetLane: null,
    targetWindow: null, platformKey: 'deepseek', platformLabel: '多平台车道', priorityClass: 'normal', priorityRank: null,
    carryOverPolicy: 'normal_carryover_1d', countsT: true, countsGlobal102: true, countsQuotaD: false, countsPreopen: true,
    examIdPattern: '{moduleId}-{symbol}-{operatingDate}-{slot}',
  }, o));
  // priority 5 条（daily 展开：4 模块 ×7 + M104 all_market = 29）
  add({ routeId: 'M037-daily', moduleId: 'M037', promptId: 'P-M037-v1', schemaId: 'S-M037-v1', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', assignedSymbols: WS, slot: '15:30', slots: ['15:30'], priorityClass: 'priority', priorityCode: 'P0', priorityRank: 0, dependsOn: [], eventTriggers: [], inputCards: [], platformKey: L, platformLabel: '自选股主车道', targetLane: 'stock-primary-lane' });
  add({ routeId: 'M083-daily', moduleId: 'M083', promptId: 'P-M083-v1', schemaId: 'S-M083-v1', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', assignedSymbols: WS, slot: '15:30', slots: ['15:30'], priorityClass: 'priority', priorityCode: 'P1', priorityRank: 1, dependsOn: [], eventTriggers: [], inputCards: [], platformKey: L, platformLabel: '自选股主车道', targetLane: 'stock-primary-lane' });
  add({ routeId: 'M099-daily', moduleId: 'M099', promptId: 'P-M099-v1', schemaId: 'S-M099-v1', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', assignedSymbols: WS, slot: '15:30', slots: ['15:30'], priorityClass: 'priority', priorityCode: 'P1', priorityRank: 1, dependsOn: [], eventTriggers: [], inputCards: [], platformKey: L, platformLabel: '自选股主车道', targetLane: 'stock-primary-lane', retryTimes: ['15:40', '15:50'], progressRemindAt: '20:35' });
  add({ routeId: 'M104-daily', moduleId: 'M104', promptId: 'P-M104-v1', schemaId: 'S-M104-v1', frequency: 'daily', scope: 'all_market', scopeSource: 'all', assignedSymbols: null, slot: '15:30', slots: ['15:30'], priorityClass: 'priority', priorityCode: 'P1', priorityRank: 1, dependsOn: [], eventTriggers: [], inputCards: [], platformKey: CHAT, platformLabel: 'ChatGPT', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', auxRouteId: 'M104-daily' });
  add({ routeId: 'M036-daily', moduleId: 'M036', promptId: 'P-M036-v1', schemaId: 'S-M036-v1', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', assignedSymbols: WS, slot: '15:55/18:45', slots: ['15:55', '18:45'], priorityClass: 'priority', priorityCode: 'P2', priorityRank: 2, dependsOn: ['M037', 'M038', 'M064', 'M065'], eventTriggers: [], inputCards: ['M037', 'M038', 'M064', 'M065'], platformKey: L, platformLabel: '自选股主车道', targetLane: 'stock-primary-lane' });
  // normal 日常 37：M004/M008/M023/M006/M124 各 7=35 + M010 两槽=2
  for (const mid of ['M004', 'M008', 'M023', 'M006', 'M124']) {
    add({ routeId: mid + '-daily', moduleId: mid, promptId: (mid === 'M006' ? 'P-M006-v1' : 'P-' + mid + '-v1'), schemaId: 'S-' + mid + '-v1', frequency: 'daily', scope: 'watchlist', scopeSource: 'watchlist', assignedSymbols: WS, slot: '15:30', slots: ['15:30'], dependsOn: [], eventTriggers: [], inputCards: [], platformKey: L, platformLabel: '自选股主车道', targetLane: 'stock-primary-lane' });
  }
  add({ routeId: 'M010-0935', moduleId: 'M010', promptId: 'P-M010-v1', schemaId: 'S-M010-v1', frequency: 'daily', scope: 'all_market', scopeSource: 'all', assignedSymbols: null, slot: '09:35', slots: ['09:35'], dependsOn: [], eventTriggers: [], inputCards: [], platformKey: CHAT, platformLabel: 'ChatGPT', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', auxRouteId: 'M010-0935' });
  add({ routeId: 'M010-1530', moduleId: 'M010', promptId: 'P-M010-v1', schemaId: 'S-M010-v1', frequency: 'daily', scope: 'all_market', scopeSource: 'all', assignedSymbols: null, slot: '15:30', slots: ['15:30'], dependsOn: [], eventTriggers: [], inputCards: [], platformKey: CHAT, platformLabel: 'ChatGPT', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', auxRouteId: 'M010-1530' });
  // feed 3
  add({ routeId: 'M014-feed', moduleId: 'M014', promptId: 'FEED-M014-v1', schemaId: 'S-FEED-M014-v1', owner: 'workbench-feed-ingest', frequency: 'daily', scope: 'all_market', scopeSource: 'all', assignedSymbols: null, slot: '08:30/16:00', slots: ['08:30', '16:00'], dependsOn: [], eventTriggers: [], inputCards: [], platformKey: FEED, platformLabel: '工作台 feed 接入（非车道）', targetLane: 'workbench-feed-ingest', countsT: false, countsGlobal102: false, countsPreopen: true, examIdPattern: 'M014-feed-{operatingDate}-{slot}' });
  add({ routeId: 'M016-feed', moduleId: 'M016', promptId: 'FEED-M016-v1', schemaId: 'S-FEED-M016-v1', owner: 'workbench-feed-ingest', frequency: 'daily', scope: 'all_market', scopeSource: 'all', assignedSymbols: null, slot: '08:30', slots: ['08:30'], dependsOn: [], eventTriggers: [], inputCards: [], platformKey: FEED, platformLabel: '工作台 feed 接入（非车道）', targetLane: 'workbench-feed-ingest', countsT: false, countsGlobal102: false, countsPreopen: true, examIdPattern: 'M016-feed-{operatingDate}' });
  add({ routeId: 'M097-event-feed', moduleId: 'M097', promptId: 'FEED-M097-v1', schemaId: 'S-FEED-M097-v1', owner: 'workbench-feed-ingest', frequency: 'event', scope: 'watchlist', scopeSource: 'watchlist', assignedSymbols: WS, slot: '事件/手动触发', slots: [], dependsOn: [], eventTriggers: ['外部观点更新', '手动触发'], inputCards: [], platformKey: FEED, platformLabel: '工作台 feed 接入（非车道）', targetLane: 'workbench-feed-ingest', countsT: false, countsGlobal102: false, countsPreopen: false, examIdPattern: 'M097-{symbol}-{eventId}' });
  // quarterly 4
  for (const mid of ['M038', 'M039', 'M046', 'M052']) {
    add({ routeId: mid + '-quarterly', moduleId: mid, promptId: 'P-' + mid + '-v1', schemaId: 'S-' + mid + '-v1', frequency: 'quarterly', scope: 'watchlist', scopeSource: 'watchlist', assignedSymbols: WS, slot: '披露后90自然日内分散（最早次交易日15:30）', slots: ['15:30'], priorityClass: 'normal', carryOverPolicy: 'quarterly_window_90d_normal_carryover', dependsOn: mid === 'M038' ? [] : ['M038'], eventTriggers: [], inputCards: [], platformKey: L, platformLabel: '自选股主车道', targetLane: 'stock-primary-lane', countsPreopen: false, quarterlyWindowDays: 90, releaseOnDisclosure: false, maxQuarterlyPapersPerDay: 'min(4,K)', maxQuarterlyPapersPerWindowPerDay: 1, examIdPattern: mid + '-{symbol}-{quarter}-{disclosureDate}' });
  }
  // periodic/event 4
  add({ routeId: 'M064-weekly', moduleId: 'M064', promptId: 'P-M064-v1', schemaId: 'S-M064-v1', frequency: 'periodic', scope: 'watchlist', scopeSource: 'watchlist', assignedSymbols: WS, slot: '每周一 09:00', slots: ['09:00'], cron: '0 9 * * 1', dependsOn: [], eventTriggers: ['新研报'], inputCards: [], platformKey: L, platformLabel: '自选股主车道', targetLane: 'stock-primary-lane', countsPreopen: false, dependencyPromoted: true });
  add({ routeId: 'M065-event', moduleId: 'M065', promptId: 'P-M065-v1', schemaId: 'S-M065-v1', frequency: 'event', scope: 'watchlist', scopeSource: 'watchlist', assignedSymbols: WS, slot: '公告事件触发；18:00轮询兜底', slots: ['18:00'], dependsOn: [], eventTriggers: ['公告事件'], inputCards: [], platformKey: L, platformLabel: '自选股主车道', targetLane: 'stock-primary-lane', countsPreopen: false, dependencyPromoted: true });
  add({ routeId: 'M079-weekly', moduleId: 'M079', promptId: 'P-M079-v1', schemaId: 'S-M079-v1', frequency: 'periodic', scope: 'industry', scopeSource: 'watchlist_industries', assignedSymbols: null, slot: '每周五 18:00', slots: ['18:00'], cron: '0 18 * * 5', dependsOn: [], eventTriggers: ['行业变更'], inputCards: [], platformKey: CHAT, platformLabel: 'ChatGPT', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', auxRouteId: 'M079-weekly', countsPreopen: false });
  add({ routeId: 'M080-weekly', moduleId: 'M080', promptId: 'P-M080-v1', schemaId: 'S-M080-v1', frequency: 'periodic', scope: 'industry', scopeSource: 'watchlist_industries', assignedSymbols: null, slot: '每周五 18:00', slots: ['18:00'], cron: '0 18 * * 5', dependsOn: [], eventTriggers: [], inputCards: [], platformKey: CHAT, platformLabel: 'ChatGPT', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', auxRouteId: 'M080-weekly', countsPreopen: false });
  add({ routeId: 'M015-weekly', moduleId: 'M015', promptId: 'P-M015-v1', schemaId: 'S-M015-v1', frequency: 'weekly', scope: 'industry', scopeSource: 'watchlist_industries', assignedSymbols: null, slot: '每周五 18:00', slots: ['18:00'], cron: '0 18 * * 5', dependsOn: [], eventTriggers: [], inputCards: [], platformKey: CHAT, platformLabel: 'ChatGPT', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', auxRouteId: 'M015-weekly', countsPreopen: false });
  // on_demand M112
  add({ routeId: 'M112-on-demand', moduleId: 'M112', promptId: 'FEED-M112-v1', schemaId: 'S-FEED-M112-v1', frequency: 'on_demand', scope: 'symbol', scopeSource: 'request_symbol', assignedSymbols: null, slot: '显式 symbol 按需', slots: [], dependsOn: [], eventTriggers: ['显式 symbol 请求'], inputCards: [], platformKey: CHAT, platformLabel: 'ChatGPT', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', auxRouteId: 'M112-on-demand', countsT: false, countsGlobal102: true, countsQuotaD: true, countsPreopen: false, requiresExplicitSymbol: true, examIdPattern: 'M112-{symbol}-{requestId}' });
  return r;
}

function buildSchema(mid, spec) {
  const schemaId = 'S-' + mid + '-v1';
  const promptId = (spec.type === 'feed' || spec.type === 'mixed_external_fetch' ? 'FEED-' : 'P-') + mid + '-v1';
  const requiredSchema = {};
  const required = [];
  const properties = {};
  for (const [k, t] of Object.entries(spec.required)) {
    requiredSchema[k] = t;
    required.push(k);
    if (t === 'string') properties[k] = { type: 'string', minLength: 1 };
    else if (t === 'array4') properties[k] = { type: 'array', minItems: 4, maxItems: 4, items: { type: 'object' } };
    else if (t === 'array') {
      properties[k] = { type: 'array' };
      if (spec.itemFields && k === Object.keys(spec.required)[0]) {
        properties[k].items = { type: 'object', additionalProperties: false, required: spec.itemFields, properties: Object.fromEntries(spec.itemFields.map((f) => [f, { type: 'string' }])) };
      }
      if (mid === 'M038' && k === 'keyMetrics') properties[k].items = { type: 'object', additionalProperties: false, required: ['metricRef', 'interpretation'], properties: { metricRef: { type: 'string', minLength: 1 }, interpretation: { type: 'string', minLength: 1 } } };
      if (mid === 'M023' && k === 'levels') properties[k].items = { type: 'object' };
      if (mid === 'M036' && k === 'inputRefs') properties[k] = { type: 'array', minItems: 4, maxItems: 4, items: { type: 'object', required: ['sourceModuleId', 'sourceExamId', 'sourceAttemptId', 'backfillRef', 'sourceDataDate', 'ttlExpiry', 'contentHash'] } };
    }
  }
  if (spec.maxLength) for (const [k, n] of Object.entries(spec.maxLength)) properties[k].maxLength = n;
  const forbiddenFields = Array.from(new Set([...(spec.local || []), ...(spec.forbidden || []), '未列字段', '参考答案字段']));
  const out = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    schemaId, schemaVersion: 'v1', moduleId: mid, promptId,
    answerContractId: 'AC-' + mid, answerContractVersion: 'v1', rubricVersion: 'rv-v17-1',
    inputType: spec.inputType, classification: spec.type,
    requiredSchema, localDeterministicFields: spec.local || [], forbiddenFields,
    allowAdditionalProperties: false,
    g8Rules: spec.g8 || [],
    promptFamily: (spec.type === 'feed' || spec.type === 'mixed_external_fetch') ? 'feed_raw_family' : 'ai_answer_family',
    jsonSchema: { type: 'object', additionalProperties: false, required, properties },
  };
  if (spec.itemFields) out.itemSchema = { itemFields: spec.itemFields };
  if (spec.optionalEmpty) out.optionalEmptyArrays = spec.optionalEmpty;
  if (spec.type === 'feed' || spec.type === 'mixed_external_fetch') out.isAiAnswer = false;
  return out;
}

function buildPrompt(mid, spec, schema) {
  const promptId = schema.promptId;
  const lines = [
    `# ${promptId} · ${mid} ${spec.title}（v1）`,
    '',
    '> 本文件是第 155 条 v17 外部试卷提示词；只作为考题发给外部 AI 考生/原料采集方。工作台本地确定性数值不得要求外部重答。',
    '',
    '## 角色与任务',
    spec.prompt,
    '',
    '## 输入（由工作台按 dataKey 单源提供；只读）',
    '- symbol / scope / period / asOf / 本地材料摘要（不得要求考生虚构缺失材料）',
    '- 若本地材料缺失：返回空内容或明确说明，不得猜测。',
    '',
    '## 输出格式（严格 JSON，RFC 8785 可规范化；不得加解释性前后缀）',
    '必填字段（不得增删改字段名）：',
  ];
  for (const [k, t] of Object.entries(spec.required)) lines.push(`- \`${k}\` (${t})`);
  if (spec.itemFields) lines.push('- 数组元素字段：' + spec.itemFields.map((x) => '`' + x + '`').join('、'));
  if (spec.maxLength) lines.push('- 长度上限：' + Object.entries(spec.maxLength).map(([k, n]) => k + ' ≤ ' + n + ' 字').join('；'));
  lines.push('', '## 禁止字段（出现即判 FIELD_NOT_ALLOWED / 拒收）');
  for (const f of schema.forbiddenFields) lines.push('- `' + f + '`');
  lines.push('- 任何未列字段、参考答案字段、本地确定性字段');
  if (spec.g8) { lines.push('', '## G8 字段红线'); for (const g of spec.g8) lines.push('- ' + g); }
  lines.push('', '## 质量与拒收口径',
    '- 缺失必填字段、空内容、答非所问、越权填写本地数值/评分字段：拒收或未交卷，不补写。',
    '- sources 必须给出可追溯来源与时间；无法验证的来源不得编造。',
    '- 输出只包含事实/判断与来源，不包含任何本地价格、指标、评分或排名数值（除非本字段明确为分析判断 levels）。',
    '- 仅允许格式整理（代码围栏/键名/字段顺序），不得改数字、结论或补缺失字段。',
    '',
    `schemaId: ${schema.schemaId} · answerContractId: ${schema.answerContractId} · rubricVersion: ${schema.rubricVersion}`,
    '');
  return lines.join('\n');
}

function buildLimits() {
  const baselines = V.computeBaselines();
  const k4 = V.deriveKProfile(4);
  const k3 = V.deriveKProfile(3);
  const teachersDefault = ['WorkBuddy'];
  const g04Boundary = { status: 'confirmed_user', confirmedAt: '2026-12-30', confirmedBy: '用户', overflowTeacher: 'WorkBuddy', traeDailyOverflow: false, billingBasis: 'actual_usage', maxNormalPaid: 16, maxHeaviestPaid: 20, approvalRequiredBeforeLiveBilling: false, note: '按平台实际用量计费；无预设金额上限（20 为份数上限），实际账单为准；超限不转 Trae/dsh、不回退本地' };
  const paidOverflowBaselines = { normal16: { WorkBuddy: 16, total: 16 }, heaviest20: { WorkBuddy: 20, total: 20 } };
  return {
    version: 'v17',
    source: '155 07-最终方案 v12 / 156 07-最终方案 v2 / 156 13-任务卡 v1',
    status: 'design_baseline_not_measured',
    designAssumptions: ['60min/批为设计假设（非生产实测）', '豆包4并发为设计假设（非生产实测）', 'WB/Trae 2并发为设计假设（非生产实测）', 'baselines 为容量设计基线，首轮生产实跑后回填实测值，不得写成生产实测'],
    formula: 'E2E_q(n)=max_w(n_w)*30+max_i(ceil(g_i/c_i))*60+overhead; overhead=ceil(T/2)+ceil(S_cap/2)',
    scope: { watchlist: WATCHLIST, removedCount: 1, observationPoolPermanentlyExcludedCount: 3, moduleCount: 24, routeCount: 25 },
    operatingDay: { start: '09:00', endNextDay: '09:00', rollingMinutes: 1440, from1555To0900Minutes: 1025, quotaResetAt: '09:00', notNaturalMidnight: true },
    lanes: {
      KRange: [3, 7], defaultK: 4, maxK: 7,
      assignmentMode: 'platform_group', windowPolicy: 'per_lane', maxSymbolsPerLane: 3,
      T: 4, S_cap: 6, overhead: 5,
      default: k4, k3, quotaSum: 102,
      accountFingerprintFormula: "sha256(platformKey+'|'+loginAccountHash+'|'+profileDirHash)",
      samePlatformSameAccountMultiWindowCountsAsT: false,
    },
    takers: { T: 4, dailyQuota: 102, quotaTotal: 102, perLaneMaxConcurrent: 1, platformKeysUnique: true, samePlatformMultiAccountSecondLane: false },
    graders: {
      S_cap_default: 6,
      teachersDefault,
      dailyOverflowTeachers: ['WorkBuddy'],
      doubao: { graderId: 'doubao', platformKey: 'doubao', maxConcurrent: 4, quota: 50, dailyQuota: 50, enabled: true, dailyOverflowEnabled: true, substituteEnabled: true, panelEnabled: true },
      WorkBuddy: { graderId: 'WorkBuddy', platformKey: 'workbuddy', maxConcurrent: 2, quota: 20, dailyQuota: 20, enabled: true, dailyOverflowEnabled: true, substituteEnabled: true, panelEnabled: true, sharedQuotaPool: true },
      Trae: { graderId: 'Trae', platformKey: 'trae', maxConcurrent: 2, quota: 20, dailyQuota: 20, enabled: false, dailyOverflowEnabled: false, substituteEnabled: true, panelEnabled: true },
      dsh: { graderId: 'dsh', platformKey: 'dsh', maxConcurrent: 2, quota: 20, dailyQuota: 20, enabled: false, dailyOverflowEnabled: false, substituteEnabled: true, panelEnabled: true },
      totalDailyQuota: 110,
      dshEnabledSemantics: '第156条：日常收费溢出唯一 WorkBuddy；Trae/dsh enabled=false、dailyOverflowEnabled=false，不接日常溢出，但 substituteEnabled=true、panelEnabled=true 保留，可替补/会审；enabled=false 不等于禁止会审/替补；配额共享口径 priority硬截止>normal日常溢出>其他替补>panel',
    },
    costPolicy: { mode: 'quota_first', paidPoolMode: 'single_workbuddy', priorityClassUsesDoubaoOnly: true, normalUsesDoubaoRemainderThenPaid: true, dailyOverflowTeachers: ['WorkBuddy'], maxPaidPerDay: 20, paidOverflowBaselines, g04PaidCostBoundary: g04Boundary, dedupePriority: 'priority_hard>normal_overflow>substitute>panel', panelFallback: 'WorkBuddy→Trae→dsh→豆包（豆包仅余量>0）', panelInsufficientCode: 'PANEL_INSUFFICIENT_QUOTA', panelQuotaExhaustedAliasRetired: true },
    panel: { sizes: [3, 4], rules: { 3: 'pass>=2 通过；reject>=2 拒收；其余 disputed', 4: 'pass>=3 通过；reject>=3 拒收；其余 disputed', special: '3:1 通过→通过；1:3 拒收→拒收（1 pass/3 reject 必须拒收，不列 disputed）；2:2、1:1:1:1 等 disputed' }, maxExtraVotesPerDay: 24, order: ['WorkBuddy', 'Trae', 'dsh', '豆包'], orderText: 'WorkBuddy→Trae→dsh→豆包', doubaoOnlyIfRemainingQuotaPositive: true, candidateOrExternalForbidden: true, worstVotes: { normal: 66 + 24, heaviest: 70 + 24, graderDailyQuota: 110 }, concurrency: '会审使用自身并发槽，不进入主审 S_cap/overhead/E2E_q；最坏额外票耗时上界 720 分钟为串行保守上界，常态并行约<=360 分钟；不作 09:00 保证', timeBoundMinutes: 720, timeBoundParallelTypical: 360, overLimitTerminal: 'disputed', noAutoBackfillOnDisputed: true, dshHeaviestRemaining: 20, dshHeaviestCanTake4Votes: true },
    capacity: {
      normal: { tasks: 69, aiPapers: 66, priorityAi: 29, normalAi: 37, feedTasks: 3, routeBreakdown: { priorityDaily: 28, M104: 1, normalDailyWatchlist: 35, M010: 2, feed: 3 } },
      heaviest: { aiPapers: 70, tasks: 73, quarterlyExtra: 4 },
      quarterly: { perQuarterMax: 28, modules: { M038: 7, M039: 7, M046: 7, M052: 7 }, windowDays: 90, releaseOnDisclosure: false, maxPerDay: 'min(4,K)', maxPerDayK4: 4, maxPerDayK3: 3, maxPerWindowPerDay: 1 },
      peakInFlight1530: 58,
      priority: { modules: { M037: 'P0', M083: 'P1', M099: 'P1', M104: 'P1', M036: 'P2' }, countPerDay: 29 },
      feedRoutes: ['M014-feed', 'M016-feed', 'M097-event-feed'], feedDailyTasks: 3,
    },
    baselines,
    timeAndDeadlines: {
      timezone: 'Asia/Hong_Kong/UTC+8',
      priority: { softTarget: '24:00', softMissFlag: 'prioritySoftTargetMissed=true（只记不判死）', hardDeadline: '次日09:00', hardMissState: '未交卷', hardMissCodes: ['CAPACITY_EXCEEDED', 'OPERATING_DAY_CUTOFF'], receivedAttemptsReadonly: true, copyCard: '已收答卷只读保留并注明无需重复粘贴' },
      normal: { at0900Nonterminal: '待续跑', notUnsubmitted: true, maxCarryOverDays: 1, carryoverExpiredState: '未交卷(CARRYOVER_EXPIRED)', attemptTimeoutIsAttemptLevelOnly: true, attemptFailureCodes: ['timed_out', 'reviewer_unavailable'], preopenTarget: '09:20', preopenMissFlag: 'preopenBackfillMissed∈{false,true,"n/a"}', preopenEvalOnlyAt: 'D+1 09:20', normalNotBackfilledField: 'normalNotBackfilledAt0920' },
      slotRollover: { '08:30': '自然日X的08:30槽归运营日X-1，目标X 09:20', '15:30': '归D日', '15:55': '归D日', '16:00': '归D日，目标D+1 09:20' },
      allowOverflowDefault: false, overflowOnlyWhen: true, overflowOnlyScope: 'watchlist 股卷按全局 priority 顺序补位', overflowCodes: ['OVERFLOW_CONFLICT'],
      dshDefault: { dailyOverflowEnabled: false, substituteEnabled: true, panelEnabled: true, enabled: false },
    },
    stateMachine: { taskStates: V.TASK_STATES, noLocalFallbackState: true, failureOutcomes: ['空态', '未交卷', '已拒收', '过期只读'], noLocalAnswerOnFailure: true },
    schedules: { note: '未实跑 T/S 前不得把方案测算写成实测；T/S 校准以零模型实跑证据为准' },
  };
}

function buildConfigLimits() {
  const k4 = V.deriveKProfile(4);
  const k3 = V.deriveKProfile(3);
  const lanes = k4.lanes.map((l) => Object.assign({}, l, {
    windows: [{ windowId: 'slot-' + (l.assignedSymbols[0] || 'x'), platformKey: l.platformKey, loginAccountHash: 'account-' + l.laneId, profileDirHash: 'profile-' + l.laneId, accountFingerprintHash: V.accountFingerprintHash(l.platformKey, 'account-' + l.laneId, 'profile-' + l.laneId) }],
  }));
  return {
    version: 'v17',
    updatedAt: '2026-12-30',
    scope: { watchlist: WATCHLIST, removedCount: 1, observationPoolPermanentlyExcludedCount: 3, scopeRule: '仅 7 只自选股；已删除代码与观察池 3 只永久排除，不进入任何考试/调度/容量/配额范围' },
    assignmentMode: 'platform_group', windowPolicy: 'per_lane',
    KRange: [3, 7], defaultK: 4, maxSymbolsPerLane: 3,
    T: 4, S_cap: 6, overhead: 5, maxT: 7,
    panelMaxExtraVotesPerDay: 24,
    takerDailyQuota: 102, takerQuota: 102, globalQuota: 102, graderDailyQuota: 110, graderQuota: 110,
    lanes,
    k3: k3,
    auxRoutes: [
      { auxRouteId: 'M104-daily', moduleId: 'M104', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', countsT: false, countsGlobal102: true, countsQuotaD: true },
      { auxRouteId: 'M010-0935', moduleId: 'M010', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', countsT: false, countsGlobal102: true, countsQuotaD: true },
      { auxRouteId: 'M010-1530', moduleId: 'M010', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', countsT: false, countsGlobal102: true, countsQuotaD: true },
      { auxRouteId: 'M079-weekly', moduleId: 'M079', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', countsT: false, countsGlobal102: false, countsQuotaD: true },
      { auxRouteId: 'M080-weekly', moduleId: 'M080', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', countsT: false, countsGlobal102: false, countsQuotaD: true },
      { auxRouteId: 'M015-weekly', moduleId: 'M015', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', countsT: false, countsGlobal102: false, countsQuotaD: true },
      { auxRouteId: 'M112-on-demand', moduleId: 'M112', targetLane: 'chatgpt-D', targetWindow: 'slot-603014', countsT: false, countsGlobal102: true, countsQuotaD: true, requiresExplicitSymbol: true },
      { auxRouteId: 'M014-feed', moduleId: 'M014', targetLane: 'workbench-feed-ingest', targetWindow: null, countsT: false, countsGlobal102: false, countsQuotaD: false, owner: 'workbench-feed-ingest' },
      { auxRouteId: 'M016-feed', moduleId: 'M016', targetLane: 'workbench-feed-ingest', targetWindow: null, countsT: false, countsGlobal102: false, countsQuotaD: false, owner: 'workbench-feed-ingest' },
      { auxRouteId: 'M097-event-feed', moduleId: 'M097', targetLane: 'workbench-feed-ingest', targetWindow: null, countsT: false, countsGlobal102: false, countsQuotaD: false, owner: 'workbench-feed-ingest' },
    ],
    graders: {
      teachersDefault: ['WorkBuddy'],
      dailyOverflowTeachers: ['WorkBuddy'],
      totalDailyQuota: 110,
      doubao: { graderId: 'doubao', maxConcurrent: 4, quota: 50, dailyQuota: 50, enabled: true, dailyOverflowEnabled: true, substituteEnabled: true, panelEnabled: true },
      WorkBuddy: { graderId: 'WorkBuddy', maxConcurrent: 2, quota: 20, dailyQuota: 20, enabled: true, dailyOverflowEnabled: true, substituteEnabled: true, panelEnabled: true, sharedQuotaPool: true },
      Trae: { graderId: 'Trae', maxConcurrent: 2, quota: 20, dailyQuota: 20, enabled: false, dailyOverflowEnabled: false, substituteEnabled: true, panelEnabled: true },
      dsh: { graderId: 'dsh', maxConcurrent: 2, quota: 20, dailyQuota: 20, enabled: false, dailyOverflowEnabled: false, substituteEnabled: true, panelEnabled: true },
      totalDailyQuota: 110,
      dshEnabledSemantics: '第156条：日常收费溢出唯一 WorkBuddy；Trae/dsh enabled=false、dailyOverflowEnabled=false，不接日常溢出，但 substituteEnabled=true、panelEnabled=true 保留，可替补/会审；enabled=false 不等于禁止会审/替补；配额共享口径 priority硬截止>normal日常溢出>其他替补>panel',
    },
    costPriority: 'quota_first',
    paidPoolMode: 'single_workbuddy',
    dailyOverflowTeachers: ['WorkBuddy'],
    maxPaidPerDay: 20,
    paidOverflowBaselines: { normal16: { WorkBuddy: 16, total: 16 }, heaviest20: { WorkBuddy: 20, total: 20 } },
    g04CostBoundary: { status: 'confirmed_user', confirmedAt: '2026-12-30', confirmedBy: '用户', overflowTeacher: 'WorkBuddy', traeDailyOverflow: false, billingBasis: 'actual_usage', maxNormalPaid: 16, maxHeaviestPaid: 20, approvalRequiredBeforeLiveBilling: false, note: '按平台实际用量计费；无预设金额上限（20 为份数上限），实际账单为准；超限不转 Trae/dsh、不回退本地' },
    panel: { maxExtraVotesPerDay: 24, order: ['WorkBuddy', 'Trae', 'dsh', '豆包'], doubaoRequiresRemainingQuota: true, fallbackOrder: ['Trae', 'dsh', '豆包'], insufficientCode: 'PANEL_INSUFFICIENT_QUOTA', quotaExhaustedAliasRetired: true, timeBoundMinutes: 720, excludeFromPrimaryE2E: true },
    overflow: { allowOverflow: false, maxCarryOverDays: 1 },
    carryOverPolicy: { normal: '待续跑', maxCarryOverDays: 1, expireState: '未交卷', expireCode: 'CARRYOVER_EXPIRED', priorityHardDeadline: '09:00' },
    preopen: { target: '09:20', flag: 'preopenBackfillMissed', states: [false, true, 'n/a'], onlyEvaluateAt: 'D+1 09:20' },
    scheduleFile: 'exam/schedule.json', limitsFile: 'exam/limits.json', answerContractsFile: 'exam/answer-contracts.json',
  };
}

function buildAnswerContracts() {
  const modules = {};
  const fieldWhitelists = {};
  for (const [mid, spec] of Object.entries(MODULES)) {
    modules[mid] = {
      moduleId: mid,
      answerContractId: 'AC-' + mid,
      answerContractVersion: 'v1',
      rubricVersion: 'rv-v17-1',
      promptId: (spec.type === 'feed' || spec.type === 'mixed_external_fetch' ? 'FEED-' : 'P-') + mid + '-v1',
      schemaId: 'S-' + mid + '-v1',
      promptFamily: (spec.type === 'feed' || spec.type === 'mixed_external_fetch') ? 'feed_raw_family' : 'ai_answer_family',
      questionFamily: (spec.type === 'feed' || spec.type === 'mixed_external_fetch') ? 'external_raw_feed' : (spec.type === 'closed' ? 'closed_field_interpretation' : 'open_analysis'),
      requiredFields: Object.keys(spec.required),
      optionalEmptyArrays: spec.optionalEmpty || [],
      localDeterministicFields: spec.local || [],
      forbiddenFields: Array.from(new Set([...(spec.local || []), ...(spec.forbidden || []), '未列字段', '参考答案字段'])),
      fieldWhitelist: [...Object.keys(spec.required), ...(Object.keys(spec.maxLength || {}))].filter((v, i, a) => a.indexOf(v) === i),
      projectionWhitelist: Object.keys(spec.required),
      classification: spec.type,
      inputType: spec.inputType,
    };
    fieldWhitelists['AC-' + mid] = { contractId: 'AC-' + mid, version: 'v1', fields: [...new Set([...Object.keys(spec.required), ...Object.keys(spec.required).flatMap((k) => spec.itemFields && k === Object.keys(spec.required)[0] ? spec.itemFields : [])])] };
  }
  return {
    version: 'v17',
    contractVersion: 'v1',
    rubricVersion: 'rv-v17-1',
    rubricVersionSingle: true,
    note: '定性共享答卷键只由 questionFamily/promptFamily/内容与合同版本派生，questionFamily/promptFamily 不得含模块编号；字段归属以本表白名单为唯一口径；rubricVersion 统一 rv-v17-1。',
    questionFamilies: ['open_analysis', 'closed_field_interpretation', 'external_raw_feed', 'macro_qualitative', 'industry_qualitative', 'single_stock_qualitative', 'periodic_qualitative'],
    promptFamilies: ['ai_answer_family', 'feed_raw_family'],
    disallowedQuestionFamilyPatterns: ['^M[0-9]{3}$', 'M[0-9]{3}'],
    questionKeyFields: ['questionFamily', 'questionTextHash', 'promptFamily', 'promptVersion', 'promptTextHash', 'scope', 'period', 'materialHash', 'answerContractId', 'answerContractVersion', 'rubricVersion'],
    questionKeyExcludedFields: ['moduleId', 'examId', 'routeId', 'slot', 'takerId', 'platformKey', 'displayName'],
    answerKeyFields: ['questionKey', 'answerContractId', 'answerContractVersion', 'rubricVersion'],
    answerIdFormat: 'ans_<answerKey前16位hex>',
    sharedObjectRequiredFields: ['answerKey', 'questionKey', 'answerId', 'answerContractId', 'answerContractVersion', 'rubricVersion', 'attempts', 'activeAttemptId', 'answerRefs', 'moduleBindings', 'reviewPass'],
    attemptFields: ['attemptId', 'state', 'createdAt', 'rawAnswerRef', 'formattedAnswerRef', 'review', 'reviewPass'],
    errors: { duplicate: 'DUP_ANSWER_FETCH', projectionMissing: 'PROJECTION_INVALID', contractMismatch: 'ANSWER_KEY_CONTRACT_MISMATCH', fieldNotAllowed: 'FIELD_NOT_ALLOWED' },
    rubricVersionPerModule: Object.fromEntries(Object.keys(MODULES).map((m) => [m, 'rv-v17-1'])),
    modules,
    fieldWhitelists,
    questionContracts: Object.fromEntries(Object.keys(MODULES).map((m) => ['AC-' + m, { contractId: 'AC-' + m, version: 'v1', rubricVersion: 'rv-v17-1', required: Object.keys(MODULES[m].required), projectionRequired: Object.keys(MODULES[m].required) }])),
  };
}

function main() {
  const promptsDir = path.join(OUT, 'exam', 'prompts');
  const schemasDir = path.join(OUT, 'exam', 'schemas');
  U.ensureDir(promptsDir); U.ensureDir(schemasDir); U.ensureDir(path.join(OUT, 'config')); U.ensureDir(path.join(OUT, 'exam'));
  const written = [];
  for (const [mid, spec] of Object.entries(MODULES)) {
    const schema = buildSchema(mid, spec);
    const prompt = buildPrompt(mid, spec, schema);
    const promptFile = path.join(promptsDir, schema.promptId + '.v1.md');
    const schemaFile = path.join(schemasDir, schema.schemaId + '.v1.json');
    U.writeFileAtomic(promptFile, prompt);
    U.writeFileAtomic(schemaFile, JSON.stringify(schema, null, 2) + '\n');
    written.push(promptFile, schemaFile);
  }
  const schedule = {
    version: 'v17',
    generatedAt: '2026-12-30',
    timezone: 'Asia/Hong_Kong',
    scope: { watchlist: WATCHLIST, excluded: ['000902'], observationPoolExcluded: ['002212', '000555', '000837'] },
    routes: routeRows(),
    summary: { routes: 25, modules: 24, priorityDailyAi: 29, normalDailyAi: 37, dailyFeedTasks: 3, normalTasks: 69, normalAi: 66, heaviestAi: 70, heaviestTasks: 73, quarterlyMaxPerQuarter: 28 },
    notes: ['scope:watchlist 仅按 data/watchlist.json 7 只展开；观察池 3 只永久排除', 'M014 一条 routeId 覆盖 08:30/16:00 两槽；M010 09:35/15:30 各一条 routeId', 'M097/M112 事件/按需不纳入每日 09:20 分母；M112 计 lane D quota/全局 102 不占 T'],
  };
  U.writeFileAtomic(path.join(OUT, 'exam', 'schedule.json'), JSON.stringify(schedule, null, 2) + '\n');
  U.writeFileAtomic(path.join(OUT, 'exam', 'limits.json'), JSON.stringify(buildLimits(), null, 2) + '\n');
  U.writeFileAtomic(path.join(OUT, 'exam', 'answer-contracts.json'), JSON.stringify(buildAnswerContracts(), null, 2) + '\n');
  U.writeFileAtomic(path.join(OUT, 'config', 'exam-limits.json'), JSON.stringify(buildConfigLimits(), null, 2) + '\n');
  console.log(JSON.stringify({ ok: true, out: OUT, modules: Object.keys(MODULES).length, filesWritten: written.length + 4 }, null, 2));
}
if (require.main === module) main();
module.exports = { MODULES, routeRows, buildSchema, buildPrompt, buildLimits, buildConfigLimits, buildAnswerContracts };