// 第42条 A（彻底不回退）静态环境行为验证：用最小 DOM 桩跑真实 newStockDecision.js
// 覆盖 3 个场景：① deep=running 首绘不回退 ② 补拉完成后自动替换 ③ 全部接口失败仍渲染决策页
const path = require('path');
const ROOT = path.join(__dirname, '..');

// ---------- 最小 DOM 桩 ----------
const registry = new Map();
function El(tag) {
  return {
    tagName: tag || 'div', id: '', className: '', style: {}, textContent: '', _html: '',
    children: [], parentNode: null,
    get firstChild() { return this.children[0] || null; },
    set innerHTML(v) { this._html = String(v); this.children = []; },
    get innerHTML() { return this._html; },
    appendChild(c) {
      if (c.parentNode && c.parentNode !== this) c.parentNode.removeChild(c);
      this.children.push(c); c.parentNode = this; if (c.id) registry.set(c.id, c); return c;
    },
    removeChild(c) { this.children = this.children.filter(x => x !== c); if (c.id) registry.delete(c.id); c.parentNode = null; return c; },
    querySelector(sel) {
      if (String(sel).startsWith('#')) return registry.get(String(sel).slice(1)) || null;
      return null;
    },
    querySelectorAll() { return []; }
  };
}
global.window = global;
global.document = {
  getElementById: (id) => registry.get(id) || null,
  createElement: (tag) => El(tag)
};
const panel = El('div'); panel.id = 'tab-overview';
const oldOverview = El('div'); oldOverview._html = '<div class="old-company">公司概况</div><div class="old-info">信息分析</div>';
panel.appendChild(oldOverview);
registry.set('tab-overview', panel);

// ---------- fetch 桩 ----------
let deepCalls = 0;
const DONE_DEEP = { status: 'done', sections: { conclusion: { overallRating: '低估', fairValueRange: [10, 12], fairValueCenter: 11 } } };
const ANA = { quote: { price: 10.5, name: '圣湘生物' }, fundamental: { score: 72, rating: 'B', overall: '稳健' }, timestamp: '2026-12-09 21:00' };
const SAME = { judgment: { verdict: '中性', score: 61, generatedAt: '2026-12-09 15:10' } };
const PA = { shortTerm: { resistances: [] }, singleRange: null };
const IND = { industry: { induName: '医疗器械' }, generatedAt: '2026-12-09 20:00' };

function jsonOf(url) {
  if (url.includes('/api/deep-analysis/')) {
    deepCalls += 1;
    return deepCalls === 1 ? { status: 'running' } : DONE_DEEP;
  }
  if (url.includes('/api/sameday-judgment/')) return SAME;
  if (url.includes('/api/analysis/')) return ANA;
  if (url.includes('/api/price-action/')) return PA;
  if (url.includes('/api/industry-analysis/')) return IND;
  return null;
}
let mode = 'normal';
global.fetch = (url) => new Promise((resolve, reject) => {
  setTimeout(() => {
    if (mode === 'fail') return reject(new Error('ECONNREFUSED'));
    const j = jsonOf(String(url));
    resolve({ ok: j != null, json: () => Promise.resolve(j) });
  }, 80);
});

// ---------- 载入被测脚本 ----------
require(path.join(ROOT, 'public/js/newStockDecision.js'));

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }

(async () => {
  console.log('\n[场景① deep=running 首绘：不等深度分析、不回退旧简介]');
  const t0 = Date.now();
  window.renderStockDecision('688289');
  await new Promise(r => setTimeout(r, 600)); // 4 个快接口 80ms 全回，应已首绘
  const root = document.getElementById('sdRoot');
  const firstMs = Date.now() - t0;
  ok(!!root, '决策页根节点已创建');
  ok(root && /深度分析仍在服务端计算/.test(root.innerHTML), '顶部有「计算中」提示（不是旧简介）');
  ok(root && /① 结论/.test(root.innerHTML), '决策页 ① 结论 段已渲染');
  ok(root && !/公司概况/.test(root.innerHTML) && !/信息分析/.test(root.innerHTML), '决策页内无旧「公司概况/信息分析」模块');
  ok(!document.getElementById('sdDegradeBanner'), '没有降级黄条');
  const orig = panel.querySelector('#sdOriginalWrap');
  ok(orig && orig.style.display === 'none', '旧简介被整体隐藏（display:none）');
  ok(firstMs < 3000, '首绘耗时 ' + firstMs + 'ms < 3000ms（首屏不卡 6–10 秒）');

  console.log('\n[场景② 4 秒补拉：深度分析算完自动替换]');
  await new Promise(r => setTimeout(r, 4600));
  ok(deepCalls >= 2, '补拉确实又请求了深度分析（调用 ' + deepCalls + ' 次）');
  ok(root && /低估/.test(root.innerHTML), '深度分析结果（估值评级=低估）已写入页面');
  ok(root && !/深度分析仍在服务端计算/.test(root.innerHTML), '计算中提示已消失');
  ok(!document.getElementById('sdDegradeBanner'), '补拉后仍无降级黄条');

  console.log('\n[场景③ 全部接口失败：仍渲染决策页，不回退]');
  mode = 'fail';
  document.getElementById('sdRoot').parentNode.removeChild(document.getElementById('sdRoot'));
  // 清缓存条目，强制走网络
  window.renderStockDecision('600460');
  await new Promise(r => setTimeout(r, 2500));
  const root2 = document.getElementById('sdRoot');
  ok(!!root2, '接口全失败仍保留决策页根节点（无整页回退）');
  ok(root2 && /数据不足/.test(root2.innerHTML), '字段如实标「数据不足」');
  ok(!document.getElementById('sdDegradeBanner'), '全失败时也未挂降级黄条');
  ok(orig.style.display === 'none', '旧简介仍未恢复显示');

  const bad = results.filter(r => !r.pass);
  console.log('\n结果：' + (results.length - bad.length) + '/' + results.length + ' 通过');
  process.exit(bad.length ? 1 : 0);
})();
