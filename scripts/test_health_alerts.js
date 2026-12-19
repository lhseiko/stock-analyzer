#!/usr/bin/env node
/**
 * [第104条] 运行健康汇聚层守卫测试（scripts/test_health_alerts.js）
 * 全部使用系统临时目录夹具，零外网、零 LLM、不写真实 data/health，不调用 valuation.run()。
 * 覆盖 A1–A12 核心契约：生命周期/恢复合同/估值显式阈值/请求与全局错误/原子写/上限/调度/API/页面/版本。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const index = require('../lib/healthAlerts');
const collectors = require('../lib/healthAlerts/collectors');
const freshness = require('../lib/healthAlerts/freshness');
const scheduler = require('../lib/healthAlerts/scheduler');
const requestLogger = require('../lib/requestLogger');
const sourceHealth = require('../lib/hotTopicsWeekly/sourceHealth');
const cacheConsts = require('../lib/ai/cache');

let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failures.push({ name, error: e && e.stack ? e.stack : String(e) }); console.log('  ✗ ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}
async function checkAsync(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failures.push({ name, error: e && e.stack ? e.stack : String(e) }); console.log('  ✗ ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}
function section(t) { console.log('\n[' + t + ']'); }

function mkScenario(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ha104-' + (prefix || 'x') + '-'));
  const dirs = {
    incidentsDir: path.join(root, 'incidents'),
    hotTopicsDir: path.join(root, 'hotTopics'),
    sourceHealthFile: path.join(root, 'hotTopics', 'source-health.json'),
    aiCacheDir: path.join(root, 'ai_cache'),
    valuationDir: path.join(root, 'valuation'),
    logsDir: path.join(root, 'logs'),
    healthDir: path.join(root, 'health'),
  };
  for (const d of [dirs.incidentsDir, dirs.hotTopicsDir, dirs.aiCacheDir, dirs.valuationDir, dirs.logsDir, dirs.healthDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return { root, dirs, cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) {} } };
}
function writeJson(file, obj) { fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8'); }
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function quietOverrides(only, extra) {
  const map = {};
  for (const n of collectors.ALL_COLLECTORS) {
    if (!only || !only.includes(n)) map[n] = () => ({ ok: true, observations: [], resolvedIds: [] });
  }
  if (extra) Object.assign(map, extra);
  return map;
}
function cleanSnapshots() {
  return {
    channelSnapshot: [{ key: 'kline', label: '腾讯K线', level: 'green', reason: 'ok', consecutiveFail: 0 }],
    arrivalSnapshot: { stale: false, finalized: true, dueDate: '2026-12-19', totalMissing: 0, dailyBars: { missingTotal: 0 }, capitalFlow: { missingTotal: 0 }, alertDetail: { dailyBars: false, capitalFlow: false } },
  };
}
function runQuiet(s, opts) {
  const o = opts || {};
  return index.runOnce(Object.assign({
    healthDir: s.dirs.healthDir,
    dirs: s.dirs,
    collectors: quietOverrides(),
  }, cleanSnapshots(), o));
}
function seedAlerts(s, alerts) {
  const nowIso = new Date(Date.now()).toISOString();
  const doc = { version: 1, updatedAt: nowIso, lastRunAt: nowIso, lastSlowRunAt: nowIso, alerts };
  const st = { version: 1, lastRunAt: nowIso, lastSlowRunAt: nowIso, collectors: {}, lastSkip: { valuation: {} }, cleanup: { at: null, removedCount: 0, remaining: alerts.length }, overflowCounts: {} };
  writeJson(path.join(s.dirs.healthDir, 'alerts.json'), doc);
  writeJson(path.join(s.dirs.healthDir, 'state.json'), st);
  return { doc, st };
}
function sha256File(f) { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); }

(async function main() {
  // ---------- T1 sourceHealth evaluateHealth 与 updateHealth 同口径 ----------
  section('A5 sourceHealth evaluateHealth');
  check('evaluateHealth 纯函数不改 ledger，且与 updateHealth 输出一致', () => {
    const base = {
      version: 1, failStreakAlert: 3, updatedAt: '2026-12-19',
      days: {
        '2026-12-17': { news: 'error', guba: 'ok', gubaEm: 'error', market: 'ok', xq: 'ok' },
        '2026-12-18': { news: 'error', guba: 'ok', gubaEm: 'error', market: 'ok', xq: 'ok' },
      },
    };
    const before = JSON.stringify(base);
    const ev = sourceHealth.evaluateHealth(base, '2026-12-19', { failStreakAlert: 3 });
    assert.strictEqual(JSON.stringify(base), before, 'evaluateHealth 不得修改 ledger');
    const src = { news: 'error', guba: 'ok', gubaEm: 'error', market: 'ok', xq: 'error' };
    const upd = sourceHealth.updateHealth(JSON.parse(before), '2026-12-19', src, { failStreakAlert: 3 });
    const ev2 = sourceHealth.evaluateHealth(upd.ledger, '2026-12-19', { failStreakAlert: 3 });
    assert.deepStrictEqual(upd.health, ev2, 'updateHealth.health 必须与 evaluateHealth 一致');
    assert.strictEqual(upd.health.streaks.news, 3);
    assert.strictEqual(upd.health.streaks.gubaEm, 3);
    assert.strictEqual(upd.health.streaks.xq, 1);
    assert.strictEqual(upd.health.alerts.filter(a => a.source === 'news').length, 1);
    assert.strictEqual(ev.streaks.news, 2, 'base 不含今日 12-19，streak 只到 12-18');
  });

  // ---------- T2 freshness 扫描纯函数 ----------
  section('A6 cache/valuation freshness');
  check('显式估值阈值：600909=150、688289=200、000783=reportPeriod+snapshot、603288 skip、item.maxAge 覆盖', () => {
    const s = mkScenario('valcfg');
    try {
      const now = Date.parse('2026-12-19T12:00:00+08:00');
      writeJson(path.join(s.dirs.valuationDir, '600909.json'), { guard: { reportPeriodEnd: '2026-09-30', maxAgeDays: 150 } });
      writeJson(path.join(s.dirs.valuationDir, '688289.json'), { timeEngine: { stalenessDays: 200, reportPeriods: { qLatest: { label: '2026三季报', periodEnd: '2026-09-30', disclosed: '2026-10-29' }, fyLatest: { periodEnd: '2025-12-31' } } } });
      writeJson(path.join(s.dirs.valuationDir, '000783.json'), { inputs: { guard: { reportPeriodEnd: { value: '2026-06-30' }, maxAgeDays: 180, snapshotMaxAgeDays: 30, snapshots: [{ key: 'industryPB', asOf: '2026-12-18' }, { key: 'lawData', asOf: '2026-10-01' }] } } });
      writeJson(path.join(s.dirs.valuationDir, '603288.json'), { dataAsOf: '动态（全量重算）' });
      writeJson(path.join(s.dirs.valuationDir, '000902.json'), { freshness: { maxAgeDays: 200, items: [{ label: '最新', asOf: '2026-11-01', maxAge: 30 }, { label: '旧年报', asOf: '2026-04-30' }] } });
      const scan = freshness.scanValuationConfigs(s.dirs.valuationDir, { now });
      assert.strictEqual(scan.ok, true);
      const by = {}; scan.checked.forEach(c => { by[c.symbol] = c; });
      assert.strictEqual(by['600909'].overdue, false, '600909 80天 <=150');
      assert.strictEqual(by['688289'].overdue, false, '688289 80天 <=200');
      assert.strictEqual(by['000783'].overdue, true, '000783 快照 79天 >30 应超龄');
      assert.strictEqual(by['000783'].expiredItems[0].kind, 'snapshot');
      assert.strictEqual(by['000902'].overdue, true, '000902 item.maxAge=30 覆盖块 200');
      assert.strictEqual(scan.skipped.length, 1);
      assert.strictEqual(scan.skipped[0].symbol, '603288');
      // 600909 到 2027-03-01 已超过 150 天；688289 到 2027-05-01 已超过 200 天
      const c2 = freshness.scanValuationConfigs(s.dirs.valuationDir, { now: Date.parse('2027-03-01T12:00:00+08:00') });
      const by2 = {}; c2.checked.forEach(c => { by2[c.symbol] = c; });
      assert.strictEqual(by2['600909'].overdue, true);
      const c3 = freshness.scanValuationConfigs(s.dirs.valuationDir, { now: Date.parse('2027-05-01T12:00:00+08:00') });
      const by3 = {}; c3.checked.forEach(c => { by3[c.symbol] = c; });
      assert.strictEqual(by3['688289'].overdue, true);
    } finally { s.cleanup(); }
  });

  check('AI 估值结果缓存：ver 不符 / 非 frozen 超 120 天 → 过期；frozen 不按 TTL 误报', () => {
    const s = mkScenario('valout');
    try {
      const now = Date.parse('2026-12-19T12:00:00Z');
      const ver = cacheConsts.VALUATION_VER;
      writeJson(path.join(s.dirs.aiCacheDir, 'fresh_valuation.json'), { ver, date: new Date(now - 10 * 86400000).toISOString() });
      writeJson(path.join(s.dirs.aiCacheDir, 'old_valuation.json'), { ver, date: new Date(now - 121 * 86400000).toISOString() });
      writeJson(path.join(s.dirs.aiCacheDir, 'badver_valuation.json'), { ver: 'v1', date: new Date(now - 1000).toISOString() });
      writeJson(path.join(s.dirs.aiCacheDir, 'frozen_valuation.json'), { ver: 'v1', date: '2020-01-01T00:00:00Z', frozen: true });
      const out = freshness.scanValuationOutputs(s.dirs.aiCacheDir, { now });
      assert.strictEqual(out.ok, true);
      const by = {}; out.checked.forEach(c => { by[c.stem] = c; });
      assert.strictEqual(by['fresh_valuation'].expired, false);
      assert.strictEqual(by['old_valuation'].expired, true);
      assert.strictEqual(by['old_valuation'].reason, 'ttl-expired');
      assert.strictEqual(by['badver_valuation'].expired, true);
      assert.strictEqual(by['badver_valuation'].reason, 'version-mismatch');
      assert.strictEqual(by['frozen_valuation'].expired, false);
      assert.strictEqual(by['frozen_valuation'].frozen, true);
    } finally { s.cleanup(); }
  });

  check('scanCacheDir：_audit 不计入受审、_valuation 不归 cache_expiry', () => {
    const s = mkScenario('cache');
    try {
      const now = Date.parse('2026-12-19T12:00:00Z');
      writeJson(path.join(s.dirs.aiCacheDir, '_audit.json'), { x: 1 });
      fs.writeFileSync(path.join(s.dirs.aiCacheDir, 'bad_valuation.json'), '{bad', 'utf8');
      writeJson(path.join(s.dirs.aiCacheDir, 'market_overview.json'), { date: new Date(now).toISOString() });
      writeJson(path.join(s.dirs.aiCacheDir, 'a_research.json'), { date: new Date(now - 100 * 86400000).toISOString() });
      writeJson(path.join(s.dirs.aiCacheDir, 'b_research.json'), { date: new Date(now - 95 * 86400000).toISOString() });
      writeJson(path.join(s.dirs.aiCacheDir, 'c_research.json'), { date: new Date(now).toISOString() });
      const scan = freshness.scanCacheDir(s.dirs.aiCacheDir, { now });
      assert.strictEqual(scan.ok, true);
      assert.strictEqual(scan.totalFiles, 5, '_audit.json 不计入');
      assert.strictEqual(scan.byPolicy['ai.research'].total, 3);
      assert.strictEqual(scan.byPolicy['ai.research'].expired, 2);
      assert.ok(scan.valuationFiles.includes('bad_valuation.json'));
      assert.ok(scan.exempt.includes('market_overview.json'));
      assert.strictEqual(scan.unparsable.length, 0, '_valuation 坏 JSON 不归 cache_expiry unparsable');
      assert.strictEqual(freshness.policyKeyOf('_audit.json'), null);
    } finally { s.cleanup(); }
  });

  // ---------- T3 aggregateRecent / 请求异常阈值 ----------
  section('A7 aggregateRecent & request_anomaly');
  check('aggregateRecent 仅 kind=request、精确 24h、job/aborted/degraded/坏行分解', () => {
    const s = mkScenario('req');
    try {
      const now = Date.parse('2026-12-19T12:00:00Z');
      const iso = ms => new Date(now - ms).toISOString();
      const lines18 = [
        JSON.stringify({ ts: iso(25 * 3600000), kind: 'request', method: 'GET', route: '/api/a', status: 500, durationMs: 1 }),
        JSON.stringify({ ts: iso(2 * 3600000), kind: 'request', method: 'GET', route: '/api/b', status: 500, durationMs: 1 }),
      ];
      const lines19 = [
        JSON.stringify({ ts: iso(1 * 3600000), kind: 'request', method: 'GET', route: '/api/c', status: 500, durationMs: 1 }),
        JSON.stringify({ ts: iso(2 * 3600000), kind: 'request', method: 'GET', route: '/api/d', status: 200, durationMs: 1, degraded: true, degradedSources: ['sina'] }),
        JSON.stringify({ ts: iso(3 * 3600000), kind: 'request', method: 'GET', route: '/api/e', status: 0, aborted: true, durationMs: 1 }),
        JSON.stringify({ ts: iso(4 * 3600000), kind: 'request', method: 'GET', route: '/api/f', status: 200, durationMs: 1 }),
        JSON.stringify({ ts: iso(1 * 3600000), kind: 'job', jobId: 'job123', terminal: true }),
        '{not json',
      ];
      fs.writeFileSync(path.join(s.dirs.logsDir, 'requests-20261218.jsonl'), lines18.join('\n') + '\n', 'utf8');
      fs.writeFileSync(path.join(s.dirs.logsDir, 'requests-20261219.jsonl'), lines19.join('\n') + '\n', 'utf8');
      const agg = requestLogger.aggregateRecent(1, { now, logsDir: s.dirs.logsDir });
      assert.strictEqual(agg.unknown, false);
      assert.strictEqual(agg.totalCalls, 5, '精确窗口内 5 条 request（25h 前与 job 不计）');
      assert.strictEqual(agg.errorCount, 2, '仅两条窗口内 500；degraded/aborted 不计');
      assert.strictEqual(agg.aborted, 1);
      assert.strictEqual(agg.degraded, 1);
      assert.strictEqual(agg.jobCalls, 1);
      assert.strictEqual(agg.parseErrors, 1);
      const missing = requestLogger.aggregateRecent(1, { now, logsDir: path.join(s.root, 'no-such-logs') });
      assert.strictEqual(missing.unknown, true, '无日志目录=未知，不得当健康恢复');
    } finally { s.cleanup(); }
  });

  check('request_anomaly 阈值：total>=50、>2%且>=20 medium、>8%且>=20 或 >=100 high；writeFailures 单调', () => {
    const s = mkScenario('reqth');
    try {
      const now = Date.now();
      const mkAgg = (totalCalls, errorCount) => ({ totalCalls, errorCount, errorRate: totalCalls ? Math.round(errorCount / totalCalls * 10000) / 100 : 0, aborted: 0, degraded: 0, windowStart: 'a', windowEnd: 'b', jobCalls: 0, parseErrors: 0, files: 1 });
      const run = (agg, wf) => collectors.run('request_anomaly', { now, dirs: s.dirs, aggregateRecent: () => agg, writeFailures: wf });
      let r = run(mkAgg(1000, 25), 0);
      let er = r.observations.find(o => o.id === 'request_anomaly:error_rate');
      assert.ok(er && er.severity === 'medium', '2.5% & 25 >=20 → medium');
      assert.ok(r.resolvedIds.includes('request_anomaly:log_write_failure'));
      r = run(mkAgg(1000, 85), 0);
      er = r.observations.find(o => o.id === 'request_anomaly:error_rate');
      assert.ok(er && er.severity === 'high', '8.5% >8 & >=20 → high');
      r = run(mkAgg(1000, 20), 0);
      assert.ok(!r.observations.find(o => o.id === 'request_anomaly:error_rate'), '恰好2%不触发（严格 >2%）');
      assert.ok(r.resolvedIds.includes('request_anomaly:error_rate'));
      r = run(mkAgg(49, 49), 0);
      assert.ok(!r.observations.find(o => o.id === 'request_anomaly:error_rate'), 'total<50 不触发');
      r = run(mkAgg(10000, 100), 0);
      er = r.observations.find(o => o.id === 'request_anomaly:error_rate');
      assert.ok(er && er.severity === 'high', 'errorCount>=100 → high');
      r = run(mkAgg(100, 0), 3);
      const wfObs = r.observations.find(o => o.id === 'request_anomaly:log_write_failure');
      assert.ok(wfObs && wfObs.severity === 'medium' && wfObs.detail.includes('since_process_start'));
      r = run(mkAgg(100, 0), 0);
      assert.ok(r.resolvedIds.includes('request_anomaly:log_write_failure'), '计数归零才恢复');
    } finally { s.cleanup(); }
  });

  // ---------- T4 global_error 清洗 ----------
  section('A7 global_error 清洗/签名');
  check('error.log 缺失=无；坏行计数；token/apiKey/Bearer/sk/query/绝对路径/堆栈 canary 清洗', () => {
    const s = mkScenario('err');
    try {
      const now = Date.parse('2026-12-19T12:00:00Z');
      const cur = new Date(now - 3600000).toISOString();
      const old = new Date(now - 30 * 3600000).toISOString();
      const lines = [
        `[${cur}] [global-error] GET /api/x?token=XYZ boom token=XYZ apiKey=ABC Bearer SECRET sk-1234567890 C:\\Users\\Alice Smith\\secret\\app.js /home/alice/secret.js | at Object.<anonymous> (C:\\Users\\Alice Smith\\secret\\app.js:10:2)`,
        `[${cur}] [unhandledRejection] rejected Promise {"token":"XYZ"} at /home/alice/secret.js`,
        `[${old}] [global-error] old boom`,
        '这不是合法日志行',
      ];
      fs.writeFileSync(path.join(s.dirs.logsDir, 'error.log'), lines.join('\n') + '\n', 'utf8');
      const r = collectors.run('global_error', { now, dirs: s.dirs, existingAlerts: [{ id: 'global_error:global-error:deadbeef', status: 'open' }] });
      assert.strictEqual(r.observations.length, 2, '仅窗口内两类签名');
      assert.strictEqual(r.statePatch.globalErrorScan.parseErrors, 1);
      const dump = JSON.stringify(r.observations) + JSON.stringify(r.statePatch);
      for (const canary of ['XYZ', 'ABC', 'SECRET', 'sk-1234567890', 'Alice', 'C:\\\\', '/home/alice', 'at Object', 'secret.js']) {
        assert.ok(!dump.includes(canary), 'canary 未清洗：' + canary);
      }
      r.observations.forEach(o => {
        assert.match(o.id, /^global_error:(global-error|unhandledRejection):[0-9a-f]{8}$/);
        assert.strictEqual(o.severity, 'high');
        assert.ok(o.detail.length <= 450);
      });
      assert.ok(r.resolvedIds.includes('global_error:global-error:deadbeef'), '24h 窗口无该签名应恢复');
      // 缺失 error.log = 无来源
      const s2 = mkScenario('errnone');
      try {
        const r2 = collectors.run('global_error', { now, dirs: s2.dirs, existingAlerts: [{ id: 'global_error:global-error:aaaaaaaa', status: 'open' }] });
        assert.strictEqual(r2.observations.length, 0);
        assert.ok(r2.resolvedIds.includes('global_error:global-error:aaaaaaaa'));
      } finally { s2.cleanup(); }
      // 坏行超阈值 → 抛错（采集器失败，由上层保留旧 open）
      const s3 = mkScenario('errbad');
      try {
        const bad = [];
        for (let i = 0; i < collectors.MAX_BAD_ERROR_LINES + 5; i++) bad.push('bad-line-' + i);
        fs.writeFileSync(path.join(s3.dirs.logsDir, 'error.log'), bad.join('\n') + '\n', 'utf8');
        assert.throws(() => collectors.run('global_error', { now, dirs: s3.dirs, existingAlerts: [] }), /TOO_MANY_BAD_LINES/);
      } finally { s3.cleanup(); }
    } finally { s.cleanup(); }
  });

  // ---------- T5 全链路首跑/重复轮次（各采集器真实夹具） ----------
  section('A1/A4/A5/A6/A7 全链路首跑与幂等');
  check('七类+collector 首跑落盘；当前/事故/到位/源/缓存/估值/请求/全局正确；重复轮次只更 lastSeenAt', () => {
    const s = mkScenario('full');
    try {
      const now = Date.parse('2026-12-19T12:00:00+08:00');
      writeJson(path.join(s.dirs.incidentsDir, '20261203-channel-red.json'), { drill: false, recoveredAt: null, startedAt: '2026-12-18T00:00:00.000Z', channels: ['kline'] });
      writeJson(path.join(s.dirs.incidentsDir, '20261203-drill.json'), { drill: true, recoveredAt: null, startedAt: '2026-12-18T00:00:00.000Z', channels: ['kline'] });
      writeJson(path.join(s.dirs.incidentsDir, 'old-channel-red.json'), { drill: false, recoveredAt: '2026-12-19T01:00:00.000Z', startedAt: '2026-12-18T00:00:00.000Z', channels: ['kline'] });
      // source-health: news 连续 3 天 error；guba 连续 7 天 error；xq 连续 2 天 error
      const days = {};
      const baseD = '2026-12-19';
      const dayMs = 86400000;
      for (let i = 0; i < 7; i++) {
        const d = new Date(Date.parse(baseD + 'T00:00:00Z') - i * dayMs).toISOString().slice(0, 10);
        days[d] = {
          news: i < 3 ? 'error' : 'ok',
          guba: 'error',
          gubaEm: 'ok',
          market: 'ok',
          xq: i < 2 ? 'error' : 'ok',
        };
      }
      writeJson(s.dirs.sourceHealthFile, { version: 1, failStreakAlert: 3, updatedAt: baseD, days });
      // ai_cache
      writeJson(path.join(s.dirs.aiCacheDir, 'r1_research.json'), { date: new Date(now - 100 * dayMs).toISOString() });
      writeJson(path.join(s.dirs.aiCacheDir, 'r2_research.json'), { date: new Date(now - 95 * dayMs).toISOString() });
      writeJson(path.join(s.dirs.aiCacheDir, 'r3_research.json'), { date: new Date(now).toISOString() });
      writeJson(path.join(s.dirs.aiCacheDir, '000001_valuation.json'), { ver: cacheConsts.VALUATION_VER, date: new Date(now - 130 * dayMs).toISOString() });
      writeJson(path.join(s.dirs.aiCacheDir, 'frozen_valuation.json'), { ver: 'v1', date: '2020-01-01T00:00:00Z', frozen: true });
      writeJson(path.join(s.dirs.aiCacheDir, 'badver_valuation.json'), { ver: 'v1', date: new Date(now).toISOString() });
      writeJson(path.join(s.dirs.aiCacheDir, '_audit.json'), {});
      // valuation config
      writeJson(path.join(s.dirs.valuationDir, '600909.json'), { guard: { reportPeriodEnd: '2026-01-01', maxAgeDays: 150 } });
      writeJson(path.join(s.dirs.valuationDir, '603288.json'), { dataAsOf: '动态' });
      // request logs 近1h 60 请求 20 个 500 -> 33% high
      const reqLines = [];
      for (let i = 0; i < 60; i++) {
        reqLines.push(JSON.stringify({ ts: new Date(now - 3600000 + i).toISOString(), kind: 'request', method: 'GET', route: '/api/t', status: i < 20 ? 500 : 200, durationMs: 1 }));
      }
      const cst = new Date(now).toISOString();
      const dateKey = cst.slice(0, 10).replace(/-/g, '');
      fs.writeFileSync(path.join(s.dirs.logsDir, `requests-${dateKey}.jsonl`), reqLines.join('\n') + '\n', 'utf8');
      fs.writeFileSync(path.join(s.dirs.logsDir, 'error.log'), `[${cst}] [global-error] boom | at x.js:1\n`, 'utf8');

      const channelSnapshot = [
        { key: 'kline', label: '腾讯K线', level: 'red', reason: 'unreachable', consecutiveFail: 2 },
        { key: 'quote', label: '腾讯报价', level: 'green', reason: 'ok', consecutiveFail: 0 },
        { key: 'ths', label: '同花顺K线', level: 'yellow', reason: 'pending', consecutiveFail: 0 },
        { key: 'moneyflow', label: '资金流', level: 'yellow', reason: 'request_failed', consecutiveFail: 1 },
      ];
      const arrivalSnapshot = { stale: false, finalized: true, dueDate: '2026-12-19', totalMissing: 2, dailyBars: { missingTotal: 2 }, capitalFlow: { missingTotal: 0 }, alertDetail: { dailyBars: true, capitalFlow: false } };
      const r1 = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now, channelSnapshot, arrivalSnapshot, writeFailures: 2 });
      assert.strictEqual(r1.ok, true, '首跑成功: ' + JSON.stringify(r1.error));
      const af = path.join(s.dirs.healthDir, 'alerts.json');
      const sf = path.join(s.dirs.healthDir, 'state.json');
      assert.ok(fs.existsSync(af) && fs.existsSync(sf));
      const ad = readJson(af), sd = readJson(sf);
      assert.strictEqual(ad.version, 1);
      assert.strictEqual(sd.version, 1);
      assert.ok(Array.isArray(ad.alerts));
      const ids = ad.alerts.map(a => a.id);
      assert.strictEqual(new Set(ids).size, ids.length, '不得重复 id');
      const by = {}; ad.alerts.forEach(a => { by[a.id] = a; });
      for (const id of [
        'channel:kline', 'channel:moneyflow', 'channel_incident:20261203-channel-red',
        'arrival:daily_bars', 'source_health:news', 'source_health:guba',
        'cache_expiry:ai.research', 'valuation_expiry:600909:config',
        'valuation_expiry:000001_valuation:cache', 'valuation_expiry:badver_valuation:cache',
        'request_anomaly:error_rate', 'request_anomaly:log_write_failure',
      ]) assert.ok(by[id], '缺少告警 id=' + id);
      assert.ok(!by['channel:ths'], 'pending 不建告警');
      assert.ok(!by['channel:quote'], 'green 不建告警');
      assert.ok(!by['channel_incident:20261203-drill'], 'drill 不建告警');
      assert.ok(!by['channel_incident:old-channel-red'], '已恢复档案不建告警');
      assert.ok(!by['arrival:capital_flow'], '判 false 不建表告警');
      assert.ok(!by['source_health:market'], 'streak<3 不建');
      assert.ok(!by['source_health:xq'], 'xq 连续 2 天未达 3 天阈值不建');
      assert.ok(!by['valuation_expiry:603288:config'], '动态跳过不报');
      assert.ok(!by['valuation_expiry:frozen_valuation:cache'], 'frozen 不按 TTL 假报');
      assert.ok(!ids.some(id => id.startsWith('cache_expiry:') && id.includes('valuation')), '_valuation 不重复进 cache_expiry');
      assert.strictEqual(ids.filter(id => id === 'cache_expiry:ai.research').length, 1, '同策略只一条');
      assert.strictEqual(by['cache_expiry:ai.research'].detail.includes('过期 2/3'), true);
      assert.strictEqual(by['channel_incident:20261203-channel-red'].severity, 'high', '关联通道 red → high');
      assert.strictEqual(by['channel:kline'].firstSeenAt, '2026-12-18T00:00:00.000Z', 'firstSeen 可从事故 startedAt 回填');
      assert.strictEqual(by['arrival:daily_bars'].severity, 'high');
      assert.strictEqual(by['source_health:news'].severity, 'medium');
      assert.strictEqual(by['source_health:guba'].severity, 'high');
      assert.strictEqual(by['request_anomaly:error_rate'].severity, 'high');
      assert.ok(sd.lastSkip && sd.lastSkip.valuation && sd.lastSkip.valuation['603288']);
      assert.strictEqual(sd.valuationScan.configsSkipped, 1);
      assert.strictEqual(sd.collectors.global_error.ok, true);
      // 同 id 重复轮次只更 lastSeenAt，不新增行
      const r2 = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now: now + 5000, channelSnapshot, arrivalSnapshot, writeFailures: 2 });
      assert.strictEqual(r2.ok, true);
      const ad2 = readJson(af);
      assert.strictEqual(ad2.alerts.length, ad.alerts.length, '重复轮次不增行');
      const by2 = {}; ad2.alerts.forEach(a => { by2[a.id] = a; });
      assert.strictEqual(by2['channel:kline'].firstSeenAt, by['channel:kline'].firstSeenAt);
      assert.notStrictEqual(by2['channel:kline'].lastSeenAt, by['channel:kline'].lastSeenAt);
      assert.strictEqual(by2['channel:kline'].reopenedCount, 0);
    } finally { s.cleanup(); }
  });

  // ---------- T6 恢复合同 / API / 生命周期 ----------
  section('A1/A2/A3 恢复合同与 GET 契约');
  check('GET 首次双缺 checked:false；单缺/坏 500；连续 GET 不改文件；筛选与非法值', () => {
    const s = mkScenario('api');
    try {
      const af = path.join(s.dirs.healthDir, 'alerts.json');
      const sf = path.join(s.dirs.healthDir, 'state.json');
      let g = index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: {} });
      assert.strictEqual(g.status, 200);
      assert.strictEqual(g.body.checked, false);
      assert.deepStrictEqual(g.body.counts, { open: 0, resolvedRecent: 0, high: 0, medium: 0, low: 0, byCategory: {} });
      assert.strictEqual(g.body.alertCount, 0);
      assert.deepStrictEqual(g.body.alerts, []);
      assert.strictEqual(g.body.note, '首轮巡检尚未完成');
      writeJson(af, { version: 1, updatedAt: null, lastRunAt: null, alerts: [] });
      g = index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: {} });
      assert.strictEqual(g.status, 500);
      assert.strictEqual(g.body.error, 'LEDGER_READ_FAILED');
      fs.unlinkSync(af);
      // 用自定义采集器产出 2 条 open（high + medium）
      const overrides = quietOverrides(null, {
        request_anomaly: () => ({
          ok: true,
          observations: [
            { id: 'request_anomaly:error_rate', category: 'request_anomaly', source: 'requestLogger', severity: 'high', title: 'A', detail: 'boom token=XYZ C:\\Users\\Alice\\secret.js Bearer SECRET', meta: {} },
            { id: 'request_anomaly:log_write_failure', category: 'request_anomaly', source: 'requestLogger', severity: 'medium', title: 'B', detail: 'B', meta: {} },
          ],
          resolvedIds: [],
        }),
      });
      const r = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now: Date.parse('2026-12-19T12:00:00Z'), includeSlow: false, collectors: overrides });
      assert.strictEqual(r.ok, true);
      const sha1 = sha256File(af), mt1 = fs.statSync(af).mtimeMs;
      g = index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: {} });
      assert.strictEqual(g.status, 200);
      assert.strictEqual(g.body.checked, true);
      assert.strictEqual(g.body.alerts.length, 2);
      assert.strictEqual(g.body.counts.open, 2);
      assert.strictEqual(g.body.counts.high, 1);
      assert.strictEqual(g.body.counts.medium, 1);
      assert.strictEqual(g.body.counts.byCategory.request_anomaly, 2);
      const dump = JSON.stringify(g.body);
      for (const canary of ['XYZ', 'C:\\\\Users', 'Bearer SECRET']) assert.ok(!dump.includes(canary), 'API 泄露敏感值: ' + canary);
      const sha2 = sha256File(af), mt2 = fs.statSync(af).mtimeMs;
      assert.strictEqual(sha1, sha2, 'GET 不得改 alerts.json 内容');
      assert.strictEqual(mt1, mt2, 'GET 不得改 alerts.json mtime');
      // 筛选
      assert.strictEqual(index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: { severity: 'high' } }).body.alerts.length, 1);
      assert.strictEqual(index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: { category: 'request_anomaly' } }).body.alerts.length, 2);
      assert.strictEqual(index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: { category: 'channel' } }).body.alerts.length, 0);
      assert.strictEqual(index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: { limit: '1' } }).body.alerts.length, 1);
      assert.strictEqual(index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: { limit: '0' } }).body.alerts.length, 1);
      assert.strictEqual(index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: { limit: 'abc' } }).body.alerts.length, 2);
      assert.strictEqual(index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: { status: 'resolved' } }).body.alerts.length, 0);
      assert.strictEqual(index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: { include_resolved: '1' } }).body.alerts.length, 2);
      assert.strictEqual(index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: { include_resolved: '1', status: 'resolved' } }).body.alerts.length, 0, 'status 优先于 include_resolved');
      for (const [q, code] of [[{ status: 'bad' }, 'INVALID_STATUS'], [{ category: 'bad' }, 'INVALID_CATEGORY'], [{ severity: 'urgent' }, 'INVALID_SEVERITY']]) {
        const rr = index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: q });
        assert.strictEqual(rr.status, 400);
        assert.strictEqual(rr.body.error, code);
        assert.strictEqual(rr.body.ok, false);
      }
      // 坏 alerts/state → 500
      fs.writeFileSync(af, '{bad', 'utf8');
      assert.strictEqual(index.getAlertsForApi({ healthDir: s.dirs.healthDir, query: {} }).status, 500);
    } finally { s.cleanup(); }
  });

  check('恢复合同 R1：pending/stale/ledger缺/日志不可读/collector抛错 → 旧 open 保留并加 check/collector；resolved 后再现重开+1', () => {
    const s = mkScenario('recover');
    try {
      const now = Date.parse('2026-12-19T12:00:00Z');
      // a) collector 抛错保留旧 open；下一次成功也不清业务旧 open，只清 collector 自身
      seedAlerts(s, [
        { id: 'channel:kline', category: 'channel', source: 'x', severity: 'high', status: 'open', title: 'old', detail: 'old', firstSeenAt: new Date(now - 1000).toISOString(), lastSeenAt: new Date(now - 1000).toISOString(), resolvedAt: null, reopenedCount: 0, meta: {} },
      ]);
      const failOverrides = quietOverrides(null, { channel: () => { throw new Error('boom C:\\secret\\x.js token=XYZ'); } });
      let r = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now, collectors: failOverrides });
      assert.strictEqual(r.ok, true);
      let by = {}; readJson(path.join(s.dirs.healthDir, 'alerts.json')).alerts.forEach(a => { by[a.id] = a; });
      assert.strictEqual(by['channel:kline'].status, 'open', 'collector 异常不得恢复旧业务 open');
      assert.ok(by['collector:channel'] && by['collector:channel'].status === 'open');
      assert.ok(!by['collector:channel'].detail.includes('C:\\\\secret'));
      assert.ok(!by['collector:channel'].detail.includes('XYZ'));
      // 成功但无业务观测：collector:channel 恢复，channel:kline 仍保留（成功不清业务）
      const okOverrides = quietOverrides(null, { channel: () => ({ ok: true, observations: [], resolvedIds: [] }) });
      r = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now: now + 1000, collectors: okOverrides });
      assert.strictEqual(r.ok, true);
      by = {}; readJson(path.join(s.dirs.healthDir, 'alerts.json')).alerts.forEach(a => { by[a.id] = a; });
      assert.strictEqual(by['collector:channel'].status, 'resolved');
      assert.strictEqual(by['channel:kline'].status, 'open');

      // b) pending 通道保留旧 open；green 才恢复
      seedAlerts(s, [{ id: 'channel:ths', category: 'channel', source: 'x', severity: 'low', status: 'open', title: 'old', detail: 'old', firstSeenAt: new Date(now - 1000).toISOString(), lastSeenAt: new Date(now - 1000).toISOString(), resolvedAt: null, reopenedCount: 0, meta: {} }]);
      const chOnly = quietOverrides(['channel']);
      r = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now, collectors: chOnly, channelSnapshot: [{ key: 'ths', label: '同花顺', level: 'yellow', reason: 'pending', consecutiveFail: 0 }] });
      by = {}; readJson(path.join(s.dirs.healthDir, 'alerts.json')).alerts.forEach(a => { by[a.id] = a; });
      assert.strictEqual(by['channel:ths'].status, 'open', 'pending 不恢复旧 open');

      // c) arrival stale 保留表告警并出 arrival:check；定稿后按 alertDetail=false 恢复
      seedAlerts(s, [
        { id: 'arrival:daily_bars', category: 'arrival', source: 'x', severity: 'high', status: 'open', title: 'old', detail: 'old', firstSeenAt: new Date(now - 1000).toISOString(), lastSeenAt: new Date(now - 1000).toISOString(), resolvedAt: null, reopenedCount: 0, meta: {} },
      ]);
      const arOnly = quietOverrides(['arrival']);
      r = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now, collectors: arOnly, arrivalSnapshot: { stale: true, reason: 'db down' } });
      by = {}; readJson(path.join(s.dirs.healthDir, 'alerts.json')).alerts.forEach(a => { by[a.id] = a; });
      assert.strictEqual(by['arrival:daily_bars'].status, 'open');
      assert.strictEqual(by['arrival:check'].status, 'open');
      r = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now: now + 1000, collectors: arOnly, arrivalSnapshot: { stale: false, finalized: false, dueDate: '2026-12-19', alertDetail: { dailyBars: false, capitalFlow: false, suppressedByNotFinalized: true } } });
      by = {}; readJson(path.join(s.dirs.healthDir, 'alerts.json')).alerts.forEach(a => { by[a.id] = a; });
      assert.strictEqual(by['arrival:daily_bars'].status, 'open', '未定稿不新开也不恢复表告警');
      assert.strictEqual(by['arrival:check'].status, 'resolved');
      r = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now: now + 2000, collectors: arOnly, arrivalSnapshot: { stale: false, finalized: true, dueDate: '2026-12-19', alertDetail: { dailyBars: false, capitalFlow: null } } });
      by = {}; readJson(path.join(s.dirs.healthDir, 'alerts.json')).alerts.forEach(a => { by[a.id] = a; });
      assert.strictEqual(by['arrival:daily_bars'].status, 'resolved');
      assert.ok(!by['arrival:capital_flow']);

      // d) source ledger 缺失保留源旧 open 并出 ledger；有效新鲜才按 streak<3 恢复
      seedAlerts(s, [{ id: 'source_health:news', category: 'source_health', source: 'news', severity: 'medium', status: 'open', title: 'old', detail: 'old', firstSeenAt: new Date(now - 1000).toISOString(), lastSeenAt: new Date(now - 1000).toISOString(), resolvedAt: null, reopenedCount: 0, meta: {} }]);
      const shOnly = quietOverrides(['source_health']);
      if (fs.existsSync(s.dirs.sourceHealthFile)) fs.unlinkSync(s.dirs.sourceHealthFile);
      r = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now, collectors: shOnly });
      by = {}; readJson(path.join(s.dirs.healthDir, 'alerts.json')).alerts.forEach(a => { by[a.id] = a; });
      assert.strictEqual(by['source_health:news'].status, 'open');
      assert.strictEqual(by['source_health:ledger'].status, 'open');
      // 过期 3 天同样保留旧源
      const today = new Date(now).toISOString().slice(0, 10);
      writeJson(s.dirs.sourceHealthFile, { version: 1, updatedAt: '2026-12-15', days: { '2026-12-15': { news: 'ok' } } });
      r = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now: now + 1000, collectors: shOnly });
      by = {}; readJson(path.join(s.dirs.healthDir, 'alerts.json')).alerts.forEach(a => { by[a.id] = a; });
      assert.strictEqual(by['source_health:news'].status, 'open', 'ledger 超2天不误清旧源');
      writeJson(s.dirs.sourceHealthFile, { version: 1, updatedAt: today, days: { [today]: { news: 'ok', guba: 'ok', gubaEm: 'ok', market: 'ok', xq: 'ok' } } });
      r = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now: now + 2000, collectors: shOnly });
      by = {}; readJson(path.join(s.dirs.healthDir, 'alerts.json')).alerts.forEach(a => { by[a.id] = a; });
      assert.strictEqual(by['source_health:news'].status, 'resolved');
      assert.strictEqual(by['source_health:ledger'].status, 'resolved');

      // e) 请求日志不可读：旧 error_rate 保留并出 collector:request_anomaly
      seedAlerts(s, [{ id: 'request_anomaly:error_rate', category: 'request_anomaly', source: 'x', severity: 'medium', status: 'open', title: 'old', detail: 'old', firstSeenAt: new Date(now - 1000).toISOString(), lastSeenAt: new Date(now - 1000).toISOString(), resolvedAt: null, reopenedCount: 0, meta: {} }]);
      const rqOnly = quietOverrides(['request_anomaly']);
      r = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now, collectors: rqOnly, aggregateRecent: () => ({ unknown: true, reason: 'no_request_logs' }) });
      by = {}; readJson(path.join(s.dirs.healthDir, 'alerts.json')).alerts.forEach(a => { by[a.id] = a; });
      assert.strictEqual(by['request_anomaly:error_rate'].status, 'open');
      assert.strictEqual(by['collector:request_anomaly'].status, 'open');

      // f) green 恢复后再现 reopenedCount+1，保留 firstSeenAt
      const qOnly = quietOverrides(['channel']);
      const ts1 = now + 10000;
      index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now: ts1, collectors: qOnly, channelSnapshot: [{ key: 'quote', label: '报价', level: 'red', reason: 'unreachable', consecutiveFail: 2 }] });
      by = {}; readJson(path.join(s.dirs.healthDir, 'alerts.json')).alerts.forEach(a => { by[a.id] = a; });
      const firstSeen = by['channel:quote'].firstSeenAt;
      index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now: ts1 + 1000, collectors: qOnly, channelSnapshot: [{ key: 'quote', label: '报价', level: 'green', reason: 'ok', consecutiveFail: 0 }] });
      by = {}; readJson(path.join(s.dirs.healthDir, 'alerts.json')).alerts.forEach(a => { by[a.id] = a; });
      assert.strictEqual(by['channel:quote'].status, 'resolved');
      index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now: ts1 + 2000, collectors: qOnly, channelSnapshot: [{ key: 'quote', label: '报价', level: 'red', reason: 'unreachable', consecutiveFail: 1 }] });
      by = {}; readJson(path.join(s.dirs.healthDir, 'alerts.json')).alerts.forEach(a => { by[a.id] = a; });
      assert.strictEqual(by['channel:quote'].status, 'open');
      assert.strictEqual(by['channel:quote'].reopenedCount, 1);
      assert.strictEqual(by['channel:quote'].firstSeenAt, firstSeen);
    } finally { s.cleanup(); }
  });

  // ---------- T7 清理/上限/坏档/原子写 ----------
  section('A1/A8 清理、容量、坏档、原子写');
  check('30天清理写 state.cleanup；坏档备份 .bad-* 并出 collector:ledger_load', () => {
    const s = mkScenario('clean');
    try {
      const now = Date.parse('2026-12-19T12:00:00Z');
      const mk = (id, status, resolvedAt) => ({ id, category: 'channel', source: 'x', severity: 'low', status, title: id, detail: id, firstSeenAt: new Date(now - 40 * 86400000).toISOString(), lastSeenAt: new Date(now - (status === 'resolved' ? 31 : 1) * 86400000).toISOString(), resolvedAt: resolvedAt || null, reopenedCount: 0, meta: {} });
      seedAlerts(s, [mk('old', 'resolved', new Date(now - 31 * 86400000).toISOString()), mk('recent', 'resolved', new Date(now - 29 * 86400000).toISOString()), mk('keep', 'open', null)]);
      const r = runQuiet(s, { now, includeSlow: false });
      assert.strictEqual(r.ok, true);
      const ad = readJson(path.join(s.dirs.healthDir, 'alerts.json'));
      const sd = readJson(path.join(s.dirs.healthDir, 'state.json'));
      const ids = ad.alerts.map(a => a.id);
      assert.ok(!ids.includes('old'), '满30天 resolved 清理');
      assert.ok(ids.includes('recent'));
      assert.ok(ids.includes('keep'));
      assert.strictEqual(sd.cleanup.removedCount, 1);
      assert.strictEqual(sd.cleanup.remaining, ad.alerts.length);
      assert.ok(sd.cleanup.at);
      // 坏档
      fs.writeFileSync(path.join(s.dirs.healthDir, 'alerts.json'), '{broken-json', 'utf8');
      const r2 = runQuiet(s, { now: now + 1000, includeSlow: false });
      assert.strictEqual(r2.ok, true);
      const files = fs.readdirSync(s.dirs.healthDir);
      assert.ok(files.some(f => f.startsWith('alerts.json.bad-')), '坏档应另存 .bad-<时间>');
      const ad2 = readJson(path.join(s.dirs.healthDir, 'alerts.json'));
      assert.ok(ad2.alerts.some(a => a.id === 'collector:ledger_load'), '坏档修复应出 collector:ledger_load');
    } finally { s.cleanup(); }
  });

  check('MAX_OPEN_TOTAL=300：按 category 聚合 <category>:overflow 并记 overflowCounts', () => {
    const s = mkScenario('overflow');
    try {
      const now = Date.parse('2026-12-19T12:00:00Z');
      const alerts = [];
      for (let i = 0; i < 301; i++) {
        alerts.push({ id: 'request_anomaly:a' + i, category: 'request_anomaly', source: 'x', severity: 'medium', status: 'open', title: 't' + i, detail: 'd', firstSeenAt: new Date(now).toISOString(), lastSeenAt: new Date(now).toISOString(), resolvedAt: null, reopenedCount: 0, meta: {} });
      }
      seedAlerts(s, alerts);
      const r = runQuiet(s, { now, includeSlow: false });
      assert.strictEqual(r.ok, true);
      const ad = readJson(path.join(s.dirs.healthDir, 'alerts.json'));
      const sd = readJson(path.join(s.dirs.healthDir, 'state.json'));
      const open = ad.alerts.filter(a => a.status === 'open');
      assert.ok(open.length <= index.MAX_OPEN_TOTAL, 'open 不超过 300');
      const ov = open.find(a => a.id === 'request_anomaly:overflow');
      assert.ok(ov, '应生成 request_anomaly:overflow');
      assert.ok(sd.overflowCounts && sd.overflowCounts.request_anomaly && sd.overflowCounts.request_anomaly.count >= 1);
    } finally { s.cleanup(); }
  });

  check('MAX_FILE_BYTES=2MB：只清最旧 resolved 不动 open，state 登记 fileCap', () => {
    const s = mkScenario('cap');
    try {
      const now = Date.parse('2026-12-19T12:00:00Z');
      const alerts = [{ id: 'keep:open', category: 'channel', source: 'x', severity: 'high', status: 'open', title: 'open', detail: 'keep-me', firstSeenAt: new Date(now).toISOString(), lastSeenAt: new Date(now).toISOString(), resolvedAt: null, reopenedCount: 0, meta: {} }];
      const fill = 'x'.repeat(450);
      for (let i = 0; i < 3600; i++) {
        alerts.push({ id: 'resolved:' + i, category: 'channel', source: 'x', severity: 'low', status: 'resolved', title: 'r' + i, detail: fill, firstSeenAt: new Date(now - 3 * 86400000).toISOString(), lastSeenAt: new Date(now - 2 * 86400000).toISOString(), resolvedAt: new Date(now - 2 * 86400000 - i).toISOString(), reopenedCount: 0, meta: {} });
      }
      seedAlerts(s, alerts);
      const beforeSize = fs.statSync(path.join(s.dirs.healthDir, 'alerts.json')).size;
      assert.ok(beforeSize > index.MAX_FILE_BYTES, '夹具应超过2MB');
      const r = runQuiet(s, { now, includeSlow: false });
      assert.strictEqual(r.ok, true);
      const af = path.join(s.dirs.healthDir, 'alerts.json');
      const sd = readJson(path.join(s.dirs.healthDir, 'state.json'));
      const ad = readJson(af);
      assert.ok(fs.statSync(af).size <= index.MAX_FILE_BYTES, '清理后不得超过2MB');
      assert.ok(ad.alerts.some(a => a.id === 'keep:open' && a.status === 'open'), 'open 绝不能被清');
      assert.ok(sd.fileCap && sd.fileCap.removedCount > 0);
      assert.ok(sd.cleanup && sd.cleanup.fileCap && sd.cleanup.fileCap.removedCount > 0);
    } finally { s.cleanup(); }
  });

  check('原子写：rename 失败保留旧档不直写、可重试；state 同原子；重入跳过并写 state', () => {
    const s = mkScenario('atomic');
    try {
      const now = Date.parse('2026-12-19T12:00:00Z');
      const r0 = runQuiet(s, { now, includeSlow: false });
      assert.strictEqual(r0.ok, true);
      const af = path.join(s.dirs.healthDir, 'alerts.json');
      const sf = path.join(s.dirs.healthDir, 'state.json');
      const oldABytes = fs.readFileSync(af);
      const r1 = runQuiet(s, { now: now + 1000, includeSlow: false, _renameSync: () => { throw new Error('EPERM'); } });
      assert.strictEqual(r1.ok, false);
      assert.strictEqual(r1.stage, 'alerts_write');
      assert.ok(Buffer.compare(fs.readFileSync(af), oldABytes) === 0, 'alerts rename 失败必须字节不变');
      // 只让 state rename 失败
      const oldSBytes = fs.readFileSync(sf);
      const r2 = runQuiet(s, {
        now: now + 2000, includeSlow: false,
        _renameSync: (tmp, dst) => {
          if (String(dst).endsWith('state.json')) throw new Error('EPERM_STATE');
          return fs.renameSync(tmp, dst);
        },
      });
      assert.strictEqual(r2.ok, false);
      assert.strictEqual(r2.stage, 'state_write');
      assert.ok(Buffer.compare(fs.readFileSync(sf), oldSBytes) === 0, 'state rename 失败必须字节不变');
      // 重试成功
      const r3 = runQuiet(s, { now: now + 3000, includeSlow: false });
      assert.strictEqual(r3.ok, true);
      // 重入跳过并写 state.lastReentrySkip
      let reentry = null;
      const r4 = runQuiet(s, {
        now: now + 4000, includeSlow: false,
        _duringRun: () => { reentry = index.runOnce({ healthDir: s.dirs.healthDir, dirs: s.dirs, now: now + 4000, includeSlow: false }); },
      });
      assert.strictEqual(r4.ok, true);
      assert.ok(reentry && reentry.skipped === true);
      const sd = readJson(sf);
      assert.ok(sd.lastReentrySkip && sd.lastReentrySkip.reason === 'RUN_IN_PROGRESS');
    } finally { s.cleanup(); }
  });

  // ---------- T8 调度与页面/API HTTP ----------
  section('A9/A2/A10 调度与页面/API HTTP');
  await checkAsync('scheduler：SA_DISABLE 隔离；15s 参数与首跑含慢道；stop/unref；重入锁', async () => {
    const s = mkScenario('sched');
    try {
      scheduler._resetForTests();
      process.env.SA_DISABLE_HEALTH_ALERTS = '1';
      let st = scheduler.start({ healthDir: s.dirs.healthDir, dirs: s.dirs });
      assert.strictEqual(st.started, false);
      assert.strictEqual(st.disabled, true);
      assert.ok(!fs.existsSync(path.join(s.dirs.healthDir, 'alerts.json')));
      delete process.env.SA_DISABLE_HEALTH_ALERTS;
      // 夹具让所有真实采集器都能正常完成
      writeJson(s.dirs.sourceHealthFile, { version: 1, updatedAt: new Date().toISOString().slice(0, 10), days: { [new Date().toISOString().slice(0, 10)]: { news: 'ok', guba: 'ok', gubaEm: 'ok', market: 'ok', xq: 'ok' } } });
      fs.writeFileSync(path.join(s.dirs.logsDir, 'requests-20261219.jsonl'), '', 'utf8');
      const snaps = cleanSnapshots();
      st = scheduler.start({ healthDir: s.dirs.healthDir, dirs: s.dirs, fastMs: 25, slowMs: 60, startDelayMs: 5, channelSnapshot: snaps.channelSnapshot, arrivalSnapshot: snaps.arrivalSnapshot });
      assert.strictEqual(st.started, true);
      await new Promise(r => setTimeout(r, 30));
      const af = path.join(s.dirs.healthDir, 'alerts.json');
      const sf = path.join(s.dirs.healthDir, 'state.json');
      assert.ok(fs.existsSync(af) && fs.existsSync(sf), '15s首跑（测试缩短）应落盘');
      const sd = readJson(sf);
      assert.ok(sd.lastSlowRunAt, '首跑应含慢道一次');
      const slow1 = sd.lastSlowRunAt;
      scheduler.stop();
      // 单元验证慢道间隔判断
      scheduler._resetForTests();
      scheduler.start({ healthDir: s.dirs.healthDir, dirs: s.dirs, fastMs: 5000, slowMs: 60000, startDelayMs: 60000, lastSlowRunAt: slow1, channelSnapshot: snaps.channelSnapshot, arrivalSnapshot: snaps.arrivalSnapshot });
      const cfg = scheduler.getState();
      assert.strictEqual(cfg.started, true);
      scheduler.stop();
      scheduler._resetForTests();
      // 静态检查 unref / 启动失败不抛出
      const src = fs.readFileSync(path.join(ROOT, 'lib', 'healthAlerts', 'scheduler.js'), 'utf8');
      assert.ok(src.includes('.unref()'));
      assert.ok(src.includes('START_DELAY_MS'));
      assert.ok(src.includes('FAST_MS'));
      assert.ok(src.includes('SLOW_MS'));
    } finally {
      delete process.env.SA_DISABLE_HEALTH_ALERTS;
      scheduler._resetForTests();
      s.cleanup();
    }
  });

  await checkAsync('HTTP：/health-alerts 真实 HTML no-store 非首页；/api/health/alerts JSON 非 HTML；非法 400', async () => {
    const s = mkScenario('http');
    const oldEnv = process.env.SA_HEALTH_DIR;
    let server = null;
    try {
      process.env.SA_HEALTH_DIR = s.dirs.healthDir;
      // 清除 require 缓存以便路由读取测试 env（healthDirOf 动态读 env；保留缓存即可）
      const express = require('express');
      const healthRoutes = require('../routes/healthRoutes');
      const app = express();
      app.use(healthRoutes);
      app.get('*', (req, res) => res.type('text/plain').send('INDEX_CATCH_ALL'));
      server = await new Promise(resolve => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
      });
      const port = server.address().port;
      const get = (p) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: p }, res => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', c => { body += c; });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }).on('error', reject);
      });
      const page = await get('/health-alerts');
      assert.strictEqual(page.status, 200);
      assert.match(String(page.headers['content-type']), /text\/html/);
      assert.match(String(page.headers['cache-control']), /no-store/);
      assert.ok(page.body.includes('运行告警台账'));
      assert.ok(!page.body.includes('INDEX_CATCH_ALL'), '不能落 catch-all 首页');
      const api = await get('/api/health/alerts');
      assert.strictEqual(api.status, 200);
      assert.match(String(api.headers['content-type']), /application\/json/);
      const j = JSON.parse(api.body);
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.checked, false, '临时 healthDir 双缺 → checked:false');
      const bad = await get('/api/health/alerts?status=oops');
      assert.strictEqual(bad.status, 400);
      assert.strictEqual(JSON.parse(bad.body).error, 'INVALID_STATUS');
      const catchAll = await get('/definitely-not-a-route');
      assert.strictEqual(catchAll.status, 200);
      assert.strictEqual(catchAll.body, 'INDEX_CATCH_ALL');
    } finally {
      if (server) await new Promise(r => server.close(r));
      if (oldEnv === undefined) delete process.env.SA_HEALTH_DIR; else process.env.SA_HEALTH_DIR = oldEnv;
      s.cleanup();
    }
  });

  section('A10/A11/A12 页面治理/只读边界/版本接线');
  check('页面/JS 无内联 style、无裸 hex、escapeHtml 含引号；首页入口+摘要降级；路由/版本接线', () => {
    const html = fs.readFileSync(path.join(ROOT, 'public', 'health-alerts.html'), 'utf8');
    const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'healthAlertsPage.js'), 'utf8');
    const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
    const panel = fs.readFileSync(path.join(ROOT, 'public', 'js', 'healthPanel.js'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const routes = fs.readFileSync(path.join(ROOT, 'routes', 'healthRoutes.js'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(!/\sstyle\s*=/.test(html), 'HTML 不得有内联 style=');
    assert.ok(!/\sstyle\s*=/.test(js), 'JS 不得有内联 style=');
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(html), 'HTML 不得有裸 hex');
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(js), 'JS 不得有裸 hex');
    const cssIdx = css.indexOf('[第104条] 运行健康汇聚层');
    assert.ok(cssIdx > 0, 'style.css 末尾应有 .ha-* 段');
    const haCss = css.slice(cssIdx);
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(haCss), '.ha-* 样式不得含裸 hex');
    assert.ok(!/style\s*=/.test(haCss));
    assert.ok(js.includes('escapeHtml') && js.includes('&quot;') && js.includes('&#39;'));
    assert.ok(!/method\s*:\s*['"]POST['"]/i.test(js));
    assert.ok(html.includes('id="haStatus"') && html.includes('id="haCategory"') && html.includes('id="haSeverity"'));
    assert.ok(panel.includes('/api/health/alerts?limit=1') && panel.includes('告警台账暂不可用'));
    assert.ok(indexHtml.includes('href="/health-alerts"') && indexHtml.includes('查看告警台账'));
    assert.ok(routes.includes("router.get('/api/health/alerts'") && routes.includes("router.get('/health-alerts'"));
    assert.ok(routes.includes('no-store'));
    assert.ok(serverSrc.includes('healthAlertsScheduler.start()'));
    assert.ok(serverSrc.includes("'/js/healthAlertsPage.js'"));
    const verSrv = (serverSrc.match(/const APP_VERSION = '(\d{8}[a-z])'/) || [])[1];
    const verRoutes = (routes.match(/const APP_VERSION = '(\d{8}[a-z])'/) || [])[1];
    assert.ok(verSrv && verRoutes && verSrv === verRoutes, '两处 APP_VERSION 必须一致');
    assert.ok(html.includes('/js/healthAlertsPage.js?v=' + verSrv), '查询页 JS 版本戳应与 APP_VERSION 一致');
    assert.ok(indexHtml.includes('healthPanel.js?v=' + verSrv), '首页版本戳应与 APP_VERSION 一致');
    // 新代码不 require 估值模型 / LLM / 网络
    for (const f of ['index.js', 'collectors.js', 'freshness.js', 'scheduler.js']) {
      const src = fs.readFileSync(path.join(ROOT, 'lib', 'healthAlerts', f), 'utf8');
      assert.ok(!/require\([^)]*ai\/valuation[^)]*\)/.test(src), f + ' 不得 require ai/valuation');
      assert.ok(!/require\([^)]*callLLM[^)]*\)/.test(src), f + ' 不得 require LLM');
      assert.ok(!/require\(['"](?:axios|http|https|node:https|node:http)['"]\)/.test(src), f + ' 不得直接 require 网络库');
    }
  });

  // ---------- 汇总 ----------
  console.log('\n===== 汇总：通过 ' + passed + ' / ' + (passed + failures.length) + ' =====');
  if (failures.length) {
    console.log('失败明细：');
    failures.forEach(f => console.log('  - ' + f.name + '\n' + f.error));
    process.exitCode = 1;
  } else {
    process.exitCode = 0;
  }
})();