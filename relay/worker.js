'use strict';
// relay/worker.js — 第117条 独立 worker（异步执行 CLI / 流日志 / 真实回复计时 / 活动期 T3 / 终止事件 / 一次性触发）
// 写者边界：worker 只写 outbox/ai-state.json 中自己 wake_id 的字段、worker 日志/事件、自己持有的全局 ai-lock；
// 不改 STATUS/内容文件/预算（后处理与扣次由调度器持锁消费时做）。
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const st = require('./ai-state');
const audit = require('./audit');
const ex = require('./executor');
const router = require('./router');
const pk = require('./packet');
const wr = require('./writer');
const sc = require('./scanner');
const sec = require('./secretary');
const dshObs = require('./dsh-observations');
const ar = require('./agent-roster');

const WORKER_EVENT_SCHEMA = 'ai-consensus-worker-event/v1';
const JOB_SCHEMA = 'ai-consensus-worker-job/v1';
const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024;

function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }
function nowMsOf(deps) { return deps && typeof deps.now === 'function' ? deps.now() : Date.now(); }

function appendLog(file, buf, maxBytes) {
  ensureDir(path.dirname(file));
  const max = maxBytes || DEFAULT_LOG_MAX_BYTES;
  let chunk = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  if (!chunk.length) return 0;
  let size = exists(file) ? fs.statSync(file).size : 0;
  if (size + chunk.length > max) {
    try { fs.renameSync(file, file + '.1'); } catch (_) { try { fs.unlinkSync(file); } catch (_) {} }
    size = 0;
  }
  if (chunk.length > max) chunk = chunk.slice(0, max);
  fs.appendFileSync(file, chunk);
  return chunk.length;
}

function writeJsonAtomic(file, obj) { audit.writeAtomic(file, JSON.stringify(obj, null, 2) + '\n'); }

function patchOwnWake(job, owner, mutator, now, opts) {
  const o = opts || {};
  return st.updateAiState(job.task_dir, { owner, task_no: job.item_no, wake_id: job.wake_id, now: now !== undefined ? now : nowMsOf(o.deps) }, (draft) => {
    let w = draft.wakes[job.wake_id];
    if (!w) {
      w = st.newWakeRecord({
        wake_id: job.wake_id, task_no: job.item_no, agent: job.agent, role: job.role || null,
        reason: job.reason || null, line_no: job.line_no !== undefined ? job.line_no : null, state: '启动中', now
      });
      draft.wakes[job.wake_id] = w;
    }
    if (st.isTerminalWake(w.state)) return { abort: true, error: 'wake_already_terminal:' + w.state };
    mutator(w, draft);
    return {};
  });
}

// 一次性触发调度器（M7）：同 wake_id 幂等、退避；写 trigger 文件，事件丢失时由下次运行/唤醒补消费，不死锁
function triggerSchedulerOnce(job, opts) {
  const o = opts || {};
  const dir = path.join(job.task_dir, 'outbox', 'scheduler-triggers');
  ensureDir(dir);
  const f = path.join(dir, job.wake_id + '.json');
  const now = o.now !== undefined ? o.now : Date.now();
  const backoffMs = o.backoffMs !== undefined ? o.backoffMs : 5000;
  if (exists(f)) {
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) {}
    if (prev && (Number(prev.attempts) || 0) >= (o.maxAttempts || 3)) return { ok: true, skipped: true, duplicate: true, reason: 'max_attempts', file: f };
    if (prev && now - Date.parse(prev.last_trigger_at || 0) < backoffMs) return { ok: true, skipped: true, duplicate: true, reason: 'backoff', file: f };
  }
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) {}
  const rec = { schema: 'ai-consensus-scheduler-trigger/v1', wake_id: job.wake_id, task_no: job.item_no, triggered_at: st.iso(now), last_trigger_at: st.iso(now), attempts: (prev && Number(prev.attempts) || 0) + 1, reason: o.reason || 'worker_finished' };
  writeJsonAtomic(f, rec);
  if (o.noSpawn || o.dryTrigger) return { ok: true, spawned: false, dry: true, file: f, attempts: rec.attempts };
  try {
    const spawnTrigger = o.spawnTrigger || ((cmd, args, opt) => spawn(cmd, args, opt));
    const trigEnv = Object.assign({}, process.env, {
      RELAY_117_ENABLED: '1', RELAY_117_ASYNC_DISPATCH: '1', RELAY_117_REPORT_CONSUME: '1'
    });
    const child = spawnTrigger(process.execPath, [path.join(__dirname, 'entry.js'), '--item', job.item_no, '--project', job.project_root, '--consume-events'], { cwd: job.project_root, detached: true, stdio: 'ignore', windowsHide: true, env: trigEnv });
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, spawned: true, file: f, pid: child && child.pid || null, attempts: rec.attempts };
  } catch (e) {
    return { ok: false, error: 'trigger_spawn_failed:' + e.message, file: f, attempts: rec.attempts };
  }
}

function appendFailure(outboxDir, rec) {
  try {
    const L = require('../lib/runtimeBugLedger');
    const root = L.rootFromOutboxDir(outboxDir);
    if (L.hookEnabled(root)) L.recordFailureHook(rec, { source: 'scheduler', component: 'worker' });
  } catch (_) {}
  try { audit.appendJsonl(path.join(outboxDir, 'failures.jsonl'), rec); return true; } catch (_) { return false; }
}

function appendAskFile(itemDir, text) {
  try {
    const f = path.join(itemDir, 'ASK.md');
    const pre = exists(f) ? fs.readFileSync(f, 'utf8') : '# ASK\n';
    const block = (pre.endsWith('\n') ? '' : '\n') + '\n## ' + audit.nowIso() + ' · 异步报告消费失败\n' + text + '\n';
    audit.writeAtomic(f, pre + block);
    return true;
  } catch (_) { return false; }
}

// 可测试 runtime：真实进程与测试都用它；deps 可注入 spawn/now/kill/pid/startTime/manualTimers
function createRuntime(job, deps) {
  const d = deps || {};
  const outboxDir = path.join(job.task_dir, 'outbox');
  const logDir = job.log_dir || path.join(outboxDir, 'workers', job.wake_id);
  const stdoutLog = job.stdout_log || path.join(logDir, 'stdout.log');
  const stderrLog = job.stderr_log || path.join(logDir, 'stderr.log');
  const eventFile = path.join(logDir, 'event.json');
  const startedFile = path.join(logDir, 'started.json');
  const heartbeatFile = path.join(logDir, 'heartbeat.json');
  const owner = 'worker-' + job.wake_id;
  const noReplyMs = job.no_reply_ms !== undefined ? job.no_reply_ms : st.DEFAULT_NO_REPLY_MS;
  const heartbeatMs = job.heartbeat_ms !== undefined ? job.heartbeat_ms : st.DEFAULT_HEARTBEAT_MS;
  const logMax = job.log_max_bytes || DEFAULT_LOG_MAX_BYTES;
  const hardTimeoutMs = job.hard_timeout_ms !== undefined ? job.hard_timeout_ms : null;
  const t3Enabled = d.t3Enabled !== undefined ? d.t3Enabled : true;
  const killImpl = d.kill || ex.killTree;

  let child = null;
  let cliPid = null;
  let started = false;
  let terminal = false;
  let finishedResolve = null;
  const finishedPromise = new Promise((res) => { finishedResolve = res; });
  let lastReplyMs = null;
  let lastHeartbeatMs = null;
  let startedMs = null;
  let artifactSnapshot = {};
  let outBytes = 0;
  let errBytes = 0;
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let t3Fired = false;
  let workerLockId = job.ai_lock_id || null;

  function now() { return nowMsOf(d); }
  function log(ev, data) {
    try { audit.createAudit(outboxDir).log(ev, Object.assign({ wake_id: job.wake_id, task_no: job.item_no, agent: job.agent }, data || {})); } catch (_) {}
  }
  function snapshotArtifacts() {
    const snap = {};
    for (const f of (job.watch_files || [])) {
      try { const s = fs.statSync(f); snap[f] = { mtimeMs: s.mtimeMs, size: s.size }; } catch (_) { snap[f] = null; }
    }
    return snap;
  }
  function markReply(atMs, kind, bytes) {
    if (terminal) return { ok: false, error: 'terminal' };
    lastReplyMs = atMs;
    const patch = { last_reply_at: st.iso(atMs), updated_at: st.iso(atMs) };
    if (kind === 'artifact') patch.last_artifact_at = st.iso(atMs);
    else patch.last_signal_at = st.iso(atMs);
    if (bytes) patch.last_signal_bytes = bytes;
    const r = patchOwnWake(job, owner, (w) => { Object.assign(w, patch); }, atMs, { deps: d });
    return r;
  }
  function checkArtifacts(atMs) {
    if (terminal) return false;
    let changed = false;
    for (const f of (job.watch_files || [])) {
      let cur = null;
      try { const s = fs.statSync(f); cur = { mtimeMs: s.mtimeMs, size: s.size }; } catch (_) { cur = null; }
      const prev = artifactSnapshot[f];
      if (JSON.stringify(prev) !== JSON.stringify(cur)) { artifactSnapshot[f] = cur; changed = true; }
    }
    if (changed) markReply(atMs, 'artifact', 0);
    return changed;
  }
  function heartbeat(atMs, force) {
    if (terminal) return { ok: false, error: 'terminal' };
    if (!force && lastHeartbeatMs !== null && atMs - lastHeartbeatMs < heartbeatMs) return { ok: true, skipped: true };
    lastHeartbeatMs = atMs;
    const patch = { last_heartbeat_at: st.iso(atMs) };
    patchOwnWake(job, owner, (w) => { Object.assign(w, patch); }, atMs, { deps: d });
    try {
      writeJsonAtomic(heartbeatFile, { wake_id: job.wake_id, pid: process.pid, last_reply_at: lastReplyMs !== null ? st.iso(lastReplyMs) : null, last_heartbeat_at: st.iso(atMs) });
    } catch (_) {}
    if (workerLockId) {
      try { st.touchAiLock(path.join(job.project_root, 'dialogue'), job.agent, workerLockId, atMs, job.lease_ms || st.DEFAULT_LEASE_MS); } catch (_) {}
    }
    return { ok: true };
  }
  function onOutput(stream, buf, atMs) {
    if (terminal) return 0;
    const t = atMs !== undefined ? atMs : now();
    const file = stream === 'stderr' ? stderrLog : stdoutLog;
    let chunk = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
    if (!chunk.length) return 0;
    let sizeBefore = exists(file) ? fs.statSync(file).size : 0;
    if (sizeBefore + chunk.length > logMax) {
      if (stream === 'stderr') stderrTruncated = true; else stdoutTruncated = true;
    }
    const n = appendLog(file, chunk, logMax);
    if (stream === 'stderr') errBytes += n; else outBytes += n;
    markReply(t, stream, n);
    return n;
  }

  function writeEvent(eventType, extra) {
    const ev = Object.assign({
      schema: WORKER_EVENT_SCHEMA, event: eventType, wake_id: job.wake_id, task_no: job.item_no, agent: job.agent,
      role: job.role || null, reason: job.reason || null,
      stdout_log: stdoutLog, stderr_log: stderrLog, stdout_bytes: outBytes, stderr_bytes: errBytes,
      stdout_truncated: stdoutTruncated, stderr_truncated: stderrTruncated,
      started_at: startedMs !== null ? st.iso(startedMs) : null, ended_at: st.iso(now()),
      created_at: st.iso(now())
    }, extra || {});
    writeJsonAtomic(eventFile, ev);
    return ev;
  }

  function finish(opts) {
    if (terminal) return { ok: false, error: 'already_terminal' };
    terminal = true;
    const o = opts || {};
    const at = o.nowMs !== undefined ? o.nowMs : now();
    const okExit = o.code === 0 && !o.timedOut && !o.error && !o.t3;
    const state = o.t3 ? '无回复待处理' : (okExit ? '完成' : '失败');
    const reason = o.t3 ? 't3_no_reply' : (o.reason || (okExit ? 'completed' : (o.error || 'cli_failed')));
    const patch = {
      state, worker_exit_code: o.code !== undefined && o.code !== null ? o.code : null,
      terminal_reason: reason, updated_at: st.iso(at), ended_at: st.iso(at)
    };
    patchOwnWake(job, owner, (w) => { Object.assign(w, patch); }, at, { deps: d });
    if (!okExit) {
      appendFailure(outboxDir, {
        ts: st.iso(at), item: job.item_no, agent: job.agent, action_type: (job.reason || 'task') + ':async',
        wake_id: job.wake_id, error: reason, error_class: o.t3 ? 'no_reply_60m' : (o.error_class || (o.timedOut ? 'timeout' : 'cli_exit')),
        stage: o.t3 ? 't3_watchdog' : 'worker', exit_code: patch.worker_exit_code, timed_out: !!o.timedOut,
        duration_ms: startedMs !== null ? Math.max(0, at - startedMs) : null,
        stdout_bytes: outBytes, stderr_bytes: errBytes, retried: false
      });
    }
    const ev = writeEvent(o.t3 ? 't3_no_reply' : 'worker_finished', {
      state, terminal_reason: reason, exit_code: patch.worker_exit_code, timed_out: !!o.timedOut,
      error: o.error || null, duration_ms: startedMs !== null ? Math.max(0, at - startedMs) : null,
      last_reply_at: lastReplyMs !== null ? st.iso(lastReplyMs) : null, no_reply_ms: noReplyMs
    });
    // F7（Trae §9.2）：子进程不再在此释放 AI busy——提前释放会造成「busy 已释放 → 他处触发点
    // 把同 agent 新任务派走 → 父进程拿到 secretary.lock 后又为同 agent 认领队列项」的双重派发窗口。
    // busy 释放统一移到父进程 consumeWorkerEvents 的 secretary.lock 临界区内（applyWorkerEvent）；
    // 父进程始终未消费时由 ai lock lease 过期接管兜底。
    let trigger = null;
    try { trigger = triggerSchedulerOnce(job, Object.assign({}, d.triggerOpts || {}, { now: at, reason })); } catch (_) {}
    log('worker_finished', { state, reason, exit_code: patch.worker_exit_code, t3: !!o.t3, terminal: true, trigger: trigger ? { ok: trigger.ok, spawned: !!trigger.spawned, skipped: !!trigger.skipped } : null });
    if (finishedResolve) finishedResolve({ ok: okExit, state, reason, event: ev, trigger });
    return { ok: okExit, state, reason, event: ev, trigger };
  }

  function tick(atMs) {
    if (terminal) return { terminal: true };
    const t = atMs !== undefined ? atMs : now();
    heartbeat(t);
    checkArtifacts(t);
    if (t3Enabled && lastReplyMs !== null && t - lastReplyMs >= noReplyMs && !t3Fired) {
      t3Fired = true;
      try { killImpl(cliPid || (child && child.pid)); } catch (_) {}
      log('watchdog_t3', { wake_id: job.wake_id, no_reply_ms: noReplyMs, last_reply_at: st.iso(lastReplyMs), checked_at: st.iso(t), action: 'alert_report_no_auto_retry' });
      return Object.assign({ t3: true }, finish({ t3: true, nowMs: t, error: 't3_no_reply' }));
    }
    if (hardTimeoutMs !== null && hardTimeoutMs > 0 && startedMs !== null && t - startedMs >= hardTimeoutMs) {
      try { killImpl(cliPid || (child && child.pid)); } catch (_) {}
      return Object.assign({ hard_timeout: true }, finish({ timedOut: true, reason: 'hard_timeout', error: 'hard_timeout', nowMs: t }));
    }
    return { terminal: false, last_reply_at: lastReplyMs !== null ? st.iso(lastReplyMs) : null };
  }

  async function start() {
    ensureDir(logDir);
    startedMs = now();
    started = true;
    artifactSnapshot = snapshotArtifacts();
    lastReplyMs = startedMs;
    lastHeartbeatMs = startedMs;
    const workerPid = d.workerPid || process.pid;
    const workerStartedAt = d.workerStartedAt || st.iso(startedMs);
    // 启动中记录
    patchOwnWake(job, owner, (w) => {
      Object.assign(w, { state: '启动中', worker_pid: workerPid, worker_started_at: workerStartedAt, started_at: st.iso(startedMs), updated_at: st.iso(startedMs) });
    }, startedMs, { deps: d });

    const spec = job.spawn_spec;
    if (!spec || spec.shell !== false || !Array.isArray(spec.args)) {
      return finish({ error: 'invalid_spawn_spec', nowMs: startedMs });
    }
    const spawnFn = d.spawn || spawn;
    try {
      const baseEnv = d.env || process.env;
      const env = spec.env ? Object.assign({}, baseEnv, spec.env) : baseEnv;
      child = spawnFn(spec.cmd, spec.args, { cwd: job.cwd || process.cwd(), shell: false, windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return finish({ error: 'spawn_failed:' + e.message, reason: 'spawn_failed', nowMs: now() });
    }
    cliPid = child && child.pid ? child.pid : null;
    // 启动确认：CLI 子进程已实际 spawn → 先 persist ai-state 再写 started ack，供调度器放锁
    const confirm = patchOwnWake(job, owner, (w) => {
      Object.assign(w, {
        state: '执行任务中', cli_started_at: st.iso(now()), startup_confirmed_at: st.iso(now()),
        worker_pid: workerPid, worker_started_at: workerStartedAt, cli_pid: cliPid,
        last_reply_at: st.iso(now()), updated_at: st.iso(now())
      });
    }, now(), { deps: d });
    if (!confirm.ok) {
      try { killImpl(cliPid || workerPid); } catch (_) {}
      return finish({ error: 'startup_persist_failed:' + confirm.error, reason: 'startup_persist_failed', nowMs: now() });
    }
    writeJsonAtomic(startedFile, { wake_id: job.wake_id, worker_pid: workerPid, worker_started_at: workerStartedAt, cli_pid: cliPid, confirmed_at: st.iso(now()), state: '执行任务中' });

    if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', (b) => onOutput('stdout', b));
    if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', (b) => onOutput('stderr', b));
    if (typeof child.on === 'function') {
      child.on('error', (err) => { if (!terminal) finish({ error: 'spawn_error:' + (err && err.message), reason: 'spawn_error', nowMs: now() }); });
      child.on('close', (code) => { if (!terminal) finish({ code, reason: code === 0 ? 'completed' : 'cli_exit', nowMs: now() }); });
    }
    try {
      if (spec.input !== undefined && spec.input !== null && child.stdin) child.stdin.end(spec.input, 'utf8');
      else if (child.stdin) child.stdin.end();
    } catch (_) {}

    // 真实进程定时器；测试可 manualTimers 跳过并手动 tick(nowMs)
    if (!d.manualTimers) {
      const tickMs = Math.max(10, Math.min(heartbeatMs, 1000));
      const timer = setInterval(() => { try { tick(now()); } catch (_) {} }, tickMs);
      if (timer.unref) timer.unref();
      d._timer = timer;
    }
    return { ok: true, started: true, wake_id: job.wake_id, cli_pid: cliPid, done: finishedPromise };
  }

  return {
    start, tick, finish, heartbeat, checkArtifacts, onOutput, now,
    get child() { return child; }, get terminal() { return terminal; }, get lastReplyMs() { return lastReplyMs; },
    get lastHeartbeatMs() { return lastHeartbeatMs; }, get startedMs() { return startedMs; },
    get paths() { return { logDir, stdoutLog, stderrLog, eventFile, startedFile, heartbeatFile }; },
    get counters() { return { outBytes, errBytes, stdoutTruncated, stderrTruncated }; },
    done: finishedPromise
  };
}

// 供测试/调度器复用：读 event / started
function readStarted(job) {
  const f = path.join(job.task_dir, 'outbox', 'workers', job.wake_id, 'started.json');
  if (!exists(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; }
}
function readEvent(job) {
  const f = path.join(job.task_dir, 'outbox', 'workers', job.wake_id, 'event.json');
  if (!exists(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; }
}

async function runWorkerProcess(jobFile) {
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  if (!job || job.schema !== JOB_SCHEMA) throw new Error('bad_worker_job_schema');
  const rt = createRuntime(job, { triggerOpts: job.trigger_opts || undefined });
  const r = await rt.start();
  if (r && r.started) await rt.done;
  return 0;
}

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (s === '--job') a.job = argv[++i];
    else a._.push(s);
  }
  return a;
}

async function main(argv) {
  const a = parseArgs(argv || []);
  if (!a.job) { console.error('[worker] --job required'); return 2; }
  try {
    await runWorkerProcess(a.job);
    return 0;
  } catch (e) {
    console.error('[worker] error: ' + (e && e.message ? e.message : e));
    return 1;
  }
}

// ===================== 调度器侧异步派发 / 消费（M1/M2/M3/M5/M7/M11/M12/M14/M15） =====================

function sleepReal(ms) { return new Promise((r) => setTimeout(r, ms)); }

function buildAsyncJob(ctx, opts) {
  const projectRoot = path.resolve(ctx.cwd || path.join(__dirname, '..'));
  const actionType = ctx.actionType || 'review_submit';
  let exp;
  let constructionAgent = ctx.constructionAgent || null;
  if (actionType === 'acceptance_submit') {
    if (ctx.phase !== '待验收') throw new Error('transition_reject:phase_reject');
    const tg = require('./test-gate');
    const curSt = exists(ctx.statusFile) ? sc.readStatus(ctx.statusFile) : { phase: ctx.phase, waiting: ctx.waiting, raw: '' };
    const ev = tg.verifyTestGateEvidence({ projectRoot, taskNo: ctx.itemNo, status: curSt, itemDir: ctx.itemDir });
    if (!ev.ok) {
      appendAskFile(ctx.itemDir, '自动测试关证据校验未通过，拒绝派发验收（' + ev.error + '）；不自动回置待测试/不自动重跑，请施工方补齐后显式将 STATUS 置回 待测试 / 等自动测试关。');
      throw new Error('test_gate_evidence_invalid:' + ev.error);
    }
    constructionAgent = constructionAgent || ar.firstWithRole(ar.loadRoster(projectRoot, { noSnapshot: true, noAlert: true }), 'builder');
    if (!constructionAgent) throw new Error('construction_agent_unresolved');
    const failWaiting = '施工方(' + constructionAgent + ')';
    exp = {
      ok: true, acceptance: true, phase: '待验收', waiting: ctx.waiting, statusText: null,
      expectedFile: '14-验收-' + ctx.agent + '.md',
      passPhase: '已归档', passWaiting: '无', passStatus: '已归档 / 无',
      failPhase: '待执行', failWaiting, failStatus: '待执行 / ' + failWaiting
    };
  } else {
    let summarizer = ctx.summarizer || null;
    if (!summarizer && actionType === 'review_submit' && ctx.isLastReviewer) {
      const S = require('./scheduler-v16');
      const stText = exists(ctx.statusFile) ? fs.readFileSync(ctx.statusFile, 'utf8') : '';
      const c11 = path.join(ctx.itemDir, '11-拍板.md');
      const roster = ar.loadRoster(projectRoot, { noSnapshot: true, noAlert: true });
      const fixedSummarizer = ctx.fixedSummarizer || ar.firstWithRole(roster, 'summarizer');
      const allowedSummarizers = ar.membersWithRole(roster, 'summarizer');
      const forbiddenSummarizers = ar.membersWithRole(roster, 'proposer').concat(ar.membersWithRole(roster, 'builder'));
      const rSm = S.resolveSummarizer({
        statusText: stText, card11Text: exists(c11) ? fs.readFileSync(c11, 'utf8') : '',
        config: { fixedSummarizer }, participants: ctx.participants || [], lastReviewer: ctx.agent, projectRoot,
        allowedSummarizers, forbiddenSummarizers
      });
      if (!rSm.ok) throw new Error('summarizer_conflict:' + (rSm.reason || rSm.error));
      summarizer = rSm.name;
    }
    exp = router.computeExpectedTransition({
      phase: ctx.phase, waiting: ctx.waiting, type: actionType, agent: ctx.agent,
      remainingReviewers: ctx.remainingReviewers, isLastReviewer: ctx.isLastReviewer,
      lastIsProposer: ctx.lastIsProposer, unsignedReviewers: ctx.unsignedReviewers,
      summarizer, constructionAgent
    });
  }
  if (!exp.ok) throw new Error('transition_reject:' + exp.error);
  const expectedFile = exp.expectedFile || ctx.expectedFile;
  const expectedStatus = exp.statusText;
  const rounds = pk.readOriginalRounds(ctx.originalFile);
  const dialogueRel = ctx.dialogueRel || ('dialogue/' + path.basename(ctx.itemDir));
  const packet = pk.buildPacket({
    projectLabel: 'stock-analyzer', dialogueRel, item: ctx.itemNo ? String(parseInt(ctx.itemNo, 10)) : '0', role: ctx.role || '评审方',
    targetAgent: ctx.agent, files: ctx.files || [], originalRounds: rounds,
    expectedFile, expectedStatus, statusOptions: exp.acceptance ? [exp.passStatus, exp.failStatus] : null,
    forbidden: ['不得写业务代码', '不得改真实 WAKE/STATUS'], format: ctx.format || '',
    template: actionType === 'cosign' ? 'cosign' : null
  });
  if (!packet.ok) throw new Error('packet_invalid:' + packet.error);
  const spec = pk.buildSpawnSpec(ctx.agent, packet.text, ctx.spawnOverrides, { projectRoot });
  if (!spec.ok) throw new Error(spec.error);
  const stat = fs.statSync(ctx.statusFile);
  let curStatusForGen = null;
  try { curStatusForGen = exists(ctx.statusFile) ? sc.readStatus(ctx.statusFile) : null; } catch (_) { curStatusForGen = null; }
  const statusObjForGen = curStatusForGen || { phase: ctx.phase, waiting: ctx.waiting, task: null, participants: null };
  const requirementGeneration = sec.currentRequirementGeneration(ctx.itemDir, statusObjForGen, expectedFile);
  return {
    exp, expectedFile, expectedStatus, packetSha: packet.sha256, spec, actionType, constructionAgent,
    statusHashAtDispatch: audit.sha256(fs.readFileSync(ctx.statusFile)), statusMtimeAtDispatch: stat.mtimeMs,
    phaseBefore: curStatusForGen ? curStatusForGen.phase : ctx.phase,
    waitingBefore: curStatusForGen ? curStatusForGen.waiting : ctx.waiting,
    requirementGeneration,
    transitionCtx: {
      remainingReviewers: ctx.remainingReviewers, isLastReviewer: ctx.isLastReviewer,
      lastIsProposer: ctx.lastIsProposer, unsignedReviewers: ctx.unsignedReviewers,
      summarizer: ctx.summarizer || null
    },
    cosignBoundHash: actionType === 'cosign' ? wr.cosignBindingHash(fs.readFileSync(path.join(ctx.itemDir, '07-最终方案.md'))) : null,
    requiredNames: ctx.requiredReviewers || null
  };
}

function writeFailureAsync(outboxDir, rec) {
  try {
    const L = require('../lib/runtimeBugLedger');
    const root = L.rootFromOutboxDir(outboxDir);
    if (L.hookEnabled(root)) L.recordFailureHook(rec, { source: 'scheduler', component: 'worker' });
  } catch (_) {}
  try { audit.appendJsonl(path.join(outboxDir, 'failures.jsonl'), rec); return true; } catch (_) { return false; }
}

function finalizeWakeForJob(job, state, note) {
  if (job.skip_wake_row || job.line_no === null || job.line_no === undefined) return { ok: true, skipped: true };
  const wakeFile = job.wake_file || path.join(job.project_root, 'dialogue', 'WAKE.md');
  const dialogueDir = path.dirname(wakeFile);
  const lock = router.acquireWakeLock(dialogueDir, 'secretary-' + process.pid);
  if (!lock.ok) return { ok: false, error: 'wake_lock_busy' };
  try {
    if (!exists(wakeFile)) return { ok: false, error: 'wake_missing' };
    const text = fs.readFileSync(wakeFile, 'utf8');
    const rows = sc.parseWake(text);
    let row = rows.find((r) => r.ok && r.lineNo === job.line_no) || null;
    if (!row) row = rows.find((r) => r.ok && (String(r.note || '') + ' ' + String(r.claimInfo || '')).includes('wake_id=' + job.wake_id)) || null;
    if (!row) return { ok: false, error: 'wake_row_not_found' };
    if (sc.isTerminal(row.state) && row.state !== '派发中') return { ok: true, skipped: true, state: row.state };
    const upd = router.setWakeState(text, row.lineNo, state, note);
    if (!upd.ok) return { ok: false, error: upd.error };
    audit.writeAtomic(wakeFile, upd.text);
    return { ok: true, lineNo: row.lineNo, state };
  } finally {
    router.releaseWakeLock(dialogueDir, 'secretary-' + process.pid);
  }
}

function updateAiWake(job, owner, mutator, now) {
  return st.updateAiState(job.task_dir, { owner, task_no: job.item_no, wake_id: job.wake_id, now: now !== undefined ? now : Date.now() }, (draft) => {
    const w = draft.wakes[job.wake_id];
    if (!w) return { abort: true, error: 'wake_not_found' };
    mutator(w, draft);
    return {};
  });
}

// 派发前：全局互斥锁 + ai-state 幂等检查 + WAKE claim + job 落盘 + 启 worker + 等启动确认（默认 15s）
async function dispatchAsync(ctx, opts) {
  const o = opts || {};
  const projectRoot = path.resolve(ctx.cwd || o.projectRoot || path.join(__dirname, '..'));
  const dialogueDir = ctx.dialogueDir;
  const itemDir = ctx.itemDir;
  const outboxDir = ctx.outboxDir;
  const wakeFile = ctx.wakeFile || path.join(dialogueDir, 'WAKE.md');
  const statusFile = ctx.statusFile || path.join(itemDir, 'STATUS.md');
  const auditObj = ctx.audit || audit.createAudit(outboxDir);
  const owner = (ctx.owner || 'relay') + '-' + process.pid;
  const nowD = ctx.now ? new Date(ctx.now) : new Date();
  const sw = o.switches || st.resolveSwitches(o.switchesCfg || {});
  const wakeId = ctx.wake_id || st.makeWakeId({ task_no: ctx.itemNo, agent: ctx.agent, reason: ctx.reason, line_no: ctx.wakeLineNo, implicit: !!ctx.implicit });

  // 1) 幂等：ai-state 已有该 wake_id（无论非终态或终态）→ 不重复启动/不重复扣次
  let ai;
  try { ai = st.loadAiState(itemDir, ctx.itemNo); } catch (e) { return { ok: false, error: e.message, wake_id: wakeId }; }
  if (ai.wakes[wakeId]) {
    const rec = ai.wakes[wakeId];
    auditObj.log('dispatch_duplicate_skip', { wake_id: wakeId, state: rec.state, agent: ctx.agent });
    return { ok: true, duplicate: true, dispatched: false, wake_id: wakeId, state: rec.state };
  }
  const stop = router.checkStop(dialogueDir, itemDir);
  if (stop.stop) return { ok: false, stopped: true, error: 'STOP_present', wake_id: wakeId };

  // 2) 第123条：次数硬门取消，仅保留 60 秒冷却语义（STOP 已在上面检查；安全阀/闸门另在消费/认领处）
  let budget;
  try { budget = audit.loadBudget(outboxDir); } catch (e) { return { ok: false, error: 'budget_load_failed:' + e.message, wake_id: wakeId }; }
  const bc = audit.canCall(budget, ctx.cfg, ctx.agent, nowD);
  if (!bc.allowed) {
    auditObj.log('cooldown_block', { agent: ctx.agent, blockedBy: bc.blockedBy, wake_id: wakeId });
    return { ok: false, error: 'cooldown60s', blockedBy: bc.blockedBy, wake_id: wakeId };
  }

  // 3) 准备 transition/packet/spawn spec（不启动真实 CLI 之外的东西；测试注入假 CLI）
  let prep;
  try { prep = buildAsyncJob(ctx, o); } catch (e) { return { ok: false, error: e.message, wake_id: wakeId }; }
  if (o.specOverride) prep.spec = Object.assign({}, prep.spec, o.specOverride, { shell: false });

  // 4) 全局互斥锁（M2）：同一 AI 同时仅一个执行中；忙→排队/提示，不抢占不双开
  const lock = st.acquireAiLock(dialogueDir, {
    agent: ctx.agent, task_no: ctx.itemNo, wake_id: wakeId,
    worker_pid: null, worker_started_at: null
  }, { now: nowD.getTime(), leaseMs: o.leaseMs });
  if (!lock.ok) {
    auditObj.log('dispatch_ai_lock_blocked', { wake_id: wakeId, agent: ctx.agent, error: lock.error, pending: !!lock.pending });
    return { ok: false, error: lock.error, queued: lock.error === 'ai_lock_busy', pending: !!lock.pending, holder: lock.holder || null, wake_id: wakeId };
  }
  const lockId = lock.lock.lock_id;

  // 5) 认领 WAKE 行（仅调度器写 state；备注带 wake_id 供投影/回收核对）
  let claim = null;
  if (!ctx.skipWakeRow) {
    claim = router.claimWakeRow(ctx, wakeFile, { item: ctx.item, reason: ctx.reason, agent: ctx.agent }, owner, nowD, { noteAppend: 'wake_id=' + wakeId });
    if (!claim.ok) {
      st.releaseAiLock(dialogueDir, ctx.agent, lockId);
      return { ok: false, error: claim.error, wake_id: wakeId };
    }
  }

  // 6) ai-state 排队→启动中（调度器在任务实例锁内写）
  const init = st.updateAiState(itemDir, { owner: 'scheduler-' + process.pid, task_no: ctx.itemNo, wake_id: wakeId, now: nowD }, (draft) => {
    draft.wakes[wakeId] = st.newWakeRecord({
      wake_id: wakeId, task_no: ctx.itemNo, agent: ctx.agent, role: ctx.role || null, reason: ctx.reason || null,
      line_no: claim ? claim.lineNo : null, state: '启动中', started_at: st.iso(nowD), now: nowD.getTime(),
      implicit: !!ctx.implicit
    });
    draft.wakes[wakeId].dispatch_lock_id = lockId;
    draft.wakes[wakeId].action_type = prep.actionType;
    return {};
  });
  if (!init.ok) {
    st.releaseAiLock(dialogueDir, ctx.agent, lockId);
    return { ok: false, error: init.error || 'ai_state_write_failed', wake_id: wakeId };
  }

  // 7) 写 job 文件
  const jobDir = path.join(outboxDir, 'jobs');
  ensureDir(jobDir);
  const jobFile = path.join(jobDir, wakeId + '.json');
  const startupTimeoutMs = o.startupTimeoutMs !== undefined ? o.startupTimeoutMs : st.DEFAULT_STARTUP_TIMEOUT_MS;
  const job = {
    schema: JOB_SCHEMA, project_root: projectRoot, task_dir: itemDir, item_no: ctx.itemNo, item_label: ctx.item,
    wake_id: wakeId, agent: ctx.agent, role: ctx.role || null, reason: ctx.reason || null,
    line_no: claim ? claim.lineNo : null, skip_wake_row: !!ctx.skipWakeRow,
    action_type: prep.actionType, expected_file: prep.expectedFile, exp: prep.exp,
    phase_before: prep.phaseBefore, waiting_before: prep.waitingBefore,
    requirement_generation: prep.requirementGeneration,
    transition_ctx: prep.transitionCtx,
    status_file: statusFile, wake_file: wakeFile, original_file: ctx.originalFile,
    status_sha256_at_dispatch: prep.statusHashAtDispatch, status_mtime_at_dispatch: prep.statusMtimeAtDispatch,
    cli_name: prep.spec.cliName, event_name: ctx.eventName || null,
    spawn_spec: { cmd: prep.spec.cmd, args: prep.spec.args, env: prep.spec.env, input: prep.spec.input, shell: false },
    cwd: ctx.cwd || projectRoot,
    watch_files: (ctx.triggerFiles || []).slice(),
    no_reply_ms: o.noReplyMs !== undefined ? o.noReplyMs : st.DEFAULT_NO_REPLY_MS,
    heartbeat_ms: o.heartbeatMs !== undefined ? o.heartbeatMs : st.DEFAULT_HEARTBEAT_MS,
    startup_timeout_ms: startupTimeoutMs,
    hard_timeout_ms: o.hardTimeoutMs !== undefined ? o.hardTimeoutMs : null,
    log_max_bytes: o.logMaxBytes || DEFAULT_LOG_MAX_BYTES,
    ai_lock_id: lockId, lease_ms: o.leaseMs || st.DEFAULT_LEASE_MS,
    construction_agent: ctx.constructionAgent || prep.constructionAgent || null,
    cosign_bound_hash: prep.cosignBoundHash || null,
    required_names: prep.requiredNames || null,
    trigger_opts: o.triggerOpts || undefined
  };
  writeJsonAtomic(jobFile, job);

  // 8) 启动独立 worker（detached；不占任务实例锁等待 CLI）
  let workerPid = null;
  let exitedEarly = null;
  const spawnWorker = o.spawnWorker || ((file) => spawn(process.execPath, [path.join(__dirname, 'worker.js'), '--job', file], { cwd: projectRoot, detached: true, stdio: 'ignore', windowsHide: true }));
  let workerChild;
  try { workerChild = spawnWorker(jobFile, job); } catch (e) { exitedEarly = 'spawn_failed:' + e.message; }
  if (workerChild && typeof workerChild.on === 'function') {
    workerChild.on('exit', (code) => { exitedEarly = code; });
  }
  workerPid = workerChild && workerChild.pid ? workerChild.pid : null;
  // 第121条 M10：worker 注册表记录实际启动与句柄（registered→spawned/failed）
  let regRec = null;
  try {
    const S = require('./scheduler-v16');
    regRec = S.registerWorker(projectRoot, itemDir, { task_no: job.item_no, wake_id: wakeId, agent: ctx.agent, cli: job.cli_name, worker_job_id: job.worker_job_id || null, worker_pid: workerPid, job_file: path.relative(itemDir, jobFile) });
    if (workerPid && !exitedEarly) S.updateWorkerRecord(projectRoot, itemDir, regRec.record_id, { spawn_state: 'spawned', worker_pid: workerPid });
    else if (exitedEarly) S.updateWorkerRecord(projectRoot, itemDir, regRec.record_id, { spawn_state: 'failed', spawn_error: String(exitedEarly) });
  } catch (_) {}
  if (workerChild && typeof workerChild.unref === 'function') { try { workerChild.unref(); } catch (_) {} }
  if (o.onWorkerSpawned) { try { o.onWorkerSpawned({ job, jobFile, workerPid, workerChild }); } catch (_) {} }

  // 9) 等启动确认：ai-state=执行任务中 且 cli_started_at 已落盘（或 started.json）
  const pollMs = o.pollIntervalMs !== undefined ? o.pollIntervalMs : 50;
  const t0 = Date.now();
  const deadline = t0 + startupTimeoutMs;
  let confirmed = null;
  while (true) {
    if (readStarted(job)) {
      try {
        const cur = st.loadAiState(itemDir, ctx.itemNo);
        // started.json 仅在 worker 先持久化「执行任务中 + cli_started_at」之后才写；即便 worker 已很快完成也视为启动确认成立
        if (cur.wakes[wakeId] && cur.wakes[wakeId].cli_started_at) { confirmed = cur.wakes[wakeId]; break; }
      } catch (_) {}
    }
    if (exitedEarly !== null && exitedEarly !== undefined) break;
    if (Date.now() >= deadline) break;
    if (o.pollIntervalMs === 0) break;
    await sleepReal(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }

  if (!confirmed) {
    // 启动确认超时/失败：回收 worker/进程树；不扣预算；不自动重派
    const cur = (() => { try { return st.loadAiState(itemDir, ctx.itemNo).wakes[wakeId]; } catch (_) { return null; } })();
    const killImpl = o.kill || ex.killTree;
    const pidToKill = (cur && cur.worker_pid) || workerPid;
    if (pidToKill) {
      const ident = st.checkProcessIdentity(pidToKill, cur && cur.worker_started_at, { pidAlive: o.pidAlive, startTime: o.startTime });
      if (ident.alive !== false) { try { killImpl(pidToKill); } catch (_) {} }
    }
    const reason = exitedEarly !== null && exitedEarly !== undefined ? 'worker_exited_before_start' : 'startup_timeout';
    const at = Date.now();
    st.updateAiState(itemDir, { owner: 'scheduler-' + process.pid, task_no: ctx.itemNo, wake_id: wakeId, now: at }, (draft) => {
      const w = draft.wakes[wakeId];
      if (w) { w.state = '失败'; w.terminal_reason = reason; w.updated_at = st.iso(at); w.ended_at = st.iso(at); w.event_consumed_at = st.iso(at); }
      return {};
    });
    writeFailureAsync(outboxDir, { ts: st.iso(at), item: ctx.itemNo, agent: ctx.agent, action_type: prep.actionType + ':async_dispatch', wake_id: wakeId, error: reason, error_class: 'startup_timeout', stage: 'startup_confirm', startup_timeout_ms: startupTimeoutMs, exit_code: exitedEarly, retried: false });
    st.releaseAiLock(dialogueDir, ctx.agent, lockId);
    finalizeWakeForJob(job, '失败', '【失败】' + reason + '（未确认CLI启动，不扣次，不自动重派）wake_id=' + wakeId);
    auditObj.log('stop', { reason, wake_id: wakeId, agent: ctx.agent });
    return { ok: false, error: reason, wake_id: wakeId, no_budget_deduct: true };
  }

  // 10) 确认已启动：ai-state 已由 worker 先持久化（state=执行任务中/cli_started_at）；
  //     调度器记 dispatch 审计后返回，runTask finally 释放任务实例锁（启动确认成功后先落 ai-state 再放锁）
  auditObj.log('dispatch', {
    wake_id: wakeId, agent: ctx.agent, role: ctx.role || null, reason: ctx.reason || null, line_no: claim ? claim.lineNo : null,
    implicit: !!ctx.implicit, mode: 'async', worker_pid: confirmed.worker_pid || workerPid, cli_pid: confirmed.cli_pid || null,
    startup_confirmed_at: confirmed.startup_confirmed_at || null, job_file: jobFile, ai_lock_id: lockId
  });
  return { ok: true, dispatched: true, async: true, wake_id: wakeId, worker_pid: confirmed.worker_pid || workerPid, cli_pid: confirmed.cli_pid || null, state: confirmed.state, line_no: claim ? claim.lineNo : null, jobFile };
}

function deductBudgetOnce(job, event, opts) {
  const o = opts || {};
  const outboxDir = path.join(job.task_dir, 'outbox');
  let cur = null;
  try { cur = st.loadAiState(job.task_dir, job.item_no).wakes[job.wake_id]; } catch (_) {}
  if (!cur || !cur.cli_started_at) return { deducted: false, reason: 'cli_not_started' };
  if (cur.budget_deducted_at) return { deducted: false, reason: 'already_deducted' };
  const endMs = event && event.ended_at ? Date.parse(event.ended_at) : Date.now();
  try {
    const budget = audit.loadBudget(outboxDir);
    audit.recordConsume(budget, job.agent, new Date(Number.isNaN(endMs) ? Date.now() : endMs), {
      failed: !!(event.exit_code !== 0 || event.event === 't3_no_reply' || event.timed_out),
      durationMs: event.duration_ms !== undefined ? event.duration_ms : null
    });
    audit.saveBudget(outboxDir, budget);
  } catch (e) { return { deducted: false, reason: 'budget_save_failed:' + e.message }; }
  const at = Number.isNaN(endMs) ? Date.now() : endMs;
  const r = updateAiWake(job, 'consume-' + job.wake_id, (w) => { w.budget_deducted_at = st.iso(at); }, at);
  if (!r.ok) return { deducted: true, marked: false, error: r.error };
  return { deducted: true };
}

// 第123条：异步 CLI 调用也写 outbox/usage.jsonl 权威明细；按 call_id 单条去重；缺值写不可得、不写 0；写失败不阻断。
function recordWorkerUsageOnce(job, task, event, opts) {
  const outboxDir = path.join(task.itemDir, 'outbox');
  const cli = job.cli_name || 'cli';
  let cur = null;
  try { cur = st.loadAiState(task.itemDir, job.item_no).wakes[job.wake_id]; } catch (_) {}
  const startedAt = cur && cur.cli_started_at ? Date.parse(cur.cli_started_at) : Date.parse(event.started_at || '') || null;
  const endedAt = event.ended_at ? Date.parse(event.ended_at) : (opts && opts.now ? Number(opts.now) : Date.now());
  const callId = (cli === 'dsh' ? 'dsh-' : (cli + '-')) + audit.sha256([
    String(job.item_no), String(job.wake_id), String(startedAt || ''), String(endedAt || '')
  ].join('|')).slice(0, 24);
  try {
    const rows = audit.readUsage(outboxDir);
    if (rows.some((r) => r && r.call_id === callId)) return { ok: true, skipped: true, call_id: callId };
  } catch (_) {}
  const U = audit.TOKEN_UNAVAILABLE;
  let obs = null;
  if (cli === 'dsh') {
    try {
      const ob = dshObs.observeDshCall({
        outboxDir, cwd: job.cwd || job.project_root,
        startedAt: startedAt || endedAt, endedAt,
        callId, sessionRoot: job.dsh_session_root, now: endedAt
      });
      obs = ob && ob.record ? ob.record : null;
    } catch (_) {}
  }
  let stdout = '';
  try { if (event.stdout_log && exists(event.stdout_log)) stdout = fs.readFileSync(event.stdout_log, 'utf8'); } catch (_) {}
  const selfUsage = cli === 'traecli' ? ex.parseTraecliUsage(stdout) : null;
  let rec;
  const common = {
    call_id: callId, task_no: String(job.item_no), wake_id: job.wake_id, agent: job.agent,
    role: job.role || null, cli, exit_code: event.exit_code !== undefined ? event.exit_code : null,
    status: event.exit_code === 0 && !event.timed_out ? 'ok' : (event.timed_out ? 'timeout' : 'failed'),
    timed_out: !!event.timed_out, duration_ms: event.duration_ms !== undefined ? event.duration_ms : null
  };
  if (cli === 'dsh') {
    const obsOk = !!(obs && obs.session_found && obs.status !== 'error');
    rec = Object.assign({}, common, {
      input_tokens: U, // dsh 缺 input_tokens 不得用 total 反推
      output_tokens: obsOk && obs.output_tokens !== undefined ? obs.output_tokens : U,
      cache_read_tokens: obsOk && obs.final_cache_read_tokens !== undefined ? obs.final_cache_read_tokens : U,
      total_tokens: obsOk && obs.final_total_tokens !== undefined ? obs.final_total_tokens : U,
      usage_source: obsOk ? 'actual' : 'unavailable', source: obsOk ? 'actual' : 'unavailable',
      note: 'dsh_observation(async); input_tokens unavailable (not back-solved from total)'
    });
  } else if (selfUsage) {
    rec = Object.assign({}, common, {
      input_tokens: selfUsage.input_tokens, output_tokens: selfUsage.output_tokens,
      cache_read_tokens: selfUsage.cache_read_tokens !== undefined ? selfUsage.cache_read_tokens : U,
      total_tokens: selfUsage.total_tokens !== undefined ? selfUsage.total_tokens : U,
      usage_source: 'actual', source: 'actual', note: 'cli_self_report(async)'
    });
  } else {
    rec = Object.assign({}, common, {
      input_tokens: U, output_tokens: U, cache_read_tokens: U, total_tokens: U,
      usage_source: 'unavailable', source: 'unavailable', note: 'cli_usage_unavailable(async)'
    });
  }
  try {
    audit.writeUsageMerged(outboxDir, rec);
    return { ok: true, call_id: callId };
  } catch (e) {
    try { audit.appendJsonl(path.join(outboxDir, 'audit.jsonl'), { ts: audit.nowIso(), event: 'usage_write_failed', call_id: callId, wake_id: job.wake_id, error: e && e.message ? e.message : String(e) }); } catch (_) {}
    return { ok: false, call_id: callId, error: e && e.message ? e.message : String(e) };
  }
}

function markEventConsumed(job, now) {
  return updateAiWake(job, 'consume-' + job.wake_id, (w) => { w.event_consumed_at = st.iso(now); w.updated_at = st.iso(now); }, now);
}

// F7（07 §三5 / Trae §9.2）：AI busy 释放统一发生在父进程全局 secretary.lock 临界区内。
// 成功消费路径在 claimOnce 内先释放再认领；非成功终态分支经本 helper 释放（同样持全局锁），
// 保证「释放 busy」与任何后续同 agent 派发/认领串行化，消除双重派发窗口。
function releaseBusyInLock(projectRoot, job) {
  if (!job || !job.ai_lock_id) return { ok: true, skipped: true, locked: true };
  const S = require('./scheduler-v16');
  const rel = () => { try { return st.releaseAiLock(path.join(projectRoot, 'dialogue'), job.agent, job.ai_lock_id); } catch (_) { return { ok: false }; } };
  const locked = S.withSecretaryLock(projectRoot, 'worker-release-busy:' + job.wake_id, rel, { leaseMs: 5 * 60 * 1000 });
  return locked.ok === false
    ? { ok: false, reason: locked.error || 'secretary_lock_busy', locked: false, retry_at: 'next_trigger_point' }
    : Object.assign({ locked: true }, locked);
}

function eventKeyFor(job, event) {
  return [job.item_no, job.agent, job.wake_id, 'trigger=cli', (job.reason || 'async')].join('|');
}

// ---------- 第130条 S2：同阶段需求代际 rebase 判定 ----------
const REBASE_TERMINAL_PHASES = ['已归档', '待拍板', '暂停', '已完成', '已废弃'];
function roleWordForAction(actionType, resultType) {
  const rt = String(resultType || '');
  if (/验收/.test(rt)) return '验收方';
  if (/汇总/.test(rt)) return '汇总方';
  if (/评审|会签/.test(rt)) return '评审方';
  const map = { acceptance_submit: '验收方', review_submit: '评审方', summary_submit: '汇总方', cosign: '评审方' };
  return map[actionType] || null;
}
function waitingNeedsAgent(waiting, agent, actionType, resultType) {
  const w = String(waiting || '');
  if (!agent) return false;
  const roleWord = roleWordForAction(actionType, resultType);
  if (!roleWord) return false;
  if (w.includes('用户') && !w.includes(roleWord)) return false;
  if (!w.includes(roleWord)) return false;
  const names = [];
  const re = new RegExp(roleWord + '\\(([^)]*)\\)', 'g');
  let m;
  while ((m = re.exec(w))) {
    for (const n of m[1].split(/[,，、]/)) { const t = n.trim(); if (t) names.push(t); }
  }
  if (names.length) return names.includes(agent);
  // 等待项只有角色词没有括号名单时，退化为要求包含 agent 名
  return w.includes(agent);
}
function canRebaseSamePhase(job, currentStatus, resultType, reportOrGen) {
  const j = job || {};
  const cs = currentStatus || null;
  if (!cs || !cs.phase) return false;
  if (!j.phase_before || cs.phase !== j.phase_before) return false;
  if (REBASE_TERMINAL_PHASES.includes(cs.phase)) return false;
  if (!waitingNeedsAgent(cs.waiting, j.agent, j.action_type, resultType)) return false;
  if (!j.requirement_generation) return false;
  // 派发时等待项必须与当前 STATUS 等待项一致（等待项 ID/代次变化 → 不放行）
  if (String(j.waiting_before || '') !== String(cs.waiting || '')) return false;
  let curGen;
  try { curGen = sec.currentRequirementGeneration(j.task_dir, cs, j.expected_file); } catch (_) { return false; }
  if (j.requirement_generation !== curGen) return false;
  // 派发时保存的代际必须同时等于以 job 自身等待项快照重算的值，防 job 等待项被改而代际未变造成的误放行
  try {
    const parts = sec.requirementPartsFor(j.task_dir, cs, j.expected_file);
    const genFromJob = sec.computeRequirementGeneration(Object.assign({}, parts, { phase_before: j.phase_before, waiting_before: j.waiting_before }));
    if (j.requirement_generation !== genFromJob) return false;
  } catch (_) { return false; }
  let reportGen = null;
  if (typeof reportOrGen === 'string') reportGen = reportOrGen;
  else if (reportOrGen && typeof reportOrGen === 'object') reportGen = reportOrGen.requirement_generation;
  if (reportGen !== undefined && reportGen !== null && reportGen !== curGen) return false;
  return true;
}
function recomputeExpForRebase(job, currentStatus, parsedStatus) {
  if (!currentStatus) return job.exp;
  if (job.action_type === 'acceptance_submit') {
    const e = job.exp || {};
    const pass = { phase: e.passPhase, waiting: e.passWaiting, statusText: e.passStatus, expectedFile: job.expected_file };
    const fail = { phase: e.failPhase, waiting: e.failWaiting, statusText: e.failStatus, expectedFile: job.expected_file };
    if (parsedStatus === e.passStatus) return pass;
    if (parsedStatus === e.failStatus) return fail;
    return job.exp;
  }
  const tc = job.transition_ctx || {};
  try {
    const exp2 = router.computeExpectedTransition({
      phase: currentStatus.phase, waiting: currentStatus.waiting,
      type: job.action_type, agent: job.agent,
      remainingReviewers: tc.remainingReviewers, isLastReviewer: tc.isLastReviewer,
      lastIsProposer: tc.lastIsProposer, unsignedReviewers: tc.unsignedReviewers,
      summarizer: tc.summarizer, constructionAgent: job.construction_agent
    });
    return exp2 && exp2.ok ? exp2 : job.exp;
  } catch (_) { return job.exp; }
}

// ---------- 第130条 S1：同 wake 单次格式返修 ----------
function preserveRoundFile(outboxDir, wakeId, round, content) {
  try {
    const dir = path.join(outboxDir, 'reports', 'format-retry');
    ensureDir(dir);
    const f = path.join(dir, wakeId + '-' + round + '.txt');
    fs.writeFileSync(f, String(content == null ? '' : content), 'utf8');
    return 'outbox/reports/format-retry/' + wakeId + '-' + round + '.txt';
  } catch (_) { return null; }
}
function buildFormatRetryPrompt(job, firstRoundText) {
  const exp = job.exp || {};
  let statusLine;
  if (exp.acceptance) statusLine = '从以下两个状态中原样二选一填写 STATUS 行：' + exp.passStatus + ' 或 ' + exp.failStatus;
  else statusLine = exp.statusText || '';
  return [
    '你上一轮回复缺少开头的 FILE/STATUS 标记块，导致无法验收。请原样保留第一轮完整正文，只在整段回复的最开头补下面两行，禁止改写、删减正文，禁止把标记块放在末尾。',
    '第一行：FILE: ' + job.expected_file,
    '第二行：STATUS: ' + statusLine,
    '第一轮原文如下（引用边界内即需原样保留的正文）：',
    '<<<FIRST_ROUND_START>>>',
    String(firstRoundText == null ? '' : firstRoundText),
    '<<<FIRST_ROUND_END>>>'
  ].join('\n');
}
function performFormatRetry(job, task, outboxDir, firstRoundText, log) {
  const jobFile = path.join(outboxDir, 'jobs', job.wake_id + '.json');
  let curRec = null;
  try { curRec = st.loadAiState(task.itemDir, task.item_no).wakes[job.wake_id]; } catch (_) {}
  if (job.format_retry_attempted || (curRec && curRec.format_retry_attempted)) {
    return { attempted: false, reentry: true, ok: false };
  }
  job.format_retry_attempted = true;
  job.format_retry_attempted_at = st.iso(Date.now());
  try { writeJsonAtomic(jobFile, job); } catch (_) {}
  updateAiWake(job, 'format-retry-' + job.wake_id, (w) => {
    w.format_retry_attempted = true;
    w.format_retry_attempted_at = st.iso(Date.now());
  });
  const round1Path = preserveRoundFile(outboxDir, job.wake_id, 'attempt1', firstRoundText);
  const prompt = buildFormatRetryPrompt(job, firstRoundText);
  const promptSha = audit.sha256(prompt);
  log('format_retry_attempted', { round1_path: round1Path, prompt_sha256: promptSha, double_cost: true, sub_attempt: 1 });
  log('format_retry_cost_warning', { wake_id: job.wake_id, agent: job.agent, prompt_sha256: promptSha, round1_bytes: Buffer.byteLength(String(firstRoundText || ''), 'utf8'), note: 'S1 格式返修真实 token 双耗观测（预算只扣一次）' });
  const spec = job.spawn_spec || null;
  if (!spec || !spec.cmd) return { attempted: true, ok: false, error: 'no_spawn_spec', round1Path, promptSha };
  let res;
  try {
    res = spawnSync(spec.cmd, Array.isArray(spec.args) ? spec.args : [], {
      cwd: job.cwd || job.project_root,
      env: Object.assign({}, process.env, spec.env || {}),
      input: prompt,
      encoding: 'utf8',
      timeout: job.hard_timeout_ms || 120000,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true
    });
  } catch (e) {
    return { attempted: true, ok: false, error: 'spawn_exception:' + (e && e.message ? e.message : String(e)), round1Path, promptSha };
  }
  const raw2 = res && res.stdout !== undefined && res.stdout !== null ? String(res.stdout) : '';
  const round2Path = preserveRoundFile(outboxDir, job.wake_id, 'attempt2', raw2 + (res && res.stderr ? '\n--- STDERR ---\n' + res.stderr : ''));
  if (!res || res.error || res.status !== 0) {
    return { attempted: true, ok: false, error: 'spawn_failed:' + ((res && res.error && res.error.message) || ('exit=' + (res && res.status))), round1Path, round2Path, promptSha };
  }
  const ex2 = wr.extractFinalText(job.cli_name, raw2, { eventName: job.event_name });
  if (!ex2.ok) return { attempted: true, ok: false, error: 'extract:' + ex2.error, round1Path, round2Path, promptSha };
  const parsed2 = wr.parseFileBlocks(ex2.text);
  if (!parsed2.ok) return { attempted: true, ok: false, error: parsed2.error, round1Path, round2Path, promptSha, extracted: ex2 };
  return { attempted: true, ok: true, parsed: parsed2, extracted: ex2, stdout: raw2, round1Path, round2Path, promptSha };
}
function preserveSupersededReport(outboxDir, wakeId, rawText) {
  try {
    const dir = path.join(outboxDir, 'reports', 'superseded');
    ensureDir(dir);
    const f = path.join(dir, wakeId + '-report.txt');
    fs.writeFileSync(f, String(rawText == null ? '' : rawText), 'utf8');
    return 'outbox/reports/superseded/' + wakeId + '-report.txt';
  } catch (_) { return null; }
}

// 消费单个 worker 事件：扣次只一次、后处理只一次、重复回调 duplicate_ack、T3 后迟到丢弃
function applyWorkerEvent(projectRoot, task, job, event, opts, auditObj, seqBox) {
  const o = opts || {};
  const outboxDir = path.join(task.itemDir, 'outbox');
  const now = o.now !== undefined ? o.now : Date.now();
  const log = (ev, data) => sec.logEvent(outboxDir, auditObj, ev, Object.assign({ wake_id: job.wake_id, agent: job.agent }, data || {}), seqBox);
  let ai;
  try { ai = st.loadAiState(task.itemDir, task.itemNo); } catch (e) { log('report_rejected', { error_code: 'ai_state_corrupt', error: e.message }); return { ok: false, error: 'ai_state_corrupt' }; }
  const rec = ai.wakes[job.wake_id];
  if (!rec) { log('report_rejected', { error_code: 'wake_not_found', event: event.event }); return { ok: false, error: 'wake_not_found' }; }
  if (rec.event_consumed_at) {
    log('duplicate_ack', { event: event.event, reason: 'worker_event_already_consumed', consumed_at: rec.event_consumed_at });
    releaseBusyInLock(projectRoot, job);
    return { ok: true, duplicate: true };
  }
  const evType = event.event || 'worker_finished';
  const wakeNoteSuffix = ' wake_id=' + job.wake_id;
  // 第123条：先合并 dsh 观测/解析并记录 usage；写失败不阻断事件消费
  try { recordWorkerUsageOnce(job, task, event, { now }); } catch (_) {}

  if (evType === 't3_no_reply') {
    const dd = deductBudgetOnce(job, event, o);
    finalizeWakeForJob(job, '失败', '【失败】T3 无回复 60 分钟（无 stdout/stderr 新字节/无产物更新/无AI进度；默认只告警不自动重试）' + wakeNoteSuffix);
    log('watchdog', { action: 't3_no_reply', no_reply_ms: event.no_reply_ms, last_reply_at: event.last_reply_at, auto_retry: false, budget_deducted: !!dd.deducted, user_report: '第 ' + job.item_no + ' 条 ' + job.agent + ' 超过 60 分钟无任何回复，已停止并待用户处理（未自动重试）' });
    log('report_rejected', { event: evType, error_code: 'no_reply_t3', terminal: true });
    markEventConsumed(job, now);
    releaseBusyInLock(projectRoot, job);
    return { ok: false, error: 't3_no_reply', state: '无回复待处理', budget_deducted: !!dd.deducted };
  }
  if (rec.state === '无回复待处理') {
    // T3 后迟到回调：按 wake_id 丢弃/标 superseded，不应用、不再扣次
    log('report_superseded', { event: evType, reason: 'late_after_t3', late: true });
    markEventConsumed(job, now);
    releaseBusyInLock(projectRoot, job);
    return { ok: false, error: 'late_after_t3', superseded: true };
  }
  if (job.skip_wake_row && job.implicit) {
    // 隐式汇总无 WAKE 行，也照常扣次/后处理
  }
  const dd = deductBudgetOnce(job, event, o);
  if (event.exit_code !== 0 || event.timed_out || event.error) {
    finalizeWakeForJob(job, '失败', '【失败】async worker exit=' + event.exit_code + (event.error ? ' ' + event.error : '') + '（扣次不重试）' + wakeNoteSuffix);
    log('worker_event_consumed', { event: evType, ok: false, exit_code: event.exit_code, budget_deducted: !!dd.deducted });
    log('report_rejected', { event: evType, error_code: event.timed_out ? 'timeout' : 'cli_failed', exit_code: event.exit_code });
    markEventConsumed(job, now);
    releaseBusyInLock(projectRoot, job);
    return { ok: false, error: 'cli_failed', budget_deducted: !!dd.deducted };
  }

  // 成功：先核 STATUS 是否已变（第130条 S2：同阶段仅时间/非实质变更且需求代际一致→允许 rebase；否则保全+ASK）
  const curStatusHash = exists(job.status_file) ? audit.sha256(fs.readFileSync(job.status_file)) : null;
  const curStatusObj = exists(job.status_file) ? sc.readStatus(job.status_file) : null;
  // 会签串行：其他会签方落盘只会让剩余待签名单变化，仍处待会签时不得误判 superseded
  const cosignAllowedStatusDrift = job.action_type === 'cosign' && curStatusObj && curStatusObj.phase === '待会签';
  let didRebase = false;
  let rebaseReason = null;
  if (job.status_sha256_at_dispatch && curStatusHash !== job.status_sha256_at_dispatch && !cosignAllowedStatusDrift) {
    const curMtime = exists(job.status_file) ? fs.statSync(job.status_file).mtimeMs : null;
    const canRebase = canRebaseSamePhase(job, curStatusObj, job.action_type, job.requirement_generation);
    if (canRebase) {
      didRebase = true;
      rebaseReason = 'same_phase_requirement_generation_equal';
      log('report_rebased_same_phase', { event: evType, reason: rebaseReason, requirement_generation: job.requirement_generation, budget_deducted: !!dd.deducted });
    } else {
      // superseded：旧报告必须保全到 outbox/reports/superseded/ 并写 ASK；不应用、不回写旧等待名单
      const stdoutSs = exists(event.stdout_log) ? fs.readFileSync(event.stdout_log, 'utf8') : '';
      const ftSs = wr.extractFinalText(job.cli_name, stdoutSs, { eventName: job.event_name });
      const rawSs = ftSs && ftSs.ok ? ftSs.text : stdoutSs;
      const preserved = preserveSupersededReport(outboxDir, job.wake_id, rawSs);
      let reason = 'status_changed';
      let curGen = null;
      try { curGen = curStatusObj ? sec.currentRequirementGeneration(job.task_dir, curStatusObj, job.expected_file) : null; } catch (_) { curGen = null; }
      if (!job.requirement_generation) reason = 'requirement_generation_missing';
      else if (!curStatusObj || curStatusObj.phase !== job.phase_before) reason = 'phase_changed';
      else if (!waitingNeedsAgent(curStatusObj.waiting, job.agent, job.action_type)) reason = 'waiting_no_longer_needs_agent';
      else if (curGen !== job.requirement_generation) reason = 'requirement_generation_mismatch';
      const askFile = sec.appendAskLine(task.itemDir, 'report_superseded · ' + job.wake_id, [
        '- 原因：' + reason,
        '- 保全路径：' + (preserved || '保全失败（见 audit report_supersede_preserve_failed）'),
        '- 处理：不应用该报告、不回写旧等待名单、STATUS 不推进；请核对当前 STATUS/等待项/13-任务卡后重发。',
        '- 恢复提示：报告原文已保存在 outbox/reports/superseded/，可人工核对后补录或重派。'
      ].join('\n'));
      finalizeWakeForJob(job, '过期', '【过期】status 已变化 superseded（结果已保全，不推进）' + wakeNoteSuffix);
      log('report_superseded', { event: evType, reason, status_changed: true, requirement_generation: job.requirement_generation || null, current_requirement_generation: curGen, budget_deducted: !!dd.deducted, preserved_path: preserved, ask_file: askFile });
      if (!preserved) log('report_supersede_preserve_failed', { wake_id: job.wake_id });
      markEventConsumed(job, now);
      releaseBusyInLock(projectRoot, job);
      return { ok: false, error: 'superseded', superseded: true, reason, preserved_path: preserved, budget_deducted: !!dd.deducted };
    }
  }

  const endMs = event.ended_at ? Date.parse(event.ended_at) : now;
  const timeIso = audit.nowIso(new Date(Number.isNaN(endMs) ? now : endMs));
  const stdout = exists(event.stdout_log) ? fs.readFileSync(event.stdout_log, 'utf8') : '';
  const finalText = wr.extractFinalText(job.cli_name, stdout, { eventName: job.event_name });
  let activeFinalText = finalText;
  const failAsync = (errCode, errorClass) => {
    const errCls = errorClass || 'parse';
    // 报告保全：无论解析/提取/闸门哪一步失败，都把最终文本（无则原始 stdout）另存，便于人工补录
    let reportRel = null;
    try {
      const reportsDir = path.join(outboxDir, 'reports');
      fs.mkdirSync(reportsDir, { recursive: true });
      const rawReport = activeFinalText && activeFinalText.ok ? String(activeFinalText.text || '') : String(stdout || '');
      const rp = path.join(reportsDir, job.wake_id + '-report.txt');
      fs.writeFileSync(rp, rawReport, 'utf8');
      reportRel = 'outbox/reports/' + job.wake_id + '-report.txt';
    } catch (e) { log('report_preserve_failed', { error: e && e.message ? e.message : String(e) }); }
    finalizeWakeForJob(job, '失败', '【失败】' + errCode + '（扣次不重试；报告已保全' + (reportRel ? ' ' + reportRel : '') + '）' + wakeNoteSuffix);
    log('worker_event_consumed', { event: evType, ok: false, error: errCode, error_class: errCls, budget_deducted: !!dd.deducted });
    log('report_rejected', { event: evType, error_code: errorClass || errCode, error: errCode, error_class: errCls, stage: 'consume', stdout_log: event.stdout_log || null, report_path: reportRel });
    appendFailure(outboxDir, {
      ts: st.iso(new Date(Number.isNaN(endMs) ? now : endMs)), item: job.item_no, agent: job.agent,
      action_type: (job.reason || 'task') + ':async_consume', wake_id: job.wake_id,
      error: errCode, error_class: errCls, stage: 'consume',
      stdout_log: event.stdout_log || null, report_path: reportRel,
      stdout_bytes: typeof stdout === 'string' ? Buffer.byteLength(stdout, 'utf8') : 0, retried: false
    });
    appendAskFile(task.itemDir, '异步 ' + job.agent + ' 的' + (job.reason || '任务') + '报告被拒收，任务已停在失败态（扣次不重试），需人工核对后用保全报告补录或重新派发：\n- wake_id：' + job.wake_id + '\n- 拒绝原因：' + errCode + '（' + errCls + '，stage=consume）\n- 保全报告：' + (reportRel || '保全失败（见 audit report_preserve_failed）') + '\n- 原始 stdout：' + (event.stdout_log || '无') + '\n- 补录提示：可从保全报告取 FILE/STATUS/正文重跑解析，或人工补录目标文件后修正 STATUS/WAKE。');
    markEventConsumed(job, now);
    releaseBusyInLock(projectRoot, job);
    return { ok: false, error: errCode, budget_deducted: !!dd.deducted, report_path: reportRel };
  };
  const S = require('./scheduler-v16');
  if (!finalText.ok) return failAsync('extract_fail:' + finalText.error, 'format');
  let parsed = wr.parseFileBlocks(finalText.text);
  // 第130条 S1：首次 no_block → 同一 wake 用同一 CLI runner 做 1 次格式返修（子尝试 attempt=1，不再扣预算、不新增 WAKE）
  if (!parsed.ok && parsed.error === 'no_block') {
    const rt = performFormatRetry(job, task, outboxDir, finalText.text, log);
    if (rt.reentry) {
      log('format_retry_reentry_blocked', { reason: 'format_retry_attempted_already_persisted' });
      return failAsync('parse:no_block', 'parse');
    }
    if (rt.ok) {
      activeFinalText = rt.extracted;
      parsed = rt.parsed;
      log('format_retry_recovered', { round1_path: rt.round1Path, round2_path: rt.round2Path, prompt_sha256: rt.promptSha, double_cost: true, sub_attempt: 1 });
    } else {
      log('format_retry_failed', { round1_path: rt.round1Path || null, round2_path: rt.round2Path || null, prompt_sha256: rt.promptSha || null, error: rt.error || 'unknown' });
      return failAsync('parse:format_retry_failed:' + (rt.error || 'unknown'), 'parse');
    }
  }
  if (!parsed.ok) return failAsync('parse:' + parsed.error, 'parse');
  const first = parsed.blocks.find((b) => b.file === job.expected_file);
  if (!first) return failAsync('parse:unexpected_file', 'parse');
  const ident = wr.validateIdentityGate(first.body.toString('utf8'), job.agent);
  if (!ident.ok) { log('identity_gate_reject', { error: ident.error, got: ident.got, expected: ident.expected, stage: 'async' }); return failAsync('gate:' + ident.error, 'format'); }
  const parsedStatus = first.status;
  let resolvedExp = job.exp;
  if (job.exp.acceptance) {
    const _tg = require('./test-gate');
    const _curSt = exists(job.status_file) ? sc.readStatus(job.status_file) : { phase: job.phase_before, waiting: job.waiting_before, raw: '' };
    const _ev = _tg.verifyTestGateEvidence({ projectRoot, taskNo: job.item_no, status: _curSt, itemDir: task.itemDir });
    if (!_ev.ok) {
      appendAskFile(task.itemDir, '异步验收事件被拒绝：待验收测试关证据校验未通过（' + _ev.error + '），不回写 STATUS/不归档。请施工方补齐后显式将 STATUS 置回 待测试 / 等自动测试关。');
      return failAsync('gate:test_gate_evidence_invalid:' + _ev.error, 'format');
    }
    if (first.status === job.exp.passStatus) resolvedExp = { phase: job.exp.passPhase, waiting: job.exp.passWaiting, statusText: job.exp.passStatus, expectedFile: job.expected_file };
    else if (first.status === job.exp.failStatus) resolvedExp = { phase: job.exp.failPhase, waiting: job.exp.failWaiting, statusText: job.exp.failStatus, expectedFile: job.expected_file };
    else return failAsync('gate:acceptance_status_invalid', 'format');
  } else {
    const gate = wr.checkExpectedStatus(parsedStatus, { phase: job.exp.phase, statusText: job.exp.statusText, fromTransitionTable: true });
    if (!gate.ok) return failAsync('gate:' + gate.error, 'format');
  }
  // 第130条 S2：rebase 成功时下一状态从当前锁内 STATUS 与有效报告重算，不回写旧等待名单
  if (didRebase) resolvedExp = recomputeExpForRebase(job, curStatusObj, first.status);
  // 第130条 S1/S3：异步验收候选先校验，拒绝候选进 outbox/reports/rejected/ + ASK，不落正式 14、不改归档状态
  if (job.action_type === 'acceptance_submit' && resolvedExp.phase === '已归档') {
    const candDir = path.join(outboxDir, 'reports', 'candidates');
    ensureDir(candDir);
    const candPath = path.join(candDir, job.wake_id + '-14-验收-' + job.agent + '.md');
    fs.writeFileSync(candPath, first.body);
    let acc = null;
    try {
      const { validateAcceptance } = require('../scripts/check_acceptance_verbatim');
      acc = validateAcceptance({
        caseNo: Number(job.item_no), root: projectRoot, caseDir: task.itemDir,
        reportFile: candPath, allowWaiver: true, agent: job.agent
      });
    } catch (e) {
      acc = { ok: false, errors: ['硬闸内部错误：' + (e && e.message ? e.message : String(e))] };
    }
    if (!acc.ok) {
      const rejDir = path.join(outboxDir, 'reports', 'rejected');
      ensureDir(rejDir);
      const rejPath = path.join(rejDir, job.wake_id + '-14-验收-' + job.agent + '.md');
      let rejText = String(first.body || '');
      if (!/状态[：:]\s*作废/.test(rejText)) rejText += '\n\n---\n状态：作废：硬闸拒绝\n';
      rejText += '\n## 硬闸拒绝（check_acceptance_verbatim）\n' + (acc.errors || []).map((x) => '- ' + x).join('\n') + '\n';
      try { fs.writeFileSync(rejPath, rejText, 'utf8'); } catch (_) {}
      try { fs.unlinkSync(candPath); } catch (_) {}
      const rejRel = 'outbox/reports/rejected/' + path.basename(rejPath);
      const askFile = sec.appendAskLine(task.itemDir, 'acceptance_verbatim_reject · ' + job.wake_id, [
        '- 原因：验收报告未通过逐轮逐句按块硬闸，正式 14 未生成、STATUS 未改归档',
        '- 拒绝候选：' + rejRel,
        '- 错误：' + (acc.errors || []).slice(0, 5).join('；'),
        '- 处理：按验收方要求修正后重新交验；候选原文保留供复盘。'
      ].join('\n'));
      log('acceptance_verbatim_reject', { report: path.basename(rejPath), rejected_path: rejRel, candidate_path: 'outbox/reports/candidates/' + path.basename(candPath), errors: acc.errors || [], ask_file: askFile });
      finalizeWakeForJob(job, '待用户', '【硬闸拒绝】验收报告未逐轮逐句覆盖原话：' + String((acc.errors || [])[0] || 'unknown') + '；STATUS 未改' + wakeNoteSuffix);
      markEventConsumed(job, now);
      releaseBusyInLock(projectRoot, job);
      return { ok: false, error: 'gate:acceptance_verbatim_reject', errors: acc.errors || [], rejected_path: rejRel, budget_deducted: !!dd.deducted };
    }
    try { fs.unlinkSync(candPath); } catch (_) {}
  }
  // 第121条 M3/M8：第一阶段只 stage 到 outbox/reports/<wake_id>/，不写最终目标；应用阶段按文件策略落盘
  const staged = [];
  if (job.action_type !== 'cosign') {
    for (const blk of parsed.blocks) {
      const sr = S.stageReport(projectRoot, task.itemDir, { task_no: task.itemNo, wake_id: job.wake_id, expected_file: blk.file, agent: job.agent, cli_name: job.cli_name, body: blk.body, stdout: activeFinalText.text });
      if (!sr.ok && !sr.conflict) { log('report_stage_failed', { error: sr.error, target: blk.file }); return failAsync('stage:' + sr.error, 'write'); }
      staged.push(sr);
    }
  }
  let w;
  if (job.action_type === 'cosign') {
    const f07 = path.join(task.itemDir, '07-最终方案.md');
    const cw = wr.writeCosignLine(f07, job.agent, String(parsed.body || '').trim(), job.cosign_bound_hash || wr.cosignBindingHash(fs.readFileSync(f07, 'utf8')), auditObj);
    if (!cw.ok) {
      if (cw.error === 'agent_identity_mismatch') return failAsync('gate:' + cw.error, 'format');
      // W8/B1-B2：拒收 → 失败收尾（不计已接）→ 精确回收锁 → 重建会签 WAKE → 审计保序
      finalizeWakeForJob(job, '失败', '【失败】cosign:' + cw.error + '（拒收，不计已接）' + wakeNoteSuffix);
      log('worker_event_consumed', { event: evType, ok: false, error: 'cosign:' + cw.error, budget_deducted: !!dd.deducted });
      log('report_rejected', { event: evType, error_code: 'cosign_text_invalid', error: 'cosign:' + cw.error });
      try {
        require('./reject-recovery').handleCosignReject({
          projectRoot, task, agent: job.agent, wakeId: job.wake_id, lockId: job.ai_lock_id || null,
          reason: cw.error, error: 'cosign:' + cw.error, now, auditObj
        });
      } catch (e) { log('cosign_recovery_failed', { error: e && e.message ? e.message : String(e) }); }
      markEventConsumed(job, now);
      return { ok: false, error: 'cosign:' + cw.error, budget_deducted: !!dd.deducted };
    }
    if (cw.decision === '要改') return failAsync('cosign:want_change_requires_summary', 'write');
    try { require('./reject-recovery').clearRetry(task, job.agent); } catch (_) {}
    w = { ok: true, path: f07, bodySha: cw.newHash || null, decision: cw.decision };
    // 写后会签剩余名单重算，防并发串行时等待值过期
    try {
      const after07 = fs.readFileSync(f07, 'utf8');
      const stAfter0 = sc.readStatus(job.status_file);
      const rr = require('./review-roster');
      const roster = require('./agent-roster').loadRoster(projectRoot, { noSnapshot: true });
      const resolvedNow = rr.resolveCosignRosterForTask({ statusText: stAfter0.raw, txt07: after07, roster, itemDir: task.itemDir });
      if (resolvedNow.ok) {
        const evNow = wr.evaluateCosigns(after07, resolvedNow.required);
        if (evNow.wantChange.length) {
          // 有人要改，留待汇总方；不假装进入拍板
          resolvedExp = { phase: '待会签', waiting: '评审方(' + resolvedNow.required.filter((n) => !evNow.wantChange.includes(n)).join(',') + ')', statusText: '待会签 / 评审方(' + resolvedNow.required.filter((n) => !evNow.wantChange.includes(n)).join(',') + ')' };
        } else if (evNow.allSigned) {
          resolvedExp = { phase: '待拍板', waiting: '用户', statusText: '待拍板 / 用户' };
        } else {
          const wTxt = '评审方(' + evNow.unsigned.join(',') + ')';
          resolvedExp = { phase: '待会签', waiting: wTxt, statusText: '待会签 / ' + wTxt };
        }
      }
    } catch (_) {}
  } else {
    const applied = [];
    for (const sr of staged) {
      if (sr.conflict) { log('report_pending_conflict', { target: sr.report.expected_file, reason: 'same_wake_diff_hash', round: sr.report.round }); return failAsync('report_pending_conflict', 'write'); }
      const ar = S.applyStagedReport(projectRoot, task.itemDir, job.wake_id, sr.report.round);
      if (!ar.ok) { log(ar.error === 'PENDING_CONFLICT' ? 'report_pending_conflict' : 'report_apply_failed', { target: sr.report.expected_file, error: ar.error, reason: ar.reason || null }); return failAsync('apply:' + (ar.reason || ar.error), 'write'); }
      applied.push(ar);
    }
    const main = applied.find((x) => x.report.expected_file === job.expected_file) || applied[0];
    w = { ok: true, path: path.join(task.itemDir, main.report.expected_file), bodySha: main.after, decision: 'apply' };
  }

  // 第130条 S3：验收硬闸已在上方落盘前按候选完成；此处不再对正式 14 补校验/追加拒绝段
  // （拒绝候选在 outbox/reports/rejected/，正式 14 不生成、STATUS 不归档）

  const curStBefore = exists(job.status_file) ? sc.readStatus(job.status_file) : null;
  const statusChanged = resolvedExp.phase !== job.phase_before || (job.action_type === 'cosign' && resolvedExp.phase === '待会签' && curStBefore && curStBefore.waiting !== resolvedExp.waiting);
  const wb = { wake_id: job.wake_id, wake_state: '已接', status_changed: false, status_before: job.phase_before + ' / ' + job.waiting_before, status_after: null };
  try {
    if (statusChanged) {
      const sr = router.updateStatusFile(job.status_file, resolvedExp, timeIso);
      if (!sr.ok) throw new Error('status:' + sr.error);
      wb.status_changed = true; wb.status_hash = sr.hash;
      const afterSt = sc.readStatus(job.status_file);
      wb.status_after = afterSt.phase + ' / ' + afterSt.waiting;
    }
    // W7：异步汇总完成→会签 WAKE 必须落齐才允许汇总 WAKE 写已接
    if (job.action_type === 'summary_submit' && resolvedExp.phase === '待会签') {
      const handoff = require('./cosign-handoff');
      const curStatus = sc.readStatus(job.status_file);
      const h = handoff.ensureCosignWakes({ projectRoot, task, status: curStatus, source: 'async_summary_writeback', auditObj, now });
      log('summary_handoff_hook', { source: 'async_summary_writeback', ok: !!h.ok, error: h.error || null, written: (h.written || []), reused: (h.reused || []) });
      if (!h.ok) throw new Error('cosign_handoff_failed:' + (h.error || 'unknown'));
    }
    const statusFrag = statusChanged
      ? ('状态 ' + resolvedExp.statusText + '；STATUS 已更新')
      : ('状态未改（非最后评审，仍 ' + job.phase_before + ' / ' + job.waiting_before + '）');
    const fw = finalizeWakeForJob(job, '已接', '【已接 ' + timeIso.slice(11, 19) + '】' + job.agent + ' 完成（async worker）落盘 ' + path.basename(w.path) + '；' + statusFrag + wakeNoteSuffix);
    if (!fw.ok && !fw.skipped) throw new Error('wake:' + fw.error);
    const nine = router.write09Line(task.itemDir, '- ' + timeIso + ' 调度器：' + job.agent + '（' + (job.role || '评审方') + '）完成，结果 `' + path.basename(w.path) + '`；WAKE ' + (fw.skipped ? '同人继续无新行' : 'L' + fw.lineNo + ' → 已接') + '；STATUS ' + (statusChanged ? '→ ' + resolvedExp.statusText : '未改（非最后评审）'));
    wb.nine_ok = !!nine.ok;
    // 第121条 M1：异步验收不通过，STATUS 已落盘并读回后写返工 WAKE（与同步路径同源幂等）
    if (job.action_type === 'acceptance_submit' && resolvedExp.phase === '待执行') {
      const wakeFile = path.join(task.dialogueDir, 'WAKE.md');
      const stAfter = sc.readStatus(job.status_file);
      const builderFallback = job.construction_agent || ar.firstWithRole(ar.loadRoster(projectRoot, { noSnapshot: true, noAlert: true }), 'builder');
      if (!builderFallback) throw new Error('rework_wake:construction_agent_unresolved');
      const rowSpec = { time: timeIso, target: '施工方(' + builderFallback + ')', reason: '返工', item: task.itemLabel, state: '待接', basis: router.statusBasisOf(stAfter), note: '验收不通过（' + path.basename(w.path) + '）；按验收意见返工后重新交验 wake_id=' + job.wake_id };
      const wtext = exists(wakeFile) ? fs.readFileSync(wakeFile, 'utf8') : '';
      const added = router.addWakeRowIdempotent(wtext, rowSpec, { relay: false, summary: '验收不通过返工' });
      if (!added.ok) throw new Error('rework_wake:' + (added.error || 'failed'));
      audit.writeAtomic(wakeFile, added.text);
      wb.rework_wake = { added: !!added.added, lineNo: added.lineNo || null };
      log('rework_wake_written', { added: !!added.added, lineNo: added.lineNo || null });
    }
    log('state_writeback', wb);
  } catch (e) {
    log('state_writeback_failed', { error: e.message, result_path: w.path, stop: true });
    markEventConsumed(job, now);
    releaseBusyInLock(projectRoot, job);
    return { ok: false, error: 'state_writeback_failed:' + e.message, budget_deducted: !!dd.deducted };
  }
  // 成功清安全阀（若 budget 存在）
  try { const b2 = audit.loadBudget(outboxDir); audit.resetSafetyValve(b2); audit.saveBudget(outboxDir, b2); } catch (_) {}
  // 四家回报：CLI worker 自动记 report_received（同 schema 事件键）
  const key = eventKeyFor(job, event);
  if (!sec.auditHasEventKey(outboxDir, 'report_received', key)) {
    log('report_received', { event_key: key, trigger: 'cli', stage: job.reason || 'async', source: 'worker_auto', result_files: [path.basename(w.path)], exit_code: 0, consumed: true });
  }
  log('worker_event_consumed', { event: evType, ok: true, exit_code: 0, budget_deducted: !!dd.deducted, result: path.basename(w.path), status_changed: statusChanged });
  markEventConsumed(job, now);
  let autoClaim = null;
  try {
    const S = require('./scheduler-v16');
    const reg = S.loadRegistry(task.itemDir);
    for (const r of reg.records.filter((x) => x.wake_id === job.wake_id && x.spawn_state === 'spawned')) {
      S.updateWorkerRecord(projectRoot, task.itemDir, r.record_id, { spawn_state: 'exited', exit_code: 0 });
    }
    // 第121条 M4b/M10.5（F7 修复）：完成确认→释放 busy→读队列→CAS 认领→写 DISPATCHED，
    // 整段纳入全局 dialogue/.scheduler/secretary.lock 临界区（与 secretary-trigger/watch 同锁）；
    // 拿不到全局锁时不认领（auto_claim.locked=false），由下一次触发点重试；本函数不在此启动 CLI。
    if (S.getExecutionState(task.itemDir, task.itemNo, job.wake_id)) {
      const claimOnce = () => {
        // F7（07 §三5）：释放 AI busy → 读队列 → CAS 认领必须同在全局 secretary.lock 临界区内；
        // busy 释放由此处（父进程）先行完成，子进程已不再提前释放。
        if (job.ai_lock_id) { try { st.releaseAiLock(task.dialogueDir, job.agent, job.ai_lock_id); } catch (_) {} }
        const claim = S.completeWorkerAndAutoClaim({
          projectRoot, itemDir: task.itemDir, owner_agent: job.agent,
          task_no: task.itemNo, wake_id: job.wake_id, next_wake_id: job.next_wake_id || null,
          cooldownMs: o.cooldownMs || 60000,
          stopCheck: () => router.checkStop(task.dialogueDir, task.itemDir).stop
        });
        S.transitionState(projectRoot, task.itemDir, { task_no: task.itemNo, wake_id: job.wake_id, to: 'DONE', confirmField: 'done_confirmed_at' });
        return claim;
      };
      const locked = S.withSecretaryLock(projectRoot, 'worker-auto-claim:' + job.wake_id, claimOnce, { leaseMs: 5 * 60 * 1000 });
      autoClaim = locked.ok === false
        ? { ok: false, reason: locked.error || 'secretary_lock_busy', locked: false, retry_at: 'next_trigger_point' }
        : Object.assign({ locked: true }, locked);
    } else {
      // 无 execution-state 记录：不认领，但仍在全局锁内释放 busy（终态语义不变）
      autoClaim = releaseBusyInLock(projectRoot, job);
    }
  } catch (_) {}
  return { ok: true, result: w, parsed, expected: resolvedExp, budget_deducted: !!dd.deducted, status_changed: statusChanged, auto_claim: autoClaim };
}

function consumeWorkerEvents(projectRoot, task, opts) {
  const o = opts || {};
  const sw = o.switches || st.resolveSwitches(o.switchesCfg || {});
  if (!sw.master || !sw.asyncDispatch) return { ok: true, skipped: true, reason: 'async_disabled', consumed: 0, duplicate: 0, pending: 0 };
  const itemDir = task.itemDir;
  const outboxDir = path.join(itemDir, 'outbox');
  const workersDir = path.join(outboxDir, 'workers');
  if (!exists(workersDir)) return { ok: true, consumed: 0, duplicate: 0, pending: 0, events: [] };
  ensureDir(path.join(outboxDir, 'reports'));
  return sec.withConsumerLock(outboxDir, 'consume-events-' + process.pid, () => {
    const auditObj = o.audit || audit.createAudit(outboxDir);
    const seqBox = { n: sec.maxAuditSeq(outboxDir) + 1 };
    const out = { ok: true, consumed: 0, duplicate: 0, pending: 0, failed: 0, events: [] };
    const dirs = fs.readdirSync(workersDir).filter((d) => exists(path.join(workersDir, d, 'event.json'))).sort(sec.utf8Compare);
    for (const wid of dirs) {
      let event;
      try { event = JSON.parse(fs.readFileSync(path.join(workersDir, wid, 'event.json'), 'utf8')); } catch (_) { continue; }
      const jobFile = path.join(outboxDir, 'jobs', (event.wake_id || wid) + '.json');
      if (!exists(jobFile)) {
        sec.logEvent(outboxDir, auditObj, 'report_rejected', { wake_id: event.wake_id || wid, error_code: 'job_missing', error: 'worker job missing' }, seqBox);
        out.failed++; continue;
      }
      let job;
      try { job = JSON.parse(fs.readFileSync(jobFile, 'utf8')); } catch (_) { out.failed++; continue; }
      const r = applyWorkerEvent(projectRoot, task, job, event, o, auditObj, seqBox);
      if (r && r.duplicate) out.duplicate++;
      else if (r && r.pending) out.pending++;
      else if (r && r.ok) out.consumed++;
      else out.failed++;
      out.events.push({ wake_id: job.wake_id, ok: !!(r && r.ok), error: r && r.error || null, pending: !!(r && r.pending), duplicate: !!(r && r.duplicate), budget_deducted: !!(r && r.budget_deducted) });
    }
    out.seq_last = seqBox.n - 1;
    return out;
  });
}

// 调度器每次被唤醒补查 worker 崩溃/重启遗留（M12）
function reconcileWorkerState(projectRoot, task, opts) {
  const o = opts || {};
  const sw = o.switches || st.resolveSwitches(o.switchesCfg || {});
  if (!sw.master) return { ok: true, skipped: true, reason: 'master_disabled', checked: 0, recovered: 0 };
  const itemDir = task.itemDir;
  const outboxDir = path.join(itemDir, 'outbox');
  let ai;
  try { ai = st.loadAiState(itemDir, task.itemNo); } catch (e) { return { ok: false, error: e.message }; }
  const out = { ok: true, checked: 0, recovered: 0, results: [] };
  for (const [wid, w] of Object.entries(ai.wakes || {})) {
    if (st.isTerminalWake(w.state)) continue;
    if (!w.worker_pid) continue;
    out.checked++;
    const eventFile = path.join(outboxDir, 'workers', wid, 'event.json');
    if (exists(eventFile)) { out.results.push({ wake_id: wid, action: 'event_pending_consume' }); continue; }
    const ident = st.checkProcessIdentity(w.worker_pid, w.worker_started_at, { pidAlive: o.pidAlive, startTime: o.startTime });
    if (ident.alive !== false) { out.results.push({ wake_id: wid, action: 'alive_or_unknown', reason: ident.reason }); continue; }
    // worker 已死且无事件：按失败回写，不自动重派
    const at = o.now !== undefined ? o.now : Date.now();
    st.updateAiState(itemDir, { owner: 'reconcile-' + process.pid, task_no: task.itemNo, wake_id: wid, now: at }, (draft) => {
      const x = draft.wakes[wid];
      if (x && !st.isTerminalWake(x.state)) {
        x.state = '失败'; x.terminal_reason = 'worker_lost'; x.updated_at = st.iso(at); x.ended_at = st.iso(at);
        draft.wakes[wid] = x;
      }
      return {};
    });
    writeFailureAsync(outboxDir, { ts: st.iso(at), item: task.itemNo, agent: w.agent, action_type: (w.reason || 'task') + ':reconcile', wake_id: wid, error: 'worker_lost', error_class: 'worker_lost', retried: false });
    const fakeJob = { wake_id: wid, agent: w.agent, task_dir: itemDir, item_no: task.itemNo, project_root: projectRoot, line_no: w.line_no, skip_wake_row: w.implicit, wake_file: path.join(projectRoot, 'dialogue', 'WAKE.md') };
    // 启动确认后（cli_started_at 存在）worker 丢失按失败扣 1 次，不补不重试；未确认启动不扣
    const dd = deductBudgetOnce(fakeJob, { event: 'worker_lost', exit_code: null, timed_out: true, ended_at: st.iso(at), duration_ms: w.cli_started_at ? Math.max(0, at - Date.parse(w.cli_started_at)) : null }, o);
    if (w.worker_pid) st.releaseAiLock(path.join(projectRoot, 'dialogue'), w.agent, w.dispatch_lock_id || '');
    finalizeWakeForJob(fakeJob, '失败', '【失败】worker_lost（进程已死且无事件；不自动重派） wake_id=' + wid);
    sec.logEvent(outboxDir, o.audit || audit.createAudit(outboxDir), 'watchdog', { wake_id: wid, action: 'worker_lost_recovered', agent: w.agent, budget_deducted: !!dd.deducted }, null);
    out.recovered++;
    out.results.push({ wake_id: wid, action: 'recovered_failed', reason: ident.reason, budget_deducted: !!dd.deducted });
  }
  return out;
}

module.exports = {
  WORKER_EVENT_SCHEMA, JOB_SCHEMA, DEFAULT_LOG_MAX_BYTES,
  appendLog, patchOwnWake, triggerSchedulerOnce, createRuntime, readStarted, readEvent, runWorkerProcess, main, parseArgs,
  buildAsyncJob, dispatchAsync, consumeWorkerEvents, applyWorkerEvent, deductBudgetOnce, reconcileWorkerState, finalizeWakeForJob, recordWorkerUsageOnce,
  canRebaseSamePhase, waitingNeedsAgent, performFormatRetry, buildFormatRetryPrompt
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}