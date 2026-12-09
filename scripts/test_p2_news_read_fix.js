// scripts/test_p2_news_read_fix.js — 第 35 条 P-2 读侧修正（U8 去重 / U9 published_at）
// @test-scope: local（零网络，临时库 + 真闸写入）
//
// 口径：
//   U8  同一篇新闻用两种 asof 写了两组 → readNews 必须只出 1 条，保留 asof 最新那组的内容；
//   U9  date 取 news.published_at 的日期（不是 asof；白名单键为 published_at，历史文档里的
//       「date 键」不存在）；缺该键时才回落 asof 前 10 字符。
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const TMP_DB = path.join(ROOT, 'tmp', 'r35-p2-news-fix.db');
for (const f of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) { /* 首次运行 */ } }
process.env.SA_DB_PATH = TMP_DB;
process.env.FEED_TOKEN_EXTERNAL = 'p2-news-token';
process.env.FEED_FALLBACK_MODE = 'feed';

const feedIngest = require(path.join(ROOT, 'lib', 'feedIngest'));
const feedFallback = require(path.join(ROOT, 'lib', 'feedFallback'));

let pass = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fails.push(name + (extra ? ` → ${extra}` : '')); console.log(`  ✗ ${name}${extra ? ' → ' + extra : ''}`); }
}

const row = (symbol, kp, v, asof) => ({ symbol, data_type: 'news', key_path: kp, value_json: JSON.stringify(v), asof });
const SYM = '600519';
const T1 = '2026-12-09 09:00:00';   // 较新（协议格式：北京时间、秒级、空格分隔）
const T2 = '2026-12-09 08:10:00';   // 较旧，同一篇新闻的另一次投递
const T3 = '2026-12-09 07:30:00';   // 另一篇（不同标题，无 published_at）

console.log('[1] 播种：同标题两组 asof（U8）+ 一条无 published_at（U9 回落）');
const seed = [
  row(SYM, 'news.title', '同文重复：某白酒企业渠道库存回落', T1),
  row(SYM, 'news.text', '正文（新版）', T1),
  row(SYM, 'news.source', 'external-fixture', T1),
  row(SYM, 'news.url', 'https://example.com/dup-1', T1),
  row(SYM, 'news.published_at', '2026-12-08 21:30:00', T1),

  row(SYM, 'news.title', '同文重复：某白酒企业渠道库存回落', T2),
  row(SYM, 'news.text', '正文（旧版，应被去重丢弃）', T2),
  row(SYM, 'news.source', 'external-fixture', T2),
  row(SYM, 'news.url', 'https://example.com/dup-1', T2),
  row(SYM, 'news.published_at', '2026-12-08 21:30:00', T2),

  row(SYM, 'news.title', '另一篇：行业月度产量数据发布', T3),
  row(SYM, 'news.text', '正文（另一篇）', T3),
  row(SYM, 'news.source', 'external-fixture', T3),
  row(SYM, 'news.url', 'https://example.com/n2', T3),
];
let wrote = 0;
for (const r of seed) { const w = feedIngest.ingestExternal(r, 'p2-news-token', 'external'); if (w.ok) wrote++; }
ok('fixture 全部写入（14 行 = 1 篇×5键×2组 + 1 篇×4键）', wrote === 14, `写入 ${wrote}`);

console.log('[2] U8：同标题多 asof 只出 1 条，保留最新组');
const news = feedFallback.readNews(SYM) || [];
ok('列表 2 条（重复那篇被去重）', news.length === 2, news.map((n) => n.title).join('|'));
ok('去重后保留最新 asof 那组的正文', news.some((n) => n.summary === '正文（新版）'), news.map((n) => n.summary).join('|'));
ok('旧版正文不出现', news.every((n) => n.summary !== '正文（旧版，应被去重丢弃）'));
ok('同标题只出现一次', news.filter((n) => n.title === '同文重复：某白酒企业渠道库存回落').length === 1);

console.log('[3] U9：date 取 news.published_at（非 asof）');
const dup = news.find((n) => n.title === '同文重复：某白酒企业渠道库存回落');
ok('published_at=2026-12-08、asof=2026-12-09 → date 取 2026-12-08', dup && dup.date === '2026-12-08', dup && dup.date);
const other = news.find((n) => n.title === '另一篇：行业月度产量数据发布');
ok('缺 published_at 时回落 asof 日期（2026-12-09）', other && other.date === '2026-12-09', other && other.date);

console.log(`\n结果：${pass}/${pass + fails.length}`);
if (fails.length) { console.log('失败项：\n - ' + fails.join('\n - ')); process.exitCode = 1; }
for (const f of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) { /* ignore */ } }
