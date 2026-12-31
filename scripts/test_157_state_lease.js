'use strict';
const T = require('./test_157_helpers');
const { RunnerState } = require('../lib/examRunnerState');

T.test('state_lease', async () => {
  const dir = T.tmp('state');
  try {
    const s = new RunnerState({ dir });
    const a = s.acquireLease('M037-601318-20261231-1530', 'runner-a', 60000, '2026-12-31T09:00:00+08:00');
    T.ok(a.ok === true && a.renewed === false, 'lease acquired');
    const b = s.acquireLease('M037-601318-20261231-1530', 'runner-b', 60000, '2026-12-31T09:00:01+08:00');
    T.ok(b.ok === false && b.code === 'LEASE_HELD' && b.holder === 'runner-a', 'second owner blocked');
    const renew = s.acquireLease('M037-601318-20261231-1530', 'runner-a', 60000, '2026-12-31T09:00:02+08:00');
    T.ok(renew.ok === true && renew.renewed === true, 'same owner renew');
    const after = s.acquireLease('M037-601318-20261231-1530', 'runner-b', 60000, '2026-12-31T09:05:00+08:00');
    T.ok(after.ok === true && after.renewed === false, 'expired lease takeover');
    const wrongRelease = s.releaseLease('M037-601318-20261231-1530', 'runner-a', '2026-12-31T09:05:01+08:00');
    T.ok(wrongRelease.ok === false && wrongRelease.code === 'LEASE_OWNER_MISMATCH', 'wrong owner release');
    const rel = s.releaseLease('M037-601318-20261231-1530', 'runner-b', '2026-12-31T09:05:02+08:00');
    T.ok(rel.ok === true, 'release');
    T.ok(s.read('M037-601318-20261231-1530').lease === null, 'lease cleared');
  } finally { T.rm(dir); }
});
