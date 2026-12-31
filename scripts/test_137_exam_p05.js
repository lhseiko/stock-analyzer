// @test-scope: local
/**
 * scripts/test_137_exam_p05.js — 第 137 条 P0.5 单模块灰度：单测（0 业务模型调用）
 * 覆盖：出卷器样本/历史日 collectDate/重复行与估算标记；生产 24 份真实卷与清单；多卷 feed 绑定；错题集只读接口；
 *      EXAM_OUTSOURCE 短路（含隔离端口真起服务 POST 返回 409 不调模型）；徽标/降级；回滚；审计仅放行 M099；135 基线夹具。
 * 用法：node scripts/test_137_exam_p05.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execSync, spawn } = require('child_process');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const SANDBOX = path.join(ROOT, 'tmp', 'test-137-exam-' + process.pid);
const EXAM_DIR = path.join(SANDBOX, 'exam');
const FEED_DIR = path.join(SANDBOX, 'data', 'feed', 'exam');
const DATA_DIR = path.join(SANDBOX, 'data', 'exam');
for (const d of [EXAM_DIR, FEED_DIR, DATA_DIR]) fs.mkdirSync(d, { recursive: true });
fs.copyFileSync(path.join(ROOT, 'exam', 'fixtures', 'modules-135-p0.json'), path.join(EXAM_DIR, 'modules.json'));
fs.cpSync(path.join(ROOT, 'exam', 'templates'), path.join(EXAM_DIR, 'templates'), { recursive: true });
// 沙箱预置「已升 done_ext」台账：用于回滚验证（与生产真实台账隔离）
const SB_MODS = JSON.parse(fs.readFileSync(path.join(EXAM_DIR, 'modules.json'), 'utf8'));
const sbM099 = SB_MODS.modules.find((m) => m.moduleId === 'M099');
sbM099.state = 'done_ext'; sbM099.examId = 'M099-601318-20261221-aaaaaaaa'; sbM099.evidence = 'dialogue/137-单模块灰度/14-验收-Trae.md';
fs.writeFileSync(path.join(EXAM_DIR, 'modules.json'), JSON.stringify(SB_MODS, null, 2) + '\n');
process.env.SA_EXAM_DIR = EXAM_DIR; process.env.SA_EXAM_FEED_DIR = FEED_DIR; process.env.SA_EXAM_DATA_DIR = DATA_DIR;

const U = require('../lib/examUtil');
const E = require('../lib/examIngest');
const L = require('../lib/examLedger');
const F = require('../lib/feedIngest');
const M = require('../lib/examMistakes');
const G = require('../lib/examGate');
const routes = require('../lib/examRoutes');
const P = require('./exam_make_m099_papers');

const realLog = console.log;
let pass = 0, fail = 0;
function t(name, fn) {
  try { const note = fn(); pass += 1; realLog('  ✓ ' + name + (note !== undefined ? '  ' + (typeof note === 'string' ? note : JSON.stringify(note)) : '')); }
  catch (e) { fail += 1; realLog('  ✗ ' + name + ' → ' + (e && e.message || e)); }
}
function okIf(v, msg) { if (!v) throw new Error(msg || '期望为真'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || '不相等') + `：实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}`); }
function rejects(fn, code) { try { fn(); } catch (e) { if (code && !String(e.code || e.message).includes(code)) throw new Error('错误码不符：' + (e.code || e.message)); return; } throw new Error('应抛错但未抛'); }
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

realLog('== 第 137 条 P0.5 单模块灰度 单测 ==  node ' + process.version + '  沙箱 ' + path.relative(ROOT, SANDBOX) + '\n');

const PROD_EXAM = path.join(ROOT, 'exam');
const MANIFEST_FILE = path.join(PROD_EXAM, 'papers', 'specs', 'm099', '_manifest.json');
const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, 'exam', 'fixtures', 'modules-135-p0.json'), 'utf8'));

realLog('\n[A] 出卷器（样本选择 / 历史日 collectDate / 估算与缺失标记 / 真实卷 24 份）');
t('A1 8只×3交易日选样：重复行先去重、前收缺失跳过并记录；样本=24', () => {
  const wl = []; const fake = {};
  for (let i = 0; i < 8; i++) {
    const sym = '60000' + i; wl.push({ symbol: sym, name: '股' + i });
    fake[sym] = [
      { date: '2026-12-17', close: 10, open: 10, high: 11, low: 9, volume: 100, amount: 0, turnover: 0 },
      { date: '2026-12-18', close: 10.1, open: 10, high: 11, low: 9, volume: 100, amount: 0, turnover: 0 },
      { date: '2026-12-18', close: 99, open: 10, high: 11, low: 9, volume: 1, amount: 0, turnover: 0 }, // 重复行：只留首条
      { date: '2026-12-21', close: 10.2, open: 10, high: 11, low: 9, volume: 100, amount: 0, turnover: 0 },
      { date: '2026-12-22', close: 10.3, open: 10, high: 11, low: 9, volume: 100, amount: 0, turnover: 0 },
      { date: '2026-12-23', close: 10.4, open: 10, high: 11, low: 9, volume: 100, amount: 0, turnover: 0 },
      { date: '2026-12-24', close: 0, open: 10, high: 11, low: 9, volume: 100, amount: 0, turnover: 0 }, // 收盘缺失→跳过
    ];
  }
  const sel = P.selectPairs(wl, (s) => fake[s].map((x) => ({ ...x })), { count: 20 });
  eq(sel.mode, 'a'); eq(sel.sampleCount, 24); eq(sel.pairs[0].prev.close, 10.1, '重复行应留首条前收');
  okIf(sel.skipped.some((x) => x.reason === '收盘或前收缺失'), '收盘/前收缺失应记 skipped');
});
t('A2 回退 3只×7交易日：不足 20 时切 3×7=21；不足 20 如实返回样本数', () => {
  const wl = [1, 2, 3, 4].map((i) => ({ symbol: '60010' + i, name: '股' + i }));
  const fake = {};
  wl.forEach((w, idx) => {
    const arr = [];
    for (let d = 1; d <= 9; d++) {
      if (idx === 3 && d > 3) continue; // 第 4 只只有 3 天
      arr.push({ date: '2026-12-' + String(10 + d).padStart(2, '0'), close: 10 + d * 0.1, open: 10, high: 11, low: 9, volume: 100, amount: 0, turnover: 0 });
    }
    fake[w.symbol] = arr;
  });
  const sel = P.selectPairs(wl, (s) => fake[s].slice(), { count: 20 });
  eq(sel.mode, 'b'); eq(sel.sampleCount, 21, '不足 20 应回退 3只×7交易日=21');
  // 只有 2 只可用：回退 3×7 也凑不满 → 如实返回 14（<20，不伪造）
  const wl2 = wl.slice(0, 2);
  const sel2 = P.selectPairs(wl2, (s) => fake[s].slice(), { count: 20 });
  eq(sel2.sampleCount, 14); okIf(sel2.sampleCount < 20, '不足 20 应如实返回');
});
t('A3 历史日卷 collectDate=交易日：12-21 卷 TTL=2027-01-20 23:59:59；机器校验 pass；来源超窗拒收', () => {
  const m = manifest.papers.find((x) => x.symbol === '000783' && x.collectDate === '2026-12-21');
  okIf(m, '缺 000783 12-21 卷');
  eq(m.changePctExpected, 1.36); okIf(/^2027-01-20 23:59:59$/.test(m.validUntil), 'TTL 应按交易日算：' + m.validUntil);
  const text = fs.readFileSync(path.join(PROD_EXAM, m.paperFile), 'utf8');
  const paper = E.verifyPaper(text, { expectPath: path.join(PROD_EXAM, m.paperFile) });
  okIf(paper && paper.ok !== false);
  const ans = { examId: paper.paper.examId, fields: { conclusion: '当日震荡上行，量能一般。', points: ['收盘高于前收', '成交量较前日放大', '换手未提供不补'], risks: ['成交额未提供，判断受限', '仅单日快照，证据不足'], changePct: 1.36 }, sources: [{ field: 'changePct', url: 'https://quote.eastmoney.com/sz000783.html', date: '2026-12-21' }] };
  eq(E.checkAnswer(ans, { paper: paper.paper, collectDate: '2026-12-21' }).level, 'pass');
  ans.sources[0].date = '2026-12-17';
  eq(E.checkAnswer(ans, { paper: paper.paper, collectDate: '2026-12-21' }).level, 'reject');
});
t('A4 卷面口径：amount/turnover=0 写「未提供」；估算标记原样带出并标「推算」；写明未提供不得编造', () => {
  const m = manifest.papers.find((x) => x.symbol === '000783' && x.collectDate === '2026-12-21');
  const text = fs.readFileSync(path.join(PROD_EXAM, m.paperFile), 'utf8');
  okIf(text.includes('只提供以上快照，未提供不得编造') && text.includes('成交额：未提供') && text.includes('估算标记：amountEstimated=false'), '卷面缺缺失/估算标记');
  const rules = U.loadRules();
  const pair = { symbol: '000783', name: '测试股', date: '2026-12-21', bar: { date: '2026-12-21', open: 10, high: 10.5, low: 9.8, close: 10.2, volume: 1000, amount: 12345, turnover: 0, amountEstimated: true, turnoverEstimated: true }, prev: { date: '2026-12-18', close: 10 } };
  const sp = P.buildSpec(pair, rules, [pair.prev, pair.bar]).spec;
  okIf(sp.snapshot.includes('12345（推算）'), 'amountEstimated=true 应标推算');
  okIf(sp.snapshot.includes('换手率：未提供') && sp.snapshot.includes('turnoverEstimated=true'), 'turnover 缺失应与估算标记带出');
  eq(sp.examSchema.partialPolicy, 'reject'); eq(sp.window.kind, 'market'); eq(sp.ttl.kind, 'opinion');
});
t('A5 生产真实卷=24 份（8只×12-21/22/23）：卷可验、spec/脱敏审计/任务表/上传清单齐全、不写 feed', () => {
  eq(manifest.sampleCount, 24); eq(manifest.papers.length, 24);
  eq([...new Set(manifest.papers.map((p) => p.collectDate))].sort().join(','), '2026-12-21,2026-12-22,2026-12-23');
  eq(new Set(manifest.papers.map((p) => p.symbol)).size, 8);
  const rawTasks = JSON.parse(fs.readFileSync(path.join(PROD_EXAM, 'tasks.json'), 'utf8')).tasks;
  const tasks = {};
  for (const key of Object.keys(rawTasks)) { const pk = L.parseTaskKey(key); if (pk.takerPlatform === 'deepseek') tasks[pk.examId] = rawTasks[key]; }
  const queue = fs.readFileSync(path.join(PROD_EXAM, 'ledger', 'upload-queue.jsonl'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  for (const p of manifest.papers) {
    okIf(fs.existsSync(path.join(PROD_EXAM, p.paperFile)), '缺卷 ' + p.paperFile);
    okIf(fs.existsSync(path.join(PROD_EXAM, p.auditFile)), '缺脱敏审计 ' + p.auditFile);
    okIf(fs.existsSync(path.join(PROD_EXAM, p.specFile)), '缺 spec ' + p.specFile);
    eq(JSON.parse(fs.readFileSync(path.join(PROD_EXAM, p.auditFile), 'utf8')).privacyAudit.ok, true);
    const st = tasks[p.examId] && tasks[p.examId].status;
    okIf(['已出卷', '校验中', '已回填'].includes(st), '任务状态非法：' + p.examId + '=' + st);
    okIf(queue.some((q) => q.examId === p.examId && q.status === '待送卷' && q.paperSha256 === p.paperSha256), '上传清单缺 ' + p.examId);
    const feedFile = path.join(ROOT, 'data', 'feed', 'exam', 'M099', p.examId + '.json');
    if (fs.existsSync(feedFile)) {
      // 真实灰度启动后：有 feed 的卷必须已回填，且 feed 绑定本卷 symbol/collectDate、有对应阅卷 md（单阅未双核）
      eq(st, '已回填', '有 feed 但任务非已回填：' + p.examId);
      const fd = JSON.parse(fs.readFileSync(feedFile, 'utf8'));
      eq(fd.examId, p.examId); eq(fd.targetSlug, p.symbol); eq(fd.collectDate, p.collectDate);
      okIf(fs.existsSync(path.join(PROD_EXAM, 'reviews', 'M099', p.examId + '-qwen-a.md')), '有 feed 缺阅卷记录：' + p.examId);
    } else {
      okIf(st === '已出卷' || st === '校验中', '无 feed 的卷任务应为已出卷/校验中：' + p.examId + '=' + st);
    }
    const v = E.verifyPaper(fs.readFileSync(path.join(PROD_EXAM, p.paperFile), 'utf8'), { expectPath: path.join(PROD_EXAM, p.paperFile) });
    okIf(v && v.ok !== false);
  }
  eq(new Set(manifest.papers.map((p) => p.examId)).size, 24);
  const total = manifest.papers.reduce((a, b) => a + b.chars, 0);
  return { totalChars: total, avg: Math.round(total / 24), max: Math.max(...manifest.papers.map((p) => p.chars)) };
});

realLog('\n[B] 多卷 feed 绑定（H1）与只读接口');
const feeds = manifest.papers.slice(0, 4);
function normFor(p, over = {}) {
  const paperFile = path.join(PROD_EXAM, p.paperFile);
  const v = E.verifyPaper(fs.readFileSync(paperFile, 'utf8'), { expectPath: paperFile });
  const fields = { conclusion: '沙箱结论 ' + p.examId, points: ['要点1', '要点2', '要点3'], risks: ['风险1', '风险2'], changePct: p.changePctExpected };
  return Object.assign({ paper: v.paper, examId: p.examId, paperId: p.paperId, collectDate: p.collectDate, validUntil: p.validUntil, ingest: { ok: true, level: 'pass', examId: p.examId, normalized: fields, sources: [{ field: 'changePct', url: 'https://quote.eastmoney.com', date: p.collectDate }], ttl: { kind: 'opinion', validUntil: p.validUntil } }, review: { reviewMode: 'double', reviewers: ['workbuddy', 'doubao'], doublePass: true, dispute: false, result: 'pass', reviewRound: 1, stage: 'P1', singleReviewLabel: null } }, over);
}
const EXPIRED_P = manifest.papers[10]; // 与 feeds[0..3] 不重叠
let expiredExamId = null;
t('B1 findExamFeed 按 module+targetSlug+collectDate 绑定；同股不同日/不同股不串；同股同日多份取 ingestedAt 最新；无卷/过期/他股为 null', () => {
  for (const p of feeds) F.ingestExamFeed(normFor(p));
  const d0 = feeds[0].collectDate; const sym = feeds[0].symbol;
  const hit = F.findExamFeed('M099', sym, d0);
  eq(hit.examId, feeds[0].examId); eq(hit.expired, false);
  const dOther = feeds.find((p) => p.symbol === sym && p.collectDate !== d0);
  if (dOther) eq(F.findExamFeed('M099', sym, dOther.collectDate).examId, dOther.examId, '同日绑定错卷');
  eq(F.findExamFeed('M099', sym, '2026-12-18'), null);
  eq(F.findExamFeed('M099', '999999', d0), null);
  // 同股同日「多份」：直接落一份 ingestedAt 更新的通过 feed → 必须取最新
  const newestId = 'M099-' + sym + '-' + d0.replace(/-/g, '') + '-zzzzzzzz';
  const newestFile = path.join(FEED_DIR, 'M099', newestId + '.json');
  fs.writeFileSync(newestFile, JSON.stringify({ channel: 'exam', examId: newestId, module: 'M099', targetSlug: sym, collectDate: d0, validUntil: '2027-01-20 23:59:59', ingestedAt: '2099-01-01T00:00:00.000Z', ingestLevel: 'pass', fields: { conclusion: 'newest' }, review: { reviewMode: 'double', reviewers: ['workbuddy', 'doubao'], doublePass: true, dispute: false, result: 'pass', reviewRound: 1, stage: 'P1', singleReviewLabel: null } }));
  eq(F.findExamFeed('M099', sym, d0).examId, newestId, '同股同日多份应取 ingestedAt 最新');
  fs.unlinkSync(newestFile);
  const dates = F.listExamFeedDates('M099', sym); okIf(dates.includes(d0), 'availableDates 应含该交易日');
  // 过期卷
  const v = E.verifyPaper(fs.readFileSync(path.join(PROD_EXAM, EXPIRED_P.paperFile), 'utf8'), { expectPath: path.join(PROD_EXAM, EXPIRED_P.paperFile) });
  expiredExamId = EXPIRED_P.examId.replace(/-[0-9a-f]{8}$/, '-ttexpire');
  const old = normFor(EXPIRED_P, { examId: expiredExamId, validUntil: '2026-12-24 23:59:59' });
  old.paper = Object.assign({}, v.paper, { examId: expiredExamId });
  old.ingest = Object.assign({}, old.ingest, { examId: expiredExamId, ttl: { kind: 'opinion', validUntil: '2026-12-24 23:59:59' } });
  F.ingestExamFeed(old);
  const f = F.findExamFeed('M099', EXPIRED_P.symbol, EXPIRED_P.collectDate, new Date());
  okIf(f && f.expired === true && f.examId === expiredExamId, '到期卷应标 expired');
});
function startApi() {
  const app = express(); app.use(express.json()); app.use('/api/exam', routes);
  return new Promise((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve({ srv, base: 'http://127.0.0.1:' + srv.address().port })); });
}
let apiSrv = null;
async function apiTests() {
  apiSrv = await startApi();
  const B = apiSrv.base; const get = async (u) => { const r = await fetch(B + u); return { status: r.status, json: await r.json().catch(() => null) }; };
  const first = feeds[0];
  let r = await get('/api/exam/feed/M099/lookup?target=' + first.symbol + '&date=' + first.collectDate);
  eq(r.status, 200); eq(r.json.ok, true); eq(r.json.feed.examId, first.examId); okIf(Array.isArray(r.json.feed.fields.points));
  r = await get('/api/exam/feed/M099/lookup?target=' + first.symbol + '&date=2026-12-18');
  eq(r.status, 404); okIf(Array.isArray(r.json.availableDates) && r.json.availableDates.length >= 1, '404 应带 availableDates');
  eq((await get('/api/exam/feed/M099/lookup?target=../etc&date=2026-12-21')).status, 400);
  eq((await get('/api/exam/feed/M099/lookup?target=' + first.symbol + '&date=2026-02-30')).status, 400);
  eq((await get('/api/exam/feed/M09/lookup?target=' + first.symbol + '&date=2026-12-21')).status, 400);
  r = await get('/api/exam/feed/M099/lookup?target=' + EXPIRED_P.symbol + '&date=' + EXPIRED_P.collectDate);
  eq(r.status, 200); eq(r.json.expired, true); eq(r.json.feed.expired, true); eq(r.json.feed.fields, null);
  // 第 138 条 S1.4 负例：有效但未双阅通过 → 200 display:false / fields:null，不返回正文
  const singleId = 'M099-nondouble-' + Date.now();
  fs.writeFileSync(path.join(FEED_DIR, 'M099', singleId + '.json'), JSON.stringify({ channel: 'exam', examId: singleId, module: 'M099', targetSlug: first.symbol, collectDate: '2026-12-17', validUntil: '2027-01-20 23:59:59', ingestedAt: '2099-01-02T00:00:00.000Z', ingestLevel: 'pass', fields: { conclusion: 'single should hide' }, review: { reviewMode: 'single', reviewers: ['qwen-a'], result: 'pass' } }));
  r = await get('/api/exam/feed/M099/lookup?target=' + first.symbol + '&date=2026-12-17');
  eq(r.status, 200); eq(r.json.ok, true); eq(r.json.expired, false); eq(r.json.display, false); eq(r.json.reason, 'review_not_double_pass'); eq(r.json.feed.fields, null);
  // 错题接口
  M.appendMistake({ examId: first.examId, module: 'M099', field: 'conclusion', type: '格式错', reason: '超长', disposition: '重发' });
  M.appendMistake({ examId: first.examId, module: 'M099', field: 'changePct', type: '数据错', reason: '不闭合', by: 'qwen-a' });
  M.appendMistake({ examId: 'M010-000001-20261221-deadbeef', module: 'M010', field: 'x', type: '跑题', reason: '沙箱干扰项', by: 'qwen-a' });
  r = await get('/api/exam/mistakes?module=M099');
  eq(r.status, 200); eq(r.json.ok, true); eq(r.json.readonly, true); eq(r.json.count, 2);
  okIf(r.json.list.every((m) => m.module === 'M099'), '只返回 M099'); okIf(Array.isArray(r.json.freq) && Array.isArray(r.json.highFreq));
  okIf(r.json.caliber.last30d.includes('近 30 天=最近 30 天内不同错题 key 数') && r.json.caliber.percent.includes('20% 为全量 key 占比') && r.json.caliber.percent.includes('不同错题 key 数'), '口径文案须一致（近 30 天=不同错题 key 数；20% 全量 key 占比）');
  okIf(!/≥3 次|3 次\/30 天|发生 3 次/.test(JSON.stringify(r.json.caliber)), '口径文案不得再写“次数”歧义（应写不同错题 key 数）');
  r = await get('/api/exam/mistakes?module=M010'); eq(r.status, 200); okIf(r.json.list.every((m) => m.module === 'M010'));
  eq((await get('/api/exam/mistakes?module=BAD')).status, 400);
  eq((await get('/api/exam/mistakes')).status, 400);
  eq((await get('/api/exam/mistakes?module=M099%3Bdrop')).status, 400);
  eq((await fetch(B + '/api/exam/mistakes?module=M099', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 404, '不得提供写接口');
  // 开关 & /modules
  process.env.EXAM_OUTSOURCE = 'on';
  r = await get('/api/exam/modules'); eq(r.json.outsource, true); okIf(!('M099' in r.json.feed), '/modules 不得给 M099 下发模块级单 feed');
  eq((await get('/api/exam/config')).json.outsource, true);
  process.env.EXAM_OUTSOURCE = 'off';
  eq((await get('/api/exam/config')).json.outsource, false);
  delete process.env.EXAM_OUTSOURCE;
}

realLog('\n[C] EXAM_OUTSOURCE 开关与本地生成短路');
t('C1 examGate：默认 off；on/1/ON 为 on；v17 M099 本地链恒停用', () => {
  eq(G.outsourceOn({}), false); eq(G.outsourceOn({ EXAM_OUTSOURCE: 'off' }), false); eq(G.outsourceOn({ EXAM_OUTSOURCE: 'on' }), true); eq(G.outsourceOn({ EXAM_OUTSOURCE: '1' }), true); eq(G.outsourceOn({ EXAM_OUTSOURCE: 'ON' }), true);
  eq(G.shortCircuitLocalM099({ EXAM_OUTSOURCE: 'on' }), true); eq(G.shortCircuitLocalM099({ EXAM_OUTSOURCE: 'off' }), true);
  eq(G.m099LocalEnabled(), false); eq(G.localAiBlocked('M099'), true);
});
t('C2 入口静态守卫：server.js 5 处 + 前端按钮短路 + 只读错题块', () => {
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const n = (srv.match(/shortCircuitLocalM099\(\)/g) || []).length; okIf(n >= 5, 'server.js 短路点不足 5：' + n);
  okIf(/code: 'EXAM_OUTSOURCE_ON'/.test(srv), 'POST /run 应返回 EXAM_OUTSOURCE_ON');
  okIf(/async function refreshOutdatedReview[\s\S]{0,500}shortCircuitLocalM099\(\)/.test(srv), 'GET 自动刷新缺短路');
  okIf(/slot\.kind === 'stock_pool'[\s\S]{0,260}shortCircuitLocalM099\(\)/.test(srv) && /slot\.kind === 'stock_watchlist'[\s\S]{0,260}shortCircuitLocalM099\(\)/.test(srv), '定时批量缺短路');
  okIf(/跳过启动补偿批量生成/.test(srv), '启动补偿缺短路');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'stockReviewUI.js'), 'utf8');
  // 第 155 条 v17：M099 本地生成已删除，按钮只刷新外部答案或空态，不再 POST 本地生成
  okIf(/async function runToday\(\)[\s\S]{0,1400}loadM099Feed\(symbol, targetDate\);\s*return;/.test(ui), '前端按钮 v17 短路缺：runToday 应只刷新外部答案并 return');
  okIf(!/fetch\([^)]*\/api\/stock-review\/[^)]*\/run/.test(ui), 'v17 前端不得再 POST 本地生成 /run');
  okIf(/if \(!state\.examOutsource\) \{ hideExamFeed\(\);/.test(ui), '前端 off 应隐藏外部块');
  okIf(/\/api\/exam\/feed\/M099\/lookup\?target=/.test(ui) && /\/api\/exam\/mistakes\?module=M099/.test(ui), '前端应调用 lookup 与 mistakes');
  okIf(/aria-readonly="true"/.test(ui) && !/appendMistake|mistakes\.jsonl/.test(ui), '错题块须只读');
  okIf(ui.includes('近 30 天不同错题 key 数') && !/近 30 天 ≥3 次|30 天内发生 3 次/.test(ui), '错题块高频阈值文案须为不同错题 key 数口径');
  okIf(!/近 30 天 ≥3 次|30 天内发生 3 次/.test(fs.readFileSync(path.join(ROOT, 'lib', 'examMistakes.js'), 'utf8')), 'examMistakes 派生文案不得再写次数歧义');
  okIf(/data-exam-degraded/.test(fs.readFileSync(path.join(ROOT, 'public', 'js', 'examBadge.js'), 'utf8')), '徽标须写 data-exam-degraded');
});

realLog('\n[D] 徽标 / 降级（vm 加载 examBadge.js + 极简 DOM 桩）');
function makeEl(tag) {
  return { tagName: String(tag).toUpperCase(), attrs: {}, children: [], parentElement: null, className: '', textContent: '', title: '', hidden: false, id: '', offsetParent: null,
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    removeAttribute(k) { delete this.attrs[k]; }, appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((x) => x !== this); },
    cloneNode() { const c = makeEl(this.tagName); c.className = this.className; c.textContent = this.textContent; return c; },
    getClientRects() { return [{ width: 10, height: 10 }]; },
    closest(sel) { let n = this; while (n) { if (matchSel(n, sel)) return n; n = n.parentElement; } return null; },
    querySelector(sel) { return qsa(this, sel)[0] || null; },
    querySelectorAll(sel) { return qsa(this, sel); },
  };
}
function matchSel(el, sel) {
  return String(sel).split(',').some((s) => {
    s = s.trim().replace(/^:scope\s*>\s*/, '');
    if (s.startsWith('.')) return (' ' + el.className + ' ').includes(' ' + s.slice(1).split('[')[0] + ' ');
    if (s === 'h3') return el.tagName === 'H3';
    if (s === '.sr-wrap') return (' ' + el.className + ' ').includes(' sr-wrap ');
    return false;
  });
}
function qsa(root, sel) {
  const out = []; const seen = new Set();
  const walk = (n, depth) => {
    for (const c of n.children) {
      for (const raw of String(sel).split(',')) {
        const part = raw.trim(); const direct = /^:scope\s*>/.test(part); if (direct && depth > 0) continue;
        const s = part.replace(/^:scope\s*>\s*/, '');
        let m = true;
        if (s.includes('.exam-badge')) m = (' ' + c.className + ' ').includes(' exam-badge ');
        else if (s.includes('.sr-wrap')) m = (' ' + c.className + ' ').includes(' sr-wrap ');
        else if (s === 'h3' || s.endsWith(' h3')) m = c.tagName === 'H3';
        else if (s.includes('score-label')) m = (' ' + c.className + ' ').includes(' score-label ');
        else m = false;
        const idm = s.match(/\[data-module-id="([^"]+)"\]/); if (idm && c.getAttribute('data-module-id') !== idm[1]) m = false;
        if (m && !seen.has(c)) { seen.add(c); out.push(c); }
      }
      walk(c, depth + 1);
    }
  };
  walk(root, 0); return out;
}
function loadBadge() {
  const wrap = makeEl('div'); wrap.className = 'sr-wrap'; wrap.id = 'srWrap';
  const h3 = makeEl('h3'); h3.className = 'sr-module-title'; h3.setAttribute('data-module-id', 'M099'); h3.textContent = '每日复盘';
  wrap.appendChild(h3);
  const docEl = makeEl('html');
  const document = { readyState: 'loading', documentElement: docEl, body: makeEl('body'),
    addEventListener() {}, querySelector(sel) { if (/h3\[data-module-id="M099"\]/.test(sel)) return h3; return null; }, querySelectorAll() { return []; }, createElement(tag) { return makeEl(tag); } };
  const sandbox = { window: {}, document, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout };
  sandbox.window = sandbox; sandbox.window.document = document;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public', 'js', 'examBadge.js'), 'utf8'), sandbox);
  const EB = sandbox.window.ExamBadge; okIf(EB && typeof EB.applyM099Lookup === 'function', 'examBadge 未导出 applyM099Lookup');
  EB.state.modules = [{ moduleId: 'M099', state: 'done_ext', titleAnchor: '#tab-stockreview h3[data-module-id="M099"]', anchorKind: 'js-h3' }];
  return { EB, wrap, h3, docEl };
}
t('D1 M099 徽标按 symbol/date feed 决定：有 feed=「外」+data-origin=ext；无 feed/过期=降级 local+data-exam-degraded=1；不串其他模块', () => {
  const { EB, wrap } = loadBadge();
  EB.state.outsource = true;
  EB.applyM099Lookup({ target: '601318', date: '2026-12-21', feed: { examId: feeds[0].examId, expired: false, fields: {}, review: { reviewMode: 'double', reviewers: ['workbuddy', 'doubao'], doublePass: true, dispute: false, result: 'pass', reviewRound: 1, reviewPass: true } } });
  eq(wrap.getAttribute('data-origin'), 'ext'); eq(wrap.getAttribute('data-exam-degraded'), null);
  const badges = wrap.querySelectorAll('.exam-badge'); eq(badges.length, 1); eq(badges[0].textContent, '外'); eq(badges[0].getAttribute('data-module-id'), 'M099');
  eq(EB.state.report.doneExt, 1);
  EB.applyM099Lookup({ target: '601318', date: '2026-12-25', feed: null });
  eq(wrap.getAttribute('data-origin'), 'local'); eq(wrap.getAttribute('data-exam-degraded'), '1'); eq(wrap.querySelectorAll('.exam-badge').length, 0);
  EB.applyM099Lookup({ target: '601318', date: '2026-12-21', feed: { examId: feeds[0].examId, expired: true, fields: null } });
  eq(wrap.getAttribute('data-exam-degraded'), '1'); eq(wrap.getAttribute('data-origin'), 'local'); eq(wrap.querySelectorAll('.exam-badge').length, 0);
  EB.applyM099Lookup({ target: '601318', date: '2026-12-21', feed: { examId: feeds[0].examId, expired: false, fields: {}, review: { reviewMode: 'double', reviewers: ['workbuddy', 'doubao'], doublePass: true, dispute: false, result: 'pass', reviewRound: 1, reviewPass: true } } });
  eq(wrap.getAttribute('data-origin'), 'ext'); eq(wrap.getAttribute('data-exam-degraded'), null); eq(wrap.querySelectorAll('.exam-badge').length, 1);
  return { origin: wrap.getAttribute('data-origin') };
});
t('D2 两阶段边界：M099=partial 不标外；EXAM_OUTSOURCE=off 时 done_ext 也不标外（降级本地）', () => {
  const { EB, wrap } = loadBadge();
  EB.state.modules[0].state = 'partial'; EB.state.outsource = true;
  EB.applyM099Lookup({ target: '601318', date: '2026-12-21', feed: { examId: 'x', expired: false, fields: {} } });
  eq(wrap.getAttribute('data-origin'), 'none'); eq(wrap.querySelectorAll('.exam-badge').length, 0);
  EB.state.modules[0].state = 'done_ext'; EB.state.outsource = false;
  EB.applyM099Lookup({ target: '601318', date: '2026-12-21', feed: { examId: 'x', expired: false, fields: {} } });
  eq(wrap.getAttribute('data-origin'), 'local'); eq(wrap.getAttribute('data-exam-degraded'), '1'); eq(wrap.querySelectorAll('.exam-badge').length, 0);
});

realLog('\n[E] 回滚 / 审计策略 / 135 基线夹具 / 限额回填');
t('E1 回滚（沙箱）：done_ext → partial 成功、replayStateLog==当前 state；feed 文件保留供审计', () => {
  eq(L.getModuleState('M099').state, 'done_ext');
  L.setModuleState('M099', 'partial', { examId: sbM099.examId, evidence: 'dialogue/137-单模块灰度/14-验收-Trae.md', by: '豆包', reason: 'P0.5 rollback sandbox' });
  eq(L.getModuleState('M099').state, 'partial');
  const rep = L.replayStateLog(); eq(rep.states.M099, 'partial');
  okIf(fs.existsSync(path.join(FEED_DIR, 'M099', feeds[0].examId + '.json')), '回滚不得删 feed 文件');
});
t('E2 审计策略（沙箱镜像）：M099 + 规则包 P2 card_ext 可 done_ext；未登记模块拒绝；M006 非法 extRead 拒绝', () => {
  const sb = path.join(SANDBOX, 'audit-mirror'); fs.mkdirSync(path.join(sb, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(sb, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(sb, 'public', 'js'), { recursive: true });
  fs.mkdirSync(path.join(sb, 'exam', 'audit'), { recursive: true });
  fs.mkdirSync(path.join(sb, 'dialogue', '135-试卷化方案'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'audit_modules.js'), path.join(sb, 'scripts', 'audit_modules.js'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'gen_modules_doc.js'), path.join(sb, 'scripts', 'gen_modules_doc.js'));
  fs.copyFileSync(path.join(ROOT, 'lib', 'localDate.js'), path.join(sb, 'lib', 'localDate.js'));
  fs.copyFileSync(path.join(ROOT, 'lib', 'examRulePack.js'), path.join(sb, 'lib', 'examRulePack.js'));
  fs.mkdirSync(path.join(sb, 'exam', 'rules'), { recursive: true });
  for (const f of fs.readdirSync(path.join(ROOT, 'exam', 'rules'))) if (f.endsWith('.json')) fs.copyFileSync(path.join(ROOT, 'exam', 'rules', f), path.join(sb, 'exam', 'rules', f));
  for (const f of fs.readdirSync(path.join(ROOT, 'public'))) if (/\.html$/i.test(f)) fs.copyFileSync(path.join(ROOT, 'public', f), path.join(sb, 'public', f));
  for (const f of fs.readdirSync(path.join(ROOT, 'public', 'js'))) if (f.endsWith('.js')) fs.copyFileSync(path.join(ROOT, 'public', 'js', f), path.join(sb, 'public', 'js', f));
  const docRel = path.join('dialogue', '135-试卷化方案', '02-附录A-全量模块归类表.md');
  fs.copyFileSync(path.join(ROOT, docRel), path.join(sb, docRel));
  const mk = (mods) => fs.writeFileSync(path.join(sb, 'exam', 'modules.json'), JSON.stringify(mods, null, 2));
  const regen = () => execSync('node scripts/gen_modules_doc.js', { cwd: sb, stdio: 'pipe' });
  const runAudit = () => { try { execSync('node scripts/audit_modules.js', { cwd: sb, stdio: 'pipe' }); return { ok: true, out: '' }; } catch (e) { return { ok: false, out: String((e.stdout || '') + (e.stderr || '')) }; } };
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'exam', 'fixtures', 'modules-135-p0.json'), 'utf8'));
  mk(base); regen(); let r = runAudit(); okIf(r.ok, '基线夹具应 PASS：' + r.out.slice(-300));
  const plus = JSON.parse(JSON.stringify(base)); const m099 = plus.modules.find((m) => m.moduleId === 'M099'); m099.state = 'done_ext'; m099.examId = 'M099-601318-20261223-aaaaaaaa'; m099.evidence = 'dialogue/137-单模块灰度/14-验收-Trae.md';
  mk(plus); regen(); r = runAudit(); okIf(r.ok, '仅 M099=done_ext（+再生附录）应 PASS：' + r.out.slice(-300));
  const noEv = JSON.parse(JSON.stringify(plus)); noEv.modules.find((m) => m.moduleId === 'M099').evidence = null; mk(noEv); r = runAudit(); okIf(!r.ok && /evidence/.test(r.out), '缺 evidence 应 FAIL');
  const other = JSON.parse(JSON.stringify(base)); const m112 = other.modules.find((m) => m.moduleId === 'M112'); m112.state = 'done_ext'; m112.examId = 'x'; m112.evidence = 'dialogue/141-试卷化P2/14-验收-Trae.md';
  mk(other); regen(); r = runAudit(); okIf(!r.ok && /不在 done_ext 白名单/.test(r.out), '未登记模块 done_ext 必须 FAIL：' + r.out.slice(-300));
  const pOK = JSON.parse(JSON.stringify(base)); const m010 = pOK.modules.find((m) => m.moduleId === 'M010'); m010.state = 'done_ext'; m010.examId = 'M010-MKT-ALL-20261227-aaaaaaaa'; m010.evidence = 'dialogue/141-试卷化P2/14-验收-Trae.md';
  mk(pOK); regen(); r = runAudit(); okIf(r.ok, 'P2 规则包 M010=done_ext（带 examId+141 evidence）应 PASS：' + r.out.slice(-300));
  const f6 = JSON.parse(JSON.stringify(plus)); const m006 = f6.modules.find((m) => m.moduleId === 'M006'); m006.fieldApprovals = Object.assign({}, m006.fieldApprovals, { extRead: { status: 'approved', examId: 'x' } });
  mk(f6); regen(); r = runAudit(); okIf(!r.ok && /M006/.test(r.out), 'M006 extRead 缺字段必须 FAIL');
  // 回滚预案：M099 从 done_ext 退回 partial → 再生附录 → audit 通过（撤「外」后策略仍放行 partial）
  const back = JSON.parse(JSON.stringify(plus)); const bm = back.modules.find((m) => m.moduleId === 'M099'); bm.state = 'partial'; bm.examId = null; bm.evidence = null;
  mk(back); regen(); r = runAudit(); okIf(r.ok, '回滚 partial + 再生附录后 audit 应 PASS：' + r.out.slice(-300));
  return { mirror: path.relative(ROOT, sb) };
});
t('E3 135 基线改用冻结夹具；生产 P2 规则包模块与 M099 可变、其余 state 与夹具一致；字段级仍 mixed；版本串一致', () => {
  const t135 = fs.readFileSync(path.join(ROOT, 'scripts', 'test_135_exam_p0.js'), 'utf8'); okIf(/modules-135-p0\.json/.test(t135), 'test_135 未改用夹具');
  okIf(/modules-135-p0\.json/.test(fs.readFileSync(path.join(ROOT, 'scripts', 'exam_vertical_slice.js'), 'utf8')), '垂直切片未改用夹具');
  const prod = JSON.parse(fs.readFileSync(path.join(ROOT, 'exam', 'modules.json'), 'utf8'));
  eq(prod.modules.length, 123); eq(FIXTURE.modules.length, 123);
  const fx = new Map(FIXTURE.modules.map((m) => [m.moduleId, m]));
  const changed = prod.modules.filter((m) => m.state !== fx.get(m.moduleId).state).map((m) => m.moduleId);
  const RP = require('../lib/examRulePack');
  okIf(changed.every((id) => id === 'M099' || RP.isP2Module(id)), '除 M099 与 P2 规则包模块外不得改动 state：' + changed.join(','));
  for (const id of ['M006', 'M015']) { const pm6 = prod.modules.find((m) => m.moduleId === id); okIf(pm6.state === 'mixed', id + ' 必须保持 mixed'); }
  const pm = prod.modules.find((m) => m.moduleId === 'M099'); okIf(['partial', 'done_ext'].includes(pm.state), 'M099 state 非法：' + pm.state);
  if (pm.state === 'done_ext') okIf(pm.examId && /^dialogue\/(137-单模块灰度|138-复盘转正式)\/14-验收-Trae\.md$/.test(String(pm.evidence)), 'done_ext 须带代表 examId 且 evidence 指 137/138 的 14-验收-Trae.md');
  eq(fx.get('M006').fieldApprovals.extRead, null); eq(fx.get('M015').fieldApprovals.extRead, null);
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'); const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const ver = (srv.match(/const APP_VERSION = '([^']+)'/) || [])[1];
  okIf(ver && html.includes('js/examBadge.js?v=' + ver) && html.includes('js/stockReviewUI.js?v=' + ver), '前端版本串应与 APP_VERSION 一致：' + ver);
  okIf(/FRONTEND_BUST_FILES[\s\S]{0,1200}\/js\/examBadge\.js/.test(srv), 'FRONTEND_BUST_FILES 缺 examBadge.js');
  return { appVersion: ver, m099: pm.state };
});
t('E4 限额回填：exam-rules.json 保留 source/asOf；limits 为 null 时须写明原因与证据（不编造数值）', () => {
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'exam-rules.json'), 'utf8'));
  for (const id of ['deepseek', 'qwen']) {
    const p = rules.platforms.find((x) => x.id === id); okIf(p, '缺平台 ' + id);
    okIf(p.source && p.asOf, id + ' 缺 source/asOf');
    const lim = p.limits || {};
    for (const k of ['filesPerMessage', 'charsPerMessage']) {
      const v = lim[k];
      if (v == null) { okIf(p.limitsStatus && /未实测/.test(p.limitsStatus), id + ' 限额为空须写明未实测原因'); okIf(p.limitsProbe && p.limitsProbe.reason && p.limitsProbe.evidence, id + ' 缺 limitsProbe 原因/证据'); }
      else okIf(Number.isFinite(v) && v > 0, id + '.' + k + ' 数值非法');
    }
  }
});

realLog('\n[F] state-log 重放与接口 / 隔离端口实跑');
t('F1 生产 state-log 重放 == 当前 modules.json 的 state（只经 setModuleState 写）', () => {
  const prod = JSON.parse(fs.readFileSync(path.join(ROOT, 'exam', 'modules.json'), 'utf8'));
  // 重放口径同 lib/examLedger.replayStateLog：prepare 提供 to，commit 才生效（同一 txnId 必须有 commit 行）；无 commit 的模块保持 P0 夹具初始 state
  const rows = U.readJsonl(path.join(PROD_EXAM, 'state-log.jsonl'));
  const committed = new Set(rows.filter((r) => r && r.phase === 'commit' && r.txnId).map((r) => r.txnId));
  const st = new Map(FIXTURE.modules.map((m) => [m.moduleId, m.state]));
  for (const r of rows) if (r && r.phase === 'prepare' && r.scope === 'module' && r.moduleId && r.to && committed.has(r.txnId)) st.set(r.moduleId, r.to);
  for (const m of prod.modules) eq(m.state, st.get(m.moduleId), '重放不一致：' + m.moduleId);
  return { stateLogRows: rows.length, commits: rows.filter((r) => r.phase === 'commit' && r.scope === 'module').length };
});

(async () => {
  try { await apiTests(); pass += 1; realLog('  ✓ B2 只读接口（真实 express 路由）：lookup 绑定/404 带可选日期/400 校验/过期标记；mistakes 仅本模块+400+无写接口；/modules 不给 M099 单 feed'); }
  catch (e) { fail += 1; realLog('  ✗ B2 只读接口 → ' + (e && e.message || e)); }
  try {
    const port = 3370 + (process.pid % 60);
    const env = Object.assign({}, process.env, { PORT: String(port), EXAM_OUTSOURCE: 'on', SA_NO_BG_AI: '1', SA_NO_MUSE_HELPER: '1', SA_NO_SERVER_MARKERS: '1', SA_NO_AUTO_OPEN: '1', SA_NO_SECRETARY_DAEMON: '1', SA_EXAM_DIR: EXAM_DIR, SA_EXAM_FEED_DIR: FEED_DIR, SA_EXAM_DATA_DIR: DATA_DIR });
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = ''; child.stdout.on('data', (d) => { logs += d.toString(); }); child.stderr.on('data', (d) => { logs += d.toString(); });
    const base = 'http://127.0.0.1:' + port;
    try {
      const t0 = Date.now(); let up = false;
      while (Date.now() - t0 < 45000) {
        try { const r = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1500) }); if (r.status === 200) { up = true; break; } } catch (e) { /* retry */ }
        await new Promise((r) => setTimeout(r, 300));
      }
      if (!up) throw new Error('隔离服务未在 45s 起来；日志尾部：' + logs.slice(-500).replace(/\s+/g, ' '));
      const p0 = Date.now();
      const r = await fetch(base + '/api/stock-review/601318/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date: '2026-12-25', force: true }) });
      const j = await r.json();
      eq(r.status, 409); eq(j.code, 'EXAM_OUTSOURCE_ON'); okIf(Date.now() - p0 < 5000, '应瞬时返回（未调模型）');
      const cfg = await (await fetch(base + '/api/exam/config')).json(); eq(cfg.outsource, true);
      const lk = await (await fetch(base + '/api/exam/feed/M099/lookup?target=' + feeds[0].symbol + '&date=' + feeds[0].collectDate)).json(); eq(lk.ok, true); eq(lk.feed.examId, feeds[0].examId);
      const mk = await (await fetch(base + '/api/exam/mistakes?module=M099')).json(); eq(mk.ok, true); okIf(mk.list.every((x) => x.module === 'M099'));
      eq((await fetch(base + '/api/exam/mistakes?module=oops')).status, 400);
      eq((await fetch(base + '/api/exam/mistakes?module=M099', { method: 'POST' })).status, 404);
      const mods = await (await fetch(base + '/api/exam/modules')).json(); okIf(!('M099' in mods.feed), 'modules 不得带 M099 feed');
      const html = await (await fetch(base + '/')).text(); okIf(html.includes('examBadge.js?v=20261229a'), '首页应下发最新 examBadge 版本串');
      pass += 1; realLog('  ✓ C3 隔离端口真起服务（EXAM_OUTSOURCE=on，端口 ' + port + '）：POST /run → 409 EXAM_OUTSOURCE_ON 用时 ' + (Date.now() - p0) + 'ms；lookup/mistakes/config/modules/首页版本串正常');
    } finally {
      try { child.kill('SIGTERM'); } catch (e) { /* noop */ }
      await new Promise((rs) => { child.once('exit', rs); setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* noop */ } rs(); }, 3000); });
    }
  } catch (e) { fail += 1; realLog('  ✗ C3 隔离端口真起服务 → ' + (e && e.message || e)); }
  try {
    // D3（返工补测）：3 次失败回退等价路径 —— 同一股/日连续 3 次 lookup 失败（对应同卷 3 次重发均失败，单阅/外部答案无可用结果），
    // 前端真实 loadM099Feed 每次只隐藏外部块并通知徽标降级，不抛错、不调本地生成/任何模型；已有本地缓存原样保留，无缓存为空态。
    const els = { srExamFeed: { hidden: true, innerHTML: '' }, srCard: { innerHTML: '<div class="sr-cache">local cache</div>' }, srRun: { disabled: false, title: '' }, srStatus: { textContent: '' }, srMistakes: { innerHTML: '' } };
    const document = { getElementById(id) { return els[id] || null; }, createElement(tag) { return makeEl(tag); }, head: { appendChild() {} }, addEventListener() {} };
    const badgeCalls = []; const calls = [];
    const fetchStub = async (url, opts) => {
      calls.push({ url: String(url), method: (opts && opts.method) || 'GET' });
      if (String(url) === '/api/exam/config') return { ok: true, json: async () => ({ outsource: true }) };
      throw new Error('simulated lookup failure');
    };
    const sandbox = { window: {}, document, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, fetch: fetchStub, encodeURIComponent };
    sandbox.window = sandbox; sandbox.window.document = document;
    sandbox.window.ExamBadge = { applyM099Lookup(x) { badgeCalls.push(x); } };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public', 'js', 'stockReviewUI.js'), 'utf8'), sandbox);
    const T = sandbox.window.StockReviewUI && sandbox.window.StockReviewUI.__test;
    okIf(T && typeof T.loadM099Feed === 'function' && typeof T.loadExamConfig === 'function', 'stockReviewUI 未导出测试入口');
    eq(await T.loadExamConfig(), true, 'config on 应解析为 true');
    for (let i = 1; i <= 3; i++) {
      const r = await T.loadM099Feed('601318', '2026-12-21');
      eq(r, null, '第 ' + i + ' 次失败应返回 null');
      eq(els.srExamFeed.hidden, true, '第 ' + i + ' 次失败应隐藏外部块');
      eq(els.srExamFeed.innerHTML, '', '第 ' + i + ' 次失败外部块不得残留旧内容');
      eq(T.state.symbol, null, 'loadM099Feed 不得串改当前股票');
    }
    eq(els.srCard.innerHTML, '<div class="sr-cache">local cache</div>', '已有本地缓存应原样保留（不报错）');
    okIf(badgeCalls.length === 3 && badgeCalls.every((c) => c.feed === null && c.target === '601318' && c.date === '2026-12-21'), '3 次失败均应按同股/日通知徽标降级');
    eq(els.srRun.disabled, true, 'on 模式按钮应保持停用');
    const lookups = calls.filter((c) => c.url.includes('/api/exam/feed/M099/lookup?'));
    eq(lookups.length, 3, '应连续只读查询 3 次（同股同日）');
    okIf(lookups.every((c) => c.url.includes('target=601318') && c.url.includes('date=2026-12-21') && c.method === 'GET'), '3 次均必须是同一股/日的 GET lookup');
    okIf(!calls.some((c) => /\/run|bailian|dashscope|qwen|deepseek|\/api\/ai/i.test(c.url)), '3 次失败回退不得调用本地生成或任何模型');
    pass += 1; realLog('  ✓ D3 3 次失败回退等价路径（真实 stockReviewUI.loadM099Feed）：同一股/日连续 3 次 lookup 失败 → 外部块隐藏、本地缓存保留、徽标降级 3 次、不抛错、不调本地生成/模型');
  } catch (e) { fail += 1; realLog('  ✗ D3 3 次失败回退等价路径 → ' + (e && e.message || e)); }
  realLog(`\n== 结果：通过 ${pass} / 失败 ${fail} ==`);
  try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch (e) { /* Windows 句柄偶发，保留 tmp 供排查 */ }
  process.exit(fail ? 1 : 0);
})();