#!/usr/bin/env node
/**
 * test_source_health.js — 任务卡 #038 专项守卫
 * 源健康台账：按日去重落盘、连续失败天数、达阈值告警降级。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? ' → ' + detail : '')); }
}

const { TRACKED_SOURCES, statusOf, updateHealth } = require(path.join(ROOT, 'lib/hotTopicsWeekly/sourceHealth'));
const idxSrc = fs.readFileSync(path.join(ROOT, 'lib/hotTopicsWeekly/index.js'), 'utf8');
const feSrc = fs.readFileSync(path.join(ROOT, 'public/js/homeHotTopics.js'), 'utf8');

console.log('\n=== 1) 状态归一 ===');
ok(statusOf('ok') === 'ok', 'ok 归一');
ok(statusOf('blocked') === 'blocked', 'blocked 归一');
ok(statusOf('error') === 'error' && statusOf(null) === 'unknown', 'error/unknown 归一');
ok(TRACKED_SOURCES.includes('market') && TRACKED_SOURCES.includes('xq'), '覆盖 market 与 xq');

console.log('\n=== 2) 按日去重 ===');
let r = updateHealth(null, '2026-11-21', { news: 'ok', guba: 'ok', gubaEm: 'blocked', market: 'error', xq: 'ok' });
ok(r.ledger.days['2026-11-21'].gubaEm === 'blocked', '当日状态写入');
r = updateHealth(r.ledger, '2026-11-21', { news: 'error', guba: 'ok', gubaEm: 'ok', market: 'error', xq: 'ok' });
ok(Object.keys(r.ledger.days).length === 1, '同日刷新不新增日（去重）', Object.keys(r.ledger.days).length);
ok(r.ledger.days['2026-11-21'].news === 'error', '同日以最新状态覆盖');

console.log('\n=== 3) 连续失败计数与告警 ===');
let ledger = null;
const base = { news: 'ok', guba: 'ok', gubaEm: 'ok', market: 'ok', xq: 'ok' };
for (const d of ['2026-11-19', '2026-11-20', '2026-11-21']) {
  const step = updateHealth(ledger, d, Object.assign({}, base, { market: 'error' }), { failStreakAlert: 3 });
  ledger = step.ledger;
  r = step; // 最后一天的 health 即连续3天结果
}
ok(r.health.streaks.market === 3, 'market 连续失败3天', r.health.streaks.market);
ok(r.health.degraded === true, '达阈值标记降级');
ok(r.health.alerts.some(a => a.source === 'market'), 'market 产生告警');
ok(!r.health.alerts.some(a => a.source === 'news'), '正常源不告警');
// 中断连续：插一天 ok
ledger = updateHealth(r.ledger, '2026-11-22', base).ledger;
r = updateHealth(ledger, '2026-11-23', Object.assign({}, base, { market: 'error' }), { failStreakAlert: 3 });
ok(r.health.streaks.market === 1, '插入 ok 后连续计数重置', r.health.streaks.market);

console.log('\n=== 4) 静态接线 ===');
ok(idxSrc.includes('updateHealth') && idxSrc.includes('source-health.json'), 'index 接入台账并落盘');
ok(/health: healthResult.health/.test(idxSrc), 'report 带 health 字段');
ok(feSrc.includes('数据源连续异常') && feSrc.includes('不代表当日无数据'), '前端告警文案明确降级不冒充当日');

console.log('\n=== 5) 真实台账落盘验证 ===');
const hp = path.join(ROOT, 'data/hotTopics/source-health.json');
ok(fs.existsSync(hp), '实跑后台账文件存在（若接口已调用）');
if (fs.existsSync(hp)) {
  const d = JSON.parse(fs.readFileSync(hp, 'utf8'));
  ok(d.version === 1 && !!d.days, '台账结构正确');
}

console.log('\n' + '='.repeat(60));
console.log(`===== 源健康台账守卫：${pass} 通过 / ${fail} 失败 =====`);
if (fail) process.exit(1);
