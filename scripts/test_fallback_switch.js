// scripts/test_fallback_switch.js — 验收 8：默认 internal_only（行为零变化）/ feed 模式读表 / 无效即回落
process.env.SA_DB_PATH = 'tmp/r35-t4.db';
const fs = require('fs');
if (fs.existsSync(process.env.SA_DB_PATH)) fs.unlinkSync(process.env.SA_DB_PATH);
const feedFallback = require('../lib/feedFallback');
const feedIngest = require('../lib/feedIngest');

let pass = 0, fail = 0;
function expect(name, cond, extra) { if (cond) pass += 1; else { fail += 1; console.log('FAIL', name, JSON.stringify(extra || '')); } }

// 1) 默认模式 = 旧链路
expect('默认 internal_only', feedFallback.modeName() === 'internal_only', feedFallback.modeName());
let legacyCalls = 0;
const legacy = () => { legacyCalls += 1; return 88.8; };
const f1 = feedFallback.readOrFallback({ symbol: '600000', dataType: 'quote', keyPath: 'quote.price' }, legacy);
expect('默认走 legacy', f1.from === 'legacy' && f1.value === 88.8, f1);

// 2) 切 feed：表里没数据 → 回落 legacy
feedFallback.setMode('feed');
expect('可切 feed', feedFallback.modeName() === 'feed');
const f2 = feedFallback.readOrFallback({ symbol: '600000', dataType: 'quote', keyPath: 'quote.price' }, legacy);
expect('无行回落 legacy', f2.from === 'legacy', f2);

// 3) 表里有数且跨源可对 → 读表（单源未入清单按设计判 degraded，见下一格）
feedIngest.ingestSync({ symbol: '600000', data_type: 'quote', key_path: 'quote.price', value_json: '99.9', asof: '2026-12-08T02:00:00.000Z' });
const f3a = feedFallback.readOrFallback({ symbol: '600000', dataType: 'quote', keyPath: 'quote.price' }, legacy);
expect('单源未入清单 → degraded 回落', f3a.from === 'legacy', f3a);
feedIngest.ingestLocal({ symbol: '600000', data_type: 'quote', key_path: 'quote.price', value_json: '99.9', asof: '2026-12-08T02:00:00.000Z' });
const f3 = feedFallback.readOrFallback({ symbol: '600000', dataType: 'quote', keyPath: 'quote.price' }, legacy);
expect('双源可对读 feed', f3.from === 'feed' && f3.value === 99.9, f3);

// 4) 表里有行但 missing → 回落
feedIngest.ingestSync({ symbol: '600000', data_type: 'quote', key_path: 'quote.open', value_json: 'null', three_state: 'missing' });
const f4 = feedFallback.readOrFallback({ symbol: '600000', dataType: 'quote', keyPath: 'quote.open' }, () => 12);
expect('missing 回落 legacy', f4.from === 'legacy' && f4.value === 12, f4);

// 5) 无 legacy 函数 → from none（不伪造数据）
const f5 = feedFallback.readOrFallback({ symbol: '600000', dataType: 'quote', keyPath: 'quote.high' }, null);
expect('无 legacy 返回 none', f5.from === 'none' && f5.value === null, f5);

// 6) 切回旧链路
feedFallback.setMode('internal_only');
expect('可切回 internal_only', feedFallback.modeName() === 'internal_only');
const f6 = feedFallback.readOrFallback({ symbol: '600000', dataType: 'quote', keyPath: 'quote.price' }, legacy);
expect('切回后走 legacy', f6.from === 'legacy', f6);
expect('非法模式被拒', feedFallback.setMode('bogus').ok === false);

// 7) 兜底写：只许 deterministic_output + degraded
const bad = feedFallback.writeFallback({ data_type: 'quote', key_path: 'quote.price', value_json: '1' }, 'test');
expect('兜底拒写 quote', bad.ok === false, bad);
const good = feedFallback.writeFallback({ symbol: '600000', data_type: 'deterministic_output', key_path: 'deterministic_output.zone_top', value_json: '23.1' }, '探针兜底');
expect('兜底写 deterministic_output', good.ok === true && good.status === 'degraded', good);

console.log(`[test_fallback_switch] ${pass}/${pass + fail} 通过，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
