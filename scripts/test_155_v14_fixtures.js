#!/usr/bin/env node
// @test-scope: local
'use strict';
/** 第155条 R4 回归夹具（原 v14 容量/配额）：按 v17 7只/4平台/K口径更新并保留旧边界回归 */
const H = require('./helpers/test155_v17');
const V = require('../lib/examV17');
const S = H.makeSuite('test_155_v14_fixtures');

const b = V.computeBaselines();
S.ok(b.priority29.e2e === 726 && b.normal37.e2e === 666 && b.normal41.e2e === 696 && b.day66.e2e === 1392 && b.day70.e2e === 1422, 'v17 更新夹具：K=4 默认容量优先/普通日 e2e 基线');
S.ok(b.k3.priority29.e2e === 846 && b.k3.normal37.e2e === 816 && b.k3.heaviest.aiPapers === 69 && b.k3.heaviest.tasks === 72, 'v17 更新夹具：K=3 紧急档容量/heaviest 69卷72任务');
const plan37 = V.planPrimaryReview(37);
S.ok(plan37.doubao === 21 && plan37.paid.WorkBuddy === 8 && plan37.paid.Trae === 8 && plan37.paidTotal === 16, 'v17 更新夹具：normal37 主审 21 豆包 + 16 收费均衡 8/8');
const plan41 = V.planPrimaryReview(41);
S.ok(plan41.doubao === 21 && plan41.paid.WorkBuddy === 10 && plan41.paid.Trae === 10 && plan41.paidTotal === 20, 'v17 更新夹具：normal41 主审 21 豆包 + 20 收费均衡 10/10');
const oldSeq = V.planPrimaryReview(37, { mode: 'sequential_fill' });
S.ok(oldSeq.paid.WorkBuddy === 16 && oldSeq.paid.Trae === 0, '回归：旧 v14 sequential_fill 全给 WorkBuddy 口径被显式区分而非默认');
const panel = V.selectPanelMembers({ primaryGraderId: 'WorkBuddy', needAdditional: 3, quotas: { WorkBuddy: 20, Trae: 20, dsh: 20, 豆包: 50 }, panelEnabled: { WorkBuddy: true, Trae: true, dsh: true, 豆包: true } });
S.ok(panel.open === true && JSON.stringify(panel.members) === JSON.stringify(['Trae', 'dsh', '豆包']) && panel.panelTimeBoundMinutes === 720, 'v17 更新夹具：会审顺序 Trae→dsh→豆包 与 720 分钟上界');
S.ok(V.tallyPanel([{ decision: 'pass' }, { decision: 'pass' }, { decision: 'reject' }]).decision === 'pass' && V.tallyPanel([{ decision: 'pass' }, { decision: 'reject' }, { decision: 'reject' }]).decision === 'reject', '回归：3票会审 2:1 pass / 1:2 reject');
const zero = V.selectPanelMembers({ primaryGraderId: 'WorkBuddy', needAdditional: 3, quotas: { WorkBuddy: 20, Trae: 20, dsh: 20, 豆包: 50 }, panelEnabled: { WorkBuddy: true, Trae: true, dsh: true, 豆包: true }, usedQuotas: { 豆包: 50 } });
S.ok(zero.open === false && zero.code === 'PANEL_INSUFFICIENT_QUOTA', '回归：旧 v14 豆包余量0仍凑3会审的夹具被 PANEL_INSUFFICIENT_QUOTA 拒收');

S.finish();