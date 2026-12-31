'use strict';
// 第117条 离线测试 C：独立 worker 运行期（启动确认/心跳≠回复/T3 60min/90min 不误杀/硬超时/日志轮转）
// + 调度器异步派发/启动超时/预算门/全局互斥/消费恰好一次/重复回调/T3 迟到丢弃/一次性触发/崩溃补查/隐式汇总
// 运行：node scripts/test_worker.js （仅 Node 内置模块 + 假 CLI 脚本；全部临时目录；0 真实 CLI/模型）
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { EventEmitter } = require('events');
const ROOT = path.resolve(__dirname, '..');
const R = (m) => require(path.join(ROOT, 'relay', m));
const st = R('ai-state.js');
const sec = R('secretary.js');
const audit = R('audit.js');
const sc = R('scanner.js');
const entry = R('entry.js');
const wk = R('worker.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-117-c-'));
let passed = 0; const fails = [];
function test(name, fn) { try { fn(); passed++; console.log('PASS  ' + name); } catch (e) { fails.push({ name, error: e.stack || String(e) }); console.log('FAIL  ' + name + '  → ' + (e && e.message ? e.message : e)); } }
async function testAsync(name, fn) { try { await fn(); passed++; console.log('PASS  ' + name); } catch (e) { fails.push({ name, error: e.stack || String(e) }); console.log('FAIL  ' + name + '  → ' + (e && e.message ? e.message : e)); } }
function tmp(tag) { const d = path.join(TMP, tag + '-' + Math.random().toString(36).slice(2, 8)); fs.mkdirSync(d, { recursive: true }); return d; }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function makeEnv(tag, opts) {
  const o = opts || {};
  const root = tmp(tag);
  const dialogue = path.join(root, 'dialogue');
  const item = path.join(dialogue, '117-休眠唤醒机制');
  const outbox = path.join(item, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(dialogue, 'agents.json'), JSON.stringify({ agents: [
    { name: 'WorkBuddy', roles: ['reviewer'], cli: null },
    { name: '豆包', roles: ['proposer', 'builder'], cli: null },
    { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: 'traecli' },
    { name: 'dsh', roles: ['reviewer', 'summarizer', 'budget_approver'], cli: 'dsh' }
  ] }, null, 2), 'utf8');
  const board11 = path.join(item, '11-拍板.md');
  if (!fs.existsSync(board11)) fs.writeFileSync(board11, '# 11-拍板（测试夹具）\n用户原话：按方案执行\n', 'utf8');
  fs.mkdirSync(path.join(root, 'relay'), { recursive: true });
  fs.writeFileSync(path.join(root, 'relay', 'test-gate-legacy.json'), JSON.stringify({ version: 1, tasks: [{ task_no: '117', board_sha256: audit.sha256(fs.readFileSync(board11)) }] }, null, 2) + '\n', 'utf8');
  const original = '# 00-原话（测试）\n\n## 第 1 轮 | 2026-12-21 17:43 | 来源窗口：豆包\n\n```text\n117拍板：按 07-最终方案.md v1 执行（M1–M18 为准），同意进入 13 任务卡与离线施工（默认关闭、0 真实调用）；Trae 3 条附注与 M18 文档补项列入 13 前置清单；真实 CLI 端到端另行批准。请汇总方落 11-拍板与 13-任务卡并派工。\n```\n\n锚点：首10字=117拍板：按 07 / 末10字=13-任务卡并派工。 / 总字数=135\n';
  const originalFile = path.join(item, '00-原话.md');
  fs.writeFileSync(originalFile, original, 'utf8');
  const updated = o.updated || '2026-12-21 18:00';
  const status = o.status || ('任务：117-休眠唤醒机制\n\n阶段：待验收\n等谁：验收方(Trae)\n参与方：提案方 豆包；施工方 豆包；评审方 WorkBuddy,Trae,dsh；验收方 Trae\n上一动作：施工完成\n更新时间：' + updated + '\n');
  const statusFile = path.join(item, 'STATUS.md');
  fs.writeFileSync(statusFile, status, 'utf8');
  const wakeRow = o.wakeRow || ('2026-12-21 18:00:00 | 验收方(Trae) | 验收 | 第 117 条 | 待接 | 待验收 / ' + updated + ' | 测试行\n');
  const wakeFile = path.join(dialogue, 'WAKE.md');
  fs.writeFileSync(wakeFile, wakeRow, 'utf8');
  fs.writeFileSync(path.join(item, '09-接力包.md'), '# 09-接力包\n\n- 历史行（不得被改）\n', 'utf8');
  audit.initAutoBudget(outbox, { agents: ['Trae', 'dsh'], perAgent: 5 });
  const task = { itemDir: item, itemNo: '117', itemLabel: '第 117 条', dirName: '117-休眠唤醒机制', dialogueDir: dialogue, outboxDir: outbox, statusFile, wakeFile, originalFile };
  return { root, dialogue, item, outbox, wakeFile, statusFile, originalFile, nineFile: path.join(item, '09-接力包.md'), task };
}

function fakeChild(pid) {
  const c = new EventEmitter();
  c.pid = pid || 4242;
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.stdin = { ended: null, end(s) { this.ended = s === undefined ? '' : String(s); } };
  return c;
}

function baseRuntimeJob(env, extra) {
  return Object.assign({
    schema: wk.JOB_SCHEMA, project_root: env.root, task_dir: env.item, item_no: '117', item_label: '第 117 条',
    wake_id: 'w117-RT-Trae-验收', agent: 'Trae', role: '验收方(Trae)', reason: '验收', line_no: null, skip_wake_row: true,
    spawn_spec: { cmd: 'fake-cli', args: ['x'], shell: false, input: 'hello' }, cwd: env.root, watch_files: [],
    no_reply_ms: st.DEFAULT_NO_REPLY_MS, heartbeat_ms: 5000, log_max_bytes: 1024 * 1024, lease_ms: 300000, ai_lock_id: null
  }, extra || {});
}

function acceptanceCtx(env, extra) {
  return Object.assign({
    cwd: env.root, projectRoot: env.root, dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox,
    item: '第 117 条', itemNo: '117', agent: 'Trae', role: '验收方(Trae)', reason: '验收',
    phase: '待验收', waiting: '验收方(Trae)', actionType: 'acceptance_submit', constructionAgent: '豆包',
    statusFile: env.statusFile, wakeFile: env.wakeFile, originalFile: env.originalFile,
    files: ['dialogue/117-休眠唤醒机制/STATUS.md'], audit: audit.createAudit(env.outbox),
    cfg: {}, now: new Date('2026-12-21 18:05:00'), wakeLineNo: 1
  }, extra || {});
}

// ---------- C01 runtime 运行期 ----------
async function testRuntimeBasics() {
  const env = makeEnv('rt-basic');
  const art = path.join(env.item, 'artifact.md');
  fs.writeFileSync(art, 'v1', 'utf8');
  const job = baseRuntimeJob(env, { watch_files: [art] });
  const child = fakeChild(4242);
  let now = Date.parse('2026-12-21T18:10:00.000Z');
  let triggerSpawns = 0;
  const rt = wk.createRuntime(job, { spawn: () => child, now: () => now, manualTimers: true, workerPid: 555, workerStartedAt: '2026-12-21T18:10:00.000Z', triggerOpts: { spawnTrigger: () => { triggerSpawns++; return { pid: 9001, unref() {} }; } } });
  const r = await rt.start();
  assert.strictEqual(r.ok, true); assert.strictEqual(r.started, true);
  let ai = st.loadAiState(env.item, '117').wakes[job.wake_id];
  assert.strictEqual(ai.state, '执行任务中'); assert.ok(ai.cli_started_at); assert.ok(ai.startup_confirmed_at);
  assert.strictEqual(ai.worker_pid, 555); assert.strictEqual(ai.cli_pid, 4242);
  assert.ok(fs.existsSync(rt.paths.startedFile));
  assert.strictEqual(child.stdin.ended, 'hello');
  // 心跳推进 1 分钟：last_heartbeat_at 变，last_reply_at 不变（心跳不算回复）
  const replyBefore = ai.last_reply_at;
  now += 60000; rt.tick(now);
  ai = st.loadAiState(env.item, '117').wakes[job.wake_id];
  assert.notStrictEqual(ai.last_heartbeat_at, null);
  assert.strictEqual(Date.parse(ai.last_heartbeat_at), now);
  assert.strictEqual(ai.last_reply_at, replyBefore, '心跳不得刷新 last_reply_at');
  assert.ok(fs.existsSync(rt.paths.heartbeatFile));
  // stdout 新字节 → 算回复
  now += 1000; child.stdout.emit('data', Buffer.from('第一段 中文𠀀\n', 'utf8'));
  ai = st.loadAiState(env.item, '117').wakes[job.wake_id];
  assert.strictEqual(Date.parse(ai.last_reply_at), now);
  assert.ok(fs.readFileSync(rt.paths.stdoutLog, 'utf8').includes('第一段 中文𠀀'));
  // stderr 新字节 → 算回复
  now += 1000; child.stderr.emit('data', Buffer.from('err 行\n', 'utf8'));
  ai = st.loadAiState(env.item, '117').wakes[job.wake_id];
  assert.strictEqual(Date.parse(ai.last_reply_at), now);
  assert.ok(fs.readFileSync(rt.paths.stderrLog, 'utf8').includes('err 行'));
  // 产物更新 → 算回复且记 last_artifact_at
  now += 1000; fs.writeFileSync(art, 'v2-changed', 'utf8'); rt.tick(now);
  ai = st.loadAiState(env.item, '117').wakes[job.wake_id];
  assert.strictEqual(Date.parse(ai.last_artifact_at), now);
  assert.strictEqual(Date.parse(ai.last_reply_at), now);
  // 正常退出 → 完成 + event.json + trigger 文件（一次）
  now += 1000; child.emit('close', 0);
  const done = await rt.done;
  assert.strictEqual(done.ok, true); assert.strictEqual(done.state, '完成');
  ai = st.loadAiState(env.item, '117').wakes[job.wake_id];
  assert.strictEqual(ai.state, '完成'); assert.strictEqual(ai.terminal_reason, 'completed');
  const ev = wk.readEvent(job);
  assert.strictEqual(ev.schema, wk.WORKER_EVENT_SCHEMA); assert.strictEqual(ev.exit_code, 0); assert.strictEqual(ev.event, 'worker_finished');
  assert.ok(fs.existsSync(path.join(env.outbox, 'scheduler-triggers', job.wake_id + '.json')));
  assert.strictEqual(done.trigger && done.trigger.spawned, true, 'M7 worker 完成应先落盘释放锁后触发一次性调度');
  assert.strictEqual(triggerSpawns, 1);
  // 终态后迟到输出丢弃
  child.stdout.emit('data', Buffer.from('迟到输出', 'utf8'));
  ai = st.loadAiState(env.item, '117').wakes[job.wake_id];
  assert.ok(!fs.readFileSync(rt.paths.stdoutLog, 'utf8').includes('迟到输出'));
}

// ---------- C02 调度器侧：启动超时/预算门/锁互斥/重复派发 ----------
// ---------- C03 全链路（entry.runTask → 真实 worker 子进程 → 假 CLI → 消费写回） ----------
const TEST_ACCEPT_BODY = [
  '角色：验收方(Trae)',
  '作者：Trae',
  '时间：2026-12-21 18:10',
  '状态：有效',
  '## 第 1 轮',
  '- 要求句：117拍板：按 07-最终方案.md v1 执行（M1–M18 为准）',
  '  判定：已覆盖；证据：测试夹具输出',
  '- 要求句：同意进入 13 任务卡与离线施工（默认关闭、0 真实调用）',
  '  判定：已覆盖；证据：测试夹具输出',
  '- 要求句：Trae 3 条附注与 M18 文档补项列入 13 前置清单',
  '  判定：已覆盖；证据：测试夹具输出',
  '- 要求句：真实 CLI 端到端另行批准',
  '  判定：已覆盖；证据：测试夹具输出',
  '- 要求句：请汇总方落 11-拍板与 13-任务卡并派工',
  '  判定：已覆盖；证据：测试夹具输出',
  ''
].join('\n');
const FAKE_WORKER_CLI = `'use strict';
const fs = require('fs');
let input = '';
process.stdin.on('data', (d) => { input += d.toString('utf8'); });
process.stdin.on('end', () => {
  const mf = /^FILE:\\s*(.+)$/m.exec(input) || [];
  const ms = /^STATUS:\\s*(.+)$/m.exec(input) || [];
  const file = (mf[1] || '').trim();
  const status = (ms[1] || '').trim();
  const out = 'FILE: ' + file + '\\nSTATUS: ' + status + '\\n' + ${JSON.stringify(TEST_ACCEPT_BODY)};
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'pong' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: out } }) + '\\n');
  process.stderr.write('fake-cli stderr 一行\\n');
  process.exit(0);
});\n`;

function wakeRows(env) { return sc.parseWake(fs.readFileSync(env.wakeFile, 'utf8')).filter((r) => r.ok); }

// ---------- C04 消费边界：T3 事件扣次一次、T3 后迟到丢弃、坏退出扣次不重试、派生失败不重试 ----------
// ---------- C05 M7 一次性触发（幂等/退避/上限/注入不真 spawn） ----------
// ---------- C06 M12 调度器唤醒补查：worker 崩溃/重启遗留 ----------
// ---------- C07 M14 隐式汇总异步派发：确定性 wake_id/ai-state/预算门/幂等（不依赖真实 CLI，用假 CLI 注入） ----------
(async function main() {
  await testAsync('C01a runtime 基础', testRuntimeBasics);
  await testAsync('C01b T3 60min', async () => {
    const env = makeEnv('rt-t3-b');
    const job = baseRuntimeJob(env, { no_reply_ms: 3600000 });
    const child = fakeChild(777); let now = Date.parse('2026-12-21T18:00:00.000Z'); const killed = [];
    const rt = wk.createRuntime(job, { spawn: () => child, now: () => now, manualTimers: true, workerPid: 888, workerStartedAt: st.iso(now), kill: (p) => killed.push(p), triggerOpts: { noSpawn: true, now } });
    await rt.start();
    now = rt.startedMs + 3599999; assert.strictEqual(rt.tick(now).terminal, false);
    now = rt.startedMs + 3600000; const r = rt.tick(now);
    assert.strictEqual(r.t3, true); assert.deepStrictEqual(killed, [777]);
    const ai = st.loadAiState(env.item, '117').wakes[job.wake_id];
    assert.strictEqual(ai.state, '无回复待处理'); assert.strictEqual(ai.terminal_reason, 't3_no_reply'); assert.strictEqual(ai.attempt, 1);
    const ev = wk.readEvent(job); assert.strictEqual(ev.event, 't3_no_reply'); assert.strictEqual(ev.no_reply_ms, 3600000);
    const t3f = audit.readJsonl(path.join(env.outbox, 'failures.jsonl')).find((f) => f.error_class === 'no_reply_60m');
    assert.ok(t3f); assert.strictEqual(t3f.retried, false);
    const nAfter = rt.onOutput('stdout', Buffer.from('T3后迟到', 'utf8'), now + 1);
    assert.strictEqual(nAfter, 0, 'T3 后迟到输出被丢弃');
    assert.ok(!fs.existsSync(rt.paths.stdoutLog) || !fs.readFileSync(rt.paths.stdoutLog, 'utf8').includes('T3后迟到'));
  });
  await testAsync('C01c 90min 有回复不误杀', async () => {
    const env = makeEnv('rt-90-b');
    const job = baseRuntimeJob(env, { no_reply_ms: 3600000, hard_timeout_ms: null });
    const child = fakeChild(778); let now = Date.parse('2026-12-21T18:00:00.000Z');
    const rt = wk.createRuntime(job, { spawn: () => child, now: () => now, manualTimers: true, workerPid: 889, workerStartedAt: st.iso(now), kill: () => { throw new Error('90min 有回复不应被杀'); }, triggerOpts: { noSpawn: true } });
    await rt.start();
    for (let i = 0; i < 3; i++) { now += 35 * 60000; child.stdout.emit('data', Buffer.from('回复' + (i + 1), 'utf8')); assert.strictEqual(rt.tick(now).terminal, false); }
    const ai = st.loadAiState(env.item, '117').wakes[job.wake_id];
    assert.strictEqual(ai.state, '执行任务中'); assert.strictEqual(Date.parse(ai.last_reply_at), now);
    assert.ok(now - rt.startedMs > 360000); assert.strictEqual(rt.terminal, false);
    now += 1000; child.emit('close', 0); await rt.done;
  });
  await testAsync('C01d 硬超时/日志轮转', async () => {
    const env = makeEnv('rt-hard-b');
    const job = baseRuntimeJob(env, { hard_timeout_ms: 1000, no_reply_ms: 3600000 });
    const child = fakeChild(779); let now = Date.parse('2026-12-21T18:00:00.000Z'); const killed = [];
    const rt = wk.createRuntime(job, { spawn: () => child, now: () => now, manualTimers: true, workerPid: 890, workerStartedAt: st.iso(now), kill: (p) => killed.push(p), triggerOpts: { noSpawn: true } });
    await rt.start();
    now += 500; child.stdout.emit('data', Buffer.from('还有回复', 'utf8'));
    now = rt.startedMs + 1000; const r = rt.tick(now);
    assert.strictEqual(r.hard_timeout, true); assert.deepStrictEqual(killed, [779]);
    const ai = st.loadAiState(env.item, '117').wakes[job.wake_id];
    assert.strictEqual(ai.state, '失败'); assert.strictEqual(ai.terminal_reason, 'hard_timeout');
    const log = path.join(tmp('log'), 'x.log');
    wk.appendLog(log, Buffer.from('中文𠀀', 'utf8'), 100); assert.strictEqual(fs.readFileSync(log, 'utf8'), '中文𠀀');
    wk.appendLog(log, Buffer.from('追加', 'utf8'), 100); assert.strictEqual(fs.readFileSync(log, 'utf8'), '中文𠀀追加');
    wk.appendLog(log, Buffer.from('1234567890', 'utf8'), 8);
    assert.strictEqual(fs.readFileSync(log, 'utf8'), '12345678');
    assert.ok(fs.existsSync(log + '.1')); assert.strictEqual(fs.readFileSync(log + '.1', 'utf8'), '中文𠀀追加');
  });
  await testAsync('C02 启动超时/锁互斥（第123条：0额账本不再阻断）', async () => {
    const envB = makeEnv('budget-gate');
    audit.saveBudget(envB.outbox, audit.createEmptyBudget(0));
    const b0 = audit.canCall(audit.loadBudget(envB.outbox), {}, 'Trae', new Date('2026-12-21 18:05:00'));
    assert.strictEqual(b0.allowed, true, '0额账本/冷启动应可派发');
    assert.strictEqual(b0.blockedBy.includes('approvedTotal'), false);
    const envL = makeEnv('lock-gate');
    const held = st.acquireAiLock(envL.dialogue, { agent: 'Trae', task_no: '118', wake_id: 'other' }, { now: Date.now(), leaseMs: 600000 });
    assert.strictEqual(held.ok, true);
    let r = await wk.dispatchAsync(acceptanceCtx(envL), { switches: st.resolveSwitches({ master: true, asyncDispatch: true }) });
    assert.strictEqual(r.ok, false); assert.strictEqual(r.error, 'ai_lock_busy'); assert.strictEqual(r.queued, true);
    assert.strictEqual(r.wake_id, 'w117-L1-Trae-验收', 'R6：锁忙返回必须携带同一 wake_id');
    assert.ok(fs.readFileSync(envL.wakeFile, 'utf8').includes('| 待接 |'));
    assert.strictEqual(st.loadAiState(envL.item, '117').wakes['w117-L1-Trae-验收'], undefined);
    const env = makeEnv('startup-timeout-b');
    let killedPid = null; let spawns = 0;
    const o = { switches: st.resolveSwitches({ master: true, asyncDispatch: true }), startupTimeoutMs: 60, pollIntervalMs: 10,
      spawnWorker: () => { spawns++; return { pid: 3333, on() {}, unref() {} }; }, kill: (p) => { killedPid = p; }, pidAlive: () => true, startTime: () => '2026-12-21T18:00:00.000Z' };
    r = await wk.dispatchAsync(acceptanceCtx(env), o);
    assert.strictEqual(r.ok, false); assert.strictEqual(r.error, 'startup_timeout'); assert.strictEqual(r.no_budget_deduct, true);
    assert.strictEqual(killedPid, 3333);
    const ai = st.loadAiState(env.item, '117').wakes['w117-L1-Trae-验收'];
    assert.strictEqual(ai.state, '失败'); assert.strictEqual(ai.terminal_reason, 'startup_timeout');
    assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 0);
    assert.strictEqual(st.readAiLock(env.dialogue, 'Trae'), null);
    assert.ok(fs.readFileSync(env.wakeFile, 'utf8').includes('| 失败 |'));
    assert.strictEqual(audit.readJsonl(path.join(env.outbox, 'failures.jsonl')).filter((f) => f.error_class === 'startup_timeout').length, 1);
    const r2 = await wk.dispatchAsync(acceptanceCtx(env), o);
    assert.strictEqual(r2.ok, true); assert.strictEqual(r2.duplicate, true); assert.strictEqual(spawns, 1);
  });
  await testAsync('C03 全链路 runTask→worker→consume', async () => {
    const env = makeEnv('full');
    const fakeScript = path.join(tmp('fakecli'), 'fake_worker_cli.js');
    fs.writeFileSync(fakeScript, FAKE_WORKER_CLI, 'utf8');
    const sw = st.resolveSwitches({ master: true, asyncDispatch: true, reportConsume: true, t3Watchdog: true });
    assert.strictEqual(st.switchesFromEnv({}).asyncDispatch, false);
    const r1 = await entry.runTask({ projectRoot: env.root, item: '117', switches: sw, startupTimeoutMs: 8000, specOverride: { cmd: process.execPath, args: [fakeScript] }, triggerOpts: { noSpawn: true, dryTrigger: true } });
    assert.strictEqual(r1.ok, true, JSON.stringify({ reason: r1.reason, results: r1.results }));
    assert.strictEqual(r1.reason, 'async_dispatched', r1.reason); assert.strictEqual(r1.calls, 0);
    const wid = 'w117-L1-Trae-验收';
    assert.strictEqual(r1.results[0].wake_id, wid);
    assert.strictEqual(fs.existsSync(path.join(env.outbox, 'instance.lock')), false);
    assert.ok(wakeRows(env).some((x) => x.state === '派发中' && (String(x.note || '') + String(x.claimInfo || '')).includes('wake_id=' + wid)));
    const workerDir = path.join(env.outbox, 'workers', wid);
    let waited = 0; while (!fs.existsSync(path.join(workerDir, 'event.json')) && waited < 6000) { await sleep(50); waited += 50; }
    assert.ok(fs.existsSync(path.join(workerDir, 'event.json')));
    assert.ok(fs.readFileSync(path.join(workerDir, 'stdout.log'), 'utf8').includes('agent_message'));
    assert.ok(fs.readFileSync(path.join(workerDir, 'stderr.log'), 'utf8').includes('fake-cli stderr'));
    const ev = JSON.parse(fs.readFileSync(path.join(workerDir, 'event.json'), 'utf8'));
    assert.strictEqual(ev.exit_code, 0); assert.strictEqual(ev.event, 'worker_finished');
    // F7 新语义：子进程终态后「不再」提前释放 busy（防双重派发窗口）；busy 由父进程消费时在 secretary.lock 内释放
    const heldLock = st.readAiLock(env.dialogue, 'Trae');
    assert.ok(heldLock, '子进程终态后 AI busy 仍持有（等待父进程锁内释放）');
    assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 0);
    const r2 = await entry.runTask({ projectRoot: env.root, item: '117', switches: sw, consumeEvents: true, now: Date.now() });
    assert.strictEqual(r2.ok, true); assert.strictEqual(r2.reason, 'terminal_or_user_phase:已归档');
    assert.strictEqual(r2.async.worker_events.consumed, 1, JSON.stringify(r2.async.worker_events));
    assert.strictEqual(st.readAiLock(env.dialogue, 'Trae'), null, '父进程消费后在 secretary.lock 临界区内释放 busy');
    assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1); assert.strictEqual(audit.loadBudget(env.outbox).perAgent.Trae, 1);
    const post = st.loadAiState(env.item, '117').wakes[wid];
    assert.ok(post.event_consumed_at); assert.ok(post.budget_deducted_at);
    const statusTxt = fs.readFileSync(env.statusFile, 'utf8');
    assert.ok(statusTxt.includes('阶段：已归档'), statusTxt); assert.ok(statusTxt.includes('等谁：无'));
    assert.ok(fs.existsSync(path.join(env.item, '14-验收-Trae.md')));
    assert.ok(fs.readFileSync(path.join(env.item, '14-验收-Trae.md'), 'utf8').startsWith('<!-- relay-provenance: cli=traecli;'));
    assert.ok(fs.readFileSync(env.nineFile, 'utf8').includes('调度器：Trae'));
    assert.ok(wakeRows(env).some((x) => x.state === '已接' && String(x.note || '').includes(wid)));
    const evs = audit.readJsonl(path.join(env.outbox, 'audit.jsonl'));
    const names = evs.map((e) => e.event);
    for (const need of ['dispatch', 'worker_finished', 'report_received', 'worker_event_consumed', 'state_writeback']) assert.ok(names.includes(need), need);
    const seqs = evs.filter((e) => typeof e.seq === 'number').map((e) => e.seq);
    for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], 'audit seq 单调');
    const usedBefore = audit.loadBudget(env.outbox).totalUsed; const hashBefore = audit.sha256(fs.readFileSync(env.statusFile));
    const r3 = await entry.runTask({ projectRoot: env.root, item: '117', switches: sw, consumeEvents: true, now: Date.now() + 1000 });
    assert.strictEqual(r3.async.worker_events.consumed, 0); assert.strictEqual(r3.async.worker_events.duplicate, 1);
    assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, usedBefore);
    assert.strictEqual(audit.sha256(fs.readFileSync(env.statusFile)), hashBefore);
    assert.ok(audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).some((e) => e.event === 'duplicate_ack' && /worker_event_already_consumed/.test(e.reason || '')));
  });
  await testAsync('C04 消费边界 T3/迟到/重复', async () => {
    const env = makeEnv('edge');
    const sw = st.resolveSwitches({ master: true, asyncDispatch: true, reportConsume: true, t3Watchdog: true });
    const wid = 'w117-L1-Trae-验收';
    st.updateAiState(env.item, { owner: 't', task_no: '117', wake_id: wid, now: 1000 }, (d) => {
      const w = st.newWakeRecord({ wake_id: wid, task_no: '117', agent: 'Trae', role: '验收方(Trae)', reason: '验收', line_no: 1, state: '无回复待处理' });
      w.cli_started_at = '2026-12-21T18:00:00.000Z'; w.worker_pid = 999999; d.wakes[wid] = w; return {};
    });
    const job = { schema: wk.JOB_SCHEMA, project_root: env.root, task_dir: env.item, item_no: '117', wake_id: wid, agent: 'Trae', role: '验收方(Trae)', reason: '验收', line_no: 1, skip_wake_row: false, action_type: 'acceptance_submit', expected_file: '14-验收-Trae.md', exp: { acceptance: true, passStatus: '已归档 / 无', passPhase: '已归档', passWaiting: '无', failStatus: '待执行 / 施工方(豆包)', failPhase: '待执行', failWaiting: '施工方(豆包)' }, phase_before: '待验收', waiting_before: '验收方(Trae)', status_file: env.statusFile, wake_file: env.wakeFile, original_file: env.originalFile, status_sha256_at_dispatch: audit.sha256(fs.readFileSync(env.statusFile)), status_mtime_at_dispatch: fs.statSync(env.statusFile).mtimeMs, cli_name: 'traecli' };
    const wd = path.join(env.outbox, 'workers', wid); fs.mkdirSync(wd, { recursive: true });
    fs.writeFileSync(path.join(wd, 'stdout.log'), JSON.stringify({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'FILE: 14-验收-Trae.md\nSTATUS: 已归档 / 无\n状态：有效\n通过\n' } }) + '\n', 'utf8');
    fs.writeFileSync(path.join(wd, 'event.json'), JSON.stringify({ schema: wk.WORKER_EVENT_SCHEMA, event: 'worker_finished', wake_id: wid, task_no: '117', agent: 'Trae', exit_code: 0, stdout_log: path.join(wd, 'stdout.log'), ended_at: st.iso(3000) }), 'utf8');
    fs.mkdirSync(path.join(env.outbox, 'jobs'), { recursive: true });
    fs.writeFileSync(path.join(env.outbox, 'jobs', wid + '.json'), JSON.stringify(job), 'utf8');
    let r = wk.consumeWorkerEvents(env.root, env.task, { switches: sw, now: 4000 });
    assert.strictEqual(r.consumed, 0); assert.strictEqual(r.failed, 1, JSON.stringify(r));
    assert.ok(audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).some((e) => e.event === 'report_superseded' && e.late === true));
    assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 0);
    assert.ok(fs.readFileSync(env.statusFile, 'utf8').includes('阶段：待验收'));
    assert.ok(st.loadAiState(env.item, '117').wakes[wid].event_consumed_at !== null);
    // T3 正式事件
    const env2 = makeEnv('t3-consume');
    const wid2 = 'w117-L1-Trae-验收';
    const job2 = baseRuntimeJob(env2, { wake_id: wid2, task_dir: env2.item, project_root: env2.root, line_no: null, skip_wake_row: true, no_reply_ms: 3600000 });
    const child = fakeChild(780); let now = Date.parse('2026-12-21T18:00:00.000Z');
    const rt = wk.createRuntime(job2, { spawn: () => child, now: () => now, manualTimers: true, workerPid: 891, workerStartedAt: st.iso(now), kill: () => {}, triggerOpts: { noSpawn: true } });
    await rt.start(); now = rt.startedMs + 3600000; rt.tick(now);
    st.updateAiState(env2.item, { owner: 't', task_no: '117', wake_id: wid2, now }, (d) => { d.wakes[wid2].line_no = 1; d.wakes[wid2].skip_wake_row = false; return {}; });
    job2.line_no = 1; job2.skip_wake_row = false; job2.wake_file = env2.wakeFile;
    fs.writeFileSync(env2.wakeFile, '2026-12-21 18:00:00 | 验收方(Trae) | 验收 | 第 117 条 | 派发中 | 待验收 / 2026-12-21 18:00 | 派发中 relay-1 2026-12-21 18:00:00 wake_id=' + wid2 + '\n', 'utf8');
    fs.mkdirSync(path.join(env2.outbox, 'jobs'), { recursive: true });
    fs.writeFileSync(path.join(env2.outbox, 'jobs', wid2 + '.json'), JSON.stringify(job2), 'utf8');
    r = wk.consumeWorkerEvents(env2.root, env2.task, { switches: sw, now: now + 1000 });
    assert.strictEqual(r.failed, 1, JSON.stringify(r));
    assert.strictEqual(audit.loadBudget(env2.outbox).totalUsed, 1);
    const ai2 = st.loadAiState(env2.item, '117').wakes[wid2];
    assert.strictEqual(ai2.state, '无回复待处理'); assert.ok(ai2.budget_deducted_at); assert.ok(ai2.event_consumed_at);
    assert.ok(fs.readFileSync(env2.wakeFile, 'utf8').includes('| 失败 |'));
    assert.ok(audit.readJsonl(path.join(env2.outbox, 'audit.jsonl')).some((e) => e.event === 'watchdog' && e.action === 't3_no_reply' && e.auto_retry === false));
    r = wk.consumeWorkerEvents(env2.root, env2.task, { switches: sw, now: now + 2000 });
    assert.strictEqual(r.duplicate, 1); assert.strictEqual(audit.loadBudget(env2.outbox).totalUsed, 1);
  });
  await testAsync('C05 一次性触发幂等/退避/上限', async () => {
    const env = makeEnv('trigger');
    const job = { task_dir: env.item, item_no: '117', wake_id: 'w117-T', project_root: env.root };
    let spawned = 0; let lastArgs = null;
    const spawnTrigger = (cmd, args, opts) => { spawned++; lastArgs = { cmd, args, opts }; return { pid: 4321, unref() {} }; };
    let r = wk.triggerSchedulerOnce(job, { now: 100000, backoffMs: 5000, maxAttempts: 2, spawnTrigger });
    assert.strictEqual(r.spawned, true); assert.strictEqual(r.attempts, 1);
    assert.ok(lastArgs.args.includes('--consume-events'));
    assert.strictEqual(lastArgs.opts.env.RELAY_117_ENABLED, '1'); assert.strictEqual(lastArgs.opts.env.RELAY_117_ASYNC_DISPATCH, '1'); assert.strictEqual(lastArgs.opts.detached, true);
    r = wk.triggerSchedulerOnce(job, { now: 102000, backoffMs: 5000, maxAttempts: 2, spawnTrigger });
    assert.strictEqual(r.skipped, true); assert.strictEqual(r.reason, 'backoff'); assert.strictEqual(spawned, 1);
    r = wk.triggerSchedulerOnce(job, { now: 106000, backoffMs: 5000, maxAttempts: 2, spawnTrigger });
    assert.strictEqual(r.spawned, true); assert.strictEqual(r.attempts, 2); assert.strictEqual(spawned, 2);
    r = wk.triggerSchedulerOnce(job, { now: 200000, backoffMs: 5000, maxAttempts: 2, spawnTrigger });
    assert.strictEqual(r.skipped, true); assert.strictEqual(r.reason, 'max_attempts'); assert.strictEqual(spawned, 2);
  });
  await testAsync('C06 崩溃遗留补查 reconcile', async () => {
    const sw = st.resolveSwitches({ master: true, asyncDispatch: true, reportConsume: true });
    const seed = (env, wid, extra) => {
      const lock = st.acquireAiLock(env.dialogue, { agent: 'Trae', task_no: '117', wake_id: wid, worker_pid: 999999, worker_started_at: '2026-12-21T18:00:00.000Z' }, { now: Date.now() });
      st.updateAiState(env.item, { owner: 'seed', task_no: '117', wake_id: wid, now: 1000 }, (d) => {
        const w = st.newWakeRecord({ wake_id: wid, task_no: '117', agent: 'Trae', reason: '验收', line_no: 1, state: '执行任务中' });
        w.worker_pid = 999999; w.worker_started_at = '2026-12-21T18:00:00.000Z'; w.dispatch_lock_id = lock.lock.lock_id;
        Object.assign(w, extra || {}); d.wakes[wid] = w; return {};
      });
    };
    const envA = makeEnv('rec-a'); const widA = 'w117-L1-Trae-验收'; seed(envA, widA);
    let r = wk.reconcileWorkerState(envA.root, envA.task, { switches: sw, now: Date.now(), pidAlive: () => false });
    assert.strictEqual(r.recovered, 1);
    assert.strictEqual(st.loadAiState(envA.item, '117').wakes[widA].state, '失败');
    assert.strictEqual(st.loadAiState(envA.item, '117').wakes[widA].terminal_reason, 'worker_lost');
    assert.strictEqual(st.readAiLock(envA.dialogue, 'Trae'), null);
    assert.strictEqual(audit.loadBudget(envA.outbox).totalUsed, 0);
    assert.ok(fs.readFileSync(envA.wakeFile, 'utf8').includes('| 失败 |'));
    assert.ok(audit.readJsonl(path.join(envA.outbox, 'audit.jsonl')).some((e) => e.event === 'watchdog' && e.action === 'worker_lost_recovered'));
    const envB = makeEnv('rec-b'); const widB = 'w117-L1-Trae-验收'; seed(envB, widB, { cli_started_at: '2026-12-21T18:00:00.000Z' });
    r = wk.reconcileWorkerState(envB.root, envB.task, { switches: sw, now: Date.parse('2026-12-21T18:10:00.000Z'), pidAlive: () => false });
    assert.strictEqual(r.recovered, 1); assert.strictEqual(audit.loadBudget(envB.outbox).totalUsed, 1);
    const envC = makeEnv('rec-c'); const widC = 'w117-L1-Trae-验收'; seed(envC, widC, { cli_started_at: '2026-12-21T18:00:00.000Z' });
    r = wk.reconcileWorkerState(envC.root, envC.task, { switches: sw, now: Date.now(), pidAlive: () => true, startTime: () => '2026-12-21T18:00:00.000Z' });
    assert.strictEqual(r.recovered, 0); assert.strictEqual(r.results[0].action, 'alive_or_unknown');
    assert.strictEqual(st.loadAiState(envC.item, '117').wakes[widC].state, '执行任务中'); assert.ok(st.readAiLock(envC.dialogue, 'Trae'));
    const envD = makeEnv('rec-d'); const widD = 'w117-L1-Trae-验收'; seed(envD, widD, { cli_started_at: '2026-12-21T18:00:00.000Z' });
    fs.mkdirSync(path.join(envD.outbox, 'workers', widD), { recursive: true });
    fs.writeFileSync(path.join(envD.outbox, 'workers', widD, 'event.json'), '{}', 'utf8');
    r = wk.reconcileWorkerState(envD.root, envD.task, { switches: sw, now: Date.now(), pidAlive: () => false });
    assert.strictEqual(r.results[0].action, 'event_pending_consume');
    assert.strictEqual(st.loadAiState(envD.item, '117').wakes[widD].state, '执行任务中');
  });
  await testAsync('C07 隐式汇总异步派发', async () => {
    const env = makeEnv('implicit', { status: '任务：117-休眠唤醒机制\n\n阶段：待汇总\n等谁：汇总方(dsh)\n参与方：x\n上一动作：评审完成\n更新时间：2026-12-21 18:00\n', wakeRow: '' });
    const fakeScript = path.join(tmp('fakecli2'), 'fake_summary_cli.js');
    fs.writeFileSync(fakeScript, FAKE_WORKER_CLI, 'utf8');
    const sw = st.resolveSwitches({ master: true, asyncDispatch: true, implicitSummaryAsync: true, reportConsume: true });
    const ctx = { cwd: env.root, projectRoot: env.root, dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox, item: '第 117 条', itemNo: '117', agent: 'dsh', role: '汇总方(dsh)', reason: '汇总', phase: '待汇总', waiting: '汇总方(dsh)', actionType: 'summary_submit', statusFile: env.statusFile, wakeFile: env.wakeFile, originalFile: env.originalFile, files: ['dialogue/117-休眠唤醒机制/STATUS.md'], audit: audit.createAudit(env.outbox), cfg: {}, now: new Date('2026-12-21 18:05:00'), skipWakeRow: true, implicit: true };
    const o = { switches: sw, startupTimeoutMs: 8000, pollIntervalMs: 20, specOverride: { cmd: process.execPath, args: [fakeScript] }, triggerOpts: { noSpawn: true, dryTrigger: true } };
    const r = await wk.dispatchAsync(ctx, o);
    assert.strictEqual(r.ok, true, JSON.stringify(r)); assert.strictEqual(r.dispatched, true);
    const wid = 'w117-implicit-summary-dsh'; assert.strictEqual(r.wake_id, wid);
    const ai = st.loadAiState(env.item, '117').wakes[wid];
    assert.ok(ai); assert.strictEqual(ai.implicit, true); assert.ok(ai.cli_started_at);
    assert.ok(!fs.readFileSync(env.wakeFile, 'utf8').includes('wake_id=' + wid));
    const r2 = await wk.dispatchAsync(ctx, o);
    assert.strictEqual(r2.duplicate, true); assert.strictEqual(r2.dispatched, false);
    const env2 = makeEnv('implicit-nobudget', { status: '任务：117-休眠唤醒机制\n\n阶段：待汇总\n等谁：汇总方(dsh)\n更新时间：2026-12-21 18:00\n', wakeRow: '' });
    audit.saveBudget(env2.outbox, audit.createEmptyBudget(0));
    const ctx2 = Object.assign({}, ctx, { itemDir: env2.item, outboxDir: env2.outbox, dialogueDir: env2.dialogue, statusFile: env2.statusFile, wakeFile: env2.wakeFile, originalFile: env2.originalFile, audit: audit.createAudit(env2.outbox) });
    const r3 = await wk.dispatchAsync(ctx2, o);
    assert.strictEqual(r3.ok, true, JSON.stringify(r3)); assert.strictEqual(r3.dispatched, true, '0额账本不再阻断隐式汇总派发');
  });

  await testAsync('C08 双调度器并发：同 AI 跨任务只许一个派发持有 ai-lock，另一个 ai_lock_busy 不写 ai-state/不认领 WAKE', async () => {
    const envA = makeEnv('dual-a');
    const envB = makeEnv('dual-b', { status: '任务：117-休眠唤醒机制\n\n阶段：待验收\n等谁：验收方(Trae)\n更新时间：2026-12-21 18:00\n' });
    const o = { switches: st.resolveSwitches({ master: true, asyncDispatch: true }), startupTimeoutMs: 200, pollIntervalMs: 10,
      spawnWorker: () => ({ pid: 4444, on() {}, unref() {} }), kill: () => {}, pidAlive: () => true, startTime: () => '2026-12-21T18:00:00.000Z' };
    const p1 = wk.dispatchAsync(acceptanceCtx(envA), o);
    await sleep(25);
    const r2 = await wk.dispatchAsync(acceptanceCtx(envB, { dialogueDir: envA.dialogue }), o);
    assert.strictEqual(r2.ok, false); assert.strictEqual(r2.error, 'ai_lock_busy');
    assert.ok(fs.readFileSync(envB.wakeFile, 'utf8').includes('| 待接 |'), '忙的调度器不得认领 WAKE 行');
    assert.deepStrictEqual(Object.keys(st.loadAiState(envB.item, '117').wakes), [], '忙的调度器不得写 ai-state');
    const r1 = await p1;
    assert.strictEqual(r1.ok, false); assert.strictEqual(r1.error, 'startup_timeout');
    assert.strictEqual(st.readAiLock(envA.dialogue, 'Trae'), null);
  });
  await testAsync('C07b M14 entry 隐式汇总真实入口：待汇总/汇总方(dsh) 无 WAKE 行→合成行异步派发确定性 wake_id、不写 WAKE、写 ai-state', async () => {
    const env = makeEnv('implicit-entry', { status: '任务：117-休眠唤醒机制\n\n阶段：待汇总\n等谁：汇总方(dsh)\n参与方：x\n上一动作：评审完成\n更新时间：2026-12-21 18:00\n', wakeRow: '' });
    fs.writeFileSync(path.join(env.item, '03-评审-WorkBuddy.md'), '# 03-评审\n\n状态：有效\n\n## 原话核对\n一致\n\n同意\n', 'utf8');
    fs.writeFileSync(path.join(env.item, '03-评审-Trae.md'), '# 03-评审\n\n状态：有效\n\n## 原话核对\n一致\n\n同意\n', 'utf8');
    fs.writeFileSync(path.join(env.item, '13-任务卡.md'), '# 任务卡\n', 'utf8');
    const fakeScript = path.join(tmp('fakecli3'), 'fake_summary_cli.js');
    fs.writeFileSync(fakeScript, FAKE_WORKER_CLI, 'utf8');
    const sw = st.resolveSwitches({ master: true, asyncDispatch: true, implicitSummaryAsync: true, reportConsume: true });
    const r = await entry.runTask({ projectRoot: env.root, item: '117', switches: sw, startupTimeoutMs: 8000, specOverride: { cmd: process.execPath, args: [fakeScript] }, triggerOpts: { noSpawn: true, dryTrigger: true } });
    assert.strictEqual(r.ok, true, JSON.stringify({ reason: r.reason, results: r.results, async: r.async }));
    assert.strictEqual(r.reason, 'async_dispatched', r.reason);
    assert.strictEqual(r.results[0].implicit, true);
    assert.strictEqual(r.results[0].wake_id, 'w117-implicit-summary-dsh');
    const ai = st.loadAiState(env.item, '117').wakes['w117-implicit-summary-dsh'];
    assert.ok(ai && ai.implicit === true);
    assert.ok(fs.existsSync(path.join(env.outbox, 'jobs', 'w117-implicit-summary-dsh.json')));
    assert.ok(!fs.readFileSync(env.wakeFile, 'utf8').includes('wake_id='), '隐式汇总不得新写 WAKE 行');
  });

  await testAsync('C09 R5/R6：异步最后评审解析 summarizer；锁忙入队携带非空 wake_id', async () => {
    const env = makeEnv('r5-last', { status: '任务：117-休眠唤醒机制\n\n阶段：待评审\n等谁：评审方(WorkBuddy,dsh)\n参与方：提案方 豆包；施工方 豆包；评审方 WorkBuddy,dsh；汇总方=dsh\n上一动作：评审\n更新时间：2026-12-21 18:00\n', wakeRow: '' });
    const ctxLast = { cwd: env.root, projectRoot: env.root, itemDir: env.item, itemNo: '117', item: '第 117 条', agent: 'dsh', role: '评审方', reason: '评审', phase: '待评审', waiting: '评审方(WorkBuddy,dsh)', isLastReviewer: true, remainingReviewers: [], lastIsProposer: false, participants: ['WorkBuddy', 'dsh'], actionType: 'review_submit', statusFile: env.statusFile, wakeFile: env.wakeFile, originalFile: env.originalFile, files: ['dialogue/117-休眠唤醒机制/STATUS.md'] };
    const prep = wk.buildAsyncJob(ctxLast, {});
    assert.strictEqual(prep.exp.ok, true, JSON.stringify(prep.exp));
    assert.strictEqual(prep.exp.phase, '待汇总');
    assert.strictEqual(prep.exp.waiting, '汇总方(dsh)', 'R5：最后一位评审异步路径必须解析出汇总方');
    // 名册去掉 summarizer 后，同样路径必须明确 summarizer_conflict（不抛未捕获异常）
    const envNo = makeEnv('r5-nosm', { status: '任务：117-休眠唤醒机制\n\n阶段：待评审\n等谁：评审方(WorkBuddy,dsh)\n参与方：提案方 豆包；评审方 WorkBuddy,dsh\n上一动作：评审\n更新时间：2026-12-21 18:00\n', wakeRow: '' });
    fs.writeFileSync(path.join(envNo.dialogue, 'agents.json'), JSON.stringify({ agents: [{ name: '豆包', roles: ['builder'], cli: null }, { name: 'WorkBuddy', roles: ['reviewer'], cli: null }, { name: 'dsh', roles: ['reviewer'], cli: 'dsh' }] }), 'utf8');
    assert.throws(() => wk.buildAsyncJob(Object.assign({}, ctxLast, { projectRoot: envNo.root, cwd: envNo.root, itemDir: envNo.item, statusFile: envNo.statusFile, wakeFile: envNo.wakeFile, originalFile: envNo.originalFile }), {}), /summarizer_conflict/);

    // R6：entry 真实路径锁忙入队，pending-dispatches 的 wake_id 非 null 且稳定
    const envQ = makeEnv('r6-queue');
    const held = st.acquireAiLock(envQ.dialogue, { agent: 'Trae', task_no: '118', wake_id: 'other-task' }, { now: Date.now(), leaseMs: 600000 });
    assert.strictEqual(held.ok, true);
    const sw = st.resolveSwitches({ master: true, asyncDispatch: true });
    const rq = await entry.runTask({ projectRoot: envQ.root, item: '117', switches: sw, startupTimeoutMs: 100, pollIntervalMs: 5 });
    assert.strictEqual(rq.reason, 'async_ai_lock_ai_lock_busy', JSON.stringify({ reason: rq.reason, results: rq.results }));
    assert.ok(rq.results[0].wake_id, 'dispatchAsync 锁忙返回 wake_id 非空');
    const qdoc = JSON.parse(fs.readFileSync(path.join(envQ.dialogue, '.scheduler', 'pending-dispatches.json'), 'utf8'));
    const qi = (qdoc.items || []).find((x) => x.wake_id);
    assert.ok(qi && qi.wake_id === rq.results[0].wake_id, 'entry 入队不得写 null wake_id: ' + JSON.stringify(qdoc));
    assert.strictEqual(qi.owner_agent, 'Trae');
    assert.ok(rq.async.worker_events && Array.isArray(rq.async.worker_events.events));
  });

  await testAsync('C10 接收失败不静默：parse/extract_fail 写 failures+ASK+保全报告；末尾标记块改为拒绝', async () => {
    // c) 第130条 S1：末尾标记块回退退役，parseFileBlocks 与 parseCliOutput 双路均拒绝
    const wr = R('writer.js');
    const trailing = '## 复验报告\n\n状态：有效\n\n结论：通过，正文在标记块之前。\n\nFILE: 14-验收-Trae.md\nSTATUS: 已归档 / 无\n';
    const pf = wr.parseFileBlocks(trailing);
    assert.strictEqual(pf.ok, false, JSON.stringify(pf)); assert.strictEqual(pf.error, 'no_block');
    const pc = wr.parseCliOutput(trailing);
    assert.strictEqual(pc.ok, false, JSON.stringify(pc)); assert.strictEqual(pc.error, 'no_block');
    // 开头连续两行（允许前置空行）才通过
    const good = '\n\nFILE: 14-验收-Trae.md\nSTATUS: 已归档 / 无\n状态：有效\n结论：通过\n';
    assert.strictEqual(wr.parseFileBlocks(good).ok, true);
    assert.strictEqual(wr.parseCliOutput(good).ok, true);
    const stillEmpty = wr.parseFileBlocks('FILE: 14-验收-Trae.md\nSTATUS: 已归档 / 无\n');
    assert.strictEqual(stillEmpty.ok, false); assert.ok(/empty_body|no_block/.test(stillEmpty.error));
    // a+b) 异步消费失败：failures（error_class/stage/wake_id/stdout 路径）+ ASK + 报告保全 + 释放 AI 锁
    const runFail = (tag, stdoutText, wantErr, cliName) => {
      const env = makeEnv(tag);
      const wid = 'w117-L1-Trae-验收'; const sw = st.resolveSwitches({ master: true, asyncDispatch: true, reportConsume: true, t3Watchdog: true });
      const lock = st.acquireAiLock(env.dialogue, { agent: 'Trae', task_no: '117', wake_id: wid }, { now: Date.now(), leaseMs: 600000 });
      assert.strictEqual(lock.ok, true, JSON.stringify(lock));
      st.updateAiState(env.item, { owner: 't', task_no: '117', wake_id: wid, now: 1000 }, (d) => {
        const w = st.newWakeRecord({ wake_id: wid, task_no: '117', agent: 'Trae', role: '验收方(Trae)', reason: '验收', line_no: 1, state: '执行任务中' });
        w.dispatch_lock_id = lock.lock.lock_id; w.cli_started_at = '2026-12-21T18:00:00.000Z'; w.worker_pid = 999999; d.wakes[wid] = w; return {};
      });
      fs.writeFileSync(env.wakeFile, '2026-12-21 18:00:00 | 验收方(Trae) | 验收 | 第 117 条 | 派发中 | 待验收 / 2026-12-21 18:00 | 派发中 relay-1 2026-12-21 18:00:00 wake_id=' + wid + '\n', 'utf8');
      const job = { schema: wk.JOB_SCHEMA, project_root: env.root, task_dir: env.item, item_no: '117', wake_id: wid, agent: 'Trae', role: '验收方(Trae)', reason: '验收', line_no: 1, skip_wake_row: false, action_type: 'acceptance_submit', expected_file: '14-验收-Trae.md', exp: { acceptance: true, passStatus: '已归档 / 无', passPhase: '已归档', passWaiting: '无', failStatus: '待执行 / 施工方(豆包)', failPhase: '待执行', failWaiting: '施工方(豆包)' }, phase_before: '待验收', waiting_before: '验收方(Trae)', status_file: env.statusFile, wake_file: env.wakeFile, original_file: env.originalFile, status_sha256_at_dispatch: audit.sha256(fs.readFileSync(env.statusFile)), status_mtime_at_dispatch: fs.statSync(env.statusFile).mtimeMs, cli_name: cliName || 'dsh', ai_lock_id: lock.lock.lock_id };
      const wd = path.join(env.outbox, 'workers', wid); fs.mkdirSync(wd, { recursive: true });
      fs.writeFileSync(path.join(wd, 'stdout.log'), stdoutText, 'utf8');
      fs.writeFileSync(path.join(wd, 'event.json'), JSON.stringify({ schema: wk.WORKER_EVENT_SCHEMA, event: 'worker_finished', wake_id: wid, task_no: '117', agent: 'Trae', exit_code: 0, stdout_log: path.join(wd, 'stdout.log'), ended_at: st.iso(3000) }), 'utf8');
      fs.mkdirSync(path.join(env.outbox, 'jobs'), { recursive: true });
      fs.writeFileSync(path.join(env.outbox, 'jobs', wid + '.json'), JSON.stringify(job), 'utf8');
      const r = wk.consumeWorkerEvents(env.root, env.task, { switches: sw, now: 4000 });
      assert.strictEqual(r.failed, 1, JSON.stringify(r));
      assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1, '扣次仅一次');
      const fl = audit.readJsonl(path.join(env.outbox, 'failures.jsonl')).find((x) => x.stage === 'consume' && x.wake_id === wid && String(x.error).startsWith(wantErr));
      assert.ok(fl, '应写 failures.jsonl: ' + JSON.stringify(audit.readJsonl(path.join(env.outbox, 'failures.jsonl'))));
      assert.ok(fl.error_class === 'parse' || fl.error_class === 'format', fl.error_class);
      assert.ok(fl.stdout_log && fl.stdout_log.endsWith('stdout.log'));
      const rp = path.join(env.outbox, 'reports', wid + '-report.txt');
      assert.ok(fs.existsSync(rp), '保全报告存在'); assert.ok(fs.readFileSync(rp, 'utf8').includes('不能丢的正文'), '保全原文');
      assert.strictEqual(fl.report_path, 'outbox/reports/' + wid + '-report.txt');
      const ask = fs.readFileSync(path.join(env.item, 'ASK.md'), 'utf8');
      assert.ok(ask.includes(wid) && ask.includes(fl.report_path) && ask.includes(wantErr), 'ASK 应含 wake_id/报告路径/失败原因');
      const wake = sc.parseWake(fs.readFileSync(env.wakeFile, 'utf8')).filter((x) => x.ok)[0];
      assert.strictEqual(wake.state, '失败');
      assert.ok(String(wake.note || '').includes(fl.report_path), 'WAKE 备注带报告路径');
      assert.strictEqual(st.readAiLock(env.dialogue, 'Trae'), null, '失败收尾释放 AI 锁，不静默占锁');
    };
    runFail('c10-parse', '这是不合格正文：不能丢的正文但没有 FILE 标记块。\n', 'parse:format_retry_failed:');
    runFail('c10-extract', '没有任何结构化 JSON 的纯文本：不能丢的正文。\n', 'extract_fail:', 'traecli');
  });

  await testAsync('C11 第130条 S1 同 wake 单次格式返修：首次 no_block→返修成功落盘/再次失败 failAsync+ASK', async () => {
    const mkScript = (mode) => `'use strict';
let input = '';
process.stdin.on('data', (d) => { input += d.toString('utf8'); });
process.stdin.on('end', () => {
  const isRetry = input.includes('<<<FIRST_ROUND_START>>>');
  let text;
  if (isRetry) {
    const m = /<<<FIRST_ROUND_START>>>\\r?\\n([\\s\\S]*?)\\r?\\n<<<FIRST_ROUND_END>>>/.exec(input);
    const body = m ? m[1] : ${JSON.stringify(TEST_ACCEPT_BODY)};
    text = ${JSON.stringify(mode === 'ok' ? '' : '仍然没有标记块的第二轮原文')} + (${JSON.stringify(mode === 'ok')} ? ('FILE: 14-验收-Trae.md\\nSTATUS: 已归档 / 无\\n' + body) : '');
  } else {
    text = ${JSON.stringify(TEST_ACCEPT_BODY)};
  }
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text } }) + '\\n');
  process.exit(0);
});\n`;
    const sw = st.resolveSwitches({ master: true, asyncDispatch: true, reportConsume: true, t3Watchdog: true });
    // A) 返修成功
    const env = makeEnv('retry-ok');
    const scriptOk = path.join(tmp('fakecli-ok'), 'fake_ok.js');
    fs.writeFileSync(scriptOk, mkScript('ok'), 'utf8');
    const wakesBefore = wakeRows(env).length;
    let r = await entry.runTask({ projectRoot: env.root, item: '117', switches: sw, startupTimeoutMs: 8000, specOverride: { cmd: process.execPath, args: [scriptOk] }, triggerOpts: { noSpawn: true, dryTrigger: true } });
    assert.strictEqual(r.ok, true, JSON.stringify({ reason: r.reason, results: r.results }));
    const wid = 'w117-L1-Trae-验收';
    const wd = path.join(env.outbox, 'workers', wid);
    let waited = 0; while (!fs.existsSync(path.join(wd, 'event.json')) && waited < 6000) { await sleep(50); waited += 50; }
    r = await entry.runTask({ projectRoot: env.root, item: '117', switches: sw, consumeEvents: true, now: Date.now() });
    assert.strictEqual(r.ok, true, JSON.stringify({ reason: r.reason, async: r.async }));
    assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1, '预算只扣一次');
    assert.strictEqual(wakeRows(env).length, wakesBefore, 'WAKE 数不增');
    assert.ok(fs.existsSync(path.join(env.item, '14-验收-Trae.md')), '返修成功后正式 14 落盘');
    assert.ok(fs.readFileSync(path.join(env.item, '14-验收-Trae.md'), 'utf8').includes('角色：验收方(Trae)'));
    const r1p = path.join(env.outbox, 'reports', 'format-retry', wid + '-attempt1.txt');
    const r2p = path.join(env.outbox, 'reports', 'format-retry', wid + '-attempt2.txt');
    assert.ok(fs.existsSync(r1p) && fs.existsSync(r2p), '两轮原文均保全');
    assert.ok(fs.readFileSync(r1p, 'utf8').includes('角色：验收方(Trae)'));
    assert.ok(fs.readFileSync(r2p, 'utf8').includes('FILE: 14-验收-Trae.md'));
    const evs = audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).map((e) => e.event);
    for (const need of ['format_retry_attempted', 'format_retry_recovered', 'format_retry_cost_warning']) assert.ok(evs.includes(need), need);
    const job = JSON.parse(fs.readFileSync(path.join(env.outbox, 'jobs', wid + '.json'), 'utf8'));
    assert.strictEqual(job.format_retry_attempted, true, 'job 持久化 format_retry_attempted');
    const aiRec = st.loadAiState(env.item, '117').wakes[wid];
    assert.strictEqual(aiRec.format_retry_attempted, true, 'ai-state 持久化 format_retry_attempted');
    // B) 再次 no_block：failAsync + ASK，两轮原文保全
    const env2 = makeEnv('retry-fail');
    const scriptBad = path.join(tmp('fakecli-bad'), 'fake_bad.js');
    fs.writeFileSync(scriptBad, mkScript('bad'), 'utf8');
    const wakesBefore2 = wakeRows(env2).length;
    await entry.runTask({ projectRoot: env2.root, item: '117', switches: sw, startupTimeoutMs: 8000, specOverride: { cmd: process.execPath, args: [scriptBad] }, triggerOpts: { noSpawn: true, dryTrigger: true } });
    const wd2 = path.join(env2.outbox, 'workers', wid);
    waited = 0; while (!fs.existsSync(path.join(wd2, 'event.json')) && waited < 6000) { await sleep(50); waited += 50; }
    r = await entry.runTask({ projectRoot: env2.root, item: '117', switches: sw, consumeEvents: true, now: Date.now() });
    assert.strictEqual(audit.loadBudget(env2.outbox).totalUsed, 1, '失败也只扣一次');
    assert.strictEqual(wakeRows(env2).length, wakesBefore2, 'WAKE 数不增');
    assert.ok(!fs.existsSync(path.join(env2.item, '14-验收-Trae.md')), '未落盘正式 14');
    assert.ok(fs.readFileSync(path.join(env2.item, 'STATUS.md'), 'utf8').includes('阶段：待验收'), 'STATUS 不推进');
    assert.ok(fs.readFileSync(path.join(env2.item, 'ASK.md'), 'utf8').includes('format_retry_failed'), '写 ASK');
    assert.ok(fs.existsSync(path.join(env2.outbox, 'reports', 'format-retry', wid + '-attempt1.txt')));
    assert.ok(fs.existsSync(path.join(env2.outbox, 'reports', 'format-retry', wid + '-attempt2.txt')));
    const evs2 = audit.readJsonl(path.join(env2.outbox, 'audit.jsonl')).map((e) => e.event);
    for (const need of ['format_retry_attempted', 'format_retry_failed', 'format_retry_cost_warning']) assert.ok(evs2.includes(need), need);
    // C) 防重入：同一 job 已记录 format_retry_attempted 再调用直接 blocked
    const env3 = makeEnv('retry-reentry');
    st.updateAiState(env3.item, { owner: 't', task_no: '117', wake_id: wid, now: 1000 }, (d) => {
      const w = st.newWakeRecord({ wake_id: wid, task_no: '117', agent: 'Trae', role: '验收方(Trae)', reason: '验收', line_no: 1, state: '无回复待处理' });
      w.format_retry_attempted = true; d.wakes[wid] = w; return {};
    });
    fs.mkdirSync(path.join(env3.outbox, 'jobs'), { recursive: true });
    const job3 = { wake_id: wid, agent: 'Trae', item_no: '117', task_dir: env3.item, project_root: env3.root, expected_file: '14-验收-Trae.md', exp: { acceptance: true, passStatus: '已归档 / 无', failStatus: '待执行 / 施工方(豆包)' }, spawn_spec: { cmd: process.execPath, args: [scriptOk] } };
    fs.writeFileSync(path.join(env3.outbox, 'jobs', wid + '.json'), JSON.stringify(job3), 'utf8');
    const rt = wk.performFormatRetry(job3, { itemDir: env3.item, item_no: '117' }, env3.outbox, '原始正文', () => {});
    assert.strictEqual(rt.reentry, true); assert.strictEqual(rt.attempted, false);
  });
  await testAsync('C12 第130条 S2 canRebaseSamePhase：需求代际一致才放行，等待项/任务卡/期望产物/代际缺失均拒', async () => {
    const env = makeEnv('rebase');
    fs.writeFileSync(path.join(env.item, '13-任务卡.md'), '# 任务卡 v1\n', 'utf8');
    fs.writeFileSync(path.join(env.item, '14-验收-Trae.md'), '# 旧验收\n', 'utf8');
    const cur = () => sc.readStatus(env.statusFile);
    const genOf = () => sec.currentRequirementGeneration(env.item, cur(), '14-验收-Trae.md');
    const job = { wake_id: 'w', item_no: '117', agent: 'Trae', action_type: 'acceptance_submit', phase_before: '待验收', waiting_before: '验收方(Trae)', expected_file: '14-验收-Trae.md', task_dir: env.item, requirement_generation: genOf() };
    assert.strictEqual(wk.canRebaseSamePhase(job, cur(), 'acceptance_submit', job.requirement_generation), true, '同代际允许 rebase');
    assert.strictEqual(wk.canRebaseSamePhase(job, cur(), 'acceptance_submit', 'other-generation'), false, '报告代际不一致拒');
    const stNoGen = JSON.parse(JSON.stringify(job)); delete stNoGen.requirement_generation;
    assert.strictEqual(wk.canRebaseSamePhase(stNoGen, cur(), 'acceptance_submit'), false, '缺 requirement_generation 拒');
    const stWait = JSON.parse(JSON.stringify(job)); stWait.waiting_before = '验收方(WorkBuddy)';
    assert.strictEqual(wk.canRebaseSamePhase(stWait, cur(), 'acceptance_submit'), false, '等待项代次变化拒');
    const rawSt = fs.readFileSync(env.statusFile, 'utf8');
    fs.writeFileSync(path.join(env.item, '13-任务卡.md'), '# 任务卡 v2\n', 'utf8');
    assert.strictEqual(wk.canRebaseSamePhase(job, cur(), 'acceptance_submit'), false, '任务卡哈希变化拒');
    fs.writeFileSync(path.join(env.item, '13-任务卡.md'), '# 任务卡 v1\n', 'utf8');
    fs.writeFileSync(path.join(env.item, '14-验收-Trae.md'), '# 新验收产物\n', 'utf8');
    assert.strictEqual(wk.canRebaseSamePhase(job, cur(), 'acceptance_submit'), false, '期望产物摘要变化拒');
    fs.writeFileSync(path.join(env.item, '14-验收-Trae.md'), '# 旧验收\n', 'utf8');
    assert.strictEqual(wk.canRebaseSamePhase(job, cur(), 'acceptance_submit'), true, '恢复后同代际仍允许');
    // 同阶段仅更新时间/上一动作变化：代际不变
    fs.writeFileSync(env.statusFile, rawSt.replace(/更新时间：.*/, '更新时间：2099-01-01 00:00').replace(/上一动作：.*/, '上一动作：无变化'), 'utf8');
    assert.strictEqual(wk.canRebaseSamePhase(job, cur(), 'acceptance_submit'), true, '仅更新时间/上一动作变化仍允许 rebase');
    // 当前等待不再需要该 agent
    fs.writeFileSync(env.statusFile, rawSt.replace(/等谁：.*/, '等谁：验收方(WorkBuddy)'), 'utf8');
    assert.strictEqual(wk.canRebaseSamePhase(job, cur(), 'acceptance_submit'), false, '当前不再需要该 agent 拒');
    fs.writeFileSync(env.statusFile, rawSt.replace(/阶段：.*/, '阶段：已归档'), 'utf8');
    assert.strictEqual(wk.canRebaseSamePhase(job, cur(), 'acceptance_submit'), false, '终态拒');
  });

  await testAsync('C13 第130条 S3 异步硬闸拒绝：候选进 rejected/ + ASK，不落正式 14、不改归档', async () => {
    const env = makeEnv('s3-reject');
    const badBody = '角色：验收方(Trae)\n作者：Trae\n时间：2026-12-21 18:10\n状态：有效\n## 第 1 轮\n- 117拍板：按 07-最终方案.md v1 执行（M1–M18 为准） 判定：已覆盖；证据：a.js\n';
    const script = `'use strict';
let input=''; process.stdin.on('data',d=>input+=d); process.stdin.on('end',()=>{
  const text = 'FILE: 14-验收-Trae.md\\nSTATUS: 已归档 / 无\\n' + ${JSON.stringify(badBody)};
  process.stdout.write(JSON.stringify({ type:'item.completed', item:{ id:'i1', type:'agent_message', text } })+'\\n');
  process.exit(0);
});\n`;
    const p = path.join(tmp('fakecli-s3'), 'fake_bad_accept.js');
    fs.writeFileSync(p, script, 'utf8');
    const sw = st.resolveSwitches({ master: true, asyncDispatch: true, reportConsume: true, t3Watchdog: true });
    await entry.runTask({ projectRoot: env.root, item: '117', switches: sw, startupTimeoutMs: 8000, specOverride: { cmd: process.execPath, args: [p] }, triggerOpts: { noSpawn: true, dryTrigger: true } });
    const wid = 'w117-L1-Trae-验收';
    const wd = path.join(env.outbox, 'workers', wid);
    let waited = 0; while (!fs.existsSync(path.join(wd, 'event.json')) && waited < 6000) { await sleep(50); waited += 50; }
    const r = await entry.runTask({ projectRoot: env.root, item: '117', switches: sw, consumeEvents: true, now: Date.now() });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const rej = path.join(env.outbox, 'reports', 'rejected', wid + '-14-验收-Trae.md');
    assert.ok(fs.existsSync(rej), '拒绝候选应保存到 rejected/');
    assert.ok(fs.readFileSync(rej, 'utf8').includes('状态：作废：硬闸拒绝'));
    assert.ok(fs.readFileSync(rej, 'utf8').includes('硬闸拒绝'));
    assert.strictEqual(fs.existsSync(path.join(env.outbox, 'reports', 'candidates', wid + '-14-验收-Trae.md')), false, '候选临时文件应删除');
    assert.strictEqual(fs.existsSync(path.join(env.item, '14-验收-Trae.md')), false, '不得生成正式 14');
    assert.ok(fs.readFileSync(env.statusFile, 'utf8').includes('阶段：待验收'), 'STATUS 不得改归档');
    const ask = fs.readFileSync(path.join(env.item, 'ASK.md'), 'utf8');
    assert.ok(ask.includes('acceptance_verbatim_reject') && ask.includes('outbox/reports/rejected/'), 'ASK 应记录拒绝与路径');
    const wake = sc.parseWake(fs.readFileSync(env.wakeFile, 'utf8')).filter((x) => x.ok)[0];
    assert.strictEqual(wake.state, '待用户', 'WAKE 置待用户');
    assert.ok(audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).some((e) => e.event === 'acceptance_verbatim_reject' && e.rejected_path));
  });

  if (fails.length) { console.log('\nFAILED ' + fails.length + '/' + (passed + fails.length)); for (const f of fails) console.log('--- ' + f.name + '\n' + f.error); process.exitCode = 1; }
  else { console.log('\n通过/总数：' + passed + '/' + passed); }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
})();
