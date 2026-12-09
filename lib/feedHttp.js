// lib/feedHttp.js — 第 35 条步 1 建门：外部供料两个 HTTP 入口（原料 + 观点）
//
// 08 §3.2：external_agent 仅 POST /api/feed/ingest，须带 X-Feed-Token；source 由 token 绑定，不许自报。
// R1 拍板（20 号卡第五节）：并入 POST /api/feed/claims 写 external_claims（观点）。
//
// 本文件只做「网关 + 形状校验 + 状态码」，落库与四道闸全部复用 lib/feedIngest / lib/externalClaims——
// 网关不放宽任何闸门，只把拒因原样回给调用方。
const feedIngest = require('./feedIngest');
const claims = require('./externalClaims');

const TOKEN_HEADER = 'x-feed-token';

function tokenOf(req) {
  if (req && typeof req.get === 'function') {
    const t = req.get(TOKEN_HEADER) || req.get('X-Feed-Token');
    if (t) return String(t);
  }
  const h = (req && req.headers) || {};
  return h[TOKEN_HEADER] ? String(h[TOKEN_HEADER]) : '';
}

// C1：无环境变量时不再静默回退——只回退一次并大声警告，避免「以为有密钥其实没有」
let fallbackWarned = false;
function expectedToken() {
  const t = process.env.FEED_TOKEN_EXTERNAL;
  if (t) return t;
  if (!fallbackWarned) {
    fallbackWarned = true;
    console.warn('[feed] ⚠ FEED_TOKEN_EXTERNAL 未设置，回退开发默认 dev-external —— 生产必须设置随机 token 并重启服务');
  }
  return 'dev-external';
}

// ---------- 原料入口 ----------
function handleIngest(req) {
  const got = tokenOf(req);
  const want = expectedToken();
  if (!got) return { code: 401, body: { success: false, error: '缺少 X-Feed-Token' } };
  if (got !== want) return { code: 401, body: { success: false, error: 'X-Feed-Token 不匹配' } };

  const body = (req && req.body) || {};
  const rows = Array.isArray(body) ? body : (Array.isArray(body.rows) ? body.rows : [body]);
  if (!rows.length) return { code: 400, body: { success: false, error: '空请求体' } };

  const results = [];
  for (const row of rows) {
    // token 名（不是密钥本体）只作审计留痕：08 「ingest_token 存 token 名」
    // 保留调用方自报的 source：ingestExternal 会比对「自报 ≠ token 绑定」并拒收（08 §3.2 source 不许自报）
    const r = feedIngest.ingestExternal(row, got, 'external');
    results.push(r.ok
      ? { ok: true, key_path: row.key_path, version_seq: r.version_seq, status: r.status }
      : { ok: false, key_path: row.key_path, code: r.code, reason: r.reason });
  }

  const okCount = results.filter((x) => x.ok).length;
  const bad = results.find((x) => !x.ok);
  if (bad && okCount === 0) return { code: bad.code || 400, body: { success: false, error: bad.reason, results } };
  return {
    code: bad ? 207 : 200,
    body: { success: !bad, written: okCount, rejected: results.length - okCount, results },
  };
}

// ---------- 观点入口 ----------
function handleClaim(req) {
  const got = tokenOf(req);
  const want = expectedToken();
  if (!got) return { code: 401, body: { success: false, error: '缺少 X-Feed-Token' } };
  if (got !== want) return { code: 401, body: { success: false, error: 'X-Feed-Token 不匹配' } };
  const row = (req && req.body) || {};
  const r = claims.writeClaim(row, got);
  if (!r.ok) return { code: r.code || 400, body: { success: false, error: r.reason } };
  return { code: 200, body: { success: true, version_seq: r.version_seq } };
}

// ---------- 只读查询（给展示/核对用，无写入） ----------
function handleClaimsList(req) {
  const symbol = (req && req.params && req.params.symbol) || (req && req.query && req.query.symbol) || '';
  const limit = Number((req && req.query && req.query.limit) || 20);
  return { code: 200, body: { success: true, claims: claims.listClaims(symbol, { limit: Number.isFinite(limit) ? limit : 20 }) } };
}

// ---------- 挂载 ----------
function mount(app) {
  app.post('/api/feed/ingest', (req, res) => {
    try {
      const r = handleIngest(req);
      res.status(r.code).json(r.body);
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });
  app.post('/api/feed/claims', (req, res) => {
    try {
      const r = handleClaim(req);
      res.status(r.code).json(r.body);
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });
  app.get('/api/feed/claims/:symbol', (req, res) => {
    try {
      const r = handleClaimsList(req);
      res.status(r.code).json(r.body);
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });
  return app;
}

module.exports = { mount, handleIngest, handleClaim, handleClaimsList, expectedToken, TOKEN_HEADER };
