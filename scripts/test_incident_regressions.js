#!/usr/bin/env node
/**
 * 第 10 条 1-3 · 四条已归档事故永久回归（test_incident_regressions.js）
 * @test-scope: local —— 第 11 条用例仅 127.0.0.1 桩服务器；其余为纯函数零网络。
 * 覆盖：第 11 条（行情缺失快速失败，防 601318 假超时）/ 第 12 条（无请求上下文降级不丢）/
 *       第 13 条（估算来源必须降档并披露）/ 第 14 条（盘中不判平盘，收盘定稿才判）。
 */
'use strict';
const H = require('./e2e_analysis_harness');

let pass = 0, fail = 0;
function ok(c, m) { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } }

function bullishData(extra) {
  return Object.assign({
    volumeIndicators: {
      volumePrice: { signal: '放量上涨', heatLevel: '显著放量' },
      indicators: {},
    },
    moneyFlow: { summary: { summary: { '5d': { mainNet: 5.0, direction: '净流入', largeNet: 2, mediumNet: 1, smallNet: 0.5 } } }, source: 'api' },
    marginTrading: null,
    floatMarketCapYi: 30,
    positionLabel: '低位',
    changePct: 3.0,
    ratio20: 1.6,
    history: [],
    dayFinal: true,
    quoteAmount: 3e9,
  }, extra || {});
}

(async () => {
  console.log('\n=== 第 11 条 · 资金量能假超时回归 ===');
  const tmp = H.makeTmpRoot('incident11');
  const warmSnap = H.snapshotWarmPersist();
  const restore = H.guardedRestore(warmSnap);
  let h = null;
  try {
    h = H.spawnServer(tmp, 'e2e_boot_contract.js');
    await h.ready;
    const t0 = Date.now();
    const r = await H.request(h.base, '/api/capital-flow/UNKNOWN');
    const dt = Date.now() - t0;
    ok(r.status === 404 && r.body && typeof r.body.error === 'string', '行情缺失 → 明确 404（不冒充成功）');
    ok(dt < 3000, `行情缺失快速失败 ${dt}ms（<3000ms，不得等业务超时）`);
  } catch (e) {
    fail++;
    console.log('  ✗ 第 11 条用例异常：' + e.message);
  } finally {
    if (h && h.child) { try { h.child.kill('SIGKILL'); } catch (e) { /* 子进程清理 */ } }
    restore();
    H.rmrf(tmp);
  }

  console.log('\n=== 第 12 条 · 无请求上下文降级不丢 ===');
  try {
    const CE = require('../lib/channelEvents');
    const RL = require('../lib/requestLogger');
    CE._resetForTests();
    RL.markDegraded('eastmoney'); // 无 AsyncLocalStorage 上下文（定时/大盘复盘场景）
    const evs = CE.list({ type: 'degraded' });
    ok(evs.length === 1 && evs[0].source === 'eastmoney', '降级事件进入通道事件总线（不再静默丢弃）');
    ok(typeof evs[0].at === 'string' && typeof evs[0].seq === 'number', '事件含 at/seq 可追溯');
  } catch (e) {
    fail++;
    console.log('  ✗ 第 12 条用例异常：' + e.message);
  }

  console.log('\n=== 第 13 条 · 估算兜底已停用：无源时如实置 unavailable ===');
  try {
    const CF = require('../lib/capitalFlow');
    const api = CF.computeCapitalConclusion(bullishData({}), {});
    // [R1-4 20261205d] 第 13 条原断言「source=estimated → flowSourceLabel 含『估算』」已失效：
    // 用户三约束之二停用了 K 线量价编造兜底（estimateMoneyFlowFromHistory 不再被调用），
    // 代码里已不再产生 estimated 态，硬测它等于测一段不存在的分支。
    // 新语义：无源 → source='unavailable' → label 明说不可用，既不得出现「估算」，也不得静默留空。
    const unavail = CF.computeCapitalConclusion(bullishData({
      moneyFlow: { summary: null, source: 'unavailable' },
    }), {});
    ok(typeof unavail.flowSourceLabel === 'string' && unavail.flowSourceLabel.includes('不可用'),
      '无源时 flowSourceLabel 如实披露「不可用」');
    ok(!/估算/.test(unavail.flowSourceLabel || ''), '不再出现「估算」字样（编造兜底已停用）');
    ok(unavail.label !== api.label || /方向不明|中性/.test(unavail.label),
      `无源结论不高于有源（api=${api.label} / unavailable=${unavail.label}）`);
    // 历史遗留：调用方若仍传 source='estimated'，也不得再回吐「估算」披露，避免旧态复活
    const legacy = CF.computeCapitalConclusion(bullishData({
      moneyFlow: { summary: { summary: { '5d': { netAmount: 5.0, direction: '净流入' } } }, source: 'estimated' },
    }), {});
    ok(!/估算/.test(legacy.flowSourceLabel || ''), '遗留 source=estimated 也不再输出「估算」披露（该态已退役）');
  } catch (e) {
    fail++;
    console.log('  ✗ 第 13 条用例异常：' + e.message);
  }

  console.log('\n=== 第 14 条 · 盘中不判平盘，收盘定稿才判 ===');
  try {
    const CF = require('../lib/capitalFlow');
    const base = {
      changePct: 0, ratio20: 0.8,
      moneyFlow: { summary: { summary: { '5d': { mainNet: 0, direction: '净流出', largeNet: 0, mediumNet: 0, smallNet: 0 } } }, source: 'api' },
    };
    const intraday = CF.computeCapitalConclusion(bullishData(Object.assign({}, base, { dayFinal: false })), {});
    const final = CF.computeCapitalConclusion(bullishData(Object.assign({}, base, { dayFinal: true })), {});
    ok(!/当日平盘（/.test(intraday.gateNote || '') && /未定稿/.test(intraday.gateNote || ''), '盘中（dayFinal=false）不判「当日平盘」，按未定稿保守处理');
    ok(/当日平盘（/.test(final.gateNote || ''), '收盘定稿（dayFinal=true）+ 0.00% + 缩量 → 触发平盘闸门');
  } catch (e) {
    fail++;
    console.log('  ✗ 第 14 条用例异常：' + e.message);
  }

  console.log(`\n=== 事故回归汇总：通过 ${pass} / 失败 ${fail} ===`);
  process.exit(fail ? 1 : 0);
})();
