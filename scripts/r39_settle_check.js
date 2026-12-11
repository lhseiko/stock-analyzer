// scripts/r39_settle_check.js — 第39条「后置验证①」对表工具（只读，不写库）
//
// 干什么：把库里 source='em-api' 的当日 8 只主力净额（＝15:40 取数时刻值）拉出来，
//         跟此刻东财 fflow/kline 的同日值（＝收盘终值口径）逐只比对，打印差异表。
//
// 为什么要有它：07 预案要求「15:40 取数时刻值 vs 收盘终值」逐行核对，若 15:40 拿到的是
//   未定稿值就把 cron 从 15:40 挪 16:00。肉眼比对 8 只 × 5 档容易串行，且人眼看不出
//   「差 30 万」和「差 0」的区别，所以让脚本先出差异表，人只做两个判断：
//   ①差异表是否全绿（≤ 显示精度容差）②绿灯是"定稿"还是"两边都是同一个未定稿值"（需看网页）。
//
// 铁律：
//   1. 只读：不 upsert、不建表、不改 cron。要改 cron 由人确认后另行 update_cron_job。
//   2. 判定容差 DIFF_TOLERANCE_YUAN = 1000 元：东财网页端与接口的显示精度差（主力净额网页常给到万元级），
//      超过即视为实质差异；这个容差**不是**精度承诺，是判"是否同一份数"的闸。
//   3. 库里没有当行 ≠ 未定稿：可能是停牌/当日无 bar（skipped），要在输出里区分开。
//   4. 不打印编造值：live 取不到就写失败原因，不拿库里的值回填。
//
// 用法：
//   node scripts/r39_settle_check.js                     # 本地今天（非交易日回退上一交易日）
//   node scripts/r39_settle_check.js --date 2026-12-10
//   node scripts/r39_settle_check.js --date 2026-12-10 --json data/backfill/x.json
'use strict';

const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const { fetchFlowKline, ledgerKeyOf, loadWatchlist } = require('../lib/emMainnetFetch');
// [第49条 S1] 与 r39_mainnet_fetch.js 同一落点：ipv4first 只在 CLI 进程生效（本脚本直接 require fetchFlowKline，
// 是第二个会走东财 push2his 的出网入口；不设则对表这一路仍走被 RST 的 IPv6）。禁止移到模块顶层。
require('../lib/emMainnetFetch').setEmFetchDnsOrder();
const { isTradingDay, previousTradingDay } = require('../lib/cnTradingCalendar');
const { localDate } = require('../lib/localDate');

const ROOT = path.resolve(__dirname, '..');
const DB_PATH = path.join(ROOT, 'data', 'stock_analyzer.db');
const DIFF_TOLERANCE_YUAN = 1000;

function argOf(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function yi(v) {
  return v == null ? '—' : (v / 1e8).toFixed(4);
}

function wan(v) {
  return v == null ? '—' : (v / 1e4).toFixed(2);
}

// [第39条 后置验证① 修正] fetched_at 存的是 UTC ISO；直接 slice 会把 20:02 显示成 12:02，
// 15:40 首跑会显示 07:40，容易被误读成"盘前取数"。显示统一转北京时间（YYYY-MM-DD HH:mm）。
function bjTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).format(d);
}

async function main() {
  const wantDate = argOf('date', localDate());
  const tradeDate = isTradingDay(wantDate) ? wantDate : previousTradingDay(wantDate);
  const jsonPath = argOf('json', path.join(ROOT, 'data', 'backfill', `r39-settle-check-${tradeDate.replace(/-/g, '')}.json`));

  if (!fs.existsSync(DB_PATH)) {
    console.error(`[FAIL] 库不存在：${DB_PATH}`);
    process.exit(2);
  }
  const db = new DatabaseSync(DB_PATH);
  const rows = db.prepare(
    `SELECT symbol, source, main_net, super_large_net, large_net, medium_net, small_net, fetched_at, status
     FROM capital_flow_daily WHERE trade_date = ? ORDER BY symbol, source`
  ).all(tradeDate) || [];

  const watch = loadWatchlist();
  const symbols = Array.from(watch.keys());
  const dbBySymbol = new Map();
  for (const r of rows) {
    if (!dbBySymbol.has(r.symbol)) dbBySymbol.set(r.symbol, []);
    dbBySymbol.get(r.symbol).push(r);
  }

  const report = {
    tradeDate, requestedDate: wantDate, checkedAt: new Date().toISOString(),
    toleranceYuan: DIFF_TOLERANCE_YUAN, symbols: [], summary: null, verdict: null,
  };

  for (const symbol of symbols) {
    const key = ledgerKeyOf(symbol);
    const name = watch.get(symbol) || '';
    const dbRows = dbBySymbol.get(key) || [];
    const emRow = dbRows.find(r => r.source === 'em-api') || null;
    const otherRows = dbRows.filter(r => r.source !== 'em-api')
      .map(r => ({ source: r.source, mainNet: r.main_net }));

    let live = null;
    let liveErr = null;
    try {
      const data = await fetchFlowKline(symbol);
      live = data.rows.find(r => r.date === tradeDate) || null;
      if (!live) liveErr = `live 当日 ${tradeDate} 无 bar（末根 ${(data.rows[data.rows.length - 1] || {}).date || '无'}）`;
    } catch (e) {
      liveErr = `live 取数失败：${e && e.message}`;
    }

    let diff = null;
    let verdict = '—';
    if (!emRow && !live) verdict = '两侧皆无（疑似停牌/当日无 bar）';
    else if (!emRow) verdict = '库里无 em-api 行（取数未落库）';
    else if (!live && liveErr) verdict = liveErr;
    else if (emRow && live) {
      diff = (live.mainNet || 0) - (emRow.main_net || 0);
      verdict = Math.abs(diff) <= DIFF_TOLERANCE_YUAN ? '一致（≤1000 元）' : '实质差异';
    }

    const item = {
      symbol: key, name, tradeDate,
      dbMainNet: emRow ? emRow.main_net : null,
      dbFetchedAt: emRow ? emRow.fetched_at : null,
      dbSuperLargeNet: emRow ? emRow.super_large_net : null,
      dbLargeNet: emRow ? emRow.large_net : null,
      dbMediumNet: emRow ? emRow.medium_net : null,
      dbSmallNet: emRow ? emRow.small_net : null,
      liveMainNet: live ? live.mainNet : null,
      liveSuperLargeNet: live ? live.superLargeNet : null,
      liveLargeNet: live ? live.largeNet : null,
      diffYuan: diff, verdict, otherSources: otherRows,
    };
    report.symbols.push(item);
  }

  const lines = [];
  lines.push(`[对表] 交易日 ${tradeDate}（请求 ${wantDate}）· 容差 ${DIFF_TOLERANCE_YUAN} 元 · 检查于 ${bjTime(report.checkedAt)}（北京时间）`);
  lines.push('');
  lines.push('代码       名称        取数时刻值(亿)  取数时刻(北京)  终值(亿)   差(万元)  判定');
  for (const it of report.symbols) {
    const t = bjTime(it.dbFetchedAt).slice(5, 16);
    lines.push(
      `${it.symbol.padEnd(9)} ${String(it.name).padEnd(10)} ${String(yi(it.dbMainNet)).padStart(10)}  `
      + `${t.padEnd(9)} ${String(yi(it.liveMainNet)).padStart(8)}  ${String(wan(it.diffYuan)).padStart(8)}  ${it.verdict}`
    );
  }
  const mismatch = report.symbols.filter(s => s.verdict === '实质差异');
  const missing = report.symbols.filter(s => s.verdict !== '一致（≤1000 元）' && s.verdict !== '实质差异');
  report.summary = `共 ${report.symbols.length} 只｜一致 ${report.symbols.length - mismatch.length - missing.length}｜实质差异 ${mismatch.length}｜其他 ${missing.length}`;
  report.verdict = mismatch.length === 0 && missing.length === 0
    ? 'ALL_MATCH' : (mismatch.length > 0 ? 'MISMATCH' : 'INCOMPLETE');
  report.verdictNote = report.verdict === 'ALL_MATCH'
    ? '接口值与库里值同数，仍需人工看网页端确认是否已定稿'
    : (report.verdict === 'MISMATCH' ? '存在实质差异，按 07 预案挪 16:00 复验' : '存在缺行/取数失败，先查原因再判');
  lines.push('');
  lines.push(`[汇总] ${report.summary}`);
  lines.push(`[判定] ${report.verdict} — ${report.verdictNote}`);
  if (mismatch.length) {
    lines.push(`[差异明细] ${mismatch.map(s => `${s.symbol}${s.name} 差 ${wan(s.diffYuan)} 万`).join('；')}`);
  }
  if (missing.length && missing.length <= 8) {
    lines.push(`[其他] ${missing.map(s => `${s.symbol}：${s.verdict}`).join('；')}`);
  }
  lines.push('');
  lines.push('[人工必做] 打开东财网页端同只股票「资金流向 → 历史」当日行，核对主力净额；接口与网页若同数即判 15:40 已定稿；若网页终值与接口当前值仍不同，说明尚未定稿 → 按 07 预案把 cron 挪 16:00。');

  try {
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
  } catch (e) {
    console.error(`[WARN] JSON 落盘失败：${e && e.message}`);
  }

  console.log(lines.join('\n'));
  console.log(`\n[JSON] ${jsonPath}`);
  process.exit(report.verdict === 'ALL_MATCH' ? 0 : (report.verdict === 'MISMATCH' ? 1 : 3));
}

main().catch(e => { console.error('[FAIL]', e && e.message); process.exit(2); });
