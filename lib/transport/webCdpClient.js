'use strict';
/**
 * 第 157 条 C8：Web CDP 客户端适配层（选择器驱动，fail-closed）。
 * - 只经 loopback CDP endpoint 或注入的本地 stub session；不读写 cookie/凭证；
 * - 选择器缺失 / 页面不匹配 / 未登录 / 验证码 → 明确错误码，不发送；
 * - 不自动登录、不绕过验证码、不访问非配置平台。
 */
const crypto = require('crypto');
const EP = require('../examPlatforms');

function sha256Text(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }
function err(code, message) { return Object.assign(new Error(message || code), { code }); }

function selectorsFor(config, platform) {
  const want = String(platform || '').toLowerCase();
  const rawList = Array.isArray(config && config.platforms) ? config.platforms : [];
  const raw = rawList.find((x) => x && String(x.id || '').toLowerCase() === want) || null;
  const sel = raw && raw.selectors;
  let platformConfig = raw;
  if (!platformConfig) {
    const list = EP.listPlatforms({ config, includeDisabled: true });
    platformConfig = (list || []).find((x) => String(x.id).toLowerCase() === want) || null;
  }
  if (!sel || typeof sel !== 'object') throw err('SELECTOR_CONFIG_MISSING', 'selectors missing for ' + platform);
  for (const k of ['input', 'send', 'reply']) {
    if (typeof sel[k] !== 'string' || !sel[k].trim()) throw err('SELECTOR_CONFIG_MISSING', 'selector ' + k + ' missing');
  }
  return { selectors: sel, platformConfig };
}

class CdpSession {
  constructor(endpoint, opts = {}) {
    this.endpoint = String(endpoint || '');
    this.timeoutMs = Number(opts.timeoutMs || 5000);
    this.ws = null;
    this._id = 0;
    this._pending = new Map();
  }
  connect() {
    return new Promise((resolve, reject) => {
      if (!/^ws:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(this.endpoint)) return reject(err('CDP_NON_LOOPBACK_ENDPOINT'));
      if (typeof WebSocket !== 'function') return reject(err('CDP_WEBSOCKET_UNAVAILABLE'));
      let settled = false;
      try {
        this.ws = new WebSocket(this.endpoint);
      } catch (e) { return reject(err('CDP_CONNECT_FAILED', e.message)); }
      const timer = setTimeout(() => { if (!settled) { settled = true; reject(err('CDP_CONNECT_TIMEOUT')); } }, this.timeoutMs);
      this.ws.addEventListener('open', () => { if (!settled) { settled = true; clearTimeout(timer); resolve(this); } });
      this.ws.addEventListener('error', () => { if (!settled) { settled = true; clearTimeout(timer); reject(err('CDP_CONNECT_FAILED')); } });
      this.ws.addEventListener('message', (ev) => {
        let msg = null;
        try { msg = JSON.parse(String(ev.data)); } catch (_) { return; }
        if (!msg || msg.id == null) return;
        const p = this._pending.get(msg.id);
        if (!p) return;
        this._pending.delete(msg.id);
        if (msg.error) p.reject(err('CDP_COMMAND_FAILED', msg.error.message || String(msg.error.code)));
        else p.resolve(msg.result || {});
      });
    });
  }
  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== 1) return Promise.reject(err('CDP_NOT_CONNECTED'));
    const id = ++this._id;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      const timer = setTimeout(() => {
        if (this._pending.has(id)) { this._pending.delete(id); reject(err('CDP_COMMAND_TIMEOUT')); }
      }, this.timeoutMs);
      const done = (fn) => (v) => { clearTimeout(timer); fn(v); };
      this._pending.set(id, { resolve: done(resolve), reject: done(reject) });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { this._pending.delete(id); clearTimeout(timer); reject(err('CDP_SEND_FAILED', e.message)); }
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression: String(expression), returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw err('CDP_EVAL_FAILED');
    return r.result ? r.result.value : undefined;
  }
  close() {
    try { if (this.ws) this.ws.close(); } catch (_) { /* ignore */ }
    this.ws = null;
    for (const p of this._pending.values()) { try { p.reject(err('CDP_CLOSED')); } catch (_) { /* ignore */ } }
    this._pending.clear();
  }
}

class WebCdpClient {
  constructor(opts = {}) {
    this.config = opts.config || {};
    this.platform = String(opts.platform || '').toLowerCase();
    if (!EP.isKnownTaker(this.platform, { config: this.config })) throw err('BAD_TAKER_PLATFORM');
    this.endpoint = opts.endpoint || null;
    this.session = opts.session || null;
    this.sessionFactory = opts.sessionFactory || null;
    this.replyTimeoutMs = Number(opts.replyTimeoutMs || 15000);
    this.pollMs = Number(opts.pollMs || 250);
    this._ownedSession = false;
  }

  async _getSession() {
    if (this.session) return this.session;
    if (!this.endpoint) throw err('LANE_SESSION_UNAVAILABLE', 'no CDP endpoint or session');
    if (typeof this.sessionFactory === 'function') {
      this.session = await this.sessionFactory(this.endpoint);
    } else {
      const s = new CdpSession(this.endpoint, { timeoutMs: Number(this.config.browser && this.config.browser.cdpTimeoutMs || 5000) });
      await s.connect();
      this.session = s;
      this._ownedSession = true;
    }
    return this.session;
  }

  async _sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  async _ensurePlatformPage(session, platformConfig) {
    const entry = platformConfig && platformConfig.entry ? String(platformConfig.entry) : '';
    if (!entry) return;
    const canSend = typeof session.send === 'function';
    const canNavigate = typeof session.navigate === 'function';
    if (!canSend && !canNavigate) return;
    let baseHost = null, basePath = '';
    try {
      const u = new URL(entry);
      baseHost = u.hostname.toLowerCase();
      basePath = String(u.pathname || '/').replace(/\/+$/, '') || '';
    } catch (_) { return; }
    const current = async () => {
      try {
        const href = await session.evaluate('String(location.href || "")');
        const u = new URL(String(href || ''));
        const h = u.hostname.toLowerCase();
        if (!h || !(h === baseHost || h.endsWith('.' + baseHost))) return null;
        return { host: h, path: String(u.pathname || '/').replace(/\/+$/, '') || '' };
      } catch (_) { return null; }
    };
    const cur = await current();
    if (cur) {
      // 测试 stub 的 href 可能不是 entry 根路径，保持原 host-only 行为。
      if (typeof session.probe === 'function') return;
      if (cur.path === basePath) return;
    }
    if (canNavigate) await session.navigate(entry);
    else await session.send('Page.navigate', { url: entry });
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      await this._sleep(250);
      const now = await current();
      if (now && (typeof session.probe === 'function' || now.path === basePath)) return;
    }
    throw err('PLATFORM_PAGE_NAVIGATION_FAILED', 'failed to open ' + entry);
  }

  async _probe(session, selectors) {
    if (typeof session.probe === 'function') return session.probe(selectors);
    const js = `(() => {
      const sel = ${JSON.stringify(selectors)};
      const has = (s) => { try { return !!(s && document.querySelector(s)); } catch (e) { return false; } };
      return { href: String(location.href || ''), input: has(sel.input), send: has(sel.send), reply: has(sel.reply),
        login: sel.login ? has(sel.login) : null, captcha: sel.captcha ? has(sel.captcha) : false };
    })()`;
    return session.evaluate(js);
  }

  async _currentUrl(session) {
    try {
      if (typeof session.evaluate !== 'function') return null;
      const href = String(await session.evaluate('String(location.href || "")') || '');
      return /^https?:\/\//.test(href) ? href : null;
    } catch (_) { return null; }
  }

  async _openConversationPage(session, selectors, attemptCtx) {
    const skipSel = selectors.onboardingSkip || '.onboarding-tour__skip';
    const historyBtnSel = selectors.historyButton || '.sidebar-rail-history';
    const rowSel = selectors.historyRow || '.sidebar-recent__row';
    const expected = attemptCtx && attemptCtx.conversationUrl ? String(attemptCtx.conversationUrl) : '';
    const expectedPath = expected ? (() => { try { return new URL(expected).pathname; } catch (_) { return ''; } })() : '';
    // 已有确切会话地址时直接导航最稳妥（DeepSeek/智谱/千问均支持），避免依赖各平台不同的侧栏历史行结构。
    if (expected && typeof session.send === 'function') {
      try {
        await session.send('Page.navigate', { url: expected });
        const deadline = Date.now() + 12000;
        while (Date.now() < deadline) {
          await this._sleep(250);
          const href = await this._currentUrl(session);
          if (href) {
            const path = (() => { try { return new URL(href).pathname; } catch (_) { return ''; } })();
            if (path === expectedPath) { await this._sleep(800); return true; }
          }
        }
      } catch (_) { /* fall through to history row strategy */ }
    }
    const clickSel = async (sel) => {
      const js = `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`;
      try { return await session.evaluate(js) === true; } catch (_) { return false; }
    };
    const listCount = async () => {
      try { return Number(await session.evaluate(`document.querySelectorAll(${JSON.stringify(rowSel)}).length`) || 0); } catch (_) { return 0; }
    };
    await clickSel(skipSel);
    await this._sleep(500);
    if (!(await listCount())) { await clickSel(historyBtnSel); await this._sleep(1200); }
    let n = await listCount();
    if (!n) return false;
    const tries = Math.min(n, 5);
    for (let i = 0; i < tries; i++) {
      if (i > 0) {
        await clickSel(skipSel); await this._sleep(300);
        if (!(await listCount())) { await clickSel(historyBtnSel); await this._sleep(1000); }
      }
      const clickRow = `(() => { const rows = Array.from(document.querySelectorAll(${JSON.stringify(rowSel)})); if (!rows[${i}]) return false; rows[${i}].click(); return true; })()`;
      let clicked = false;
      try { clicked = await session.evaluate(clickRow) === true; } catch (_) { clicked = false; }
      if (!clicked) continue;
      await this._sleep(1800);
      const href = await this._currentUrl(session);
      const path = href ? (() => { try { return new URL(href).pathname; } catch (_) { return ''; } })() : '';
      if (expectedPath && path !== expectedPath) continue;
      if (path && path.startsWith('/chat/')) {
        for (let k = 0; k < 15; k++) {
          const c = await this._replyCandidate(session, selectors);
          if (c && c.text) return true;
          await this._sleep(1000);
        }
        return true;
      }
    }
    return false;
  }

  async _waitStableReply(session, selectors, timeoutMs = this.replyTimeoutMs, baseline = null) {
    const deadline = Date.now() + timeoutMs;
    let last = '';
    let stable = 0;
    for (;;) {
      if (!last && selectors && selectors.captcha && typeof session.readReply !== 'function' && typeof session.evaluate === 'function') {
        const cap = await session.evaluate(`(() => { try { return !!document.querySelector(${JSON.stringify(selectors.captcha)}); } catch (e) { return false; } })()`);
        if (cap === true) throw err('CAPTCHA_REQUIRED_AFTER_SEND', 'human verification required after send click');
      }
      const c = await this._replyCandidate(session, selectors);
      const text = c && c.text ? c.text : '';
      if (text && (baseline == null || c.count > baseline)) {
        if (text === last) stable += 1; else { last = text; stable = 0; }
        if (stable >= 3) return last;
      }
      if (Date.now() >= deadline) return '';
      await this._sleep(Math.max(1, Math.min(this.pollMs, deadline - Date.now())));
    }
  }

  async preflight() {
    const { selectors, platformConfig } = selectorsFor(this.config, this.platform);
    const session = await this._getSession();
    await this._ensurePlatformPage(session, platformConfig);
    const isStub = typeof session.probe === 'function';
    let info = null;
    const deadline = Date.now() + 12000;
    for (;;) {
      info = await this._probe(session, selectors) || {};
      if (info.captcha === true) throw err('CAPTCHA_REQUIRED');
      if (info.input && info.send && (!selectors.login || info.login !== false)) break;
      if (isStub || Date.now() >= deadline) break;
      await this._sleep(300);
    }
    if (info.input && info.send) {
      if (selectors.login && info.login === false) throw err('LANE_SESSION_UNAVAILABLE', 'not logged in');
    } else if (!info.input || !info.send) {
      if (selectors.login && info.login === false) throw err('LANE_SESSION_UNAVAILABLE', 'not logged in');
      throw err('SELECTOR_MISMATCH', 'input/send selector mismatch');
    }
    const entry = platformConfig && platformConfig.entry ? platformConfig.entry : null;
    if (entry && info.href) {
      let host = null, base = null;
      try { host = new URL(String(info.href)).hostname.toLowerCase(); base = new URL(String(entry)).hostname.toLowerCase(); } catch (_) { /* invalid */ }
      if (!host || !base || (host !== base && !host.endsWith('.' + base))) throw err('SELECTOR_MISMATCH', 'page host mismatch');
    }
    return { ok: true, code: null, platform: this.platform, href: info.href || null };
  }

  async dispatch(input) {
    const i = input || {};
    const task = i.task || i;
    if (!task || !task.examId || !task.paperMarkdown) throw err('BAD_DISPATCH_TASK');
    const pf = await this.preflight();
    const { selectors } = selectorsFor(this.config, this.platform);
    const session = await this._getSession();
    const prompt = '请完成以下试卷并仅输出 JSON 答卷：\n\n' + String(task.paperMarkdown);
    const setJs = `(() => {
      const el = document.querySelector(${JSON.stringify(selectors.input)});
      if (!el) return false;
      const txt = ${JSON.stringify(prompt)};
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, txt);
      } else { el.textContent = txt; }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`;
    const okSet = await (async () => {
      if (typeof session.probe !== 'function' && typeof session.send === 'function') {
        const info = await session.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selectors.input)}); if (!el) return null; return { editable: el.isContentEditable === true, slate: !!(el.dataset && el.dataset.slateEditor), tag: String(el.tagName || '') }; })()`);
        if (info && info.editable === true) {
          // Slate 等 contenteditable 编辑器不认直接改 textContent，必须用真实输入事件（CDP Input.insertText）。
          await session.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selectors.input)}); if (!el) return false; el.focus(); const r = document.createRange(); r.selectNodeContents(el); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); return true; })()`);
          await session.send('Input.insertText', { text: prompt });
          await this._sleep(200);
          const cur = await session.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selectors.input)}); return el ? String(el.innerText || el.textContent || '') : ''; })()`);
          return !!(cur && cur.trim().length);
        }
      }
      return session.evaluate(setJs);
    })();
    if (okSet !== true) throw err('SELECTOR_MISMATCH', 'input set failed');
    if (typeof session.probe !== 'function') {
      // 部分 SPA（如智谱清言）要等下一帧才把发送按钮从 disabled 置为可用；未就绪时绝不点击。
      let ready = false;
      for (let k = 0; k < 12; k++) {
        await this._sleep(150);
        const st = await session.evaluate(`(() => { const b = document.querySelector(${JSON.stringify(selectors.send)}); if (!b) return { exists: false, disabled: true }; const cls = String(b.className || ''); const dis = b.disabled === true || b.getAttribute('aria-disabled') === 'true' || /(^|[\\s_-])disabled($|[\\s_-])|--disabled/.test(cls); return { exists: true, disabled: dis }; })()`);
        if (st && st.exists === true && st.disabled === false) { ready = true; break; }
      }
      if (!ready) throw err('SEND_BUTTON_NOT_READY', 'send button stayed disabled after input');
    }
    let baseline = null;
    if (typeof session.readReply !== 'function') {
      const before = await this._replyCandidate(session, selectors);
      if (before) baseline = before.count;
    }
    const clickJs = `(() => { const b = document.querySelector(${JSON.stringify(selectors.send)}); if (!b) return false; b.click(); return true; })()`;
    const okClick = await session.evaluate(clickJs);
    if (okClick !== true) throw err('SELECTOR_MISMATCH', 'send click failed');
    const receiptId = 'cdp_' + sha256Text(task.examId + '|' + (task.idempotencyKey || '') + '|' + Date.now()).slice(0, 16);
    const reply = await this._waitReply(session, selectors, baseline);
    const conversationUrl = await this._currentUrl(session);
    return { ok: true, receiptId, platform: this.platform, endpoint: pf.href, text: reply ? reply.text : null, replyCaptured: !!reply, conversationUrl };
  }

  async send(ctx) {
    const task = ctx && ctx.task ? ctx.task : ctx;
    return this.dispatch(task);
  }

  async _replyCandidate(session, selectors) {
    if (typeof session.readReply === 'function') {
      const text = await session.readReply(selectors);
      return { count: text ? 1 : 0, text: typeof text === 'string' ? text.trim() : '' };
    }
    const js = `(() => {
      const els = Array.from(document.querySelectorAll(${JSON.stringify(selectors.reply)}));
      const el = els.length ? els[els.length - 1] : null;
      if (!el) return { count: els.length, text: '' };
      const codes = el.querySelectorAll('pre code');
      if (codes.length) {
        const clone = codes[codes.length - 1].cloneNode(true);
        clone.querySelectorAll('.react-syntax-highlighter-line-number').forEach((n) => n.remove());
        const codeText = String(clone.textContent || '').trim();
        if (codeText) return { count: els.length, text: codeText };
      }
      return { count: els.length, text: String(el.innerText || el.textContent || '').trim() };
    })()`;
    const v = await session.evaluate(js);
    if (!v || typeof v !== 'object') return { count: 0, text: '' };
    return { count: Number(v.count || 0), text: typeof v.text === 'string' ? v.text.trim() : '' };
  }

  async _readReply(session, selectors) {
    const c = await this._replyCandidate(session, selectors);
    return c && c.text ? c.text : '';
  }

  async _waitReply(session, selectors, baseline = null) {
    const auto = session.autoReply === true;
    if (!auto) {
      const text = await this._waitStableReply(session, selectors, this.replyTimeoutMs, baseline);
      if (!text) return null;
      return { text, capturedAt: new Date().toISOString(), platform: this.platform };
    }
    const deadline = Date.now() + this.replyTimeoutMs;
    for (;;) {
      const c = await this._replyCandidate(session, selectors);
      const text = c && c.text ? c.text : '';
      if (text && (baseline == null || c.count > baseline)) {
        if (Date.now() < deadline) await this._sleep(Math.min(20, this.pollMs));
        return { text, capturedAt: new Date().toISOString(), platform: this.platform };
      }
      if (Date.now() >= deadline) return null;
      await this._sleep(Math.max(1, Math.min(this.pollMs, deadline - Date.now())));
    }
  }

  async fetchReply(attemptCtx, extra) {
    const { selectors } = selectorsFor(this.config, this.platform);
    const session = await this._getSession();
    const isStub = typeof session.readReply === 'function';
    let text = '';
    if (isStub) {
      text = await this._readReply(session, selectors);
    } else if (!attemptCtx || !attemptCtx.conversationUrl) {
      return null;
    } else {
      const c0 = await this._replyCandidate(session, selectors);
      if (c0 && c0.text) {
        text = await this._waitStableReply(session, selectors, this.replyTimeoutMs);
      } else {
        const opened = await this._openConversationPage(session, selectors, attemptCtx || {});
        if (opened) text = await this._waitStableReply(session, selectors, this.replyTimeoutMs);
      }
    }
    if (!text) return null;
    const conversationUrl = await this._currentUrl(session);
    return {
      rawAnswer: text, answer: text, text, platform: this.platform, capturedAt: new Date().toISOString(),
      examId: attemptCtx && attemptCtx.examId || null, conversationUrl,
    };
  }

  async healthCheck() {
    try {
      const pf = await this.preflight();
      return { ok: true, code: null, platform: this.platform, href: pf.href };
    } catch (e) {
      return { ok: false, code: e.code || 'CDP_PREFLIGHT_FAILED' };
    }
  }

  async close() {
    if (this._ownedSession && this.session && typeof this.session.close === 'function') {
      try { this.session.close(); } catch (_) { /* ignore */ }
    }
    this.session = null;
    this._ownedSession = false;
  }
}

module.exports = { WebCdpClient, CdpSession, selectorsFor, sha256Text };
