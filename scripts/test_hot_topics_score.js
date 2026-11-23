#!/usr/bin/env node
/* 板块舆情热度周榜 · 可用数据合并分专项测试（任务卡 #033）
 * 离线纯函数测试：computeWeekly + score.js + sources.js，零网络零 Python。
 *
 * 锁定：
 *   §1 全指标仍为旧权重，score/rawScore 均为 60
 *   §2 缺 B 不按 0 补，按 A/D/E 重分配；rawScore 保留旧口径
 *   §3 只有 A/D → weekly_only；只有 B/E → topic_only
 *   §4 缺失平台只进覆盖统计，不补 0
 *   §5 score 直接用于排序，rawScore 仅审计
 *   §6 前端/接口/脚注接线
 * 跑法：node scripts/test_hot_topics_score.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { computeWeekly } = require(path.join(ROOT, 'lib', 'hotTopicsWeekly', 'engine'));
const { DEFAULTS } = require(path.join(ROOT, 'lib', 'hotTopicsWeekly', 'config'));
const { computeAvailableScore } = require(path.join(ROOT, 'lib', 'hotTopicsWeekly', 'score'));
const { buildPlatformCoverage } = require(path.join(ROOT, 'lib', 'hotTopicsWeekly', 'sources'));

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra != null ? '  → ' + JSON.stringify(extra) : '')); }
}
function eq(name, a, b) { ok(name + ' = ' + JSON.stringify(b), JSON.stringify(a) === JSON.stringify(b), { got: a, want: b }); }
function board(code, name) { return { code, name, aliases: [], keywords: [] }; }
function cfg() {
  const c = JSON.parse(JSON.stringify(DEFAULTS));
  c.crossCheck = { enabled: false };
  return c;
}
const B = 'BK0001';
function P(id, title) { return { id, title, clicks: 0, comments: 0, pinned: 0 }; }
const NEWS_SOURCES = ['新浪财经', '同花顺', '华尔街见闻', '财联社'];
function news(items) {
  // 不传 items 时默认四路快讯各一条（#044），显式传数组时保留调用方控制。
  const arr = items === undefined
    ? NEWS_SOURCES.map(source => ({ title: '甲板块迎来利好 大涨', text: '甲板块迎来利好 大涨', source }))
    : (items || []).map(x => Object.assign({ source: '新浪财经' }, x));
  return { status: 'ok', items: arr };
}
function guba(posts, count) { return { status: 'ok', boards: posts == null ? {} : { [B]: { bar_name: '甲板块', count: count == null ? 10 : count, posts } } }; }
function gubaEm(posts) { return { status: 'ok', boards: posts == null ? {} : { [B]: { bar_name: '甲板块', count: 9, posts } } }; }
function xq() { return { status: 'ok', rows: 1000, count: 1, boards: { [B]: { score: 90, topStock: '甲股份', topRank: 8, hits: 2, stocks: [] } } }; }
function daily(over) {
  const data = {
    news: news(),
    guba: guba([P('t1', '甲板块 看多 大涨 涨停')], 10),
    gubaEm: gubaEm([P('e1', '甲板块 看多 大涨')]),
    market: { status: 'ok', rows: [] },
    xueqiu: xq(),
  };
  Object.assign(data, over || {});
  return { date: '2026-11-21', data };
}
const BOARDS = [board(B, '甲板块')];
function run(over) { return computeWeekly(BOARDS, [daily(over)], cfg()); }
function rowOf(res) { return (res.rows || []).find(r => r.code === B); }
function coverage(dailies) { return buildPlatformCoverage(dailies); }

// ============ §1 全指标：旧权重不变 ============
console.log('\n§1 全指标仍为 A0.4/B0.4/D0.1/E0.1');
{
  const res = run();
  const r = rowOf(res);
  eq('全指标综合分', r.score, 60);
  eq('rawScore 同为 60', r.rawScore, 60);
  eq('scoreBasis', r.scoreBasis, 'full');
  eq('weightsUsed', r.weightsUsed, { A: 0.4, B: 0.4, D: 0.1, E: 0.1 });
  eq('inputs 全可用', r.inputs, { A: true, B: true, D: true, E: true });
  eq('meta 全指标权重仍为旧值', res.meta.weightsUsed, { A: 0.4, B: 0.4, D: 0.1, E: 0.1 });
  eq('meta.scoreModel', res.meta.scoreModel, 'available-data-v1');
}

// ============ §2 缺 B：不按 0 补 ============
console.log('\n§2 缺 B 时按 A/D/E 重分配，不用 B=0 压分');
{
  const res = run({ guba: guba(null) }); // 同花顺无板块；东财仍有帖子 → E 可用
  const r = rowOf(res);
  ok('缺 B 仍有分数（不是 0 或直接丢弃）', r && r.score > 0, r);
  eq('A/D/E 重分配后综合分', r.score, 66.7);
  eq('rawScore 保留旧口径 60', r.rawScore, 60);
  eq('scoreBasis=partial', r.scoreBasis, 'partial');
  eq('B 输入标记为不可用', r.inputs.B, false);
  eq('B 归一化显示 null（不拿 50 冒充）', r.B.n, null);
  eq('实际权重不含 B', Object.keys(r.weightsUsed).sort(), ['A', 'D', 'E']);
  ok('A/D/E 权重和≈1', Math.abs(Object.values(r.weightsUsed).reduce((s, x) => s + x, 0) - 1) < 0.0001, r.weightsUsed);
  eq('meta.thsAvailable=false', res.meta.thsAvailable, false);
  eq('meta.communityAvailable=true（东财仍有数据）', res.meta.communityAvailable, true);
  eq('meta.degradeMode=false（不是社区全挂）', res.meta.degradeMode, false);
}

// ============ §3 只有 A/D 或只有 B/E ============
console.log('\n§3 单轨道回退权重');
{
  const ad = run({ guba: guba(null), gubaEm: gubaEm(null) });
  const r = rowOf(ad);
  eq('只有 A/D → 综合分 60', r.score, 60);
  eq('只有 A/D → scoreBasis=weekly_only', r.scoreBasis, 'weekly_only');
  eq('只有 A/D → 权重 A0.8/D0.2', r.weightsUsed, { A: 0.8, D: 0.2 });
  eq('只有 A/D → degradeMode=true', ad.meta.degradeMode, true);

  const be = run({ news: news([]), guba: guba([P('t1', '甲板块 看多 大涨')], 10), gubaEm: gubaEm(null) });
  const rb = rowOf(be);
  eq('只有 B/E → 综合分 60', rb.score, 60);
  eq('只有 B/E → scoreBasis=topic_only', rb.scoreBasis, 'topic_only');
  eq('只有 B/E → 权重 B0.8/E0.2', rb.weightsUsed, { B: 0.8, E: 0.2 });
  eq('只有 B/E → A 不可用', rb.inputs.A, false);
}

// ============ §4 覆盖注册表：可计分/仅信号/待授权三态 ============
console.log('\n§4 11 来源覆盖注册表：缺失来源不补 0');
{
  const cov = coverage([daily()]);
  eq('覆盖总数', cov.total, 11);
  eq('可计分来源 7 个（3 社区 + 4 快讯）', cov.scored, 7);
  eq('兼容字段 available 也等于可计分 7', cov.available, 7);
  eq('仅信号平台 1 个（淘股吧）', cov.signal, 1);
  eq('待授权平台 3 个（微博/小红书/抖音）', cov.auth, 3);
  eq('覆盖分级 full', cov.tier, 'full');
  eq('未计分平台清单', cov.missing, ['淘股吧', '微博', '小红书', '抖音']);
  eq('degraded=false', cov.degraded, false);
  eq('页首显示文案', cov.display, '可计分 7/11 · 仅信号 1 · 待授权 3');
  eq('coverageKey 含四路快讯', ['newsSina', 'newsThs', 'newsWscn', 'newsCls'].every(id => cov.coverageKey.includes(id)), true);
  eq('淘股吧 mode=signal 且不计分', [cov.platforms.find(p => p.id === 'taoguba').mode, cov.platforms.find(p => p.id === 'taoguba').scored], ['signal', false]);
  eq('微博状态 needs_auth', cov.platforms.find(p => p.id === 'weibo').status, 'needs_auth');

  const onlyThs = coverage([daily({ xueqiu: null, gubaEm: gubaEm(null) })]);
  eq('只接同花顺讨论 + 4 路快讯 → 可计分 5', onlyThs.scored, 5);
  eq('只接同花顺 → 兼容 available 5', onlyThs.available, 5);
  eq('5/11 → tier=partial', onlyThs.tier, 'partial');
  eq('只接同花顺 → 仍有 1 个仅信号源', onlyThs.signal, 1);

  const onlyThsChallenge = coverage([daily({
    xueqiu: null, gubaEm: gubaEm(null),
    guba: { status: 'challenge', boards: { [B]: { bar_name: '甲板块', count: 1, posts: [P('t1', '甲板块 看多')] } } },
  })]);
  eq('同花顺 challenge 已抓到板块 → 仍算 5 可计分', onlyThsChallenge.scored, 5);
  eq('同花顺 challenge → tier=partial', onlyThsChallenge.tier, 'partial');
}

// ============ §5 排序与审计字段 ============
console.log('\n§5 score 用于排序，rawScore 仅审计');
{
  const res = run({ guba: guba(null) });
  const rows = res.rows.map(r => r.score);
  ok('rows 按 score 降序', rows.every((v, i) => i === 0 || rows[i - 1] >= v), rows);
  const r = res.rows[0];
  eq('combinedScore 与 score 同值', r.combinedScore, r.score);
  ok('rawScore 与 score 可不同', r.rawScore !== r.score, { score: r.score, rawScore: r.rawScore });
  eq('scoreBasisCounts 记录 partial', res.meta.scoreBasisCounts.partial, 1);
  eq('meta.scoreDegraded 6/11 覆盖降级时为 true', res.meta.scoreDegraded, true);
}

// ============ §6 下游接线 ============
console.log('\n§6 接口/前端/脚注接线');
{
  const idx = fs.readFileSync(path.join(ROOT, 'lib', 'hotTopicsWeekly', 'index.js'), 'utf8');
  ok('接口透出 platformCoverage', /platformCoverage: result\.meta\.platformCoverage/.test(idx));
  ok('接口透出 scoreBasisCounts', /scoreBasisCounts: result\.meta\.scoreBasisCounts/.test(idx));
  ok('脚注含“缺失/未计分平台只标注、不补 0”', /缺失\/未计分平台只标注、不补 0/.test(idx));
  ok('脚注含“可计分/仅信号/待授权”三态', /可计分.*仅信号.*待授权/.test(idx));
  ok('脚注含 rawScore 审计说明', /rawScore.*审计/.test(idx));
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'homeHotTopics.js'), 'utf8');
  ok('前端显示数据源覆盖', /数据源覆盖/.test(ui));
  ok('前端显示未计分平台', /未计分：/.test(ui));
  ok('前端显示三态拆分', /可计分.*仅信号.*待授权/.test(ui));
  ok('前端显示 scoreBasisLabel', /scoreBasisLabel/.test(ui));
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
  ok('覆盖徽章有 warn 样式', /\.htw-chip-warn/.test(css));
}

// ============ §7 纯函数边界 ============
console.log('\n§7 computeAvailableScore 纯函数');
{
  eq('全指标', computeAvailableScore({ A: 50, B: 50, D: 100, E: 100 }, { A: true, B: true, D: true, E: true }, DEFAULTS).score, 60);
  eq('A/D', computeAvailableScore({ A: 50, B: 0, D: 100, E: 0 }, { A: true, B: false, D: true, E: false }, DEFAULTS).score, 60);
  eq('B/E', computeAvailableScore({ A: 0, B: 50, D: 0, E: 100 }, { A: false, B: true, D: false, E: true }, DEFAULTS).score, 60);
  const partial = computeAvailableScore({ A: 50, B: 0, D: 100, E: 100 }, { A: true, B: false, D: true, E: true }, DEFAULTS);
  eq('缺 B 的权重', partial.weightsUsed, { A: 0.6667, D: 0.1667, E: 0.1667 });
  eq('无可用项返回 null', computeAvailableScore({ A: 50 }, { A: false }, DEFAULTS).score, null);
}

console.log('\n──────────────');
console.log(`结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
