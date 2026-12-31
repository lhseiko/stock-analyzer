/**
 * scripts/test_151_stock_review_degraded_retry.js — 第151条「个股复盘降级」零网络测试
 * ---------------------------------------------------------------------------
 * 覆盖 02 v3 S5(b) #1–#7 与 A1–A6：
 *   - 纯函数/幂等（含异常 retryCount 归 1、PIN、过期 schema、failed 分支不变）
 *   - 真路径：旧降级缓存→重生成成功；连续伪失败到 2 封顶；旧文件迁移；retryRound 仅 summary
 *   - modelAttempted 成功/失败双路径与 normalize
 *   - 调度器运行时：watchlist/pool 独立、去重、不递归、batch-running、EXAM_OUTSOURCE、默认 shortCircuit
 *   - server.js 两处接线静态断言 + vm 执行装配块（H3 防假阳性）+ 全文裸标识符扫描
 *
 * 零网络、零业务模型：临时目录 + 假配置 + 桩 callLLM；不写真实 data/stock-reviews 与配置。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const REAL_REVIEW_FILES = ['601318', '603288', '600909'].map(sym => {
  const f = path.join(ROOT, 'data', 'stock-reviews', sym, '2026-12-28.json');
  return { f, hash: fs.existsSync(f) ? require('crypto').createHash('sha1').update(fs.readFileSync(f)).digest('hex') : null };
});
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-test-151-'));
const TMP_DATA = path.join(TMP_ROOT, 'stock-reviews');
const TMP_MARKET = path.join(TMP_ROOT, 'reviews');
fs.mkdirSync(TMP_DATA, { recursive: true });
fs.mkdirSync(TMP_MARKET, { recursive: true });

process.env.SA_STOCK_REVIEW_DIR = TMP_DATA;
process.env.SA_REVIEW_DIR = TMP_MARKET;
process.env.SA_REVIEW_SKIP_CALENDAR = '1';
delete process.env.SA_STOCK_REVIEW_SCHEMA_PIN;
delete process.env.EXAM_OUTSOURCE;

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name); }
}
function section(t) { console.log('\n== ' + t + ' =='); }
function flush() { return new Promise(r => setImmediate(r)); }

const stockReview = require(path.join(ROOT, 'lib', 'stockReview.js'));
const store = require(path.join(ROOT, 'lib', 'store.js'));
const llm = require(path.join(ROOT, 'lib', 'ai', 'llm.js'));
const aiConfig = require(path.join(ROOT, 'lib', 'ai', 'config.js'));
const { createStockReviewRetryScheduler, RETRY_DELAY_MS } = require(path.join(ROOT, 'lib', 'stockReviewRetry.js'));

const origCallLLM = llm.callLLM;
const origPickModelFor = llm.pickModelFor;
const origLoadConfig = aiConfig.loadConfig;
const origFetch = global.fetch;

let fetchCalls = 0;
global.fetch = async () => { fetchCalls++; throw new Error('网络已被测试守卫阻断'); };
llm.pickModelFor = () => ({ model: 'fake-model' });
aiConfig.loadConfig = () => ({ provider: 'qwen', apiKey: 'test-key', modelLocal: 'fake-model', modelWeb: 'fake-model', modelBackup: 'fake-backup' });

let callLLMCount = 0;
let llmHandler = async () => '默认不应被调用';
llm.callLLM = async (...args) => {
  callLLMCount++;
  return llmHandler(...args);
};

const GOOD_MD = '# 测试复盘\n\n**一、今天发生了什么**\n事实：测试。\n\n**二、这意味着什么**\n判断：测试。\n\n**三、之后会怎么样**\n验证：测试。\n\n**四、什么情况下不成立**\n不成立：测试。';

function baseContext(symbol, date) {
  return {
    meta: { reviewDate: date, dataGaps: [], dataNotes: [] },
    stock: { symbol, name: '测试股' },
    historical: true,
  };
}

function reviewFile(symbol, date) {
  return path.join(TMP_DATA, symbol, date + '.json');
}
function writeRec(symbol, date, rec) {
  fs.mkdirSync(path.join(TMP_DATA, symbol), { recursive: true });
  fs.writeFileSync(reviewFile(symbol, date), JSON.stringify(rec, null, 2), 'utf8');
}
function readRec(symbol, date) {
  return JSON.parse(fs.readFileSync(reviewFile(symbol, date), 'utf8'));
}
function degradedRec(symbol, date, extraLlm) {
  return {
    schemaVersion: stockReview.SCHEMA_VERSION, symbol, name: '测试股', date,
    createdAt: '2026-01-01T00:00:00.000Z',
    llm: Object.assign({
      degraded: true, model: 'fake-model', error: '旧超时', elapsedMs: 300000,
      contentChars: 0, forbiddenHit: [],
    }, extraLlm || {}),
    markdown: '旧降级快照', marks: null,
  };
}

(async () => {
  try {
    /* ══════════ #1 纯函数 / 幂等 ══════════ */
    section('#1 纯函数 / 幂等（含异常 retryCount 归 1、PIN、过期、failed）');
    {
      const D = stockReview.degradedRetryCount;
      ok(D(null) === 0 && D({ llm: { degraded: false } }) === 0, '非降级记录返回 0');
      ok(D({ llm: { degraded: true } }) === 1, '旧降级缺 retryCount 按已尝试一次=1 迁移');
      ok(D({ llm: { degraded: true, retryCount: 1 } }) === 1, '合法 retryCount=1 返回 1');
      ok(D({ llm: { degraded: true, retryCount: 2 } }) === 2, '合法 retryCount=2 返回 2');
      ok(D({ llm: { degraded: true, retryCount: 0 } }) === 1, '异常 retryCount=0 归 1');
      ok(D({ llm: { degraded: true, retryCount: -2 } }) === 1, '负数 retryCount 归 1');
      ok(D({ llm: { degraded: true, retryCount: 1.5 } }) === 1, '非整数 retryCount 归 1');
      ok(D({ llm: { degraded: true, retryCount: NaN } }) === 1, 'NaN retryCount 归 1');
      ok(D({ llm: { degraded: true, retryCount: Infinity } }) === 1, 'Infinity retryCount 归 1');
      ok(D({ llm: { degraded: true, retryCount: '2' } }) === 1, '字符串 retryCount 非有限整数归 1');

      ok(stockReview.nextRetryCount(null, { degraded: true }) === 1, 'nextRetryCount 首次降级=1');
      ok(stockReview.nextRetryCount({ llm: { degraded: true, retryCount: 1 } }, { degraded: true }) === 2, 'nextRetryCount 已 1 再失败=2');
      ok(stockReview.nextRetryCount({ llm: { degraded: true, retryCount: 2 } }, { degraded: false }) === 0, 'nextRetryCount 成功清 0');

      const N = stockReview.normalizeModelAttempted;
      ok(JSON.stringify(N(['fake-model', ' fake-backup ', 'fake-model', '', null], 'x')) === JSON.stringify(['fake-model', 'fake-backup']), 'normalizeModelAttempted 去空去重保序');
      ok(JSON.stringify(N([], 'fake-model')) === JSON.stringify(['fake-model']), 'normalizeModelAttempted 空回退首模型');
      ok(JSON.stringify(N([], '')) === JSON.stringify([]), 'normalizeModelAttempted 无输入无 fallback 返回 []');
      ok(JSON.stringify(N('not-array', 'fake-model')) === JSON.stringify(['fake-model']), 'normalizeModelAttempted 非数组走 fallback');

      const d = '2026-12-28';
      writeRec('600010', d, { schemaVersion: stockReview.SCHEMA_VERSION, symbol: '600010', date: d, llm: { degraded: false } });
      ok(stockReview.batchIdempotency('600010', d, false) === 'skip', '成功记录仍 skip');

      writeRec('600011', d, degradedRec('600011', d));
      ok(stockReview.batchIdempotency('600011', d, false) === 'degraded-retry', '旧降级缺 retryCount → degraded-retry');
      writeRec('600012', d, degradedRec('600012', d, { retryCount: 1 }));
      ok(stockReview.batchIdempotency('600012', d, false) === 'degraded-retry', 'retryCount=1 → degraded-retry');
      writeRec('600013', d, degradedRec('600013', d, { retryCount: 2 }));
      ok(stockReview.batchIdempotency('600013', d, false) === 'degraded-retry-limit', 'retryCount=2 → degraded-retry-limit');
      writeRec('600014', d, degradedRec('600014', d, { retryCount: 0 }));
      ok(stockReview.batchIdempotency('600014', d, false) === 'degraded-retry', '异常 retryCount=0 → degraded-retry（不多给一次）');

      writeRec('600015', d, { schemaVersion: 'stock-review-old-x', symbol: '600015', date: d, llm: { degraded: true, retryCount: 1 } });
      ok(stockReview.batchIdempotency('600015', d, false) === 'go', '过期 schema → go');
      ok(stockReview.batchIdempotency('609999', d, false) === 'go', '无文件 → go');

      writeRec('600016', d, { schemaVersion: stockReview.SCHEMA_VERSION, symbol: '600016', date: d, status: 'failed', attempt: 1 });
      ok(stockReview.batchIdempotency('600016', d, false) === 'go', 'failed attempt=1 语义不变 → go');
      writeRec('600017', d, { schemaVersion: stockReview.SCHEMA_VERSION, symbol: '600017', date: d, status: 'failed', attempt: 2 });
      ok(stockReview.batchIdempotency('600017', d, false) === 'retry-limit', 'failed attempt=2 语义不变 → retry-limit');
      ok(stockReview.batchIdempotency('600013', d, true) === 'go', 'force → go 绕过自动封顶');

      process.env.SA_STOCK_REVIEW_SCHEMA_PIN = '1';
      ok(stockReview.batchIdempotency('600012', d, false) === 'skip', 'PIN 只读：降级未封顶也 skip');
      ok(stockReview.batchIdempotency('600015', d, false) === 'skip', 'PIN 只读：过期 schema 也按允许命中 skip');
      delete process.env.SA_STOCK_REVIEW_SCHEMA_PIN;
    }

    /* ══════════ #2 真路径：旧降级缓存 → 重生成 ══════════ */
    section('#2 真路径：旧降级缓存不误放行 / retryDegraded 真调用取数→LLM→写盘');
    {
      const sym = '601318', d = '2026-12-28', oldCreated = '2026-01-01T00:00:00.000Z';
      writeRec(sym, d, degradedRec(sym, d, { retryCount: 1 }));
      stockReview.__setTestHooks({ buildContext: async (s, o) => baseContext(s, o.date), watchlistRows: [{ symbol: sym, name: '测试股' }] });

      callLLMCount = 0;
      const cached = await stockReview.generateReview(sym, { date: d });
      ok(cached.createdAt === oldCreated && cached.llm.degraded === true, '非 force 不带 retryDegraded 仍返回旧缓存');
      ok(callLLMCount === 0, '非 force 不带 retryDegraded 不调用模型');

      let readsAtBuild = -1;
      let targetReads = 0;
      const targetFile = reviewFile(sym, d);
      const origRead = store.readJsonSafe;
      const origBuild = stockReview.__setTestHooks ? null : null;
      store.readJsonSafe = function (f, fb) { if (String(f) === String(targetFile)) targetReads++; return origRead.call(this, f, fb); };
      stockReview.__setTestHooks({
        buildContext: async (s, o) => { readsAtBuild = targetReads; return baseContext(s, o.date); },
        watchlistRows: [{ symbol: sym, name: '测试股' }],
      });

      callLLMCount = 0;
      let sawLlmOpts = null;
      llmHandler = async (_p, _k, _m, _msgs, opts) => {
        sawLlmOpts = opts;
        opts.__modelAttempted = ['fake-model', 'fake-backup'];
        return GOOD_MD;
      };
      const rec = await stockReview.generateReview(sym, { date: d, retryDegraded: true });
      ok(callLLMCount === 1, 'retryDegraded:true 真路径调用 callLLM 恰 1 次');
      ok(sawLlmOpts && sawLlmOpts.webSearch === false, 'llmOpts 仍 webSearch:false（既有口径不变）');
      ok(rec.llm.degraded === false, '重生成成功：degraded=false');
      ok(rec.llm.contentChars > 0, '重生成成功：contentChars>0');
      ok(rec.llm.retryCount === 0, '成功写盘 retryCount=0');
      ok(rec.createdAt !== oldCreated && rec.createdAt === readRec(sym, d).createdAt, 'createdAt 已更新并落盘');
      ok(readsAtBuild === 1, '缓存放行同一引用直传：进入取数前旧文件仅读 1 次（无二次读盘）');
      ok(rec.llm.model === 'fake-model', 'llm.model 保持首选模型');
      ok(JSON.stringify(rec.llm.modelAttempted) === JSON.stringify(['fake-model', 'fake-backup']), 'llm.modelAttempted 保留实际尝试链');
      ok(stockReview.batchIdempotency(sym, d, false) === 'skip', '成功后批量幂等返回 skip');
      store.readJsonSafe = origRead;

      // runWatchlistBatch 首回合（idem==='degraded-retry'）直接传 retryDegraded 重生成
      const sym2 = '600909';
      writeRec(sym2, d, degradedRec(sym2, d, { retryCount: 1 }));
      stockReview.__setTestHooks({ buildContext: async (s, o) => baseContext(s, o.date), watchlistRows: [{ symbol: sym2, name: '测试股' }] });
      callLLMCount = 0;
      let batchSawOpts = null;
      llmHandler = async (_p, _k, _m, _msgs, opts) => { batchSawOpts = opts; return GOOD_MD; };
      const sum = await stockReview.runWatchlistBatch(d);
      ok(callLLMCount === 1 && sum.generated === 1 && sum.degraded === 0, 'runWatchlistBatch 首回合对旧降级自动重生成成功');
      ok(batchSawOpts && batchSawOpts.webSearch === false && batchSawOpts.timeoutMs === 300000, '批量路径参数保持原超时与 webSearch');
      ok(readRec(sym2, d).llm.retryCount === 0 && readRec(sym2, d).llm.degraded === false, '批量重生成成功后封装 retryCount=0/degraded=false');
      callLLMCount = 0;
      const sum2 = await stockReview.runWatchlistBatch(d);
      ok(callLLMCount === 0 && sum2.skipped === 1, '成功后再次批量 skip，不再调模型');
    }

    /* ══════════ #3 降级封顶真路径 ══════════ */
    section('#3 降级封顶真路径：1→2 后 degraded-retry-limit');
    {
      const sym = '603288', d = '2026-12-28';
      writeRec(sym, d, degradedRec(sym, d, { retryCount: 1 }));
      stockReview.__setTestHooks({ buildContext: async (s, o) => baseContext(s, o.date), watchlistRows: [{ symbol: sym, name: '测试股' }] });
      let n = 0;
      llmHandler = async () => { n++; const e = new Error('模拟降级'); e.modelAttempted = ['fake-model', 'fake-backup']; throw e; };
      callLLMCount = 0;
      const s1 = await stockReview.runWatchlistBatch(d);
      const r1 = readRec(sym, d);
      ok(callLLMCount === 1 && n === 1, '第一次批量重试调用 callLLM 1 次');
      ok(r1.llm.degraded === true && r1.llm.retryCount === 2, '失败写盘 degraded=true / retryCount=2');
      ok(JSON.stringify(r1.llm.modelAttempted) === JSON.stringify(['fake-model', 'fake-backup']), '失败记录 modelAttempted 保留链（末项为兜底）');
      ok(r1.llm.contentChars === 0 && s1.degraded === 1, '失败降级 contentChars=0 且 summary.degraded=1');
      const s2 = await stockReview.runWatchlistBatch(d);
      ok(callLLMCount === 1 && n === 1, '封顶后第二次批量不再调用模型');
      ok(s2.skipped === 1 && s2.skipReasons['degraded-retry-limit'] === 1, '封顶计入 skipped + skipReasons[degraded-retry-limit]=1');
    }

    /* ══════════ #4 旧文件迁移 / retryRound summary ══════════ */
    section('#4 旧文件缺 retryCount 迁移 + retryRound 仅 summary');
    {
      const d = '2026-12-28';
      writeRec('600000', d, degradedRec('600000', d));
      stockReview.__setTestHooks({ buildContext: async (s, o) => baseContext(s, o.date), watchlistRows: [{ symbol: '600000', name: '测试股' }] });
      llmHandler = async () => GOOD_MD;
      callLLMCount = 0;
      const s1 = await stockReview.runWatchlistBatch(d, { retryRound: true });
      ok(callLLMCount === 1 && s1.retryRound === true, '旧缺字段降级允许再自动试一次并成功');
      ok(readRec('600000', d).llm.retryCount === 0, '旧文件迁移成功 retryCount=0');
      const s1b = await stockReview.runWatchlistBatch(d);
      ok(s1b.retryRound === false, '普通批量 summary.retryRound=false');

      writeRec('600001', d, degradedRec('600001', d));
      stockReview.__setTestHooks({ buildContext: async (s, o) => baseContext(s, o.date), watchlistRows: [{ symbol: '600001', name: '测试股' }] });
      llmHandler = async () => { const e = new Error('旧文件再失败'); e.modelAttempted = ['fake-model', 'fake-backup']; throw e; };
      callLLMCount = 0;
      await stockReview.runWatchlistBatch(d);
      ok(callLLMCount === 1 && readRec('600001', d).llm.retryCount === 2, '旧缺字段降级再失败写 retryCount=2');
      llmHandler = async () => GOOD_MD;
      const s2 = await stockReview.runWatchlistBatch(d);
      ok(callLLMCount === 1 && s2.skipped === 1 && s2.skipReasons['degraded-retry-limit'] === 1, '旧文件迁移到 2 后下一轮跳过');
    }

    /* ══════════ #5 modelAttempted 成功/失败双路径 ══════════ */
    section('#5 modelAttempted 成功/失败双路径');
    {
      const d = '2026-12-28';
      stockReview.__setTestHooks({ buildContext: async (s, o) => baseContext(s, o.date) });

      // 成功且桩不写 __modelAttempted → 回退首模型
      llmHandler = async () => GOOD_MD;
      const rOk = await stockReview.generateReview('600002', { date: d, force: true });
      ok(rOk.llm.model === 'fake-model' && JSON.stringify(rOk.llm.modelAttempted) === JSON.stringify(['fake-model']), '成功无尝试链时 modelAttempted 回退首模型');
      ok(rOk.llm.retryCount === 0, '首次成功 retryCount=0');

      // 失败且无 e.modelAttempted → 回退首模型
      llmHandler = async () => { throw new Error('无链失败'); };
      const rBad = await stockReview.generateReview('600003', { date: d, force: true });
      ok(rBad.llm.degraded === true && rBad.llm.retryCount === 1, '首次降级 retryCount=1');
      ok(rBad.llm.model === 'fake-model' && JSON.stringify(rBad.llm.modelAttempted) === JSON.stringify(['fake-model']), '失败无异常链时 modelAttempted 回退首模型');

      // 失败带异常链
      llmHandler = async () => { const e = new Error('带链失败'); e.modelAttempted = ['fake-model', 'fake-backup']; throw e; };
      const rBad2 = await stockReview.generateReview('600004', { date: d, force: true });
      ok(JSON.stringify(rBad2.llm.modelAttempted) === JSON.stringify(['fake-model', 'fake-backup']) && rBad2.llm.model === 'fake-model', '失败带异常链：modelAttempted 记实际链，model 仍首选');
      ok(rBad2.llm.retryCount === 1, '首次降级带链 retryCount=1');

      // 手动 force 对已有封顶再失败：不被阻断但计数继续到 3（手动显式重跑可超自动上限）
      llmHandler = async () => { const e = new Error('手动再失败'); e.modelAttempted = ['fake-model']; throw e; };
      const rForce = await stockReview.generateReview('600004', { date: d, force: true });
      ok(rForce.llm.degraded === true && rForce.llm.retryCount === 2, '手动 force 降级继续累加（1→2，不阻断）');
      const rForce2 = await stockReview.generateReview('600004', { date: d, force: true });
      ok(rForce2.llm.degraded === true && rForce2.llm.retryCount === 3, '手动 force 成功路径外也可显式超过自动上限（不阻断但计入）');
      ok(stockReview.batchIdempotency('600004', d, false) === 'degraded-retry-limit', '达到 ≥2 后自动路径判定 limit 不再调模型');
    }

    /* ══════════ #6 调度器运行时单测 ══════════ */
    section('#6 调度器运行时：两 runner 独立/去重/不递归/闸门/batch-running/默认 shortCircuit');
    {
      ok(RETRY_DELAY_MS === 60000, 'RETRY_DELAY_MS=60000');

      function mkTimer() {
        const timers = [];
        return { timers, setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; } };
      }
      const calls = [];
      const logs = [];
      const warns = [];
      const tm = mkTimer();
      let short = false;
      let runnerResult = { generated: 1, degraded: 0, skipped: 0, failed: 0, retryRound: true, skipReasons: {} };
      const sched = createStockReviewRetryScheduler({
        runWatchlist: async (d) => { calls.push(['watchlist', d]); return runnerResult; },
        runPool: async (d) => { calls.push(['pool', d]); return runnerResult; },
        setTimeout: tm.setTimeout,
        shortCircuit: () => short,
        log: (m) => logs.push(String(m)),
        warn: (m) => warns.push(String(m)),
      });
      ok(sched.schedule('bad', '2026-12-28') === false && tm.timers.length === 0, '非法 kind 返回 false 不排程');
      ok(sched.schedule('watchlist', '2026-12-28') === true && tm.timers.length === 1 && tm.timers[0].delay === 60000, 'watchlist 首次排程 true 且延迟 60000');
      ok(sched.schedule('watchlist', '2026-12-28') === false && tm.timers.length === 1, '同 kind+date 去重返回 false 不新增定时器');
      ok(sched.schedule('pool', '2026-12-28') === true && tm.timers.length === 2, 'pool 同日期独立排程');
      tm.timers[0].fn(); await flush();
      ok(calls.length === 1 && calls[0][0] === 'watchlist' && calls[0][1] === '2026-12-28', 'watchlist 到点只调 runWatchlist');
      ok(logs.some(l => l.includes('[个股复盘][降级自动重试轮]') && l.includes('kind=watchlist') && l.includes('retryRound=true') && l.includes('generated=1')), 'watchlist 汇总日志含固定前缀/kind/retryRound/计数');
      ok(tm.timers.length === 2, '回调执行后不新增定时器（不递归）');
      tm.timers[1].fn(); await flush();
      ok(calls.length === 2 && calls[1][0] === 'pool', 'pool 到点只调 runPool');
      ok(path.basename('lib/stockReviewRetry.js') === 'stockReviewRetry.js' && typeof createStockReviewRetryScheduler === 'function', '调度器独立模块导出可用');

      // batch-running 日志且不递归
      logs.length = 0; calls.length = 0; runnerResult = { generated: 0, degraded: 0, skipped: 2, failed: 0, retryRound: true, skipReasons: { 'batch-running': 2 } };
      const tm2 = mkTimer();
      const sched2 = createStockReviewRetryScheduler({
        runWatchlist: async () => runnerResult, runPool: async () => runnerResult,
        setTimeout: tm2.setTimeout, shortCircuit: () => false, log: (m) => logs.push(String(m)), warn: () => {},
      });
      sched2.schedule('watchlist', '2026-12-28'); tm2.timers[0].fn(); await flush();
      ok(logs.some(l => l.includes('撞 batch-running 跳过 2 只，本轮不二次补偿')) && tm2.timers.length === 1, 'batch-running 日志含不二次补偿且无二次定时器');

      // 仍降级日志
      logs.length = 0; runnerResult = { generated: 0, degraded: 1, skipped: 0, failed: 0, retryRound: true, skipReasons: {} };
      const tm3 = mkTimer();
      const sched3 = createStockReviewRetryScheduler({
        runPool: async () => runnerResult, runWatchlist: async () => runnerResult,
        setTimeout: tm3.setTimeout, shortCircuit: () => false, log: (m) => logs.push(String(m)), warn: () => {},
      });
      sched3.schedule('pool', '2026-12-28'); tm3.timers[0].fn(); await flush();
      ok(logs.some(l => l.includes('重试后仍降级 1 只，不递归再试')), '仍降级日志含不递归再试');

      // 注入 shortCircuit 到点真跳过
      logs.length = 0; calls.length = 0; short = true; runnerResult = { generated: 1, degraded: 0, skipped: 0, failed: 0, retryRound: true, skipReasons: {} };
      const tm4 = mkTimer();
      const sched4 = createStockReviewRetryScheduler({
        runWatchlist: async (d) => { calls.push(['watchlist', d]); return runnerResult; }, runPool: async (d) => { calls.push(['pool', d]); return runnerResult; },
        setTimeout: tm4.setTimeout, shortCircuit: () => true, log: (m) => logs.push(String(m)), warn: (m) => warns.push(String(m)),
      });
      sched4.schedule('watchlist', '2026-12-28'); tm4.timers[0].fn(); await flush();
      ok(calls.length === 0 && logs.some(l => l.includes('跳过：EXAM_OUTSOURCE=on')), '到点 shortCircuit 为真：不调 runner，日志含 EXAM_OUTSOURCE=on');

      // 默认 shortCircuit 实测（H3 回归）：不传覆写，走 lib 内限定 require
      delete process.env.EXAM_OUTSOURCE;
      const tm5 = mkTimer(); const logs5 = []; const calls5 = []; const warns5 = [];
      const sched5 = createStockReviewRetryScheduler({
        runWatchlist: async (d) => { calls5.push(['watchlist', d]); return { generated: 1, degraded: 0, skipped: 0, failed: 0, retryRound: true, skipReasons: {} }; },
        runPool: async (d) => { calls5.push(['pool', d]); return { generated: 0, degraded: 0, skipped: 0, failed: 0, retryRound: true, skipReasons: {} }; },
        setTimeout: tm5.setTimeout, log: (m) => logs5.push(String(m)), warn: (m) => warns5.push(String(m)),
      });
      sched5.schedule('watchlist', '2026-12-28'); tm5.timers[0].fn(); await flush();
      ok(calls5.length === 1 && calls5[0][0] === 'watchlist' && warns5.length === 0, '默认 shortCircuit（off）可调用并执行 runner，无 ReferenceError');
      process.env.EXAM_OUTSOURCE = 'on';
      const tm6 = mkTimer(); const logs6 = []; const calls6 = []; const warns6 = [];
      const sched6 = createStockReviewRetryScheduler({
        runWatchlist: async (d) => { calls6.push(['watchlist', d]); return {}; }, runPool: async (d) => { calls6.push(['pool', d]); return {}; },
        setTimeout: tm6.setTimeout, log: (m) => logs6.push(String(m)), warn: (m) => warns6.push(String(m)),
      });
      sched6.schedule('watchlist', '2026-12-28'); tm6.timers[0].fn(); await flush();
      ok(calls6.length === 0 && logs6.some(l => l.includes('EXAM_OUTSOURCE=on')) && warns6.length === 0, '默认 shortCircuit（on）到点跳过且不调 runner');
      delete process.env.EXAM_OUTSOURCE;
    }

    /* ══════════ #7 server.js 接线静态 + H3 vm 运行时 ══════════ */
    section('#7 server.js 两处接线 + H3 vm 装配块 + 全文裸标识符扫描');
    {
      const sv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
      const lib = fs.readFileSync(path.join(ROOT, 'lib', 'stockReview.js'), 'utf8');

      const idxW = sv.indexOf('stockReview.runWatchlistBatch(today)');
      const idxP = sv.indexOf('stockReview.runPoolBatch(today)');
      ok(idxW > 0 && idxP > 0, 'server.js 保留 15:30 runWatchlistBatch(today) 与 20:35 runPoolBatch(today)');
      const blockW = sv.slice(idxW, idxW + 900);
      const blockP = sv.slice(idxP, idxP + 900);
      ok(blockW.includes('s.degraded > 0') && blockW.includes("scheduleStockReviewRetry('watchlist', today)"), '15:30 块有降级才 schedule(watchlist,today)');
      ok(blockP.includes('s.degraded > 0') && blockP.includes("scheduleStockReviewRetry('pool', today)"), '20:35 块有降级才 schedule(pool,today)');
      ok(!blockW.includes("scheduleStockReviewRetry('pool'") && !blockP.includes("scheduleStockReviewRetry('watchlist'"), '两处不互调 runner kind');

      const createMarker = "const { createStockReviewRetryScheduler } = require('./lib/stockReviewRetry');";
      const cStart = sv.indexOf(createMarker);
      ok(cStart > 0, 'server.js 引入 createStockReviewRetryScheduler');
      const declStart = sv.indexOf('const scheduleStockReviewRetry = createStockReviewRetryScheduler({', cStart);
      const declEnd = sv.indexOf('});', declStart);
      const createBlock = declStart >= 0 && declEnd > declStart ? sv.slice(declStart, declEnd + 3) : '';
      ok(createBlock.includes('stockReview.runWatchlistBatch(d, { retryRound: true })') && createBlock.includes('stockReview.runPoolBatch(d, { retryRound: true })'), '创建块分别写死两个 runner + retryRound:true');
      ok(!/\bshortCircuit\s*:/.test(createBlock), '创建块不传 shortCircuit 覆写（H3 硬约束）');

      // vm.runInNewContext 执行实际装配块
      const calls7 = [];
      const sandbox = {
        require: (p) => {
          if (p === './lib/stockReviewRetry') return {
            createStockReviewRetryScheduler: (deps) => { sandbox.__captured = deps; return { schedule: () => true }; },
          };
          throw new Error('unexpected require: ' + p);
        },
        stockReview: {
          runWatchlistBatch: (d, o) => { calls7.push(['watchlist', d, o]); return { generated: 1, degraded: 0, skipped: 0, failed: 0, retryRound: true, skipReasons: {} }; },
          runPoolBatch: (d, o) => { calls7.push(['pool', d, o]); return { generated: 1, degraded: 0, skipped: 0, failed: 0, retryRound: true, skipReasons: {} }; },
        },
        __calls: calls7,
      };
      let executed = false, execErr = null;
      const vmCode = sv.slice(cStart, declEnd + 3);
      try { vm.runInNewContext(vmCode, sandbox, { timeout: 1000 }); executed = true; } catch (e) { execErr = e; }
      ok(executed && sandbox.__captured && typeof sandbox.__captured === 'object', 'vm 实际执行 server 装配块成功（' + (execErr ? execErr.message : 'ok') + '）');
      const depsObj = sandbox.__captured || {};
      let hasShort = Object.prototype.hasOwnProperty.call(depsObj, 'shortCircuit');
      let shortOk = true;
      if (hasShort) {
        try { const r = depsObj.shortCircuit(); shortOk = typeof r === 'boolean'; } catch (e) { shortOk = false; execErr = e; }
      }
      ok(shortOk && !(execErr && /is not defined|ReferenceError/.test(String(execErr))), '装配块传入的 shortCircuit（如有）可调用且不抛 ReferenceError');
      ok(!hasShort, '当前装配块不传 shortCircuit 覆写（走 lib 默认限定 require）');

      // 不传覆写时，用真 lib/stockReviewRetry.js 默认 shortCircuit 实际驱动两次（off 执行 / on 跳过）
      delete process.env.EXAM_OUTSOURCE;
      const callsReal = [];
      const fakeTimers = [];
      const realSched = createStockReviewRetryScheduler({
        runWatchlist: depsObj.runWatchlist,
        runPool: depsObj.runPool,
        setTimeout: (fn, delay) => fakeTimers.push({ fn, delay }),
        log: () => {}, warn: () => {},
      });
      // 捕获的 runner 在 sandbox 上下文中调用会走 sandbox.stockReview stub；记录到 calls7
      realSched.schedule('watchlist', '2026-12-28');
      fakeTimers[0].fn(); await flush();
      realSched.schedule('pool', '2026-12-28');
      fakeTimers[1].fn(); await flush();
      ok(calls7.some(c => c[0] === 'watchlist' && c[2] && c[2].retryRound === true) &&
        calls7.some(c => c[0] === 'pool' && c[2] && c[2].retryRound === true),
        '真默认闸门 off：vm 装配的 watchlist/pool runner 分别被调用且都带 retryRound:true');
      process.env.EXAM_OUTSOURCE = 'on';
      const beforeOn = calls7.length;
      realSched.schedule('watchlist', '2026-12-29');
      fakeTimers[2].fn(); await flush();
      ok(calls7.length === beforeOn, '真默认闸门 on：到点跳过，不执行 vm 装配 runner');
      delete process.env.EXAM_OUTSOURCE;

      // 全文扫描所有 shortCircuitLocalM099：只允许限定 require 或同文件解构声明
      const cleaned = sv
        .replace(/require\('\.\/lib\/examGate'\)\.shortCircuitLocalM099/g, '__ALLOWED_GATE__')
        .replace(/const\s*\{\s*shortCircuitLocalM099\s*\}\s*=\s*require\('\.\/lib\/examGate'\)/g, '__ALLOWED_DECONST__');
      ok(!cleaned.includes('shortCircuitLocalM099'), 'server.js 全文无裸未绑定 shortCircuitLocalM099 调用/引用（H3 扫描）');
      ok((sv.match(/scheduleStockReviewRetry\('/g) || []).length === 2, 'server.js 仅两处 scheduleStockReviewRetry 调用（15:30 watchlist / 20:35 pool）');

      // 15:40/45/50 大盘 retry 槽未被改（该 kind==='retry' 段不出现个股自动重试调度）
      const rStart = sv.indexOf("if (slot.kind === 'retry')");
      const rEnd = sv.indexOf('return;', rStart);
      const rBlock = rStart >= 0 ? sv.slice(rStart, rStart + 1600) : '';
      ok(rStart > 0 && !rBlock.includes('scheduleStockReviewRetry'), '15:40/45/50 大盘复盘 retry 槽未被改动');

      // generateReview 调用处不含 retryRound
      const grLines = lib.split('\n').filter(l => l.includes('generateReview(rs.symbol'));
      ok(grLines.length === 2 && grLines.every(l => !l.includes('retryRound')), 'generateReview 两处批量调用均不含 retryRound');
      ok(grLines.every(l => l.includes('retryDegraded')), 'generateReview 两处批量调用均带 retryDegraded');
      ok((lib.match(/REVIEW_SCHEMA_ALLOWED\.includes\(cached\.schemaVersion\)/g) || []).length === 2, '缓存允许集合判据仍恰 2 处（既有测试契约）');
      ok(stockReview.TIMEOUT_MS === 300000 && stockReview.OVERALL_BUDGET_MS === 360000, 'TIMEOUT_MS/OVERALL_BUDGET_MS 未被修改');
    }

    /* ══════════ #8 零网络/边界守卫 ══════════ */
    section('#8 零网络与边界守卫');
    {
      ok(fetchCalls === 0, '全程 global.fetch 调用次数=0（零网络守卫）');
      const realUnchanged = REAL_REVIEW_FILES.every(({ f, hash }) => {
        const nowHash = fs.existsSync(f) ? require('crypto').createHash('sha1').update(fs.readFileSync(f)).digest('hex') : null;
        return nowHash === hash;
      });
      ok(realUnchanged, '真实 data/stock-reviews 12-28 三只文件 hash 未被本测试触碰');
      ok(TMP_DATA.startsWith(os.tmpdir()), '测试数据目录位于系统临时目录');
    }
  } catch (e) {
    fail++;
    console.error('测试异常：', e && (e.stack || e.message || e));
  } finally {
    try { stockReview.__setTestHooks(null); } catch (_) {}
    llm.callLLM = origCallLLM;
    llm.pickModelFor = origPickModelFor;
    aiConfig.loadConfig = origLoadConfig;
    global.fetch = origFetch;
    delete process.env.SA_STOCK_REVIEW_SCHEMA_PIN;
    delete process.env.EXAM_OUTSOURCE;
    delete process.env.SA_REVIEW_SKIP_CALENDAR;
    try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n===== 结果：' + pass + ' 通过 / ' + fail + ' 失败 =====');
  process.exit(fail ? 1 : 0);
})();