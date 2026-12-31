/**
 * scripts/exam_make_m099_papers.js — 第 137 条 P0.5 单模块灰度：M099 真实卷出卷器（0 模型）
 * 复用 scripts/exam_make_paper.js 的 makePaper/writePaper（不改其算法）；快照只用 lib/dailyBars.readBars（H9）。
 * 样本规则（07 §4.3 S1 / H4）：
 *   - 首选 8 只自选股 × 最近 3 个「8 只都有数据且有前收」的交易日 = 24 份；
 *   - 不足 20 份时回退 3 只 × 7 交易日 = 21 份；
 *   - 仍不足 20 份则如实报不足（由灰报记「不达标」）。
 * 产出：exam/papers/specs/m099/M099-<symbol>-<YYYYMMDD>.json、exam/papers/M099/<examId>.md、
 *       exam/audit/<examId>-export.json、exam/ledger/upload-queue.jsonl（待送卷清单）、exam/tasks.json（已出卷）。
 * 不写 feed、不改台账 state、不调模型、不手改 modules.json/附录A。
 * 用法：node scripts/exam_make_m099_papers.js [--dry]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const U = require('../lib/examUtil');
const E = require('../lib/examIngest');
const L = require('../lib/examLedger');
const { makePaper, writePaper } = require('./exam_make_paper');

const ROOT = path.join(__dirname, '..');
const SPEC_DIR = path.join(U.PATHS.examDir, 'papers', 'specs', 'm099');
const QUEUE_FILE = path.join(U.PATHS.ledger, 'upload-queue.jsonl');
const MANIFEST = path.join(SPEC_DIR, '_manifest.json');
const SAMPLE_MODE = { a: { symbols: 8, days: 3, label: '8只×3交易日' }, b: { symbols: 3, days: 7, label: '3只×7交易日' } };

function toYmd(d) { return String(d).replace(/-/g, ''); }
function round2(n) { return Math.round(n * 100) / 100; }
function roundVol(v) { return Math.round(Number(v) || 0); }
function fmtNum(n) { return (Math.round(n * 100) / 100).toString(); }

/** 按 readBars 输出去重：readBars 已按 date 升序且同日已仲裁；此处只去掉重复 date 行（保留首条）并建索引 */
function indexBars(bars) {
  const out = []; const seen = new Set();
  for (const b of (bars || [])) {
    if (!b || !b.date || seen.has(b.date)) continue;
    seen.add(b.date); out.push(b);
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return out;
}

/**
 * 选样本：watchlist=[{symbol,name}]；readBars(symbol,count)=Array（lib/dailyBars.readBars）
 * 返回 {mode, label, pairs:[{symbol,name,date,bar,prev}], skipped:[{symbol,date,reason}], sampleCount}
 */
function selectPairs(watchlist, readBars, opts = {}) {
  const symbols = (watchlist || []).map((w) => ({ symbol: String(w.symbol || w.code || ''), name: String(w.name || '') })).filter((x) => x.symbol);
  const skipped = [];
  const bySym = {};
  for (const s of symbols) {
    let bars = [];
    try { bars = indexBars(readBars(s.symbol, opts.count || 120)); } catch (e) { skipped.push({ symbol: s.symbol, date: null, reason: 'readBars 失败：' + (e && e.message) }); }
    const validDates = [];
    for (let i = 1; i < bars.length; i++) {
      const b = bars[i]; const p = bars[i - 1];
      if (!b.close || !p.close) { skipped.push({ symbol: s.symbol, date: b.date, reason: '收盘或前收缺失' }); continue; }
      validDates.push({ date: b.date, bar: b, prev: p });
    }
    bySym[s.symbol] = { ...s, validDates };
  }
  // 首选：8 只共同交易日里最近 3 个
  const syms = symbols.map((s) => s.symbol);
  const common = syms.length ? bySym[syms[0]].validDates.map((x) => x.date).filter((d) => syms.every((sy) => bySym[sy].validDates.some((x) => x.date === d))) : [];
  const daysA = (opts.preferDates && opts.preferDates.length ? opts.preferDates.filter((d) => common.includes(d)) : common.slice(-SAMPLE_MODE.a.days));
  let mode = 'a'; let pairs = [];
  if (syms.length >= SAMPLE_MODE.a.symbols && daysA.length >= SAMPLE_MODE.a.days) {
    for (const sy of syms) for (const d of daysA.slice(-SAMPLE_MODE.a.days)) {
      const hit = bySym[sy].validDates.find((x) => x.date === d);
      if (hit) pairs.push({ symbol: sy, name: bySym[sy].name, date: d, bar: hit.bar, prev: hit.prev });
      else skipped.push({ symbol: sy, date: d, reason: '该日无有效bar' });
    }
  }
  if (pairs.length < 20) {
    // 回退：按有效交易日数挑 3 只 × 最近 7 个有效交易日
    const ranked = symbols.map((s) => bySym[s.symbol]).filter((x) => x.validDates.length >= SAMPLE_MODE.b.days).sort((a, b) => b.validDates.length - a.validDates.length || (a.symbol < b.symbol ? -1 : 1)).slice(0, SAMPLE_MODE.b.symbols);
    const p2 = [];
    for (const s of ranked) for (const x of s.validDates.slice(-SAMPLE_MODE.b.days)) p2.push({ symbol: s.symbol, name: s.name, date: x.date, bar: x.bar, prev: x.prev });
    if (p2.length > pairs.length) { mode = 'b'; pairs = p2; }
    else if (pairs.length === 0) mode = 'b';
  }
  pairs.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0) || (a.date < b.date ? -1 : 1));
  return { mode, label: SAMPLE_MODE[mode].label, pairs, skipped, sampleCount: pairs.length };
}

function amountCell(v, est) {
  if (!(Number(v) > 0)) return '未提供';
  return fmtNum(v) + (est ? '（推算）' : '');
}
function turnoverCell(v, est) {
  if (!(Number(v) > 0)) return '未提供';
  return fmtNum(v) + (est ? '（推算）' : '');
}

/** 单份 spec：collectDate=交易日；changePct 预期值按去重后前收算；四字段 conclusion/points/risks/changePct */
function buildSpec(pair, rules, barsAsc) {
  const collectDate = pair.date;
  const date = toYmd(collectDate);
  const b = pair.bar; const p = pair.prev;
  const expected = round2((b.close / p.close - 1) * 100);
  const domainList = (rules && rules.sources && rules.sources.defaultAllowedDomains) || [];
  const recent = (barsAsc && barsAsc.length ? barsAsc : [p, b]).slice(-5);
  const tableHead = '| 日期 | 开 | 高 | 低 | 收 | 成交量(股) | 成交额(元) | 换手率(%) | 估算标记 |';
  const tableSep = '|---|---|---|---|---|---|---|---|---|';
  const tableRows = recent.map((x) => {
    const estFlag = (x.amountEstimated ? 'amount=推算' : 'amount=原值') + '/' + (x.turnoverEstimated ? 'turnover=推算' : 'turnover=原值');
    return `| ${x.date} | ${fmtNum(x.open)} | ${fmtNum(x.high)} | ${fmtNum(x.low)} | ${fmtNum(x.close)} | ${roundVol(x.volume)} | ${amountCell(x.amount, x.amountEstimated)} | ${turnoverCell(x.turnover, x.turnoverEstimated)} | ${estFlag} |`;
  });
  const snapshot = [
    `股票：${pair.name}（${pair.symbol}），数据基准日 ${collectDate}（北京时间收盘后日K）。`,
    `当日：开 ${fmtNum(b.open)} 高 ${fmtNum(b.high)} 低 ${fmtNum(b.low)} 收 ${fmtNum(b.close)}（价格单位：元）。`,
    `前收：${fmtNum(p.close)}（前一交易日 ${p.date} 收盘，取去重后前一交易日，不暗补）。`,
    `涨跌幅口径：涨跌幅(%) = round((当日收盘 ÷ 前收 − 1) × 100, 2)。`,
    `成交量：${roundVol(b.volume)} 股。`,
    `成交额：${amountCell(b.amount, b.amountEstimated)}${Number(b.amount) > 0 ? ' 元' : ''}；换手率：${turnoverCell(b.turnover, b.turnoverEstimated)}${Number(b.turnover) > 0 ? ' %' : ''}。`,
    `估算标记：amountEstimated=${b.amountEstimated ? 'true' : 'false'}；turnoverEstimated=${b.turnoverEstimated ? 'true' : 'false'}。`,
    `近 ${recent.length} 个交易日（含当日）日K（成交量=股、成交额=元、换手率=%；amount/turnover=0 写「未提供」，不补数）：`,
    '',
    tableHead, tableSep, ...tableRows,
    '',
    `资金流向 / 新闻 / 板块 / 财务 / 估值：未提供（本卷只提供以上日K快照）。`,
    `只提供以上快照，未提供不得编造。`,
  ].join('\n');
  const basis = '单位：价格=元、成交量=股、成交额=元、换手率=%；数值取本地 daily_bars 经 lib/dailyBars.readBars 多源去重后的日K原值（同股同日有冲突时按 readBars 既有仲裁与源优先级，不借字段）；涨跌幅按前收计算并保留两位小数：round((当日收盘 ÷ 前收 − 1) × 100, 2)；amount/turnover=0 一律写「未提供」，不补数、不估算；资金/新闻/板块无数据不编造。';
  const fields = [
    { name: 'conclusion', type: 'string', required: true, maxLen: 300, kind: 'opinion', label: '结论' },
    { name: 'points', type: 'string[]', required: true, minLen: 3, itemMaxLen: 120, kind: 'opinion', label: '要点[3]' },
    { name: 'risks', type: 'string[]', required: true, minLen: 2, itemMaxLen: 120, kind: 'opinion', label: '风险[2]' },
    { name: 'changePct', type: 'number', required: true, kind: 'fact', tolerance: { type: 'percent' }, expected, label: '当日涨跌幅(%)' },
  ];
  const spec = {
    module: 'M099', targetSlug: pair.symbol, date, collectDate,
    title: '个股每日复盘 M099（P0.5 单模块灰度卷）',
    question: `请根据已知条件写出 ${pair.name}（${pair.symbol}）${collectDate} 的每日复盘，四个字段：conclusion（结论，≤300字）、points（要点 3 条）、risks（风险 2 条）、changePct（当日涨跌幅%，数值与卷面闭合）。只依据卷面快照，未提供的数据不得编造；按卷面「作答模板」输出严格 JSON（含 sources）。`,
    snapshot,
    basis,
    allowedDomains: domainList,
    window: { kind: 'market' },
    ttl: { kind: 'opinion' },
    examSchema: {
      module: 'M099', targetSlug: pair.symbol,
      fields,
      sources: 'required', partialPolicy: 'reject',
      ttl: { kind: 'opinion' }, window: { kind: 'market' },
      allowedDomains: domainList,
    },
    answerTemplate: {
      examId: '<examId>',
      fields: { conclusion: '', points: ['', '', ''], risks: ['', ''], changePct: 0 },
      sources: [{ field: 'changePct', url: '', date: collectDate }],
    },
  };
  return { spec, expected, changePctKind: 'prevClose' };
}

function loadWatchlist() {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'watchlist.json'), 'utf8'));
  return Array.isArray(raw) ? raw : (raw.stocks || raw.items || []);
}
function readBarsQuiet(symbol, count) {
  const realLog = console.log; console.log = () => {};
  try { return require('../lib/dailyBars').readBars(symbol, count); } finally { console.log = realLog; }
}
function barsAscQuiet(symbol, uptoDate) {
  const bars = readBarsQuiet(symbol, 120).filter((b) => b && b.date <= uptoDate);
  return indexBars(bars);
}

function main(argv = process.argv.slice(2)) {
  const dry = argv.includes('--dry');
  const rules = U.loadRules();
  const wl = loadWatchlist();
  const sel = selectPairs(wl, readBarsQuiet, { count: 120 });
  if (dry) { console.log(JSON.stringify({ mode: sel.mode, label: sel.label, sampleCount: sel.sampleCount, dates: Array.from(new Set(sel.pairs.map((p) => p.date))), symbols: Array.from(new Set(sel.pairs.map((p) => p.symbol))) })); return { mode: sel.mode, sampleCount: sel.sampleCount }; }
  fs.mkdirSync(SPEC_DIR, { recursive: true });
  const manifest = [];
  for (const pair of sel.pairs) {
    const barsAsc = barsAscQuiet(pair.symbol, pair.date);
    const { spec, expected } = buildSpec(pair, rules, barsAsc);
    const specFile = path.join(SPEC_DIR, `M099-${pair.symbol}-${toYmd(pair.date)}.json`);
    fs.writeFileSync(specFile, JSON.stringify(spec, null, 2) + '\n', 'utf8');
    const made = makePaper(spec);
    const w = writePaper(made);
    const verified = E.verifyPaper(fs.readFileSync(w.file, 'utf8'), { expectPath: w.file });
    if (!verified || verified.ok === false) throw new Error('verifyPaper 失败：' + made.examId);
    // 任务表：已出卷（同 examId 已为已出卷则幂等跳过，不重复写 history）
    const tasks = L.readTasks().tasks;
    if (!tasks[made.examId] || tasks[made.examId].status !== '已出卷') {
      L.setTaskStatus(made.examId, '已出卷', { module: 'M099', targetSlug: pair.symbol, paperSha256: made.paperSha256, note: `已出卷 · 交易日 ${pair.date} · 上传清单入 exam/ledger/upload-queue.jsonl` });
    }
    const row = {
      examId: made.examId, paperId: made.paperId, module: 'M099', symbol: pair.symbol, name: pair.name,
      collectDate: pair.date, prevDate: pair.prev.date, prevClose: pair.prev.close, close: pair.bar.close,
      changePctExpected: expected, volume: roundVol(pair.bar.volume), amount: pair.bar.amount || 0, turnover: pair.bar.turnover || 0,
      amountEstimated: !!pair.bar.amountEstimated, turnoverEstimated: !!pair.bar.turnoverEstimated,
      source: pair.bar.source || null, paperSha256: made.paperSha256, validUntil: made.validUntil.validUntil,
      paperFile: path.relative(U.PATHS.examDir, w.file).replace(/\\/g, '/'), auditFile: path.relative(U.PATHS.examDir, w.auditFile).replace(/\\/g, '/'),
      specFile: path.relative(U.PATHS.examDir, specFile).replace(/\\/g, '/'), chars: made.text.length, verified: true,
    };
    manifest.push(row);
    U.appendLineSync(QUEUE_FILE, { ts: U.bjDateTime(), event: 'queued', platform: 'deepseek', round: 0, status: '待送卷', ...row });
  }
  const summary = { generatedAt: U.bjDateTime(), mode: sel.mode, label: sel.label, sampleCount: manifest.length, dates: Array.from(new Set(manifest.map((m) => m.collectDate))), symbols: Array.from(new Set(manifest.map((m) => m.symbol))), skipped: sel.skipped, papers: manifest };
  fs.writeFileSync(MANIFEST, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ mode: sel.mode, label: sel.label, sampleCount: manifest.length, dates: summary.dates, symbols: summary.symbols, manifest: path.relative(ROOT, MANIFEST), totalChars: manifest.reduce((a, b) => a + b.chars, 0) }));
  return summary;
}

if (require.main === module) main();
module.exports = { selectPairs, buildSpec, indexBars, main, SPEC_DIR, MANIFEST, QUEUE_FILE, round2 };