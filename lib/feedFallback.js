// lib/feedFallback.js — 第 35 条 兜底回退开关（唯一允许写 fallback_internal 的模块）
//
// 两种模式：
//   internal_only（默认，保守）：模块走原 require 抓取链路，feed_data 只读不用 → 线上行为零变化
//   feed（灰度）：模块优先读 feed_data_arbitrated，读不到（missing/stale/degraded/无行）才回落旧链路
// 回滚：切回 internal_only + 删表 + 重启；存量 data_points / analysis_snapshots 只读保留。

const { getDb } = require('./db');
const feedIngest = require('./feedIngest');

const MODES = ['internal_only', 'feed'];
let mode = process.env.FEED_FALLBACK_MODE && MODES.includes(process.env.FEED_FALLBACK_MODE)
  ? process.env.FEED_FALLBACK_MODE
  : 'internal_only';

function modeName() { return mode; }
function setMode(next) {
  if (!MODES.includes(next)) return { ok: false, reason: '未知模式 ' + next };
  mode = next;
  return { ok: true, mode };
}

// 模块唯一的读入口：feed 模式优先读表，无效则回落 legacy()
function readOrFallback(field, legacy) {
  const hasLegacy = typeof legacy === 'function';
  if (mode === 'feed') {
    const r = feedIngest.readField(field.symbol, field.dataType, field.keyPath);
    if (r && r.value !== null) return { value: r.value, from: 'feed', status: r.status };
  }
  if (!hasLegacy) return { value: null, from: 'none', status: 'missing' };
  const v = legacy();
  return { value: v, from: 'legacy', status: v === null || v === undefined ? 'missing' : 'ok' };
}

// 兜底探针：统计窗口内非兜底源写入量，判定是否需要回退
// [20261209][第 35 条 25 号 §10 K2 分账] 真正发生「feed → internal_only」切换时，
// 打一条固定格式结构化行（供料台账/K2 采集按 `[feedFallback][switch-back]` 前缀匹配计数）：
//   [feedFallback][switch-back] <ISO时间> empty_window h=<窗口小时> ok_rows=0 total_rows=<窗口总行数> external_rows=0 all_source_rows=<三源行数> since=<起始交易日> trading_days=<N>
// 注意 switched_back 只在「本进程确实从 feed 切回」时为 true；已是 internal_only 的空窗不再计一次回退，
// 否则 K2「回退次数」会被每次探针调用重复计数。
//
// [20261209][27 号 U2 / D1 表决 3:0] 两处修正：
//   ① 判空只数 source='external_agent'——原三源并列会把 sync/local 行算成「外部在供」，真断供测不出；
//   ② 窗口改成「最近 N 个交易日（默认 2）的北京日 00:00 起」，而不是固定 48 小时——供料只在工作日 15:35，
//      48h 窗跨周末必空，会造成周末自动误切；
//   ③ 切回后只进 pending_recover，**不自动切回 feed**（恢复走「连续 2 次探到 external 新行 → 打建议行 →
//      人工按环境变量变更单执行」），避免探针替人拍板、开盘期横跳。
const KRECOVER_STREAK = 2;
let pendingRecover = false;
let recoverStreak = 0;

function bjToday() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date()).slice(0, 10);
}

function prevDate(dateStr) {
  const d = new Date(dateStr + 'T00:00:00+08:00');
  d.setUTCDate(d.getUTCDate() - 1);
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(d).slice(0, 10);
}

// 取「最近 tradingDays 个交易日」中最早那天的日期（今天算第 1 个，若今天是交易日）
function windowStartDate(tradingDays) {
  const cal = require('./cnTradingCalendar');
  const n = tradingDays || 2;
  let cur = bjToday();
  let found = 0;
  for (let guard = 0; guard < 30; guard++) {
    if (cal.isTradingDay(cur)) {
      found++;
      if (found >= n) break;
    }
    cur = prevDate(cur);
  }
  return cur;
}

function probe(hours, opts) {
  const h = hours || 48;
  const o = opts || {};
  const tradingDays = Number(o.tradingDays) > 0 ? Number(o.tradingDays) : 2;
  const db = getDb();
  const startDate = windowStartDate(tradingDays);
  const since = new Date(`${startDate}T00:00:00+08:00`).toISOString();
  const external = db.prepare(`SELECT COUNT(*) AS n FROM feed_data
    WHERE source='external_agent' AND entry_time >= ? AND status NOT IN ('missing')`).get(since);
  const allN = db.prepare(`SELECT COUNT(*) AS n FROM feed_data
    WHERE source IN ('external_agent','sync_from_station','local_deterministic')
      AND entry_time >= ? AND status NOT IN ('missing')`).get(since);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM feed_data WHERE entry_time >= ?`).get(since);
  const extN = external ? Number(external.n) : 0;
  const allRows = allN ? Number(allN.n) : 0;
  const totalN = total ? Number(total.n) : 0;
  const empty = extN === 0;
  const wasFeed = mode === 'feed';
  let switchedBack = false;
  let recoverSuggested = false;
  if (empty && wasFeed) {
    setMode('internal_only');
    switchedBack = true;
    pendingRecover = true;
    recoverStreak = 0;
    console.log(`[feedFallback][switch-back] ${new Date().toISOString()} empty_window h=${h} ok_rows=0 total_rows=${totalN} external_rows=0 all_source_rows=${allRows} since=${startDate} trading_days=${tradingDays}`);
  } else if (pendingRecover) {
    if (empty) {
      recoverStreak = 0;
    } else {
      recoverStreak++;
      if (recoverStreak >= KRECOVER_STREAK) {
        recoverSuggested = true;
        console.log(`[feedFallback][recover-suggest] ${new Date().toISOString()} external_rows=${extN} streak=${recoverStreak} since=${startDate} action=manual_env_change`);
      }
    }
  }
  return {
    window_hours: h, window_since: startDate, trading_days: tradingDays,
    ok_rows: extN, ok_rows_all: allRows, total_rows: totalN,
    empty, switched_back: switchedBack,
    pending_recover: pendingRecover, recover_streak: recoverStreak, recover_suggested: recoverSuggested,
  };
}

function probeState() { return { pending_recover: pendingRecover, recover_streak: recoverStreak }; }

// 兜底写：只允许写 fallback_internal + degraded，且只写 deterministic_output
function writeFallback(row, reason) {
  if (row.data_type !== 'deterministic_output') {
    return { ok: false, reason: '兜底探针只能写 deterministic_output' };
  }
  const db = getDb();
  const symbol = row.symbol == null ? '' : String(row.symbol);
  const asof = row.asof || new Date().toISOString();
  const seq = db.prepare(`SELECT MAX(version_seq) AS m FROM feed_data
    WHERE source='fallback_internal' AND symbol=? AND data_type=? AND key_path=? AND asof=?`)
    .get(symbol, row.data_type, row.key_path, asof);
  const next = (seq && seq.m ? seq.m : 0) + 1;
  db.prepare(`INSERT INTO feed_data
    (symbol,data_type,key_path,value_json,three_state,source,asof,ttl,version_seq,status,diff_log_json,entry_time)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(symbol, row.data_type, row.key_path,
      typeof row.value_json === 'string' ? row.value_json : JSON.stringify(row.value_json),
      'proxy', 'fallback_internal', asof, null, next, 'degraded',
      JSON.stringify({ fallback_reason: reason || '探针兜底' }), new Date().toISOString());
  return { ok: true, version_seq: next, status: 'degraded' };
}


// 层 2 用：按 data_type 取「可用」行并按 asof 归组，供列表型抓取点整形状替换
// [第48条 2026-12-10] macro_event 分支改「slug 族」归组（根治同刻多事件互相覆盖）：
//   - 新键 macro_event.cpi-202611.name → slugFamily = 'macro_event.cpi-202611'
//   - 旧键 macro_event.name           → slugFamily = 'macro_event'（天然退化为单族，旧数据零特判双读）
//   - groupKey = asof + '|' + slugFamily，同刻不同事件各成一组，fields 不再互撞
//   news 分支**显式**保持 asof 归组（不靠「news 无 name 字段」的巧合），readNews 行为与改前逐字一致。
function readRows(field) {
  if (mode !== 'feed') return null; // 非 feed 模式一律不读表
  const db = getDb();
  const rows = db.prepare(`SELECT key_path, value_json, asof, rep_source AS source
    FROM feed_data_arbitrated
    WHERE symbol IS ? AND data_type = ?
      AND effective_status IN ('ok','single_source')
    ORDER BY asof DESC`).all(field.symbol == null ? '' : String(field.symbol), field.dataType);
  if (!rows.length) return null;
  const isMacro = field.dataType === 'macro_event';
  const groups = new Map();
  for (const r of rows) {
    const slugFamily = isMacro ? String(r.key_path).replace(/\.[^.]+$/, '') : null;
    const groupKey = isMacro ? r.asof + '|' + slugFamily : r.asof;
    if (!groups.has(groupKey)) {
      groups.set(groupKey, isMacro
        ? { asof: r.asof, source: r.source, slugFamily, fields: {} }
        : { asof: r.asof, source: r.source, fields: {} });
    }
    const tail = r.key_path.split('.').pop();
    let v = null;
    try { v = JSON.parse(r.value_json); } catch (e) { v = null; }
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.value !== 'undefined') v = v.value;
    groups.get(groupKey).fields[tail] = v;
  }
  return [...groups.values()];
}


// 层 2 接线 #2：news 列表（getNews 返回 {title,summary,source,url,date}，与 news.* 白名单键一一对应）
// 2026-12-09 修（第 35 条 U8/U9）：
//   U8 跨组按 title 去重（同文两种 asof 格式会在列表里重复出现），保留 asof 最新一组；
//   U9 date 优先取 news.published_at（白名单键），缺该键才回落到 asof 前 10 字符。
function readNews(symbol) {
  if (mode !== 'feed') return null;
  const groups = readRows({ symbol: symbol == null ? '' : String(symbol), dataType: 'news' });
  if (!groups) return null;
  const kept = [];   // { key, asof, item } —— readRows 已 ORDER BY asof DESC，首见即最新，仍做一次显式比较兜底
  for (const g of groups) {
    const f = g.fields || {};
    const title = String(f.title || '').trim();
    if (!title) continue;  // 无标题的半条直接丢，不拼形状
    const asof = String(g.asof || '');
    const published = String(f.published_at == null ? '' : f.published_at).trim();
    const item = {
      title,
      summary: f.text || '',
      source: f.source || '外部供料',
      url: f.url || '',
      date: published ? published.slice(0, 10) : asof.slice(0, 10),
    };
    const key = title.replace(/\s+/g, ' ');
    const idx = kept.findIndex((x) => x.key === key);
    if (idx === -1) kept.push({ key, asof, item });
    else if (asof > kept[idx].asof) kept[idx] = { key, asof, item };
  }
  const items = kept.map((x) => x.item);
  return items.length ? items : null;   // 全空 → 交回原链路
}

// 供调用点使用：feed 有料 → 直接 Promise.resolve(数组)；否则调原函数（保留原 catch 语义）
function readOrFetchNews(symbol, legacyFn) {
  const fed = readNews(symbol);
  if (fed) return Promise.resolve(fed);
  return legacyFn();
}

module.exports = { modeName, setMode, readOrFallback, readRows, readNews, readOrFetchNews, probe, probeState, writeFallback, MODES };
