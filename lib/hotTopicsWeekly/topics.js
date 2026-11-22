/**
 * 板块舆情热度周榜 · 话题维度提炼（任务卡 #036 · 20261121）
 * --------------------------------------------------------------
 * 取消人工复制粘贴后，话题量能改由「自动采集已落盘的社区帖子」本地确定性提炼，
 * 作为周榜每行的「独立话题」标注，只展示、不进入 A/B/D/E 计分、不改排序。
 *
 * 铁律：
 * - 纯函数、零 LLM、零联网、零新增数据源；只吃 engine 已在内存里的每日 guba 数据。
 * - 词典法存在固有误差，页面按既有免责口径标注；不臆造话题、不补数。
 * - 帖子不足 / 无社区样本时如实返回 null，前端不展示。
 */
'use strict';

const { normalizeText, isSpam } = require('./nlp');

// 话题词典：类别 → 命中词（口语/主题词，覆盖实际股吧高频表达）
// 顺序即展示优先级；一个帖可命中多类，按类别聚合命中帖子数。
const TOPIC_LEXICON = {
  '资金异动': ['主力', '尾盘', '抄底', '拉升', '砸盘', '资金', '净流入', '净流出', '大单', '抢筹', '出货', '封板', '炸板', '竞价'],
  '业绩财报': ['业绩', '财报', '年报', '中报', '季报', '净利', '营收', '毛利', '分红', '预告', '超预期', '不及预期', '扭亏'],
  '涨价周期': ['涨价', '提价', '价格', '供需', '供不应求', '产能', '缺货', '周期', '库存', '订单'],
  '政策题材': ['政策', '利好', '利空', '补贴', '新规', '监管', '国策', '规划', '试点', '批复'],
  '科技主线': ['AI', '算力', '芯片', '半导体', '机器人', '智能', '数据中心', '光模块', 'PCB', '存储'],
  '情绪博弈': ['涨停', '跌停', '连板', '龙头', '补涨', '情绪', '分歧', '一致', '反包', '接力', '韭菜', '散户'],
};

/**
 * 从单个板块的社区帖子数组提炼话题标注。
 * @param {Array<{title:string,clicks?:number,comments?:number,nick?:string}>} posts 该板块本周同花顺讨论帖
 * @param {object} [opt] { topN=2, minHits=2 }
 * @returns {{topics:Array<{name:string,hits:number}>, distinct:number, samples:number, sentiment:string}|null}
 */
function extractTopics(posts, opt) {
  if (!Array.isArray(posts) || !posts.length) return null;
  const topN = Math.max(1, Math.min(4, (opt && opt.topN) || 2));
  const minHits = Math.max(1, (opt && opt.minHits) || 2);
  const hits = new Map();      // 类别 → 命中帖子数（每帖每类只计一次）
  const seenAuthor = new Set();
  let samples = 0;

  for (const p of posts) {
    const title = String((p && (p.title || p.text)) || '');
    if (isSpam(title)) continue;
    const t = normalizeText(title);
    if (!t) continue;
    samples++;
    if (p && p.nick) seenAuthor.add(String(p.nick));
    for (const [name, words] of Object.entries(TOPIC_LEXICON)) {
      if (words.some(w => t.includes(normalizeText(w)))) {
        hits.set(name, (hits.get(name) || 0) + 1);
      }
    }
  }
  if (!samples) return null;

  const ranked = [...hits.entries()]
    .filter(([, n]) => n >= minHits)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, topN)
    .map(([name, n]) => ({ name, hits: n }));

  return {
    topics: ranked,
    distinct: ranked.length,
    samples,
    authors: seenAuthor.size,
    // 无任何话题达到阈值 → topics 为空数组，前端如实写「话题样本不足」，不臆造
  };
}

module.exports = { TOPIC_LEXICON, extractTopics };
