// scripts/exam_make_showcase_135.js — 真机验证用沙箱：M099 = done_ext + 有效 feed（EXAM_OUTSOURCE=on 时页面显示「外」与结论）
// 只写 tmp/showcase-135/，不碰生产 exam/ 与 data/feed/exam/
'use strict';
const fs = require('fs'); const path = require('path');
const ROOT = path.join(__dirname, '..');
const sandbox = path.join(ROOT, 'tmp', 'showcase-135');
fs.rmSync(sandbox, { recursive: true, force: true });
const examDir = path.join(sandbox, 'exam'), feedDir = path.join(sandbox, 'data', 'feed', 'exam'), dataDir = path.join(sandbox, 'data', 'exam');
for (const d of [examDir, feedDir, dataDir]) fs.mkdirSync(d, { recursive: true });
fs.copyFileSync(path.join(ROOT, 'exam', 'modules.json'), path.join(examDir, 'modules.json'));
process.env.SA_EXAM_DIR = examDir; process.env.SA_EXAM_FEED_DIR = feedDir; process.env.SA_EXAM_DATA_DIR = dataDir;
for (const k of Object.keys(require.cache)) if (/[\\/]lib[\\/]/.test(k)) delete require.cache[k];
const E = require('../lib/examIngest'); const L = require('../lib/examLedger'); const F = require('../lib/feedIngest');
const paperFile = fs.readdirSync(path.join(ROOT, 'exam', 'papers', 'M099')).find((f) => f.endsWith('.md'));
const paper = E.verifyPaper(fs.readFileSync(path.join(ROOT, 'exam', 'papers', 'M099', paperFile), 'utf8')).paper;
const answer = { examId: paper.examId, fields: { conclusion: '【fixture】缩量整理，短线以观望为主；突破 29 元需量能配合。', points: ['量能温和', '板块联动偏弱', '均线走平'], risks: ['跌破 27.5 元转弱', '板块情绪回落'], changePct: 1.23 }, sources: [{ field: 'changePct', url: 'https://quote.eastmoney.com/601318.html', date: '2026-12-25' }] };
const ingest = E.checkAnswer(answer, { paper, collectDate: '2026-12-25' });
if (ingest.level !== 'pass') throw new Error('ingest ' + ingest.level);
F.ingestExamFeed({ paper, examId: paper.examId, collectDate: '2026-12-25', validUntil: ingest.ttl.validUntil, ingest, review: { teachers: ['fixture'] } });
L.setModuleState('M099', 'done_ext', { examId: paper.examId, evidence: 'reviews/fixture-acceptance.md', by: '豆包', reason: 'showcase' });
console.log(JSON.stringify({ sandbox, examId: paper.examId, state: L.getModuleState('M099').state, validUntil: ingest.ttl.validUntil }));
