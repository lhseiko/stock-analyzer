// scripts/test_r47_snapshot.js — 第 47 条 S2 守卫：快照持久化（lib/decisionSnapshot.js，零网络）
// 覆盖：三档时刻边界 / 三件门控判陈旧 / 指纹 16 位 / res 必须 6 源 / 原子写 / 节流 1 次 / 单飞
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const DS = require(path.join(ROOT, 'lib/decisionSnapshot.js'));

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }

const TEST_SYMBOL = 'R47TEST';
const f = DS.fileOf(TEST_SYMBOL);
function cleanup() { try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) {} }

// 北京时区 → epoch ms（写死 UTC+8，测试机时区无关）
function bj(y, m, d, hh, mm, ss) { return Date.UTC(y, m - 1, d, hh - 8, mm, ss || 0); }

console.log('\n[用例1 三档时刻边界（北京时区）]');
{
  ok(DS.sessionSlot(bj(2026, 12, 10, 0, 0)).slot === '盘前', '00:00 → 盘前');
  ok(DS.sessionSlot(bj(2026, 12, 10, 9, 29, 59)).slot === '盘前', '09:29:59 → 盘前');
  ok(DS.sessionSlot(bj(2026, 12, 10, 9, 30)).slot === '盘中', '09:30:00 → 盘中（边界含）');
  ok(DS.sessionSlot(bj(2026, 12, 10, 15, 39, 59)).slot === '盘中', '15:39:59 → 盘中');
  ok(DS.sessionSlot(bj(2026, 12, 10, 15, 40)).slot === '收盘后', '15:40:00 → 收盘后（边界含）');
  const pre = DS.sessionSlot(bj(2026, 12, 10, 8, 0));
  const mid = DS.sessionSlot(bj(2026, 12, 10, 10, 0));
  const post = DS.sessionSlot(bj(2026, 12, 10, 16, 0));
  ok(pre.slotStartAt === bj(2026, 12, 10, 0, 0), '盘前档起点 = 当日 00:00');
  ok(mid.slotStartAt === bj(2026, 12, 10, 9, 30), '盘中档起点 = 当日 09:30');
  ok(post.slotStartAt === bj(2026, 12, 10, 15, 40), '收盘后档起点 = 当日 15:40');
}

console.log('\n[用例2 写快照：res 必须 6 源 + 指纹 16 位 + 原子落盘]');
cleanup();
{
  let threw = false;
  try { DS.save(TEST_SYMBOL, { res: [1, 2, 3, 4, 5] }); } catch (e) { threw = true; }
  ok(threw, 'res 只有 5 项 → 抛错（不允许半份快照落盘）');

  const res = [
    { sections: { conclusion: { overallRating: '低估' } } },
    { judgment: { verdict: '看涨' } },
    { fundamental: { score: 70 } },
    { data: { longTerm: { verdict: '上行' } } },
    { industry: { induName: '医疗器械' } },
    { judgment: { verdict: '看多' } }
  ];
  const snap = DS.save(TEST_SYMBOL, { res, prosperity: { success: true, verdict: { tone: 'bull' } }, appVersion: 'test-ver-a', now: bj(2026, 12, 10, 16, 10) });
  ok(fs.existsSync(f), '快照文件已落盘 ' + path.basename(f));
  ok(!fs.existsSync(f + '.tmp'), '无 .tmp 残留（rename 成功）');
  ok(snap.decisionSchemaVersion === 'v1', 'decisionSchemaVersion = v1');
  ok(snap.sessionSlot === '收盘后', '生成时刻 16:10 → 档位「收盘后」');
  ok(snap.fingerprints.length === 6, '指纹 6 条');
  ok(snap.fingerprints.every(x => /^[0-9a-f]{16}$/.test(x)), '指纹均为 16 位 hex（SHA-256 前 16）');
  ok(snap.fingerprints[0] === DS.fingerprintOf(res[0]), '指纹可复算（同对象 → 同值）');
  ok(snap.prosperity && snap.prosperity.verdict.tone === 'bull', '景气度随快照一起存（五标准② 不丢）');
  ok(JSON.parse(fs.readFileSync(f, 'utf8')).res.length === 6, '磁盘上确实是 6 源原始数组');
}

console.log('\n[用例3 判陈旧：三件门控]');
{
  const same = DS.read(TEST_SYMBOL, { appVersion: 'test-ver-a', now: bj(2026, 12, 10, 16, 20) });
  ok(same.fresh === true && same.reasons.length === 0, '同档同版本 → fresh');

  // 版本号故意用与日期无关的假值：真实 APP_VERSION 每次升版都会变，测试不该被它带红
  const ver = DS.read(TEST_SYMBOL, { appVersion: 'test-ver-b', now: bj(2026, 12, 10, 16, 20) });
  ok(ver.stale === true && ver.reasons.indexOf('app-version') >= 0, 'APP_VERSION 不符 → stale(app-version)');

  const nextDay = DS.read(TEST_SYMBOL, { appVersion: 'test-ver-a', now: bj(2026, 12, 11, 8, 0) });
  ok(nextDay.stale === true, '次日盘前 → stale');
  ok(nextDay.reasons.indexOf('slot') >= 0 && nextDay.reasons.indexOf('expired') >= 0, '理由含 slot + expired（跨档跨日双命中）');

  // 同日前一档：盘中 10:00 写的快照，收盘后 16:00 读 → 档位不符 + 早于本档起点
  DS.save(TEST_SYMBOL, { res: [{ a: 1 }, { a: 2 }, { a: 3 }, { a: 4 }, { a: 5 }, { a: 6 }], appVersion: 'test-ver-a', now: bj(2026, 12, 10, 10, 0) });
  const intr = DS.read(TEST_SYMBOL, { appVersion: 'test-ver-a', now: bj(2026, 12, 10, 16, 0) });
  ok(intr.stale === true, '同日前一档（盘中快照 vs 收盘后查询）→ stale');
  ok(intr.reasons.indexOf('slot') >= 0 && intr.reasons.indexOf('expired') >= 0, '理由含 slot + expired');

  const none = DS.read('000000', { appVersion: 'test-ver-a', now: bj(2026, 12, 10, 10, 0) });
  ok(none.snapshot === null && none.reasons.indexOf('no-snapshot') >= 0, '无快照 → no-snapshot（不抛）');
}

console.log('\n[用例4 节流：同档自动重算只授权 1 次]');
{
  DS._resetRuntime();
  const t = bj(2026, 12, 10, 10, 0);
  ok(DS.grantAuto(TEST_SYMBOL, t) === true, '第一次授权 = true');
  ok(DS.grantAuto(TEST_SYMBOL, t) === false, '第二次授权 = false（同档封顶 1 次）');
  ok(DS.autoUsed(TEST_SYMBOL, t) === 1, '已用计数 = 1');
  ok(DS.grantAuto(TEST_SYMBOL, bj(2026, 12, 10, 16, 0)) === true, '换档后额度重置（收盘后 → true）');
}

console.log('\n[用例5 单飞：同股只允许一把在飞]');
{
  DS._resetRuntime();
  ok(DS.beginFlight(TEST_SYMBOL, 'save') === true, '第一把拿到锁');
  ok(DS.beginFlight(TEST_SYMBOL, 'save') === false, '第二把被拒（不排队）');
  const st = DS.flightState(TEST_SYMBOL);
  ok(st.running === true && st.kind === 'save', '状态可查（running/kind）');
  DS.endFlight(TEST_SYMBOL);
  ok(DS.beginFlight(TEST_SYMBOL, 'save') === true, '释放后可再拿锁');
  DS.endFlight(TEST_SYMBOL);
}

console.log('\n[用例6 手动重算去重：同股 3 秒只受理一次（按钮幂等）]');
{
  DS._resetRuntime();
  const t = bj(2026, 12, 10, 10, 0);
  ok(DS.grantManual(TEST_SYMBOL, t) === true, '首次受理 = true');
  ok(DS.grantManual(TEST_SYMBOL, t + 1000) === false, '1 秒后连点 = false（合并）');
  ok(DS.grantManual(TEST_SYMBOL, t + 2900) === false, '2.9 秒仍 = false');
  ok(DS.grantManual(TEST_SYMBOL, t + 3100) === true, '3.1 秒后 = true（窗口外重新受理）');
  ok(DS.MANUAL_WINDOW_MS === 3000, '去重窗口 = 3000ms');
}

console.log('\n[用例7 代码归一 + 路径]');
{
  ok(DS.normSymbol('sh600460') === '600460', '去 sh 前缀');
  ok(DS.normSymbol('600460.SS') === '600460', '去 .SS 后缀');
  ok(DS.fileOf('600460').endsWith(path.join('decision_snapshots', '600460.json')), '路径 = decision_snapshots/600460.json');
  ok(DS.SOURCE_KEYS.length === 6, 'SOURCE_KEYS = 6 源固定顺序');
}

cleanup();
const bad = results.filter(r => !r.pass);
console.log('\n结果：' + (results.length - bad.length) + '/' + results.length + ' 通过');
process.exit(bad.length ? 1 : 0);
