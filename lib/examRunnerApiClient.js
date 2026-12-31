'use strict';
/**
 * 第 157 条 A8/B-5：3005 受控 API 调用与超时 GET 对账。
 * 仅允许 loopback；POST 只发一次，超时/网络异常后只 GET 对账，不重复 POST。
 * 409/404 一律不重试，且不当作可重试错误。
 */
const http = require('http');
const { URL } = require('url');

function _requestJson(baseUrl, method, pathname, body, timeoutMs = 2000, extraHeaders = null) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(pathname, baseUrl); } catch (e) { return reject(Object.assign(new Error('BAD_API_URL'), { code: 'BAD_API_URL' })); }
    if (u.protocol !== 'http:' || !['127.0.0.1', '::1', 'localhost'].includes(u.hostname)) {
      return reject(Object.assign(new Error('API_NON_LOOPBACK'), { code: 'API_NON_LOOPBACK' }));
    }
    const data = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = Object.assign({}, extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {});
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = data.length; }
    let done = false;
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers,
    }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { s += c; });
      res.on('end', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        let json = null;
        try { json = JSON.parse(s); } catch (_) { /* raw */ }
        resolve({ status: res.statusCode, json, raw: s });
      });
    });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { req.destroy(); } catch (_) { /* ignore */ }
      reject(Object.assign(new Error('REQUEST_TIMEOUT'), { code: 'REQUEST_TIMEOUT', timeoutMs }));
    }, Math.max(1, Number(timeoutMs) || 2000));
    req.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(e);
    });
    if (data) req.write(data);
    req.end();
  });
}

function _normFail(res) {
  const b = res && res.json;
  const code = (b && (b.code || b.error)) || 'API_ERROR';
  return { ok: false, code, status: res ? res.status : 0, body: b || { raw: res && res.raw }, retryable: false };
}

async function getPaper(baseUrl, examId, opts = {}) {
  if (!baseUrl) return { ok: false, code: 'BAD_API_URL', status: 0, body: null };
  try {
    const r = await _requestJson(baseUrl, 'GET', '/api/exam/runner/papers/' + encodeURIComponent(examId), null, Number(opts.timeoutMs || 2000));
    if (r.status === 200 && r.json && r.json.ok === true) return { ok: true, status: 200, body: r.json };
    return _normFail(r);
  } catch (e) {
    return { ok: false, code: e.code || 'NETWORK_ERROR', status: 0, body: null, retryable: false };
  }
}

async function _postControlled(baseUrl, pathname, body, opts, reconcile) {
  const timeoutMs = Number(opts.timeoutMs || 2000);
  const headers = {};
  if (opts.idempotencyKey) headers['X-Idempotency-Key'] = String(opts.idempotencyKey);
  let post;
  try {
    post = await _requestJson(baseUrl, 'POST', pathname, body, timeoutMs, headers);
  } catch (e) {
    const initialError = e.code || 'NETWORK_ERROR';
    if (typeof reconcile !== 'function') {
      return { ok: false, code: 'API_TIMEOUT_RECONCILE_UNKNOWN', status: 0, body: null, postCount: 1, reconciled: false, initialError };
    }
    try {
      const rec = await reconcile();
      if (rec && rec.ok === true) {
        return { ok: true, status: 200, body: Object.assign({ ok: true, reconciled: true }, rec.body || {}), reconciled: true, postCount: 1, initialError };
      }
      if (rec && rec.notFound === true) {
        return { ok: false, code: 'API_TIMEOUT_RECONCILE_NOT_FOUND', status: 404, body: null, reconciled: false, postCount: 1, initialError };
      }
      return { ok: false, code: 'API_TIMEOUT_RECONCILE_UNKNOWN', status: rec && rec.status ? rec.status : 0, body: null, reconciled: false, postCount: 1, initialError };
    } catch (e2) {
      return { ok: false, code: 'API_TIMEOUT_RECONCILE_UNKNOWN', status: 0, body: null, reconciled: false, postCount: 1, initialError, reconcileError: e2.code || 'NETWORK_ERROR' };
    }
  }
  if (post.status >= 200 && post.status < 300 && post.json && post.json.ok === true) {
    return { ok: true, status: post.status, body: post.json, postCount: 1 };
  }
  const f = _normFail(post);
  return Object.assign(f, { postCount: 1 });
}

function postPaperWithReconcile(opts = {}) {
  const baseUrl = String(opts.baseUrl || '');
  const body = opts.body || {};
  const timeoutMs = Number(opts.timeoutMs || 2000);
  if (!baseUrl) return Promise.resolve({ ok: false, code: 'BAD_API_URL' });
  if (!body.examId) return Promise.resolve({ ok: false, code: 'BAD_EXAM_ID' });
  return _postControlled(baseUrl, '/api/exam/runner/papers', body, { timeoutMs, idempotencyKey: opts.idempotencyKey }, async () => {
    const get = await _requestJson(baseUrl, 'GET', '/api/exam/runner/papers/' + encodeURIComponent(body.examId), null, timeoutMs);
    if (get.status === 200 && get.json && get.json.ok === true && get.json.paper) return { ok: true, body: Object.assign({}, get.json, { action: 'get_reconcile', paper: get.json.paper }) };
    if (get.status === 404) return { ok: false, notFound: true, status: 404 };
    return { ok: false, status: get.status };
  }).then((r) => {
    if (r.ok) return Object.assign({ action: 'post' }, r.body, { ok: true, status: r.status, reconciled: r.reconciled === true, postCount: 1, body: r.body });
    return r;
  });
}

async function postTransition(baseUrl, examId, body, opts = {}) {
  if (!baseUrl) return { ok: false, code: 'BAD_API_URL', status: 0, body: null };
  const key = opts.idempotencyKey || body.idempotencyKey;
  const pathname = '/api/exam/runner/papers/' + encodeURIComponent(examId) + '/transition';
  return _postControlled(baseUrl, pathname, body, { timeoutMs: opts.timeoutMs, idempotencyKey: key }, async () => {
    const g = await getPaper(baseUrl, examId, opts);
    if (g.ok && g.body && g.body.paper && g.body.paper.state === body.to) return { ok: true, body: Object.assign({}, g.body, { paper: g.body.paper }) };
    if (g.code === 'PAPER_NOT_FOUND') return { ok: false, notFound: true, status: 404 };
    return { ok: false, status: g.status };
  });
}

async function postAttempt(baseUrl, examId, body, opts = {}) {
  if (!baseUrl) return { ok: false, code: 'BAD_API_URL', status: 0, body: null };
  const key = opts.idempotencyKey || body.idempotencyKey;
  const pathname = '/api/exam/runner/papers/' + encodeURIComponent(examId) + '/attempts';
  return _postControlled(baseUrl, pathname, body, { timeoutMs: opts.timeoutMs, idempotencyKey: key }, async () => {
    const g = await getPaper(baseUrl, examId, opts);
    if (g.ok && g.body && g.body.paper && Array.isArray(g.body.paper.attempts)
      && g.body.paper.attempts.some((a) => a && a.attemptId === body.attemptId)) {
      return { ok: true, body: { ok: true, paper: g.body.paper } };
    }
    if (g.code === 'PAPER_NOT_FOUND') return { ok: false, notFound: true, status: 404 };
    return { ok: false, status: g.status };
  });
}

async function postReview(baseUrl, examId, body, opts = {}) {
  if (!baseUrl) return { ok: false, code: 'BAD_API_URL', status: 0, body: null };
  const key = opts.idempotencyKey || body.idempotencyKey;
  const pathname = '/api/exam/runner/papers/' + encodeURIComponent(examId) + '/review';
  return _postControlled(baseUrl, pathname, body, { timeoutMs: opts.timeoutMs, idempotencyKey: key }, async () => {
    const g = await getPaper(baseUrl, examId, opts);
    if (g.ok && g.body && g.body.paper && Array.isArray(g.body.paper.attempts)) {
      const a = g.body.paper.attempts.find((x) => x && x.attemptId === body.attemptId);
      if (a && a.review) return { ok: true, body: { ok: true, paper: g.body.paper, reviewPass: g.body.paper.reviewPass === true } };
    }
    if (g.code === 'PAPER_NOT_FOUND') return { ok: false, notFound: true, status: 404 };
    return { ok: false, status: g.status };
  });
}

async function postAnswer(baseUrl, body, opts = {}) {
  if (!baseUrl) return { ok: false, code: 'BAD_API_URL', status: 0, body: null };
  const key = opts.idempotencyKey || body.idempotencyKey;
  return _postControlled(baseUrl, '/api/exam/runner/answers', body, { timeoutMs: opts.timeoutMs, idempotencyKey: key }, async () => {
    // 没有独立 GET /answers 端点：仅在带 sourceExamId 时借 GET paper 做只读对账
    if (!body.sourceExamId) return { ok: false, status: 0 };
    const g = await getPaper(baseUrl, body.sourceExamId, opts);
    if (g.ok && g.body && g.body.paper && Array.isArray(g.body.paper.attempts)
      && g.body.paper.attempts.some((a) => a && a.attemptId === body.attemptId)) {
      return { ok: true, body: { ok: true, answerId: body.answerId || null, answer: null, reconciledByPaper: true } };
    }
    if (g.code === 'PAPER_NOT_FOUND') return { ok: false, notFound: true, status: 404 };
    return { ok: false, status: g.status };
  });
}

async function postAnswerAttempt(baseUrl, answerId, body, opts = {}) {
  if (!baseUrl) return { ok: false, code: 'BAD_API_URL', status: 0, body: null };
  const key = opts.idempotencyKey || body.idempotencyKey;
  return _postControlled(baseUrl, '/api/exam/runner/answers/' + encodeURIComponent(answerId) + '/attempts', body, { timeoutMs: opts.timeoutMs, idempotencyKey: key }, null);
}

module.exports = {
  postPaperWithReconcile,
  getPaper,
  postTransition,
  postAttempt,
  postReview,
  postAnswer,
  postAnswerAttempt,
  _requestJson,
};
