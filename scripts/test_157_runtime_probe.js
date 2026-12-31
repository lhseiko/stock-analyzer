'use strict';
const T = require('./test_157_helpers');
const V = require('../lib/examV17');
const Auth = require('../lib/examRunnerAuth');
const { runPreflight } = require('./exam_runner_preflight');
const { runDryRun } = require('./exam_runner_dryrun');

T.test('runtime_probe', async () => {
  T.ok(Number(process.versions.node.split('.')[0]) >= 22, 'node >=22');
  T.ok(typeof WebSocket === 'function', 'global WebSocket');
  const r = runPreflight();
  T.ok(r.dryRunOk === true, 'dryRunOk: ' + JSON.stringify(r.reasons));
  T.ok(r.globalWebSocket === true, 'probe websocket');
  T.ok(r.moduleCount === 24 && r.g4.ok === true && r.g4.files === 75, 'g4 75 files');
  T.eq(r.g4.digest, '69185b288df3dcb08a13e0c33bf3c16c0163dc44bf37ec945d37c9fed843cc0c', 'g4 digest r5');
  const authInfo = Auth.loadAuth(T.ROOT + '/dialogue/157-生产执行器');
  if (authInfo.exists) {
    T.ok(r.dryRunOk === true && r.liveOk === true && r.liveBlocked === false && r.mode === 'live_allowed', 'valid production auth allows live gate');
  } else {
    T.ok(r.liveBlocked === true && r.liveCode === 'LIVE_AUTH_MISSING', 'live blocked without auth');
  }
  T.ok(r.liveFlags.configEnabled === true && r.liveFlags.configLive === true, 'config live flags approved on');
  T.ok(r.liveFlags.manualRunAuthorized === true && r.liveFlags.sameDayRemaining === true && r.liveFlags.billingAuthorized === true, 'config approved authorization flags');
  T.ok(r.liveFlags.graderMailboxAuthorized === false && r.liveFlags.fileBridgeEnabled === false && r.liveFlags.feedSourcesEnabled === false && r.liveFlags.opsTriggerEnabled === false, 'ungranted flags remain off');
  T.ok(Array.isArray(r.liveFlags.externalModels) && r.liveFlags.externalModels.length === 4, 'four authorized external models');
  const n = runDryRun({ operatingDate: '2026-12-31', profile: 'normal' });
  const h = runDryRun({ operatingDate: '2026-12-31', profile: 'heaviest' });
  T.eq(n.counts.total, 69); T.eq(n.counts.ai, 66); T.eq(n.counts.feed, 3);
  T.eq(h.counts.total, 73); T.eq(h.counts.ai, 70);
  T.ok(n.networkCalls === 0 && n.modelCalls === 0 && n.billing === 0, 'zero spend');
  T.ok(V.MODULE_IDS_24.length === 24, '24 modules');
});

T.test('n_s_audit_metrics_pii_backup', async () => {
  const fs = require('fs');
  const path = require('path');
  const { RunnerJournal } = require('../lib/examRunnerJournal');
  const { RunnerMetrics } = require('../lib/examRunnerMetrics');
  const EP = require('../lib/examPlatforms');
  // N-S3 指标/审计字段 + design_baseline_not_measured
  const metrics = new RunnerMetrics(T.tmp('ns-metrics'));
  try {
    const ev = metrics.recordEvent('tick_start', { runId: 'r1', tickId: 't1', operatingDate: '2026-12-31' });
    T.ok(ev.ts && ev.type === 'tick_start' && ev.runId === 'r1', 'event fields');
    const b1 = metrics.recordBilling({ billingId: 'ns-b1', teacher: 'WorkBuddy', date: '2026-12-31', taskId: 'task1', examId: 'M037-601318-20261231-1530', attempt: 1, source: 'actual_usage', units: 1, billingStatus: 'billed', isFixture: false, isDryRun: false });
    T.ok(b1.ok === true && b1.duplicate === false, 'billing row fields');
    const b1dup = metrics.recordBilling({ billingId: 'ns-b1', teacher: 'WorkBuddy', date: '2026-12-31', units: 1 });
    T.ok(b1dup.duplicate === true, 'billing dedupe');
    const sum = metrics.summary();
    T.ok(sum.network === 0 && sum.modelCalls === 0 && sum.billing.designBaselineNotMeasured === true, 'metrics summary baseline');
    const limits = JSON.parse(fs.readFileSync(path.join(T.ROOT, 'exam', 'limits.json'), 'utf8'));
    T.eq(limits.status, 'design_baseline_not_measured', 'limits status not auto measured');
    T.eq(limits.scope.watchlist.length, 7, 'watchlist 7 symbols');
    T.ok(Array.isArray(limits.designAssumptions) && limits.designAssumptions.length > 0, 'design assumptions preserved');
    // N-S4 脱敏/PII/敏感扫描
    const jdir = T.tmp('ns-journal');
    try {
      const journal = new RunnerJournal(jdir);
      journal.append({ type: 'audit', examId: 'M037-601318-20261231-1530', detailRedacted: '联系 user@example.com 电话 13800138000 路径 C:\\Users\\secret\\x.txt', token: 'abc', cookie: 'sid=1' });
      const rows = journal.read(new Date().toISOString().slice(0, 10));
      const row = rows[rows.length - 1];
      T.ok(row.detailRedacted.includes('[EMAIL_REDACTED]') && row.detailRedacted.includes('[PHONE_REDACTED]') && row.detailRedacted.includes('[PATH_REDACTED]'), 'PII and path masked: ' + row.detailRedacted);
      T.eq(row.token, '[REDACTED]'); T.eq(row.cookie, '[REDACTED]');
      T.ok(journal.scanForLeak().ok === true, 'journal scan no PII leak');
    } finally { T.rm(jdir); }
    // N-S6 运行态/备份清单区分
    const manifest = fs.readFileSync(path.join(T.ROOT, 'docs', 'backup-manifest-157.md'), 'utf8');
    T.ok(manifest.includes('设计冻结') && manifest.includes('运行态'), 'backup manifest sections');
    T.ok(manifest.includes('v17-paper-meta') && manifest.includes('runner-billing.jsonl') && manifest.includes('data/feed/exam'), 'backup manifest runtime entries');
    T.ok(manifest.includes('G4') && /不入 G4/.test(manifest), 'backup manifest G4 exclusion');
    // N-S7 第12轮 13 v4 最终授权值（未授权项仍为 false）
    const cfg = EP.loadRunnerConfig();
    T.ok(cfg.enabled === true && cfg.live === true && cfg.manualRunAuthorized === true && cfg.sameDayRemaining === true, 'approved live flags on');
    T.ok(cfg.startWindow === null && cfg.undispatchedNormalPolicy === 'defer_offline_boot_until_done', 'fixed window removed, offline defer policy');
    T.ok(cfg.fileBridgeEnabled === false && Array.isArray(cfg.externalModels) && cfg.externalModels.length === 4, 'fileBridge off / four external models');
    T.ok(cfg.billing.authorized === true && cfg.graderMailbox.authorized === false && cfg.graderMailbox.maxBacklog === 0, 'billing on / grader mailbox still off');
    T.ok(cfg.feedSourcesEnabled === false && cfg.opsTriggerEnabled === false, 'feed/ops trigger off');
    T.ok(cfg.dispatchOwner === 'runner' && cfg.paperContextBoundary === 'db_file_only', 'owner/boundary pinned');
  } finally { T.rm(metrics.dir); }
});
