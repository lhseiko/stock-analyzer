'use strict';
/**
 * 第 157 条 C7：runner 自持 Edge + 独立 profile + loopback CDP。
 * 约束：
 *  - 只能由 runner 自己 child_process.spawn 启动（lifecycleOwner=runner），禁止连接任何 AI 内置浏览器/日常浏览器；
 *  - 只允许 loopback 调试地址；profile 固定 exam/run/browser-profiles/<platform>；
 *  - 不读取/不写入任何账号、cookie、token；首次登录/验证码由用户或授权操作者手工完成；
 *  - 生产接线由 transport factory 构造 WebCdpClient 并绑定页面级 CDP endpoint；测试仍可注入 stub client。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { spawn: realSpawn } = require('child_process');
const EP = require('../examPlatforms');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function assertLoopbackHost(host) {
  if (!LOOPBACK_HOSTS.has(String(host))) throw Object.assign(new Error('CDP_NON_LOOPBACK: ' + host), { code: 'CDP_NON_LOOPBACK' });
  return String(host);
}

function resolveEdgeExecutable(opts = {}, cfg = {}) {
  const b = (cfg && cfg.browser) || {};
  const envName = b.executablePathEnv || 'SA_EDGE_EXECUTABLE';
  const p = opts.executablePath || process.env[envName] || b.executablePath || '';
  if (!p) throw Object.assign(new Error('BROWSER_EXECUTABLE_MISSING'), { code: 'BROWSER_EXECUTABLE_MISSING' });
  // 禁止指向 AI 内置浏览器/日常浏览器进程目录（只做命名路径检查，不探测外部进程）
  const low = String(p).toLowerCase();
  const bad = Array.isArray(b.aiBrowserProcessPatterns) ? b.aiBrowserProcessPatterns : ['doubao', 'muse'];
  if (bad.some((x) => low.includes(String(x).toLowerCase()))) {
    throw Object.assign(new Error('AI_BROWSER_EXECUTABLE_FORBIDDEN'), { code: 'AI_BROWSER_EXECUTABLE_FORBIDDEN' });
  }
  if (!/msedge(\.exe)?$/i.test(path.basename(String(p)))) {
    throw Object.assign(new Error('BROWSER_EXECUTABLE_NOT_EDGE'), { code: 'BROWSER_EXECUTABLE_NOT_EDGE' });
  }
  const minMajor = Number(b.minMajorVersion || 100);
  const verRaw = opts.edgeVersion || opts.version || process.env.SA_EDGE_VERSION || null;
  if (verRaw != null && verRaw !== '') {
    const m = /(\d+)(?:\.\d+)?/.exec(String(verRaw));
    const major = m ? Number(m[1]) : NaN;
    if (!Number.isFinite(major) || major < minMajor) {
      throw Object.assign(new Error('BROWSER_VERSION_UNSUPPORTED: ' + verRaw + ' < ' + minMajor), { code: 'BROWSER_VERSION_UNSUPPORTED', major, minMajor });
    }
  }
  return path.resolve(p);
}

function resolvePageEndpoint(browserEndpoint, opts = {}) {
  const timeoutMs = Math.max(100, Number(opts.timeoutMs || 5000));
  let u;
  try { u = new URL(String(browserEndpoint || '')); } catch (e) {
    return Promise.reject(Object.assign(new Error('CDP_ENDPOINT_INVALID'), { code: 'CDP_ENDPOINT_INVALID' }));
  }
  if (u.protocol !== 'ws:' || !LOOPBACK_HOSTS.has(u.hostname) || !u.port) {
    return Promise.reject(Object.assign(new Error('CDP_NON_LOOPBACK_ENDPOINT'), { code: 'CDP_NON_LOOPBACK_ENDPOINT' }));
  }
  const host = u.hostname === 'localhost' ? '127.0.0.1' : u.hostname;
  const deadline = Date.now() + timeoutMs;
  const once = () => new Promise((resolve) => {
    const req = http.get({ hostname: host, port: Number(u.port), path: '/json/list', timeout: Math.max(200, Math.min(1500, deadline - Date.now())) }, (res) => {
      let body = '';
      res.on('data', (c) => { body += String(c || ''); });
      res.on('end', () => {
        try {
          const list = JSON.parse(body);
          if (Array.isArray(list)) {
            const page = list.find((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string'
              && /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(t.webSocketDebuggerUrl));
            if (page) return resolve({ ok: true, endpoint: page.webSocketDebuggerUrl, url: page.url || null });
          }
        } catch (_) { /* retry */ }
        resolve({ ok: false });
      });
    });
    req.on('timeout', () => { try { req.destroy(); } catch (_) { /* ignore */ } resolve({ ok: false }); });
    req.on('error', () => resolve({ ok: false }));
  });
  return (async () => {
    for (;;) {
      const r = await once();
      if (r.ok) return { endpoint: r.endpoint, url: r.url };
      if (Date.now() >= deadline) throw Object.assign(new Error('CDP_PAGE_TARGET_MISSING'), { code: 'CDP_PAGE_TARGET_MISSING' });
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
}

class WebCdpTransport extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.opts = opts;
    this.root = path.resolve(opts.root || path.join(__dirname, '..', '..'));
    this.config = opts.config || EP.safeLoadRunnerConfig({ configPath: opts.configPath }) || {};
    this.b = this.config.browser || {};
    if (this.config.dispatchOwner !== 'runner') {
      throw Object.assign(new Error('DISPATCH_OWNER_FORBIDDEN'), { code: 'DISPATCH_OWNER_FORBIDDEN' });
    }
    if (this.config.paperContextBoundary !== 'db_file_only') {
      throw Object.assign(new Error('POLICY_CONTEXT_BOUNDARY_INVALID'), { code: 'POLICY_CONTEXT_BOUNDARY_INVALID' });
    }
    if (this.b.lifecycleOwner !== 'runner') {
      throw Object.assign(new Error('BROWSER_LIFECYCLE_NOT_RUNNER'), { code: 'BROWSER_LIFECYCLE_NOT_RUNNER' });
    }
    this.platform = String(opts.platform || '').toLowerCase();
    if (!EP.isKnownTaker(this.platform)) throw Object.assign(new Error('BAD_TAKER_PLATFORM'), { code: 'BAD_TAKER_PLATFORM' });
    this.host = assertLoopbackHost(opts.debugHost || this.b.debugHost || '127.0.0.1');
    const profilesRoot = path.resolve(this.root, this.b.profilesDir || 'exam/run/browser-profiles');
    this.profileDir = path.join(profilesRoot, this.platform);
    if (!this.profileDir.startsWith(profilesRoot + path.sep)) throw Object.assign(new Error('BROWSER_PROFILE_ESCAPE'), { code: 'BROWSER_PROFILE_ESCAPE' });
    this.spawnImpl = opts.spawnImpl || realSpawn;
    this.assumeReady = opts.assumeReady === true || !!opts.spawnImpl;
    this.startupTimeoutMs = Number(opts.startupTimeoutMs || 15000);
    this.resolvePageEndpointImpl = opts.resolvePageEndpointImpl || resolvePageEndpoint;
    this.child = null;
    this.endpoint = null;
    this.startedAt = null;
    this.closed = false;
    this.stderrTail = '';
    this.cdpClient = opts.cdpClient || null;
  }

  buildLaunchArgs() {
    const args = [
      '--remote-debugging-address=' + this.host,
      '--remote-debugging-port=' + String((this.opts.debugPort == null ? 0 : this.opts.debugPort)),
      '--user-data-dir=' + this.profileDir,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-extensions',
      '--disable-component-update',
      '--disable-features=Translate,OptimizationHints',
      '--window-size=1280,900',
    ];
    if (this.b.headless !== false && this.opts.headless !== false) args.push('--headless=new');
    args.push('about:blank');
    return args;
  }

  async start() {
    if (this.closed) throw Object.assign(new Error('TRANSPORT_CLOSED'), { code: 'TRANSPORT_CLOSED' });
    if (this.child) return { ok: true, pid: this.child.pid, endpoint: this.endpoint, reused: true, stub: this.assumeReady && !this.endpoint };
    const exe = resolveEdgeExecutable(this.opts, this.config);
    if (!this.opts.spawnImpl && !fs.existsSync(exe)) throw Object.assign(new Error('BROWSER_EXECUTABLE_MISSING'), { code: 'BROWSER_EXECUTABLE_MISSING' });
    fs.mkdirSync(this.profileDir, { recursive: true });
    const args = this.buildLaunchArgs();
    const child = this.spawnImpl(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    this.startedAt = new Date().toISOString();
    let timer = null;
    const done = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (v) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); resolve(v); } };
      const fail = (e) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); reject(e); } };
      const scan = (chunk) => {
        const s = String(chunk || '');
        this.stderrTail = (this.stderrTail + s).slice(-4096);
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(s);
        if (m) {
          const ep = m[1];
          const host = (/^ws:\/\/([^:/]+)(?::(\d+))?/.exec(ep) || [])[1];
          try {
            assertLoopbackHost(host);
            if (this.host === '127.0.0.1' && host !== '127.0.0.1' && host !== 'localhost') throw Object.assign(new Error('CDP_NON_LOOPBACK'), { code: 'CDP_NON_LOOPBACK' });
          } catch (e) { fail(e); return; }
          this.endpoint = ep;
          finish({ ok: true, pid: child.pid, endpoint: ep, profileDir: this.profileDir, stub: false });
        }
      };
      if (child.stdout && child.stdout.on) child.stdout.on('data', scan);
      if (child.stderr && child.stderr.on) child.stderr.on('data', scan);
      if (child.on) {
        child.on('error', (e) => fail(Object.assign(new Error('BROWSER_SPAWN_FAILED: ' + e.message), { code: 'BROWSER_SPAWN_FAILED' })));
        child.on('exit', (code, sig) => {
          if (!this.endpoint) fail(Object.assign(new Error('BROWSER_EXITED_BEFORE_READY'), { code: 'BROWSER_EXITED_BEFORE_READY', exitCode: code, signal: sig }));
          this.emit('exit', code, sig);
        });
      }
      if (this.assumeReady) {
        this.endpoint = this.endpoint || 'ws://127.0.0.1:0/devtools/browser/stub';
        finish({ ok: true, pid: child.pid || 0, endpoint: this.endpoint, profileDir: this.profileDir, stub: true });
      } else {
        timer = setTimeout(() => fail(Object.assign(new Error('BROWSER_START_TIMEOUT'), { code: 'BROWSER_START_TIMEOUT' })), this.startupTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
    });
    const ready = await done;
    if (this.assumeReady) return ready;
    try {
      const page = await this.resolvePageEndpointImpl(ready.endpoint, { timeoutMs: Math.min(this.startupTimeoutMs, 8000) });
      this.endpoint = page.endpoint;
      return Object.assign({}, ready, { browserEndpoint: ready.endpoint, endpoint: page.endpoint, pageUrl: page.url || null });
    } catch (e) {
      try { if (child && typeof child.kill === 'function') child.kill('SIGTERM'); } catch (_) { /* ignore */ }
      this.child = null;
      this.endpoint = null;
      throw e;
    }
  }

  async dispatch(task, cdpClient) {
    if (!this.child) throw Object.assign(new Error('BROWSER_NOT_STARTED'), { code: 'BROWSER_NOT_STARTED' });
    const client = cdpClient || this.opts.cdpClient;
    if (!client || typeof client.dispatch !== 'function') {
      // 本轮不实现真实网页操作，避免任何未经授权的真实外呼
      throw Object.assign(new Error('CDP_DISPATCH_STUB_ONLY'), { code: 'CDP_DISPATCH_STUB_ONLY' });
    }
    if (!task || !task.examId || !task.paperMarkdown) throw Object.assign(new Error('BAD_DISPATCH_TASK'), { code: 'BAD_DISPATCH_TASK' });
    if (!this.endpoint || !/^ws:\/\/127\.0\.0\.1:|^ws:\/\/localhost:/.test(this.endpoint)) {
      throw Object.assign(new Error('CDP_NON_LOOPBACK_ENDPOINT'), { code: 'CDP_NON_LOOPBACK_ENDPOINT' });
    }
    return client.dispatch({ endpoint: this.endpoint, profileDir: this.profileDir, platform: this.platform, task });
  }

  async preflight(client) {
    const c = client || this.cdpClient || this.opts.cdpClient;
    if (!c || typeof c.preflight !== 'function') return { ok: false, code: 'CDP_CLIENT_MISSING' };
    return c.preflight({ endpoint: this.endpoint, profileDir: this.profileDir, platform: this.platform });
  }

  async send(attemptCtx) {
    const ctx = attemptCtx || {};
    const task = ctx.task || ctx;
    return this.dispatch(task, this.cdpClient || this.opts.cdpClient);
  }

  async fetchReply(attemptCtx, client) {
    const c = client || this.cdpClient || this.opts.cdpClient;
    if (!c || typeof c.fetchReply !== 'function') return null;
    return c.fetchReply(attemptCtx || {}, { endpoint: this.endpoint, profileDir: this.profileDir, platform: this.platform });
  }

  async healthCheck() {
    return this.preflight();
  }

  async stop() {
    const child = this.child;
    this.child = null;
    this.endpoint = null;
    this.closed = true;
    if (!child) return { ok: true, stopped: false };
    try {
      if (typeof child.kill === 'function') child.kill('SIGTERM');
    } catch (e) { /* 回收失败不掩盖 */ }
    return { ok: true, stopped: true, pid: child.pid || 0 };
  }

  status() {
    return { platform: this.platform, host: this.host, profileDir: this.profileDir, running: !!this.child, endpoint: this.endpoint, startedAt: this.startedAt, closed: this.closed };
  }
}

module.exports = { WebCdpTransport, resolveEdgeExecutable, resolvePageEndpoint, assertLoopbackHost, LOOPBACK_HOSTS };
