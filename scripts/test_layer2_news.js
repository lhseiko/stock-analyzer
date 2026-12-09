// scripts/test_layer2_news.js — 层 2 接线 #2（news 列表）：默认不读 / 单源按清单判 single_source 可用（第十七次裁定 1-a 落地证据） / 双源可对时映射 getNews 形状 / 切回复原
process.env.SA_DB_PATH = 'tmp/r35-t9.db';
const fs = require('fs');
if (fs.existsSync(process.env.SA_DB_PATH)) fs.unlinkSync(process.env.SA_DB_PATH);

const feedFallback = require('../lib/feedFallback');
const feedIngest = require('../lib/feedIngest');

let pass = 0, fail = 0;
function expect(name, cond, extra) { if (cond) pass += 1; else { fail += 1; console.log('FAIL', name, JSON.stringify(extra || '')); } }

const SYM = '600000';
const ASOF = '2026-12-08T02:00:00.000Z';
const V = { title: '公司公告：拟回购股份', text: '公司公告拟回购不超过 2 亿元', source: '上交所', url: 'https://example.com/a/1' };

// 1) 默认 internal_only：表里有料也不读
Object.keys(V).forEach((k) => feedIngest.ingestSync({ symbol: SYM, data_type: 'news', key_path: 'news.' + k, value_json: JSON.stringify(V[k]), asof: ASOF }));
expect('默认模式不读表', feedFallback.readNews(SYM) === null);

// 2) feed 模式 + 仅单源 → news 六键在单源清单内 → 判 single_source（可用不聚合）→ 能读到 1 条【第十七次裁定 1-a 落地证据】
feedFallback.setMode('feed');
const v = require('../lib/db').getDb().prepare("SELECT effective_status FROM feed_data_arbitrated WHERE symbol=? AND data_type='news' AND key_path='news.title'").get(SYM);
expect('单源 news 判 single_source（清单内）', v && v.effective_status === 'single_source', v);
const items0 = feedFallback.readNews(SYM);
expect('单源即可读（不再恒回落）', Array.isArray(items0) && items0.length === 1, items0);
expect('单源映射五字段对齐', (items0[0] || {}).title === V.title && items0[0].summary === V.text, items0);

// 3) 双源可对（同 asof）→ 走 feed，且映射成 getNews 形状
Object.keys(V).forEach((k) => feedIngest.ingestLocal({ symbol: SYM, data_type: 'news', key_path: 'news.' + k, value_json: JSON.stringify(V[k]), asof: ASOF }));
const items = feedFallback.readNews(SYM);
expect('双源后可读到 1 条', Array.isArray(items) && items.length === 1, items);
const it = (items || [])[0] || {};
expect('五字段对齐 getNews 形状', it.title === V.title && it.summary === V.text && it.source === V.source && it.url === V.url, it);
expect('date 由 asof 补齐为 10 位', typeof it.date === 'string' && it.date.length === 10, it.date);

// 4) readOrFetchNews：有料不调原函数；无料（别的 symbol）调原函数
let called = 0;
const legacy = () => { called += 1; return Promise.resolve([{ title: '旧链路' }]); };
expect('有料不调原函数', feedFallback.readOrFetchNews(SYM, legacy) instanceof Promise && called === 0);
expect('无料调原函数', feedFallback.readOrFetchNews('000001', legacy) instanceof Promise && called === 1);

// 5) 切回 internal_only → 立即复原
feedFallback.setMode('internal_only');
expect('切回后不读表', feedFallback.readNews(SYM) === null);



console.log(`[test_layer2_news] ${pass}/${pass + fail} 通过，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
