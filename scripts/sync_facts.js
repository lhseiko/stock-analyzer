// scripts/sync_facts.js — 第 35 条 同步器（站内旧表 → feed_data，唯一走 ingestSync 的脚本）
//
// 硬约束（外审 P2-5）：本文件不得 import db，也不得出现 feed_data 表名的 SQL 写入；
// 读旧表走 feedIngest.readLegacySnapshot()，写表走 feedIngest.ingestSync()。
// 只搬运「数值型 / 已登记文本型」字段，业务判断一律不搬。

const feedIngest = require('../lib/feedIngest');

// data_points.key → feed_data(data_type, key_path) 映射；未登记的一律跳过（不猜语义）
const MAP = {
  current_price: ['quote', 'quote.price'],
  open: ['quote', 'quote.open'],
  high: ['quote', 'quote.high'],
  low: ['quote', 'quote.low'],
  prev_close: ['quote', 'quote.prev_close'],
  change_pct: ['quote', 'quote.change_pct'],
  volume: ['quote', 'quote.volume'],
  amount: ['quote', 'quote.amount'],
  turnover: ['quote', 'quote.turnover'],
  market_cap: ['quote', 'quote.market_cap'],
  // 观察期修复 D1（2026-12-08）：删掉「industry_pe_avg → 个股 PE_TTM」这条错语义映射（行业均值不是个股 PE）；
  //    旧表真实 key 是 pb_mrq（不是 pb），按白名单 valuation_input.pb 对齐；未登记语义的一律跳过（不猜）。
  pe_ttm: ['valuation_input', 'valuation_input.pe_ttm'],
  pb_mrq: ['valuation_input', 'valuation_input.pb'],
  dividend_yield: ['valuation_input', 'valuation_input.dividend_yield'],
  eps: ['valuation_input', 'valuation_input.eps'],
  bvps: ['valuation_input', 'valuation_input.bvps'],
};

// [第84条] asof 口径：date-only（如 2026-12-07）归一为北京秒级 00:00:00，其余原样（不把 ISO 塞进 quote 行）
function bjAsofOf(v) {
  const a = String(v == null ? "" : v).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(a) ? a + " 00:00:00" : a;
}

function run(opts) {
  const limit = (opts && opts.limit) || 500;
  // 观察期修复 D2（2026-12-08）：只搬「近 N 天」的快照，避免把两个月前的旧 as_of 当当日供料写进表。
  const freshDays = (opts && opts.freshDays) || 7;
  const freshFloor = Date.now() - freshDays * 86400000;
  const freshOk = (a) => {
    if (!a) return false;
    const t = Date.parse(String(a).length <= 10 ? a + "T00:00:00Z" : a);
    return Number.isFinite(t) && t >= freshFloor;
  };
  const rows = feedIngest.readLegacySnapshot(limit);
  let wrote = 0, skipped = 0, rejected = 0, stale = 0;
  for (const r of rows) {
    const m = MAP[r.key];
    if (!m) { skipped += 1; continue; }
    if (typeof r.value !== 'number' || !Number.isFinite(r.value)) { skipped += 1; continue; }
    if (!freshOk(r.as_of || r.fetched_at)) { stale += 1; continue; }
    const res = feedIngest.ingestSync({
      symbol: r.symbol, data_type: m[0], key_path: m[1],
      // [第84条] asof 口径：date-only（如 2026-12-07）归一为北京秒级 00:00:00，其余原样（禁把 ISO 塞进 quote 行）
      value_json: JSON.stringify(r.value), three_state: 'observed',
      asof: bjAsofOf(r.as_of || r.fetched_at),
    });
    if (res.ok) wrote += 1; else rejected += 1;
  }
  return { scanned: rows.length, wrote, skipped, rejected, stale, freshDays };
}

// 自证（P2-5）：不 import db；本文件只在注释里出现 feed_data 字样
function selfCheck() {
  const fs = require('fs');
  const src = fs.readFileSync(__filename, 'utf8');
  const code = src.split(/\r?\n/).filter((l) => !l.trim().startsWith('//'));
  const badDb = code.some((l) => /require\('\.\.\/lib\/db'\)|require\('\.\/db'\)/.test(l));
  const badSql = code.some((l) => /INSERT\s+INTO|db\.exec|db\.prepare/.test(l));
  const needle = 'feed' + '_data';   // 拼接写法：本文件源码内不出现该字面串
  const nameInCode = code.some((l) => l.includes(needle));
  return { no_db_import: !badDb, no_sql_write: !badSql, table_name_only_in_comment: !nameInCode };
}

if (require.main === module) {
  const r = run({});
  const c = selfCheck();
  console.log('[sync_facts] ' + JSON.stringify(r) + ' selfCheck=' + JSON.stringify(c));
  if (!c.no_db_import || !c.no_sql_write || !c.table_name_only_in_comment) {
    console.error('[sync_facts] P2-5 自证失败');
    process.exit(1);
  }
}

module.exports = { run, selfCheck, MAP };
