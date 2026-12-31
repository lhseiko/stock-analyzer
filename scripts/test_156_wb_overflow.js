#!/usr/bin/env node
// @test-scope: local
'use strict';
/** 第156条 WB接溢出：A1–A5 / B1–B5 / 事件模拟 行为断言（零模型、零网络） */
const fs = require('fs');
const path = require('path');
const H = require('./helpers/test155_v17');
const V = require('../lib/examV17');
const S = H.makeSuite('test_156_wb_overflow');

const ROOT = H.ROOT;
const cfgRead = H.readJSON('config/exam-limits.json');
const limRead = H.readJSON('exam/limits.json');
const cfg = cfgRead.value; const lim = limRead.value;
S.ok(cfgRead.ok && limRead.ok, 'config/exam-limits.json 与 exam/limits.json 可解析');

// A1 主审日常溢出唯一 WorkBuddy
let p = V.planPrimaryReview(37);
S.ok(p.doubao === 21 && p.paid.WorkBuddy === 16 && p.paid.total === 16 && p.paidTotal === 16 && p.teachers.join(',') === 'WorkBuddy', 'A1 normal37 = 豆包21 + 收费 WB16 total16');
p = V.planPrimaryReview(41);
S.ok(p.doubao === 21 && p.paid.WorkBuddy === 20 && p.paid.total === 20 && p.paidTotal === 20 && p.paid.Trae === undefined && p.paid.dsh === undefined, 'A1 normal41 = 豆包21 + 收费 WB20 total20，无 Trae/dsh');
p = V.planPrimaryReview(29);
S.ok(p.doubao === 21 && p.paid.WorkBuddy === 8 && p.paidTotal === 8 && V.computeBaselines().priority29.paid === 0, 'A1 normal29 = 豆包21 + WB8；priority29 车道付费 0');
p = V.planPrimaryReview(45);
S.ok(p.paid.WorkBuddy === 20 && p.paid.total === 20 && p.requestedPaid === 24 && p.carryOver.state === '待续跑' && p.carryOver.count === 4 && p.carryOver.codes.includes('PAID_OVERFLOW_EXHAUSTED') && p.carryOver.codes.includes('CAPACITY_EXCEEDED') && p.carryOver.notRoutedTo.join(',') === 'Trae,dsh,local', 'A1 超 20 后待续跑两码，不转 Trae/dsh/本地');
for (const [label, fn] of [
  ['allocate Trae', () => V.allocatePaidPool(16, ['WorkBuddy', 'Trae'])],
  ['allocate dsh', () => V.allocatePaidPool(16, ['WorkBuddy', 'Trae', 'dsh'])],
  ['opts dshEnabled', () => V.planPrimaryReview(37, { dshDailyOverflowEnabled: true })],
  ['opts Trae teacher', () => V.planPrimaryReview(37, { dailyOverflowTeachers: ['Trae'] })],
]) {
  let code = null; try { fn(); } catch (e) { code = e.code; }
  S.ok(code === 'PAID_OVERFLOW_TEACHER_FORBIDDEN', 'A1 负向：' + label + ' 抛 PAID_OVERFLOW_TEACHER_FORBIDDEN');
}
S.ok(cfg.S_cap === 6 && cfg.overhead === 5 && lim.lanes.S_cap === 6 && lim.lanes.overhead === 5 && lim.lanes.T === 4, 'A1 S_cap=6 / overhead=5 / T=4');
S.ok(cfg.graders.doubao.maxConcurrent === 4 && cfg.graders.WorkBuddy.maxConcurrent === 2 && cfg.graders.Trae.maxConcurrent === 2, 'A1 设计并发：豆包4、WB/Trae 2');
S.ok(cfg.graders.WorkBuddy.enabled === true && cfg.graders.WorkBuddy.dailyOverflowEnabled === true && cfg.graders.WorkBuddy.substituteEnabled === true && cfg.graders.WorkBuddy.panelEnabled === true, 'A1 WB enabled/dailyOverflow/substitute/panel 全 true');
S.ok(cfg.graders.Trae.enabled === false && cfg.graders.Trae.dailyOverflowEnabled === false && cfg.graders.Trae.substituteEnabled === true && cfg.graders.Trae.panelEnabled === true, 'A1 Trae 不接日常溢出，保留替补/会审');
S.ok(cfg.graders.dsh.enabled === false && cfg.graders.dsh.dailyOverflowEnabled === false && cfg.graders.dsh.substituteEnabled === true && cfg.graders.dsh.panelEnabled === true, 'A1 dsh 不接日常溢出，保留替补/会审');
S.ok(typeof cfg.graders.dshEnabledSemantics === 'string' && cfg.graders.dshEnabledSemantics.includes('enabled=false 不等于禁止会审/替补'), 'A1 dshEnabled 语义已明确');

// A2 / B2 基线逐值
const b = V.computeBaselines();
S.ok(b.priority29.rawMinutes === 725 && b.priority29.final1530.time === '03:35' && b.priority29.final1555.time === '04:00' && b.priority29.finalMinutes === 725, 'B2 K4 priority29 raw725→D+1 03:35/04:00（不抢占）');
S.ok(b.normal36.rawMinutes === 785 && b.normal36.final1530.time === '04:45' && b.normal36.final1555.time === '05:10' && b.normal36.final1530.dayOffset === 2, 'B2 K4 normal36 raw785→实际 D+2 04:45/05:10');
S.ok(b.normal37.rawMinutes === 785 && b.normal37.final1530.time === '04:45' && b.normal37.final1555.time === '05:10' && b.normal37.terminalState === '已回填', 'B2 K4 normal37 raw785→实际 D+2 04:45/05:10');
S.ok(b.normal41.rawMinutes === 935 && b.normal41.final1530.time === '07:15' && b.normal41.final1555.time === '07:40' && b.normal41.terminalState === '已回填', 'B2 K4 normal41 raw935→实际 D+2 07:15/07:40');
S.ok(b.day66.rawMinutes === 1510 && b.day66.final1530.time === '04:45' && b.day66.final1555.time === '05:10' && b.day66.rawMinutes !== b.day66.finalMinutes, 'B2 K4 day66 raw1510→最终 D+2 04:45/05:10（raw≠final）');
S.ok(b.day70.rawMinutes === 1660 && b.day70.final1530.time === '07:15' && b.day70.final1555.time === '07:40', 'B2 K4 day70 raw1660→实际 D+2 07:15/07:40');
S.ok(b.m036.rawMinutes === 185 && b.m036.end1845.time === '21:50', 'B2 K4 M036 raw185→18:45 起 21:50');
S.ok(b.k3.priority29.rawMinutes === 845 && b.k3.priority29.final1530.time === '05:35' && b.k3.priority29.final1555.time === '06:00' && b.k3.priority29.terminalState === '已回填', 'B2 K3 priority29 raw845→D+1 05:35/06:00');
S.ok(b.k3.normal37.rawMinutes === 935 && b.k3.normal37.final1530.time === '11:15' && b.k3.normal37.terminalState === '未交卷' && b.k3.normal37.submissionTime1530 === null && b.k3.normal37.reasonCodes.includes('CARRYOVER_EXPIRED') && b.k3.normal37.reasonCodes.includes('CAPACITY_EXCEEDED'), 'B2 负向：K3 normal37 raw935→D+2 11:15 但终态未交卷（两码），不写交卷时间');
S.ok(b.k3.heaviest.normal40.rawMinutes === 1085 && b.k3.heaviest.normal40.final1530.time === '13:45' && b.k3.heaviest.normal40.terminalState === '未交卷' && b.k3.heaviest.normal40.reasonCodes.includes('CARRYOVER_EXPIRED') && b.k3.heaviest.normal40.reasonCodes.includes('CAPACITY_EXCEEDED'), 'B2 负向：K3 normal40 raw1085→D+2 13:45 终态未交卷（两码）');
S.ok(b.k3.m036.rawMinutes === 215 && b.k3.m036.end1845.time === '22:20', 'B2 K3 M036 raw215→18:45 起 22:20');

// 事件模拟产物与可重复性
const simPath = path.join(ROOT, 'outbox', 'evidence', '156-event-simulation.json');
S.ok(fs.existsSync(simPath), 'A2 outbox/evidence/156-event-simulation.json 已生成');
const simFile = fs.existsSync(simPath) ? JSON.parse(fs.readFileSync(simPath, 'utf8')) : null;
S.ok(simFile && simFile.schema === '156-event-simulation-v1' && simFile.modelCalls === 0, 'A2 模拟产物 schema=156-event-simulation-v1 modelCalls=0');
const simA = V.simulate156Overflow(V.computeBaselines());
const simB = V.simulate156Overflow(V.computeBaselines());
S.ok(JSON.stringify(simA) === JSON.stringify(simB), 'A2 simulate156Overflow 可重复（同输入完全一致）');
if (simFile) {
  const strip = (o) => { const c = JSON.parse(JSON.stringify(o)); delete c.generatedAt; return JSON.stringify(c); };
  S.ok(strip(simFile) === JSON.stringify(simA), 'A2 磁盘模拟产物与 lib 同一逻辑实时重算一致');
  const k4 = simA.k4.scenarios; const by = (arr, n) => arr.find((x) => x.profile === n);
  S.ok(by(k4, 'normal36').final1530 === 'D+2 04:45' && by(k4, 'normal37').final1530 === 'D+2 04:45' && by(k4, 'normal41').final1530 === 'D+2 07:15' && by(k4, 'day66').final1530 === 'D+2 04:45' && by(k4, 'day70').final1530 === 'D+2 07:15', 'A2 K4 模拟五项 final1530 逐值一致');
  S.ok(by(simA.k3.scenarios, 'normal37').terminalState === '未交卷' && by(simA.k3.scenarios, 'normal37').submissionTime === null && by(simA.k3.scenarios, 'normal40').terminalState === '未交卷' && by(simA.k3.scenarios, 'normal40').submissionTime === null, 'A2 K3 两项终态未交卷且 submissionTime=null');
} else S.fail('A2 缺少模拟产物');

// A3 / B1 双 limits 与生成器映射
const allowedTop = ['paidPoolMode', 'dailyOverflowTeachers', 'maxPaidPerDay', 'paidOverflowBaselines', 'g04CostBoundary'];
S.ok(allowedTop.every((k) => cfg[k] !== undefined), 'B1 config 顶层含五键（不新增 costPolicy 包裹）');
S.ok(lim.paidPoolMode === undefined && lim.dailyOverflowTeachers === undefined && lim.maxPaidPerDay === undefined && lim.paidOverflowBaselines === undefined && lim.g04CostBoundary === undefined, 'B1 exam/limits.json 无顶层 paidPoolMode 等五键');
S.ok(cfg.paidPoolMode === 'single_workbuddy' && lim.costPolicy.paidPoolMode === cfg.paidPoolMode, 'B1 paidPoolMode 同名映射 single_workbuddy');
S.ok(JSON.stringify(cfg.dailyOverflowTeachers) === JSON.stringify(['WorkBuddy']) && JSON.stringify(lim.costPolicy.dailyOverflowTeachers) === JSON.stringify(cfg.dailyOverflowTeachers), 'B1 dailyOverflowTeachers 同名映射');
S.ok(cfg.maxPaidPerDay === 20 && lim.costPolicy.maxPaidPerDay === 20, 'B1 maxPaidPerDay 同名映射 20');
S.ok(JSON.stringify(cfg.paidOverflowBaselines) === JSON.stringify({ normal16: { WorkBuddy: 16, total: 16 }, heaviest20: { WorkBuddy: 20, total: 20 } }) && JSON.stringify(lim.costPolicy.paidOverflowBaselines) === JSON.stringify(cfg.paidOverflowBaselines), 'B1 paidOverflowBaselines 同名映射 normal16/heaviest20');
S.ok(JSON.stringify(cfg.g04CostBoundary) === JSON.stringify(lim.costPolicy.g04PaidCostBoundary) && cfg.g04CostBoundary.status === 'confirmed_user', 'B1 g04CostBoundary ↔ costPolicy.g04PaidCostBoundary 一一映射');
S.ok(lim.costPolicy.mode === 'quota_first' && lim.costPolicy.priorityClassUsesDoubaoOnly === true, 'B1 exam/limits 155 合法字段 costPolicy.mode/priorityClassUsesDoubaoOnly 保留');
const cfgText = JSON.stringify(cfg); const limText = JSON.stringify(lim);
for (const bad of ['balanced_paid_pool', 'dshExplicitEnabled', 'S_cap_dsh_explicit_enabled', '"pending_user_confirmation"']) {
  S.ok(!cfgText.includes(bad), 'A3 config 已清除旧值 ' + bad);
}
S.ok(!limText.includes('balanced_paid_pool') && !limText.includes('dshExplicitEnabled') && lim.graders.S_cap_dsh_explicit_enabled === undefined && lim.graders.S_cap_default === 6, 'A3 exam limits 已清除旧值 S_cap8/6/balanced');
S.ok(cfg.graderDailyQuota === 110 && lim.graders.totalDailyQuota === 110, 'A3 配额 50+20+20+20=110 保持');

// A5 费用边界与 allowOverflow
const g = cfg.g04CostBoundary;
S.ok(g.status === 'confirmed_user' && g.confirmedAt === '2026-12-30' && g.confirmedBy === '用户' && g.overflowTeacher === 'WorkBuddy' && g.traeDailyOverflow === false && g.billingBasis === 'actual_usage' && g.maxNormalPaid === 16 && g.maxHeaviestPaid === 20 && g.approvalRequiredBeforeLiveBilling === false && /实际用量/.test(g.note) && /不回退本地/.test(g.note), 'A5 g04CostBoundary 字段完整且按实际用量计费');
S.ok(cfg.overflow.allowOverflow === false && lim.overflow === undefined, 'A5 config.overflow.allowOverflow 保持 false，不当作收费溢出开关');
S.ok(!cfgText.includes('"allowOverflow":true'), 'A5 负向：不得出现 allowOverflow:true');

// B5 设计基线未实测声明
S.ok(lim.status === 'design_baseline_not_measured' && Array.isArray(lim.designAssumptions), 'B5 exam/limits status=design_baseline_not_measured 及生成器声明保留');
S.ok(lim.designAssumptions.join('|').includes('60min/批') && lim.designAssumptions.join('|').includes('豆包4并发') && lim.designAssumptions.join('|').includes('WB/Trae 2并发') && lim.designAssumptions.join('|').includes('非生产实测'), 'B5 保留 60min/批、豆包4并发、WB/Trae 2并发设计假设提示，不写生产实测');

S.finish();