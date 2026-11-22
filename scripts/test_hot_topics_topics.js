#!/usr/bin/env node
/**
 * test_hot_topics_topics.js — 任务卡 #036 专项守卫
 * 话题维度由自动采集的社区帖本地确定性提炼，只标注、不进 A/B/D/E 计分、不改排序。
 * 静态接线 + 纯函数 + 真实数据实跑 engine 三重验证（防 20261117f 静态漏检类问题）。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? ' → ' + detail : '')); }
}

const { extractTopics, TOPIC_LEXICON } = require(path.join(ROOT, 'lib/hotTopicsWeekly/topics'));
const engineSrc = fs.readFileSync(path.join(ROOT, 'lib/hotTopicsWeekly/engine.js'), 'utf8');
const feSrc = fs.readFileSync(path.join(ROOT, 'public/js/homeHotTopics.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const cssSrc = fs.readFileSync(path.join(ROOT, 'public/css/style.css'), 'utf8');

console.log('\n=== 1) 人工入口彻底下线 ===');
ok(!htmlSrc.includes('homeSocialPulseTab') && !htmlSrc.includes('socialPulseInput'), '首页无人工页签与粘贴框');
ok(!htmlSrc.includes('话题量能（人工样本）'), '无「话题量能（人工样本）」文案');
ok(!feSrc.includes('analyzePulse') && !feSrc.includes('social-pulse'), '前端无话题脉冲函数与接口调用');
ok(!fs.existsSync(path.join(ROOT, 'lib/socialPulseStore.js')), '批次存储模块已删除');
ok(!fs.existsSync(path.join(ROOT, 'lib/ai/socialPulse.js')), 'AI 聚类模块已删除');
const routesSrc = fs.readFileSync(path.join(ROOT, 'routes/aiRoutes.js'), 'utf8');
ok(!routesSrc.includes('/api/ai/social-pulse'), '后端话题脉冲接口已删除');
ok(!cssSrc.includes('sp-manual-note') && !cssSrc.includes('sp-view-tab'), '人工入口样式已清理');

console.log('\n=== 2) 话题提炼纯函数 ===');
const posts = [
  { id: '1', title: '尾盘主力拉升，资金净流入明显', nick: '甲' },
  { id: '2', title: '业绩超预期，中报净利大增', nick: '乙' },
  { id: '3', title: '尾盘又抢筹了，资金进场', nick: '甲' },
  { id: '4', title: '开户送福利加微信', nick: '广告' },
  { id: '5', title: '政策利好，涨价周期启动', nick: '丙' },
];
const t = extractTopics(posts);
ok(t !== null, '有帖子时返回话题对象');
ok(t.samples === 4, '广告帖被过滤（5帖→4样本）', t && t.samples);
ok(t.authors === 3, '作者去重（甲/乙/丙）', t && t.authors);
ok(t.topics.some(x => x.name === '资金异动' && x.hits === 2), '资金异动命中2帖', JSON.stringify(t.topics));
ok(extractTopics([]) === null, '空输入返回 null（不臆造）');
ok(extractTopics([{ title: '开户送福利加微信' }]) === null, '全广告帖返回 null');
ok(!!TOPIC_LEXICON['资金异动'] && !!TOPIC_LEXICON['业绩财报'], '话题词典含核心类别');

console.log('\n=== 3) 静态接线：话题只读展示、不进计分 ===');
ok(engineSrc.includes("require('./topics')") && engineSrc.includes('extractTopics('), 'engine 接入话题提炼');
ok(/topics:\s*topicInfo/.test(engineSrc), 'row 挂 topics 字段');
ok(/topicHtml/.test(feSrc) && /独立话题/.test(feSrc), '前端渲染话题标注');
ok(cssSrc.includes('.htw-topic'), '话题样式已定义');

console.log('\n=== 4) 真实数据实跑 engine ===');
const { computeWeekly, weekDatesUntilToday } = require(path.join(ROOT, 'lib/hotTopicsWeekly/engine'));
const { loadConfig } = require(path.join(ROOT, 'lib/hotTopicsWeekly/config'));
const DATA = path.join(ROOT, 'data/hotTopics');
let runErr = null, result = null;
try {
  const cfg = loadConfig(DATA);
  const map = JSON.parse(fs.readFileSync(path.join(DATA, 'sector_map.json'), 'utf8'));
  const dates = weekDatesUntilToday(new Date()).slice(-2);
  const dailies = [];
  for (const d of dates) {
    const p = path.join(DATA, 'daily', d + '.json');
    if (fs.existsSync(p)) dailies.push({ date: d, data: JSON.parse(fs.readFileSync(p, 'utf8')) });
  }
  result = computeWeekly(map.boards, dailies, cfg);
} catch (e) { runErr = e; }
ok(runErr === null, 'engine 实跑不抛错', runErr && runErr.message);
if (result && result.ok) {
  ok(result.rows.length > 0, '产出榜单行', result.rows.length);
  const withTopic = result.rows.filter(x => x.topics && x.topics.list && x.topics.list.length);
  ok(withTopic.length > 0, '至少部分行有话题标注', withTopic.length + '/' + result.rows.length);
  ok(result.rows.every(x => typeof x.score === 'number'), '所有行仍有综合分（话题未替代计分）');
  // 排序严格由 score 降序（话题不参与排序）
  const scores = result.rows.map(x => x.score);
  ok(scores.every((s, i) => i === 0 || scores[i - 1] >= s), '榜单仍按综合分降序（话题不改排序）');
  const semi = result.rows.find(x => x.name === '半导体');
  if (semi && semi.topics) {
    ok(semi.topics.list.some(x => x.name === '科技主线'), '半导体命中「科技主线」话题（真实数据）', JSON.stringify(semi.topics.list));
  }
}

console.log('\n' + '='.repeat(60));
console.log(`===== 话题维度并入周榜守卫：${pass} 通过 / ${fail} 失败 =====`);
if (fail) process.exit(1);
