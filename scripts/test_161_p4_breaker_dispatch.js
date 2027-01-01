'use strict';
/**
 * 第161条 P4：熔断必须接进真实 dispatchBatch 发送批处理。
 * 直接调用发送函数并使用临时 RunnerState/Journal/Metrics/BreakerStore，
 * 不访问网络、不启动 3005、不真实外发考卷。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { dispatchBatch } = require('./exam_runner');
const { RunnerState } = require('../lib/examRunnerState');
const { RunnerJournal } = require('../lib/examRunnerJournal');
const { RunnerMetrics } = require('../lib/examRunnerMetrics');
const { BreakerStore } = require('../lib/examEmergencyBreaker');
const Pass = require('../lib/examRunnerPass');

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'r161-p4-breaker-'));
}

function task(examId, extra = {}) {
  return {
    examId,
    moduleId: 'M023',
    operatingDate: '2027-01-04',
    platformKey: 'wb-desktop',
    accountKey: 'acct-a',
    ...extra,
  };
}

function failingTransport(code) {
  return {
    calls: 0,
    async send() {
      this.calls += 1;
      throw Object.assign(new Error(code), { code });
    },
  };
}

async function runCatchUpPassBlocksBeforeTransport() {
  const root = tmpRoot();
  try {
    const state = new RunnerState({ dir: path.join(root, 'state') });
    const journal = new RunnerJournal(path.join(root, 'journal'));
    const metrics = new RunnerMetrics(path.join(root, 'metrics'));
    const breaker = new BreakerStore({ root });
    breaker.recordSignal({ platformKey: 'wb-desktop', accountKey: 'acct-pass', signal: 'CAPTCHA_REQUIRED', at: '2027-01-01T20:14:00+08:00' });
    breaker.recordSignal({ platformKey: 'wb-desktop', accountKey: 'acct-pass', signal: 'CAPTCHA_REQUIRED', at: '2027-01-01T20:15:00+08:00' });

    const examId = 'M023-601318-20270101-1530';
    const rel = 'exam/run/papers/2027-01-01/' + examId + '.md';
    const markdown = '# M023 测试卷\n\n## 随附材料\n\n### 1. 行情材料\n\n测试材料。\n';
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), markdown, 'utf8');
    const paper = { examId, moduleId: 'M023', state: '已出卷', renderedRelPath: rel };
    const meta = {
      examId, moduleId: 'M023', operatingDate: '2027-01-01', renderedRelPath: rel,
      paperSha256: require('crypto').createHash('sha256').update(markdown).digest('hex'),
      takerPlatform: 'wb-desktop', accountKey: 'acct-pass',
    };
    let dispatchCalls = 0;
    const result = await Pass.runCatchUpPass({
      root,
      now: '2027-01-01T20:16:00+08:00',
      maxTasks: 1,
      config: { firstOperatingDate: '2027-01-01', runner: {}, scheduler: {} },
      gate: { ok: true, transportAllowed: true, sendAllowed: true, lateBootCatchUp: true },
      tasks: [{ examId, moduleId: 'M023', operatingDate: '2027-01-01', accountKey: 'acct-pass', meta, paper }],
      ops: { store: { read: () => paper }, readPaperMeta: () => meta },
      state, journal, metrics, breaker,
      getTransport: async () => { throw new Error('breaker open must not construct transport'); },
      dispatchBatch: async () => { dispatchCalls += 1; throw new Error('breaker open must not dispatch'); },
    });
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'authorized');
    assert.equal(result.sent, 0);
    assert.equal(dispatchCalls, 0);
    assert.equal(result.processed.length, 1);
    assert.equal(result.processed[0].code, 'BREAKER_OPEN_MANUAL_OR_EMERGENCY_ONLY');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  assert.equal(
    Pass.resolveAccountKey({ descriptor: { targetLane: 'chatgpt-D' }, meta: {}, rs: {}, cfg: { platforms: [] }, platform: 'chatgpt' }),
    'chatgpt-D',
    'targetLane 可作为配置化账号/通道键',
  );
  assert.equal(
    Pass.resolveBreakerThreshold({ opts: {}, cfg: { emergency: { breakerThreshold: 4 } } }),
    4,
    '支持 emergency.breakerThreshold 配置',
  );
  assert.equal(
    Pass.resolveBreakerThreshold({ opts: { breakerThreshold: 5 }, cfg: { breakerThreshold: 4 } }),
    5,
    '注入阈值优先于配置',
  );
  assert.equal(
    Pass.resolveAccountKey({
      descriptor: { accountKey: 'explicit' },
      meta: { targetLane: 'lane-meta' },
      rs: { accountKey: 'rs' },
      cfg: { accountKey: 'cfg', platforms: [{ id: 'x', accountKey: 'pf' }] },
      platform: 'x',
    }),
    'explicit',
    '显式 accountKey 优先级最高',
  );
  await runCatchUpPassBlocksBeforeTransport();
  const root = tmpRoot();
  try {
    const state = new RunnerState({ dir: path.join(root, 'state') });
    const journal = new RunnerJournal(path.join(root, 'journal'));
    const metrics = new RunnerMetrics(path.join(root, 'metrics'));
    const breaker = new BreakerStore({ root });
    const base = { state, journal, metrics, breaker, now: '2027-01-01T20:10:00+08:00' };

    // 1) 同一账号连续两次明确验证码风控：第二次后开闸，第三次在发送 IO 前跳过。
    const t1 = failingTransport('CAPTCHA_REQUIRED');
    const r1 = await dispatchBatch({ ...base, transport: t1, tasks: [task('M023-601318-20270104-1530')] });
    assert.equal(r1.results[0].status, 'failed_before_send');
    assert.equal(breaker.get('wb-desktop', 'acct-a').consecutiveRisk, 1);
    assert.equal(breaker.isOpen('wb-desktop', 'acct-a'), false);

    const t2 = failingTransport('CAPTCHA_REQUIRED');
    const r2 = await dispatchBatch({ ...base, transport: t2, tasks: [task('M023-600519-20270104-1530')] });
    assert.equal(r2.results[0].status, 'failed_before_send');
    assert.equal(breaker.isOpen('wb-desktop', 'acct-a'), true);
    assert.equal(breaker.get('wb-desktop', 'acct-a').dispatchMode, 'manual_or_emergency_only');

    const t3 = failingTransport('CAPTCHA_REQUIRED');
    const r3 = await dispatchBatch({ ...base, transport: t3, tasks: [task('M023-000001-20270104-1530')] });
    assert.equal(r3.results[0].skipped, true);
    assert.equal(r3.results[0].code, 'BREAKER_OPEN_MANUAL_OR_EMERGENCY_ONLY');
    assert.equal(t3.calls, 0, '开闸后不得调用 transport.send');
    const blockedState = state.read('M023-000001-20270104-1530') || {};
    assert.notEqual(blockedState.sendStatus, 'send_started', '熔断跳过不得落 send_started');
    assert.equal(blockedState.attemptId || null, null, '熔断跳过不得生成发送 attempt');

    // 2) 业务等待/IO 前普通失败不计入账号风控。
    const normalRoot = tmpRoot();
    try {
      const normalBreaker = new BreakerStore({ root: normalRoot });
      const normalState = new RunnerState({ dir: path.join(normalRoot, 'state') });
      const normalJournal = new RunnerJournal(path.join(normalRoot, 'journal'));
      const normalMetrics = new RunnerMetrics(path.join(normalRoot, 'metrics'));
      const normalTransport = failingTransport('SEND_FAILED_BEFORE_IO');
      const rn = await dispatchBatch({
        state: normalState, journal: normalJournal, metrics: normalMetrics, breaker: normalBreaker,
        now: '2027-01-01T20:11:00+08:00', transport: normalTransport,
        tasks: [task('M023-600000-20270104-1530', { accountKey: 'acct-normal' })],
      });
      assert.equal(rn.results[0].status, 'failed_before_send');
      assert.equal(rn.results[0].breaker.ignored, true);
      assert.equal(normalBreaker.isOpen('wb-desktop', 'acct-normal'), false);
      assert.equal(normalBreaker.get('wb-desktop', 'acct-normal').consecutiveRisk || 0, 0);
    } finally {
      fs.rmSync(normalRoot, { recursive: true, force: true });
    }

    // 3) 发送后才出现验证码：记录熔断信号，但状态仍是 unknown_after_send，禁止自动重发。
    const afterRoot = tmpRoot();
    try {
      const afterBreaker = new BreakerStore({ root: afterRoot });
      const afterState = new RunnerState({ dir: path.join(afterRoot, 'state') });
      const afterJournal = new RunnerJournal(path.join(afterRoot, 'journal'));
      const afterMetrics = new RunnerMetrics(path.join(afterRoot, 'metrics'));
      const afterTransport = failingTransport('CAPTCHA_REQUIRED_AFTER_SEND');
      const examId = 'M023-601318-20270105-1530';
      const ra = await dispatchBatch({
        state: afterState, journal: afterJournal, metrics: afterMetrics, breaker: afterBreaker,
        now: '2027-01-01T20:12:00+08:00', transport: afterTransport, tasks: [task(examId, { accountKey: 'acct-after' })],
      });
      assert.equal(ra.results[0].status, 'unknown_after_send');
      assert.equal(ra.results[0].breaker.signal, 'CAPTCHA_REQUIRED');
      assert.equal(afterState.canSend(examId).ok, false);
      assert.equal(afterState.canSend(examId).code, 'UNKNOWN_AFTER_SEND');
      const retryTransport = { calls: 0, async send() { this.calls += 1; return { ok: true }; } };
      const retry = await dispatchBatch({
        state: afterState, journal: afterJournal, metrics: afterMetrics, breaker: afterBreaker,
        now: '2027-01-01T20:13:00+08:00', transport: retryTransport, tasks: [task(examId, { accountKey: 'acct-after' })],
      });
      assert.equal(retry.results[0].skipped, true);
      assert.equal(retryTransport.calls, 0);
    } finally {
      fs.rmSync(afterRoot, { recursive: true, force: true });
    }

    // 4) 不同账号隔离；用户凭明确恢复原话和锚点恢复后才可继续自动派发。
    const otherTransport = { calls: 0, async send() { this.calls += 1; return { ok: true, receipt: { dispatchId: 'd-other' } }; } };
    const other = await dispatchBatch({ ...base, transport: otherTransport, tasks: [task('M023-600002-20270104-1530', { accountKey: 'acct-b' })] });
    assert.equal(other.results[0].status, 'sent');
    assert.equal(otherTransport.calls, 1);

    // 5) 未开闸前，后续新发送真实成功可清零连续风险计数；开闸后不能靠普通成功回调自动关闸。
    const recoverExam = 'M023-600003-20270104-1530';
    const rateLimited = failingTransport('CAPTCHA_REQUIRED');
    const rr1 = await dispatchBatch({ ...base, transport: rateLimited, tasks: [task(recoverExam, { accountKey: 'acct-recover' })] });
    assert.equal(rr1.results[0].status, 'failed_before_send');
    assert.equal(breaker.get('wb-desktop', 'acct-recover').consecutiveRisk, 1);
    const recoverOk = { calls: 0, async send() { this.calls += 1; return { ok: true, receipt: { dispatchId: 'd-recover' } }; } };
    const rr2 = await dispatchBatch({ ...base, transport: recoverOk, tasks: [task(recoverExam, { accountKey: 'acct-recover' })] });
    assert.equal(rr2.results[0].status, 'sent');
    assert.equal(rr2.results[0].breaker.changed, true);
    assert.equal(breaker.get('wb-desktop', 'acct-recover').consecutiveRisk, 0);

    assert.throws(() => breaker.userResume({ platformKey: 'wb-desktop', accountKey: 'acct-a' }), /USER_RESUME_QUOTE_REQUIRED/);
    breaker.userResume({
      platformKey: 'wb-desktop',
      accountKey: 'acct-a',
      userQuote: '我已经完成验证，恢复这个账号自动发送',
      anchor: 'manual-user-confirmation:2027-01-01T20:20+08:00',
      at: '2027-01-01T20:20:00+08:00',
    });
    assert.equal(breaker.isOpen('wb-desktop', 'acct-a'), false);
    const resumedTransport = { calls: 0, async send() { this.calls += 1; return { ok: true, receipt: { dispatchId: 'd-resume' } }; } };
    const resumed = await dispatchBatch({ ...base, transport: resumedTransport, tasks: [task('M023-000003-20270104-1530')] });
    assert.equal(resumed.results[0].status, 'sent');
    assert.equal(resumedTransport.calls, 1);

    // 6) 阈值可由构造参数/环境配置覆盖；非法值回落到工程默认 2。
    const thresholdRoot = tmpRoot();
    try {
      const thresholdBreaker = new BreakerStore({ root: thresholdRoot, threshold: 3 });
      thresholdBreaker.recordError({ platformKey: 'p', accountKey: 'a', code: 'RATE_LIMITED' });
      thresholdBreaker.recordError({ platformKey: 'p', accountKey: 'a', code: 'RATE_LIMITED' });
      assert.equal(thresholdBreaker.isOpen('p', 'a'), false);
      thresholdBreaker.recordError({ platformKey: 'p', accountKey: 'a', code: 'RATE_LIMITED' });
      assert.equal(thresholdBreaker.isOpen('p', 'a'), true);
      assert.equal(new BreakerStore({ root: thresholdRoot, threshold: 999 }).threshold, 2);
    } finally {
      fs.rmSync(thresholdRoot, { recursive: true, force: true });
    }

    // 7) 开闸后的低风险试探恢复同样必须留用户原话和锚点。
    const probeRoot = tmpRoot();
    try {
      const probeBreaker = new BreakerStore({ root: probeRoot });
      probeBreaker.recordSignal({ platformKey: 'p', accountKey: 'probe', signal: 'RATE_LIMITED' });
      probeBreaker.recordSignal({ platformKey: 'p', accountKey: 'probe', signal: 'RATE_LIMITED' });
      assert.throws(
        () => probeBreaker.lowRiskProbeSuccess({ platformKey: 'p', accountKey: 'probe' }),
        /USER_RESUME_QUOTE_REQUIRED/,
      );
      assert.throws(
        () => probeBreaker.lowRiskProbeSuccess({ platformKey: 'p', accountKey: 'probe', userQuote: '授权试探' }),
        /USER_RESUME_ANCHOR_REQUIRED/,
      );
      assert.equal(probeBreaker.isOpen('p', 'probe'), true);
      probeBreaker.lowRiskProbeSuccess({
        platformKey: 'p',
        accountKey: 'probe',
        userQuote: '授权只发一个低风险小批',
        anchor: 'manual-probe:2027-01-01T20:30+08:00',
      });
      const saved = new BreakerStore({ root: probeRoot }).get('p', 'probe');
      assert.equal(saved.open, false);
      assert.equal(saved.probeQuote, '授权只发一个低风险小批');
      assert.equal(saved.probeAnchor, 'manual-probe:2027-01-01T20:30+08:00');
    } finally {
      fs.rmSync(probeRoot, { recursive: true, force: true });
    }

    console.log('test_161_p4_breaker_dispatch: dispatch/pass groups passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e && e.stack || e);
  process.exitCode = 1;
});
