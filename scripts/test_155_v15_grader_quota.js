#!/usr/bin/env node
// @test-scope: local
'use strict';
/** 第155条 v17 R1 行为测试：阅卷配额/H4 均衡收费池/N12-2 K=3 批次、aux、收费池（零模型） */
const H = require('./helpers/test155_v17');
const V = require('../lib/examV17');
const S = H.makeSuite('test_155_v15_grader_quota');

const limits = V.loadExamLimits();
// 第156条：日常收费溢出唯一 WorkBuddy；旧 8/8、10/10、6/5/5、7/7/6 只作历史负向
let p = V.allocatePaidPool(16, ['WorkBuddy']);
S.ok(p.WorkBuddy === 16 && p.total === 16, '第156条：16 份收费溢出全给 WorkBuddy（16/16）');
p = V.allocatePaidPool(20, ['WorkBuddy']);
S.ok(p.WorkBuddy === 20 && p.total === 20, '第156条：20 份收费溢出全给 WorkBuddy（20/20）');
let oldModeErr = null; try { V.allocatePaidPool(16, ['WorkBuddy', 'Trae']); } catch (e) { oldModeErr = e.code; }
S.ok(oldModeErr === 'PAID_OVERFLOW_TEACHER_FORBIDDEN', '负向：Trae 进入日常收费溢出被 PAID_OVERFLOW_TEACHER_FORBIDDEN 拒收');
oldModeErr = null; try { V.allocatePaidPool(16, ['WorkBuddy', 'Trae'], 'sequential_fill'); } catch (e) { oldModeErr = e.code; }
S.ok(oldModeErr === 'PAID_OVERFLOW_TEACHER_FORBIDDEN', '负向：sequential_fill 旧口径被 PAID_OVERFLOW_TEACHER_FORBIDDEN 拒收');
S.ok(JSON.stringify(limits.paidOverflowBaselines.normal16) === JSON.stringify({ WorkBuddy: 16, total: 16 })
  && JSON.stringify(limits.paidOverflowBaselines.heaviest20) === JSON.stringify({ WorkBuddy: 20, total: 20 }), 'config paidOverflowBaselines 与第156条 WB-only 一致');
S.ok(limits.paidOverflowBaselines.dshExplicitEnabled === undefined, '负向：dshExplicitEnabled 旧收费池配置已退役');
let dshErr = null; try { V.allocatePaidPool(16, ['WorkBuddy', 'Trae', 'dsh']); } catch (e) { dshErr = e.code; }
S.ok(dshErr === 'PAID_OVERFLOW_TEACHER_FORBIDDEN', '负向：dsh 进入日常收费溢出被 PAID_OVERFLOW_TEACHER_FORBIDDEN 拒收（旧 6/5/5、7/7/6 不再有效）');

let plan = V.planPrimaryReview(16);
S.ok(plan.doubao === 16 && plan.paidTotal === 0, 'normal16 全部走豆包余量，不付费');
plan = V.planPrimaryReview(22);
S.ok(plan.doubao === 21 && plan.paidTotal === 1 && plan.paid.WorkBuddy === 1, 'normal22 豆包余量21用尽后溢出 1 份收费池');
plan = V.planPrimaryReview(37);
S.ok(plan.doubao === 21 && plan.paid.WorkBuddy === 16 && plan.paid.total === 16 && plan.paidTotal === 16 && plan.teachers.join(',') === 'WorkBuddy' && plan.dshEnabled === false, 'normal37 主审规划：豆包21 + WB16 total16，dsh 不日常启用');
plan = V.planPrimaryReview(41);
S.ok(plan.doubao === 21 && plan.paid.WorkBuddy === 20 && plan.paid.total === 20 && plan.paidTotal === 20 && plan.paid.Trae === undefined, 'normal41 主审规划：豆包21 + WB20 total20，Trae 不接日常溢出');
let dshOptErr = null; try { V.planPrimaryReview(37, { dshDailyOverflowEnabled: true }); } catch (e) { dshOptErr = e.code; }
S.ok(dshOptErr === 'PAID_OVERFLOW_TEACHER_FORBIDDEN', '负向：dshDailyOverflowEnabled=true 被 PAID_OVERFLOW_TEACHER_FORBIDDEN 拒收');
let seqOptErr = null; try { V.planPrimaryReview(37, { mode: 'sequential_fill' }); } catch (e) { seqOptErr = e.code; }
S.ok(seqOptErr === 'PAID_OVERFLOW_TEACHER_FORBIDDEN', '负向：mode=sequential_fill 旧口径被 PAID_OVERFLOW_TEACHER_FORBIDDEN 拒收，不作为默认');
S.ok(limits.graders.doubao.dailyQuota === 50 && limits.graders.WorkBuddy.dailyQuota === 20 && limits.graders.Trae.dailyQuota === 20 && limits.graders.dsh.dailyQuota === 20 && limits.graderDailyQuota === 110, '阅卷配额：豆包50、WB/Trae/dsh各20，总日容量110');
S.ok(limits.graders.teachersDefault.join(',') === 'WorkBuddy' && limits.graders.dailyOverflowTeachers.join(',') === 'WorkBuddy' && limits.graders.WorkBuddy.dailyOverflowEnabled === true && limits.graders.Trae.dailyOverflowEnabled === false && limits.graders.dsh.dailyOverflowEnabled === false, 'grader 溢出唯一 WB；Trae/dsh dailyOverflowEnabled=false');
S.ok(limits.paidPoolMode === 'single_workbuddy' && limits.maxPaidPerDay === 20 && limits.overflow.allowOverflow === false, 'config paidPoolMode=single_workbuddy/20，overflow.allowOverflow 仍 false 非收费溢出开关');
const exLim = H.readJSON('exam/limits.json').value;
S.ok(exLim.costPolicy.paidPoolMode === 'single_workbuddy' && exLim.costPolicy.dailyOverflowTeachers.join(',') === 'WorkBuddy' && exLim.costPolicy.maxPaidPerDay === 20, 'exam/limits costPolicy 镜像 single_workbuddy/WorkBuddy/20');

// K=3 紧急档（生产默认仍 K=4）
const k4 = V.deriveKProfile(4);
S.ok(k4.K === 4 && k4.productionDefault === true && k4.emergencyOnly === false && k4.lanes.length === 4, 'K=4 为生产默认 4 平台车道');
const k4cfg = limits.lanes.map((l) => ({ laneId: l.laneId, platformKey: l.platformKey, assignedSymbols: l.assignedSymbols, quota: l.quota, maxConcurrent: l.maxConcurrent }));
S.ok(JSON.stringify(k4cfg) === JSON.stringify(k4.lanes.map((l) => ({ laneId: l.laneId, platformKey: l.platformKey, assignedSymbols: l.assignedSymbols, quota: l.quota, maxConcurrent: l.maxConcurrent }))), 'config lanes 与 deriveKProfile(4) 一致（4 平台）');
const k3 = V.deriveKProfile(3);
S.ok(k3.K === 3 && k3.T === 3 && k3.emergencyOnly === true && k3.productionDefault === false && k3.lanes.length === 3, 'K=3 为紧急档非生产默认');
S.ok(k3.lanes.every((l) => l.quota === 34) && k3.lanes.reduce((a, l) => a + l.quota, 0) === 102, 'K=3 quota 34/34/34 Σ102');
S.ok(k3.stockLoads['deepseek-A'] === 27 && k3.stockLoads['qwen-B'] === 18 && k3.stockLoads['chatgpt-D'] === 21, 'K=3 常规负载 27/18/21');
S.ok(k3.auxLane === 'chatgpt-D' && k3.auxLoads['chatgpt-D'] === 4 && k3.auxLoads['deepseek-A'] === 0 && k3.auxLoads['qwen-B'] === 0, 'K=3 aux 层仅 chatgpt-D +4，两层 27/18/21 与 21+4=25');
S.ok(k3.maxQuarterlyPapersPerDay === 3 && k3.maxQuarterlyPapersPerWindowPerDay === 1, 'K=3 季度卷每交易日≤3 且每窗每日≤1');
const k3cfg = limits.k3;
S.ok(k3cfg.K === 3 && JSON.stringify(k3cfg.stockLoads) === JSON.stringify(k3.stockLoads) && JSON.stringify(k3cfg.auxLoads) === JSON.stringify(k3.auxLoads), 'config.k3 负载表与函数派生一致');
const b = V.computeBaselines();
S.ok(b.k3.normal37.batches === 8 && b.k3.normal37.e2e === 935 && b.k3.normal37.rawMinutes === 935 && b.k3.normal37.terminalState === '未交卷', '第156条：K=3 normal37 raw935/批次8，抢占后终态未交卷（两码）');
S.ok(b.normal36.batches === 8 && b.normal37.batches === 8 && b.normal36.e2e === 785 && b.normal37.e2e === 785 && b.normal41.e2e === 935, 'K=4 normal36/37/41 raw 785/785/935（S_cap=6/overhead=5）');
S.ok(b.k3.heaviest.aiPapers === 69 && b.k3.heaviest.tasks === 72 && b.k3.heaviest.normal40.e2e === 1085 && b.k3.heaviest.normal40.terminalState === '未交卷', 'K=3 最重日 69 卷/72 任务、normal40 raw1085 终态未交卷');

S.finish();