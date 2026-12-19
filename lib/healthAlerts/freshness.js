/**
 * [第104条] 运行健康汇聚层 · 只读时效扫描（AI 缓存 / 估值配置 / AI 估值结果缓存）
 * ----------------------------------------------------------------------------
 * 纯函数：目录与当前时刻均可注入；不写任何缓存/估值/日志，不调用 valuation.run()、不联网。
 * - policyKeyOf / scanCacheDir 与 scripts/audit_cache_freshness.js 共用（审计脚本改为 require 本模块）。
 * - 估值配置只认显式阈值（freshness.items / inputs.freshness.items / snapshots / reportPeriodEnd /
 *   timeEngine.stalenessDays）；无显式规则的动态配置只进 skipped（state.lastSkip），绝不拿 dataAsOf 或 180 猜。
 * - AI 估值结果缓存按 lib/ai/cache.js 的 VALUATION_VER 与 VALUATION_TTL_MS=120天 只读判断；frozen 不按 TTL 假报。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { FRESHNESS_POLICY, assertFresh, generatedAtOf } = require('../ai/freshness');
const { localDate } = require('../localDate');

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 文件名 → 时效策略键；返回 null=白名单不属本契约（_audit/_valuation/.status/market_overview），
 * 'legacy'=未识别的历史遗留文件（单列，不混入统计）。
 */
function policyKeyOf(file) {
  const base = String(file || '').replace(/\.json$/i, '');
  if (base === '_audit') return null;
  if (/\.status$/.test(base)) return null;                 // 行业指数 running/error 侧车
  if (base === 'market_overview') return null;             // 白名单：按交易日 + 4h
  if (/_valuation$/.test(base)) return null;               // 白名单：由 valuation_expiry 输出缓存类处理
  if (/_companyDeep$/.test(base)) return 'ai.company-deep';
  if (/_aspects$/.test(base)) return 'ai.aspects';
  if (/_research$/.test(base)) return 'ai.research';
  if (/_announcements$/.test(base)) return 'ai.announcements';
  if (/_earnings$/.test(base)) return 'ai.earnings';
  if (/_deep_summary$/.test(base)) return 'ai.deep-summary';
  if (/_capital_card_summary$/.test(base)) return 'ai.capital-card-summary';
  if (/^industry_index_/.test(base)) return 'ai.industry-index';
  if (/^(sh|sz|bj)?\d{6}$/i.test(base)) return 'ai.augment';
  return 'legacy';
}

function beijingToday(now) {
  return localDate(new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now()));
}

/** YYYY-MM-DD（可带时间）→ 合法自然日串；非法返回 null。 */
function parseDateOnly(v) {
  const s = String(v == null ? '' : v).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (!m) return null;
  const ms = Date.parse(m[1] + 'T00:00:00Z');
  return Number.isFinite(ms) ? m[1] : null;
}

/** 自然日差（to 比 from 晚几天；同日=0）。按北京自然日口径。 */
function naturalAgeDays(fromDate, now) {
  const a = parseDateOnly(fromDate);
  const b = beijingToday(now);
  if (!a || !b) return null;
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY_MS);
}

/**
 * 扫描 AI 缓存目录（只读）。永不抛错；目录不可读返回 ok:false 由调用方按未知处理。
 * 不把 _audit.json 算入受审；_valuation 文件单列在 valuationFiles，交 valuation_expiry 类。
 */
function scanCacheDir(dir, opts) {
  const o = opts || {};
  const now = Number.isFinite(Number(o.now)) ? Number(o.now) : Date.now();
  if (!dir) return { ok: false, error: 'CACHE_DIR_UNREADABLE' };
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return { ok: false, error: 'CACHE_DIR_UNREADABLE' };
  }
  const files = names.filter(f => /\.json$/i.test(f) && f !== '_audit.json').sort();
  const report = {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    totalFiles: files.length,
    byPolicy: {},
    exempt: [],
    legacy: [],
    valuationFiles: [],
    unparsable: [],
    expired: [],
    freshCount: 0,
    expiredCount: 0,
  };
  for (const f of files) {
    const key = policyKeyOf(f);
    if (key === null) {
      if (/_valuation$/i.test(f.replace(/\.json$/i, ''))) report.valuationFiles.push(f);
      else report.exempt.push(f);
      continue;
    }
    if (key === 'legacy') { report.legacy.push(f); continue; }
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch (e) {
      report.unparsable.push({ file: f, error: 'JSON_PARSE_ERROR' });
      continue;
    }
    let v;
    try {
      v = assertFresh(payload, key, { now });
    } catch (e) {
      report.unparsable.push({ file: f, error: 'POLICY_EVAL_FAILED' });
      continue;
    }
    const bucket = report.byPolicy[key] || (report.byPolicy[key] = {
      label: FRESHNESS_POLICY[key].label,
      maxAgeDays: FRESHNESS_POLICY[key].maxAgeDays,
      total: 0,
      fresh: 0,
      expired: 0,
      maxExpiredAgeDays: 0,
      oldestFiles: [],
      _expiredRows: [],
    });
    bucket.total += 1;
    if (v.expired) {
      const row = {
        file: f,
        policyKey: key,
        reason: v.reason,
        asOf: v.freshness && v.freshness.asOf,
        ageDays: v.freshness && v.freshness.ageDays,
      };
      bucket.expired += 1;
      bucket._expiredRows.push(row);
      report.expiredCount += 1;
      if (Number.isFinite(Number(row.ageDays))) {
        bucket.maxExpiredAgeDays = Math.max(bucket.maxExpiredAgeDays, Number(row.ageDays));
      }
      report.expired.push(row);
    } else {
      bucket.fresh += 1;
      report.freshCount += 1;
    }
  }
  for (const k of Object.keys(report.byPolicy)) {
    const b = report.byPolicy[k];
    b._expiredRows.sort((a, c) => (Number(c.ageDays) || 0) - (Number(a.ageDays) || 0));
    b.oldestFiles = b._expiredRows.slice(0, 5).map(r => r.file);
    delete b._expiredRows;
  }
  report.expired.sort((a, b) => (Number(b.ageDays) || 0) - (Number(a.ageDays) || 0));
  return report;
}

/**
 * 单只估值配置的显式阈值评估（纯函数）。
 * @returns {{skipped:boolean, reason?:string, rules:Array, expiredItems:Array, overdue?:boolean}}
 */
function evaluateValuationConfig(obj, opts) {
  const o = opts || {};
  const now = Number.isFinite(Number(o.now)) ? Number(o.now) : Date.now();
  const rules = [];
  const add = (kind, label, asOf, maxAgeDays) => {
    if (maxAgeDays == null || maxAgeDays === '' || !Number.isFinite(Number(maxAgeDays))) return;
    const d = parseDateOnly(asOf);
    if (!d) return;
    const ageDays = naturalAgeDays(d, now);
    if (ageDays == null) return;
    const maxAge = Number(maxAgeDays);
    rules.push({
      kind,
      label: String(label || kind).slice(0, 80),
      asOf: d,
      ageDays,
      maxAgeDays: maxAge,
      overdue: ageDays > maxAge,
    });
  };

  // 1) freshness.items / inputs.freshness.items（单项 maxAge 覆盖块 maxAgeDays）
  const freshnessBlocks = [];
  if (obj && obj.freshness && typeof obj.freshness === 'object') freshnessBlocks.push(obj.freshness);
  if (obj && obj.inputs && obj.inputs.freshness && typeof obj.inputs.freshness === 'object') freshnessBlocks.push(obj.inputs.freshness);
  for (const block of freshnessBlocks) {
    const blockMax = block.maxAgeDays;
    const items = Array.isArray(block.items) ? block.items : [];
    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      const itemMax = (it.maxAge != null && it.maxAge !== '' && Number.isFinite(Number(it.maxAge)))
        ? it.maxAge : blockMax;
      add('freshness', it.label || it.name || 'freshness-item', it.asOf, itemMax);
    }
  }

  // 2) guard.snapshots + snapshotMaxAgeDays；reportPeriodEnd + maxAgeDays
  const guards = [];
  if (obj && obj.inputs && obj.inputs.guard && typeof obj.inputs.guard === 'object') guards.push(obj.inputs.guard);
  if (obj && obj.guard && typeof obj.guard === 'object') guards.push(obj.guard);
  for (const guard of guards) {
    if (Array.isArray(guard.snapshots)) {
      for (const s of guard.snapshots) {
        if (!s || typeof s !== 'object') continue;
        add('snapshot', s.label || s.key || 'snapshot', s.asOf, guard.snapshotMaxAgeDays);
      }
    }
    const rp = (guard.reportPeriodEnd && typeof guard.reportPeriodEnd === 'object')
      ? (guard.reportPeriodEnd.value || guard.reportPeriodEnd.asOf)
      : guard.reportPeriodEnd;
    if (rp != null && guard.maxAgeDays != null) add('reportPeriod', 'reportPeriodEnd', rp, guard.maxAgeDays);
  }

  // 3) timeEngine.stalenessDays 对照披露/报告期（取最新报告期）
  if (obj && obj.timeEngine && typeof obj.timeEngine === 'object' && obj.timeEngine.stalenessDays != null) {
    const rps = obj.timeEngine.reportPeriods;
    if (rps && typeof rps === 'object') {
      const entries = Object.keys(rps).map(k => rps[k]).filter(x => x && typeof x === 'object');
      let latest = null;
      let latestKey = '';
      for (const e of entries) {
        const key = String(e.periodEnd || e.disclosed || '');
        if (!latest || key > latestKey) { latest = e; latestKey = key; }
      }
      if (latest) {
        add('reportPeriod', latest.label || 'reportPeriod', latest.periodEnd || latest.disclosed, obj.timeEngine.stalenessDays);
      }
    }
  }

  if (!rules.length) return { skipped: true, reason: 'no-explicit-threshold', rules: [], expiredItems: [], overdue: false };
  const expiredItems = rules.filter(r => r.overdue);
  return { skipped: false, rules, expiredItems, overdue: expiredItems.length > 0 };
}

/**
 * 扫描 data/valuation 下 <6位>.json 配置（排除 *.state.json）。只读，不调任何 valuation 模型。
 */
function scanValuationConfigs(dir, opts) {
  const o = opts || {};
  const now = Number.isFinite(Number(o.now)) ? Number(o.now) : Date.now();
  if (!dir) return { ok: false, error: 'VALUATION_DIR_UNREADABLE' };
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return { ok: false, error: 'VALUATION_DIR_UNREADABLE' };
  }
  const files = names.filter(f => /^\d{6}\.json$/.test(f)).sort();
  const checked = [];
  const skipped = [];
  const unparsable = [];
  for (const f of files) {
    const symbol = f.slice(0, 6);
    let obj;
    try {
      obj = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch (e) {
      unparsable.push({ symbol, file: f, error: 'JSON_PARSE_ERROR' });
      continue;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      unparsable.push({ symbol, file: f, error: 'INVALID_CONFIG' });
      continue;
    }
    let ev;
    try {
      ev = evaluateValuationConfig(obj, { symbol, now });
    } catch (e) {
      unparsable.push({ symbol, file: f, error: 'EVAL_FAILED' });
      continue;
    }
    if (ev.skipped) {
      skipped.push({ symbol, file: f, reason: ev.reason });
    } else {
      checked.push({
        symbol,
        file: f,
        ruleCount: ev.rules.length,
        rules: ev.rules,
        expiredItems: ev.expiredItems,
        overdue: ev.overdue,
      });
    }
  }
  return { ok: true, files, checked, skipped, unparsable };
}

/**
 * 扫描 data/ai_cache/*_valuation.json（AI 估值结果缓存）。
 * frozen 不按 TTL 判；ver 不符或非 frozen 超 120 天 → 过期；解析失败归 unparsable（不恢复旧告警）。
 */
function scanValuationOutputs(dir, opts) {
  const o = opts || {};
  const now = Number.isFinite(Number(o.now)) ? Number(o.now) : Date.now();
  if (!dir) return { ok: false, error: 'AI_CACHE_DIR_UNREADABLE' };
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return { ok: false, error: 'AI_CACHE_DIR_UNREADABLE' };
  }
  let cacheConsts;
  try {
    cacheConsts = require('../ai/cache');
  } catch (e) {
    cacheConsts = {};
  }
  const expectedVer = cacheConsts.VALUATION_VER || 'v4';
  const ttlMs = Number.isFinite(Number(cacheConsts.VALUATION_TTL_MS))
    ? Number(cacheConsts.VALUATION_TTL_MS) : 120 * DAY_MS;
  const files = names.filter(f => /_valuation\.json$/i.test(f)).sort();
  const checked = [];
  const skippedFrozen = [];
  const unparsable = [];
  for (const f of files) {
    const stem = f.replace(/\.json$/i, '');
    let obj;
    try {
      obj = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch (e) {
      unparsable.push({ stem, file: f, error: 'JSON_PARSE_ERROR' });
      continue;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      unparsable.push({ stem, file: f, error: 'INVALID_CACHE' });
      continue;
    }
    if (obj.frozen === true) {
      skippedFrozen.push({ stem, reason: 'frozen' });
      checked.push({ stem, file: f, expired: false, frozen: true, reason: 'frozen', ageDays: null });
      continue;
    }
    const ver = obj.ver != null ? String(obj.ver) : '';
    const t = generatedAtOf(obj);
    const ageMs = t == null ? null : now - t;
    const ageDays = ageMs == null ? null : Math.floor(ageMs / DAY_MS);
    if (ver !== String(expectedVer)) {
      checked.push({ stem, file: f, expired: true, frozen: false, reason: 'version-mismatch', ver, expectedVer, ageDays });
      continue;
    }
    if (ageMs == null || !Number.isFinite(ageMs)) {
      checked.push({ stem, file: f, expired: true, frozen: false, reason: 'no-date', ver, ageDays: null });
      continue;
    }
    if (ageMs >= ttlMs) {
      checked.push({ stem, file: f, expired: true, frozen: false, reason: 'ttl-expired', ver, ageDays, maxAgeDays: Math.round(ttlMs / DAY_MS) });
      continue;
    }
    checked.push({ stem, file: f, expired: false, frozen: false, reason: 'within-ttl', ver, ageDays });
  }
  return {
    ok: true,
    files,
    checked,
    skippedFrozen,
    unparsable,
    expectedVer,
    ttlMs,
    maxAgeDays: Math.round(ttlMs / DAY_MS),
  };
}

module.exports = {
  policyKeyOf,
  scanCacheDir,
  evaluateValuationConfig,
  scanValuationConfigs,
  scanValuationOutputs,
  naturalAgeDays,
  _private: { parseDateOnly, beijingToday },
};