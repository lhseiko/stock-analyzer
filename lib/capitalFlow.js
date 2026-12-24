/**
 * Capital Flow & Volume Analysis Module
 * 资金量能分析 — 量价关系、资金流向、量能指标、融资融券
 */
const axios = require('axios');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
// [20261109c] 与 lib/volumeEngine 共用「÷20 日均量」量能判定单一真值源，禁止本地第二套阈值
const { VOL_AMP, VOL_SHRINK, VOL_HUGE, VOL_DRY, isAmpRatio, isShrinkRatio } = require('./volumeCaliber');
// [第14条 S1] 定稿判定统一走中国自然日/交易日历（单向依赖，无环）
const { localDate, bjParts } = require('./localDate');
const { isTradingDay } = require('./cnTradingCalendar');
// [第63条 S1] 加权聚合层：判定口径单一真值源（纯函数，不查库不联网）
const { buildDigest, buildThreeStage } = require('./capitalDigest');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// 本地小工具（与各消费模块原同名函数逐行等价，保证 20261017a 收敛迁入后数值不变）
const _round = (n, d = 2) => {
  if (n === null || n === undefined || isNaN(n)) return null;
  const p = Math.pow(10, d);
  return Math.round(n * p) / p;
};
const _clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const _avg = (a) => (a && a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);

// [第13条 S1.5/1.2] 方向闸门阈值：单一常量块，日后换档只改数字、不改逻辑。
// 本次按 11-拍板.md 选定「保守」档；L0 三条方向硬约束不受档位影响（见 computeCapitalConclusion 出口）。
// 边界归属：含等于、取紧的一侧（chg = -1.00 算 ≤ -1；ratio20 = 0.80 不算 < 0.8；ratio20 = 1.00 不算 < 1.0）。
const GATE_THRESHOLDS = {
  tier: 'conservative',
  reactDownPct: -2.0,      // 实质回落：chg ≤ -2.0% →「资金面偏空，注意风险」
  shrinkDownPct: -1.0,     // 下跌缩量：chg ≤ -1.0% 且 ratio20 < shrinkDownRatio →「资金面中性偏空」
  shrinkDownRatio: 0.8,
  noBullRatio: 1.0,        // 禁止偏多的量能线：chg ≤ 0 且 ratio20 < 1.0 → 禁止任何含「偏多」的 label
};

// [第13条 S1.5] 多空结论枚举（按多头→空头排序，供闸门「只降不升」取 min(rank, cap)）。
const CONCLUSION_LABELS = [
  '资金面偏空，注意风险',
  '资金面中性偏空',
  '资金面中性，方向不明',
  '资金面中性偏多',
  '资金面偏多，量能支撑上涨',
];

/**
 * Fetch URL using curl with forced IPv4 (Eastmoney push2his IPv6 is broken)
 * 改为异步 execFile（不使用 shell），既避免 cmd.exe 括号解析问题，又不阻塞事件循环。
 */
async function fetchWithCurl(url, timeoutMs = 10000) {
  const args = [
    '-4', '-s',
    '--connect-timeout', '5',
    '--max-time', String(Math.floor(timeoutMs / 1000)),
    '-H', 'User-Agent: Mozilla/5.0',
    '-H', 'Referer: https://quote.eastmoney.com/',
    url,
  ];
  try {
    const result = await execFileAsync('curl', args, {
      timeout: timeoutMs + 5000,
      maxBuffer: 5 * 1024 * 1024,
      windowsHide: true,
    });
    return result.stdout;
  } catch (e) {
    throw new Error(`curl failed: ${e.message}`);
  }
}

/**
 * 获取每日资金流向（第22条 20261205d 起改「新浪当日 + 本地账本前向积累」）
 *
 * 为什么改：2026-12-05 实测东财 push2 / push2his 的 `/api/qt/stock/fflow/daykline/get`
 * 全部 ECONNRESET（路径级封锁），原「一次请求拿 120 天」的历史序列源不可达。
 * 新浪 `MoneyFlow.ssi_ssfx_flzjtj` 只给「当日」四档，没有历史 —— 所以：
 *   ① 当日：抓新浪四档，成功即写账本；失败跳过、只记日志、不写空行（不写 0）。
 *   ② 历史：只读账本（前向积累，不回溯、不估算）。
 * 返回的每一行 **没有 mainNet**，只有四档净额 + 全单净额，27 分主力评分因此自然跳过。
 */
async function fetchDailyMoneyFlow(symbol) {
  const ledger = require('./capitalFlowLedger');
  const { detectMarket } = require('./stockData');
  const info = detectMarket(symbol);
  const key = (info && info.tencentCode) || String(symbol || '');

  // ① 当日（新浪四档）
  try {
    const today = await fetchSinaMoneyFlow(symbol);
    if (today) {
      ledger.upsertDay({
        symbol: key,
        tradeDate: today.date,
        source: today.source,
        caliber: today.caliber,
        superLargeNet: today.superLargeNet,
        largeNet: today.largeNet,
        mediumNet: today.mediumNet,
        smallNet: today.smallNet,
        netAmount: today.netAmount,
        fetchedAt: new Date().toISOString(),
      });
    }
  } catch (e) {
    // 采集失败：跳过、只记日志，绝不写空行/0
    console.warn('[CapitalFlow] 当日新浪资金流采集失败（跳过，不写空行）:', e && e.message);
  }

  // ② 历史（本地账本，升序）
  // [第 23 条 20261206a] 改多源字段级合并：四档只认 sina、主力只认 external 回补源。
  // 同日双源时 tierSource='sina' / mainSource='external-manual(-approx)' 分开标注；
  // 仅 external 行时四档为 null（不拿东财四档闭合值 0 冒充新浪净额），
  // 仅 sina 行时 mainNet 为 null（绝不 r0+r1 回退，见下方口径红线）。
  return ledger.getDaysMerged(key, 60);
}

/**
 * 新浪当日四档（第22条 20261205d 新主源）
 *
 * 口径红线（用户 2026-12-05 已裁决）：
 *   - 新浪只提供「超大/大/中/小」四档与全单净额，**不提供东财 f62 口径的主力**。
 *   - 因此本函数 **绝不产出 mainNet**：把 r0+r1 相加冒充主力已实测不可接受
 *     （10 只同轮对比：中位绝对偏差 2.54 亿，7/10 超 1 亿，2/10 方向相反）。
 *   - 四档自洽性：r0..r3 净额之和应等于 netamount（实测 601318 一致到分），不一致时只告警不改数。
 */
async function fetchSinaMoneyFlow(symbol) {
  const { detectMarket } = require('./stockData');
  const { asOfTradingDate } = require('./cnTradingCalendar');
  const info = detectMarket(symbol);
  const daima = (info && info.tencentCode) || String(symbol || '');
  if (!daima) return null;
  const url = `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssi_ssfx_flzjtj?daima=${encodeURIComponent(daima)}`;

  let d = null;
  try {
    const resp = await axios.get(url, {
      headers: { 'User-Agent': UA, 'Referer': 'https://finance.sina.com.cn/' },
      timeout: 8000,
    });
    d = resp.data;
  } catch (e) {
    console.warn('[CapitalFlow] 新浪资金流请求失败:', e && e.message);
    return null;
  }
  if (!d || typeof d !== 'object') return null;

  const n = (k) => {
    const v = parseFloat(d[k]);
    return Number.isFinite(v) ? v : null;
  };
  const net = (inK, outK) => {
    const a = n(inK), b = n(outK);
    return (a !== null && b !== null) ? (a - b) : null;
  };
  const superLargeNet = net('r0_in', 'r0_out');
  const largeNet = net('r1_in', 'r1_out');
  const mediumNet = net('r2_in', 'r2_out');
  const smallNet = net('r3_in', 'r3_out');
  if (superLargeNet === null && largeNet === null && mediumNet === null && smallNet === null) return null;

  const netAmount = n('netamount');
  // 自洽性告警（不改数）：四档之和应等于全单净额
  if (netAmount !== null) {
    const parts = [superLargeNet, largeNet, mediumNet, smallNet];
    if (parts.every(v => v !== null)) {
      const sum = parts.reduce((s, v) => s + v, 0);
      if (Math.abs(sum - netAmount) > 1) {
        console.warn(`[CapitalFlow] 新浪四档自洽性偏差 ${(sum - netAmount).toFixed(2)} 元（保留原始值，不改数）`);
      }
    }
  }

  // 新浪不返回日期：按中国交易日历取「当前应归属的交易日」，周末/节假日自动落回上一交易日。
  const tradeDate = asOfTradingDate(localDate());
  return {
    date: tradeDate,
    superLargeNet,
    largeNet,
    mediumNet,
    smallNet,
    netAmount,
    source: 'sina',
    caliber: 'sina-r0r1r2r3',
  };
}

function parseMoneyFlowKlines(klines) {
  // Each line: date,mainNet,smallNet,mediumNet,largeNet,superLargeNet,mainPct,smallPct,mediumPct,largePct,superLargePct,closePrice,changePct
  return klines.map(k => {
    const p = k.split(',');
    return {
      date: p[0],
      mainNet: parseFloat(p[1]) || 0,        // 主力净流入(元) = 大单 + 超大单
      smallNet: parseFloat(p[2]) || 0,       // 小单净流入
      mediumNet: parseFloat(p[3]) || 0,      // 中单净流入
      largeNet: parseFloat(p[4]) || 0,       // 大单净流入
      superLargeNet: parseFloat(p[5]) || 0,  // 超大单净流入
      mainPct: parseFloat(p[6]) || 0,
      smallPct: parseFloat(p[7]) || 0,
      mediumPct: parseFloat(p[8]) || 0,
      largePct: parseFloat(p[9]) || 0,
      superLargePct: parseFloat(p[10]) || 0,
    };
  });
}

/**
 * 获取融资融券数据
 * Eastmoney datacenter API — reportName=RPTA_WEB_RZRQ_GGMX (updated 2025)
 * Old report name RPT_RZRQ_RZRQMX is deprecated and returns "报表配置不存在"
 */
async function fetchMarginTrading(symbol) {
  const stockCode = symbol.replace(/^(SH|SZ)/, '');
  const url = `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_WEB_RZRQ_GGMX&columns=ALL&filter=(SCODE=%22${stockCode}%22)&pageSize=60&pageNumber=1&sortColumns=DATE&sortTypes=-1`;

  // 最多 2 次（1 次重试），每次自带硬超时，避免东财不可达时长时间阻塞整条 capital-flow 链路
  const callOnce = () => axios.get(url, {
    headers: { 'User-Agent': UA, 'Referer': 'https://data.eastmoney.com/' },
    timeout: 4000,
  });
  const withTimeout = (p, ms) => Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error('margin-timeout')), ms)),
  ]);

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const resp = await withTimeout(callOnce(), 4000);
      const data = resp.data?.result?.data;
      if (!data || data.length === 0) return { hasData: false, data: [], degraded: true };

      const marginData = data.map(d => ({
        date: (d.DATE || '').slice(0, 10),
        tradeDate: (d.DATE || '').slice(0, 10),
        rzBalance: parseFloat(d.RZYE) || 0,         // 融资余额(元)
        rzBuy: parseFloat(d.RZMRE) || 0,            // 融资买入额(元)
        rzRepay: parseFloat(d.RZCHE) || 0,          // 融资偿还额(元)
        rzNetBuy: parseFloat(d.RZJME) || 0,         // 融资净买入(元)
        rqBalance: parseFloat(d.RQYE) || 0,         // 融券余额(元)
        rqVolume: parseFloat(d.RQYL) || 0,          // 融券余量(股)
        rqSell: parseFloat(d.RQMCL) || 0,           // 融券卖出量(股)
        rqRepay: parseFloat(d.RQCHL) || 0,          // 融券偿还量(股)
        rzrqBalance: parseFloat(d.RZRQYE) || 0,     // 融资融券余额合计(元)
        rzrqDiff: parseFloat(d.RZRQYECZ) || 0,      // 融资融券余额差值
        rzRatio: parseFloat(d.RZYEZB) || 0,         // 余额占流通市值比(%)
        closePrice: parseFloat(d.SPJ) || 0,         // 收盘价
        changePct: parseFloat(d.ZDF) || 0,          // 涨跌幅(%)
      })).filter(d => d.tradeDate).reverse();

      // Calculate recent trend
      const latest = marginData[marginData.length - 1] || {};
      const prev = marginData[marginData.length - 2] || {};
      const rzChange = latest.rzBalance - prev.rzBalance;
      const rqChange = latest.rqBalance - prev.rqBalance;

      return {
        hasData: true,
        data: marginData,
        latest: {
          rzBalance: latest.rzBalance,
          rzBuy: latest.rzBuy,
          rzNetBuy: latest.rzNetBuy,
          rqBalance: latest.rqBalance,
          rqVolume: latest.rqVolume,
          rzrqBalance: latest.rzrqBalance,
          rzRatio: latest.rzRatio,
          rzChange,
          rqChange,
        },
        trend: rzChange > 0 ? '融资增加' : rzChange < 0 ? '融资减少' : '持平',
      };
    } catch (e) {
      if (attempt < 2) {
        console.log(`[CapitalFlow] Margin trading attempt ${attempt} failed: ${e.message}, retrying...`);
        await new Promise(r => setTimeout(r, 300));
        continue;
      }
      console.error('[CapitalFlow] Margin trading failed after 2 attempts:', e.message);
      // 降级返回（不抛异常），analyzeCapitalFlow 仍可用其余维度评分，前端显示"暂无数据"
      return { hasData: false, data: [], error: e.message, degraded: true };
    }
  }
  return { hasData: false, data: [], degraded: true };
}

/**
 * 盘中折算因子：当日K线为今天且处于交易时段内时，按已交易分钟数
 * 把盘中累计量折算为预估全天量（240分钟），避免半日量被误判为缩量。
 * 非今日或已收盘返回 1；开盘半小时内（样本过少）不折算返回 1。
 */
function intradayVolFactor(dateStr) {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  if (dateStr !== today) return 1;
  const t = now.getHours() * 60 + now.getMinutes();
  let traded;
  if (t < 570) traded = 0;                      // 9:30 前
  else if (t <= 690) traded = t - 570;          // 上午 9:30-11:30
  else if (t <= 780) traded = 120;              // 午休 11:30-13:00
  else if (t <= 900) traded = 120 + (t - 780);  // 下午 13:00-15:00
  else traded = 240;                            // 收盘后
  if (traded <= 24) return 1;
  return 240 / traded;
}

/**
 * 计算量能指标
 * OBV (On Balance Volume), VR (Volume Ratio), 换手率趋势
 *
 * 20261017a：本函数是个股侧量能分析的唯一出口（根数据源）。
 * 除原有 OBV/VR/MFI/均量/换手率/当日量价信号外，新增 7 项此前由各消费模块
 * 自行计算的量能指标（latestVsPriorAvg / breakout / vol5Vs20 / shrink3d /
 * turnoverChange / volActivity / volumeProfile），口径与原实现逐行对齐。
 * 其他模块一律改为引用本函数输出，不再各自重算。
 *
 * @param {Array}  history       日线序列（至少 20 根）
 * @param {object} quote         行情快照（取 turnover；可为 null）
 * @param {Array}  turnoverSeries 换手率序列 [{date,turnover,close}]（可为 null）
 * @param {object} opts          { includeProfile: 是否计算 750 日筹码分布（默认 false，
 *                                避免 30 分档膨胀 /api/capital-flow 接口载荷）
 *                                unifiedTier: 统一量能档位（20261017i，来自 lib/volumeEngine.js
 *                                _volumeTier）。传入时「量价信号」与「量能热度」改由该档位推导，
 *                                与「量能分析·资金行为」同源；未传入时保持原本地口径，零副作用 }
 *
 * 20261017i 跨卡一致性修复：此前本函数用「当日量 ÷ 前20日均量」判放量/缩量，
 * heatLevel 又用「近3日均量 ÷ 近20日均量」（分子含在分母里，比值天然压向 1，
 * 几乎恒为「量能平稳」），而量能分析卡（volumeEngine combo）用「当日量 ÷ 5日均量 +
 * 60日均量确认」——三套口径互不校验，实测 20 只样本 14 只出现「缩量/放量/平量」同屏互斥。
 * 现统一引自引擎 volumeTier，三者同源。
 */
function computeVolumeIndicators(history, quote, turnoverSeries, opts = {}) {
  const includeProfile = !!(opts && opts.includeProfile);
  const positionLabel = (opts && opts.positionLabel) || null; // 20261101c：位置感知量价配合
  if (!history || history.length < 20) return null;

  const closes = history.map(d => d.close);
  const volumes = history.map(d => d.volume);
  const amounts = history.map(d => d.amount || 0);
  const dates = history.map(d => d.date);

  // ---- OBV (On Balance Volume) ----
  const obv = [0];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > closes[i - 1]) {
      obv.push(obv[i - 1] + volumes[i]);
    } else if (closes[i] < closes[i - 1]) {
      obv.push(obv[i - 1] - volumes[i]);
    } else {
      obv.push(obv[i - 1]);
    }
  }

  // ---- VR (Volume Ratio, 26-day) ----
  const vrPeriod = 26;
  const vr = new Array(closes.length).fill(null);
  for (let i = vrPeriod; i < closes.length; i++) {
    let upVol = 0, downVol = 0;
    for (let j = 0; j < vrPeriod; j++) {
      const idx = i - j;
      if (idx <= 0) break;
      if (closes[idx] > closes[idx - 1]) upVol += volumes[idx];
      else if (closes[idx] < closes[idx - 1]) downVol += volumes[idx];
    }
    vr[i] = downVol > 0 ? Math.round(upVol / downVol * 100) : (upVol > 0 ? 500 : 100);
  }

  // ---- MFI (Money Flow Index, 14-day) ----
  const mfiPeriod = 14;
  const mfi = new Array(closes.length).fill(null);
  const typicalPrices = history.map(d => (d.high + d.low + d.close) / 3);
  const moneyFlow = typicalPrices.map((tp, i) => tp * volumes[i]);

  for (let i = mfiPeriod; i < closes.length; i++) {
    let posFlow = 0, negFlow = 0;
    for (let j = 0; j < mfiPeriod; j++) {
      const idx = i - j;
      if (idx <= 0) break;
      if (typicalPrices[idx] > typicalPrices[idx - 1]) posFlow += moneyFlow[idx];
      else if (typicalPrices[idx] < typicalPrices[idx - 1]) negFlow += moneyFlow[idx];
    }
    mfi[i] = negFlow > 0 ? Math.round(100 - 100 / (1 + posFlow / negFlow)) : 100;
  }

  // ---- Volume MA (5日, 10日, 20日均量) ----
  const volMA = (period) => {
    const result = new Array(volumes.length).fill(null);
    for (let i = period - 1; i < volumes.length; i++) {
      let sum = 0;
      for (let j = 0; j < period; j++) sum += volumes[i - j];
      result[i] = Math.round(sum / period);
    }
    return result;
  };
  const volMA5 = volMA(5);
  const volMA10 = volMA(10);
  const volMA20 = volMA(20);

  // ---- 量价关系分析 ----
  const recent20 = history.slice(-20);
  let upDays = 0, downDays = 0;
  const upVols = [], downVols = [];
  for (const d of recent20) {
    if (d.close >= d.open) { upDays++; upVols.push(d.volume); }
    else { downDays++; downVols.push(d.volume); }
  }
  // 20260902l 修复：涨/跌日均量改为抗脉冲口径——同侧超过自身中位数 2.5 倍的极端量
  // （如中报日单日 3-4 倍巨量）截尾至 2.5 倍中位数再求均值，避免「一天事件量主导
  // 整个 20 日窗口的量价结论」。截尾只作用于同侧内部离群值，涨/跌两侧正常量级对比不受影响。
  const _medianVol = a => {
    const s = [...a].sort((x, y) => x - y);
    const m = Math.floor(s.length / 2);
    return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0;
  };
  const _winsorVol = a => {
    const cap = _medianVol(a) * 2.5;
    return cap > 0 ? a.map(v => Math.min(v, cap)) : a;
  };
  const avgUpVol = upDays > 0 ? _winsorVol(upVols).reduce((s, v) => s + v, 0) / upDays : 0;
  const avgDownVol = downDays > 0 ? _winsorVol(downVols).reduce((s, v) => s + v, 0) / downDays : 0;
  const volumePriceRatio = avgDownVol > 0 ? avgUpVol / avgDownVol : 1;

  // 20日净涨跌（背景参考字段）
  const vpPriceChangePct = recent20.length >= 2
    ? (recent20[recent20.length - 1].close - recent20[0].close) / recent20[0].close * 100
    : 0;

  // ---- 当日量价信号（20260902m：主信号改为当日口径） ----
  // 用户明确要求量价信号反映「当日盘面」而非20日累计统计：当日下跌时显示「量价齐升」
  // 这类20日窗口结论极易被误读。改为：
  //   方向 = 当日涨跌幅（今日收盘 vs 昨收，真实涨跌，避免高开低走/低开高走的阴阳线误判）
  //   量能 = 当日量比（今日量 ÷ 前20日均量，基准不含今日；盘中未收盘按已交易时间折算预估全天量）
  // 20日窗口统计（ratio/upDays/downDays/netChangePct）保留为背景参考字段，供深度分析页展示。
  const lastDay = history[history.length - 1];
  const prevDay = history[history.length - 2] || null;
  const dayChangePct = prevDay ? (lastDay.close - prevDay.close) / prevDay.close * 100 : 0;
  const priorDays = history.slice(-21, -1);
  const priorAvgVol = priorDays.length > 0
    ? priorDays.reduce((s, d) => s + d.volume, 0) / priorDays.length
    : (volumes.length > 1 ? volumes.slice(0, -1).reduce((s, v) => s + v, 0) / (volumes.length - 1) : 0);
  const volFactor = intradayVolFactor(lastDay.date);
  const dayVolRatio = priorAvgVol > 0
    ? Math.round(lastDay.volume * volFactor / priorAvgVol * 100) / 100
    : 1;

  // ---- 20261106j：统一量能档位（跨卡一致性） ----
  // 引擎 volumeTier 是全工作台「放量/缩量」的唯一真值源，分母统一为 ÷20 日均量（与 135 格
  // 推演图 volCell 归格同源：放量 >1.3 / 平量 0.8~1.3 / 缩量 <0.8），彻底消除「135 格判放量、
  // 资金行为判平量」的互斥（典型：威高血净 ÷5 日 1.2 平量 vs ÷20 日 2.63 放量）。
  // 本函数与「量能分析·资金行为 / 今日量价关系判定」改引同源，量价结论不再跨卡互斥。
  // 未传入 unifiedTier（如 lib/analysis.js、lib/priceAction.js 单独调用）时退回原本地
  // 口径，行为与改动前完全一致。
  const ut = (opts && opts.unifiedTier) || null;
  const BUCKET_LABEL = { huge: '显著放量', amp: '明显放量', flat: '平量', shrink: '缩量', dry: '地量' };
  let unifiedVolState = null; // 'huge' | 'amp' | 'flat' | 'shrink' | 'dry'
  if (ut && typeof ut === 'object') {
    if (ut.amplified) unifiedVolState = (typeof ut.ratio20 === 'number' && ut.ratio20 > 2.5) ? 'huge' : 'amp';
    else if (ut.shrunk) unifiedVolState = (typeof ut.ratio20 === 'number' && ut.ratio20 < 0.5) ? 'dry' : 'shrink'; // 20261106j：分母统一 ÷20，dry 边界沿用 0.5
    else unifiedVolState = 'flat';
  }

  const dayChangeStr = `${dayChangePct > 0 ? '+' : ''}${Math.round(dayChangePct * 100) / 100}%`;
  // 统一口径时说明依据（让用户看到档位由何而来），本地口径时保持原文案
  const volNote = unifiedVolState
    ? `当日${dayChangeStr}，量能${BUCKET_LABEL[unifiedVolState]}（当日量 ÷ 20日均量 ${ut.ratio20 !== null && ut.ratio20 !== undefined ? ut.ratio20 : '数据不足'} 倍；20261106n 起 60 日均量口径已退役，全量价判定统一 ÷20）`
    : `当日${dayChangeStr}，量比${dayVolRatio}${volFactor > 1 ? '（盘中折算）' : ''}`;
  // ---- 20261106o：涨跌判定与 135 格走势档同源（用户裁决：除量能外，股价定位/运行状态/涨跌判定
  // 也必须与 135 格一致）。旧 isUp/isDown = ±0.05% 符号二分是旧体系遗留，与 135 格 _walkTier5
  // 五档（大涨≥5 / 上涨≥1.0 / 震荡±1.0 / 下跌 / 大跌）分叉——典型：中国平安 +0.28% 旧判「缩量上涨」
  // 而 135 格第三步判「缩量+震荡」，同屏互斥。现涨跌判定优先消费引擎 posJudgment.price.walk
  // （135 格同一函数产物）；引擎失败降级时用引擎导出的 _walkTierFn 本地复算（同一函数引用，
  // 非第二套阈值）；涨跌幅数据不可得时回退旧 ±0.05% 二分（诚实降级）。
  const pj135 = (opts && opts.posJudgment) || null;
  const walkTierFn = opts && opts.walkTierFn;
  const walkT5 = (pj135 && pj135.price && pj135.price.walk) || (typeof walkTierFn === 'function' ? walkTierFn(dayChangePct) : null);
  const cell135 = pj135 && pj135.cell ? pj135.cell : null;
  const hasWalk = walkT5 !== null && walkT5 !== undefined;
  const isUp = hasWalk ? (walkT5 === '大涨' || walkT5 === '上涨') : dayChangePct > 0.05;
  const isDown = hasWalk ? (walkT5 === '大跌' || walkT5 === '下跌') : dayChangePct < -0.05;
  const isWalkFlat = hasWalk && walkT5 === '震荡';
  // 大涨/大跌文案分档（|涨跌|≥3%）：**保留 3% 不与 135 格大涨档（≥5%）对齐**——两者语义不同：
  // bigUp/bigDown 只是「显著涨跌」的文案分级线（20260921c 圣湘生物用户裁决：≥3% 平量涨 = 量价背离、
  // 判中性「大涨平量」不给正分），不是走势档归格线；涨跌主轴判定已由 walkT5 与 135 格同源（20261106o）。
  const bigUp = dayChangePct >= 3;
  const bigDown = dayChangePct <= -3;

  // 量能档位：优先统一档位，否则退回本地「当日量 ÷ 前20日均量」五档
  // [20261109c] 回退分支阈值同步接入 volumeCaliber（放量 >1.3 / 缩量 <0.8 / 显著放量 2.5 / 地量 0.5），
  // 避免引擎降级时同一屏幕出现「135 格判平量、资金卡判温和放量」的互斥。
  let volBucket;
  if (unifiedVolState) volBucket = unifiedVolState;
  else if (dayVolRatio >= VOL_HUGE) volBucket = 'huge';
  else if (isAmpRatio(dayVolRatio)) volBucket = 'amp';
  else if (!isShrinkRatio(dayVolRatio)) volBucket = 'flat';
  else if (dayVolRatio >= VOL_DRY) volBucket = 'shrink';
  else volBucket = 'dry';

  let volumePriceSignal = '量价平衡';
  let volumePriceDesc = `${volNote}，涨跌幅极小，量价无明显方向`;
  if (isWalkFlat) {
    // 20261106o：震荡档信号与 135 格归格同源——信号名 = 量能档 + 震荡（命名与第三步「量能 × 涨跌幅」
    // 显示一致），描述直接引用 135 格 cell.conclusion（同一格子的归格结论：位置×运行状态×量能×涨跌幅
    // 四维全同源，不再另写一套文案）；cell 不可得（引擎降级）时诚实标注方向不明。
    volumePriceSignal = { huge: '巨量震荡', amp: '放量震荡', flat: '平量震荡', shrink: '缩量震荡', dry: '地量震荡' }[volBucket] || '平量震荡';
    volumePriceDesc = `${volNote}，涨跌幅处震荡档（|涨跌|<1.0%，与 135 格走势档同源），${cell135 && cell135.conclusion ? cell135.conclusion : '方向不明，按震荡观察处理，不臆断方向'}`;
  } else if (isUp) {
    if (volBucket === 'huge') {
      volumePriceSignal = '放量上涨';
      volumePriceDesc = `${volNote}，放量上攻，多头资金积极，量价配合佳`;
    } else if (volBucket === 'amp') {
      volumePriceSignal = '量价齐升';
      volumePriceDesc = `${volNote}，上涨放量，量价配合良好`;
    } else if (volBucket === 'flat') {
      volumePriceSignal = bigUp ? '大涨平量' : '温和上涨'; // 20260921c：大涨而量能未放大（0.8~1.2 平量）=量价背离、上攻乏力，改判中性（原「显著上涨」误给正分）
      volumePriceDesc = bigUp
        ? `${volNote}，大涨但量能仅平量，量价背离、上攻力度与涨幅不匹配，谨防冲高回落`
        : `${volNote}，平量上涨，涨势平稳但动能一般`;
    } else if (volBucket === 'shrink') {
      volumePriceSignal = '缩量上涨';
      volumePriceDesc = `${volNote}，缩量上涨，买盘力度不足，谨防冲高回落`;
    } else {
      volumePriceSignal = '地量上涨';
      volumePriceDesc = `${volNote}，地量上涨，市场参与度极低，持续性存疑`;
    }
  } else if (isDown) {
    // 20261019e：修正量价标签与解释自相矛盾的 bug（海天味业案例：标签「量价齐跌」暗示量缩，
    // 解释却是「下跌放量」）。旧 amp 档标签「量价齐跌」是 20 日窗口时代的遗留词（价跌+20日量能萎缩），
    // 而当日口径下 amp 档 = 价跌且当日量 ÷ 前5日均量 1.3~2.5（量增），标签与解释语义相反 → 统一为「放量下跌」。
    // huge 档同步改名「巨量下跌」，与上涨侧「放量上涨（huge）/量价齐升（amp）」分级对称。
    if (volBucket === 'huge') {
      volumePriceSignal = '巨量下跌';
      volumePriceDesc = `${volNote}，巨量下跌，抛压沉重，注意风险`;
    } else if (volBucket === 'amp') {
      volumePriceSignal = '放量下跌';
      volumePriceDesc = `${volNote}，下跌放量，空头占优，观望为宜`;
    } else if (volBucket === 'flat') {
      volumePriceSignal = bigDown ? '显著下跌' : '温和回调';
      volumePriceDesc = bigDown
        ? `${volNote}，跌幅较大且量能未明显萎缩，抛压真实存在，注意风险`
        : `${volNote}，平量回调，属正常波动`;
    } else if (volBucket === 'shrink') {
      volumePriceSignal = bigDown ? '缩量下跌' : '缩量回调';
      volumePriceDesc = bigDown
        ? `${volNote}，大跌但量能萎缩，恐慌抛售不重、然买盘承接意愿也不足，弱势观望`
        : `${volNote}，缩量回调，抛压有限，观望情绪为主`;
    } else {
      volumePriceSignal = bigDown ? '地量下跌' : '地量回调';
      volumePriceDesc = bigDown
        ? `${volNote}，大跌且地量，交投极度清淡，流动性风险需警惕`
        : `${volNote}，地量回调，交投极度清淡`;
    }
  }

  // 20261101c / 20261106a：位置感知量价配合，位置标签统一为新标准三分区（高位/中位/低位区间）。
  // 旧体系方向键随旧体系整体退役；方向语义由新标准 135 格运行状态承担，
  // 中位区间不设位置方向覆盖（走 VP_POS_BASE 基础分）。描述保留 volNote（当日涨跌+量能档位）上下文。
  const POS_VP_DESC = {
    '高位区间': {
      '放量上涨': `${volNote}，高位区间放量上涨，需警惕主力派发/诱多——价格已处高位却放出大量，筹码向散户转移，量能暴露阶段性逃顶点，量价配合转弱`,
      '量价齐升': `${volNote}，高位区间上涨放量，警惕派发/诱多，量价配合边际转弱`,
      '缩量上涨': `${volNote}，高位区间缩量上涨，买盘后继乏力、上攻动能衰减，见顶前兆特征`,
    },
    '低位区间': {
      '放量上涨': `${volNote}，低位区间放量上涨，属资金真实进场信号，买盘介入可信度高`,
    },
  };
  let positionTone = undefined; // 'bull' | 'bear' | 'warn' | undefined（供前端着色；undefined 时回退静态映射）
  if (positionLabel && POS_VP_DESC[positionLabel] && POS_VP_DESC[positionLabel][volumePriceSignal]) {
    volumePriceDesc = POS_VP_DESC[positionLabel][volumePriceSignal];
    if (positionLabel === '高位区间' && ['放量上涨', '量价齐升', '缩量上涨'].includes(volumePriceSignal)) positionTone = 'warn';
    else if (positionLabel === '低位区间' && ['放量上涨', '量价齐升'].includes(volumePriceSignal)) positionTone = 'bull';
  }

  // ---- 换手率分析（相对月均换手率，避免绝对阈值误判不同活跃度的个股） ----
  const turnover = quote?.turnover || 0;
  const tvSeries = Array.isArray(turnoverSeries)
    ? turnoverSeries.filter(t => t && typeof t.turnover === 'number' && t.turnover > 0)
    : [];
  // 月均换手率：取最近约 22 个交易日（一个月）
  const monthlyTv = tvSeries.slice(-22);
  const turnoverAvg = monthlyTv.length > 0
    ? monthlyTv.reduce((s, t) => s + t.turnover, 0) / monthlyTv.length
    : 0;
  const turnoverRatio = (turnoverAvg > 0 && turnover > 0) ? turnover / turnoverAvg : null;

  let turnoverLevel = '正常';
  if (turnoverRatio !== null) {
    if (turnoverRatio >= 2.0) turnoverLevel = '异常活跃';
    else if (turnoverRatio >= 1.5) turnoverLevel = '高度活跃';
    else if (turnoverRatio >= 0.8) turnoverLevel = '正常';
    else if (turnoverRatio >= 0.5) turnoverLevel = '偏低';
    else turnoverLevel = '低迷';
  } else {
    // 无月均参考（换手率序列缺失）时退回宽松绝对阈值
    if (turnover > 10) turnoverLevel = '异常活跃';
    else if (turnover > 5) turnoverLevel = '高度活跃';
    else if (turnover > 3) turnoverLevel = '活跃';
    else if (turnover > 1) turnoverLevel = '正常';
    else turnoverLevel = '低迷';
  }

  // ---- 近3日/20日成交量对比（量能热度） ----
  // 20260902l 修复：原「近5日均量/近20日均量」口径会被窗口内单日巨量脉冲（如中报日 3-4 倍量）
  // 显著拉高——脉冲发生后连续缩量仍显示「显著放量」，与K线肉眼所见完全相反。
  // 改用近3日均量：单日脉冲权重从 1/5 降至 1/3，且 3 日后即衰减出窗，更贴近当前量能状态；
  // 保留多日平滑（3日）以维持盘中当日K线不完整时的稳定性。
  const tailN = Math.max(1, Math.min(3, volumes.length));
  const last3Vol = volumes.slice(-tailN).reduce((s, v) => s + v, 0) / tailN;
  const last20Vol = volumes.slice(-20).reduce((s, v) => s + v, 0) / 20;
  const volRatio = last20Vol > 0 ? Math.round(last3Vol / last20Vol * 100) / 100 : 0;

  // ---- 量能水平（方向无关：只看交易量多少，用于「资金热度」评分，与股价涨跌无关） ----
  // 20261017i：统一档位优先。原「近3日均量 ÷ 近20日均量」口径有两个结构性缺陷：
  // [20261109c] 回退分支同样接入 volumeCaliber（volRatio = 近3日均量 ÷ 近20日均量，显式标注分母的背景参考）
  //   ① 分子（近3日）本身包含在分母（近20日）内，比值天然被压向 1 → 实测几乎恒为
  //      「量能平稳」，与同卡「量价信号」频繁互斥（20 只样本 10 只）；
  //   ② 与量能分析卡（÷5日均量）分母不同 → 跨卡互斥（20 只样本 11 只）。
  // 现与 volumePriceSignal 共用同一个 unifiedVolState，同卡与跨卡双重一致。
  // volRatio 仍按原口径保留输出（背景参考字段，其他消费方与历史行为不变）。
  const HEAT_BY_BUCKET = { huge: '显著放量', amp: '温和放量', flat: '量能平稳', shrink: '缩量', dry: '地量' };
  let heatLevel;
  if (unifiedVolState) heatLevel = HEAT_BY_BUCKET[unifiedVolState];
  else if (volRatio >= VOL_HUGE) heatLevel = '显著放量';
  else if (isAmpRatio(volRatio)) heatLevel = '温和放量';
  else if (!isShrinkRatio(volRatio)) heatLevel = '量能平稳';
  else if (volRatio >= VOL_DRY) heatLevel = '缩量';
  else heatLevel = '地量';

  // ---- 最新指标值 ----
  const lastIdx = closes.length - 1;
  const latestOBV = obv[lastIdx];
  const latestVR = vr[lastIdx];
  const latestMFI = mfi[lastIdx];

  // OBV趋势判断
  const obvMA5 = obv.slice(-5).reduce((s, v) => s + v, 0) / 5;
  const obvMA20 = obv.slice(-20).reduce((s, v) => s + v, 0) / 20;
  let obvTrend = '中性';
  if (latestOBV > obvMA5 && obvMA5 > obvMA20) obvTrend = '上升趋势';
  else if (latestOBV < obvMA5 && obvMA5 < obvMA20) obvTrend = '下降趋势';

  // VR判断
  let vrSignal = '中性';
  if (latestVR !== null) {
    if (latestVR > 200) vrSignal = '多头资金占优';
    else if (latestVR > 120) vrSignal = '偏多';
    else if (latestVR < 70) vrSignal = '空头资金占优';
    else if (latestVR < 80) vrSignal = '偏空';
  }

  // MFI判断
  let mfiSignal = '中性';
  if (latestMFI !== null) {
    if (latestMFI > 80) mfiSignal = '超买';
    else if (latestMFI > 50) mfiSignal = '资金流入';
    else if (latestMFI < 20) mfiSignal = '超卖';
    else if (latestMFI < 40) mfiSignal = '资金流出';
  }

  // ============ 量能根指标（20261017a：个股侧量能唯一出口） ============
  // 以下 7 项原由各消费模块自行计算，按「单一权威源」规则收敛迁入本模块，
  // 口径与原实现逐行对齐（数据不变则结论不变）：
  //   latestVsPriorAvg  原 lib/analysis.js:356-369        analyzeVolume
  //   breakout          原 lib/priceAction.js:369-377     （20日高低点突破量比与形态判定）
  //   vol5Vs20          原 lib/priceAction.js:479-481
  //   shrink3d          原 lib/priceAction.js:596-601     （空心化上涨证伪）
  //   turnoverChange    原 lib/sameDayJudgment.js:184-211 _computeTurnoverChange
  //   volActivity       原 lib/sameDayJudgment.js:352-370 （量能活跃度子信号）
  //   volumeProfile     原 lib/priceAction.js:293-328     calcVolumeProfile（opt-in）

  // ① 最新量 ÷ 前 20 日均量（20 日窗口内，基准不含最新日）+ 四档趋势
  // [20261105h] 修正历史笔误：原 slice(-20,-1) 实际只取前 19 日均量，改为 slice(-21,-1) 取满前 20 日。
  const priorWin = history.slice(-21, -1);
  const prior20Avg = priorWin.length > 0 ? priorWin.reduce((s, d) => s + (d.volume || 0), 0) / priorWin.length : 0;
  const latestVol = volumes[lastIdx];
  // [20261109c] 判定用未取整的原始量比，展示仍保留 2 位小数：
  // 若用四舍五入后的值判定，1.301 会显示为 1.30 并判「平量」，而 135 格用原值判「放量」→ 同屏互斥。
  const latestRatioRaw = prior20Avg > 0 ? latestVol / prior20Avg : 0;
  const latestVsPriorAvg = {
    ratio: prior20Avg > 0 ? Math.round(latestRatioRaw * 100) / 100 : 0,
    priorAvgVol: prior20Avg,
    trend: 'normal',
  };
  // [20261109c] 阈值接入 lib/volumeCaliber 单一真值源（÷20 日均量：放量 >1.3 / 缩量 <0.8）。
  // 20261024c 曾用 1.2/0.8，与 135 格主判在 1.2~1.3 区间产生同屏互斥；现统一到 >1.3。
  if (latestRatioRaw > 2) latestVsPriorAvg.trend = '放量';
  else if (isAmpRatio(latestRatioRaw)) latestVsPriorAvg.trend = '温和放量';
  else if (isShrinkRatio(latestRatioRaw)) latestVsPriorAvg.trend = '缩量';

  // ② 突破量比与形态（基准 = 前 20 个交易日，不含最新日）
  const prior20 = history.slice(-21, -1);
  const prior20Vol = prior20.length > 0 ? prior20.reduce((s, d) => s + (d.volume || 0), 0) / prior20.length : 0;
  const breakoutRatioRaw = prior20Vol > 0 ? latestVol / prior20Vol : null;
  const breakoutVolRatio = breakoutRatioRaw !== null ? Math.round(breakoutRatioRaw * 100) / 100 : null;
  const prior20High = prior20.length > 0 ? Math.max(...prior20.map(d => d.high)) : null;
  const prior20Low = prior20.length > 0 ? Math.min(...prior20.map(d => d.low)) : null;
  const lastCloseVal = closes[lastIdx];
  let breakoutPattern = '无显著形态';
  // [20261109c] 突破放量阈值接入单一真值源（÷20 日均量 >1.3）；旧 1.2 与 135 格主判分叉。
  // 注：zoneValidity/zoneReversal 的 BREAK_VOL_MIN=1.2 是「÷前5日均量」的箱体有效性专用判据，
  //     分母不同、且页面显式标注，属原始指标口径，不参与 ÷20 量价判定，故不在此对齐。
  if (prior20High && lastCloseVal > prior20High && isAmpRatio(breakoutRatioRaw)) breakoutPattern = '放量突破前高';
  else if (prior20Low && lastCloseVal < prior20Low && isAmpRatio(breakoutRatioRaw)) breakoutPattern = '放量跌破前低';
  else if (prior20High && lastCloseVal > prior20High && isShrinkRatio(breakoutRatioRaw)) breakoutPattern = '缩量新高';
  const breakout = { volRatio: breakoutVolRatio, high20: prior20High, low20: prior20Low, pattern: breakoutPattern };

  // ③ 5 日均量 ÷ 20 日均量（均含最新日）。注意：不做四舍五入——
  // 原 lib/priceAction.js:481 即为未取整原值，且该值直接参与 <0.9 / <0.8 阈值比较，
  // 取整可能让边界样本翻转判定，故逐行保持原口径。
  const vol5Win = volumes.slice(-5);
  const vol20Win = volumes.slice(-20);
  const avgVol5 = vol5Win.reduce((s, v) => s + v, 0) / 5;
  const avgVol20 = vol20Win.reduce((s, v) => s + v, 0) / 20;
  const vol5Vs20 = avgVol20 > 0 ? avgVol5 / avgVol20 : 1;

  // ④ 空心化上涨证伪：近 3 日连续收涨且成交量连续 2 日递减
  let shrink3d = false;
  if (lastIdx >= 3) {
    shrink3d = closes[lastIdx] > closes[lastIdx - 1] && closes[lastIdx - 1] > closes[lastIdx - 2] && closes[lastIdx - 2] > closes[lastIdx - 3]
      && volumes[lastIdx] < volumes[lastIdx - 1] && volumes[lastIdx - 1] < volumes[lastIdx - 2];
  }

  // ⑤ 换手率变化：最近一日 vs 前 (N-5) 日均值偏离 × 近两日价格方向
  const turnoverChange = computeTurnoverChangeShared(turnoverSeries);

  // ⑥ 量能活跃度：近 20 日均量比 × 近两日价格方向
  let volActivity = null;
  {
    const last = history[history.length - 1];
    const vols20 = history.slice(-20).map(h => h.volume).filter(v => typeof v === 'number' && v > 0);
    if (vols20.length >= 5 && last.volume != null) {
      const avgVol = _avg(vols20);
      const ratio = avgVol > 0 ? last.volume / avgVol : 1;
      const prevClose = history[history.length - 2] ? history[history.length - 2].close : null;
      const priceDir = (prevClose != null && last.close != null) ? (last.close - prevClose) : 0;
      const volDir = ratio >= 1 ? 1 : -0.5;
      const signal = _clamp(Math.abs(ratio - 1) * (priceDir >= 0 ? 1 : -1) * volDir, -1, 1);
      const volTxt = ratio >= 1.05 ? '放量' : ratio <= 0.95 ? '缩量' : '量平';
      const toneTxt = signal > 0.05 ? '偏多' : signal < -0.05 ? '偏空' : '中性';
      volActivity = { signal, ratio, avgVol, lastVol: last.volume, priceDir, volTxt, toneTxt };
    }
  }

  return {
    indicators: {
      obv: latestOBV,
      obvTrend,
      vr: latestVR,
      vrSignal,
      mfi: latestMFI,
      mfiSignal,
      volMA5: volMA5[lastIdx],
      volMA10: volMA10[lastIdx],
      volMA20: volMA20[lastIdx],
      volRatio,
      turnover,
      turnoverLevel,
      turnoverAvg: turnoverAvg > 0 ? Math.round(turnoverAvg * 100) / 100 : 0,
      turnoverRatio: turnoverRatio !== null ? Math.round(turnoverRatio * 100) / 100 : null,
      // 20261017a 量能根指标（收敛迁入，详见函数头注释）
      latestVsPriorAvg,
      breakout,
      vol5Vs20,
      shrink3d,
      turnoverChange,
      volActivity,
    },
    volumePrice: {
      // 主信号（当日口径）
      signal: volumePriceSignal,
      description: volumePriceDesc,
      // 20261101c：位置感知着色提示（'bull'/'bear'/'warn'），前端据此覆盖静态颜色映射
      positionTone,
      dayChangePct: Math.round(dayChangePct * 100) / 100,
      dayVolRatio,
      // 20日背景参考
      ratio: Math.round(volumePriceRatio * 100) / 100,
      netChangePct: Math.round(vpPriceChangePct * 100) / 100,
      upDays,
      downDays,
      avgUpVol: Math.round(avgUpVol),
      avgDownVol: Math.round(avgDownVol),
      heatLevel,
      // 20261017i：统一量能档位回执（跨卡一致性）。接入引擎时非 null，前端据此展示
      // 口径来源并优先显示 ratio5；未接入时为 null，前端退回既有 dayVolRatio 展示。
      // 纯新增字段，既有消费方零影响。
      unified: ut ? {
        tier: ut.tier,
        bucket: unifiedVolState,
        ratio5: ut.ratio5 !== undefined ? ut.ratio5 : null,
        ratio20: ut.ratio20 !== undefined ? ut.ratio20 : null,
        basis: ut.basis,
        consistent: ut.consistent === undefined ? null : ut.consistent,
        divergenceNote: ut.divergenceNote || null,
      } : null,
    },
    series: {
      dates: dates.slice(-60),
      obv: obv.slice(-60),
      vr: vr.slice(-60),
      mfi: mfi.slice(-60),
      volumes: volumes.slice(-60),
      volMA5: volMA5.slice(-60),
      volMA10: volMA10.slice(-60),
      volMA20: volMA20.slice(-60),
      // [20261109d] 每日20日量能比序列（纯新增字段，既有消费方零改动）：
      //   当日成交量 ÷ 前20日均量（不含当日），与判定层 ratio20（lib/volumeCaliber.js / volumeEngine.avgOf(20)）同源。
      //   用完整 history 计算后 slice(-60)，避免前端只用 60 根 K 线导致前 20 天空窗；基准不足 → null（不臆造）。
      ratio20Series: (() => {
        const out = [];
        for (let i = 0; i < volumes.length; i++) {
          if (i < 20) { out.push(null); continue; }
          let sum = 0, ok = true;
          for (let k = i - 20; k < i; k++) {
            const p = volumes[k];
            if (!(p > 0)) { ok = false; break; }
            sum += p;
          }
          if (!ok || !(sum > 0)) { out.push(null); continue; }
          out.push(Math.round((volumes[i] / (sum / 20)) * 100) / 100);
        }
        return out.slice(-60);
      })(),
    },
    // 750 日筹码分布仅按需计算（opt-in）：分档 30 个，默认关闭以免膨胀接口载荷
    volumeProfile: includeProfile ? calcVolumeProfileShared(history, 750) : undefined,
  };
}

/**
 * 换手率变化（20261017a 自 lib/sameDayJudgment.js:184-211 _computeTurnoverChange 原样迁入）
 * 取最近 ~60 日换手率序列，以前 (N-5) 个交易日均值为基准，最新值相对基准的偏离，
 * 结合近两日价格方向加权（量价配合：放量上涨偏多、放量下跌偏空；缩量反向且强度减半）。
 * 返回 { ok, signal, detail } —— 数据不足时 ok:false，由上层按中性处理。
 */
function computeTurnoverChangeShared(series) {
  if (!Array.isArray(series) || series.length < 20) {
    return { ok: false, signal: 0, detail: '换手率数据不足（<20日），按中性处理' };
  }
  const base = series.slice(0, -5);
  const baseline = _avg(base.map(s => s.turnover));
  const tail = series.slice(-5);
  const latest = tail[tail.length - 1].turnover;
  if (!(baseline > 0)) return { ok: false, signal: 0, detail: '换手率基准为0，按中性处理' };
  const ratio = latest / baseline;
  const lastClose = series[series.length - 1].close;
  const prevClose = series[series.length - 2].close;
  const priceDir = (typeof lastClose === 'number' && typeof prevClose === 'number' && prevClose > 0)
    ? (lastClose - prevClose >= 0 ? 1 : -1) : 0;
  const dev = _clamp(Math.abs(ratio - 1) * 1.2, 0, 1.2);
  const volDir = ratio >= 1 ? 1 : -0.5;
  const signal = _clamp(dev * priceDir * volDir, -1, 1);
  const dirTxt = priceDir > 0 ? '价涨' : priceDir < 0 ? '价跌' : '价平';
  const volTxt = ratio >= 1.05 ? '放量' : ratio <= 0.95 ? '缩量' : '量平';
  const tone = signal > 0.05 ? '偏多' : signal < -0.05 ? '偏空' : '中性';
  // 20261017a：原 detail 文案写「近15日均值」，但代码基准为前 (N-5) 个交易日（60 日序列即前 55 日），
  // 文案与实现不符。此处按实际口径改为「基准均值」，计算逻辑不变。
  const detail = `最新换手率 ${_round(latest, 2)}%，基准均值 ${_round(baseline, 2)}%（偏离 ${(ratio >= 1 ? '+' : '') + _round((ratio - 1) * 100, 1)}%），近两日${dirTxt}·${volTxt} → ${tone}`;
  return { ok: true, signal, detail };
}

/**
 * 长期筹码密集区：价格分档成交量分布（20261017a 自 lib/priceAction.js:293-328 calcVolumeProfile 原样迁入）
 * @param {Array}  daily    日线序列
 * @param {number} lookback 回溯交易日数，默认 750（约 3 年）
 */
function calcVolumeProfileShared(daily, lookback = 750) {
  const recent = daily.slice(-lookback);
  if (recent.length < 60) return null;
  const close = recent[recent.length - 1].close;
  const lo = Math.min(...recent.map(d => d.low));
  const hi = Math.max(...recent.map(d => d.high));
  if (!(hi > lo)) return null;
  const N = 30;
  const step = (hi - lo) / N;
  const bins = Array.from({ length: N }, (_, i) => ({ low: _round(lo + i * step), high: _round(lo + (i + 1) * step), vol: 0 }));
  let total = 0;
  for (const d of recent) {
    const tp = (d.high + d.low + d.close) / 3;
    const idx = Math.min(N - 1, Math.max(0, Math.floor((tp - lo) / step)));
    bins[idx].vol += d.volume || 0;
    total += d.volume || 0;
  }
  bins.forEach(b => { b.pct = total > 0 ? _round((b.vol / total) * 100, 2) : 0; });

  const aboveVols = bins.filter(b => b.low >= close);
  const abovePct = _round(aboveVols.reduce((s, b) => s + b.pct, 0), 2);

  // 上方最大密集区（阻力带）与下方最大密集区（支撑带）
  let resistance = null, support = null;
  for (const b of bins) {
    if (b.low >= close && (!resistance || b.vol > resistance.vol)) resistance = b;
    if (b.high <= close && (!support || b.vol > support.vol)) support = b;
  }
  return {
    bins,
    currentPrice: close,
    abovePct,
    belowPct: _round(100 - abovePct, 2),
    resistance: resistance ? { low: resistance.low, high: resistance.high, pct: resistance.pct } : null,
    support: support ? { low: support.low, high: support.high, pct: support.pct } : null,
  };
}

/**
 * 基于K线数据估算资金流向
 *
 * ⚠️ [第22条 20261205d] 已停用：主链路不再调用本函数（用户 2026-12-05 三约束之二）。
 * 保留原因仅为历史追溯与日后复盘；**禁止**任何新代码把它接回资金流兜底。
 * 停用理由：它用 K 线量价按固定比例（主力约占 55%）编出 60 天完整序列，
 * 在真值源断掉时把「缺」伪装成「有」——比空着更有害。
 */
function estimateMoneyFlowFromHistory(history) {
  if (!history || history.length < 2) return [];

  return history.map((d, i) => {
    if (i === 0) {
      return {
        date: d.date,
        mainNet: 0, smallNet: 0, mediumNet: 0, largeNet: 0, superLargeNet: 0,
        mainPct: 0, smallPct: 0, mediumPct: 0, largePct: 0, superLargePct: 0,
        estimated: true,
      };
    }
    const prev = history[i - 1];
    const turnover = (d.amount || d.close * d.volume) || 0;
    const range = Math.max(d.high - d.low, 0.01);
    // 方向因子：正表示买方主导，负表示卖方主导
    const direction = Math.max(-1, Math.min(1, (d.close - prev.close) / range));

    // 估算净流向：方向 × 成交额 × 主力占比
    const netFlow = direction * turnover;
    const mainNet = Math.round(netFlow * 0.55);      // 主力(超大单+大单)约占55%
    const superLargeNet = Math.round(netFlow * 0.35);  // 超大单约35%
    const largeNet = Math.round(netFlow * 0.20);       // 大单约20%
    const mediumNet = Math.round(-netFlow * 0.30);     // 中单反向约30%
    const smallNet = Math.round(-netFlow * 0.25);      // 小单反向约25%

    return {
      date: d.date,
      mainNet, smallNet, mediumNet, largeNet, superLargeNet,
      mainPct: turnover > 0 ? Math.round(mainNet / turnover * 10000) / 100 : 0,
      smallPct: turnover > 0 ? Math.round(smallNet / turnover * 10000) / 100 : 0,
      mediumPct: turnover > 0 ? Math.round(mediumNet / turnover * 10000) / 100 : 0,
      largePct: turnover > 0 ? Math.round(largeNet / turnover * 10000) / 100 : 0,
      superLargePct: turnover > 0 ? Math.round(superLargeNet / turnover * 10000) / 100 : 0,
      estimated: true,
    };
  });
}

/**
 * 剔除引擎内部字段 bars（20261017i）
 * bars 仅用于本模块与量能卡复用同一份日K，不下发前端（250+ 根日K会显著膨胀接口载荷）。
 */
function stripEngineBars(ve) {
  if (!ve || typeof ve !== 'object') return ve;
  const out = { ...ve };
  delete out.bars;
  return out;
}

// 日K通道 volume 单位 → 「手」的换算系数（20261017i 建，20261021h 修正）
// 20261021h：实测（成交额反验）**东财日K也是「手」**，旧表把东财当「股」→ 每条量都除以 100。
// 比值型指标不受影响（分子分母同除），但绝对量（avgVol/lastVol）会小 100 倍，属用户可感知的「小数点错」。
// 单位单一来源已收敛到 lib/volUnit.js，这里只取除数。
const { toLotDivisor } = require('./volUnit');
const VOLUME_TO_LOT = { eastmoney: toLotDivisor('eastmoney'), ths: toLotDivisor('ths'), tencent: toLotDivisor('tencent'), sina: toLotDivisor('sina') };

/**
 * 主函数：资金量能分析
 */
async function analyzeCapitalFlow(symbol, name, quote, history, opts = {}) {
  console.log(`[CapitalFlow] Starting for ${symbol}...`);

  // 并行获取资金流向、融资融券、换手率序列（换手率序列用于「换手率相对月均」的参考基准）
  const { getEastmoneyTurnover } = require('./stockData');
  // 20261017f：量能分析引擎（spec 十三步链路 + 7.4/7.5/11.2-11.4 归集总结，lib/volumeEngine.js）。
  // 与 lib/analysis.js 的同名 analyzeVolume（量能指标 trend/ratio 委托）是不同的职责，别名导入避免遮蔽。
  const { analyzeVolume: analyzeVolumeEngine, _walkTier5 } = require('./volumeEngine');
  const channelGateway = require('./channelGateway'); // [S3] 多通道网关（日K仍委托 stockData 唯一链）
  const [moneyFlow, margin, turnoverResult, volumeEngine] = await Promise.all([
    fetchDailyMoneyFlow(symbol),
    fetchMarginTrading(symbol),
    // [S3] 换手率序列走网关取数；网关只返回 { data, usedChannel, fallbacks }，
    // 当日终值覆写仍在网关返回之后（下方 :904）执行，保证不被半日快照固化。
    channelGateway.getTurnoverSeries(symbol, 60, { budgetMs: 15000 })
      .catch(() => ({ data: [], usedChannel: 'none', fallbacks: [] })),
    // 腾讯分时/公告各自 catch 并如实标注）；
    // 此处整体 catch 只作为最后防线——失败置 null，绝不阻塞资金量能主链路，也不伪造数据。
    // 20261022d：量能引擎「放量破位」的支撑位改为引用②卡「短期动向预判」的有效区间，避免两套口径。
    // 个股页②卡通常已预热同一 symbol 的快照缓存，此处多为缓存命中；任何失败一律降级为引擎自身 _keyLevels。
    (async () => {
      let levelHints = null;
      try {
        const { getPriceActionSnapshot } = require('./priceActionHub');
        const { deriveLevelHints } = require('./zoneLevelsHint');
        // 快照通常已由②卡预热（缓存命中）；给它最多 6s，超时即放弃→引擎自算，绝不让它拖垮 15s 总预算。
        const snap = await Promise.race([
          getPriceActionSnapshot(symbol).catch(() => null),
          new Promise(resolve => setTimeout(() => resolve(null), 6000)),
        ]);
        levelHints = deriveLevelHints(snap && snap.shortTerm, quote && quote.price);
      } catch (e) {
        console.warn('[CapitalFlow] 读取短期动向区间失败（支撑位降级为引擎自算）:', e && e.message ? e.message : e);
      }
      return analyzeVolumeEngine(symbol, name, quote, { levelHints }).catch(e => {
        console.warn('[CapitalFlow] volumeEngine failed:', e.message);
        return null;
      });
    })(),
  ]);

  // [S3] 网关返回后（此时才拿到原始 bars）再解包；接下来的当日终值覆写必然发生在网关返回之后。
  const turnoverSeries = (turnoverResult && turnoverResult.data) || [];
  const capitalFlowChannel = {
    usedChannel: (turnoverResult && turnoverResult.usedChannel) || 'none',
    fallbacks: (turnoverResult && turnoverResult.fallbacks) || [],
  };

  // [20261202b] 换手率序列「当日终值对齐」：东财日K在本机不可达时，序列来自同花顺日K，
  // 其当日 bar 可能是盘中快照（实测 601318 同花顺当日 amount 13.86 亿 vs 行情 25.07 亿）。
  // 当日换手率以实时行情（交易所终值口径）覆写，避免「最新换手率 vs 基准均值」拿半日数据比全天数据。
  if (Array.isArray(turnoverSeries) && turnoverSeries.length && quote) {
    const qTurn = (typeof quote.turnover === 'number' && quote.turnover > 0) ? quote.turnover
      : (typeof quote.turnoverRate === 'number' && quote.turnoverRate > 0 ? quote.turnoverRate : null);
    const qDate = quote.date || null;
    const last = turnoverSeries[turnoverSeries.length - 1];
    const px = (typeof quote.price === 'number' && quote.price > 0) ? quote.price : null;
    if (last && qTurn && qDate && last.date !== qDate && last.date < qDate) {
      // 同花顺当日 bar 滞后一天（实测 600909 末根仍为 12-01）→ 用行情补一根今日点，序列才含「今日」
      turnoverSeries.push({ date: qDate, turnover: qTurn, close: px || last.close });
    } else if (last && qTurn && (!qDate || !last.date || last.date === qDate)) {
      // 同花顺当日 bar 为盘中快照 → 当日换手率/收盘以交易所终值覆写
      last.turnover = qTurn;
      if (px) last.close = px;
    }
  }

  // 此时量价配合回退无位置口径（与改动前行为一致，不引入假位置）。
  const posLabel = (volumeEngine && volumeEngine.position && volumeEngine.position.label) || null;

  // ---- 20261017i：数据源统一 + 统一量能档位 ----
  // 数据源：此前「量价分析」用路由传入的 getHistory() 日K，「量能分析」用引擎四级降级链
  // 自拉，两条通道可能停在不同交易日 → 连「今日」定格在哪根 K 线都可能不同。
  // 现量价指标改用引擎已拉到的同一份日K（字段更全：含成交额/换手率），两卡彻底同源。
  // 降级保护：引擎失败 / bars 不足 20 根时自动退回原 history，行为与改动前一致。
  let viHistory = history;
  let unifiedTier = null;
  if (volumeEngine && volumeEngine.ok !== false && Array.isArray(volumeEngine.bars)
      && volumeEngine.bars.length >= 20 && volumeEngine.volumeTier) {
    const div = VOLUME_TO_LOT[volumeEngine.barsSource] || 1;
    viHistory = div !== 1
      ? volumeEngine.bars.map(b => ({ ...b, volume: b.volume / div }))
      : volumeEngine.bars;
    unifiedTier = volumeEngine.volumeTier;
  }

  // 计算量能指标（传入换手率序列；统一档位存在时一并传入，使三处结论同源）
  // 20261106o：涨跌判定同源接线——posJudgment（135 格主判产物：price.walk 走势档 + cell 归格结论）
  // 与 _walkTier5（引擎导出的同一走势档函数，供引擎失败降级时本地复算）一并传入，
  // 使「今日量价关系判定（唯一结论）」的涨跌判定与 135 格第三步同源（用户裁决）。
  const pj135 = (volumeEngine && volumeEngine.posJudgment) || null;
  const viopts = { positionLabel: posLabel };
  if (unifiedTier) viopts.unifiedTier = unifiedTier;
  if (pj135) viopts.posJudgment = pj135;
  viopts.walkTierFn = _walkTier5;
  let volumeIndicators = computeVolumeIndicators(viHistory, quote, turnoverSeries, viopts);
  // 20261024i：量价指标双源兜底——原实现只走单一来源，个别个股若该来源 <20 根（引擎缺 volumeTier
  // 时退回的路由 history 可能过短/失败）→ 量价整块空白。此处若首选来源算不出，改用另一来源
  // （引擎 bars ↔ 路由 history），只要 ≥20 根即可计算，从根上避免「个别个股量价失效」。
  if (!volumeIndicators) {
    let alt = null;
    if (viHistory === history) {
      if (volumeEngine && Array.isArray(volumeEngine.bars) && volumeEngine.bars.length >= 20) {
        const div = VOLUME_TO_LOT[volumeEngine.barsSource] || 1;
        alt = div !== 1 ? volumeEngine.bars.map(b => ({ ...b, volume: b.volume / div })) : volumeEngine.bars;
      }
    } else {
      alt = history;
    }
    if (Array.isArray(alt) && alt.length >= 20) {
      volumeIndicators = computeVolumeIndicators(alt, quote, turnoverSeries, viopts);
    }
  }

  // [第22条 20261205d] 停用 K 线量价编造兜底（用户 2026-12-05 三约束之二）：
  // 宁可如实空着，也不拿 history 的量价编 60 天「真值」。
  // estimateMoneyFlowFromHistory 函数保留（供追溯/日后复盘），但主链路不再调用。
  let flowData = Array.isArray(moneyFlow) ? moneyFlow : [];
  let flowSource = flowData.length ? 'sina-ledger' : 'unavailable';

  // [第45条 S2] 窗口锚点后移：把「今日未定稿行」裁出累计窗口（口径变更已获用户批准）。
  // flowData 全量仍留给图表日序列；只有累计（summary）与 recent5 走截断后的 flowFinalized。
  const flowAnchor = resolveFlowAnchor(flowData, opts.now != null ? new Date(opts.now) : new Date());
  const flowAsOf = flowAnchor.asOf;
  const flowIntraday = flowAnchor.intraday;
  const flowFinalized = flowAnchor.finalized;

  // [第22条] 东财 fflow 主力真值源已被路径级封锁，新浪四档口径不含 mainNet，
  // 故 truthNetInflow 恒为 null；下游 truthNetInflowStatus 自动落 'pending-backfill'。
  const lastFlow = (flowData && flowData.length) ? flowData[flowData.length - 1] : null;
  const truthNetInflow = null;

  // 汇总资金流向近N日数据（[第45条 S2] 只喂已定稿窗口，asOf 与 intraday 一并回传）
  const flowSummary = summarizeMoneyFlow(flowFinalized, { asOf: flowAsOf, intraday: flowIntraday });

  // [第 23 条 20261206a] 外部回补覆盖区间：从库内 external 行实算，**禁止写死「20 个交易日」**。
  // 落库键必须与 fetchDailyMoneyFlow 同源（detectMarket().tencentCode），否则读不到同一批行。
  // detectMarket 对任意输入只做字符串判定、不抛异常，故不加 try/catch（避免新增静默吞错）。
  const { detectMarket } = require('./stockData');
  const _mk = detectMarket(symbol);
  const ledgerKey = (_mk && _mk.tencentCode) || String(symbol || '');
  const extCoverage = require('./capitalFlowLedger').getExternalCoverage(ledgerKey);
  const mainNetAvailable = extCoverage.days > 0 && !!extCoverage.hasMain;
  // [v3 外审条件 2b] tierSource（四档来源，恒 sina）与 mainSource（主力来源）分成两个独立字段，
  // 不用一个笼统 source 概括整行——否则前端无法区分「四档是谁给的」和「主力是谁给的」。
  const mainNetMeta = {
    available: mainNetAvailable,
    days: extCoverage.days,
    firstDate: extCoverage.firstDate,
    lastDate: extCoverage.lastDate,
    tierSource: 'sina',
    // [第39条 20261209a] 主力来源按「末日实际来源」标注：em-api（东财自动取数）与
    // external-manual(-approx)（人工抄录）是两种事实，前端角标必须分得开。
    mainSource: mainNetAvailable ? (extCoverage.lastSource || 'external-manual') : null,
    sourceLabel: mainNetAvailable
      ? require('./capitalFlowLedger').sourceLabel(extCoverage.lastSource || 'external-manual')
      : null,
    caliber: mainNetAvailable
      ? (extCoverage.lastSource === 'em-api'
        ? 'em-main-fflow-kline-yuan'
        : (extCoverage.approxDays > 0 ? 'em-main-4tier-approx' : 'em-main-4tier'))
      : null,
    approx: mainNetAvailable && extCoverage.lastSource === 'external-manual-approx',
    autoFetched: !!(mainNetAvailable && extCoverage.lastSource === 'em-api'),
  };
  const truthNetInflowNote = mainNetAvailable
    ? `主力来源 ${mainNetMeta.sourceLabel}，覆盖 ${extCoverage.firstDate} ~ ${extCoverage.lastDate}（${extCoverage.days} 个交易日）`
      + (mainNetMeta.approx ? '；该股按亿级两位小数抄录，累计含约 0.02 亿舍入' : '')
      + `；${extCoverage.lastDate} 之后窗口重新进入积累期`
    : '主力口径不可用：东财 fflow 路径级封锁、数据中心无个股资金流报表；当前展示新浪四档 + 全单净额，不含 mainNet';

  // 流通市值（亿元）：腾讯 fields[44]/fields[45] 实测均为亿元（如 688289=84.23、603014=34.47），
  // 不能再按 <100 ×1e4 的旧混编假设放大，否则小盘股流通市值会被夸大 1 万倍。
  const capRaw = (quote && (quote.circulationValue || quote.totalValue)) || 0;
  const floatMarketCapYi = capRaw > 0 ? capRaw : 0;

  // [第14条 S1] 当日线是否已定稿：末根日线是今天（中国自然日）+ 今天是交易日 + 北京时间已过 15:05。
  // 时区固定 Asia/Shanghai（lib/localDate.js），不依赖宿主机时区——UTC 机器上同样正确。
  // 判不出（history 空/日期异常/缺字段）一律 false —— 退化为盘中保守，不赌「已收盘」。
  // 口径说明：sameDayJudgment.marketClosed() 用 >=15 判「是否收盘」；这里用 15:05 判「日线是否定稿」，
  // 多留 5 分钟避开收盘集合竞价后数据源日线未定稿的抖动窗。两处语义不同，勿合并。
  // 另：intradayVolFactor 仍是宿主机钟点口径（「非今日或已收盘返回 1」），与本处不同源；
  //   本轮只加注释互指、不抽共用函数（抽函数要动既有折算路径，超出本条范围，登记为后续观察项）。
  const lastBar = (Array.isArray(viHistory) && viHistory.length) ? viHistory[viHistory.length - 1] : null;
  const bj = bjParts() || {};
  const todayStr = localDate();
  const bjAfterClose = (Number(bj.hour) > 15) || (Number(bj.hour) === 15 && Number(bj.minute) >= 5);

  // 统一资金量能结论：与前端 capitalCharts.calculateScore / renderConclusion 完全同口径
  // 后端算一次，判断引擎因子与个股分析页共用，保证跨页面一致。
  const conclusion = computeCapitalConclusion({
    volumeIndicators,
    moneyFlow: { summary: flowSummary, source: flowSource },
    marginTrading: margin,
    floatMarketCapYi,
    positionLabel: posLabel, // 20261101c：位置感知量价配合
    // [第13条 S1.1] 闸门与强度分的前置入参：缺失一律传 null（不得传 undefined），
    // 闸门显式判 null（L0 第 3 条），否则 undefined <= -2 恒 false → 闸门静默失效。
    changePct: (quote && typeof quote.changePct === 'number') ? quote.changePct : null,
    ratio20: (volumeEngine && volumeEngine.volumeState && typeof volumeEngine.volumeState.ratio20 === 'number')
      ? volumeEngine.volumeState.ratio20 : null,
    // [第13条 S1.3] 强度分分母：近 5 日累计成交额（元），缺 amount 时退回 quote.amount × 5。
    history: viHistory,
    dayFinal: !!(lastBar && lastBar.date === todayStr && isTradingDay(todayStr) && bjAfterClose),
    quoteAmount: (quote && typeof quote.amount === 'number') ? quote.amount
      : ((quote && typeof quote.amountYi === 'number' && quote.amountYi > 0) ? quote.amountYi * 1e8 : null),
    // [第63条 S2] 加权计分三块入参：四维定性（资金行为/筹码）、关键价位、主力来源真值标记。
    // 三者都可能整块缺失（引擎失败/接口无该股），下游一律判空按"对应项缺数据"处理，不抛错。
    dimensions: (volumeEngine && volumeEngine.dimensions) || null,
    position: (volumeEngine && volumeEngine.position) || null,
    mainNetMeta,
  });

  return {
    symbol,
    name,
    moneyFlow: {
      daily: flowData.slice(-60),
      summary: flowSummary,
      source: flowSource,
      // [第45条 S2] 累计窗口末端＝最近已定稿交易日；今日未定稿行只作 intraday 附注。
      // 前端/复盘一律读这两个字段，禁止各自 new Date() 造日期。
      asOf: flowAsOf,
      intraday: flowIntraday ? {
        date: flowIntraday.date,
        netAmount: (typeof flowIntraday.netAmount === 'number' && Number.isFinite(flowIntraday.netAmount))
          ? Math.round(flowIntraday.netAmount / 1e8 * 100) / 100 : null,
        mainNet: (typeof flowIntraday.mainNet === 'number' && Number.isFinite(flowIntraday.mainNet))
          ? Math.round(flowIntraday.mainNet / 1e8 * 100) / 100 : null,
        // 今日未定稿：文案由前端按此标注「盘中，不计入累计」
        finalized: false,
      } : null,
      anchorBasis: flowAnchor.basis,
      truthNetInflow, // [第22条] 东财 fflow 源已封锁，恒为 null；字段保留供日后源恢复回填。第23条不动本字段。
      // [D4 返工 → 第22条 → 第23条] 本状态描述的是 truthNetInflow 这一个字段（日度真值），
      // 它仍是 null；但主力累计已可由 external 回补源实算，故状态多出第三态 'external-backfill'，
      // 前端不得因本字段而继续显示「主力待回补」。
      truthNetInflowStatus: truthNetInflow == null
        ? (mainNetAvailable ? 'external-backfill' : 'pending-backfill')
        : 'filled',
      truthNetInflowNote,
      // [第22条] 口径与账本元信息（前端据此标注来源与已积累天数，避免「缺」被读成「有」）
      caliber: 'sina-r0r1r2r3',
      actualDays: flowSummary && typeof flowSummary.actualDays === 'number' ? flowSummary.actualDays : 0,
      // [第 23 条] 主力可用性按库内实算，不再硬编码 false
      mainNetAvailable,
      mainNetMeta,
    },
    marginTrading: margin,
    volumeIndicators,
    conclusion,
    floatMarketCapYi,
    // 20261017e：量能分析引擎结构化结果（spec：位置判定/量价三问/背离/五大生死位/
    // 位置×量能组合/连续序列/打分/流动性衰减/信号分类/四维度描述；
    // barsSource 标注日K实际通道（eastmoney/tencent），降级时附数据不足说明）。
    // 纯新增字段：既有消费方（moneyFlow/marginTrading/volumeIndicators/conclusion/rules）零改动；
    // 新增渲染方见前端 renderVolumeEngine（个股页资金量能 tab 内「量能分析」卡）。
    // 20261017i：剔除内部字段 bars（仅供本模块复用，不下发前端）。
    volumeEngine: stripEngineBars(volumeEngine),
    // [第29条 返工 R6] 服务端内部传递：覆写定稿后的同一份日K bars（_reconcileTodayBar 已 Object.assign 原地覆写）。
    // 仅供 stockReview.getCapitalData 局部消费（investigation 复用，消除两链各取一次日K）；
    // getCapitalData 取出后立即 delete，不进 context / prompt / API 响应 / 落盘。
    volumeEngineBars: (volumeEngine && Array.isArray(volumeEngine.bars)) ? volumeEngine.bars : null,
    // 三规则铺开：时效体检 + 资金净额的变化与边际分析
    // flowSource==='estimated' 时为「基于K线量价估算」，非实际资金流披露值，
    // 按规则二须在来源中如实标注，不得冒充真实数据。
    rules: decorateCapitalRules(flowData, flowSource, viHistory),
    // [S3] 通道披露：本次换手率序列实际使用的通道与回退链（纯新增字段，不改变任何数值字段）
    dataChannel: capitalFlowChannel,
  };
}

/**
 * 资金模块三规则装饰器：时效（日频）+ 主力净额的变化与边际
 */
function decorateCapitalRules(flowData, flowSource, history) {
  const core = require('./ruleCore');
  // [第22条 20261205d] 来源标签改新浪口径。原「东方财富资金流向」与「K线量价估算」两态均已退役：
  // 前者源被东财路径级封锁，后者按用户三约束之二停用（不编造）。
  const srcLabel = flowSource === 'sina-ledger'
    ? '新浪资金流四档(逐日账本)'
    : '新浪资金流四档(仅当日，历史未积累)';
  const series = (flowData || [])
    .filter(d => d && d.date)
    .map(d => ({
      date: d.date,
      // 第22条起序列口径由「东财主力净流入 f62」改为「新浪全单净额 netamount」：
      // 四档中的超大单+大单不再相加冒充主力（10 只实测不可接受，中位偏差 2.54 亿）。
      // 原始单位元，仅此展示层折算亿元，不改原始字段。
      value: (typeof d.netAmount === 'number' && Number.isFinite(d.netAmount)) ? d.netAmount / 1e8 : NaN,
    }))
    .filter(d => Number.isFinite(d.value))
    .slice(-30);
  const lastDate = series.length
    ? series[series.length - 1].date
    : ((history && history.length) ? history[history.length - 1].date : null);
  return core.decorateRules({
    dataTime: lastDate,
    source: srcLabel,
    kind: 'daily',
    series,
    name: '全单净额(亿元)',
    // 资金净流入可为负（净流出），必须放开负值过滤，否则负值被丢弃导致变化率算错
    allowNegative: true,
  });
}

/**
 * 统一资金量能结论（后端单一数据源）
 * 评分/标签口径与前端 capitalCharts.calculateScore、renderConclusion 完全一致：
 *   量能(交易量,±) + 短期/中期资金流向(±) + 量能指标(OBV/VR ±) + 融资融券(±) + 换手率(相对月均,±)
 * 输出 signal(-1..1，供判断引擎因子)、score(0-100，供评分卡)、label(综合判断文本)、
 * bullScore/bearScore(多空打分)、reasons(评分追溯)、grade(等级)。
 */

/**
 * 按"主力净额占流通市值比"给分（解决"同样金额对大小市值股影响不同"的问题）
 * @param {number} ratioPct 主力净额占流通市值百分比（正=净流入，负=净流出）
 * @param {number} maxUp 该周期满分（5日=15，20日=10）
 * @returns {number} 已含方向符号的得分
 */
function flowScoreByRatio(ratioPct, maxUp) {
  const mag = Math.abs(ratioPct);
  let base;
  if (mag > 0.5) base = maxUp;
  else if (mag > 0.2) base = Math.round(maxUp * 0.66);
  else if (mag > 0) base = Math.round(maxUp * 0.33);
  else base = 0;
  return ratioPct >= 0 ? base : -base;
}

// 20261101c：位置感知量价配合方向（[-1,1]，单一真值源）
// 与 lib/volumeEngine.js 量价框架相互印证，修正「量价配合不区分位置」矛盾：
//   · 高位放量上涨 = 主力派发/诱多（风险，转空）
//   · 中位区间：不设方向覆盖，回退基础量价方向（20261106a 旧「上涨途中缩量上涨转多」随旧体系退役）
//   · 低位放量上涨 = 资金真实进场（强化看多）
// 无位置或位置未匹配时回退基础量价方向（与旧 VP_MAP/20、sameDayJudgment vpSigMap 逐值对齐，非位置场景分值不变）。
const VP_POS_BASE = {
  '放量上涨': 0.6, '量价齐升': 0.45, '大涨平量': 0, '温和上涨': 0.2, '缩量上涨': -0.25, '地量上涨': -0.15,
  '巨量下跌': -0.6, '放量下跌': -0.45, '显著下跌': -0.4, '缩量下跌': -0.2, '地量下跌': -0.25,
  '温和回调': -0.2, '缩量回调': 0.15, '地量回调': -0.05, '量价平衡': 0,
  // 20261106o：震荡档（与 135 格走势档「震荡=观察」同源）——五档量能 × 震荡一律中性 0
  '巨量震荡': 0, '放量震荡': 0, '平量震荡': 0, '缩量震荡': 0, '地量震荡': 0,
};
const VP_POS_OVERRIDE = {
  '高位区间': { '放量上涨': -0.6, '量价齐升': -0.5, '缩量上涨': -0.4 },
  '低位区间': { '放量上涨': 0.7, '量价齐升': 0.6 },
};
function vpPositionSignal(signal, positionLabel) {
  if (positionLabel && VP_POS_OVERRIDE[positionLabel] && VP_POS_OVERRIDE[positionLabel][signal] != null) {
    return VP_POS_OVERRIDE[positionLabel][signal];
  }
  return VP_POS_BASE[signal] != null ? VP_POS_BASE[signal] : 0;
}

function computeCapitalConclusion(data, opts) {
  const vi = (data && data.volumeIndicators) || {};
  const mf = (data && data.moneyFlow) || {};
  const margin = (data && data.marginTrading) || {};
  const positionLabel = (data && data.positionLabel) || null; // 20261101c：位置感知量价配合
  const summary = mf.summary && mf.summary.summary ? mf.summary.summary : {};
  // [第45条 S2] 累计窗口末端（已定稿交易日）：reasons 与 factPack 一律标「截至」，不再各自造日期。
  const flowAsOf = (mf.summary && mf.summary.asOf) || null;
  const asOfTxt = flowAsOf ? `（截至 ${flowAsOf}）` : '';
  const vp = vi.volumePrice || null;
  const ind = vi.indicators || {};
  // [第14条 S1] 当日线定稿标记：只认显式 true，缺省/异常一律按未定稿保守处理。
  const dayFinal = data.dayFinal === true;
  // [第13条 S1.1] 方向闸门入参：缺失/非数一律收敛为 null，闸门据此走 L0 第 3 条。
  const changePct = (typeof data.changePct === 'number' && isFinite(data.changePct)) ? data.changePct : null;
  const ratio20 = (typeof data.ratio20 === 'number' && isFinite(data.ratio20)) ? data.ratio20 : null;
  const history = Array.isArray(data.history) ? data.history : null;
  const quoteAmount = (typeof data.quoteAmount === 'number' && isFinite(data.quoteAmount) && data.quoteAmount > 0)
    ? data.quoteAmount : null;
  // [第13条 S1.6] 多空计分依据独立字段（reasons 保持资金热度口径，原样不动）。
  const scoreBreakdown = [];

  // ---- 评分（0-100，50 为中性起点） ----
  let score = 50;   // 资金热度：只反映「交易量多少」（热度维度）
  let dirScore = 50; // 方向评分：供判断引擎「资金量能」因子，只反映多空方向
  const reasons = [];

  // 量能（交易量）水平（实际区间 +13 ~ -10，方向无关：只衡量成交量多少，放量=热度高、缩量=热度低，
  // 不再因股价上涨/下跌而加减分，修正「资金热度」被股价方向主导的问题）
  // 20261016b 注释校正（审计 CA5）：旧注释写「±15」，与下方 HEAT_MAP 实际取值（显著放量 +13 / 地量 -10）不符。
  // 注意：本项与下方「短期资金流向（:686）」的 ±15 不是同一项，后者确为 ±15，勿混淆。
  if (vp) {
    const HEAT_MAP = {
      '显著放量': 13, '温和放量': 8, '量能平稳': 0, '缩量': -6, '地量': -10,
    };
    const heat = vp.heatLevel || '量能平稳';
    const d = HEAT_MAP[heat] != null ? HEAT_MAP[heat] : 0;
    score += d;
    reasons.push(d ? `量能（交易量）：${heat}，${d > 0 ? '+' : ''}${d}` : `量能（交易量）：${heat}，0`);
    // 方向首项：量价关系的方向性权重（放量上涨偏多、放量下跌偏空），仅计入 dirScore（signal），
    // 不计入热度 score，从而让「热度」与「方向」彻底解耦。
    // 20261101c：改引位置感知单一真值源 vpPositionSignal（[-1,1]，×20 回退到 ±12 档位区间），
    // 与 volumeEngine 量价框架相互印证——仅「高位区间」放量类上涨做方向修正（转空），中位回退基础量价方向；
    // 非位置场景数值与旧 VP_MAP 逐值对齐（如 放量上涨 0.6×20=12），零回归。
    const vpsBase = vpPositionSignal(vp.signal, null);
    const vps = vpPositionSignal(vp.signal, positionLabel);
    dirScore += Math.round(vps * 20);
    if (positionLabel && vps !== vpsBase) {
      reasons.push(`量价配合（位置感知@${positionLabel}）：${vp.signal} 方向由${vpsBase >= 0 ? '偏多' : '偏空'}修正为${vps >= 0 ? '偏多' : '偏空'}`);
    }
  }

  // 流通市值（亿元）：用于把"主力净额"归一化为占市值比，避免大小市值股同金额同分
  const fmc = (typeof data.floatMarketCapYi === 'number' && data.floatMarketCapYi > 0) ? data.floatMarketCapYi : 0;

  // 短期资金流向（±15，按占流通市值比分级：金额越大、市值越小影响越大）
  const s5 = summary['5d'];
  if (s5 && typeof s5.mainNet === 'number') {
    const amt = Math.abs(s5.mainNet);
    const ratio = fmc > 0 ? (s5.mainNet / fmc) * 100 : null;
    let sc5;
    if (ratio === null) {
      sc5 = s5.mainNet > 0 ? 15 : -15;
      reasons.push((s5.mainNet > 0 ? `近5日主力净流入${amt.toFixed(2)}亿，+15` : `近5日主力净流出${amt.toFixed(2)}亿，-15`) + asOfTxt);
    } else {
      sc5 = flowScoreByRatio(ratio, 15);
      reasons.push(`近5日主力${s5.mainNet > 0 ? '净流入' : '净流出'}${amt.toFixed(2)}亿(占流通市值${ratio.toFixed(2)}%)${sc5 > 0 ? '，+' : '，'}${sc5}` + asOfTxt);
    }
    score += sc5;
    dirScore += sc5;
  }

  // 中期资金流向（±10，同上归一化）
  const s20 = summary['20d'];
  if (s20 && typeof s20.mainNet === 'number') {
    const amt = Math.abs(s20.mainNet);
    const ratio = fmc > 0 ? (s20.mainNet / fmc) * 100 : null;
    let sc20;
    if (ratio === null) {
      sc20 = s20.mainNet > 0 ? 10 : -10;
      reasons.push((s20.mainNet > 0 ? `近20日主力净流入${amt.toFixed(2)}亿，+10` : `近20日主力净流出${amt.toFixed(2)}亿，-10`) + asOfTxt);
    } else {
      sc20 = flowScoreByRatio(ratio, 10);
      reasons.push(`近20日主力${s20.mainNet > 0 ? '净流入' : '净流出'}${amt.toFixed(2)}亿(占流通市值${ratio.toFixed(2)}%)${sc20 > 0 ? '，+' : '，'}${sc20}` + asOfTxt);
    }
    score += sc20;
    dirScore += sc20;
  }

  // 量能指标（±10）
  if (ind.obvTrend === '上升趋势') { score += 6; dirScore += 6; reasons.push('OBV 上升趋势，+6'); }
  else if (ind.obvTrend === '下降趋势') { score -= 6; dirScore -= 6; reasons.push('OBV 下降趋势，-6'); }
  if (ind.vrSignal && ind.vrSignal.includes('多')) { score += 4; dirScore += 4; reasons.push(`VR 信号${ind.vrSignal}，+4`); }
  else if (ind.vrSignal && ind.vrSignal.includes('空')) { score -= 4; dirScore -= 4; reasons.push(`VR 信号${ind.vrSignal}，-4`); }

  // 融资融券（变化按"占流通市值比"归一化分级，与主力净额同口径；存量杠杆按余额占比评级，已天然归一化）
  if (margin.hasData && margin.latest) {
    const l = margin.latest;
    // 融资余额变化：增加=看多正面，按占流通市值比分级（金额越大、市值越小影响越大）
    if (typeof l.rzChange === 'number') {
      const rzYi = l.rzChange / 1e8; // 元→亿
      const rzChgPct = fmc > 0 ? (rzYi / fmc) * 100 : null;
      let rzSc;
      if (rzChgPct === null) {
        rzSc = l.rzChange > 0 ? 6 : -6;
        reasons.push(l.rzChange > 0 ? `融资余额增加${Math.abs(rzYi).toFixed(2)}亿，+6` : `融资余额减少${Math.abs(rzYi).toFixed(2)}亿，-6`);
      } else {
        rzSc = flowScoreByRatio(rzChgPct, 6);
        reasons.push(`融资余额${l.rzChange > 0 ? '增加' : '减少'}${Math.abs(rzYi).toFixed(2)}亿(占流通市值${rzChgPct.toFixed(2)}%)${rzSc > 0 ? '，+' : '，'}${rzSc}`);
      }
      score += rzSc;
      dirScore += rzSc;
    }
    // 融券余额变化：增加=做空力量增强=负面，按占流通市值比分级（方向与融资相反）
    if (typeof l.rqChange === 'number') {
      const rqYi = l.rqChange / 1e8; // 元→亿
      const rqChgPct = fmc > 0 ? (rqYi / fmc) * 100 : null;
      let rqSc;
      if (rqChgPct === null) {
        rqSc = l.rqChange > 0 ? -6 : 6;
        reasons.push(l.rqChange > 0 ? `融券余额增加${Math.abs(rqYi).toFixed(2)}亿，-6` : `融券余额减少${Math.abs(rqYi).toFixed(2)}亿，+6`);
      } else {
        rqSc = -flowScoreByRatio(rqChgPct, 6); // 融券增加→扣
        reasons.push(`融券余额${l.rqChange > 0 ? '增加' : '减少'}${Math.abs(rqYi).toFixed(2)}亿(占流通市值${rqChgPct.toFixed(2)}%)${rqSc > 0 ? '，+' : '，'}${rqSc}`);
      }
      score += rqSc;
      dirScore += rqSc;
    }
    // 融资余额占流通市值比（存量杠杆，已归一化）
    let rzRatioSc = 0;
    if (l.rzRatio > 5) { rzRatioSc = 4; reasons.push(`融资余额占流通市值${l.rzRatio.toFixed(2)}%，杠杆活跃，+4`); }
    else if (l.rzRatio > 2) { rzRatioSc = 2; reasons.push(`融资余额占流通市值${l.rzRatio.toFixed(2)}%，+2`); }
    score += rzRatioSc;
    dirScore += rzRatioSc;
  }

  // 换手率加成（±5，相对月均换手率：以个股自身近一个月的活跃度为基准，替代绝对阈值）
  if (ind.turnover) {
    const t = parseFloat(ind.turnover);
    const ratio = (typeof ind.turnoverRatio === 'number' && ind.turnoverRatio > 0) ? ind.turnoverRatio : null;
    if (ratio !== null) {
      const avgStr = (ind.turnoverAvg > 0) ? `月均${ind.turnoverAvg.toFixed(2)}%的${ratio.toFixed(1)}倍` : `月均参考缺失`;
      if (ratio >= 2.0) { score += 5; reasons.push(`换手率${t.toFixed(2)}%（${avgStr}）异常活跃，+5`); }
      else if (ratio >= 1.5) { score += 3; reasons.push(`换手率${t.toFixed(2)}%（${avgStr}）高度活跃，+3`); }
      else if (ratio < 0.5) { score -= 3; reasons.push(`换手率${t.toFixed(2)}%（${avgStr}）低迷，-3`); }
    } else {
      // 无月均参考（换手率序列缺失）时退回宽松绝对阈值
      if (t > 10) { score += 5; reasons.push(`换手率${t.toFixed(2)}% 极高，+5`); }
      else if (t > 5) { score += 3; reasons.push(`换手率${t.toFixed(2)}% 较高，+3`); }
      else if (t < 1) { score -= 3; reasons.push(`换手率${t.toFixed(2)}% 较低，-3`); }
    }
  }

  score = Math.max(0, Math.min(100, score));

  // ---- 多空打分（用于综合判断标签，与 renderConclusion 同口径） ----
  // [第13条 S1.6] 每项同时写入 scoreBreakdown（多空分专用）；reasons 是资金热度口径，保持原样不动。
  let bullScore = 0, bearScore = 0;
  if (vp) {
    const s = vp.signal;
    let vpScore = 0;
    // 20261106a：位置感知多空打分，仅保留三分区的高位区间特例（放量类上涨判派发/偏空）；
    // 旧体系的方向加分分支随旧体系退役，其余沿用基础量价分类。
    if (positionLabel === '高位区间' && ['放量上涨', '量价齐升', '缩量上涨'].includes(s)) {
      vpScore = -2;
    } else {
      if (['放量上涨', '量价齐升', '量价温和偏多'].includes(s)) vpScore = 2;
      else if (['缩量下跌'].includes(s)) vpScore = 1;
      else if (s === '缩量回调') {
        // [第13条 S1.2] 补漏分支：与「缩量下跌」同构——实质回落不换多头分，真滞跌 +1。
        if (changePct === null) vpScore = 0;
        else if (changePct <= GATE_THRESHOLDS.shrinkDownPct) vpScore = 0;
        else if (changePct < 0) vpScore = 1;
      }
      else if (['上涨缩量', '量价温和偏弱'].includes(s)) vpScore = -1;
      else if (['巨量下跌', '放量下跌'].includes(s)) vpScore = -2; // 20261019e：huge 改名「巨量下跌」后仍覆盖；同时修复历史遗漏——旧 amp 档「量价齐跌」不在列（下跌放量不得空头分），现 amp 改判「放量下跌」后已覆盖
    }
    if (vpScore > 0) bullScore += vpScore;
    else if (vpScore < 0) bearScore += -vpScore;
    scoreBreakdown.push({ key: 'volumePrice', raw: s, score: vpScore });
  }
  // [第13条 S1.3] 净额改强度分：|近5日主力净额| ÷ 近5日累计成交额（分子分母同一时间窗，单位均为亿元）。
  // 分母必须用「近 5 日累计成交额」，不得用「5 日日均成交额」（差 5 倍，直接决定 0 分还是 1 分）。
  // [第63条 S2] 供加权聚合层复用同一分母，禁止在别处重算第二份
  let amt5dYiForDigest = null;
  if (s5 && typeof s5.mainNet === 'number') {
    let amt5dYi = null; // 近5日累计成交额（亿元）
    let amtNote = null;
    if (history && history.length >= 5) {
      const last5 = history.slice(-5);
      const allAmountOk = last5.every(b => b && typeof b.amount === 'number' && isFinite(b.amount) && b.amount > 0);
      if (allAmountOk) amt5dYi = last5.reduce((sum, b) => sum + b.amount, 0) / 1e8;
    }
    if (amt5dYi === null && quoteAmount !== null) {
      amt5dYi = (quoteAmount * 5) / 1e8;
      amtNote = '近5日累计成交额以当日成交额×5估算';
    }
    amt5dYiForDigest = amt5dYi;
    let net5Score = 0;
    let netRatio5d = null;
    let netNote = null;
    if (mf.source === 'unavailable') {
      netNote = '资金流数据不可用，不计强度分';
    } else if (amt5dYi === null || !(amt5dYi > 0)) {
      netNote = '近5日累计成交额缺失，不计强度分';
    } else {
      netRatio5d = (Math.abs(s5.mainNet) / amt5dYi) * 100;
      // 1e-9 仅作浮点等号保护（0.30% / 1.00% 边界取紧侧），不改变三档阈值。
      if (netRatio5d >= 1 - 1e-9) net5Score = s5.mainNet > 0 ? 2 : -2;
      else if (netRatio5d >= 0.3 - 1e-9) net5Score = s5.mainNet > 0 ? 1 : -1;
      else netNote = amtNote ? ('噪声级，不计分；' + amtNote) : '噪声级，不计分';
      if (netNote === null && amtNote) netNote = amtNote;
    }
    if (net5Score > 0) bullScore += net5Score;
    else if (net5Score < 0) bearScore += -net5Score;
    scoreBreakdown.push({
      key: 'net5d',
      raw: netRatio5d === null ? '—' : netRatio5d.toFixed(3) + '%',
      score: net5Score,
      capped: false,
      note: netNote || undefined,
    });
  }
  // [第13条 S1.4] 中期三项合计绝对值封顶 2，保留顺序 OBV → VR → 融资，被截断项记 capped:true。
  const midItems = [];
  if (ind.obvTrend === '上升趋势') midItems.push({ key: 'obv', score: 1 });
  else if (ind.obvTrend === '下降趋势') midItems.push({ key: 'obv', score: -1 });
  if (ind.vrSignal && ind.vrSignal.includes('多')) midItems.push({ key: 'vr', score: 1 });
  else if (ind.vrSignal && ind.vrSignal.includes('空')) midItems.push({ key: 'vr', score: -1 });
  if (margin.latest && typeof margin.latest.rzChange === 'number') {
    if (margin.latest.rzChange > 0) midItems.push({ key: 'margin', score: 1 });
    else if (margin.latest.rzChange < 0) midItems.push({ key: 'margin', score: -1 });
  }
  let midUsed = 0;
  for (const it of midItems) {
    let applied = it.score;
    const room = 2 - midUsed;
    const capped = Math.abs(applied) > room;
    if (capped) applied = applied > 0 ? room : -room;
    midUsed += Math.abs(applied);
    if (applied > 0) bullScore += applied;
    else if (applied < 0) bearScore += -applied;
    scoreBreakdown.push({ key: it.key, score: applied, capped });
  }

  const diff = bullScore - bearScore;
  // 方向信号（供判断引擎「资金量能」因子）：由方向评分 dirScore 归一化，仅反映多空方向。
  // 与「资金热度 score」解耦——score 只反映交易量多少（热度），signal 只反映多空方向，
  // 避免「放量下跌 / 巨量下跌」这类高成交却下跌的个股因成交量放大而被误判为偏多。
  const signal = Math.max(-1, Math.min(1, (dirScore - 50) / 50));
  // [第63条 S2] 判定切换：档位不再由等权 diff 三档给出，改由加权聚合层 netRate 落档。
  // bullScore/bearScore/diff 保留原值（热度与审计口径不动，旧字段继续输出）。
  // 入参一律判空：dimensions / position 可能整块缺失，缺失即对应项整项剔除，不抛错。
  const _lastBarForDigest = (history && history.length) ? history[history.length - 1] : null;
  const _priceForDigest = (_lastBarForDigest && typeof _lastBarForDigest.close === 'number')
    ? _lastBarForDigest.close : null;
  const _dims = (data && data.dimensions) || {};
  const _pos = (data && data.position) || {};
  const digest = buildDigest({
    changePct,
    ratio20,
    dayFinal,
    mainNetMeta: (data && data.mainNetMeta) || null,
    vpSignal: vp ? vp.signal : null,
    positionLabel,
    net5dMainNet: (s5 && typeof s5.mainNet === 'number') ? s5.mainNet : null,
    amt5dYi: amt5dYiForDigest,
    net20dMainNet: (s20 && typeof s20.mainNet === 'number') ? s20.mainNet : null,
    floatMarketCapYi: fmc,
    obvTrend: ind.obvTrend || null,
    vrSignal: ind.vrSignal || null,
    mfiSignal: ind.mfiSignal || null,
    mfiValue: (typeof ind.mfi === 'number') ? ind.mfi : null,
    rzChange: (margin.latest && typeof margin.latest.rzChange === 'number') ? margin.latest.rzChange : null,
    rqChange: (margin.latest && typeof margin.latest.rqChange === 'number') ? margin.latest.rqChange : null,
    chipTone: _dims.chipTransferTone || null,
    chipText: _dims.chipTransfer || null,
    behaviorTone: _dims.capitalBehaviorTone || null,
    behaviorText: _dims.capitalBehavior || null,
    supportPrice: (_pos.support && typeof _pos.support.price === 'number') ? _pos.support.price : null,
    resistancePrice: (_pos.resistance && typeof _pos.resistance.price === 'number') ? _pos.resistance.price : null,
    price: _priceForDigest,
  });
  const scoreRank = digest.scoreRank;
  // 加权净率落档后的初值（0=偏空，4=偏多支撑上涨）
  let rank = scoreRank;
  // [第13条 S1.5] 闸门落点：diff 之后、选 label 之前；L0 三条硬约束 + L1 保守档，只降不升。
  // opts.__skipGateForFixture 仅供 S3 #2「闸门关/开」反证脚本使用，生产链路不得传（L0 不可被配置绕过）。
  const gateOff = !!(opts && opts.__skipGateForFixture === true);
  // [第13条 重开第2轮·S1] 闸门说明：只在既有分支 push 文案，cap 赋值与选档逻辑一行不改。
  const gateNotes = [];
  let cap; let rankBefore; // rankBefore 供出口判「最终结论是否低于计分原始档」；早退路径保持 undefined
  let label;
  let finalRank = null; // [第63条 S2] 最终档：三段账第三段由它反查，与 label 严格同源
  if (!gateOff && (changePct === null || ratio20 === null)) {
    // L0 第 3 条：当日行情或量能缺失 → 方向不明，不得输出任何看多结论。
    gateNotes.push('当日行情/量能缺失，结论降为「方向不明」');
    label = '资金面方向不明（当日行情/量能缺失）';
    finalRank = null;
  } else if (gateOff) {
    label = CONCLUSION_LABELS[rank];
    finalRank = rank;
  } else {
    cap = 4;
    // L0 第 1 条：chg < 0 → 禁止「量能支撑上涨」（同时覆盖「平量下跌」盲区）。
    if (changePct < 0) {
      cap = Math.min(cap, 3);
      gateNotes.push(`当日跌 ${changePct.toFixed(2)}%，禁用「量能支撑上涨」`);
    }
    // L0 第 2 条：chg < 0 且 ratio20 < 1.0 → 禁止任何含「偏多」的 label（与 L0-1 对齐，0.00% 不再算「未涨」）。
    if (changePct < 0 && ratio20 < GATE_THRESHOLDS.noBullRatio) {
      cap = Math.min(cap, 1);
      gateNotes.push(`当日未涨、量能 ${ratio20.toFixed(2)} 倍 < 1.0，禁用任何「偏多」`);
    }
    // L1 保守档：实质回落。
    // [第63条 S0] 删原「下跌缩量」死代码：其条件（chg ≤ -1% 且 ratio20 < 0.8）完全被上方
    // L0 第 2 条（chg < 0 且 ratio20 < 1.0 → cap 1）覆盖，两处 cap 同为 1，永不产生行为差异。
    if (changePct <= GATE_THRESHOLDS.reactDownPct) {
      cap = Math.min(cap, 0);
      gateNotes.push(`当日跌 ${changePct.toFixed(2)}% ≤ -2.0%，按保守档降至「偏空，注意风险」`);
    }
    // [第14条 S3] 当日线未定稿（盘中或非交易日）时，零涨不是「平盘」而是「还没走完的零涨」：
    // 沿用 L0-2 旧语义压到 cap ≤ 1，收盘后才交给 ③ 判平盘。档位真降才说明（与 S4 同哲学：
    // rank ≤1 时 cap≤1 不改变档位，不得挂「未定稿」说明——P2 缺陷不得换分支重演）。
    const s3Before = Math.min(rank, cap);
    if (!dayFinal && changePct === 0 && ratio20 !== null && ratio20 < GATE_THRESHOLDS.noBullRatio) {
      cap = Math.min(cap, 1);
      if (Math.min(rank, cap) < s3Before) {
        gateNotes.push('当日行情未定稿（盘中或非交易日），零涨不计平盘，暂按「未涨」保守处理（收盘后再判平盘）');
      }
    }

    // [第14条 S4] cap 数值照常收（gateApplied 语义不变），但只有「最终档位真降」才解释。
    // 赋值说明：cappedBySource 无论是否降档都写入 cap——该赋值对 label（min(rank,cap) 已含）
    // 与 gateApplied（cap < rankBefore 只在此处降档时变 true）均无行为影响（07 §4.2 采「注释写明」方案）。
    const s4Before = Math.min(rank, cap);
    // [第63条 S0] 修第 7 条生产永真：原判据 `mf.source !== 'api'` 中 'api' 在生产链路永不出现
    // （flowSource 只有 'sina-ledger' / 'unavailable'，见 analyzeCapitalFlow 的赋值），
    // 导致 cap 恒 ≤2、「中性偏多」「偏多，量能支撑上涨」两档在生产上不可达。
    // 改判「主力数据是否为东财自动取数的确认真值」（mainNetMeta.autoFetched）。
    const _mainNetConfirmed = !!(data.mainNetMeta && data.mainNetMeta.autoFetched === true);
    const cappedBySource = _mainNetConfirmed ? cap : Math.min(cap, 2);
    const s4After = Math.min(rank, cappedBySource);
    cap = cappedBySource;
    if (s4After < s4Before) {
      gateNotes.push('资金流来源非确认真值，结论最高只给到「中性，方向不明」');
    }
    // [第13条 c 轨 ③] 恰好平盘（0.00%）且缩量 → 不选方向。只降不升：rank ≤2 时不动，防抬档。
    // [第14条 S2] 另加定稿门：盘中/非交易日不判平盘，交给 S3 保守处理。
    rankBefore = rank;
    const isZeroDay = changePct === 0 && ratio20 !== null && ratio20 < GATE_THRESHOLDS.noBullRatio;
    if (isZeroDay && dayFinal === true && rank > 2) {
      rank = 2;
      gateNotes.push(`当日平盘（0.00%）且量能 ${ratio20.toFixed(2)} 倍 < 1.0，不选方向`);
    }
    // [第63条 S2] 最终档与 label 同源：三段账第三段由 finalRank 反查，禁止前端二次推导
    finalRank = Math.min(rank, cap);
    label = CONCLUSION_LABELS[finalRank];
  }

  let grade;
  if (score >= 80) grade = '非常活跃';
  else if (score >= 65) grade = '活跃';
  else if (score >= 45) grade = '中性';
  else if (score >= 30) grade = '低迷';
  else grade = '极度低迷';

  // [第22条 20261205d] 来源披露改三态（账本 / 仅当日 / 不可用）。
  // 沿用第13条「单点派生自 mf.source，禁止兜底默认值」原则：缺省就照实说缺省，不许冒充真实。
  const flowSourceLabel = mf.source === 'sina-ledger'
    ? '资金流为新浪四档（超大/大/中/小）+ 本地逐日账本；口径含全部委托，非东财主力 f62'
    : (mf.source === 'unavailable'
      ? '资金流数据不可用（东财主力源已被封锁，新浪当日亦未取到），本期不参与评分'
      : '资金流来源未标注');

  // [第3期 3-1] FactPack：确定性事实打包输出（只加字段，判定逻辑零改动）
  let factPack = null;
  try {
    const fp = require('./ai/factPack');
    // [第45条 S2] 资金类事实的 asOf 必须等于窗口锚点（asOf），不许用「今天」——
    // 否则事实包写着 12-10、窗口实为 12-09，两个日期在同一份输出里打架。
    // 行情类事实（流通市值/涨跌幅/量价）仍是当日行情，保持今日日期，二者语义不同不强行统一。
    const today = new Date().toISOString().slice(0, 10);
    const flowFactAsOf = flowAsOf || today;
    const entries = [];
    // [第22条 20261205d] 主力 f62 已无源，指纹改「全单净额」；主力项保留但如实为 null（缺就说缺）
    if (s5 && typeof s5.netAmount === 'number') entries.push(fp.pack('全单净额5日', s5.netAmount.toFixed(2), { unit: '亿', source: mf.source || 'unknown', asOf: flowFactAsOf }));
    if (s20 && typeof s20.netAmount === 'number') entries.push(fp.pack('全单净额20日', s20.netAmount.toFixed(2), { unit: '亿', source: mf.source || 'unknown', asOf: flowFactAsOf }));
    if (s5 && typeof s5.mainNet !== 'number') entries.push(fp.pack('主力净流入5日', null, { unit: '亿', source: 'eastmoney-fflow', asOf: flowFactAsOf }));
    if (s20 && typeof s20.mainNet !== 'number') entries.push(fp.pack('主力净流入20日', null, { unit: '亿', source: 'eastmoney-fflow', asOf: flowFactAsOf }));
    // 流通市值
    entries.push(fp.pack('流通市值', fmc > 0 ? fmc.toFixed(1) : null, { unit: '亿', source: '流通市值接口', asOf: today }));
    // 股价涨跌
    if (changePct !== null) entries.push(fp.pack('当日涨跌幅', changePct.toFixed(2), { unit: '%', source: '行情接口', asOf: today }));
    // 量价配合
    if (vp) entries.push(fp.pack('量价信号', vp.signal || null, { source: '量价引擎', asOf: today }));
    factPack = fp.buildPack(entries);
    // [第45条 S2] 顶层 asOf：验收 A4 断言「factPack asOf 与 summary asOf 一致」的唯一锚点。
    if (flowAsOf) factPack.asOf = flowAsOf;
  } catch (_) { void _; /* factPack 构建失败不影响业务 */ }

  return {
    signal, score, label, bullScore, bearScore, reasons, grade, scoreBreakdown,
    // [第63条 S2] 加权聚合层与三段账落点（只新增字段，既有字段语义不动）
    digest,
    scoreRank,
    finalRank,
    rankDropped: (finalRank === null || typeof scoreRank !== 'number') ? null : (scoreRank - finalRank),
    veto: digest.veto,
    threeStage: (finalRank === null) ? null : buildThreeStage({ digest, finalRank }),
    gateApplied: (typeof cap === 'number' && cap < rankBefore) || (rank < rankBefore),
    gateNote: gateNotes.length ? gateNotes.join('；') : null,
    flowSourceLabel,
    factPack, // [第3期 3-1] 事实包输出（仅新增字段）
  };
}

/**
 * 汇总资金流向
 */

// ============================================================
// [第45条 S2 20261210b] 窗口锚点＝最近已定稿交易日
// ------------------------------------------------------------
// 背景（07-最终方案 v1 §一 S2 + §四 更正 1）：`capital_flow_daily` 里当日已有一行 source='sina'
// 的盘中行（main_net=null），getDaysMerged 会把它并进序列 → 末行＝今日 → sumOf(mainNet)
// 因「缺一天即 null」把整期判死 → 盘中 5d/20d 恒 `--`。所以必须先把「未定稿日」从累计窗口裁掉。
//
// 口径（用户已批准变更，替代第 23 条「连续覆盖到最新交易日」的旧承诺）：
//   窗口末端 ＝ 最近已定稿交易日（asOf）；今日未定稿行只作 intraday 附注展示，不参与累计。
// 定稿时刻与 lib/emMainnetFetch.js 的 S1 守卫同口径（Asia/Shanghai 15:40，容差 20 秒）——
// 两处必须同步改，否则「守卫放行的行」与「窗口认的行」会错位一天。
const FINALIZE_HOUR = 15;
const FINALIZE_MINUTE = 40;
const FINALIZE_TOLERANCE_SEC = 20;

/** 北京时区「当日第几秒」（Asia/Shanghai 无夏令时，固定 UTC+8） */
function bjSecondsOfDay(now) {
  const t = (now instanceof Date) ? now.getTime() : new Date(now == null ? Date.now() : now).getTime();
  if (!Number.isFinite(t)) return null;
  const dayMs = ((t + 8 * 3600 * 1000) % 86400000 + 86400000) % 86400000;
  return Math.floor(dayMs / 1000);
}

/** 该日期是否已定稿：历史日恒真；当日须过 15:40 容差线；未来日一律未定稿 */
function isFinalizedAt(dateStr, now) {
  const d = String(dateStr || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const today = localDate(now);
  if (!today) return false;
  if (d < today) return true;
  if (d > today) return false;
  const secs = bjSecondsOfDay(now);
  if (secs === null) return false;
  return secs >= FINALIZE_HOUR * 3600 + FINALIZE_MINUTE * 60 - FINALIZE_TOLERANCE_SEC;
}

/**
 * 纯函数：把账本序列切成「已定稿累计窗口」+「今日未定稿附注行」。
 * @returns {{asOf:string|null, finalized:Array, intraday:object|null, basis:string}}
 */
function resolveFlowAnchor(flowData, now) {
  const at = (now == null) ? new Date() : new Date(now);
  const rows = (Array.isArray(flowData) ? flowData : []).filter(d => d && typeof d.date === 'string');
  if (!rows.length) return { asOf: null, finalized: [], intraday: null, basis: 'empty' };

  // 主判据：最后一个「已定稿且主力非空」的交易日
  let asOf = null;
  let basis = 'main';
  for (const r of rows) {
    const hasMain = typeof r.mainNet === 'number' && Number.isFinite(r.mainNet);
    if (hasMain && isFinalizedAt(r.date, at)) asOf = r.date;
  }
  if (!asOf) {
    // 退路：一条已定稿主力行都没有（首次上线/新股）→ 锚点取最后一个已定稿日；
    // 主力仍由 sumOf「缺一天即 null」如实为空，绝不拿全单/四档顶替主力。
    basis = 'finalized-only';
    for (const r of rows) if (isFinalizedAt(r.date, at)) asOf = r.date;
  }
  const finalized = asOf ? rows.filter(r => r.date <= asOf) : [];
  const after = asOf ? rows.filter(r => r.date > asOf) : [];
  return { asOf, finalized, intraday: after.length ? after[after.length - 1] : null, basis };
}

function summarizeMoneyFlow(moneyFlow, opts = {}) {
  if (!moneyFlow || moneyFlow.length === 0) return null;

  const periods = [5, 10, 20, 60];
  const summary = {};

  // [G3 20261205d] 只接受带 date 的行；四档/全单净额若为 undefined/null/NaN 视为「该日无效」。
  // 原实现 `s + d.mainNet` 遇 undefined 直接产 NaN，而 `typeof NaN === 'number'` 为真，
  // 前端守卫会放行，渲染出「近5日主力净流入NaN亿」并按 `NaN > 0` 为假判净流出 −15。
  const valid = moneyFlow.filter(d => d && typeof d.date === 'string');
  // [第45条 S2] asOf：累计窗口末端（已定稿交易日）。调用方（analyzeCapitalFlow）截断后传入；
  // 直接调用（测试/r37_verify）时按「最后一条主力非空行」自算，保持旧行为可测。
  let asOf = opts.asOf;
  if (asOf === undefined) {
    asOf = null;
    for (const d of valid) {
      if (typeof d.mainNet === 'number' && Number.isFinite(d.mainNet)) asOf = d.date;
    }
  }
  const sumOf = (data, key) => {
    const nums = data.map(d => d[key]).filter(v => typeof v === 'number' && Number.isFinite(v));
    if (nums.length !== data.length) return null; // 有缺数日 → 本期不可用，绝不拿部分和冒充
    return nums.reduce((s, v) => s + v, 0);
  };
  const toYi = (v) => (v === null ? null : Math.round(v / 1e8 * 100) / 100);
  // [第25条 20261206c] 主力方向三值判据（07 §〇② 裁决）。
  // 关键：入参必须是**换算后的显示值**（亿元两位小数），不是原始元值——
  // 若按原始元值判，主力净额 30 万元这类小额交易日会「数值显示 0.00、方向写净流入」，自相矛盾。
  // ===0（含 −0）或非有限值 → null：0 亿既非流入也非流出，宁空勿编，前端显示 `--`。
  // 注意：本函数只判主力方向，绝不参与 direction（direction 语义仍是全单方向，不得顶替）。
  const mainDirOf = (v) => (
    (typeof v === 'number' && Number.isFinite(v) && v !== 0)
      ? (v > 0 ? '净流入' : '净流出')
      : null
  );

  for (const p of periods) {
    const data = valid.slice(-p);
    // [G1 20261205d] 满位校验：不足 p 个交易日不得输出「近 p 日」汇总。
    // 原实现只判 `data.length === 0`，账本只有 1 天也会算出一个「近 5 日」——把「缺」伪装成「有」。
    if (data.length < p) continue;

    const netAmount = sumOf(data, 'netAmount');
    const mainNet = sumOf(data, 'mainNet');
    // [v4 · ASK-23 裁定 1] 两个指标解耦：净额缺天不再丢掉整期。
    // 解耦前 `netAmount === null → continue` 会把已经完整的外部回补主力一起判死
    // （新浪四档 2026-12-05 才开攒，账本里只有 0-1 天；主力反而有 20 天完整数据）。
    // 解耦后：主力仍受 sumOf「缺一天即 null」约束，**永远不会是部分和**，只是不再被净额拖死。
    // 窗口满位（上方 G1 已过）就输出该期条目：两个指标各自可能为 null，但绝不填 0、不填部分和。
    const hasNet = netAmount !== null; // 净额口径是否可用（四档是否攒满）
    // [第25条 20261206c] 先换算成显示值再判方向，保证「数值 0.00 就不会有方向」自洽（见 mainDirOf 注释）
    const mainNetYi = toYi(mainNet);
    summary[`${p}d`] = {
      netAmount: hasNet ? toYi(netAmount) : null,
      superLargeNet: hasNet ? toYi(sumOf(data, 'superLargeNet')) : null,
      largeNet: hasNet ? toYi(sumOf(data, 'largeNet')) : null,
      mediumNet: hasNet ? toYi(sumOf(data, 'mediumNet')) : null,
      smallNet: hasNet ? toYi(sumOf(data, 'smallNet')) : null,
      // [第 23 条 20261206a] 主力净额：走同一个 sumOf，缺任一天即整期 null（绝不拿部分和冒充），
      // 满位校验沿用上方 G1。**不使用「超大+大」相加的回退路径**——那是被用户否决的近似口径。
      mainNet: mainNetYi,
      // [第25条 20261206c] 主力方向：由 mainNet 显示值自判（三值），与 mainNet 同源同窗。
      // 新增字段，**不顶替 direction**（direction 仍=全单方向，第 23 条 v4 档不破）。
      mainDirection: mainDirOf(mainNetYi),
      actualDays: data.length,
      // 净额缺天时方向无从判定，给 null 而不是编一个；前端据此显示 `--`
      direction: hasNet ? (netAmount > 0 ? '净流入' : '净流出') : null,
      // [v4] 供前端区分「净额没攒满」与「主力没回补」两种缺数据原因
      netAmountAvailable: hasNet,
      mainNetAvailable: mainNet !== null,
    };
  }

  // 最近 5 日逐日明细（不足 5 天就只给现有的，前端按 actualDays 标注）
  const recent5 = valid.slice(-5).map(d => {
    const has = typeof d.netAmount === 'number' && Number.isFinite(d.netAmount);
    const hasMain = typeof d.mainNet === 'number' && Number.isFinite(d.mainNet);
    const mainNetYi = hasMain ? Math.round(d.mainNet / 1e8 * 100) / 100 : null;
    return {
      date: d.date,
      netAmount: has ? Math.round(d.netAmount / 1e8 * 100) / 100 : null,
      // [第24条 20261206b] 5 日明细表主力列要用真实值。此前 recent5 不带 mainNet，
      // 前端取值恒 undefined，明细表只能写死「主力见上方周期行」——02 提案「后端零改动」在此不成立。
      mainNet: mainNetYi,
      // [第25条 20261206c] 主力方向：与 summary 同一三值判据、同一显示值基准。
      // 词汇统一用「净流入/净流出」（与 summary 一致）；direction 的「流入/流出/无数据」词汇一字不动
      // （改它要同步 capitalCharts.js 的着色判断，07 §三 已裁定留后续条）。
      mainDirection: mainDirOf(mainNetYi),
      direction: has ? (d.netAmount > 0 ? '流入' : '流出') : '无数据',
      intraday: false,
    };
  });

  // [第45条 S2] 今日未定稿行：只作附注（intraday:true），**不参与任何累计**。
  // 缺这段，用户库里明明有今日行、页面却不显示 → 会被读成「数据丢了」（07 §五 风险 6）。
  if (opts.intraday && typeof opts.intraday.date === 'string') {
    const d = opts.intraday;
    const has = typeof d.netAmount === 'number' && Number.isFinite(d.netAmount);
    const hasMain = typeof d.mainNet === 'number' && Number.isFinite(d.mainNet);
    const mainNetYi = hasMain ? Math.round(d.mainNet / 1e8 * 100) / 100 : null;
    recent5.push({
      date: d.date,
      netAmount: has ? Math.round(d.netAmount / 1e8 * 100) / 100 : null,
      mainNet: mainNetYi,
      mainDirection: mainDirOf(mainNetYi),
      direction: has ? (d.netAmount > 0 ? '流入' : '流出') : '无数据',
      intraday: true,
    });
  }

  return {
    summary,
    recent5,
    actualDays: valid.length,
    // [第45条 S2] 累计窗口末端＝最近已定稿交易日；前端「截至」文案一律取本字段，禁止各自 new Date()
    asOf: asOf || null,
    intradayDate: (opts.intraday && typeof opts.intraday.date === 'string') ? opts.intraday.date : null,
  };
}

// 20261017a：导出 computeVolumeIndicators 作为个股侧量能指标的纯计算入口
// （不触发任何外网抓取），供 priceAction / analysis 等模块直接引用，避免为取量能指标
// 而白白拉起资金流与融资融券请求。
// [第 23 条 20261206a] 追加导出 summarizeMoneyFlow：AC-2 要求「getDaysMerged + summarizeMoneyFlow
// 纯函数链」断言，不导出就只能走 analyzeCapitalFlow（会拉网络），无法复跑。
module.exports = { analyzeCapitalFlow, computeCapitalConclusion, computeVolumeIndicators, vpPositionSignal, fetchDailyMoneyFlow, summarizeMoneyFlow };
// [第45条 S2] 纯函数导出（零抓取）：供 fixture 测试与后续复用，避免为了测锚点去跑 analyzeCapitalFlow 拉网络。
module.exports.resolveFlowAnchor = resolveFlowAnchor;
module.exports.isFinalizedAt = isFinalizedAt;
module.exports.FINALIZE_TOLERANCE_SEC = FINALIZE_TOLERANCE_SEC;
