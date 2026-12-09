// scripts/r40_verify.js — 第 40 条施工自检（零网络、只读，不写业务数据）
//
// 干什么：把 07 v1.1 的四条施工卡 + 三条降级门 + 版本锚点，逐条落成可跑的断言。
// 为什么不用人工点页面：本环境无 jsdom/puppeteer，页面级验收由验收方（WorkBuddy）做；
//   施工方这边用"代码契约 + 端点契约 + P0 抽样报告"三件套自证。
//
// 用法：node scripts/r40_verify.js
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
const fails = [];

function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; fails.push(msg); console.log('  ✗ ' + msg); }
}
function read(p) { return fs.readFileSync(path.join(ROOT, p), 'utf8'); }

const nsd = read('public/js/newStockDecision.js');
const app = read('public/js/app.js');
const idx = read('public/index.html');
const server = read('server.js');
const health = read('routes/healthRoutes.js');

console.log('\n[P1 删 name 硬编码 / 卫生修复]');
// 断言只看代码行，不看注释（注释里保留"原 ?name= 硬编码"的考古说明是允许的）
const nsdCode = nsd.split('\n').filter(l => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n');
ok(!/encodeURIComponent\('圣湘生物'\)/.test(nsdCode), 'newStockDecision.js 已无 圣湘生物 硬编码');
ok(!/\?name=/.test(nsdCode), 'newStockDecision.js 代码里已无 ?name= 参数拼接（07 v1.1 默认写法：删参数）');
ok(/function loadAll\(symbol, onSettle\)/.test(nsd), 'loadAll 签名不再带 name');
ok(!/试点股专用视图/.test(nsd), '文案已从「试点股专用视图」改为「全部个股通用视图」');

console.log('\n[P2 去试点门槛 + 三条降级门]');
ok(!/PILOT_SYMBOL\s*=/.test(nsd), 'PILOT_SYMBOL 常量已删除');
ok(/function renderStockDecision\(symbol\)[\s\S]{0,120}ensureRoot\(\)/.test(nsd), 'renderStockDecision 不再按 symbol 拦截');
ok(/isDeepRunning/.test(nsd) && /status === 'running'/.test(nsd), '降级门①：识别 deep-analysis 的 status=running 空壳');
ok(/valid < MIN_VALID/.test(nsd), '降级门②：可用接口 <3 不渲染');
ok(/TOTAL_BUDGET_MS/.test(nsd) && /budgetTimer/.test(nsd), '降级门③：总预算到点强制判定');
ok(/showDegrade/.test(nsd) && /BANNER_ID/.test(nsd), '降级出口：回退旧简介 + 挂「暂不可用 + 重试」条');
ok(/sdRetryLink/.test(nsd), '降级条带「重试决策页」入口');
ok(/showOriginal\(\)/.test(nsd), 'restoreOverview/showOriginal 保留为降级出口');

console.log('\n[P3 骨架钩子先行 + 性能预算]');
ok(/API_TIMEOUT_MS = 8000/.test(nsd), '单接口超时 8s（原 30s 已废）');
ok(/TOTAL_BUDGET_MS = 10000/.test(nsd), '总预算 10s');
ok(/CACHE_TTL_MS = 5 \* 60 \* 1000/.test(nsd), '同股缓存 5 分钟');
ok(/function updateProgress/.test(nsd) && /sdProgCount/.test(nsd), '骨架有「已就绪 n/5」实时计数位');
ok(/sdProgState/.test(nsd), '骨架为 5 个接口各留独立状态行');
ok(/Promise\.allSettled/.test(nsd), 'Promise.all 已改 allSettled（钩子先行、allSettled 在后）');
ok(/state\.token/.test(nsd) && /token !== state\.token/.test(nsd), 'token 防过期仍在（快速切股不串写）');
ok(!/sd-na-box[\s\S]{0,40}buildHtml/.test(nsd), 'buildHtml 三态兜底未被改成骨架逻辑（无侵入）');

console.log('\n[P4 版本锚点]');
ok(/const APP_VERSION = '20261209c'/.test(server), 'server.js APP_VERSION = 20261209c');
ok(/const APP_VERSION = '20261209c'/.test(health), 'routes/healthRoutes.js APP_VERSION 同步');
ok(idx.includes('app.js?v=20261209c'), 'index.html app.js 版本戳已升');
ok(idx.includes('newStockDecision.js?v=20261209c'), 'index.html newStockDecision.js 版本戳已升');
const htmls = fs.readdirSync(path.join(ROOT, 'public')).filter(f => f.endsWith('.html'));
let stale = 0;
for (const f of htmls) { if (/20261207b/.test(read('public/' + f))) { stale++; } }
ok(stale === 0, `全部 ${htmls.length} 个 html 无旧版本戳残留（残留 ${stale}）`);

console.log('\n[P0 覆盖率抽样报告]');
const covFile = path.join(ROOT, 'data/backfill/r40-coverage-20261209.json');
ok(fs.existsSync(covFile), '抽样报告已落盘');
if (fs.existsSync(covFile)) {
  const cov = JSON.parse(fs.readFileSync(covFile, 'utf8'));
  ok(cov.sampleSize >= 50, `样本数 ${cov.sampleSize} ≥ 50`);
  ok(cov.coveredPct >= 80, `达标率 ${cov.coveredPct}% ≥ 80%（判据：5 字段中 ≥4 有值）`);
  ok(cov.deepRunningCount >= 0, `冷启动壳统计已登记（deep=running ${cov.deepRunningCount} 只）`);
}

console.log(`\n===== 第 40 条施工自检：通过 ${pass} / 失败 ${fail} =====`);
if (fail) { console.log('失败项：'); fails.forEach(f => console.log(' - ' + f)); process.exit(1); }
