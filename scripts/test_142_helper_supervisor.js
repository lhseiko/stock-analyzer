// 第142条：小帮手工作台托管（relay/muse-bridge/supervisor.js + helper.js）测试
// 纯本地、0 业务模型、全部写 os.tmpdir() 临时沙箱、结束时清理；真实项目 relay/muse-bridge 与 dialogue 不写。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const supervisor = require(path.join(ROOT, 'relay', 'muse-bridge', 'supervisor.js'));
const helper = require(path.join(ROOT, 'relay', 'muse-bridge', 'helper.js'));

const sandboxes = [];
let passCount = 0;
const failures = [];

function sha256(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function mkSandbox(opts) {
  const o = opts || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa142-'));
  sandboxes.push(root);
  const relay = path.join(root, 'relay');
  const bridge = path.join(relay, 'muse-bridge');
  fs.mkdirSync(bridge, { recursive: true });
  if (o.copyCode !== false) {
    fs.copyFileSync(path.join(ROOT, 'relay', 'muse-bridge', 'supervisor.js'), path.join(bridge, 'supervisor.js'));
    fs.copyFileSync(path.join(ROOT, 'relay', 'muse-bridge', 'helper.js'), path.join(bridge, 'helper.js'));
    fs.copyFileSync(path.join(ROOT, 'relay', 'ai-state.js'), path.join(relay, 'ai-state.js'));
    fs.copyFileSync(path.join(ROOT, 'relay', 'audit.js'), path.join(relay, 'audit.js'));
  }
  if (o.config !== undefined) {
    if (typeof o.config === 'string') fs.writeFileSync(path.join(relay, 'secretary.config.json'), o.config, 'utf8');
    else fs.writeFileSync(path.join(relay, 'secretary.config.json'), JSON.stringify({ helper: o.config }, null, 2), 'utf8');
  } else if (o.copyCode !== false) {
    fs.copyFileSync(path.join(ROOT, 'relay', 'secretary.config.json'), path.join(relay, 'secretary.config.json'));
  }
  return root;
}
function bridgeDir(root) { return path.join(root, 'relay', 'muse-bridge'); }
function lockPath(root) { return path.join(bridgeDir(root), 'helper.lock'); }
function takeoverPath(root) { return path.join(bridgeDir(root), 'helper.lock.takeover'); }
function logPath(root) { return path.join(bridgeDir(root), 'supervisor.log'); }
function writeJson(file, obj) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj), 'utf8'); }
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function waitFor(fn, timeoutMs, label) {
  const end = Date.now() + (timeoutMs || 8000);
  return new Promise((resolve, reject) => {
    const tick = () => {
      let v = false;
      try { v = fn(); } catch (_) {}
      if (v) return resolve(v);
      if (Date.now() > end) return reject(new Error('waitFor timeout: ' + (label || '')));
      setTimeout(tick, 100);
    };
    tick();
  });
}
function isAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } }
function killPid(pid) { try { process.kill(pid); } catch (_) {} try { cp.execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch (_) {} }
function cleanupSandboxes() {
  for (const r of sandboxes) { try { fs.rmSync(r, { recursive: true, force: true }); } catch (_) {} }
}

async function run(name, fn) {
  try { await fn(); passCount++; console.log('PASS ' + name); }
  catch (e) { failures.push({ name, error: e }); console.error('FAIL ' + name + ': ' + (e && e.stack || e)); }
}

(async function main() {
  await run('T1 配置/默认值/损坏/开关/无 lockStaleMs', async () => {
    const s1 = mkSandbox({ config: { enabled: false } });
    const c1 = supervisor.loadHelperConfig(s1);
    assert.strictEqual(c1.enabled, false);
    assert.strictEqual(c1.intervalMs, 10000);
    assert.strictEqual(c1.ensureTimeoutMs, 12000);
    assert.ok(!('lockStaleMs' in c1));
    let spawnCalled = 0;
    const r1 = await supervisor.ensureHelper(s1, { cfg: c1, spawnHelper: () => { spawnCalled++; return { pid: 1 }; } });
    assert.strictEqual(r1.disabled, true);
    assert.strictEqual(spawnCalled, 0);
    const w1 = supervisor.startHelperWatchdog(s1, { cfg: c1 });
    assert.strictEqual(w1.disabled, true);
    w1.stop();

    const s2 = mkSandbox({ config: '{ bad json' });
    const c2 = supervisor.loadHelperConfig(s2);
    assert.strictEqual(c2.enabled, true);
    assert.strictEqual(c2.configCorrupt, true);
    assert.strictEqual(c2.intervalMs, 10000);

    const s3 = mkSandbox();
    const c3 = supervisor.loadHelperConfig(s3);
    assert.strictEqual(c3.enabled, true);
    assert.strictEqual(c3.intervalMs, 10000);
    assert.strictEqual(c3.ensureTimeoutMs, 12000);
    const realCfgRaw = readJson(path.join(ROOT, 'relay', 'secretary.config.json'));
    assert.strictEqual(realCfgRaw.helper.enabled, true);
    assert.strictEqual(realCfgRaw.helper.intervalMs, 10000);
    assert.strictEqual(realCfgRaw.helper.ensureTimeoutMs, 12000);
    assert.ok(!('lockStaleMs' in realCfgRaw.helper));

    const oldEnv = process.env.SA_NO_MUSE_HELPER;
    try {
      process.env.SA_NO_MUSE_HELPER = '1';
      const cEnv = supervisor.loadHelperConfig(s3);
      assert.strictEqual(cEnv.enabled, false);
      const re = await supervisor.ensureHelper(s3, { spawnHelper: () => { throw new Error('should not spawn'); } });
      assert.strictEqual(re.disabled, true);
      assert.strictEqual(re.reason, 'helper_disabled');
    } finally {
      if (oldEnv === undefined) delete process.env.SA_NO_MUSE_HELPER; else process.env.SA_NO_MUSE_HELPER = oldEnv;
    }
  });

  await run('T1b defaultSpawnHelper 参数注入与 server 接入边界', async () => {
    const s = mkSandbox();
    let captured = null; let unrefCalled = false;
    const fakeChild = { pid: 4321, once: () => {}, unref: () => { unrefCalled = true; } };
    const res = supervisor.defaultSpawnHelper(s, {
      parentPid: 12345,
      spawn: (exe, args, options) => { captured = { exe, args, options }; return fakeChild; }
    });
    assert.ok(captured);
    assert.strictEqual(captured.exe, process.execPath);
    assert.strictEqual(captured.args[0], path.join(s, 'relay', 'muse-bridge', 'helper.js'));
    assert.ok(path.isAbsolute(captured.args[0]));
    assert.strictEqual(captured.options.cwd, s);
    assert.strictEqual(captured.options.detached, true);
    assert.strictEqual(captured.options.stdio, 'ignore');
    assert.strictEqual(captured.options.windowsHide, true);
    assert.strictEqual(captured.options.env.SA_HELPER_ROOT, s);
    assert.strictEqual(captured.options.env.SA_HELPER_PARENT_PID, '12345');
    assert.strictEqual(unrefCalled, true);
    assert.strictEqual(res.pid, 4321);

    const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(serverSrc.includes('helperSupervisor.ensureHelper(__dirname).then('));
    assert.ok(serverSrc.includes(".catch((e) => { recordStartupBug('muse_helper'"));
    assert.ok(serverSrc.includes('helperSupervisor.startHelperWatchdog(__dirname, { noInitialEnsure: true })'));
    assert.ok(/\[第142条\]/.test(serverSrc));
    assert.ok(!/await\s+ensureHelper/.test(serverSrc));
    const startVbs = fs.readFileSync(path.join(ROOT, 'start.vbs'), 'utf8');
    assert.ok(startVbs.includes('WshShell.Run cmd, 0, False'));
    const entrySrc = fs.readFileSync(path.join(ROOT, 'relay', 'entry.js'), 'utf8');
    assert.ok(!entrySrc.includes('helperSupervisor'));
    const helperSrc = fs.readFileSync(path.join(ROOT, 'relay', 'muse-bridge', 'helper.js'), 'utf8');
    assert.ok(/windowsHide:\s*true/.test(helperSrc));
    assert.ok(/shell:\s*false/.test(helperSrc));
    assert.ok(/timeout:\s*RUN_TIMEOUT_MS/.test(helperSrc));
    assert.ok(/RUN_TIMEOUT_MS\s*=\s*180000/.test(helperSrc));
    assert.ok(/\['relay\\\\entry\.js', '--item', String\(req\.item\)\]/.test(helperSrc));
  });

  await run('T2 锁状态/原子发布/takeover 互斥与残留回收', async () => {
    const s = mkSandbox();
    // alive:true -> already_running，原锁 raw 哈希不变
    writeJson(lockPath(s), { pid: 111, process_start: 'ps-old', token: 'old-token', started_at: 'x', parent_pid: null });
    const h1 = sha256(lockPath(s));
    let r = supervisor.acquireHelperLock(s, { pid: process.pid, token: 'new-token', processStart: null, parentPid: null, checkIdentity: () => ({ alive: true, reason: 'same_process' }) });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'already_running');
    assert.strictEqual(sha256(lockPath(s)), h1);
    assert.ok(fs.readFileSync(logPath(s), 'utf8').includes('already_running'));

    // alive:null -> identity_unknown，不碰锁不 spawn
    writeJson(lockPath(s), { pid: 222, process_start: null, token: 'old2', started_at: 'x', parent_pid: null });
    const h2 = sha256(lockPath(s));
    r = supervisor.acquireHelperLock(s, { pid: process.pid, token: 'new-token', processStart: null, parentPid: null, checkIdentity: () => ({ alive: null, reason: 'identity_unknown' }) });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'identity_unknown');
    assert.strictEqual(sha256(lockPath(s)), h2);

    // alive:false -> 受控接管成功；错 token 不删他人锁
    writeJson(lockPath(s), { pid: 333, process_start: 'ps-dead', token: 'dead-token', started_at: 'old', parent_pid: null });
    r = supervisor.acquireHelperLock(s, { pid: process.pid, token: 'new-token', processStart: null, parentPid: 777, checkIdentity: () => ({ alive: false, reason: 'dead' }) });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.takeover, true);
    const cur = readJson(lockPath(s));
    assert.strictEqual(cur.pid, process.pid);
    assert.strictEqual(cur.token, 'new-token');
    assert.strictEqual(cur.parent_pid, 777);
    assert.ok(fs.readFileSync(logPath(s), 'utf8').includes('helper_lock_takeover'));
    const beforeRaw = fs.readFileSync(lockPath(s), 'utf8');
    assert.strictEqual(supervisor.releaseHelperLock(s, 'wrong-token'), false);
    assert.strictEqual(fs.readFileSync(lockPath(s), 'utf8'), beforeRaw);
    assert.strictEqual(supervisor.releaseHelperLock(s, 'new-token'), true);
    assert.ok(!fs.existsSync(lockPath(s)));

    // 损坏锁：受控互斥下回收，新锁完整 JSON，无 tmp 残留
    fs.writeFileSync(lockPath(s), '{"pid":', 'utf8');
    r = supervisor.acquireHelperLock(s, { pid: process.pid, token: 'tok-corrupt', processStart: null, parentPid: null, checkIdentity: () => ({ alive: false }) });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(readJson(lockPath(s)).token, 'tok-corrupt');
    const bridgeFiles = fs.readdirSync(bridgeDir(s));
    assert.ok(!bridgeFiles.some((f) => f.startsWith('helper.lock.tmp-')));
    assert.ok(!bridgeFiles.some((f) => f.startsWith('helper.lock.stale-')));
    supervisor.releaseHelperLock(s, 'tok-corrupt');

    // 活 takeover 持有者不被误删
    writeJson(takeoverPath(s), { pid: process.pid, process_start: null, token: 'live-takeover', ts: Date.now() });
    const tLiveHash = sha256(takeoverPath(s));
    let tk = supervisor.acquireTakeoverMutex(s, { pid: process.pid, processStart: null, token: 'me' });
    assert.strictEqual(tk.ok, false);
    assert.strictEqual(tk.error, 'lock_busy');
    assert.strictEqual(sha256(takeoverPath(s)), tLiveHash);

    // 孤儿（死持有者）takeover 可安全回收
    writeJson(takeoverPath(s), { pid: 99999999, process_start: null, token: 'dead-takeover', ts: Date.now() - 1000 });
    tk = supervisor.acquireTakeoverMutex(s, { pid: process.pid, processStart: null, token: 'me2' });
    assert.strictEqual(tk.ok, true);
    assert.strictEqual(readJson(takeoverPath(s)).token, 'me2');
    assert.ok(fs.readFileSync(logPath(s), 'utf8').includes('takeover_mutex_takeover'));
    assert.strictEqual(supervisor.releaseTakeoverMutex(s, 'me2'), true);
    assert.ok(!fs.existsSync(takeoverPath(s)));

    // 损坏 takeover：未过 15s 不回收；过期后可回收
    fs.writeFileSync(takeoverPath(s), 'garbage', 'utf8');
    const now = Date.now();
    fs.utimesSync(takeoverPath(s), new Date(now), new Date(now));
    tk = supervisor.acquireTakeoverMutex(s, { pid: process.pid, processStart: null, token: 'me3' });
    assert.strictEqual(tk.ok, false);
    assert.strictEqual(tk.error, 'lock_busy');
    assert.strictEqual(fs.readFileSync(takeoverPath(s), 'utf8'), 'garbage');
    const old = new Date(Date.now() - 20000);
    fs.utimesSync(takeoverPath(s), old, old);
    tk = supervisor.acquireTakeoverMutex(s, { pid: process.pid, processStart: null, token: 'me4' });
    assert.strictEqual(tk.ok, true);
    assert.strictEqual(readJson(takeoverPath(s)).token, 'me4');
    supervisor.releaseTakeoverMutex(s, 'me4');
    assert.ok(!fs.existsSync(takeoverPath(s)));

    // 第三方在发布瞬间抢先创建 helper.lock：不得删对方新锁
    writeJson(lockPath(s), { pid: 500, process_start: null, token: 'seed-dead', started_at: 'x', parent_pid: null });
    const origLink = fs.linkSync;
    let firstLink = true;
    let thirdRaw = null;
    fs.linkSync = function (src, dest) {
      if (firstLink) {
        firstLink = false;
        thirdRaw = JSON.stringify({ pid: 600, process_start: null, token: 'third-party', started_at: 'x', parent_pid: null });
        fs.writeFileSync(dest, thirdRaw, 'utf8');
        const e = new Error('EEXIST: third party'); e.code = 'EEXIST'; throw e;
      }
      return origLink.call(fs, src, dest);
    };
    try {
      r = supervisor.acquireHelperLock(s, {
        pid: process.pid, token: 'mine', processStart: null, parentPid: null,
        checkIdentity: (pid) => ({ alive: pid === 600, reason: pid === 600 ? 'same_process' : 'dead' })
      });
    } finally { fs.linkSync = origLink; }
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'already_running');
    assert.ok(fs.existsSync(lockPath(s)));
    assert.strictEqual(fs.readFileSync(lockPath(s), 'utf8'), thirdRaw, '第三方新锁不得被删/改');
    fs.unlinkSync(lockPath(s));

    // 并发接管：两进程同抢死锁，恰一方成功
    const s2 = mkSandbox();
    writeJson(lockPath(s2), { pid: 500, process_start: null, token: 'seed-dead', started_at: 'x', parent_pid: null });
    const runnerPath = path.join(s2, 'runner.js');
    const runnerSrc = `
      const path=require('path');
      const sup=require(path.join(${JSON.stringify(s2)},'relay','muse-bridge','supervisor.js'));
      const ai=require(path.join(${JSON.stringify(s2)},'relay','ai-state.js'));
      const root=${JSON.stringify(s2)};
      const r=sup.acquireHelperLock(root,{pid:process.pid,token:'tok-'+process.pid,processStart:null,parentPid:null,checkIdentity:(pid,ps)=>{ if(pid===500) return {alive:false,reason:'dead'}; return ai.checkProcessIdentity(pid,ps); }});
      console.log(JSON.stringify(r)); setTimeout(()=>process.exit(0),500);
    `;
    fs.writeFileSync(runnerPath, runnerSrc, 'utf8');
    const runOne = () => new Promise((resolve) => {
      const ch = cp.spawn(process.execPath, [runnerPath], { cwd: s2, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; ch.stdout.on('data', (d) => { out += d.toString('utf8'); });
      ch.on('close', () => { let j = null; try { j = JSON.parse(out.trim().split(/\r?\n/).pop()); } catch (_) {} resolve(j || { parseError: out }); });
    });
    const pair = await Promise.all([runOne(), runOne()]);
    const okCount = pair.filter((x) => x && x.ok === true).length;
    assert.strictEqual(okCount, 1, '并发接管必须恰一方成功: ' + JSON.stringify(pair));
    const loser = pair.find((x) => !x.ok);
    assert.ok(['already_running', 'lock_busy', 'identity_unknown'].includes(loser.error), '失败方错误=' + JSON.stringify(loser));
  });

  await run('T3 状态判定/看门狗/不 spawn/不抛/stop 生效', async () => {
    const s = mkSandbox({ config: { enabled: true, intervalMs: 250, ensureTimeoutMs: 180 } });
    // identityUnknown 不 spawn 不碰锁
    writeJson(lockPath(s), { pid: 777, process_start: null, token: 't777', started_at: 'x', parent_pid: null });
    const raw777 = sha256(lockPath(s));
    let spawns = 0;
    let r = await supervisor.ensureHelper(s, {
      cfg: supervisor.loadHelperConfig(s),
      checkIdentity: () => ({ alive: null, reason: 'unknown' }),
      spawnHelper: () => { spawns++; return { pid: 8888, getExitCode: () => null }; }
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'identity_unknown');
    assert.strictEqual(spawns, 0);
    assert.strictEqual(sha256(lockPath(s)), raw777);
    fs.unlinkSync(lockPath(s));

    // alive true -> already_running 不 spawn
    writeJson(lockPath(s), { pid: 778, process_start: null, token: 't778', started_at: 'x', parent_pid: null });
    r = await supervisor.ensureHelper(s, {
      cfg: supervisor.loadHelperConfig(s),
      checkIdentity: () => ({ alive: true, reason: 'same_process' }),
      spawnHelper: () => { spawns++; return { pid: 8889, getExitCode: () => null }; }
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.already, true);
    assert.strictEqual(r.reason, 'already_running');
    assert.strictEqual(spawns, 0);
    fs.unlinkSync(lockPath(s));

    // 看门狗：失败累计不抛；stop 后不再触发；timer.unref 被调用
    let unrefCalled = false;
    const realSetInterval = global.setInterval;
    global.setInterval = function (fn, ms) {
      const t = realSetInterval(fn, ms);
      if (t && typeof t.unref === 'function') {
        const orig = t.unref.bind(t);
        t.unref = () => { unrefCalled = true; return orig(); };
      }
      return t;
    };
    let wd;
    try {
      spawns = 0;
      wd = supervisor.startHelperWatchdog(s, {
        cfg: supervisor.loadHelperConfig(s),
        spawnHelper: () => { spawns++; return { pid: 4242, getExitCode: () => null }; },
        parentPid: process.pid
      });
      await Promise.all([wd.startPromise, sleep(700)]);
    } finally { global.setInterval = realSetInterval; }
    assert.strictEqual(unrefCalled, true, 'timer.unref 应被调用');
    const spawnsBeforeStop = spawns;
    assert.ok(spawnsBeforeStop >= 2, '看门狗应累计重试: ' + spawnsBeforeStop);
    wd.stop();
    await sleep(500);
    assert.strictEqual(spawns, spawnsBeforeStop, 'stop 后不应再触发');
    const logTxt = fs.readFileSync(logPath(s), 'utf8');
    assert.ok(logTxt.includes('host_helper_watchdog_recover_failed'));
    assert.ok(logTxt.includes('helper_lock_not_acquired'));
  });

  await run('T4 helper 行为/require 无副作用/buildCommand 白名单与路径', async () => {
    const s = mkSandbox();
    const cmd = helper.buildCommand({ command: 'dispatch', item: '142' });
    assert.strictEqual(cmd.error, undefined);
    assert.strictEqual(cmd.exe, process.execPath);
    assert.deepStrictEqual(cmd.args, ['relay\\entry.js', '--item', '142']);
    assert.ok(helper.buildCommand({ command: 'dispatch', item: '1;rm' }).error);
    assert.ok(helper.buildCommand({ command: 'other', item: '1' }).error);
    const helperSrc = fs.readFileSync(path.join(ROOT, 'relay', 'muse-bridge', 'helper.js'), 'utf8');
    assert.ok(/if \(require\.main === module\)/.test(helperSrc));
    assert.ok(/const PROJECT_ROOT = path\.resolve\(process\.env\.SA_HELPER_ROOT/.test(helperSrc));
    assert.ok(/const NODE_EXE = process\.env\.SA_HELPER_NODE_EXE \|\| process\.execPath/.test(helperSrc));

    // require(helper) 不建目录/不写日志/不起定时器
    const s3 = mkSandbox();
    const s4 = mkSandbox();
    fs.rmSync(bridgeDir(s4), { recursive: true, force: true });
    const out = cp.execFileSync(process.execPath, ['-e', `process.env.SA_HELPER_ROOT=${JSON.stringify(s4)}; const h=require(${JSON.stringify(path.join(bridgeDir(s3), 'helper.js'))}); console.log('REQUIRED:'+h.PROJECT_ROOT);`], { encoding: 'utf8', windowsHide: true });
    assert.ok(out.includes('REQUIRED'));
    assert.ok(!fs.existsSync(bridgeDir(s4)), 'require(helper) 不应创建目录');
    const out2 = cp.execFileSync(process.execPath, ['-e', `process.env.SA_HELPER_NODE_EXE='C:\\\\fake\\\\node.exe'; process.env.SA_HELPER_ROOT=${JSON.stringify(s3)}; const h=require(${JSON.stringify(path.join(bridgeDir(s3), 'helper.js'))}); console.log(h.buildCommand({command:'dispatch',item:'7'}).exe);`], { encoding: 'utf8', windowsHide: true }).trim();
    assert.strictEqual(out2, 'C:\\fake\\node.exe');
  });

  await run('T5 真实 helper：父退空闲(parent_gone) 及锁释放', async () => {
    const s = mkSandbox();
    const hp = path.join(bridgeDir(s), 'helper.js');
    const ch = cp.spawn(process.execPath, [hp], {
      cwd: s, windowsHide: true, stdio: 'ignore',
      env: Object.assign({}, process.env, { SA_HELPER_ROOT: s, SA_HELPER_PARENT_PID: '99999999', SA_HELPER_NODE_EXE: process.execPath })
    });
    const exit = await new Promise((resolve) => {
      const timer = setTimeout(() => { killPid(ch.pid); resolve({ timeout: true }); }, 12000);
      ch.on('close', (code) => { clearTimeout(timer); resolve({ code }); });
    });
    assert.ok(!exit.timeout, 'helper 应在父 PID 死亡时很快退出');
    assert.strictEqual(exit.code, 0);
    assert.ok(!fs.existsSync(lockPath(s)), '退出后锁应释放');
    const blog = fs.readFileSync(path.join(bridgeDir(s), 'bridge.log'), 'utf8');
    assert.ok(blog.includes('parent_gone'), 'bridge.log 应含 parent_gone');
  });

  await run('T6 helper 子进程 spawn 含 windowsHide:true/shell:false 且临时 root 目录齐全', async () => {
    const s = mkSandbox();
    // stub entry.js：输出固定文本后退出 0
    fs.mkdirSync(path.join(s, 'relay'), { recursive: true });
    fs.writeFileSync(path.join(s, 'relay', 'entry.js'), "console.log('stub-ok'); process.exit(0);", 'utf8');
    const inbox = path.join(bridgeDir(s), 'inbox');
    fs.mkdirSync(inbox, { recursive: true });
    writeJson(path.join(inbox, 'dispatch-1.json'), { id: 'dispatch-1', command: 'dispatch', item: '1' });
    const hp = path.join(bridgeDir(s), 'helper.js');
    const ch = cp.spawn(process.execPath, [hp], {
      cwd: s, windowsHide: true, stdio: 'ignore',
      env: Object.assign({}, process.env, { SA_HELPER_ROOT: s, SA_HELPER_NODE_EXE: process.execPath })
    });
    try {
      const outFile = path.join(bridgeDir(s), 'outbox', 'dispatch-1.json');
      await waitFor(() => fs.existsSync(outFile) && fs.existsSync(lockPath(s)), 12000, 'outbox/lock');
      const res = readJson(outFile);
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.exitCode, 0);
      assert.ok(res.stdout.includes('stub-ok'));
      assert.ok(fs.existsSync(path.join(bridgeDir(s), 'done', 'dispatch-1.json')));
      assert.ok(!fs.existsSync(path.join(inbox, 'dispatch-1.json')));
      assert.strictEqual(readJson(lockPath(s)).pid, ch.pid);
      assert.ok(fs.existsSync(path.join(bridgeDir(s), 'bridge.log')));
    } finally {
      killPid(ch.pid);
    }
  });

  cleanupSandboxes();
  console.log(`\n${failures.length === 0 ? 'PASS' : 'FAIL'} test_142_helper_supervisor: ${passCount} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.error('- ' + f.name + ': ' + (f.error && f.error.message || f.error));
    process.exit(1);
  }
  process.exit(0);
})().catch((e) => {
  cleanupSandboxes();
  console.error('FATAL', e && e.stack || e);
  process.exit(1);
});