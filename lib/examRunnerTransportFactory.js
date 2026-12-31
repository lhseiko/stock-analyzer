'use strict';
/**
 * 第 157 条 C8：runner 传输选择工厂（fail-closed）。
 * 生产默认返回 NO_AUTHORIZED_TRANSPORT；fake 仅 NODE_ENV=test + SA_EXAM_RUNNER_TEST_ROOT 临时目录。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const EP = require('./examPlatforms');

function isTempTestRoot(root) {
  if (!root) return false;
  try {
    const r = path.resolve(root);
    const tmp = path.resolve(os.tmpdir());
    if (!r.startsWith(tmp + path.sep)) return false;
    const rel = path.relative(tmp, r);
    if (!rel || rel.startsWith('..')) return false;
    return /(^|[\\/])(test|tmp|fake|catch-up|157)[-_0-9A-Za-z]*/i.test(rel) || rel.length > 0;
  } catch (_) { return false; }
}
function fakeTestAllowed(opts = {}) {
  const root = opts.root || process.env.SA_EXAM_RUNNER_TEST_ROOT || '';
  return process.env.NODE_ENV === 'test' && !!root && isTempTestRoot(root) && opts.testMode !== false;
}
function loadFakeReplies(root, opts = {}) {
  if (opts.fakeReplies) return opts.fakeReplies;
  const f = path.join(path.resolve(root), 'exam', 'run', 'test-fake-replies.json');
  if (!fs.existsSync(f)) return {};
  try { return JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch (_) { return {}; }
}

function createFakeTransport(opts = {}) {
  const { FakeTransport } = require('./transport/fake');
  const fake = new FakeTransport({ failNext: opts.failNext === true });
  const replies = loadFakeReplies(opts.root, opts);
  const defaultReply = replies && replies.defaultReply ? replies.defaultReply : (replies && replies.rawAnswer ? replies : null);
  const map = (replies && replies.replies) || {};
  const adapter = {
    name: 'fake',
    stub: true,
    async preflight() { return { ok: true, code: null, transport: 'fake' }; },
    async healthCheck() { return { ok: true, code: null, transport: 'fake' }; },
    async send(msg) { return fake.send(msg); },
    async fetchReply(ctx) {
      const key = typeof ctx === 'string' ? ctx : (ctx && (ctx.idempotencyKey || ctx.key));
      const direct = await fake.fetchReply(key);
      if (direct) return direct;
      return map[key] || defaultReply || null;
    },
    stats() { return fake.stats(); },
    async close() { return fake.close(); },
    _fake: fake,
  };
  return adapter;
}

function createRunnerTransport(opts = {}) {
  const cfg = opts.config || EP.safeLoadRunnerConfig({ configPath: opts.configPath }) || {};
  if (opts.testTransport === 'fake') {
    if (!fakeTestAllowed({ root: opts.root || opts.testRoot, testMode: true })) {
      return { ok: false, code: 'TEST_TRANSPORT_FORBIDDEN', mode: 'fail_closed' };
    }
    return { ok: true, name: 'fake', transport: createFakeTransport({ root: opts.root || opts.testRoot, fakeReplies: opts.fakeReplies, failNext: opts.failNext }) };
  }
  const platform = String(opts.platform || '').toLowerCase();
  if (opts.allowFileBridge === true && cfg.fileBridgeEnabled === true) {
    const { FileBridgeTransport } = require('./transport/fileBridge');
    const t = new FileBridgeTransport({ root: opts.root, platform });
    return { ok: true, name: 'fileBridge', transport: t };
  }
  if (platform && cfg.dispatchOwner === 'runner' && cfg.paperContextBoundary === 'db_file_only') {
    try {
      const { WebCdpTransport } = require('./transport/webCdp');
      const { WebCdpClient } = require('./transport/webCdpClient');
      const t = new WebCdpTransport({
        root: opts.root, platform, config: cfg,
        cdpClient: opts.cdpClient, spawnImpl: opts.spawnImpl, assumeReady: opts.assumeReady,
        debugHost: '127.0.0.1', debugPort: opts.debugPort,
        resolvePageEndpointImpl: opts.resolvePageEndpointImpl,
      });
      let client = opts.cdpClient || null;
      const ensureClient = async () => {
        if (opts.cdpClient) {
          if (!t.child) {
            try { await t.start(); } catch (e) {
              return { ok: false, code: e && e.code || 'BROWSER_START_FAILED', message: e && e.message };
            }
          }
          return { ok: true, client };
        }
        if (!t.child) {
          try { await t.start(); } catch (e) {
            return { ok: false, code: e && e.code || 'BROWSER_START_FAILED', message: e && e.message };
          }
        }
        if (!t.endpoint) return { ok: false, code: 'CDP_PAGE_TARGET_MISSING' };
        if (!client) {
          client = new WebCdpClient({
            config: cfg, platform, endpoint: t.endpoint,
            replyTimeoutMs: Number((cfg.runner && cfg.runner.replyTimeoutMs) || 15000),
            pollMs: Number((cfg.runner && cfg.runner.pollMs) || 1000),
          });
          t.cdpClient = client;
        }
        return { ok: true, client };
      };
      return {
        ok: true, name: 'webCdp', transport: {
          name: 'webCdp',
          async preflight() {
            const got = await ensureClient();
            if (!got.ok) return got;
            try { return await t.preflight(got.client); } catch (e) { return { ok: false, code: e && e.code || 'TRANSPORT_PREFLIGHT_FAILED', message: e && e.message }; }
          },
          async healthCheck() {
            const got = await ensureClient();
            if (!got.ok) return got;
            try { return await t.preflight(got.client); } catch (e) { return { ok: false, code: e && e.code || 'TRANSPORT_HEALTH_FAILED', message: e && e.message }; }
          },
          async send(msg) {
            const got = await ensureClient();
            if (!got.ok) throw Object.assign(new Error(got.code), { code: got.code });
            return t.send(msg);
          },
          async fetchReply(ctx) {
            const got = await ensureClient();
            if (!got.ok) return null;
            try { return await t.fetchReply(ctx, got.client); } catch (e) { return null; }
          },
          async close() {
            if (client && typeof client.close === 'function') { try { await client.close(); } catch (_) { /* ignore */ } }
            return t.stop();
          },
        },
      };
    } catch (e) {
      return { ok: false, code: e.code || 'NO_AUTHORIZED_TRANSPORT', message: e.message };
    }
  }
  return { ok: false, code: 'NO_AUTHORIZED_TRANSPORT', mode: 'fail_closed' };
}

module.exports = { createRunnerTransport, fakeTestAllowed, isTempTestRoot, loadFakeReplies };
