'use strict';
const T = require('./test_157_helpers');
const fs = require('fs');
const path = require('path');
const dir = T.tmp('feedworker');
process.env.SA_EXAM_FEED_DIR = dir;
const F = require('../lib/feedIngest');
const EP = require('../lib/examPlatforms');

T.test('feed_worker', async () => {
  try {
    T.ok(EP.isKnownTaker('glm') && EP.isKnownTaker('chatgpt'), 'known platforms');
    const examId = 'M037-601318-20261231-1530';
    T.eq(F.feedIdFor(examId, 'deepseek'), examId);
    T.eq(F.feedIdFor(examId, 'qwen'), examId + '-qwen');
    T.eq(F.feedIdFor(examId, 'glm'), examId + '-glm');
    T.eq(F.feedIdFor(examId, 'chatgpt'), examId + '-chatgpt');
    const paper = { examId, module: 'M037', targetSlug: '601318', paperId: 'P-1', paperSha256: 'b'.repeat(64) };
    const mk = (platform, fields) => ({
      channel: 'exam', examId, takerPlatform: platform, paper, collectDate: '2026-12-31', validUntil: '2027-01-01 09:15:00',
      review: { reviewPass: true, decision: 'pass' }, ingest: { ok: true, level: 'pass', examId, normalized: fields, sources: [], ttl: { kind: 'market', validUntil: '2027-01-01 09:15:00' } },
    });
    for (const p of ['glm', 'chatgpt']) {
      const r = F.ingestExamFeed(mk(p, { valuationConclusion: 'good-' + p, assumptions: ['a'], sources: [] }));
      T.ok(r.ok !== false && r.feedId === examId + (p === 'glm' ? '-glm' : '-chatgpt'), 'write ' + p);
      T.ok(fs.existsSync(path.join(dir, 'M037', r.feedId + '.json')), 'file ' + p);
      const again = F.ingestExamFeed(mk(p, { valuationConclusion: 'good-' + p, assumptions: ['a'], sources: [] }));
      T.ok(again.noop === true, 'same content noop ' + p);
      let e = null;
      try { F.ingestExamFeed(mk(p, { valuationConclusion: 'changed', assumptions: ['a'], sources: [] })); } catch (err) { e = err; }
      T.ok(e && e.code === 'FEED_CONFLICT', 'conflict ' + p);
    }
    // M046/M052 归并到 M039 落盘
    let e2 = null;
    try {
      const r = F.ingestExamFeed({
        channel: 'exam', examId: 'M046-601318-2026Q4-20261231', takerPlatform: 'glm', paper: { examId: 'M046-601318-2026Q4-20261231', module: 'M046', targetSlug: '601318', paperId: 'P-2', paperSha256: 'c'.repeat(64) },
        collectDate: '2026-12-31', validUntil: '2027-01-01 09:15:00', ingest: { ok: true, level: 'pass', examId: 'M046-601318-2026Q4-20261231', normalized: { a: 1 }, sources: [] },
      });
      T.ok(r.file && r.file.includes(path.sep + 'M039' + path.sep), 'resolve feed module M039');
    } catch (err) { e2 = err; }
    T.ok(!e2, 'M046 write failed: ' + (e2 && e2.message));
  } finally { T.rm(dir); }
});
