/**
 * 个股技术面分析 · 准确率检查（lib/techFaceJudgment.js · 20260914i）
 * --------------------------------------------------------------
 * 目的：给个股页「技术面分析」（价格行为推演）加入独立的事后验证与准确率统计。
 *
 * 与既有机制的关系（关键，避免重复计数）：
 *  · lib/sameDayJudgment.js 的 technicalShort 因子已把「短期方向」间接结算，
 *    但那是用「个股次日涨跌」验证的，属于**短期行情判断模块**的因子命中率。
 *  · 本模块是**技术面模块自身**的准确率：用「未来 5 个交易日累计涨跌」
 *    直接验证 priceAction.shortTerm.direction，口径与「技术面＝短线择时」的定位一致。
 *  · 两者**互不干扰**：本模块独立落盘 data/tech-face/，不读写 data/judgments/。
 *
 * 结算口径（经用户确认）：
 *  · shortTerm.direction ∈ 上行/下行/震荡偏上/震荡偏下/冲高回落/超跌反弹/震荡
 *      → 归一化为 涨/跌/震荡 三态
 *      → 第 HORIZON 个交易日收盘 vs 基准日收盘（默认 5 个交易日）
 *  · 命中判定复用 sameDayJudgment 同源语义：震荡＝实际涨跌绝对值 ≤ 容差；否则方向一致。
 *
 * 存储：data/tech-face/<symbol>.json —— 按**个股**聚合成一个数组文件，
 *       便于「该股技术面历史准确率」快速读取（个股样本天然稀疏，按日分文件会碎片化）。
 */

const fs = require('fs');
const path = require('path');

const { localDate, marketClosed } = require('./sameDayJudgment');
const { getHistoryDeep } = require('./stockData');
const { isTradingDay, nextTradingDay, previousTradingDay } = require('./cnTradingCalendar');
const lookahead = require('./lookahead');   // [20261110g P0-1] 结算侧前视审计
const baselines = require('./baselines');   // [20261110g P0-2] 三基准计算
const fsUtil = require('./fsUtil');

/**
 * 交易日历统一委托 lib/cnTradingCalendar（单一权威源，与 sameDayJudgment 共用同一份休市表），
 * 避免两套日历口径漂移。nextTradingDayHL 仅保留语义别名以兼容既有调用点；
 * 真实结算仍走腾讯前复权日 K 实跑（已自然排除节假日）。
 */
function nextTradingDayHL(dateStr) { return nextTradingDay(dateStr); }

/**
 * 向前推进 n 个交易日（跳过周末与 2026 法定节假日；与结算引擎“按真实 K 线计数”口径一致）。
 * 用于计算「真实验证目标日」= 基准日 + HORIZON 个交易日（20261002c 修复：此前 overdue 误用
 * base+1；20261002c-2 补强：此前仅跳过周末、未跳过法定节假日，导致长假期间误报过期）。
 */
function addTradingDays(startDate, n) {
  let d = startDate;
  for (let i = 0; i < n; i++) d = nextTradingDayHL(d);
  return d;
}

const DIR = path.join(__dirname, '..', 'data', 'tech-face');
const HORIZON = 5;              // 验证周期（交易日）
const FLAT_TOLERANCE = require('./taxonomy').FLAT_TOLERANCE_STOCK; // 「震荡」命中容差（%），与个股短期判断口径一致（P1-3 单源）
const MAX_KEEP = 500;           // 单股最多保留记录数（防止文件无限增长）
// [20261111a] techFace 记录结构版本：normalizeDir 口径变更（震荡偏上→涨/偏下→跌）时升版。
// 旧记录（无此字段或版本不等）由迁移脚本按 shortRaw 重算 shortDir/shortVerdict/correct。
const SCHEMA_VERSION = 'tf-20261111a';

function round(x, n = 2) { const p = Math.pow(10, n); return Math.round(x * p) / p; }
const ensureDir = () => fsUtil.ensureDirSafe(DIR);
function fileFor(symbol) { return path.join(DIR, String(symbol).replace(/[^0-9A-Za-z]/g, '') + '.json'); }

/** 方向归一化：技术面 7 种方向词 → 涨/跌/震荡 三态
 *  [20261111a 归因裁决] 旧口径把「震荡偏上/偏下」归震荡，丢失 dirScore 方向符号
 *  （priceAction.js: dirScore>0→偏上 / <0→偏下，源头本就带方向）。219 条已结算样本实测：
 *  预测震荡占 86.8% 而实际震荡仅 0.5%，整体 25.1% 跑输永远涨基准 41.6%、多数类 58.0%。
 *  新口径：震荡偏上→涨 / 震荡偏下→跌（同样本回算 57.1%）；纯震荡/横盘/整理仍归震荡。
 *  历史记录由 scripts/migrate_techface_dir_schema.js 按 shortRaw 重算（备份先行）。 */
function normalizeDir(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/震荡偏上/.test(s)) return '涨';
  if (/震荡偏下/.test(s)) return '跌';
  if (/震荡|横盘|整理/.test(s)) return '震荡';
  if (/上行|向上|上涨|走强|反弹|突破/.test(s)) return '涨';
  if (/下行|向下|下跌|走弱|回落|跌破/.test(s)) return '跌';
  return null;
}
function verdictOf(dir) { return dir === '涨' ? '看涨' : dir === '跌' ? '看跌' : dir === '震荡' ? '看震荡' : ''; }
// [20261111b] 前向验证条款（docs/logic/stock-08-technical.md「准确率归因记录」节）：
//   前向样本起点 2026-11-12（不含本日迁移的 219 条）；<30 条不判定；
//   ≥55% 且 ≥30 条 → 口径有效转常规监控；45%~55% → 观察不下结论；
//   <45% 且 ≥30 条 → 触发重新归因（analyze_techface.js 六表 + 裁决树同一流程）。

function readAll(symbol) {
  try {
    const arr = JSON.parse(fs.readFileSync(fileFor(symbol), 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}
function writeAll(symbol, arr) {
  ensureDir();
  const trimmed = arr.slice(-MAX_KEEP);
  fs.writeFileSync(fileFor(symbol), JSON.stringify(trimmed, null, 2), 'utf8');
  return trimmed;
}

/**
 * 记录一条技术面判断（同一基准日幂等覆盖）。
 * @param {string} symbol
 * @param {object} pa getPriceActionSnapshot() 返回值
 * @param {object} meta { name }
 */
function recordDailyJudgment(symbol, pa, meta = {}) {
  try {
    if (!symbol || !pa || pa.error) return null;
    const st = pa.shortTerm || {};
    const lt = pa.longTerm || {};
    if (!st.direction && !lt.verdict) return null;

    // 基准日：[第94条 P12] 优先取已收盘快照的 meta.asOf；拿不到退回旧 meta.range 末段。
    // 盘中未收盘时，任何指向「今天」的基准日都退回上一交易日，避免把盘中数据写成当日记录。
    let baseDate = null;
    if (pa.meta && pa.meta.asOf) baseDate = String(pa.meta.asOf).slice(0, 10);
    if (!baseDate) {
      const range = (pa.meta && pa.meta.range) || '';
      const m = range.match(/(\d{4}-\d{2}-\d{2})\s*$/);
      if (m) baseDate = m[1];
    }
    if (!baseDate) baseDate = localDate();
    const nowRec = new Date();
    if (baseDate === localDate(nowRec) && !marketClosed(nowRec)) {
      baseDate = previousTradingDay(baseDate);
    }

    const shortDir = normalizeDir(st.direction);
    const rec = {
      symbol: String(symbol),
      name: meta.name || '',
      schemaVersion: SCHEMA_VERSION,   // [20261111a] 归一化口径版本（迁移/复用判定依据）
      baseDate,
      // 真实验证目标日 = 基准日 + HORIZON 个交易日（此前误用 nextTradingDay(baseDate)=base+1，
      // 验证窗口（5 个交易日）远未到即被误报“过期未结算”；20261002c 修复）
      targetDate: addTradingDays(baseDate, HORIZON),
      horizon: HORIZON,
      generatedAt: new Date().toISOString(),

      // ---- 待验证：短期方向（技术面核心输出）----
      shortRaw: String(st.direction || ''),
      shortDir,
      shortVerdict: verdictOf(shortDir),
      dirScore: typeof st.dirScore === 'number' ? round(st.dirScore, 2) : null,
      probability: String(st.probability || ''),
      pattern: String(st.pattern || ''),

      // ---- 附带记录：长期定性（不参与本模块结算，供参考）----
      longVerdict: String(lt.verdict || ''),

      // ---- 结算位 ----
      status: 'pending',          // 结算引擎填充：pending(等待数据) / settled(已结算) / error(基准日K线缺失)
      settled: false, actualDir: null, actualChgPct: null, correct: null,
      actualBaseClose: null, actualTargetClose: null, actualTargetDate: null,
      settleError: null,
    };

    const arr = readAll(symbol);
    const i = arr.findIndex(r => r.baseDate === baseDate);
    if (i >= 0) arr[i] = { ...arr[i], ...rec, settled: arr[i].settled, correct: arr[i].correct };
    else arr.push(rec);
    // 已存在的记录若已结算，保留其结算结果，不被覆盖
    writeAll(symbol, arr);
    return rec;
  } catch (e) {
    console.error('[techFaceJudgment] 落盘失败:', e && e.message);
    return null;
  }
}

/**
 * 结算某只股票的全部未结算记录：第 HORIZON 个交易日收盘 vs 基准日收盘。
 * @param {string} symbol
 * @param {Array} [barsOverride] 测试注入用：跳过网络拉取直接给定 K 线（生产调用不传，走 getHistoryDeep）
 */
async function settleSymbol(symbol, barsOverride) {
  const arr = readAll(symbol);
  if (!arr.length) return { changed: 0 };
  // 目标日归一：未结算记录的 targetDate 始终取「基准日 + HORIZON 个交易日」（含法定节假日，
  // 20261002c-2），纠正旧代码误存的 base+1；返回是否发生变更。
  const normTarget = (rec) => {
    if (!rec.baseDate) return false;
    const want = addTradingDays(rec.baseDate, rec.horizon || HORIZON);
    if (rec.targetDate !== want) { rec.targetDate = want; return true; }
    return false;
  };
  // 标记为 pending（等待数据 / 目标日未到）并同步纠正 targetDate
  const markPending = (rec) => {
    let ch = false;
    if (rec.status !== 'pending') { rec.status = 'pending'; ch = true; }
    if (normTarget(rec)) ch = true;
    return ch;
  };

  let daily = [];
  try { daily = Array.isArray(barsOverride) ? barsOverride : await getHistoryDeep(symbol, 2400); } catch (e) { daily = []; }
  if (!daily || !daily.length) {
    // 数据未拉取成功：无法结算，但仍应把未结算记录显式标为 pending（无 status 时）并纠正陈旧
    // targetDate——即使此前已由旧代码标过 pending（旧版不纠 targetDate）。不动已结算/已标 error
    // 的记录（error 属真实异常，不覆盖）。
    let statusChanged = false;
    for (const rec of arr) {
      if (rec.settled || rec.status === 'error') continue;
      let ch = false;
      if (!rec.status) { rec.status = 'pending'; ch = true; }
      if (normTarget(rec)) ch = true;
      if (ch) statusChanged = true;
    }
    if (statusChanged) writeAll(symbol, arr);
    return { changed: 0, statusChanged };
  }
  const bars = daily.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const idxOf = (d) => bars.findIndex(b => b.date === d);
  const now = new Date();
  const today = localDate(now);
  let changed = 0, statusChanged = false;

  for (const rec of arr) {
    if (rec.settled || !rec.shortDir) {
      if (rec.settled && rec.status !== 'settled') { rec.status = 'settled'; statusChanged = true; }
      continue;
    }
    const bIdx = idxOf(rec.baseDate);
    if (bIdx < 0) {                                            // 基准日 K 线缺失：真实异常，需核查
      if (rec.status !== 'error') { rec.status = 'error'; rec.settleError = '基准日K线缺失'; statusChanged = true; }
      continue;
    }
    const tIdx = bIdx + (rec.horizon || HORIZON);
    if (tIdx >= bars.length) {                                 // 未来数据尚未生成 → 正常等待，非“过期”
      if (markPending(rec)) statusChanged = true;
      continue;
    }
    const tBar = bars[tIdx];
    if (tBar.date === today && !marketClosed(now)) {           // 目标日尚未收盘 → 正常等待
      if (markPending(rec)) statusChanged = true;
      continue;
    }
    const baseClose = bars[bIdx].close;
    if (baseClose == null || tBar.close == null) {             // 价格缺失 → 继续等待（不属异常）
      if (markPending(rec)) statusChanged = true;
      continue;
    }
    const chg = (tBar.close - baseClose) / baseClose * 100;
    const actDir = tBar.close > baseClose ? '涨' : (tBar.close < baseClose ? '跌' : '震荡');
    rec.actualDir = actDir;
    rec.actualChgPct = round(chg, 2);
    rec.actualBaseClose = baseClose;
    rec.actualTargetClose = tBar.close;
    rec.actualTargetDate = tBar.date;
    rec.correct = rec.shortDir === '震荡' ? Math.abs(chg) <= FLAT_TOLERANCE : rec.shortDir === actDir;
    rec.settled = true;
    rec.status = 'settled';
    rec.settleError = null;
    // [20261110g P0-1/P0-2] 前视审计打标 + 5 日动量基准（锚点=基准日收盘，HORIZON=5 与动量回看一致）
    rec.momentum = baselines.momentumSignal(bars, bIdx, 5);
    lookahead.markSettlement(rec, { windowDays: (rec.horizon || HORIZON) * 2 + 2 });
    changed++;
    statusChanged = true;
  }
  if (changed || statusChanged) writeAll(symbol, arr);
  return { changed, statusChanged };
}

/** 结算给定全部股票（symbols 为空则结算目录下所有） */
async function settleAll(symbols) {
  ensureDir();
  let list = symbols;
  if (!list || !list.length) {
    list = fs.readdirSync(DIR).filter(f => f.endsWith('.json')).map(f => f.replace(/\.json$/, ''));
  }
  let changed = 0;
  for (const s of list) {
    try { const r = await settleSymbol(s); changed += r.changed || 0; } catch (e) {}
  }
  return { changed };
}

/**
 * 是否“过期未结算”（需核查的真实异常），20261002c 修复口径（20261002c-2 补强）：
 *  · 已结算 → 否
 *  · status==='settled'/'pending' → 否（pending＝验证窗口未到/数据未出，属正常等待，不再误报“过期”）
 *  · status==='error'/'overdue'   → 是（基准日K线缺失等真实异常）
 *  · 无 status（历史记录/未跑结算）→ 用 baseDate + HORIZON 实时重算真实目标日，
 *        不信任陈旧存储的 targetDate（旧代码曾误存 base+1，导致 09-23~09-29 这类
 *        “第 5 交易日=10-08 尚未到”的合法 pending 记录被误报“过期未结算”）。
 *        重算后真实目标日仍 < today 才判过期（用于 2020 等早就该结算却未结算的真异常）。
 */
function isOverdue(r, today) {
  if (r.settled) return false;
  if (r.status === 'error' || r.status === 'overdue') return true;
  if (r.status === 'pending' || r.status === 'settled') return false;
  // 无 status：实时重算真实目标日（baseDate 缺失时再退化为存储 targetDate）
  if (r.baseDate) {
    const realTarget = addTradingDays(r.baseDate, r.horizon || HORIZON);
    return !!(realTarget && realTarget < today);
  }
  return !!(r.targetDate && r.targetDate < today);
}

/** 单只股票的准确率统计 */
function computeAccuracy(symbol, arr) {
  const records = arr || readAll(symbol);
  const withDir = records.filter(r => r.shortDir);
  // [20261110g P0-1] 前视审计：lookaheadExcluded 拆出为不可比样本如实披露
  const settledAll = withDir.filter(r => r.settled);
  const { valid, excluded } = lookahead.splitComparable(settledAll);
  const settled = valid;
  const t = settled.length;
  const c = settled.filter(r => r.correct).length;
  const accuracyIncludingLookahead = settledAll.length ? round(settledAll.filter(r => r.correct).length / settledAll.length * 100, 1) : null;
  const today = localDate();
  const byDir = { 涨: { t: 0, c: 0 }, 跌: { t: 0, c: 0 }, 震荡: { t: 0, c: 0 } };
  const byProb = { 高: { t: 0, c: 0 }, 中: { t: 0, c: 0 }, 低: { t: 0, c: 0 } };
  for (const r of settled) {
    if (byDir[r.shortDir]) { byDir[r.shortDir].t++; if (r.correct) byDir[r.shortDir].c++; }
    if (byProb[r.probability]) { byProb[r.probability].t++; if (r.correct) byProb[r.probability].c++; }
  }
  const rate = (p) => (p.t ? round(p.c / p.t * 100, 1) : null);
  return {
    symbol: String(symbol || ''),
    totalRecords: withDir.length,
    settledCount: t,
    correct: c,
    accuracy: t ? round(c / t * 100, 1) : null,
    accuracyIncludingLookahead, // [20261110g] 旧口径留档对比
    ...lookahead.incomparableDisclosure(excluded),
    baselines: baselines.aggregateBaselines(settled),
    pendingCount: withDir.filter(r => !r.settled).length,
    overdueCount: withDir.filter(r => isOverdue(r, today)).length,
    bullRate: rate(byDir['涨']), bullTotal: byDir['涨'].t,
    bearRate: rate(byDir['跌']), bearTotal: byDir['跌'].t,
    flatRate: rate(byDir['震荡']), flatTotal: byDir['震荡'].t,
    probHighRate: rate(byProb['高']), probHighTotal: byProb['高'].t,
    probMidRate: rate(byProb['中']), probMidTotal: byProb['中'].t,
    probLowRate: rate(byProb['低']), probLowTotal: byProb['低'].t,
    horizonLabel: `未来 ${HORIZON} 个交易日累计涨跌`,
    flatTolerance: FLAT_TOLERANCE,
    source: '本地计算（价格行为推演 shortTerm.direction）+ 腾讯前复权日K验证；命中＝方向一致，「震荡偏上/偏下」归入震荡，震荡以涨跌绝对值 ≤ ' + FLAT_TOLERANCE + '% 计。',
  };
}

/** 全站汇总（所有个股合并） */
function computeGlobalAccuracy() {
  ensureDir();
  const files = fs.readdirSync(DIR).filter(f => f.endsWith('.json'));
  let all = [];
  for (const f of files) {
    try { const a = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); if (Array.isArray(a)) all.push(...a); } catch (e) {}
  }
  const agg = computeAccuracy('__ALL__', all);
  agg.symbolCount = files.length;
  return agg;
}

module.exports = {
  recordDailyJudgment,
  settleSymbol,
  settleAll,
  computeAccuracy,
  computeGlobalAccuracy,
  normalizeDir,
  verdictOf,
  readAll,
  HORIZON,
  FLAT_TOLERANCE,
  SCHEMA_VERSION,
  DIR,
};
