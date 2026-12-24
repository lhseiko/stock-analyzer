#!/usr/bin/env node
/**
 * scripts/r119_a5_verify.js — 第119条 A5+ 验收取证辅助（施工方工程支持）
 * ------------------------------------------------------------------------------
 * 用途：给验收方 Trae 独立执行 A5+ 时留档：
 *   - 8 只自选股逐只 missingItems / dataGaps / finalized / floatMarketCapYi
 *   - 000783 在 2026-12-14、2026-12-15 的 THS amount / turnover（SQLite daily_bars 直查）
 *   - tmp 审计文件 SHA256
 *   - 无远端候选的本地零值行清单（空则空数组；只在 --online 实算）
 *
 * 模式：
 *   node scripts/r119_a5_verify.js --online --out tmp/r119-a5-trae-<时间>.json
 *       Trae 独立执行：重新调用 buildContext（会联网取数）+ 远端候选检查；
 *       networkFetched=true，才可作为 A5+ 本轮实测证据。
 *   node scripts/r119_a5_verify.js --from-audit tmp/eight_stocks_audit_20261221.json --out tmp/r119-a5-citation.json
 *       离线引用 dsh v1 既有独立复跑；networkFetched=false，
 *       输出明确标「引用 dsh v1 独立复跑（非本轮实测）」；不得当本轮实测。
 *   不传模式默认等价于 --from-audit tmp/eight_stocks_audit_20261221.json（仅离线支持）。
 *
 * 约束：只读 SQLite；不改业务代码/数据/账本；不调用业务模型 API。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DEFAULT_DATE = '2026-12-21';
const DEFAULT_AUDIT = path.join(ROOT, 'tmp', 'eight_stocks_audit_20261221.json');
const WATCHLIST_FILE = path.join(ROOT, 'data', 'watchlist.json');
const DB_FILE = path.join(ROOT, 'data', 'stock_analyzer.db');

function parseArgs(argv) {
  const out = { mode: 'from-audit', online: false, fromAudit: DEFAULT_AUDIT, out: null, date: DEFAULT_DATE, symbols: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--online') { out.online = true; out.mode = 'online'; }
    else if (a === '--from-audit') { out.online = false; out.mode = 'from-audit'; out.fromAudit = path.resolve(argv[++i] || ''); }
    else if (a === '--out') out.out = path.resolve(argv[++i] || '');
    else if (a === '--date') out.date = argv[++i] || DEFAULT_DATE;
    else if (a === '--symbols') out.symbols = String(argv[++i] || '').split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--help' || a === '-h') { printHelp(); process.exit(0); }
    else { console.error('未知参数：' + a); printHelp(); process.exit(2); }
  }
  return out;
}
function printHelp() {
  console.log(`第119条 A5+ 验收取证辅助
用法：
  node scripts/r119_a5_verify.js --online --out tmp/r119-a5-trae-<时间>.json
  node scripts/r119_a5_verify.js --from-audit tmp/eight_stocks_audit_20261221.json --out tmp/r119-a5-citation.json
选项：
  --online                重新调用 buildContext（联网独立执行，A5+ 本轮实测）
  --from-audit <file>     读取既有审计 JSON（离线引用，不得当本轮实测）
  --out <file>            输出取证 JSON（同时写 <file>.sha256）
  --date <YYYY-MM-DD>     buildContext 传参日期，默认 ${DEFAULT_DATE}
  --symbols a,b,c         可选，仅跑指定代码；默认 data/watchlist.json 全部`);
}
function sha256File(file) {
  if (!fs.existsSync(file)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function fileMeta(file) {
  if (!fs.existsSync(file)) return { path: file, exists: false, sha256: null, sizeBytes: null, mtime: null };
  const st = fs.statSync(file);
  return {
    path: file, exists: true, sha256: sha256File(file), sizeBytes: st.size,
    mtime: st.mtime.toISOString(),
  };
}
function nowBjt() {
  const d = new Date();
  const b = new Date(d.getTime() + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${b.getUTCFullYear()}-${p(b.getUTCMonth() + 1)}-${p(b.getUTCDate())}T${p(b.getUTCHours())}:${p(b.getUTCMinutes())}:${p(b.getUTCSeconds())}+08:00`;
}
function compactRow(symbol, name, row, sourceLabel) {
  const c = row.capital || {};
  const items = ((c.conclusion && c.conclusion.digest && c.conclusion.digest.items) || []);
  const missingItems = items.filter(i => i && i.missing).map(i => i.key);
  const pick = {};
  for (const k of ['net5d', 'net20d', 'marginRz', 'marginRq', 'position']) {
    const it = items.find(i => i.key === k);
    pick[k] = it ? { missing: !!it.missing, raw: it.raw, note: it.note || null } : null;
  }
  const bf = row.investigation && row.investigation.barFinalized;
  return {
    symbol, name,
    source: sourceLabel,
    missingItems,
    dataGaps: (row.meta && row.meta.dataGaps) || [],
    finalized: !!(bf && bf.finalized === true),
    barFinalized: bf || null,
    floatMarketCapYi: c.floatMarketCapYi != null ? c.floatMarketCapYi : null,
    digest: pick,
    dataErrors: {
      capitalError: c.error || null,
      rowError: row.error || null,
      quoteError: (row.quote && row.quote.error) || null,
    },
    rowMs: row.ms != null ? row.ms : null,
  };
}
function readWatchlist(symbols) {
  const wl = JSON.parse(fs.readFileSync(WATCHLIST_FILE, 'utf8'));
  if (!symbols || !symbols.length) return wl;
  const set = new Set(symbols);
  return wl.filter(w => set.has(w.symbol));
}
function readLocalZeroRows(symbol) {
  const dailyBars = require(path.join(ROOT, 'lib', 'dailyBars.js'));
  let bars = [];
  try { bars = dailyBars.readBars(symbol, 320) || []; } catch (_) { bars = []; }
  return {
    localBarCount: bars.length,
    localLastDate: bars.length ? bars[bars.length - 1].date : null,
    zeroRows: bars
      .filter(b => !(b.amount > 0) || !(b.turnover > 0))
      .map(b => ({
        symbol, date: b.date, amount: b.amount || 0, turnover: b.turnover || 0,
        volume: b.volume || 0, close: b.close || 0, source: b.source || null,
        amountEstimated: !!b.amountEstimated, turnoverEstimated: !!b.turnoverEstimated,
      })),
  };
}
function query000783Ths() {
  const dailyBars = require(path.join(ROOT, 'lib', 'dailyBars.js'));
  const db = dailyBars.dbOrNull();
  const table = dailyBars.TABLE || 'daily_bars';
  const dates = ['2026-12-14', '2026-12-15'];
  let rows = [];
  let error = null;
  try {
    if (db) {
      const stmt = db.prepare(
        `SELECT trade_date, symbol, source, amount, turnover, amount_estimated, turnover_estimated, status, fetched_at
         FROM ${table}
         WHERE symbol='000783' AND trade_date IN ('2026-12-14','2026-12-15') AND source='ths'
         ORDER BY trade_date`
      );
      rows = stmt.all();
    } else error = 'dailyBars.dbOrNull() returned null';
  } catch (e) { error = String(e && e.message || e); }
  const byDate = {};
  for (const d of dates) byDate[d] = null;
  for (const r of rows) byDate[r.trade_date] = {
    date: r.trade_date, source: r.source, amount: r.amount, turnover: r.turnover,
    amountEstimated: !!r.amount_estimated, turnoverEstimated: !!r.turnover_estimated,
    status: r.status, fetchedAt: r.fetched_at || null,
  };
  return {
    symbol: '000783', table, dates, rows: rows.map(r => ({ date: r.trade_date, source: r.source, amount: r.amount, turnover: r.turnover })),
    byDate, error,
    ok: !error && dates.every(d => byDate[d] && byDate[d].amount > 0 && byDate[d].turnover > 0),
  };
}
function hashAuditFiles() {
  const rels = [
    'tmp/eight_stocks_audit_20261221.json',
    'tmp/audit_eight_after_fix3.log',
    'tmp/audit_eight_after_fix2.log',
    'tmp/audit_eight_after_fix.log',
    'tmp/r39_fill_000783.log',
    'tmp/r119_quick_tests.log',
    'tmp/r119_relay_run.json',
    'tmp/r119_relay_dryrun.json',
  ];
  return rels.map(rel => {
    const abs = path.join(ROOT, rel);
    return { path: rel, ...fileMeta(abs) };
  });
}
async function fetchRemoteCandidates(symbol) {
  const sd = require(path.join(ROOT, 'lib', 'stockData.js'));
  const info = sd.detectMarket(symbol);
  const out = [];
  const tries = [
    ['ths', () => sd.fetchThsHistory(symbol, 320)],
    ['tencent', () => info && info.tencentCode ? sd.fetchTencentHistory(info.tencentCode, 320) : Promise.resolve([])],
    ['sina', () => info && info.tencentCode ? sd.fetchSinaHistory(info.tencentCode, 320) : Promise.resolve([])],
  ];
  for (const [source, fn] of tries) {
    try {
      const bars = await fn();
      if (Array.isArray(bars) && bars.length) out.push({ source, bars });
    } catch (e) {
      // 单个源失败不阻断；是否有远端候选由最终 remoteList 实际结果决定
    }
  }
  return out;
}
async function noRemoteCandidateCheck(wl, localZeroBySymbol) {
  const { _localCandidate } = require(path.join(ROOT, 'lib', 'klineChain.js'));
  const out = { evaluated: true, method: '逐只实际拉取 ths/tencent/sina 远端候选 → remoteBest 是否存在 → _localCandidate 实际调用', bySymbol: [], noRemoteCandidateZeroRows: [] };
  for (const w of wl) {
    const symbol = w.symbol;
    const remoteList = await fetchRemoteCandidates(symbol);
    const remoteCandidates = remoteList.map(c => ({
      source: c.source, bars: c.bars.length,
      lastDate: c.bars[c.bars.length - 1] && c.bars[c.bars.length - 1].date,
    }));
    const remoteBest = remoteList.slice().sort((a, b) => {
      const la = (a.bars[a.bars.length - 1] || {}).date || '';
      const lb = (b.bars[b.bars.length - 1] || {}).date || '';
      return la < lb ? 1 : la > lb ? -1 : 0;
    })[0] || null;
    let cand = null;
    let candError = null;
    try { cand = _localCandidate(symbol, remoteList); } catch (e) { candError = String(e && e.message || e); }
    const localZero = (localZeroBySymbol[symbol] && localZeroBySymbol[symbol].zeroRows) || [];
    const noRemoteRows = remoteBest ? [] : localZero.map(r => ({
      symbol, date: r.date, amount: r.amount, turnover: r.turnover,
      reason: '无远端候选（ths/tencent/sina 均无 bars，remoteBest=null）→ M4b 不触发回填',
    }));
    out.noRemoteCandidateZeroRows.push(...noRemoteRows);
    out.bySymbol.push({
      symbol, name: w.name,
      remoteCandidates,
      remoteBest: remoteBest ? {
        source: remoteBest.source,
        lastDate: (remoteBest.bars[remoteBest.bars.length - 1] || {}).date || null,
      } : null,
      noRemoteCandidate: !remoteBest,
      localCandidateReturned: !!cand,
      localCandidateError: candError,
      local_zero_rows_count: localZero.length,
      noRemoteCandidateZeroRows: noRemoteRows,
    });
  }
  return out;
}
async function runOnline(wl, date) {
  const { buildContext } = require(path.join(ROOT, 'lib', 'stockReview.js'));
  const rows = [];
  for (const w of wl) {
    const t0 = Date.now();
    let row = null;
    let err = null;
    try {
      const ctx = await buildContext(w.symbol, { name: w.name, date });
      row = {
        symbol: w.symbol, name: w.name, ms: Date.now() - t0,
        quote: ctx.quote ? { filledFrom: ctx.quote.filledFrom || null, error: ctx.quote.fetchError || null } : null,
        meta: { dataGaps: (ctx.meta && ctx.meta.dataGaps) || [] },
        capital: ctx.capital ? {
          error: ctx.capital.error || null,
          conclusion: ctx.capital.conclusion || null,
          floatMarketCapYi: ctx.capital.floatMarketCapYi,
        } : null,
        investigation: ctx.investigation ? { barFinalized: ctx.investigation.barFinalized || null } : null,
      };
    } catch (e) {
      err = String(e && e.stack || e).slice(0, 1000);
    }
    const compact = compactRow(w.symbol, w.name, row || {}, 'online-independent');
    if (err) compact.rowError = err;
    rows.push(compact);
    console.log(`[online] ${w.symbol} ${w.name} ${Date.now() - t0}ms missing=${compact.missingItems.length} gaps=${compact.dataGaps.length} finalized=${compact.finalized}`);
  }
  return rows;
}
function runFromAudit(file, wl) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const arr = raw.rows || (Array.isArray(raw) ? raw : []);
  const bySym = new Map(arr.map(x => [x.symbol, x]));
  return wl.map(w => compactRow(w.symbol, w.name, bySym.get(w.symbol) || {}, 'citation-only:引用 dsh v1 独立复跑'));
}
function validateRows(rows, wl) {
  const expected = new Set(wl.map(w => w.symbol));
  return {
    count: rows.length,
    allSymbolsPresent: wl.every(w => rows.some(r => r.symbol === w.symbol)),
    allMissingItemsEmpty: rows.every(r => r.missingItems.length === 0),
    allDataGapsEmpty: rows.every(r => r.dataGaps.length === 0),
    allFinalizedTrue: rows.every(r => r.finalized === true),
    allFloatMarketCapPositive: rows.every(r => typeof r.floatMarketCapYi === 'number' && r.floatMarketCapYi > 0),
    anyRowError: rows.some(r => r.rowError || (r.dataErrors && (r.dataErrors.capitalError || r.dataErrors.rowError || r.dataErrors.quoteError))),
    rowErrors: rows.filter(r => r.rowError || (r.dataErrors && (r.dataErrors.capitalError || r.dataErrors.rowError || r.dataErrors.quoteError))).map(r => ({
      symbol: r.symbol, rowError: r.rowError || null, dataErrors: r.dataErrors || null,
    })),
    expectedSymbols: Array.from(expected),
  };
}
(async () => {
  const args = parseArgs(process.argv.slice(2));
  const wl = readWatchlist(args.symbols);
  const generatedAt = nowBjt();
  const localZeroBySymbol = {};
  for (const w of wl) {
    localZeroBySymbol[w.symbol] = readLocalZeroRows(w.symbol);
  }
  const ths000783 = query000783Ths();
  const auditFiles = hashAuditFiles();
  let rows;
  let noRemoteCheck;
  if (args.online) {
    rows = await runOnline(wl, args.date);
    noRemoteCheck = await noRemoteCandidateCheck(wl, localZeroBySymbol);
  } else {
    rows = runFromAudit(args.fromAudit, wl);
    noRemoteCheck = {
      evaluated: false,
      method: '离线引用模式不重新拉远端候选；无远端候选零值行清单须由 --online 实算',
      bySymbol: [],
      noRemoteCandidateZeroRows: null,
    };
  }
  const checks = validateRows(rows, wl);
  checks.ths000783BothDaysOk = ths000783.ok === true;
  checks.a5EvidenceComplete = args.online === true
    && checks.allSymbolsPresent && checks.allMissingItemsEmpty && checks.allDataGapsEmpty
    && checks.allFinalizedTrue && checks.allFloatMarketCapPositive
    && !checks.anyRowError && checks.ths000783BothDaysOk;
  const summary = {
    schema: 'r119-a5-verify/v1',
    task: '第119条 自选股缺数修复',
    generatedAt,
    mode: args.online ? 'online' : 'from-audit',
    networkFetched: args.online === true,
    evidenceLabel: args.online
      ? '本轮独立执行（重新网络取数）'
      : '引用 dsh v1 独立复跑（非本轮实测；旧日志不等同本轮结果）',
    date: args.date,
    watchlistSymbols: wl.map(w => w.symbol),
    eightStocks: rows,
    checks,
    query000783Ths: ths000783,
    localZeroRowsBySymbol: Object.fromEntries(Object.entries(localZeroBySymbol).map(([k, v]) => [k, v])),
    noRemoteCandidateCheck: noRemoteCheck,
    auditFiles,
    boundaryNotes: [
      'A5+ 要求由验收方 Trae 独立执行并留档；本脚本是施工方提供的工程支持，不代替验收结论。',
      '离线模式（--from-audit）必须按「引用 dsh v1 独立复跑」记录，不得当作本轮实测。',
      'M4b 仅在有 remoteBest 时回填，只对本次 8 只自选股作证；无远端候选零值行清单按实算输出（空则 []）。',
      '000783 12-14/12-15 查询 daily_bars 中 source=ths 的原始行，不改库。',
    ],
  };
  const outPath = args.out || path.join(ROOT, 'tmp', `r119-a5-${args.online ? 'online' : 'citation'}-${generatedAt.replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}.json`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const jsonText = JSON.stringify(summary, null, 2);
  fs.writeFileSync(outPath, jsonText, 'utf8');
  const outSha = crypto.createHash('sha256').update(jsonText).digest('hex');
  fs.writeFileSync(outPath + '.sha256', outSha + '  ' + path.basename(outPath) + '\n', 'utf8');
  summary.outputFile = { path: outPath, sha256: outSha, sha256Sidecar: outPath + '.sha256' };
  // 重新写入时不能破坏已记录的 sha；因此把 outputFile 信息放 stdout 与 sidecar，JSON 内只记录路径
  const summaryForFile = { ...summary };
  delete summaryForFile.outputFile;
  summaryForFile.outputPath = outPath;
  const finalText = JSON.stringify(summaryForFile, null, 2);
  fs.writeFileSync(outPath, finalText, 'utf8');
  const finalSha = crypto.createHash('sha256').update(finalText).digest('hex');
  fs.writeFileSync(outPath + '.sha256', finalSha + '  ' + path.basename(outPath) + '\n', 'utf8');

  console.log('\n=== 第119条 A5+ 取证摘要 ===');
  console.log('mode=' + summary.mode + ' networkFetched=' + summary.networkFetched);
  console.log('evidenceLabel=' + summary.evidenceLabel);
  for (const r of rows) {
    console.log(`${r.symbol} ${r.name} missingItems=${JSON.stringify(r.missingItems)} dataGaps=${JSON.stringify(r.dataGaps)} finalized=${r.finalized} floatMarketCapYi=${r.floatMarketCapYi}`);
  }
  console.log('000783 THS 12-14/12-15=' + JSON.stringify(ths000783.byDate));
  console.log('noRemoteCandidateZeroRows=' + (noRemoteCheck.evaluated ? JSON.stringify(noRemoteCheck.noRemoteCandidateZeroRows) : '未评估（需 --online 实算；离线不得冒充）'));
  console.log('checks=' + JSON.stringify({ ...checks, a5EvidenceComplete: checks.a5EvidenceComplete }));
  console.log('OUT=' + outPath);
  console.log('OUT_SHA256=' + finalSha);
  console.log('OUT_SHA256_FILE=' + outPath + '.sha256');
  // 离线引用模式总是 exit0（仅支持材料）；在线模式按 A5 检查结果 fail-closed
  process.exit(args.online && !checks.a5EvidenceComplete ? 1 : 0);
})().catch(e => {
  console.error('[r119_a5_verify] fatal:', e && e.stack || e);
  process.exit(2);
});