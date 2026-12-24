#!/usr/bin/env node
// @test-scope: local
'use strict';

/**
 * 第 97 条 · WAKE 调度器守卫（P0.5 + P1 核心，零网络、全夹具/临时目录）
 * 覆盖 07 §六 A1–A12 核心反例；不写真 WAKE、不写真实 scheduler/state|logs|outbox、不调任何真实 AI CLI。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const STORE_PATH = path.join(ROOT, 'scheduler', 'wake-store.js');
const SCHED_PATH = path.join(ROOT, 'scheduler', 'wake_scheduler.js');
const ADAPTER_PATH = path.join(ROOT, 'scheduler', 'cli-adapters', 'index.js');
const DOUBAO_ADAPTER_PATH = path.join(ROOT, 'scheduler', 'cli-adapters', 'doubao.js');

const storeLib = require(STORE_PATH);
const schedLib = require(SCHED_PATH);
const adapterLib = require(ADAPTER_PATH);
const doubaoLib = require(DOUBAO_ADAPTER_PATH);

const {
  WakeStore,
  splitLinesPreserve,
  splitColumnsRaw,
  parseTextLines,
  formatBeijing,
  parseBeijing,
  beijingDay,
  acquireSchedulerLock,
} = storeLib;
const { runOnce, buildReport, formatReport, checkWatchdog } = schedLib;
const { createFakeAdapter, createWhitelistedCliAdapter, createDoubaoAdapter, minimalEnv } = adapterLib;

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-scheduler-guard-'));
let caseSeq = 0;

function makeCase(label) {
  caseSeq += 1;
  const safe = String(label).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 30);
  const dir = path.join(TMP_ROOT, `${String(caseSeq).padStart(2, '0')}-${safe}`);
  fs.mkdirSync(dir, { recursive: true });
  return {
    dir,
    wakePath: path.join(dir, 'WAKE.md'),
    stopPath: path.join(dir, 'WAKE.STOP'),
    statePath: path.join(dir, 'state.json'),
    logsDir: path.join(dir, 'logs'),
    outboxDir: path.join(dir, 'outbox'),
    schedulerLockPath: path.join(dir, 'scheduler.lock'),
  };
}

function writeWake(c, text) {
  fs.writeFileSync(c.wakePath, text, 'utf8');
}

function readWake(c) {
  return fs.readFileSync(c.wakePath, 'utf8');
}

function shaFile(p) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function shaBuf(buf) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function mkLine(opts = {}) {
  const time = opts.time || '2026-12-19 18:30:00';
  const target = opts.target || '施工方(豆包)';
  const reason = opts.reason || '施工';
  const task = opts.task || '第 97 条';
  const status = opts.status || '待接';
  const basis = opts.basis || '2026-12-19 18:26 / 待执行';
  const note = opts.note === undefined ? '备注-示例' : opts.note;
  return `${time} | ${target} | ${reason} | ${task} | ${status} | ${basis} | ${note}`;
}

function baseConfig(over = {}) {
  const agents = {
    豆包: { adapter: null },
    Trae: { adapter: null },
    WorkBuddy: { adapter: null },
    dsh: { adapter: null },
    ...(over.agents || {}),
  };
  return {
    enabledAfter: '2026-12-19 18:00:00',
    WAKE_DISPATCH_TIMEOUT_MIN: 10,
    WAKE_CLAIM_TTL_MIN: 30,
    perAgentDailyLimit: 30,
    globalDailyLimit: 80,
    consecutiveFailureLimit: 5,
    ...over,
    agents,
  };
}

function fixedNow(str = '2026-12-19 18:45:00') {
  const d = parseBeijing(str);
  assert(d, `固定时间解析失败: ${str}`);
  return () => new Date(d.getTime());
}

function runOpts(c, over = {}) {
  return {
    projectRoot: ROOT,
    wakePath: c.wakePath,
    stopPath: c.stopPath,
    statePath: c.statePath,
    logsDir: c.logsDir,
    outboxDir: c.outboxDir,
    schedulerLockPath: c.schedulerLockPath,
    config: baseConfig(over.config || {}),
    now: over.now || fixedNow(),
    adapterRegistry: over.adapterRegistry || {},
    sleep: async () => {},
    wakeHooks: over.wakeHooks,
    isPidAlive: over.isPidAlive,
    logEnabled: over.logEnabled,
    keepDryRunTemp: over.keepDryRunTemp,
  };
}

function readLines(c) {
  return parseTextLines(readWake(c), ['豆包', 'Trae', 'WorkBuddy', 'dsh']);
}

function listOutbox(c) {
  if (!fs.existsSync(c.outboxDir)) return [];
  return fs.readdirSync(c.outboxDir).sort();
}

function readOutbox(c, prefix) {
  const files = listOutbox(c).filter((f) => f.startsWith(prefix));
  assert(files.length > 0, `未找到 outbox 前缀 ${prefix}，当前：${listOutbox(c).join(',')}`);
  return files.map((f) => ({ name: f, content: fs.readFileSync(path.join(c.outboxDir, f), 'utf8') }));
}

function readLogs(c) {
  if (!fs.existsSync(c.logsDir)) return '';
  return fs.readdirSync(c.logsDir).sort().map((f) => fs.readFileSync(path.join(c.logsDir, f), 'utf8')).join('');
}

function mutateWakeStatus(wakePath, lineNo, newStatus) {
  const text = fs.readFileSync(wakePath, 'utf8');
  const lines = splitLinesPreserve(text);
  const entry = lines[lineNo - 1];
  assert(entry, `行 ${lineNo} 不存在`);
  const cols = splitColumnsRaw(entry.raw);
  assert.strictEqual(cols.length, 7, 'mutateWakeStatus 仅支持 7 列夹具');
  cols[4] = ` ${newStatus} `;
  lines[lineNo - 1] = { raw: cols.join('|'), eol: entry.eol };
  fs.writeFileSync(wakePath, lines.map((l) => l.raw + l.eol).join(''), 'utf8');
}

function readState(c) {
  return JSON.parse(fs.readFileSync(c.statePath, 'utf8'));
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ============================================================
// A2 解析/字节保真/目标分类/只读报告
// ============================================================
test('A2 解析保真：\\| 转义、非7列、旧6列、混合换行、空格/尾部空行保留', async () => {
  const c = makeCase('parse');
  const rows = [
    mkLine({ time: '2026-12-19 18:28:00', note: '原话：a\\|b 与 c\\|d 转义' }),
    mkLine({ time: '2026-12-19 18:29:00', target: '评审方(WorkBuddy,Trae)', reason: '评审', task: '第 98 条', status: '待接' }),
    mkLine({ time: '2026-12-19 18:30:00', target: '评审方', reason: '评审', task: '第 98 条', status: '待接' }),
    mkLine({ time: '2026-12-19 18:31:00', target: '路人甲', reason: '施工', task: '第 98 条', status: '待接' }),
    mkLine({ time: '2026-12-19 18:32:00', target: '用户', reason: '拍板', task: '第 98 条', status: '待用户' }),
    mkLine({ time: '2026-12-19 18:33:00', target: '豆包', reason: '评审', task: '第 98 条', status: '已完成（历史自由文本）' }),
    'plain text not a table row',
    '2026-12-19 18:34:00 | 施工方(豆包) | 施工 | 第 98 条 | 待接 | 待执行 / 等施工',
    '2026-12-19 18:35:00 | 施工方(豆包) | 施工 | 第 98 条 | 待接 | 2026-12-19 18:26 / 待执行 | 多一列 | x',
  ];
  const text = `${rows[0]}\r\n${rows[1]}\n${rows[2]}\r\n${rows[3]}\n${rows[4]}\r\n${rows[5]}\n${rows[6]}\r\n${rows[7]}\n${rows[8]}\r\n\r\n`;
  writeWake(c, text);
  const lines = parseTextLines(text, ['豆包', 'Trae', 'WorkBuddy', 'dsh']);
  assert.strictEqual(lines.length, 10);
  assert.strictEqual(lines[0].valid7, true);
  assert.strictEqual(lines[0].colsRaw.length, 7, '转义 \\| 不得切列');
  assert.strictEqual(lines[0].targetClass.kind, 'role-name');
  assert.strictEqual(lines[0].targetClass.name, '豆包');
  assert.strictEqual(lines[0].targetClass.role, '施工方');
  assert.strictEqual(lines[1].targetClass.kind, 'invalid');
  assert.strictEqual(lines[1].targetClass.why, 'multi-name-set');
  assert.strictEqual(lines[2].targetClass.why, 'bare-role');
  assert.strictEqual(lines[3].targetClass.why, 'unknown-name');
  assert.strictEqual(lines[4].targetClass.kind, 'user');
  assert.strictEqual(lines[4].status, '待用户');
  assert.strictEqual(lines[5].status, '已完成（历史自由文本）');
  assert.strictEqual(lines[6].valid7, false);
  assert.strictEqual(lines[6].colCount, 1);
  assert.strictEqual(lines[7].valid7, false);
  assert.strictEqual(lines[7].colCount, 6);
  assert.strictEqual(lines[8].valid7, false);
  assert.strictEqual(lines[8].colCount, 8);
  assert.strictEqual(lines[9].blank, true);
  assert.strictEqual(lines[0].eol, '\r\n');
  assert.strictEqual(lines[1].eol, '\n');

  // 只读报告不改文件、不建 state/logs/outbox
  const before = shaFile(c.wakePath);
  const rep = buildReport({ wakePath: c.wakePath, config: baseConfig({}), now: fixedNow() });
  assert.strictEqual(rep.readOnly, true);
  assert.strictEqual(rep.sha256, before);
  assert.strictEqual(rep.totals.sevenCol, 6);
  assert.strictEqual(rep.totals.non7Col, 3);
  assert.strictEqual(rep.totals.oldSixCol, 1);
  assert.strictEqual(rep.pending.exactPending, 4);
  assert.strictEqual(rep.invalidTargets.count, 3);
  const reportText = formatReport(rep);
  assert(reportText.includes('只读报告'));
  assert(reportText.includes('未修改 WAKE'));
  assert.strictEqual(shaFile(c.wakePath), before, '--report 后 WAKE 字节必须不变');
  assert.strictEqual(fs.existsSync(c.statePath), false, '--report 不得写 state');
  assert.strictEqual(fs.existsSync(c.logsDir), false, '--report 不得写 logs');
  assert.strictEqual(fs.existsSync(c.outboxDir), false, '--report 不得写 outbox');
});

test('A2/A3 字节级写回：只改目标行字段5、未触行字节/eol一致、tmp失败保旧档并下轮重试', async () => {
  const c = makeCase('bytes');
  const linesText = [
    mkLine({ time: '2026-12-19 18:20:00', target: 'Trae', task: '第 90 条', reason: '验收', status: '已接', note: '旧行1' }),
    mkLine({ time: '2026-12-19 18:21:00', target: '施工方(豆包)', task: '第 97 条', status: '待接', note: '目标行 a\\|b' }),
    'plain line',
    '2026-12-19 18:22:00 | 验收方(Trae) | 验收 | 第 91 条 | 待接 | 旧6列',
    mkLine({ time: '2026-12-19 18:23:00', target: '豆包', task: '第 92 条', reason: '评审', status: '待用户', note: '末行' }),
  ].join('\r\n') + '\n\n';
  writeWake(c, linesText);
  const beforeBuf = fs.readFileSync(c.wakePath);
  const beforeLines = parseTextLines(linesText, ['豆包', 'Trae', 'WorkBuddy', 'dsh']);
  const now = parseBeijing('2026-12-19 18:40:00');
  let failOnce = true;
  const store = new WakeStore({
    wakePath: c.wakePath,
    now: () => new Date(now.getTime()),
    sleep: async () => {},
    hooks: { beforeRename: () => { if (failOnce) { failOnce = false; throw new Error('disk-full-sim'); } } },
  });
  await assert.rejects(
    store.claimLine({ lineNo: 2, expectRaw: beforeLines[1].raw, owner: 'wake-scheduler', now: now }),
    (e) => e && e.code === 'RENAME_FAILED'
  );
  assert.strictEqual(shaFile(c.wakePath), require('crypto').createHash('sha256').update(beforeBuf).digest('hex'), 'rename 失败后旧档必须逐字节保留');
  const leftovers = fs.readdirSync(c.dir).filter((f) => f.includes('.tmp-'));
  assert.deepStrictEqual(leftovers, [], '失败后不得残留 tmp 文件');

  const claim = await store.claimLine({ lineNo: 2, expectRaw: beforeLines[1].raw, owner: 'wake-scheduler', now: now });
  assert.strictEqual(claim.confirmed, true);
  const afterText = readWake(c);
  const afterLines = parseTextLines(afterText, ['豆包', 'Trae', 'WorkBuddy', 'dsh']);
  assert.strictEqual(afterLines.length, beforeLines.length);
  for (let i = 0; i < beforeLines.length; i++) {
    if (i === 1) {
      assert.strictEqual(afterLines[i].status, '派发中 wake-scheduler 2026-12-19 18:40:00');
      assert.strictEqual(afterLines[i].colsRaw[6], beforeLines[i].colsRaw[6], '字段7备注字节不变');
      assert.strictEqual(afterLines[i].eol, beforeLines[i].eol);
    } else {
      assert.strictEqual(afterLines[i].raw, beforeLines[i].raw, `未触行 ${i + 1} 内容字节必须一致`);
      assert.strictEqual(afterLines[i].eol, beforeLines[i].eol, `未触行 ${i + 1} 换行符必须一致`);
    }
  }
  assert(afterText.includes('\r\nplain line\r\n'), '混合 eol 保留');
  assert(afterText.endsWith('\n\n'), '尾部空行保留');
  assert.strictEqual(fs.existsSync(path.join(c.dir, 'WAKE.lock')), false, '写后释放 WAKE.lock');

  // 6 列旧行拒绝改写
  await assert.rejects(
    store.claimLine({ lineNo: 4, expectRaw: beforeLines[3].raw, owner: 'wake-scheduler', now: now }),
    (e) => e && e.code === 'NOT_SEVEN_COLS'
  );
  // 冲突保护：别处改行后旧 expectRaw 不得覆盖
  const curSnap = readLines(c)[2]; // plain line? 取第 5 行 valid7
  const line5 = readLines(c)[4];
  mutateWakeStatus(c.wakePath, 5, '已接');
  const h5 = shaFile(c.wakePath);
  await assert.rejects(
    store.claimLine({ lineNo: 5, expectRaw: line5.raw, owner: 'wake-scheduler', now: now }),
    (e) => e && (e.code === 'LINE_CHANGED' || e.code === 'STATUS_CHANGED')
  );
  assert.strictEqual(shaFile(c.wakePath), h5, '状态已变不得覆盖');
  assert.strictEqual(curSnap.valid7, false);
});

test('A2/A6 目标跳过/enabledAfter 水位/非法目标 outbox/报告统计', async () => {
  const c = makeCase('targets');
  const fixture = [
    mkLine({ time: '2026-12-18 10:00:00', target: '施工方(豆包)', task: '第 10 条', reason: '施工', status: '待接', note: '旧 >24h 待接' }),
    mkLine({ time: '2026-12-19 17:50:00', target: '施工方(豆包)', task: '第 11 条', reason: '施工', status: '待接', note: '早于 enabledAfter' }),
    mkLine({ time: '2026-12-19 18:10:00', target: '评审方(WorkBuddy,Trae)', reason: '评审', task: '第 12 条', status: '待接', note: '集合' }),
    mkLine({ time: '2026-12-19 18:11:00', target: '评审方', reason: '评审', task: '第 12 条', status: '待接', note: '裸角色' }),
    mkLine({ time: '2026-12-19 18:12:00', target: '未知人', reason: '施工', task: '第 12 条', status: '待接', note: '未知' }),
    mkLine({ time: '2026-12-19 18:13:00', target: '用户', reason: '拍板', task: '第 12 条', status: '待接', note: '用户行' }),
    mkLine({ time: '2026-12-19 18:14:00', target: 'Trae', reason: '评审', task: '第 13 条', status: '待接', note: '合法目标' }),
    mkLine({ time: '2026-12-19 18:15:00', target: '豆包', reason: '施工', task: '第 14 条', status: '待接', note: '第二个合法' }),
    'bad 6 col | a | b | c | d | e',
  ].join('\n') + '\n';
  writeWake(c, fixture);
  const rep = buildReport({ wakePath: c.wakePath, config: baseConfig({}), now: fixedNow('2026-12-19 18:45:00') });
  assert.strictEqual(rep.pending.exactPending, 8);
  assert.strictEqual(rep.pending.over24h, 1);
  assert.strictEqual(rep.pending.under24h, 7);
  assert.strictEqual(rep.pending.userPending, 1);
  assert.strictEqual(rep.invalidTargets.count, 3);
  assert.strictEqual(rep.totals.non7Col, 1);
  assert(rep.config.enabledAfterText.includes('2026-12-19 18:00:00'));

  const calls = [];
  const fake = createFakeAdapter({ name: 'fake', handler: async (ctx) => { calls.push(ctx.target); return { ok: true, exitCode: 0 }; } });
  const res = await runOnce(runOpts(c, {
    config: { agents: { Trae: { adapter: 'fake' }, 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(res.status, 'awaiting_receipt');
  const lines = readLines(c);
  assert.strictEqual(lines[0].status, '待接', '旧 >24h 行不因 enabledAfter 后启用被派发/改写');
  assert.strictEqual(lines[1].status, '待接', '早于 enabledAfter 行不动');
  assert.strictEqual(lines[2].status, '待接');
  assert.strictEqual(lines[3].status, '待接');
  assert.strictEqual(lines[4].status, '待接');
  assert.strictEqual(lines[5].status, '待接', '目标=用户只提示不派、不改行');
  assert.strictEqual(lines[6].target, 'Trae');
  assert(lines[6].status.startsWith('派发中 wake-scheduler '), '只认领第一个合法且水内的行');
  assert.strictEqual(lines[7].status, '待接', '全局并发1：第二个合法行留待后续轮次');
  assert.deepStrictEqual(calls, ['Trae']);
  const notices = readOutbox(c, 'needs-user-invalid-targets');
  assert(notices[0].content.includes('评审方(WorkBuddy,Trae)'));
  assert(notices[0].content.includes('multi-name-set'));
  const state = readState(c);
  assert.strictEqual(state.global.attempts, 1);
  assert.strictEqual(state.agents.Trae.attempts, 1);
  assert.strictEqual(state.agents.豆包, undefined, '未触豆包');
});

test('A6 enabledAfter=null 不派发；只读报告不写运行期文件', async () => {
  const c = makeCase('disabled');
  writeWake(c, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包' })}\n`);
  let calls = 0;
  const fake = createFakeAdapter({ name: 'fake', handler: async () => { calls += 1; return { ok: true, exitCode: 0 }; } });
  const res = await runOnce(runOpts(c, {
    config: { enabledAfter: null, agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(res.status, 'disabled');
  assert.strictEqual(calls, 0);
  assert.strictEqual(readLines(c)[0].status, '待接');
  assert.strictEqual(readState(c).global.attempts, 0);

  const c2 = makeCase('report-only-fresh');
  writeWake(c2, `${mkLine({ target: '豆包' })}\n`);
  const h = shaFile(c2.wakePath);
  buildReport({ wakePath: c2.wakePath, config: baseConfig({}), now: fixedNow() });
  assert.strictEqual(shaFile(c2.wakePath), h);
  assert.strictEqual(fs.existsSync(c2.statePath), false);
  assert.strictEqual(fs.existsSync(c2.logsDir), false);
  assert.strictEqual(fs.existsSync(c2.outboxDir), false);
});

// ============================================================
// A3 锁/单实例/陈旧接管/两进程
// ============================================================
test('A3 WAKE.lock 独占、陈旧60s接管、锁内重读、不持锁调 CLI', async () => {
  const c = makeCase('wakelock');
  writeWake(c, `${mkLine({ target: '豆包' })}\n`);
  const now = parseBeijing('2026-12-19 18:45:00');
  const lockPath = path.join(c.dir, 'WAKE.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ owner: 'other', token: 'x', createdAt: now.toISOString() }), 'utf8');
  const s1 = new WakeStore({ wakePath: c.wakePath, lockStaleSec: 60, now: () => new Date(now.getTime()), sleep: async () => {} });
  await assert.rejects(s1.withLock(async () => 'no'), (e) => e && e.code === 'WAKE_LOCK_BUSY');
  // 陈旧锁：createdAt 早于 60 秒 → 接管并重读
  fs.writeFileSync(lockPath, JSON.stringify({ owner: 'old', token: 'old', createdAt: new Date(now.getTime() - 120000).toISOString() }), 'utf8');
  let readInLock = 0;
  const s2 = new WakeStore({
    wakePath: c.wakePath,
    lockStaleSec: 60,
    now: () => new Date(now.getTime()),
    sleep: async () => {},
    hooks: { beforeReadInLock: () => { readInLock += 1; } },
  });
  const val = await s2.withLock(async () => 'ok');
  assert.strictEqual(val, 'ok');
  assert.strictEqual(readInLock, 1, '拿到锁后必须重新读取 WAKE');
  assert.strictEqual(fs.existsSync(lockPath), false, '锁释放');

  // 锁不被适配器调用期间持有：适配器 handler 内检查 WAKE.lock 不存在
  const c2 = makeCase('lock-released-during-call');
  writeWake(c2, `${mkLine({ target: '豆包' })}\n`);
  let lockDuringCall = null;
  const fake = createFakeAdapter({
    name: 'fake',
    handler: async () => {
      lockDuringCall = fs.existsSync(path.join(c2.dir, 'WAKE.lock'));
      return { ok: true, exitCode: 0 };
    },
  });
  await runOnce(runOpts(c2, { config: { agents: { 豆包: { adapter: 'fake' } } }, adapterRegistry: { fake } }));
  assert.strictEqual(lockDuringCall, false, '调用适配器时不得持有 WAKE.lock');
});

test('A3 scheduler.lock：原 PID 活着不接管；陈旧且 PID 死可接管；两进程只一个 active', async () => {
  const dir = path.join(TMP_ROOT, 'schedlock-unit');
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, 'scheduler.lock');
  const now = parseBeijing('2026-12-19 18:45:00');
  // 当前进程活着，即便 createdAt 很老也不得被接管
  fs.writeFileSync(lockPath, JSON.stringify({ owner: 'x', pid: process.pid, token: 't', createdAt: '2020-01-01T00:00:00.000Z' }), 'utf8');
  const rAlive = acquireSchedulerLock({ lockPath, now: new Date(now.getTime()), staleSec: 1, isPidAlive: () => true });
  assert.strictEqual(rAlive.acquired, false);
  assert.strictEqual(rAlive.reason, 'OWNER_ALIVE');
  // 陈旧 + PID 已死 → 接管
  fs.writeFileSync(lockPath, JSON.stringify({ owner: 'x', pid: 999999, token: 't', createdAt: '2020-01-01T00:00:00.000Z' }), 'utf8');
  const rStale = acquireSchedulerLock({ lockPath, now: new Date(now.getTime()), staleSec: 1, isPidAlive: () => false });
  assert.strictEqual(rStale.acquired, true);
  rStale.release();
  assert.strictEqual(fs.existsSync(lockPath), false);

  // 两进程：辅助脚本只做 acquireSchedulerLock → 持有 350ms → 退出
  const helperPath = path.join(dir, 'lock-helper.js');
  fs.writeFileSync(helperPath, `
const { acquireSchedulerLock } = require(${JSON.stringify(SCHED_PATH.replace(/wake_scheduler\.js$/, 'wake-store.js'))});
const lock = acquireSchedulerLock({ lockPath: ${JSON.stringify(lockPath)}, owner: 'test-helper', now: new Date(), staleSec: 300 });
if (!lock.acquired) { console.log('BUSY:' + lock.reason); process.exit(0); }
console.log('GOT');
setTimeout(() => { lock.release(); process.exit(0); }, 350);
`, 'utf8');
  const runHelper = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [helperPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', () => {});
    child.on('close', () => resolve(out.trim()));
  });
  const outputs = await Promise.all([runHelper(), runHelper()]);
  assert.strictEqual(outputs.filter((o) => o === 'GOT').length, 1, `两个进程只能一个拿到锁：${outputs.join(' | ')}`);
  assert.strictEqual(outputs.filter((o) => o.startsWith('BUSY')).length, 1, `另一个必须立即退出：${outputs.join(' | ')}`);
  assert.strictEqual(fs.existsSync(lockPath), false, '两进程结束后锁文件清空');
});

// ============================================================
// A4 TTL / 回收 / 心跳续租 / 终态不动
// ============================================================
test('A4 回收后本轮不重派；同键回收≥2→待用户+ASK；10/30 分开；非自管/终态不动', async () => {
  // case1: 首次回收 → 待接 + 本轮不重派
  const c1 = makeCase('recover-1');
  const row1 = mkLine({ time: '2026-12-19 17:00:00', target: '豆包', status: '派发中 wake-scheduler 2026-12-19 17:00:00', note: '旧派发' });
  writeWake(c1, `${row1}\n`);
  let calls = 0;
  const fake = createFakeAdapter({ name: 'fake', handler: async () => { calls += 1; return { ok: true, exitCode: 0 }; } });
  const res1 = await runOnce(runOpts(c1, {
    config: { enabledAfter: '2026-12-19 16:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake },
    now: fixedNow('2026-12-19 18:00:00'),
  }));
  assert.strictEqual(res1.status, 'idle');
  assert.strictEqual(res1.recovered, 1);
  assert.strictEqual(calls, 0, '回收后本轮不得重派');
  let l1 = readLines(c1)[0];
  assert.strictEqual(l1.status, '待接');
  assert(l1.note.includes('派发超时回收（第1次）'));
  assert.strictEqual(readState(c1).global.attempts, 0, '回收不增加尝试计数');
  assert.strictEqual(readState(c1).recoveries[l1.key], 1);

  // case2: 同键第二次回收（备注已有第1次）→ 待用户 + outbox ASK
  const c2 = makeCase('recover-2');
  const row2 = mkLine({ time: '2026-12-19 17:00:00', target: '豆包', status: '派发中 wake-scheduler 2026-12-19 17:00:00', note: '旧派发 ‖ 派发超时回收（第1次）' });
  writeWake(c2, `${row2}\n`);
  let calls2 = 0;
  const fake2 = createFakeAdapter({ name: 'fake', handler: async () => { calls2 += 1; return { ok: true, exitCode: 0 }; } });
  const res2 = await runOnce(runOpts(c2, {
    config: { enabledAfter: '2026-12-19 16:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake2 },
    now: fixedNow('2026-12-19 18:00:00'),
  }));
  assert.strictEqual(res2.recovered, 1);
  assert.strictEqual(calls2, 0);
  const l2 = readLines(c2)[0];
  assert.strictEqual(l2.status, '待用户');
  assert(l2.note.includes('第2次'));
  assert(l2.note.includes('待用户+ASK'));
  const recNotices = readOutbox(c2, 'needs-user-recovery');
  assert(recNotices[0].content.includes('待用户 + ASK') || recNotices[0].content.includes('ASK'));

  // case3: 10 分钟已过但 30 分钟未到 → 不回收；其他 owner / 终态 / 自由状态不动
  const c3 = makeCase('ttl-separate');
  const fixture = [
    mkLine({ time: '2026-12-19 17:40:00', target: '豆包', task: '第 20 条', status: '派发中 wake-scheduler 2026-12-19 17:40:00', note: '20min<30min' }),
    mkLine({ time: '2026-12-19 16:00:00', target: '豆包', task: '第 21 条', status: '派发中 other-owner 2026-12-19 16:00:00', note: '非自管' }),
    mkLine({ time: '2026-12-19 18:20:00', target: '豆包', task: '第 22 条', status: '已接', note: '终态' }),
    mkLine({ time: '2026-12-19 18:20:00', target: '豆包', task: '第 23 条', status: '失败', note: '失败终态' }),
    mkLine({ time: '2026-12-19 18:20:00', target: '豆包', task: '第 24 条', status: '已完成（自由状态）', note: '自由文本' }),
    mkLine({ time: '2026-12-19 18:20:00', target: '豆包', task: '第 25 条', status: '待用户', note: '待用户' }),
  ].join('\n') + '\n';
  writeWake(c3, fixture);
  let calls3 = 0;
  const fake3 = createFakeAdapter({ name: 'fake', handler: async () => { calls3 += 1; return { ok: true, exitCode: 0 }; } });
  const res3 = await runOnce(runOpts(c3, {
    config: { enabledAfter: '2026-12-19 16:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake3 },
    now: fixedNow('2026-12-19 18:00:00'),
  }));
  assert.strictEqual(res3.status, 'idle');
  assert.strictEqual(res3.recovered, 0);
  assert.strictEqual(calls3, 0);
  const after = readLines(c3);
  assert.strictEqual(after[0].status, '派发中 wake-scheduler 2026-12-19 17:40:00', '20min 未到 30min 不回收');
  assert.strictEqual(after[1].status, '派发中 other-owner 2026-12-19 16:00:00', '其他 owner 不碰');
  assert.strictEqual(after[2].status, '已接');
  assert.strictEqual(after[3].status, '失败');
  assert.strictEqual(after[4].status, '已完成（自由状态）');
  assert.strictEqual(after[5].status, '待用户');
});

test('A4 慢任务心跳续租不被 30 分钟误回收（续租时间被写回字段5）', async () => {
  const c = makeCase('heartbeat-renew');
  const row = mkLine({ time: '2026-12-19 17:00:00', target: '豆包', status: '派发中 wake-scheduler 2026-12-19 17:00:00', note: '慢任务' });
  writeWake(c, `${row}\n`);
  const store = new WakeStore({ wakePath: c.wakePath, now: () => parseBeijing('2026-12-19 17:25:00'), sleep: async () => {} });
  const l0 = readLines(c)[0];
  const renewed = await store.renewClaim({ lineNo: 1, expectRaw: l0.raw, owner: 'wake-scheduler', now: parseBeijing('2026-12-19 17:25:00') });
  assert.strictEqual(renewed.confirmed, true);
  assert.strictEqual(readLines(c)[0].status, '派发中 wake-scheduler 2026-12-19 17:25:00');
  // 17:50：距最初 50min，但距续租 25min < 30min → 不回收
  let calls = 0;
  const fake = createFakeAdapter({ name: 'fake', handler: async () => { calls += 1; return { ok: true, exitCode: 0 }; } });
  const res1 = await runOnce(runOpts(c, {
    config: { enabledAfter: '2026-12-19 16:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake },
    now: fixedNow('2026-12-19 17:50:00'),
  }));
  assert.strictEqual(res1.recovered, 0);
  assert.strictEqual(calls, 0);
  assert.strictEqual(readLines(c)[0].status, '派发中 wake-scheduler 2026-12-19 17:25:00');
  // 17:56：距续租 31min > 30min → 首次回收
  const res2 = await runOnce(runOpts(c, {
    config: { enabledAfter: '2026-12-19 16:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake },
    now: fixedNow('2026-12-19 17:56:00'),
  }));
  assert.strictEqual(res2.recovered, 1);
  assert.strictEqual(readLines(c)[0].status, '待接');
  assert(readLines(c)[0].note.includes('第1次'));
});

// ============================================================
// A5 适配器/成功判据/E9/超时/晚返回/安全
// ============================================================
test('A5/A6 E9 无适配器/CLI不可用：行保持待接、不计次数、生成可复制接力卡与 outbox 通知', async () => {
  const c = makeCase('e9-no-adapter');
  const note = '原话：按 07 v1 执行，施工方豆包，验收方 Trae ‖ 首10=按 07 v1 执行';
  writeWake(c, `${mkLine({ time: '2026-12-19 18:30:00', target: '施工方(豆包)', task: '第 97 条', reason: '施工', note })}\n`);
  const before = shaFile(c.wakePath);
  const res = await runOnce(runOpts(c, { config: { enabledAfter: '2026-12-19 18:00:00' }, now: fixedNow('2026-12-19 18:45:00') }));
  assert.strictEqual(res.status, 'fallback');
  assert.strictEqual(res.reason, 'NO_ADAPTER');
  assert.strictEqual(shaFile(c.wakePath), before, 'E9 不得改 WAKE 行');
  assert.strictEqual(readLines(c)[0].status, '待接');
  assert.strictEqual(readState(c).global.attempts, 0, 'E9 缺 CLI 不计尝试');
  const miss = readOutbox(c, 'needs-user-missing-cli');
  assert(miss[0].content.includes('NO_ADAPTER'));
  const cards = readOutbox(c, 'relay-card-');
  const card = cards[0].content;
  assert(card.includes('把下面整段复制发给【豆包】'), '接力卡收件人为解析后的名字');
  assert(card.includes('项目 ' + ROOT));
  assert(card.includes('施工方'));
  assert(card.includes('第 97 条'));
  assert(card.includes('原话：按 07 v1 执行'), '接力卡逐字使用原行备注，不伪造原文');
  assert(card.includes('行保持待接'));

  // 有适配器名但 CLI 不可用（例如未登录/缺命令）
  const c2 = makeCase('e9-unavailable');
  writeWake(c2, `${mkLine({ time: '2026-12-19 18:30:00', target: 'Trae', task: '第 97 条', reason: '验收', note: '验收请求' })}\n`);
  const fake = createFakeAdapter({ name: 'fake', available: false, unavailableReason: 'LOGIN_REQUIRED' });
  const res2 = await runOnce(runOpts(c2, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { Trae: { adapter: 'fake' } } },
    adapterRegistry: { fake },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(res2.status, 'fallback');
  assert.strictEqual(res2.reason, 'LOGIN_REQUIRED');
  assert.strictEqual(readLines(c2)[0].status, '待接');
  assert.strictEqual(readState(c2).global.attempts, 0);
  const notices2 = readOutbox(c2, 'needs-user-missing-cli');
  assert(notices2[0].content.includes('LOGIN_REQUIRED'));
  assert(readOutbox(c2, 'relay-card-')[0].content.includes('把下面整段复制发给【Trae】'));
});

test('A5 exit0/stdout 完成标记不等于已接；无回执保持派发中；AI 自己写已接才承认成功', async () => {
  const c = makeCase('exit0-no-receipt');
  writeWake(c, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包', note: '无回执' })}\n`);
  let calls = 0;
  const fake = createFakeAdapter({
    name: 'fake',
    handler: async () => { calls += 1; return { ok: true, exitCode: 0, stdout: '已完成 全部完成 DONE' }; },
  });
  const res = await runOnce(runOpts(c, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: createFakeAdapter({ name: 'fake', handler: async () => { calls += 1; return { ok: true, exitCode: 0 }; } }) },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  void res;
  // 重新用带 stdout 的 fake 跑一个干净 case
  const c2 = makeCase('exit0-stdout');
  writeWake(c2, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包', note: '无回执' })}\n`);
  let calls2 = 0;
  const fake2 = createFakeAdapter({
    name: 'fake',
    handler: async () => { calls2 += 1; return { ok: true, exitCode: 0, stdout: '已完成 全部完成 DONE' }; },
  });
  const res2 = await runOnce(runOpts(c2, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake2 },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(res2.status, 'awaiting_receipt');
  assert.strictEqual(calls2, 1);
  const l2 = readLines(c2)[0];
  assert(l2.status.startsWith('派发中 wake-scheduler '), '立即退0只交提示：保持派发中');
  assert.notStrictEqual(l2.status, '已接');
  const st2 = readState(c2);
  assert.strictEqual(st2.agents.豆包.attempts, 1);
  assert.strictEqual(st2.agents.豆包.successes, 0);
  assert.strictEqual(st2.agents.豆包.failures, 0);
  const logs2 = readLogs(c2);
  assert(logs2.includes('awaiting_receipt'));
  assert(logs2.includes('NO_RECEIPT'));
  assert(!logs2.includes('stdout'), '日志不得记 stdout 原文');

  // 目标 AI 自己写回 已接 → 调度器不覆盖并承认成功
  const c3 = makeCase('ai-writeback');
  writeWake(c3, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包', note: 'AI 会写回' })}\n`);
  const fake3 = createFakeAdapter({
    name: 'fake',
    handler: async (ctx) => {
      mutateWakeStatus(c3.wakePath, ctx.taskLineNo, '已接');
      return { ok: true, exitCode: 0 };
    },
  });
  const res3 = await runOnce(runOpts(c3, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake3 },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(res3.status, 'success');
  assert.strictEqual(readLines(c3)[0].status, '已接');
  assert.strictEqual(readState(c3).agents.豆包.successes, 1);
  assert.strictEqual(readState(c3).agents.豆包.consecutiveFailures, 0);
  assert(readLogs(c3).includes('success_writeback'));
  // 二次运行终态不重派
  const res3b = await runOnce(runOpts(c3, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake3 },
    now: fixedNow('2026-12-19 18:46:00'),
  }));
  assert.strictEqual(res3b.status, 'idle');
  assert.strictEqual(readState(c3).agents.豆包.attempts, 1);
});

test('A5 非0失败→失败终态+outbox+日志脱敏；AI 已写终态不覆盖；晚返回不覆盖', async () => {
  const c = makeCase('failure-redact');
  const note = 'NOTE_SECRET_SENTINEL 原话不得进日志';
  writeWake(c, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包', note })}\n`);
  const fake = createFakeAdapter({
    name: 'fake',
    handler: async () => ({
      ok: false,
      exitCode: 2,
      errorType: 'NON_ZERO_EXIT',
      stderr: 'login failed token=TOP_SECRET_SENTINEL at /home/secret/path and C:\\Users\\secret\\file.txt',
    }),
  });
  const opts = runOpts(c, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake },
    now: fixedNow('2026-12-19 18:45:00'),
  });
  const res = await runOnce(opts);
  assert.strictEqual(res.status, 'failed');
  const l = readLines(c)[0];
  assert.strictEqual(l.status, '失败');
  assert(l.note.includes('调度器派发失败（NON_ZERO_EXIT，exit=2）'));
  const st = readState(c);
  assert.strictEqual(st.agents.豆包.attempts, 1);
  assert.strictEqual(st.agents.豆包.failures, 1);
  assert.strictEqual(st.agents.豆包.consecutiveFailures, 1);
  assert.strictEqual(st.global.failures, 1);
  const failures = readOutbox(c, 'needs-user-failure');
  assert(failures[0].content.includes('NON_ZERO_EXIT'));
  assert(!failures[0].content.includes('NOTE_SECRET_SENTINEL'), 'outbox 不记原行备注');
  const logs = readLogs(c);
  assert(logs.includes('"phase":"dispatch"'));
  assert(logs.includes('"target":"豆包"'));
  assert(logs.includes('"task":"第 97 条"'));
  assert(logs.includes('"reason":"施工"'));
  assert(logs.includes('"attempt":1'));
  for (const secret of ['NOTE_SECRET_SENTINEL', 'TOP_SECRET_SENTINEL', '/home/secret/path', 'C:\\Users\\secret', c.dir]) {
    assert(!logs.includes(secret), `日志不得泄漏: ${secret}`);
  }
  assert(logs.includes('<redacted>'), 'stderr 摘要需清洗敏感词');
  assert(logs.includes('<path>'), 'stderr 摘要需清洗路径');
  // 失败终态不自动重派
  const res2 = await runOnce(opts);
  assert.strictEqual(res2.status, 'idle');
  assert.strictEqual(readLines(c)[0].status, '失败');
  assert.strictEqual(readState(c).agents.豆包.attempts, 1);

  // AI 已写已接后适配器却返回非0：不得覆盖
  const c2 = makeCase('external-terminal-on-fail');
  writeWake(c2, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包', note: 'AI先写回' })}\n`);
  const fake2 = createFakeAdapter({
    name: 'fake',
    handler: async (ctx) => {
      mutateWakeStatus(c2.wakePath, ctx.taskLineNo, '已接');
      return { ok: false, exitCode: 1, errorType: 'NON_ZERO_EXIT' };
    },
  });
  const res2b = await runOnce(runOpts(c2, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake2 },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(res2b.status, 'success');
  const l2 = readLines(c2)[0];
  assert.strictEqual(l2.status, '已接');
  assert(!l2.note.includes('调度器派发失败'), '不得把失败备注写进 AI 已写终态的行');

  // 超时：确认取消 → 失败；晚返回不得覆盖
  const c3 = makeCase('timeout-late');
  writeWake(c3, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包', note: '慢适配器' })}\n`);
  let resolveLate = null;
  const fake3 = createFakeAdapter({
    name: 'fake',
    handler: async () => await new Promise((resolve) => { resolveLate = resolve; }),
  });
  const res3 = await runOnce(runOpts(c3, {
    config: { enabledAfter: '2026-12-19 18:00:00', WAKE_DISPATCH_TIMEOUT_MIN: 0.0005, agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake3 },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(res3.status, 'failed');
  assert.strictEqual(res3.errorType, 'TIMEOUT');
  const l3 = readLines(c3)[0];
  assert.strictEqual(l3.status, '失败');
  assert(l3.note.includes('TIMEOUT'));
  if (resolveLate) resolveLate({ ok: true, exitCode: 0 });
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(readLines(c3)[0].status, '失败', '晚返回不得把失败改回/改已接');
  assert(readOutbox(c3, 'needs-user-failure')[0].content.includes('TIMEOUT'));
});

test('A8 安全：白名单 CLI 工厂拒绝相对命令、shell:false、prompt 仅 stdin、固定 argv', async () => {
  assert.throws(() => createWhitelistedCliAdapter({ command: 'node', args: [] }), /绝对路径/);
  assert.throws(() => createWhitelistedCliAdapter({ command: process.execPath, args: [1] }), /字符串数组/);
  const missing = createWhitelistedCliAdapter({ command: path.join(TMP_ROOT, 'no-such-cli-exe'), args: [] });
  const avail = missing.isAvailable();
  assert.strictEqual(avail.available, false);
  assert.strictEqual(avail.reason, 'CLI_MISSING');

  const dir = path.join(TMP_ROOT, 'cli-probe');
  fs.mkdirSync(dir, { recursive: true });
  const probePath = path.join(dir, 'probe.js');
  fs.writeFileSync(probePath, `
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { data += chunk; });
process.stdin.on('end', () => {
  console.log(JSON.stringify({ argv: process.argv.slice(2), stdin: data }));
});
`, 'utf8');
  const adapter = createWhitelistedCliAdapter({ name: 'probe', command: process.execPath, args: [probePath, '--fixed-arg'], timeoutMs: 5000 });
  const avail2 = adapter.isAvailable();
  assert.strictEqual(avail2.available, true);
  const prompt = 'hello & echo PWNED | injected > file.txt\n第二行';
  const res = await adapter.invoke({ prompt, cwd: ROOT, timeoutMs: 5000 });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.exitCode, 0);
  const parsed = JSON.parse(res.stdout.trim());
  assert.deepStrictEqual(parsed.argv, ['--fixed-arg'], 'argv 固定且不来自 WAKE');
  assert.strictEqual(parsed.stdin, prompt, 'prompt 只经 stdin 原样送达');
  assert.strictEqual(adapter.args[1], '--fixed-arg');
  // 超时杀进程返回 timedOut，不把调用器返回当已接（上层逻辑另测）
  const slowPath = path.join(dir, 'slow.js');
  fs.writeFileSync(slowPath, 'setTimeout(() => { console.log("done"); process.exit(0); }, 5000);', 'utf8');
  const slowAdapter = createWhitelistedCliAdapter({ name: 'slow', command: process.execPath, args: [slowPath], timeoutMs: 60 });
  const slowRes = await slowAdapter.invoke({ prompt: 'x', cwd: ROOT, timeoutMs: 60 });
  assert.strictEqual(slowRes.ok, false);
  assert.strictEqual(slowRes.timedOut, true);
  assert.strictEqual(slowRes.killedConfirmed, true);
});

// ============================================================
// A7 配额/跨日/熔断/STOP/心跳看门狗
// ============================================================
test('A7 每家日上限/全局日上限/北京时间跨日重置/熔断人工复位', async () => {
  // 每家上限 2：第3行配额命中，行保持待接
  const c = makeCase('quota-agent');
  writeWake(c, [
    mkLine({ time: '2026-12-19 18:30:00', target: '豆包', task: '第 30 条', note: '1' }),
    mkLine({ time: '2026-12-19 18:31:00', target: '豆包', task: '第 31 条', note: '2' }),
    mkLine({ time: '2026-12-19 18:32:00', target: '豆包', task: '第 32 条', note: '3' }),
  ].join('\n') + '\n');
  let calls = 0;
  const failing = createFakeAdapter({ name: 'fake', handler: async () => { calls += 1; return { ok: false, exitCode: 1, errorType: 'NON_ZERO_EXIT' }; } });
  const opts = runOpts(c, {
    config: { enabledAfter: '2026-12-19 18:00:00', perAgentDailyLimit: 2, agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: failing },
    now: fixedNow('2026-12-19 18:45:00'),
  });
  assert.strictEqual((await runOnce(opts)).status, 'failed');
  assert.strictEqual((await runOnce(opts)).status, 'failed');
  const third = await runOnce(opts);
  assert.strictEqual(third.status, 'quota');
  assert.strictEqual(third.scope, 'agent');
  assert.strictEqual(calls, 2);
  assert.strictEqual(readLines(c)[2].status, '待接', '配额命中行保持待接');
  assert.strictEqual(readState(c).agents.豆包.attempts, 2);
  assert(readOutbox(c, 'needs-user-quota')[0].content.includes('每家上限'));

  // 全局上限 1
  const c2 = makeCase('quota-global');
  writeWake(c2, [
    mkLine({ time: '2026-12-19 18:30:00', target: '豆包', task: '第 33 条' }),
    mkLine({ time: '2026-12-19 18:31:00', target: 'Trae', task: '第 34 条' }),
  ].join('\n') + '\n');
  const fake2 = createFakeAdapter({ name: 'fake', handler: async () => ({ ok: false, exitCode: 1, errorType: 'NON_ZERO_EXIT' }) });
  const opts2 = runOpts(c2, {
    config: { enabledAfter: '2026-12-19 18:00:00', globalDailyLimit: 1, agents: { 豆包: { adapter: 'fake' }, Trae: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake2 },
    now: fixedNow('2026-12-19 18:45:00'),
  });
  assert.strictEqual((await runOnce(opts2)).status, 'failed');
  const g2 = await runOnce(opts2);
  assert.strictEqual(g2.status, 'quota');
  assert.strictEqual(g2.scope, 'global');
  assert.strictEqual(readLines(c2)[1].status, '待接');
  assert.strictEqual(readState(c2).global.attempts, 1);

  // 跨北京时间午夜：UTC 2026-12-18 16:30 = 北京 2026-12-19 00:30
  assert.strictEqual(formatBeijing(new Date('2026-12-18T16:30:00Z')), '2026-12-19 00:30:00');
  assert.strictEqual(beijingDay(new Date('2026-12-18T16:30:00Z')), '2026-12-19');
  const c3 = makeCase('day-reset');
  writeWake(c3, `${mkLine({ time: '2026-12-19 00:05:00', target: '豆包', task: '第 35 条' })}\n`);
  fs.writeFileSync(c3.statePath, JSON.stringify({
    version: 1,
    day: '2026-12-18',
    global: { attempts: 80, successes: 0, failures: 0 },
    agents: { 豆包: { attempts: 30, successes: 0, failures: 0, consecutiveFailures: 4, circuitOpen: false } },
    recoveries: {},
    lastHeartbeatAt: '2026-12-18 23:59:00',
  }, null, 2), 'utf8');
  const fake3 = createFakeAdapter({ name: 'fake', handler: async () => ({ ok: true, exitCode: 0 }) });
  const res3 = await runOnce(runOpts(c3, {
    config: { enabledAfter: '2026-12-18 23:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake3 },
    now: () => new Date('2026-12-18T16:30:00Z'),
  }));
  assert.strictEqual(res3.status, 'awaiting_receipt');
  const st3 = readState(c3);
  assert.strictEqual(st3.day, '2026-12-19');
  assert.strictEqual(st3.global.attempts, 1, '跨北京午夜全局计数重置后再计 1');
  assert.strictEqual(st3.agents.豆包.attempts, 1, '跨北京午夜每家计数重置后再计 1');

  // 连续失败熔断=2 + 人工复位
  const c4 = makeCase('circuit');
  writeWake(c4, [
    mkLine({ time: '2026-12-19 18:30:00', target: '豆包', task: '第 40 条' }),
    mkLine({ time: '2026-12-19 18:31:00', target: '豆包', task: '第 41 条' }),
    mkLine({ time: '2026-12-19 18:32:00', target: '豆包', task: '第 42 条' }),
  ].join('\n') + '\n');
  let calls4 = 0;
  const failing4 = createFakeAdapter({ name: 'fake', handler: async () => { calls4 += 1; return { ok: false, exitCode: 1, errorType: 'NON_ZERO_EXIT' }; } });
  const opts4 = runOpts(c4, {
    config: { enabledAfter: '2026-12-19 18:00:00', consecutiveFailureLimit: 2, agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: failing4 },
    now: fixedNow('2026-12-19 18:45:00'),
  });
  await runOnce(opts4);
  assert.strictEqual(readState(c4).agents.豆包.circuitOpen, false);
  const r2 = await runOnce(opts4);
  assert.strictEqual(r2.circuitOpened, true);
  assert.strictEqual(readState(c4).agents.豆包.circuitOpen, true);
  assert(readOutbox(c4, 'needs-user-circuit')[0].content.includes('熔断'));
  const r3 = await runOnce(opts4);
  assert.strictEqual(r3.status, 'circuit_open');
  assert.strictEqual(calls4, 2, '熔断后不再调适配器');
  assert.strictEqual(readLines(c4)[2].status, '待接', '熔断时行保持待接');
  assert.strictEqual(readState(c4).agents.豆包.attempts, 2);
  // 人工复位：编辑 state circuitOpen=false, consecutiveFailures=0
  const st4 = readState(c4);
  st4.agents.豆包.circuitOpen = false;
  st4.agents.豆包.consecutiveFailures = 0;
  fs.writeFileSync(c4.statePath, JSON.stringify(st4, null, 2), 'utf8');
  const r4 = await runOnce(opts4);
  assert.strictEqual(r4.status, 'failed');
  assert.strictEqual(calls4, 3, '人工复位后恢复调用');
  assert.strictEqual(readState(c4).agents.豆包.attempts, 3);
  assert.strictEqual(readState(c4).agents.豆包.circuitOpen, false);
});

test('A7 STOP 存在即零派发、不改 WAKE、outbox 通知；心跳/writeState 可核；watchdog 3轮通知', async () => {
  const c = makeCase('stop');
  writeWake(c, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包' })}\n`);
  fs.writeFileSync(c.stopPath, 'STOP', 'utf8');
  const before = shaFile(c.wakePath);
  let calls = 0;
  const fake = createFakeAdapter({ name: 'fake', handler: async () => { calls += 1; return { ok: true, exitCode: 0 }; } });
  const res = await runOnce(runOpts(c, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(res.status, 'stopped');
  assert.strictEqual(calls, 0);
  assert.strictEqual(shaFile(c.wakePath), before);
  assert.strictEqual(readState(c).global.attempts, 0);
  assert(readOutbox(c, 'needs-user-stop')[0].content.includes('WAKE.STOP'));

  // heartbeat 状态 + watchdog
  const c2 = makeCase('watchdog');
  const cfg = baseConfig({ pollIntervalSec: 60, heartbeatMissedPeriods: 3 });
  fs.writeFileSync(c2.statePath, JSON.stringify({
    version: 1,
    day: '2026-12-19',
    global: { attempts: 0, successes: 0, failures: 0 },
    agents: {},
    recoveries: {},
    lastHeartbeatAt: '2026-12-19 18:40:00',
  }, null, 2), 'utf8');
  const fresh = checkWatchdog({ statePath: c2.statePath, outboxDir: c2.outboxDir, config: cfg, now: fixedNow('2026-12-19 18:42:00') });
  assert.strictEqual(fresh.stale, false);
  assert.strictEqual(fresh.wrote, false);
  const stale = checkWatchdog({ statePath: c2.statePath, outboxDir: c2.outboxDir, config: cfg, now: fixedNow('2026-12-19 18:44:00') });
  assert.strictEqual(stale.stale, true, '4 分钟 > 3×60s');
  assert.strictEqual(stale.wrote, true);
  assert(readOutbox(c2, 'needs-user-heartbeat')[0].content.includes('lastHeartbeatAt=2026-12-19 18:40:00'));
  assert.strictEqual(fs.existsSync(c2.wakePath), false, 'watchdog 不碰 WAKE');
});

// ============================================================
// A11 幂等/串行；A12 dry-run；配置/静态边界
// ============================================================
test('A11 全局并发1（多行不同目标只处理一条）；同键非终态不重发；终态后可新行', async () => {
  const c = makeCase('idempotent');
  const dup1 = mkLine({ time: '2026-12-19 18:30:00', target: '施工方(豆包)', task: '第 88 条', reason: '施工', note: '同键1' });
  const dup2 = mkLine({ time: '2026-12-19 18:31:00', target: '施工方(豆包)', task: '第 88 条', reason: '施工', note: '同键2' });
  const other = mkLine({ time: '2026-12-19 18:32:00', target: 'Trae', task: '第 89 条', reason: '评审', note: '另一目标' });
  writeWake(c, `${dup1}\n${dup2}\n${other}\n`);
  let calls = 0;
  const fake = createFakeAdapter({ name: 'fake', handler: async () => { calls += 1; return { ok: true, exitCode: 0 }; } });
  const opts = runOpts(c, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' }, Trae: { adapter: 'fake' } } },
    adapterRegistry: { fake },
    now: fixedNow('2026-12-19 18:45:00'),
  });
  const r1 = await runOnce(opts);
  assert.strictEqual(r1.status, 'awaiting_receipt');
  assert.strictEqual(calls, 1, '一轮只处理一条，全局并发1');
  const lines1 = readLines(c);
  assert(lines1[0].status.startsWith('派发中 wake-scheduler '));
  assert.strictEqual(lines1[1].status, '待接', '同键第二条待接不派');
  assert.strictEqual(lines1[2].status, '待接', '另一目标留待后续轮次');
  // 第二轮：第一条仍派发中（同键非终态）→ 第二条同键仍不派；第三行不同键可以派（另一目标）
  const r2 = await runOnce(opts);
  assert.strictEqual(r2.status, 'awaiting_receipt');
  assert.strictEqual(calls, 2);
  const lines2 = readLines(c);
  assert.strictEqual(lines2[1].status, '待接', '同键已有派发中→第二条待接继续跳过');
  assert(lines2[2].status.startsWith('派发中 wake-scheduler '), '不同键另一目标可被后续轮次处理');

  // 终态后同键新行可派（用失败终态夹具）
  const c2 = makeCase('idempotent-terminal');
  writeWake(c2, [
    mkLine({ time: '2026-12-19 18:20:00', target: '施工方(豆包)', task: '第 90 条', reason: '施工', status: '失败', note: '旧终态' }),
    mkLine({ time: '2026-12-19 18:30:00', target: '施工方(豆包)', task: '第 90 条', reason: '施工', note: '新行' }),
  ].join('\n') + '\n');
  let calls2 = 0;
  const fake2 = createFakeAdapter({ name: 'fake', handler: async () => { calls2 += 1; return { ok: true, exitCode: 0 }; } });
  const r3 = await runOnce(runOpts(c2, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake2 },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(r3.status, 'awaiting_receipt');
  assert.strictEqual(calls2, 1);
  assert.strictEqual(readLines(c2)[0].status, '失败');
  assert(readLines(c2)[1].status.startsWith('派发中 wake-scheduler '));
});

// ============================================================
// 第 97 条返工 F1/F2/F3 反例（Trae 2026-12-19 19:03 04 §四）
// ============================================================
test('F1 返工：跳过无适配器/熔断/配额目标继续找后续可派候选；E9 覆盖每条无适配器行', async () => {
  // ① 最早行无适配器（豆包）+ 健康 fake 第二行（Trae）→ 第二行本轮被认领；第一行保持待接且有接力卡
  const c1 = makeCase('f1-e9-then-healthy');
  writeWake(c1, [
    mkLine({ time: '2026-12-19 18:10:00', target: '施工方(豆包)', task: '第 97 条', reason: '施工', note: '无适配器最早行' }),
    mkLine({ time: '2026-12-19 18:11:00', target: 'Trae', task: '第 97 条', reason: '验收', note: '健康 fake 第二行' }),
  ].join('\n') + '\n');
  let calls1 = 0;
  const fake1 = createFakeAdapter({ name: 'fake', handler: async () => { calls1 += 1; return { ok: true, exitCode: 0 }; } });
  const r1 = await runOnce(runOpts(c1, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: null }, Trae: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake1 },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(r1.status, 'awaiting_receipt');
  assert.strictEqual(r1.target, 'Trae');
  assert.strictEqual(calls1, 1, '健康第二行必须可派');
  const lines1 = readLines(c1);
  assert.strictEqual(lines1[0].status, '待接', '无适配器最早行保持待接');
  assert(lines1[1].status.startsWith('派发中 wake-scheduler '), '第二行被认领');
  const st1 = readState(c1);
  assert.strictEqual(st1.global.attempts, 1);
  assert.strictEqual(st1.agents.Trae.attempts, 1);
  assert.strictEqual((st1.agents.豆包 && st1.agents.豆包.attempts) || 0, 0, '无适配器行不计 attempts');
  const cards1 = readOutbox(c1, 'relay-card-');
  assert.strictEqual(cards1.length, 1, '只给无适配器行出接力卡');
  assert(cards1[0].content.includes('把下面整段复制发给【豆包】'));
  assert(readOutbox(c1, 'needs-user-missing-cli-')[0].content.includes('NO_ADAPTER'));

  // ②a 最早行目标熔断 + 第二行健康 → 第二行可派，第一行不动且有熔断通知
  const c2 = makeCase('f1-circuit-then-healthy');
  writeWake(c2, [
    mkLine({ time: '2026-12-19 18:10:00', target: '豆包', task: '第 97 条', reason: '施工', note: '熔断目标行' }),
    mkLine({ time: '2026-12-19 18:11:00', target: 'Trae', task: '第 97 条', reason: '验收', note: '健康目标行' }),
  ].join('\n') + '\n');
  fs.writeFileSync(c2.statePath, JSON.stringify({
    version: 1,
    day: '2026-12-19',
    global: { attempts: 1, successes: 0, failures: 1 },
    agents: { 豆包: { attempts: 1, successes: 0, failures: 1, consecutiveFailures: 5, circuitOpen: true, circuitSince: '2026-12-19 18:05:00' } },
    recoveries: {},
  }, null, 2), 'utf8');
  let calls2 = 0;
  const fake2 = createFakeAdapter({ name: 'fake', handler: async () => { calls2 += 1; return { ok: true, exitCode: 0 }; } });
  const r2 = await runOnce(runOpts(c2, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' }, Trae: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake2 },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(r2.status, 'awaiting_receipt');
  assert.strictEqual(r2.target, 'Trae');
  assert.strictEqual(calls2, 1);
  const lines2 = readLines(c2);
  assert.strictEqual(lines2[0].status, '待接', '熔断目标行保持待接不动');
  assert.strictEqual(lines2[0].raw, mkLine({ time: '2026-12-19 18:10:00', target: '豆包', task: '第 97 条', reason: '施工', note: '熔断目标行' }));
  assert(lines2[1].status.startsWith('派发中 wake-scheduler '));
  assert.strictEqual(readState(c2).agents.豆包.attempts, 1);
  assert(readOutbox(c2, 'needs-user-circuit')[0].content.includes('熔断'));

  // ②b 最早行目标配额满 + 第二行健康 → 第二行可派，第一行不动且有配额通知
  const c3 = makeCase('f1-quota-then-healthy');
  writeWake(c3, [
    mkLine({ time: '2026-12-19 18:10:00', target: '豆包', task: '第 97 条', reason: '施工', note: '配额满目标行' }),
    mkLine({ time: '2026-12-19 18:11:00', target: 'Trae', task: '第 97 条', reason: '验收', note: '健康目标行' }),
  ].join('\n') + '\n');
  fs.writeFileSync(c3.statePath, JSON.stringify({
    version: 1,
    day: '2026-12-19',
    global: { attempts: 1, successes: 0, failures: 0 },
    agents: { 豆包: { attempts: 1, successes: 0, failures: 0, consecutiveFailures: 0, circuitOpen: false, circuitSince: null } },
    recoveries: {},
  }, null, 2), 'utf8');
  let calls3 = 0;
  const fake3 = createFakeAdapter({ name: 'fake', handler: async () => { calls3 += 1; return { ok: true, exitCode: 0 }; } });
  const r3 = await runOnce(runOpts(c3, {
    config: { enabledAfter: '2026-12-19 18:00:00', perAgentDailyLimit: 1, globalDailyLimit: 80, agents: { 豆包: { adapter: 'fake' }, Trae: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake3 },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(r3.status, 'awaiting_receipt');
  assert.strictEqual(r3.target, 'Trae');
  assert.strictEqual(calls3, 1);
  const lines3 = readLines(c3);
  assert.strictEqual(lines3[0].status, '待接', '配额满目标行保持待接不动');
  assert(lines3[1].status.startsWith('派发中 wake-scheduler '));
  assert.strictEqual(readState(c3).agents.豆包.attempts, 1);
  assert(readOutbox(c3, 'needs-user-quota')[0].content.includes('每家上限'));

  // ③ 两行不同目标均无适配器 → 两行各自有接力卡、均保持待接、attempts=0
  const c4 = makeCase('f1-two-e9');
  writeWake(c4, [
    mkLine({ time: '2026-12-19 18:10:00', target: '施工方(豆包)', task: '第 97 条', reason: '施工', note: '无适配器1' }),
    mkLine({ time: '2026-12-19 18:11:00', target: 'Trae', task: '第 98 条', reason: '验收', note: '无适配器2' }),
  ].join('\n') + '\n');
  const before4 = shaFile(c4.wakePath);
  const r4 = await runOnce(runOpts(c4, {
    config: { enabledAfter: '2026-12-19 18:00:00' },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(r4.status, 'fallback');
  assert.strictEqual(r4.reason, 'NO_ADAPTER');
  assert.strictEqual(r4.unavailableCount, 2);
  assert.strictEqual(shaFile(c4.wakePath), before4, 'E9 不得改 WAKE');
  const lines4 = readLines(c4);
  assert.strictEqual(lines4[0].status, '待接');
  assert.strictEqual(lines4[1].status, '待接');
  assert.strictEqual(readState(c4).global.attempts, 0);
  const cards4 = readOutbox(c4, 'relay-card-');
  assert.strictEqual(cards4.length, 2, '两条无适配器合法行各自出接力卡');
  assert(cards4.some((x) => x.content.includes('把下面整段复制发给【豆包】')));
  assert(cards4.some((x) => x.content.includes('把下面整段复制发给【Trae】')));
  const notices4 = listOutbox(c4).filter((f) => f.startsWith('needs-user-missing-cli-'));
  assert.strictEqual(notices4.length, 2, '两个目标各自有缺 CLI 通知');
});

test('F2 返工：历史终态自由文本（已完成/已结案等）同键不阻塞新待接行且不改旧行', async () => {
  assert.strictEqual(storeLib.isTerminalStatus('已完成'), true);
  assert.strictEqual(storeLib.isTerminalStatus('已完成（通过归档）'), true);
  assert.strictEqual(storeLib.isTerminalStatus('已结案'), true);
  assert.strictEqual(storeLib.isTerminalStatus('已办'), true);
  assert.strictEqual(storeLib.isTerminalStatus('完成'), true);
  assert.strictEqual(storeLib.isTerminalStatus('已接 WorkBuddy'), true);
  for (const nonTerminal of ['待接', '待用户', '待验收', '待汇总/等Trae', '待会签', '派发中 wake-scheduler 2026-12-19 18:45:00']) {
    assert.strictEqual(storeLib.isTerminalStatus(nonTerminal), false, `不应把非终态当终态: ${nonTerminal}`);
  }

  for (const histStatus of ['已完成', '已完成（通过归档）', '已结案']) {
    const c = makeCase(`f2-${histStatus.slice(0, 3)}`);
    const oldLine = mkLine({ time: '2026-12-19 18:20:00', target: '施工方(豆包)', task: '第 90 条', reason: '施工', status: histStatus, note: '历史自由文本终态' });
    const newLine = mkLine({ time: '2026-12-19 18:30:00', target: '施工方(豆包)', task: '第 90 条', reason: '施工', note: '同键新待接行' });
    writeWake(c, `${oldLine}\n${newLine}\n`);
    let calls = 0;
    const fake = createFakeAdapter({ name: 'fake', handler: async () => { calls += 1; return { ok: true, exitCode: 0 }; } });
    const res = await runOnce(runOpts(c, {
      config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
      adapterRegistry: { fake },
      now: fixedNow('2026-12-19 18:45:00'),
    }));
    assert.strictEqual(res.status, 'awaiting_receipt', `历史终态 ${histStatus} 不应阻塞同键新行`);
    assert.strictEqual(calls, 1);
    const lines = readLines(c);
    assert.strictEqual(lines[0].status, histStatus, '旧行文本不得改写');
    assert.strictEqual(lines[0].raw, oldLine, '旧行逐字节保留');
    assert(lines[1].status.startsWith('派发中 wake-scheduler '), '同键新行可派');
  }
});

test('F3 返工：回收/失败结果/回退写回失败均落 outbox 写失败通知，旧 WAKE 逐字节保留且下轮可重试', async () => {
  // ① recoverStaleClaims 写回 rename 失败 → write-failure 通知；旧 WAKE 保留；下轮重试成功
  const c1 = makeCase('f3-recover-write-fail');
  const staleLine = mkLine({ time: '2026-12-19 18:05:00', target: '豆包', task: '第 97 条', reason: '施工', status: '派发中 wake-scheduler 2026-12-19 18:05:00', note: 'stale回收写失败' });
  writeWake(c1, `${staleLine}\n`);
  const before1 = fs.readFileSync(c1.wakePath);
  let failOnce1 = true;
  const r1 = await runOnce(runOpts(c1, {
    config: { enabledAfter: '2026-12-19 18:00:00' },
    now: fixedNow('2026-12-19 18:45:00'),
    wakeHooks: { beforeRename: () => { if (failOnce1) { failOnce1 = false; throw new Error('rename-fail-recover'); } } },
  }));
  assert.strictEqual(r1.recovered, 0);
  assert.strictEqual(shaFile(c1.wakePath), shaBuf(before1), '回收 rename 失败旧 WAKE 逐字节保留');
  assert.strictEqual(readLines(c1)[0].status, '派发中 wake-scheduler 2026-12-19 18:05:00');
  assert(listOutbox(c1).includes('needs-user-write-failure.md'), '回收写失败必须有 outbox 通知');
  assert(readOutbox(c1, 'needs-user-write-failure')[0].content.includes('回收超时派发行写回失败'));
  const r2 = await runOnce(runOpts(c1, {
    config: { enabledAfter: '2026-12-19 18:00:00' },
    now: fixedNow('2026-12-19 18:46:00'),
  }));
  assert.strictEqual(r2.recovered, 1, '下轮可重试回收');
  assert.strictEqual(readLines(c1)[0].status, '待接');
  assert(readLines(c1)[0].note.includes('第1次'));

  // ② setFailure 写回失败 → write_failed + write-failure 通知；旧 WAKE（认领后派发中）逐字节保留；TTL 后可重试
  const c2 = makeCase('f3-setfailure-write-fail');
  writeWake(c2, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包', task: '第 97 条', reason: '施工', note: '失败写回失败' })}\n`);
  let renameCount2 = 0;
  let preFailureBuf = null;
  let hookOn2 = true;
  let calls2 = 0;
  const fake2 = createFakeAdapter({ name: 'fake', handler: async () => { calls2 += 1; return { ok: false, exitCode: 1, errorType: 'NON_ZERO_EXIT' }; } });
  const wakeHooks2 = {
    beforeRename: () => {
      if (!hookOn2) return;
      renameCount2 += 1;
      if (renameCount2 === 2) {
        preFailureBuf = fs.readFileSync(c2.wakePath);
        throw new Error('rename-fail-setfailure');
      }
    },
  };
  const r3 = await runOnce(runOpts(c2, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake2 },
    now: fixedNow('2026-12-19 18:45:00'),
    wakeHooks: wakeHooks2,
  }));
  assert.strictEqual(r3.status, 'write_failed');
  assert.strictEqual(calls2, 1);
  assert(preFailureBuf, '应在失败结果写回 rename 时触发夹具');
  assert.strictEqual(shaFile(c2.wakePath), shaBuf(preFailureBuf), '失败结果写回失败，旧 WAKE 逐字节保留');
  assert(readLines(c2)[0].status.startsWith('派发中 wake-scheduler '), '不假失败/不假已接，保持旧派发中');
  assert(listOutbox(c2).includes('needs-user-write-failure.md'));
  assert(readOutbox(c2, 'needs-user-write-failure')[0].content.includes('派发失败结果写回失败'));
  hookOn2 = false;
  const r4 = await runOnce(runOpts(c2, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake2 },
    now: fixedNow('2026-12-19 19:30:00'),
  }));
  assert.strictEqual(r4.recovered, 1, 'TTL 过期后可回收');
  assert.strictEqual(readLines(c2)[0].status, '待接');
  const r5 = await runOnce(runOpts(c2, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake2 },
    now: fixedNow('2026-12-19 19:31:00'),
  }));
  assert.strictEqual(r5.status, 'failed', '回收后下轮可重新派发重试');
  assert.strictEqual(calls2, 2);
  assert.strictEqual(readLines(c2)[0].status, '失败');

  // ③ result.unavailable 回退待接写回失败 → write-failure + 缺 CLI 通知；旧 WAKE 保持派发中
  const c3 = makeCase('f3-unavailable-rollback-fail');
  writeWake(c3, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包', task: '第 97 条', reason: '施工', note: '不可用回退写失败' })}\n`);
  let renameCount3 = 0;
  const fake3 = createFakeAdapter({ name: 'fake', handler: async () => ({ unavailable: true, errorType: 'CLI_MISSING' }) });
  const r6 = await runOnce(runOpts(c3, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake3 },
    now: fixedNow('2026-12-19 18:45:00'),
    wakeHooks: { beforeRename: () => { renameCount3 += 1; if (renameCount3 === 2) throw new Error('rename-fail-unavailable'); } },
  }));
  assert.strictEqual(r6.status, 'fallback');
  assert(readLines(c3)[0].status.startsWith('派发中 wake-scheduler '), '回退写失败保持旧派发中');
  assert(listOutbox(c3).includes('needs-user-write-failure.md'));
  assert(readOutbox(c3, 'needs-user-write-failure')[0].content.includes('适配器不可用回退待接写回失败'));
  assert(readOutbox(c3, 'needs-user-missing-cli-')[0].content.includes('CLI_MISSING'));

  // ④ STOPPED_BEFORE_CALL 回退待接写回失败 → write-failure + STOP 通知；旧 WAKE 保持派发中
  const c4 = makeCase('f3-stopped-rollback-fail');
  writeWake(c4, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包', task: '第 97 条', reason: '施工', note: 'STOP回退写失败' })}\n`);
  let renameCount4 = 0;
  const fake4 = createFakeAdapter({ name: 'fake', handler: async () => ({ errorType: 'STOPPED_BEFORE_CALL' }) });
  const r7 = await runOnce(runOpts(c4, {
    config: { enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } },
    adapterRegistry: { fake: fake4 },
    now: fixedNow('2026-12-19 18:45:00'),
    wakeHooks: { beforeRename: () => { renameCount4 += 1; if (renameCount4 === 2) throw new Error('rename-fail-stopped'); } },
  }));
  assert.strictEqual(r7.status, 'stopped');
  assert(readLines(c4)[0].status.startsWith('派发中 wake-scheduler '), 'STOP 回退写失败保持旧派发中');
  assert(listOutbox(c4).includes('needs-user-write-failure.md'));
  assert(readOutbox(c4, 'needs-user-write-failure')[0].content.includes('STOPPED_BEFORE_CALL 回退待接写回失败'));
  assert(readOutbox(c4, 'needs-user-stop')[0].content.includes('WAKE.STOP'));
});

test('A12 --dry-run 只动临时副本、不碰真 WAKE/不写真实运行期目录', async () => {
  const c = makeCase('dryrun');
  writeWake(c, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包', note: 'dryrun 原行' })}\n`);
  const before = shaFile(c.wakePath);
  const fake = createFakeAdapter({ name: 'fake', handler: async () => ({ ok: true, exitCode: 0 }) });
  const res = await runOnce({
    dryRun: true,
    keepDryRunTemp: true,
    projectRoot: ROOT,
    wakePath: c.wakePath,
    stopPath: c.stopPath,
    statePath: c.statePath,
    logsDir: c.logsDir,
    outboxDir: c.outboxDir,
    schedulerLockPath: c.schedulerLockPath,
    config: baseConfig({ enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } }),
    adapterRegistry: { fake },
    now: fixedNow('2026-12-19 18:45:00'),
  });
  assert.strictEqual(res.dryRun, true);
  assert.strictEqual(res.status, 'awaiting_receipt');
  assert.strictEqual(res.simulated.globalAttempts, 1);
  assert.strictEqual(shaFile(c.wakePath), before, 'dry-run 真 WAKE 零修改');
  assert.strictEqual(fs.existsSync(c.statePath), false, 'dry-run 不写真实 state');
  assert.strictEqual(fs.existsSync(c.logsDir), false, 'dry-run 不写真实 logs');
  assert.strictEqual(fs.existsSync(c.outboxDir), false, 'dry-run 不写真实 outbox');
  assert.strictEqual(fs.existsSync(c.schedulerLockPath), false, 'dry-run 不写真实 scheduler.lock');
});

// ============================================================
// P2：豆包适配器 / 最小 env / 行级 allowlist / 进程树 / 脱敏
// ============================================================
test('P2 安全：最小 env 固定为六项+LOCALAPPDATA，不含凭据/全 env/USERPROFILE/APPDATA', async () => {
  const oldLocal = process.env.LOCALAPPDATA;
  const oldSecret = process.env.P2_SECRET_TOKEN;
  process.env.LOCALAPPDATA = oldLocal || path.join(TMP_ROOT, 'fake-localappdata');
  process.env.P2_SECRET_TOKEN = 'P2-TOP-SECRET-TOKEN';
  try {
    const env = minimalEnv({ DOUBAO_CLI_NO_UPDATE_CHECK: '1' }, ['LOCALAPPDATA']);
    const allowed = new Set([...adapterLib.BASE_ENV_ALLOWLIST, 'LOCALAPPDATA', 'DOUBAO_CLI_NO_UPDATE_CHECK']);
    for (const k of Object.keys(env)) assert(allowed.has(k), `最小 env 出现未允许键: ${k}`);
    assert.strictEqual(env.LOCALAPPDATA, process.env.LOCALAPPDATA);
    assert.strictEqual(env.DOUBAO_CLI_NO_UPDATE_CHECK, '1');
    assert(!('P2_SECRET_TOKEN' in env), '不得继承秘密环境变量');
    assert(!('USERPROFILE' in env), '未实测必要前不预放行 USERPROFILE');
    assert(!('APPDATA' in env), '未实测必要前不预放行 APPDATA');

    const ad = createDoubaoAdapter({
      projectRoot: ROOT,
      nodePath: process.execPath,
      runCjsPath: path.join(TMP_ROOT, 'fake-run.cjs'),
      packageJsonPath: path.join(TMP_ROOT, 'fake-package.json'),
      nativeExePath: path.join(TMP_ROOT, 'fake-doubao.exe'),
      permissionMode: 'ask_risky',
    });
    const adKeys = Object.keys(ad.env);
    assert(adKeys.includes('LOCALAPPDATA'));
    assert(adKeys.includes('DOUBAO_CLI_NO_UPDATE_CHECK'));
    assert(!adKeys.includes('P2_SECRET_TOKEN'));
    assert(!adKeys.includes('USERPROFILE'));
    assert(!adKeys.includes('APPDATA'));
  } finally {
    if (oldLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocal;
    if (oldSecret === undefined) delete process.env.P2_SECRET_TOKEN; else process.env.P2_SECRET_TOKEN = oldSecret;
  }
});

test('P2 豆包适配器：绝对 node+run.cjs、版本 2.41.1、argv 固定无 bypass、缺失/版本不符不可用', async () => {
  const args = doubaoLib.buildDoubaoArgs(ROOT, 'ask_risky');
  assert.deepStrictEqual(args, ['-C', ROOT, '--permission-mode', 'ask_risky', '--json', '-p', '-']);
  assert(!args.includes(doubaoLib.FORBIDDEN_BYPASS_FLAG));
  assert.throws(() => doubaoLib.buildDoubaoArgs('relative-root', 'ask_risky'));
  assert.throws(() => doubaoLib.buildDoubaoArgs(ROOT, '--dangerously-bypass-approvals-and-sandbox'));

  const dir = path.join(TMP_ROOT, 'p2-doubao-fixture');
  fs.mkdirSync(dir, { recursive: true });
  const fakeRun = path.join(dir, 'run.cjs');
  const fakePkg = path.join(dir, 'package.json');
  const fakeNative = path.join(dir, 'doubao.exe');
  fs.writeFileSync(fakeRun, '// fake run.cjs', 'utf8');
  fs.writeFileSync(fakeNative, 'fake native', 'utf8');
  fs.writeFileSync(fakePkg, JSON.stringify({ version: '2.41.1' }), 'utf8');
  const base = { nodePath: process.execPath, runCjsPath: fakeRun, packageJsonPath: fakePkg, nativeExePath: fakeNative };
  assert.strictEqual(doubaoLib.checkDoubaoPreflight({ ...base, expectedVersion: '2.41.1' }).available, true);
  const mismatch = doubaoLib.checkDoubaoPreflight({ ...base, expectedVersion: '0.0.0' });
  assert.strictEqual(mismatch.available, false);
  assert.strictEqual(mismatch.reason, 'CLI_VERSION_MISMATCH');
  const missing = doubaoLib.checkDoubaoPreflight({ ...base, nodePath: path.join(dir, 'missing-node.exe') });
  assert.strictEqual(missing.available, false);
  assert.strictEqual(missing.reason, 'CLI_MISSING');

  const ad = createDoubaoAdapter({ projectRoot: ROOT, ...base, expectedVersion: '2.41.1', permissionMode: 'ask_risky' });
  assert.strictEqual(ad.command, process.execPath);
  assert.strictEqual(ad.args[0], fakeRun);
  assert(ad.args.includes('-C') && ad.args.includes(ROOT));
  assert(!ad.args.includes(doubaoLib.FORBIDDEN_BYPASS_FLAG));
  assert(!ad.args.includes('always_allow'));
  assert.strictEqual(ad.isAvailable().available, true);
  const badAd = createDoubaoAdapter({ projectRoot: ROOT, ...base, expectedVersion: '0.0.0' });
  assert.strictEqual(badAd.isAvailable().available, false);
  assert.strictEqual(badAd.isAvailable().reason, 'CLI_VERSION_MISMATCH');

  const reg = schedLib.buildHardcodedAdapterRegistry({
    agents: { 豆包: { adapter: 'doubao' } },
    adapters: { doubao: { kind: 'doubao-cli', version: '2.41.1' } },
  }, ROOT);
  assert(reg.doubao, '已登记 doubao-cli 时硬编码注册表应构造 doubao 适配器');
  assert.strictEqual(reg.doubao.permissionMode, 'ask_risky', '默认不得自动下发 always_allow');
  assert(!reg.doubao.args.includes('always_allow'));
  assert(!reg.doubao.args.includes(doubaoLib.FORBIDDEN_BYPASS_FLAG));
  const reg2 = schedLib.buildHardcodedAdapterRegistry({ agents: {}, adapters: { doubao: { kind: 'evil-cli' } } }, ROOT);
  assert.deepStrictEqual(Object.keys(reg2), [], '未登记/非法 kind 不得构造适配器');
});

test('P2 A5 行级隔离：p2OnlyKey 只放行指定 key，其它合法待接/无适配器目标零副作用；null 恢复原行为；预检恰一条', async () => {
  const c = makeCase('p2-allowlist');
  const other = mkLine({ time: '2026-12-19 18:30:00', task: '第 97 条-OTHER', target: '施工方(豆包)', reason: '施工', note: 'other' });
  const target = mkLine({ time: '2026-12-19 18:30:01', task: '第 97 条-P2-SMOKE-1', target: '施工方(豆包)', reason: '施工', note: 'p2' });
  const trae = mkLine({ time: '2026-12-19 18:30:02', task: '第 97 条-OTHER-TRAE', target: '评审方(Trae)', reason: '评审', note: 'trae-no-adapter' });
  writeWake(c, [other, target, trae].join('\n') + '\n');
  const parsed = readLines(c);
  const targetKey = parsed[1].key;
  assert.strictEqual(targetKey, '第 97 条-P2-SMOKE-1|施工|施工方(豆包)');
  const cfg = baseConfig({
    enabledAfter: '2026-12-19 18:00:00',
    p2OnlyKey: targetKey,
    agents: { 豆包: { adapter: 'fake' }, Trae: { adapter: null } },
  });
  const rep = buildReport({ wakePath: c.wakePath, config: cfg, now: fixedNow('2026-12-19 18:45:00') });
  assert.strictEqual(rep.p2Precheck.active, true);
  assert.strictEqual(rep.p2Precheck.ready, true);
  assert.strictEqual(rep.p2Precheck.pendingInScope, 1);
  assert.strictEqual(rep.p2Precheck.eligibleCount, 1);
  assert.deepStrictEqual(rep.p2Precheck.eligibleLineNos, [2]);
  assert(formatReport(rep).includes('就绪（合法可派集合恰为受控行 1 条）'));

  let prompts = 0;
  const fake = createFakeAdapter({
    name: 'fake',
    handler: async (ctx) => {
      prompts += 1;
      assert(ctx.prompt.includes('第 97 条-P2-SMOKE-1'));
      mutateWakeStatus(c.wakePath, ctx.taskLineNo, '已接');
      return { ok: true, exitCode: 0 };
    },
  });
  const res = await runOnce(runOpts(c, {
    config: cfg,
    adapterRegistry: { fake },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(res.status, 'success');
  assert.strictEqual(res.lineNo, 2);
  assert.strictEqual(prompts, 1);
  const after = readLines(c);
  assert.strictEqual(after[0].raw, parsed[0].raw, '非白名单合法待接行字节不变');
  assert.strictEqual(after[0].status, '待接');
  assert.strictEqual(after[1].status, '已接');
  assert.strictEqual(after[2].raw, parsed[2].raw, '无适配器目标行不得被触发 E9 改行');
  assert.strictEqual(after[2].status, '待接');
  assert.deepStrictEqual(listOutbox(c), [], '白名单外不得生成 E9/失败等 outbox');
  const st = readState(c);
  assert.strictEqual(st.agents.豆包.attempts, 1);
  assert.strictEqual(st.agents.Trae, undefined);

  // 同键两条待接：预检不得宣称就绪
  const cm = makeCase('p2-allowlist-multi');
  const dup1 = mkLine({ time: '2026-12-19 18:30:00', task: '第 97 条-P2-SMOKE-DUP', target: '施工方(豆包)', reason: '施工', note: 'dup1' });
  const dup2 = mkLine({ time: '2026-12-19 18:30:01', task: '第 97 条-P2-SMOKE-DUP', target: '施工方(豆包)', reason: '施工', note: 'dup2' });
  writeWake(cm, `${dup1}\n${dup2}\n`);
  const dupKey = readLines(cm)[0].key;
  const repM = buildReport({ wakePath: cm.wakePath, config: baseConfig({ enabledAfter: '2026-12-19 18:00:00', p2OnlyKey: dupKey }), now: fixedNow('2026-12-19 18:45:00') });
  assert.strictEqual(repM.p2Precheck.pendingInScope, 2);
  assert.strictEqual(repM.p2Precheck.ready, false);

  // p2OnlyKey=null 恢复原 P1 行为：最早合法待接行被派发
  const c2 = makeCase('p2-null');
  writeWake(c2, `${other}\n${target}\n`);
  const before2 = readLines(c2);
  const fake2 = createFakeAdapter({
    name: 'fake',
    handler: async (ctx) => {
      mutateWakeStatus(c2.wakePath, ctx.taskLineNo, '已接');
      return { ok: true, exitCode: 0 };
    },
  });
  const res2 = await runOnce(runOpts(c2, {
    config: baseConfig({ enabledAfter: '2026-12-19 18:00:00', p2OnlyKey: null, agents: { 豆包: { adapter: 'fake' } } }),
    adapterRegistry: { fake: fake2 },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(res2.status, 'success');
  assert.strictEqual(res2.lineNo, 1);
  const after2 = readLines(c2);
  assert.strictEqual(after2[0].status, '已接');
  assert.strictEqual(after2[1].raw, before2[1].raw);
});

test('P2 A2/A5 错误：缺失/版本不符/未知 adapter 走 E9 通知，行保持待接且不计次', async () => {
  const c = makeCase('p2-e9-mismatch');
  writeWake(c, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包', note: '版本不符' })}\n`);
  const badFake = createFakeAdapter({ name: 'doubao', available: false, unavailableReason: 'CLI_VERSION_MISMATCH' });
  const res = await runOnce(runOpts(c, {
    config: baseConfig({ enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'doubao' } } }),
    adapterRegistry: { doubao: badFake },
    now: fixedNow('2026-12-19 18:45:00'),
  }));
  assert.strictEqual(res.status, 'fallback');
  assert.strictEqual(readLines(c)[0].status, '待接');
  assert.strictEqual((readState(c).agents.豆包 || {}).attempts || 0, 0);
  assert(readOutbox(c, 'needs-user-missing-cli')[0].content.includes('CLI_VERSION_MISMATCH'));

  const c2 = makeCase('p2-e9-ghost');
  writeWake(c2, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包', note: '未知 adapter' })}\n`);
  const opts2 = runOpts(c2, {
    config: baseConfig({ enabledAfter: '2026-12-19 18:00:00', adapters: {}, agents: { 豆包: { adapter: 'ghost' } } }),
    now: fixedNow('2026-12-19 18:45:00'),
  });
  delete opts2.adapterRegistry; // 走 buildContext 硬编码注册表路径
  const res2 = await runOnce(opts2);
  assert.strictEqual(res2.status, 'fallback');
  assert.strictEqual(readLines(c2)[0].status, '待接');
  assert(readOutbox(c2, 'needs-user-missing-cli')[0].content.includes('ADAPTER_NOT_REGISTERED'));
});

test('P2 A9 日志脱敏：exit0 有 JSON 无回执仍留派发中；日志不含 prompt/原话/凭据/stdout 全文', async () => {
  const c = makeCase('p2-redact');
  const secretNote = '原话口令 P2-SECRET-NOTE-9931';
  const secretEnv = 'sk-test-secret-123456';
  process.env.P2_API_KEY = secretEnv;
  try {
    writeWake(c, `${mkLine({ time: '2026-12-19 18:30:00', target: '豆包', note: secretNote })}\n`);
    const fake = createFakeAdapter({
      name: 'fake',
      handler: async () => ({ ok: true, exitCode: 0, jsonParsed: true, stdout: JSON.stringify({ type: 'result', result: secretNote }) }),
    });
    const res = await runOnce(runOpts(c, {
      config: baseConfig({ enabledAfter: '2026-12-19 18:00:00', agents: { 豆包: { adapter: 'fake' } } }),
      adapterRegistry: { fake },
      now: fixedNow('2026-12-19 18:45:00'),
    }));
    assert.strictEqual(res.status, 'awaiting_receipt');
    assert(readLines(c)[0].status.startsWith('派发中 wake-scheduler '));
    const logs = readLogs(c);
    assert(!logs.includes(secretNote), '日志不得出现备注/原话');
    assert(!logs.includes(secretEnv), '日志不得出现环境凭据');
    assert(!logs.includes('"result"'), '日志不得记录 stdout 全文');
    assert(!logs.includes('已完成'), '日志不得记录适配器 stdout 文本');
  } finally {
    delete process.env.P2_API_KEY;
  }
});

test('P2 B6 进程树超时：taskkill /T 杀 node 父子，整树确认才 killedConfirmed，无孤儿无晚写回', async () => {
  if (process.platform !== 'win32') return;
  const dir = path.join(TMP_ROOT, 'p2-tree-probe');
  fs.mkdirSync(dir, { recursive: true });
  const pidFile = path.join(dir, 'grandchild.pid');
  const lateFile = path.join(dir, 'late.txt');
  const childPath = path.join(dir, 'grandchild.js');
  const parentPath = path.join(dir, 'parent.js');
  fs.writeFileSync(childPath, `const fs=require('fs'); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(()=>{ fs.writeFileSync(${JSON.stringify(lateFile)}, 'LATE'); }, 1800); setInterval(()=>{}, 1000);`, 'utf8');
  fs.writeFileSync(parentPath, `const {spawn}=require('child_process'); spawn(process.execPath, [${JSON.stringify(childPath)}], {stdio:'ignore'}); setInterval(()=>{}, 1000);`, 'utf8');
  const adapter = createWhitelistedCliAdapter({
    name: 'tree-probe',
    command: process.execPath,
    args: [parentPath],
    timeoutMs: 600,
  });
  let gpid = 0;
  try {
    const res = await adapter.invoke({ prompt: 'x', cwd: dir, timeoutMs: 600 });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.timedOut, true);
    assert.strictEqual(res.errorType, 'TIMEOUT');
    assert.strictEqual(res.treeKillOk, true, 'Windows 超时应由 taskkill /T 成功终止整树');
    assert.strictEqual(res.killedConfirmed, true);
    assert(fs.existsSync(pidFile), '孙进程应已写出 PID');
    gpid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert(Number.isInteger(gpid) && gpid > 0);
    let alive = false;
    try { process.kill(gpid, 0); alive = true; } catch (_) { alive = false; }
    assert.strictEqual(alive, false, '超时后孙进程不得继续存活');
    await new Promise((r) => setTimeout(r, 1700));
    assert.strictEqual(fs.existsSync(lateFile), false, '被杀进程树不得出现晚写回');
  } finally {
    if (gpid > 0) {
      let alive = false;
      try { process.kill(gpid, 0); alive = true; } catch (_) { alive = false; }
      if (alive) adapterLib.terminateProcessTree({ pid: gpid });
    }
  }
});

test('A8/A9 配置默认值/无 secret/静态边界（不改业务、不联网、不 require 业务模块）', async () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'scheduler', 'config.json'), 'utf8'));
  assert.strictEqual(cfg.enabledAfter, null);
  assert.strictEqual(cfg.p2OnlyKey, null);
  assert.strictEqual(cfg.perAgentDailyLimit, 30);
  assert.strictEqual(cfg.globalDailyLimit, 80);
  assert.strictEqual(cfg.consecutiveFailureLimit, 5);
  assert.strictEqual(cfg.maxConcurrentDispatch, 1);
  assert.strictEqual(cfg.pollIntervalSec, 60);
  assert.strictEqual(cfg.WAKE_DISPATCH_TIMEOUT_MIN, 10);
  assert.strictEqual(cfg.WAKE_CLAIM_TTL_MIN, 30);
  assert.deepStrictEqual(cfg.adapters, { doubao: { kind: 'doubao-cli', version: '2.41.1' } });
  assert.strictEqual(cfg.agents.豆包.adapter, 'doubao');
  for (const name of ['Trae', 'WorkBuddy', 'dsh']) {
    assert.strictEqual(cfg.agents[name].adapter, null, 'P2 只接豆包单家，其它家适配器必须保持 null');
  }
  const cfgText = JSON.stringify(cfg);
  assert(!/(api[_-]?key|password|secret|bearer|sk-[a-z0-9]{6,})/i.test(cfgText), 'config 不得含 secret 字段');
  assert(!/"(command|args|env|cwd|path)"/.test(cfgText), 'config.adapters 不得含命令/路径/env');
  assert.throws(() => schedLib.validateConfig({ ...cfg, maxConcurrentDispatch: 2 }), (e) => e && e.code === 'CONFIG_INVALID');
  assert.throws(() => schedLib.validateConfig({ ...cfg, enabledAfter: 'not-a-time' }), (e) => e && e.code === 'CONFIG_INVALID');
  assert.throws(() => schedLib.validateConfig({ ...cfg, p2OnlyKey: 123 }), (e) => e && e.code === 'CONFIG_INVALID');
  assert.throws(() => schedLib.validateConfig({ ...cfg, adapters: { doubao: { kind: 'doubao-cli', command: 'x' } } }), (e) => e && e.code === 'CONFIG_INVALID');

  const files = [
    path.join(ROOT, 'scheduler', 'wake_scheduler.js'),
    path.join(ROOT, 'scheduler', 'wake-store.js'),
    path.join(ROOT, 'scheduler', 'cli-adapters', 'index.js'),
    path.join(ROOT, 'scheduler', 'cli-adapters', 'doubao.js'),
    path.join(ROOT, 'scheduler', 'config.json'),
  ];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const forbidden of ["require('axios')", 'require("axios")', "require('http')", "require('https')", "require('../lib", "require('../server", "require('../routes", "require('../public", 'fetch(', 'XMLHttpRequest']) {
      assert(!src.includes(forbidden), `${path.basename(f)} 不得出现: ${forbidden}`);
    }
  }
});

// ============================================================
// 运行器
// ============================================================
(async () => {
  let pass = 0;
  let fail = 0;
  for (const t of tests) {
    try {
      await t.fn();
      pass += 1;
      console.log(`  [✅ 通过] ${t.name}`);
    } catch (e) {
      fail += 1;
      console.error(`  [❌ 失败] ${t.name}`);
      console.error(`      ${e && e.stack ? e.stack.split('\n').slice(0, 8).join('\n      ') : e}`);
    }
  }
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  console.log(`\nWAKE 调度器守卫：通过 ${pass}/${tests.length}，失败 ${fail}`);
  if (fail > 0) process.exitCode = 1;
})();