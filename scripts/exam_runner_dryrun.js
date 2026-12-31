#!/usr/bin/env node
'use strict';
/**
 * 第 157 条：确定性 dry-run（0 外呼 / 0 模型 / 0 计费 / 0 生产卷写入）。
 * 用法：node scripts/exam_runner_dryrun.js --operating-date 2026-12-31 [--profile normal|heaviest] [--out <file>]
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const P = require('../lib/examRunnerPlan');
const Spec = require('../lib/examPaperSpecV17');
const Render = require('../lib/examPaperRenderV17');
const LM = require('../lib/examLocalMaterials');
const EP = require('../lib/examPlatforms');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next == null || next.startsWith('--')) out[k] = true;
      else { out[k] = next; i++; }
    }
  }
  return out;
}

function runDryRun(opts = {}) {
  const operatingDate = String(opts.operatingDate || '2026-12-31');
  const profile = String(opts.profile || 'normal');
  const cfg = opts.config || EP.safeLoadRunnerConfig({ configPath: opts.configPath }) || {};
  const contracts = Spec.loadContracts(opts.contractsPath);
  const plan = P.planDay({ operatingDate, profile, schedulePath: opts.schedulePath, contractsPath: opts.contractsPath });
  const tasks = [];
  const blocked = [];
  for (const t of plan.tasks) {
    let blockedByReason = null;
    let inputSnapshots = [];
    if (t.isFeed) {
      if (cfg.feedSourcesEnabled !== true) blockedByReason = 'FEED_SOURCE_DISABLED';
    } else {
      const r = LM.evaluateTaskReadiness(t, { root: opts.root || ROOT, now: opts.now ? new Date(opts.now) : new Date('2026-12-31T09:05:00+08:00'), sources: opts.sources || {} });
      if (!r.ready) blockedByReason = r.blockedByReason;
      inputSnapshots = r.inputSnapshots || [];
      if (!blockedByReason && !t.isFeed && Array.isArray(t.dependsOn) && t.dependsOn.length && t.moduleId !== 'M036') {
        blockedByReason = 'DEPENDENCY_UNMET:' + t.dependsOn.join(',');
      }
    }
    let paperSha256 = null;
    let spec = null;
    if (!t.isFeed) {
      spec = Spec.buildPaperSpec(t, { contracts, inputSnapshots });
      paperSha256 = Render.renderPaper(spec).paperSha256;
    }
    const row = {
      examId: t.examId, moduleId: t.moduleId, routeId: t.routeId, operatingDate: t.operatingDate, slot: t.slot,
      priorityClass: t.priorityClass, owner: t.owner, isAi: t.isAi, isFeed: t.isFeed,
      status: blockedByReason ? 'blocked' : 'ready_for_dispatch',
      blockedByReason, paperSha256, fields: spec ? spec.fields.map((f) => f.name) : [],
    };
    tasks.push(row);
    if (blockedByReason) blocked.push({ examId: t.examId, moduleId: t.moduleId, blockedByReason });
  }
  const absentExcluded = !tasks.some((x) => plan.excluded.some((s) => String(x.examId).includes(s)) || plan.observationPoolExcluded.some((s) => String(x.examId).includes(s)));
  const result = {
    schemaVersion: '157-dryrun-v1',
    taskId: 157,
    operatingDate, profile,
    generatedAt: new Date().toISOString(),
    live: false, networkCalls: 0, modelCalls: 0, billing: 0, realBrowserStarted: false,
    counts: plan.counts,
    blockedCount: blocked.length,
    readyCount: tasks.length - blocked.length,
    blocked,
    tasks,
    checks: {
      excludedSymbolsAbsent: absentExcluded,
      watchlistCount: plan.watchlist.length,
      m036ReuseSlots: plan.tasks.filter((t) => t.moduleId === 'M036').every((t) => t.examId.endsWith('-1555') && Array.isArray(t.reuseSlots) && t.reuseSlots.includes('18:45')),
      normalExpected: profile === 'normal' ? (plan.counts.total === 69 && plan.counts.ai === 66 && plan.counts.feed === 3) : true,
      heaviestExpected: profile === 'heaviest' ? (plan.counts.total === 73 && plan.counts.ai === 70) : true,
    },
  };
  return result;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/exam_runner_dryrun.js --operating-date YYYY-MM-DD [--profile normal|heaviest] [--out file] [--json]');
    process.exit(0);
  }
  try {
    const result = runDryRun({ operatingDate: args['operating-date'] || '2026-12-31', profile: args.profile || 'normal' });
    let outFile = args.out;
    if (!outFile) {
      const taskDir = path.join(ROOT, 'dialogue', '157-生产执行器', 'outbox', 'evidence');
      outFile = path.join(taskDir, '157-dryrun-' + result.operatingDate + '.json');
    }
    if (!args['no-write']) {
      fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
      fs.writeFileSync(path.resolve(outFile), JSON.stringify(result, null, 2) + '\n', 'utf8');
    }
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else console.log(JSON.stringify({ ok: true, operatingDate: result.operatingDate, profile: result.profile, counts: result.counts, ready: result.readyCount, blocked: result.blockedCount, checks: result.checks, outFile: args['no-write'] ? null : path.resolve(outFile) }, null, 2));
  } catch (e) {
    console.error(JSON.stringify({ ok: false, error: e.code || 'DRYRUN_FAILED', message: e.message }));
    process.exit(1);
  }
}

module.exports = { runDryRun, parseArgs };
