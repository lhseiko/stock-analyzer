'use strict';
const path = require('path');
const { spawn } = require('child_process');
const T = require('./test_157_helpers');
const { RunnerState } = require('../lib/examRunnerState');

function runChild(dir, examId, writer) {
  const code = `
    const { RunnerState } = require(process.argv[1]);
    const dir = process.argv[2], examId = process.argv[3], writer = process.argv[4];
    const s = new RunnerState({ dir });
    const lease = s.acquireLease(examId, writer, 60000, '2026-12-31T09:00:00+08:00');
    let started = null;
    if (lease.ok) started = s.markSendStarted(examId, { attemptId: 'att_' + writer, idempotencyKey: examId + '|att_' + writer }, '2026-12-31T09:00:01+08:00');
    process.stdout.write(JSON.stringify({ writer, lease, started }));
  `;
  return new Promise((resolve, reject) => {
    const cp = spawn(process.execPath, ['-e', code, path.resolve(__dirname, '..', 'lib', 'examRunnerState.js'), dir, examId, writer], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    cp.stdout.on('data', (d) => { out += d; });
    cp.stderr.on('data', (d) => { err += d; });
    cp.on('error', reject);
    cp.on('close', (c) => {
      if (c !== 0) return reject(new Error('child exit ' + c + ': ' + err));
      try { resolve(JSON.parse(out)); } catch (e) { reject(new Error('bad child out: ' + out + ' err=' + err)); }
    });
  });
}

T.test('single_writer', async () => {
  const dir = T.tmp('single');
  try {
    const s1 = new RunnerState({ dir });
    const s2 = new RunnerState({ dir });
    const examId = 'M037-601318-20261231-1530';
    const r = await Promise.all([
      Promise.resolve(s1.acquireLease(examId, 'writer-1', 60000, '2026-12-31T09:00:00+08:00')),
      Promise.resolve(s2.acquireLease(examId, 'writer-2', 60000, '2026-12-31T09:00:00+08:00')),
    ]);
    T.eq(r.filter((x) => x.ok).length, 1, 'exactly one writer gets lease');
    T.eq(r.filter((x) => !x.ok && x.code === 'LEASE_HELD').length, 1, 'other gets LEASE_HELD');
    const winner = r[0].ok ? s1 : s2;
    const other = r[0].ok ? s2 : s1;
    const started = winner.markSendStarted(examId, { attemptId: 'att_1', idempotencyKey: examId + '|att_1' }, '2026-12-31T09:00:01+08:00');
    T.ok(started.ok === true, 'winner markSendStarted');
    T.ok(other.canSend(examId).ok === false, 'other cannot send after started');
    const startedAgain = winner.markSendStarted(examId, { attemptId: 'att_2' }, '2026-12-31T09:00:02+08:00');
    T.ok(startedAgain.ok === false && startedAgain.code === 'SEND_ALREADY_STARTED', 'no second send_started');
    const cur = other.read(examId);
    T.eq(cur.sendStatus, 'send_started');
    T.eq(cur.attempts, 1);
    T.ok(cur.attemptId === 'att_1' && cur.idempotencyKey === examId + '|att_1', 'persisted before IO');
    // 崩溃恢复：send_started → unknown_after_send，绝不自动重发
    const rec = winner.recoverStaleLeases('2026-12-31T09:05:00+08:00', 60000);
    T.ok(rec.includes(examId), 'stale send recovered');
    const after = other.read(examId);
    T.eq(after.sendStatus, 'unknown_after_send');
    T.ok(other.canSend(examId).code === 'UNKNOWN_AFTER_SEND', 'no auto resend after unknown');
  } finally { T.rm(dir); }
});

T.test('single_writer_real_multiprocess', async () => {
  const dir = T.tmp('single-mp');
  try {
    const examId = 'M037-601318-20261231-1530';
    const results = await Promise.all(['w1', 'w2', 'w3', 'w4', 'w5', 'w6'].map((w) => runChild(dir, examId, w)));
    const leaseWins = results.filter((x) => x.lease.ok);
    const sendWins = results.filter((x) => x.started && x.started.ok);
    T.eq(leaseWins.length, 1, 'exactly one child gets lease: ' + JSON.stringify(results.map((x) => [x.writer, x.lease.ok, x.lease.code])));
    T.eq(sendWins.length, 1, 'exactly one child marks send_started');
    T.eq(results.filter((x) => !x.lease.ok && x.lease.code === 'LEASE_HELD').length, 5, 'other 5 LEASE_HELD');
    const s = new RunnerState({ dir });
    const cur = s.read(examId);
    T.eq(cur.sendStatus, 'send_started');
    T.eq(cur.attempts, 1);
    T.ok(!s.list().some((p) => p.attempts > 1), 'no duplicate attempts');
    T.ok(!require('fs').readdirSync(dir).some((f) => f.includes('.tmp-')), 'no temp files after multiprocess race');
    T.ok(!require('fs').readdirSync(dir).some((f) => f.endsWith('.lock')), 'lock released');
  } finally { T.rm(dir); }
});
