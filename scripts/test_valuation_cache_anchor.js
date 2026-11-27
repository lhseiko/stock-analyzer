#!/usr/bin/env node
/**
 * scripts/test_valuation_cache_anchor.js —— AI 估值缓存「财报期锚点」门控回归（20261127a）
 * ----------------------------------------------------------------
 * 覆盖用户裁决：GET 侧（打开页面读缓存）也必须校验 factAnchor，且与 POST 共用 120 天窗口；
 * 同时不牺牲打开速度（仅老缓存才触发探测，阈值 ANCHOR_PROBE_MS = 30 天）。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { VALUATION_TTL_MS, ANCHOR_PROBE_MS, readValuationCache } = require(path.join(ROOT, 'lib/ai/cache'));
const { CACHE_DIR } = require(path.join(ROOT, 'lib/ai/config'));

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.error('  ✗ ' + name + ' → ' + e.message); }
}
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY).toISOString();

const SYM = 'TESTANCHOR600001';
const FILE = path.join(CACHE_DIR, `${SYM}_valuation.json`);
function writeCache(o) { fs.writeFileSync(FILE, JSON.stringify(o), 'utf8'); }
function cleanup() { try { fs.unlinkSync(FILE); } catch (_) {} }
function base(over) {
  return Object.assign({
    symbol: SYM, stockName: '测试股', industry: '测试', content: 'x'.repeat(400),
    date: new Date().toISOString(), model: 'test-model', mode: 'test', localDataUsed: true,
    factAnchor: '2026-09-30', ver: 'v4',
  }, over || {});
}

console.log('\n[1] 常量口径');
t('估值复用窗口 = 120 天', () => assert.strictEqual(VALUATION_TTL_MS, 120 * DAY));
t('锚点探测阈值 = 30 天', () => assert.strictEqual(ANCHOR_PROBE_MS, 30 * DAY));

console.log('\n[2] readValuationCache 运行时门控');
t('财报期不同 → 判失效', () => {
  writeCache(base());
  assert.strictEqual(readValuationCache(SYM, { anchor: '2026-12-31' }), null);
});
t('财报期相同 → 命中', () => {
  writeCache(base());
  const r = readValuationCache(SYM, { anchor: '2026-09-30' });
  assert.ok(r && r.content.length === 400, '应返回缓存正文');
});
t('不传 anchor → 兼容旧调用（不误杀）', () => {
  writeCache(base());
  const r = readValuationCache(SYM);
  assert.ok(r && r.factAnchor === '2026-09-30');
});
t('缓存无 factAnchor + 传 anchor → 不误杀', () => {
  writeCache(base({ factAnchor: '' }));
  const r = readValuationCache(SYM, { anchor: '2026-12-31' });
  assert.ok(r, '缺锚点无法判定，应放行');
});
t('冻结 + 400 天前 + 锚点相同 → 仍命中（不受 TTL 约束）', () => {
  writeCache(base({ date: daysAgo(400), frozen: true, frozenReason: '阿里历史结论' }));
  const r = readValuationCache(SYM, { anchor: '2026-09-30' });
  assert.ok(r && r.frozen === true, '冻结结论应在财报期未变时长期有效');
});
t('冻结但财报期已变 → 失效', () => {
  writeCache(base({ date: daysAgo(10), frozen: true }));
  assert.strictEqual(readValuationCache(SYM, { anchor: '2026-12-31' }), null);
});
t('非冻结 + 200 天 → 失效（>120 天）', () => {
  writeCache(base({ date: daysAgo(200) }));
  assert.strictEqual(readValuationCache(SYM), null);
});
t('非冻结 + 100 天 → 命中（<120 天）', () => {
  writeCache(base({ date: daysAgo(100) }));
  const r = readValuationCache(SYM);
  assert.ok(r, '120 天窗口内应命中');
});
t('ver 不符 → 失效', () => {
  writeCache(base({ ver: 'v3' }));
  assert.strictEqual(readValuationCache(SYM), null);
});
t('缓存文件不存在 → null', () => {
  cleanup();
  assert.strictEqual(readValuationCache(SYM), null);
});

console.log('\n[3] 源码接线静态断言');
const cacheSrc = fs.readFileSync(path.join(ROOT, 'lib/ai/cache.js'), 'utf8');
t('cache.js 门控比对 factAnchor', () => assert.ok(/opts && opts\.anchor && cached\.factAnchor/.test(cacheSrc)));
t('cache.js 透出 frozen 标记', () => assert.ok(/frozen: !!cached\.frozen/.test(cacheSrc)));
t('cache.js 导出 TTL + 探测阈值', () => assert.ok(/VALUATION_TTL_MS, ANCHOR_PROBE_MS/.test(cacheSrc)));

const routeSrc = fs.readFileSync(path.join(ROOT, 'routes/aiRoutes.js'), 'utf8');
t('GET 路由含老缓存探测', () => assert.ok(/age >= ANCHOR_PROBE_MS/.test(routeSrc)));
t('GET 路由调用 getFactAnchor', () => assert.ok(/getFactAnchor/.test(routeSrc)));
t('GET 路由失效时回传 expiredByAnchor', () => assert.ok(/expiredByAnchor: true/.test(routeSrc)));
t('GET 路由不带 anchor 时不判（保留纯只读兼容）', () => assert.ok(/readValuationCache\(symbol\)/.test(routeSrc)));

const valSrc = fs.readFileSync(path.join(ROOT, 'lib/ai/valuation.js'), 'utf8');
t('valuation.js 从 cache 导入 TTL（单一真源）', () => assert.ok(/VALUATION_TTL_MS \} = require\('\.\/cache'\)/.test(valSrc)));
t('valuation.js 不再自建 TTL 常量', () => assert.ok(!/const VALUATION_TTL_MS =/.test(valSrc)));
// 20261127 用户纪律：未获明确指令不得调用阿里模型 → 估值链路不得硬编码阿里优先
t('valuation.js 不再硬编码阿里优先（无 qwenProf/valUseQwen）', () => assert.ok(!/qwenProf|valUseQwen/.test(valSrc)));
t('valuation.js 不再静默回落服务商（无 actProvider）', () => assert.ok(!/actProvider|actModel/.test(valSrc)));
t('valuation.js provider 跟随全局配置', () => assert.ok(/const valProvider = cfg\.provider;/.test(valSrc)));

const anchorSrc = fs.existsSync(path.join(ROOT, 'lib/ai/valuationAnchor.js'))
  ? fs.readFileSync(path.join(ROOT, 'lib/ai/valuationAnchor.js'), 'utf8') : '';
t('valuationAnchor 存在且带 6 小时内存缓存', () => assert.ok(anchorSrc && /MEMO_TTL_MS = 6 \* 60 \* 60 \* 1000/.test(anchorSrc)));
t('valuationAnchor 失败降级不误杀', () => assert.ok(/返回 null/i.test(anchorSrc) || /return hit \? hit\.anchor : null/.test(anchorSrc)));

cleanup();
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
