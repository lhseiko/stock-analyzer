#!/usr/bin/env node
/**
 * scripts/test_search_quota_guard.js — S1-4 额度护栏离线单测（第 05 条验收第 6 条）
 * ============================================================================
 * @test-scope: local  ← 声明零外网：axios 被 stub、检索通道被 spy、账本写 os.tmpdir()
 * （不写这一行会被 run_all_tests 的「出现 axios 即需网络」启发式误判成网络测试而静默跳过）
 * ============================================================================
 * 两档分别断言（不能两档都断言「零调用」，否则 450 档的单轮会被误判失败）：
 *   · 450 档：4 类任务（声明 twoRound）的二轮不发起 —— 每任务 `run` ≤ 1 次，**单轮照常发起**
 *   · 500 档：**任何任务都不发起** —— `run` 零调用，且结果带「本月检索额度已用尽」标注
 *
 * 硬约束对应：
 *   T1 数据隔离：账本路径走 `opts.usagePath` 指向 os.tmpdir()，**不碰 data/search-usage.json**
 *   T2 断言对象：spy `SEARCH_CHANNELS.volc.run`（llm.js 已导出）+ **stub `axios.post`**（llm.js 的模型调用）
 *
 * 用法：node scripts/test_search_quota_guard.js
 * 零网络、零额度、零真实账本写入。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../lib/ai/config');
const llm = require('../lib/ai/llm');
const searchCache = require('../lib/searchCache'); // 第07条 S3′：段间清缓存，避免同 query 命中改变 run 次数
const axios = require('axios');

const MODEL = 'doubao-seed-2-1-pro-260915';
const WEAK_TEXT = '检索结果：未找到与本次问题直接相关的最新公告。'; // < 1200 字且 0 条链接 → 首轮「偏弱」
const REAL_USAGE_FILE = path.join(__dirname, '..', 'data', 'search-usage.json');

let pass = 0;
let fail = 0;
function ok(cond, msg, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + msg); }
  else { fail += 1; console.log('  ✗ ' + msg + (extra !== undefined ? '  → 实得：' + JSON.stringify(extra) : '')); }
}

// ── 0. 环境与 spy/stub（T1 + T2）────────────────────────────────────────────
config.runtime.provider = 'volc';
config.runtime.searchMode = 'volc';
config.runtime.volcKey = 'test-key-not-real';
config.runtime.volcModel = MODEL;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-guard-'));
const usagePath = path.join(tmpDir, 'search-usage.json');

let runCount = 0;
let lastQuery = '';
let postCount = 0;
const realVolcRun = llm.SEARCH_CHANNELS.volc.run;
const realPost = axios.post;

llm.SEARCH_CHANNELS.volc.run = async (key, query) => {
  runCount += 1;
  lastQuery = String(query || '');
  return WEAK_TEXT;
};
axios.post = async () => {
  postCount += 1;
  return { data: { choices: [{ message: { content: '纯推理结果（离线 stub）' } }] } };
};

function seedLedger(count) {
  searchCache._reset(); // 第07条 S3′：每段断言前清空搜索结果缓存（否则同 query 命中会使 run=0）
  const month = llm.currentMonthKey();
  const db = {};
  db[month] = { count, updatedAt: new Date().toISOString() };
  fs.writeFileSync(usagePath, JSON.stringify(db, null, 2), 'utf8');
}
function ledgerCount() {
  return llm.getUsageCount(usagePath);
}
async function callOnce(opts) {
  runCount = 0;
  lastQuery = '';
  return llm.callLLM('volc', 'test-key-not-real', MODEL, [
    { role: 'system', content: '你是测试助手' },
    { role: 'user', content: '以下是工作台代码采集并计算好的当日原始数据，JSON 是唯一事实来源：\n{"symbol":"600909"}' },
  ], Object.assign({ force: true, usagePath }, opts || {}));
}

(async () => {
  const beforeUsageExists = fs.existsSync(REAL_USAGE_FILE);
  const beforeUsageSize = beforeUsageExists ? fs.statSync(REAL_USAGE_FILE).size : -1;

  console.log('\n§1 450 档：单轮照常发起，二轮关闭（run ≤ 1 次/任务）');
  {
    seedLedger(450);
    await callOnce({ twoRound: true, searchQuery: '华安证券 600909 最新公告', taskTag: 'valuation' });
    ok(runCount === 1, '450 档 run 调用次数 = 1（单轮照发、二轮被关）', runCount);
    ok(llm.getUsageCount(usagePath) === 451, '450 → 451：单轮确实发出并记账', llm.getUsageCount(usagePath));
  }

  console.log('\n§2 448 档：首轮偏弱时允许补第 2 轮（run = 2 次）');
  {
    seedLedger(448);
    await callOnce({ twoRound: true, searchQuery: '华安证券 600909 最新公告', taskTag: 'earnings' });
    ok(runCount === 2, '448 档 run 调用次数 = 2（首轮 + 二轮补搜）', runCount);
    ok(llm.getUsageCount(usagePath) === 450, '448 → 450：两轮各自记账，且仍未越过软上限', llm.getUsageCount(usagePath));
  }

  console.log('\n§3 500 档：任何任务零调用 + 结果带额度标注');
  {
    seedLedger(500);
    const out = await callOnce({ twoRound: true, searchQuery: '华安证券 600909 最新公告', taskTag: 'companyDeep' });
    ok(runCount === 0, '500 档 run 调用次数 = 0（不发起任何检索请求）', runCount);
    ok(llm.getUsageCount(usagePath) === 500, '500 档不记账（没有发出请求就不该计次）', llm.getUsageCount(usagePath));
    ok(String(out).length > 0, '500 档仍返回纯推理结果（功能不中断）', String(out).slice(0, 20));
    ok(String(out).includes('纯推理'), '500 档走的是纯推理分支（axios stub 被命中）', String(out).slice(0, 40));
  }

  console.log('\n§4 501 档（超出硬上限）同样零调用');
  {
    seedLedger(501);
    await callOnce({ twoRound: true, searchQuery: 'x', taskTag: 'valuation' });
    ok(runCount === 0, '501 档 run 调用次数 = 0', runCount);
  }

  console.log('\n§5 未声明 twoRound 的任务：任何档位都不补二轮');
  {
    seedLedger(100);
    await callOnce({ searchQuery: '华安证券 600909 公告', taskTag: 'misc' });
    ok(runCount === 1, '未声明 twoRound → 只发 1 次（二轮仅限 4 类任务）', runCount);
  }

  console.log('\n§6 显式 searchQuery 优先于兜底（S1-1）');
  {
    seedLedger(10);
    await callOnce({ searchQuery: '华安证券 600909 2026年11月 减持 质押 公告' });
    ok(lastQuery === '华安证券 600909 2026年11月 减持 质押 公告', 'opts.searchQuery 被原样用作检索词', lastQuery);
    ok(!lastQuery.includes('以下是工作台代码采集'), '检索词不含模板句', lastQuery);
  }

  console.log('\n§7 T1 数据隔离：真实账本未被触碰');
  {
    const afterExists = fs.existsSync(REAL_USAGE_FILE);
    const afterSize = afterExists ? fs.statSync(REAL_USAGE_FILE).size : -1;
    ok(afterExists === beforeUsageExists && afterSize === beforeUsageSize, 'data/search-usage.json 存在性与体积均未变化', { beforeUsageExists, beforeUsageSize, afterExists, afterSize });
    ok(tmpDir.startsWith(os.tmpdir()), '单测账本落在系统临时目录', tmpDir);
  }

  console.log('\n§8 P2：额度计数写入点全项目唯一（静态核）');
  {
    // llm.js 里 `search-usage` 仅用于默认路径常量；其他 lib 文件不得出现任何计数写入
    const libDir = path.join(__dirname, '..', 'lib');
    const hits = [];
    (function walk(dir) {
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        if (st.isDirectory()) { if (name !== 'node_modules') walk(p); continue; }
        if (!name.endsWith('.js')) continue;
        const txt = fs.readFileSync(p, 'utf8');
        if (txt.includes('search-usage') || txt.includes('SEARCH_USAGE_PATH')) hits.push(path.relative(path.join(__dirname, '..'), p));
      }
    })(libDir);
    ok(hits.length === 1 && hits[0] === path.join('lib', 'ai', 'llm.js'), 'lib/ 下只有 llm.js 引用账本（写入点唯一）', hits);
  }

  console.log('\n§9 二轮仅限 4 类任务（第103条起财报解读改外部供料不再调模型 → 3 类声明 twoRound）');
  {
    // 3 类任务 = 估值 / 异动归因 / 公司深度。允许多入口（eventEngine 两个 web 入口都属异动归因）。
    // 第 103 条（2026-12-19）：earnings.js 已改外部供料只读包装，不再调用 LLM，从白名单移除。
    const whitelist = [
      path.join('lib', 'ai', 'valuation.js'),
      path.join('lib', 'eventEngine.js'),
      path.join('lib', 'ai', 'companyDeep.js'),
    ];
    const libDir = path.join(__dirname, '..', 'lib');
    const declaredIn = [];
    (function walk(dir) {
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        if (st.isDirectory()) { if (name !== 'node_modules') walk(p); continue; }
        if (!name.endsWith('.js')) continue;
        if (/twoRound:\s*true/.test(fs.readFileSync(p, 'utf8'))) declaredIn.push(path.relative(path.join(__dirname, '..'), p));
      }
    })(libDir);
    ok(declaredIn.length > 0 && declaredIn.every((f) => whitelist.includes(f)), 'twoRound 只出现在 3 类任务的文件里（无越界声明）', declaredIn);
    ok(whitelist.every((f) => declaredIn.includes(f)), '3 类任务全部声明了 twoRound（无漏接线）', { declaredIn, whitelist });
    ok(!declaredIn.some((f) => f.includes('market.js') || f.includes('hotTopics.js') || f.includes('changeAnalysis.js')), '直传 mxQuery 的 4 处入口未被误加 twoRound', declaredIn);
  }

  console.log(`\n=== 汇总：通过 ${pass}，失败 ${fail} ===`);
  // 收尾：还原 spy/stub，删除临时账本
  llm.SEARCH_CHANNELS.volc.run = realVolcRun;
  axios.post = realPost;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* 清理失败不影响结论 */ }
  if (fail > 0) { console.log('❌ 额度护栏单测未通过'); process.exit(1); }
  console.log('✅ 额度护栏单测通过');
})().catch((e) => {
  llm.SEARCH_CHANNELS.volc.run = realVolcRun;
  axios.post = realPost;
  console.error('❌ 单测异常：', e && e.stack || e);
  process.exit(1);
});
