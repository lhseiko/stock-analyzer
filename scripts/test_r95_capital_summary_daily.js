#!/usr/bin/env node
/**
 * scripts/test_r95_capital_summary_daily.js — 第 144 条 P3 清理节点 B：r95 永久停用壳合同
 * 覆盖：顶层零业务 require、任何参数/env 都输出 local-summary-removed + M083 并 exit 0、
 * 不取数/不加锁/不调模型/不写状态文件与日志、导出纯函数无副作用；零网络、零真实 LLM。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'r95_capital_summary_daily.js');
const R = require(SCRIPT);

let pass = 0;
const fails = [];
async function check(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) {
    const msg = (e && e.stack) ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e);
    fails.push(name + ' :: ' + msg);
    console.log('  ✗ ' + name + ' :: ' + msg);
  }
}
function ok(v, msg) { if (!v) throw new Error(msg || '期望为真'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || '不相等') + `：实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}`); }
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

function snapshotState() {
  const files = [];
  if (fs.existsSync(path.join(ROOT, 'data', 'r95_capital_summary_run.json'))) files.push('data/r95_capital_summary_run.json');
  const logDir = path.join(ROOT, 'logs');
  if (fs.existsSync(logDir)) {
    for (const f of fs.readdirSync(logDir).sort()) {
      if (/^r95-capital-summary-.*\.log$/.test(f)) files.push('logs/' + f);
    }
  }
  return files.map((rel) => rel + ' ' + (rel.endsWith('.json') ? sha(path.join(ROOT, rel)) : fs.statSync(path.join(ROOT, rel)).size));
}

function runCli(args, extraEnv) {
  return spawnSync(process.execPath, [SCRIPT].concat(args || []), {
    cwd: ROOT,
    env: Object.assign({}, process.env, extraEnv || {}),
    encoding: 'utf8',
    timeout: 20000,
  });
}

(async () => {
  console.log('== 第 144 条 r95 停用壳合同 ==  node ' + process.version + '\n');

  await check('A1 静态：顶层零 require、零业务模块/模型/锁/取数/写文件引用，仅内置常量与纯函数', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    ok(!/\brequire\s*\(/.test(code), '不得 require 任何模块（含内置）');
    for (const bad of ['capitalCardSummary', 'analyzeCapitalCardSummary', 'singleInstanceLock', 'stockData', 'capitalFlow', 'callLLM', 'writeFileSync', 'appendFileSync', 'fetch(']) {
      ok(!code.includes(bad), '代码不得出现 ' + bad);
    }
    ok(code.includes('local-summary-removed') && code.includes('M083'), '固定停用提示须含 local-summary-removed 与 M083');
    eq(R.SKIP_REASON, 'local-summary-removed', 'SKIP_REASON');
  });

  await check('A2 模块加载无副作用 + main 返回停用结果且不触发任何注入依赖', async () => {
    const before = snapshotState();
    const calls = [];
    const logs = [];
    const deps = {
      log: (s) => logs.push(String(s)),
      appendLog: () => calls.push('appendLog'), acquireLock: () => calls.push('acquireLock'),
      releaseLock: () => calls.push('releaseLock'), loadWatchlist: () => calls.push('loadWatchlist'),
      readCache: () => calls.push('readCache'), getQuote: () => calls.push('getQuote'),
      getHistory: () => calls.push('getHistory'), analyzeCapitalFlow: () => calls.push('analyzeCapitalFlow'),
      analyzeCapitalCardSummary: () => calls.push('analyzeCard'), writeState: () => calls.push('writeState'),
    };
    eq(typeof R.main, 'function', 'main 应导出');
    const res = await R.main(new Date('2026-12-27T15:00:00+08:00'), Object.assign({ args: { dryRun: false, symbols: ['600460'] } }, deps));
    eq(res.exitCode, 0, 'exitCode'); eq(res.reason, 'local-summary-removed', 'reason'); eq(res.skipped, true, 'skipped');
    ok(logs.some((l) => l.includes('local-summary-removed') && l.includes('M083')), 'main 输出固定停用提示');
    eq(calls.length, 0, '不得调用任何取数/锁/模型/写状态依赖：' + calls.join(','));
    eq(JSON.stringify(snapshotState()), JSON.stringify(before), '状态文件与日志不得变化');
  });

  await check('A3 CLI：任意参数/env（含 off/on、坏台账、缺模块环境）均 exit 0 且 stdout 含 local-summary-removed+M083', () => {
    const before = snapshotState();
    const cases = [
      [[], { EXAM_OUTSOURCE: 'off' }],
      [['--dry-run'], { EXAM_OUTSOURCE: 'on' }],
      [['--symbols=601318,600909'], { EXAM_OUTSOURCE: 'on', SA_EXAM_DIR: path.join(ROOT, 'tmp', 'not-exist-144'), SA_EXAM_FEED_DIR: path.join(ROOT, 'tmp', 'not-exist-feed-144'), SA_NO_BG_AI: '1', SA_NO_R95_CAPITAL_AI: '1' }],
      [['--unknown-flag'], { EXAM_OUTSOURCE: 'on', SA_EXAM_DIR: path.join(ROOT, 'README.md') }],
    ];
    for (const [args, env] of cases) {
      const r = runCli(args, env);
      eq(r.status, 0, 'args=' + JSON.stringify(args) + ' 应 exit 0，stderr=' + (r.stderr || ''));
      ok(String(r.stdout || '').includes('local-summary-removed'), 'stdout 缺 local-summary-removed');
      ok(String(r.stdout || '').includes('M083'), 'stdout 缺 M083');
    }
    eq(JSON.stringify(snapshotState()), JSON.stringify(before), 'CLI 跑完不得写 data/r95_capital_summary_run.json 或 logs/r95-capital-summary-*.log');
  });

  await check('A4 导出面：仅保留停用壳与纯参数解析，不再暴露旧生成入口', () => {
    const keys = Object.keys(R).sort();
    eq(keys.join(','), 'NOTICE,SKIP_REASON,main,parseArgs', '导出面');
    const p = R.parseArgs(['--dry-run', '--symbols=600460']);
    eq(p.dryRun, true, 'parseArgs dryRun'); eq(p.disabled, true, 'parseArgs disabled');
  });

  console.log('\n结果：pass ' + pass + ' / fail ' + fails.length);
  if (fails.length) { fails.forEach((f) => console.log('  FAIL ' + f)); process.exit(1); }
})();
