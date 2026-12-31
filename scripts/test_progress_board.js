'use strict';
/* 第 122 条 Phase 1c/1d · test_progress_board.js
 * 覆盖：工作台 tab/路由接线静态断言、看板按钮/确认框、服务端现场重算拒绝非红、
 *       中断重派幂等/复用 WAKE+entry 路径/audit 留痕/不改 STATUS 与历史 WAKE/闸门拦截/失败兜底、
 *       补录留痕仅人工动作写、渲染路径不写 patch-log/audit。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const cp = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const status = require('../relay/status');
const st = require('../relay/ai-state');
const daemon = require('../relay/secretary-daemon');

let pass = 0; const failures = [];
function test(name, fn) { try { fn(); pass++; console.log('PASS ' + name); } catch (e) { failures.push({ name, error: e }); console.log('FAIL ' + name + ' :: ' + (e && e.message)); } }
async function testAsync(name, fn) { try { await fn(); pass++; console.log('PASS ' + name); } catch (e) { failures.push({ name, error: e }); console.log('FAIL ' + name + ' :: ' + (e && e.message)); } }
const TMPBASE = path.join(ROOT, 'tmp', 'r122-test-board-' + process.pid);
function freshDir(name) { const d = path.join(TMPBASE, name); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(path.join(d, 'dialogue'), { recursive: true }); return d; }
function write(file, txt) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, txt, 'utf8'); }
function writeJson(file, obj) { write(file, JSON.stringify(obj, null, 2)); }
function indexRows(root, rows) { write(path.join(root, 'dialogue', 'INDEX.md'), ['| 编号 | 主题 | 阶段 | 更新时间 | 一句话 | 状态 |', '|---|---|---|---|---|---|'].concat(rows.map((r) => '| ' + r.no + ' | ' + (r.subject || '测试') + ' | ' + (r.phase || '待评审') + ' | 2026-12-23 10:00 | x | active |')).join('\n') + '\n'); }
function wakeLine(no, wakeId, state, note) { return '2026-12-23 10:00:00 | 评审方(Trae) | 评审 | 第 ' + no + ' 条 | ' + state + ' | 待评审 / 2026-12-23 10:00 | ' + (note || '') + ' wake_id=' + wakeId + '\n'; }
const NOW = Date.parse('2026-12-23T03:00:00.000Z');
function makeRedTask(root, no, subject) {
  const dir = path.join(root, 'dialogue', no + '-' + subject);
  write(path.join(dir, 'STATUS.md'), '任务：' + no + '-' + subject + '\n阶段：待评审\n等谁：评审方(Trae)\n更新时间：2026-12-23 10:00\n');
  const ai = st.emptyAiState(no); ai.version = 1;
  const wid = 'w' + no + '-L10-Trae-评审';
  ai.wakes[wid] = { wake_id: wid, agent: 'Trae', role: '评审方', reason: '评审', state: '失败', terminal_reason: 'worker_lost', worker_pid: 424242, worker_started_at: '2026-12-23T01:00:00.000Z', last_heartbeat_at: '2026-12-23T01:01:00.000Z', last_reply_at: '2026-12-23T01:00:30.000Z' };
  writeJson(path.join(dir, 'outbox', 'ai-state.json'), ai);
  writeJson(path.join(dir, 'outbox', 'workers', wid, 'started.json'), { wake_id: wid, agent: 'Trae', worker_pid: 424242, worker_started_at: '2026-12-23T01:00:00.000Z' });
  writeJson(path.join(dir, 'outbox', 'workers', wid, 'heartbeat.json'), { wake_id: wid, pid: 424242, last_heartbeat_at: '2026-12-23T01:01:00.000Z', last_reply_at: '2026-12-23T01:00:30.000Z' });
  return { dir, wid };
}
function appendWake(root, line) { const f = path.join(root, 'dialogue', 'WAKE.md'); const prev = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '# WAKE\n'; write(f, prev + line); }
function makeDoneTask(root, no, subject) {
  const dir = path.join(root, 'dialogue', no + '-' + subject);
  write(path.join(dir, 'STATUS.md'), '任务：' + no + '-' + subject + '\n阶段：已归档\n等谁：无\n更新时间：2026-12-23 10:00\n');
  writeJson(path.join(dir, 'outbox', 'ai-state.json'), st.emptyAiState(no));
  const wid = 'w' + no + '-L1-Trae-评审';
  writeJson(path.join(dir, 'outbox', 'workers', wid, 'event.json'), { wake_id: wid, state: '完成', exit_code: 0, agent: 'Trae' });
  return dir;
}
function makePendingAcceptTask(root, no, subject) {
  const dir = path.join(root, 'dialogue', no + '-' + subject);
  write(path.join(dir, 'STATUS.md'), '任务：' + no + '-' + subject + '\n阶段：待验收\n等谁：验收方(Trae)\n更新时间：2026-12-23 10:00\n');
  writeJson(path.join(dir, 'outbox', 'ai-state.json'), st.emptyAiState(no));
  return dir;
}
function countTag(html, tag) {
  const head = html.split('<script>')[0];
  const opens = (head.match(new RegExp('<' + tag + '(?=[\\s>])', 'g')) || []).length;
  const closes = (head.match(new RegExp('</' + tag + '>', 'g')) || []).length;
  return { opens, closes };
}

(async function run() {
  fs.rmSync(TMPBASE, { recursive: true, force: true }); fs.mkdirSync(TMPBASE, { recursive: true });

  test('01 Phase 1c/1e 工作台接线：顶部导航「进度看板」、/progress-board 与 redispatch/daemon-status 路由、ensureDaemon 钩子', () => {
    const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    assert.ok(html.includes('data-nav-key="progress-board"'));
    assert.ok(html.includes("window.open('/progress-board?v="));
    assert.ok(html.includes('>进度看板</button>'));
    assert.ok(html.includes('data-nav-order="25"'));
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(server.includes("app.get('/progress-board'"));
    assert.ok(server.includes("app.get('/progress-board/daemon-status'"));
    assert.ok(server.includes("app.post('/progress-board/redispatch'"));
    assert.ok(server.includes('progressBoard.buildStatusSnapshot(__dirname'));
    assert.ok(server.includes('progressBoard.renderDashboardHtml'));
    assert.ok(server.includes('ensureDaemon(__dirname)'));
    assert.ok(server.includes('startHostWatchdog(__dirname'));
    assert.ok(/APP_VERSION = '20261223b'/.test(server));
    // 路由挂在通配/catch-all 之前：必须早于 /daily-review
    assert.ok(server.indexOf("app.get('/progress-board'") < server.indexOf("app.get('/daily-review'"));
  });

  test('02 看板默认折叠/已归档隐藏/待验收保留/计数与聚合提醒/重派与安全', () => {
    const root = freshDir('ui'); indexRows(root, [{ no: '140', subject: '红任务' }, { no: '141', subject: '归档任务', phase: '已归档' }, { no: '142', subject: '待验收任务', phase: '待验收' }]);
    makeRedTask(root, '140', '红任务'); appendWake(root, wakeLine('140', 'w140-L10-Trae-评审', '失败', 'worker_lost w140-L10-Trae-评审'));
    makeDoneTask(root, '141', '归档任务');
    makePendingAcceptTask(root, '142', '待验收任务');
    const snap = status.buildStatusSnapshot(root, { now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }), daemonStatus: daemon.readDaemonStatus(root, { now: NOW }) });
    // UI 单元：为红任务补一个橙色异常，断言看板提供只读补录入口；为已归档任务补一条隐藏告警
    const t140 = snap.tasks.find((t) => t.item_no === '140');
    t140.result_banner = '结果被拒 / 未落盘';
    t140.result_anomalies = [{ human: '报告被拒收（report_rejected）', stdout_log: 'dialogue/140-红任务/outbox/workers/w140/stdout.log', actions: [{ type: 'manual_patch', label: '人工补录（只给 stdout 路径/复制）' }] }];
    t140.attention = ['红任务需要处理'];
    snap.top_attention.push({ item_no: '140', item_label: '第 140 条', text: '红任务需要处理' });
    const t141 = snap.tasks.find((t) => t.item_no === '141');
    t141.result_banner = '结果被拒 / 未落盘';
    t141.attention = ['归档任务隐藏告警'];
    snap.top_attention.push({ item_no: '141', item_label: '第 141 条', text: '归档任务隐藏告警' });
    const html = status.renderDashboardHtml(snap, { interactive: true, daemon: true });
    // 默认折叠结构
    assert.ok(/data-toggle-task="140"[^>]*aria-controls="task-body-140"[^>]*aria-expanded="false"[^>]*>展开详情<\/button>/.test(html), '140 默认折叠按钮');
    assert.ok(/id="task-body-140" class="task-body" hidden>/.test(html), '140 详情默认 hidden');
    assert.ok(/data-toggle-task="142"[^>]*aria-controls="task-body-142"[^>]*aria-expanded="false"[^>]*>展开详情<\/button>/.test(html), '142 默认折叠按钮');
    assert.ok(/id="task-body-142" class="task-body" hidden>/.test(html), '142 详情默认 hidden');
    assert.ok(html.includes('[hidden]{display:none!important}'), 'hidden 不被 .kv 覆盖');
    assert.ok(html.includes('function toggleTask(btn)') && html.includes('btn.textContent=open?"展开详情":"收起详情"'), '折叠切换仅用 getAttribute/textContent');
    // 已归档隐藏、待验收保留
    assert.ok(html.includes('data-item="140"') && html.includes('data-item="142"'), '可见任务卡存在');
    assert.ok(!html.includes('data-item="141"'), '已归档任务卡不出现');
    assert.ok(!html.includes('归档任务隐藏告警'), '隐藏任务提醒不出现');
    assert.ok(html.includes('第 142 条 · 待验收任务'), '待验收任务显示');
    assert.ok(html.includes('活跃 3 个 · 可见 2 个 · 已隐藏 1 个（已归档）'), '页头计数');
    assert.ok(html.includes('已隐藏 1 个已归档任务；其中 1 个带待处理提醒或红/橙异常'), '隐藏任务聚合提醒');
    assert.ok(html.includes('红任务需要处理'), '可见任务提醒保留');
    // 重派：红任务可用，非红 disabled
    assert.ok(/data-redispatch="140"[^>]*>中断重派<\/button>/.test(html) && !/data-redispatch="140"[^>]*disabled/.test(html), '红任务按钮可用');
    assert.ok(/data-redispatch="142"[^>]*disabled/.test(html), '非红任务按钮 disabled');
    assert.ok(html.includes('确认对第') && html.includes('confirm('));
    assert.ok(html.includes('补录仅由汇总方人工确认执行') && html.includes('复制 stdout 路径'));
    assert.ok(!html.includes('.innerHTML'));
    assert.ok(!/<script[^>]+src=/i.test(html) && !/<link[^>]+href=["']https?:/i.test(html));
    assert.ok(html.includes('值班状态') && html.includes('中断重派'));
    // 标签闭合平衡（不含脚本字符串）
    const divs = countTag(html, 'div');
    assert.strictEqual(divs.opens, divs.closes, 'div 开闭平衡');
    const btns = countTag(html, 'button');
    assert.strictEqual(btns.opens, btns.closes, 'button 开闭平衡');
  });

  test('06 全隐藏空态与 --item 查看已归档', () => {
    const root = freshDir('allhidden'); indexRows(root, [{ no: '141', subject: '归档任务', phase: '已归档' }]);
    makeDoneTask(root, '141', '归档任务');
    const snap = status.buildStatusSnapshot(root, { now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) });
    const html = status.renderDashboardHtml(snap, { interactive: true });
    assert.ok(html.includes('活跃 1 个 · 可见 0 个 · 已隐藏 1 个（已归档）'), '全隐藏计数');
    assert.ok(html.includes('当前没有显示中的活跃任务') && html.includes('已隐藏 1 个已归档任务。'), '全隐藏空态');
    assert.ok(!html.includes('data-item="141"'), '全隐藏不展示卡片');
    const itemSnap = status.buildStatusSnapshot(root, { item: '141', now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) });
    assert.strictEqual(itemSnap.scope.mode, 'item');
    const itemHtml = status.renderDashboardHtml(itemSnap, { interactive: true });
    assert.ok(itemHtml.includes('data-item="141"'), '--item 已归档仍显示');
    assert.ok(itemHtml.includes('活跃 1 个 · 可见 1 个 · 已隐藏 0 个（已归档）'), '--item 不做隐藏');
    assert.ok(/data-redispatch="141"[^>]*disabled/.test(itemHtml), '--item 已归档重派 disabled');
  });

  test('03 中断重派：服务端现场重算、复用 WAKE/entry、幂等、audit、不改 STATUS/历史 WAKE', () => {
    const root = freshDir('redispatch'); indexRows(root, [{ no: '140', subject: '红任务' }]);
    const { dir, wid } = makeRedTask(root, '140', '红任务');
    const failedLine = wakeLine('140', wid, '失败', 'worker_lost ' + wid);
    appendWake(root, failedLine);
    const statusBefore = fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8');
    const wakeBefore = fs.readFileSync(path.join(root, 'dialogue', 'WAKE.md'), 'utf8');
    // 未确认先拒
    let calls = 0;
    const runner = () => { calls++; return { code: 0, parsed: { ok: true, wake_id: wid } }; };
    let r = status.performRedispatch(root, { item: '140' }, { now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }), entryRunner: runner });
    assert.strictEqual(r.ok, false); assert.strictEqual(r.status, 400); assert.strictEqual(r.error, 'confirm_required'); assert.strictEqual(calls, 0);
    // 确认后受理
    r = status.performRedispatch(root, { item: '140', confirm: true }, { now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }), entryRunner: runner });
    assert.strictEqual(r.ok, true); assert.strictEqual(r.accepted, true); assert.strictEqual(calls, 1);
    assert.ok(r.message.includes('已受理') || r.message.includes('已生成复制卡'));
    // WAKE 新增待接行，历史失败行原样保留
    const wakeAfter = fs.readFileSync(path.join(root, 'dialogue', 'WAKE.md'), 'utf8');
    assert.ok(wakeAfter.includes(failedLine), '历史 WAKE 行不改');
    assert.ok(wakeAfter.split('\n').length > wakeBefore.split('\n').length, '新增 WAKE 派发行');
    assert.ok(/第 140 条 \| 待接 \|/.test(wakeAfter), '新行状态待接');
    // STATUS 不改
    assert.strictEqual(fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8'), statusBefore);
    // audit dispatch 口径
    const auditRows = fs.readFileSync(path.join(dir, 'outbox', 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(auditRows.some((e) => e.event === 'dispatch' && e.mode === 'redispatch' && e.ok === true && e.item === '140'));
    // 受理期间重复点击 → 幂等，不重复调 entry/不重复 audit
    const auditCount = auditRows.filter((e) => e.event === 'dispatch').length;
    const r2 = status.performRedispatch(root, { item: '140', confirm: true }, { now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }), entryRunner: runner });
    assert.strictEqual(r2.ok, true); assert.strictEqual(r2.duplicate, true); assert.strictEqual(calls, 1, '幂等不重复派发');
    const auditRows2 = fs.readFileSync(path.join(dir, 'outbox', 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.strictEqual(auditRows2.filter((e) => e.event === 'dispatch').length, auditCount);
  });

  test('04 服务端拒绝伪造 POST 非红任务并 audit 留痕；闸门拦截如实提示；失败兜底话术', () => {
    const root = freshDir('guard'); indexRows(root, [{ no: '141', subject: '归档任务' }]);
    makeDoneTask(root, '141', '归档任务');
    let calls = 0;
    const runner = () => { calls++; return { code: 0, parsed: { ok: true } }; };
    const r = status.performRedispatch(root, { item: '141', confirm: true, pretend_state: 'red' }, { now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }), entryRunner: runner });
    assert.strictEqual(r.ok, false); assert.strictEqual(r.status, 409); assert.strictEqual(r.error, 'not_red'); assert.strictEqual(calls, 0);
    assert.ok(r.message.includes('已拒绝'));
    const auditFile = path.join(root, 'dialogue', '141-归档任务', 'outbox', 'audit.jsonl');
    assert.ok(fs.existsSync(auditFile));
    assert.ok(fs.readFileSync(auditFile, 'utf8').includes('redispatch_rejected'));

    // 闸门拦截任务 142
    indexRows(root, [{ no: '141', subject: '归档任务' }, { no: '142', subject: '闸门任务' }]);
    makeRedTask(root, '142', '闸门任务'); appendWake(root, wakeLine('142', 'w142-L10-Trae-评审', '失败', 'worker_lost w142-L10-Trae-评审'));
    const rb = status.performRedispatch(root, { item: '142', confirm: true }, { now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }), entryRunner: () => ({ code: 20, parsed: { ok: false, stopped: true, reason: 'STOP_present' } }) });
    assert.strictEqual(rb.ok, false); assert.strictEqual(rb.blocked, true); assert.ok(rb.message.includes('STOP'));
    const a142 = fs.readFileSync(path.join(root, 'dialogue', '142-闸门任务', 'outbox', 'audit.jsonl'), 'utf8');
    assert.ok(a142.includes('blocked') && a142.includes('STOP_present'));
    // 闸门拦截后释放锁：同任务可再次发起（不会被 idempotency 锁永久挡住）
    assert.strictEqual(fs.existsSync(path.join(root, 'dialogue', '.scheduler', 'redispatch-locks', 'item-142.json')), false, '闸门拦截后释放幂等锁');

    // 失败兜底任务 143
    indexRows(root, [{ no: '143', subject: '失败任务' }]);
    makeRedTask(root, '143', '失败任务'); appendWake(root, wakeLine('143', 'w143-L10-Trae-评审', '失败', 'worker_lost w143-L10-Trae-评审'));
    const rf = status.performRedispatch(root, { item: '143', confirm: true }, { now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }), entryRunner: () => { throw new Error('spawn EACCES'); } });
    assert.strictEqual(rf.ok, false); assert.ok(rf.message.includes('自动派发未成，需用户复制/重试'));
    const a143 = fs.readFileSync(path.join(root, 'dialogue', '143-失败任务', 'outbox', 'audit.jsonl'), 'utf8');
    assert.ok(a143.includes('"ok":false') && a143.includes('spawn EACCES'));
  });

  test('05 补录留痕仅人工动作写：渲染/生成不写 patch-log；显式确认才写 manual_patch 行', () => {
    const root = freshDir('patch'); indexRows(root, [{ no: '144', subject: '补录测试' }]);
    makeDoneTask(root, '144', '补录测试');
    const gen = status.generateProjections(root, { now: NOW });
    assert.strictEqual(gen.ok, true);
    const patchLog = path.join(root, 'dialogue', '.scheduler', 'patch-log.jsonl');
    assert.strictEqual(fs.existsSync(patchLog), false, '渲染/生成不写 patch-log');
    const denied = status.writeManualPatchLog(root, { item_no: '144', stdout_log: 'dialogue/144-补录测试/outbox/workers/w/stdout.log' }, {});
    assert.strictEqual(denied.ok, false); assert.strictEqual(denied.error, 'manual_action_required');
    assert.strictEqual(fs.existsSync(patchLog), false);
    const ok = status.writeManualPatchLog(root, { item_no: '144', wake_id: 'w144-L1-Trae-评审', stdout_log: 'dialogue/144-补录测试/outbox/workers/w144-L1-Trae-评审/stdout.log', target_file: 'dialogue/144-补录测试/03-评审-Trae.md', note: '逐字搬运' }, { confirmedByUser: true, actor: '汇总方(Trae)' });
    assert.strictEqual(ok.ok, true);
    const rec = JSON.parse(fs.readFileSync(patchLog, 'utf8').trim());
    assert.strictEqual(rec.action, 'manual_patch');
    assert.strictEqual(rec.source_stdout, 'dialogue/144-补录测试/outbox/workers/w144-L1-Trae-评审/stdout.log');
    assert.ok(rec.ts && rec.confirmed_by_user === true && rec.actor === '汇总方(Trae)');
  });

  // 06 F1 路由层集成测试：真实启动受控工作台 server，经 HTTP 验证 GET /progress-board、daemon-status 与 POST redispatch
  await testAsync('06 F1 路由层集成：受控 server 的 /progress-board GET、/daemon-status GET、/redispatch POST', async () => {
    const port = 41000 + (process.pid % 2000);
    const wakeFile = path.join(ROOT, 'dialogue', 'WAKE.md');
    const beforeWake = fs.existsSync(wakeFile) ? require('crypto').createHash('sha256').update(fs.readFileSync(wakeFile)).digest('hex') : 'MISSING';
    const child = cp.spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT, windowsHide: true,
      env: Object.assign({}, process.env, { PORT: String(port), SA_NO_AUTO_OPEN: '1', SA_NO_SECRETARY_DAEMON: '1', SA_NO_MUSE_HELPER: '1', SA_NO_SERVER_MARKERS: '1', SA_NO_BG_AI: '1' }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let sout = ''; let serr = '';
    child.stdout.on('data', (d) => { sout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { serr += d.toString('utf8'); });
    const base = 'http://127.0.0.1:' + port;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let ready = false;
    try {
      const end = Date.now() + 25000;
      while (Date.now() < end && child.exitCode === null) {
        try { const r = await fetch(base + '/progress-board'); if (r.status === 200) { ready = true; break; } } catch (_) {}
        await sleep(300);
      }
      assert.strictEqual(ready, true, '受控 server 启动并响应 /progress-board；stdout=' + sout.slice(-300) + ' stderr=' + serr.slice(-300));
      const g1 = await fetch(base + '/progress-board');
      assert.strictEqual(g1.status, 200);
      const html = await g1.text();
      assert.ok(html.includes('秘书进度看板') && html.includes('<title>秘书进度看板</title>'), 'GET /progress-board 返回看板 HTML');
      assert.ok(html.includes('data-item=') || html.includes('当前没有活跃任务') || html.includes('当前没有显示中的活跃任务'), '页面含任务列表或空态');
      assert.ok(html.includes('data-redispatch=') || html.includes('当前没有活跃任务') || html.includes('当前没有显示中的活跃任务'), '页面含重派入口或空态');
      const g2 = await fetch(base + '/progress-board/daemon-status');
      assert.strictEqual(g2.status, 200);
      const dj = await g2.json();
      assert.strictEqual(dj.success, true);
      assert.ok(typeof dj.summary === 'string' && typeof dj.running === 'boolean');
      // POST /progress-board/redispatch：非法/缺确认请求走真实路由并被拒，不写 WAKE
      const p1 = await fetch(base + '/progress-board/redispatch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item: 'abc', confirm: true }) });
      assert.strictEqual(p1.status, 400);
      const j1 = await p1.json(); assert.strictEqual(j1.ok, false); assert.strictEqual(j1.error, 'invalid_item');
      const p2 = await fetch(base + '/progress-board/redispatch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item: '9999' }) });
      assert.strictEqual(p2.status, 400);
      const j2 = await p2.json(); assert.strictEqual(j2.ok, false); assert.strictEqual(j2.error, 'confirm_required');
      const afterWake = fs.existsSync(wakeFile) ? require('crypto').createHash('sha256').update(fs.readFileSync(wakeFile)).digest('hex') : 'MISSING';
      assert.strictEqual(afterWake, beforeWake, '拒绝请求不改真实 WAKE');
    } finally {
      try { child.kill(); } catch (_) {}
      await sleep(150);
      try { if (child.exitCode === null) child.kill('SIGKILL'); } catch (_) {}
    }
  });

  console.log('\nRESULT test_progress_board: ' + pass + ' passed, ' + failures.length + ' failed');
  if (failures.length) { for (const f of failures) console.error('\n[' + f.name + ']\n' + (f.error && f.error.stack || f.error)); process.exitCode = 1; }
  try { fs.rmSync(TMPBASE, { recursive: true, force: true }); } catch (_) {}
})();