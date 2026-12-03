/**
 * 板块舆情热度周榜 · 调度入口（20260913h 双社区源）
 * --------------------------------------------------------------
 * GET /api/home-hot-topics 的后端实现（替换旧「今日最热股票话题/涨停板池」逻辑）。
 * - 数据文件：data/hotTopics/daily/{YYYY-MM-DD}.json（每日增量，python 采集器产出）
 *             data/hotTopics/weekly/{ISO周}.json（周榜存档，便于审计/回看）
 * - 社区讨论为双源（20260913h）：东方财富股吧板块吧（gubaEm）+ 同花顺讨论 API（guba），
 *   由 engine.js 合并去重后计入 B/C/E；两源任一可用即不降级。
 * - 调度：今日文件缺失 → 后台触发采集（立即返回「采集中」状态，不阻塞 HTTP）；
 *         refresh=1 且今日文件已过 staleMinutes → 重新采集（后台）+ 用现有文件先算一版。
 * - 防并发：同一时刻仅一个采集进程；重复请求复用在途 Promise。
 * - 铁律：全部计算为确定性代码（engine.js），LLM 不参与；数据不足时诚实返回状态，不编造。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { findPython } = require('../pyRuntime');
const { loadConfig } = require('./config');
const { computeWeekly, isoWeekKey, weekDatesUntilToday, fmtDate } = require('./engine');
const { compareSameCoverage } = require('./baseline');
const { updateHealth } = require('./sourceHealth');

const execFileAsync = promisify(execFile);
const DATA_DIR = path.join(__dirname, '..', '..', 'data', 'hotTopics');
const DAILY_DIR = path.join(DATA_DIR, 'daily');
const WEEKLY_DIR = path.join(DATA_DIR, 'weekly');

// 在途采集锁（进程级）
// 20261110g P1-1：收编为 lib/inflight.js 通用 singleflight（原 _collectInFlight 单值等价替换）
const { inflight: _sf, has: _sfHas, get: _sfGet } = require('../inflight');
const COLLECT_SF_KEY = 'hotTopicsWeekly:collect';
let _collectStartedAt = 0;
let _lastCollectFinishAt = 0;

function _readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch (e) { return null; }
}
function _writeJsonAtomic(p, obj) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf-8');
    fs.renameSync(tmp, p);
    return true;
  } catch (e) { return false; }
}
function _dailyPath(dateStr) { return path.join(DAILY_DIR, dateStr + '.json'); }

/**
 * [第07条 S1-5] 舆情「降温」：日频文件只保留最近 keepDays 个自然日。
 * 口径严格对齐本文件 L5/L26：日频 = data/hotTopics/daily/{YYYY-MM-DD}.json（python 采集器产出），
 * 周榜存档 weekly/ 不动（历史审计仍可从周档回看），故清理不影响周榜与对比。
 */
function pruneOldDaily(keepDays = 14, from = new Date()) {
  const cutoff = new Date(from.getFullYear(), from.getMonth(), from.getDate() - keepDays);
  const cutoffStr = fmtDate(cutoff);
  let removed = 0, bytes = 0, errors = 0;
  let names = [];
  try { names = fs.readdirSync(DAILY_DIR); } catch (e) { return { removed, bytes, errors: 1, cutoff: cutoffStr }; }
  for (const name of names) {
    const m = name.match(/^(\d{4}-\d{2}-\d{2})\.json$/);
    if (!m || m[1] >= cutoffStr) continue;
    const fp = path.join(DAILY_DIR, name);
    try {
      const sz = fs.statSync(fp).size;
      fs.unlinkSync(fp);
      removed++; bytes += sz;
    } catch (e) { errors++; }
  }
  return { removed, bytes, errors, cutoff: cutoffStr };
}

function _today() {
  const d = new Date();
  return fmtDate(d);
}

/** 触发每日采集（后台执行，返回 Promise；防并发） */
function startDailyCollect(force) {
  if (_sfHas(COLLECT_SF_KEY)) return _sfGet(COLLECT_SF_KEY);
  const py = findPython();
  if (!py) {
    _lastCollectFinishAt = Date.now();
    return Promise.resolve({ ok: false, error: '未找到可用 Python 解释器（akshare 环境）' });
  }
  const script = path.join(__dirname, '..', '..', 'scripts', 'hot_topics_collect.py');
  const args = [script, '--date', _today()];
  if (force) args.push('--force');
  _collectStartedAt = Date.now();
  return _sf(COLLECT_SF_KEY, () => execFileAsync(py, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 600000,
    windowsHide: true,
    cwd: path.join(__dirname, '..', '..'),
    env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }),
  }).then(
    (r) => { _lastCollectFinishAt = Date.now(); return { ok: true, stdout: (r.stdout || '').slice(-400) }; },
    (e) => { _lastCollectFinishAt = Date.now(); return { ok: false, error: String(e && e.message || e).slice(0, 300) }; }
  ));
}

/** 采集进行中？ */
function isCollecting() { return _sfHas(COLLECT_SF_KEY); }

/**
 * 周榜主入口。
 * @param {boolean} force 前端「刷新」按钮触发
 */
async function getWeeklyReport(force) {
  const cfg = loadConfig(DATA_DIR);
  const map = _readJson(path.join(DATA_DIR, 'sector_map.json'));
  if (!map || !Array.isArray(map.boards) || !map.boards.length) {
    return { ok: false, status: 'error', message: '板块映射表缺失（data/hotTopics/sector_map.json）' };
  }

  const today = _today();
  const now = new Date();
  const weekKey = isoWeekKey(now);
  const dates = weekDatesUntilToday(now);
  const todayPath = _dailyPath(today);
  const todayData = _readJson(todayPath);

  // 今日数据缺失 → 触发后台采集，立即返回「采集中」
  if (!todayData) {
    const collecting = isCollecting();
    if (!collecting) startDailyCollect(false);
    return {
      ok: false, status: 'collecting', weekKey,
      message: '本周板块舆情数据采集中（需按平台限速逐板块抓取，耗时可能较长），页面将自动重试。',
      completeness: { collectedDays: 0, expectedDays: dates.length, dates },
      collecting: true,
    };
  }

  // refresh=1 且今日文件已过期（超过 staleMinutes）→ 后台重采，同时用现有数据先算一版
  let reCollecting = false;
  if (force) {
    const staleMs = (cfg.collect?.staleMinutes ?? 30) * 60 * 1000;
    const age = Date.now() - (fs.statSync(todayPath).mtimeMs || 0);
    if (age > staleMs && !isCollecting() && Date.now() - _lastCollectFinishAt > 60 * 1000) {
      startDailyCollect(true);
      reCollecting = true;
    }
  }

  // 读取本周已有每日文件（升序）
  const dailies = [];
  for (const d of dates) {
    const data = _readJson(_dailyPath(d));
    if (data) dailies.push({ date: d, data });
  }
  if (!dailies.length) {
    return { ok: false, status: 'collecting', weekKey, collecting: true, message: '本周数据文件尚未生成，稍后自动重试。' };
  }

  const result = computeWeekly(map.boards, dailies, cfg);
  if (!result.ok) {
    return {
      ok: false, status: 'empty', weekKey,
      message: '本周暂无可统计的舆情/讨论数据（采集可能受限，稍后自动重试）。',
      completeness: { collectedDays: dailies.length, expectedDays: dates.length, dates },
    };
  }

  // 完整度与来源状态
  const last = dailies[dailies.length - 1].data;
  const summary = last.summary || {};
  const completeness = {
    collectedDays: dailies.length, expectedDays: dates.length, dates: dailies.map(d => d.date),
    status: dailies.length >= 5 ? '本周数据完整' : (dailies.length >= 3 ? '数据累积中（可用）' : '数据累积中（仅供参考）'),
  };
  const sources = {
    news: summary.news || (last.news && last.news.status) || 'unknown',
    // 社区讨论·主源：同花顺讨论 API
    guba: summary.guba || (last.guba && last.guba.status) || 'unknown',
    // 社区讨论·补充源：东方财富股吧板块吧（20260913h）
    gubaEm: summary.gubaEm || (last.gubaEm && last.gubaEm.status) || 'unknown',
    market: summary.market || (last.market && last.market.status) || 'unknown',
    gubaBoards: `${summary.gubaOk ?? last.guba?.okCount ?? 0}/${summary.gubaTotal ?? last.guba?.mapCount ?? map.boards.length}`,
    gubaEmBoards: `${summary.gubaEmOk ?? last.gubaEm?.okCount ?? 0}/${summary.gubaEmTotal ?? last.gubaEm?.mapCount ?? map.boards.length}`,
    // 20261114c 雪球公开热度榜（独立通道，不作社区帖子源）
    xq: summary.xq || (last.xueqiu && last.xueqiu.status) || 'unknown',
    xqBoards: `${summary.xqBoards ?? last.xueqiu?.count ?? 0}/${map.boards.length}`,
    xqRows: summary.xqRows ?? last.xueqiu?.rows ?? 0,
    gubaEmBlocked: !!(summary.gubaEmBlocked || (last.gubaEm && last.gubaEm.blockedToday)),
    // 合并口径：任一社区源可用即 ok
    community: (summary.guba === 'ok' || summary.gubaEm === 'ok') ? 'ok' : 'degraded',
    // #033：7 个社交平台覆盖与合并分状态
    platformCoverage: result.meta.platformCoverage,
    scoreModel: result.meta.scoreModel,
    scoreDegraded: result.meta.scoreDegraded,
    scoreBasisCounts: result.meta.scoreBasisCounts,
  };

  // #037 同覆盖集历史基线：读上周存档，只有 coverageKey 完全相同才计算变化/倍率。
  // 上周 key = 当前时间回退 7 天的 ISO 周；旧存档无 coverageKey 时 compareSameCoverage 返回不可比。
  const prevDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const prevWeekKey = isoWeekKey(prevDate);
  const prevArchive = _readJson(path.join(WEEKLY_DIR, prevWeekKey + '.json'));
  const coverageKey = (result.meta.platformCoverage && result.meta.platformCoverage.coverageKey) || 'none';
  const baseline = compareSameCoverage(
    { coverageKey, rows: result.rows, weekKey },
    prevArchive
  );

  // #038 源健康台账：当日各源状态按日去重落盘，连续失败达阈值告警 + 降级提示。
  const healthPath = path.join(DATA_DIR, 'source-health.json');
  const healthResult = updateHealth(
    _readJson(healthPath), today,
    { news: sources.news, guba: sources.guba, gubaEm: sources.gubaEm, market: sources.market, xq: sources.xq }
  );
  _writeJsonAtomic(healthPath, healthResult.ledger);

  const report = {
    ok: true,
    status: reCollecting ? 'refreshing' : 'ok',
    weekKey,
    updated: last.fetchedAt || new Date().toISOString(),
    date: today,
    completeness, sources,
    meta: result.meta,
    rows: result.rows.slice(0, cfg.topN || 10),
    rowsTotal: result.rows.length,
    baseline,
    health: healthResult.health,
    footnotes: buildFootnotes(cfg, result.meta, sources),
  };

  // 周榜存档（审计/回看）：写完整 rows + 覆盖键，供下周同覆盖对比
  _writeJsonAtomic(path.join(WEEKLY_DIR, weekKey + '.json'), Object.assign({}, report, { coverageKey, rows: result.rows }));

  // refresh 时后台采集完成后无需额外动作：下次请求自然读到新文件
  // （P1-1 收编后共享 promise 永不 reject——错误已在任务体内转为 {ok:false}，无需 catch 防御）
  if (reCollecting && _sfHas(COLLECT_SF_KEY)) { /* 在途采集中，静默等待 */ }
  return report;
}

function buildFootnotes(cfg, meta, sources) {
  const notes = [
    '热度≠涨跌预测：本榜只反映舆情与社区讨论热度，不构成买卖建议。',
    'NLP 词典法存在固有误差（情绪/韭菜识别为规则近似），仅供参考。',
    `指标口径：A=归属快讯条数（代理曝光量）；B=社区讨论帖数增量+采样帖浏览评论和（量级项统一取同花顺讨论 API，避免与东财股吧「真·浏览量」混算）；C=韭菜句式帖数；D=舆情看多%；E=社区看多%（社区帖取自东方财富股吧 + 同花顺讨论 API 合并去重）。`,
    '右侧「综合分」（0~100）= 当前可用指标的合并分：全指标时仍为 A0.4/B0.4/D0.1/E0.1；某指标缺失时不补 0，按剩余可用指标重新分配权重。`rawScore` 保留原综合分作审计对照，不参与排序。C 韭菜讨论只参与「⚠️ 韭菜蜂拥」告警、不计入综合分。',
    '快讯源（决定 A 的条数基数）：新浪财经 7×24 · 同花顺全球财经快讯 · 华尔街见闻 7×24 · 财联社电报（后两源 20260923 新增，走独立域名、互为备份，可经 data/hotTopics/config.json 的 news 节单独开关）。',
    '雪球热度（20261114c）：取雪球公开 A 股关注榜，按板块代表性成分股归集，再按板块间 Min-Max 归一化为 0~100 分位（避免大票板块普遍高分而失去区分度），只参与「交叉验证修正」（雪球热 + 舆情也热 → 共振 +3；雪球热但舆情极冷 → 标记「雪球单源热」，默认不扣分，受修正总量上限约束），不进 A/B/C/D/E 加权、不改变归一化条数基数。该数据是社区关注热度代理，非权威行情，不作数字类结论或买卖依据；雪球热门话题帖需登录，本工作台不抓取。',
  ];
  if (meta.platformCoverage) {
    const pc = meta.platformCoverage;
    const scored = pc.scored != null ? pc.scored : pc.available;
    const signalNames = (pc.signalNames || []).join('、') || '无';
    const authNames = (pc.authNames || []).join('、') || '无';
    notes.push(`社交平台覆盖：可计分 ${scored}/${pc.total}（${pc.tier}，本周）；仅信号 ${pc.signal || 0} 个（${signalNames}，不计分）；待授权 ${pc.auth || 0} 个（${authNames}）。缺失/未计分平台只标注、不补 0、不进入计分分母。`);
  }
  if (meta.scoreDegraded) {
    notes.push('⚠️ 降级计分：当前覆盖不足或部分指标缺失，综合分按现有可用数据重分配权重；不把缺失平台当 0 分，也不承诺全平台覆盖。');
  }
  if (meta.degradeMode) {
    notes.push('⚠️ 社区通道本周全挂：东方财富股吧 + 同花顺讨论均无数据，B/E 不可用，综合分只按可用 A/D 重分配（A×0.8+D×0.2；D 也缺失时仅 A）。');
  }
  if (sources.news && sources.news !== 'ok') {
    notes.push(`⚠️ 舆情快讯通道当日状态：${sources.news}。若为空，A（曝光）对全部板块等值、不产生区分度，请以 B/C/D/E 为主解读。`);
  }
  if ((sources.guba && sources.guba !== 'ok') || (sources.gubaEm && sources.gubaEm !== 'ok' && sources.gubaEm !== 'blocked')) {
    notes.push(`社区讨论当日状态：东方财富股吧 ${sources.gubaEm}（${sources.gubaEmBoards} 板块成功）· 同花顺讨论 ${sources.guba}（${sources.gubaBoards} 板块成功）；东财受反爬风控时会在熔断后保留已抓板块，未覆盖板块自动由同花顺兜底。`);
  }
  if (sources.gubaEmBlocked) {
    notes.push('⚠️ 东方财富股吧当日被反爬拦截（0 板块成功），已跳过本源重采；当日社区讨论采样由同花顺承担，B 仍只取同花顺，E 仍按本周已抓到的东财 challenge 样本合并去重。');
  }
  if (sources.xq && sources.xq !== 'ok') {
    notes.push(`⚠️ 雪球热度通道当日状态：${sources.xq}。该通道不进入 A/B/C/D/E 加权，只参与交叉验证修正，榜单仍按可用指标合并分计算。`);
  }
  if (sources.market && sources.market !== 'ok') {
    notes.push(`⚠️ 5 日涨跌幅 / 主力资金通道今日状态：${sources.market}；引擎取本周最近成功日${meta.marketRows ? `（${meta.marketRows} 行）` : '（本周无成功日，相关字段显示「--」且不参与修正）'}，不把今日失败当成「没有数据」。`);
  }
  return notes;
}

module.exports = { getWeeklyReport, startDailyCollect, isCollecting, pruneOldDaily };
