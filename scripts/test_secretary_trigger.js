'use strict';
// scripts/test_secretary_trigger.js — 第120条 阶段A 离线测试（假适配器/假时钟/临时目录；0真实CLI/模型）
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const audit = require(path.join(ROOT, 'relay', 'audit'));
const sc = require(path.join(ROOT, 'relay', 'scanner'));
const st = require(path.join(ROOT, 'relay', 'ai-state'));
const sec = require(path.join(ROOT, 'relay', 'secretary'));
const disc = require(path.join(ROOT, 'relay', 'discussion'));
const watch = require(path.join(ROOT, 'relay', 'watch'));
const writer = require(path.join(ROOT, 'relay', 'writer'));
const trig = require(path.join(ROOT, 'relay', 'secretary-trigger'));

let pass = 0; let fail = 0; const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; failures.push(name + (detail ? ' :: ' + detail : '')); console.log('FAIL  ' + name + (detail ? ' :: ' + detail : '')); }
}
function eq(name, actual, expected) { check(name, actual === expected, 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected)); }
function tmpRoot(name) { const d = path.join(os.tmpdir(), 'r120-test-' + name + '-' + process.pid + '-' + Date.now() + '-' + Math.floor(Math.random() * 1e5)); fs.mkdirSync(d, { recursive: true }); return d; }
function walk(root) {
  const out = [];
  function rec(d) {
    if (!fs.existsSync(d)) return;
    for (const n of fs.readdirSync(d)) {
      const f = path.join(d, n); const rel = path.relative(root, f).replace(/\\/g, '/');
      let stt; try { stt = fs.lstatSync(f); } catch (_) { continue; }
      if (stt.isDirectory()) { out.push('D:' + rel); rec(f); } else out.push('F:' + rel);
    }
  }
  rec(root); return out.sort();
}
function snapshotTree(root) {
  const out = [];
  function rec(d) {
    if (!fs.existsSync(d)) return;
    for (const n of fs.readdirSync(d)) {
      const f = path.join(d, n); const rel = path.relative(root, f).replace(/\\/g, '/');
      let stt; try { stt = fs.lstatSync(f); } catch (_) { continue; }
      if (stt.isDirectory()) { out.push('D:' + rel); rec(f); }
      else out.push('F:' + rel + ':' + fs.readFileSync(f).toString('base64'));
    }
  }
  rec(root); return out.sort();
}
function writeJson(f, obj) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(obj, null, 2), 'utf8'); }
function readJson(f) { return JSON.parse(fs.readFileSync(f, 'utf8')); }
function runCli(args, opts) {
  const o = opts || {};
  const env = Object.assign({}, process.env, o.env || {});
  if (!o.env || !('SA_SECRETARY_TRIGGER' in o.env)) delete env.SA_SECRETARY_TRIGGER;
  return cp.spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: 'utf8', timeout: 30000 });
}
function makeAdapter(handler) {
  const calls = [];
  return {
    name: 'fake-adapter', calls,
    async launch(job) {
      calls.push({ target: job.target, wake_id: job.wakeId, attempt: job.attempt, item: job.taskNo, packet_has_reply: String(job.packet || '').includes('outbox/replies/' + job.wakeId + '.md') });
      if (handler) return handler(job);
      return { ok: true, launched: true, pid: 4242, adapter: 'fake-adapter', mode: 'fake' };
    }
  };
}
function makeStartWatch(nowRef, calls) {
  return async ({ projectRoot, items }) => {
    calls.push(items.slice());
    const dir = watch.lockPath(projectRoot);
    audit.ensureDir(path.dirname(dir));
    writeJson(watch.lockPath(projectRoot), { pid: process.pid, started_at: new Date().toISOString(), owner: 'fake-watch' });
    writeJson(watch.heartbeatPath(projectRoot), {
      pid: process.pid, started_at: audit.nowIso(nowRef), last_beat_at: audit.nowIso(nowRef),
      interval_ms: 300000, active_items: items.slice()
    });
    return { ok: true, running: true, pid: process.pid };
  };
}
function writeReply(itemDir, wakeId, name, atDate) {
  const f = path.join(disc.repliesDir(itemDir), wakeId + '.md');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '# 回复方：' + name + '\n\n已阅，同意/意见如下。\n', 'utf8');
  if (atDate) { try { fs.utimesSync(f, atDate, atDate); } catch (_) {} }
  return f;
}
function anchorOf(s) { const a = Array.from(s); return { first10: a.slice(0, 10).join(''), last10: a.slice(-10).join(''), wordCount: a.length }; }

const T0 = new Date('2026-12-22T00:00:00+08:00');
const ENV_ON = { SA_SECRETARY_TRIGGER: '1' };
const ORIGINAL60 = '这是一次用于测试的讨论原话，请两个外部AI分别给出意见，汇总后形成结论，不要跳过任何一位评审方，确保流程完整可追溯。';

(async function main() {
  // 1. W1 关闭态：trigger/check-only exit3 且不写任何文件；watch 空跑 exit0；旧闭集不变
  {
    const root = tmpRoot('w1');
    const before = walk(root);
    const r1 = runCli([path.join(ROOT, 'relay', 'secretary-trigger.js'), '--project', root, '--trigger', 'user', '--json']);
    eq('W1 trigger 关闭态 exit3', r1.status, 3);
    check('W1 trigger 关闭态 JSON feature_disabled', r1.stdout.includes('feature_disabled'), r1.stdout);
    const r2 = runCli([path.join(ROOT, 'relay', 'secretary-trigger.js'), '--project', root, '--trigger', 'user', '--check-only', '--json']);
    eq('W1 check-only 关闭态 exit3', r2.status, 3);
    check('W1 check-only 关闭态不写文件', JSON.stringify(walk(root)) === JSON.stringify(before), 'files=' + walk(root).join(','));
    const r3 = runCli([path.join(ROOT, 'relay', 'watch.js'), '--project', root, '--once', '--json']);
    eq('W1 watch 空跑 exit0', r3.status, 0);
    check('W1 watch 空跑不写文件', JSON.stringify(walk(root)) === JSON.stringify(before), 'files=' + walk(root).join(','));
    // F1 回归：关闭态已有讨论票也不能读写任何文件
    const rootOffTicket = tmpRoot('w1-watch-off-ticket');
    const offTicket = disc.createTicket(rootOffTicket, { taskNo: '140', topic: '关闭态看护', participants: ['Trae', 'dsh'], original_text: ORIGINAL60, now: T0 });
    const offSnap = snapshotTree(rootOffTicket);
    const rOff = runCli([path.join(ROOT, 'relay', 'watch.js'), '--project', rootOffTicket, '--once', '--json']);
    eq('W1 关闭态有讨论票 watch exit0', rOff.status, 0);
    check('W1 关闭态有讨论票 watch 标 feature_disabled', rOff.stdout.includes('feature_disabled'), rOff.stdout);
    check('W1 关闭态有讨论票 watch 不改任何字节不产生文件', JSON.stringify(snapshotTree(rootOffTicket)) === JSON.stringify(offSnap));
    check('F1 关闭态讨论票仍待讨论且未生成 scheduler 文件', disc.readTicket(offTicket.itemDir)['状态'] === '待讨论' && !fs.existsSync(watch.watchAuditPath(rootOffTicket)) && !fs.existsSync(watch.heartbeatPath(rootOffTicket)));

    const rowsDefault = sc.parseWake('2026-12-22 00:00:00 | 讨论方(Trae) | 讨论 | 第 121 条 | 待接 | 待讨论 / 2026-12-22 00:00 | x');
    eq('W1 默认 parseWake 不识别讨论事由', rowsDefault[0].ok, false);
    const rowsAllow = sc.parseWake('2026-12-22 00:00:00 | Trae | 讨论 | 第 121 条 | 待接 | 待讨论 / 2026-12-22 00:00 | x', { allowDiscussion: true });
    eq('W1 仅 allowDiscussion 开启时识别讨论事由', rowsAllow[0].ok, true);
    const tDef = sc.parseTarget('讨论方(Trae)');
    const tOn = sc.parseTarget('讨论方(Trae)', { allowDiscussion: true });
    eq('W1 默认不识别讨论方角色', tDef.ok, false);
    eq('W1 开启时可解析讨论方角色', tOn.ok, true);
    check('W1 旧 writer 白名单不含待讨论/默认拒绝', !writer.ALLOWED_STATUS_PHASE.includes('待讨论') && writer.isAllowedStatusPhase('待讨论') === false && writer.isAllowedStatusPhase('待讨论', { allowDiscussion: true }) === true);
    check('F3 allowDiscussion 只放行待讨论，拒绝已取消/已超时', writer.isAllowedStatusPhase('已取消', { allowDiscussion: true }) === false && writer.isAllowedStatusPhase('已超时', { allowDiscussion: true }) === false);
  }

  // 2. D1=A check-only 开启态：只写 audit，不建票/不派发/不启看护/不耗额度；无 item 不猜造任务号
  {
    const root = tmpRoot('checkonly');
    const itemDir = path.join(root, 'dialogue', '121-测试');
    fs.mkdirSync(itemDir, { recursive: true });
    const anchor = anchorOf(ORIGINAL60);
    fs.writeFileSync(path.join(itemDir, '00-原话.md'), '# 00-原话\n\n锚点：首10字=' + anchor.first10 + ' / 末10字=' + anchor.last10 + ' / 总字数=' + anchor.wordCount + '\n', 'utf8');
    const before = walk(root);
    const r = await trig.run(['--project', root, '--trigger', 'user', '--check-only', '--item', '121', '--class', 'need_multi_ai', '--json'], { env: ENV_ON, now: T0 });
    eq('D1 check-only 开启态 exit0', r.exitCode, 0);
    check('D1 check-only JSON no_dispatch=true', r.json.no_dispatch === true && r.json.actions.length === 0 && r.json.failures.length === 0);
    check('D1 check-only JSON 带 watch.running 与 t3_mode', r.json.watch && r.json.watch.running === false && typeof r.json.watch.t3_mode === 'string', JSON.stringify(r.json.watch));
    check('D1 check-only 锚点校验通过', r.json.anchor_ok === true && r.json.anchor && r.json.anchor.wordCount === anchor.wordCount);
    const after = walk(root);
    const allowedNew = ['D:dialogue/.scheduler', 'F:dialogue/.scheduler/secretary-audit.jsonl'];
    const newEntries = after.filter((x) => !before.includes(x));
    check('D1 check-only 只新增 audit（不建票/预算/lock/failures）', JSON.stringify(newEntries) === JSON.stringify(allowedNew), 'new=' + newEntries.join(','));
    const auditLines = audit.readJsonl(trig.auditPath(root));
    const nd = auditLines.find((e) => e.event === 'no_dispatch');
    check('D1 check-only audit 记 no_dispatch 及原因/分类/锚点', !!nd && nd.no_dispatch === true && nd.reason === 'check_only_never_dispatches' && nd.classification === 'need_multi_ai' && nd.anchor_ok === true, JSON.stringify(nd));

    const filesBefore2 = walk(root);
    const rNo = await trig.run(['--project', root, '--trigger', 'user', '--check-only', '--json'], { env: ENV_ON, now: T0 });
    eq('D1 check-only 无 item exit0', rNo.exitCode, 0);
    check('D1 check-only 无 item 不猜造任务号', rNo.json.item === null && rNo.json.classification === 'no_task_context');
    const newEntries2 = walk(root).filter((x) => !filesBefore2.includes(x));
    check('D1 check-only 无 item 只追加 audit', newEntries2.length === 0 && audit.readJsonl(trig.auditPath(root)).filter((e) => e.event === 'no_dispatch').length === 2, 'new=' + newEntries2.join(','));
  }

  // 3. D3 + W3=B：新讨论票一票两目标 Trae+dsh 一轮全部启动/各有 wake_id/attempt；预算10/每端5；重复触发幂等
  {
    const root = tmpRoot('d3');
    const adapter = makeAdapter();
    const swCalls = [];
    const startWatch = makeStartWatch(T0, swCalls);
    const args = ['--project', root, '--trigger', 'user', '--new-discussion', '--item', '121', '--topic', '双目标测试', '--participants', 'Trae,dsh', '--text', ORIGINAL60, '--json'];
    const r1 = await trig.run(args, { env: ENV_ON, now: T0, adapter, startWatch });
    eq('D3 一轮触发 exit0', r1.exitCode, 0);
    eq('D3 同一讨论票 Trae+dsh 一轮都启动', r1.json.actions.filter((a) => a.type === 'worker_started').length, 2);
    const started = r1.json.actions.filter((a) => a.type === 'worker_started');
    eq('D3 两目标各有独立 wake_id', new Set(started.map((a) => a.wake_id)).size, 2);
    check('D3 两目标各 attempt=1 且 adapter 调用两次', adapter.calls.length === 2 && adapter.calls.every((c) => c.attempt === 1) && adapter.calls.map((c) => c.target).sort().join(',') === 'Trae,dsh', JSON.stringify(adapter.calls));
    check('D3 packet 指向各自 replies/<wake_id>.md', adapter.calls.every((c) => c.packet_has_reply === true), JSON.stringify(adapter.calls));
    const itemDir = path.join(root, 'dialogue', '121-双目标测试');
    eq('D3 STATUS 阶段=待讨论', sc.readStatus(path.join(itemDir, 'STATUS.md')).phase, '待讨论');
    eq('D3 STATUS 等谁=讨论方(Trae,dsh)', sc.readStatus(path.join(itemDir, 'STATUS.md')).waiting, '讨论方(Trae,dsh)');
    const wakeText1 = fs.readFileSync(path.join(root, 'dialogue', 'WAKE.md'), 'utf8');
    const rows1 = sc.parseWake(wakeText1, { allowDiscussion: true }).filter((r) => r.ok && r.reason === '讨论');
    eq('D3 WAKE 生成两条讨论行', rows1.length, 2);
    check('D3 WAKE 行初始建行为待接后派发确认改派发中', rows1.every((r) => r.state === '派发中' && /wake_id=/.test(r.note)), rows1.map((r) => r.state + ':' + r.note).join(' || '));
    const ticket = disc.readTicket(itemDir);
    eq('W3 新讨论票 autoGrant approvedTotal=10(5×2)', ticket.budget_id && (() => { const b = audit.loadBudget(path.join(itemDir, 'outbox')); return b.approvedTotal; })(), 10);
    const b1 = audit.loadBudget(path.join(itemDir, 'outbox'));
    check('W3 每端5/autoGranted/grantPolicy/含MAC', b1.approvedPerAgent.Trae === 5 && b1.approvedPerAgent.dsh === 5 && b1.autoGranted === true && b1.grantPolicy === audit.AUTO_GRANT_POLICY && typeof readJson(path.join(itemDir, 'outbox', 'budget.json')).mac === 'string', JSON.stringify({ b1, mac: readJson(path.join(itemDir, 'outbox', 'budget.json')).mac }));
    check('W3 独立 budget_id 不复用旧账', /^relay-disc-121-/.test(b1.budget_id), b1.budget_id);
    check('D3 启动确认后扣预算各1 totalUsed=2', b1.totalUsed === 2 && b1.perAgent.Trae === 1 && b1.perAgent.dsh === 1, JSON.stringify(b1.perAgent));
    for (const a of started) {
      const sf = path.join(itemDir, 'outbox', 'dispatch-state', a.wake_id + '.json');
      const s = readJson(sf);
      check('D3 派发状态 ' + a.target + ' executing + wake_id/attempt', s.status === 'executing' && s.wake_id === a.wake_id && s.attempt === 1);
    }
    eq('看护调用一次', swCalls.length, 1);
    check('D2 报告标 watch.running=true / t3_mode / 非实时', r1.json.watch.running === true && typeof r1.json.watch.t3_mode === 'string' && r1.json.watch.realtime_external === false, JSON.stringify(r1.json.watch));
    check('D2 user_report 不写夸大口径', !/永不沉睡|已满足第4轮|已上线|全自动/.test(r1.json.user_report), r1.json.user_report);
    check('W3 报告预算含 approvedTotal=10/autoGranted=true', r1.json.budget && r1.json.budget.approvedTotal === 10 && r1.json.budget.autoGranted === true && r1.json.budget.totalUsed === 2, JSON.stringify(r1.json.budget));

    // 重复触发幂等
    const r2 = await trig.run(args, { env: ENV_ON, now: new Date(T0.getTime() + 60000), adapter, startWatch });
    eq('D3 重复触发 exit0', r2.exitCode, 0);
    eq('D3 重复触发不新增适配器启动', adapter.calls.length, 2);
    eq('D3 重复触发不新增扣预算', audit.loadBudget(path.join(itemDir, 'outbox')).totalUsed, 2);
    check('D3 重复触发按 already_executing 等待', r2.json.blocked.filter((b) => b.reason === 'already_executing').length === 2, JSON.stringify(r2.json.blocked));
    const rows2 = sc.parseWake(fs.readFileSync(path.join(root, 'dialogue', 'WAKE.md'), 'utf8'), { allowDiscussion: true }).filter((r) => r.ok && r.reason === '讨论');
    eq('D3 重复触发不双开/不新增 WAKE 行', rows2.length, 2);
  }

  // 4. D3 一个忙只派空闲；启动失败不影响另一目标（failures 只追加脱敏）
  {
    const root = tmpRoot('d3busy');
    const cr = disc.createTicket(root, { taskNo: '122', topic: '忙等待测试', participants: ['Trae', 'dsh'], original_text: ORIGINAL60, now: T0 });
    const itemDir = cr.itemDir;
    // 全局 dsh AI 锁被占用（活 lease，其他 wake）
    writeJson(path.join(root, 'dialogue', '.scheduler', 'ai-locks', 'dsh.json'), {
      schema: 'ai-lock/v1', lock_id: 'other-lock', agent: 'dsh', task_no: '122', wake_id: 'other-wake',
      worker_pid: process.pid, worker_started_at: new Date().toISOString(), acquired_at: audit.nowIso(T0),
      lease_until: audit.nowIso(new Date(T0.getTime() + 10 * 60000)), heartbeat_at: audit.nowIso(T0), version: 1
    });
    const adapter = makeAdapter();
    const swCalls = [];
    const r = await trig.run(['--project', root, '--trigger', 'user', '--item', '122', '--json'], { env: ENV_ON, now: T0, adapter, startWatch: makeStartWatch(T0, swCalls) });
    eq('D3 忙者场景 exit0', r.exitCode, 0);
    eq('D3 只派空闲 Trae', adapter.calls.map((c) => c.target).join(','), 'Trae');
    check('D3 忙者 dsh 只记等待 ai_lock_busy', r.json.actions.some((a) => a.type === 'wait' && a.target === 'dsh' && a.reason === 'ai_lock_busy') && !r.json.actions.some((a) => a.type === 'worker_started' && a.target === 'dsh'), JSON.stringify(r.json.actions));
    check('D3 不误报全部已唤醒', r.json.actions.filter((a) => a.type === 'worker_started').length === 1);
    const b = audit.loadBudget(path.join(itemDir, 'outbox'));
    check('D3 只扣已启动目标预算 totalUsed=1', b.totalUsed === 1 && b.perAgent.Trae === 1 && !b.perAgent.dsh, JSON.stringify({ total: b.totalUsed, per: b.perAgent }));
    // 清理上一场景的 dsh AI 锁，再测启动失败不阻塞另一目标
    try { fs.unlinkSync(path.join(root, 'dialogue', '.scheduler', 'ai-locks', 'dsh.json')); } catch (_) {}
    const cr2 = disc.createTicket(root, { taskNo: '123', topic: '失败隔离', participants: ['Trae', 'dsh'], original_text: ORIGINAL60, now: T0 });
    const adapter2 = makeAdapter((job) => job.target === 'Trae' ? { ok: false, error: 'mock launch failed sk-abc123' } : { ok: true, launched: true, pid: 7777, adapter: 'fake-adapter' });
    const r2 = await trig.run(['--project', root, '--trigger', 'user', '--item', '123', '--json'], { env: ENV_ON, now: T0, adapter: adapter2, startWatch: makeStartWatch(T0, []) });
    eq('D3 单目标失败不整体 exit0? 记 failures exit1', r2.exitCode, 1);
    eq('D3 失败隔离：另一目标已启动', r2.json.actions.filter((a) => a.type === 'worker_started').map((a) => a.target).join(','), 'dsh');
    check('D3 失败记录 dispatch_failed 且脱敏', r2.json.actions.some((a) => a.type === 'dispatch_failed' && a.target === 'Trae') && r2.json.failures.length === 1 && !/sk-abc123/.test(JSON.stringify(r2.json.failures)), JSON.stringify(r2.json.failures));
    const failLog = fs.readFileSync(trig.failuresPath(root), 'utf8');
    check('D3 failures 只追加且脱敏', failLog.trim().split(/\r?\n/).length === 1 && !/sk-abc123/.test(failLog), failLog);
    const b2 = audit.loadBudget(path.join(cr2.itemDir, 'outbox'));
    check('D3 启动失败不扣预算 totalUsed=1(dsh)', b2.totalUsed === 1 && b2.perAgent.dsh === 1 && !b2.perAgent.Trae, JSON.stringify(b2.perAgent));
  }

  // 4c. --trigger worker 完成回调：核验回复改已接 + 唤醒下一步未回目标
  {
    const root = tmpRoot('worker');
    const cr = disc.createTicket(root, { taskNo: '135', topic: 'worker回调', participants: ['Trae', 'dsh'], original_text: ORIGINAL60, now: T0 });
    const wakeTrae = cr.ticket.wakes.Trae;
    writeJson(path.join(cr.itemDir, 'outbox', 'dispatch-state', wakeTrae + '.json'), {
      schema: 'discussion-dispatch-state/v1', ticket_id: cr.ticket.ticket_id, wake_id: wakeTrae, target: 'Trae',
      attempt: 1, status: 'executing', item: '135', started_at: audit.nowIso(T0), updated_at: audit.nowIso(T0)
    });
    writeReply(cr.itemDir, wakeTrae, 'Trae', new Date(T0.getTime() + 60000));
    const adapter = makeAdapter();
    const r = await trig.run(['--project', root, '--trigger', 'worker', '--item', '135', '--wake-id', wakeTrae, '--json'], {
      env: ENV_ON, now: new Date(T0.getTime() + 60000), adapter, startWatch: makeStartWatch(T0, [])
    });
    eq('worker 触发 exit0', r.exitCode, 0);
    check('worker 完成回调记录 worker_completed', r.json.actions.some((a) => a.type === 'worker_completed' && a.wake_id === wakeTrae), JSON.stringify(r.json.actions));
    const rowsW = sc.parseWake(fs.readFileSync(path.join(root, 'dialogue', 'WAKE.md'), 'utf8'), { allowDiscussion: true }).filter((x) => x.ok && x.reason === '讨论');
    check('worker 核验回复后 Trae 行改已接', rowsW.find((x) => x.note.includes('wake_id=' + wakeTrae)).state === '已接', rowsW.map((x) => x.state + ':' + x.note).join(' || '));
    check('worker 完成回调推进下一步：dsh 被启动', adapter.calls.length === 1 && adapter.calls[0].target === 'dsh' && r.json.actions.some((a) => a.type === 'worker_started' && a.target === 'dsh'), JSON.stringify({ calls: adapter.calls, actions: r.json.actions }));
    const stTrae = readJson(path.join(cr.itemDir, 'outbox', 'dispatch-state', wakeTrae + '.json'));
    eq('worker 完成回调将 Trae 派发状态标 done', stTrae.status, 'done');
  }

  // 5. D4 四态、唯一权威、不一致修复、WAKE 已接/过期、INBOX、终态不可逆、24h/迟到、用户确认
  {
    const root = tmpRoot('d4');
    const cr = disc.createTicket(root, { taskNo: '124', topic: '四态测试', participants: ['Trae', 'dsh'], original_text: ORIGINAL60, now: T0 });
    const itemDir = cr.itemDir; const t = cr.ticket;
    eq('D4 初始 STATUS 阶段=待讨论', sc.readStatus(path.join(itemDir, 'STATUS.md')).phase, '待讨论');
    eq('D4 初始 INDEX 阶段=待讨论', (fs.readFileSync(path.join(root, 'dialogue', 'INDEX.md'), 'utf8').match(/^\| 124 \|.*$/m) || [''])[0].split('|')[3].trim(), '待讨论');
    const initAudit = audit.readJsonl(path.join(itemDir, 'outbox', 'audit.jsonl'));
    check('F4 首次建票不记 discussion_status_mismatch', !initAudit.some((e) => e.event === 'discussion_status_mismatch'), JSON.stringify(initAudit));
    // F4：人工破坏 INDEX → 按权威修复并审计 target=INDEX；同轮重放 INBOX 幂等
    const idxFile = path.join(root, 'dialogue', 'INDEX.md');
    const goodIdx = fs.readFileSync(idxFile, 'utf8');
    const brokenIdx = goodIdx.replace(/^\| 124 \|.*$/m, '| 124 | 四态测试 | 待执行 | 2026-12-22 00:00 | 人为破坏INDEX | active |');
    fs.writeFileSync(idxFile, brokenIdx, 'utf8');
    disc.applyRound(root, itemDir, { now: new Date(T0.getTime() + 30000) });
    const idxAudit = audit.readJsonl(path.join(itemDir, 'outbox', 'audit.jsonl')).filter((e) => e.event === 'discussion_status_mismatch' && e.target === 'INDEX');
    check('F4 人工破坏 INDEX 修复并记 discussion_status_mismatch(target=INDEX)', /^\| 124 \|.*\| 待讨论 \|.*\| active \|$/m.test(fs.readFileSync(idxFile, 'utf8')) && idxAudit.length === 1 && idxAudit[0].before && idxAudit[0].before.phase === '待执行' && idxAudit[0].after && idxAudit[0].after.phase === '待讨论', JSON.stringify(idxAudit));
    const inboxBefore = fs.readFileSync(disc.inboxPath(itemDir), 'utf8');
    const rIdem = disc.applyRound(root, itemDir, { now: new Date(T0.getTime() + 30000) });
    check('F2 INBOX 幂等：同轮重放内容不变且 changed=false', fs.readFileSync(disc.inboxPath(itemDir), 'utf8') === inboxBefore && rIdem.inbox.sha256 === audit.sha256(inboxBefore) && rIdem.changed === false, JSON.stringify({ changed: rIdem.changed }));
    // 不一致修复（STATUS）
    fs.writeFileSync(path.join(itemDir, 'STATUS.md'), '任务：124-四态测试\n阶段：待执行\n等谁：施工方(Trae)\n更新时间：' + audit.nowIso(T0) + '\n', 'utf8');
    const rr = disc.applyRound(root, itemDir, { now: new Date(T0.getTime() + 60000) });
    eq('D4 不一致已按权威修复阶段', sc.readStatus(path.join(itemDir, 'STATUS.md')).phase, '待讨论');
    const outAudit = audit.readJsonl(path.join(itemDir, 'outbox', 'audit.jsonl'));
    check('D4 不一致记 discussion_status_mismatch(target=STATUS)', outAudit.some((e) => e.event === 'discussion_status_mismatch' && e.target === 'STATUS'), JSON.stringify(outAudit));
    // Trae 回复，dsh 未回
    const wakeTrae = t.wakes.Trae; const wakeDsh = t.wakes.dsh;
    writeReply(itemDir, wakeTrae, 'Trae', new Date(T0.getTime() + 2 * 60000));
    disc.applyRound(root, itemDir, { now: new Date(T0.getTime() + 2 * 60000) });
    const tAfter1 = disc.readTicket(itemDir);
    eq('D4 Trae 回复后仍待讨论', tAfter1['状态'], '待讨论');
    eq('D4 未回名单只剩 dsh', tAfter1['未回名单'].join(','), 'dsh');
    eq('D4 STATUS 等谁=讨论方(dsh)', sc.readStatus(path.join(itemDir, 'STATUS.md')).waiting, '讨论方(dsh)');
    const rowsAfter1 = sc.parseWake(fs.readFileSync(path.join(root, 'dialogue', 'WAKE.md'), 'utf8'), { allowDiscussion: true });
    check('D4 Trae 回复行核验后改已接，dsh 行仍待接', rowsAfter1.find((r) => r.note.includes('wake_id=' + wakeTrae)).state === '已接' && rowsAfter1.find((r) => r.note.includes('wake_id=' + wakeDsh)).state === '待接', rowsAfter1.map((r) => r.state + ':' + r.note).join(' || '));
    check('D4 INBOX 由秘书重建含 Trae 回复', fs.readFileSync(path.join(itemDir, 'outbox', 'INBOX.md'), 'utf8').includes('已阅，同意/意见如下'));
    // dsh 回复 -> 全员归档
    writeReply(itemDir, wakeDsh, 'dsh', new Date(T0.getTime() + 3 * 60000));
    disc.applyRound(root, itemDir, { now: new Date(T0.getTime() + 3 * 60000) });
    const tAfter2 = disc.readTicket(itemDir);
    eq('D4 全员回复后已归档', tAfter2['状态'], '已归档');
    eq('D4 已归档 STATUS 阶段=已归档', sc.readStatus(path.join(itemDir, 'STATUS.md')).phase, '已归档');
    eq('D4 已归档 STATUS 等谁=无', sc.readStatus(path.join(itemDir, 'STATUS.md')).waiting, '无');
    check('D4 已归档 INDEX 行=已归档/archived', /^\| 124 \|.*\| 已归档 \|.*\| archived \|$/m.test(fs.readFileSync(path.join(root, 'dialogue', 'INDEX.md'), 'utf8')));

    // 已取消 + 终态不可逆 + 迟到回复只存不重开 + WAKE 过期
    const crC = disc.createTicket(root, { taskNo: '125', topic: '取消测试', participants: ['Trae', 'dsh'], original_text: ORIGINAL60, now: T0 });
    const tc = disc.readTicket(crC.itemDir);
    const quoteCancel = '取消这条测试讨论';
    tc.cancel = { by: '用户', quote: quoteCancel, anchor: anchorOf(quoteCancel), time: audit.nowIso(new Date(T0.getTime() + 60000)), reason: '用户明确取消' };
    disc.writeTicket(crC.itemDir, tc);
    disc.applyRound(root, crC.itemDir, { now: new Date(T0.getTime() + 60000) });
    const tcAfter = disc.readTicket(crC.itemDir);
    eq('D4 已取消权威状态', tcAfter['状态'], '已取消');
    eq('D4 已取消 STATUS 阶段折叠为已归档', sc.readStatus(path.join(crC.itemDir, 'STATUS.md')).phase, '已归档');
    eq('D4 已取消 STATUS 等谁=无', sc.readStatus(path.join(crC.itemDir, 'STATUS.md')).waiting, '无');
    check('D4 已取消 INDEX 阶段=已取消/state=archived', /^\| 125 \|.*\| 已取消 \|.*\| archived \|$/m.test(fs.readFileSync(path.join(root, 'dialogue', 'INDEX.md'), 'utf8')));
    const rowsC = sc.parseWake(fs.readFileSync(path.join(root, 'dialogue', 'WAKE.md'), 'utf8'), { allowDiscussion: true }).filter((r) => r.ok && r.reason === '讨论' && r.note.includes('ticket_id=' + tc.ticket_id));
    check('D4 终态时非终态 WAKE 行→过期', rowsC.length === 2 && rowsC.every((r) => r.state === '过期'), rowsC.map((r) => r.state).join(','));
    writeReply(crC.itemDir, tc.wakes.Trae, 'Trae', new Date(T0.getTime() + 120000));
    disc.applyRound(root, crC.itemDir, { now: new Date(T0.getTime() + 180000) });
    const tcLate = disc.readTicket(crC.itemDir);
    check('D4 终态不可逆：迟到回复不重开', tcLate['状态'] === '已取消' && Array.isArray(tcLate.late_replies) && tcLate.late_replies.length >= 1, JSON.stringify({ status: tcLate['状态'], late: tcLate.late_replies }));

    // 已超时：24h 从 max(建票,末次回复) 起算；迟到不重开
    const crT = disc.createTicket(root, { taskNo: '126', topic: '超时测试', participants: ['Trae', 'dsh'], original_text: ORIGINAL60, now: T0 });
    const t18 = new Date(T0.getTime() + 18 * 3600 * 1000);
    writeReply(crT.itemDir, crT.ticket.wakes.Trae, 'Trae', t18);
    disc.applyRound(root, crT.itemDir, { now: new Date(T0.getTime() + 41 * 3600 * 1000) }); // 距最后回复23h <24h
    eq('D4 24h 从最后回复起算：未满仍待讨论', disc.readTicket(crT.itemDir)['状态'], '待讨论');
    disc.applyRound(root, crT.itemDir, { now: new Date(T0.getTime() + 42 * 3600 * 1000 + 1000) }); // 距最后回复24h+1s
    const tTO = disc.readTicket(crT.itemDir);
    eq('D4 24h 无新回复→已超时', tTO['状态'], '已超时');
    eq('D4 已超时 STATUS 阶段=已归档', sc.readStatus(path.join(crT.itemDir, 'STATUS.md')).phase, '已归档');
    eq('D4 已超时 STATUS 等谁=无', sc.readStatus(path.join(crT.itemDir, 'STATUS.md')).waiting, '无');
    check('D4 已超时 INDEX 阶段=已超时/state=archived', /^\| 126 \|.*\| 已超时 \|.*\| archived \|$/m.test(fs.readFileSync(path.join(root, 'dialogue', 'INDEX.md'), 'utf8')));
    writeReply(crT.itemDir, crT.ticket.wakes.dsh, 'dsh', new Date(T0.getTime() + 43 * 3600 * 1000));
    disc.applyRound(root, crT.itemDir, { now: new Date(T0.getTime() + 44 * 3600 * 1000) });
    eq('D4 已超时终态不因迟到回复重开', disc.readTicket(crT.itemDir)['状态'], '已超时');

    // 用户确认原话+锚点归档（无需全员回复）
    const crU = disc.createTicket(root, { taskNo: '127', topic: '确认归档测试', participants: ['Trae', 'dsh'], original_text: ORIGINAL60, now: T0 });
    const tu = disc.readTicket(crU.itemDir);
    tu.user_confirm = { by: '用户', quote: '同意按这个结论归档', anchor: anchorOf('同意按这个结论归档'), time: audit.nowIso(new Date(T0.getTime() + 30000)), reason: '用户确认结论' };
    disc.writeTicket(crU.itemDir, tu);
    disc.applyRound(root, crU.itemDir, { now: new Date(T0.getTime() + 30000) });
    eq('D4 用户确认原话+锚点可归档', disc.readTicket(crU.itemDir)['状态'], '已归档');
  }

  // 6. W2 --trigger watch 禁派发：60min 无回复只告警不重试；90min 有回复不误杀；无预算/WAKE/工单变化
  {
    const root = tmpRoot('w2');
    const cr = disc.createTicket(root, { taskNo: '128', topic: '看护禁派发', participants: ['Trae', 'dsh'], original_text: ORIGINAL60, now: T0 });
    const itemDir = cr.itemDir;
    const snap = {
      ticket: fs.readFileSync(disc.ticketPath(itemDir), 'utf8'),
      status: fs.readFileSync(path.join(itemDir, 'STATUS.md'), 'utf8'),
      wake: fs.readFileSync(path.join(root, 'dialogue', 'WAKE.md'), 'utf8'),
      budget: fs.readFileSync(path.join(itemDir, 'outbox', 'budget.json'), 'utf8'),
      index: fs.readFileSync(path.join(root, 'dialogue', 'INDEX.md'), 'utf8')
    };
    const adapter = makeAdapter();
    let swCalled = 0;
    const r60 = await trig.run(['--project', root, '--trigger', 'watch', '--item', '128', '--json'], {
      env: ENV_ON, now: new Date(T0.getTime() + 61 * 60000), adapter,
      startWatch: async () => { swCalled++; return { ok: true, running: true, pid: 999 }; }
    });
    eq('W2 watch 触发 exit0', r60.exitCode, 0);
    check('W2 60分钟无回复只告警不重试', r60.json.alerts.length >= 1 && r60.json.alerts.every((a) => a.alert === 't3_no_reply' && a.no_retry === true && a.no_dispatch === true), JSON.stringify(r60.json.alerts));
    eq('W2 watch 分支不调用派发适配器', adapter.calls.length, 0);
    eq('W2 watch 分支不启动看护', swCalled, 0);
    check('W2 无 worker_started 动作', !r60.json.actions.some((a) => a.type === 'worker_started' || a.type === 'dispatch_failed'));
    check('W2 无预算/WAKE/工单/STATUS/INDEX 变化', fs.readFileSync(disc.ticketPath(itemDir), 'utf8') === snap.ticket && fs.readFileSync(path.join(itemDir, 'STATUS.md'), 'utf8') === snap.status && fs.readFileSync(path.join(root, 'dialogue', 'WAKE.md'), 'utf8') === snap.wake && fs.readFileSync(path.join(itemDir, 'outbox', 'budget.json'), 'utf8') === snap.budget && fs.readFileSync(path.join(root, 'dialogue', 'INDEX.md'), 'utf8') === snap.index);
    check('W2 审计记 t3_no_reply_alert', audit.readJsonl(trig.auditPath(root)).some((e) => e.event === 't3_no_reply_alert'));

    // 90min 有回复：不误杀（仍待讨论、不超时、不告警）
    writeReply(itemDir, cr.ticket.wakes.Trae, 'Trae', new Date(T0.getTime() + 80 * 60000));
    const r90 = await trig.run(['--project', root, '--trigger', 'watch', '--item', '128', '--json'], { env: ENV_ON, now: new Date(T0.getTime() + 90 * 60000), adapter });
    eq('W2 90min 有回复 watch exit0', r90.exitCode, 0);
    check('W2 90min 有回复不误杀也不误告警', r90.json.alerts.length === 0 && disc.readTicket(itemDir)['状态'] === '待讨论', JSON.stringify({ alerts: r90.json.alerts, status: disc.readTicket(itemDir)['状态'] }));
  }

  // 7. 看护 watch.js：单实例锁/心跳/全终态退出删锁删 active-watch；心跳>15min 或 PID 死由 trigger 清锁重启记 watch_restarted
  {
    const root = tmpRoot('watch');
    const cr = disc.createTicket(root, { taskNo: '129', topic: '看护运行', participants: ['Trae', 'dsh'], original_text: ORIGINAL60, now: T0 });
    const itemDir = cr.itemDir;
    // 活跃时 once：写 heartbeat/active-watch，释放锁；一次 tick 后仍活跃
    const w1 = watch.run(['--project', root, '--items', '129', '--once', '--json'], { now: T0, env: ENV_ON });
    eq('看护 once 活跃 exit0', w1.exitCode, 0);
    const hb = readJson(watch.heartbeatPath(root));
    check('看护心跳文件含 pid/started_at/last_beat_at/interval_ms/active_items', !!hb && hb.pid === process.pid && typeof hb.started_at === 'string' && typeof hb.last_beat_at === 'string' && hb.interval_ms === 300000 && Array.isArray(hb.active_items) && hb.active_items.includes('129'), JSON.stringify(hb));
    check('看护 once 退出后释放 watch.lock', !fs.existsSync(watch.lockPath(root)));
    // 单实例忙：活锁 + 心跳
    writeJson(watch.lockPath(root), { pid: process.pid, started_at: new Date().toISOString(), owner: 'watch.js' });
    const wBusy = watch.run(['--project', root, '--items', '129', '--once', '--json'], { now: T0, env: ENV_ON });
    eq('看护单实例锁忙 exit4', wBusy.exitCode, 4);
    // 终态后 watch 退出删 active-watch/lock；先把锁换成死的以模拟恢复
    fs.unlinkSync(watch.lockPath(root));
    writeJson(watch.activeWatchPath(root), { item_nos: ['129'], items: [{ item_no: '129' }] });
    // 制造全员回复 -> 看护 tick 归档 -> active 空 -> 删除 active-watch
    writeReply(itemDir, cr.ticket.wakes.Trae, 'Trae', T0);
    writeReply(itemDir, cr.ticket.wakes.dsh, 'dsh', T0);
    const wEnd = watch.run(['--project', root, '--items', '129', '--once', '--json'], { now: T0, env: ENV_ON });
    eq('看护全终态退出 exit0', wEnd.exitCode, 0);
    eq('看护全终态 exit_reason=all_terminal', wEnd.json.exit_reason, 'all_terminal');
    check('看护全终态删除 active-watch 与 watch.lock', !fs.existsSync(watch.activeWatchPath(root)) && !fs.existsSync(watch.lockPath(root)));
    eq('看护触发归档讨论票', disc.readTicket(itemDir)['状态'], '已归档');

    // 心跳过期 >15min -> trigger 清锁重启记 watch_restarted
    const root2 = tmpRoot('watchstale');
    const cr2 = disc.createTicket(root2, { taskNo: '130', topic: '掉线重启', participants: ['Trae'], original_text: ORIGINAL60, now: T0 });
    writeJson(watch.lockPath(root2), { pid: process.pid, started_at: new Date().toISOString(), owner: 'old-watch' });
    const oldBeat = new Date(T0.getTime() - 20 * 60000);
    writeJson(watch.heartbeatPath(root2), { pid: process.pid, started_at: audit.nowIso(oldBeat), last_beat_at: audit.nowIso(oldBeat), interval_ms: 300000, active_items: ['130'] });
    const adapter = makeAdapter();
    const swCalls = [];
    const rStale = await trig.run(['--project', root2, '--trigger', 'user', '--item', '130', '--json'], { env: ENV_ON, now: T0, adapter, startWatch: makeStartWatch(T0, swCalls) });
    eq('掉线重启触发 exit0', rStale.exitCode, 0);
    const aud2 = audit.readJsonl(trig.auditPath(root2));
    check('看护>15min 掉线→记 watch_stale_detected + watch_restarted', aud2.some((e) => e.event === 'watch_stale_detected') && aud2.some((e) => e.event === 'watch_restarted') && swCalls.length === 1, aud2.map((e) => e.event).join(','));
    check('重启后报告 watch.running=true', rStale.json.watch.running === true && rStale.json.actions.some((a) => a.type === 'watch_restarted'));

    // PID 死（心跳未过 15min 但锁 PID 已死）→ 也判掉线重启
    const root3 = tmpRoot('watchdead');
    disc.createTicket(root3, { taskNo: '131', topic: '死锁重启', participants: ['Trae'], original_text: ORIGINAL60, now: T0 });
    writeJson(watch.lockPath(root3), { pid: 999999, started_at: audit.nowIso(T0), owner: 'dead-watch' });
    writeJson(watch.heartbeatPath(root3), { pid: 999999, started_at: audit.nowIso(T0), last_beat_at: audit.nowIso(T0), interval_ms: 300000, active_items: ['131'] });
    const sw3 = [];
    const rDead = await trig.run(['--project', root3, '--trigger', 'user', '--item', '131', '--json'], { env: ENV_ON, now: new Date(T0.getTime() + 60000), adapter: makeAdapter(), startWatch: makeStartWatch(T0, sw3) });
    check('看护 PID 死→判掉线并重启记 watch_restarted', rDead.exitCode === 0 && audit.readJsonl(trig.auditPath(root3)).some((e) => e.event === 'watch_restarted') && sw3.length === 1);

    // F2 回归：看护写 tick 必须持全局 secretary.lock；锁忙时跳过并记 audit，不改讨论票/STATUS/WAKE
    const rootLock = tmpRoot('watch-seclock');
    const crL = disc.createTicket(rootLock, { taskNo: '142', topic: '看护锁竞争', participants: ['Trae', 'dsh'], original_text: ORIGINAL60, now: T0 });
    writeJson(trig.lockPath(rootLock), { schema: trig.SECRETARY_LOCK_SCHEMA, pid: process.pid, started_at: new Date().toISOString(), owner: 'test-busy', lease_ms: 60000 });
    const lockSnap = {
      ticket: fs.readFileSync(disc.ticketPath(crL.itemDir), 'utf8'),
      status: fs.readFileSync(path.join(crL.itemDir, 'STATUS.md'), 'utf8'),
      wake: fs.readFileSync(path.join(rootLock, 'dialogue', 'WAKE.md'), 'utf8')
    };
    const wLock = watch.run(['--project', rootLock, '--items', '142', '--once', '--json'], { now: T0, env: ENV_ON });
    eq('F2 秘书锁忙 watch exit0（跳过写）', wLock.exitCode, 0);
    const lockAudit = audit.readJsonl(watch.watchAuditPath(rootLock));
    check('F2 秘书锁忙记 watch_secretary_lock_busy 并 skip_write', lockAudit.some((e) => e.event === 'watch_secretary_lock_busy' && e.action === 'skip_write') && (wLock.json.actions || []).some((a) => a.skipped === true && a.error === 'secretary_lock_busy'), JSON.stringify(wLock.json.actions));
    check('F2 秘书锁忙不改讨论票/STATUS/WAKE', fs.readFileSync(disc.ticketPath(crL.itemDir), 'utf8') === lockSnap.ticket && fs.readFileSync(path.join(crL.itemDir, 'STATUS.md'), 'utf8') === lockSnap.status && fs.readFileSync(path.join(rootLock, 'dialogue', 'WAKE.md'), 'utf8') === lockSnap.wake);
    check('F2 秘书锁忙时看护未释放/未删他人 secretary.lock', fs.existsSync(trig.lockPath(rootLock)) && readJson(trig.lockPath(rootLock)).owner === 'test-busy');
  }

  // 8. secretary.lock：stale 必须核实 owner 死才接管；活锁 exit4 不派发/不抢
  {
    const root = tmpRoot('lock');
    disc.createTicket(root, { taskNo: '132', topic: '锁接管', participants: ['Trae'], original_text: ORIGINAL60, now: T0 });
    // dead pid lock
    writeJson(trig.lockPath(root), { schema: trig.SECRETARY_LOCK_SCHEMA, pid: 999999, started_at: audit.nowIso(T0), owner: 'dead-owner', lease_ms: 1000 });
    const adapter = makeAdapter();
    const r1 = await trig.run(['--project', root, '--trigger', 'user', '--item', '132', '--json'], { env: ENV_ON, now: T0, adapter, startWatch: makeStartWatch(T0, []) });
    eq('死锁核实后接管触发 exit0', r1.exitCode, 0);
    check('核实 owner 死→记 secretary_lock_reclaimed 且已派发', audit.readJsonl(trig.auditPath(root)).some((e) => e.event === 'secretary_lock_reclaimed') && adapter.calls.length === 1, 'calls=' + adapter.calls.length);
    check('本轮结束释放 secretary.lock', !fs.existsSync(trig.lockPath(root)));

    // live lock busy
    const adapter2 = makeAdapter();
    writeJson(trig.lockPath(root), { schema: trig.SECRETARY_LOCK_SCHEMA, pid: process.pid, started_at: new Date().toISOString(), owner: 'live-owner', lease_ms: 1000 });
    const r2 = await trig.run(['--project', root, '--trigger', 'user', '--item', '132', '--json'], { env: ENV_ON, now: T0, adapter: adapter2 });
    eq('活锁忙 exit4', r2.exitCode, 4);
    check('活锁忙不派发且不抢锁', adapter2.calls.length === 0 && r2.json.exit_reason === 'secretary_lock_busy' && fs.existsSync(trig.lockPath(root)), JSON.stringify({ calls: adapter2.calls.length, exit: r2.json.exit_reason }));
    try { fs.unlinkSync(trig.lockPath(root)); } catch (_) {}
  }

  // 9. W3=B：预算 fail-closed（篡改 MAC/超5只告警不派发）；超5可走115特殊申请（原话+锚点+dsh）
  {
    const root = tmpRoot('w3');
    const cr = disc.createTicket(root, { taskNo: '133', topic: '预算测试', participants: ['Trae'], original_text: ORIGINAL60, now: T0 });
    const itemDir = cr.itemDir;
    // 先消耗5次（Trae 每端上限5）
    let b = audit.loadBudget(path.join(itemDir, 'outbox'));
    for (let i = 0; i < 5; i++) audit.recordConsume(b, 'Trae', new Date(T0.getTime() + i * 1000));
    audit.saveBudget(path.join(itemDir, 'outbox'), b);
    const adapter = makeAdapter();
    const r5 = await trig.run(['--project', root, '--trigger', 'user', '--item', '133', '--json'], { env: ENV_ON, now: new Date(T0.getTime() + 5 * 60000), adapter, startWatch: makeStartWatch(T0, []) });
    eq('W3 第123条：超5仍可派发 exit0', r5.exitCode, 0);
    check('W3 超5不再因 perAgentTaskMax 阻断，Trae 已启动', adapter.calls.length === 1 && r5.json.actions.some((a) => a.type === 'worker_started' && a.target === 'Trae') && !r5.json.actions.some((a) => a.type === 'budget_blocked'), JSON.stringify(r5.json.actions));
    const bAfter5 = audit.loadBudget(path.join(itemDir, 'outbox'));
    eq('W3 超5派发后仅统计 totalUsed=6', bAfter5.totalUsed, 6);

    // 115 特殊申请仍保留（只改统计/审批记录，不再是派发前置）
    const ap = {
      agent: 'Trae', extra: 1, quote: '给Trae加一次', anchor: anchorOf('给Trae加一次'), time: audit.nowIso(new Date(T0.getTime() + 6 * 60000)),
      source_window: '测试窗口', reason: '补充一次讨论', by: 'dsh'
    };
    const okAp = audit.applySpecialApproval(path.join(itemDir, 'outbox'), bAfter5, ap, audit.createAudit(path.join(itemDir, 'outbox')));
    check('W3 特殊申请仍成功入账（dsh 原话+锚点）', okAp.ok === true && okAp.budget && okAp.budget.approvedPerAgent.Trae === 6 && okAp.budget.approvedTotal === 11, JSON.stringify(okAp.error || okAp.budget));
    const adapterAfter = makeAdapter();
    const r6 = await trig.run(['--project', root, '--trigger', 'user', '--item', '133', '--json'], { env: ENV_ON, now: new Date(T0.getTime() + 10 * 60000), adapter: adapterAfter, startWatch: makeStartWatch(T0, []) });
    eq('W3 特殊申请后允许再次派发 exit0', r6.exitCode, 0);
    check('W3 特殊申请后入口仍正常返回（次数不再阻断）', r6.exitCode === 0, JSON.stringify({ calls: adapterAfter.calls.length, used: audit.loadBudget(path.join(itemDir, 'outbox')).totalUsed }));

    // 篡改 budget MAC → 完整性 fail-closed 不派发
    const root2 = tmpRoot('w3tamper');
    const crT = disc.createTicket(root2, { taskNo: '134', topic: '篡改预算', participants: ['Trae'], original_text: ORIGINAL60, now: T0 });
    const bf = path.join(crT.itemDir, 'outbox', 'budget.json');
    const tampered = readJson(bf); tampered.approvedTotal = 999; writeJson(bf, tampered);
    const adapterT = makeAdapter();
    const rT = await trig.run(['--project', root2, '--trigger', 'user', '--item', '134', '--json'], { env: ENV_ON, now: T0, adapter: adapterT, startWatch: makeStartWatch(T0, []) });
    check('W3 账本 MAC 篡改完整性 fail-closed 不派发', adapterT.calls.length === 0 && rT.json.actions.some((a) => a.type === 'budget_integrity_failed'), JSON.stringify(rT.json.actions));
  }

  // 10. STOP / 参数错误 / watch 触发等退出码
  {
    const root = tmpRoot('exits');
    fs.mkdirSync(path.join(root, 'dialogue'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dialogue', 'STOP'), 'STOP\n', 'utf8');
    const rStop = await trig.run(['--project', root, '--trigger', 'user', '--json'], { env: ENV_ON, now: T0 });
    eq('STOP 退出码5', rStop.exitCode, 5);
    fs.unlinkSync(path.join(root, 'dialogue', 'STOP'));
    const rBad = await trig.run(['--project', root, '--trigger', 'bogus', '--json'], { env: ENV_ON, now: T0 });
    eq('参数错退出码2', rBad.exitCode, 2);
  }

  // 11. W4=D5① 九份技能副本最小引导句存在且旧内容保留；备份 MANIFEST 含九份
  {
    const nine = [
      path.join(ROOT, 'docs', 'ai-consensus', 'SKILL.md'),
      path.join(ROOT, 'docs', 'ai-consensus', 'SKILL-WorkBuddy.md'),
      path.join(ROOT, 'docs', 'ai-consensus', 'SKILL-Trae.md'),
      path.join(ROOT, 'dialogue', 'PROTOCOL.md'),
      'C:/Users/16507/.workbuddy/skills/ai-consensus/SKILL.md',
      'C:/Users/16507/.trae-cn/skills/ai-consensus/SKILL.md',
      'C:/Users/16507/AppData/Local/Doubao/User Data/Default/.doubao/agent_mode/workspace/.user_skills/ai-consensus/SKILL.md',
      path.join(ROOT, '.dsh', 'skills', 'ai-consensus', 'SKILL.md'),
      'D:/stock analyzer/.dsh/skills/ai-consensus/SKILL.md'
    ];
    let okAll = true; let bad = [];
    for (const f of nine) {
      if (!fs.existsSync(f)) { okAll = false; bad.push('missing:' + f); continue; }
      // 第123条：PROTOCOL.md 实际文件本轮不动（04 红队/14 验收另记残留），仅查 8 份 SKILL 副本新口径
      if (/PROTOCOL\.md$/.test(f)) continue;
      const t = fs.readFileSync(f, 'utf8');
      if (!t.includes('secretary-trigger.js') || !t.includes('--check-only') || !t.includes('可选辅助') || !t.includes('默认关闭')) { okAll = false; bad.push('phrase:' + f); }
    }
    check('W4 八份技能副本均含通用/可选/默认关闭引导（PROTOCOL 待后续同步）', okAll, bad.join(' ; '));
    const manifestPath = path.join(ROOT, 'tmp', 'r120-before-20261221-234638', 'MANIFEST.json');
    check('W4 施工前备份 MANIFEST 存在', fs.existsSync(manifestPath));
    if (fs.existsSync(manifestPath)) {
      const m = readJson(manifestPath);
      const entries = Array.isArray(m.entries) ? m.entries : (Array.isArray(m.files) ? m.files : []);
      const skillEntries = entries.filter((e) => /SKILL|PROTOCOL/i.test(JSON.stringify(e)));
      check('W4 MANIFEST 含备份条目及 SHA256', entries.length >= 9 && entries.every((e) => typeof e.sha256 === 'string' && e.sha256.length === 64) && skillEntries.length >= 9, 'entries=' + entries.length + ' skills=' + skillEntries.length);
    }
  }

  console.log('\n通过/总数：' + pass + '/' + (pass + fail));
  if (fail) { console.log('FAILED:'); failures.forEach((f) => console.log(' - ' + f)); process.exitCode = 1; }
})().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exitCode = 1; });