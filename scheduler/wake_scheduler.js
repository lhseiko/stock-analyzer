'use strict';

/**
 * 第 97 条 · WAKE 台账轮询调度器（P0.5 只读盘点 + P1 核心；无真实 AI CLI）
 *
 * 独立宿主侧脚本：不进 Stock Analyzer 业务链，不 require lib/server/routes/public，
 * 不调用业务模型，不联网，不读写业务数据，不自动 commit/push/重启。
 *
 * CLI：
 *   node scheduler/wake_scheduler.js --report      # 只读盘点，不改 WAKE/不写 state/logs/outbox
 *   node scheduler/wake_scheduler.js --dry-run     # 只对临时副本模拟，不碰真 WAKE
 *   node scheduler/wake_scheduler.js --watchdog    # 心跳看门狗基础入口（只读 state，可写 outbox）
 *   node scheduler/wake_scheduler.js               # 正常单次运行（默认 enabledAfter=null 时不派发）
 *   node scheduler/wake_scheduler.js --help
 *
 * P2/P3 的真实 CLI 适配器必须等用户完成 P0（安装/登录/无头入口实测）后另建；
 * 本轮不含真实伪 CLI 占位，不宣称已能自动互唤。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  WakeStore,
  parseBeijing,
  formatBeijing,
  beijingDay,
  parseTextLines,
  parseOwnedClaim,
  parseRecoveryCount,
  isTerminalStatus,
  acquireSchedulerLock,
  codedError,
} = require('./wake-store');
const { createFakeAdapter, createDoubaoAdapter } = require('./cli-adapters');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const OWN_OWNER_REGEX_CACHE = new Map();

const DEFAULT_CONFIG = {
  owner: 'wake-scheduler',
  enabledAfter: null,
  p2OnlyKey: null,
  perAgentDailyLimit: 30,
  globalDailyLimit: 80,
  consecutiveFailureLimit: 5,
  maxConcurrentDispatch: 1,
  pollIntervalSec: 60,
  WAKE_DISPATCH_TIMEOUT_MIN: 10,
  WAKE_CLAIM_TTL_MIN: 30,
  schedulerLockStaleSec: 300,
  wakeLockStaleSec: 60,
  heartbeatMissedPeriods: 3,
  agents: {
    豆包: { adapter: null },
    Trae: { adapter: null },
    WorkBuddy: { adapter: null },
    dsh: { adapter: null },
  },
  adapters: {},
};

const ALLOWED_LOG_KEYS = ['phase', 'target', 'task', 'reason', 'attempt', 'exitCode', 'durationMs', 'errorType', 'lineNo', 'outcome', 'stderrSummary'];

function toNowFn(nowOpt) {
  if (typeof nowOpt === 'function') return () => {
    const v = nowOpt();
    return v instanceof Date ? new Date(v.getTime()) : new Date(v);
  };
  if (nowOpt instanceof Date) return () => new Date(nowOpt.getTime());
  if (typeof nowOpt === 'number') return () => new Date(nowOpt);
  if (typeof nowOpt === 'string') {
    const p = parseBeijing(nowOpt);
    if (p) return () => new Date(p.getTime());
    const d = new Date(nowOpt);
    if (!Number.isNaN(d.getTime())) return () => new Date(d.getTime());
  }
  return () => new Date();
}

function loadConfigObject(opts) {
  let fromFile = {};
  if (!opts.config) {
    const cfgPath = opts.configPath || path.join(__dirname, 'config.json');
    if (fs.existsSync(cfgPath)) {
      try {
        fromFile = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      } catch (_) {
        throw codedError('CONFIG_INVALID', 'scheduler/config.json 不是合法 JSON');
      }
    }
  }
  const override = opts.config ? opts.config : fromFile;
  const cfg = { ...DEFAULT_CONFIG, ...(override || {}) };
  cfg.agents = { ...DEFAULT_CONFIG.agents, ...((override && override.agents) || (fromFile && fromFile.agents) || {}) };
  cfg.adapters = { ...((override && override.adapters) || (fromFile && fromFile.adapters) || {}) };
  return cfg;
}

function validateConfig(cfg) {
  const numericPositive = ['perAgentDailyLimit', 'globalDailyLimit', 'consecutiveFailureLimit', 'pollIntervalSec', 'WAKE_DISPATCH_TIMEOUT_MIN', 'WAKE_CLAIM_TTL_MIN', 'schedulerLockStaleSec', 'wakeLockStaleSec', 'heartbeatMissedPeriods'];
  for (const k of numericPositive) {
    const n = Number(cfg[k]);
    if (!Number.isFinite(n) || n <= 0) throw codedError('CONFIG_INVALID', `配置项 ${k} 必须为正数`);
  }
  if (!Number.isInteger(Number(cfg.perAgentDailyLimit)) || !Number.isInteger(Number(cfg.globalDailyLimit)) || !Number.isInteger(Number(cfg.consecutiveFailureLimit))) {
    throw codedError('CONFIG_INVALID', '日上限/熔断阈值必须为整数');
  }
  if (Number(cfg.maxConcurrentDispatch) !== 1) throw codedError('CONFIG_INVALID', 'P1 核心仅支持 maxConcurrentDispatch=1');
  if (!cfg.owner || /[\s|]/.test(String(cfg.owner))) throw codedError('CONFIG_INVALID', 'owner 非法');
  if (cfg.enabledAfter !== null && cfg.enabledAfter !== undefined) {
    if (!parseBeijing(cfg.enabledAfter)) throw codedError('CONFIG_INVALID', 'enabledAfter 须为北京时间 YYYY-MM-DD HH:MM:SS 或 null');
  }
  if (cfg.p2OnlyKey !== null && cfg.p2OnlyKey !== undefined) {
    if (typeof cfg.p2OnlyKey !== 'string' || cfg.p2OnlyKey.length === 0 || cfg.p2OnlyKey.length > 500 || /[\r\n]/.test(cfg.p2OnlyKey)) {
      throw codedError('CONFIG_INVALID', 'p2OnlyKey 须为 null 或受控行幂等键字符串');
    }
  }
  if (!cfg.agents || typeof cfg.agents !== 'object' || Array.isArray(cfg.agents)) throw codedError('CONFIG_INVALID', 'agents 配置非法');
  for (const [name, a] of Object.entries(cfg.agents)) {
    if (!name || typeof name !== 'string' || /[|()\r\n]/.test(name)) throw codedError('CONFIG_INVALID', 'agents 名字非法');
    if (!a || typeof a !== 'object') throw codedError('CONFIG_INVALID', 'agents 条目非法');
    if (a.adapter !== null && a.adapter !== undefined && typeof a.adapter !== 'string') throw codedError('CONFIG_INVALID', 'agents.adapter 非法');
  }
  if (!cfg.adapters || typeof cfg.adapters !== 'object' || Array.isArray(cfg.adapters)) throw codedError('CONFIG_INVALID', 'adapters 配置非法');
  for (const [adapterName, entry] of Object.entries(cfg.adapters)) {
    if (!/^[A-Za-z0-9_-]+$/.test(adapterName)) throw codedError('CONFIG_INVALID', 'adapters 名称非法');
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw codedError('CONFIG_INVALID', 'adapters 条目非法');
    for (const k of Object.keys(entry)) {
      if (k !== 'kind' && k !== 'version') throw codedError('CONFIG_INVALID', `adapters 条目不接受字段 ${k}（不得放命令/路径/env/凭据）`);
    }
    if (entry.kind !== undefined && typeof entry.kind !== 'string') throw codedError('CONFIG_INVALID', 'adapters.kind 非法');
    if (entry.version !== undefined && typeof entry.version !== 'string') throw codedError('CONFIG_INVALID', 'adapters.version 非法');
  }
  return cfg;
}

function getDispatchableNames(config) {
  return Object.keys(config.agents || {}).filter((n) => config.agents[n] && config.agents[n].dispatchable !== false);
}

function normalizeP2OnlyKey(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * P2 硬编码适配器注册表：只按 config.adapters 里已登记的固定 kind 构造，
 * 不 require 任意路径、不从 config/WAKE 取命令/参数/env。
 * --report / --dry-run 不调用本函数（不实例化真实 CLI）。
 */
function buildHardcodedAdapterRegistry(config, projectRoot) {
  const registry = {};
  const adapters = (config && config.adapters) || {};
  if (adapters.doubao && adapters.doubao.kind === 'doubao-cli') {
    // S2 实测 ask_risky 可完成工作区内最小写入；默认使用 ask_risky。
    // always_allow 仅由 S2 隔离探针/受控测试显式传入，不自动下发，也不从 WAKE/config 读取。
    registry.doubao = createDoubaoAdapter({
      projectRoot,
      permissionMode: 'ask_risky',
    });
  }
  return registry;
}

function collectEligiblePendingRows(scopeRows, recovery) {
  const recoveredKeys = recovery && recovery.recoveredKeys ? recovery.recoveredKeys : new Set();
  const recoveredLines = recovery && recovery.recoveredLines ? recovery.recoveredLines : new Set();
  const byKey = new Map();
  for (const r of scopeRows) {
    if (!byKey.has(r.key)) byKey.set(r.key, []);
    byKey.get(r.key).push(r);
  }
  const eligibleRows = [];
  for (const r of scopeRows) {
    if (r.status !== '待接') continue;
    if (r.targetClass.kind !== 'name' && r.targetClass.kind !== 'role-name') continue;
    if (!r.targetClass.dispatchable) continue;
    if (recoveredKeys.has(r.key) || recoveredLines.has(r.lineNo)) continue;
    const group = byKey.get(r.key) || [];
    const others = group.filter((o) => o.lineNo !== r.lineNo);
    const blockedByOther = others.some((o) => {
      if (o.status === '待接') return o.lineNo < r.lineNo; // 同键多条待接：只考虑最早一行
      return !isTerminalStatus(o.status); // 同键已有派发中/待用户/未知非终态：幂等跳过
    });
    if (blockedByOther) continue;
    eligibleRows.push(r);
  }
  return eligibleRows;
}

function resolveBasePaths(opts) {
  const projectRoot = path.resolve(opts.projectRoot || PROJECT_ROOT);
  const runtimeDir = path.resolve(opts.runtimeDir || __dirname);
  return {
    projectRoot,
    wakePath: path.resolve(opts.wakePath || path.join(projectRoot, 'dialogue', 'WAKE.md')),
    stopPath: path.resolve(opts.stopPath || path.join(projectRoot, 'dialogue', 'WAKE.STOP')),
    runtimeDir,
    statePath: path.resolve(opts.statePath || path.join(runtimeDir, 'state.json')),
    logsDir: path.resolve(opts.logsDir || path.join(runtimeDir, 'logs')),
    outboxDir: path.resolve(opts.outboxDir || path.join(runtimeDir, 'outbox')),
    schedulerLockPath: path.resolve(opts.schedulerLockPath || path.join(runtimeDir, 'scheduler.lock')),
  };
}

function sha1Short(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 8);
}

function writeOutbox(outboxDir, fileName, content) {
  if (!/^[A-Za-z0-9._-]+$/.test(fileName)) throw codedError('BAD_OUTBOX_NAME', 'outbox 文件名非法');
  fs.mkdirSync(outboxDir, { recursive: true });
  const p = path.join(outboxDir, fileName);
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

function noticeHeader(type, ctx, extra = {}) {
  const lines = [
    '# 调度器需要你处理（只提示、不代答、不改其它 WAKE 行）',
    '',
    `- 时间（北京时间）：${formatBeijing(ctx.nowFn())}`,
    `- 类型：${type}`,
  ];
  if (extra.target) lines.push(`- 目标：${extra.target}`);
  if (extra.task) lines.push(`- 任务：${extra.task}`);
  if (extra.reason) lines.push(`- 事由：${extra.reason}`);
  if (extra.lineNo) lines.push(`- WAKE 行号：${extra.lineNo}`);
  if (extra.attempt !== undefined && extra.attempt !== null) lines.push(`- 当日已尝试：${extra.attempt}`);
  if (extra.detail) lines.push(`- 说明：${extra.detail}`);
  if (extra.action) lines.push(`- 建议动作：${extra.action}`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function notifyStop(ctx) {
  return writeOutbox(ctx.paths.outboxDir, 'needs-user-stop.md', noticeHeader('STOP 文件存在，调度器全停（未派发、未改 WAKE）', ctx, {
    detail: '检测到 dialogue/WAKE.STOP；调度器不自动删除该文件。',
    action: '确认要恢复时由用户手动删除 WAKE.STOP，再观察下一轮；本轮零派发。',
  }));
}

function notifyCircuit(ctx, target, task, reason, lineNo, attempt) {
  return writeOutbox(ctx.paths.outboxDir, `needs-user-circuit-${sha1Short(target)}.md`, noticeHeader('连续失败熔断，需人工复位', ctx, {
    target, task, reason, lineNo, attempt,
    detail: `该目标连续失败达到 ${ctx.config.consecutiveFailureLimit} 次，已打开 circuit；后续行保持待接、不再调用，需人工复位 state.json 后才解除。`,
    action: '停掉计划任务/确认进程后，编辑 scheduler/state.json 把该目标 circuitOpen 置 false、consecutiveFailures 置 0，再到用户确认后重启计划任务。',
  }));
}

function notifyQuota(ctx, target, task, reason, lineNo, attempt, detail) {
  const slug = `needs-user-quota-${sha1Short(`${target}|${detail}`)}.md`;
  return writeOutbox(ctx.paths.outboxDir, slug, noticeHeader('配额/日上限命中，本轮未派发', ctx, {
    target, task, reason, lineNo, attempt,
    detail,
    action: '等待北京时间次日重置，或由用户明确调高 scheduler/config.json 配额后下一轮再试；行保持待接。',
  }));
}

function notifyFailure(ctx, target, task, reason, lineNo, attempt, errorType, exitCode) {
  const slug = `needs-user-failure-${sha1Short(`${target}|${task}|${reason}`)}.md`;
  return writeOutbox(ctx.paths.outboxDir, slug, noticeHeader('适配器调用失败（该行已标失败终态，未自动重派）', ctx, {
    target, task, reason, lineNo, attempt,
    detail: `错误类型=${errorType}${exitCode !== undefined && exitCode !== null ? `，exitCode=${exitCode}` : ''}；不记录原话/凭据/stdout 原文。`,
    action: '查看对应条目进度与日志元数据；要重试须由用户明确决定并新写 WAKE 行（调度器不改回待接）。',
  }));
}

function notifyRecoveryLimit(ctx, target, task, reason, lineNo, count) {
  const slug = `needs-user-recovery-${sha1Short(`${target}|${task}|${reason}`)}.md`;
  return writeOutbox(ctx.paths.outboxDir, slug, noticeHeader('同键派发超时回收≥2次，已转待用户 + ASK', ctx, {
    target, task, reason, lineNo,
    detail: `该行已累计回收 ${count} 次（>=2），按协议转待用户，等待用户/授权方确认下一步。`,
    action: '请用户或授权方核对任务是否仍在执行、是否重派或改派；调度器不会自动再派。',
  }));
}

function notifyMissingCli(ctx, row, target, why) {
  const slug = `needs-user-missing-cli-${sha1Short(target)}.md`;
  const p1 = writeOutbox(ctx.paths.outboxDir, slug, noticeHeader('无可用 CLI/适配器，已走 E9 降级（行保持待接）', ctx, {
    target,
    task: row.task,
    reason: row.reason,
    lineNo: row.lineNo,
    detail: `原因=${why}；未写派发中、未计尝试、未标已接、未调用任何未知 CLI。接力卡见同目录 relay-card-${sha1Short(row.key)}.md。`,
    action: '由用户复制 outbox 中的接力卡手动递话；真实 CLI 需用户完成 P0 安装/登录/实测后另建适配器。',
  }));
  const card = buildRelayCard(ctx, row, why);
  writeOutbox(ctx.paths.outboxDir, `relay-card-${sha1Short(row.key)}.md`, card);
  return p1;
}

function notifyInvalidTargets(ctx, invalidRows) {
  const lines = [
    '# WAKE 非法/集合/未知目标待接行（调度器跳过，不改行）',
    '',
    `- 时间（北京时间）：${formatBeijing(ctx.nowFn())}`,
    `- 数量：${invalidRows.length}`,
    '',
    '| 行号 | 目标（原样） | 原因 | 状态 |',
    '|---|---|---|---|',
  ];
  for (const r of invalidRows.slice(0, 60)) {
    lines.push(`| ${r.lineNo} | ${String(r.targetRaw).replace(/\|/g, '\\|')} | ${r.targetClass.why || 'invalid'} | ${r.status} |`);
  }
  if (invalidRows.length > 60) lines.push(`| … | 其余 ${invalidRows.length - 60} 行略 | … | … |`);
  lines.push('', '建议：由用户/授权维护者按协议人工核对后另写合法行或处理；调度器不拆集合、不猜名字、不改历史行。', '');
  return writeOutbox(ctx.paths.outboxDir, 'needs-user-invalid-targets.md', lines.join('\n'));
}

function notifyLockOrWrite(ctx, type, detail) {
  const slug = `needs-user-${type}.md`;
  return writeOutbox(ctx.paths.outboxDir, slug, noticeHeader(type, ctx, {
    detail,
    action: '检查是否有其它调度实例、WAKE.lock/文件权限或磁盘状态；旧 WAKE 已在写入失败时保留，下一轮可重试。',
  }));
}

function buildRelayCard(ctx, row, why) {
  const tc = row.targetClass;
  const targetName = tc && tc.name ? tc.name : row.targetRaw;
  const role = tc && tc.kind === 'role-name' && tc.role ? tc.role : '被点名方';
  const noteText = row.note && String(row.note).trim() ? row.note : '（本行备注为空：请回读对应 00-原话.md 原文，不代写、不伪造）';
  const card = [
    `—— 把下面整段复制发给【${targetName}】——`,
    '',
    `用 ai-consensus 技能，项目 ${ctx.paths.projectRoot}，接${row.task}${row.reason}。`,
    `先读项目 dialogue/ 下与「${row.task}」对应的条目目录（STATUS.md、09-接力包.md；需要时读 00-原话.md、13-任务卡.md）。`,
    `你现在的角色是${role}；WAKE 目标：${row.targetRaw}；当前状态：${row.status}（调度器 E9 未自动唤醒，行保持待接）。`,
    `依据 STATUS：${row.basis}。原行备注（含原话/锚点如有，逐字来自该 WAKE 行）：${noteText}`,
    `做完：由你本人按 ai-consensus 协议处理并在 WAKE 写回终态，不改非本行。`,
    `（本卡由 scheduler E9 非 CLI 降级生成；原因：${why}；未调用任何 AI CLI。）`,
  ];
  return `${card.join('\n')}\n`;
}

function sanitizeStderr(text) {
  if (!text) return '';
  let s = String(text);
  s = s.replace(/(?:[A-Za-z]:\\|\/)[^\s"']+/g, '<path>');
  s = s.replace(/(token|password|passwd|secret|api[_-]?key|authorization|bearer)\s*[:=]\s*[^\s,;]+/gi, '$1=<redacted>');
  s = s.replace(/sk-[A-Za-z0-9_-]{6,}/g, '<redacted>');
  s = s.replace(/[\r\n\t]+/g, ' ').trim();
  return s.slice(0, 120);
}

function createLogger(ctx, enabled) {
  function log(entry) {
    if (!enabled) return;
    try {
      const safe = {};
      for (const k of ALLOWED_LOG_KEYS) {
        if (entry && entry[k] !== undefined && entry[k] !== null) safe[k] = entry[k];
      }
      if (entry && entry.stderrSummary) safe.stderrSummary = sanitizeStderr(entry.stderrSummary);
      const record = { time: formatBeijing(ctx.nowFn()), ...safe };
      fs.mkdirSync(ctx.paths.logsDir, { recursive: true });
      fs.appendFileSync(path.join(ctx.paths.logsDir, `${beijingDay(ctx.nowFn())}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8');
    } catch (_) {
      // 日志失败不影响主流程；不向 stdout 打印敏感内容
    }
  }
  return { log };
}

function defaultState(now) {
  return {
    version: 1,
    day: beijingDay(now),
    global: { attempts: 0, successes: 0, failures: 0 },
    agents: {},
    recoveries: {},
    lastRunAt: null,
    lastClaimAt: null,
    lastHeartbeatAt: null,
    lastResult: null,
  };
}

function ensureAgentState(state, name) {
  if (!state.agents[name] || typeof state.agents[name] !== 'object') {
    state.agents[name] = { attempts: 0, successes: 0, failures: 0, consecutiveFailures: 0, circuitOpen: false, circuitSince: null };
  }
  const a = state.agents[name];
  for (const k of ['attempts', 'successes', 'failures', 'consecutiveFailures']) {
    if (!Number.isFinite(Number(a[k]))) a[k] = 0;
  }
  if (typeof a.circuitOpen !== 'boolean') a.circuitOpen = false;
  return a;
}

function ensureStateShape(state) {
  if (!state || typeof state !== 'object') return defaultState(new Date());
  if (!state.global || typeof state.global !== 'object') state.global = { attempts: 0, successes: 0, failures: 0 };
  for (const k of ['attempts', 'successes', 'failures']) {
    if (!Number.isFinite(Number(state.global[k]))) state.global[k] = 0;
  }
  if (!state.agents || typeof state.agents !== 'object') state.agents = {};
  if (!state.recoveries || typeof state.recoveries !== 'object') state.recoveries = {};
  if (state.version === undefined) state.version = 1;
  return state;
}

function normalizeStateDay(state, nowDate) {
  ensureStateShape(state);
  const day = beijingDay(nowDate);
  if (state.day !== day) {
    state.day = day;
    state.global = { attempts: 0, successes: 0, failures: 0 };
    for (const [name, a] of Object.entries(state.agents)) {
      state.agents[name] = {
        ...a,
        attempts: 0,
        successes: 0,
        failures: 0,
        consecutiveFailures: 0,
      };
    }
  }
  return state;
}

function loadState(statePath) {
  if (!fs.existsSync(statePath)) return defaultState(new Date());
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (_) {
    throw codedError('STATE_CORRUPT', 'scheduler/state.json 无法解析');
  }
  return ensureStateShape(parsed);
}

function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, statePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw codedError('STATE_WRITE_FAILED', `state.json 写入失败: ${e && e.code ? e.code : 'UNKNOWN'}`);
  }
}

function buildContext(opts) {
  const config = validateConfig(loadConfigObject(opts || {}));
  const paths = resolveBasePaths(opts || {});
  const nowFn = toNowFn(opts && opts.now);
  const sleep = opts && opts.sleep ? opts.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const store = (opts && opts.wakeStore) || new WakeStore({
    wakePath: paths.wakePath,
    lockStaleSec: config.wakeLockStaleSec,
    now: nowFn,
    sleep,
    hooks: opts && opts.wakeHooks ? opts.wakeHooks : {},
  });
  const dryRun = !!(opts && opts.dryRun);
  const reportOnly = !!(opts && opts.reportOnly);
  const ctx = {
    opts: opts || {},
    config,
    paths,
    nowFn,
    sleep,
    store,
    dryRun,
    reportOnly,
    agentNames: getDispatchableNames(config),
    adapterRegistry: (opts && opts.adapterRegistry && typeof opts.adapterRegistry === 'object')
      ? opts.adapterRegistry
      : ((reportOnly || dryRun) ? {} : buildHardcodedAdapterRegistry(config, paths.projectRoot)),
    logEnabled: opts && opts.logEnabled !== undefined ? !!opts.logEnabled : !reportOnly && !dryRun,
    writeState: opts && opts.writeState !== undefined ? !!opts.writeState : !reportOnly && !dryRun,
  };
  ctx.logger = createLogger(ctx, ctx.logEnabled);
  return ctx;
}

function buildReport(opts) {
  const ctx = buildContext({ ...(opts || {}), reportOnly: true });
  const store = ctx.store;
  const snap = store.read();
  const lines = parseTextLines(snap.text, ctx.agentNames);
  const nowDate = ctx.nowFn();
  const statuses = {};
  const targetDist = {};
  const pendingByTarget = {};
  const pendingByReason = {};
  const non7 = [];
  const invalidTargets = [];
  let totalLines = 0;
  let nonEmpty = 0;
  let seven = 0;
  let oldSix = 0;
  let exactPending = 0;
  let over24h = 0;
  let under24h = 0;
  let unknownTime = 0;
  let userPending = 0;
  let pendingValidTargets = 0;

  for (const l of lines) {
    totalLines += 1;
    if (l.blank) continue;
    nonEmpty += 1;
    if (!l.valid7) {
      non7.push({ lineNo: l.lineNo, cols: l.colCount });
      if (l.colCount === 6) oldSix += 1;
      continue;
    }
    seven += 1;
    statuses[l.status] = (statuses[l.status] || 0) + 1;
    targetDist[l.targetRaw] = (targetDist[l.targetRaw] || 0) + 1;
    if (l.status === '待接') {
      exactPending += 1;
      pendingByTarget[l.targetRaw] = (pendingByTarget[l.targetRaw] || 0) + 1;
      pendingByReason[l.reasonRaw] = (pendingByReason[l.reasonRaw] || 0) + 1;
      if (!l.time) unknownTime += 1;
      else if (nowDate.getTime() - l.time.getTime() > 24 * 3600 * 1000) over24h += 1;
      else under24h += 1;
      if (l.targetClass.kind === 'user') userPending += 1;
      else if (l.targetClass.kind === 'invalid') {
        invalidTargets.push({ lineNo: l.lineNo, target: l.targetRaw, why: l.targetClass.why, status: l.status });
      } else pendingValidTargets += 1;
    }
  }

  const adapterTable = {};
  for (const name of ctx.agentNames) {
    const a = ctx.config.agents[name];
    adapterTable[name] = a && a.adapter ? a.adapter : null;
  }
  const enabledAfterText = ctx.config.enabledAfter === null || ctx.config.enabledAfter === undefined
    ? 'null（未启用，不派发）'
    : ctx.config.enabledAfter;
  const p2OnlyKey = normalizeP2OnlyKey(ctx.config.p2OnlyKey);
  const enabledAt = ctx.config.enabledAfter != null ? parseBeijing(ctx.config.enabledAfter) : null;
  let p2Precheck = { active: Boolean(p2OnlyKey), ready: false, key: p2OnlyKey, enabledAfter: ctx.config.enabledAfter || null };
  if (p2OnlyKey) {
    const scoped = enabledAt
      ? lines.filter((l) => l.valid7 && l.time && l.time.getTime() >= enabledAt.getTime() && l.key === p2OnlyKey)
      : [];
    const scopedPending = scoped.filter((l) => l.status === '待接');
    const eligible = collectEligiblePendingRows(scoped, null);
    const ready = Boolean(enabledAt && scopedPending.length === 1 && eligible.length === 1 && eligible[0].lineNo === scopedPending[0].lineNo);
    p2Precheck = {
      active: true,
      ready,
      key: p2OnlyKey,
      enabledAfter: ctx.config.enabledAfter || null,
      pendingInScope: scopedPending.length,
      eligibleCount: eligible.length,
      eligibleLineNos: eligible.map((r) => r.lineNo),
      eligible: eligible.map((r) => ({ lineNo: r.lineNo, task: r.task, reason: r.reason, target: r.targetRaw })),
    };
  }

  return {
    generatedAt: formatBeijing(nowDate),
    wakeFile: 'dialogue/WAKE.md',
    sha256: snap.sha256,
    bytes: snap.bytes,
    totals: { totalLines, nonEmpty, sevenCol: seven, non7Col: non7.length, oldSixCol: oldSix },
    non7,
    statuses,
    targetDistribution: Object.entries(targetDist).sort((a, b) => b[1] - a[1]).map(([target, count]) => ({ target, count })),
    pending: {
      exactPending,
      over24h,
      under24h,
      unknownTime,
      userPending,
      pendingValidTargets,
      byTarget: pendingByTarget,
      byReason: pendingByReason,
    },
    invalidTargets: { count: invalidTargets.length, items: invalidTargets },
    p2Precheck,
    config: {
      owner: ctx.config.owner,
      enabledAfter: ctx.config.enabledAfter,
      enabledAfterText,
      p2OnlyKey: p2OnlyKey,
      perAgentDailyLimit: Number(ctx.config.perAgentDailyLimit),
      globalDailyLimit: Number(ctx.config.globalDailyLimit),
      consecutiveFailureLimit: Number(ctx.config.consecutiveFailureLimit),
      maxConcurrentDispatch: Number(ctx.config.maxConcurrentDispatch),
      pollIntervalSec: Number(ctx.config.pollIntervalSec),
      WAKE_DISPATCH_TIMEOUT_MIN: Number(ctx.config.WAKE_DISPATCH_TIMEOUT_MIN),
      WAKE_CLAIM_TTL_MIN: Number(ctx.config.WAKE_CLAIM_TTL_MIN),
      schedulerLockStaleSec: Number(ctx.config.schedulerLockStaleSec),
      wakeLockStaleSec: Number(ctx.config.wakeLockStaleSec),
      heartbeatMissedPeriods: Number(ctx.config.heartbeatMissedPeriods),
      dispatchableAgents: ctx.agentNames,
      adapters: adapterTable,
    },
    readOnly: true,
  };
}

function formatReport(r) {
  const out = [];
  out.push('=== WAKE 调度器只读报告（P0.5，--report）===');
  out.push(`生成时间（北京时间）：${r.generatedAt}`);
  out.push(`台账：${r.wakeFile} | SHA256=${r.sha256} | ${r.bytes} 字节`);
  out.push(`行统计：总行 ${r.totals.totalLines} / 非空 ${r.totals.nonEmpty} / 7列 ${r.totals.sevenCol} / 非7列 ${r.totals.non7Col}（其中6列 ${r.totals.oldSixCol}）`);
  out.push('');
  out.push('非7列行号（行号/列数）：' + (r.non7.length ? r.non7.map((x) => `${x.lineNo}/${x.cols}`).join('、') : '无'));
  out.push('');
  const statusEntries = Object.entries(r.statuses).sort((a, b) => b[1] - a[1]);
  out.push(`状态分布（共 ${statusEntries.length} 种，前 15）：` + (statusEntries.length ? statusEntries.slice(0, 15).map(([s, c]) => `${s}=${c}`).join('；') : '无'));
  out.push('');
  out.push(`待接统计：精确待接 ${r.pending.exactPending}；>24h ${r.pending.over24h}；<24h ${r.pending.under24h}；时间不可解析 ${r.pending.unknownTime}`);
  out.push(`待接中：目标=用户 ${r.pending.userPending}（只提示不派）；合法可派目标 ${r.pending.pendingValidTargets}；非法/集合/未知目标 ${r.invalidTargets.count}`);
  out.push('待接目标 Top：' + (Object.entries(r.pending.byTarget).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([t, c]) => `${t}=${c}`).join('；') || '无'));
  out.push('待接事由：' + (Object.entries(r.pending.byReason).sort((a, b) => b[1] - a[1]).map(([t, c]) => `${t}=${c}`).join('；') || '无'));
  out.push('');
  out.push('非法目标（待接，前 20 条）：' + (r.invalidTargets.items.length
    ? r.invalidTargets.items.slice(0, 20).map((x) => `L${x.lineNo} ${x.target}（${x.why}）`).join('；')
    : '无'));
  out.push('');
  const c = r.config;
  out.push(`启用水位 enabledAfter：${c.enabledAfterText}`);
  out.push(`P2 一次性行级白名单 p2OnlyKey：${c.p2OnlyKey || 'null（未启用）'}`);
  if (r.p2Precheck && r.p2Precheck.active) {
    const pc = r.p2Precheck;
    out.push(`P2 预检（enabledAfter + p2OnlyKey）：${pc.ready ? '就绪（合法可派集合恰为受控行 1 条）' : '未就绪（不得启动 S3）'}；水位内同键待接=${pc.pendingInScope}；合法可派=${pc.eligibleCount}${pc.eligibleCount ? `（行号 ${pc.eligibleLineNos.join(',')}）` : ''}`);
  } else {
    out.push('P2 预检：未启用 p2OnlyKey（不进入 S3 单行受控模式）');
  }
  out.push(`配额/时限：每家 ${c.perAgentDailyLimit}/日，全局 ${c.globalDailyLimit}/日，连续失败熔断 ${c.consecutiveFailureLimit}，并发 ${c.maxConcurrentDispatch}，轮询 ${c.pollIntervalSec}s，派发握手 ${c.WAKE_DISPATCH_TIMEOUT_MIN}min，认领租约 ${c.WAKE_CLAIM_TTL_MIN}min，心跳漏 ${c.heartbeatMissedPeriods} 轮看门狗`);
  out.push('可派发成员与适配器：' + Object.entries(c.adapters).map(([n, a]) => `${n}=${a || '无适配器(E9降级)'}`).join('；'));
  out.push('');
  out.push('说明：以上为只读报告；未修改 WAKE、未写 state/logs/outbox、未调用任何 CLI。');
  return out.join('\n');
}

async function recoverStaleClaims(ctx, state, nowDate) {
  const snapshot = ctx.store.readParsed(ctx.agentNames);
  const p2Key = normalizeP2OnlyKey(ctx.config.p2OnlyKey);
  const rows = snapshot.lines.filter((l) => l.valid7 && l.status.startsWith('派发中') && (!p2Key || l.key === p2Key));
  const ttlMs = Number(ctx.config.WAKE_CLAIM_TTL_MIN) * 60 * 1000;
  const recoveredKeys = new Set();
  const recoveredLines = new Set();
  let count = 0;
  let circuitNotices = 0;
  for (const row of rows) {
    const owned = parseOwnedClaim(row.status, ctx.config.owner);
    if (!owned) continue; // 其他 owner 的派发中不碰
    const ageMs = nowDate.getTime() - owned.time.getTime();
    if (ageMs <= ttlMs) continue;
    const prevStateCount = Number(state.recoveries[row.key]) || 0;
    const prevNoteCount = parseRecoveryCount(row.note);
    const n = Math.max(prevStateCount, prevNoteCount) + 1;
    const newStatus = n >= 2 ? '待用户' : '待接';
    const appendNote = n >= 2
      ? `派发超时回收（第${n}次）；同键回收≥2→待用户+ASK`
      : `派发超时回收（第${n}次）`;
    try {
      await ctx.store.recoverClaim({
        lineNo: row.lineNo,
        expectRaw: row.raw,
        owner: ctx.config.owner,
        newStatus,
        appendNote,
      });
      state.recoveries[row.key] = n;
      recoveredKeys.add(row.key);
      recoveredLines.add(row.lineNo);
      count += 1;
      ctx.logger.log({ phase: 'recover', target: row.targetRaw, task: row.task, reason: row.reason, lineNo: row.lineNo, outcome: newStatus, errorType: n >= 2 ? 'RECOVERY_LIMIT' : 'RECOVERY' });
      if (n >= 2) {
        notifyRecoveryLimit(ctx, row.targetRaw, row.task, row.reason, row.lineNo, n);
        circuitNotices += 1;
      }
    } catch (e) {
      const code = (e && e.code) || 'RECOVER_ERROR';
      const conflict = code === 'LINE_CHANGED' || code === 'STATUS_CHANGED';
      ctx.logger.log({ phase: 'recover', target: row.targetRaw, task: row.task, reason: row.reason, lineNo: row.lineNo, outcome: conflict ? 'skip_conflict' : 'write_failed', errorType: code });
      if (!conflict) {
        try { notifyLockOrWrite(ctx, 'write-failure', `回收超时派发行写回失败：${code}（旧 WAKE 已保留，待下轮重试）`); } catch (_) { /* ignore */ }
      }
    }
  }
  return { count, recoveredKeys, recoveredLines, limitNotices: circuitNotices };
}

function buildPrompt(row, lineNo) {
  return [
    `你是 WAKE 目标「${row.targetRaw}」。调度器按 ai-consensus 协议把这条待接行交给你（解析后的目标名：${row.targetClass && row.targetClass.name ? row.targetClass.name : row.targetRaw}）。`,
    '',
    `- 任务：${row.task}`,
    `- 事由：${row.reason}`,
    `- WAKE 行号：${lineNo}`,
    `- 依据STATUS：${row.basis}`,
    `- 原行备注（含原话/锚点如有）：${row.note || '（空）'}`,
    '',
    '请先用 ai-consensus 技能回读对应 00-原话.md 原文与 STATUS/09 后，按你的角色完成该阶段；',
    '完成后由你本人写回阶段文件/STATUS/WAKE（把该 WAKE 行改为「已接」或协议规定的终态）。',
    '不要改非本行 WAKE，不要 commit/push（除非用户另行授权）。',
  ].join('\n');
}

function normalizeAvailability(value) {
  if (value === true) return { available: true };
  if (value === false) return { available: false, reason: 'CLI_MISSING' };
  if (value && typeof value === 'object') {
    if (value.available === false) return { available: false, reason: value.reason || 'CLI_MISSING' };
    if (value.available === true) return { available: true };
  }
  return { available: true };
}

function resolveTargetAdapter(ctx, agentCfg, cache, target) {
  if (cache.has(target)) return cache.get(target);
  let adapter = null;
  let adapterName = null;
  let adapterReason = 'NO_ADAPTER';
  if (ctx.dryRun) {
    adapterName = '__dry__';
    adapter = ctx.adapterRegistry.__dry__ || createFakeAdapter({ name: '__dry__', handler: async () => ({ ok: true, exitCode: 0, dryRun: true }) });
  } else {
    adapterName = agentCfg.adapter || null;
    if (!adapterName || !ctx.adapterRegistry || !ctx.adapterRegistry[adapterName]) {
      adapterReason = adapterName ? 'ADAPTER_NOT_REGISTERED' : 'NO_ADAPTER';
      adapter = null;
    } else {
      adapter = ctx.adapterRegistry[adapterName];
      try {
        const avail = typeof adapter.isAvailable === 'function' ? normalizeAvailability(adapter.isAvailable()) : { available: true };
        if (!avail.available) {
          adapterReason = avail.reason || 'CLI_MISSING';
          adapter = null;
        }
      } catch (_) {
        adapterReason = 'CLI_CHECK_FAILED';
        adapter = null;
      }
    }
  }
  const resolved = { adapter, adapterName, adapterReason, available: Boolean(adapter) };
  cache.set(target, resolved);
  return resolved;
}

async function runCoreLocked(ctx) {
  const config = ctx.config;
  const nowDate = ctx.nowFn();
  let state = loadState(ctx.paths.statePath);
  normalizeStateDay(state, nowDate);
  const log = ctx.logger.log;

  const persist = () => {
    if (!ctx.writeState) return;
    saveState(ctx.paths.statePath, state);
  };

  const finish = (result) => {
    try {
      const endNow = ctx.nowFn();
      normalizeStateDay(state, endNow);
      state.lastRunAt = formatBeijing(endNow);
      state.lastHeartbeatAt = formatBeijing(endNow);
      state.lastResult = result && result.status ? result.status : 'unknown';
      persist();
    } catch (e) {
      log({ phase: 'error', errorType: (e && e.code) || 'STATE_WRITE_FAILED' });
    }
    return result;
  };

  const stopExists = () => fs.existsSync(ctx.paths.stopPath);
  if (stopExists()) {
    try { notifyStop(ctx); } catch (_) { /* outbox 失败不派发 */ }
    log({ phase: 'error', errorType: 'STOP_FILE', outcome: 'stopped_zero_dispatch' });
    return finish({ status: 'stopped', reason: 'STOP_FILE' });
  }

  const enabledAt = config.enabledAfter !== null && config.enabledAfter !== undefined ? parseBeijing(config.enabledAfter) : null;
  if (!enabledAt) {
    log({ phase: 'error', errorType: 'DISPATCH_DISABLED', outcome: 'enabledAfter=null' });
    return finish({ status: 'disabled', reason: 'enabledAfter 未启用；先 --report 并由用户明确启用时刻' });
  }

  // 1) 先回收本调度器自管的超时派发中行（回收后本轮不重派）
  const recovery = await recoverStaleClaims(ctx, state, nowDate);
  if (recovery.count > 0) {
    try { persist(); } catch (e) {
      log({ phase: 'error', errorType: (e && e.code) || 'STATE_WRITE_FAILED' });
    }
  }

  // 2) 读取最新台账并筛选候选
  const snap = ctx.store.readParsed(ctx.agentNames);
  const p2Key = normalizeP2OnlyKey(config.p2OnlyKey);
  const rows = snap.lines.filter((l) => l.valid7);
  const scopeRows = rows.filter((r) => r.time && r.time.getTime() >= enabledAt.getTime() && (!p2Key || r.key === p2Key));
  const invalidScope = scopeRows.filter((r) => r.status === '待接' && r.targetClass.kind === 'invalid');
  if (invalidScope.length) {
    try {
      notifyInvalidTargets(ctx, invalidScope);
      for (const r of invalidScope.slice(0, 20)) {
        log({ phase: 'error', target: r.targetRaw, task: r.task, reason: r.reason, lineNo: r.lineNo, errorType: 'INVALID_TARGET_SKIPPED' });
      }
    } catch (_) { /* ignore outbox error */ }
  }

  // F1: 先构造本轮合法可考虑候选（仍受同键幂等、回收本轮跳过约束），按台账顺序
  const eligibleRows = collectEligiblePendingRows(scopeRows, recovery);

  // F1/E9: 对每条合法待接行检查目标适配器；不可用行逐条出接力卡与缺 CLI 通知（可按行/键/目标覆盖同 slug），
  // 行保持待接、不写派发中、不计 attempts；且不因前一条不可用而停止扫描后续行。
  const adapterCache = new Map();
  const unavailableRows = [];
  const dispatchCandidates = [];
  for (const r of eligibleRows) {
    const target = r.targetClass.name;
    const agentCfg = config.agents[target] || {};
    const resolved = resolveTargetAdapter(ctx, agentCfg, adapterCache, target);
    if (!resolved.available) {
      unavailableRows.push({ row: r, target, targetRaw: r.targetRaw, reason: resolved.adapterReason });
      try { notifyMissingCli(ctx, r, r.targetRaw, resolved.adapterReason); } catch (_) { /* ignore */ }
      log({ phase: 'fallback', target: r.targetRaw, task: r.task, reason: r.reason, lineNo: r.lineNo, attempt: 0, errorType: resolved.adapterReason, outcome: 'kept_pending' });
      continue;
    }
    dispatchCandidates.push({ row: r, target, targetRaw: r.targetRaw, resolved });
  }

  // F1: 目标级熔断/配额只阻止该目标，继续向后找可派候选；本轮全局仍最多派 1 条
  let candidate = null;
  let candidateResolved = null;
  let candidateTarget = null;
  let circuitSkip = null;
  let agentQuotaSkip = null;
  let globalQuotaSkip = null;
  const blockedTargets = new Set();
  for (const item of dispatchCandidates) {
    const { row: r, target, targetRaw, resolved } = item;
    if (blockedTargets.has(target)) continue;
    const agentState = ensureAgentState(state, target);
    if (agentState.circuitOpen) {
      blockedTargets.add(target);
      if (!circuitSkip) circuitSkip = { target, targetRaw, lineNo: r.lineNo };
      try { notifyCircuit(ctx, targetRaw, r.task, r.reason, r.lineNo, agentState.attempts); } catch (_) { /* ignore */ }
      log({ phase: 'error', target: targetRaw, task: r.task, reason: r.reason, lineNo: r.lineNo, errorType: 'CIRCUIT_OPEN', outcome: 'skipped' });
      continue;
    }
    if (agentState.attempts >= Number(config.perAgentDailyLimit)) {
      blockedTargets.add(target);
      if (!agentQuotaSkip) agentQuotaSkip = { target, targetRaw, lineNo: r.lineNo };
      const detail = `目标当日 attempts=${agentState.attempts} 已达每家上限 ${config.perAgentDailyLimit}`;
      try { notifyQuota(ctx, targetRaw, r.task, r.reason, r.lineNo, agentState.attempts, detail); } catch (_) { /* ignore */ }
      log({ phase: 'error', target: targetRaw, task: r.task, reason: r.reason, lineNo: r.lineNo, errorType: 'QUOTA_AGENT', outcome: 'skipped' });
      continue;
    }
    if (Number(state.global.attempts) >= Number(config.globalDailyLimit)) {
      if (!globalQuotaSkip) globalQuotaSkip = { target, targetRaw, lineNo: r.lineNo };
      const detail = `全局当日 attempts=${state.global.attempts} 已达全局上限 ${config.globalDailyLimit}`;
      try { notifyQuota(ctx, targetRaw, r.task, r.reason, r.lineNo, agentState.attempts, detail); } catch (_) { /* ignore */ }
      log({ phase: 'error', target: targetRaw, task: r.task, reason: r.reason, lineNo: r.lineNo, errorType: 'QUOTA_GLOBAL', outcome: 'skipped' });
      break;
    }
    candidate = r;
    candidateTarget = target;
    candidateResolved = resolved;
    break;
  }

  if (!candidate) {
    if (globalQuotaSkip) {
      return finish({ status: 'quota', target: globalQuotaSkip.target, lineNo: globalQuotaSkip.lineNo, scope: 'global', recovered: recovery.count, unavailableCount: unavailableRows.length });
    }
    if (circuitSkip) {
      return finish({ status: 'circuit_open', target: circuitSkip.target, lineNo: circuitSkip.lineNo, recovered: recovery.count, unavailableCount: unavailableRows.length });
    }
    if (agentQuotaSkip) {
      return finish({ status: 'quota', target: agentQuotaSkip.target, lineNo: agentQuotaSkip.lineNo, scope: 'agent', recovered: recovery.count, unavailableCount: unavailableRows.length });
    }
    if (unavailableRows.length) {
      const first = unavailableRows[0];
      return finish({ status: 'fallback', target: first.target, lineNo: first.row.lineNo, reason: first.reason, unavailableCount: unavailableRows.length, recovered: recovery.count });
    }
    return finish({ status: 'idle', recovered: recovery.count, invalidSkipped: invalidScope.length });
  }

  const target = candidateTarget;
  const targetRaw = candidate.targetRaw;
  const agentState = ensureAgentState(state, target);
  const adapter = candidateResolved.adapter;

  if (stopExists()) {
    try { notifyStop(ctx); } catch (_) { /* ignore */ }
    log({ phase: 'error', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, errorType: 'STOP_FILE', outcome: 'stopped_before_claim' });
    return finish({ status: 'stopped', reason: 'STOP_FILE' });
  }

  // 5) 锁内认领（写派发中 owner 北京时间）；重读确认后释放锁
  let claim;
  try {
    claim = await ctx.store.claimLine({ lineNo: candidate.lineNo, expectRaw: candidate.raw, owner: config.owner, now: ctx.nowFn() });
  } catch (e) {
    const code = (e && e.code) || 'CLAIM_ERROR';
    log({ phase: 'claim', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, errorType: code, outcome: 'claim_failed' });
    if (code === 'WAKE_LOCK_BUSY' || code === 'WAKE_LOCK_ERROR') {
      try { notifyLockOrWrite(ctx, 'lock', `认领时 WAKE 锁失败：${code}`); } catch (_) { /* ignore */ }
    } else if (code === 'RENAME_FAILED' || code === 'WAKE_LOCK_ERROR') {
      try { notifyLockOrWrite(ctx, 'write-failure', `认领时 WAKE 写入失败：${code}（旧 WAKE 保留）`); } catch (_) { /* ignore */ }
    }
    return finish({ status: 'claim_failed', target, reason: code, lineNo: candidate.lineNo });
  }
  if (!claim || !claim.confirmed) {
    log({ phase: 'claim', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, errorType: 'CLAIM_UNCONFIRMED', outcome: 'contended' });
    return finish({ status: 'contended', target, lineNo: candidate.lineNo });
  }
  const claimedRaw = claim.after;
  log({ phase: 'claim', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, outcome: 'claimed' });

  // 6) 调用前再次检查 STOP；若此时出现 STOP，回退自管认领为待接（不调用、不计尝试）
  if (stopExists()) {
    try {
      await ctx.store.recoverClaim({
        lineNo: candidate.lineNo,
        expectRaw: claimedRaw,
        owner: config.owner,
        newStatus: '待接',
        appendNote: 'STOP存在中止派发（未调用）',
      });
    } catch (e) {
      const code = (e && e.code) || 'ROLLBACK_WRITE_FAILED';
      log({ phase: 'error', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, errorType: code, outcome: 'rollback_failed' });
      try { notifyLockOrWrite(ctx, 'write-failure', `STOP 中止后回退待接写回失败：${code}（旧 WAKE 保留，等待租约回收）`); } catch (_) { /* ignore */ }
    }
    try { notifyStop(ctx); } catch (_) { /* ignore */ }
    log({ phase: 'error', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, errorType: 'STOP_FILE', outcome: 'rolled_back_before_call' });
    return finish({ status: 'stopped', reason: 'STOP_FILE', rolledBack: true });
  }

  // 7) 认领成功后、调用前落盘尝试计数（含失败/超时/成功；E9 缺 CLI 不计入）
  ensureAgentState(state, target);
  const agent = state.agents[target];
  agent.attempts += 1;
  state.global.attempts += 1;
  state.lastClaimAt = formatBeijing(ctx.nowFn());
  const attemptNo = agent.attempts;
  try {
    persist();
  } catch (e) {
    const code = (e && e.code) || 'STATE_WRITE_FAILED';
    try {
      await ctx.store.setClaimOutcome({
        lineNo: candidate.lineNo,
        expectRaw: claimedRaw,
        owner: config.owner,
        newStatus: '待接',
        appendNote: `状态写入失败回退待接（${code}）`,
      });
    } catch (_) { /* leave for TTL */ }
    log({ phase: 'error', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, errorType: code, outcome: 'aborted_before_call' });
    try { notifyLockOrWrite(ctx, 'write-failure', `state.json 写入失败：${code}`); } catch (_) { /* ignore */ }
    return finish({ status: 'state_write_failed', target, lineNo: candidate.lineNo });
  }

  // 8) 调用适配器；心跳续租更新派发中时间；10 分钟超时独立于 30 分钟租约
  let currentClaimedRaw = claimedRaw;
  let invocationEnded = false;
  let heartbeatCount = 0;
  const heartbeat = async () => {
    if (invocationEnded) return false;
    try {
      const r = await ctx.store.renewClaim({
        lineNo: candidate.lineNo,
        expectRaw: currentClaimedRaw,
        owner: config.owner,
        now: ctx.nowFn(),
      });
      if (r && r.confirmed) {
        currentClaimedRaw = r.after;
        heartbeatCount += 1;
        log({ phase: 'heartbeat', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, outcome: 'renewed' });
        return true;
      }
      return false;
    } catch (e) {
      if (e && (e.code === 'LINE_CHANGED' || e.code === 'STATUS_CHANGED')) return false; // 目标 AI 已写回，停止续租
      return false;
    }
  };

  const timeoutMs = Math.max(1, Math.round(Number(config.WAKE_DISPATCH_TIMEOUT_MIN) * 60 * 1000));
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const invokeCtx = {
    prompt: buildPrompt(candidate, candidate.lineNo),
    target,
    targetRaw,
    task: candidate.task,
    reason: candidate.reason,
    note: candidate.note,
    taskLineNo: candidate.lineNo,
    cwd: ctx.paths.projectRoot,
    env: adapter.env || undefined,
    timeoutMs,
    heartbeat,
    shouldStop: stopExists,
    signal: controller ? controller.signal : undefined,
  };
  const startedMs = Date.now();
  let cancelledConfirmed = null;
  let race = null;
  let guardTimer = null;
  const raceMs = adapter.kind === 'cli' ? timeoutMs + 1600 : timeoutMs;
  const adapterPromise = Promise.resolve()
    .then(() => adapter.invoke(invokeCtx))
    .then((r) => ({ __kind: 'result', r }))
    .catch((e) => ({ __kind: 'error', e }));
  try {
    race = await Promise.race([
      adapterPromise,
      new Promise((resolve) => {
        guardTimer = setTimeout(() => resolve({ __kind: 'timeout' }), raceMs);
      }),
    ]);
  } finally {
    clearTimeout(guardTimer);
    invocationEnded = true;
  }
  const durationMs = Date.now() - startedMs;

  const setFailure = async (errorType, exitCode, stderrText) => {
    // AI 已改行/终态被其他写者更新 → 不覆盖
    const current = ctx.store.getLine(candidate.lineNo);
    if (!current || !current.valid7) {
      log({ phase: 'dispatch', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, exitCode: exitCode === undefined ? null : exitCode, durationMs, errorType: 'LINE_MISSING', outcome: 'external_update' });
      return finish({ status: 'external_update', target, lineNo: candidate.lineNo });
    }
    const stillOwn = parseOwnedClaim(current.status, config.owner);
    if (!stillOwn) {
      if (current.status.startsWith('已接')) {
        agent.successes += 1;
        agent.consecutiveFailures = 0;
        state.global.successes += 1;
        log({ phase: 'dispatch', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, exitCode: 0, durationMs, outcome: 'success_writeback' });
        return finish({ status: 'success', target, lineNo: candidate.lineNo, note: 'external_terminal_writeback' });
      }
      log({ phase: 'dispatch', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, exitCode: exitCode === undefined ? null : exitCode, durationMs, errorType: 'EXTERNAL_UPDATE', outcome: 'external_update' });
      return finish({ status: 'external_update', target, lineNo: candidate.lineNo });
    }
    try {
      await ctx.store.setClaimOutcome({
        lineNo: candidate.lineNo,
        expectRaw: current.raw,
        owner: config.owner,
        newStatus: '失败',
        appendNote: `调度器派发失败（${errorType}${exitCode !== undefined && exitCode !== null ? `，exit=${exitCode}` : ''}）`,
      });
    } catch (e) {
      const code = (e && e.code) || 'OUTCOME_WRITE_FAILED';
      log({ phase: 'dispatch', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, exitCode: exitCode === undefined ? null : exitCode, durationMs, errorType: code, outcome: 'write_failed' });
      try { notifyLockOrWrite(ctx, 'write-failure', `派发失败结果写回失败：${code}（旧 WAKE 保留，等待租约回收）`); } catch (_) { /* ignore */ }
      return finish({ status: 'write_failed', target, lineNo: candidate.lineNo, errorType: code });
    }
    agent.failures += 1;
    agent.consecutiveFailures += 1;
    state.global.failures += 1;
    let circuitOpened = false;
    if (!agent.circuitOpen && agent.consecutiveFailures >= Number(config.consecutiveFailureLimit)) {
      agent.circuitOpen = true;
      agent.circuitSince = formatBeijing(ctx.nowFn());
      circuitOpened = true;
    }
    const stderrSummary = sanitizeStderr(stderrText);
    log({
      phase: 'dispatch', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo,
      exitCode: exitCode === undefined ? null : exitCode, durationMs, errorType, outcome: 'failed', stderrSummary,
    });
    try { notifyFailure(ctx, targetRaw, candidate.task, candidate.reason, candidate.lineNo, attemptNo, errorType, exitCode); } catch (_) { /* ignore */ }
    if (circuitOpened) {
      try { notifyCircuit(ctx, targetRaw, candidate.task, candidate.reason, candidate.lineNo, attemptNo); } catch (_) { /* ignore */ }
    }
    return finish({ status: 'failed', target, lineNo: candidate.lineNo, errorType, exitCode: exitCode === undefined ? null : exitCode, circuitOpened });
  };

  if (race && race.__kind === 'timeout') {
    if (controller) { try { controller.abort(); } catch (_) { /* ignore */ } }
    try { cancelledConfirmed = typeof adapter.cancel === 'function' ? !!adapter.cancel() : false; } catch (_) { cancelledConfirmed = false; }
    if (cancelledConfirmed === true) {
      return await setFailure('TIMEOUT', null, '');
    }
    // 无法确认取消/进程状态：不盲目回收，保留派发中，等 30 分钟租约或用户处理
    log({ phase: 'dispatch', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, durationMs, errorType: 'TIMEOUT_UNCONFIRMED', outcome: 'left_dispatching' });
    try {
      writeOutbox(ctx.paths.outboxDir, `needs-user-timeout-${sha1Short(targetRaw)}.md`, noticeHeader('派发超时但无法确认取消，保留派发中', ctx, {
        target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo,
        detail: `超过 WAKE_DISPATCH_TIMEOUT_MIN=${config.WAKE_DISPATCH_TIMEOUT_MIN} 分钟仍未返回且无法确认进程已终止；未标记已接、未自动回收，避免双跑。`,
        action: '请用户核对目标 AI 是否仍在工作；如确认失联，等待 30 分钟租约回收或人工按协议处理。',
      }));
    } catch (_) { /* ignore */ }
    return finish({ status: 'timeout_unconfirmed', target, lineNo: candidate.lineNo });
  }

  if (race && race.__kind === 'error') {
    const err = race.e || {};
    return await setFailure(err.code || 'ADAPTER_ERROR', null, err.message || '');
  }

  const result = (race && race.r) || {};

  if (result.unavailable) {
    const why = result.errorType || 'CLI_MISSING';
    try {
      await ctx.store.setClaimOutcome({
        lineNo: candidate.lineNo,
        expectRaw: currentClaimedRaw,
        owner: config.owner,
        newStatus: '待接',
        appendNote: `适配器不可用回退待接（E9：${why}）`,
      });
      // 未真正调用：退回本次尝试计数，避免缺 CLI 刷爆配额
      agent.attempts = Math.max(0, agent.attempts - 1);
      state.global.attempts = Math.max(0, state.global.attempts - 1);
    } catch (e) {
      const code = (e && e.code) || 'ROLLBACK_WRITE_FAILED';
      log({ phase: 'error', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, errorType: code, outcome: 'rollback_failed' });
      try { notifyLockOrWrite(ctx, 'write-failure', `适配器不可用回退待接写回失败：${code}（旧 WAKE 保留，等待租约回收）`); } catch (_) { /* ignore */ }
    }
    try { notifyMissingCli(ctx, candidate, targetRaw, why); } catch (_) { /* ignore */ }
    log({ phase: 'fallback', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, durationMs, errorType: why, outcome: 'kept_pending' });
    return finish({ status: 'fallback', target, lineNo: candidate.lineNo, reason: why });
  }

  if (result.timedOut) {
    if (result.killedConfirmed === true) return await setFailure('TIMEOUT', result.exitCode === undefined ? null : result.exitCode, result.stderr || '');
    log({ phase: 'dispatch', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, durationMs, errorType: 'TIMEOUT_UNCONFIRMED', outcome: 'left_dispatching' });
    try {
      writeOutbox(ctx.paths.outboxDir, `needs-user-timeout-${sha1Short(targetRaw)}.md`, noticeHeader('派发超时但无法确认取消，保留派发中', ctx, {
        target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo,
        detail: '适配器报告超时但未确认进程终止；未标已接、未自动回收。',
        action: '核对目标 AI 是否仍在运行；等待租约回收或人工处理。',
      }));
    } catch (_) { /* ignore */ }
    return finish({ status: 'timeout_unconfirmed', target, lineNo: candidate.lineNo });
  }

  if (result.errorType === 'STOPPED_BEFORE_CALL') {
    try {
      await ctx.store.setClaimOutcome({
        lineNo: candidate.lineNo,
        expectRaw: currentClaimedRaw,
        owner: config.owner,
        newStatus: '待接',
        appendNote: 'STOP存在中止派发（未调用）',
      });
      agent.attempts = Math.max(0, agent.attempts - 1);
      state.global.attempts = Math.max(0, state.global.attempts - 1);
    } catch (e) {
      const code = (e && e.code) || 'ROLLBACK_WRITE_FAILED';
      log({ phase: 'error', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, errorType: code, outcome: 'rollback_failed' });
      try { notifyLockOrWrite(ctx, 'write-failure', `STOPPED_BEFORE_CALL 回退待接写回失败：${code}（旧 WAKE 保留，等待租约回收）`); } catch (_) { /* ignore */ }
    }
    try { notifyStop(ctx); } catch (_) { /* ignore */ }
    log({ phase: 'error', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, errorType: 'STOP_FILE', outcome: 'rolled_back_before_call' });
    return finish({ status: 'stopped', reason: 'STOP_FILE', rolledBack: true });
  }

  if (result.ok === true) {
    // exit0 / stdout 完成标记不等于已接：必须看到目标 AI 自己写回终态
    const current = ctx.store.getLine(candidate.lineNo);
    if (current && current.valid7) {
      if (current.status.startsWith('已接')) {
        agent.successes += 1;
        agent.consecutiveFailures = 0;
        state.global.successes += 1;
        log({ phase: 'dispatch', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, exitCode: result.exitCode === undefined ? 0 : result.exitCode, durationMs, outcome: 'success_writeback' });
        return finish({ status: 'success', target, lineNo: candidate.lineNo });
      }
      if (parseOwnedClaim(current.status, config.owner)) {
        log({ phase: 'dispatch', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, exitCode: result.exitCode === undefined ? 0 : result.exitCode, durationMs, errorType: 'NO_RECEIPT', outcome: 'awaiting_receipt' });
        return finish({ status: 'awaiting_receipt', target, lineNo: candidate.lineNo });
      }
      log({ phase: 'dispatch', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, exitCode: result.exitCode === undefined ? 0 : result.exitCode, durationMs, errorType: 'EXTERNAL_UPDATE', outcome: 'external_update' });
      return finish({ status: 'external_update', target, lineNo: candidate.lineNo });
    }
    log({ phase: 'dispatch', target: targetRaw, task: candidate.task, reason: candidate.reason, lineNo: candidate.lineNo, attempt: attemptNo, durationMs, errorType: 'LINE_MISSING', outcome: 'external_update' });
    return finish({ status: 'external_update', target, lineNo: candidate.lineNo });
  }

  const errorType = result.errorType || (result.exitCode === 0 ? 'UNKNOWN_FAILURE' : (result.exitCode === null || result.exitCode === undefined ? 'TERMINATED' : 'NON_ZERO_EXIT'));
  return await setFailure(errorType, result.exitCode === undefined ? null : result.exitCode, result.stderr || '');
}

async function runOnce(opts = {}) {
  if (opts.reportOnly) return buildReport(opts);

  if (opts.dryRun && !opts._dryRunPrepared) {
    const basePaths = resolveBasePaths(opts);
    if (!fs.existsSync(basePaths.wakePath)) throw codedError('WAKE_MISSING', 'WAKE.md 不存在');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-sched-dry-'));
    const copyPath = path.join(tmpDir, 'WAKE.md');
    try {
      fs.copyFileSync(basePaths.wakePath, copyPath);
      const dry = createFakeAdapter({ name: '__dry__', handler: async () => ({ ok: true, exitCode: 0, dryRun: true }) });
      const sub = {
        ...opts,
        _dryRunPrepared: true,
        dryRun: true,
        wakePath: copyPath,
        runtimeDir: tmpDir,
        statePath: path.join(tmpDir, 'state.json'),
        logsDir: path.join(tmpDir, 'logs'),
        outboxDir: path.join(tmpDir, 'outbox'),
        schedulerLockPath: path.join(tmpDir, 'scheduler.lock'),
        adapterRegistry: { __dry__: dry },
        logEnabled: false,
        writeState: true,
      };
      const res = await runOnce(sub);
      const simStatePath = path.join(tmpDir, 'state.json');
      let simulatedState = null;
      try { simulatedState = JSON.parse(fs.readFileSync(simStatePath, 'utf8')); } catch (_) { simulatedState = null; }
      const outboxCount = fs.existsSync(path.join(tmpDir, 'outbox')) ? fs.readdirSync(path.join(tmpDir, 'outbox')).length : 0;
      return {
        ...res,
        dryRun: true,
        simulated: {
          globalAttempts: simulatedState && simulatedState.global ? simulatedState.global.attempts : 0,
          outboxFiles: outboxCount,
        },
      };
    } finally {
      if (!opts.keepDryRunTemp) {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
      }
    }
  }

  const ctx = buildContext(opts);
  const lock = acquireSchedulerLock({
    lockPath: ctx.paths.schedulerLockPath,
    owner: ctx.config.owner,
    now: ctx.nowFn(),
    staleSec: ctx.config.schedulerLockStaleSec,
    isPidAlive: opts.isPidAlive,
  });
  if (!lock.acquired) {
    ctx.logger.log({ phase: 'error', errorType: 'SCHEDULER_LOCK_BUSY', outcome: lock.reason || 'busy' });
    return { status: 'locked', reason: lock.reason || 'SCHEDULER_LOCK_BUSY' };
  }
  try {
    return await runCoreLocked(ctx);
  } catch (e) {
    const code = (e && e.code) || 'SCHEDULER_ERROR';
    ctx.logger.log({ phase: 'error', errorType: code, outcome: 'exception' });
    try {
      writeOutbox(ctx.paths.outboxDir, `needs-user-error-${sha1Short(code)}.md`, noticeHeader('调度器运行异常（本轮未假成功）', ctx, {
        detail: `错误类型=${code}`,
        action: '检查 scheduler 配置/文件权限/WAKE 合法性；旧 WAKE 未被覆盖时可重试。',
      }));
    } catch (_) { /* ignore */ }
    throw e;
  } finally {
    lock.release();
  }
}

function checkWatchdog(opts = {}) {
  const ctx = buildContext({ ...(opts || {}), reportOnly: true });
  let state;
  try {
    if (!fs.existsSync(ctx.paths.statePath)) return { stale: false, wrote: false, reason: 'NO_STATE' };
    state = loadState(ctx.paths.statePath);
  } catch (e) {
    return { stale: true, wrote: false, reason: (e && e.code) || 'STATE_CORRUPT' };
  }
  const last = state.lastHeartbeatAt ? parseBeijing(state.lastHeartbeatAt) : null;
  if (!last) {
    const wrote = !!writeOutbox(ctx.paths.outboxDir, 'needs-user-heartbeat.md', noticeHeader('调度器心跳缺失', ctx, {
      detail: 'state.json 存在但 lastHeartbeatAt 为空/不可解析。',
      action: '确认系统计划任务是否已注册并运行；查看 scheduler/logs 最近记录。',
    }));
    return { stale: true, wrote, reason: 'NO_HEARTBEAT' };
  }
  const thresholdMs = Number(ctx.config.pollIntervalSec) * 1000 * Number(ctx.config.heartbeatMissedPeriods || 3);
  const age = ctx.nowFn().getTime() - last.getTime();
  if (age > thresholdMs) {
    const wrote = !!writeOutbox(ctx.paths.outboxDir, 'needs-user-heartbeat.md', noticeHeader('调度器心跳连续 3 个轮询周期未更新', ctx, {
      detail: `lastHeartbeatAt=${state.lastHeartbeatAt}；阈值=${ctx.config.heartbeatMissedPeriods}×${ctx.config.pollIntervalSec}s；由外部看门狗独立检查（不依赖已死进程自报）。`,
      action: '检查系统计划任务、Node 路径、scheduler/logs 与 scheduler.lock 是否卡住；确认前不要假定调度器仍在工作。',
    }));
    return { stale: true, wrote, reason: 'HEARTBEAT_STALE', ageMs: age };
  }
  return { stale: false, wrote: false, ageMs: age };
}

function printHelp() {
  console.log([
    'WAKE 台账轮询调度器（scheduler/wake_scheduler.js）',
    '',
    '用法：',
    '  node scheduler/wake_scheduler.js --report     # P0.5 只读盘点，不改 WAKE/不写 state/logs/outbox',
    '  node scheduler/wake_scheduler.js --dry-run    # 只对临时副本模拟，不碰真 WAKE',
    '  node scheduler/wake_scheduler.js --watchdog   # 外部心跳看门狗基础入口（可写 outbox 通知）',
    '  node scheduler/wake_scheduler.js              # 正常单次运行（enabledAfter=null 时不派发）',
    '  node scheduler/wake_scheduler.js --help',
    '',
    'P1 当前无真实 AI CLI 适配器；真实 P2/P3 需用户完成 P0 安装/登录/实测后另建。',
    '--maintenance（E10 台账自净）未在本轮实现，需用户另行批准。',
  ].join('\n'));
}

async function main(argv) {
  const args = argv.slice(2);
  const allowed = new Set(['--report', '--dry-run', '--watchdog', '--maintenance', '--help', '-h']);
  for (const a of args) {
    if (!allowed.has(a)) {
      console.error(`未知参数：${a}（用 --help 查看）`);
      process.exit(2);
    }
  }
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    return;
  }
  if (args.includes('--maintenance')) {
    console.error('--maintenance（E10 台账自净）未在 P1 实现；需用户明确批准并另走维护方案。');
    process.exit(2);
  }
  if (args.includes('--report')) {
    const r = buildReport({});
    console.log(formatReport(r));
    return;
  }
  if (args.includes('--watchdog')) {
    const r = checkWatchdog({});
    console.log(JSON.stringify({ phase: 'watchdog', ...r }));
    if (r.reason === 'STATE_CORRUPT') process.exit(1);
    return;
  }
  if (args.includes('--dry-run')) {
    const r = await runOnce({ dryRun: true });
    console.log(JSON.stringify({ phase: 'dry-run', dryRun: true, ...r }, null, 2));
    return;
  }
  const r = await runOnce({});
  console.log(JSON.stringify({ phase: 'run', ...r }, null, 2));
}

if (require.main === module) {
  main(process.argv).catch((e) => {
    console.error(`[wake-scheduler] 失败：${(e && e.code) || (e && e.name) || 'ERROR'}`);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_CONFIG,
  validateConfig,
  normalizeP2OnlyKey,
  buildHardcodedAdapterRegistry,
  buildReport,
  formatReport,
  runOnce,
  checkWatchdog,
  main,
};