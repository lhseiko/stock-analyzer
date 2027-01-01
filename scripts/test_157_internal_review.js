// @test-scope: local（纯本地临时目录/127.0.0.1 回环测试，无外网访问）
'use strict';
const T = require('./test_157_helpers');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const V = require('../lib/examV17');
const Ops = require('../lib/examV17Ops');
const Auth = require('../lib/examRunnerAuth');
const Routes = require('../lib/examRunnerRoutes');

function sha256Text(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }
function copyRootForCli(root) {
  T.copyConfigs(root);
  for (const rel of ['config/g4-trust.json', 'exam/g4-manifest.json']) {
    const dst = path.join(root, rel); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(path.join(T.ROOT, rel), dst);
  }
  for (const rel of Object.keys(Auth.runnerScriptsHash(T.ROOT).manifest)) {
    const dst = path.join(root, rel); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(path.join(T.ROOT, rel), dst);
  }
  const task = path.join(root, 'dialogue', '157-生产执行器');
  fs.mkdirSync(task, { recursive: true });
  for (const f of ['00-原话.md', '11-拍板.md', '13-任务卡.md']) fs.copyFileSync(path.join(T.ROOT, 'dialogue', '157-生产执行器', f), path.join(task, f));
  return task;
}
function listen(app) { return new Promise((resolve) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => resolve(s)); }); }
function runChildAsync(args, env, timeoutMs) {
  return new Promise((resolve) => {
    const child = cp.spawn(process.execPath, args, { cwd: T.ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) { /* ignore */ } }, timeoutMs || 40000);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ status: -1, stdout, stderr: stderr + String(e.message || e) }); });
  });
}
function spawnSyncWithEnv(args, env, timeoutMs) {
  return cp.spawnSync(process.execPath, args, { cwd: T.ROOT, env, encoding: 'utf8', timeout: timeoutMs || 30000 });
}

T.test('direct_internal_review_bridge_waiting_then_submit_then_backfill', async () => {
  const root = T.tmp('irdirect');
  let server = null;
  const envBackup = { NODE_ENV: process.env.NODE_ENV, SA_EXAM_RUNNER_TEST_ROOT: process.env.SA_EXAM_RUNNER_TEST_ROOT, SA_EXAM_FEED_DIR: process.env.SA_EXAM_FEED_DIR, SA_EXAM_RUNNER_API_URL: process.env.SA_EXAM_RUNNER_API_URL };
  try {
    const task = copyRootForCli(root);
    const cfgP = path.join(root, 'config', 'exam-runner.json');
    const cfg = JSON.parse(fs.readFileSync(cfgP, 'utf8'));
    cfg.enabled = true; cfg.live = true;
    cfg.graderMailbox = Object.assign({}, cfg.graderMailbox, { authorized: false });
    cfg.internalReview = Object.assign({}, cfg.internalReview || {}, { enabled: true, allowTestFakeTransport: true });
    fs.writeFileSync(cfgP, JSON.stringify(cfg, null, 2));
    const parsed = Auth.parsePolicyBlock(fs.readFileSync(path.join(task, '13-任务卡.md'), 'utf8'));
    const scripts = Auth.runnerScriptsHash(root);
    const g4 = V.verifyG4Trust(root, { checkFiles: false });
    T.ok(g4.ok === true, 'temp g4 trust ok: ' + JSON.stringify(g4));
    const auth = {
      authorizationId: 'test-direct-internal-review', approvedBy: 'user', approvedAt: '2026-12-31T12:00:00+08:00', userLiveQuote: '测试用临时确认，不落生产',
      approvedBoardSha256: Auth.sha256File(path.join(task, '11-拍板.md')),
      approvedTaskCardSha256: Auth.sha256File(path.join(task, '13-任务卡.md')), policySha256: parsed.policySha256,
      verbatimSha256: Auth.sha256File(path.join(task, '00-原话.md')), liveConfigSha256: Auth.sha256File(cfgP),
      runnerEntrySha256: Auth.sha256File(path.join(root, 'scripts', 'exam_runner.js')), runnerScriptsSha256: scripts.sha256,
      g4Tag: parsed.policy.g4Tag, g4ManifestSha256: g4.digest, dispatchOwner: 'runner', paperContextBoundary: 'db_file_only', liveAuthorized: true,
      externalModels: ['deepseek', 'qwen', 'glm', 'chatgpt'], billing: { basis: 'actual_usage', paidOverflowTeacher: 'WorkBuddy', dailyMax: 20, authorized: true },
      firstOperatingDate: '2026-12-31', startWindow: null,
      sameDayRemaining: true, manualRunAuthorized: true, fileBridgeEnabled: false,
      undispatchedNormalPolicy: 'defer_offline_boot_until_done',
      graderMailbox: { authorized: false }, feedSourcesEnabled: false, opsTriggerEnabled: false,
      startupCatchUp: JSON.parse(JSON.stringify(parsed.policy.startupCatchUp)),
    };
    fs.writeFileSync(path.join(task, 'exam-runner-auth.json'), JSON.stringify(auth, null, 2));
    const sf = path.resolve(root, cfg.scheduler.schedulerStatePath);
    fs.mkdirSync(path.dirname(sf), { recursive: true });
    fs.writeFileSync(sf, JSON.stringify({ boundaryClosedThrough: '2026-12-31', preopenEvaluatedThrough: '2026-12-31', overflow: null }, null, 2));
    const examId = 'M037-601318-20261231-1530';
    const store = new V.PaperStore(path.join(root, 'exam', 'papers', 'v17'));
    const ledger = path.join(root, 'exam', 'ledger');
    const ops = Ops.createV17Ops({ root, store, ledgerDir: ledger, config: cfg });
    const PlanMod = require('../lib/examRunnerPlan');
    for (const pt of PlanMod.planDay({ operatingDate: '2026-12-31' }).tasks) {
      if (!pt || !pt.examId || pt.examId === examId) continue;
      if (store.read(pt.examId)) continue;
      store.createPaper({ examId: pt.examId, moduleId: pt.moduleId, routeId: pt.routeId, scopeKey: (pt.assignedSymbols && pt.assignedSymbols[0]) || 'ALL', tradeDate: '2026-12-31', priorityClass: pt.priorityClass || 'normal' });
      store.transition(pt.examId, '未交卷');
    }
    store.createPaper({ examId, moduleId: 'M037', routeId: 'M037-daily', scopeKey: '601318', tradeDate: '2026-12-31', priorityClass: 'normal' });
    store.transition(examId, '已出卷');
    // 158 材料门要求卷面含“## 随附材料 … ### 1.”结构；夹具同步升级，不再使用旧薄卷
    const md = [
      '# M037 测试卷（内部阅卷直连测试）',
      '',
      '## 题目',
      '',
      '请输出 JSON。',
      '',
      '## 随附材料',
      '',
      '### 1. 测试日行情（2026-12-31）',
      '',
      '- 参考链接：https://www.cninfo.com.cn/x',
      '- 收盘：100',
      '',
      '## 请回答',
      '',
      '1. 请围绕「估值结论」按材料作答。',
      '',
    ].join('\n');
    const rel = 'exam/run/papers/2026-12-31/' + examId + '.md';
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), md, 'utf8');
    const metaDir = path.join(ledger, 'v17-paper-meta');
    fs.mkdirSync(metaDir, { recursive: true });
    fs.writeFileSync(path.join(metaDir, examId + '.json'), JSON.stringify({
      examId, moduleId: 'M037', operatingDate: '2026-12-31', priorityClass: 'normal',
      validUntil: '2027-01-02 09:15:00', paperSha256: sha256Text(md), renderedRelPath: rel, takerPlatform: 'glm', slot: '09:00',
    }, null, 2));
    fs.mkdirSync(path.join(root, 'exam', 'run'), { recursive: true });
    fs.writeFileSync(path.join(root, 'exam', 'run', 'test-fake-replies.json'), JSON.stringify({
      defaultReply: { rawAnswer: { valuationConclusion: '估值合理，需结合假设复核', assumptions: ['假设A'], sources: [{ url: 'https://www.cninfo.com.cn/x', date: '2026-12-31' }] } },
    }, null, 2));
    const app = express();
    app.use('/api/exam/runner', Routes.createRouter({ root, ops, config: cfg }));
    server = await listen(app);
    const feedDir = path.join(root, 'exam', 'feed');
    fs.mkdirSync(feedDir, { recursive: true });
    const env = Object.assign({}, process.env, {
      NODE_ENV: 'test', SA_EXAM_RUNNER_TEST_ROOT: root, SA_EXAM_FEED_DIR: feedDir,
      SA_EXAM_RUNNER_API_URL: 'http://127.0.0.1:' + server.address().port,
    });
    // 第 1 轮：真实 fake transport 收卷+校验，但进入内部阅卷等待，不回填
    const child1 = await runChildAsync([path.join(T.ROOT, 'scripts', 'exam_runner.js'), '--catch-up-pass', '--reason', 'scheduler', '--max-tasks', '5', '--max-ms', '20000', '--test-transport', 'fake', '--json'], env, 40000);
    let out1 = null; try { out1 = JSON.parse(String(child1.stdout || '')); } catch (_) { out1 = null; }
    T.ok(child1.status === 0 && out1 && out1.ok === true && out1.sent === 1 && out1.backfilled === 0, 'first pass waits for internal review: status=' + child1.status + ' out=' + String(child1.stdout || '').slice(0, 600) + ' err=' + String(child1.stderr || '').slice(0, 300));
    T.ok(out1.processed && out1.processed[0] && out1.processed[0].status === 'waiting_reply' && out1.processed[0].code === 'INTERNAL_REVIEW_PENDING', 'first pass code: ' + JSON.stringify(out1.processed));
    const pendingDir = path.join(root, 'exam', 'run', 'internal-review', 'pending');
    const reqFiles = fs.existsSync(pendingDir) ? fs.readdirSync(pendingDir).filter((f) => f.endsWith('.json')) : [];
    T.eq(reqFiles.length, 1, 'one internal review request created');
    const req = JSON.parse(fs.readFileSync(path.join(pendingDir, reqFiles[0]), 'utf8'));
    T.ok(req.examId === examId && req.moduleId === 'M037' && req.answer && req.answer.valuationConclusion, 'request carries answer and metadata');
    const stateDir = path.join(root, cfg.runner.stateDir);
    const stateAfter1 = JSON.parse(fs.readFileSync(path.join(stateDir, examId + '.json'), 'utf8'));
    T.ok(stateAfter1.phase === 'internal_review_pending' && stateAfter1.pendingReview && stateAfter1.pendingReview.requestId === req.requestId, 'runner state pending review');
    // 内部阅卷老师通过 CLI 提交真实 review（不经过 graderMailbox、不是 operatorStub）
    const cli = spawnSyncWithEnv([path.join(T.ROOT, 'scripts', 'exam_internal_review.js'), '--submit', req.requestId, '--reviewer', '豆包', '--decision', 'pass', '--comment', '测试内部阅卷通过，同意回填。'], env);
    T.ok(cli.status === 0 && /"ok": true/.test(cli.stdout || ''), 'internal review CLI submit ok: status=' + cli.status + ' out=' + String(cli.stdout || '').slice(0, 300) + ' err=' + String(cli.stderr || '').slice(0, 300));
    // 第 2 轮：不再走 transport/fetch，读取内部阅卷 reply 后完成 feed + 最终回填
    const child2 = await runChildAsync([path.join(T.ROOT, 'scripts', 'exam_runner.js'), '--catch-up-pass', '--reason', 'scheduler', '--max-tasks', '5', '--max-ms', '20000', '--test-transport', 'fake', '--json'], env, 40000);
    let out2 = null; try { out2 = JSON.parse(String(child2.stdout || '')); } catch (_) { out2 = null; }
    T.ok(child2.status === 0 && out2 && out2.ok === true && out2.sent === 0 && out2.backfilled === 1, 'second pass backfills from direct internal review: status=' + child2.status + ' out=' + String(child2.stdout || '').slice(0, 700) + ' err=' + String(child2.stderr || '').slice(0, 300));
    T.ok(out2.processed && out2.processed[0] && out2.processed[0].status === 'backfilled', 'second pass status: ' + JSON.stringify(out2.processed));
    const paperAfter = store.read(examId);
    T.eq(paperAfter.state, '已回填', 'paper backfilled');
    T.ok(paperAfter.reviewPass === true && paperAfter.attempts.length === 1 && paperAfter.attempts[0].review && paperAfter.attempts[0].review.decision === 'pass' && paperAfter.attempts[0].review.reviewer === '豆包' && paperAfter.attempts[0].review.mode === 'direct_internal_review', 'review persisted with direct internal reviewer');
    const feedFiles = [];
    const walk = (d) => { if (!fs.existsSync(d)) return; for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (f.endsWith('.json')) feedFiles.push(p); } };
    walk(feedDir);
    T.ok(feedFiles.length === 1, 'feed ingested once: ' + JSON.stringify(feedFiles));
    // 第 3 轮：终态不再动
    const child3 = await runChildAsync([path.join(T.ROOT, 'scripts', 'exam_runner.js'), '--catch-up-pass', '--test-transport', 'fake', '--json'], env, 30000);
    let out3 = null; try { out3 = JSON.parse(String(child3.stdout || '')); } catch (_) { out3 = null; }
    T.ok(child3.status === 0 && out3 && out3.ok === true && out3.sent === 0 && out3.backfilled === 0, 'third pass no duplicate: ' + JSON.stringify({ status: child3.status, out: out3 && out3.processed }));
  } finally {
    if (server) await new Promise((r) => server.close(r));
    for (const k of Object.keys(envBackup)) { if (envBackup[k] == null) delete process.env[k]; else process.env[k] = envBackup[k]; }
    T.rm(root);
  }
});
