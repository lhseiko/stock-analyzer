/** 第127条：运行期 bug 台账自测（零外网；临时库 + 随机端口子进程） */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r127-ledger-'));
const dbFile = path.join(tmpDir, 'ledger.db');
process.env.SA_DB_PATH = dbFile;
process.env.SA_RUNTIME_BUG_LEDGER_TEST_ROOT = '1';

const db = require('../lib/db');
const L = require('../lib/runtimeBugLedger');
const daemon = require('../relay/secretary-daemon');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } }
function eq(a, b, msg) { ok(a === b, msg + '（期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a) + '）'); }
function cleanup() {
  try { db.closeDb(); } catch (_) {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
}
function reqJson(port, method, p, body, rawContentType) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const headers = {};
    if (data !== null) { headers['Content-Type'] = rawContentType || 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers, timeout: 8000 }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(buf); } catch (_) {} resolve({ status: res.statusCode, json, text: buf }); });
    });
    req.on('error', (e) => resolve({ status: -1, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: -1, error: 'timeout' }); });
    if (data !== null) req.write(data);
    req.end();
  });
}

(async () => {
  console.log('\n=== 第127条 运行期bug台账 自测 ===');
  // 1) 轻量连接只建台账表，不建业务表
  const conn = db.getLedgerDb();
  const tables = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
  ok(tables.length === 1 && tables[0] === 'runtime_bug_ledger', '轻量入口只创建 runtime_bug_ledger（不建业务表）');
  const cols = conn.prepare('PRAGMA table_info(runtime_bug_ledger)').all().map(r => r.name);
  for (const c of ['id','bug_key','source','component','event','severity','title','summary','error_text','evidence_json','status','occurrence_count','reopen_count','first_seen_at','last_seen_at','last_reopened_at','created_at','updated_at','fix_ref','note']) {
    ok(cols.includes(c), '表字段存在：' + c);
  }
  const idx = conn.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='runtime_bug_ledger'").all().map(r => r.name);
  for (const i of ['idx_runtime_bug_source','idx_runtime_bug_status','idx_runtime_bug_severity','idx_runtime_bug_first_seen']) ok(idx.includes(i), '索引存在：' + i);
  let constraint = false;
  try { conn.prepare("INSERT INTO runtime_bug_ledger (bug_key,source,component,severity,title,status,first_seen_at,last_seen_at,created_at,updated_at) VALUES ('x','bad','manual','high','t','open','2026-01-01','2026-01-01','2026-01-01','2026-01-01')").run(); } catch (_) { constraint = true; }
  ok(constraint, 'CHECK 约束拒绝非法 source');

  // 2) 创建/累计/更新/复发/证据
  const r1 = L.recordBug({ title: '调度器测试故障', summary: '首现', source: 'manual', component: 'manual', severity: 'high' });
  ok(r1.ok && r1.created && !r1.reopened, '手工首次登记成功');
  const row1 = conn.prepare('SELECT * FROM runtime_bug_ledger WHERE id=?').get(r1.id);
  eq(row1.occurrence_count, 1, '首次 occurrence_count=1');
  const r2 = L.recordBug({ title: '调度器测试故障', source: 'manual', component: 'manual', severity: 'high' });
  ok(r2.ok && !r2.created && !r2.reopened && r2.id === r1.id, '同指纹再次命中累计不新建');
  const row2 = conn.prepare('SELECT * FROM runtime_bug_ledger WHERE id=?').get(r1.id);
  eq(row2.occurrence_count, 2, '命中后 occurrence_count+1');
  eq(row2.first_seen_at, row1.first_seen_at, 'first_seen_at 不变');
  ok(row2.last_seen_at >= row1.last_seen_at, 'last_seen_at 刷新');
  const ev2 = JSON.parse(row2.evidence_json);
  ok(ev2.recent.length === 2 && ev2.first && ev2.first.at === row1.first_seen_at.slice(0, ev2.first.at.length), 'evidence.first 保留且 recent 追加');
  const up = L.updateBug(r1.id, { status: 'fixed', fix_ref: 'commit:abc', note: '已修' });
  ok(up.ok && up.bug.status === 'fixed' && up.bug.fix_ref === 'commit:abc' && up.bug.note === '已修', 'updateBug 可改状态/修复引用/备注');
  const r3 = L.recordBug({ title: '调度器测试故障', source: 'manual', component: 'manual', severity: 'high' });
  ok(r3.ok && !r3.created && r3.reopened && r3.id === r1.id, 'fixed 状态命中后复发标记');
  const row3 = conn.prepare('SELECT * FROM runtime_bug_ledger WHERE id=?').get(r1.id);
  eq(row3.status, 'open', '复发后状态回到 open');
  eq(row3.reopen_count, 1, 'reopen_count+1');
  ok(!!row3.last_reopened_at, 'last_reopened_at 写入');
  const ev3 = JSON.parse(row3.evidence_json);
  ok(ev3.reopened_from === 'fixed' && !!ev3.reopen_marker, 'evidence 记录原状态与复发标记');
  ok(row3.fix_ref === 'commit:abc' && row3.note === '已修', '复发保留 fix_ref/note');

  // 3) 自动指纹标准化 + 证据裁剪（最多 10 条 / ≤16KB）
  const eBase = 'daemon_tick_error pid=123 2026-12-23T10:00:00Z C:\\Users\\alice\\app\\x.js failed code 500';
  const a1 = L.recordBug({ source: 'secretary_daemon', component: 'daemon', event: 'daemon_tick_error', severity: 'high', title: '自动故障', error_text: eBase }, { auto: true });
  const a2 = L.recordBug({ source: 'secretary_daemon', component: 'daemon', event: 'daemon_tick_error', severity: 'high', title: '自动故障', error_text: 'daemon_tick_error pid=999 2026-12-24T11:22:33Z C:\\Users\\bob\\app\\y.js failed code 987' }, { auto: true });
  ok(a1.ok && a2.ok && a2.id === a1.id && !a2.created, '自动指纹去 PID/时间戳/路径/易变数字后同链累计');
  for (let i = 0; i < 12; i++) L.recordBug({ source: 'secretary_daemon', component: 'daemon', event: 'daemon_tick_error', severity: 'high', title: '自动故障', error_text: eBase }, { auto: true });
  const rowA = conn.prepare('SELECT * FROM runtime_bug_ledger WHERE id=?').get(a1.id);
  const evA = JSON.parse(rowA.evidence_json);
  ok(evA.recent.length <= 10, 'evidence.recent 最多保留 10 条');
  ok(Buffer.byteLength(rowA.evidence_json, 'utf8') <= 16384, 'evidence_json ≤ 16KB');
  eq(rowA.occurrence_count, 14, '自动累计次数正确');

  // 4) 校验与脱敏
  ok(L.recordBug({ title: '', source: 'manual' }, { manual: true }).code === 'VALIDATION', '手工空标题被拒');
  ok(L.recordBug({ title: 'x', source: 'bad' }, { manual: true }).code === 'VALIDATION', '非法 source 被拒');
  ok(L.recordBug({ title: 'x', bug_key: 'nothex' }, { manual: true }).code === 'VALIDATION', '非法 bug_key 被拒');
  ok(L.updateBug(1, { occurrence_count: 99 }).code === 'VALIDATION', 'updateBug 拒绝非白名单字段');
  ok(L.updateBug(999999, { note: 'x' }).code === 'NOT_FOUND', 'updateBug 不存在返回 NOT_FOUND');
  ok(L.listBugs({ limit: 0 }).code === 'VALIDATION' && L.listBugs({ limit: 201 }).code === 'VALIDATION', 'listBugs 校验 limit 范围');
  ok(L.listBugs({ status: 'bad' }).code === 'VALIDATION', 'listBugs 拒绝非法枚举');
  const secretRec = L.recordBug({
    title: '密钥泄漏测试', source: 'manual', component: 'manual', severity: 'medium',
    summary: 'token=secret123 Cookie: sid=abc', error_text: 'sk-abcdef1234567890 Bearer abcdefghijklmnop token=xyz password=p@ss C:\\Users\\alice\\private\\key.txt'
  }, { manual: true });
  const srow = conn.prepare('SELECT * FROM runtime_bug_ledger WHERE id=?').get(secretRec.id);
  const allText = [srow.title, srow.summary, srow.error_text, srow.evidence_json].join(' ');
  ok(!allText.includes('sk-abcdef1234567890') && !allText.includes('secret123') && !allText.includes('sid=abc') && !allText.includes('p@ss'), '密钥/token/cookie/密码已脱敏');
  ok(!/C:\\Users\\alice|alice\\private/i.test(allText), '绝对路径已脱敏');

  // 5) 统计
  const st = L.getBugStats();
  ok(st.total >= 3 && st.open >= 1 && typeof st.last_24h_new === 'number' && st.window && st.window.basis === 'first_seen_at', 'stats 返回状态/来源/严重度与 24h 口径');

  // 6) 开关与测试接缝
  const prevFlag = process.env.SA_RUNTIME_BUG_LEDGER_TEST_ROOT;
  delete process.env.SA_RUNTIME_BUG_LEDGER_TEST_ROOT;
  ok(L.hookEnabled(ROOT) === false, 'SA_DB_PATH 已设但无 TEST_ROOT 时钩子不生效');
  process.env.SA_RUNTIME_BUG_LEDGER_TEST_ROOT = '1';
  process.env.SA_RUNTIME_BUG_LEDGER = '0';
  ok(L.hookEnabled(ROOT) === false, 'SA_RUNTIME_BUG_LEDGER=0 可关闭钩子');
  process.env.SA_RUNTIME_BUG_LEDGER = '1';
  ok(L.hookEnabled('/tmp/fake-root') === true, 'SA_DB_PATH+TEST_ROOT 测试接缝生效');
  process.env.SA_RUNTIME_BUG_LEDGER_TEST_ROOT = prevFlag;

  // 7) 自动钩子真实入口：logDaemon 白名单
  daemon.logDaemon(tmpDir, 'info', 'normal_info_event', { msg: 'ignore' });
  daemon.logDaemon(tmpDir, 'warn', 'some_warn_event', { msg: 'ignore' });
  daemon.logDaemon(tmpDir, 'error', 'daemon_tick_error', { error: 'boom C:\\Users\\u\\x.js' });
  daemon.logDaemon(tmpDir, 'warn', 'host_watchdog_detected_daemon_dead', { pid: 999 });
  const hookRows = conn.prepare("SELECT * FROM runtime_bug_ledger WHERE source IN ('secretary_daemon','host_watchdog') ORDER BY id").all();
  ok(hookRows.some(r => r.source === 'secretary_daemon' && r.component === 'daemon' && r.event === 'daemon_tick_error'), 'logDaemon error 自动登记 secretary_daemon/daemon');
  ok(hookRows.some(r => r.source === 'host_watchdog' && r.component === 'host_watchdog' && r.event === 'host_watchdog_detected_daemon_dead' && r.severity === 'high'), 'host_watchdog_detected_daemon_dead 自动登记 host_watchdog');
  ok(!hookRows.some(r => r.event === 'normal_info_event' || r.event === 'some_warn_event'), 'info/普通 warn 不登记');

  // 8) CLI 4 命令
  const envCli = Object.assign({}, process.env, { SA_DB_PATH: dbFile, SA_RUNTIME_BUG_LEDGER_TEST_ROOT: '1' });
  const runCli = (args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'runtime_bug_ledger.js')].concat(args), { cwd: ROOT, env: envCli, encoding: 'utf8' });
  let c = runCli(['record', '--title', 'CLI登记故障', '--severity', 'high', '--json']);
  let cj = JSON.parse(c.stdout.trim());
  ok(c.status === 0 && cj.ok && cj.id > 0, 'CLI record --json');
  c = runCli(['list', '--q', 'CLI登记故障', '--json']);
  cj = JSON.parse(c.stdout.trim());
  ok(c.status === 0 && cj.ok && cj.total >= 1, 'CLI list --json');
  c = runCli(['update', '--id', String(cj.rows[0].id), '--status', 'triaged', '--note', 'CLI更新', '--json']);
  cj = JSON.parse(c.stdout.trim());
  ok(c.status === 0 && cj.ok && cj.bug.status === 'triaged', 'CLI update --json');
  c = runCli(['stats', '--json']);
  cj = JSON.parse(c.stdout.trim());
  ok(c.status === 0 && cj.ok && cj.total >= 1, 'CLI stats --json');
  c = runCli(['record', '--summary', 'no title', '--json']);
  ok(c.status !== 0, 'CLI 空标题返回非零');

  // 9) HTTP API（随机端口子进程 + 独立临时库）
  const apiDb = path.join(tmpDir, 'api.db');
  const port = 41000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, env: Object.assign({}, process.env, {
      PORT: String(port), SA_DB_PATH: apiDb, SA_NO_AUTO_OPEN: '1', SA_NO_BG_AI: '1',
      SA_NO_MUSE_HELPER: '1', SA_NO_SERVER_MARKERS: '1',
      SA_NO_SECRETARY_DAEMON: '1', SA_DISABLE_CHANNEL_PROBE: '1', SA_RUNTIME_BUG_LEDGER: '0'
    }), stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverErr = '';
  let serverOut = '';
  child.stdout.on('data', (d) => { serverOut += d.toString(); });
  child.stderr.on('data', (d) => { serverErr += d.toString(); });
  let ready = false;
  for (let i = 0; i < 60; i++) {
    const h = await reqJson(port, 'GET', '/api/health');
    if (h.status === 200) { ready = true; break; }
    await new Promise(r => setTimeout(r, 500));
  }
  ok(ready, 'API 测试服务启动就绪（端口 ' + port + '）');
  if (ready) {
    let r = await reqJson(port, 'GET', '/runtime-bugs');
    ok(r.status === 200 && r.text.includes('/api/runtime-bugs'), '最小单页可访问且引用台账 API');
    r = await reqJson(port, 'GET', '/api/runtime-bugs');
    ok(r.status === 200 && r.json && r.json.ok === true && Array.isArray(r.json.rows), 'GET /api/runtime-bugs 结构正确');
    r = await reqJson(port, 'POST', '/api/runtime-bugs', 'title=bad', 'application/x-www-form-urlencoded');
    ok(r.status === 400, 'POST 非 JSON 请求体返回 400');
    r = await reqJson(port, 'POST', '/api/runtime-bugs', { summary: 'no title' });
    ok(r.status === 400, 'POST 缺 title 返回 400');
    r = await reqJson(port, 'POST', '/api/runtime-bugs', { title: 'API手工故障', severity: 'high', summary: '来自API' });
    ok(r.status === 200 && r.json && r.json.ok && r.json.created && r.json.id > 0, 'POST /api/runtime-bugs 登记成功');
    const id = r.json.id;
    r = await reqJson(port, 'GET', '/api/runtime-bugs?q=' + encodeURIComponent('API手工故障'));
    ok(r.status === 200 && r.json.total === 1 && r.json.stats && r.json.stats.total === 1, 'GET 筛选返回 rows/total/stats');
    r = await reqJson(port, 'GET', '/api/runtime-bugs/stats');
    ok(r.status === 200 && r.json.ok && r.json.total === 1 && r.json.window && r.json.window.basis === 'first_seen_at', 'GET stats 返回统计与 24h 口径');
    r = await reqJson(port, 'PATCH', '/api/runtime-bugs/' + id, { status: 'fixed', fix_ref: 'fix#1', note: 'API备注' });
    ok(r.status === 200 && r.json.bug.status === 'fixed' && r.json.bug.fix_ref === 'fix#1' && r.json.bug.note === 'API备注', 'PATCH 改状态/备注/修复引用');
    r = await reqJson(port, 'PATCH', '/api/runtime-bugs/999999', { note: 'x' });
    ok(r.status === 404, 'PATCH 不存在返回 404');
    r = await reqJson(port, 'PATCH', '/api/runtime-bugs/' + id, { status: 'bad' });
    ok(r.status === 400, 'PATCH 非法状态返回 400');
    r = await reqJson(port, 'GET', '/api/runtime-bugs?limit=999');
    ok(r.status === 400, 'GET 非法 limit 返回 400');
  } else {
    console.log('  server stderr 摘要：' + serverErr.slice(0, 500));
    console.log('  server stdout 摘要：' + serverOut.slice(0, 500));
  }
  try { child.kill(); } catch (_) {}

  console.log('\n===== 第127条自测：通过 ' + pass + ' / 失败 ' + fail + ' =====');
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试异常：', e && e.stack || e);
  cleanup();
  process.exit(1);
});