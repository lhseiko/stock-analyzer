// scripts/test_r52_longterm_ready.js — 第 52 条 S4 守卫③：⑤「长期判断未就绪」修复（S6-a/b/c）
// 零网络、零真实 AI：静态断言接线 + 真跑 decisionSnapshot.patchSource / save 的落盘行为。
// 覆盖（≥16 断言）：长判断独立预算 25s / 首屏预算与 MIN_VALID 未动 / 缺源补拉 60s+3 轮 /
//   单源局部回写只改 res[index] / resNullAt 只记录不作判据 / ⑤ 三态文案 / 每会话一次闸
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const G2 = require(path.join(ROOT, 'public/js/stockDecisionG2.js'));
const snap = require(path.join(ROOT, 'lib/decisionSnapshot.js'));

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }

const NSD = fs.readFileSync(path.join(ROOT, 'public/js/newStockDecision.js'), 'utf8');

console.log('\n[用例1 S6-a 预算分层：长期判断独立 25s，首屏预算与 MIN_VALID 一律未动]');
ok(/var LTJ_TIMEOUT_MS = 60000;/.test(NSD), 'LTJ_TIMEOUT_MS = 60000（实测 3.1s 的 8 倍余量）');
ok(/var API_TIMEOUT_MS = 8000;/.test(NSD), '通用单接口预算仍 8s（其它 5 源零变化）');
ok(/var TOTAL_BUDGET_MS = 10000;/.test(NSD), '总预算仍 10s（首屏秒开不退化）');
ok(/var MIN_VALID = 3;/.test(NSD), 'MIN_VALID 仍 3（拍板红线：不许改）');
ok(/key: 'long-term-judgment'[\s\S]{0,160}timeoutMs: LTJ_TIMEOUT_MS/.test(NSD), 'APIS 第 6 项带 timeoutMs=LTJ_TIMEOUT_MS');
ok(/fetchJson\(url, a\.timeoutMs \|\| API_TIMEOUT_MS, onSettle, i\)/.test(NSD), 'loadFull 按源取超时（其余源仍走 8s）');
ok(/var DEEP_POLL_MAX_MS = 60000;/.test(NSD), '补拉上限 60s 不变');
ok(/var POLL_ROUNDS = 3;/.test(NSD), '3 轮保底常量 POLL_ROUNDS=3（M5 定死）');
ok(/Date\.now\(\) - pollStart > DEEP_POLL_MAX_MS && rounds >= POLL_ROUNDS/.test(NSD), '停止条件 = 60s 为主 + 满 3 轮（不采 30s 放弃）');
ok(/var SLOW_SOURCES = \[0, 5\];/.test(NSD), '慢源泛化为 [0 深度, 5 长期判断]（不再硬编码单源）');

console.log('\n[用例2 S6-b 每会话首读补拉一次 + 单源局部回写]');
ok(/var ltjPatched = \{\};/.test(NSD) && /if \(ltjPatched\[symbol\]\) return;/.test(NSD), 'ltjPatched 会话闸：同一只票只补一次');
ok(/function patchSnapshotSource\(symbol, index, value\)/.test(NSD), '前端有 patchSnapshotSource');
ok(/snapshotPath\(symbol\) \+ '\/source'/.test(NSD), '走 POST /api/decision-snapshot/:symbol/source（局部回写）');
ok(!/\.resNullAt/.test(NSD), '前端不读 resNullAt 作判据（该字段只在服务端记录；注释里提到不作依据）');
ok(/if \(!r \|\| !r\.fromSnapshot\) return;/.test(NSD), '补拉只针对「命中快照」路径（实拉路径交给轮询）');

// 真跑：造一份含 null 源的快照 → 局部回写第 6 源
console.log('\n[用例3 真跑 patchSource：只改 res[index]，另 5 源与指纹不变]');
const SYM = 'T52GUARD';
const file = snap.fileOf(SYM);
try {
  const res0 = [{ a: 1 }, { a: 2 }, { a: 3 }, { a: 4 }, { a: 5 }, null];
  const saved = snap.save(SYM, { res: res0, prosperity: null, appVersion: '20261211d', now: Date.now() });
  const before = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok(before.res[5] === null && before.resNullAt && before.resNullAt['5'] != null, '旧快照 res[5]=null → resNullAt 记下 index 5');
  ok(before.fingerprints[5] === null && before.fingerprints[0] != null, '指纹：null 源记 null，有数据源记哈希');

  const patched = snap.patchSource(SYM, 5, { judgment: { verdict: '看多' } });
  ok(patched.res.length === 6 && patched.res[5].judgment.verdict === '看多', 'index 5 被写入');
  ok(JSON.stringify(patched.res.slice(0, 5)) === JSON.stringify(res0.slice(0, 5)), '另 5 源逐字节未变（局部回写，不覆盖）');
  ok(patched.fingerprints[0] === before.fingerprints[0], '第 1 源指纹未变（不再全量重算）');
  ok(patched.fingerprints[5] != null && patched.resNullAt['5'] == null, '补上后 resNullAt 摘除 index 5');
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok(onDisk.res[5].judgment.verdict === '看多' && onDisk.patchedAt != null, '回写已落盘（patchedAt 有值）');

  let threw = false;
  try { snap.patchSource(SYM, 6, {}); } catch (e) { threw = /index 必须是/.test(e.message); }
  ok(threw, 'index 越界 → 抛错（不静默写坏文件）');

  let threw2 = false;
  try { snap.patchSource('T52NOSNAP', 1, {}); } catch (e) { threw2 = true; }
  ok(threw2 === false, '无快照 → 返回 null 不抛错（不凭空造快照）');
} finally {
  try { fs.unlinkSync(file); } catch { /* ignore */ }
}

console.log('\n[用例4 S6-c ⑤ 三态文案：计算中 / 未取到 / 未就绪（默认）]');
{
  const base = { rating: '合理', samedayVerdict: '震荡', fundamentalScore: 55, techVerdict: '震荡', prosperityTone: 'neutral', longTermVerdict: null };
  const itemOf = g => g.items.find(x => x.no === '⑤');
  ok(/长期判断计算中/.test(itemOf(G2.judge(Object.assign({}, base, { longTermState: 'pending' }))).note), 'pending → 「长期判断计算中（约 25s 内自动更新）」');
  ok(/未取到/.test(itemOf(G2.judge(Object.assign({}, base, { longTermState: 'failed' }))).note), 'failed → 「长期判断未取到（数据不足）」');
  ok(itemOf(G2.judge(base)).note === '长期判断未就绪', '无 state → 兜底「长期判断未就绪」（老调用零变化）');
  ok(itemOf(G2.judge(Object.assign({}, base, { longTermNote: '自定义原因', longTermState: 'failed' }))).note === '自定义原因', 'longTermNote 优先于 state');
  ok(itemOf(G2.judge(Object.assign({}, base, { longTermVerdict: '看多' }))).hit === true, '有枚举内 verdict → ⑤ 正常判（hit=true）');
  ok(itemOf(G2.judge(Object.assign({}, base, { longTermState: 'pending' }))).hit === null, '三态都仍是不可判（hit=null，不进分母）');
}

const fail = results.filter(r => !r.pass);
console.log('\n===== r52 长期判断守卫：' + (results.length - fail.length) + '/' + results.length + ' =====');
if (fail.length) { console.log('失败项：'); fail.forEach(f => console.log(' - ' + f.name)); process.exit(1); }
