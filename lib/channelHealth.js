'use strict';
/**
 * lib/channelHealth.js — 上游数据通道探针（第 12 条 S1 · 20261203d）
 * ============================================================================
 * 只读观测：4 条通道分级探测（TCP → TLS → 真实小请求），不改任何取数逻辑。
 *
 * 硬约束（任务卡 S1，缺一条不许开工）：
 *   1. 不调用情绪模块的市场情绪缓存接口（5 分钟缓存会把探针刷成永远绿）；
 *   2. 不写回任何业务缓存（否则等于替业务预热，冷启动故障不再暴露）；
 *   3. 三级判定：TCP 可达 → TLS 握手 → 真实小请求；
 *   4. 探针独立超时 5s，失败绝不影响业务请求，不使用 lib/inflight 的业务 key。
 *
 * 周期与退避：
 *   腾讯报价 60s / 东财 kline 300s / 同花顺 300s / akshare 900s；
 *   已判红（red）通道指数退避 1→2→4→8→15 分钟，恢复绿后回常规周期。
 *
 * 状态字段：{ key, label, ok, lastOkAt, consecutiveFail, lastMs, level, reason }
 *   level: green | yellow | red
 *   reason:
 *     ok                 正常直连（探针结果不经缓存）
 *     pending            尚未完成首轮探测
 *     unreachable        TCP/TLS 不可达（探针不可达）
 *     request_failed     探针通但业务取数失败
 *     runtime_failed     akshare 运行时不可用
 *     timeout            单阶段超时
 */
const net = require('net');
const tls = require('tls');
const cp = require('child_process');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const { findPython } = require('./pyRuntime');
// [第22条 20261205d] 不再引用 EM_KLINE_HOSTS：东财 push2 已被路径级封锁（全 ECONNRESET），
// 两个东财探针（kline / moneyflow）改探实际在用的腾讯日K与新浪四档，见下方 CHANNELS。

const PROBE_TIMEOUT_MS = 5000; // 单通道总预算（硬约束 4）
const STAGE_MAX_MS = 1500;     // TCP/TLS 单阶段上限，给真实小请求留预算
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

// [20261203d 2-0 → 第22条 20261205d] 探针顺序重排为「当前实际在用」的源，而不是「历史上用过的」源。
// 东财 push2 已被路径级封锁（/stock/kline/get、/fflow/daykline/get 全 ECONNRESET），
// 继续探它只会常年长红、误导「通道故障」判断；改探腾讯日K + 新浪四档。
const CHANNELS = {
  ths: {
    label: '同花顺K线',
    intervalMs: 300 * 1000,
    host: 'd.10jqka.com.cn',
    port: 80,
    httpOnly: true, // 本机同花顺 443 常被断、80 可达（见 stockData.js 网络教训），故只探 80
    url: 'http://d.10jqka.com.cn/v4/line/hs_601318/01/last.js',
    headers: { 'User-Agent': UA, Referer: 'https://www.10jqka.com.cn/', Accept: '*/*' },
  },
  quote: {
    label: '腾讯报价',
    intervalMs: 60 * 1000,
    host: 'qt.gtimg.cn',
    port: 443,
    url: 'https://qt.gtimg.cn/q=sh601318',
    headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
  },
  kline: {
    // 原 label「东财K线」→「腾讯K线」：东财已摘出日K链（A1），腾讯现为第二级
    label: '腾讯K线',
    intervalMs: 300 * 1000,
    host: 'web.ifzq.gtimg.cn',
    port: 443,
    url: 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=sh601318,day,,,1,qfq',
    headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
  },
  // [第13条 重开第2轮·E1 → 第22条] 资金流探针改探**新浪四档**（当前唯一在用的当日资金流源）。
  // key 仍用 moneyflow，不得改 capitalflow——channelGateway 里 capitalflow 的语义是「换手率走 kline」。
  moneyflow: {
    label: '新浪资金流',
    intervalMs: 300 * 1000,
    host: 'vip.stock.finance.sina.com.cn',
    port: 443,
    url: 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssi_ssfx_flzjtj?daima=sh601318',
    headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn/' },
  },
  akshare: {
    label: 'akshare 情绪',
    intervalMs: 900 * 1000,
    kind: 'python',
  },
};

const RED_BACKOFF_MS = [1, 2, 4, 8, 15].map(m => m * 60 * 1000);
const STATE = {};
for (const key of Object.keys(CHANNELS)) {
  STATE[key] = {
    key,
    label: CHANNELS[key].label,
    ok: false,
    lastOkAt: null,
    consecutiveFail: 0,
    lastMs: null,
    level: 'yellow',
    reason: 'pending',
    nextProbeAt: 0,
  };
}

let _timer = null;
let _started = false;
let _listener = null;

function onTransition(fn) { _listener = typeof fn === 'function' ? fn : null; }

function _emit(evt) {
  if (!_listener) return;
  try { _listener(evt); } catch (e) { console.error('[ChannelHealth] 状态事件回调失败（忽略）:', e && e.message); }
}

function _withTimeout(promise, ms, stage) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error(`${stage} timeout`), { stage })), Math.max(1, ms));
    if (typeof timer.unref === 'function') timer.unref();
    promise.then(
      v => { clearTimeout(timer); resolve(v); },
      e => { clearTimeout(timer); reject(Object.assign(e || new Error(stage), { stage: (e && e.stage) || stage })); }
    );
  });
}

function _tcpProbe(host, port, ms) {
  return _withTimeout(new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    s.setTimeout(ms, () => { s.destroy(); reject(new Error('tcp timeout')); });
    s.once('connect', () => { s.destroy(); resolve(); });
    s.once('error', reject);
  }), ms, 'tcp');
}

function _tlsProbe(host, port, ms) {
  return _withTimeout(new Promise((resolve, reject) => {
    const s = tls.connect({ host, port, servername: host, rejectUnauthorized: false });
    s.setTimeout(ms, () => { s.destroy(); reject(new Error('tls timeout')); });
    s.once('secureConnect', () => { s.destroy(); resolve(); });
    s.once('error', reject);
  }), ms, 'tls');
}

async function _httpProbe(ch, ms) {
  return _withTimeout(axios.get(ch.url, {
    headers: ch.headers,
    timeout: Math.max(100, ms),
    proxy: false, // 直连，避免系统代理把探针结果变成假象
    validateStatus: s => s >= 200 && s < 400,
    transformResponse: [d => d],
  }), ms, 'request');
}

// [第22条 20261205d] 资金流探针不再走「东财多主机轮询」。
// 原实现对 EM_KLINE_HOSTS 逐个试主机；换源后这些主机已被路径级封锁，轮询必然长红，
// 且本轮已删除对 EM_KLINE_HOSTS 的 require —— 保留旧实现会直接 ReferenceError（表现为 request_failed）。
// 现在只探 CHANNELS.moneyflow 自己指向的单主机（新浪四档）。
async function _moneyFlowProbe(ch, deadline) {
  await _tcpProbe(ch.host, ch.port, Math.min(STAGE_MAX_MS, deadline - Date.now()));
  await _tlsProbe(ch.host, ch.port, Math.min(STAGE_MAX_MS, deadline - Date.now()));
  await _httpProbe(ch, Math.max(200, deadline - Date.now()));
  return ch.host;
}

async function _pythonProbe(ms) {
  const py = findPython();
  if (!py) throw Object.assign(new Error('python runtime not found'), { stage: 'runtime' });
  const script = path.join(__dirname, '..', 'scripts', 'market_emotion.py');
  if (!fs.existsSync(script)) throw Object.assign(new Error('market_emotion.py missing'), { stage: 'runtime' });
  // 只验证 akshare 运行时可导入（不跑完整取数脚本，避免探针本身耗时 >5s 且不写任何业务缓存）
  await _withTimeout(new Promise((resolve, reject) => {
    cp.execFile(py, ['-c', 'import akshare; print("ok")'], { timeout: Math.max(100, ms), windowsHide: true }, (err, stdout) => {
      if (err) return reject(err);
      if (!/ok/.test(String(stdout || ''))) return reject(new Error('akshare import returned no ok'));
      resolve();
    });
  }), ms, 'runtime');
}

function _backoffFor(consecutiveFail) {
  const idx = Math.min(Math.max(consecutiveFail - 1, 0), RED_BACKOFF_MS.length - 1);
  return RED_BACKOFF_MS[idx];
}

async function probeOnce(key) {
  const ch = CHANNELS[key];
  const st = STATE[key];
  if (!ch || !st) return null;
  const started = Date.now();
  const deadline = started + PROBE_TIMEOUT_MS;
  const prevLevel = st.level;
  const prevOk = st.ok;
  try {
    if (ch.kind === 'python') {
      await _pythonProbe(deadline - Date.now());
    } else if (key === 'moneyflow') {
      await _moneyFlowProbe(ch, deadline);
    } else {
      await _tcpProbe(ch.host, ch.port, Math.min(STAGE_MAX_MS, deadline - Date.now()));
      if (!ch.httpOnly) {
        await _tlsProbe(ch.host, ch.port, Math.min(STAGE_MAX_MS, deadline - Date.now()));
      }
      await _httpProbe(ch, Math.max(200, deadline - Date.now()));
    }
    st.ok = true;
    st.lastOkAt = new Date().toISOString();
    st.consecutiveFail = 0;
    st.lastMs = Date.now() - started;
    st.level = 'green';
    st.reason = 'ok';
  } catch (e) {
    st.ok = false;
    st.consecutiveFail += 1;
    st.lastMs = Date.now() - started;
    const stage = (e && e.stage) || 'request';
    if (stage === 'tcp' || stage === 'tls') {
      st.reason = 'unreachable';
      st.level = st.consecutiveFail >= 2 ? 'red' : 'yellow';
    } else if (stage === 'runtime') {
      st.reason = 'runtime_failed';
      st.level = st.consecutiveFail >= 2 ? 'red' : 'yellow';
    } else {
      // TCP/TLS 已通，仅真实小请求失败 → 「探针通但业务取数失败」
      st.reason = /timeout/i.test(String(e && e.message)) ? 'timeout' : 'request_failed';
      st.level = st.consecutiveFail >= 3 ? 'red' : 'yellow';
    }
  }
  st.nextProbeAt = Date.now() + (st.level === 'red' ? _backoffFor(st.consecutiveFail) : ch.intervalMs);
  if (prevLevel !== st.level || prevOk !== st.ok) {
    _emit({
      type: 'channel',
      key,
      label: st.label,
      level: st.level,
      previousLevel: prevLevel,
      ok: st.ok,
      reason: st.reason,
      lastMs: st.lastMs,
      at: new Date().toISOString(),
    });
  }
  return st;
}

function _tick() {
  _timer = null;
  const now = Date.now();
  const due = Object.keys(CHANNELS).filter(k => STATE[k].nextProbeAt <= now);
  Promise.allSettled(due.map(probeOnce)).finally(_scheduleNext);
}

function _scheduleNext() {
  if (!_started) return;
  const now = Date.now();
  let next = Infinity;
  for (const k of Object.keys(STATE)) next = Math.min(next, STATE[k].nextProbeAt || 0);
  const delay = Math.max(500, Math.min(next - now, 60 * 1000));
  _timer = setTimeout(_tick, delay);
  if (typeof _timer.unref === 'function') _timer.unref();
}

/** 启动探针（幂等）。首轮延迟 1.5s，避免与启动期 DB/缓存初始化抢资源。 */
function start() {
  if (_started) return;
  if (process.env.SA_DISABLE_CHANNEL_PROBE === '1') return; // 测试隔离
  _started = true;
  const at = Date.now() + 1500;
  for (const k of Object.keys(STATE)) STATE[k].nextProbeAt = at;
  _timer = setTimeout(_tick, 1500);
  if (typeof _timer.unref === 'function') _timer.unref();
}

function stop() {
  _started = false;
  if (_timer) { clearTimeout(_timer); _timer = null; }
}

/** 快照：/api/health 与 /api/health/dashboard 同源取此处（4 条，固定顺序） */
function snapshot() {
  return Object.keys(CHANNELS).map(k => ({ ...STATE[k] }));
}

/** 仅测试用：把状态恢复到初始值 */
function _resetForTests() {
  for (const k of Object.keys(STATE)) {
    Object.assign(STATE[k], {
      ok: false, lastOkAt: null, consecutiveFail: 0, lastMs: null,
      level: 'yellow', reason: 'pending', nextProbeAt: 0,
    });
  }
  _listener = null;
}

module.exports = {
  start, stop, snapshot, probeOnce, onTransition,
  CHANNELS, PROBE_TIMEOUT_MS, RED_BACKOFF_MS, _resetForTests,
};
