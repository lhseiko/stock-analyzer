'use strict';
const T = require('./test_157_helpers');
const fs = require('fs');
const path = require('path');
const V = require('../lib/examV17');
const Ops = require('../lib/examV17Ops');
const CT = require('../lib/cnTradingCalendar');
const Auth = require('../lib/examRunnerAuth');
const Sched = require('../lib/examRunnerScheduler');

function readCfg(root) { return JSON.parse(fs.readFileSync(path.join(root, 'config', 'exam-runner.json'), 'utf8')); }
function stateFile(root, cfg) { return path.resolve(root, cfg.scheduler.schedulerStatePath); }
function writeState(root, cfg, st) { fs.mkdirSync(path.dirname(stateFile(root, cfg)), { recursive: true }); fs.writeFileSync(stateFile(root, cfg), JSON.stringify(st, null, 2)); }

T.test('timeline_order_tie_and_final_sweep', async () => {
  const root = T.tmp('sched1');
  try {
    T.copyConfigs(root);
    const cfg = readCfg(root);
    cfg.firstOperatingDate = '2026-12-31';
    writeState(root, cfg, { boundaryClosedThrough: '2026-12-24', preopenEvaluatedThrough: '2026-12-24', overflow: null, recentEvents: [] });
    const calls = [];
    const fakeOps = {
      _listPapers: () => [{ examId: 'M037-601318-20261228-1530', state: '已出卷' }],
      readPaperMeta: () => ({ validUntil: '2026-12-28 09:30:00' }),
      onBoundary: (d, o) => { calls.push({ type: 'boundary', d, at: o.now }); return { ok: true, errors: [], processed: [] }; },
      onPreopen: (d, o) => { calls.push({ type: 'preopen', d, at: o.now }); return { ok: true, evaluated: true, errors: [] }; },
      sweep: (n) => { calls.push({ type: 'sweep', at: new Date(n).toISOString() }); return { ok: true }; },
    };
    const r = Sched.executeCatchUp({ root, config: cfg, ops: fakeOps, now: '2026-12-28T10:00:00+08:00' });
    T.ok(r.ok === true && r.replayPending === false && !r.overflow, 'catch up ok: ' + JSON.stringify({ code: r.code, rp: r.replayPending }));
    // 12-25 09:00 boundary → 12-25 09:20 preopen(prev=12-24) → 12-28 09:00 boundary → 12-28 09:20 preopen(prev=12-25) → 12-28 09:30 TTL → 末尾 sweep(now)
    T.eq(calls.map((x) => x.type), ['boundary', 'preopen', 'boundary', 'preopen', 'sweep', 'sweep'], 'event order: ' + JSON.stringify(calls));
    T.eq(calls[0].d, '2026-12-25'); T.eq(calls[0].at, '2026-12-25T09:00:00+08:00');
    T.eq(calls[1].d, '2026-12-24'); T.eq(calls[1].at, '2026-12-25T09:20:00+08:00');
    T.eq(calls[2].d, '2026-12-28'); T.eq(calls[3].d, '2026-12-25');
    T.eq(calls[4].at, '2026-12-28T01:30:00.000Z', 'ttl event uses validUntil as now');
    T.eq(calls[5].at, '2026-12-28T02:00:00.000Z', 'final sweep uses now');
    const st = JSON.parse(fs.readFileSync(stateFile(root, cfg), 'utf8'));
    T.eq(st.boundaryClosedThrough, '2026-12-28'); T.eq(st.preopenEvaluatedThrough, '2026-12-28');
    // 同一时间戳：boundary → preopen → ttl（09:20 preopen 与 09:20 TTL 同刻）
    const st2 = { boundaryClosedThrough: '2026-12-24', preopenEvaluatedThrough: '2026-12-24', overflow: null };
    const tl = Sched.buildTimeline({ now: '2026-12-25T09:30:00+08:00', state: st2, config: cfg, ops: { _listPapers: () => [{ examId: 'x', state: '已出卷' }], readPaperMeta: () => ({ validUntil: '2026-12-25 09:20:00' }) } });
    T.eq(tl.timeline.map((e) => e.type), ['boundary', 'preopen', 'ttl'], 'tie order boundary preopen ttl');
  } finally { T.rm(root); }
});

T.test('preopen_failure_stops_set_and_no_sweep', async () => {
  const root = T.tmp('sched2');
  try {
    T.copyConfigs(root);
    const cfg = readCfg(root);
    writeState(root, cfg, { boundaryClosedThrough: '2026-12-24', preopenEvaluatedThrough: '2026-12-24', overflow: null });
    const calls = [];
    const fakeOps = {
      _listPapers: () => [],
      onBoundary: (d) => { calls.push('b:' + d); return { ok: true, errors: [] }; },
      onPreopen: (d) => { calls.push('p:' + d); return { ok: true, evaluated: false, code: 'PREOPEN_NOT_YET_DUE' }; },
      sweep: () => { calls.push('sweep'); return { ok: true }; },
    };
    // now=12-25 09:30：只应执行 12-25 boundary 后，在 12-25 preopen 失败停集合
    const r = Sched.executeCatchUp({ root, config: cfg, ops: fakeOps, now: '2026-12-25T09:30:00+08:00' });
    T.ok(r.ok === false && r.replayPending === true && r.code === 'PREOPEN_NOT_YET_DUE', 'preopen fail stops: ' + JSON.stringify({ code: r.code, rp: r.replayPending }));
    T.eq(calls, ['b:2026-12-25', 'p:2026-12-24'], 'no later events and no sweep');
    const st = JSON.parse(fs.readFileSync(stateFile(root, cfg), 'utf8'));
    T.eq(st.boundaryClosedThrough, '2026-12-25', 'boundary cursor advanced only for succeeded event');
    T.eq(st.preopenEvaluatedThrough, '2026-12-24', 'preopen cursor not advanced');
  } finally { T.rm(root); }
});

T.test('overflow_blocks_all_and_resume_requires_evidence', async () => {
  const root = T.tmp('sched3');
  try {
    T.copyConfigs(root);
    const cfg = readCfg(root);
    const store = new V.PaperStore(path.join(root, 'exam', 'papers', 'v17'));
    const ops = Ops.createV17Ops({ root, store, ledgerDir: path.join(root, 'exam', 'ledger') });
    const metaDir = path.join(root, 'exam', 'ledger', 'v17-paper-meta');
    fs.mkdirSync(metaDir, { recursive: true });
    store.createPaper({ examId: 'M037-601318-20261231-1530', moduleId: 'M037', routeId: 'M037-daily', scopeKey: '601318', tradeDate: '2026-12-31', priorityClass: 'normal' });
    fs.writeFileSync(path.join(metaDir, 'M037-601318-20261231-1530.json'), JSON.stringify({ examId: 'M037-601318-20261231-1530', moduleId: 'M037', operatingDate: '2026-12-31', validUntil: '2026-12-31 00:00:00' }));
    writeState(root, cfg, { boundaryClosedThrough: '2026-12-01', preopenEvaluatedThrough: '2026-12-31', overflow: null });
    let called = 0;
    const spyOps = Object.assign({}, ops, {
      onBoundary: () => { called++; return { ok: true, errors: [] }; },
      onPreopen: () => { called++; return { ok: true, evaluated: true, errors: [] }; },
      sweep: () => { called++; return { ok: true }; },
    });
    const r1 = Sched.executeCatchUp({ root, config: cfg, ops: spyOps, now: '2026-12-31T10:00:00+08:00' });
    T.ok(r1.ok === false && r1.code === 'CATCH_UP_OVERFLOW' && r1.overflow && r1.overflow.count > 10, 'overflow detected: ' + JSON.stringify(r1.overflow));
    T.eq(called, 0, 'no replay including ttl/sweep on overflow');
    T.eq(r1.eventsProcessed, [], 'no processed events');
    const stSaved = JSON.parse(fs.readFileSync(stateFile(root, cfg), 'utf8'));
    T.eq(stSaved.boundaryClosedThrough, '2026-12-01', 'state cursor unchanged');
    T.ok(stSaved.overflow && stSaved.overflow.limit === 10, 'overflow persisted');
    const r2 = Sched.executeCatchUp({ root, config: cfg, ops: spyOps, now: '2026-12-31T10:01:00+08:00' });
    T.ok(r2.code === 'CATCH_UP_OVERFLOW' && called === 0, 'persisted overflow blocks again');
    // resume 缺 ops 成功证据 → 拒绝，游标不动
    const resNo = ops.resumeCatchUp({ confirm: true, operatorId: 'op1', reason: 'test', now: '2026-12-31T10:00:00+08:00', idempotencyKey: 'resume-need-evidence' });
    T.ok(resNo.ok === false && resNo.code === 'RESUME_NOT_READY', 'resume without evidence refused: ' + JSON.stringify(resNo));
    T.eq(JSON.parse(fs.readFileSync(stateFile(root, cfg), 'utf8')).boundaryClosedThrough, '2026-12-01', 'resume no skip');
    // 逐日补齐证据：先补第一个待补交易日 12-02，resume 只推进一格，返回 RESUME_INCOMPLETE
    const days = [];
    let d = CT.nextTradingDay('2026-12-01');
    while (d && d <= '2026-12-31') { days.push(d); d = CT.nextTradingDay(d); }
    T.ok(days.length > 10, 'more than 10 pending days');
    T.ok(ops.onBoundary(days[0], { now: days[0] + 'T09:00:00+08:00' }).ok === true, 'evidence day1');
    const res1 = ops.resumeCatchUp({ confirm: true, operatorId: 'op1', reason: 'daily repair', now: '2026-12-31T10:00:00+08:00', idempotencyKey: 'resume-partial-1' });
    T.ok(res1.ok === false && res1.code === 'RESUME_INCOMPLETE' && res1.advanced.boundary.length === 1 && res1.advanced.boundary[0] === days[0], 'partial resume advances only evidenced day: ' + JSON.stringify(res1.advanced));
    const stMid = JSON.parse(fs.readFileSync(stateFile(root, cfg), 'utf8'));
    T.eq(stMid.boundaryClosedThrough, days[0], 'cursor advanced one day');
    T.ok(stMid.overflow && stMid.overflow.remaining.boundary.length === days.length - 1, 'remaining list recorded');
    // 补齐其余证据后 resume 清 overflow
    for (const day of days.slice(1)) T.ok(ops.onBoundary(day, { now: day + 'T09:00:00+08:00' }).ok === true, 'evidence ' + day);
    const res2 = ops.resumeCatchUp({ confirm: true, operatorId: 'op1', reason: 'daily repair', now: '2026-12-31T10:00:00+08:00', idempotencyKey: 'resume-partial-2' });
    T.ok(res2.ok === true && res2.overflow === null && res2.remaining.boundary.length === 0, 'resume clears overflow after all evidence: ' + JSON.stringify(res2));
    const stEnd = JSON.parse(fs.readFileSync(stateFile(root, cfg), 'utf8'));
    T.eq(stEnd.boundaryClosedThrough, '2026-12-31'); T.eq(stEnd.overflow, null);
  } finally { T.rm(root); }
});

T.test('b1_carry_over_two_boundaries_and_ttl_union', async () => {
  const root = T.tmp('sched4');
  try {
    T.copyConfigs(root);
    const store = new V.PaperStore(path.join(root, 'exam', 'papers', 'v17'));
    const ops = Ops.createV17Ops({ root, store, ledgerDir: path.join(root, 'exam', 'ledger') });
    const metaDir = path.join(root, 'exam', 'ledger', 'v17-paper-meta');
    fs.mkdirSync(metaDir, { recursive: true });
    const id = 'M006-601318-20261229-1530';
    const { paper } = store.createPaper({ examId: id, moduleId: 'M006', routeId: 'M006-daily', scopeKey: '601318', tradeDate: '2026-12-29', priorityClass: 'normal' });
    store.transition(id, '已出卷');
    store.transition(id, '作答中');
    fs.writeFileSync(path.join(metaDir, id + '.json'), JSON.stringify({ examId: id, moduleId: 'M006', operatingDate: '2026-12-29', priorityClass: 'normal', validUntil: '2027-01-05 09:15:00' }));
    const b1 = ops.onBoundary('2026-12-30', { now: '2026-12-30T09:00:00+08:00' });
    T.ok(b1.ok === true, 'boundary1 ok');
    T.eq(store.read(id).state, '待续跑', 'normal carried over');
    let os = ops.readOpsState(id);
    T.ok(os.carriedOver === true && os.carryOverDays === 1 && os.boundaryBranch === 'normal_carryover', 'carry day1: ' + JSON.stringify(os));
    const b2 = ops.onBoundary('2026-12-31', { now: '2026-12-31T09:00:00+08:00' });
    T.ok(b2.ok === true, 'boundary2 ok');
    T.eq(store.read(id).state, '未交卷', 'second boundary closes carry');
    os = ops.readOpsState(id);
    T.ok(os.reasonCodes.includes('CARRYOVER_EXPIRED'), 'CARRYOVER_EXPIRED recorded: ' + JSON.stringify(os.reasonCodes));
    T.ok(os.carryOverDays >= 1 && os.ttlExpired === false, 'carryDays preserved, no ttl');
    // TTL assertion 1：迟到 TTL（08:30）先行，terminal 后 boundary 跳过
    const id2 = 'M004-601318-20261230-1530';
    store.createPaper({ examId: id2, moduleId: 'M004', routeId: 'M004-daily', scopeKey: '601318', tradeDate: '2026-12-30', priorityClass: 'normal' });
    store.transition(id2, '已出卷');
    fs.writeFileSync(path.join(metaDir, id2 + '.json'), JSON.stringify({ examId: id2, moduleId: 'M004', operatingDate: '2026-12-30', priorityClass: 'normal', validUntil: '2026-12-31 08:30:00' }));
    const tl = Sched.buildTimeline({ now: '2026-12-31T09:00:00+08:00', state: { boundaryClosedThrough: '2026-12-30', preopenEvaluatedThrough: '2026-12-31', overflow: null }, config: readCfg(root), ops });
    T.eq(tl.timeline.map((e) => e.type), ['ttl', 'boundary'], 'ttl 08:30 before boundary 09:00');
    // 用真实 ops 按时间线执行：先 ttl 08:30 关闭，再 boundary 09:00 no-op
    const ttlR = ops.sweep(new Date('2026-12-31T08:30:00+08:00'));
    T.ok(ttlR.ok === true && ttlR.ttl.expired.includes(id2), 'ttl closed before boundary');
    T.eq(store.read(id2).state, '未交卷', 'ttl terminal');
    T.ok(ops.readOpsState(id2).ttlExpired === true, 'ttlExpired true');
    const bAfter = ops.onBoundary('2026-12-31', { now: '2026-12-31T09:00:00+08:00' });
    T.ok(bAfter.ok === true, 'boundary after terminal ok');
    T.eq(store.read(id2).history.filter((h) => h.to === '未交卷').length, 1, 'no duplicate close after terminal');
    // TTL assertion 2：ttlExpired=true 且仍待续跑时，边界输出 reasonCodes 并集含 TTL_EXPIRED
    const id3 = 'M006-601318-20261228-1530';
    store.createPaper({ examId: id3, moduleId: 'M006', routeId: 'M006-daily', scopeKey: '601318', tradeDate: '2026-12-28', priorityClass: 'normal' });
    store.transition(id3, '已出卷'); store.transition(id3, '作答中');
    store.write(Object.assign({}, store.read(id3), { state: '待续跑' }));
    fs.writeFileSync(path.join(metaDir, id3 + '.json'), JSON.stringify({ examId: id3, moduleId: 'M006', operatingDate: '2026-12-28', priorityClass: 'normal', validUntil: '2026-12-29 09:15:00' }));
    ops._writeOpsState(id3, { examId: id3, moduleId: 'M006', operatingDate: '2026-12-28', carriedOver: true, carryOverDays: 1, ttlExpired: true, reasonCodes: ['TTL_EXPIRED'] });
    const b3 = ops.onBoundary('2027-01-04', { now: '2027-01-04T09:00:00+08:00' });
    T.ok(b3.ok === true, 'union boundary ok');
    T.eq(store.read(id3).state, '未交卷', 'union closes: ' + JSON.stringify(b3));
    const os3 = ops.readOpsState(id3);
    T.ok(os3.reasonCodes.includes('TTL_EXPIRED') && os3.reasonCodes.includes('CARRYOVER_EXPIRED'), 'union reasonCodes: ' + JSON.stringify(os3.reasonCodes));
  } finally { T.rm(root); }
});

T.test('w10_priority_0915_vs_0830_regression', async () => {
  const mk = (root, id, validUntil) => {
    const store = new V.PaperStore(path.join(root, 'exam', 'papers', 'v17'));
    const ops = Ops.createV17Ops({ root, store, ledgerDir: path.join(root, 'exam', 'ledger') });
    const metaDir = path.join(root, 'exam', 'ledger', 'v17-paper-meta');
    fs.mkdirSync(metaDir, { recursive: true });
    store.createPaper({ examId: id, moduleId: 'M037', routeId: 'M037-daily', scopeKey: '601318', tradeDate: '2026-12-30', priorityClass: 'priority' });
    fs.writeFileSync(path.join(metaDir, id + '.json'), JSON.stringify({ examId: id, moduleId: 'M037', operatingDate: '2026-12-30', priorityClass: 'priority', validUntil }));
    return { store, ops };
  };
  // 09:15：09:00 边界先到 → OPERATING_DAY_CUTOFF + priorityHardMissed，随后 TTL 09:15 no-op，无 TTL_EXPIRED
  const r1 = T.tmp('w10a');
  try {
    T.copyConfigs(r1);
    const id = 'M037-601318-20261230-1530';
    const { store, ops } = mk(r1, id, '2026-12-31 09:15:00');
    const tl = Sched.buildTimeline({ now: '2026-12-31T09:20:00+08:00', state: { boundaryClosedThrough: '2026-12-30', preopenEvaluatedThrough: '2026-12-31', overflow: null }, config: readCfg(r1), ops });
    T.eq(tl.timeline.map((e) => e.type), ['boundary', 'ttl'], '0915 boundary before ttl');
    ops.onBoundary('2026-12-31', { now: '2026-12-31T09:00:00+08:00' });
    T.eq(store.read(id).state, '未交卷', 'priority closed at boundary');
    let os = ops.readOpsState(id);
    T.ok(os.transitionCode === 'OPERATING_DAY_CUTOFF' && os.priorityHardMissed === true, 'cutoff + hard missed: ' + JSON.stringify(os));
    const sw = ops.sweep(new Date('2026-12-31T09:15:00+08:00'));
    T.ok(sw.ok === true && sw.ttl.expired.length === 0, 'ttl no-op terminal');
    os = ops.readOpsState(id);
    T.ok(!os.reasonCodes.includes('TTL_EXPIRED'), 'no TTL_EXPIRED for 0915 priority');
  } finally { T.rm(r1); }
  // 08:30：TTL 先到 → TTL_EXPIRED，无 priorityHardMissed，边界跳过
  const r2 = T.tmp('w10b');
  try {
    T.copyConfigs(r2);
    const id = 'M037-601318-20261230-1530';
    const { store, ops } = mk(r2, id, '2026-12-31 08:30:00');
    const tl = Sched.buildTimeline({ now: '2026-12-31T09:20:00+08:00', state: { boundaryClosedThrough: '2026-12-30', preopenEvaluatedThrough: '2026-12-31', overflow: null }, config: readCfg(r2), ops });
    T.eq(tl.timeline.map((e) => e.type), ['ttl', 'boundary'], '0830 ttl before boundary');
    const sw = ops.sweep(new Date('2026-12-31T08:30:00+08:00'));
    T.ok(sw.ok === true && sw.ttl.expired.includes(id), 'ttl closed at 0830');
    T.eq(store.read(id).state, '未交卷');
    const os = ops.readOpsState(id);
    T.ok(os.ttlExpired === true && os.reasonCodes.includes('TTL_EXPIRED') && os.priorityHardMissed !== true, 'TTL_EXPIRED no hard missed: ' + JSON.stringify(os));
    const b = ops.onBoundary('2026-12-31', { now: '2026-12-31T09:00:00+08:00' });
    T.ok(b.ok === true, 'boundary skips terminal');
    T.ok(ops.readOpsState(id).priorityHardMissed !== true, 'still no hard missed');
  } finally { T.rm(r2); }
});

T.test('scheduler_single_instance_and_config_disabled', async () => {
  const root = T.tmp('sched5');
  try {
    T.copyConfigs(root);
    const cfg = readCfg(root);
    Sched._resetForTests();
    let logs = [];
    const cfgOff = JSON.parse(JSON.stringify(cfg)); cfgOff.enabled = false;
    const off = new Sched.ExamRunnerScheduler({ root, config: cfgOff, log: (r) => logs.push(r), now: '2026-12-31T09:30:00+08:00' });
    T.ok(off.start() === null && off.timer === null, 'enabled=false creates no timer/catch-up');
    T.eq(logs.length, 0, 'no startup log when disabled');
    const cfgOn = JSON.parse(JSON.stringify(cfg));
    cfgOn.enabled = true;
    writeState(root, cfgOn, { boundaryClosedThrough: '2026-12-30', preopenEvaluatedThrough: '2026-12-30', overflow: null });
    const calls = [];
    const fakeOps = { _listPapers: () => [], onBoundary: () => ({ ok: true, errors: [] }), onPreopen: () => ({ ok: true, evaluated: true, errors: [] }), sweep: () => ({ ok: true }) };
    let spawned = 0;
    const s1 = new Sched.ExamRunnerScheduler({ root, config: cfgOn, ops: fakeOps, now: '2026-12-31T09:30:00+08:00', log: (r) => calls.push(r), runnerSupervisor: { isAlive: () => true, startPass: () => { spawned++; } } });
    const started = s1.start();
    T.ok(started === s1 && s1.timer, 'enabled scheduler starts with startup catch-up + timer');
    const again = Sched.startExamRunnerScheduler({ root, config: cfgOn, ops: fakeOps });
    T.ok(again === s1, 'single instance returned');
    T.ok(s1.startupResult && s1.startupResult.ok === true, 'startup result recorded');
    s1.tick();
    T.eq(spawned, 0, 'runner alive suppresses second spawn');
    s1.stop();
    T.ok(s1.timer === null && s1.stopped === true, 'stop clears timer');
    T.ok(calls.some((c) => c.type === 'scheduler_start') && calls.some((c) => c.type === 'runner_skip'), 'events logged');
    T.eq(Sched.schedulerEventsPath(root, cfgOn), path.resolve(root, cfgOn.scheduler.schedulerEventsPath), 'events path from config');
  } finally { Sched._resetForTests(); T.rm(root); }
});

T.test('startup_catch_up_auth_fields_and_gate_matrix', async () => {
  const root = T.tmp('authmat');
  const task = path.join(root, 'dialogue', '157-生产执行器');
  try {
    T.copyConfigs(root);
    for (const rel of ['config/g4-trust.json', 'exam/g4-manifest.json']) {
      const dst = path.join(root, rel); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(path.join(T.ROOT, rel), dst);
    }
    for (const rel of Object.keys(Auth.runnerScriptsHash(T.ROOT).manifest)) {
      const dst = path.join(root, rel); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(path.join(T.ROOT, rel), dst);
    }
    fs.mkdirSync(task, { recursive: true });
    for (const f of ['00-原话.md', '11-拍板.md', '13-任务卡.md']) fs.copyFileSync(path.join(T.ROOT, 'dialogue', '157-生产执行器', f), path.join(task, f));
    const parsed = Auth.parsePolicyBlock(fs.readFileSync(path.join(task, '13-任务卡.md'), 'utf8'));
    const policy = parsed.policy;
    const sc = policy.startupCatchUp;
    T.ok(sc.localPassEnabled === true && sc.collectExistingReplies === true && sc.allowLiveDispatch === true && sc.allowNewAttempt === true && sc.lateBootCatchUp === true, 'approved five true');
    T.ok(sc.allowFirstRunLateStart === true && sc.maxBoundaryReplayTradingDays === 10 && sc.catchUpWindowPolicy === 'late_boot_before_cutoff', 'approved true/limit/window');
    T.ok(policy.startWindow === null && policy.sameDayRemaining === true && policy.undispatchedNormalPolicy === 'defer_offline_boot_until_done', 'policy window removed + defer offline');
    const cfgP = path.join(root, 'config', 'exam-runner.json');
    let cfg = JSON.parse(fs.readFileSync(cfgP, 'utf8'));
    T.ok(cfg.enabled === true && cfg.live === true, 'final live config enabled');
    T.ok(cfg.startWindow === null && cfg.sameDayRemaining === true && cfg.manualRunAuthorized === true && cfg.billing.authorized === true, 'config approved top-level values');
    T.ok(cfg.undispatchedNormalPolicy === 'defer_offline_boot_until_done' && cfg.externalModels.length === 4, 'config defer policy + models');
    T.ok(cfg.scheduler.startupCatchUp && Auth.deepEqual(cfg.scheduler.startupCatchUp, sc), 'config startupCatchUp deep equal 13');
    T.ok(!Auth.hasTopLevelStartupCatchUpFields(cfg.scheduler), 'no top-level replay fields');
    // 默认关闭配置：gate local_only + LIVE_AUTH_MISSING（无 auth）
    let g = Auth.startupCatchUpGate({ root, taskDir: task });
    T.ok(g.ok === false && g.mode === 'local_only' && g.code === 'LIVE_AUTH_MISSING', 'no auth local_only: ' + JSON.stringify({ code: g.code, reasons: g.reasons }));
    // 构造未来 auth（临时目录有效）并把 temp config enabled/live 打开 → authorized
    const makeAuth = (over = {}) => {
      const c = JSON.parse(fs.readFileSync(cfgP, 'utf8'));
      const scripts = Auth.runnerScriptsHash(root);
      const g4 = V.verifyG4Trust(root, { checkFiles: false });
      return Object.assign({
        authorizationId: 'auth-matrix', approvedBy: 'user', approvedAt: '2026-12-31T09:00:00+08:00', userLiveQuote: '测试用未来确认，不落生产',
        approvedBoardSha256: Auth.sha256File(path.join(task, '11-拍板.md')),
        approvedTaskCardSha256: Auth.sha256File(path.join(task, '13-任务卡.md')), policySha256: parsed.policySha256,
        verbatimSha256: Auth.sha256File(path.join(task, '00-原话.md')), liveConfigSha256: Auth.sha256File(cfgP),
        runnerEntrySha256: Auth.sha256File(path.join(root, 'scripts', 'exam_runner.js')), runnerScriptsSha256: scripts.sha256,
        g4Tag: policy.g4Tag, g4ManifestSha256: g4.digest, dispatchOwner: 'runner', paperContextBoundary: 'db_file_only', liveAuthorized: true,
        externalModels: ['deepseek', 'qwen', 'glm', 'chatgpt'], billing: { basis: 'actual_usage', paidOverflowTeacher: 'WorkBuddy', dailyMax: 20, authorized: true },
        firstOperatingDate: '2026-12-31', startWindow: null,
        sameDayRemaining: true, manualRunAuthorized: true, fileBridgeEnabled: false,
        undispatchedNormalPolicy: 'defer_offline_boot_until_done',
        graderMailbox: { authorized: false }, feedSourcesEnabled: false, opsTriggerEnabled: false,
        startupCatchUp: JSON.parse(JSON.stringify(sc)),
      }, over);
    };
    const authFile = path.join(task, 'exam-runner-auth.json');
    const writeAuth = (a) => fs.writeFileSync(authFile, JSON.stringify(a, null, 2));
    // 不启用 live：auth 合法但 config 关闭 → LIVE_CONFIG_DISABLED（不因 granted flags 误当 live）
    const liveCfgRaw = fs.readFileSync(cfgP, 'utf8');
    cfg = JSON.parse(liveCfgRaw); cfg.live = false; fs.writeFileSync(cfgP, JSON.stringify(cfg, null, 2));
    writeAuth(makeAuth());
    g = Auth.startupCatchUpGate({ root, taskDir: task });
    T.ok(g.ok === false && g.mode === 'local_only' && g.code === 'LIVE_CONFIG_DISABLED', 'granted flags not live: ' + JSON.stringify({ code: g.code, reasons: g.reasons }));
    // 恢复最终 config（enabled/live 已为 true）
    fs.writeFileSync(cfgP, liveCfgRaw);
    writeAuth(makeAuth());
    g = Auth.startupCatchUpGate({ root, taskDir: task });
    T.ok(g.ok === true && g.mode === 'authorized' && g.transportAllowed === true && g.fetchReplyAllowed === true && g.sendAllowed === true && g.lateBootCatchUp === true, 'authorized gate: ' + JSON.stringify({ code: g.code, reasons: g.reasons }));
    // 8 字段逐个篡改 config → local_only + mismatch / late_boot
    const origCfg = fs.readFileSync(cfgP, 'utf8');
    const neg = [
      ['localPassEnabled', false, 'STARTUP_CATCH_UP_POLICY_MISMATCH'],
      ['collectExistingReplies', false, 'STARTUP_CATCH_UP_POLICY_MISMATCH'],
      ['allowLiveDispatch', false, 'STARTUP_CATCH_UP_POLICY_MISMATCH'],
      ['allowNewAttempt', false, 'STARTUP_CATCH_UP_POLICY_MISMATCH'],
      ['lateBootCatchUp', false, 'STARTUP_CATCH_UP_POLICY_MISMATCH'],
      ['allowFirstRunLateStart', false, 'STARTUP_CATCH_UP_POLICY_MISMATCH'],
      ['maxBoundaryReplayTradingDays', 12, 'STARTUP_CATCH_UP_POLICY_MISMATCH'],
      ['catchUpWindowPolicy', 'existing_rules', 'STARTUP_CATCH_UP_POLICY_MISMATCH'],
    ];
    for (const [k, v, code] of neg) {
      const cc = JSON.parse(origCfg); cc.scheduler.startupCatchUp[k] = v;
      if (k === 'lateBootCatchUp') cc.scheduler.startupCatchUp.catchUpWindowPolicy = 'existing_rules';
      fs.writeFileSync(cfgP, JSON.stringify(cc, null, 2));
      g = Auth.startupCatchUpGate({ root, taskDir: task });
      T.ok(g.ok === false && g.mode === 'local_only' && g.code === code && g.reasons.length > 0, 'config tamper ' + k + ' -> ' + g.code + ' ' + JSON.stringify(g.reasons));
    }
    // 顶层策略字段篡改 config → mismatch（startWindow/sameDayRemaining/undispatchedNormalPolicy/externalModels）
    const coreNegCfg = [
      ['startWindow', ['09:00', '09:35']],
      ['sameDayRemaining', false],
      ['undispatchedNormalPolicy', 'close_not_carried'],
      ['externalModels', ['deepseek']],
    ];
    for (const [k, v] of coreNegCfg) {
      const cc = JSON.parse(origCfg); cc[k] = v;
      fs.writeFileSync(cfgP, JSON.stringify(cc, null, 2));
      g = Auth.startupCatchUpGate({ root, taskDir: task });
      T.ok(g.ok === false && g.mode === 'local_only' && g.code === 'STARTUP_CATCH_UP_POLICY_MISMATCH', 'config core tamper ' + k + ' -> ' + g.code);
    }
    fs.writeFileSync(cfgP, origCfg);
    // 顶层重放同名字段 → local_only
    cfg = JSON.parse(origCfg); cfg.scheduler.localPassEnabled = true; fs.writeFileSync(cfgP, JSON.stringify(cfg, null, 2));
    g = Auth.startupCatchUpGate({ root, taskDir: task });
    T.ok(g.ok === false && g.code === 'STARTUP_CATCH_UP_POLICY_MISMATCH' && g.reasons.includes('TOP_LEVEL_STARTUP_CATCH_UP_FIELD'), 'top-level replay rejected');
    fs.writeFileSync(cfgP, origCfg);
    // auth 8 字段篡改（逐字段）→ local_only
    for (const [k, v, code] of neg) {
      const a = makeAuth(); a.startupCatchUp[k] = v;
      if (k === 'lateBootCatchUp') a.startupCatchUp.catchUpWindowPolicy = 'existing_rules';
      writeAuth(a);
      g = Auth.startupCatchUpGate({ root, taskDir: task });
      T.ok(g.ok === false && g.mode === 'local_only' && g.code === code, 'auth tamper ' + k + ' -> ' + g.code);
    }
    // 顶层策略字段篡改 auth → local_only
    for (const [k, v] of coreNegCfg) {
      const a = makeAuth(); a[k] = v;
      writeAuth(a);
      g = Auth.startupCatchUpGate({ root, taskDir: task });
      T.ok(g.ok === false && g.mode === 'local_only' && g.code === 'STARTUP_CATCH_UP_POLICY_MISMATCH', 'auth core tamper ' + k + ' -> ' + g.code);
    }
    // auth 缺失字段/非法类型 → mismatch
    let a = makeAuth(); delete a.startupCatchUp.allowNewAttempt; writeAuth(a);
    g = Auth.startupCatchUpGate({ root, taskDir: task });
    T.ok(g.ok === false && g.code === 'STARTUP_CATCH_UP_POLICY_MISMATCH', 'auth missing field rejected');
    a = makeAuth(); a.startupCatchUp.maxBoundaryReplayTradingDays = '10'; writeAuth(a);
    g = Auth.startupCatchUpGate({ root, taskDir: task });
    T.ok(g.ok === false && g.code === 'STARTUP_CATCH_UP_POLICY_MISMATCH', 'auth bad int rejected');
    // 13 策略块顶层字段 & 自身未来 hash
    const p13 = path.join(task, '13-任务卡.md'); const orig13 = fs.readFileSync(p13, 'utf8');
    fs.writeFileSync(p13, orig13.replace('"startupCatchUp": {', '"localPassEnabled": true,\n  "startupCatchUp": {'));
    T.eq(Auth.parsePolicyBlock(fs.readFileSync(p13, 'utf8')).code, 'STARTUP_CATCH_UP_POLICY_MISMATCH', 'policy top-level field rejected');
    fs.writeFileSync(p13, orig13);
  } finally { T.rm(root); T.rm(task); }
});
