#!/usr/bin/env node
/**
 * 第 10 条 1-1 · RunRecord 六类终态零网络测试（test_run_record_e2e.js）
 * @test-scope: local —— 不触外网：直接调 requestLogger.middleware + 假 req/res，
 *   日志目录经 SA_LOGS_DIR 指到临时目录，结束后清理，不写生产 logs/。
 * 覆盖：成功 / 主源降级 / 超时 / 异常 / 客户端中止 / 后台迟到完成；
 *   断言每类恰好一条终态行、字段齐全、字段不含 query。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-runrecord-'));
process.env.SA_LOGS_DIR = tmp;
const RL = require('../lib/requestLogger');
const { localCompact } = require('../lib/localDate');

let pass = 0, fail = 0;
function ok(c, m) { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } }

class FakeRes extends EventEmitter {
  constructor() {
    super();
    this.statusCode = 200;
    this.headersSent = false;
    this.writableEnded = false;
  }
  setHeader() { /* noop */ }
}

function fire(name, { status = 200, degradedSource = null, sources = [], aborted = false, jobHeader = null }) {
  const req = {
    method: 'GET',
    originalUrl: '/api/' + name + '?secret=must_not_leak',
    headers: jobHeader ? { 'x-job-id': jobHeader } : {},
  };
  const res = new FakeRes();
  RL.middleware(req, res, () => {
    for (const s of sources) RL.noteSource(s);
    if (degradedSource) RL.markDegraded(degradedSource);
    if (aborted) {
      res.headersSent = false;
      res.writableEnded = false;
      res.emit('close');
    } else {
      res.statusCode = status;
      res.headersSent = true;
      res.writableEnded = true;
      res.emit('finish');
    }
  });
}

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

(async () => {
  console.log('\n=== RunRecord 六类终态 ===');
  try {
    fire('success', { sources: ['tencent'] });
    fire('fallback', { degradedSource: 'eastmoney' });
    fire('timeout', { status: 504 });
    fire('exception', { status: 500 });
    fire('aborted', { aborted: true });
    RL.writeRunRecord({ jobId: 'dj-TEST-1', kind: 'job', route: 'deep-analysis', outcome: 'done_late', durationMs: 1234, status: 200 });

    await delay(250); // 等追加流落盘

    const file = path.join(RL.LOGS_DIR, `requests-${localCompact()}.jsonl`);
    ok(fs.existsSync(file), '日志文件已生成（临时目录）');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(s => JSON.parse(s));
    ok(lines.length === 6, `恰好 6 条终态行（实际 ${lines.length}）`);

    const reqLines = lines.filter(l => l.kind === 'request');
    const jobLines = lines.filter(l => l.kind === 'job');
    ok(reqLines.length === 5, `请求行 5 条（实际 ${reqLines.length}）`);
    ok(jobLines.length === 1, `后台任务行 1 条（实际 ${jobLines.length}）`);

    const byRoute = {};
    for (const l of reqLines) byRoute[l.route] = l;
    ok(byRoute['/api/success'] && byRoute['/api/success'].outcome === 'ok', '成功 → outcome=ok');
    ok(byRoute['/api/fallback'] && byRoute['/api/fallback'].outcome === 'degraded'
      && byRoute['/api/fallback'].degraded === true
      && JSON.stringify(byRoute['/api/fallback'].degradedSources) === '["eastmoney"]', '主源降级 → degraded=true + degradedSources');
    ok(byRoute['/api/timeout'] && byRoute['/api/timeout'].outcome === 'timeout', '超时 → outcome=timeout（504）');
    ok(byRoute['/api/exception'] && byRoute['/api/exception'].outcome === 'error', '异常 → outcome=error（500）');
    ok(byRoute['/api/aborted'] && byRoute['/api/aborted'].outcome === 'aborted' && byRoute['/api/aborted'].aborted === true, '客户端中止 → outcome=aborted');
    ok(byRoute['/api/success'] && JSON.stringify(byRoute['/api/success'].sources) === '["tencent"]', '实际命中源写入 sources');
    ok(byRoute['/api/fallback'] && byRoute['/api/fallback'].sources.includes('eastmoney'), '降级源同样计入 sources');

    const reqIds = new Set(reqLines.map(l => l.reqId));
    ok(reqIds.size === 5, `每个请求恰好一条终态行（reqId 去重 ${reqIds.size}）`);
    ok(reqLines.every(l => l.terminal === true), '请求行均带 terminal=true');

    const j = jobLines[0];
    ok(j.jobId === 'dj-TEST-1' && j.outcome === 'done_late' && j.terminal === true, '后台迟到完成 → kind=job + jobId + terminal');
    ok(j.route === 'deep-analysis', '后台任务行 route 可定位');

    const raw = fs.readFileSync(file, 'utf8');
    ok(!raw.includes('must_not_leak'), '日志不含 query 内容（无泄露）');
    ok(reqLines.every(l => typeof l.durationMs === 'number' && l.durationMs >= 0), 'durationMs 为合法数字');

    // ---- 写失败不影响业务（AC-1a-1）：把日志目录指到一个「父路径是文件」的非法位置 ----
    const badBase = path.join(tmp, 'as-file');
    fs.writeFileSync(badBase, 'x');
    process.env.SA_LOGS_DIR = path.join(badBase, 'logs'); // mkdir 必失败
    const rlPath = require.resolve('../lib/requestLogger');
    delete require.cache[rlPath];
    const RL2 = require('../lib/requestLogger');
    let threw = false;
    try {
      const res2 = new FakeRes();
      RL2.middleware({ method: 'GET', originalUrl: '/api/write-fail', headers: {} }, res2, () => {
        res2.statusCode = 200;
        res2.headersSent = true;
        res2.writableEnded = true;
        res2.emit('finish');
      });
    } catch (e) { threw = true; }
    ok(!threw, '日志写失败时中间件不抛错（业务结果不变）');
    ok(RL2.getWriteFailures() >= 1, '写失败被计数（getWriteFailures ≥ 1）');
  } catch (e) {
    fail++;
    console.log('  ✗ 异常中断：' + e.message);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 临时目录清理失败不影响结论 */ }
  }
  console.log(`\n=== RunRecord 汇总：通过 ${pass} / 失败 ${fail} ===`);
  process.exit(fail ? 1 : 0);
})();
