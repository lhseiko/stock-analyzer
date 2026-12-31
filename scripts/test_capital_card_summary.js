/**
 * scripts/test_capital_card_summary.js —— 第 144 条 P3 清理节点 B：M083 资金量能整页总结退役/只读缓存合同
 * 覆盖：本地生成模块/路由/按钮/触发函数删除；版本与缓存文件命名原值；只读读取不改写不删缓存；
 * GET 仍走 serveReadonlyCache + 原 policyKey + 版本门；freshness 三策略保留；零 LLM、零网络。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const P = require(path.join(ROOT, 'lib', 'ai', 'p3SummaryCache'));

let pass = 0;
const fail = [];
function check(name, fn) {
  try { fn(); pass++; } catch (e) { fail.push(`✗ ${name}\n    ${e.message}`); }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

const SYM = '999999';
const file = path.join(ROOT, 'data', 'ai_cache', `${SYM}_capital_card_summary.json`);

// ---------------- S0 退役：模块删除 / 不登记 ----------------
check('S0 lib/ai/capitalCardSummary.js 已物理删除', () => assert(!fs.existsSync(path.join(ROOT, 'lib', 'ai', 'capitalCardSummary.js')), '旧模块仍存在'));
let modErr = null; try { require(path.join(ROOT, 'lib', 'ai', 'capitalCardSummary')); } catch (e) { modErr = e; }
check('S0 旧模块不可 require', () => assert(modErr && /MODULE_NOT_FOUND|Cannot find module/.test(String(modErr.code || modErr.message)), '仍可加载'));
check('S0 p3SummaryCache 暴露只读函数与两个版本常量', () => {
  assert(typeof P.readCapitalCardSummaryCache === 'function' && typeof P.readTechCardSummaryCache === 'function', '只读函数缺失');
  assert(P.CAPITAL_CARD_SUMMARY_VERSION === '20261214c' && P.TECH_CARD_SUMMARY_VERSION === '20261218a', '版本原值不符');
});

// ---------------- S6 缓存键 ----------------
check('S6 缓存文件名按裸 6 位码（去 sh/sz/bj 前缀）', () => {
  assert(P._normalizeSymbol('sh600460') === '600460' && P._normalizeSymbol('sz000001') === '000001' && P._normalizeSymbol('bj430047') === '430047', 'normalizeSymbol 不符');
  assert(P._capitalCardSummaryCacheFile('sh600460').endsWith('600460_capital_card_summary.json'), '资金缓存文件名不符');
  assert(P._capitalCardSummaryCacheFile('') === '' && P.readCapitalCardSummaryCache('') === null, '空代码应返回 null');
});

// ---------------- 只读读取合同（夹具用临时 999999 文件并恢复原状） ----------------
const beforeExists = fs.existsSync(file);
const backup = beforeExists ? fs.readFileSync(file) : null;
try {
  if (fs.existsSync(file)) fs.unlinkSync(file);
  check('S6 缺失文件返回 null 且不创建文件', () => assert(P.readCapitalCardSummaryCache(SYM) === null && !fs.existsSync(file), '缺文件应 null 且不写盘'));
  const rec = { symbol: SYM, stockName: '测试股', overall: '总览：测试', cards: [{ label: '今日量价', summary: '缩量' }], date: '2026-12-27T15:00:00+08:00', promptVersion: '20261214c', cardsHash: 'abc' };
  fs.writeFileSync(file, JSON.stringify(rec, null, 2), 'utf8');
  const before = sha(file);
  check('S6 只读命中返回原对象', () => {
    const r = P.readCapitalCardSummaryCache('sh' + SYM);
    assert(r && r.overall === '总览：测试' && r.promptVersion === '20261214c' && r.cards.length === 1, JSON.stringify(r));
  });
  check('S6 只读函数不改写文件', () => assert(sha(file) === before, '只读函数改写了文件'));
  fs.writeFileSync(file, '{bad', 'utf8');
  check('S6 坏 JSON 返回 null 且不删文件', () => assert(P.readCapitalCardSummaryCache(SYM) === null && fs.existsSync(file), '坏 JSON 处理不符'));
} finally {
  try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (_) {}
  if (backup) fs.writeFileSync(file, backup);
}
check('S6 测试夹具已清理（恢复原状）', () => assert(fs.existsSync(file) === beforeExists, '夹具恢复失败'));

// ---------------- S7 路由与前端接线（只读） ----------------
const routes = read('routes/aiRoutes.js');
check('S7 GET 只读路由保留', () => assert(routes.includes("router.get('/api/ai/capital-card-summary/:symbol'"), 'GET 缺失'));
check('S7 POST 本地生成路由已删除', () => assert(!routes.includes("router.post('/api/ai/capital-card-summary'"), 'POST 仍存在'));
check('S7 GET 仍用原 policyKey + 版本门 + 只读层', () => {
  const i = routes.indexOf("router.get('/api/ai/capital-card-summary/:symbol'");
  const seg = routes.slice(i, i + 900);
  assert(seg.includes("policyKey: 'ai.capital-card-summary'") && seg.includes('readCapitalCardSummaryCache') && seg.includes('CAPITAL_CARD_SUMMARY_VERSION') && seg.includes('serveReadonlyCache'), 'GET 契约被改坏');
  assert(!seg.includes('analyzeCapitalCardSummary('), 'GET 不得含生成调用');
});
check('S7 路由不再 require 旧模块/P3 短路函数', () => {
  assert(!routes.includes("require('../lib/ai/capitalCardSummary')") && !routes.includes('p3SummarySkipped') && !routes.includes('localSummaryBlocked'), '路由仍残留旧生成依赖');
});
const app = read('public/js/app.js');
check('S7 前端 GET 只读保留、POST/触发函数/按钮已删除', () => {
  assert(app.includes("fetch('/api/ai/capital-card-summary/' + encodeURIComponent(symbol))"), 'GET 缺失');
  assert(!/fetch\(['"]\/api\/ai\/capital-card-summary['"]/.test(app), '仍存在 POST');
  assert(!app.includes('_triggerCapitalCardSummary') && !app.includes('capSummaryRegenBtn'), '仍残留生成入口或按钮');
});
check('S7 前端只读空态/过期提示不再含生成按钮', () => {
  const fn = app.slice(app.indexOf('_paintCapitalSummaryFreshness(block) {'), app.indexOf('async loadCapitalCardSummary(data)'));
  assert(fn && fn.includes('暂无本地旧缓存（只读，非外部答案）') && fn.includes('capSummaryFreshNote'), '只读提示缺失');
  assert(!fn.includes('actionHtml') && !fn.includes('重新生成') && !fn.includes('生成整页总结'), '仍含生成按钮/文案');
});
check('S7 换股清状态防串味、容器与单卡折叠区保留', () => {
  assert(app.includes('this._capitalSummarySymbol !== symbol') && app.includes('id="capConclusionBlock"') && app.includes('<details class="ve-card-reads">'), '既有只读展示结构缺失');
});
check('S7 前端无本地 POST 生成（打开/换股只 GET）', () => {
  const i = app.indexOf('async loadCapitalCardSummary(data)');
  const j = app.indexOf('\n  async ', i + 10);
  const seg = app.slice(i, j > i ? j : i + 4000);
  assert(!seg.includes("method: 'POST'") && !seg.includes('_triggerCapitalCardSummary'), 'loadCapitalCardSummary 仍可能 POST');
});
const css = read('public/css/style.css');
check('S7 只读/外部隐藏样式保留，按钮选择器已删', () => {
  assert(css.includes('.exam-p3-local-note') && css.includes('.exam-p2-ext[hidden]') && css.includes('#capSummaryCard[data-exam-ext-active="M083"] .ve-summary-text'), '只读/外显隐藏样式缺失');
  assert(!css.includes('capSummaryRegenBtn'), 'CSS 仍含已删除按钮选择器');
});
const html = read('public/index.html');
check('S7 资金卡容器与 data-module-id="M083" 保留', () => assert(/id="capSummaryCard"[^>]*data-module-id="M083"/.test(html) || /data-module-id="M083"[^>]*id="capSummaryCard"/.test(html), 'M083 容器缺失'));

// ---------------- S8 freshness 三策略保留并被 GET 消费 ----------------
const fresh = read('lib/ai/freshness.js');
check('S8 三张总结卡的 freshness 策略原样保留', () => {
  assert(fresh.includes("'ai.capital-card-summary'") && fresh.includes("'ai.tech-card-summary'") && fresh.includes("'ai.deep-summary'"), '三策略缺失');
  assert(fresh.includes("maxAgeDays: 1") && fresh.includes("maxAgeDays: 7") && fresh.includes("inputFingerprint: 'cardsHash'"), '策略口径被改');
});
const ha = read('lib/healthAlerts/freshness.js');
check('S8 健康扫描仍映射三卡缓存文件名', () => {
  assert(ha.includes("_capital_card_summary$") && ha.includes("_deep_summary$"), '资金/深度映射缺失');
});

console.log(`\n共 ${pass + fail.length} 项：通过 ${pass}，失败 ${fail.length}`);
if (fail.length) { fail.forEach(f => console.log(f)); process.exitCode = 1; } else { console.log('全部通过'); }
