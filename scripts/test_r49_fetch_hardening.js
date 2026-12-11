// scripts/test_r49_fetch_hardening.js — 第49条守卫：取数链路加固（DNS 隔离 / 分类重试 / 硬顶 / 并发池 / 失败明细）
// 零真实网络（fetch 全桩）、零生产库写入（SA_DB_PATH 指到 tmp 临时库 + dryRun）。
// 覆盖卡内验收：① 3005 进程 ipv4first 仍为默认（模块顶层不设）② 重试分类单测 ③ 批量耗时预算算术
//               ⑤ 失败明细字段完整 ⑥ 有界并发池正确实现
'use strict';
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');

// 临时库：fetchAndUpsert 内部会 require capitalFlowLedger → db；dryRun 下不写，但仍要指到 tmp 防误碰生产库
const TMP_DB = path.join(ROOT, 'tmp', 'r49-guard.db');
process.env.SA_DB_PATH = TMP_DB;

const dnsOrderAtStart = require('dns').getDefaultResultOrder();
const M = require(path.join(ROOT, 'lib', 'emMainnetFetch'));
const dnsOrderAfterRequire = require('dns').getDefaultResultOrder();

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }
function klinesOf(date, mainNet) {
  // 字段序：日期, 主力净额, 小单, 中单, 大单, 超大单（四档闭合 = 0，主力 = 大 + 超大）
  const main = mainNet == null ? 1000000 : mainNet;
  const large = Math.round(main * 0.4);
  const superL = main - large;
  return [`${date},${main},${-Math.round(main * 0.2)},${-Math.round(main * 0.2)},${large},${superL}`];
}
function okBody(date) {
  return { data: { name: '测试股', klines: klinesOf(date) } };
}

let calls = 0;
let lastOpts = null;
let inFlight = 0;
let maxInFlight = 0;
function installFetch(handler) {
  global.fetch = async (url, opts) => {
    calls += 1;
    lastOpts = opts;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise(r => setTimeout(r, 15));
      return await handler(url, opts);
    } finally {
      inFlight -= 1;
    }
  };
  return null;
}
const res200 = (date) => ({ ok: true, status: 200, json: async () => okBody(date) });
const resStatus = (s) => ({ ok: false, status: s, json: async () => ({}) });

(async () => {
  const TRADE_DATE = '2026-12-10';

  console.log('\n[1 DNS 隔离：模块顶层不设 ipv4first]');
  ok(dnsOrderAfterRequire === dnsOrderAtStart, 'require emMainnetFetch 模块不改变进程 DNS 顺序（顶层零副作用）');
  ok(dnsOrderAfterRequire !== 'ipv4first', 'require 后仍不是 ipv4first（当前实测 ' + dnsOrderAfterRequire + '）');
  ok(typeof M.setEmFetchDnsOrder === 'function', '导出 setEmFetchDnsOrder（供 CLI 双入口显式调用）');

  console.log('\n[2 lastAttempt 默认 unknown（未设 ipv4first 时）]');
  calls = 0; installFetch(async () => res200(TRADE_DATE));
  {
    const r = await M.fetchFlowKline('sh600460');
    ok(r.lastAttempt === 'unknown', '未设 ipv4first → lastAttempt = unknown（不做 DNS 预查）');
    ok(r.attempts === 1, '一次成功 attempts = 1');
  }

  console.log('\n[3 CLI 侧启用 ipv4first 后 lastAttempt 才填 ipv4]');
  ok(M.setEmFetchDnsOrder() === true, 'setEmFetchDnsOrder() 返回 true');
  ok(require('dns').getDefaultResultOrder() === 'ipv4first', '调用后进程 DNS 顺序 = ipv4first（仅该进程）');
  calls = 0; installFetch(async () => res200(TRADE_DATE));
  {
    const r = await M.fetchFlowKline('sh600460');
    ok(r.lastAttempt === 'ipv4', '已设 ipv4first 且成功 → lastAttempt = ipv4');
  }

  console.log('\n[4 4xx 不重试]');
  calls = 0; installFetch(async () => resStatus(404));
  {
    let d = null;
    try { await M.fetchFlowKline('sh600460'); } catch (e) { d = e.__emDetail; }
    ok(calls === 1, 'HTTP 404 只请求 1 次（不重试），实测 ' + calls);
    ok(d && d.errType === 'HTTP' && d.httpStatus === 404, '失败明细 errType=HTTP / httpStatus=404');
    ok(d && d.retryCount === 0, '失败明细 retryCount = 0');
  }

  console.log('\n[5 5xx 重试到成功]');
  calls = 0;
  installFetch(async () => (calls < 3 ? resStatus(502) : res200(TRADE_DATE)));
  {
    const r = await M.fetchFlowKline('sh600460');
    ok(calls === 3, 'HTTP 502×2 后成功，共请求 3 次，实测 ' + calls);
    ok(r.attempts === 3, '返回 attempts = 3');
  }

  console.log('\n[6 网络类重试耗尽 → 明细带 code]');
  calls = 0;
  installFetch(async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNRESET', message: 'socket hang up' }; throw e; });
  {
    let d = null;
    try { await M.fetchFlowKline('sh600460'); } catch (e) { d = e.__emDetail; }
    ok(calls === 3, 'ECONNRESET 重试 3 次后放弃，实测 ' + calls);
    ok(d && d.errType === 'NETWORK' && d.code === 'ECONNRESET', '失败明细 errType=NETWORK / code=ECONNRESET');
    ok(d && d.retryCount === 2, '失败明细 retryCount = 2（3 次尝试含原请求）');
    ok(d && typeof d.causeMsg === 'string' && d.causeMsg.length < 200, 'causeMsg 只取摘要字符串（不 stringify 整个 Error）');
    ok(d && d.isTimeout === false, 'isTimeout = false');
  }

  console.log('\n[7 空数据/结构变更不重试（phase=parse）]');
  calls = 0; installFetch(async () => ({ ok: true, status: 200, json: async () => ({ data: {} }) }));
  {
    let d = null;
    try { await M.fetchFlowKline('sh600460'); } catch (e) { d = e.__emDetail; }
    ok(calls === 1, '空数据只请求 1 次（结构变更重试无意义），实测 ' + calls);
    ok(d && d.phase === 'parse', '失败明细 phase = parse');
  }

  console.log('\n[8 每次尝试断连接 + 超时裁剪]');
  calls = 0; installFetch(async () => resStatus(500));
  {
    try { await M.fetchFlowKline('sh600460'); } catch (e) { /* 只关心请求头 */ }
    ok(lastOpts && lastOpts.headers && lastOpts.headers.connection === 'close', '请求头带 connection: close（防 undici 复用脏 socket）');
    ok(lastOpts && lastOpts.signal != null, '每次尝试带独立 AbortSignal');
  }

  console.log('\n[9 单只预算耗尽：不发请求即判 budget]');
  calls = 0; installFetch(async () => res200(TRADE_DATE));
  {
    let d = null;
    try { await M.fetchFlowKline('sh600460', { deadline: Date.now() - 1 }); } catch (e) { d = e.__emDetail; }
    ok(calls === 0, '批量硬顶已到 → 一次请求都不发，实测 ' + calls);
    ok(d && d.phase === 'budget', '失败明细 phase = budget');
  }

  console.log('\n[10 有界并发池 3 路 + 台账顺序 + 预算截断补 failed]');
  {
    const watch = M.loadWatchlist();
    const symbols = Array.from(watch.keys()).slice(0, 8);
    ok(symbols.length === 8, 'watchlist 取到 8 只（实测 ' + symbols.length + '）');
    calls = 0; inFlight = 0; maxInFlight = 0;
    installFetch(async () => res200(TRADE_DATE));
    const r = await M.fetchAndUpsert({ symbols, targetDate: TRADE_DATE, dryRun: true });
    ok(r.concurrency === 3, '结果披露 concurrency = 3（有界并发 3 路）');
    ok(maxInFlight <= 3, '同时在飞请求 ≤ 3（实测峰值 ' + maxInFlight + '）');
    ok(maxInFlight >= 2, '确实并发（峰值 ≥ 2，实测 ' + maxInFlight + '）——证明已不是串行 for-await');
    ok(r.ok.length + r.failed.length + r.skipped.length + r.rejected.length === symbols.length, '8 只全部有归属（台账齐全，无静默丢失）');
    const ordered = r.ok.map(x => x.symbol);
    ok(JSON.stringify(ordered) === JSON.stringify(symbols), 'ok 顺序 = symbols 原序（并发不乱序），实测 ' + ordered.join(','));

    // 预算截断：把批量硬顶压到「已过」不可能注入，故用「单只全失败」验证 failed 明细完整性
    calls = 0; installFetch(async () => resStatus(503));
    const r2 = await M.fetchAndUpsert({ symbols, targetDate: TRADE_DATE, dryRun: true });
    ok(r2.failed.length === symbols.length, '全失败时 failed 行数 = 8（实测 ' + r2.failed.length + '）');
    const f0 = r2.failed[0] || {};
    ok(f0.phase === 'http' && f0.errType === 'HTTP' && f0.httpStatus === 503, '失败明细 phase/errType/httpStatus 齐（实测 ' + f0.phase + '/' + f0.errType + '/' + f0.httpStatus + '）');
    ok(typeof f0.retryCount === 'number' && f0.lastAttempt === 'unknown', '失败明细 retryCount 齐、lastAttempt 为 unknown（失败无法证明走 IPv4，符合口径：仅成功且已设 ipv4first 才填 ipv4）（' + f0.retryCount + '/' + f0.lastAttempt + '）');
    ok(r2.failed.map(x => x.symbol).join(',') === symbols.join(','), 'failed 顺序亦为 symbols 原序');
  }

  const bad = results.filter(r => !r.pass);
  console.log('\n结果：' + (results.length - bad.length) + '/' + results.length + ' 通过');
  try { if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB); } catch (e) { /* 临时库清理失败不影响结论 */ }
  process.exit(bad.length ? 1 : 0);
})();
