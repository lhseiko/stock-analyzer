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
  // [第70条 D1 偏离披露] 本行原断言「force 模式未再读快照」（快照读数不变）。
  //   第70条 B4（必做，Trae-C1 硬要求）钉死：force 跳过快照实拉 6 源后，**必须补一次轻读**只取 .feed
  //   （忽略其 snapshot / autoRefresh、不触发重算），否则点「手动重算」后供料值会当场消失。
  //   故断言改为「补读恰好 1 次」——仍是精确计数，强度不降；不读 snapshot 字段这一点由
  //   scripts/test_decision_feed.js G14 另做源码断言。
  ok(snapshotReads === before + 1, 'force 模式补读恰好 1 次快照（第70条 B4：只为取 feed，实测 +' + (snapshotReads - before) + '）');
  ok(regenPosts - regenBefore === 1, '连点两次只发了 1 次 regenerate（实测 ' + (regenPosts - regenBefore) + ' 次）');
  ok(/五标准逐条核对/.test(html2), '重算后页面仍由 G2 渲染');
  ok(/手动重算中：已跳过快照/.test(html2) || /首次生成：本次实拉 6 源/.test(html2), '重算后来源态文案已切到「手动重算/首次生成」，不再停留在读取中');

  // ---------------------------------------------------------------------------------
  // [第69条 S7-3] 展示断言：6 折叠默认全收起 / 标题行四要素 / 供料文案 / 默认态无框架词
  //   为什么钉在这里：本条唯一的用户可见目标是「长解释默认隐藏、标题行只留结论」，
  //   纯函数层测不到，必须在真实渲染出的 html 上核。
  console.log('\n[A10 折叠展示（第69条）]');
  const folds = html.match(/<details class="sd-g2-fold[^>]*>/g) || [];
  ok(folds.length === 6, '6 个折叠块（五标准 5 + ⑥参考锚点 1，实测 ' + folds.length + '）');
  ok(!/<details[^>]*\sopen[\s>]/.test(html), '全部默认收起（无任何 details 带 open 属性）');
  ok((html.match(/<summary class="sd-g2-sum">/g) || []).length === 6, '6 个折叠都有标题行 summary');
  ok(/可判 1\/1 点/.test(html), '标题行含「可判 X/Y 点」（Y 取计分点数，不是全部考察点数）');
  ok(/<span class="sd-g2-pt">\+1<\/span>|<span class="sd-g2-pt">-1<\/span>|<span class="sd-g2-pt">0<\/span>|<span class="sd-g2-pt">不可判<\/span>/.test(html),
    '标题行含项分（+1 / -1 / 0 / 不可判 四态之一）');
  ok(/等外部供料，未取到/.test(html), '供料点显式写「等外部供料，未取到」（不写 0、不估算）');
  const summaries = (html.match(/<summary class="sd-g2-sum">[\s\S]*?<\/summary>/g) || []).join('');
  ok(summaries.length > 0 && !/渗透率|护城河|商业模式|资本开支/.test(summaries),
    '折叠默认态（标题行）不含方法论框架词：渗透率 / 护城河 / 商业模式 / 资本开支');
  ok(!/<div class="sd-g2-row">[\s\S]{0,80}(低廉|深度分析页)/.test(html), '标题行不塞长解释（80 字内无额外长句）');
  ok(/sd-g2-meth/.test(html) && /判定口径（G2，代码级）/.test(html), '段② 口径长行仍在，且已收进默认收起的 sd-g2-meth 折叠');
  ok(/口径 20261215-d/.test(html), '页面脚注带口径角标「口径 20261215-d」');

  console.log('\n[A11 ⑥ 参考锚点块（AC6）]');
  ok(/sd-g2-anchor/.test(html), '段③ 内有 ⑥ 参考锚点折叠块');
  ok(/技术止损位/.test(html) && (/¥/.test(html) || /未取到关键支撑位/.test(html)), '技术止损位有值或如实写未取到');
  ok(/需手工填写（未配置）/.test(html), '仓位上限写「需手工填写（未配置）」，不推算');
  ok((html.match(/□ /g) || []).length === 6, '逻辑止损清单 6 条静态「□」文本');
  ok(!/<input/i.test(html), '逻辑止损不渲染任何 input（物理上无法联动）');
  ok(!/逻辑止损已触发/.test(html), '不实现「逻辑止损已触发」灰字提示（11-拍板 §三 第 3 项）');
  ok(/不打分、不进总分/.test(html), '锚点块明写「不打分、不进总分」');
  const bad = results.filter(r => !r.pass);
  console.log('\n结果：' + (results.length - bad.length) + '/' + results.length + ' 通过');
  process.exit(bad.length ? 1 : 0);
})();
