// @test-scope: local
/**
 * scripts/test_141_exam_p2.js — 第 141 条 试卷化 P2（10 题 / 12 卡 + M006/M015 字段级）
 * 只读规则包、沙箱写台账/feed；0 业务模型调用、不影响生产 exam/ 与 data/feed/exam。
 * 用法：node scripts/test_141_exam_p2.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const PROD_EXAM = path.join(ROOT, 'exam');
const PROD_FEED = path.join(ROOT, 'data', 'feed', 'exam');
const BACKUP = path.join(ROOT, 'tmp', 'r141-before');
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const jl = (p) => fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
const rj = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const eqJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const SANDBOX = path.join(ROOT, 'tmp', 'test-141-exam-' + process.pid);
const EXAM_DIR = path.join(SANDBOX, 'exam');
const FEED_DIR = path.join(SANDBOX, 'data', 'feed', 'exam');
const DATA_DIR = path.join(SANDBOX, 'data', 'exam');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(path.join(EXAM_DIR, 'ledger'), { recursive: true });
fs.mkdirSync(FEED_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(EXAM_DIR, 'mistakes'), { recursive: true });
fs.mkdirSync(path.join(EXAM_DIR, 'papers'), { recursive: true });
fs.mkdirSync(path.join(EXAM_DIR, 'answers'), { recursive: true });
fs.mkdirSync(path.join(EXAM_DIR, 'reviews'), { recursive: true });
const BASE_MODULES = path.join(PROD_EXAM, 'fixtures', 'modules-135-p0.json');
fs.copyFileSync(BASE_MODULES, path.join(EXAM_DIR, 'modules.json'));
fs.writeFileSync(path.join(EXAM_DIR, 'state-log.jsonl'), '', 'utf8');
process.env.SA_EXAM_DIR = EXAM_DIR; process.env.SA_EXAM_FEED_DIR = FEED_DIR; process.env.SA_EXAM_DATA_DIR = DATA_DIR;
process.env.EXAM_OUTSOURCE = 'on';
process.env.EXAM_M008_LOCAL_CARD = 'on';

const U = require('../lib/examUtil');
const RP = require('../lib/examRulePack');
const E = require('../lib/examIngest');
const L = require('../lib/examLedger');
const F = require('../lib/feedIngest');
const DR = require('../lib/examDoubleReview');
const G = require('../lib/examGate');
const routes = require('../lib/examRoutes');
const ER = require('../public/js/examFieldRenderers');

const realLog = console.log;
let pass = 0, fail = 0;
function t(name, fn) {
  try { const note = fn(); pass += 1; realLog('  ✓ ' + name + (note !== undefined ? '  ' + (typeof note === 'string' ? note : JSON.stringify(note)) : '')); }
  catch (e) { fail += 1; realLog('  ✗ ' + name + ' → ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e)); }
}
function okIf(v, msg) { if (!v) throw new Error(msg || '期望为真'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || '不相等') + `：实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}`); }
function deepEq(a, b, msg) { if (!eqJson(a, b)) throw new Error((msg || '对象不相等') + '：实际 ' + JSON.stringify(a).slice(0, 300) + ' / 期望 ' + JSON.stringify(b).slice(0, 300)); }
function rejects(fn, code) { try { fn(); } catch (e) { if (code && !String(e.code || e.message).includes(code)) throw new Error('错误码不符：期望 ' + code + '，实际 ' + (e.code || e.message)); return e; } throw new Error('应抛错但未抛（期望 ' + code + '）'); }

realLog('== 第 141 条 试卷化 P2 单测 ==  node ' + process.version + '  沙箱 ' + path.relative(ROOT, SANDBOX) + '\n');

function resetModules() {
  fs.copyFileSync(BASE_MODULES, path.join(EXAM_DIR, 'modules.json'));
  fs.writeFileSync(path.join(EXAM_DIR, 'state-log.jsonl'), '', 'utf8');
  for (const f of ['reviews.jsonl', 'disputes.jsonl']) { try { fs.unlinkSync(path.join(EXAM_DIR, 'ledger', f)); } catch (_) {} }
  try { fs.unlinkSync(path.join(DATA_DIR, 'mistakes.jsonl')); } catch (_) {}
  fs.rmSync(FEED_DIR, { recursive: true, force: true }); fs.mkdirSync(FEED_DIR, { recursive: true });
}
function resetFeedOnly() { fs.rmSync(FEED_DIR, { recursive: true, force: true }); fs.mkdirSync(FEED_DIR, { recursive: true }); }

const questions = Object.values(RP.loadAll().rules);
const TTL = '2027-01-24 23:59:59';
const DATE = '2026-12-25';
const DATE8 = '20261225';
const EV = 'dialogue/141-试卷化P2/14-验收-Trae.md';

function makePaper(module, target, date, extraSchema = {}) {
  const rule = RP.getQuestionByModule(module);
  const fields = (rule ? rule.fields : [{ name: 'x', type: 'string', kind: 'opinion', required: true, minLen: 1, maxLen: 100 }]).map((f) => Object.assign({}, f));
  const schema = Object.assign({ module, fields, sources: 'perFactField', partialPolicy: 'reject', ttl: { kind: (rule && rule.ttl && rule.ttl.kind) || 'opinion' }, allowedDomains: U.loadRules().sources.defaultAllowedDomains }, extraSchema);
  const body = '# 第 141 条 P2 测试卷\n\n题面：请根据给定事实输出规定字段，不编造来源。\n\n```exam-schema\n' + JSON.stringify(schema, null, 2) + '\n```\n';
  const paperId = `${module}-${target}-${(date || DATE).replace(/-/g, '')}`;
  const h = E.shaOfBody(body);
  const examId = E.examIdFor(paperId, h);
  const text = `examId: ${examId}\npaperId: ${paperId}\npaperSha256: ${h}\n---\n${body}`;
  const file = { module, examId };
  const pf = E.paperPath(file); fs.mkdirSync(path.dirname(pf), { recursive: true }); fs.writeFileSync(pf, text, 'utf8');
  const paper = E.verifyPaper(text, { expectPath: pf }).paper;
  return paper;
}
function makeAnswer(paper, taker = 'deepseek', over = {}) {
  const fields = {}; const sources = [];
  for (const f of paper.schema.fields) {
    const val = f.type === 'string[]' ? ['样例条目一', '样例条目二'] : '根据公开资料，公司本季度经营保持稳健，相关数据与披露口径一致。';
    fields[f.name] = (over.fields && over.fields[f.name] !== undefined) ? over.fields[f.name] : val;
    if (!over.noSources) sources.push({ field: f.name, url: 'https://data.eastmoney.com/report/141.html', date: DATE });
  }
  if (over.removeSources) for (const k of over.removeSources) { const i = sources.findIndex((s) => s.field === k); if (i >= 0) sources.splice(i, 1); }
  for (const k of Object.keys(over.extraFields || {})) fields[k] = over.extraFields[k];
  const ans = { examId: paper.examId, fields, sources };
  if (taker === 'qwen') ans.platform = { id: 'qwen', name: 'Qwen' };
  if (over.platform) ans.platform = over.platform;
  return ans;
}
function seedFeed(paper, opts = {}) {
  const taker = opts.taker || 'deepseek';
  const ans = makeAnswer(paper, taker, opts.answer || {});
  const ing = E.checkAnswer(ans, { paper, collectDate: opts.collectDate || DATE, takerPlatform: taker });
  if (!opts.allowFail) { eq(ing.ok, true, '夹具答案应通过机器校验：' + JSON.stringify(ing).slice(0, 200)); eq(ing.level, 'pass'); }
  const ttl = TTL;
  const r = F.ingestExamFeed({ paper, examId: paper.examId, collectDate: opts.collectDate || DATE, validUntil: opts.validUntil || ttl, takerPlatform: taker, ingest: ing, feedId: opts.feedId });
  if (opts.double) {
    const teachers = opts.teachers || ['workbuddy', 'doubao'];
    const branch = opts.branch || 'A';
    for (const slug of teachers) {
      DR.appendSingleReview({ module: paper.module, examId: paper.examId, takerPlatform: taker, teacherSlug: slug, conclusion: opts.conclusion || 'pass', reviewRound: 1, reviewDate: '2026-12-25', ts: '2026-12-25 10:00:00', raw: 'raw', review: '复核通过', feedId: opts.feedId });
    }
    DR.mergeDoubleReview({ module: paper.module, examId: paper.examId, takerPlatform: taker, branch, teacherSlugs: teachers, reviewRound: 1 });
  }
  return ing;
}

let server = null, base = '';
async function boot() {
  const app = express(); app.use(express.json()); app.use('/api/exam', routes);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + server.address().port;
}
async function getJson(url) { const r = await fetch(base + url); return { status: r.status, json: await r.json() }; }

(async () => {
  await boot();

  // ---------------- A 规则包 ----------------
  t('A1 规则包：12 题 / 14 模块 / 三卡共享 feed / 字段级规则 / 初始态校验', () => {
    const v = RP.validateRulePack(); okIf(v.ok, JSON.stringify(v.errors));
    // 第 143 条 P3：规则包已追加 Q_M023/Q_M083/Q_M036，本测试只断言 P2 子集（12 题 / 14 模块 / 12 卡）仍在且行为不变
    const P2_QIDS = ['Q_M010','Q_M104','Q_M004','Q_M008','Q_M037','Q_M039','Q_M064','Q_M065','Q_M079','Q_M080','Q_M006','Q_M015'];
    const P2_MODS = ['M010','M104','M004','M008','M037','M039','M046','M052','M064','M065','M079','M080','M006','M015'];
    const P2_CARDS = ['M010','M104','M004','M008','M037','M039','M046','M052','M064','M065','M079','M080'];
    okIf(P2_QIDS.every((id) => questions.some((q) => q.questionId === id)), 'P2 12 题缺失');
    okIf(P2_MODS.every((id) => RP.getP2Modules().includes(id)), 'P2 14 模块缺失');
    okIf(P2_CARDS.every((id) => RP.getCardModules().includes(id)), 'P2 12 张整卡缺失');
    eq(RP.resolveFeedModule('M046'), 'M039'); eq(RP.resolveFeedModule('M052'), 'M039'); eq(RP.resolveFeedModule('M039'), 'M039');
    eq(RP.getRule('Q_M039').moduleIds.join(','), 'M039,M046,M052');
    okIf(RP.isFieldModule('M006') && RP.isFieldModule('M015') && !RP.isFieldModule('M010'));
    okIf(RP.getFieldModules().length === 2);
    RP.validateModuleRule('M010', { state: 'suggest' }); RP.validateModuleRule('M006', { state: 'mixed' });
    rejects(() => RP.validateModuleRule('M010', { state: 'mixed' }), 'RULE_STATE_INVALID');
    rejects(() => RP.validateModuleRule('M112', { state: 'done_ext' }), 'MODULE_NOT_REGISTERED');
    rejects(() => RP.validateModuleRule('M124', { state: 'done_ext' }), 'MODULE_NOT_REGISTERED');
    rejects(() => RP.validateModuleRule('M021', { state: 'done_ext' }), 'MODULE_NOT_REGISTERED');
    okIf(RP.canTransitionToDoneExt('M039') && RP.canTransitionToDoneExt('M010') && !RP.canTransitionToDoneExt('M006'));
  });
  t('A2 规则包 target/date：市场/6位股票/行业/周键 正负例', () => {
    okIf(RP.validateTarget('market', 'MKT-ALL')); okIf(!RP.validateTarget('market', '601318'));
    okIf(RP.validateTarget('stock', '600519')); okIf(!RP.validateTarget('stock', '60051')); okIf(!RP.validateTarget('stock', '600519.SH'));
    okIf(RP.validateTarget('sector', 'IND-801080')); okIf(!RP.validateTarget('sector', '801080')); okIf(!RP.validateTarget('sector', 'IND-' + 'A'.repeat(70)));
    okIf(RP.validateTarget('week', 'WEEK-2026-W52')); okIf(!RP.validateTarget('week', '2026-W52'));
    okIf(RP.validateYmd('2026-02-28')); okIf(!RP.validateYmd('2026-02-30')); okIf(!RP.validateYmd('2026-13-01'));
  });

  // ---------------- B 题面/机器判分 ----------------
  let papers = {};
  t('B1 12 张整卡 + 2 字段级均可核卷；错误 target/date/schema 拒收', () => {
    const targets = { M010: 'MKT-ALL', M104: 'MKT-ALL', M079: 'IND-801080', M080: 'IND-801080', M015: 'WEEK-2026-W52' };
    for (const q of questions) for (const mid of q.moduleIds) {
      const target = targets[mid] || '600519';
      papers[mid] = makePaper(mid, target, DATE);
      eq(papers[mid].module, mid); eq(papers[mid].targetSlug, target);
    }
    eq(Object.keys(papers).filter((mid) => ['M010','M104','M004','M008','M037','M039','M046','M052','M064','M065','M079','M080','M006','M015'].includes(mid)).length, 14);
    rejects(() => makePaper('M010', '600519', DATE), 'TARGET_INVALID');
    rejects(() => makePaper('M006', 'IND-801080', DATE), 'TARGET_INVALID');
    const legacy = fs.readFileSync(E.paperPath({ module: 'M010', examId: papers.M010.examId }), 'utf8');
    const badBody = legacy.split('---\n').slice(1).join('---\n').replace('"marketTrend"', '"wrongField"');
    const bh = E.shaOfBody(badBody); const bpid = 'M010-MKT-ALL-20261225'; const bid = E.examIdFor(bpid, bh);
    const resign = `examId: ${bid}\npaperId: ${bpid}\npaperSha256: ${bh}\n---\n${badBody}`;
    rejects(() => E.verifyPaper(resign), 'SCHEMA_RULE_MISMATCH');
  });
  t('B2 checkAnswer：正常 pass；ignoredFields；超长/缺字段；禁止字段→FORBIDDEN_FIELD+格式错；无来源观点>20%→拒收', () => {
    const p = papers.M010;
    const good = makeAnswer(p);
    const r0 = E.checkAnswer(good, { paper: p, collectDate: DATE });
    eq(r0.level, 'pass');
    const rIgn = E.checkAnswer(makeAnswer(p, 'deepseek', { extraFields: { extraNote: '补充观察' } }), { paper: p, collectDate: DATE });
    eq(rIgn.level, 'pass'); deepEq(rIgn.ignoredFields, ['extraNote']);
    const rBad = E.checkAnswer(makeAnswer(p, 'deepseek', { extraFields: { verdict: '买入' } }), { paper: p, collectDate: DATE });
    eq(rBad.code, 'ANSWER_INVALID'); eq(rBad.reasonCode, 'FORBIDDEN_FIELD'); eq(rBad.field, 'verdict');
    const rows = jl(path.join(DATA_DIR, 'mistakes.jsonl'));
    okIf(rows.some((x) => x.module === 'M010' && x.type === '格式错' && x.field === 'verdict'), '禁止字段应写入错题本 格式错');
    const rLen = E.checkAnswer(makeAnswer(p, 'deepseek', { fields: { marketTrend: '短'.repeat(801) } }), { paper: p, collectDate: DATE });
    eq(rLen.code, 'ANSWER_INVALID');
    const rMiss = E.checkAnswer(makeAnswer(p, 'deepseek', { fields: { fundFlow: '' }, removeSources: ['fundFlow'] }), { paper: p, collectDate: DATE });
    eq(rMiss.code, 'ANSWER_INVALID'); okIf(rMiss.reasons.join('').includes('fundFlow'));
    const rUn = E.checkAnswer(makeAnswer(p, 'deepseek', { removeSources: ['marketTrend', 'fundFlow'] }), { paper: p, collectDate: DATE });
    eq(rUn.code, 'ANSWER_INVALID'); eq(rUn.reasonCode, 'UNSOURCED_OPINION_LIMIT');
    // qwen 平台身份
    eq(E.checkAnswer(makeAnswer(p, 'qwen'), { paper: p, collectDate: DATE, takerPlatform: 'qwen' }).level, 'pass');
    eq(E.checkAnswer(makeAnswer(p, 'deepseek'), { paper: p, collectDate: DATE, takerPlatform: 'qwen' }).code, 'PLATFORM_MISMATCH');
    // 字段级：规则只允许 extRead，任何其他字段禁止
    const p6 = papers.M006;
    eq(E.checkAnswer(makeAnswer(p6), { paper: p6, collectDate: DATE }).level, 'pass');
    const rF = E.checkAnswer(makeAnswer(p6, 'deepseek', { extraFields: { summary: '越权' } }), { paper: p6, collectDate: DATE });
    eq(rF.code, 'ANSWER_INVALID'); eq(rF.reasonCode, 'FORBIDDEN_FIELD'); eq(rF.field, 'summary');
  });
  t('B3 string[] itemMinLen 校验（M099 合成卷）', () => {
    const p = makePaper('M099', '600519', DATE, { fields: [{ name: 'points', type: 'string[]', kind: 'opinion', required: true, minLen: 1, itemMinLen: 3, itemMaxLen: 20 }] });
    const ans = { examId: p.examId, fields: { points: ['太短', '这是足够长的条目'] }, sources: [] };
    const r = E.checkAnswer(ans, { paper: p, collectDate: DATE });
    eq(r.code, 'ANSWER_INVALID'); okIf(r.fieldErrors.some((e) => e.type === 'too_short'), JSON.stringify(r.fieldErrors));
  });
  t('B4 三卡字段逐张 1–300 字：cardM039/cardM046/cardM052 超 300 拒收', () => {
    const p = papers.M039;
    eq(E.checkAnswer(makeAnswer(p), { paper: p, collectDate: DATE }).level, 'pass');
    const r = E.checkAnswer(makeAnswer(p, 'deepseek', { fields: { cardM046: '字'.repeat(301) } }), { paper: p, collectDate: DATE });
    eq(r.code, 'ANSWER_INVALID'); okIf(r.reasons.join('').includes('cardM046'));
  });

  // ---------------- C 双阅/feed/lookup/三卡门禁 ----------------
  resetModules();
  const p39 = makePaper('M039', '600519', DATE);
  t('C1 三卡未齐：即使 feed 双阅通过且单卡 done_ext，lookup / modules 均不展示正文', async () => {
    seedFeed(p39, { double: true });
    L.setModuleState('M039', 'done_ext', { examId: p39.examId, evidence: EV });
    const r = await getJson('/api/exam/feed/M039/lookup?target=600519&date=' + DATE);
    eq(r.status, 200); eq(r.json.display, false); okIf(r.json.feed && r.json.feed.fields === undefined, '未双通过门禁不得返回 fields');
    const m = await getJson('/api/exam/modules');
    eq(m.json.feed.M039.fields, null); eq(m.json.feed.M039.display, false);
  });
  t('C2 三卡同题迁移：非全 suggest 阻止；全部 done_ext 且同 examId 才展示；三卡各自字段按规则下发', async () => {
    resetModules(); resetFeedOnly();
    const pp = makePaper('M039', '600519', DATE);
    seedFeed(pp, { double: true });
    // 预置一张不同状态/卷 → 迁移前置失败，不写任何卡
    L.setModuleState('M039', 'done_ext', { examId: pp.examId, evidence: EV });
    const bad = L.migrateQuestion('Q_M039', 'done_ext', { examId: 'M039-600519-20261225-ffffffff', evidence: EV });
    eq(bad.ok, false); eq(bad.error, 'GROUP_PRECONDITION_FAILED');
    // 续写：同 examId 补齐其余两卡
    const ok = L.migrateQuestion('Q_M039', 'done_ext', { examId: pp.examId, evidence: EV });
    okIf(ok.ok, JSON.stringify(ok));
    const doc = L.readModules();
    for (const id of ['M039', 'M046', 'M052']) {
      const mm = doc.modules.find((x) => x.moduleId === id);
      eq(mm.state, 'done_ext'); eq(mm.examId, pp.examId);
    }
    // 三卡共享 feed 落盘于 M039 目录
    okIf(fs.existsSync(path.join(FEED_DIR, 'M039', pp.examId + '.json')));
    const r = await getJson('/api/exam/feed/M046/lookup?target=600519&date=' + DATE);
    eq(r.status, 200); eq(r.json.display, true); okIf(r.json.feed.fields.cardM039 && r.json.feed.fields.cardM046 && r.json.feed.fields.cardM052);
    const m = await getJson('/api/exam/modules');
    deepEq(Object.keys(m.json.feed.M039.fields), ['cardM039']);
    deepEq(Object.keys(m.json.feed.M046.fields), ['cardM046']);
    deepEq(Object.keys(m.json.feed.M052.fields), ['cardM052']);
    const direct = await getJson('/api/exam/feed/M046/' + pp.examId);
    eq(direct.status, 200); eq(direct.json.display, true); eq(direct.json.feed.module, 'M039');
  });
  t('C3 回滚同一 examId → partial，不展示；同卷恢复 done_ext 可重试；不同 examId 不得混用', async () => {
    const doc0 = L.readModules(); const examId = doc0.modules.find((x) => x.moduleId === 'M039').examId;
    const rb = L.rollbackQuestion('Q_M039', examId, { evidence: EV });
    okIf(rb.ok, JSON.stringify(rb)); eq(rb.rolledBack.length, 3);
    const doc1 = L.readModules();
    for (const id of ['M039', 'M046', 'M052']) { const m = doc1.modules.find((x) => x.moduleId === id); eq(m.state, 'partial'); eq(m.examId, examId, '回滚须保留 examId'); }
    const r0 = await getJson('/api/exam/feed/M039/lookup?target=600519&date=' + DATE);
    eq(r0.json.display, false);
    const bad = L.migrateQuestion('Q_M039', 'done_ext', { examId: 'M039-600519-20261225-ffffffff', evidence: EV });
    eq(bad.ok, false);
    const ok = L.migrateQuestion('Q_M039', 'done_ext', { examId, evidence: EV });
    okIf(ok.ok, JSON.stringify(ok));
    const r1 = await getJson('/api/exam/feed/M039/lookup?target=600519&date=' + DATE);
    eq(r1.json.display, true);
  });
  t('C4 lookup 参数：短/长/点号/坏日期 400；非白名单 target 400；OFF 时 display:false 且无 feed', async () => {
    for (const q of ['target=600519.&date=' + DATE, 'target=..&date=' + DATE, 'target=' + 'A'.repeat(70) + '&date=' + DATE, 'target=600519&date=2026-13-01', 'target=dot..dot&date=' + DATE]) {
      const r = await getJson('/api/exam/feed/M004/lookup?' + q); eq(r.status, 400, q);
    }
    // M004 还没 done_ext：P2 target 正则合法但无 feed → 404
    const r404 = await getJson('/api/exam/feed/M004/lookup?target=600519&date=' + DATE); eq(r404.status, 404);
    process.env.EXAM_OUTSOURCE = 'off';
    const off = await getJson('/api/exam/feed/M039/lookup?target=600519&date=' + DATE);
    eq(off.status, 200); eq(off.json.display, false); eq(off.json.feed, null); eq(off.json.extRead, null);
    process.env.EXAM_OUTSOURCE = 'on';
  });
  t('C5 过期/双阅未通过/撤卷：lookup display:false/fields:null；reaper 三卡同卷退 partial', async () => {
    const doc0 = L.readModules(); const examId = doc0.modules.find((x) => x.moduleId === 'M039').examId;
    // 过期：把 feed validUntil 改到过去 → expired
    const feedFile = path.join(FEED_DIR, 'M039', examId + '.json');
    const orig = fs.readFileSync(feedFile, 'utf8');
    const f = JSON.parse(orig); f.validUntil = '2026-01-01 00:00:00'; fs.writeFileSync(feedFile, JSON.stringify(f, null, 2), 'utf8');
    const r = await getJson('/api/exam/feed/M039/lookup?target=600519&date=' + DATE);
    eq(r.json.expired, true); eq(r.json.display, false);
    eq(F.selectExamFeed('M039', '600519', DATE).expired, true);
    fs.writeFileSync(feedFile, orig, 'utf8');
    // 双阅 fail → 不展示
    resetModules(); resetFeedOnly();
    const pp = makePaper('M039', '600519', DATE);
    seedFeed(pp, { double: true, conclusion: 'fail' }); // append singles fail/fail + merge
    L.migrateQuestion('Q_M039', 'done_ext', { examId: pp.examId, evidence: EV });
    const rf = await getJson('/api/exam/feed/M039/lookup?target=600519&date=' + DATE);
    eq(rf.status, 200); eq(rf.json.display, false);
    const mf = await getJson('/api/exam/modules'); eq(mf.json.feed.M046.fields, null);
    // 过期 reaper：三卡均退回 partial（同一 examId）
    resetModules(); resetFeedOnly();
    const p2 = makePaper('M039', '600519', DATE);
    seedFeed(p2, { double: true, validUntil: '2026-01-01 00:00:00' });
    L.migrateQuestion('Q_M039', 'done_ext', { examId: p2.examId, evidence: EV });
    const rep = L.reapExpired(new Date());
    okIf(rep.results.filter((x) => ['M039', 'M046', 'M052'].includes(x.moduleId) && x.action === 'expired').length === 3, JSON.stringify(rep.results));
    const d = L.readModules();
    for (const id of ['M039', 'M046', 'M052']) eq(d.modules.find((x) => x.moduleId === id).state, 'partial');
  });

  // ---------------- D 字段级 M006/M015 ----------------
  t('D1 M006 字段级：lookup 按股票/日期单槽返回 extRead；缺审批/过期/跨股/off 均不展示', async () => {
    resetModules(); resetFeedOnly();
    const p6 = makePaper('M006', '600519', DATE);
    seedFeed(p6, { double: true });
    // 未经审批 → approved:false display:false
    let r = await getJson('/api/exam/feed/M006/lookup?target=600519&date=' + DATE);
    eq(r.status, 200); eq(r.json.approved, false); eq(r.json.display, false); eq(r.json.extRead, null);
    const vu = TTL;
    L.setFieldApproval('M006', 'extRead', { status: 'approved', examId: p6.examId, validUntil: vu, evidence: EV, reviewRound: 1 });
    r = await getJson('/api/exam/feed/M006/lookup?target=600519&date=' + DATE);
    eq(r.json.approved, true); eq(r.json.display, true); okIf(typeof r.json.extRead === 'string' && r.json.extRead.length > 0);
    // 跨股单槽：不串显
    const rOther = await getJson('/api/exam/feed/M006/lookup?target=600036&date=' + DATE);
    eq(rOther.status, 404); eq(rOther.json.display, undefined);
    // 日期不符
    const rDay = await getJson('/api/exam/feed/M006/lookup?target=600519&date=2026-12-24');
    eq(rDay.status, 404);
    // /modules 不泄露字段级 extRead
    const m = await getJson('/api/exam/modules'); okIf(!m.json.feed.M006, '字段级不得出现在 /modules feed');
    // off
    process.env.EXAM_OUTSOURCE = 'off';
    r = await getJson('/api/exam/feed/M006/lookup?target=600519&date=' + DATE);
    eq(r.json.display, false); eq(r.json.extRead, null);
    process.env.EXAM_OUTSOURCE = 'on';
    // 过期 → approved 仍在但 display:false（expired 由审批或 feed 判断）
    L.setFieldApproval('M006', 'extRead', { status: 'expired', examId: p6.examId, validUntil: vu, evidence: EV, reviewRound: 2 });
    r = await getJson('/api/exam/feed/M006/lookup?target=600519&date=' + DATE);
    eq(r.json.display, false); eq(r.json.extRead, null);
    // 状态仍 mixed
    eq(L.getModuleState('M006').state, 'mixed');
  });
  t('D2 M015 字段级：WEEK 目标，跨周不串显；非法周键 400', async () => {
    resetModules(); resetFeedOnly();
    const p15 = makePaper('M015', 'WEEK-2026-W52', DATE);
    seedFeed(p15, { double: true });
    const vu = TTL;
    L.setFieldApproval('M015', 'extRead', { status: 'approved', examId: p15.examId, validUntil: vu, evidence: EV, reviewRound: 1 });
    let r = await getJson('/api/exam/feed/M015/lookup?target=WEEK-2026-W52&date=' + DATE);
    eq(r.json.display, true); okIf(typeof r.json.extRead === 'string');
    const other = await getJson('/api/exam/feed/M015/lookup?target=WEEK-2026-W51&date=' + DATE);
    eq(other.status, 404);
    const bad = await getJson('/api/exam/feed/M015/lookup?target=2026-W52&date=' + DATE);
    eq(bad.status, 400);
    eq(L.getModuleState('M015').state, 'mixed');
  });

  t('D3 字段级幂等键含 status：重复幂等；旧卷 expired 不清新卷；新卷覆盖后旧卷不回写', () => {
    resetModules();
    const A = 'M006-600519-20261225-aaaaaaaa', B = 'M006-600519-20261226-bbbbbbbb';
    const m1 = L.setFieldApproval('M006', 'extRead', { status: 'approved', examId: A, validUntil: TTL, evidence: EV, reviewRound: 1 });
    eq(m1.skipped, false);
    const m2 = L.setFieldApproval('M006', 'extRead', { status: 'approved', examId: A, validUntil: TTL, evidence: EV, reviewRound: 1 });
    eq(m2.skipped, true, '同键重复应幂等');
    // 升级新卷 B：当前记录切到 B
    const m3 = L.setFieldApproval('M006', 'extRead', { status: 'approved', examId: B, validUntil: TTL, evidence: EV, reviewRound: 1 });
    eq(m3.skipped, false);
    eq(L.getModuleState('M006').fieldApprovals.extRead.examId, B);
    // 旧卷 A 到期事件不得清掉新卷 B
    const oldExp = L.setFieldApproval('M006', 'extRead', { status: 'expired', examId: A, validUntil: TTL, evidence: EV, reviewRound: 2 });
    eq(oldExp.skipped, true); eq(oldExp.reason, 'examId-guard');
    eq(L.getModuleState('M006').fieldApprovals.extRead.status, 'approved'); eq(L.getModuleState('M006').fieldApprovals.extRead.examId, B);
    // 新卷 B 到期生效；status 不同不撞幂等键
    const expB = L.setFieldApproval('M006', 'extRead', { status: 'expired', examId: B, validUntil: TTL, evidence: EV, reviewRound: 2 });
    eq(expB.skipped, false); eq(L.getModuleState('M006').fieldApprovals.extRead.status, 'expired');
    rejects(() => L.setFieldApproval('M112', 'extRead', { status: 'approved', examId: A, validUntil: TTL }), '');
    rejects(() => L.setFieldApproval('M006', 'summary', { status: 'approved', examId: A, validUntil: TTL }), '');
  });
  t('D4 双阅分支（P2 白名单）：分支A禁 qwen-a；分支A qwen 考生可合并并 lookup 展示；分支B 显式 branch=B 时可用', async () => {
    resetModules(); resetFeedOnly();
    const p = makePaper('M010', 'MKT-ALL', DATE);
    seedFeed(p, { double: false });
    DR.appendSingleReview({ module: 'M010', examId: p.examId, takerPlatform: 'deepseek', teacherSlug: 'qwen-a', conclusion: 'pass', reviewRound: 1, reviewDate: DATE, ts: DATE + ' 10:00:00', raw: 'raw', review: 'ok' });
    DR.appendSingleReview({ module: 'M010', examId: p.examId, takerPlatform: 'deepseek', teacherSlug: 'workbuddy', conclusion: 'pass', reviewRound: 1, reviewDate: DATE, ts: DATE + ' 10:00:00', raw: 'raw', review: 'ok' });
    rejects(() => DR.mergeDoubleReview({ module: 'M010', examId: p.examId, takerPlatform: 'deepseek', branch: 'A', teacherSlugs: ['qwen-a', 'workbuddy'], reviewRound: 1 }), 'LEGACY_REVIEWER_FORBIDDEN');
    const b = DR.mergeDoubleReview({ module: 'M010', examId: p.examId, takerPlatform: 'deepseek', branch: 'B', teacherSlugs: ['qwen-a', 'workbuddy'], reviewRound: 1 });
    eq(b.result, 'pass'); eq(b.doublePass, true);
    // 分支 A：Qwen 考生 + workbuddy/doubao → 正常展示
    resetModules(); resetFeedOnly();
    const pq = makePaper('M010', 'MKT-ALL', DATE);
    seedFeed(pq, { taker: 'qwen', feedId: pq.examId + '-qwen', double: true, teachers: ['workbuddy', 'doubao'] });
    L.setModuleState('M010', 'done_ext', { examId: pq.examId, evidence: EV });
    const r = await getJson('/api/exam/feed/M010/lookup?target=MKT-ALL&date=' + DATE);
    eq(r.status, 200); eq(r.json.display, true); okIf(r.json.feed.fields.marketTrend);
    // 分支 A 禁 qwen-a 对字段级同样生效
    resetModules(); resetFeedOnly();
    const p6 = makePaper('006'.replace('006', 'M006'), '600519', DATE);
    seedFeed(p6, { double: false });
    DR.appendSingleReview({ module: 'M006', examId: p6.examId, takerPlatform: 'deepseek', teacherSlug: 'qwen-a', conclusion: 'pass', reviewRound: 1, reviewDate: DATE, ts: DATE + ' 10:00:00', raw: 'raw', review: 'ok' });
    DR.appendSingleReview({ module: 'M006', examId: p6.examId, takerPlatform: 'deepseek', teacherSlug: 'doubao', conclusion: 'pass', reviewRound: 1, reviewDate: DATE, ts: DATE + ' 10:00:00', raw: 'raw', review: 'ok' });
    rejects(() => DR.mergeDoubleReview({ module: 'M006', examId: p6.examId, takerPlatform: 'deepseek', branch: 'A', teacherSlugs: ['qwen-a', 'doubao'], reviewRound: 1 }), 'LEGACY_REVIEWER_FORBIDDEN');
  });

  // ---------------- E 展示层 / 开关 / 静态接入 ----------------
  t('E1 /api/exam/config 暴露 m008LocalCard，默认 on；EXAM_M008_LOCAL_CARD=off/0 才 off', async () => {
    process.env.EXAM_M008_LOCAL_CARD = ''; eq(G.m008LocalCardOn({}), true); eq(G.m008LocalCardOn({ EXAM_M008_LOCAL_CARD: 'off' }), false); eq(G.m008LocalCardOn({ EXAM_M008_LOCAL_CARD: '0' }), false);
    process.env.EXAM_M008_LOCAL_CARD = 'on';
    const c = await getJson('/api/exam/config'); eq(c.json.m008LocalCard, true);
    eq(c.json.outsource, true);
  });
  t('E2 前端适配器：12 个挂载定义 / 三卡共享 / M006+M015 复用既有 DOM / M104 块；本地短路真值表', () => {
    // 第 143 条 P3 追加了 P3 三张整页总结定义；本测试断言 P2 11 条逻辑定义逐项不变（M039 三卡共享、P2 12 卡子集）
    const ids = ER._defs.filter((d) => !d.p3).map((d) => d.moduleId);
    deepEq(ids, ['M010', 'M004', 'M008', 'M037', 'M039', 'M046', 'M052', 'M064', 'M065', 'M079', 'M080']);
    okIf(ER._defs.filter((d) => d.feedModule === 'M039').length === 3);
    const rd = fs.readFileSync(path.join(ROOT, 'public', 'js', 'examFieldRenderers.js'), 'utf8');
    okIf(rd.includes("M006") && rd.includes('samedayExtRead') && rd.includes('homeHotTopicsExtRead'));
    okIf(!/createElement\([^)]*\)[\s\S]{0,80}samedayExtRead/.test(rd), '不得新建 M006 DOM');
    const html = fs.readFileSync(path.join(ROOT, 'public', 'daily-review.html'), 'utf8');
    okIf(html.indexOf('id="m104ExtRead"') > 0 && html.indexOf('id="m104ExtRead"') < html.indexOf('id="drMain"'), 'm104ExtRead 须在 drMain 前');
    const idx = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    okIf(idx.includes('js/examFieldRenderers.js'));
    // 真值表（v17 基线）：M008/M104 本地生成入口已永久停用（恒定 false）；外部展示短路仍按 outsource+done_ext 生效
    global.window = { ExamBadge: { state: { modules: [{ moduleId: 'M008', state: 'suggest' }, { moduleId: 'M104', state: 'done_ext' }, { moduleId: 'M010', state: 'done_ext' }], outsource: true, m008LocalCard: true } } };
    eq(ER.m008LocalAllowed(), false);
    global.window.ExamBadge.state.modules[0].state = 'done_ext'; eq(ER.m008LocalAllowed(), false);
    eq(ER.m104LocalAllowed(), false); eq(ER.shouldSkipLocal('M010'), true);
    global.window.ExamBadge.state.outsource = false; eq(ER.m008LocalAllowed(), false); eq(ER.m104LocalAllowed(), false); eq(ER.shouldSkipLocal('M010'), false);
    global.window.ExamBadge.state.m008LocalCard = false; eq(ER.m008LocalAllowed(), false); eq(ER.shouldSkipLocal('M008'), true);
    delete global.window;
    // 静态：各处本地短路与刷新接线存在；v17 已删除 M008/M124 本地生成调用（不得回退）
    const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
    for (const s of ["shouldSkipLocal('M004')", "shouldSkipLocal('M037')", "shouldSkipLocal('M079')", "shouldSkipLocal('M010')", "refreshField('M006'"]) okIf(app.includes(s), 'app.js 缺 ' + s);
    okIf(!app.includes('m008LocalAllowed'), 'v17 app.js 不应再调用 M008 本地生成');
    const dc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'deepCharts.js'), 'utf8');
    for (const s of ["shouldSkipLocal(skipMod)", "ExamFieldRenderers.refresh"]) okIf(dc.includes(s), 'deepCharts.js 缺 ' + s);
    const drjs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'dailyReview.js'), 'utf8');
    for (const s of ['refreshM104', 'm104LocalAllowed']) okIf(drjs.includes(s), 'dailyReview.js 缺 ' + s);
    const rs = fs.readFileSync(path.join(ROOT, 'lib', 'reviewService.js'), 'utf8');
    okIf(rs.includes("getModuleState('M104')") && rs.includes('EXAM_OUTSOURCE_ON'), 'reviewService M104 短路缺失');
    const hh = fs.readFileSync(path.join(ROOT, 'public', 'js', 'homeHotTopics.js'), 'utf8');
    okIf(hh.includes("refreshField('M015'"));
    const notes = fs.readFileSync(path.join(ROOT, 'public', 'js', 'notes.js'), 'utf8');
    okIf(notes.includes('第 155 条 v17：本地 AI 亮点/雷点生成已删除') && !notes.includes("fetch('/api/ai/aspects'"), 'v17 notes 不得再 POST /api/ai/aspects，须走停用提示');
    const air = fs.readFileSync(path.join(ROOT, 'routes', 'aiRoutes.js'), 'utf8');
    okIf(air.includes("router.post('/api/ai/aspects'") && air.includes('LOCAL_AI_GENERATION_REMOVED'), 'v17 /api/ai/aspects POST 必须保留为固定拒绝');
    okIf(rd.includes('body.textContent = String(raw)') && rd.includes('b.textContent = f.fields.dailyReview'), '外部文本须走 textContent');
  });

  // ---------------- F 审计/保护哈希/测试更新 ----------------
  t('F1 审计与保护文件：audit pass；非迁移保护 hash 未变；P2 生产迁移经 ledger/验收证据；附录 A 由脚本再生', () => {
    const audit = require('child_process').spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'audit_modules.js')], { encoding: 'utf8', env: Object.assign({}, process.env, { SA_AUDIT_NO_REPORT: '1' }) });
    eq(audit.status, 0, audit.stdout + audit.stderr);
    const checks = [
      ['config/exam-rules.json', '387dc010533ea3a54b16bacb0ef81e12b6ab3cf3752e9b8342a0be9dacfa812b'],
      ['lib/decisionFeed.js', 'bb3452c1e9440b71a98dea7eb98ca160afa73414025018afdf47340df17fd909'],
      ['exam/mistakes/M099.md', '518c18fdf3bb559984613dcbbc0d472d267f6f206c51f11b36b5e05e1e2f6150'],
      ['dialogue/137-单模块灰度/15-灰度报告.md', 'aa787f7ac2316560076f3bf1320999ce8ac35d2b665184f9979c135edec29baf'],
    ];
    for (const [rel, h] of checks) eq(sha(path.join(ROOT, rel)), h, rel + ' 保护 hash 变了');
    // 第 141 条 13 §2.8 授权迁移：台账与 state-log 已变，但只允许 M099+P2 规则包卡 done_ext、M006/M015 字段审批
    const modsNow = JSON.parse(fs.readFileSync(path.join(ROOT, 'exam/modules.json'), 'utf8')).modules;
    for (const id of ['M010', 'M104', 'M004', 'M008', 'M037', 'M039', 'M046', 'M052', 'M064', 'M065', 'M079', 'M080']) {
      const m = modsNow.find((x) => x.moduleId === id);
      eq(m.state, 'done_ext', id + ' 应为 done_ext');
      eq(m.evidence, EV, id + ' evidence 应指向 141 验收报告');
      okIf(!!m.examId, id + ' 应有 examId');
    }
    for (const id of ['M006', 'M015']) {
      const m = modsNow.find((x) => x.moduleId === id);
      eq(m.state, 'mixed', id + ' 顶层仍 mixed');
      eq(m.fieldApprovals && m.fieldApprovals.extRead && m.fieldApprovals.extRead.status, 'expired', id + ' extRead 应 expired（12-28 10:33 reaper TTL 到期；顶层仍 mixed）');
      eq(m.fieldApprovals.extRead.evidence, EV, id + ' extRead evidence 应指向 141 验收报告');
    }
    const slRows = fs.readFileSync(path.join(ROOT, 'exam/state-log.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
    eq(slRows.filter((r) => r.phase === 'commit').length, 21, 'state-log commit 应含 M099×2 + P2 12 卡 + 字段 2 项 + P3 3 卡（19）+ 12-28 字段到期 2');
    const gen = require('child_process').spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'gen_modules_doc.js'), '--check'], { encoding: 'utf8' });
    eq(gen.status, 0, '135 附录 A 应由 gen_modules_doc.js 再生且与台账一致：' + gen.stdout + gen.stderr);
    // 141 证据可复核（三卡迁 done_ext 时）
    resetModules();
    const p = makePaper('M010', 'MKT-ALL', DATE); seedFeed(p, { double: true });
    L.setModuleState('M010', 'done_ext', { examId: p.examId, evidence: EV });
    const rep = L.setModuleState('M010', 'done_ext', { examId: p.examId, evidence: EV, reason: 'Trae 第 2 轮验收通过', reviewRound: 2 });
    eq(rep.skipped, false);
    rejects(() => L.setModuleState('M010', 'done_ext', { examId: p.examId, evidence: 'dialogue/999-不存在/14-验收-Trae.md', reason: 'x', reviewRound: 3 }), 'EVIDENCE_NOT_ALLOWED');
    // 旧测试受控更新：137 规则包镜像/负例，138 负例 M112
    const t137 = fs.readFileSync(path.join(ROOT, 'scripts', 'test_137_exam_p05.js'), 'utf8');
    okIf(t137.includes("examRulePack.js") && t137.includes("M112"));
    const t138 = fs.readFileSync(path.join(ROOT, 'scripts', 'test_138_exam_p1.js'), 'utf8');
    okIf(t138.includes("module: 'M112'"));
    okIf(!t138.includes("module: 'M006'"), '138 不应再有把合法 P2/字段模块当负例的旧断言');
  });

  realLog('\n结果：通过 ' + pass + ' / 失败 ' + fail + '（共 ' + (pass + fail) + '）');
  if (server) server.close();
  try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch (_) {}
  process.exit(fail ? 1 : 0);
})().catch((e) => { realLog('测试脚本异常：' + (e && e.stack || e)); if (server) server.close(); process.exit(1); });