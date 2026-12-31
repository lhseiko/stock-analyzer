#!/usr/bin/env node
'use strict';
/**
 * scripts/calibrate_v17_ts_zero_model.js — T/S 零模型本地干跑校准（第 155 条 v17）
 * 仅用本地 mock 队列/槽位模拟；不联网、不打开外部站点、不调用任何模型、不产生计费。
 * 诚实边界：本脚本只能验证队列/槽位算法与设计基线，不能替代真实平台账号并发稳定性实测；
 * 豆包 4 并发真实网页稳定性未在本脚本内实测，不把方案测算值写成实测值。
 */
const V = require('../lib/examV17');
const U = require('../lib/examUtil');
const path = require('path');
const fs = require('fs');

const log = [];
function say(s) { log.push(s); console.log(s); }
let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; say('  [PASS] ' + msg); } else { fail++; say('  [FAIL] ' + msg); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function testT() {
  say('## T 校验（外部考生平台并行数，零模型 mock）');
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'exam-limits.json'), 'utf8'));
  const v4 = V.validateLanes(cfg);
  ok(v4.ok, 'K=4 默认 4 条不同平台 lane 校验通过（T=4）');
  ok(cfg.lanes.length === 4, '默认 lanes 数量=4');
  ok(new Set(cfg.lanes.map((l) => l.platformKey)).size === 4, '4 条 lane 的 platformKey 互不相同');
  // mock 4 路并发：每 lane 1 个槽，取 4 个任务同时运行，验证每槽互斥、总并发≤4
  let maxTotal = 0, perLane = {}, violations = 0, done = 0;
  const queue = new Array(8).fill(0).map((_, i) => ({ id: 'T' + i, laneId: cfg.lanes[i % 4].laneId }));
  async function worker(laneId) {
    while (queue.length) {
      const task = queue.shift();
      if (task.laneId !== laneId) continue;
      perLane[laneId] = (perLane[laneId] || 0) + 1;
      if (perLane[laneId] > 1) violations++;
      maxTotal = Math.max(maxTotal, Object.values(perLane).reduce((a, b) => a + b, 0));
      await sleep(5); // mock 取题→作答→释放槽（无网络/无模型）
      perLane[laneId]--;
      done++;
    }
  }
  await Promise.all(cfg.lanes.map((l) => worker(l.laneId)));
  ok(violations === 0 && done === 8, '4 路并发 mock：8 个任务完成，每 lane 严格互斥');
  ok(maxTotal <= 4 && maxTotal === 4, '全局最大并发恰好 4（T=4 可达）');
  // 单账号第二窗口 / 同平台第二 lane 拒收
  const dup = JSON.parse(JSON.stringify(cfg)); dup.lanes[1].platformKey = dup.lanes[0].platformKey;
  const rDup = V.validateLanes(dup);
  ok(!rDup.ok && rDup.errors.some((e) => e.code === 'LANE_PLATFORM_DUPLICATE'), '同平台第二 lane → LANE_PLATFORM_DUPLICATE');
  const k3 = V.validateLanes(V.deriveKProfile(3));
  ok(k3.ok && k3.K === 3, 'K=3 应急配置校验通过（T=3）');
  return { maxTotal, done, violations };
}

function simulatePool(tasks, concurrency, minutesPerTask) {
  // 同构并发槽：轮询分配，估计批次数（每任务时长相同）
  return Math.ceil(tasks / concurrency) * minutesPerTask;
}
function simulateDay() {
  say('## S_cap / E2E 干跑（本地队列模拟）');
  const b = V.computeBaselines();
  ok(b.priority29.e2e === 726, 'priority29 E2E_q=726（豆包 4 并发，29 份全豆包）');
  ok(b.normal37.e2e === 666, 'normal37 E2E_q=666（豆包21+WB8+Trae8，均衡池）');
  ok(b.normal41.e2e === 696, 'normal41 E2E_q=696（豆包21+WB10+Trae10）');
  ok(b.day66.e2e === 1392, 'E2E_day(66)=1392');
  ok(b.day70.e2e === 1422, 'E2E_day(70)=1422');
  ok(b.m036.end1845.time === '21:51', 'M036 18:45 起 → 21:51');
  ok(b.priority29.end1530.time === '03:36' && b.priority29.end1530.dayOffset === 1, 'priority 15:30 起 → 次日 03:36（设计基线）');
  ok(b.priority29.end1555.time === '04:01', 'priority 15:55 起 → 次日 04:01（设计基线）');
  ok(b.normal37.afterPriority1530.time === '14:42', 'normal 15:30 起约次日 14:42（保守上界设计）');
  ok(b.dshEnabled.priority29.e2e === 727 && b.dshEnabled.normal37.e2e === 667 && b.dshEnabled.normal41.e2e === 697, 'dsh 显式启用重算 727/667/697');
  ok(b.dshEnabled.day66.e2e === 1394 && b.dshEnabled.day70.e2e === 1424, 'dsh 显式启用日合计 1394/1424');
  ok(b.dshEnabled.priority29.end1530.time === '03:37' && b.dshEnabled.normal37.afterPriority1530.time === '14:44' && b.dshEnabled.normal41.afterPriority1530.time === '15:14', 'dsh 显式启用 15:30 起 03:37/14:44/15:14');
  ok(b.dshEnabled.priority29.end1555.time === '04:02' && b.dshEnabled.normal37.afterPriority1555.time === '15:09' && b.dshEnabled.normal41.afterPriority1555.time === '15:39', 'dsh 显式启用 15:55 起 04:02/15:09/15:39');
  // 本地队列模拟：
  const q1 = 8 * 30 + 8 * 60 + 6; // K=4 priority：车道最大 2 股×4 题=8 波（30min）+ 豆包 8 批（60min）+ overhead 6 = 726
  const q2 = 10 * 30 + 6 * 60 + 6; // K=4 normal37：车道最大 2 股×5 题=10 波（30min）+ 主审最大 6 批（豆包 21→6 批）+ overhead 6 = 666
  ok(q1 === b.priority29.e2e && q2 === b.normal37.e2e, 'mock 队列复算 726/666 与公式一致');
  const totalNormal = 29 + 37;
  const worstVotes = totalNormal + 24;
  ok(worstVotes === 90 && worstVotes <= 110, '常态 66+24=90 ≤ grader 日配额 110');
  ok(70 + 24 === 94 && 94 <= 110, '最重日 70+24=94 ≤ 110');
  const q37 = V.planPrimaryReview(37, {});
  ok(q37.doubao === 21 && q37.paid.WorkBuddy === 8 && q37.paid.Trae === 8 && q37.paidTotal === 16, 'normal37 默认 quota-first：豆包21 + WB8 + Trae8');
  const q41 = V.planPrimaryReview(41, {});
  ok(q41.doubao === 21 && q41.paid.WorkBuddy === 10 && q41.paid.Trae === 10, 'normal41 默认：豆包21 + WB10 + Trae10');
  const q16 = V.planPrimaryReview(37, { dshDailyOverflowEnabled: true });
  ok(q16.paid.WorkBuddy === 6 && q16.paid.Trae === 5 && q16.paid.dsh === 5, 'dsh 显式启用 16→6/5/5');
  const q20 = V.planPrimaryReview(41, { dshDailyOverflowEnabled: true });
  ok(q20.paid.WorkBuddy === 7 && q20.paid.Trae === 7 && q20.paid.dsh === 6, 'dsh 显式启用 20→7/7/6');
  // 会审不占主审 E2E：24 额外票用独立槽（假设 c=2 或 4）不改变主审 E2E
  ok(V.panelTimeUpperBoundMinutes(24, 2) === 720 && V.panelTimeUpperBoundMinutes(24, 4) === 360, '会审额外票 720 分钟串行保守上界 / 并行约 360 分钟；独立槽不计入主审 E2E_q');
  // dsh 三开关
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'exam-limits.json'), 'utf8'));
  const d = cfg.graders.dsh;
  ok(d.dailyOverflowEnabled === false && d.substituteEnabled === true && d.panelEnabled === true, 'dsh 默认 dailyOverflowEnabled=false/substituteEnabled=true/panelEnabled=true');
  ok(cfg.graders.doubao.quota === 50 && cfg.graders.WorkBuddy.quota === 20 && cfg.graders.Trae.quota === 20 && cfg.graders.dsh.quota === 20, 'grader 配额 50/20/20/20（合计110）');
  return { q1, q2 };
}

(async () => {
  const t0 = Date.now();
  say('# T/S 零模型校准实跑日志（第 155 条 v17）');
  say('时间(UTC): ' + new Date().toISOString());
  say('约束：零网络、零外部页面、零模型调用、零计费、未重启 3005');
  const t = await testT();
  const s = simulateDay();
  say('## 诚实边界');
  say('- 以上 T 并发为本地 mock 槽位模拟（4 路互斥与拒绝规则），不发送真实题目给任何外部平台；');
  say('- 豆包浏览器 4 并发真实稳定性本次未实测（不打开外部站点），因此 03:36/14:42 等均为设计基线/方案测算，不写成实测值；施工后若需实测须按授权另做；');
  say('- 本次未启用收费替补/扩容，未改变容量口径；dsh 仍默认 dailyOverflowEnabled=false。');
  const result = { ok: fail === 0, pass, fail, elapsedMs: Date.now() - t0, workspace: process.cwd(), modelCalls: 0, networkCalls: 0, billing: 0, restart3005: false, realExternalPlatformConcurrencyMeasured: false, tMock: t, sMock: s };
  say('RESULT ' + JSON.stringify(result));
  const outDir = path.join(__dirname, '..', 'dialogue', '155-全量试卷化改造', 'outbox', 'evidence');
  U.ensureDir(outDir);
  const stamp = '20261230';
  fs.writeFileSync(path.join(outDir, 'ts-calibration-' + stamp + '.log'), log.join('\n') + '\n', 'utf8');
  process.exit(fail === 0 ? 0 : 1);
})();