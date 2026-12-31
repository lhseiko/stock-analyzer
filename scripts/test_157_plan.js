'use strict';
const T = require('./test_157_helpers');
const P = require('../lib/examRunnerPlan');
const V = require('../lib/examV17');

T.test('plan', async () => {
  const n = P.planDay({ operatingDate: '2026-12-31', profile: 'normal' });
  T.eq(n.counts.total, 69, 'normal total');
  T.eq(n.counts.ai, 66, 'normal ai');
  T.eq(n.counts.feed, 3, 'normal feed');
  T.eq(n.counts.priority, 29, 'priority');
  T.eq(n.counts.normalAi, 37, 'normal ai 37');
  const h = P.planDay({ operatingDate: '2026-12-31', profile: 'heaviest' });
  T.eq(h.counts.total, 73); T.eq(h.counts.ai, 70);
  for (const plan of [n, h]) {
    T.ok(!plan.tasks.some((t) => /000902|002212|000555|000837/.test(t.examId + '|' + (t.targetSlug || ''))), 'excluded symbols absent');
    const m036 = plan.tasks.filter((t) => t.moduleId === 'M036');
    T.eq(m036.length, 7, 'M036 one paper per symbol');
    T.ok(m036.every((t) => t.examId.endsWith('-1555') && t.reuseSlots.includes('18:45')), 'M036 main 1555 reuse 1845');
    T.eq(new Set(m036.map((t) => t.targetSlug)).size, 7, '7 symbols');
  }
  T.ok(n.tasks.every((t) => V.MODULE_IDS_24.includes(t.moduleId)), 'all modules in 24 registry');
  T.ok(n.feedTasks.every((t) => ['M014', 'M016'].includes(t.moduleId)), 'feed tasks M014/M016');
  const m104 = n.tasks.filter((t) => t.moduleId === 'M104');
  T.eq(m104.length, 1, 'M104 all market once');
  let e = null; try { P.planDay({ operatingDate: '2027-01-01' }); } catch (err) { e = err; }
  T.ok(e && e.code === 'NON_TRADING_DAY', 'holiday rejected');
});
