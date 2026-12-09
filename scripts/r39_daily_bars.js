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

function arg(name, def = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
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

async function fetchBarsFor(symbol) {
  const sd = require(path.join(ROOT, 'lib', 'stockData'));
  // 同花顺 all.js/last.js 在批量拉取时会偶发 502（实测 50 只连拉 000158 连吃两次 502），
  // 退一次再试；仍不行才落腾讯（腾讯只有 OHLCV，字段全 0 —— 那才是真缺口）。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const ths = await sd.fetchThsHistory(symbol, 320);
      if (Array.isArray(ths) && ths.length >= 60) return { source: 'ths', bars: ths };
    } catch (_) { /* 重试 */ }
    if (attempt === 0) await new Promise(r => setTimeout(r, 600));
  }
  const info = sd.detectMarket(symbol);
  const tencent = await sd.fetchTencentHistory(info.tencentCode, 320);
  if (Array.isArray(tencent) && tencent.length >= 60) return { source: 'tencent', bars: tencent };
  return { source: null, bars: [] };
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

async function runIncremental(symbols) {
  const daily = require(path.join(ROOT, 'lib', 'dailyBars'));
  const out = [];
  for (const it of symbols) {
    const sym = it.symbol || it;
    try {
      const { source, bars } = await fetchBarsFor(sym);
      if (!source) { out.push({ symbol: sym, ok: false, reason: '无日K' }); continue; }
      const tail = bars.slice(-3);
      const r = daily.upsertBars(sym, tail, { source });
      out.push({ symbol: sym, ok: true, source, written: r.written, lastDate: tail[tail.length - 1].date });
    } catch (e) {
      out.push({ symbol: sym, ok: false, reason: e && e.message });
    }
  }
  return out;
}

(async () => {
  const dryRun = process.argv.includes('--dry-run');
  const doBackfill = process.argv.includes('--backfill');
  const doIncremental = process.argv.includes('--incremental');
  const doReport = process.argv.includes('--report');
  const sample = parseInt(arg('sample', '0'), 10) || 0;
  const symbolsArg = arg('symbols', null);

  if (!doBackfill && !doIncremental && !doReport) {
    console.error('用法：--backfill | --incremental | --report [--sample N] [--symbols a,b] [--dry-run]');
    process.exit(2);
  }

  const handle = dryRun ? null : lock.acquire('r39-dailybars', { meta: { job: 'daily-bars' } });
  if (!dryRun && !handle.ok) {
    console.error(`[LOCK] 已有实例在跑（holder pid=${handle.holder && handle.holder.pid}），本次跳过`);
    process.exit(2);
  }

  try {
    let symbols;
    if (symbolsArg) symbols = symbolsArg.split(',').map(s => s.trim()).filter(Boolean);
    else if (sample > 0) symbols = await fetchUniverse(sample);
    else symbols = Array.from(require(path.join(ROOT, 'lib', 'emMainnetFetch')).loadWatchlist().keys());

    console.log(`=== 第39条-C 日K持久化（daily_bars）===`);
    console.log(`标的 ${symbols.length} 只${sample ? `（东财成交额榜样本）` : ''}${dryRun ? '｜DRY-RUN（未写库）' : ''}`);

    let results = [];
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
      const inc = await runIncremental(symbols);
      const ok = inc.filter(r => r.ok);
      console.log(`增量：成功 ${ok.length} / ${inc.length}`);
      for (const r of inc.filter(x => !x.ok)) console.error(`  [FAIL] ${r.symbol} ${r.reason}`);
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
    process.exitCode = failed ? 1 : 0;
  } catch (e) {
    console.error('[FATAL]', e && e.stack ? e.stack : e);
    process.exitCode = 1;
  } finally {
    if (handle && handle.ok) lock.release(handle);
  }
})();
