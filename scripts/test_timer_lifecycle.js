/**
 * 前端定时器生命周期行为用例（D2-b 第 4 期返工）
 * -------------------------------------------------------------
 * 升级目标：从「静态 regex 扫描」改为「行为证据」——
 *   ① 切页（document.hidden=true）后旧定时器回调不产生请求
 *   ② 切股（currentSymbol 变更）后旧回调不产生请求
 *   ③ 慢响应返回时被逻辑序号（symbol !== currentSymbol）丢弃，不串股
 *
 * 证据形态：从 public/js/app.js 真实提取 refreshCurrentQuoteTick / refreshCurrentQuote 方法体，
 * 在 mock 上下文（fake this + fake document + fake fetch）里执行，断言 fetch 调用次数与 DOM 更新行为。
 * 第 16 条 O-D2：用例 5 升级为「捕获三个定时器 callback + document.hidden true/false 双态对照」，
 * 前四例与期望值保持不动；非 node --check、非正则扫描。
 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.error('  ✗ ' + msg); } }

const APP_PATH = path.join(__dirname, '..', 'public', 'js', 'app.js');
const src = fs.readFileSync(APP_PATH, 'utf8');

function extractMethod(src, name) {
  const re = new RegExp(name + '\\s*\\(\\s*\\)\\s*\\{');
  const m = re.exec(src);
  if (!m) return null;
  let i = m.index + m[0].length - 1;
  let depth = 0, start = i;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) break; }
  }
  return src.slice(start, i + 1);
}

const tickBody = extractMethod(src, 'refreshCurrentQuoteTick');
const quoteBody = extractMethod(src, 'refreshCurrentQuote');
if (!tickBody || !quoteBody) { console.error('FATAL: 无法从 app.js 提取方法体'); process.exit(1); }

function makeFn(body, extraNames = []) {
  const inner = body.replace(/^\{|\}$/g, '');
  const names = ['document', 'fetch', ...extraNames].join(', ');
  return new Function(names, `"use strict"; return (async function(){ ${inner} }).call(this);`);
}

// 第 16 条 O-D2：从真实方法体里用 fake setInterval 捕获 callback，供 hidden true/false 双态调用。
async function captureTimerCallback(methodName, fakeThis, doc, stubs = {}, fetchStub = () => {}) {
  const body = extractMethod(src, methodName);
  if (!body) { ok(false, `${methodName} 方法体提取失败`); return null; }
  let captured = null;
  const all = {
    setInterval: (fn) => { captured = fn; return 1; },
    clearInterval: () => {},
    ...stubs,
  };
  const names = Object.keys(all);
  const fn = makeFn(body, names);
  await fn.call(fakeThis, doc, fetchStub, ...names.map((n) => all[n]));
  return captured;
}

(async () => {

console.log('=== 行为用例 1：切页（document.hidden=true）后定时器回调不产生请求 ===');
{
  let fetchCount = 0;
  const doc = { hidden: true, getElementById: () => ({ classList: { contains: () => false } }) };
  await makeFn(tickBody).call({ currentSymbol: '601318', currentData: { symbol: '601318' } }, doc, () => { fetchCount++; return Promise.resolve({ ok: true, json: () => Promise.resolve({ price: 100 }) }); });
  ok(fetchCount === 0, `切页后 refreshCurrentQuoteTick 不调用 fetch（实际 ${fetchCount} 次）`);
}

console.log('\n=== 行为用例 2：切股（currentSymbol 清空）后定时器回调不产生请求 ===');
{
  let fetchCount = 0;
  const doc = { hidden: false, getElementById: () => ({ classList: { contains: () => false } }) };
  await makeFn(tickBody).call({ currentSymbol: null, currentData: null }, doc, () => { fetchCount++; return Promise.resolve({ ok: true }); });
  ok(fetchCount === 0, `未选股时 refreshCurrentQuoteTick 不调用 fetch（实际 ${fetchCount} 次）`);
}

console.log('\n=== 行为用例 3：详情页不可见（dashboard.hidden）时不产生请求 ===');
{
  let fetchCount = 0;
  const doc = { hidden: false, getElementById: () => ({ classList: { contains: () => true } }) };
  await makeFn(tickBody).call({ currentSymbol: '601318', currentData: { symbol: '601318' } }, doc, () => { fetchCount++; return Promise.resolve({ ok: true }); });
  ok(fetchCount === 0, `dashboard 隐藏时 refreshCurrentQuoteTick 不调用 fetch（实际 ${fetchCount} 次）`);
}

console.log('\n=== 行为用例 4：慢响应返回时被逻辑序号丢弃（不串股） ===');
{
  let applyLiveQuoteCalled = false;
  const fakeThis = {
    currentSymbol: '601318',
    currentData: { symbol: '601318', quote: {} },
    applyLiveQuote() { applyLiveQuoteCalled = true; },
    renderKeyMetrics() {},
  };
  const doc = { hidden: false };
  const quoteFn = makeFn(quoteBody);
  let slowResolve;
  const slowFetch = () => new Promise(resolve => { slowResolve = resolve; });
  const p = quoteFn.call(fakeThis, doc, slowFetch);
  fakeThis.currentSymbol = '000001';
  fakeThis.currentData = { symbol: '000001', quote: {} };
  slowResolve({ ok: true, json: () => Promise.resolve({ price: 99.9, symbol: '601318' }) });
  await p;
  ok(!applyLiveQuoteCalled, `慢响应（601318）返回时已切股到 000001 → 不调用 applyLiveQuote（不串股）`);
}

console.log('\n=== 行为用例 5：三个定时器 callback 捕获执行 + document.hidden 双态对照 ===');
{
  // 5a 自选股定时器：下一跳 = Storage.getWatchlist / fetch
  let wlStorageCount = 0, wlFetchCount = 0;
  const wlDoc = { hidden: true };
  const wlThis = {
    _wlQuoteTimer: null,
    watchlistQuotes: {},
    patchWatchlistPrices() {},
  };
  const wlStorage = {
    getWatchlist: () => { wlStorageCount++; return [{ symbol: '601318' }]; },
  };
  const wlFetch = () => { wlFetchCount++; return Promise.resolve({ ok: true, json: () => Promise.resolve({ price: 100 }) }); };
  const wlCb = await captureTimerCallback('startWatchlistQuoteRefresh', wlThis, wlDoc, { Storage: wlStorage }, wlFetch);
  ok(typeof wlCb === 'function', '捕获到 _wlQuoteTimer 的真实 callback');
  await wlCb.call(wlThis);
  ok(wlStorageCount === 0 && wlFetchCount === 0, `hidden=true 自选股 callback 不取列表/不请求（Storage=${wlStorageCount}, fetch=${wlFetchCount}）`);
  wlDoc.hidden = false;
  await wlCb.call(wlThis);
  ok(wlStorageCount >= 1 && wlFetchCount >= 1, `hidden=false 对照：自选股 callback 取列表并请求（Storage=${wlStorageCount}, fetch=${wlFetchCount}）`);
}
{
  // 5b 详情页当前股定时器：下一跳 = this.refreshCurrentQuoteTick
  let curTickCount = 0;
  const curDoc = { hidden: true };
  const curThis = {
    _curQuoteTimer: null,
    refreshCurrentQuoteTick() { curTickCount++; },
  };
  const curCb = await captureTimerCallback('startCurrentQuoteRefresh', curThis, curDoc);
  ok(typeof curCb === 'function', '捕获到 _curQuoteTimer 的真实 callback');
  await curCb.call(curThis);
  ok(curTickCount === 0, `hidden=true 当前股 callback 不触发 refreshCurrentQuoteTick（${curTickCount} 次）`);
  curDoc.hidden = false;
  await curCb.call(curThis);
  ok(curTickCount >= 1, `hidden=false 对照：当前股 callback 触发 refreshCurrentQuoteTick（${curTickCount} 次）`);
}
{
  // 5c 通道健康定时器：下一跳 = this.loadChannelHealth
  let chLoadCount = 0, chClearCount = 0;
  const chDoc = {
    hidden: true,
    getElementById: () => ({ addEventListener() {} }),
  };
  const chThis = {
    _channelHealthTimer: 123,
    loadChannelHealth() { chLoadCount++; },
  };
  const chCb = await captureTimerCallback('initChannelHealth', chThis, chDoc, {
    clearInterval: () => { chClearCount++; },
  });
  ok(typeof chCb === 'function' && chClearCount === 1, '捕获到 _channelHealthTimer 真实 callback，且旧计时器被 clearInterval');
  chLoadCount = 0; // initChannelHealth 首次调用 loadChannelHealth 不计入 callback 证据
  await chCb.call(chThis);
  ok(chLoadCount === 0, `hidden=true 通道健康 callback 不触发 loadChannelHealth（${chLoadCount} 次）`);
  chDoc.hidden = false;
  await chCb.call(chThis);
  ok(chLoadCount >= 1, `hidden=false 对照：通道健康 callback 触发 loadChannelHealth（${chLoadCount} 次）`);
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`);
process.exit(fail > 0 ? 1 : 0);

})();
