#!/usr/bin/env node
'use strict';
/**
 * 第149条 每日复盘 M104 四态 / 降级快照展示测试（纯离线 DOM stub，不联网、不调模型、不写生产数据）
 * @test-scope: local
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.resolve(__dirname, '..');

let passed = 0; const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log('  [PASS] ' + name); }
  catch (e) { failures.push({ name, err: e }); console.log('  [FAIL] ' + name + ' :: ' + (e && e.stack || e)); }
}

function stubEl(id) {
  return {
    id, hidden: false, innerHTML: '', style: {}, className: '', textContent: '', children: [],
    appendChild(c) { this.children.push(c); return c; }, setAttribute() {}, remove() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
  };
}

function setupDom() {
  const els = {
    m104ExtRead: stubEl('m104ExtRead'),
    drMain: stubEl('drMain'),
    drStatus: stubEl('drStatus'),
  };
  els.m104ExtRead.hidden = true;
  const parent = { insertBefore() {} };
  els.drMain.parentNode = parent;
  const document = {
    getElementById(id) { return els[id] || null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement() { return stubEl(''); },
  };
  return { els, document };
}

const feedValid = {
  examId: 'EX-M104-20261228-1', moduleId: 'M104', validUntil: '2026-12-30 09:15:00',
  review: { reviewMode: 'double', reviewers: ['r1', 'r2'], doublePass: true, dispute: false, result: 'pass' },
  fields: { dailyReview: '## 外部 AI 每日复盘\n外部正文' },
};

async function main() {
  const { els, document } = setupDom();
  let stateCfg = { outsource: true, m104State: 'done_ext' };
  let feedRes = { status: 404, json: { ok: false } };
  let fetchCalls = [];
  global.document = document;
  global.window = {};
  global.fetch = async (url) => {
    fetchCalls.push(String(url));
    if (String(url).includes('/api/exam/modules')) {
      return { status: 200, async json() { return { outsource: stateCfg.outsource, m008LocalCard: true, modules: [{ moduleId: 'M104', state: stateCfg.m104State }] }; } };
    }
    return { status: feedRes.status, async json() { return feedRes.json; } };
  };
  const api = require('../public/js/examFieldRenderers');
  window.ExamFieldRenderers = api;

  console.log('== M104 refreshM104 四态 ==');
  await test('on + done_ext + 有效双阅 feed：只显示外部正文，隐藏 #drMain', async () => {
    stateCfg = { outsource: true, m104State: 'done_ext' };
    feedRes = { status: 200, json: { ok: true, expired: false, feed: feedValid } };
    const r = await api.refreshM104('2026-12-28', true, '');
    assert.strictEqual(r.state, 'feed'); assert.strictEqual(r.display, true); assert.strictEqual(r.skipLocal, true);
    assert.strictEqual(els.m104ExtRead.hidden, false);
    assert.ok(els.m104ExtRead.children.some(c => String(c.textContent).includes('外部正文')));
    assert.strictEqual(els.drMain.hidden, true);
    assert.strictEqual(els.drMain.style.display, 'none');
  });

  await test('on + done_ext + 无有效 feed（过期/404）：显示“外部供料缺失 · 待供料”空态 + 缺口，不展示本地快照', async () => {
    stateCfg = { outsource: true, m104State: 'done_ext' };
    feedRes = { status: 404, json: { ok: false, expired: true } };
    const r = await api.refreshM104('2026-12-28', true, 'breadth=null、quote=null、completeness=83');
    assert.strictEqual(r.state, 'empty'); assert.strictEqual(r.display, false); assert.strictEqual(r.skipLocal, true);
    assert.strictEqual(els.m104ExtRead.hidden, true);
    assert.strictEqual(els.drMain.hidden, false);
    assert.strictEqual(els.drMain.style.display, '');
    assert.ok(els.drMain.innerHTML.includes('外部供料缺失 · 待供料'));
    assert.ok(els.drMain.innerHTML.includes('breadth=null'));
    assert.ok(els.drMain.innerHTML.includes('quote=null'));
    assert.ok(els.drMain.innerHTML.includes('data-m104-state="empty"'));
    assert.ok(!els.drMain.innerHTML.includes('外部正文'));
  });

  await test('on + done_ext + 无双阅：判定无有效 feed，显示待供料空态', async () => {
    stateCfg = { outsource: true, m104State: 'done_ext' };
    feedRes = { status: 200, json: { ok: true, expired: false, feed: Object.assign({}, feedValid, { review: { reviewMode: 'single', reviewers: ['r1'], doublePass: false, result: 'pass' } }) } };
    const r = await api.refreshM104('2026-12-28', true, '');
    assert.strictEqual(r.state, 'empty');
    assert.ok(els.drMain.innerHTML.includes('外部供料缺失 · 待供料'));
  });

  await test('off：隐藏外部块，主区恢复本地展示', async () => {
    stateCfg = { outsource: false, m104State: 'done_ext' };
    feedRes = { status: 200, json: { ok: true, expired: false, feed: feedValid } };
    const r = await api.refreshM104('2026-12-28', true, '');
    assert.strictEqual(r.state, 'local'); assert.strictEqual(r.display, false); assert.strictEqual(r.skipLocal, false);
    assert.strictEqual(els.m104ExtRead.hidden, true);
    assert.strictEqual(els.drMain.hidden, false);
    assert.strictEqual(els.drMain.style.display, '');
  });

  await test('m104LocalAllowed / shouldSkipLocal 与开关/状态一致', () => {
    api._state.outsource = true;
    api._state.modules = [{ moduleId: 'M104', state: 'done_ext' }];
    assert.strictEqual(api.m104LocalAllowed(), false);
    assert.strictEqual(api.shouldSkipLocal('M104'), true);
    api._state.outsource = false;
    assert.strictEqual(api.m104LocalAllowed(), true);
    assert.strictEqual(api.shouldSkipLocal('M104'), false);
  });

  console.log('== 降级快照（off 失败链）==');
  await test('dailyReview llmBar 强提示 + 缺口；snapshotMarkdown 不设前5条、消息面先筛选', () => {
    const { document: doc2 } = setupDom();
    const win = { ReviewNewsFilter: require('../public/js/reviewNewsFilter') };
    const sandbox = { window: win, document: doc2, console, setTimeout, clearTimeout, Date, Math, JSON, RegExp, Array, Object, String, Number, Boolean, Error, encodeURIComponent, decodeURIComponent };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/js/dailyReview.js'), 'utf8'), sandbox, { filename: 'dailyReview.js' });
    const page = win.DailyReviewPage;
    assert.ok(page && typeof page._llmBar === 'function');
    const review = {
      reviewDate: '2026-12-28',
      context: { meta: { reviewDate: '2026-12-28', completeness: 83 }, market: { breadth: null, quote: null }, news: [] },
    };
    const ver = { version: 1, llm: { ok: false, error: 'HTTP 429 限流' }, context: review.context };
    const bar = page._llmBar(review, ver);
    assert.ok(bar.includes('AI 分析失败 · 当日数据快照，非分析'));
    assert.ok(bar.includes('数据缺口：'));
    assert.ok(bar.includes('breadth=null'));
    assert.ok(bar.includes('quote=null'));
    assert.ok(bar.includes('completeness=83'));

    const ctx = {
      meta: { reviewDate: '2026-12-28' },
      market: { indices: [{ name: '上证指数', pct: 0.5 }] },
      news: [
        { title: '美股三大指数收涨，英伟达创新高', source: '快讯' },
        { title: '欧洲央行维持利率不变', source: '快讯' },
        { title: 'A股午评：创业板指走强，成交额放大', source: '财联社' },
        { title: '证监会回应美股波动，A股公司回购增持', source: '证券时报' },
        { title: '沪深两市成交额突破万亿', source: '财联社' },
        { title: '国际油价大涨，布伦特原油走高', source: '快讯' },
      ],
    };
    const md = page._snapshotMarkdown(ctx, 'breadth=null、quote=null、completeness=83');
    assert.ok(md.includes('⚠️ AI 分析失败 · 当日数据快照，非分析'));
    assert.ok(md.includes('数据缺口：breadth=null、quote=null、completeness=83'));
    assert.ok(!md.includes('前 5 条'));
    assert.ok(md.includes('A股午评：创业板指走强'));
    assert.ok(md.includes('证监会回应美股波动'));
    assert.ok(!md.includes('美股三大指数收涨'));
    assert.ok(!md.includes('欧洲央行维持利率不变'));
    assert.ok(!md.includes('国际油价大涨'));
  });

  console.log('== 17:50 同类固定夹具 / 筛选与不凑数 ==');
  await test('5条无关快讯全过滤；海外A股词反例过滤；宏观/政策/公司正样本与12-25历史有效样本保留', () => {
    const F = require('../public/js/reviewNewsFilter');
    const fiveUnrelated = [
      '美股三大指数收涨，英伟达创新高',
      '欧洲央行维持利率不变',
      '国际油价大涨，布伦特原油走高',
      '日经225指数收盘上涨1.2%',
      '特朗普宣布新的关税措施',
    ];
    const foreignWithA = '美联储宣布降息，A股投资者关注外资动向';
    const positives = [
      '中国人民银行开展5000亿元MLF操作',
      '证监会就上市公司分红发布新规',
      '宁德时代发布年度业绩预告，净利润预增',
    ];
    const hist1225 = [
      '中国人民银行与哈萨克斯坦国家银行举行中哈合作委员会金融合作分委会第十四次会议',
      '上交所年报预约披露时间出炉 璞源材料拔得头筹',
      'A股三大股指收涨：AI安全板块全天领跑，超4700股飘红',
      '收盘|创业板指涨1.15% 网络安全板块爆发',
      '收评：沪指涨0.1% 海南自贸概念走强',
    ];
    for (const t of fiveUnrelated) assert.strictEqual(F.isRelevantNews(t), false, '无关快讯应过滤：' + t);
    assert.strictEqual(F.isRelevantNews(foreignWithA), false, '海外主导+A股词反例应过滤');
    for (const t of positives) assert.strictEqual(F.isRelevantNews(t), true, '正样本应保留：' + t);
    for (const t of hist1225) assert.strictEqual(F.isRelevantNews(t), true, '12-25历史有效样本应保留：' + t);
    const out = F.filterReviewNews(fiveUnrelated.concat([foreignWithA], positives, hist1225), 12);
    assert.deepStrictEqual(out, positives.concat(hist1225));
    assert.strictEqual(F.filterReviewNews(fiveUnrelated, 12).length, 0, '无相关消息不得凑数');
    assert.strictEqual(F.filterReviewNews([], 12).length, 0);
  });

  await test('固定夹具快照：缺口 exact、5条无关全不出现、12-25样本保留、空消息省略不凑数', () => {
    const { document: doc2 } = setupDom();
    const win = { ReviewNewsFilter: require('../public/js/reviewNewsFilter') };
    const sandbox = { window: win, document: doc2, console, setTimeout, clearTimeout, Date, Math, JSON, RegExp, Array, Object, String, Number, Boolean, Error, encodeURIComponent, decodeURIComponent };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/js/dailyReview.js'), 'utf8'), sandbox, { filename: 'dailyReview.js' });
    const page = win.DailyReviewPage;
    const review = { reviewDate: '2026-12-28', context: { meta: { reviewDate: '2026-12-28', completeness: 83 }, market: { breadth: null, quote: null }, news: [] } };
    const ver = { version: 1, completeness: { score: 83 }, llm: { ok: false, error: 'HTTP 429 限流' }, context: review.context };
    assert.strictEqual(page._gapSummary(review, ver), 'breadth=null、quote=null、completeness=83');
    const bar = page._llmBar(review, ver);
    assert.ok(bar.includes('AI 分析失败 · 当日数据快照，非分析'));
    assert.ok(bar.includes('breadth=null') && bar.includes('quote=null') && bar.includes('completeness=83'));
    const fiveUnrelated = ['美股三大指数收涨，英伟达创新高', '欧洲央行维持利率不变', '国际油价大涨，布伦特原油走高', '日经225指数收盘上涨1.2%', '特朗普宣布新的关税措施'];
    const hist1225 = ['中国人民银行与哈萨克斯坦国家银行举行中哈合作委员会金融合作分委会第十四次会议', '上交所年报预约披露时间出炉 璞源材料拔得头筹', 'A股三大股指收涨：AI安全板块全天领跑，超4700股飘红', '收盘|创业板指涨1.15% 网络安全板块爆发', '收评：沪指涨0.1% 海南自贸概念走强'];
    const md = page._snapshotMarkdown({ meta: { reviewDate: '2026-12-28' }, market: { breadth: null, quote: null }, news: fiveUnrelated.concat(hist1225, ['美联储宣布降息，A股投资者关注外资动向']).map(t => ({ title: t, source: '快讯' })) }, 'breadth=null、quote=null、completeness=83');
    assert.ok(md.includes('⚠️ AI 分析失败 · 当日数据快照，非分析'));
    assert.ok(md.includes('数据缺口：breadth=null、quote=null、completeness=83'));
    for (const t of fiveUnrelated) assert.ok(!md.includes(t), '无关快讯不应出现：' + t);
    assert.ok(!md.includes('美联储宣布降息'));
    const mdNorm = md.replace(/／/g, '|');
    for (const t of hist1225) assert.ok(mdNorm.includes(t), '12-25历史有效样本应保留：' + t);
    assert.ok(md.includes('## 消息面（5 条）') || md.includes('## 消息面(5 条)'), '只列保留的5条，不凑12条');
    const empty = page._snapshotMarkdown({ meta: { reviewDate: '2026-12-28' }, market: { breadth: null, quote: null }, news: fiveUnrelated.map(t => ({ title: t })) }, 'breadth=null、quote=null、completeness=83');
    assert.ok(!empty.includes('## 消息面'), '无相关消息应省略消息面段');
  });

  console.log('== 防降级守卫两路径（实际函数 + 临时隔离目录） ==');
  await test('runReview 与 backfillDragonTiger 在 cur.llm.ok=true + gen.ok=false 时不覆盖原有效版', async () => {
    const os = require('os');
    const savedEnv = { out: process.env.EXAM_OUTSOURCE, m008: process.env.EXAM_M008_LOCAL_CARD, rev: process.env.SA_REVIEW_DIR };
    process.env.EXAM_OUTSOURCE = 'off';
    process.env.EXAM_M008_LOCAL_CARD = 'on';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa149-guard-'));
    process.env.SA_REVIEW_DIR = tmp;
    const stub = (rel, exports) => {
      const p = require.resolve(path.join(ROOT, rel));
      require.cache[p] = { id: p, filename: p, loaded: true, exports };
      return p;
    };
    let genResult = { ok: false, degraded: true, markdown: 'DEGRADED_SNAPSHOT_SHOULD_NOT_WRITE', model: 'glm-5.4', modelAttempted: ['glm-5.4'], error: 'mock degraded', elapsedMs: 1, contentChars: 0 };
    stub('lib/reviewContext.js', {
      SCHEMA_VERSION: 'test-schema', CONTEXT_VERSION: 'test-context',
      build: (args) => ({ meta: { reviewDate: args.date, completeness: 83 }, market: { breadth: null, quote: null }, news: [] }),
      toDataSnapshotMarkdown: () => 'SNAPSHOT', lhbBlock: (H, d) => ({ available: true, count: H.count, asOf: d, source: H.source || 'stub' }),
    });
    stub('lib/reviewLlm.js', { generate: async () => genResult });
    stub('lib/tradeCalendar.js', { ensureImported() {}, isTradingDay: () => ({ is_trading_day: true, day_type: '交易日' }) });
    stub('lib/reviewEngines.js', { analyze: () => ({ schemaVersion: 'test-engine' }), num: v => (v == null ? null : Number(v)), pct: v => (v == null ? null : v + '%'), signed: v => String(v) });
    stub('lib/topicEngines.js', { analyzeTopics: () => ({}), SCHEMA_VERSION: 'test-topic' });
    stub('lib/stockReview.js', { poolMarksSummary: () => null });
    stub('lib/cnTradingCalendar.js', { previousTradingDay: () => null });
    stub('lib/stockData.js', { getMarketOverview: async () => ({ index: [{ name: '上证指数', price: 3000, changePct: 0.5 }], indices: [], sectorDate: '2026-12-28' }) });
    stub('lib/marketEmotionData.js', { getMarketEmotionData: async () => ({ date: '2026-12-28', breadth: { date: '2026-12-28', up: 1000, down: 500 }, mainFund: { date: '2026-12-28', mainNetToday: 1 } }) });
    stub('lib/boardReviewData.js', {
      clearCache() {},
      getLhbOnly: async () => ({ lhb: { ok: true, count: 2, source: 'stub', asOf: '2026-12-28' } }),
      getBoardReviewData: async () => ({
        ladder: { ok: true, source: 'stub' }, lhb: { ok: true, count: 1, source: 'stub', asOf: '2026-12-28' },
        prevPool: { ok: true, source: 'stub' }, sectors: { ok: true, top: [], source: 'stub' }, activity: { ok: true, source: 'stub' },
        historySeries: [{ date: '2026-12-25' }],
      }),
    });
    stub('lib/sectorCapitalFlow.js', { getSectorCapitalFlow: async () => ({ ok: true, date: '2026-12-28', inflowTop: [], outflowTop: [] }) });
    stub('lib/marketLogDb.js', { searchMarketLog: () => ({ records: [], total: 0, facets: {} }) });
    stub('lib/newsSearch.js', { getHotNews: async () => ({ items: [], source: 'stub', updated: '2026-12-28' }) });
    stub('lib/feedFallback.js', { readNews: () => null });
    const svcPath = require.resolve(path.join(ROOT, 'lib/reviewService.js'));
    delete require.cache[svcPath];
    const svc = require(svcPath);
    const makeDoc = () => ({
      reviewDate: '2026-12-28', schemaVersion: 'test-schema', status: 'ok', currentVersion: 1,
      stage: 'formal', dragonTigerStatus: 'pending', updatedAt: '2026-12-28T08:00:00.000Z',
      versions: [{
        version: 1, stage: 'formal', dragonTigerStatus: 'pending', generatedAt: '2026-12-28T08:00:00.000Z',
        llm: { ok: true, model: 'glm-5.4', error: null }, completeness: { score: 100 },
        context: { meta: { reviewDate: '2026-12-28' }, market: { breadth: null, quote: null }, news: [] },
        markdown: 'ORIGINAL_AI_MARKDOWN', sources: [],
      }],
    });
    const file = path.join(tmp, '2026-12-28.json');
    try {
      fs.writeFileSync(file, JSON.stringify(makeDoc()), 'utf8');
      const r1 = await svc.runReview({ date: '2026-12-28', force: true, trigger: 'test' });
      assert.strictEqual(r1.action, 'skipped', JSON.stringify(r1));
      assert.strictEqual(r1.version, 1);
      const d1 = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(d1.currentVersion, 1);
      assert.strictEqual(d1.versions.length, 1);
      assert.strictEqual(d1.versions[0].markdown, 'ORIGINAL_AI_MARKDOWN');

      fs.writeFileSync(file, JSON.stringify(makeDoc()), 'utf8');
      const r2 = await svc.backfillDragonTiger('2026-12-28', { trigger: 'test' });
      assert.strictEqual(r2.action, 'skipped', JSON.stringify(r2));
      assert.strictEqual(r2.version, 1);
      const d2 = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(d2.currentVersion, 1);
      assert.strictEqual(d2.versions.length, 1);
      assert.strictEqual(d2.versions[0].markdown, 'ORIGINAL_AI_MARKDOWN');
      assert.strictEqual(d2.lastBackfillAttempt, undefined);
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
      if (savedEnv.out === undefined) delete process.env.EXAM_OUTSOURCE; else process.env.EXAM_OUTSOURCE = savedEnv.out;
      if (savedEnv.m008 === undefined) delete process.env.EXAM_M008_LOCAL_CARD; else process.env.EXAM_M008_LOCAL_CARD = savedEnv.m008;
      if (savedEnv.rev === undefined) delete process.env.SA_REVIEW_DIR; else process.env.SA_REVIEW_DIR = savedEnv.rev;
    }
  });

  delete global.fetch; delete global.document; delete global.window;
  console.log('\n== 汇总 == passed=' + passed + ' failed=' + failures.length);
  if (failures.length) process.exit(1);
  process.exit(0);
}
main().catch(e => { console.error(e && e.stack || e); process.exit(1); });