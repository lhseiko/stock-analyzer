'use strict';
/**
 * 第 22 条 20261205d：资金流换源回归（纯桩，零网络）。
 *
 * 替代原「东财多主机回退」测试（test_moneyflow_hosts.js 的老断言已随换源失效）。
 * 覆盖六件事：
 *   1. 新浪四档解析（r0..r3 净额、netamount 全单净额、无 mainNet）
 *   2. 账本幂等（同 symbol+trade_date+source 不重复插行）
 *   3. G1 满位校验（账本 1 天不得输出「近5日」）
 *   4. 结论层口径（source=sina-ledger、truthNetInflow=null、仍能出分）
 *   5. 源不可用降级（不写空行、summary=null、daily=[]）
 *   6. health 探针已改新浪四档 / 腾讯日K
 *
 * @test-scope: local
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { promisify } = require('util');

// 账本写到临时库，避免污染 data/stock_analyzer.db；须在 require 业务模块前设置
const TMP_DB = path.join(os.tmpdir(), `sa_cf_ledger_${process.pid}_${Date.now()}.db`);
process.env.SA_DB_PATH = TMP_DB;

let pass = 0;
let fail = 0;
function ok(condition, name) {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.error(`  ✗ ${name}`); }
}
function mockModule(modulePath, exports) {
  require.cache[modulePath] = { id: modulePath, filename: modulePath, loaded: true, exports };
}

// 2026-12-05 实测 601318 新浪原文（四档之和 = netamount，已核到分）
const SINA_PAYLOAD = {
  r0_in: '983388238.42', r0_out: '1099559553.99',
  r1_in: '516014408.12', r1_out: '469041789.03',
  r2_in: '63235549.00', r2_out: '65200724.00',
  r3_in: '4476638.00', r3_out: '5353917.00',
  netamount: '-72041150.48',
  name: '中国平安', trade: '55.17',
};

const state = { sinaMode: 'ok', sinaCalls: 0 };
const axiosStub = {
  get: async url => {
    const u = String(url);
    if (/MoneyFlow\.ssi_ssfx_flzjtj/.test(u)) {
      state.sinaCalls += 1;
      if (state.sinaMode === 'fail') throw new Error('mock sina failed');
      return { data: SINA_PAYLOAD };
    }
    if (/datacenter-web\.eastmoney\.com/.test(u)) return { data: { data: null } };
    if (/eastmoney/.test(u)) throw Object.assign(new Error('mock eastmoney blocked'), { code: 'ECONNRESET' });
    throw new Error(`undeclared axios endpoint ${u}`);
  },
};
mockModule(require.resolve('axios'), axiosStub);

function execFile() {}
execFile[promisify.custom] = async () => { throw new Error('mock curl failed'); };
mockModule(require.resolve('child_process'), { execFile });

const root = path.join(__dirname, '..');
mockModule(require.resolve(path.join(root, 'lib', 'channelGateway.js')), {
  getTurnoverSeries: async () => ({ data: [], usedChannel: 'none', fallbacks: [] }),
});
mockModule(require.resolve(path.join(root, 'lib', 'volumeEngine.js')), {
  analyzeVolume: async () => null,
  _walkTier5: () => '震荡',
});
mockModule(require.resolve(path.join(root, 'lib', 'priceActionHub.js')), { getPriceActionSnapshot: async () => null });
mockModule(require.resolve(path.join(root, 'lib', 'zoneLevelsHint.js')), { deriveLevelHints: () => null });

function socketStub(isTls) {
  return opts => {
    const s = new EventEmitter();
    s.setTimeout = () => {};
    s.destroy = () => {};
    process.nextTick(() => s.emit(isTls ? 'secureConnect' : 'connect'));
    return s;
  };
}
mockModule(require.resolve('net'), { connect: socketStub(false) });
mockModule(require.resolve('tls'), { connect: socketStub(true) });

const CF = require(path.join(root, 'lib', 'capitalFlow.js'));

const history = Array.from({ length: 60 }, (_, i) => ({
  date: `2026-10-${String((i % 28) + 1).padStart(2, '0')}`,
  open: 10, high: 10.2, low: 9.8, close: 10,
  volume: 10000, amount: 10000000, turnover: 1,
}));
const quote = { price: 10, prevClose: 9.8, changePct: 2, volume: 1000000, amount: 100000000, turnover: 1, date: '2026-12-04' };

async function main() {
  console.log('[22] 新浪四档解析与账本写入');
  const rows = await CF.fetchDailyMoneyFlow('601318');
  ok(Array.isArray(rows) && rows.length === 1, `首次取数写入账本 1 行（实际 ${rows.length}）`);
  const r = rows[0] || {};
  ok(r.source === 'sina', `行来源标 sina（实际 ${r.source}）`);
  ok(r.mainNet == null, `行内不含 mainNet（null/undefined 皆可，四档不冒充主力；实际 ${r.mainNet}）`);
  ok(Math.abs(r.netAmount - (-72041150.48)) < 1, `全单净额取 netamount（实际 ${r.netAmount}）`);
  ok(Math.abs(r.superLargeNet - (983388238.42 - 1099559553.99)) < 1, '超大单净额 = r0_in − r0_out');
  ok(Math.abs(r.largeNet - (516014408.12 - 469041789.03)) < 1, '大单净额 = r1_in − r1_out');
  ok(typeof r.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.date), `交易日按日历补齐（${r.date}）`);

  const again = await CF.fetchDailyMoneyFlow('601318');
  ok(again.length === 1, `同键幂等，不重复插行（实际 ${again.length}）`);

  console.log('\n[22] G1 满位校验与结论层口径');
  // [第45条 S2 20261211d] 口径变更后本用例必须钉死「已定稿时刻」，否则会随真实时钟红绿摆动：
  // 盘前/盘中跑 → 当日行未过 15:40 定稿线 → 被裁出累计窗口 → actualDays=0（这是新口径的正确行为，
  // 不是缺陷）。此处注入 now = 当日 16:00（已定稿），断言口径不变：账本 1 天、未满 5 日不出 5d。
  // 注：注入点 opts.now 仅供测试确定性，生产调用方一律不传。
  const analysis = await CF.analyzeCapitalFlow('601318', '中国平安', quote, history, { now: rows[0].date + 'T16:00:00+08:00' });
  ok(analysis.moneyFlow.source === 'sina-ledger', `source=sina-ledger（实际 ${analysis.moneyFlow.source}）`);
  ok(analysis.moneyFlow.truthNetInflow === null, 'truthNetInflow 恒 null（主力无源）');
  const sm = analysis.moneyFlow.summary && analysis.moneyFlow.summary.summary;
  ok(!!sm && !sm['5d'], '账本仅 1 天 → 不输出近5日（G1 满位）');
  ok(analysis.moneyFlow.actualDays === 1, `actualDays=1（实际 ${analysis.moneyFlow.actualDays}）`);
  ok(analysis.conclusion && analysis.conclusion.score != null, '结论仍可出分（缺主力项不加 27 分，不整体失败）');
  ok(typeof analysis.conclusion.flowSourceLabel === 'string' && /新浪/.test(analysis.conclusion.flowSourceLabel), '结论来源文案已改新浪口径');

  console.log('\n[22] 源不可用降级');
  state.sinaMode = 'fail';
  const after = await CF.fetchDailyMoneyFlow('601318');
  ok(after.length === 1, '新浪失败时不新增行（不写空行、不写 0）');
  const empty = await CF.analyzeCapitalFlow('000001', '平安银行', quote, history);
  ok(empty.moneyFlow.source === 'unavailable', `无账本且当日失败 → unavailable（实际 ${empty.moneyFlow.source}）`);
  ok(empty.moneyFlow.summary === null, '不可用时 summary=null，不编造');
  ok(empty.moneyFlow.daily.length === 0, '不可用时 daily 为空数组');
  ok(empty.conclusion && typeof empty.conclusion.flowSourceLabel === 'string', '不可用时结论仍可产出且带来源说明');

  console.log('\n[22] health 探针换源');
  const health = require(path.join(root, 'lib', 'channelHealth.js'));
  ok(health.CHANNELS.moneyflow.host === 'vip.stock.finance.sina.com.cn',
    `moneyflow 探针 host 为新源（${health.CHANNELS.moneyflow.host}）`);
  ok(/MoneyFlow/.test(health.CHANNELS.moneyflow.url), 'moneyflow 探针 URL 指向新浪四档接口');
  ok(health.CHANNELS.kline.host === 'web.ifzq.gtimg.cn', `kline 探针改腾讯日K（${health.CHANNELS.kline.host}）`);
  ok(!JSON.stringify(health.CHANNELS).includes('eastmoney'), '四个探针已不探东财（避免常年长红误导）');

  // 行为断言：换源后必须真的探通。
  // 原 _moneyFlowProbe 仍遍历 EM_KLINE_HOSTS，本轮删了该 require → ReferenceError，
  // 线上表现为「moneyflow: 新浪资金流 / ok=false / request_failed」。只查 CHANNELS 常量抓不到这个 bug。
  state.sinaMode = 'ok';
  state.sinaCalls = 0;
  health._resetForTests();
  const probe = await health.probeOnce('moneyflow');
  ok(probe && probe.ok === true && probe.level === 'green',
    `moneyflow 探针实际探通（ok=${probe && probe.ok}, level=${probe && probe.level}, reason=${probe && probe.reason}）`);
  ok(state.sinaCalls >= 1, `探针确实请求了新浪而非东财（请求数 ${state.sinaCalls}）`);
}

main().catch(e => { fail += 1; console.error(e && e.stack || e); }).finally(() => {
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(TMP_DB + suffix, { force: true }); } catch (_) { void _; }
  }
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
});
