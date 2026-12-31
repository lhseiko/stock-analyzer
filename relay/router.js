'use strict';
// relay/router.js — 路由、转移表、WAKE 消费/锁/过期/幂等、STOP、单实例、编排
const fs = require('fs');
const path = require('path');
const audit = require('./audit');
const { sha256, writeAtomic, nowIso, canCall, recordConsume, loadBudget, saveBudget, createAudit } = audit;
const sc = require('./scanner');
const pk = require('./packet');
const ex = require('./executor');
const wr = require('./writer');
const dshObs = require('./dsh-observations');
const ar = require('./agent-roster');
const rr = require('./review-roster');

function defaultRoster() { return ar.loadRoster(path.join(__dirname, '..'), { noSnapshot: true, noAlert: true }); }
function getCliAgents(projectRoot) {
  const root = projectRoot ? (path.basename(projectRoot) === 'dialogue' ? path.dirname(projectRoot) : projectRoot) : path.join(__dirname, '..');
  const r = ar.loadRoster(root, { noSnapshot: true, noAlert: true });
  return ar.cliAgents(r);
}
function getProposer(projectRoot) {
  const root = projectRoot ? (path.basename(projectRoot) === 'dialogue' ? path.dirname(projectRoot) : projectRoot) : path.join(__dirname, '..');
  const r = ar.loadRoster(root, { noSnapshot: true, noAlert: true });
  return ar.firstWithRole(r, 'proposer');
}
const REASON_BOUND_PHASE = {
  '评审': '待评审', '汇总': '待汇总', '施工': '待执行', '验收': '待验收', '返工': '待执行', '讨论': '待讨论'
};
const PROPONER = getProposer();
const CLI_AGENTS = getCliAgents();

// D4：失败可观测性——stderr 摘要（限长、去换行/竖线、最小脱敏）与上游错误分类
function redactSensitive(text) {
  return String(text || '')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]')
    .replace(/(Authorization\s*:\s*)[^\r\n]+/gi, '$1[redacted]')
    .replace(/(\b(?:api[_-]?key|access[_-]?key)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&"']+)/gi, '$1[redacted]');
}

function tailUnicode(text, maxLen) {
  const chars = Array.from(redactSensitive(text));
  const max = maxLen || 2000;
  return chars.length > max ? chars.slice(-max).join('') : chars.join('');
}

function summarizeStderr(text, maxLen) {
  let s = redactSensitive(text)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\|/g, '/')
    .trim();
  const max = maxLen || 400;
  if (s.length > max) s = s.slice(0, max) + '…[truncated]';
  return s;
}

// 第115条：failure 台账追加（best-effort；写失败绝不掩盖原错误/退出码/预算/WAKE）
function appendFailureRecord(outboxDir, rec) {
  try {
    const L = require('../lib/runtimeBugLedger');
    const root = L.rootFromOutboxDir(outboxDir);
    if (L.hookEnabled(root)) L.recordFailureHook(rec, { source: 'scheduler', component: 'router' });
  } catch (_) {}
  try {
    audit.appendJsonl(path.join(outboxDir, 'failures.jsonl'), rec);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

function classifyFailure(stageError, res) {
  const e = String(stageError || '');
  const out = res || {};
  const combined = String(out.stderr || '') + '\n' + String(out.stdout || '') + '\n' + String(out.error || '');
  if (out.timedOut || e === 'timeout') return 'timeout';
  if (e.startsWith('parse:')) return 'parse';
  if (e.startsWith('extract_fail:') || e.startsWith('gate:')) return 'format';
  if (e.startsWith('write:') || e.startsWith('cosign:')) return 'write';
  if (/^spawn_(failed|error)/.test(e)) return 'spawn';
  if (/\b429\b|AccountQuotaExceeded|quota|rate[_\s-]?limit|配额/i.test(combined)) return 'quota_429';
  if (/spawn_(failed|error)/i.test(String(out.error || ''))) return 'spawn';
  if (e === 'cli_failed') return 'cli_exit';
  if (/^(safety_valve|budget_|state_writeback|packet_invalid)/.test(e)) return 'relay_control';
  return 'other';
}

function checkStop(dialogueDir, itemDir) {
  const a = path.join(dialogueDir, 'STOP');
  const b = path.join(itemDir, 'STOP');
  return { stop: fs.existsSync(a) || fs.existsSync(b), global: fs.existsSync(a), item: fs.existsSync(b) };
}

// ---------- 锁 ----------
function acquireFileLock(lockPath, owner, staleMs) {
  const now = Date.now();
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeSync(fd, JSON.stringify({ owner, time: now }));
    fs.closeSync(fd);
    return { ok: true, owner };
  } catch (e) {
    let info = null;
    try { info = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (_) {}
    if (info && now - info.time > (staleMs || 60000)) {
      try { fs.unlinkSync(lockPath); } catch (_) {}
      try {
        const fd = fs.openSync(lockPath, 'wx');
        fs.writeSync(fd, JSON.stringify({ owner, time: Date.now(), tookOverStale: true }));
        fs.closeSync(fd);
        return { ok: true, owner, tookOverStale: true };
      } catch (e2) { return { ok: false, error: 'lock_busy' }; }
    }
    return { ok: false, error: 'lock_busy', holder: info };
  }
}

function releaseFileLock(lockPath, owner) {
  try {
    const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (info.owner === owner) fs.unlinkSync(lockPath);
    return true;
  } catch (_) { return false; }
}

function acquireInstanceLock(outboxDir, owner) {
  return acquireFileLock(path.join(outboxDir, 'instance.lock'), owner || 'relay', 60000);
}
function releaseInstanceLock(outboxDir, owner) {
  return releaseFileLock(path.join(outboxDir, 'instance.lock'), owner || 'relay');
}
function acquireWakeLock(dialogueDir, owner) {
  return acquireFileLock(path.join(dialogueDir, 'WAKE.lock'), owner || 'relay', 60000);
}
function releaseWakeLock(dialogueDir, owner) {
  return releaseFileLock(path.join(dialogueDir, 'WAKE.lock'), owner || 'relay');
}

// ---------- WAKE 过期判定 ----------
function statusBasisOf(status) { return status.phase + ' / ' + status.basis; }

function checkExpiry(row, status, now) {
  if (!row.ok) return { expired: false, invalid: true, error: row.error };
  // L1：依据STATUS 与当前 STATUS（阶段/更新时间）不一致
  if (row.basis !== statusBasisOf(status)) return { expired: true, layer: 'L1', reason: 'basis_mismatch' };
  // L2：事由绑定阶段已越过（会签复用 reason=评审，待会签阶段且备注含会签时不算越过）
  const bound = REASON_BOUND_PHASE[row.reason];
  if (bound && bound !== status.phase) {
    const cosignResume = row.reason === '评审' && status.phase === '待会签' && /会签/.test(row.note || '');
    if (!cosignResume) return { expired: true, layer: 'L2', reason: 'phase_passed' };
  }
  // L3：待接超 24h 且 STATUS 未变 → 只提示 ASK，不判过期
  if (row.state === '待接') {
    const t = Date.parse((row.time || '').replace(' ', 'T'));
    const cur = Date.parse((status.basis || '').replace(' ', 'T'));
    if (!isNaN(t) && !isNaN(cur) && now && now.getTime() - t > 24 * 3600 * 1000 && cur <= t) {
      return { expired: false, ask: true, reason: 'zombie_24h_hint' };
    }
  }
  return { expired: false };
}

// ---------- 更新单行（保留其余行与原有换行风格不变） ----------
function replaceRow(text, lineNo, newLine) {
  const s = String(text);
  const eol = s.includes('\r\n') ? '\r\n' : '\n';
  const lines = s.split(/\r?\n/);
  if (lineNo < 1 || lineNo > lines.length) return { ok: false, error: 'line_out_of_range' };
  const orig = lines.slice();
  lines[lineNo - 1] = newLine;
  const diff = [];
  for (let i = 0; i < orig.length; i++) if (orig[i] !== lines[i]) diff.push(i);
  return { ok: true, text: lines.join(eol), old: orig[lineNo - 1], newLine, diffLines: diff.length };
}

function setWakeState(text, lineNo, newState, noteAppend) {
  const lines = String(text).split(/\r?\n/);
  const raw = lines[lineNo - 1];
  const cols = sc.splitWakeLine(raw);
  if (cols.length < 6) return { ok: false, error: 'bad_row' };
  cols[4] = newState;
  if (noteAppend) cols[6] = (cols[6] ? cols[6] + ' ‖ ' : '') + noteAppend;
  const newLine = cols.join(' | ');
  return replaceRow(text, lineNo, newLine);
}

// ---------- 幂等：同键非终态去重 ----------
function addWakeRowIdempotent(wakeText, rowSpec, opts) {
  const o = opts || {};
  const rows = sc.parseWake(wakeText);
  const sameKey = rows.filter((r) => r.ok && r.item === rowSpec.item && r.reason === rowSpec.reason && r.target === rowSpec.target);
  const active = sameKey.find((r) => !sc.isTerminal(r.state));
  if (active && !sc.isTerminal(rowSpec.state)) {
    const tag = o.relay
      ? '重复触发 ' + (rowSpec.time || nowIso()).slice(0, 16)
      : '第 ' + (sameKey.length + 1) + ' 次要求：' + String(o.summary || '重复要求').slice(0, 30);
    const upd = setWakeState(wakeText, active.lineNo, active.state, tag);
    return { ok: true, added: false, updated: true, text: upd.text, lineNo: active.lineNo };
  }
  const newLine = sc.buildWakeLine(rowSpec);
  const base = String(wakeText).replace(/\r\n/g, '\n').replace(/\n*$/, '\n');
  return { ok: true, added: true, text: base + newLine + '\n', line: newLine };
}

// ---------- 回收：派发中 TTL ----------
// P1：117 异步行（note/claimInfo 带 wake_id=）不得仅凭 30 分钟 TTL 回收；
// 必须 TTL ≥ T3(60min)+余量，且按 wake_id 核 ai-state 已终态或 worker PID+启动时间已死；不能核实→跳过并标 pending。
function reclaimStaleClaims(wakeText, now, ttlMin, opts) {
  const o = opts || {};
  const ttl = (ttlMin || 30) * 60000;
  const rows = sc.parseWake(wakeText);
  let text = wakeText;
  const reclaimed = [];
  const pending = [];
  for (const r of rows) {
    if (!r.ok || r.state !== '派发中') continue;
    const hay = String(r.claimInfo || '') + ' ' + String(r.note || '');
    const wm = /wake_id=([^\s‖|]+)/.exec(hay);
    const isAsync = !!wm;
    let effectiveTtl = ttl;
    if (isAsync) {
      const t3Floor = (o.t3Ms !== undefined ? o.t3Ms : 60 * 60000) + (o.marginMs !== undefined ? o.marginMs : 5 * 60000);
      effectiveTtl = Math.max(ttl, t3Floor);
    }
    const m = /派发中\s+\S+\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/.exec(r.claimInfo || r.note || '');
    const t = m ? Date.parse(m[1].replace(' ', 'T')) : Date.parse((r.time || '').replace(' ', 'T'));
    if (isNaN(t) || !now || now.getTime() - t <= effectiveTtl) continue;
    if (isAsync) {
      const stMod = require('./ai-state');
      const ck = stMod.canReclaimWakeRow(r, o.aiState || null, Object.assign({ wake_id: wm[1], now: now.getTime() }, o.identityOpts || {}));
      if (!ck.allowed) {
        pending.push({ lineNo: r.lineNo, wake_id: wm[1], reason: ck.reason || 'unverified', pending: true });
        continue;
      }
    }
    const cm = /回收次数=(\d+)/.exec(r.note || '');
    const cnt = (cm ? parseInt(cm[1], 10) : 0) + 1;
    const newState = cnt >= 2 ? '待用户' : '待接';
    const note = '派发超时回收(回收次数=' + cnt + ')' + (cnt >= 2 ? '；≥2 次→待用户+ASK' : '');
    const upd = setWakeState(text, r.lineNo, newState, note);
    if (upd.ok) { text = upd.text; reclaimed.push({ lineNo: r.lineNo, state: newState, count: cnt, ask: cnt >= 2 }); }
  }
  return { ok: true, text, reclaimed, pending };
}

// ---------- 转移表（07 §3.5） ----------
function computeExpectedTransition(input) {
  const { phase, waiting, type, agent, remainingReviewers, unsignedReviewers, lastIsProposer, isLastReviewer, summarizer } = input;
  if (['已归档', '待拍板', '待外审', '暂停'].includes(phase)) return { ok: false, error: 'user_or_terminal_phase_no_auto' };
  if (type === 'review_submit') {
    if (phase !== '待评审') return { ok: false, error: 'phase_reject' };
    const rem = (remainingReviewers || []).slice();
    if (isLastReviewer) {
      if (lastIsProposer) return { ok: false, error: 'proposer_cannot_summarize' };
      // M7：禁止取 lastReviewer；汇总方必须来自显式/固定角色/参与方规则，缺失即 fail-closed
      if (!summarizer) return { ok: false, error: 'summarizer_conflict', reason: 'missing' };
      const w = '汇总方(' + summarizer + ')';
      return { ok: true, phase: '待汇总', waiting: w, statusText: '待汇总 / ' + w, expectedFile: '03-评审-' + agent + '.md' };
    }
    if (!rem.length) return { ok: false, error: 'remaining_reviewers_missing' };
    const w = '评审方(' + rem.join(',') + ')';
    return { ok: true, phase: '待评审', waiting: w, statusText: '待评审 / ' + w, expectedFile: '03-评审-' + agent + '.md' };
  }
  if (type === 'summary_submit') {
    if (phase !== '待汇总') return { ok: false, error: 'phase_reject' };
    const uns = (unsignedReviewers || []).slice();
    const w = uns.length ? '评审方(' + uns.join(',') + ')' : '用户';
    const ph = uns.length ? '待会签' : '待拍板';
    return { ok: true, phase: ph, waiting: w, statusText: ph + ' / ' + w, expectedFile: '07-最终方案.md' };
  }
  if (type === 'cosign') {
    if (phase !== '待会签') return { ok: false, error: 'phase_reject' };
    const uns = (unsignedReviewers || []).slice();
    if (uns.length) {
      const w = '评审方(' + uns.join(',') + ')';
      return { ok: true, phase: '待会签', waiting: w, statusText: '待会签 / ' + w, expectedFile: '07-最终方案.md' };
    }
    return { ok: true, phase: '待拍板', waiting: '用户', statusText: '待拍板 / 用户', expectedFile: '07-最终方案.md' };
  }
  return { ok: false, error: 'unknown_action_type' };
}

// ---------- 全会签认可 → 待拍板 ----------
function judgeCosigns(evalResult) {
  if (evalResult.allSigned) return { transition: { ok: true, phase: '待拍板', waiting: '用户', statusText: '待拍板 / 用户' } };
  return { transition: null };
}

// ---------- 触发文件集合指纹（F4：至少 STATUS、本行/WAKE、原话） ----------
function computeFilesHash(files) {
  const parts = [];
  for (const f of (files || [])) {
    let h = 'MISSING';
    try { h = sha256(fs.readFileSync(f)); } catch (_) {}
    parts.push(path.basename(f) + ':' + h);
  }
  parts.sort();
  return sha256(parts.join('\n'));
}

// ---------- 写回：WAKE 目标行 / STATUS 阶段等谁 / 09 接力包 ----------
function findWakeRowIndex(wakeText, spec) {
  const rows = sc.parseWake(wakeText);
  for (const r of rows) {
    if (!r.ok) continue;
    if (r.item !== spec.item) continue;
    if (spec.reason && r.reason !== spec.reason) continue;
    if (spec.agent && !sc.targetIncludes(r, spec.agent)) continue;
    if (spec.onlyState && r.state !== spec.onlyState) continue;
    return r;
  }
  return null;
}

function claimWakeRow(ctx, wakeFile, rowSpec, owner, now, opts) {
  const lock = acquireWakeLock(ctx.dialogueDir, owner);
  if (!lock.ok) return { ok: false, error: 'wake_lock_busy' };
  try {
    const text = fs.readFileSync(wakeFile, 'utf8');
    let row = null;
    if (ctx.wakeLineNo) {
      row = sc.parseWake(text).find((r) => r.lineNo === ctx.wakeLineNo && r.ok) || null;
    } else {
      row = findWakeRowIndex(text, Object.assign({ onlyState: '待接' }, rowSpec));
    }
    if (!row) return { ok: false, error: 'wake_row_not_found' };
    if (row.state !== '待接') return { ok: false, error: 'wake_row_not_pending', state: row.state };
    const stamp = nowIso(now);
    const o = opts || {};
    const upd = setWakeState(text, row.lineNo, '派发中 ' + owner + ' ' + stamp, o.noteAppend || null);
    if (!upd.ok) return { ok: false, error: upd.error };
    writeAtomic(wakeFile, upd.text);
    return { ok: true, lineNo: row.lineNo, beforeHash: sha256(text), oldLine: row.raw };
  } finally {
    releaseWakeLock(ctx.dialogueDir, owner);
  }
}

function finalizeWakeRow(wakeFile, lineNo, newState, note) {
  const text = fs.readFileSync(wakeFile, 'utf8');
  const upd = setWakeState(text, lineNo, newState, note);
  if (!upd.ok) return { ok: false, error: upd.error };
  writeAtomic(wakeFile, upd.text);
  const after = sc.parseWake(fs.readFileSync(wakeFile, 'utf8')).find((r) => r.lineNo === lineNo);
  if (!after || !after.ok || after.state !== newState) return { ok: false, error: 'wake_readback_mismatch' };
  return { ok: true, lineNo, state: newState, hash: sha256(fs.readFileSync(wakeFile)) };
}

function write09Line(itemDir, line) {
  const f = path.join(itemDir, '09-接力包.md');
  const pre = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '# 09-接力包\n';
  const sep = pre.endsWith('\n') ? '' : '\n';
  const next = pre + sep + line + '\n';
  writeAtomic(f, next);
  return { ok: true, file: f, line };
}

function updateStatusFile(statusFile, exp, time, opts) {
  const o = opts || {};
  const cur = fs.readFileSync(statusFile, 'utf8');
  const curHash = sha256(Buffer.from(cur, 'utf8'));
  if (o.expectedHash && o.expectedHash !== curHash) {
    return { ok: false, error: 'status_write_conflict', expected_hash: o.expectedHash, actual_hash: curHash };
  }
  const r = wr.applyStatusTransition(cur, exp.phase, exp.waiting, time);
  if (!r.ok) return r;
  // 四步写回：临时写→原子 rename→读回校验→审计；rename 前再核一次磁盘未被外部并发修改
  const beforeWrite = fs.readFileSync(statusFile, 'utf8');
  if (beforeWrite !== cur) return { ok: false, error: 'status_write_conflict', reason: 'changed_before_write' };
  writeAtomic(statusFile, r.text);
  const back = sc.readStatus(statusFile);
  if (back.phase !== exp.phase || back.waiting !== exp.waiting) return { ok: false, error: 'status_readback_mismatch' };
  // 第 148 条：STATUS 写回成功后 fail-soft 刷新统一任务状态清单（失败只告警，不回滚 STATUS）
  try {
    const ts = require('./task-status');
    const rr = ts.refreshTaskStatus(ts.projectRootFromStatusFile(statusFile), { reason: 'router.updateStatusFile' });
    if (rr && rr.ok === false) console.warn('[task-status] 刷新失败（不影响 STATUS 写回）：' + rr.error);
  } catch (e) {
    console.warn('[task-status] 刷新异常（不影响 STATUS 写回）：' + (e && e.message ? e.message : String(e)));
  }
  return { ok: true, phase: back.phase, waiting: back.waiting, hash: sha256(fs.readFileSync(statusFile)), written_hash: sha256(Buffer.from(r.text, 'utf8')) };
}

// ---------- 编排单行（CLI 路径） ----------
// ctx: {dialogueDir, itemDir, outboxDir, audit, budget, cfg, now, item, itemNo, agent, role, reason, files,
//       remainingReviewers, isLastReviewer, lastIsProposer, originalFile, wakeFile, statusFile,
//       spawn, timeoutMs, eventName, owner, onAfterCli, onBeforeWrite}
async function handleCliRow(ctx) {
  const dialogueDir = ctx.dialogueDir;
  const itemDir = ctx.itemDir;
  const outboxDir = ctx.outboxDir;
  const wakeFile = ctx.wakeFile || path.join(dialogueDir, 'WAKE.md');
  const statusFile = ctx.statusFile || path.join(itemDir, 'STATUS.md');
  const originalFile = ctx.originalFile || path.join(itemDir, '00-原话.md');
  const itemNo = String(ctx.itemNo || '109');
  const itemLabel = ctx.item || ('第 ' + itemNo + ' 条');
  const reason = ctx.reason || '评审';
  const owner = ctx.owner || 'relay';
  const now = ctx.now ? new Date(ctx.now) : new Date();
  const auditObj = ctx.audit || createAudit(outboxDir);
  // 第123条：预算/次数仅作统计与历史留痕；无 budget.json 或旧 0 额账本均不阻断派发
  let budget = ctx.budget || null;
  const actionType = ctx.actionType || 'review_submit';
  const effectiveTimeoutMs = (typeof ctx.timeoutMs === 'number' && ctx.timeoutMs > 0) ? ctx.timeoutMs : 120000;
  let packetSha = null;
  function writeFailure(stageError, res, extra) {
    try {
      const ex0 = extra || {};
      const errorClass = ex0.error_class || classifyFailure(stageError, res);
      const r = res || {};
      const rec = {
        ts: nowIso(ex0.time || new Date()),
        item: itemNo,
        agent: ctx.agent,
        action_type: actionType,
        error: stageError,
        error_class: errorClass,
        stage: errorClass,
        timeout_ms: ex0.timeout_ms !== undefined ? ex0.timeout_ms : effectiveTimeoutMs,
        duration_ms: typeof r.durationMs === 'number' ? r.durationMs : null,
        exit_code: r.code !== undefined ? r.code : null,
        timed_out: !!r.timedOut,
        residual: r.residual !== undefined ? r.residual : null,
        stdout_bytes: Buffer.byteLength(String(r.stdout || ''), 'utf8'),
        stderr_bytes: Buffer.byteLength(String(r.stderr || ''), 'utf8'),
        stdout_tail: tailUnicode(r.stdout, 2000),
        stderr_tail: tailUnicode(r.stderr, 2000),
        packet_sha256: packetSha,
        approvedTotal: budget ? (Number(budget.approvedTotal) || 0) : 0,
        totalUsed: budget ? (Number(budget.totalUsed) || 0) : 0,
        perAgent: budget && budget.perAgent ? Object.assign({}, budget.perAgent) : {},
        retried: false
      };
      appendFailureRecord(outboxDir, rec);
    } catch (_) {}
  }
  if (!budget) {
    try { budget = loadBudget(outboxDir); } catch (e) {
      writeFailure('budget_load_failed:' + e.message, null, { error_class: 'relay_control' });
      return { ok: false, error: 'budget_load_failed:' + e.message };
    }
  }

  const stop = checkStop(dialogueDir, itemDir);
  if (stop.stop) return { ok: false, stopped: true, error: 'STOP_present' };

  // 触发/输入文件指纹：在任何状态写入之前计算（STATUS、原话、任务输入；不含会被本流程改写的 WAKE 状态行，
  // 否则一次失败改写 WAKE 后指纹必变，安全阀永远无法命中）
  const triggerFiles = [statusFile, originalFile].concat(ctx.triggerFiles || []);
  const filesHash = computeFilesHash(triggerFiles);

  // F4：安全阀前置检查——上次同因失败且触发文件未变，本次再尝试即算同因第 2 次 → 启动 CLI 前停
  let preStateValve = null;
  if (budget.lastFingerprint && budget.lastStopReason) {
    const fpSame = {
      task_no: String(budget.lastFingerprint.task_no || ''),
      target: budget.lastFingerprint.target || '',
      stop_reason: budget.lastStopReason,
      files_hash: filesHash
    };
    const sameTaskTarget = fpSame.task_no === itemNo && fpSame.target === ctx.agent && budget.lastFingerprint.files_hash === filesHash;
    if (sameTaskTarget) {
      audit.noteAttempt(budget, fpSame);
      try { saveBudget(outboxDir, budget); } catch (e) {
        writeFailure('budget_save_failed:' + e.message, null, { error_class: 'relay_control' });
        return { ok: false, error: 'budget_save_failed:' + e.message };
      }
      const sv = audit.checkSafetyValve(budget, fpSame);
      auditObj.log('safety_valve_precheck', { stop: sv.stop, fingerprint: fpSame, repeatReasonCount: budget.repeatReasonCount });
      if (sv.stop) {
        // 目标行改待用户（不启动 CLI、不扣新次数）
        try {
          const wt = fs.existsSync(wakeFile) ? fs.readFileSync(wakeFile, 'utf8') : '';
          const rows = sc.parseWake(wt).filter((r) => r.ok && r.item === itemLabel && r.reason === reason && sc.targetIncludes(r, ctx.agent));
          const targetRow = rows.reverse().find((r) => r.state === '失败' || r.state === '待接' || r.state === '派发中');
          if (targetRow) finalizeWakeRow(wakeFile, targetRow.lineNo, '待用户', '安全阀停：连续同因同指纹2次，文件未变，待用户裁决');
        } catch (_) {}
        auditObj.log('safety_valve_stop', { error: 'safety_valve_stop', fingerprint: fpSame });
        writeFailure('safety_valve_stop', null, { error_class: 'relay_control' });
        preStateValve = { stop: true, reason: 'same_fingerprint_twice', fingerprint: fpSame };
        return { ok: false, error: 'safety_valve_stop', retried: false, valve: preStateValve };
      }
    }
  }

  // 第123条：次数/额度硬门已取消；canCall 只保留 60 秒冷却语义，STOP/安全阀/闸门仍在各自位置生效
  const b = canCall(budget, ctx.cfg, ctx.agent, now);
  if (!b.allowed) {
    auditObj.log('cooldown_block', { agent: ctx.agent, blockedBy: b.blockedBy, wake_id: ctx.wake_id || null });
    return { ok: false, error: 'cooldown60s', blockedBy: b.blockedBy };
  }

  let exp;
  if (actionType === 'acceptance_submit') {
    if (ctx.phase !== '待验收') {
      writeFailure('transition_reject:phase_reject', null, { error_class: 'other' });
      return { ok: false, error: 'transition_reject:phase_reject' };
    }
    const projRootA = ctx.cwd || ctx.projectRoot || path.join(__dirname, '..');
    const constructionAgent = ctx.constructionAgent || ar.firstWithRole(ar.loadRoster(projRootA, { noSnapshot: true, noAlert: true }), 'builder');
    if (!constructionAgent) {
      writeFailure('construction_agent_unresolved', null, { error_class: 'relay_control' });
      return { ok: false, error: 'construction_agent_unresolved' };
    }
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
      try {
        const S = require('./scheduler-v16');
        const stText = fs.existsSync(statusFile) ? fs.readFileSync(statusFile, 'utf8') : '';
        const c11 = path.join(itemDir, '11-拍板.md');
        const projRoot = ctx.cwd || ctx.projectRoot || path.join(__dirname, '..');
        const roster = ar.loadRoster(projRoot, { noSnapshot: true });
        const fixedSummarizer = ctx.fixedSummarizer || ar.firstWithRole(roster, 'summarizer');
        const allowedSummarizers = ar.membersWithRole(roster, 'summarizer');
        const forbiddenSummarizers = ar.membersWithRole(roster, 'proposer').concat(ar.membersWithRole(roster, 'builder'));
        const rSm = S.resolveSummarizer({ statusText: stText, card11Text: fs.existsSync(c11) ? fs.readFileSync(c11, 'utf8') : '', config: { fixedSummarizer }, participants: ctx.participants || [], lastReviewer: ctx.agent, projectRoot: projRoot, allowedSummarizers, forbiddenSummarizers });
        if (!rSm.ok) { auditObj.log('summarizer_conflict', { error: rSm.error, reason: rSm.reason }); writeFailure('summarizer_conflict', null, { error_class: 'relay_control' }); return { ok: false, error: 'summarizer_conflict' }; }
        summarizer = rSm.name;
      } catch (_) {}
    }
    exp = computeExpectedTransition({
      phase: ctx.phase, waiting: ctx.waiting, type: actionType, agent: ctx.agent,
      remainingReviewers: ctx.remainingReviewers, isLastReviewer: ctx.isLastReviewer, lastIsProposer: ctx.lastIsProposer,
      unsignedReviewers: ctx.unsignedReviewers, summarizer
    });
  }
  if (!exp.ok) {
    writeFailure('transition_reject:' + exp.error, null, { error_class: 'other' });
    return { ok: false, error: 'transition_reject:' + exp.error };
  }
  const expectedFile = exp.expectedFile || ctx.expectedFile;
  const expectedStatus = exp.statusText; // 硬门：只认转移表算出的唯一期望，忽略调用方传入的其他值

  const rounds = pk.readOriginalRounds(originalFile);
  const dialogueRel = ctx.dialogueRel || ('dialogue/' + path.basename(itemDir));
  const packet = pk.buildPacket({
    projectLabel: 'stock-analyzer', dialogueRel, item: itemNo, role: ctx.role || '评审方',
    targetAgent: ctx.agent, files: ctx.files || [], originalRounds: rounds,
    expectedFile, expectedStatus, statusOptions: exp.acceptance ? [exp.passStatus, exp.failStatus] : null,
    forbidden: ['不得写业务代码', '不得改真实 WAKE/STATUS'], format: ctx.format || '',
    template: actionType === 'cosign' ? 'cosign' : null
  });
  if (!packet.ok) {
    writeFailure('packet_invalid:' + packet.error, null, { error_class: 'relay_control' });
    return { ok: false, error: 'packet_invalid:' + packet.error };
  }
  packetSha = packet.sha256;
  const spec = pk.buildSpawnSpec(ctx.agent, packet.text, ctx.spawnOverrides, { projectRoot: ctx.projectRoot || ctx.cwd || path.join(__dirname, '..') });
  if (!spec.ok) {
    writeFailure(spec.error, null, { error_class: 'spawn' });
    return { ok: false, error: spec.error };
  }

  // 认领 WAKE 目标行：待接 → 派发中 <自己> <秒级时间>（独占锁 + 原子写 + 重读）
  // skipWakeRow：同一 AI 连续自动推进（如最后评审→汇总）时没有新 WAKE 行可认领，只跑结果与状态写回
  let claim = null;
  if (!ctx.skipWakeRow) {
    claim = claimWakeRow(ctx, wakeFile, { item: itemLabel, reason, agent: ctx.agent }, owner, now);
    if (!claim.ok) {
      auditObj.log('wake_claim_reject', { error: claim.error, agent: ctx.agent });
      writeFailure(claim.error, null, { error_class: 'relay_control' });
      return { ok: false, error: claim.error };
    }
    auditObj.log('wake_claim', { lineNo: claim.lineNo, agent: ctx.agent, beforeHash: claim.beforeHash });
  }

  // 失败收尾：扣次已发生 → WAKE 失败 + 安全阀记录 + 持久化，不重试
  async function failWith(stageError, res) {
    const fp = { task_no: itemNo, target: ctx.agent, stop_reason: stageError, files_hash: filesHash };
    const errorClass = classifyFailure(stageError, res);
    const stderrSummary = summarizeStderr(res && res.stderr, 400);
    const stderrShort = summarizeStderr(res && res.stderr, 160);
    audit.noteAttempt(budget, fp);
    try { saveBudget(outboxDir, budget); } catch (_) {}
    let rowState = '失败';
    let note = '【失败】' + stageError + (errorClass !== 'other' && errorClass !== stageError ? ' [' + errorClass + ']' : '') + '（扣次不重发）';
    if (stderrShort) note += '；stderr: ' + stderrShort;
    try {
      if (stageError === 'safety_valve_stop') {
        rowState = '待用户';
        note = '【待用户】安全阀停：' + stageError;
      }
      if (claim) finalizeWakeRow(wakeFile, claim.lineNo, rowState, note);
    } catch (e) {
      auditObj.log('wake_fail_write_error', { error: e.message });
    }
    auditObj.log('cli_fail', {
      error: stageError, error_class: errorClass, stderr_summary: stderrSummary,
      timeout_ms: effectiveTimeoutMs, duration_ms: res && typeof res.durationMs === 'number' ? res.durationMs : null,
      stderr_bytes: Buffer.byteLength(String((res && res.stderr) || ''), 'utf8'),
      truncated: !!(res && res.timedOut), residual: res && res.residual !== undefined ? res.residual : null,
      retried: false, fingerprint: fp, repeatReasonCount: budget.repeatReasonCount
    });
    writeFailure(stageError, res, { error_class: errorClass, timeout_ms: effectiveTimeoutMs });
    return { ok: false, error: stageError, error_class: errorClass, stderr_summary: stderrSummary, res, retried: false, stop_reason: stageError };
  }

  const observationStartedAt = Date.now();
  const res = await ex.runCommand(spec, { cwd: ctx.cwd, timeoutMs: effectiveTimeoutMs, spawn: ctx.spawn });
  const observationEndedAt = res.endedAt || Date.now();
  const observationCallStartedAt = res.startedAt || observationStartedAt;
  const callId = (spec.cliName === 'dsh' ? 'dsh-' : (spec.cliName + '-')) + sha256([
    itemNo, String(ctx.wake_id || ctx.wakeId || ('L' + (claim ? claim.lineNo : 0))),
    String(observationCallStartedAt), String(observationEndedAt), packet.sha256
  ].join('|')).slice(0, 24);
  const dshCallId = spec.cliName === 'dsh' ? callId : null;
  // 扣次：使用「调用结束时刻」（res.endedAt，含真实耗时），冷却自结束起算；失败也扣、不归还
  const endAt = res.endedAt ? new Date(res.endedAt) : new Date();
  recordConsume(budget, ctx.agent, endAt, { failed: !res.ok, durationMs: res.durationMs, round: ctx.countRound });
  let budgetSaved = true;
  let budgetSaveError = null;
  try { saveBudget(outboxDir, budget); } catch (e) { budgetSaved = false; budgetSaveError = e.message; }
  const cliRunRecord = {
    agent: ctx.agent, cmd: spec.cmd, args: spec.args, env_keys: spec.env ? Object.keys(spec.env) : [],
    cwd: res.cwd, code: res.code, timedOut: res.timedOut, residual: res.residual,
    timeout_ms: effectiveTimeoutMs, duration_ms: res.durationMs,
    truncated: !!res.timedOut, stderr_bytes: Buffer.byteLength(String(res.stderr || ''), 'utf8'),
    stdout_bytes: Buffer.byteLength(String(res.stdout || ''), 'utf8'),
    stderr_summary: summarizeStderr(res.stderr, 400), proc_error: res.error || null,
    packet_sha256: packet.sha256, retried: false, startedAt: res.startedAt, endedAt: res.endedAt,
    budget_saved: budgetSaved, budget_file: path.join(outboxDir, 'budget.json'), call_id: callId
  };
  auditObj.log('cli_run', cliRunRecord);

  // 114/123: 先做 dsh 只读观测并合并字段，再一次性写 usage.jsonl（按 call_id 单条去重）
  let dshObsRecord = null;
  if (dshCallId) {
    try {
      const ob = dshObs.observeDshCall({
        outboxDir, cwd: res.cwd || ctx.cwd || process.cwd(),
        startedAt: observationCallStartedAt, endedAt: observationEndedAt,
        callId: dshCallId, sessionRoot: ctx.dshSessionRoot, now: observationEndedAt
      });
      dshObsRecord = ob && ob.record ? ob.record : null;
    } catch (_) {}
  }
  const selfUsage = spec.cliName === 'traecli' ? ex.parseTraecliUsage(res.stdout) : null;
  const U = '不可得';
  let usageRec;
  if (spec.cliName === 'dsh') {
    const obsOk = !!(dshObsRecord && dshObsRecord.session_found && dshObsRecord.status !== 'error');
    usageRec = {
      call_id: callId, task_no: itemNo, wake_id: ctx.wake_id || ctx.wakeId || null,
      agent: ctx.agent, role: ctx.role || null, cli: spec.cliName,
      exit_code: res.code === undefined ? null : res.code,
      status: res.ok ? 'ok' : (res.timedOut ? 'timeout' : 'failed'),
      input_tokens: U, // dsh 观测不提供 input_tokens，禁止用 total 反推
      output_tokens: obsOk ? (dshObsRecord.output_tokens !== undefined ? dshObsRecord.output_tokens : U) : U,
      cache_read_tokens: obsOk ? (dshObsRecord.final_cache_read_tokens !== undefined ? dshObsRecord.final_cache_read_tokens : U) : U,
      total_tokens: obsOk ? (dshObsRecord.final_total_tokens !== undefined ? dshObsRecord.final_total_tokens : U) : U,
      usage_source: obsOk ? 'actual' : 'unavailable', source: obsOk ? 'actual' : 'unavailable',
      reasoning_output_tokens: U,
      timed_out: !!res.timedOut, duration_ms: res.durationMs,
      note: 'dsh_observation; input_tokens unavailable (not back-solved from total)'
    };
  } else if (selfUsage) {
    usageRec = {
      call_id: callId, task_no: itemNo, wake_id: ctx.wake_id || ctx.wakeId || null,
      agent: ctx.agent, role: ctx.role || null, cli: spec.cliName,
      exit_code: res.code === undefined ? null : res.code,
      status: res.ok ? 'ok' : (res.timedOut ? 'timeout' : 'failed'),
      input_tokens: selfUsage.input_tokens, output_tokens: selfUsage.output_tokens,
      cache_read_tokens: selfUsage.cache_read_tokens !== undefined ? selfUsage.cache_read_tokens : U,
      total_tokens: selfUsage.total_tokens !== undefined ? selfUsage.total_tokens : U,
      reasoning_output_tokens: selfUsage.reasoning_output_tokens !== undefined ? selfUsage.reasoning_output_tokens : U,
      usage_source: 'actual', source: 'actual',
      timed_out: !!res.timedOut, duration_ms: res.durationMs, note: 'cli_self_report'
    };
  } else {
    usageRec = {
      call_id: callId, task_no: itemNo, wake_id: ctx.wake_id || ctx.wakeId || null,
      agent: ctx.agent, role: ctx.role || null, cli: spec.cliName,
      exit_code: res.code === undefined ? null : res.code,
      status: res.ok ? 'ok' : (res.timedOut ? 'timeout' : 'failed'),
      input_tokens: U, output_tokens: U, cache_read_tokens: U, total_tokens: U,
      usage_source: 'unavailable', source: 'unavailable',
      timed_out: !!res.timedOut, duration_ms: res.durationMs, note: 'cli_usage_unavailable'
    };
  }
  // usage 写失败只告警，不阻断派发/回写
  try { auditObj.usage(usageRec); } catch (e) { auditObj.log('usage_write_failed', { call_id: callId, error: e && e.message ? e.message : String(e) }); }

  if (!budgetSaved) {
    // 预算落盘失败：不再继续写结果，标失败停
    try { if (claim) finalizeWakeRow(wakeFile, claim.lineNo, '失败', '【失败】budget_save_failed:' + budgetSaveError); } catch (_) {}
    writeFailure('budget_save_failed:' + budgetSaveError, res, { error_class: 'relay_control' });
    return { ok: false, error: 'budget_save_failed:' + budgetSaveError, res, retried: false };
  }

  if (!res.ok) return await failWith(res.timedOut ? 'timeout' : 'cli_failed', res);

  if (ctx.onAfterCli) {
    const hook = await ctx.onAfterCli(res, ctx);
    if (hook && hook.fail) return await failWith(hook.error || 'hook_fail', res);
  }
  const finalText = wr.extractFinalText(spec.cliName, res.stdout, { eventName: ctx.eventName });
  if (!finalText.ok) return await failWith('extract_fail:' + finalText.error, res);
  const parsed = wr.parseCliOutput(finalText.text);
  if (!parsed.ok) {
    auditObj.log('parse_reject', { error: parsed.error, agent: ctx.agent });
    return await failWith('parse:' + parsed.error, res);
  }
  let resolvedExp = exp;
  if (exp.acceptance) {
    if (parsed.status === exp.passStatus) {
      resolvedExp = { phase: exp.passPhase, waiting: exp.passWaiting, statusText: exp.passStatus, expectedFile };
    } else if (parsed.status === exp.failStatus) {
      resolvedExp = { phase: exp.failPhase, waiting: exp.failWaiting, statusText: exp.failStatus, expectedFile };
    } else {
      auditObj.log('gate_reject', { error: 'acceptance_status_invalid', got: parsed.status, allowed: [exp.passStatus, exp.failStatus] });
      return await failWith('gate:acceptance_status_invalid', res);
    }
  } else {
    const gate = wr.checkExpectedStatus(parsed.status, { phase: exp.phase, statusText: expectedStatus, fromTransitionTable: true });
    if (!gate.ok) {
      auditObj.log('gate_reject', gate);
      return await failWith('gate:' + gate.error, res);
    }
  }
  if (ctx.onBeforeWrite) {
    const pre = await ctx.onBeforeWrite(ctx);
    if (pre && pre.fail) return await failWith(pre.error || 'pre_write_fail', res);
  }
  // 公共身份门：只核显式作者/执行方/agent 字段，不一致拒写
  const ident = wr.validateIdentityGate(parsed.body.toString('utf8'), ctx.agent);
  if (!ident.ok) {
    auditObj.log('identity_gate_reject', { error: ident.error, got: ident.got, expected: ident.expected, stage: 'sync' });
    return await failWith('gate:' + ident.error, res);
  }
  // 第130条 S3：同步验收候选在写正式 14 前先过按块硬闸；拒绝候选进 outbox/reports/rejected/ + ASK，不落正式 14
  if (exp.acceptance && parsed.status === exp.passStatus) {
    const outboxDir = path.join(itemDir, 'outbox');
    const candDir = path.join(outboxDir, 'reports', 'candidates');
    try { fs.mkdirSync(candDir, { recursive: true }); } catch (_) {}
    const stamp = nowIso(endAt).replace(/[-:]/g, '');
    const candPath = path.join(candDir, stamp + '-14-验收-' + ctx.agent + '.md');
    try { fs.writeFileSync(candPath, parsed.body); } catch (_) {}
    let acc = null;
    try {
      const { validateAcceptance } = require('../scripts/check_acceptance_verbatim');
      acc = validateAcceptance({
        caseNo: Number(itemNo), root: path.resolve(itemDir, '..', '..'), caseDir: itemDir,
        reportFile: candPath, allowWaiver: true, agent: ctx.agent
      });
    } catch (e) {
      acc = { ok: false, errors: ['硬闸内部错误：' + (e && e.message ? e.message : String(e))] };
    }
    if (!acc.ok) {
      const rejDir = path.join(outboxDir, 'reports', 'rejected');
      try { fs.mkdirSync(rejDir, { recursive: true }); } catch (_) {}
      const rejPath = path.join(rejDir, stamp + '-14-验收-' + ctx.agent + '.md');
      let rejText = String(parsed.body || '');
      if (!/状态[：:]\s*作废/.test(rejText)) rejText += '\n\n---\n状态：作废：硬闸拒绝\n';
      rejText += '\n## 硬闸拒绝（check_acceptance_verbatim）\n' + (acc.errors || []).map((x) => '- ' + x).join('\n') + '\n';
      try { fs.writeFileSync(rejPath, rejText, 'utf8'); } catch (_) {}
      try { fs.unlinkSync(candPath); } catch (_) {}
      const rejRel = 'outbox/reports/rejected/' + path.basename(rejPath);
      auditObj.log('acceptance_verbatim_reject', { agent: ctx.agent, report: path.basename(rejPath), rejected_path: rejRel, errors: acc.errors || [] });
      try {
        fs.appendFileSync(path.join(itemDir, 'ASK.md'), '\n## ' + nowIso(endAt) + ' · acceptance_verbatim_reject\n- 原因：验收报告未通过逐轮逐句按块硬闸，正式 14 未生成、STATUS 未改归档\n- 拒绝候选：' + rejRel + '\n- 错误：' + (acc.errors || []).slice(0, 5).join('；') + '\n- 处理：按验收方要求修正后重新交验；候选原文保留供复盘。\n', 'utf8');
      } catch (_) {}
      writeFailure('gate:acceptance_verbatim_reject', res, { error_class: 'relay_control' });
      try { if (claim) finalizeWakeRow(wakeFile, claim.lineNo, '待用户', '【硬闸拒绝】验收报告未逐轮逐句覆盖原话：' + String((acc.errors || [])[0] || 'unknown') + '；STATUS 未改'); } catch (_) {}
      return { ok: false, error: 'gate:acceptance_verbatim_reject', errors: acc.errors || [], rejected_path: rejRel, retried: false };
    }
    try { fs.unlinkSync(candPath); } catch (_) {}
  }
  const w = ctx.customWriter
    ? ctx.customWriter({ parsed, ctx, spec, auditObj, endAt, finalText })
    : (actionType === 'acceptance_submit' && /^14-验收-[^/]+\.md$/.test(expectedFile)
      ? wr.appendAcceptanceFile({
        baseDir: itemDir, fileName: parsed.file, expectedFile, body: parsed.body, cliName: spec.cliName, stdout: finalText.text,
        audit: auditObj, time: nowIso(endAt),
        report: {
          wake_id: ctx.wake_id || ctx.wakeId || 'sync', task_no: itemNo, expected_file: expectedFile,
          agent: ctx.agent, body_sha256: sha256(parsed.body), round: 1
        }
      })
      : (ctx.appendReview && typeof ctx.expectedFile === 'string' && /^03-评审-/.test(ctx.expectedFile)
        ? wr.appendReviewFile({ file: path.join(itemDir, parsed.file), body: parsed.body, cliName: spec.cliName, stdout: finalText.text, audit: auditObj, time: nowIso(endAt) })
        : wr.writeResultFile({
          baseDir: itemDir, fileName: parsed.file, expectedFile, body: parsed.body,
          cliName: spec.cliName, stdout: finalText.text, audit: auditObj, time: nowIso(endAt)
        })));
  if (!w.ok) {
    const err = (w.error && w.error.startsWith('cosign:') ? w.error : 'write:' + w.error);
    const out = await failWith(err, res);
    if (err.startsWith('cosign:') && !/want_change_requires_summary/.test(err)) {
      try {
        require('./reject-recovery').handleCosignReject({
          projectRoot: ctx.cwd || ctx.projectRoot || path.join(__dirname, '..'),
          task: { itemDir, dialogueDir, itemNo, itemLabel },
          agent: ctx.agent, wakeId: ctx.wake_id || ctx.wakeId || null, lockId: null,
          reason: err.replace(/^cosign:/, ''), error: err, now: endAt.getTime(), auditObj
        });
      } catch (_) {}
    }
    return out;
  }

  // 第130条 S3：验收硬闸已在写盘前按候选完成；此处不再对正式 14 追加拒绝段/写正式 14
  // （拒绝候选在 outbox/reports/rejected/，正式 14 不生成、STATUS 不归档）

  // F3：成功写回 —— STATUS 阶段/等谁（仅阶段实际变化时；非最后评审不改 STATUS）→ WAKE 目标行 已接 → 09 记一行
  // 非原子保护：文件写成而状态写回失败 → 立即停、审计记路径与哈希、交用户，不自动删/不重试
  // 仅当阶段实际推进（最后一位评审 → 待汇总）才改 STATUS；未到齐时按 07 §3.5 只改 WAKE 行与 09，不改 STATUS
  const curSt = fs.existsSync(statusFile) ? sc.readStatus(statusFile) : { phase: ctx.phase, waiting: ctx.waiting };
  // 会签：剩余待签名单（等谁）变化也要落盘；普通评审沿用“仅阶段变化才改 STATUS”
  const statusChanged = resolvedExp.phase !== ctx.phase || (actionType === 'cosign' && resolvedExp.phase === '待会签' && curSt.waiting !== resolvedExp.waiting);
  const wb = { wake_line: claim ? claim.lineNo : null, wake_state: claim ? '已接' : 'skip', status_changed: false, status_before: curSt.phase + ' / ' + curSt.waiting, status_after: null, nine_ok: false };
  try {
    if (statusChanged) {
      const beforeStatusHash = sha256(fs.readFileSync(statusFile));
      const st = updateStatusFile(statusFile, resolvedExp, nowIso(endAt), { expectedHash: beforeStatusHash });
      if (!st.ok) { if (st.error === 'status_write_conflict') auditObj.log('status_write_conflict', { expected_hash: st.expected_hash, actual_hash: st.actual_hash }); throw new Error('status:' + st.error); }
      wb.status_changed = true;
      wb.status_hash = st.hash;
      // 写后实际读回，禁止把预期对象冒充 status_after
      const afterSt = sc.readStatus(statusFile);
      wb.status_after = afterSt.phase + ' / ' + afterSt.waiting;
    } else {
      // 非最后评审：STATUS 不改；仅审计记录
      auditObj.log('status_unchanged', { reason: 'not_last_reviewer_or_same_phase', phase: ctx.phase, waiting: ctx.waiting });
    }
    // W7：同步汇总完成且已入待会签，必须在 WAKE 定稿前把会签 WAKE 落齐；失败不写已接
    if (actionType === 'summary_submit' && resolvedExp.phase === '待会签') {
      const handoff = require('./cosign-handoff');
      const projRoot = ctx.projectRoot || ctx.cwd || path.join(__dirname, '..');
      const curStatus = sc.readStatus(statusFile);
      const h = handoff.ensureCosignWakes({
        projectRoot: projRoot,
        task: { itemDir, dialogueDir, itemNo, itemLabel },
        status: curStatus,
        source: 'summary_writeback', auditObj, now: nowIso(endAt)
      });
      auditObj.log('summary_handoff_hook', { source: 'summary_writeback', ok: !!h.ok, error: h.error || null, written: h.written || [], reused: h.reused || [] });
      if (!h.ok) throw new Error('cosign_handoff_failed:' + (h.error || 'unknown'));
    }
    if (claim) {
      const statusFrag = statusChanged
        ? ('状态 ' + resolvedExp.statusText + '；STATUS 已更新')
        : ('状态未改（非最后评审，仍 ' + ctx.phase + ' / ' + ctx.waiting + '）');
      const fw = finalizeWakeRow(wakeFile, claim.lineNo, '已接', '【已接 ' + nowIso(endAt).slice(11, 19) + '】' + ctx.agent + ' 完成' + (ctx.role || '评审方') + '，落盘 ' + path.basename(w.path) + '；' + statusFrag);
      if (!fw.ok) throw new Error('wake:' + fw.error);
      wb.wake_hash = fw.hash;
    }
    const nine = write09Line(itemDir, '- ' + nowIso(endAt) + ' 调度器：' + ctx.agent + '（' + (ctx.role || '评审方') + '）完成，结果 `' + path.basename(w.path) + '`；WAKE 行 ' + (claim ? 'L' + claim.lineNo + ' → 已接' : '同人继续无新行') + '；STATUS ' + (statusChanged ? '→ ' + resolvedExp.statusText : '未改（非最后评审）'));
    wb.nine_ok = !!nine.ok;
    auditObj.log('state_writeback', wb);
  } catch (e) {
    let diskHash = null;
    try { diskHash = sha256(fs.readFileSync(w.path)); } catch (_) {}
    auditObj.log('state_writeback_failed', { error: e.message, result_path: w.path, result_sha256: diskHash, writeback: wb, stop: true });
    try { saveBudget(outboxDir, budget); } catch (_) {}
    writeFailure('state_writeback_failed:' + e.message, res, { error_class: 'relay_control' });
    return { ok: false, error: 'state_writeback_failed:' + e.message, stop: true, write: w, res, retried: false, writeback: wb };
  }

  // 成功：清安全阀计数并持久化
  audit.resetSafetyValve(budget);
  try { saveBudget(outboxDir, budget); } catch (e) { auditObj.log('budget_save_after_success_failed', { error: e.message }); }
  return { ok: true, parsed, expected: resolvedExp, write: w, res, retried: false, writeback: wb, budget: { totalUsed: budget.totalUsed, windowCalls: budget.windowCalls, windowRounds: budget.windowRounds } };
}

module.exports = {
  PROPONER, CLI_AGENTS, getCliAgents, getProposer, REASON_BOUND_PHASE, checkStop, acquireFileLock, releaseFileLock,
  acquireInstanceLock, releaseInstanceLock, acquireWakeLock, releaseWakeLock,
  statusBasisOf, checkExpiry, replaceRow, setWakeState, addWakeRowIdempotent,
  reclaimStaleClaims, computeExpectedTransition, judgeCosigns, handleCliRow,
  computeFilesHash, findWakeRowIndex, claimWakeRow, finalizeWakeRow, write09Line, updateStatusFile,
  summarizeStderr, classifyFailure, redactSensitive, tailUnicode, appendFailureRecord
};