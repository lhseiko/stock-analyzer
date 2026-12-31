/**
 * scripts/test_r93_tech_card_summary.js —— 第 144 条 P3 清理节点 B：M023 技术面整页总结退役/只读缓存合同
 * G0 退役：旧模块删除、不可 require、p3SummaryCache 版本原值/只读读取
 * G7 路由：仅 GET 保留（serveReadonlyCache + 原 policyKey + versionOk/strictHash），POST 删除，路由层四态实测
 * G8 前端：GET 只读保留，按钮/唯一 POST/触发入口删除，textContent 安全渲染保留
 * G9 DOM/CSS：容器保留、生成按钮删除、只读锁与外部隐藏样式保留
 * 零 LLM、零网络。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const TMP = path.join(os.tmpdir(), 'test-r93-144-' + process.pid);
fs.mkdirSync(TMP, { recursive: true });
process.env.SA_AI_CACHE_DIR = TMP; // 必须在 require config/p3SummaryCache 之前

const ROOT = path.join(__dirname, '..');
const P = require(path.join(ROOT, 'lib', 'ai', 'p3SummaryCache'));
const { FRESHNESS_POLICY, serveReadonlyCache } = require(path.join(ROOT, 'lib', 'ai', 'freshness'));

let pass = 0;
const fails = [];
const tests = [];
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fails.push(name + ' :: ' + e.message); console.log('  ✗ ' + name + ' :: ' + e.message); }
}
function checkAsync(name, fn) {
  return (async () => { try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fails.push(name + ' :: ' + e.message); console.log('  ✗ ' + name + ' :: ' + e.message); } })();
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

(async () => {
  console.log('== 第 144 条 M023 技术面总结退役/只读缓存合同 ==  node ' + process.version + '\n');

  // ---------------- G0 退役 ----------------
  check('G0 lib/ai/techCardSummary.js 已物理删除且不可 require', () => {
    assert(!fs.existsSync(path.join(ROOT, 'lib', 'ai', 'techCardSummary.js')), '旧模块仍存在');
    let err = null; try { require(path.join(ROOT, 'lib', 'ai', 'techCardSummary')); } catch (e) { err = e; }
    assert(err && /MODULE_NOT_FOUND|Cannot find module/.test(String(err.code || err.message)), '仍可加载');
  });
  check('G0 版本原值 20261218a + 只读函数导出', () => {
    assert(P.TECH_CARD_SUMMARY_VERSION === '20261218a', '版本号不对：' + P.TECH_CARD_SUMMARY_VERSION);
    assert(typeof P.readTechCardSummaryCache === 'function', '只读函数缺失');
  });
  check('G0 缓存路径按裸 6 位码且后缀精确', () => {
    assert(P._normalizeSymbol('sh600909') === '600909' && P._normalizeSymbol('sz000001') === '000001', 'normalize 不符');
    assert(P._techCardSummaryCacheFile('sh600909').endsWith('600909_tech_card_summary.json'), '后缀不符');
    assert(P._techCardSummaryCacheFile('') === '' && P.readTechCardSummaryCache('') === null, '空代码应返回 null');
  });
  const file = P._techCardSummaryCacheFile('600908');
  try {
    check('G0 缺文件返回 null 且不创建文件', () => { assert(P.readTechCardSummaryCache('600908') === null && !fs.existsSync(file), '缺文件应 null 且不写盘'); });
    const rec = { symbol: '600908', stockName: '测试', overall: '总览：技术面总结', cards: [{ label: '趋势', summary: '多头' }], date: '2026-12-27T10:00:00+08:00', promptVersion: '20261218a', cardsHash: 'aaaa' };
    fs.writeFileSync(file, JSON.stringify(rec, null, 2), 'utf8');
    const before = sha(file);
    check('G0 只读命中返回原对象（支持 sh/sz 前缀）', () => { const r = P.readTechCardSummaryCache('sh600908'); assert(r && r.overall === '总览：技术面总结' && r.promptVersion === '20261218a', JSON.stringify(r)); });
    check('G0 只读函数不改写文件', () => assert(sha(file) === before, '只读函数改写文件'));
    fs.writeFileSync(file, '{bad', 'utf8');
    check('G0 坏 JSON 返回 null 且不删文件', () => assert(P.readTechCardSummaryCache('600908') === null && fs.existsSync(file), '坏 JSON 处理不符'));
  } finally { try { fs.unlinkSync(file); } catch (_) {} }

  // ---------------- G7 路由与只读契约 ----------------
  const routes = read('routes/aiRoutes.js');
  check('G7 路由注册：POST 已删除、GET 唯一保留', () => {
    assert(!routes.includes("router.post('/api/ai/tech-card-summary'"), 'POST 仍存在');
    assert((routes.match(/router\.get\('\/api\/ai\/tech-card-summary\/:symbol'/g) || []).length === 1, 'GET 不唯一');
    const g = routes.slice(routes.indexOf("router.get('/api/ai/tech-card-summary/:symbol'"));
    const seg = g.slice(0, g.indexOf('router.', 10) > 0 ? g.indexOf('router.', 10) : 1500);
    assert(seg.includes('serveReadonlyCache') && seg.includes("policyKey: 'ai.tech-card-summary'"), 'GET 未过唯一出站口');
    assert(seg.includes('hasContent') && seg.includes('versionOk') && seg.includes('strictHash: !!qHash'), 'GET 缺三态契约字段');
    assert(!seg.includes('analyzeTechCardSummary('), 'GET 不得含生成调用');
    assert(!routes.includes("require('../lib/ai/techCardSummary')") && !routes.includes('p3SummarySkipped') && !routes.includes('localSummaryBlocked'), '路由残留旧生成依赖');
  });
  check('G7 freshness 策略登记：总键 10、技术卡自然日 + cardsHash', () => {
    const keys = Object.keys(FRESHNESS_POLICY);
    assert(keys.length === 10, '策略键总数不是 10：' + keys.length);
    const p = FRESHNESS_POLICY['ai.tech-card-summary'];
    assert(p && p.maxAgeDays === 1 && p.basis === 'natural-day' && p.inputFingerprint === 'cardsHash', '策略内容不对');
    assert(read('scripts/test_cache_freshness.js').includes('keys.length === 10'), 'freshness 守卫计数未同步 10');
  });
  check('G7 只读三态（非 strict）与 strict hash-mismatch 无内容态', () => {
    const today = new Date().toISOString();
    const yesterday = new Date(Date.now() - 26 * 3600 * 1000).toISOString();
    const mk = () => { const b = {}; return { status() { return this; }, json(x) { b.body = x; }, _b: b }; };
    const payload = { date: today, overall: '总结', promptVersion: P.TECH_CARD_SUMMARY_VERSION, cardsHash: 'aaaa' };
    const rFresh = mk(); serveReadonlyCache(rFresh, { policyKey: 'ai.tech-card-summary', payload, hasContent: true, versionOk: true });
    assert(rFresh._b.body.success === true && rFresh._b.body.expired === false, '新鲜态不对');
    const rExp = mk(); serveReadonlyCache(rExp, { policyKey: 'ai.tech-card-summary', payload: Object.assign({}, payload, { date: yesterday }), hasContent: true, versionOk: true });
    assert(rExp._b.body.success === true && rExp._b.body.expired === true && rExp._b.body.reason === 'cross-natural-day' && rExp._b.body.overall === '总结', '跨日过期应保留旧内容');
    const rEmpty = mk(); serveReadonlyCache(rEmpty, { policyKey: 'ai.tech-card-summary', payload: null });
    assert(rEmpty._b.body.success === false && rEmpty._b.body.unavailable === true, '无内容态不对');
    const rVer = mk(); serveReadonlyCache(rVer, { policyKey: 'ai.tech-card-summary', payload, hasContent: true, versionOk: false });
    assert(rVer._b.body.success === false && rVer._b.body.unavailable === true && rVer._b.body.reason === 'version-mismatch', '版本不符态不对');
    const rStrict = mk(); serveReadonlyCache(rStrict, { policyKey: 'ai.tech-card-summary', payload, hasContent: true, versionOk: true, fingerprint: 'bbbb', strictHash: true });
    assert(rStrict._b.body.success === false && rStrict._b.body.unavailable === true && rStrict._b.body.reason === 'hash-mismatch', 'strict mismatch 不是无内容态');
    assert(!('overall' in rStrict._b.body) || !rStrict._b.body.overall, 'strict mismatch 不应回旧内容');
  });
  await checkAsync('G7 路由层 GET 实测（fresh / 跨日 / strict mismatch / 无缓存）', async () => {
    const router = require(path.join(ROOT, 'routes', 'aiRoutes'));
    const layer = router.stack.find(l => l.route && l.route.path === '/api/ai/tech-card-summary/:symbol');
    assert(layer, '未找到 GET 路由 handler');
    const handle = layer.route.stack[0].handle;
    const callGet = (params, query) => new Promise((resolve, reject) => {
      const box = {};
      const res = { status() { return this; }, json(x) { box.body = x; resolve(box.body); return this; } };
      try { handle({ params, query }, res); } catch (e) { reject(e); }
    });
    const today = new Date().toISOString();
    const yesterday = new Date(Date.now() - 26 * 3600 * 1000).toISOString();
    fs.writeFileSync(file, JSON.stringify({ date: today, overall: '路由测试总结', promptVersion: P.TECH_CARD_SUMMARY_VERSION, cardsHash: 'aaaa' }), 'utf8');
    const fresh = await callGet({ symbol: '600908' }, {});
    assert(fresh.success === true && fresh.expired === false && fresh.overall === '路由测试总结', '路由 fresh 失败');
    const strictMiss = await callGet({ symbol: '600908' }, { cardsHash: 'bbbb' });
    assert(strictMiss.success === false && strictMiss.unavailable === true && strictMiss.reason === 'hash-mismatch', '路由 strict mismatch 失败');
    fs.writeFileSync(file, JSON.stringify({ date: yesterday, overall: '路由测试旧总结', promptVersion: P.TECH_CARD_SUMMARY_VERSION, cardsHash: 'aaaa' }), 'utf8');
    const expired = await callGet({ symbol: '600908' }, {});
    assert(expired.success === true && expired.expired === true && expired.reason === 'cross-natural-day' && expired.overall === '路由测试旧总结', '路由跨日失败');
    const none = await callGet({ symbol: '000001' }, {});
    assert(none.success === false && none.unavailable === true, '路由无缓存态失败');
    try { fs.unlinkSync(file); } catch (_) {}
  });

  // ---------------- G8 前端静态 ----------------
  const app = read('public/js/app.js');
  check('G8 GET 只读不带 cardsHash、无 POST/触发入口/按钮', () => {
    const start = app.indexOf('async loadTechCardSummary(');
    assert(start > 0, '缺 loadTechCardSummary');
    const tail = app.slice(start);
    const end = tail.indexOf('\n  },');
    const loadBody = tail.slice(0, end > 0 ? end : 4000);
    assert(loadBody.includes("fetch('/api/ai/tech-card-summary/' + encodeURIComponent(symbol))"), 'GET 只读缺失');
    assert(!loadBody.includes("method: 'POST'") && !loadBody.includes('method: "POST"'), 'load 函数出现 POST');
    assert(!/fetch\('\/api\/ai\/tech-card-summary'/.test(app), '前端不得再 POST 该接口');
    assert(!app.includes('_triggerTechCardSummary') && !app.includes('techSummaryRegenBtn'), '仍残留生成入口/按钮');
  });
  check('G8 空态只读文案 + 换股清 DOM/状态 + 安全渲染保留', () => {
    assert(app.includes('暂无本地旧缓存（只读，非外部答案）'), '空态未改只读');
    assert(!app.includes('点击后调用阿里百炼本地模型两阶段生成'), '仍残留模型生成提示');
    assert(app.includes('this._techSummarySymbol = null') && app.includes("if (this._techSummarySymbol !== symbol) return;"), '换股守卫缺失');
    const seg = app.slice(app.indexOf('_paintTechSummary() {'), app.indexOf('async loadTechCardSummary('));
    assert(seg.includes('p.textContent = String(st.overall)') && !/innerHTML\s*=\s*[^;]*st\.overall/.test(seg), '正文须 textContent');
  });

  // ---------------- G9 DOM/CSS ----------------
  const html = read('public/index.html');
  check('G9 DOM 三容器保留、生成按钮已删', () => {
    assert(html.includes('id="techSummaryCard" data-module-id="M023"') || /data-module-id="M023"[^>]*id="techSummaryCard"/.test(html), 'M023 卡容器缺失');
    assert(html.includes('id="techSummaryBody"') && html.includes('id="techCardReads"') && html.includes('id="techSummaryNote"'), '只读正文/折叠区/note 缺失');
    assert(!html.includes('techSummaryRegenBtn') && !html.includes('生成技术面总结'), '生成按钮/文案仍存在');
    const ti = html.indexOf('id="techSummaryCard"'); const pi = html.indexOf('class="chart-card large pa-panel"');
    assert(ti > -1 && pi > ti, '技术面总结卡应位于价格行为面板之前');
  });
  const css = read('public/css/style.css');
  check('G9 CSS 只读锁/外部隐藏保留，按钮选择器已删', () => {
    assert(css.includes('.exam-p3-local-note') && css.includes('#techSummaryCard[data-exam-ext-active="M023"] #techSummaryBody'), '只读/外部隐藏样式缺失');
    assert(!css.includes('techSummaryRegenBtn'), 'CSS 仍含已删除按钮选择器');
  });

  await Promise.all(tests);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  console.log(`\n结果：通过 ${pass} / 失败 ${fails.length}`);
  if (fails.length) { fails.forEach(f => console.log('  FAIL ' + f)); process.exitCode = 1; }
})().catch(e => { console.error('测试执行异常:', e); process.exitCode = 1; });
