// scripts/test_feed_http.js — 第 35 条步 1 建门：原料入口 + 观点入口（12 条断言）
// @test-scope: local  —— 数据层全部落 tmp 临时库，只监听 127.0.0.1 随机端口，零外网。
process.env.SA_DB_PATH = 'tmp/r35-t-http.db';
process.env.FEED_TOKEN_EXTERNAL = 'test-token-35';

const fs = require('fs');
if (fs.existsSync(process.env.SA_DB_PATH)) fs.unlinkSync(process.env.SA_DB_PATH);

const express = require('express');
const http = require('http');
const feedHttp = require('../lib/feedHttp');
const { getDb } = require('../lib/db');

let pass = 0, fail = 0;
function expect(name, cond, extra) { if (cond) pass += 1; else { fail += 1; console.log('FAIL', name, JSON.stringify(extra || '').slice(0, 400)); } }

const app = express();
app.use(express.json());
feedHttp.mount(app);
const server = http.createServer(app);

function call(method, path, body, token) {
  return new Promise((resolve, reject) => {
    const port = server.address().port;
    const payload = body == null ? null : JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json' };
    if (payload) headers['Content-Length'] = Buffer.byteLength(payload);
    if (token != null) headers['X-Feed-Token'] = token;
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let out = '';
      res.on('data', (d) => { out += d; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(out); } catch (e) { parsed = out; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const ASOF = '2026-12-09 02:00:00'; // [第84条 20261216] 改北京秒级：21-供料模板.md:22 钉死该格式，quote 写入闸对 ISO 直接 400（原 ISO 是夹具违规，非口径放宽）
const ROW = { symbol: '600000', data_type: 'quote', key_path: 'quote.price', value_json: 12.34, asof: ASOF };

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  // ---- 原料入口 ----
  const r1 = await call('POST', '/api/feed/ingest', ROW, null);
  expect('① 无 token → 401', r1.status === 401, r1);

  const r2 = await call('POST', '/api/feed/ingest', ROW, 'wrong-token');
  expect('② 错 token → 401', r2.status === 401, r2);

  const r3 = await call('POST', '/api/feed/ingest', Object.assign({}, ROW, { source: 'local_deterministic' }), 'test-token-35');
  expect('③ 自报 source 与 token 绑定不一致 → 400', r3.status === 400 && /绑定/.test(r3.body.error || ''), r3);

  const r4 = await call('POST', '/api/feed/ingest', { symbol: '', data_type: 'macro_event', key_path: 'macro_event.verdict_hint', value_json: '看多', asof: ASOF }, 'test-token-35');
  expect('④ 判断键 verdict_hint → 400', r4.status === 400, r4);

  const r5 = await call('POST', '/api/feed/ingest', { symbol: '600000', data_type: 'news', key_path: 'news.title', value_json: '强烈建议买入该股', asof: ASOF }, 'test-token-35');
  expect('⑤ 黑名单方向词 → 400', r5.status === 400, r5);

  const r6 = await call('POST', '/api/feed/ingest', ROW, 'test-token-35');
  expect('⑥ 正常写入 → 200 且 version_seq=1', r6.status === 200 && r6.body.written === 1 && (r6.body.results[0] || {}).version_seq === 1, r6);
  const row1 = getDb().prepare("SELECT source, ingest_token, version_seq, status FROM feed_data WHERE key_path='quote.price' AND symbol='600000' ORDER BY id DESC LIMIT 1").get();
  expect('⑥b 落库 source=external_agent、ingest_token=external（非密钥本体）',
    row1 && row1.source === 'external_agent' && row1.ingest_token === 'external', row1);

  const r7 = await call('POST', '/api/feed/ingest', Object.assign({}, ROW, { value_json: 12.5 }), 'test-token-35');
  expect('⑦ 同键同 asof 二次写入 → version_seq=2', r7.status === 200 && (r7.body.results[0] || {}).version_seq === 2, r7);

  // ---- 观点入口 ----
  const CLAIM = { symbol: '600000', claim_date: '2026-12-09', agent_name: 'WorkBuddy', model_name: 'claude-sonnet', prompt_version: 'p35-v1', claim_text: '该股两融余额连增三日，短期融资情绪回稳；此为观点文本，档位由工作台代码生成。', evidence: { source_url: 'https://example.com/a' } };
  const c1 = await call('POST', '/api/feed/claims', CLAIM, null);
  expect('⑧ 观点入口无 token → 401', c1.status === 401, c1);

  const c2 = await call('POST', '/api/feed/claims', CLAIM, 'test-token-35');
  expect('⑨ 观点正常写入 → 200 且 version_seq=1', c2.status === 200 && c2.body.version_seq === 1, c2);

  const c3 = await call('POST', '/api/feed/claims', Object.assign({}, CLAIM, { claim_text: '更新观点：情绪转中性。' }), 'test-token-35');
  expect('⑩ 同五元组再写 → version_seq=2（旧版保留不覆盖）', c3.status === 200 && c3.body.version_seq === 2, c3);

  const cols = getDb().prepare('PRAGMA table_info(external_claims)').all().map((c) => c.name);
  const banned = ['rating', 'direction', 'grade', 'target_price'];
  expect('⑪ 观点表结构无 rating/direction/grade/target_price 列（D6 防绕过）',
    banned.every((b) => !cols.includes(b)), cols);

  const c4 = await call('POST', '/api/feed/claims', Object.assign({}, CLAIM, { claim_text: '   ' }), 'test-token-35');
  expect('⑫ 空观点正文 → 400', c4.status === 400, c4);

  const rows = getDb().prepare("SELECT COUNT(*) AS n, MAX(version_seq) AS m FROM external_claims WHERE symbol='600000'").get();
  expect('⑬ 观点表两版并存（n=2 / max_seq=2）', rows.n === 2 && rows.m === 2, rows);

  // ---- C2 内容闸（验收方实测漏口：结论文字曾以 200 入库）----
  const c5 = await call('POST', '/api/feed/claims', Object.assign({}, CLAIM, { claim_text: '强烈建议买入，目标价 100 元' }), 'test-token-35');
  expect('⑭ 正文含方向词＋目标价 → 400（C2）', c5.status === 400, c5);

  const c6 = await call('POST', '/api/feed/claims', Object.assign({}, CLAIM, { claim_text: '基本面看，合理价 120 元上下。' }), 'test-token-35');
  expect('⑮ 正文含带数值目标价 → 400（C2）', c6.status === 400, c6);

  const c7 = await call('POST', '/api/feed/claims', Object.assign({}, CLAIM, {
    claim_text: '渠道调研显示动销环比走平；库存周转天数较上季缩短。',
    evidence: { source_url: 'https://example.com/a', note: '强烈推荐该股' },
  }), 'test-token-35');
  expect('⑯ 证据内含方向词 → 400（C2）', c7.status === 400, c7);

  const c8 = await call('POST', '/api/feed/claims', Object.assign({}, CLAIM, {
    claim_text: '渠道调研显示动销环比走平；库存周转天数较上季缩短，经销商回款天数 33 天。',
  }), 'test-token-35');
  expect('⑰ 中性事实+数字正文 → 200（闸不误杀）', c8.status === 200, c8);

  // ---- C3 双重 JSON 编码口径（模板曾写裸文本）----
  const c9 = await call('POST', '/api/feed/ingest', {
    symbol: '600000', data_type: 'news', key_path: 'news.title',
    value_json: '公司公告：拟回购股份', asof: '2026-12-09T01:30:00.000Z',
  }, 'test-token-35');
  expect('⑱ value_json 裸文本 → 400（C3 口径）', c9.status === 400, c9);

  const c10 = await call('POST', '/api/feed/ingest', {
    symbol: '600000', data_type: 'news', key_path: 'news.title',
    value_json: '"公司公告：拟回购股份"', asof: '2026-12-09T01:30:00.000Z',
  }, 'test-token-35');
  const c10raw = c10.body && c10.body.results && c10.body.results[0];
  expect('⑲ value_json 双重编码文本 → 200', c10.status === 200 && c10raw && c10raw.ok === true, c10);

  server.close();
  console.log(`[test_feed_http] ${pass}/${pass + fail} 通过，失败 ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('[test_feed_http] 异常', e); process.exit(1); });
