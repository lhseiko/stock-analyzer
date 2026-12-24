/**
 * scripts/test_r93_tech_card_summary.js —— 第 93 条「技术面整页总结」守卫（G1–G12）
 *   node scripts/test_r93_tech_card_summary.js
 * 全程脱网、零真实 LLM：使用 mock callLLM 与 os.tmpdir() 缓存夹具。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r93-tech-summary-'));
process.env.SA_AI_CACHE_DIR = TMP; // 必须在 require techCardSummary/config 之前

const M = require('../lib/ai/techCardSummary');
const { FRESHNESS_POLICY, serveReadonlyCache } = require('../lib/ai/freshness');

let pass = 0;
const fail = [];
function check(name, fn) {
  try { fn(); pass++; } catch (e) { fail.push(`✗ ${name}\n    ${e.message}`); }
}
const asyncTests = [];
function checkAsync(name, fn) {
  asyncTests.push({ name, fn });
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const readBackup = (p) => {
  const fp = path.join(ROOT, 'tmp', 'r93-code-before', p);
  return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : null;
};

function makeCards(validLabels) {
  return M.CARD_LABELS.map((label, i) => ({
    label,
    raw: validLabels && validLabels.indexOf(label) >= 0
      ? `第${i + 1}张卡有实质内容：数值 12.34 与状态说明，用于验证有效卡口径`
      : '暂无数据',
  }));
}
const C3 = makeCards([M.CARD_LABELS[0], M.CARD_LABELS[1], M.CARD_LABELS[2]]);
const CTX = {
  symbol: '600909', stockName: '华安证券', quoteDate: '2026-12-17', price: 6.6, changePct: -0.15,
  longTermVerdict: '震荡', shortTermDirection: '上行', shortTermProbability: '中',
  scenario: '箱体震荡延续', dominant: '长期', consistent: true, accuracy: 58,
  meta: 'K线窗口 2020-09-29 ~ 2026-12-17 · 日K 1500 根 / 月K 76 根',
};

// ============================================================================
// G1 提示词纪律
// ============================================================================
const P1 = M.STAGE1_SYSTEM_PROMPT;
const P2 = M.STAGE2_SYSTEM_PROMPT;
check('G1 阶段一：逐张、一句话、≤60 字、JSON 数组、禁买卖/预测、缺数据写暂无数据', () => {
  assert(P1.includes('逐张') && P1.includes('一句话'), '缺逐卡一句话');
  assert(P1.includes('60') && P1.includes('JSON 数组') && P1.includes('"label"') && P1.includes('"summary"'), '缺 60 字/JSON 契约');
  assert(P1.includes('不预测股价') && P1.includes('不给买卖建议'), '缺禁预测/禁买卖');
  assert(P1.includes('暂无数据'), '缺缺数据口径');
});
check('G1 阶段一：吸收 unified_insight_expert 方法论（代码做算术/拒绝空白/降噪去重）', () => {
  assert(P1.includes('代码做算术') && P1.includes('拒绝空白') && P1.includes('编造'), '阶段一缺方法论');
  assert(P1.includes('降噪去重') && P1.includes('重复计权'), '阶段一缺去重纪律');
});
check('G1 阶段二：180~320 字硬顶 800、四段顺序、不改写判定/概率', () => {
  assert(P2.includes('180~320') && P2.includes('800'), '缺字数/硬顶');
  ['总判断', '关键数值', '矛盾', '大白话'].forEach(k => assert(P2.includes(k), '缺四段关键词：' + k));
  assert(P2.includes('长期') && P2.includes('短期') && P2.includes('场景'), '缺总判断要素');
  assert(P2.includes('不得改写') && P2.includes('概率'), '缺不得改写判定/概率');
});
check('G1 阶段二：多信号交叉验证、矛盾显式保留不得合并单向结论', () => {
  assert(P2.includes('多信号交叉验证'), '缺交叉验证');
  assert(P2.includes('信号有分歧') && P2.includes('矛盾'), '缺矛盾显式保留文案');
  assert(P2.includes('不得合并成单向结论'), '缺不得合并单向结论');
});
check('G1 阶段二：禁 Markdown/emoji/分点/买卖指令/涨跌幅预测/前缀、不回喂 raw', () => {
  ['Markdown', 'emoji', '分点', '买卖指令', '涨跌幅', '总结：'].forEach(k => assert(P2.includes(k), '缺禁令：' + k));
  assert(P2.includes('不回喂') && P2.includes('单卡解读'), '缺不回喂 raw 约束');
  assert(P2.includes('翻译黑话') && P2.includes('代码做算术') && P2.includes('拒绝空白') && P2.includes('编造') && P2.includes('降噪去重'), '缺方法论');
});

// ============================================================================
// G2 解析容错
// ============================================================================
check('G2 标准 JSON 数组解析 + 按 label 对齐', () => {
  const raw = JSON.stringify([
    { label: M.CARD_LABELS[1], summary: '短期方向向上，概率中。' },
    { label: M.CARD_LABELS[0], summary: '长期震荡，年线走平。' },
  ]);
  const out = M._parseCardSummaries(raw, C3);
  assert(out.length === C3.length, '条数不等于输入卡数');
  assert(out[0].label === M.CARD_LABELS[0] && out[0].summary.includes('长期震荡'), '首卡未按 label 对齐');
  assert(out[1].label === M.CARD_LABELS[1] && out[1].summary.includes('短期方向'), '次卡未对齐');
  assert(out[2].summary === '暂无单卡解读', '漏卡未补占位');
});
check('G2 模型改别名/漏项仍能对齐', () => {
  const raw = JSON.stringify([{ label: 'MACD', summary: 'MACD 多头排列。' }]);
  const out = M._parseCardSummaries(raw, C3);
  const idx = M.CARD_LABELS.indexOf('MACD 指标');
  assert(out[idx].summary.includes('多头'), '别名未对齐');
  assert(out[0].summary === '暂无单卡解读', '漏卡未补占位');
});
check('G2 非 JSON 时按行兜底', () => {
  const raw = '①长期趋势定性：长期震荡，年线走平。\n②短期动向预判：短期上行，概率中。';
  const out = M._parseCardSummaries(raw, C3);
  assert(out[0].summary.includes('长期震荡') && out[1].summary.includes('短期上行'), '行兜底失败');
});
check('G2 空输入不抛错并返回占位', () => {
  const out = M._parseCardSummaries('', C3);
  assert(Array.isArray(out) && out.length === C3.length, '空输入未返回占位');
  assert(out.every(x => x.summary === '暂无单卡解读'), '空输入占位不对');
});

// ============================================================================
// G3 清洗截断
// ============================================================================
check('G3 去 Markdown/前缀/emoji/分点并压成单段', () => {
  const s = M._cleanSummary('## 标题\n**重点**：🚀 1. 缩量上涨\n2. **信号有分歧**', 300);
  assert(!s.includes('#') && !s.includes('**'), 'Markdown 未清');
  assert(!/[\u{1F300}-\u{1FAFF}]/u.test(s), 'emoji 未清');
  assert(!s.includes('\n'), '未压成单段');
  assert(!/^\s*(总结|总览|综上)/.test(s), '前缀未去');
});
check('G3 去「总结：」前缀', () => {
  assert(!M._cleanSummary('总结：技术面震荡', 300).startsWith('总结'), '前缀未去');
});
check('G3 超长按句截断且不超过上限', () => {
  const long = '缩量震荡说明多空暂时平衡，等待方向选择。'.repeat(100);
  const s = M._cleanSummary(long, 200);
  assert(s.length <= 200, '超出上限：' + s.length);
  assert(s.endsWith('…'), '未按句截断');
  const s2 = M._cleanSummary(long, M.MAX_OVERALL_CHARS);
  assert(s2.length <= 800, '整页硬顶 800 失效：' + s2.length);
});

// ============================================================================
// G4 规范化与门控（12 卡/封顶/raw≤400/实质内容三夹具/非数归 null/缓存路径）
// ============================================================================
check('G4 12 卡白名单常量为 12 张，异常 label 过滤、raw≤400、封顶 16', () => {
  assert(M.CARD_LABELS.length === 12, '白名单不是 12 张');
  const norm = M._normalizeCards([
    { label: '不存在的卡', raw: 'x'.repeat(50) },
    { label: M.CARD_LABELS[0], raw: 'y'.repeat(500) },
    ...Array.from({ length: 30 }, (_, i) => ({ label: M.CARD_LABELS[i % 12], raw: 'z'.repeat(20) })),
  ]);
  assert(norm.length <= M.MAX_CARDS && M.MAX_CARDS === 16, '未按 MAX_CARDS=16 封顶');
  assert(norm.every(c => M.CARD_LABELS.indexOf(c.label) >= 0), '混入非白名单 label');
  assert(norm[0].raw.length === 400, 'raw 未截断到 400');
});
check('G4 实质内容三夹具：全占位 / 2 有效 / 3 有效', () => {
  const all0 = makeCards([]);
  const two = makeCards([M.CARD_LABELS[0], M.CARD_LABELS[1]]);
  assert(M.countSubstantiveCards(all0) === 0 && !M.hasSubstance(all0), '全占位被误判有内容');
  assert(M.countSubstantiveCards(two) === 2 && !M.hasSubstance(two), '2 有效卡被误判放行');
  assert(M.countSubstantiveCards(C3) === 3 && M.hasSubstance(C3), '正好 3 有效卡未放行');
  assert(M.SUBSTANCE_MIN_LEN === 10, '阈值不是 10');
});
check('G4 上下文非数归 null（不写 NaN）', () => {
  const c = M._normalizeContext({ symbol: 'sh600909', price: 'x', changePct: NaN, accuracy: 'bad', consistent: 1 });
  assert(c.symbol === '600909', 'symbol 未去前缀');
  assert(c.price === null && c.changePct === null && c.accuracy === null, '非法数值未归 null');
  assert(c.consistent === false, 'consistent 应为布尔 false');
});
check('G4 缓存路径按裸 6 位码且后缀精确', () => {
  assert(/600909_tech_card_summary\.json$/.test(M._cacheFile('sh600909')), '缓存文件名不对');
  assert(!/market_technical_last\.json/.test(M._cacheFile('600909')), '不得写大盘缓存');
  assert(M.TECH_CARD_SUMMARY_VERSION === '20261218a', '提示词版本不对');
});

// ============================================================================
// G5 provider 硬闸
// ============================================================================
const tests = [];
tests.push(checkAsync('G5 非 qwen → PROVIDER_NOT_QWEN 且 callLLM 0 次', async () => {
  let calls = 0;
  const r = await M.analyzeTechCardSummary({
    symbol: '600909', stockName: '华安证券', cards: C3, context: CTX,
    cfg: { provider: 'volc', apiKey: 'mock-key', modelLocal: 'mock' },
    _callLLM: async () => { calls++; return ''; },
  });
  assert(r && r.success === false && r.error === 'PROVIDER_NOT_QWEN', '未返回 PROVIDER_NOT_QWEN：' + JSON.stringify(r));
  assert(r.message === '技术面总结仅允许使用阿里百炼（通义千问）本地模型', '错误文案不对：' + r.message);
  assert(calls === 0, '非 qwen 仍发生调用：' + calls);
  assert(M.isTechSummaryProviderAllowed({ provider: 'qwen' }) === true, 'qwen 未被允许');
  assert(M.isTechSummaryProviderAllowed({ provider: 'volc' }) === false, 'volc 未被拒');
  assert(M.isTechSummaryProviderAllowed({ provider: 'baidu' }) === false, '非 qwen 未被拒');
  assert(M.isTechSummaryProviderAllowed(null) === false, '空 cfg 未被拒');
}));
tests.push(checkAsync('G5/G4 全占位与 2 有效卡 → NO_CARDS 且 0 次调用', async () => {
  let calls = 0;
  const cfg = { provider: 'qwen', apiKey: 'mock-key', modelLocal: 'mock' };
  const cb = async () => { calls++; return ''; };
  const r0 = await M.analyzeTechCardSummary({ symbol: '600909', cards: makeCards([]), context: CTX, cfg, _callLLM: cb });
  const r2 = await M.analyzeTechCardSummary({ symbol: '600909', cards: makeCards([M.CARD_LABELS[0], M.CARD_LABELS[1]]), context: CTX, cfg, _callLLM: cb });
  assert(r0.error === 'NO_CARDS' && r2.error === 'NO_CARDS', '未返回 NO_CARDS');
  assert(calls === 0, 'NO_CARDS 前发生调用：' + calls);
}));

// ============================================================================
// G6 两阶段调用计数与参数、缓存字段
// ============================================================================
let lastCalls = [];
tests.push(checkAsync('G6 正常生成＝2 次调用（阶段一批量 1＋阶段二 1）、webSearch:false、taskId 正确、阶段二不回喂 raw', async () => {
  lastCalls = [];
  const cards = makeCards(M.CARD_LABELS);
  cards[0].raw = 'UNIQUE_RAW_TOKEN_1234567890 年线 7.21 走平，长期震荡';
  const cfg = { provider: 'qwen', apiKey: 'mock-key', modelLocal: 'mock-local', modelWeb: 'mock-web' };
  const mockLLM = async (provider, apiKey, model, messages, options) => {
    lastCalls.push({ provider, apiKey, model, messages, options });
    if (lastCalls.length === 1) {
      return JSON.stringify(cards.map((c, i) => ({
        label: c.label,
        summary: `${c.label} 数值与状态含义，偏震荡观察` .slice(0, 40),
      })));
    }
    return '技术面长期震荡、短期上行概率中，箱体震荡延续且主导力量为长期。' + '关键依据来自年线走平与短期量能偏弱。'.repeat(5) + '多信号之间存在分歧或矛盾需继续观察。';
  };
  const r = await M.analyzeTechCardSummary({ symbol: 'sh600909', stockName: '华安证券', cards, context: CTX, force: true, cfg, _callLLM: mockLLM });
  assert(r && r.success === true && r.overall, '生成失败：' + JSON.stringify(r));
  assert(lastCalls.length === 2, '调用次数不是 2：' + lastCalls.length);
  assert(lastCalls[0].options.webSearch === false && lastCalls[1].options.webSearch === false, 'webSearch 不是 false');
  assert(lastCalls[0].options.__taskId === 'tech_card_stage1' && lastCalls[1].options.__taskId === 'tech_card_stage2', 'taskId 不对');
  assert(lastCalls[0].provider === 'qwen' && lastCalls[0].model === 'mock-local', 'provider/model 不对');
  const stage2Body = lastCalls[1].messages.map(m => m.content).join('\n');
  assert(!stage2Body.includes('UNIQUE_RAW_TOKEN_1234567890'), '阶段二回喂了 raw');
  assert(!/"raw"/.test(stage2Body), '阶段二输入含 raw 字段');
  assert(stage2Body.includes('单卡解读'), '阶段二没吃单卡总结');
  const rec = M._readCache('600909');
  assert(rec && rec.overall && rec.cards.length === 12, '缓存未写入/卡片数不对');
  ['symbol', 'stockName', 'quoteDate', 'cards', 'overall', 'date', 'model', 'promptVersion', 'cardsHash'].forEach(k => {
    assert(Object.prototype.hasOwnProperty.call(rec, k), '缓存缺字段：' + k);
  });
  assert(rec.promptVersion === M.TECH_CARD_SUMMARY_VERSION && rec.quoteDate === '2026-12-17', '缓存版本/日期不对');
  const firstOverall = r.overall;
  // 同日同输入 force=false 命中缓存 → 再调 0 次
  const r2 = await M.analyzeTechCardSummary({ symbol: '600909', stockName: '华安证券', cards, context: CTX, force: false, cfg, _callLLM: mockLLM });
  assert(r2.success && r2.cached === true && r2.overall === firstOverall, '当日缓存未命中');
  assert(lastCalls.length === 2, '缓存命中仍调用模型');
  M._setCallLLMForTest(null);
}));

// ============================================================================
// G7 路由与只读缓存契约
// ============================================================================
check('G7 路由注册：POST 唯一生成入口、GET 过 freshness 且 policyKey 正确', () => {
  const routes = read('routes/aiRoutes.js');
  assert((routes.match(/router\.post\('\/api\/ai\/tech-card-summary'/g) || []).length === 1, 'POST 路由不是唯一');
  assert((routes.match(/router\.get\('\/api\/ai\/tech-card-summary\/:symbol'/g) || []).length === 1, 'GET 路由不是唯一');
  const g = routes.slice(routes.indexOf("router.get('/api/ai/tech-card-summary/:symbol'"));
  const seg = g.slice(0, g.indexOf('router.', 10) > 0 ? g.indexOf('router.', 10) : 1500);
  assert(seg.includes('serveReadonlyCache') && seg.includes("policyKey: 'ai.tech-card-summary'"), 'GET 未过唯一出站口');
  assert(seg.includes('hasContent') && seg.includes('versionOk'), 'GET 缺 hasContent/versionOk');
  assert(seg.includes('strictHash: !!qHash'), 'GET 缺 strict hash 能力');
  assert(!seg.slice(0, 500).includes('analyzeTechCardSummary('), 'GET 里在生成');
});
check('G7 freshness 策略登记：第 10 键、自然日、cardsHash', () => {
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
  const payload = { date: today, overall: '总结', promptVersion: M.TECH_CARD_SUMMARY_VERSION, cardsHash: 'aaaa' };

  const rFresh = mk();
  serveReadonlyCache(rFresh, { policyKey: 'ai.tech-card-summary', payload, hasContent: true, versionOk: true });
  assert(rFresh._b.body.success === true && rFresh._b.body.expired === false, '新鲜态不对');

  const rExp = mk();
  serveReadonlyCache(rExp, { policyKey: 'ai.tech-card-summary', payload: Object.assign({}, payload, { date: yesterday }), hasContent: true, versionOk: true });
  assert(rExp._b.body.success === true && rExp._b.body.expired === true && rExp._b.body.reason === 'cross-natural-day', '跨日过期态不对');
  assert(rExp._b.body.overall === '总结', '过期未保留旧内容');

  const rEmpty = mk();
  serveReadonlyCache(rEmpty, { policyKey: 'ai.tech-card-summary', payload: null });
  assert(rEmpty._b.body.success === false && rEmpty._b.body.unavailable === true, '无内容态不对');

  const rVer = mk();
  serveReadonlyCache(rVer, { policyKey: 'ai.tech-card-summary', payload, hasContent: true, versionOk: false });
  assert(rVer._b.body.success === false && rVer._b.body.unavailable === true && rVer._b.body.reason === 'version-mismatch', '版本不符态不对');

  const rStrict = mk();
  serveReadonlyCache(rStrict, { policyKey: 'ai.tech-card-summary', payload, hasContent: true, versionOk: true, fingerprint: 'bbbb', strictHash: true });
  assert(rStrict._b.body.success === false && rStrict._b.body.unavailable === true && rStrict._b.body.reason === 'hash-mismatch', 'strict mismatch 不是无内容态');
  assert(!('overall' in rStrict._b.body) || !rStrict._b.body.overall, 'strict mismatch 不应回旧内容');
});
tests.push(checkAsync('G7 路由层 GET 实测（fresh / 跨日 / strict mismatch / 无缓存）', async () => {
  const router = require('../routes/aiRoutes');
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
  const file = M._cacheFile('600908');
  fs.writeFileSync(file, JSON.stringify({ date: today, overall: '路由测试总结', promptVersion: M.TECH_CARD_SUMMARY_VERSION, cardsHash: 'aaaa' }), 'utf8');
  const fresh = await callGet({ symbol: '600908' }, {});
  assert(fresh.success === true && fresh.expired === false && fresh.overall === '路由测试总结', '路由 fresh 失败');
  const strictMiss = await callGet({ symbol: '600908' }, { cardsHash: 'bbbb' });
  assert(strictMiss.success === false && strictMiss.unavailable === true && strictMiss.reason === 'hash-mismatch', '路由 strict mismatch 失败');
  fs.writeFileSync(file, JSON.stringify({ date: yesterday, overall: '路由测试旧总结', promptVersion: M.TECH_CARD_SUMMARY_VERSION, cardsHash: 'aaaa' }), 'utf8');
  const expired = await callGet({ symbol: '600908' }, {});
  assert(expired.success === true && expired.expired === true && expired.reason === 'cross-natural-day' && expired.overall === '路由测试旧总结', '路由跨日失败');
  const none = await callGet({ symbol: '000001' }, {});
  assert(none.success === false && none.unavailable === true, '路由无缓存态失败');
  try { fs.unlinkSync(file); } catch (e) {}
}));

// ============================================================================
// G8 前端静态断言
// ============================================================================
check('G8 GET 只读不带 cardsHash；唯一 POST 入口；过期不自动 POST', () => {
  const app = read('public/js/app.js');
  const start = app.indexOf('async loadTechCardSummary(');
  assert(start > 0, '缺 loadTechCardSummary');
  const tail = app.slice(start);
  const end = tail.indexOf('async _triggerTechCardSummary(');
  const loadBody = end > 0 ? tail.slice(0, end) : tail.slice(0, 3000);
  assert(loadBody.includes("fetch('/api/ai/tech-card-summary/' + encodeURIComponent(symbol))"), 'GET URL 不对');
  assert(!loadBody.includes('cardsHash'), '一期 GET 带了 cardsHash');
  assert(!loadBody.includes("method: 'POST'") && !loadBody.includes('method: "POST"'), 'load 函数内出现 POST');
  assert(loadBody.includes('expired: j.expired === true') && loadBody.includes("status: 'empty'"), '三态/过期状态不全');
  const postCount = (app.match(/fetch\('\/api\/ai\/tech-card-summary'/g) || []).length;
  assert(postCount === 1, '前端 POST 该接口不唯一：' + postCount);
  assert(app.indexOf('_triggerTechCardSummary()') > 0 && app.includes('btn.onclick = () => this._triggerTechCardSummary()'), '按钮未绑定唯一入口');
  assert(loadBody.indexOf('_triggerTechCardSummary') < 0, 'GET 函数内调用了生成入口');
});
check('G8 换股立即清空 DOM、await 回包 symbol 校验、PA 门控与失败可重试', () => {
  const app = read('public/js/app.js');
  const resetStart = app.indexOf('resetTransientPanels() {');
  const resetSeg = app.slice(resetStart, resetStart + 4500);
  assert(resetSeg.includes("getElementById('techSummaryBody')") && resetSeg.includes('tsBody.textContent'), '换股未清空 #techSummaryBody');
  assert(resetSeg.includes('this._techSummarySymbol = null') && resetSeg.includes('this._techSummaryPaSettled = false'), '换股未清状态');
  assert((app.match(/_techSummarySymbol !== symbol/g) || []).length >= 3, 'await 回包缺 symbol 校验');
  assert(app.includes('价格行为卡加载中'), '缺 PA 未终态提示');
  assert(app.includes('_techSummaryPaSettled === true'), '缺 PA 终态门控');
  const paErr = app.slice(app.indexOf('_renderPaError(msg) {'), app.indexOf('_renderPaError(msg) {') + 900);
  assert(paErr.includes('this._techSummaryPaSettled = true') && paErr.includes('loadTechCardSummary'), '_renderPaError 未触发总结卡终态/读取');
  const rt = app.slice(app.indexOf('renderTechnical(data) {'), app.indexOf('renderTechnical(data) {') + 5000);
  assert(rt.includes('this.loadTechCardSummary(data)'), 'renderTechnical 后未立即 GET');
  assert(app.includes("st.status === 'fail'") && app.includes('重试'), '缺失败态与重试');
  assert(app.includes('张卡暂无数据'), '缺缺失卡数标注');
});
check('G8 安全渲染：LLM 文本走 textContent，无直喂 innerHTML；不重算指标', () => {
  const app = read('public/js/app.js');
  const seg = app.slice(app.indexOf('_paintTechSummary() {'), app.indexOf('async loadTechCardSummary('));
  assert(seg.includes("p.textContent = String(st.overall)"), '正文未用 textContent');
  assert(seg.includes('lb.textContent') && seg.includes('tx.textContent'), '单卡解读未用 textContent');
  assert(!/innerHTML\s*=\s*[^;]*(overall|summary)/.test(seg), '发现 LLM 文本直喂 innerHTML');
  assert(!/\.innerHTML\s*=\s*[^;]*st\.(overall|cards)/.test(seg), '发现 st 文本直喂 innerHTML');
});

// ============================================================================
// G9 DOM 与样式
// ============================================================================
check('G9 DOM：#techSummaryCard 在 #tab-technical 内且位于 .pa-panel 之前', () => {
  const html = read('public/index.html');
  const tab = html.indexOf('id="tab-technical"');
  const card = html.indexOf('id="techSummaryCard"');
  const pa = html.indexOf('class="chart-card large pa-panel"');
  assert(tab > 0 && card > tab && pa > card, '位置不对（应在技术面 Tab 内、PA 面板之前）');
  assert(html.includes('🧭 技术面总结') && html.includes('逐卡解读 → 整页提炼'), '标题/副标题缺失');
  assert(html.includes('id="techSummaryBody"') && html.includes('id="techSummaryRegenBtn"') && html.includes('生成技术面总结'), '正文/按钮 DOM 缺失');
  const det = html.slice(html.indexOf('<details class="tech-card-reads"'), html.indexOf('</details>', html.indexOf('<details class="tech-card-reads"')));
  assert(det.indexOf(' open') < 0, 'details 不应默认 open');
  assert(det.includes('id="techCardReadsBody"'), '缺单卡解读容器');
});
check('G9 12 卡 label 在前后端齐全；CSS 独立前缀且未覆盖 .ve-summary-*', () => {
  const app = read('public/js/app.js');
  for (const label of M.CARD_LABELS) {
    assert(app.includes(label), '前端缺卡片 label：' + label);
    assert(M.CARD_LABELS.indexOf(label) >= 0, '后端缺卡片 label：' + label);
  }
  const css = read('public/css/style.css');
  ['.tech-summary-card', '.tech-summary-text', '.tech-card-reads', '.tech-summary-btn'].forEach(s => assert(css.includes(s), 'CSS 缺：' + s));
  assert(css.includes('.ve-summary-text') && css.includes('.ve-card-reads'), '既有 .ve-summary-* 规则被覆盖/删除');
});

// ============================================================================
// G10 指纹
// ============================================================================
check('G10 DJB2 固定向量：初值/回绕/键序稳定/输入变化哈希变', () => {
  const ref = (s) => {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return h.toString(16);
  };
  assert(M._hashOf('') === '1505' && M._hashOf('') === ref(''), '初值向量不对');
  const long = '技术面总结'.repeat(30);
  assert(M._hashOf(long) === ref(long), '回绕向量不对');
  const normCards = M._normalizeCards(C3);
  const normCtx = M._normalizeContext(CTX);
  const h1 = M._hashOf({ cards: normCards, context: normCtx });
  const h2 = M._hashOf({ cards: M._normalizeCards(C3), context: M._normalizeContext(CTX) });
  assert(h1 === h2, '同夹具 hash 不稳定');
  const changed = M._normalizeCards(C3.map((c, i) => i === 0 ? Object.assign({}, c, { raw: c.raw + '变化' }) : c));
  assert(M._hashOf({ cards: changed, context: normCtx }) !== h1, '输入变化 hash 未变');
  assert(M._hashOf(normCtx) === ref(JSON.stringify(normCtx)), '键序/序列化不稳定');
});
check('G10 缓存记录含 cardsHash 字段（见 G6 生成结果）', () => {
  assert(M._cacheFile('600909').includes('600909_tech_card_summary.json'), '缓存路径不含目标文件');
});

// ============================================================================
// G11 改动边界（相对 tmp/r93-code-before 备份）
// ============================================================================
const BUSINESS = [
  'lib/ai/techCardSummary.js', 'routes/aiRoutes.js', 'lib/ai/freshness.js',
  'public/index.html', 'public/js/app.js', 'public/css/style.css', 'scripts/test_r93_tech_card_summary.js',
  // [第94条 P1–P17] 本轮施工白名单（覆盖 r93 守卫的“零改动”边界）
  'lib/priceAction.js', 'lib/priceActionHub.js', 'lib/techFaceJudgment.js', 'lib/longTermJudgment.js',
  'public/js/stockDecisionG2.js', 'scripts/test_r94_tech_verdict_fix.js',
  'scripts/test_r90_insurance_standards.js', 'scripts/test_r91_securities_standards.js', 'scripts/test_r92_ivd_standards.js',
];
const BUMP_OTHER = [
  'server.js', 'routes/healthRoutes.js', 'lib/marketEmotionWatch.js',
  'public/accuracy.html', 'public/daily-review.html', 'public/etf-flow.html',
  'public/judgments.html', 'public/logic-model.html', 'public/notes.html', 'public/volume-map.html',
  'scripts/test_capital_digest.js', 'scripts/test_consistency_audit.js', 'scripts/test_dashboard_ui_d.js',
  'scripts/test_growth_caliber.js', 'scripts/test_home_rank_scroll.js', 'scripts/test_index_pe_window_high.js',
  'scripts/test_manual_zone_reversal.js', 'scripts/test_margin_caliber_rename.js', 'scripts/test_market_log_db.js',
  'scripts/test_note_attachments_tags.js', 'scripts/test_position_trend_segment.js', 'scripts/test_posj_symmetry.js',
  'scripts/test_r52_page_g2_sync.js', 'scripts/test_r92_ivd_standards.js', 'scripts/test_valuation_weigao.js',
  'scripts/test_volume_caliber_warn.js', 'scripts/test_volume_ratio_labels.js', 'scripts/test_volume_single_source.js',
  'scripts/test_vp_conclusion_unified.js', 'scripts/test_vp_ratio_interpret.js',
  'scripts/test_cache_freshness.js',
];
const ALLOWED = new Set(BUSINESS.concat(BUMP_OTHER));

check('G11 相对备份只改了并集 38 文件白名单', () => {
  const changed = [];
  const walk = (relDir) => {
    const curDir = path.join(ROOT, relDir);
    const oldDir = path.join(ROOT, 'tmp', 'r93-code-before', relDir);
    const names = fs.existsSync(curDir) ? fs.readdirSync(curDir) : [];
    for (const n of names) {
      const rel = path.join(relDir, n).replace(/\\/g, '/');
      const cur = path.join(ROOT, rel);
      const old = path.join(ROOT, 'tmp', 'r93-code-before', rel);
      const st = fs.statSync(cur);
      if (st.isDirectory()) { walk(rel); continue; }
      if (!/\.(js|html|css|json)$/.test(n)) continue;
      const a = fs.existsSync(old) ? fs.readFileSync(old) : null;
      const b = fs.readFileSync(cur);
      if (!a || !a.equals(b)) changed.push(rel);
    }
  };
  ['lib', 'routes', 'public', 'scripts'].forEach(walk);
  const sb = fs.readFileSync(path.join(ROOT, 'server.js'));
  const so = fs.readFileSync(path.join(ROOT, 'tmp', 'r93-code-before', 'server.js'));
  if (!sb.equals(so)) changed.push('server.js');
  const outside = changed.filter(f => !ALLOWED.has(f) && f !== 'scripts/test_r93_tech_card_summary.js');
  assert(outside.length === 0, '超出白名单：' + outside.join(', '));
  assert(changed.length <= 47, '改动文件数超过并集上限 47：' + changed.length + ' → ' + changed.join(','));
});
check('G11 server.js 仅版本 token 与版本注释（第94条起 priceAction/techFaceJudgment 已按 v3 升级）', () => {
  const norm = (s) => s.replace(/20261219[a-z]/g, 'VER').replace(/ \[VER\] 第94条 P1–P17\./g, '');
  assert(norm(readBackup('server.js')) === norm(read('server.js')), 'server.js 除版本 token/注释外有改动');
});
check('G11 机械清单内仅版本 token / 计数差异，无业务夹带', () => {
  const normVer = (s) => s.replace(/20261219[a-z]/g, 'VER');
  for (const f of BUMP_OTHER) {
    if (f === 'scripts/test_r92_ivd_standards.js') continue; // [第94条 P9] 已登记到 BUSINESS 并更新回归哈希
    const a = readBackup(f), b = read(f);
    assert(a != null, '备份缺文件：' + f);
    let na = normVer(a), nb = normVer(b);
    if (f === 'server.js') {
      na = na.replace(/ \[VER\] 第94条 P1–P17\./g, '');
      nb = nb.replace(/ \[VER\] 第94条 P1–P17\./g, '');
    }
    if (f === 'scripts/test_cache_freshness.js') {
      na = na.replace(/keys\.length === 9/g, 'keys.length === N').replace(/策略面登记 9 个/g, '策略面登记 N 个');
      nb = nb.replace(/keys\.length === 10/g, 'keys.length === N').replace(/策略面登记 10 个/g, '策略面登记 N 个');
    }
    assert(na === nb, '机械清单文件夹带业务改动：' + f);
  }
});

// ============================================================================
// G12 版本锚点
// ============================================================================
check('G12 生效树版本锚点为 k 且 8 个 html 资源戳一致', () => {
  const ver = (read('server.js').match(/const APP_VERSION = '(\d{8}[a-z])'/) || [])[1];
  assert(ver === '20261219r', 'APP_VERSION 不是 k：' + ver);
  assert(read('routes/healthRoutes.js').includes("const APP_VERSION = '20261223b'"), 'healthRoutes 未同步');
  assert(read('lib/marketEmotionWatch.js').includes("const WATCH_VERSION = '20261219p'"), 'marketEmotionWatch 未同步');
  const htmls = ['index', 'accuracy', 'daily-review', 'etf-flow', 'judgments', 'logic-model', 'notes', 'volume-map'];
  for (const h of htmls) {
    const s = read(`public/${h}.html`);
    assert(s.includes('?v=20261223b'), `${h}.html 缺 k 戳`);
    const stale = (s.match(/\?v=(\d{8}[a-z])/g) || []).filter(x => x !== '?v=20261223b');
    assert(stale.length === 0, `${h}.html 残留旧戳：${stale.slice(0, 3).join(',')}`);
  }
  assert(read('scripts/test_r52_page_g2_sync.js').includes('?v=20261223b'), 'r52 历史注释未恢复');
});

// ============================================================================
// 汇总
// ============================================================================
(async () => {
  for (const t of asyncTests) {
    try { await t.fn(); pass++; } catch (e) { fail.push(`✗ ${t.name}\n    ${e.stack || e.message}`); }
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  const total = pass + fail.length;
  console.log(`\n[test_r93_tech_card_summary] 共 ${total} 项：通过 ${pass}，失败 ${fail.length}`);
  if (fail.length) { fail.forEach(f => console.log('  ' + f)); process.exit(1); }
  console.log('全部通过');
})().catch(e => {
  console.error(e);
  process.exit(1);
});
