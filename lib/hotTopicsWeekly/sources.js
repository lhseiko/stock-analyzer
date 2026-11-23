/**
 * 板块舆情热度周榜 · 社交平台覆盖注册表（任务卡 #033/#032）
 * --------------------------------------------------------------
 * 只读现有每日采集文件，不联网、不补数。
 * 7 个社交平台是“候选覆盖集合”；未接入的平台只标记缺失，不按 0 分参与计分。
 * 同花顺是既有补充源，但在这里单列，不冒充新增平台。
 *
 * #032：平台状态拆成三态，避免“有公开首页信号”被误算成“可计分”：
 *   - score：数据实际进入引擎（A/B/D/E 或雪球交叉验证），计入可计分覆盖；
 *   - signal：公开页只能取到热度/题材等信号，没有帖子/互动/作者样本，不计分；
 *   - auth：免登录公开口径拿不到内容，需要官方授权/数据接口，不计分。
 */
'use strict';

// #044：既有每日采集器已把 4 路快讯分开存档（data/hotTopics/daily/*.json 的 news.items[].source），
// 它们各自进入 A（曝光）指标，因此各自算一个可计分来源。无需密钥、无需新采集器。
// 去重口径按用户裁决：同一数据源内同一条新闻只计一次；不同数据源允许重复计入。
const NEWS_SOURCE_PLATFORMS = [
  { id: 'newsSina', name: '新浪财经快讯', role: '快讯', channel: 'news.新浪财经', mode: 'score', newsSource: '新浪财经' },
  { id: 'newsThs', name: '同花顺快讯', role: '快讯', channel: 'news.同花顺', mode: 'score', newsSource: '同花顺' },
  { id: 'newsWscn', name: '华尔街见闻快讯', role: '快讯', channel: 'news.华尔街见闻', mode: 'score', newsSource: '华尔街见闻' },
  { id: 'newsCls', name: '财联社电报', role: '快讯', channel: 'news.财联社', mode: 'score', newsSource: '财联社' },
];

const SOCIAL_PLATFORMS = [
  { id: 'xueqiu', name: '雪球', role: '关注榜', channel: 'xueqiu', mode: 'score' },
  { id: 'guba', name: '同花顺讨论', role: '讨论', channel: 'guba', mode: 'score' },
  { id: 'gubaEm', name: '东方财富股吧', role: '讨论', channel: 'gubaEm', mode: 'score' },
  // 淘股吧首页只有比赛/题材入口和作者主页，没有可用的板块级帖子；仅作公开信号，不计分。
  { id: 'taoguba', name: '淘股吧', role: '首页信号', channel: 'socialSources.taoguba', mode: 'signal' },
  { id: 'weibo', name: '微博', role: '讨论', channel: 'socialSources.weibo', mode: 'auth' },
  { id: 'xiaohongshu', name: '小红书', role: '讨论', channel: 'socialSources.xiaohongshu', mode: 'auth' },
  { id: 'douyin', name: '抖音', role: '讨论', channel: 'socialSources.douyin', mode: 'auth' },
  ...NEWS_SOURCE_PLATFORMS,
];

function hasBoards(src) {
  return !!(src && src.status === 'ok' && src.boards && Object.keys(src.boards).length);
}
/** 社区源 challenge（熔断部分成功）已拿到的板块数据仍会被引擎使用，覆盖统计必须同样算可用。 */
function hasAnyBoards(src) {
  return !!(src && src.boards && Object.keys(src.boards).length);
}
function hasDirectSamples(src) {
  if (!src || src.status !== 'ok') return false;
  if (src.boards && Object.keys(src.boards).length) return true;
  if (Array.isArray(src.items) && src.items.length) return true;
  return Number(src.count || src.rows || 0) > 0;
}
function directSource(data, id) {
  return data && data.socialSources && data.socialSources[id] ? data.socialSources[id] : null;
}
function platformAvailable(dailies, p) {
  for (const d of dailies || []) {
    const data = d && d.data ? d.data : {};
    if (p.newsSource) {
      const n = data.news;
      if (n && n.status === 'ok' && Array.isArray(n.items) && n.items.some(it => String(it.source || '') === p.newsSource)) return true;
      continue;
    }
    if (p.id === 'xueqiu' && hasBoards(data.xueqiu)) return true;
    if (p.id === 'guba' && hasAnyBoards(data.guba)) return true;
    if (p.id === 'gubaEm' && hasAnyBoards(data.gubaEm)) return true;
    if (p.id !== 'xueqiu' && p.id !== 'guba' && p.id !== 'gubaEm' && hasDirectSamples(directSource(data, p.id))) return true;
  }
  return false;
}

/** 覆盖分级按占比：full ≥4/7，partial ≥2/7，single 仅 1 个，none 0。分母随注册表变化。 */
function coverageTier(available, total) {
  const n = Number(available) || 0;
  const denom = Number(total) > 0 ? Number(total) : 7;
  if (n <= 0) return 'none';
  const ratio = n / denom;
  if (ratio >= 4 / 7) return 'full';
  if (ratio >= 2 / 7) return 'partial';
  return 'single';
}

function buildPlatformCoverage(dailies) {
  const platforms = SOCIAL_PLATFORMS.map(p => {
    const available = platformAvailable(dailies, p);
    const scored = available && p.mode === 'score';
    let status = 'missing';
    if (scored) status = 'ok';
    else if (p.mode === 'signal') status = 'signal';
    else if (p.mode === 'auth') status = 'needs_auth';
    return {
      id: p.id, name: p.name, role: p.role,
      mode: p.mode,
      available,
      scored,
      status,
    };
  });
  const scoredPlatforms = platforms.filter(p => p.scored);
  const signalPlatforms = platforms.filter(p => p.mode === 'signal');
  const authPlatforms = platforms.filter(p => p.mode === 'auth');
  const unscored = platforms.filter(p => !p.scored);
  const tier = coverageTier(scoredPlatforms.length, platforms.length);
  const display = `可计分 ${scoredPlatforms.length}/${platforms.length} · 仅信号 ${signalPlatforms.length} · 待授权 ${authPlatforms.length}`;
  // #037：覆盖集合唯一键 = 实际可计分平台 id 排序拼接（空集用 none）。
  // 历史倍率只在 coverageKey 完全相同的周之间可比，覆盖变化则如实标注不可比。
  const coverageKey = scoredPlatforms.length
    ? scoredPlatforms.map(p => p.id).sort().join('+')
    : 'none';
  return {
    coverageKey,
    total: platforms.length,
    available: scoredPlatforms.length,
    scored: scoredPlatforms.length,
    signal: signalPlatforms.length,
    auth: authPlatforms.length,
    missing: unscored.map(p => p.name),
    missingScored: unscored.map(p => p.name),
    signalNames: signalPlatforms.map(p => p.name),
    authNames: authPlatforms.map(p => p.name),
    ratio: Math.round((scoredPlatforms.length / platforms.length) * 100) / 100,
    tier,
    degraded: tier !== 'full',
    display,
    platforms,
    note: '可计分来源只统计本周任一交易日实际进入引擎的数据；四路快讯各自进入 A（曝光）指标，同源自有的新闻只计一次、跨源可重复；仅信号/待授权平台不补 0、不进入计分分母。',
  };
}

module.exports = { SOCIAL_PLATFORMS, DATA_PLATFORMS: SOCIAL_PLATFORMS, NEWS_SOURCE_PLATFORMS, coverageTier, buildPlatformCoverage };
