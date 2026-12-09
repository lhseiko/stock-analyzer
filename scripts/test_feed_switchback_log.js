// scripts/test_feed_switchback_log.js — 第 35 条 25 号 §10 K2 结构化证据链（local，零网络）
// @test-scope: local
//
// K2 分账裁定（验收方 2026-12-09 11:55）：K2 只计「probe switched_back + 结构化回退行」，
// 因此这一行必须是固定格式、可 grep、且**每次真实回退只出现一次**（不能在 internal_only 下重复计数）。
//
// 断言：
//   ① feed 模式 + 空窗 → 打出 `[feedFallback][switch-back] <ISO时间> <原因> h=.. ok_rows=.. total_rows=..`
//   ② 同时 mode 切到 internal_only、switched_back=true
//   ③ 再次 probe（已是 internal_only）→ switched_back=false 且不再打新行（不重复计数）
//   ④ 有料窗口（非空）→ 不切、不打行
//   ⑤ server.js 已接探针：启动跑一次 + 定时跑（否则 K2 无采集入口）
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const TMP_DB = path.join(ROOT, 'tmp', 'r35-k2-log.db');
for (const f of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) { /* 首次 */ } }
process.env.SA_DB_PATH = TMP_DB;
process.env.FEED_FALLBACK_MODE = 'feed';

const fb = require(path.join(ROOT, 'lib', 'feedFallback'));

let pass = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fails.push(name + (extra ? ` → ${extra}` : '')); console.log(`  ✗ ${name}${extra ? ' → ' + extra : ''}`); }
}

// 截获 console.log
const lines = [];
const orig = console.log;
console.log = (...args) => { lines.push(args.join(' ')); };
function restore() { console.log = orig; }

const PATTERN = /^\[feedFallback\]\[switch-back\] \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z empty_window h=\d+ ok_rows=0 total_rows=\d+/;

console.log('[1] feed + 空窗：应切回并打一行固定格式');
const a = fb.probe(48);
restore();
const swLines = lines.filter((l) => l.includes('[feedFallback][switch-back]'));
ok('打出 1 条 switch-back 行', swLines.length === 1, `实际 ${swLines.length} 条`);
ok('固定格式匹配（时间+原因+计数）', !!swLines[0] && PATTERN.test(swLines[0]), swLines[0] || '无');
ok('返回值 switched_back=true', a.switched_back === true, JSON.stringify(a));
ok('模式已切到 internal_only', fb.modeName() === 'internal_only', fb.modeName());

console.log('[2] 再 probe 一次：不重复计数');
const lines2 = [];
console.log = (...args) => { lines2.push(args.join(' ')); };
const b = fb.probe(48);
restore();
ok('第 2 次 switched_back=false', b.switched_back === false, JSON.stringify(b));
ok('第 2 次不再打行', lines2.filter((l) => l.includes('[feedFallback][switch-back]')).length === 0);

console.log('[3] 有料窗口：不切、不打行');
process.env.FEED_FALLBACK_MODE = 'feed';
const db = require(path.join(ROOT, 'lib', 'db')).getDb();
db.prepare(`INSERT INTO feed_data (source, symbol, data_type, key_path, value_json, three_state, asof, version_seq, status, entry_time)
  VALUES ('external_agent','601318','news','title','"x"','observed','2026-12-09',1,'ok',?)`).run(new Date().toISOString());
const lines3 = [];
console.log = (...args) => { lines3.push(args.join(' ')); };
const c = fb.probe(48);
restore();
ok('有料时不切回', c.switched_back === false && c.ok_rows > 0, JSON.stringify(c));
ok('有料时不打行', lines3.filter((l) => l.includes('[feedFallback][switch-back]')).length === 0);

console.log('[4] K2 采集入口在位（server.js 已接探针）');
const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
ok('server.js 调用 feedFallback.probe(48)', /feedFallback\.probe\(48\)/.test(serverSrc));
ok('server.js 有定时探针（setInterval）', /setInterval\(runProbe/.test(serverSrc));

console.log('[5] 只放 sync 行：仍应判空（27 号 U2 漏报修正）');
db.prepare('DELETE FROM feed_data').run();
db.prepare(`INSERT INTO feed_data (source, symbol, data_type, key_path, value_json, three_state, asof, version_seq, status, entry_time)
  VALUES ('sync_from_station','600000','quote','quote.price','1.0','observed','2026-12-09',1,'ok',?)`).run(new Date().toISOString());
fb.setMode('feed');
const lines5 = [];
console.log = (...args) => { lines5.push(args.join(' ')); };
const e = fb.probe(48);
restore();
ok('sync 行不算「外部有料」→ empty=true', e.empty === true, JSON.stringify(e));
ok('判空只看 external（ok_rows=0 且 ok_rows_all>0）', e.ok_rows === 0 && e.ok_rows_all > 0, JSON.stringify(e));
ok('同步器有行时确实切回', e.switched_back === true, JSON.stringify(e));

console.log('[6] 窗口按「最近 2 个交易日」而非固定 48h（周末不误切）');
const cal = require(path.join(ROOT, 'lib', 'cnTradingCalendar'));
const f = fb.probe(48);
ok('窗口起点是交易日', cal.isTradingDay(f.window_since) === true, `window_since=${f.window_since}`);
ok('trading_days=2 且 since 早于等于今天', f.trading_days === 2 && f.window_since <= new Date().toISOString().slice(0, 10), JSON.stringify(f));

console.log('[7] pending_recover：探到外部新行只打建议、不自动切回（D1 表决 3:0）');
db.prepare(`INSERT INTO feed_data (source, symbol, data_type, key_path, value_json, three_state, asof, version_seq, status, entry_time)
  VALUES ('external_agent','601318','news','news.title','"x"','observed','2026-12-09',1,'ok',?)`).run(new Date().toISOString());
const lines7a = [];
console.log = (...args) => { lines7a.push(args.join(' ')); };
const g = fb.probe(48);
restore();
ok('第 1 次探到有料：streak=1、不打建议行', g.recover_streak === 1 && lines7a.filter((l) => l.includes('[recover-suggest]')).length === 0, JSON.stringify(g));
const lines7b = [];
console.log = (...args) => { lines7b.push(args.join(' ')); };
const k = fb.probe(48);
restore();
ok('第 2 次：streak=2、打 recover-suggest 行', k.recover_streak === 2 && k.recover_suggested === true && lines7b.filter((l) => l.includes('[recover-suggest]')).length === 1, JSON.stringify(k));
ok('不自动切回 feed（mode 仍 internal_only）', fb.modeName() === 'internal_only', fb.modeName());
ok('pending_recover 状态仍在', fb.probeState().pending_recover === true, JSON.stringify(fb.probeState()));

console.log('[8] 采集口径文档已改（25 号 §二补 / §十）');
const doc25 = fs.readFileSync(path.join(ROOT, 'dialogue', '35-模块剥离录入', '25-第三批切换前置清单.md'), 'utf8');
ok('K2 命令含字面匹配写法', /grep -F '\[feedFallback\]\[switch-back\]'|-SimpleMatch/.test(doc25));
ok('K1 已改北京日 SQL', doc25.includes("date(entry_time,'+8 hours')"));
ok('K3 已改真双源口径', doc25.includes('source_cnt >= 2'));

console.log(`\n结果：${pass}/${pass + fails.length}`);
if (fails.length) { console.log('失败项：\n - ' + fails.join('\n - ')); process.exitCode = 1; }
for (const f of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) { /* ignore */ } }
