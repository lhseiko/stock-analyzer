'use strict';
/**
 * 第 157 条 C5：本地材料 / inputSnapshots 解析与 TTL 交叉核对。
 * 只读配置/传入候选；不查网、不调模型。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const SNAP_FIELDS = ['sourceModuleId', 'sourceExamId', 'sourceAttemptId', 'backfillRef', 'sourceDataDate', 'ttlExpiry', 'contentHash'];
const DEP_MODULES = ['M037', 'M038', 'M064', 'M065'];

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function loadTtlMapping(opts = {}) {
  const root = path.resolve(opts.root || ROOT);
  const cfgPath = opts.configPath || path.join(root, 'config', 'exam-runner.json');
  const rulesPath = opts.rulesPath || path.join(root, 'config', 'exam-rules.json');
  const missing = [];
  let cfg = opts.config || null, rules = opts.rules || null;
  if (!cfg) { try { cfg = readJson(cfgPath); } catch (e) { missing.push('CONFIG_MISSING'); } }
  if (!rules) { try { rules = readJson(rulesPath); } catch (e) { missing.push('RULES_MISSING'); } }
  if (!cfg || !cfg.inputSnapshotTtl || typeof cfg.inputSnapshotTtl !== 'object') missing.push('INPUT_SNAPSHOT_TTL_MISSING');
  const mapping = {};
  if (cfg && cfg.inputSnapshotTtl) {
    for (const m of DEP_MODULES) {
      const x = cfg.inputSnapshotTtl[m];
      if (!x) { missing.push('TTL_MAPPING_MISSING_' + m); continue; }
      if (!x.ruleKey || !rules || !rules.windows || !rules.windows[x.ruleKey]) missing.push('TTL_RULE_UNKNOWN_' + m);
      if (!x.ttlKey || !rules || !rules.ttl || !rules.ttl[x.ttlKey]) missing.push('TTL_KIND_UNKNOWN_' + m);
      if (!['sameDay', 'latestValid'].includes(x.mode)) missing.push('TTL_MODE_UNKNOWN_' + m);
      if (x.days !== undefined && (!Number.isFinite(Number(x.days)) || Number(x.days) <= 0)) missing.push('TTL_DAYS_INVALID_' + m);
      mapping[m] = Object.assign({}, x);
    }
  }
  if (missing.length) {
    return { ok: false, code: 'CONFIG_MISSING', detail: missing[0], missing: Array.from(new Set(missing)), mapping };
  }
  return { ok: true, code: null, missing: [], mapping, config: cfg, rules };
}

function requireField(s, k) {
  if (s == null) return false;
  if (s === '') return false;
  return true;
}

function normalizeSnapshot(moduleId, cand) {
  if (!cand || typeof cand !== 'object') throw Object.assign(new Error('INPUT_SNAPSHOT_INVALID'), { code: 'INPUT_SNAPSHOT_INVALID' });
  const s = {
    sourceModuleId: cand.sourceModuleId || moduleId,
    sourceExamId: cand.sourceExamId,
    sourceAttemptId: cand.sourceAttemptId,
    backfillRef: cand.backfillRef,
    sourceDataDate: cand.sourceDataDate,
    ttlExpiry: cand.ttlExpiry,
    contentHash: cand.contentHash,
  };
  if (cand.sourceModuleId && cand.sourceModuleId !== moduleId) throw Object.assign(new Error('DEPENDENCY_MODULE_MISMATCH'), { code: 'DEPENDENCY_MODULE_MISMATCH', moduleId });
  const miss = SNAP_FIELDS.filter((k) => !requireField(s[k]));
  if (miss.length) throw Object.assign(new Error('INPUT_SNAPSHOT_INVALID: missing ' + miss.join(',')), { code: 'INPUT_SNAPSHOT_INVALID', missing: miss });
  return s;
}

/**
 * 为 M036 构造 inputSnapshots。
 * opts: {operatingDate, now, sources:{M037:obj|obj[],...}, allowExpired:false}
 * 冲突码：DEPENDENCY_MISSING / DEPENDENCY_SOURCE_AMBIGUOUS / INPUT_SNAPSHOT_CONFLICT / INPUT_SNAPSHOT_EXPIRED / INPUT_SNAPSHOT_CONFLICT（M037 非当日）
 */
function buildInputSnapshots(deps, opts = {}) {
  const list = Array.isArray(deps) ? deps : DEP_MODULES;
  const sources = opts.sources || {};
  const now = opts.now ? new Date(opts.now) : new Date();
  const out = [];
  const missingModules = [];
  for (const m of list) {
    const raw = sources[m];
    const arr = Array.isArray(raw) ? raw : (raw == null ? [] : [raw]);
    if (!arr.length) { missingModules.push(m); continue; }
    const snaps = [];
    for (const c of arr) {
      try { snaps.push(normalizeSnapshot(m, c)); } catch (e) { return { ok: false, code: e.code || 'INPUT_SNAPSHOT_INVALID', blockedByReason: (e.code || 'INPUT_SNAPSHOT_INVALID') + ':' + m, moduleId: m }; }
    }
    const uniq = new Map();
    for (const s of snaps) uniq.set(s.sourceExamId + '|' + s.sourceAttemptId + '|' + s.contentHash, s);
    const vals = Array.from(uniq.values());
    if (vals.length > 1) {
      // 同 sourceExamId 不同内容 → 冲突；不同 sourceExamId → 歧义
      const ids = new Set(vals.map((v) => v.sourceExamId));
      const code = ids.size === 1 ? 'INPUT_SNAPSHOT_CONFLICT' : 'DEPENDENCY_SOURCE_AMBIGUOUS';
      return { ok: false, code, blockedByReason: code + ':' + m, moduleId: m, candidates: vals.length };
    }
    const s = vals[0];
    if (m === 'M037' && opts.operatingDate && s.sourceDataDate !== opts.operatingDate) {
      return { ok: false, code: 'INPUT_SNAPSHOT_CONFLICT', blockedByReason: 'INPUT_SNAPSHOT_CONFLICT:M037_NOT_SAME_DAY', moduleId: m };
    }
    if (!opts.allowExpired) {
      const exp = new Date(s.ttlExpiry).getTime();
      if (!Number.isFinite(exp)) return { ok: false, code: 'INPUT_SNAPSHOT_INVALID', blockedByReason: 'INPUT_SNAPSHOT_INVALID:TTL:' + m, moduleId: m };
      if (exp <= now.getTime()) return { ok: false, code: 'INPUT_SNAPSHOT_EXPIRED', blockedByReason: 'INPUT_SNAPSHOT_EXPIRED:' + m, moduleId: m };
    }
    out.push(s);
  }
  if (missingModules.length) {
    return { ok: false, code: 'DEPENDENCY_MISSING', blockedByReason: 'DEPENDENCY_UNMET:' + missingModules.join(','), moduleId: missingModules[0], blockedModules: missingModules };
  }
  return { ok: true, code: null, blockedByReason: null, snapshots: out };
}

/**
 * 运行前任务级材料就绪检查（dry-run 也走同一函数）。
 * 返回 {ready, blockedByReason, inputSnapshots}
 */
function evaluateTaskReadiness(task, opts = {}) {
  if (!task) return { ready: false, blockedByReason: 'BAD_TASK', inputSnapshots: [] };
  if (task.moduleId === 'M036') {
    const r = buildInputSnapshots(DEP_MODULES, {
      operatingDate: task.operatingDate,
      now: opts.now,
      sources: opts.sources || {},
      allowExpired: opts.allowExpired === true,
    });
    return { ready: r.ok, blockedByReason: r.ok ? null : r.blockedByReason, inputSnapshots: r.snapshots || [], reasonCode: r.code || null };
  }
  const ttl = loadTtlMapping(opts);
  if (!ttl.ok && ['M037', 'M038', 'M064', 'M065'].includes(task.moduleId)) {
    return { ready: false, blockedByReason: ttl.code, inputSnapshots: [] };
  }
  return { ready: true, blockedByReason: null, inputSnapshots: [] };
}

module.exports = { SNAP_FIELDS, DEP_MODULES, loadTtlMapping, normalizeSnapshot, buildInputSnapshots, evaluateTaskReadiness };
