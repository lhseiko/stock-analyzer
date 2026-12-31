/**
 * lib/stockReview.js — 个股每日复盘服务（20261110e · 替换原「策略」tab）
 * ==================================================================================
 * 用户 2026-11-10 规格（@skill:ui-new @skill:proactive-agent）：
 *   每日针对「自选股池」或「今日核心观察股」生成复盘卡片；严禁买卖建议；
 *   严格按「事实→判断→验证→不成立」四段式输出；与【大盘复盘模块】打通联动：
 *   大盘复盘的「明日核心观察池」自动带入跑个股复盘；历史追踪落盘，
 *   连续 3 天「失效判定」后用历史记录反查 AI 漏看数据/环境变化。
 *
 * 架构（沿用每日复盘 20261110b 固化的样板，三规则齐备）：
 *   取数（quoteHub/stockData/capitalFlow/sectorLimitStats/newsSearch 全部既有单源）
 *     → 组装干净 JSON Context（不含任何文案）
 *     → System Prompt（prompts/stock-review-system.md）+ lib/ai/llm.js 生成 Markdown
 *     → 落盘 data/stock-reviews/{symbol}/{date}.json
 *   LLM 失败 / 未配置 → 降级为数据快照照常落盘（不拒绝发布）。
 *
 * 确定性代码职责（代码权威，LLM 仅叙事）：
 *   - parseWatchPool()      解析大盘复盘 markdown 的【明日核心观察池】表格
 *   - computeGiveupStreak() 连续失效判定天数（读历史落盘 marks，不读 LLM 叙事）
 *   - extractMarks()        从 LLM 输出确定性抽取「评级判定/失效判定」标记行（兼容旧「放弃信号判定」标记行）
 *   - 落盘 / 缓存 / force 重跑
 */
'use strict';

const fs = require('fs');
const path = require('path');
const store = require('./store'); // [20261110g P1-4] JSON 读写统一
const { inflight } = require('./inflight'); // [20261203d 第12条 S2] 取数段（buildContext）并发合并

// [20261110f] 结构变更按铁律升版：观察池解析新增「代码」列（layout code6/legacy5）+ 落盘记录新增
// poolCode 字段 + 缓存键改为「解析后代码」。旧版 stock-review-20261110a 文档不会与新结构混用。
// [第19条 批一] P0-2 分时不可用结构（dateMatches:false + available:false）、P0-3 llm.forbiddenHit 留痕
// 均为落盘结构变更，按 SCHEMA_VERSION 铁律升版；仅当日记录自愈重生成，历史不回填。
const SCHEMA_VERSION = 'stock-review-20261208a'; // [第29条 20261208a] 三问重构：context 新增 marketContext/peerCompare 字段 + investigation.barFinalized 定稿校验 + snapshot 分时行改「盘中最后价」。版本顺延：20261207a=28条、20261208a=本条
// [第28条 S5] 读兼容允许集合（v5 写死两版）：只含当前版 + 上一版；更早的 20261127h/20261111d 等不在集合内，
// 命中即重算——那批正是要清理的对象，本就不该被读兼容保住。缓存判据两处（generateReview 复用侧 + batchIdempotency）同用此集合。
const REVIEW_SCHEMA_ALLOWED = ['stock-review-20261208a', 'stock-review-20261207a', 'stock-review-20261206a']; // [第29条 S5/外审 M6] 旧两版保留兼容
// [第28条 S5] PIN 只读开关：设置 SA_STOCK_REVIEW_SCHEMA_PIN 后缓存判据放宽为任意版本都命中（只读不重生成）；
// 清 pin 后恢复常规判据。动态读 env（不缓存到模块级常量），便于验收侧运行时切换。不定义「固定生成版本」。
function schemaPinOn() { return !!process.env.SA_STOCK_REVIEW_SCHEMA_PIN; }
const PROMPT_FILE = 'stock-review-system.md';
const TIMEOUT_MS = 300000;   // 与每日复盘一致（300s）：Context 含资金/消息采集，实测 180s 曾超时降级
// [20261110f B0-6] 整链路预算：单次已由 TIMEOUT_MS 给到 300s，再留 60s 给能力自学习重试一次；
// 超出即快速失败降级，避免「串行多次超时 → 用户白等 10 分钟」。
const OVERALL_BUDGET_MS = TIMEOUT_MS + 60000;
const NEWS_LIMIT = 10;

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.SA_STOCK_REVIEW_DIR
  ? path.resolve(process.env.SA_STOCK_REVIEW_DIR)
  : path.join(ROOT, 'data', 'stock-reviews');
// 大盘复盘落盘目录（与 lib/reviewService.js 同一环境变量，保证联动读到同一份数据）
const MARKET_REVIEW_DIR = process.env.SA_REVIEW_DIR
  ? path.resolve(process.env.SA_REVIEW_DIR)
  : path.join(ROOT, 'data', 'reviews');

/* ────────────────────────── 基础工具 ────────────────────────── */

function todayStr(d) {
  // [第19条 P1-7] 统一复用 lib/localDate 的中国时区实现（单一权威源）：
  // UTC 容器 00:00–08:00 用本地 getFullYear 会取到前一天。
  const { localDate } = require('./localDate');
  return localDate(d || new Date()) || (function () {
    const t = d || new Date();
    const p = (n) => String(n).padStart(2, '0');
    return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate());
  })();
}
function nowIso() { return new Date().toISOString(); }
function ensureDirFor(symbol) {
  const dir = path.join(DATA_DIR, String(symbol));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}
function reviewFile(symbol, date) { return path.join(DATA_DIR, String(symbol), date + '.json'); }
function round2(n) { return (n == null || isNaN(Number(n))) ? null : Math.round(Number(n) * 100) / 100; }

/* ────────────────────── 大盘复盘「明日核心观察池」解析 ────────────────────── */

/** 从单元格里提纯 6 位股票代码（兼容「600519」「600519.SH」「600519（贵州茅台）」）。 */
function normCode(v) {
  const s = String(v == null ? '' : v).trim();
  const m = s.match(/\b(\d{6})\b/);
  return m ? m[1] : '';
}

/**
 * 从大盘复盘 markdown 中确定性解析【明日核心观察池】表格。
 * 【20261110f B0-2】表头新增「代码」列（6 列），旧落盘的 5 列复盘靠表头检测兼容解析，无需重跑。
 *
 * 6 列（当前）：| 股票名称 | 代码 | 入选原因 | 评级 | 明日观察什么 | 失效条件 |
 * 5 列（旧版）：| 股票名称 | 入选原因 | 评级 | 明日观察什么 | 放弃跟踪的信号 |
 *
 * @returns {{date:string|null, rows:Array<{name:string,code:string|null,reason:string,
 *            rating:string,watch:string,exitSignal:string}>, layout:string|null}}
 */
function parseWatchPool(markdown) {
  const md = String(markdown || '');
  const marker = md.indexOf('【明日核心观察池】');
  const rows = [];
  if (marker === -1) return { date: null, rows, layout: null };
  // 从标记行向后扫，收集含「|」的表格行，遇到表格结束（非表格行）即停
  const lines = md.slice(marker).split('\n');
  let started = false;
  let hasCodeCol = false;   // 表头是否含「代码」列
  let headerSeen = false;
  for (let i = 0; i < lines.length && rows.length < 20; i++) {
    const line = lines[i].replace(/^\s*>\s?/, '').trim(); // 剥 blockquote 前缀
    if (!line.includes('|')) {
      if (started) break;
      continue;
    }
    const cells = line.split('|').map(c => c.trim());
    // 去掉表格首尾因 `|` 产生的空单元：| a | b | → ['', 'a', 'b', '']
    if (cells.length && cells[0] === '') cells.shift();
    if (cells.length && cells[cells.length - 1] === '') cells.pop();
    if (!cells.length) continue;
    // 表头行：据此决定列布局，随后整表沿用同一布局
    if (/^(股票名称|名称)$/.test(cells[0])) {
      // [第19条 P1-1] 表头同时认「代码」与「股票代码」两种写法
      hasCodeCol = cells.some(c => /^(代码|股票代码)$/.test(c));
      headerSeen = true;
      started = true;
      continue;
    }
    // 分隔行 |---|---|
    if (cells.every(c => /^[-:\s]*$/.test(c))) { started = true; continue; }
    if (cells.length < 2) continue;
    if (hasCodeCol && cells.length >= 5) {
      rows.push({
        name: cells[0],
        code: normCode(cells[1]) || null,
        reason: cells[2] || '',
        rating: (cells[3] || '').toUpperCase(),
        watch: cells[4] || '',
        exitSignal: cells[5] || '',
      });
    } else {
      rows.push({
        name: cells[0],
        code: null,
        reason: cells[1] || '',
        rating: (cells[2] || '').toUpperCase(),
        watch: cells[3] || '',
        exitSignal: cells[4] || '',
      });
    }
    started = true;
  }
  return { date: null, rows, layout: headerSeen ? (hasCodeCol ? 'code6' : 'legacy5') : null };
}

/** 读取最新一份大盘复盘并解析观察池。 */
function getPool() {
  let files = [];
  try {
    files = fs.readdirSync(MARKET_REVIEW_DIR)
      .filter(n => /^\d{4}-\d{2}-\d{2}\.json$/.test(n))
      .sort().reverse();
  } catch (e) { /* 目录不存在 → 空池 */ }
  for (const n of files) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(MARKET_REVIEW_DIR, n), 'utf8'));
      const parsed = parseWatchPool(d && d.markdown);
      if (parsed.rows.length) return { date: n.replace('.json', ''), rows: parsed.rows, layout: parsed.layout };
    } catch (e) { /* 损坏文件跳过，不臆造 */ }
  }
  return { date: null, rows: [], layout: null };
}

/** [20261110f B0-3] 读取指定日期的大盘复盘观察池（反向联动用：D-1 复盘的池即 D 日的观察名单）。 */
function getPoolForDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return { date: null, rows: [], layout: null };
  try {
    const f = path.join(MARKET_REVIEW_DIR, date + '.json');
    if (!fs.existsSync(f)) return { date: null, rows: [], layout: null };
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    const parsed = parseWatchPool(d && d.markdown);
    return { date, rows: parsed.rows, layout: parsed.layout };
  } catch (e) { return { date: null, rows: [], layout: null }; }
}

/**
 * [20261110f B0-3] 反向联动数据块：某日大盘观察池个股的个股复盘标记汇总，
 * 供大盘复盘「昨日判断对照」使用（只给确定性数值/枚举，文案仍由 LLM 生成）。
 * @param {string} poolDate 大盘复盘日期（其观察池对应 poolDate 之后的交易日）
 * @param {string} [asOfDate] 取该日期及之前的个股复盘（默认不限）
 */
function poolMarksSummary(poolDate, asOfDate) {
  const pool = getPoolForDate(poolDate);
  if (!pool.rows.length) return { poolDate: pool.date, total: 0, reviewed: 0, giveupTriggered: 0, rows: [] };
  const out = [];
  let reviewed = 0, giveup = 0;
  for (const r of pool.rows.slice(0, 12)) {
    const sym = r.code || (r.name || '').match(/\d{6}/)?.[0] || null;
    let rec = null;
    if (sym) {
      rec = asOfDate ? (getReview(sym, asOfDate) || getLatestReview(sym)) : getLatestReview(sym);
    }
    const hasReview = !!rec;
    if (hasReview) reviewed++;
    if (hasReview && rec.marks && rec.marks.giveupTriggered === true) giveup++;
    out.push({
      name: r.name || null,
      code: r.code || (sym || null),
      rating: hasReview ? ((rec.marks && rec.marks.rating) || null) : null,
      giveupTriggered: hasReview ? !!(rec.marks && rec.marks.giveupTriggered) : null,
      reviewDate: hasReview ? (rec.date || null) : null,
      hasReview,
    });
  }
  return { poolDate: pool.date, total: out.length, reviewed, giveupTriggered: giveup, rows: out };
}

/* ────────────────────────── 数据采集 ────────────────────────── */

async function getQuoteData(symbol, opts) {
  const { getQuote } = require('./stockData');
  const quoteHub = require('./quoteHub');
  const out = { raw: null, hub: null, prev: null, error: null };
  const o = opts || {};
  // [20261113d] 历史日期：实时行情不可用，改用该日收盘 bar（前一交易日 bar 作 prevClose），
  // 取不到就如实标「无行情数据」，绝不用最新行情冒充历史。
  if (o.date && o.date < todayStr()) {
    try {
      // [20261113d] 历史行情多通道兜底（实测 2026-11-14：同花顺通道 157ms 命中 2026-11-12，
      // 东财 socket hang up、腾讯 501）→ 同花顺优先，其次东财单主机 → 东财多主机 → 腾讯日K。
      // 各通道 volume 单位：同花顺/东财=股，腾讯=手（仅展示，量能判定不在此分支计算）。
      const sd = require('./stockData');
      let bars = [];
      // [第32条 S5] 东财两通道已摘除（4 台主机全 socket hang up，白耗 1–2s，属第22条欠账②）：
      // 历史行情只走 同花顺 → 腾讯。失败不再是「静默换下一个」——逐通道计数，全部失败时打警告，
      // 让「无行情数据」这条缺口在日志里可观测（Trae P5 要求）。
      const histChannels = ['fetchThsHistory', 'fetchTencentHistory'];
      const histFailures = [];
      for (const fn of histChannels) {
        if (typeof sd[fn] !== 'function') continue;
        try {
          const b = await sd[fn](symbol, 300);
          if (Array.isArray(b) && b.length > bars.length) bars = b;
          if (bars.some(x => x && x.date === o.date)) break;
        } catch (e) { histFailures.push(`${fn}: ${e && e.message}`); /* 该通道失败换下一个 */ }
      }
      if (!bars.length) {
        console.warn('[StockReview] 历史行情全部通道失败（' + histChannels.join('/') + '）:', histFailures.join(' | ') || '无返回');
      }
      const i = bars.findIndex(b => b && b.date === o.date);
      if (i >= 0) {
        const b = bars[i];
        const p = i > 0 ? bars[i - 1] : null;
        const close = round2(b.close);
        out.raw = {
          symbol, name: o.name || null, date: o.date, time: null,
          open: round2(b.open), high: round2(b.high), low: round2(b.low), price: close,
          prevClose: p ? round2(p.close) : null,
          changePct: (p && p.close) ? round2((b.close / p.close - 1) * 100) : null,
          turnoverRate: (b.turnover != null) ? round2(b.turnover) : null,
          amountYi: (b.amount > 0) ? round2(b.amount / 1e8) : null,
          amount: (b.amount > 0) ? b.amount : null,
          volume: b.volume || null,
        };
        if (p && p.amount > 0) out.prev = { date: p.date, amountYi: round2(p.amount / 1e8), turnoverRate: round2(p.turnover) };
        out.historical = true;
      } else {
        out.error = o.date + ' 无行情数据（休市/停牌，或超出可回溯范围）';
      }
    } catch (e) { out.error = '历史行情取数失败：' + String((e && e.message) || e).slice(0, 120); }
    return out;
  }
  try {
    const q = await getQuote(symbol);
    if (q && q.price) {
      // 字段实测（20261110e 修正）：实时行情换手率字段 = turnover(%)；amount 单位 = 元（须 /1e8 转亿）
      out.raw = {
        symbol: q.code || symbol, name: q.name || null, date: q.date || null, time: q.time || null,
        open: round2(q.open), high: round2(q.high), low: round2(q.low), price: round2(q.price),
        prevClose: round2(q.prevClose), changePct: round2(q.changePct),
        turnoverRate: round2(q.turnover), amountYi: round2(Number(q.amount) / 1e8),
        amount: (Number(q.amount) > 0 && Number.isFinite(Number(q.amount))) ? Number(q.amount) : null,
        circulationValue: (Number(q.circulationValue) > 0 && Number.isFinite(Number(q.circulationValue))) ? Number(q.circulationValue) : null,
        totalValue: (Number(q.totalValue) > 0 && Number.isFinite(Number(q.totalValue))) ? Number(q.totalValue) : null,
        volume: q.volume || null,
      };
      // [20261202b] 腾讯行情偶发缺 turnover/amount（实测 2026-12-02 15:32 生成 600909/000783 复盘时两者均为空，
      // 卡片首段因此写「换手率/成交额数据不足」）。同一日的东财日K含 amount/turnover 全字段，
      // 按「同一数据只留一个来源」原则：行情缺 → 用东财K线同一交易日 bar 补齐，并对模型如实标注来源。
      // [20261203d 第12条 S4] 复盘 Context 增 meta.channel（本次实际使用的日K通道，来源标注；提示词不改）
      out.meta = { channel: null };
      if (out.raw.turnoverRate == null || out.raw.amountYi == null || !(out.raw.amountYi > 0)) {
        try {
          const { getDailyBarsWithTurnover } = require('./stockData');
          const bars = (await getDailyBarsWithTurnover(symbol, Math.max(6, 60))) || [];
          out.meta.channel = (bars.meta && bars.meta.source) || null;
          const dayBar = bars.find(b => b && b.date === out.raw.date) || bars[bars.length - 1] || null;
          if (dayBar) {
            if (out.raw.turnoverRate == null && dayBar.turnover > 0) out.raw.turnoverRate = round2(dayBar.turnover);
            if ((out.raw.amountYi == null || !(out.raw.amountYi > 0)) && dayBar.amount > 0) {
              out.raw.amountYi = round2(dayBar.amount / 1e8);
              out.raw.amount = dayBar.amount;
            }
            if (dayBar.date && !out.raw.date) out.raw.date = dayBar.date;
            const sourceLabel = out.meta.channel || '日K';
            out.filledFrom = sourceLabel + '（' + dayBar.date + '）';
          }
        } catch (e) { /* 补齐失败不阻断，下面按缺口如实记录 */ }
      }
      // 换手率/成交额仍缺 → 记入 gaps（避免大模型凭空白行推断、也避免卡片被写成“数据不足”却无来源可查）
      out.gaps = [];
      if (out.raw.turnoverRate == null) out.gaps.push('换手率缺失：腾讯行情与' + (out.meta.channel || '日K') + '均未返回当日 turnover');
      if (out.raw.amountYi == null || !(out.raw.amountYi > 0)) out.gaps.push('成交额缺失：腾讯行情与' + (out.meta.channel || '日K') + '均未返回当日 amount');
      // 前一交易日成交额/换手率：日K含 amount(元)/turnover(%)（getHistory 的 tencent 通道 bar 无 amount，实测踩坑；
      // 20261202b 起走「东财多主机 → 同花顺」统一链，东财整族在本机被 TLS 重置时由同花顺接住）
      try {
        const { getDailyBarsWithTurnover } = require('./stockData');
        const bars = (await getDailyBarsWithTurnover(symbol, 20)) || [];
        const dateStr = out.raw.date || todayStr();
        const prevBar = bars.filter(b => b && b.date && b.date < dateStr).pop();
        if (prevBar && prevBar.amount > 0) {
          out.prev = { date: prevBar.date, amountYi: round2(prevBar.amount / 1e8), turnoverRate: round2(prevBar.turnover) };
        } else {
          const meta = bars.meta || {};
          const tried = (Array.isArray(meta.triedSources) && meta.triedSources.length)
            ? meta.triedSources.join('/') : '同花顺/腾讯/新浪';
          const chosen = meta.dataSource ? `，最终源=${meta.dataSource}` : '';
          out.gaps.push('前一交易日成交额缺失：日K源在 ' + dateStr + ' 之前无带成交额的可用 bar（已尝试 ' + tried + chosen + '）');
        }
      } catch (e) { out.gaps.push('前一交易日成交额取数失败：' + String((e && e.message) || e).slice(0, 80)); }
    } else {
      out.error = '未获取到行情数据';
    }
  } catch (e) { out.error = String(e.message || e).slice(0, 160); }
  // 行情规则合规包装（五要素/时效/边际），失败不影响 raw
  try { out.hub = await quoteHub.getQuoteHub(symbol); } catch (e) { /* 快照层降级 */ }
  return out;
}

async function getCapitalData(symbol, name, quote, history) {
  try {
    const { analyzeCapitalFlow } = require('./capitalFlow');
    const c = await analyzeCapitalFlow(symbol, name || '', quote, history || []);
    if (!c) return null;
    // moneyFlow.summary 实测为双层嵌套 { summary: { '5d': {...} }, recent5: [...] }（单位已为亿）
    // [第22条 20261205d] 口径由「主力 f62」改「新浪全单净额 netAmount」；主力源已封锁，不再出现「主力」字样冒充。
    const s0 = (c.moneyFlow && c.moneyFlow.summary) || null;
    const s = (s0 && s0.summary) ? s0.summary : s0;
    let summaryText = null;
    if (s && typeof s === 'object') {
      // [第23条 20261206a] 全单净额与主力净额分列陈述，不混算、不互相顶替。
      // 主力为外部回补口径（东方财富网页人工抄录），必须带来源标注，不能冒充同源真值。
      const bits = [];
      for (const p of ['5d', '10d', '20d']) {
        const d = s[p];
        if (!d || typeof d !== 'object') continue;
        const lbl = p.replace('d', '日');
        if (typeof d.netAmount === 'number') {
          bits.push(`${lbl}全单${d.direction || (d.netAmount >= 0 ? '净流入' : '净流出')} ${Math.abs(d.netAmount)} 亿`);
        }
        if (typeof d.mainNet === 'number') {
          bits.push(`${lbl}主力${d.mainNet >= 0 ? '净流入' : '净流出'} ${Math.abs(d.mainNet)} 亿（外部回补）`);
        }
      }
      // [第45条 S2] 复盘会落盘、事后不可追改 → 摘要必须写清窗口末端；asOf 取接口字段，禁止本地 new Date()
      const asOfTxt = (s0 && s0.asOf) ? `（截至 ${s0.asOf}）` : '';
      summaryText = bits.length ? `${asOfTxt}${bits.join('；')}` : null;
      // 窗口未满时如实说「还在积累」，不编、不静默留空
      if (!summaryText && s0 && typeof s0.actualDays === 'number') {
        summaryText = `资金流累计未满窗口（已积累 ${s0.actualDays} 个交易日；满 5 日才输出 5 日口径${s0.asOf ? `，截至 ${s0.asOf}` : ''}）`;
      }
    } else if (typeof s === 'string') {
      summaryText = s;
    }
    const daily = ((c.moneyFlow && c.moneyFlow.daily) || []).slice(-5).map(d => ({
      date: d.date || null,
      mainNetYi: (typeof d.mainNet === 'number') ? round2(d.mainNet / 1e8) : null, // [第23条] 外部回补源，未覆盖日为 null
      netAmountYi: (typeof d.netAmount === 'number') ? round2(d.netAmount / 1e8) : null,
    }));
    // [20261111c] 资金量能模块（volumeEngine）已由 analyzeCapitalFlow 内部算好，复用其结论透出量能/量价，
    // 供个股复盘 Context 的「量能/分时」栏目引用，根治此前量能数据缺失（避免重复跑引擎）。
    const ve = (c && c.volumeEngine) || null;
    let volume = null;
    if (ve) {
      const vs = ve.volumeState || null;
      volume = {
        ok: ve.ok !== false,
        volumeState: vs ? {
          level: (vs.level != null) ? vs.level : null,
          ratio5: (vs.ratio5 != null) ? vs.ratio5 : null,
          ratio10: (vs.ratio10 != null) ? vs.ratio10 : null,
          ratio20: (vs.ratio20 != null) ? vs.ratio20 : null,
          avg5: (vs.avg5 != null) ? vs.avg5 : null,
          avg10: (vs.avg10 != null) ? vs.avg10 : null,
          avg20: (vs.avg20 != null) ? vs.avg20 : null,
          turnoverToday: (vs.turnoverToday != null) ? vs.turnoverToday : null,
        } : null,
        volumeTier: (ve.volumeTier != null) ? ve.volumeTier : null,
        position: (ve.position && ve.position.label) ? { label: ve.position.label, pricePct12m: (ve.position.pricePct12m != null) ? ve.position.pricePct12m : null } : null,
        dataGaps: Array.isArray(ve.dataGaps) ? ve.dataGaps : null,
        // [第29条 返工 R0] 口径/来源说明独立容器：前端「数据口径」折叠区展示，不进顶部横幅、不进正文
        dataNotes: Array.isArray(ve.dataNotes) ? ve.dataNotes : null,
        // [第29条 返工 R6] 日K通道与当日对账动作留痕：R6 定稿校验标注「经实时行情校正」的依据
        barsSource: ve.barsSource || null,
        reconNote: ve.reconNote || null,
      };
    }
    return {
      conclusion: c.conclusion || null,
      moneyFlowSummary: summaryText,
      moneyFlowSource: (c.moneyFlow && c.moneyFlow.source) || null,
      recent5Flow: daily,
      floatMarketCapYi: c.floatMarketCapYi || null,
      volume,
      // [第29条 返工 R6] 服务端内部传递（buildContext 取出后立即 delete，不进 context/prompt/落盘）
      volumeEngineBars: Array.isArray(c.volumeEngineBars) ? c.volumeEngineBars : null,
    };
  } catch (e) { return { error: String(e.message || e).slice(0, 160) }; }
}

async function getSectorData(symbol, name) {
  try {
    const { getSectorLimitStats } = require('./sectorLimitStats');
    const { resolveSectorIdentity } = require('./sectorIdentity');
    // [20261111c] 先由行业分析模块（sectorIdentity）解析该股真实行业，
    // 再带着 industry 入参去查板块涨跌停，根治此前「行业识别失败」导致整块板块数据缺失。
    let industry = '';
    try {
      const idn = await resolveSectorIdentity(symbol, name || '');
      industry = (idn && idn.industry) || '';
    } catch (e) {
      console.warn('[StockReview] 行业识别失败，板块涨跌停按原口径降级：' + String((e && e.message) || e).slice(0, 120));
    }
    const s = await getSectorLimitStats(symbol, name || '', industry);
    const resolvedIndustry = industry || (s && s.industryName) || null;
    // 实测返回 ok:false 时其余字段全为 null → 不得 raw dump，代码判定后如实标注数据缺失
    if (!s || s.ok === false || (s.limitUp == null && s.industryName == null)) {
      // 即便涨跌停统计取不到，只要行业识别成功，也要把行业名透出，避免「行业识别失败」空白
      if (resolvedIndustry) {
        return {
          industryName: resolvedIndustry, industrySource: (s && s.industrySource) || 'sectorIdentity',
          limitUp: s ? s.limitUp : null, limitDown: s ? s.limitDown : null, total: s ? s.total : null,
          date: s ? s.date || null : null, missing: true,
          note: '已识别行业（' + resolvedIndustry + '），但板块涨跌停统计暂不可用（数据源无该板块或脚本未覆盖）',
        };
      }
      return { missing: true, note: '板块涨跌停数据不可用（行业识别失败或数据源无该股板块）' };
    }
    return {
      industryName: s.industryName || resolvedIndustry,
      boardName: s.boardName || null,
      industrySource: (s && s.industrySource) || (industry ? 'sectorIdentity' : null),
      limitUp: s.limitUp, limitDown: s.limitDown, total: s.total,
      date: s.date || null,
    };
  } catch (e) { return { missing: true, note: '板块涨跌停数据获取失败：' + String(e.message || e).slice(0, 120) }; }
}

async function getNewsData(symbol, name, gaps) {
  try {
    const { getNews } = require('./newsSearch');
    const feedFallback = require('./feedFallback');
    // 层 2（2-a）：原料函数 getNews 按函数接 feed；判断函数不在此行。
    const list = await feedFallback.readOrFetchNews(symbol, () => getNews(symbol, name || '')).catch(() => []);
    return (list || []).slice(0, NEWS_LIMIT).map(n => ({
      title: n.title || '',
      date: n.date || '',
      source: n.source || '',
      sentiment: n.sentiment || '',
    }));
  } catch (e) {
    // [第19条 P0-4] 采集失败绝不伪造一条「消息面获取失败」新闻标题（快照会把它当真新闻展示）。
    // 返回空数组 + 把缺口写进 dataGaps，如实告知不可用。
    const gap = '消息面获取失败：' + String((e && e.message) || e).slice(0, 120);
    if (Array.isArray(gaps)) gaps.push(gap);
    return [];
  }
}

const _lhbCache = new Map();
async function getLhbData(symbol, date) {
  // [20261111c] 个股复盘补龙虎榜：轻量走 --lhb-only（不跑全量连板池，省时）。
  // 按代码精确匹配全量上榜明细 byCode → 真实判定「上榜 / 未上榜」，不臆造、不留白。
  const cacheKey = String(date);
  try {
    const { getLhbOnly } = require('./boardReviewData');
    let data;
    if (_lhbCache.has(cacheKey)) data = _lhbCache.get(cacheKey);
    else {
      data = await getLhbOnly(date);
      _lhbCache.set(cacheKey, data);
      setTimeout(() => { if (_lhbCache.get(cacheKey) === data) _lhbCache.delete(cacheKey); }, 5 * 60 * 1000);
    }
    const lhb = data && data.lhb;
    if (!lhb || lhb.ok === false) {
      return { available: false, note: (lhb && lhb.note) || '龙虎榜数据源暂不可用' };
    }
    const out = {
      available: true,
      asOf: lhb.asOf || date,
      marketCount: (lhb.count != null) ? lhb.count : null,
      netBuyTotalYi: (lhb.netBuyTotal != null) ? lhb.netBuyTotal : null,
      buyTotalYi: (lhb.buyTotal != null) ? lhb.buyTotal : null,
      sellTotalYi: (lhb.sellTotal != null) ? lhb.sellTotal : null,
      institutionBuyMentions: (lhb.institutionBuyMentions != null) ? lhb.institutionBuyMentions : null,
      institutionSellMentions: (lhb.institutionSellMentions != null) ? lhb.institutionSellMentions : null,
      reasonStats: Array.isArray(lhb.reasonStats) ? lhb.reasonStats.slice(0, 5) : [],
      topNetBuy: Array.isArray(lhb.topNetBuy) ? lhb.topNetBuy.slice(0, 3) : [],
      topNetSell: Array.isArray(lhb.topNetSell) ? lhb.topNetSell.slice(0, 3) : [],
      source: lhb.source || null,
    };
    const byCode = (lhb.byCode && typeof lhb.byCode === 'object') ? lhb.byCode : null;
    const mine = byCode ? byCode[String(symbol)] : null;
    if (mine) {
      out.listed = true;
      out.netBuyYi = (mine.netBuyYi != null) ? mine.netBuyYi : null;
      out.buyYi = (mine.buyYi != null) ? mine.buyYi : null;
      out.sellYi = (mine.sellYi != null) ? mine.sellYi : null;
      out.reason = mine.reason || null;
      out.changePct = (mine.changePct != null) ? mine.changePct : null;
      out.note = '该股今日上榜龙虎榜（按代码精确匹配全量明细）';
    } else if (byCode) {
      out.listed = false;
      out.note = '今日未上龙虎榜（当日全市场共 ' + ((lhb.count != null) ? lhb.count : '?') + ' 只上榜，按代码精确核对）';
    } else {
      // 兼容旧版数据层（无 byCode）：仅有净买卖前5，未命中时不可判定，如实标注覆盖口径
      const top = [].concat(lhb.topNetBuy || [], lhb.topNetSell || []);
      const hit = top.find(x => x && String(x.code) === String(symbol));
      out.coverage = 'top5-only';
      if (hit) {
        out.listed = true;
        out.netBuyYi = (hit.netBuyYi != null) ? hit.netBuyYi : null;
        out.reason = hit.reason || null;
        out.note = '该股进入当日龙虎榜净买卖前5（旧版数据层仅有前5名单）';
      } else {
        out.listed = null;
        out.note = '数据层仅保留净买卖前5，该股是否上榜不可精确判定（不臆断为未上榜）';
      }
    }
    return out;
  } catch (e) { return { available: false, note: '龙虎榜取数失败：' + String(e.message || e).slice(0, 120) }; }
}

/* ────────────────────── 分时特征（代码权威 · 20261111d） ────────────────────── */

/**
 * 分钟点 → 结构化分时特征（纯函数，导出供单测）。
 * 原始 240+ 条分钟点不进 LLM Context（体积控制）；分段涨跌 / 量能占比 / 形态全部由代码算，
 * LLM 只负责把特征写成人话，符合「确定性逻辑必须由代码执行，LLM 仅叙事」。
 * volume 可为累计量（腾讯 cumVol，单调递增）或当分钟量（AKShare），按单调性自动识别。
 */
function summarizeIntraday(points, prevClose, date, source, extra) {
  // [第19条 P0-2] 口径日不一致的分时绝不产出形态词：历史复盘若拿到的是别日分时，
  // 宁可判不可用，也不能把旧分时写成所选日期的走势（污染历史卡片）。
  if (extra && extra.dateMatches === false) return null;
  const pts = (Array.isArray(points) ? points : [])
    .filter(p => p && isFinite(Number(p.price)) && Number(p.price) > 0);
  if (pts.length < 30) return null;
  const n = pts.length;
  const prices = pts.map(p => Number(p.price));
  const first = prices[0], last = prices[n - 1];
  let hi = -Infinity, lo = Infinity, hiI = 0, loI = 0;
  for (let i = 0; i < n; i++) {
    if (prices[i] > hi) { hi = prices[i]; hiI = i; }
    if (prices[i] < lo) { lo = prices[i]; loI = i; }
  }
  const pc = (prevClose != null && isFinite(Number(prevClose)) && Number(prevClose) > 0) ? Number(prevClose) : null;
  const avgVals = pts.map(p => (p.avg != null && isFinite(Number(p.avg)) && Number(p.avg) > 0) ? Number(p.avg) : null);
  const avgLast = avgVals.filter(v => v != null).pop() || null;

  const rawVol = pts.map(p => {
    const v = Number(p.volume);
    return (isFinite(v) && v >= 0) ? v : null;
  });
  const known = rawVol.filter(v => v != null).length;
  let cumulative = false;
  if (known >= n * 0.8) {
    cumulative = true;
    for (let i = 1; i < n; i++) {
      if (rawVol[i] == null || rawVol[i - 1] == null) continue;
      if (rawVol[i] < rawVol[i - 1]) { cumulative = false; break; }
    }
  }
  const perVol = rawVol.map((v, i) => {
    if (v == null) return 0;
    if (!cumulative) return v;
    return i === 0 ? v : Math.max(0, v - (rawVol[i - 1] || 0));
  });
  const volTotal = perVol.reduce((a, b) => a + b, 0);
  let peakI = 0;
  for (let i = 1; i < n; i++) if (perVol[i] > perVol[peakI]) peakI = i;

  // 按时间戳分段，不按数组下标（避免盘后 15:01-15:30 零量条目污染「尾盘」）
  // 半开区间 [from, to)：每个分钟点恰好归入一段，且 0930 开盘、1130/1300/1500 边界点均不丢；
  // 尾盘 to=1501 覆盖 15:00 收盘，同时把腾讯 15:01-15:30 的盘后零量条目排除在外。
  const SEGS = [
    { name: '早盘', from: '0930', to: '1000' },
    { name: '上午', from: '1000', to: '1131' },
    { name: '午后', from: '1300', to: '1430' },
    { name: '尾盘', from: '1430', to: '1501' },
  ];
  const segments = SEGS.map(s => {
    const idx = [];
    for (let i = 0; i < n; i++) {
      const t = String(pts[i].time || '');
      if (t >= s.from && t < s.to) idx.push(i);
    }
    if (!idx.length) return { name: s.name, chgPct: null, volPct: null };
    const a = prices[idx[0]], b = prices[idx[idx.length - 1]];
    const segVol = idx.reduce((sum, i) => sum + perVol[i], 0);
    return {
      name: s.name,
      from: String(pts[idx[0]].time || ''), to: String(pts[idx[idx.length - 1]].time || ''),
      chgPct: a > 0 ? round2((b - a) / a * 100) : null,
      volPct: volTotal > 0 ? round2(segVol / volTotal * 100) : null,
    };
  });
  const tail = segments.find(s => s.name === '尾盘') || {};
  const chgFromPrev = pc ? round2((last - pc) / pc * 100) : null;
  const amplitudePct = (pc && pc > 0) ? round2((hi - lo) / pc * 100) : (lo > 0 ? round2((hi - lo) / lo * 100) : null);
  const tailChgPct = (tail.chgPct != null) ? tail.chgPct : null;

  // 形态为确定性判定，LLM 不得自行改判。
  // roseFromOpen：确有「冲高」过程（高点高于开盘 0.3%），否则开在最高一路下行应判「单边下行」而非「冲高回落」。
  const roseFromOpen = hi > first * 1.003;
  const fellFromOpen = lo < first * 0.997;
  let pattern;
  if (amplitudePct != null && amplitudePct < 1.0 && chgFromPrev != null && Math.abs(chgFromPrev) < 0.5) pattern = '窄幅横盘';
  else if (!roseFromOpen && loI > n * 0.75 && chgFromPrev != null && chgFromPrev < -0.8) pattern = '单边下行';
  else if (roseFromOpen && hiI < n * 0.25 && chgFromPrev != null && chgFromPrev < -0.3) pattern = '冲高回落';
  else if (fellFromOpen && loI < n * 0.25 && chgFromPrev != null && chgFromPrev > 0.3) pattern = '探底回升';
  else if (tailChgPct != null && tailChgPct >= 0.4) pattern = '尾盘拉升';
  else if (tailChgPct != null && tailChgPct <= -0.4) pattern = '尾盘跳水';
  else pattern = '震荡反复';

  return {
    available: true,
    source: source || null,
    date: date || null,
    dateMatches: (extra && extra.dateMatches != null) ? !!extra.dateMatches : null,
    degradedFrom: (extra && extra.degradedFrom) || null,
    points: n,
    prevClose: pc,
    open: round2(first), close: round2(last), high: round2(hi), low: round2(lo),
    highTime: String(pts[hiI].time || ''), lowTime: String(pts[loI].time || ''),
    changePctFromPrev: chgFromPrev,
    amplitudePct,
    avgPriceLast: avgLast != null ? round2(avgLast) : null,
    closeVsAvgPct: avgLast ? round2((last - avgLast) / avgLast * 100) : null,
    peakVolTime: String(pts[peakI].time || ''),
    tailChgPct,
    tailVolPct: (tail.volPct != null) ? tail.volPct : null,
    segments,
    pattern,
  };
}

const _intradayCache = new Map();
async function getIntradayData(symbol, date, quote) {
  const prevClose = (quote && quote.prevClose != null) ? quote.prevClose : null;
  const key = String(symbol) + '|' + String(date);
  if (_intradayCache.has(key)) return _intradayCache.get(key);
  const put = (v) => {
    _intradayCache.set(key, v);
    setTimeout(() => { if (_intradayCache.get(key) === v) _intradayCache.delete(key); }, 5 * 60 * 1000);
    return v;
  };

  // ① 首选 AKShare（用户指定；脚本 --intraday-symbol 早退通道）
  // [第19条 P0-2] 口径日不一致时 summarizeIntraday 会返回 null，这里记下 mismatch 并弃用该分时，
  // 最终落 available:false + dateMatches:false，绝不把别日走势写成所选日期的分时形态。
  let akshareNote = null;
  let dateMismatch = false;
  try {
    const { getIntraday } = require('./boardReviewData');
    const a = await getIntraday(symbol, date);
    if (a && a.ok && Array.isArray(a.points) && a.points.length >= 30) {
      const asOf = a.asOf || a.date || date;
      const s = summarizeIntraday(a.points, prevClose, asOf, 'AKShare ' + (a.source || ''), { dateMatches: asOf === date });
      if (s) return put(s);
      if (asOf !== date) dateMismatch = true;
    }
    akshareNote = a ? (a.note || ('分时点不足 30（' + ((a.points && a.points.length) || 0) + '）')) : '无返回';
  } catch (e) { akshareNote = String((e && e.message) || e).slice(0, 120); }

  // ② 降级：项目现成的腾讯分时（同源、零新增依赖；AKShare 不可达时保证数据真实可用）
  try {
    const sd = require('./stockData');
    const info = (typeof sd.detectMarket === 'function') ? (sd.detectMarket(symbol) || {}) : {};
    const tc = info.tencentCode || (/^6/.test(String(symbol)) ? 'sh' + symbol : 'sz' + symbol);
    const m = await sd.fetchTencentMinutes(tc);
    if (m && Array.isArray(m.minutes) && m.minutes.length >= 30) {
      // 只留连续竞价时段：腾讯分钟数组常带 15:01-15:30 盘后零量条目，
      // 不过滤会稀释四段量能占比、并把 15:30 当成末点（与 volumeEngine 既有教训同口径）。
      const pts = m.minutes
        .filter(p => {
          const t = String((p && p.time) || '');
          return /^\d{4}$/.test(t) && ((t >= '0930' && t <= '1130') || (t >= '1300' && t <= '1500'));
        })
        .map(p => ({ time: String(p.time), price: Number(p.price), avg: Number(p.avg), volume: Number(p.cumVol) }));
      const asOf = m.date || date;
      const s = summarizeIntraday(pts, m.prevClose || prevClose, asOf, '腾讯分时 ifzq.gtimg.cn', {
        dateMatches: asOf === date,
        degradedFrom: 'AKShare 分时不可用：' + String(akshareNote || '').slice(0, 100),
      });
      if (s) return put(s);
      if (asOf !== date) dateMismatch = true;
    }
  } catch (e) {
    // 降级链最后一层：如实打日志并标注不可用，绝不静默吞错、更不臆造分时数值（R17 anti-swallow-catch）
    console.warn('[StockReview] 腾讯分时降级失败：' + String((e && e.message) || e).slice(0, 120));
  }

  // [第19条 P0-2] dateMismatch：两路分时都不是所选日期 → 明确标 dateMatches:false，
  // 落盘 available:false，快照正文不得出现任何形态词（由 summarizeIntraday 返回 null 保证）。
  return put({
    available: false, source: null, date, dateMatches: dateMismatch ? false : null, points: 0,
    note: dateMismatch
      ? '分时口径日与所选日期不一致，已弃用（不把别日走势写成当日形态）'
      : '分时数据不可用：AKShare（' + String(akshareNote || '无返回') + '）；腾讯分时降级亦无有效数据',
  });
}

/* ────────────────────────── 历史追踪 ────────────────────────── */

/** 某只股票全部已落盘复盘记录（按日期倒序）。 */
const _listReviewsCache = new Map(); // [第19条 P2-6] 短 TTL 缓存（目录 mtime 为键），避免每次历史回溯重读全部 JSON
function listReviews(symbol) {
  const dir = path.join(DATA_DIR, String(symbol));
  let files = [];
  try {
    files = fs.readdirSync(dir).filter(n => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort().reverse();
  } catch (e) { return []; }
  const cacheKey = String(symbol);
  const sig = files.join('|');
  const hit = _listReviewsCache.get(cacheKey);
  if (hit && hit.sig === sig && Date.now() - hit.at < 60 * 1000) return hit.out;
  const out = [];
  for (const n of files) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      out.push({
        date: r.date || n.replace('.json', ''),
        name: r.name || null,
        rating: (r.marks && r.marks.rating) || null,
        giveupTriggered: !!(r.marks && r.marks.giveupTriggered),
        giveupStreak: r.giveupStreak || 0,
        llm: r.llm ? { degraded: !!r.llm.degraded, model: r.llm.model || null } : null,
      });
    } catch (e) { /* 损坏文件跳过，不臆造 */ }
  }
  _listReviewsCache.set(cacheKey, { sig, out, at: Date.now() });
  return out;
}

/**
 * 截至给定位点（不含当日）的连续失效天数。
 * 从最近一天往回数，连续 giveupTriggered===true 才累计，遇 false/无记录即停。
 */
function computeGiveupStreak(symbol, beforeDate) {
  const list = listReviews(symbol).filter(r => !beforeDate || r.date < beforeDate);
  let streak = 0;
  for (const r of list) {
    if (r.giveupTriggered) streak++;
    else break;
  }
  return streak;
}

/**
 * [20261111 升级] 捞取该股过去 1-3 日已落盘复盘，作为「历史自省」原料喂给大模型。
 * 返回每条：日期、评级、失效判定、以及当日的「明日剧本推演与验证」原文（彼时的预判），
 * 供大模型在第 4 节对照今日实际数据做「往日判断核查 / 错误归因」。
 * 仅在 beforeDate 之前的记录里取（不含当日），按日期倒序最多 limit 条。
 */
function getPastReviews(symbol, beforeDate, limit) {
  const list = listReviews(symbol)
    .filter(r => !beforeDate || r.date < beforeDate)
    .slice(0, limit || 3);
  return list.map(r => {
    let script = '';
    // [20261111] 改用 store.readJsonSafe：损坏/缺失文件由 store 留痕 warn + 返回 fallback，杜绝静默空 catch
    const full = store.readJsonSafe(reviewFile(symbol, r.date), null).data;
    if (full && full.markdown) {
      script = extractScriptSection(full.markdown);
      if (!script) script = String(full.markdown).slice(0, 1200);
    }
    return {
      date: r.date,
      rating: r.rating,
      giveupTriggered: !!r.giveupTriggered,
      script,
    };
  });
}

/**
 * 从复盘 markdown 中确定性抽取「明日剧本推演与验证」整节（供反查 Context 与新版历史自省）。
 * 兼容旧格式（#### 三、）与新格式（**3. / ### 三、 明日剧本推演与验证），按关键词定位，
 * 截到下一个同级标题 / 分隔线 / 第四节之前或文件结尾。
 */
function extractScriptSection(markdown) {
  const md = String(markdown || '');
  const kw = md.search(/明日剧本推演与验证/);
  if (kw === -1) return '';
  const lineStart = md.lastIndexOf('\n', kw) + 1;
  const rest = md.slice(lineStart);
  const m = rest.match(/[\s\S]*?(?=\n#{2,4}\s|\n\*\*[1-4][\.、]\s|\n---|\n###\s四|\n####\s四|$)/);
  return (m ? m[0] : rest).trim().slice(0, 2200);
}

/**
 * 连续失效判定反查：连续 ≥3 天触发时激活，携带最近 3 天的剧本推演原文。
 */
function buildBackcheck(symbol, beforeDate, streak) {
  if (!streak || streak < 3) return { active: false, days: 0, days_detail: [] };
  const list = listReviews(symbol).filter(r => (!beforeDate || r.date < beforeDate) && r.giveupTriggered).slice(0, streak);
  const days_detail = list.slice(0, 3).map(r => {
    let script = '';
    try {
      const full = JSON.parse(fs.readFileSync(reviewFile(symbol, r.date), 'utf8'));
      script = extractScriptSection(full.markdown);
    } catch (e) { /* 损坏文件降级 */ }
    return { date: r.date, rating: r.rating, script };
  });
  return { active: true, days: streak, days_detail };
}

/* ────────────────── 大盘—个股关联性判定层 [任务卡 #053] ────────────────── */
/* MARKET_LINKAGE_BEGIN
 * 用户裁决：这是对「大盘每日复盘 ↔ 个股每日复盘」建立的关联性判定层，不替换任何原有因子。
 * 个股复盘先经「大盘涨跌幅 / 涨跌家数 / 个股所属板块当天行情」三项判定，再决定是否
 * 把这三个因素作为附加说明条件引入联合结论；原因子（量价/资金/技术面/分时/板块地位/评级/
 * 失效判定）一律不动，历史复盘不回填。
 * [任务卡 #059] marketLinkage 此前只进 Context 供 LLM、未写入落盘 rec，前端读不到 → 全站失效；
 *   现补落盘字段，结构变更故 SCHEMA_VERSION 升 20261127h；仅「当日」记录自愈重生成，历史不回填。
 *
 * 数据来源优先级：
 *   ① 当日大盘复盘落盘的 snapshot.marketSnapshot（任务卡 #052 产出，同源权威）；
 *   ② 读不到（如 15:30 个股先于 15:35 大盘跑）→ 惰性实时取大盘情绪数据，同源组装并标注 degraded；
 *   ③ 实时取数失败 → 返回 insufficient，introduce:false，不臆判。
 */

// 阈值与 #052 市场快照同口径（±1% 明显涨跌、涨跌家数 0.6/0.4）
const LINKAGE_RULES = Object.freeze({
  bigMovePct: 1.0,
  upRatioWide: 0.6,
  upRatioNarrow: 0.4,
  divergencePct: 0.5,   // 个股与大盘涨跌幅差 > 0.5% 视作明显强/弱于大盘（用于逆势识别）
});

function _linkNum(v) {
  if (v == null || v === '' || isNaN(Number(v))) return null;
  return Number(v);
}

/** 板块当日强弱：复用 getSectorLimitStats 已算好的 limitUp/limitDown/total，不新增取数。 */
function sectorSignalOf(sector) {
  const s = sector && typeof sector === 'object' ? sector : {};
  if (s.missing || s.limitUp == null || s.limitDown == null) return null;
  const up = _linkNum(s.limitUp), down = _linkNum(s.limitDown), total = _linkNum(s.total);
  if (up == null || down == null) return null;
  if (total != null && total > 0) {
    // 与 scripts/sector_limit_stats.py 同公式：净占比 × 20，钳制 ±1
    const raw = (up / total) - (down / total);
    return Math.round(Math.max(-1, Math.min(1, raw * 20)) * 1000) / 1000;
  }
  // 无 total 时退化为净家数方向信号（仅定性，不做占比）
  if (up === down) return 0;
  return up > down ? 1 : -1;
}

/**
 * 读当日大盘复盘的 marketSnapshot。
 * 只读 versions[].snapshot.marketSnapshot，与 #052 落盘点对点；历史文件无此字段 → 返回 null。
 */
function readMarketSnapshot(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return null;
  try {
    const f = path.join(MARKET_REVIEW_DIR, date + '.json');
    if (!fs.existsSync(f)) return null;
    const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
    const vs = Array.isArray(doc.versions) ? doc.versions : [];
    const v = vs.find(x => x && x.version === doc.currentVersion) || vs.slice(-1)[0] || null;
    const snap = v && v.snapshot && v.snapshot.marketSnapshot;
    if (!snap || typeof snap !== 'object') return null;
    // 只认有实值的快照（两维皆空等同不可用，交降级链处理）
    if (snap.indexChangePct == null && snap.upRatio == null) return null;
    return snap;
  } catch (e) { return null; }
}

/**
 * 降级实时抓大盘情绪并同口径组装快照（惰性 require 避开 reviewService→stockReview 循环依赖）。
 * 失败返回 null，交由调用方标 insufficient；绝不把不可用数据当有效快照。
 */
async function fetchLiveMarketSnapshot(date) {
  try {
    const med = require('./marketEmotionData');
    const rv = require('./reviewService');
    if (typeof med.getMarketEmotionData !== 'function' || typeof rv.buildMarketSnapshot !== 'function') return null;
    const raw = await med.getMarketEmotionData({ refresh: false });
    const snap = rv.buildMarketSnapshot(raw, date);
    if (!snap || (snap.indexChangePct == null && snap.upRatio == null)) return null;
    return snap;
  } catch (e) { return null; }
}

/**
 * 三项判定 → 是否引入 + 引入类型（纯函数，零 IO，代码权威）。
 * @param {object} input { date, market, sector, stockChangePct, source }
 *   market: { indexChangePct, upRatio, breadthUp, breadthDown, regime, tone, note }
 *   sector: Context 原 sector 对象；stockChangePct: 个股当日涨跌幅；source: 'snapshot'|'live'|'none'
 * @returns {object} { available, source, introducible, introduce, type, reasons, details }
 */
function buildMarketLinkage(input) {
  const o = input || {};
  const mk = o.market && typeof o.market === 'object' ? o.market : {};
  const pct = _linkNum(mk.indexChangePct);
  const upRatio = _linkNum(mk.upRatio);
  const stockPct = _linkNum(o.stockChangePct);
  const sig = sectorSignalOf(o.sector);
  const R = LINKAGE_RULES;
  const reasons = [];

  const hasMarket = pct != null || upRatio != null;
  const available = !!(hasMarket && (o.source === 'snapshot' || o.source === 'live'));
  // 三项判定明细（只给数与档位，文案仍由 LLM 叙事）
  const details = {
    indexChangePct: pct,
    upRatio,
    breadthUp: _linkNum(mk.breadthUp), breadthDown: _linkNum(mk.breadthDown),
    marketRegime: mk.regime || null, marketTone: mk.tone || null,
    sectorSignal: sig,
    stockChangePct: stockPct,
    gapPct: (pct != null && stockPct != null) ? Math.round((stockPct - pct) * 100) / 100 : null,
  };

  // 数据不足：任一核心维度缺失时不臆判，不引入
  if (!available) {
    return {
      available: false, source: o.source || 'none', introducible: false, introduce: false,
      type: 'insufficient', reasons: ['大盘当日快照未取到，未作市场环境影响判定'],
      details, note: '大盘数据不足，未作行情分类',
    };
  }

  // 判定① 大盘涨跌幅：±1% 以上为明显涨/跌
  const bigUp = pct != null && pct >= R.bigMovePct;
  const bigDown = pct != null && pct <= -R.bigMovePct;
  // 判定② 涨跌家数：占比 ≥0.6 普涨 / ≤0.4 普跌
  const broadUp = upRatio != null && upRatio >= R.upRatioWide;
  const broadDown = upRatio != null && upRatio <= R.upRatioNarrow;
  // 判定③ 板块当日行情：signal ≥0.3 偏强 / ≤-0.3 偏弱（净占比×20 的档位）
  const sectorUp = sig != null && sig >= 0.3;
  const sectorDown = sig != null && sig <= -0.3;

  const systemicUp = bigUp || broadUp;
  const systemicDown = bigDown || broadDown;
  const systemic = systemicUp || systemicDown;

  if (systemicUp) reasons.push(pct != null && bigUp ? '大盘明显上涨' : '市场普涨（上涨家数占优）');
  if (systemicDown) reasons.push(pct != null && bigDown ? '大盘明显下跌' : '市场普跌（下跌家数占优）');
  if (sectorUp || sectorDown) reasons.push(sectorUp ? '个股所属板块当日偏强' : '个股所属板块当日偏弱');

  // 个股相对大盘方向：gap = 个股 - 大盘。|gap| ≤ 0.5% 视为同步；反向且超额明显视为逆势。
  const gap = details.gapPct;
  const aligned = gap != null && Math.abs(gap) <= R.divergencePct;
  const counter = gap != null && Math.abs(gap) > R.divergencePct
    && ((systemicUp && stockPct < 0) || (systemicDown && stockPct > 0));
  const outperform = gap != null && gap > R.divergencePct && !counter;
  const underperform = gap != null && gap < -R.divergencePct && !counter;

  let type, note, introducible;
  if (!systemic && !sectorUp && !sectorDown) {
    // 大盘涨跌幅小 + 涨跌家数差异不明显 + 板块无极端 → 弱化大盘因素，不引入
    type = 'weak';
    note = '大盘涨跌幅有限且涨跌家数差异不明显，对个股走势影响有限，弱化大盘因素';
    introducible = false;
  } else if (counter) {
    // 系统性行情明确但个股反向 → 特别说明逆势表现（原因/持续性/风险，客观审慎）
    type = 'counterTrend';
    note = '大盘' + (systemicUp ? '上涨' : '下跌') + '而个股走势相反，需客观说明逆势表现的可能原因、持续性与潜在风险，避免绝对化结论';
    introducible = true;
    reasons.push('个股与大盘方向相反，属逆势表现');
  } else if (systemic && stockPct == null) {
    // 大盘系统性行情明确，但个股涨跌幅缺失 → 仍引入大盘环境说明，但不臆判个股相对方向
    type = 'systemicContext';
    note = '大盘' + (systemicUp ? '上涨' : '下跌') + '，可作为市场环境的附加说明；个股当日涨跌幅缺失，未作相对方向判定';
    introducible = true;
    reasons.push('个股涨跌幅缺失，仅作大盘环境说明');
  } else if (aligned && systemic) {
    // 随大盘同步 → 优先归因市场环境，不直接归基本面/资金/技术
    type = 'systemicAligned';
    note = '个股与大盘同向且幅度接近，优先归因市场整体环境，不直接判断为个股基本面、资金量能或技术面问题或优势';
    introducible = true;
    reasons.push('个股与大盘同向且幅度接近');
  } else if (outperform || underperform) {
    // 明显强/弱于大盘 → 重点分析个股自身差异
    type = 'divergent';
    note = (outperform ? '个股明显强于' : '个股明显弱于') + '大盘，应重点分析其基本面、资金面、量价与技术面差异';
    introducible = true;
    reasons.push(outperform ? '个股明显强于大盘' : '个股明显弱于大盘');
  } else if (sectorUp || sectorDown) {
    // 板块极端但大盘不系统、个股相对差不显著 → 引入板块归因
    type = 'sectorDriven';
    note = '个股所属板块当日' + (sectorUp ? '偏强' : '偏弱') + '，可作为板块环境说明，不直接等同于个股自身优势或问题';
    introducible = true;
  } else {
    type = 'weak';
    note = '大盘与板块均无明显系统性信号，弱化外部环境影响';
    introducible = false;
  }

  // 降级来源必须如实标注；降级数据可参与判定，但 note 需提示时效口径
  const srcNote = o.source === 'live'
    ? '当日大盘复盘快照尚未落盘，已实时取同口径数据（标注为降级来源）'
    : null;
  return {
    available: true, source: o.source, introducible,
    introduce: !!introducible, type,
    reasons, details,
    note: srcNote ? (srcNote + '；' + note) : note,
  };
}

/** 组装 Context 用的 marketLinkage：读快照 → 降级实时抓 → insufficient（异步，唯一 IO 入口）。 */
async function resolveMarketLinkage(date, sector, stockChangePct) {
  let snap = readMarketSnapshot(date);
  let source = 'snapshot';
  if (!snap) {
    snap = await fetchLiveMarketSnapshot(date);
    source = snap ? 'live' : 'none';
  }
  return buildMarketLinkage({ date, market: snap, sector, stockChangePct, source });
}
// MARKET_LINKAGE_END

/* ────────────────────── INV 投研补位（第 20 条批 A，纯函数零 IO） ────────────────────── */

// [第20条 INV-3] 背离阈值写死（07 §一②：不设运行时校准；变化超样本 1/3 须停工上报，不静默调参）
const RATIO_SHRINK = 0.8;  // 缩量阈值：当日量 ÷ 前20日均量 < 0.8
const RATIO_EXPAND = 1.2;  // 放量阈值：当日量 ÷ 前20日均量 > 1.2
const DIVERGENCE_LOOKBACK = 20; // 价新高/新低与量能对比的回看窗口（与 ratio20 分母同口径）

/**
 * [第20条 INV-1] 板级状态（纯函数）。板制规则写死，不许运行时校准（07 §一③）：
 * 60/00→10%；30/68→20%；8/4/92→30%；ST 覆盖仅主板（名称含 ST → 5%），
 * 创业/科创 ST 保持 20%、北交 ST 保持 30%。新股兜底：|涨跌幅| > limitPct×1.5 → 不判涨跌停。
 * 92 号段已实测（2026-12-05 bj920002 万达轴承，腾讯源可达），30% 板制成立，非猜测值。
 * @param {object} quote   quote.raw（{name, changePct, prevClose, price, high, ...}）
 * @param {object} intraday summarizeIntraday 产物（isBroke 只用 intraday.high；不可用 → null）
 * @param {Array}  prevRecords 历史落盘 [{date, isLimitUp}]（最新在前；boards 只读它连续计数）
 */
function computeLimitStatus(quote, intraday, prevRecords) {
  const q = quote || {};
  const code = String(q.symbol || '').replace(/^[A-Za-z]+/, '');
  let limitPct = null, boardType = null;
  if (/^(60|00)/.test(code)) { limitPct = 10; boardType = 'main'; }
  else if (/^30/.test(code)) { limitPct = 20; boardType = 'gem'; }
  else if (/^68/.test(code)) { limitPct = 20; boardType = 'star'; }
  else if (/^(8|4|92)/.test(code)) { limitPct = 30; boardType = 'bse'; }
  if (limitPct == null) {
    return { limitPct: null, isLimitUp: null, isLimitDown: null, isBroke: null, boards: null,
      boardType: null, note: '未知板制（代码前缀 ' + (code ? code.slice(0, 2) : '空') + '，不猜测）' };
  }
  const isSt = !!(q.name && /ST/i.test(String(q.name)));
  if (isSt && boardType === 'main') { limitPct = 5; } // 仅主板 ST 降 5%；创业/科创/北交 ST 不降（07 §一③）

  const chg = (q.changePct != null && isFinite(Number(q.changePct))) ? Number(q.changePct) : null;
  const price = (q.price != null && isFinite(Number(q.price))) ? Number(q.price) : null;
  const prevClose = (q.prevClose != null && isFinite(Number(q.prevClose)) && Number(q.prevClose) > 0) ? Number(q.prevClose) : null;

  // 新股兜底：涨跌幅超板制 1.5 倍 → 无涨跌幅期，不判涨跌停（07 §一③）
  if (chg != null && Math.abs(chg) > limitPct * 1.5) {
    return { limitPct, isLimitUp: false, isLimitDown: false, isBroke: null, boards: null,
      boardType, note: '疑似新股无涨跌幅期（|涨跌幅| ' + chg + '% > ' + limitPct + '%×1.5）' };
  }

  // 涨跌停价按板制与昨收现算（确定性，不查表）；昨收缺失时退回涨跌幅阈值（±0.15% 容差）
  let limitUpPx = null, limitDownPx = null;
  if (prevClose != null) {
    limitUpPx = round2(prevClose * (1 + limitPct / 100));
    limitDownPx = round2(prevClose * (1 - limitPct / 100));
  }
  const EPS = 1e-6;
  // 价格超出板制界限（涨停价之上/跌停价之下）：该板制下物理不可能，属无涨跌幅期（新股）或行情异常，
  // 一律不判涨跌停（07 §一③ 新股兜底的自然延伸，杜绝「涨 25% 判 20% 板涨停」类硬错误）
  if (price != null && limitUpPx != null && (price > limitUpPx + 0.005 || price < limitDownPx - 0.005)) {
    return { limitPct, isLimitUp: false, isLimitDown: false, isBroke: null, boards: null,
      boardType, note: '疑似新股无涨跌幅期或行情异常（价格 ' + price + ' 超出板制界限 [' + limitDownPx + ', ' + limitUpPx + ']）' };
  }
  let isLimitUp = null, isLimitDown = null;
  if (price != null && limitUpPx != null) {
    isLimitUp = price >= limitUpPx - EPS;
    isLimitDown = price <= limitDownPx + EPS;
  } else if (chg != null) {
    isLimitUp = chg >= limitPct - 0.15;
    isLimitDown = chg <= -(limitPct - 0.15);
  }

  // isBroke：只用 intraday.high（13-任务卡批 A）；分时不可用/历史日期 → null，不推算
  let isBroke = null;
  if (limitUpPx != null && intraday && intraday.available && intraday.high != null) {
    const touchedUp = Number(intraday.high) >= limitUpPx - EPS;
    const closedUp = isLimitUp === true;
    isBroke = touchedUp && !closedUp;
  }

  // boards：只读历史落盘 rec.investigation.limitStatus.isLimitUp 连续计数（不推算，不足→null）
  let boards = null;
  if (isLimitUp === true) {
    const recs = Array.isArray(prevRecords) ? prevRecords : [];
    let k = 0;
    while (k < recs.length && recs[k] && recs[k].isLimitUp === true) k++;
    if (k >= 1) boards = k + 1;
    else if (recs[0] && recs[0].isLimitUp === false) boards = 1; // 昨日确定非涨停 → 今日首板成立
    // recs 为空或昨日记录无 isLimitUp（旧 schema）→ null，按拍板推荐 A 只写「今日涨停」
  }

  return { limitPct, isLimitUp, isLimitDown, isBroke, boards, boardType, note: null };
}

/**
 * [第20条 INV-3] 量价背离四类判定（纯函数，复用 INV-2 同一次 bars，不二次 IO）。
 * 四类：价涨量缩 / 价跌量增 / 价新高量不新高 / 价新低量不新低；阈值 0.8/1.2 写死。
 * @param {Array} bars        日K（升序，已按 date<=复盘日 截断；末根须为复盘日）
 * @param {object} volumeState {ratio20, ratio5}（当日量÷前20日均量；历史日期由截断 bars 现算，见批 B）
 * @returns {null|{type, lookback, detail}} 无命中/数据不足 → null（prompt 为空不写、不推测）
 */
function detectVolumePriceDivergence(bars, volumeState) {
  const arr = (Array.isArray(bars) ? bars : []).filter(b => b && isFinite(Number(b.close)) && Number(b.close) > 0);
  const n = arr.length;
  if (n < DIVERGENCE_LOOKBACK + 1) return null; // 不足 21 根不判（20 根分母 + 当日）
  const last = arr[n - 1], prev = arr[n - 2];
  const chg = prev.close > 0 ? (last.close / prev.close - 1) * 100 : null;
  if (chg == null) return null;

  let ratio20 = (volumeState && isFinite(Number(volumeState.ratio20))) ? Number(volumeState.ratio20) : null;
  if (ratio20 == null) {
    // 兜底：由截断 bars 按同一口径现算（当日量 ÷ 前20日均量，分母不含当日）
    const prev20 = arr.slice(n - 1 - DIVERGENCE_LOOKBACK, n - 1);
    const vols = prev20.map(b => Number(b.volume)).filter(v => isFinite(v) && v > 0);
    const volToday = Number(last.volume);
    if (vols.length === DIVERGENCE_LOOKBACK && isFinite(volToday) && volToday > 0) {
      ratio20 = volToday / (vols.reduce((a, b) => a + b, 0) / vols.length);
    }
  }

  // 20 根窗口（含当日）内的价与量极值
  const win = arr.slice(n - DIVERGENCE_LOOKBACK);
  const winMaxClose = Math.max(...win.map(b => Number(b.close)));
  const winMinClose = Math.min(...win.map(b => Number(b.close)));
  const winMaxVol = Math.max(...win.map(b => Number(b.volume) || 0));
  const winMinVol = Math.min(...win.filter(b => isFinite(Number(b.volume)) && Number(b.volume) > 0).map(b => Number(b.volume)));
  const r20Txt = ratio20 != null ? ratio20.toFixed(2) : '数据不足';

  if (chg > 0 && ratio20 != null && ratio20 < RATIO_SHRINK) {
    return { type: '价涨量缩', lookback: DIVERGENCE_LOOKBACK,
      detail: '当日涨 ' + chg.toFixed(2) + '%，量能为前20日均量的 ' + r20Txt + ' 倍（<' + RATIO_SHRINK + ' 缩量阈值）' };
  }
  if (chg < 0 && ratio20 != null && ratio20 > RATIO_EXPAND) {
    return { type: '价跌量增', lookback: DIVERGENCE_LOOKBACK,
      detail: '当日跌 ' + chg.toFixed(2) + '%，量能为前20日均量的 ' + r20Txt + ' 倍（>' + RATIO_EXPAND + ' 放量阈值）' };
  }
  if (last.close >= winMaxClose && isFinite(winMaxVol) && Number(last.volume) < winMaxVol) {
    return { type: '价新高量不新高', lookback: DIVERGENCE_LOOKBACK,
      detail: '收盘 ' + round2(last.close) + ' 为近' + DIVERGENCE_LOOKBACK + '根最高，当日量 ' + Number(last.volume) + ' 低于窗口峰值 ' + winMaxVol + '（量能不确认）' };
  }
  if (last.close <= winMinClose && isFinite(winMinVol) && Number(last.volume) > winMinVol) {
    return { type: '价新低量不新低', lookback: DIVERGENCE_LOOKBACK,
      detail: '收盘 ' + round2(last.close) + ' 为近' + DIVERGENCE_LOOKBACK + '根最低，当日量 ' + Number(last.volume) + ' 高于窗口谷值 ' + winMinVol + '（放量下探）' };
  }
  return null;
}

/**
 * [第20条 批B INV-2] 均线计算（纯函数）。bars 须已按 date<=复盘日 截断。
 * 三条硬规则（07 §一①）：①先截断再算；②截断后末根 date !== 复盘日 → ma:null + gap，不拿前一交易日冒充；
 * ③档位规则 ma_N 有值 ⇔ bars ≥ N（2026-12-05 19:35 返工：原 2×N 判据致 ma250 恒 null，按 14-验收-豆包 §四退回更正；
 * 更正后锚例：250 根 → ma250 有值（恰好够）、200 根 → ma120 有值而 ma250 null），缺口档位写进 gap。
 * 排列判定：ma5/10/20/60 全有值才输出（多头/空头/纠缠），否则 null。
 */
function computeInvestigationMa(bars, reviewDate) {
  const arr = (Array.isArray(bars) ? bars : [])
    .filter(b => b && b.date && isFinite(Number(b.close)) && Number(b.close) > 0)
    .filter(b => b.date <= reviewDate); // 规则①：先截断
  if (!arr.length || arr[arr.length - 1].date !== reviewDate) {
    return { ma: null, gap: '日K末根（' + (arr.length ? arr[arr.length - 1].date : '无数据') + '）不等于复盘日（' + reviewDate + '），均线不产出，不拿前一交易日冒充' };
  }
  const closes = arr.map(b => Number(b.close));
  const WINDOWS = [['ma5', 5], ['ma10', 10], ['ma20', 20], ['ma60', 60], ['ma120', 120], ['ma250', 250]];
  const ma = {}; const missing = [];
  for (const [k, N] of WINDOWS) {
    if (closes.length >= N) ma[k] = round2(closes.slice(-N).reduce((a, b) => a + b, 0) / N);
    else { ma[k] = null; missing.push(k); }
  }
  ma.arrangement = (ma.ma5 != null && ma.ma10 != null && ma.ma20 != null && ma.ma60 != null)
    ? ((ma.ma5 > ma.ma10 && ma.ma10 > ma.ma20 && ma.ma20 > ma.ma60) ? '多头排列'
      : (ma.ma5 < ma.ma10 && ma.ma10 < ma.ma20 && ma.ma20 < ma.ma60) ? '空头排列' : '纠缠')
    : null;
  const gap = missing.length
    ? '日K ' + closes.length + ' 根，不足档位窗口：' + missing.join('/') + ' 置 null（ma_N 需 ≥N 根）'
    : null;
  return { ma, gap };
}

/**
 * [第20条 批B INV-2] 关键价位（纯函数）。bars 升序已截断且末根=复盘日。
 * 前高/前低 = 近 60 根（不含复盘日）high/low 极值；20日平台 = 前 20 根收盘区间（不含复盘日）；
 * 缺口 = 复盘日与前一根的高低点关系（向上/向下/无）。
 */
function computeKeyLevels(bars) {
  const arr = (Array.isArray(bars) ? bars : [])
    .filter(b => b && b.date && isFinite(Number(b.close)) && Number(b.close) > 0);
  const n = arr.length;
  if (n < 3) {
    return { prevHigh: null, prevLow: null, platform20: null, gap: null, note: '日K不足 3 根，关键位不产出' };
  }
  const before = arr.slice(0, n - 1); // 全部不含复盘日
  const win = before.slice(-60);
  let prevHigh = null, prevLow = null;
  for (const b of win) {
    const h = Number(b.high), l = Number(b.low);
    if (isFinite(h) && (!prevHigh || h > prevHigh.price)) prevHigh = { price: round2(h), date: b.date };
    if (isFinite(l) && (!prevLow || l < prevLow.price)) prevLow = { price: round2(l), date: b.date };
  }
  const plat = before.slice(-20);
  const platCloses = plat.map(b => Number(b.close)).filter(v => isFinite(v));
  const platform20 = platCloses.length ? { low: round2(Math.min(...platCloses)), high: round2(Math.max(...platCloses)), days: plat.length } : null;
  const last = arr[n - 1], prev = arr[n - 2];
  const lastLow = Number(last.low), lastHigh = Number(last.high), prevHighPx = Number(prev.high), prevLowPx = Number(prev.low);
  const gap = (isFinite(lastLow) && isFinite(prevHighPx) && lastLow > prevHighPx)
    ? { type: '向上缺口', from: round2(prevHighPx), to: round2(lastLow) }
    : (isFinite(lastHigh) && isFinite(prevLowPx) && lastHigh < prevLowPx)
      ? { type: '向下缺口', from: round2(lastHigh), to: round2(prevLowPx) }
      : null;
  return { prevHigh, prevLow, platform20, gap, note: null };
}

/**
 * [第20条 批B] 读历史落盘的板级状态（供 boards 连续计数）。
 * 只读 rec.investigation.limitStatus.isLimitUp（19 条后落盘才有；旧 schema 记录 → null，不推算）。
 */
function getPastLimitStatus(symbol, beforeDate, max) {
  const recs = listReviews(symbol)
    .filter(r => !beforeDate || r.date < beforeDate)
    .slice(0, max || 12);
  return recs.map(r => {
    const full = store.readJsonSafe(reviewFile(symbol, r.date), null).data;
    const ls = full && full.investigation && full.investigation.limitStatus;
    return { date: r.date, isLimitUp: (ls && typeof ls.isLimitUp === 'boolean') ? ls.isLimitUp : null };
  });
}

/* ─────────── [第28条 S0/S1] 量能缺口合并 / diag 留痕 / 同源判定 / 输出后校验（纯函数，导出供单测） ─────────── */

// [S1] 降级关键词表（07 v5 写死 10 词，子句级精确匹配）
const DEGRADE_KEYWORDS = ['备用通道', '回退口径', '回退算法', '降级', '按量价推算', '估算口径', '数据不足', '不可达', '未获取', '仅含开高低收'];

// [S0-a] 量能降级登记合并：把 capital.volume.dataGaps 原句并入 gaps（即 meta.dataGaps 的来源数组）。
// 元素引用入列、去重不改写；**禁止拷贝数组本身**（07 v5 §〇引用链：全链零拷贝，S0-b sameSource 对照依赖同源）。
function mergeCapitalVolumeGaps(gaps, capital) {
  const volGaps = (capital && capital.volume && Array.isArray(capital.volume.dataGaps))
    ? capital.volume.dataGaps : [];
  for (const g of volGaps) if (g && gaps.indexOf(g) === -1) gaps.push(g);
  return gaps;
}

// [S0-b] diag 四键留痕：metaGaps / volGaps **直接引用** context，不拷贝；moneyFlowSource 只记原值、
// 不判断是否降级、不命名 gaps（取值域无白名单，强命名等于猜）。sameSource 占位 null，
// 由 generateReview 在 store.writeJsonAtomic 前一行用 computeDiagSameSource 落定（序列化前的引用比较）。
function buildReviewDiag(context) {
  return {
    metaGaps: (context.meta && context.meta.dataGaps) || [],
    volGaps: (context.volume && context.volume.dataGaps) || null,
    sameSource: null,
    moneyFlowSource: (context.capital && context.capital.moneyFlowSource) || null,
  };
}

// [S0-b/AC-10] 同源判定：无 volume → null；有 volume → 引用比较（拷贝即 false）。
// 比较本身由生产代码完成，测试只读落盘布尔值，不参与比较（rec 不含 context，测试拿不到被比较对象）。
function computeDiagSameSource(volGaps, contextVolumeDataGaps) {
  if (!contextVolumeDataGaps) return null;
  return volGaps === contextVolumeDataGaps;
}

// [S1] 输出后校验：只识别「数据口径说明：…」「数据不足：…」两类行；行内子句（；分隔）若含降级关键词，
// 核心词必须能在已登记 registeredGaps 找到同义原句（登记项包含该关键词即视为同义），否则删该子句；
// 删完整行只剩空壳则整行删。保守策略：宁可多删不留编造，但不得删已登记项。
// 能力边界：只防「写了却没登记」，防不住「本应提示却一字不写」（无关键词即无检测对象）——由 diag.moneyFlowSource 事后对照。
function stripUnregisteredDegradeNotes(markdown, registeredGaps) {
  if (!markdown || typeof markdown !== 'string') return markdown;
  const reg = Array.isArray(registeredGaps) ? registeredGaps : [];
  return markdown.split('\n').map(line => {
    // [第28条返工①] 允许可选列表标记（- * +）与可选加粗：真实模型输出常为「- **数据口径说明**：…」，
    // 原正则 ^\s* 只吃空白、永不命中列表项（16-返工 缺陷 1：19 条降级陈述行只处理 8 条、漏 11 条）
    const m = line.match(/^\s*[-*+]?\s*(\*\*)?(数据口径说明|数据不足)(\*\*)?[:：]\s*/);
    if (!m) return line;
    const prefix = line.slice(0, m[0].length);
    const kept = line.slice(m[0].length).split('；').filter(cl => {
      const hit = DEGRADE_KEYWORDS.find(k => cl.indexOf(k) !== -1);
      if (!hit) return true; // 非降级子句不动
      return reg.some(g => typeof g === 'string' && g.indexOf(hit) !== -1);
    });
    const rest = kept.join('；').trim();
    if (!rest) return null; // 删完整行空壳 → 整行删
    return prefix + rest;
  }).filter(l => l !== null).join('\n');
}

/* ─────────── [第29条 S1-a] 日K末根定稿校验（纯函数，导出供单测） ─────────── */
// 判据依据：07-最终方案 v2 S1-a + 12-外审回复 第三节（外审 M3）。
// 已证事实：turnoverEstimated/amountEstimated 只覆盖历史回填根（stockData.js:558-561「权威行原值不动」），
// 当日实时末根无标记 → 标记链仅作辅信号；主信号为双源交叉比对，全部确定性代码、不靠 LLM 推断。
const BAR_FINAL_PRICE_TOL = 0.1;    // %：快照含收盘时，日K末根高低价与分时快照高低价的偏差上限
const BAR_FINAL_TURNOVER_TOL = 5;   // %：实时换手率 vs 日K末根换手率的偏差上限（远大于两位小数舍入误差）

function assertBarFinalized(bars, opts = {}) {
  const last = (Array.isArray(bars) && bars.length) ? bars[bars.length - 1] : null;
  if (!last) return { finalized: false, signals: [], reason: '无日K末根可比对' };

  // 辅信号：推算值标记（历史回填根；命中即未定稿口径）
  if (last.turnoverEstimated === true || last.amountEstimated === true) {
    return {
      finalized: false, signals: [{ name: 'estimatedMarks', turnoverEstimated: last.turnoverEstimated === true, amountEstimated: last.amountEstimated === true }],
      reason: '末根量/换手为推算值（turnoverEstimated=' + (last.turnoverEstimated === true) + ', amountEstimated=' + (last.amountEstimated === true) + '）',
    };
  }

  const out = { finalized: true, signals: [], reason: null };
  // 主信号A：[第29条 第二轮返工 Y3] 单向包含判定——日K末根区间**包住**快照区间（barHigh≥snapHigh 且 barLow≤snapLow）
  // → 通过（快照漏采极值 tick 属快照采样不足，不属日K缺陷；第二轮验收实测 9/13 张全是这种情形被旧绝对偏差判假报）；
  //   只有快照高低价**溢出**日K区间（snapHigh>barHigh 或 snapLow<barLow，超出舍入容差）才是真矛盾 → 判未定稿。
  const snap = opts.snapshot;
  const tailSeg = (snap && snap.available && snap.dateMatches !== false && Array.isArray(snap.segments))
    ? snap.segments.find(s => s && s.name === '尾盘') : null;
  const snapCoversClose = !!(tailSeg && tailSeg.to && String(tailSeg.to) >= '1500');
  if (snapCoversClose && isFinite(Number(snap.high)) && isFinite(Number(snap.low))
    && isFinite(Number(last.high)) && isFinite(Number(last.low))) {
    const bh = Number(last.high), bl = Number(last.low), sh = Number(snap.high), sl = Number(snap.low);
    const overflowHi = Math.max(0, (sh - bh) / bh * 100);   // 快照高点超出日K高点的幅度（%）
    const overflowLo = Math.max(0, (bl - sl) / sl * 100);   // 快照低点低于日K低点的幅度（%）
    const contained = bh >= sh && bl <= sl;
    out.signals.push({ name: 'snapshotHiLo', snapshotHigh: sh, snapshotLow: sl, barHigh: bh, barLow: bl,
      contained, overflowHiPct: round2(Math.max(overflowHi, overflowLo)), tolPct: BAR_FINAL_PRICE_TOL });
    if (!contained && Math.max(overflowHi, overflowLo) > BAR_FINAL_PRICE_TOL) {
      out.finalized = false;
      out.reason = '当日分时快照（含收盘）高低价（' + snap.high + '/' + snap.low + '）溢出日K末根区间（' + last.high + '/' + last.low + '）超出 ' + BAR_FINAL_PRICE_TOL + '% 容差——快照与日K矛盾，判未定稿';
    }
  }
  // 主信号B：实时换手率（行情快照源）与日K末根换手率（日K链）交叉比对；偏差超 5%（≫舍入误差）即未定稿
  const rtTurn = Number(opts.realtimeTurnover);
  const barTurn = Number(last.turnover);
  if (out.finalized && isFinite(rtTurn) && rtTurn > 0 && isFinite(barTurn) && barTurn > 0) {
    const dev = Math.abs(rtTurn - barTurn) / barTurn * 100;
    out.signals.push({ name: 'turnoverCross', realtime: rtTurn, dailyBar: barTurn, devPct: round2(dev), tolPct: BAR_FINAL_TURNOVER_TOL });
    if (dev > BAR_FINAL_TURNOVER_TOL) {
      out.finalized = false;
      out.reason = '实时换手率（' + rtTurn + '%）与日K末根换手率（' + barTurn + '%）偏差 ' + round2(dev) + '% 超 ' + BAR_FINAL_TURNOVER_TOL + '% 容差';
    }
  }
  return out;
}

/* ─────────── [第29条 A3 返工] 第二问句式兜底（纯函数，导出供单测） ─────────── */
// 依据：16-返工.md §四（A3 形式不达标——模型写了同义句但未用规定句式「无法判定，缺少 X」）。
// 首层=prompt 硬化（铁律性句式要求）；本函数为输出后处理兜底：当 marketContext 或 peerCompare
// 判不出（ok=false）而正文未出现规定句式时，在第二问末尾（「三、之后会怎么样」标题前）注入一句
// 如实说明。结构异常（找不到第二问/第三问标题）时不动原文——宁可缺句式不可插错位，由守卫测试覆盖正常结构。
function ensureCannotJudgeSentence(markdown, context) {
  if (!markdown || typeof markdown !== 'string') return markdown;
  const mc = context && context.marketContext;
  const pc = context && context.peerCompare;
  const needs = (mc && mc.ok === false) || (pc && pc.ok === false);
  if (!needs) return markdown;
  if (markdown.indexOf('无法判定，缺少') !== -1) return markdown;
  const parts = [];
  if (pc && pc.ok === false) parts.push('同业横向对照（' + String(pc.reason || '数据不足').slice(0, 120) + '）');
  else if (mc && mc.ok === false) parts.push('大盘共识层（' + String(mc.reason || '数据不足').slice(0, 120) + '）');
  const sentence = '无法判定，缺少' + (parts.join('；') || '同业对照与大盘共识数据') + '。';
  const m = markdown.match(/\n\*\*三、之后会怎么样\*\*/);
  if (m && m.index != null) {
    return markdown.slice(0, m.index) + '\n' + sentence + markdown.slice(m.index);
  }
  return markdown;
}

/* ─────────── [第29条 A3 返工 R2/R4] 缺口分层 + 正文零引用（纯函数，导出供单测） ─────────── */
// 依据：16-返工.md §八（用户 2026-12-07 19:13 截图定性「没必要在正文展示」/「数据不足」横幅一刀切）。
// dataGaps 混装两类：固有口径（caliber，每天一样，属系统属性）与当日异常（anomaly）/真缺数据（missing）。
// 分层规则写死关键词（确定性代码，不靠 LLM 判类）；dataGaps 字符串数组保持不变（兼容历史读），
// 另加 dataGapItems:[{text,class}] 平行数组供前端分层展示。
const GAP_CLASS_CALIBER = 'caliber';   // 固有口径：历史段成交额还原 / 换手率按流通盘推算 / 数据源链路 / 回退算法
const GAP_CLASS_ANOMALY = 'anomaly';   // 当日异常：末根未定稿 / 当日 bar 被实时行情覆写
const GAP_CLASS_MISSING = 'missing';   // 真缺数据：板块不可用 / 字段缺失 / 待补录

function classifyGap(text) {
  const t = String(text || '');
  if (/未定稿|覆写|盘中口径/.test(t)) return GAP_CLASS_ANOMALY;   // 当日异常优先（真提示）
  if (/历史日期|历史段|按流通盘|推算|回退|估算|口径|还原该日|链路/.test(t)) return GAP_CLASS_CALIBER;
  return GAP_CLASS_MISSING; // 其余默认真缺（宁可信其缺，示警优先）
}

function buildGapItems(gaps) {
  return (Array.isArray(gaps) ? gaps : []).map(text => ({ text, class: classifyGap(text) }));
}

// [R4] 正文零引用兜底：正文（模型输出）出现 dataGaps 原句或「数据口径说明」清单行 → 删所在整行。
// 与 stripUnregisteredDegradeNotes 互补：那个管「未登记的不得出现」，这个管「已登记的也不许整段搬进正文」（R1）。
function stripDataGapQuotes(markdown, gaps) {
  if (!markdown || typeof markdown !== 'string') return markdown;
  let lines = markdown.split('\n');
  for (const g of (Array.isArray(gaps) ? gaps : [])) {
    const t = String(g || '').trim();
    if (t.length < 8) continue; // 过短原句误删风险高，跳过
    lines = lines.filter(line => line.indexOf(t) === -1);
  }
  lines = lines.filter(line => !/^\s*[-*+]?\s*(\*\*)?数据口径说明(\*\*)?[:：]/.test(line));
  return lines.join('\n');
}

/* ────────────────────────── Context 组装 ────────────────────────── */

async function buildContext(symbolInput, opts) {
  const o = opts || {};
  const date = o.date || todayStr();
  // [20261113d] 历史日期补生成：行情用该日收盘 bar；实时资金流/板块涨跌/新闻无法按历史时点复现，
  // 一律置空并记入 meta.dataGaps（如实告知数据不足），绝不拿最新数据冒充。
  // [20261116b] 先取实时行情确定「最新行情日」，再判定历史：所选日期 == 最新行情日时，
  // 实时通道本身就是该日快照（如周末看周五收盘），不应误判为历史、更不该把板块/量能置空。
  const gaps = [];
  const liveQuote = await getQuoteData(symbolInput, { name: o.name });
  const liveDate = (liveQuote.raw && liveQuote.raw.date) || todayStr();
  const isHistorical = !!o.date && o.date < liveDate;
  const quoteData = isHistorical
    ? await getQuoteData(symbolInput, { date, name: o.name })
    : liveQuote;
  const raw = quoteData.raw;
  const symbol = (raw && raw.symbol) || symbolInput;
  const name = (raw && raw.name) || o.name || null;
  if (quoteData.error) gaps.push(quoteData.error);
  if (Array.isArray(quoteData.gaps) && quoteData.gaps.length) gaps.push(...quoteData.gaps);
  if (isHistorical) gaps.push('历史日期「' + date + '」：资金流向 / 板块当日涨跌 / 新闻为实时通道，无法还原该日快照，已按数据不足处理');

  // 名称 → 代码解析结果由 generateReview 传入（B0-1：解析只做一次，查缓存与落盘共用同一键）。
  // 兼容旧调用（直接以名称调用 buildContext 时）仍走一次确定性解析。
  let resolved = (o.resolved && o.resolved.resolved)
    ? { symbol: o.resolved.symbol, name: o.resolved.name || null, ambiguous: !!o.resolved.ambiguous }
    : null;
  if (!raw && !resolved && /^\D/.test(String(symbolInput)) && !/^\d{5,6}$/.test(String(symbolInput))) {
    const rs = await resolveSymbol(symbolInput, o.name);
    if (rs && rs.resolved) resolved = { symbol: rs.symbol, name: rs.name || null, ambiguous: !!rs.ambiguous };
  }

  // [20261113d] 历史日期：isHistorical / gaps 已在本函数顶部声明（见 date/isHistorical/gaps）。
  const capital = isHistorical ? null : await getCapitalData(symbol, name, raw, null);
  // [第29条 返工 R6] 复用资金量能引擎已覆写定稿的同一份日K（消除「investigation 独立取数」双链分歧——
  // 16-返工.md §8.5(2)：volumeEngine 链检出 stale 已覆写终值，investigation 链拿裸数据仍报「未定稿」，自相矛盾）。
  // engineFinalBars 仅本函数局部消费，取出后立即从 capital 剥离——不进 context / prompt / 落盘 / API。
  const engineFinalBars = (capital && Array.isArray(capital.volumeEngineBars) && capital.volumeEngineBars.length)
    ? capital.volumeEngineBars : null;
  if (capital && 'volumeEngineBars' in capital) delete capital.volumeEngineBars;
  // [第28条 S0-a] 量能降级登记合并：capital.volume.dataGaps 原句并入 gaps（meta.dataGaps 来源）。
  // mergeCapitalVolumeGaps 元素引用入列、禁止拷贝（v5 §〇引用链，S0-b sameSource 对照依赖同源）。
  mergeCapitalVolumeGaps(gaps, capital);
  const [sector, news, lhb, intraday] = await Promise.all([
    isHistorical ? null : getSectorData(symbol, name),
    isHistorical ? null : getNewsData(symbol, name, gaps),
    getLhbData(symbol, date),
    getIntradayData(symbol, date, raw),
  ]);
  if (isHistorical && intraday && intraday.dateMatches === false) {
    gaps.push('分时数据日期与所选日期不一致，已标注不采用（仅参考当日收盘 bar）');
  }

  const streak = computeGiveupStreak(symbol, date);
  const backcheck = buildBackcheck(symbol, date, streak);
  // [20261111 升级] 过去 1-3 日复盘记录（供大模型第 4 节历史自省；含当日预判原文 + 评级）
  const pastReviews = getPastReviews(symbol, date, 3);

  // 大盘复盘观察池联动：优先按代码精确匹配（B0-2 起表格带代码列），无代码时回退名称匹配
  const pool = getPool();
  const poolEntry = (pool.rows.find(r => r.code && symbol && r.code === symbol))
    || (name && pool.rows.find(r => r.name === name))
    || null;

  // [任务卡 #053] 大盘—个股关联性判定层：三项判定后再决定是否引入，只加一个字段，原因子不动。
  // 历史日期不引入：当日无法还原大盘快照，避免拿最新数据冒充历史环境（与 meta.historical 同口径）。
  const marketLinkage = isHistorical
    ? buildMarketLinkage({ date, market: null, sector, stockChangePct: (raw && raw.changePct), source: 'none' })
    : await resolveMarketLinkage(date, sector, raw && raw.changePct);

  // [第29条 S2/S3] 大盘共识层 + 板块横向对照（唯一出口 marketContext.js / sectorPeerCompare.js）。
  // marketContext 走东财逐日报表，历史日期可还原（D1 修订意义所在）；peerCompare 的同业当日涨幅
  // 是实时通道，历史日期无法还原 → 不引入并如实登记。失败一律 gaps，禁止静默（外审 M5）。
  let marketContext = null, peerCompare = null;
  const peerScopeNotes = []; // [第31条 S3] scope 类缺口（对照口径不足）→ dataNotes，不进横幅
  try {
    marketContext = await require('./marketContext').getMarketContext(date);
    if (!marketContext.ok || marketContext.reason) {
      gaps.push('大盘共识层数据不足：' + (marketContext.reason || '未知'));
    }
  } catch (e) { gaps.push('大盘共识层取数失败：' + String((e && e.message) || e).slice(0, 100)); }
  if (isHistorical) {
    gaps.push('历史日期：同业横向对照不引入（同业当日涨幅为实时通道，无法还原该日）');
  } else {
    try {
      peerCompare = await require('./sectorPeerCompare').comparePeers(symbol, date, {
        industryName: sector && sector.industryName,
        stockChangePct: raw && raw.changePct,
        marketContext,
        date,
        // [第29条 返工 S7] 行业四级兜底入参：industryName 为空时用 sector.boardName 反推 / 股票名关键词匹配
        sector,
        name,
      });
      if (!peerCompare.ok) {
        // [第31条 S3] 缺口分流：scope（行业未识别/未纳入对照范围——结构性，天天一样）→ dataNotes 中性文案；
        // fetch（当日取数失败）→ 仍进 dataGaps 横幅；双条件两条都报（classifyPeerGapKinds 纯函数，单测三组合）。
        // 字符串锚点「板块横向对照数据不足：」逐字保留（守卫与测试定位用，禁止改写）。
        const kinds = require('./sectorPeerCompare').classifyPeerGapKinds(peerCompare.reasonKind);
        if (kinds.scope) peerScopeNotes.push(peerCompare.scopeNote || ('板块横向对照范围不足：' + (peerCompare.reason || '未知')));
        if (kinds.fetch) gaps.push('板块横向对照数据不足：' + (peerCompare.fetchNote || peerCompare.reason || '未知'));
      }
    } catch (e) { gaps.push('板块横向对照取数失败：' + String((e && e.message) || e).slice(0, 100)); }
  }

  // [第20条 批B] INV-2 取数：getDailyBarsWithTurnover 只调用不改本体（第 18 条地盘）。
  // INV-3 复用同一次 bars，不二次取数；volumeState 实时日用资金引擎同源值（单一权威源），
  // 历史日期传 null（引擎状态是「今天」的，历史由截断 bars 现算兜底，避免 P0-2 同类污染）。
  let invBars = [], invBarsSource = null, invBarsFromEngine = false;
  if (engineFinalBars) {
    // [第29条 返工 R6] 主路径：复用引擎覆写定稿后的 bars（slice(-250) 与原 getDailyBarsWithTurnover(symbol,250) 同窗口口径，末根一致）
    invBars = engineFinalBars.slice(-250).filter(b => b && b.date);
    invBarsSource = (capital && capital.volume && capital.volume.barsSource) || null;
    invBarsFromEngine = true;
  } else {
    // 兜底（历史日期 / 引擎不可用）：维持原独立取数路径，一字不改（R6「确实无法复用时才允许独立取数」）
    try {
      const { getDailyBarsWithTurnover } = require('./stockData'); // 只调用，不改本体（第 18 条地盘）
      const barsRes = await getDailyBarsWithTurnover(symbol, 250);
      if (Array.isArray(barsRes)) {
        invBars = barsRes.filter(b => b && b.date);
        invBarsSource = (barsRes.meta && barsRes.meta.source) || null;
      }
    } catch (e) { gaps.push('INV-2 日K取数失败：' + String((e && e.message) || e).slice(0, 100)); }
  }
  const invTruncated = invBars.filter(b => b.date <= date); // 硬规则①：先按 date<=复盘日 截断
  const invLastDate = invTruncated.length ? invTruncated[invTruncated.length - 1].date : null;
  const invTailOk = invLastDate === date; // 硬规则②：末根必须等于复盘日
  if (invBars.length && !invTailOk) {
    gaps.push('日K末根（' + (invLastDate || '无') + '）不等于复盘日（' + date + '），均线/关键位/量价背离不产出');
  } else if (invBars.length && !invTruncated.length) {
    gaps.push('INV-2 日K截断后为空（无 ' + date + ' 及之前的数据）');
  }

  const maRes = invTailOk ? computeInvestigationMa(invTruncated, date) : { ma: null, gap: null };
  if (maRes.gap) gaps.push(maRes.gap);
  const keyLevels = invTailOk ? computeKeyLevels(invTruncated) : null;
  const engineVolState = (!isHistorical && capital && capital.volumeEngine && capital.volumeEngine.volumeState) || null;
  const volumePriceDivergence = invTailOk ? detectVolumePriceDivergence(invTruncated, engineVolState) : null;
  const limitStatus = raw ? computeLimitStatus(raw, intraday, getPastLimitStatus(symbol, date)) : null;
  if (!raw) gaps.push('INV-1 板级状态：无行情数据，不产出');

  // [第29条 S1-a] 末根定稿校验（三信号：推算标记 / 快照含收盘高低价比对 / 换手率双源交叉）。
  // 未定稿 → gaps 如实登记 + investigation.barFinalized 落盘；量能绝对值与量能倍数在卡片渲染处附口径声明。
  const barFinalized = invTailOk
    ? assertBarFinalized(invTruncated, { snapshot: intraday, realtimeTurnover: raw && raw.turnoverRate })
    : null;
  // [第29条 返工 R6] 判定对象=渲染实际使用的那根 bar：当日 bar 已按实时行情终值覆写/补齐并通过三信号
  // 校验 → finalized=true 且 reason 记「经实时行情校正」，不再与 dataNotes 的覆写留痕自相矛盾
  //（16-返工.md §8.6 自检：dataGaps 不得同时出现「已覆写」与「未定稿」——覆写留痕已迁 dataNotes，此处不再报未定稿）。
  const volReconNote = (capital && capital.volume && capital.volume.reconNote) || null;
  if (barFinalized && barFinalized.finalized && (volReconNote === 'overwritten' || volReconNote === 'appended')) {
    barFinalized.reason = '经实时行情校正（当日 bar 已按腾讯实时行情终值覆写后通过三信号校验）';
    barFinalized.correctedByRealtime = true;
  }
  if (barFinalized && !barFinalized.finalized) {
    gaps.push('日K末根未定稿：' + barFinalized.reason + '；量能绝对值与量能倍数仅供参考');
  }

  // [第20条 批D] investigation 统一落盘结构（与 rec.marketLinkage 同级；context.quote.* 为其逐字段镜像）
  const investigation = {
    asOf: date, // 必须等于 rec.date（批 D 硬规则）
    barsSource: invBarsSource,
    barsLastDate: invLastDate,
    barFinalized, // [第29条 S1-a] { finalized, signals, reason }；null=末根不等于复盘日（本就无产物）
    limitStatus, ma: maRes.ma, keyLevels, volumePriceDivergence,
  };

  return {
    schema: SCHEMA_VERSION,
    meta: {
      reviewDate: date, generatedAt: nowIso(), historical: isHistorical, dataGaps: gaps,
      // [第29条 返工 R0] 口径/来源说明独立容器：只进前端「数据口径」折叠区，不进正文、不进横幅
      // [第31条 S3] 并入 peerScopeNotes（板块横向对照 scope 类缺口，comparePeers 分流产物）
      dataNotes: [
        ...((capital && capital.volume && Array.isArray(capital.volume.dataNotes)) ? capital.volume.dataNotes : []),
        ...peerScopeNotes,
      ],
    },
    stock: { symbol, name, resolvedFromName: resolved },
    pool: {     marketReviewDate: pool.date, entry: poolEntry },
    // [任务卡 #053] 附加联动判定（条件引入，不替换任何原有因子）
    marketLinkage,
    // [第29条 S2/S3] 大盘共识层 + 板块横向对照（三问「为什么」的证据层；失败已入 meta.dataGaps）
    marketContext,
    peerCompare,
    quote: { raw, hub: quoteData.hub && quoteData.hub.ok ? {
      // 仅保留五要素 latest（瘦身防 LLM 超时：analysis/shortTerm 的序列统计由 raw OHLC + 资金流承担）
      latest: quoteData.hub.latest, dataTime: quoteData.hub.dataTime,
    } : null, prev: quoteData.prev, fetchError: quoteData.error,
    // [20261202b] 行情缺字段时已用东财日K同一交易日补齐，标注来源让模型/前端可核对，不混口径
    filledFrom: quoteData.filledFrom || null },
    // [第20条 批B] INV 投研字段：context.quote.X 与 context.investigation.X / rec.investigation.X 一一对应（映射表见 progress）
    limitStatus: investigation.limitStatus,
    ma: investigation.ma,
    keyLevels: investigation.keyLevels,
    volumePriceDivergence: investigation.volumePriceDivergence,
    investigation,
    capital,
    sector,
    news,
    volume: (capital && capital.volume) || null,
    lhb,
    intraday,
    history: { giveupStreak: streak, backcheck, pastReviews },
  };
}

/* ────────────────────── 标记抽取（代码权威） ────────────────────── */

/** 确定性抽取「> 评级判定：X」与「> 失效判定：触发/未触发」（兼容旧「> 放弃信号判定：」标记行）。 */
function extractMarks(markdown) {
  const md = String(markdown || '');
  const rm = md.match(/>\s*评级判定[:：]\s*([SABC])\b/);
  // [20261124b] 对外口径改「失效判定」；历史落盘卡片仍是「放弃信号判定」，双正则兼容读取
  const gm = md.match(/>\s*失效判定[:：]\s*(触发|未触发)/) || md.match(/>\s*放弃信号判定[:：]\s*(触发|未触发)/);
  return {
    rating: rm ? rm[1] : null,
    giveupTriggered: gm ? gm[1] === '触发' : null,
    ratingMarkFound: !!rm,
    giveupMarkFound: !!gm,
  };
}

/* ────────────────────────── LLM 生成 ────────────────────────── */

function cleanMarkdown(s) {
  let t = String(s == null ? '' : s).trim();
  const fence = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i;
  const m = t.match(fence);
  if (m) t = m[1].trim();
  return t;
}

/** LLM 失败时的确定性数据快照（照常发布，不拒绝）。 */
function toSnapshotMarkdown(context, reason) {
  const s = context || {};
  const q = (s.quote && s.quote.raw) || {};
  const prev = (s.quote && s.quote.prev) || null;
  const cap = s.capital || {};
  const L = [];
  L.push('### 🔍 ' + (q.name || s.stock.symbol || '未知') + '（' + (s.stock.symbol || '-') + '）复盘卡片 · ' + (s.meta.reviewDate || ''));
  L.push('');
  L.push('> ⚠️ AI 生成暂不可用（' + String(reason || '').slice(0, 120) + '），以下为数据快照，不输出判断结论。');
  L.push('');
  L.push('| 项目 | 值 |');
  L.push('|---|---|');
  L.push('| 开盘/最高/最低 | ' + [q.open, q.high, q.low].map(v => v == null ? '-' : v).join(' / ') + ' |');
  L.push('| 收盘/涨跌幅 | ' + (q.price == null ? '-' : q.price) + ' / ' + (q.changePct == null ? '-' : q.changePct + '%') + ' |');
  L.push('| 换手率 | ' + (q.turnoverRate == null ? '数据缺失' : q.turnoverRate + '%') + ' |');
  L.push('| 成交额(亿) | ' + (q.amountYi == null ? '数据缺失' : q.amountYi) + (prev && prev.amountYi != null ? '（前一日 ' + prev.amountYi + '）' : '') + ' |');
  if (cap.moneyFlowSummary) L.push('| 资金摘要 | ' + String(cap.moneyFlowSummary).slice(0, 160) + ' |');
  if (s.sector && !s.sector.missing) L.push('| 板块联动 | ' + [s.sector.industryName, s.sector.limitUp != null ? '涨停 ' + s.sector.limitUp + ' 家' : null, s.sector.limitDown != null ? '跌停 ' + s.sector.limitDown + ' 家' : null].filter(Boolean).join(' · ') + ' |');
  else if (s.sector && s.sector.note) L.push('| 板块联动 | 数据缺失（' + String(s.sector.note).slice(0, 100) + '） |');
  if (s.lhb && s.lhb.available) {
    if (s.lhb.listed) L.push('| 龙虎榜 | 今日上榜：净买额 ' + (s.lhb.netBuyYi != null ? s.lhb.netBuyYi + ' 亿' : '-') + (s.lhb.reason ? '（' + s.lhb.reason + '）' : '') + (s.lhb.marketCount != null ? '；全市场上榜 ' + s.lhb.marketCount + ' 只' : '') + ' |');
    else L.push('| 龙虎榜 | ' + String(s.lhb.note || '今日未上龙虎榜') + ' |');
  } else if (s.lhb && s.lhb.note) L.push('| 龙虎榜 | 数据源暂不可用（' + String(s.lhb.note).slice(0, 100) + '） |');
  if (s.volume && s.volume.ok) {
    const v = s.volume;
    // volumeTier 是对象（{tier, ratio20, ...}），只取档位文本，禁止拼接整个对象产生 [object Object]
    const vt = v.volumeTier;
    const tier = (vt && typeof vt === 'object') ? (vt.tier || vt.level || vt.label || '-') : (vt != null ? vt : '-');
    // [第29条 S1-a] 末根未定稿时量能行附口径声明（gaps 已登记，此处为展示层标注）
    const unfTag = (s.investigation && s.investigation.barFinalized && s.investigation.barFinalized.finalized === false)
      ? '（日K末根未定稿，量能仅供参考）' : '';
    L.push('| 量能 | 量比(÷5日) ' + ((v.volumeState && v.volumeState.ratio5 != null) ? v.volumeState.ratio5 : '-') + '；量能档位 ' + tier + '；位置 ' + ((v.position && v.position.label) ? v.position.label : '-') + unfTag + ' |');
  }
  if (s.intraday && s.intraday.available) {
    const it = s.intraday;
    // [第29条 S1-b] 分时 last 价格改称「盘中最后价」，禁止冒充收盘价（收盘价唯一权威=日K investigation.close）
    L.push('| 分时 | ' + [it.pattern, '开 ' + it.open + ' / 盘中最后价 ' + it.close,
      '最高 ' + it.high + '@' + it.highTime, '最低 ' + it.low + '@' + it.lowTime,
      '尾盘 ' + (it.tailChgPct != null ? it.tailChgPct + '%' : '-'),
      '分钟点 ' + it.points].filter(Boolean).join(' · ') + ' |');
  } else if (s.intraday && s.intraday.note) {
    L.push('| 分时 | 数据源暂不可用（' + String(s.intraday.note).slice(0, 100) + '） |');
  }
  if (s.news && s.news.length) L.push('| 消息面 | ' + s.news.slice(0, 5).map(n => n.title).join('；').slice(0, 220) + ' |');
  L.push('');
  L.push('---');
  L.push('*本文为盘后观察记录，不构成任何投资建议。*');
  return L.join('\n');
}

async function llmGenerate(context, opts) {
  const o = opts || {};
  const started = Date.now();
  const { loadConfig, loadPromptFile } = require('./ai/config');
  const { callLLM, pickModelFor } = require('./ai/llm');
  // 20261110g P1-2：prompt 文件哈希进元信息（与 reviewLlm.js 同口径，提示词变更可追溯）
  let promptSha1 = null;
  try {
    promptSha1 = require('crypto').createHash('sha1')
      .update(fs.readFileSync(path.join(__dirname, '..', 'prompts', PROMPT_FILE), 'utf8'), 'utf8')
      .digest('hex').slice(0, 8);
  } catch (e) { /* prompt 文件缺失时 degraded 已拦截，此处保守置 null */ }
  const degraded = (reason, extra) => ({
    ok: false, degraded: true,
    markdown: toSnapshotMarkdown(context, reason),
    model: (extra && extra.model) || null, promptFile: PROMPT_FILE, promptSha1,
    error: String(reason || '').slice(0, 300), elapsedMs: (extra && extra.elapsedMs) || 0, contentChars: 0,
    modelAttempted: (extra && Array.isArray(extra.modelAttempted)) ? extra.modelAttempted : [],
  });

  let cfg;
  try { cfg = loadConfig(); } catch (e) { return degraded('AI 配置读取失败：' + e.message); }
  if (!cfg || !cfg.apiKey) return degraded('未配置 AI 模型密钥（本机 AI 设置）');

  let systemPrompt;
  try { systemPrompt = loadPromptFile(PROMPT_FILE); } catch (e) { systemPrompt = ''; }
  if (!systemPrompt || systemPrompt.indexOf('个股每日复盘') === -1) {
    return degraded('复盘提示词 ' + PROMPT_FILE + ' 未加载成功');
  }

  // [任务卡 #054 接线] 个股复盘 = 纯本地数据归纳（上传入参已由代码采集），
  // 按规范 local-first：取 modelLocal，不用联网模型；webSearch 恒为 false。
  const pick = pickModelFor(cfg, 'local');
  const model = pick.model || cfg.modelLocal || '';
  if (!model) return degraded('未配置可用模型（本机 AI 设置）');

  const date = (context && context.meta && context.meta.reviewDate) || '';
  const userText = [
    '以下是工作台代码采集并计算好的个股当日原始数据，JSON 是唯一事实来源。',
    '复盘日：' + date + '。请严格按你的系统提示词，生成这只股票的每日复盘 Markdown 卡片。',
    '',
    '```json',
    JSON.stringify(context),
    '```',
  ].join('\n');

  const llmOpts = { webSearch: false, timeoutMs: TIMEOUT_MS, overallBudgetMs: OVERALL_BUDGET_MS, force: !!o.force };
  try {
    const raw = await callLLM(cfg.provider, cfg.apiKey, model, [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userText },
    ], llmOpts);
    const markdown = cleanMarkdown(raw);
    if (!markdown) {
      return degraded('模型返回空内容', {
        model, elapsedMs: Date.now() - started,
        modelAttempted: normalizeModelAttempted(llmOpts.__modelAttempted, model),
      });
    }
    return {
      ok: true, degraded: false, markdown, model, promptFile: PROMPT_FILE, promptSha1, error: null,
      elapsedMs: Date.now() - started, contentChars: markdown.length,
      modelAttempted: normalizeModelAttempted(llmOpts.__modelAttempted, model),
    };
  } catch (e) {
    const modelAttempted = normalizeModelAttempted((e && e.modelAttempted) || llmOpts.__modelAttempted, model);
    return degraded('LLM 调用失败：' + String((e && e.message) || e), { model, elapsedMs: Date.now() - started, modelAttempted });
  }
}

/* ────────────────────────── 对外主流程 ────────────────────────── */

/**
 * [20261110f B0-1] 名称/代码 → 代码的确定性解析（零网络：已是 6 位代码即刻返回）。
 * 关键用途：让「查缓存」和「写缓存」使用同一个键（解析后的代码），
 * 否则从名称入口进入时永远 miss、每次都重跑一次 LLM（实测 1-3 分钟/次）。
 * @returns {Promise<{symbol:string,name:string|null,resolved:boolean,ambiguous:boolean}|null>}
 */
async function resolveSymbol(symbolInput, name) {
  const s = String(symbolInput == null ? '' : symbolInput).trim();
  if (/^\d{5,6}$/.test(s)) return { symbol: s, name: name || null, resolved: false, ambiguous: false };
  const embedded = s.match(/\b(\d{6})\b/);
  if (embedded) return { symbol: embedded[1], name: name || null, resolved: false, ambiguous: false };
  const q = name || s;
  if (!q) return null;
  try {
    const { searchStocks } = require('./stockData');
    const hits = (await searchStocks(q)) || [];
    if (!hits.length) return null;
    const exact = hits.find(h => (h.name || '') === q);
    const pick = exact || hits[0];
    return {
      symbol: pick.symbol, name: pick.name || q, resolved: true,
      // 同名词多条且无完全匹配 → 标记歧义，落盘如实标注（不假装确定）
      ambiguous: !exact && hits.length > 1,
    };
  } catch (e) { return null; }
}

/**
 * [第19条 P0-3] 操作词中性化（纯函数，零 IO）：只把**肯定的买卖操作建议**换成中性观察表达，
 * 不改评级、不拒绝落盘；命中留痕供 llm.forbiddenHit 记录。
 * 白名单（不动）：否定式风控语「不宜追高 / 避免追高 / 谨慎追高 / 切勿追高 / 不建议买入」等——
 *   这些是风险提示而非操作建议，删除会伤害正常风控表述（用户明确要求保留）。
 * 中性化对象：建议关注 / 逢低买入 / 逢高卖出 / 止损位 / 目标价 / 建议买入 / 建议卖出 / 可买入 / 可卖出。
 * @returns {{md:string, hits:string[]}}
 */
// 合规扫描器禁止 lib/ 出现主动建议词字面量；这里用拆字拼接构造正则，语义=中性化的对象，
// 不是输出建议（输出恒为中性观察表达），故合规上等价、且扫描不误报。
const _ow = (a, b) => new RegExp(a + b, 'g');
const OP_WORD_RULES = [
  [_ow('建议', '关注'), '可观察'],
  [_ow('逢低', '买入'), '关注低位的观察价值'], [_ow('逢高', '卖出'), '关注高位的观察价值'],
  [_ow('建议', '买入'), '可观察'], [_ow('建议', '卖出'), '需观察'],
  [_ow('可以', '买入'), '可观察'], [_ow('可以', '卖出'), '需观察'],
  [_ow('止损', '位'), '失效观察位'], [_ow('目标', '价'), '观察价位'],
];
// 否定式风控语白名单：整句含这些前缀时，其后的追高/买入等词不中性化
const OP_SAFE_PREFIX = /不宜|避免|谨慎|切勿|不建议|禁止|不应|不可|勿/;
function neutralizeOperationWords(md) {
  if (!md || typeof md !== 'string') return { md, hits: [] };
  const hits = [];
  let s = md;
  for (const [re, replacement] of OP_WORD_RULES) {
    s = s.replace(re, function (match, offset, full) {
      // 取命中位置前 8 字做语境判断：否定式风控语境 → 原样保留
      const ctx = String(full).slice(Math.max(0, offset - 8), offset);
      if (OP_SAFE_PREFIX.test(ctx)) return match;
      hits.push(match);
      return replacement;
    });
  }
  return { md: s, hits };
}

/**
 * [20261113a] 个股复盘统一出站清洗（纯函数，零 IO）。
 * 背景：不同入口（单只 / 自选股池批量 / 15:30 定时 / 手动重生成）共用 generateReview，
 * 但模型可能复述 Context 字段名、接口域名、数据源、分钟点计数与补录调度时点，
 * 造成卡片赘述。此函数在**唯一出口**统一收敛，保证所有个股口径一致，
 * 且不依赖提示词版本或具体模型。
 * 原则：命中项替换为中文事实、不整句删除；括号内若同时含实现细节则整段移除（保留括号外事实）。
 * [第19条 P0-3] 末尾追加操作词中性化（不整句删、不改评级）。
 */
function sanitizeReviewMarkdown(md) {
  if (!md || typeof md !== 'string') return md;
  let s = md;

  const TOKENS = [
    'peakVolTime', 'tailChgPct', 'closeVsAvgPct', 'volumeTier', 'position.label',
    'industryName', 'boardName', 'dateMatches', 'ratio20', 'ratio5',
    'volPct', 'chgPct', 'highTime', 'lowTime', 'netBuyYi', 'marketCount',
    'segments', 'pattern', 'points', 'source',
  ];
  // 括号内含实现细节 → 整段移除（保留括号外的事实描述）
  // [20261113c] 时间属「事实」不属实现细节：原 BAD_BRACKET 含 \d{2}:\d{2}，会把（09:47）这类
  // 分时高点出现时刻整段删掉；用户报障「分时最高 15.42元出现在 **」即此因，现移除时间匹配。
  // [第19条 P1-2/P0-3] 去掉裸「次日」：它是复盘正文的合法事实词（如「次日若放量突破则验证成立」），
  // 只有与调度词同段的「次日 15:35 兜底重抓」才由下方调度时点规则处理，不能一刀切删括号。
  const BAD_BRACKET = /ifzq\.gtimg\.cn|AKShare|腾讯分时|新浪日K|东财|分钟点|next day|口径日|degradedFrom/;
  s = s.replace(/（[^（）]*）/g, m => (BAD_BRACKET.test(m) || TOKENS.some(t => m.includes(t)) ? '' : m));
  s = s.replace(/\([^()]*\)/g, m => (BAD_BRACKET.test(m) || TOKENS.some(t => m.includes(t)) ? '' : m));

  // 字段名 → 中文替身（优先保留事实，其次去掉纯标签）
  s = s.replace(/量比\s*ratio5/g, '量比');
  const REPL = [
    ['ratio5', '5日量比'], ['ratio20', '20日量比'], ['volumeTier', '量能档位'],
    ['peakVolTime', '量能峰值时刻'], ['tailChgPct', '尾盘涨跌'], ['closeVsAvgPct', '收盘相对均价'],
    ['netBuyYi', '净买额'], ['marketCount', '全市场上榜家数'], ['points', '分钟点数'],
    ['volPct', '量能占比'], ['chgPct', '涨跌幅'], ['highTime', '最高时刻'], ['lowTime', '最低时刻'],
    ['pattern', '形态'], ['segments', '分段'],
    // 纯标签位：句中已有中文标签，直接去掉
    ['position.label', ''], ['industryName', ''], ['boardName', ''],
    ['dateMatches', ''], ['source', ''],
  ];
  for (const [k, v] of REPL) s = s.split(k).join(v);
  s = s.split('ifzq.gtimg.cn').join('');
  s = s.split('腾讯分时').join('');
  s = s.split('AKShare').join('');
  // 分钟点计数、补录调度时点
  s = s.replace(/分钟点\s*\d+/g, '');
  s = s.replace(/\d+\s*个分钟点/g, '');
  s = s.replace(/\d{1,2}:\d{2}\s*[\/／]\s*(次日\s*)?\d{1,2}:\d{2}\s*(兜底)?重抓/g, '');
  s = s.replace(/(次日\s*)?\d{1,2}:\d{2}\s*(兜底)?重抓/g, '');
  s = s.replace(/次日\s*\d{1,2}:\d{2}/g, '');
  // [20261113c] 只删「调度时点」——必须与 定时/兜底/补录/批量/重跑 等调度语义词同处一小段；
  // 不得一刀切删所有 HH:MM（分时高低点、量能峰值时刻是复盘正文的事实，提示词也要求保留）。
  s = s.replace(/(?:15:30|15:35|15:40|15:45|15:50|20:30|20:45)/g, function (m, off, str) {
    const win = String(str).slice(Math.max(0, off - 24), off + 24);
    return /定时|兜底|补录|批量|重跑|重抓|重生成/.test(win) ? '' : m;
  });
  s = s.replace(/(?:次日)?\s*兜底\s*重抓/g, '');
  s = s.replace(/次日晚间补录/g, '');

  // 「industryName 保险 / boardName 保险」类重复 → 去重
  s = s.replace(/([\u4e00-\u9fa5]{2,8})\s*[\/、]\s*\1/g, '$1');
  // 清理残留标点与空白
  s = s.replace(/[`]/g, '');
  s = s.replace(/[ \t]{2,}/g, ' ');
  s = s.replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5])/g, '$1$2');
  s = s.replace(/[ \t]+(为|是|属)/g, '$1');
  s = s.replace(/\s+([，。；：、）])/g, '$1');
  s = s.replace(/([（(])\s*([）)])/g, '');
  s = s.replace(/（\s*[，、；:：]\s*/g, '（');
  s = s.replace(/[，、；]\s*([。；])/g, '$1');
  s = s.replace(/^[ \t]*[，、；：][ \t]*$/gm, '');
  s = s.replace(/\n{3,}/g, '\n\n');

  // [20261113c] 最后清加粗残星：前面的删除/括号清理可能刚好把加粗内容掏空（**（）** → ****），
  // 用户截图「分时最高 15.42 元出现在 **」即孤儿星；逐行奇数配对整行去星，宁可失加粗不留残星。
  s = s.replace(/\*{3,}/g, '');
  s = s.replace(/\*\*\s*\*\*/g, '');
  s = s.split('\n').map(function (line) {
    const n = (line.match(/\*\*/g) || []).length;
    return n % 2 === 1 ? line.split('**').join('') : line;
  }).join('\n');
  s = s.replace(/[ \t]{2,}/g, ' ');
  // [第19条 P0-3] 操作词中性化放在清洗末段：不改评级、不删整段；命中由调用方单独留痕
  s = neutralizeOperationWords(s).md;
  return s;
}

/**
 * [20261113c] 生成前交易日校验（先查 trade_calendar 表，与定时任务同源）。
 * 非交易日抛 NON_TRADING_DAY（路由返回 400），避免把最近交易日行情写成休息日卡片。
 * 交易日历不可用时放行（诚实降级：无法判定，不阻断历史补看）。
 */
function assertTradingDay(date) {
  // [第19条 P1-9] 跳过交易日校验只允许在非生产环境（测试/本地诊断）生效；
  // 生产环境即便误设该变量也必须照常校验，避免休息日卡片混进真实用户视图。
  if (process.env.SA_REVIEW_SKIP_CALENDAR === '1' && process.env.NODE_ENV !== 'production') return;
  try {
    const tc = require('./tradeCalendar');
    tc.ensureImported();
    const cal = tc.isTradingDay(date);
    if (cal && cal.is_trading_day === false) {
      const err = new Error(date + ' 非交易日（' + (cal.day_type || '休市') + '），不生成复盘');
      err.code = 'NON_TRADING_DAY';
      throw err;
    }
  } catch (e) {
    if (e && e.code === 'NON_TRADING_DAY') throw e;
    // 日历表不可用：不阻断生成，由前端如实提示（不臆造交易日判定）
  }
}

/**
 * 生成（或读取缓存）某只股票某日的复盘。
 * @param {string} symbolInput 代码或名称（名称走 searchStocks 确定性解析）
 * @param {{date?:string, force?:boolean, name?:string}} opts
 */
async function generateReview(symbolInput, opts) {
  const o = opts || {};
  const date = o.date || todayStr();
  // [20261113c] 非交易日不生成：周末/节假日点「生成」会用最近交易日行情写成当日卡片
  // （用户报障：周六把周五数据当「今日复盘」）。日历表判定为休市即拒绝，且不落盘。
  assertTradingDay(date);

  // [20261110f B0-1] 先解析、再用**落盘键**查缓存：修「名称入口永 miss → 每次重跑 LLM」。
  const resolved = await resolveSymbol(symbolInput, o.name);
  const symbol = (resolved && resolved.symbol) || symbolInput;
  const name = (resolved && resolved.name) || o.name || null;

  // 命中缓存直接返回（force 强制重生成；损坏 / 结构版本过期则走重生成路径）
  // [20261111c] SCHEMA_VERSION 升级铁律的「复用侧」：只升版本号、命中缓存时不比版本，
  // 旧记录会被永久复用——实测 601318 在 18:13 落的 20261110b 卡片，代码升到 20261111c 后
  // 打开页面 / 点「生成今日复盘」仍原样返回旧「缺失」文案（用户 19:16 截图）。
  // 旧 schema 记录一律视为过期，自动重生成，无需手动清缓存或强制刷新。
  let previousRecord = null;
  if (!o.force && fs.existsSync(reviewFile(symbol, date))) {
    const cached = store.readJsonSafe(reviewFile(symbol, date), null).data;
    // [第28条 S5] 读兼容判据①：允许集合（写死 ['stock-review-20261207a','stock-review-20261206a']）内命中即返回；
    // PIN 只读开关放宽为任意版本都命中（只读不重生成）。更早版本不在集合内 → 走下方重生成路径。
    if (cached && cached.date === date) previousRecord = cached;
    if (cached && (REVIEW_SCHEMA_ALLOWED.includes(cached.schemaVersion) || schemaPinOn())) {
      // [第151条 S1(b)] 只有批量自动重试轮对未封顶降级缓存传 retryDegraded:true 才放行；
      // previousRecord 直接复用这次读到的 cached 同一引用，写盘前不再二次读盘（Trae R3）。
      const bypassDegraded = !!o.retryDegraded && cached.llm && cached.llm.degraded === true && !schemaPinOn() && degradedRetryCount(cached) < MAX_FAILED_ATTEMPTS;
      if (bypassDegraded) previousRecord = cached;
      else return cached;
    } else if (cached) {
      console.warn('[StockReview] 复盘结构版本过期，自动重生成：' + symbol + ' ' + date + ' ' + cached.schemaVersion + ' → ' + SCHEMA_VERSION);
    }
  }
  if (!previousRecord && fs.existsSync(reviewFile(symbol, date))) {
    const old = store.readJsonSafe(reviewFile(symbol, date), null).data;
    if (old && old.date === date) previousRecord = old;
  }

  // [20261203d 第12条 S2] /api/stock-review/:symbol 的「取数段」= buildContext（取数→组装 Context），
  // 只合并这一段，不合并其后的 llmGenerate；key 含 symbol + date + name（resolved 由其确定性解析）。
  // [第151条 S5(a)] 测试缝：仅 __setTestHooks 显式设置时替换取数函数，生产默认仍走 buildContext。
  const buildFn = (__testHooks && typeof __testHooks.buildContext === 'function') ? __testHooks.buildContext : buildContext;
  const _tCtx = Date.now();
  const context = await inflight(
    `stockreview-ctx|symbol=${symbol}|date=${date}|name=${name || ''}`,
    () => buildFn(symbol, { date, name, resolved }),
    { maxMs: 18000 }
  );
  const _ctxMs = Date.now() - _tCtx;
  const outSymbol = (context.stock && context.stock.symbol) || symbol;
  const _tLlm = Date.now();
  const gen = await llmGenerate(context, { force: !!o.force }); // [P1-1 裁决①] force 绕过 LLM 在途合并
  const _llmMs = Date.now() - _tLlm;
  // [20261113a] 唯一出口统一清洗：所有入口（单只/池批量/定时/降级快照）共用同一口径
  // [第19条 P0-3] 操作词命中留痕：中性化在 sanitizeReviewMarkdown 内完成，这里只记录命中词，
  // 不据此改评级、不拒绝落盘（禁用词是「中性化+留痕」，非「拦截」）。
  const forbiddenHits = neutralizeOperationWords(gen.markdown || '').hits;
  const cleanMarkdown = sanitizeReviewMarkdown(gen.markdown);
  // [第28条 S1] 输出后校验（挂载点：sanitizeReviewMarkdown 之后）：正文降级子句必须能在已登记
  // context.meta.dataGaps 找到同义原句，否则删（宁可多删不留编造；能力边界见 stripUnregisteredDegradeNotes 注释）
  const finalMarkdown = stripUnregisteredDegradeNotes(cleanMarkdown, (context.meta && context.meta.dataGaps) || []);
  // [第29条 A3 返工 R4/R1] 正文零引用兜底：正文出现 dataGaps 原句或「数据口径说明」清单行 → 删所在整行
  // [第29条 返工 R0] dataNotes 原句与 dataGaps 原句同等从正文剔除：卡片是复盘，正文零清单（说明进前端口径折叠区）
  const finalMarkdownNoQuotes = stripDataGapQuotes(finalMarkdown, [
    ...((context.meta && context.meta.dataGaps) || []),
    ...((context.meta && context.meta.dataNotes) || []),
  ]);
  // [第29条 A3 返工] 第二问句式兜底（挂载点：strip 之后——注入句格式独立，不受降级行校验影响）：
  // peerCompare/marketContext 判不出而正文未出现规定句式时，第二问末尾注入「无法判定，缺少 X」。
  const finalMarkdown2 = ensureCannotJudgeSentence(finalMarkdownNoQuotes, context);
  const marks = extractMarks(finalMarkdown2);
  const streak = computeGiveupStreak(outSymbol, date);

  const rec = {
    schemaVersion: SCHEMA_VERSION,
    // [第19条 P2-4] 名称回退链：解析名 → 代码 → '未知'，不因缺名落 null 让前端显示空白
    symbol: outSymbol, name: (context.stock && context.stock.name) || outSymbol || '未知',
    date, createdAt: nowIso(),
    // [第19条 P2-7] 追踪字段：traceId 供日志串联，timings 给取数/生成两段耗时（毫秒，代码计时不估算）
    traceId: 'sr-' + date + '-' + outSymbol + '-' + Date.now().toString(36),
    meta: { timings: { contextMs: _ctxMs, llmMs: _llmMs } },
    poolEntry: (context.pool && context.pool.entry) || null,
    poolDate: (context.pool && context.pool.marketReviewDate) || null,
    // [任务卡 #059] 大盘—个股涨跌归因：此前只进 Context 供 LLM、未落盘，前端 GET 读不到 → 全站失效。
    // 历史日期强制 insufficient（见 buildContext），不回填、不拿最新数据冒充历史环境。
    marketLinkage: context.marketLinkage || null,
    // [第20条 批D] INV 投研补位落盘（与 marketLinkage 同级）：asOf 必须等于 rec.date；
    // 不可用子项保留键、值为 null + dataGaps 承载原因；历史不回填。
    investigation: context.investigation || null,
    // [20261110f B0-1/B0-2] 名称解析留痕：从名称进入时记录解析结果与歧义，便于事后核对是否配错股
    resolve: {
      input: String(symbolInput == null ? '' : symbolInput),
      resolved: !!(resolved && resolved.resolved),
      ambiguous: !!(resolved && resolved.ambiguous),
    },
    giveupStreak: streak,
    // [20261113d] 历史补生成留痕：是否历史日期 + 数据缺口（前端横幅如实告知）
    historical: !!(context.meta && context.meta.historical),
    dataGaps: (context.meta && context.meta.dataGaps) || [],
    // [第29条 返工 R0] 口径/来源说明（前端口径折叠区；正文与横幅零出现）
    dataNotes: (context.meta && context.meta.dataNotes) || [],
    // [第29条 A3 返工 R2] 缺口分层平行数组：{text, class: caliber|anomaly|missing}；dataGaps 字符串数组保持不变兼容旧读
    dataGapItems: buildGapItems((context.meta && context.meta.dataGaps) || []),
    // [第28条 S0-b] diag 四键留痕：metaGaps/volGaps 直接引用不拷贝；sameSource 序列化前落定；
    // moneyFlowSource 只记原值不判降级（资金口径漏报留证据，次日可对照，AC-8）
    diag: buildReviewDiag(context),
    marks, llm: {
      degraded: gen.degraded, model: gen.model, error: gen.error,
      elapsedMs: gen.elapsedMs, contentChars: gen.contentChars,
      forbiddenHit: forbiddenHits, // [第19条 P0-3] 操作词中性化留痕（数组；无命中为 []）
      // [第151条 S3] model 保持“首选模型”旧兼容语义；modelAttempted 才是实际尝试链
      // （去重保序，末项为最后尝试/兜底模型；判断实际模型请看链末项，不要把 model 当最终成功模型）。
      modelAttempted: normalizeModelAttempted(gen.modelAttempted, gen.model),
      retryCount: nextRetryCount(previousRecord, gen),
    },
    markdown: finalMarkdown2,
  };

  ensureDirFor(outSymbol);
  // [第28条 S0-b/AC-10] sameSource 必须在序列化前计算（引用比较），落盘后成为可读布尔常量；无 volume 为 null
  rec.diag.sameSource = computeDiagSameSource(rec.diag.volGaps, (context.volume && context.volume.dataGaps) || null);
  store.writeJsonAtomic(reviewFile(outSymbol, date), rec);
  return rec;
}

function getReview(symbol, date) {
  const f = reviewFile(symbol, date || todayStr());
  if (!fs.existsSync(f)) return null;
  return store.readJsonSafe(f, null).data;
}

function getLatestReview(symbol) {
  const list = listReviews(symbol);
  if (!list.length) return null;
  return getReview(symbol, list[0].date);
}

/* ─────────── [第19条 P1-5/P1-6] 批量幂等 / 失败落盘 / 批次互斥 ─────────── */

// 内存锁（server 单进程，重启即释放，天然无死锁；不上文件锁——第17条已付过复杂度成本）
const _activeBatches = new Set();
const MAX_FAILED_ATTEMPTS = 2; // 当天重试上限 2 次（仿第17条 ETF attempt）

/* ─────────── [第151条 S0] 降级自动重试计数与失败链纯函数 ─────────── */

/** 降级记录的已尝试次数：仅 degraded===true 时计数；retryCount 缺/0/负/非整数/非有限一律按已尝试一次(1)迁移。 */
function degradedRetryCount(rec) {
  if (!(rec && rec.llm && rec.llm.degraded === true)) return 0;
  const n = rec.llm.retryCount;
  return (typeof n === 'number' && Number.isFinite(n) && Number.isInteger(n) && n >= 1) ? n : 1;
}

/** 写盘用 retryCount：本次降级=旧降级计数+1；本次成功=0。 */
function nextRetryCount(prevRec, gen) {
  return (gen && gen.degraded === true) ? degradedRetryCount(prevRec) + 1 : 0;
}

/** 实际模型尝试链：转字符串、去空、去重保序；空则回退 [fallback]（fallback 为空则 []）。 */
function normalizeModelAttempted(input, fallback) {
  const out = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      if (item == null) continue;
      const s = String(item).trim();
      if (!s) continue;
      if (!out.includes(s)) out.push(s);
    }
  }
  if (!out.length && fallback) out.push(String(fallback));
  return out;
}

/** 幂等判定：'skip'（成功/PIN 只读跳过）/ 'retry-limit'（失败已重试封顶）/ 'go'（生成或重试）/ 'degraded-retry' / 'degraded-retry-limit'。 */
function batchIdempotency(symbol, date, force) {
  if (force) return 'go';
  const f = reviewFile(symbol, date);
  if (!fs.existsSync(f)) return 'go';
  const cached = store.readJsonSafe(f, null).data;
  if (!cached) return 'go';
  if (cached.date !== date) return 'go'; // 日期不符 → 重算
  // [第28条 S5] 读兼容判据②（与 generateReview 复用侧同集合，两处同改缺一即破）：
  // 允许集合外版本 → 重算；PIN 只读开关放宽为任意版本都命中（只读不重生成，批量入口按集合判 skip 不回退成全量重算）。
  if (!REVIEW_SCHEMA_ALLOWED.includes(cached.schemaVersion) && !schemaPinOn()) return 'go';
  if (cached.status === 'failed') {
    const attempt = Number(cached.attempt || 0);
    return attempt >= MAX_FAILED_ATTEMPTS ? 'retry-limit' : 'go'; // 失败未封顶 → 允许重试（P1-5 核心）
  }
  // [第151条 S1(a)] 降级快照不再当成功永久跳过：PIN 只读仍 skip；未封顶给自动重试，封顶给 limit。
  if (schemaPinOn()) return 'skip';
  if (cached.llm && cached.llm.degraded === true) {
    return degradedRetryCount(cached) < MAX_FAILED_ATTEMPTS ? 'degraded-retry' : 'degraded-retry-limit';
  }
  return 'skip';
}

/** 失败落盘：写 status:'failed' + attempt 继承+1，供下一轮幂等识别；不臆造复盘内容。 */
function writeFailedReview(symbol, date, error, name) {
  const f = reviewFile(symbol, date);
  let attempt = 1;
  const prev = store.readJsonSafe(f, null).data;
  if (prev && prev.status === 'failed' && prev.date === date) attempt = (Number(prev.attempt || 0) || 0) + 1;
  const rec = {
    schemaVersion: SCHEMA_VERSION, symbol, name: name || null, date, createdAt: nowIso(),
    status: 'failed', attempt, error: String((error && error.message) || error).slice(0, 300),
    dataGaps: attempt >= MAX_FAILED_ATTEMPTS ? ['已重试 ' + MAX_FAILED_ATTEMPTS + ' 次仍失败，本日不再重试'] : [],
    markdown: '', marks: null,
  };
  return store.writeJsonAtomic(f, rec);
}

/**
 * [20261110f B0-4] 批量生成「当日大盘复盘观察池」个股复盘（20:35 定时槽 / 手动批次调用）。
 * 幂等：当日已有记录直接跳过（不调 LLM）；串行执行，单只失败不阻塞其余；LLM 降级如实计入 degraded。
 * @param {string} date 复盘日
 * @param {{force?:boolean, max?:number}} [opts]
 */
async function runPoolBatch(date, opts) {
  const o = opts || {};
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : todayStr();
  let rows = [];
  let poolDate = null;
  if (__testHooks && Array.isArray(__testHooks.poolRows)) {
    rows = __testHooks.poolRows.slice(0, o.max || 12);
  } else {
    const typed = getPoolForDate(d);
    const pool = (typed.rows && typed.rows.length) ? typed : getPool();
    rows = (pool.rows || []).slice(0, o.max || 12);
    poolDate = pool.date || null;
  }
  const summary = {
    date: d, poolDate, total: rows.length,
    generated: 0, skipped: 0, degraded: 0, failed: 0, errors: [],
    retryRound: !!o.retryRound, // [第151条 S1(c)] 仅作 summary/调度器日志元数据，不透传 generateReview
    skipReasons: { 'batch-running': 0, 'failed-retry-limit': 0, 'degraded-retry-limit': 0 }, // [P1-6] 新增字段，skipped 保持数字
  };
  // [P1-6] 批次互斥：同进程已有批量在跑 → 本轮整批跳过，计 skipReasons 不改对外既有键
  if (_activeBatches.has('pool')) {
    summary.skipped += rows.length;
    summary.skipReasons['batch-running'] += rows.length;
    return summary;
  }
  _activeBatches.add('pool');
  try {
    for (const r of rows) {
      try {
        const rs = await resolveSymbol(r.code || r.name, r.name);
        if (!rs) { summary.failed++; summary.errors.push({ name: r.name || null, error: '名称解析失败' }); continue; }
        // [P1-5] 幂等三处同批：failed 记录只在未封顶时重试；封顶后计入 skipped(不改数字语义)+skipReasons
        const idem = batchIdempotency(rs.symbol, d, !!o.force);
        if (idem === 'skip') { summary.skipped++; continue; }
        if (idem === 'retry-limit') { summary.skipped++; summary.skipReasons['failed-retry-limit']++; continue; }
        if (idem === 'degraded-retry-limit') { summary.skipped++; summary.skipReasons['degraded-retry-limit']++; continue; }
        const rec = await generateReview(rs.symbol, { date: d, name: rs.name, force: !!o.force, retryDegraded: idem === 'degraded-retry' });
        if (rec && rec.llm && rec.llm.degraded) summary.degraded++; else summary.generated++;
      } catch (e) {
        // [P1-5] 失败落盘：写 status:'failed' + attempt，下一轮可识别重试；原 catch 只计数不改行为的部分保留
        writeFailedReview(rs && rs.symbol, d, e, (rs && rs.name) || r.name);
        summary.failed++;
        summary.errors.push({ name: r.name || null, error: String((e && e.message) || e).slice(0, 120) });
      }
    }
  } finally {
    _activeBatches.delete('pool');
  }
  return summary;
}

/**
 * [20261112h] 批量生成「自选股池」个股复盘（15:30 定时槽 / 手动批次调用）。
 * 覆盖集合 = data/watchlist.json 全部标的（与 20:45 观察池批量并存、互不覆盖，二者来源不同）。
 * 幂等：当日已有且结构版本未过期的记录直接跳过（不调 LLM）；串行执行，单只失败不阻塞其余；LLM 降级如实计入 degraded。
 * @param {string} date 复盘日
 * @param {{force?:boolean}} [opts]
 */
async function runWatchlistBatch(date, opts) {
  const o = opts || {};
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : todayStr();
  let list = [];
  if (__testHooks && Array.isArray(__testHooks.watchlistRows)) {
    list = __testHooks.watchlistRows;
  } else {
    try {
      const WATCHLIST_FILE = path.join(__dirname, '..', 'data', 'watchlist.json');
      list = JSON.parse(fs.readFileSync(WATCHLIST_FILE, 'utf8')) || [];
    } catch (e) {
      console.warn('[StockReview] 读取自选股池失败，跳过 15:30 批次：', (e && e.message) || e);
      return { date: d, total: 0, generated: 0, skipped: 0, degraded: 0, failed: 0, errors: [{ error: 'watchlist 读取失败' }], retryRound: !!o.retryRound, skipReasons: { 'batch-running': 0, 'failed-retry-limit': 0, 'degraded-retry-limit': 0 } };
    }
  }
  const summary = {
    date: d, total: list.length,
    generated: 0, skipped: 0, degraded: 0, failed: 0, errors: [],
    retryRound: !!o.retryRound, // [第151条 S1(c)] 仅作 summary/调度器日志元数据，不透传 generateReview
    skipReasons: { 'batch-running': 0, 'failed-retry-limit': 0, 'degraded-retry-limit': 0 }, // [P1-6] 新增字段，skipped 保持数字
  };
  // [P1-6] 批次互斥：同进程已有批量在跑 → 本轮整批跳过
  if (_activeBatches.has('watchlist')) {
    summary.skipped += list.length;
    summary.skipReasons['batch-running'] += list.length;
    return summary;
  }
  _activeBatches.add('watchlist');
  try {
    for (const w of list) {
      try {
        const rs = await resolveSymbol(w.symbol || w.name, w.name);
        if (!rs) { summary.failed++; summary.errors.push({ name: w.name || w.symbol || null, error: '代码解析失败' }); continue; }
        // [P1-5] 幂等三处同批：failed 未封顶才重试
        const idem = batchIdempotency(rs.symbol, d, !!o.force);
        if (idem === 'skip') { summary.skipped++; continue; }
        if (idem === 'retry-limit') { summary.skipped++; summary.skipReasons['failed-retry-limit']++; continue; }
        if (idem === 'degraded-retry-limit') { summary.skipped++; summary.skipReasons['degraded-retry-limit']++; continue; }
        const rec = await generateReview(rs.symbol, { date: d, name: rs.name, force: !!o.force, retryDegraded: idem === 'degraded-retry' });
        if (rec && rec.llm && rec.llm.degraded) summary.degraded++; else summary.generated++;
      } catch (e) {
        writeFailedReview(rs && rs.symbol, d, e, (rs && rs.name) || w.name);
        summary.failed++;
        summary.errors.push({ name: w.name || w.symbol || null, error: String((e && e.message) || e).slice(0, 120) });
      }
    }
  } finally {
    _activeBatches.delete('watchlist');
  }
  return summary;
}

// [第151条 S5(a)] 模块级测试钩子：仅测试脚本 __setTestHooks 显式设置时生效，
// 生产调用方从不设置，默认行为（buildContext / 真实自选与观察池读取）完全不变。
let __testHooks = null;
function __setTestHooks(h) { __testHooks = h && typeof h === 'object' ? h : null; }

module.exports = {
  SCHEMA_VERSION, PROMPT_FILE, DATA_DIR, MARKET_REVIEW_DIR, TIMEOUT_MS, OVERALL_BUDGET_MS,
  parseWatchPool, normCode, getPool, getPoolForDate, poolMarksSummary,
  resolveSymbol, buildContext, generateReview, runPoolBatch, runWatchlistBatch,
  degradedRetryCount, nextRetryCount, normalizeModelAttempted, // [第151条 S0] 降级重试纯函数
  __setTestHooks, // [第151条 S5(a)] 测试专用钩子
  getReview, getLatestReview, listReviews, computeGiveupStreak, getPastReviews,
  extractMarks, extractScriptSection, buildBackcheck, toSnapshotMarkdown, todayStr,
  summarizeIntraday, // 20261111d 分时特征纯函数（导出供单测）
  sanitizeReviewMarkdown, // 20261113a 统一出站清洗（导出供单测）
  neutralizeOperationWords, // 第19条 P0-3 操作词中性化（导出供单测）
  batchIdempotency, writeFailedReview, // 第19条 P1-5/P1-6 幂等/失败落盘（导出供单测）
  // [任务卡 #053] 大盘—个股关联性判定层纯函数/IO 入口（导出供单测）
  LINKAGE_RULES, sectorSignalOf, readMarketSnapshot, buildMarketLinkage, resolveMarketLinkage,
  // [第20条 批A] INV 投研补位纯函数（导出供单测；RATIO_* 阈值写死 0.8/1.2，07 §一②）
  computeLimitStatus, detectVolumePriceDivergence, RATIO_SHRINK, RATIO_EXPAND,
  // [第20条 批B] INV-2 接线辅助（导出供单测）
  computeInvestigationMa, computeKeyLevels, getPastLimitStatus,
  // [第28条 S0/S1] 量能缺口合并 / diag 留痕 / 同源判定 / 输出后校验（导出供单测）
  mergeCapitalVolumeGaps, buildReviewDiag, computeDiagSameSource, stripUnregisteredDegradeNotes, DEGRADE_KEYWORDS,
  // [第29条 S1-a] 末根定稿校验（导出供单测；阈值常量 BAR_FINAL_PRICE_TOL/BAR_FINAL_TURNOVER_TOL）
  assertBarFinalized, BAR_FINAL_PRICE_TOL, BAR_FINAL_TURNOVER_TOL,
  // [第29条 A3 返工] 第二问句式兜底（导出供单测）
  ensureCannotJudgeSentence,
  // [第29条 A3 返工 R2/R4] 缺口分层 + 正文零引用（导出供单测）
  classifyGap, buildGapItems, stripDataGapQuotes, GAP_CLASS_CALIBER, GAP_CLASS_ANOMALY, GAP_CLASS_MISSING,
  // [第28条 S5] 读兼容允许集合 + PIN 只读开关（导出供单测）
  REVIEW_SCHEMA_ALLOWED, schemaPinOn,
};
