'use strict';
/* 第 133 条测试：调度阻断修复（R1-R7 / M1-M7）
 * 覆盖 A1a-A1e / A2 / A3 / A4 / A5 / A6 / A7；不调用真实业务 AI、不改真实 WAKE/STATUS。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '..');
const entry = require('../relay/entry');
const daemon = require('../relay/secretary-daemon');
const ch = require('../relay/cosign-handoff');
const audit = require('../relay/audit');
const sc = require('../relay/scanner');
const router = require('../relay/router');
const rollback = require('../relay/rollback');

const TMPBASE = path.join(ROOT, 'tmp', 'r133-newtest-' + process.pid);
const NOW = Date.parse('2026-12-24T03:00:00.000Z');
let pass = 0; const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { const e = new Error(extra || name); failures.push(name); console.log('FAIL ' + name + ' :: ' + (extra || '')); throw e; }
}
function section(name) { console.log('\n== ' + name + ' =='); }
function fresh(tag) {
  const root = path.join(TMPBASE, tag);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'dialogue'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dialogue', 'WAKE.md'), '# WAKE\n', 'utf8');
  return root;
}
function write(file, txt) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, txt, 'utf8'); }
function writeJson(file, obj) { write(file, JSON.stringify(obj, null, 2)); }
function roster(root) {
  writeJson(path.join(root, 'dialogue', 'agents.json'), {
    project: 'stock-analyzer', root: 'stock-analyzer', agents: [
      { name: '豆包', roles: ['proposer', 'builder'], cli: null, timeoutMs: 120000, permissions: {} },
      { name: 'WorkBuddy', roles: ['reviewer'], cli: null, timeoutMs: 120000, permissions: {} },
      { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: 'traecli', timeoutMs: 360000, permissions: {} },
      { name: 'dsh', roles: ['reviewer', 'summarizer', 'budget_approver'], cli: 'dsh', timeoutMs: 360000, permissions: {} }
    ]
  });
}
function indexRows(root, rows) {
  write(path.join(root, 'dialogue', 'INDEX.md'), ['| 编号 | 主题 | 阶段 | 更新时间 | 一句话 | 状态 |', '|---|---|---|---|---|---|']
    .concat(rows.map((r) => '| ' + r.no + ' | ' + r.subject + ' | ' + r.phase + ' | 2026-12-24 10:00 | x | active |')).join('\n') + '\n');
}
function makeTask(tag, opts) {
  const o = opts || {};
  const no = o.no || '133';
  const subject = o.subject || '调度阻断修复';
  const root = fresh(tag);
  roster(root);
  const dirName = no + '-' + subject;
  const itemDir = path.join(root, 'dialogue', dirName);
  const outbox = path.join(itemDir, 'outbox');
  const statusFile = path.join(itemDir, 'STATUS.md');
  const wakeFile = path.join(root, 'dialogue', 'WAKE.md');
  const updated = o.updated || '2026-12-24 10:00';
  const participants = o.participants !== undefined ? o.participants : '提案方=豆包；施工方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=dsh；验收方=Trae';
  write(statusFile, [
    '任务：' + dirName, '', '阶段：' + (o.phase || '待评审'), '等谁：' + (o.waiting || '评审方(Trae)'),
    participants ? '参与方：' + participants : '', '上一动作：测试', '更新时间：' + updated, ''
  ].filter((x) => x !== '').join('\n') + '\n');
  write(path.join(itemDir, '00-原话.md'), '# 00-原话\n\n```text\n测试原话\n```\n');
  if (o.files && o.files['07-最终方案.md'] !== undefined) write(path.join(itemDir, '07-最终方案.md'), o.files['07-最终方案.md']);
  writeJson(path.join(outbox, 'ai-state.json'), require('../relay/ai-state').emptyAiState(no));
  if (o.index !== false) indexRows(root, [{ no, subject, phase: o.phase || '待评审' }]);
  const t = { root, dialogueDir: path.join(root, 'dialogue'), itemDir, outbox, statusFile, wakeFile, itemNo: no, itemLabel: '第 ' + no + ' 条', dirName };
  t.basis = () => router.statusBasisOf(sc.readStatus(t.statusFile));
  t.addWake = (target, reason, state, note, basisOverride, time) => {
    const line = (time || '2026-12-24 10:00:00') + ' | ' + target + ' | ' + reason + ' | ' + t.itemLabel + ' | ' + (state || '待接') + ' | ' + (basisOverride || t.basis()) + ' | ' + (note || '') + '\n';
    fs.appendFileSync(t.wakeFile, line, 'utf8');
    return line;
  };
  t.setStatus = (phase, waiting, upd) => write(t.statusFile, '任务：' + dirName + '\n阶段：' + phase + '\n等谁：' + waiting + '\n参与方：' + participants + '\n上一动作：测试\n更新时间：' + (upd || updated) + '\n');
  t.readState = () => JSON.parse(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), 'utf8'));
  t.seedState = (s) => writeJson(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), s);
  t.auditEntries = () => audit.readJsonl(path.join(outbox, 'audit.jsonl'));
  t.failures = () => audit.readJsonl(path.join(outbox, 'failures.jsonl'));
  t.askText = () => { try { return fs.readFileSync(path.join(itemDir, 'ASK.md'), 'utf8'); } catch (_) { return ''; } };
  t.ledger = () => { const f = ch.seenLedgerPath(outbox); try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return { version: 1, keys: {} }; } };
  return t;
}
async function tick(root, opts) {
  const r = await daemon.runTickOnce(root, opts);
  if (r && r.dispatches && r.dispatches.length) await Promise.all(r.dispatches);
  return r;
}
function askBlockCount(txt) { return (String(txt || '').match(/\n## /g) || []).length; }
function parseWakeRows(t) { return sc.parseWake(fs.readFileSync(t.wakeFile, 'utf8')); }
function waitRetry(notes) { return 'retry_wait:' + JSON.stringify(notes); }

(async function run() {
  fs.rmSync(TMPBASE, { recursive: true, force: true });
  fs.mkdirSync(TMPBASE, { recursive: true });

  // ================= A1 =================
  section('A1a 终态 plan_skip：行置失败+备注+持久账本+二次不重记');
  {
    const t = makeTask('a1a', { phase: '待评审', waiting: '评审方(dsh)', updated: '2026-12-24 10:00' });
    t.addWake('评审方(Trae)', '评审', '待接', '评审待接');
    const r1 = await entry.runTask({ projectRoot: t.root, item: t.itemNo, maxSteps: 1 });
    check('A1a runTask 返回 retry_wait/exit10', /^retry_wait:/.test(r1.reason) && r1.exitCode === 10, JSON.stringify({ reason: r1.reason, code: r1.exitCode }));
    const row = parseWakeRows(t).find((x) => x.ok && x.item === t.itemLabel);
    check('A1a WAKE 行状态=失败', row && row.state === '失败', JSON.stringify(row));
    check('A1a 备注含 plan_skip:agent_not_in_waiting', row && /自动跳过\(plan_skip:agent_not_in_waiting\)/.test(row.note || row.raw || ''), JSON.stringify(row));
    const f1 = t.failures();
    const ask1 = t.askText();
    check('A1a 首次写 failure/ASK 各一次', f1.length === 1 && askBlockCount(ask1) === 1, JSON.stringify({ f: f1.length, a: askBlockCount(ask1) }));
    const lg = t.ledger();
    check('A1a 账本含 plan_skip 稳定 key', Object.values(lg.keys || {}).some((x) => x.type === 'plan_skip' && /agent_not_in_waiting/.test(String(x.error))), JSON.stringify(lg));
    const r2 = await entry.runTask({ projectRoot: t.root, item: t.itemNo, maxSteps: 1 });
    check('A1a 二次 runTask 不增 failure/ASK', t.failures().length === f1.length && t.askText() === ask1, JSON.stringify({ code: r2.exitCode }));
  }

  section('A1b 可恢复 plan_skip：显式+隐式各 1 次 + 账本 dedup + daemon 恢复');
  {
    const t = makeTask('a1b', { phase: '待汇总', waiting: '汇总方(dsh)', updated: '2026-12-24 10:00' });
    t.addWake('汇总方(dsh)', '汇总', '待接', '汇总待接');
    const r1 = await entry.runTask({ projectRoot: t.root, item: t.itemNo, maxSteps: 1 });
    check('A1b runTask 返回 retry_wait reviewers_missing', /^retry_wait:/.test(r1.reason) && /reviewers_missing/.test(r1.reason), r1.reason);
    const row = parseWakeRows(t).find((x) => x.ok && x.item === t.itemLabel);
    check('A1b 可恢复行保持待接', row && row.state === '待接', JSON.stringify(row));
    const f1 = t.failures(); const ask1 = t.askText();
    check('A1b 显式+隐式合计 failure/ASK 各 1 次', f1.length === 1 && askBlockCount(ask1) === 1, JSON.stringify({ f: f1.length, a: askBlockCount(ask1) }));
    const lg = t.ledger();
    check('A1b 账本含 reviewers_missing key', Object.values(lg.keys || {}).some((x) => x.type === 'plan_skip' && /reviewers_missing/.test(String(x.error))), JSON.stringify(lg));
    await entry.runTask({ projectRoot: t.root, item: t.itemNo, maxSteps: 1 });
    check('A1b 第二次 runTask failure/ASK 不增', t.failures().length === f1.length && t.askText() === ask1, '');
    check('A1b 第二次 audit 带 dedup:true', t.auditEntries().some((e) => e.dedup === true), JSON.stringify(t.auditEntries().slice(-5)));
    // DeepSeek 07v1 复核 C3：同因跨来源键隔离（plan_skip 与 cosign_failure 共享账本但命名空间互不干扰）
    const nf1 = t.failures().length;
    const cf1 = ch.appendFailure(t.outbox, { item: t.itemNo, error: 'reviewers_missing', stage: 'cosign_handoff', source: 'entry_scan' });
    const nf2 = t.failures().length;
    const cf2 = ch.appendFailure(t.outbox, { item: t.itemNo, error: 'reviewers_missing', stage: 'cosign_handoff', source: 'entry_scan' });
    const nf3 = t.failures().length;
    const lgBoth = t.ledger();
    const hasPlan = Object.values(lgBoth.keys || {}).some((x) => x.type === 'plan_skip' && /reviewers_missing/.test(String(x.error)));
    const hasCosign = Object.values(lgBoth.keys || {}).some((x) => x.type === 'cosign_failure' && /reviewers_missing/.test(String(x.error)));
    check('A1b 跨来源同因键隔离：plan_skip/cosign_failure 各自去重、互不串键', cf1 && cf2 && nf2 === nf1 + 1 && nf3 === nf2 && hasPlan && hasCosign && t.auditEntries().some((e) => e.event === 'cosign_handoff_dedup' && e.dedup === true), JSON.stringify({ nf1, nf2, nf3, hasPlan, hasCosign }));
    // daemon 场景
    const d = makeTask('a1b-daemon', { phase: '待汇总', waiting: '汇总方(dsh)', updated: '2026-12-24 10:00' });
    d.addWake('汇总方(dsh)', '汇总', '待接', '汇总待接');
    let calls = 0;
    const wrapped = async (root, itemNo) => { calls++; const r = await entry.runTask({ projectRoot: root, item: itemNo, maxSteps: 1 }); return { ok: r.ok, code: r.exitCode, parsed: r }; };
    let now = NOW;
    let rr = await tick(d.root, { now, entryRunner: wrapped });
    let st1 = d.readState();
    const key = Object.keys(st1.pending || {})[0];
    check('A1b daemon 第一 tick 保留 pending 且不增 failures/不暂停', key && calls === 1 && !st1.failures[key] && !st1.paused[d.itemNo], JSON.stringify({ key, calls, fail: st1.failures[key], paused: st1.paused }));
    check('A1b pending next_at 已设置', Date.parse(st1.pending[key].next_at) > now, st1.pending[key].next_at);
    now = Date.parse(st1.pending[key].next_at) + 1000;
    rr = await tick(d.root, { now, entryRunner: wrapped });
    let st2 = d.readState();
    check('A1b 越过 next_at 后 daemon 再次调 entry', calls === 2 && st2.pending[key] && st2.pending[key].attempts >= 2 && !st2.failures[key] && !st2.paused[d.itemNo], JSON.stringify({ calls, pe: st2.pending[key], fail: st2.failures[key] }));
    // 写 03-评审-dsh.md（不改 STATUS/WAKE），stub 调用真实 buildActionContext 验证通过并推进
    write(path.join(d.itemDir, '03-评审-dsh.md'), '状态：有效\n## 原话核对\n一致\n结论：通过\n');
    let calls3 = 0;
    const runner3 = async (root, itemNo) => {
      calls3++; calls++;
      const task = entry.resolveTaskDir(root, itemNo);
      const status = sc.readStatus(d.statusFile);
      const rows = sc.parseWake(fs.readFileSync(d.wakeFile, 'utf8'));
      const row0 = rows.find((x) => x.ok && x.state === '待接');
      const ctx = entry.buildActionContext({ task, row: row0, agent: 'dsh', status, now: new Date(now), originalFile: path.join(task.itemDir, '00-原话.md'), wakeFile: d.wakeFile, statusFile: d.statusFile, outboxDir: d.outbox, auditObj: audit.createAudit(d.outbox), projectRoot: root, opts: {} });
      assert.ok(ctx && ctx.actionType === 'summary_submit');
      const txt = fs.readFileSync(d.statusFile, 'utf8').replace(/更新时间：.*/m, '更新时间：2026-12-24 10:05');
      fs.writeFileSync(d.statusFile, txt, 'utf8');
      return { ok: true, code: 0, parsed: { ok: true, reason: '', exitCode: 0 } };
    };
    now = Date.parse(st2.pending[key].next_at) + 1000;
    await tick(d.root, { now, entryRunner: runner3 });
    const st3 = d.readState();
    check('A1b 03 评审补齐后 pending 到期触发并成功推进', calls3 === 1 && st3.consumed[key] && !st3.pending[key], JSON.stringify({ calls3, st3: { consumed: st3.consumed[key], pending: st3.pending[key] } }));
  }

  section('A1c wake_expiry 持久去重');
  {
    const t = makeTask('a1c', { phase: '待执行', waiting: '施工方(豆包)', updated: '2026-12-24 10:00' });
    t.addWake('施工方(Trae)', '返工', '待接', '旧依据', '待执行 / 2020-01-01 00:00');
    const original = fs.readFileSync(t.wakeFile, 'utf8');
    const r1 = await entry.runTask({ projectRoot: t.root, item: t.itemNo, maxSteps: 1 });
    check('A1c 首次过期处理 exit10', r1.exitCode === 10 && /basis_mismatch/.test(r1.reason), JSON.stringify({ r: r1.reason, c: r1.exitCode }));
    const f1 = t.failures(); const ask1 = t.askText();
    check('A1c 首次 failure/ASK 各 1 次', f1.filter((x) => x.error === 'basis_mismatch').length === 1 && askBlockCount(ask1) === 1, JSON.stringify({ f: f1.length, a: askBlockCount(ask1) }));
    check('A1c 账本含 wake_expiry key', Object.values(t.ledger().keys || {}).some((x) => x.type === 'wake_expiry'), JSON.stringify(t.ledger()));
    fs.writeFileSync(t.wakeFile, original, 'utf8');
    const r2 = await entry.runTask({ projectRoot: t.root, item: t.itemNo, maxSteps: 1 });
    check('A1c 第二次仍按过期处理但不增 failure/ASK', r2.exitCode === 10 && t.failures().filter((x) => x.error === 'basis_mismatch').length === 1 && askBlockCount(t.askText()) === 1, JSON.stringify({ f: t.failures().length, a: askBlockCount(t.askText()) }));
    check('A1c 第二次 audit 带 dedup:true', t.auditEntries().some((e) => e.dedup === true && /wake_expiry/.test(String(e.event))), JSON.stringify(t.auditEntries().filter((e) => e.dedup).slice(-3)));
  }

  section('A1d 非法 WAKE 行持久去重 + raw hash');
  {
    const t = makeTask('a1d', { phase: '待执行', waiting: '施工方(豆包)', updated: '2026-12-24 10:00' });
    const line1 = '2026-12-24 10:00:00 | 评审方 | 评审 | 第 133 条 | 待接 | ' + t.basis() + ' | 坏目标甲\n';
    fs.writeFileSync(t.wakeFile, '# WAKE\n' + line1, 'utf8');
    const r1 = await entry.runTask({ projectRoot: t.root, item: t.itemNo, maxSteps: 1 });
    check('A1d 首次非法行 retry_wait/exit10', r1.exitCode === 10 && /wake_row_invalid/.test(r1.reason), r1.reason);
    const f1 = t.failures(); const ask1 = t.askText();
    check('A1d 首次 failure/ASK 各 1 次', f1.filter((x) => /wake_row_invalid/.test(x.error || '')).length === 1 && askBlockCount(ask1) === 1, JSON.stringify({ f: f1.length, a: askBlockCount(ask1) }));
    const keys1 = Object.values(t.ledger().keys || {}).filter((x) => x.type === 'wake_row_invalid');
    check('A1d 账本含 wake_row_invalid key', keys1.length === 1, JSON.stringify(keys1));
    await entry.runTask({ projectRoot: t.root, item: t.itemNo, maxSteps: 1 });
    check('A1d 同 raw 再跑不增 failure/ASK', t.failures().filter((x) => /wake_row_invalid/.test(x.error || '')).length === 1 && askBlockCount(t.askText()) === 1, '');
    // 同 error 不同 raw -> 新 key
    const line2 = '2026-12-24 10:00:00 | 评审方 | 评审 | 第 133 条 | 待接 | ' + t.basis() + ' | 坏目标乙\n';
    fs.writeFileSync(t.wakeFile, '# WAKE\n' + line2, 'utf8');
    await entry.runTask({ projectRoot: t.root, item: t.itemNo, maxSteps: 1 });
    const keys2 = Object.values(t.ledger().keys || {}).filter((x) => x.type === 'wake_row_invalid');
    check('A1d 同 error 不同 raw 产生新 key 并追加 1 次', keys2.length === 2 && t.failures().filter((x) => /wake_row_invalid/.test(x.error || '')).length === 2 && askBlockCount(t.askText()) === 2, JSON.stringify({ keys: keys2.length, f: t.failures().length, a: askBlockCount(t.askText()) }));
  }

  section('A1e 待会签 + 07 缺失：行保持待接，不误置终态，告警去重');
  {
    const t = makeTask('a1e', { phase: '待会签', waiting: '评审方(Trae)', updated: '2026-12-24 10:00' });
    t.addWake('评审方(Trae)', '评审', '待接', '会签 07-最终方案.md');
    const r1 = await entry.runTask({ projectRoot: t.root, item: t.itemNo, maxSteps: 1 });
    check('A1e runTask 返回 cosign_handoff_failed:07_missing/exit10', r1.reason === 'cosign_handoff_failed:07_missing' && r1.exitCode === 10, JSON.stringify({ reason: r1.reason, code: r1.exitCode }));
    const row = parseWakeRows(t).find((x) => x.ok && x.item === t.itemLabel);
    check('A1e 行仍待接', row && row.state === '待接', JSON.stringify(row));
    const f1 = t.failures(); const ask1 = t.askText();
    check('A1e 仅 07_missing 告警且无终态失败', f1.length === 1 && f1[0].error === '07_missing' && askBlockCount(ask1) === 1, JSON.stringify({ f1, ask: askBlockCount(ask1) }));
    const lgE = t.ledger();
    check('A1e 账本含 cosign_failure/cosign_ask key', Object.values(lgE.keys || {}).some((x) => x.type === 'cosign_failure' && x.error === '07_missing') && Object.values(lgE.keys || {}).some((x) => x.type === 'cosign_ask'), JSON.stringify(lgE));
    const cfDup = ch.appendFailure(t.outbox, { item: t.itemNo, error: '07_missing', stage: 'cosign_handoff', source: 'entry_scan' });
    check('A1e 跨来源同因：cosign_failure 重放去重不增 failure/ASK', cfDup && t.failures().length === 1 && askBlockCount(t.askText()) === 1 && t.auditEntries().some((e) => e.event === 'cosign_handoff_dedup' && e.dedup === true), JSON.stringify({ f: t.failures().length, a: askBlockCount(t.askText()) }));
    // daemon 连续多 tick（真实 entry.runTask，不触发 CLI）
    let calls = 0;
    const wrapped = async (root, itemNo) => { calls++; const r = await entry.runTask({ projectRoot: root, item: itemNo, maxSteps: 1 }); return { ok: r.ok, code: r.exitCode, parsed: r }; };
    let now = NOW;
    let rr = await tick(t.root, { now, entryRunner: wrapped });
    let st = t.readState();
    const key = Object.keys(st.pending || {})[0];
    for (let i = 2; i <= 3; i++) {
      const nx = Date.parse(t.readState().pending[key].next_at) + 1000;
      now = nx;
      await tick(t.root, { now, entryRunner: wrapped });
    }
    st = t.readState();
    check('A1e daemon 连续 3 tick 不重复写 failure/ASK、不暂停、pending 保留', calls === 3 && t.failures().length === 1 && askBlockCount(t.askText()) === 1 && st.pending[key] && st.pending[key].attempts === 3 && !st.paused[t.itemNo] && !st.failures[key], JSON.stringify({ calls, f: t.failures().length, a: askBlockCount(t.askText()), pe: st.pending[key], paused: st.paused }));
    // 07 补齐后 ensureCosignWakes 恢复成功
    write(path.join(t.itemDir, '07-最终方案.md'), '# 07-最终方案\n版本：v1\n状态：有效\n\n## 推荐\nx\n\n## 会签\n- Trae：待签\n');
    const h = ch.ensureCosignWakes({ projectRoot: t.root, task: { itemDir: t.itemDir, dialogueDir: t.dialogueDir, itemNo: t.itemNo, itemLabel: t.itemLabel }, status: sc.readStatus(t.statusFile), auditObj: audit.createAudit(t.outbox), source: 'a1e' });
    check('A1e 07 补齐后 ensureCosignWakes 成功派发会签行', h.ok === true && h.written.length === 2 && h.reused.some((x) => x.name === 'Trae'), JSON.stringify(h));
  }

  // ================= A2 =================
  section('A2 锁忙等待：真实形状、连续 6 tick、不失败不暂停、attempts 递增、next_at 退避');
  {
    const cases = [
      { tag: 'inst', reason: 'instance_lock_busy', shape: { ok: false, code: 1, parsed: { ok: false, exitCode: 1, reason: 'instance_lock_busy' } } },
      { tag: 'asyncbusy', reason: 'async_ai_lock_ai_lock_busy', shape: { ok: false, code: 10, parsed: { ok: false, exitCode: 10, reason: 'async_ai_lock_ai_lock_busy' } } },
      { tag: 'asyncunv', reason: 'async_ai_lock_ai_lock_unverified', shape: { ok: false, code: 10, parsed: { ok: false, exitCode: 10, reason: 'async_ai_lock_ai_lock_unverified' } } }
    ];
    for (const c of cases) {
      const t = makeTask('a2-' + c.tag, { phase: '待评审', waiting: '评审方(Trae)', updated: '2026-12-24 10:00' });
      let calls = 0; let now = NOW;
      const runner = () => { calls++; return c.shape; };
      await tick(t.root, { now, entryRunner: runner });
      let st = t.readState();
      const key = Object.keys(st.pending || {})[0];
      let ok = !!key && calls === 1 && !st.failures[key] && !st.paused[t.itemNo] && st.pending[key].attempts === 1;
      let lastPe = st.pending[key];
      for (let i = 2; i <= 6 && ok; i++) {
        now = Date.parse(t.readState().pending[key].next_at) + 1000;
        await tick(t.root, { now, entryRunner: runner });
        st = t.readState();
        const pe = st.pending[key];
        const cfg = daemon.loadDaemonConfig(t.root);
        const expectDelay = Math.min(cfg.backoffMaxMs, cfg.backoffBaseMs * Math.pow(2, i - 1));
        const okTick = calls === i && pe && pe.attempts === i && !st.failures[key] && !st.paused[t.itemNo] && Date.parse(pe.next_at) >= now + expectDelay - 1;
        if (!okTick) { ok = false; lastPe = { i, calls, pe, fail: st.failures[key], paused: st.paused[t.itemNo], next_at: pe && pe.next_at, now, expectDelay }; }
      }
      check('A2 ' + c.reason + ' 连续 6 tick 保留 pending/不失败/不暂停/退避', ok, JSON.stringify(lastPe));
      check('A2 ' + c.reason + ' 记 gate 前缀与 dispatch_gate_blocked', String(t.readState().pending[key].last_error || '').includes('gate:' + c.reason) && fs.readFileSync(path.join(t.root, 'dialogue', '.scheduler', 'daemon.log'), 'utf8').includes('dispatch_gate_blocked'), String(t.readState().pending[key].last_error));
    }
    // ai_lock_busy 兼容既有测试14
    {
      const t = makeTask('a2-ailock', { phase: '待评审', waiting: '评审方(Trae)' });
      let calls = 0;
      await tick(t.root, { now: NOW, entryRunner: () => { calls++; return { code: 0, parsed: { ok: true, reason: 'ai_lock_busy' } }; } });
      const st = t.readState(); const key = Object.keys(st.pending)[0];
      check('A2 ai_lock_busy 兼容 gate 日志与 +10s 不重派', st.pending[key].last_error === 'gate:ai_lock_busy' && fs.readFileSync(path.join(t.root, 'dialogue', '.scheduler', 'daemon.log'), 'utf8').includes('dispatch_gate_blocked'), JSON.stringify(st.pending[key]));
      await tick(t.root, { now: NOW + 10000, entryRunner: () => { calls++; return { code: 0, parsed: { ok: true, reason: 'ai_lock_busy' } }; } });
      check('A2 ai_lock_busy 退避内不重派', calls === 1, 'calls=' + calls);
    }
    // A2.4 retry_backoff 最晚 next_retry_at
    {
      const t = makeTask('a2-backoff', { phase: '待评审', waiting: '评审方(Trae)' });
      const nxt = audit.nowIso(new Date(NOW + 3600000));
      const reason = waitRetry([{ lineNo: 1, agent: 'Trae', reason: 'retry_backoff', retry_count: 1, next_retry_at: nxt }]);
      await tick(t.root, { now: NOW, entryRunner: () => ({ ok: false, code: 10, parsed: { ok: false, exitCode: 10, reason } }) });
      const st = t.readState(); const key = Object.keys(st.pending)[0];
      check('A2.4 retry_backoff next_at >= 最晚 next_retry_at', Date.parse(st.pending[key].next_at) >= Date.parse(nxt) && !st.failures[key] && !st.paused[t.itemNo], JSON.stringify(st.pending[key]));
    }
  }

  // ================= A3 =================
  section('A3 classifyEntryWait 表驱动 + 消费/保留边界');
  {
    const C = (r) => entry.classifyEntryWait(r);
    const nulls = ['', 'max_steps', 'entry_ok_but_not_resolved', 'STOP_present', 'NEEDS_USER', 'budget_block', 'cli_row_failed:boom', 'timeout', 'unknown_x'];
    check('A3 未知/真实错误/闸门 reason 返回 null', nulls.every((x) => C(x) === null), JSON.stringify(nulls.map((x) => [x, C(x)])));
    check('A3 锁忙白名单', C('instance_lock_busy').kind === 'lock_wait' && C('ai_lock_busy').kind === 'lock_wait' && C('async_ai_lock_ai_lock_busy').kind === 'lock_wait' && C('async_ai_lock_ai_lock_unverified').kind === 'lock_wait');
    check('A3 no_actionable 分类', C('no_actionable_cli_row').kind === 'no_actionable');
    check('A3 cosign_handoff_failed 子原因分类',
      C('cosign_handoff_failed:07_missing').kind === 'recoverable_plan_wait' &&
      C('cosign_handoff_failed:secretary_lock_busy').kind === 'lock_wait' &&
      C('cosign_handoff_failed:wake_lock_busy').kind === 'lock_wait' &&
      C('cosign_handoff_failed:cosign_roster_invalid:participants_reviewers_missing').kind === 'no_progress_wait' &&
      C('cosign_handoff_failed:cosign_not_required_or_already_signed:Trae').kind === 'no_progress_wait' &&
      C('cosign_handoff_failed:unknown_child') === null);
    const rec = (err) => waitRetry([{ reason: 'plan_skip', error: err }]);
    check('A3 可恢复 plan_skip 归类', C(rec('plan_skip:07_missing')).kind === 'recoverable_plan_wait' && C(rec('plan_skip:reviewers_missing')).kind === 'recoverable_plan_wait' && C(rec('plan_skip:weird_unknown')).kind === 'recoverable_plan_wait');
    check('A3 不可恢复/终态 plan_skip 归 no_progress', C(rec('plan_skip:status_mismatch')).kind === 'no_progress_wait' && C(rec('plan_skip:basis_mismatch')).kind === 'no_progress_wait' && C(rec('plan_skip:wake_row_invalid')).kind === 'no_progress_wait' && C(rec('plan_skip:agent_not_in_waiting')).kind === 'no_progress_wait' && C(rec('plan_skip:unsupported_row_or_phase')).kind === 'no_progress_wait' && C(rec('plan_skip:cosign_roster_invalid:x')).kind === 'no_progress_wait' && C(rec('plan_skip:cosign_not_required_or_already_signed:x')).kind === 'no_progress_wait');
    check('A3 isRecoverablePlanSkip 边界', entry.isRecoverablePlanSkip('plan_skip:07_missing') === true && entry.isRecoverablePlanSkip('plan_skip:unknown_thing') === true && entry.isRecoverablePlanSkip('status_mismatch') === false && entry.isRecoverablePlanSkip('plan_skip:status_mismatch') === false);
    check('A3 classifyPlanError 保留 plan_skip 前缀', entry.classifyPlanError('agent_not_in_waiting:Trae') === 'plan_skip:agent_not_in_waiting' && entry.classifyPlanError('07_missing') === 'plan_skip:07_missing');
    const notesMix = waitRetry([{ reason: 'plan_skip', error: 'plan_skip:07_missing' }, { reason: 'wake_row_invalid', lineNo: 1, error: 'bad' }]);
    check('A3 混合不可恢复 -> no_progress', C(notesMix).kind === 'no_progress_wait');
    const rb = (t) => ({ reason: 'retry_backoff', lineNo: 1, agent: 'Trae', next_retry_at: audit.nowIso(new Date(t)) });
    const rbMixRec = waitRetry([rb(NOW + 1000), { reason: 'plan_skip', error: 'plan_skip:07_missing' }]);
    check('A3 retry_backoff + 可恢复 => retry_backoff', C(rbMixRec).kind === 'retry_backoff_wait');
    const rbMixBad = waitRetry([rb(NOW + 1000), { reason: 'plan_skip', error: 'plan_skip:status_mismatch' }]);
    check('A3 retry_backoff + 不可恢复 => no_progress', C(rbMixBad).kind === 'no_progress_wait');
    const rbTwo = waitRetry([rb(NOW + 1000), rb(NOW + 5000)]);
    check('A3 多 retry_backoff 取最晚', C(rbTwo).next_retry_at_max === NOW + 5000, JSON.stringify(C(rbTwo)));
    check('A3 lock_wait 优先于 retry_backoff', C(waitRetry([{ reason: 'lock_wait', error: 'wake_lock_busy' }, rb(NOW + 1000)])).kind === 'lock_wait');
    check('A3 retry_wait JSON 非法 -> no_progress', C('retry_wait:{bad').kind === 'no_progress_wait' && C('retry_wait:{bad').parse_error === true);
    check('A3 retry_wait 空数组 -> no_progress', C('retry_wait:[]').kind === 'no_progress_wait');
  }

  section('A3.3-A3.10 daemon 消费/保留实测');
  {
    // no_actionable 真实形状
    {
      const t = makeTask('a3-noact', { phase: '待评审', waiting: '评审方(Trae)' });
      let calls = 0;
      const shape = { ok: false, code: 10, parsed: { ok: true, exitCode: 10, reason: 'no_actionable_cli_row' } };
      await tick(t.root, { now: NOW, entryRunner: () => { calls++; return shape; } });
      let st = t.readState(); const key = Object.keys(st.consumed || {})[0];
      check('A3.1 no_actionable 消费且不失败不暂停', key && st.consumed[key].resolved_noop === true && st.consumed[key].via === 'no_actionable' && !st.paused[t.itemNo] && Object.keys(st.failures || {}).length === 0 && Object.keys(st.pending || {}).length === 0, JSON.stringify(st));
      await tick(t.root, { now: NOW + 40000, entryRunner: () => { calls++; return shape; } });
      check('A3.1 稳态不再调用 entry', calls === 1, 'calls=' + calls);
    }
    // 不可恢复 plan_skip
    {
      const t = makeTask('a3-nonrec', { phase: '待评审', waiting: '评审方(Trae)' });
      const reason = waitRetry([{ reason: 'plan_skip', error: 'plan_skip:status_mismatch' }]);
      await tick(t.root, { now: NOW, entryRunner: () => ({ ok: false, code: 10, parsed: { ok: false, exitCode: 10, reason } }) });
      const st = t.readState(); const key = Object.keys(st.consumed || {})[0];
      check('A3.3 不可恢复 plan_skip 消费 via wait_no_progress', key && st.consumed[key].resolved_noop === true && st.consumed[key].via === 'wait_no_progress' && !st.paused[t.itemNo], JSON.stringify(st));
    }
    // 可恢复 plan_skip
    {
      const t = makeTask('a3-rec', { phase: '待评审', waiting: '评审方(Trae)' });
      const reason = waitRetry([{ reason: 'plan_skip', error: 'plan_skip:07_missing' }]);
      let calls = 0;
      await tick(t.root, { now: NOW, entryRunner: () => { calls++; return { ok: false, code: 10, parsed: { ok: false, exitCode: 10, reason } }; } });
      let st = t.readState(); const key = Object.keys(st.pending || {})[0];
      check('A3.4 可恢复 plan_skip 保留 pending 不失败', key && st.pending[key] && !st.failures[key] && !st.paused[t.itemNo], JSON.stringify(st));
      const nx = Date.parse(st.pending[key].next_at) + 1000;
      await tick(t.root, { now: nx, entryRunner: () => { calls++; return { ok: false, code: 10, parsed: { ok: false, exitCode: 10, reason } }; } });
      st = t.readState();
      check('A3.4 到期后再次调用 entry 且 attempts 递增', calls === 2 && st.pending[key] && st.pending[key].attempts >= 2 && !st.paused[t.itemNo], JSON.stringify({ calls, pe: st.pending[key] }));
    }
    // JSON 非法
    {
      const t = makeTask('a3-badjson', { phase: '待评审', waiting: '评审方(Trae)' });
      await tick(t.root, { now: NOW, entryRunner: () => ({ ok: false, code: 10, parsed: { ok: false, exitCode: 10, reason: 'retry_wait:{bad' } }) });
      const st = t.readState(); const key = Object.keys(st.consumed || {})[0];
      check('A3.5 retry_wait JSON 非法 -> no_progress 消费', key && st.consumed[key].via === 'wait_no_progress' && !st.paused[t.itemNo], JSON.stringify(st));
    }
    // card_generated_stop 真实形状
    {
      const t = makeTask('a3-card', { phase: '待评审', waiting: '评审方(Trae)' });
      let calls = 0;
      const card = { agent: 'Trae', prompt: '复制卡内容' };
      await tick(t.root, { now: NOW, entryRunner: () => { calls++; return { ok: true, code: 0, parsed: { ok: true, exitCode: 0, reason: 'card_generated_stop', cards: [card] } }; } });
      const st = t.readState(); const key = Object.keys(st.consumed || {})[0];
      check('A3.6 card_generated_stop 走 card_hash 且不失败', key && st.consumed[key].via === 'card_hash' && Object.keys(st.card_hashes || {}).length === 1 && calls === 1, JSON.stringify(st));
      await tick(t.root, { now: NOW + 40000, entryRunner: () => { calls++; return { ok: true, code: 0, parsed: { ok: true, exitCode: 0, reason: 'card_generated_stop', cards: [card] } }; } });
      check('A3.6 第二次稳态不重复调用', calls === 1, 'calls=' + calls);
    }
    // 真实错误 5 次仍暂停
    {
      const t = makeTask('a3-realerr', { phase: '待评审', waiting: '评审方(Trae)' });
      let now = NOW; let calls = 0;
      const shape = { ok: false, code: 1, parsed: { ok: false, exitCode: 1, reason: 'cli_row_failed:boom' } };
      await tick(t.root, { now, entryRunner: () => { calls++; return shape; } });
      for (let i = 2; i <= 5; i++) {
        const st = t.readState(); const key = Object.keys(st.pending || {})[0];
        now = Date.parse(st.pending[key].next_at) + 1000;
        await tick(t.root, { now, entryRunner: () => { calls++; return shape; } });
      }
      const st = t.readState(); const key = Object.keys(st.pending)[0];
      check('A3.7 真实错误连续 5 次累计并暂停', calls === 5 && st.failures[key].count === 5 && st.paused[t.itemNo] === true, JSON.stringify({ calls, f: st.failures[key], paused: st.paused }));
    }
    // retry_backoff + 不可恢复混合 => no_progress；+ 可恢复 => retry_backoff
    {
      const t = makeTask('a3-mixbad', { phase: '待评审', waiting: '评审方(Trae)' });
      const reason = waitRetry([{ reason: 'retry_backoff', lineNo: 1, agent: 'Trae', next_retry_at: audit.nowIso(new Date(NOW + 1000)) }, { reason: 'plan_skip', error: 'plan_skip:status_mismatch' }]);
      await tick(t.root, { now: NOW, entryRunner: () => ({ ok: false, code: 10, parsed: { ok: false, exitCode: 10, reason } }) });
      const st = t.readState(); const key = Object.keys(st.consumed || {})[0];
      check('A3.8 混合不可恢复消费', key && st.consumed[key].via === 'wait_no_progress' && !st.paused[t.itemNo], JSON.stringify(st));
    }
    {
      const t = makeTask('a3-mixok', { phase: '待评审', waiting: '评审方(Trae)' });
      const nxt = audit.nowIso(new Date(NOW + 3600000));
      const reason = waitRetry([{ reason: 'retry_backoff', lineNo: 1, agent: 'Trae', next_retry_at: nxt }, { reason: 'plan_skip', error: 'plan_skip:07_missing' }]);
      await tick(t.root, { now: NOW, entryRunner: () => ({ ok: false, code: 10, parsed: { ok: false, exitCode: 10, reason } }) });
      const st = t.readState(); const key = Object.keys(st.pending || {})[0];
      check('A3.8 混合可恢复保留 pending 且 next_at 取最晚', key && st.pending[key] && !st.failures[key] && Date.parse(st.pending[key].next_at) >= Date.parse(nxt), JSON.stringify(st.pending[key]));
    }
    // STOP_present 不被消费
    {
      const t = makeTask('a3-stop', { phase: '待评审', waiting: '评审方(Trae)' });
      await tick(t.root, { now: NOW, entryRunner: () => ({ ok: false, code: 20, parsed: { ok: false, exitCode: 20, reason: 'STOP_present' } }) });
      const st = t.readState(); const key = Object.keys(st.pending || {})[0];
      check('A3.9 STOP 不消费仍累计失败', key && !st.consumed[key] && st.failures[key] && st.failures[key].count === 1, JSON.stringify(st));
    }
  }

  // ================= A4 =================
  section('A4 待会签解锁 + cosign_handoff_failed 分类/去重实测');
  {
    // collectTriggers 待会签不等待
    const t = makeTask('a4-trig', { phase: '待会签', waiting: '评审方(Trae)' });
    t.addWake('评审方(Trae)', '评审', '待接', '会签 07-最终方案.md');
    const scan = daemon.collectTriggers(t.root, { now: NOW });
    const tv = scan.tasks.find((x) => x.task.itemNo === t.itemNo);
    check('A4 待会签 waiting_user=false 且有触发', tv && tv.waiting_user === false && tv.triggers.length > 0, JSON.stringify(tv));
    // runTickOnce 一次 + 稳态不再调 + no_actionable 消费
    let calls = 0;
    const noact = () => { calls++; return { ok: false, code: 10, parsed: { ok: true, exitCode: 10, reason: 'no_actionable_cli_row' } }; };
    await tick(t.root, { now: NOW, entryRunner: noact });
    const st = t.readState();
    check('A4 待会签 runTickOnce 调 entry 一次并消费 no_actionable', calls === 1 && Object.values(st.consumed || {}).some((x) => x.via === 'no_actionable'), JSON.stringify(st));
    await tick(t.root, { now: NOW + 40000, entryRunner: noact });
    check('A4 稳态第二次不再调用', calls === 1, 'calls=' + calls);
  }
  {
    // 07 缺失连续多 tick：真实 ensureCosignWakes 写告警去重，不暂停
    const t = makeTask('a4-07missing', { phase: '待会签', waiting: '评审方(Trae)' });
    t.addWake('评审方(Trae)', '评审', '待接', '会签 07-最终方案.md');
    let calls = 0;
    const runner = (root, itemNo) => {
      calls++;
      const task = entry.resolveTaskDir(root, itemNo);
      const h = ch.ensureCosignWakes({ projectRoot: root, task, status: sc.readStatus(t.statusFile), auditObj: audit.createAudit(t.outbox), source: 'a4' });
      return { ok: false, code: 10, parsed: { ok: false, exitCode: 10, reason: 'cosign_handoff_failed:' + (h.error || 'unknown') } };
    };
    await tick(t.root, { now: NOW, entryRunner: runner });
    for (let i = 2; i <= 3; i++) {
      const st = t.readState(); const key = Object.keys(st.pending || {})[0];
      await tick(t.root, { now: Date.parse(st.pending[key].next_at) + 1000, entryRunner: runner });
    }
    const st = t.readState(); const key = Object.keys(st.pending || {})[0];
    check('A4 07 缺失连续 3 tick 不增 ASK/failure、不暂停、pending 保留', calls === 3 && t.failures().filter((x) => x.error === '07_missing').length === 1 && askBlockCount(t.askText()) === 1 && st.pending[key] && !st.paused[t.itemNo] && !st.failures[key], JSON.stringify({ calls, f: t.failures().length, a: askBlockCount(t.askText()), pe: st.pending[key], paused: st.paused }));
    // 07 补齐后：到期恢复派发并成功推进
    write(path.join(t.itemDir, '07-最终方案.md'), '# 07-最终方案\n版本：v1\n状态：有效\n\n## 推荐\nx\n\n## 会签\n- Trae：待签\n');
    let recCalls = 0;
    const goodRunner = (root, itemNo) => {
      recCalls++;
      const h = ch.ensureCosignWakes({ projectRoot: root, task: entry.resolveTaskDir(root, itemNo), status: sc.readStatus(t.statusFile), auditObj: audit.createAudit(t.outbox), source: 'a4' });
      assert.strictEqual(h.ok, true);
      const txt = fs.readFileSync(t.statusFile, 'utf8').replace(/更新时间：.*/m, '更新时间：2026-12-24 10:06');
      fs.writeFileSync(t.statusFile, txt, 'utf8');
      return { ok: true, code: 0, parsed: { ok: true, exitCode: 0, reason: '' } };
    };
    await tick(t.root, { now: Date.parse(st.pending[key].next_at) + 1000, entryRunner: goodRunner });
    const st2 = t.readState();
    check('A4 07 补齐后恢复派发并消费 pending', recCalls === 1 && st2.consumed[key] && !st2.pending[key], JSON.stringify({ recCalls, consumed: st2.consumed[key] }));
  }
  {
    // 锁忙多 tick：audit 写入导致 advanced，也不得被消费或暂停
    const t = makeTask('a4-lock', { phase: '待会签', waiting: '评审方(Trae)' });
    t.addWake('评审方(Trae)', '评审', '待接', '会签');
    let calls = 0;
    const runner = (root) => {
      calls++;
      const a = audit.createAudit(t.outbox);
      a.log('cosign_handoff_failed', { error: 'secretary_lock_busy' });
      return { ok: true, code: 0, parsed: { ok: true, exitCode: 0, reason: 'cosign_handoff_failed:secretary_lock_busy' } };
    };
    await tick(t.root, { now: NOW, entryRunner: runner });
    for (let i = 2; i <= 3; i++) {
      const st = t.readState(); const key = Object.keys(st.pending || {})[0];
      await tick(t.root, { now: Date.parse(st.pending[key].next_at) + 1000, entryRunner: runner });
    }
    const st = t.readState(); const key = Object.keys(st.pending || {})[0];
    check('A4 锁忙多 tick 不消费不暂停（audit 写入不误判 advanced）', calls === 3 && st.pending[key] && Object.keys(st.consumed || {}).length === 0 && !st.failures[key] && !st.paused[t.itemNo], JSON.stringify({ calls, st }));
  }
  {
    // 名单非法：首次告警一次，daemon 消费不暂停
    const t = makeTask('a4-roster', { phase: '待会签', waiting: '评审方(Trae)', participants: '提案方=豆包；汇总方=dsh' });
    t.addWake('评审方(Trae)', '评审', '待接', '会签');
    write(path.join(t.itemDir, '07-最终方案.md'), '# 07-最终方案\n版本：v1\n状态：有效\n\n## 推荐\nx\n\n## 会签\n- Trae：待签\n- dsh：待签\n- WorkBuddy：待签\n');
    let calls = 0;
    const runner = (root, itemNo) => {
      calls++;
      const h = ch.ensureCosignWakes({ projectRoot: root, task: entry.resolveTaskDir(root, itemNo), status: sc.readStatus(t.statusFile), auditObj: audit.createAudit(t.outbox), source: 'a4' });
      const sub = h.error || 'unknown';
      return { ok: false, code: 10, parsed: { ok: false, exitCode: 10, reason: 'cosign_handoff_failed:' + sub } };
    };
    await tick(t.root, { now: NOW, entryRunner: runner });
    let st = t.readState();
    const key = Object.keys(st.consumed || {})[0];
    check('A4 名单非法首 tick 消费 via wait_no_progress 不失败不暂停', key && st.consumed[key].via === 'wait_no_progress' && !st.paused[t.itemNo] && !st.failures[key], JSON.stringify(st));
    const f1 = t.failures(); const ask1 = t.askText();
    check('A4 名单非法只记一次告警', f1.filter((x) => /cosign_roster_invalid/.test(x.error || '')).length === 1 && askBlockCount(ask1) === 1, JSON.stringify({ f: f1.length, a: askBlockCount(ask1) }));
    await tick(t.root, { now: NOW + 40000, entryRunner: runner });
    check('A4 名单非法消费后稳态不再调用/告警不增加', calls === 1 && t.failures().length === f1.length && askBlockCount(t.askText()) === 1, JSON.stringify({ calls, f: t.failures().length }));
  }

  // ================= A5 =================
  section('A5 R4 降级全路径合并 / 恢复 / 删除失败 / 内存兜底');
  {
    // A5.1 全返回路径合并
    const side = { schema: 'r133-daemon-degraded-v1', cursor_write_failed: true, cursor_fail_count: 4, paused_global: true, alerts: ['旧降级'], updated_at: new Date(NOW).toISOString(), updated_at_ms: NOW, clean: false };
    // missing 重建
    {
      const root = fresh('a5-missing');
      write(path.join(root, 'dialogue', 'WAKE.md'), '# WAKE\n2026-12-24 10:00:00 | 评审方(Trae) | 评审 | 第 133 条 | 已接 | 待评审 / 2026-12-24 10:00 | x\n');
      writeJson(daemon.daemonPaths(root).degraded, side);
      const r = daemon.loadStateOrRebuild(root, { now: NOW });
      check('A5.1 missing 重建路径合并侧车', r.ok && r.rebuilt && r.state.cursor_write_failed === true && r.state.cursor_fail_count === 4 && r.state.paused_global === true, JSON.stringify(r.state));
    }
    // 正常读取
    {
      const root = fresh('a5-normal');
      writeJson(daemon.daemonPaths(root).state, daemon.emptyState(NOW));
      writeJson(daemon.daemonPaths(root).degraded, side);
      const r = daemon.loadStateOrRebuild(root, { now: NOW });
      check('A5.1 正常读取路径合并侧车', r.ok && !r.rebuilt && r.state.cursor_write_failed === true && r.state.cursor_fail_count === 4 && r.state.paused_global === true, JSON.stringify(r.state));
    }
    // startup stale
    {
      const root = fresh('a5-stale');
      const stf = daemon.daemonPaths(root).state;
      writeJson(stf, daemon.emptyState(NOW - 3600000));
      const old = new Date(NOW - 3600000);
      fs.utimesSync(stf, old, old);
      write(path.join(root, 'dialogue', 'WAKE.md'), '# WAKE\n2026-12-24 09:00:00 | 评审方(Trae) | 评审 | 第 133 条 | 已接 | 待评审 / 2026-12-24 09:00 | x\n');
      writeJson(daemon.daemonPaths(root).degraded, side);
      const r = daemon.loadStateOrRebuild(root, { now: NOW, startup: true });
      check('A5.1 startup stale 重建路径合并侧车', r.ok && r.rebuilt && r.state.cursor_write_failed === true && r.state.cursor_fail_count === 4 && r.state.paused_global === true, JSON.stringify(r));
    }
    // catch 损坏
    {
      const root = fresh('a5-corrupt');
      write(path.join(root, 'dialogue', 'WAKE.md'), '# WAKE\n2026-12-24 09:00:00 | 评审方(Trae) | 评审 | 第 133 条 | 已接 | 待评审 / 2026-12-24 09:00 | x\n');
      write(path.join(root, 'dialogue', '.scheduler', 'daemon-state.json'), '{bad json');
      writeJson(daemon.daemonPaths(root).degraded, side);
      const r = daemon.loadStateOrRebuild(root, { now: NOW });
      check('A5.1 catch 损坏重建路径合并侧车', r.ok && r.rebuilt && r.state.cursor_write_failed === true && r.state.cursor_fail_count === 4 && r.state.paused_global === true, JSON.stringify(r.state));
    }
    // N1 startup stale 重建成功 + 侧车 clean:false 且 updated_at_ms > cleared
    {
      const root = fresh('a5-n1');
      const stf = daemon.daemonPaths(root).state;
      const s0 = daemon.emptyState(NOW - 3600000);
      s0.degraded_cleared_at_ms = NOW - 2000000;
      writeJson(stf, s0);
      const old = new Date(NOW - 3600000); fs.utimesSync(stf, old, old);
      write(path.join(root, 'dialogue', 'WAKE.md'), '# WAKE\n2026-12-24 09:00:00 | 评审方(Trae) | 评审 | 第 133 条 | 已接 | 待评审 / 2026-12-24 09:00 | x\n');
      writeJson(daemon.daemonPaths(root).degraded, Object.assign({}, side, { updated_at_ms: NOW - 1000000 }));
      const r = daemon.loadStateOrRebuild(root, { now: NOW, startup: true });
      check('A5-N1 startup stale 重建成功且侧车新于 cleared 仍合并', r.ok && r.rebuilt && r.state.cursor_write_failed === true && r.state.cursor_fail_count === 4 && r.state.paused_global === true, JSON.stringify(r.state));
    }
    // A5.2 写失败 2 tick 后成功
    {
      const t = makeTask('a5-recover', { phase: '待评审', waiting: '评审方(Trae)' });
      const s0 = daemon.emptyState(NOW); s0.cursor_write_failed = true; s0.cursor_fail_count = 4; s0.paused_global = true;
      t.seedState(s0);
      const badWrite = () => { throw new Error('EACCES test'); };
      const r1 = await tick(t.root, { now: NOW, writeState: badWrite, entryRunner: () => ({ ok: true, code: 0, parsed: { ok: true, reason: 'no_actionable_cli_row' } }) });
      const r2 = await tick(t.root, { now: NOW + 1000, writeState: badWrite, entryRunner: () => ({ ok: true, code: 0, parsed: { ok: true, reason: 'no_actionable_cli_row' } }) });
      check('A5.2 失败 tick 返回 degraded/dispatches 空', r1.degraded === true && r1.dispatches.length === 0 && r2.degraded === true && r2.dispatches.length === 0, JSON.stringify({ r1: r1.degraded, r2: r2.degraded }));
      check('A5.2 失败 tick paused_global 跨 tick 保持', r1.state.paused_global === true && r2.state.paused_global === true, JSON.stringify({ p1: r1.state.paused_global, p2: r2.state.paused_global }));
      const r3 = await tick(t.root, { now: NOW + 2000, entryRunner: () => ({ ok: true, code: 0, parsed: { ok: true, reason: 'no_actionable_cli_row' } }) });
      const disk = t.readState();
      const sidePath = daemon.daemonPaths(t.root).degraded;
      check('A5.2 成功 tick 后主 state 清零、侧车不存在', r3.degraded !== true && disk.cursor_write_failed === false && disk.cursor_fail_count === 0 && disk.paused_global === false && !fs.existsSync(sidePath), JSON.stringify({ disk, side: fs.existsSync(sidePath) }));
      const r4 = await tick(t.root, { now: NOW + 3000, entryRunner: () => ({ ok: true, code: 0, parsed: { ok: true, reason: 'no_actionable_cli_row' } }) });
      check('A5.2 下一 tick 不再 degraded', !r4.degraded, JSON.stringify(r4));
    }
    // A5.3 主 state 缺失 + writeDegraded 抛错 5 tick 内存兜底
    {
      const root = fresh('a5-memory');
      write(path.join(root, 'dialogue', 'WAKE.md'), '# WAKE\n2026-12-24 09:00:00 | 评审方(Trae) | 评审 | 第 133 条 | 已接 | 待评审 / 2026-12-24 09:00 | x\n');
      const badWrite = () => { throw new Error('EACCES memory'); };
      const badDegraded = () => { throw new Error('EACCES degraded'); };
      const counts = []; let paused4 = false; let paused5 = false; let allNoDispatch = true;
      for (let i = 1; i <= 5; i++) {
        const r = await tick(root, { now: NOW + i * 1000, writeState: badWrite, writeDegraded: badDegraded });
        counts.push(r.state.cursor_fail_count);
        if (r.dispatches.length !== 0) allNoDispatch = false;
        if (i === 4) paused4 = r.state.paused_global === true;
        if (i === 5) paused5 = r.state.paused_global === true;
      }
      check('A5.3 内存兜底 count 跨 tick 递增且第 4/5 tick paused', counts.join(',') === '1,2,3,4,5' && paused4 && paused5 && allNoDispatch, JSON.stringify({ counts, paused4, paused5, allNoDispatch }));
    }
    // A5.4 侧车可写跨 tick + 恢复清理
    {
      const t = makeTask('a5-sidecar', { phase: '待评审', waiting: '评审方(Trae)' });
      const s0 = daemon.emptyState(NOW); s0.cursor_write_failed = true; s0.cursor_fail_count = 1;
      t.seedState(s0);
      const badWrite = () => { throw new Error('EACCES sidecar'); };
      await tick(t.root, { now: NOW, writeState: badWrite, entryRunner: () => ({ ok: true, code: 0, parsed: { ok: true, reason: 'no_actionable_cli_row' } }) });
      const sidePath = daemon.daemonPaths(t.root).degraded;
      check('A5.4 侧车跨 tick 存在', fs.existsSync(sidePath) && JSON.parse(fs.readFileSync(sidePath, 'utf8')).cursor_write_failed === true, '');
      await tick(t.root, { now: NOW + 1000, entryRunner: () => ({ ok: true, code: 0, parsed: { ok: true, reason: 'no_actionable_cli_row' } }) });
      const disk = t.readState();
      check('A5.4 恢复后侧车清理/标志归零', !fs.existsSync(sidePath) && disk.cursor_write_failed === false && disk.cursor_fail_count === 0 && disk.paused_global === false, JSON.stringify(disk));
    }
    // A5.5 删除失败 -> 改写 clean；删除+改写都失败 -> cleared_at_ms 忽略
    {
      const t = makeTask('a5-unlinkfail', { phase: '待评审', waiting: '评审方(Trae)' });
      const s0 = daemon.emptyState(NOW); s0.cursor_write_failed = true; s0.cursor_fail_count = 4; s0.paused_global = true;
      t.seedState(s0);
      const badWrite = () => { throw new Error('EACCES'); };
      await tick(t.root, { now: NOW, writeState: badWrite, entryRunner: () => ({ ok: true, code: 0, parsed: { ok: true, reason: 'no_actionable_cli_row' } }) });
      const sidePath = daemon.daemonPaths(t.root).degraded;
      const rmThrow = () => { throw new Error('EPERM unlink'); };
      const rOk = await tick(t.root, { now: NOW + 1000, removeDegraded: rmThrow, entryRunner: () => ({ ok: true, code: 0, parsed: { ok: true, reason: 'no_actionable_cli_row' } }) });
      const disk = t.readState();
      const sideClean = fs.existsSync(sidePath) ? JSON.parse(fs.readFileSync(sidePath, 'utf8')) : null;
      check('A5.5 删除失败后改写 clean，主 state 清零', rOk.degraded !== true && disk.cursor_write_failed === false && disk.cursor_fail_count === 0 && disk.paused_global === false && sideClean && sideClean.clean === true && sideClean.cursor_write_failed === false && sideClean.paused_global === false, JSON.stringify({ disk, sideClean }));
      let calls = 0;
      t.setStatus('待评审', '评审方(Trae)', '2026-12-24 10:09');
      const rNext = await tick(t.root, { now: NOW + 2000, removeDegraded: rmThrow, entryRunner: () => { calls++; return { ok: true, code: 0, parsed: { ok: true, reason: 'no_actionable_cli_row' } }; } });
      check('A5.5 下一 tick 不复活降级且派发不被降级截空', rNext.degraded !== true && rNext.dispatches.length > 0 && calls === 1, JSON.stringify({ degraded: rNext.degraded, disp: rNext.dispatches.length, calls }));
      // 删除且改写都失败
      const t2 = makeTask('a5-unlinkfail2', { phase: '待评审', waiting: '评审方(Trae)' });
      const s1 = daemon.emptyState(NOW); s1.cursor_write_failed = true; s1.cursor_fail_count = 4; s1.paused_global = true;
      t2.seedState(s1);
      await tick(t2.root, { now: NOW, writeState: badWrite, entryRunner: () => ({ ok: true, code: 0, parsed: { ok: true, reason: 'no_actionable_cli_row' } }) });
      const sidePath2 = daemon.daemonPaths(t2.root).degraded;
      const wrThrow = () => { throw new Error('EACCES degraded rewrite'); };
      const r2 = await tick(t2.root, { now: NOW + 1000, removeDegraded: rmThrow, writeDegraded: wrThrow, entryRunner: () => ({ ok: true, code: 0, parsed: { ok: true, reason: 'no_actionable_cli_row' } }) });
      const disk2 = t2.readState();
      const sideRaw = JSON.parse(fs.readFileSync(sidePath2, 'utf8'));
      check('A5.5 删除+改写均失败仍写 clean 主 state 并保留旧侧车', r2.degraded !== true && disk2.cursor_write_failed === false && disk2.paused_global === false && disk2.degraded_cleared_at_ms > 0 && sideRaw.cursor_write_failed === true, JSON.stringify({ disk2, sideRaw }));
      let calls2 = 0;
      t2.setStatus('待评审', '评审方(Trae)', '2026-12-24 10:11');
      const r3 = await tick(t2.root, { now: NOW + 2000, removeDegraded: rmThrow, writeDegraded: wrThrow, entryRunner: () => { calls2++; return { ok: true, code: 0, parsed: { ok: true, reason: 'no_actionable_cli_row' } }; } });
      check('A5.5 旧侧车按 cleared_at_ms 被忽略，不复活降级', r3.degraded !== true && r3.state.cursor_write_failed === false && r3.state.paused_global === false && calls2 === 1, JSON.stringify({ degraded: r3.degraded, st: r3.state }));
    }
    // A5.6 mergeDegraded 优先级与单调时间戳
    {
      const root = fresh('a5-merge');
      const T1 = 1000;
      writeJson(daemon.daemonPaths(root).degraded, { cursor_write_failed: false, cursor_fail_count: 0, paused_global: false, alerts: [], updated_at_ms: T1, clean: true });
      daemon.recordDegradedState(root, { cursor_write_failed: true, cursor_fail_count: 2, paused_global: true, alerts: ['新失败'] }, { writeDegraded: () => { throw new Error('inject'); } });
      const st = { cursor_write_failed: false, cursor_fail_count: 0, paused_global: false, alerts: [], degraded_cleared_at_ms: T1 };
      const m = daemon.mergeDegraded(root, st);
      check('A5.6 侧车 clean:true 不短路内存新失败', m.cursor_write_failed === true && m.cursor_fail_count === 2 && m.paused_global === true, JSON.stringify(m));
      const rootOld = fresh('a5-merge-old');
      daemon.recordDegradedState(rootOld, { cursor_write_failed: true, cursor_fail_count: 1, paused_global: false, alerts: ['a'] }, { writeDegraded: () => { throw new Error('inject'); } });
      const cleared = daemon.nextStampMs() + 1000;
      const mOld = daemon.mergeDegraded(rootOld, { cursor_write_failed: false, cursor_fail_count: 0, paused_global: false, alerts: [], degraded_cleared_at_ms: cleared });
      check('A5.6 内存时间戳 <= cleared 被忽略', mOld.cursor_write_failed === false && mOld.cursor_fail_count === 0, JSON.stringify(mOld));
      const rootSide = fresh('a5-merge-side');
      writeJson(daemon.daemonPaths(rootSide).degraded, { cursor_write_failed: true, cursor_fail_count: 4, paused_global: true, alerts: ['x'], updated_at_ms: 1000, clean: false });
      const mSide = daemon.mergeDegraded(rootSide, { cursor_write_failed: false, cursor_fail_count: 0, paused_global: false, alerts: [], degraded_cleared_at_ms: 2000 });
      check('A5.6 侧车 updated_at_ms <= cleared 被忽略', mSide.cursor_write_failed === false && mSide.cursor_fail_count === 0, JSON.stringify(mSide));
      const a = daemon.nextStampMs(); const b = daemon.nextStampMs();
      check('A5.6 单调时间戳发生器严格递增', b > a, JSON.stringify({ a, b }));
    }
  }

  // ================= A6 =================
  section('A6 R6 main 参数校验顺序');
  {
    async function cap(argv) {
      let out = ''; let err = '';
      const ol = console.log; const oe = console.error;
      console.log = (...a) => { out += a.join(' ') + '\n'; };
      console.error = (...a) => { err += a.join(' ') + '\n'; };
      try { const code = await entry.main(argv); return { code, out, err }; } finally { console.log = ol; console.error = oe; }
    }
    const empty = fresh('a6-empty');
    const c1 = await cap(['--item', '133', '--reset-counters', '--confirm', '--actor', 'u', '--project', empty]);
    check('A6.1 控制命令缺值 -> exit2 + missing_value', c1.code === 2 && /invalid_args:missing_value:--reset-counters/.test(c1.out + c1.err) && !fs.existsSync(path.join(empty, 'dialogue', '133-调度阻断修复', 'outbox')), JSON.stringify(c1));
    const c2 = await cap(['--report', '--reset-counters', '--project', empty]);
    check('A6.2 --report + 缺值 -> 命中通用缺值 exit2', c2.code === 2 && /invalid_args:missing_value:--reset-counters/.test(c2.out + c2.err), JSON.stringify(c2));
    const c3 = await cap(['--report', '--bogus', '--project', empty]);
    check('A6.3 --report + 未知参数 -> exit2 + unknown_arg', c3.code === 2 && /invalid_args:unknown_arg:--bogus/.test(c3.out + c3.err), JSON.stringify(c3));
    const c4 = await cap(['--report', '--item', '133', '--project', empty]);
    check('A6.4 report 缺参保留专门文案', c4.code === 1 && /missing_arg:--from/.test(c4.out + c4.err) && !/invalid_args:/.test(c4.out + c4.err), JSON.stringify(c4));
    const c5 = await cap(['--regenerate-08', '--expect-hash', '--project', empty]);
    check('A6.5 regenerate-08 缺值 -> 通用缺值 exit2', c5.code === 2 && /invalid_args:missing_value:--expect-hash/.test(c5.out + c5.err), JSON.stringify(c5));
    const c6 = await cap(['--help', '--bogus', '--project', empty]);
    check('A6 help 优先 exit0 且无副作用', c6.code === 0 && /用法:/.test(c6.out) && !fs.existsSync(path.join(empty, 'dialogue', '133-调度阻断修复')) && !fs.existsSync(path.join(empty, 'tmp')), JSON.stringify(c6));
    const cUnknown = await cap(['--item', '133', '--future-flag', '--project', empty]);
    check('A6.8 合法 runTask 参数 + 未知参数早停且无副作用', cUnknown.code === 2 && /invalid_args:unknown_arg:--future-flag/.test(cUnknown.out + cUnknown.err) && !fs.existsSync(path.join(empty, 'dialogue', '133-调度阻断修复')) && !fs.existsSync(path.join(empty, 'tmp')), JSON.stringify(cUnknown));
    // M4 返工：--report 必须在 regenerate-08 之前执行；组合时 report 校验抢跑且无 audit/预算/派发副作用
    const c7 = await cap(['--report', '--item', '133', '--regenerate-08', '--project', empty]);
    check('A6.6 --report + --regenerate-08 组合：report 专门校验优先且无副作用', c7.code === 1 && /\[report\] 错误：/.test(c7.out + c7.err) && /missing_arg:--from/.test(c7.out + c7.err) && !/\[regenerate-08\]/.test(c7.out + c7.err) && !fs.existsSync(path.join(empty, 'dialogue', '133-调度阻断修复')), JSON.stringify(c7));
    const c8 = await cap(['--report', '--item', '133', '--from', '评审方(Trae)', '--stage', '待评审', '--trigger', 'user', '--regenerate-08', '--project', empty]);
    check('A6.7 --report 与 --regenerate-08 组合走 report 分支，不落 regenerate-08 副作用', c8.code === 1 && /\[report\] 错误：/.test(c8.out + c8.err) && !/\[regenerate-08\]/.test(c8.out + c8.err) && !fs.existsSync(path.join(empty, 'dialogue', '133-调度阻断修复')) && !fs.existsSync(path.join(empty, 'tmp')), JSON.stringify(c8));
    const direct = entry.validateReportArgs(entry.parseArgs(['--report', '--bogus', 'x']));
    check('A6 validateReportArgs 直接调用仍报 unknown_arg', direct.some((x) => /unknown_arg:--bogus/.test(x)), JSON.stringify(direct));
  }

  // ================= A7 =================
  section('A7 R7 resolveTaskDir 穿越/链接负例 + 控制路径 containment');
  {
    const root = fresh('a7');
    roster(root);
    write(path.join(root, 'dialogue', '132-合法任务', 'STATUS.md'), '任务：132-合法任务\n阶段：待评审\n等谁：评审方(Trae)\n更新时间：2026-12-24 10:00\n');
    write(path.join(root, 'dialogue', '001-前缀任务', 'STATUS.md'), '任务：001-前缀任务\n阶段：待评审\n等谁：评审方(Trae)\n更新时间：2026-12-24 10:00\n');
    write(path.join(root, 'tmp', 'm.json'), '{}');
    const r132 = entry.resolveTaskDir(root, '132');
    check('A7 合法数字 132 正常解析', r132.dirName === '132-合法任务' && r132.itemNo === '132', JSON.stringify(r132));
    const r001 = entry.resolveTaskDir(root, '001-前缀任务');
    check('A7 合法 001-xxx 正常解析', r001.dirName === '001-前缀任务' && r001.itemNo === '1', JSON.stringify(r001));
    const bads = ['../evil', '..\\evil', 'a/b', 'a\\b', '..', '.', '/abs/path', 'C:\\Windows\\x'];
    let allReject = true; let detail = '';
    for (const b of bads) {
      try { entry.resolveTaskDir(root, b); allReject = false; detail = 'accepted:' + b; } catch (e) { if (!/item_path_escape/.test(e.message)) { allReject = false; detail = b + '=>' + e.message; } }
    }
    check('A7 穿越/分隔符/绝对路径语法拒绝 item_path_escape', allReject, detail);
    // 直接 assertInside 断言
    check('A7 assertInside 拒绝 ../ 逃逸与绝对路径', rollback.assertInside(path.join(root, 'dialogue'), '../evil', 'item').ok === false && rollback.assertInside(path.join(root, 'dialogue'), path.join(root, 'evil'), 'item').ok === false);
    // symlink/junction 负例（平台不支持则记录 skip）
    const outside = path.join(root, 'outside-199');
    fs.mkdirSync(outside, { recursive: true });
    write(path.join(outside, 'STATUS.md'), '任务：199-外部\n阶段：待评审\n等谁：评审方(Trae)\n更新时间：2026-12-24 10:00\n');
    const link = path.join(root, 'dialogue', '199-link');
    let linked = false;
    try { fs.symlinkSync(outside, link, 'junction'); linked = true; } catch (_) { try { fs.symlinkSync(outside, link, 'dir'); linked = true; } catch (_) {} }
    if (linked) {
      let threw = false;
      try { entry.resolveTaskDir(root, '199-link'); } catch (e) { threw = /item_path_escape/.test(e.message); }
      check('A7 junction/symlink 任务目录被拒绝', threw, 'link accepted');
    } else {
      console.log('SKIP A7 当前平台无法创建 junction/symlink，保留 assertInside 直接断言');
      check('A7 无链接平台仍保底 assertInside 负例', rollback.assertInside(path.join(root, 'dialogue'), '../evil', 'item').ok === false);
    }
    // 控制命令路径 containment
    const absManifest = path.join(os.tmpdir(), 'outside-manifest-133.json');
    const rM = entry.runControlCli(root, entry.parseArgs(['--item', '132', '--rollback', '--manifest', absManifest, '--confirm', '--actor', 'u']));
    check('A7.5 绝对 --manifest -> invalid_path + absolute_path', rM.ok === false && /^invalid_path:/.test(rM.error) && /absolute_path/.test(rM.error), JSON.stringify(rM));
    const rB = entry.runControlCli(root, entry.parseArgs(['--item', '132', '--create-rollback-manifest', '--backup-dir', path.join(os.tmpdir(), 'outside-bak-133'), '--confirm', '--actor', 'u']));
    check('A7.5 绝对 --backup-dir -> invalid_path + absolute_path', rB.ok === false && /^invalid_path:/.test(rB.error) && /absolute_path/.test(rB.error), JSON.stringify(rB));
    const rT = entry.runControlCli(root, entry.parseArgs(['--item', '132', '--rollback', '--manifest', '../escape.json', '--confirm', '--actor', 'u']));
    check('A7.5 相对穿越 --manifest -> invalid_path', rT.ok === false && /^invalid_path:manifest_path_escape/.test(rT.error), JSON.stringify(rT));
    const rOk = entry.runControlCli(root, entry.parseArgs(['--item', '132', '--rollback', '--manifest', 'tmp/m.json', '--confirm', '--actor', 'u']));
    check('A7.5 项目内 manifest 路径不被误伤为 invalid_path', !/^invalid_path:/.test(String(rOk.error || '')), JSON.stringify(rOk));
    const rBok = entry.runControlCli(root, entry.parseArgs(['--item', '132', '--create-rollback-manifest', '--backup-dir', 'tmp/r133-bak', '--confirm', '--actor', 'u']));
    check('A7.5 项目内 --backup-dir 不被误伤为 invalid_path', !/^invalid_path:/.test(String(rBok.error || '')), JSON.stringify(rBok));
  }

  console.log('\nRESULT test_r133_scheduler_fixes: ' + pass + ' passed, ' + failures.length + ' failed');
  if (failures.length) { console.log('FAILED: ' + failures.join(' | ')); process.exitCode = 1; }
})().catch((e) => { console.log('FATAL: ' + (e && e.stack || e)); process.exitCode = 1; });