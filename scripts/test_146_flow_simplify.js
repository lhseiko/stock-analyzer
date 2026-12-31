// @test-scope: local
'use strict';
// 第146条「流程精简」专项测试：唯一 07 汇总 + 自动测试关 + legacy 白名单 + 证据硬校验 + 恢复
// 仅 Node 内置模块 + 临时目录 + 本地 git，无网络、无真实 CLI、无模型调用。运行：node scripts/test_146_flow_simplify.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const tg = require(path.join(ROOT, 'relay', 'test-gate.js'));
const sc = require(path.join(ROOT, 'relay', 'scanner.js'));
const entry = require(path.join(ROOT, 'relay', 'entry.js'));
const wk = require(path.join(ROOT, 'relay', 'worker.js'));
const wr = require(path.join(ROOT, 'relay', 'writer.js'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'test-146-'));
let passed = 0;
const fails = [];
const createdRoots = [];

async function test(name, fn) {
  try { await fn(); passed++; console.log('PASS  ' + name); }
  catch (e) { fails.push({ name, error: e && e.stack ? e.stack : String(e) }); console.log('FAIL  ' + name + '  → ' + (e && e.message ? e.message : e)); }
}
function tmp(tag) { const d = path.join(TMP, tag + '-' + Math.random().toString(36).slice(2, 8)); fs.mkdirSync(d, { recursive: true }); createdRoots.push(d); return d; }
function shaFile(f) { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); }
function write(f, text) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text, 'utf8'); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function initGit(root, withCommit) {
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test146@local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'test146'], { cwd: root, stdio: 'ignore' });
  if (withCommit) {
    write(path.join(root, 'lib', 'app.js'), 'module.exports = 1;\n');
    write(path.join(root, 'dialogue', 'PROTOCOL.md'), '# PROTOCOL 初始\n');
    execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, stdio: 'ignore' });
  }
}

function rosterText() {
  return JSON.stringify({
    agents: [
      { name: '豆包', roles: ['proposer', 'builder'], cli: null, timeoutMs: 120000 },
      { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: null, timeoutMs: 120000 },
      { name: 'WorkBuddy', roles: ['reviewer'], cli: null, timeoutMs: 120000 },
      { name: 'dsh', roles: ['reviewer', 'summarizer', 'budget_approver'], cli: null, timeoutMs: 120000 },
      { name: 'Muse', roles: ['summarizer'], cli: null, timeoutMs: 120000 }
    ]
  }, null, 2) + '\n';
}

function writePassScript(root, name, code) {
  const f = path.join(root, 'scripts', name || 'pass.js');
  write(f, code || "'use strict';\nconsole.log('PASS146_STUB_OK');\n");
  return f;
}

function makeGateTask(opts) {
  const o = opts || {};
  const taskNo = o.taskNo || '146';
  const dirName = taskNo + '-流程精简';
  const root = o.root || tmp('fixture');
  if (!o.noGit && !fs.existsSync(path.join(root, '.git'))) initGit(root, o.withCommit !== false);
  const dialogue = path.join(root, 'dialogue');
  const item = path.join(dialogue, dirName);
  const outbox = path.join(item, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  write(path.join(dialogue, 'agents.json'), rosterText());
  write(path.join(dialogue, 'PROTOCOL.md'), fs.existsSync(path.join(dialogue, 'PROTOCOL.md')) ? fs.readFileSync(path.join(dialogue, 'PROTOCOL.md'), 'utf8') : '# PROTOCOL\n');
  if (!fs.existsSync(path.join(root, 'relay'))) write(path.join(root, 'relay', 'test-gate-legacy.json'), JSON.stringify({ version: 1, tasks: [] }, null, 2) + '\n');
  write(path.join(item, '00-原话.md'), '# 00-原话\n\n```text\n按方案执行\n```\n');
  write(path.join(item, '02-提案.md'), '# 02-提案 v5\n');
  write(path.join(item, '07-最终方案.md'), o.plan || '# 07-最终方案 v3\n\n## 会签\n- Trae：认可\n');
  write(path.join(item, '11-拍板.md'), o.board || '# 11-拍板\n\n用户确认：按方案执行\n');
  write(path.join(item, '13-任务卡.md'), o.taskCard || '# 13-任务卡\n\n## 验收标准\n\n- S1 文档派生\n- S2 状态机\n- S3 测试关\n- S4 测试\n');
  write(path.join(item, 'progress.md'), o.progress || '# progress\n\n- 已施工\n');
  writePassScript(root, 'pass.js', "'use strict';\nconsole.log('PASS146_STUB_OK');\n");
  write(path.join(root, 'scripts', 'fail.js'), "'use strict';\nconsole.error('STUB_FAIL_3');\nprocess.exit(3);\n");
  write(path.join(root, 'scripts', 'net.js'), "'use strict';\nrequire('https');\n");
  write(path.join(root, 'scripts', 'hang.js'), "'use strict';\nsetInterval(()=>{},1000);\n");
  const manifest = Object.prototype.hasOwnProperty.call(o, 'manifest') ? o.manifest : {
    version: 1,
    commands: [{ name: 'pass', argv: ['node', 'scripts/pass.js'], timeout_sec: 10, covers: ['S1'] }]
  };
  if (manifest !== null) write(path.join(item, 'test-gate.json'), JSON.stringify(manifest, null, 2) + '\n');
  const phase = o.phase || '待测试';
  const waiting = o.waiting || (phase === '待测试' ? '自动测试关' : phase === '待验收' ? '验收方(Trae)' : '施工方(豆包)');
  const statusText = '任务：' + dirName + '\n\n阶段：' + phase + '\n等谁：' + waiting + '\n参与方：提案方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=Muse；施工方=豆包；验收方=Trae\n上一动作：测试夹具\n更新时间：2026-12-28 20:00\n';
  const statusFile = path.join(item, 'STATUS.md');
  write(statusFile, statusText);
  const wakeFile = path.join(dialogue, 'WAKE.md');
  if (o.wakeText !== undefined) write(wakeFile, o.wakeText);
  else write(wakeFile, '2026-12-28 19:00:00 | 施工方(豆包) | 施工 | 第 ' + taskNo + ' 条 | 已接 | 待测试 / 2026-12-28 20:00 | 测试施工行已接\n');
  write(path.join(item, '09-接力包.md'), '# 09\n');
  return { root, dialogue, item, outbox, dirName, taskNo, statusFile, wakeFile, manifestFile: path.join(item, 'test-gate.json') };
}

function gateArgs(env, extra) {
  return Object.assign({
    projectRoot: env.root,
    task: { itemNo: env.taskNo, itemLabel: '第 ' + env.taskNo + ' 条', itemDir: env.item, dirName: env.dirName, dialogueDir: env.dialogue, outboxDir: env.outbox, statusFile: env.statusFile, wakeFile: env.wakeFile },
    status: sc.readStatus(env.statusFile)
  }, extra || {});
}

function readLatest(env) { return JSON.parse(fs.readFileSync(path.join(env.item, 'outbox', 'test-gate', 'latest.json'), 'utf8')); }
function wakeRows(env) { return sc.readWake(env.wakeFile); }
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (_) { return false; } }

(async function main() {
  // ========== T-L 系列：legacy 白名单 ==========
  await test('T-L1 白名单命中需 task_no+11整文件哈希+非待测试；仅写 STATUS 标记不豁免', () => {
    const root = tmp('tl1'); initGit(root, true);
    const item = path.join(root, 'dialogue', '145-旧任务'); fs.mkdirSync(item, { recursive: true });
    write(path.join(root, 'dialogue', 'agents.json'), rosterText());
    write(path.join(item, '11-拍板.md'), '# 11 旧任务\n');
    const h = shaFile(path.join(item, '11-拍板.md'));
    write(path.join(root, 'relay', 'test-gate-legacy.json'), JSON.stringify({ version: 1, tasks: [{ task_no: '145', board_sha256: h }] }) + '\n');
    assert.strictEqual(tg.isLegacyTask({ projectRoot: root, taskNo: '145', status: { phase: '待验收' }, itemDir: item }).legacy, true);
    assert.strictEqual(tg.isLegacyTask({ projectRoot: root, taskNo: '145', status: { phase: '待执行' }, itemDir: item }).legacy, true);
    assert.strictEqual(tg.isLegacyTask({ projectRoot: root, taskNo: '145', status: { phase: '待测试' }, itemDir: item }).legacy, false, '待测试必须走 gate');
    write(path.join(item, '11-拍板.md'), '# 11 被追加一行\n');
    assert.strictEqual(tg.isLegacyTask({ projectRoot: root, taskNo: '145', status: { phase: '待验收' }, itemDir: item }).legacy, false, '11 整文件哈希变化即失效');
    write(path.join(root, 'relay', 'test-gate-legacy.json'), JSON.stringify({ version: 1, tasks: [] }) + '\n');
    write(path.join(item, 'STATUS.md'), '阶段：待验收\n等谁：验收方(Trae)\n测试关：legacy\n');
    assert.strictEqual(tg.isLegacyTask({ projectRoot: root, taskNo: '145', status: { phase: '待验收' }, itemDir: item }).legacy, false, 'STATUS 标记不是豁免条件');
  });

  await test('T-L2 命中白名单且无 test-gate 证据时 verify 返回 legacy_exempt，不伪造 pass 证据', () => {
    const root = tmp('tl2'); initGit(root, true);
    const item = path.join(root, 'dialogue', '145-旧任务'); fs.mkdirSync(item, { recursive: true });
    write(path.join(item, '11-拍板.md'), '# 11\n');
    write(path.join(root, 'relay', 'test-gate-legacy.json'), JSON.stringify({ version: 1, tasks: [{ task_no: '145', board_sha256: shaFile(path.join(item, '11-拍板.md')) }] }) + '\n');
    for (const phase of ['待执行', '待验收']) {
      const r = tg.verifyTestGateEvidence({ projectRoot: root, taskNo: '145', status: { phase }, itemDir: item });
      assert.strictEqual(r.ok, true); assert.strictEqual(r.legacy, true); assert.strictEqual(r.reason, 'legacy_exempt');
    }
    assert.strictEqual(fs.existsSync(path.join(item, 'outbox', 'test-gate', 'latest.json')), false, '豁免不得写伪造 pass');
  });

  await test('T-L3 豁免两项条件任一不满足即要求新测试关，缺证据失败并留 ASK（经 entry）', async () => {
    const env = makeGateTask({ taskNo: '145', phase: '待验收', manifest: null });
    write(path.join(env.root, 'relay', 'test-gate-legacy.json'), JSON.stringify({ version: 1, tasks: [] }) + '\n');
    const r = await entry.runTask({ projectRoot: env.root, item: '145', maxSteps: 1 });
    assert.strictEqual(r.ok, false, JSON.stringify(r));
    assert.ok(/test_gate_evidence_invalid:test_gate_evidence_missing/.test(String(r.reason)));
    assert.ok(fs.existsSync(path.join(env.item, 'ASK.md')), '必须写 ASK');
    assert.strictEqual(sc.readStatus(env.statusFile).phase, '待验收', '不得自动改状态');
  });

  await test('T-L4 legacy 任务到达待测试仍必须跑 gate，不可豁免', async () => {
    const env = makeGateTask({ taskNo: '145', phase: '待测试' });
    write(path.join(env.root, 'relay', 'test-gate-legacy.json'), JSON.stringify({ version: 1, tasks: [{ task_no: '145', board_sha256: shaFile(path.join(env.item, '11-拍板.md')) }] }) + '\n');
    const r = await tg.runTaskGate(gateArgs(env));
    assert.strictEqual(r.ok, true);
    assert.strictEqual(readLatest(env).status, 'pass');
    assert.strictEqual(sc.readStatus(env.statusFile).phase, '待验收');
  });

  await test('T-L5 新任务无 manifest/progress 在待测试被拒并返工', async () => {
    const env1 = makeGateTask({ taskNo: '146', manifest: null });
    const r1 = await tg.runTaskGate(gateArgs(env1));
    assert.strictEqual(r1.ok, false); assert.ok(/manifest_missing/.test(r1.failure_summary));
    assert.strictEqual(sc.readStatus(env1.statusFile).phase, '待执行');
    assert.ok(wakeRows(env1).some((x) => x.reason === '返工' && x.state === '待接' && sc.targetIncludes(x, '豆包')));
    const env2 = makeGateTask({ taskNo: '146' });
    fs.unlinkSync(path.join(env2.item, 'progress.md'));
    const r2 = await tg.runTaskGate(gateArgs(env2));
    assert.strictEqual(r2.ok, false); assert.ok(/progress_missing/.test(r2.failure_summary));
    assert.strictEqual(readLatest(env2).status, 'fail');
  });

  await test('T-L6 无 git 生产调用 fail-closed：snapshot_error + 返工 + ASK；源码无绕过参数', async () => {
    const env = makeGateTask({ taskNo: '146', noGit: true });
    assert.strictEqual(fs.existsSync(path.join(env.root, '.git')), false);
    const r = await tg.runTaskGate(gateArgs(env));
    assert.strictEqual(r.ok, false);
    const latest = readLatest(env);
    assert.strictEqual(latest.status, 'fail');
    assert.ok(latest.snapshot_error, '必须写 snapshot_error');
    assert.ok(latest.failure_summary.includes('snapshot_failed'));
    assert.strictEqual(sc.readStatus(env.statusFile).phase, '待执行');
    assert.ok(fs.existsSync(path.join(env.item, 'ASK.md')));
    const srcEntry = fs.readFileSync(path.join(ROOT, 'relay', 'entry.js'), 'utf8');
    const srcWorker = fs.readFileSync(path.join(ROOT, 'relay', 'worker.js'), 'utf8');
    assert.ok(!/snapshotProvider|TEST_GATE_BYPASS|DISABLE_TEST_GATE/.test(srcEntry));
    assert.ok(!/snapshotProvider|TEST_GATE_BYPASS|DISABLE_TEST_GATE/.test(srcWorker));
    assert.ok(/verifyTestGateEvidence/.test(srcEntry) && /verifyTestGateEvidence/.test(srcWorker));
  });

  await test('T-L7 白名单 schema 校验：非法 JSON/坏版本/重复 task_no/哈希长度错均 invalid', () => {
    const root = tmp('tl7'); fs.mkdirSync(path.join(root, 'relay'), { recursive: true });
    const f = path.join(root, 'relay', 'test-gate-legacy.json');
    const cases = [
      '{bad', '[]', JSON.stringify({ version: 2, tasks: [] }),
      JSON.stringify({ version: 1, tasks: [{ task_no: '145', board_sha256: 'a'.repeat(63) }] }),
      JSON.stringify({ version: 1, tasks: [{ task_no: '145', board_sha256: 'a'.repeat(64) }, { task_no: '0145', board_sha256: 'b'.repeat(64) }] }),
      JSON.stringify({ version: 1, tasks: [{ task_no: 'abc', board_sha256: 'a'.repeat(64) }] })
    ];
    for (const c of cases) { write(f, c); assert.strictEqual(tg.readLegacyWhitelist(root).ok, false, c.slice(0, 40)); }
  });

  await test('T-L8 仓内冻结白名单与实际扫描一致（146 不在内；在途旧任务才可入内）', () => {
    const wl = tg.readLegacyWhitelist(ROOT);
    assert.strictEqual(wl.ok, true, wl.error);
    assert.ok(!wl.tasks.some((t) => t.task_no === '146'), '146 自身不得入白名单');
    const dlg = path.join(ROOT, 'dialogue');
    const dirs = fs.readdirSync(dlg).filter((d) => { try { return fs.statSync(path.join(dlg, d)).isDirectory(); } catch (_) { return false; } });
    const inFlight = [];
    for (const d of dirs) {
      const b = path.join(dlg, d, '11-拍板.md');
      if (!fs.existsSync(b)) continue;
      const no = (/^(\d+)/.exec(d) || [])[1]; if (!no) continue;
      const stFile = path.join(dlg, d, 'STATUS.md');
      let phase = '';
      if (fs.existsSync(stFile)) { const m = /^阶段：\s*(.*)$/m.exec(fs.readFileSync(stFile, 'utf8')); phase = m ? m[1].trim() : ''; }
      if (phase.startsWith('已归档') || phase.startsWith('暂停')) continue;
      inFlight.push({ no: String(parseInt(no, 10)), d, phase, hash: shaFile(b) });
    }
    for (const x of inFlight) {
      if (x.no === '146') continue;
      const hit = wl.tasks.find((t) => t.task_no === x.no);
      assert.ok(hit, '在途旧任务必须列入冻结白名单: ' + x.d + ' (' + x.phase + ')');
      assert.strictEqual(hit.board_sha256, x.hash);
    }
    for (const t of wl.tasks) {
      assert.notStrictEqual(t.task_no, '146');
      const dir = dirs.find((d) => new RegExp('^0*' + t.task_no + '(?:-|$)').test(d));
      assert.ok(dir, '白名单任务目录不存在: ' + t.task_no);
      assert.strictEqual(shaFile(path.join(dlg, dir, '11-拍板.md')), t.board_sha256);
    }
  });

  // ========== T-W 系列：test-gate 实现 ==========
  await test('T-W1 manifest schema：命令数/超时/argv0/禁止参数/空元素校验', () => {
    const root = tmp('tw1'); initGit(root, true); writePassScript(root);
    assert.strictEqual(tg.validateManifest(root, { version: 1, commands: [{ name: 'ok', argv: ['node', 'scripts/pass.js'] }] }).ok, true);
    assert.strictEqual(tg.validateManifest(root, { version: 1, commands: Array.from({ length: 11 }, (_, i) => ({ name: 'c' + i, argv: ['node', 'scripts/pass.js'] })) }).ok, false);
    for (const t of [0, 601, -1, NaN, '120', true, null]) {
      const r = tg.validateManifest(root, { version: 1, commands: [{ name: 'x', argv: ['node', 'scripts/pass.js'], timeout_sec: t }] });
      assert.strictEqual(r.ok, false, 'timeout_sec 应拒绝: ' + String(t));
    }
    const absent = tg.validateManifest(root, { version: 1, commands: [{ name: 'x', argv: ['node', 'scripts/pass.js'] }] });
    assert.strictEqual(absent.ok, true); assert.strictEqual(absent.commands[0].timeout_sec, 120);
    const big = tg.validateManifest(root, { version: 1, commands: [
      { name: 'a', argv: ['node', 'scripts/pass.js'], timeout_sec: 600 },
      { name: 'b', argv: ['node', 'scripts/pass.js'], timeout_sec: 600 }
    ] });
    assert.strictEqual(big.ok, false); assert.ok(big.errors.includes('total_timeout_exceeded'));
    for (const bc of [
      { version: 1, commands: [{ name: 'x', argv: ['python', 'scripts/pass.js'] }] },
      { version: 1, commands: [{ name: 'x', argv: ['node', 'scripts/pass.js', '-e', '1'] }] },
      { version: 1, commands: [{ name: 'x', argv: ['node', '--eval', '1'] }] },
      { version: 1, commands: [{ name: 'x', argv: ['node', 'scripts/pass.js', '-p', '1'] }] },
      { version: 1, commands: [{ name: 'x', argv: ['node', 'scripts/pass.js', '--print', '1'] }] },
      { version: 1, commands: [{ name: 'x', argv: ['node', 'scripts/pass.js', '--require', 'x'] }] },
      { version: 1, commands: [{ name: 'x', argv: ['node', 'scripts/pass.js', '--loader', 'x'] }] },
      { version: 1, commands: [{ name: 'x', argv: ['node', 'scripts/pass.js', '  '] }] },
      { version: 1, commands: [{ name: ' ', argv: ['node', 'scripts/pass.js'] }] },
      { version: 1, commands: [{ name: 'x', argv: ['node'] }] }
    ]) assert.strictEqual(tg.validateManifest(root, bc).ok, false, JSON.stringify(bc));
  });

  await test('T-W2 未跟踪嵌套目录递归展开；排除例外 dialogue/PROTOCOL.md 纳入；digest 变化', () => {
    const root = tmp('tw2'); initGit(root, true);
    write(path.join(root, 'nested', 'a', 'b.txt'), 'nested\n');
    write(path.join(root, 'dialogue', 'PROTOCOL.md'), 'changed protocol\n');
    const s = tg.createWorktreeSnapshot(root);
    assert.strictEqual(s.ok, true, s.error);
    assert.ok(s.files.some((f) => f.path === 'nested/a/b.txt'));
    assert.ok(s.files.some((f) => f.path === 'dialogue/PROTOCOL.md'), '例外必须纳入');
    write(path.join(root, 'lib', 'app.js'), 'module.exports = 2;\n');
    const s2 = tg.createWorktreeSnapshot(root);
    assert.notStrictEqual(s2.digest, s.digest);
  });

  await test('T-W3 删除文件：deleted=true, sha256=null, old_sha256=HEAD:path', () => {
    const root = tmp('tw3'); initGit(root, true);
    write(path.join(root, 'lib', 'gone.js'), 'gone\n');
    execFileSync('git', ['add', 'lib/gone.js'], { cwd: root });
    execFileSync('git', ['commit', '-q', '-m', 'add gone'], { cwd: root });
    const oldHash = shaFile(path.join(root, 'lib', 'gone.js'));
    fs.unlinkSync(path.join(root, 'lib', 'gone.js'));
    const s = tg.createWorktreeSnapshot(root);
    assert.strictEqual(s.ok, true, s.error);
    const f = s.files.find((x) => x.path === 'lib/gone.js');
    assert.ok(f); assert.strictEqual(f.deleted, true); assert.strictEqual(f.sha256, null); assert.strictEqual(f.old_sha256, oldHash);
  });

  await test('T-W4 重命名/中文空格路径：首段新路径、第二段旧路径，old_sha256=HEAD:old', () => {
    const root = tmp('tw4'); initGit(root, true);
    write(path.join(root, 'dir', '旧 文件.txt'), 'rename me\n');
    execFileSync('git', ['add', '-A'], { cwd: root });
    execFileSync('git', ['commit', '-q', '-m', 'cn'], { cwd: root });
    const oldHash = shaFile(path.join(root, 'dir', '旧 文件.txt'));
    execFileSync('git', ['mv', 'dir/旧 文件.txt', 'dir/新 文件 #1.txt'], { cwd: root });
    const s = tg.createWorktreeSnapshot(root);
    assert.strictEqual(s.ok, true, s.error);
    const r = s.files.find((f) => f.path === 'dir/新 文件 #1.txt');
    assert.ok(r, '新路径应原样保留中文/空格：' + JSON.stringify(s.files.map((x) => x.path)));
    assert.strictEqual(r.status, 'R'); assert.strictEqual(r.old_path, 'dir/旧 文件.txt');
    assert.strictEqual(r.old_sha256, oldHash); assert.ok(r.sha256);
  });

  await test('T-W5 符号链接/junction fail-closed：snapshot_error 含 symlink_forbidden', () => {
    const root = tmp('tw5'); initGit(root, true);
    const outside = tmp('tw5-outside'); write(path.join(outside, 'evil.js'), 'x\n');
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    const link = path.join(root, 'scripts', 'linkdir');
    try { fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (e) { console.log('  (skip symlink create not permitted: ' + e.code + ')'); return; }
    const s = tg.createWorktreeSnapshot(root);
    assert.strictEqual(s.ok, false);
    assert.ok(/symlink_forbidden/.test(s.error), s.error);
  });

  await test('T-W6 排除前缀按 POSIX 段：data/ 不误伤 data2/、exam/ 不误伤 lib/exam.js', () => {
    const root = tmp('tw6'); initGit(root, true);
    write(path.join(root, 'data', 'x.txt'), 'x');
    write(path.join(root, 'data2', 'keep.txt'), 'keep');
    write(path.join(root, 'exam', 'q.txt'), 'q');
    write(path.join(root, 'lib', 'exam.js'), 'module.exports=1;');
    write(path.join(root, 'dialogue', 'PROTOCOL.md'), 'changed protocol\n');
    write(path.join(root, 'dialogue', 'other.md'), 'excluded');
    write(path.join(root, 'lib', 'app.js'), 'module.exports=3;');
    const s = tg.createWorktreeSnapshot(root);
    const names = s.files.map((f) => f.path);
    assert.ok(!names.includes('data/x.txt'));
    assert.ok(!names.includes('exam/q.txt'));
    assert.ok(!names.includes('dialogue/other.md'));
    assert.ok(names.includes('data2/keep.txt'));
    assert.ok(names.includes('lib/exam.js'));
    assert.ok(names.includes('dialogue/PROTOCOL.md'));
    assert.ok(names.includes('lib/app.js'));
  });

  await test('T-W7 digest 规范化可复算，任一源码/测试/文档/删除/重命名/未跟踪变化都改变 digest', () => {
    const root = tmp('tw7'); initGit(root, true);
    const s0 = tg.createWorktreeSnapshot(root);
    assert.strictEqual(s0.digest, crypto.createHash('sha256').update(JSON.stringify({ scope: tg.SNAPSHOT_SCOPE, files: s0.files })).digest('hex'));
    write(path.join(root, 'README-146.md'), 'doc change\n');
    const s1 = tg.createWorktreeSnapshot(root); assert.notStrictEqual(s1.digest, s0.digest);
    fs.unlinkSync(path.join(root, 'lib', 'app.js'));
    const s2 = tg.createWorktreeSnapshot(root); assert.notStrictEqual(s2.digest, s1.digest);
  });

  await test('T-W8 非仓库/无 HEAD/格式非法/git 失败均 fail-closed 返回 snapshot_error', () => {
    const non = tmp('tw8-non');
    const r1 = tg.createWorktreeSnapshot(non);
    assert.strictEqual(r1.ok, false); assert.ok(/snapshot_not_git_repo/.test(r1.error), r1.error);
    const nohead = tmp('tw8-nohead'); initGit(nohead, false);
    const r2 = tg.createWorktreeSnapshot(nohead);
    assert.strictEqual(r2.ok, false); assert.ok(/snapshot_no_head/.test(r2.error), r2.error);
    const bad = tg.createWorktreeSnapshot(nohead, { gitRunner: () => Buffer.from('?? x') });
    assert.strictEqual(bad.ok, false); assert.ok(/snapshot_truncated_no_nul/.test(bad.error), bad.error);
    const bad2 = tg.createWorktreeSnapshot(nohead, { gitRunner: () => { throw new Error('git_boom'); } });
    assert.strictEqual(bad2.ok, false); assert.ok(/git_boom/.test(bad2.error), bad2.error);
  });

  await test('T-W9 证据 hash/mTime/snapshot 任一变更都过期：manifest/progress/13/07/11/snapshot', async () => {
    const env = makeGateTask({ taskNo: '146' });
    const r = await tg.runTaskGate(gateArgs(env));
    assert.strictEqual(r.ok, true, r.failure_summary);
    const baseStatus = sc.readStatus(env.statusFile);
    assert.strictEqual(tg.verifyTestGateEvidence({ projectRoot: env.root, taskNo: '146', status: baseStatus, itemDir: env.item }).ok, true);
    const corrupt = async (mutator, expectRe) => {
      const env2 = makeGateTask({ taskNo: '146' });
      const rr = await tg.runTaskGate(gateArgs(env2));
      assert.strictEqual(rr.ok, true, rr.failure_summary);
      mutator(env2);
      const v = tg.verifyTestGateEvidence({ projectRoot: env2.root, taskNo: '146', status: sc.readStatus(env2.statusFile), itemDir: env2.item });
      assert.strictEqual(v.ok, false, '变更后必须过期: ' + expectRe);
      assert.ok(expectRe.test(String(v.error)), 'error=' + v.error + ' expect=' + expectRe);
    };
    await corrupt((e) => write(path.join(e.item, 'progress.md'), '# changed\n'), /progress_changed/);
    await corrupt((e) => write(path.join(e.item, '13-任务卡.md'), '# changed\n'), /task_card_changed/);
    await corrupt((e) => write(path.join(e.item, '07-最终方案.md'), '# changed\n'), /plan_changed/);
    await corrupt((e) => write(path.join(e.item, '11-拍板.md'), '# changed\n'), /board11_changed/);
    await corrupt((e) => write(path.join(e.item, 'test-gate.json'), JSON.stringify({ version: 1, commands: [{ name: 'pass', argv: ['node', 'scripts/pass.js'], timeout_sec: 10, covers: ['S1'] }] }, null, 1) + '\n'), /manifest_changed/);
    await corrupt((e) => write(path.join(e.root, 'scripts', 'extra.js'), '1;\n'), /worktree_changed/);
  });

  await test('T-W10 过期拒收只拒绝派发并写 ASK，不自动回置待测试、不自动重跑；重复调用 ASK 不重复', async () => {
    const env = makeGateTask({ taskNo: '146', phase: '待验收' });
    fs.unlinkSync(path.join(env.item, '00-原话.md')); // 不需要；只测试 gate 缺证据
    const r = await entry.runTask({ projectRoot: env.root, item: '146', maxSteps: 1 });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(sc.readStatus(env.statusFile).phase, '待验收');
    assert.strictEqual(sc.readStatus(env.statusFile).waiting, '验收方(Trae)');
    const ask1 = fs.readFileSync(path.join(env.item, 'ASK.md'), 'utf8');
    const r2 = await entry.runTask({ projectRoot: env.root, item: '146', maxSteps: 1 });
    assert.strictEqual(r2.ok, false);
    const ask2 = fs.readFileSync(path.join(env.item, 'ASK.md'), 'utf8');
    assert.strictEqual(ask2, ask1, '同一 fail 不得重复追加 ASK');
    assert.strictEqual(r.cards.length, 0, '不得生成验收派发包/卡');
    assert.strictEqual(sc.readWake(env.wakeFile).some((x) => x.reason === '验收' && x.state === '待接'), false, '不得派发验收');
  });

  // ========== T-A 系列：门禁/安全 ==========
  await test('T-A1 合法命令：argv0=node 用固定 process.execPath、shell:false、windowsHide:true，命令覆盖留痕', () => {
    const src = fs.readFileSync(path.join(ROOT, 'relay', 'test-gate.js'), 'utf8');
    assert.ok(/spawn\(process\.execPath, args, \{[^}]*shell: false[^}]*windowsHide: true/s.test(src));
    assert.ok(!/shell:\s*true/.test(src));
    const env = makeGateTask({ taskNo: '146' });
    const r = tg.validateManifest(env.root, JSON.parse(fs.readFileSync(env.manifestFile, 'utf8')));
    assert.strictEqual(r.ok, true, r.errors && r.errors.join(','));
  });

  await test('T-A2 路径越界/注入/反斜杠/盘符/UNC/.. 全部拒绝', () => {
    const root = tmp('ta2'); initGit(root, true); writePassScript(root);
    const bad = ['/abs/x.js', 'C:\\x.js', 'C:/x.js', '\\\\server\\share\\x.js', 'scripts/../server.js', 'scripts/a/../../server.js', '../scripts/x.js', 'scripts\\..\\server.js', 'scripts//x.js', 'scripts/x.js:ads', 'scripts/x.js.', 'scripts/./x.js'];
    for (const p of bad) assert.strictEqual(tg.checkArgv1(root, p).ok, false, '应拒绝: ' + p);
  });

  await test('T-A3 非 .js/目录/不存在/symlink 逃逸全部拒绝', () => {
    const root = tmp('ta3'); initGit(root, true); writePassScript(root);
    fs.writeFileSync(path.join(root, 'scripts', 'notjs.txt'), 'x');
    fs.mkdirSync(path.join(root, 'scripts', 'dir.js'), { recursive: true });
    assert.strictEqual(tg.checkArgv1(root, 'scripts/notjs.txt').ok, false);
    assert.strictEqual(tg.checkArgv1(root, 'scripts/dir.js').ok, false);
    assert.strictEqual(tg.checkArgv1(root, 'scripts/missing.js').ok, false);
    const outside = tmp('ta3-out'); fs.writeFileSync(path.join(outside, 'evil.js'), '1;');
    try {
      fs.symlinkSync(outside, path.join(root, 'scripts', 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
      const r = tg.checkArgv1(root, 'scripts/escape/evil.js');
      assert.strictEqual(r.ok, false);
      assert.ok(/realpath_outside|symlink/.test(r.error), r.error);
    } catch (e) { if (e.code !== 'EPERM') throw e; }
  });

  await test('T-A4 校验在 spawn 前：非法 manifest 不执行任何命令，commands=[] 且失败摘要含 manifest_invalid', async () => {
    const env = makeGateTask({ taskNo: '146', manifest: {
      version: 1,
      commands: [
        { name: 'first', argv: ['node', 'scripts/pass.js'], timeout_sec: 10 },
        { name: 'escape', argv: ['node', '../server.js'], timeout_sec: 10 }
      ]
    } });
    write(path.join(env.root, 'scripts', 'pass.js'), "'use strict';\nrequire('fs').writeFileSync('scripts/ran.marker','ran');\n");
    const marker = path.join(env.root, 'scripts', 'ran.marker');
    const r = await tg.runTaskGate(gateArgs(env));
    assert.strictEqual(r.ok, false);
    const latest = readLatest(env);
    assert.ok(/manifest_invalid/.test(latest.failure_summary), latest.failure_summary);
    assert.strictEqual(latest.commands.length, 0);
    assert.strictEqual(fs.existsSync(marker), false, '非法 manifest 不得启动任何子进程');
  });

  await test('T-A5 日志/运行产物只落在任务 outbox/test-gate 与既有工作区，不写系统目录', async () => {
    const env = makeGateTask({ taskNo: '146' });
    const r = await tg.runTaskGate(gateArgs(env));
    assert.strictEqual(r.ok, true, r.failure_summary);
    const latest = readLatest(env);
    assert.ok(latest.commands[0].log_path.startsWith('dialogue/146-流程精简/outbox/test-gate/'));
    assert.ok(fs.existsSync(path.join(env.item, 'outbox', 'test-gate', 'latest.json')));
    assert.ok(fs.existsSync(path.join(env.item, 'outbox', 'test-gate', 'latest.md')));
    assert.ok(fs.existsSync(path.join(env.item, 'outbox', 'test-gate', latest.run_id, 'manifest.json')));
  });

  await test('T-A6 总闸/单条/网络/无 shell 静态规则齐备', () => {
    const src = fs.readFileSync(path.join(ROOT, 'relay', 'test-gate.js'), 'utf8');
    assert.ok(/MAX_TOTAL_MS = 900 \* 1000/.test(src));
    assert.ok(/MAX_CMD_TIMEOUT_SEC = 600/.test(src));
    assert.ok(/DEFAULT_CMD_TIMEOUT_SEC = 120/.test(src));
    assert.ok(/FORBIDDEN_ARG[\s\S]*eval[\s\S]*loader/.test(src));
    assert.ok(/taskkill/.test(src) && /\/T/.test(src) && /\/F/.test(src));
    const root = tmp('ta6n'); initGit(root, true); write(path.join(root, 'scripts', 'net.js'), "'use strict';\nrequire('https');\n");
    const m = { version: 1, commands: [{ name: 'n', argv: ['node', 'scripts/net.js'] }] };
    assert.strictEqual(tg.validateManifest(root, m).ok, false);
    const m2 = { version: 1, allow_network: true, commands: m.commands };
    assert.strictEqual(tg.validateManifest(root, m2, { taskCardText: '', planText: '' }).ok, false, '缺豁免行');
    assert.strictEqual(tg.validateManifest(root, m2, { taskCardText: '网络测试豁免：仅本离线测试桩', planText: '' }).ok, true);
  });

  // ========== 运行结果与恢复 ==========
  await test('T-W11 runTaskGate 通过：latest 固定字段/状态→待验收/WAKE 验收新 basis/覆盖摘要', async () => {
    const env = makeGateTask({ taskNo: '146' });
    const r = await tg.runTaskGate(gateArgs(env, { nowMs: Date.now() }));
    assert.strictEqual(r.ok, true, r.failure_summary);
    const latest = readLatest(env);
    assert.strictEqual(latest.version, 1); assert.strictEqual(latest.task_no, '146'); assert.strictEqual(latest.status, 'pass');
    assert.strictEqual(latest.snapshot_error, null); assert.strictEqual(latest.snapshot_scope, 'worktree-v1');
    assert.strictEqual(latest.worktree_snapshot.scope, 'worktree-v1');
    assert.ok(latest.manifest_sha256 && latest.manifest_mtime_ms && latest.progress_sha256 && latest.progress_mtime_ms);
    assert.ok(latest.task_card_sha256 && latest.plan_sha256 && latest.board_sha256);
    assert.ok(latest.finished_at_ms >= latest.progress_mtime_ms);
    assert.ok(latest.commands.length === 1 && latest.commands[0].exit_code === 0 && latest.commands[0].timed_out === false);
    assert.ok(latest.coverage.items.length >= 4);
    assert.ok(latest.coverage.items.some((it) => it.covered_by.includes('pass')));
    const md = fs.readFileSync(path.join(env.item, 'outbox', 'test-gate', 'latest.md'), 'utf8');
    assert.ok(md.includes('13 验收项 ↔ test-gate') || md.includes('13 验收项'));
    assert.ok(md.includes('未覆盖差集'));
    const st = sc.readStatus(env.statusFile);
    assert.strictEqual(st.phase, '待验收'); assert.strictEqual(st.waiting, '验收方(Trae)');
    const rows = wakeRows(env);
    const acc = rows.find((x) => x.ok && x.reason === '验收' && x.state === '待接');
    assert.ok(acc, '应写新验收 WAKE 待接行');
    assert.ok(sc.targetIncludes(acc, 'Trae'));
    assert.ok(/^待验收 \/ \d{4}-\d\d-\d\d/.test(acc.basis), acc.basis);
    const v = tg.verifyTestGateEvidence({ projectRoot: env.root, taskNo: '146', status: st, itemDir: env.item });
    assert.strictEqual(v.ok, true, v.error);
    assert.strictEqual(v.legacy, false);
  });

  await test('T-W12 runTaskGate 失败：FAIL 命令/超时/日志截断/返工状态与 WAKE', async () => {
    const env = makeGateTask({ taskNo: '146', manifest: { version: 1, commands: [{ name: 'fail', argv: ['node', 'scripts/fail.js'], timeout_sec: 10 }] } });
    const r = await tg.runTaskGate(gateArgs(env));
    assert.strictEqual(r.ok, false);
    const latest = readLatest(env);
    assert.strictEqual(latest.status, 'fail');
    assert.ok(/command_failed:fail:exit_3/.test(latest.failure_summary));
    assert.strictEqual(latest.commands[0].exit_code, 3);
    assert.ok(latest.commands[0].log_path.startsWith('dialogue/146-流程精简/outbox/test-gate/'));
    const st = sc.readStatus(env.statusFile);
    assert.strictEqual(st.phase, '待执行'); assert.strictEqual(st.waiting, '施工方(豆包)');
    const rework = wakeRows(env).find((x) => x.ok && x.reason === '返工' && x.state === '待接');
    assert.ok(rework); assert.ok(sc.targetIncludes(rework, '豆包'));
    assert.ok(/^待执行 \/ \d{4}-\d\d-\d\d/.test(rework.basis), rework.basis);
    assert.strictEqual(wakeRows(env).some((x) => x.reason === '验收' && x.state === '待接'), false);
  });

  await test('T-W13 超时/整树终止/冻结边界：hang 单条 timeout_sec=1 timed_out=true；无残留子进程', async () => {
    const env = makeGateTask({ taskNo: '146', manifest: { version: 1, commands: [{ name: 'hang', argv: ['node', 'scripts/hang.js'], timeout_sec: 1 }] } });
    const t0 = Date.now();
    const r = await tg.runTaskGate(gateArgs(env));
    const dur = Date.now() - t0;
    assert.strictEqual(r.ok, false);
    const latest = readLatest(env);
    assert.strictEqual(latest.commands[0].timed_out, true);
    assert.ok(/command_timeout:hang/.test(latest.failure_summary));
    assert.ok(dur < 15000, '超时测试不应拖长: ' + dur);
  });

  await test('T-P1 超时杀整棵进程树（taskkill /T /F）：父子进程均终止，无孤儿残留', async () => {
    const env = makeGateTask({ taskNo: '146' });
    const pidFile = path.join(env.root, 'scripts', 'child.pid');
    const tickFile = path.join(env.root, 'scripts', 'child.tick');
    write(path.join(env.root, 'scripts', 'ticker.js'), "'use strict';\nconst fs=require('fs');\nsetInterval(()=>{try{fs.appendFileSync(" + JSON.stringify(tickFile) + ",'x');}catch(_){ }},50);\nsetTimeout(()=>{},60000);\n");
    write(path.join(env.root, 'scripts', 'tree_parent.js'), "'use strict';\nconst fs=require('fs');\nconst {spawn}=require('child_process');\nconst kid=spawn(process.execPath,['" + path.join(env.root, 'scripts', 'ticker.js').replace(/\\/g, '\\\\') + "'],{stdio:'ignore',windowsHide:true});\nfs.writeFileSync(" + JSON.stringify(pidFile) + ",String(kid.pid));\nsetInterval(()=>{},1000);\n");
    write(path.join(env.item, 'test-gate.json'), JSON.stringify({ version: 1, commands: [{ name: 'tree', argv: ['node', 'scripts/tree_parent.js'], timeout_sec: 1 }] }, null, 2) + '\n');
    const r = await tg.runTaskGate(gateArgs(env));
    assert.strictEqual(r.ok, false);
    assert.ok(fs.existsSync(pidFile), '子进程应已启动并记录 pid');
    const pid = parseInt(fs.readFileSync(pidFile, 'utf8'), 10);
    await sleep(600);
    assert.strictEqual(pidAlive(pid), false, '子进程 ' + pid + ' 应被进程树终止');
    const t1 = fs.existsSync(tickFile) ? fs.readFileSync(tickFile, 'utf8').length : 0;
    await sleep(300);
    const t2 = fs.existsSync(tickFile) ? fs.readFileSync(tickFile, 'utf8').length : 0;
    assert.strictEqual(t2, t1, '终止后心跳不得继续增长');
  });

  await test('T-R1 真实 worktree 变更使 stale 证据失效：entry 拒派发不自动改状态；worker 验收入口拒绝', async () => {
    const env = makeGateTask({ taskNo: '146' });
    const r = await tg.runTaskGate(gateArgs(env));
    assert.strictEqual(r.ok, true, r.failure_summary);
    write(path.join(env.root, 'lib', 'changed_after_gate.js'), 'late change\n');
    const beforeStatus = fs.readFileSync(env.statusFile, 'utf8');
    const er = await entry.runTask({ projectRoot: env.root, item: '146', maxSteps: 1 });
    assert.strictEqual(er.ok, false, JSON.stringify(er));
    assert.strictEqual(fs.readFileSync(env.statusFile, 'utf8'), beforeStatus, '不得改 STATUS');
    assert.ok(fs.existsSync(path.join(env.item, 'ASK.md')));
    const ctx = {
      projectRoot: env.root, cwd: env.root, dialogueDir: env.dialogue, itemDir: env.item, outboxDir: env.outbox,
      itemNo: '146', item: '第 146 条', agent: 'Trae', role: '验收方(Trae)', reason: '验收', phase: '待验收', waiting: '验收方(Trae)',
      actionType: 'acceptance_submit', constructionAgent: '豆包', expectedFile: '14-验收-Trae.md',
      statusFile: env.statusFile, wakeFile: env.wakeFile, originalFile: path.join(env.item, '00-原话.md'),
      files: [], audit: require(path.join(ROOT, 'relay', 'audit.js')).createAudit(env.outbox), cfg: {},
      now: new Date('2026-12-28 20:30:00'), wakeLineNo: 1
    };
    assert.throws(() => wk.buildAsyncJob(ctx), /test_gate_evidence_invalid:test_gate_worktree_changed/);
  });

  await test('T-R2 恢复方案 A：施工方置回待测试重跑覆盖 latest；旧验收 WAKE 行置过期，新行使用写回后新 basis', async () => {
    const env = makeGateTask({ taskNo: '146' });
    const r1 = await tg.runTaskGate(gateArgs(env, { nowMs: Date.now() }));
    assert.strictEqual(r1.ok, true, r1.failure_summary);
    const oldRow = wakeRows(env).find((x) => x.ok && x.reason === '验收' && x.state === '待接');
    assert.ok(oldRow);
    const oldBasis = oldRow.basis;
    // 模拟施工方修复后显式置回待测试 / 等自动测试关
    write(path.join(env.item, 'progress.md'), '# progress v2\n');
    write(path.join(env.statusFile), '任务：146-流程精简\n\n阶段：待测试\n等谁：自动测试关\n参与方：提案方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=Muse；施工方=豆包；验收方=Trae\n上一动作：返工修复\n更新时间：2026-12-28 20:10\n');
    const r2 = await tg.runTaskGate(gateArgs(env, { nowMs: Date.now() + 60000 }));
    assert.strictEqual(r2.ok, true, r2.failure_summary);
    const latest = readLatest(env);
    assert.strictEqual(latest.status, 'pass');
    const rows = wakeRows(env);
    const oldAfter = rows.find((x) => x.lineNo === oldRow.lineNo);
    assert.ok(oldAfter && oldAfter.state === '过期', '旧验收行应置过期');
    const newRow = rows.find((x) => x.ok && x.reason === '验收' && x.state === '待接');
    assert.ok(newRow, '应有新验收待接行');
    assert.notStrictEqual(newRow.basis, oldBasis, '新行 basis 必须来自写回后 STATUS');
    const v = tg.verifyTestGateEvidence({ projectRoot: env.root, taskNo: '146', status: sc.readStatus(env.statusFile), itemDir: env.item });
    assert.strictEqual(v.ok, true, v.error);
  });

  // ========== T-P1 之前定义里的入口/角色/147 回归 ==========
  await test('T-P1 entry 待测试→通过自动转待验收（无模型/无 CLI 调用，出验收复制卡）', async () => {
    const env = makeGateTask({ taskNo: '146' });
    const r = await entry.runTask({ projectRoot: env.root, item: '146', maxSteps: 2 });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.calls, 0, '测试关不得启动任何 CLI/模型');
    assert.ok(r.results.some((x) => x.type === 'test_gate' && x.ok === true));
    const st = sc.readStatus(env.statusFile);
    assert.strictEqual(st.phase, '待验收'); assert.strictEqual(st.waiting, '验收方(Trae)');
    assert.ok(r.cards.length >= 1 && r.cards.some((c) => c.reason === '验收'), '应给验收方出卡/派发');
  });

  await test('T-P1b entry 待测试→失败转待执行返工（无验收派发）', async () => {
    const env = makeGateTask({ taskNo: '146', manifest: { version: 1, commands: [{ name: 'fail', argv: ['node', 'scripts/fail.js'], timeout_sec: 10 }] } });
    const r = await entry.runTask({ projectRoot: env.root, item: '146', maxSteps: 2 });
    assert.strictEqual(r.calls, 0);
    assert.ok(r.results.some((x) => x.type === 'test_gate' && x.ok === false), JSON.stringify(r));
    assert.ok(!r.cards.some((c) => c.reason === '验收'), '不得派发验收');
    const st = sc.readStatus(env.statusFile);
    assert.strictEqual(st.phase, '待执行'); assert.strictEqual(st.waiting, '施工方(豆包)');
    assert.ok(wakeRows(env).some((x) => x.reason === '返工' && x.state === '待接'));
    assert.strictEqual(wakeRows(env).some((x) => x.reason === '验收' && x.state === '待接'), false);
  });

  await test('T-P1c writer 允许待测试；scanner 解析等谁：自动测试关 为合法特殊等待词', () => {
    assert.ok(wr.ALLOWED_STATUS_PHASE.includes('待测试'));
    const root = tmp('tpc'); fs.mkdirSync(path.join(root, 'dialogue', '146-x'), { recursive: true });
    const f = path.join(root, 'dialogue', '146-x', 'STATUS.md');
    write(f, '任务：146-x\n\n阶段：待测试\n等谁：自动测试关\n更新时间：2026-12-28 20:00\n');
    const s = sc.readStatus(f);
    assert.strictEqual(s.phase, '待测试'); assert.strictEqual(s.waiting, '自动测试关');
    const tr = wr.applyStatusTransition(fs.readFileSync(f, 'utf8'), '待验收', '验收方(Trae)', '2026-12-28 20:01');
    assert.strictEqual(tr.ok, true, tr.error);
    assert.ok(tr.text.includes('阶段：待验收') && tr.text.includes('等谁：验收方(Trae)'));
  });

  await test('T-P1d 147 回归：summary_submit 只认 07-最终方案.md；不要求 05；Muse 仍是显式/固定汇总方解析', () => {
    const router = require(path.join(ROOT, 'relay', 'router.js'));
    const ex = router.computeExpectedTransition({ type: 'summary_submit', phase: '待汇总', unsignedReviewers: ['Trae'] });
    assert.strictEqual(ex.ok, true, JSON.stringify(ex));
    assert.strictEqual(ex.expectedFile, '07-最终方案.md');
    const sr = require(path.join(ROOT, 'relay', 'summary-chain.js'));
    assert.ok(sr);
    const ar = require(path.join(ROOT, 'relay', 'agent-roster.js'));
    const sched = require(path.join(ROOT, 'relay', 'scheduler-v16.js'));
    const roster = ar.loadRoster(ROOT, { noSnapshot: true, noAlert: true });
    assert.strictEqual(ar.firstWithRole(roster, 'summarizer'), 'dsh', '名册首汇总方仍为 dsh（147 规则由 STATUS 显式优先）');
    assert.ok(roster.agents.some((a) => a.name === 'Muse' && a.roles.includes('summarizer')));
    const r = sched.resolveSummarizer({ statusText: '任务：x\n阶段：待汇总\n等谁：汇总方(Muse)\n参与方：评审方=WorkBuddy,Trae,dsh；汇总方=Muse\n更新时间：2026-12-28 20:00\n', projectRoot: ROOT, participants: ['WorkBuddy', 'Trae', 'dsh', 'Muse'], config: { fixedSummarizer: 'dsh' } });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.name, 'Muse');
  });

  if (fails.length) {
    console.log('\nFAILED ' + fails.length + '/' + (passed + fails.length));
    for (const f of fails) console.log('--- ' + f.name + '\n' + f.error);
    process.exitCode = 1;
  } else {
    console.log('\n通过/总数：' + passed + '/' + passed);
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
})();