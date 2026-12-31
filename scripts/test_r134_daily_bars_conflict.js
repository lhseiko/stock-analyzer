'use strict';
/**
 * 第 134 条守卫：日K同日多源冲突仲裁 + 写入侧未定稿快照拦截（零网络、零业务 AI）。
 * C1–C6 对应 07-最终方案 v1 §四 M4；全部在临时库跑，不写生产 data/stock_analyzer.db。
 * 运行：node scripts/test_r134_daily_bars_conflict.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'r134-dailybars-'));
process.env.SA_DB_PATH = path.join(TMP_DIR, 'test.db');

// lib/db 初始化会输出大量重复 [DB] 日志（既有行为）；测试只过滤 [DB] 噪声，不影响断言输出。
const origLog = console.log;
const origWarn = console.warn;
const isDbNoise = (a) => a.map(String).join(' ').startsWith('[DB] ');
console.log = (...a) => { if (!isDbNoise(a)) origLog(...a); };
console.warn = (...a) => { if (!isDbNoise(a)) origWarn(...a); };

let pass = 0;
let fail = 0;
function ok(cond, name) {
  if (cond) { pass += 1; origLog(`  ✓ ${name}`); }
  else { fail += 1; origLog(`  ✗ ${name}`); }
}

const daily = require(path.join(ROOT, 'lib', 'dailyBars'));
const dbmod = require(path.join(ROOT, 'lib', 'db'));
const { computeVolumeEngine } = require(path.join(ROOT, 'lib', 'volumeEngine'));
const m = require(path.join(ROOT, 'scripts', 'r39_daily_bars.js'));
const SD_PATH = require.resolve(path.join(ROOT, 'lib', 'stockData'));
const actualSd = require(SD_PATH);
const realSdCache = require.cache[SD_PATH];

const ND = '2026-12-24';

function dayList(n, endDate) {
  const out = [];
  const end = new Date(`${endDate}T00:00:00Z`);
  for (let i = n - 1; i >= 0; i -= 1) {
    out.push(new Date(end.getTime() - i * 86400000).toISOString().slice(0, 10));
  }
  return out;
}

function mkBar(date, close, volume) {
  return {
    date,
    open: Number((close * 0.995).toFixed(4)),
    high: Number((close * 1.005).toFixed(4)),
    low: Number((close * 0.99).toFixed(4)),
    close,
    volume,
    amount: 0,
    turnover: 0,
  };
}

function mkBars(lastDate, { close = 22.22, volume = 15238213 } = {}) {
  const out = [];
  const base = Date.UTC(2026, 0, 1);
  for (let i = 0; i < 60; i += 1) {
    const d = new Date(base + i * 86400000).toISOString().slice(0, 10);
    out.push(mkBar(d, 10.2, 1000));
  }
  out[59] = mkBar(lastDate, close, volume);
  return out;
}

function installFake(sd) {
  require.cache[SD_PATH] = { id: SD_PATH, filename: SD_PATH, loaded: true, exports: sd };
  return () => {
    if (realSdCache) require.cache[SD_PATH] = realSdCache;
    else delete require.cache[SD_PATH];
  };
}

function mkFake({ quote = null, tencentHistory = null, withQuote = true }) {
  const calls = { ths: 0, tencent: 0, quote: 0 };
  const sd = {
    detectMarket: () => ({ tencentCode: 'sh600000' }),
    fetchThsHistory: async () => {
      calls.ths += 1;
      return mkBars(ND, { close: 22.22, volume: 15238213 });
    },
    fetchTencentHistory: async () => {
      calls.tencent += 1;
      return tencentHistory;
    },
  };
  if (withQuote) {
    sd.fetchTencentQuote = async () => {
      calls.quote += 1;
      return quote;
    };
  }
  return { sd, calls };
}

function rowsFor(symbol) {
  return dbmod.getDb().prepare('SELECT trade_date, source, close, volume FROM daily_bars WHERE symbol=? ORDER BY trade_date, source').all(symbol);
}

(async () => {
  console.log('\n[C1] 主样本 600460：读取侧仲裁 + 引擎第三步');
  {
    const dates = dayList(60, ND);
    const bars = dates.map((date, i) => {
      const isLast = i === dates.length - 1;
      const isPrev = i === dates.length - 2;
      let close = 21.90;
      let volume = 55439348;
      let amount = 0;
      let turnover = 0;
      if (i === 0) volume = 5000000; // 避免把当日量误判为 250 日新低（地量）
      if (isPrev) {
        close = 22.22;
        volume = 15238213;
        amount = 341235550;
        turnover = 0.916;
      }
      if (isLast) {
        close = 21.98;
        volume = 21263700;
      }
      return { ...mkBar(date, close, volume), amount, turnover };
    });
    // 12-24 前全部写 ths；12-23 另写腾讯终值行（腾讯日K单位为手，upsertBars 会 ×100 入库）
    daily.upsertBars('T134C1', bars.slice(0, bars.length - 1), {
      source: 'ths', fetchedAt: '2026-12-23T09:51:01.263Z',
    });
    daily.upsertBars('T134C1', [
      { ...mkBar(dates[58], 21.90, 31797800 / 100) },
      { ...mkBar(dates[59], 21.98, 21263700 / 100) },
    ], { source: 'tencent', fetchedAt: '2026-12-24T14:39:59.256Z' });

    const read = daily.readBars('T134C1', 320);
    const r23 = read.find(b => b.date === '2026-12-23');
    const r24 = read.find(b => b.date === '2026-12-24');
    ok(read.length === 60, `读回 60 根（实际 ${read.length}）`);
    ok(!!r23 && r23.source === 'tencent', '12-23 冲突日选 tencent');
    ok(!!r23 && r23.close === 21.90, `12-23 close=21.90（实际 ${r23 && r23.close}）`);
    ok(!!r23 && r23.volume === 31797800, `12-23 volume=31797800（实际 ${r23 && r23.volume}）`);
    ok(!!r23 && r23.amount === 0 && r23.turnover === 0, '12-23 不向 ths 冲突行借 amount/turnover');
    ok(!!r24 && r24.source === 'tencent' && r24.close === 21.98 && r24.volume === 21263700, '12-24 取 tencent 21.98 / 21263700');

    const ve = computeVolumeEngine({ bars: read, barsSource: 'local-daily-bars' });
    const pj = ve && ve.posJudgment;
    ok(!!ve && ve.ok === true && !!pj, 'computeVolumeEngine 产出 posJudgment');
    ok(!!pj && Math.abs(pj.price.chgPct - 0.3653) <= 0.01, `chgPct≈+0.3653%（实际 ${pj && pj.price.chgPct}）`);
    ok(!!pj && pj.price.walk === '震荡', `price.walk=震荡（实际 ${pj && pj.price.walk}）`);
    ok(!!pj && pj.volume.tier === '缩量', `volume.tier=缩量（实际 ${pj && pj.volume.tier}）`);
    ok(!!pj && Math.abs(pj.volume.ratio20 - 0.39) <= 0.01, `ratio20≈0.39（实际 ${pj && pj.volume.ratio20}）`);
    ok(!!pj && String(pj.summary || '').includes('缩量 + 震荡'), '引擎第三步 summary 含「缩量 + 震荡」');

    const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
    const step3Line = appSrc.split('\n').find(l => l.includes('第三步 · 量能 × 涨跌幅'));
    ok(!!step3Line && step3Line.includes('esc(vol.tier)') && step3Line.includes("' + ' + (pri.walk"),
      '前端第三步模板按 vol.tier + pri.walk 拼装');
    const rendered = pj ? `${pj.volume.tier}${pj.volume.extreme ? `（${pj.volume.extreme}）` : ''} + ${pj.price.walk || '方向不明'}` : '';
    ok(rendered === '缩量 + 震荡', `前端第三步文案 = ${rendered}`);
  }

  console.log('\n[C2] 无冲突不回归：ths 字段全且价同量差 <1% → 仍选 ths');
  {
    daily.upsertBars('T134C2', [
      { ...mkBar('2026-12-22', 10, 1000000), amount: 1000, turnover: 0.5 },
    ], { source: 'ths', fetchedAt: '2026-12-22T09:00:00.000Z' });
    daily.upsertBars('T134C2', [
      { ...mkBar('2026-12-22', 10.02, 10005) }, // 10005 手 = 1,000,500 股，差 0.05%
    ], { source: 'tencent', fetchedAt: '2026-12-23T09:00:00.000Z' });
    const r = daily.readBars('T134C2', 10);
    ok(r.length === 1 && r[0].source === 'ths', '无冲突日仍按原评分选 ths');
    ok(r[0] && r[0].amount === 1000 && r[0].turnover === 0.5, 'ths 的 amount/turnover 原样保留');
  }

  console.log('\n[C3] 单源不回归：只有 ths 的日期原样返回');
  {
    daily.upsertBars('T134C3', [
      { ...mkBar('2026-12-22', 11.11, 123456), amount: 777, turnover: 0.8 },
    ], { source: 'ths', fetchedAt: '2026-12-22T09:00:00.000Z' });
    const r = daily.readBars('T134C3', 10);
    ok(r.length === 1 && r[0].source === 'ths' && r[0].close === 11.11 && r[0].volume === 123456,
      '单源行原样返回');
  }

  console.log('\n[C4] 仅成交量冲突：close 相同、volume 差 58% → 选 tencent 的量');
  {
    daily.upsertBars('T134C4', [
      { ...mkBar('2026-12-23', 21.90, 15238213), amount: 341235550, turnover: 0.916 },
    ], { source: 'ths', fetchedAt: '2026-12-23T09:51:01.263Z' });
    daily.upsertBars('T134C4', [
      { ...mkBar('2026-12-23', 21.90, 31797800 / 100) },
    ], { source: 'tencent', fetchedAt: '2026-12-24T14:39:59.256Z' });
    const r = daily.readBars('T134C4', 10);
    ok(r.length === 1 && r[0].source === 'tencent', '仅量冲突仍选 tencent');
    ok(r[0] && r[0].close === 21.90 && r[0].volume === 31797800 && r[0].amount === 0,
      'close 相同仍取 tencent 的 volume，不借 ths amount');
  }

  console.log('\n[C5] 写入侧拒写：拦截同花顺未定稿末根');
  {
    // 腾讯历史含当日终值 → 改写 tencent 末 3 根，不写 ths 快照
    const q = { date: ND, price: 21.98, volume: 21263700, dateFallback: false };
    const tb = mkBars(ND, { close: 21.98, volume: 212637 });
    let f = mkFake({ quote: q, tencentHistory: tb });
    let un = installFake(f.sd);
    let inc = await m.runIncremental(['T134C5'], ND);
    un();
    ok(inc.length === 1 && inc[0].ok === true && inc[0].source === 'tencent' && inc[0].intercepted === 'ths_stale_snapshot',
      '末根冲突 → 走腾讯历史并以 tencent 写入');
    let rows = rowsFor('T134C5');
    ok(rows.length === 3 && rows.every(r => r.source === 'tencent'), '库中只写 tencent 末 3 根，无 ths 快照行');
    const dayRow = rows.find(r => r.trade_date === ND);
    ok(!!dayRow && dayRow.close === 21.98 && dayRow.volume === 21263700, '当日 tencent 21.98 / 21263700 入库');

    // 腾讯历史也无当日终值 → 不写 ths 快照，ok:false 且 reason 明确
    f = mkFake({ quote: q, tencentHistory: mkBars('2026-12-23', { close: 21.90, volume: 317978 }) });
    un = installFake(f.sd);
    inc = await m.runIncremental(['T134C5B'], ND);
    un();
    ok(inc.length === 1 && inc[0].ok === false && inc[0].intercepted === 'ths_stale_snapshot',
      '腾讯历史无当日终值 → ok:false');
    ok(String(inc[0] && inc[0].reason).includes('拦截同花顺未定稿末根')
      && String(inc[0] && inc[0].reason).includes('腾讯历史未返回当日终值')
      && String(inc[0] && inc[0].reason).includes(ND),
      'reason 明确含拦截原因/腾讯无当日/needDate');
    ok(rowsFor('T134C5B').length === 0, '库中无任何新行（未写坏 ths 快照）');

    origLog('  · 边界记录：C5 仅校验 tail 末根；tail 前两根不做实时 quote 校验（07 §五/§六残余风险）');
  }

  console.log('\n[C6] 写入侧 fail-open：quote null / dateFallback / 日期不一致 / 旧夹具无 fetchTencentQuote');
  {
    const staleBar = mkBar(ND, 22.22, 15238213);
    ok(m.isStaleSnapshot(staleBar, null) === null, 'quote null → null（fail-open）');
    ok(m.isStaleSnapshot(staleBar, { date: ND, price: 21.98, volume: 21263700, dateFallback: true }) === null,
      'dateFallback=true → null（fail-open）');
    ok(m.isStaleSnapshot(staleBar, { date: '2026-12-23', price: 21.98, volume: 21263700, dateFallback: false }) === null,
      '日期不一致 → null（fail-open）');

    const cases = [
      { sym: 'T134C6A', quote: null, withQuote: true, name: 'quote=null' },
      { sym: 'T134C6B', quote: { date: ND, price: 21.98, volume: 21263700, dateFallback: true }, withQuote: true, name: 'dateFallback=true' },
      { sym: 'T134C6C', quote: { date: '2026-12-23', price: 21.98, volume: 21263700, dateFallback: false }, withQuote: true, name: 'quote 日期不一致' },
      { sym: 'T134C6D', quote: null, withQuote: false, name: '旧夹具无 fetchTencentQuote' },
    ];
    for (const c of cases) {
      const f = mkFake({ quote: c.quote, tencentHistory: mkBars(ND, { close: 21.98, volume: 212637 }), withQuote: c.withQuote });
      const un = installFake(f.sd);
      const inc = await m.runIncremental([c.sym], ND);
      un();
      ok(inc.length === 1 && inc[0].ok === true && inc[0].source === 'ths', `${c.name} → 按原路径写入 ths`);
      const rows = rowsFor(c.sym);
      const dayRow = rows.find(r => r.trade_date === ND);
      ok(!!dayRow && dayRow.source === 'ths' && dayRow.close === 22.22 && dayRow.volume === 15238213,
        `${c.name} → 库中保留 ths 原末根`);
      ok(f.calls.tencent === 0, `${c.name} → 未调用腾讯历史补写`);
    }
  }

  ok(typeof actualSd.fetchTencentQuote === 'function', 'lib/stockData.js 已追加导出 fetchTencentQuote');

  console.log(`\n第134条守卫：${pass}/${pass + fail} 通过${fail ? `，${fail} 条失败` : ''}`);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => {
  console.error('[FATAL]', e && e.stack ? e.stack : e);
  process.exitCode = 1;
}).finally(() => {
  try { dbmod.closeDb(); } catch (_) { /* ignore */ }
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});