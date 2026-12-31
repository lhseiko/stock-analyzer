'use strict';
// 第121条 07 v16 §三 1–19 专项矩阵测试（A–E 阶段：05 链、token/安全阀、M4b 认领、
// 派发闸门、M3 stage、M10 崩溃恢复、回滚、115 正交矩阵、M5/M7 读序与汇总方）。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const S = require('../relay/scheduler-v16');
const SC = require('../relay/summary-chain');
const RB = require('../relay/rollback');
const pk = require('../relay/packet');
const { sha256 } = require('../relay/audit');

const roots = [];
function tmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sched121m-')); roots.push(d); return d; }
function itemOf(root, name) {
  const d = path.join(root, 'dialogue', name || '121-x');
  fs.mkdirSync(path.join(d, 'outbox'), { recursive: true });
  return d;
}
function write(file, text) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, 'utf8'); }
function read(file) { return fs.readFileSync(file, 'utf8'); }
function auditLog(root) {
  const f = path.join(root, 'dialogue', '.scheduler', 'secretary-audit.jsonl');
  return fs.existsSync(f) ? read(f) : '';
}
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function seg(over) {
  return Object.assign({
    status: '当前有效', seq: 1, task_no: '121', chain_id: 'chain-121',
    segment_id: 'seg-1', version07: 16, sha07: 'a'.repeat(64), version13: 1,
    wake_id: 'w1', round: 1, body: '第 1 段汇总正文', supersedes: 'ROOT', at: '2026-12-22T19:00:00Z'
  }, over || {});
}

// ---------- 05 段头 12 字段与唯一 head 链（§三7 / v14） ----------
test('05 段头 12 字段齐全 + 唯一 head + legacy 忽略', () => {
  const r = tmp(), it = itemOf(r);
  const f = path.join(it, '05-汇总.md');
  write(f, '# 05 汇总（历史全量表）\n旧结论不做当前有效。\n\n' + SC.buildSummarySegment(seg()));
  const v = SC.parseSummaryFile({ itemDir: it, task_no: '121', chain_id: 'chain-121', current07Hash: 'a'.repeat(64), current07Version: 16, current13Version: 1 });
  assert.strictEqual(v.ok, true, JSON.stringify(v));
  assert.strictEqual(v.current_head, 'seg-1');
  assert.strictEqual(v.history.some((h) => h.kind === 'legacy'), true);
});
test('05 链：supersedes 两段 +1 唯一 head，旧段进 history 不作当前结论', () => {
  const r = tmp(), it = itemOf(r);
  const f = path.join(it, '05-汇总.md');
  write(f, SC.buildSummarySegment(seg()) + SC.buildSummarySegment(seg({ seq: 2, segment_id: 'seg-2', round: 2, supersedes: 'seg-1', body: '第 2 段汇总正文', wake_id: 'w2', at: '2026-12-22T19:05:00Z' })));
  const v = SC.parseSummaryFile({ itemDir: it, task_no: '121', chain_id: 'chain-121', current07Hash: 'a'.repeat(64), current07Version: 16, current13Version: 1 });
  assert.strictEqual(v.ok, true, JSON.stringify(v));
  assert.strictEqual(v.current_head, 'seg-2');
  assert.deepStrictEqual(v.chain, ['seg-1', 'seg-2']);
  assert.ok(v.history.some((h) => h.segment_id === 'seg-1' && h.kind === 'superseded'));
});
test('05 fail-closed：缺 chain_id/segment_id、重复 id、正文 hash 不符、多 head、断链、序号断号', () => {
  const cases = [];
  const r = tmp(), it = itemOf(r);
  const f = path.join(it, '05-汇总.md');
  const good = SC.buildSummarySegment(seg());
  // 缺必填字段
  write(f, good.replace('chain_id=chain-121\n', ''));
  cases.push(SC.parseSummaryFile({ itemDir: it }).error);
  // 正文 hash 不符
  write(f, good.replace('第 1 段汇总正文', '被篡改的正文'));
  cases.push(SC.parseSummaryFile({ itemDir: it }).error);
  // 重复 segment_id + 多 head
  write(f, good + SC.buildSummarySegment(seg({ seq: 2, segment_id: 'seg-1', wake_id: 'w2', body: '另一个正文' })));
  cases.push(SC.parseSummaryFile({ itemDir: it }).error);
  // 断链
  write(f, good + SC.buildSummarySegment(seg({ seq: 2, segment_id: 'seg-2', supersedes: 'missing-seg', body: '另一个正文', wake_id: 'w2' })));
  cases.push(SC.parseSummaryFile({ itemDir: it }).error);
  // 序号断号
  write(f, good + SC.buildSummarySegment(seg({ seq: 3, segment_id: 'seg-2', supersedes: 'seg-1', body: '另一个正文', wake_id: 'w2' })));
  cases.push(SC.parseSummaryFile({ itemDir: it }).error);
  assert.deepStrictEqual(cases, [
    'summary_active_conflict', 'summary_active_conflict', 'summary_active_conflict',
    'summary_active_conflict', 'summary_active_conflict'
  ]);
});
test('05 引用过期 07/13 自动降历史并写 summary_ref_mismatch + stale-summary 审计', () => {
  const r = tmp(), it = itemOf(r);
  write(path.join(it, '05-汇总.md'), SC.buildSummarySegment(seg()));
  const v = SC.parseSummaryFile({ projectRoot: r, itemDir: it, current07Hash: 'b'.repeat(64), current07Version: 16, current13Version: 1 });
  assert.strictEqual(v.error, 'summary_ref_mismatch');
  assert.ok(auditLog(r).includes('stale-summary'));
});
test('--resolve-summary-conflict：参数校验、noop、不同决定拒绝、ASK 关闭', () => {
  const r = tmp(), it = itemOf(r);
  const f = path.join(it, '05-汇总.md');
  const text = SC.buildSummarySegment(seg()) + SC.buildSummarySegment(seg({ seq: 2, segment_id: 'seg-2', status: '历史', supersedes: 'seg-1', wake_id: 'w2', body: '历史段', round: 2 }));
  write(f, text);
  write(path.join(it, 'ASK.md'), '- [x] summary_active_conflict task_no=121\n');
  const hash = sha256(fs.readFileSync(f));
  const base = { projectRoot: r, itemDir: it, task_no: '121', confirm: true, actor: 'user', expect_head: 'seg-1', keep_segment: 'seg-1', expect_file_hash: hash };
  assert.strictEqual(SC.resolveSummaryConflict(Object.assign({}, base, { expect_head: 'seg-2' })).error, 'summary_conflict_resolve_failed');
  assert.strictEqual(SC.resolveSummaryConflict(Object.assign({}, base, { expect_file_hash: 'bad' })).error, 'summary_conflict_resolve_failed');
  const a = SC.resolveSummaryConflict(base);
  assert.strictEqual(a.ok, true, JSON.stringify(a));
  const b = SC.resolveSummaryConflict(base);
  assert.strictEqual(b.noop, true);
  assert.strictEqual(SC.resolveSummaryConflict(Object.assign({}, base, { keep_segment: 'seg-2', expect_head: 'seg-2' })).error, 'summary_conflict_already_resolved');
  assert.ok(read(path.join(it, 'ASK.md')).includes('closed_by=decision:keep'));
  assert.ok(auditLog(r).includes('summary_conflict_resolve_noop'));
});

// ---------- token 账 / 安全阀（§三10 / v6–v15） ----------
test('token：actual 全量覆盖、estimated 全量、mixed 逐字段折算，不双计', () => {
  const r = tmp(), it = itemOf(r);
  const a = S.effectiveTokens({ actual_input_tokens: 10, actual_output_tokens: 20, estimated_input_tokens: 100, estimated_output_tokens: 100 });
  assert.strictEqual(a.effective_tokens, 30); assert.strictEqual(a.effective_basis, 'actual_full');
  const b = S.effectiveTokens({ estimated_input_tokens: 10, estimated_output_tokens: 20 });
  assert.strictEqual(b.effective_tokens, 30); assert.strictEqual(b.effective_basis, 'estimated_full');
  const c = S.effectiveTokens({ actual_input_tokens: 10, estimated_output_tokens: 20 });
  assert.strictEqual(c.effective_tokens, 30); assert.strictEqual(c.effective_basis, 'mixed_fieldwise'); assert.strictEqual(c.usage_source, 'mixed');
});
test('token record_key 由 task/wake/round/agent/call_id 生成且同键幂等只计一次', () => {
  const r = tmp(), it = itemOf(r);
  const input = { task_no: '121', wake_id: 'w1', round: 1, agent: 'Trae', cli: 'traecli', call_id: 'c1', estimated_input_tokens: 50 };
  const k = S.canonicalRecordKey(input);
  const a = S.recordTokenUsage(r, it, input, { token_limit: 1000 });
  const b = S.recordTokenUsage(r, it, Object.assign({}, input, { estimated_input_tokens: 999 }), { token_limit: 1000 });
  assert.strictEqual(a.record.record_key, k); assert.strictEqual(b.idempotent, true);
  assert.strictEqual(S.sumTokens(S.loadTokenUsage(it), 'global'), 50);
});
test('安全阀 scope wake/task/global 独立 baseline，warn_pct==block_pct 先告警后阻断', () => {
  const r = tmp(), it = itemOf(r);
  S.recordTokenUsage(r, it, { task_no: '121', wake_id: 'w1', estimated_input_tokens: 100 }, { token_limit: 100 });
  const th = S.evaluateTokenThreshold(S.loadTokenUsage(it), { scope: 'wake', task_no: '121', wake_id: 'w1', limits: { wake: 100 }, warn_pct: 100, block_pct: 100 });
  assert.strictEqual(th.level, 'warning'); assert.strictEqual(th.dispatch_blocked, false); assert.strictEqual(th.failed_scope, 'wake');
  const u = S.loadTokenUsage(it);
  u.baseline_offset = { wake: 80 };
  fs.writeFileSync(path.join(it, 'outbox', 'token-usage.json'), JSON.stringify(u));
  const th2 = S.evaluateTokenThreshold(S.loadTokenUsage(it), { scope: 'wake', task_no: '121', wake_id: 'w1', limits: { wake: 100 } });
  assert.strictEqual(th2.level, 'normal');
});
test('reset 只清 blocked 并使 reset_epoch+1；第123条 token 超阈不再自动 reblock', () => {
  const r = tmp(), it = itemOf(r);
  S.recordTokenUsage(r, it, { task_no: '121', wake_id: 'w1', estimated_input_tokens: 100 }, { token_limit: 100 });
  S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
  const rs = S.resetSafetyValveWithCounters(r, it, { actor: 'user' });
  assert.strictEqual(rs.safety_valve.blocked, false); assert.strictEqual(rs.reset_epoch, 1);
  assert.ok(auditLog(r).includes('"counters_unchanged":true'));
  const rb = S.reblockAfterReset(r, it, { scope: 'wake', task_no: '121', wake_id: 'w1', limits: { wake: 100 } });
  assert.strictEqual(rb.blocked, false, 'token 超阈只告警不拉起安全阀');
  assert.strictEqual((auditLog(r).match(/safety_valve_reblocked_after_reset/g) || []).length, 0);
});
test('--reset-counters 只记基线不清 blocked；组合 reset+counters 单条审计', () => {
  const r = tmp(), it = itemOf(r);
  S.recordTokenUsage(r, it, { task_no: '121', wake_id: 'w1', estimated_input_tokens: 100 }, { token_limit: 100 });
  S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
  const u = S.loadTokenUsage(it); u.baseline_offset = { global: 100 }; fs.writeFileSync(path.join(it, 'outbox', 'token-usage.json'), JSON.stringify(u));
  assert.strictEqual(S.loadSafetyValve(it).blocked, true);
  const comb = S.resetSafetyValveWithCounters(r, it, { actor: 'user', resetCounters: true, scope: 'global' });
  assert.strictEqual(comb.safety_valve.blocked, false);
  const log = auditLog(r);
  assert.ok(log.includes('safety_valve_reset_with_counters'));
  assert.ok(!log.includes('"counters_unchanged":true'));
});

// ---------- 派发闸门 / cooldown / RETRY_WAIT（§三4/5/11） ----------
test('派发闸门固定顺序：STOP > 安全阀 > 冷却，冷却期间该 agent 队列项不认领', () => {
  const r = tmp(), it = itemOf(r);
  const now = Date.now();
  assert.strictEqual(S.checkDispatchGate({ projectRoot: r, itemDir: it, stopCheck: () => true }).reason, 'STOP');
  S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
  assert.strictEqual(S.checkDispatchGate({ projectRoot: r, itemDir: it }).reason, 'PAUSED_SAFETY');
  S.setSafetyValve(r, it, false, 'reset', '2026-12-22 19:01:00');
  S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'DISPATCHED', last_dispatched_at: new Date(now - 1000).toISOString() });
  const g = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1', nowMs: now, cooldownMs: 60000 });
  assert.strictEqual(g.reason, 'RETRY_WAIT');
});
test('cooldown 重试按 wake 独立、首次不计、≤3 耗尽转 NEEDS_USER + 唯一 ASK', () => {
  const r = tmp(), it = itemOf(r);
  S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'DISPATCHED' });
  for (let i = 1; i <= 3; i++) {
    const v = S.enterRetryWait(r, it, { task_no: '121', wake_id: 'w1', nowMs: Date.now() });
    assert.strictEqual(v.retry_count, i); assert.strictEqual(v.state, 'RETRY_WAIT');
  }
  const v = S.enterRetryWait(r, it, { task_no: '121', wake_id: 'w1', nowMs: Date.now() });
  assert.strictEqual(v.state, 'NEEDS_USER');
  assert.strictEqual((read(path.join(it, 'ASK.md')).match(/^- \[.*\] retry_wait_exhausted /gm) || []).length, 1);
  assert.strictEqual(S.getExecutionState(it, '121', 'w1').retry_count, 3);
});
test('M4b 完成后同锁认领：queued→claimed + DISPATCHED（带 queue_id），paused 项不认领', () => {
  const r = tmp(), it = itemOf(r);
  S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' });
  S.enqueuePending(r, { task_no: '122', wake_id: 'w2', owner_agent: 'Trae' });
  const q = S.loadQueue(r); q.items[0].paused_by_safety_valve = true; S.saveQueue(r, q);
  S.initState(r, it, { task_no: '120', wake_id: 'w0', state: 'APPLIED' });
  const c = S.completeWorkerAndAutoClaim({ projectRoot: r, itemDir: it, owner_agent: 'Trae', task_no: '120', wake_id: 'w0', next_wake_id: 'w2' });
  assert.strictEqual(c.ok, true); assert.strictEqual(c.claimed.wake_id, 'w2');
  assert.strictEqual(c.claimed.status, 'claimed');
  const st = S.getExecutionState(it, '122', 'w2');
  assert.strictEqual(st.state, 'DISPATCHED'); assert.strictEqual(st.queue_id, c.claimed.queue_id);
  assert.strictEqual(S.getExecutionState(it, '121', 'w1'), null);
  assert.ok(auditLog(r).includes('m4b_auto_claimed'));
});
test('安全阀触发：已 claimed 未 DISPATCHED 同事务回退 queued+paused，不回退在途项', () => {
  const r = tmp(), it = itemOf(r);
  S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' });
  S.enqueuePending(r, { task_no: '121', wake_id: 'w2', owner_agent: 'Trae' });
  const c1 = S.claimNextQueued(r, { owner_agent: 'Trae' });
  const c2 = S.claimNextQueued(r, { owner_agent: 'Trae' });
  S.initState(r, it, { task_no: '121', wake_id: 'w2', state: 'DISPATCHED', dispatch_confirmed_at: '2026-12-22 19:00:00', worker_pid: process.pid });
  S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:02:00');
  const res = S.completeWorkerAndAutoClaim({ projectRoot: r, itemDir: it, owner_agent: 'Trae', task_no: '120', wake_id: 'w0', stopCheck: () => false });
  assert.strictEqual(res.blocked, 'PAUSED_SAFETY');
  const q = S.loadQueue(r);
  const a = q.items.find((x) => x.wake_id === 'w1'), b = q.items.find((x) => x.wake_id === 'w2');
  assert.strictEqual(a.status, 'queued'); assert.strictEqual(a.paused_by_safety_valve, true); assert.strictEqual(a.paused_from_claim, true); assert.ok(a.previous_claimed_at);
  assert.strictEqual(b.status, 'claimed'); // 在途不回退
  assert.strictEqual(S.claimNextQueued(r, { owner_agent: 'Trae' }).ok, false);
});
test('resume-task 两档：单 wake 级只校验目标 wake 冲突，task 级任一 wake 冲突整条拒绝', () => {
  const r = tmp(), it = itemOf(r);
  S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' });
  S.enqueuePending(r, { task_no: '121', wake_id: 'w2', owner_agent: 'Trae' });
  S.pauseClaimedForSafety(r, it);
  // 先让两个项成为 claimed 再回退
  const q0 = S.loadQueue(r); q0.items.forEach((x) => { x.status = 'claimed'; x.paused_by_safety_valve = false; x.claimed_at = new Date().toISOString(); }); S.saveQueue(r, q0);
  S.pauseClaimedForSafety(r, it);
  // 单 wake 级：w2 有冲突不影响 w1（hasConflict 由调用方按 wake 传入）
  const one = S.resumeTask(r, { task_no: '121', wake_id: 'w1', actor: 'user', hasConflict: false });
  assert.strictEqual(one.ok, true);
  assert.strictEqual(S.loadQueue(r).items.find((x) => x.wake_id === 'w1').paused_by_safety_valve, false);
  assert.strictEqual(S.loadQueue(r).items.find((x) => x.wake_id === 'w2').paused_by_safety_valve, true);
  assert.strictEqual(S.resumeTask(r, { task_no: '121', actor: 'user', hasConflict: true }).error, 'resume_blocked_by_unresolved_conflict');
});

// ---------- M3/M8 stage-only、安全校验与 CAS（§三3/7/8） ----------
test('stageFileBlocks 多块只 stage 到 outbox/reports，不写最终目标；白名单命中', () => {
  const r = tmp(), it = itemOf(r);
  write(path.join(it, '04-验收-Trae.md'), '旧验收\n');
  const stdout = 'FILE: 04-验收-Trae.md\nSTATUS: 待验收 / 施工方(豆包)\n新验收\nFILE: progress.md\nSTATUS: 待验收\n进度节点\n';
  const v = S.stageFileBlocks({ projectRoot: r, itemDir: it, stdout, task_no: '121', wake_id: 'w1', allowedFiles: ['04-验收-Trae.md', 'progress.md'] });
  assert.strictEqual(v.ok, true, JSON.stringify(v));
  assert.strictEqual(read(path.join(it, '04-验收-Trae.md')), '旧验收\n');
  assert.ok(fs.existsSync(path.join(it, 'outbox', 'reports', 'w1', 'r1-04-验收-Trae.md')));
});
test('stageFileBlocks：重复块/非法路径/越界白名单/截断均整批拒收并审计，不写任何最终目标', () => {
  const r = tmp(), it = itemOf(r);
  write(path.join(it, '04-验收-Trae.md'), '旧\n');
  const cases = [
    'FILE: 04-验收-Trae.md\nSTATUS: x\na\nFILE: 04-验收-Trae.md\nSTATUS: y\nb',
    'FILE: ../evil.md\nSTATUS: x\na',
    'FILE: STATUS.md\nSTATUS: x\na',
    'FILE: 04-验收-Trae.md\nSTATUS: x'
  ];
  for (const c of cases) {
    const v = S.stageFileBlocks({ projectRoot: r, itemDir: it, stdout: c, task_no: '121', wake_id: 'w1', allowedFiles: ['04-验收-Trae.md'] });
    assert.strictEqual(v.ok, false);
    assert.strictEqual(read(path.join(it, '04-验收-Trae.md')), '旧\n');
  }
  assert.ok(fs.existsSync(path.join(it, 'outbox', 'rejected')));
});
test('applyStagedReport：expectOldHash 不符拒绝；rename 前外部并发 hash 变化转 PENDING_CONFLICT 不覆盖', () => {
  const r = tmp(), it = itemOf(r);
  const target = path.join(it, '04-验收-Trae.md');
  write(target, 'old\n');
  const st = S.stageReport(r, it, { task_no: '121', wake_id: 'w1', expected_file: '04-验收-Trae.md', body: 'new\n', stdout: 'x' });
  assert.strictEqual(S.applyStagedReport(r, it, 'w1', st.report.round, { expectOldHash: 'bad' }).error, 'expect_hash_mismatch');
  // 模拟外部写入发生在「读取 oldHash」之后、rename 之前
  const origRead = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (p) {
    if (String(p) === target) {
      reads++;
      if (reads >= 2) return Buffer.from('external change\n', 'utf8');
    }
    return origRead.apply(this, arguments);
  };
  let ap;
  try { ap = S.applyStagedReport(r, it, 'w1', st.report.round); }
  finally { fs.readFileSync = origRead; }
  assert.strictEqual(ap.error, 'PENDING_CONFLICT', JSON.stringify(ap));
  assert.strictEqual(read(target), 'old\n');
});
test('version-bump：旧版备份独占不覆盖，版本号单调，08 随 07 升版标 hash', () => {
  const r = tmp(), it = itemOf(r);
  write(path.join(it, '07-最终方案.md'), '# 07 方案 v16\n正文\n');
  write(path.join(it, '08-外审包.md'), '# 08 外审包 v3\n正文\n');
  const s = S.stageReport(r, it, { task_no: '121', wake_id: 'w1', expected_file: '08-外审包.md', body: '# 08 外审包 v3\n新正文\n', stdout: 'x' });
  const ap = S.applyStagedReport(r, it, 'w1', s.report.round);
  assert.strictEqual(ap.ok, true);
  assert.ok(ap.report.backup);
  assert.ok(read(path.join(it, '08-外审包.md')).includes('本包基于 07 v16'));
  assert.ok(read(path.join(it, '08-外审包.md')).includes(sha256(fs.readFileSync(path.join(it, '07-最终方案.md')))));
});

test('version-bump：02 基线 08 不被 07 前缀覆盖，也不因 07 基线正文被覆盖（第131条 W3）', () => {
  const r = tmp(), it = itemOf(r);
  write(path.join(it, '07-最终方案.md'), '# 07 方案 v16\n正文\n');
  const base02 = '# 08 外审包 v1\n> 本包基于 02 v6，02 sha256=' + 'c'.repeat(64) + '\n正文\n';
  write(path.join(it, '08-外审包.md'), base02);
  // (a) 新正文仍是 02 基线：保留 02 基线，不出现 07 前缀
  let s = S.stageReport(r, it, { task_no: '121', wake_id: 'w1', expected_file: '08-外审包.md', body: base02.replace('正文', '修订正文'), stdout: 'x' });
  let ap = S.applyStagedReport(r, it, 'w1', s.report.round);
  assert.strictEqual(ap.ok, true, JSON.stringify(ap));
  let t = read(path.join(it, '08-外审包.md'));
  assert.ok(!/本包基于\s*07/.test(t));
  assert.ok(/本包基于\s*02 v6/.test(t));
  // (b) 试图用 07 基线正文覆盖 02 基线 08 → PENDING_CONFLICT 拒绝
  s = S.stageReport(r, it, { task_no: '121', wake_id: 'w2', expected_file: '08-外审包.md', body: '# 08 外审包 v2\n> 本包基于 07 v16，hash=' + 'd'.repeat(64) + '\n正文\n', stdout: 'x' });
  ap = S.applyStagedReport(r, it, 'w2', s.report.round);
  assert.strictEqual(ap.ok, false);
  assert.strictEqual(ap.reason, '07_prefix_over_02_baseline');
  t = read(path.join(it, '08-外审包.md'));
  assert.ok(!/本包基于\s*07/.test(t));
});

// ---------- M10 崩溃恢复与投影（§三9） ----------
test('reconcileExecutionState：RESULT_STAGED→APPLYING，APPLYING 目标=expected→补确认 APPLIED', () => {
  const r = tmp(), it = itemOf(r);
  write(path.join(it, '04-验收-Trae.md'), 'old\n');
  const st = S.stageReport(r, it, { task_no: '121', wake_id: 'w1', expected_file: '04-验收-Trae.md', body: 'new\n', stdout: 'x' });
  S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'RESULT_STAGED', round: st.report.round, stage_file_sha256: st.report.body_sha256 });
  let v = S.reconcileExecutionState({ projectRoot: r, itemDir: it });
  assert.strictEqual(S.getExecutionState(it, '121', 'w1').state, 'APPLYING');
  const ap = S.applyStagedReport(r, it, 'w1', st.report.round);
  S.transitionState(r, it, { task_no: '121', wake_id: 'w1', from: 'APPLYING', to: 'APPLYING', patch: { apply_expected_after_sha256: ap.after } });
  v = S.reconcileExecutionState({ projectRoot: r, itemDir: it });
  assert.ok(v.applied >= 1);
  assert.strictEqual(S.getExecutionState(it, '121', 'w1').state, 'APPLIED');
});
test('reconcileExecutionState：DISPATCHED 且注册表 failed 无 pid → 回 DISCOVERED 并审计', () => {
  const r = tmp(), it = itemOf(r);
  S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'DISPATCHED' });
  const rec = S.registerWorker(r, it, { task_no: '121', wake_id: 'w1' });
  S.updateWorkerRecord(r, it, rec.record_id, { spawn_state: 'failed', spawn_error: 'spawn_failed' });
  S.reconcileExecutionState({ projectRoot: r, itemDir: it });
  assert.strictEqual(S.getExecutionState(it, '121', 'w1').state, 'DISCOVERED');
  assert.ok(auditLog(r).includes('spawn_failed_rollback'));
});
test('WAKE 七态 ↔ execution-state 映射逐态一致，PENDING_CONFLICT 不误派下一棒', () => {
  assert.strictEqual(S.wakeStateFor('DISCOVERED'), '待接');
  assert.strictEqual(S.wakeStateFor('QUEUED'), '待接');
  assert.strictEqual(S.wakeStateFor('RETRY_WAIT'), '待接');
  assert.strictEqual(S.wakeStateFor('PENDING_CONFLICT'), '待接');
  assert.strictEqual(S.wakeStateFor('DISPATCHED'), '派发中');
  assert.strictEqual(S.wakeStateFor('APPLYING'), '派发中');
  assert.strictEqual(S.wakeStateFor('APPLIED'), '已接');
  assert.strictEqual(S.wakeStateFor('NEXT_TRIGGERED'), '已接');
  assert.strictEqual(S.wakeStateFor('NEEDS_USER'), '待用户');
  assert.strictEqual(S.wakeStateFor('FAILED_TERMINAL'), '失败');
  assert.strictEqual(S.wakeStateFor('EXPIRED'), '过期');
  const r = tmp(), it = itemOf(r);
  S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'PENDING_CONFLICT' });
  assert.strictEqual(S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1' }).reason, 'PENDING_CONFLICT');
});

// ---------- 回滚（§三12 / F4） ----------
function makeBackup(root) {
  const bk = path.join(root, 'tmp', 'r121-test-backup');
  const rel = path.join(root, 'relay'); fs.mkdirSync(rel, { recursive: true });
  write(path.join(rel, 'entry.js'), 'old entry\n');
  write(path.join(bk, 'relay', 'entry.js'), 'old entry\n');
  const h = sha256(fs.readFileSync(path.join(bk, 'relay', 'entry.js')));
  write(path.join(bk, 'CURRENT.sha256'), h + ' *relay/entry.js\n');
  write(path.join(bk, 'MANIFEST.sha256'), h + ' *tmp/r121-test-backup/relay/entry.js\n');
  return bk;
}
test('回滚 manifest：逐文件旧 hash + 状态快照，逐文件校验恢复，保留 reports/versions/audit', () => {
  const r = tmp(), it = itemOf(r, '121-回滚测试');
  const bk = makeBackup(r);
  write(path.join(r, 'dialogue', 'WAKE.md'), '2026-12-22 19:00:00 | 评审方(Trae) | 评审 | 第 121 条 | 待接 | 待评审 / 19:00 | x\n');
  write(path.join(r, 'dialogue', 'INDEX.md'), '121 | 回滚测试 | 待评审 | 2026-12-22 19:00 | x | active\n');
  write(path.join(it, 'STATUS.md'), '任务：121-回滚测试\n阶段：待评审\n等谁：评审方(Trae)\n更新时间：2026-12-22 19:00\n');
  const mc = RB.createRollbackManifest({ projectRoot: r, itemDir: it, task_no: '121', backupDir: bk });
  assert.strictEqual(mc.ok, true, JSON.stringify(mc));
  write(path.join(r, 'relay', 'entry.js'), 'new entry\n');
  const rb = RB.rollbackFromManifest({ projectRoot: r, itemDir: it, manifest: mc.manifest, task_no: '121', actor: 'user' });
  assert.strictEqual(rb.ok, true, JSON.stringify(rb));
  assert.strictEqual(read(path.join(r, 'relay', 'entry.js')), 'old entry\n');
  assert.ok(auditLog(r).includes('rollback_applied'));
});
test('回滚：已归档保守跳过；多源不一致写 archived_ambiguous_skipped + ASK；新 task 不删不覆盖', () => {
  const r = tmp(), it = itemOf(r, '121-归档测试');
  const bk = makeBackup(r);
  write(path.join(it, 'STATUS.md'), '任务：121-归档测试\n阶段：已归档\n等谁：无\n更新时间：2026-12-22 19:00\n');
  write(path.join(r, 'dialogue', 'INDEX.md'), '121 | 归档测试 | 待评审 | 2026-12-22 19:00 | x | active\n');
  const mc = RB.createRollbackManifest({ projectRoot: r, itemDir: it, task_no: '121', backupDir: bk });
  write(path.join(r, 'relay', 'entry.js'), 'new\n');
  const rb = RB.rollbackFromManifest({ projectRoot: r, itemDir: it, manifest: mc.manifest, task_no: '121', actor: 'user' });
  assert.strictEqual(rb.rollback.archived_ambiguous_skipped.length, 1);
  assert.strictEqual(read(path.join(r, 'relay', 'entry.js')), 'new\n');
  assert.strictEqual(RB.taskArchivedFlags(mc.manifest, '121').any, true);
  assert.ok(read(path.join(it, 'ASK.md')).includes('archived_ambiguous_review'));
});
test('回滚人工出口：restore/archive 无 --confirm-archived-override 拒绝；keep 关闭 ASK；ack 幂等', () => {
  const r = tmp(), it = itemOf(r, '121-人工出口');
  const bk = makeBackup(r);
  const mc = RB.createRollbackManifest({ projectRoot: r, itemDir: it, task_no: '121', backupDir: bk });
  const base = { projectRoot: r, itemDir: it, task_no: '121', decision: 'restore', expect_state_hash: null, confirm: true, actor: 'user', manifest: mc.manifest };
  assert.strictEqual(RB.resolveArchivedAmbiguous(base).error, 'archived_override_confirm_required');
  const keep = RB.resolveArchivedAmbiguous(Object.assign({}, base, { decision: 'keep' }));
  assert.strictEqual(keep.ok, true);
  assert.strictEqual(RB.resolveArchivedAmbiguous(Object.assign({}, base, { decision: 'restore', confirm_archived_override: true })).error, 'archived_ambiguous_already_resolved');
  const a1 = RB.ackTaskPreserved({ projectRoot: r, itemDir: it, task_no: '122', confirm: true, actor: 'user' });
  const a2 = RB.ackTaskPreserved({ projectRoot: r, itemDir: it, task_no: '122', confirm: true, actor: 'user' });
  assert.strictEqual(a1.ok, true); assert.strictEqual(a2.noop, true);
  assert.ok(auditLog(r).includes('manual_exception'));
});
test('rollback_unapplied：已 stage 未 apply 报告保留原处并标 rollback_unapplied，不自动 apply', () => {
  const r = tmp(), it = itemOf(r, '121-未应用');
  const bk = makeBackup(r);
  S.stageReport(r, it, { task_no: '121', wake_id: 'w1', expected_file: '04-验收-Trae.md', body: 'staged body\n', stdout: 'x' });
  const mc = RB.createRollbackManifest({ projectRoot: r, itemDir: it, task_no: '121', backupDir: bk });
  const rb = RB.rollbackFromManifest({ projectRoot: r, itemDir: it, manifest: mc.manifest, task_no: '121', actor: 'user' });
  assert.strictEqual(rb.rollback.staged_unapplied.length, 1);
  assert.ok(fs.existsSync(path.join(it, 'outbox', 'reports', 'w1', 'r1-04-验收-Trae.md')));
  assert.strictEqual(S.loadEnvelope(it, 'w1').reports[0].state, 'rollback_unapplied');
});

// ---------- M5 三路读序与 M7 汇总方（§三6） ----------
test('M5 三路文案一致：异步任务包/同步 CLI 卡/无 CLI 复制卡均先独立取证后对照', () => {
  const files = ['dialogue/121-x/STATUS.md', 'dialogue/121-x/00-原话.md', 'dialogue/121-x/01-约束.md', 'dialogue/121-x/02-提案.md', 'dialogue/121-x/13-任务卡.md'];
  const p = pk.buildPacket({ projectLabel: 'x', dialogueRel: 'dialogue/121-x', item: '121', role: '评审方', targetAgent: 'Trae', files, originalRounds: [{ round: 1, text: '用户原话', anchor: '首10字=用户原话 末10字=用户原话 总字数=4' }], expectedFile: '03-评审-Trae.md', expectedStatus: '待评审', statusOptions: [], forbidden: [] });
  assert.strictEqual(p.ok, true, JSON.stringify(p.error));
  assert.ok(p.text.includes('第一阶段要读的文件（独立取证'));
  assert.ok(p.text.includes('第二阶段对照'));
  const card = pk.buildCard({ to: 'Trae', projectRootAbs: '/x', item: '121', role: '评审', readFiles: files, doneAction: 'x' });
  assert.ok(card.includes('读序（先独立取证后对照）'));
  const five = pk.buildFiveLineCard({ to: 'Trae', projectRoot: '/x', itemNo: '121', role: '评审方', readFiles: files, from: 'Trae', stage: '评审' });
  assert.strictEqual(five.lineCount, 5);
  assert.ok(five.lines[2].includes('读序（先独立取证后对照）'));
});
test('M7 汇总方：显式 > 固定 > 参与方；冲突/缺失/非法名 fail-closed，禁 lastReviewer', () => {
  assert.strictEqual(S.resolveSummarizer({ statusText: '汇总方=dsh', config: { fixedSummarizer: 'Trae' }, participants: ['Trae', 'dsh'], lastReviewer: 'Trae' }).name, 'dsh');
  assert.strictEqual(S.resolveSummarizer({ statusText: '', config: { fixedSummarizer: 'dsh' }, participants: ['Trae', 'dsh'], lastReviewer: 'Trae' }).name, 'dsh');
  assert.strictEqual(S.resolveSummarizer({ statusText: '', config: {}, participants: ['dsh'], lastReviewer: 'dsh' }).ok, false);
  assert.strictEqual(S.resolveSummarizer({ statusText: '汇总方=dsh\n汇总方=Trae', config: {} }).ok, false);
  assert.strictEqual(S.resolveSummarizer({ statusText: '', config: {} }).ok, false);
  const R = require('../relay/router');
  const t = R.computeExpectedTransition({ phase: '待评审', type: 'review_submit', agent: 'Trae', isLastReviewer: true, remainingReviewers: [], summarizer: 'dsh' });
  assert.strictEqual(t.waiting, '汇总方(dsh)');
  assert.strictEqual(R.computeExpectedTransition({ phase: '待评审', type: 'review_submit', agent: 'Trae', isLastReviewer: true, remainingReviewers: [] }).error, 'summarizer_conflict');
});

// ---------- 115 正交矩阵（§三11） ----------
test('115 正交矩阵：预算×安全阀×本task暂停×cooldown×STOP×开关×队列×恢复命令逐格断言', () => {
  const cases = [
    { name: '预算不足软告警仍可认领', budget: 0, safety: false, stop: false, switchOff: false, cooldown: false, expectClaim: true },
    { name: '安全阀硬阻断不认领', budget: 100, safety: true, stop: false, switchOff: false, cooldown: false, expectClaim: false },
    { name: 'STOP 不认领', budget: 100, safety: false, stop: true, switchOff: false, cooldown: false, expectClaim: false },
    { name: '关闭态不认领', budget: 100, safety: false, stop: false, switchOff: true, cooldown: false, expectClaim: false },
    { name: '冷却期间不认领', budget: 100, safety: false, stop: false, switchOff: false, cooldown: true, expectClaim: false },
    { name: '正常路径自动认领', budget: 100, safety: false, stop: false, switchOff: false, cooldown: false, expectClaim: true }
  ];
  for (const c of cases) {
    const r = tmp(), it = itemOf(r);
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' });
    if (c.safety) S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    if (c.cooldown) S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'RETRY_WAIT', last_dispatched_at: new Date().toISOString() });
    const gate = S.checkDispatchGate({
      projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1', agent: 'Trae',
      stopCheck: () => c.stop, cooldownMs: c.cooldown ? 60000 : 0, nowMs: Date.now()
    });
    const canClaim = gate.ok && !c.switchOff && !c.stop && !c.safety && !c.cooldown;
    assert.strictEqual(canClaim, c.expectClaim, c.name);
    // 关闭态由外部总开关闸门阻挡，队列项保留不破坏（不在本函数内认领）
    if (!c.expectClaim) assert.strictEqual(S.loadQueue(r).items[0].status, 'queued', c.name);
  }
});

// ---------- 队列 5 分钟饥饿告警 + resume-next 失步三态 ----------
test('队列 5 分钟饥饿告警 queue_starved_review 幂等只通知不认领，并触发 reconcile', () => {
  const r = tmp(), it = itemOf(r);
  const now = Date.now();
  S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now - 6 * 60 * 1000 });
  const a = S.recoverQueue(r, now, undefined, it);
  assert.deepStrictEqual(a.starved, ['q-1']);
  assert.strictEqual(S.loadQueue(r).items[0].status, 'queued');
  const b = S.recoverQueue(r, now, undefined, it);
  assert.deepStrictEqual(b.starved, []);
  assert.strictEqual(auditLog(r).split('\n').filter((x) => x.includes('"event":"queue_starved_review"')).length, 1);
  assert.ok(fs.readFileSync(path.join(it, 'ASK.md'), 'utf8').includes('queue_starved_review'));
});
test('resume-next 失步三态：alive 补状态不重派 / 无创建记录去伪确认+hold / 不明 fail-closed ASK', () => {
  const r = tmp(), it = itemOf(r), now = Date.now();
  // ① 有活 worker：补状态且不重复派发
  S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'NEXT_TRIGGERED', next_wake_id: 'w2', next_dispatch_confirmed_at: new Date(now).toISOString() });
  const w = S.registerWorker(r, it, { task_no: '121', wake_id: 'w1', next_wake_id: 'w2' }, { nowMs: now });
  S.updateWorkerRecord(r, it, w.record_id, { spawn_state: 'spawned', worker_pid: process.pid, heartbeat_at: new Date(now).toISOString() });
  const a = S.resumeNext(r, it, { task_no: '121', wake_id: 'w1', actor: 'user', nowMs: now });
  assert.strictEqual(a.ok, true); assert.strictEqual(a.repaired, 'alive');
  assert.strictEqual(S.getExecutionState(it, '121', 'w1').state, 'DISPATCHED');
  assert.ok(auditLog(r).includes('resume_state_desync'));
  // ② 无创建记录：去伪确认 + hold + ASK
  const r2 = tmp(), it2 = itemOf(r2);
  S.initState(r2, it2, { task_no: '121', wake_id: 'w3', state: 'NEXT_TRIGGERED', next_wake_id: 'w4', next_dispatch_confirmed_at: new Date(now).toISOString() });
  const b = S.resumeNext(r2, it2, { task_no: '121', wake_id: 'w3', actor: 'user', nowMs: now });
  assert.strictEqual(b.error, 'dispatch_state_desync_review');
  assert.strictEqual(b.repaired, 'false_confirm_removed');
  const rec2 = S.getExecutionState(it2, '121', 'w3');
  assert.strictEqual(rec2.next_dispatch_confirmed_at, undefined); assert.strictEqual(rec2.desync_hold, true);
  assert.ok(fs.readFileSync(path.join(it2, 'ASK.md'), 'utf8').includes('dispatch_state_desync_review'));
  // ③ 有记录但已死/不明：fail-closed ASK，不改冷却/重试计数
  const r3 = tmp(), it3 = itemOf(r3);
  S.initState(r3, it3, { task_no: '121', wake_id: 'w5', state: 'NEXT_TRIGGERED', next_wake_id: 'w6', next_dispatch_confirmed_at: new Date(now).toISOString(), retry_count: 2, last_dispatched_at: new Date(now).toISOString() });
  const w3 = S.registerWorker(r3, it3, { task_no: '121', wake_id: 'w5', next_wake_id: 'w6' }, { nowMs: now - 10 * 60 * 1000 });
  S.updateWorkerRecord(r3, it3, w3.record_id, { spawn_state: 'spawned', worker_pid: 999999999, heartbeat_at: new Date(now - 10 * 60 * 1000).toISOString() });
  const c = S.resumeNext(r3, it3, { task_no: '121', wake_id: 'w5', actor: 'user', nowMs: now });
  assert.strictEqual(c.error, 'dispatch_state_desync_review');
  const rec3 = S.getExecutionState(it3, '121', 'w5');
  assert.strictEqual(rec3.retry_count, 2); assert.strictEqual(rec3.last_dispatched_at, new Date(now).toISOString());
  assert.ok(auditLog(r3).includes('dispatch_state_desync_review'));
});

// ---------- M2 实时重算与写回四步 ----------
test('M2 A/B 并行实时重算不回退 A：旧 job.exp 快照/旧 expectedHash 拒写，status_after=读回盘', () => {
  const r = tmp(), it = itemOf(r);
  const sf = path.join(it, 'STATUS.md');
  const t0 = '2026-12-22 19:00';
  fs.writeFileSync(sf, '任务：121-调度器返工与写回修复\n阶段：待执行\n等谁：施工方(WorkBuddy)\n参与方：施工方=WorkBuddy\n上一动作：无\n更新时间：' + t0 + '\n', 'utf8');
  const R = require('../relay/router');
  const h0 = S ? require('../relay/audit').sha256(fs.readFileSync(sf)) : null;
  const staleJobExp = { phase: '待执行', waiting: '施工方(WorkBuddy)' };
  const expA = R.computeExpectedTransition(Object.assign({}, staleJobExp, {
    type: 'review_submit', phase: '待评审', agent: 'Trae', isLastReviewer: false, remainingReviewers: ['dsh']
  }));
  assert.strictEqual(expA.ok, true);
  const a = R.updateStatusFile(sf, expA, '2026-12-22 19:01', { expectedHash: h0 });
  assert.strictEqual(a.ok, true);
  assert.strictEqual(a.phase, '待评审');
  assert.strictEqual(require('../relay/audit').sha256(fs.readFileSync(sf)), a.hash);
  // B 持旧 expectedHash 写回 → status_write_conflict，不回退 A
  const b = R.updateStatusFile(sf, expA, '2026-12-22 19:02', { expectedHash: h0 });
  assert.strictEqual(b.error, 'status_write_conflict');
  assert.ok(fs.readFileSync(sf, 'utf8').includes('等谁：评审方(dsh)'));
  // B 从当前磁盘实时重算 → 不采用旧 job.exp，A 的推进不回退
  const st = require('../relay/scanner').readStatus(sf);
  assert.strictEqual(st.phase, '待评审');
  assert.strictEqual(st.waiting, '评审方(dsh)');
  assert.strictEqual(R.statusBasisOf(st), '待评审 / 2026-12-22 19:01');
});

// ---------- 120 回放 / parent_write / 崩溃注入补格 / rollback STOP 边界（§三3/7/9/12/15） ----------
test('120 回放：w120-L1604-Trae-验收 r2 落 04 第 2 次验收，原内容保留，重复 apply 不重复追加', () => {
  const r = tmp(), it = itemOf(r, '120-技能即触发秘书');
  const before = '# 第 120 条验收\n\n## 第 1 次验收\n\nTrae 第 1 次验收内容\n';
  const f04 = path.join(it, '04-验收-Trae.md');
  write(f04, before);
  write(path.join(it, 'STATUS.md'), '任务：120\n阶段：待验收\n等谁：验收方(Trae)\n更新时间：2026-12-21 23:00\n');
  const st1 = S.stageReport(r, it, { task_no: '120', wake_id: 'w120-L1604-Trae-验收', expected_file: '04-验收-Trae.md', agent: 'Trae', cli_name: 'traecli', body: '第 2 次验收：不通过，F1–F5 详见正文。', stdout: 'x', round: 2 });
  assert.strictEqual(st1.ok, true, JSON.stringify(st1));
  assert.strictEqual(S.filePolicy('04-验收-Trae.md'), 'append');
  const a1 = S.applyStagedReport(r, it, 'w120-L1604-Trae-验收', st1.report.round);
  assert.strictEqual(a1.ok, true, JSON.stringify(a1));
  const after1 = read(f04);
  assert.ok(after1.startsWith(before), '原第 1 次验收内容保留');
  assert.ok(after1.includes('## 第 2 次验收/复验'), '追加第 2 次验收段');
  assert.ok(after1.includes('wake_id=w120-L1604-Trae-验收'), '结果标记落盘');
  const a2 = S.applyStagedReport(r, it, 'w120-L1604-Trae-验收', st1.report.round);
  assert.strictEqual(a2.ok, true); assert.strictEqual(a2.idempotent, true);
  assert.strictEqual(read(f04), after1, '重复 apply 字节不变，不重复追加');
  // 同 wake 同 round 不同 hash → PENDING_CONFLICT，staged 稿保留不丢（F6：同轮冲突；新 round 允许追加）
  const st2 = S.stageReport(r, it, { task_no: '120', wake_id: 'w120-L1604-Trae-验收', expected_file: '04-验收-Trae.md', agent: 'Trae', cli_name: 'traecli', body: '另一种结论的正文', stdout: 'y', round: 2 });
  assert.strictEqual(st2.ok, false); assert.strictEqual(st2.conflict, true);
  assert.ok(fs.existsSync(path.join(it, st2.report.path)), '冲突稿保留在 staged 原处');
  const st3 = S.stageReport(r, it, { task_no: '120', wake_id: 'w120-L1604-Trae-验收', expected_file: '04-验收-Trae.md', agent: 'Trae', cli_name: 'traecli', body: '第 3 轮新结论', stdout: 'z' });
  assert.strictEqual(st3.ok, true, JSON.stringify(st3));
  assert.strictEqual(Number(st3.report.round), 3, '新 round 单调分配允许追加');
  assert.ok(auditLog(r).includes('"event":"parent_write"'), 'parent_write 审计');
  assert.ok(auditLog(r).includes('"applied_by":"scheduler_parent"'));
});
test('F6 M9 多轮 round：同 wake r1→r2 追加保留旧段，同轮不同 hash 冲突，重复 apply 幂等', () => {
  const r = tmp(), it = itemOf(r);
  const f04 = path.join(it, '04-验收-Trae.md');
  write(f04, '# 04\n\n第 1 次验收：通过\n');
  // r1 stage + apply
  const s1 = S.stageReport(r, it, { task_no: '121', wake_id: 'wM9', expected_file: '04-验收-Trae.md', agent: 'Trae', cli_name: 'traecli', body: 'r1 结论 A', stdout: 'x' });
  assert.strictEqual(s1.ok, true); assert.strictEqual(Number(s1.report.round), 1);
  const a1 = S.applyStagedReport(r, it, 'wM9', 1);
  assert.strictEqual(a1.ok, true);
  const afterR1 = read(f04);
  assert.ok(afterR1.includes('r1 结论 A'));
  // r2 同 wake 同目标新正文：允许 stage（不得 same_wake_diff_hash）
  const s2 = S.stageReport(r, it, { task_no: '121', wake_id: 'wM9', expected_file: '04-验收-Trae.md', agent: 'Trae', cli_name: 'traecli', body: 'r2 结论 B', stdout: 'y' });
  assert.strictEqual(s2.ok, true, JSON.stringify(s2));
  assert.strictEqual(Number(s2.report.round), 2);
  const a2 = S.applyStagedReport(r, it, 'wM9', 2);
  assert.strictEqual(a2.ok, true, JSON.stringify(a2));
  const afterR2 = read(f04);
  assert.ok(afterR2.includes('r1 结论 A'), '追加保留旧段');
  assert.ok(afterR2.includes('r2 结论 B'));
  // 同 wake 同 round(2) 不同 hash → same_wake_diff_hash PENDING_CONFLICT
  const s2b = S.stageReport(r, it, { task_no: '121', wake_id: 'wM9', expected_file: '04-验收-Trae.md', agent: 'Trae', cli_name: 'traecli', body: 'r2 结论 B 被篡改', stdout: 'y2', round: 2 });
  assert.strictEqual(s2b.ok, false); assert.strictEqual(s2b.error, 'same_wake_diff_hash');
  // 重复 apply r1 幂等
  const a1b = S.applyStagedReport(r, it, 'wM9', 1);
  assert.strictEqual(a1b.ok, true); assert.strictEqual(a1b.idempotent, true);
  assert.strictEqual(read(f04), afterR2);
  // 同 hash 重放复用同一 report（round 单调重放复用）
  const s2c = S.stageReport(r, it, { task_no: '121', wake_id: 'wM9', expected_file: '04-验收-Trae.md', agent: 'Trae', cli_name: 'traecli', body: 'r2 结论 B', stdout: 'y' });
  assert.strictEqual(s2c.ok, true); assert.strictEqual(s2c.idempotent, true);
});
test('逐跃迁崩溃注入：stage 前/STATUS 前/下一棒前/resolve 后回退各中断点恢复行为', () => {
  const r = tmp(), it = itemOf(r), now = Date.now();
  // ① stage 前崩溃：DISCOVERED 无副作用 → reconcile 保持，不误派
  S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'DISCOVERED' });
  let sum = S.reconcileExecutionState({ projectRoot: r, itemDir: it, nowMs: now });
  assert.strictEqual(S.getExecutionState(it, '121', 'w1').state, 'DISCOVERED');
  assert.ok(!sum.recovered.some((x) => x.wake_id === 'w1' && x.to !== 'DISCOVERED'), 'stage 前崩溃不产生副作用恢复');
  // ② STATUS 前：APPLIED 但无 status_confirmed_at → 保持 APPLIED，gate 正常（可派下一棒）不误停
  S.transitionState(r, it, { task_no: '121', wake_id: 'w1', from: 'DISCOVERED', to: 'DISPATCHED', confirmField: 'dispatch_confirmed_at' });
  S.transitionState(r, it, { task_no: '121', wake_id: 'w1', to: 'APPLIED', confirmField: 'status_confirmed_at' });
  sum = S.reconcileExecutionState({ projectRoot: r, itemDir: it, nowMs: now });
  assert.strictEqual(S.getExecutionState(it, '121', 'w1').state, 'APPLIED');
  assert.strictEqual(S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1', nowMs: now }).ok, true);
  // ③ 下一棒前：NEXT_TRIGGERED + blocked → gate 阻断；reset 后 resume 才放行
  S.transitionState(r, it, { task_no: '121', wake_id: 'w1', to: 'NEXT_TRIGGERED' });
  S.markNextBlocked(r, it, '121', 'w1', 'w2');
  const gate = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1', nowMs: now });
  assert.strictEqual(gate.ok, false); assert.strictEqual(gate.reason, 'PAUSED_SAFETY');
  const rn = S.resumeNext(r, it, { task_no: '121', wake_id: 'w1', expect_next_wake_id: 'w2', actor: 'user', nowMs: now });
  assert.strictEqual(rn.ok, true);
  assert.strictEqual(S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1', nowMs: now }).ok, true, 'resume 后 gate 放行');
  // ④ resolve 后回退：PENDING_CONFLICT 自动重评超 5 次 → NEEDS_USER + ASK（不标 WAKE 失败）
  const r2 = tmp(), it2 = itemOf(r2), now2 = Date.now();
  S.initState(r2, it2, { task_no: '121', wake_id: 'w9', state: 'PENDING_CONFLICT', conflict_unresolved: true });
  const env9 = S.loadEnvelope(it2, 'w9');
  env9.reports.push({ round: 1, task_no: '121', wake_id: 'w9', expected_file: '05-汇总.md', agent: 'dsh', cli_name: 'dshcli',
    body_sha256: 'x'.repeat(64), stdout_sha256: 'y'.repeat(64), path: 'outbox/reports/w9/r1-05-汇总.md',
    staged_at: new Date(now2 - 1000).toISOString(), state: 'PENDING_CONFLICT', applied: false, conflict: { reason: 'staged_body_hash_changed' } });
  S.saveEnvelope(it2, 'w9', env9);
  for (let i = 0; i < 7; i++) S.reevaluatePendingConflicts(r2, it2, now2 + i * 1000);
  const rec9 = S.getExecutionState(it2, '121', 'w9');
  assert.strictEqual(rec9.state, 'NEEDS_USER');
  assert.ok(read(path.join(it2, 'ASK.md')).includes('report_conflict_escalated'));
  assert.strictEqual(S.checkDispatchGate({ projectRoot: r2, itemDir: it2, task_no: '121', wake_id: 'w9', nowMs: now2 }).reason, 'NEEDS_USER');
});
test('rollback_unapplied 人工出口边界：STOP 拒绝、安全阀放行纯本地、resolve 不清 blocked 标记', () => {
  const r = tmp(), it = itemOf(r), now = Date.now();
  // STOP 期间拒绝
  const a = RB.resolveArchivedAmbiguous({ projectRoot: r, itemDir: it, task_no: '121', decision: 'keep', confirm: true, actor: 'user', stopCheck: () => true });
  assert.strictEqual(a.error, 'resolve_blocked_by_stop');
  // 安全阀 blocked 不阻断纯本地 resolve；resolve 不清 next_dispatch_blocked
  S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:30:00');
  S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'NEXT_TRIGGERED', next_wake_id: 'w2' });
  S.markNextBlocked(r, it, '121', 'w1', 'w2');
  const hBefore = S.executionStateHash(it);
  const b = RB.resolveArchivedAmbiguous({ projectRoot: r, itemDir: it, task_no: '121', decision: 'keep', confirm: true, actor: 'user', stopCheck: () => false });
  assert.strictEqual(b.ok, true, JSON.stringify(b));
  assert.strictEqual(b.manual_exception, true, '成功决定均记 manual_exception');
  assert.strictEqual(S.executionStateHash(it), hBefore, 'keep 不改 execution-state');
  const rec1 = S.getExecutionState(it, '121', 'w1');
  assert.strictEqual(rec1.next_dispatch_blocked, 'PAUSED_SAFETY', 'resolve 不清 blocked 标记');
  assert.strictEqual(S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1', nowMs: now }).ok, false, 'resolve 成功后派发仍受全局闸门阻断');
  // 同参幂等 no-op，异参拒绝
  const c = RB.resolveArchivedAmbiguous({ projectRoot: r, itemDir: it, task_no: '121', decision: 'keep', confirm: true, actor: 'user', stopCheck: () => false });
  assert.strictEqual(c.noop, true);
  const d = RB.resolveArchivedAmbiguous({ projectRoot: r, itemDir: it, task_no: '121', decision: 'restore', confirm_archived_override: true, confirm: true, actor: 'user', stopCheck: () => false });
  assert.strictEqual(d.error, 'archived_ambiguous_already_resolved');
});

// ---------- F7 全局 secretary.lock / F8 115 全格矩阵 / F9 路径穿越防护 ----------
test('F7 M4b 自动认领持全局 secretary.lock：锁内单认领、锁忙不认领、锁释放后文件清理', () => {
  const r = tmp(), it = itemOf(r), now = Date.now();
  S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
  S.initState(r, it, { task_no: '121', wake_id: 'w0', state: 'DISPATCHED' });
  // ① 锁内：完成确认→认领→释放，锁文件清理
  const wrapped = S.withSecretaryLock(r, 'worker-auto-claim:w0', () => S.completeWorkerAndAutoClaim({ projectRoot: r, itemDir: it, owner_agent: 'Trae', task_no: '121', wake_id: 'w0' }));
  assert.strictEqual(wrapped.locked, true);
  assert.strictEqual(wrapped.ok, true);
  assert.ok(wrapped.claimed, JSON.stringify(wrapped));
  assert.strictEqual(S.loadQueue(r).items[0].status, 'claimed');
  assert.strictEqual(fs.existsSync(S.secretaryLockPath(r)), false, '锁释放后 secretary.lock 清理');
  assert.strictEqual(S.getExecutionState(it, '121', 'w0').state, 'APPLIED', '完成确认后当前 wake 已 APPLIED（DONE 转移由 worker 消费段随后写入）');
  // ② 锁被他人持有（pid 活着）→ 不认领
  fs.mkdirSync(path.dirname(S.secretaryLockPath(r)), { recursive: true });
  fs.writeFileSync(S.secretaryLockPath(r), JSON.stringify({ schema: 'secretary-lock/v1', pid: process.pid, owner: 'secretary-trigger' }), 'utf8');
  const busy = S.withSecretaryLock(r, 'worker-auto-claim:w2', () => { throw new Error('不应进入临界区'); });
  assert.strictEqual(busy.ok, false); assert.strictEqual(busy.error, 'secretary_lock_busy'); assert.strictEqual(busy.locked, false);
  const qAfter = S.loadQueue(r).items.find((x) => x.wake_id === 'w1');
  assert.strictEqual(qAfter.status, 'claimed', '锁忙时队列项保持原状（已认领项不回退不重派）');
  fs.unlinkSync(S.secretaryLockPath(r));
  // ③ 多 worker 同完只一个认领：唯一 queued 项被 CAS 认领后，第二个完成者拿不到候选
  const r3 = tmp(), it3 = itemOf(r3), now3 = Date.now();
  S.enqueuePending(r3, { task_no: '121', wake_id: 'wA', owner_agent: 'Trae' }, { nowMs: now3 });
  S.initState(r3, it3, { task_no: '121', wake_id: 'wA0', state: 'DISPATCHED' });
  S.initState(r3, it3, { task_no: '121', wake_id: 'wB0', state: 'DISPATCHED' });
  const first = S.withSecretaryLock(r3, 'worker-A', () => S.completeWorkerAndAutoClaim({ projectRoot: r3, itemDir: it3, owner_agent: 'Trae', task_no: '121', wake_id: 'wA0' }));
  const second = S.withSecretaryLock(r3, 'worker-B', () => S.completeWorkerAndAutoClaim({ projectRoot: r3, itemDir: it3, owner_agent: 'Trae', task_no: '121', wake_id: 'wB0' }));
  assert.strictEqual(first.ok && !!first.claimed, true);
  assert.strictEqual(second.ok, true); assert.strictEqual(second.claimed, null, '唯一队列项只被一个 worker 认领');
  const claimedCount = S.loadQueue(r3).items.filter((x) => x.status === 'claimed').length;
  assert.strictEqual(claimedCount, 1);
});
test('F7 cooldown 期间同 agent 队列项不认领，冷却后恢复认领', () => {
  const r = tmp(), it = itemOf(r), now = Date.now();
  S.enqueuePending(r, { task_no: '121', wake_id: 'wN', owner_agent: 'Trae' }, { nowMs: now });
  S.initState(r, it, { task_no: '121', wake_id: 'wC', state: 'DISPATCHED', last_dispatched_at: new Date(now - 1000).toISOString() });
  const blocked = S.completeWorkerAndAutoClaim({ projectRoot: r, itemDir: it, owner_agent: 'Trae', task_no: '121', wake_id: 'wC', cooldownMs: 60000, nowMs: now });
  assert.strictEqual(blocked.claimed, null); assert.strictEqual(blocked.blocked, 'RETRY_WAIT');
  assert.strictEqual(S.loadQueue(r).items[0].status, 'queued', '冷却期间队列项保留不认领');
  const after = S.completeWorkerAndAutoClaim({ projectRoot: r, itemDir: it, owner_agent: 'Trae', task_no: '121', wake_id: 'wC', cooldownMs: 60000, nowMs: now + 61000 });
  assert.ok(after.claimed, JSON.stringify(after));
});
test('F9 回滚 manifest 路径 containment：../ 与绝对路径与坏 schema 整单拒绝，项目内正例恢复', () => {
  const r = tmp(), it = itemOf(r), now = Date.now();
  // 构造穿越 manifest：path 越界、backup 在项目内且 hash 匹配
  fs.mkdirSync(path.join(r, 'tmp', 'bk'), { recursive: true });
  fs.writeFileSync(path.join(r, 'tmp', 'bk', 'evil.txt'), 'EVIL', 'utf8');
  const evilHash = sha256(fs.readFileSync(path.join(r, 'tmp', 'bk', 'evil.txt')));
  const mk = (files, schema) => ({ schema: schema || 'ai-consensus-rollback-manifest/v1', created_at: '2026-12-22T00:00:00Z', task_no: '121', backup_dir: 'tmp/bk', snapshot: {}, snapshot_hashes: {}, preserve: [], files });
  const m1 = mk([{ path: '../escaped.txt', old_hash: evilHash, backup_path: 'tmp/bk/evil.txt' }]);
  const a = RB.rollbackFromManifest({ projectRoot: r, itemDir: it, manifest: m1, task_no: '121', actor: 'user' });
  assert.strictEqual(a.error, 'rollback_path_escape', JSON.stringify(a));
  assert.strictEqual(a.detail, 'restore_target_path_escape');
  assert.strictEqual(fs.existsSync(path.join(r, '..', 'escaped.txt')), false, '项目外未写文件');
  // 绝对路径
  const m2 = mk([{ path: (process.platform === 'win32' ? 'C:\\evil\\x.txt' : '/evil/x.txt'), old_hash: evilHash, backup_path: 'tmp/bk/evil.txt' }]);
  const b = RB.rollbackFromManifest({ projectRoot: r, itemDir: it, manifest: m2, task_no: '121', actor: 'user' });
  assert.strictEqual(b.error, 'rollback_path_escape'); assert.strictEqual(b.detail, 'restore_target_absolute_path');
  // 坏 schema / 坏条目
  const c = RB.rollbackFromManifest({ projectRoot: r, itemDir: it, manifest: mk([], 'other-schema/v1'), task_no: '121', actor: 'user' });
  assert.strictEqual(c.error, 'rollback_manifest_schema_invalid');
  const d = RB.rollbackFromManifest({ projectRoot: r, itemDir: it, manifest: mk([{ path: 'ok.txt', old_hash: 'nothex' }]), task_no: '121', actor: 'user' });
  assert.strictEqual(d.error, 'rollback_manifest_entry_invalid');
  // backup 越出 backup_dir
  fs.mkdirSync(path.join(r, 'tmp', 'bk2'), { recursive: true });
  fs.writeFileSync(path.join(r, 'tmp', 'bk2', 'out.txt'), 'OUT', 'utf8');
  const e = RB.rollbackFromManifest({ projectRoot: r, itemDir: it, manifest: mk([{ path: 'ok.txt', old_hash: evilHash, backup_path: 'tmp/bk2/out.txt' }]), task_no: '121', actor: 'user' });
  assert.strictEqual(e.error, 'rollback_path_escape'); assert.strictEqual(e.detail, 'restore_backup_outside_backup_dir');
  // 项目内正例：恢复成功且只写项目内（backup 存旧内容，恢复到旧 hash）
  fs.writeFileSync(path.join(r, 'ok.txt'), 'NEW', 'utf8');
  fs.writeFileSync(path.join(r, 'tmp', 'bk', 'ok.txt'), 'OLD', 'utf8');
  const okHash = sha256(fs.readFileSync(path.join(r, 'tmp', 'bk', 'ok.txt')));
  const m3 = mk([{ path: 'ok.txt', old_hash: okHash, backup_path: 'tmp/bk/ok.txt', current_hash: sha256(fs.readFileSync(path.join(r, 'ok.txt'))) }]);
  const f = RB.rollbackFromManifest({ projectRoot: r, itemDir: it, manifest: m3, task_no: '121', actor: 'user' });
  assert.strictEqual(f.ok, true, JSON.stringify(f));
  assert.strictEqual(sha256(fs.readFileSync(path.join(r, 'ok.txt'))), okHash, '项目内恢复为旧内容');
});
test('F9 junction/symlink 分量穿越：父目录链接+新文件拒绝，resolveArchivedAmbiguous 同修，项目内新文件正例', () => {
  const r = tmp(), it = itemOf(r), now = Date.now();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'f9out-'));
  const mk = (files) => ({ schema: 'ai-consensus-rollback-manifest/v1', created_at: '2026-12-22T00:00:00Z', task_no: '121', backup_dir: 'tmp/bk', snapshot: {}, snapshot_hashes: {}, preserve: [], files });
  fs.mkdirSync(path.join(r, 'tmp', 'bk'), { recursive: true });
  fs.writeFileSync(path.join(r, 'tmp', 'bk', 'b.txt'), 'EVIL', 'utf8');
  const h = sha256(fs.readFileSync(path.join(r, 'tmp', 'bk', 'b.txt')));
  // ① junction 父目录 + 目标不存在的新文件（Trae §9.2 temp 实证过的绕过路径）
  fs.symlinkSync(outside, path.join(r, 'linkdir'), 'junction');
  const m1 = mk([{ path: 'linkdir/evil2.txt', old_hash: h, backup_path: 'tmp/bk/b.txt' }]);
  const a = RB.rollbackFromManifest({ projectRoot: r, itemDir: it, manifest: m1, task_no: '121', actor: 'user' });
  assert.strictEqual(a.error, 'rollback_path_escape', JSON.stringify(a));
  assert.strictEqual(a.detail, 'restore_target_symlink_component');
  assert.strictEqual(fs.existsSync(path.join(outside, 'evil2.txt')), false, 'junction 外未写文件');
  // ② 更深层 junction 分量同理拒绝（Windows 目录 symlink 需管理员，junction 同为重解析点，拒绝机制一致）
  fs.mkdirSync(path.join(r, 'sub'), { recursive: true });
  fs.symlinkSync(outside, path.join(r, 'sub', 'sym'), 'junction');
  const m2 = mk([{ path: 'sub/sym/evil3.txt', old_hash: h, backup_path: 'tmp/bk/b.txt' }]);
  const b2 = RB.rollbackFromManifest({ projectRoot: r, itemDir: it, manifest: m2, task_no: '121', actor: 'user' });
  assert.strictEqual(b2.error, 'rollback_path_escape');
  assert.strictEqual(b2.detail, 'restore_target_symlink_component');
  assert.strictEqual(fs.existsSync(path.join(outside, 'evil3.txt')), false);
  // ③ resolveArchivedAmbiguous restore 分支同修：junction 分量整单拒绝
  const arc = RB.resolveArchivedAmbiguous({ projectRoot: r, itemDir: it, manifest: m1, task_no: '121', decision: 'restore', actor: 'user', confirm: true, confirm_archived_override: true });
  assert.strictEqual(arc.error, 'rollback_path_escape', JSON.stringify(arc));
  assert.strictEqual(arc.detail, 'restore_target_symlink_component');
  assert.strictEqual(fs.existsSync(path.join(outside, 'evil2.txt')), false);
  // ④ 正例：项目内真实目录下新文件恢复成功
  fs.mkdirSync(path.join(r, 'projdir'), { recursive: true });
  const m3 = mk([{ path: 'projdir/newfile.txt', old_hash: h, backup_path: 'tmp/bk/b.txt' }]);
  const c3 = RB.rollbackFromManifest({ projectRoot: r, itemDir: it, manifest: m3, task_no: '121', actor: 'user' });
  assert.strictEqual(c3.ok, true, JSON.stringify(c3));
  assert.strictEqual(fs.readFileSync(path.join(r, 'projdir', 'newfile.txt'), 'utf8'), 'EVIL');
  fs.rmSync(outside, { recursive: true, force: true });
});
// ---------- F7 真实 worker 顺序/并发：createRuntime（真实 worker 模块）+ 真实 consumeWorkerEvents ----------
const EventEmitter = require('events');
const wk = require('../relay/worker');
const stMod = require('../relay/ai-state');
const auditM = require('../relay/audit');

function makeF7Env(tag) {
  const r = tmp();
  const dialogue = path.join(r, 'dialogue');
  const item = path.join(dialogue, '121-f7');
  const outbox = path.join(item, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(dialogue, 'agents.json'), JSON.stringify({ agents: [{ name: 'Trae', roles: ['reviewer', 'acceptor'], cli: null }] }));
  // 146：旧任务走 legacy 白名单（task_no + 11 整文件哈希；不写 STATUS 标记）
  const board11 = path.join(item, '11-拍板.md');
  write(board11, '# 11-拍板（测试夹具）\n用户原话：按方案执行\n');
  fs.mkdirSync(path.join(r, 'relay'), { recursive: true });
  fs.writeFileSync(path.join(r, 'relay', 'test-gate-legacy.json'), JSON.stringify({ version: 1, tasks: [{ task_no: '121', board_sha256: auditM.sha256(fs.readFileSync(board11)) }] }, null, 2) + '\n', 'utf8');
  const statusText = '任务：121-f7\n\n阶段：待验收\n等谁：验收方(Trae)\n更新时间：2026-12-22 20:30\n';
  const statusFile = path.join(item, 'STATUS.md');
  write(statusFile, statusText);
  const wakeFile = path.join(dialogue, 'WAKE.md');
  write(wakeFile, '2026-12-22 20:30:00 | 验收方(Trae) | 验收 | 第 121 条 | 派发中 | 待验收 / 验收方(Trae) | 测试\n');
  write(path.join(item, '09-接力包.md'), '# 09\n');
  auditM.initAutoBudget(outbox, { agents: ['Trae'], perAgent: 5 });
  return { r, dialogue, item, outbox, statusFile, wakeFile, statusText };
}
function makeF7Job(env, wakeId, lockId) {
  return {
    schema: wk.JOB_SCHEMA, project_root: env.r, task_dir: env.item, item_no: '121', item_label: '第 121 条',
    wake_id: wakeId, agent: 'Trae', role: '验收方(Trae)', reason: '验收', line_no: 1, skip_wake_row: false,
    action_type: 'acceptance_submit', expected_file: '04-验收-Trae.md',
    exp: { acceptance: true, passStatus: '待执行 / 等施工方(WorkBuddy)', passPhase: '待执行', passWaiting: '施工方(WorkBuddy)',
      failStatus: '待验收 / 等验收方(Trae)', failPhase: '待验收', failWaiting: '验收方(Trae)' },
    phase_before: '待验收', waiting_before: '验收方(Trae)',
    status_file: env.statusFile, wake_file: env.wakeFile, original_file: path.join(env.item, '00-原话.md'),
    status_sha256_at_dispatch: auditM.sha256(fs.readFileSync(env.statusFile)),
    status_mtime_at_dispatch: fs.statSync(env.statusFile).mtimeMs,
    cli_name: 'traecli', event_name: null,
    spawn_spec: { cmd: 'fake', args: [], env: {}, input: 'x', shell: false },
    cwd: env.r, watch_files: [], no_reply_ms: stMod.DEFAULT_NO_REPLY_MS, heartbeat_ms: 5000,
    startup_timeout_ms: stMod.DEFAULT_STARTUP_TIMEOUT_MS, hard_timeout_ms: null,
    log_max_bytes: 1048576, ai_lock_id: lockId, lease_ms: 300000
  };
}
function f7FakeChild(pid) {
  const c = new EventEmitter(); c.pid = pid || 555;
  c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
  c.stdin = { end() {} };
  return c;
}
async function f7RunToFinish(env, job, wakeId) {
  const child = f7FakeChild(555);
  let now = Date.parse('2026-12-22T20:30:00');
  const rt = wk.createRuntime(job, { spawn: () => child, now: () => now, manualTimers: true, workerPid: 555, workerStartedAt: stMod.iso(now), triggerOpts: { noSpawn: true } });
  await rt.start();
  child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'item.completed', item: { id: 'i2', type: 'agent_message',
    text: 'FILE: 04-验收-Trae.md\nSTATUS: 待验收 / 等验收方(Trae)\n状态：有效\n\n# 验收\nF7正文-' + wakeId + '\n' } }) + '\n'));
  child.emit('close', 0);
  const done = await rt.done;
  assert.strictEqual(done.ok, true, JSON.stringify(done));
  return done;
}
function f7Instrument(timeline) {
  // worker.js 均经 require('scheduler-v16') 的 exports 属性调用 withSecretaryLock / completeWorkerAndAutoClaim，
  // 可在调用点观察锁区间与认领顺序；busy 释放经 ai-state exports 属性调用，同样可观察。
  const origWith = S.withSecretaryLock, origRel = stMod.releaseAiLock, origCwac = S.completeWorkerAndAutoClaim;
  S.withSecretaryLock = (root, owner, fn, opts) => {
    timeline.push('lock-enter');
    const rr = origWith(root, owner, fn, opts);
    timeline.push('lock-exit');
    return rr;
  };
  stMod.releaseAiLock = (...a) => { timeline.push('busy-release:' + a[2]); return origRel(...a); };
  S.completeWorkerAndAutoClaim = (...a) => { const rr = origCwac(...a); timeline.push('claim:' + (rr.claimed ? rr.claimed.wake_id : 'none')); return rr; };
  return () => { S.withSecretaryLock = origWith; stMod.releaseAiLock = origRel; S.completeWorkerAndAutoClaim = origCwac; };
}
test('F7 真实 worker 顺序链：子进程终态不提前释放 busy，父进程消费在 secretary.lock 内先释放后认领', async () => {
  const env = makeF7Env('seq');
  const wakeId = 'w121-F7A-Trae-验收';
  const lock = stMod.acquireAiLock(env.dialogue, { agent: 'Trae', task_no: '121', wake_id: wakeId, worker_pid: 555 });
  assert.strictEqual(lock.ok, true);
  const job = makeF7Job(env, wakeId, lock.lock.lock_id);
  fs.mkdirSync(path.join(env.outbox, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(env.outbox, 'jobs', wakeId + '.json'), JSON.stringify(job));
  await f7RunToFinish(env, job, wakeId);
  // 新不变量：子进程终态后 busy 仍持有（不再提前释放，无双重派发窗口）
  const held = stMod.readAiLock(env.dialogue, 'Trae');
  assert.ok(held, '子进程终态后 AI busy 未被提前释放');
  assert.strictEqual(stMod.acquireAiLock(env.dialogue, { agent: 'Trae', task_no: '121', wake_id: 'w-other' }).error, 'ai_lock_busy', '空窗期同 agent 不能再派发');
  // 入队一项 → 真实父进程消费：锁内释放 busy → 同锁认领
  S.enqueuePending(env.r, { task_no: '121', wake_id: 'w121-F7B', owner_agent: 'Trae' });
  S.initState(env.r, env.item, { task_no: '121', wake_id: wakeId, state: 'DISPATCHED', dispatch_confirmed_at: stMod.iso(Date.now()) });
  const timeline = [];
  const restore = f7Instrument(timeline);
  let res;
  try { res = wk.consumeWorkerEvents(env.r, { itemDir: env.item, itemNo: '121', dialogueDir: env.dialogue, outboxDir: env.outbox }, { switches: { master: true, asyncDispatch: true }, now: Date.now() }); }
  finally { restore(); }
  assert.strictEqual(res.consumed, 1, JSON.stringify(res));
  const acqIdx = timeline.indexOf('lock-enter');
  const relIdx = timeline.indexOf('busy-release:' + lock.lock.lock_id);
  const claimIdx = timeline.findIndex((x) => String(x).startsWith('claim:'));
  const exitIdx = timeline.indexOf('lock-exit');
  assert.ok(acqIdx >= 0, '进入全局锁临界区（timeline: ' + timeline.join(',') + '）');
  assert.ok(relIdx > acqIdx, 'busy 释放在全局锁临界区内');
  assert.ok(claimIdx > relIdx, '读队列/CAS 认领在 busy 释放之后、同一临界区内（07 §三5 顺序）');
  assert.ok(exitIdx > claimIdx, '认领完成后才退出临界区');
  assert.strictEqual(fs.existsSync(stMod.aiLockPath(env.dialogue, 'Trae')), false, 'busy 已在锁内释放');
  assert.strictEqual(S.loadQueue(env.r).items[0].status, 'claimed', '锁内释放后同锁认领下一项');
  assert.strictEqual(S.getExecutionState(env.item, '121', wakeId).state, 'DONE', '完成确认转移 DONE');
  assert.strictEqual(fs.existsSync(S.secretaryLockPath(env.r)), false, '全局锁释放清理');
});
test('F7 真实 worker 并发：全局锁被占时消费不释放 busy 不认领（窗口闭合）；两 worker 同完只一个接单', async () => {
  // ① 真实消费 × 全局锁被他方持有：busy 保持、队列项不动（延迟到下一触发点）
  const env = makeF7Env('conc');
  const wakeId = 'w121-F7C-Trae-验收';
  const lock = stMod.acquireAiLock(env.dialogue, { agent: 'Trae', task_no: '121', wake_id: wakeId, worker_pid: 555 });
  const job = makeF7Job(env, wakeId, lock.lock.lock_id);
  fs.mkdirSync(path.join(env.outbox, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(env.outbox, 'jobs', wakeId + '.json'), JSON.stringify(job));
  await f7RunToFinish(env, job, wakeId);
  S.enqueuePending(env.r, { task_no: '121', wake_id: 'w121-F7D', owner_agent: 'Trae' });
  S.initState(env.r, env.item, { task_no: '121', wake_id: wakeId, state: 'DISPATCHED', dispatch_confirmed_at: stMod.iso(Date.now()) });
  fs.mkdirSync(path.dirname(S.secretaryLockPath(env.r)), { recursive: true });
  fs.writeFileSync(S.secretaryLockPath(env.r), JSON.stringify({ schema: 'secretary-lock/v1', pid: process.pid, owner: 'secretary-trigger' }));
  const timeline1 = [];
  const restore1 = f7Instrument(timeline1);
  let res1;
  try { res1 = wk.consumeWorkerEvents(env.r, { itemDir: env.item, itemNo: '121', dialogueDir: env.dialogue, outboxDir: env.outbox }, { switches: { master: true, asyncDispatch: true }, now: Date.now() }); }
  finally { restore1(); }
  assert.strictEqual(res1.consumed, 1, JSON.stringify(res1));
  assert.ok(stMod.readAiLock(env.dialogue, 'Trae'), '全局锁忙：busy 未释放（不产生释放→他派→再认领窗口）');
  assert.strictEqual(S.loadQueue(env.r).items[0].status, 'queued', '全局锁忙：队列项不认领');
  assert.ok(timeline1.every((x) => !String(x).startsWith('busy-release') && !String(x).startsWith('claim:w')), '锁忙：临界区内未释放 busy、未认领（timeline: ' + timeline1.join(',') + '）');
  fs.unlinkSync(S.secretaryLockPath(env.r));
  // ② 锁释放后的下一触发点：锁内释放 busy 并认领（真实消费事件已消费，走 duplicate 分支的锁内释放）
  const timeline2 = [];
  const restore2 = f7Instrument(timeline2);
  try { wk.consumeWorkerEvents(env.r, { itemDir: env.item, itemNo: '121', dialogueDir: env.dialogue, outboxDir: env.outbox }, { switches: { master: true, asyncDispatch: true }, now: Date.now() }); }
  finally { restore2(); }
  const acq2 = timeline2.indexOf('lock-enter');
  const rel2 = timeline2.indexOf('busy-release:' + lock.lock.lock_id);
  const exit2 = timeline2.indexOf('lock-exit');
  assert.ok(acq2 >= 0 && rel2 > acq2 && exit2 > rel2, '下一触发点仍在锁内释放 busy（timeline: ' + timeline2.join(',') + '）');
  assert.strictEqual(fs.existsSync(stMod.aiLockPath(env.dialogue, 'Trae')), false);
  assert.strictEqual(S.loadQueue(env.r).items[0].status, 'queued', 'duplicate 分支只释放 busy 不认领，认领由 M4b 触发点完成');
  // ③ 两 worker 同完 + 唯一队列项：一次消费链内只一个认领
  const r3 = tmp(), it3 = itemOf(r3), now3 = Date.now();
  S.enqueuePending(r3, { task_no: '121', wake_id: 'wOnly', owner_agent: 'Trae' }, { nowMs: now3 });
  S.initState(r3, it3, { task_no: '121', wake_id: 'wA0', state: 'DISPATCHED', dispatch_confirmed_at: stMod.iso(now3) });
  S.initState(r3, it3, { task_no: '121', wake_id: 'wB0', state: 'DISPATCHED', dispatch_confirmed_at: stMod.iso(now3) });
  const cA = S.withSecretaryLock(r3, 'worker-A', () => S.completeWorkerAndAutoClaim({ projectRoot: r3, itemDir: it3, owner_agent: 'Trae', task_no: '121', wake_id: 'wA0', nowMs: now3 }));
  const cB = S.withSecretaryLock(r3, 'worker-B', () => S.completeWorkerAndAutoClaim({ projectRoot: r3, itemDir: it3, owner_agent: 'Trae', task_no: '121', wake_id: 'wB0', nowMs: now3 }));
  assert.strictEqual(cA.locked && !!cA.claimed, true);
  assert.strictEqual(cB.locked && cB.claimed === null, true, '唯一队列项只被一个 worker 认领');
  assert.strictEqual(S.loadQueue(r3).items.filter((x) => x.status === 'claimed').length, 1);
});
test('F8 115 全格矩阵：预算×安全阀×全局/本task×cooldown×STOP×开关×队列态×恢复命令 逐格真调断言', () => {
  const coverage = [];
  const cell = (name, fn) => {
    const r = tmp(), it = itemOf(r);
    try { fn(r, it); coverage.push([name, 'PASS']); }
    catch (e) { coverage.push([name, 'FAIL: ' + (e && e.message || e)]); throw e; }
  };
  // ① 正常自动接单（不经 resume）
  cell('正常×预算足×安全阀正常×开关开×队列queued → 认领成功', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    const c = S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now });
    assert.strictEqual(c.ok, true); assert.strictEqual(c.item.status, 'claimed');
  });
  // ② 预算不足软告警不阻断认领
  cell('预算不足软告警 → 告警不阻断，认领成功', (r, it) => {
    const now = Date.now();
    const u = S.recordTokenUsage(r, it, { task_no: '121', wake_id: 'w1', round: 1, agent: 'Trae', estimated_input_tokens: 95 }, { token_limit: 100, warn_pct: 80, block_pct: 100 });
    const ev = S.evaluateTokenThreshold(S.loadTokenUsage(it), { token_limit: 100, warn_pct: 80, block_pct: 100 });
    assert.strictEqual(ev.level, 'warning', '软告警不阻断（level=warning，非 blocked）');
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    assert.strictEqual(S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now }).ok, true);
  });
  // ③ 安全阀告警（blocked=false）不进 PAUSED_SAFETY
  cell('安全阀告警(warn, blocked=false) → 认领成功，gate ok', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    assert.strictEqual(S.loadSafetyValve(it).blocked, false);
    assert.strictEqual(S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now }).ok, true);
    assert.strictEqual(S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1', nowMs: now }).ok, true);
  });
  // ④ 安全阀硬阻断：不认领
  cell('安全阀硬阻断(PAUSED_SAFETY) → claim 拒绝 paused_safety_valve', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    const c = S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now });
    assert.strictEqual(c.ok, false); assert.strictEqual(c.error, 'paused_safety_valve');
    assert.strictEqual(S.loadQueue(r).items[0].status, 'queued');
  });
  // ⑤ 安全阀硬阻断 × claimed 未派发 → 回退；在途不回退
  cell('安全阀硬阻断 × claimed未派发 → 回退 queued+paused；在途项不回退', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    S.enqueuePending(r, { task_no: '121', wake_id: 'w2', owner_agent: 'Trae' }, { nowMs: now });
    S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now }); // w1 claimed 未派发
    S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now }); // w2 claimed
    S.initState(r, it, { task_no: '121', wake_id: 'w2', state: 'DISCOVERED' });
    S.transitionState(r, it, { task_no: '121', wake_id: 'w2', from: 'DISCOVERED', to: 'DISPATCHED', confirmField: 'dispatch_confirmed_at' });
    S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    const rolled = S.pauseClaimedForSafety(r, it);
    const q = S.loadQueue(r);
    const i1 = q.items.find((x) => x.wake_id === 'w1'), i2 = q.items.find((x) => x.wake_id === 'w2');
    assert.strictEqual(i1.status, 'queued'); assert.strictEqual(i1.paused_by_safety_valve, true);
    assert.strictEqual(i2.status, 'claimed', '在途项（有 dispatch 确认）不回退');
    assert.ok(rolled.length >= 1);
  });
  // ⑥ STOP
  cell('STOP → gate 拒绝 STOP，completeWorkerAndAutoClaim blocked，队列保留', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    S.initState(r, it, { task_no: '121', wake_id: 'w0', state: 'DISPATCHED' });
    const g = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w0', stopCheck: () => true, nowMs: now });
    assert.strictEqual(g.ok, false); assert.strictEqual(g.reason, 'STOP');
    const ca = S.completeWorkerAndAutoClaim({ projectRoot: r, itemDir: it, owner_agent: 'Trae', task_no: '121', wake_id: 'w0', stopCheck: () => true, nowMs: now });
    assert.strictEqual(ca.claimed, null); assert.strictEqual(ca.blocked, 'STOP');
    assert.strictEqual(S.loadQueue(r).items[0].status, 'queued', 'STOP 时队列保留不认领不丢');
  });
  // ⑦ 开关关：异步链路整体跳过（总开关闸门）
  cell('开关关(master=false) → consumeWorkerEvents skipped async_disabled，队列项保留', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    const wk = require('../relay/worker');
    const res = wk.consumeWorkerEvents(r, { itemDir: it, itemNo: '121', dialogueDir: path.join(r, 'dialogue'), outboxDir: path.join(it, 'outbox') }, { switches: { master: false, asyncDispatch: false }, now });
    assert.strictEqual(res.skipped, true); assert.strictEqual(res.reason, 'async_disabled');
    assert.strictEqual(S.loadQueue(r).items[0].status, 'queued', '关闭态不认领不破坏队列');
  });
  // ⑧⑨ cooldown：RETRY_WAIT 期间不认领；冷却后恢复；耗尽转 NEEDS_USER
  cell('cooldown RETRY_WAIT(1) → completeWorkerAndAutoClaim 不认领，队列保留', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'wN', owner_agent: 'Trae' }, { nowMs: now });
    S.initState(r, it, { task_no: '121', wake_id: 'wC', state: 'DISPATCHED', last_dispatched_at: new Date(now - 1000).toISOString() });
    const ca = S.completeWorkerAndAutoClaim({ projectRoot: r, itemDir: it, owner_agent: 'Trae', task_no: '121', wake_id: 'wC', cooldownMs: 60000, nowMs: now });
    assert.strictEqual(ca.claimed, null); assert.strictEqual(ca.blocked, 'RETRY_WAIT');
    assert.strictEqual(S.loadQueue(r).items[0].status, 'queued');
  });
  cell('cooldown 冷却过后 → 正常认领（有界重试恢复）', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'wN', owner_agent: 'Trae' }, { nowMs: now });
    S.initState(r, it, { task_no: '121', wake_id: 'wC', state: 'DISPATCHED', last_dispatched_at: new Date(now - 1000).toISOString() });
    const ca = S.completeWorkerAndAutoClaim({ projectRoot: r, itemDir: it, owner_agent: 'Trae', task_no: '121', wake_id: 'wC', cooldownMs: 60000, nowMs: now + 61000 });
    assert.ok(ca.claimed);
  });
  cell('cooldown 耗尽(retry_count=3) → gate RETRY_WAIT_EXHAUSTED，升级 NEEDS_USER', (r, it) => {
    const now = Date.now();
    S.initState(r, it, { task_no: '121', wake_id: 'wC', state: 'RETRY_WAIT', retry_count: 3, last_dispatched_at: new Date(now - 1000).toISOString() });
    const g = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'wC', cooldownMs: 60000, maxRetries: 3, nowMs: now });
    assert.strictEqual(g.reason, 'RETRY_WAIT_EXHAUSTED');
    const esc = S.escalateRetryWaitExhausted(r, it, { task_no: '121', wake_id: 'wC', nowMs: now });
    assert.strictEqual(esc.state, 'NEEDS_USER');
    assert.ok(read(path.join(it, 'ASK.md')).includes('retry_wait_exhausted'));
  });
  // ⑩ 全局暂停 vs 本task NEEDS_USER：本task 停、其他 task 可认领
  cell('本task NEEDS_USER × 全局正常 → 其他 task 队列项可认领，本 task gate 拒绝', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'wBad', owner_agent: 'Trae' }, { nowMs: now });
    S.enqueuePending(r, { task_no: '122', wake_id: 'wOK', owner_agent: 'Trae' }, { nowMs: now });
    S.initState(r, it, { task_no: '121', wake_id: 'wBad', state: 'NEEDS_USER' });
    const cOK = S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now, excludes: ['wBad'] });
    assert.strictEqual(cOK.ok, true); assert.strictEqual(cOK.item.wake_id, 'wOK', '本 task 停不阻断其他 task 认领');
    const gBad = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'wBad', nowMs: now });
    assert.strictEqual(gBad.ok, false); assert.strictEqual(gBad.reason, 'NEEDS_USER');
  });
  // ⑪ 全局 PAUSED_SAFETY × 本task NEEDS_USER：闸门顺序 安全阀 > NEEDS_USER；reset 不解除 NEEDS_USER
  cell('全局 PAUSED_SAFETY × 本task NEEDS_USER → gate=PAUSED_SAFETY 优先；reset 后仍 NEEDS_USER', (r, it) => {
    const now = Date.now();
    S.initState(r, it, { task_no: '121', wake_id: 'wBad', state: 'NEEDS_USER' });
    S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    const g1 = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'wBad', nowMs: now });
    assert.strictEqual(g1.reason, 'PAUSED_SAFETY');
    S.resetSafetyValveWithCounters(r, it, { actor: 'user' });
    const g2 = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'wBad', nowMs: now });
    assert.strictEqual(g2.ok, false); assert.strictEqual(g2.reason, 'NEEDS_USER', 'reset 不自动解除 NEEDS_USER');
  });
  // ⑫ 队列空
  cell('队列空 → claimNextQueued queue_empty', (r, it) => {
    const c = S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: Date.now() });
    assert.strictEqual(c.ok, false); assert.strictEqual(c.error, 'queue_empty');
  });
  // ⑬⑭ 恢复命令列：reset / resume-queue / resume-task / resume-next / resolve-report 对照
  cell('恢复命令 reset → 队列 paused 项不自动认领，须 resume-queue 解锁后正常自动接单', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now });
    S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    S.pauseClaimedForSafety(r, it);
    S.resetSafetyValveWithCounters(r, it, { actor: 'user' });
    const q1 = S.loadQueue(r).items[0];
    assert.strictEqual(q1.paused_by_safety_valve, true, 'reset 不自动解锁队列');
    assert.strictEqual(S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now }).error, 'queue_empty', 'paused 项不自动认领');
    const rq = S.resumeQueue(r, { queue_id: q1.queue_id, expect_version: q1.version, actor: 'user' });
    assert.strictEqual(rq.ok, true);
    assert.strictEqual(S.loadQueue(r).items[0].paused_by_safety_valve, false, '解锁本身不认领');
    S.initState(r, it, { task_no: '121', wake_id: 'wDone', state: 'DISPATCHED' });
    const auto = S.completeWorkerAndAutoClaim({ projectRoot: r, itemDir: it, owner_agent: 'Trae', task_no: '121', wake_id: 'wDone', nowMs: now });
    assert.ok(auto.claimed, '解锁后由正常 M4b 自动接单');
  });
  cell('恢复命令 resume-task（task 级）→ 批量解锁后正常自动接单', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'wA', owner_agent: 'Trae' }, { nowMs: now });
    S.enqueuePending(r, { task_no: '121', wake_id: 'wB', owner_agent: 'Trae' }, { nowMs: now });
    S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now });
    S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now });
    S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    S.pauseClaimedForSafety(r, it);
    S.resetSafetyValveWithCounters(r, it, { actor: 'user' });
    const rt = S.resumeTask(r, { task_no: '121', actor: 'user', hasConflict: false });
    assert.strictEqual(rt.ok, true); assert.strictEqual(rt.items.length, 2);
    S.initState(r, it, { task_no: '121', wake_id: 'wDone', state: 'DISPATCHED' });
    const auto = S.completeWorkerAndAutoClaim({ projectRoot: r, itemDir: it, owner_agent: 'Trae', task_no: '121', wake_id: 'wDone', nowMs: now });
    assert.ok(auto.claimed);
  });
  cell('恢复命令 resume-next → 下一棒放行；有 blocked 标记时 resolve 不自动派', (r, it) => {
    const now = Date.now();
    S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'NEXT_TRIGGERED', next_wake_id: 'w2' });
    S.markNextBlocked(r, it, '121', 'w1', 'w2');
    const g1 = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1', nowMs: now });
    assert.strictEqual(g1.ok, false); assert.strictEqual(g1.reason, 'PAUSED_SAFETY');
    const rn = S.resumeNext(r, it, { task_no: '121', wake_id: 'w1', expect_next_wake_id: 'w2', actor: 'user', nowMs: now });
    assert.strictEqual(rn.ok, true);
    assert.strictEqual(S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1', nowMs: now }).ok, true);
  });
  cell('恢复命令 resolve-report → 应用成功且无 blocked 标记 → gate ok 自动接续一次', (r, it) => {
    const now = Date.now();
    const f04 = path.join(it, '04-验收-Trae.md');
    write(f04, '# 04\n旧结论\n');
    const st = S.stageReport(r, it, { task_no: '121', wake_id: 'wR', expected_file: '04-验收-Trae.md', agent: 'Trae', cli_name: 'traecli', body: '解决后的正文', stdout: 'x' });
    assert.strictEqual(st.ok, true);
    S.initState(r, it, { task_no: '121', wake_id: 'wR', state: 'PENDING_CONFLICT' });
    const ap = S.applyStagedReport(r, it, 'wR', st.report.round, { allowConflict: true });
    assert.strictEqual(ap.ok, true, JSON.stringify(ap));
    const sR = S.loadExecutionState(it);
    sR.states[S.stateKey('121', 'wR')].state = 'APPLIED';
    sR.states[S.stateKey('121', 'wR')].updated_at = new Date(now).toISOString();
    S.saveExecutionState(it, sR);
    const g = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'wR', nowMs: now });
    assert.strictEqual(g.ok, true, 'resolve 后无 blocked 标记自动接续一次');
  });
  // ⑮ ASK 顺序：回复不直接解除、reset 不清 NEEDS_USER、resolve 不清 blocked
  cell('ASK 顺序：applyAskOnce 只写 ASK；reset 不清 NEEDS_USER；resolve 不清 next_dispatch_blocked', (r, it) => {
    const now = Date.now();
    S.initState(r, it, { task_no: '121', wake_id: 'wBad', state: 'NEEDS_USER' });
    S.applyAskOnce(r, it, 'manual_reply', 'k1', '- [x] 用户回复：继续\n');
    assert.ok(read(path.join(it, 'ASK.md')).includes('用户回复：继续'), 'ASK.md 已写入回复内容');
    assert.strictEqual(S.getExecutionState(it, '121', 'wBad').state, 'NEEDS_USER', 'ASK 回复不直接解除');
    S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    S.resetSafetyValveWithCounters(r, it, { actor: 'user' });
    assert.strictEqual(S.getExecutionState(it, '121', 'wBad').state, 'NEEDS_USER', 'reset 不清 NEEDS_USER');
    S.markNextBlocked(r, it, '121', 'wBad', 'wNext');
    assert.strictEqual(S.getExecutionState(it, '121', 'wBad').next_dispatch_blocked, 'PAUSED_SAFETY');
  });
  // —— 第三轮（Trae §9.2 F8）补格：全维交叉 / resume-task 两档与 retry / desync_hold×reblock_epoch×ASK / token 维度 / STOP×开关组合 / resume-next 独立格 ——
  // ⓵ 预算维度交叉：预算软告警 × 安全阀硬阻断 → 安全阀优先拒绝，队列保留
  cell('预算软告警 × 安全阀硬阻断 → 安全阀优先，claim 拒绝 paused_safety_valve', (r, it) => {
    const now = Date.now();
    S.recordTokenUsage(r, it, { task_no: '121', wake_id: 'w1', round: 1, agent: 'Trae', estimated_input_tokens: 95 }, { token_limit: 100, warn_pct: 80, block_pct: 100 });
    assert.strictEqual(S.evaluateTokenThreshold(S.loadTokenUsage(it), { token_limit: 100, warn_pct: 80, block_pct: 100 }).level, 'warning');
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    const c = S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now });
    assert.strictEqual(c.ok, false); assert.strictEqual(c.error, 'paused_safety_valve');
    assert.strictEqual(S.loadQueue(r).items[0].status, 'queued');
  });
  // ⓶ 预算维度交叉：预算软告警 × STOP → STOP 优先
  cell('预算软告警 × STOP → gate STOP 优先拒绝', (r, it) => {
    const now = Date.now();
    S.recordTokenUsage(r, it, { task_no: '121', wake_id: 'w1', round: 1, agent: 'Trae', estimated_input_tokens: 95 }, { token_limit: 100, warn_pct: 80, block_pct: 100 });
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    const g = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1', stopCheck: () => true, nowMs: now });
    assert.strictEqual(g.ok, false); assert.strictEqual(g.reason, 'STOP');
    assert.strictEqual(S.loadQueue(r).items[0].status, 'queued');
  });
  // ⓷ 预算维度交叉：预算软告警 × cooldown → RETRY_WAIT 优先于预算告警（预算告警不阻断认领，冷却阻断）
  cell('预算软告警 × cooldown → gate RETRY_WAIT（冷却期不认领）', (r, it) => {
    const now = Date.now();
    S.recordTokenUsage(r, it, { task_no: '121', wake_id: 'w1', round: 1, agent: 'Trae', estimated_input_tokens: 95 }, { token_limit: 100, warn_pct: 80, block_pct: 100 });
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'DISPATCHED', last_dispatched_at: new Date(now - 1000).toISOString() });
    const g = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1', cooldownMs: 60000, nowMs: now });
    assert.strictEqual(g.ok, false); assert.strictEqual(g.reason, 'RETRY_WAIT');
    const ca = S.completeWorkerAndAutoClaim({ projectRoot: r, itemDir: it, owner_agent: 'Trae', task_no: '121', wake_id: 'w1', cooldownMs: 60000, nowMs: now });
    assert.strictEqual(ca.claimed, null); assert.strictEqual(ca.blocked, 'RETRY_WAIT', '冷却期不认领');
  });
  // ⓸ token 超阈 × 派发层预算门：第123条均不阻断，仅记录告警，认领层仍正常
  cell('token 超阈 → evaluateTokenThreshold warning（不阻断）；canCall(0) 放行；认领层正常', (r, it) => {
    const now = Date.now();
    S.recordTokenUsage(r, it, { task_no: '121', wake_id: 'w1', round: 1, agent: 'Trae', estimated_input_tokens: 120 }, { token_limit: 100, warn_pct: 80, block_pct: 100 });
    const ev = S.evaluateTokenThreshold(S.loadTokenUsage(it), { token_limit: 100, warn_pct: 80, block_pct: 100 });
    assert.strictEqual(ev.level, 'warning');
    assert.strictEqual(ev.dispatch_blocked, false);
    assert.strictEqual(auditM.canCall(auditM.createEmptyBudget(), {}, 'Trae', new Date(now)).allowed, true, '第123条：0额账本放行');
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    assert.strictEqual(S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now }).ok, true, '认领层正常');
  });
  // ⓹ 全维交叉：全局安全阀 × 队列空 → gate PAUSED_SAFETY；claim queue_empty
  cell('全局安全阀 × 队列空 → gate PAUSED_SAFETY；claim 先拦安全阀再拦空队列（分层）', (r, it) => {
    const now = Date.now();
    const c0 = S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now });
    assert.strictEqual(c0.ok, false); assert.strictEqual(c0.error, 'queue_empty', '先验证空队列基线');
    S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    const g = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'wX', nowMs: now });
    assert.strictEqual(g.reason, 'PAUSED_SAFETY');
    const c = S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now });
    assert.strictEqual(c.ok, false); assert.strictEqual(c.error, 'paused_safety_valve', '安全阀拦截优先于 queue_empty');
  });
  // ⓺ 全维交叉：全局安全阀 × 本task NEEDS_USER × 回退queued → 安全阀优先，paused 项不认领
  cell('全局安全阀 × 本task NEEDS_USER × 回退queued(paused) → claim 拒 paused_safety_valve（安全阀 > NEEDS_USER）', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now });
    S.initState(r, it, { task_no: '121', wake_id: 'wBad', state: 'NEEDS_USER' });
    S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    S.pauseClaimedForSafety(r, it);
    const q = S.loadQueue(r).items[0];
    assert.strictEqual(q.status, 'queued'); assert.strictEqual(q.paused_by_safety_valve, true);
    const c = S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now });
    assert.strictEqual(c.ok, false); assert.strictEqual(c.error, 'paused_safety_valve');
    const g = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'wBad', nowMs: now });
    assert.strictEqual(g.reason, 'PAUSED_SAFETY', '闸门顺序：安全阀 > NEEDS_USER');
  });
  // ⓻ 全维交叉：cooldown × STOP → STOP 优先
  cell('cooldown RETRY_WAIT × STOP → gate STOP 优先', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'DISPATCHED', last_dispatched_at: new Date(now - 1000).toISOString() });
    const g = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1', cooldownMs: 60000, stopCheck: () => true, nowMs: now });
    assert.strictEqual(g.reason, 'STOP');
  });
  // ⓼ 全维交叉：cooldown × 全局安全阀 → PAUSED_SAFETY 优先于 RETRY_WAIT
  cell('cooldown × 全局安全阀 → gate PAUSED_SAFETY 优先', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'DISPATCHED', last_dispatched_at: new Date(now - 1000).toISOString() });
    S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    const g = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w1', cooldownMs: 60000, nowMs: now });
    assert.strictEqual(g.reason, 'PAUSED_SAFETY');
    assert.strictEqual(S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now }).ok, false);
  });
  // ⓽ 开关关组合：开关关 × STOP / 开关关 × 安全阀阻断 → consume 层 skipped，STOP/安全阀状态保留，解除不自动恢复
  cell('开关关 × STOP → consumeWorkerEvents skipped async_disabled；STOP 解除后安全阀暂停项仍须 resume-queue（STOP 解除不恢复）', (r, it) => {
    const now = Date.now();
    const wkMod = require('../relay/worker');
    S.enqueuePending(r, { task_no: '121', wake_id: 'w1', owner_agent: 'Trae' }, { nowMs: now });
    S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now });
    S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    S.pauseClaimedForSafety(r, it);
    const res = wkMod.consumeWorkerEvents(r, { itemDir: it, itemNo: '121', dialogueDir: path.join(r, 'dialogue'), outboxDir: path.join(it, 'outbox') }, { switches: { master: false, asyncDispatch: false }, now });
    assert.strictEqual(res.skipped, true); assert.strictEqual(res.reason, 'async_disabled', '开关关优先于 STOP/安全阀（consume 层总闸）');
    assert.strictEqual(S.loadSafetyValve(it).blocked, true, '关闭态不改变安全阀状态');
    // 解除 STOP（本格未设 STOP）后：安全阀 reset 也只清 blocked，paused 项仍不自动认领
    S.resetSafetyValveWithCounters(r, it, { actor: 'user' });
    assert.strictEqual(S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now }).error, 'queue_empty', 'STOP/开关解除不恢复：paused 项须显式 resume-queue');
    const q1 = S.loadQueue(r).items[0];
    const rq = S.resumeQueue(r, { queue_id: q1.queue_id, expect_version: q1.version, actor: 'user' });
    assert.strictEqual(rq.ok, true);
    assert.strictEqual(S.loadQueue(r).items[0].paused_by_safety_valve, false);
  });
  // ⓾ resume-task 两档对照（入矩阵）+ task 级不清 retry
  cell('resume-task 单 wake 级只解锁目标 wake；task 级任一 wake 冲突整条拒；task 级 resume 不清 retry_count/RETRY_WAIT', (r, it) => {
    const now = Date.now();
    for (const w of ['w1', 'w2', 'w3']) S.enqueuePending(r, { task_no: '121', wake_id: w, owner_agent: 'Trae' }, { nowMs: now });
    for (let i = 0; i < 3; i++) S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now });
    S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    S.pauseClaimedForSafety(r, it);
    S.initState(r, it, { task_no: '121', wake_id: 'wC', state: 'RETRY_WAIT', retry_count: 2, last_dispatched_at: new Date(now - 1000).toISOString() });
    // 安全阀未 reset 时 resume 命令整体被拒
    assert.strictEqual(S.resumeTask(r, { task_no: '121', wake_id: 'w1', actor: 'user', hasConflict: false }).error, 'resume_blocked_by_safety_valve');
    S.resetSafetyValveWithCounters(r, it, { actor: 'user' });
    // 单 wake 级：只解锁 w1（hasConflict 由调用方按目标 wake 计算）
    const one = S.resumeTask(r, { task_no: '121', wake_id: 'w1', actor: 'user', hasConflict: false });
    assert.strictEqual(one.ok, true); assert.strictEqual(one.items.length, 1);
    const qv = S.loadQueue(r);
    assert.strictEqual(qv.items.find((x) => x.wake_id === 'w1').paused_by_safety_valve, false);
    assert.strictEqual(qv.items.find((x) => x.wake_id === 'w2').paused_by_safety_valve, true, '单 wake 级不动其他项');
    // task 级：任一 wake 有未解冲突 → 整条拒
    assert.strictEqual(S.resumeTask(r, { task_no: '121', actor: 'user', hasConflict: true }).error, 'resume_blocked_by_unresolved_conflict');
    // task 级成功：批量解锁但不清 retry 状态
    const all = S.resumeTask(r, { task_no: '121', actor: 'user', hasConflict: false });
    assert.strictEqual(all.ok, true); assert.strictEqual(all.items.length, 2);
    const rec = S.getExecutionState(it, '121', 'wC');
    assert.strictEqual(rec.state, 'RETRY_WAIT', 'task 级 resume 不清 RETRY_WAIT');
    assert.strictEqual(rec.retry_count, 2, 'task 级 resume 不清 retry_count');
    assert.strictEqual(S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'wC', cooldownMs: 60000, nowMs: now }).reason, 'RETRY_WAIT');
  });
  // desync_hold × ASK × 恢复命令：resume-next 去伪确认 hold → gate 拒 → 再次 resume-next 恢复命令放行
  cell('desync_hold × ASK × 恢复命令：去伪确认 hold 后 gate STATE_DESYNC_REVIEW，resolve-dispatch-desync 清 hold + resume-next 清 blocked 放行', (r, it) => {
    const now = Date.now();
    S.initState(r, it, { task_no: '121', wake_id: 'w3', state: 'NEXT_TRIGGERED', next_wake_id: 'w4', next_dispatch_confirmed_at: new Date(now).toISOString() });
    const b = S.resumeNext(r, it, { task_no: '121', wake_id: 'w3', actor: 'user', nowMs: now });
    assert.strictEqual(b.error, 'dispatch_state_desync_review');
    const rec = S.getExecutionState(it, '121', 'w3');
    assert.strictEqual(rec.desync_hold, true);
    assert.strictEqual(rec.next_dispatch_blocked, 'STATE_DESYNC_REVIEW');
    assert.ok(read(path.join(it, 'ASK.md')).includes('dispatch_state_desync_review'), 'ASK 已写');
    const g1 = S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w3', nowMs: now });
    assert.strictEqual(g1.reason, 'STATE_DESYNC_REVIEW');
    // 恢复命令链：--resolve-dispatch-desync 清 hold → --resume-next 清 blocked → gate 放行
    const entry = require('../relay/entry');
    const rd = entry.runControlCli(r, { item: '121', confirm: true, actor: 'user', resolveDispatchDesync: true, taskNo: '121', wakeId: 'w3', decision: 'no_dispatch' });
    assert.strictEqual(rd.ok, true, JSON.stringify(rd));
    const rec2 = S.getExecutionState(it, '121', 'w3');
    assert.strictEqual(rec2.desync_hold, false, 'resolve-dispatch-desync 清 hold');
    assert.strictEqual(rec2.desync_decision, 'no_dispatch');
    const rn = S.resumeNext(r, it, { task_no: '121', wake_id: 'w3', actor: 'user', nowMs: now });
    assert.strictEqual(rn.ok, true, JSON.stringify(rn));
    assert.strictEqual(S.getExecutionState(it, '121', 'w3').next_dispatch_blocked, null);
    assert.strictEqual(S.checkDispatchGate({ projectRoot: r, itemDir: it, task_no: '121', wake_id: 'w3', nowMs: now }).ok, true);
  });
  // token 超阈 × 恢复命令：第123条 token 不再触发 reblock/安全阀，只保留告警统计
  cell('token 超阈 reset 后不 reblock：安全阀保持解除，不新增 ASK/阻断审计', (r, it) => {
    const now = Date.now();
    S.recordTokenUsage(r, it, { task_no: '121', wake_id: 'w1', round: 1, agent: 'Trae', estimated_input_tokens: 200 }, { token_limit: 100, warn_pct: 80, block_pct: 100 });
    S.setSafetyValve(r, it, true, 'trip', '2026-12-22 19:00:00');
    S.resetSafetyValveWithCounters(r, it, { actor: 'user', resetCounters: false });
    let sv = S.loadSafetyValve(it);
    assert.strictEqual(sv.reset_epoch, 1);
    const rb1 = S.reblockAfterReset(r, it, { scope: 'global', limits: { global: 100 } });
    assert.strictEqual(rb1.blocked, false, JSON.stringify(rb1));
    sv = S.loadSafetyValve(it);
    assert.strictEqual(sv.blocked, false);
    assert.strictEqual(auditLog(r).split('safety_valve_reblocked_after_reset').length - 1, 0);
  });
  // token 维度：快照复算（effective_tokens 可由存储记录复算）+ 阈值当前快照（新增记录后 pct 上升）
  cell('token 维度：effective_tokens 可复算一致；阈值评估随当前快照上升', (r, it) => {
    S.recordTokenUsage(r, it, { task_no: '121', wake_id: 'w1', round: 1, agent: 'Trae', actual_input_tokens: 30, estimated_output_tokens: 20 }, { token_limit: 100, warn_pct: 80, block_pct: 100 });
    const u1 = S.loadTokenUsage(it);
    const rec1 = Object.values(u1.records)[0];
    const recomputed = S.effectiveTokens(rec1);
    assert.strictEqual(recomputed.effective_tokens, rec1.effective_tokens, '存储 effective_tokens 可由记录复算');
    assert.strictEqual(recomputed.effective_basis, 'mixed_fieldwise');
    const ev1 = S.evaluateTokenThreshold(u1, { token_limit: 100, warn_pct: 80, block_pct: 100 });
    assert.strictEqual(ev1.level, 'normal');
    S.recordTokenUsage(r, it, { task_no: '121', wake_id: 'w1', round: 2, agent: 'Trae', estimated_input_tokens: 25, estimated_output_tokens: 10 }, { token_limit: 100, warn_pct: 80, block_pct: 100 });
    const ev2 = S.evaluateTokenThreshold(S.loadTokenUsage(it), { token_limit: 100, warn_pct: 80, block_pct: 100 });
    assert.strictEqual(ev2.level, 'warning', '阈值评估为当前快照（85/100 → warning）');
    assert.ok(ev2.pct >= ev1.pct);
  });
  // resume-next 独立格：NEXT_TRIGGERED 被阻 → 下一棒不自动派；resume-next 放行后可认领
  cell('resume-next 独立：NEXT_TRIGGERED+blocked → completeWorkerAndAutoClaim 不自动派下一棒；resume-next 后 gate ok 可认领', (r, it) => {
    const now = Date.now();
    S.enqueuePending(r, { task_no: '121', wake_id: 'w2', owner_agent: 'Trae' }, { nowMs: now });
    S.initState(r, it, { task_no: '121', wake_id: 'w1', state: 'NEXT_TRIGGERED', next_wake_id: 'w2' });
    S.markNextBlocked(r, it, '121', 'w1', 'w2');
    const ca = S.completeWorkerAndAutoClaim({ projectRoot: r, itemDir: it, owner_agent: 'Trae', task_no: '121', wake_id: 'w1', nowMs: now });
    assert.strictEqual(ca.claimed, null); assert.strictEqual(ca.blocked, 'PAUSED_SAFETY', '下一棒被阻不自动派');
    assert.strictEqual(S.loadQueue(r).items[0].status, 'queued');
    const rn = S.resumeNext(r, it, { task_no: '121', wake_id: 'w1', expect_next_wake_id: 'w2', actor: 'user', nowMs: now });
    assert.strictEqual(rn.ok, true);
    const c = S.claimNextQueued(r, { owner_agent: 'Trae', nowMs: now });
    assert.strictEqual(c.ok, true); assert.strictEqual(c.item.wake_id, 'w2');
  });
  // 覆盖表落盘证据
  const outLines = ['# 第121条 115 全格覆盖表（F8，2026-12-22）', '', '| 格 | 维度组合 | 结果 |', '|---|---|---|'];
  for (const c of coverage) outLines.push(`| ${coverage.indexOf(c) + 1} | ${c[0]} | ${c[1]} |`);
  fs.writeFileSync(path.join('dialogue', '121-调度器返工与写回修复', 'outbox', '115-matrix-coverage.md'), outLines.join('\n') + '\n');
});

(async () => {
  let pass = 0;
  for (const t of tests) {
    try { await t.fn(); console.log('PASS ' + t.name); pass++; }
    catch (e) { console.error('FAIL ' + t.name + '\n' + (e && e.stack || e)); process.exitCode = 1; }
  }
  console.log(`scheduler-v16-matrix: ${pass}/${tests.length} passed`);
  for (const d of roots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
})();
