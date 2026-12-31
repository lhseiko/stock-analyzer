#!/usr/bin/env node
/**
 * test_136_acceptance_format.js — 第136条 S6 专项断言
 * 覆盖：验收 format 完整契约与精确状态串、packet 两类状态说明且 ok:true、
 * rejected 候选按条件注入 files/cardReadFiles、同步/异步对已有 14 追加新段并通过硬闸、
 * 旧段历史拒绝标记不污染最新段、不通过验收顶部状态精确触发待执行 / 施工方(...)。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const pk = require('../relay/packet');
const wr = require('../relay/writer');
const router = require('../relay/router');
const entry = require('../relay/entry');
const wk = require('../relay/worker');
const S = require('../relay/scheduler-v16');
const sc = require('../relay/scanner');
const audit = require('../relay/audit');
const cv = require('../scripts/check_acceptance_verbatim');

let passed = 0; const fails = [];
function test(name, fn) { try { fn(); passed++; console.log('PASS  ' + name); } catch (e) { fails.push({ name, error: e.stack || String(e) }); console.log('FAIL  ' + name + '  → ' + (e && e.message ? e.message : e)); } }
async function testAsync(name, fn) { try { await fn(); passed++; console.log('PASS  ' + name); } catch (e) { fails.push({ name, error: e.stack || String(e) }); console.log('FAIL  ' + name + '  → ' + (e && e.message ? e.message : e)); } }
function tmp(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r136-' + tag + '-')); return d; }
function anchor(t) { return `首10字=${t.slice(0, 10)} / 末10字=${t.slice(-10)} / 总字数=${t.length}`; }

const R1 = '反复出现格式问题无法验收，这个有没有记录下来？';
const R2 = '立。完成135后，就推进.';
const R3 = '按方案执行';
function originalMd() {
  return `# 00-原话\n\n## 第 1 轮\n\n\`\`\`text\n${R1}\n\`\`\`\n锚点：${anchor(R1)}\n\n## 第 2 轮\n\n\`\`\`text\n${R2}\n\`\`\`\n锚点：${anchor(R2)}\n\n## 第 3 轮\n\n\`\`\`text\n${R3}\n\`\`\`\n锚点：${anchor(R3)}\n`;
}
function reportBody(tag) {
  return `角色：验收方\n作者：Trae\n时间：2026-12-26 00:40\n状态：有效\n结论：通过\n流程状态：验收通过（已归档 / 无）\n## 第 1 轮\n- 反复出现格式问题无法验收 → 已覆盖；证据：relay/entry.js L${tag || 409}\n- 这个有没有记录下来 → 已覆盖；证据：dialogue/136-验收格式根治/STATUS.md\n## 第 2 轮\n- 完成135后 → 已覆盖；证据：dialogue/135-验收-Trae.md\n- 就推进. → 已覆盖；证据：dialogue/136-验收格式根治/11-拍板.md\n## 第 3 轮\n- 按方案执行 → 已覆盖；证据：dialogue/136-验收格式根治/11-拍板.md\n`;
}
function baseStatus(phase, waiting) {
  return `任务：136-验收格式根治\n阶段：${phase}\n等谁：${waiting}\n参与方：提案方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=dsh；施工方=豆包；验收方=Trae；外审联络方=豆包\n上一动作：施工完成，待验收\n更新时间：2026-12-26 00:35\n`;
}
function makeProject(tag) {
  const root = tmp(tag);
  const dir = path.join(root, 'dialogue', '136-验收格式根治');
  const outbox = path.join(dir, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(dir, '00-原话.md'), originalMd(), 'utf8');
  fs.writeFileSync(path.join(dir, '13-任务卡.md'), '# 13-任务卡\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'progress.md'), '# progress\n', 'utf8');
  fs.writeFileSync(path.join(dir, '07-最终方案.md'), '# 07-最终方案\n', 'utf8');
  fs.writeFileSync(path.join(dir, '11-拍板.md'), '# 11-拍板\n用户原话：按方案执行\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'STATUS.md'), baseStatus('待验收', '验收方(Trae)'), 'utf8');
  fs.writeFileSync(path.join(dir, '09-接力包.md'), '# 09-接力包\n', 'utf8');
  fs.writeFileSync(path.join(root, 'dialogue', 'WAKE.md'), '2026-12-26 00:35:00 | 验收方(Trae) | 验收 | 第 136 条 | 待接 | 待验收 / 2026-12-26 00:35 | 测试行\n', 'utf8');
  // 146：旧任务走 legacy 白名单（仅 task_no + 11 整文件哈希两项条件），并给临时项目提供 CLI 名册
  fs.mkdirSync(path.join(root, 'relay'), { recursive: true });
  const boardHash = audit.sha256(fs.readFileSync(path.join(dir, '11-拍板.md')));
  fs.writeFileSync(path.join(root, 'relay', 'test-gate-legacy.json'), JSON.stringify({ version: 1, tasks: [{ task_no: '136', board_sha256: boardHash }] }, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(root, 'dialogue', 'agents.json'), JSON.stringify({ agents: [
    { name: '豆包', roles: ['proposer', 'builder'], cli: null },
    { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: 'traecli' },
    { name: 'WorkBuddy', roles: ['reviewer'], cli: null },
    { name: 'dsh', roles: ['reviewer', 'summarizer', 'budget_approver'], cli: null }
  ] }, null, 2) + '\n', 'utf8');
  return { root, dir, outbox };
}
function makeActx(env) {
  const task = entry.resolveTaskDir(env.root, '136');
  const status = sc.readStatus(path.join(env.dir, 'STATUS.md'));
  const auditObj = audit.createAudit(env.outbox);
  const ctx = entry.buildActionContext({
    task, row: { reason: '验收', lineNo: 1 }, agent: 'Trae', status, now: Date.now(),
    originalFile: path.join(env.dir, '00-原话.md'), wakeFile: path.join(env.root, 'dialogue', 'WAKE.md'),
    statusFile: path.join(env.dir, 'STATUS.md'), outboxDir: env.outbox, auditObj, projectRoot: env.root, opts: {}
  });
  return Object.assign(ctx, {
    cwd: env.root, projectRoot: env.root, statusFile: path.join(env.dir, 'STATUS.md'),
    originalFile: path.join(env.dir, '00-原话.md'), budget: audit.loadBudget(env.outbox, { approvedTotal: 10 }),
    audit: auditObj
  });
}
function makeFakeCli() {
  const dir = tmp('fakecli');
  const script = path.join(dir, 'fake.js');
  fs.writeFileSync(script, `'use strict';
const fs = require('fs');
let input = '';
process.stdin.on('data', (d) => { input += d.toString('utf8'); });
process.stdin.on('end', () => {
  if (process.env.CAPTURE_PACKET) fs.writeFileSync(process.env.CAPTURE_PACKET, input, 'utf8');
  const text = fs.readFileSync(process.env.FAKE_REPLY_FILE, 'utf8');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text } }) + '\\n');
  process.exit(0);
});
`, 'utf8');
  return script;
}
const FAKE_SCRIPT = makeFakeCli();
function spawnFake(capturePath, replyPath) {
  return (cmd, args, opts) => spawn(process.execPath, [FAKE_SCRIPT], {
    cwd: opts.cwd, windowsHide: true, stdio: opts.stdio,
    env: Object.assign({}, opts.env || process.env, { CAPTURE_PACKET: capturePath, FAKE_REPLY_FILE: replyPath })
  });
}
function assertFormatContract(packetText, label) {
  for (const needle of ['状态：有效', '流程状态', '第 N 轮', '就推进.', '--stdin', '已覆盖', '不得自写验收标题', 'STATUS: 已归档 / 无', 'STATUS: 待执行 / 施工方(豆包)', '## 硬闸拒绝', '不得自行改业务文件']) {
    assert.ok(packetText.includes(needle), `${label} 缺少契约串：${needle}`);
  }
  assert.ok(!packetText.includes('待执行 / 等施工方'), `${label} 含错误状态串 待执行 / 等施工方`);
  assert.ok(!packetText.includes('待验收 / 等验收方'), `${label} 含错误状态串 待验收 / 等验收方`);
  assert.ok(packetText.includes('顶部 STATUS:'), `${label} 缺两类状态区分说明`);
  assert.ok(packetText.includes('正文标准文件头的「状态：」'), `${label} 缺两类状态区分说明`);
}

(async function main() {
  test('136-S1/S2 验收 format 契约、精确状态串、packet 两类状态说明且 buildPacket ok:true', () => {
    const env = makeProject('packet');
    const ctx = makeActx(env);
    const fmt = ctx.format;
    for (const needle of ['状态：有效', '流程状态', '第 N 轮', '就推进.', '--stdin', '已覆盖', '不得自写验收标题', '报告头模板', '## 硬闸拒绝', '不得自行改业务文件', '不得改真实 STATUS.md/WAKE']) {
      assert.ok(fmt.includes(needle), 'format 缺：' + needle);
    }
    assert.ok(!/待执行 \/ 等施工方/.test(fmt), 'format 不得含等施工方');
    assert.ok(!/待验收 \/ 等验收方/.test(fmt), 'format 不得含等验收方');
    const rounds = pk.readOriginalRounds(path.join(env.dir, '00-原话.md'));
    const packet = pk.buildPacket({
      projectLabel: 'stock-analyzer', dialogueRel: 'dialogue/136-验收格式根治', item: '136', role: '验收方',
      targetAgent: 'Trae', files: ctx.files, originalRounds: rounds,
      expectedFile: '14-验收-Trae.md', expectedStatus: null,
      statusOptions: ['已归档 / 无', '待执行 / 施工方(豆包)'],
      forbidden: ['不得写业务代码', '不得改真实 WAKE/STATUS'], format: fmt
    });
    assert.strictEqual(packet.ok, true, packet.error || 'packet should ok');
    assert.ok(packet.text.includes('顶部 STATUS:') && packet.text.includes('正文标准文件头的「状态：」'), 'packet 两类状态说明缺失');
    assert.ok(packet.text.includes('「已归档 / 无」「待执行 / 施工方(...)」不得写进正文「状态：」行'), 'packet 缺状态混写禁令');
    assertFormatContract(packet.text, 'buildPacket');
  });

  test('136-S5 rejected 最新候选按条件注入 files/cardReadFiles，无候选不注入', () => {
    const env = makeProject('rejected');
    const ctx0 = makeActx(env);
    assert.ok(!ctx0.files.some((f) => f.includes('outbox/reports/rejected/')), '无 rejected 不应注入');
    const rejDir = path.join(env.outbox, 'reports', 'rejected');
    fs.mkdirSync(rejDir, { recursive: true });
    const older = path.join(rejDir, '20261226-old-14-验收-Trae.md');
    const newer = path.join(rejDir, '20261226-new-14-验收-Trae.md');
    fs.writeFileSync(older, '旧拒收\n## 硬闸拒绝\n- 旧错误\n', 'utf8');
    fs.writeFileSync(newer, '新拒收\n## 硬闸拒绝\n- 缺证据\n', 'utf8');
    const now = Date.now() / 1000;
    fs.utimesSync(older, now - 100, now - 100);
    fs.utimesSync(newer, now, now);
    const ctx = makeActx(env);
    const rel = 'dialogue/136-验收格式根治/outbox/reports/rejected/20261226-new-14-验收-Trae.md';
    assert.ok(ctx.files.includes(rel), 'files 应含最新 rejected：' + ctx.files.join(','));
    const task = entry.resolveTaskDir(env.root, '136');
    const cardFiles = entry.cardReadFiles(env.root, task, { reason: '验收' }, '待验收');
    assert.ok(cardFiles.includes(rel), 'cardReadFiles 应含最新 rejected：' + cardFiles.join(','));
    const rounds = pk.readOriginalRounds(path.join(env.dir, '00-原话.md'));
    const packet = pk.buildPacket({
      projectLabel: 'stock-analyzer', dialogueRel: 'dialogue/136-验收格式根治', item: '136', role: '验收方',
      targetAgent: 'Trae', files: ctx.files, originalRounds: rounds, expectedFile: '14-验收-Trae.md',
      expectedStatus: null, statusOptions: ['已归档 / 无', '待执行 / 施工方(豆包)'],
      forbidden: ['不得写业务代码', '不得改真实 WAKE/STATUS'], format: ctx.format
    });
    assert.strictEqual(packet.ok, true, packet.error);
    assert.ok(packet.text.includes(rel), 'packet 应列出 rejected 候选路径');
  });

  await testAsync('136-S4 同步路径：已有 14 第二次验收追加新段、不报 target_exists_diff_hash、旧拒绝段不污染最新段且硬闸通过', async () => {
    const env = makeProject('sync');
    const old14 = path.join(env.dir, '14-验收-Trae.md');
    fs.writeFileSync(old14, `<!-- relay-provenance: cli=traecli; time=2026-12-26 00:20:00; stdout_sha256=a; body_sha256=b -->\n## 第 1 次验收/复验\n\n<!-- relay-result: wake_id=w-old; round=1; body_sha256=b; task_no=136; file=14-验收-Trae.md -->\n- wake_id：w-old\n\n${reportBody(401)}\n## 硬闸拒绝（check_acceptance_verbatim）\n- 历史旧拒绝标记\n`, 'utf8');
    fs.writeFileSync(path.join(env.dir, 'STATUS.md'), baseStatus('待验收', '验收方(Trae)'), 'utf8');
    const ctx = makeActx(env);
    const captures = tmp('capsync');
    const capFile = path.join(captures, 'packet.txt');
    const replyFile = path.join(captures, 'reply.txt');
    fs.writeFileSync(replyFile, 'FILE: 14-验收-Trae.md\nSTATUS: 已归档 / 无\n' + reportBody(409), 'utf8');
    ctx.spawn = spawnFake(capFile, replyFile);
    ctx.skipWakeRow = true;
    ctx.now = new Date('2026-12-26 00:41:00');
    const res = await router.handleCliRow(ctx);
    assert.strictEqual(res.ok, true, JSON.stringify(res.error || res));
    assert.ok(!String(res.error || '').includes('target_exists_diff_hash'));
    const text = fs.readFileSync(old14, 'utf8');
    assert.ok(text.includes('## 第 1 次验收/复验'), '旧段应保留');
    assert.ok(text.includes('## 第 2 次验收/复验'), '应追加第 2 次验收段');
    assert.ok(text.includes('历史旧拒绝标记'), '旧拒绝段应保留但不污染最新段');
    const acc = cv.validateAcceptance({ caseNo: 136, root: env.root, agent: 'Trae' });
    assert.strictEqual(acc.ok, true, '追加后最新段应过硬闸：' + (acc.errors || []).join('；'));
    const packetText = fs.readFileSync(capFile, 'utf8');
    assertFormatContract(packetText, 'sync packet');
    assert.strictEqual(sc.readStatus(path.join(env.dir, 'STATUS.md')).phase, '已归档');
  });

  test('136-S4 异步路径：已有 14 第二次验收追加新段并过硬闸，重复 apply 幂等', () => {
    const env = makeProject('async');
    const old14 = path.join(env.dir, '14-验收-Trae.md');
    fs.writeFileSync(old14, `## 第 1 次验收/复验\n\n<!-- relay-result: wake_id=w-old; round=1; body_sha256=b; task_no=136; file=14-验收-Trae.md -->\n- wake_id：w-old\n\n${reportBody(401)}\n## 硬闸拒绝（check_acceptance_verbatim）\n- 历史旧拒绝标记\n`, 'utf8');
    const ctx = makeActx(env);
    const jobSpec = wk.buildAsyncJob(ctx);
    assertFormatContract(jobSpec.spec.input, 'async packet');
    const wid = 'w136-async-test';
    const body = reportBody(509);
    const st = S.stageReport(env.root, env.dir, {
      task_no: '136', wake_id: wid, expected_file: '14-验收-Trae.md', agent: 'Trae', cli_name: 'traecli', body, stdout: 'x', round: 1
    });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    const ap = S.applyStagedReport(env.root, env.dir, wid, st.report.round);
    assert.strictEqual(ap.ok, true, JSON.stringify(ap));
    const text = fs.readFileSync(old14, 'utf8');
    assert.ok(text.includes('## 第 2 次验收/复验'), '异步应追加第 2 次验收段');
    assert.ok(text.includes('## 第 1 次验收/复验'), '旧段应保留');
    const acc = cv.validateAcceptance({ caseNo: 136, root: env.root, agent: 'Trae' });
    assert.strictEqual(acc.ok, true, '异步追加后最新段应过硬闸：' + (acc.errors || []).join('；'));
    const again = S.applyStagedReport(env.root, env.dir, wid, st.report.round);
    assert.strictEqual(again.ok, true); assert.strictEqual(again.idempotent, true);
    assert.strictEqual(fs.readFileSync(old14, 'utf8'), text, '重复 apply 字节不变');
  });

  await testAsync('136-S4/S6 不通过验收顶部状态精确触达 待执行 / 施工方(豆包)，错误串 等施工方 被拒', async () => {
    const envBad = makeProject('failbad');
    const ctxBad = makeActx(envBad);
    const captures = tmp('capfail');
    const capFile = path.join(captures, 'packet.txt');
    const replyBad = path.join(captures, 'reply_bad.txt');
    fs.writeFileSync(replyBad, 'FILE: 14-验收-Trae.md\nSTATUS: 待执行 / 等施工方(豆包)\n' + reportBody(600), 'utf8');
    ctxBad.spawn = spawnFake(capFile, replyBad);
    ctxBad.skipWakeRow = true;
    ctxBad.now = new Date('2026-12-26 00:42:00');
    const rBad = await router.handleCliRow(ctxBad);
    assert.strictEqual(rBad.ok, false);
    assert.ok(/gate:acceptance_status_invalid/.test(rBad.error), String(rBad.error));
    assert.ok(!fs.existsSync(path.join(envBad.dir, '14-验收-Trae.md')), '错误状态串不得落正式 14');
    const env = makeProject('failgood');
    const ctx = makeActx(env);
    const replyGood = path.join(captures, 'reply_good.txt');
    fs.writeFileSync(replyGood, 'FILE: 14-验收-Trae.md\nSTATUS: 待执行 / 施工方(豆包)\n' + reportBody(601), 'utf8');
    const capGood = path.join(captures, 'packet_good.txt');
    ctx.spawn = spawnFake(capGood, replyGood);
    ctx.skipWakeRow = true;
    ctx.now = new Date('2026-12-26 00:43:00');
    const res = await router.handleCliRow(ctx);
    assert.strictEqual(res.ok, true, JSON.stringify(res.error || res));
    assert.strictEqual(res.expected.statusText, '待执行 / 施工方(豆包)');
    const st = sc.readStatus(path.join(env.dir, 'STATUS.md'));
    assert.strictEqual(st.phase, '待执行');
    assert.strictEqual(st.waiting, '施工方(豆包)');
  });

  await testAsync('136-B1 返工：同步验收 FILE 行不等于期望文件或路径越界必须拒收，14/STATUS/WAKE 均不被改写', async () => {
    const cases = [
      { idx: 0, file: 'STATUS.md', expectErr: /write:unexpected_file/ },
      { idx: 1, file: '14-验收-Other.md', expectErr: /write:unexpected_file/ },
      { idx: 2, file: '../WAKE.md', expectErr: /./ }
    ];
    for (const c of cases) {
      const env = makeProject('b1-' + c.idx);
      const old14 = path.join(env.dir, '14-验收-Trae.md');
      const old14Text = '## 第 1 次验收/复验\n\n旧段内容必须保持原样\n';
      fs.writeFileSync(old14, old14Text, 'utf8');
      const statusPath = path.join(env.dir, 'STATUS.md');
      const statusBefore = fs.readFileSync(statusPath, 'utf8');
      const wakePath = path.join(env.root, 'dialogue', 'WAKE.md');
      const wakeBefore = fs.readFileSync(wakePath, 'utf8');
      const ctx = makeActx(env);
      const captures = tmp('b1cap-' + c.idx);
      const capFile = path.join(captures, 'packet.txt');
      const replyFile = path.join(captures, 'reply.txt');
      fs.writeFileSync(replyFile, `FILE: ${c.file}\nSTATUS: 已归档 / 无\n` + reportBody(700 + c.idx), 'utf8');
      ctx.spawn = spawnFake(capFile, replyFile);
      ctx.skipWakeRow = true;
      ctx.now = new Date('2026-12-26 00:46:00');
      const res = await router.handleCliRow(ctx);
      assert.strictEqual(res.ok, false, `错误 FILE(${c.file}) 必须失败`);
      assert.ok(c.expectErr.test(String(res.error)), `错误 FILE(${c.file}) 错误信息异常：${res.error}`);
      assert.strictEqual(fs.readFileSync(old14, 'utf8'), old14Text, `错误 FILE(${c.file}) 不得改写已有 14`);
      assert.strictEqual(fs.readFileSync(statusPath, 'utf8'), statusBefore, `错误 FILE(${c.file}) 不得改写 STATUS`);
      assert.strictEqual(fs.readFileSync(wakePath, 'utf8'), wakeBefore, `错误 FILE(${c.file}) 不得改写 WAKE`);
    }
    const envD = makeProject('b1-direct');
    const d1 = wr.appendAcceptanceFile({ baseDir: envD.dir, fileName: 'STATUS.md', expectedFile: '14-验收-Trae.md', body: 'x' });
    assert.strictEqual(d1.ok, false); assert.strictEqual(d1.error, 'unexpected_file');
    const d2 = wr.appendAcceptanceFile({ baseDir: envD.dir, fileName: '../WAKE.md', expectedFile: '14-验收-Trae.md', body: 'x' });
    assert.strictEqual(d2.ok, false);
  });

  if (fails.length) { console.log('\nFAILED ' + fails.length + '/' + (passed + fails.length)); for (const f of fails) console.log('--- ' + f.name + '\n' + f.error); process.exitCode = 1; }
  else { console.log('\n通过/总数：' + passed + '/' + passed); }
})();