/**
 * [第104条] 运行健康汇聚层 · 只读采集器（七业务来源类 + collector 自检）
 * ----------------------------------------------------------------------------
 * 每个采集器只返回本次**权威完整观测**到的 observations / resolvedIds：
 *   - pending / stale / 未定稿 / ledger 缺失坏 / 日志不可读 / 配置跳过 → 不把旧 open 判恢复；
 *   - 采集器抛错由 index.js 兜底生成 collector:<name>（旧 open 保留）。
 * 全部只读；不调用 valuation.run()、不调 LLM、不发外网、不写 data/health 以外文件（采集器本身不写盘）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { localDate } = require('../localDate');
const { TRACKED_SOURCES, evaluateHealth } = require('../hotTopicsWeekly/sourceHealth');
const freshness = require('./freshness');

const FAST_COLLECTORS = ['channel', 'arrival', 'request_anomaly', 'global_error'];
const SLOW_COLLECTORS = ['source_health', 'cache_expiry', 'valuation_expiry'];
const ALL_COLLECTORS = ['channel', 'arrival', 'source_health', 'cache_expiry', 'valuation_expiry', 'request_anomaly', 'global_error'];
const MAX_DETAIL_CHARS = 500;
const MAX_BAD_ERROR_LINES = 50;

function truncate(s, n) {
  const str = String(s == null ? '' : s);
  return str.length > n ? str.slice(0, n) : str;
}

/**
 * 文本清洗（供所有 detail/title 与错误使用）：
 * 先去堆栈/去 query/脱敏 token·apiKey·Bearer·sk，再清绝对路径，最后截断。
 * 不宽泛抹普通 "key" 词；不输出换行/竖线堆栈。
 */
function sanitizeText(input, max) {
  let s = String(input == null ? '' : input);
  s = s.replace(/\r?\n/g, ' ');
  // 服务端 error.log 的堆栈用 " | " 拼接：只保留第一段
  const pipe = s.indexOf(' | ');
  if (pipe >= 0) s = s.slice(0, pipe);
  // 常见 JS 堆栈片段（无 " | " 时也尽量裁掉）
  s = s.replace(/\s+at\s+(?:async\s+)?[^\s]+(?::\d+:\d+)?.*$/i, '');
  // 去 query（?token=... / ?apiKey=... 等整段）
  s = s.replace(/\?[^\s"'<>]+/g, '');
  // 脱敏：token= / api_key= / apiKey= / accessKey= / secret= / password= / Bearer xxx / sk-xxxx
  s = s.replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]');
  s = s.replace(/\b(api[_-]?key|access[_-]?key|secret|password|token)["']?\s*[=:]\s*["']?[^\s,;&}"']+/gi, '$1=[REDACTED]');
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  // 绝对路径（Windows 盘符 / UNC / 常见 Unix 用户或系统目录）
  s = s.replace(/\b[A-Za-z]:\\[^\r\n|]*/g, '<path>');
  s = s.replace(/\\\\[^\s"'<>|]+/g, '<path>');
  s = s.replace(/(?:^|\s)\/(?:home|Users|root|tmp|var|private|opt|usr|etc|mnt)\/[^\s"'<>)]+/g, ' <path>');
  s = s.replace(/\s+/g, ' ').trim();
  return truncate(s, max == null ? MAX_DETAIL_CHARS : max);
}

function sanitizeError(err) {
  const raw = err && err.message ? err.message : (typeof err === 'string' ? err : String(err || 'COLLECTOR_ERROR'));
  const clean = sanitizeText(raw, 200);
  return clean || 'COLLECTOR_ERROR';
}

function nowOf(ctx) {
  return Number.isFinite(Number(ctx && ctx.now)) ? Number(ctx.now) : Date.now();
}

function readJsonFileSafe(file) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: false, missing: true, error: 'MISSING' };
    if (e instanceof SyntaxError) return { ok: false, missing: false, error: 'JSON_PARSE_ERROR' };
    return { ok: false, missing: false, error: 'READ_FAILED' };
  }
}

function sortedStrings(v) {
  return [...new Set(v.filter(x => typeof x === 'string' && x))].sort();
}

function probeFirstSeenMap(incidents) {
  const map = {};
  for (const inc of incidents) {
    const j = inc.data || {};
    const ts = Date.parse(j.startedAt);
    if (!Number.isFinite(ts)) continue;
    const chs = Array.isArray(j.channels) ? j.channels : [];
    for (const k of chs) {
      if (!k) continue;
      const iso = new Date(ts).toISOString();
      if (!map[k] || ts < Date.parse(map[k])) map[k] = iso;
    }
  }
  return map;
}

function readIncidents(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw new Error('INCIDENTS_DIR_UNREADABLE');
  }
  const out = [];
  for (const f of names.filter(x => /\.json$/i.test(x)).sort()) {
    const base = f.replace(/\.json$/i, '');
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch (e) {
      throw new Error('INCIDENT_ARCHIVE_UNREADABLE');
    }
    if (!data || typeof data !== 'object') throw new Error('INCIDENT_ARCHIVE_INVALID');
    out.push({ base, file: f, data });
  }
  return out;
}

// ---------------- 1) channel（当前探针 + 磁盘未闭合事故档案） ----------------
function collectChannel(ctx) {
  const now = nowOf(ctx);
  const nowIso = new Date(now).toISOString();
  let snap = ctx.channelSnapshot;
  if (!snap) snap = require('../channelHealth').snapshot();
  if (!Array.isArray(snap)) throw new Error('CHANNEL_SNAPSHOT_INVALID');
  const incidents = readIncidents(ctx.dirs.incidentsDir);
  const firstSeenByKey = probeFirstSeenMap(incidents);
  const levelByKey = {};
  const observations = [];
  const resolvedIds = [];
  for (const c of snap) {
    if (!c || !c.key) throw new Error('CHANNEL_SNAPSHOT_INVALID');
    levelByKey[c.key] = c.level || 'yellow';
    const label = sanitizeText(c.label || c.key, 60);
    const reason = sanitizeText(c.reason || '', 80);
    if (c.level === 'red') {
      observations.push({
        id: 'channel:' + c.key,
        category: 'channel',
        source: 'channelHealth',
        severity: 'high',
        title: `${label} 通道故障`,
        detail: `探针 red，原因 ${reason || 'unknown'}，连续失败 ${Number(c.consecutiveFail) || 0} 次`,
        firstSeenAt: firstSeenByKey[c.key] || nowIso,
        meta: { key: c.key, level: 'red', reason: reason || 'unknown', consecutiveFail: Number(c.consecutiveFail) || 0, lastMs: c.lastMs == null ? null : Number(c.lastMs) },
      });
    } else if (c.level === 'yellow' && c.reason !== 'pending') {
      observations.push({
        id: 'channel:' + c.key,
        category: 'channel',
        source: 'channelHealth',
        severity: 'low',
        title: `${label} 通道异常待观察`,
        detail: `探针 yellow，原因 ${reason || 'unknown'}，连续失败 ${Number(c.consecutiveFail) || 0} 次`,
        firstSeenAt: firstSeenByKey[c.key] || nowIso,
        meta: { key: c.key, level: 'yellow', reason: reason || 'unknown', consecutiveFail: Number(c.consecutiveFail) || 0 },
      });
    } else if (c.level === 'green') {
      resolvedIds.push('channel:' + c.key);
    }
    // pending（含 yellow+pending）及未知 level：忽略，不新开也不恢复
  }

  const unclosed = new Set();
  for (const inc of incidents) {
    const j = inc.data;
    const id = 'channel_incident:' + inc.base;
    const drill = j.drill === true;
    const recoveredAt = j.recoveredAt;
    if (drill || recoveredAt) continue; // 演练/已恢复：不建新告警，允许清旧 open
    unclosed.add(id);
    const channels = Array.isArray(j.channels) ? j.channels.filter(x => typeof x === 'string') : [];
    const anyRed = channels.some(k => levelByKey[k] === 'red');
    const startedMs = Date.parse(j.startedAt);
    const startedIso = Number.isFinite(startedMs) ? new Date(startedMs).toISOString() : null;
    const ageDays = startedMs ? Math.max(0, Math.floor((now - startedMs) / 86400000)) : null;
    const probeDesc = channels.map(k => `${k}=${levelByKey[k] || 'absent'}`).join(',') || 'none';
    observations.push({
      id,
      category: 'channel',
      source: 'incidents',
      severity: anyRed ? 'high' : 'medium',
      title: anyRed ? `通道事故档案未闭合：${inc.base}` : `未闭合事故档案与当前探针不一致：${inc.base}`,
      detail: `未闭合非演练档案 startedAt=${startedIso || 'unknown'}，channels=${channels.join(',') || 'none'}，档案年龄=${ageDays == null ? 'unknown' : ageDays + ' 天'}，当前探针=${probeDesc}`,
      firstSeenAt: startedIso || nowIso,
      meta: { file: inc.base, startedAt: startedIso, channels, ageDays, probeMismatch: !anyRed, drill: false },
    });
  }
  // recovered / drill / 已移除的旧档案 → 可恢复（不能因探针 green 自动清当前未闭合档案）
  for (const a of (ctx.existingAlerts || [])) {
    if (!a || !a.id || a.status !== 'open') continue;
    if (/^channel_incident:/.test(a.id) && !unclosed.has(a.id)) resolvedIds.push(a.id);
  }
  return { ok: true, observations, resolvedIds };
}

// ---------------- 2) arrival（数据到位，按 alertDetail 分表） ----------------
function collectArrival(ctx) {
  const now = nowOf(ctx);
  let snap = ctx.arrivalSnapshot;
  if (!snap) snap = require('../dataArrival').snapshot({ now: new Date(now) });
  if (!snap || typeof snap !== 'object') throw new Error('ARRIVAL_SNAPSHOT_INVALID');
  const observations = [];
  const resolvedIds = [];
  if (snap.stale) {
    observations.push({
      id: 'arrival:check',
      category: 'arrival',
      source: 'dataArrival',
      severity: 'medium',
      title: '数据到位状态无法判定',
      detail: `snapshot.stale=true：${sanitizeText(snap.reason || 'UNKNOWN', 160)}；保留旧表告警不做恢复`,
      meta: { stale: true, reason: sanitizeText(snap.reason || 'UNKNOWN', 120) },
    });
    return { ok: true, observations, resolvedIds };
  }
  // 完整快照（stale=false）才能恢复 arrival:check
  resolvedIds.push('arrival:check');
  const finalized = snap.finalized === true;
  const alertDetail = (snap.alertDetail && typeof snap.alertDetail === 'object') ? snap.alertDetail : {};
  const tables = [
    ['dailyBars', 'arrival:daily_bars', '日线行情'],
    ['capitalFlow', 'arrival:capital_flow', '资金流'],
  ];
  if (finalized) {
    for (const [key, id, label] of tables) {
      const flag = alertDetail[key];
      if (flag === true) {
        const t = snap[key] || {};
        observations.push({
          id,
          category: 'arrival',
          source: 'dataArrival',
          severity: 'high',
          title: `数据到位异常：${label}`,
          detail: `${label} 应到位日 ${snap.dueDate || 'unknown'} 缺失 ${Number(t.missingTotal) || 0} 只（全表缺失合计 ${Number(snap.totalMissing) || 0}），已过 15:40 定稿线`,
          meta: { table: key, dueDate: snap.dueDate || null, missingTotal: Number(t.missingTotal) || 0, totalMissing: Number(snap.totalMissing) || 0, finalized: true },
        });
      } else if (flag === false) {
        resolvedIds.push(id);
      }
      // 其他值（null/undefined）= 无法判，不新开也不恢复
    }
  }
  return { ok: true, observations, resolvedIds };
}

// ---------------- 3) source_health（只读台账 + 纯 evaluateHealth） ----------------
function collectSourceHealth(ctx) {
  const now = nowOf(ctx);
  const nowIso = new Date(now).toISOString();
  const today = localDate(new Date(now));
  const loaded = readJsonFileSafe(ctx.dirs.sourceHealthFile);
  const observations = [];
  const resolvedIds = [];
  const badLedger = (reason, extra) => {
    observations.push({
      id: 'source_health:ledger',
      category: 'source_health',
      source: 'source-health.json',
      severity: 'medium',
      title: '源健康台账缺失、损坏或过期',
      detail: `${reason}；保留旧源级告警不做恢复`,
      meta: Object.assign({ reason }, extra || {}),
    });
    return { ok: true, observations, resolvedIds };
  };
  if (!loaded.ok) {
    return badLedger(loaded.missing ? '源健康台账文件缺失' : (loaded.error === 'JSON_PARSE_ERROR' ? '源健康台账 JSON 解析失败' : '源健康台账不可读'));
  }
  const ledger = loaded.value;
  if (!ledger || typeof ledger !== 'object' || !ledger.days || typeof ledger.days !== 'object' || Array.isArray(ledger.days)) {
    return badLedger('源健康台账 schema 不合法');
  }
  const dateCandidates = [];
  if (ledger.updatedAt) {
    const m = String(ledger.updatedAt).match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) dateCandidates.push(m[1]);
  }
  for (const d of Object.keys(ledger.days)) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) dateCandidates.push(d);
  }
  dateCandidates.sort();
  const latest = dateCandidates.length ? dateCandidates[dateCandidates.length - 1] : null;
  const gap = latest && today ? Math.round((Date.parse(today + 'T00:00:00Z') - Date.parse(latest + 'T00:00:00Z')) / 86400000) : null;
  if (!latest || gap == null || gap > 2) {
    return badLedger('源健康台账最后更新超过北京自然日 2 天', { latest, gapDays: gap, today });
  }
  resolvedIds.push('source_health:ledger');
  const ev = evaluateHealth(ledger, today, { failStreakAlert: ledger.failStreakAlert });
  for (const src of TRACKED_SOURCES) {
    const streak = Number(ev.streaks[src]) || 0;
    const id = 'source_health:' + src;
    if (streak >= 7) {
      observations.push({
        id,
        category: 'source_health',
        source: src,
        severity: 'high',
        title: `舆情源连续不可用：${src}`,
        detail: `${src} 连续 ${streak} 天非 ok（阈值 ≥3 中 / ≥7 高），台账最新 ${latest}，当日状态 ${ev.snapshot[src] || 'unknown'}`,
        meta: { source: src, streak, status: ev.snapshot[src] || 'unknown', latest },
      });
    } else if (streak >= 3) {
      observations.push({
        id,
        category: 'source_health',
        source: src,
        severity: 'medium',
        title: `舆情源连续不可用：${src}`,
        detail: `${src} 连续 ${streak} 天非 ok（阈值 ≥3 中 / ≥7 高），台账最新 ${latest}，当日状态 ${ev.snapshot[src] || 'unknown'}`,
        meta: { source: src, streak, status: ev.snapshot[src] || 'unknown', latest },
      });
    } else {
      resolvedIds.push(id);
    }
  }
  return {
    ok: true,
    observations,
    resolvedIds,
    statePatch: { sourceHealthScan: { today, latest, gapDays: gap, streaks: ev.streaks, at: nowIso } },
  };
}

// ---------------- 4) cache_expiry（共享 FRESHNESS_POLICY 按策略聚合） ----------------
function collectCacheExpiry(ctx) {
  const now = nowOf(ctx);
  const scan = freshness.scanCacheDir(ctx.dirs.aiCacheDir, { now });
  if (!scan.ok) throw new Error(scan.error || 'CACHE_DIR_UNREADABLE');
  const observations = [];
  const resolvedIds = [];
  const keys = Object.keys(scan.byPolicy).sort();
  for (const key of keys) {
    const b = scan.byPolicy[key];
    const id = 'cache_expiry:' + key;
    if (b.expired > 0) {
      observations.push({
        id,
        category: 'cache_expiry',
        source: key,
        severity: 'medium',
        title: `AI 缓存过期：${b.label || key}`,
        detail: `策略 ${key}：过期 ${b.expired}/${b.total}，最老 ${Math.max(0, Number(b.maxExpiredAgeDays) || 0)} 天（上限 ${b.maxAgeDays} 天），前5：${b.oldestFiles.slice(0, 5).join(', ') || '-'}`.slice(0, MAX_DETAIL_CHARS),
        meta: { policyKey: key, expired: b.expired, total: b.total, maxExpiredAgeDays: Number(b.maxExpiredAgeDays) || 0, maxAgeDays: b.maxAgeDays, oldestFiles: b.oldestFiles.slice(0, 5) },
      });
    } else {
      resolvedIds.push(id);
    }
  }
  // 目录完整可读且某策略当前 0 过期（含该策略文件已全部移除）→ 可恢复旧策略告警
  for (const key of Object.keys(require('../ai/freshness').FRESHNESS_POLICY)) {
    if (!scan.byPolicy[key]) resolvedIds.push('cache_expiry:' + key);
  }
  if (scan.unparsable.length > 0) {
    const names = scan.unparsable.slice(0, 5).map(x => x.file);
    observations.push({
      id: 'cache_expiry:unparsable',
      category: 'cache_expiry',
      source: 'ai_cache',
      severity: 'medium',
      title: 'AI 缓存存在无法解析的 JSON 文件',
      detail: `共 ${scan.unparsable.length} 个缓存文件解析失败（前5：${names.join(', ') || '-'}）`,
      meta: { count: scan.unparsable.length, files: names },
    });
  } else {
    resolvedIds.push('cache_expiry:unparsable');
  }
  return {
    ok: true,
    observations,
    resolvedIds,
    statePatch: {
      cacheScan: {
        totalFiles: scan.totalFiles,
        exempt: scan.exempt.length,
        legacy: scan.legacy.length,
        unparsable: scan.unparsable.length,
        valuationExcluded: scan.valuationFiles.length,
        exemptFiles: scan.exempt.slice(0, 100),
        legacyFiles: scan.legacy.slice(0, 100),
        at: new Date(now).toISOString(),
      },
    },
  };
}

// ---------------- 5) valuation_expiry（A 配置显式阈值 + B AI 估值结果缓存） ----------------
function collectValuationExpiry(ctx) {
  const now = nowOf(ctx);
  const nowIso = new Date(now).toISOString();
  const cfg = freshness.scanValuationConfigs(ctx.dirs.valuationDir, { now });
  if (!cfg.ok) throw new Error(cfg.error || 'VALUATION_DIR_UNREADABLE');
  const out = freshness.scanValuationOutputs(ctx.dirs.aiCacheDir, { now });
  if (!out.ok) throw new Error(out.error || 'AI_CACHE_DIR_UNREADABLE');
  const observations = [];
  const resolvedIds = [];

  // A：配置
  for (const c of cfg.checked) {
    const id = `valuation_expiry:${c.symbol}:config`;
    if (c.overdue) {
      const shown = c.expiredItems.slice(0, 3).map(x => `${x.label}(${x.ageDays}天>${x.maxAgeDays}天)`).join('；');
      observations.push({
        id,
        category: 'valuation_expiry',
        source: c.symbol,
        severity: 'medium',
        title: `估值配置显式阈值超龄：${c.symbol}`,
        detail: `显式阈值命中 ${c.expiredItems.length} 项超龄：${shown}${c.expiredItems.length > 3 ? ' 等' : ''}`.slice(0, MAX_DETAIL_CHARS),
        meta: {
          symbol: c.symbol,
          part: 'config',
          expiredItems: c.expiredItems.slice(0, 10).map(x => ({ kind: x.kind, label: x.label, asOf: x.asOf, ageDays: x.ageDays, maxAgeDays: x.maxAgeDays })),
        },
      });
    } else {
      resolvedIds.push(id);
    }
  }
  const skipMap = {};
  for (const s of cfg.skipped) skipMap[s.symbol] = { reason: s.reason };
  // skipped 不观测、不恢复旧告警；unparsable 同样不恢复
  const cfgUnparsable = new Set(cfg.unparsable.map(x => x.symbol));

  // B：AI 估值结果缓存
  const currentStems = new Set(out.files.map(f => f.replace(/\.json$/i, '')));
  for (const c of out.checked) {
    const id = `valuation_expiry:${c.stem}:cache`;
    if (c.expired) {
      let reasonText = '已过期';
      if (c.reason === 'version-mismatch') reasonText = `版本 ${c.ver || 'unknown'} 与当前 ${c.expectedVer} 不符`;
      else if (c.reason === 'ttl-expired') reasonText = `生成已 ${c.ageDays} 天，超过 ${c.maxAgeDays} 天上限`;
      else if (c.reason === 'no-date') reasonText = '缓存无有效生成时间';
      observations.push({
        id,
        category: 'valuation_expiry',
        source: c.stem,
        severity: 'medium',
        title: `AI 估值结果缓存失效：${c.stem}`,
        detail: `${c.stem}：${reasonText}${c.frozen ? '（frozen 不按TTL）' : ''}`,
        meta: { stem: c.stem, part: 'cache', reason: c.reason, ver: c.ver || null, expectedVer: c.expectedVer || null, ageDays: c.ageDays == null ? null : c.ageDays, maxAgeDays: c.maxAgeDays || null, frozen: !!c.frozen },
      });
    } else {
      resolvedIds.push(id);
    }
  }
  // 已移除的输出缓存文件（整目录扫描成功且文件不在当前集合）→ 恢复；读失败/坏 JSON 不恢复
  for (const a of (ctx.existingAlerts || [])) {
    if (!a || a.status !== 'open' || !a.id) continue;
    const m = a.id.match(/^valuation_expiry:([^:]+):cache$/);
    if (m && !currentStems.has(m[1])) resolvedIds.push(a.id);
  }

  return {
    ok: true,
    observations,
    resolvedIds: [...new Set(resolvedIds)],
    statePatch: {
      lastSkip: { valuation: skipMap },
      valuationScan: {
        at: nowIso,
        configsChecked: cfg.checked.length,
        configsSkipped: cfg.skipped.length,
        configsUnparsable: cfg.unparsable.length,
        outputsChecked: out.checked.length,
        outputsFrozen: out.skippedFrozen.length,
        outputsUnparsable: out.unparsable.length,
        expectedVer: out.expectedVer,
      },
    },
  };
}

// ---------------- 6) request_anomaly（HTTP 请求 24h + 日志写失败单调计数） ----------------
function collectRequestAnomaly(ctx) {
  const now = nowOf(ctx);
  let agg;
  if (ctx.aggregateRecent) agg = ctx.aggregateRecent(1, { now });
  else agg = require('../requestLogger').aggregateRecent(1, { now, logsDir: ctx.dirs.logsDir });
  if (!agg || agg.unknown) {
    throw new Error('REQUEST_LOG_UNKNOWN:' + ((agg && agg.reason) || 'unknown'));
  }
  const observations = [];
  const resolvedIds = [];
  const total = Number(agg.totalCalls) || 0;
  const errors = Number(agg.errorCount) || 0;
  const rate = total > 0 ? (errors / total) * 100 : 0;
  const baseOk = total >= 50;
  const high = baseOk && (((rate > 8) && errors >= 20) || errors >= 100);
  const medium = baseOk && rate > 2 && errors >= 20;
  const id = 'request_anomaly:error_rate';
  if (high || medium) {
    observations.push({
      id,
      category: 'request_anomaly',
      source: 'requestLogger',
      severity: high ? 'high' : 'medium',
      title: '近24小时 HTTP 请求异常率升高',
      detail: `24h 请求 ${total} 次，状态码≥400 ${errors} 次（${rate.toFixed(2)}%）；aborted ${Number(agg.aborted) || 0}、degraded ${Number(agg.degraded) || 0} 仅透明不计入异常`,
      meta: {
        totalCalls: total,
        errorCount: errors,
        errorRate: Math.round(rate * 100) / 100,
        aborted: Number(agg.aborted) || 0,
        degraded: Number(agg.degraded) || 0,
        jobCalls: Number(agg.jobCalls) || 0,
        windowStart: agg.windowStart,
        windowEnd: agg.windowEnd,
      },
    });
  } else {
    resolvedIds.push(id);
  }

  let wf;
  if (Object.prototype.hasOwnProperty.call(ctx, 'writeFailures') && ctx.writeFailures != null) wf = Number(ctx.writeFailures) || 0;
  else wf = Number(require('../requestLogger').getWriteFailures()) || 0;
  const wfId = 'request_anomaly:log_write_failure';
  if (wf > 0) {
    observations.push({
      id: wfId,
      category: 'request_anomaly',
      source: 'requestLogger',
      severity: 'medium',
      title: '请求日志写入失败（进程生命周期计数>0）',
      detail: `since_process_start 窗口内 writeFailures=${wf}；该计数进程生命周期内单调递增，仅计数归零后恢复`,
      meta: { writeFailures: wf, window: 'since_process_start' },
    });
  } else {
    resolvedIds.push(wfId);
  }

  return {
    ok: true,
    observations,
    resolvedIds,
    statePatch: {
      requestScan: {
        at: new Date(now).toISOString(),
        totalCalls: total,
        errorCount: errors,
        errorRate: Math.round(rate * 100) / 100,
        aborted: Number(agg.aborted) || 0,
        degraded: Number(agg.degraded) || 0,
        jobCalls: Number(agg.jobCalls) || 0,
        parseErrors: Number(agg.parseErrors) || 0,
        files: Number(agg.files) || 0,
      },
    },
  };
}

// ---------------- 7) global_error（只读 error.log 与 24h 内 error.*.log） ----------------
function parseGlobalErrorLine(line) {
  const s = String(line || '').trim();
  if (!s) return { skip: 'empty' };
  const m = s.match(/^\[([^\]]+)\]\s*(.*)$/);
  if (!m) return { bad: true };
  const ts = Date.parse(m[1]);
  if (!Number.isFinite(ts)) return { bad: true };
  const rest = m[2];
  const tm = rest.match(/^(?:\[(global-error|unhandledRejection)\]|(global-error|unhandledRejection)\b)\s*(.*)$/);
  if (!tm) return { skip: 'other-tag' };
  const tag = tm[1] || tm[2];
  const messageRaw = tm[3] || '';
  return { ts, tag, messageRaw };
}

function collectGlobalError(ctx) {
  const now = nowOf(ctx);
  const windowStart = now - 24 * 3600 * 1000;
  const dir = ctx.dirs.logsDir;
  const observations = [];
  const resolvedIds = [];
  let names = [];
  try {
    if (fs.existsSync(dir)) {
      const all = fs.readdirSync(dir);
      names = all.filter(f => {
        if (f === 'error.log') return true;
        if (!/^error\..*\.log$/.test(f)) return false;
        try {
          return fs.statSync(path.join(dir, f)).mtimeMs >= windowStart;
        } catch (e) {
          throw e;
        }
      }).sort();
    }
  } catch (e) {
    throw new Error('ERROR_LOG_DIR_UNREADABLE');
  }

  const sigs = new Map();
  let lines = 0;
  let parseErrors = 0;
  for (const f of names) {
    let raw;
    try {
      raw = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch (e) {
      throw new Error('ERROR_LOG_READ_FAILED');
    }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      lines++;
      const p = parseGlobalErrorLine(line);
      if (p.bad) { parseErrors++; continue; }
      if (p.skip) continue;
      if (p.ts < windowStart || p.ts > now) continue;
      const clean = sanitizeText(p.messageRaw, 200);
      const sig = crypto.createHash('sha1').update(clean.slice(0, 80)).digest('hex').slice(0, 8);
      const id = `global_error:${p.tag}:${sig}`;
      const prev = sigs.get(id);
      if (!prev) {
        sigs.set(id, { id, tag: p.tag, sig, message: clean, count: 1, firstTs: p.ts, lastTs: p.ts });
      } else {
        prev.count += 1;
        prev.firstTs = Math.min(prev.firstTs, p.ts);
        prev.lastTs = Math.max(prev.lastTs, p.ts);
        prev.message = clean;
      }
    }
  }
  if (parseErrors > MAX_BAD_ERROR_LINES) {
    throw new Error('ERROR_LOG_TOO_MANY_BAD_LINES');
  }

  for (const v of sigs.values()) {
    observations.push({
      id: v.id,
      category: 'global_error',
      source: 'error.log',
      severity: 'high',
      title: `全局错误：[${v.tag}]`,
      detail: `24h 内出现 ${v.count} 次，最近 ${new Date(v.lastTs).toISOString()}，tag=${v.tag}：${v.message}`.slice(0, 450),
      firstSeenAt: new Date(v.firstTs).toISOString(),
      meta: { tag: v.tag, signature: v.sig, count: v.count, firstAt: new Date(v.firstTs).toISOString(), lastAt: new Date(v.lastTs).toISOString() },
    });
  }
  // 完整读取了窗口内存在的日志（且坏行未超阈值）：窗口内不再出现的旧签名可恢复
  for (const a of (ctx.existingAlerts || [])) {
    if (!a || a.status !== 'open' || !a.id) continue;
    if (/^global_error:/.test(a.id) && !sigs.has(a.id)) resolvedIds.push(a.id);
  }
  return {
    ok: true,
    observations,
    resolvedIds,
    statePatch: {
      globalErrorScan: {
        at: new Date(now).toISOString(),
        filesRead: names.length,
        lines,
        parseErrors,
        signatures: sigs.size,
        windowStart: new Date(windowStart).toISOString(),
      },
    },
  };
}

const COLLECTOR_FUNCS = {
  channel: collectChannel,
  arrival: collectArrival,
  source_health: collectSourceHealth,
  cache_expiry: collectCacheExpiry,
  valuation_expiry: collectValuationExpiry,
  request_anomaly: collectRequestAnomaly,
  global_error: collectGlobalError,
};

function run(name, ctx) {
  const fn = COLLECTOR_FUNCS[name];
  if (!fn) throw new Error('UNKNOWN_COLLECTOR:' + name);
  return fn(ctx || {});
}

module.exports = {
  FAST_COLLECTORS,
  SLOW_COLLECTORS,
  ALL_COLLECTORS,
  MAX_BAD_ERROR_LINES,
  sanitizeText,
  sanitizeError,
  parseGlobalErrorLine,
  run,
};