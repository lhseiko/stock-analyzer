// scripts/r37_sina_verify.js — 第 37 条 V1 步骤 0：sina 串日行（前一日数据重复落到次日）检测与剔除
// @test-scope: local
//
// 背景（07-最终方案 §二 步骤 0）：
//   sina 自动采集在 12-07 深夜对若干标的未更新，把 12-07 收盘的四档值又写成 12-08 一行，
//   导致同一标的连续两日四档「逐字全同」。这类行若留在库里，5/20 日累计会把同一天算两遍。
//
// 处置口径（与 07 一致，取「标注剔除」而非物理删除）：
//   capitalFlowLedger 的所有读路径都带 `status='ok'` 过滤（capitalFlowLedger.js:110/167/235/256），
//   因此把脏行 status 改为 'stale-dup' 即等于「从统计中剔除」，同时保留原始行可审计、可回滚。
//   物理 DELETE 会破坏审计链，且无法回答「谁删的」这类质询，故本脚本不删行。
//
// 用法：
//   node scripts/r37_sina_verify.js            # 只检不写（默认）
//   node scripts/r37_sina_verify.js --apply    # 备份后把脏行 status 改 'stale-dup'
//   node scripts/r37_sina_verify.js --since 2026-12-06 --apply
//   node scripts/r37_sina_verify.js --rollback data/backfill/r37-dup-backup-<ts>.json
//
// 判据（三条同时成立才算串日，避免误杀）：
//   ① 同一 symbol、相邻两个交易日，两条 sina 行的四档与 net_amount 完全相等（到小数点后任意位）；
//   ② 后一日的 fetched_at 早于后一日 00:00（北京时间）之后的「前一交易日收盘后」时段——即
//      这条次日行其实是前一日收盘后写入的；
//   ③ 前一日行存在且 status='ok'。
'use strict';
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const DB_PATH = process.env.SA_DB_PATH || path.join(ROOT, 'data', 'stock_analyzer.db');
const BACKUP_DIR = path.join(ROOT, 'data', 'backfill');
const FIELDS = ['super_large_net', 'large_net', 'medium_net', 'small_net', 'net_amount'];

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const sinceIdx = argv.indexOf('--since');
const SINCE = sinceIdx >= 0 ? argv[sinceIdx + 1] : '2026-12-06';
const rollbackIdx = argv.indexOf('--rollback');
const ROLLBACK = rollbackIdx >= 0 ? argv[rollbackIdx + 1] : null;

function beijingDateOf(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function open(readOnly) {
  return new DatabaseSync(DB_PATH, { readOnly });
}

if (ROLLBACK) {
  const backup = JSON.parse(fs.readFileSync(path.resolve(ROLLBACK), 'utf8'));
  const db = open(false);
  let n = 0;
  for (const r of backup.rows || []) {
    db.prepare(`UPDATE capital_flow_daily SET status=? WHERE symbol=? AND trade_date=? AND source=?`).run(r.status_before || 'ok', r.symbol, r.trade_date, r.source);
    n++;
  }
  db.close();
  console.log(`回滚完成：${n} 行 status 已还原（依据 ${path.basename(ROLLBACK)}）`);
  process.exit(0);
}

const db = open(!APPLY);
const rows = db.prepare(`SELECT symbol, trade_date, source, status, fetched_at, ${FIELDS.join(', ')}
  FROM capital_flow_daily WHERE source='sina' AND trade_date>=? ORDER BY symbol, trade_date`).all(SINCE);

const bySymbol = new Map();
for (const r of rows) {
  if (!bySymbol.has(r.symbol)) bySymbol.set(r.symbol, []);
  bySymbol.get(r.symbol).push(r);
}

const suspects = [];
const ignored = [];
for (const [symbol, list] of bySymbol) {
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1], cur = list[i];
    if (prev.status !== 'ok') continue;
    const sameTiers = FIELDS.every((f) => String(prev[f]) === String(cur[f]));
    if (!sameTiers) continue;
    // ② 次日行的 fetched_at 紧跟前一日行（≤12 小时）：正常采集是「每交易日收盘后 23 时左右写一次」，
    //    两条相隔不到半天却分属两个交易日 → 后一条是前一条的回放/回填，不是新一天的真实数据。
    const gapMs = new Date(cur.fetched_at).getTime() - new Date(prev.fetched_at).getTime();
    if (!(gapMs > 0 && gapMs <= 12 * 3600 * 1000)) {
      ignored.push({ symbol, trade_date: cur.trade_date, gapMs, reason: '四档全同但写入相隔超 12 小时，需人工确认' });
      continue;
    }
    suspects.push({
      symbol, trade_date: cur.trade_date, source: cur.source, status_before: cur.status,
      prev_trade_date: prev.trade_date, prev_fetched_at: prev.fetched_at, fetched_at: cur.fetched_at,
      super_large_net: cur.super_large_net, large_net: cur.large_net,
      medium_net: cur.medium_net, small_net: cur.small_net, net_amount: cur.net_amount,
    });
  }
}

console.log(`[r37_sina_verify] 库=${DB_PATH} since=${SINCE} 模式=${APPLY ? 'apply' : 'dry-run'}`);
console.log(`  扫描 sina 行 ${rows.length} 条，命中串日 ${suspects.length} 条，待人工确认 ${ignored.length} 条`);
for (const s of suspects) {
  console.log(`  ✗ ${s.symbol} ${s.trade_date}（与前一日 ${s.prev_trade_date} 四档逐字全同）净额=${s.net_amount} fetched=${s.fetched_at}`);
}
for (const g of ignored) console.log(`  ? ${g.symbol} ${g.trade_date} ${g.reason}`);

if (!suspects.length) {
  db.close();
  console.log('  无串日行，无需处置');
  process.exit(0);
}
if (!APPLY) {
  db.close();
  console.log('\n  dry-run：如确认无误，加 --apply 执行（会先备份到 data/backfill/）');
  process.exit(0);
}

// 备份 → 改 status
fs.mkdirSync(BACKUP_DIR, { recursive: true });
const ts = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace(/[-:T]/g, '').slice(0, 14);
const backupPath = path.join(BACKUP_DIR, `r37-dup-backup-${ts}.json`);
fs.writeFileSync(backupPath, JSON.stringify({ created_at: new Date().toISOString(), db: DB_PATH, rows: suspects }, null, 2));

const upd = db.prepare(`UPDATE capital_flow_daily SET status='stale-dup'
  WHERE symbol=? AND trade_date=? AND source=? AND status='ok'`);
let n = 0;
for (const s of suspects) n += Number(upd.run(s.symbol, s.trade_date, s.source).changes || 0);
db.close();
console.log(`\n  已剔除 ${n} 行（status → 'stale-dup'，读路径自动跳过）；备份：${path.relative(ROOT, backupPath)}`);
console.log(`  回滚：node scripts/r37_sina_verify.js --rollback ${path.relative(ROOT, backupPath)}`);
