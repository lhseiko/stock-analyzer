/**
 * 宽基 ETF 因子卡「布局隔离」回归（零网络、零浏览器）
 * -----------------------------------------------------------------------
 * 运行： node scripts/test_etf_card_layout.js
 *
 * 背景（20261023b）：20261023a 曾把 ETF 因子卡做成整行宽 + 卡内三页签（个股/ETF 表内嵌），
 * 用户 2026-10-23 截图报障「卡片的布局全部乱了」，要求把口径解释、ETF 数量统计、个股统计
 * 移到**卡片之外**（独立「宽基ETF申赎」页签），卡片只保留一条摘要 + 明细入口。
 *
 * 本文件守住：
 *   [A] etfFlow 卡与其它因子卡完全同构：无 tp-comp-wide、无卡内页签、10 张卡等宽入网格
 *   [B] 卡片 detail 只说一句短摘要（不含长口径「口径：Δ份额…」）
 *   [C] 卡片带「查看宽基ETF明细 →」入口（data-action="open-etf-page"），点击**新标签**打开独立页
 *       （20261025p 改版：首页不再有 ETF 内嵌页签，明细迁至 /etf-flow.html）
 *   [D] 独立页 /etf-flow.html（etfFlowPage.js）仍是完整明细：概览 / 家族 / ETF 表 / 逐股 / 口径说明
 *   [E] 源码守卫：window.open('/etf-flow.html')；CSS 有 .tp-comp-more、无 .tp-comp-wide / .etf-inline-*
 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓', msg); }
  else { fail++; console.log('  ✗', msg); }
}
function count(hay, needle) { return (hay.split(needle).length - 1); }

// ---------------- 最小 DOM 桩 ----------------
const elMap = {};
function mkCL() {
  const s = new Set();
  return { add(...c){c.forEach(x=>s.add(x));}, remove(...c){c.forEach(x=>s.delete(x));}, contains(c){return s.has(c);},
    toggle(c,o){ if(o===undefined){s.has(c)?s.delete(c):s.add(c);} else if(o)s.add(c); else s.delete(c);} };
}
function makeEl(id) {
  return { id, textContent:'', innerHTML:'', style:{}, offsetWidth:100, classList:mkCL(),
    querySelectorAll:()=>[], querySelector:()=>null, addEventListener(){} };
}
global.document = {
  getElementById:(id)=>(elMap[id]!==undefined?elMap[id]:null), querySelectorAll:()=>[], querySelector:()=>null,
  addEventListener:()=>{}, createElement:()=>makeEl('tmp'), body:{classList:mkCL(),appendChild(){}}, documentElement:{classList:mkCL()},
};
global.window = global; global.window.addEventListener = ()=>{}; global.window.requestAnimationFrame = (fn)=>setTimeout(fn,0);
global.location = { href:'http://127.0.0.1:3005/', search:'', pathname:'/', hash:'' };
global.localStorage = { _d:{}, getItem(k){return this._d[k]===undefined?null:this._d[k];}, setItem(k,v){this._d[k]=String(v);}, removeItem(k){delete this._d[k];} };
global.CustomEvent = class { constructor(t,o){this.type=t;this.detail=o&&o.detail;} };
global.Event = class { constructor(t){this.type=t;} };
global.fetch = async ()=>({ ok:true, json:async()=>({}) });
global.Storage = { getWatchlist:()=>[], addToHistory(){}, initWatchlist:async()=>{}, getGroups:()=>[] };
global.DocStore = { setStock(){}, onTabSwitch(){} };
global.DeepCharts = { disposeAll(){} };
global.Notes = undefined;
global.echarts = { init:()=>({setOption(){},dispose(){},on(){},getZr:()=>({on(){},off(){}})}), registerTheme(){} };

const src = fs.readFileSync(path.join(__dirname,'..','public','js','app.js'),'utf8');
const css = fs.readFileSync(path.join(__dirname,'..','public','css','style.css'),'utf8');
const App = new Function(`${src}; return App;`)();

// ---------------- 夹具 ----------------
const LONG_DETAIL = '宽基 ETF（沪深300、上证50、中证500、中证1000、科创50，有效 34 只）份额较上一收盘 20261022 合计增加 → 折算净申购 310.36 亿（盘中读数（收盘后定稿））。口径：Δ份额 ÷ 最小申赎单位 = 篮数，再乘每篮成分股数得逐股理论增减量；份额本身是「净」概念，无法拆出申购总量与赎回总量。';
const FACTORS = [
  { key:'volumePrice', name:'量能活跃与量价配合', weight:22, score:0.5, value:'v1', detail:'d1' },
  { key:'breadthExtreme', name:'市场宽度与极端情绪', weight:13, score:0.2, value:'v2', detail:'d2' },
  { key:'indexMomentum', name:'大盘近期涨跌势头', weight:9, score:0.1, value:'v3', detail:'d3' },
  { key:'margin', name:'融资余额（杠杆资金）', weight:9, score:0.1, value:'v4', detail:'d4' },
  { key:'mainCapital', name:'主力资金流向', weight:9, score:-0.2, value:'v5', detail:'d5' },
  { key:'discussionHeat', name:'股吧讨论热度', weight:9, score:0.3, value:'v6', detail:'d6' },
  { key:'riskAversion', name:'避险情绪', weight:9, score:0, value:'v7', detail:'d7' },
  { key:'etfFlow', name:'宽基ETF申购赎回（增量资金）', weight:10, score:1,
    value:'净申购 310.36 亿 · 14 只净申购 / 2 只净赎回', detail:LONG_DETAIL, degraded:false },
  { key:'domesticMacro', name:'国内宏观数据情绪', weight:0, score:0, value:'休眠', detail:'d9' },
  { key:'usMacro', name:'美国宏观事件情绪', weight:3.2, score:0, value:'中性', detail:'d10' },
];
const DATA = { totalScore:0.5, tendency:'偏多', tendencyKey:'bull', volumeState:'放量', coreDriver:'x', advice:'y',
  riskTip:'z', source:'src', baselineDate:'20261023', factors:FACTORS };

// ============================================================================
// [A]/[B]/[C] 因子网格里的 etfFlow 卡
// ============================================================================
console.log('\n[A] etfFlow 卡与其它因子卡同构（不再整行宽 / 不再卡内页签）');
elMap.homeSentimentPanel = makeEl('homeSentimentPanel');
elMap.homeSentimentBody = makeEl('homeSentimentBody');
elMap.homeSentimentUpdated = makeEl('homeSentimentUpdated');
App._emoData = null; App._emoTab = 'factors'; App._etfFlowLoading = true; // 阻止自动取数
App._renderEmotionPanel(DATA);
const html = elMap.homeSentimentBody.innerHTML;

ok(!html.includes('tp-comp-wide'), '卡片不再带 tp-comp-wide（不再整行跨列）');
ok(!html.includes('data-action="etf-inline-tab"'), '不再有卡内页签 etf-inline-tab');
ok(count(html, '<div class="tp-comp"') + count(html, '<div class="tp-comp tp-comp-degraded"') === 10,
  `10 个因子全部是普通网格卡（实际 ${count(html, '<div class="tp-comp"') + count(html, '<div class="tp-comp tp-comp-degraded"')}）`);
ok(html.includes('data-action="open-etf-page"'), 'etfFlow 卡带「查看宽基ETF明细」入口');
ok(count(html, 'data-action="open-etf-page"') === 1, '明细入口只有 1 个（仅 etfFlow 卡）');
ok(html.includes('净申购 310.36 亿 · 14 只净申购 / 2 只净赎回'), '卡片保留核心数值 f.value');

console.log('\n[B] 卡片 detail 只留短摘要（长口径移出）');
ok(!html.includes('口径：Δ份额'), '卡片不再出现长口径「口径：Δ份额…」');
ok(!html.includes('无法拆出申购总量与赎回总量'), '卡片不再出现长口径尾巴');
ok(html.includes('见独立页'), '卡片短摘要指向独立页（点下方按钮新标签打开）');
ok(html.includes('折算净申赎额'), '短摘要含「折算净申赎额」');

console.log('\n[C] 首页不再有 ETF 内嵌页签（20261025p：明细迁独立页）');
ok(!html.includes('data-tab="etf"'), '首页面板不再有 data-tab="etf" 页签');

// ============================================================================
// [D] 独立页 /etf-flow.html（etfFlowPage.js）仍是完整明细
// ============================================================================
console.log('\n[D] 独立页 /etf-flow.html：概览 / ETF 表 / 逐股 / 口径说明');
const pageSrc = fs.readFileSync(path.join(__dirname,'..','public','js','etfFlowPage.js'),'utf8');
ok(pageSrc.includes('各宽基 ETF 申赎'), '含 ETF 明细表标题');
ok(pageSrc.includes('被申购') && pageSrc.includes('被赎回'), '含逐股被申购/被赎回');
ok(pageSrc.includes('怎么算的'), '含口径解释「怎么算的」');
ok(pageSrc.includes('/api/etf-flow'), '独立页自行拉取 /api/etf-flow 数据');
// 20261116f：累计表新增「累计净申赎」列（= 累计被申购 + 累计被赎回，cumSell 存负数），并带升降序
ok(pageSrc.includes('累计净申赎'), '累计表含「累计净申赎」列');
ok(pageSrc.includes("_sortBtn('cumNet'"), '累计净申赎列带 ▲▼ 排序按钮');
ok(pageSrc.includes('_cumNet') && pageSrc.includes('_fmtNegQty'), '净额按带符号相加、负数走单减号格式化（防双减号）');
// 2026 11-18 任务卡 #023：「买/卖天数」原位替换为「净申赎占比」（累计净申赎 ÷ 流通股，腾讯字段72）
ok(pageSrc.includes('净申赎占比') && !pageSrc.includes('<th class="num">买/卖天数</th>'), '累计表末列改为「净申赎占比」、旧买/卖天数列已移除');
ok(pageSrc.includes("_sortBtn('netRatio'") && pageSrc.includes('floatShares'), '净申赎占比列带 ▲▼ 排序、分母取 floatShares');

// ============================================================================
// [E] 源码守卫
// ============================================================================
console.log('\n[E] 源码守卫');
ok(src.includes('data-action="open-etf-page"'), 'app.js：卡片明细入口 data-action="open-etf-page"');
ok(src.includes("window.open('/etf-flow.html'"), 'app.js：点击入口新标签打开 /etf-flow.html');
ok(src.includes('openEtf'), 'app.js：open-etf-page 点击处理器存在');
ok(!src.includes('_renderEtfFactorCard'), 'app.js：已删除卡内页签渲染器（无死逻辑）');
ok(!src.includes('_etfInlineTab'), 'app.js：已删除 _etfInlineTab 状态');
ok(css.includes('.tp-comp-more'), 'CSS：新增 .tp-comp-more 明细入口样式');
ok(!css.includes('.tp-comp-wide'), 'CSS：已删除 .tp-comp-wide');
ok(!css.includes('.etf-inline-tab'), 'CSS：已删除 .etf-inline-tab');
ok(src.includes("if (f.key === 'etfFlow')")
  && src.includes("f.key === 'etfFlow'\n          ? '份额较上一收盘增加"), 'app.js：etfFlow 走短摘要分支');

// ============================================================================
// [F] 运行时渲染守卫：降级态两卡不得整块消失（20261214 第60条）
// ---------------------------------------------------------------------------
// 复发的根因就是这个文件原先把 [D] 只做成 pageSrc.includes() 字符串检查，运行时零覆盖。
// 这里真加载 etfFlowPage.js、真调 render()，断言「画出来了」+「没画数字」。
// ============================================================================
console.log('\n[F] 降级态运行时渲染：家族卡与逐股卡都不许消失');
{
  elMap.efBody = makeEl('efBody');
  elMap.efRefresh = makeEl('efRefresh');
  global.fetch = () => new Promise(() => {});   // 挂住 load(false)，只测 render
  new Function(pageSrc)();
  const page = global.EtfFlowPage;
  ok(!!(page && typeof page.render === 'function'), 'F0 独立页暴露 render 入口（可运行时断言）');
  if (page) {
    const GROUPS5 = [
      { key:'csi300', label:'沪深300' }, { key:'sse50', label:'上证50' }, { key:'csi500', label:'中证500' },
      { key:'csi1000', label:'中证1000' }, { key:'star50', label:'科创50' },
    ].map(g => ({ ...g, netAmount:null, buyAmount:null, sellAmount:null, etfCount:0, cumUnavailable:true }));
    const DEG = {
      ok:false, date:'20261210', baseDate:'20261209', settled:true, baselineOnly:true,
      reason:'份额披露未跨日：本期与基期快照拿到的都是 20261210 收盘份额，净申赎无法计算。',
      factor:{ etfFlowStatus:{ degradedReason:'overlap', snapshotDate:'20261210', savedAt:'2026-12-10T15:10:00+08:00' } },
      summary:{ totalNet:null, pricedCount:0, ledgerDays:31, ledgerDate:'20261211', groups:GROUPS5, etfCount:1, stockCount:1 },
      etfs:[{ code:'510300', name:'华泰柏瑞沪深300ETF', group:'csi300', groupLabel:'沪深300', unit:900000, nav:4.1, shares:1e10, dShares:null, baskets:null, netAmount:null, note:'' }],
      stocks:[{ code:'600519', name:'贵州茅台', groups:[], groupLabel:'', dayBuy:null, daySell:null, cumBuy:4782600, cumSell:-1126900, buyDays:16, sellDays:16, floatShares:1.2e9 }],
    };
    page.render(DEG);
    const degHtml = elMap.efBody.innerHTML;
    ok(!degHtml.includes('数据不可用'), 'F1 降级态不再整页判死（不出「数据不可用」）');
    ok(count(degHtml, 'etf-group ') >= 5 || count(degHtml, 'class="etf-group ') >= 5, `F2 家族卡 5 个都画出来（实际 ${count(degHtml, 'class="etf-group ')}）`);
    ok(count(degHtml, '当日净申赎不可算') >= 5, 'F3 家族卡逐张写「当日净申赎不可算」');
    ok(degHtml.includes('份额披露未跨日'), 'F4 逐股卡写明降级原因');
    ok(degHtml.includes('贵州茅台'), 'F5 逐股累计表照常画出（台账数据不透出＝本 bug）');
    ok(degHtml.includes('累计被申购'), 'F6 累计列标题仍在');
    ok(count(degHtml, '被买入最多') === 0, 'F7 降级态不出「被买入最多」榜（当日不可算）');
    ok(!/净申购\s*<?b?>?\s*[\d.]+\s*亿/.test(degHtml) && !/合计\s*净(申购|赎回)/.test(degHtml), 'F8 反面：降级态不出现「净申购/净赎回 x 亿」金额（份额「亿份」不算金额）');
    ok(!degHtml.includes('净申购 '), 'F9 反面：降级态不把 null 写成「净申购 x」（红线）');

    // 实机形态：降级态 factor 被「上次成功因子兜底」覆盖 → statusMeta.degradedReason 变 null、ok 仍是 true，
    // 只有 baselineOnly 与 detail/reason 是真的（2026-12-14 11:5x 实机抓到的真实形状，必须防回归）
    const DEGFALL = JSON.parse(JSON.stringify(DEG));
    DEGFALL.ok = true; DEGFALL.fallback = true;
    DEGFALL.factor.etfFlowStatus = { dataDate:'20261211', snapshotDate:'20261211', savedAt:'2026-12-11T14:33:25.769Z', degradedReason:null };
    page.render(DEGFALL);
    const fallHtml = elMap.efBody.innerHTML;
    ok(!fallHtml.includes('数据不可用'), 'F13 实机形态（statusMeta 丢 degradedReason）整页仍不判死');
    ok(count(fallHtml, '当日净申赎不可算') >= 5, 'F14 实机形态家族卡仍 5 张占位');
    ok(fallHtml.includes('份额披露未跨日'), 'F15 实机形态靠 reason 关键字仍写明原因');
    ok(fallHtml.includes('贵州茅台'), 'F16 实机形态累计表仍画出');

    // 正常态回归：同一渲染器、有数字时要照旧出榜出金额
    const OKP = JSON.parse(JSON.stringify(DEG));
    OKP.ok = true; OKP.baselineOnly = false;
    OKP.factor.etfFlowStatus = { degradedReason:null };
    OKP.summary.totalNet = 3.1e10; OKP.summary.groups[0].netAmount = 3.1e10; OKP.summary.groups[0].etfCount = 1;
    OKP.summary.groups[0].cumUnavailable = false;
    OKP.summary.groups = [OKP.summary.groups[0]];   // 正常态只渲染当日真出现的家族（与后端 groupAgg 一致）
    OKP.etfs[0].netAmount = 3.1e10; OKP.etfs[0].dShares = 900000 * 2;
    OKP.stocks[0].dayBuy = 2000; OKP.stocks[0].daySell = 0;
    page.render(OKP);
    const okHtml = elMap.efBody.innerHTML;
    ok(okHtml.includes('被买入最多'), 'F10 正常态仍出「被买入最多」榜（未改坏主线）');
    ok(okHtml.includes('亿'), 'F11 正常态正常显示金额');
    ok(!okHtml.includes('当日净申赎不可算'), 'F12 正常态不出「不可算」占位');
  }
}

// ============================================================================
console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail === 0 ? 0 : 1);
