#!/usr/bin/env node
// @test-scope: local
'use strict';
/** 第155条 v17 R1 行为测试：会审票源顺序/3票4票阈值/24票720分钟上界/dsh与豆包配额（零模型） */
const H = require('./helpers/test155_v17');
const V = require('../lib/examV17');
const S = H.makeSuite('test_155_v15_panel_review');

const vote = (graderId, decision) => ({ graderId, decision });
S.ok(V.PANEL_ORDER_TEXT === 'WorkBuddy→Trae→dsh→豆包', '会审固定顺序 WorkBuddy→Trae→dsh→豆包');
let t = V.tallyPanel([vote('a', 'pass'), vote('b', 'pass'), vote('c', 'reject')]);
S.ok(t.decision === 'pass' && t.reviewPass === true, '3票 2 pass 1 reject → pass');
t = V.tallyPanel([vote('a', 'pass'), vote('b', 'reject'), vote('c', 'reject')]);
S.ok(t.decision === 'reject' && t.reviewPass === false, '3票 1 pass 2 reject → reject');
t = V.tallyPanel([vote('a', 'pass'), vote('b', 'pass'), vote('c', 'reject'), vote('d', 'reject')]);
S.ok(t.decision === 'disputed' && t.reviewPass === false, '负向：4票 2 pass 2 reject → disputed（未过 3 票）');
t = V.tallyPanel([vote('a', 'pass'), vote('b', 'reject'), vote('c', 'reject'), vote('d', 'reject')]);
S.ok(t.decision === 'reject' && t.reviewPass === false, '4票 1 pass 3 reject → reject');
t = V.tallyPanel([vote('a', 'pass'), vote('b', 'pass'), vote('c', 'pass'), vote('d', 'reject')]);
S.ok(t.decision === 'pass' && t.reviewPass === true, '4票 3 pass 1 reject → pass');
t = V.tallyPanel([vote('a', 'pass'), vote('b', 'pass')]);
S.ok(t.decision === 'disputed', '负向：少于 3 票 → disputed');

S.ok(V.validatePanelVotes([vote('WorkBuddy', 'pass'), vote('Trae', 'reject'), vote('dsh', 'pass')]).ok === true, '合法会审票源校验通过');
S.ok(V.validatePanelVotes([vote('WorkBuddy', 'pass'), vote('WorkBuddy', 'pass')]).code === 'PANEL_DUPLICATE_VOTE', '负向：同一阅卷人重复投票被 PANEL_DUPLICATE_VOTE 拒收');
S.ok(V.validatePanelVotes([vote('DeepSeek', 'pass')]).code === 'PANEL_UNREGISTERED_GRADER', '负向：外部考生 DeepSeek 任阅卷被 PANEL_UNREGISTERED_GRADER 拒收');
S.ok(V.validatePanelVotes([{ graderId: 'Trae', candidate: true }]).code === 'PANEL_INVALID_GRADER', '负向：candidate 标记票被 PANEL_INVALID_GRADER 拒收');

const limits = V.loadExamLimits();
const graders = limits.graders;
S.ok(graders.dsh.enabled === false, '默认 config dsh.enabled=false');
S.ok(graders.dsh.panelEnabled === true && graders.dsh.substituteEnabled === true, 'dsh panelEnabled/substituteEnabled=true（enabled=false 不等于不可会审/替补）');
const quotas = { WorkBuddy: graders.WorkBuddy.quota, Trae: graders.Trae.quota, dsh: graders.dsh.quota, 豆包: graders.doubao.quota };
const panelEnabled = { WorkBuddy: graders.WorkBuddy.panelEnabled, Trae: graders.Trae.panelEnabled, dsh: graders.dsh.panelEnabled, 豆包: graders.doubao.panelEnabled };

let p = V.selectPanelMembers({ primaryGraderId: 'WorkBuddy', needAdditional: 3, quotas, panelEnabled, extraVotesUsedToday: 0 });
S.ok(p.open === true && JSON.stringify(p.members) === JSON.stringify(['Trae', 'dsh', '豆包']) && p.panelTimeBoundMinutes === 720, '主审 WorkBuddy 时按序延请 Trae→dsh→豆包，上界 720 分钟');
p = V.selectPanelMembers({ primaryGraderId: 'dsh', needAdditional: 3, quotas, panelEnabled, extraVotesUsedToday: 0 });
S.ok(p.open === true && JSON.stringify(p.members) === JSON.stringify(['WorkBuddy', 'Trae', '豆包']) && !p.members.includes('dsh'), 'dsh 任主审时仍按新顺序延请 WorkBuddy→Trae→豆包（不沿用旧顺序）');
p = V.selectPanelMembers({ primaryGraderId: 'WorkBuddy', needAdditional: 3, quotas, panelEnabled, extraVotesUsedToday: 0, usedQuotas: { 豆包: 50 } });
S.ok(p.open === false && p.code === 'PANEL_INSUFFICIENT_QUOTA' && !p.members.includes('豆包'), '负向：豆包剩余配额 0 时不可作第 4 票源');
p = V.selectPanelMembers({ primaryGraderId: 'Trae', needAdditional: 2, quotas, panelEnabled, extraVotesUsedToday: 0 });
S.ok(p.open === true && JSON.stringify(p.members) === JSON.stringify(['WorkBuddy', 'dsh']) && graders.dsh.enabled === false, 'dsh enabled=false 仍按 panelEnabled 作为会审成员/替补（Trae 主审时延请 WorkBuddy→dsh）');
p = V.selectPanelMembers({ primaryGraderId: 'WorkBuddy', needAdditional: 3, quotas, panelEnabled, extraVotesUsedToday: 21 });
S.ok(p.open === true && 21 + 3 === 24, '会审额外票日上界 24：已用21+3=24 允许');
p = V.selectPanelMembers({ primaryGraderId: 'WorkBuddy', needAdditional: 3, quotas, panelEnabled, extraVotesUsedToday: 22 });
S.ok(p.open === false && p.code === 'PANEL_EXTRA_VOTE_LIMIT', '负向：已用22+3=25 超 24 被 PANEL_EXTRA_VOTE_LIMIT 拒收');
S.ok(V.panelTimeUpperBoundMinutes(24, 2) === 720 && V.panelTimeUpperBoundMinutes(24, 4) === 360 && V.panelTimeUpperBoundMinutes(24, 2) <= 720, '24 票并发2上界720分钟、并发4上界360分钟（不采用 21:21 式未覆盖上限）');

S.ok(quotas.dsh === 20 && quotas.dsh >= 4, 'dsh 日配额 20 可承接会审 4 票');
const worst90 = 66 + 24, worst94 = 70 + 24;
S.ok(worst90 <= limits.graderDailyQuota && worst94 <= limits.graderDailyQuota && worst90 === 90 && worst94 === 94, '最重两档含会审 24 额外票：66+24=90、70+24=94，均 ≤110 阅卷日容量');

// 第156条 A4/B3：WB 20/日共享池、扣减优先级、耗尽顺延与唯一错码
S.ok(graders.WorkBuddy.sharedQuotaPool === true && limits.dailyOverflowTeachers.join(',') === 'WorkBuddy' && limits.maxPaidPerDay === 20, 'WB 20/日日常溢出/替补/panel 共用同一池');
let p2 = V.selectPanelMembers({ primaryGraderId: 'WorkBuddy', needAdditional: 3, quotas, panelEnabled, extraVotesUsedToday: 0, usedQuotas: { WorkBuddy: 20 } });
S.ok(p2.open === true && JSON.stringify(p2.members) === JSON.stringify(['Trae', 'dsh', '豆包']), 'WB 余量 0 时会审顺延 Trae→dsh→豆包（WB 主审不再占额外票；其余场次跳过 WB）');
p2 = V.selectPanelMembers({ primaryGraderId: 'Trae', needAdditional: 3, quotas, panelEnabled, extraVotesUsedToday: 0, usedQuotas: { WorkBuddy: 20, dsh: 20, 豆包: 50 } });
S.ok(p2.open === false && p2.code === 'PANEL_INSUFFICIENT_QUOTA' && p2.terminal === 'disputed', '负向：会审缺票 open=false/disputed，唯一错误码 PANEL_INSUFFICIENT_QUOTA');
S.ok(V.ERROR_CODES.PANEL_QUOTA_EXHAUSTED === undefined && V.ERROR_CODES.PANEL_INSUFFICIENT_QUOTA === 'PANEL_INSUFFICIENT_QUOTA', 'PANEL_QUOTA_EXHAUSTED 已退役，不可作第二码');
const sq1 = V.planSharedQuota([
  { id: 'normal', category: 'normal_overflow', count: 16 },
  { id: 'priority', category: 'priority_hard', count: 4 },
], { dailyQuota: 20 });
S.ok(sq1.used === 20 && sq1.remaining === 0 && sq1.allocations.find((x) => x.id === 'priority').granted === 4 && sq1.allocations.find((x) => x.id === 'normal').granted === 16 && sq1.rejected.length === 0, '共享配额：priority 硬截止先于 normal 日常溢出（4+16=20）');
const sq2 = V.planSharedQuota([
  { id: 'priority', category: 'priority_hard', count: 20 },
  { id: 'normal', category: 'normal_overflow', count: 5 },
], { dailyQuota: 20 });
const sq2n = sq2.rejected.find((x) => x.id === 'normal');
S.ok(sq2.used === 20 && sq2n && sq2n.codes.includes('PAID_OVERFLOW_EXHAUSTED') && sq2n.codes.includes('CAPACITY_EXCEEDED') && sq2.allocations.every((x) => x.id !== 'Trae' && x.id !== 'dsh'), '负向：20 满后 normal 拒收两码，不转 Trae/dsh');
const sq3 = V.planSharedQuota([
  { id: 'normal', category: 'normal_overflow', count: 20 },
  { id: 'panel', category: 'panel', count: 1 },
], { dailyQuota: 20 });
const sq3p = sq3.rejected.find((x) => x.id === 'panel');
S.ok(sq3.used === 20 && sq3p && sq3p.codes.length === 1 && sq3p.codes[0] === 'PANEL_INSUFFICIENT_QUOTA', '负向：WB 20 用尽后 panel 额外票拒收唯一码 PANEL_INSUFFICIENT_QUOTA');
S.ok(graders.Trae.enabled === false && graders.Trae.dailyOverflowEnabled === false && graders.Trae.panelEnabled === true && graders.Trae.substituteEnabled === true && graders.dsh.enabled === false && graders.dsh.dailyOverflowEnabled === false, 'Trae/dsh 不接日常溢出（enabled/dailyOverflowEnabled=false），但 panelEnabled/substituteEnabled=true 仍可选入会审/替补');

S.finish();