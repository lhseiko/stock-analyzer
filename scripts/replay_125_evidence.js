'use strict';
// 第125条 脱敏回放证据生成（只写系统临时目录，不触碰真实 dialogue/125 与真实 WAKE/audit）
// 输出：① 125事故等谁缩小 fixture 的会签交接三行；② cosign_text_invalid 拒收锁回收审计序列；③ entry 对重试退避行返回明确 waiting reason（非 no_actionable_cli_row）
const fs = require('fs');
const os = require('os');
const path = require('path');
const audit = require('../relay/audit');
const st = require('../relay/ai-state');
const sc = require('../relay/scanner');
const ch = require('../relay/cosign-handoff');
const recov = require('../relay/reject-recovery');
const entry = require('../relay/entry');

const ORIGINAL = '# 00-原话\n\n## 第 1 轮 | 2026-12-23 10:00 | 来源窗口：用户\n\n```text\n修复调度器根因\n```\n\n锚点：首10字=修复调度器根因 / 末10字=修复调度器根因 / 总字数=7\n';
const AGENTS = { project: 'stock-analyzer', root: 'stock-analyzer', agents: [
  { name: '豆包', roles: ['proposer', 'builder'], cli: null, timeoutMs: 120000, permissions: {} },
  { name: 'WorkBuddy', roles: ['reviewer'], cli: null, timeoutMs: 120000, permissions: {} },
  { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: 'traecli', timeoutMs: 360000, permissions: {} },
  { name: 'dsh', roles: ['reviewer', 'summarizer', 'budget_approver'], cli: 'dsh', timeoutMs: 360000, permissions: {} }
] };

function makeFixture(tag, opts) {
  const o = opts || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'replay125-' + tag + '-'));
  const dialogueDir = path.join(root, 'dialogue');
  const itemDir = path.join(dialogueDir, '125-调度根因修复');
  const outbox = path.join(itemDir, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(dialogueDir, 'agents.json'), JSON.stringify(AGENTS, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(itemDir, '00-原话.md'), ORIGINAL, 'utf8');
  fs.writeFileSync(path.join(itemDir, 'STATUS.md'), [
    '任务：125-调度根因修复', '', '阶段：待会签', '等谁：' + (o.waiting || '评审方(Trae,dsh)'),
    '参与方：提案方=豆包；施工方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=dsh；验收方=Trae',
    '上一动作：脱敏回放', '更新时间：2026-12-23 12:55', ''
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(itemDir, '07-最终方案.md'), '# 07-最终方案.md\n版本：v3\n状态：有效\n\n## 推荐方案\n脱敏夹具。\n\n## 会签\n' + (o.sig || '- WorkBuddy：待签\n- Trae：待签\n- dsh：待签') + '\n\n## 风险\n已列。\n', 'utf8');
  const wakeFile = path.join(dialogueDir, 'WAKE.md');
  fs.writeFileSync(wakeFile, o.wake || '', 'utf8');
  return { root, dialogueDir, itemDir, outbox, wakeFile, itemNo: '125', itemLabel: '第 125 条', dirName: '125-调度根因修复' };
}

(async () => {
  const out = [];
  out.push('第125条 脱敏回放证据（系统临时目录生成，0 真实 CLI/模型）');
  out.push('生成时间：' + audit.nowIso());
  out.push('');

  // ① 125 事故现场：等谁缩小为 dsh,Trae，但参与方/07 含 WorkBuddy → 必须补出 3 行
  const t1 = makeFixture('handoff', { waiting: '评审方(dsh,Trae)' });
  const aud1 = audit.createAudit(t1.outbox);
  const h = ch.ensureCosignWakes({ projectRoot: t1.root, task: { itemDir: t1.itemDir, dialogueDir: t1.dialogueDir, itemNo: '125', itemLabel: '第 125 条' }, status: sc.readStatus(path.join(t1.itemDir, 'STATUS.md')), auditObj: aud1, now: 1766466000000 });
  const hrows = sc.parseWake(fs.readFileSync(t1.wakeFile, 'utf8')).filter((r) => r.ok);
  out.push('① 125 等谁缩小 fixture：ensureCosignWakes ok=' + h.ok + ' required=' + JSON.stringify(h.required) + ' written=' + JSON.stringify(h.written.map((x) => x.name)) + ' reused=' + JSON.stringify(h.reused.map((x) => x.name)));
  out.push('   WAKE 行：' + hrows.map((r) => 'L' + r.lineNo + ' ' + r.target + ' ' + r.state + ' basis=' + r.basis).join(' ; '));
  out.push('   audit reconciled：' + JSON.stringify(aud1.entries().filter((e) => e.event === 'cosign_handoff_reconciled').map((e) => ({ written: e.written, reused: e.reused, ok: e.ok }))));
  out.push('');

  // ② 拒收锁回收回放：cosign_rejected → lock_reclaimed → retry_scheduled
  const t2 = makeFixture('reject');
  const task2 = { itemDir: t2.itemDir, dialogueDir: t2.dialogueDir, itemNo: '125', itemLabel: '第 125 条' };
  const wakeId = 'w125-L1837-dsh-评审';
  const lock = st.acquireAiLock(t2.dialogueDir, { agent: 'dsh', task_no: '125', wake_id: wakeId, worker_pid: null });
  fs.writeFileSync(t2.wakeFile, '2026-12-23 12:55:00 | 评审方(dsh) | 评审 | 第 125 条 | 失败 | 待会签 / 2026-12-23 12:55 | 会签拒收 wake_id=' + wakeId + '\n', 'utf8');
  const aud2 = audit.createAudit(t2.outbox);
  const rr = recov.handleCosignReject({ projectRoot: t2.root, task: task2, agent: 'dsh', wakeId, lockId: lock.lock.lock_id, reason: 'cosign_text_invalid', error: 'cosign:cosign_text_invalid', now: 1766465700000, auditObj: aud2, backoffMs: 30000 });
  const auditNames = aud2.entries().map((e) => e.event);
  const firstRejectIdx = auditNames.indexOf('cosign_rejected');
  out.push('② 拒收锁回收：ok=' + rr.ok + ' lock.reclaimed=' + rr.lock.reclaimed + ' audit 序列=' + JSON.stringify(auditNames.slice(firstRejectIdx)));
  const relevant = aud2.entries().slice(firstRejectIdx).map((e) => ({ event: e.event, agent: e.agent || null, wake_id: e.wake_id || null, lock_id: e.lock_id || null, reclaimed: e.reclaimed === undefined ? null : e.reclaimed, action: e.action || null, retry_count: e.retry_count === undefined ? null : e.retry_count, line_no: e.line_no === undefined ? null : e.line_no }));
  out.push('   事件明细：' + JSON.stringify(relevant));
  out.push('   AI 锁残留：' + JSON.stringify(st.readAiLock(t2.dialogueDir, 'dsh')));
  out.push('   WAKE 重试行：' + JSON.stringify(sc.parseWake(fs.readFileSync(t2.wakeFile, 'utf8')).filter((r) => r.ok).map((r) => ({ lineNo: r.lineNo, state: r.state, note: r.note }))));
  out.push('');

  // ③ entry 对重试退避行返回明确 waiting reason，不是 no_actionable_cli_row
  const future = new Date(Date.now() + 3600000).toISOString();
  const t3 = makeFixture('entry');
  // 夹具③ 禁用 CLI（cli:null）：只验证 entry 对 retry_after 行给出明确 waiting reason，0 真实 CLI
  const noCli = { project: 'stock-analyzer', root: 'stock-analyzer', agents: AGENTS.agents.map((a) => Object.assign({}, a, { cli: null })) };
  fs.writeFileSync(path.join(t3.dialogueDir, 'agents.json'), JSON.stringify(noCli, null, 2) + '\n', 'utf8');
  fs.writeFileSync(t3.wakeFile, '2026-12-23 13:00:00 | 评审方(Trae) | 评审 | 第 125 条 | 待接 | 待会签 / 2026-12-23 12:55 | 会签拒收重试 1/2；拒收原因=cosign_text_invalid；retry_after=' + future + '\n', 'utf8');
  const er = await entry.runTask({ projectRoot: t3.root, item: '125', maxSteps: 3 });
  const eaud = audit.readJsonl(path.join(t3.outbox, 'audit.jsonl')).map((e) => e.event);
  out.push('③ entry waiting reason：reason=' + er.reason + ' exitCode=' + er.exitCode + ' results=' + JSON.stringify(er.results || []));
  out.push('   entry audit 事件：' + JSON.stringify(eaud));
  out.push('   is_no_actionable=' + (er.reason === 'no_actionable_cli_row'));

  for (const d of [t1.root, t2.root, t3.root]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
  console.log(out.join('\n'));
})().catch((e) => { console.error(e && e.stack || String(e)); process.exit(1); });