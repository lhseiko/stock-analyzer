'use strict';
// 第147条 S3：汇总方解析修补专项测试（T1–T12）
// 仅 Node 内置模块 + 隔离临时目录；不写真实 dialogue/，不启动真实 CLI/服务，不调用业务模型。
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const S = require('../relay/scheduler-v16');
const ar = require('../relay/agent-roster');
const wk = require('../relay/worker');

const roots = [];
function tmp(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 't147-' + (tag || 'x') + '-')); roots.push(d); return d; }
function sha256File(f) { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); }
function realRosterArrays() {
  const roster = ar.loadRoster(ROOT, { noSnapshot: true, noAlert: true });
  return {
    roster,
    allowedSummarizers: ar.membersWithRole(roster, 'summarizer'),
    forbiddenSummarizers: ar.membersWithRole(roster, 'proposer').concat(ar.membersWithRole(roster, 'builder'))
  };
}
function baseStatus(extra) {
  return '任务：147-汇总方解析修补\n阶段：待评审\n等谁：评审方(Trae)\n参与方：提案方=豆包；评审方=WorkBuddy,Trae,dsh；施工方=豆包；验收方=Trae\n' + (extra || '') + '\n更新时间：2026-12-28 14:32\n';
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('T1 STATUS 显式 汇总方=Muse，participants 为评审方，allowed 含 Muse', () => {
  const { allowedSummarizers, forbiddenSummarizers } = realRosterArrays();
  const r = S.resolveSummarizer({
    statusText: baseStatus('汇总方=Muse\n'),
    card11Text: '', config: { fixedSummarizer: 'dsh' },
    participants: ['WorkBuddy', 'Trae', 'dsh'], lastReviewer: 'WorkBuddy',
    allowedSummarizers, forbiddenSummarizers, projectRoot: tmp('t1')
  });
  assert.deepStrictEqual(r, { ok: true, name: 'Muse', source: 'explicit' });
});

test('T2 card11Text 显式 汇总方=Muse（覆盖 STATUS 与 11 两个来源）', () => {
  const { allowedSummarizers, forbiddenSummarizers } = realRosterArrays();
  const r = S.resolveSummarizer({
    statusText: baseStatus(''), card11Text: '角色清单：提案方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=Muse；施工方=豆包；验收方=Trae',
    config: { fixedSummarizer: 'dsh' }, participants: ['WorkBuddy', 'Trae', 'dsh'], lastReviewer: 'Trae',
    allowedSummarizers, forbiddenSummarizers, projectRoot: tmp('t2')
  });
  assert.deepStrictEqual(r, { ok: true, name: 'Muse', source: 'explicit' });
});

test('T3 显式未知名字或 allowed 不含该名 → not_member', () => {
  const { allowedSummarizers, forbiddenSummarizers } = realRosterArrays();
  const unknown = S.resolveSummarizer({
    statusText: baseStatus('汇总方=不存在的人\n'), card11Text: '', config: {},
    participants: ['WorkBuddy', 'Trae', 'dsh'], lastReviewer: 'WorkBuddy',
    allowedSummarizers, forbiddenSummarizers, projectRoot: tmp('t3a')
  });
  assert.strictEqual(unknown.ok, false);
  assert.strictEqual(unknown.reason, 'not_member');
  const notAllowed = S.resolveSummarizer({
    statusText: baseStatus('汇总方=Muse\n'), card11Text: '', config: {},
    participants: ['WorkBuddy', 'Trae', 'dsh'], lastReviewer: 'WorkBuddy',
    allowedSummarizers: ['dsh'], forbiddenSummarizers, projectRoot: tmp('t3b')
  });
  assert.strictEqual(notAllowed.ok, false);
  assert.strictEqual(notAllowed.reason, 'not_member');
});

test('T4 participants 为空：显式 Muse/allowed 含 Muse 通过；显式未知名 not_member', () => {
  const { allowedSummarizers, forbiddenSummarizers } = realRosterArrays();
  const ok = S.resolveSummarizer({
    statusText: baseStatus('汇总方=Muse\n'), card11Text: '', config: {},
    participants: [], lastReviewer: 'WorkBuddy',
    allowedSummarizers, forbiddenSummarizers, projectRoot: tmp('t4a')
  });
  assert.deepStrictEqual(ok, { ok: true, name: 'Muse', source: 'explicit' });
  const bad = S.resolveSummarizer({
    statusText: baseStatus('汇总方=不存在的人\n'), card11Text: '', config: {},
    participants: [], lastReviewer: 'WorkBuddy',
    allowedSummarizers, forbiddenSummarizers, projectRoot: tmp('t4b')
  });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.reason, 'not_member');
  // 代码注释说明旧行为收紧（T4）
  const src = fs.readFileSync(path.join(ROOT, 'relay', 'scheduler-v16.js'), 'utf8');
  assert.ok(src.includes('T4') && /participants 为空/.test(src), '缺少 participants 为空收紧口径注释');
});

test('T5 显式提案方/施工方与字段写法全部 role_mutex_forbidden', () => {
  const { allowedSummarizers } = realRosterArrays();
  const cases = [
    ['= 半角等号', '提案方=豆包'],
    ['半角冒号', '提案方:豆包'],
    ['全角冒号', '提案方：豆包'],
    ['半角括号', '提案方(豆包)'],
    ['全角括号', '提案方（豆包）'],
    ['行首列表符', '- 施工方=豆包（暂代）'],
    ['施工方分号截断', '施工方：豆包；评审方=WorkBuddy,Trae,dsh'],
    ['行首编号列表', '1. 施工方（豆包）']
  ];
  for (const [label, field] of cases) {
    const r = S.resolveSummarizer({
      statusText: baseStatus('汇总方=豆包\n' + field + '\n'), card11Text: '', config: {},
      participants: ['WorkBuddy', 'Trae', 'dsh'], lastReviewer: 'Trae',
      allowedSummarizers: allowedSummarizers.concat(['豆包']), forbiddenSummarizers: [],
      projectRoot: tmp('t5')
    });
    assert.strictEqual(r.ok, false, label + ' 应拒绝');
    assert.strictEqual(r.reason, 'role_mutex_forbidden', label + ' 原因应为 role_mutex_forbidden，实际 ' + r.reason);
  }
  const byRoster = S.resolveSummarizer({
    statusText: baseStatus('汇总方=豆包\n'), card11Text: '', config: {},
    participants: ['WorkBuddy', 'Trae', 'dsh'], lastReviewer: 'Trae',
    allowedSummarizers: allowedSummarizers.concat(['豆包']), forbiddenSummarizers: ['豆包'],
    projectRoot: tmp('t5roster')
  });
  assert.strictEqual(byRoster.ok, false);
  assert.strictEqual(byRoster.reason, 'role_mutex_forbidden');
  const inCard11 = S.resolveSummarizer({
    statusText: baseStatus(''), card11Text: '## 拍板\n- 施工方=豆包（暂代）\n- 汇总方=豆包\n', config: {},
    participants: ['WorkBuddy', 'Trae', 'dsh'], lastReviewer: 'Trae',
    allowedSummarizers: allowedSummarizers.concat(['豆包']), forbiddenSummarizers: [],
    projectRoot: tmp('t5c11')
  });
  assert.strictEqual(inCard11.ok, false);
  assert.strictEqual(inCard11.reason, 'role_mutex_forbidden');
});

test('T6 名册成员同时有 summarizer+builder，被显式写为汇总方 → role_mutex_forbidden', () => {
  const root = tmp('t6');
  fs.mkdirSync(path.join(root, 'dialogue'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dialogue', 'agents.json'), JSON.stringify({
    agents: [
      { name: '双角色', roles: ['summarizer', 'builder'], cli: null },
      { name: 'Muse', roles: ['summarizer'], cli: null }
    ]
  }, null, 2), 'utf8');
  const roster = ar.loadRoster(root, { noSnapshot: true, noAlert: true });
  const allowedSummarizers = ar.membersWithRole(roster, 'summarizer');
  const forbiddenSummarizers = ar.membersWithRole(roster, 'proposer').concat(ar.membersWithRole(roster, 'builder'));
  assert.ok(allowedSummarizers.includes('双角色'));
  assert.ok(forbiddenSummarizers.includes('双角色'));
  const r = S.resolveSummarizer({
    statusText: '任务：147\n汇总方=双角色\n提案方=作者\n施工方=作者\n', card11Text: '', config: {},
    participants: ['Muse'], lastReviewer: 'Muse',
    allowedSummarizers, forbiddenSummarizers, projectRoot: root
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'role_mutex_forbidden');
});

test('T7 STATUS 同时 汇总方=Muse 与 汇总方=dsh → multiple_explicit', () => {
  const { allowedSummarizers, forbiddenSummarizers } = realRosterArrays();
  const r = S.resolveSummarizer({
    statusText: baseStatus('汇总方=Muse\n汇总方=dsh\n'), card11Text: '', config: {},
    participants: ['WorkBuddy', 'Trae', 'dsh'], lastReviewer: 'Trae',
    allowedSummarizers, forbiddenSummarizers, projectRoot: tmp('t7')
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'multiple_explicit');
});

test('T8 不写显式，固定方仍为 dsh，firstWithRole 为 dsh', () => {
  const { roster, allowedSummarizers, forbiddenSummarizers } = realRosterArrays();
  assert.strictEqual(ar.firstWithRole(roster, 'summarizer'), 'dsh');
  const r = S.resolveSummarizer({
    statusText: baseStatus(''), card11Text: '', config: { fixedSummarizer: ar.firstWithRole(roster, 'summarizer') },
    participants: ['WorkBuddy', 'Trae', 'dsh'], lastReviewer: 'Trae',
    allowedSummarizers, forbiddenSummarizers, projectRoot: tmp('t8')
  });
  assert.deepStrictEqual(r, { ok: true, name: 'dsh', source: 'fixed' });
});

test('T9 无显式、sole_participant、participants=dsh、lastReviewer=dsh → lastReviewer_forbidden', () => {
  const { allowedSummarizers, forbiddenSummarizers } = realRosterArrays();
  const r = S.resolveSummarizer({
    statusText: '', card11Text: '', config: { summarizerRule: 'sole_participant' },
    participants: ['dsh'], lastReviewer: 'dsh',
    allowedSummarizers, forbiddenSummarizers, projectRoot: tmp('t9')
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'lastReviewer_forbidden');
});

test('T10 显式名在 participants 中但名册未给 summarizer 角色 → 旧行为放行', () => {
  const { allowedSummarizers, forbiddenSummarizers } = realRosterArrays();
  const r = S.resolveSummarizer({
    statusText: baseStatus('汇总方=Trae\n提案方=豆包\n施工方=豆包\n'), card11Text: '', config: {},
    participants: ['WorkBuddy', 'Trae', 'dsh'], lastReviewer: 'WorkBuddy',
    allowedSummarizers: ['dsh', 'Muse'], forbiddenSummarizers, projectRoot: tmp('t10')
  });
  assert.deepStrictEqual(r, { ok: true, name: 'Trae', source: 'explicit' });
});

test('T11 隔离夹具调用真实 worker.buildAsyncJob；静态断言 router/worker 两处都传两个数组', () => {
  const root = tmp('t11');
  const dialogue = path.join(root, 'dialogue');
  const item = path.join(dialogue, '147-汇总方解析修补');
  const outbox = path.join(item, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(dialogue, 'agents.json'), JSON.stringify({
    agents: [
      { name: '豆包', roles: ['proposer', 'builder'], cli: null },
      { name: 'WorkBuddy', roles: ['reviewer'], cli: null },
      { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: 'traecli' },
      { name: 'dsh', roles: ['reviewer', 'summarizer', 'budget_approver'], cli: 'dsh' },
      { name: 'Muse', roles: ['summarizer'], cli: null }
    ]
  }, null, 2), 'utf8');
  const original = '# 00-原话（隔离夹具）\n\n## 第 1 轮\n\n```text\n先做个小修补，让 Muse 能汇总\n```\n\n锚点：首10字=先做个小修补，让 M / 末10字=让 Muse 能汇总 / 总字数=17\n';
  const originalFile = path.join(item, '00-原话.md');
  fs.writeFileSync(originalFile, original, 'utf8');
  const statusFile = path.join(item, 'STATUS.md');
  fs.writeFileSync(statusFile, '任务：147-汇总方解析修补\n阶段：待评审\n等谁：评审方(WorkBuddy,Trae,dsh)\n参与方：提案方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=Muse；施工方=豆包；验收方=Trae\n上一动作：评审中\n更新时间：2026-12-28 14:32\n', 'utf8');
  const wakeFile = path.join(dialogue, 'WAKE.md');
  fs.writeFileSync(wakeFile, '', 'utf8');
  const ctx = {
    cwd: root, projectRoot: root, itemDir: item, itemNo: '147', item: '第 147 条',
    agent: 'Trae', role: '评审方', reason: '评审',
    phase: '待评审', waiting: '评审方(WorkBuddy,Trae,dsh)',
    isLastReviewer: true, remainingReviewers: [], lastIsProposer: false,
    participants: ['WorkBuddy', 'Trae', 'dsh'],
    actionType: 'review_submit', statusFile, wakeFile, originalFile,
    dialogueRel: 'dialogue/147-汇总方解析修补',
    files: ['dialogue/147-汇总方解析修补/STATUS.md']
  };
  const prep = wk.buildAsyncJob(ctx, {});
  assert.strictEqual(prep.exp.ok, true, JSON.stringify(prep.exp));
  assert.strictEqual(prep.exp.phase, '待汇总');
  assert.strictEqual(prep.exp.waiting, '汇总方(Muse)');
  assert.strictEqual(prep.expectedStatus, '待汇总 / 汇总方(Muse)');
  assert.ok(!String(prep.spec && prep.spec.input || '').includes('not_member'));

  for (const rel of ['relay/router.js', 'relay/worker.js']) {
    const p = path.join(ROOT, rel);
    const text = fs.readFileSync(p, 'utf8');
    const callIdx = text.indexOf('S.resolveSummarizer({');
    assert.ok(callIdx >= 0, rel + ' 缺少 resolveSummarizer 调用');
    const slice = text.slice(callIdx, callIdx + 900);
    assert.ok(/\ballowedSummarizers\b/.test(slice), rel + ' 调用未传 allowedSummarizers');
    assert.ok(/\bforbiddenSummarizers\b/.test(slice), rel + ' 调用未传 forbiddenSummarizers');
    assert.ok(text.includes("ar.membersWithRole(roster, 'summarizer')"), rel + ' 未从 roster 计算 summarizer 名单');
    assert.ok(text.includes("ar.membersWithRole(roster, 'proposer')"), rel + ' 未从 roster 计算 proposer 名单');
    assert.ok(text.includes("ar.membersWithRole(roster, 'builder')"), rel + ' 未从 roster 计算 builder 名单');
  }
});

test('T12 回归四个既有脚本；记录 dialogue/agents.json sha256 未变', () => {
  const agentsPath = path.join(ROOT, 'dialogue', 'agents.json');
  const before = sha256File(agentsPath);
  assert.strictEqual(before, '958b0bf3d31a549e58c8a4ecad83b088a83b74419e38d1ba5d31d696041c62b4', 'agents.json 基线哈希变化');
  const scripts = [
    'scripts/test_scheduler_v16.js',
    'scripts/test_scheduler_v16_matrix.js',
    'scripts/test_relay.js',
    'scripts/test_worker.js'
  ];
  for (const script of scripts) {
    const r = spawnSync(process.execPath, [script], { cwd: ROOT, encoding: 'utf8', timeout: 180000 });
    const out = (r.stdout || '') + (r.stderr || '');
    assert.strictEqual(r.status, 0, script + ' 退出码 ' + r.status + '\n' + out.slice(-2000));
    console.log('T12 回归 ' + script + ' → exit 0 · ' + out.trim().split(/\r?\n/).slice(-1)[0]);
  }
  assert.strictEqual(sha256File(agentsPath), before, '回归后 agents.json 哈希变化');
  console.log('T12 dialogue/agents.json sha256=' + before);
});

(async () => {
  let pass = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log('PASS ' + t.name);
      pass++;
    } catch (e) {
      console.error('FAIL ' + t.name + '\n' + (e && e.stack || e));
      process.exitCode = 1;
    }
  }
  console.log('test_147_summarizer_resolve: ' + pass + '/' + tests.length + ' passed');
  for (const d of roots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
})();