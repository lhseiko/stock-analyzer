'use strict';
// 第117条 离线测试 A：ai-state 单写者/开关矩阵/全局 ai-lock/幂等键/stale/五行卡 回收保护
// 运行：node scripts/test_ai_state.js （仅 Node 内置模块；全部临时目录；0 真实 CLI/模型）
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '..');
const R = (m) => require(path.join(ROOT, 'relay', m));
const st = R('ai-state.js');
const sec = R('secretary.js');
const pk = R('packet.js');
const sc = R('scanner.js');
const router = R('router.js');
const audit = R('audit.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-117-a-'));
let passed = 0; const fails = [];
function test(name, fn) { try { fn(); passed++; console.log('PASS  ' + name); } catch (e) { fails.push({ name, error: e.stack || String(e) }); console.log('FAIL  ' + name + '  → ' + (e && e.message ? e.message : e)); } }
function tmp(tag) { const d = path.join(TMP, tag + '-' + Math.random().toString(36).slice(2, 8)); fs.mkdirSync(d, { recursive: true }); return d; }
function itemDir(tag) { const root = tmp(tag); const item = path.join(root, 'dialogue', '117-休眠唤醒机制'); fs.mkdirSync(path.join(item, 'outbox'), { recursive: true }); fs.writeFileSync(path.join(item, 'STATUS.md'), '任务：117-休眠唤醒机制\n\n阶段：待执行\n等谁：施工方(豆包)\n参与方：x\n上一动作：测试\n更新时间：2026-12-21 18:00\n', 'utf8'); return { root, item, outbox: path.join(item, 'outbox'), dialogue: path.join(root, 'dialogue') }; }

// ---------- M1/M4: 开关矩阵 ----------
test('A01 M4 开关矩阵：master 关时所有自动推进子开关强制 false（禁半开），reportWrite 默认 true；master 开才逐项生效', () => {
  const off = st.resolveSwitches({ asyncDispatch: true, reportConsume: true, t3Watchdog: true, implicitSummaryAsync: true });
  assert.strictEqual(off.master, false);
  for (const k of ['asyncDispatch', 'implicitSummaryAsync', 'reportConsume', 't3Watchdog', 'generatedViews', 'derivedLedger', 'watchdogRecheckOnWake']) assert.strictEqual(off[k], false, k);
  assert.strictEqual(off.reportWrite, true);
  const off2 = st.resolveSwitches({ reportWrite: false });
  assert.strictEqual(off2.reportWrite, false);
  const on = st.resolveSwitches({ master: true, asyncDispatch: true, reportConsume: true, t3Watchdog: true });
  assert.strictEqual(on.asyncDispatch, true); assert.strictEqual(on.reportConsume, true); assert.strictEqual(on.t3Watchdog, true);
  assert.strictEqual(on.implicitSummaryAsync, false); assert.strictEqual(on.generatedViews, false);
  const envOff = st.switchesFromEnv({ RELAY_117_ASYNC_DISPATCH: '1' });
  assert.strictEqual(envOff.master, false); assert.strictEqual(envOff.asyncDispatch, false);
  const envOn = st.switchesFromEnv({ RELAY_117_ENABLED: '1', RELAY_117_ASYNC_DISPATCH: '1' });
  assert.strictEqual(envOn.master, true); assert.strictEqual(envOn.asyncDispatch, true);
});

// ---------- M1: ai-state schema/CAS/单写者/坏 schema fail-closed ----------
test('A02 M1 ai-state：空态/版本递增/CAS version_conflict/只改自己 wake 不覆盖他人/坏 schema fail-closed', () => {
  const e = itemDir('aistate');
  const a0 = st.loadAiState(e.item, '117');
  assert.strictEqual(a0.schema, st.SCHEMA); assert.strictEqual(a0.version, 0); assert.deepStrictEqual(a0.wakes, {});
  const wid1 = st.makeWakeId({ task_no: '117', agent: 'Trae', reason: '评审', line_no: 10 });
  const wid2 = st.makeWakeId({ task_no: '117', agent: 'dsh', reason: '评审', line_no: 11 });
  const r1 = st.updateAiState(e.item, { owner: 'o1', task_no: '117', wake_id: wid1, now: 1000, expectedVersion: 0 }, (d) => { d.wakes[wid1] = st.newWakeRecord({ wake_id: wid1, task_no: '117', agent: 'Trae', reason: '评审', line_no: 10, state: '排队' }); return {}; });
  assert.strictEqual(r1.ok, true); assert.strictEqual(r1.state.version, 1);
  const r2 = st.updateAiState(e.item, { owner: 'o2', task_no: '117', wake_id: wid2, now: 2000 }, (d) => { d.wakes[wid2] = st.newWakeRecord({ wake_id: wid2, task_no: '117', agent: 'dsh', line_no: 11, state: '排队' }); return {}; });
  assert.strictEqual(r2.ok, true);
  // 仅改 wid2 字段，wid1 保持逐字段一致
  const before1 = JSON.stringify(r2.state.wakes[wid1]);
  const r3 = st.updateAiState(e.item, { owner: 'o2', task_no: '117', wake_id: wid2, now: 3000 }, (d) => { d.wakes[wid2].state = '执行任务中'; d.wakes[wid2].worker_pid = 123; return {}; });
  assert.strictEqual(r3.ok, true);
  assert.strictEqual(JSON.stringify(r3.state.wakes[wid1]), before1);
  assert.strictEqual(r3.state.wakes[wid2].state, '执行任务中');
  // CAS 冲突
  const c = st.updateAiState(e.item, { owner: 'o3', task_no: '117', wake_id: wid2, expectedVersion: 1 }, (d) => { d.wakes[wid2].state = '完成'; return {}; });
  assert.strictEqual(c.ok, false); assert.strictEqual(c.error, 'version_conflict');
  // abort 不落盘
  const ab = st.updateAiState(e.item, { owner: 'o4', task_no: '117', wake_id: wid2 }, () => ({ abort: true, error: 'nope' }));
  assert.strictEqual(ab.ok, false); assert.strictEqual(st.loadAiState(e.item, '117').wakes[wid2].state, '执行任务中');
  // 坏 schema / JSON 损坏 fail-closed
  fs.writeFileSync(st.statePath(e.item), '{"schema":"wrong"}', 'utf8');
  assert.throws(() => st.loadAiState(e.item, '117'), /ai_state_bad_schema/);
  const bad = st.updateAiState(e.item, { owner: 'o5', task_no: '117' }, (d) => d);
  assert.strictEqual(bad.ok, false);
  fs.writeFileSync(st.statePath(e.item), '{not json', 'utf8');
  assert.throws(() => st.loadAiState(e.item, '117'), /ai_state_corrupt/);
  // 锁释放后无残留
  assert.strictEqual(fs.existsSync(path.join(e.outbox, 'ai-state.lock')), false);
  // 7态投影
  assert.strictEqual(st.wakeProjectionState({ state: '排队' }), '派发中');
  assert.strictEqual(st.wakeProjectionState({ state: '执行任务中' }), '派发中');
  assert.strictEqual(st.wakeProjectionState({ state: '完成' }), '已接');
  assert.strictEqual(st.wakeProjectionState({ state: '失败' }), '失败');
  assert.strictEqual(st.wakeProjectionState({ state: '无回复待处理' }), '失败');
  assert.strictEqual(st.wakeProjectionState({ state: '已取消' }), '过期');
  assert.strictEqual(st.makeWakeId({ task_no: '117', agent: 'dsh', implicit: true }), 'w117-implicit-summary-dsh');
});

// ---------- M2: 全局 ai-lock ----------
test('A03 M2 全局 ai-lock：跨任务同 AI 仅一成功；未过期 busy；过期但 holder 存活不抢；确认已死才接管；无身份 unverified；owner 校验', () => {
  const e = itemDir('ailock');
  const now = Date.parse('2026-12-21T18:00:00Z');
  const l1 = st.acquireAiLock(e.dialogue, { agent: 'Trae', task_no: '117', wake_id: 'w1', worker_pid: 111, worker_started_at: '2026-12-21T17:00:00Z' }, { now, leaseMs: 60000 });
  assert.strictEqual(l1.ok, true);
  // 另一个任务同 AI 并发 → busy
  const l2 = st.acquireAiLock(e.dialogue, { agent: 'Trae', task_no: '118', wake_id: 'w2' }, { now: now + 1000, leaseMs: 60000 });
  assert.strictEqual(l2.ok, false); assert.strictEqual(l2.error, 'ai_lock_busy');
  // 不同 AI 互不阻塞
  const other = st.acquireAiLock(e.dialogue, { agent: 'dsh', task_no: '118', wake_id: 'w3' }, { now: now + 1000, leaseMs: 60000 });
  assert.strictEqual(other.ok, true);
  assert.strictEqual(st.releaseAiLock(e.dialogue, 'dsh', other.lock.lock_id).ok, true);
  // 过期 + holder 存活 → 不抢
  const l3 = st.acquireAiLock(e.dialogue, { agent: 'Trae', task_no: '118', wake_id: 'w2' }, { now: now + 120000, pidAlive: () => true, startTime: () => '2026-12-21T17:00:00Z' });
  assert.strictEqual(l3.ok, false); assert.strictEqual(l3.error, 'ai_lock_holder_alive');
  // 过期 + 无身份/无法确认 → unverified pending
  const l4 = st.acquireAiLock(e.dialogue, { agent: 'Trae', task_no: '118', wake_id: 'w2' }, { now: now + 120000, pidAlive: () => true, startTime: () => null });
  assert.strictEqual(l4.ok, false); assert.strictEqual(l4.error, 'ai_lock_unverified'); assert.strictEqual(l4.pending, true);
  // 过期 + PID 已复用（startTime 不一致）→ 视为已死可接管，version+1，记 took_over_from
  const l5 = st.acquireAiLock(e.dialogue, { agent: 'Trae', task_no: '118', wake_id: 'w2', worker_pid: 222, worker_started_at: '2026-12-21T18:05:00Z' }, { now: now + 120000, pidAlive: () => true, startTime: () => '2026-12-21T18:06:00Z' });
  assert.strictEqual(l5.ok, true); assert.strictEqual(l5.tookOver, true); assert.strictEqual(l5.lock.version, 2); assert.strictEqual(l5.lock.took_over_from, l1.lock.lock_id);
  assert.strictEqual(st.readAiLock(e.dialogue, 'Trae').task_no, '118');
  // 错误 lock_id 释放被拒
  assert.strictEqual(st.releaseAiLock(e.dialogue, 'Trae', l1.lock.lock_id).ok, false);
  // touch 续租
  const t = st.touchAiLock(e.dialogue, 'Trae', l5.lock.lock_id, now + 200000, 60000);
  assert.strictEqual(t.ok, true); assert.strictEqual(t.lock.version, 3);
  assert.strictEqual(st.releaseAiLock(e.dialogue, 'Trae', l5.lock.lock_id).ok, true);
  assert.strictEqual(st.readAiLock(e.dialogue, 'Trae'), null);
});

test('A04 进程身份判定与 reclaim 保护：异步行未满 T3+余量不回收；alive 不回收；dead 才回收；无法确认 pending', () => {
  const e = itemDir('reclaim');
  const p1 = st.checkProcessIdentity(100, '2026-12-21T17:00:00Z', { pidAlive: () => false });
  assert.strictEqual(p1.alive, false);
  const p2 = st.checkProcessIdentity(100, '2026-12-21T17:00:00Z', { pidAlive: () => true, startTime: () => '2026-12-21T17:00:01Z' });
  assert.strictEqual(p2.alive, true);
  const p3 = st.checkProcessIdentity(100, '2026-12-21T17:00:00Z', { pidAlive: () => true, startTime: () => '2026-12-21T18:30:00Z' });
  assert.strictEqual(p3.alive, false); assert.strictEqual(p3.reason, 'pid_start_time_mismatch');
  const p4 = st.checkProcessIdentity(100, '2026-12-21T17:00:00Z', { pidAlive: () => true, startTime: () => null });
  assert.strictEqual(p4.alive, null);
  const wakeId = 'w117-L10-Trae-评审';
  const line = '2026-12-21 18:00:00 | 评审方(Trae) | 评审 | 第 117 条 | 派发中 | 待评审 / 2026-12-21 18:00 | 派发中 relay-1 2026-12-21 18:00:00 wake_id=' + wakeId + '\n';
  const row = sc.parseWake(line).find((r) => r.ok);
  assert.ok(row);
  const base = Date.parse('2026-12-21T18:00:00');
  // 35min：未到任何阈值
  let r = router.reclaimStaleClaims(line, new Date(base + 35 * 60000), 30, { t3Ms: 60 * 60000, marginMs: 5 * 60000, aiState: null });
  assert.strictEqual(r.reclaimed.length, 0);
  // 66min：ai-state 中 worker alive → 不回收（待核 pending）
  const aiAlive = { wakes: { [wakeId]: { state: '执行任务中', worker_pid: 100, worker_started_at: '2026-12-21T17:00:00Z' } } };
  r = router.reclaimStaleClaims(line, new Date(base + 66 * 60000), 30, { t3Ms: 60 * 60000, marginMs: 5 * 60000, aiState: aiAlive, identityOpts: { pidAlive: () => true, startTime: () => '2026-12-21T17:00:00Z' } });
  assert.strictEqual(r.reclaimed.length, 0); assert.strictEqual(r.pending.length, 1); assert.ok(/worker_alive/.test(r.pending[0].reason));
  // 66min：无法确认（startTime null）→ pending 不回收
  r = router.reclaimStaleClaims(line, new Date(base + 66 * 60000), 30, { t3Ms: 60 * 60000, marginMs: 5 * 60000, aiState: aiAlive, identityOpts: { pidAlive: () => true, startTime: () => null } });
  assert.strictEqual(r.reclaimed.length, 0); assert.strictEqual(r.pending.length, 1);
  // 66min：worker 已死确认 → 回收 待接
  r = router.reclaimStaleClaims(line, new Date(base + 66 * 60000), 30, { t3Ms: 60 * 60000, marginMs: 5 * 60000, aiState: aiAlive, identityOpts: { pidAlive: () => false } });
  assert.strictEqual(r.reclaimed.length, 1); assert.strictEqual(r.reclaimed[0].state, '待接');
  // 普通同步行 35min（>30min）仍按旧逻辑回收（不回归）
  const syncLine = '2026-12-21 18:00:00 | 评审方(Trae) | 评审 | 第 117 条 | 派发中 | 待评审 / 2026-12-21 18:00 | 派发中 relay-1 2026-12-21 18:00:00\n';
  r = router.reclaimStaleClaims(syncLine, new Date(base + 35 * 60000), 30, {});
  assert.strictEqual(r.reclaimed.length, 1);
});

// ---------- M9: 幂等键 ----------
test('A05 M9 无 wake 幂等键：空结果固定空数组、status_sha256 不进键、多文件 UTF-8 排序+相对 POSIX、结果变化→新键；wake 键命名空间隔离', () => {
  const e = itemDir('keys');
  fs.mkdirSync(path.join(e.root, 'out'), { recursive: true });
  fs.writeFileSync(path.join(e.root, 'out', '中文.md'), '甲', 'utf8');
  fs.writeFileSync(path.join(e.root, 'out', 'a.md'), '乙', 'utf8');
  fs.writeFileSync(path.join(e.root, 'out', 'b.md'), '丙', 'utf8');
  const base = { task_no: '117', agent: 'Trae', stage: '评审', trigger: 'user' };
  const empty1 = sec.computeEventKey(Object.assign({}, base, { result_files: [], status_sha256: 'aaa' }), e.root);
  const empty2 = sec.computeEventKey(Object.assign({}, base, { result_files: [], status_sha256: 'bbb' }), e.root);
  assert.strictEqual(empty1, empty2, 'status_sha256 不进键');
  const expectEmpty = audit.sha256(sec.canonicalJSON(['117', 'Trae', '评审', 'user', []]));
  assert.strictEqual(empty1, expectEmpty);
  const k1 = sec.computeEventKey(Object.assign({}, base, { result_files: ['out/b.md', 'out/a.md'] }), e.root);
  const k2 = sec.computeEventKey(Object.assign({}, base, { result_files: [path.join(e.root, 'out', 'a.md'), 'out/b.md'] }), e.root);
  assert.strictEqual(k1, k2, '顺序无关且相对/绝对规范化一致');
  assert.ok(/^[0-9a-f]{64}$/.test(k1), '小写hex sha256');
  const k3 = sec.computeEventKey(Object.assign({}, base, { result_files: ['out/a.md', 'out/b.md', 'out/中文.md'] }), e.root);
  assert.notStrictEqual(k1, k3, '结果文件集合变化→新事件');
  // 结果文件内容变化→新键
  const k3b = (() => { fs.writeFileSync(path.join(e.root, 'out', '中文.md'), '甲2', 'utf8'); return sec.computeEventKey(Object.assign({}, base, { result_files: ['out/a.md', 'out/b.md', 'out/中文.md'] }), e.root); })();
  assert.notStrictEqual(k3, k3b);
  // POSIX 相对路径：含反斜杠或 .. 外越界拒绝
  assert.throws(() => sec.repoRelativePosix(e.root, '../outside.md'), /path_outside_repo/);
  // wake 键命名空间
  const kw = sec.computeEventKey({ task_no: '117', agent: 'Trae', stage: '评审', trigger: 'cli', wake_id: 'w117-L10-Trae-评审' }, e.root);
  assert.strictEqual(kw, '117|Trae|w117-L10-Trae-评审|trigger=cli|评审');
  assert.notStrictEqual(kw, empty1);
  assert.throws(() => sec.computeEventKey({ task_no: '117', agent: 'Trae', stage: '评审', trigger: 'cli' }, e.root), /wake_id_required/);
});

// ---------- M5: stale 判定 ----------
test('A06 M5 classifyStale：hash 相等→applied(dup)；当前明显更新→superseded；同秒/容差内→stale_pending；缺字段/时钟漂移→pending', () => {
  const rep = { status_sha256: 'h1', status_mtime: '2026-12-21T18:00:00.000Z' };
  assert.strictEqual(sec.classifyStale(rep, { hash: 'h1' }, 999, 0).kind, 'applied');
  const t = Date.parse(rep.status_mtime);
  assert.strictEqual(sec.classifyStale(rep, { hash: 'h2' }, t + 10000, 0).kind, 'superseded');
  assert.strictEqual(sec.classifyStale(rep, { hash: 'h2' }, t + 1500, 0).kind, 'stale_pending');
  assert.strictEqual(sec.classifyStale(rep, { hash: 'h2' }, t - 30000, 0).kind, 'stale_pending');
  assert.strictEqual(sec.classifyStale({ status_sha256: 'h1', status_mtime: null }, { hash: 'h2' }, t, 0).kind, 'stale_pending');
  assert.strictEqual(sec.classifyStale({ status_sha256: null, status_mtime: rep.status_mtime }, { hash: 'h2' }, t + 99999, 0).kind, 'stale_pending');
});

// ---------- M17: 五行复制卡 ----------
test('A07 M17 五行复制卡：恰好5非空行；项目根含空格中文带引号；第5行含合法 --report 命令（wake/user）或事件文件指引；含收件人', () => {
  const root = 'D:\\stock analyzer\\stock-analyzer';
  const c = pk.buildFiveLineCard({ to: 'Trae', projectRoot: root, itemNo: '117', role: '验收方(Trae)', readFiles: ['STATUS.md', '07-最终方案.md', '13-任务卡.md'], doneAction: '写 04-验收-Trae.md 并更新 STATUS', wakeId: 'w117-验收', from: 'Trae', trigger: 'cli', stage: '验收', results: ['dialogue/117-休眠唤醒机制/04-验收-Trae.md'] });
  assert.strictEqual(c.lineCount, 5); assert.strictEqual(c.lines.length, 5);
  assert.strictEqual(c.lines.filter((l) => l.trim()).length, 5);
  assert.ok(c.lines[0].includes('Trae'));
  assert.ok(c.lines[1].includes('"' + root + '"'));
  assert.ok(c.lines[4].includes('--report')); assert.ok(c.lines[4].includes('--wake-id')); assert.ok(c.lines[4].includes('--from')); assert.ok(c.lines[4].includes('"--result"') || c.lines[4].includes('--result'));
  assert.ok(c.lines[4].includes('"' + root + '"'));
  const u = pk.buildFiveLineCard({ to: 'Trae', projectRoot: root, itemNo: '117', role: '验收方', readFiles: 'STATUS.md', from: 'Trae', trigger: 'user', stage: '验收', results: [] });
  assert.strictEqual(u.lineCount, 5);
  assert.ok(u.lines[4].includes('--report')); assert.ok(u.lines[4].includes('--trigger "user"') || u.lines[4].includes('--trigger user'));
  assert.ok(!u.lines[4].includes('--wake-id'));
  const noCmd = pk.buildFiveLineCard({ to: 'Trae', projectRoot: root, itemNo: '117', role: '验收方', readFiles: 'STATUS.md' });
  assert.strictEqual(noCmd.lineCount, 5);
  assert.ok(noCmd.lines[4].includes('outbox/reports/') && noCmd.lines[4].includes('ai-consensus-report/v1'));
  // 命令本身单行且路径带引号
  const cmd = pk.buildReportCommand({ projectRoot: root, itemNo: '117', from: 'Trae', wakeId: 'w117-验收', trigger: 'cli', stage: '验收', summary: '完成', results: ['dialogue/117-休眠唤醒机制/04-验收-Trae.md'] });
  assert.ok(cmd.startsWith('node "')); assert.ok(cmd.includes('--report')); assert.ok(!/\n/.test(cmd));
});

// ---------- 项目级配置启用（用户批准后）：环境变量逐项优先，配置缺失/损坏 fail-closed ----------
test('A08 项目级开关配置：配置文件可开启、环境变量逐项覆盖、缺失/损坏默认全关', () => {
  const root = tmp('swcfg');
  assert.strictEqual(st.loadProjectSwitches(root, {}).master, false);
  const sched = path.join(root, 'dialogue', '.scheduler'); fs.mkdirSync(sched, { recursive: true });
  const f = path.join(sched, 'relay-117.json');
  fs.writeFileSync(f, JSON.stringify({ master: true, asyncDispatch: true, reportConsume: true, t3Watchdog: true, generatedViews: true, derivedLedger: true, watchdogRecheckOnWake: true, implicitSummaryAsync: true }), 'utf8');
  const on = st.loadProjectSwitches(root, {});
  assert.strictEqual(on.master, true); assert.strictEqual(on.asyncDispatch, true); assert.strictEqual(on.reportConsume, true); assert.strictEqual(on.t3Watchdog, true); assert.strictEqual(on.generatedViews, true); assert.strictEqual(on.derivedLedger, true); assert.strictEqual(on.reportWrite, true);
  const off = st.loadProjectSwitches(root, { RELAY_117_ENABLED: '0' });
  assert.strictEqual(off.master, false); assert.strictEqual(off.asyncDispatch, false);
  const rw = st.loadProjectSwitches(root, { RELAY_117_REPORT_WRITE: '0' });
  assert.strictEqual(rw.master, true); assert.strictEqual(rw.reportWrite, false);
  fs.writeFileSync(f, '{broken', 'utf8');
  const bad = st.loadProjectSwitches(root, {});
  assert.strictEqual(bad.master, false); assert.strictEqual(bad.asyncDispatch, false);
});

if (fails.length) { console.log('\nFAILED ' + fails.length + '/' + (passed + fails.length)); for (const f of fails) console.log('--- ' + f.name + '\n' + f.error); process.exitCode = 1; }
else { console.log('\n通过/总数：' + passed + '/' + passed); }
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}