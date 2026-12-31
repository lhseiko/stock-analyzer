'use strict';
/**
 * 第 157 条：退役归档卷不再进入调度/不再被 runner 处理（只读历史证据）。
 * 仅本地临时目录，0 外呼/0 模型/0 计费。
 */
const T = require('./test_157_helpers');
const fs = require('fs');
const path = require('path');
const S = require('../lib/examRunnerScheduler');
const Pass = require('../lib/examRunnerPass');

T.test('retired_exam_skipped_by_scheduler_and_pass', async () => {
  const root = T.tmp('retired');
  try {
    const examId = 'M010-20261231-0935';
    const paper = {
      examId, moduleId: 'M010', state: '作答中', slot: '09:35', tradeDate: '2026-12-31',
    };
    const meta = {
      examId, moduleId: 'M010', operatingDate: '2026-12-31', slot: '09:35',
      validUntil: '2027-01-04 09:15:00', renderedRelPath: 'exam/run/papers/2026-12-31/' + examId + '.md',
    };
    const ops = {
      root,
      _listPapers: () => [paper],
      readPaperMeta: (id) => (id === examId ? meta : {}),
    };
    const cfg = { firstOperatingDate: '2026-12-31', scheduler: { onTimeGraceMs: 120000 }, runner: {} };
    const now = new Date('2026-12-31T04:45:00.000Z');

    // 退役前：旧卷仍出现在到期任务里
    let due = S.enumerateDueTasks({ root, now, config: cfg, ops, includePlan: false, operatingDate: '2026-12-31' });
    T.includes(due.map((x) => x.examId), examId, 'before retire should be due');

    const marker = S.retireExam(root, examId, { reason: 'OLD_PAPER_MISSING_MATERIALS_AND_INTERNAL_JARGON' });
    T.ok(fs.existsSync(marker), 'marker file should exist');
    T.ok(S.isRetired(root, examId) === true, 'isRetired should be true');
    const markerObj = JSON.parse(fs.readFileSync(marker, 'utf8'));
    T.eq(markerObj.retired, true);
    T.eq(markerObj.keepAs, 'read_only_history');

    // 退役后：调度枚举排除
    due = S.enumerateDueTasks({ root, now, config: cfg, ops, includePlan: false, operatingDate: '2026-12-31' });
    T.ok(!due.some((x) => x.examId === examId), 'retired exam should not be due');

    // 退役后：TTL 时间线也不为它触发本地 sweep
    const timeline = S.buildTimeline({
      root, now: new Date('2027-01-05T00:00:00.000Z'), config: cfg, ops,
      state: { boundaryClosedThrough: '2027-01-05', preopenEvaluatedThrough: '2027-01-05' },
    });
    T.ok(!timeline.timeline.some((e) => e.type === 'ttl'), 'retired exam should not create ttl event');

    // 退役后：即使显式传入任务，runner pass 也直接跳过，不构造 transport/不 fetch
    const res = await Pass.runCatchUpPass({
      root, now, config: cfg,
      configPath: path.join(root, 'config', 'exam-runner.json'),
      gate: {
        ok: true, mode: 'authorized', sendAllowed: true, fetchReplyAllowed: true, transportAllowed: true,
        startupCatchUp: { localPassEnabled: true, allowFirstRunLateStart: true, allowLiveDispatch: true, collectExistingReplies: true },
      },
      tasks: [{ examId, moduleId: 'M010', operatingDate: '2026-12-31', slot: '09:35', state: '作答中', meta, paper, hasPaper: true, source: 'paper_store' }],
      maxTasks: 5, maxMs: 5000,
    });
    T.eq(res.sent, 0);
    T.eq(res.backfilled, 0);
    T.eq(res.processed.length, 1);
    T.eq(res.processed[0].code, 'RETIRED_ARCHIVED');
    T.eq(res.processed[0].status, 'skipped');
    T.eq(res.ok, true);
  } finally {
    T.rm(root);
  }
});
