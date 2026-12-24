'use strict';
// relay/audit.js — 审计、用量、预算与安全阀（仅 Node 内置模块）
// 第123条：取消次数/额度/wallClock 派发硬门；仅保留 60 秒冷却、STOP、安全阀与审计。usage.jsonl 为 token 权威明细。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function nowIso(d) {
  d = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

// 原子写：先写 .tmp 再 rename（同目录）
function writeAtomic(file, data) {
  const dir = path.dirname(file);
  ensureDir(dir);
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, data, { encoding: 'utf8' });
  fs.renameSync(tmp, file);
}

function appendJsonl(file, obj) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => {
      try { return JSON.parse(l); } catch (_) { return null; }
    })
    .filter(Boolean);
}

// 第123条：usage.jsonl 是每调用 token 明细的权威账本；按 call_id 单条去重/回填；缺值写「不可得」，不写 0 冒充。
const TOKEN_UNAVAILABLE = '不可得';
function tokenValue(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v.trim())) return Number(v.trim());
  return TOKEN_UNAVAILABLE;
}
function normalizeUsageRecord(rec, now) {
  const r = Object.assign({}, rec || {});
  const ts = r.ts || r.time || nowIso(now);
  const out = Object.assign({}, r, {
    ts, time: r.time || ts,
    task_no: r.task_no !== undefined ? r.task_no : (r.item !== undefined ? String(r.item) : null),
    wake_id: r.wake_id || null, agent: r.agent || null, role: r.role || null,
    cli: r.cli || r.cli_name || null,
    exit_code: r.exit_code !== undefined ? r.exit_code : (r.exit !== undefined ? r.exit : null),
    status: r.status || (r.exit_code === 0 || r.exit === 0 ? 'ok' : 'failed'),
    call_id: r.call_id || null,
    input_tokens: tokenValue(r.input_tokens),
    output_tokens: tokenValue(r.output_tokens),
    cache_read_tokens: tokenValue(r.cache_read_tokens),
    total_tokens: tokenValue(r.total_tokens),
    source: r.source || r.usage_source || 'unavailable',
    note: r.note || r.remark || null
  });
  if (!('tokens' in out) || out.tokens === null || out.tokens === undefined) out.tokens = out.total_tokens;
  return out;
}
function readUsage(outboxDir) { return readJsonl(path.join(outboxDir, 'usage.jsonl')); }
function writeUsageMerged(outboxDir, rec) {
  const file = path.join(outboxDir, 'usage.jsonl');
  const next = normalizeUsageRecord(rec, new Date());
  const rows = readUsage(outboxDir);
  let merged = false;
  if (next.call_id) {
    for (let i = 0; i < rows.length; i++) {
      if (rows[i] && rows[i].call_id === next.call_id) {
        const prev = rows[i];
        const keep = (k) => (prev[k] !== undefined && prev[k] !== null && prev[k] !== '' && prev[k] !== TOKEN_UNAVAILABLE ? prev[k] : null);
        const put = (k) => {
          const nv = next[k], pv = prev[k];
          if (nv !== undefined && nv !== null && nv !== '' && nv !== TOKEN_UNAVAILABLE) return nv;
          if (pv !== undefined && pv !== null && pv !== '' && pv !== TOKEN_UNAVAILABLE) return pv;
          return TOKEN_UNAVAILABLE;
        };
        rows[i] = Object.assign({}, prev, next, {
          input_tokens: put('input_tokens'), output_tokens: put('output_tokens'),
          cache_read_tokens: put('cache_read_tokens'), total_tokens: put('total_tokens'),
          note: next.note || prev.note || null
        });
        merged = true;
        break;
      }
    }
  }
  if (!merged) rows.push(next);
  // 重写整文件（保留每条一行；写入失败抛给调用方，由调用方降级不阻断）
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  ensureDir(path.dirname(file));
  fs.writeFileSync(tmp, rows.map((x) => JSON.stringify(x)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  fs.renameSync(tmp, file);
  try { syncTokenUsageView(outboxDir); } catch (_) {}
  return next;
}
function syncTokenUsageView(outboxDir) {
  const file = path.join(outboxDir, 'token-usage.json');
  let old = {};
  try { old = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) {}
  const rows = readUsage(outboxDir);
  const records = {};
  for (const r of rows) {
    if (!r) continue;
    const key = r.call_id || sha256(JSON.stringify(r));
    const aIn = typeof r.input_tokens === 'number' ? r.input_tokens : null;
    const aOut = typeof r.output_tokens === 'number' ? r.output_tokens : null;
    const aTotal = typeof r.total_tokens === 'number' ? r.total_tokens : null;
    records[key] = {
      record_key: key, task_no: r.task_no || null, wake_id: r.wake_id || null, agent: r.agent || null,
      cli: r.cli || null, call_id: r.call_id || null,
      actual_input_tokens: aIn, actual_output_tokens: aOut, actual_total_tokens: aTotal,
      effective_tokens: aTotal !== null ? aTotal : ((aIn !== null && aOut !== null) ? aIn + aOut : 0),
      usage_source: r.source || 'unavailable', accounted_once: true, updated_at: r.ts || nowIso()
    };
  }
  const view = {
    schema: 'ai-consensus-token-usage/v1',
    relation: 'derived_from_outbox_usage_jsonl_for_stats_only_non_blocking',
    authoritative_source: 'outbox/usage.jsonl',
    records, baseline_offset: Object.assign({}, old.baseline_offset || {}), updated_at: nowIso()
  };
  writeAtomic(file, JSON.stringify(view, null, 2) + '\n');
  return view;
}

function createAudit(outboxDir) {
  const auditFile = path.join(outboxDir, 'audit.jsonl');
  const usageFile = path.join(outboxDir, 'usage.jsonl');
  return {
    dir: outboxDir,
    auditFile,
    usageFile,
    log(event, data) {
      const rec = Object.assign({ ts: nowIso(), event }, data || {});
      appendJsonl(auditFile, rec);
      return rec;
    },
    usage(rec) {
      // 第123条：统一字段 + call_id 去重/回填；缺值写不可得，source 缺省 unavailable
      const r = writeUsageMerged(outboxDir, rec);
      try { this.usages = () => readJsonl(usageFile); } catch (_) {}
      return r;
    },
    entries() { return readJsonl(auditFile); },
    usages() { return readJsonl(usageFile); }
  };
}

// ---------- 预算 / 持久化 ----------
// 第123条：以下次数/额度字段仅保留作统计与历史兼容，不再作为派发阻断条件。
const DEFAULT_CFG = {
  approvedTotal: 0,
  perRunMax: 9,           // 单次运行（窗口）内最多 9 次调用
  perAgentMax: 6,         // 窗口内每端最多 6 次
  perAgentTaskMax: 5,     // 第115条：单任务单 CLI AI 默认 5 次（仅 autoGranted 新账启用）
  perDayMax: 12,          // 每日 12 条（跨窗口保留）
  chainMax: 6,            // 连续传递 6（跨窗口保留）
  roundMax: 3,            // 窗口内最多 3 轮
  wallClockMs: 15 * 60 * 1000, // 窗口墙钟 15 分钟
  cooldownMs: 60 * 1000   // 冷却 60 秒，自调用结束起算
};

const BUDGET_SALT = 'relay-109-budget-v1';
const AUTO_GRANT_PER_AGENT = 5;
const AUTO_GRANT_POLICY = 'perAgent5-v1';

// W6：默认 CLI/特殊审批方一律从配置名册推导，禁止模块内写死人名清单。
function rosterRootFromOutbox(outboxDir) {
  if (!outboxDir) return path.join(__dirname, '..');
  const p = path.resolve(String(outboxDir));
  if (path.basename(p) === 'outbox') return path.resolve(p, '..', '..', '..');
  return path.join(__dirname, '..');
}
function rosterForOutbox(outboxDir, projectRoot) {
  try {
    const ar = require('./agent-roster');
    return ar.loadRoster(projectRoot || rosterRootFromOutbox(outboxDir), { noSnapshot: true, noAlert: true });
  } catch (_) { return null; }
}
function defaultCliAgents(outboxDir, projectRoot) {
  try {
    const ar = require('./agent-roster');
    return ar.cliAgents(rosterForOutbox(outboxDir, projectRoot));
  } catch (_) { return []; }
}
function budgetApproverFor(outboxDir, projectRoot) {
  try {
    const ar = require('./agent-roster');
    return ar.firstWithRole(rosterForOutbox(outboxDir, projectRoot), 'budget_approver');
  } catch (_) { return null; }
}

function macOf(payload) {
  return sha256(BUDGET_SALT + '|' + JSON.stringify(payload));
}

function createEmptyBudget(approvedTotal, now, opts) {
  const o = opts || {};
  const total = (typeof approvedTotal === 'number' && Number.isFinite(approvedTotal)) ? approvedTotal : DEFAULT_CFG.approvedTotal;
  const doc = {
    budget_id: o.budget_id || 'relay-109',
    version: 1,
    approvedTotal: total,
    totalUsed: 0,
    perAgent: {},          // 累计（统计用）
    perAgentWin: {},       // 本窗口每端（窗口结束重置）
    perDay: {},
    windowStartMs: null,
    windowCalls: 0,
    windowRounds: 0,
    lastCallEndMs: null,
    lastCallDurationMs: null,
    chainCount: 0,
    totalBudgetConsumed: 0,
    lastFingerprint: null,
    lastStopReason: '',
    repeatReasonCount: 0,
    reworkCount: 0,
    approvedPerAgent: {},
    specialPerAgent: {},
    specialApprovals: []
  };
  if (o.autoGranted) {
    const agents = (Array.isArray(o.agents) && o.agents.length ? o.agents : defaultCliAgents(o.outboxDir, o.projectRoot)).slice();
    const approved = Object.assign({}, o.approvedPerAgent || {});
    for (const a of agents) {
      if (typeof approved[a] !== 'number' || !Number.isFinite(approved[a])) approved[a] = AUTO_GRANT_PER_AGENT;
    }
    doc.autoGranted = true;
    doc.grantPolicy = o.grantPolicy || AUTO_GRANT_POLICY;
    doc.grantedAgents = agents;
    doc.approvedPerAgent = approved;
  }
  return doc;
}

// 第115条：仅当真实任务目录无 budget.json 时，原子独占创建新任务自动账本；已存在绝不覆盖。
function initAutoBudget(outboxDir, opts) {
  const o = opts || {};
  const f = path.join(outboxDir, 'budget.json');
  if (fs.existsSync(f)) return { ok: true, created: false, file: f };
  ensureDir(outboxDir);
  const agents = (Array.isArray(o.agents) && o.agents.length ? o.agents : defaultCliAgents(outboxDir, o.projectRoot)).slice();
  const per = (Number.isInteger(o.perAgent) && o.perAgent > 0) ? o.perAgent : AUTO_GRANT_PER_AGENT;
  const approvedPerAgent = {};
  for (const a of agents) approvedPerAgent[a] = per;
  const budget = createEmptyBudget(per * agents.length, new Date(), {
    budget_id: o.budget_id || 'relay-auto',
    autoGranted: true,
    grantPolicy: AUTO_GRANT_POLICY,
    agents,
    approvedPerAgent
  });
  const header = { ...budget };
  delete header.mac;
  const doc = { ...header, mac: macOf(header) };
  let fd = null;
  try {
    fd = fs.openSync(f, 'wx');
    fs.writeFileSync(fd, JSON.stringify(doc, null, 2), 'utf8');
    try { fs.closeSync(fd); } catch (_) {}
    fd = null;
    return { ok: true, created: true, file: f, budget: doc };
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    if (e && e.code === 'EEXIST') return { ok: true, created: false, file: f };
    return { ok: false, created: false, error: e && e.message ? e.message : String(e), file: f };
  }
}

function normalizeBudget(b, now) {
  const base = createEmptyBudget(b && b.approvedTotal, now);
  const out = Object.assign({}, base, b || {});
  // 确保嵌套对象与数值字段存在
  out.perAgent = Object.assign({}, out.perAgent || {});
  out.perAgentWin = Object.assign({}, out.perAgentWin || {});
  out.perDay = Object.assign({}, out.perDay || {});
  out.approvedPerAgent = Object.assign({}, out.approvedPerAgent || {});
  out.specialPerAgent = Object.assign({}, out.specialPerAgent || {});
  out.specialApprovals = Array.isArray(out.specialApprovals) ? out.specialApprovals.slice() : [];
  if (Array.isArray(out.grantedAgents)) out.grantedAgents = out.grantedAgents.slice();
  for (const k of ['windowCalls', 'windowRounds', 'totalUsed', 'chainCount', 'repeatReasonCount', 'reworkCount']) {
    if (typeof out[k] !== 'number' || !Number.isFinite(out[k])) out[k] = 0;
  }
  if (out.approvedTotal === undefined || out.approvedTotal === null || !Number.isFinite(out.approvedTotal)) out.approvedTotal = 0;
  return out;
}

function saveBudget(outboxDir, budget) {
  const header = { ...budget };
  delete header.mac;
  const doc = { ...header, mac: macOf(header) };
  writeAtomic(path.join(outboxDir, 'budget.json'), JSON.stringify(doc, null, 2));
  return doc;
}

function loadBudget(outboxDir, opts) {
  const f = path.join(outboxDir, 'budget.json');
  if (!fs.existsSync(f)) {
    const total = (opts && typeof opts.approvedTotal === 'number' && Number.isFinite(opts.approvedTotal)) ? opts.approvedTotal : DEFAULT_CFG.approvedTotal;
    return saveBudget(outboxDir, createEmptyBudget(total));
  }
  let doc;
  try { doc = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new Error('budget.json 损坏，fail-closed: ' + e.message); }
  const mac = doc.mac;
  const rest = { ...doc };
  delete rest.mac;
  if (macOf(rest) !== mac) throw new Error('budget.json 完整性校验失败（疑似被 AI/第三方改写），fail-closed');
  return normalizeBudget(rest);
}

// 窗口：一个任务链从发现待接行到停止/等用户/无进展为一窗口；墙钟 15 分钟（不含等用户）。
// 窗口结束重置：3 轮 / 9 次 / 每端 6 / 墙钟；跨窗口保留：总预算、每日 12、传递 6、冷却 60、安全阀。
function ensureWindow(budget, now, cfg) {
  const c = Object.assign({}, DEFAULT_CFG, cfg || {});
  const t = now instanceof Date ? now.getTime() : Date.now();
  const stale = budget.windowStartMs === null || budget.windowStartMs === undefined || !Number.isFinite(budget.windowStartMs) ||
    (t - budget.windowStartMs > c.wallClockMs);
  if (stale) {
    budget.windowStartMs = t;
    budget.windowCalls = 0;
    budget.windowRounds = 0;
    budget.perAgentWin = {};
  }
  return budget;
}

function autoQuotaOf(b) {
  const special = b.specialPerAgent || {};
  const approvedPer = b.approvedPerAgent || {};
  const agents = Array.from(new Set([]
    .concat(Array.isArray(b.grantedAgents) ? b.grantedAgents : defaultCliAgents())
    .concat(Object.keys(approvedPer))
    .concat(Object.keys(special))));
  let sum = 0;
  for (const a of agents) {
    const base = AUTO_GRANT_PER_AGENT + (Number(special[a]) || 0);
    const approved = Number(approvedPer[a]) || 0;
    sum += Math.max(base, approved);
  }
  return sum;
}

function canCall(budget, cfg, agent, now) {
  const c = Object.assign({}, DEFAULT_CFG, cfg || {});
  const t = now instanceof Date ? now : new Date();
  // 不直接改调用方对象：在副本上做窗口重置计算
  const b = normalizeBudget(JSON.parse(JSON.stringify(budget || {})), t);
  ensureWindow(b, t, c);
  const day = nowIso(t).slice(0, 10);
  const dayUsed = b.perDay[day] || 0;
  const agentWin = b.perAgentWin[agent] || 0;
  const wallUsed = t.getTime() - b.windowStartMs;
  // 第123条：次数/额度/wallClock 全不再阻断派发；仅保留 60 秒冷却和统计信息。
  const cooldownBlocked = !!(b.lastCallEndMs && (t.getTime() - b.lastCallEndMs < c.cooldownMs));
  const blockedBy = cooldownBlocked ? ['cooldown60s'] : [];
  const counts = {
    approvedTotal: { used: b.totalUsed || 0, approved: b.approvedTotal || 0 },
    perRunMax: { used: b.windowCalls || 0, limit: c.perRunMax },
    perAgentMax: { used: agentWin, limit: c.perAgentMax },
    perAgentTaskMax: { used: b.perAgent[agent] || 0, limit: c.perAgentTaskMax },
    perDayMax: { used: dayUsed, limit: c.perDayMax },
    chainMax: { used: b.chainCount || 0, limit: c.chainMax },
    roundMax: { used: b.windowRounds || 0, limit: c.roundMax },
    wallClockMs: { used: wallUsed, limit: c.wallClockMs, blocking: false }
  };
  return {
    allowed: !cooldownBlocked,
    dispatch_blocked: cooldownBlocked,
    count_gate_disabled: true,
    wallClock_blocking: false,
    effectiveLimit: null,
    effectiveLimits: counts,
    quota: null,
    minLeft: null,
    leftBy: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, (v.limit !== undefined ? v.limit - v.used : null)])),
    counts,
    blockedBy,
    cooldownBlocked
  };
}

function _nonEmptyStr(v) {
  return typeof v === 'string' && v.trim().length > 0;
}
function _validAnchor(a) {
  if (!a) return false;
  if (typeof a === 'string') return a.trim().length > 0 && /10/.test(a) && /(字|锚点|首|末)/.test(a);
  if (typeof a === 'object') {
    const first = a.first10 || a.first || a.head10;
    const last = a.last10 || a.last || a.tail10;
    const count = a.wordCount !== undefined ? a.wordCount : (a.chars !== undefined ? a.chars : (a.count !== undefined ? a.count : a.total));
    return _nonEmptyStr(first) && _nonEmptyStr(last) && typeof count === 'number' && Number.isFinite(count) && count >= 0;
  }
  return false;
}

// 第115条：特殊申请审批（仅固定汇总方 dsh；用户明确授权例外须留痕）。任何校验失败均不改内存/磁盘。
function applySpecialApproval(outboxDir, budget, approval, auditObj) {
  const a = approval || {};
  if (!budget || typeof budget !== 'object') return { ok: false, error: 'budget_missing' };
  if (budget.autoGranted !== true) return { ok: false, error: 'not_auto_granted' };
  const agent = a.agent;
  const allowedAgents = defaultCliAgents(outboxDir);
  const approver = budgetApproverFor(outboxDir);
  if (!approver || !allowedAgents.includes(agent)) return { ok: false, error: 'invalid_agent' };
  const extra = a.extra;
  if (!Number.isInteger(extra) || extra <= 0) return { ok: false, error: 'invalid_extra' };
  const quote = a.quote || a.user_quote || a.original_quote;
  if (!_nonEmptyStr(quote)) return { ok: false, error: 'quote_required' };
  const anchor = a.anchor || a.quote_anchor;
  if (!_validAnchor(anchor)) return { ok: false, error: 'anchor_required' };
  const time = a.time || a.ts;
  if (!_nonEmptyStr(time)) return { ok: false, error: 'time_required' };
  const sourceWindow = a.source_window || a.source;
  if (!_nonEmptyStr(sourceWindow)) return { ok: false, error: 'source_window_required' };
  if (!_nonEmptyStr(a.reason)) return { ok: false, error: 'reason_required' };
  const by = a.by;
  if (!_nonEmptyStr(by)) return { ok: false, error: 'by_required' };
  const overrideAllowed = by === approver || (a.user_override === true && _nonEmptyStr(a.override_note || a.override_reason));
  if (!overrideAllowed) return { ok: false, error: 'unauthorized_approver' };

  const before = {
    approvedTotal: Number(budget.approvedTotal) || 0,
    approvedPerAgent: Object.assign({}, budget.approvedPerAgent || {}),
    specialPerAgent: Object.assign({}, budget.specialPerAgent || {})
  };
  const next = JSON.parse(JSON.stringify(budget));
  next.approvedPerAgent = Object.assign({}, next.approvedPerAgent || {});
  next.specialPerAgent = Object.assign({}, next.specialPerAgent || {});
  next.specialApprovals = Array.isArray(next.specialApprovals) ? next.specialApprovals.slice() : [];
  next.specialPerAgent[agent] = (Number(next.specialPerAgent[agent]) || 0) + extra;
  next.approvedTotal = (Number(next.approvedTotal) || 0) + extra;
  next.approvedPerAgent[agent] = AUTO_GRANT_PER_AGENT + next.specialPerAgent[agent];
  const record = {
    id: sha256([budget.budget_id || '', agent, String(extra), time, by, quote].join('|')).slice(0, 16),
    time,
    agent,
    extra,
    quote,
    anchor,
    source_window: sourceWindow,
    reason: a.reason,
    by,
    user_override: by !== approver ? !!a.user_override : false,
    override_note: a.override_note || a.override_reason || null,
    before,
    after: {
      approvedTotal: next.approvedTotal,
      approvedPerAgent: Object.assign({}, next.approvedPerAgent),
      specialPerAgent: Object.assign({}, next.specialPerAgent)
    }
  };
  next.specialApprovals.push(record);
  let doc;
  try { doc = saveBudget(outboxDir, next); } catch (e) { return { ok: false, error: 'save_failed:' + e.message }; }
  for (const k of Object.keys(doc)) { if (k !== 'mac') budget[k] = doc[k]; }
  if (auditObj && typeof auditObj.log === 'function') {
    auditObj.log('budget_special_approval', Object.assign({ budget_id: doc.budget_id }, record));
  }
  return { ok: true, budget: doc, record };
}

// now 必须为「调用结束时刻」；opts: {failed, durationMs, round}
function recordConsume(budget, agent, now, opts) {
  const o = opts || {};
  const d = now || new Date();
  const c = Object.assign({}, DEFAULT_CFG);
  ensureWindow(budget, d, c);
  const day = nowIso(d).slice(0, 10);
  budget.totalUsed = (budget.totalUsed || 0) + 1;
  budget.perAgent = budget.perAgent || {};
  budget.perAgent[agent] = (budget.perAgent[agent] || 0) + 1;
  budget.perAgentWin = budget.perAgentWin || {};
  budget.perAgentWin[agent] = (budget.perAgentWin[agent] || 0) + 1;
  budget.perDay = budget.perDay || {};
  budget.perDay[day] = (budget.perDay[day] || 0) + 1;
  budget.chainCount = (budget.chainCount || 0) + 1;
  budget.windowCalls = (budget.windowCalls || 0) + 1;
  if (o.round !== false) budget.windowRounds = (budget.windowRounds || 0) + 1;
  budget.lastCallEndMs = d.getTime();
  budget.lastCallDurationMs = typeof o.durationMs === 'number' ? o.durationMs : null;
  return budget;
}

// 安全阀：连续 2 次同因且文件未变 → 停
function _fpKey(fp) {
  if (!fp) return '';
  const o = {}; Object.keys(fp).sort().forEach((k) => { o[k] = fp[k]; });
  return JSON.stringify(o);
}
function checkSafetyValve(budget, fp) {
  if (!fp) return { stop: false };
  const sameFp = _fpKey(budget.lastFingerprint) === _fpKey(fp);
  const sameReason = budget.lastStopReason === (fp.stop_reason || '');
  if (sameFp && sameReason && (budget.repeatReasonCount || 0) >= 2) {
    return { stop: true, reason: 'same_fingerprint_twice' };
  }
  return { stop: false };
}

function noteAttempt(budget, fp) {
  if (_fpKey(budget.lastFingerprint) === _fpKey(fp)) {
    budget.repeatReasonCount = (budget.repeatReasonCount || 0) + 1;
    budget.lastStopReason = fp.stop_reason || '';
  } else {
    budget.lastFingerprint = fp;
    budget.lastStopReason = fp.stop_reason || '';
    budget.repeatReasonCount = 1;
  }
  return budget;
}

function resetSafetyValve(budget) {
  budget.lastFingerprint = null;
  budget.lastStopReason = '';
  budget.repeatReasonCount = 0;
  return budget;
}

module.exports = {
  sha256, nowIso, ensureDir, writeAtomic, appendJsonl, readJsonl,
  createAudit, DEFAULT_CFG, AUTO_GRANT_PER_AGENT, AUTO_GRANT_POLICY,
  get DEFAULT_CLI_AGENTS() { return defaultCliAgents(); },
  defaultCliAgents, budgetApproverFor,
  createEmptyBudget, initAutoBudget, saveBudget, loadBudget,
  ensureWindow, canCall, autoQuotaOf, applySpecialApproval, recordConsume,
  checkSafetyValve, noteAttempt, resetSafetyValve,
  TOKEN_UNAVAILABLE, tokenValue, normalizeUsageRecord, readUsage, writeUsageMerged, syncTokenUsageView
};