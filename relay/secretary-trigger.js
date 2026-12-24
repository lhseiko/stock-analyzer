'use strict';
// relay/secretary-trigger.js — 第120条 阶段A：技能触发秘书（默认关闭；开关开启时一轮编排）
// 退出码：0 完成 / 2 参数错 / 3 开关关(不写任何文件) / 4 全局锁忙 / 5 STOP / 1 异常
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const audit = require('./audit');
const sc = require('./scanner');
const st = require('./ai-state');
const sec = require('./secretary');
const disc = require('./discussion');
const packet = require('./packet');
const router = require('./router');
const watchMod = require('./watch');

function getCliAgents() {
  try { return router.getCliAgents() || []; } catch (_) { return []; }
}
const VALID_TRIGGERS = ['user', 'worker', 'watch', 'error'];
const DEFAULT_MAX_ATTEMPTS = 3;
const SECRETARY_LOCK_SCHEMA = 'secretary-lock/v1';

let cachedStartTime = null;
function processStartIso() {
  if (cachedStartTime) return cachedStartTime;
  try {
    const s = st.getProcessStartTime(process.pid);
    if (s) cachedStartTime = s;
  } catch (_) {}
  if (!cachedStartTime) cachedStartTime = new Date().toISOString();
  return cachedStartTime;
}

function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }
function iso(v) { return audit.nowIso(v instanceof Date ? v : new Date(v !== undefined ? v : Date.now())); }
function nowDate(v) { return v instanceof Date ? v : new Date(v !== undefined ? v : Date.now()); }
function readJson(file) { try { if (!exists(file)) return null; return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } }
function writeJson(file, obj) { audit.writeAtomic(file, JSON.stringify(obj, null, 2) + '\n'); return obj; }
function schedulerDir(root) { return path.join(root, 'dialogue', '.scheduler'); }
function lockPath(root) { return path.join(schedulerDir(root), 'secretary.lock'); }
function auditPath(root) { return path.join(schedulerDir(root), 'secretary-audit.jsonl'); }
function failuresPath(root) { return path.join(schedulerDir(root), 'secretary-failures.jsonl'); }
function parseTsMs(s) { const t = Date.parse(String(s || '').replace(' ', 'T')); return Number.isNaN(t) ? null : t; }
function safeWakeId(w) { return String(w || '').replace(/[^A-Za-z0-9._-]/g, '_'); }
function sanitizeErr(e) { const s = e && e.message ? e.message : String(e || 'unknown'); return s.replace(/(sk-|Bearer\s+|api[_-]?key\s*[=:]\s*)[A-Za-z0-9._-]+/gi, '$1***').slice(0, 500); }

function getArg(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}
function hasFlag(args, name) { return args.includes(name); }
function normalizeItemNo(v) {
  const s = String(v == null ? '' : v).replace(/^第\s*/, '').replace(/\s*条$/, '').trim();
  if (!/^\d+$/.test(s)) return null;
  return String(parseInt(s, 10));
}

function parseArgs(argv) {
  const args = argv || process.argv.slice(2);
  const projectRaw = getArg(args, '--project') || process.cwd();
  const trigger = getArg(args, '--trigger') || 'user';
  const itemRaw = getArg(args, '--item');
  const item = itemRaw ? normalizeItemNo(itemRaw) : null;
  const partsRaw = getArg(args, '--participants') || getArg(args, '--discussion-participants') || '';
  const participants = partsRaw ? partsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const klass = getArg(args, '--class') || getArg(args, '--classification') || null;
  const text = getArg(args, '--text') || getArg(args, '--original') || getArg(args, '--quote') || '';
  const topic = getArg(args, '--topic') || '';
  const wakeId = getArg(args, '--wake-id') || getArg(args, '--wake_id') || null;
  const errors = [];
  if (itemRaw && !item) errors.push('bad_item');
  if (!VALID_TRIGGERS.includes(trigger)) errors.push('bad_trigger');
  return {
    project: path.resolve(projectRaw), trigger, item, itemRaw,
    checkOnly: hasFlag(args, '--check-only'), json: hasFlag(args, '--json'), dryRun: hasFlag(args, '--dry-run'),
    newDiscussion: hasFlag(args, '--new-discussion') || hasFlag(args, '--discussion') || hasFlag(args, '--create-discussion') || (!!topic && !item),
    participants, topic, text, wakeId, klass, errors,
    noDispatchFlag: hasFlag(args, '--no-dispatch'),
    maxAttempts: parseInt(getArg(args, '--max-attempts') || String(DEFAULT_MAX_ATTEMPTS), 10) || DEFAULT_MAX_ATTEMPTS
  };
}

function itemDirByNo(root, no) {
  const dialogueDir = path.join(root, 'dialogue');
  if (!exists(dialogueDir) || !no) return null;
  const dir = fs.readdirSync(dialogueDir).find((n) => new RegExp('^' + String(no) + '-').test(n));
  if (!dir) return null;
  const d = path.join(dialogueDir, dir);
  try { return fs.statSync(d).isDirectory() ? d : null; } catch (_) { return null; }
}

function hasStop(root, item) {
  if (exists(path.join(root, 'dialogue', 'STOP'))) return true;
  if (item) {
    const d = itemDirByNo(root, item);
    if (d && exists(path.join(d, 'STOP'))) return true;
  }
  return false;
}

function appendFailure(root, rec) {
  try {
    const L = require('../lib/runtimeBugLedger');
    if (L.hookEnabled(root)) L.recordFailureHook(rec, { source: 'scheduler', component: 'secretary-trigger' });
  } catch (_) {}
  try { audit.appendJsonl(failuresPath(root), Object.assign({ ts: iso(), sanitized: true }, rec)); } catch (_) {}
}
function logAudit(root, event, data) {
  const rec = Object.assign({ ts: iso(), event }, data || {});
  try { audit.appendJsonl(auditPath(root), rec); } catch (_) {}
  return rec;
}

// ---------- 全局秘书锁：stale 必须核实 owner 已死才接管，不靠纯 TTL ----------
function checkLockOwnerAlive(lock) {
  if (!lock || !lock.pid) return null;
  if (Number(lock.pid) === process.pid) return true;
  let alive = null;
  try { alive = st.pidAlive(lock.pid); } catch (_) { alive = null; }
  if (alive !== true) return alive; // false=已死；null=检查失败
  if (!lock.started_at) return true; // 有活 pid 但缺 starttime：不可证明死，按忙
  try {
    const id = st.checkProcessIdentity(lock.pid, lock.started_at);
    if (id.alive === false) return false;
    if (id.alive === null) return true; // 无法比对启动时间也不算死
    return true;
  } catch (_) { return true; }
}
function acquireSecretaryLock(root, opts) {
  const o = opts || {};
  const dir = schedulerDir(root);
  audit.ensureDir(dir);
  const f = lockPath(root);
  const now = o.now || new Date();
  const leaseMs = o.leaseMs || 5 * 60 * 1000;
  const owner = {
    schema: SECRETARY_LOCK_SCHEMA, pid: process.pid, owner: 'secretary-trigger.js',
    started_at: processStartIso(), acquired_at: iso(now), updated_at: iso(now), lease_ms: leaseMs
  };
  let reclaimed = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd = null;
    try {
      fd = fs.openSync(f, 'wx');
      fs.writeSync(fd, JSON.stringify(owner, null, 2));
      fs.closeSync(fd);
      return { ok: true, lock: owner, reclaimed };
    } catch (e) {
      if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
      if (!e || e.code !== 'EEXIST') return { ok: false, error: 'secretary_lock_io', detail: sanitizeErr(e) };
      const cur = readJson(f);
      if (!cur || !cur.pid) return { ok: false, error: 'secretary_lock_corrupt_unverifiable', holder: cur };
      const alive = checkLockOwnerAlive(cur);
      if (alive !== false) return { ok: false, error: 'secretary_lock_busy', holder: cur, owner_alive: alive };
      // 已核实 owner 已死：删死锁后重试一次
      reclaimed = cur;
      try { fs.unlinkSync(f); } catch (_) { return { ok: false, error: 'secretary_lock_reclaim_failed', holder: cur }; }
    }
  }
  return { ok: false, error: 'secretary_lock_busy' };
}
function releaseSecretaryLock(root) {
  const f = lockPath(root);
  const cur = readJson(f);
  if (cur && Number(cur.pid) === process.pid) {
    try { fs.unlinkSync(f); } catch (_) {}
  }
}

// ---------- 看护状态检查（只读；不清锁不启动） ----------
function inspectWatch(root, cfg, nowDateObj) {
  const nowMs = nowDateObj.getTime();
  const lock = readJson(watchMod.lockPath(root));
  const hb = readJson(watchMod.heartbeatPath(root));
  const lockAlive = !!(lock && lock.pid && (Number(lock.pid) === process.pid || (() => { try { return st.pidAlive(lock.pid) === true; } catch (_) { return false; } })()));
  let age = null;
  if (hb && hb.last_beat_at) {
    const t = parseTsMs(hb.last_beat_at);
    if (t !== null) age = Math.max(0, nowMs - t);
  }
  const running = !!(lockAlive && hb && hb.pid === lock.pid && age !== null && age <= (cfg.heartbeatStaleMs || 15 * 60 * 1000));
  const hadWatchArtifacts = !!(lock || hb);
  const stale = !running && hadWatchArtifacts && ((lock && !lockAlive) || (hb && (age === null || age > (cfg.heartbeatStaleMs || 15 * 60 * 1000))) || !!lock === false && !!hb);
  const sw = (() => { try { return st.loadProjectSwitches(root); } catch (_) { return {}; } })();
  const t3 = sec.t3Mode(sw);
  return {
    running, pid: running && lock ? lock.pid : null, heartbeat_age_ms: age, t3_mode: t3.mode,
    realtime_external: false, stale, had_artifacts: hadWatchArtifacts, lock, heartbeat: hb
  };
}
function clearStaleWatch(root, info) {
  if (!info || !info.stale) return false;
  try { if (exists(watchMod.lockPath(root))) fs.unlinkSync(watchMod.lockPath(root)); } catch (_) {}
  try { if (exists(watchMod.heartbeatPath(root))) fs.unlinkSync(watchMod.heartbeatPath(root)); } catch (_) {}
  return true;
}

// ---------- 讨论 WAKE 行状态（仅派发确认由派发者改派发中；目标/已接由秘书核验） ----------
function setWakeRowState(root, ticket, wakeId, newState, opts) {
  const wakeFile = path.join(root, 'dialogue', 'WAKE.md');
  if (!exists(wakeFile)) return { ok: false, error: 'wake_missing' };
  const text = fs.readFileSync(wakeFile, 'utf8');
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const cols = sc.splitWakeLine(lines[i]);
    if (cols.length < 7 || cols[2] !== '讨论') continue;
    if (!String(cols[6] || '').includes('ticket_id=' + ticket.ticket_id)) continue;
    if (!String(cols[6] || '').includes('wake_id=' + wakeId)) continue;
    if (cols[4] === '已接' || cols[4] === '过期') return { ok: true, changed: false, reason: 'terminal_row' };
    if (cols[4] === newState) return { ok: true, changed: false };
    cols[4] = newState;
    cols[6] = (cols[6] ? cols[6] + ' ' : '') + '‖ dispatch=' + (opts && opts.dispatchNote || '') + '（' + iso(opts && opts.now) + '）';
    lines[i] = cols.join(' | ');
    audit.writeAtomic(wakeFile, lines.join('\n').replace(/\n*$/, '\n'));
    return { ok: true, changed: true };
  }
  return { ok: false, error: 'wake_row_missing' };
}

// ---------- 适配器：默认离线独立 worker（0 真实 CLI/模型）；测试可注入假适配器 ----------
function createDefaultAdapter() {
  return {
    name: 'offline-discussion-worker',
    async launch(job) {
      const outboxDir = job.outboxDir || path.join(job.itemDir, 'outbox');
      const jobsDir = path.join(outboxDir, 'dispatch-jobs');
      audit.ensureDir(jobsDir);
      const jobFile = path.join(jobsDir, safeWakeId(job.wakeId) + '.json');
      writeJson(jobFile, {
        schema: 'discussion-job/v1', wake_id: job.wakeId, target: job.target, attempt: job.attempt,
        ticket_id: job.ticketId, task_no: job.taskNo, item_dir: job.itemDir,
        packet: job.packet, created_at: iso(job.now), mode: 'offline_no_cli'
      });
      try {
        const child = spawn(process.execPath, [__filename, '--discussion-worker-job', jobFile], {
          detached: true, stdio: 'ignore', windowsHide: true
        });
        child.unref();
        return { ok: true, launched: true, pid: child.pid || null, adapter: 'offline-discussion-worker', mode: 'offline_no_cli' };
      } catch (e) { return { ok: false, error: sanitizeErr(e) }; }
    }
  };
}

// ---------- 单票多目标派发（不沿用 entry async_dispatched 首个即 break） ----------
async function dispatchTicket(ctx, ticket, entry) {
  const root = ctx.root;
  const itemDir = entry.itemDir;
  const outboxDir = path.join(itemDir, 'outbox');
  const nowD = ctx.nowDate;
  const nowStr = iso(nowD);
  const actions = [];
  const blocked = [];
  const failures = [];
  const progress = [];
  const taskNo = ticket.task_no || entry.taskNo;
  const ticketRef = { ticket_id: ticket.ticket_id, task_no: taskNo, topic: ticket.topic, status: ticket['状态'], budget_id: ticket.budget_id || null };
  if (disc.isTerminal(ticket['状态'])) {
    progress.push(Object.assign({}, ticketRef, { action: 'terminal_no_dispatch' }));
    return { actions, blocked, failures, progress, budget: null };
  }
  const budgetFile = path.join(outboxDir, 'budget.json');
  let budget = null;
  let budgetErr = null;
  // 第123条：无 budget.json 不再阻断（仅不扣统计）；账本损坏仍按完整性 fail-closed
  if (exists(budgetFile)) {
    try { budget = audit.loadBudget(outboxDir); } catch (e) { budgetErr = sanitizeErr(e); }
  }
  const maxAttempts = ctx.maxAttempts || DEFAULT_MAX_ATTEMPTS;
  const unreplied = Array.isArray(ticket['未回名单']) ? ticket['未回名单'] : [];
  const plans = [];
  const wakes = ticket.wakes || {};
  for (const name of unreplied) {
    const wakeId = wakes[name];
    if (!wakeId) {
      failures.push({ kind: 'wake_missing', ticket_id: ticket.ticket_id, target: name });
      actions.push({ type: 'wake_missing', ticket_id: ticket.ticket_id, target: name });
      continue;
    }
    // WB/豆包：只出复制卡，不耗 CLI 预算
    if (!getCliAgents().includes(name)) {
      const cardsDir = path.join(outboxDir, 'discussion-cards');
      const cardFile = path.join(cardsDir, safeWakeId(wakeId) + '.md');
      if (exists(cardFile)) {
        blocked.push({ target: name, wake_id: wakeId, reason: 'card_already_issued' });
        actions.push({ type: 'wait', target: name, wake_id: wakeId, reason: 'card_already_issued' });
        continue;
      }
      const pkt = packet.buildDiscussionPacket({
        projectRoot: root, taskNo, topic: ticket.topic, ticketId: ticket.ticket_id,
        wakeId, target: name, itemDir
      });
      audit.writeAtomic(cardFile, pkt.text);
      actions.push({ type: 'card_issued', target: name, wake_id: wakeId, attempt: 1, item: taskNo, path: path.relative(root, cardFile).replace(/\\/g, '/'), mode: 'copy_card_no_cli_budget' });
      continue;
    }
    // 全局同 AI 锁忙 → 只等待，不抢不双开
    let holder = null;
    try { holder = st.readAiLock(path.join(root, 'dialogue'), name); } catch (_) { holder = null; }
    if (holder && !holder.corrupt && String(holder.wake_id || '') !== wakeId) {
      const until = Date.parse(holder.lease_until || '');
      let busy = true;
      if (!Number.isNaN(until) && nowD.getTime() >= until) {
        if (holder.worker_pid) {
          const id = st.checkProcessIdentity(holder.worker_pid, holder.worker_started_at);
          busy = id.alive !== false; // 只有核实 worker 已死才不忙
        } else busy = true; // 无身份不可核实死：按忙
      } else if (Number.isNaN(until)) busy = true;
      if (busy) {
        blocked.push({ target: name, wake_id: wakeId, reason: 'ai_lock_busy', holder_wake_id: holder.wake_id || null });
        actions.push({ type: 'wait', target: name, wake_id: wakeId, reason: 'ai_lock_busy', item: taskNo });
        continue;
      }
    }
    const stateDir = path.join(outboxDir, 'dispatch-state');
    const stateFile = path.join(stateDir, safeWakeId(wakeId) + '.json');
    const prev = readJson(stateFile);
    if (prev && ['executing', 'done', 'completed'].includes(prev.status)) {
      const reason = 'already_' + prev.status;
      blocked.push({ target: name, wake_id: wakeId, reason });
      actions.push({ type: 'wait', target: name, wake_id: wakeId, reason, item: taskNo });
      continue;
    }
    const attempt = prev && Number.isFinite(prev.attempt) ? prev.attempt + 1 : 1;
    if (prev && prev.status === 'failed' && attempt > maxAttempts) {
      blocked.push({ target: name, wake_id: wakeId, reason: 'max_attempts' });
      actions.push({ type: 'wait', target: name, wake_id: wakeId, reason: 'max_attempts', item: taskNo });
      continue;
    }
    if (budgetErr) {
      // 仅账本完整性异常（损坏/篡改 MAC）fail-closed；缺账本/0 额不阻断
      blocked.push({ target: name, wake_id: wakeId, reason: 'budget_integrity_failed', detail: budgetErr });
      actions.push({ type: 'budget_integrity_failed', target: name, wake_id: wakeId, item: taskNo, detail: budgetErr });
      try { audit.createAudit(outboxDir).log('budget_integrity_failed', { ticket_id: ticket.ticket_id, target: name, wake_id: wakeId, detail: budgetErr }); } catch (_) {}
      continue;
    }
    const check = audit.canCall(budget || {}, {}, name, nowD);
    if (!check.allowed) {
      const reason = { blockedBy: check.blockedBy, cooldownBlocked: !!check.cooldownBlocked };
      blocked.push({ target: name, wake_id: wakeId, reason: 'cooldown60s', detail: reason });
      actions.push({ type: 'cooldown_wait', target: name, wake_id: wakeId, item: taskNo, blockedBy: check.blockedBy });
      try { audit.createAudit(outboxDir).log('cooldown60s', { ticket_id: ticket.ticket_id, target: name, wake_id: wakeId, blockedBy: check.blockedBy }); } catch (_) {}
      continue;
    }
    plans.push({ target: name, wakeId, attempt, stateFile, budgetAllows: true });
  }
  const launched = [];
  for (const plan of plans) {
    if (ctx.dryRun) {
      actions.push({ type: 'would_start', target: plan.target, wake_id: plan.wakeId, attempt: plan.attempt, item: taskNo, status: 'planned' });
      progress.push(Object.assign({}, ticketRef, { target: plan.target, wake_id: plan.wakeId, attempt: plan.attempt, action: 'would_start' }));
      continue;
    }
    const pkt = packet.buildDiscussionPacket({
      projectRoot: root, taskNo, topic: ticket.topic, ticketId: ticket.ticket_id,
      wakeId: plan.wakeId, target: plan.target, itemDir
    });
    const job = {
      projectRoot: root, itemDir, outboxDir, taskNo, ticketId: ticket.ticket_id,
      wakeId: plan.wakeId, target: plan.target, attempt: plan.attempt, packet: pkt.text, now: nowStr
    };
    let res;
    try { res = await ctx.adapter.launch(job); } catch (e) { res = { ok: false, error: sanitizeErr(e) }; }
    if (res && res.ok !== false) {
      writeJson(plan.stateFile, {
        schema: 'discussion-dispatch-state/v1', ticket_id: ticket.ticket_id, wake_id: plan.wakeId,
        target: plan.target, attempt: plan.attempt, status: 'executing', item: taskNo,
        started_at: nowStr, updated_at: nowStr,
        worker_pid: res.pid || res.worker_pid || null,
        adapter: res.adapter || ctx.adapter.name || 'unknown', mode: res.mode || null
      });
      setWakeRowState(root, ticket, plan.wakeId, '派发中', { now: nowStr, dispatchNote: plan.target + ' attempt=' + plan.attempt + ' wake_id=' + plan.wakeId });
      actions.push({
        type: 'worker_started', target: plan.target, wake_id: plan.wakeId, attempt: plan.attempt,
        item: taskNo, ticket_id: ticket.ticket_id, status: 'executing',
        worker_pid: res.pid || res.worker_pid || null,
        adapter: res.adapter || ctx.adapter.name || 'unknown', mode: res.mode || null
      });
      progress.push(Object.assign({}, ticketRef, { target: plan.target, wake_id: plan.wakeId, attempt: plan.attempt, action: 'worker_started', status: 'executing' }));
      launched.push(plan);
    } else {
      const err = sanitizeErr(res && res.error || 'launch_failed');
      writeJson(plan.stateFile, {
        schema: 'discussion-dispatch-state/v1', ticket_id: ticket.ticket_id, wake_id: plan.wakeId,
        target: plan.target, attempt: plan.attempt, status: 'failed', item: taskNo, error: err,
        failed_at: nowStr, updated_at: nowStr
      });
      const f = { kind: 'dispatch_failed', ticket_id: ticket.ticket_id, target: plan.target, wake_id: plan.wakeId, attempt: plan.attempt, error: err };
      failures.push(f);
      actions.push({ type: 'dispatch_failed', target: plan.target, wake_id: plan.wakeId, attempt: plan.attempt, item: taskNo, error: err });
      if (!ctx.dryRun) appendFailure(root, f);
    }
  }
  // 启动确认后才扣预算；同轮先全查后统一 consume（避免 cooldown 误挡同轮第二个目标）
  if (launched.length && budget && !ctx.dryRun) {
    for (const plan of launched) audit.recordConsume(budget, plan.target, nowD);
    try {
      audit.saveBudget(outboxDir, budget);
      logAudit(root, 'discussion_budget_consumed', {
        ticket_id: ticket.ticket_id, budget_id: budget.budget_id, totalUsed: budget.totalUsed,
        perAgent: budget.perAgent, consumed: launched.map((p) => ({ target: p.target, wake_id: p.wakeId, attempt: p.attempt }))
      });
    } catch (e) {
      const f = { kind: 'budget_save_failed', ticket_id: ticket.ticket_id, error: sanitizeErr(e) };
      failures.push(f);
      appendFailure(root, f);
    }
  }
  return { actions, blocked, failures, progress, budget: budget ? { budget_id: budget.budget_id, totalUsed: budget.totalUsed, perAgent: budget.perAgent, approvedTotal: budget.approvedTotal, autoGranted: budget.autoGranted } : null };
}

// ---------- check-only：开启态只写 audit；关闭态已在 run() 提前 exit3 不写任何文件 ----------
function extractAnchorFromOriginal(itemDir) {
  const f = path.join(itemDir, '00-原话.md');
  if (!exists(f)) return { anchor: null, anchor_ok: false, source: null };
  try {
    const text = fs.readFileSync(f, 'utf8');
    const m = /首10字=(.*?)\s*\/\s*末10字=(.*?)\s*\/\s*(?:总字数|字数)=(\d+)/.exec(text);
    if (m) {
      const anchor = { first10: m[1].trim(), last10: m[2].trim(), wordCount: parseInt(m[3], 10) };
      return { anchor, anchor_ok: disc.validAnchor(anchor), source: '00-原话.md' };
    }
    return { anchor: null, anchor_ok: false, source: '00-原话.md' };
  } catch (_) { return { anchor: null, anchor_ok: false, source: '00-原话.md' }; }
}
function runCheckOnly(args, cfg, nowD) {
  const root = args.project;
  const itemNo = args.item || null;
  const itemDir = itemNo ? itemDirByNo(root, itemNo) : null;
  const anchorInfo = itemDir ? extractAnchorFromOriginal(itemDir) : { anchor: null, anchor_ok: false, source: null };
  const classification = args.klass || (itemNo ? (itemDir ? 'existing_task_check' : 'item_not_found') : (args.text ? 'unclassified_input' : 'no_task_context'));
  const needsDispatch = args.klass === 'need_multi_ai' ? true : (args.klass === 'pure_qa' || !itemNo ? false : null);
  const watch = inspectWatch(root, cfg, nowD);
  const rec = {
    event: 'no_dispatch', trigger: args.trigger, check_only: true, item: itemNo,
    classification, needs_dispatch: needsDispatch, anchor: anchorInfo.anchor, anchor_ok: anchorInfo.anchor_ok,
    anchor_source: anchorInfo.source, no_dispatch: true, reason: 'check_only_never_dispatches',
    watch_running: watch.running, t3_mode: watch.t3_mode, dry_run: args.dryRun
  };
  if (!args.dryRun) logAudit(root, 'no_dispatch', rec);
  const userReport = (itemNo ? '第 ' + itemNo + ' 条' : '未指定任务编号') + ' check-only：已记录分类=' + classification + '，锚点=' + (anchorInfo.anchor_ok ? '有效' : (anchorInfo.anchor ? '无效' : '无')) +
    '，no_dispatch=true（仅轻量检查，不派发/不建票/不启看护/不耗模型或CLI额度）；watch.running=' + String(watch.running) + '，t3_mode=' + watch.t3_mode + '（非实时；下次触发补查）。';
  const json = {
    ok: true, trigger: args.trigger, check_only: true, item: itemNo, classification,
    anchor: anchorInfo.anchor, anchor_ok: anchorInfo.anchor_ok, no_dispatch: true,
    user_report: userReport, progress: [], blocked: [], actions: [], failures: [],
    watch: { running: watch.running, pid: watch.pid, heartbeat_age_ms: watch.heartbeat_age_ms, t3_mode: watch.t3_mode, realtime_external: false },
    exit_reason: 'ok_no_dispatch'
  };
  return { exitCode: 0, json };
}

// ---------- watch / error trigger：只读+告警+审计；严禁派发/runTask/改WAKE已接/扣预算/启看护 ----------
function runReadOnlyTrigger(args, cfg, nowD) {
  const root = args.project;
  const watch = inspectWatch(root, cfg, nowD);
  const alerts = [];
  const actions = [];
  const progress = [];
  const items = disc.listDiscussionItems(root);
  for (const d of items) {
    const t = d.ticket;
    if (args.item && String(t.task_no) !== args.item) continue;
    const copy = JSON.parse(JSON.stringify(t));
    // 仅内存刷新，不写 discussion/STATUS/INDEX/INBOX/WAKE
    disc.refreshReplies(d.itemDir, copy, { now: nowD });
    progress.push({ item: String(t.task_no), ticket_id: t.ticket_id, status: copy['状态'], unreplied: (copy['未回名单'] || []).slice(), replies: copy['回复数'] || 0, terminal: disc.isTerminal(copy['状态']) });
    if (disc.isTerminal(copy['状态'])) continue;
    const last = copy.last_reply_at || copy.created_at;
    const lastMs = parseTsMs(last) || 0;
    const noReplyMs = nowD.getTime() - lastMs;
    if (copy['未回名单'] && copy['未回名单'].length && noReplyMs >= (cfg.t3Ms || 60 * 60 * 1000)) {
      const a = {
        type: 'alert_only_no_retry', alert: 't3_no_reply', item: String(t.task_no), ticket_id: t.ticket_id,
        unanswered: copy['未回名单'].slice(), no_reply_ms: noReplyMs, t3_ms: cfg.t3Ms || 60 * 60 * 1000,
        no_retry: true, no_dispatch: true
      };
      alerts.push(a);
      actions.push(a);
      logAudit(root, 't3_no_reply_alert', Object.assign({ trigger: args.trigger, wake_id: args.wakeId || null }, a));
    }
  }
  const userReport = (args.trigger === 'watch' ? '看护只读轮' : 'error 触发只读记录') +
    '：不派发、不启动worker、不改WAKE为已接/派发中、不扣预算、不启看护；告警=' + alerts.length +
    '；watch.running=' + String(watch.running) + '，t3_mode=' + watch.t3_mode + '（非实时；仅活跃期看护+下次触发补查，未部署/看护崩溃不保证）。';
  if (args.trigger === 'error') {
    logAudit(root, 'secretary_trigger', {
      trigger: 'error', item: args.item || null, wake_id: args.wakeId || null, exit_reason: 'error_read_only',
      alerts, watch_running: watch.running, t3_mode: watch.t3_mode, no_dispatch: true
    });
  } else {
    logAudit(root, 'secretary_trigger', {
      trigger: 'watch', item: args.item || null, wake_id: args.wakeId || null, exit_reason: 'watch_read_only',
      alerts: alerts.length, progress, watch_running: watch.running, t3_mode: watch.t3_mode, no_dispatch: true
    });
  }
  return {
    exitCode: 0,
    json: {
      ok: true, trigger: args.trigger, item: args.item || null, user_report: userReport,
      progress, blocked: [], actions, failures: [],
      watch: { running: watch.running, pid: watch.pid, heartbeat_age_ms: watch.heartbeat_age_ms, t3_mode: watch.t3_mode, realtime_external: false },
      alerts, no_dispatch: true, exit_reason: args.trigger === 'error' ? 'error_read_only' : 'watch_read_only'
    }
  };
}

function normalizeStartWatchResult(r) {
  if (!r) return { ok: false, running: false, pid: null, error: 'watch_start_failed' };
  if (r.ok === false) return { ok: false, running: false, pid: null, error: r.error || 'watch_start_failed' };
  return { ok: true, running: r.running !== false, pid: r.pid || null, error: null };
}
async function startWatchProcess(root, itemNos, deps) {
  if (deps && typeof deps.startWatch === 'function') {
    try { return normalizeStartWatchResult(await deps.startWatch({ projectRoot: root, items: itemNos.slice() })); }
    catch (e) { return { ok: false, running: false, pid: null, error: sanitizeErr(e) }; }
  }
  try {
    const args = [path.join(__dirname, 'watch.js'), '--project', root, '--items', itemNos.join(',')];
    const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return { ok: true, running: true, pid: child.pid || null, error: null };
  } catch (e) { return { ok: false, running: false, pid: null, error: sanitizeErr(e) }; }
}

// ---------- 主流程 ----------
async function run(argv, deps) {
  const d = deps || {};
  const args = parseArgs(argv);
  if (args.errors.length) {
    return { exitCode: 2, json: { ok: false, exit_reason: 'bad_args', errors: args.errors, actions: [], failures: [], blocked: [], progress: [], watch: { running: false, pid: null, heartbeat_age_ms: null, t3_mode: null } }, stderr: args.errors.join(',') };
  }
  const root = args.project;
  const env = d.env || process.env;
  const cfg = sec.loadSecretaryConfig(root, env);
  const nowD = nowDate(d.now);
  const nowStr = iso(nowD);
  // W1：关闭态最优先，exit3 且不写任何文件（含 audit/failures/ledger/派生/lock）
  if (!cfg.enabled) {
    const sw = (() => { try { return st.loadProjectSwitches(root); } catch (_) { return {}; } })();
    const t3 = sec.t3Mode(sw);
    return {
      exitCode: 3,
      json: {
        ok: false, trigger: args.trigger, item: args.item || null, check_only: !!args.checkOnly,
        exit_reason: 'feature_disabled', user_report: '秘书触发总开关关闭（secretaryTrigger.enabled=false）：退出码3，未写任何文件。',
        progress: [], blocked: [], actions: [], failures: [],
        watch: { running: false, pid: null, heartbeat_age_ms: null, t3_mode: t3.mode, realtime_external: false }
      },
      stderr: 'feature_disabled'
    };
  }
  if (hasStop(root, args.item)) {
    const mode = args.trigger === 'watch' || args.trigger === 'error' ? 'read_only_no_dispatch' : 'stop_no_dispatch';
    logAudit(root, 'secretary_trigger', { trigger: args.trigger, item: args.item || null, exit_reason: 'stop', mode });
    return {
      exitCode: 5,
      json: {
        ok: false, trigger: args.trigger, item: args.item || null, user_report: '检测到 STOP：本轮不派发、不启动看护、不改 WAKE/预算。',
        progress: [], blocked: [{ reason: 'STOP' }], actions: [], failures: [],
        watch: (() => { const w = inspectWatch(root, cfg, nowD); return { running: w.running, pid: w.pid, heartbeat_age_ms: w.heartbeat_age_ms, t3_mode: w.t3_mode, realtime_external: false }; })(),
        exit_reason: 'stop'
      },
      stderr: 'STOP'
    };
  }
  if (args.checkOnly) return runCheckOnly(args, cfg, nowD);
  if (args.trigger === 'watch' || args.trigger === 'error' || args.noDispatchFlag) {
    const ro = runReadOnlyTrigger(args, cfg, nowD);
    return ro;
  }

  // 普通 user/worker 触发：先拿全局秘书锁
  const lockRes = acquireSecretaryLock(root, { now: nowD });
  if (!lockRes.ok) {
    return {
      exitCode: 4,
      json: {
        ok: false, trigger: args.trigger, item: args.item || null, exit_reason: lockRes.error,
        user_report: '全局秘书锁忙（owner 未被证实死亡，不抢占）：本轮未派发。',
        progress: [], blocked: [{ reason: lockRes.error, holder: lockRes.holder || null }], actions: [], failures: [],
        watch: (() => { const w = inspectWatch(root, cfg, nowD); return { running: w.running, pid: w.pid, heartbeat_age_ms: w.heartbeat_age_ms, t3_mode: w.t3_mode, realtime_external: false }; })(),
        holder: lockRes.holder || null
      },
      stderr: lockRes.error
    };
  }
  if (lockRes.reclaimed) logAudit(root, 'secretary_lock_reclaimed', { reclaimed_holder: lockRes.reclaimed, reason: 'owner_dead_verified' });

  const actions = [];
  const blocked = [];
  const failures = [];
  const progress = [];
  let watchInfo = inspectWatch(root, cfg, nowD);
  let watchRestartNeeded = false;
  let watchWasStale = false;
  let budgetInfo = null;
  try {
    if (watchInfo.stale) {
      watchWasStale = true;
      clearStaleWatch(root, watchInfo);
      logAudit(root, 'watch_stale_detected', { heartbeat_age_ms: watchInfo.heartbeat_age_ms, pid: watchInfo.pid, threshold_ms: cfg.heartbeatStaleMs });
    }
    // 可选：新建讨论票（开启态、user/worker 触发；check-only 已在上面返回，永不建票）
    const existingNewDir = args.item ? itemDirByNo(root, args.item) : null;
    const existingNewTicket = existingNewDir && exists(disc.ticketPath(existingNewDir)) ? disc.readTicket(existingNewDir) : null;
    if (args.newDiscussion && existingNewTicket) {
      // 幂等：指定 --item 已存在讨论票时不再建第二张票，按现有票继续本轮
      actions.push({ type: 'discussion_ticket_exists', item: args.item, ticket_id: existingNewTicket.ticket_id });
    } else if (args.newDiscussion) {
      if (!args.participants.length || !args.text) {
        return {
          exitCode: 2,
          json: {
            ok: false, trigger: args.trigger, exit_reason: 'bad_args', errors: ['new_discussion_requires_participants_and_text'],
            user_report: '新建讨论票需要 --participants 与 --text。', progress: [], blocked: [], actions: [], failures: [],
            watch: { running: watchInfo.running, pid: watchInfo.pid, heartbeat_age_ms: watchInfo.heartbeat_age_ms, t3_mode: watchInfo.t3_mode, realtime_external: false }
          },
          stderr: 'bad_args'
        };
      }
      const cr = disc.createTicket(root, {
        taskNo: args.item || null, topic: args.topic || '讨论', participants: args.participants,
        original_text: args.text, now: nowD, cliAgents: getCliAgents(), perAgent: audit.AUTO_GRANT_PER_AGENT
      });
      if (!cr.ok) {
        const f = { kind: 'ticket_create_failed', error: cr.error || 'unknown' };
        failures.push(f); appendFailure(root, f);
        actions.push({ type: 'ticket_create_failed', error: f.error });
      } else {
        args.item = cr.taskNo;
        const b = cr.budget && cr.budget.budget ? cr.budget.budget : null;
        budgetInfo = b ? { budget_id: b.budget_id, approvedTotal: b.approvedTotal, autoGranted: b.autoGranted, grantPolicy: b.grantPolicy, approvedPerAgent: b.approvedPerAgent } : budgetInfo;
        actions.push({
          type: 'discussion_ticket_created', item: cr.taskNo, ticket_id: cr.ticket.ticket_id,
          participants: cr.ticket.participants, wakes: cr.ticket.wakes, budget_id: cr.ticket.budget_id || (b && b.budget_id) || null,
          approvedTotal: b ? b.approvedTotal : null, autoGranted: b ? b.autoGranted : null
        });
        logAudit(root, 'discussion_ticket_created', {
          ticket_id: cr.ticket.ticket_id, task_no: cr.taskNo, participants: cr.ticket.participants,
          wakes: cr.ticket.wakes, budget_id: cr.ticket.budget_id || (b && b.budget_id) || null,
          approvedTotal: b ? b.approvedTotal : null, autoGranted: b ? b.autoGranted : null, grantPolicy: b ? b.grantPolicy : null
        });
        progress.push({ item: cr.taskNo, ticket_id: cr.ticket.ticket_id, status: cr.ticket['状态'], unreplied: cr.ticket['未回名单'].slice(), action: 'ticket_created', budget_id: cr.ticket.budget_id || null });
      }
    }
    // 选择本轮讨论票
    let entries = disc.listDiscussionItems(root).map((x) => ({ itemDir: x.itemDir, dirName: x.dirName, taskNo: String(x.ticket.task_no), ticket: x.ticket }));
    if (args.item) entries = entries.filter((e) => e.taskNo === args.item);
    if (!args.newDiscussion && args.trigger === 'user' && args.topic && args.text && !entries.length) {
      // 由 --topic/--text 推断的新建分支兜底（--item 指定新号时也生效）
      const cr = disc.createTicket(root, {
        taskNo: args.item || null, topic: args.topic, participants: args.participants.length ? args.participants : getCliAgents(),
        original_text: args.text, now: nowD, cliAgents: getCliAgents(), perAgent: audit.AUTO_GRANT_PER_AGENT
      });
      if (cr.ok) {
        args.item = cr.taskNo;
        actions.push({ type: 'discussion_ticket_created', item: cr.taskNo, ticket_id: cr.ticket.ticket_id, participants: cr.ticket.participants, wakes: cr.ticket.wakes });
        progress.push({ item: cr.taskNo, ticket_id: cr.ticket.ticket_id, status: cr.ticket['状态'], unreplied: cr.ticket['未回名单'].slice(), action: 'ticket_created' });
        entries = disc.listDiscussionItems(root).map((x) => ({ itemDir: x.itemDir, dirName: x.dirName, taskNo: String(x.ticket.task_no), ticket: x.ticket })).filter((e) => !args.item || e.taskNo === args.item);
      }
    }
    const adapter = d.adapter || createDefaultAdapter();
    const ctx = { root, nowDate: nowD, now: nowStr, adapter, dryRun: !!args.dryRun, maxAttempts: args.maxAttempts };
    for (const entry of entries) {
      const round = disc.applyRound(root, entry.itemDir, { now: nowD, timeoutMs: cfg.discussionTimeoutMs });
      if (!round.ok) {
        const f = { kind: 'discussion_round_failed', item: entry.taskNo, error: round.error || 'unknown' };
        failures.push(f); if (!args.dryRun) appendFailure(root, f);
        continue;
      }
      entry.ticket = round.ticket;
      if (round.projection && round.projection.mismatch) {
        actions.push({ type: 'discussion_status_repaired', item: entry.taskNo, ticket_id: round.ticket.ticket_id, reason: 'discussion_status_mismatch' });
      }
      if (!args.dryRun) {
        logAudit(root, 'discussion_round', {
          item: entry.taskNo, ticket_id: round.ticket.ticket_id, status: round.ticket['状态'],
          replies: round.ticket['回复数'], unreplied: round.ticket['未回名单'], repaired: !!(round.projection && round.projection.mismatch)
        });
      }
      // worker 完成回调：把对应 dispatch-state 标 done（不扣预算、不改 ticket 权威字段）
      if (args.trigger === 'worker' && args.wakeId && !args.dryRun) {
        const sf = path.join(entry.itemDir, 'outbox', 'dispatch-state', safeWakeId(args.wakeId) + '.json');
        const prev = readJson(sf);
        if (prev) {
          writeJson(sf, Object.assign({}, prev, { status: 'done', finished_at: nowStr, updated_at: nowStr }));
          actions.push({ type: 'worker_completed', item: entry.taskNo, wake_id: args.wakeId, status: 'done', ticket_id: round.ticket.ticket_id });
        }
      }
      const disp = await dispatchTicket(ctx, round.ticket, entry);
      actions.push(...disp.actions);
      blocked.push(...disp.blocked);
      failures.push(...disp.failures);
      progress.push(...disp.progress);
      if (disp.budget) budgetInfo = disp.budget;
    }
    // 若 --item 指向非讨论任务，也记录其当前 STATUS（只读）
    if (args.item && !entries.length) {
      const idir = itemDirByNo(root, args.item);
      if (idir && exists(path.join(idir, 'STATUS.md'))) {
        const s = sc.readStatus(path.join(idir, 'STATUS.md'));
        progress.push({ item: args.item, phase: s.phase, waiting: s.waiting, basis: s.basis, action: 'status_only' });
      }
    }
    // 看护：只有 user/worker 普通触发可启动/重启；watch busy 或 dry-run 不启动
    if (!args.dryRun && !args.noDispatchFlag) {
      const active = watchMod.collectActive(root, { items: args.item ? [args.item] : [] });
      if (active.length) {
        watchInfo = inspectWatch(root, cfg, nowD);
        if (!watchInfo.running) {
          const started = await startWatchProcess(root, active.map((x) => x.item_no), d);
          if (started.ok && started.running) {
            watchRestartNeeded = true;
            watchInfo = Object.assign({}, watchInfo, { running: true, pid: started.pid, heartbeat_age_ms: 0 });
            const evt = watchWasStale ? 'watch_restarted' : 'watch_started';
            logAudit(root, evt, { item_nos: active.map((x) => x.item_no), pid: started.pid, heartbeat_stale_threshold_ms: cfg.heartbeatStaleMs });
            actions.push({ type: watchWasStale ? 'watch_restarted' : 'watch_started', items: active.map((x) => x.item_no), pid: started.pid });
          } else {
            const wf = { kind: 'watch_start_failed', error: started.error || 'unknown', items: active.map((x) => x.item_no) };
            failures.push(wf); appendFailure(root, wf);
            actions.push({ type: 'watch_not_started', items: active.map((x) => x.item_no), error: started.error || 'watch_start_failed' });
            blocked.push({ reason: 'watch_not_running', detail: started.error || null });
          }
        }
      } else {
        watchInfo = Object.assign({}, watchInfo, { running: false, pid: null, heartbeat_age_ms: null });
      }
    } else {
      watchInfo = inspectWatch(root, cfg, nowD);
    }
    const activeItems = watchMod.collectActive(root, { items: args.item ? [args.item] : [] }).map((x) => x.item_no);
    const watchOut = {
      running: !!watchInfo.running, pid: watchInfo.running ? (watchInfo.pid || null) : null,
      heartbeat_age_ms: watchInfo.heartbeat_age_ms === undefined ? null : watchInfo.heartbeat_age_ms,
      t3_mode: watchInfo.t3_mode, realtime_external: false
    };
    const itemForReport = args.item || (entries[0] && entries[0].taskNo) || null;
    const startedCount = actions.filter((a) => a.type === 'worker_started').length;
    const budgetPart = budgetInfo ? (' 预算：' + (budgetInfo.budget_id || 'n/a') + '，approvedTotal=' + budgetInfo.approvedTotal + '，used=' + budgetInfo.totalUsed + '，autoGranted=' + String(budgetInfo.autoGranted) + '。') : '';
    const userReport = (itemForReport ? '第 ' + itemForReport + ' 条' : '本轮') + ' 秘书触发完成（' + args.trigger + '）：启动=' + startedCount +
      '，等待=' + blocked.length + '，失败=' + failures.length + '，看护 watch.running=' + String(watchOut.running) +
      '，t3_mode=' + watchOut.t3_mode + '（非实时；仅活跃期看护+下次触发补查，未部署/崩溃不保证）。' + budgetPart +
      ' 半自动引导、无宿主 hook、需当前 AI 主动调用；默认关闭、本轮 0 真实 CLI/模型' + (args.dryRun ? '（dry-run 未落盘派发）' : '') + '。';
    const exitReason = failures.length ? 'completed_with_failures' : 'ok';
    const exitCode = failures.length ? 1 : 0;
    if (!args.dryRun) {
      logAudit(root, 'secretary_trigger', {
        trigger: args.trigger, item: itemForReport, wake_id: args.wakeId || null, exit_reason: exitReason,
        actions: actions.length, blocked: blocked.length, failures: failures.length,
        worker_started: startedCount, watch_running: watchOut.running, watch_restarted: watchRestartNeeded,
        t3_mode: watchOut.t3_mode, active_items: activeItems, dry_run: !!args.dryRun
      });
    }
    return {
      exitCode,
      json: {
        ok: exitCode === 0, trigger: args.trigger, item: itemForReport,
        user_report: userReport, progress, blocked, actions, failures,
        watch: watchOut, active_items: activeItems, budget: budgetInfo,
        exit_reason: exitReason, dry_run: !!args.dryRun
      }
    };
  } catch (e) {
    const f = { kind: 'exception', error: sanitizeErr(e) };
    failures.push(f); appendFailure(root, f);
    try { logAudit(root, 'secretary_trigger', { trigger: args.trigger, item: args.item || null, exit_reason: 'exception', error: f.error }); } catch (_) {}
    const w = inspectWatch(root, cfg, nowD);
    return {
      exitCode: 1,
      json: {
        ok: false, trigger: args.trigger, item: args.item || null, exit_reason: 'exception',
        user_report: '秘书触发异常：' + f.error, progress, blocked, actions, failures,
        watch: { running: w.running, pid: w.pid, heartbeat_age_ms: w.heartbeat_age_ms, t3_mode: w.t3_mode, realtime_external: false }
      },
      stderr: f.error
    };
  } finally {
    releaseSecretaryLock(root);
  }
}

module.exports = {
  VALID_TRIGGERS, getCliAgents, get CLI_AGENTS() { return getCliAgents(); }, SECRETARY_LOCK_SCHEMA,
  parseArgs, acquireSecretaryLock, releaseSecretaryLock, checkLockOwnerAlive,
  inspectWatch, extractAnchorFromOriginal, dispatchTicket, createDefaultAdapter,
  run, lockPath, auditPath, failuresPath
};

// 子进程模式：独立讨论 worker 只做“确认已启动”标记，不调用任何真实 CLI/模型
function runWorkerJob(jobFile) {
  try {
    const job = readJson(jobFile);
    if (!job || !job.wake_id || !job.item_dir) return 1;
    const outboxDir = path.join(job.item_dir, 'outbox');
    const dir = path.join(outboxDir, 'dispatch-state');
    audit.ensureDir(dir);
    writeJson(path.join(dir, safeWakeId(job.wake_id) + '.worker.json'), {
      schema: 'discussion-worker-confirm/v1', wake_id: job.wake_id, target: job.target, attempt: job.attempt,
      pid: process.pid, started_at: iso(), mode: 'offline_no_cli', job_file: path.basename(jobFile)
    });
    return 0;
  } catch (_) { return 1; }
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const wi = argv.indexOf('--discussion-worker-job');
  if (wi >= 0 && argv[wi + 1]) {
    process.exit(runWorkerJob(argv[wi + 1]));
  } else {
    run(argv).then((r) => {
      if (r.stderr) process.stderr.write(String(r.stderr) + '\n');
      if (argv.includes('--json')) process.stdout.write(JSON.stringify(r.json || {}) + '\n');
      else process.stdout.write((r.json && (r.json.user_report || r.json.exit_reason)) + '\n');
      process.exit(r.exitCode);
    }).catch((e) => {
      process.stderr.write(String(e && e.stack ? e.stack : e) + '\n');
      process.exit(1);
    });
  }
}