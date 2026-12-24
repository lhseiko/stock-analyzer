'use strict';
// 第123条「验收原话补丁」离线验证：验收逐轮逐句硬闸 / 关键词与副本身份 / 次数门取消 / token统一账本 / 双路径拒绝无假通过
// 运行：node scripts/test_123_patch.js（仅 Node 内置模块 + 假 CLI，临时目录，0 真实 CLI/模型）
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const R = (m) => require(path.join(ROOT, 'relay', m));
const audit = R('audit.js');
const entry = R('entry.js');
const worker = R('worker.js');
const sc = R('scanner.js');
const st = R('ai-state.js');
const ACC = require('./check_acceptance_verbatim.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-123-'));
let pass = 0; const fails = [];
function test(name, fn) { try { fn(); pass++; console.log('PASS  ' + name); } catch (e) { fails.push({ name, error: e.stack || String(e) }); console.log('FAIL  ' + name + '  → ' + (e && e.message ? e.message : e)); } }
async function testAsync(name, fn) { try { await fn(); pass++; console.log('PASS  ' + name); } catch (e) { fails.push({ name, error: e.stack || String(e) }); console.log('FAIL  ' + name + '  → ' + (e && e.message ? e.message : e)); } }
const pendingAsync = [];
function testAsyncCollect(name, fn) { pendingAsync.push(async () => { try { await fn(); pass++; console.log('PASS  ' + name); } catch (e) { fails.push({ name, error: e.stack || String(e) }); console.log('FAIL  ' + name + '  → ' + (e && e.message ? e.message : e)); } }); }
function tmp(tag) { const d = path.join(TMP, tag + '-' + Math.random().toString(36).slice(2, 8)); fs.mkdirSync(d, { recursive: true }); return d; }
function writeCase(root, no, original, extra) {
  const d = path.join(root, 'dialogue', String(no).padStart(2, '0') + '-测试');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, '00-原话.md'), original, 'utf8');
  for (const [k, v] of Object.entries(extra || {})) fs.writeFileSync(path.join(d, k), v, 'utf8');
  return d;
}
function makeGoodReport() {
  return [
    '# 14-验收-Trae',
    '角色：验收方(Trae)',
    '作者：Trae',
    '时间：2026-12-23 10:00',
    '状态：有效', '',
    '## 第 1 轮',
    '- 要求句：第一条要求', '  判定：已覆盖；证据：测试输出',
    '- 要求句：第二条要求', '  判定：已覆盖；证据：测试输出',
    '## 第 2 轮',
    '- 要求句：第三条要求', '  判定：已覆盖；证据：测试输出', ''
  ].join('\n');
}
const R1_TXT = '第一条要求。第二条要求。';
const R2_TXT = '第三条要求。';
function anchorOf(t) { return `首10字=${t.slice(0, 10)} / 末10字=${t.slice(-10)} / 总字数=${t.length}`; }
const ORIGINAL2 = `# 00-原话\n\n## 第 1 轮 | 2026-12-23\n\n\`\`\`text\n${R1_TXT}\n\`\`\`\n锚点：${anchorOf(R1_TXT)}\n\n## 第 2 轮 | 2026-12-23\n\n\`\`\`text\n${R2_TXT}\n\`\`\`\n锚点：${anchorOf(R2_TXT)}\n`;

test('A1 验收脚本：逐轮逐句正例通过（14 报告）', () => {
  const root = tmp('acc-ok');
  const d = writeCase(root, 123, ORIGINAL2, { '14-验收-Trae.md': makeGoodReport() });
  const r = ACC.validateAcceptance({ caseNo: 123, root });
  assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
  assert.strictEqual(r.rounds, 2);
});
test('A2 验收脚本：缺轮非0并指出缺哪轮', () => {
  const root = tmp('acc-round');
  const rep = makeGoodReport().split('## 第 2 轮')[0];
  writeCase(root, 123, ORIGINAL2, { '14-验收-Trae.md': rep });
  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check_acceptance_verbatim.js'), '--case', '123', '--root', root], { encoding: 'utf8' });
  assert.notStrictEqual(res.status, 0);
  assert.ok(res.stdout.includes('缺第 2 轮'), res.stdout);
});
test('A3 验收脚本：同轮漏要求句必须非0并打印缺哪句', () => {
  const root = tmp('acc-sentence');
  const rep = makeGoodReport().replace('- 要求句：第二条要求\n  判定：已覆盖；证据：测试输出\n', '');
  writeCase(root, 123, ORIGINAL2, { '14-验收-Trae.md': rep });
  const r = ACC.validateAcceptance({ caseNo: 123, root });
  assert.strictEqual(r.ok, false);
  assert.ok(r.missingSentences.some((x) => x.round === 1 && x.sentence.includes('第二条要求')), JSON.stringify(r.missingSentences));
});
test('A4 验收脚本：缺判定/偏差无证据分别拒绝', () => {
  const root = tmp('acc-judge');
  writeCase(root, 123, ORIGINAL2, { '14-验收-Trae.md': makeGoodReport().replace(' 判定：已覆盖；证据：测试输出\n', '') });
  assert.strictEqual(ACC.validateAcceptance({ caseNo: 123, root }).ok, false);
  const root2 = tmp('acc-ev');
  writeCase(root2, 123, ORIGINAL2, { '14-验收-Trae.md': makeGoodReport().replace('判定：已覆盖；证据：测试输出', '判定：理解有偏差') });
  const r2 = ACC.validateAcceptance({ caseNo: 123, root: root2 });
  assert.strictEqual(r2.ok, false);
  assert.ok(r2.badEvidence.length >= 1);
});
test('A5 用户直接归档豁免：合法 11+STATUS 证据可过；非法豁免拒绝', () => {
  const root = tmp('acc-waive');
  const d = writeCase(root, 123, ORIGINAL2, {
    'STATUS.md': '阶段：已归档\n等谁：无\n备注：用户直接归档豁免，证据=11-拍板.md#用户说归档\n',
    '11-拍板.md': '第 1 次拍板\n用户原话：「先归档，未覆盖的差异留着」\n锚点：用户说归档\n时间：2026-12-23 10:00\n未覆盖差异：未按 14 报告\n'
  });
  const ok = ACC.validateAcceptance({ caseNo: 123, root, allowWaiver: true });
  assert.strictEqual(ok.ok, true, JSON.stringify(ok.errors)); assert.strictEqual(ok.waived, true);
  const root2 = tmp('acc-waive-bad');
  writeCase(root2, 123, ORIGINAL2, { 'STATUS.md': '阶段：已归档\n备注：用户直接归档豁免，证据=11-拍板.md#不存在的锚\n' });
  const bad = ACC.validateAcceptance({ caseNo: 123, root: root2, allowWaiver: true });
  assert.strictEqual(bad.ok, false);
});
test('A6 旧 check_verbatim：无锚点不得假绿；无行首-/无反引号锚点可识别', () => {
  const root = tmp('verbatim');
  const d1 = writeCase(root, 201, '# 00-原话\n\n## 第 1 轮\n\n```text\nabcdefghij\n```\n');
  let r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check_verbatim.js'), '--case', '201', '--root', root], { encoding: 'utf8' });
  assert.ok(/未声明锚点/.test(r.stdout), r.stdout);
  assert.ok(/1 处失真/.test(r.stdout), r.stdout);
  const root2 = path.join(TMP, 'verbatim2-' + Math.random().toString(36).slice(2, 8));
  writeCase(root2, 202, '# 00-原话\n\n## 第 1 轮\n\n```text\nabcdefghij\n```\n\n锚点：首10字=abcdefghij / 末10字=abcdefghij / 总字数=10\n');
  r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check_verbatim.js'), '--case', '202', '--root', root2], { encoding: 'utf8' });
  assert.ok(/锚点吻合/.test(r.stdout), r.stdout);
  assert.ok(/全部吻合/.test(r.stdout), r.stdout);
});
test('B1 技能真源与8份副本：新口径存在、旧口径清零、dsh 身份清理', () => {
  const files = [
    path.join(ROOT, 'docs/ai-consensus/SKILL.md'), path.join(ROOT, 'docs/ai-consensus/SKILL-WorkBuddy.md'), path.join(ROOT, 'docs/ai-consensus/SKILL-Trae.md'),
    '.dsh/skills/ai-consensus/SKILL.md', '../.dsh/skills/ai-consensus/SKILL.md',
    'C:/Users/16507/.workbuddy/skills/ai-consensus/SKILL.md', 'C:/Users/16507/.trae-cn/skills/ai-consensus/SKILL.md',
    'C:/Users/16507/AppData/Local/Doubao/User Data/Default/.doubao/agent_mode/workspace/.user_skills/ai-consensus/SKILL.md'
  ].map((p) => path.isAbsolute(p) ? p : path.resolve(ROOT, p));
  const banned = ['半自动模式', '用户递话或宿主轮询', '唯一唤醒手段', '只换第三行', 'WAKE` 只是台账', '禁止宣称自动触发', 'DeepSeek', '不写业务代码', '以最新修改内容为准'];
  for (const f of files) {
    assert.ok(fs.existsSync(f), '缺少副本 ' + f);
    const t = fs.readFileSync(f, 'utf8');
    for (const b of banned) assert.ok(!t.includes(b), `${path.basename(path.dirname(f))} 仍含旧口径：${b}`);
    assert.ok(t.includes('14-验收-'), '缺 14-验收');
    assert.ok(t.includes('check_acceptance_verbatim'), '缺共享硬闸');
    assert.ok(t.includes('外部 AI / 外审 AI 仅指技能覆盖范围以外'), '缺外审术语边界');
    assert.ok(t.includes('默认最多 2 轮'), '缺外审轮次上限');
    const isDsh = /\.dsh[\\/]skills/.test(f);
    const expectSelf = isDsh ? 'SELF_NAME = dsh' : (/workbuddy/i.test(f) ? 'SELF_NAME = WorkBuddy' : (/(?:\.trae-cn|SKILL-Trae)/i.test(f) ? 'SELF_NAME = Trae' : 'SELF_NAME = 豆包'));
    assert.ok(t.includes(expectSelf), `身份不匹配(${expectSelf}): ${f}`);
  }
  const drift = spawnSync(process.execPath, [path.join(ROOT, 'scripts/check_skill_drift.js'), ...files.slice(0, 5)], { encoding: 'utf8' });
  assert.strictEqual(drift.status, 0, drift.stdout + drift.stderr);
});
test('D1 次数门取消：无/旧0/全0计数均可派发；冷却/STOP仍生效；wallClock不阻断但窗口重置保留', () => {
  const b0 = audit.createEmptyBudget(0);
  assert.strictEqual(audit.canCall(b0, {}, 'Trae', new Date('2026-12-23 10:00:00')).allowed, true);
  const b = audit.createEmptyBudget(20);
  audit.recordConsume(b, 'Trae', new Date('2026-12-23 10:00:00'), { durationMs: 100 });
  const cool = audit.canCall(b, {}, 'Trae', new Date('2026-12-23 10:00:30'));
  assert.strictEqual(cool.allowed, false); assert.ok(cool.blockedBy.includes('cooldown60s'));
  assert.strictEqual(audit.canCall(b, {}, 'Trae', new Date('2026-12-23 10:01:01')).allowed, true);
  for (let i = 0; i < 40; i++) audit.recordConsume(b, 'Trae', new Date(Date.parse('2026-12-23 11:00:00') + i * 61000), {});
  const wall = audit.canCall(b, {}, 'Trae', new Date(Date.parse('2026-12-23 11:00:00') + 41 * 61000));
  assert.strictEqual(wall.allowed, true); assert.strictEqual(wall.counts.wallClockMs.blocking, false);
  assert.ok(wall.counts.perRunMax.used < 40, 'ensureWindow 15m 统计重置节拍仍保留');
});
test('D2 usage.jsonl 权威账本：call_id 去重合并、缺值不可得非0、token-usage 兼容视图一致', () => {
  const dir = tmp('usage');
  const first = audit.writeUsageMerged(dir, { call_id: 'dsh-abc', task_no: '123', wake_id: 'w1', agent: 'dsh', cli: 'dsh', exit_code: 0, input_tokens: '不可得', output_tokens: 15, cache_read_tokens: 7, total_tokens: 180, source: 'actual' });
  assert.strictEqual(first.input_tokens, '不可得');
  audit.writeUsageMerged(dir, { call_id: 'dsh-abc', input_tokens: '不可得', output_tokens: 15, total_tokens: 180, source: 'actual', note: 'merged' });
  const rows = audit.readUsage(dir);
  assert.strictEqual(rows.length, 1, '同一 call_id 只保留一条');
  assert.strictEqual(rows[0].input_tokens, '不可得');
  assert.notStrictEqual(rows[0].input_tokens, 0);
  const view = JSON.parse(fs.readFileSync(path.join(dir, 'token-usage.json'), 'utf8'));
  assert.strictEqual(view.authoritative_source, 'outbox/usage.jsonl');
  assert.strictEqual(Object.keys(view.records).length, 1);
  assert.strictEqual(Object.values(view.records)[0].actual_total_tokens, 180);
  assert.strictEqual(Object.values(view.records)[0].effective_tokens, 180);
});
testAsyncCollect('D3 usage 写失败不阻断派发（同步路径）', async () => {
  const env = makeRunEnv('usage-fail', '待评审', '评审方(Trae)', '评审');
  fs.mkdirSync(path.join(env.outbox, 'usage.jsonl'), { recursive: true });
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '123', spawn: fakeSpawn('review', c), timeoutMs: 5000 });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(c.n >= 1);
  assert.ok(fs.readFileSync(path.join(env.item, '03-评审-Trae.md'), 'utf8').includes('状态：有效'));
  assert.ok(audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).some((e) => e.event === 'usage_write_failed'));
});

function fakeSpawn(mode, counter, plain) {
  const script = path.join(TMP, 'fake123.js');
  if (!fs.existsSync(script)) {
    fs.writeFileSync(script, `'use strict';
const mode = process.argv[2];
let input=''; process.stdin.on('data',d=>input+=d); process.stdin.on('end',()=>{
  const mf=/^FILE:\\s*(.+)$/m.exec(input)||[]; const ms=/^STATUS:\\s*(.+)$/m.exec(input)||[];
  const file=(mf[1]||'').trim(); const status=(ms[1]||'').trim();
  let body;
  if (mode === 'bad-accept') body='# 验收\\n只看 07，没逐句看原话\\n';
  else if (mode === 'review') body='状态：有效\\n\\n角色：评审方\\n\\n## 原话核对\\n一致\\n\\n## 立场\\n同意\\n';
  else body='状态：有效\\n\\n## 第 1 轮\\n- 要求句：必须原话验收\\n- 判定：已覆盖\\n- 证据：测试夹具\\n';
  const text='FILE: '+file+'\\nSTATUS: '+status+'\\n'+body;
  if ((process.argv[3]||'') === 'plain') { process.stdout.write(text); process.exit(0); }
  const ev1=JSON.stringify({type:'item.completed',item:{id:'i1',type:'agent_message',text:'pong'}});
  const ev2=JSON.stringify({type:'item.completed',item:{id:'i2',type:'agent_message',text}});
  process.stdout.write(ev1+'\\n'+ev2+'\\n'); process.exit(0);
});`, 'utf8');
  }
  return (cmd, args, opts) => { if (counter) counter.n++; const { spawn } = require('child_process'); return spawn(process.execPath, [script, mode, plain ? 'plain' : 'jsonl'], opts); };
}
function makeRunEnv(tag, phase, waiting, reason) {
  const root = tmp('run-' + tag);
  const dialogue = path.join(root, 'dialogue');
  const item = path.join(dialogue, '123-验收原话补丁');
  const outbox = path.join(item, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(item, '00-原话.md'), '# 00-原话\n\n## 第 1 轮\n\n```text\n必须原话验收\n```\n\n锚点：首10字=必须原话验收 / 末10字=必须原话验收 / 总字数=6\n', 'utf8');
  fs.writeFileSync(path.join(item, '13-任务卡.md'), '# 任务卡\n', 'utf8');
  fs.writeFileSync(path.join(item, 'progress.md'), '# progress\n', 'utf8');
  const updated = '2026-12-23 10:00';
  fs.writeFileSync(path.join(item, 'STATUS.md'), `任务：123-验收原话补丁\n\n阶段：${phase}\n等谁：${waiting}\n参与方：提案方 豆包；施工方 豆包；评审方 WorkBuddy,Trae,dsh；验收方 Trae；汇总方=dsh\n上一动作：测试\n更新时间：${updated}\n`, 'utf8');
  fs.writeFileSync(path.join(dialogue, 'WAKE.md'), `2026-12-23 10:00:00 | ${waiting} | ${reason} | 第 123 条 | 待接 | ${phase} / ${updated} | 测试\n`, 'utf8');
  return { root, dialogue, item, outbox, statusFile: path.join(item, 'STATUS.md'), wakeFile: path.join(dialogue, 'WAKE.md') };
}

function makeAsyncReviewEnv(tag) {
  const env = makeRunEnv('async-' + tag, '待评审', '评审方(dsh)', '评审');
  const wid = 'w123-L1-dsh-评审';
  fs.writeFileSync(env.wakeFile, `2026-12-23 10:00:00 | 评审方(dsh) | 评审 | 第 123 条 | 派发中 | 待评审 / 2026-12-23 10:00 | wake_id=${wid}\n`, 'utf8');
  st.updateAiState(env.item, { owner: 't', task_no: '123', wake_id: wid, now: 1000 }, (d) => {
    const w = st.newWakeRecord({ wake_id: wid, task_no: '123', agent: 'dsh', role: '评审方(dsh)', reason: '评审', line_no: 1, state: '派发中' });
    w.cli_started_at = '2026-12-23T02:00:00.000Z'; d.wakes[wid] = w; return {};
  });
  const job = { schema: worker.JOB_SCHEMA, project_root: env.root, task_dir: env.item, item_no: '123', wake_id: wid, agent: 'dsh', role: '评审方(dsh)', reason: '评审', line_no: 1, skip_wake_row: false,
    action_type: 'review_submit', expected_file: '03-评审-dsh.md', exp: { phase: '待评审', waiting: '评审方(WorkBuddy,Trae)', statusText: '待评审 / 评审方(WorkBuddy,Trae)' },
    phase_before: '待评审', waiting_before: '评审方(dsh)', status_file: env.statusFile, wake_file: env.wakeFile, original_file: path.join(env.item, '00-原话.md'),
    status_sha256_at_dispatch: audit.sha256(fs.readFileSync(env.statusFile)), status_mtime_at_dispatch: fs.statSync(env.statusFile).mtimeMs, cli_name: 'dsh', cwd: env.root, dsh_session_root: path.join(env.root, 'no-dsh-sessions') };
  const wd = path.join(env.outbox, 'workers', wid); fs.mkdirSync(wd, { recursive: true });
  const stdout = 'FILE: 03-评审-dsh.md\nSTATUS: 待评审 / 评审方(WorkBuddy,Trae)\n状态：有效\n\n角色：评审方\n\n## 原话核对\n一致\n\n## 立场\n同意\n';
  fs.writeFileSync(path.join(wd, 'stdout.log'), stdout, 'utf8');
  const event = { schema: worker.WORKER_EVENT_SCHEMA, event: 'worker_finished', wake_id: wid, task_no: '123', agent: 'dsh', exit_code: 0, stdout_log: path.join(wd, 'stdout.log'), started_at: '2026-12-23T02:00:00.000Z', ended_at: '2026-12-23T02:00:04.000Z' };
  fs.writeFileSync(path.join(wd, 'event.json'), JSON.stringify(event), 'utf8');
  fs.mkdirSync(path.join(env.outbox, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(env.outbox, 'jobs', wid + '.json'), JSON.stringify(job), 'utf8');
  const task = { itemDir: env.item, itemNo: '123', itemLabel: '第 123 条', dirName: '123-验收原话补丁', dialogueDir: env.dialogue, outboxDir: env.outbox, statusFile: env.statusFile, wakeFile: env.wakeFile };
  return Object.assign({}, env, { wid, job, event, task });
}

testAsyncCollect('A7 同步路径硬闸：验收报告未逐句覆盖原话 → STATUS 不归档、拒绝候选进 rejected/ + ASK', async () => {
  const env = makeRunEnv('reject-sync', '待验收', '验收方(Trae)', '验收');
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '123', spawn: fakeSpawn('bad-accept', c), timeoutMs: 5000 });
  assert.strictEqual(r.ok, false);
  assert.ok(r.reason.includes('gate:acceptance_verbatim_reject'), JSON.stringify({ reason: r.reason, results: r.results }));
  assert.ok(sc.readStatus(env.statusFile).phase === '待验收', 'STATUS 不得写已归档');
  const rejDir = path.join(env.outbox, 'reports', 'rejected');
  const rejFiles = fs.readdirSync(rejDir).filter((x) => x.includes('14-验收-Trae.md'));
  assert.ok(rejFiles.length >= 1, '拒绝候选应进 outbox/reports/rejected/');
  assert.ok(fs.readFileSync(path.join(rejDir, rejFiles[0]), 'utf8').includes('硬闸拒绝'));
  assert.strictEqual(fs.existsSync(path.join(env.item, '14-验收-Trae.md')), false, '不生成正式 14');
  assert.ok(fs.readFileSync(path.join(env.item, 'ASK.md'), 'utf8').includes('acceptance_verbatim_reject'));
  assert.ok(audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).some((e) => e.event === 'acceptance_verbatim_reject'));
});

testAsyncCollect('A8 异步路径硬闸：worker 消费验收通过事件同样拒绝，不写已归档', async () => {
  const env = makeRunEnv('reject-async', '待验收', '验收方(Trae)', '验收');
  const wid = 'w123-L1-Trae-验收';
  fs.writeFileSync(env.wakeFile, `2026-12-23 10:00:00 | 验收方(Trae) | 验收 | 第 123 条 | 派发中 | 待验收 / 2026-12-23 10:00 | wake_id=${wid}\n`, 'utf8');
  st.updateAiState(env.item, { owner: 't', task_no: '123', wake_id: wid, now: 1000 }, (d) => { d.wakes[wid] = st.newWakeRecord({ wake_id: wid, task_no: '123', agent: 'Trae', role: '验收方(Trae)', reason: '验收', line_no: 1, state: '派发中' }); return {}; });
  const job = { schema: worker.JOB_SCHEMA, project_root: env.root, task_dir: env.item, item_no: '123', wake_id: wid, agent: 'Trae', role: '验收方(Trae)', reason: '验收', line_no: 1, skip_wake_row: false,
    action_type: 'acceptance_submit', expected_file: '14-验收-Trae.md', exp: { acceptance: true, passStatus: '已归档 / 无', passPhase: '已归档', passWaiting: '无', failStatus: '待执行 / 施工方(豆包)', failPhase: '待执行', failWaiting: '施工方(豆包)' },
    phase_before: '待验收', waiting_before: '验收方(Trae)', status_file: env.statusFile, wake_file: env.wakeFile, original_file: path.join(env.item, '00-原话.md'),
    status_sha256_at_dispatch: audit.sha256(fs.readFileSync(env.statusFile)), status_mtime_at_dispatch: fs.statSync(env.statusFile).mtimeMs, cli_name: 'traecli' };
  const wd = path.join(env.outbox, 'workers', wid); fs.mkdirSync(wd, { recursive: true });
  const bad = 'FILE: 14-验收-Trae.md\nSTATUS: 已归档 / 无\n状态：有效\n\n# 验收\n只看 07，没逐句看原话\n';
  fs.writeFileSync(path.join(wd, 'stdout.log'), JSON.stringify({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: bad } }) + '\n', 'utf8');
  fs.writeFileSync(path.join(wd, 'event.json'), JSON.stringify({ schema: worker.WORKER_EVENT_SCHEMA, event: 'worker_finished', wake_id: wid, task_no: '123', agent: 'Trae', exit_code: 0, stdout_log: path.join(wd, 'stdout.log'), ended_at: st.iso(3000) }), 'utf8');
  fs.mkdirSync(path.join(env.outbox, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(env.outbox, 'jobs', wid + '.json'), JSON.stringify(job), 'utf8');
  const task = { itemDir: env.item, itemNo: '123', itemLabel: '第 123 条', dirName: '123-验收原话补丁', dialogueDir: env.dialogue, outboxDir: env.outbox, statusFile: env.statusFile, wakeFile: env.wakeFile };
  const r = worker.consumeWorkerEvents(env.root, task, { switches: st.resolveSwitches({ master: true, asyncDispatch: true, reportConsume: true }), now: 4000 });
  assert.strictEqual(r.failed, 1, JSON.stringify(r));
  assert.ok(sc.readStatus(env.statusFile).phase === '待验收', '异步路径不得写已归档');
  const rejDir = path.join(env.outbox, 'reports', 'rejected');
  const rejFiles = fs.existsSync(rejDir) ? fs.readdirSync(rejDir).filter((x) => x.includes('14-验收-Trae.md')) : [];
  assert.ok(rejFiles.length >= 1, '拒绝候选应进 outbox/reports/rejected/');
  assert.ok(fs.readFileSync(path.join(rejDir, rejFiles[0]), 'utf8').includes('硬闸拒绝'));
  assert.strictEqual(fs.existsSync(path.join(env.item, '14-验收-Trae.md')), false, '不写正式 14');
  assert.ok(fs.readFileSync(path.join(env.item, 'ASK.md'), 'utf8').includes('acceptance_verbatim_reject'));
  assert.ok(audit.readJsonl(path.join(env.outbox, 'audit.jsonl')).some((e) => e.event === 'acceptance_verbatim_reject'));
});

testAsyncCollect('D4 异步 dsh worker_finished：usage.jsonl 恰 1 条且字段正确（input_tokens=不可得），重复事件/同 call_id 不重复记', async () => {
  const f = makeAsyncReviewEnv('dsh-ok');
  const sw = st.resolveSwitches({ master: true, asyncDispatch: true, reportConsume: true });
  const r1 = worker.consumeWorkerEvents(f.root, f.task, { switches: sw, now: 5000 });
  assert.strictEqual(r1.consumed, 1, JSON.stringify(r1));
  let rows = audit.readUsage(f.outbox);
  assert.strictEqual(rows.length, 1, JSON.stringify(rows));
  assert.ok(String(rows[0].call_id).startsWith('dsh-'), rows[0].call_id);
  assert.strictEqual(rows[0].agent, 'dsh'); assert.strictEqual(rows[0].cli, 'dsh');
  assert.strictEqual(rows[0].task_no, '123'); assert.strictEqual(rows[0].wake_id, f.wid);
  assert.strictEqual(rows[0].input_tokens, '不可得'); assert.notStrictEqual(rows[0].input_tokens, 0);
  assert.strictEqual(rows[0].output_tokens, '不可得'); assert.strictEqual(rows[0].total_tokens, '不可得');
  assert.strictEqual(rows[0].status, 'ok'); assert.strictEqual(rows[0].exit_code, 0);
  const r2 = worker.consumeWorkerEvents(f.root, f.task, { switches: sw, now: 6000 });
  assert.strictEqual(r2.duplicate, 1, JSON.stringify(r2));
  const again = worker.recordWorkerUsageOnce(f.job, f.task, f.event, { now: 7000 });
  assert.strictEqual(again.skipped, true, JSON.stringify(again));
  rows = audit.readUsage(f.outbox);
  assert.strictEqual(rows.length, 1, '同一 call_id 只留一条');
  assert.ok(fs.existsSync(path.join(f.item, '03-评审-dsh.md')));
  assert.ok(st.loadAiState(f.item, '123').wakes[f.wid].event_consumed_at, '事件已消费');
});
testAsyncCollect('D5 异步 usage 写失败（usage.jsonl 为目录）：事件仍被消费、WAKE/文件落盘、audit 有 usage_write_failed', async () => {
  const f = makeAsyncReviewEnv('dsh-usage-fail');
  fs.mkdirSync(path.join(f.outbox, 'usage.jsonl'), { recursive: true });
  const sw = st.resolveSwitches({ master: true, asyncDispatch: true, reportConsume: true });
  const r = worker.consumeWorkerEvents(f.root, f.task, { switches: sw, now: 5000 });
  assert.strictEqual(r.consumed, 1, JSON.stringify(r));
  assert.ok(fs.existsSync(path.join(f.item, '03-评审-dsh.md')), '产物仍落盘');
  assert.ok(st.loadAiState(f.item, '123').wakes[f.wid].event_consumed_at, '事件仍被消费');
  assert.ok(fs.readFileSync(f.wakeFile, 'utf8').includes('| 已接 |'), 'WAKE 仍写回已接');
  const evs = audit.readJsonl(path.join(f.outbox, 'audit.jsonl'));
  assert.ok(evs.some((e) => e.event === 'usage_write_failed' && e.wake_id === f.wid && /EISDIR|directory|usage\.jsonl/i.test(String(e.error || ''))), JSON.stringify(evs.filter((e) => e.event === 'usage_write_failed')));
  assert.ok(evs.some((e) => e.event === 'worker_event_consumed' && e.ok === true), 'worker 事件消费成功');
});
testAsyncCollect('D6 同步 router dsh 路径（fakeSpawn）：usage.jsonl 落 1 条且 input_tokens=不可得', async () => {
  const env = makeRunEnv('sync-dsh', '待评审', '评审方(dsh)', '评审');
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '123', spawn: fakeSpawn('review', c, true), timeoutMs: 5000, maxSteps: 1 });
  assert.strictEqual(r.ok, true, JSON.stringify({ reason: r.reason, results: r.results }));
  assert.ok(c.n >= 1, '应调用 fakeSpawn');
  const rows = audit.readUsage(env.outbox);
  assert.strictEqual(rows.length, 1, JSON.stringify(rows));
  assert.ok(String(rows[0].call_id).startsWith('dsh-'), rows[0].call_id);
  assert.strictEqual(rows[0].cli, 'dsh'); assert.strictEqual(rows[0].agent, 'dsh');
  assert.strictEqual(rows[0].input_tokens, '不可得'); assert.notStrictEqual(rows[0].input_tokens, 0);
  assert.ok(fs.existsSync(path.join(env.item, '03-评审-dsh.md')));
});
test('C1 外审止损三情景模拟记录：连续2轮无进展/同阻断改后重复/意见自相矛盾挪目标均触发停止复制+暂停+A/B/C，且与 SKILL 规则一致', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'docs/ai-consensus/SKILL.md'), 'utf8');
  for (const s of ['默认最多 2 轮', '连续 2 轮既未通过也无新增可执行阻断项', '同一阻断项已按 `12-外审回复.md` 逐条处理并附证据锚点', '意见自相矛盾、不断扩范围挪目标', '停止让用户继续复制', 'STATUS 转 `暂停 / 等用户`', 'A/B/C 选项']) assert.ok(skill.includes(s), 'SKILL 缺规则：' + s);
  const sim = fs.readFileSync(path.join(ROOT, 'dialogue/123-验收原话补丁/outbox/stop-loss-simulation-123.md'), 'utf8');
  const secs = sim.split(/^## 情景 /m).slice(1);
  assert.strictEqual(secs.length, 3, '应有三情景模拟');
  secs.forEach((sec, i) => {
    for (const s of ['触发止损', '停止复制', '暂停 / 等用户', 'A/B/C']) assert.ok(sec.includes(s), `情景 ${i + 1} 缺 ${s}`);
  });
  assert.ok(sim.includes('连续 2 轮既未通过也无新增可执行阻断项'));
  assert.ok(sim.includes('同一阻断项') && sim.includes('无新验收口径'));
  assert.ok(sim.includes('自相矛盾') && sim.includes('挪目标'));
});
test('B2 关键词全扫结果表：8 副本禁用旧词全 0；04-验收仅 2 处/份历史兼容说明并销账', () => {
  const files = [
    path.join(ROOT, 'docs/ai-consensus/SKILL.md'), path.join(ROOT, 'docs/ai-consensus/SKILL-WorkBuddy.md'), path.join(ROOT, 'docs/ai-consensus/SKILL-Trae.md'),
    path.resolve(ROOT, '.dsh/skills/ai-consensus/SKILL.md'), path.resolve(ROOT, '../.dsh/skills/ai-consensus/SKILL.md'),
    'C:/Users/16507/.workbuddy/skills/ai-consensus/SKILL.md', 'C:/Users/16507/.trae-cn/skills/ai-consensus/SKILL.md',
    'C:/Users/16507/AppData/Local/Doubao/User Data/Default/.doubao/agent_mode/workspace/.user_skills/ai-consensus/SKILL.md'
  ];
  const banned = ['半自动', '用户递话', '禁止宣称自动触发', '只是台账', '四行卡', 'DeepSeek', '唯一唤醒手段', '只换第三行', '不写业务代码', '第四方', '轮询', '以最新修改内容为准'];
  for (const f of files) {
    const t = fs.readFileSync(f, 'utf8');
    for (const b of banned) assert.strictEqual(t.split(b).length - 1, 0, `${f} 命中旧词 ${b}`);
    assert.strictEqual(t.split('04-验收').length - 1, 2, `${f} 的 04-验收 应为 2 处历史兼容说明`);
  }
  const scanDoc = fs.readFileSync(path.join(ROOT, 'dialogue/123-验收原话补丁/outbox/keyword-scan-123.md'), 'utf8');
  for (let i = 1; i <= 8; i++) assert.ok(scanDoc.includes('| ' + i + ' |'), '扫描表缺第 ' + i + ' 份副本');
  for (const b of banned) assert.ok(scanDoc.includes(b), '扫描表缺关键词 ' + b);
  assert.ok(scanDoc.includes('04-验收') && scanDoc.includes('历史兼容'));
});

(async function main() {
  await testAsync_pending();
  console.log('\n通过/总数：' + pass + '/' + (pass + fails.length));
  if (fails.length) {
    console.log('FAILURES:');
    for (const f of fails) console.log('--- ' + f.name + '\n' + f.error);
    process.exitCode = 1;
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
})();

async function testAsync_pending() {
  for (const p of pendingAsync) { await p(); }
}