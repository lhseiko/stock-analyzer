// scripts/test_single_source_enforce.js — 验收 10：单源清单落库 + 单源/多源判定 + 视图只读
process.env.SA_DB_PATH = 'tmp/r35-t6.db';
const fs = require('fs');
if (fs.existsSync(process.env.SA_DB_PATH)) fs.unlinkSync(process.env.SA_DB_PATH);
const feedIngest = require('../lib/feedIngest');
const { getDb } = require('../lib/db');

let pass = 0, fail = 0;
function expect(name, cond, extra) { if (cond) pass += 1; else { fail += 1; console.log('FAIL', name, JSON.stringify(extra || '')); } }

// [第48条 2026-12-10] 24 → 25：新增 macro_event 族 GLOB 条目 `macro_event.*`（slug 变体键算单源，
// 非 keyRe 占位），行数为真实常量变化，非放宽判据。
expect('单源清单播种（第十七次裁定 1-a：24 行 + 第48条 GLOB 1 行 = 25）', feedIngest.seedSingleSource() === 25, feedIngest.SINGLE_SOURCE.length);
const db = getDb();
expect('清单落库 25 行', db.prepare('SELECT COUNT(*) AS n FROM feed_single_source').get().n === 25);
expect('播种幂等', feedIngest.seedSingleSource() === 25 && db.prepare('SELECT COUNT(*) AS n FROM feed_single_source').get().n === 25);

const ASOF = '2026-12-08T02:00:00.000Z';
const st = (dt, kp, sym) => db.prepare(`SELECT effective_status FROM feed_data_arbitrated WHERE symbol=? AND data_type=? AND key_path=?`).get(sym, dt, kp);

// 1) 单源 + 在清单 → single_source
feedIngest.ingestSync({ symbol: '', data_type: 'macro_event', key_path: 'macro_event.name', value_json: '"美国CPI"', asof: ASOF });
expect('单源在清单 → single_source', st('macro_event', 'macro_event.name', '')?.effective_status === 'single_source', st('macro_event', 'macro_event.name', ''));

// 2) 单源 + 不在清单 → degraded
feedIngest.ingestSync({ symbol: '600000', data_type: 'quote', key_path: 'quote.price', value_json: '100', asof: ASOF });
expect('单源不在清单 → degraded', st('quote', 'quote.price', '600000')?.effective_status === 'degraded', st('quote', 'quote.price', '600000'));

// 3) 补上第二源 → ok
feedIngest.ingestLocal({ symbol: '600000', data_type: 'quote', key_path: 'quote.price', value_json: '100.1', asof: ASOF });
expect('双源 → ok', st('quote', 'quote.price', '600000')?.effective_status === 'ok', st('quote', 'quote.price', '600000'));

// 4) 本机源覆盖清单项 → 单源判定消失（不再 single_source）
feedIngest.ingestLocal({ symbol: '', data_type: 'macro_event', key_path: 'macro_event.name', value_json: '"美国CPI"', asof: ASOF });
expect('清单项出现第二源 → 不再 single_source', ['ok', 'degraded'].includes(st('macro_event', 'macro_event.name', '')?.effective_status), st('macro_event', 'macro_event.name', ''));

// 5) 视图只读：INSERT INTO 视图必须失败
let viewWrite = false;
try { db.exec("INSERT INTO feed_data_latest (symbol,data_type,key_path,value_json,three_state,source,asof,version_seq,status,entry_time) VALUES ('','quote','quote.price','1','observed','sync_from_station','x',1,'ok','x')"); viewWrite = true; } catch (e) { viewWrite = false; }
expect('视图不可写', viewWrite === false);

// 6) 任何进程不回写 single_source 状态：feed_data 里不出现该 status 的实写行
feedIngest.seedSingleSource();
expect('无 single_source 实写行', db.prepare("SELECT COUNT(*) AS n FROM feed_data WHERE status='single_source'").get().n === 0);

console.log(`[test_single_source_enforce] ${pass}/${pass + fail} 通过，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
