#!/usr/bin/env node
// scripts/import_capital_flow_backfill.js — 第 23 条 资金回补入库（版本 20261206a）
//
// 干什么：把 data/backfill/回补总表-8只-*.csv（东方财富个股资金流页面人工抄录）灌进
//         capital_flow_daily，source='external-manual'（精确到元）/
//         'external-manual-approx'（亿级两位小数近似），只补主力净额与四档留档，
//         不动任何 source='sina' 的行。
//
// 硬纪律（07-最终方案 v3 步 5）：
//   1. 四道防呆全部**先跑完再写**：任一行不过即非零退出、一行不写。绝不边写边报错。
//   2. 幂等：只走 ledger.upsertDay（内部 ON CONFLICT DO UPDATE），禁止自拼 SQL。
//   3. 隔离：source 不同主键不同，天然不碰 sina 行。
//   4. 单位钉死：CSV 数值列（main_net/四档）单位是**元**；sum4_wan/main_gap_wan 是万，仅作展示核对。
//   5. external 行的 net_amount 一律写 null —— 东财四档闭合值恒等于 0，写 0 会被日后误读成
//      「当日真实净额为 0」。四档四列照写留档，但读取路径 getDaysMerged 只取 sina 的四档。
//
// 用法：
//   node scripts/import_capital_flow_backfill.js
//   node scripts/import_capital_flow_backfill.js --csv data/backfill/xxx.csv
//   node scripts/import_capital_flow_backfill.js --dry-run    只校验、出报告，不写库
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { isTradingDay } = require(path.join(ROOT, 'lib', 'cnTradingCalendar'));
const { detectMarket } = require(path.join(ROOT, 'lib', 'stockData'));
const ledger = require(path.join(ROOT, 'lib', 'capitalFlowLedger'));

// 【v3 外审条件 1a】两道防呆共用同一常量，全仓库**只此一处**定义。
// 防呆容差（拦单位错/串列/大额漏抄），非精度承诺。
const GUARD_TOLERANCE_YUAN = 1_500_000;
// 近阈告警线：不拦，但必须喊出来，不许静默通过（v3 外审条件 1b）
const NEAR_LIMIT_WARN_YUAN = 1_200_000;

const DEFAULT_CSV = path.join(ROOT, 'data', 'backfill', '回补总表-8只-20261205.csv');
const REPORT_DIR = path.join(ROOT, 'data', 'backfill');
// 亿级两位小数抄录的股票 → 单独落 approx 源与单独报告分组（残差是预期舍入，不是抄录错误）
const APPROX_SYMBOLS = new Set(['601318']);

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQ = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else { inQ = false; }
      } else { field += c; }
    } else if (c === '"') {
      inQ = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
    } else if (c !== '\r') {
      field += c;
    }
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => Array.isArray(r) && r.some(x => String(x).trim() !== ''));
}

function num(v) {
  const n = typeof v === 'number' ? v : parseFloat(String(v == null ? '' : v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

function fmtWan(yuan) {
  return (yuan / 1e4).toFixed(2);
}

function readWatchlist() {
  const p = path.join(ROOT, 'data', 'watchlist.json');
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  const arr = Array.isArray(raw) ? raw : (Array.isArray(raw && raw.list) ? raw.list : []);
  const map = new Map();
  for (const it of arr) {
    const s = String((it && it.symbol) || '').trim();
    if (s) map.set(s, String((it && it.name) || '').trim());
  }
  return map;
}

function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  let csvPath = DEFAULT_CSV;
  const ci = argv.indexOf('--csv');
  if (ci >= 0 && argv[ci + 1]) csvPath = path.resolve(ROOT, argv[ci + 1]);

  if (!fs.existsSync(csvPath)) {
    console.error(`[IMPORT] CSV 不存在: ${csvPath}`);
    process.exit(2);
  }

  const watch = readWatchlist();
  const text = fs.readFileSync(csvPath, 'utf8').replace(/^\uFEFF/, '');
  const rows = parseCsv(text);
  if (rows.length < 2) {
    console.error('[IMPORT] CSV 空或无数据行');
    process.exit(2);
  }

  const header = rows[0].map(h => String(h).trim());
  const col = {};
  header.forEach((h, i) => { col[h] = i; });
  const need = ['symbol', 'trade_date', 'main_net', 'super_large_net', 'large_net', 'medium_net', 'small_net'];
  const missing = need.filter(k => !(k in col));
  if (missing.length) {
    console.error(`[IMPORT] CSV 缺列: ${missing.join(', ')}`);
    process.exit(2);
  }

  const errors = [];
  const accepted = [];
  const stat = new Map(); // symbol -> { name, n, maxSum4, maxGap, over: [], near: [], approx }

  // 【关键】落库键必须与 sina 行同源：fetchDailyMoneyFlow 用的是 detectMarket().tencentCode，
  // 实际库里是 'sh601318' / 'sz000902' 这种带市场前缀的形式。若这里写 6 位裸代码，
  // getDaysMerged 按 symbol 查询时永远匹配不上，等于白导。
  const keyCache = new Map();
  const ledgerKeyOf = (symbol) => {
    if (keyCache.has(symbol)) return keyCache.get(symbol);
    let key = symbol;
    try {
      const mk = detectMarket(symbol);
      if (mk && mk.tencentCode) key = mk.tencentCode;
    } catch (_) { /* 退回裸代码，仅影响该只 */ }
    keyCache.set(symbol, key);
    return key;
  };

  for (let r = 1; r < rows.length; r += 1) {
    const cells = rows[r];
    const lineNo = r + 1;
    const get = (k) => (col[k] == null ? '' : String(cells[col[k]] == null ? '' : cells[col[k]]).trim());

    const symbol = get('symbol');
    const date = get('trade_date');
    const mainNet = num(get('main_net'));
    const sl = num(get('super_large_net'));
    const lg = num(get('large_net'));
    const md = num(get('medium_net'));
    const sm = num(get('small_net'));

    if (!symbol || !/^\d{6}$/.test(symbol)) { errors.push(`L${lineNo} symbol 非法: "${symbol}"`); continue; }
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) { errors.push(`L${lineNo} trade_date 非法: "${date}"`); continue; }
    if (mainNet === null || sl === null || lg === null || md === null || sm === null) {
      errors.push(`L${lineNo} ${symbol} ${date} 有数值列为空/非数字`);
      continue;
    }

    if (!stat.has(symbol)) {
      stat.set(symbol, { name: watch.get(symbol) || '', n: 0, maxSum4: 0, maxGap: 0, over: [], near: [], approx: APPROX_SYMBOLS.has(symbol) });
    }
    const st = stat.get(symbol);
    st.n += 1;

    const sum4 = sl + lg + md + sm;
    const absSum4 = Math.abs(sum4);
    const gap = mainNet - (sl + lg);
    const absGap = Math.abs(gap);
    if (absSum4 > st.maxSum4) st.maxSum4 = absSum4;
    if (absGap > st.maxGap) st.maxGap = absGap;

    // 防呆 1：白名单（symbol ∈ watchlist 8 只）
    if (!watch.has(symbol)) {
      errors.push(`L${lineNo} ${symbol} 不在 watchlist，拒绝导入`);
      continue;
    }
    // 防呆 2：|四档和| ≤ 容差（东财四档口径闭合为 0，此式拦「抄错任一档」）
    const nearOrOver = { symbol, date, sum4, gap };
    if (absSum4 > GUARD_TOLERANCE_YUAN) {
      st.over.push({ ...nearOrOver, reason: '|四档和| 超容差' });
      errors.push(`L${lineNo} ${symbol} ${date} |四档和|=${fmtWan(absSum4)} 万 > 容差 ${fmtWan(GUARD_TOLERANCE_YUAN)} 万`);
      continue;
    }
    if (absSum4 >= NEAR_LIMIT_WARN_YUAN) st.near.push({ ...nearOrOver, kind: '四档和近阈' });
    // 防呆 3：|main_net − (超大+大)| ≤ 容差
    if (absGap > GUARD_TOLERANCE_YUAN) {
      st.over.push({ ...nearOrOver, reason: '|主力−(超大+大)| 超容差' });
      errors.push(`L${lineNo} ${symbol} ${date} |主力−(超大+大)|=${fmtWan(absGap)} 万 > 容差 ${fmtWan(GUARD_TOLERANCE_YUAN)} 万`);
      continue;
    }
    if (absGap >= NEAR_LIMIT_WARN_YUAN) st.near.push({ ...nearOrOver, kind: '主力差近阈' });
    // 防呆 4：交易日历
    if (!isTradingDay(date)) {
      errors.push(`L${lineNo} ${symbol} ${date} 不是交易日`);
      continue;
    }

    accepted.push({
      symbol, date, mainNet, sl, lg, md, sm,
      ledgerKey: ledgerKeyOf(symbol),
      approx: st.approx,
      source: st.approx ? 'external-manual-approx' : 'external-manual',
      caliber: st.approx ? 'em-main-4tier-approx' : 'em-main-4tier',
    });
  }

  // ---- 偏差报告（无论成败都落盘，失败时是证据，成功时是留档）----
  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const reportPath = path.join(REPORT_DIR, `导入偏差报告-${stamp}.md`);
  const L = [];
  L.push('# 导入偏差报告 · 第 23 条 主力资金回补');
  L.push('');
  L.push(`- 生成时间：${now.toISOString()}`);
  L.push(`- 输入 CSV：\`${path.relative(ROOT, csvPath).replace(/\\/g, '/')}\``);
  L.push(`- 防呆容差：${GUARD_TOLERANCE_YUAN.toLocaleString('en-US')} 元（代码内唯一常量 \`GUARD_TOLERANCE_YUAN\`，非精度承诺）`);
  L.push(`- 近阈告警线：${NEAR_LIMIT_WARN_YUAN.toLocaleString('en-US')} 元（只告警不拦）`);
  L.push(`- 数据行：${rows.length - 1}｜通过：${accepted.length}｜拒绝：${rows.length - 1 - accepted.length}`);
  L.push(`- 模式：${dryRun ? '**dry-run（未写库）**' : '写库'}`);
  L.push('');
  L.push('## 一、逐只偏差');
  L.push('');
  L.push('| symbol | 落库键 | 名称 | 行数 | 源 | max\\|四档和\\|(万元) | max\\|主力−(超大+大)\\|(万元) | 超阈行 | 近阈行 |');
  L.push('|---|---|---|---|---|---|---|---|---|');
  for (const [sym, st] of Array.from(stat.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    L.push(`| ${sym} | ${ledgerKeyOf(sym)} | ${st.name || '—'} | ${st.n} | ${st.approx ? 'external-manual-approx' : 'external-manual'} | ${fmtWan(st.maxSum4)} | ${fmtWan(st.maxGap)} | ${st.over.length} | ${st.near.length} |`);
  }
  L.push('');
  L.push('## 二、近似源单列（预期舍入，与真实抄录异常分开呈现）');
  L.push('');
  const approxList = Array.from(stat.entries()).filter(([, s]) => s.approx);
  if (!approxList.length) {
    L.push('（本次 CSV 无近似源股票）');
  } else {
    for (const [sym, st] of approxList) {
      L.push(`- **${sym} ${st.name}**：按「亿」两位小数抄录，` +
        `max|四档和|=${fmtWan(st.maxSum4)} 万元、max|主力−(超大+大)|=${fmtWan(st.maxGap)} 万元，` +
        '属亿级显示的**预期舍入残差**，不代表抄录错误；该股 source 记为 `external-manual-approx`，前端带「近似」角标。');
    }
    L.push('');
    L.push('> 说明：`GUARD_TOLERANCE_YUAN` 是防呆线（拦单位错/串列/大额漏抄），不是精度承诺。' +
      '近似源的残差天然接近该线，故单列一档，避免把预期噪音和真异常混在同一条告警里。');
  }
  L.push('');
  L.push('## 三、超阈行清单');
  L.push('');
  const overAll = [];
  for (const [sym, st] of stat.entries()) for (const o of st.over) overAll.push({ sym, ...o });
  if (!overAll.length) L.push('无。');
  else {
    L.push('| symbol | trade_date | 四档和(万元) | 主力差(万元) | 原因 |');
    L.push('|---|---|---|---|---|');
    for (const o of overAll) L.push(`| ${o.sym} | ${o.date} | ${fmtWan(o.sum4)} | ${fmtWan(o.gap)} | ${o.reason} |`);
  }
  L.push('');
  L.push('## 四、近阈行（warn，未拦截）');
  L.push('');
  const nearAll = [];
  for (const [sym, st] of stat.entries()) for (const n of st.near) nearAll.push({ sym, ...n });
  if (!nearAll.length) L.push('无。');
  else {
    L.push('| symbol | trade_date | 四档和(万元) | 主力差(万元) | 类型 |');
    L.push('|---|---|---|---|---|');
    for (const n of nearAll) L.push(`| ${n.sym} | ${n.date} | ${fmtWan(n.sum4)} | ${fmtWan(n.gap)} | ${n.kind} |`);
  }
  L.push('');
  L.push('## 五、拒绝明细');
  L.push('');
  if (!errors.length) L.push('无。');
  else for (const e of errors) L.push(`- ${e}`);
  L.push('');

  try {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    fs.writeFileSync(reportPath, L.join('\n'), 'utf8');
  } catch (e) {
    console.error('[IMPORT] 报告写盘失败:', e && e.message);
  }

  // ---- 控制台摘要 ----
  console.log('=== 第 23 条 资金回补导入 ===');
  console.log(`CSV: ${csvPath}`);
  console.log(`数据行 ${rows.length - 1}｜通过 ${accepted.length}｜拒绝 ${rows.length - 1 - accepted.length}`);
  for (const [sym, st] of Array.from(stat.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(`  ${sym} ${String(ledgerKeyOf(sym)).padEnd(8)} ${st.name.padEnd(6, ' ')} 行=${String(st.n).padStart(3)} ` +
      `max|四档和|=${fmtWan(st.maxSum4).padStart(10)} 万 ` +
      `max|主力−超+大|=${fmtWan(st.maxGap).padStart(10)} 万` +
      (st.over.length ? ` 【超阈 ${st.over.length}】` : '') +
      (st.near.length ? ` 【近阈 ${st.near.length}】` : ''));
  }
  if (nearAll.length) {
    console.warn(`[WARN] 近阈行 ${nearAll.length} 条（≥${fmtWan(NEAR_LIMIT_WARN_YUAN)} 万），未拦截，见报告第四节`);
  }
  console.log(`报告: ${reportPath}`);

  if (errors.length) {
    console.error(`[FAIL] 防呆未过 ${errors.length} 条，一行未写，退出码 1`);
    for (const e of errors.slice(0, 20)) console.error('  - ' + e);
    if (errors.length > 20) console.error(`  ... 其余 ${errors.length - 20} 条见报告`);
    process.exit(1);
  }

  if (dryRun) {
    console.log('[DRY-RUN] 四道防呆全过，未写库');
    return;
  }

  // ---- 写入（此时所有行已全量校验通过）----
  let ok = 0;
  let fail = 0;
  for (const a of accepted) {
    const done = ledger.upsertDay({
      symbol: a.ledgerKey, // 与 sina 行同键（sh/sz 前缀），否则合并读不到
      tradeDate: a.date,
      source: a.source,
      caliber: a.caliber,
      superLargeNet: a.sl,
      largeNet: a.lg,
      mediumNet: a.md,
      smallNet: a.sm,
      // 东财四档闭合值恒为 0，写 null 防止日后被读成「当日净额为 0」
      netAmount: null,
      mainNet: a.mainNet,
      fetchedAt: now.toISOString(),
    });
    if (done) ok += 1; else fail += 1;
  }
  console.log(`[OK] 写入成功 ${ok} 行，失败 ${fail} 行`);
  if (fail > 0) {
    console.error('[FAIL] 存在写库失败行，退出码 1');
    process.exit(1);
  }
}

main();
