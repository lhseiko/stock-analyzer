'use strict';
// 第121条 07 v16 核心单元测试（M1/M3/M4b/M7/M8/M10）
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../relay/scheduler-v16');
const wr = require('../relay/writer');

const roots = [];
function tmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sched121-')); roots.push(d); return d; }
function itemOf(root) { const d = path.join(root, 'dialogue', '121-x'); fs.mkdirSync(path.join(d, 'outbox'), { recursive: true }); return d; }

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('M1 施工方解析：=、全角括号、冒号均截断为豆包', () => {
  const r = tmp();
  assert.strictEqual(S.resolveConstructionAgent('阶段：待执行\n等谁：施工方=豆包（待拍板确认）。Trae…').name, '豆包');
  assert.strictEqual(S.resolveConstructionAgent('施工方（豆包）').name, '豆包');
  assert.strictEqual(S.resolveConstructionAgent('施工方：豆包；备注…').name, '豆包');
  assert.strictEqual(S.resolveConstructionAgent('施工方=豆包（待拍板确认）。Trae…').fallback_used, false);
});
test('M1 未知/缺失 names 回落固定角色并写审计，无 fallback fail-closed', () => {
  const r = tmp(); itemOf(r);
  const a = S.resolveConstructionAgent('施工方=某个陌生AI；备注', { projectRoot: r });
  assert.strictEqual(a.name, '豆包'); assert.strictEqual(a.fallback_used, true);
  const b = S.resolveConstructionAgent('施工方=陌生AI', { projectRoot: r, fallback: null });
  assert.strictEqual(b.ok, false);
  const log = fs.readFileSync(path.join(r, 'dialogue', '.scheduler', 'secretary-audit.jsonl'), 'utf8');
  assert.ok(log.includes('construction_agent_fallback'));
  assert.ok(log.includes('"fallback_used":true'));
});
test('M7 汇总方：显式 > 固定 > 参与方，禁 lastReviewer，冲突 fail-closed', () => {
  assert.strictEqual(S.resolveSummarizer({ statusText: '汇总方=dsh', participants: ['Trae', 'dsh'], lastReviewer: 'Trae', config: {} }).name, 'dsh');
  assert.strictEqual(S.resolveSummarizer({ statusText: '', participants: ['Trae', 'dsh'], lastReviewer: 'Trae', config: { fixedSummarizer: 'dsh' } }).name, 'dsh');
  assert.strictEqual(S.resolveSummarizer({ statusText: '', participants: ['dsh'], lastReviewer: 'dsh', config: { summarizerRule: 'sole_participant' } }).ok, false);
  assert.strictEqual(S.resolveSummarizer({ statusText: '汇总方=dsh\n汇总方=Trae', participants: ['Trae', 'dsh'], config: {} }).ok, false);
  assert.strictEqual(S.resolveSummarizer({ statusText: '', participants: [], config: {} }).ok, false);
});
test('M3 parseFileBlocks 多块、重复、非法路径、超限均整批拒绝', () => {
  const ok = wr.parseFileBlocks('FILE: 03-评审-A.md\nSTATUS: 待评审 / 评审方(A)\n内容A\nFILE: 04-验收-A.md\nSTATUS: 待验收 / 施工方(豆包)\n内容B\n');
  assert.strictEqual(ok.ok, true); assert.strictEqual(ok.blocks.length, 2);
  assert.strictEqual(wr.parseFileBlocks('FILE: a.md\nSTATUS: x\na\nFILE: a.md\nSTATUS: y\nb').error, 'duplicate_file_block');
  assert.strictEqual(wr.parseFileBlocks('FILE: ../a.md\nSTATUS: x\na').ok, false);
  assert.strictEqual(wr.parseFileBlocks('FILE: a.md\nSTATUS: x\na\nFILE: b.md\nSTATUS: y\nb', { limits: { blocks: 1 } }).error, 'too_many_file_blocks');
});
test('M4b 入队幂等、CAS 认领唯一、队满拒绝、过期恢复', () => {
  const r = tmp();
  const a = S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' });
  const b = S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' });
  assert.strictEqual(a.idempotent, false); assert.strictEqual(b.idempotent, true); assert.strictEqual(a.item.queue_id, b.item.queue_id);
  const c = S.claimNextQueued(r, { owner_agent: 'Trae' });
  assert.strictEqual(c.ok, true); assert.strictEqual(c.item.status, 'claimed'); assert.strictEqual(c.item.version, 2);
  assert.strictEqual(S.claimNextQueued(r, { owner_agent: 'Trae' }).ok, false);
  for (let i = 0; i < 100; i++) S.enqueuePending(r, { task_no: '121', wake_id: 'w' + i, owner_agent: 'dsh' });
  assert.strictEqual(S.enqueuePending(r, { task_no: '121', wake_id: 'overflow', owner_agent: 'dsh' }).error, 'queue_full');
  const q = S.loadQueue(r); assert.strictEqual(q.items.length, 100);
});
test('M4b/安全阀：暂停回退字段完整、暂停不认领、resume 不认领', () => {
  const r = tmp(); const it = itemOf(r);
  S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' });
  const c = S.claimNextQueued(r, { owner_agent: 'Trae' });
  S.setSafetyValve(r, it, true, 'test', '2026-12-22 18:00:00');
  const rolled = S.pauseClaimedForSafety(r, it);
  assert.strictEqual(rolled.length, 1);
  let q = S.loadQueue(r); let x = q.items[0];
  assert.strictEqual(x.status, 'queued'); assert.strictEqual(x.paused_by_safety_valve, true);
  assert.strictEqual(x.paused_from_claim, true); assert.ok(x.previous_claimed_at); assert.ok(x.safety_valve_epoch >= 1);
  assert.strictEqual(S.claimNextQueued(r, { owner_agent: 'Trae' }).ok, false);
  S.setSafetyValve(r, it, false, 'reset', '2026-12-22 18:01:00');
  assert.strictEqual(S.claimNextQueued(r, { owner_agent: 'Trae' }).ok, false);
  const rs = S.resumeQueue(r, { queue_id: x.queue_id, expect_version: x.version, actor: 'user' });
  assert.strictEqual(rs.ok, true); assert.strictEqual(S.claimNextQueued(r, { owner_agent: 'Trae' }).ok, true);
});
test('M4b resumeQueue 在安全阀 blocked 时拒绝', () => {
  const r = tmp(); const it = itemOf(r);
  S.enqueuePending(r, { task_no: '121', wake_id: 'w2', owner_agent: 'Trae' });
  const q = S.loadQueue(r); const item = q.items[0];
  S.setSafetyValve(r, it, true, 't', '2026-12-22 18:00:00');
  assert.strictEqual(S.resumeQueue(r, { queue_id: item.queue_id, expect_version: item.version, actor: 'u' }).error, 'resume_blocked_by_safety_valve');
});
test('M10 状态链、CAS、下一棒阻断与 resume-next、WAKE 映射', () => {
  const r = tmp(); const it = itemOf(r);
  S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'DISCOVERED' });
  assert.strictEqual(S.wakeStateFor('DISCOVERED'), '待接'); assert.strictEqual(S.wakeStateFor('RESULT_STAGED'), '派发中'); assert.strictEqual(S.wakeStateFor('NEXT_TRIGGERED'), '已接');
  assert.strictEqual(S.transitionState(r, it, { task_no: '121', wake_id: 'w1', from: 'DISCOVERED', to: 'DISPATCHED', confirmField: 'dispatch_confirmed_at' }).ok, true);
  const h = S.executionStateHash(it);
  assert.strictEqual(S.transitionState(r, it, { task_no: '121', wake_id: 'w1', to: 'RUNNING', expectHash: 'bad' }).error, 'state_cas_failed');
  S.markNextBlocked(r, it, '121', 'w1', 'w2');
  assert.strictEqual(S.resumeNext(r, it, { task_no: '121', wake_id: 'w1', expect_next_wake_id: 'w2', expect_hash: S.executionStateHash(it), actor: 'u' }).ok, true);
  assert.strictEqual(S.resumeNext(r, it, { task_no: '121', wake_id: 'w1', expect_next_wake_id: 'w2', actor: 'u' }).noop, true);
});
test('M10 worker 注册表：registered 启动窗口内不判失步、失败可证、spawned 活/心跳', () => {
  const r = tmp(); const it = itemOf(r); const now = Date.now();
  const a = S.registerWorker(r, it, { task_no: '121', wake_id: 'w1', next_wake_id: 'w2' });
  const q = { task_no: '121', wake_id: 'w1', next_wake_id: 'w2' };
  assert.strictEqual(S.inspectWorker(it, q, now).state, 'window');
  S.updateWorkerRecord(r, it, a.record_id, { spawn_state: 'spawned', worker_pid: process.pid, heartbeat_at: new Date(now).toISOString() });
  assert.strictEqual(S.inspectWorker(it, q, now).state, 'alive');
  assert.strictEqual(S.inspectWorker(it, q, now + 200000).state, 'unknown');
  const b = S.registerWorker(r, it, { task_no: '121', wake_id: 'w3' });
  S.updateWorkerRecord(r, it, b.record_id, { spawn_state: 'failed', spawn_error: 'spawn_failed' });
  assert.strictEqual(S.inspectWorker(it, { task_no: '121', wake_id: 'w3' }, now).state, 'failed');
  const c = S.registerWorker(r, it, { task_no: '121', wake_id: 'w4' });
  assert.strictEqual(S.inspectWorker(it, { task_no: '121', wake_id: 'w4' }, now).state, 'window');
  assert.strictEqual(S.inspectWorker(it, { task_no: '121', wake_id: 'w4' }, S.loadRegistry(it).records.find((x) => x.record_id === c.record_id).created_at ? now + 60000 : now).state, 'unknown');
});
test('M8 两段式：只 stage 不写最终目标；同 hash 幂等；不同 hash 冲突不覆盖', () => {
  const r = tmp(); const it = itemOf(r);
  fs.writeFileSync(path.join(it, '04-验收-Trae.md'), '# 04\n旧验收\n');
  const a = S.stageReport(r, it, { task_no: '121', wake_id: 'w1', expected_file: '04-验收-Trae.md', agent: 'Trae', body: '新验收通过\n', stdout: 'x' });
  assert.strictEqual(a.ok, true); assert.strictEqual(fs.readFileSync(path.join(it, '04-验收-Trae.md'), 'utf8'), '# 04\n旧验收\n');
  const a2 = S.stageReport(r, it, { task_no: '121', wake_id: 'w1', expected_file: '04-验收-Trae.md', agent: 'Trae', body: '新验收通过\n', stdout: 'x' });
  assert.strictEqual(a2.idempotent, true);
  const b = S.stageReport(r, it, { task_no: '121', wake_id: 'w1', expected_file: '04-验收-Trae.md', agent: 'Trae', body: '另一个版本\n', stdout: 'y' });
  // F6 新语义：同 wake 不同 hash 未指定 round → 自动升新 round，允许追加（不再一律冲突）
  assert.strictEqual(b.ok, true); assert.strictEqual(b.report.round, 2);
  const ap = S.applyStagedReport(r, it, 'w1', a.report.round);
  assert.strictEqual(ap.ok, true);
  const text = fs.readFileSync(path.join(it, '04-验收-Trae.md'), 'utf8');
  assert.ok(text.includes('旧验收')); assert.ok(text.includes('新验收通过')); assert.ok(text.includes('第 1 次验收/复验'));
  assert.strictEqual(S.applyStagedReport(r, it, 'w1', a.report.round).idempotent, true);
  assert.strictEqual(fs.readFileSync(path.join(it, '04-验收-Trae.md'), 'utf8'), text);
  // 新 round 2 追加 apply：旧 round 1 结论保留
  const ap2 = S.applyStagedReport(r, it, 'w1', b.report.round);
  assert.strictEqual(ap2.ok, true, JSON.stringify(ap2));
  const text2 = fs.readFileSync(path.join(it, '04-验收-Trae.md'), 'utf8');
  assert.ok(text2.includes('新验收通过'), 'round1 结论保留'); assert.ok(text2.includes('另一个版本'), 'round2 追加');
  assert.ok(text2.includes('第 2 次验收/复验'));
  assert.strictEqual(S.applyStagedReport(r, it, 'w1', b.report.round).idempotent, true);
  // F6 新语义：同 wake 同 round 不同 hash 才冲突
  const c = S.stageReport(r, it, { task_no: '121', wake_id: 'w1', expected_file: '04-验收-Trae.md', agent: 'Trae', body: '第三个版本\n', stdout: 'z', round: 2 });
  assert.strictEqual(c.conflict, true); assert.strictEqual(c.error, 'same_wake_diff_hash');
  assert.strictEqual(S.applyStagedReport(r, it, 'w1', c.report.round).error, 'PENDING_CONFLICT');
});
test('M8 new-only/version-bump/unknown：01 冲突待处理、07 升版备份、STATUS 拒收', () => {
  const r = tmp(); const it = itemOf(r);
  fs.writeFileSync(path.join(it, '01-约束.md'), '旧约束\n');
  const s1 = S.stageReport(r, it, { task_no: '121', wake_id: 'w1', expected_file: '01-约束.md', body: '新约束\n', stdout: 'a' });
  assert.strictEqual(S.applyStagedReport(r, it, 'w1', s1.report.round).error, 'PENDING_CONFLICT');
  assert.strictEqual(fs.readFileSync(path.join(it, '01-约束.md'), 'utf8'), '旧约束\n');
  fs.writeFileSync(path.join(it, '07-最终方案.md'), '# 07 最终方案 v16\n正文\n');
  const s2 = S.stageReport(r, it, { task_no: '121', wake_id: 'w2', expected_file: '07-最终方案.md', body: '# 07 最终方案 v16\n正文2\n', stdout: 'b' });
  const ap = S.applyStagedReport(r, it, 'w2', s2.report.round);
  assert.strictEqual(ap.ok, true); assert.ok(ap.report.backup);
  assert.ok(fs.readFileSync(path.join(it, '07-最终方案.md'), 'utf8').startsWith('# 07 最终方案 v17'));
  assert.ok(fs.existsSync(path.join(it, ap.report.backup)));
  const s3 = S.stageReport(r, it, { task_no: '121', wake_id: 'w3', expected_file: 'STATUS.md', body: 'x', stdout: 'c' });
  assert.strictEqual(S.applyStagedReport(r, it, 'w3', s3.report.round).error, 'report_target_unknown');
});

test('121 控制命令：安全阀 reset/trip、resume-queue、resolve-report 均需 confirm+actor 且不直接认领', () => {
  const entry = require('../relay/entry');
  const r = tmp(); const it = itemOf(r);
  fs.writeFileSync(path.join(it, 'STATUS.md'), '任务：121-x\n阶段：待验收\n等谁：验收方(Trae)\n更新时间：2026-12-22 18:00\n');
  S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' });
  S.setSafetyValve(r, it, true, 't', '2026-12-22 18:00');
  assert.strictEqual(entry.runControlCli(r, { item: '121', confirm: false, actor: 'u', safetyValveReset: true }).error, 'confirm_and_actor_required');
  const reset = entry.runControlCli(r, { item: '121', confirm: true, actor: 'u', safetyValveReset: true });
  assert.strictEqual(reset.ok, true); assert.strictEqual(S.loadSafetyValve(it).blocked, false);
  const q = S.loadQueue(r); const item = q.items[0];
  const rq = entry.runControlCli(r, { item: '121', confirm: true, actor: 'u', resumeQueue: true, queueId: item.queue_id, expectVersion: String(item.version) });
  assert.strictEqual(rq.ok, true); assert.strictEqual(S.loadQueue(r).items[0].status, 'queued');
  fs.writeFileSync(path.join(it, '04-验收-Trae.md'), 'old\n');
  const sr = S.stageReport(r, it, { task_no: '121', wake_id: 'w1', expected_file: '04-验收-Trae.md', agent: 'Trae', body: 'new\n', stdout: 'x' });
  const rr = entry.runControlCli(r, { item: '121', confirm: true, actor: 'u', resolveReport: true, wakeId: 'w1', round: String(sr.report.round), mode: 'append', expectHash: S.loadEnvelope(it, 'w1').reports[0].target_before_sha256 || null });
  // expect-hash 需给当前旧文件 hash；上面传 null 应拒绝
  assert.strictEqual(rr.ok, false);
  const oldHash = require('../relay/audit').sha256(fs.readFileSync(path.join(it, '04-验收-Trae.md')));
  const rr2 = entry.runControlCli(r, { item: '121', confirm: true, actor: 'u', resolveReport: true, wakeId: 'w1', round: String(sr.report.round), mode: 'append', expectHash: oldHash });
  assert.strictEqual(rr2.ok, true); assert.ok(fs.readFileSync(path.join(it, '04-验收-Trae.md'), 'utf8').includes('new'));
});
test('M7 路由转移：显式汇总方优先，不再写 lastReviewer', () => {
  const router = require('../relay/router');
  const e = router.computeExpectedTransition({ phase: '待评审', type: 'review_submit', agent: 'Trae', isLastReviewer: true, remainingReviewers: [], summarizer: 'dsh' });
  assert.strictEqual(e.statusText, '待汇总 / 汇总方(dsh)');
});
test('M8 自动重评：冲突未解达到上限升级 NEEDS_USER + ASK，不标 WAKE 失败', () => {
  const r = tmp(); const it = itemOf(r);
  fs.writeFileSync(path.join(it, '01-约束.md'), 'old\n');
  S.stageReport(r, it, { task_no: '121', wake_id: 'w1', expected_file: '01-约束.md', agent: 'Trae', body: 'a\n', stdout: 'a' });
  // F6 新语义：同 wake 同 round 显式指定才冲突（不指定 round 会自动升新 round 放行）
  S.stageReport(r, it, { task_no: '121', wake_id: 'w1', expected_file: '01-约束.md', agent: 'Trae', body: 'b\n', stdout: 'b', round: 1 });
  S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'PENDING_CONFLICT' });
  const r1 = S.reevaluatePendingConflicts(r, it, Date.now(), { maxTries: 1, maxMs: 600000 });
  assert.strictEqual(r1.checked, 1);
  const r2 = S.reevaluatePendingConflicts(r, it, Date.now(), { maxTries: 1, maxMs: 600000 });
  assert.strictEqual(r2.escalated, 1);
  assert.strictEqual(S.getExecutionState(it, '121', 'w1').state, 'NEEDS_USER');
  assert.ok(fs.readFileSync(path.join(it, 'ASK.md'), 'utf8').includes('report_conflict_escalated'));
});
test('M4b 补位：派发成功占用队列项、过期回收标记审计', () => {
  const r = tmp();
  S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' });
  const md = S.markQueuedDispatched(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' });
  assert.strictEqual(md.ok, true); assert.strictEqual(md.item.status, 'claimed'); assert.strictEqual(md.item.version, 2);
  S.enqueuePending(r, { task_no: '121', wake_id: 'w2', owner_agent: 'dsh' }, { nowMs: Date.now() - 2 * 24 * 3600 * 1000 });
  S.recoverQueue(r, Date.now());
  assert.strictEqual(S.loadQueue(r).items.find((x) => x.wake_id === 'w2').status, 'expired');
});
test('M6 锚点错误附轮次/期望/实际与字数', () => {
  const pk = require('../relay/packet');
  const v = pk.verifyAnchor({ round: 3, text: 'abcdefghij', anchor: '首10字=xxxx 末10字=abcdefghij 总字数=10' });
  assert.strictEqual(v.ok, false); assert.ok(v.error.includes('第3轮')); assert.ok(v.error.includes('xxxx')); assert.ok(v.error.includes('abcdefghij')); assert.ok(v.error.includes('总字数'));
});

test('M2 状态写回：旧 expectedHash 拒绝并返回 status_write_conflict，不修改盘面', () => {
  const R = require('../relay/router');
  const r = tmp();
  const f = path.join(r, 'STATUS.md');
  fs.writeFileSync(f, '任务：121-x\n阶段：待评审\n等谁：评审方(Trae)\n更新时间：2026-12-22 10:00\n', 'utf8');
  const before = fs.readFileSync(f, 'utf8');
  const bad = R.updateStatusFile(f, { phase: '待汇总', waiting: '汇总方(dsh)' }, '2026-12-22 10:01', { expectedHash: 'deadbeef' });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.error, 'status_write_conflict');
  assert.strictEqual(fs.readFileSync(f, 'utf8'), before);
  const good = R.updateStatusFile(f, { phase: '待汇总', waiting: '汇总方(dsh)' }, '2026-12-22 10:01');
  assert.strictEqual(good.ok, true);
  assert.strictEqual(good.phase, '待汇总');
  assert.ok(good.written_hash && good.hash === good.written_hash);
});
test('token/安全阀：actual 覆盖、mixed 折算、重置基线、超阈值仅告警不阻断派发', () => {
  const r = tmp(); const it = itemOf(r);
  const a = S.recordTokenUsage(r, it, { record_key: 'w1::1::run', task_no: '121', wake_id: 'w1', estimated_tokens: 100, actual_tokens: 60 }, { token_limit: 100 });
  assert.strictEqual(a.record.effective_tokens, 60); assert.strictEqual(a.record.effective_basis, 'mixed_fieldwise'); assert.strictEqual(a.threshold.level, 'normal');
  const b = S.recordTokenUsage(r, it, { record_key: 'w2::1::run', task_no: '121', wake_id: 'w2', estimated_tokens: 50 }, { token_limit: 100 });
  assert.strictEqual(b.record.effective_tokens, 50);
  assert.strictEqual(b.threshold.level, 'warning', '第123条：超阈值只告警');
  assert.strictEqual(b.threshold.dispatch_blocked, false);
  assert.strictEqual(b.threshold.would_block, true);
  S.setSafetyValve(r, it, true, 'test', '2026-12-22 18:00');
  const rs = S.resetSafetyValveWithCounters(r, it, { resetCounters: false, scope: 'global' });
  assert.strictEqual(rs.safety_valve.blocked, false);
  const rb = S.reblockAfterReset(r, it, { token_limit: 100, scope: 'global' });
  assert.strictEqual(rb.blocked, false, 'token 超阈不得自动重新拉起阻断安全阀');
  const rs2 = S.resetSafetyValveWithCounters(r, it, { resetCounters: true, scope: 'global' });
  assert.strictEqual(rs2.safety_valve.blocked, false);
  assert.strictEqual(S.reblockAfterReset(r, it, { token_limit: 100, scope: 'global' }).blocked, false);
});
(async () => {
  let pass = 0;
  for (const t of tests) {
    try { await t.fn(); console.log('PASS ' + t.name); pass++; }
    catch (e) { console.error('FAIL ' + t.name + '\n' + (e && e.stack || e)); process.exitCode = 1; }
  }
  console.log(`scheduler-v16: ${pass}/${tests.length} passed`);
  for (const d of roots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
})();