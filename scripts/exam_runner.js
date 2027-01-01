#!/usr/bin/env node
'use strict';
/**
 * 第 157 条生产执行器入口（runner）。
 * 当前无 exam-runner-auth.json：--live 一律 fail-closed；默认/--dry-run 只做确定性计划与材料检查。
 * 不 require lib/ai/*，不调用任何模型，不连接 AI 内置浏览器。
 */
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const P = require('../lib/examRunnerPlan');
const Auth = require('../lib/examRunnerAuth');
const EP = require('../lib/examPlatforms');
const { RunnerState } = require('../lib/examRunnerState');
const { RunnerJournal } = require('../lib/examRunnerJournal');
const { RunnerMetrics } = require('../lib/examRunnerMetrics');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const next = argv[i + 1];
    if (next == null || next.startsWith('--')) out[k] = true;
    else { out[k] = next; i++; }
  }
  return out;
}

/**
 * 纯 at-most-once 派发批处理（无网络实现）；transport 必须由调用方注入（测试用 FakeTransport）。
 * 顺序：canSend 检查→发送前落盘 send_started→transport.send→回执后 markSent；
 * send 阶段失败一律 unknown_after_send，不自动重发。
 */
async function dispatchBatch(opts = {}) {
  const transport = opts.transport;
  if (!transport || typeof transport.send !== 'function') throw Object.assign(new Error('TRANSPORT_REQUIRED'), { code: 'TRANSPORT_REQUIRED' });
  const cfg = opts.config || null;
  if (cfg) {
    if (cfg.dispatchOwner !== 'runner') throw Object.assign(new Error('DISPATCH_OWNER_FORBIDDEN'), { code: 'DISPATCH_OWNER_FORBIDDEN' });
    if (cfg.paperContextBoundary !== 'db_file_only') throw Object.assign(new Error('POLICY_CONTEXT_BOUNDARY_INVALID'), { code: 'POLICY_CONTEXT_BOUNDARY_INVALID' });
  }
  const state = opts.state || new RunnerState({ dir: opts.stateDir });
  const journal = opts.journal || new RunnerJournal(opts.journalDir);
  const metrics = opts.metrics || new RunnerMetrics(opts.metricsDir);
  const results = [];
  for (const task of opts.tasks || []) {
    if (!task || !task.examId) continue;
    const examId = task.examId;
    const platformKey = task.platformKey || task.platform || task.takerPlatform || null;
    const accountKey = task.accountKey || task.account || task.profileKey || null;
    state.init(examId, { moduleId: task.moduleId || null, operatingDate: task.operatingDate || null });
    const gate = state.canSend(examId);
    if (!gate.ok) {
      journal.append({ type: 'dispatch_skipped', examId, reason: gate.code });
      results.push({ examId, skipped: true, code: gate.code });
      continue;
    }
    if (opts.breaker && typeof opts.breaker.isOpen === 'function' && opts.breaker.isOpen(platformKey, accountKey)) {
      const code = 'BREAKER_OPEN_MANUAL_OR_EMERGENCY_ONLY';
      journal.append({ type: 'dispatch_skipped', examId, reason: code, platformKey, accountKey });
      results.push({ examId, skipped: true, code, platformKey, accountKey });
      continue;
    }
    const attemptId = opts.attemptIdFor ? opts.attemptIdFor(task) : ('att_' + Date.now().toString(36) + '_' + results.length);
    const idempotencyKey = opts.idempotencyKeyFor ? opts.idempotencyKeyFor(task, attemptId) : (examId + '|' + attemptId);
    const started = state.markSendStarted(examId, { attemptId, idempotencyKey }, opts.now);
    if (!started.ok) { results.push({ examId, skipped: true, code: started.code }); continue; }
    journal.append({ type: 'send_started', examId, attemptId, idempotencyKey, operatingDate: task.operatingDate || null });
    metrics.recordSendAttempt({ examId, attemptId, idempotencyKey });
    try {
      const receipt = await transport.send({ examId, moduleId: task.moduleId, idempotencyKey, attemptId, task });
      if (!receipt || receipt.ok !== true) throw Object.assign(new Error('SEND_RECEIPT_INVALID'), { code: 'SEND_RECEIPT_INVALID' });
      state.markSent(examId, receipt, opts.now);
      metrics.recordDispatch({ examId, attemptId, receiptId: receipt.receiptId || null, status: 'sent' });
      let breakerSuccess = null;
      if (opts.breaker && typeof opts.breaker.recordSuccess === 'function') {
        try { breakerSuccess = opts.breaker.recordSuccess({ platformKey, accountKey, examId, at: opts.now }); }
        catch (breakerError) { journal.append({ type: 'breaker_record_failed', examId, code: breakerError.code || 'BREAKER_RECORD_FAILED' }); }
      }
      journal.append({ type: 'sent', examId, attemptId, receiptId: receipt.receiptId || null, duplicate: !!receipt.duplicate, breakerReset: !!(breakerSuccess && breakerSuccess.changed) });
      results.push({ examId, ok: true, status: 'sent', attemptId, receiptId: receipt.receiptId || null, conversationUrl: receipt.conversationUrl || null, breaker: breakerSuccess });
    } catch (e) {
      const code = e && e.code ? e.code : 'SEND_FAILED_OUTCOME_UNKNOWN';
      let breakerResult = null;
      if (opts.breaker && typeof opts.breaker.recordError === 'function') {
        try {
          breakerResult = opts.breaker.recordError({ platformKey, accountKey, code, examId, at: opts.now });
        } catch (breakerError) {
          journal.append({ type: 'breaker_record_failed', examId, code: breakerError.code || 'BREAKER_RECORD_FAILED' });
        }
      }
      if (code === 'SEND_FAILED_BEFORE_IO' || code === 'CAPTCHA_REQUIRED') {
        state.markFailedBeforeSend(examId, code, opts.now);
        journal.append({ type: 'send_failed_before_io', examId, attemptId, code, breakerSignal: breakerResult && breakerResult.signal || null });
        results.push({ examId, ok: false, status: 'failed_before_send', code, attemptId, breaker: breakerResult });
      } else {
        state.markUnknownAfterSend(examId, code, opts.now);
        metrics.recordDispatch({ examId, attemptId, status: 'unknown_after_send', code });
        journal.append({ type: 'unknown_after_send', examId, attemptId, code, breakerSignal: breakerResult && breakerResult.signal || null });
        results.push({ examId, ok: false, status: 'unknown_after_send', code, attemptId, breaker: breakerResult });
      }
    }
  }
  return { ok: results.every((r) => r.ok !== false), results };
}

function runLiveGateCheck(opts = {}) {
  const gate = Auth.liveGate({ root: opts.root || ROOT, taskDir: opts.taskDir });
  if (!gate.ok) return { ok: false, code: gate.code, reasons: gate.reasons };
  if (!gate.chain || !gate.chain.auth || gate.chain.auth.manualRunAuthorized !== true) return { ok: false, code: 'LIVE_FLAGS_NOT_AUTHORIZED' };
  const cfg = EP.safeLoadRunnerConfig({ configPath: opts.configPath }) || {};
  if (cfg.dispatchOwner !== 'runner') return { ok: false, code: 'DISPATCH_OWNER_FORBIDDEN' };
  if (cfg.paperContextBoundary !== 'db_file_only') return { ok: false, code: 'POLICY_CONTEXT_BOUNDARY_INVALID' };
  if (cfg.enabled !== true || cfg.live !== true) return { ok: false, code: 'LIVE_CONFIG_DISABLED' };
  if (cfg.manualRunAuthorized !== true) return { ok: false, code: 'LIVE_FLAGS_NOT_AUTHORIZED' };
  return { ok: true, code: null, chain: gate.chain };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log('Usage: node scripts/exam_runner.js [--dry-run] [--operating-date YYYY-MM-DD] [--profile normal|heaviest] [--live] [--catch-up-pass --reason scheduler [--max-tasks N] [--max-ms MS] [--test-transport fake]] [--json]');
    return 0;
  }
  if (args['catch-up-pass']) {
    const testTransport = args['test-transport'] === 'fake' ? 'fake' : undefined;
    const Factory = require('../lib/examRunnerTransportFactory');
    if (testTransport === 'fake') {
      const tr = process.env.SA_EXAM_RUNNER_TEST_ROOT || '';
      if (!(process.env.NODE_ENV === 'test' && tr && Factory.isTempTestRoot(tr))) {
        console.log(JSON.stringify({ ok: false, code: 'TEST_TRANSPORT_FORBIDDEN', mode: 'fail_closed', sent: 0, backfilled: 0 }, null, 2));
        return 4;
      }
    }
    const Pass = require('../lib/examRunnerPass');
    const testRoot = testTransport === 'fake' ? process.env.SA_EXAM_RUNNER_TEST_ROOT : null;
    const r = await Pass.runCatchUpPass({
      root: testRoot || ROOT,
      testRoot: testRoot || undefined,
      testTransport,
      reason: args.reason || 'manual',
      maxTasks: args['max-tasks'] ? Number(args['max-tasks']) : undefined,
      maxMs: args['max-ms'] ? Number(args['max-ms']) : undefined,
      apiBaseUrl: process.env.SA_EXAM_RUNNER_API_URL || undefined,
    });
    console.log(JSON.stringify(r, null, 2));
    if (r.mode === 'fail_closed') return 2;
    if (r.code === 'CATCH_UP_OVERFLOW' || r.code === 'CATCH_UP_REPLAY_PENDING' || r.code === 'RUNNER_BUSY') return 3;
    return r.ok === true ? 0 : 1;
  }
  if (args['run-day']) {
    console.log(JSON.stringify({ ok: false, code: 'RUN_DAY_NOT_AUTHORIZED', message: '--run-day 仅补跑，需 live + auth + 11/13 manualRunAuthorized 及允许日期/窗口' }, null, 2));
    return 3;
  }
  if (args.live || args.preflight) {
    if (args.preflight) {
      const { runPreflight } = require('./exam_runner_preflight');
      const r = runPreflight();
      console.log(JSON.stringify(r, null, 2));
      return r.dryRunOk ? 0 : 1;
    }
    const g = runLiveGateCheck();
    if (!g.ok) {
      console.log(JSON.stringify({ ok: false, code: g.code, reasons: g.reasons || [], mode: 'fail_closed' }, null, 2));
      return 2;
    }
    console.log(JSON.stringify({ ok: false, code: 'LIVE_DISPATCH_REQUIRES_AUTHORIZED_RUN', mode: 'live_gate_open_but_no_transport_configured' }, null, 2));
    return 2;
  }
  if (args['operating-date'] || args.dryRun || Object.keys(args).length === 0) {
    const { runDryRun } = require('./exam_runner_dryrun');
    const r = runDryRun({ operatingDate: args['operating-date'] || '2026-12-31', profile: args.profile || 'normal' });
    if (args.json) console.log(JSON.stringify(r, null, 2));
    else console.log(JSON.stringify({ ok: true, mode: 'dry-run', operatingDate: r.operatingDate, profile: r.profile, counts: r.counts, ready: r.readyCount, blocked: r.blockedCount, checks: r.checks }, null, 2));
    return r.checks.normalExpected && r.checks.excludedSymbolsAbsent ? 0 : 1;
  }
  console.log(JSON.stringify({ ok: true, mode: 'noop', note: '无参数仅查看用法；未执行任何派发' }, null, 2));
  return 0;
}

module.exports = { parseArgs, dispatchBatch, runLiveGateCheck, main };

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((e) => { console.error(JSON.stringify({ ok: false, error: e.code || 'RUNNER_FATAL', message: e.message })); process.exit(1); });
}
