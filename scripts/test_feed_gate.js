// scripts/test_feed_gate.js — 验收 4/5：四道闸 + 外审 P2-4 / P2-6（sync 源同闸）
process.env.SA_DB_PATH = 'tmp/r35-t1.db';
const fs = require('fs');
if (fs.existsSync(process.env.SA_DB_PATH)) fs.unlinkSync(process.env.SA_DB_PATH);
// C1 后（token 已轮换为随机值写用户环境变量）：测试自锚定 token，避免继承生产 token 导致 401；只改传入的 token 字面量，不放宽任何闸
process.env.FEED_TOKEN_EXTERNAL = 'dev-external';
const feedIngest = require('../lib/feedIngest');

let pass = 0, fail = 0;
function expect(name, cond, extra) {
  if (cond) { pass += 1; } else { fail += 1; console.log('FAIL', name, extra == null ? '' : JSON.stringify(extra)); }
}
const T = 'dev-external';

// 闸 1：21 词黑名单（external 源）
['rating_note', 'target_price', 'outlook_raw', 'bullish_score', 'recommend_level', 'verdict_text'].forEach((k) => {
  const r = feedIngest.ingestExternal({ data_type: 'news', key_path: 'news.' + k, value_json: '"ok"' }, T);
  expect('黑名单 ' + k, r.ok === false && /黑名单/.test(r.reason), r);
});

// 闸 2：白名单（完整 key / 后缀 / ASCII / BK\d+）
const wlCases = [
  ['news.unknown_field', false], ['quote.pr@ce', false], ['sector_hot.XX.A.news_raw', false],
  ['sector_hot.BK1234.A.news_raw', true], ['news.title.last', true], ['quote.price', true],
  ['quote.tp_note', true],
];
wlCases.forEach(([k, want]) => {
  const dt = k.split('.')[0];
  const v = /news|sector_hot/.test(k) ? '"测试文本"' : '12.34';
  const r = feedIngest.ingestExternal({ data_type: dt, key_path: k, value_json: v }, T);
  expect('白名单 ' + k + ' want=' + want, r.ok === want, r);
});

// 闸 3：值类型（数值叶子只收 number / 文本叶子只收 string / 未登记只收 number）
const vtCases = [
  [{ data_type: 'quote', key_path: 'quote.price', value_json: '"12"' }, false],
  [{ data_type: 'news', key_path: 'news.title', value_json: '5' }, false],
  [{ data_type: 'news', key_path: 'news.title', value_json: '"沪深两市成交额放大"' }, true],
  [{ data_type: 'valuation_input', key_path: 'valuation_input.pb', value_json: 'null' }, false],
];
vtCases.forEach(([row, want]) => {
  const r = feedIngest.ingestExternal(row, T);
  expect('值类型 ' + row.key_path + '=' + row.value_json + ' want=' + want, r.ok === want, r);
});

// 闸 4：递归值扫（嵌套对象键名 + 数组元素 + 英文词边界）
const scanCases = [
  [{ data_type: 'news', key_path: 'news.title', value_json: JSON.stringify({ value: '中性文本', note: '看好' }) }, false],
  [{ data_type: 'news', key_path: 'news.text', value_json: JSON.stringify({ value: 'ok', tags: ['养殖', 'up'] }) }, false],
  [{ data_type: 'news', key_path: 'news.text', value_json: JSON.stringify({ value: 'supply chain is stable' }) }, true],
  [{ data_type: 'news', key_path: 'news.text', value_json: JSON.stringify({ value: '中性文本', tags: ['养殖'] }) }, true],
];
scanCases.forEach(([row, want], i) => {
  const r = feedIngest.ingestExternal(row, T);
  expect('递归值扫 #' + i + ' want=' + want, r.ok === want, r);
});

// 写入鉴权：未知 token 401 / 自报 source 与 token 不一致 400
expect('未知 token 401', feedIngest.ingestExternal({ data_type: 'quote', key_path: 'quote.price', value_json: '1' }, 'bad-token').code === 401);
expect('source 自报不一致 400', feedIngest.ingestExternal({ data_type: 'quote', key_path: 'quote.price', value_json: '1', source: 'sync_from_station' }, T).code === 400);

// P2-4：sync 源写入 valuation_input.pe_ttm.bullish 必须 400
expect('P2-4 sync pe_ttm.bullish 400', feedIngest.ingestSync({ data_type: 'valuation_input', key_path: 'valuation_input.pe_ttm.bullish', value_json: '12.5' }).ok === false);
// P2-6：sync 写 news.tp_price_note 必须 400；写 quote.tp_note 必须放行
expect('P2-6 sync tp_price_note 400', feedIngest.ingestSync({ data_type: 'news', key_path: 'news.tp_price_note', value_json: '"x"' }).ok === false);
expect('P2-6 sync quote.tp_note 放行', feedIngest.ingestSync({ data_type: 'quote', key_path: 'quote.tp_note', value_json: '3.5' }).ok === true);
// 本机计算不受白名单约束（fairvalue 由本机算）
expect('local 不受白名单约束', feedIngest.ingestLocal({ data_type: 'deterministic_output', key_path: 'deterministic_output.fairvalue_local', value_json: '18.7' }).ok === true);

// E-3＝丙（2026-12-09 三票 2:1）：事实词放行、命令词/命令句式仍拦
const factCases = [
  [{ data_type: 'news', key_path: 'news.title', value_json: JSON.stringify('今日两市涨停家数增至 42 家，涨停潮扩散') }, true],
  [{ data_type: 'news', key_path: 'news.text', value_json: JSON.stringify('沪指收涨 1.08%，上涨家数 3200 家') }, true],
  [{ data_type: 'news', key_path: 'news.title', value_json: JSON.stringify('建议关注涨停板个股，宜逢低买入') }, false],
  [{ data_type: 'news', key_path: 'news.title', value_json: JSON.stringify('强烈建议买入该股') }, false],
];
factCases.forEach(([row, want], i) => {
  const r = feedIngest.ingestExternal(row, T);
  expect('E-3 事实/命令分层 #' + i + ' want=' + want, r.ok === want, r);
});
const claims = require('../lib/externalClaims');
expect('E-3 观点闸：纯事实（涨停家数）放行', claims.textGate('今日涨停家数增至 42 家，情绪回暖') === '');
expect('E-3 观点闸：建议买入仍拦', claims.textGate('建议买入，涨停后追高') !== '');

console.log(`[test_feed_gate] ${pass}/${pass + fail} 通过，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
