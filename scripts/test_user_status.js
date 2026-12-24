'use strict';
/* 第 122 条 Phase 1a–1d · test_user_status.js
 * 覆盖：冻结夹具只读断言（121/118）、卡住三档+已中断待确认+unknown、只读 5 类哈希、
 *       锁+generation+二次校验、失败隔离、空态、INDEX 回退、CLI 退出码/纯 JSON、
 *       五类结果被拒/未落盘+四行组合+边界、cosign 连续≥2、安全转义/脱敏、渲染只读。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const status = require('../relay/status');
const st = require('../relay/ai-state');
const sc = require('../relay/scanner');

let pass = 0; const failures = [];
function test(name, fn) { try { fn(); pass++; console.log('PASS ' + name); } catch (e) { failures.push({ name, error: e }); console.log('FAIL ' + name + ' :: ' + (e && e.message)); } }
function testAsync(name, fn) { return Promise.resolve().then(fn).then(() => { pass++; console.log('PASS ' + name); }).catch((e) => { failures.push({ name, error: e }); console.log('FAIL ' + name + ' :: ' + (e && e.message)); }); }
const TMPBASE = path.join(ROOT, 'tmp', 'r122-test-status-' + process.pid);
function freshDir(name) { const d = path.join(TMPBASE, name); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(path.join(d, 'dialogue'), { recursive: true }); return d; }
function write(file, txt) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, txt, 'utf8'); }
function writeJson(file, obj) { write(file, JSON.stringify(obj, null, 2)); }
function indexRows(root, rows) {
  const lines = ['# 任务索引', '', '| 编号 | 主题 | 阶段 | 更新时间 | 一句话 | 状态 |', '|---|---|---|---|---|---|'];
  for (const r of rows) lines.push('| ' + r.no + ' | ' + r.subject + ' | ' + (r.phase || '待执行') + ' | 2026-12-23 10:00 | 一句话 | ' + (r.active === false ? 'archived' : 'active') + ' |');
  write(path.join(root, 'dialogue', 'INDEX.md'), lines.join('\n') + '\n');
}
function statusMd(phase, waiting) { return '任务：x\n阶段：' + phase + '\n等谁：' + waiting + '\n更新时间：2026-12-23 10:00\n'; }
function wakeLine(time, target, reason, itemLabel, state, basis, note) { return time + ' | ' + target + ' | ' + reason + ' | ' + itemLabel + ' | ' + state + ' | ' + basis + ' | ' + note + '\n'; }
function copyFixtures(root) {
  const fx = path.join(ROOT, 'tmp', 'r122-fixtures');
  // 121
  const d121 = path.join(root, 'dialogue', '121-调度器返工与写回修复');
  fs.mkdirSync(path.join(d121, 'outbox', 'workers'), { recursive: true });
  fs.copyFileSync(path.join(fx, '121-STATUS.md'), path.join(d121, 'STATUS.md'));
  fs.copyFileSync(path.join(fx, '121-03-评审-Trae.md'), path.join(d121, '03-评审-Trae.md'));
  fs.copyFileSync(path.join(fx, 'audit-121.jsonl'), path.join(d121, 'outbox', 'audit.jsonl'));
  fs.copyFileSync(path.join(fx, 'ai-state.json'), path.join(d121, 'outbox', 'ai-state.json'));
  for (const w of fs.readdirSync(path.join(fx, 'workers'))) {
    const src = path.join(fx, 'workers', w); const dst = path.join(d121, 'outbox', 'workers', w);
    fs.mkdirSync(dst, { recursive: true });
    for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(dst, f));
  }
  // 118（验收要求 03 缺失场景：夹具快照不复制 03）
  const d118 = path.join(root, 'dialogue', '118-前日成交额修复');
  fs.mkdirSync(path.join(d118, 'outbox'), { recursive: true });
  fs.copyFileSync(path.join(fx, '118-STATUS.md'), path.join(d118, 'STATUS.md'));
  fs.copyFileSync(path.join(fx, 'audit-118.jsonl'), path.join(d118, 'outbox', 'audit.jsonl'));
  fs.copyFileSync(path.join(fx, 'WAKE.md'), path.join(root, 'dialogue', 'WAKE.md'));
  // 保证 118 audit 中 superseded 的 stdout 路径可读（夹具可复核）
  const w118 = path.join(d118, 'outbox', 'workers', 'w118-L768-dsh-评审');
  fs.mkdirSync(w118, { recursive: true });
  write(path.join(w118, 'stdout.log'), '模拟 118 报告 stdout（夹具，只读）\nwake_id=w118-L768-dsh-评审\n');
}
function makeTask(root, itemNo, subject, phase, waiting, wakes, workers, auditEvents, failures) {
  const dir = path.join(root, 'dialogue', itemNo + '-' + subject);
  write(path.join(dir, 'STATUS.md'), statusMd(phase, waiting));
  const ai = st.emptyAiState(itemNo);
  ai.version = 1; ai.updated_at = '2026-12-23T02:00:00.000Z';
  ai.wakes = wakes || {};
  writeJson(path.join(dir, 'outbox', 'ai-state.json'), ai);
  if (auditEvents) write(path.join(dir, 'outbox', 'audit.jsonl'), auditEvents.map((e) => JSON.stringify(e)).join('\n') + '\n');
  if (failures) write(path.join(dir, 'outbox', 'failures.jsonl'), failures.map((e) => JSON.stringify(e)).join('\n') + '\n');
  for (const w of (workers || [])) {
    const wd = path.join(dir, 'outbox', 'workers', w.dirName);
    if (w.started) writeJson(path.join(wd, 'started.json'), w.started);
    if (w.heartbeat) writeJson(path.join(wd, 'heartbeat.json'), w.heartbeat);
    if (w.event) writeJson(path.join(wd, 'event.json'), w.event);
    if (w.stdout) write(path.join(wd, 'stdout.log'), w.stdout);
  }
  return dir;
}

(async function run() {
  fs.rmSync(TMPBASE, { recursive: true, force: true });
  fs.mkdirSync(TMPBASE, { recursive: true });
  const NOW = Date.parse('2026-12-23T03:00:00.000Z');

  // 0. 冻结夹具 manifest 可复现（存在按 SHA-256、MISSING 按缺失）
  test('00 冻结夹具 manifest：逐文件 SHA-256 与 missing（含 118 03 缺失）可断言', () => {
    const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'tmp', 'r122-fixtures', 'manifest.json'), 'utf8'));
    assert.ok(mf.files.length >= 15, 'files');
    for (const f of mf.files) {
      const p = path.join(ROOT, f.fixture_path);
      assert.ok(fs.existsSync(p), 'exists ' + f.fixture_path);
      const h = status.computeReadonlyHashes(ROOT, []); // silence unused
      const sha = require('crypto').createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      assert.strictEqual(sha, f.sha256, f.fixture_path);
    }
    assert.ok(mf.missing.some((x) => /118-前日成交额修复\/03-评审-/.test(x.path)), '118 03 missing');
    assert.ok(mf.missing.some((x) => /w121-L794-Trae-评审\/event\.json/.test(x.path)), 'L794 event missing');
    assert.ok(mf.wildcard_expansion[0].expanded_to.length === 4, 'workers heartbeat 展开');
    assert.ok(!JSON.stringify(mf.files).includes('*'), 'manifest 无通配符');
  });

  // 1. 121 夹具：L794 中断 + L796 已交 + dsh 人工推断
  test('01 121 夹具：L794 标红已中断、L796 已交、dsh 人工推断且写出依据', () => {
    const root = freshDir('f121'); copyFixtures(root);
    indexRows(root, [{ no: '118', subject: '前日成交额修复', phase: '已归档' }, { no: '121', subject: '调度器返工与写回修复', phase: '待评审' }]);
    const snap = status.buildStatusSnapshot(root, { item: '121', now: NOW, checkIdentity: (pid) => ({ alive: false, reason: 'pid_dead' }) });
    const t = snap.tasks[0];
    const w794 = t.workers.find((w) => w.wake_id === 'w121-L794-Trae-评审');
    const w796 = t.workers.find((w) => w.wake_id === 'w121-L796-Trae-评审');
    assert.strictEqual(w794.stuck.level, 'red');
    assert.ok(w794.stuck.label.includes('已中断'));
    assert.strictEqual(w796.stuck.level, 'done');
    assert.ok(t.stuck.basis.some((b) => /L794|w121-L794/.test(b)));
    assert.ok(t.recent_events.some((e) => e.event === 'inferred_manual' && /dsh|人工递卡/.test(e.human)), 'dsh manual inferred');
    assert.ok(t.manual_inferences.some((x) => /人工递卡\/人工补写（推断）/.test(x.human)));
    // 118 superseded + 03 缺失 + WAKE 过期
    const snap118 = status.buildStatusSnapshot(root, { item: '118', now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) });
    const t118 = snap118.tasks[0];
    assert.strictEqual(t118.stuck.level, 'orange');
    assert.ok(t118.result_anomalies.some((a) => a.type_code === 'report_superseded' && /w118-L768-dsh-评审/.test(a.human)));
    assert.ok(t118.result_anomalies.some((a) => /stdout\.log/.test(a.stdout_log)));
    const cf = JSON.stringify(snap118);
    assert.ok(cf.includes('report_superseded'));
    // F3：118 三处异常都必须在看板给人话（report_superseded / 03 缺失 / WAKE 过期），并修正无效的 03 readonly 断言
    const wakeExpired = fs.readFileSync(path.join(root, 'dialogue', 'WAKE.md'), 'utf8');
    assert.ok(wakeExpired.includes('第 118 条') && wakeExpired.includes('过期'));
    assert.ok(t118.expired_wakes.some((x) => x.line_no === 768 && x.human.includes('WAKE L768 已过期') && x.human.includes('评审方(dsh)')), '118 WAKE 过期人话');
    assert.ok(t118.missing_reports.length >= 1 && t118.missing_reports.some((x) => x.human.includes('03 缺失') && x.human.includes('03-评审-')), '118 03 缺失人话');
    assert.ok(t118.wake_hints.some((x) => x.includes('已过期')) && t118.wake_hints.some((x) => x.includes('03 缺失')));
    const snapR = status.buildStatusSnapshot(root, { item: '118', now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) });
    const html118 = status.renderDashboardHtml(snapR);
    const md118 = status.renderUserStatusMarkdown(snapR);
    for (const txt of [html118, md118]) {
      assert.ok(txt.includes('WAKE L768 已过期'), '渲染包含 WAKE 过期人话');
      assert.ok(txt.includes('03 缺失'), '渲染包含 03 缺失人话');
      assert.ok(txt.includes('报告比当前状态旧被整份丢弃') || txt.includes('report_superseded'), '渲染包含 report_superseded 人话');
    }
    // 03 缺失：按真实文件存在性断言（不再用 readonlyFileList 不含 03 的无效 hash 断言）
    assert.ok(!fs.existsSync(path.join(root, 'dialogue', '118-前日成交额修复', '03-评审-Trae.md')));
    assert.ok(t118.missing_reports.some((x) => x.file === '03-评审-Trae.md'));
  });

  // 2. 三档 + 待确认 + unknown
  test('02 卡住三档：红/黄/绿 + 已中断待确认不落绿 + unknown 不标红', () => {
    const root = freshDir('levels'); indexRows(root, [{ no: '130', subject: '状态测试' }]);
    const base = { time: '2026-12-23T02:50:00.000Z', agent: 'Trae', role: '评审方', reason: '评审' };
    const oldHb = '2026-12-23T02:00:00.000Z'; // > 15 分钟
    const freshHb = '2026-12-23T02:59:30.000Z';
    // 红
    makeTask(root, '130', '状态测试', '待评审', '评审方(Trae)',
      { 'w130-A': Object.assign({}, base, { wake_id: 'w130-A', state: '执行任务中', worker_pid: 101, worker_started_at: '2026-12-23T02:50:00.000Z', last_heartbeat_at: oldHb, last_reply_at: '2026-12-23T02:50:00.000Z' }) },
      [{ dirName: 'w130-A', started: { wake_id: 'w130-A', agent: 'Trae', worker_pid: 101, worker_started_at: '2026-12-23T02:50:00.000Z' }, heartbeat: { wake_id: 'w130-A', pid: 101, last_heartbeat_at: oldHb, last_reply_at: '2026-12-23T02:50:00.000Z' } }]);
    let s = status.buildStatusSnapshot(root, { item: '130', now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) }).tasks[0];
    assert.strictEqual(s.workers[0].stuck.level, 'red'); assert.ok(s.workers[0].stuck.evidence.some((x) => /确认死亡 \+ 无 event \+ 心跳超过/.test(x)));
    // 待确认（心跳未超阈）
    makeTask(root, '130', '状态测试', '待评审', '评审方(Trae)',
      { 'w130-A': Object.assign({}, base, { wake_id: 'w130-A', state: '执行任务中', worker_pid: 101, worker_started_at: '2026-12-23T02:50:00.000Z', last_heartbeat_at: freshHb, last_reply_at: '2026-12-23T02:58:00.000Z' }) },
      [{ dirName: 'w130-A', started: { wake_id: 'w130-A', agent: 'Trae', worker_pid: 101, worker_started_at: '2026-12-23T02:50:00.000Z' }, heartbeat: { wake_id: 'w130-A', pid: 101, last_heartbeat_at: freshHb, last_reply_at: '2026-12-23T02:58:00.000Z' } }]);
    s = status.buildStatusSnapshot(root, { item: '130', now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) }).tasks[0];
    assert.strictEqual(s.workers[0].stuck.level, 'confirm'); assert.ok(!['green', 'red', 'idle', 'done'].includes(s.stuck.level)); assert.ok(s.stuck.label.includes('待确认'));
    // 黄（活且 last_reply ≥80% T3）
    makeTask(root, '130', '状态测试', '待评审', '评审方(Trae)',
      { 'w130-A': Object.assign({}, base, { wake_id: 'w130-A', state: '执行任务中', worker_pid: 101, worker_started_at: '2026-12-23T01:50:00.000Z', last_heartbeat_at: freshHb, last_reply_at: '2026-12-23T01:50:00.000Z' }) },
      [{ dirName: 'w130-A', started: { wake_id: 'w130-A', agent: 'Trae', worker_pid: 101, worker_started_at: '2026-12-23T01:50:00.000Z' }, heartbeat: { wake_id: 'w130-A', pid: 101, last_heartbeat_at: freshHb, last_reply_at: '2026-12-23T01:50:00.000Z' } }]);
    s = status.buildStatusSnapshot(root, { item: '130', now: NOW, checkIdentity: () => ({ alive: true, reason: 'same_process' }) }).tasks[0];
    assert.strictEqual(s.workers[0].stuck.level, 'yellow'); assert.strictEqual(s.stuck.level, 'yellow');
    // 绿
    makeTask(root, '130', '状态测试', '待评审', '评审方(Trae)',
      { 'w130-A': Object.assign({}, base, { wake_id: 'w130-A', state: '执行任务中', worker_pid: 101, worker_started_at: '2026-12-23T02:50:00.000Z', last_heartbeat_at: freshHb, last_reply_at: '2026-12-23T02:58:00.000Z' }) },
      [{ dirName: 'w130-A', started: { wake_id: 'w130-A', agent: 'Trae', worker_pid: 101, worker_started_at: '2026-12-23T02:50:00.000Z' }, heartbeat: { wake_id: 'w130-A', pid: 101, last_heartbeat_at: freshHb, last_reply_at: '2026-12-23T02:58:00.000Z' } }]);
    s = status.buildStatusSnapshot(root, { item: '130', now: NOW, checkIdentity: () => ({ alive: true, reason: 'same_process' }) }).tasks[0];
    assert.strictEqual(s.workers[0].stuck.level, 'green'); assert.strictEqual(s.stuck.level, 'green');
    // unknown
    s = status.buildStatusSnapshot(root, { item: '130', now: NOW, checkIdentity: () => ({ alive: null, reason: 'pid_check_failed' }) }).tasks[0];
    assert.strictEqual(s.workers[0].stuck.level, 'unknown'); assert.ok(s.stuck.level === 'unknown' || s.stuck.level === 'idle');
    assert.ok(!/已中断$/.test(s.stuck.label));
  });

  // 3. 五类事件 + 静默四行 + 边界 + cosign 连续≥2
  test('03 五类结果被拒/未落盘：人话+stdout 相对路径、橙色不落绿、动作分型、cosign 连续≥2', () => {
    const root = freshDir('anoms'); indexRows(root, [{ no: '131', subject: '异常测试' }]);
    const nowIso = '2026-12-23T02:00:00.000Z';
    const auditRows = [
      { seq: 1, ts: nowIso, event: 'cosign:cosign_text_invalid', wake_id: 'w131-L1-Trae-会签', agent: 'Trae', reason: 'cosign_text_invalid' },
      { seq: 2, ts: nowIso, event: 'cosign:cosign_text_invalid', wake_id: 'w131-L2-Trae-会签', agent: 'Trae', reason: 'cosign:cosign_text_invalid' },
      { seq: 3, ts: nowIso, event: 'report_rejected', wake_id: 'w131-L3-dsh-评审', agent: 'dsh', reason: 'report_rejected', error: 'bad block' },
      { seq: 4, ts: nowIso, event: 'report_superseded', wake_id: 'w131-L4-dsh-评审', agent: 'dsh', reason: 'current_status_newer' },
      { seq: 5, ts: nowIso, event: 'worker_event_consumed', wake_id: 'w131-L5-WorkBuddy-评审', ok: false, error: 'event_corrupt' }
    ];
    const workers = [];
    for (const wid of ['w131-L1-Trae-会签', 'w131-L2-Trae-会签', 'w131-L3-dsh-评审', 'w131-L4-dsh-评审', 'w131-L5-WorkBuddy-评审']) {
      workers.push({ dirName: wid, event: { wake_id: wid, state: '完成', exit_code: 0 }, stdout: 'no report\n' });
    }
    makeTask(root, '131', '异常测试', '待评审', '评审方(Trae)', {}, workers, auditRows, [{ ts: nowIso, event: 'worker_event_consumed', wake_id: 'w131-L6-x', ok: false, error: 'fail' }]);
    const t = status.buildStatusSnapshot(root, { item: '131', now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) }).tasks[0];
    assert.strictEqual(t.stuck.level, 'orange');
    assert.ok(t.result_banner.includes('结果被拒'));
    const types = new Set(t.result_anomalies.map((a) => a.type_code));
    for (const need of ['cosign_invalid', 'report_rejected', 'report_superseded', 'worker_event_consumed_failed']) assert.ok(types.has(need), need);
    assert.ok(t.cosign_warning && /模板问题/.test(t.cosign_warning));
    for (const a of t.result_anomalies) {
      assert.ok(a.human.indexOf('结果') >= 0 || a.human.indexOf('报告') >= 0 || a.human.indexOf('失败') >= 0 || a.human.indexOf('被拒') >= 0, a.human);
      assert.ok(a.stdout_log && a.stdout_log.includes('workers/'), 'stdout rel ' + a.stdout_log);
      assert.ok(a.actions.length > 0);
    }
    const cosign = t.result_anomalies.find((a) => a.type_code === 'cosign_invalid');
    assert.ok(cosign.actions.some((x) => x.type === 'rerun') && cosign.actions.some((x) => x.type === 'manual_patch'));
    const sup = t.result_anomalies.find((a) => a.type_code === 'report_superseded');
    assert.ok(sup.actions.some((x) => x.type === 'rerun') && !sup.actions.some((x) => x.type === 'manual_patch'));
    assert.ok(t.recent_events.some((e) => /结果被拒|报告|cosign|worker 事件/.test(e.human)));
    assert.ok(t.stuck.basis.some((b) => /结果被拒|报告|cosign|worker 事件/.test(b)));

    // 静默未落盘四行组合 + 无法比对
    const stdout = ['wake_id=w999-L1-Trae-评审', '```markdown', '# 评审报告', 'Trae：认可 / 2026-12-23 10:00 / 基于 07 v20', '正文第一段：本报告用于静默未落盘验收测试，结论为认可。', '```'].join('\n');
    const feats = status.extractStdoutFeatures(stdout);
    assert.strictEqual(feats.ok, true); assert.strictEqual(feats.wake_id, 'w999-L1-Trae-评审');
    const sigOnly = 'Trae：认可 / 2026-12-23 10:00 / 基于 07 v20';
    const body = '正文第一段：本报告用于静默未落盘验收测试，结论为认可。';
    const whole = '# 评审报告\n' + sigOnly + '\n' + body;
    const r1 = status.analyzeSilentNotLanded({ features: feats, targetText: whole });
    assert.strictEqual(r1.verdict, 'landed'); assert.strictEqual(r1.row, 1); assert.strictEqual(r1.hits.signature, true); assert.strictEqual(r1.hits.content_any, true);
    const r2 = status.analyzeSilentNotLanded({ features: feats, targetText: '前文\n' + sigOnly + '\n无正文' });
    assert.strictEqual(r2.verdict, 'partial'); assert.strictEqual(r2.row, 2); assert.strictEqual(r2.hits.signature, true); assert.strictEqual(r2.hits.content_any, false);
    const r3 = status.analyzeSilentNotLanded({ features: feats, targetText: '前文\n' + body + '\n无签名' });
    assert.strictEqual(r3.verdict, 'partial'); assert.strictEqual(r3.row, 3); assert.strictEqual(r3.hits.signature, false); assert.strictEqual(r3.hits.content_any, true);
    const r4 = status.analyzeSilentNotLanded({ features: feats, targetText: '完全无关内容，mtime 再晚也不算' });
    assert.strictEqual(r4.verdict, 'not_landed'); assert.strictEqual(r4.row, 4); assert.strictEqual(r4.hits.signature, false); assert.strictEqual(r4.hits.content_any, false);
    const rb = status.analyzeSilentNotLanded({ features: feats, targetText: '只有 wake_id=' + feats.wake_id + ' 和标题 # 评审报告' });
    assert.strictEqual(rb.verdict, 'partial'); assert.strictEqual(rb.hits.wake_id, true); assert.ok(rb.label.includes('参考证据'));
    const bad = status.extractStdoutFeatures('普通日志，没有任何结构化输出块');
    const r5 = status.analyzeSilentNotLanded({ features: bad, targetText: 'x' });
    assert.strictEqual(r5.verdict, 'suspected'); assert.strictEqual(r5.label, '疑似未落盘 / 未证实');
    const r6 = status.analyzeSilentNotLanded({ features: feats, targetReadable: false });
    assert.strictEqual(r6.verdict, 'suspected');

    // 集成：静默未落盘 + 部分命中 + 无法比对 进入任务橙色档、不落绿
    const root2 = freshDir('silent'); indexRows(root2, [{ no: '132', subject: '静默测试' }]);
    const w = [];
    // 已落盘一份（不报异常）
    w.push({ dirName: 'w132-L1-Trae-评审', started: { wake_id: 'w132-L1-Trae-评审', agent: 'Trae' }, event: { wake_id: 'w132-L1-Trae-评审', state: '完成', exit_code: 0, agent: 'Trae' }, stdout: ['wake_id=w132-L1-Trae-评审', '```', '# 报告1', 'Trae：认可 / 2026-12-23 10:00 / 依据', '正文一：应当已经落盘。', '```'].join('\n') });
    // 静默未落盘
    w.push({ dirName: 'w132-L2-dsh-评审', started: { wake_id: 'w132-L2-dsh-评审', agent: 'dsh' }, event: { wake_id: 'w132-L2-dsh-评审', state: '完成', exit_code: 0, agent: 'dsh' }, stdout: ['wake_id=w132-L2-dsh-评审', '```', '# 报告2', 'dsh：要改 R1 / 2026-12-23 10:01 / 依据', '正文二：这份没写进目标文件。', '```'].join('\n') });
    // 签名行命中但正文未命中（部分命中）
    w.push({ dirName: 'w132-L3-WorkBuddy-评审', started: { wake_id: 'w132-L3-WorkBuddy-评审', agent: 'WorkBuddy' }, event: { wake_id: 'w132-L3-WorkBuddy-评审', state: '完成', exit_code: 0, agent: 'WorkBuddy' }, stdout: ['wake_id=w132-L3-WorkBuddy-评审', '```', '# 报告3', 'WorkBuddy：认可 / 2026-12-23 10:02 / 依据', '正文三：只有签名行进了目标文件。', '```'].join('\n') });
    // F4：正常结束但 stdout 无结构化输出块 → 无法比对，任务级橙色不落绿
    w.push({ dirName: 'w132-L4-dsh-评审', started: { wake_id: 'w132-L4-dsh-评审', agent: 'dsh' }, event: { wake_id: 'w132-L4-dsh-评审', state: '完成', exit_code: 0, agent: 'dsh' }, stdout: '普通日志，没有任何结构化输出块\n' });
    const dir2 = makeTask(root2, '132', '静默测试', '待评审', '评审方(Trae)', {}, w);
    write(path.join(dir2, '03-评审-Trae.md'), '# 报告1\nTrae：认可 / 2026-12-23 10:00 / 依据\n正文一：应当已经落盘。\n');
    write(path.join(dir2, '03-评审-dsh.md'), '# 历史旧报告\n没有这次的新内容。\n');
    write(path.join(dir2, '03-评审-WorkBuddy.md'), '# 旧档案\nWorkBuddy：认可 / 2026-12-23 10:02 / 依据\n');
    const s132 = status.buildStatusSnapshot(root2, { item: '132', now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) }).tasks[0];
    assert.strictEqual(s132.stuck.level, 'orange');
    const silentDsh = s132.result_anomalies.find((a) => a.wake_id === 'w132-L2-dsh-评审');
    assert.ok(silentDsh && silentDsh.type_code === 'silent_not_landed');
    assert.ok(silentDsh.human.includes('静默未落盘') && silentDsh.stdout_log.includes('w132-L2-dsh-评审/stdout.log'));
    assert.ok(silentDsh.actions.some((x) => x.type === 'rerun') && silentDsh.actions.some((x) => x.type === 'manual_patch'));
    const partialWb = s132.result_anomalies.find((a) => a.wake_id === 'w132-L3-WorkBuddy-评审');
    assert.ok(partialWb && partialWb.type_code === 'partial_landed');
    // F4：部分落盘档完整断言（banner/人话/最近事件/卡住依据/动作入口：重跑+补录且不自动写）
    assert.ok(s132.result_banner && s132.result_banner.includes('部分落盘 / 需复核'), 'banner 部分落盘');
    assert.ok(partialWb.human.includes('部分落盘 / 需复核'), 'partial human');
    assert.ok(s132.recent_events.some((e) => e.human.includes('部分落盘 / 需复核') && e.wake_id === 'w132-L3-WorkBuddy-评审'), '最近事件含部分落盘人话');
    assert.ok(s132.stuck.basis.some((b) => b.includes('部分落盘 / 需复核')), '卡住依据含部分落盘人话');
    const pActs = partialWb.actions.map((x) => x.type);
    assert.ok(pActs.includes('rerun') && pActs.includes('manual_patch'), '动作含重跑+补录');
    assert.ok(partialWb.actions.every((x) => x.automaticWrite === false), '动作不自动写目标文件/不绕 cosign');
    assert.ok(!s132.result_anomalies.some((a) => a.wake_id === 'w132-L1-Trae-评审'), '已落盘不应误报');
    // 无法比对任务级集成：橙色不落绿，人话/依据/动作齐
    const unk = s132.result_anomalies.find((a) => a.wake_id === 'w132-L4-dsh-评审');
    assert.ok(unk && unk.type_code === 'uncertain', '无法比对进入任务级 uncertain');
    assert.ok(unk.human.includes('无法比对') || unk.human.includes('疑似未落盘'), '无法比对 human');
    assert.ok(unk.actions.some((x) => x.type === 'rerun') && unk.actions.some((x) => x.type === 'manual_patch'));
    assert.strictEqual(s132.stuck.level, 'orange');
    // 静默未落盘：最近事件 + 卡住依据同时出现人话与四项特征期望值
    assert.ok(s132.recent_events.some((e) => e.event === 'silent_not_landed' && e.wake_id === 'w132-L2-dsh-评审' && e.human.includes('静默未落盘')), '最近事件含静默人话');
    assert.ok(s132.stuck.basis.some((b) => b.includes('静默未落盘') && b.includes('w132-L2-dsh-评审')), '卡住依据含静默人话与比对依据');
    assert.ok(silentDsh.features && silentDsh.features.wake_id === 'w132-L2-dsh-评审');
    assert.ok(silentDsh.features.signature.includes('dsh：要改 R1'));
    assert.ok(silentDsh.features.body_hash && /^[0-9a-f]{64}$/.test(silentDsh.features.body_hash));
    assert.ok(silentDsh.features.feature && silentDsh.features.feature.includes('正文二'), '特征串期望值');
    // F4：mtime 晚于 worker 完成仍判未落盘（不用 mtime 当前置）
    const root3 = freshDir('mtime'); indexRows(root3, [{ no: '134', subject: 'mtime' }]);
    const wm = [{ dirName: 'w134-L1-dsh-评审', started: { wake_id: 'w134-L1-dsh-评审', agent: 'dsh' }, event: { wake_id: 'w134-L1-dsh-评审', state: '完成', exit_code: 0, agent: 'dsh' }, stdout: ['wake_id=w134-L1-dsh-评审', '```', '# 报告m', 'dsh：要改 R1 / 2026-12-23 10:01 / 依据', '正文m：这份没写进目标文件。', '```'].join('\n') }];
    const dm = makeTask(root3, '134', 'mtime', '待评审', '评审方(dsh)', {}, wm);
    const mfile = path.join(dm, '03-评审-dsh.md'); write(mfile, '# 新写入但无关的旧报告\n完全不同的内容\n');
    const future = new Date('2026-12-24T00:00:00Z'); fs.utimesSync(mfile, future, future);
    const evfile = path.join(dm, 'outbox', 'workers', 'w134-L1-dsh-评审', 'event.json');
    const old = new Date('2026-12-22T00:00:00Z'); fs.utimesSync(evfile, old, old);
    const sm = status.buildStatusSnapshot(root3, { item: '134', now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) }).tasks[0];
    assert.ok(sm.result_anomalies.some((a) => a.wake_id === 'w134-L1-dsh-评审' && a.type_code === 'silent_not_landed'), 'mtime 更晚仍判未落盘');
    // F4：cosign 「连续 ≥2」按事件顺序，非连续不告警
    const root4 = freshDir('cosign'); indexRows(root4, [{ no: '136', subject: 'cosign' }]);
    const rows4 = [
      { seq: 1, ts: '2026-12-23T02:00:00.000Z', event: 'cosign:cosign_text_invalid', wake_id: 'w136-L1-Trae-会签', agent: 'Trae', reason: 'cosign_text_invalid' },
      { seq: 2, ts: '2026-12-23T02:01:00.000Z', event: 'report_rejected', wake_id: 'w136-L2-dsh-评审', agent: 'dsh', reason: 'report_rejected', error: 'bad' },
      { seq: 3, ts: '2026-12-23T02:02:00.000Z', event: 'cosign:cosign_text_invalid', wake_id: 'w136-L3-Trae-会签', agent: 'Trae', reason: 'cosign_text_invalid' }
    ];
    makeTask(root4, '136', 'cosign', '待会签', '会签方(Trae)', {}, [], rows4);
    const s4 = status.buildStatusSnapshot(root4, { item: '136', now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) }).tasks[0];
    assert.strictEqual(s4.cosign_warning, null, '非连续 cosign 失败不触发模板问题告警');
    const rows5 = rows4.concat([{ seq: 4, ts: '2026-12-23T02:03:00.000Z', event: 'cosign:cosign_text_invalid', wake_id: 'w136-L4-Trae-会签', agent: 'Trae', reason: 'cosign_text_invalid' }]);
    makeTask(root4, '136', 'cosign', '待会签', '会签方(Trae)', {}, [], rows5);
    const s5 = status.buildStatusSnapshot(root4, { item: '136', now: NOW, checkIdentity: () => ({ alive: false, reason: 'pid_dead' }) }).tasks[0];
    assert.ok(s5.cosign_warning && s5.cosign_warning.includes('连续出现 2 次'), '末尾连续 2 次触发告警');
  });

  // 4. 只读哈希 + 生成投影 + generation + 失败隔离
  test('04 只读 5 类哈希全等；两投影生成 generation 递增；注入抛错只进 stderr+board-render.log、不写 audit、不留半截', () => {
    const root = freshDir('gen'); indexRows(root, [{ no: '133', subject: '投影测试' }]);
    makeTask(root, '133', '投影测试', '待评审', '评审方(Trae)', {}, [], [{ ts: '2026-12-23 10:00:00', event: 'dispatch', wake_id: 'w133-L1-Trae-评审', agent: 'Trae' }]);
    const before = status.computeReadonlyHashes(root, status.discoverActiveTasks(root, {}).tasks);
    const auditBefore = fs.readFileSync(path.join(root, 'dialogue', '133-投影测试', 'outbox', 'audit.jsonl'), 'utf8');
    const r1 = status.generateProjections(root, { now: NOW });
    assert.strictEqual(r1.ok, true); assert.strictEqual(r1.generation, 1); assert.strictEqual(r1.hashesUnchanged, true);
    const after = status.computeReadonlyHashes(root, status.discoverActiveTasks(root, {}).tasks);
    assert.strictEqual(status.hashesEqual(before, after), true);
    const md1 = fs.readFileSync(path.join(root, 'dialogue', 'USER_STATUS.md'), 'utf8');
    const html1 = fs.readFileSync(path.join(root, 'dialogue', 'dashboard.html'), 'utf8');
    assert.ok(md1.includes('"generation":1') && md1.includes('"generated_at"'));
    assert.ok(html1.includes('"generation":1') && html1.includes('"generated_at"'));
    // F6 非阻断观察：HTML 也展示秘书既有口径（不再只在 USER_STATUS.md 出现）
    assert.ok(md1.includes('秘书既有口径（复用 relay/secretary.js）'), 'MD 展示秘书既有口径');
    assert.ok(html1.includes('秘书既有口径（复用 relay/secretary.js）'), 'HTML 也展示秘书既有口径');
    // 渲染/查看只读：buildStatusSnapshot 不写投影、不写 audit
    const mtimeMd = fs.statSync(path.join(root, 'dialogue', 'USER_STATUS.md')).mtimeMs;
    const snapRead = status.buildStatusSnapshot(root, { now: NOW + 5000 });
    assert.strictEqual(snapRead.generation, 1);
    assert.strictEqual(fs.statSync(path.join(root, 'dialogue', 'USER_STATUS.md')).mtimeMs, mtimeMd);
    // 第二次生成 generation=2
    const r2 = status.generateProjections(root, { now: NOW + 1000 });
    assert.strictEqual(r2.ok, true); assert.strictEqual(r2.generation, 2);
    assert.ok(fs.readFileSync(path.join(root, 'dialogue', 'USER_STATUS.md'), 'utf8').includes('"generation":2'));
    // 注入抛错
    const prevMd = fs.readFileSync(path.join(root, 'dialogue', 'USER_STATUS.md'), 'utf8');
    const prevHtml = fs.readFileSync(path.join(root, 'dialogue', 'dashboard.html'), 'utf8');
    const rBad = status.generateProjections(root, { now: NOW + 2000, _injectRenderError: 'boom_render' });
    assert.strictEqual(rBad.ok, false); assert.ok(/boom_render/.test(rBad.error));
    assert.strictEqual(fs.readFileSync(path.join(root, 'dialogue', 'USER_STATUS.md'), 'utf8'), prevMd);
    assert.strictEqual(fs.readFileSync(path.join(root, 'dialogue', 'dashboard.html'), 'utf8'), prevHtml);
    assert.strictEqual(fs.readFileSync(path.join(root, 'dialogue', '133-投影测试', 'outbox', 'audit.jsonl'), 'utf8'), auditBefore, '失败不写 audit');
    const logTxt = fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'board-render.log'), 'utf8');
    assert.ok(logTxt.includes('boom_render'));
    const leftovers = fs.readdirSync(path.join(root, 'dialogue')).filter((n) => /\.tmp$/.test(n));
    assert.strictEqual(leftovers.length, 0, '无半截/临时文件');
    // patch-log 不由渲染路径写入
    assert.strictEqual(fs.existsSync(path.join(root, 'dialogue', '.scheduler', 'patch-log.jsonl')), false);
  });
  function META(obj) { return '<!-- progress-board-meta {' + obj.replace('{', '').replace('}', '') + '} -->'; }

  // 5. 锁 + 令牌 + 二次 generation 校验（旧代际不能覆盖新快照）
  test('05 并发与刷新：锁互斥/陈旧锁接管/rename 前二次 token+generation 校验拒绝旧写者', () => {
    const root = freshDir('lock'); indexRows(root, [{ no: '134', subject: '并发测试' }]);
    makeTask(root, '134', '并发测试', '待评审', '评审方(Trae)', {}, [], []);
    const t0 = NOW;
    const a = status.acquireBoardLock(root, t0, 60000);
    assert.strictEqual(a.ok, true);
    const b = status.acquireBoardLock(root, t0 + 1000, 60000);
    assert.strictEqual(b.ok, false); assert.strictEqual(b.error, 'lock_busy');
    status.releaseBoardLock(root, a.token);
    // 陈旧锁接管
    const lockPath = path.join(root, 'dialogue', '.scheduler', 'board.lock');
    write(lockPath, JSON.stringify({ pid: 999999, process_start: null, token: 'old', time: t0 }));
    const c = status.acquireBoardLock(root, t0 + 61000, 60000);
    assert.strictEqual(c.ok, true); assert.strictEqual(c.tookOverStale, true);
    assert.ok(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'board-render.log'), 'utf8').includes('lock_takeover'));
    status.releaseBoardLock(root, c.token);
    // 模拟旧代际回放：我们的 temp 已写，但另一写者已写入 gen=5 并抢了锁 → 二次校验拒绝
    const r = status.generateProjections(root, {
      now: t0 + 70000,
      _beforeRenameHook: () => {
        const newer = { schema: status.SCHEMA, generation: 5, generated_at: new Date(t0 + 70000).toISOString() };
        const metaLine = status.META_PREFIX + JSON.stringify(newer) + status.META_SUFFIX;
        fs.writeFileSync(path.join(root, 'dialogue', 'USER_STATUS.md'), metaLine + '\n# 新写者快照\n', 'utf8');
        fs.writeFileSync(path.join(root, 'dialogue', 'dashboard.html'), metaLine + '\n<html><body>新写者快照</body></html>\n', 'utf8');
        // 另一个写者已接管锁（旧 token 失效）
        fs.writeFileSync(lockPath, JSON.stringify({ pid: 88888, process_start: null, token: 'other-writer', time: t0 + 70000 }), 'utf8');
      }
    });
    assert.strictEqual(r.ok, false); assert.ok(/second_check/.test(r.error), r.error);
    const md = fs.readFileSync(path.join(root, 'dialogue', 'USER_STATUS.md'), 'utf8');
    assert.ok(md.includes('"generation":5') && md.includes('新写者快照'), '新写者快照完好');
    assert.ok(fs.readFileSync(path.join(root, 'dialogue', '.scheduler', 'board-render.log'), 'utf8').includes('second_check'));
    // temp 清理
    assert.strictEqual(fs.readdirSync(path.join(root, 'dialogue')).filter((n) => /\.tmp$/.test(n)).length, 0);
  });

  // 6. 空态 / INDEX 缺失回退 / CLI
  test('06 无活跃任务覆盖空态快照；INDEX 缺失回退 index_missing_fallback；CLI 退出码 0/2 与纯 JSON', () => {
    const root = freshDir('empty'); indexRows(root, []);
    // 先生成旧快照
    write(path.join(root, 'dialogue', 'USER_STATUS.md'), '旧红字');
    const r = status.generateProjections(root, { now: NOW });
    assert.strictEqual(r.ok, true); assert.strictEqual(r.snapshot.no_active_tasks, true); assert.ok(r.generation >= 1);
    assert.ok(fs.readFileSync(path.join(root, 'dialogue', 'USER_STATUS.md'), 'utf8').includes('当前没有活跃任务'));
    assert.ok(fs.readFileSync(path.join(root, 'dialogue', 'dashboard.html'), 'utf8').includes('当前没有活跃任务'));
    assert.ok(!fs.readFileSync(path.join(root, 'dialogue', 'USER_STATUS.md'), 'utf8').includes('旧红字'));
    const cli = cp.spawnSync(process.execPath, [path.join(ROOT, 'relay', 'status.js'), '--project', root], { encoding: 'utf8' });
    assert.strictEqual(cli.status, 0); assert.ok(cli.stdout.includes('当前没有活跃任务'));
    const cliJson = cp.spawnSync(process.execPath, [path.join(ROOT, 'relay', 'status.js'), '--project', root, '--json'], { encoding: 'utf8' });
    assert.strictEqual(cliJson.status, 0);
    const parsed = JSON.parse(cliJson.stdout);
    assert.strictEqual(parsed.no_active_tasks, true);
    const cliBad = cp.spawnSync(process.execPath, [path.join(ROOT, 'relay', 'status.js'), '--project', root, '--item', '999'], { encoding: 'utf8' });
    assert.strictEqual(cliBad.status, 2); assert.ok(cliBad.stderr.includes('未找到任务 999'));
    const cliArg = cp.spawnSync(process.execPath, [path.join(ROOT, 'relay', 'status.js'), '--nope'], { encoding: 'utf8' });
    assert.strictEqual(cliArg.status, 2);

    // INDEX 缺失回退
    const root2 = freshDir('fallback');
    makeTask(root2, '900', '回退测试', '待评审', '评审方(Trae)', {}, [], []);
    write(path.join(root2, 'dialogue', 'WAKE.md'), wakeLine('2026-12-23 10:00:00', '评审方(Trae)', '评审', '第 900 条', '待接', '待评审 / 2026-12-23 10:00', '回退测试'));
    const snap = status.buildStatusSnapshot(root2, { now: NOW });
    assert.strictEqual(snap.scope.index_missing_fallback, true);
    assert.strictEqual(snap.scope.mode, 'index_missing_fallback');
    assert.ok(snap.tasks.some((t) => t.item_no === '900'));
    const rr = status.generateProjections(root2, { now: NOW });
    assert.strictEqual(rr.ok, true);
    assert.ok(fs.readFileSync(path.join(root2, 'dialogue', 'USER_STATUS.md'), 'utf8').includes('index_missing_fallback'));
  });

  // 7. 安全转义/脱敏/不 dump stdout 全文
  test('07 安全：<script>&引号转义、key/token 脱敏、不 dump stdout 全文、UTF-8 中文路径', () => {
    const root = freshDir('安全测试');
    const stdoutSecret = 'wake_id=w135-L1-Trae-评审\n```\n# 报告\nTrae：认可 / 2026-12-23 10:00 / 依据\n正文：API_KEY=sk-abcdef1234567890 和 password=hunter2 不应出现。\n```\nTAIL_SECRET_DO_NOT_DUMP_1234567890';
    makeTask(root, '135', 'XSS测试', '待评审', '评审方(Trae)',
      { 'w135-L1-Trae-评审': { wake_id: 'w135-L1-Trae-评审', state: '完成', agent: 'Trae', role: '评审方', reason: '评审' } },
      [{ dirName: 'w135-L1-Trae-评审', started: { wake_id: 'w135-L1-Trae-评审', agent: 'Trae' }, event: { wake_id: 'w135-L1-Trae-评审', state: '完成', exit_code: 0, agent: 'Trae' }, stdout: stdoutSecret }],
      [{ seq: 1, ts: '2026-12-23 10:00:00', event: 'report_rejected', wake_id: 'w135-L1-Trae-评审', agent: 'Trae', reason: 'report_rejected', error: 'bad sk-abcdef1234567890 token=abc123456789' }],
      [{ ts: '2026-12-23 10:00:00', event: 'worker_event_consumed', ok: false, error: 'password=hunter2 Bearer abcdefghijklmnop' }]);
    // INDEX 的主题是恶意展示文本（目录名本身保持 Windows 合法）
    indexRows(root, [{ no: '135', subject: '<script>alert("x")</script>&引号' }]);
    const r = status.generateProjections(root, { now: NOW });
    assert.strictEqual(r.ok, true);
    const html = fs.readFileSync(path.join(root, 'dialogue', 'dashboard.html'), 'utf8');
    const md = fs.readFileSync(path.join(root, 'dialogue', 'USER_STATUS.md'), 'utf8');
    assert.ok(!html.includes('<script>alert("x")</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
    assert.ok(!html.includes('sk-abcdef1234567890'));
    assert.ok(!md.includes('sk-abcdef1234567890'));
    assert.ok(!html.includes('hunter2'));
    assert.ok(html.includes('[REDACTED'));
    assert.ok(!html.includes('TAIL_SECRET_DO_NOT_DUMP_1234567890'), '不 dump stdout 全文');
    assert.ok(!/<link[^>]+href=["']https?:/i.test(html) && !/<script[^>]+src=/i.test(html), '不加载外链');
  });

  // 8. F5 并发/刷新：同 token 仅投影 generation 变化被拒；真并行双进程生成无半截/旧快照不覆盖新快照；无 5 秒高频全量重写
  await testAsync('08 F5 并发与刷新：同 token 代际变化拒绝、双进程真并行、无 5 秒高频全量重写', async () => {
    const root = freshDir('f5-gen'); indexRows(root, [{ no: '137', subject: '并发' }]);
    makeTask(root, '137', '并发', '待评审', '评审方(Trae)', {}, [], []);
    status.generateProjections(root, { now: NOW });
    // 8a 同 token，仅投影 generation/generated_at 变化 → 二次校验必须拒绝且新快照完好
    const r = status.generateProjections(root, {
      now: NOW + 1000,
      _beforeRenameHook: () => {
        const newer = { schema: status.SCHEMA, generation: 5, generated_at: new Date(NOW + 1000).toISOString() };
        const metaLine = status.META_PREFIX + JSON.stringify(newer) + status.META_SUFFIX;
        fs.writeFileSync(path.join(root, 'dialogue', 'USER_STATUS.md'), metaLine + '\n# 同token新写者\n', 'utf8');
        fs.writeFileSync(path.join(root, 'dialogue', 'dashboard.html'), metaLine + '\n<html><body>同token新写者</body></html>\n', 'utf8');
        // 锁 token 不动
      }
    });
    assert.strictEqual(r.ok, false);
    assert.ok(/second_check_generation_changed/.test(r.error), '新快照同 token 变化必须命中 generation_changed：' + r.error);
    assert.ok(fs.readFileSync(path.join(root, 'dialogue', 'USER_STATUS.md'), 'utf8').includes('同token新写者'));
    assert.ok(fs.readFileSync(path.join(root, 'dialogue', 'dashboard.html'), 'utf8').includes('同token新写者'));
    assert.strictEqual(fs.readdirSync(path.join(root, 'dialogue')).filter((n) => /\.tmp$/.test(n)).length, 0);
    // 8b 真并行：两个子进程同时生成，无半截/损坏，最终为新 generation 快照，无 tmp 残留
    const script = "const s=require(" + JSON.stringify(path.join(ROOT, 'relay', 'status.js')) + ");const r=s.generateProjections(" + JSON.stringify(root) + ",{now:" + (NOW + 5000) + "});process.exit(r.ok?0:3);";
    const spawnOne = () => new Promise((resolve) => {
      const ch = cp.spawn(process.execPath, ['-e', script], { cwd: ROOT });
      let out = ''; ch.stdout.on('data', (d) => out += d); ch.stderr.on('data', (d) => out += d);
      ch.on('close', (code) => resolve({ code, out }));
    });
    const results = await Promise.all([spawnOne(), spawnOne()]);
    assert.ok(results.some((x) => x.code === 0), '至少一个并行生成成功：' + JSON.stringify(results));
    const mdP = fs.readFileSync(path.join(root, 'dialogue', 'USER_STATUS.md'), 'utf8');
    const htmlP = fs.readFileSync(path.join(root, 'dialogue', 'dashboard.html'), 'utf8');
    const mMd = /progress-board-meta (\{.*?\}) -->/.exec(mdP);
    const mHtml = /progress-board-meta (\{.*?\}) -->/.exec(htmlP);
    assert.ok(mMd && mHtml && mdP.includes('# '), '最终投影完整可解析');
    assert.strictEqual(JSON.parse(mMd[1]).generation, JSON.parse(mHtml[1]).generation, 'md/html 代际一致');
    assert.ok(JSON.parse(mMd[1]).generation >= 2, '最终为新 generation');
    assert.strictEqual(fs.readdirSync(path.join(root, 'dialogue')).filter((n) => /\.tmp$/.test(n)).length, 0, '无半截/临时文件');
    // 8c 无 5 秒高频全量重写：status.js 无定时生成；daemon 默认 interval 10s（非 5s）
    const jsSrc = fs.readFileSync(path.join(ROOT, 'relay', 'status.js'), 'utf8');
    assert.ok(!/setInterval\s*\([^)]*generateProjections/.test(jsSrc), '无定时全量重写');
    assert.ok(!/5000/.test(jsSrc), 'status.js 无 5000ms 定时');
    const dCfg = require('../relay/secretary-daemon').loadDaemonConfig(ROOT);
    assert.notStrictEqual(dCfg.intervalMs, 5000, '值班器非 5 秒/次');
  });

  console.log('\nRESULT test_user_status: ' + pass + ' passed, ' + failures.length + ' failed');
  if (failures.length) { for (const f of failures) console.error('\n[' + f.name + ']\n' + (f.error && f.error.stack || f.error)); process.exitCode = 1; }
  try { fs.rmSync(TMPBASE, { recursive: true, force: true }); } catch (_) {}
})();