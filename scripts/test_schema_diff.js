// scripts/test_schema_diff.js — 验收 1/2：旧三表结构零改动 + feed_data 结构 + 无外键（B2）
process.env.SA_DB_PATH = 'tmp/r35-t5.db';
const fs = require('fs');
if (fs.existsSync(process.env.SA_DB_PATH)) fs.unlinkSync(process.env.SA_DB_PATH);
const { getDb } = require('../lib/db');

const db = getDb();
let pass = 0, fail = 0;
function expect(name, cond, extra) { if (cond) pass += 1; else { fail += 1; console.log('FAIL', name, JSON.stringify(extra || '')); } }
const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);

// 旧三表：列名与顺序冻结（施工前后一致）
const FROZEN = {
  series: ['id', 'symbol', 'metric', 'as_of', 'value', 'source', 'fetched_at', 'extra'],
  data_points: ['id', 'symbol', 'key', 'value', 'value_text', 'as_of', 'source', 'fetched_at', 'valid_until', 'extra'],
  analysis_snapshots: ['id', 'symbol', 'snapshot_id', 'range', 'created_at', 'payload'],
};
for (const [t, expectCols] of Object.entries(FROZEN)) {
  const got = cols(t);
  expect(`旧表 ${t} 列名与顺序不变`, JSON.stringify(got) === JSON.stringify(expectCols), got);
}

// feed_data：15 列
const FEED = ['id', 'symbol', 'data_type', 'key_path', 'value_json', 'three_state', 'coverage_key', 'source',
  'ingest_token', 'asof', 'ttl', 'version_seq', 'status', 'diff_log_json', 'entry_time'];
expect('feed_data 15 列', JSON.stringify(cols('feed_data')) === JSON.stringify(FEED), cols('feed_data'));

// 枚举集合
const ddl = fs.readFileSync('lib/db.js', 'utf8');
expect('data_type 11 值', /'quote','kline_daily','capital_flow','news','sector_hot','fund_holding','macro_event','company_profile','valuation_input','deterministic_output','diff_entry'/.test(ddl));
expect('source 4 值', /'external_agent','sync_from_station','local_deterministic','fallback_internal'/.test(ddl));
expect('status 5 值含 single_source', /'ok','degraded','stale','missing','single_source'/.test(ddl));

// B2：全库无外键
expect('db.js 无 FOREIGN KEY', (ddl.match(/FOREIGN KEY/g) || []).length === 0);
expect('pragma foreign_keys 未开启', (ddl.match(/foreign_keys/g) || []).length === 0);

// 三视图存在
['feed_data_latest', 'feed_data_usable', 'feed_data_arbitrated'].forEach((v) => {
  const o = db.prepare("SELECT type FROM sqlite_master WHERE name=?").get(v);
  expect('视图 ' + v, o && o.type === 'view', o);
});

console.log(`[test_schema_diff] ${pass}/${pass + fail} 通过，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
