// @test-scope: local
'use strict';
// 第 148 条自动测试：统一任务状态清单（纯本地 Node，无网络，无模型调用）
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ts = require('../relay/task-status');
const router = require('../relay/router');
const testGate = require('../relay/test-gate');
const discussion = require('../relay/discussion');

const tmpRoots = [];
function mkTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(d);
  return d;
}
function cleanup() {
  for (const d of tmpRoots) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
  }
}
function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}
function writeStatus(root, dirName, lines) {
  writeFile(path.join(root, 'dialogue', dirName, 'STATUS.md'), lines.join('\n') + '\n');
}
function runCli(args) {
  return cp.spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'task_status.js')].concat(args), {
    cwd: ROOT, encoding: 'utf8'
  });
}
function snapshotPath(root) { return path.join(root, 'dialogue', 'TASK_STATUS.md'); }
function noAbsPathIn(text, root) {
  const norm = text.replace(/\\/g, '/');
  const r = root.replace(/\\/g, '/');
  assert.ok(!norm.includes(r), 'CLI 输出泄露了绝对根路径');
  assert.ok(!/[A-Za-z]:\/(?:Users|Windows|Program)/.test(norm), 'CLI 输出含绝对路径');
}

function makeFixture() {
  const root = mkTmp('ts148-fixture-');
  writeStatus(root, '1-官方待评审', [
    '任务：1-官方待评审', '阶段：待评审', '等谁：评审方(Trae)', '更新时间：2026-12-20 10:00'
  ]);
  // 旧式状态（无 `阶段：`），旧式原文必须原样保留并归状态待确认；无更新时间 → updated_invalid
  writeStatus(root, '2-旧式待确认', [
    '任务：2-旧式待确认', '- 状态：**已生效 · 事后补档 · 无独立验收**'
  ]);
  writeStatus(root, '3-旧式归档', [
    '任务：3-旧式归档', '- 状态：**已归档（验收通过）**'
  ]);
  // 目录前缀 45，但 STATUS 写明第 46 条
  writeStatus(root, '45-目录旧名', [
    '任务：46-正式任务', '阶段：待执行', '等谁：施工方(豆包)', '更新时间：2026-12-20 10:00'
  ]);
  // 重号 47
  writeStatus(root, '47-重复A', [
    '任务：47-重复A', '阶段：待汇总', '等谁：汇总方(dsh)', '更新时间：2026-12-20 10:00'
  ]);
  writeStatus(root, '47-重复B', [
    '任务：47-重复B', '阶段：待汇总', '等谁：汇总方(dsh)', '更新时间：2026-12-20 10:00'
  ]);
  // 多更新时间：HH:MM 继承前一个完整日期（12-19），最大 21:59
  writeStatus(root, '48-续行更新时间', [
    '任务：48-续行更新时间', '阶段：已归档',
    '更新时间：2026-12-19 16:18', '更新时间：16:13', '更新时间：21:59'
  ]);
  writeStatus(root, '49-未知阶段', [
    '任务：49-未知阶段', '阶段：奇怪阶段', '等谁：无', '更新时间：2026-12-20 10:00'
  ]);
  // 缺 STATUS（目录 50，INDEX 也无）
  fs.mkdirSync(path.join(root, 'dialogue', '50-缺STATUS'), { recursive: true });
  // 多更新时间：首条就是最新
  writeStatus(root, '51-多更新时间', [
    '任务：51-多更新时间', '阶段：已归档',
    '更新时间：2026-12-20 21:05', '更新时间：2026-12-20 09:00'
  ]);
  writeStatus(root, '52-归档偏差', [
    '任务：52-归档偏差', '阶段：已归档', '等谁：无', '更新时间：2026-12-20 10:00'
  ]);
  writeStatus(root, '53-缺INDEX', [
    '任务：53-缺INDEX', '阶段：已归档', '等谁：无', '更新时间：2026-12-20 10:00'
  ]);
  // 缺行首 `任务：`，回退目录前缀 54；暂停态
  writeStatus(root, '54-暂停中', [
    '阶段：暂停 / 等用户确认', '等谁：用户', '更新时间：2026-12-21 09:00'
  ]);
  writeFile(path.join(root, 'dialogue', 'INDEX.md'), [
    '# 任务索引',
    '',
    '| 编号 | 主题 | 阶段 | 更新时间 | 一句话 | 状态 |',
    '|---|---|---|---|---|---|',
    '| 1 | 官方待评审 | 待评审 | 2026-12-20 10:00 | x | active |',
    '| 2 | 旧式待确认 | 已生效 · 已补档 | 2026-12-20 10:00 | x | archived |',
    '| 3 | 旧式归档 | 已归档 | 2026-12-20 10:00 | x | archived |',
    '| 46 | 正式任务 | 待执行 | 2026-12-20 10:00 | x | active |',
    '| 47 | 重复A | 待汇总 | 2026-12-20 10:00 | x | active |',
    '| 47 | 重复B | 待汇总 | 2026-12-20 10:00 | x | active |',
    '| 48 | 续行更新时间 | 已归档 | 2026-12-20 10:00 | x | archived |',
    '| 49 | 未知阶段 | 奇怪阶段 | 2026-12-20 10:00 | x | active |',
    '| 51 | 多更新时间 | 已归档 | 2026-12-20 10:00 | x | archived |',
    '| 52 | 归档偏差 | 待验收 | 2026-12-20 10:00 | x | active |',
    '| 54 | 暂停中 | 暂停 / 等用户确认 | 2026-12-21 09:00 | x | active |',
    '| 99 | 无此任务 | 已归档 | 2026-12-20 10:00 | x | archived |',
    ''
  ].join('\n'));
  return root;
}

function testClassifiers() {
  for (const p of ts.OFFICIAL_IN_PROGRESS) assert.strictEqual(ts.classifyPhase(p), 'in_progress', p);
  for (const p of ts.DEFENSIVE_ALIASES) assert.strictEqual(ts.classifyPhase(p), 'in_progress', p);
  assert.strictEqual(ts.classifyPhase('待验收 / 等验收方(Trae)'), 'in_progress');
  assert.strictEqual(ts.classifyPhase('暂停'), 'paused');
  assert.strictEqual(ts.classifyPhase('暂停 / 等用户'), 'paused');
  for (const p of ['已归档', '已归档 / 验收通过', '已收口（备注）', '已关闭', '已取消（原因）']) {
    assert.strictEqual(ts.classifyPhase(p), 'closed', p);
  }
  assert.strictEqual(ts.classifyPhase(''), 'unknown');
  assert.strictEqual(ts.classifyPhase('无'), 'unknown');
  assert.strictEqual(ts.classifyPhase('已生效 · 事后补档'), 'unknown');
  assert.strictEqual(ts.classifyLegacyStatus('已归档（验收通过）'), 'closed');
  assert.strictEqual(ts.classifyLegacyStatus('暂停中'), 'paused');
  assert.strictEqual(ts.classifyLegacyStatus('已生效 · 事后补档 · 无独立验收'), 'unknown');

  const a = ts.parseUpdated('更新时间：2026-12-19 21:05\n更新时间：2026-12-19 09:00\n');
  assert.strictEqual(a.updated, '2026-12-19 21:05');
  const b = ts.parseUpdated('更新时间：2026-12-19 16:18\n更新时间：16:13\n更新时间：21:59\n');
  assert.strictEqual(b.updated, '2026-12-19 21:59');
  const c = ts.parseUpdated('更新时间：2026-12-14 17:1x\n');
  assert.strictEqual(c.updated, null);
  assert.strictEqual(c.invalid.length, 1);
  const d = ts.parseUpdated('更新时间：21:59\n');
  assert.strictEqual(d.updated, null);
  console.log('PASS 148 分类与更新时间解析');
}

function testFixture() {
  const root = makeFixture();
  const r = ts.buildTaskStatus(root);
  assert.strictEqual(r.source_count, 13);
  assert.strictEqual(r.unique_numbers, 12);
  assert.deepStrictEqual(r.counts, { in_progress: 4, paused: 1, unknown: 3, closed: 5 });
  assert.strictEqual(Object.values(r.counts).reduce((x, y) => x + y, 0), r.source_count);

  const byDir = new Map(r.tasks.map((t) => [t.dir, t]));
  const t45 = byDir.get('45-目录旧名');
  assert.strictEqual(t45.number, 46);
  assert.ok(r.anomalies.some((x) => x.type === 'number_prefix_mismatch' && x.number === 46));
  const t2 = byDir.get('2-旧式待确认');
  assert.strictEqual(t2.category, 'unknown');
  assert.strictEqual(t2.phase_raw, '已生效 · 事后补档 · 无独立验收');
  assert.strictEqual(byDir.get('3-旧式归档').category, 'closed');
  assert.strictEqual(byDir.get('50-缺STATUS').missing_status, true);
  assert.strictEqual(byDir.get('50-缺STATUS').number, 50);
  assert.strictEqual(byDir.get('48-续行更新时间').updated, '2026-12-19 21:59');
  assert.strictEqual(byDir.get('51-多更新时间').updated, '2026-12-20 21:05');
  assert.strictEqual(byDir.get('54-暂停中').category, 'paused');
  assert.strictEqual(byDir.get('54-暂停中').number, 54);
  assert.ok(r.anomalies.some((x) => x.type === 'duplicate_number' && x.number === 47));
  assert.ok(r.anomalies.some((x) => x.type === 'missing_task_number' && x.number === 54));
  assert.ok(r.anomalies.some((x) => x.type === 'missing_status' && x.number === 50));
  assert.ok(r.anomalies.some((x) => x.type === 'unrecognized_phase' && x.number === 49));
  assert.strictEqual(r.anomalies.filter((x) => x.type === 'legacy_status').length, 2);
  assert.strictEqual(r.anomalies.filter((x) => x.type === 'updated_multiple').length, 2); // 48、51
  assert.ok(r.anomalies.filter((x) => x.type === 'updated_multiple').some((x) => x.number === 48));
  assert.ok(r.anomalies.filter((x) => x.type === 'updated_multiple').some((x) => x.number === 51));
  assert.ok(r.anomalies.some((x) => x.type === 'updated_invalid' && x.number === 2));

  assert.strictEqual(r.index_audit.exists, true);
  assert.strictEqual(r.index_audit.rows, 12);
  assert.strictEqual(r.index_audit.unique_numbers, 11);
  assert.deepStrictEqual(r.index_audit.duplicates, [{ number: 47, count: 2 }]);
  assert.deepStrictEqual(r.index_audit.missing, [50, 53]);
  assert.deepStrictEqual(r.index_audit.extra, [99]);
  assert.strictEqual(r.index_audit.presence_148, false);
  assert.strictEqual(r.index_audit.mismatches.length, 2);
  assert.ok(r.index_audit.mismatches.some((m) => m.number === 2 && m.kinds.includes('archived')));
  assert.ok(r.index_audit.mismatches.some((m) => m.number === 52 && m.kinds.includes('archived') && m.kinds.includes('phase')));

  // 标准答案：四类数字全念、待确认保留原文、未完成合计=4+1+3=8
  assert.ok(r.answer.includes('任务总数：13'));
  assert.ok(r.answer.includes('- 流转中（4）：'));
  assert.ok(r.answer.includes('- 暂停（1）：'));
  assert.ok(r.answer.includes('- 状态待确认（3）：'));
  assert.ok(r.answer.includes('- 已闭环（5）'));
  assert.ok(r.answer.includes('#2 旧式待确认（STATUS 原文：已生效 · 事后补档 · 无独立验收）'));
  assert.ok(r.answer.includes('#50 缺STATUS（STATUS 原文：缺 STATUS）'));
  assert.ok(r.answer.includes('共 8 条'));
  assert.strictEqual(r.answer, ts.renderAnswer(r));
  console.log('PASS 148 夹具构建/分类/异常/INDEX 偏差');
  return root;
}

function testCli(root) {
  const expected = ts.buildTaskStatus(root);
  const oldDigest = expected.source_digest;

  // --answer：无快照也能实时出答案，不读旧快照
  let p = runCli(['--answer', '--root', root]);
  assert.strictEqual(p.status, 0, p.stderr);
  assert.strictEqual(p.stdout.trim(), expected.answer);
  assert.strictEqual(p.stderr, '');
  noAbsPathIn(p.stdout + p.stderr, root);

  // --json：字段齐全且与实时构建一致
  p = runCli(['--json', '--root', root]);
  assert.strictEqual(p.status, 0, p.stderr);
  noAbsPathIn(p.stdout + p.stderr, root);
  const j = JSON.parse(p.stdout);
  assert.strictEqual(j.ok, true);
  assert.ok(j.meta && typeof j.meta === 'object');
  assert.strictEqual(j.meta.schema, 1);
  assert.strictEqual(j.meta.source_count, 13);
  assert.strictEqual(j.meta.unique_numbers, 12);
  assert.strictEqual(j.source_count, 13);
  assert.strictEqual(j.unique_numbers, 12);
  assert.deepStrictEqual(j.counts, expected.counts);
  assert.strictEqual(j.counts.in_progress + j.counts.paused + j.counts.unknown + j.counts.closed, j.source_count);
  assert.strictEqual(j.source_digest, oldDigest);
  assert.strictEqual(j.tasks.length, 13);
  assert.ok(Array.isArray(j.anomalies));
  assert.ok(j.index_audit && Array.isArray(j.index_audit.mismatches));
  assert.strictEqual(j.answer, expected.answer);

  // --check：缺失快照必须非 0
  p = runCli(['--check', '--root', root]);
  assert.notStrictEqual(p.status, 0);
  assert.ok((p.stdout + p.stderr).includes('missing_snapshot'));
  noAbsPathIn(p.stdout + p.stderr, root);

  // --write 生成完整快照
  p = runCli(['--write', '--root', root]);
  assert.strictEqual(p.status, 0, p.stderr);
  assert.ok(p.stdout.includes('dialogue/TASK_STATUS.md'));
  noAbsPathIn(p.stdout + p.stderr, root);
  const snap = fs.readFileSync(snapshotPath(root), 'utf8');
  assert.ok(snap.includes('本快照生成于 '));
  assert.ok(snap.includes('过期请运行 `node scripts/task_status.js --write`'));
  assert.ok(snap.includes('## 标准答案（与 `node scripts/task_status.js --answer` 逐字一致）'));
  assert.ok(snap.includes('## 流转中（4）'));
  assert.ok(snap.includes('## 暂停（1）'));
  assert.ok(snap.includes('## 状态待确认（3）'));
  assert.ok(snap.includes('## 已闭环（5）'));
  assert.ok(snap.includes('## 附录 A：解析异常'));
  assert.ok(snap.includes('## 附录 B：INDEX 偏差'));
  const meta = ts.extractMeta(snap);
  assert.ok(meta);
  assert.strictEqual(meta.source_digest, oldDigest);
  assert.deepStrictEqual(meta.counts, expected.counts);
  assert.strictEqual(ts.extractAnswerBlock(snap), expected.answer);
  noAbsPathIn(snap, root);

  // --check 0
  p = runCli(['--check', '--root', root]);
  assert.strictEqual(p.status, 0, p.stderr);
  assert.ok(p.stdout.includes('快照一致'));
  noAbsPathIn(p.stdout + p.stderr, root);

  // 改任一 STATUS 字节后 --check 必须非 0（过期），digest 变化
  fs.appendFileSync(path.join(root, 'dialogue', '1-官方待评审', 'STATUS.md'), '<!-- changed -->\n', 'utf8');
  const changed = ts.buildTaskStatus(root);
  assert.notStrictEqual(changed.source_digest, oldDigest);
  p = runCli(['--check', '--root', root]);
  assert.notStrictEqual(p.status, 0);
  const txt = p.stdout + p.stderr;
  assert.ok(txt.includes('stale_snapshot') && txt.includes('source_digest'));
  noAbsPathIn(txt, root);

  // --write 重建后 --check 0；--answer 即使无快照也不读旧快照
  p = runCli(['--write', '--root', root]);
  assert.strictEqual(p.status, 0, p.stderr);
  p = runCli(['--check', '--root', root]);
  assert.strictEqual(p.status, 0, p.stderr);
  fs.unlinkSync(snapshotPath(root));
  p = runCli(['--answer', '--root', root]);
  assert.strictEqual(p.status, 0, p.stderr);
  assert.ok(p.stdout.includes(changed.source_digest));
  assert.ok(!p.stdout.includes(oldDigest));
  noAbsPathIn(p.stdout + p.stderr, root);
  console.log('PASS 148 CLI --write/--check/--answer/--json');
}

function testHooksAndFailSoft() {
  // 1) refreshTaskStatus 对失败根绝不抛出，错误脱敏
  const badBase = mkTmp('ts148-bad-');
  const badRoot = path.join(badBase, 'not-a-dir');
  fs.writeFileSync(badRoot, 'x', 'utf8');
  let rr;
  assert.doesNotThrow(() => { rr = ts.refreshTaskStatus(badRoot); });
  assert.strictEqual(rr.ok, false);
  assert.ok(typeof rr.error === 'string' && rr.error.length > 0);
  assert.ok(!rr.error.includes(badRoot), '错误信息不应含绝对路径');

  // 2) 三个 STATUS 写回钩子：成功后 digest 自动更新
  const root = mkTmp('ts148-hook-');
  writeStatus(root, '1-钩子', [
    '任务：1-钩子', '阶段：待执行', '等谁：施工方(豆包)', '更新时间：2026-12-20 10:00'
  ]);
  const r0 = ts.refreshTaskStatus(root);
  assert.strictEqual(r0.ok, true);
  const d0 = ts.buildTaskStatus(root).source_digest;
  const itemDir = path.join(root, 'dialogue', '1-钩子');
  const statusFile = path.join(itemDir, 'STATUS.md');

  const up = router.updateStatusFile(statusFile, { phase: '待评审', waiting: '评审方(Trae)' }, '2026-12-21 12:00:00');
  assert.strictEqual(up.ok, true, JSON.stringify(up));
  assert.strictEqual(ts.checkTaskStatus(root).ok, true, 'router 写回后清单应同步新鲜');
  const d1 = ts.buildTaskStatus(root).source_digest;
  assert.notStrictEqual(d1, d0);
  const a1 = ts.buildTaskStatus(root).answer;
  assert.ok(a1.includes('#1 钩子（等谁：评审方(Trae)）'));

  // 刷新失败时 STATUS 写回仍成功（fail-soft）：把快照路径占成目录
  fs.unlinkSync(snapshotPath(root));
  fs.mkdirSync(path.join(snapshotPath(root), 'block'), { recursive: true });
  const up2 = router.updateStatusFile(statusFile, { phase: '待汇总', waiting: '汇总方(dsh)' }, '2026-12-21 13:00:00');
  assert.strictEqual(up2.ok, true, '刷新失败不应影响 STATUS 写回');
  const statusText = fs.readFileSync(statusFile, 'utf8');
  assert.ok(statusText.includes('阶段：待汇总') && statusText.includes('等谁：汇总方(dsh)'));
  assert.notStrictEqual(ts.checkTaskStatus(root).ok, true, '快照被阻断时 --check 应失败');
  fs.rmSync(snapshotPath(root), { recursive: true, force: true });
  assert.strictEqual(ts.refreshTaskStatus(root).ok, true);

  // 3) test-gate.applyGateOutcome 写回后刷新
  const gr = testGate.applyGateOutcome({
    projectRoot: root,
    task: { itemDir, itemLabel: '1-钩子', itemNo: 1, taskNo: 1 },
    result: { ok: true, runId: 'gate-148-test' },
    nowMs: Date.parse('2026-12-21T14:00:00+08:00')
  });
  assert.strictEqual(gr.phase, '待验收');
  assert.ok(String(gr.waiting).startsWith('验收方('), gr.waiting);
  assert.strictEqual(ts.checkTaskStatus(root).ok, true, 'test-gate 写回后清单应同步新鲜');
  const rg = ts.buildTaskStatus(root);
  const task1 = rg.tasks.find((t) => t.number === 1);
  assert.strictEqual(task1.category, 'in_progress');
  assert.strictEqual(task1.phase_raw, '待验收');
  assert.strictEqual(task1.waiting, gr.waiting);

  // 4) discussion.projectStatus 写回后刷新
  const discDir = path.join(root, 'dialogue', '2-讨论夹具');
  const ticket = {
    ticket_id: 't148', task_no: 2, topic: '讨论夹具', 状态: '待讨论',
    participants: ['WorkBuddy', 'Trae'], 未回名单: ['WorkBuddy'],
    created_at: '2026-12-21 15:00:00', updated_at: '2026-12-21 15:00:00'
  };
  const dp = discussion.projectStatus(root, discDir, ticket, {});
  assert.strictEqual(dp.ok, true);
  assert.strictEqual(ts.checkTaskStatus(root).ok, true, 'discussion 写回后清单应同步新鲜');
  const rd = ts.buildTaskStatus(root);
  const task2 = rd.tasks.find((t) => t.number === 2);
  assert.ok(task2, '讨论夹具应出现在清单中');
  // `待讨论` 不在官方九词/防御性别名内，按词表规则归状态待确认并保留原文；仍计入未完成。
  assert.strictEqual(task2.category, 'unknown');
  assert.strictEqual(task2.phase_raw, '待讨论');
  assert.strictEqual(task2.waiting, '讨论方(WorkBuddy)');
  assert.ok(rd.answer.includes('#2 讨论夹具（STATUS 原文：待讨论）'));
  noAbsPathIn(fs.readFileSync(snapshotPath(root), 'utf8'), root);
  console.log('PASS 148 三个写回钩子 + fail-soft 刷新');
}

function testEntryStartup() {
  const root = mkTmp('ts148-entry-');
  writeStatus(root, '1-入口夹具', [
    '任务：1-入口夹具', '阶段：待执行', '等谁：施工方(豆包)', '更新时间：2026-12-20 10:00'
  ]);
  assert.strictEqual(fs.existsSync(snapshotPath(root)), false);
  let p = cp.spawnSync(process.execPath, [path.join(ROOT, 'relay', 'entry.js'), '--project', root, '--json', '--report'], {
    cwd: ROOT, encoding: 'utf8'
  });
  assert.strictEqual(fs.existsSync(snapshotPath(root)), true, 'entry 启动应兜底重建缺失清单，不依赖 WAKE');
  const meta1 = ts.extractMeta(fs.readFileSync(snapshotPath(root), 'utf8'));
  assert.ok(meta1 && meta1.source_count === 1);
  assert.strictEqual(ts.checkTaskStatus(root).ok, true);
  // 已新鲜时不重建：二次启动 generated_at 不变
  p = cp.spawnSync(process.execPath, [path.join(ROOT, 'relay', 'entry.js'), '--project', root, '--json', '--report'], {
    cwd: ROOT, encoding: 'utf8'
  });
  const meta1b = ts.extractMeta(fs.readFileSync(snapshotPath(root), 'utf8'));
  assert.strictEqual(meta1b.generated_at, meta1.generated_at, '清单新鲜时 entry 不应重写');
  // STATUS 变化后 entry 启动自动重建过期清单
  writeStatus(root, '1-入口夹具', [
    '任务：1-入口夹具', '阶段：待评审', '等谁：评审方(Trae)', '更新时间：2026-12-21 10:00'
  ]);
  assert.strictEqual(ts.checkTaskStatus(root).ok, false);
  p = cp.spawnSync(process.execPath, [path.join(ROOT, 'relay', 'entry.js'), '--project', root, '--json', '--report'], {
    cwd: ROOT, encoding: 'utf8'
  });
  const meta2 = ts.extractMeta(fs.readFileSync(snapshotPath(root), 'utf8'));
  assert.notStrictEqual(meta2.source_digest, meta1.source_digest);
  assert.strictEqual(ts.checkTaskStatus(root).ok, true);
  noAbsPathIn(fs.readFileSync(snapshotPath(root), 'utf8'), root);
  console.log('PASS 148 entry 启动兜底重建');
}

function testRealRepoReadOnly() {
  const real = ts.buildTaskStatus(ROOT);
  const dialogueDir = path.join(ROOT, 'dialogue');
  const dirs = fs.readdirSync(dialogueDir).filter((d) => /^\d+-/.test(d) && fs.statSync(path.join(dialogueDir, d)).isDirectory());
  assert.strictEqual(real.source_count, dirs.length);
  assert.strictEqual(Object.values(real.counts).reduce((x, y) => x + y, 0), real.source_count);
  assert.strictEqual(real.source_count >= 149, true);
  assert.strictEqual(real.unique_numbers, real.source_count);

  // 历史固定事实（只读）：45-日K样本去留 的 `任务：` 为 46；80/81 旧式兼容
  const t46 = real.tasks.find((t) => t.dir === '45-日K样本去留');
  assert.ok(t46 && t46.number === 46);
  assert.ok(real.anomalies.some((a) => a.type === 'number_prefix_mismatch' && a.number === 46 && a.dir === '45-日K样本去留'));
  assert.ok(!real.anomalies.some((a) => a.type === 'duplicate_number' && a.number === 45));
  const t80 = real.tasks.find((t) => t.number === 80);
  assert.ok(t80 && t80.category === 'unknown' && t80.phase_raw === '已生效 · 事后补档 · 无独立验收');
  const t81 = real.tasks.find((t) => t.number === 81);
  assert.ok(t81 && t81.category === 'closed');
  assert.ok(real.tasks.some((t) => t.number === 148 && t.dir === '148-统一任务状态清单'));

  // A3：5 个多更新时间样本取最新
  const expectUpd = { 78: '2026-12-16 21:05', 79: '2026-12-16 18:05', 82: '2026-12-19 21:59', 83: '2026-12-16 22:45', 90: '2026-12-17 14:55' };
  for (const k of Object.keys(expectUpd)) {
    const t = real.tasks.find((x) => x.number === Number(k));
    assert.ok(t, '缺少任务 #' + k);
    assert.strictEqual(t.updated, expectUpd[k], '#' + k + ' 更新时间');
    assert.ok(real.anomalies.some((a) => a.type === 'updated_multiple' && a.number === Number(k)), '#' + k + ' 应记 updated_multiple');
  }

  // INDEX 偏差动态核对：130 重复 4 行、缺 65、无多余号（或至少 65 被列出）、148 在
  const ia = real.index_audit;
  assert.strictEqual(ia.exists, true);
  assert.ok(ia.rows >= 151);
  assert.ok(ia.duplicates.some((d) => d.number === 130 && d.count === 4), 'INDEX #130 应重复 4 行');
  assert.ok(ia.missing.includes(65), 'INDEX 应缺 #65');
  assert.ok(!ia.missing.includes(148), '#148 应已在 INDEX');
  assert.strictEqual(ia.presence_148, true);
  // 注：#148 自身阶段推进后 INDEX 行可能暂时滞后，附录 B 动态报告允许出现 #148 偏差，不做零偏差硬断言。
  assert.ok(ia.mismatches.some((m) => m.number === 80 && m.kinds.includes('archived')));

  // 标准答案的动态不变量
  assert.ok(real.answer.includes('任务总数：' + real.source_count));
  assert.ok(real.answer.includes('数据指纹：' + real.source_digest));
  assert.ok(real.answer.includes('- 流转中（' + real.counts.in_progress + '）：'));
  assert.ok(real.answer.includes('- 暂停（' + real.counts.paused + '）：'));
  assert.ok(real.answer.includes('- 状态待确认（' + real.counts.unknown + '）：'));
  assert.ok(real.answer.includes('- 已闭环（' + real.counts.closed + '）'));
  assert.ok(real.answer.includes('共 ' + (real.counts.in_progress + real.counts.paused + real.counts.unknown) + ' 条'));
  console.log('PASS 148 真实仓库只读核对（任务数=' + real.source_count + '，流转中=' + real.counts.in_progress + '，暂停=' + real.counts.paused + '，待确认=' + real.counts.unknown + '，已闭环=' + real.counts.closed + '）');
}

function main() {
  try {
    testClassifiers();
    const fx = testFixture();
    testCli(fx);
    testHooksAndFailSoft();
    testEntryStartup();
    testRealRepoReadOnly();
    console.log('PASS test_148_task_status: 全部通过');
  } finally {
    cleanup();
  }
}

main();