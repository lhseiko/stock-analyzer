'use strict';
const T = require('./test_157_helpers');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');
const EP = require('../lib/examPlatforms');
const Auth = require('../lib/examRunnerAuth');
const { WebCdpTransport, resolveEdgeExecutable } = require('../lib/transport/webCdp');
const { FileBridgeTransport } = require('../lib/transport/fileBridge');

class FakeChild extends EventEmitter {
  constructor() { super(); this.pid = 4242; this.stdout = new EventEmitter(); this.stderr = new EventEmitter(); this.killed = false; }
  kill() { this.killed = true; return true; }
}

T.test('dispatch_ownership', async () => {
  const root = T.tmp('cdp');
  try {
    const cfg = EP.loadRunnerConfig();
    // 1) lifecycleOwner 非 runner 直接拒绝
    let err = null;
    try { new WebCdpTransport({ root, platform: 'glm', config: Object.assign({}, cfg, { browser: Object.assign({}, cfg.browser, { lifecycleOwner: 'ai-builtin' }) }) }); } catch (e) { err = e; }
    T.ok(err && err.code === 'BROWSER_LIFECYCLE_NOT_RUNNER', 'lifecycle owner must be runner');

    // 2) 非 loopback 调试地址拒绝
    err = null;
    try { new WebCdpTransport({ root, platform: 'glm', config: cfg, debugHost: '0.0.0.0' }); } catch (e) { err = e; }
    T.ok(err && err.code === 'CDP_NON_LOOPBACK', 'non-loopback host rejected');

    // 3) 自行 spawn 本机 Edge，独立 profile，loopback CDP，退出回收
    const calls = [];
    const fake = new FakeChild();
    const spawnImpl = (exe, args, opts) => { calls.push({ exe, args, opts }); return fake; };
    const tr = new WebCdpTransport({ root, platform: 'glm', config: cfg, spawnImpl, executablePath: 'C:\\Program Files\\Edge\\msedge.exe', debugPort: 0, headless: true });
    const started = await tr.start();
    T.ok(started.ok === true && started.pid === 4242 && started.stub === true, 'started stub');
    T.eq(calls.length, 1, 'runner spawned edge once');
    T.ok(/msedge\.exe$/i.test(calls[0].exe), 'spawn edge exe');
    const args = calls[0].args;
    T.ok(args.includes('--remote-debugging-address=127.0.0.1'), 'loopback debug address');
    T.ok(args.includes('--remote-debugging-port=0'), 'ephemeral port');
    T.ok(args.some((a) => a.startsWith('--user-data-dir=') && path.resolve(a.split('=')[1]) === path.join(root, 'exam', 'run', 'browser-profiles', 'glm')), 'independent profile dir');
    T.ok(args.includes('--headless=new') && args[args.length - 1] === 'about:blank', 'headless about:blank');
    T.ok(!args.some((a) => /deepseek|qwen|doubao|muse|chat/i.test(a)), 'no AI browser/chat url');
    // 无 cdpClient 时禁止真实派发
    err = null;
    try { await tr.dispatch({ examId: 'x', paperMarkdown: '# x' }); } catch (e) { err = e; }
    T.ok(err && err.code === 'CDP_DISPATCH_STUB_ONLY', 'dispatch stub only');
    // 注入 stub cdpClient 时只传 loopback endpoint
    let seen = null;
    const res = await tr.dispatch({ examId: 'x', paperMarkdown: '# x' }, { dispatch: async (x) => { seen = x; return { ok: true }; } });
    T.ok(res.ok === true && /^ws:\/\/127\.0\.0\.1:/.test(seen.endpoint) && seen.profileDir === tr.profileDir, 'stub cdp dispatch');
    const stopped = await tr.stop();
    T.ok(stopped.stopped === true && fake.killed === true, 'child killed on stop');
    T.ok(tr.status().running === false, 'status stopped');

    // 4) 不写死路径：缺可执行文件 → BROWSER_EXECUTABLE_MISSING
    delete process.env.SA_EDGE_EXECUTABLE;
    err = null;
    try { resolveEdgeExecutable({}, Object.assign({}, cfg, { browser: Object.assign({}, cfg.browser, { executablePath: '' }) })); } catch (e) { err = e; }
    T.ok(err && err.code === 'BROWSER_EXECUTABLE_MISSING', 'missing executable');

    // 5) 禁止指向 AI 内置浏览器
    err = null;
    try { resolveEdgeExecutable({ executablePath: 'C:\\Doubao\\msedge.exe' }, cfg); } catch (e) { err = e; }
    T.ok(err && err.code === 'AI_BROWSER_EXECUTABLE_FORBIDDEN', 'AI browser forbidden');
    // 5b) Edge 版本不支持 → 拒；支持 → 通过
    err = null;
    try { resolveEdgeExecutable({ executablePath: 'C:\\Program Files\\Edge\\msedge.exe', edgeVersion: '90.0.0.0' }, cfg); } catch (e) { err = e; }
    T.ok(err && err.code === 'BROWSER_VERSION_UNSUPPORTED', 'unsupported edge version rejected');
    T.ok(/msedge\.exe$/i.test(resolveEdgeExecutable({ executablePath: 'C:\\Program Files\\Edge\\msedge.exe', edgeVersion: '120.0.0.0' }, cfg)), 'supported edge version ok');
    // 5c) dispatchOwner / paperContextBoundary 机检（配置、webCdp、runner）
    err = null;
    try { new WebCdpTransport({ root, platform: 'glm', config: Object.assign({}, cfg, { dispatchOwner: 'doubao' }) }); } catch (e) { err = e; }
    T.ok(err && err.code === 'DISPATCH_OWNER_FORBIDDEN', 'webCdp rejects non-runner dispatchOwner');
    err = null;
    try { new WebCdpTransport({ root, platform: 'glm', config: Object.assign({}, cfg, { paperContextBoundary: 'chat_context' }) }); } catch (e) { err = e; }
    T.ok(err && err.code === 'POLICY_CONTEXT_BOUNDARY_INVALID', 'webCdp rejects bad context boundary');
    const { dispatchBatch, runLiveGateCheck } = require('../scripts/exam_runner');
    err = null;
    try { await dispatchBatch({ transport: { send: async () => ({ ok: true }) }, tasks: [], config: Object.assign({}, cfg, { dispatchOwner: 'other' }) }); } catch (e) { err = e; }
    T.ok(err && err.code === 'DISPATCH_OWNER_FORBIDDEN', 'runner dispatchBatch rejects bad dispatchOwner');

    // 6) fileBridge 默认禁用；显式启用只写本地临时目录
    err = null;
    try { new FileBridgeTransport({ dir: path.join(root, 'bridge') }); } catch (e) { err = e; }
    T.ok(err && err.code === 'FILE_BRIDGE_DISABLED', 'fileBridge disabled by default');
    const fb = new FileBridgeTransport({ dir: path.join(root, 'bridge'), enabled: true });
    const s1 = await fb.send({ idempotencyKey: 'bridge-key-1', payload: { hello: 1 } });
    const s2 = await fb.send({ idempotencyKey: 'bridge-key-1', payload: { hello: 1 } });
    T.ok(s1.duplicate === false && s2.duplicate === true, 'fileBridge idempotent');
    await fb.putReply('bridge-key-1', { ok: true });
    const rep = await fb.fetchReply('bridge-key-1');
    T.ok(rep && rep.payload.ok === true, 'fileBridge reply');

    // 7) 代码边界：runner/transport 不 require lib/ai；无模型调用
    for (const rel of ['scripts/exam_runner.js', 'scripts/exam_runner_preflight.js', 'scripts/exam_runner_dryrun.js', 'lib/transport/webCdp.js', 'lib/transport/fileBridge.js', 'lib/transport/fake.js']) {
      const src = fs.readFileSync(path.join(T.ROOT, rel), 'utf8');
      T.ok(!/require\s*\(\s*['"][^'"]*lib\/ai/.test(src), 'no lib/ai require in ' + rel);
    }
    // 8) CLI live gate：无 auth fail-closed；有合法 auth 时只开门不发车（不得假称已派发）
    const live = spawnSync(process.execPath, [path.join(T.ROOT, 'scripts', 'exam_runner.js'), '--live'], { encoding: 'utf8' });
    const hasAuth = Auth.loadAuth(path.join(T.ROOT, 'dialogue', '157-生产执行器')).exists;
    if (hasAuth) T.ok(live.status === 2 && /LIVE_DISPATCH_REQUIRES_AUTHORIZED_RUN/.test(live.stdout), 'cli --live gate open but no transport dispatch: ' + String(live.stdout || '').slice(0, 200));
    else T.ok(live.status === 2 && /LIVE_AUTH_MISSING/.test(live.stdout), 'cli --live fail closed');
    const rd = spawnSync(process.execPath, [path.join(T.ROOT, 'scripts', 'exam_runner.js'), '--run-day', '2026-12-31'], { encoding: 'utf8' });
    T.ok(rd.status === 3 && /RUN_DAY_NOT_AUTHORIZED/.test(rd.stdout), 'cli --run-day not authorized');
  } finally { T.rm(root); }
});
