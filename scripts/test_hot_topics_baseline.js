#!/usr/bin/env node
/**
 * test_hot_topics_baseline.js — 任务卡 #037 专项守卫
 * 同覆盖集历史基线：只有 coverageKey 完全相同的两周才比较，不同/旧格式如实标注不可比。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? ' → ' + detail : '')); }
}

const { compareSameCoverage, normKey } = require(path.join(ROOT, 'lib/hotTopicsWeekly/baseline'));
const { buildPlatformCoverage } = require(path.join(ROOT, 'lib/hotTopicsWeekly/sources'));
const idxSrc = fs.readFileSync(path.join(ROOT, 'lib/hotTopicsWeekly/index.js'), 'utf8');
const feSrc = fs.readFileSync(path.join(ROOT, 'public/js/homeHotTopics.js'), 'utf8');

console.log('\n=== 1) coverageKey 确定性 ===');
ok(normKey(null) === 'none' && normKey('') === 'none', '空键归一为 none');
const dailies = [];
const DATA = path.join(ROOT, 'data/hotTopics');
const d21 = path.join(DATA, 'daily/2026-11-21.json');
if (fs.existsSync(d21)) dailies.push({ date: '2026-11-21', data: JSON.parse(fs.readFileSync(d21, 'utf8')) });
const pc = buildPlatformCoverage(dailies);
ok(typeof pc.coverageKey === 'string' && pc.coverageKey.length > 0, '覆盖键已产出', pc.coverageKey);
ok(pc.coverageKey.includes('xueqiu') && pc.coverageKey.includes('guba'), '覆盖键含实际可计分平台', pc.coverageKey);
const pc2 = buildPlatformCoverage(dailies);
ok(pc.coverageKey === pc2.coverageKey, '同数据覆盖键稳定（确定性）');

console.log('\n=== 2) 同覆盖才比较 ===');
const cur = {
  coverageKey: 'guba+xueqiu',
  rows: [
    { code: 'BK1', name: '半导体', score: 70 },
    { code: 'BK2', name: '证券', score: 60 },
    { code: 'BK3', name: '新板块', score: 50 },
  ],
};
const samePrev = {
  coverageKey: 'guba+xueqiu',
  rows: [
    { code: 'BK1', name: '半导体', score: 60 },
    { code: 'BK2', name: '证券', score: 65 },
  ],
};
const r1 = compareSameCoverage(cur, samePrev);
ok(r1.comparable === true, '同覆盖键可比');
ok(r1.changes.find(x => x.code === 'BK1').delta === 10, '半导体 +10 分');
ok(r1.changes.find(x => x.code === 'BK1').ratio === 1.17, '半导体倍率 1.17');
ok(r1.changes.find(x => x.code === 'BK3').added === true, '新板块标 added');
ok(r1.summary.up === 1 && r1.summary.down === 1 && r1.summary.added === 1, '汇总计数正确', JSON.stringify(r1.summary));

console.log('\n=== 3) 不可比三种情形 ===');
ok(compareSameCoverage(cur, null).comparable === false, '无上周存档 → 不可比');
const diffPrev = { coverageKey: 'guba+xueqiu+gubaEm', rows: samePrev.rows };
ok(compareSameCoverage(cur, diffPrev).comparable === false, '覆盖集合不同 → 不可比');
const oldPrev = { rows: samePrev.rows }; // 旧存档无 coverageKey
ok(compareSameCoverage(cur, oldPrev).comparable === false, '旧格式无覆盖键 → 不可比');
ok(compareSameCoverage(cur, diffPrev).reason.includes('覆盖集合'), '不可比原因写明覆盖变化');

console.log('\n=== 4) 静态接线 ===');
ok(idxSrc.includes('compareSameCoverage') && idxSrc.includes('prevWeekKey'), 'index 接入基线对比并读上周存档');
ok(/coverageKey, rows: result.rows/.test(idxSrc), '存档写入完整 rows + 覆盖键');
ok(/baseline,/.test(idxSrc), 'report 带 baseline 字段');
ok(feSrc.includes('同口径周环比') && feSrc.includes('不可比'), '前端展示可比与不可比两种状态');

console.log('\n=== 5) 真实存档对比实跑 ===');
const weeklyDir = path.join(DATA, 'weekly');
const files = fs.existsSync(weeklyDir) ? fs.readdirSync(weeklyDir).filter(f => f.endsWith('.json')).sort() : [];
ok(files.length > 0, '存在周榜存档', files.length);
const w47 = path.join(weeklyDir, '2026-W47.json');
if (fs.existsSync(w47)) {
  const a = JSON.parse(fs.readFileSync(w47, 'utf8'));
  ok(!!a.coverageKey || !!(a.meta && a.meta.platformCoverage), 'W47 存档含覆盖信息');
}

console.log('\n' + '='.repeat(60));
console.log(`===== 同覆盖集历史基线守卫：${pass} 通过 / ${fail} 失败 =====`);
if (fail) process.exit(1);
