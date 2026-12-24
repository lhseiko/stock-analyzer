'use strict';
// relay/watch.js — 第120条 阶段A 活跃期看护（只看护、不派发、不改 WAKE 已接、不扣预算）
// 用法：node relay/watch.js --project <根> [--once] [--interval-ms 300000] [--ticks N] [--json] [--item 120]
const fs = require('fs');
const path = require('path');
const audit = require('./audit');
const st = require('./ai-state');
const sc = require('./scanner');
const disc = require('./discussion');
const sec = require('./secretary');

function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }
function schedulerDir(projectRoot) { return path.join(projectRoot, 'dialogue', '.scheduler'); }
function lockPath(projectRoot) { return path.join(schedulerDir(projectRoot), 'watch.lock'); }
function heartbeatPath(projectRoot) { return path.join(schedulerDir(projectRoot), 'watch-heartbeat.json'); }
function activeWatchPath(projectRoot) { return path.join(schedulerDir(projectRoot), 'active-watch.json'); }
function watchAuditPath(projectRoot) { return path.join(schedulerDir(projectRoot), 'watch-audit.jsonl'); }
function iso(ms) { return audit.nowIso(ms !== undefined ? new Date(ms) : new Date()); }
function disabledResult() {
  return { ok: true, mode: 'watch', disabled: true, empty: true, exit_reason: 'feature_disabled', actions: [], alerts: [], watch: { running: false } };
}

function readJson(file) {
  try { if (!exists(file)) return null; return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}
function getCmdArg(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}
function hasFlag(args, name) { return args.includes(name); }

function parseArgs(argv) {
  const args = argv || process.argv.slice(2);
  const project = getCmdArg(args, '--project') || process.cwd();
  const intervalMs = parseInt(getCmdArg(args, '--interval-ms') || '300000', 10);
  const heartbeatMs = parseInt(getCmdArg(args, '--heartbeat-ms') || '300000', 10);
  const t3MsRaw = getCmdArg(args, '--t3-ms');
  const ticksRaw = getCmdArg(args, '--ticks');
  const itemRaw = getCmdArg(args, '--item') || getCmdArg(args, '--items');
  const items = itemRaw ? String(itemRaw).split(',').map((s) => s.trim().replace(/^第\s*|\s*条$/g, '')).filter(Boolean).map((s) => String(parseInt(s, 10))).filter((s) => s !== 'NaN') : [];
  return {
    project: path.resolve(project),
    once: hasFlag(args, '--once'),
    json: hasFlag(args, '--json'),
    dryRun: hasFlag(args, '--dry-run'),
    intervalMs: Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 300000,
    heartbeatMs: Number.isFinite(heartbeatMs) && heartbeatMs > 0 ? heartbeatMs : 300000,
    t3Ms: t3MsRaw && Number.isFinite(parseInt(t3MsRaw, 10)) ? parseInt(t3MsRaw, 10) : null,
    maxTicks: ticksRaw && Number.isFinite(parseInt(ticksRaw, 10)) ? Math.max(1, parseInt(ticksRaw, 10)) : null,
    items
  };
}

function collectActive(projectRoot, opts) {
  const o = opts || {};
  const out = [];
  const all = disc.listDiscussionItems(projectRoot);
  for (const d of all) {
    const t = d.ticket;
    if (disc.isTerminal(t['状态'])) continue;
    if (o.items && o.items.length && !o.items.includes(String(t.task_no))) continue;
    out.push({ item_no: String(t.task_no), dir_name: d.dirName, ticket_id: t.ticket_id, kind: 'discussion', status: t['状态'], created_at: t.created_at, last_reply_at: t.last_reply_at || null });
  }
  // 显式 --item 指向的任务（非讨论票）也纳入活跃看护，直到 STATUS 终态
  if (o.items && o.items.length) {
    for (const no of o.items) {
      if (out.some((x) => x.item_no === String(no) && x.kind === 'discussion')) continue;
      const dialogueDir = path.join(projectRoot, 'dialogue');
      if (!exists(dialogueDir)) continue;
      const dir = fs.readdirSync(dialogueDir).find((n) => new RegExp('^' + String(no) + '-').test(n));
      if (!dir) continue;
      const itemDir = path.join(dialogueDir, dir);
      const sf = path.join(itemDir, 'STATUS.md');
      const status = exists(sf) ? sc.readStatus(sf) : { phase: null };
      if (status && sc.isTerminal && sc.isTerminal(status.phase)) continue;
      if (['已归档', '已取消', '已超时'].includes(status.phase)) continue;
      out.push({ item_no: String(no), dir_name: dir, ticket_id: null, kind: 'task', status: status.phase || null });
    }
  }
  return out;
}

function writeHeartbeat(projectRoot, info) {
  audit.writeAtomic(heartbeatPath(projectRoot), JSON.stringify(info, null, 2) + '\n');
}

function checkLockOwnerAlive(lock) {
  if (!lock || !lock.pid) return false;
  try { return st.pidAlive(lock.pid) === true; } catch (_) { return false; }
}

function acquireWatchLock(projectRoot, opts) {
  const dir = schedulerDir(projectRoot);
  audit.ensureDir(dir);
  const f = lockPath(projectRoot);
  const owner = { pid: process.pid, started_at: iso(), owner: 'watch.js' };
  let fd = null;
  try {
    fd = fs.openSync(f, 'wx');
    fs.writeFileSync(fd, JSON.stringify(owner, null, 2), 'utf8');
    try { fs.closeSync(fd); } catch (_) {}
    return { ok: true, lock: owner };
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    if (e && e.code === 'EEXIST') {
      const cur = readJson(f);
      if (checkLockOwnerAlive(cur)) return { ok: false, error: 'watch_lock_busy', holder: cur };
      try { fs.unlinkSync(f); } catch (_) {}
      try {
        const fd2 = fs.openSync(f, 'wx');
        fs.writeFileSync(fd2, JSON.stringify(owner, null, 2), 'utf8');
        try { fs.closeSync(fd2); } catch (_) {}
        return { ok: true, lock: owner, reclaimed_stale: cur };
      } catch (e2) { return { ok: false, error: 'watch_lock_busy' }; }
    }
    return { ok: false, error: e && e.code ? e.code : 'watch_lock_error' };
  }
}
function releaseWatchLock(projectRoot) {
  const f = lockPath(projectRoot);
  const cur = readJson(f);
  if (cur && cur.pid === process.pid) {
    try { fs.unlinkSync(f); } catch (_) {}
  }
}

function tick(projectRoot, opts) {
  const o = opts || {};
  const now = o.now !== undefined ? o.now : Date.now();
  const cfg = sec.loadSecretaryConfig(projectRoot, o.env || process.env);
  if (!cfg.enabled) return { ok: true, disabled: true, at: iso(now), ticks: [], alerts: [], active: [] };
  const t3Ms = o.t3Ms || cfg.t3Ms || 60 * 60 * 1000;
  const alerts = [];
  const results = [];
  const secLockMod = require('./secretary-trigger');
  const before = collectActive(projectRoot, o);
  for (const x of before) {
    if (x.kind === 'discussion') {
      const itemDir = path.join(projectRoot, 'dialogue', x.dir_name);
      const lockRes = secLockMod.acquireSecretaryLock(projectRoot, { now: new Date(now) });
      if (!lockRes.ok) {
        const an = { event: 'watch_secretary_lock_busy', ticket_id: x.ticket_id, task_no: x.item_no, error: lockRes.error || 'secretary_lock_busy', action: 'skip_write' };
        alerts.push(an);
        audit.appendJsonl(watchAuditPath(projectRoot), Object.assign({ ts: iso(now) }, an));
        results.push({ item_no: x.item_no, kind: 'discussion', status: x.status, mismatch: false, skipped: true, error: lockRes.error || 'secretary_lock_busy' });
        continue;
      }
      try {
        let ticket = disc.readTicket(itemDir);
        // 看护只做 24h 超时/投影（不派发、不改 WAKE 待接、不扣预算）；若票据尚未超时则不改状态
        const ticketNow = JSON.parse(JSON.stringify(ticket));
        disc.refreshReplies(itemDir, ticketNow, { now });
        if (!disc.isTerminal(ticketNow['状态'])) {
          const last = ticketNow.last_reply_at || ticketNow.created_at;
          const lastMs = Date.parse(String(last).replace(' ', 'T')) || 0;
          if (now - lastMs >= t3Ms && Array.isArray(ticketNow['未回名单']) && ticketNow['未回名单'].length) {
            const an = { event: 't3_no_reply_alert', ticket_id: ticketNow.ticket_id, task_no: ticketNow.task_no, unanswered: ticketNow['未回名单'].slice(), no_reply_ms: now - lastMs, action: 'alert_only_no_retry' };
            alerts.push(an);
            audit.appendJsonl(watchAuditPath(projectRoot), Object.assign({ ts: iso(now) }, an));
          }
        }
        const res = disc.applyRound(projectRoot, itemDir, { now, timeoutMs: cfg.discussionTimeoutMs });
        results.push({ item_no: x.item_no, kind: 'discussion', status: res.ok ? res.ticket['状态'] : 'error', mismatch: res.ok ? !!res.projection.mismatch : false, error: res.ok ? null : res.error });
      } finally {
        secLockMod.releaseSecretaryLock(projectRoot);
      }
    } else {
      results.push({ item_no: x.item_no, kind: 'task', status: x.status });
    }
  }
  return { ok: true, at: iso(now), ticks: results, alerts, active: collectActive(projectRoot, o) };
}

// 完整运行：空跑（无活跃项且无遗留 active-watch）直接 exit0 不建任何文件
function run(argv, deps) {
  const args = parseArgs(argv);
  const d = deps || {};
  const root = args.project;
  const now = d.now;
  const cfg = sec.loadSecretaryConfig(root, d.env || process.env);
  if (!cfg.enabled) return { exitCode: 0, json: disabledResult() };
  const existingActive = readJson(activeWatchPath(root));
  const probe = collectActive(root, args);
  if (!probe.length && !(existingActive && Array.isArray(existingActive.items) && existingActive.items.length)) {
    return { exitCode: 0, json: { ok: true, mode: 'watch', empty: true, exit_reason: 'no_active_items', actions: [], alerts: [], watch: { running: false } } };
  }
  if (args.dryRun) {
    return { exitCode: 0, json: { ok: true, mode: 'watch', dry_run: true, active: probe, actions: [], alerts: [] } };
  }
  const lock = acquireWatchLock(root, { now });
  if (!lock.ok) return { exitCode: 4, json: { ok: false, mode: 'watch', exit_reason: lock.error, holder: lock.holder || null }, stderr: lock.error };
  const startedAt = iso(now !== undefined ? now : Date.now());
  const intervalMs = args.intervalMs;
  const heartbeatMs = args.heartbeatMs;
  let active = probe;
  audit.writeAtomic(activeWatchPath(root), JSON.stringify({
    owner: 'watch.js', pid: process.pid, started_at: startedAt, updated_at: startedAt, item_nos: active.map((x) => x.item_no), items: active
  }, null, 2) + '\n');
  audit.appendJsonl(watchAuditPath(root), { ts: startedAt, event: 'watch_started', pid: process.pid, item_nos: active.map((x) => x.item_no) });
  const hb = () => writeHeartbeat(root, {
    pid: process.pid, started_at: startedAt, last_beat_at: iso(d.now !== undefined ? d.now : Date.now()),
    interval_ms: heartbeatMs, active_items: active.map((x) => x.item_no)
  });
  hb();
  let exitReason = 'ticks_done';
  let ticks = 0;
  const maxTicks = args.once ? 1 : (args.maxTicks || 0);
  let all = { ticks: [], alerts: [] };
  // 同步循环：测试可传 maxTicks/once；常驻进程下 maxTicks=0 会一直运行到终态
  while (true) {
    const r = tick(root, { items: args.items, now: d.now, t3Ms: args.t3Ms || cfg.t3Ms, env: d.env });
    ticks++;
    all.ticks = all.ticks.concat(r.ticks);
    all.alerts = all.alerts.concat(r.alerts);
    active = r.active;
    // 更新 active-watch / 心跳
    if (active.length) {
      const cur = readJson(activeWatchPath(root)) || {};
      audit.writeAtomic(activeWatchPath(root), JSON.stringify({
        owner: 'watch.js', pid: process.pid, started_at: startedAt, updated_at: iso(d.now !== undefined ? d.now : Date.now()),
        item_nos: active.map((x) => x.item_no), items: active
      }, null, 2) + '\n');
      hb();
    } else {
      exitReason = 'all_terminal';
      break;
    }
    if (maxTicks && ticks >= maxTicks) { exitReason = args.once ? 'once_tick_done' : 'max_ticks_done'; break; }
    if (d.sleep) d.sleep(intervalMs);
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, intervalMs);
  }
  if (!active.length) {
    try { fs.unlinkSync(activeWatchPath(root)); } catch (_) {}
  }
  releaseWatchLock(root);
  audit.appendJsonl(watchAuditPath(root), { ts: iso(d.now !== undefined ? d.now : Date.now()), event: 'watch_exited', exit_reason: exitReason, ticks });
  return {
    exitCode: 0,
    json: {
      ok: true, mode: 'watch', exit_reason: exitReason, pid: process.pid, ticks,
      active_items: active.map((x) => x.item_no), actions: all.ticks, alerts: all.alerts,
      watch: { running: false, pid: null, heartbeat_age_ms: null }
    }
  };
}

module.exports = {
  lockPath, heartbeatPath, activeWatchPath, watchAuditPath,
  parseArgs, collectActive, acquireWatchLock, releaseWatchLock, tick, run, readJson
};

if (require.main === module) {
  let r;
  try { r = run(process.argv.slice(2)); } catch (e) {
    try {
      const L = require('../lib/runtimeBugLedger');
      const root = parseArgs(process.argv.slice(2)).project;
      if (L.hookEnabled(root)) {
        L.recordBug({
          source: 'watch_host', component: 'watch', event: 'watch_cli_exception', severity: 'high',
          title: '轮询宿主看护异常', error_text: e && e.message ? e.message : String(e)
        }, { auto: true });
      }
    } catch (_) {}
    r = { exitCode: 1, json: { ok: false, mode: 'watch', exit_reason: 'exception', error: e && e.message ? e.message : String(e) } };
  }
  if (r.stderr) process.stderr.write(String(r.stderr) + '\n');
  const args = process.argv.slice(2);
  if (args.includes('--json')) process.stdout.write(JSON.stringify(r.json || {}) + '\n');
  else process.stdout.write((r.json && r.json.empty ? 'watch: no active items\n' : 'watch exit=' + r.exitCode + ' ' + (r.json && r.json.exit_reason || '') + '\n'));
  process.exit(r.exitCode);
}