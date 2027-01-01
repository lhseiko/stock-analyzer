#!/usr/bin/env node
// @test-scope: local（纯本地临时目录/127.0.0.1 回环测试，无外网访问）
'use strict';

/**
 * 第 161 条 #24：应急桥诊断器纯行为测试。
 * 不监听端口、不访问生产数据、不触发扫描；只验证状态归类和补救建议。
 */

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const S = require('./exam_emergency_status');

const CLI = path.join(__dirname, 'exam_emergency_status.js');

let checkCount = 0;
function check(name, fn) {
  fn();
  checkCount += 1;
  console.log(`ok - ${name}`);
}

const NOW = Date.parse('2027-01-01T19:40:00+08:00');
const iso = (offsetMs) => new Date(NOW - offsetMs).toISOString();

check('两个 watcher 均新鲜且无错误时总体为 ok', () => {
  const health = S.evaluateHealth({
    inbox: {
      http: {
        reachable: true,
        watcher: {
          active: true,
          mode: 'resident_polling',
          lastSuccessAt: iso(3000),
          consecutiveErrors: 0,
          totals: { scans: 10, freshFiles: 2, needsRepairFiles: 0, noopFiles: 8, errors: 0 },
        },
      },
    },
    review: {
      http: {
        reachable: true,
        watcher: {
          active: true,
          mode: 'resident_review_polling',
          lastSuccessAt: iso(5000),
          consecutiveErrors: 0,
          totals: { scans: 20, submitted: 2, idempotent: 14, blocked: 0, errors: 0 },
          files: {},
        },
      },
    },
  }, NOW);
  assert.strictEqual(health.severity, 'ok');
  assert.strictEqual(health.ok, true);
  assert.deepStrictEqual(health.actions, []);
});

check('3005 不可达时给出启动命令并返回 error', () => {
  const health = S.evaluateHealth({
    baseUrl: 'http://127.0.0.1:3005',
    inbox: {
      http: { reachable: false, error: 'ECONNREFUSED' },
      file: { active: true, lastPersistedAt: iso(600000) },
    },
    review: {
      http: { reachable: false, error: 'ECONNREFUSED' },
      file: { active: true, lastPersistedAt: iso(600000) },
    },
  }, NOW);
  assert.strictEqual(health.severity, 'error');
  assert.strictEqual(health.components.inbox.reachable, false);
  assert.ok(health.actions.some((a) => a.code === 'SERVER_DOWN' && a.action.includes('server.js')));
});

check('review grant 配额阻断保留“不改 used/不重用 grant”建议', () => {
  const health = S.evaluateHealth({
    review: {
      http: {
        reachable: true,
        watcher: {
          active: true,
          lastSuccessAt: iso(4000),
          files: {
            'pkg/reviews/wb-review.json': {
              packageId: 'pkg',
              file: 'wb-review.json',
              lastStatus: 'blocked',
              lastErrorCode: 'EMERGENCY_GRANT_QUOTA_EXCEEDED',
              lastMessage: 'daily limit reached',
            },
          },
        },
      },
    },
  }, NOW);
  const action = health.actions.find((a) => a.code === 'EMERGENCY_GRANT_QUOTA_EXCEEDED');
  assert.ok(action);
  assert.strictEqual(action.packageId, 'pkg');
  assert.strictEqual(action.file, 'wb-review.json');
  assert.ok(action.action.includes('不要删除/改写 used'));
});

check('WB JSON 缺字段时明确不能代填 decision', () => {
  const result = S.evaluateWatcher('review', {
    http: {
      reachable: true,
      watcher: {
        active: true,
        lastSuccessAt: iso(4000),
        files: {
          x: { packageId: 'p', file: 'bad.json', lastStatus: 'blocked', lastErrorCode: 'REVIEW_FIELDS_MISSING' },
        },
      },
    },
  }, NOW);
  assert.strictEqual(result.severity, 'error');
  assert.ok(result.actions[0].action.includes('不代填 decision'));
});

check('autoSubmit 未开启只是 info，不判为服务故障', () => {
  const result = S.evaluateWatcher('review', {
    http: {
      reachable: true,
      watcher: {
        active: true,
        lastSuccessAt: iso(4000),
        files: {
          x: { packageId: 'p', file: 'wb.json', lastStatus: 'skipped', lastErrorCode: 'AUTO_SUBMIT_NOT_ENABLED' },
        },
      },
    },
  }, NOW);
  assert.strictEqual(result.severity, 'ok');
  assert.strictEqual(result.actions.length, 0, 'skipped 文件不是当前 blocked/retry，不重复告警');
});

check('inbox 新答案 CONTENT_INJECTION 被映射为新增版本建议', () => {
  const result = S.evaluateWatcher('inbox', {
    http: {
      reachable: true,
      watcher: {
        active: true,
        lastSuccessAt: iso(4000),
        lastSummary: {
          fresh: [{
            packageId: 'pkg',
            file: 'answer.md',
            ok: false,
            state: 'IMPORTED',
            issueCodes: ['CONTENT_INJECTION'],
          }],
        },
      },
    },
  }, NOW);
  assert.strictEqual(result.severity, 'error');
  assert.strictEqual(result.actions[0].code, 'CONTENT_INJECTION');
  assert.ok(result.actions[0].action.includes('新增不含 HTML'));
});

check('active 但长时间无成功扫描判为心跳过期', () => {
  const result = S.evaluateWatcher('review', {
    staleMs: 150000,
    http: {
      reachable: true,
      watcher: { active: true, mode: 'resident_review_polling', lastSuccessAt: iso(300000) },
    },
  }, NOW);
  assert.strictEqual(result.severity, 'error');
  assert.ok(result.actions.some((a) => a.code === 'WATCHER_STALE'));
});

check('watcher 被显式关闭为 warn，而不是崩溃', () => {
  const result = S.evaluateWatcher('inbox', {
    http: {
      reachable: true,
      watcher: { active: false, mode: 'resident_polling', stoppedAt: iso(1000) },
    },
  }, NOW);
  assert.strictEqual(result.severity, 'warn');
  assert.strictEqual(result.actions[0].code, 'WATCHER_DISABLED');
});

check('同一文件的重复错误动作去重', () => {
  const health = S.evaluateHealth({
    review: {
      http: {
        reachable: true,
        watcher: {
          active: true,
          lastSuccessAt: iso(4000),
          lastError: { code: 'SCAN_ERROR', message: 'boom' },
          consecutiveErrors: 2,
          files: {
            a: { packageId: 'p', file: 'a.json', lastStatus: 'blocked', lastErrorCode: 'SCAN_ERROR', lastMessage: 'boom' },
          },
        },
      },
    },
  }, NOW);
  const scanActions = health.actions.filter((a) => a.code === 'SCAN_ERROR');
  assert.strictEqual(scanActions.length, 2, '全局扫描错误和具体文件错误位置不同，应分别保留');
  assert.strictEqual(new Set(health.actions.map((a) => `${a.packageId}|${a.file}|${a.detail}`)).size, health.actions.length);
});

check('文本输出包含总体状态和中文动作', () => {
  const health = S.evaluateHealth({
    inbox: { http: { reachable: false, error: 'ECONNREFUSED' } },
    review: { http: { reachable: false, error: 'ECONNREFUSED' } },
  }, NOW);
  const text = S.formatText(health);
  assert.ok(text.includes('应急桥诊断'));
  assert.ok(text.includes('SERVER_DOWN'));
  assert.ok(text.includes('只读'));
});

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timeout after 10s: ${args.join(' ')}`));
    }, 10_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

function listenOnEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

function makeTempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa161-status-cli-'));
}

async function checkAsync(name, fn) {
  await fn();
  checkCount += 1;
  console.log(`ok - ${name}`);
}

(async () => {
  await checkAsync('真实 CLI 在线态退出码为 0，且无 libuv 断言崩溃', async () => {
    const root = makeTempRoot();
    const server = http.createServer((req, res) => {
      const kind = req.url.includes('/inbox-watcher') ? 'inbox' : 'review';
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({
        ok: true,
        watcher: {
          active: true,
          mode: kind === 'inbox' ? 'resident_polling' : 'resident_review_polling',
          lastSuccessAt: new Date().toISOString(),
          consecutiveErrors: 0,
          totals: {},
          files: {},
        },
      }));
    });
    let result;
    try {
      const port = await listenOnEphemeral(server);
      result = await runCli(['--json', '--base-url', `http://127.0.0.1:${port}`, '--root', root]);
    } finally {
      await closeServer(server);
      fs.rmSync(root, { recursive: true, force: true });
    }
    assert.strictEqual(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);
    assert.ok(!/Assertion failed|UV_HANDLE_CLOSING|libuv/i.test(`${result.stdout}\n${result.stderr}`));
    const json = JSON.parse(result.stdout);
    assert.strictEqual(json.ok, true);
    assert.strictEqual(json.severity, 'ok');
  });

  await checkAsync('真实 CLI 连接拒绝时退出码为 1，并输出 SERVER_DOWN 回退提示', async () => {
    const root = makeTempRoot();
    const server = http.createServer();
    let port;
    try {
      port = await listenOnEphemeral(server);
      await closeServer(server);
      const result = await runCli(['--base-url', `http://127.0.0.1:${port}`, '--root', root]);
      assert.strictEqual(result.status, 1, `stdout=${result.stdout}\nstderr=${result.stderr}`);
      assert.ok(result.stdout.includes('SERVER_DOWN'));
      assert.ok(result.stdout.includes('server.js'));
      assert.ok(!/Assertion failed|UV_HANDLE_CLOSING|libuv/i.test(`${result.stdout}\n${result.stderr}`));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  console.log(`\ncheckCount=${checkCount}, ok=${checkCount}`);
})().catch((error) => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
