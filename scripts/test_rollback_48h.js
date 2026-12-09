// scripts/test_rollback_48h.js — 验收 11：48h 空窗自动回落 internal_only；有料即不回退；回滚路径可用
process.env.SA_DB_PATH = 'tmp/r35-t7.db';
const fs = require('fs');
if (fs.existsSync(process.env.SA_DB_PATH)) fs.unlinkSync(process.env.SA_DB_PATH);
const feedFallback = require('../lib/feedFallback');
const { getDb } = require('../lib/db');

let pass = 0, fail = 0;
function expect(name, cond, extra) { if (cond) pass += 1; else { fail += 1; console.log('FAIL', name, JSON.stringify(extra || '')); } }
const db = getDb();

// 造一条 49 小时前的旧供料（跨过 48h 窗口）
const oldTime = new Date(Date.now() - 49 * 3600 * 1000).toISOString();
db.prepare(`INSERT INTO feed_data (symbol,data_type,key_path,value_json,three_state,source,asof,ttl,version_seq,status,entry_time)
  VALUES ('600000','quote','quote.price','100','observed','sync_from_station',?,NULL,1,'ok',?)`).run(oldTime, oldTime);

feedFallback.setMode('feed');
const p1 = feedFallback.probe(48);
expect('49h 前数据不计入窗口', p1.ok_rows === 0, p1);
expect('空窗 → 回落 internal_only', feedFallback.modeName() === 'internal_only', feedFallback.modeName());
expect('probe 报 empty', p1.empty === true, p1);

// 窗口内有一条 → 不回落
feedFallback.setMode('feed');
const nowTime = new Date().toISOString();
db.prepare(`INSERT INTO feed_data (symbol,data_type,key_path,value_json,three_state,source,asof,ttl,version_seq,status,entry_time)
  VALUES ('600000','quote','quote.open','50','observed','external_agent',?,NULL,1,'ok',?)`).run(nowTime, nowTime);
const p2 = feedFallback.probe(48);
expect('窗口内有料不回落', p2.empty === false && feedFallback.modeName() === 'feed', p2);
expect('窗口计数 1', p2.ok_rows === 1, p2);

// 回滚路径：切开关 → 删表 → 重启；旧三表仍在
expect('切开关可回滚', feedFallback.setMode('internal_only').ok === true);
db.exec('DROP VIEW IF EXISTS feed_data_arbitrated; DROP VIEW IF EXISTS feed_data_usable; DROP VIEW IF EXISTS feed_data_latest;');
db.exec('DROP TABLE IF EXISTS feed_data; DROP TABLE IF EXISTS feed_single_source;');
const legacy = ['series', 'data_points', 'analysis_snapshots']
  .every((t) => db.prepare("SELECT name FROM sqlite_master WHERE name=? AND type='table'").get(t));
expect('删表后旧三表完好', legacy);
expect('删表后 feed 对象清零', db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'feed%'").get().n === 0);
expect('data_points 存量仍可读', Array.isArray(db.prepare('SELECT symbol,key FROM data_points LIMIT 5').all()));

console.log(`[test_rollback_48h] ${pass}/${pass + fail} 通过，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
