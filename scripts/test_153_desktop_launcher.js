#!/usr/bin/env node
'use strict';
/**
 * scripts/test_153_desktop_launcher.js — 第 153 条桌面启动器单测
 * @test-scope: local
 * 覆盖：149 标记解析矩阵/缺失/非法/重复 fail-closed、环境强制继承、
 * netstat/taskkill 只清 3005、--check/--dry-run 零副作用、
 * 子进程固定 process.execPath 且禁用裸 node/PATH、start.vbs/start.bat/
 * apply_outsource_switch.js 哈希守卫。
 * 零网络、零业务模型；只写 tmp/test-153-desktop-launcher-<pid> 与本条 outbox 证据；
 * 不杀/不起真实 3005（runSync/spawn/openBrowser 全部注入 mock）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const TASK_DIR = path.join(ROOT, 'dialogue', '153-桌面启动被拦');
const EVIDENCE = path.join(TASK_DIR, 'outbox', 'evidence', 'r153-launcher-tests.json');
const SANDBOX = path.join(ROOT, 'tmp', 'test-153-desktop-launcher-' + process.pid);

const L = require('../scripts/desktop_launcher');

const EXPECTED = {
  'start.vbs': 'ab93bc4939731d68b43393c23c74759483917672d63764465bd53610e2345c16', // [第154条] 增可选第三标记 EXAM_M099_LOCAL=on
  'start.bat': '3167e849146eb8cb2298bccbc876cfeeb8a3fd46f476feacfadef122e82706c2', // [第154条] 增可选第三标记 EXAM_M099_LOCAL=on
  'kill_port_3005.bat': '18f4c21db23e88781b5caa2c9047533749c8d420942b46217aaac5260482bcc4',
  'scripts/apply_outsource_switch.js': 'c680d40f6d257ed420916a95cd5be8267c1e83adac756210774530ca64602700',
};

const shaFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const results = [];
let pass = 0;
let fail = 0;

function t(name, fn) {
  try {
    const note = fn();
    pass += 1;
    results.push({ name, status: 'pass', note: note === undefined ? '' : String(note) });
    console.log('  ✓ ' + name + (note ? '  ' + note : ''));
  } catch (e) {
    fail += 1;
    const msg = e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e);
    results.push({ name, status: 'fail', error: msg });
    console.log('  ✗ ' + name + ' → ' + msg);
  }
}

function makeVbs(outsource, m008) {
  return [
    'Option Explicit',
    'WshShell.Environment("PROCESS")("EXAM_OUTSOURCE") = "' + outsource + '"',
    'WshShell.Environment("PROCESS")("EXAM_M008_LOCAL_CARD") = "' + m008 + '"',
    '',
  ].join('\r\n');
}

function makeSandbox(name, vbsText) {
  const dir = path.join(SANDBOX, name);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'start.vbs'), vbsText, 'utf8');
  fs.writeFileSync(path.join(dir, 'server.js'), '// test stub\n', 'utf8');
  return dir;
}

function snapshotDir(dir) {
  const rows = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else rows.push(path.relative(dir, p).replace(/\\/g, '/') + '|' + shaFile(p));
    }
  };
  walk(dir);
  rows.sort();
  return rows;
}

console.log('[153] 桌面启动器沙箱单测');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });

try {
  t('T1 149 标记解析矩阵：on/off 四种组合均可解析', () => {
    const combos = [];
    for (const o of ['on', 'off']) {
      for (const m of ['on', 'off']) {
        const r = L.parseStartMarkers(makeVbs(o, m));
        assert.deepStrictEqual(r, { examOutsource: o, m008LocalCard: m });
        combos.push(o + '/' + m);
      }
    }
    return combos.join(', ');
  });

  t('T2 标记缺失/非法/重复一律 fail-closed', () => {
    const cases = [
      ['missing_exam', 'Option Explicit\nWshShell.Environment("PROCESS")("EXAM_M008_LOCAL_CARD") = "on"\n', 'MARKER_MISSING_EXAM_OUTSOURCE'],
      ['missing_m008', 'Option Explicit\nWshShell.Environment("PROCESS")("EXAM_OUTSOURCE") = "on"\n', 'MARKER_MISSING_EXAM_M008_LOCAL_CARD'],
      ['invalid_exam', makeVbs('maybe', 'on'), 'MARKER_INVALID_EXAM_OUTSOURCE'],
      ['invalid_m008', makeVbs('on', 'YES'), 'MARKER_INVALID_EXAM_M008_LOCAL_CARD'],
      ['duplicate_exam', makeVbs('on', 'on') + 'WshShell.Environment("PROCESS")("EXAM_OUTSOURCE") = "off"\n', 'MARKER_DUPLICATE_EXAM_OUTSOURCE'],
      ['duplicate_m008', makeVbs('on', 'on') + 'WshShell.Environment("PROCESS")("EXAM_M008_LOCAL_CARD") = "off"\n', 'MARKER_DUPLICATE_EXAM_M008_LOCAL_CARD'],
      ['commented_exam', "' WshShell.Environment(\"PROCESS\")(\"EXAM_OUTSOURCE\") = \"on\"\n" + 'WshShell.Environment("PROCESS")("EXAM_M008_LOCAL_CARD") = "on"\n', 'MARKER_INVALID_EXAM_OUTSOURCE'],
    ];
    for (const [label, text, code] of cases) {
      assert.throws(() => L.parseStartMarkers(text), (e) => e && e.code === code, label);
    }
    return cases.length + ' cases';
  });

  t('T3 环境强制继承 start.vbs 标记，固定 PORT/SA_*，覆盖冲突旧值', () => {
    const env = L.buildLaunchEnv({
      EXAM_OUTSOURCE: 'off',
      EXAM_M008_LOCAL_CARD: 'off',
      PORT: '9999',
      SA_NO_AUTO_OPEN: '0',
      SA_NO_BG_AI: '0',
      PATH: '',
    }, { examOutsource: 'on', m008LocalCard: 'on' });
    assert.strictEqual(env.EXAM_OUTSOURCE, 'on');
    assert.strictEqual(env.EXAM_M008_LOCAL_CARD, 'on');
    assert.strictEqual(env.PORT, '3005');
    assert.strictEqual(env.SA_NO_AUTO_OPEN, '1');
    assert.strictEqual(env.SA_NO_BG_AI, '1');
    const env2 = L.buildLaunchEnv({ EXAM_OUTSOURCE: 'on', EXAM_M008_LOCAL_CARD: 'on' }, { examOutsource: 'off', m008LocalCard: 'on' });
    assert.strictEqual(env2.EXAM_OUTSOURCE, 'off');
    assert.strictEqual(env2.EXAM_M008_LOCAL_CARD, 'on');
    return 'forced override ok';
  });

  t('T4 --check / --dry-run 零副作用（不 spawn/不跑命令/不改文件）', () => {
    const dir = makeSandbox('dry', makeVbs('on', 'on'));
    const before = snapshotDir(dir);
    let touched = false;
    const deps = {
      execPath: process.execPath,
      env: { PATH: '' },
      log: () => {},
      spawnImpl: () => { touched = true; throw new Error('spawn must not be called'); },
      runSync: () => { touched = true; throw new Error('runSync must not be called'); },
      openBrowserImpl: () => { touched = true; throw new Error('openBrowser must not be called'); },
    };
    const r1 = L.runCli(['--check', '--root', dir], deps);
    const r2 = L.runCli(['--dry-run', '--root', dir], deps);
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.mode, 'check');
    assert.strictEqual(r1.sideEffects, false);
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.mode, 'dry-run');
    assert.strictEqual(r2.sideEffects, false);
    assert.strictEqual(r2.env.EXAM_OUTSOURCE, 'on');
    assert.strictEqual(r2.env.EXAM_M008_LOCAL_CARD, 'on');
    assert.strictEqual(r2.env.PORT, '3005');
    assert.strictEqual(touched, false);
    assert.deepStrictEqual(snapshotDir(dir), before);
    assert.strictEqual(fs.existsSync(path.join(dir, 'logs')), false);
    return 'files unchanged';
  });

  t('T5 生产哈希守卫：start.vbs/start.bat/kill_port_3005.bat/apply_outsource_switch.js 不变', () => {
    for (const [rel, expected] of Object.entries(EXPECTED)) {
      const actual = shaFile(path.join(ROOT, rel));
      assert.strictEqual(actual, expected, rel + ' sha256 变了');
    }
    const actualMarkers = L.parseStartMarkers(fs.readFileSync(path.join(ROOT, 'start.vbs'), 'utf8'));
    assert.strictEqual(actualMarkers.examOutsource, 'on');
    assert.strictEqual(actualMarkers.m008LocalCard, 'on');
    return '4 files hashed';
  });

  t('T6 netstat 仅解析 3005 LISTENING；killPort3005 只 taskkill 对应 PID', () => {
    const sample = [
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    127.0.0.1:3005         0.0.0.0:0              LISTENING       20420',
      '  TCP    [::]:3005              [::]:0                 LISTENING       20421',
      '  TCP    127.0.0.1:30050        0.0.0.0:0              LISTENING       99999',
      '  TCP    127.0.0.1:3006         0.0.0.0:0              LISTENING       88888',
      '  UDP    127.0.0.1:3005         *:*                                    77777',
    ].join('\r\n');
    assert.deepStrictEqual(L.parseListeningPids(sample, '3005'), [20420, 20421]);
    const calls = [];
    const res = L.killPort3005({
      port: '3005',
      runSync: (cmd, args) => {
        calls.push([cmd].concat(args));
        if (cmd === 'netstat') return { status: 0, stdout: sample };
        return { status: 0, stdout: '' };
      },
    });
    assert.deepStrictEqual(res.pids, [20420, 20421]);
    assert.deepStrictEqual(res.attempted, [20420, 20421]);
    assert.deepStrictEqual(calls, [
      ['netstat', '-ano'],
      ['taskkill', '/F', '/PID', '20420'],
      ['taskkill', '/F', '/PID', '20421'],
    ]);
    assert.strictEqual(calls.some((c) => c[0] === 'node' || c[0] === 'node.exe'), false);
    return 'pids=20420,20421';
  });

  t('T7 runLaunch 子进程固定 process.execPath，env 继承标记，清 3005，开浏览器', () => {
    const dir = makeSandbox('launch', makeVbs('on', 'on'));
    const calls = [];
    const sleeps = [];
    let spawned = null;
    let unrefed = false;
    let browserUrl = '';
    let pollFile = '';
    const res = L.runLaunch({
      root: dir,
      execPath: process.execPath,
      env: { EXAM_OUTSOURCE: 'off', EXAM_M008_LOCAL_CARD: 'off', PATH: '' },
      runSync: (cmd, args, options) => {
        calls.push({ cmd, args, options });
        if (cmd === 'netstat') {
          return { status: 0, stdout: '  TCP    127.0.0.1:3005    0.0.0.0:0    LISTENING    20420\r\n' };
        }
        return { status: 0, stdout: '' };
      },
      spawnImpl: (cmd, args, options) => {
        spawned = { cmd, args, options };
        return { pid: 4242, unref: () => { unrefed = true; } };
      },
      sleepImpl: (ms) => sleeps.push(ms),
      pollReadyImpl: (file) => { pollFile = file; return true; },
      openBrowserImpl: (url) => { browserUrl = url; },
      now: () => new Date('2026-12-29T08:00:00'),
    });
    assert.ok(spawned, '应调用 spawnImpl');
    assert.strictEqual(spawned.cmd, process.execPath);
    assert.strictEqual(spawned.cmd, path.resolve(process.execPath));
    assert.notStrictEqual(spawned.cmd, 'node');
    assert.deepStrictEqual(spawned.args, [path.join(dir, 'server.js')]);
    assert.strictEqual(spawned.options.cwd, dir);
    assert.strictEqual(spawned.options.detached, true);
    assert.strictEqual(spawned.options.windowsHide, true);
    assert.strictEqual(spawned.options.env.PORT, '3005');
    assert.strictEqual(spawned.options.env.SA_NO_AUTO_OPEN, '1');
    assert.strictEqual(spawned.options.env.SA_NO_BG_AI, '1');
    assert.strictEqual(spawned.options.env.EXAM_OUTSOURCE, 'on');
    assert.strictEqual(spawned.options.env.EXAM_M008_LOCAL_CARD, 'on');
    assert.strictEqual(spawned.options.env.PATH, '');
    assert.strictEqual(unrefed, true);
    assert.deepStrictEqual(calls.map((c) => c.cmd + ' ' + c.args.join(' ')), [
      'netstat -ano',
      'taskkill /F /PID 20420',
    ]);
    assert.ok(sleeps.includes(300));
    assert.strictEqual(pollFile, path.join(dir, 'data', '.server-ready'));
    assert.strictEqual(browserUrl, 'http://localhost:3005');
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.pid, 4242);
    assert.strictEqual(res.ready, true);
    assert.strictEqual(res.nodePath, process.execPath);
    assert.ok(fs.existsSync(path.join(dir, 'logs', 'server.log')), '应追加 logs/server.log');
    return 'pid=4242, browser=' + browserUrl;
  });

  t('T8 runLaunch 标记缺失 fail-closed，不杀/不起/不开浏览器', () => {
    const dir = makeSandbox('failclosed', 'Option Explicit\nWshShell.Environment("PROCESS")("EXAM_M008_LOCAL_CARD") = "on"\n');
    let bad = 0;
    assert.throws(() => L.runLaunch({
      root: dir,
      execPath: process.execPath,
      env: {},
      runSync: () => { bad += 1; throw new Error('must not run'); },
      spawnImpl: () => { bad += 1; throw new Error('must not spawn'); },
      openBrowserImpl: () => { bad += 1; throw new Error('must not open'); },
      sleepImpl: () => { bad += 1; throw new Error('must not sleep'); },
    }), (e) => e && e.code === 'MARKER_MISSING_EXAM_OUTSOURCE');
    assert.strictEqual(bad, 0);
    assert.strictEqual(fs.existsSync(path.join(dir, 'logs')), false);
    return 'CODE=MARKER_MISSING_EXAM_OUTSOURCE';
  });

  t('T9 resolveNodePath 拒绝裸 node/相对路径；pollReady 超时返回 false', () => {
    assert.throws(() => L.resolveNodePath('node'), (e) => e && e.code === 'NODE_PATH_NOT_ABSOLUTE');
    assert.throws(() => L.resolveNodePath('node.exe'), (e) => e && e.code === 'NODE_PATH_NOT_ABSOLUTE');
    assert.strictEqual(L.resolveNodePath(process.execPath), process.execPath);
    let n = 0;
    const ok = L.pollReady('x', {
      timeoutMs: 50,
      pollMs: 10,
      sleepImpl: () => { n += 1; },
      existsImpl: () => n >= 2,
    });
    assert.strictEqual(ok, true);
    const timeout = L.pollReady('x', {
      timeoutMs: 0,
      pollMs: 10,
      sleepImpl: () => { throw new Error('should not sleep on 0 timeout'); },
      existsImpl: () => false,
    });
    assert.strictEqual(timeout, false);
    return 'absolute guard ok; timeout ok';
  });
} finally {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
}

const summary = {
  task: 153,
  script: 'scripts/test_153_desktop_launcher.js',
  generatedAt: new Date().toISOString(),
  zeroNetwork: true,
  prod3005Untouched: true,
  pass,
  fail,
  total: pass + fail,
  results,
  hashGuards: Object.keys(EXPECTED).reduce((acc, rel) => {
    acc[rel] = { expected: EXPECTED[rel], actual: shaFile(path.join(ROOT, rel)), ok: shaFile(path.join(ROOT, rel)) === EXPECTED[rel] };
    return acc;
  }, {}),
};
fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
fs.writeFileSync(EVIDENCE, JSON.stringify(summary, null, 2) + '\n', 'utf8');
console.log(`[153] pass=${pass} fail=${fail} total=${pass + fail} evidence=${EVIDENCE}`);
process.exitCode = fail === 0 ? 0 : 1;