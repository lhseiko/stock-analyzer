#!/usr/bin/env node
// scripts/r39_verify.js — 第39条 自检（施工方自验，供验收方复核用）
//
// 覆盖：B（em-api 落库/闭合/source 说谎防护）、C（daily_bars 覆盖+读侧本地优先+字段可用）、
//       A（sentiment 白名单四键 + 判断类键仍被拒）、锁（无残留）。
// 用法：node scripts/r39_verify.js            全部
//       node scripts/r39_verify.js --quick    跳过网络（只查库/配置/代码）
'use strict';

const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const { getDb } = require(path.join(ROOT, 'lib', 'db'));
const ledger = require(path.join(ROOT, 'lib', 'capitalFlowLedger'));
const daily = require(path.join(ROOT, 'lib', 'dailyBars'));
const feedIngest = require(path.join(ROOT, 'lib', 'feedIngest'));
const { isTradingDay, previousTradingDay } = require(path.join(ROOT, 'lib', 'cnTradingCalendar'));
const { localDate } = require(path.join(ROOT, 'lib', 'localDate'));

let pass = 0;
let fail = 0;
function ok(cond, name) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.error(`  ✗ ${name}`); }
}

(async () => {
  const db = getDb();
  const today = localDate();
  const tradeDate = isTradingDay(today) ? today : previousTradingDay(today);
  const watch = require(path.join(ROOT, 'lib', 'emMainnetFetch')).loadWatchlist();

  console.log('\n[B] em-api 落库与口径');
  const emRows = db.prepare(
    `SELECT * FROM capital_flow_daily WHERE source='em-api' AND trade_date=? AND status='ok'`
  ).all(tradeDate);
  ok(emRows.length >= 7, `em-api 最新交易日 ${tradeDate} 行数=${emRows.length}（watchlist ${watch.size} 只）`);
  const badClose = emRows.filter(r => Math.abs((r.super_large_net || 0) + (r.large_net || 0) + (r.medium_net || 0) + (r.small_net || 0)) > 1_500_000);
  ok(badClose.length === 0, `四档闭合全部 ≤ 容差（越界 ${badClose.length} 只）`);
  const badGap = emRows.filter(r => Math.abs((r.main_net || 0) - ((r.super_large_net || 0) + (r.large_net || 0))) > 1_500_000);
  ok(badGap.length === 0, `主力 = 超大+大 全部 ≤ 容差（越界 ${badGap.length} 只）`);
  ok(emRows.every(r => r.net_amount === null), 'em-api 行 net_amount 一律 null（不写 0 冒充当日净额为 0）');
  const derived = db.prepare(`SELECT COUNT(*) n FROM capital_flow_daily WHERE source LIKE '%derived%' OR source LIKE 'sina-derived%'`).get();
  ok(derived.n === 0, `无 sina-derived 类派生源行（${derived.n}）`);
  ok(ledger.DEFAULT_MERGED_SOURCES.includes('em-api') && ledger.EXTERNAL_SOURCES.includes('em-api'),
    'em-api 已进 DEFAULT_MERGED_SOURCES 与 EXTERNAL_SOURCES');
  const cov = ledger.getExternalCoverage('sh601318');
  ok(cov.lastSource === 'em-api', `601318 末日来源标 em-api（实际 ${cov.lastSource}）`);

  console.log('\n[C] daily_bars 覆盖与读侧');
  const perSym = [];
  for (const sym of Array.from(watch.keys())) {
    const n = daily.countBars(sym);
    const withFields = daily.readBars(sym, 400).filter(b => b.amount > 0 && b.turnover > 0).length;
    perSym.push({ sym, n, withFields });
  }
  ok(perSym.every(x => x.n >= 140), `watchlist 8 只 daily_bars 均 ≥140 天（最少 ${Math.min(...perSym.map(x => x.n))}）`);
  ok(perSym.every(x => x.withFields >= 140), `8 只 amount+turnover 齐全均 ≥140 天（最少 ${Math.min(...perSym.map(x => x.withFields))}）`);
  const volCode = fs.readFileSync(path.join(ROOT, 'lib', 'volumeEngine.js'), 'utf8');
  ok(/hasAmount = amounts\.some\(a => a > 0\)/.test(volCode) && /hasTurnover = turnovers\.some\(t => t > 0\)/.test(volCode),
    'volumeEngine 字段可用性断言原样保留（:234/:235 未被改）');
  ok(!/表命中[\s\S]{0,20}不报|localHit[\s\S]{0,20}suppress/i.test(volCode),
    'volumeEngine 内无「表命中即抑制 dataGaps」短路');
  const klCode = fs.readFileSync(path.join(ROOT, 'lib', 'klineChain.js'), 'utf8');
  ok(/localFirst/.test(klCode) && /LOCAL_SOURCE/.test(klCode), 'klineChain 增加本地优先开关（读侧唯一改动点）');

  if (!process.argv.includes('--quick')) {
    const ve = require(path.join(ROOT, 'lib', 'volumeEngine'));
    const sd = require(path.join(ROOT, 'lib', 'stockData'));
    const quote = await sd.getQuote('600460').catch(() => null);
    const res = await ve.analyzeVolume('600460', '士兰微', quote, {}).catch(e => ({ err: e.message }));
    ok(!res.err && res.barsSource === 'local-daily-bars', `士兰微量能读取本地表（实际 ${res.barsSource || res.err}）`);
    const bars = res.bars || [];
    const lastAmt = bars.length ? bars[bars.length - 1].amount : 0;
    ok(lastAmt > 0, `末根成交额 >0（${(lastAmt / 1e8).toFixed(2)} 亿），不再被「腾讯无字段」吞掉`);
    ok(!(res.dataGaps || []).some(g => g.includes('成交额数据不足')), 'dataGaps 不再报「成交额数据不足」');
    ok((res.dataNotes || []).some(n => n.includes('推算值')), '推算段仍被如实披露（dataNotes 保留口径说明）');
  }

  console.log('\n[A] sentiment 白名单与判断类键');
  const wl = feedIngest.whitelist();
  ok(Array.isArray(wl.prefixes.sentiment) && wl.prefixes.sentiment.length === 4, 'sentiment 前缀四键已登记');
  for (const kp of ['sentiment.heat', 'sentiment.sample_count', 'sentiment.bull_ratio', 'sentiment.date']) {
    ok(feedIngest.keyAllowed(kp, 'sentiment', 'external_agent'), `${kp} 外部供料可写`);
  }
  ok(!feedIngest.keyAllowed('sentiment.score', 'sentiment', 'external_agent'), 'sentiment.score 仍被白名单拒（判断类键进不来）');
  ok(!feedIngest.keyAllowed('sentiment.bullish', 'sentiment', 'external_agent'), 'sentiment.bullish 仍被黑名单拒');

  console.log('\n[锁] 无残留');
  const lockDir = path.join(ROOT, 'data', 'locks');
  const locks = fs.existsSync(lockDir) ? fs.readdirSync(lockDir).filter(f => f.endsWith('.lock')) : [];
  ok(locks.length === 0, `跑完后无残留锁文件（${locks.join(',') || '无'}）`);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
  process.exit(fail === 0 ? 0 : 1);
})();
