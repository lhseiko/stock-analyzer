// scripts/p135_patch_server.js — 第 135 条 P0：server.js 两处注册（09:20 reaper + 启动对账；/api/exam 只读路由）
'use strict';
const fs = require('fs');
const file = 'D:/stock analyzer/stock-analyzer/server.js';
let src = fs.readFileSync(file, 'utf8');
const eol = src.includes('\r\n') ? '\r\n' : '\n';
const count = (s, re) => (s.match(re) || []).length;

// 1) 路由挂载：紧跟 healthRoutes
const reRoute = /^(app\.use\(healthRoutes\);[^\r\n]*)/m;
if (src.split(/\r?\n/).filter((l) => l.startsWith('app.use(healthRoutes);')).length !== 1) throw new Error('healthRoutes 锚点命中异常');
src = src.replace(reRoute, (m) => m + eol + "app.use('/api/exam', require('./lib/examRoutes')); // [第 135 条 P0] 试卷化只读接口：modules / feed / config（EXAM_OUTSOURCE 默认 off）/ 未登记告警");

// 2) 调度器函数定义：插在「// [任务卡 #062] 自选股月末财务快照」注释前
const anchor2 = '// [任务卡 #062] 自选股月末财务快照：每月最后一个交易日';
const lines0 = src.split(/\r?\n/);
if (lines0.filter((l) => l.startsWith(anchor2)).length !== 1) throw new Error('#062 锚点命中异常');
const fnBlock = [
  '// [第 135 条 P0] 试卷化：启动对账（reconcileStateLog，reaper 前必跑）+ 09:20 reaper 定时器',
  '// 与上面 startEventScheduler 同一机制（60s 心跳 + 槽位匹配 + 当日 lastSlot 守卫，见 lib/examScheduler.js）；不受 SA_NO_BG_AI 影响（不调模型）。',
  'function startExamReaperScheduler() {',
  "  const S = require('./lib/examScheduler');",
  "  const L = require('./lib/examLedger');",
  '  // 路径①：服务启动（对账 → reap）',
  '  try { S.startupSweep(L, new Date(), console); } catch (e) { console.error(\'  [试卷化] 启动对账/reaper 失警：\', e.message); }',
  '  // 路径②：每日 09:20 定时',
  "  const sch = S.createExamReaperScheduler({ onFire: (trigger) => { try { const r = L.reapExpired(new Date()); console.log(`  [试卷化] reaper(${trigger}) 到期处理 ${r.count} 项`); return r; } catch (e) { console.error('  [试卷化] reaper 失败:', e.message); return { error: e.message }; } } });",
  '  sch.start();',
  '  return sch;',
  '}',
  '',
].join(eol);
src = src.replace(anchor2, fnBlock + anchor2);

// 3) 注册调用：紧跟 startFinanceHistoryScheduler();
const reReg = /^(    startFinanceHistoryScheduler\(\);)/m;
if (src.split(/\r?\n/).filter((l) => l === '    startFinanceHistoryScheduler();').length !== 1) throw new Error('startFinanceHistoryScheduler 锚点命中异常');
src = src.replace(reReg, (m) => m + eol + '    // [第 135 条 P0] 试卷化：启动对账 + 09:20 reaper 定时器（两条触发路径）' + eol + '    startExamReaperScheduler();');

fs.writeFileSync(file, src, 'utf8');
console.log('server.js patched');
