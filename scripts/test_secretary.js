'use strict';
// 第117条 离线测试 B：--report 分流/报告校验/消费幂等与 stale/audit 主账/派生 ledger/巡检与 T3 能力标注
// 运行：node scripts/test_secretary.js （仅 Node 内置模块；全部临时目录；0 真实 CLI/模型）
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const R = (m) => require(path.join(ROOT, 'relay', m));
const st = R('ai-state.js');
const sec = R('secretary.js');
const audit = R('audit.js');
const sc = R('scanner.js');
const entry = R('entry.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-117-b-'));
let passed = 0; const fails = [];
function test(name, fn) { try { fn(); passed++; console.log('PASS  ' + name); } catch (e) { fails.push({ name, error: e.stack || String(e) }); console.log('FAIL  ' + name + '  → ' + (e && e.message ? e.message : e)); } }
function tmp(tag) { const d = path.join(TMP, tag + '-' + Math.random().toString(36).slice(2, 8)); fs.mkdirSync(d, { recursive: true }); return d; }
function makeEnv(tag) {
  const root = tmp(tag);
  const dialogue = path.join(root, 'dialogue');
  const item = path.join(dialogue, '117-休眠唤醒机制');
  const outbox = path.join(item, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(dialogue, 'agents.json'), JSON.stringify({ agents: [{ name: 'WorkBuddy' }, { name: '豆包' }, { name: 'Trae' }, { name: 'dsh' }] }, null, 2), 'utf8');
  fs.writeFileSync(path.join(item, 'STATUS.md'), '任务：117-休眠唤醒机制\n\n阶段：待验收\n等谁：验收方(Trae)\n参与方：提案方 豆包；施工方 豆包；评审方 WorkBuddy,Trae,dsh；验收方 Trae\n上一动作：施工完成\n更新时间：2026-12-21 18:00\n', 'utf8');
  fs.writeFileSync(path.join(dialogue, 'WAKE.md'), '2026-12-21 18:00:00 | 验收方(Trae) | 验收 | 第 117 条 | 待接 | 待验收 / 2026-12-21 18:00 | 测试\n', 'utf8');
  fs.mkdirSync(path.join(item, 'outbox', 'reports'), { recursive: true });
  const task = { itemDir: item, itemNo: '117', itemLabel: '第 117 条', dirName: '117-休眠唤醒机制', dialogueDir: dialogue, outboxDir: outbox, statusFile: path.join(item, 'STATUS.md'), wakeFile: path.join(dialogue, 'WAKE.md') };
  return { root, dialogue, item, outbox, task };
}
function mkReportFile(env, rel, content) { const abs = path.join(env.root, rel); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, content, 'utf8'); return abs; }
function writeViaCli(env, extra) {
  const a = Object.assign({ item: '117', from: 'Trae', trigger: 'user', stage: '验收' }, extra || {});
  const args = ['--report', '--item', a.item, '--from', a.from, '--trigger', a.trigger, '--stage', a.stage];
  if (a.wake_id) args.push('--wake-id', a.wake_id);
  for (const r of (a.result || [])) args.push('--result', r);
  if (a.summary) args.push('--summary', a.summary);
  return entry.runReportCli(env.root, entry.parseArgs(args));
}

test('B01 M10 --report 显式解析与缺参/未知值报错；合法报告只原子写 outbox/reports（consumed:false），不抢实例锁、不改 WAKE/STATUS/预算/audit', () => {
  const env = makeEnv('report');
  mkReportFile(env, 'dialogue/117-休眠唤醒机制/04-验收-Trae.md', '# 验收\n通过\n');
  // 缺参
  const bad1 = entry.validateReportArgs(entry.parseArgs(['--report', '--item', '117']));
  assert.ok(bad1.some((x) => x.includes('--from'))); assert.ok(bad1.some((x) => x.includes('--stage')));
  const bad2 = entry.validateReportArgs(entry.parseArgs(['--report', '--item', '117', '--from', 'Trae', '--stage', '验收', '--trigger', 'weird']));
  assert.ok(bad2.some((x) => x.startsWith('bad_trigger')));
  const bad3 = entry.validateReportArgs(entry.parseArgs(['--report', '--item', '117', '--from', 'Trae', '--stage', '验收', '--trigger', 'cli']));
  assert.ok(bad3.some((x) => x.includes('wake_id_required_for_trigger:cli')));
  const bad4 = entry.runReportCli(env.root, entry.parseArgs(['--report', '--item', '117', '--from', 'Trae', '--trigger', 'user', '--stage', '验收', '--bogus', 'x']));
  assert.strictEqual(bad4.ok, false); assert.ok(/unknown_arg/.test(bad4.error));
  // --from 大小写精确
  const bad5 = writeViaCli(env, { from: 'trae' });
  assert.strictEqual(bad5.ok, false); assert.ok(/bad_agent/.test(bad5.error));
  // 合法
  const beforeWake = fs.readFileSync(env.task.wakeFile);
  const beforeStatus = fs.readFileSync(env.task.statusFile);
  const r = writeViaCli(env, { from: 'Trae', trigger: 'user', stage: '验收', result: ['dialogue/117-休眠唤醒机制/04-验收-Trae.md'], summary: 'Trae 验收完成' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.consumed, false);
  assert.ok(r.file.startsWith(path.join(env.outbox, 'reports') + path.sep));
  const disk = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  assert.strictEqual(disk.schema, sec.REPORT_SCHEMA); assert.strictEqual(disk.consumed, false); assert.strictEqual(disk.agent, 'Trae'); assert.strictEqual(disk.event_key, r.event_key);
  assert.ok(disk.result_files[0] === 'dialogue/117-休眠唤醒机制/04-验收-Trae.md');
  assert.strictEqual(Buffer.compare(beforeWake, fs.readFileSync(env.task.wakeFile)), 0, 'WAKE 不得被 --report 修改');
  assert.strictEqual(Buffer.compare(beforeStatus, fs.readFileSync(env.task.statusFile)), 0, 'STATUS 不得被 --report 修改');
  assert.strictEqual(fs.existsSync(path.join(env.outbox, 'audit.jsonl')), false, '--report 不写 audit（由消费者记账）');
  assert.strictEqual(fs.existsSync(path.join(env.outbox, 'budget.json')), false, '--report 不动预算');
  assert.strictEqual(fs.existsSync(path.join(env.outbox, 'instance.lock')), false, '--report 不抢任务实例锁');
  assert.strictEqual(fs.existsSync(path.join(env.dialogue, '.scheduler', 'ai-locks')), false, '--report 不抢 AI 锁');
  // 子进程 CLI 入口 --report --json：最前分流 exit 0，且不触发 runTask（无 audit/dispatch）
  const cp = spawnSync(process.execPath, [path.join(ROOT, 'relay', 'entry.js'), '--project', env.root, '--report', '--json', '--item', '117', '--from', 'Trae', '--trigger', 'user', '--stage', '验收', '--summary', 'cli入口'], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(cp.status, 0, cp.stderr);
  const out = JSON.parse(cp.stdout);
  assert.strictEqual(out.ok, true); assert.strictEqual(out.consumed, false);
  assert.strictEqual(fs.existsSync(path.join(env.outbox, 'audit.jsonl')), false);
  // reportWrite 关闭拒绝写
  const off = sec.writeReportEntry(env.root, { item: '117', from: 'Trae', trigger: 'user', stage: '验收', result: [] }, { switches: st.resolveSwitches({ master: true, reportWrite: false }) });
  assert.strictEqual(off.ok, false); assert.strictEqual(off.error, 'report_write_disabled');
});

test('B02 M5 消费：坏 schema/缺产物 拒收并记 failures；正常→report_received；重复同键→duplicate_ack；hash 相等→duplicate_ack；明显旧→report_superseded', () => {
  const env = makeEnv('consume');
  mkReportFile(env, 'dialogue/117-休眠唤醒机制/04-验收-Trae.md', 'v1');
  const sw = st.resolveSwitches({ master: true, reportConsume: true });
  // 坏 schema 文件直接丢进 reports
  fs.writeFileSync(path.join(env.outbox, 'reports', 'bad.json'), JSON.stringify({ schema: 'wrong' }), 'utf8');
  // 缺产物
  const miss = sec.buildReport(env.root, { item: '117', from: 'Trae', trigger: 'user', stage: '验收', result: ['dialogue/117-休眠唤醒机制/04-验收-Trae.md'], summary: '待删' });
  const missFile = path.join(env.outbox, 'reports', 'miss.json');
  fs.writeFileSync(missFile, JSON.stringify(miss.report), 'utf8');
  fs.unlinkSync(path.join(env.root, 'dialogue/117-休眠唤醒机制/04-验收-Trae.md'));
  let r = sec.consumeReports(env.root, env.task, { switches: sw, now: 1000 });
  assert.strictEqual(r.rejected, 2, JSON.stringify(r));
  const evs = audit.readJsonl(path.join(env.outbox, 'audit.jsonl'));
  const rej = evs.filter((e) => e.event === 'report_rejected');
  assert.strictEqual(rej.length, 2);
  assert.ok(rej.some((e) => e.error_code === 'bad_schema'));
  const failures = audit.readJsonl(path.join(env.outbox, 'failures.jsonl'));
  assert.strictEqual(failures.length, 2);
  assert.strictEqual(fs.readdirSync(path.join(env.outbox, 'reports')).filter((f) => f.endsWith('.json')).length, 0, '拒收文件被移入 consumed');
  // 正常
  mkReportFile(env, 'dialogue/117-休眠唤醒机制/04-验收-Trae.md', 'v1');
  const ok1 = writeViaCli(env, { trigger: 'user', stage: '验收', result: ['dialogue/117-休眠唤醒机制/04-验收-Trae.md'], summary: 'ok1' });
  r = sec.consumeReports(env.root, env.task, { switches: sw, now: 2000 });
  assert.strictEqual(r.consumed, 1, JSON.stringify(r));
  assert.ok(audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).some((e) => e.event === 'report_received' && e.event_key === ok1.event_key));
  // 同报告再写一次（同 event_key 同 hash）→ 因 audit 已有 report_received → duplicate_ack
  const ok1b = writeViaCli(env, { trigger: 'user', stage: '验收', result: ['dialogue/117-休眠唤醒机制/04-验收-Trae.md'], summary: 'ok1b' });
  assert.strictEqual(ok1b.event_key, ok1.event_key, '同结果同 stage 同 agent → 同键');
  r = sec.consumeReports(env.root, env.task, { switches: sw, now: 3000 });
  assert.strictEqual(r.duplicate, 1);
  assert.ok(audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).some((e) => e.event === 'duplicate_ack' && e.event_key === ok1.event_key));
  // 新事件（不同 stage→不同 event_key）但 status_sha256 等于当前 → 首次收到记 report_received(applied=true,status_hash_equal=true)
  const ok2 = writeViaCli(env, { trigger: 'user', stage: '复核', result: ['dialogue/117-休眠唤醒机制/04-验收-Trae.md'], summary: 'ok2' });
  assert.notStrictEqual(ok2.event_key, ok1.event_key);
  r = sec.consumeReports(env.root, env.task, { switches: sw, now: 4000 });
  assert.strictEqual(r.consumed, 1, JSON.stringify(r));
  const evs2 = audit.readJsonl(path.join(env.outbox, 'audit.jsonl'));
  assert.ok(evs2.some((e) => e.event === 'report_received' && e.event_key === ok2.event_key && e.applied === true && e.status_hash_equal === true));
  // 该新事件重复投递 → duplicate_ack
  writeViaCli(env, { trigger: 'user', stage: '复核', result: ['dialogue/117-休眠唤醒机制/04-验收-Trae.md'], summary: 'ok2b' });
  r = sec.consumeReports(env.root, env.task, { switches: sw, now: 4500 });
  assert.strictEqual(r.duplicate, 1);
  // superseded：手工报告 status_mtime 比当前 STATUS 旧 10s
  const old = sec.buildReport(env.root, { item: '117', from: 'Trae', trigger: 'user', stage: '旧报告', result: ['dialogue/117-休眠唤醒机制/04-验收-Trae.md'], summary: 'old', status_sha256: 'old-status-hash', status_mtime: new Date(Date.now() - 10000).toISOString() });
  old.report.requirement_generation = 'old-requirement-generation';
  fs.writeFileSync(path.join(env.outbox, 'reports', 'old.json'), JSON.stringify(old.report), 'utf8');
  r = sec.consumeReports(env.root, env.task, { switches: sw, now: Date.now() });
  assert.strictEqual(r.superseded, 1, JSON.stringify(r));
  assert.ok(audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).some((e) => e.event === 'report_superseded' && e.event_key === old.event_key));
  // reportConsume 未开：跳过不消费
  const rskip = sec.consumeReports(env.root, env.task, { switches: st.resolveSwitches({ master: true }), now: 5000 });
  assert.strictEqual(rskip.skipped, true);
});

test('B03 第130条 S2：同阶段仅更新时间→rebase applied；缺 requirement_generation/等待项变化→严格 superseded 保全+ASK', () => {
  const env = makeEnv('pending');
  mkReportFile(env, 'dialogue/117-休眠唤醒机制/04-验收-Trae.md', 'v1');
  const sw = st.resolveSwitches({ master: true, reportConsume: true });
  // 1) 同阶段仅更新时间变化：hash 变但 requirement_generation 不变 → rebase applied
  const rep = sec.buildReport(env.root, { item: '117', from: 'Trae', trigger: 'user', stage: '验收', result: ['dialogue/117-休眠唤醒机制/04-验收-Trae.md'], summary: 'rebased', status_sha256: 'not-current-hash' });
  rep.report.status_mtime = new Date().toISOString();
  const stPath = path.join(env.item, 'STATUS.md');
  fs.writeFileSync(stPath, fs.readFileSync(stPath, 'utf8').replace(/更新时间：.*/, '更新时间：2099-01-01 00:00'), 'utf8');
  const full = path.join(env.outbox, 'reports', 'rebased.json');
  fs.writeFileSync(full, JSON.stringify(rep.report), 'utf8');
  let r = sec.consumeReports(env.root, env.task, { switches: sw, now: Date.now(), toleranceMs: 5000 });
  assert.strictEqual(r.consumed, 1, JSON.stringify(r)); assert.strictEqual(r.superseded, 0);
  assert.ok(audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).some((e) => e.event === 'report_received' && e.same_phase_rebase === true));
  // 2) 旧报告缺 requirement_generation → 严格 superseded + 保全 + ASK
  const old = sec.buildReport(env.root, { item: '117', from: 'Trae', trigger: 'user', stage: '旧缺代际', result: ['dialogue/117-休眠唤醒机制/04-验收-Trae.md'], summary: 'old', status_sha256: 'old-status-hash', status_mtime: new Date(Date.now() - 10000).toISOString() });
  delete old.report.requirement_generation;
  fs.writeFileSync(path.join(env.outbox, 'reports', 'old-nogen.json'), JSON.stringify(old.report), 'utf8');
  r = sec.consumeReports(env.root, env.task, { switches: sw, now: Date.now() + 1000 });
  assert.strictEqual(r.superseded, 1, JSON.stringify(r));
  assert.ok(fs.existsSync(path.join(env.outbox, 'reports', 'superseded', 'old-nogen.json')), '缺代际报告保全到 superseded/');
  assert.ok(fs.readFileSync(path.join(env.item, 'ASK.md'), 'utf8').includes('old-nogen.json'));
  // 3) 等待项变化 → requirement_generation 不同 → superseded
  const rep3 = sec.buildReport(env.root, { item: '117', from: 'Trae', trigger: 'user', stage: '等待项变化', result: ['dialogue/117-休眠唤醒机制/04-验收-Trae.md'], summary: 'wait-change' });
  fs.writeFileSync(stPath, fs.readFileSync(stPath, 'utf8').replace(/等谁：.*/, '等谁：验收方(WorkBuddy)'), 'utf8');
  fs.writeFileSync(path.join(env.outbox, 'reports', 'wait-change.json'), JSON.stringify(rep3.report), 'utf8');
  r = sec.consumeReports(env.root, env.task, { switches: sw, now: Date.now() + 2000 });
  assert.strictEqual(r.superseded, 1, JSON.stringify(r));
  assert.ok(audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).some((e) => e.event === 'report_superseded' && e.reason === 'requirement_generation_mismatch' && e.preserved_path));
});

test('B07 第130条 S2 requirement_generation golden hash 夹具：字段顺序/sentinel 固定、排除更新时间/上一动作', () => {
  const g = sec.computeRequirementGeneration({
    phase_before: '待验收', waiting_before: '验收方(WorkBuddy)', expected_file: '14-验收-WorkBuddy.md',
    expected_status_sha256: 'a'.repeat(64), expected_artifact_sha256: 'b'.repeat(64), task_card_sha256: 'c'.repeat(64),
  });
  assert.strictEqual(sec.REQUIREMENT_GENERATION_SCHEMA, 'ai-consensus-requirement-generation/v1');
  assert.strictEqual(g, '2a36b0b56ec7d89064487ae04ddf4caed37b4ccda3ffa8fcd4dc7b2054e82e77', 'golden hash 固定，防实现漂移');
  const d1 = sec.statusRequirementDigest({ phase: '待验收', waiting: '验收方(WorkBuddy)', task: '130', participants: 'p', updated_at: '2026-01-01', last_action: 'a' });
  const d2 = sec.statusRequirementDigest({ phase: '待验收', waiting: '验收方(WorkBuddy)', task: '130', participants: 'p', updated_at: '2099-01-01', last_action: 'b', mtimeMs: 1 });
  assert.strictEqual(d1, d2, '更新时间/上一动作/mtime 不得进入代际');
  const d3 = sec.statusRequirementDigest({ phase: '待验收', waiting: '验收方(WorkBuddy,Trae)', task: '130', participants: 'p' });
  assert.notStrictEqual(d1, d3, '等待项变化必须改变代际');
});

test('B04 M8 audit 主账 seq 串行递增；M11 report_missing 只提醒不阻断；M12 T3 文案标非实时；巡检写 inspection', () => {
  const env = makeEnv('audit');
  const sw = st.resolveSwitches({ master: true, reportConsume: true, t3Watchdog: true });
  sec.logEvent(env.outbox, audit.createAudit(env.outbox), 'inspection', { a: 1 }, { n: 1 });
  sec.logEvent(env.outbox, audit.createAudit(env.outbox), 'dispatch', { a: 2 }, { n: 2 });
  const evs = audit.readJsonl(path.join(env.outbox, 'audit.jsonl'));
  assert.deepStrictEqual(evs.map((e) => e.seq), [1, 2]);
  const seqLast = sec.maxAuditSeq(env.outbox);
  assert.strictEqual(seqLast, 2);
  // report_missing 不阻断、只提醒、幂等
  const m1 = sec.recordReportMissing(env.root, env.task, [{ agent: 'Trae', wake_id: 'w1', stage: '验收', trigger: 'cli' }]);
  assert.strictEqual(m1.blocked, false); assert.strictEqual(m1.missing, 1);
  const m2 = sec.recordReportMissing(env.root, env.task, [{ agent: 'Trae', wake_id: 'w1', stage: '验收', trigger: 'cli' }]);
  assert.strictEqual(m2.missing, 0);
  const missEv = audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).find((e) => e.event === 'report_missing');
  assert.strictEqual(missEv.reminder_only, true); assert.strictEqual(missEv.blocks_dispatch, false);
  // T3 能力标注非实时
  const t3 = sec.t3Mode(sw);
  assert.strictEqual(t3.realtime_external, false); assert.ok(/非实时|未部署/.test(t3.text));
  const t3off = sec.t3Mode(st.resolveSwitches({ master: true }));
  assert.strictEqual(t3off.mode, 'disabled'); assert.ok(/未宣称实时/.test(t3off.text));
  // 巡检
  const insp = sec.runInspection(env.root, env.task, { switches: sw });
  assert.strictEqual(insp.ok, true); assert.strictEqual(insp.snapshot.t3.mode, 'worker_active_timer+recheck_on_wake');
  assert.ok(audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).some((e) => e.event === 'inspection' && e.t3_mode === insp.snapshot.t3.mode));
  // seq 单调
  const seqs = audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).map((e) => e.seq).filter((x) => typeof x === 'number');
  for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], 'seq 必须递增');
});

test('B05 M8 派生 views/ledger：generated 头；ledger 仅 _generated 可删可重建同 hash，非权威（audit 不变）；开关关时不写', () => {
  const env = makeEnv('gen');
  // 未开 generatedViews 不写
  const skip = sec.writeGeneratedViews(env.root, env.task, { switches: st.resolveSwitches({ master: true }), now: 1000 });
  assert.strictEqual(skip.skipped, true);
  assert.strictEqual(fs.existsSync(path.join(env.outbox, '_generated')), false);
  const sw = st.resolveSwitches({ master: true, generatedViews: true, derivedLedger: true, t3Watchdog: true });
  sec.logEvent(env.outbox, audit.createAudit(env.outbox), 'report_received', { event_key: 'k1', agent: 'Trae', seq: 1 }, { n: 1 });
  sec.logEvent(env.outbox, audit.createAudit(env.outbox), 'inspection', { a: 1 }, { n: 2 });
  const g = sec.writeGeneratedViews(env.root, env.task, { switches: sw, now: 2000 });
  assert.strictEqual(g.ok, true);
  for (const f of [g.files.progress, g.files.latestMd, g.files.latestJson]) assert.ok(fs.existsSync(f), f);
  const pm = fs.readFileSync(g.files.progress, 'utf8');
  assert.ok(pm.startsWith(sec.GEN_HEADER)); assert.ok(pm.includes('T3 说明：')); assert.ok(/非实时/.test(pm));
  const lj = JSON.parse(fs.readFileSync(g.files.latestJson, 'utf8'));
  assert.strictEqual(lj._generated, true); assert.ok(lj.user_report.includes('第 117 条进度')); assert.strictEqual(lj.t3.realtime_external, false);
  // ledger 派生：写→删→重建 同 hash；audit 不被改
  const auditPath = path.join(env.outbox, 'audit.jsonl');
  const beforeAudit = audit.sha256(fs.readFileSync(auditPath));
  const l1 = sec.deriveLedger(env.outbox, { write: true });
  const ledgerPath = path.join(env.outbox, '_generated', 'ledger.jsonl');
  assert.ok(fs.existsSync(ledgerPath));
  const h1 = audit.sha256(fs.readFileSync(ledgerPath));
  assert.strictEqual(h1, l1.sha256);
  const lt = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').map((x) => JSON.parse(x));
  assert.ok(lt.every((x) => x._generated === true));
  assert.ok(lt.some((x) => x.event === 'report_received')); assert.ok(lt.some((x) => x.event === 'inspection'));
  fs.unlinkSync(ledgerPath);
  const l2 = sec.deriveLedger(env.outbox, { write: true });
  assert.strictEqual(audit.sha256(fs.readFileSync(ledgerPath)), h1, '删后重建同 hash');
  assert.strictEqual(l2.sha256, h1);
  assert.strictEqual(audit.sha256(fs.readFileSync(auditPath)), beforeAudit, 'audit 主账不被派生改动');
});

test('B06 坏 JSON/乱 report 拒收；generated/latest 不含绝对用户路径或密钥样式；report 只带相对 POSIX 路径', () => {
  const env = makeEnv('malformed');
  const sw = st.resolveSwitches({ master: true, reportConsume: true, generatedViews: true, t3Watchdog: true });
  fs.writeFileSync(path.join(env.outbox, 'reports', 'garbage.json'), '{不是json', 'utf8');
  mkReportFile(env, 'dialogue/117-休眠唤醒机制/04-验收-Trae.md', 'ok');
  const ok = writeViaCli(env, { trigger: 'user', stage: '验收', result: ['dialogue/117-休眠唤醒机制/04-验收-Trae.md'], summary: '正常' });
  assert.strictEqual(ok.ok, true);
  const repRaw = fs.readFileSync(ok.file, 'utf8');
  const r = sec.consumeReports(env.root, env.task, { switches: sw, now: Date.now() });
  assert.strictEqual(r.rejected, 1, JSON.stringify(r)); assert.strictEqual(r.consumed, 1, JSON.stringify(r));
  const rej = audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).find((e) => e.event === 'report_rejected');
  assert.ok(rej && rej.error_code === 'bad_schema' && /json_parse/.test(rej.error));
  // 报告事件文件：只存相对 POSIX 路径，无绝对用户目录
  assert.ok(!/[A-Za-z]:\\\\/.test(repRaw) && !repRaw.includes(env.root), 'report 不得含绝对用户路径');
  assert.ok(!/api[_-]?key|sk-[a-z0-9]{8,}|bearer\s+[a-z0-9]/i.test(repRaw));
  // 派生视图 user_report：不含绝对路径/密钥样式
  const g = sec.writeGeneratedViews(env.root, env.task, { switches: sw, now: Date.now() });
  assert.strictEqual(g.ok, true);
  assert.ok(!g.user_report.includes(env.root), 'user_report 不含绝对用户路径');
  assert.ok(!/api[_-]?key|sk-[a-z0-9]{8,}|bearer\s+[a-z0-9]/i.test(g.user_report));
  assert.ok(/未部署|非实时/.test(g.user_report));
});

if (fails.length) { console.log('\nFAILED ' + fails.length + '/' + (passed + fails.length)); for (const f of fails) console.log('--- ' + f.name + '\n' + f.error); process.exitCode = 1; }
else { console.log('\n通过/总数：' + passed + '/' + passed); }
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}