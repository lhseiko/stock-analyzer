'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { BreakerStore } = require('../lib/examEmergencyBreaker');

const CLI = path.join(__dirname, 'exam_emergency_breaker.js');

function runCli(root, args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, '--root', root, ...args], { encoding: 'utf8' });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    return { status: e.status || 1, stdout: e.stdout || '', stderr: e.stderr || e.message };
  }
}

function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r161-p4-cli-'));
  try {
    const breaker = new BreakerStore({ root });
    breaker.recordSignal({ platformKey: 'wb-desktop', accountKey: 'acct-cli', signal: 'RATE_LIMITED' });
    breaker.recordSignal({ platformKey: 'wb-desktop', accountKey: 'acct-cli', signal: 'CAPTCHA_REQUIRED' });

    const open = runCli(root, ['status', '--platform', 'wb-desktop', '--account', 'acct-cli', '--json']);
    assert.equal(open.status, 1, 'open status exit 1');
    const openJson = JSON.parse(open.stdout);
    assert.equal(openJson.anyOpen, true);
    assert.equal(openJson.targets[0].dispatchMode, 'manual_or_emergency_only');

    const missing = runCli(root, ['resume', '--platform', 'wb-desktop', '--account', 'acct-cli']);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /USER_RESUME_QUOTE_REQUIRED/);
    assert.equal(breaker.isOpen('wb-desktop', 'acct-cli'), true, '参数失败不得恢复');

    const resumed = runCli(root, [
      'resume', '--platform', 'wb-desktop', '--account', 'acct-cli',
      '--quote', '我已经完成验证，恢复这个账号', '--anchor', 'manual-test:2027-01-01T20:25+08:00', '--json',
    ]);
    assert.equal(resumed.status, 0, resumed.stderr);
    const resumedJson = JSON.parse(resumed.stdout);
    assert.equal(resumedJson.resumed, true);
    assert.equal(resumedJson.result.open, false);
    const reloaded = new BreakerStore({ root });
    assert.equal(reloaded.isOpen('wb-desktop', 'acct-cli'), false);
    assert.equal(reloaded.get('wb-desktop', 'acct-cli').resumeQuote, '我已经完成验证，恢复这个账号');

    const probeSetup = new BreakerStore({ root });
    probeSetup.recordSignal({ platformKey: 'wb-desktop', accountKey: 'acct-probe', signal: 'RATE_LIMITED' });
    probeSetup.recordSignal({ platformKey: 'wb-desktop', accountKey: 'acct-probe', signal: 'RATE_LIMITED' });
    const probeMissing = runCli(root, [
      'probe-success', '--platform', 'wb-desktop', '--account', 'acct-probe',
      '--quote', '授权低风险试探',
    ]);
    assert.equal(probeMissing.status, 2);
    assert.match(probeMissing.stderr, /USER_RESUME_ANCHOR_REQUIRED/);
    assert.equal(new BreakerStore({ root }).isOpen('wb-desktop', 'acct-probe'), true);

    const probeOk = runCli(root, [
      'probe-success', '--platform', 'wb-desktop', '--account', 'acct-probe',
      '--quote', '授权只发一个低风险小批', '--anchor', 'manual-probe:2027-01-01T20:30+08:00', '--json',
    ]);
    assert.equal(probeOk.status, 0, probeOk.stderr);
    const probeReloaded = new BreakerStore({ root });
    assert.equal(probeReloaded.isOpen('wb-desktop', 'acct-probe'), false);
    assert.equal(probeReloaded.get('wb-desktop', 'acct-probe').probeAnchor, 'manual-probe:2027-01-01T20:30+08:00');

    const closed = runCli(root, ['status', '--json']);
    assert.equal(closed.status, 0);
    const closedJson = JSON.parse(closed.stdout);
    assert.equal(closedJson.anyOpen, false);

    console.log('test_161_p4_breaker_cli: groups passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main();
