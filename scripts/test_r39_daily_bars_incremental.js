'use strict';
/**
 * 第 61 条守卫：日K增量「当日缺口」不再被记成成功（零网络，夹具注入 fake）。
 * 7 夹具（提案 F1–F4 + WB H3 补 F5/F6 + Trae 补 F7）+ 腾讯成交量单位硬断言。
 * 运行：node scripts/test_r39_daily_bars_incremental.js
 */
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SD_PATH = require.resolve(path.join(ROOT, 'lib', 'stockData'));
const SCRIPT = path.join(__dirname, 'r39_daily_bars.js');
const ND = '2026-12-14';          // 夹具固定基准日（不依赖真实今天）
const OLD = '2026-12-11';         // 同花顺慢半拍时的末根

let pass = 0;
let fail = 0;
function ok(condition, name) {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.error(`  ✗ ${name}`); }
}

// 60 根日K，末根 = lastDate（格式合法、日期升序）
function mkBars(lastDate, lastVolume = 1000) {
  const out = [];
  const base = Date.UTC(2026, 0, 1);
  for (let i = 0; i < 60; i += 1) {
    const d = new Date(base + i * 86400000).toISOString().slice(0, 10);
    out.push({ date: d, open: 10, high: 10.5, low: 9.8, close: 10.2, volume: i === 59 ? lastVolume : 1000, amount: 0, turnover: 0 });
  }
  out[59].date = lastDate;
  return out;
}

function installFake(fake) {
  require.cache[SD_PATH] = { id: SD_PATH, filename: SD_PATH, loaded: true, exports: fake };
  return () => { delete require.cache[SD_PATH]; };
}

function fakeSd(spec) {
  const calls = { ths: 0, tencent: 0 };
  return {
    calls,
    sd: {
      detectMarket: () => ({ tencentCode: 'sh600000' }),
      fetchThsHistory: async () => {
        calls.ths += 1;
        return spec.ths(calls.ths);
      },
      fetchTencentHistory: async () => {
        calls.tencent += 1;
        return spec.tencent(calls.tencent);
      },
    },
  };
}

function cleanTestRows() {
  try {
    const { getDb } = require(path.join(ROOT, 'lib', 'db'));
    getDb().prepare("DELETE FROM daily_bars WHERE symbol LIKE 'T61%'").run();
  } catch (_) { /* 清不掉不影响断言，末尾再试一次 */ }
}

// ── 子进程模式：真跑 CLI 的退出码链路（F4 / F6）──
if (process.argv.includes('--child')) {
  const oneFail = process.argv.includes('--one-fail');
  const m = require(SCRIPT);
  const needDate = m.resolveNeedDate();
  const symbols = ['T61OK1', 'T61OK2', 'T61OK3', 'T61OK4', 'T61OK5', 'T61OK6', 'T61OK7'];
  if (oneFail) symbols.push('T61FAIL'); else symbols.push('T61OK8');
  const { sd } = fakeSd({
    ths: () => mkBars(needDate),
    tencent: () => mkBars(needDate),
  });
  // 两只通道对 T61FAIL 都只到前一交易日
  // 腾讯通道拿到的是 tencentCode（如 sh600000），不是原始 6 位 symbol，故用 curSym 记录本次标的
  let curSym = null;
  sd.fetchThsHistory = async (sym) => { curSym = sym; return mkBars(oneFail && sym === 'T61FAIL' ? OLD : needDate); };
  sd.fetchTencentHistory = async () => mkBars(oneFail && curSym === 'T61FAIL' ? OLD : needDate);
  installFake(sd);
  m.main(['--incremental', '--symbols', symbols.join(',')])
    .then(() => { /* main 已设 process.exitCode */ })
    .catch((e) => { console.error(e && e.stack ? e.stack : e); process.exitCode = 9; });
} else {
  runMain();
}

function runMain() {
  const m = require(SCRIPT);
  const daily = require(path.join(ROOT, 'lib', 'dailyBars'));

  cleanTestRows();

  console.log('[F0] 导出面与 needDate 解析');
  ok(typeof m.fetchBarsFor === 'function' && typeof m.runIncremental === 'function' && typeof m.resolveNeedDate === 'function', '导出 fetchBarsFor / runIncremental / resolveNeedDate');
  ok(m.resolveNeedDate(ND) === ND, `交易日 needDate = 当天（${ND}）`);
  ok(m.resolveNeedDate('2026-12-13') === OLD, '非交易日（周日 12-13）needDate = 最近交易日 12-11（WB H2 / Trae 议题二）');
  ok(m.resolveNeedDate('2026-12-12') === OLD, '非交易日（周六 12-12）needDate = 最近交易日 12-11');

  (async () => {
    console.log('\n[F1] 同花顺含当日 → 用同花顺');
    let f = fakeSd({ ths: () => mkBars(ND), tencent: () => mkBars(ND) });
    let un = installFake(f.sd);
    let r = await m.fetchBarsFor('T61F1', ND);
    un();
    ok(r.source === 'ths' && f.calls.tencent === 0, '同花顺末根=当日 → source=ths，未走腾讯');

    console.log('\n[F2] 同花顺缺当日、腾讯补 → 用腾讯（含成交量单位硬断言）');
    f = fakeSd({ ths: () => mkBars(OLD), tencent: () => mkBars(ND, 12345) });
    un = installFake(f.sd);
    r = await m.fetchBarsFor('T61F2', ND);
    ok(r.source === 'tencent', '同花顺末根旧 → 退腾讯');
    ok(f.calls.ths === 2, '同花顺两次 attempt 都跑过（末根旧不提前 return，WB H3）');
    const incF2 = await m.runIncremental(['T61F2'], ND);
    un();
    ok(incF2.length === 1 && incF2[0].ok === true && incF2[0].source === 'tencent', '增量该只成功、source=tencent');
    ok(incF2[0].lastDate === ND, `写入末根 = ${ND}`);
    const { getDb } = require(path.join(ROOT, 'lib', 'db'));
    const row = getDb().prepare('SELECT * FROM daily_bars WHERE symbol=? AND trade_date=?').get('T61F2', ND);
    ok(!!row && row.source === 'tencent', '库里当日出现 source=tencent 一行');
    ok(!!row && row.amount === 0 && row.turnover === 0, '腾讯行 amount / turnover = 0（真缺，不补值）');
    ok(!!row && row.amount_estimated === 0 && row.turnover_estimated === 0, '腾讯行无「推算值」标记（不污染口径红线）');
    ok(!!row && row.volume === 1234500, `腾讯成交量单位 = 手×100（入库 ${row && row.volume}，期望 1234500）`);

    console.log('\n[F3] 两通道都缺当日 → 该只失败');
    f = fakeSd({ ths: () => mkBars(OLD), tencent: () => mkBars(OLD) });
    un = installFake(f.sd);
    const incF3 = await m.runIncremental(['T61F3'], ND);
    un();
    ok(incF3.length === 1 && incF3[0].ok === false, '该只 ok=false');
    const reason = (incF3[0] && incF3[0].reason) || '';
    ok(reason.includes(ND) && reason.includes(OLD) && /ths末根/.test(reason) && /tencent末根/.test(reason), '原因含 needDate 与两通道末根：' + reason.slice(0, 70));

    console.log('\n[F5] 同花顺第一次抛异常、第二次含当日 → 重试语义');
    let n = 0;
    f = fakeSd({
      ths: () => {
        n += 1;
        if (n === 1) throw new Error('502 Bad Gateway');
        return mkBars(ND);
      },
      tencent: () => mkBars(ND),
    });
    un = installFake(f.sd);
    r = await m.fetchBarsFor('T61F5', ND);
    un();
    ok(r.source === 'ths' && f.calls.ths === 2, '第一次 502 → 第二次拿到当日仍用同花顺（没被误退腾讯）');

    console.log('\n[F7] 非交易日 --force → 按最近交易日判当日');
    f = fakeSd({ ths: () => mkBars(OLD), tencent: () => mkBars(OLD) });
    un = installFake(f.sd);
    const incF7 = await m.runIncremental(['T61F7'], m.resolveNeedDate('2026-12-13'));
    un();
    ok(incF7.length === 1 && incF7[0].ok === true, '周日跑 → needDate=周五 12-11，两通道含 12-11 → 成功（不误报全失败）');
    ok(incF7[0] && incF7[0].lastDate === OLD, `写入末根 = 最近交易日 ${OLD}`);

    console.log('\n[F4/F6] 退出码链路（真跑 CLI 子进程）');
    const all = runChild('--all');
    ok(all.code === 0, `8 只全过 → 退出码 0（实际 ${all.code}）`);
    ok(/增量：成功 8 \/ 8/.test(all.out), '汇总行「增量：成功 8 / 8」');
    const oneFail = runChild('--one-fail');
    ok(oneFail.code === 1, `1 只失败 → 退出码 1（实际 ${oneFail.code}，钉 WB H1）`);
    ok(/增量：成功 7 \/ 8/.test(oneFail.out), '汇总行「增量：成功 7 / 8」');
    ok(/\[FAIL\] T61FAIL/.test(oneFail.out) && /needDate=/.test(oneFail.out), '日志有 [FAIL] 行且含 needDate');
    // 非 dry-run 子进程会写库，清理测试行
    cleanTestRows();

    const total = pass + fail;
    console.log(`\n第61条守卫：${pass}/${total} 通过${fail ? `，${fail} 条失败` : ''}`);
    process.exitCode = fail ? 1 : 0;
  })().catch((e) => {
    console.error('[FATAL]', e && e.stack ? e.stack : e);
    process.exitCode = 1;
  });
}

function runChild(flag) {
  try {
    const out = execFileSync(process.execPath, [__filename, '--child', flag], {
      cwd: ROOT, encoding: 'utf8', timeout: 120000,
    });
    return { code: 0, out };
  } catch (e) {
    return { code: typeof e.status === 'number' ? e.status : -1, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}
