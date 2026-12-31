// lib/db.js — 工作台本地 SQLite 数据层（Node 22 内置 node:sqlite，零额外依赖）
//
// 设计目标：把工作台的三条底层铁律（一致性 / 最新性 / 边际分析）落到工程化存储。
//   规则一·五要素：每条数据都带 名称/数值/实际时间/来源/获取时间 → 落在 source + fetched_at + as_of 字段。
//   规则二·最新性：data_points 带 valid_until（按数据类型 TTL 推算），读取时校验 isFresh，过期即视为无效。
//   规则三·边际分析：series 表按 as_of 排序，helper 直接计算 变化率 + 边际变化（变化的变化）。
//   分析期数据锁定：analysis_snapshots 冻结每次分析的完整数据，可复现/审计。
//
// 注意：本层只做「缓存 + 结构化存储」，不替代任何外部实时取数逻辑。所有写操作失败都不抛给调用方。

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

// [#012] SA_DB_PATH 仅用于离线守卫注入临时库；生产默认路径不变。
const DB_PATH = process.env.SA_DB_PATH
  ? path.resolve(process.env.SA_DB_PATH)
  : path.join(__dirname, '..', 'data', 'stock_analyzer.db');
let db = null;
let dbFullInit = false;
let dbLedgerSchema = false;

// 规则二·按数据类型 TTL（毫秒）。与工作台既有约定一致：
// 实时行情 5 分钟 / 日线 24 小时 / 周线 7 天 / 财务 90 天 / 公司基本信息 30 天。
const TTL = {
  realtime: 5 * 60 * 1000,
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
  financial: 90 * 24 * 60 * 60 * 1000,
  company: 30 * 24 * 60 * 60 * 1000,
};
function ttlMs(type) {
  return TTL[type] != null ? TTL[type] : TTL.financial;
}

function nowIso() {
  return new Date().toISOString();
}

// 第127条：运行期 bug 台账最小 schema（轻量入口只建这一张表，不建业务表、不播种）。
const RUNTIME_BUG_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS runtime_bug_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bug_key TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL CHECK (source IN ('scheduler','secretary_daemon','watch_host','host_watchdog','manual')),
  component TEXT NOT NULL CHECK (component IN ('entry','scheduler-v16','router','worker','secretary','reject-recovery','cosign-handoff','regenerate-08','secretary-trigger','daemon','watch','host_watchdog','manual')),
  event TEXT NOT NULL DEFAULT '',
  severity TEXT NOT NULL CHECK (severity IN ('critical','high','medium','low')),
  title TEXT NOT NULL CHECK (length(title) <= 200),
  summary TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= 1000),
  error_text TEXT NOT NULL DEFAULT '' CHECK (length(error_text) <= 2000),
  evidence_json TEXT NOT NULL DEFAULT '{}' CHECK (length(CAST(evidence_json AS BLOB)) <= 16384),
  status TEXT NOT NULL CHECK (status IN ('open','triaged','fixing','fixed','verified','ignored')),
  occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  reopen_count INTEGER NOT NULL DEFAULT 0 CHECK (reopen_count >= 0),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  last_reopened_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  fix_ref TEXT NOT NULL DEFAULT '' CHECK (length(fix_ref) <= 300),
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 1000)
);
CREATE INDEX IF NOT EXISTS idx_runtime_bug_source ON runtime_bug_ledger (source, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_runtime_bug_status ON runtime_bug_ledger (status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_runtime_bug_severity ON runtime_bug_ledger (severity);
CREATE INDEX IF NOT EXISTS idx_runtime_bug_first_seen ON runtime_bug_ledger (first_seen_at);`;

function ensureRuntimeBugSchema(conn) {
  if (!conn || dbLedgerSchema) return;
  conn.exec(RUNTIME_BUG_SCHEMA_SQL);
  dbLedgerSchema = true;
}

// 第127条：台账专用轻量入口。复用进程级单连接，只建 runtime_bug_ledger，不触碰业务表。
function getLedgerDb() {
  if (!db) {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 500;');
  }
  if (!dbLedgerSchema) {
    ensureRuntimeBugSchema(db);
    if (!dbFullInit) { try { db.exec('PRAGMA busy_timeout = 500;'); } catch (_) {} }
  }
  return db;
}

// 建库 + 建表（幂等）。仅在首次调用时真正打开文件。
function initDb() {
  if (db && dbFullInit) return db;
  try {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    if (!db) db = new DatabaseSync(DB_PATH);
    // WAL：提升并发读性能；busy_timeout：写冲突时短暂等待而非直接报错。
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    ensureRuntimeBugSchema(db);

    db.exec(`CREATE TABLE IF NOT EXISTS series (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      metric TEXT NOT NULL,
      as_of TEXT NOT NULL,          -- 数据代表的真实时间（如报告期 2025-06-30 / 除权日）
      value REAL,
      source TEXT,                  -- 单一权威来源（如 eastmoney:RPT_SHAREBONUS_DET）
      fetched_at TEXT,              -- 获取时间（五要素之一）
      extra TEXT,                   -- JSON：stage/label/plan/progress 等附加字段
      UNIQUE(symbol, metric, as_of)
    );`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_series_sym_metric ON series(symbol, metric, as_of);');

    db.exec(`CREATE TABLE IF NOT EXISTS data_points (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      key TEXT NOT NULL,             -- 标量指标标识（如 current_price / industry_pe_avg）
      value REAL,
      value_text TEXT,              -- 非数值型（如方案文字）落这里
      as_of TEXT,                   -- 数据实际时间
      source TEXT,                  -- 来源（五要素）
      fetched_at TEXT,              -- 获取时间（五要素）
      valid_until TEXT,             -- 有效期（规则二 TTL 推算）
      extra TEXT,
      UNIQUE(symbol, key)
    );`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_dp_sym ON data_points(symbol, key);');

    db.exec(`CREATE TABLE IF NOT EXISTS analysis_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      range TEXT,
      created_at TEXT,
      payload TEXT,                 -- 冻结的完整分析数据（JSON）
      UNIQUE(symbol, snapshot_id)
    );`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_snap_sym ON analysis_snapshots(symbol, created_at);');

    // ---- 第 35 条：采集事实表（外部供料 / 同步器写，模块只读视图；B2 幽灵外键已删、B7 status 含 single_source）----
    db.exec(`CREATE TABLE IF NOT EXISTS feed_data (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL DEFAULT '',
      data_type TEXT NOT NULL CHECK (data_type IN ('quote','kline_daily','capital_flow','news','sector_hot','fund_holding','macro_event','company_profile','valuation_input','deterministic_output','diff_entry')),
      key_path TEXT NOT NULL,
      value_json TEXT NOT NULL,
      three_state TEXT NOT NULL CHECK (three_state IN ('observed','proxy','missing')),
      coverage_key TEXT,
      source TEXT NOT NULL CHECK (source IN ('external_agent','sync_from_station','local_deterministic','fallback_internal')),
      ingest_token TEXT,
      asof TEXT NOT NULL,
      ttl INTEGER,
      version_seq INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','degraded','stale','missing','single_source')),
      diff_log_json TEXT,
      entry_time TEXT NOT NULL,
      UNIQUE(source, symbol, data_type, key_path, asof, version_seq)
    );`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_feed_data_lookup ON feed_data(symbol, data_type, key_path, asof);');

    db.exec(`CREATE TABLE IF NOT EXISTS feed_single_source (
      data_type TEXT NOT NULL,
      key_path_prefix TEXT NOT NULL,
      reason TEXT,
      PRIMARY KEY (data_type, key_path_prefix)
    );`);

    db.exec(`CREATE VIEW IF NOT EXISTS feed_data_latest AS
      SELECT f.* FROM feed_data f
      WHERE f.version_seq = (
        SELECT MAX(version_seq) FROM feed_data f2
        WHERE f2.source = f.source AND f2.symbol IS f.symbol
          AND f2.data_type = f.data_type AND f2.key_path = f.key_path
          AND f2.asof = f.asof
      );`);

    db.exec(`CREATE VIEW IF NOT EXISTS feed_data_usable AS
      SELECT l.*,
        CASE
          WHEN l.status IN ('degraded','missing','stale') THEN l.status
          WHEN l.ttl IS NOT NULL AND (strftime('%s', l.asof) + l.ttl) < strftime('%s','now') THEN 'stale'
          ELSE l.status
        END AS effective_status
      FROM feed_data_latest l;`);

    // 第 35 条步 1（R1 拍板）：外部 AI 观点表。原 08 写「由第 33 条建、本条不建」，第 33 条已取消 → 按 20 号卡第五节并入本条。
    // 结构边界：不设 rating / direction / grade / target_price 列 —— 评级与档位只能由代码枚举生成（07 L153 D6）。
    db.exec(`CREATE TABLE IF NOT EXISTS external_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL DEFAULT '',
      claim_date TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      model_name TEXT NOT NULL,
      prompt_version TEXT NOT NULL,
      version_seq INTEGER NOT NULL DEFAULT 1,
      claim_type TEXT NOT NULL DEFAULT 'opinion',
      claim_text TEXT NOT NULL,
      evidence_json TEXT,
      asof TEXT,
      entry_time TEXT NOT NULL,
      UNIQUE(symbol, claim_date, agent_name, model_name, prompt_version, version_seq)
    );`);
    db.exec(`CREATE VIEW IF NOT EXISTS feed_data_arbitrated AS
      SELECT a.symbol, a.data_type, a.key_path, a.asof, a.effective_status, a.source_cnt, a.rep_id,
             u.value_json, u.three_state, u.status AS rep_status, u.source AS rep_source
      FROM (
        SELECT x.symbol, x.data_type, x.key_path, x.asof,
          CASE
            WHEN SUM(CASE WHEN x.effective_status = 'degraded' THEN 1 ELSE 0 END) > 0 THEN 'degraded'
            WHEN SUM(CASE WHEN x.effective_status = 'missing'  THEN 1 ELSE 0 END) > 0 THEN 'missing'
            WHEN SUM(CASE WHEN x.effective_status = 'stale'    THEN 1 ELSE 0 END) > 0 THEN 'stale'
            WHEN COUNT(DISTINCT x.source) = 1
                 AND EXISTS (SELECT 1 FROM feed_single_source s
                              WHERE s.data_type = x.data_type AND x.key_path GLOB s.key_path_prefix)
              THEN 'single_source'
            WHEN COUNT(DISTINCT x.source) = 1 THEN 'degraded'
            ELSE 'ok'
          END AS effective_status,
          COUNT(DISTINCT x.source) AS source_cnt,
          (SELECT u2.id FROM feed_data_usable u2
            WHERE u2.symbol = x.symbol AND u2.data_type = x.data_type
              AND u2.key_path = x.key_path AND u2.asof = x.asof
            ORDER BY CASE u2.source
              WHEN 'local_deterministic' THEN 0
              WHEN 'sync_from_station' THEN 1
              WHEN 'fallback_internal' THEN 2
              ELSE 3 END, u2.id
            LIMIT 1) AS rep_id
        FROM feed_data_usable x
        GROUP BY x.symbol, x.data_type, x.key_path, x.asof
      ) a
      JOIN feed_data_usable u ON u.id = a.rep_id;`);

    // 先标记已就绪再播种：seedSingleSource → getDb() 在本轮首次访问 DB 时若仍把 dbFullInit 当 false，会递归 initDb 直到栈溢出。
    dbFullInit = true;
    // 单源清单播种（第十七次裁定 1-a：24 行）。此前只在测试里播种，生产启动不播种＝清单恒空、所有单源字段恒降级（阻塞 A-2）。
    // 放在初始化末尾并延迟 require，避免 feedIngest ↔ db 循环依赖；播种失败不阻断初始化（视图按「清单外单源降级」保守处理）。
    try {
      require('./feedIngest').seedSingleSource();
    } catch (e) {
      console.warn('[DB] 单源清单播种失败（视图将保守降级）:', e.message);
    }

    console.log(`[DB] sqlite ready at ${DB_PATH}`);
  } catch (e) {
    console.error('[DB] init failed:', e.message);
    try { if (db) db.close(); } catch (_) {}
    db = null; // 允许后续重试
    dbFullInit = false;
    dbLedgerSchema = false;
    throw e;
  }
  return db;
}

function getDb() {
  if (!db || !dbFullInit) initDb();
  return db;
}

function isReady() {
  return db != null && dbFullInit;
}

// [#012] 离线守卫用：关闭临时库连接，避免清理临时目录时 EBUSY。生产路径不调用。
function closeDb() {
  if (db) {
    try { db.close(); } catch (e) { console.error('[DB] close failed:', e && e.message); }
    db = null;
    dbFullInit = false;
    dbLedgerSchema = false;
  }
}

// ---------- series（时序 + 五要素 + 边际）----------

function upsertSeries({ symbol, metric, asOf, value, source, fetchedAt, extra }) {
  const d = getDb();
  const fa = fetchedAt || nowIso();
  d.prepare(
    `INSERT INTO series (symbol, metric, as_of, value, source, fetched_at, extra)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(symbol, metric, as_of) DO UPDATE SET
       value=excluded.value, source=excluded.source, fetched_at=excluded.fetched_at, extra=excluded.extra`
  ).run(symbol, metric, asOf, value, source, fa, extra != null ? JSON.stringify(extra) : null);
}

function getSeries(symbol, metric) {
  const d = getDb();
  const rows = d.prepare(
    `SELECT * FROM series WHERE symbol=? AND metric=? ORDER BY as_of ASC`
  ).all(symbol, metric);
  return rows.map((r) => ({ ...r, extra: r.extra ? JSON.parse(r.extra) : null }));
}

// 在 getSeries 基础上直接计算 变化率 与 边际变化（规则三：变化率 + 边际 + 方向）。
// 变化率 = (当前-前值)/|前值|×100%；边际变化 = 当期变化率 - 上期变化率。
function getSeriesWithMarginal(symbol, metric) {
  const rows = getSeries(symbol, metric);
  return rows.map((r, i) => {
    const prev = i > 0 ? rows[i - 1] : null;
    const prev2 = i > 1 ? rows[i - 2] : null;
    let changePct = null;
    let marginal = null;
    let direction = null;
    if (prev && prev.value != null && r.value != null && prev.value !== 0) {
      const chg = ((r.value - prev.value) / Math.abs(prev.value)) * 100;
      changePct = Math.round(chg * 100) / 100;
      direction = chg > 0 ? 'up' : chg < 0 ? 'down' : 'flat';
      if (prev2 && prev2.value != null && prev2.value !== 0 && prev.value !== 0) {
        const prevChg = ((prev.value - prev2.value) / Math.abs(prev2.value)) * 100;
        marginal = Math.round((chg - prevChg) * 100) / 100;
      }
    }
    return { ...r, changePct, marginal, direction };
  });
}

// ---------- data_points（标量 + 五要素 + TTL）----------

function upsertDataPoint({ symbol, key, value, valueText, asOf, source, validUntil, fetchedAt, extra, ttlType }) {
  const d = getDb();
  const fa = fetchedAt || nowIso();
  const vu = validUntil || new Date(Date.now() + ttlMs(ttlType || 'financial')).toISOString();
  d.prepare(
    `INSERT INTO data_points (symbol, key, value, value_text, as_of, source, fetched_at, valid_until, extra)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(symbol, key) DO UPDATE SET
       value=excluded.value, value_text=excluded.value_text, as_of=excluded.as_of,
       source=excluded.source, fetched_at=excluded.fetched_at, valid_until=excluded.valid_until, extra=excluded.extra`
  ).run(symbol, key, value != null ? value : null, valueText != null ? valueText : null, asOf != null ? asOf : null, source != null ? source : null, fa, vu, extra != null ? JSON.stringify(extra) : null);
}

function getDataPoint(symbol, key) {
  const d = getDb();
  const r = d.prepare(`SELECT * FROM data_points WHERE symbol=? AND key=?`).get(symbol, key);
  if (!r) return null;
  const valid = r.valid_until ? new Date(r.valid_until).getTime() > Date.now() : true;
  return { ...r, extra: r.extra ? JSON.parse(r.extra) : null, isFresh: valid };
}

// 读取某股票全部标量数据点（供 /api/db/datapoints 使用），附 isFresh 新鲜度。
function getDataPoints(symbol) {
  const d = getDb();
  const rows = d.prepare(`SELECT * FROM data_points WHERE symbol=? ORDER BY key ASC`).all(symbol);
  return rows.map((r) => {
    const valid = r.valid_until ? new Date(r.valid_until).getTime() > Date.now() : true;
    return { ...r, extra: r.extra ? JSON.parse(r.extra) : null, isFresh: valid };
  });
}

// ---------- analysis_snapshots（分析期数据锁定）----------

function saveSnapshot({ symbol, snapshotId, range, payload }) {
  const d = getDb();
  d.prepare(
    `INSERT INTO analysis_snapshots (symbol, snapshot_id, range, created_at, payload)
     VALUES (?,?,?,?,?)
     ON CONFLICT(symbol, snapshot_id) DO UPDATE SET
       range=excluded.range, created_at=excluded.created_at, payload=excluded.payload`
  ).run(symbol, snapshotId, range || null, nowIso(), JSON.stringify(payload));
}

function getLatestSnapshot(symbol) {
  const d = getDb();
  const r = d.prepare(`SELECT * FROM analysis_snapshots WHERE symbol=? ORDER BY created_at DESC LIMIT 1`).get(symbol);
  if (!r) return null;
  return { ...r, payload: r.payload ? JSON.parse(r.payload) : null };
}

function getSnapshots(symbol, limit = 10) {
  const d = getDb();
  return d.prepare(`SELECT snapshot_id, range, created_at FROM analysis_snapshots WHERE symbol=? ORDER BY created_at DESC LIMIT ?`).all(symbol, limit);
}

// 健康检查：返回库状态 + 各表行数（供 /api/db/health 使用）
function getDbInfo() {
  const result = { path: DB_PATH, ready: isReady(), tables: {} };
  if (!db) return result;
  for (const t of ['series', 'data_points', 'analysis_snapshots']) {
    try {
      result.tables[t] = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    } catch {
      result.tables[t] = -1;
    }
  }
  return result;
}

module.exports = {
  DB_PATH,
  initDb,
  getDb,
  getLedgerDb,
  ensureRuntimeBugSchema,
  RUNTIME_BUG_SCHEMA_SQL,
  isReady,
  closeDb,
  ttlMs,
  // series
  upsertSeries,
  getSeries,
  getSeriesWithMarginal,
  // data_points
  upsertDataPoint,
  getDataPoint,
  getDataPoints,
  // snapshots
  saveSnapshot,
  getLatestSnapshot,
  getSnapshots,
  // meta
  getDbInfo,
};
