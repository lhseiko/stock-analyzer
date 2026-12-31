#!/usr/bin/env node
// @test-scope: local
'use strict';
/** 第155条 v17 R1 行为测试：容量基线 N12-1..N12-6 / 运营日边界 / 09:20 三态 / 24:00 软目标（零模型） */
const H = require('./helpers/test155_v17');
const V = require('../lib/examV17');
const S = H.makeSuite('test_155_v15_capacity_preopen');

const b = V.computeBaselines();
const eq = (a, e, msg) => S.ok(JSON.stringify(a) === JSON.stringify(e), msg);

// N12-1 默认 K=4 容量基线（第156条：S_cap=6/overhead=5，priority29 raw725，normal36/37/41 被抢占后 D+2）
S.ok(b.priority29.e2e === 725 && b.priority29.end1530.time === '03:35' && b.priority29.end1555.time === '04:00', 'priority29 e2e=725，15:30→次日03:35、15:55→次日04:00');
S.ok(b.normal37.e2e === 785 && b.normal37.rawMinutes === 785 && b.normal37.final1530.time === '04:45' && b.normal37.final1530.dayOffset === 2 && b.normal37.final1555.time === '05:10' && b.normal37.terminalState === '已回填', 'normal37 raw785：抢占后实际 D+2 04:45 / 05:10（已回填）');
S.ok(b.normal36.e2e === 785 && b.normal36.final1530.time === '04:45' && b.normal36.final1530.dayOffset === 2 && b.normal36.paid.WorkBuddy === 16, 'normal36 raw785：D+2 04:45，收费溢出 WB16');
S.ok(b.normal41.e2e === 935 && b.normal41.final1530.time === '07:15' && b.normal41.final1530.dayOffset === 2 && b.normal41.final1555.time === '07:40' && b.normal41.paid.WorkBuddy === 20, 'normal41 raw935：D+2 07:15 / 07:40，收费溢出 WB20');
S.ok(b.day66.e2e === 1510 && b.day66.rawMinutes === 1510 && b.day66.final1530.time === '04:45' && b.day66.terminalState === '已回填', 'day66 raw1510：最终 D+2 04:45（不写原始 16:40 冒充回填）');
S.ok(b.day70.e2e === 1660 && b.day70.rawMinutes === 1660 && b.day70.final1530.time === '07:15' && b.day70.final1555.time === '07:40', 'day70 raw1660：15:30→D+2 07:15、15:55→D+2 07:40');
S.ok(b.m036.e2e === 185 && b.m036.end1845.time === '21:50', 'M036 normal 7份 e2e=185，18:45→21:50');
S.ok(V.e2eMinutes({ maxW: 8, batches: 8, overhead: 5 }) === 725 && V.e2eMinutes({ maxW: 10, batches: 8, overhead: 5 }) === 785, 'e2eMinutes 公式可复算 725/785（S_cap=6/overhead=5）');
S.ok(V.addMinutesToTime('15:30', 725).time === '03:35' && V.addMinutesToTime('15:30', 725).dayOffset === 1, 'addMinutesToTime 跨日正确');

// 负向：旧的 155 dsh enabled/balanced 结构不再作为活跃基准
S.ok(b.dshEnabled === undefined, '负向：旧 dshEnabled 活跃基线已退役（仅保留历史负向读取 155-g4-r4）');

// N12-2 K=3 紧急档容量与负载（第156条 S_cap=6/overhead=5）
const k3 = b.k3;
S.ok(k3.S_cap === 6 && k3.overhead === 5 && k3.stockLoads['deepseek-A'] === 27 && k3.stockLoads['qwen-B'] === 18 && k3.stockLoads['chatgpt-D'] === 21, 'K=3 常规负载 27/18/21，S_cap=6/overhead=5');
S.ok(k3.auxLane === 'chatgpt-D' && k3.auxLoads === undefined && V.deriveKProfile(3).auxLoads['chatgpt-D'] === 4 && k3.dLoadWithAuxMax === 25, 'K=3 aux 两层负载 27/18/21，chatgpt-D 加 aux +4=25');
S.ok(k3.priority29.e2e === 845 && k3.priority29.end1530.time === '05:35' && k3.priority29.end1555.time === '06:00' && k3.priority29.end1845.time === '08:50', 'K=3 priority29 e2e=845→05:35/06:00/08:50');
S.ok(k3.normal37.e2e === 935 && k3.normal37.rawMinutes === 935 && k3.normal37.final1530.time === '11:15' && k3.normal37.final1530.dayOffset === 2, 'K=3 normal37 raw935，抢占后实际 D+2 11:15');
S.ok(k3.normal37.terminalState === '未交卷' && k3.normal37.submissionTime1530 === null && k3.normal37.reasonCodes.includes('CARRYOVER_EXPIRED') && k3.normal37.reasonCodes.includes('CAPACITY_EXCEEDED'), '负向：K=3 normal37 终态未交卷（两码），不得把 11:15 当交卷时间');
S.ok(k3.m036.e2e === 215 && k3.m036.end1845.time === '22:20', 'K=3 M036 e2e=215，18:45→22:20');
S.ok(k3.heaviest.aiPapers === 69 && k3.heaviest.tasks === 72, 'K=3 最重日 69 AI卷/72 任务');
S.ok(k3.heaviest.normal40.e2e === 1085 && k3.heaviest.normal40.rawMinutes === 1085 && k3.heaviest.normal40.raw192.time === '09:35' && k3.heaviest.normal40.final1530.time === '13:45' && k3.heaviest.normal40.final1530.dayOffset === 2,
  'K=3 最重日 normal40 raw1085：原始 09:35 保留，最终 D+2 13:45');
S.ok(k3.heaviest.normal40.terminalState === '未交卷' && k3.heaviest.normal40.submissionTime1530 === null && k3.heaviest.normal40.reasonCodes.includes('CARRYOVER_EXPIRED') && k3.heaviest.normal40.reasonCodes.includes('CAPACITY_EXCEEDED'),
  '负向：K=3 最重日 normal40 终态未交卷（两码），不得用 09:35/13:45 冒充实际交卷');

// 收费池分配（第156条）：日常收费溢出唯一 WorkBuddy，禁止 Trae/dsh
const wb16 = V.allocatePaidPool(16, ['WorkBuddy']);
const wb20 = V.allocatePaidPool(20, ['WorkBuddy']);
eq(wb16, { WorkBuddy: 16, total: 16 }, '16 份收费溢出全给 WorkBuddy');
eq(wb20, { WorkBuddy: 20, total: 20 }, '20 份收费溢出全给 WorkBuddy');
let forbid = null; try { V.allocatePaidPool(16, ['WorkBuddy', 'Trae']); } catch (e) { forbid = e.code; }
S.ok(forbid === 'PAID_OVERFLOW_TEACHER_FORBIDDEN', '负向：日常收费溢出含 Trae 被 PAID_OVERFLOW_TEACHER_FORBIDDEN 拒收');
let forbidDsh = null; try { V.allocatePaidPool(16, ['dsh']); } catch (e) { forbidDsh = e.code; }
S.ok(forbidDsh === 'PAID_OVERFLOW_TEACHER_FORBIDDEN', '负向：日常收费溢出含 dsh 被 PAID_OVERFLOW_TEACHER_FORBIDDEN 拒收');
let forbidMode = null; try { V.allocatePaidPool(16, ['WorkBuddy'], 'sequential_fill'); } catch (e) { forbidMode = e.code; }
S.ok(forbidMode === 'PAID_OVERFLOW_TEACHER_FORBIDDEN', '负向：mode=sequential_fill 旧口径被 PAID_OVERFLOW_TEACHER_FORBIDDEN 拒收');
const plan37 = V.planPrimaryReview(37);
S.ok(plan37.doubao === 21 && plan37.paid.WorkBuddy === 16 && plan37.paid.total === 16 && plan37.paid.Trae === undefined && plan37.teachers.join(',') === 'WorkBuddy', 'planPrimaryReview normal37：豆包21 + 收费 WB16 total16');
const plan41 = V.planPrimaryReview(41);
S.ok(plan41.doubao === 21 && plan41.paid.WorkBuddy === 20 && plan41.paid.total === 20 && plan41.teachers.join(',') === 'WorkBuddy', 'planPrimaryReview normal41：豆包21 + 收费 WB20 total20');
const plan45 = V.planPrimaryReview(45);
S.ok(plan45.paid.WorkBuddy === 20 && plan45.paid.total === 20 && plan45.requestedPaid === 24 && plan45.carryOver.count === 4 && plan45.carryOver.state === '待续跑' && plan45.carryOver.codes.includes('PAID_OVERFLOW_EXHAUSTED') && plan45.carryOver.codes.includes('CAPACITY_EXCEEDED'), '负向：WB 20 满后 normal 待续跑两码，不转 Trae/dsh/本地');

// 运营日边界：08:30 归属 / priority 09:00 / normal 待续跑 / 续跑过期
S.ok(V.operatingDateOfSlot('08:30', '2026-12-30') === '2026-12-29' && V.operatingDateOfSlot('09:35', '2026-12-30') === '2026-12-30', '08:30 时段归属前一自然日，09:35 归当日');
let tasks = V.applyOperatingDayBoundary([
  { examId: 'P1', priorityClass: 'priority', state: '作答中', attempts: [{ attemptId: 'a1' }], copyText: '原答卷' },
  { examId: 'N1', priorityClass: 'normal', state: '作答中' },
  { examId: 'DONE', priorityClass: 'priority', state: '已回填' },
], { operatingDate: '2026-12-30' });
S.ok(tasks[0].state === '未交卷' && tasks[0].reason === 'OPERATING_DAY_CUTOFF' && tasks[0].priorityHardMissed === true && tasks[0].attempts[0].readonly === true, 'priority 到 09:00 未完成→未交卷/OPERATING_DAY_CUTOFF，旧答卷只读保留');
S.ok(tasks[1].state === '待续跑' && tasks[1].carriedOver === true && tasks[1].carryOverDays === 1, 'normal 到边界→待续跑 carryOverDays=1');
S.ok(tasks[2].state === '已回填' && tasks[2]._boundary === 'terminal_untouched', '终态已回填不被边界改写');
let t2 = V.applyOperatingDayBoundary([{ examId: 'N1', priorityClass: 'normal', state: '待续跑', carriedOver: true, carryOverDays: 1 }], { operatingDate: '2026-12-30' });
S.ok(t2[0].state === '未交卷' && t2[0].reason === 'CARRYOVER_EXPIRED', '待续跑次日续跑过期→未交卷/CARRYOVER_EXPIRED');
let tc = V.applyOperatingDayBoundary([{ examId: 'P2', priorityClass: 'priority', state: '校验中', capacityExceeded: true }], { operatingDate: '2026-12-30' });
S.ok(tc[0].state === '未交卷' && tc[0].reason === 'CAPACITY_EXCEEDED', '容量超限未完成→未交卷/CAPACITY_EXCEEDED');

// 09:20 三态
let pre = V.evaluatePreopenBackfill([{ examId: 'N1', priorityClass: 'normal', state: '待续跑', operatingDate: '2026-12-30' }], { now: '2026-12-30T09:19:59+08:00', targetDate: '2026-12-30' });
S.ok(pre.evaluated === false && pre.preopenBackfillMissed === null && pre.normalNotBackfilledAt0920.length === 0, '09:20 前绝不判定 preopenBackfillMissed');
pre = V.evaluatePreopenBackfill([
  { examId: 'P1', moduleId: 'M010', priorityClass: 'priority', state: '未交卷', operatingDate: '2026-12-30' },
  { examId: 'N1', moduleId: 'M006', priorityClass: 'normal', state: '待续跑', operatingDate: '2026-12-30' },
  { examId: 'Q1', moduleId: 'M038', priorityClass: 'normal', frequency: 'quarterly', state: '待续跑', operatingDate: '2026-12-30' },
  { examId: 'M112X', moduleId: 'M112', priorityClass: 'normal', state: '待续跑', operatingDate: '2026-12-30' },
  { examId: 'M097X', moduleId: 'M097', priorityClass: 'normal', state: '待续跑', operatingDate: '2026-12-30' },
  { examId: 'DONE1', moduleId: 'M004', priorityClass: 'normal', state: '已回填', operatingDate: '2026-12-30' },
], { now: '2026-12-30T09:20:00+08:00', targetDate: '2026-12-30' });
S.ok(pre.evaluated === true && pre.preopenBackfillMissed === true && pre.preopenBackfillSummary.denominator === 2, '09:20 后判定：quarterly/M112/M097 排除、priority 未交卷不进分母（分母仅 N1/DONE1=2）');
S.ok(JSON.stringify(pre.normalNotBackfilledAt0920) === JSON.stringify(['N1']) && !pre.normalNotBackfilledAt0920.includes('P1'), 'normal 未回填登记 N1；priority 已未交卷不进 normalNotBackfilledAt0920');
let allOk = V.evaluatePreopenBackfill([{ examId: 'D1', moduleId: 'M004', priorityClass: 'normal', state: '已回填', operatingDate: '2026-12-30' }], { now: '2026-12-30T09:21:00+08:00', targetDate: '2026-12-30' });
S.ok(allOk.evaluated === true && allOk.preopenBackfillMissed === false, '全部回填→preopenBackfillMissed=false');
let none = V.evaluatePreopenBackfill([], { now: '2026-12-30T09:21:00+08:00', targetDate: '2026-12-30' });
S.ok(none.evaluated === true && none.preopenBackfillMissed === 'n/a', '无任务→preopenBackfillMissed=n/a');

// 24:00 软目标：只记 missed 不改状态
const soft = V.softTargetStatus([{ examId: 'P1', priorityClass: 'priority', state: '未交卷' }, { examId: 'P2', priorityClass: 'priority', state: '校验中' }]);
S.ok(soft.prioritySoftTargetMissed === true && JSON.stringify(soft.pendingPriority) === JSON.stringify(['P2']), 'priority 未终结记 prioritySoftTargetMissed，终态未交卷不算软目标');
const softNo = V.softTargetStatus([{ examId: 'P1', priorityClass: 'priority', state: '已回填' }]);
S.ok(softNo.prioritySoftTargetMissed === false, 'priority 已回填不记软目标 missed');

S.finish();