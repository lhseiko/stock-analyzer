#!/usr/bin/env node
/**
 * scripts/test_search_cache.js — 第 07 条 S3′ 白名单缓存离线单测（20261202）
 * ============================================================================
 * @test-scope: local  ← 声明零外网：axios 被 stub、检索通道被 spy、账本写 os.tmpdir()
 * （不写这一行会被 run_all_tests 的「出现 axios 即需网络」启发式误判成网络测试而静默跳过）
 * ============================================================================
 * 覆盖（13-任务卡 S3′ 步骤 3/4/5/6/7/8）：
 *   §1 首取正常发起并记账；同 query 二次命中：run 不再调用、getUsageCount 数值不变、
 *      outbound 日志不增长、cache-*.jsonl 出现 hit:true
 *   §2 golden 同构：首取与命中的检索事实块（去掉 asOf 行）逐字一致
 *   §3 key 组成：同 q 不同 model → 不同 key；语义参数（q/pn/page/code/market/t/key）不撞键
 *   §4 时效词：今日/最新/涨停… → 5 分钟 TTL；普通 query → 15 分钟
 *   §5 forceSearch 强刷：命中后强制再发一次
 *   §6 退避：连续失败 ≥3 次打开 5 分钟窗口，成功清零
 *   §7 静态核：volcSearch.js 内部无缓存调用（命中必须由 llm.js 短路，否则 finally 仍记出站）
 *
 * 用法：node scripts/test_search_cache.js
 * 零网络、零额度、零真实账本写入。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../lib/ai/config');
const llm = require('../lib/ai/llm');
const searchCache = require('../lib/searchCache');
const aiLog = require('../lib/aiUsageLog');
const axios = require('axios');

const MODEL = 'doubao-seed-2-1-pro-260915';
const SEARCH_TEXT = '【检索结果】沪深300 成分股调整公告：2026年12月首个交易日生效。来源：https://example.com/a';
const REAL_USAGE_FILE = path.join(__dirname, '..', 'data', 'search-usage.json');
const OUTBOUND_FILE = path.join(__dirname, '..', 'logs', `outbound-${_dateStr()}.jsonl`);
const CACHE_FILE = path.join(__dirname, '..', 'logs', `cache-${_dateStr()}.jsonl`);

function _dateStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
}

let pass = 0;
let fail = 0;
function ok(cond, msg, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + msg); }
  else { fail += 1; console.log('  ✗ ' + msg + (extra !== undefined ? '  → 实得：' + JSON.stringify(extra) : '')); }
}
function fileSize(f) { try { return fs.statSync(f).size; } catch (e) { return 0; } }
function lastLine(f) {
  try {
    const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
    return JSON.parse(lines[lines.length - 1]);
  } catch (e) { return null; }
}

// ── 0. 环境与 spy/stub ────────────────────────────────────────────────────
config.runtime.provider = 'volc';
config.runtime.searchMode = 'volc';
config.runtime.volcKey = 'test-key-not-real';
config.runtime.volcModel = MODEL;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-cache-'));
const usagePath = path.join(tmpDir, 'search-usage.json');

let runCount = 0;
let lastQuery = '';
let lastBody = null;
const realVolcRun = llm.SEARCH_CHANNELS.volc.run;
const realPost = axios.post;

llm.SEARCH_CHANNELS.volc.run = async (key, query) => {
  runCount += 1;
  lastQuery = String(query || '');
  return SEARCH_TEXT;
};
axios.post = async (url, body) => {
  lastBody = body;
  return { data: { choices: [{ message: { content: '纯推理结果（离线 stub）' } }] } };
};

function seedLedger(count) {
  const month = llm.currentMonthKey();
  const db = {};
  db[month] = { count, updatedAt: new Date().toISOString() };
  fs.writeFileSync(usagePath, JSON.stringify(db, null, 2), 'utf8');
}
function ledgerCount() { return llm.getUsageCount(usagePath); }
async function callOnce(opts) {
  runCount = 0;
  lastQuery = '';
  lastBody = null;
  return llm.callLLM('volc', 'test-key-not-real', MODEL, [
    { role: 'system', content: '你是测试助手' },
    { role: 'user', content: '以下是工作台代码采集并计算好的当日原始数据，JSON 是唯一事实来源：\n{"symbol":"601318"}' },
  ], Object.assign({ force: true, usagePath }, opts || {}));
}
function injectedBlock() {
  const msgs = (lastBody && lastBody.messages) || [];
  const sys = msgs.find((m) => m && m.role === 'system' && /联网检索到的实时资料/.test(String(m.content || '')));
  return sys ? String(sys.content) : '';
}
function stripAsOf(block) { return block.replace(/^检索时间：[^\n]*\n/, ''); }

(async () => {
  const beforeUsageExists = fs.existsSync(REAL_USAGE_FILE);
  const beforeUsageSize = beforeUsageExists ? fs.statSync(REAL_USAGE_FILE).size : -1;
  searchCache._reset();

  console.log('\n§1 首取 vs 命中：命中不记账、不发请求、不写出站，另写 cache 日志');
  let blockFirst = '';
  {
    seedLedger(450);
    await callOnce({ searchQuery: '沪深300 成分股调整公告' });
    ok(runCount === 1, '首取：channel.run 调用 1 次', runCount);
    ok(ledgerCount() === 451, '首取：450 → 451 正常记账', ledgerCount());
    blockFirst = injectedBlock();
    ok(blockFirst.includes('检索时间：'), '首取：事实块首行含「检索时间：」', blockFirst.slice(0, 40));

    const outSizeBefore = fileSize(OUTBOUND_FILE);
    const cacheSizeBefore = fileSize(CACHE_FILE);
    await callOnce({ searchQuery: '沪深300 成分股调整公告' });
    ok(runCount === 0, '命中：channel.run 不再调用', runCount);
    ok(ledgerCount() === 451, '命中：getUsageCount 数值不变（不扣 450/500）', ledgerCount());
    ok(fileSize(OUTBOUND_FILE) === outSizeBefore, '命中：不写 outbound 日志', { before: outSizeBefore, after: fileSize(OUTBOUND_FILE) });
    ok(fileSize(CACHE_FILE) > cacheSizeBefore, '命中：写入 logs/cache-*.jsonl', { before: cacheSizeBefore, after: fileSize(CACHE_FILE) });
    const cl = lastLine(CACHE_FILE);
    ok(cl && cl.hit === true, '命中日志 hit=true', cl);
  }

  console.log('\n§2 golden 同构：首取与命中的检索事实块一致（asOf 除外）');
  {
    await callOnce({ searchQuery: '沪深300 成分股调整公告' });
    const blockHit = injectedBlock();
    ok(stripAsOf(blockHit) === stripAsOf(blockFirst), '事实块正文逐字一致（字段/条数/排序不变）');
  }

  console.log('\n§3 key 组成式与语义参数');
  {
    const a = searchCache.specForSearch('volc', { model: 'm-a', maxResults: 8, maxChars: 8000, query: 'q1' }).key;
    const b = searchCache.specForSearch('volc', { model: 'm-b', maxResults: 8, maxChars: 8000, query: 'q1' }).key;
    const c = searchCache.specForSearch('volc', { model: 'm-a', maxResults: 8, maxChars: 8000, query: 'q2' }).key;
    const d = searchCache.specForSearch('volc', { model: 'm-a', maxResults: 5, maxChars: 8000, query: 'q1' }).key;
    ok(a !== b, '同 q 不同 model → 不同 key', { a, b });
    ok(a !== c, '同 model 不同 q → 不同 key', { a, c });
    ok(a !== d, '同 q 不同 maxResults → 不同 key', { a, d });
    ok(String(a).includes('|8|8000|'), 'key 含 maxResults|maxChars 维度', a);

    // 语义参数回归：登记端点保留裸名 t / key；未登记端点仍按黑名单剔除
    aiLog.registerKeepParams('https://example.com/api', ['t', 'key']);
    const kept = aiLog.normalizeUrlForDedup('https://example.com/api?q=x&pn=2&page=3&code=601318&market=SH&t=1&key=abc');
    ok(/q=x/.test(kept) && /pn=2/.test(kept) && /page=3/.test(kept) && /code=601318/.test(kept) && /market=SH/.test(kept),
      '语义参数 q/pn/page/code/market 全部保留', kept);
    ok(/t=1/.test(kept) && /key=abc/.test(kept), '登记端点：裸名 t/key 被保留', kept);
    const stripped = aiLog.normalizeUrlForDedup('https://other.example.com/api?q=x&t=1&key=abc');
    ok(!/t=1/.test(stripped) && !/key=abc/.test(stripped), '未登记端点：裸名 t/key 仍被剔除', stripped);
  }

  console.log('\n§4 时效词 → 5 分钟 TTL；普通 query → 15 分钟');
  {
    ok(searchCache.isTimeSensitive('今日涨停板复盘'), '「今日/涨停」命中时效词');
    ok(searchCache.isTimeSensitive('最新公告'), '「最新/公告」命中时效词');
    ok(!searchCache.isTimeSensitive('沪深300 成分股调整'), '普通 query 不命中');
    const ts = searchCache.specForSearch('volc', { model: MODEL, maxResults: 8, maxChars: 8000, query: '今日涨停' });
    const normal = searchCache.specForSearch('volc', { model: MODEL, maxResults: 8, maxChars: 8000, query: '沪深300 成分股' });
    ok(ts.timeSensitive === true && normal.timeSensitive === false, 'spec.timeSensitive 正确标记', { ts: ts.timeSensitive, normal: normal.timeSensitive });
    ok(ts.tsTtlMs === 5 * 60 * 1000 && normal.ttlMs === 15 * 60 * 1000, 'TTL 分级：5 分钟 / 15 分钟', { ts: ts.tsTtlMs, normal: normal.ttlMs });
  }

  console.log('\n§5 forceSearch 强刷：命中后强制再发一次');
  {
    // 上一个普通 query 已在 §1/§2 建过缓存；这里换一个独立 query
    seedLedger(100);
    await callOnce({ searchQuery: '601318 中国平安 估值' });
    ok(runCount === 1, '首取：run = 1', runCount);
    await callOnce({ searchQuery: '601318 中国平安 估值' });
    ok(runCount === 0, '普通命中：run = 0', runCount);
    await callOnce({ searchQuery: '601318 中国平安 估值', forceSearch: true });
    ok(runCount === 1, 'forceSearch：run = 1（绕过缓存）', runCount);
  }

  console.log('\n§6 失败退避：连续 3 次打开窗口，成功清零');
  {
    searchCache._reset();
    ok(!searchCache.isBackoffOpen('火山豆包搜索'), '初始未打开');
    searchCache.noteFailure('火山豆包搜索');
    searchCache.noteFailure('火山豆包搜索');
    ok(!searchCache.isBackoffOpen('火山豆包搜索'), '失败 2 次：未打开');
    searchCache.noteFailure('火山豆包搜索');
    ok(searchCache.isBackoffOpen('火山豆包搜索'), '失败 3 次：窗口打开');
    searchCache.noteSuccess('火山豆包搜索');
    ok(!searchCache.isBackoffOpen('火山豆包搜索'), '成功一次：立即清零');
  }

  console.log('\n§7 静态核：volcSearch.js 内部无缓存、llm.js 短路点在记账前');
  {
    const volcSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'volcSearch.js'), 'utf8');
    ok(!/searchCache|search-cache/.test(volcSrc), 'volcSearch.js 不引用缓存模块');
    const llmSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ai', 'llm.js'), 'utf8');
    const iUsed = llmSrc.indexOf('const used = getUsageCount(usagePath);');
    const iCache = llmSrc.indexOf('searchCache.lookup(cacheSpec)');
    const iBump = llmSrc.indexOf('bumpUsageCount(usagePath);', iUsed);
    ok(iUsed > 0 && iCache > iUsed && iBump > iCache, '短路位置在 getUsageCount 之后、bumpUsageCount 之前', { iUsed, iCache, iBump });
  }

  console.log('\n§8 T1 数据隔离：真实账本未被触碰');
  {
    const afterExists = fs.existsSync(REAL_USAGE_FILE);
    const afterSize = afterExists ? fs.statSync(REAL_USAGE_FILE).size : -1;
    ok(afterExists === beforeUsageExists && afterSize === beforeUsageSize, 'data/search-usage.json 存在性与体积均未变化', { beforeUsageExists, beforeUsageSize, afterExists, afterSize });
  }

  console.log(`\n=== 汇总：通过 ${pass}，失败 ${fail} ===`);
  llm.SEARCH_CHANNELS.volc.run = realVolcRun;
  axios.post = realPost;
  searchCache._reset();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* 清理失败不影响结论 */ }
  if (fail > 0) { console.log('❌ 搜索缓存单测未通过'); process.exit(1); }
  console.log('✅ 搜索缓存单测通过');
})().catch((e) => {
  llm.SEARCH_CHANNELS.volc.run = realVolcRun;
  axios.post = realPost;
  searchCache._reset();
  console.error('❌ 单测异常：', e && e.stack || e);
  process.exit(1);
});
