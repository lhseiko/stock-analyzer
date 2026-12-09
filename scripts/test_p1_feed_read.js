// scripts/test_p1_feed_read.js — 第 35 条 P-1 样板：feed 模式真实读库 + 断供回退（local，不触网）
// @test-scope: local
//
// 断言口径（P-1 逐模块验收的公共部分）：
//   ① feed 模式 + 有料 → 适配层返回 feed 行（标题/来源与表内一致），legacy 零调用
//   ② internal_only → 恒走 legacy，feed 表零读取（线上行为零变化）
//   ③ feed 模式 + 无料 → 回落 legacy（断供回退，不比旧链路更差）
//   ④ 市场级（symbol=''）无行时明确返回 null，交回原链路（每日复盘当前依赖未满足）
//   ⑤ 空标题行被丢弃，不拿半条拼形状
//   ⑥ macro_event 五键经 readField/readRows 可读，状态 single_source
const path = require('path');
const fs = require('fs');
const os = require('os');

const TMP_DB = path.join(__dirname, '..', 'tmp', 'r35-p1-feed.db');
for (const f of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) { /* 首次运行无文件 */ } }
process.env.SA_DB_PATH = TMP_DB;
process.env.FEED_TOKEN_EXTERNAL = 'p1-tok';
process.env.FEED_FALLBACK_MODE = 'feed';

let pass = 0, fail = 0;
function expect(name, cond, extra) { if (cond) pass += 1; else { fail += 1; console.log('FAIL', name, JSON.stringify(extra || '').slice(0, 400)); } }

(async () => {
  const feedIngest = require('../lib/feedIngest');
  const feedFallback = require('../lib/feedFallback');

  // ---- 播种：外部供料方按 21 号模板写入（走真闸，不直插 SQL）----
  const ASOF = '2026-12-09T01:00:00.000Z';
  const ASOF2 = '2026-12-09T00:59:00.000Z';
  const newsRow = (kp, v, asof) => ({ symbol: '601318', data_type: 'news', key_path: kp, value_json: JSON.stringify(v), asof: asof || ASOF });
  const seeded = [
    newsRow('news.title', '供料新闻一：某公司公告回购预案'),
    newsRow('news.text', '正文一'),
    newsRow('news.source', 'p1-fixture'),
    newsRow('news.published_at', ASOF),
    newsRow('news.url', 'https://example.com/n1'),
    // 另一条新闻（不同 asof = 不同文章），标题为空 —— 该条应被丢弃
    newsRow('news.title', '', ASOF2),
    newsRow('news.source', 'p1-fixture-empty', ASOF2),
  ];
  for (const r of seeded) {
    const w = feedIngest.ingestExternal(r, 'p1-tok', 'external');
    if (!w.ok) { console.log('[seed] 拒收', JSON.stringify(w), JSON.stringify(r)); }
  }
  const macro = [
    ['macro_event.name', '美国11月CPI'],
    ['macro_event.date', '2026-12-10'],
    ['macro_event.actual', 3.2],
    ['macro_event.forecast', 3.1],
    ['macro_event.previous', 2.9],
  ];
  for (const [kp, v] of macro) {
    feedIngest.ingestExternal({ symbol: 'macro', data_type: 'macro_event', key_path: kp, value_json: JSON.stringify(v), asof: ASOF }, 'p1-tok', 'external');
  }

  // ---- ① feed 模式读库 ----
  const news = feedFallback.readNews('601318');
  expect('① feed 模式返回 feed 行', Array.isArray(news) && news.length === 1, news);
  expect('① 标题与表内一致', news && news[0] && news[0].title === '供料新闻一：某公司公告回购预案', news && news[0]);
  expect('① 来源取自 news.source', news && news[0] && news[0].source === 'p1-fixture', news && news[0]);
  expect('⑤ 空标题行被丢弃（只 1 条）', news && news.length === 1, news && news.length);

  // legacy 零调用：传一个一被调用就哨兵返回的函数，feed 有料时不应被调用
  let legacyCalls = 0;
  const r1 = await feedFallback.readOrFetchNews('601318', () => { legacyCalls += 1; return ['LEGACY']; });
  expect('① legacy 零调用（feed 短路）', legacyCalls === 0 && Array.isArray(r1) && r1[0].source === 'p1-fixture', { legacyCalls, r1 });

  // ---- ② internal_only 恒走 legacy ----
  feedFallback.setMode('internal_only');
  const n2 = feedFallback.readNews('601318');
  expect('② internal_only 不读 feed 表', n2 === null, n2);
  legacyCalls = 0;
  const r2 = await feedFallback.readOrFetchNews('601318', () => { legacyCalls += 1; return ['LEGACY']; });
  expect('② internal_only 走原链路', legacyCalls === 1 && r2[0] === 'LEGACY', { legacyCalls, r2 });

  // ---- ③ 断供回退 ----
  feedFallback.setMode('feed');
  const n3 = feedFallback.readNews('600000');
  expect('③ 无料时适配层返回 null（交回原链路）', n3 === null, n3);
  legacyCalls = 0;
  const r3 = await feedFallback.readOrFetchNews('600000', () => { legacyCalls += 1; return ['LEGACY']; });
  expect('③ 断供回退到 legacy', legacyCalls === 1 && r3[0] === 'LEGACY', { legacyCalls, r3 });

  // ---- ④ 市场级新闻（每日复盘依赖）----
  const n4 = feedFallback.readNews('');
  expect('④ 市场级无行 → null（每日复盘当前走回退）', n4 === null, n4);

  // ---- ⑥ macro_event ----
  const f1 = feedIngest.readField('macro', 'macro_event', 'macro_event.name');
  expect('⑥ readField 宏观事件名可取', f1 && f1.value === '美国11月CPI', f1);
  expect('⑥ 单源状态标注 single_source', f1 && f1.status === 'single_source' && f1.source === 'external_agent', f1);
  const rows = feedFallback.readRows({ symbol: 'macro', dataType: 'macro_event' });
  expect('⑥ readRows 归组为 1 条，五键齐', Array.isArray(rows) && rows.length === 1
    && ['name', 'date', 'actual', 'forecast', 'previous'].every((k) => k in (rows[0].fields || {})), rows && rows[0]);

  console.log(`[test_p1_feed_read] ${pass}/${pass + fail} 通过，失败 ${fail}`);
  console.log('[test_p1_feed_read] 临时库=' + TMP_DB);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('[test_p1_feed_read] 异常', e); process.exit(1); });
