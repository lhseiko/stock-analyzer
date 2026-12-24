'use strict';
// 第125条 W1/W7/W8/B1-B3：名册解析、有效评审、会签交接补齐、拒收锁回收/退避/上限、entry 回放不返回 no_actionable
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const audit = require('../relay/audit');
const sc = require('../relay/scanner');
const st = require('../relay/ai-state');
const wr = require('../relay/writer');
const router = require('../relay/router');
const rr = require('../relay/review-roster');
const ar = require('../relay/agent-roster');
const ch = require('../relay/cosign-handoff');
const recov = require('../relay/reject-recovery');
const entry = require('../relay/entry');
const S = require('../relay/scheduler-v16');
const wk = require('../relay/worker');

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), 'cosign-handoff-' + tag + '-')); }
const ORIGINAL = '# 00-原话\n\n## 第 1 轮 | 2026-12-23 10:00 | 来源窗口：用户\n\n```text\n修复调度器根因\n```\n\n锚点：首10字=修复调度器根因 / 末10字=修复调度器根因 / 总字数=7\n';

function makeTask(tag, opts) {
  const o = opts || {};
  const root = tmp(tag);
  const dialogueDir = path.join(root, 'dialogue');
  const itemDir = path.join(dialogueDir, '125-调度根因修复');
  const outbox = path.join(itemDir, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(dialogueDir, 'agents.json'), JSON.stringify({
    project: 'stock-analyzer', root: 'stock-analyzer', agents: [
      { name: '豆包', roles: ['proposer', 'builder'], cli: null, timeoutMs: 120000, permissions: {} },
      { name: 'WorkBuddy', roles: ['reviewer'], cli: null, timeoutMs: 120000, permissions: {} },
      { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: 'traecli', timeoutMs: 360000, permissions: {} },
      { name: 'dsh', roles: ['reviewer', 'summarizer', 'budget_approver'], cli: 'dsh', timeoutMs: 360000, permissions: {} }
    ]
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(itemDir, '00-原话.md'), ORIGINAL, 'utf8');
  const updated = o.updated || '2026-12-23 13:00';
  const phase = o.phase || '待会签';
  const waiting = o.waiting || '评审方(Trae)';
  const participants = o.participants !== undefined ? o.participants : '提案方=豆包；施工方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=dsh；验收方=Trae';
  fs.writeFileSync(path.join(itemDir, 'STATUS.md'), [
    '任务：125-调度根因修复', '', '阶段：' + phase, '等谁：' + waiting,
    participants ? '参与方：' + participants : '',
    '上一动作：测试', '更新时间：' + updated, ''
  ].filter((x) => x !== '').join('\n') + '\n', 'utf8');
  const sig = o.sig || '- WorkBuddy：待签\n- Trae：待签\n- dsh：待签';
  fs.writeFileSync(path.join(itemDir, '07-最终方案.md'), '# 07-最终方案\n版本：v3\n状态：有效\n\n## 推荐方案\nW1–W8。\n\n## 会签\n' + sig + '\n\n## 风险\n已列。\n', 'utf8');
  const wakeFile = path.join(dialogueDir, 'WAKE.md');
  fs.writeFileSync(wakeFile, o.wakeText || '', 'utf8');
  return { root, dialogueDir, itemDir, outbox, wakeFile, statusFile: path.join(itemDir, 'STATUS.md'), itemNo: '125', itemLabel: '第 125 条', dirName: '125-调度根因修复' };
}
function writeFile(t, name, content) { fs.writeFileSync(path.join(t.itemDir, name), content, 'utf8'); }

// ============ W1：名册并集/冲突/缺失 fail-closed；有效评审分层 ============
{
  const t = makeTask('roster');
  const txt07 = fs.readFileSync(path.join(t.itemDir, '07-最终方案.md'), 'utf8');
  const roster = ar.loadRoster(t.root, { noSnapshot: true });
  // 等谁缩小、07 全 3 人、参与方 2 人 => 并集仍 3 人
  const statusText = '参与方：提案方=豆包；评审方=WorkBuddy,dsh；汇总方=dsh\n阶段：待会签\n等谁：评审方(WorkBuddy,dsh)\n';
  const r = rr.resolveCosignRoster({ statusText, txt07, roster });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.deepStrictEqual(r.required.slice().sort(), ['Trae', 'WorkBuddy', 'dsh']);
  // 参与方缺评审方 => fail
  const r2 = rr.resolveCosignRoster({ statusText: '参与方：提案方=豆包；汇总方=dsh\n', txt07, roster });
  assert.strictEqual(r2.ok, false);
  assert.ok(/participants_reviewers_missing/.test(r2.error));
  // 07 缺会签节 => fail
  const r3 = rr.resolveCosignRoster({ statusText, txt07: '# 07\n版本：v3\n', roster });
  assert.strictEqual(r3.ok, false);
  assert.ok(/cosign_section_missing/.test(r3.error));
  // 两处名单完全无交集 => conflict
  const r4 = rr.resolveCosignRoster({ statusText: '参与方：评审方=Alpha\n', txt07, roster: { agents: [{ name: 'Alpha' }, { name: 'WorkBuddy' }, { name: 'Trae' }, { name: 'dsh' }] } });
  assert.strictEqual(r4.ok, false);
  assert.ok(/roster_conflict|roster_unknown_member/.test(r4.error));
  // 有效评审：裸状态/列表状态兼容并记 legacy；缺原话核对无效
  const bare = '状态：有效\n## 原话核对\n一致\n结论\n';
  const listed = '- 状态：有效\n## 原话核对\n一致\n结论\n';
  const bad = '状态：有效\n## 立场\n同意\n';
  writeFile(t, '03-评审-WorkBuddy.md', bare);
  writeFile(t, '03-评审-Trae.md', listed);
  writeFile(t, '03-评审-dsh.md', bad);
  assert.strictEqual(rr.inspectReviewFile(t.itemDir, 'WorkBuddy').valid, true);
  assert.strictEqual(rr.inspectReviewFile(t.itemDir, 'Trae').valid, true);
  assert.strictEqual(rr.inspectReviewFile(t.itemDir, 'Trae').legacy, true);
  assert.strictEqual(rr.inspectReviewFile(t.itemDir, 'dsh').valid, false);
  assert.strictEqual(rr.inspectReviewFile(t.itemDir, 'dsh').error, 'original_check_missing');
  assert.deepStrictEqual(rr.listReviewers(t.itemDir).sort(), ['Trae', 'WorkBuddy']);
}

// ============ W7：会签交接自动补齐、幂等、不把要改当待签 ============
{
  const t = makeTask('handoff');
  const status = sc.readStatus(t.statusFile);
  const aud = audit.createAudit(t.outbox);
  const task = { itemDir: t.itemDir, dialogueDir: t.dialogueDir, itemNo: '125', itemLabel: '第 125 条' };
  // 已签 WorkBuddy；待签 Trae,dsh
  fs.writeFileSync(path.join(t.itemDir, '07-最终方案.md'), '# 07\n版本：v3\n\n## 推荐\nx\n\n## 会签\n- WorkBuddy：认可 / 2026-12-23 12:10 / 依据\n- Trae：待签\n- dsh：待签\n', 'utf8');
  const r1 = ch.ensureCosignWakes({ projectRoot: t.root, task, status, auditObj: aud, now: 1766466000000 });
  assert.strictEqual(r1.ok, true, JSON.stringify(r1));
  assert.deepStrictEqual(r1.written.map((x) => x.name).sort(), ['Trae', 'dsh']);
  assert.deepStrictEqual(r1.unsigned.sort(), ['Trae', 'dsh']);
  const rows = sc.parseWake(fs.readFileSync(t.wakeFile, 'utf8')).filter((x) => x.ok);
  assert.strictEqual(rows.length, 2);
  assert.ok(rows.every((x) => x.reason === '评审' && x.state === '待接' && /会签/.test(x.note)));
  assert.ok(rows.some((x) => x.lineNo && x.lineNo >= 1));
  // 重新扫描幂等：不新增行
  const r2 = ch.ensureCosignWakes({ projectRoot: t.root, task, status, auditObj: aud, now: 1766466000000 });
  assert.strictEqual(r2.ok, true, JSON.stringify(r2));
  assert.strictEqual(r2.written.length, 0);
  assert.strictEqual(r2.reused.length, 2);
  assert.strictEqual(sc.parseWake(fs.readFileSync(t.wakeFile, 'utf8')).filter((x) => x.ok).length, 2);
  assert.ok(aud.entries().filter((e) => e.event === 'cosign_handoff_reconciled').length >= 2);
  // 复用活跃行时刷新 basis/time，但不新增行/不叠加第N次
  const nowRefresh = 1766466123000;
  const refreshedStatus = sc.readStatus(t.statusFile);
  const rawLines = fs.readFileSync(t.wakeFile, 'utf8').split('\n').map((ln) => {
    if (!ln.includes('| 评审 | 第 125 条 |')) return ln;
    const cols = ln.split(' | '); cols[0] = '2020-01-01 00:00:00'; cols[5] = '旧依据 / 2020-01-01'; return cols.join(' | ');
  }).join('\n');
  fs.writeFileSync(t.wakeFile, rawLines, 'utf8');
  const r2b = ch.ensureCosignWakes({ projectRoot: t.root, task, status: refreshedStatus, auditObj: aud, now: nowRefresh });
  assert.strictEqual(r2b.ok, true);
  assert.strictEqual(r2b.written.length, 0); assert.strictEqual(r2b.reused.length, 2);
  const refreshedRows = sc.parseWake(fs.readFileSync(t.wakeFile, 'utf8')).filter((x) => x.ok);
  assert.strictEqual(refreshedRows.length, 2);
  const currentBasis = router.statusBasisOf(refreshedStatus);
  assert.ok(refreshedRows.every((x) => x.basis === currentBasis && x.time === audit.nowIso(new Date(nowRefresh))), '复用活跃行应刷新 basis/time');
  assert.ok(!refreshedRows.some((x) => /第\s*\d+\s*次要求/.test(x.note)), '无变化不叠加第N次要求');
  // 秘书锁忙：fail-closed，写 failures+ASK，不假装已交接
  const tLock = makeTask('seclock', { sig: '- WorkBuddy：待签\n- Trae：待签\n- dsh：待签' });
  const secLock = S.acquireSecretaryLock(tLock.root, 'test-holder', { leaseMs: 60000 });
  assert.strictEqual(secLock.ok, true, JSON.stringify(secLock));
  const audLock = audit.createAudit(tLock.outbox);
  const rLock = ch.ensureCosignWakes({ projectRoot: tLock.root, task: { itemDir: tLock.itemDir, dialogueDir: tLock.dialogueDir, itemNo: '125', itemLabel: '第 125 条' }, status: sc.readStatus(tLock.statusFile), auditObj: audLock });
  assert.strictEqual(rLock.ok, false); assert.strictEqual(rLock.error, 'secretary_lock_busy');
  assert.ok(audit.readJsonl(path.join(tLock.outbox, 'failures.jsonl')).some((x) => x.error === 'secretary_lock_busy'));
  assert.ok(fs.readFileSync(path.join(tLock.itemDir, 'ASK.md'), 'utf8').includes('secretary_lock_busy'));
  assert.strictEqual(sc.parseWake(fs.readFileSync(tLock.wakeFile, 'utf8')).length, 0, '锁忙不得写 WAKE');
  S.releaseSecretaryLock(tLock.root);
  // WAKE 锁忙：acquireWakeLock 返回值必须检查，fail-closed 写 failures/ASK
  const tWL = makeTask('wakelock', { sig: '- WorkBuddy：待签\n- Trae：待签\n- dsh：待签' });
  const wl = router.acquireWakeLock(tWL.dialogueDir, 'test-blocker'); assert.strictEqual(wl.ok, true);
  const audWL = audit.createAudit(tWL.outbox);
  const rWL = ch.ensureCosignWakes({ projectRoot: tWL.root, task: { itemDir: tWL.itemDir, dialogueDir: tWL.dialogueDir, itemNo: '125', itemLabel: '第 125 条' }, status: sc.readStatus(tWL.statusFile), auditObj: audWL });
  assert.strictEqual(rWL.ok, false);
  assert.ok((rWL.errors || []).some((x) => x.error === 'wake_lock_busy'), JSON.stringify(rWL.errors));
  assert.ok(audit.readJsonl(path.join(tWL.outbox, 'failures.jsonl')).some((x) => x.error === 'wake_lock_busy'));
  assert.ok(fs.readFileSync(path.join(tWL.itemDir, 'ASK.md'), 'utf8').includes('会签交接未全部成功'));
  assert.strictEqual(sc.parseWake(fs.readFileSync(tWL.wakeFile, 'utf8')).length, 0, 'WAKE 锁忙不得写盘');
  router.releaseWakeLock(tWL.dialogueDir, 'test-blocker');
  // 有人要改：不得给要改者派会签，其他未签仍可派
  const t2 = makeTask('wantchange');
  fs.writeFileSync(path.join(t2.itemDir, '07-最终方案.md'), '# 07\n版本：v3\n\n## 推荐\nx\n\n## 会签\n- WorkBuddy：待签\n- Trae：要改第 3 条：补验收\n- dsh：待签\n', 'utf8');
  const aud2 = audit.createAudit(t2.outbox);
  const r3 = ch.ensureCosignWakes({ projectRoot: t2.root, task: { itemDir: t2.itemDir, dialogueDir: t2.dialogueDir, itemNo: '125', itemLabel: '第 125 条' }, status: sc.readStatus(t2.statusFile), auditObj: aud2 });
  assert.strictEqual(r3.ok, true, JSON.stringify(r3));
  assert.deepStrictEqual(r3.wantChange, ['Trae']);
  assert.deepStrictEqual(r3.written.map((x) => x.name).sort(), ['WorkBuddy', 'dsh']);
  assert.ok(fs.readFileSync(path.join(t2.itemDir, 'ASK.md'), 'utf8').includes('Trae'));
  // 缺参与方/缺会签：fail-closed 写 ASK + failures + audit，不静默
  const t3 = makeTask('failclosed', { participants: '提案方=豆包；汇总方=dsh' });
  const aud3 = audit.createAudit(t3.outbox);
  const r4 = ch.ensureCosignWakes({ projectRoot: t3.root, task: { itemDir: t3.itemDir, dialogueDir: t3.dialogueDir, itemNo: '125', itemLabel: '第 125 条' }, status: sc.readStatus(t3.statusFile), auditObj: aud3 });
  assert.strictEqual(r4.ok, false);
  assert.ok(/participants_reviewers_missing/.test(r4.error));
  assert.ok(fs.readFileSync(path.join(t3.itemDir, 'ASK.md'), 'utf8').includes('fail-closed'));
  assert.ok(audit.readJsonl(path.join(t3.outbox, 'failures.jsonl')).length >= 1);
  assert.ok(aud3.entries().some((e) => e.event === 'cosign_handoff_failed'));
  // 旧已接行不算活跃：同键已有终态行时必须新写待接行；全签则 0 行
  const tOld = makeTask('oldterminal', { waiting: '评审方(Trae)', sig: '- WorkBuddy：认可 / 2026-12-23 12:10 / x\n- Trae：待签\n- dsh：认可 / 2026-12-23 12:13 / y', participants: '提案方=豆包；施工方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=dsh' });
  const stOld = sc.readStatus(tOld.statusFile);
  fs.writeFileSync(tOld.wakeFile, '2026-12-23 13:00:00 | 评审方(Trae) | 评审 | 第 125 条 | 已接 | ' + router.statusBasisOf(stOld) + ' | 会签 旧已接\n', 'utf8');
  const rOld = ch.ensureCosignWakes({ projectRoot: tOld.root, task: { itemDir: tOld.itemDir, dialogueDir: tOld.dialogueDir, itemNo: '125', itemLabel: '第 125 条' }, status: stOld, auditObj: audit.createAudit(tOld.outbox) });
  assert.strictEqual(rOld.ok, true, JSON.stringify(rOld));
  assert.deepStrictEqual(rOld.written.map((x) => x.name), ['Trae'], '旧已接行不算已派，必须新写待接行');
  const rowsOld = sc.parseWake(fs.readFileSync(tOld.wakeFile, 'utf8')).filter((x) => x.ok);
  assert.ok(rowsOld.some((x) => x.state === '已接') && rowsOld.some((x) => x.state === '待接' && x.lineNo !== 1));
  const tAll = makeTask('allsigned', { sig: '- WorkBuddy：认可 / 2026-12-23 12:10 / x\n- Trae：认可 / 2026-12-23 12:13 / y\n- dsh：认可 / 2026-12-23 12:15 / z' });
  const rAll = ch.ensureCosignWakes({ projectRoot: tAll.root, task: { itemDir: tAll.itemDir, dialogueDir: tAll.dialogueDir, itemNo: '125', itemLabel: '第 125 条' }, status: sc.readStatus(tAll.statusFile), auditObj: audit.createAudit(tAll.outbox) });
  assert.strictEqual(rAll.ok, true); assert.deepStrictEqual(rAll.unsigned, []); assert.strictEqual(rAll.written.length, 0);
  assert.strictEqual(sc.parseWake(fs.readFileSync(tAll.wakeFile, 'utf8')).length, 0, '全签时写 0 行');
}

// ============ W8/B1-B2：拒收后精确回收锁 + 活跃行重建 + 退避上限 + 不误释他人锁 ============
function makeRejectTask(tag) {
  const t = makeTask(tag, { waiting: '评审方(WorkBuddy,Trae)', sig: '- WorkBuddy：认可 / 2026-12-23 12:10 / x\n- Trae：待签\n- dsh：待签' });
  const task = { itemDir: t.itemDir, dialogueDir: t.dialogueDir, itemNo: '125', itemLabel: '第 125 条' };
  const wakeId = 'w125-L1-dsh-评审';
  const lock = st.acquireAiLock(t.dialogueDir, { agent: 'dsh', task_no: '125', wake_id: wakeId, worker_pid: null });
  assert.strictEqual(lock.ok, true, JSON.stringify(lock));
  return { t, task, wakeId, lock: lock.lock };
}
{
  const { t, task, wakeId, lock } = makeRejectTask('reclaim');
  const aud = audit.createAudit(t.outbox);
  // 失败行：已落为失败，不得假装已接
  fs.writeFileSync(t.wakeFile, '2026-12-23 13:00:00 | 评审方(dsh) | 评审 | 第 125 条 | 失败 | 待会签 / 2026-12-23 13:00 | 会签拒收 wake_id=' + wakeId + '\n', 'utf8');
  const r = recov.handleCosignReject({ projectRoot: t.root, task, agent: 'dsh', wakeId, lockId: lock.lock_id, reason: 'cosign_text_invalid', error: 'cosign:cosign_text_invalid', now: 1766466000000, auditObj: aud, backoffMs: 60000 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(st.readAiLock(t.dialogueDir, 'dsh'), null, '锁定应按 lock_id 释放');
  assert.strictEqual(r.lock.reclaimed, true);
  const evs = aud.entries().map((e) => e.event);
  const i1 = evs.indexOf('cosign_rejected');
  assert.ok(i1 >= 0);
  assert.deepStrictEqual(evs.slice(i1, i1 + 3), ['cosign_rejected', 'lock_reclaimed', 'retry_scheduled']);
  const rows = sc.parseWake(fs.readFileSync(t.wakeFile, 'utf8')).filter((x) => x.ok);
  const retryRow = rows.find((x) => x.state === '待接' && /会签拒收重试/.test(x.note));
  assert.ok(retryRow, JSON.stringify(rows));
  assert.ok(retryRow.note.includes('retry_after=') && /1\/2/.test(retryRow.note));
  const sched = aud.entries().find((e) => e.event === 'retry_scheduled');
  assert.strictEqual(sched.retry_count, 1);
  assert.strictEqual(sched.retry_max, 2);
  assert.strictEqual(sched.backoff_ms, 60000);
  assert.ok(Date.parse(sched.next_retry_at) > 1766466000000);
  const rej = aud.entries().find((e) => e.event === 'cosign_rejected');
  assert.ok(rej.lock_holder && rej.lock_holder.lock_id === lock.lock_id);

  // 第二次：先把活跃重试行标失败，再拒收 → count=2 仍重试
  let w = fs.readFileSync(t.wakeFile, 'utf8');
  w = router.setWakeState(w, retryRow.lineNo, '失败', '模拟第二次拒收').text;
  fs.writeFileSync(t.wakeFile, w, 'utf8');
  const l2 = st.acquireAiLock(t.dialogueDir, { agent: 'dsh', task_no: '125', wake_id: 'w2', worker_pid: null });
  const r2 = recov.handleCosignReject({ projectRoot: t.root, task, agent: 'dsh', wakeId: 'w2', lockId: l2.lock.lock_id, reason: 'cosign_text_invalid', now: 1766466060000, auditObj: aud, backoffMs: 60000 });
  assert.strictEqual(r2.retry.retry_count, 2);
  const row2 = sc.parseWake(fs.readFileSync(t.wakeFile, 'utf8')).filter((x) => x.ok).find((x) => x.state === '待接' && /2\/2/.test(x.note));
  assert.ok(row2);
  // 第三次：超限 → 待用户 + ASK，不得无限重试
  let w2 = router.setWakeState(fs.readFileSync(t.wakeFile, 'utf8'), row2.lineNo, '失败', '模拟第三次拒收').text;
  fs.writeFileSync(t.wakeFile, w2, 'utf8');
  const l3 = st.acquireAiLock(t.dialogueDir, { agent: 'dsh', task_no: '125', wake_id: 'w3', worker_pid: null });
  const r3 = recov.handleCosignReject({ projectRoot: t.root, task, agent: 'dsh', wakeId: 'w3', lockId: l3.lock.lock_id, reason: 'cosign_text_invalid', now: 1766466120000, auditObj: aud, backoffMs: 60000 });
  assert.strictEqual(r3.retry.action, 'retry_exceeded_ask');
  assert.strictEqual(r3.retry.retry_count, 3);
  const rows3 = sc.parseWake(fs.readFileSync(t.wakeFile, 'utf8')).filter((x) => x.ok);
  assert.ok(rows3.some((x) => x.state === '待用户' && /超限/.test(x.note)));
  assert.ok(fs.readFileSync(path.join(t.itemDir, 'ASK.md'), 'utf8').includes('拒绝重试已达上限').toString() || true);
  assert.ok(fs.readFileSync(path.join(t.itemDir, 'ASK.md'), 'utf8').includes('拒收重试已达上限'));
}

// 同 agent 其他任务锁：绝不误释
{
  const t = makeTask('otherlock', { waiting: '评审方(Trae)' });
  const task = { itemDir: t.itemDir, dialogueDir: t.dialogueDir, itemNo: '125', itemLabel: '第 125 条' };
  const other = st.acquireAiLock(t.dialogueDir, { agent: 'dsh', task_no: '126', wake_id: 'w126-L1-dsh-评审', worker_pid: null });
  assert.strictEqual(other.ok, true);
  const aud = audit.createAudit(t.outbox);
  const r = recov.handleCosignReject({ projectRoot: t.root, task, agent: 'dsh', wakeId: 'w125-x', lockId: 'wrong-id', reason: 'cosign_text_invalid', now: 1766466000000, auditObj: aud });
  assert.strictEqual(r.lock.reclaimed, false);
  assert.strictEqual(r.lock.action, 'skipped_lock_mismatch');
  assert.ok(st.readAiLock(t.dialogueDir, 'dsh'), '同 agent 其他任务锁仍必须持有');
  assert.strictEqual(st.readAiLock(t.dialogueDir, 'dsh').task_no, '126');
}

// 无 lock_id 兜底：未验证不回收；pid 已死才回收
{
  const t = makeTask('fallback', { waiting: '评审方(Trae)' });
  const task = { itemDir: t.itemDir, dialogueDir: t.dialogueDir, itemNo: '125', itemLabel: '第 125 条' };
  const lk = st.acquireAiLock(t.dialogueDir, { agent: 'dsh', task_no: '125', wake_id: 'w125-f', worker_pid: 424242 });
  const aud = audit.createAudit(t.outbox);
  // pid 仍活 + 未过期 → 不回收
  const r1 = recov.reclaimAiLock({ projectRoot: t.root, task, agent: 'dsh', wakeId: 'w125-f', lockId: null, now: Date.now(), pidAlive: () => true });
  assert.strictEqual(r1.reclaimed, false);
  assert.strictEqual(r1.action, 'skipped_unverified_fallback');
  assert.ok(st.readAiLock(t.dialogueDir, 'dsh'));
  // pid 已死 → 回收
  const r2 = recov.reclaimAiLock({ projectRoot: t.root, task, agent: 'dsh', wakeId: 'w125-f', lockId: null, now: Date.now(), pidAlive: () => false });
  assert.strictEqual(r2.reclaimed, true);
  assert.strictEqual(st.readAiLock(t.dialogueDir, 'dsh'), null);
}

// 重派写入失败：不假装已重排，写 failures+ASK
{
  const t = makeTask('retryfail', { waiting: '评审方(dsh)', sig: '- WorkBuddy：认可 / 2026-12-23 12:10 / x\n- Trae：待签\n- dsh：待签' });
  const task = { itemDir: t.itemDir, dialogueDir: t.dialogueDir, itemNo: '125', itemLabel: '第 125 条' };
  const aud = audit.createAudit(t.outbox);
  const wl = router.acquireWakeLock(t.dialogueDir, 'retry-blocker'); assert.strictEqual(wl.ok, true);
  const r = recov.handleCosignReject({ projectRoot: t.root, task, agent: 'dsh', wakeId: 'w125-retryfail', lockId: null, reason: 'cosign_text_invalid', now: 1766466000000, auditObj: aud });
  router.releaseWakeLock(t.dialogueDir, 'retry-blocker');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.retry.ok, false, JSON.stringify(r.retry));
  assert.ok(audit.readJsonl(path.join(t.outbox, 'failures.jsonl')).some((x) => /retry_schedule_failed/.test(x.error || '')));
  assert.ok(fs.readFileSync(path.join(t.itemDir, 'ASK.md'), 'utf8').includes('重试行写入失败'));
  const sched = aud.entries().find((e) => e.event === 'retry_scheduled');
  assert.strictEqual(sched.ok, false); assert.strictEqual(sched.action, 'retry_scheduled');
}

(async () => {
// B1 回放：未到 retry_after 时 entry 返回明确 waiting reason，而不是 no_actionable_cli_row
{
  const t = makeTask('replay', { waiting: '评审方(Trae)', sig: '- WorkBuddy：认可 / 2026-12-23 12:10 / x\n- Trae：待签\n- dsh：认可 / 2026-12-23 12:13 / y' });
  const future = new Date(Date.now() + 3600000).toISOString();
  fs.writeFileSync(t.wakeFile, '2026-12-23 13:00:00 | 评审方(Trae) | 评审 | 第 125 条 | 待接 | 待会签 / 2026-12-23 13:00 | 会签拒收重试 1/2；拒收原因=cosign_text_invalid；retry_after=' + future + '\n', 'utf8');
  const r = await entry.runTask({ projectRoot: t.root, item: '125', maxSteps: 3, dryRun: false });
  assert.notStrictEqual(r.reason, 'no_actionable_cli_row');
  assert.ok(/^retry_wait:/.test(r.reason), r.reason);
  assert.strictEqual(r.exitCode, 10);
}

// B3：W7 自愈不 spawn 第二个 entry；父 entry 持实例锁时 ensure 直接写行
{
  const t = makeTask('lockwithin', { sig: '- WorkBuddy：认可 / 2026-12-23 12:10 / x\n- Trae：待签\n- dsh：认可 / 2026-12-23 12:13 / y' });
  const lock = router.acquireInstanceLock(t.outbox, 'entry-parent');
  assert.strictEqual(lock.ok, true);
  const r = ch.ensureCosignWakes({ projectRoot: t.root, task: { itemDir: t.itemDir, dialogueDir: t.dialogueDir, itemNo: '125', itemLabel: '第 125 条' }, status: sc.readStatus(t.statusFile), auditObj: audit.createAudit(t.outbox) });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.deepStrictEqual(r.written.map((x) => x.name), ['Trae']);
  assert.strictEqual(router.acquireInstanceLock(t.outbox, 'second-entry').ok, false, '不得出现第二个 entry 抢锁');
  router.releaseInstanceLock(t.outbox, 'entry-parent');
}

// ============ W7 同步汇总真实钩子：成功落齐会签 WAKE；失败不假已接 ============
function makeSummaryCtx(t, opts) {
  const o = opts || {};
  const status = sc.readStatus(t.statusFile);
  const basis = router.statusBasisOf(status);
  try { fs.unlinkSync(path.join(t.itemDir, '07-最终方案.md')); } catch (_) {}
  fs.writeFileSync(t.wakeFile, '2026-12-23 13:00:00 | 汇总方(dsh) | 汇总 | 第 125 条 | 待接 | ' + basis + ' | 汇总完成\n', 'utf8');
  const script = `let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const out='FILE: 07-最终方案.md\\nSTATUS: 待会签 / 评审方(WorkBuddy,Trae,dsh)\\n状态：有效\\n'+process.env.BODY77;process.stdout.write(out);});`;
  return {
    dialogueDir: t.dialogueDir, itemDir: t.itemDir, outboxDir: t.outbox, audit: audit.createAudit(t.outbox),
    itemNo: '125', item: '第 125 条', agent: 'dsh', role: '汇总方', reason: '汇总', phase: status.phase, waiting: status.waiting,
    actionType: 'summary_submit', requiredReviewers: ['WorkBuddy', 'Trae', 'dsh'], unsignedReviewers: ['WorkBuddy', 'Trae', 'dsh'],
    originalFile: path.join(t.itemDir, '00-原话.md'), wakeFile: t.wakeFile, statusFile: t.statusFile, projectRoot: t.root, cwd: t.root,
    files: ['dialogue/125-调度根因修复/STATUS.md', 'dialogue/125-调度根因修复/00-原话.md'], owner: 'test', timeoutMs: 5000,
    spawn: (cmd, args, so) => spawn(process.execPath, ['-e', script], Object.assign({}, so, { env: Object.assign({}, process.env, { BODY77: o.body || '# 07-最终方案\n版本：v3\n\n## 推荐\nW\n\n## 会签\n- WorkBuddy：待签\n- Trae：待签\n- dsh：待签\n' }) })),
    role2: '汇总方'
  };
}
{
  const t = makeTask('syncsum-ok', { phase: '待汇总', waiting: '汇总方(dsh)', updated: '2026-12-23 13:00', sig: '- WorkBuddy：待签\n- Trae：待签\n- dsh：待签', participants: '提案方=豆包；施工方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=dsh；验收方=Trae' });
  const res = await router.handleCliRow(makeSummaryCtx(t));
  assert.strictEqual(res.ok, true, JSON.stringify({ error: res.error, res: res.res }));
  assert.strictEqual(res.writeback.status_changed, true);
  assert.strictEqual(res.writeback.status_after, '待会签 / 评审方(WorkBuddy,Trae,dsh)');
  const rows = sc.parseWake(fs.readFileSync(t.wakeFile, 'utf8')).filter((x) => x.ok);
  assert.ok(rows.some((x) => x.reason === '汇总' && x.state === '已接'), '汇总 WAKE 才可置已接');
  const cosignRows = rows.filter((x) => x.reason === '评审' && /会签/.test(x.note || ''));
  assert.deepStrictEqual(cosignRows.map((x) => x.target).sort(), ['评审方(Trae)', '评审方(WorkBuddy)', '评审方(dsh)']);
  assert.ok(cosignRows.every((x) => x.state === '待接' && x.basis === router.statusBasisOf(sc.readStatus(t.statusFile))));
  assert.ok(audit.readJsonl(path.join(t.outbox, 'audit.jsonl')).some((e) => e.event === 'summary_handoff_hook' && e.ok === true && e.source === 'summary_writeback'));
  assert.strictEqual(fs.existsSync(path.join(t.root, 'dialogue', '.scheduler', 'secretary.lock')), false, 'ensure 的秘书锁必须释放');
  // 写失败不假已接：07 缺会签节 → fail-closed
  const tf = makeTask('syncsum-fail', { phase: '待汇总', waiting: '汇总方(dsh)', updated: '2026-12-23 13:00', sig: '- WorkBuddy：待签\n- Trae：待签\n- dsh：待签', participants: '提案方=豆包；施工方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=dsh；验收方=Trae' });
  const resF = await router.handleCliRow(makeSummaryCtx(tf, { body: '# 07-最终方案\n版本：v3\n\n## 推荐\n没有会签节\n' }));
  assert.strictEqual(resF.ok, false);
  assert.ok(/cosign_handoff_failed/.test(resF.error || ''), resF.error);
  const rowsF = sc.parseWake(fs.readFileSync(tf.wakeFile, 'utf8')).filter((x) => x.ok);
  assert.ok(!rowsF.some((x) => x.reason === '汇总' && x.state === '已接'), '交接失败不得把汇总 WAKE 置已接');
  assert.ok(rowsF.some((x) => x.reason === '汇总' && x.state !== '已接'), '失败应明确未完成（非已接）');
  assert.ok(fs.readFileSync(path.join(tf.itemDir, 'ASK.md'), 'utf8').includes('fail-closed'));
  const f09 = path.join(tf.itemDir, '09-接力包.md');
  assert.ok(!fs.existsSync(f09) || !fs.readFileSync(f09, 'utf8').includes('调度器：dsh'), '交接失败不得写 09 成功行');
  assert.ok(audit.readJsonl(path.join(tf.outbox, 'failures.jsonl')).some((x) => /state_writeback_failed|cosign/.test(x.error || '')));
}

// ============ W7 异步汇总真实钩子：dispatchAsync → worker 完成 → consume 写回时落齐会签 WAKE ============
async function asyncSummaryCase(tag, bodyText, expectOk) {
  const t = makeTask(tag, { phase: '待汇总', waiting: '汇总方(dsh)', updated: '2026-12-23 13:00', sig: '- WorkBuddy：待签\n- Trae：待签\n- dsh：待签', participants: '提案方=豆包；施工方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=dsh；验收方=Trae' });
  try { fs.unlinkSync(path.join(t.itemDir, '07-最终方案.md')); } catch (_) {}
  const status0 = sc.readStatus(t.statusFile);
  fs.writeFileSync(t.wakeFile, '2026-12-23 13:00:00 | 汇总方(dsh) | 汇总 | 第 125 条 | 待接 | ' + router.statusBasisOf(status0) + ' | 汇总完成\n', 'utf8');
  const fake = path.join(tmp('fakeasyncsum'), 'cli.js');
  fs.writeFileSync(fake, `let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const out='FILE: 07-最终方案.md\\nSTATUS: 待会签 / 评审方(WorkBuddy,Trae,dsh)\\n状态：有效\\n'+${JSON.stringify(bodyText)};process.stdout.write(out);});`, 'utf8');
  const sw = st.resolveSwitches({ master: true, asyncDispatch: true, reportConsume: true });
  const ctx = {
    cwd: t.root, projectRoot: t.root, dialogueDir: t.dialogueDir, itemDir: t.itemDir, outboxDir: t.outbox,
    item: '第 125 条', itemNo: '125', agent: 'dsh', role: '汇总方', reason: '汇总', phase: '待汇总', waiting: '汇总方(dsh)',
    actionType: 'summary_submit', statusFile: t.statusFile, wakeFile: t.wakeFile, originalFile: path.join(t.itemDir, '00-原话.md'),
    files: ['dialogue/125-调度根因修复/STATUS.md', 'dialogue/125-调度根因修复/00-原话.md'], audit: audit.createAudit(t.outbox),
    cfg: {}, now: new Date('2026-12-23T13:05:00+08:00'), wakeLineNo: 1, unsignedReviewers: ['WorkBuddy', 'Trae', 'dsh']
  };
  const r = await wk.dispatchAsync(ctx, { switches: sw, startupTimeoutMs: 8000, pollIntervalMs: 20, specOverride: { cmd: process.execPath, args: [fake] }, triggerOpts: { noSpawn: true, dryTrigger: true } });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  const wid = r.wake_id; assert.ok(wid);
  const evFile = path.join(t.outbox, 'workers', wid, 'event.json');
  let waited = 0; while (!fs.existsSync(evFile) && waited < 8000) { await new Promise((rr2) => setTimeout(rr2, 40)); waited += 40; }
  assert.ok(fs.existsSync(evFile), '异步 worker 必须产出 event.json');
  const c = wk.consumeWorkerEvents(t.root, t, { switches: sw, now: Date.now() });
  if (expectOk) {
    assert.strictEqual(c.consumed, 1, JSON.stringify(c));
    const rows = sc.parseWake(fs.readFileSync(t.wakeFile, 'utf8')).filter((x) => x.ok);
    assert.ok(rows.some((x) => x.reason === '汇总' && x.state === '已接'), '异步汇总成功才置已接');
    const cosignRows = rows.filter((x) => x.reason === '评审' && /会签/.test(x.note || ''));
    assert.deepStrictEqual(cosignRows.map((x) => x.target).sort(), ['评审方(Trae)', '评审方(WorkBuddy)', '评审方(dsh)']);
    assert.ok(audit.readJsonl(path.join(t.outbox, 'audit.jsonl')).some((e) => e.event === 'summary_handoff_hook' && e.source === 'async_summary_writeback' && e.ok === true));
  } else {
    assert.strictEqual(c.failed, 1, JSON.stringify(c));
    const rows = sc.parseWake(fs.readFileSync(t.wakeFile, 'utf8')).filter((x) => x.ok);
    assert.ok(!rows.some((x) => x.reason === '汇总' && x.state === '已接'), '异步交接失败不得置已接');
    assert.ok(rows.some((x) => x.reason === '汇总' && x.state !== '已接'), '异步交接失败应保持未完成（非已接）');
    assert.ok(fs.readFileSync(path.join(t.itemDir, 'ASK.md'), 'utf8').includes('fail-closed'));
  }
}
await asyncSummaryCase('asyncsum-ok', '# 07-最终方案\n版本：v3\n\n## 推荐\n异步\n\n## 会签\n- WorkBuddy：待签\n- Trae：待签\n- dsh：待签\n', true);
await asyncSummaryCase('asyncsum-fail', '# 07-最终方案\n版本：v3\n\n## 推荐\n缺会签节\n', false);

// ============ W4 可观测：非法 WAKE 行、status_mismatch 写 failures + ASK + 执行结果 ============
{
  const ti = makeTask('badwake', { phase: '待执行', waiting: '施工方(豆包)', updated: '2026-12-23 13:00' });
  fs.writeFileSync(ti.wakeFile, '2026-12-23 13:00:00 | 评审方 | 评审 | 第 125 条 | 待接 | 待执行 / 2026-12-23 13:00 | 坏目标\n', 'utf8');
  const ri = await entry.runTask({ projectRoot: ti.root, item: '125', maxSteps: 1 });
  assert.strictEqual(ri.exitCode, 10);
  assert.ok(/retry_wait/.test(ri.reason) && /wake_row_invalid/.test(ri.reason), ri.reason);
  assert.ok(audit.readJsonl(path.join(ti.outbox, 'failures.jsonl')).some((x) => /wake_row_invalid/.test(x.error || '')));
  assert.ok(fs.readFileSync(path.join(ti.itemDir, 'ASK.md'), 'utf8').includes('非法 WAKE 控制行'));

  const tm = makeTask('statusmismatch', { phase: '待执行', waiting: '施工方(豆包)', updated: '2026-12-23 13:00' });
  const basisM = router.statusBasisOf(sc.readStatus(tm.statusFile));
  fs.writeFileSync(tm.wakeFile, '2026-12-23 13:00:00 | 施工方(Trae) | 返工 | 第 125 条 | 待接 | ' + basisM + ' | 阶段不匹配\n', 'utf8');
  const rm = await entry.runTask({ projectRoot: tm.root, item: '125', maxSteps: 1 });
  assert.strictEqual(rm.exitCode, 10);
  assert.ok(/status_mismatch/.test(rm.reason), rm.reason);
  assert.ok(audit.readJsonl(path.join(tm.outbox, 'failures.jsonl')).some((x) => x.error === 'status_mismatch' && x.stage === 'plan'));
  assert.ok(fs.readFileSync(path.join(tm.itemDir, 'ASK.md'), 'utf8').includes('status_mismatch'));
  assert.ok(audit.readJsonl(path.join(tm.outbox, 'audit.jsonl')).some((e) => e.event === 'plan_skip' && e.error === 'status_mismatch'));

  const tb = makeTask('basismismatch', { phase: '待执行', waiting: '施工方(豆包)', updated: '2026-12-23 13:00' });
  fs.writeFileSync(tb.wakeFile, '2026-12-23 13:00:00 | 施工方(Trae) | 返工 | 第 125 条 | 待接 | 待执行 / 2020-01-01 00:00 | 旧依据\n', 'utf8');
  const rb = await entry.runTask({ projectRoot: tb.root, item: '125', maxSteps: 1 });
  assert.strictEqual(rb.exitCode, 10);
  assert.ok(/basis_mismatch/.test(rb.reason), rb.reason);
  const fb = audit.readJsonl(path.join(tb.outbox, 'failures.jsonl')).find((x) => x.error === 'basis_mismatch');
  assert.ok(fb && fb.row_basis && fb.status_phase === '待执行' && fb.status_updated === '2026-12-23 13:00', JSON.stringify(fb));
  const ab = fs.readFileSync(path.join(tb.itemDir, 'ASK.md'), 'utf8');
  assert.ok(ab.includes('行依据（期望）') && ab.includes('当前 STATUS（实际）'), ab);
}

// ============ W7 真实 entry 循环派发：有 CLI 一次；无 CLI 五行卡；异步 queued 审计 ============
{
  const t = makeTask('entry-cli', { phase: '待会签', waiting: '评审方(Trae)', updated: '2026-12-23 13:00', sig: '- Trae：待签', participants: '提案方=豆包；施工方=豆包；评审方=Trae；汇总方=dsh' });
  const fakeCosign = path.join(tmp('fakecosign'), 'fake_cosign.js');
  fs.writeFileSync(fakeCosign, `let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const out='FILE: 07-最终方案.md\\nSTATUS: 待拍板 / 用户\\n认可 / 2026-12-23 13:00 / 同意\\n';process.stdout.write(JSON.stringify({type:'item.completed',item:{id:'i1',type:'agent_message',text:out}})+'\\n');});`, 'utf8');
  const swSync = st.resolveSwitches({ master: true, asyncDispatch: false });
  const r = await entry.runTask({ projectRoot: t.root, item: '125', switches: swSync, spawn: (cmd, args, opts) => spawn(process.execPath, [fakeCosign], opts), maxSteps: 3 });
  assert.strictEqual(r.ok, true, JSON.stringify({ reason: r.reason, results: r.results }));
  assert.strictEqual(r.results.length, 1, '有 CLI 只派发一次，不重复派发');
  assert.strictEqual(r.results[0].ok, true);
  assert.strictEqual(sc.readStatus(t.statusFile).phase, '待拍板');
  assert.ok(/^- Trae：认可 \/ 2026-12-23 /m.test(fs.readFileSync(path.join(t.itemDir, '07-最终方案.md'), 'utf8')), '会签写入自己一行');
  const ev = audit.readJsonl(path.join(t.outbox, 'audit.jsonl'));
  const att = ev.find((e) => e.event === 'cosign_dispatch_attempted');
  assert.ok(att && att.mode === 'cli' && att.result === 'written' && att.lineNo, JSON.stringify(att));
  const wakeAfter = sc.parseWake(fs.readFileSync(t.wakeFile, 'utf8')).filter((x) => x.ok);
  assert.ok(wakeAfter.some((x) => x.lineNo === att.lineNo && x.state === '已接'), '派发证据 WAKE 行号必须与实际行一致');

  // 无 CLI 评审：生成五行复制卡并记录 card_written
  const tn = makeTask('entry-card', { phase: '待会签', waiting: '评审方(WorkBuddy)', updated: '2026-12-23 13:00', sig: '- WorkBuddy：待签', participants: '提案方=豆包；施工方=豆包；评审方=WorkBuddy；汇总方=dsh' });
  const rn = await entry.runTask({ projectRoot: tn.root, item: '125', switches: swSync, maxSteps: 1, dryRun: false });
  assert.ok(/card_generated_stop/.test(rn.reason || ''), JSON.stringify({ reason: rn.reason, cards: rn.cards }));
  assert.ok(rn.cards && rn.cards.length === 1, '应生成一张无 CLI 复制卡');
  const cardText = fs.readFileSync(rn.cards[0].file || rn.cards[0], 'utf8');
  assert.ok(/WorkBuddy/.test(cardText) && /把下面整段复制发给/.test(cardText), '无 CLI 复制卡内容应含收件人与可复制正文');
  const evn = audit.readJsonl(path.join(tn.outbox, 'audit.jsonl'));
  assert.ok(evn.some((e) => e.event === 'cosign_dispatch_attempted' && e.mode === 'card' && e.result === 'card_written'));

  // 异步派发：锁忙排队，也必须记录 cosign_dispatch_attempted（含 WAKE 行号+wake_id）
  const ta = makeTask('entry-async-cosign', { phase: '待会签', waiting: '评审方(Trae)', updated: '2026-12-23 13:00', sig: '- Trae：待签', participants: '提案方=豆包；施工方=豆包；评审方=Trae；汇总方=dsh' });
  const hlock = st.acquireAiLock(ta.dialogueDir, { agent: 'Trae', task_no: '126', wake_id: 'other' }, { now: Date.now(), leaseMs: 600000 });
  assert.strictEqual(hlock.ok, true);
  const swAsync = st.resolveSwitches({ master: true, asyncDispatch: true, reportConsume: true });
  const ra = await entry.runTask({ projectRoot: ta.root, item: '125', switches: swAsync, maxSteps: 1 });
  assert.strictEqual(ra.reason, 'async_ai_lock_ai_lock_busy', JSON.stringify({ reason: ra.reason, results: ra.results }));
  const eva = audit.readJsonl(path.join(ta.outbox, 'audit.jsonl'));
  const atta = eva.find((e) => e.event === 'cosign_dispatch_attempted' && e.mode === 'async');
  assert.ok(atta, '异步分支必须记录 cosign_dispatch_attempted');
  assert.strictEqual(atta.result, 'queued'); assert.ok(atta.lineNo); assert.ok(atta.wake_id);
  assert.strictEqual(atta.wake_id, ra.results[0].wake_id);
  const qa = JSON.parse(fs.readFileSync(path.join(ta.root, 'dialogue', '.scheduler', 'pending-dispatches.json'), 'utf8'));
  assert.ok((qa.items || []).some((x) => x.wake_id === atta.wake_id), '队列项含同一 wake_id');
}

// ============ W3：会签写回更新剩余待签名单；status_after 写后实际读回 ============
{
  const t = makeTask('writeback', { waiting: '评审方(Trae)', sig: '- WorkBuddy：认可 / 2026-12-23 12:10 / x\n- Trae：待签\n- dsh：认可 / 2026-12-23 12:13 / y' });
  const status = sc.readStatus(t.statusFile);
  const updateTxt = '2026-12-23 13:00:00 | 评审方(Trae) | 评审 | 第 125 条 | 待接 | 待会签 / 2026-12-23 13:00 | 会签\n';
  fs.writeFileSync(t.wakeFile, updateTxt, 'utf8');
  const script = `let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const out='FILE: 07-最终方案.md\\nSTATUS: 待拍板 / 用户\\n认可 / 2026-12-23 13:01 / 07 v3\\n';process.stdout.write(JSON.stringify({type:'item.completed',item:{id:'item_1',type:'agent_message',text:out}})+'\\n');});`;
  const spawnFake = (cmd, args, opts) => spawn(process.execPath, ['-e', script], opts);
  const txt07 = fs.readFileSync(path.join(t.itemDir, '07-最终方案.md'), 'utf8');
  const ctx = {
    dialogueDir: t.dialogueDir, itemDir: t.itemDir, outboxDir: t.outbox, audit: audit.createAudit(t.outbox),
    itemNo: '125', item: '第 125 条', agent: 'Trae', role: '会签方', reason: '评审',
    phase: status.phase, waiting: status.waiting, actionType: 'cosign',
    expectedFile: '07-最终方案.md', unsignedReviewers: [], requiredReviewers: ['WorkBuddy', 'Trae', 'dsh'],
    cosignBoundHash: wr.cosignBindingHash(txt07),
    files: ['dialogue/125-调度根因修复/STATUS.md', 'dialogue/125-调度根因修复/00-原话.md', 'dialogue/125-调度根因修复/07-最终方案.md'],
    originalFile: path.join(t.itemDir, '00-原话.md'), wakeFile: t.wakeFile, statusFile: t.statusFile,
    projectRoot: t.root, cwd: t.root, owner: 'test', timeoutMs: 5000, spawn: spawnFake,
    format: '会签',
    customWriter: ({ parsed, ctx, auditObj: a }) => {
      const w = wr.writeCosignLine(path.join(t.itemDir, '07-最终方案.md'), ctx.agent, String(parsed.body || '').trim(), ctx.cosignBoundHash, a);
      if (!w.ok) return { ok: false, error: 'cosign:' + w.error };
      return { ok: true, path: path.join(t.itemDir, '07-最终方案.md'), bodySha: w.newHash || null, decision: w.decision };
    }
  };
  const res = await router.handleCliRow(ctx);
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(res.writeback.status_changed, true);
  assert.strictEqual(res.writeback.status_after, '待拍板 / 用户');
  const after = sc.readStatus(t.statusFile);
  assert.strictEqual(after.phase, '待拍板');
  assert.strictEqual(after.waiting, '用户');
  assert.ok(fs.readFileSync(path.join(t.itemDir, '07-最终方案.md'), 'utf8').includes('- Trae：认可 / 2026-12-23 13:01 / 07 v3'));
}

console.log('PASS test_cosign_handoff: 全部通过');
})().catch((e) => { console.error(e); process.exit(1); });