'use strict';
// relay/agent-roster.js — W6 动态成员/角色唯一来源（配置文件驱动；不按人名分支）
const fs = require('fs');
const path = require('path');
const audit = require('./audit');

const ROLES = ['proposer', 'builder', 'reviewer', 'summarizer', 'acceptor', 'budget_approver'];
const KNOWN_CLI = ['traecli', 'dsh'];
const DEFAULT_TIMEOUT_MS = 120000;

function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }
function dialogueOf(root) {
  const r = path.resolve(root || '.');
  if (path.basename(r) === 'dialogue') return r;
  const direct = path.join(r, 'dialogue');
  if (exists(direct)) return direct;
  return direct;
}
function rosterPath(root) { return path.join(dialogueOf(root), 'agents.json'); }
function snapshotPath(root) { return path.join(dialogueOf(root), '.scheduler', 'roster-last-good.json'); }

function normalizeAgent(a) {
  if (!a || !a.name) return null;
  const roles = Array.isArray(a.roles) ? a.roles.filter((x) => ROLES.includes(x)) : [];
  return Object.assign({}, a, {
    name: String(a.name),
    roles,
    cli: a.cli ? String(a.cli) : null,
    timeoutMs: Number.isFinite(Number(a.timeoutMs)) ? Number(a.timeoutMs) : null,
    permissions: a.permissions && typeof a.permissions === 'object' ? a.permissions : {}
  });
}

// 一次性迁移旧配置：只补 roles/cli/timeoutMs，保留未知字段；重复执行结果不变。
const BUILTIN_AGENTS = [
  { name: '豆包', roles: ['proposer', 'builder'], cli: null, timeoutMs: 120000, permissions: {} },
  { name: 'WorkBuddy', roles: ['reviewer'], cli: null, timeoutMs: 120000, permissions: {} },
  { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: null, timeoutMs: 360000, permissions: {} },
  { name: 'dsh', roles: ['reviewer', 'summarizer', 'budget_approver'], cli: null, timeoutMs: 360000, permissions: {} }
];

function migratedAgents(doc) {
  const src = (doc && Array.isArray(doc.agents)) ? doc.agents : [];
  const legacy = {
    '豆包': { roles: ['proposer', 'builder'], cli: null, timeoutMs: 120000 },
    'WorkBuddy': { roles: ['reviewer'], cli: null, timeoutMs: 120000 },
    'Trae': { roles: ['reviewer', 'acceptor'], cli: null, timeoutMs: 360000 },
    'dsh': { roles: ['reviewer', 'summarizer', 'budget_approver'], cli: null, timeoutMs: 360000 }
  };
  return src.map((a) => {
    if (!a || !a.name) return a;
    const x = Object.assign({}, a);
    const l = legacy[a.name] || {};
    if (!Array.isArray(x.roles)) x.roles = (l.roles || []).slice();
    if (x.cli === undefined) x.cli = l.cli !== undefined ? l.cli : null;
    if (x.timeoutMs === undefined) x.timeoutMs = l.timeoutMs !== undefined ? l.timeoutMs : 120000;
    if (x.permissions === undefined) x.permissions = {};
    return x;
  });
}

function migrateRosterConfig(root) {
  const f = rosterPath(root);
  if (!exists(f)) return { ok: false, error: 'agents_missing' };
  let doc;
  try { doc = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return { ok: false, error: 'agents_corrupt:' + e.message }; }
  if (!doc || !Array.isArray(doc.agents)) return { ok: false, error: 'agents_bad_shape' };
  const before = JSON.stringify(doc.agents);
  const agents = migratedAgents(doc);
  const changed = JSON.stringify(agents) !== before;
  if (changed) {
    const next = Object.assign({}, doc, { agents });
    audit.writeAtomic(f, JSON.stringify(next, null, 2) + '\n');
  }
  return { ok: true, changed, doc: Object.assign({}, doc, { agents }) };
}

function buildSnapshot(doc) {
  return {
    schema: 'ai-consensus-roster-snapshot/v1', saved_at: audit.nowIso(),
    project: doc.project || null, root: doc.root || null, agents: doc.agents || []
  };
}

function alertRoster(root, error, detail) {
  try {
    const d = dialogueOf(root);
    if (!exists(d)) return false;
    const flagDir = path.join(d, '.scheduler');
    fs.mkdirSync(flagDir, { recursive: true });
    const key = audit.sha256(String(error || '') + '|' + String(detail || '')).slice(0, 16);
    const flag = path.join(flagDir, 'roster-alert-' + key + '.flag');
    if (exists(flag)) return false;
    const askFile = path.join(d, 'ASK.md');
    const pre = exists(askFile) ? fs.readFileSync(askFile, 'utf8') : '# ASK\n';
    const block = (pre.endsWith('\n') ? '' : '\n') + '\n## ' + audit.nowIso() + ' · 调度名册降级告警\nagents.json 异常：' + (error || 'unknown') + (detail ? '；详情：' + String(detail).slice(0, 400) : '') + '\n请核对 dialogue/agents.json；若为坏 JSON，当前已按最后有效快照/内置最小名册降级，不崩溃但新成员变更未生效。\n';
    audit.writeAtomic(askFile, pre + block);
    try { fs.writeFileSync(flag, audit.nowIso() + '\n', 'utf8'); } catch (_) {}
    return true;
  } catch (_) { return false; }
}

function loadRoster(root, opts) {
  const o = opts || {};
  const f = rosterPath(root);
  const sp = snapshotPath(root);
  let doc = null, error = null;
  try {
    if (!exists(f)) error = 'agents_missing';
    else {
      doc = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (!doc || !Array.isArray(doc.agents)) { error = 'agents_bad_shape'; doc = null; }
    }
  } catch (e) { error = 'agents_corrupt:' + e.message; doc = null; }
  if (!doc) {
    // 冷启动降级：保留最后有效快照，不崩、不退进程；同时写 ASK 告警
    if (exists(sp)) {
      try {
        const snap = JSON.parse(fs.readFileSync(sp, 'utf8'));
        const agents = (snap.agents || []).map(normalizeAgent).filter(Boolean).map((a) => Object.assign({}, a, { cli: null }));
        if (!o.noAlert) alertRoster(root, error, 'source=last_good_snapshot');
        return { ok: false, degraded: true, error, source: 'last_good_snapshot', agents, byName: indexAgents(agents), root, dialogueDir: dialogueOf(root) };
      } catch (_) {}
    }
    // 首次接入/无配置的隔离目录：使用内置最小名册降级并可被后续 agents.json 覆盖，不崩
    if (error === 'agents_missing') {
      const agents = BUILTIN_AGENTS.map((a) => normalizeAgent(a));
      if (!o.noAlert) alertRoster(root, error, 'source=builtin_fallback');
      return { ok: false, degraded: true, error, source: 'builtin_fallback', agents, byName: indexAgents(agents), root, dialogueDir: dialogueOf(root) };
    }
    if (!o.noAlert) alertRoster(root, error, 'source=empty');
    return { ok: false, degraded: true, error, source: 'empty', agents: [], byName: {}, root, dialogueDir: dialogueOf(root) };
  }
  const agents = migratedAgents(doc).map(normalizeAgent).filter(Boolean);
  // 同名重复/未知角色/未知 CLI 明确记录；无效条目 kept=false，不猜人
  const seen = new Set();
  const issues = [];
  for (const a of agents) {
    if (seen.has(a.name)) issues.push({ type: 'duplicate_name', agent: a.name });
    seen.add(a.name);
    const badRoles = Array.isArray(a.roles) ? a.roles.filter((r) => !ROLES.includes(r)) : [];
    if (badRoles.length) issues.push({ type: 'unknown_role', agent: a.name, roles: badRoles });
    if (a.cli && !KNOWN_CLI.includes(a.cli)) issues.push({ type: 'unknown_cli_adapter', agent: a.name, cli: a.cli });
  }
  if (!o.noSnapshot) {
    try { audit.writeAtomic(sp, JSON.stringify(buildSnapshot(doc), null, 2) + '\n'); } catch (_) {}
  }
  const blockingIssues = issues.filter((x) => x.type !== 'unknown_role');
  if (blockingIssues.length && !o.noAlert) alertRoster(root, blockingIssues.map((x) => x.type).join(','), JSON.stringify(blockingIssues));
  return { ok: blockingIssues.length === 0, agents, byName: indexAgents(agents), issues, source: 'agents.json', root, dialogueDir: dialogueOf(root) };
}
function indexAgents(agents) {
  const m = {};
  for (const a of agents) if (!m[a.name]) m[a.name] = a;
  return m;
}
function getAgent(roster, name) { return roster && roster.byName ? roster.byName[name] || null : null; }
function hasRole(agent, role) { return !!(agent && Array.isArray(agent.roles) && agent.roles.includes(role)); }
function membersWithRole(roster, role) {
  return (roster && roster.agents ? roster.agents : []).filter((a) => hasRole(a, role)).map((a) => a.name);
}
function cliKeyFor(roster, name) {
  const a = getAgent(roster, name);
  if (!a) return null;
  if (a.cli && KNOWN_CLI.includes(a.cli)) return a.cli;
  return null;
}
function cliAgents(roster) {
  return (roster && roster.agents ? roster.agents : []).filter((a) => cliKeyFor(roster, a.name)).map((a) => a.name);
}
function firstWithRole(roster, role) {
  const names = membersWithRole(roster, role);
  return names.length ? names[0] : null;
}
function timeoutFor(roster, name, fallback) {
  const a = getAgent(roster, name);
  if (a && Number.isFinite(a.timeoutMs) && a.timeoutMs > 0) return a.timeoutMs;
  return fallback || DEFAULT_TIMEOUT_MS;
}
function defaultRoster(root) { return loadRoster(root, { noSnapshot: true }); }

module.exports = {
  ROLES, KNOWN_CLI, DEFAULT_TIMEOUT_MS,
  rosterPath, snapshotPath, migrateRosterConfig, loadRoster, getAgent, hasRole,
  membersWithRole, cliKeyFor, cliAgents, firstWithRole, timeoutFor, defaultRoster
};