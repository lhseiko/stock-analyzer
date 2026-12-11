// scripts/test_r50_page_g2_moved.js — 第 50 条守卫：段①/段② 内容换位后的两条兜底路径
//   A5 G1 降级（G2 未加载）：段② 回退四维理由四行、段① 仍有 verdict + G1 汇总规则行、段① 无四行明细
//   A6 前置否决（G2 生效 + 估值高估）：段① verdict=不建议、段② 表脚注显示前置否决行、段① 无统计行与口径行
// 零网络、零落盘（fetch 全桩）。由 A5 的「临时脚本」收编而来（第 50 条 progress.md A5 记）。
const path = require('path');
const ROOT = path.join(__dirname, '..');

// ---------- 最小 DOM 桩（同第47条守卫口径） ----------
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

function freshPanel() {
  const panel = El('div'); panel.id = 'tab-overview';
  panel.appendChild(El('div'));
  registry.set('tab-overview', panel);
  registry.delete('sdRoot');
}

// ---------- fetch 桩：6 源；估值评级可切（低估 / 高估） ----------
let RATING = '低估';
function jsonOf(url, method) {
  const u = String(url);
  if (u.includes('/api/decision-snapshot/')) {
    if (method === 'POST') return { success: true };
    return { success: true, snapshot: null, stale: true, reasons: ['no-snapshot'] };
  }
  if (u.includes('/api/industry-prosperity/')) return { ok: null, success: false, error: 'NO_SW2_SECTOR', message: '未解析到申万二级' };
  if (u.includes('/api/long-term-judgment/')) return { judgment: { verdict: '看多', generatedAt: '2026-12-10 15:40' } };
  if (u.includes('/api/deep-analysis/')) return { status: 'done', sections: { conclusion: { overallRating: RATING, fairValueRange: [10, 12], fairValueCenter: 11, currentPrice: 13 } } };
  if (u.includes('/api/sameday-judgment/')) return { judgment: { verdict: '看涨', score: 66, generatedAt: '2026-12-10 15:10' } };
  if (u.includes('/api/analysis/')) return { quote: { price: 10.5, name: '圣湘生物' }, fundamental: { score: 72, rating: 'B', overall: '稳健' }, timestamp: '2026-12-10 15:20' };
  if (u.includes('/api/price-action/')) return { data: { longTerm: { verdict: '上行' } }, shortTerm: { resistances: [] }, singleRange: null };
  if (u.includes('/api/industry-analysis/')) return { industry: { induName: '医疗器械' }, generatedAt: '2026-12-10 15:30' };
  return null;
}
global.fetch = (url, opts) => new Promise((resolve) => {
  setTimeout(() => {
    const method = (opts && opts.method) || 'GET';
    const j = jsonOf(url, method);
    resolve({ ok: j != null, json: () => Promise.resolve(j) });
  }, 20);
});

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }
const wait = (ms) => new Promise(r => setTimeout(r, ms));
function seg(html, no) {
  // 取段① / 段② 文本区间（用于区域断言，避免全文误伤）
  const after = String(html).split(no)[1] || '';
  return after.split(/<section class="sd-sec">|<h3 class="sd-h">[③②]/)[0];
}

// ---------- 载入被测脚本：不加载 stockDecisionG2.js → G1 降级路径 ----------
require(path.join(ROOT, 'public/js/stockDecisionRules.js'));
require(path.join(ROOT, 'public/js/newStockDecision.js'));

(async () => {
  console.log('\n[A5 场景 G1 降级路径（G2 未加载）]');
  freshPanel();
  window.renderStockDecision('688289');
  await wait(700);
  const htmlG1 = document.getElementById('sdRoot').innerHTML;
  ok(/① 结论：能不能买/.test(htmlG1), '段① 已渲染');
  ok(/可考虑/.test(htmlG1), '段① verdict 仍在（G1：低估 + 非看跌 + 72 分 → 可考虑）');
  ok(/汇总规则（G1，代码级）/.test(htmlG1), '段① 保留 G1 汇总规则行（卡 S1-3 括注）');
  const seg1G1 = seg(htmlG1, '① 结论：能不能买');
  // [第50条 D6] G1 汇总规则行正文自带「当日方向非看跌」字样，属合法文本 → G1 路径只对另三个标签做负断言
  ok(!/估值评级/.test(seg1G1) && !/基本面评分/.test(seg1G1) && !/现价/.test(seg1G1),
    'G1 降级时段① 四行明细已删（估值评级/基本面评分/现价；「当日方向」在 G1 规则行正文属合法出现，D6）');
  ok(/② 为什么：四维理由（G2 未加载降级）/.test(htmlG1), '段② 回退标题 = ② 为什么：四维理由（G2 未加载降级）');
  ok(/行业/.test(htmlG1) && /基本面/.test(htmlG1) && /股价/.test(htmlG1) && /估值/.test(htmlG1), '段② 回退渲染四维理由四行');
  ok(!/五标准逐条核对/.test(htmlG1), 'G1 降级时不出现五标准表（无 G2）');

  console.log('\n[A6 场景 高估（第53条：不再前置否决，只记 -1 分参与总分）]');
  RATING = '高估';
  require(path.join(ROOT, 'public/js/stockDecisionG2.js'));
  window.__sdRegen('688289');
  await wait(900);
  const htmlG2 = document.getElementById('sdRoot').innerHTML;
  ok(/① 结论：能不能买/.test(htmlG2), '段① 已渲染（G2 路径）');
  // [第53条 S3-3] 高估 = ① 记 -1 分，其余四项全正面（② 不可判不进总分）→ 总分 +2 → 中档「审慎买入」
  ok(/审慎买入/.test(htmlG2) && /sd-v-watch/.test(htmlG2), '高估场景结论 = 审慎买入（总分 +2 落三档中档，tone=watch）');
  ok(!/前置否决/.test(htmlG2), '全页不再出现「前置否决」（第53条 16:33:46 删除一票否决）');
  const seg1G2 = seg(htmlG2, '① 结论：能不能买');
  ok(!/估值评级/.test(seg1G2) && !/基本面评分/.test(seg1G2), 'G2 路径段① 四行明细已删');
  ok(!/满足买入参考条件/.test(seg1G2), 'G2 路径段① 无 summaryText 统计行（第50条 S1-1）');
  ok(!/sd-g2-meta/.test(seg1G2), 'G2 路径段① 无口径行（第50条 S1-1）');
  ok(/② 为什么：五标准逐条核对/.test(htmlG2), '段② 标题 = ② 为什么：五标准逐条核对');
  // 表脚注：① 高估 -1 + ③ +1 + ④ +1 + ⑤ +1 = +2，四项可判（② 不可判）
  ok(/得分 \+2 \/ 5（可判 4\/共 5，1 项不可判）/.test(htmlG2), '段② 表脚注按总分记「得分 +2 / 5（可判 4/共 5，1 项不可判）」');
  ok(/判定口径（G2，代码级）/.test(htmlG2), '判定口径长行随表在段②');
  ok(!/② 为什么：四维理由/.test(htmlG2), 'G2 生效时不再渲染四维理由标题');

  const bad = results.filter(r => !r.pass);
  console.log('\n结果：' + (results.length - bad.length) + '/' + results.length + ' 通过');
  process.exit(bad.length ? 1 : 0);
})();
