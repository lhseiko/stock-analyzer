'use strict';
// relay/entry.js — 任务级默认自动激活入口（无需用户口令）
// 用法: node relay/entry.js --item 108 [--project <项目根>] [--dry-run] [--json] [--max-steps N]
// 行为: 单任务单实例；循环读 STATUS/WAKE，自动推进有 CLI 的节点（评审/汇总/会签/验收），
//       无 CLI 目标只出五行复制卡并停；遇 STOP / 需用户 / 预算门 / 失败 / 无进展即停，不重试。
const fs = require('fs');
const path = require('path');
const audit = require('./audit');
const sc = require('./scanner');
const pk = require('./packet');
const wr = require('./writer');
const router = require('./router');
const st = require('./ai-state');
const sec = require('./secretary');
const wk = require('./worker');
const ar = require('./agent-roster');
const rr = require('./review-roster');
const ch = require('./cosign-handoff');
const recov = require('./reject-recovery');
const tg = require('./test-gate');

// 第127条：入口吞错点自动登记（仅真实项目根或显式测试接缝；失败绝不影响原返回/退出码）
function recordEntryBug(projectRoot, event, e) {
  try {
    const L = require('../lib/runtimeBugLedger');
    if (!L.hookEnabled(projectRoot)) return;
    L.recordBug({
      source: 'scheduler', component: 'entry', event: String(event || 'entry_error'), severity: 'high',
      title: '入口:' + String(event || 'entry_error'),
      error_text: e && e.message ? e.message : String(e || '')
    }, { auto: true });
  } catch (_) {}
}

const OWNER = 'relay-auto';
const DEFAULT_TIMEOUT_MS = 120000;
const TRAE_DEFAULT_TIMEOUT_MS = 360000; // 115 · 拍板：Trae 默认 360 秒（大小写精确 'Trae'）
const DSH_DEFAULT_TIMEOUT_MS = 360000; // 113 · 用户拍板 R3a：dsh CLI 默认 360 秒；其他代理与全局默认保持 120 秒
const CARD_STOP_PHASES = ['已归档', '待拍板', '待外审', '暂停'];

function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }

// ---------------- 第133条：显式等待原因分类与 plan_skip 口径 ----------------
const PLAN_TERMINAL_CODES = ['agent_not_in_waiting', 'unsupported_row_or_phase', 'cosign_roster_invalid', 'cosign_not_required_or_already_signed'];
const PLAN_NONRECOVERABLE_CODES = new Set(PLAN_TERMINAL_CODES.concat(['status_mismatch', 'basis_mismatch', 'wake_row_invalid']));
function planErrorCode(msg) {
  const s = String(msg == null ? 'unknown' : msg);
  for (const c of PLAN_NONRECOVERABLE_CODES) {
    if (s === c || s.startsWith(c + ':') || s.startsWith(c + ' ')) return c;
  }
  return s;
}
function classifyPlanError(msg) {
  const raw = String(msg == null ? 'unknown' : msg);
  if (raw.startsWith('plan_skip:')) return raw;
  return 'plan_skip:' + planErrorCode(raw);
}
function isTerminalPlanError(msg) {
  const code = planErrorCode(String(msg == null ? 'unknown' : msg).replace(/^plan_skip:/, ''));
  return PLAN_TERMINAL_CODES.includes(code);
}
function isRecoverablePlanSkip(error) {
  let s = String(error == null ? '' : error);
  if (!s.startsWith('plan_skip:')) return false;
  s = s.slice('plan_skip:'.length);
  const code = planErrorCode(s);
  if (PLAN_NONRECOVERABLE_CODES.has(code)) return false;
  return true;
}
function classifyEntryWait(reason) {
  const r = String(reason == null ? '' : reason).trim();
  if (!r) return null;
  if (/^(instance_lock_busy|ai_lock_busy|async_ai_lock_)/.test(r)) return { kind: 'lock_wait', reason: r };
  if (r === 'no_actionable_cli_row' || r.startsWith('no_actionable_cli_row:')) return { kind: 'no_actionable', reason: r };
  if (r.startsWith('cosign_handoff_failed:')) {
    const sub = r.slice('cosign_handoff_failed:'.length);
    if (sub === '07_missing') return { kind: 'recoverable_plan_wait', reason: r, notes: [] };
    if (sub === 'secretary_lock_busy' || sub === 'wake_lock_busy') return { kind: 'lock_wait', reason: r };
    if (/^(cosign_roster_invalid|cosign_not_required_or_already_signed)(?::|$)/.test(sub)) return { kind: 'no_progress_wait', reason: r };
    return null;
  }
  if (r.startsWith('retry_wait:')) {
    let notes;
    try { notes = JSON.parse(r.slice('retry_wait:'.length)); } catch (_) { return { kind: 'no_progress_wait', reason: r, notes: null, parse_error: true }; }
    if (!Array.isArray(notes) || !notes.length) return { kind: 'no_progress_wait', reason: r, notes: notes || [] };
    for (const n of notes) {
      const nr = n && n.reason ? String(n.reason) : '';
      const ne = n && n.error ? String(n.error).replace(/^plan_skip:/, '') : '';
      if (nr === 'lock_wait' || /^(instance_lock_busy|ai_lock_busy|async_ai_lock_)/.test(nr) || /^(secretary_lock_busy|wake_lock_busy)/.test(ne)) {
        return { kind: 'lock_wait', reason: r, notes };
      }
    }
    const isRecNote = (n) => !!(n && n.reason === 'plan_skip' && isRecoverablePlanSkip(n.error));
    if (notes.every(isRecNote)) return { kind: 'recoverable_plan_wait', reason: r, notes };
    const retryNotes = notes.filter((n) => n && n.reason === 'retry_backoff');
    if (retryNotes.length && notes.every((n) => n && (n.reason === 'retry_backoff' || isRecNote(n)))) {
      let maxNext = 0;
      for (const n of retryNotes) {
        const t = Date.parse(n.next_retry_at || '');
        if (Number.isFinite(t) && t > maxNext) maxNext = t;
      }
      return { kind: 'retry_backoff_wait', reason: r, notes, next_retry_at_max: maxNext || null };
    }
    return { kind: 'no_progress_wait', reason: r, notes };
  }
  return null;
}
function markRowPlanFailed(dialogueDir, row, msg, auditObj) {
  if (!row || row.lineNo == null) return { ok: false, error: 'no_line_no' };
  const raw = String(msg == null ? 'unknown' : msg);
  const note = raw.startsWith('plan_skip:') ? raw : classifyPlanError(raw);
  const r = updateWakeAtomic(dialogueDir, (text) => {
    const rr = router.setWakeState(text, row.lineNo, '失败', '自动跳过(' + note + ')');
    if (!rr.ok) return rr;
    return { ok: true, text: rr.text };
  });
  try { if (auditObj) auditObj.log('wake_mark_failed_error', { lineNo: row.lineNo, error: note, ok: !!r.ok, detail: r.error || null }); } catch (_) {}
  return r;
}
function defaultTimeoutForAgent(agent) {
  try {
    const r = ar.loadRoster(path.join(__dirname, '..'), { noSnapshot: true });
    const a = ar.getAgent(r, agent);
    if (a && Number.isFinite(a.timeoutMs) && a.timeoutMs > 0) return a.timeoutMs;
  } catch (_) {}
  return DEFAULT_TIMEOUT_MS;
}

const VALUE_FLAGS = {
  '--item': 'item', '--project': 'project', '--max-steps': 'maxSteps', '--timeout-ms': 'timeoutMs',
  '--from': 'from', '--wake-id': 'wakeId', '--trigger': 'trigger', '--stage': 'stage', '--summary': 'summary',
  '--actor': 'actor', '--task-no': 'taskNo', '--queue-id': 'queueId', '--expect-version': 'expectVersion',
  '--expect-hash': 'expectHash', '--expect-file-hash': 'expectFileHash', '--expect-head': 'expectHead',
  '--expect-next-wake-id': 'expectNextWakeId', '--round': 'round', '--mode': 'mode',
  '--decision': 'decision', '--keep-segment': 'keepSegment', '--scope': 'scope', '--reset-counters': 'resetCounters',
  '--expect-state-hash': 'expectStateHash', '--ask-hash': 'askHash', '--manifest': 'manifest', '--backup-dir': 'backupDir'
};
const KNOWN_BOOL = ['--dry-run', '--json', '--help', '-h', '--report', '--consume-events', '--confirm',
  '--resume-next', '--resume-queue', '--resume-task', '--resolve-report', '--resolve-dispatch-desync',
  '--resolve-summary-conflict', '--reconcile', '--safety-valve-reset', '--safety-valve-trip', '--reset-retry-count',
  '--resolve-archived-ambiguous', '--ack-task-preserved', '--confirm-archived-override', '--rollback', '--create-rollback-manifest', '--regenerate-08'];
function parseArgs(argv) {
  const a = { _: [] };
  const args = argv || [];
  const missing = [];
  const unknown = [];
  for (let i = 0; i < args.length; i++) {
    const s = args[i];
    if (s === '--dry-run') a.dryRun = true;
    else if (s === '--json') a.json = true;
    else if (s === '--help' || s === '-h') a.help = true;
    else if (s === '--report') a.report = true;
    else if (s === '--consume-events') a.consumeEvents = true;
    else if (VALUE_FLAGS[s]) {
      if (i + 1 >= args.length || (String(args[i + 1]).startsWith('--') && args[i + 1] !== '--')) { missing.push(s); a[VALUE_FLAGS[s]] = undefined; }
      else a[VALUE_FLAGS[s]] = args[++i];
    } else if (s === '--result') {
      if (i + 1 >= args.length) { missing.push(s); } else { (a.result = a.result || []).push(args[++i]); }
    } else if (KNOWN_BOOL.includes(s)) { a[s.replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true; }
    else if (s.startsWith('--')) { a[s.slice(2)] = true; unknown.push(s); }
    else a._.push(s);
  }
  a.maxSteps = a.maxSteps ? parseInt(a.maxSteps, 10) : 8;
  if (missing.length) a.__missing = missing;
  if (unknown.length) a.__unknown = unknown;
  return a;
}

// M10: --report 参数校验（缺参/未知值报错）
function validateReportArgs(a) {
  const errs = [];
  if (a.__unknown && a.__unknown.length) errs.push('unknown_arg:' + a.__unknown.join(','));
  if (a.__missing && a.__missing.length) errs.push('missing_value:' + a.__missing.join(','));
  if (!a.from) errs.push('missing_arg:--from');
  if (!a.item && !(a._ && a._[0])) errs.push('missing_arg:--item');
  if (!a.stage) errs.push('missing_arg:--stage');
  if (!a.trigger && !a.wakeId) errs.push('missing_arg:--trigger');
  if (a.trigger && !sec.TRIGGERS.includes(a.trigger)) errs.push('bad_trigger:' + a.trigger);
  if (!a.wakeId && (a.trigger || 'cli') === 'cli') errs.push('wake_id_required_for_trigger:cli');
  if (a.trigger && a.trigger === 'cli' && !a.wakeId) errs.push('wake_id_required_for_trigger:cli');
  return errs;
}
function runReportCli(projectRoot, a) {
  const errs = validateReportArgs(a);
  if (errs.length) return { ok: false, error: errs.join(';'), errors: errs };
  const sw = st.loadProjectSwitches(projectRoot, process.env);
  try {
    return sec.writeReportEntry(projectRoot, {
      item: a.item || (a._ && a._[0]), from: a.from, wake_id: a.wakeId || null,
      trigger: a.trigger || (a.wakeId ? 'cli' : 'user'), stage: a.stage, result: a.result || [], summary: a.summary || ''
    }, { switches: sw });
  } catch (e) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
}

function resolveTaskDir(projectRoot, itemArg) {
  const dialogueDir = path.join(projectRoot, 'dialogue');
  const want = String(itemArg == null ? '' : itemArg).trim();
  if (!want) throw new Error('item_required');
  // R7：先语法拒绝，再做任何 existsSync/readdir
  if (/[\\/]/.test(want) || want === '.' || want === '..' || want.split(/[\\/]/).includes('..') || want !== path.basename(want)) {
    throw new Error('item_path_escape:' + want);
  }
  const R = require('./rollback');
  const inside0 = R.assertInside(dialogueDir, want, 'item');
  if (!inside0.ok) throw new Error('item_path_escape:' + inside0.error);
  let name = want;
  if (!fs.existsSync(inside0.full)) {
    const n = /^第?\s*(\d+)\s*条?$/.exec(want);
    const num = n ? n[1] : (/^\d+$/.test(want) ? want : null);
    if (!num) throw new Error('item_not_found:' + want);
    const cands = fs.existsSync(dialogueDir) ? fs.readdirSync(dialogueDir) : [];
    let hit = null;
    for (const d of cands) {
      if (!new RegExp('^0*' + num + '(?:-|$)').test(d)) continue;
      const inside = R.assertInside(dialogueDir, d, 'item');
      if (!inside.ok) throw new Error('item_path_escape:' + inside.error);
      if (fs.statSync(inside.full).isDirectory()) { hit = d; break; }
    }
    if (!hit) throw new Error('item_not_found:' + want);
    name = hit;
  }
  const inside = R.assertInside(dialogueDir, name, 'item');
  if (!inside.ok) throw new Error('item_path_escape:' + inside.error);
  const itemDir = inside.full;
  const m = /^(\d+)-/.exec(name);
  if (!m) throw new Error('item_dir_bad_name:' + name);
  const no = String(parseInt(m[1], 10));
  return { itemDir, dialogueDir, dirName: name, itemNo: no, itemLabel: '第 ' + no + ' 条' };
}

function parseWaitingNames(waiting) {
  const t = sc.parseTarget(waiting);
  if (!t.ok) return [];
  if (t.kind === 'role_list') return t.names.slice();
  if (t.kind === 'name') return [t.name];
  return [];
}

function validReviewFile(itemDir, name) {
  return rr.validReviewFile(itemDir, name);
}

function listReviewers(itemDir) {
  return rr.listReviewers(itemDir);
}

function parseConstructionAgent(status, opts) {
  // 第121条 M1：统一走可信解析（= : ：，括号/分号/逗号/空白即止；未知回落配置名册的 builder 角色并审计）
  const text = (status && (status.raw || status.waiting)) || '';
  const projectRoot = (opts && opts.projectRoot) || path.join(__dirname, '..');
  const roster = ar.loadRoster(projectRoot, { noSnapshot: true, noAlert: true });
  const r = require('./scheduler-v16').resolveConstructionAgent(text, Object.assign({ projectRoot, roster }, opts || {}));
  return r.ok ? r.name : null;
}

function targetNames(row) {
  const t = row.parsedTarget;
  if (!t) return [];
  if (t.kind === 'user') return ['用户'];
  if (t.kind === 'name') return [t.name];
  if (t.kind === 'role_list') return t.names.slice();
  return [];
}

function itemFilesRel(dirName) {
  const base = 'dialogue/' + dirName;
  const out = [base + '/STATUS.md', base + '/00-原话.md'];
  return out;
}

// 第136条 S5：取本条 outbox/reports/rejected/ 最新一份 14 验收拒收候选（相对项目根），没有返回 null
function latestRejectedAcceptanceRel(projectRoot, task, agent) {
  const dirName = task && task.dirName ? task.dirName : path.basename(task && task.itemDir ? task.itemDir : '');
  if (!dirName) return null;
  const rejDir = path.join(projectRoot, 'dialogue', dirName, 'outbox', 'reports', 'rejected');
  if (!exists(rejDir)) return null;
  let names = [];
  try { names = fs.readdirSync(rejDir).filter((f) => /-14-验收-.+\.md$/.test(f)); } catch (_) { return null; }
  if (!names.length) return null;
  const exact = agent ? names.filter((f) => f.endsWith('-14-验收-' + agent + '.md')) : [];
  const pool = exact.length ? exact : names;
  let best = null; let bestM = -1;
  for (const f of pool) {
    let m = 0;
    try { m = fs.statSync(path.join(rejDir, f)).mtimeMs; } catch (_) {}
    if (m > bestM || (m === bestM && (!best || f > best))) { bestM = m; best = f; }
  }
  if (!best) return null;
  return 'dialogue/' + dirName + '/outbox/reports/rejected/' + best;
}

// D1：复制卡只列项目里真实存在的文件；评审卡在待评审阶段必须带评审对象 02-提案.md（若存在）
function cardReadFiles(projectRoot, task, row, phase) {
  const base = 'dialogue/' + task.dirName;
  const candidates = [base + '/STATUS.md', base + '/00-原话.md', 'dialogue/WAKE.md'];
  if (row.reason === '评审') {
    if (phase === '待会签') candidates.push(base + '/07-最终方案.md');
    else candidates.push(base + '/02-提案.md');
  } else if (row.reason === '验收') {
    candidates.push(base + '/13-任务卡.md', base + '/progress.md', base + '/07-最终方案.md', base + '/code-review-final.md');
    const rejected = latestRejectedAcceptanceRel(projectRoot, task, null);
    if (rejected) candidates.push(rejected);
  } else if (row.reason === '返工' || row.reason === '汇总' || row.reason === '施工') {
    candidates.push(base + '/13-任务卡.md');
  }
  return Array.from(new Set(candidates.filter((f) => exists(path.join(projectRoot, f)))));
}

function updateWakeAtomic(dialogueDir, fn) {
  const lock = router.acquireWakeLock(dialogueDir, OWNER);
  if (!lock.ok) return { ok: false, error: 'wake_lock_busy' };
  try {
    const f = path.join(dialogueDir, 'WAKE.md');
    const text = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    const r = fn(text);
    if (!r.ok) return r;
    if (r.text !== text) audit.writeAtomic(f, r.text);
    return r;
  } finally {
    router.releaseWakeLock(dialogueDir, OWNER);
  }
}

function addWakeRow(dialogueDir, rowSpec) {
  return updateWakeAtomic(dialogueDir, (text) => router.addWakeRowIdempotent(text, rowSpec, { relay: true }));
}

function markRowExpired(dialogueDir, row, exp) {
  return updateWakeAtomic(dialogueDir, (text) => {
    const r = router.setWakeState(text, row.lineNo, '过期', '自动判定过期(' + exp.layer + ':' + exp.reason + ')');
    if (!r.ok) return r;
    return { ok: true, text: r.text };
  });
}

function writeCard(outboxDir, projectRoot, task, row, names, phase) {
  const roleByReason = { '评审': '评审', '汇总': '汇总', '验收': '验收', '返工': '返工', '评审意见': '评审' };
  const role = roleByReason[row.reason] || row.reason;
  const base = path.join(outboxDir, 'cards');
  ensureDir(base);
  const safe = names.join('_').replace(/[^\w\u4e00-\u9fa5.-]+/g, '_');
  const file = path.join(base, 'card-' + task.itemNo + '-L' + row.lineNo + '-' + safe + '.md');
  const readFiles = cardReadFiles(projectRoot, task, row, phase);
  const text = pk.buildCard({
    to: names.join('、'),
    projectRootAbs: projectRoot,
    item: task.itemNo,
    role: role,
    readFiles: readFiles,
    doneAction: '按任务卡把结果落盘，并更新本任务 STATUS/WAKE（这是无 CLI 节点，需人工复制卡执行；人工节点不阻断本轮其他可自动处理项）'
  });
  audit.writeAtomic(file, text + '\n');
  return { file, to: names, reason: row.reason, lineNo: row.lineNo, phase, readFiles };
}

// 为一行生成 action ctx；不支持/缺条件时抛出带码错误
function buildActionContext({ task, row, agent, status, now, originalFile, wakeFile, statusFile, outboxDir, auditObj, projectRoot, opts }) {
  const itemDir = task.itemDir;
  const base = 'dialogue/' + task.dirName;
  const _roster = ar.loadRoster(projectRoot, { noSnapshot: true });
  const _statusReviewers = rr.parseStatusParticipants(status.raw).reviewers;
  const common = {
    dialogueDir: task.dialogueDir, itemDir, outboxDir, audit: auditObj,
    wakeFile, statusFile, originalFile,
    phase: status.phase, waiting: status.waiting, itemNo: task.itemNo, item: task.itemLabel,
    dialogueRel: base, cwd: projectRoot, projectRoot, agent, reason: row.reason, wakeLineNo: row.lineNo,
    // M7：汇总方优先级 显式 > 配置固定角色 > 参与方规则；禁止取 lastReviewer
    fixedSummarizer: ar.firstWithRole(_roster, 'summarizer'),
    participants: _statusReviewers.length ? _statusReviewers : (_roster.agents || []).map((x) => x.name).filter(Boolean),
    owner: OWNER, now: new Date(now), timeoutMs: opts.timeoutMs || defaultTimeoutForAgent(agent),
    spawn: opts.spawn, sleep: opts.sleep, eventName: opts.eventName,
    triggerFiles: [path.join(itemDir, '00-原话.md'), path.join(itemDir, '13-任务卡.md'), path.join(itemDir, '07-最终方案.md')].filter(exists)
  };
  if (row.reason === '评审' && status.phase === '待评审') {
    const reviewers = parseWaitingNames(status.waiting);
    if (!reviewers.includes(agent)) throw new Error('agent_not_in_waiting:' + agent);
    const appendReview = validReviewFile(itemDir, agent);
    const remaining = reviewers.filter((n) => n === agent || !validReviewFile(itemDir, n));
    const others = remaining.filter((n) => n !== agent && !validReviewFile(itemDir, n));
    const isLast = others.length === 0;
    return Object.assign(common, {
      actionType: 'review_submit', role: '评审方', expectedFile: '03-评审-' + agent + '.md',
      appendReview,
      files: itemFilesRel(task.dirName).concat([base + '/02-提案.md', base + '/13-任务卡.md', base + '/03-评审-' + agent + '.md']).filter((f) => exists(path.join(projectRoot, f))),
      triggerFiles: common.triggerFiles.concat([path.join(itemDir, '02-提案.md')].filter(exists)),
      remainingReviewers: others, isLastReviewer: isLast, lastIsProposer: isLast && agent === ar.firstWithRole(_roster, 'proposer'),
      format: '请按 ai-consensus 协议完成评审：第一阶段只读 STATUS.md/00-原话.md 与源码/测试，先写 §零独立结论；之后才读 01-约束.md/02-提案.md/13-任务卡.md 做对照并写 §一与结论；若先读 01/02 再动笔须标「已污染：先读了提案方定性，本稿仅作复核」且不计有效评审。结果写入 03-评审-' + agent + '.md（含标准文件头、状态、原话核对与评审结论）。评审对象绑定（硬）：03 最新评审段必须写一行「评审对象：02 vN / sha256=<当前 02-提案.md 的 sha256 前 8–64 位>」；只认与当前 02 版本+hash 匹配且最新段状态：有效，旧轮 append-only 不计入；存在 02 却缺该标记按 review_target_missing 不计入到齐，须按当前 02 重评。' + '提交前按 SKILL「03 评审文件固定模板（第 139 条，硬）」写最新轮段（`## 第 N 轮评审（<名字>）`，且本轮段内必须有 `状态：有效`、`评审对象：02 vN / sha256=…`、顶格 `## 原话核对`），并运行 `node scripts/check_review_format.js --case <NN> --agent <名字>`，不通过不提交；回执回复正文同样需包含本轮完整三项（relay 会把回复追加为最新轮段）。'
    });
  }
  if (row.reason === '汇总' && status.phase === '待汇总') {
    const reviewers = listReviewers(itemDir);
    if (!reviewers.length) throw new Error('reviewers_missing');
    return Object.assign(common, {
      actionType: 'summary_submit', role: '汇总方', expectedFile: '07-最终方案.md',
      files: itemFilesRel(task.dirName).concat(reviewers.map((n) => base + '/03-评审-' + n + '.md'), [base + '/13-任务卡.md']).filter((f) => exists(path.join(projectRoot, f))),
      triggerFiles: common.triggerFiles.concat(reviewers.map((n) => path.join(itemDir, '03-评审-' + n + '.md')).filter(exists)),
      unsignedReviewers: reviewers.slice(),
      format: '请按 ai-consensus 协议汇总所有有效评审，产出 07-最终方案.md；必须含会签节，并为每名评审各留一行：- 名字：（待签）。'
    });
  }
  if (row.reason === '评审' && status.phase === '待会签') {
    const f07 = path.join(itemDir, '07-最终方案.md');
    if (!exists(f07)) throw new Error('07_missing');
    const txt07 = fs.readFileSync(f07, 'utf8');
    const resolvedRoster = rr.resolveCosignRosterForTask({ statusText: status.raw, txt07, roster: _roster, itemDir });
    if (!resolvedRoster.ok) throw new Error('cosign_roster_invalid:' + resolvedRoster.error);
    const required = resolvedRoster.required;
    const ev = wr.evaluateCosigns(txt07, required);
    if (!ev.unsigned.includes(agent)) throw new Error('cosign_not_required_or_already_signed:' + agent);
    const others = ev.unsigned.filter((n) => n !== agent);
    return Object.assign(common, {
      actionType: 'cosign', role: '会签方',
      files: itemFilesRel(task.dirName).concat([base + '/07-最终方案.md']).filter((f) => exists(path.join(projectRoot, f))),
      triggerFiles: common.triggerFiles.concat([f07]),
      unsignedReviewers: others, requiredReviewers: required, expectedFile: '07-最终方案.md', cosignBoundHash: wr.cosignBindingHash(txt07),
      customWriter: ({ parsed, ctx, auditObj: a }) => {
        const w = wr.writeCosignLine(f07, ctx.agent, String(parsed.body || '').trim(), ctx.cosignBoundHash, a);
        if (!w.ok) return { ok: false, error: 'cosign:' + w.error };
        if (w.decision === '要改') return { ok: false, error: 'cosign:want_change_requires_summary' };
        try { recov.clearRetry({ itemNo: task.itemNo, itemDir: task.itemDir }, ctx.agent); } catch (_) {}
        return { ok: true, path: f07, bodySha: w.newHash || null, decision: w.decision };
      },
      format: '会签只允许改 07-最终方案.md 会签节中自己这一行；正文严格单行：认可 / YYYY-MM-DD HH:MM / 依据（可带可选前缀「- 名字：」或裸「名字：」；若要改，写 要改第N条：说明，由汇总方处理）。禁止标准文件头、状态与必填节；不得改 07 其他内容。'
    });
  }
  if (row.reason === '验收' && status.phase === '待验收') {
    const constructionAgent = parseConstructionAgent(status);
    const rejectedRel = latestRejectedAcceptanceRel(projectRoot, task, agent);
    const acceptanceFormat = [
      '请按 13-任务卡验收项并回看 00-原话.md 每一轮每一条要求句逐项核验，写验收报告 14-验收-' + agent + '.md。不得只对 07 交差。',
      '一、文件与标题：报告文件为 14-验收-' + agent + '.md；不得自写验收标题（不要自己写「## 第 N 次验收」标题），由 relay 自动追加本轮的「## 第 N 次验收/复验」标题，本轮正文从标准文件头开始；若因特殊原因自写标题，标题必须在标准文件头之前。',
      '二、报告头模板（正文最前，标准文件头）：',
      '角色：验收方',
      '作者：<agent>',
      '时间：YYYY-MM-DD HH:MM',
      '状态：有效',
      '结论：通过 / 不通过',
      '流程状态：<通过写「验收通过（已归档 / 无）」；不通过写「验收不通过（待执行 / 施工方(' + constructionAgent + ')）」>',
      '三、状态写法（硬规则）：正文「状态：」行只允许写「有效」，且本轮最新验收段内唯一；不得在正文写「作废」「硬闸拒绝」；「已归档 / 无」与「待执行 / 施工方(' + constructionAgent + ')」是流程状态，只能写在顶部标记块或「流程状态」/STATUS.md，不能写进正文「状态：」行；通过时顶部流程状态用「STATUS: 已归档 / 无」，不通过时用「STATUS: 待执行 / 施工方(' + constructionAgent + ')」，「施工方(...)」前不得多加「等」字。',
      '四、逐轮逐句（按 00-原话.md 每轮原文，报告须出现「第 N 轮」）：按 。！？!?；; 与换行，再按顶层 ，,（括号、引号内不拆）拆成子句；原句逐字复制、标点不改，尤其保留 ASCII 半角句点（如「就推进.」不能写成「就推进」）；每条子句独占一个列表项或表格行；同一块内必须同时有原句、判定词（已覆盖/未覆盖/理解有偏差）和非空证据，判定词须在原句之后；「已覆盖」也必须附非空证据，「证据：」为空或只写「无/略」不算；不得把多条子句并成一块只给一个判定，不得跨子句借用判定或证据。',
      '第 136 条原话正例：',
      '## 第 1 轮',
      '- 反复出现格式问题无法验收 → 已覆盖；证据：<文件>:<行号> 或命令输出',
      '- 这个有没有记录下来 → 已覆盖；证据：<文件>:<行号> 或命令输出',
      '## 第 2 轮',
      '- 完成135后 → 已覆盖；证据：<文件>:<行号> 或命令输出',
      '- 就推进. → 已覆盖；证据：<文件>:<行号> 或命令输出',
      '## 第 3 轮',
      '- 按方案执行 → 已覆盖；证据：<文件>:<行号> 或命令输出',
      '五、提交前自检（只读 stdin，不写临时草稿文件）：node scripts/check_acceptance_verbatim.js --case <NN> --stdin；把报告正文（含标准文件头）从标准输入传入，必须 exit 0 再交。',
      '六、若本次派发包的 files 含 outbox/reports/rejected/ 上次拒收候选，先读该候选中的「## 硬闸拒绝」错误清单，逐条修正后再交。',
      '七、不得自行改业务文件；验收方不得改真实 STATUS.md/WAKE，由 relay 按顶部流程状态写回。'
    ].join('\n');
    return Object.assign(common, {
      actionType: 'acceptance_submit', role: '验收方', constructionAgent, expectedFile: '14-验收-' + agent + '.md',
      files: itemFilesRel(task.dirName).concat([base + '/13-任务卡.md', base + '/progress.md', base + '/07-最终方案.md', base + '/code-review-final.md']).concat(rejectedRel ? [rejectedRel] : []).filter((f) => exists(path.join(projectRoot, f))),
      triggerFiles: common.triggerFiles.concat([path.join(itemDir, 'progress.md'), path.join(itemDir, 'code-review-final.md')].filter(exists)),
      format: acceptanceFormat
    });
  }
  throw new Error('unsupported_row_or_phase:' + row.reason + '/' + status.phase);
}

function summaryOfResult(r) {
  return {
    ok: !!r.ok, error: r.error || null, error_class: r.error_class || null,
    stderr_summary: r.stderr_summary || null, stop: !!r.stop,
    parsed_status: r.parsed ? r.parsed.status : null,
    expected: r.expected ? { phase: r.expected.phase, waiting: r.expected.waiting, statusText: r.expected.statusText } : null,
    write: r.write ? path.basename(r.write.path) : null,
    budget: r.budget || null
  };
}

async function runTask(opts) {
  const o = opts || {};
  const projectRoot = path.resolve(o.projectRoot || path.join(__dirname, '..'));
  const task = resolveTaskDir(projectRoot, o.item);
  const itemDir = task.itemDir;
  const dialogueDir = task.dialogueDir;
  const outboxDir = path.join(itemDir, 'outbox');
  ensureDir(outboxDir);
  const statusFile = path.join(itemDir, 'STATUS.md');
  const wakeFile = path.join(dialogueDir, 'WAKE.md');
  const originalFile = path.join(itemDir, '00-原话.md');
  const auditObj = o.audit || audit.createAudit(outboxDir);
  const lockOwner = (o.owner || OWNER) + '-' + process.pid;
  const lock = router.acquireInstanceLock(outboxDir, lockOwner);
  if (!lock.ok) {
    return { ok: false, stopped: true, reason: 'instance_lock_busy', holder: lock.holder || null, task: task.dirName };
  }
  // 第123条：自动账本仅作统计/历史留痕，不再作派发前置（无 budget.json 也可直接派发）；dryRun 不落盘。
  let autoBudget = null;
  const rosterForRun = ar.loadRoster(projectRoot, { noSnapshot: true });
  const cliAgents = ar.cliAgents(rosterForRun);
  const budgetFile = path.join(outboxDir, 'budget.json');
  if (!o.dryRun && exists(statusFile) && !exists(budgetFile)) {
    autoBudget = audit.initAutoBudget(outboxDir, { budget_id: 'relay-' + task.itemNo, agents: cliAgents });
    try {
      auditObj.log('budget_auto_init', {
        ok: !!autoBudget.ok, created: !!autoBudget.created, budget_id: 'relay-' + task.itemNo,
        approvedTotal: (cliAgents.length * audit.AUTO_GRANT_PER_AGENT),
        grantPolicy: audit.AUTO_GRANT_POLICY, agents: cliAgents.slice(),
        error: autoBudget.error || null
      });
    } catch (_) {}
  }
  const clock = o.clock || { ms: (o.now ? new Date(o.now).getTime() : Date.now()) };
  const nowFn = o.now ? (() => new Date(o.now)) : (() => new Date(clock.ms));
  const sleepImpl = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const maxSteps = o.maxSteps || 8;
  const switches = o.switches || st.loadProjectSwitches(projectRoot, process.env);
  const results = [];
  const cards = [];
  const cardKeys = new Set();
  const skipNotified = new Set();
  let calls = 0;
  let steps = 0;
  let testGateRuns = 0;
  let cooldownWaits = 0;
  let asyncInfo = null;
  let asyncDispatched = false;
  try {
    // 117 异步链路（默认关闭）：调度器每次被唤醒先补查崩溃遗留 + 消费报告/worker 事件（单消费者串行）
    if (switches.master && switches.asyncDispatch && !o.dryRun) {
      const rec = wk.reconcileWorkerState(projectRoot, task, { switches, audit: auditObj, now: nowFn().getTime(), pidAlive: o.pidAlive, startTime: o.startTime });
      const rep = sec.consumeReports(projectRoot, task, { switches, audit: auditObj, now: nowFn().getTime() });
      const evs = wk.consumeWorkerEvents(projectRoot, task, { switches, audit: auditObj, now: nowFn().getTime(), toleranceMs: o.toleranceMs });
      let reeval = null;
      try {
        const S = require('./scheduler-v16');
        const qRec = S.recoverQueue(projectRoot, nowFn().getTime(), undefined, itemDir);
        if (qRec && qRec.starved && qRec.starved.length) {
          const r = S.reconcileExecutionState({ projectRoot, itemDir, nowMs: nowFn().getTime() });
          auditObj.log('queue_starved_reconcile', { starved: qRec.starved, recovered: r.recovered.length, conflicted: r.conflicted.length });
        }
        if (S.isSafetyBlocked(projectRoot)) S.pauseClaimedForSafety(projectRoot, itemDir);
        reeval = S.reevaluatePendingConflicts(projectRoot, itemDir, nowFn().getTime());
      } catch (e) { auditObj.log('report_reeval_error', { error: e.message }); recordEntryBug(projectRoot, 'report_reeval_error', e); }
      asyncInfo = { reconcile: rec, reports: rep, worker_events: evs, reeval };
      // 第121条 M4：--consume-events 只表示“先幂等消费事件”，消费后必须继续 reconcile/派发/cooldown，不提前 return consume_only
      if (o.consumeEvents) auditObj.log('consume_events_continue', { consumed: (evs && evs.consumed) || 0, duplicate: (evs && evs.duplicate) || 0 });
    }
    let terminalReason = null;
    while (steps < maxSteps) {
      const stop = router.checkStop(dialogueDir, itemDir);
      if (stop.stop) { terminalReason = 'STOP_present'; break; }
      const status = sc.readStatus(statusFile);
      const now = nowFn();
      if (CARD_STOP_PHASES.includes(status.phase)) { terminalReason = 'terminal_or_user_phase:' + status.phase; break; }
      // 第146条：施工与验收之间的自动测试关（待测试 -> gate -> 待验收/待执行）
      if (status.phase === '待测试') {
        if (o.dryRun) { terminalReason = 'test_gate_dry_run'; break; }
        if (testGateRuns >= 1) { terminalReason = 'test_gate_status_write_failed_or_still_waiting_test'; break; }
        testGateRuns++;
        const gateRes = await tg.runTaskGate({ projectRoot, task, status, nowMs: now.getTime() });
        auditObj.log('test_gate_run', { task_no: task.itemNo, ok: !!gateRes.ok, run_id: gateRes.runId, status: gateRes.latest && gateRes.latest.status, failure: gateRes.failure_summary || null, status_after: gateRes.status_after || null });
        results.push({ type: 'test_gate', ok: !!gateRes.ok, run_id: gateRes.runId, failure_summary: gateRes.failure_summary || null });
        if (!gateRes.ok) ch.appendAsk(itemDir, '自动测试关未通过，已返工给施工方（详见 outbox/test-gate/latest.md）：' + String(gateRes.failure_summary || 'unknown').slice(0, 300));
        continue;
      }
      if (status.phase === '待验收') {
        const ev = tg.verifyTestGateEvidence({ projectRoot, taskNo: task.itemNo, status, itemDir });
        if (!ev.ok) {
          const seenKey = audit.sha256('test_gate_evidence|' + ev.error + '|' + (status.basis || ''));
          const seen = ch.markSeen(outboxDir, seenKey, { type: 'test_gate_evidence', error: ev.error });
          auditObj.log('test_gate_evidence_block', { task_no: task.itemNo, ok: false, error: ev.error, legacy: !!ev.legacy, dedup: !seen.isNew });
          if (seen.isNew) ch.appendAsk(itemDir, '待验收证据校验未通过，已拒绝派发验收（不自动回置待测试/不自动重跑）：' + ev.error + '\n请施工方补齐后显式将 STATUS 置回「待测试 / 等自动测试关」再跑 entry。');
          terminalReason = 'test_gate_evidence_invalid:' + ev.error;
          break;
        }
        auditObj.log('test_gate_evidence_ok', { task_no: task.itemNo, legacy: !!ev.legacy, digest: ev.digest || null });
      }
      let handoffInfo = null;
      if (status.phase === '待会签') {
        handoffInfo = ch.ensureCosignWakes({ projectRoot, task, status, source: 'entry_scan', auditObj, now: now.getTime(), dryRun: !!o.dryRun });
        if (handoffInfo && !handoffInfo.ok) { terminalReason = 'cosign_handoff_failed:' + (handoffInfo.error || 'unknown'); break; }
      }
      const wakeTextNow = fs.existsSync(wakeFile) ? fs.readFileSync(wakeFile, 'utf8') : '';
      const waitingNotes = [];
      const allRows = sc.parseWake(wakeTextNow);
      for (const bad of allRows) {
        if (bad.ok) continue;
        const raw = String(bad.raw || '');
        if (!raw.includes(task.itemLabel)) continue;
        const badErr = bad.error || 'invalid';
        const seenKey = audit.sha256('wake_row_invalid|' + (bad.lineNo || 0) + '|' + badErr + '|' + audit.sha256(raw));
        const seen = ch.markSeen(outboxDir, seenKey, { type: 'wake_row_invalid', lineNo: bad.lineNo || null, error: badErr });
        if (seen.isNew) {
          auditObj.log('wake_row_invalid', { lineNo: bad.lineNo || null, error: badErr, raw: raw.slice(0, 160), key: seenKey });
          ch.appendFailure(outboxDir, { item: task.itemNo, error: 'wake_row_invalid:' + badErr, error_class: 'relay_control', stage: 'wake_parse', line_no: bad.lineNo || null, raw: raw.slice(0, 300) });
          ch.appendAsk(itemDir, '调度发现非法 WAKE 控制行（未静默忽略，需人工修复）：\n- 行号：' + (bad.lineNo || '未知') + '\n- 原因：' + badErr + '\n- 原文：' + raw.slice(0, 300));
        } else {
          auditObj.log('wake_row_invalid', { lineNo: bad.lineNo || null, error: badErr, key: seenKey, dedup: true });
        }
        waitingNotes.push({ lineNo: bad.lineNo || null, reason: 'wake_row_invalid', error: badErr });
      }
      const rows = allRows.filter((r) => r.ok && r.item === task.itemLabel);
      const actionable = [];
      const recordPlanSkip = (label, detail) => {
        const det = detail || {};
        const seenKey = audit.sha256('plan_skip|' + label + '|' + (det.agent || '') + '|' + (det.phase || ''));
        if (skipNotified.has(seenKey)) return;
        skipNotified.add(seenKey);
        const seen = ch.markSeen(outboxDir, seenKey, { type: 'plan_skip', error: label, agent: det.agent || null, phase: det.phase || null });
        auditObj.log('plan_skip', Object.assign({ error: label, dedup: !seen.isNew }, det));
        if (seen.isNew) {
          ch.appendFailure(outboxDir, Object.assign({ item: task.itemNo, error: label, error_class: 'relay_control', stage: 'plan' }, det));
          ch.appendAsk(itemDir, '调度计划跳过（需人工关注）：' + label + '\n- ' + JSON.stringify(det));
        } else {
          auditObj.log('plan_skip_dedup', { dedup: true, key: seenKey, error: label, agent: det.agent || null, phase: det.phase || null });
        }
        waitingNotes.push(Object.assign({ reason: 'plan_skip', error: label }, det));
      };
      for (const row of rows) {
        if (row.state !== '待接') continue;
        // 拒收退避：未到 retry_after 不派发，也不退化成 no_actionable_cli_row
        const ra = recov.retryAfterOf(row);
        if (ra && now.getTime() < ra) {
          waitingNotes.push({ lineNo: row.lineNo, agent: (targetNames(row)[0] || null), reason: 'retry_backoff', retry_count: recov.retryCountOf(row), next_retry_at: audit.nowIso(new Date(ra)) });
          auditObj.log('cosign_retry_wait', { lineNo: row.lineNo, agent: targetNames(row)[0] || null, retry_count: recov.retryCountOf(row), next_retry_at: audit.nowIso(new Date(ra)) });
          continue;
        }
        const exp = router.checkExpiry(row, status, now);
        if (exp.expired) {
          const r = markRowExpired(dialogueDir, row, exp);
          auditObj.log('wake_mark_expired', { lineNo: row.lineNo, layer: exp.layer, reason: exp.reason, ok: r.ok });
          if (exp.reason === 'basis_mismatch' || exp.reason === 'status_mismatch') {
            const ag = targetNames(row)[0] || null;
            const detail = { lineNo: row.lineNo, agent: ag, layer: exp.layer, reason: exp.reason, row_basis: row.basis || null, status_basis: router.statusBasisOf(status), status_phase: status.phase, status_waiting: status.waiting || null, status_updated: status.updated || status.basis || null, row_expected: row.basis || null, status_actual: { phase: status.phase, waiting: status.waiting || null, updated: status.updated || status.basis || null } };
            const seenKey = audit.sha256('wake_expiry|' + row.lineNo + '|' + exp.reason + '|' + (ag || ''));
            const seen = ch.markSeen(outboxDir, seenKey, { type: 'wake_expiry', lineNo: row.lineNo, error: exp.reason, agent: ag });
            if (seen.isNew) {
              ch.appendFailure(outboxDir, Object.assign({ item: task.itemNo, error: exp.reason, error_class: 'relay_control', stage: 'wake_expiry' }, detail));
              ch.appendAsk(itemDir, 'WAKE 依据/状态不一致，已按过期处理并需人工确认：\n- 行号：' + row.lineNo + '\n- 原因：' + exp.reason + '\n- 行依据（期望）：' + (row.basis || '') + '\n- 当前 STATUS（实际）：阶段=' + status.phase + '，等谁=' + (status.waiting || '') + '，更新时间=' + (status.updated || status.basis || ''));
              auditObj.log('wake_expiry_alarm', { lineNo: row.lineNo, reason: exp.reason, agent: ag, key: seenKey });
            } else {
              auditObj.log('wake_expiry_dedup', { dedup: true, lineNo: row.lineNo, reason: exp.reason, agent: ag, key: seenKey });
            }
            waitingNotes.push(Object.assign({ reason: exp.reason }, detail));
          }
          continue;
        }
        const names = targetNames(row);
        const cliNames = names.filter((n) => cliAgents.includes(n));
        if (!cliNames.length) {
          if (names[0] !== '用户') {
            const key = row.lineNo + ':' + names.join(',');
            if (!cardKeys.has(key)) {
              cardKeys.add(key);
              const card = writeCard(outboxDir, projectRoot, task, row, names, status.phase);
              cards.push(card);
              auditObj.log('card_written', card);
              if (status.phase === '待会签' && row.reason === '评审') ch.recordDispatchAttempt(auditObj, { lineNo: row.lineNo, agent: names[0], mode: 'card', result: 'card_written', file: path.basename(card.file) });
            }
          }
          continue;
        }
        const supported =
          (row.reason === '评审' && (status.phase === '待评审' || status.phase === '待会签')) ||
          (row.reason === '汇总' && status.phase === '待汇总') ||
          (row.reason === '验收' && status.phase === '待验收');
        if (!supported) {
          recordPlanSkip('status_mismatch', { lineNo: row.lineNo, agent: cliNames[0], row_reason: row.reason, row_basis: row.basis || null, phase: status.phase, waiting: status.waiting || null, status_basis: router.statusBasisOf(status) });
          continue;
        }
        // 用于提前判断结果文件是否已存在（避免白扣一次）
        try {
          const ctxProbe = buildActionContext({ task, row, agent: cliNames[0], status, now, originalFile, wakeFile, statusFile, outboxDir, auditObj, projectRoot, opts: o });
          actionable.push({ row, agent: cliNames[0], ctx: ctxProbe });
        } catch (e) {
          const rawMsg = e && e.message ? e.message : 'unknown';
          if (isTerminalPlanError(rawMsg)) markRowPlanFailed(dialogueDir, row, rawMsg, auditObj);
          recordPlanSkip(classifyPlanError(rawMsg), { lineNo: row.lineNo, agent: cliNames[0], phase: status.phase });
        }
      }

      let chosen = actionable[0] || null;
      // 同人继续：最后一位评审完成后 STATUS→待汇总/汇总方(X)，按协议不新写 WAKE，自动接汇总
      if (!chosen && status.phase === '待汇总') {
        const m = /^汇总方\(([^)]+)\)$/.exec(status.waiting || '');
        if (m && cliAgents.includes(m[1])) {
          try {
            const synthRow = { lineNo: null, reason: '汇总', item: task.itemLabel, state: '待接', target: '汇总方(' + m[1] + ')', note: '', ok: true };
            const ctx = buildActionContext({ task, row: synthRow, agent: m[1], status, now, originalFile, wakeFile, statusFile, outboxDir, auditObj, projectRoot, opts: o });
            ctx.skipWakeRow = true;
            chosen = { row: synthRow, agent: m[1], ctx, implicit: true };
          } catch (e) {
            const rawMsg = e && e.message ? e.message : 'unknown';
            recordPlanSkip(classifyPlanError(rawMsg), { phase: '待汇总', agent: m[1] });
          }
        }
      }

      if (!chosen) {
        if (waitingNotes.length) terminalReason = 'retry_wait:' + JSON.stringify(waitingNotes);
        else terminalReason = cards.length ? 'card_generated_stop' : 'no_actionable_cli_row';
        break;
      }
      const ctx = chosen.ctx;
      if (o.dryRun) {
        results.push({ dry_run: true, lineNo: chosen.row.lineNo, agent: chosen.agent, actionType: ctx.actionType || 'review_submit', reason: ctx.reason, phase: status.phase, expectedFile: ctx.expectedFile || null });
        terminalReason = 'dry_run';
        break;
      }
      ctx.now = now;
      ctx.audit = auditObj;
      if (chosen.implicit) ctx.implicit = true;
      if (switches.master && switches.asyncDispatch) {
        // 117 M1/M2/M3/M7/M14/M15：异步派发（默认关闭；确认启动后落 ai-state 再放任务实例锁）
        const resA = await wk.dispatchAsync(ctx, {
          switches, projectRoot, startupTimeoutMs: o.startupTimeoutMs, spawnWorker: o.spawnWorker,
          pollIntervalMs: o.pollIntervalMs, kill: o.kill, pidAlive: o.pidAlive, startTime: o.startTime,
          onWorkerSpawned: o.onWorkerSpawned, noReplyMs: o.noReplyMs, heartbeatMs: o.heartbeatMs,
          hardTimeoutMs: o.hardTimeoutMs, leaseMs: o.leaseMs, specOverride: o.specOverride, triggerOpts: o.triggerOpts
        });
        steps++;
        results.push({
          lineNo: chosen.row.lineNo, agent: chosen.agent, actionType: ctx.actionType || 'review_submit',
          implicit: !!chosen.implicit, async: true, ok: !!resA.ok, dispatched: !!resA.dispatched,
          wake_id: resA.wake_id || null, duplicate: !!resA.duplicate, queued: !!resA.queued,
          error: resA.error || null, state: resA.state || null, budget: resA.no_budget_deduct ? { deducted: false } : undefined
        });
        if (ctx.actionType === 'cosign') {
          let resLabel = 'failed:' + (resA.error || 'unknown');
          if (resA.ok && resA.dispatched) resLabel = 'dispatched';
          else if (resA.ok && resA.duplicate) resLabel = 'duplicate_skip';
          else if (resA.queued) resLabel = 'queued';
          ch.recordDispatchAttempt(auditObj, {
            lineNo: chosen.row.lineNo, agent: chosen.agent, mode: 'async', result: resLabel,
            wake_id: resA.wake_id || ctx.wake_id || null, error: resA.ok ? null : (resA.error || null), queued: !!resA.queued
          });
        }
        if (resA.ok && resA.dispatched) {
          asyncDispatched = true; terminalReason = 'async_dispatched';
          try {
            const S = require('./scheduler-v16');
            const wakeId = resA.wake_id || ctx.wake_id || null;
            if (wakeId) {
              const qm = S.markQueuedDispatched(projectRoot, { task_no: task.itemNo, wake_id: wakeId, owner_agent: chosen.agent });
              if (qm.ok) auditObj.log('queue_claimed_on_dispatch', { queue_id: qm.item.queue_id, wake_id: wakeId });
              if (!S.getExecutionState(itemDir, task.itemNo, wakeId)) S.initState(projectRoot, itemDir, { task_no: task.itemNo, wake_id: wakeId, state: 'DISCOVERED' });
              S.transitionState(projectRoot, itemDir, { task_no: task.itemNo, wake_id: wakeId, to: 'DISPATCHED', confirmField: 'dispatch_confirmed_at', patch: { worker_pid: resA.worker_pid || null, worker_job_id: resA.jobFile || null, queue_id: qm.ok ? qm.item.queue_id : null } });
            }
          } catch (e) { auditObj.log('dispatch_state_hook_failed', { error: e.message }); recordEntryBug(projectRoot, 'dispatch_state_hook_failed', e); }
          break;
        }
        if (resA.ok && resA.duplicate) { terminalReason = 'async_duplicate_skip'; break; }
        if (resA.error === 'cooldown60s') { terminalReason = 'cooldown60s'; break; }
        if (resA.error === 'ai_lock_busy' || resA.error === 'ai_lock_unverified') {
          if (resA.error === 'ai_lock_busy') {
            try {
              const S = require('./scheduler-v16');
              const wakeId = resA.wake_id || ctx.wake_id || (chosen.row && chosen.row.wakeId) || null;
              if (wakeId) {
                const q = S.enqueuePending(projectRoot, { task_no: task.itemNo, wake_id: wakeId, wake_line_ref: chosen.row.lineNo || null, owner_agent: chosen.agent });
                auditObj.log('ai_lock_busy_enqueue', { ok: q.ok, idempotent: !!q.idempotent, queue_id: q.item ? q.item.queue_id : null, error: q.error || null });
              }
            } catch (e) { auditObj.log('ai_lock_busy_enqueue_failed', { error: e.message }); recordEntryBug(projectRoot, 'ai_lock_busy_enqueue_failed', e); }
          }
          terminalReason = 'async_ai_lock_' + resA.error; break;
        }
        if (resA.stopped) { terminalReason = 'stopped:' + resA.error; break; }
        terminalReason = 'async_dispatch_failed:' + (resA.error || 'unknown');
        break;
      }
      const res = await router.handleCliRow(ctx);
      steps++;
      if (res.ok) calls++;
      results.push(Object.assign(summaryOfResult(res), { lineNo: chosen.row.lineNo, agent: chosen.agent, actionType: ctx.actionType || 'review_submit', implicit: !!chosen.implicit }));
      if (ctx.actionType === 'cosign') {
        ch.recordDispatchAttempt(auditObj, {
          lineNo: chosen.row.lineNo, agent: chosen.agent, mode: 'cli', result: res.ok ? 'written' : ('failed:' + (res.error || 'unknown')),
          error: res.ok ? null : (res.error || null)
        });
      }
      if (!res.ok) {
        if (res.error === 'cooldown60s') {
          const blocked = res.blockedBy || [];
          if (cooldownWaits < 3) {
            let waitMs = 60500;
            try {
              const b = audit.loadBudget(outboxDir);
              waitMs = Math.max(0, 60000 - ((nowFn().getTime()) - Number(b.lastCallEndMs || 0))) + 200;
            } catch (_) {}
            auditObj.log('cooldown_wait', { agent: chosen.agent, waitMs });
            await sleepImpl(waitMs);
            if (!o.now) clock.ms += waitMs;
            cooldownWaits++;
            continue;
          }
          terminalReason = 'cooldown60s';
          break;
        }
        if (res.stop || res.stopped) { terminalReason = 'stopped:' + res.error; break; }
        terminalReason = 'cli_row_failed:' + res.error;
        break;
      }

      // 成功后的下一步 WAKE 自动衔接
      const st2 = sc.readStatus(statusFile);
      const basis2 = router.statusBasisOf(st2);
      const time2 = audit.nowIso(now);
      if (ctx.actionType === 'acceptance_submit' && res.expected && res.expected.phase === '待执行') {
        const raw = res.write && res.write.path ? path.basename(res.write.path) : '';
        const reworkBuilder = ctx.constructionAgent || ar.firstWithRole(ar.loadRoster(projectRoot, { noSnapshot: true, noAlert: true }), 'builder');
        addWakeRow(dialogueDir, {
          time: time2, target: '施工方(' + reworkBuilder + ')', reason: '返工', item: task.itemLabel,
          state: '待接', basis: basis2, note: '验收不通过（' + raw + '）；按验收意见返工后重新交验'
        });
      }
      if (ctx.actionType === 'summary_submit' && st2.phase === '待会签') {
        const h = ch.ensureCosignWakes({ projectRoot, task, status: st2, source: 'entry_summary_hook', auditObj, now: now.getTime() });
        auditObj.log('summary_handoff_hook', { ok: !!h.ok, error: h.error || null, written: h.written || [], reused: h.reused || [] });
      }
      // 最后一位评审后：若下一位不是自己（如提案方不能汇总时转最早非提案方），则主动写汇总 WAKE
      if (ctx.actionType === 'review_submit' && st2.phase === '待汇总') {
        const m = /^汇总方\(([^)]+)\)$/.exec(st2.waiting || '');
        if (m && m[1] !== ctx.agent) {
          addWakeRow(dialogueDir, {
            time: time2, target: '汇总方(' + m[1] + ')', reason: '汇总', item: task.itemLabel,
            state: '待接', basis: basis2, note: '评审已全部完成，转汇总'
          });
        }
      }
    }
    const gateBlocked = /^test_gate_(evidence_invalid|status_write_failed)/.test(String(terminalReason || ''));
    const okOut = !gateBlocked && (calls > 0 || asyncDispatched || results.length === 0 || results.every((r) => r.ok || r.dry_run));
    const hardBlocked = /^(STOP|stopped:.*STOP|cooldown60s|terminal_or_user_phase)/.test(String(terminalReason || ''));
    const pending = !!terminalReason && /(async_|consume_events|retry_wait|cooldown|pending|ai_lock|no_actionable|cosign_handoff_failed)/.test(String(terminalReason));
    const exitCode = hardBlocked ? 20 : (pending ? 10 : (okOut ? 0 : 1));
    return {
      ok: okOut, exitCode,
      task: task.dirName, item: task.itemLabel, projectRoot,
      stopped: true, reason: terminalReason || 'max_steps', max_steps_reached: !terminalReason,
      steps, calls, results, cards, switches, async: asyncInfo
    };
  } finally {
    router.releaseInstanceLock(outboxDir, lockOwner);
  }
}

// ---------- 第121条 调度器控制命令（均要求 --confirm --actor；只做本地 CAS，不直接启 CLI） ----------
function runControlCli(projectRoot, a) {
  const S = require('./scheduler-v16');
  let task;
  try { task = resolveTaskDir(projectRoot, a.item || (a._ && a._[0])); } catch (e) { return { ok: false, error: e.message }; }
  const itemDir = task.itemDir;
  const taskNo = a.taskNo || (a._ && a._[1]) || task.itemNo;
  const actor = a.actor || null;
  const outboxDir = path.join(itemDir, 'outbox');
  const auditObj = audit.createAudit(outboxDir);
  if (!a.confirm || !actor) return { ok: false, error: 'confirm_and_actor_required' };
  if (router.checkStop(task.dialogueDir, itemDir).stop) { S.auditLog(projectRoot, 'control_blocked_by_stop', { actor }); return { ok: false, error: 'blocked_by_stop' }; }
  if (a.resetCounters && !a.safetyValveReset) {
    const scope = String(a.resetCounters || 'global');
    if (!['global', 'task', 'wake'].includes(scope)) return { ok: false, error: 'invalid_reset_scope' };
    if (scope === 'global' && (a.taskNo || a.wakeId)) return { ok: false, error: 'invalid_reset_scope' };
    if (scope === 'task' && !a.taskNo) return { ok: false, error: 'invalid_reset_scope' };
    if (scope === 'wake' && (!a.taskNo || !a.wakeId)) return { ok: false, error: 'invalid_reset_scope' };
    const u = S.loadTokenUsage(itemDir);
    const scoped = (scope === 'wake' || scope === 'task') ? Object.assign({}, u, { _scope_task: a.taskNo, _scope_wake: a.wakeId }) : u;
    u.baseline_offset = u.baseline_offset || {};
    const before = S.sumTokens(scoped, scope);
    u.baseline_offset[scope] = before; u.updated_at = audit.nowIso();
    require('./audit').writeAtomic(path.join(outboxDir, 'token-usage.json'), JSON.stringify(u, null, 2) + '\n');
    S.auditLog(projectRoot, 'safety_valve_counters_reset', { actor, scope, task_no: a.taskNo || null, wake_id: a.wakeId || null, before, after: 0, baseline_offset: u.baseline_offset[scope] });
    return { ok: true, command: 'reset-counters', scope, baseline_offset: u.baseline_offset[scope] };
  }
  if (a.resetRetryCount) {
    const t = a.taskNo || a._[1], w = a.wakeId || a._[2];
    const s = S.loadExecutionState(itemDir); const rec = s.states[S.stateKey(t, w)];
    if (!rec) return { ok: false, error: 'state_missing' };
    rec.retry_count = 0; rec.updated_at = audit.nowIso(); S.saveExecutionState(itemDir, s);
    S.auditLog(projectRoot, 'retry_wait_count_reset', { actor, task_no: t, wake_id: w });
    return { ok: true, command: 'reset-retry-count', task_no: t, wake_id: w };
  }
  if (a.safetyValveReset || a.safetyValveTrip) {
    const blocked = !!a.safetyValveTrip;
    if (blocked) {
      const sv = S.setSafetyValve(projectRoot, itemDir, true, a.scope || 'manual_trip', audit.nowIso());
      auditObj.log('safety_valve_trip', { actor, epoch: sv.epoch, scope: a.scope || null });
      S.pauseClaimedForSafety(projectRoot, itemDir);
      if (!a.resumeNext && !a.resumeQueue && !a.resumeTask) return { ok: true, command: 'safety-valve-trip', safety_valve: sv };
    } else {
      let options = { actor };
      if (a.resetCounters) {
        const scope = String(a.resetCounters);
        if (!['global', 'task', 'wake'].includes(scope)) return { ok: false, error: 'invalid_reset_scope' };
        if (scope === 'global' && (a.taskNo || a.wakeId)) return { ok: false, error: 'invalid_reset_scope' };
        if (scope === 'task' && !a.taskNo) return { ok: false, error: 'invalid_reset_scope' };
        if (scope === 'wake' && (!a.taskNo || !a.wakeId)) return { ok: false, error: 'invalid_reset_scope' };
        options = Object.assign(options, { resetCounters: true, scope, task_no: a.taskNo, wake_id: a.wakeId });
      }
      const r = S.resetSafetyValveWithCounters(projectRoot, itemDir, options);
      if (!a.resumeNext && !a.resumeQueue && !a.resumeTask) return Object.assign({ ok: true, command: 'safety-valve-reset' }, r);
    }
  }
  if (a.resumeNext) {
    const wakeId = a.wakeId || (a._ && a._[2]);
    const r = S.resumeNext(projectRoot, itemDir, { task_no: a.taskNo || a._[1] || taskNo, wake_id: wakeId, expect_next_wake_id: a.expectNextWakeId, expect_hash: a.expectHash, actor });
    auditObj.log(r.ok ? 'resume_next' : 'next_resume_cas_failed', { actor, wake_id: wakeId, ok: r.ok, error: r.error || null });
    if (!a.resumeQueue && !a.resumeTask) return Object.assign({ command: 'resume-next' }, r);
  }
  if (a.resumeQueue) {
    const r = S.resumeQueue(projectRoot, { queue_id: a.queueId, expect_version: a.expectVersion !== undefined ? Number(a.expectVersion) : undefined, actor });
    auditObj.log('resume_queue', { actor, queue_id: a.queueId, ok: r.ok, error: r.error || null });
    if (!a.resumeTask) return Object.assign({ command: 'resume-queue' }, r);
  }
  if (a.resumeTask) {
    const wakeId = a.wakeId || (a._ && a._[2]) || null;
    let hasConflict = S.reportNeedsConflict(itemDir, wakeId || '');
    try {
      const es = S.loadExecutionState(itemDir);
      for (const rec of Object.values(es.states || {})) {
        if ((taskNo && rec.task_no !== taskNo) || (wakeId && rec.wake_id !== wakeId)) continue;
        if (rec.state === 'PENDING_CONFLICT' || rec.conflict_unresolved || rec.state === 'NEEDS_USER') hasConflict = true;
      }
    } catch (_) {}
    const r = S.resumeTask(projectRoot, { task_no: taskNo, wake_id: wakeId, actor, hasConflict });
    auditObj.log(r.ok ? 'resume_task' : 'queue_resume_cas_failed', { actor, task_no: taskNo, wake_id: wakeId, ok: r.ok, error: r.error || null });
    return Object.assign({ command: 'resume-task' }, r);
  }
  if (a.resolveReport) {
    const wakeId = a.wakeId || (a._ && a._[2]);
    const round = Number(a.round);
    const mode = a.mode;
    if (!wakeId || !Number.isFinite(round) || !['append', 'replace', 'discard'].includes(mode)) return { ok: false, error: 'resolve_args_invalid' };
    if (mode === 'discard') {
      const env = S.loadEnvelope(itemDir, wakeId); const rp = env.reports.find((x) => x.round === round);
      if (!rp || rp.applied) return { ok: false, error: 'report_resolve_failed' };
      rp.state = 'discarded'; rp.discarded_at = audit.nowIso(); rp.discarded_by = actor; S.saveEnvelope(itemDir, wakeId, env);
      auditObj.log('report_resolved', { actor, wake_id: wakeId, round, mode, before: a.expectHash || null, after: null });
      return { ok: true, command: 'resolve-report', mode, report: rp };
    }
    const env = S.loadEnvelope(itemDir, wakeId); const rp = env.reports.find((x) => x.round === round);
    if (rp) { rp.state = 'staged'; delete rp.conflict; S.saveEnvelope(itemDir, wakeId, env); }
    const r = S.applyStagedReport(projectRoot, itemDir, wakeId, round, { allowConflict: true, expectOldHash: a.expectHash });
    auditObj.log(r.ok ? 'report_resolved' : 'report_resolve_failed', { actor, wake_id: wakeId, round, mode, before: a.expectHash || null, after: r.after || null, error: r.error || null });
    return Object.assign({ command: 'resolve-report', mode }, r);
  }
  if (a.resolveDispatchDesync) {
    const wakeId = a.wakeId || (a._ && a._[2]);
    const decision = a.decision;
    if (!['already_dispatched', 'no_dispatch'].includes(decision)) return { ok: false, error: 'decision_invalid' };
    const s = S.loadExecutionState(itemDir); const rec = s.states[S.stateKey(a.taskNo || a._[1] || taskNo, wakeId)];
    if (!rec) return { ok: false, error: 'state_missing' };
    if (a.expectHash && S.executionStateHash(itemDir) !== a.expectHash) return { ok: false, error: 'dispatch_desync_cas_failed' };
    if (a.expectNextWakeId && rec.next_wake_id !== a.expectNextWakeId) return { ok: false, error: 'dispatch_desync_cas_failed' };
    if (rec.desync_decision && rec.desync_decision !== decision) return { ok: false, error: 'dispatch_desync_already_resolved' };
    if (rec.desync_decision === decision) return { ok: true, noop: true, command: 'resolve-dispatch-desync', decision };
    if (decision === 'already_dispatched') { rec.state = 'DISPATCHED'; rec.dispatch_confirmed_at = rec.dispatch_confirmed_at || audit.nowIso(); }
    else { delete rec.dispatch_confirmed_at; delete rec.worker_pid; delete rec.worker_job_id; rec.next_dispatch_blocked = 'STATE_DESYNC_REVIEW'; }
    rec.desync_hold = false;
    rec.desync_decision = decision; rec.desync_resolved_by = actor; rec.desync_resolved_at = audit.nowIso();
    S.saveExecutionState(itemDir, s); auditObj.log('dispatch_desync_resolved', { actor, wake_id: wakeId, decision });
    return { ok: true, command: 'resolve-dispatch-desync', decision, rec };
  }
  if (a.resolveSummaryConflict) {
    const SC = require('./summary-chain');
    const seven = path.join(itemDir, '07-最终方案.md');
    const thirteen = path.join(itemDir, '13-任务卡.md');
    const s7 = exists(seven) ? fs.readFileSync(seven, 'utf8') : '';
    const s13 = exists(thirteen) ? fs.readFileSync(thirteen, 'utf8') : '';
    const m7 = /^#\s*.*?v(\d+)/m.exec(s7) || /\bv(\d+)\b/.exec(s7);
    const m13 = /^#\s*.*?v(\d+)/m.exec(s13) || /\bv(\d+)\b/.exec(s13);
    const r = SC.resolveSummaryConflict({
      projectRoot, itemDir, task_no: taskNo,
      keep_segment: a.keepSegment, expect_head: a.expectHead, expect_file_hash: a.expectFileHash,
      confirm: a.confirm, actor,
      current07Hash: exists(seven) ? audit.sha256(fs.readFileSync(seven)) : null,
      current07Version: m7 ? Number(m7[1]) : null,
      current13Version: m13 ? Number(m13[1]) : null
    });
    return Object.assign({ command: 'resolve-summary-conflict' }, r);
  }
  if (a.resolveArchivedAmbiguous) {
    const R = require('./rollback');
    let manifest = null;
    if (a.manifest) {
      const mp = R.assertInside(projectRoot, a.manifest, 'manifest');
      if (!mp.ok) return { ok: false, error: 'invalid_path:' + mp.error };
      manifest = JSON.parse(fs.readFileSync(mp.full, 'utf8'));
    }
    const r = R.resolveArchivedAmbiguous({
      projectRoot, itemDir, task_no: a.taskNo || a._[1], decision: a.decision,
      expect_state_hash: a.expectStateHash, confirm_archived_override: !!a.confirmArchivedOverride,
      confirm: a.confirm, actor, manifest, ask_hash: a.askHash
    });
    return Object.assign({ command: 'resolve-archived-ambiguous' }, r);
  }
  if (a.ackTaskPreserved) {
    const R = require('./rollback');
    const r = R.ackTaskPreserved({ projectRoot, itemDir, task_no: a.taskNo || a._[1], expect_state_hash: a.expectStateHash, confirm: a.confirm, actor });
    return Object.assign({ command: 'ack-task-preserved' }, r);
  }
  if (a.createRollbackManifest) {
    const R = require('./rollback');
    let backupDir = path.join(projectRoot, 'tmp', 'r121-before-wb-20261222-185842');
    if (a.backupDir) {
      const bp = R.assertInside(projectRoot, a.backupDir, 'backup');
      if (!bp.ok) return { ok: false, error: 'invalid_path:' + bp.error };
      backupDir = bp.full;
    }
    const r = R.createRollbackManifest({ projectRoot, itemDir, task_no: taskNo, backupDir });
    return Object.assign({ command: 'create-rollback-manifest' }, r);
  }
  if (a.rollback) {
    const R = require('./rollback');
    let manifest = null;
    if (a.manifest) {
      const mp = R.assertInside(projectRoot, a.manifest, 'manifest');
      if (!mp.ok) return { ok: false, error: 'invalid_path:' + mp.error };
      manifest = JSON.parse(fs.readFileSync(mp.full, 'utf8'));
    }
    const r = R.rollbackFromManifest({ projectRoot, itemDir, manifest, task_no: taskNo, actor, confirmArchivedOverride: !!a.confirmArchivedOverride });
    return Object.assign({ command: 'rollback' }, r);
  }
  if (a.reconcile) {
    const r = S.reconcileExecutionState({ projectRoot, itemDir, nowMs: Date.now() });
    return Object.assign({ ok: true, command: 'reconcile' }, r);
  }
  return { ok: false, error: 'no_control_command' };
}

async function main(argv) {
  const a = parseArgs(argv);
  if (a.help) {
    console.log('用法: node relay/entry.js --item <NN|目录名> [--project <项目根>] [--dry-run] [--json] [--max-steps N]');
    console.log('      node relay/entry.js --report --item <NN> --from <四家名字> --wake-id <id>|--trigger user --stage <阶段> [--result <文件>...] [--summary <摘要>] [--project <项目根>]');
    console.log('      node relay/entry.js --item <NN> --safety-valve-reset|--safety-valve-trip --confirm --actor <user>');
    console.log('      node relay/entry.js --item <NN> --resume-next <task_no> <wake_id> --expect-next-wake-id <id> --expect-hash <statehash> --confirm --actor <user>');
    console.log('      node relay/entry.js --item <NN> --resume-queue --queue-id <id> --expect-version <v> --confirm --actor <user>');
    console.log('      node relay/entry.js --item <NN> --resume-task --task-no <no> [--wake-id <id>] --confirm --actor <user>');
    console.log('      node relay/entry.js --item <NN> --resolve-report --wake-id <id> --round <n> --mode append|replace|discard --expect-hash <old> --confirm --actor <user>');
    return 0;
  }
  // R6：通用缺值/未知参数早短路（在 --report / regenerate-08 / 控制命令 / runTask 之前）
  {
    const invalidArgs = [];
    for (const m of (a.__missing || [])) invalidArgs.push('invalid_args:missing_value:' + m);
    for (const u of (a.__unknown || [])) invalidArgs.push('invalid_args:unknown_arg:' + u);
    if (invalidArgs.length) {
      const msg = invalidArgs.join('; ');
      if (a.json) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
      else console.error(msg);
      return 2;
    }
  }
  const projectRoot = a.project ? path.resolve(a.project) : path.join(__dirname, '..');
  // 第 148 条：每轮 main 初始化完成、任何出卡/派发/人工读取前确保任务状态清单新鲜（缺失/不一致才重建，失败仅告警不阻断）
  try {
    const ts = require('./task-status');
    const er = ts.ensureTaskStatusFresh(projectRoot, { reason: 'entry.main' });
    if (er && er.ok === false) console.warn('[task-status] 启动清单兜底失败（不阻断）：' + (er.error || 'unknown'));
  } catch (e) {
    console.warn('[task-status] 启动清单兜底异常（不阻断）：' + (e && e.message ? e.message : String(e)));
  }
  // M10：--report 必须在最前分流，绝不落入 runTask
  // M4（133 返工）：严格按 --report validateReportArgs → regenerate-08 的顺序，避免 regenerate-08 抢跑
  if (a.report) {
    let r;
    try { r = runReportCli(projectRoot, a); } catch (e) { r = { ok: false, error: e && e.message ? e.message : String(e) }; }
    if (a.json) console.log(JSON.stringify(r, null, 2));
    else if (r.ok) console.log('[report] 已写入未消费事件 event_key=' + r.event_key + ' file=' + r.file);
    else console.error('[report] 错误：' + r.error);
    return r.ok ? 0 : 1;
  }
  if (a.regenerate08) {
    let r;
    try { r = require('./regenerate-08').regenerate08({ projectRoot, item: a.item || a._[0], expectHash: a.expectHash || null }); } catch (e) { r = { ok: false, error: e && e.message ? e.message : String(e) }; }
    if (a.json) console.log(JSON.stringify(r, null, 2));
    else if (r.ok) console.log('[regenerate-08] 已生成 ' + r.file + '（' + r.version + '，会签 ' + r.signed + '，汉字 ' + r.total_han + '）');
    else console.error('[regenerate-08] 失败：' + r.error);
    return r.ok ? 0 : 1;
  }
  if (a.safetyValveReset || a.safetyValveTrip || a.resumeNext || a.resumeQueue || a.resumeTask || a.resolveReport || a.resolveDispatchDesync || a.resolveSummaryConflict || a.resolveArchivedAmbiguous || a.ackTaskPreserved || a.createRollbackManifest || a.rollback || a.reconcile || a.resetRetryCount || (a.resetCounters && a.resetCounters !== true)) {
    let r;
    try { r = runControlCli(projectRoot, a); } catch (e) { r = { ok: false, error: e && e.message ? e.message : String(e) }; }
    if (a.json) console.log(JSON.stringify(r, null, 2));
    else if (r.ok) console.log('[control] ' + (r.command || 'ok') + (r.noop ? ' (noop)' : ''));
    else console.error('[control] 错误：' + r.error);
    return r.ok ? 0 : 1;
  }
  try {
    const r = await runTask({
      projectRoot, item: a.item || a._[0], dryRun: !!a.dryRun, maxSteps: a.maxSteps,
      timeoutMs: a.timeoutMs ? parseInt(a.timeoutMs, 10) : undefined, switches: st.loadProjectSwitches(projectRoot, process.env),
      consumeEvents: !!a.consumeEvents
    });
    if (a.json) console.log(JSON.stringify(r, null, 2));
    else {
      console.log('[relay] ' + r.task + ' 停止：' + r.reason + '（步数 ' + r.steps + '，真实调用 ' + r.calls + '，出卡 ' + r.cards.length + '）');
      for (const x of r.results) console.log('  - ' + (x.agent || '') + ' ' + (x.actionType || '') + ' => ' + (x.ok ? ('ok ' + (x.parsed_status || '')) : ('FAIL ' + x.error)));
      for (const c of r.cards) console.log('  - 卡：' + c.file + ' -> ' + c.to.join(','));
    }
    return typeof r.exitCode === 'number' ? r.exitCode : (r.ok ? 0 : 1);
  } catch (e) {
    recordEntryBug(projectRoot, 'uncaught_exception', e);
    if (a.json) console.log(JSON.stringify({ ok: false, error: e.message }));
    else console.error('[relay] 错误：' + e.message);
    return 2;
  }
}

module.exports = {
  OWNER, DEFAULT_TIMEOUT_MS, TRAE_DEFAULT_TIMEOUT_MS, DSH_DEFAULT_TIMEOUT_MS, defaultTimeoutForAgent,
  classifyEntryWait, classifyPlanError, isRecoverablePlanSkip, isTerminalPlanError,
  parseArgs, validateReportArgs, runReportCli, resolveTaskDir, parseWaitingNames, validReviewFile, listReviewers,
  parseConstructionAgent, cardReadFiles, buildActionContext, runTask, runControlCli, main
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}