'use strict';
/* 第 109 条 S1 离线测试（仅 Node 内置模块；全部临时文件在系统临时目录，结束清理）
   运行：node scripts/test_relay.js
   只使用假 CLI 替身：不启动真实 traecli/dsh/doubao，不联网，不调模型 API。
   返工记录（按 15-验收意见-dsh.md）：F1 原话双反引号+锚点 fail-closed；F2 默认预算拒绝；
   F3 成功写回 WAKE/STATUS/09/预算；F4 安全阀接入 handleCliRow；F5 dsh never；F6 .exe 入口；F7 窗口预算/冷却/UTF-8 分块。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const R = (m) => require(path.join(ROOT, 'relay', m));
const audit = R('audit.js');
const sc = R('scanner.js');
const pk = R('packet.js');
const ex = R('executor.js');
const wr = R('writer.js');
const router = R('router.js');
const entry = R('entry.js');
const dshObs = R('dsh-observations.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-s1-test-'));
let passed = 0;
const fails = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('PASS  ' + name);
  } catch (e) {
    fails.push({ name, error: e && e.stack ? e.stack : String(e) });
    console.log('FAIL  ' + name + '  → ' + (e && e.message ? e.message : e));
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log('PASS  ' + name);
  } catch (e) {
    fails.push({ name, error: e && e.stack ? e.stack : String(e) });
    console.log('FAIL  ' + name + '  → ' + (e && e.message ? e.message : e));
  }
}

function tmpdir(tag) {
  const d = path.join(TMP, tag + '-' + Math.random().toString(36).slice(2, 8));
  fs.mkdirSync(d, { recursive: true });
  return d;
}

// ---------- 假 CLI 替身 ----------
const FAKE_SRC = `'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const mode = process.argv[2];
const args = process.argv.slice(3);
let input = '';
process.stdin.on('data', (d) => { input += d.toString('utf8'); });
process.stdin.on('end', () => {
  const mf = /^FILE:\\s*(.+)$/m.exec(input) || [];
  const ms = /^STATUS:\\s*(.+)$/m.exec(input) || [];
  const file = (mf[1] || '').trim();
  const status = (ms[1] || '').trim();
  const body = '状态：有效\\n\\n角色：评审方\\n\\n## 原话核对\\n一致\\n\\n## 立场\\n同意，无补充\\n';
  const text = 'FILE: ' + file + '\\nSTATUS: ' + status + '\\n' + body;
  if (mode === 'jsonl') {
    const ev = JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'pong' } });
    const ev2 = JSON.stringify({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text } });
    process.stdout.write(ev + '\\n' + ev2 + '\\n');
    process.exit(0);
  }
  if (mode === 'plain') {
    if (/^14-验收-/.test(file)) {
      // 第130条 S3：严格验收头 + 要求句与判定/证据同块（列表项块）
      process.stdout.write('FILE: ' + file + '\\nSTATUS: ' + status + '\\n角色：验收方(dsh)\\n作者：dsh\\n时间：2026-12-20 18:00\\n状态：有效\\n\\n## 第 1 轮\\n- 要求句：下任务就自动启动调度器\\n  判定：已覆盖；证据：测试夹具输出\\n');
    } else {
      process.stdout.write(text);
    }
    process.exit(0);
  }
  if (mode === 'garbage') { process.stdout.write('不是标记块，随便说点啥\\n'); process.exit(0); }
  if (mode === 'fail') { process.stderr.write('boom\\n'); process.exit(1); }
  if (mode === 'quota429') { process.stderr.write('HTTP 429 AccountQuotaExceeded: You have exceeded the weekly usage quota. It will reset at 2026-12-21 00:00:00 +0800 CST.\\n'); process.exit(1); }
  if (mode === 'forbidden_status') {
    process.stdout.write('FILE: ' + file + '\\nSTATUS: 已归档 / 用户\\n状态：有效\\n');
    process.exit(0);
  }
  if (mode === 'skip_status') {
    process.stdout.write('FILE: 03-评审-dsh.md\\nSTATUS: 待评审 / 评审方(WorkBuddy)\\n状态：有效\\n');
    process.exit(0);
  }
  if (mode === 'evil_file') {
    process.stdout.write('FILE: ../evil.md\\nSTATUS: ' + status + '\\n状态：有效\\n');
    process.exit(0);
  }
  if (mode === 'double_block') {
    process.stdout.write(text + '\\nFILE: ' + file + '\\nSTATUS: ' + status + '\\n状态：有效\\n');
    process.exit(0);
  }
  if (mode === 'timeout') {
    const kid = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { stdio: 'ignore', windowsHide: true });
    fs.writeFileSync(path.join(__dirname, 'kid.pid'), String(kid.pid));
    setTimeout(() => { process.exit(0); }, 60000);
    return;
  }
  if (mode === 'timeout_partial') {
    process.stdout.write('PARTIAL_OUTPUT_BEFORE_KILL 中文𠀀\\n');
    process.stderr.write('PARTIAL_ERR Authorization: Bearer topsecret123456 api_key=abc123 sk-1234567890abcdef\\n');
    const kid = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { stdio: 'ignore', windowsHide: true });
    fs.writeFileSync(path.join(__dirname, 'kid.pid'), String(kid.pid));
    setTimeout(() => { process.exit(0); }, 60000);
    return;
  }
  if (mode === 'fail_big') {
    const payload = 'X'.repeat(1000) + '𠀀'.repeat(1200) + ' END_MARK sk-1234567890abcdef Bearer abcdef123456 Authorization: Bearer xyzabcdef123 api_key=secret123';
    process.stdout.write(payload + '\\n');
    process.stderr.write(payload + '\\n');
    process.exit(1);
  }
  if (mode === 'utf8split') {
    const buf = Buffer.from('中文测试：调度器逐字输出，跨块多字节不损坏𠀀。', 'utf8');
    let i = 0;
    const step = () => {
      if (i >= buf.length) { process.exit(0); return; }
      process.stdout.write(buf.slice(i, i + 1));
      i++;
      setTimeout(step, 0);
    };
    step();
    return;
  }
  if (mode === 'accept_fail') {
    process.stdout.write('FILE: ' + file + '\\nSTATUS: 待执行 / 施工方(豆包)\\n' + body);
    process.exit(0);
  }
  if (mode === 'smart') {
    const role = (/角色：([^\\s·]+)/.exec(input) || [])[1] || '';
    const agent = (/执行方：([^\\s·]+)/.exec(input) || [])[1] || '';
    let outText = '';
    if (role === '评审方') {
      outText = 'FILE: ' + file + '\\nSTATUS: ' + status + '\\n状态：有效\\n\\n角色：评审方\\n\\n## 原话核对\\n一致\\n\\n## 立场\\n同意\\n';
    } else if (role === '汇总方') {
      outText = 'FILE: ' + file + '\\nSTATUS: ' + status + '\\n# 07-最终方案\\n\\n状态：有效\\n\\n## 会签\\n- Trae：待签\\n- dsh：待签\\n';
    } else {
      outText = 'FILE: ' + file + '\\nSTATUS: ' + status + '\\n认可 / 2026-12-20 17:40 / 同意\\n';
    }
    if (agent === 'Trae') {
      const ev1 = JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'pong' } });
      const ev2 = JSON.stringify({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: outText } });
      process.stdout.write(ev1 + '\\n' + ev2 + '\\n');
    } else {
      process.stdout.write(outText);
    }
    process.exit(0);
  }
  process.stdout.write(text);
  process.exit(0);
});
`;

const FAKE_DIR = tmpdir('fakecli');
const FAKE_SCRIPT = path.join(FAKE_DIR, 'fake_cli.js');
fs.writeFileSync(FAKE_SCRIPT, FAKE_SRC, 'utf8');
// 146：临时 CLI 名册（真实项目群 150 已停用 CLI，旧离线测试用夹具名册保留固定 CLI 规格断言）
const CLI_ROSTER_DIR = tmpdir('cliroster');
fs.mkdirSync(path.join(CLI_ROSTER_DIR, 'dialogue'), { recursive: true });
fs.writeFileSync(path.join(CLI_ROSTER_DIR, 'dialogue', 'agents.json'), JSON.stringify({ agents: [
  { name: 'WorkBuddy', roles: ['reviewer'], cli: null },
  { name: '豆包', roles: ['proposer', 'builder'], cli: null },
  { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: 'traecli' },
  { name: 'dsh', roles: ['reviewer', 'summarizer', 'budget_approver'], cli: 'dsh' }
] }, null, 2), 'utf8');
const CLI_OPTS = { projectRoot: CLI_ROSTER_DIR };

function spawnWithFake(mode, counter) {
  return (cmd, args, opts) => {
    if (counter) counter.n++;
    const child = spawn(process.execPath, [FAKE_SCRIPT, mode].concat(args), opts);
    child.__fakeCmd = cmd;
    return child;
  };
}

// 构造一个隔离的对话环境（全部在系统临时目录）
function makeEnv(tag, opts) {
  const o = opts || {};
  const agent = o.agent || 'Trae';
  const base = tmpdir(tag);
  const dialogue = path.join(base, 'dialogue');
  const item = path.join(dialogue, '109-自动递话调度器');
  const outbox = path.join(item, 'outbox');
  fs.mkdirSync(item, { recursive: true });
  fs.mkdirSync(outbox, { recursive: true });
  // 146：临时项目显式 CLI 名册 + 旧任务 legacy 白名单（两项条件：task_no + 11 整文件哈希）
  fs.writeFileSync(path.join(dialogue, 'agents.json'), JSON.stringify({ agents: [
    { name: '豆包', roles: ['proposer', 'builder'], cli: null },
    { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: 'traecli' },
    { name: 'WorkBuddy', roles: ['reviewer'], cli: null },
    { name: 'dsh', roles: ['reviewer', 'summarizer', 'budget_approver'], cli: 'dsh' }
  ] }, null, 2) + '\n', 'utf8');
  const board11 = path.join(item, '11-拍板.md');
  if (!fs.existsSync(board11)) fs.writeFileSync(board11, '# 11-拍板（测试夹具）\n用户原话：按方案执行\n', 'utf8');
  fs.mkdirSync(path.join(base, 'relay'), { recursive: true });
  fs.writeFileSync(path.join(base, 'relay', 'test-gate-legacy.json'), JSON.stringify({ version: 1, tasks: [{ task_no: '109', board_sha256: audit.sha256(fs.readFileSync(board11)) }] }, null, 2) + '\n', 'utf8');
  const original = '# 00-原话（测试）\n\n## 第 1 轮 | 2026-12-20 16:26 | 来源窗口：Trae\n\n```text\n另开调度器任务\n```\n\n锚点：首10字=另开调度器任务 / 末10字=另开调度器任务 / 总字数=7\n';
  const originalFile = path.join(item, '00-原话.md');
  fs.writeFileSync(originalFile, original, 'utf8');
  const updated = o.updated || '2026-12-20 17:30';
  const status = `任务：109-自动递话调度器\n\n阶段：待评审\n等谁：评审方(${agent},WorkBuddy,dsh)\n参与方：提案方 豆包；施工方 豆包；验收方 dsh\n上一动作：测试\n更新时间：${updated}\n`;
  const statusFile = path.join(item, 'STATUS.md');
  fs.writeFileSync(statusFile, status, 'utf8');
  const wakeRow = `2026-12-20 17:30:00 | 评审方(${agent}) | 评审 | 第 109 条 | 待接 | 待评审 / ${updated} | 测试行\n`;
  const wakeFile = path.join(dialogue, 'WAKE.md');
  fs.writeFileSync(wakeFile, wakeRow, 'utf8');
  const nineFile = path.join(item, '09-接力包.md');
  fs.writeFileSync(nineFile, '# 09-接力包\n\n- 历史行（不得被改）\n', 'utf8');
  return {
    base, dialogue, item, outbox, wakeFile, statusFile, originalFile, nineFile,
    auditObj: audit.createAudit(outbox),
    budget: audit.loadBudget(outbox, { approvedTotal: o.approvedTotal === undefined ? 3 : o.approvedTotal })
  };
}

async function runCliCase(mode, extra) {
  const ex0 = extra || {};
  const agent = ex0.agent || 'Trae';
  const env = makeEnv('case-' + mode, { agent, approvedTotal: ex0.approvedTotal === undefined ? 3 : ex0.approvedTotal });
  const rem = ex0.remainingReviewers || (agent === 'Trae' ? ['WorkBuddy', 'dsh'] : ['Trae', 'WorkBuddy']);
  const ctx = Object.assign({
    dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox, projectRoot: env.base,
    audit: env.auditObj, budget: env.budget, cfg: {},
    now: new Date('2026-12-20 17:40:00'),
    phase: '待评审', waiting: '评审方(' + [agent].concat(rem).join(',') + ')',
    item: '第 109 条', itemNo: '109', agent, role: '评审方', reason: '评审',
    files: ['../dialogue/109-自动递话调度器/STATUS.md'],
    originalFile: env.originalFile,
    remainingReviewers: rem, isLastReviewer: false, lastIsProposer: false,
    cwd: env.base, spawn: spawnWithFake(mode), timeoutMs: 5000, eventName: 'agent_message'
  }, ex0.ctx || {});
  const res = await router.handleCliRow(ctx);
  return { env, res, ctx };
}

(async function main() {
  // 1. 假 CLI 正常回路（traecli JSONL）+ 逐字落盘 + 三哈希 + 固定 argv + F3 写回
  await testAsync('01 假 CLI 正常回路（traecli JSONL）：逐字落盘、来源行、固定 exe/argv、WAKE→已接、STATUS 不改（非最后评审）、预算落盘、09 记行', async () => {
    const { env, res } = await runCliCase('jsonl');
    assert.strictEqual(res.ok, true, JSON.stringify(res.error));
    assert.strictEqual(res.retried, false);
    const outFile = path.join(env.item, '03-评审-Trae.md');
    assert.ok(fs.existsSync(outFile));
    const disk = fs.readFileSync(outFile);
    const text = disk.toString('utf8');
    const firstLine = text.split('\n')[0];
    assert.ok(firstLine.startsWith('<!-- relay-provenance: cli=traecli;'));
    const bodyOnDisk = disk.slice(Buffer.byteLength(firstLine + '\n', 'utf8'));
    assert.strictEqual(audit.sha256(bodyOnDisk), res.write.bodySha);
    const evs = res.res.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const finalText = evs[1].item.text;
    const parsed = wr.parseCliOutput(finalText);
    assert.strictEqual(audit.sha256(parsed.body), res.write.bodySha);
    assert.strictEqual(Buffer.compare(parsed.body, bodyOnDisk), 0);
    assert.strictEqual(parsed.file, '03-评审-Trae.md');
    // 固定参数与 shell:false（F6：绝对 .exe 入口）
    const spec = pk.buildSpawnSpec('Trae', 'x', null, CLI_OPTS);
    assert.ok(spec.cmd.endsWith('traex.exe'));
    assert.deepStrictEqual(spec.args, ['exec', '--json', '--ephemeral', '-s', 'read-only', '--skip-git-repo-check', '-']);
    assert.strictEqual(spec.shell, false);
    assert.strictEqual(pk.buildSpawnSpec('Trae', 'x', { argv: ['x'] }, CLI_OPTS).ok, false);
    assert.strictEqual(pk.buildSpawnSpec('Trae', 'x', { shell: true }, CLI_OPTS).ok, false);
    assert.strictEqual(pk.buildSpawnSpec('Trae', 'x', { env: { A: '1' } }, CLI_OPTS).ok, false);
    // 预算内存 + 磁盘一致
    assert.strictEqual(env.budget.totalUsed, 1);
    assert.strictEqual(env.budget.windowCalls, 1);
    const fromDisk = audit.loadBudget(env.outbox);
    assert.strictEqual(fromDisk.totalUsed, 1);
    assert.strictEqual(fromDisk.windowCalls, 1);
    assert.strictEqual(typeof fromDisk.lastCallDurationMs, 'number');
    assert.ok(fromDisk.lastCallEndMs > 0);
    // WAKE 磁盘：目标行 已接，含备注
    const rows = sc.readWake(env.wakeFile);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].state, '已接');
    assert.ok(rows[0].note.includes('【已接'));
    // 非最后评审：STATUS 不改
    assert.strictEqual(res.writeback.status_changed, false);
    assert.strictEqual(res.writeback.status_after, null);
    assert.ok(fs.readFileSync(env.statusFile, 'utf8').includes('阶段：待评审'));
    assert.ok(fs.readFileSync(env.statusFile, 'utf8').includes('更新时间：2026-12-20 17:30'));
    // 09 记一行且历史行保留
    const nine = fs.readFileSync(env.nineFile, 'utf8');
    assert.ok(nine.includes('历史行（不得被改）'));
    assert.ok(nine.includes('调度器：Trae'));
    assert.ok(nine.includes('03-评审-Trae.md'));
    // 任务包含原话逐字与锚点；审计含三哈希与写回
    const rounds = pk.readOriginalRounds(env.originalFile);
    const pkt = pk.buildPacket({ projectLabel: 'stock-analyzer', dialogueRel: '../dialogue/109-自动递话调度器', item: '109', role: '评审方', targetAgent: 'Trae', files: ['STATUS.md'], originalRounds: rounds, expectedFile: '03-评审-Trae.md', expectedStatus: '待评审 / 评审方(WorkBuddy,dsh)', forbidden: ['不得写业务代码'], format: '' });
    assert.ok(pkt.ok, pkt.error);
    assert.ok(pkt.text.includes('另开调度器任务'));
    const wrEv = env.auditObj.entries().filter((e) => e.event === 'write_file').pop();
    assert.strictEqual(wrEv.body_sha256, res.write.bodySha);
    assert.ok(wrEv.on_disk_sha256);
    assert.ok(env.auditObj.entries().some((e) => e.event === 'state_writeback' && e.status_changed === false));
    const cliEv = env.auditObj.entries().filter((e) => e.event === 'cli_run').pop();
    assert.ok(cliEv.cmd.endsWith('traex.exe'));
    assert.deepStrictEqual(cliEv.args, ['exec', '--json', '--ephemeral', '-s', 'read-only', '--skip-git-repo-check', '-']);
    assert.strictEqual(cliEv.budget_saved, true);
  });

  // 2. 预算取最严（min）先到即停 + 跨重启持久化 + AI 篡改 fail-closed
  test('02 预算取最严者 min 先到即停、跨重启持久化、篡改 budget.json 即 fail-closed', () => {
    const dir = tmpdir('budget');
    let b = audit.loadBudget(dir, { approvedTotal: 3 });
    const r1 = audit.canCall(b, { perAgentMax: 2 }, 'Trae', new Date('2026-12-20 17:00:00'));
    assert.strictEqual(r1.allowed, true);
    audit.recordConsume(b, 'Trae', new Date('2026-12-20 17:00:00'), { durationMs: 100 });
    audit.recordConsume(b, 'Trae', new Date('2026-12-20 17:02:00'), { durationMs: 100 });
    audit.saveBudget(dir, b);
    const b2 = audit.loadBudget(dir, {});
    assert.strictEqual(b2.totalUsed, 2);
    const r3 = audit.canCall(b2, { perAgentMax: 2 }, 'Trae', new Date('2026-12-20 17:05:00'));
    assert.strictEqual(r3.allowed, true, '第123条：perAgentMax 满额不再阻断');
    assert.strictEqual(r3.blockedBy.includes('perAgentMax'), false);
    assert.strictEqual(r3.counts.perAgentMax.used, 2); assert.strictEqual(r3.counts.perAgentMax.limit, 2);
    const r4 = audit.canCall(b2, { perAgentMax: 6 }, 'dsh', new Date('2026-12-20 17:02:30'));
    assert.strictEqual(r4.allowed, false);
    assert.ok(r4.blockedBy.includes('cooldown60s'));
    const f = path.join(dir, 'budget.json');
    const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
    doc.totalUsed = 0;
    fs.writeFileSync(f, JSON.stringify(doc), 'utf8');
    assert.throws(() => audit.loadBudget(dir, {}), /integrity|完整性|校验/);
    const b5 = audit.createEmptyBudget(3);
    const r5 = audit.canCall(b5, {}, 'Trae', new Date('2026-12-20 17:10:00'));
    assert.strictEqual(r5.effectiveLimit, null); assert.strictEqual(r5.count_gate_disabled, true);
    assert.strictEqual(r5.counts.approvedTotal.approved, 3);
  });

  // F2：第123条取消次数硬门，仅保留 60 秒冷却
  test('02b 第123条：createEmptyBudget()/loadBudget(空目录) 默认 0 额 → canCall 不再拒绝', () => {
    const b = audit.createEmptyBudget();
    assert.strictEqual(b.approvedTotal, 0);
    const r = audit.canCall(b, {}, 'Trae', new Date('2026-12-20 18:00:00'));
    assert.strictEqual(r.allowed, true);
    assert.strictEqual(r.count_gate_disabled, true);
    assert.strictEqual(r.blockedBy.includes('approvedTotal'), false);
    const dir = tmpdir('f2load');
    const b2 = audit.loadBudget(dir);
    assert.strictEqual(b2.approvedTotal, 0);
    assert.strictEqual(audit.canCall(b2, {}, 'Trae', new Date('2026-12-20 18:00:00')).allowed, true);
  });
  await testAsync('02c 第123条：handleCliRow 无 budget/0 额账本也可派发、正常扣统计', async () => {
    const env = makeEnv('f2row', { agent: 'Trae', approvedTotal: 3 });
    const emptyOutbox = path.join(env.base, 'outbox-empty');
    fs.mkdirSync(emptyOutbox, { recursive: true });
    const counter = { n: 0 };
    const r = await router.handleCliRow({
      dialogueDir: env.dialogue, itemDir: env.item, outboxDir: emptyOutbox, cfg: {},
      now: new Date('2026-12-20 17:40:00'), phase: '待评审', waiting: '评审方(Trae,WorkBuddy,dsh)',
      item: '第 109 条', itemNo: '109', agent: 'Trae', role: '评审方', reason: '评审',
      files: [], originalFile: env.originalFile, remainingReviewers: ['WorkBuddy', 'dsh'], isLastReviewer: false, lastIsProposer: false,
      cwd: env.base, spawn: spawnWithFake('jsonl', counter), eventName: 'agent_message'
    });
    assert.strictEqual(r.ok, true, JSON.stringify({ error: r.error, blockedBy: r.blockedBy }));
    assert.strictEqual(counter.n, 1, '无 budget.json 也应启动 CLI');
    const disk = audit.loadBudget(emptyOutbox);
    assert.strictEqual(disk.approvedTotal, 0);
    assert.ok(disk.totalUsed >= 1, '仅作统计扣减');
  });

  // 3. 同键去重
  test('03 同键去重：推进类追加「第 N 次要求」、中继类追加「重复触发」、终态后新写合法', () => {
    let text = '';
    const spec = { time: '2026-12-20 18:00:00', target: '评审方(Trae)', reason: '评审', item: '第 109 条', state: '待接', basis: '待评审 / 2026-12-20 17:30', note: '第 1 次要求：初审' };
    let r = router.addWakeRowIdempotent(text, spec, { summary: '初审' });
    assert.strictEqual(r.added, true);
    text = r.text;
    r = router.addWakeRowIdempotent(text, spec, { summary: '再审' });
    assert.strictEqual(r.added, false);
    assert.ok(r.text.includes('第 2 次要求：再审'));
    assert.strictEqual(sc.parseWake(r.text).length, 1);
    const relay = { time: '2026-12-20 18:01:00', target: '汇总方(Trae)', reason: '指令', item: '第 109 条', state: '待接', basis: '待评审 / 2026-12-20 17:30', note: 'x' };
    let t2 = router.addWakeRowIdempotent('', relay, {}).text;
    t2 = router.addWakeRowIdempotent(t2, relay, { relay: true }).text;
    assert.ok(t2.includes('重复触发'));
    const term = t2.replace('| 待接 |', '| 已接 |');
    assert.strictEqual(router.addWakeRowIdempotent(term, relay, { relay: true }).added, true);
    assert.strictEqual(sc.parseTarget('评审方').ok, false);
    assert.strictEqual(sc.parseTarget('评审方(用户)').ok, true);
    assert.strictEqual(sc.parseTarget('用户').kind, 'user');
  });

  // 4. STOP
  test('04 STOP：dialogue/STOP 与条目录 STOP 存在即停、删除恢复', () => {
    const env = makeEnv('stop');
    assert.strictEqual(router.checkStop(env.dialogue, env.item).stop, false);
    fs.writeFileSync(path.join(env.item, 'STOP'), '');
    assert.strictEqual(router.checkStop(env.dialogue, env.item).stop, true);
    fs.unlinkSync(path.join(env.item, 'STOP'));
    assert.strictEqual(router.checkStop(env.dialogue, env.item).stop, false);
    fs.writeFileSync(path.join(env.dialogue, 'STOP'), '');
    assert.strictEqual(router.checkStop(env.dialogue, env.item).global, true);
    fs.unlinkSync(path.join(env.dialogue, 'STOP'));
  });
  await testAsync('04b STOP 存在时 handleCliRow 不启动 CLI、不扣预算', async () => {
    const env = makeEnv('stop2', { agent: 'Trae' });
    fs.writeFileSync(path.join(env.item, 'STOP'), '');
    const counter = { n: 0 };
    const r = await router.handleCliRow({
      dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox, audit: env.auditObj, budget: env.budget, cfg: {},
      now: new Date('2026-12-20 17:40:00'), phase: '待评审', waiting: '评审方(Trae)', itemNo: '109', agent: 'Trae',
      role: '评审方', item: '第 109 条', files: [], originalFile: env.originalFile, remainingReviewers: ['WorkBuddy'], isLastReviewer: false,
      cwd: env.base, spawn: spawnWithFake('jsonl', counter)
    });
    assert.strictEqual(r.stopped, true);
    assert.strictEqual(env.budget.totalUsed, 0);
    assert.strictEqual(counter.n, 0);
  });

  // 5. 解析失败不写（并写回 WAKE 失败）
  await testAsync('05 解析失败不写盘：非标记块输出 → 不建文件、预算扣 1 并落盘、WAKE→失败', async () => {
    const { env, res } = await runCliCase('garbage', { agent: 'dsh' });
    assert.strictEqual(res.ok, false);
    assert.ok(/parse:no_block/.test(res.error));
    assert.strictEqual(fs.existsSync(path.join(env.item, '03-评审-dsh.md')), false);
    assert.strictEqual(env.budget.totalUsed, 1);
    assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1);
    assert.strictEqual(sc.readWake(env.wakeFile)[0].state, '失败');
  });

  // 6. 目标已存在且哈希不符不覆盖
  await testAsync('06 目标已存在且哈希不符 → 不覆盖', async () => {
    const env = makeEnv('exists');
    const target = path.join(env.item, '03-评审-Trae.md');
    fs.writeFileSync(target, '别人写的内容\n', 'utf8');
    const before = audit.sha256(fs.readFileSync(target));
    const r = await router.handleCliRow({
      dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox, audit: env.auditObj, budget: env.budget, cfg: {},
      now: new Date('2026-12-20 17:40:00'), phase: '待评审', waiting: '评审方(Trae,WorkBuddy,dsh)', itemNo: '109', agent: 'Trae',
      role: '评审方', item: '第 109 条', files: [], originalFile: env.originalFile, remainingReviewers: ['WorkBuddy', 'dsh'], isLastReviewer: false,
      cwd: env.base, spawn: spawnWithFake('jsonl'), eventName: 'agent_message'
    });
    assert.strictEqual(r.ok, false);
    assert.ok(/target_exists_diff_hash/.test(r.error));
    assert.strictEqual(audit.sha256(fs.readFileSync(target)), before);
  });

  // 7. 超时杀树残留 0
  await testAsync('07 超时杀整棵进程树：残留=0（超时参数按比例缩为 800ms）', async () => {
    const kidFile = path.join(FAKE_DIR, 'kid.pid');
    if (fs.existsSync(kidFile)) fs.unlinkSync(kidFile);
    const spec = pk.buildSpawnSpec('Trae', 'x', null, CLI_OPTS);
    const res = await ex.runCommand(Object.assign({}, spec), { cwd: FAKE_DIR, timeoutMs: 800, spawn: spawnWithFake('timeout') });
    assert.strictEqual(res.timedOut, true);
    assert.strictEqual(res.residual, 0);
    if (fs.existsSync(kidFile)) {
      const kid = parseInt(fs.readFileSync(kidFile, 'utf8'), 10);
      assert.strictEqual(ex.pidAlive(kid), false, '子进程 ' + kid + ' 仍存活');
    }
  });

  // 8. 单实例锁
  test('08 单实例锁：第二个实例拿不到；陈旧锁(>60s)可接管', () => {
    const outbox = tmpdir('lock');
    const a = router.acquireInstanceLock(outbox, 'relay-A');
    assert.strictEqual(a.ok, true);
    const b = router.acquireInstanceLock(outbox, 'relay-B');
    assert.strictEqual(b.ok, false);
    assert.strictEqual(b.error, 'lock_busy');
    router.releaseInstanceLock(outbox, 'relay-A');
    fs.writeFileSync(path.join(outbox, 'instance.lock'), JSON.stringify({ owner: 'dead', time: Date.now() - 120000 }));
    const c = router.acquireInstanceLock(outbox, 'relay-C');
    assert.strictEqual(c.ok, true);
    assert.strictEqual(c.tookOverStale, true);
    const dg = tmpdir('wakelock');
    const w1 = router.acquireWakeLock(dg, 'relay-A');
    assert.strictEqual(w1.ok, true);
    assert.strictEqual(router.acquireWakeLock(dg, 'relay-B').ok, false);
    router.releaseWakeLock(dg, 'relay-A');
  });

  // 9. TTL 回收
  test('09 派发中崩溃 TTL 回收：回待接并计数；≥2 次 → 待用户+ASK', () => {
    const now = new Date('2026-12-20 19:00:00');
    const row = '2026-12-20 18:00:00 | 评审方(Trae) | 评审 | 第 109 条 | 派发中 relay 2026-12-20 18:00:00 | 待评审 / 2026-12-20 17:30 | 测试\n';
    let r = router.reclaimStaleClaims(row, now, 30);
    assert.strictEqual(r.reclaimed.length, 1);
    assert.strictEqual(r.reclaimed[0].state, '待接');
    assert.ok(r.text.includes('派发超时回收(回收次数=1)'));
    assert.strictEqual(sc.parseWake(r.text)[0].state, '待接');
    let second = r.text.replace(/\| 待接 \|/, '| 派发中 relay 2026-12-20 18:01:00 |');
    r = router.reclaimStaleClaims(second, new Date('2026-12-20 19:30:00'), 30);
    assert.strictEqual(r.reclaimed[0].state, '待用户');
    assert.strictEqual(sc.parseWake(r.text)[0].state, '待用户');
    assert.strictEqual(r.reclaimed[0].ask, true);
    const fresh = '2026-12-20 18:50:00 | 评审方(Trae) | 评审 | 第 109 条 | 派发中 relay 2026-12-20 18:50:00 | 待评审 / 2026-12-20 17:30 | 测试\n';
    assert.strictEqual(router.reclaimStaleClaims(fresh, now, 30).reclaimed.length, 0);
  });

  // 10. 过期三层
  test('10 过期三层：L1 依据STATUS 不一致→过期；L2 阶段已越过→过期；L3 24h 只提示不过期', () => {
    const st = sc.parseStatus('任务：x\n阶段：待评审\n等谁：评审方(Trae)\n更新时间：2026-12-20 17:30\n');
    const row = (basis, reason, time) => ({ ok: true, item: '第 109 条', time: time || '2026-12-20 17:30:00', reason, state: '待接', basis, note: '' });
    const e1 = router.checkExpiry(row('待评审 / 2026-12-20 17:00', '评审'), st, new Date('2026-12-20 18:00:00'));
    assert.strictEqual(e1.expired, true);
    assert.strictEqual(e1.layer, 'L1');
    const st2 = sc.parseStatus('任务：x\n阶段：待执行\n等谁：施工方(豆包)\n更新时间：2026-12-20 17:30\n');
    const e2 = router.checkExpiry(row('待评审 / 2026-12-20 17:30', '评审'), st2, new Date('2026-12-20 18:00:00'));
    assert.strictEqual(e2.layer, 'L1');
    const rowOk = row('待执行 / 2026-12-20 17:30', '评审');
    const e2b = router.checkExpiry(rowOk, st2, new Date('2026-12-20 18:00:00'));
    assert.strictEqual(e2b.expired, true);
    assert.strictEqual(e2b.layer, 'L2');
    const st3 = sc.parseStatus('任务：x\n阶段：待评审\n等谁：评审方(Trae)\n更新时间：2026-12-19 11:00\n');
    const e3 = router.checkExpiry(row('待评审 / 2026-12-19 11:00', '评审', '2026-12-19 12:00:00'), st3, new Date('2026-12-20 18:00:00'));
    assert.strictEqual(e3.expired, false);
    assert.strictEqual(e3.ask, true);
  });

  // 11. 失败扣次不重发
  await testAsync('11 失败扣次不重发：退出码非 0 → 记失败、扣 1 次、不重试、不写文件、WAKE→失败', async () => {
    const { env, res } = await runCliCase('fail');
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error, 'cli_failed');
    assert.strictEqual(res.retried, false);
    assert.strictEqual(env.budget.totalUsed, 1);
    assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1);
    assert.strictEqual(fs.existsSync(path.join(env.item, '03-评审-Trae.md')), false);
    assert.strictEqual(sc.readWake(env.wakeFile)[0].state, '失败');
  });

  // 12. 期望转移硬门
  await testAsync('12 期望转移硬门：STATUS: 已归档 被拒；跳步被拒；用户/终态阶段不自动', async () => {
    const r1 = await runCliCase('forbidden_status', { agent: 'dsh' });
    assert.strictEqual(r1.res.ok, false);
    assert.ok(/gate:status_mismatch/.test(r1.res.error));
    // 跳步：最后评审阶段应转 待汇总/汇总方(dsh)，输出却是 待评审 / 评审方(WorkBuddy)
    const env = makeEnv('gate2', { agent: 'dsh' });
    const r2 = await router.handleCliRow({
      dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox, audit: env.auditObj, budget: env.budget, cfg: {},
      now: new Date('2026-12-20 17:40:00'), phase: '待评审', waiting: '评审方(dsh)', itemNo: '109', agent: 'dsh',
      role: '评审方', reason: '评审', item: '第 109 条', files: [], originalFile: env.originalFile,
      remainingReviewers: [], isLastReviewer: true, lastIsProposer: false,
      expectedFile: '03-评审-dsh.md', summarizer: 'dsh',
      cwd: env.base, spawn: spawnWithFake('skip_status'), eventName: 'agent_message'
    });
    assert.strictEqual(r2.ok, false);
    assert.ok(/gate:status_mismatch/.test(r2.error));
    assert.strictEqual(router.computeExpectedTransition({ phase: '待拍板', type: 'review_submit' }).ok, false);
    assert.strictEqual(router.computeExpectedTransition({ phase: '已归档', type: 'cosign' }).ok, false);
    const t = router.computeExpectedTransition({ phase: '待评审', type: 'review_submit', agent: 'Trae', remainingReviewers: [], isLastReviewer: true, lastIsProposer: false, summarizer: 'dsh' });
    assert.strictEqual(t.phase, '待汇总');
    assert.strictEqual(t.statusText, '待汇总 / 汇总方(dsh)');
    // M7：最后评审人≠汇总方；缺汇总方来源 fail-closed，禁止回退 lastReviewer
    assert.strictEqual(router.computeExpectedTransition({ phase: '待评审', type: 'review_submit', agent: 'Trae', remainingReviewers: [], isLastReviewer: true, lastIsProposer: false }).error, 'summarizer_conflict');
  });

  // 13. 非法 FILE / 双块 / 空正文 / 路径逃逸
  await testAsync('13 非法 FILE 全部被拒：../、绝对路径、双标记块、空正文、ADS、符号链接、已存在、子目录', async () => {
    const env = makeEnv('evil');
    const base = env.item;
    for (const bad of ['../evil.md', '/etc/x.md', 'C:\\x.md', 'a:b.md', 'sub/x.md', '..\\x.md']) {
      assert.strictEqual(wr.validateFileName(base, bad, bad).ok, false, bad);
    }
    assert.strictEqual(wr.validateFileName(base, 'other.md', '03-评审-Trae.md').ok, false);
    const link = path.join(base, 'link.md');
    try { fs.symlinkSync(path.join(env.base, 'target.md'), link, 'file'); } catch (_) {}
    if (fs.existsSync(link)) assert.strictEqual(wr.validateFileName(base, 'link.md', 'link.md').ok, false);
    const r1 = await runCliCase('double_block', { agent: 'dsh' });
    assert.strictEqual(r1.res.ok, false);
    assert.ok(/parse:multiple_blocks/.test(r1.res.error));
    const empty = wr.parseCliOutput('FILE: 03-评审-Trae.md\nSTATUS: 待评审 / 评审方(WorkBuddy)\n   \n');
    assert.strictEqual(empty.ok, false);
    assert.strictEqual(empty.error, 'empty_body');
    assert.strictEqual(wr.parseCliOutput('FILE: x.md\n正文').ok, false);
    const out = 'FILE: ../evil.md\nSTATUS: 待评审 / 评审方(WorkBuddy,dsh)\n状态：有效\n';
    const p = wr.parseCliOutput(out);
    assert.strictEqual(p.ok, true);
    const v = wr.validateFileName(base, p.file, p.file);
    assert.strictEqual(v.ok, false);
    assert.ok(/dotdot|path_separator/.test(v.error));
    assert.strictEqual(fs.existsSync(path.join(env.base, 'evil.md')), false);
  });

  // 14. 无 CLI 三条件判据
  test('14 无 CLI 完成判据二值：文件非空 + 状态有效(+评审含原话核对) + WAKE 已接，三者全满才算完成', () => {
    const item = tmpdir('nocl');
    const file = path.join(item, '03-评审-WorkBuddy.md');
    fs.writeFileSync(file, '状态：有效\n\n## 原话核对\n一致\n');
    const wakeRowPending = sc.parseWake('2026-12-20 18:00:00 | 评审方(WorkBuddy) | 评审 | 第 109 条 | 待接 | 待评审 / 2026-12-20 17:30 | x');
    let r = wr.judgeNoCliCompletion({ itemDir: item, fileName: '03-评审-WorkBuddy.md', wakeRows: wakeRowPending, item: '第 109 条', targetName: 'WorkBuddy', needOriginalCheck: true });
    assert.strictEqual(r.done, false);
    assert.strictEqual(r.c3_wake_claimed, false);
    const wakeRowClaimed = sc.parseWake('2026-12-20 18:00:00 | 评审方(WorkBuddy) | 评审 | 第 109 条 | 已接 | 待评审 / 2026-12-20 17:30 | x');
    r = wr.judgeNoCliCompletion({ itemDir: item, fileName: '03-评审-WorkBuddy.md', wakeRows: wakeRowClaimed, item: '第 109 条', targetName: 'WorkBuddy', needOriginalCheck: true });
    assert.strictEqual(r.done, true);
    fs.writeFileSync(file, '状态：有效\n\n同意，无补充\n');
    r = wr.judgeNoCliCompletion({ itemDir: item, fileName: '03-评审-WorkBuddy.md', wakeRows: wakeRowClaimed, item: '第 109 条', targetName: 'WorkBuddy', needOriginalCheck: true });
    assert.strictEqual(r.done, false);
    assert.strictEqual(r.c2_valid, false);
    fs.writeFileSync(file, '   \n');
    r = wr.judgeNoCliCompletion({ itemDir: item, fileName: '03-评审-WorkBuddy.md', wakeRows: wakeRowClaimed, item: '第 109 条', targetName: 'WorkBuddy', needOriginalCheck: true });
    assert.strictEqual(r.c1_exists, false);
  });

  // 15. 会签单行 diff + 07 变更作废
  test('15 会签只写一行（diff=1）且绑定 07 哈希；07 被改即拒签/作废并停', () => {
    const dir = tmpdir('cosign');
    const f = path.join(dir, '07-最终方案.md');
    const text = '# 07\n\n## 五、会签（全部「认可」才可进拍板）\n\n- Trae：认可 / 2026-12-20 17:30 / 03-评审-Trae.md\n- dsh：待签\n- WorkBuddy：待签\n\n## 六、其他\n正文\n';
    fs.writeFileSync(f, text, 'utf8');
    const bound = audit.sha256(fs.readFileSync(f));
    const aud = audit.createAudit(dir);
    const r = wr.writeCosignLine(f, 'dsh', '认可 / 2026-12-20 17:36 / 03-评审-dsh.md + 05-汇总.md + 07 v1', bound, aud);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.line, 6);
    const after = fs.readFileSync(f, 'utf8').split('\n');
    const before = text.split('\n');
    const diff = [];
    for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) diff.push(i + 1);
    assert.deepStrictEqual(diff, [6]);
    const r2 = wr.writeCosignLine(f, 'WorkBuddy', '认可 / 2026-12-20 17:40 / x', bound, aud);
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.error, '07_hash_changed_or_invalidated');
    assert.strictEqual(wr.check07Unchanged(audit.sha256(fs.readFileSync(f)), bound).stop, true);
    assert.strictEqual(wr.writeCosignLine(f, 'WorkBuddy', 'ok', audit.sha256(fs.readFileSync(f))).ok, false);
    const h1 = audit.sha256(fs.readFileSync(f));
    const r3 = wr.writeCosignLine(f, 'WorkBuddy', '要改第 3 条：补充说明', audit.sha256(fs.readFileSync(f)));
    assert.strictEqual(r3.ok, true);
    assert.strictEqual(r3.write07, false);
    assert.strictEqual(audit.sha256(fs.readFileSync(f)), h1);
    const okText = '## 会签\n- Trae：认可 / 2026-12-20 17:30 / a\n- WorkBuddy：认可 / 2026-12-20 17:40 / b\n- dsh：认可 / 2026-12-20 17:36 / c\n';
    const ev = wr.evaluateCosigns(okText, ['Trae', 'WorkBuddy', 'dsh']);
    assert.strictEqual(ev.allSigned, true);
  });

  // 16. 第三方并发修改
  await testAsync('16 第三方并发修改：调用期间目标文件被改写 → 写入被拒、不覆盖', async () => {
    const { res } = await runCliCase('jsonl', {
      ctx: {
        onBeforeWrite: (c) => {
          const target = path.join(c.itemDir, '03-评审-Trae.md');
          fs.writeFileSync(target, '第三方并发写入\n', 'utf8');
          return { fail: false };
        }
      }
    });
    assert.strictEqual(res.ok, false);
    assert.ok(/target_exists_diff_hash/.test(res.error));
    const b1 = audit.sha256(Buffer.from('abc'));
    assert.strictEqual(wr.detectConcurrentChange(b1, Buffer.from('abcd')).changed, true);
    assert.strictEqual(wr.detectConcurrentChange(b1, Buffer.from('abc')).changed, false);
  });

  // 17. 快照回滚
  test('17 快照回滚：先恢复 WAKE 目标行与 STATUS 阶段/等谁（历史行/其他字段不动），再删 outbox', () => {
    const env = makeEnv('rollback');
    const snapDir = path.join(env.outbox, 'snapshots');
    const snaps = wr.snapshotFiles([env.wakeFile, env.statusFile], snapDir, '20261220-180000');
    assert.strictEqual(snaps.length, 2);
    const w0 = fs.readFileSync(env.wakeFile, 'utf8');
    const w1 = w0.replace('| 待接 |', '| 已接 |') + '2026-12-20 18:01:00 | 用户 | 指令 | 第 109 条 | 已接 | x | 历史行\n';
    fs.writeFileSync(env.wakeFile, w1, 'utf8');
    const s0 = fs.readFileSync(env.statusFile, 'utf8');
    const s1 = s0.replace('阶段：待评审', '阶段：待汇总').replace(/等谁：.*/, '等谁：汇总方(Trae)').replace('上一动作：测试', '上一动作：已汇总');
    fs.writeFileSync(env.statusFile, s1, 'utf8');
    const wSnap = fs.readFileSync(path.join(snapDir, 'WAKE.md.20261220-180000.snap'), 'utf8');
    const sSnap = fs.readFileSync(path.join(snapDir, 'STATUS.md.20261220-180000.snap'), 'utf8');
    const rw = wr.restoreWakeTargetRow(fs.readFileSync(env.wakeFile, 'utf8'), wSnap, { item: '第 109 条', target: '评审方(Trae)', reason: '评审' });
    assert.strictEqual(rw.ok, true);
    assert.strictEqual(rw.diffLines, 1);
    assert.ok(rw.text.includes('| 待接 |'));
    assert.ok(rw.text.includes('历史行'));
    const rs = wr.restoreStatusPhase(fs.readFileSync(env.statusFile, 'utf8'), sSnap);
    assert.strictEqual(rs.ok, true);
    assert.ok(rs.text.includes('阶段：待评审'));
    assert.ok(rs.text.includes('等谁：评审方(Trae,WorkBuddy,dsh)'));
    assert.ok(rs.text.includes('上一动作：已汇总'));
    fs.rmSync(snapDir, { recursive: true, force: true });
    assert.strictEqual(fs.existsSync(snapDir), false);
  });

  // 18. 第123条：0 额账本不再阻断派发
  await testAsync('18 第123条：0 额账本仍派发，正常启动 CLI、仅统计扣次', async () => {
    const env = makeEnv('budgetgate', { agent: 'Trae', approvedTotal: 0 });
    const counter = { n: 0 };
    const r = await router.handleCliRow({
      dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox, audit: env.auditObj, budget: env.budget, cfg: {},
      now: new Date('2026-12-20 17:40:00'), phase: '待评审', waiting: '评审方(Trae,WorkBuddy,dsh)', itemNo: '109', agent: 'Trae',
      role: '评审方', item: '第 109 条', files: [], originalFile: env.originalFile, remainingReviewers: ['WorkBuddy', 'dsh'], isLastReviewer: false,
      cwd: env.base, spawn: spawnWithFake('jsonl', counter), eventName: 'agent_message'
    });
    assert.strictEqual(r.ok, true, JSON.stringify({ error: r.error, blockedBy: r.blockedBy }));
    assert.strictEqual(env.budget.totalUsed, 1);
    assert.strictEqual(counter.n, 1);
  });

  // 19. F5/F6：dsh never + 真实可执行入口
  test('19 无 CLI 目标不生成规格；复制卡格式；F5 dsh 参数=never；F6 写死绝对 .exe 入口（存在且 PE 头）', () => {
    assert.strictEqual(pk.buildSpawnSpec('WorkBuddy', 'x', null, CLI_OPTS).ok, false);
    assert.strictEqual(pk.buildSpawnSpec('豆包', 'x', null, CLI_OPTS).ok, false);
    const dshPath = 'C:\\Users\\16507\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe';
    const dshCli = 'C:\\Users\\16507\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js';
    const dsh = pk.buildSpawnSpec('dsh', 'x', null, CLI_OPTS);
    assert.strictEqual(dsh.cmd, dshPath);
    assert.deepStrictEqual(dsh.args, ['--expose-internals', dshCli, '--profile', 'headless', '--permission-mode', 'read-only', '--approval-policy', 'never', '-']);
    assert.deepStrictEqual(dsh.env, { ELECTRON_RUN_AS_NODE: '1' });
    assert.ok(!dsh.args.includes('ask'));
    assert.strictEqual(dsh.shell, false);
    assert.strictEqual(dsh.input, 'x');
    const trae = pk.buildSpawnSpec('Trae', 'x', null, CLI_OPTS);
    assert.strictEqual(trae.cmd, 'C:\\Users\\16507\\AppData\\Local\\Programs\\TraeCLI\\bin\\traex.exe');
    assert.strictEqual(trae.env, undefined);
    // 静态验证：入口是存在的绝对 .exe（PE 头 MZ），不是 shell:false 下会 ENOENT/EINVAL 的裸名或 .cmd
    for (const s of [trae, dsh]) {
      assert.ok(path.isAbsolute(s.cmd));
      assert.ok(s.cmd.toLowerCase().endsWith('.exe'));
      assert.ok(!s.cmd.toLowerCase().endsWith('.cmd'));
      assert.ok(fs.existsSync(s.cmd), '入口不存在: ' + s.cmd);
      const fd = fs.openSync(s.cmd, 'r');
      const head = Buffer.alloc(2);
      fs.readSync(fd, head, 0, 2, 0);
      fs.closeSync(fd);
      assert.strictEqual(head.toString('latin1'), 'MZ');
    }
    assert.ok(dsh.args[1].includes('app.asar') && dsh.args[1].endsWith('dsh-desktop-host\\lib\\cli.js'));
    const card = pk.buildCard({ to: 'WorkBuddy', projectRootAbs: 'D:\\stock analyzer\\stock-analyzer', item: '109', role: '评审方', readFiles: ['STATUS.md', '07-最终方案.md'], doneAction: '写 03-评审-WorkBuddy.md 并把 STATUS 改成「待评审 / 等评审方(...)」' });
    assert.ok(card.startsWith('—— 把下面整段复制发给【WorkBuddy】——'));
    assert.ok(card.includes('用 ai-consensus 技能，项目 D:\\stock analyzer\\stock-analyzer，接第 109 条评审方'));
  });

  // 20. 安全阀纯函数
  test('20 安全阀：连续 2 次同因同指纹 → 停（纯函数）', () => {
    const b = audit.createEmptyBudget(3);
    const fp = { stop_reason: 'parse_fail', files_hash: 'abc', confirm: false, blocked: [] };
    assert.strictEqual(audit.checkSafetyValve(b, fp).stop, false);
    audit.noteAttempt(b, fp);
    assert.strictEqual(audit.checkSafetyValve(b, Object.assign({}, fp)).stop, false);
    audit.noteAttempt(b, Object.assign({}, fp));
    assert.strictEqual(audit.checkSafetyValve(b, Object.assign({}, fp)).stop, true);
  });

  // 21. F1 真实 00-原话 7 轮（含两反引号；第7轮为 S2 拍板原话）
  test('21 F1 真实 00-原话 7 轮读全：长度 7/344/17/24/84/24/5、锚点一致、5/6 轮双反引号与第7轮进包；坏原话 fail-closed', () => {
    const real00 = path.join(ROOT, 'dialogue', '109-自动递话调度器', '00-原话.md');
    const rounds = pk.readOriginalRounds(real00);
    assert.strictEqual(rounds.length, 7);
    assert.deepStrictEqual(rounds.map((r) => r.text.length), [7, 344, 17, 24, 84, 24, 5]);
    for (const r of rounds) {
      assert.strictEqual(r.valid, true, '第' + r.round + '轮无效: ' + r.error);
      assert.strictEqual(pk.verifyAnchor(r, 10).ok, true, '第' + r.round + '轮锚点不符');
    }
    assert.ok(rounds[4].text.includes('你们表决'));
    assert.ok(rounds[5].text.includes('先批 S1'));
    assert.strictEqual(rounds[6].text, '批准 S2');
    const pkt = pk.buildPacket({
      projectLabel: 'stock-analyzer', dialogueRel: '../dialogue/109-自动递话调度器', item: '109', role: '评审方', targetAgent: 'Trae',
      files: ['STATUS.md'], originalRounds: rounds, expectedFile: '03-评审-Trae.md',
      expectedStatus: '待评审 / 评审方(WorkBuddy,dsh)', forbidden: ['不得写业务代码'], format: ''
    });
    assert.strictEqual(pkt.ok, true, pkt.error);
    assert.ok(pkt.text.includes('### 第 5 轮'));
    assert.ok(pkt.text.includes('### 第 6 轮'));
    assert.ok(pkt.text.includes('### 第 7 轮'));
    assert.ok(pkt.text.includes('先批 S1'));
    assert.ok(pkt.text.includes('批准 S2'));
    assert.ok(pkt.text.includes('84 字'));
    // 坏原话 1：双反引号内空正文 → 轮次 invalid，buildPacket 拒绝
    const d1 = tmpdir('bad00');
    const bad1 = path.join(d1, '00.md');
    fs.writeFileSync(bad1, '# 00\n\n## 第 1 轮 | t | w\n\n``text\n\n``\n\n锚点：首10字=x / 末10字=x / 总字数=0\n');
    const r1 = pk.readOriginalRounds(bad1);
    assert.strictEqual(r1.length, 1);
    assert.strictEqual(r1[0].valid, false);
    assert.strictEqual(pk.validateRounds(r1).ok, false);
    const p1 = pk.buildPacket({ projectLabel: 'x', dialogueRel: '../dialogue/x', item: '109', role: '评审方', targetAgent: 'Trae', files: [], originalRounds: r1, expectedFile: 'a.md', expectedStatus: 'x', forbidden: [], format: '' });
    assert.strictEqual(p1.ok, false);
    assert.ok(/original_rounds_invalid/.test(p1.error));
    // 坏原话 2：锚点不符
    const bad2 = path.join(d1, '00b.md');
    fs.writeFileSync(bad2, '# 00\n\n## 第 1 轮 | t | w\n\n``text\n另开调度器任务\n``\n\n锚点：首10字=错 / 末10字=错 / 总字数=99\n');
    const r2 = pk.readOriginalRounds(bad2);
    assert.strictEqual(r2[0].valid, false);
    assert.ok(/anchor_mismatch/.test(r2[0].error));
    assert.strictEqual(pk.buildPacket({ projectLabel: 'x', dialogueRel: '../dialogue/x', item: '109', role: '评审方', targetAgent: 'Trae', files: [], originalRounds: r2, expectedFile: 'a.md', expectedStatus: 'x', forbidden: [], format: '' }).ok, false);
    // 缺原话也 fail-closed
    assert.strictEqual(pk.buildPacket({ projectLabel: 'x', dialogueRel: '../dialogue/x', item: '109', role: '评审方', targetAgent: 'Trae', files: [], originalRounds: [], expectedFile: 'a.md', expectedStatus: 'x', forbidden: [], format: '' }).ok, false);
  });

  // 22. F3 非最后评审端到端写回（磁盘验证）
  await testAsync('22 F3 成功写回（非最后评审）：WAKE 目标行→已接、历史行逐字不动、STATUS 不改、09 记行、budget.json 落盘', async () => {
    const env = makeEnv('wb-nonlast', { agent: 'Trae' });
    const hist = '2026-12-20 16:00:00 | 用户 | 拍板 | 第 109 条 | 已接 | 待拍板 / 2026-12-20 16:00 | 历史行不动\n';
    fs.writeFileSync(env.wakeFile, hist + fs.readFileSync(env.wakeFile, 'utf8'), 'utf8');
    const histBefore = hist.trim();
    const statusBefore = fs.readFileSync(env.statusFile, 'utf8');
    const r = await router.handleCliRow({
      dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox, audit: env.auditObj, budget: env.budget, cfg: {},
      now: new Date('2026-12-20 17:40:00'), phase: '待评审', waiting: '评审方(Trae,WorkBuddy,dsh)', itemNo: '109', agent: 'Trae',
      role: '评审方', reason: '评审', item: '第 109 条', files: ['STATUS.md'], originalFile: env.originalFile,
      remainingReviewers: ['WorkBuddy', 'dsh'], isLastReviewer: false, lastIsProposer: false,
      cwd: env.base, spawn: spawnWithFake('jsonl'), eventName: 'agent_message'
    });
    assert.strictEqual(r.ok, true, JSON.stringify(r.error));
    const rows = sc.readWake(env.wakeFile);
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[0].raw, histBefore);
    assert.strictEqual(rows[1].state, '已接');
    assert.strictEqual(fs.readFileSync(env.statusFile, 'utf8'), statusBefore);
    assert.ok(fs.readFileSync(env.nineFile, 'utf8').includes('调度器：Trae（评审方）完成'));
    const diskBudget = audit.loadBudget(env.outbox);
    assert.strictEqual(diskBudget.totalUsed, 1);
    assert.strictEqual(diskBudget.windowCalls, 1);
    assert.strictEqual(r.writeback.status_changed, false);
    assert.strictEqual(r.writeback.wake_state, '已接');
    assert.strictEqual(r.writeback.nine_ok, true);
  });

  // 23. F3 最后一位评审：STATUS 阶段/等谁 + 更新时间写回，其他字段不动
  await testAsync('23 F3/M7 成功写回（最后评审）：STATUS→待汇总 / 汇总方(dsh)（最后评审人 Trae≠汇总方）、更新时间更新、其余字段不动；WAKE→已接；09 记行；预算落盘', async () => {
    const env = makeEnv('wb-last', { agent: 'Trae' });
    fs.writeFileSync(env.statusFile, fs.readFileSync(env.statusFile, 'utf8').replace(/等谁：.*/, '等谁：评审方(Trae)'), 'utf8');
    const before = fs.readFileSync(env.statusFile, 'utf8');
    const r = await router.handleCliRow({
      dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox, audit: env.auditObj, budget: env.budget, cfg: {},
      now: new Date('2026-12-20 17:40:00'), phase: '待评审', waiting: '评审方(Trae)', itemNo: '109', agent: 'Trae',
      role: '评审方', reason: '评审', item: '第 109 条', files: ['STATUS.md'], originalFile: env.originalFile,
      remainingReviewers: [], isLastReviewer: true, lastIsProposer: false, expectedFile: '03-评审-Trae.md',
      summarizer: 'dsh',
      cwd: env.base, spawn: spawnWithFake('jsonl'), eventName: 'agent_message'
    });
    assert.strictEqual(r.ok, true, JSON.stringify(r.error));
    const after = fs.readFileSync(env.statusFile, 'utf8');
    assert.ok(after.includes('阶段：待汇总'));
    assert.ok(after.includes('等谁：汇总方(dsh)'));
    assert.ok(after.includes('任务：109-自动递话调度器'));
    assert.ok(after.includes('参与方：提案方 豆包；施工方 豆包；验收方 dsh'));
    assert.ok(after.includes('上一动作：测试'));
    const oldTime = /^更新时间：(.*)$/m.exec(before)[1];
    const newTime = /^更新时间：(.*)$/m.exec(after)[1];
    assert.notStrictEqual(newTime, oldTime);
    assert.strictEqual(sc.readWake(env.wakeFile)[0].state, '已接');
    assert.ok(fs.readFileSync(env.nineFile, 'utf8').includes('STATUS → 待汇总 / 汇总方(dsh)'));
    assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1);
    assert.ok(fs.existsSync(path.join(env.item, '03-评审-Trae.md')));
  });

  // 24. F4 安全阀接入真实 handleCliRow：连续两次同因，第二次启动 CLI 前停
  await testAsync('24 F4 安全阀真实路径：同因失败两次，第二次在启动 CLI 前停、不扣新次、WAKE→待用户、计数持久化', async () => {
    const env = makeEnv('valve', { agent: 'dsh' });
    const baseCtx = () => ({
      dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox, cfg: {},
      phase: '待评审', waiting: '评审方(dsh,Trae,WorkBuddy)', itemNo: '109', agent: 'dsh',
      role: '评审方', reason: '评审', item: '第 109 条', files: ['STATUS.md'], originalFile: env.originalFile,
      remainingReviewers: ['Trae', 'WorkBuddy'], isLastReviewer: false, lastIsProposer: false,
      cwd: env.base, eventName: 'agent_message'
    });
    const c1 = { n: 0 };
    const r1 = await router.handleCliRow(Object.assign(baseCtx(), {
      now: new Date('2026-12-20 17:40:00'), audit: env.auditObj, budget: env.budget, spawn: spawnWithFake('garbage', c1)
    }));
    assert.strictEqual(r1.ok, false);
    assert.ok(/parse:no_block/.test(r1.error));
    assert.strictEqual(c1.n, 1);
    assert.strictEqual(env.budget.totalUsed, 1);
    let disk = audit.loadBudget(env.outbox);
    assert.strictEqual(disk.lastStopReason, 'parse:no_block');
    assert.strictEqual(disk.repeatReasonCount, 1);
    assert.strictEqual(sc.readWake(env.wakeFile)[0].state, '失败');
    // 第二次：从磁盘重读预算（模拟重启），同因同文件 → 启动 CLI 前停
    const c2 = { n: 0 };
    const outbox2Audit = audit.createAudit(env.outbox);
    const r2 = await router.handleCliRow(Object.assign(baseCtx(), {
      now: new Date('2026-12-20 17:42:00'), audit: outbox2Audit, budget: disk, spawn: spawnWithFake('garbage', c2)
    }));
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.error, 'safety_valve_stop');
    assert.strictEqual(c2.n, 0, '第二次同因必须在启动 CLI 前停');
    disk = audit.loadBudget(env.outbox);
    assert.strictEqual(disk.totalUsed, 1, '安全阀停不扣新次数');
    assert.strictEqual(disk.repeatReasonCount, 2);
    assert.strictEqual(sc.readWake(env.wakeFile)[0].state, '待用户');
    assert.ok(outbox2Audit.entries().some((e) => e.event === 'safety_valve_stop'));
  });

  // 25. F3 非原子：文件已写但状态写回失败 → 停，不自动删/不重试，审计留路径与哈希
  await testAsync('25 F3 文件写成但状态写回失败：立即停、审计记路径与哈希、不自动删/不重试', async () => {
    const env = makeEnv('wb-fail', { agent: 'Trae' });
    fs.writeFileSync(env.statusFile, fs.readFileSync(env.statusFile, 'utf8').replace(/等谁：.*/, '等谁：评审方(Trae)'), 'utf8');
    const r = await router.handleCliRow({
      dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox, audit: env.auditObj, budget: env.budget, cfg: {},
      now: new Date('2026-12-20 17:40:00'), phase: '待评审', waiting: '评审方(Trae)', itemNo: '109', agent: 'Trae',
      role: '评审方', reason: '评审', item: '第 109 条', files: ['STATUS.md'], originalFile: env.originalFile,
      remainingReviewers: [], isLastReviewer: true, lastIsProposer: false, expectedFile: '03-评审-Trae.md', summarizer: 'dsh',
      cwd: env.base, spawn: spawnWithFake('jsonl'), eventName: 'agent_message',
      onBeforeWrite: (c) => { fs.unlinkSync(path.join(c.itemDir, 'STATUS.md')); return { fail: false }; }
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.stop, true);
    assert.ok(/^state_writeback_failed:/.test(r.error));
    const resultFile = path.join(env.item, '03-评审-Trae.md');
    assert.ok(fs.existsSync(resultFile), '已写结果文件不得自动删除');
    const failedEv = env.auditObj.entries().filter((e) => e.event === 'state_writeback_failed').pop();
    assert.ok(failedEv);
    assert.strictEqual(failedEv.stop, true);
    assert.strictEqual(failedEv.result_sha256, audit.sha256(fs.readFileSync(resultFile)));
    assert.strictEqual(sc.readWake(env.wakeFile)[0].state, '派发中', 'STATUS 失败时停在派发中，不伪装已接');
    assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1);
  });

  // 26. F7 窗口预算（3 轮 / 9 次 / 每端 6 / 15 分钟）、冷却自结束起算、耗时记录
  test('26 F7 预算窗口：roundMax=3、perRunMax=9、perAgentMax=6、墙钟 15 分钟重置；冷却自调用结束起算并记 durationMs', () => {
    const b = audit.createEmptyBudget(20);
    const t0 = new Date('2026-12-20 20:00:00');
    assert.strictEqual(audit.canCall(b, {}, 'Trae', t0).allowed, true);
    // 冷却自调用结束起算
    audit.recordConsume(b, 'Trae', new Date('2026-12-20 20:00:10'), { durationMs: 5000 });
    assert.strictEqual(b.lastCallEndMs, new Date('2026-12-20 20:00:10').getTime());
    assert.strictEqual(b.lastCallDurationMs, 5000);
    const cCool1 = audit.canCall(b, {}, 'Trae', new Date('2026-12-20 20:01:05'));
    assert.strictEqual(cCool1.allowed, false);
    assert.ok(cCool1.blockedBy.includes('cooldown60s'));
    assert.strictEqual(audit.canCall(b, {}, 'Trae', new Date('2026-12-20 20:01:11')).allowed, true);
    // 第123条：3 轮/9 次/每端 6 次/墙钟均不再阻断，仅统计与窗口重置保留
    const b2 = audit.createEmptyBudget(20);
    for (let i = 0; i < 3; i++) audit.recordConsume(b2, 'Trae', new Date(t0.getTime() + (i + 1) * 61000), { round: true });
    const cRound = audit.canCall(b2, {}, 'Trae', new Date(t0.getTime() + 4 * 61000));
    assert.strictEqual(cRound.allowed, true, JSON.stringify(cRound.blockedBy));
    assert.strictEqual(cRound.blockedBy.includes('roundMax'), false);
    assert.strictEqual(cRound.counts.roundMax.used, 3);
    // 单窗口 9 次上限（round 关闭以单独验证 perRunMax）
    const cfgWide = { chainMax: 20, perDayMax: 20, roundMax: 20, perAgentMax: 20 };
    const b3 = audit.createEmptyBudget(20);
    for (let i = 0; i < 9; i++) audit.recordConsume(b3, 'Trae', new Date(t0.getTime() + (i + 1) * 61000), { round: false });
    const cRun = audit.canCall(b3, cfgWide, 'Trae', new Date(t0.getTime() + 10 * 61000));
    assert.strictEqual(cRun.allowed, true, JSON.stringify(cRun.blockedBy));
    assert.strictEqual(cRun.blockedBy.includes('perRunMax'), false);
    assert.strictEqual(cRun.counts.perRunMax.used, 9);
    // 墙钟 15 分钟：保留 ensureWindow 统计重置节拍（9 次/轮次清零），但不阻断派发
    const cReset = audit.canCall(b3, cfgWide, 'Trae', new Date(t0.getTime() + 20 * 61000));
    assert.strictEqual(cReset.allowed, true, JSON.stringify(cReset.blockedBy));
    assert.ok(!cReset.blockedBy.includes('perRunMax'));
    assert.strictEqual(cReset.leftBy.perRunMax, 9);
    assert.strictEqual(cReset.leftBy.roundMax, 20);
    assert.strictEqual(cReset.counts.approvedTotal.used, 9);
    assert.strictEqual(cReset.counts.approvedTotal.approved, 20);
    // 每端 6：不再阻断
    const b4 = audit.createEmptyBudget(20);
    for (let i = 0; i < 6; i++) audit.recordConsume(b4, 'dsh', new Date(t0.getTime() + (i + 1) * 61000), { round: false });
    const cAgent = audit.canCall(b4, Object.assign({}, cfgWide, { perAgentMax: 6 }), 'dsh', new Date(t0.getTime() + 7 * 61000));
    assert.strictEqual(cAgent.blockedBy.includes('perAgentMax'), false);
    assert.strictEqual(cAgent.allowed, true);
    assert.strictEqual(cAgent.counts.perAgentMax.used, 6);
  });

  // 27. F7 UTF-8 分块输出不损坏
  await testAsync('27 F7 executor 多字节 UTF-8 跨 chunk：Buffer.concat 后解码，中文/四字节字符不损坏', async () => {
    const spec = { cmd: 'fake', args: [], input: '', shell: false };
    const res = await ex.runCommand(spec, { cwd: FAKE_DIR, timeoutMs: 8000, spawn: spawnWithFake('utf8split') });
    assert.strictEqual(res.ok, true, JSON.stringify(res.error));
    assert.strictEqual(res.stdout, '中文测试：调度器逐字输出，跨块多字节不损坏𠀀。');
    assert.strictEqual(typeof res.endedAt, 'number');
    assert.strictEqual(typeof res.durationMs, 'number');
  });

  // 28. F6 启动选项合流（不启动真实 CLI）：runCommand 把固定 exe/shell:false/固定 env 传给 spawn，任务包只走 stdin
  await testAsync('28 F6 runCommand 启动选项：固定 exe、shell:false、合并固定 env ELECTRON_RUN_AS_NODE=1，任务包只在 stdin 不进 argv/env', async () => {
    const packetText = '机密任务包-不应进argv或env-标记Z9';
    const spec = pk.buildSpawnSpec('dsh', packetText, null, CLI_OPTS);
    let captured = null;
    const fakeSpawn = (cmd, args, opts) => {
      captured = { cmd, args, opts };
      // 用 Node 自身做替身读取 stdin 后退出，验证 stdin 收到任务包；不启动真实 CLI
      return spawn(process.execPath, [FAKE_SCRIPT, 'plain'], opts);
    };
    const res = await ex.runCommand(spec, { cwd: FAKE_DIR, timeoutMs: 5000, spawn: fakeSpawn, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT } });
    assert.ok(captured);
    assert.strictEqual(captured.cmd, spec.cmd);
    assert.deepStrictEqual(captured.args, spec.args);
    assert.strictEqual(captured.opts.shell, false);
    assert.strictEqual(captured.opts.env.ELECTRON_RUN_AS_NODE, '1');
    assert.ok(!JSON.stringify(captured.args).includes('机密任务包'));
    assert.ok(!JSON.stringify(captured.opts.env).includes('机密任务包'));
    assert.strictEqual(res.ok, true, JSON.stringify(res.error));
    assert.ok(res.stdout.startsWith('FILE:')); // 假 CLI 从 stdin 读到任务包并输出标记块
  });

  // ---------- 任务级自动激活入口 relay/entry.js 离线测试（假 CLI，不跑真实调用） ----------
function makeEntryEnv(tag, o) {
  const opt = o || {};
  const root = tmpdir('entry-' + tag);
  const dirName = opt.dirName || '120-自动入口测试';
  const item = path.join(root, 'dialogue', dirName);
  const outbox = path.join(item, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  const original = '# 00-原话（自动入口测试）\n\n## 第 1 轮 | 2026-12-20 18:00 | 来源窗口：用户\n\n```text\n下任务就自动启动调度器\n```\n\n锚点：首10字=下任务就自动启动调度 / 末10字=任务就自动启动调度器 / 总字数=11\n';
  fs.writeFileSync(path.join(item, '00-原话.md'), original, 'utf8');
  fs.writeFileSync(path.join(item, '13-任务卡.md'), '# 任务卡\n\n- 测试\n', 'utf8');
  fs.writeFileSync(path.join(item, 'progress.md'), '# 施工报告\n', 'utf8');
  const updated = opt.updated || '2026-12-20 18:00';
  const phase = opt.phase || '待评审';
  const waiting = opt.waiting || '评审方(Trae)';
  const status = '任务：' + dirName + '\n\n阶段：' + phase + '\n等谁：' + waiting + '\n参与方：提案方 豆包；施工方 豆包；验收方 dsh；汇总方=dsh\n上一动作：测试\n更新时间：' + updated + '\n';
  const statusFile = path.join(item, 'STATUS.md');
  fs.writeFileSync(statusFile, status, 'utf8');
  const wakeFile = path.join(root, 'dialogue', 'WAKE.md');
  const itemLabel = '第 ' + parseInt((/^(\d+)-/.exec(dirName) || [])[1] || '120', 10) + ' 条';
  const wakeRow = opt.wakeRow !== undefined ? opt.wakeRow : ('2026-12-20 18:00:00 | ' + (opt.wakeTarget || '评审方(Trae)') + ' | ' + (opt.wakeReason || '评审') + ' | ' + itemLabel + ' | 待接 | ' + phase + ' / ' + updated + ' | 自动入口测试\n');
  fs.writeFileSync(wakeFile, wakeRow, 'utf8');
  fs.writeFileSync(path.join(item, '09-接力包.md'), '# 09-接力包\n', 'utf8');
  // 146：旧自动入口夹具显式 CLI 名册 + legacy 白名单（11 整文件哈希 + task_no；不改 STATUS 标记）
  fs.writeFileSync(path.join(root, 'dialogue', 'agents.json'), JSON.stringify({ agents: [
    { name: 'WorkBuddy', roles: ['reviewer'], cli: null },
    { name: '豆包', roles: ['proposer', 'builder'], cli: null },
    { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: 'traecli' },
    { name: 'dsh', roles: ['reviewer', 'summarizer', 'budget_approver'], cli: 'dsh' }
  ] }, null, 2) + '\n', 'utf8');
  const board11 = path.join(item, '11-拍板.md');
  fs.writeFileSync(board11, '# 11-拍板（测试夹具）\n用户原话：按方案执行\n', 'utf8');
  const bhash = audit.sha256(fs.readFileSync(board11));
  fs.mkdirSync(path.join(root, 'relay'), { recursive: true });
  fs.writeFileSync(path.join(root, 'relay', 'test-gate-legacy.json'), JSON.stringify({ version: 1, tasks: [{ task_no: '108', board_sha256: bhash }, { task_no: '120', board_sha256: bhash }] }, null, 2) + '\n', 'utf8');
  audit.loadBudget(outbox, { approvedTotal: opt.approvedTotal === undefined ? 3 : opt.approvedTotal });
  return { root, dirName, item, outbox, dialogue: path.join(root, 'dialogue'), statusFile, wakeFile };
}

await testAsync('29 入口解析：--item 108 按条号定位 dialogue 目录；缺失报错不静默', async () => {
  const root = tmpdir('entry-resolve');
  const d = path.join(root, 'dialogue', '108-洞察技能复查');
  fs.mkdirSync(d, { recursive: true });
  const t = entry.resolveTaskDir(root, '108');
  assert.strictEqual(t.dirName, '108-洞察技能复查');
  assert.strictEqual(t.itemNo, '108');
  assert.strictEqual(t.itemLabel, '第 108 条');
  assert.throws(() => entry.resolveTaskDir(root, '999'), /item_not_found/);
});

await testAsync('30 自动入口·验收通过：无需口令直接推进 14-验收-dsh.md、硬闸通过、STATUS→已归档/无、WAKE→已接', async () => {
  const env = makeEntryEnv('accept-pass', {
    dirName: '108-洞察技能复查', phase: '待验收', waiting: '验收方(dsh)', wakeTarget: '验收方(dsh)', wakeReason: '验收'
  });
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '108', spawn: spawnWithFake('plain', c), timeoutMs: 5000 });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.calls, 1);
  assert.strictEqual(c.n, 1);
  assert.strictEqual(r.reason, 'terminal_or_user_phase:已归档');
  const st = sc.readStatus(env.statusFile);
  assert.strictEqual(st.phase, '已归档');
  assert.strictEqual(st.waiting, '无');
  const f = path.join(env.item, '14-验收-dsh.md');
  assert.ok(fs.existsSync(f));
  assert.ok(fs.readFileSync(f, 'utf8').startsWith('<!-- relay-provenance:'));
  assert.strictEqual(sc.readWake(env.wakeFile)[0].state, '已接');
  assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1);
  assert.ok(fs.readFileSync(path.join(env.item, '09-接力包.md'), 'utf8').includes('（验收方）完成'));
});

await testAsync('31 自动入口·验收不通过：STATUS→待执行/施工方(豆包)、自动写返工 WAKE 行、给施工方出卡并停', async () => {
  const env = makeEntryEnv('accept-fail', {
    dirName: '108-洞察技能复查', phase: '待验收', waiting: '验收方(dsh)', wakeTarget: '验收方(dsh)', wakeReason: '验收'
  });
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '108', spawn: spawnWithFake('accept_fail', c), timeoutMs: 5000 });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.calls, 1);
  assert.strictEqual(r.reason, 'card_generated_stop');
  const st = sc.readStatus(env.statusFile);
  assert.strictEqual(st.phase, '待执行');
  assert.strictEqual(st.waiting, '施工方(豆包)');
  const rows = sc.readWake(env.wakeFile);
  const rework = rows.find((x) => x.ok && x.reason === '返工' && x.state === '待接');
  assert.ok(rework, '应写返工 WAKE 待接行');
  assert.ok(sc.targetIncludes(rework, '豆包'));
  assert.strictEqual(r.cards.length, 1);
  assert.ok(r.cards[0].to.includes('豆包'));
  assert.ok(fs.existsSync(r.cards[0].file));
});

await testAsync('32 自动入口·无 CLI 目标：只出五行复制卡，不启动 CLI、不扣预算', async () => {
  const env = makeEntryEnv('no-cli', { phase: '待评审', waiting: '评审方(WorkBuddy)', wakeTarget: '评审方(WorkBuddy)', wakeReason: '评审' });
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '120', spawn: spawnWithFake('smart', c), timeoutMs: 5000 });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.calls, 0);
  assert.strictEqual(c.n, 0, '不得启动任何 CLI');
  assert.strictEqual(r.reason, 'card_generated_stop');
  assert.strictEqual(r.cards.length, 1);
  const cardText = fs.readFileSync(r.cards[0].file, 'utf8');
  assert.ok(cardText.includes('—— 把下面整段复制发给【WorkBuddy】——'));
  assert.ok(cardText.includes('接第 120 条'));
  assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 0);
});

await testAsync('33 自动入口·全链自动推进（单一评审）：评审→待汇总→同人继续汇总→待会签→会签认可→待拍板/用户', async () => {
  const env = makeEntryEnv('full-chain', { phase: '待评审', waiting: '评审方(Trae)' });
  const c = { n: 0 };
  const t0 = new Date('2026-12-20 18:10:00').getTime();
  const clock = { ms: t0 };
  const r = await entry.runTask({
    projectRoot: env.root, item: '120', spawn: spawnWithFake('smart', c), timeoutMs: 5000,
    clock, sleep: async (ms) => { clock.ms += ms; }, maxSteps: 10
  });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.calls, 3, JSON.stringify(r.results));
  assert.strictEqual(c.n, 3);
  const st = sc.readStatus(env.statusFile);
  assert.strictEqual(st.phase, '待拍板');
  assert.strictEqual(st.waiting, '用户');
  assert.ok(fs.existsSync(path.join(env.item, '03-评审-Trae.md')));
  assert.ok(fs.existsSync(path.join(env.item, '07-最终方案.md')));
  assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 3);
  const a = audit.createAudit(env.outbox).entries();
  assert.ok(a.some((e) => e.event === 'cooldown_wait'), '应等待冷却后继续自动推进');
  assert.strictEqual(r.results.filter((x) => x.ok).length, 3);
});

await testAsync('34 自动入口·STOP 存在即停：不启动 CLI、不扣预算、不写结果', async () => {
  const env = makeEntryEnv('stop', { phase: '待评审', waiting: '评审方(Trae)' });
  fs.writeFileSync(path.join(env.item, 'STOP'), 'stop\n', 'utf8');
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '120', spawn: spawnWithFake('smart', c), timeoutMs: 5000 });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.reason, 'STOP_present');
  assert.strictEqual(r.calls, 0);
  assert.strictEqual(c.n, 0);
  assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 0);
  assert.ok(!fs.existsSync(path.join(env.item, '03-评审-Trae.md')));
});

await testAsync('35 自动入口·第123条：预算默认 0 不再阻断，仍可派发并统计扣次', async () => {
  const env = makeEntryEnv('budget0', { phase: '待评审', waiting: '评审方(Trae)', wakeTarget: '评审方(Trae)', wakeReason: '评审', approvedTotal: 0 });
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '120', spawn: spawnWithFake('jsonl', c), timeoutMs: 5000 });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(r.calls >= 1, JSON.stringify(r.results));
  assert.ok(c.n >= 1);
  assert.strictEqual(audit.loadBudget(env.outbox).approvedTotal, 0);
  assert.ok(audit.loadBudget(env.outbox).totalUsed >= r.calls);
  assert.ok(sc.readWake(env.wakeFile).some((x) => x.state === '已接'));
});

await testAsync('36 自动入口·dry-run：只规划不启动 CLI、不扣预算、不改 STATUS/WAKE', async () => {
  const env = makeEntryEnv('dry', { phase: '待评审', waiting: '评审方(Trae)' });
  const beforeStatus = fs.readFileSync(env.statusFile, 'utf8');
  const beforeWake = fs.readFileSync(env.wakeFile, 'utf8');
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '120', spawn: spawnWithFake('smart', c), timeoutMs: 5000, dryRun: true });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.reason, 'dry_run');
  assert.strictEqual(r.calls, 0);
  assert.strictEqual(c.n, 0);
  assert.strictEqual(fs.readFileSync(env.statusFile, 'utf8'), beforeStatus);
  assert.strictEqual(fs.readFileSync(env.wakeFile, 'utf8'), beforeWake);
  assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 0);
});

// ---------- 112 返工/转正离线修复 D1-D4 ----------
function cardListedFiles(cardText) {
  const m = /^先读 (.+)。$/m.exec(cardText);
  assert.ok(m, '卡片必须包含「先读 …。」行');
  return m[1].split('、').map((s) => s.trim()).filter(Boolean);
}
function assertAllListedExist(root, listed) {
  for (const rel of listed) {
    assert.ok(fs.existsSync(path.join(root, rel)), '卡片列出的文件必须真实存在: ' + rel);
  }
}

await testAsync('37 D1 评审卡文件清单：列真实存在的 02-提案.md，不硬引 13-任务卡.md；所有先读文件均存在', async () => {
  const env = makeEntryEnv('d1-review', { phase: '待评审', waiting: '评审方(WorkBuddy)', wakeTarget: '评审方(WorkBuddy)', wakeReason: '评审' });
  fs.writeFileSync(path.join(env.item, '02-提案.md'), '# 02-提案\n\n- 测试提案\n', 'utf8');
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '120', spawn: spawnWithFake('smart', c), timeoutMs: 5000 });
  assert.strictEqual(r.cards.length, 1);
  assert.strictEqual(c.n, 0);
  const cardText = fs.readFileSync(r.cards[0].file, 'utf8');
  const listed = cardListedFiles(cardText);
  assert.ok(listed.some((f) => f.endsWith('/02-提案.md')), '评审卡必须列出 02-提案.md: ' + listed.join(','));
  assert.ok(!listed.some((f) => f.endsWith('/13-任务卡.md')), '评审卡不得硬引 13-任务卡.md');
  assertAllListedExist(env.root, listed);
  assert.deepStrictEqual(r.cards[0].readFiles, listed);
});

await testAsync('38 D1 负控·缺13：13-任务卡.md 不存在时，卡片先读清单不得出现 13-任务卡.md 且所列文件全部存在', async () => {
  const env = makeEntryEnv('d1-no13', { phase: '待执行', waiting: '施工方(豆包)', wakeTarget: '施工方(豆包)', wakeReason: '返工' });
  fs.unlinkSync(path.join(env.item, '13-任务卡.md'));
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '120', spawn: spawnWithFake('smart', c), timeoutMs: 5000 });
  assert.strictEqual(r.cards.length, 1);
  const cardText = fs.readFileSync(r.cards[0].file, 'utf8');
  const listed = cardListedFiles(cardText);
  assert.ok(!listed.some((f) => f.endsWith('/13-任务卡.md')), '缺13时不得硬引: ' + listed.join(','));
  assertAllListedExist(env.root, listed);
});

await testAsync('39 D1 负控·缺02：评审对象 02-提案.md 不存在时，卡片先读清单不得出现不存在的 02/13 文件', async () => {
  const env = makeEntryEnv('d1-no02', { phase: '待评审', waiting: '评审方(WorkBuddy)', wakeTarget: '评审方(WorkBuddy)', wakeReason: '评审' });
  const p02 = path.join(env.item, '02-提案.md');
  if (fs.existsSync(p02)) fs.unlinkSync(p02);
  fs.unlinkSync(path.join(env.item, '13-任务卡.md'));
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '120', spawn: spawnWithFake('smart', c), timeoutMs: 5000 });
  assert.strictEqual(r.cards.length, 1);
  const cardText = fs.readFileSync(r.cards[0].file, 'utf8');
  const listed = cardListedFiles(cardText);
  assert.ok(!listed.some((f) => f.endsWith('/02-提案.md')), '缺02时不得硬引: ' + listed.join(','));
  assert.ok(!listed.some((f) => f.endsWith('/13-任务卡.md')), '缺13时不得硬引: ' + listed.join(','));
  assertAllListedExist(env.root, listed);
});

await testAsync('40 D3 卡片文案：不得误写「调度器已停」，按无 CLI 人工卡实际说明', async () => {
  const env = makeEntryEnv('d3-card-text', { phase: '待评审', waiting: '评审方(WorkBuddy)', wakeTarget: '评审方(WorkBuddy)', wakeReason: '评审' });
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '120', spawn: spawnWithFake('smart', c), timeoutMs: 5000 });
  assert.strictEqual(r.cards.length, 1);
  const cardText = fs.readFileSync(r.cards[0].file, 'utf8');
  assert.ok(!cardText.includes('调度器已停'), '不得保留误导文案「调度器已停」');
  assert.ok(cardText.includes('无 CLI 节点'), '应说明无 CLI 节点');
  assert.ok(cardText.includes('人工复制卡'), '应说明需人工复制卡');
});

await testAsync('41 D2 默认超时=120000ms：不传 timeoutMs 时非 Trae/dsh 的 action ctx 默认 120s，而非 180s', async () => {
  const env = makeEntryEnv('d2-default', { phase: '待评审', waiting: '评审方(WorkBuddy)', wakeTarget: '评审方(WorkBuddy)' });
  const task = entry.resolveTaskDir(env.root, '120');
  const status = sc.readStatus(env.statusFile);
  const row = sc.readWake(env.wakeFile)[0];
  const ctx = entry.buildActionContext({
    task, row, agent: 'WorkBuddy', status, now: new Date('2026-12-20 18:00:00'),
    originalFile: path.join(env.item, '00-原话.md'), wakeFile: env.wakeFile, statusFile: env.statusFile,
    outboxDir: env.outbox, auditObj: audit.createAudit(env.outbox), projectRoot: env.root, opts: {}
  });
  assert.strictEqual(entry.DEFAULT_TIMEOUT_MS, 120000);
  assert.strictEqual(ctx.timeoutMs, 120000);
  assert.notStrictEqual(ctx.timeoutMs, 180000);
});

await testAsync('42 D2 超时截断/残留0/D4 timeout分类：假CLI超时→扣1次不重试、WAKE失败、audit含timedOut/truncated/residual/error_class', async () => {
  const env = makeEntryEnv('d2-timeout-entry', { phase: '待评审', waiting: '评审方(Trae)' });
  const c = { n: 0 };
  const r = await entry.runTask({ projectRoot: env.root, item: '120', spawn: spawnWithFake('timeout', c), timeoutMs: 1200, maxSteps: 2 });
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.strictEqual(r.reason, 'cli_row_failed:timeout');
  assert.strictEqual(c.n, 1);
  assert.strictEqual(r.calls, 0);
  assert.strictEqual(r.results[0].error, 'timeout');
  assert.strictEqual(r.results[0].error_class, 'timeout');
  assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1);
  const wakeRow = sc.readWake(env.wakeFile)[0];
  assert.strictEqual(wakeRow.state, '失败');
  assert.ok(wakeRow.note.includes('timeout'));
  assert.ok(wakeRow.note.includes('扣次不重发'));
  const entries = audit.createAudit(env.outbox).entries();
  const runEv = entries.find((e) => e.event === 'cli_run');
  assert.strictEqual(runEv.timedOut, true);
  assert.strictEqual(runEv.truncated, true);
  assert.strictEqual(runEv.residual, 0);
  const failEv = entries.find((e) => e.event === 'cli_fail');
  assert.strictEqual(failEv.error_class, 'timeout');
  assert.strictEqual(failEv.truncated, true);
  assert.strictEqual(failEv.residual, 0);
  assert.strictEqual(failEv.retried, false);
});

await testAsync('43 D4 429/quota 留痕：stderr摘要+error_class=quota_429进audit与WAKE备注，扣1次不重试', async () => {
  const { env, res } = await runCliCase('quota429');
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'cli_failed');
  assert.strictEqual(res.error_class, 'quota_429');
  assert.ok(res.stderr_summary.includes('429'), '返回值应带 stderr 摘要');
  assert.ok(res.stderr_summary.includes('AccountQuotaExceeded'));
  assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1);
  const failEv = audit.createAudit(env.outbox).entries().find((e) => e.event === 'cli_fail');
  assert.ok(failEv, '应有 cli_fail 审计');
  assert.strictEqual(failEv.error_class, 'quota_429');
  assert.ok(failEv.stderr_summary.includes('429'));
  assert.ok(failEv.stderr_summary.includes('AccountQuotaExceeded'));
  assert.strictEqual(failEv.retried, false);
  const wakeRow = sc.readWake(env.wakeFile).find((r) => r.ok);
  assert.strictEqual(wakeRow.state, '失败');
  assert.ok(wakeRow.note.includes('quota_429'), 'WAKE 备注应保留错误分类: ' + wakeRow.note);
  assert.ok(wakeRow.note.includes('429'), 'WAKE 备注应保留 stderr 摘要: ' + wakeRow.note);
});

await testAsync('44 D4 错误分类与 parse 留痕：timeout/quota_429/format/parse 分类正确，parse失败写audit+WAKE', async () => {
  assert.strictEqual(router.classifyFailure('timeout', { timedOut: true }), 'timeout');
  assert.strictEqual(router.classifyFailure('cli_failed', { stderr: 'HTTP 429 quota exceeded' }), 'quota_429');
  assert.strictEqual(router.classifyFailure('extract_fail:no_final', { stdout: '' }), 'format');
  assert.strictEqual(router.classifyFailure('gate:acceptance_error', {}), 'format');
  assert.strictEqual(router.classifyFailure('parse:no_block', { stdout: 'bad' }), 'parse');
  const summarized = router.summarizeStderr('line1 | token=sk-1234567890abcdef\r\nline2', 70);
  assert.ok(!summarized.includes('|'));
  assert.ok(!summarized.includes('sk-1234567890abcdef'));
  assert.ok(summarized.includes('[redacted]'));
  const { env, res } = await runCliCase('garbage', { agent: 'dsh' });
  assert.ok(res.error.startsWith('parse:'));
  assert.strictEqual(res.error_class, 'parse');
  const failEv = audit.createAudit(env.outbox).entries().find((e) => e.event === 'cli_fail');
  assert.strictEqual(failEv.error_class, 'parse');
  const wakeRow = sc.readWake(env.wakeFile).find((r) => r.ok);
  assert.strictEqual(wakeRow.state, '失败');
  assert.ok(wakeRow.note.includes('[parse]'), 'WAKE 备注应标 parse 分类: ' + wakeRow.note);
});

await testAsync('45 113 R3a dsh 默认超时=360000ms：不传 timeoutMs 时 dsh 的 action ctx 为 360 秒，全局默认仍 120000ms', async () => {
  const env = makeEntryEnv('r113-dsh-default', { phase: '待评审', waiting: '评审方(dsh)', wakeTarget: '评审方(dsh)' });
  const task = entry.resolveTaskDir(env.root, '120');
  const status = sc.readStatus(env.statusFile);
  const row = sc.readWake(env.wakeFile)[0];
  const ctx = entry.buildActionContext({
    task, row, agent: 'dsh', status, now: new Date('2026-12-20 18:00:00'),
    originalFile: path.join(env.item, '00-原话.md'), wakeFile: env.wakeFile, statusFile: env.statusFile,
    outboxDir: env.outbox, auditObj: audit.createAudit(env.outbox), projectRoot: env.root, opts: {}
  });
  assert.strictEqual(entry.DEFAULT_TIMEOUT_MS, 120000);
  assert.strictEqual(entry.DSH_DEFAULT_TIMEOUT_MS, 360000);
  assert.strictEqual(ctx.timeoutMs, 360000);
});

await testAsync('46 115 Trae 默认超时=360000ms、WorkBuddy 仍=120000ms；全局默认仍 120000ms', async () => {
  assert.strictEqual(entry.TRAE_DEFAULT_TIMEOUT_MS, 360000);
  assert.strictEqual(entry.defaultTimeoutForAgent('Trae'), 360000);
  assert.strictEqual(entry.defaultTimeoutForAgent('dsh'), 360000);
  assert.strictEqual(entry.defaultTimeoutForAgent('WorkBuddy'), 120000);
  for (const agent of ['Trae', 'WorkBuddy']) {
    const env = makeEntryEnv('r115-agent-' + agent, { phase: '待评审', waiting: '评审方(' + agent + ')', wakeTarget: '评审方(' + agent + ')' });
    const task = entry.resolveTaskDir(env.root, '120');
    const status = sc.readStatus(env.statusFile);
    const row = sc.readWake(env.wakeFile)[0];
    const ctx = entry.buildActionContext({
      task, row, agent, status, now: new Date('2026-12-20 18:00:00'),
      originalFile: path.join(env.item, '00-原话.md'), wakeFile: env.wakeFile, statusFile: env.statusFile,
      outboxDir: env.outbox, auditObj: audit.createAudit(env.outbox), projectRoot: env.root, opts: {}
    });
    assert.strictEqual(ctx.timeoutMs, agent === 'Trae' ? 360000 : 120000, agent + ' 默认超时不符');
  }
});

await testAsync('47 113/115 显式 timeoutMs 覆盖默认：dsh / Trae 传 5000 都得到 5000', async () => {
  for (const agent of ['dsh', 'Trae']) {
    const env = makeEntryEnv('r113-explicit-' + agent, { phase: '待评审', waiting: '评审方(' + agent + ')', wakeTarget: '评审方(' + agent + ')' });
    const task = entry.resolveTaskDir(env.root, '120');
    const status = sc.readStatus(env.statusFile);
    const row = sc.readWake(env.wakeFile)[0];
    const ctx = entry.buildActionContext({
      task, row, agent, status, now: new Date('2026-12-20 18:00:00'),
      originalFile: path.join(env.item, '00-原话.md'), wakeFile: env.wakeFile, statusFile: env.statusFile,
      outboxDir: env.outbox, auditObj: audit.createAudit(env.outbox), projectRoot: env.root, opts: { timeoutMs: 5000 }
    });
    assert.strictEqual(ctx.timeoutMs, 5000, agent + ' 显式 timeoutMs 应覆盖默认');
  }
});

// ---------- 第114条 dsh 会话观测：只使用合成多帧 zstd fixture（不读111真实会话、不启动真实CLI） ----------
function obsRec(type, time, data) { return { type, time, data: data || {} }; }
function obsSessionRecord(id, createdAt, cwd) { return { type: 'session', version: 4, id, createdAt, cwd }; }
function obsZstd(records) {
  return Buffer.concat(records.map((r) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(r) + '\n', 'utf8'))));
}
function obsAddStep(rs, t, turn, step, waitMs, out, o) {
  o = o || {};
  rs.push(obsRec('step/start', t, { turn, step }));
  const usage = o.missingUsage ? null : { inputTokens: 10, outputTokens: out, totalTokens: o.total == null ? 100 : o.total, cacheReadTokens: o.cache == null ? 50 : o.cache };
  if (o.withAssistant !== false) rs.push(obsRec('assistant/message', t + waitMs, {
    turn, step, usage,
    message: { role: 'assistant', content: [{ type: 'text', text: 'PRIVATE_THINKING_MARKER' }] }
  }));
  if (o.withEnd !== false) rs.push(obsRec('step/end', t + waitMs + (o.toolMs == null ? 5 : o.toolMs), { turn, step }));
  return t + waitMs + (o.toolMs == null ? 5 : o.toolMs);
}
function obsWriteSession(root, cwd, name, records, opts) {
  const dir = path.join(root, dshObs.sessionDirName(cwd), name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(file, obsZstd(records));
  if (opts && typeof opts.mtimeMs === 'number') fs.utimesSync(file, new Date(opts.mtimeMs), new Date(opts.mtimeMs));
  return { dir, file };
}
function obsReadOutbox(outboxDir) {
  const f = path.join(outboxDir, 'dsh-observations.jsonl');
  return fs.readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

await testAsync('48 114 观测口径：output_tokens只加增量、total/cache只取末值，provider/model/coverage齐全', async () => {
  const t0 = 1797784625000, cwd = 'X:\\obs-test';
  const rs = [obsSessionRecord('s48', t0, cwd), obsRec('request/context', t0, { provider: 'alibailian', model: 'deepseek-v4.1-flash-1214' })];
  obsAddStep(rs, t0 + 10, 1, 1, 10, 7, { total: 100, cache: 50 });
  obsAddStep(rs, t0 + 30, 1, 2, 10, 8, { total: 180, cache: 70 });
  const s = dshObs.summarizeDshRecords(rs, { endedAt: t0 + 60 });
  assert.strictEqual(s.steps_started, 2);
  assert.strictEqual(s.steps_completed, 2);
  assert.strictEqual(s.output_tokens, 15);
  assert.strictEqual(s.paired_steps, 2);
  assert.strictEqual(s.model_wait_ms, 20);
  assert.strictEqual(s.model_wait_coverage, 1);
  assert.strictEqual(s.model_wait_basis, 'completed_steps_with_assistant_message_only');
  assert.strictEqual(s.tool_wall_ms, 10);
  assert.strictEqual(s.cutoff_ms, 0);
  assert.strictEqual(s.provider, 'alibailian');
  assert.strictEqual(s.model, 'deepseek-v4.1-flash-1214');
  assert.strictEqual(s.final_total_tokens, 180, 'totalTokens 是累计值：只能取末值180，不能求和280');
  assert.strictEqual(s.final_cache_read_tokens, 70, 'cacheReadTokens 是累计值：只能取末值70，不能求和120');
  assert.strictEqual(s.status, 'ok');
  assert.strictEqual(s.usage_steps_covered, 2);
  assert.strictEqual(s.usage_steps_missing, 0);
});

await testAsync('49 114 超时无最后assistant：未配对步/覆盖率/retry/cutoff 单列，不进 model_wait', async () => {
  const t0 = 1797784625000, cwd = 'X:\\obs-test';
  const rs = [obsSessionRecord('s49', t0, cwd), obsRec('request/context', t0, { provider: 'alibailian', model: 'deepseek-v4.1-flash-1214' })];
  obsAddStep(rs, t0 + 10, 1, 1, 10, 5, {});
  obsAddStep(rs, t0 + 30, 1, 2, 20, 6, {});
  obsAddStep(rs, t0 + 60, 1, 3, 10, 0, { withAssistant: false, withEnd: false, missingUsage: true });
  rs.push(obsRec('llm/retry', t0 + 70, { turn: 1, step: 3, delayMs: 10 }));
  rs.push(obsRec('llm/retry', t0 + 80, { turn: 1, step: 3, delayMs: 20 }));
  const s = dshObs.summarizeDshRecords(rs, { endedAt: t0 + 100 });
  assert.strictEqual(s.steps_started, 3);
  assert.strictEqual(s.steps_completed, 2);
  assert.strictEqual(s.paired_steps, 2);
  assert.strictEqual(s.model_wait_ms, 30);
  assert.strictEqual(s.model_wait_coverage, 0.6667);
  assert.strictEqual(s.unpaired_steps, 1);
  assert.strictEqual(s.cutoff_ms, 40);
  assert.strictEqual(s.retry_events, 2);
  assert.strictEqual(s.retry_wait_ms, 30);
  assert.strictEqual(s.status, 'ok', 'retry/cutoff 不等于 usage 缺失');
});

await testAsync('50 114 多turn不串号；未配对已完成步单列', async () => {
  const t0 = 1797784625000, cwd = 'X:\\obs-test';
  const rs = [obsSessionRecord('s50', t0, cwd)];
  obsAddStep(rs, t0 + 10, 1, 1, 10, 1, {});
  obsAddStep(rs, t0 + 30, 2, 1, 20, 2, {});
  obsAddStep(rs, t0 + 60, 1, 2, 10, 0, { withAssistant: false });
  const s = dshObs.summarizeDshRecords(rs, { endedAt: t0 + 90 });
  assert.strictEqual(s.steps_started, 3);
  assert.strictEqual(s.steps_completed, 3);
  assert.strictEqual(s.paired_steps, 2);
  assert.strictEqual(s.model_wait_ms, 30);
  assert.strictEqual(s.output_tokens, 3);
  assert.strictEqual(s.unpaired_steps, 1);
  assert.strictEqual(s.model_wait_coverage, 0.6667);
});

await testAsync('51 114 缺usage→partial且注明覆盖/缺步数；无usage时output_tokens不可得', async () => {
  const t0 = 1797784625000, cwd = 'X:\\obs-test';
  const rs = [obsSessionRecord('s51', t0, cwd)];
  obsAddStep(rs, t0 + 10, 1, 1, 10, 8, { missingUsage: true });
  obsAddStep(rs, t0 + 30, 1, 2, 10, 9, {});
  const s = dshObs.summarizeDshRecords(rs, { endedAt: t0 + 60 });
  assert.strictEqual(s.status, 'partial');
  assert.strictEqual(s.usage_steps_covered, 1);
  assert.strictEqual(s.usage_steps_missing, 1);
  assert.strictEqual(s.output_tokens, 9);
  assert.ok(String(s.error).includes('usage_missing'));
  const none = dshObs.summarizeDshRecords([obsSessionRecord('s51b', t0, cwd), obsRec('step/start', t0, { turn: 1, step: 1 })], { endedAt: t0 + 10 });
  assert.strictEqual(none.output_tokens, '不可得');
  assert.strictEqual(none.status, 'partial');
});

await testAsync('52 114 会话定位：cwd+createdAt窗口命中；mtime早于endedAt仍可找到；不落绝对路径', async () => {
  const cwd = tmpdir('obs-cwd-52');
  const root = tmpdir('obs-root-52');
  const outbox = tmpdir('obs-out-52');
  const start = 1797784622905, end = 1797784803303, createdAt = start + 2433;
  const rs = [obsSessionRecord('s52', createdAt, cwd), obsRec('request/context', createdAt, { provider: 'alibailian', model: 'deepseek-v4.1-flash-1214' })];
  obsAddStep(rs, createdAt + 10, 1, 1, 10, 3, {});
  obsWriteSession(root, cwd, 'session-obs52', rs, { mtimeMs: start - 4561 });
  const f = dshObs.findSessionCandidates({ cwd, startedAt: start, endedAt: end, sessionRoot: root });
  assert.strictEqual(f.ok, true, JSON.stringify(f));
  assert.strictEqual(f.candidate.ref, 'session-obs52');
  const r = dshObs.observeDshCall({ outboxDir: outbox, cwd, startedAt: start, endedAt: end, callId: 'dsh-call-52', sessionRoot: root });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.record.session_found, true);
  assert.strictEqual(r.record.session_ref, 'session-obs52');
  assert.ok(!JSON.stringify(r.record).includes(path.sep + 'session-obs52'), 'session_ref应是相对id而非路径');
  assert.ok(!JSON.stringify(r.record).includes(os.homedir()), '记录不应含用户主目录绝对路径');
});

await testAsync('53 114 会话定位失败：多候选歧义/缺文件/坏zstd都写不可得，不猜', async () => {
  const cwd = tmpdir('obs-cwd-53'); const root = tmpdir('obs-root-53'); const outbox = tmpdir('obs-out-53');
  const t0 = 1797784625000;
  for (const n of ['session-obs53-a', 'session-obs53-b']) obsWriteSession(root, cwd, n, [obsSessionRecord(n, t0 + 100, cwd)]);
  const f = dshObs.findSessionCandidates({ cwd, startedAt: t0, endedAt: t0 + 200, sessionRoot: root });
  assert.strictEqual(f.ok, false);
  assert.strictEqual(f.error, 'ambiguous_session_candidates');
  const call = dshObs.observeDshCall({ outboxDir: outbox, cwd, startedAt: t0, endedAt: t0 + 200, callId: 'dsh-call-53', sessionRoot: root });
  assert.notStrictEqual(call.record.status, 'ok');
  assert.strictEqual(call.record.session_found, false);
  const root2 = tmpdir('obs-root-53b'); const cwd2 = tmpdir('obs-cwd-53b');
  const dir2 = path.join(root2, dshObs.sessionDirName(cwd2), 'session-obs53-empty'); fs.mkdirSync(dir2, { recursive: true });
  const f2 = dshObs.findSessionCandidates({ cwd: cwd2, startedAt: t0, endedAt: t0 + 200, sessionRoot: root2 });
  assert.strictEqual(f2.ok, false);
  const bad = dshObs.decodeFrames(Buffer.from('definitely-not-zstd'));
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.error, 'zstd_frames_missing');
  const rBad = dshObs.observeDshCall({ outboxDir: outbox, cwd: cwd2, startedAt: t0, endedAt: t0 + 200, callId: 'dsh-call-53b', sessionRoot: root2 });
  assert.notStrictEqual(rBad.record.status, 'ok');
  assert.strictEqual(rBad.record.session_found, false);
});

await testAsync('54 114 zstd特性探测缺失：记不可得／error，不崩溃不抛', async () => {
  const cwd = tmpdir('obs-cwd-54'); const root = tmpdir('obs-root-54'); const outbox = tmpdir('obs-out-54');
  const t0 = 1797784625000;
  obsWriteSession(root, cwd, 'session-obs54', [obsSessionRecord('s54', t0 + 1, cwd)]);
  const orig = zlib.zstdDecompressSync;
  let r;
  try {
    zlib.zstdDecompressSync = undefined;
    r = dshObs.observeDshCall({ outboxDir: outbox, cwd, startedAt: t0, endedAt: t0 + 100, callId: 'dsh-call-54', sessionRoot: root });
  } finally { zlib.zstdDecompressSync = orig; }
  assert.notStrictEqual(r.record.status, 'ok');
  assert.strictEqual(r.record.error, 'zstd_unavailable');
  assert.strictEqual(r.record.session_found, false);
});

await testAsync('55 114 观测写入失败不改原结果(exit/预算/usage旧字段不变)', async () => {
  const spawnMakeBad = (cmd, args, opts) => {
    const f = path.join(opts.cwd, 'dialogue', '109-自动递话调度器', 'outbox', 'dsh-observations.jsonl');
    fs.mkdirSync(f, { recursive: true });
    return spawnWithFake('plain')(cmd, args, opts);
  };
  const { env, res } = await runCliCase('plain', { agent: 'dsh', ctx: { spawn: spawnMakeBad } });
  assert.strictEqual(res.ok, true, JSON.stringify(res.error));
  assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1);
  const us = audit.createAudit(env.outbox).usages().at(-1);
  assert.strictEqual(us.tokens, '不可得');
  assert.strictEqual(us.output_tokens, '不可得');
  assert.strictEqual(us.input_tokens, '不可得');
  assert.ok(fs.statSync(path.join(env.outbox, 'dsh-observations.jsonl')).isDirectory(), '测试确实制造了写入失败');
});

await testAsync('56 114 路由器集成：dsh调用后写独立jsonl，call_id与cli_run对齐，旧usage字段不改，无敏感文本/路径', async () => {
  const cwd = tmpdir('obs-cwd-56'); const root = tmpdir('obs-root-56');
  const makeSpawn = (cmd, args, opts) => {
    const now = Date.now();
    const rs = [obsSessionRecord('s56', now + 1, cwd), obsRec('request/context', now + 1, { provider: 'alibailian', model: 'deepseek-v4.1-flash-1214' })];
    rs.push(obsRec('user/message', now + 1, { content: [{ type: 'text', text: 'PRIVATE_PROMPT_MARKER' }] }));
    rs.push(obsRec('tool/result', now + 1, { content: [{ type: 'text', text: 'PRIVATE_TOOL_MARKER' }] }));
    obsAddStep(rs, now + 10, 1, 1, 10, 7, { total: 100, cache: 50 });
    obsAddStep(rs, now + 30, 1, 2, 10, 8, { total: 180, cache: 70 });
    obsWriteSession(root, cwd, 'session-obs56', rs);
    return spawnWithFake('plain')(cmd, args, opts);
  };
  const { env, res } = await runCliCase('plain', { agent: 'dsh', ctx: { cwd, dshSessionRoot: root, spawn: makeSpawn } });
  assert.strictEqual(res.ok, true, JSON.stringify(res.error));
  const raw = fs.readFileSync(path.join(env.outbox, 'dsh-observations.jsonl'), 'utf8');
  const rec = JSON.parse(raw.trim().split(/\r?\n/).at(-1));
  assert.strictEqual(rec.agent, 'dsh');
  assert.strictEqual(rec.session_found, true);
  assert.strictEqual(rec.session_ref, 'session-obs56');
  assert.strictEqual(rec.steps_started, 2);
  assert.strictEqual(rec.steps_completed, 2);
  assert.strictEqual(rec.output_tokens, 15);
  assert.strictEqual(rec.paired_steps, 2);
  assert.strictEqual(rec.model_wait_ms, 20);
  assert.strictEqual(rec.model_wait_coverage, 1);
  assert.strictEqual(rec.tool_wall_ms, 10);
  assert.strictEqual(rec.status, 'ok');
  assert.ok(typeof rec.call_id === 'string' && rec.call_id.startsWith('dsh-'));
  const entries = audit.createAudit(env.outbox).entries();
  const cr = entries.find((e) => e.event === 'cli_run');
  assert.ok(cr.call_id, 'cli_run 应有显式call_id');
  assert.strictEqual(cr.call_id, rec.call_id, '观测与cli_run的call_id要对上');
  const us = audit.createAudit(env.outbox).usages().at(-1);
  // 第123条：先合并 dsh 观测再写 usage；缺 input 写不可得、不用 total 反推
  assert.strictEqual(us.input_tokens, '不可得');
  assert.strictEqual(us.output_tokens, 15);
  assert.strictEqual(us.cache_read_tokens, 70);
  assert.strictEqual(us.total_tokens, 180);
  assert.strictEqual(us.source, 'actual');
  assert.strictEqual(us.tokens, 180);
  assert.ok(!raw.includes('PRIVATE_PROMPT_MARKER'));
  assert.ok(!raw.includes('PRIVATE_THINKING_MARKER'));
  assert.ok(!raw.includes('PRIVATE_TOOL_MARKER'));
  assert.ok(!raw.includes('C:' + '\\' + 'Users'), '观测不能含用户主目录路径');
  assert.ok(!raw.includes(os.homedir()), '观测不能含绝对用户主目录');
});

await testAsync('57 114 非0退出仍尝试写观测，call_id与cli_run对齐，原失败结果不变', async () => {
  const { env, res } = await runCliCase('fail', { agent: 'dsh' });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'cli_failed');
  const recs = obsReadOutbox(env.outbox);
  assert.strictEqual(recs.length, 1);
  const rec = recs[0];
  assert.strictEqual(rec.session_found, false);
  assert.notStrictEqual(rec.status, 'ok');
  const cr = audit.createAudit(env.outbox).entries().find((e) => e.event === 'cli_run');
  assert.ok(cr.call_id);
  assert.strictEqual(cr.call_id, rec.call_id);
  assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1);
});

await testAsync('58 114 超时路径仍尝试写观测，原timeout结果与扣次不变', async () => {
  const { env, res } = await runCliCase('timeout', { agent: 'dsh', ctx: { timeoutMs: 800 } });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'timeout');
  const recs = obsReadOutbox(env.outbox);
  assert.strictEqual(recs.length, 1);
  const cr = audit.createAudit(env.outbox).entries().find((e) => e.event === 'cli_run');
  assert.ok(cr.call_id);
  assert.strictEqual(cr.call_id, recs[0].call_id);
  assert.strictEqual(cr.timedOut, true);
  assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1);
});

// ---------- 第115条 调度规则调整：自动账本/配额/特批/失败台账（全离线） ----------
await testAsync('59 115 自动账本：真实任务无 budget 时初始化唯一 id/每 CLI AI 5 次；已存在不覆盖；幂等；dryRun 不落账本', async () => {
  const env = makeEntryEnv('115-auto-init', { phase: '待评审', waiting: '评审方(WorkBuddy)', wakeTarget: '评审方(WorkBuddy)', wakeReason: '评审' });
  const bf = path.join(env.outbox, 'budget.json');
  fs.unlinkSync(bf);
  const r = await entry.runTask({ projectRoot: env.root, item: '120', spawn: spawnWithFake('smart', { n: 0 }), timeoutMs: 5000 });
  assert.strictEqual(r.reason, 'card_generated_stop');
  const disk = audit.loadBudget(env.outbox);
  assert.strictEqual(disk.budget_id, 'relay-120');
  assert.strictEqual(disk.autoGranted, true);
  assert.strictEqual(disk.grantPolicy, 'perAgent5-v1');
  assert.strictEqual(disk.approvedTotal, 10);
  assert.deepStrictEqual(disk.approvedPerAgent, { Trae: 5, dsh: 5 });
  const bytes1 = fs.readFileSync(bf, 'utf8');
  await entry.runTask({ projectRoot: env.root, item: '120', spawn: spawnWithFake('smart', { n: 0 }), timeoutMs: 5000 });
  assert.strictEqual(fs.readFileSync(bf, 'utf8'), bytes1, '已存在账本不得被覆盖');
  const d2 = tmpdir('115-init-idem');
  const i1 = audit.initAutoBudget(d2, { budget_id: 'relay-x', agents: router.CLI_AGENTS });
  assert.strictEqual(i1.created, true);
  const raw2 = fs.readFileSync(path.join(d2, 'budget.json'), 'utf8');
  const i2 = audit.initAutoBudget(d2, { budget_id: 'relay-x', agents: router.CLI_AGENTS });
  assert.strictEqual(i2.created, false);
  assert.strictEqual(fs.readFileSync(path.join(d2, 'budget.json'), 'utf8'), raw2);

  const env0 = makeEntryEnv('115-zero-existing', { phase: '待评审', waiting: '评审方(WorkBuddy)', wakeTarget: '评审方(WorkBuddy)', wakeReason: '评审', approvedTotal: 0 });
  const zf = path.join(env0.outbox, 'budget.json');
  const zraw = fs.readFileSync(zf, 'utf8');
  await entry.runTask({ projectRoot: env0.root, item: '120', spawn: spawnWithFake('smart', { n: 0 }), timeoutMs: 5000 });
  assert.strictEqual(fs.readFileSync(zf, 'utf8'), zraw, '旧 0 额账本不得被覆盖');
  const z = audit.loadBudget(env0.outbox);
  assert.strictEqual(z.approvedTotal, 0);
  assert.notStrictEqual(z.autoGranted, true);

  const envD = makeEntryEnv('115-dry-missing', { phase: '待评审', waiting: '评审方(Trae)', wakeTarget: '评审方(Trae)' });
  const df = path.join(envD.outbox, 'budget.json');
  fs.unlinkSync(df);
  const dr = await entry.runTask({ projectRoot: envD.root, item: '120', spawn: spawnWithFake('smart', { n: 0 }), timeoutMs: 5000, dryRun: true });
  assert.strictEqual(dr.reason, 'dry_run');
  assert.strictEqual(fs.existsSync(df), false, 'dryRun 不应创建账本');
  assert.strictEqual(audit.createEmptyBudget().approvedTotal, 0);
});

test('60 第123条：配额/次数统计保留但不阻断（旧自动账本/裸0账/跨窗累计均放行）', () => {
  const t0 = new Date('2026-12-21 10:00:00');
  const b = audit.createEmptyBudget(10, null, { budget_id: 'relay-115-test', autoGranted: true, agents: router.CLI_AGENTS, approvedPerAgent: { Trae: 5, dsh: 5 } });
  const order = ['Trae', 'dsh', 'Trae', 'dsh', 'Trae', 'dsh', 'Trae', 'dsh', 'Trae', 'dsh'];
  let last = t0;
  for (let i = 0; i < order.length; i++) {
    const now = new Date(t0.getTime() + i * 61000);
    const c = audit.canCall(b, {}, order[i], now);
    assert.strictEqual(c.allowed, true, '第' + (i + 1) + '次应允许: ' + JSON.stringify(c));
    assert.strictEqual(c.count_gate_disabled, true);
    assert.strictEqual(c.effectiveLimit, null);
    if (i === 0) {
      assert.strictEqual(c.counts.approvedTotal.approved, 10);
      assert.strictEqual(c.counts.perAgentMax.limit, 6);
      assert.strictEqual(c.counts.perAgentTaskMax.limit, 5);
    }
    audit.recordConsume(b, order[i], now, { durationMs: 100 });
    last = now;
  }
  const r11 = audit.canCall(b, {}, 'Trae', new Date(last.getTime() + 61000));
  assert.strictEqual(r11.allowed, true, '第 11 次不再被次数门拦: ' + JSON.stringify(r11.blockedBy));
  for (const n of ['approvedTotal', 'perRunMax', 'chainMax', 'roundMax', 'perAgentTaskMax']) {
    assert.ok(!r11.blockedBy.includes(n), '第 11 次不得被 ' + n + ' 拦');
  }
  assert.strictEqual(r11.counts.perAgentMax.used >= 5, true);

  const b2 = audit.createEmptyBudget(10, null, { budget_id: 'relay-115-t2', autoGranted: true, agents: router.CLI_AGENTS, approvedPerAgent: { Trae: 5, dsh: 5 } });
  for (let i = 0; i < 5; i++) {
    const now = new Date(t0.getTime() + i * 61000);
    assert.strictEqual(audit.canCall(b2, {}, 'Trae', now).allowed, true);
    audit.recordConsume(b2, 'Trae', now, { durationMs: 100 });
  }
  const last5 = new Date(t0.getTime() + 4 * 61000);
  const r6 = audit.canCall(b2, {}, 'Trae', new Date(last5.getTime() + 61000));
  assert.strictEqual(r6.allowed, true);
  assert.strictEqual(r6.counts.perAgentTaskMax.used, 5);
  const r6w = audit.canCall(b2, {}, 'Trae', new Date(last5.getTime() + 20 * 60000));
  assert.strictEqual(r6w.allowed, true, '窗口重置后也不因 perAgentTaskMax 拦第 6 次');
  assert.strictEqual(r6w.blockedBy.length, 0);

  const old = audit.createEmptyBudget(20);
  for (let i = 0; i < 3; i++) {
    const now = new Date(t0.getTime() + i * 61000);
    assert.strictEqual(audit.canCall(old, {}, 'Trae', now).allowed, true);
    audit.recordConsume(old, 'Trae', now, { durationMs: 100 });
  }
  const rOld = audit.canCall(old, {}, 'Trae', new Date(t0.getTime() + 4 * 61000));
  assert.strictEqual(rOld.allowed, true);
  assert.strictEqual(rOld.counts.roundMax.used, 3);

  const bare = audit.createEmptyBudget();
  const rBare = audit.canCall(bare, { approvedTotal: 10 }, 'Trae', t0);
  assert.strictEqual(rBare.allowed, true, 'approvedTotal=0 也不再阻断');
  assert.strictEqual(rBare.count_gate_disabled, true);
});

test('61 115 特殊申请：dsh 合法审批 +1 可用；缺字段/非正整数/豆包自批/旧账拒绝且不改磁盘', () => {
  const sroot = tmpdir('115-special-root');
  fs.mkdirSync(path.join(sroot, 'dialogue', '115-特批测试'), { recursive: true });
  fs.writeFileSync(path.join(sroot, 'dialogue', 'agents.json'), JSON.stringify({ agents: [
    { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: 'traecli' },
    { name: 'dsh', roles: ['reviewer', 'summarizer', 'budget_approver'], cli: 'dsh' }
  ] }), 'utf8');
  const dir = path.join(sroot, 'dialogue', '115-特批测试', 'outbox');
  fs.mkdirSync(dir, { recursive: true });
  const b = audit.createEmptyBudget(10, null, { budget_id: 'relay-115-special', autoGranted: true, agents: router.CLI_AGENTS, approvedPerAgent: { Trae: 5, dsh: 5 } });
  const t0 = new Date('2026-12-21 11:00:00');
  for (let i = 0; i < 5; i++) audit.recordConsume(b, 'Trae', new Date(t0.getTime() + i * 61000), { durationMs: 100 });
  audit.saveBudget(dir, b);
  const good = {
    agent: 'Trae', extra: 1, quote: '批准再试一次',
    anchor: { first10: '批准再试一次', last10: '批准再试一次', wordCount: 6 },
    time: '2026-12-21 11:06', source_window: '豆包', reason: '补一次重试', by: 'dsh'
  };
  const bf = path.join(dir, 'budget.json');
  const beforeDisk = fs.readFileSync(bf, 'utf8');
  const bads = [
    {}, Object.assign({}, good, { quote: '' }), Object.assign({}, good, { anchor: null }),
    Object.assign({}, good, { time: '' }), Object.assign({}, good, { source_window: '' }),
    Object.assign({}, good, { reason: '' }), Object.assign({}, good, { extra: 0 }),
    Object.assign({}, good, { extra: 1.5 }), Object.assign({}, good, { by: '豆包' }),
    Object.assign({}, good, { agent: 'WorkBuddy' })
  ];
  for (const bad of bads) {
    const rr = audit.applySpecialApproval(dir, b, bad, audit.createAudit(dir));
    assert.strictEqual(rr.ok, false, JSON.stringify(bad));
    assert.strictEqual(fs.readFileSync(bf, 'utf8'), beforeDisk, '失败不得改磁盘');
  }
  assert.strictEqual(b.approvedTotal, 10);
  const auditObj = audit.createAudit(dir);
  const res = audit.applySpecialApproval(dir, b, good, auditObj);
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(b.approvedTotal, 11);
  assert.strictEqual(b.specialPerAgent.Trae, 1);
  assert.strictEqual(b.approvedPerAgent.Trae, 6);
  assert.strictEqual(b.specialApprovals.length, 1);
  const disk = audit.loadBudget(dir); // 校验 mac
  assert.strictEqual(disk.approvedTotal, 11);
  assert.strictEqual(disk.specialApprovals.length, 1);
  assert.ok(auditObj.entries().some((e) => e.event === 'budget_special_approval' && e.agent === 'Trae' && e.extra === 1 && e.before && e.after));
  const c = audit.canCall(b, {}, 'Trae', new Date(t0.getTime() + 5 * 61000 + 61000));
  assert.strictEqual(c.allowed, true, JSON.stringify(c));
  assert.strictEqual(c.count_gate_disabled, true);
  assert.strictEqual(c.counts.perAgentTaskMax.used, 5);

  const legacyDir = tmpdir('115-special-legacy');
  const legacy = audit.createEmptyBudget(10);
  audit.saveBudget(legacyDir, legacy);
  const lf = path.join(legacyDir, 'budget.json');
  const lraw = fs.readFileSync(lf, 'utf8');
  const rLegacy = audit.applySpecialApproval(legacyDir, legacy, good, audit.createAudit(legacyDir));
  assert.strictEqual(rLegacy.ok, false);
  assert.strictEqual(fs.readFileSync(lf, 'utf8'), lraw);

  const b3 = audit.createEmptyBudget(10, null, { budget_id: 'relay-115-ov', autoGranted: true, agents: router.CLI_AGENTS, approvedPerAgent: { Trae: 5, dsh: 5 } });
  const sroot2 = tmpdir('115-special-ov-root');
  fs.mkdirSync(path.join(sroot2, 'dialogue', '115-特批测试', 'outbox'), { recursive: true });
  fs.writeFileSync(path.join(sroot2, 'dialogue', 'agents.json'), JSON.stringify({ agents: [
    { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: 'traecli' },
    { name: 'dsh', roles: ['reviewer', 'summarizer', 'budget_approver'], cli: 'dsh' }
  ] }), 'utf8');
  const dir3 = path.join(sroot2, 'dialogue', '115-特批测试', 'outbox');
  audit.saveBudget(dir3, b3);
  const ov = Object.assign({}, good, { by: 'Trae', user_override: true, override_note: '用户明确授权 Trae 代批' });
  const rOv = audit.applySpecialApproval(dir3, b3, ov, audit.createAudit(dir3));
  assert.strictEqual(rOv.ok, true, JSON.stringify(rOv));
  assert.strictEqual(b3.specialApprovals[0].user_override, true);
});

await testAsync('62 115 failures.jsonl：超时/非0/解析/写回失败记录字段、脱敏与多字节截断、连续追加；成功不写', async () => {
  const okCase = await runCliCase('jsonl', { agent: 'Trae' });
  assert.strictEqual(okCase.res.ok, true);
  assert.strictEqual(fs.existsSync(path.join(okCase.env.outbox, 'failures.jsonl')), false);

  const env0 = makeEnv('115-fail-budget0', { agent: 'Trae', approvedTotal: 0 });
  const r0 = await router.handleCliRow({
    dialogueDir: env0.dialogue, itemDir: env0.item, outboxDir: env0.outbox, cfg: {},
    now: new Date('2026-12-20 17:40:00'), phase: '待评审', waiting: '评审方(Trae,WorkBuddy,dsh)',
    item: '第 109 条', itemNo: '109', agent: 'Trae', role: '评审方', reason: '评审',
    files: [], originalFile: env0.originalFile, remainingReviewers: ['WorkBuddy', 'dsh'], isLastReviewer: false, lastIsProposer: false,
    cwd: env0.base, spawn: spawnWithFake('jsonl'), timeoutMs: 5000
  });
  assert.strictEqual(r0.ok, true, JSON.stringify({ error: r0.error }));
  assert.strictEqual(fs.existsSync(path.join(env0.outbox, 'failures.jsonl')), false, '成功派发不写 failures');

  const to = await runCliCase('timeout_partial', { agent: 'Trae', ctx: { timeoutMs: 800 } });
  assert.strictEqual(to.res.error, 'timeout');
  const f = path.join(to.env.outbox, 'failures.jsonl');
  assert.ok(fs.existsSync(f));
  const lines = fs.readFileSync(f, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.strictEqual(lines.length, 1);
  const rec = lines[0];
  for (const k of ['ts', 'item', 'agent', 'action_type', 'error', 'error_class', 'stage', 'timeout_ms', 'duration_ms', 'exit_code', 'timed_out', 'residual', 'stdout_bytes', 'stderr_bytes', 'stdout_tail', 'stderr_tail', 'packet_sha256', 'approvedTotal', 'totalUsed', 'perAgent', 'retried']) {
    assert.ok(k in rec, '缺字段 ' + k);
  }
  assert.strictEqual(rec.item, '109');
  assert.strictEqual(rec.agent, 'Trae');
  assert.strictEqual(rec.timeout_ms, 800);
  assert.strictEqual(rec.timed_out, true);
  assert.strictEqual(rec.error_class, 'timeout');
  assert.strictEqual(rec.stage, 'timeout');
  assert.strictEqual(rec.retried, false);
  assert.ok(rec.duration_ms >= 700);
  assert.strictEqual(rec.residual, 0);
  assert.ok(rec.stdout_bytes > 0);
  assert.ok(rec.stdout_tail.includes('PARTIAL_OUTPUT_BEFORE_KILL'));
  assert.ok(rec.stderr_tail.includes('PARTIAL_ERR'));
  for (const secret of ['topsecret123456', 'abc123', '1234567890abcdef']) {
    assert.ok(!rec.stderr_tail.includes(secret), '超时 stderr_tail 未脱敏: ' + secret);
  }
  const ev = audit.createAudit(to.env.outbox).entries();
  assert.strictEqual(ev.find((e) => e.event === 'cli_run').timeout_ms, 800);
  assert.strictEqual(ev.find((e) => e.event === 'cli_fail').timeout_ms, 800);

  const env = makeEnv('115-fail-twice', { agent: 'Trae', approvedTotal: 5 });
  const ctxBase = {
    dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox, audit: audit.createAudit(env.outbox), budget: env.budget, cfg: {},
    phase: '待评审', waiting: '评审方(Trae,WorkBuddy,dsh)', item: '第 109 条', itemNo: '109', agent: 'Trae', role: '评审方', reason: '评审',
    files: ['../dialogue/109-自动递话调度器/STATUS.md'], originalFile: env.originalFile,
    remainingReviewers: ['WorkBuddy', 'dsh'], isLastReviewer: false, lastIsProposer: false, cwd: env.base,
    timeoutMs: 5000, eventName: 'agent_message', skipWakeRow: true
  };
  const c1 = await router.handleCliRow(Object.assign({}, ctxBase, { now: new Date('2026-12-20 17:40:00'), spawn: spawnWithFake('fail_big') }));
  assert.strictEqual(c1.error, 'cli_failed');
  // 触发文件变更，避开安全阀前置拦截；清空冷却锚点（假 CLI 的 endedAt 为真实时钟），验证第二次失败仍追加一行
  fs.appendFileSync(env.originalFile, '\n<!-- 115 test retry after file change -->\n', 'utf8');
  env.budget.lastCallEndMs = null;
  const c2 = await router.handleCliRow(Object.assign({}, ctxBase, { now: new Date('2026-12-20 17:42:00'), spawn: spawnWithFake('fail') }));
  assert.strictEqual(c2.error, 'cli_failed');
  const recs = fs.readFileSync(path.join(env.outbox, 'failures.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.strictEqual(recs.length, 2, '连续失败应追加两行');
  assert.strictEqual(recs[0].exit_code, 1);
  assert.strictEqual(recs[0].timeout_ms, 5000);
  assert.strictEqual(recs[0].error_class, 'cli_exit');
  assert.strictEqual(recs[0].stage, 'cli_exit');
  assert.ok(Array.from(recs[0].stdout_tail).length <= 2000);
  assert.ok(Array.from(recs[0].stderr_tail).length <= 2000);
  assert.ok(recs[0].stdout_tail.includes('END_MARK'));
  assert.ok(recs[0].stderr_tail.includes('END_MARK'));
  for (const secret of ['sk-1234567890abcdef', 'abcdef123456', 'xyzabcdef123', 'secret123']) {
    assert.ok(!recs[0].stdout_tail.includes(secret) && !recs[0].stderr_tail.includes(secret), '未脱敏 ' + secret);
  }
  assert.strictEqual(recs[1].exit_code, 1);
  assert.ok(recs[1].stderr_tail.includes('boom'));

  const pg = await runCliCase('garbage', { agent: 'dsh' });
  const pre = JSON.parse(fs.readFileSync(path.join(pg.env.outbox, 'failures.jsonl'), 'utf8').trim().split(/\r?\n/).at(-1));
  assert.strictEqual(pre.error_class, 'parse');
  assert.strictEqual(pre.stage, 'parse');

  const envW = makeEnv('115-fail-write', { agent: 'Trae', approvedTotal: 3 });
  const cw = await router.handleCliRow({
    dialogueDir: envW.dialogue, itemDir: envW.item, outboxDir: envW.outbox, audit: audit.createAudit(envW.outbox), budget: envW.budget, cfg: {},
    now: new Date('2026-12-20 17:40:00'), phase: '待评审', waiting: '评审方(Trae,WorkBuddy,dsh)', item: '第 109 条', itemNo: '109', agent: 'Trae', role: '评审方', reason: '评审',
    files: [], originalFile: envW.originalFile, remainingReviewers: ['WorkBuddy', 'dsh'], isLastReviewer: false, lastIsProposer: false,
    cwd: envW.base, spawn: spawnWithFake('jsonl'), timeoutMs: 5000, eventName: 'agent_message', skipWakeRow: true,
    customWriter: () => ({ ok: false, error: 'injected_write' })
  });
  assert.strictEqual(cw.ok, false);
  assert.ok(cw.error.startsWith('write:'));
  const wrec = JSON.parse(fs.readFileSync(path.join(envW.outbox, 'failures.jsonl'), 'utf8').trim().split(/\r?\n/).at(-1));
  assert.strictEqual(wrec.error_class, 'write');
  assert.strictEqual(wrec.stage, 'write');
  assert.ok(wrec.error.startsWith('write:'));
});

await testAsync('63 115 failures.jsonl 不可写不掩盖原错误/退出码/预算/WAKE/审计', async () => {
  const env = makeEnv('115-fail-unwritable', { agent: 'Trae', approvedTotal: 3 });
  fs.mkdirSync(path.join(env.outbox, 'failures.jsonl'), { recursive: true });
  const res = await router.handleCliRow({
    dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox, audit: env.auditObj, budget: env.budget, cfg: {},
    now: new Date('2026-12-20 17:40:00'), phase: '待评审', waiting: '评审方(Trae,WorkBuddy,dsh)',
    item: '第 109 条', itemNo: '109', agent: 'Trae', role: '评审方', reason: '评审',
    files: [], originalFile: env.originalFile, remainingReviewers: ['WorkBuddy', 'dsh'], isLastReviewer: false, lastIsProposer: false,
    cwd: env.base, spawn: spawnWithFake('fail'), timeoutMs: 5000
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'cli_failed');
  assert.strictEqual(audit.loadBudget(env.outbox).totalUsed, 1);
  assert.strictEqual(sc.readWake(env.wakeFile)[0].state, '失败');
  assert.ok(audit.createAudit(env.outbox).entries().some((e) => e.event === 'cli_fail'));
});

// 汇总
console.log('');
  console.log('通过/总数：' + passed + '/' + (passed + fails.length));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  if (fails.length) {
    console.log('FAILURES:');
    for (const f of fails) console.log('--- ' + f.name + '\n' + f.error);
    process.exit(1);
  }
})();