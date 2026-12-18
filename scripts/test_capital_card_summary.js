/**
 * scripts/test_capital_card_summary.js —— 资金量能页「整页总结」守卫（第 66 条）
 *   node scripts/test_capital_card_summary.js
 * 全程不调用真实 LLM：只测纯函数、提示词纪律、路由/前端接线与版本锚点。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const M = require('../lib/ai/capitalCardSummary');

let pass = 0;
const fail = [];
function check(name, fn) {
  try { fn(); pass++; } catch (e) { fail.push(`✗ ${name}\n    ${e.message}`); }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const CARDS = [
  { label: '今日量价', raw: '缩量上涨', weight: 3, points: 0, display: '0', counted: true, missing: false, note: '' },
  { label: '短期主力', raw: '-0.02亿 (0.11%)', weight: 3, points: 0, display: '0', counted: true, missing: false, note: '' },
  { label: '中期主力', raw: '-3.97亿 (1.19%)', weight: 2, points: -2, display: '-2', counted: true, missing: false, note: '' },
  { label: 'MFI', raw: '中性 50', weight: 0, points: 0, display: '不计分', counted: false, missing: false, note: '阈值说明' },
];
const CTX = {
  symbol: '601318', name: '中国平安', label: '资金面中性偏空',
  finalRank: 1, scoreRank: 3, rankDropped: 2, netRate: -0.2, avail: 15,
  evidence: '净率 -0.2（可计 15/15 分权重）→ 计分档 3',
  constraint: '命中「无」→ 折损 0', stageConclusion: '结论档 1',
  vetoHits: [], gateNote: '闸门未生效', flowSourceLabel: '资金流为新浪四档', extraNotes: [],
};

// ---------------- S1 两阶段提示词纪律 ----------------
const P1 = M.STAGE1_SYSTEM_PROMPT;
const P2 = M.STAGE2_SYSTEM_PROMPT;
check('S1 阶段一要求逐卡一句话', () => assert(P1.includes('逐张') && P1.includes('一句话'), '阶段一不是逐卡一句话'));
check('S1 阶段一必须输出 JSON 数组', () => assert(P1.includes('JSON 数组') && P1.includes('"label"'), '阶段一缺 JSON 契约'));
check('S1 阶段一禁买卖/禁预测', () => assert(P1.includes('不预测股价') && P1.includes('不给买卖建议'), '阶段一缺禁令'));
check('S1 阶段一缺数据写暂无数据', () => assert(P1.includes('暂无数据'), '阶段一缺缺数据口径'));
check('S1 阶段二限长 150~280 字', () => assert(P2.includes('150~280'), '阶段二没限长'));
check('S1 阶段二固定四段顺序', () => assert(P2.includes('一句结论') && P2.includes('数值依据') && P2.includes('矛盾或风险') && P2.includes('大白话'), '阶段二结构不全'));
check('S1 阶段二禁逐条复述', () => assert(P2.includes('不要') && P2.includes('逐条'), '阶段二缺去重约束'));
check('S1 阶段二档位不得改写', () => assert(P2.includes('档位必须与上下文一致') && P2.includes('不得改写'), '阶段二可能改写档位'));
check('S1 阶段二禁买卖/禁预测幅度', () => assert(P2.includes('不得给买卖指令') && P2.includes('不得预测具体涨跌幅度'), '阶段二缺禁令'));

// ---------------- S2 阶段二只吃单卡总结，不回喂原始数字表 ----------------
check('S2 阶段二输入不含 weight/points 原始字段', () => {
  const msgs = M._buildStage2Messages([{ label: '今日量价', summary: '缩量上涨，上攻无量' }], CTX);
  const body = msgs[1].content;
  assert(!/"weight"/.test(body), '阶段二仍带 weight');
  assert(!/"points"/.test(body), '阶段二仍带 points');
  assert(body.includes('缩量上涨，上攻无量'), '阶段二没吃单卡总结');
});
check('S2 阶段二带页面上下文（档位/净率/三段账）', () => {
  const body = M._buildStage2Messages([{ label: 'x', summary: 'y' }], CTX)[1].content;
  assert(body.includes('601318') && body.includes('资金面中性偏空') && body.includes('净率'), '上下文缺失');
  assert(body.includes('证据') && body.includes('前置约束') && body.includes('结论'), '三段账缺失');
});
check('S2 阶段一吃的是卡片原始字段', () => {
  const body = M._buildStage1Messages(CARDS)[0 + 1].content;
  assert(body.includes('"weight"') && body.includes('"points"') && body.includes('缩量上涨'), '阶段一没拿原始卡片');
});

// ---------------- S3 阶段一解析容错 ----------------
check('S3 标准 JSON 数组解析', () => {
  const raw = JSON.stringify([{ label: '今日量价', summary: '缩量上涨，量能不确认' }, { label: '中期主力', summary: '20 日净流出 3.97 亿' }]);
  const out = M._parseCardSummaries(raw, CARDS);
  assert(out.length === CARDS.length, '条数与卡片数不一致');
  assert(out[0].summary.includes('缩量上涨'), '首卡解读丢失');
  assert(out[3].summary === '暂无单卡解读', '漏卡未补占位');
});
check('S3 模型改名/漏项时按输入顺序对齐', () => {
  const raw = JSON.stringify([{ label: '中期主力', summary: '净流出' }]);
  const out = M._parseCardSummaries(raw, CARDS);
  assert(out[2].summary === '净流出', '按名对不上');
  assert(out[0].summary === '暂无单卡解读', '未补占位');
});
check('S3 非 JSON 时按行兜底', () => {
  const raw = '今日量价：缩量上涨\n中期主力：净流出 3.97 亿';
  const out = M._parseCardSummaries(raw, CARDS);
  assert(out[0].summary.includes('缩量上涨'), '行兜底失败');
});
check('S3 空输入不抛错', () => {
  const out = M._parseCardSummaries('', CARDS);
  assert(Array.isArray(out) && out.length === CARDS.length, '空输入未返回占位');
});

// ---------------- S4 输出清洗 ----------------
check('S4 去 Markdown 井号与加粗', () => {
  const s = M._cleanSummary('## 标题\n**重点**：缩量上涨', 200);
  assert(!s.includes('#') && !s.includes('**'), 'Markdown 未清');
});
check('S4 去「总结：」前缀', () => {
  assert(!M._cleanSummary('总结：资金面中性偏空', 200).startsWith('总结'), '前缀未去');
});
check('S4 超长按句截断', () => {
  const long = '缩量上涨说明买盘不足。'.repeat(200);
  const s = M._cleanSummary(long, 200);
  assert(s.length <= 201 && s.endsWith('…'), '未按上限截断');
});

// ---------------- S5 原料门控 ----------------
check('S5 少于 3 张卡判无内容', () => assert(!M._hasSubstance(CARDS.slice(0, 2)), '2 张卡被误判为有内容'));
check('S5 4 张卡判有内容', () => assert(M._hasSubstance(CARDS), '4 张卡被误判为空'));
check('S5 卡片规范化过滤空 label', () => {
  const out = M._normalizeCards([{ label: '' }, { label: '今日量价', raw: '缩量上涨' }]);
  assert(out.length === 1 && out[0].label === '今日量价', '规范化未过滤空标签');
});
check('S5 卡片数封顶 20', () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ label: 'C' + i }));
  assert(M._normalizeCards(many).length === 20, '未封顶');
});
check('S5 上下文数值非数则置 null（不写 NaN）', () => {
  const c = M._normalizeContext({ finalRank: 'x', netRate: NaN, avail: 15 });
  assert(c.finalRank === null && c.netRate === null && c.avail === 15, '非法数值未归 null');
});

// ---------------- S6 缓存键 ----------------
check('S6 卡片变化 → 哈希变化', () => {
  const a = M._hashOf({ cards: CARDS, ctx: CTX });
  const b = M._hashOf({ cards: CARDS.map(c => c.label === '中期主力' ? { ...c, raw: '-9.9亿' } : c), ctx: CTX });
  assert(a !== b, '卡片变了哈希没变');
});
check('S6 缓存文件名按裸 6 位码', () => {
  assert(/601318_capital_card_summary\.json$/.test(M._cacheFile('sh601318')), '文件名不对');
});
check('S6 提示词版本号存在且为 c 版', () => assert(/20261214c/.test(M.CAPITAL_CARD_SUMMARY_VERSION), '版本号不对'));

// ---------------- S7 路由与前端接线 ----------------
const routes = read('routes/aiRoutes.js');
check('S7 POST/GET 路由已注册', () => assert(
  routes.includes("router.post('/api/ai/capital-card-summary'") && routes.includes("router.get('/api/ai/capital-card-summary/:symbol'"),
  '路由缺失'));
check('S7 GET 只读缓存不生成', () => {
  const seg = routes.slice(routes.indexOf("router.get('/api/ai/capital-card-summary/:symbol'"));
  assert(seg.includes('readCapitalCardSummaryCache') && !seg.slice(0, 400).includes('analyzeCapitalCardSummary('), 'GET 里在生成');
});

const app = read('public/js/app.js');
check('S7 前端三态齐全', () => assert(
  app.includes("status: 'loading'") && app.includes("status: 'ok'") && app.includes("status: 'fail'"), '三态不全'));
check('S7 前端先读缓存再生成', () => {
  const fn = app.slice(app.indexOf('async loadCapitalCardSummary(data)'));
  const seg = fn.slice(0, 2600);
  assert(seg.indexOf("/api/ai/capital-card-summary/'") < seg.indexOf("method: 'POST'"), '顺序反了（先就生成）');
});
check('S7 换股清状态防串味', () => assert(app.includes('this._capitalSummarySymbol !== symbol'), '缺 symbol 守卫'));
check('S7 结论横幅有容器 id', () => assert(app.includes('id="capConclusionBlock"'), '缺局部重绘容器'));
check('S7 失败降级保留原判定', () => assert(app.includes('整页总结未生成（保留原判定）'), '失败态没有降级文案'));
check('S7 单卡解读默认收起', () => assert(app.includes('<details class="ve-card-reads">'), '缺单卡解读折叠区'));

const css = read('public/css/style.css');
check('S7 总结样式已定义', () => assert(
  css.includes('.ve-summary-text') && css.includes('.ve-card-reads') && css.includes('.ve-verdict.is-summarized'), 'CSS 缺失'));

// ---------------- S8 版本锚点 ----------------
// [第74条 20261219f] 改为动态读 server.js 的 APP_VERSION：旧写法把版本钉死在本地常量，
//   每次 bump 都要改这里，且 bump 的行级替换会把「不含旧戳」的否定断言一起改成新版本 →
//   出现「既要求有当前戳、又要求不含当前戳」的自相矛盾（本次：S8 三条同时红）。
//   提示词版本常量 CAPITAL_CARD_SUMMARY_VERSION 属第 66 条模块自身版本，不随站点版本走。
const ver = (read('server.js').match(/const APP_VERSION = '(\d{8}[a-z])'/) || [])[1];
check('S8 server.js 版本可见', () => assert(!!ver, '未从 server.js 读到 APP_VERSION'));
check('S8 server.js 版本', () => assert(read('server.js').includes(`const APP_VERSION = '${ver}'`), 'server 版本未升'));
check('S8 healthRoutes 版本', () => assert(read('routes/healthRoutes.js').includes(`const APP_VERSION = '${ver}'`), 'health 版本未升'));
check('S8 marketEmotionWatch 版本', () => assert(read('lib/marketEmotionWatch.js').includes(`const WATCH_VERSION = '${ver}'`), 'watch 版本未升'));
check('S8 八个页面资源戳同步且无旧戳', () => {
  ['index', 'accuracy', 'daily-review', 'etf-flow', 'judgments', 'logic-model', 'notes', 'volume-map'].forEach(h => {
    const html = read(`public/${h}.html`);
    assert(html.includes(`?v=${ver}`), `${h}.html 缺新戳`);
    const stale = (html.match(/\?v=(\d{8}[a-z])/g) || []).filter(s => s !== `?v=${ver}`);
    assert(stale.length === 0, `${h}.html 残留旧戳 ${stale.slice(0, 2).join(',')}`);
  });
});

// ---------------- 输出 ----------------
const total = pass + fail.length;
console.log(`\n共 ${total} 项：通过 ${pass}，失败 ${fail.length}`);
if (fail.length) { fail.forEach(f => console.log('  ' + f)); process.exit(1); }
console.log('全部通过');
