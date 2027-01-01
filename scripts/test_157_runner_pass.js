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
const Sched = require('../lib/examRunnerScheduler');
const Pass = require('../lib/examRunnerPass');
const Routes = require('../lib/examRunnerRoutes');
const EP = require('../lib/examPlatforms');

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

T.test('pass_local_only_no_auth_no_transport_no_lock_leak', async () => {
  const root = T.tmp('passlocal');
  try {
    copyRootForCli(root);
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'exam-runner.json'), 'utf8'));
    const store = new V.PaperStore(path.join(root, 'exam', 'papers', 'v17'));
    const ops = Ops.createV17Ops({ root, store, ledgerDir: path.join(root, 'exam', 'ledger') });
    const stateFile = path.resolve(root, cfg.scheduler.schedulerStatePath);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ boundaryClosedThrough: '2026-12-30', preopenEvaluatedThrough: '2026-12-30', overflow: null }));
    // 造一张已出卷待处理卷，验证 local_only 不改卷、不发送
    const examId = 'M037-601318-20261231-1530';
    store.createPaper({ examId, moduleId: 'M037', routeId: 'M037-daily', scopeKey: '601318', tradeDate: '2026-12-31', priorityClass: 'normal' });
    store.transition(examId, '已出卷');
    const metaDir = path.join(root, 'exam', 'ledger', 'v17-paper-meta');
    fs.writeFileSync(path.join(metaDir, examId + '.json'), JSON.stringify({ examId, moduleId: 'M037', operatingDate: '2026-12-31', priorityClass: 'normal', validUntil: '2027-01-02 09:15:00' }));
    const r = await Pass.runCatchUpPass({ root, config: cfg, now: '2026-12-31T01:30:00+08:00', maxTasks: 5, maxMs: 5000 });
    T.ok(r.ok === true && r.mode === 'local_only' && r.code === 'LIVE_AUTH_MISSING', 'no auth local_only: ' + JSON.stringify({ mode: r.mode, code: r.code }));
    T.ok(r.transport === 0 && r.sent === 0 && r.backfilled === 0 && r.externalCalls === 0, 'zero transport/send/external calls');
    T.eq(store.read(examId).state, '已出卷', 'local_only never mutates paper');
    T.ok(!fs.existsSync(path.join(root, 'exam', 'run', '.runner.lock')), 'lock released');
    // 未初始化/损坏状态 → fail-closed，不执行任务
    fs.writeFileSync(stateFile, '{broken');
    const r2 = await Pass.runCatchUpPass({ root, config: cfg, now: '2026-12-31T01:30:00+08:00' });
    T.ok(r2.ok === false && r2.code === 'CATCH_UP_STATE_CORRUPT', 'corrupt state blocked: ' + r2.code);
    // 持久 overflow → blocked
    fs.writeFileSync(stateFile, JSON.stringify({ boundaryClosedThrough: '2026-12-30', preopenEvaluatedThrough: '2026-12-30', overflow: { count: 11, limit: 10 } }));
    const r3 = await Pass.runCatchUpPass({ root, config: cfg, now: '2026-12-31T01:30:00+08:00' });
    T.ok(r3.ok === false && r3.code === 'CATCH_UP_OVERFLOW', 'overflow blocked');
    // replayPending → blocked
    fs.writeFileSync(stateFile, JSON.stringify({ boundaryClosedThrough: '2026-12-30', preopenEvaluatedThrough: '2026-12-24', overflow: null }));
    const r4 = await Pass.runCatchUpPass({ root, config: cfg, now: '2026-12-31T10:00:00+08:00' });
    T.ok(r4.ok === false && r4.code === 'CATCH_UP_REPLAY_PENDING', 'replay pending blocked: ' + r4.code);
  } finally { T.rm(root); }
});

T.test('pass_lock_busy_and_stale_and_test_transport_guards', async () => {
  const root = T.tmp('passlock');
  try {
    copyRootForCli(root);
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'exam-runner.json'), 'utf8'));
    const lock = Pass.acquirePassLock(root, '2026-12-31T01:30:00+08:00');
    T.ok(lock.ok === true, 'lock acquired');
    const r = await Pass.runCatchUpPass({ root, config: cfg, now: '2026-12-31T01:31:00+08:00' });
    T.ok(r.ok === false && r.code === 'RUNNER_BUSY', 'busy lock rejected');
    Pass.releasePassLock(lock);
    T.ok(!fs.existsSync(lock.file), 'lock released by token');
    // 陈旧锁可回收（超过 TTL）
    const staleFile = path.join(root, 'exam', 'run', '.runner.lock');
    fs.writeFileSync(staleFile, JSON.stringify({ pid: 999999, token: 'old', heartbeatAt: '2026-12-31T00:00:00+08:00' }));
    const lock2 = Pass.acquirePassLock(root, '2026-12-31T02:00:00+08:00', { lockTtlMs: 60000 });
    T.ok(lock2.ok === true, 'stale lock reclaimed');
    Pass.releasePassLock(lock2);
    // fake transport 生产禁用（非 test 环境或非临时 root）
    const F = require('../lib/examRunnerTransportFactory');
    const oldEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const made = F.createRunnerTransport({ root, config: cfg, platform: 'glm', testTransport: 'fake' });
      T.ok(made.ok === false && made.code === 'TEST_TRANSPORT_FORBIDDEN', 'fake forbidden outside NODE_ENV=test');
      const madeProd = F.createRunnerTransport({ root, config: cfg, platform: 'glm' });
      T.ok((madeProd.ok === true && madeProd.name === 'webCdp') || (madeProd.ok === false && madeProd.code === 'NO_AUTHORIZED_TRANSPORT'), 'production default transport never fake: ' + JSON.stringify({ ok: madeProd.ok, name: madeProd.name, code: madeProd.code }));
    } finally { process.env.NODE_ENV = oldEnv; }
    // CLI 无 test env 调 fake → exit 4 TEST_TRANSPORT_FORBIDDEN
    const env = Object.assign({}, process.env); delete env.SA_EXAM_RUNNER_TEST_ROOT; env.NODE_ENV = 'production';
    const child = cp.spawnSync(process.execPath, [path.join(T.ROOT, 'scripts', 'exam_runner.js'), '--catch-up-pass', '--test-transport', 'fake', '--json'], { cwd: T.ROOT, env, encoding: 'utf8', timeout: 20000 });
    let j = null; try { j = JSON.parse(child.stdout); } catch (_) { /* ignore */ }
    T.ok(child.status === 4 && j && j.code === 'TEST_TRANSPORT_FORBIDDEN', 'CLI fake guard exit 4: status=' + child.status + ' out=' + String(child.stdout || '').slice(0, 200));
  } finally { T.rm(root); }
});

T.test('real_cli_fake_transport_full_chain_to_backfill', async () => {
  const root = T.tmp('cli157');
  let server = null;
  const envBackup = { NODE_ENV: process.env.NODE_ENV, SA_EXAM_RUNNER_TEST_ROOT: process.env.SA_EXAM_RUNNER_TEST_ROOT, SA_EXAM_FEED_DIR: process.env.SA_EXAM_FEED_DIR, SA_EXAM_RUNNER_API_URL: process.env.SA_EXAM_RUNNER_API_URL };
  try {
    const task = copyRootForCli(root);
    const cfgP = path.join(root, 'config', 'exam-runner.json');
    const cfg = JSON.parse(fs.readFileSync(cfgP, 'utf8'));
    cfg.enabled = true; cfg.live = true;
    fs.writeFileSync(cfgP, JSON.stringify(cfg, null, 2));
    const parsed = Auth.parsePolicyBlock(fs.readFileSync(path.join(task, '13-任务卡.md'), 'utf8'));
    const scripts = Auth.runnerScriptsHash(root);
    const g4 = V.verifyG4Trust(root, { checkFiles: false });
    T.ok(g4.ok === true, 'temp g4 trust ok: ' + JSON.stringify(g4));
    const auth = {
      authorizationId: 'cli-fake-fullchain', approvedBy: 'user', approvedAt: '2026-12-31T01:00:00+08:00', userLiveQuote: '测试用未来确认，不落生产',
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
    // 调度状态：无待补边界，主链路专注 runner pass
    const sf = path.resolve(root, cfg.scheduler.schedulerStatePath);
    fs.mkdirSync(path.dirname(sf), { recursive: true });
    fs.writeFileSync(sf, JSON.stringify({ boundaryClosedThrough: '2026-12-31', preopenEvaluatedThrough: '2026-12-31', overflow: null }, null, 2));
    // 预置已出卷卷面 + meta（不触发首轮自动建卷/新 attempt 授权限制）
    const examId = 'M037-601318-20261231-1530';
    const store = new V.PaperStore(path.join(root, 'exam', 'papers', 'v17'));
    const ledger = path.join(root, 'exam', 'ledger');
    const ops = Ops.createV17Ops({ root, store, ledgerDir: ledger, config: cfg });
    // 将当日其他计划任务预置为终态占位，避免测试按实际钟点（如 09:35 后）额外派发 M010 等无关计划任务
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
      '# M037 测试卷',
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
    fs.writeFileSync(path.join(metaDir, examId + '.json'), JSON.stringify({
      examId, moduleId: 'M037', operatingDate: '2026-12-31', priorityClass: 'normal',
      validUntil: '2027-01-02 09:15:00', paperSha256: sha256Text(md), renderedRelPath: rel, takerPlatform: 'glm', slot: '09:00',
    }, null, 2));
    // fake 答卷与 grader 预置回复（operatorStub 本地模式）
    fs.mkdirSync(path.join(root, 'exam', 'run'), { recursive: true });
    fs.writeFileSync(path.join(root, 'exam', 'run', 'test-fake-replies.json'), JSON.stringify({
      defaultReply: { rawAnswer: { valuationConclusion: '估值合理，需结合假设复核', assumptions: ['假设A'], sources: [{ url: 'https://www.cninfo.com.cn/x', date: '2026-12-31' }] } },
    }, null, 2));
    const dispatchId = 'gd_' + sha256Text(examId + '|WorkBuddy|1').slice(0, 16);
    const mailbox = path.join(root, 'exam', 'run', 'test-mailbox');
    fs.mkdirSync(mailbox, { recursive: true });
    fs.writeFileSync(path.join(mailbox, dispatchId + '.reply.json'), JSON.stringify({
      dispatchId, examId, attemptId: '1', payload: { decision: 'pass', reviewPass: true, panel: { quorum: true } },
    }, null, 2));
    // 本地 loopback 3005 替身（只用临时目录）
    const app = express();
    app.use('/api/exam/runner', Routes.createRouter({ root, ops, config: cfg }));
    server = await listen(app);
    const port = server.address().port;
    const feedDir = path.join(root, 'exam', 'feed');
    fs.mkdirSync(feedDir, { recursive: true });
    const env = Object.assign({}, process.env, {
      NODE_ENV: 'test', SA_EXAM_RUNNER_TEST_ROOT: root, SA_EXAM_FEED_DIR: feedDir,
      SA_EXAM_RUNNER_API_URL: 'http://127.0.0.1:' + port,
    });
    const child = await runChildAsync([path.join(T.ROOT, 'scripts', 'exam_runner.js'), '--catch-up-pass', '--reason', 'scheduler', '--max-tasks', '5', '--max-ms', '20000', '--test-transport', 'fake', '--json'], env, 40000);
    let out = null;
    try { out = JSON.parse(String(child.stdout || '')); } catch (_) { out = null; }
    T.ok(child.status === 0 && out && out.ok === true, 'CLI exit0 full chain: status=' + child.status + ' stdout=' + String(child.stdout || '').slice(0, 600) + ' stderr=' + String(child.stderr || '').slice(0, 400));
    T.ok(out.mode === 'authorized' && out.sent === 1 && out.backfilled === 1 && out.transport === 'fake' && out.modelCalls === 0 && out.billingCalls === 0, 'authorized fake counts: ' + JSON.stringify({ mode: out.mode, sent: out.sent, backfilled: out.backfilled, transport: out.transport, modelCalls: out.modelCalls, billingCalls: out.billingCalls }));
    T.ok(Array.isArray(out.processed) && out.processed.length === 1 && out.processed[0].status === 'backfilled', 'task backfilled: ' + JSON.stringify(out.processed));
    // 服务端权威结果：卷 已回填，attempt/review/answer 落盘，feed 写入测试目录
    const paperAfter = store.read(examId);
    T.eq(paperAfter.state, '已回填', 'paper backfilled by controlled API');
    T.ok(paperAfter.reviewPass === true && paperAfter.attempts.length === 1 && paperAfter.attempts[0].review && paperAfter.attempts[0].review.decision === 'pass', 'attempt + review persisted');
    const answerStore = new V.AnswerStore(path.join(root, 'exam', 'answers', 'shared'));
    const answersDir = path.join(root, 'exam', 'answers', 'shared');
    const files = fs.readdirSync(answersDir).filter((f) => f.endsWith('.json'));
    T.ok(files.length === 1, 'one answer record created');
    const ans = JSON.parse(fs.readFileSync(path.join(answersDir, files[0]), 'utf8'));
    T.ok(ans.attempts.some((a) => a.formattedAnswer && a.state === 'submitted'), 'answer attempt formattedAnswer persisted');
    const feedFiles = [];
    const walk = (d) => { if (!fs.existsSync(d)) return; for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (f.endsWith('.json')) feedFiles.push(p); } };
    walk(feedDir);
    T.ok(feedFiles.length === 1, 'feed ingested into test feed dir: ' + JSON.stringify(feedFiles));
    // 状态目录记录 passSteps，锁已释放
    T.ok(!fs.existsSync(path.join(root, 'exam', 'run', '.runner.lock')), 'lock released after CLI');
    const stateDir = path.join(root, cfg.runner.stateDir);
    const stateFiles = fs.existsSync(stateDir) ? fs.readdirSync(stateDir).filter((f) => f.includes('cli') || f.endsWith('.json')) : [];
    T.ok(stateFiles.length > 0, 'runner state files written');
    // 第二次运行：不重发（已回填终态，不再 send，sent 计数 0）
    const child2 = await runChildAsync([path.join(T.ROOT, 'scripts', 'exam_runner.js'), '--catch-up-pass', '--test-transport', 'fake', '--json'], env, 30000);
    let out2 = null; try { out2 = JSON.parse(String(child2.stdout || '')); } catch (_) { out2 = null; }
    T.ok(child2.status === 0 && out2 && out2.ok === true && out2.sent === 0 && out2.backfilled === 0, 'second pass no resend: ' + JSON.stringify({ status: child2.status, sent: out2 && out2.sent, backfilled: out2 && out2.backfilled, processed: out2 && out2.processed }));
  } finally {
    if (server) await new Promise((r) => server.close(r));
    for (const k of Object.keys(envBackup)) { if (envBackup[k] == null) delete process.env[k]; else process.env[k] = envBackup[k]; }
    T.rm(root);
  }
});

T.test('webcdp_client_fail_closed_selectors_and_stub_dispatch', async () => {
  const { WebCdpClient, selectorsFor } = require('../lib/transport/webCdpClient');
  const cfg = JSON.parse(fs.readFileSync(path.join(T.ROOT, 'config', 'exam-runner.json'), 'utf8'));
  T.ok(cfg.platforms.find((p) => p.id === 'glm').selectors && cfg.platforms.find((p) => p.id === 'chatgpt').selectors, 'glm/chatgpt selectors present');
  T.ok(selectorsFor(cfg, 'glm').selectors.input && selectorsFor(cfg, 'chatgpt').selectors.send, 'selectorsFor works');
  const badCfg = JSON.parse(JSON.stringify(cfg)); badCfg.platforms.find((p) => p.id === 'glm').selectors = undefined;
  let threw = null; try { selectorsFor(badCfg, 'glm'); } catch (e) { threw = e.code; }
  T.eq(threw, 'SELECTOR_CONFIG_MISSING', 'missing selectors fail-closed');
  const mk = (over = {}) => ({
    probe: async () => ({ href: 'https://chatglm.cn/main', input: true, send: true, reply: true, login: true, captcha: false }),
    evaluate: async (js) => /querySelector/.test(js) ? true : true,
    readReply: async () => '{"ok":true}',
    ...over,
  });
  const c1 = new WebCdpClient({ config: badCfg, platform: 'glm', session: mk() });
  let e1 = null; try { await c1.preflight(); } catch (e) { e1 = e.code; }
  T.eq(e1, 'SELECTOR_CONFIG_MISSING', 'preflight selector missing');
  const c2 = new WebCdpClient({ config: cfg, platform: 'glm', session: mk({ probe: async () => ({ href: 'https://chatglm.cn/main', input: true, send: true, captcha: true }) }) });
  let e2 = null; try { await c2.preflight(); } catch (e) { e2 = e.code; }
  T.eq(e2, 'CAPTCHA_REQUIRED', 'captcha fail-closed');
  const c3 = new WebCdpClient({ config: cfg, platform: 'glm', session: mk({ probe: async () => ({ href: 'https://chatglm.cn/main', input: false, send: true, login: true, captcha: false }) }) });
  let e3 = null; try { await c3.preflight(); } catch (e) { e3 = e.code; }
  T.eq(e3, 'SELECTOR_MISMATCH', 'selector mismatch fail-closed');
  const c4 = new WebCdpClient({ config: cfg, platform: 'glm', session: mk({ probe: async () => ({ href: 'https://chatglm.cn/main', input: true, send: true, login: false, captcha: false }) }) });
  let e4 = null; try { await c4.preflight(); } catch (e) { e4 = e.code; }
  T.eq(e4, 'LANE_SESSION_UNAVAILABLE', 'not logged in fail-closed');
  const c5 = new WebCdpClient({ config: cfg, platform: 'glm', session: null, endpoint: null });
  let e5 = null; try { await c5.preflight(); } catch (e) { e5 = e.code; }
  T.eq(e5, 'LANE_SESSION_UNAVAILABLE', 'no session fail-closed');
  const c6 = new WebCdpClient({ config: cfg, platform: 'glm', session: mk() });
  const pf = await c6.preflight();
  T.ok(pf.ok === true && pf.platform === 'glm', 'preflight ok with stub session');
  const sent = await c6.dispatch({ examId: 'M037-601318-20261231-1530', paperMarkdown: '# 测试卷' });
  T.ok(sent.ok === true && sent.receiptId && sent.replyCaptured === true && sent.platform === 'glm', 'stub dispatch ok: ' + JSON.stringify(sent));
  const fr = await c6.fetchReply({ examId: 'M037-601318-20261231-1530' });
  T.ok(fr && fr.text === '{"ok":true}' && fr.rawAnswer === '{"ok":true}', 'fetchReply reads stub reply');
  const hc = await c6.healthCheck();
  T.ok(hc.ok === true, 'healthCheck ok');
});

T.test('webcdp_production_wiring_factory_page_endpoint_and_client_injection', async () => {
  const Factory = require('../lib/examRunnerTransportFactory');
  const WC = require('../lib/transport/webCdpClient');
  const { resolvePageEndpoint } = require('../lib/transport/webCdp');
  const { EventEmitter } = require('events');
  const cfg = JSON.parse(fs.readFileSync(path.join(T.ROOT, 'config', 'exam-runner.json'), 'utf8'));
  const srv = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify([
        { type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/abc' },
        { type: 'background_page', url: 'chrome://x', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/bg' },
      ]));
    } else { res.statusCode = 404; res.end('{}'); }
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  try {
    const page = await resolvePageEndpoint('ws://127.0.0.1:' + port + '/devtools/browser/x', { timeoutMs: 1000 });
    T.eq(page.endpoint, 'ws://127.0.0.1:9222/devtools/page/abc', 'resolvePageEndpoint picks page target');
  } finally { await new Promise((r) => srv.close(r)); }
  const orig = WC.WebCdpClient;
  let ctorArgs = null, pfCalls = 0, closeCalls = 0;
  WC.WebCdpClient = class {
    constructor(o) { ctorArgs = o; }
    async preflight() { pfCalls += 1; return { ok: true, code: null, platform: this.platform }; }
    async close() { closeCalls += 1; }
  };
  try {
    const fakeChild = new EventEmitter();
    fakeChild.pid = 4321;
    fakeChild.kill = () => { fakeChild.killed = true; };
    const made = Factory.createRunnerTransport({ root: T.ROOT, config: cfg, platform: 'glm', spawnImpl: () => fakeChild });
    T.ok(made.ok === true && made.name === 'webCdp', 'production factory returns webCdp');
    const pf = await made.transport.preflight();
    T.ok(pf.ok === true && pfCalls === 1, 'factory preflight delegates to constructed WebCdpClient');
    T.ok(ctorArgs && ctorArgs.platform === 'glm' && typeof ctorArgs.endpoint === 'string' && ctorArgs.endpoint.includes('/devtools/'), 'factory constructs WebCdpClient with loopback endpoint');
    await made.transport.close();
    T.ok(closeCalls === 1 && fakeChild.killed === true, 'factory close closes client and browser');
  } finally { WC.WebCdpClient = orig; }
});
