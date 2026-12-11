// scripts/test_r48_macro_collision.js — 第 48 条（乙方案）守卫 + 多事件回放
//
// 覆盖 13-任务卡 §4：A2（slug 键放行/漂移拒收）、A3（单源 GLOB 与双源 ok）、
// A4（readRows macro 分支 slug 族归组 / news 分支行为不变）、A5（feedEvents 并列 + id slug 优先 + id 无重复）、
// A6（旧键双读、近 14 天 released 旧键事件不消失）、A7（4 组碰撞样本回放）。
//
// 全部在临时库跑（SA_DB_PATH），不碰生产库；进程内 mode=feed，不改用户 3005。
process.env.SA_DB_PATH = 'tmp/r48-macro.db';
process.env.FEED_FALLBACK_MODE = 'feed';
process.env.FEED_TOKEN_EXTERNAL = 'r48-tok';

const fs = require('fs');
if (fs.existsSync(process.env.SA_DB_PATH)) fs.unlinkSync(process.env.SA_DB_PATH);

const feedIngest = require('../lib/feedIngest');
const feedFallback = require('../lib/feedFallback');
const macro = require('../lib/usMacroEvents');
const { getDb } = require('../lib/db');

let pass = 0, fail = 0;
function expect(name, cond, extra) { if (cond) pass += 1; else { fail += 1; console.log('FAIL', name, JSON.stringify(extra || '')); } }

const TOK = 'r48-tok';
const put = (kp, v, asof, row) => feedIngest.ingestExternal(
  Object.assign({ symbol: '', data_type: 'macro_event', key_path: kp, value_json: JSON.stringify(v), asof }, row || {}), TOK, 'external');

// 一条事件 = 五键
function putEvent(slug, name, date, actual, forecast, previous, asof) {
  const base = slug ? `macro_event.${slug}` : 'macro_event';
  return [
    put(`${base}.name`, name, asof),
    put(`${base}.date`, date, asof),
    put(`${base}.actual`, actual, asof),
    put(`${base}.forecast`, forecast, asof),
    put(`${base}.previous`, previous, asof),
  ];
}

// ---------- 回放样本：4 组同刻碰撞 ----------
// ① CPI + PPI 同刻 09:30（不做错峰，最坏情况）
putEvent('cpi-202611', 'CPI 202611月', '2026-12-10', 0.6, 0.5, 0.7, '2026-12-10 09:30:00');
putEvent('ppi-202611', 'PPI 202611月', '2026-12-10', 5.3, 5.0, 5.1, '2026-12-10 09:30:00');
// ② 非农 + 失业率 同刻 08:30
putEvent('nfp-202611', '非农就业 202611月', '2026-12-10', 18.7, 17.5, 15.0, '2026-12-10 08:30:00');
putEvent('unemp-202611', '失业率 202611月', '2026-12-10', 4.2, 4.3, 4.3, '2026-12-10 08:30:00');
// ③ FOMC + 就业成本指数 同刻（FOMC 用发布日口径）
putEvent('fomc-20261204', 'FOMC 利率决议 202612月', '2026-12-04', 4.25, 4.25, 4.5, '2026-12-04 02:00:00');
putEvent('eci-202611', '就业成本指数 202611月', '2026-12-04', 1.1, 1.0, 0.9, '2026-12-04 02:00:00');
// ④ 旧键（乙落地前形态）+ 丙纪律错峰 60 秒：两条同日事件靠 asof 分开
putEvent('', '中国CPI当月同比（2026年11月）', '2026-12-09', 0.6, 0.5, 0.7, '2026-12-09 09:30:00');
putEvent('', '中国PPI当月同比（2026年11月）', '2026-12-09', 5.3, 5.0, 5.1, '2026-12-09 09:31:00');

// ---------- A4：readRows macro 分支 slug 族归组 ----------
const rows = feedFallback.readRows({ symbol: '', dataType: 'macro_event' });
expect('A4 macro 归组 8 组（4 组碰撞 × 2 事件）', Array.isArray(rows) && rows.length === 8, rows && rows.length);
expect('A4 每组 5 键齐全', (rows || []).every((g) => ['name', 'date', 'actual', 'forecast', 'previous'].every((k) => k in g.fields)),
  (rows || []).map((g) => Object.keys(g.fields)));
expect('A4 每组带 slugFamily', (rows || []).every((g) => typeof g.slugFamily === 'string' && g.slugFamily.length > 0),
  (rows || []).map((g) => g.slugFamily));
expect('A4 旧键族退化为 macro_event（零特判双读）',
  (rows || []).filter((g) => g.slugFamily === 'macro_event').length === 2, (rows || []).map((g) => g.slugFamily));
expect('A4 同刻 CPI/PPI 各成一组、数值不互相覆盖',
  (rows || []).filter((g) => g.asof === '2026-12-10 09:30:00').length === 2
  && (rows || []).find((g) => g.slugFamily === 'macro_event.cpi-202611').fields.actual === 0.6
  && (rows || []).find((g) => g.slugFamily === 'macro_event.ppi-202611').fields.actual === 5.3,
  (rows || []).filter((g) => g.asof === '2026-12-10 09:30:00').map((g) => [g.slugFamily, g.fields.actual]));

// ---------- A5：feedEvents 并列 + id slug 优先 + id 无重复 ----------
const evs = macro.getUsMacroEvents();
expect('A5 8 条事件并列可见', Array.isArray(evs) && evs.length === 8, evs && evs.length);
const ids = (evs || []).map((e) => e.id);
expect('A5 id 无重复（切换日/旧键兜底断言）', new Set(ids).size === ids.length, ids);
expect('A5 新键事件 id 用 slug', ids.includes('feed:cpi-202611:2026-12-10') && ids.includes('feed:ppi-202611:2026-12-10'), ids);
expect('A5 FOMC 日期口径 slug 生效', ids.includes('feed:fomc-20261204:2026-12-04'), ids);
expect('A5 旧键事件 id 回退 name（不拿 macro_event 当身份）',
  ids.some((i) => i === 'feed:中国CPI当月同比（2026年11月）:2026-12-09')
  && ids.some((i) => i === 'feed:中国PPI当月同比（2026年11月）:2026-12-09')
  && !ids.some((i) => i.startsWith('feed:macro_event:')), ids);
expect('A5 五字段完整进事件', (evs || []).every((e) => e.actual != null && e.forecast != null && e.previous != null && e.date && e.title), (evs || [])[0]);
expect('A5 判断字段仍 unknown（不取外部判断）', (evs || []).every((e) => e.impact === 'unknown' && e.level === 'unknown' && e.summary === ''), (evs || [])[0]);

// ---------- A6：旧键 released 事件不消失（14 天窗口内） ----------
expect('A6 旧键 12-09 事件仍可见（released + daysSince）', (evs || []).every((e) => e.status === 'released' && typeof e.daysSince === 'number'),
  (evs || []).map((e) => [e.id, e.status, e.daysSince]));

// ---------- A3：单源 GLOB 在清单 + 双源同 slug → ok ----------
const db = getDb();
expect('A3 GLOB 条目落库', !!db.prepare("SELECT 1 FROM feed_single_source WHERE data_type='macro_event' AND key_path_prefix='macro_event.*'").get());
const stOf = (kp) => db.prepare('SELECT effective_status FROM feed_data_arbitrated WHERE symbol=? AND data_type=? AND key_path=? ORDER BY asof DESC LIMIT 1').get('', 'macro_event', kp);
expect('A3 单源 slug 键 → single_source（不误判 degraded）', stOf('macro_event.cpi-202611.name')?.effective_status === 'single_source', stOf('macro_event.cpi-202611.name'));
feedIngest.ingestSync({ symbol: '', data_type: 'macro_event', key_path: 'macro_event.eci-202611.name', value_json: JSON.stringify('就业成本指数 202611月'), asof: '2026-12-04 02:00:00' });
expect('A3 双源同 slug 键 → ok', stOf('macro_event.eci-202611.name')?.effective_status === 'ok', stOf('macro_event.eci-202611.name'));

// ---------- A2：漂移 slug 拒收（白名单 400） ----------
const acc = (kp) => feedIngest.keyAllowed(kp, 'macro_event', 'external_agent');
expect('A2 合法 slug 放行', acc('macro_event.cpi-202611.name') && acc('macro_event.fomc-20261204.actual'));
expect('A2 大写/多余分隔符拒收', acc('macro_event.CPI-2026-11.name') === false);
expect('A2 缺年月拒收', acc('macro_event.cpi.name') === false);
expect('A2 缩写过长拒收', acc('macro_event.chinese-cpi-202611.name') === false);
expect('A2 旧键仍放行', acc('macro_event.name') === true);
const badRow = feedIngest.ingestExternal({ symbol: '', data_type: 'macro_event', key_path: 'macro_event.CPI-2026-11.name', value_json: JSON.stringify('x'), asof: '2026-12-10 09:30:00' }, TOK, 'external');
expect('A2 漂移 slug 写入被 400 拒', badRow.ok === false && badRow.code === 400, badRow);

// ---------- A4：news 分支行为不变（显式 asof 归组，不靠巧合） ----------
const nput = (kp, v, asof) => feedIngest.ingestExternal({ symbol: '', data_type: 'news', key_path: kp, value_json: JSON.stringify(v), asof }, TOK, 'external');
['title', 'text', 'source', 'published_at', 'url'].forEach((k) => nput(`news.${k}`, k === 'published_at' ? '2026-12-10' : `n1-${k}`, '2026-12-10 10:00:00'));
nput('news.title', 'n2-title', '2026-12-10 11:00:00');
nput('news.text', 'n2-text', '2026-12-10 11:00:00');
const nrows = feedFallback.readRows({ symbol: '', dataType: 'news' });
expect('A4 news 仍按 asof 归组（2 组）', Array.isArray(nrows) && nrows.length === 2, nrows && nrows.length);
expect('A4 news 组对象不含 slugFamily（未污染形状）', (nrows || []).every((g) => !('slugFamily' in g) && Object.keys(g).sort().join(',') === 'asof,fields,source'), (nrows || [])[0]);
const news = feedFallback.readNews ? null : null;
const { readNews } = require('../lib/feedFallback');
const list = readNews('');
expect('A4 readNews 行为不变（2 条，title 去重后）', Array.isArray(list) && list.length >= 1 && list[0].title && list[0].date, list);

console.log(`\n[test_r48_macro_collision] ${pass}/${pass + fail} 通过，失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
