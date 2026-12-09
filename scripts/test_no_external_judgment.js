// scripts/test_no_external_judgment.js — 验收 6：外部供料不得携带判断（21 词 × 3 模板全拦，本机计算放行）
process.env.SA_DB_PATH = 'tmp/r35-t2.db';
const fs = require('fs');
if (fs.existsSync(process.env.SA_DB_PATH)) fs.unlinkSync(process.env.SA_DB_PATH);
// C1 后（token 已轮换为随机值写用户环境变量）：测试自锚定 token，避免继承生产 token 导致 401；只改传入的 token 字面量，不放宽任何闸
process.env.FEED_TOKEN_EXTERNAL = 'dev-external';
const feedIngest = require('../lib/feedIngest');

const toks = feedIngest.whitelist().blacklist_tokens;
let pass = 0, fail = 0;
function expect(name, cond, extra) { if (cond) pass += 1; else { fail += 1; console.log('FAIL', name, JSON.stringify(extra || '')); } }

// 21 词 × 3 种模板：全部必须被拒（黑名单或白名单任一即可）
for (const t of toks) {
  for (const [dt, kp] of [['news', 'news.' + t], ['valuation_input', 'valuation_input.' + t], ['sector_hot', 'sector_hot.BK1001.A.' + t]]) {
    const r = feedIngest.rejectJudgment(kp, dt, 'external_agent');
    expect('external 拒绝 ' + kp, r.reject === true, r);
    const w = feedIngest.rejectJudgment(kp, dt, 'sync_from_station');
    expect('sync 同一套闸 ' + kp, w.reject === true, w);
  }
}
// 本机计算不受此约束（fairvalue 由本机算，可写）
expect('local fairvalue 放行', feedIngest.ingestLocal({ data_type: 'deterministic_output', key_path: 'deterministic_output.fairvalue_local', value_json: '18.7' }).ok === true);
// 干净 key 外部可写
expect('external 干净 key 放行', feedIngest.ingestExternal({ data_type: 'valuation_input', key_path: 'valuation_input.pe_ttm', value_json: '12.5' }, 'dev-external').ok === true);
// 词表规模对齐 08 v15
expect('黑名单 21 词', toks.length === 21, toks.length);
expect('值黑名单 64 词', feedIngest.whitelist().value_blacklist.length === 64, feedIngest.whitelist().value_blacklist.length);

// R3–R9 显式用例（白名单锁定门禁）

// ---- R3–R9 显式用例（08 §6 第 4 条主守卫 / 白名单锁定门禁，逐条具名）----
const ext = (dt, kp, v) => feedIngest.ingestExternal({ data_type: dt, key_path: kp, value_json: v == null ? '12.5' : v }, 'dev-external');
expect('R3 驼峰 fairValue_center 拒', ext('valuation_input', 'valuation_input.fairValue_center').ok === false && /黑名单/.test(ext('valuation_input', 'valuation_input.fairValue_center').reason));
expect('R4 target_price_range 拒', ext('valuation_input', 'valuation_input.target_price_range').ok === false);
expect('R5 fair_value_range 拒', ext('valuation_input', 'valuation_input.fair_value_range').ok === false);
expect('R6 rating_letter 拒', ext('valuation_input', 'valuation_input.rating_letter').ok === false);
expect('R7 换 data_type verdict_hint 拒', ext('macro_event', 'macro_event.verdict_hint', '"1"').ok === false);
expect('tp 反例 news.tp_price_note 拒', ext('news', 'news.tp_price_note', '"x"').ok === false);
expect('tp 正例 quote.tp_note 放', ext('quote', 'quote.tp_note', '3.5').ok === true);
expect('R8 正例 valuation_input.pe_ttm 放', ext('valuation_input', 'valuation_input.pe_ttm', '12.5').ok === true);
const r9 = feedIngest.ingestLocal({ data_type: 'deterministic_output', key_path: 'deterministic_output.fairvalue_local', value_json: JSON.stringify({ value: 18.7, calc_version: 'r35-local-v1' }) });
expect('R9 正例 local fairvalue_local + calc_version 放', r9.ok === true, r9);

console.log(`[test_no_external_judgment] ${pass}/${pass + fail} 通过，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
