'use strict';
/* 第 122 条 Phase 1e · test_secretary_daemon.js
 * 覆盖验收 9①–⑬：配置/短阈值、单实例锁、心跳状态、事件门控与等待用户、
 * 失联 reconcile 两类指纹稳定、游标去重/不推进/退避、状态推进自动恢复、连续未解决停派发、
 * 人工确认只重试一次+重新计次再告警、游标写失败降级不落绿、损坏重建/无法重建降级、
 * 无 CLI 复制卡哈希幂等、异步不阻塞、空闲保活、ensureDaemon 自动恢复、host 恢复失败停派发、daemon.log 独立。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const cp = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const daemon = require('../relay/secretary-daemon');
const st = require('../relay/ai-state');

let pass = 0; const failures = [];
async function test(name, fn) { try { await fn(); pass++; console.log('PASS ' + name); } catch (e) { failures.push({ name, error: e }); console.log('FAIL ' + name + ' :: ' + (e && e.message)); } }
const TMPBASE = path.join(ROOT, 'tmp', 'r122-test-daemon-' + process.pid);
const NOW = Date.parse('2026-12-23T03:00:00.000Z');
async function tick(root, opts) { const r = await daemon.runTickOnce(root, opts); if (r && r.dispatches && r.dispatches.length) await Promise.all(r.dispatches); return r; }
function freshDir(name) { const d = path.join(TMPBASE, name); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(path.join(d, 'dialogue'), { recursive: true }); fs.writeFileSync(path.join(d, 'dialogue', 'WAKE.md'), '# WAKE\n', 'utf8'); return d; }
function write(file, txt) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, txt, 'utf8'); }
function writeJson(file, obj) { write(file, JSON.stringify(obj, null, 2)); }
function indexRows(root, rows) { write(path.join(root, 'dialogue', 'INDEX.md'), ['| 编号 | 主题 | 阶段 | 更新时间 | 一句话 | 状态 |', '|---|---|---|---|---|---|'].concat(rows.map((r) => '| ' + r.no + ' | ' + (r.subject || '值班测试') + ' | ' + (r.phase || '待评审') + ' | 2026-12-23 10:00 | x | active |')).join('\n') + '\n'); }
function makeActive(root, no, subject, phase, waiting) {
  const dir = path.join(root, 'dialogue', no + '-' + subject);
  write(path.join(dir, 'STATUS.md'), '任务：' + no + '-' + subject + '\n阶段：' + (phase || '待评审') + '\n等谁：' + (waiting || '评审方(Trae)') + '\n更新时间：2026-12-23 10:00\n');
  writeJson(path.join(dir, 'outbox', 'ai-state.json'), st.emptyAiState(no));
  return dir;
}
function appendWake(root, text) { const f = path.join(root, 'dialogue', 'WAKE.md'); const prev = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '# WAKE\n'; write(f, prev + text); }
function setStatus(dir, text) { write(path.join(dir, 'STATUS.md'), text); }
function seedState(root, state) { write(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), JSON.stringify(state, null, 2)); }
function makeLostTask(root, no) {
  const dir = makeActive(root, no, '失联测试');
  const wid = 'w' + no + '-L10-Trae-评审';
  const ai = st.emptyAiState(no); ai.version = 1;
  ai.wakes[wid] = { wake_id: wid, agent: 'Trae', role: '评审方', reason: '评审', state: '失败', worker_pid: 555555, worker_started_at: '2026-12-23T01:00:00.000Z', last_heartbeat_at: '2026-12-23T01:01:00.000Z', last_reply_at: '2026-12-23T01:00:30.000Z' };
  writeJson(path.join(dir, 'outbox', 'ai-state.json'), ai);
  return { dir, wid };
}

(async function run() {
  fs.rmSync(TMPBASE, { recursive: true, force: true }); fs.mkdirSync(TMPBASE, { recursive: true });

  await test('01 配置默认值：10 秒、空闲 30 秒、短阈值 30s 独立于 T3、退避/阈值/恢复参数', () => {
    const cfg = daemon.loadDaemonConfig(ROOT);
    assert.strictEqual(cfg.enabled, true);
    assert.strictEqual(cfg.intervalMs, 10000);
    assert.strictEqual(cfg.idleIntervalMs, 30000);
    assert.strictEqual(cfg.daemonHeartbeatMissMs, 30000);
    assert.strictEqual(cfg.reconcileIntervalMs, 30000);
    assert.strictEqual(cfg.backoffBaseMs, 30000);
    assert.strictEqual(cfg.backoffMaxMs, 600000);
    assert.strictEqual(cfg.failureThreshold, 5);
    assert.strictEqual(cfg.cursorFailThreshold, 3);
    assert.strictEqual(cfg.maxRecoverFailures, 3);
    assert.strictEqual(cfg.ensureTimeoutMs, 5000);
    assert.notStrictEqual(cfg.daemonHeartbeatMissMs, st.DEFAULT_NO_REPLY_MS);
  });

  await test('02 单实例锁：第二个抢锁拒绝、释放后可接管；陈旧锁接管留痕', () => {
    const root = freshDir('lock1');
    const a = daemon.acquireDaemonLock(root, { now: NOW, checkIdentity: () => ({ alive: true, reason: 'injected_alive' }) });
    assert.strictEqual(a.ok, true); assert.ok(a.token);
    const b = daemon.acquireDaemonLock(root, { now: NOW, checkIdentity: () => ({ alive: true, reason: 'injected_alive' }) });
    assert.strictEqual(b.ok, false); assert.strictEqual(b.error, 'already_running');
    assert.strictEqual(daemon.releaseDaemonLock(root, 'wrong'), false);
    assert.strictEqual(daemon.releaseDaemonLock(root, a.token), true);
    // 陈旧锁：持锁进程已死 → 接管并留痕
    const root2 = freshDir('lock2');
    writeJson(path.join(root2, 'dialogue', '.scheduler', 'daemon.lock'), { pid: 999999, process_start: 'old', token: 'stale', time: 1 });
    const c = daemon.acquireDaemonLock(root2, { now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) });
    assert.strictEqual(c.ok, true);
    const log = fs.readFileSync(path.join(root2, 'dialogue', '.scheduler', 'daemon.log'), 'utf8');
    assert.ok(log.includes('daemon_lock_takeover'));
  });

  await test('03 值班状态：心跳新鲜=运行中；心跳超 30s 独立短阈值非 T3；心跳陈旧不落绿', () => {
    const root = freshDir('status');
    daemon.writeHeartbeat(root, { state: 'running', last_heartbeat_at: new Date(NOW - 5000).toISOString(), last_scan_at: new Date(NOW - 5000).toISOString(), summary: '运行中' });
    let s = daemon.readDaemonStatus(root, { now: NOW, checkIdentity: () => ({ alive: true, reason: 'injected_alive' }) });
    // 无锁 => 进程未知，不能显示运行中
    assert.strictEqual(s.running, false); assert.ok(s.degraded);
    writeJson(path.join(root, 'dialogue', '.scheduler', 'daemon.lock'), { pid: 1234, process_start: 'x', token: 't' });
    s = daemon.readDaemonStatus(root, { now: NOW, checkIdentity: () => ({ alive: true, reason: 'injected_alive' }) });
    assert.strictEqual(s.running, true); assert.strictEqual(s.summary, '运行中'); assert.strictEqual(s.threshold_ms, 30000);
    assert.ok(s.detail.includes('非 T3 3600000ms'));
    // 心跳 31 秒前，进程仍活 => 降级异常、不绿
    daemon.writeHeartbeat(root, { state: 'running', last_heartbeat_at: new Date(NOW - 31000).toISOString(), last_scan_at: new Date(NOW - 31000).toISOString() });
    s = daemon.readDaemonStatus(root, { now: NOW, checkIdentity: () => ({ alive: true, reason: 'injected_alive' }) });
    assert.strictEqual(s.running, false); assert.strictEqual(s.heartbeat_fresh, false);
    assert.ok(s.alerts.some((a) => a.includes('心跳超阈')));
    // 快照展示用 summary 带告警，不出现「运行中」
    assert.notStrictEqual(s.summary, '运行中');
  });

  await test('04 事件门控/等待用户/STOP：无触发不派发、等待用户阶段只保活不派发', async () => {
    const root = freshDir('gate'); indexRows(root, [{ no: '201', subject: '待拍板' }, { no: '202', subject: '待接' }]);
    makeActive(root, '201', '待拍板', '待拍板', '用户拍板');
    const d202 = makeActive(root, '202', '待接', '待评审', '评审方(Trae)');
    let calls = 0;
    const runner = () => { calls++; return { code: 0, parsed: { ok: true } }; };
    let a = await daemon.collectTriggers(root, { now: NOW });
    const t201 = a.tasks.find((x) => x.task.itemNo === '201');
    assert.strictEqual(t201.waiting_user, true); assert.strictEqual(t201.triggers.length, 0, '等待用户不生成触发');
    // 加 STOP 后：不生成触发、跳过所有任务
    write(path.join(root, 'dialogue', 'STOP'), 'stop');
    a = await daemon.collectTriggers(root, { now: NOW });
    const t202 = a.tasks.find((x) => x.task.itemNo === '202');
    assert.strictEqual(t202.skipped, 'STOP'); assert.strictEqual(t202.triggers.length, 0);
    const r = await tick(root, { now: NOW, entryRunner: runner });
    assert.strictEqual(calls, 0); assert.strictEqual(r.ok, true);
    // 只有等待用户（无 STOP）：runTick 不派发，仅保活心跳
    const rootWait = freshDir('waitonly'); indexRows(rootWait, [{ no: '203', subject: '待拍板' }]);
    makeActive(rootWait, '203', '待拍板', '待拍板', '用户拍板');
    const rw = await tick(rootWait, { now: NOW, entryRunner: runner });
    assert.strictEqual(calls, 0); assert.strictEqual(rw.ok, true);
    assert.ok(fs.existsSync(path.join(rootWait, 'dialogue', '.scheduler', 'daemon-heartbeat.json')));
  });

  await test('05 失联 reconcile 两类指纹稳定：死亡失联 vs 活但超 T3，不把 heartbeat 当活档指纹', () => {
    const root = freshDir('lost'); indexRows(root, [{ no: '210', subject: '失联测试' }]);
    makeLostTask(root, '210');
    const dead1 = daemon.collectLostTriggers(root, { now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) });
    const dead2 = daemon.collectLostTriggers(root, { now: NOW + 7000, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) });
    assert.strictEqual(dead1.length, 1); assert.strictEqual(dead1[0].type, 'lost_dead');
    assert.strictEqual(dead1[0].key, dead2[0].key, '两类指纹跨扫描时间稳定');
    assert.ok(dead1[0].key.includes('worker_lost:') && dead1[0].key.includes('2026-12-23T01:01:00.000Z'));
    // 活但超 T3：identity alive true；last_reply_at 很老 => 黄档 lost_t3
    const alive1 = daemon.collectLostTriggers(root, { now: NOW, checkIdentity: () => ({ alive: true, reason: 'injected_alive' }) });
    const alive2 = daemon.collectLostTriggers(root, { now: NOW + 9000, checkIdentity: () => ({ alive: true, reason: 'injected_alive' }) });
    assert.ok(alive1.length === 1); assert.strictEqual(alive1[0].type, 'lost_t3');
    assert.strictEqual(alive1[0].key, alive2[0].key);
    assert.ok(alive1[0].key.startsWith('lost_t3:') && !alive1[0].key.includes('heartbeat'));
  });

  await test('06 游标去重/未解决不推进游标+退避/状态推进自动恢复清零/连续未解决阈值停派发', async () => {
    const root = freshDir('cursor'); indexRows(root, [{ no: '220', subject: '退避测试' }]);
    const dir = makeActive(root, '220', '退避测试', '待评审', '评审方(Trae)');
    let calls = 0; let advance = false;
    const runner = () => {
      calls++;
      if (advance) setStatus(dir, '任务：220-退避测试\n阶段：待验收\n等谁：验收方(Trae)\n更新时间：2026-12-23 10:10\n');
      return { code: 0, parsed: { ok: true } };
    };
    // 第一次：entry 成功但状态未推进 → 未解决，不推进游标（pending 保留），退避 30s
    let r = await tick(root, { now: NOW, entryRunner: runner });
    assert.strictEqual(calls, 1);
    let st0 = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    const pkeys = Object.keys(st0.pending);
    assert.strictEqual(pkeys.length, 1, '未解决保留 pending');
    assert.strictEqual(Object.keys(st0.consumed).length, 0, '未解决不推进游标');
    const nextAt = Date.parse(st0.pending[pkeys[0]].next_at);
    assert.strictEqual(nextAt - NOW, 30000, '首次退避 30s');
    assert.strictEqual(st0.failures[pkeys[0]].count, 1);
    // 退避期内不重复调 entry
    r = await tick(root, { now: NOW + 10000, entryRunner: runner });
    assert.strictEqual(calls, 1, '退避期内不派发');
    // 超过退避后重试 → 指数退避 60s，count=2
    r = await tick(root, { now: NOW + 40000, entryRunner: runner });
    assert.strictEqual(calls, 2);
    st0 = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.strictEqual(st0.failures[pkeys[0]].count, 2);
    assert.strictEqual(Date.parse(st0.pending[pkeys[0]].next_at) - (NOW + 40000), 60000, '第二次 60s 退避');
    // 状态推进 → 自动恢复清零：手动模拟 entry 外部推进（等谁/阶段变了）
    setStatus(dir, '任务：220-退避测试\n阶段：待验收\n等谁：验收方(Trae)\n更新时间：2026-12-23 10:20\n');
    r = await tick(root, { now: NOW + 50000, entryRunner: runner });
    st0 = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.ok(Object.keys(st0.consumed).some((k) => st0.consumed[k].resolved_auto), '状态推进自动恢复并消费旧指纹');
    assert.ok(!st0.pending[pkeys[0]], 'pending 清除');
    assert.ok(!st0.failures[pkeys[0]], '计数清零');
    // 连续未解决达到阈值 5 → 停派发并告警
    const root2 = freshDir('threshold'); indexRows(root2, [{ no: '221', subject: '阈值测试' }]);
    makeActive(root2, '221', '阈值测试', '待评审', '评审方(Trae)');
    let calls2 = 0; let t = NOW;
    const failRunner = () => { calls2++; return { code: 0, parsed: { ok: true } }; };
    await tick(root2, { now: t, entryRunner: failRunner });
    for (let i = 0; i < 10; i++) {
      t += 11 * 60 * 1000; // 超过最大退避 10min
      await tick(root2, { now: t, entryRunner: failRunner });
      const s = JSON.parse(fs.readFileSync(path.join(root2, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
      if (s.paused['221']) break;
    }
    const st2 = JSON.parse(fs.readFileSync(path.join(root2, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.strictEqual(calls2, 5, '第 5 次未解决触发停派发');
    assert.strictEqual(st2.paused['221'], true);
    assert.ok(st2.alerts.some((a) => a.includes('停派发告警') && a.includes('221')));
    // 暂停后不再自动派发
    t += 11 * 60 * 1000;
    await tick(root2, { now: t, entryRunner: failRunner });
    assert.strictEqual(calls2, 5);
    const ds = daemon.readDaemonStatus(root2, { now: t, checkIdentity: () => ({ alive: true, reason: 'x' }) });
    assert.ok(ds.alerts.includes('停派发告警'));
  });

  await test('07 人工确认：解除停派发、同一指纹只重试一次；仍失败重新计次（count=1），再次达阈值重新停派发并告警', async () => {
    const root = freshDir('manual'); indexRows(root, [{ no: '230', subject: '人工确认' }]);
    const dir = makeActive(root, '230', '人工确认', '待评审', '评审方(Trae)');
    let calls = 0; const runner = () => { calls++; return { code: 0, parsed: { ok: true } }; };
    await tick(root, { now: NOW, entryRunner: runner });
    let t = NOW;
    for (let i = 0; i < 5; i++) { t += 11 * 60 * 1000; await tick(root, { now: t, entryRunner: runner }); }
    let stt = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.strictEqual(calls, 5); assert.strictEqual(stt.paused['230'], true);
    // 人工确认
    const mc = daemon.manualConfirm(root, '230', { now: t });
    assert.strictEqual(mc.ok, true); assert.strictEqual(mc.retry_once, true);
    stt = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.ok(!stt.paused['230']);
    const key = Object.keys(stt.pending)[0];
    assert.strictEqual(stt.manual_retry[key].remaining, 1);
    // 恢复后立刻再跑（不等待退避）：只重试一次；仍失败 → 重新计次 count=1，不暂停
    await tick(root, { now: t + 1000, entryRunner: runner });
    assert.strictEqual(calls, 6, '人工确认只重试一次');
    stt = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.strictEqual(stt.failures[key].count, 1, '重试失败重新计次');
    assert.strictEqual(stt.failures[key].manual_restart, true);
    assert.ok(!stt.paused['230']);
    // 重试一次后不遗留 manual_retry 再次白给
    assert.ok(!stt.manual_retry[key]);
    t += 11 * 60 * 1000;
    await tick(root, { now: t, entryRunner: runner });
    stt = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.strictEqual(stt.failures[key].count, 2);
    // 再次达阈值 5 → 再次停派发并告警
    for (let i = 0; i < 6; i++) { t += 11 * 60 * 1000; await tick(root, { now: t, entryRunner: runner }); if (stt.paused['230']) break; stt = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8')); }
    stt = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.strictEqual(stt.failures[key].count, 5);
    assert.strictEqual(stt.paused['230'], true);
    assert.ok(stt.alerts.some((a) => a.includes('停派发告警') && a.includes('230')));
    // 值班器不直接写 audit dispatch（不重复写 dispatch audit）
    assert.ok(!fs.existsSync(path.join(dir, 'outbox', 'audit.jsonl')));
    // daemon.log 独立记录
    const dlog = fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon.log'), 'utf8');
    assert.ok(dlog.includes('dispatch_paused_threshold') && dlog.includes('manual_confirm_resume') && dlog.includes('manual_retry_failed_recount'));
  });

  await test('08 游标写失败：降级不落绿、保留 pending、连续超过阈值停派发；恢复后去重', async () => {
    const root = freshDir('cwf'); indexRows(root, [{ no: '240', subject: '写失败' }]);
    makeActive(root, '240', '写失败', '待评审', '评审方(Trae)');
    let calls = 0; const runner = () => { calls++; return { code: 0, parsed: { ok: true } }; };
    // 预置 cursor_write_failed（重试第一轮失败）
    const s0 = daemon.emptyState(NOW); s0.cursor_write_failed = true; s0.cursor_fail_count = 1;
    seedState(root, s0);
    const badWrite = () => { throw new Error('EACCES: write denied'); };
    const r1 = await tick(root, { now: NOW, entryRunner: runner, writeState: badWrite });
    assert.strictEqual(r1.degraded, true); assert.strictEqual(r1.cursor_write_failed, true); assert.strictEqual(calls, 0, '降级时不派发');
    const st1 = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.strictEqual(st1.cursor_write_failed, true);
    let hb = daemon.readHeartbeat(root);
    assert.strictEqual(hb.state, 'degraded'); assert.notStrictEqual(hb.summary, '运行中');
    // 预置连续失败超过阈值 → 下一轮落已算的 stop 告警（把 count 设到阈值+1 重试一次）
    const s1 = daemon.emptyState(NOW); s1.cursor_write_failed = true; s1.cursor_fail_count = 4; s1.alerts = ['停派发告警：游标写入连续失败超过阈值'];
    seedState(root, s1);
    const r2 = await tick(root, { now: NOW + 1000, entryRunner: runner, writeState: badWrite });
    assert.strictEqual(r2.degraded, true); assert.ok(r2.alerts.includes('游标写入失败 / 值班降级'));
    hb = daemon.readHeartbeat(root);
    assert.strictEqual(hb.degraded.dispatch_paused, true);
    // 写恢复：下一次把状态写成功、清除降级标记
    const s2 = daemon.emptyState(NOW); s2.cursor_write_failed = true; s2.cursor_fail_count = 4;
    seedState(root, s2);
    const r3 = await tick(root, { now: NOW + 2000, entryRunner: runner });
    assert.strictEqual(r3.cursor_write_failed, undefined);
    await Promise.all(r3.dispatches || []);
    const st3 = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.strictEqual(st3.cursor_write_failed, false);
    assert.ok(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon.log'), 'utf8').includes('cursor_write_recovered'));
  });

  await test('09 游标损坏重建指纹去重；无法重建时降级停派发、不落绿', async () => {
    const root = freshDir('rebuild'); indexRows(root, [{ no: '250', subject: '重建' }]);
    const dir = makeActive(root, '250', '重建', '待验收', '验收方(Trae)');
    const wid = 'w250-L1-Trae-评审';
    writeJson(path.join(dir, 'outbox', 'workers', wid, 'event.json'), { wake_id: wid, state: '完成', exit_code: 0, agent: 'Trae' });
    // 损坏 state 文件
    write(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), '{not json');
    const r = daemon.loadStateOrRebuild(root, { now: NOW });
    assert.strictEqual(r.ok, true); assert.strictEqual(r.rebuilt, true);
    const rebuiltKeys = Object.keys(r.state.consumed).filter((k) => k.startsWith('worker_event:'));
    assert.strictEqual(rebuiltKeys.length, 1, '从 worker event 重建指纹');
    const trig = daemon.collectTriggers(root, { now: NOW });
    const wkeys = trig.tasks[0].triggers.filter((x) => x.type === 'worker_event').map((x) => x.key);
    assert.ok(wkeys.length === 1 && r.state.consumed[wkeys[0]], '重建后相同 worker 事件已消费，不重复派发');
    let calls = 0;
    const before = fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8');
    assert.strictEqual(before, '{not json');
    // 无法重建：audit.jsonl 损坏
    const rootBad = freshDir('rebuildbad'); indexRows(rootBad, [{ no: '251', subject: '坏档' }]);
    const d2 = makeActive(rootBad, '251', '坏档', '待评审', '评审方(Trae)');
    write(path.join(d2, 'outbox', 'audit.jsonl'), '{broken json line\n');
    write(path.join(rootBad, 'dialogue', '.scheduler', 'daemon-state.json'), '{not json');
    const rb = await tick(rootBad, { now: NOW, entryRunner: () => { calls++; return { code: 0, parsed: { ok: true } }; } });
    assert.strictEqual(rb.ok, false); assert.strictEqual(rb.degraded, true); assert.strictEqual(rb.rebuild_failed, true);
    assert.strictEqual(calls, 0, '无法重建停派发');
    const hb = daemon.readHeartbeat(rootBad);
    assert.strictEqual(hb.state, 'degraded'); assert.notStrictEqual(hb.summary, '运行中');
  });

  await test('10 无 CLI 复制卡：内容哈希幂等，不重复写卡/消费新指纹走 dedup', async () => {
    const root = freshDir('card'); indexRows(root, [{ no: '260', subject: '复制卡' }]);
    makeActive(root, '260', '复制卡', '待评审', '评审方(Trae)');
    let calls = 0;
    const runner = () => { calls++; return { code: 0, parsed: { ok: true, cards: [{ agent: 'Trae', prompt: '复制卡内容' }] } }; };
    let r = await tick(root, { now: NOW, entryRunner: runner });
    assert.strictEqual(calls, 1);
    let stt = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    const h = Object.keys(stt.card_hashes)[0];
    assert.ok(h, '记录复制卡内容哈希');
    assert.strictEqual(Object.values(stt.consumed)[0].via, 'card_hash');
    // 再出现新指纹（WAKE 新增待接行）但同一复制卡 → 命中 card_hash dedup，不重复写卡
    appendWake(root, '2026-12-23 10:30:00 | 评审方(Trae) | 评审 | 第 260 条 | 待接 | 待评审 / 2026-12-23 10:00 | wake_id=w260-L20-Trae-评审\n');
    r = await tick(root, { now: NOW + 1000, entryRunner: runner });
    // 注意：appendWake 新增 wake 行会改变 progressSignature，于是新指纹+同卡 hash 触发 dedup 分支
    assert.strictEqual(calls, 2);
    stt = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    const viaDedup = Object.values(stt.consumed).filter((x) => x.via === 'card_hash_dedup').length;
    assert.ok(viaDedup >= 1, '同哈希复制卡幂等消费');
    assert.strictEqual(stt.card_hashes[h].item, '260');
  });

  await test('11 异步不阻塞 + 空闲保活（全归档空闲 30s 低频、不退出、心跳持续）', async () => {
    const root = freshDir('async'); indexRows(root, [{ no: '270', subject: '异步' }]);
    makeActive(root, '270', '异步', '待评审', '评审方(Trae)');
    let resolveFn = null;
    let entryDone = false;
    const runner = () => new Promise((res) => { resolveFn = () => { entryDone = true; res({ code: 0, parsed: { ok: true } }); }; });
    // F7：改为不依赖机器负载的异步断言（原 80ms 墙钟在繁忙机器上抖动 90–304ms）
    const p = daemon.runTickOnce(root, { now: NOW, entryRunner: runner });
    assert.ok(p && typeof p.then === 'function', 'runTickOnce 返回 Promise');
    const tickRes = await p;
    assert.strictEqual(entryDone, false, 'entry 未完成前 runTickOnce 已返回（异步不阻塞 tick）');
    assert.strictEqual(tickRes.dispatches.length, 1);
    resolveFn();
    await Promise.all(tickRes.dispatches);
    assert.strictEqual(entryDone, true, 'entry 完成后对应派发 Promise 才 settle');
    // 空闲保活
    const rootIdle = freshDir('idle'); indexRows(rootIdle, []);
    const r1 = await tick(rootIdle, { now: NOW, entryRunner: runner });
    assert.strictEqual(r1.idle, true); assert.strictEqual(r1.activeCount, 0);
    const r2 = await tick(rootIdle, { now: NOW + 10000, entryRunner: runner });
    assert.strictEqual(r2.skipped_scan, true, '空闲 30s 内低频跳过重扫');
    const r3 = await tick(rootIdle, { now: NOW + 31000, entryRunner: runner });
    assert.strictEqual(r3.ok, true);
    const hb = daemon.readHeartbeat(rootIdle);
    assert.strictEqual(hb.state, 'idle'); assert.strictEqual(hb.last_heartbeat_at, new Date(NOW + 31000).toISOString());
    assert.ok(hb.cfg.idleIntervalMs === 30000);
  });

  await test('12 ensureDaemon 短阈值自动恢复 + 恢复时限 ≤ daemonHeartbeatMissMs+ensureTimeoutMs；host 连续恢复失败显示「值班恢复失败（停派发）」', async () => {
    const root = freshDir('ensure');
    const cfg = Object.assign({}, daemon.loadDaemonConfig(root), { intervalMs: 15, ensureTimeoutMs: 30, maxRecoverFailures: 1, daemonHeartbeatMissMs: 30000 });
    let spawns = 0;
    const spawnGood = (r) => {
      spawns++;
      writeJson(path.join(r, 'dialogue', '.scheduler', 'daemon.lock'), { pid: 88888, process_start: 'fake', token: 'tok' });
      daemon.writeHeartbeat(r, { pid: 88888, state: 'running', last_heartbeat_at: new Date().toISOString(), last_scan_at: new Date().toISOString() });
      return { pid: 88888 };
    };
    const e = await daemon.ensureDaemon(root, { cfg, spawnDaemon: spawnGood, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }), parentPid: 1 });
    assert.strictEqual(e.ok, true); assert.strictEqual(e.started, true); assert.strictEqual(spawns, 1);
    const log = fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon.log'), 'utf8');
    assert.ok(log.includes('heartbeat_missing_detected') && log.includes('"threshold_is_t3":false'));
        // host 恢复失败：spawn 不写心跳
    const root2 = freshDir('ensurefail');
    let fails = 0;
    const spawnBad = (r) => { fails++; return { pid: 77777 }; };
    const wd = daemon.startHostWatchdog(root2, { noInitialEnsure: true, cfg, spawnDaemon: spawnBad, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) });
    try {
      await wd.checkOnce();
      let hs = daemon.readHostStatus(root2);
      assert.strictEqual(hs.consecutive_failures, 1); assert.strictEqual(hs.recovery_failed, true);
      // 恢复时限由下方实际耗时与 within_limit 断言，删除恒真式配置比较
      const ds = daemon.readDaemonStatus(root2, { now: Date.now(), cfg, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) });
      assert.strictEqual(ds.running, false); assert.strictEqual(ds.degraded, true);
      assert.ok(ds.summary.includes('值班恢复失败（停派发）'), '看板只显示：' + ds.summary);
      const html = require('../relay/status').renderDashboardHtml(require('../relay/status').buildStatusSnapshot(root2, { now: Date.now(), cfg, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }), daemonStatus: ds }), { daemon: true });
      assert.ok(html.includes('值班恢复失败（停派发）'));
      // 成功恢复路径清 0
      const wd2 = daemon.startHostWatchdog(root2, { noInitialEnsure: true, cfg, spawnDaemon: spawnGood, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) });
      try { await wd2.checkOnce(); hs = daemon.readHostStatus(root2); assert.strictEqual(hs.consecutive_failures, 0); assert.strictEqual(hs.recovery_failed, false);
        // F2 9⑪：实际恢复耗时（非恒真式）+ 检测/恢复日志 + 恢复后心跳持续
        assert.ok(Number.isFinite(hs.last_recovery_ms) && hs.last_recovery_ms >= 0, '记录实际 last_recovery_ms');
        assert.ok(hs.last_recovery_ms <= cfg.daemonHeartbeatMissMs + cfg.ensureTimeoutMs, 'recovery_ms=' + hs.last_recovery_ms + ' <= ' + (cfg.daemonHeartbeatMissMs + cfg.ensureTimeoutMs));
        assert.strictEqual(hs.within_limit, true);
        const log2 = fs.readFileSync(path.join(root2, 'dialogue', '.scheduler', 'daemon.log'), 'utf8');
        assert.ok(log2.includes('host_watchdog_detected_daemon_dead') && log2.includes('host_watchdog_recovered'), '检测/恢复日志齐');
        const hbAfter = daemon.readHeartbeat(root2);
        assert.ok(hbAfter && hbAfter.last_heartbeat_at && daemon.readDaemonStatus(root2, { now: Date.now(), cfg, checkIdentity: () => ({ alive: true, reason: 'injected_alive' }) }).heartbeat_fresh, '恢复后心跳持续且新鲜');
      } finally { wd2.stop(); }
    } finally { wd.stop(); }
  });

  // ===== F2 返工补充：9③/⑥/⑦/⑧/⑩/⑪/⑫ =====
  await test('13 F2 9③ 失联真实派发：lost_dead 经 runTickOnce 调 entry；活但超 T3 心跳持续更新仍同指纹不重复；解决后不再重调', async () => {
    const root = freshDir('lost-dispatch'); indexRows(root, [{ no: '280', subject: '失联派发' }]);
    const { dir, wid } = makeLostTask(root, '280');
    let calls = 0; let mutateOnCall = false;
    const runner = () => {
      calls++;
      if (mutateOnCall) {
        writeJson(path.join(dir, 'outbox', 'workers', wid, 'event.json'), { wake_id: wid, state: '完成', exit_code: 0, agent: 'Trae' });
        appendWake(root, '2026-12-23 11:00:00 | 验收方(Trae) | 验收 | 第 280 条 | 已接 | 待评审 / 2026-12-23 10:00 | wake_id=' + wid + ' resolved\n');
        write(path.join(dir, 'outbox', 'audit.jsonl'), JSON.stringify({ seq: 1, ts: '2026-12-23T03:00:00.000Z', event: 'worker_event_consumed', wake_id: wid, ok: true }) + '\n');
      }
      return { code: 0, parsed: { ok: true } };
    };
    let r = await tick(root, { now: NOW, entryRunner: runner, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) });
    assert.strictEqual(calls, 1, '死亡失联经 tick 真派发 entry');
    let stt = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    const lostKey = Object.keys(stt.pending).find((k) => k.startsWith('lost_dead:'));
    assert.ok(lostKey, '记录 lost_dead pending');
    assert.ok(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon.log'), 'utf8').includes('entry_dispatch_start'));
    // 解决：同一 tick 写入 event + resolved；重跑不再对同一指纹调用
    mutateOnCall = true;
    // 重新造一个未解决态核实心跳稳定：先用 fresh root2 做活 T3
    const root2 = freshDir('lost-t3'); indexRows(root2, [{ no: '281', subject: '活T3' }]);
    const d2 = makeActive(root2, '281', '活T3', '待评审', '评审方(Trae)');
    const wid2 = 'w281-L10-Trae-评审';
    const ai2 = st.emptyAiState('281'); ai2.version = 1;
    ai2.wakes[wid2] = { wake_id: wid2, agent: 'Trae', role: '评审方', reason: '评审', state: '执行任务中', worker_pid: 555555, worker_started_at: '2026-12-23T01:00:00.000Z', last_heartbeat_at: '2026-12-23T02:59:00.000Z', last_reply_at: '2026-12-23T01:00:30.000Z' };
    writeJson(path.join(d2, 'outbox', 'ai-state.json'), ai2);
    let calls2 = 0; const runner2 = () => { calls2++; return { code: 0, parsed: { ok: true } }; };
    await tick(root2, { now: NOW, entryRunner: runner2, checkIdentity: () => ({ alive: true, reason: 'injected_alive' }) });
    assert.strictEqual(calls2, 1, 'lost_t3 触发一次');
    const st2 = JSON.parse(fs.readFileSync(path.join(root2, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    const t3key = Object.keys(st2.pending).find((k) => k.startsWith('lost_t3:'));
    assert.ok(t3key && !t3key.includes('heartbeat'), 'fingerprint 不含 heartbeat');
    // 心跳持续更新（新鲜时间改变）但 last_reply 仍旧、key 相同 → 退避期内不重复派发
    const ai2b = st.emptyAiState('281'); ai2b.version = 1; ai2b.wakes = Object.assign({}, ai2.wakes); ai2b.wakes[wid2] = Object.assign({}, ai2.wakes[wid2], { last_heartbeat_at: '2026-12-23T03:00:05.000Z' });
    writeJson(path.join(d2, 'outbox', 'ai-state.json'), ai2b);
    await tick(root2, { now: NOW + 7000, entryRunner: runner2, checkIdentity: () => ({ alive: true, reason: 'injected_alive' }) });
    assert.strictEqual(calls2, 1, '心跳更新不改指纹，退避期内不重复派发');
    // 解决后：同 lost_dead 指纹不再 pending、已消费
    mutateOnCall = true;
    await tick(root, { now: NOW + 40000, entryRunner: runner, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) });
    stt = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.ok(stt.consumed[lostKey] && !stt.pending[lostKey], '失联解决后旧指纹已消费并清除 pending');
    const callsAfterResolve = calls;
    await tick(root, { now: NOW + 50000, entryRunner: runner, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) });
    assert.strictEqual(calls, callsAfterResolve, '失联解决后下一次 tick 不再重调 entry');
  });

  await test('14 F2 9③/⑧ 游标写失败窗口积压→恢复后同触发只处理一次；spawn 临时失败退避且不写 audit；闸门/预算/ai_lock 不绕过', async () => {
    const root = freshDir('backlog'); indexRows(root, [{ no: '282', subject: '积压' }]);
    const dir = makeActive(root, '282', '积压', '待评审', '评审方(Trae)');
    seedState(root, daemon.emptyState(NOW));
    let calls = 0; let advance = false;
    const runner = () => { calls++; if (advance) setStatus(dir, '任务：282-积压\n阶段：待验收\n等谁：验收方(Trae)\n更新时间：2026-12-23 11:00\n'); return { code: 0, parsed: { ok: true } }; };
    await tick(root, { now: NOW, entryRunner: runner });
    assert.strictEqual(calls, 1);
    let s = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    const key = Object.keys(s.pending)[0]; assert.ok(key);
    // 游标写入失败窗口：保留 pending、不派发
    s.cursor_write_failed = true; s.cursor_fail_count = 1; seedState(root, s);
    const badWrite = () => { throw new Error('EACCES write denied'); };
    await tick(root, { now: NOW + 40000, entryRunner: runner, writeState: badWrite });
    assert.strictEqual(calls, 1, '写入失败降级期内不派发');
    s = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.ok(s.pending[key], 'pending 积压指纹保留');
    // 恢复可写：同一触发仅处理一次并消费
    advance = true;
    await tick(root, { now: NOW + 50000, entryRunner: runner });
    assert.strictEqual(calls, 2, '恢复后积压触发只处理一次');
    s = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.ok(s.consumed[key] && !s.pending[key], '恢复后同钥匙消费一次');
    assert.strictEqual(s.cursor_write_failed, false);

    // spawn 临时失败：退避，不重复调，不写业务 audit
    const rootErr = freshDir('spawn-err'); indexRows(rootErr, [{ no: '283', subject: 'spawn失败' }]);
    const dErr = makeActive(rootErr, '283', 'spawn失败', '待评审', '评审方(Trae)');
    let callsErr = 0;
    const errRunner = () => { callsErr++; return { code: null, error: 'spawn EACCES', parsed: null }; };
    await tick(rootErr, { now: NOW, entryRunner: errRunner });
    assert.strictEqual(callsErr, 1);
    let se = JSON.parse(fs.readFileSync(path.join(rootErr, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    const ek = Object.keys(se.pending)[0];
    assert.ok(se.failures[ek].count === 1 && Date.parse(se.pending[ek].next_at) - NOW === 30000, 'spawn 错误按 30s 退避');
    await tick(rootErr, { now: NOW + 10000, entryRunner: errRunner });
    assert.strictEqual(callsErr, 1, '退避期内不重调');
    assert.strictEqual(fs.existsSync(path.join(dErr, 'outbox', 'audit.jsonl')), false, '值班器不写业务 audit');

    // 闸门/预算/ai_lock：不绕过，记 gate_blocked，不消费
    for (const reason of ['ai_lock_busy', 'budget_block', 'STOP_present', 'blocked_by_stop', 'NEEDS_USER', 'PENDING_CONFLICT']) {
      const rr = freshDir('gate-' + reason); indexRows(rr, [{ no: '284', subject: '闸门' }]);
      makeActive(rr, '284', '闸门', '待评审', '评审方(Trae)');
      let c = 0;
      const gr = () => { c++; return { code: 0, parsed: { ok: true, reason } }; };
      await tick(rr, { now: NOW, entryRunner: gr });
      const stg = JSON.parse(fs.readFileSync(path.join(rr, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
      assert.strictEqual(Object.keys(stg.consumed).length, 0, reason + ' 不消费游标');
      assert.ok(Object.values(stg.pending).some((p) => String(p.last_error || '').includes('gate:' + reason)), reason + ' 记 gate');
      assert.ok(fs.readFileSync(path.join(rr, 'dialogue', '.scheduler', 'daemon.log'), 'utf8').includes('dispatch_gate_blocked'));
      await tick(rr, { now: NOW + 10000, entryRunner: gr });
      assert.strictEqual(c, 1, reason + ' 退避期内不重派');
    }
  });

  await test('15 F2 9⑥/⑦/⑩：空闲后新任务自动接管；父进程消失值班器退出无孤儿；0 OS 修改静态断言', async () => {
    const root = freshDir('idle-takeover'); indexRows(root, []);
    let calls = 0; const runner = () => { calls++; return { code: 0, parsed: { ok: true } }; };
    let r = await tick(root, { now: NOW, entryRunner: runner });
    assert.strictEqual(r.idle, true);
    indexRows(root, [{ no: '285', subject: '新任务' }]);
    makeActive(root, '285', '新任务', '待评审', '评审方(Trae)');
    r = await tick(root, { now: NOW + 10000, entryRunner: runner });
    assert.strictEqual(calls, 1, '空闲后新任务自动接管派发');
    assert.strictEqual(r.idle, false);
    // 9⑩ 0 OS 修改静态检查
    const src = fs.readFileSync(path.join(ROOT, 'relay', 'secretary-daemon.js'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT, 'relay', 'status.js'), 'utf8');
    assert.ok(!/schtasks|reg\.exe|sc\.exe|New-Service|HKCU|HKLM|crontab|systemctl|startup\s+folder|启动文件夹/i.test(src), '无 OS 计划任务/注册表/服务/启动项调用');
    assert.ok(src.includes('process.execPath'), '仅 spawn node 自身');
    // 9⑦ 真实受控常驻：spawn 工作台替身父进程与 daemon，父死 daemon 应自行退出并释放锁
    const proot = freshDir('parent-gone');
    write(path.join(proot, 'relay', 'secretary.config.json'), JSON.stringify({ daemon: { intervalMs: 100, idleIntervalMs: 200, daemonHeartbeatMissMs: 1000 } }));
    const dummy = cp.spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
    const child = cp.spawn(process.execPath, [path.join(ROOT, 'relay', 'secretary-daemon.js'), '--project', proot, '--run'], { env: Object.assign({}, process.env, { SA_DAEMON_PARENT_PID: String(dummy.pid) }), stdio: 'ignore', windowsHide: true });
    const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (fn()) return true; } catch (_) {} await new Promise((r2) => setTimeout(r2, 80)); } return false; };
    try {
      assert.strictEqual(await waitFor(() => fs.existsSync(path.join(proot, 'dialogue', '.scheduler', 'daemon-heartbeat.json')), 6000), true, 'daemon 短时跑动写心跳');
      dummy.kill();
      assert.strictEqual(await waitFor(() => child.exitCode !== null || child.signalCode !== null, 7000), true, '父进程消失后 daemon 自行退出');
      assert.strictEqual(fs.existsSync(path.join(proot, 'dialogue', '.scheduler', 'daemon.lock')), false, '退出释放单实例锁（无孤儿）');
      assert.ok(fs.readFileSync(path.join(proot, 'dialogue', '.scheduler', 'daemon.log'), 'utf8').includes('daemon_exit_parent_gone'));
    } finally { try { dummy.kill(); } catch (_) {} try { if (child.exitCode === null) child.kill(); } catch (_) {} }
  });

  await test('16 F2 9③ 游标不可写 + kill/重启：陈旧可解析 state 启动重建指纹，不重复派发不刷 audit；仍不可写降级不落绿', async () => {
    const root = freshDir('stale-rebuild'); indexRows(root, [{ no: '286', subject: '游标重启' }]);
    const dir = makeActive(root, '286', '游标重启', '待评审', '评审方(Trae)');
    appendWake(root, '2026-12-23 12:00:00 | 评审方(Trae) | 评审 | 第 286 条 | 待接 | 待评审 / 2026-12-23 10:00 | wake_id=w286-L1-Trae-评审\n');
    const oldTime = NOW - 3600000;
    seedState(root, daemon.emptyState(oldTime));
    const stateFile = path.join(root, 'dialogue', '.scheduler', 'daemon-state.json');
    fs.utimesSync(stateFile, new Date(oldTime), new Date(oldTime));
    let calls = 0;
    const runner = () => {
      calls++;
      const wf = path.join(root, 'dialogue', 'WAKE.md');
      write(wf, fs.readFileSync(wf, 'utf8').replace('| 待接 |', '| 派发中 |'));
      write(path.join(dir, 'outbox', 'audit.jsonl'), JSON.stringify({ seq: 1, ts: '2026-12-23T03:00:00.000Z', event: 'dispatch', wake_id: 'w286-L1-Trae-评审', line_no: 2 }) + '\n');
      return { code: 0, parsed: { ok: true } };
    };
    const badWrite = () => { throw new Error('EACCES: cursor readonly'); };
    // 第一拍：entry 成功推进，内存游标已消费；但游标写失败，磁盘保留旧的可解析 state
    await tick(root, { now: NOW, entryRunner: runner, writeState: badWrite });
    assert.strictEqual(calls, 1);
    let disk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.strictEqual(Object.keys(disk.consumed || {}).length, 0, '写失败后磁盘仍是旧可解析 state');
    // 模拟 daemon 被 kill 后重启（startup=true），游标仍不可写：重建指纹后因写失败降级停派发，不重复派发
    let r = await tick(root, { now: NOW + 1000, startup: true, entryRunner: runner, writeState: badWrite });
    assert.strictEqual(calls, 1, '重启后游标不可写：降级停派发不重复派发');
    assert.strictEqual(r.degraded, true); assert.strictEqual(r.cursor_write_failed, true);
    let hb = daemon.readHeartbeat(root);
    assert.strictEqual(hb.state, 'degraded'); assert.notStrictEqual(hb.summary, '运行中');
    const dlog = fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon.log'), 'utf8');
    assert.ok(dlog.includes('cursor_rebuilt') && dlog.includes('startup_stale_parseable'), '启动识别陈旧可解析 state 并重建留痕');
    // 再次重启，游标恢复可写：按重建指纹去重，同一触发只处理一次，不刷 audit
    r = await tick(root, { now: NOW + 2000, startup: true, entryRunner: runner });
    assert.strictEqual(calls, 1, '恢复可写后仍不重复派发');
    const stt = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const auditLines = fs.readFileSync(path.join(dir, 'outbox', 'audit.jsonl'), 'utf8').trim().split(/\r?\n/);
    assert.strictEqual(auditLines.length, 1, '不刷 audit（仅首次 dispatch 1 条）');
    const trig = daemon.collectTriggers(root, { now: NOW + 2000 }).tasks.find((x) => x.task.itemNo === '286');
    const wakeKeys = (trig.triggers || []).filter((x) => x.type === 'wake').map((x) => x.key);
    assert.ok(wakeKeys.length && wakeKeys.every((k) => stt.consumed[k]), '重建 WAKE 指纹覆盖当前派发中行');
    const statusKeys = (trig.triggers || []).filter((x) => x.type === 'status').map((x) => x.key);
    assert.ok(statusKeys.length && statusKeys.every((k) => stt.consumed[k]), '重建 STATUS 指纹覆盖当前状态');
    assert.notStrictEqual(daemon.readHeartbeat(root).state, 'degraded', '恢复可写后解除降级');
  });

  await test('17 F2 9⑬ 停派发后状态实际推进：自动解除 paused、清零 failures/pending 并继续触发', async () => {
    const root = freshDir('auto-resume-paused'); indexRows(root, [{ no: '287', subject: '自动恢复' }]);
    const dir = makeActive(root, '287', '自动恢复', '待评审', '评审方(Trae)');
    let calls = 0; let advance = false; let seq = 0;
    const runner = () => {
      calls++;
      if (advance) { seq++; setStatus(dir, '任务：287-自动恢复\n阶段：待验收\n等谁：验收方(Trae)\n更新时间：2026-12-23 12:3' + seq + '\n'); }
      return { code: 0, parsed: { ok: true } };
    };
    let t = NOW;
    await tick(root, { now: t, entryRunner: runner });
    for (let i = 0; i < 10; i++) {
      t += 11 * 60 * 1000;
      await tick(root, { now: t, entryRunner: runner });
      const s = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
      if (s.paused['287']) break;
    }
    let stt = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.strictEqual(calls, 5, '连续未解决达阈值停派发');
    assert.strictEqual(stt.paused['287'], true);
    const oldKey = Object.keys(stt.pending).find((k) => String(stt.pending[k].item) === '287');
    assert.ok(oldKey && stt.failures[oldKey] && stt.failures[oldKey].count >= 5, '旧 pending/failures 达阈值');
    // 状态实际推进（STATUS 更新时间/等谁变化）→ 下一拍自动解除停派发并继续触发
    setStatus(dir, '任务：287-自动恢复\n阶段：待验收\n等谁：验收方(Trae)\n更新时间：2026-12-23 12:30\n');
    advance = true;
    t += 11 * 60 * 1000;
    await tick(root, { now: t, entryRunner: runner });
    assert.strictEqual(calls, 6, '自动解除停派发后继续正常触发（同拍调 entry 一次）');
    stt = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
    assert.ok(!stt.paused['287'], 'paused[itemNo] 自动解除');
    assert.ok(!stt.pending[oldKey], '旧 pending 清除');
    assert.ok(!stt.failures[oldKey], '旧 failures 清零');
    assert.ok(stt.consumed[oldKey] && stt.consumed[oldKey].resolved_auto, '旧指纹标记 resolved_auto');
    assert.strictEqual(Object.keys(stt.pending || {}).length, 0, '继续触发后处理完成无 pending');
    assert.strictEqual(Object.keys(stt.failures || {}).length, 0, '无残留失败计数');
    assert.ok(Object.values(stt.consumed || {}).some((x) => x.resolved), '新触发继续执行并被消费');
    assert.ok(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon.log'), 'utf8').includes('dispatch_auto_resumed'), '自动恢复留痕');
  });

  await test('18 F2 9⑪ 真实终止 daemon 进程后 host watchdog 检测并按短阈值自动拉起，恢复时限/日志/心跳持续', async () => {
    const root = freshDir('watchdog-real'); indexRows(root, [{ no: '288', subject: '值班恢复' }]);
    makeActive(root, '288', '值班恢复', '待拍板', '用户拍板');
    write(path.join(root, 'relay', 'secretary.config.json'), JSON.stringify({ daemon: { intervalMs: 100, idleIntervalMs: 100, daemonHeartbeatMissMs: 1000, ensureTimeoutMs: 5000, maxRecoverFailures: 1 } }));
    const cfg = daemon.loadDaemonConfig(root);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (fn()) return true; } catch (_) {} await sleep(80); } return false; };
    const child = cp.spawn(process.execPath, [path.join(ROOT, 'relay', 'secretary-daemon.js'), '--project', root, '--run'], { cwd: ROOT, stdio: 'ignore', windowsHide: true });
    let wd = null;
    let newPid = null;
    try {
      assert.strictEqual(await waitFor(() => {
        const lk = daemon.readDaemonLock(root); const hb = daemon.readHeartbeat(root);
        return lk && lk.pid === child.pid && hb && hb.pid === child.pid && hb.last_heartbeat_at;
      }, 6000), true, '真实 daemon 启动并写心跳');
      const oldPid = child.pid;
      // 真实终止进程（非注入），等待心跳超过 daemonHeartbeatMissMs 且进程确认死亡
      try { child.kill('SIGKILL'); } catch (_) {}
      assert.strictEqual(await waitFor(() => child.exitCode !== null || child.signalCode !== null, 5000), true, '旧 daemon 进程已终止');
      assert.strictEqual(await waitFor(() => {
        const s = daemon.readDaemonStatus(root, { cfg });
        return s.heartbeat_fresh === false && s.process_alive !== true;
      }, Math.max(3000, cfg.daemonHeartbeatMissMs + 2500)), true, '心跳超短阈值且确认进程死亡');
      wd = daemon.startHostWatchdog(root, { noInitialEnsure: true, cfg });
      await wd.checkOnce();
      const hs = daemon.readHostStatus(root);
      assert.strictEqual(hs.consecutive_failures, 0, 'watchdog 自动恢复成功');
      assert.strictEqual(hs.recovery_failed, false);
      assert.ok(Number.isFinite(hs.last_recovery_ms) && hs.last_recovery_ms >= 0, '记录真实恢复耗时');
      assert.ok(hs.last_recovery_ms <= cfg.daemonHeartbeatMissMs + cfg.ensureTimeoutMs, '恢复时限达标');
      assert.strictEqual(hs.within_limit, true);
      const after = daemon.readDaemonStatus(root, { cfg });
      assert.strictEqual(after.running, true, '恢复后值班运行中');
      assert.ok(after.pid && after.pid !== oldPid, '拉起新 daemon 进程（PID 变化）');
      newPid = after.pid;
      const dlog = fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon.log'), 'utf8');
      assert.ok(dlog.includes('host_watchdog_detected_daemon_dead') && dlog.includes('host_watchdog_recovered'), 'watchdog 检测/恢复日志留痕');
      assert.ok(dlog.includes('ensure_daemon_ok'), 'ensureDaemon 真实拉起日志');
      const hb1 = daemon.readHeartbeat(root);
      await sleep(450);
      const hb2 = daemon.readHeartbeat(root);
      assert.ok(hb1 && hb2 && Date.parse(hb2.last_heartbeat_at) > Date.parse(hb1.last_heartbeat_at), '恢复后心跳持续更新');
    } finally {
      try { if (wd) wd.stop(); } catch (_) {}
      try { if (child.exitCode === null) child.kill('SIGKILL'); } catch (_) {}
      try { if (newPid) process.kill(newPid); } catch (_) {}
      await sleep(200);
      try { const lk = daemon.readDaemonLock(root); if (lk && lk.pid) process.kill(lk.pid); } catch (_) {}
    }
  });

  console.log('\nRESULT test_secretary_daemon: ' + pass + ' passed, ' + failures.length + ' failed');
  if (failures.length) { for (const f of failures) console.error('\n[' + f.name + ']\n' + (f.error && f.error.stack || f.error)); process.exitCode = 1; }
  try { fs.rmSync(TMPBASE, { recursive: true, force: true }); } catch (_) {}
})();