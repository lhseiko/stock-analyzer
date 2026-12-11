// scripts/test_r47_page_g2.js — 第 47 条联调守卫：真实加载 stockDecisionG2.js + newStockDecision.js，
// 用最小 DOM/fetch 桩跑一遍决策页渲染，断言「段① 由 G2 接管、景气度不可判不进分母、6 接口全就绪、副标题已删」。
// 零网络、零落盘（fetch 全桩）。
const path = require('path');
const ROOT = path.join(__dirname, '..');

// ---------- 最小 DOM 桩（同第42条守卫口径） ----------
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
panel.appendChild(El('div'));
registry.set('tab-overview', panel);

// ---------- fetch 桩：6 源全成功 + 景气度 NO_SW2_SECTOR + 无快照 ----------
const DEEP = { status: 'done', sections: { conclusion: { overallRating: '低估', fairValueRange: [10, 12], fairValueCenter: 11, currentPrice: 9.5 } } };
const SAME = { judgment: { verdict: '看涨', score: 66, generatedAt: '2026-12-10 15:10' } };
const ANA = { quote: { price: 10.5, name: '圣湘生物' }, fundamental: { score: 72, rating: 'B', overall: '稳健' }, timestamp: '2026-12-10 15:20' };
const PA = { data: { longTerm: { verdict: '上行' } }, shortTerm: { resistances: [] }, singleRange: null };
const IND = { industry: { induName: '医疗器械' }, generatedAt: '2026-12-10 15:30' };
const LTJ = { judgment: { verdict: '看多', generatedAt: '2026-12-10 15:40' } };
const PROS = { ok: null, success: false, error: 'NO_SW2_SECTOR', message: '未解析到申万二级' };

let snapshotPosts = 0;
let snapshotReads = 0;
let regenPosts = 0;
let deepCalls = 0;
function jsonOf(url, method) {
  const u = String(url);
  if (u.includes('/api/decision-snapshot/')) {
    if (method === 'POST') {
      if (u.includes('/regenerate')) { regenPosts += 1; return { success: true, accepted: true }; }
      snapshotPosts += 1;
      return { success: true };
    }
    snapshotReads += 1;
    return { success: true, snapshot: null, stale: true, reasons: ['no-snapshot'] };
  }
  if (u.includes('/api/industry-prosperity/')) return PROS;
  if (u.includes('/api/long-term-judgment/')) return LTJ;
  if (u.includes('/api/deep-analysis/')) { deepCalls += 1; return DEEP; }
  if (u.includes('/api/sameday-judgment/')) return SAME;
  if (u.includes('/api/analysis/')) return ANA;
  if (u.includes('/api/price-action/')) return PA;
  if (u.includes('/api/industry-analysis/')) return IND;
  return null;
}
global.fetch = (url, opts) => new Promise((resolve) => {
  setTimeout(() => {
    const method = (opts && opts.method) || 'GET';
    const j = jsonOf(url, method);
    resolve({ ok: j != null, json: () => Promise.resolve(j) });
  }, 30);
});

// ---------- 载入被测脚本（顺序与 index.html 一致） ----------
require(path.join(ROOT, 'public/js/stockDecisionRules.js'));
require(path.join(ROOT, 'public/js/stockDecisionG2.js'));
require(path.join(ROOT, 'public/js/newStockDecision.js'));

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }

(async () => {
  console.log('\n[场景 决策页 6 源全通 + 景气度不可判]');
  const t0 = Date.now();
  window.renderStockDecision('688289');
  const root = document.getElementById('sdRoot');
  ok(!!root, '决策页根节点已创建');

  // 骨架态（首绘前）：应先出现 6 个接口计数位
  ok(root && /已就绪 0\/6/.test(root.innerHTML), '骨架计数为 n/6（6 源，不再写死 /5）');
  ok(root && /长期判断/.test(root.innerHTML), '骨架含第 6 接口「长期判断」行');

  await new Promise(r => setTimeout(r, 700));
  const html = document.getElementById('sdRoot').innerHTML;
  const firstMs = Date.now() - t0;

  ok(/① 结论/.test(html), '① 结论段已渲染');
  ok(/五标准逐条核对/.test(html), '页面出现 G2「五标准逐条核对」表（已按第50条 S2 移入段②）');
  // [第50条 S3-1] summaryText 行已按用户裁决整行删除 → 由「出现」改为「不出现」
  ok(!/满足买入参考条件/.test(html), 'summaryText 行已删（第50条 S1）');
  ok(/无申万二级归属，不可判/.test(html), '② 行如实写「无申万二级归属，不可判」');
  // [第53条 S3-2] 计分制：① 低估+1 ② 不可判 ③ 72分+1 ④ 长期上行+1 ⑤ 看多+1 = 总分 +4 → 首档「建议买入」
  ok(/建议买入/.test(html) && /sd-v-yes/.test(html), '结论 = 建议买入（总分 +4 落三档首档，tone=yes）');
  // 「可考虑」在段③/④ 标题「可考虑的进场/离场价位」中属合法文案，故只对段① 区间做负断言
  ok(!/可考虑/.test((String(html).split('① 结论：能不能买')[1] || '').split('② 为什么')[0]), '段① 不再出现旧阈值制结论文案「可考虑」');
  ok(!/前置否决/.test(html), '全页不再出现「前置否决」（第53条 16:33:46 删除高估一票否决）');
  ok(!/全部个股通用视图/.test(html), '头部副标题已删除（第47条 S1）');
  ok(!/不含仓位\/止损等操作指令/.test(html), '旧副标题文案不再出现');
  ok(/重新生成/.test(html), '头部有「重新生成」手动重算入口');
  ok(/id="sdRegenLink"/.test(html), '重新生成入口带 id（防连点置忙要用）');
  ok(/首次生成：本次实拉 6 源/.test(html), '数据来源态显示「首次生成」（stale 三态之一：无快照）');
  ok(/sd-snap sd-snap-na/.test(html), '来源态行样式类（sd-snap-na）已挂');
  ok(/判定口径（G2，代码级）/.test(html), 'G2 判定口径长行仍在（第50条 S2 随表移入段②）');
  // [第53条 S3-2] 口径长行改计分制（三档首末档 + 高估记 -1 逐字核，防只改一半）
  ok(/正面 \+1 分、中性 0 分、负面 -1 分/.test(html) && /总分 3~5→建议买入/.test(html) && /-5~-1→不建议买入/.test(html), '口径长行含计分制与三档首末档说明');
  ok(/高估<\/b>只记 -1 分（不再一票否决）/.test(html), '口径长行写明高估只记 -1 分（前置否决表述已清）');
  ok(!/命中 ≥ 3 条/.test(html) && !/阈值 3/.test(html) && !/优质股建议买入/.test(html), '口径长行旧阈值/六档表述已清');
  // [第53条 S3-2] 脚注改得分：+4（② 不可判不进总分）
  ok(/得分 \+4 \/ 5（可判 4\/共 5，1 项不可判）/.test(html), '逐条表脚注：得分 +4 / 5（可判 4/共 5，1 项不可判）');
  ok(!/可买判定未达可买档/.test(html), 'tone=yes（建议买入）时段③ 不出现「未达可买档」提示');
  // [第50条 S3-2] 段① 四行明细删除守卫：只在段① 区间断言（D4 说明见 progress.md）——
  //   「基本面评分 / 现价」在页尾数据来源清单 note 里有合法出现（newStockDecision.js:579），全文负断言会误伤，
  //   故按卡内「施工方按实现选稳的写法」改取段① 区域切片检测。
  const seg1 = (String(html).split('① 结论：能不能买')[1] || '').split('② 为什么')[0];
  ok(seg1.length > 0, '段① 区间切片成功（用于四行明细负断言）');
  ok(!/估值评级/.test(seg1), '段①「估值评级」明细行已删（第50条 S1-3）');
  ok(!/基本面评分/.test(seg1), '段①「基本面评分」明细行已删（第50条 S1-3）');
  ok(!/当日方向/.test(seg1), '段①「当日方向」明细行已删（第50条 S1-3）');
  ok(!/现价/.test(seg1), '段①「现价」明细行已删（第50条 S1-3）');
  // [第50条 S3-3] 段② 标题守卫
  ok(/② 为什么：五标准逐条核对/.test(html), '段② 标题 = ② 为什么：五标准逐条核对（第50条 S2-1）');
  ok(/long-term-judgment/.test(html) && /industry-prosperity/.test(html), '⑤ 来源清单含第 6 源与景气度');
  ok(snapshotReads >= 1, '首屏先读了快照端点（snapshot-first）');
  ok(snapshotPosts >= 1, '6 源齐备后回写了快照');
  ok(firstMs < 3000, '首绘 ' + firstMs + 'ms < 3000ms');

  console.log('\n[场景 手动重算：走 regenerate 202 → 跳过快照重新实拉；连点只受理一次]');
  const before = snapshotReads;
  const regenBefore = regenPosts;
  window.__sdRegen('688289');
  window.__sdRegen('688289'); // 第二次连点应被前端置忙吞掉
  await new Promise(r => setTimeout(r, 900));
  const html2 = document.getElementById('sdRoot').innerHTML;
  ok(snapshotReads === before, 'force 模式未再读快照（本次直接实拉 6 源）');
  ok(regenPosts - regenBefore === 1, '连点两次只发了 1 次 regenerate（实测 ' + (regenPosts - regenBefore) + ' 次）');
  ok(/五标准逐条核对/.test(html2), '重算后页面仍由 G2 渲染');
  ok(/手动重算中：已跳过快照/.test(html2) || /首次生成：本次实拉 6 源/.test(html2), '重算后来源态文案已切到「手动重算/首次生成」，不再停留在读取中');

  const bad = results.filter(r => !r.pass);
  console.log('\n结果：' + (results.length - bad.length) + '/' + results.length + ' 通过');
  process.exit(bad.length ? 1 : 0);
})();
