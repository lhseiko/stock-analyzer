'use strict';
const T = require('./test_157_helpers');
const fs = require('fs');
const path = require('path');
const V = require('../lib/examV17');
const Ops = require('../lib/examV17Ops');

T.test('ops', async () => {
  const root = T.tmp('ops');
  try {
    T.copyConfigs(root);
    const store = new V.PaperStore(path.join(root, 'exam', 'papers', 'v17'));
    const ops = Ops.createV17Ops({ root, store, ledgerDir: path.join(root, 'exam', 'ledger') });
    const ledger = path.join(root, 'exam', 'ledger');
    const metaDir = path.join(ledger, 'v17-paper-meta');
    fs.mkdirSync(metaDir, { recursive: true });
    const mk = (examId, moduleId, state, od, priorityClass, extraMeta = {}) => {
      const { paper } = store.createPaper({ examId, moduleId, routeId: moduleId + '-daily', scopeKey: '601318', tradeDate: od, priorityClass });
      if (state !== '待出卷' && state !== '已出卷') store.write(Object.assign({}, paper, { state }));
      else if (state === '已出卷') store.transition(examId, '已出卷');
      fs.writeFileSync(path.join(metaDir, examId + '.json'), JSON.stringify(Object.assign({
        schemaVersion: 'v17-paper-meta-v1', examId, moduleId, operatingDate: od, priorityClass, countsPreopen: true,
        paperSha256: 'd'.repeat(64), validUntil: '2027-01-02 09:15:00',
      }, extraMeta), null, 2));
      return store.read(examId);
    };
    const od = '2026-12-30';
    const closeId = 'M004-601318-20261230-1530';
    const conflictId = 'M008-601318-20261230-1530';
    const carryId = 'M006-601318-20261230-1530';
    const priorityId = 'M037-601318-20261230-1530';
    const doneId = 'M023-601318-20261230-1530';
    const ttlId = 'M124-601318-20261230-1530';
    mk(closeId, 'M004', '待出卷', od, 'normal');
    mk(conflictId, 'M008', '待出卷', od, 'normal');
    mk(carryId, 'M006', '已出卷', od, 'normal');
    mk(priorityId, 'M037', '待出卷', od, 'priority');
    mk(doneId, 'M023', '已回填', od, 'normal');
    mk(ttlId, 'M124', '待续跑', od, 'normal', { validUntil: '2026-12-30 00:00:00' });

    // R3-B2：从未派发 normal 待出卷 → 未交卷 UNDISPATCHED_NORMAL_NOT_CARRIED
    const b = ops.onBoundary('2026-12-31', { now: '2026-12-31T09:00:00+08:00', idempotencyKey: 'idem-boundary-1', journal: [{ type: 'send_started', examId: conflictId }] });
    T.ok(b.ok === true, 'boundary ok: ' + JSON.stringify(b.errors));
    const pClose = store.read(closeId);
    T.eq(pClose.state, '未交卷', 'undispatched closed');
    T.ok(pClose.history.some((h) => h.from === '待出卷' && h.to === '未交卷' && h.code === 'UNDISPATCHED_NORMAL_NOT_CARRIED'), 'legal transition code');
    const osClose = ops.readOpsState(closeId);
    T.ok(osClose.undispatchedClosed === true && osClose.carriedOver === false && osClose.carryOverDays === 0 && osClose.boundaryBranch === 'undispatched_normal_close', 'ops-state close');
    T.eq(osClose.transitionCode, 'UNDISPATCHED_NORMAL_NOT_CARRIED');
    T.eq(osClose.reasonCodes, ['UNDISPATCHED_NORMAL_NOT_CARRIED']);
    T.ok(!osClose.sourceConflict, 'no source conflict');
    // journal 仅防御性补充：PaperStore 权威仍关闭，并记 sourceConflict
    T.eq(store.read(conflictId).state, '未交卷', 'journal conflict still closed by paper authority');
    T.ok(ops.readOpsState(conflictId).sourceConflict && ops.readOpsState(conflictId).sourceConflict.journalSendStarted === true, 'sourceConflict recorded');
    // 已派发 normal（已出卷）→ 待续跑，carryOverDays 1
    T.eq(store.read(carryId).state, '待续跑', 'normal carried over');
    const osCarry = ops.readOpsState(carryId);
    T.ok(osCarry.carriedOver === true && osCarry.carryOverDays === 1 && osCarry.undispatchedClosed === false, 'carry state');
    // priority → 未交卷 hard missed
    T.eq(store.read(priorityId).state, '未交卷', 'priority cut off');
    T.ok(ops.readOpsState(priorityId).priorityHardMissed === true, 'priority flag');
    // 已回填 terminal untouched
    T.eq(store.read(doneId).state, '已回填', 'terminal untouched');

    // 幂等：同 key 重复调用 no-op
    const b2 = ops.onBoundary('2026-12-31', { now: '2026-12-31T09:01:00+08:00', idempotencyKey: 'idem-boundary-1' });
    T.ok(b2.noop === true, 'boundary idempotent');

    // 09:20 之前不判；09:20 后 normal 未交卷仍记 missed，priority 不进分母
    const preEarly = ops.onPreopen('2026-12-30', { now: '2026-12-30T09:19:00+08:00' });
    T.ok(preEarly.evaluated === false, 'preopen before 09:20 not evaluated');
    const pre = ops.onPreopen('2026-12-30', { now: '2026-12-30T09:20:00+08:00' });
    T.ok(pre.evaluated === true, 'preopen evaluated');
    T.ok(pre.normalNotBackfilledAt0920.includes(closeId), 'close normal missed at 0920');
    T.ok(pre.normalNotBackfilledAt0920.includes(carryId), 'carry normal missed at 0920');
    T.ok(!pre.normalNotBackfilledAt0920.includes(priorityId), 'priority excluded from normal list');
    T.ok(!pre.normalNotBackfilledAt0920.includes(doneId), 'done not missed');
    const osCloseAfter = ops.readOpsState(closeId);
    T.ok(osCloseAfter.normalNotBackfilledAt0920 === true && osCloseAfter.undispatchedClosed === true, 'closed still flagged missed');
    T.ok(pre.perPaper[closeId].undispatchedClosed === true, 'perPaper close state');

    // TTL：过期卷标 ttlExpired，待续跑→未交卷
    const ttl = ops.onTtl({ now: '2026-12-31T10:00:00+08:00' });
    T.ok(ttl.ok === true && ttl.expired.includes(ttlId), 'ttl expired identified');
    T.eq(store.read(ttlId).state, '未交卷', 'ttl carried paper closed');
    T.ok(ops.readOpsState(ttlId).ttlExpired === true, 'ttlExpired flag');
    T.ok(fs.existsSync(path.join(ledger, 'v17-modules-projection.json')), 'projection written');
    T.ok(fs.existsSync(path.join(ledger, 'v17-preopen', '2026-12-30.json')), 'preopen ledger written');
  } finally { T.rm(root); }
});

T.test('ops_ttl_all_states_idempotency_rollback', async () => {
  const root = T.tmp('ops2');
  try {
    T.copyConfigs(root);
    const store = new V.PaperStore(path.join(root, 'exam', 'papers', 'v17'));
    const ops = Ops.createV17Ops({ root, store, ledgerDir: path.join(root, 'exam', 'ledger') });
    const metaDir = path.join(root, 'exam', 'ledger', 'v17-paper-meta');
    fs.mkdirSync(metaDir, { recursive: true });
    const ids = [];
    const mk = (examId, moduleId, state) => {
      const { paper } = store.createPaper({ examId, moduleId, routeId: moduleId + '-daily', scopeKey: '601318', tradeDate: '2026-12-30', priorityClass: 'normal' });
      store.write(Object.assign({}, paper, { state }));
      fs.writeFileSync(path.join(metaDir, examId + '.json'), JSON.stringify({ schemaVersion: 'v17-paper-meta-v1', examId, moduleId, operatingDate: '2026-12-30', priorityClass: 'normal', validUntil: '2026-12-31 09:15:00' }, null, 2));
      ids.push(examId);
    };
    const states = ['待出卷', '已出卷', '作答中', '校验中', '待续跑'];
    states.forEach((st, i) => mk('M0' + (10 + i) + '-601318-20261230-1530', 'M0' + (10 + i), st));
    // 到期前 1ms：不转
    const before = ops.onTtl({ now: '2026-12-31T09:14:59.999+08:00' });
    T.ok(before.ok === true && before.expired.length === 0, 'ttl before 1ms no expire');
    for (const id of ids) T.ok(store.read(id).state === states[ids.indexOf(id)], 'state untouched before expiry');
    // 到期时刻：所有非终态全部合法转未交卷+两码
    const at = ops.onTtl({ now: '2026-12-31T09:15:00.000+08:00', idempotencyKey: 'ttl-key-1' });
    T.ok(at.ok === true && at.expired.length === 5, 'ttl at boundary expires all non-terminal: ' + JSON.stringify(at));
    for (const id of ids) {
      T.eq(store.read(id).state, '未交卷', 'ttl terminal ' + id);
      const os = ops.readOpsState(id);
      T.eq(os.reasonCodes, ['CARRYOVER_EXPIRED', 'TTL_EXPIRED'], 'two reason codes ' + id);
    }
    // 同键重复 no-op
    const again = ops.onTtl({ now: '2026-12-31T09:15:00.000+08:00', idempotencyKey: 'ttl-key-1' });
    T.ok(again.ok === true && again.noop === true, 'same key no-op');
    const after = ops.onTtl({ now: '2026-12-31T09:15:00.001+08:00', idempotencyKey: 'ttl-key-1' });
    T.ok(after.ok === true && after.noop === true, 'after 1ms same key idempotent noop');
    T.ok(ids.every((id) => store.read(id).history.length === 1), 'no duplicate transitions after expiry');
    // 写失败回滚 + 下次 tick 重试
    const failId = 'M020-601318-20261230-1530';
    mk(failId, 'M020', '已出卷');
    const metaFile = path.join(metaDir, failId + '.json');
    const m = JSON.parse(fs.readFileSync(metaFile, 'utf8')); m.validUntil = '2026-12-30 09:15:00';
    fs.writeFileSync(metaFile, JSON.stringify(m, null, 2));
    const origWrite = ops._writeOpsState.bind(ops);
    let failOnce = true;
    ops._writeOpsState = (id, patch) => {
      if (id === failId && patch && patch.ttlExpired === true && failOnce) { failOnce = false; throw Object.assign(new Error('OPS_PERSIST_FAILED'), { code: 'OPS_PERSIST_FAILED' }); }
      return origWrite(id, patch);
    };
    const failed = ops.onTtl({ now: '2026-12-31T09:15:00.000+08:00' });
    T.ok(failed.ok === false && failed.code === 'OPS_PERSIST_FAILED', 'persist failure reported');
    T.ok(store.read(failId).state === '已出卷', 'paper rolled back after persist failure');
    T.ok(!fs.readdirSync(store.dir).some((f) => f.includes('.tmp-')), 'no temp files left');
    ops._writeOpsState = origWrite;
    const retried = ops.onTtl({ now: '2026-12-31T09:15:00.000+08:00' });
    T.ok(retried.ok === true && retried.expired.includes(failId), 'retry succeeds after rollback');
    T.eq(store.read(failId).state, '未交卷', 'retry terminal');
  } finally { T.rm(root); }
});

T.test('ops_snapshots_real_source_hash_ttl_mapping', async () => {
  const LM = require('../lib/examLocalMaterials');
  const root = T.tmp('ops3');
  try {
    T.copyConfigs(root);
    const store = new V.PaperStore(path.join(root, 'exam', 'papers', 'v17'));
    const ops = Ops.createV17Ops({ root, store, ledgerDir: path.join(root, 'exam', 'ledger') });
    const metaDir = path.join(root, 'exam', 'ledger', 'v17-paper-meta');
    fs.mkdirSync(metaDir, { recursive: true });
    const backDir = path.join(root, 'exam', 'backfills');
    fs.mkdirSync(backDir, { recursive: true });
    const add = (examId, moduleId, date, content) => {
      const { paper } = store.createPaper({ examId, moduleId, routeId: moduleId + '-daily', scopeKey: '601318', tradeDate: date, priorityClass: 'priority' });
      const attemptId = 'att_' + moduleId;
      const ref = 'exam/backfills/' + examId + '.json';
      fs.writeFileSync(path.join(root, ref), JSON.stringify(content));
      store.write(Object.assign({}, paper, { state: '已回填', activeAttemptId: attemptId, attempts: [{ attemptId }], backfillRef: ref }));
      fs.writeFileSync(path.join(metaDir, examId + '.json'), JSON.stringify({ examId, moduleId, operatingDate: date, priorityClass: 'priority', validUntil: '2027-01-05 09:15:00' }, null, 2));
    };
    add('M037-601318-20261231-1530', 'M037', '2026-12-31', { v: 'one' });
    add('M038-601318-2026Q3-20261002', 'M038', '2026-10-02', { v: 'q3' });
    add('M064-601318-20261231-1530', 'M064', '2026-12-31', { v: 'w' });
    add('M065-601318-20261231-1530', 'M065', '2026-12-31', { v: 'e' });
    const now = '2026-12-31T10:00:00+08:00';
    const r1 = ops.recomputeInputSnapshots('601318', '2026-12-31', now);
    T.ok(r1.ok === true && r1.snapshots.length === 4, 'snapshots resolved: ' + JSON.stringify(r1).slice(0, 300));
    const s37 = r1.snapshots.find((s) => s.sourceModuleId === 'M037');
    T.ok(s37.backfillRef === 'exam/backfills/M037-601318-20261231-1530.json', 'backfillRef is real relative path');
    T.ok(!s37.backfillRef.includes('#'), 'no synthetic backfillRef');
    T.eq(s37.contentHash, V.sha256Hex(V.canonicalize({ v: 'one' })), 'contentHash jcs of real file');
    // 内容改变 → hash 变
    fs.writeFileSync(path.join(root, s37.backfillRef), JSON.stringify({ v: 'two' }));
    const r2 = ops.recomputeInputSnapshots('601318', '2026-12-31', now);
    T.ok(r2.ok === true && r2.snapshots.find((s) => s.sourceModuleId === 'M037').contentHash !== s37.contentHash, 'content change changes hash');
    // TTL 前 1ms / 到期 / 后 1ms（M037 sameDay + M038 90d 同在 2026-12-31 23:59:59 到期）
    T.ok(ops.recomputeInputSnapshots('601318', '2026-12-31', '2026-12-31T23:59:58.999+08:00').ok === true, '1ms before expiry valid');
    T.ok(ops.recomputeInputSnapshots('601318', '2026-12-31', '2026-12-31T23:59:59.000+08:00').code === 'DEPENDENCY_UNMET', 'at expiry expired');
    T.ok(ops.recomputeInputSnapshots('601318', '2026-12-31', '2026-12-31T23:59:59.001+08:00').code === 'DEPENDENCY_UNMET', '1ms after expiry expired');
    // 冲突/歧义：同模块最新日期多个不同来源
    add('M038-601318-2026Q3-20261002B', 'M038', '2026-10-02', { v: 'q3-conflict' });
    const conflict = ops.recomputeInputSnapshots('601318', '2026-12-31', now);
    T.ok(conflict.ok === false && conflict.code === 'DEPENDENCY_SOURCE_AMBIGUOUS', 'conflict ambiguous');
    // inputSnapshotTtl 与 rules 映射：未知 kind → CONFIG_MISSING
    const badRoot = T.tmp('badmap');
    try {
      T.copyConfigs(badRoot);
      const p = path.join(badRoot, 'config', 'exam-runner.json');
      const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
      cfg.inputSnapshotTtl.M038.ttlKey = 'unknown_ttl';
      fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
      const map = LM.loadTtlMapping({ root: badRoot });
      T.ok(map.ok === false && map.code === 'CONFIG_MISSING' && map.missing.includes('TTL_KIND_UNKNOWN_M038'), 'unknown ttl kind -> CONFIG_MISSING');
    } finally { T.rm(badRoot); }
  } finally { T.rm(root); }
});
