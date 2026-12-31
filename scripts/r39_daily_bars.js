#!/usr/bin/env node
// scripts/r39_daily_bars.js — 第39条-C 个股日K持久化 CLI（daily_bars）
//
// 用法：
//   node scripts/r39_daily_bars.js --backfill --symbols 600460,603288     一次性回填（同花顺 320 根）
//   node scripts/r39_daily_bars.js --incremental                          每日增量（写当日/最近一根）
//   node scripts/r39_daily_bars.js --report --sample 50                    50 只样本回填成功率实测
//   node scripts/r39_daily_bars.js --backfill --dry-run                    只取数不入库
//
// 口径：volume 归一为「股」入库；amount/turnover 为 0 就是真缺，不臆造（推算只发生在读侧并打标）。
// 退出码：0 正常；1 有失败；2 锁被占。
'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const lock = require(path.join(ROOT, 'lib', 'singleInstanceLock'));

function arg(name, def = null, argv = process.argv) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
}

// 样本池：新浪「成交额榜」真实市场标的（东财 clist 已路径级封锁，实测 UND_ERR_SOCKET）。
// 拿不到就退回本库 data_points 里已出现过的 symbol，再不济用 watchlist 8 只。
async function fetchUniverse(n) {
  try {
    const u = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData'
      + `?page=1&num=${Math.max(n, 10)}&sort=amount&asc=0&node=hs_a&symbol=&_s_r_a=page`;
    const res = await fetch(u, {
      signal: AbortSignal.timeout(15000),
      headers: { 'user-agent': 'Mozilla/5.0 Chrome/120', referer: 'https://finance.sina.com.cn/' },
    });
    const t = await res.text();
    const arr = JSON.parse(t.replace(/([{,])(\w+):/g, '$1"$2":').replace(/'/g, '"'));
    const out = arr.map(x => ({ symbol: String(x.symbol), name: String(x.name) }))
      .map(x => ({ ...x, symbol: x.symbol.replace(/^(sh|sz)/, '') }))
      .filter(x => /^\d{6}$/.test(x.symbol))
      .slice(0, n);
    if (out.length >= 10) return out;
  } catch (e) {
    console.warn('[Universe] 新浪成交额榜失败，退回本库 symbol 面:', e && e.message);
  }
  try {
    const { getDb } = require(path.join(ROOT, 'lib', 'db'));
    const rows = getDb().prepare('SELECT DISTINCT symbol FROM data_points LIMIT ?').all(n);
    const out = rows.map(r => ({ symbol: String(r.symbol).replace(/^(sh|sz)/, '') })).filter(x => /^\d{6}$/.test(x.symbol));
    if (out.length) return out.slice(0, n);
  } catch (_) { /* 继续退回 watchlist */ }
  return Array.from(require(path.join(ROOT, 'lib', 'emMainnetFetch')).loadWatchlist().keys()).map(s => ({ symbol: s }));
}

// [第61条] needDate = null（backfill / report 路径）：行为与改前完全一致，同花顺 ≥60 根即采用，不看末根日期。
// needDate 非 null（增量路径）：末根必须 >= needDate 才算拿到当日那根；有 60 根但旧属「正常返回」，
// 不能当成成功提前 return，要继续下一次 attempt（重试语义不因「旧」被跳过，WB H3），两次都不含再退腾讯。
async function fetchBarsFor(symbol, needDate = null) {
  const sd = require(path.join(ROOT, 'lib', 'stockData'));
  // 同花顺 all.js/last.js 在批量拉取时会偶发 502（实测 50 只连拉 000158 连吃两次 502），
  // 退一次再试；仍不行才落腾讯（腾讯只有 OHLCV，字段全 0 —— 那才是真缺口）。
  let thsLast = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const ths = await sd.fetchThsHistory(symbol, 320);
      if (Array.isArray(ths) && ths.length >= 60) {
        const lastDate = ths[ths.length - 1].date;
        thsLast = lastDate;
        if (needDate === null) return { source: 'ths', bars: ths, thsLast, tencentLast: null };
        if (String(lastDate) >= String(needDate)) return { source: 'ths', bars: ths, thsLast, tencentLast: null };
      }
    } catch (_) { /* 重试 */ }
    if (attempt === 0) await new Promise(r => setTimeout(r, 600));
  }
  const info = sd.detectMarket(symbol);
  const tencent = await sd.fetchTencentHistory(info.tencentCode, 320);
  let tencentLast = null;
  if (Array.isArray(tencent) && tencent.length >= 60) {
    tencentLast = tencent[tencent.length - 1].date;
    if (needDate === null) return { source: 'tencent', bars: tencent, thsLast, tencentLast };
    if (String(tencentLast) >= String(needDate)) return { source: 'tencent', bars: tencent, thsLast, tencentLast };
  }
  return { source: null, bars: [], thsLast, tencentLast };
}

async function runBackfill(symbols, dryRun) {
  const daily = require(path.join(ROOT, 'lib', 'dailyBars'));
  const out = [];
  for (const it of symbols) {
    const sym = it.symbol || it;
    try {
      const { source, bars } = await fetchBarsFor(sym);
      if (!source) { out.push({ symbol: sym, ok: false, reason: '两通道均无 60 根以上日K' }); continue; }
      if (dryRun) { out.push({ symbol: sym, ok: true, source, bars: bars.length, dryRun: true }); continue; }
      const r = daily.upsertBars(sym, bars, { source });
      const total = daily.countBars(sym);
      const withFields = daily.readBars(sym, 320).filter(b => b.amount > 0 && b.turnover > 0).length;
      out.push({ symbol: sym, ok: true, source, written: r.written, skipped: r.skipped, total, withFields });
    } catch (e) {
      out.push({ symbol: sym, ok: false, reason: e && e.message });
    }
  }
  return out;
}

// [第61条] 增量基准交易日：交易日 = 当天，非交易日（父脚本 --force 放行）= 最近一个交易日。
// 复用现成 asOfTradingDate（交易日取当天、非交易日取上一个交易日），不新写日历逻辑；取自然日会让
// 周六/周日补跑时「任何通道都不可能包含那一天」→ 8 只全失败、失败信息贬值（WB H2 / Trae 议题二）。
function resolveNeedDate(dateStr = null) {
  const { asOfTradingDate } = require(path.join(ROOT, 'lib', 'cnTradingCalendar'));
  const { localDate } = require(path.join(ROOT, 'lib', 'localDate'));
  return asOfTradingDate(dateStr || localDate());
}

// 第134条：写前校验同花顺末根是否为未定稿快照。
// 返回 null = fail-open（不裁决，按原路径写入）；true = 判冲突需拦截；false = 与实时行情一致。
function isStaleSnapshot(bar, quote) {
  if (!bar || !quote) return null;
  if (quote.dateFallback === true) return null;
  if (!bar.date || !quote.date) return null;
  if (String(bar.date) !== String(quote.date)) return null;
  const barClose = Number(bar.close);
  const barVolume = Number(bar.volume);
  const price = Number(quote.price);
  const quoteVolume = Number(quote.volume);
  if (!(barClose > 0) || !(barVolume > 0) || !(price > 0) || !(quoteVolume > 0)) return null;
  const priceDiff = Math.abs(barClose - price) / Math.max(Math.abs(barClose), Math.abs(price), 1e-9);
  const volumeDiff = Math.abs(barVolume - quoteVolume) / Math.max(Math.abs(barVolume), Math.abs(quoteVolume), 1e-9);
  return priceDiff > 0.005 || volumeDiff > 0.01;
}

async function runIncremental(symbols, needDate = null) {
  const daily = require(path.join(ROOT, 'lib', 'dailyBars'));
  const out = [];
  for (const it of symbols) {
    const sym = it.symbol || it;
    try {
      const { source, bars, thsLast, tencentLast } = await fetchBarsFor(sym, needDate);
      if (!source) {
        out.push({
          symbol: sym,
          ok: false,
          reason: needDate === null
            ? '无日K'
            : `当日日K两通道均未出（needDate=${needDate}, ths末根=${thsLast || '无'}, tencent末根=${tencentLast || '无'}）`,
        });
        continue;
      }
      const tail = bars.slice(-3);
      if (source === 'ths') {
        const sd = require(path.join(ROOT, 'lib', 'stockData'));
        let quote = null;
        let info = null;
        if (typeof sd.fetchTencentQuote === 'function') {
          try {
            info = sd.detectMarket(sym);
            quote = await sd.fetchTencentQuote(info.tencentCode);
          } catch (e) {
            console.warn(`[r39_daily_bars] ${sym} 腾讯实时行情校验失败，按原路径写入:`, e && e.message ? e.message : e);
            quote = null;
          }
        }
        if (isStaleSnapshot(tail[tail.length - 1], quote) === true) {
          const bar = tail[tail.length - 1];
          const targetDate = needDate || bar.date;
          console.warn(`[r39_daily_bars] 拦截同花顺未定稿末根 ${sym} ${bar.date} close=${bar.close} volume=${bar.volume} vs 腾讯实时 price=${quote.price} volume=${quote.volume}；改取腾讯历史`);
          let tencentBars = null;
          let tencentErr = null;
          try {
            if (!info) info = sd.detectMarket(sym);
            if (typeof sd.fetchTencentHistory === 'function') {
              tencentBars = await sd.fetchTencentHistory(info.tencentCode, 320);
            }
          } catch (e) {
            tencentErr = e && e.message ? e.message : String(e);
            console.warn(`[r39_daily_bars] ${sym} 腾讯历史补写失败:`, tencentErr);
          }
          const tbLast = Array.isArray(tencentBars) && tencentBars.length ? tencentBars[tencentBars.length - 1].date : null;
          if (Array.isArray(tencentBars) && tencentBars.length && String(tbLast) >= String(targetDate)) {
            const tTail = tencentBars.slice(-3);
            const r2 = daily.upsertBars(sym, tTail, { source: 'tencent' });
            out.push({
              symbol: sym,
              ok: r2.written > 0,
              source: 'tencent',
              written: r2.written,
              lastDate: tbLast,
              intercepted: 'ths_stale_snapshot',
              ...(r2.written > 0 ? {} : { reason: `拦截同花顺未定稿末根后腾讯历史写入 0 根（needDate=${targetDate}）` }),
            });
            continue;
          }
          out.push({
            symbol: sym,
            ok: false,
            reason: `拦截同花顺未定稿末根（${bar.date} close=${bar.close} volume=${bar.volume} 与腾讯实时价/量冲突），腾讯历史未返回当日终值（needDate=${targetDate}, tencent末根=${tbLast || '无'}${tencentErr ? `, tencentErr=${tencentErr}` : ''}），未写入该 ths 快照`,
            intercepted: 'ths_stale_snapshot',
          });
          continue;
        }
      }
      const r = daily.upsertBars(sym, tail, { source });
      out.push({ symbol: sym, ok: true, source, written: r.written, lastDate: tail[tail.length - 1].date });
    } catch (e) {
      out.push({ symbol: sym, ok: false, reason: e && e.message });
    }
  }
  return out;
}

async function main(argv = process.argv) {
  const dryRun = argv.includes('--dry-run');
  const doBackfill = argv.includes('--backfill');
  const doIncremental = argv.includes('--incremental');
  const doReport = argv.includes('--report');
  const sample = parseInt(arg('sample', '0', argv), 10) || 0;
  const symbolsArg = arg('symbols', null, argv);

  if (!doBackfill && !doIncremental && !doReport) {
    console.error('用法：--backfill | --incremental | --report [--sample N] [--symbols a,b] [--dry-run]');
    process.exitCode = 2;
    return;
  }

  const handle = dryRun ? null : lock.acquire('r39-dailybars', { meta: { job: 'daily-bars' } });
  if (!dryRun && !handle.ok) {
    console.error(`[LOCK] 已有实例在跑（holder pid=${handle.holder && handle.holder.pid}），本次跳过`);
    process.exitCode = 2;
    return;
  }

  try {
    let symbols;
    if (symbolsArg) symbols = symbolsArg.split(',').map(s => s.trim()).filter(Boolean);
    else if (sample > 0) symbols = await fetchUniverse(sample);
    else symbols = Array.from(require(path.join(ROOT, 'lib', 'emMainnetFetch')).loadWatchlist().keys());

    console.log(`=== 第39条-C 日K持久化（daily_bars）===`);
    console.log(`标的 ${symbols.length} 只${sample ? `（东财成交额榜样本）` : ''}${dryRun ? '｜DRY-RUN（未写库）' : ''}`);

    let results = [];
    let incFailed = 0;
    if (doBackfill || doReport) {
      results = await runBackfill(symbols, dryRun);
      const ok = results.filter(r => r.ok);
      console.log(`回填：成功 ${ok.length} / ${results.length}`);
      for (const r of results.filter(x => !x.ok)) console.error(`  [FAIL] ${r.symbol} ${r.reason}`);
      for (const r of ok.slice(0, 8)) {
        console.log(r.dryRun
          ? `  [OK] ${r.symbol} ${r.source} 取到 ${r.bars} 根（dry-run 未写）`
          : `  [OK] ${r.symbol} ${r.source} 写 ${r.written} 根，库内 ${r.total} 天，字段齐 ${r.withFields} 天`);
      }
    }
    if (doIncremental) {
      const needDate = resolveNeedDate();
      console.log(`增量基准交易日 ${needDate}（非交易日自动取最近交易日）`);
      const inc = await runIncremental(symbols, needDate);
      const ok = inc.filter(r => r.ok);
      console.log(`增量：成功 ${ok.length} / ${inc.length}`);
      for (const r of inc.filter(x => !x.ok)) console.error(`  [FAIL] ${r.symbol} ${r.reason}`);
      incFailed = inc.filter(r => !r.ok).length;
    }
    if (doReport) {
      // 「250 天可达」的判定必须按实测：每只统计 amount 与 turnover 同时 >0 的天数
      const daily = require(path.join(ROOT, 'lib', 'dailyBars'));
      const stats = results.filter(r => r.ok).map(r => {
        const bars = daily.readBars(r.symbol, 400);
        const both = bars.filter(b => b.amount > 0 && b.turnover > 0).length;
        const amtOnly = bars.filter(b => b.amount > 0).length;
        return { symbol: r.symbol, days: bars.length, both, amtOnly };
      });
      const total = stats.length;
      const reach250 = stats.filter(s => s.both >= 250).length;
      const reach140 = stats.filter(s => s.both >= 140).length;
      const avgDays = total ? (stats.reduce((a, s) => a + s.days, 0) / total) : 0;
      console.log(`\n=== 50 只样本实测（${total} 只有效）===`);
      console.log(`平均可入库天数 ${avgDays.toFixed(1)}｜amount+turnover 双双齐全 ≥250 天：${reach250} 只（${total ? (reach250 / total * 100).toFixed(1) : 0}%）｜≥140 天：${reach140} 只`);
      const bad = stats.filter(s => s.both < 250).sort((a, b) => a.both - b.both).slice(0, 10);
      if (bad.length) console.log('未达 250 天（按齐全天数升序前 10）：' + bad.map(s => `${s.symbol}:${s.both}/${s.days}`).join(' '));
      const report = {
        generatedAt: new Date().toISOString(),
        sampleSize: total,
        avgDays: Number(avgDays.toFixed(1)),
        reach250,
        reach140,
        reach250Pct: total ? Number((reach250 / total * 100).toFixed(1)) : 0,
        detail: stats,
      };
      const fs = require('fs');
      const outPath = path.join(ROOT, 'data', 'backfill', `r39-dailybars-sample-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.json`);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
      console.log(`报告：${path.relative(ROOT, outPath)}`);
    }
    const failed = results.filter(r => !r.ok).length;
    // [第61条 WB H1] 纯 --incremental 模式下 results 恒为空：只数 results 会让「两通道都缺当日」
    // 仍然退出码 0（日志有 [FAIL] 但定时任务汇报看不到）。必须把 inc 的失败一并计入。
    process.exitCode = (failed + incFailed) ? 1 : 0;
  } catch (e) {
    console.error('[FATAL]', e && e.stack ? e.stack : e);
    process.exitCode = 1;
  } finally {
    if (handle && handle.ok) lock.release(handle);
  }
}

if (require.main === module) {
  main();
}

// [第61条] 导出给 scripts/test_r39_daily_bars_incremental.js 做夹具断言（不改任何运行时行为）。
module.exports = { main, fetchBarsFor, runIncremental, resolveNeedDate, isStaleSnapshot };
