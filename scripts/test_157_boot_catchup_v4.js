'use strict';
const T = require('./test_157_helpers');
const fs = require('fs');
const path = require('path');
const V = require('../lib/examV17');
const Ops = require('../lib/examV17Ops');
const CT = require('../lib/cnTradingCalendar');
const Sched = require('../lib/examRunnerScheduler');

function readCfg(root) { return JSON.parse(fs.readFileSync(path.join(root, 'config', 'exam-runner.json'), 'utf8')); }
function metaDir(root) { return path.join(root, 'exam', 'ledger', 'v17-paper-meta'); }

T.test('offline_boot_boundary_defers_normal_and_online_still_closes', async () => {
  const root = T.tmp('offdef');
  try {
    T.copyConfigs(root);
    const store = new V.PaperStore(path.join(root, 'exam', 'papers', 'v17'));
    const ops = Ops.createV17Ops({ root, store, ledgerDir: path.join(root, 'exam', 'ledger') });
    fs.mkdirSync(metaDir(root), { recursive: true });
    const id = 'M006-601318-20261230-1530';
    store.createPaper({ examId: id, moduleId: 'M006', routeId: 'M006-daily', scopeKey: '601318', tradeDate: '2026-12-30', priorityClass: 'normal' });
    fs.writeFileSync(path.join(metaDir(root), id + '.json'), JSON.stringify({ examId: id, moduleId: 'M006', operatingDate: '2026-12-30', priorityClass: 'normal', validUntil: '2027-02-01 09:15:00' }));
    const r = ops.onBoundary('2026-12-31', { offlineBoot: true, now: '2026-12-31T09:00:00+08:00' });
    T.ok(r.ok === true, 'offline boundary ok');
    T.eq(store.read(id).state, '待出卷', 'offline boot does not close never-dispatched normal');
    let os = ops.readOpsState(id);
    T.ok(os.offlineBootDeferred === true && os.boundaryBranch === 'offline_boot_deferred' && os.undispatchedClosed !== true, 'deferred persisted: ' + JSON.stringify(os));
    T.ok(Array.isArray(os.reasonCodes) && os.reasonCodes.includes('OFFLINE_BOOT_DEFERRED') && !os.reasonCodes.includes('UNDISPATCHED_NORMAL_NOT_CARRIED'), 'offline reason not online close code');
    // 同日重复启动：幂等 noop，仍不关闭
    const r2 = ops.onBoundary('2026-12-31', { trigger: 'startup', now: '2026-12-31T09:01:00+08:00' });
    T.ok(r2.ok === true && r2.noop === true, 'repeat startup same day idempotent');
    T.eq(store.read(id).state, '待出卷', 'repeat startup still pending');
    // 后续 online 边界：窗口内不得把它当普通在线未派发关闭
    const nextDay = CT.nextTradingDay('2026-12-31');
    const r3 = ops.onBoundary(nextDay, { trigger: 'timer', now: nextDay + 'T09:00:00+08:00' });
    T.ok(r3.ok === true, 'subsequent online boundary ok');
    T.eq(store.read(id).state, '待出卷', 'online boundary keeps offline-deferred normal within window');
    os = ops.readOpsState(id);
    T.ok(os.boundaryBranch === 'offline_boot_deferred_kept' && os.offlineBootDeferred === true, 'kept branch recorded: ' + JSON.stringify(os));
  } finally { T.rm(root); }
  const root2 = T.tmp('onclose');
  try {
    T.copyConfigs(root2);
    const store = new V.PaperStore(path.join(root2, 'exam', 'papers', 'v17'));
    const ops = Ops.createV17Ops({ root: root2, store, ledgerDir: path.join(root2, 'exam', 'ledger') });
    fs.mkdirSync(metaDir(root2), { recursive: true });
    const id = 'M006-601318-20261230-1531';
    store.createPaper({ examId: id, moduleId: 'M006', routeId: 'M006-daily', scopeKey: '601318', tradeDate: '2026-12-30', priorityClass: 'normal' });
    fs.writeFileSync(path.join(metaDir(root2), id + '.json'), JSON.stringify({ examId: id, moduleId: 'M006', operatingDate: '2026-12-30', priorityClass: 'normal', validUntil: '2027-02-01 09:15:00' }));
    const r = ops.onBoundary('2026-12-31', { trigger: 'timer', now: '2026-12-31T09:00:00+08:00' });
    T.ok(r.ok === true, 'online boundary ok');
    T.eq(store.read(id).state, '未交卷', 'online boundary keeps R3-B2 close');
    const os = ops.readOpsState(id);
    T.ok(os.reasonCodes.includes('UNDISPATCHED_NORMAL_NOT_CARRIED') && os.undispatchedClosed === true && os.offlineBootDeferred !== true, 'online close code distinct');
  } finally { T.rm(root2); }
});

T.test('offline_boot_ttl_and_10_trading_day_window_close_with_history', async () => {
  const root = T.tmp('offttl');
  try {
    T.copyConfigs(root);
    const store = new V.PaperStore(path.join(root, 'exam', 'papers', 'v17'));
    const ops = Ops.createV17Ops({ root, store, ledgerDir: path.join(root, 'exam', 'ledger') });
    fs.mkdirSync(metaDir(root), { recursive: true });
    const id = 'M006-601318-20261230-1532';
    store.createPaper({ examId: id, moduleId: 'M006', routeId: 'M006-daily', scopeKey: '601318', tradeDate: '2026-12-30', priorityClass: 'normal' });
    fs.writeFileSync(path.join(metaDir(root), id + '.json'), JSON.stringify({ examId: id, moduleId: 'M006', operatingDate: '2026-12-30', priorityClass: 'normal', validUntil: '2027-01-08 08:30:00' }));
    ops.onBoundary('2026-12-31', { offlineBoot: true, now: '2026-12-31T09:00:00+08:00' });
    T.eq(store.read(id).state, '待出卷');
    const sw = ops.onTtl({ now: new Date('2027-01-08T09:00:00+08:00') });
    T.ok(sw.ok === true && sw.expired.includes(id), 'ttl expires deferred normal');
    T.eq(store.read(id).state, '未交卷');
    const os = ops.readOpsState(id);
    T.ok(os.offlineBootDeferred === true && os.ttlExpired === true && os.reasonCodes.includes('OFFLINE_BOOT_DEFERRED') && os.reasonCodes.includes('TTL_EXPIRED'), 'ttl preserves offline history + real reason: ' + JSON.stringify(os.reasonCodes));
  } finally { T.rm(root); }
  const root2 = T.tmp('offwin');
  try {
    T.copyConfigs(root2);
    const store = new V.PaperStore(path.join(root2, 'exam', 'papers', 'v17'));
    const ops = Ops.createV17Ops({ root: root2, store, ledgerDir: path.join(root2, 'exam', 'ledger') });
    fs.mkdirSync(metaDir(root2), { recursive: true });
    const id = 'M006-601318-20261230-1533';
    store.createPaper({ examId: id, moduleId: 'M006', routeId: 'M006-daily', scopeKey: '601318', tradeDate: '2026-12-30', priorityClass: 'normal' });
    fs.writeFileSync(path.join(metaDir(root2), id + '.json'), JSON.stringify({ examId: id, moduleId: 'M006', operatingDate: '2026-12-30', priorityClass: 'normal', validUntil: '2027-02-01 09:15:00' }));
    ops.onBoundary('2026-12-31', { offlineBoot: true, now: '2026-12-31T09:00:00+08:00' });
    // 距 2026-12-30 第 11 个交易日（超过 10 交易日窗口）
    let far = '2026-12-30';
    for (let i = 0; i < 11; i++) far = CT.nextTradingDay(far);
    const r = ops.onBoundary(far, { trigger: 'timer', now: far + 'T09:00:00+08:00' });
    T.ok(r.ok === true, 'over-window boundary ok');
    T.eq(store.read(id).state, '未交卷', 'over 10-trading-day window closes');
    const os = ops.readOpsState(id);
    T.ok(os.offlineBootDeferred === true && os.offlineBootWindowExceeded === true && os.reasonCodes.includes('OFFLINE_BOOT_WINDOW_EXCEEDED') && os.reasonCodes.includes('OFFLINE_BOOT_DEFERRED'), 'window close keeps history and real code: ' + JSON.stringify(os));
  } finally { T.rm(root2); }
});

T.test('startup_any_time_and_source_context_and_weekend_no_new_day', async () => {
  for (const time of ['09:40', '16:10', '23:59']) {
    const root = T.tmp('late');
    try {
      T.copyConfigs(root);
      const cfg = readCfg(root);
      const sf = path.resolve(root, cfg.scheduler.schedulerStatePath);
      fs.mkdirSync(path.dirname(sf), { recursive: true });
      fs.writeFileSync(sf, JSON.stringify({ boundaryClosedThrough: '2026-12-30', preopenEvaluatedThrough: '2026-12-31', overflow: null, recentEvents: [] }, null, 2));
      const calls = [];
      const fakeOps = {
        _listPapers: () => [],
        onBoundary: (d, o) => { calls.push({ d, offlineBoot: o.offlineBoot, trigger: o.trigger }); return { ok: true, errors: [], processed: [] }; },
        onPreopen: () => ({ ok: true, evaluated: true, errors: [] }),
        sweep: () => ({ ok: true }),
      };
      const r = Sched.runStartupCatchUp({ root, config: cfg, ops: fakeOps, now: `2026-12-31T${time}:00+08:00` });
      T.ok(r.ok === true, 'startup works after 09:35 at ' + time + ': ' + JSON.stringify({ code: r.code, rp: r.replayPending }));
      T.ok(calls.some((c) => c.d === '2026-12-31' && c.offlineBoot === true && c.trigger === 'startup'), 'startup source context at ' + time + ': ' + JSON.stringify(calls));
    } finally { T.rm(root); }
  }
  const rootT = T.tmp('tick');
  try {
    T.copyConfigs(rootT);
    const cfg = readCfg(rootT);
    const sf = path.resolve(rootT, cfg.scheduler.schedulerStatePath);
    fs.mkdirSync(path.dirname(sf), { recursive: true });
    fs.writeFileSync(sf, JSON.stringify({ boundaryClosedThrough: '2026-12-30', preopenEvaluatedThrough: '2026-12-31', overflow: null, recentEvents: [] }, null, 2));
    const calls = [];
    const fakeOps = {
      _listPapers: () => [],
      onBoundary: (d, o) => { calls.push(o.offlineBoot); return { ok: true, errors: [], processed: [] }; },
      onPreopen: () => ({ ok: true, evaluated: true, errors: [] }),
      sweep: () => ({ ok: true }),
    };
    const r = Sched.executeCatchUp({ root: rootT, config: cfg, ops: fakeOps, now: '2026-12-31T10:00:00+08:00' }, 'tick');
    T.ok(r.ok === true && calls.length === 1 && calls[0] === false, 'tick boundary is online source: ' + JSON.stringify(calls));
  } finally { T.rm(rootT); }
  const rootW = T.tmp('weekend');
  try {
    T.copyConfigs(rootW);
    const cfg = readCfg(rootW);
    const sf = path.resolve(rootW, cfg.scheduler.schedulerStatePath);
    fs.mkdirSync(path.dirname(sf), { recursive: true });
    fs.writeFileSync(sf, JSON.stringify({ boundaryClosedThrough: '2026-12-31', preopenEvaluatedThrough: '2026-12-31', overflow: null, recentEvents: [] }, null, 2));
    let called = 0;
    const fakeOps = {
      _listPapers: () => [],
      onBoundary: () => { called++; return { ok: true, errors: [] }; },
      onPreopen: () => { called++; return { ok: true, evaluated: true, errors: [] }; },
      sweep: () => ({ ok: true }),
    };
    const r = Sched.runStartupCatchUp({ root: rootW, config: cfg, ops: fakeOps, now: '2027-01-02T10:00:00+08:00' });
    T.ok(r.ok === true && called === 0, 'weekend startup creates no new operating day/task');
  } finally { T.rm(rootW); }
});

T.test('enumerate_due_tasks_includes_historical_days_within_window_never_future', async () => {
  const root = T.tmp('enum');
  try {
    T.copyConfigs(root);
    const cfg = readCfg(root);
    const now = new Date('2027-01-05T10:00:00+08:00');
    const ops = Ops.createV17Ops({ root, config: cfg, ledgerDir: path.join(root, 'exam', 'ledger') });
    const tasks = Sched.enumerateDueTasks({ root, now, config: cfg, ops, operatingDate: '2027-01-05' });
    T.ok(tasks.length > 0, 'candidates enumerated');
    T.ok(tasks.some((t) => t.operatingDate === '2026-12-31'), 'historical never-dispatched day included');
    T.ok(tasks.some((t) => t.operatingDate === '2027-01-04'), 'yesterday plan included');
    T.ok(!tasks.some((t) => t.operatingDate < cfg.firstOperatingDate), 'nothing before firstOperatingDate');
    T.ok(!tasks.some((t) => t.operatingDate > '2027-01-05'), 'no future operating day');
    T.ok(tasks.every((t) => t.dueAt == null || t.dueAt <= now.getTime()), 'no future slot dispatched early');
    const priority = tasks.find((t) => t.priorityClass === 'priority');
    if (priority) T.eq(tasks[0].priorityClass, 'priority', 'priority first in ordering');
  } finally { T.rm(root); }
});
