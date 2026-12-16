// scripts/test_r84_asof_caliber.js — 第 84 条守卫：quote 行 asof 口径（行情时点）+ 独立标记键 + 写入闸 5 条
// 口径来源：dialogue/84-供料asof口径/07-最终方案.md v1.1 §五 A1-A5（会签三签齐，用户 2026-12-16 23:10「三条都按推荐来」）
process.env.SA_DB_PATH = 'tmp/r84-asof.db';
process.env.FEED_TOKEN_EXTERNAL = 'dev-external';
const fs = require('fs');
if (fs.existsSync(process.env.SA_DB_PATH)) fs.unlinkSync(process.env.SA_DB_PATH);

const feedIngest = require('../lib/feedIngest');
const { getDb } = require('../lib/db');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; } else { fail += 1; console.log('FAIL', name, extra == null ? '' : JSON.stringify(extra)); }
}
const T = 'dev-external';
// A4 需要 readField 走得通：库内登记 quote.price 为单源键（生产表口径，不改 feed_single_source 生产内容）
getDb().prepare('INSERT OR REPLACE INTO feed_single_source (data_type,key_path_prefix,reason) VALUES (?,?,?)')
  .run('quote', 'quote.price', '第84条守卫：单源行情价');
const SEC = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const last = (kp, sym) => getDb().prepare(
  "SELECT value_json, asof FROM feed_data WHERE key_path=? AND symbol=? ORDER BY id DESC LIMIT 1").get(kp, sym);

// A1 有行情 time → asof 就是行情时点（不再被采集时刻覆盖），且不写 collected 标记
const r1 = feedIngest.ingestExternal(
  { symbol: '600001', data_type: 'quote', key_path: 'quote.price', value_json: '10.5', asof: '2026-12-16 14:55:00' }, T);
ok('A1 asof = 行情时点', r1.ok === true && r1.asof === '2026-12-16 14:55:00' && r1.asof_source === 'quote', r1);
ok('A1 正常行情时点不写 collected 标记', !last('quote.asof_source', '600001'));

// A2 缺行情 time → 兜底为北京秒级（旧实现回 ISO，违反模板 :22）+ 落 quote.asof_source="collected"
const r2 = feedIngest.ingestExternal(
  { symbol: '600002', data_type: 'quote', key_path: 'quote.price', value_json: '20.5' }, T);
ok('A2 缺 time 兜底为北京秒级', r2.ok === true && SEC.test(r2.asof), r2);
const m2 = last('quote.asof_source', '600002');
ok('A2 落 quote.asof_source="collected" 且与主行同 asof',
  !!m2 && m2.value_json === '"collected"' && m2.asof === r2.asof, m2);

// A3 行情 time 跨交易日 → 落 quote.asof_stale="1"（旧「>1 自然日」判据挡不住周五 15:00 → 周六 10:00）
const r3 = feedIngest.ingestExternal(
  { symbol: '600003', data_type: 'quote', key_path: 'quote.price', value_json: '30.5', asof: '2026-12-15 14:55:00' }, T);
const m3 = last('quote.asof_stale', '600003');
ok('A3 跨交易日落 quote.asof_stale="1"',
  r3.ok === true && r3.asof_stale === '1' && !!m3 && m3.value_json === '"1"', { r3, m3 });

// A4 value_json 形状不变：库里仍是裸数字（禁把标记塞进 value_json 变对象），readField 拿 number
const rd = feedIngest.readField('600001', 'quote', 'quote.price');
ok('A4 readField 拿到 number 10.5', !!rd && typeof rd.value === 'number' && rd.value === 10.5, rd);
const raw4 = last('quote.price', '600001');
ok('A4 库里 value_json 仍是裸数字', !!raw4 && raw4.value_json === '10.5', raw4);

// A5 非法 asof（ISO）→ external quote 400，且拒因点名模板 :22
const r5 = feedIngest.ingestExternal(
  { symbol: '600004', data_type: 'quote', key_path: 'quote.price', value_json: '40.5', asof: '2026-12-16T02:00:00.000Z' }, T);
ok('A5 ISO asof 被 400 且点名 21-供料模板.md:22',
  r5.ok === false && r5.code === 400 && /21-供料模板\.md:22/.test(r5.reason), r5);

// 补充（防加严误伤）：sync 路径 date-only 归一 00:00:00，不拒收
const r6 = feedIngest.ingestSync(
  { symbol: '600005', data_type: 'quote', key_path: 'quote.price', value_json: '50.5', asof: '2026-12-07' });
ok('补充 sync date-only 归一 00:00:00 不 400',
  r6.ok === true && r6.asof === '2026-12-07 00:00:00', r6);

console.log(`[test_r84_asof_caliber] ${pass}/${pass + fail} 通过，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
