'use strict';
// 第125条 W6：动态成员/角色配置驱动、旧配置迁移、坏配置降级、新增/删除成员不崩
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ar = require('../relay/agent-roster');
const router = require('../relay/router');
const pk = require('../relay/packet');
const audit = require('../relay/audit');
const S = require('../relay/scheduler-v16');
const watch = require('../relay/watch');
const entry = require('../relay/entry');
const aiState = require('../relay/ai-state');

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), 'roster-' + tag + '-')); }
function writeAgents(root, doc) {
  fs.mkdirSync(path.join(root, 'dialogue'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dialogue', 'agents.json'), typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2), 'utf8');
}

// 1) 旧配置迁移：补 roles/cli/timeoutMs，保留未知字段；幂等
{
  const root = tmp('migrate');
  writeAgents(root, { project: 'p', custom: 1, agents: [{ name: '旧AI', note: '保留我', extra: true }] });
  const r = ar.migrateRosterConfig(root);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.changed, true);
  const doc = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', 'agents.json'), 'utf8'));
  assert.strictEqual(doc.custom, 1);
  assert.strictEqual(doc.agents[0].note, '保留我');
  assert.strictEqual(doc.agents[0].extra, true);
  assert.deepStrictEqual(doc.agents[0].roles, []);
  assert.strictEqual(doc.agents[0].cli, null);
  assert.strictEqual(ar.migrateRosterConfig(root).changed, false);
}

// 2) 新增/改角色/删除成员：函数按配置动态返回，不崩、不写死人名
{
  const root = tmp('dynamic');
  writeAgents(root, { project: 'p', root: 'p', agents: [
    { name: '豆包', roles: ['proposer', 'builder'], cli: null, timeoutMs: 1000, permissions: {} },
    { name: 'Alpha', roles: ['reviewer', 'acceptor'], cli: 'traecli', timeoutMs: 2222, permissions: {} },
    { name: 'Beta', roles: ['reviewer', 'summarizer'], cli: null, timeoutMs: 3333, permissions: {} }
  ] });
  const r = ar.loadRoster(root);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(ar.cliAgents(r), ['Alpha']);
  assert.strictEqual(ar.firstWithRole(r, 'summarizer'), 'Beta');
  assert.strictEqual(ar.firstWithRole(r, 'acceptor'), 'Alpha');
  assert.strictEqual(ar.timeoutFor(r, 'Alpha'), 2222);
  assert.deepStrictEqual(router.getCliAgents(root), ['Alpha']);
  assert.strictEqual(router.getProposer(root), '豆包');
  const sp = pk.buildSpawnSpec('Alpha', 'FILE: x\nSTATUS: y\n正文', null, { projectRoot: root });
  assert.strictEqual(sp.ok, true, JSON.stringify(sp));
  assert.strictEqual(sp.cliName, 'traecli');
  assert.strictEqual(pk.buildSpawnSpec('Beta', 'x', null, { projectRoot: root }).error, 'no_cli_for_target');
  // 删除 Trae/dsh 后代码仍可运行（读取名册不再依赖旧名字）
  writeAgents(root, { project: 'p', agents: [{ name: '豆包', roles: ['proposer'], cli: null }, { name: 'Gamma', roles: ['reviewer'], cli: null }] });
  const r2 = ar.loadRoster(root);
  assert.strictEqual(r2.ok, true);
  assert.deepStrictEqual(ar.cliAgents(r2), []);
  assert.strictEqual(ar.firstWithRole(r2, 'summarizer'), null);
  assert.deepStrictEqual(router.getCliAgents(root), []);
}

// 3) 坏 JSON：不崩，回落最后有效快照
{
  const root = tmp('corrupt');
  writeAgents(root, { project: 'p', agents: [{ name: 'Good', roles: ['reviewer'], cli: null }] });
  assert.strictEqual(ar.loadRoster(root).ok, true);
  fs.writeFileSync(path.join(root, 'dialogue', 'agents.json'), '{broken json', 'utf8');
  let r;
  assert.doesNotThrow(() => { r = ar.loadRoster(root); });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.degraded, true);
  assert.strictEqual(r.source, 'last_good_snapshot');
  assert.ok(fs.readFileSync(path.join(root, 'dialogue', 'ASK.md'), 'utf8').includes('调度名册降级告警'), '坏 JSON 必须写 ASK 告警');
  assert.strictEqual(r.agents[0].name, 'Good');
  // 缺失配置：内置最小名册降级并写 ASK，不崩
  const miss = tmp('missing');
  fs.mkdirSync(path.join(miss, 'dialogue'), { recursive: true });
  const rm = ar.loadRoster(miss);
  assert.strictEqual(rm.degraded, true); assert.strictEqual(rm.source, 'builtin_fallback');
  assert.deepStrictEqual(ar.cliAgents(rm), [], '内置兜底名册不得带 CLI');
  assert.strictEqual(ar.getAgent(rm, 'Trae').cli, null);
  assert.strictEqual(ar.getAgent(rm, 'dsh').cli, null);
  assert.ok(fs.readFileSync(path.join(miss, 'dialogue', 'ASK.md'), 'utf8').includes('agents_missing'));
}

// 3b) 换施工方/换 CLI/换审批人只改配置：调度器、预算账本、超时均按名册动态生效
{
  const root = tmp('config-driven');
  writeAgents(root, { project: 'p', agents: [
    { name: 'NewBuilder', roles: ['proposer', 'builder'], cli: null, timeoutMs: 111 },
    { name: 'CliOne', roles: ['reviewer'], cli: 'traecli', timeoutMs: 222 },
    { name: 'ApproverZ', roles: ['summarizer', 'budget_approver'], cli: 'dsh', timeoutMs: 333 }
  ] });
  const r = ar.loadRoster(root);
  assert.strictEqual(r.ok, true);
  const rc = S.resolveConstructionAgent('阶段：待执行\n等谁：施工方(未知成员)', { projectRoot: root });
  assert.strictEqual(rc.ok, true); assert.strictEqual(rc.name, 'NewBuilder'); assert.strictEqual(rc.fallback_used, true);
  const rc2 = S.resolveConstructionAgent('阶段：待执行\n等谁：施工方(CliOne)', { projectRoot: root });
  assert.strictEqual(rc2.name, 'CliOne'); assert.strictEqual(rc2.fallback_used, false);
  assert.deepStrictEqual(router.getCliAgents(root), ['CliOne', 'ApproverZ']);
  assert.strictEqual(router.getProposer(root), 'NewBuilder');
  const outbox = path.join(root, 'dialogue', '125-x', 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  assert.deepStrictEqual(audit.defaultCliAgents(outbox), ['CliOne', 'ApproverZ']);
  assert.strictEqual(audit.budgetApproverFor(outbox), 'ApproverZ');
  const b = audit.initAutoBudget(outbox, { perAgent: 2 });
  assert.strictEqual(b.ok, true);
  const doc = JSON.parse(fs.readFileSync(path.join(outbox, 'budget.json'), 'utf8'));
  assert.deepStrictEqual(doc.grantedAgents.slice().sort(), ['ApproverZ', 'CliOne'], '预算账本不得回落旧默认名单');
  assert.deepStrictEqual(Object.keys(doc.approvedPerAgent).sort(), ['ApproverZ', 'CliOne']);
}

// 3c) 静态 grep 门：调度逻辑不再按人名判断角色（适配器键比较与注释除外）
{
  const files = ['scheduler-v16.js', 'audit.js', 'entry.js', 'router.js', 'worker.js', 'secretary.js', 'secretary-trigger.js', 'discussion.js', 'cosign-handoff.js', 'reject-recovery.js', 'review-roster.js'];
  const roleNameRe = /豆包|WorkBuddy|Trae|\bdsh\b/;
  const allowedCliAdapterLine = (ln) => /dsh-observations/.test(ln) || /(?:spec\.)?cliName?\s*===\s*'(?:dsh|traecli)'/.test(ln) || /\bcli\s*===\s*'(?:dsh|traecli)'/.test(ln);
  const hits = [];
  for (const f of files) {
    const lines = fs.readFileSync(path.join(__dirname, '..', 'relay', f), 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, '');
      if (!roleNameRe.test(code)) return;
      if (allowedCliAdapterLine(code)) return;
      hits.push(f + ':' + (i + 1) + ': ' + line.trim());
    });
  }
  assert.deepStrictEqual(hits, [], '调度逻辑残留按人名判断角色/默认名单:\n' + hits.join('\n'));
}

// 4) 未知 CLI adapter 不崩；cliAgents 忽略它并记录 issue
{
  const root = tmp('badcli');
  writeAgents(root, { project: 'p', agents: [{ name: 'X', roles: ['reviewer'], cli: 'unknown-cli' }] });
  const r = ar.loadRoster(root);
  assert.strictEqual(r.ok, false);
  assert.ok(r.issues.some((x) => x.type === 'unknown_cli_adapter'));
  assert.deepStrictEqual(ar.cliAgents(r), []);
}

// 5) 损坏配置下轮询宿主仍可运行并刷新心跳（不崩溃、不退进程）
{
  const root = tmp('heartbeat');
  writeAgents(root, { project: 'p', agents: [{ name: 'Good', roles: ['reviewer'], cli: null }] });
  const itemDir = path.join(root, 'dialogue', '125-调度根因修复');
  fs.mkdirSync(itemDir, { recursive: true });
  fs.writeFileSync(path.join(itemDir, 'STATUS.md'), '任务：125\n\n阶段：待会签\n等谁：评审方(Good)\n更新时间：2026-12-23 13:00\n', 'utf8');
  assert.strictEqual(ar.loadRoster(root).ok, true);
  fs.writeFileSync(path.join(root, 'dialogue', 'agents.json'), '{bad json', 'utf8');
  assert.doesNotThrow(() => ar.loadRoster(root));
  const w = watch.run(['--project', root, '--once', '--json', '--item', '125'], { now: Date.parse('2026-12-23T13:10:00+08:00'), env: { SA_SECRETARY_TRIGGER: '1' } });
  assert.strictEqual(w.exitCode, 0, JSON.stringify(w));
  assert.strictEqual(w.json.ok, true);
  assert.ok(fs.existsSync(watch.heartbeatPath(root)), '轮询宿主必须写心跳文件');
  const hb = JSON.parse(fs.readFileSync(watch.heartbeatPath(root), 'utf8'));
  assert.ok(hb.pid && hb.started_at && hb.last_beat_at && Number.isFinite(hb.interval_ms), JSON.stringify(hb));
  assert.deepStrictEqual(hb.active_items, ['125']);
  assert.ok(fs.readFileSync(path.join(root, 'dialogue', 'ASK.md'), 'utf8').includes('agents_corrupt'));
}

// 6) 真实配置已完成迁移且仍含四家；新政策：真实配置彻底停用 CLI
{
  const real = ar.loadRoster(path.join(__dirname, '..'), { noSnapshot: true });
  assert.strictEqual(real.ok, true);
  assert.deepStrictEqual(ar.cliAgents(real), [], '真实配置不得再含任何 CLI 目标');
  assert.strictEqual(ar.getAgent(real, 'Trae').cli, null, 'Trae 必须显式无 CLI');
  assert.strictEqual(ar.getAgent(real, 'dsh').cli, null, 'dsh 必须显式无 CLI');
  assert.ok(ar.firstWithRole(real, 'summarizer'));
  assert.ok(ar.firstWithRole(real, 'acceptor'));
  assert.ok(ar.firstWithRole(real, 'proposer'));
}

// 7) 旧配置缺 cli：迁移不得回填 Trae/dsh CLI；显式 null 必须保持
{
  const root = tmp('legacy-nocli');
  writeAgents(root, { project: 'p', agents: [{ name: 'Trae' }, { name: 'dsh' }, { name: '豆包', cli: null }] });
  const m = ar.migrateRosterConfig(root);
  assert.strictEqual(m.ok, true);
  assert.strictEqual(m.changed, true);
  const doc = JSON.parse(fs.readFileSync(path.join(root, 'dialogue', 'agents.json'), 'utf8'));
  for (const n of ['Trae', 'dsh', '豆包']) {
    const a = doc.agents.find((x) => x.name === n);
    assert.strictEqual(a.cli, null, n + ' 迁移后 cli 必须为 null');
  }
  const r = ar.loadRoster(root, { noSnapshot: true });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(ar.cliAgents(r), []);
  fs.rmSync(root, { recursive: true, force: true });
}

// 8) 坏 JSON + 含 CLI 的旧快照：降级返回前必须清空 cli，防 CLI 复活
{
  const root = tmp('old-snapshot-cli');
  writeAgents(root, { project: 'p', agents: [
    { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: 'traecli' },
    { name: 'dsh', roles: ['reviewer', 'summarizer'], cli: 'dsh' }
  ] });
  const first = ar.loadRoster(root);
  assert.strictEqual(first.ok, true);
  const snapPath = ar.snapshotPath(root);
  const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
  assert.ok(snap.agents.some((a) => a.cli === 'traecli') && snap.agents.some((a) => a.cli === 'dsh'), '前置：旧快照确实含 CLI');
  fs.writeFileSync(path.join(root, 'dialogue', 'agents.json'), '{broken json', 'utf8');
  const r = ar.loadRoster(root);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.degraded, true);
  assert.strictEqual(r.source, 'last_good_snapshot');
  assert.deepStrictEqual(ar.cliAgents(r), [], '降级快照不得恢复 CLI');
  for (const n of ['Trae', 'dsh']) {
    assert.strictEqual(ar.getAgent(r, n).cli, null, n + ' 降级后 cli 必须清空');
    assert.strictEqual(r.byName[n].cli, null);
  }
  fs.rmSync(root, { recursive: true, force: true });
}

// 9) 隔离沙箱：无 CLI 目标走 entry.runTask 只生成五行卡并停；异步探针与同步探针均 0 次
{
  (async () => {
    const root = tmp('entry-no-cli');
    writeAgents(root, { project: 'p', agents: [
      { name: 'WorkBuddy', roles: ['reviewer'], cli: null },
      { name: '豆包', roles: ['proposer', 'builder'], cli: null }
    ] });
    fs.mkdirSync(path.join(root, 'dialogue', '.scheduler'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dialogue', '.scheduler', 'relay-117.json'), JSON.stringify({ master: true, asyncDispatch: true }), 'utf8');
    const itemDir = path.join(root, 'dialogue', '150-测试');
    fs.mkdirSync(itemDir, { recursive: true });
    fs.writeFileSync(path.join(itemDir, 'STATUS.md'), '任务：150-测试\n\n阶段：待评审\n等谁：评审方(WorkBuddy)\n更新时间：2026-12-28 19:00\n', 'utf8');
    fs.writeFileSync(path.join(itemDir, '00-原话.md'), '# 00-原话\n\n## 第 1 轮 | 2026-12-28 19:00 | 用户\n\n```text\n测试原话\n```\n', 'utf8');
    fs.writeFileSync(path.join(root, 'dialogue', 'WAKE.md'), '2026-12-28 19:00:00 | 评审方(WorkBuddy) | 评审 | 第 150 条 | 待接 | 待评审 / 2026-12-28 19:00 | 测试\n', 'utf8');
    const sw = aiState.loadProjectSwitches(root, {});
    assert.strictEqual(sw.master, true);
    assert.strictEqual(sw.asyncDispatch, true);
    let spawnCalls = 0;
    let spawnWorkerCalls = 0;
    const r = await entry.runTask({
      projectRoot: root, item: '150', switches: sw,
      spawn: () => { spawnCalls++; return { pid: 99999 }; },
      spawnWorker: () => { spawnWorkerCalls++; return { pid: 99999 }; },
      now: Date.parse('2026-12-28T19:01:00+08:00')
    });
    assert.strictEqual(r.reason, 'card_generated_stop', JSON.stringify({ reason: r.reason, results: r.results, async: r.async }));
    assert.strictEqual(r.calls, 0);
    assert.strictEqual(r.results.length, 0);
    assert.strictEqual(r.cards.length, 1, '无 CLI 目标应出一张五行复制卡');
    assert.ok(fs.existsSync(r.cards[0].file), '卡片文件应落盘');
    assert.strictEqual(spawnCalls, 0, '同步 spawn 探针必须为 0');
    assert.strictEqual(spawnWorkerCalls, 0, '异步 spawnWorker 探针必须为 0');
    fs.rmSync(root, { recursive: true, force: true });
  })().then(() => {
    console.log('PASS test_agent_roster: 全部通过');
  }).catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
  });
}