/**
 * scripts/exam_vertical_slice.js — 第 135 条 P0 最小垂直切片（601318 × M099 个股每日复盘 × 1 字段：结论）
 * 出卷 → 收卷存档(exam/raw) → examIngest 机器判分 → 模拟阅卷(写 exam/reviews/<module>/<examId>-<teacher>.md) → feedIngest 写文件 feed
 * → 任务表 → 展示读 feed(只读 readExamFeed) → 施工方凭验收报告调 setModuleState(partial→done_ext) → 徽标数据(data-origin=ext) → TTL 到期 reaper → 回落 partial。
 * 全程离线：不调用任何外部服务 / 模型；答案为 fixture 文本（标注非真实）。沙箱目录由调用方传入（默认 tmp/vertical-slice-135）。
 */
'use strict';
const fs = require('fs');
const path = require('path');

function runSlice(opts = {}) {
  const sandbox = path.resolve(opts.sandbox || path.join(__dirname, '..', 'tmp', 'vertical-slice-135'));
  const examDir = path.join(sandbox, 'exam'); const feedDir = path.join(sandbox, 'data', 'feed', 'exam'); const dataDir = path.join(sandbox, 'data', 'exam');
  fs.rmSync(sandbox, { recursive: true, force: true });
  for (const d of [examDir, feedDir, dataDir]) fs.mkdirSync(d, { recursive: true });
  const ROOT = path.join(__dirname, '..');
  // [第 137 条 P0.5 · H2] 垂直切片用冻结 P0 基线夹具，不读生产台账（生产 M099 可能已升 done_ext）
fs.copyFileSync(path.join(ROOT, 'exam', 'fixtures', 'modules-135-p0.json'), path.join(examDir, 'modules.json'));
  fs.cpSync(path.join(ROOT, 'exam', 'templates'), path.join(examDir, 'templates'), { recursive: true });
  process.env.SA_EXAM_DIR = examDir; process.env.SA_EXAM_FEED_DIR = feedDir; process.env.SA_EXAM_DATA_DIR = dataDir;
  for (const k of Object.keys(require.cache)) if (/[\\/]lib[\\/]/.test(k) || /[\\/]scripts[\\/]exam_make_paper\.js$/.test(k)) delete require.cache[k];
  const E = require('../lib/examIngest');
  const L = require('../lib/examLedger');
  const M = require('../lib/examMistakes');
  const F = require('../lib/feedIngest');
  const U = require('../lib/examUtil');
  const { makePaper, writePaper } = require('./exam_make_paper');
  const steps = []; const now = opts.now ? new Date(opts.now) : new Date('2026-12-25T16:00:00+08:00');
  const step = (name, data) => { steps.push({ name, ...data }); };

  // 1. 出卷（卷首三行由出卷器计算；隐私审计落 exam/audit）
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'exam', 'papers', 'specs', 'M099.json'), 'utf8'));
  const made = makePaper(spec); const w = writePaper(made);
  const paper = E.verifyPaper(fs.readFileSync(w.file, 'utf8'), { expectPath: w.file }).paper;
  L.setTaskStatus(paper.examId, '已出卷', { module: 'M099', targetSlug: '601318', paperSha256: paper.paperSha256 });
  step('出卷', { examId: paper.examId, file: w.file, validUntil: made.validUntil.validUntil });

  // 2. 收卷存档（考生原文原样落 exam/raw/<examId>-r<round>.md）
  const answer = {
    examId: paper.examId, module: 'M099', targetSlug: '601318', collectDate: '2026-12-25',
    platform: { id: 'deepseek', session: 'https://chat.deepseek.com/a/chat/s/fixture', round: 1 },
    fields: { conclusion: '【fixture】缩量整理，短线以观望为主；突破 29 元需量能配合。', points: ['量能温和', '板块联动偏弱', '均线走平'], risks: ['跌破 27.5 元转弱', '板块情绪回落'], changePct: 1.23 },
    sources: [{ field: 'changePct', url: 'https://quote.eastmoney.com/601318.html', date: '2026-12-25' }],
  };
  const rawFile = E.rawPath(paper.examId, 1); fs.mkdirSync(path.dirname(rawFile), { recursive: true }); fs.writeFileSync(rawFile, '```json\n' + JSON.stringify(answer, null, 2) + '\n```\n', 'utf8');
  L.setTaskStatus(paper.examId, '作答中', { staging: { raw: path.relative(examDir, rawFile) } });
  const ansFile = E.answerPath(paper); fs.mkdirSync(path.dirname(ansFile), { recursive: true }); fs.writeFileSync(ansFile, JSON.stringify(answer, null, 2) + '\n', 'utf8');
  step('收卷存档', { raw: path.relative(examDir, rawFile), answer: path.relative(examDir, ansFile) });

  // 3. examIngest 机器判分（只读）
  L.setTaskStatus(paper.examId, '校验中', {});
  const ingest = E.checkAnswer(fs.readFileSync(ansFile, 'utf8'), { paper, collectDate: '2026-12-25', now });
  if (!ingest.ok) { M.appendMistake({ examId: paper.examId, module: 'M099', field: '*', type: '格式错', reason: ingest.reasons.join(';'), platform: 'deepseek' }); L.setTaskStatus(paper.examId, '已拒收', { reason: ingest.reasons.join(';') }); }
  step('机器判分', { level: ingest.level, reasons: ingest.reasons, validUntil: ingest.ttl && ingest.ttl.validUntil });

  // 4. 模拟阅卷（两位老师、与考生平台错开；写固定路径）
  const reviews = [];
  for (const t of ['workbuddy', 'doubao']) {
    const rp = E.reviewPath(paper, t); fs.mkdirSync(path.dirname(rp), { recursive: true });
    fs.writeFileSync(rp, `# 阅卷记录 · M099 · ${paper.examId} · 老师 ${t}\n\n- 考生：deepseek / fixture\n- 卷子 paperSha256：${paper.paperSha256}\n- 机器校验：${ingest.level}\n\n| 判项 | 结论 | 原因 | 证据 |\n|---|---|---|---|\n| 格式 | 通过 | fixture | — |\n| 来源 | 通过 | fixture（已打开=模拟） | — |\n\n总评：通过（fixture 模拟，非真实阅卷）\n`, 'utf8');
    reviews.push(path.relative(examDir, rp));
  }
  step('模拟阅卷', { reviews });

  // 5. feedIngest 写文件 feed（只接受 level=pass）
  let feed = null;
  if (ingest.level === 'pass') feed = F.ingestExamFeed({ paper, examId: paper.examId, collectDate: '2026-12-25', validUntil: ingest.ttl.validUntil, ingest, review: { teachers: ['workbuddy', 'doubao'], reports: reviews } });
  else { M.appendMistake({ examId: paper.examId, module: 'M099', field: '*', type: '数据错', reason: '机器未通过', by: '机器' }); L.setTaskStatus(paper.examId, '已拒收', { reason: 'ingest ' + ingest.level }); }
  step('写 feed', feed ? { file: path.relative(sandbox, feed.file), validUntil: feed.validUntil } : { skipped: true });

  // 6. 展示只读 feed（开关 on 时才读；这里直接验证读到的内容与到期标记）
  const shown = feed ? F.readExamFeed('M099', paper.examId) : null;
  step('展示读 feed', shown ? { conclusion: shown.fields.conclusion, expired: !!shown.expired } : { skipped: true });

  // 7. 验收报告落盘 → 施工方凭报告调 setModuleState（partial → done_ext，唯一写函数）
  const reportPath = path.join(examDir, 'reviews', 'M099', `${paper.examId}-acceptance-fixture.md`);
  if (feed) {
    fs.writeFileSync(reportPath, `# 验收（fixture 模拟）\n- examId ${paper.examId}\n- 五项：机器通过 / 阅卷通过 / feed 已写 / 展示读取生效 / 报告落盘\n`, 'utf8');
    const r = L.setModuleState('M099', 'done_ext', { examId: paper.examId, evidence: path.relative(examDir, reportPath), by: '豆包', reason: 'acceptance' });
    L.setTaskStatus(paper.examId, '已回填', { note: 'feed ' + feed.file });
    const badge = L.getModuleState('M099');
    step('状态→done_ext', { ...r, state: badge.state, dataOrigin: badge.dataOrigin, examId: badge.examId });
  }

  // 8. TTL 到期 → reaper（examId 守卫）→ partial + state-log；展示层只读降级不改 state
  const reap = feed ? L.reapExpired(new Date('2027-02-01T10:00:00+08:00')) : { count: 0, results: [] };
  const after = L.getModuleState('M099');
  const degraded = feed ? F.readExamFeed('M099', paper.examId, new Date('2027-02-01T10:00:00+08:00')) : null;
  step('TTL→reaper', { count: reap.count, state: after.state, feedExpiredFlag: degraded ? !!degraded.expired : null });

  const rep = L.replayStateLog();
  return { sandbox, examId: paper.examId, ingest, feed, steps, finalState: after.state, replayMatches: rep.states.M099 === after.state, mistakes: M.readMistakes().count };
}

if (require.main === module) {
  const r = runSlice();
  console.log(JSON.stringify(r, (k, v) => (k === 'ingest' ? { level: v.level, reasons: v.reasons } : v), 2));
  const ok = r.ingest.level === 'pass' && r.feed && r.finalState === 'partial' && r.replayMatches;
  console.log(ok ? '[vertical-slice] PASS' : '[vertical-slice] FAIL');
  process.exit(ok ? 0 : 1);
}
module.exports = { runSlice };
