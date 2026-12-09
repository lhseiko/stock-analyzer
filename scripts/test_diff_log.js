// scripts/test_diff_log.js — 验收 7：双源超阈值 → 源行 degraded + diff_log 七字段
process.env.SA_DB_PATH = 'tmp/r35-t3.db';
const fs = require('fs');
if (fs.existsSync(process.env.SA_DB_PATH)) fs.unlinkSync(process.env.SA_DB_PATH);
const feedIngest = require('../lib/feedIngest');
const { getDb } = require('../lib/db');

let pass = 0, fail = 0;
function expect(name, cond, extra) { if (cond) pass += 1; else { fail += 1; console.log('FAIL', name, JSON.stringify(extra || '')); } }

feedIngest.ingestLocal({ symbol: '600000', data_type: 'quote', key_path: 'quote.price', value_json: '100' });
feedIngest.ingestSync({ symbol: '600000', data_type: 'quote', key_path: 'quote.price', value_json: '100.6', asof: '2026-12-08T02:00:00.000Z' });

const over = feedIngest.compareAndLog('quote.price', 100, 100.6, 0.5, '600000');
expect('超阈值判 degraded', over.degraded === true, over);
expect('diff_pct=0.6', over.diff_pct === 0.6, over.diff_pct);
const keys = Object.keys(over.diff_log || {});
expect('diff_log 七字段', keys.length === 7, keys);
['key', 'internal_value', 'external_value', 'diff_pct', 'threshold_pct', 'verdict', 'is_degraded']
  .forEach((k) => expect('字段 ' + k, keys.includes(k), keys));

const db = getDb();
const row = db.prepare(`SELECT status, diff_log_json FROM feed_data WHERE symbol='600000' AND key_path='quote.price' AND source='sync_from_station'`).get();
expect('源行落 degraded', row && row.status === 'degraded', row);
expect('diff_log_json 已落库', row && JSON.parse(row.diff_log_json).is_degraded === true);
const view = db.prepare(`SELECT effective_status FROM feed_data_arbitrated WHERE symbol='600000' AND key_path='quote.price'`).get();
expect('仲裁视图 degraded', view && view.effective_status === 'degraded', view);

const under = feedIngest.compareAndLog('quote.price', 100, 100.2, 0.5, '600000');
expect('阈值内不降级', under.degraded === false, under);
const nonNum = feedIngest.compareAndLog('news.title', 'a', 'b', 0.5, '600000');
expect('非数值不可比', nonNum.degraded === false && /非数值/.test(nonNum.reason), nonNum);

console.log(`[test_diff_log] ${pass}/${pass + fail} 通过，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
