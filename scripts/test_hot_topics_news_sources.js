#!/usr/bin/env node
/* 板块舆情热度周榜 · 四路快讯独立计分专项守卫（任务卡 #044）
 * 用户裁决：接受综合分与排名重排；不接授权源；同源自有的新闻只计一次，不同数据源可重复。
 * 跑法：node scripts/test_hot_topics_news_sources.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { computeWeekly } = require(path.join(ROOT, 'lib', 'hotTopicsWeekly', 'engine'));
const { DEFAULTS } = require(path.join(ROOT, 'lib', 'hotTopicsWeekly', 'config'));
const {
  SOCIAL_PLATFORMS, NEWS_SOURCE_PLATFORMS, coverageTier, buildPlatformCoverage,
} = require(path.join(ROOT, 'lib', 'hotTopicsWeekly', 'sources'));

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra != null ? '  → ' + JSON.stringify(extra) : '')); }
};
const eq = (name, a, b) => ok(name + ' = ' + JSON.stringify(b), JSON.stringify(a) === JSON.stringify(b), { got: a, want: b });

const BOARDS = [{ code: 'BK0001', name: '甲板块', aliases: [], keywords: [] }];
const cfg = () => { const c = JSON.parse(JSON.stringify(DEFAULTS)); c.crossCheck = { enabled: false }; return c; };
const NEWS = (source, title) => ({ source, title: title || '甲板块迎来利好 大涨', text: title || '甲板块迎来利好 大涨' });
const daily = (items) => ({ date: '2026-11-21', data: { news: { status: 'ok', items }, market: { status: 'ok', rows: [] } } });
const run = (items) => computeWeekly(BOARDS, [daily(items)], cfg());
const rowA = (res) => { const r = (res.rows || [])[0]; return r ? r.A.raw : null; };

console.log('\n=== 1) 注册表：四路快讯成为独立可计分来源 ===');
eq('总来源数', SOCIAL_PLATFORMS.length, 11);
eq('四路快讯均为 score', NEWS_SOURCE_PLATFORMS.map(p => p.mode), ['score', 'score', 'score', 'score']);
eq('快讯 id 列表', NEWS_SOURCE_PLATFORMS.map(p => p.id), ['newsSina', 'newsThs', 'newsWscn', 'newsCls']);
NEWS_SOURCE_PLATFORMS.forEach(p => {
  const cov = buildPlatformCoverage([daily([NEWS(p.newsSource)])]);
  eq(p.id + ' 有数据时可计分', cov.platforms.find(x => x.id === p.id).scored, true);
});

console.log('\n=== 2) 覆盖分级按占比，保留旧 7 口径 ===');
eq('7/11 → full', coverageTier(7, 11), 'full');
eq('5/11 → partial', coverageTier(5, 11), 'partial');
eq('1/11 → single', coverageTier(1, 11), 'single');
eq('0/11 → none', coverageTier(0, 11), 'none');
eq('4/7 → full（旧口径不回退）', coverageTier(4, 7), 'full');
eq('1/7 → single（旧口径不回退）', coverageTier(1, 7), 'single');
const fullCov = buildPlatformCoverage([daily(NEWS_SOURCE_PLATFORMS.map(p => NEWS(p.newsSource)))]);
eq('仅四路快讯时 scored=4', fullCov.scored, 4);
eq('coverageKey 含四路快讯', ['newsSina', 'newsThs', 'newsWscn', 'newsCls'].every(id => fullCov.coverageKey.includes(id)), true);

console.log('\n=== 3) 去重口径：同源一次、跨源可重复 ===');
const same = run([NEWS('新浪财经'), NEWS('新浪财经')]);
eq('同源同题只计 1 条', same.meta.newsItemsTotal, 1);
eq('同源同题 A.raw=1', rowA(same), 1);
eq('同源计数按来源归集', same.meta.newsBySource, { '新浪财经': 1 });

const cross = run([NEWS('新浪财经'), NEWS('财联社')]);
eq('跨源同题计 2 条', cross.meta.newsItemsTotal, 2);
eq('跨源同题 A.raw=2', rowA(cross), 2);
eq('跨源各自计数', cross.meta.newsBySource, { '新浪财经': 1, '财联社': 1 });

const diffTitle = run([NEWS('新浪财经', '甲板块利好 大涨'), NEWS('新浪财经', '甲板块再迎政策利好')]);
eq('同源异题计 2 条', diffTitle.meta.newsItemsTotal, 2);
eq('同源异题 A.raw=2', rowA(diffTitle), 2);

console.log('\n=== 4) 静态接线 ===');
const engineSrc = fs.readFileSync(path.join(ROOT, 'lib', 'hotTopicsWeekly', 'engine.js'), 'utf8');
ok('去重键含来源维度', /const key = source \+ '\|' \+ normalizeText/.test(engineSrc));
const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'homeHotTopics.js'), 'utf8');
ok('前端标签改为数据源覆盖', /本周数据源覆盖/.test(ui));
ok('前端不再写社交平台覆盖', !/本周社交平台覆盖/.test(ui));
const idx = fs.readFileSync(path.join(ROOT, 'lib', 'hotTopicsWeekly', 'index.js'), 'utf8');
ok('接口整包透出 meta（含 newsBySource）', /meta: result\.meta/.test(idx));

console.log(`\n===== 四路快讯独立计分守卫：通过 ${pass} / 失败 ${fail} =====`);
process.exit(fail ? 1 : 0);
