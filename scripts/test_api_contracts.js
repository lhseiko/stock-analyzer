#!/usr/bin/env node
/**
 * 第 10 条 1-2 · 响应契约测试（test_api_contracts.js）
 * @test-scope: local —— 零外网：数据层桩（scripts/e2e_boot_contract.js），仅 127.0.0.1 随机端口。
 * A 组：四组接口白名单字段 + 状态码 + 降级/非法输入
 * B 组：8 个高频结论/记录对象的字段+类型+枚举契约（纯函数/记录形状）
 * 口径：只锁前端实际消费字段，不做全响应快照。
 */
'use strict';
const assert = require('assert');
const H = require('./e2e_analysis_harness');

let pass = 0, fail = 0;
function ok(c, m) { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } }

function hasKeys(obj, spec) {
  if (!obj || typeof obj !== 'object') return 'not-object';
  for (const k of Object.keys(spec)) {
    if (!(k in obj)) return 'missing:' + k;
    if (spec[k] && typeof obj[k] !== spec[k]) return 'type:' + k + '=' + typeof obj[k];
  }
  return null;
}

function bars() {
  const out = [];
  for (let i = 319; i >= 0; i--) {
    const step = 319 - i;
    const close = +(10 * (1 + 0.0005 * step) * (1 + 0.01 * Math.sin(step))).toFixed(2);
    out.push({ date: new Date(Date.parse('2026-12-03T00:00:00Z') - i * 86400000).toISOString().slice(0, 10), open: +(close * 0.995).toFixed(2), close, high: +(close * 1.01).toFixed(2), low: +(close * 0.99).toFixed(2), volume: 100000 + step * 500 });
  }
  return out;
}

(async () => {
  // ---------- A 组：四组接口 ----------
  console.log('\n=== A 组 · 四组接口契约 ===');
  const tmp = H.makeTmpRoot('contracts');
  const warmSnap = H.snapshotWarmPersist();
  const restore = H.guardedRestore(warmSnap);
  let h = null;
  try {
    h = H.spawnServer(tmp, 'e2e_boot_contract.js');
    await h.ready;
    ok(true, `测试服务器就绪 127.0.0.1:${h.port}`);

    // G1 :277-328 search / quote / history / history60
    const s = await H.request(h.base, '/api/search?q=%E6%B5%8B%E8%AF%95');
    ok(s.status === 200 && Array.isArray(s.body) && s.body.length === 1 && hasKeys(s.body[0], { code: 'string', name: 'string' }) === null, 'G1 search 200 + code/name');
    const q = await H.request(h.base, '/api/quote/601001');
    ok(q.status === 200 && hasKeys(q.body, { code: 'string', name: 'string', price: 'number', changePct: 'number', market: 'string' }) === null, 'G1 quote 200 + 白名单字段');
    const hd = await H.request(h.base, '/api/history/601001?range=1y');
    ok(hd.status === 200 && Array.isArray(hd.body) && hd.body.length === 320 && hasKeys(hd.body[0], { date: 'string', open: 'number', close: 'number', high: 'number', low: 'number', volume: 'number' }) === null, 'G1 history 200 + 320 根 + 字段类型');
    const h60 = await H.request(h.base, '/api/history60/601001');
    ok(h60.status === 200 && h60.body && h60.body.success === true && h60.body.symbol === '601001' && Array.isArray(h60.body.history) && h60.body.technical && typeof h60.body.technical === 'object', 'G1 history60 200 + success/symbol/history/technical');
    const q404 = await H.request(h.base, '/api/quote/UNKNOWN');
    ok(q404.status === 404 && q404.body && typeof q404.body.error === 'string', 'G1 非法标的 → 404 + error');

    // G2 :794-812 analysis
    const a = await H.request(h.base, '/api/analysis/601001?range=1y');
    ok(a.status === 200 && hasKeys(a.body, { symbol: 'string', name: 'string', market: 'string', quote: 'object', history: 'object', fundamental: 'object', timestamp: 'string' }) === null, 'G2 analysis 200 + 白名单顶层字段');
    ok(a.body.technical && typeof a.body.technical === 'object', 'G2 analysis.technical 为对象');

    // G3 :1839 deep-analysis（running 契约）
    const d = await H.request(h.base, '/api/deep-analysis/601001');
    ok(d.status === 200 && d.body && d.body.status === 'running' && typeof d.body.startedAt === 'number' && d.body.finishedAt === null, 'G3 deep-analysis 200 + running/startedAt/finishedAt');

    // G4 :2365 capital-flow
    const c = await H.request(h.base, '/api/capital-flow/601001');
    ok(c.status === 200 && hasKeys(c.body, {
      symbol: 'string', name: 'string', moneyFlow: 'object', volumeIndicators: 'object',
      conclusion: 'object', volumeEngine: 'object', rules: 'object', dataChannel: 'object',
    }) === null, 'G4 capital-flow 200 + 白名单顶层字段');
    ok(hasKeys(c.body.conclusion, { signal: 'string', score: 'number', label: 'string', grade: 'string', bullScore: 'number', bearScore: 'number', reasons: 'object' }) === null, 'G4 conclusion 字段类型');
    ok(['净流入', '净流出'].includes((c.body.moneyFlow && c.body.moneyFlow.source) || '') || typeof c.body.moneyFlow.source === 'string', 'G4 moneyFlow.source 为字符串（降级标识可读）');
    const c404 = await H.request(h.base, '/api/capital-flow/UNKNOWN');
    ok(c404.status === 404 && c404.body && typeof c404.body.error === 'string', 'G4 非法标的 → 404 + error');
  } catch (e) {
    fail++;
    console.log('  ✗ A 组异常中断：' + e.message);
    if (h) console.log('    子进程 stderr 尾部：' + h.stderrTail().slice(-600));
  } finally {
    if (h && h.child) { try { h.child.kill('SIGKILL'); } catch (e) { console.error('[contracts] 子进程终止失败:', e.message); } }
    restore();
    H.rmrf(tmp);
  }

  // ---------- B 组：8 个高频结论/记录对象 ----------
  console.log('\n=== B 组 · 8 个高频结论/记录对象 ===');
  try {
    const CF = require('../lib/capitalFlow');
    const A = require('../lib/analysis');
    const PA = require('../lib/priceAction');
    const CE = require('../lib/channelEvents');
    const MP = require('../lib/ai/modelPolicy');
    const RL = require('../lib/requestLogger');
    const hist = bars();
    // 反例开关（AC-1a-3 录证用）：CONTRACT_TAMPER=1 时故意把 signal 期望类型改错 → 本用例必红
    const signalType = process.env.CONTRACT_TAMPER === '1' ? 'string' : 'number';

    // 1/2 量能指标对象（先构造真实入参，再算结论）
    const lastBar = hist[hist.length - 1];
    const vi = CF.computeVolumeIndicators(hist, {
      price: lastBar.close, volume: lastBar.volume, changePct: 1.0,
      volumeRatio: 0.83, turnover: 0.38, amount: 2.1e9,
    }, []);
    ok(vi && typeof vi === 'object' && vi.indicators && typeof vi.indicators === 'object' && vi.volumePrice && typeof vi.volumePrice === 'object', 'B2 量能指标 indicators/volumePrice 对象');

    // 1 资金量能结论
    const cap = CF.computeCapitalConclusion({
      volumeIndicators: vi,
      moneyFlow: { summary: { summary: { '5d': { mainNet: 1.2, direction: '净流入', largeNet: 0.3, mediumNet: 0.1, smallNet: 0.05 } } }, source: 'eastmoney' },
      marginTrading: null, floatMarketCapYi: 12.3, positionLabel: '中位',
      changePct: 1.0, ratio20: vi.volumeState && vi.volumeState.ratio20, history: hist, dayFinal: false, quoteAmount: 2.1e9,
    });
    ok(hasKeys(cap, { signal: signalType, score: 'number', label: 'string', grade: 'string', bullScore: 'number', bearScore: 'number', reasons: 'object', scoreBreakdown: 'object' }) === null, 'B1 资金量能结论 字段类型');
    ok(typeof cap.signal === 'number' && Math.abs(cap.signal) <= 1, 'B1 signal 为 [-1,1] 数值（' + cap.signal + '）');

    // 3 位置×量价信号
    const vp = CF.vpPositionSignal(vi.volumePrice && vi.volumePrice.signal, '中位');
    ok(typeof vp === 'number' && vp >= -1 && vp <= 1, 'B3 vpPositionSignal 返回 [-1,1] 数值（' + vp + '）');

    // 4 技术面结论
    const tech = A.technicalAnalysis(hist);
    ok(tech && typeof tech === 'object' && tech.indicators && typeof tech.indicators === 'object', 'B4 技术面 indicators 对象');

    // 5 价格行为结论
    const pa = PA.analyzePriceAction(hist, []);
    ok(pa && typeof pa === 'object' && !Array.isArray(pa), 'B5 价格行为结论为对象');

    // 6 通道事件
    CE._resetForTests();
    const ev = CE.push({ type: 'degraded', source: 'eastmoney' });
    ok(ev && typeof ev.seq === 'number' && typeof ev.at === 'string' && ev.type === 'degraded' && ev.source === 'eastmoney', 'B6 通道事件 seq/at/type/source');
    ok(CE.list({ type: 'degraded' }).length === 1, 'B6 事件可按 type 过滤');

    // 7 AI 任务策略对象（20 任务）
    const task = MP.TASKS['stock_review'];
    ok(task && hasKeys(task, { title: 'string', site: 'string', needsWeb: 'boolean' }) === null, 'B7 AI 任务策略 白名单字段');
    ok(MP.auditRegistry().ok === true, 'B7 任务注册表自检通过');

    // 8 RunRecord 记录形状（观测对象）
    ok(typeof RL.writeRunRecord === 'function' && typeof RL.noteSource === 'function' && typeof RL.setJobId === 'function', 'B8 RunRecord 导出 noteSource/setJobId/writeRunRecord');

    // 反例演示：删除白名单字段 → 校验必红（契约有效性自证）
    const tampered = Object.assign({}, cap);
    delete tampered.label;
    ok(hasKeys(tampered, { signal: 'number', score: 'number', label: 'string', grade: 'string' }) === 'missing:label', 'B* 篡改白名单字段 → 校验返回 missing:label（反例必红）');
  } catch (e) {
    fail++;
    console.log('  ✗ B 组异常中断：' + e.message);
  }

  console.log(`\n=== 契约测试汇总：通过 ${pass} / 失败 ${fail} ===`);
  process.exit(fail ? 1 : 0);
})();
