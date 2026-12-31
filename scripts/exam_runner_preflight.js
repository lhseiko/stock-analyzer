#!/usr/bin/env node
'use strict';
/**
 * 第 157 条：环境预检（只读；不启动浏览器、不联网、不调模型）。
 * 当前阶段无 exam-runner-auth.json：预检输出 dryRunOk=true / liveBlocked=true，明确“只能 dry-run”。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const V = require('../lib/examV17');
const EP = require('../lib/examPlatforms');
const Spec = require('../lib/examPaperSpecV17');
const LM = require('../lib/examLocalMaterials');
const Auth = require('../lib/examRunnerAuth');
const { resolveEdgeExecutable } = require('../lib/transport/webCdp');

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

function runPreflight(opts = {}) {
  const root = path.resolve(opts.root || ROOT);
  const reasons = [];
  const warnings = [];
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (nodeMajor < 22) reasons.push('NODE_VERSION_TOO_OLD');
  if (typeof WebSocket !== 'function') warnings.push('GLOBAL_WEBSOCKET_MISSING');
  let cfg = null;
  try { cfg = EP.safeLoadRunnerConfig({ configPath: opts.configPath || path.join(root, 'config', 'exam-runner.json') }); } catch (e) { cfg = null; }
  if (!cfg) reasons.push('CONFIG_MISSING');
  if (cfg && cfg.dispatchOwner !== 'runner') reasons.push('DISPATCH_OWNER_FORBIDDEN');
  if (cfg && cfg.paperContextBoundary !== 'db_file_only') reasons.push('POLICY_CONTEXT_BOUNDARY_INVALID');
  const platforms = EP.listPlatforms({ config: cfg || {} }).map((p) => p.id);
  for (const p of ['deepseek', 'qwen', 'glm', 'chatgpt']) if (!platforms.includes(p)) reasons.push('PLATFORM_MISSING_' + p);

  // 模块登记表与契约一致（24）
  let contracts = null;
  try { contracts = Spec.loadContracts(path.join(root, 'exam', 'answer-contracts.json')); } catch (e) { reasons.push('CONTRACTS_MISSING'); }
  if (contracts) {
    const keys = Object.keys(contracts.modules || {}).sort();
    const ids = V.MODULE_IDS_24.slice().sort();
    if (JSON.stringify(keys) !== JSON.stringify(ids)) reasons.push('MODULE_REGISTRY_MISMATCH');
  }
  // G4 信任锚：全文件校验
  const g4 = V.verifyG4Trust(root, { checkFiles: true });
  if (!g4 || !g4.ok) reasons.push('G4_TRUST_MISMATCH');
  // 策略块 / 授权链
  const chain = Auth.verifyAuthChain({ root, taskDir: opts.taskDir });
  const fatalChainReasons = (chain.reasons || []).filter((r) => r !== 'AUTH_MISSING');
  for (const r of fatalChainReasons) reasons.push('AUTH_CHAIN_' + r);
  const live = Auth.liveGate({ root, taskDir: opts.taskDir });
  // TTL 交叉核对
  const ttl = LM.loadTtlMapping({ root, config: cfg || undefined, configPath: opts.configPath, rulesPath: opts.rulesPath });
  if (!ttl.ok) for (const m of ttl.missing) reasons.push(m);
  // 浏览器可执行文件：本轮不启动；缺失只是警告（live 时由 liveGate/runner 拒绝）
  let browserExecutableAvailable = false;
  try { resolveEdgeExecutable({}, cfg || {}); browserExecutableAvailable = true; } catch (e) { warnings.push(e.code || 'BROWSER_EXECUTABLE_MISSING'); }
  // 计费/邮箱/feed 开关仅报告
  const liveFlags = {
    configEnabled: !!(cfg && cfg.enabled), configLive: !!(cfg && cfg.live),
    sameDayRemaining: !!(cfg && cfg.sameDayRemaining), manualRunAuthorized: !!(cfg && cfg.manualRunAuthorized),
    fileBridgeEnabled: !!(cfg && cfg.fileBridgeEnabled), feedSourcesEnabled: !!(cfg && cfg.feedSourcesEnabled),
    opsTriggerEnabled: !!(cfg && cfg.opsTriggerEnabled),
    externalModels: (cfg && Array.isArray(cfg.externalModels)) ? cfg.externalModels : [],
    billingAuthorized: !!(cfg && cfg.billing && cfg.billing.authorized),
    graderMailboxAuthorized: !!(cfg && cfg.graderMailbox && cfg.graderMailbox.authorized),
  };
  const dryRunOk = reasons.length === 0;
  const liveOk = dryRunOk && live.ok === true;
  return {
    ok: dryRunOk,
    dryRunOk,
    liveBlocked: !liveOk,
    liveOk,
    liveCode: live.ok ? null : live.code,
    mode: liveOk ? 'live_allowed' : 'dry_run_only',
    node: process.versions.node,
    nodeMajor,
    globalWebSocket: typeof WebSocket === 'function',
    platforms,
    moduleCount: V.MODULE_IDS_24.length,
    g4: { ok: !!(g4 && g4.ok), digest: g4 && g4.digest || null, files: g4 && g4.manifest && g4.manifest.files ? g4.manifest.files.length : 0 },
    policySha256: chain.policySha256,
    approvedTaskCardSha256: chain.hashes.taskCard,
    authExists: chain.authExists,
    authReasons: chain.reasons,
    ttlOk: ttl.ok,
    browserExecutableAvailable,
    liveFlags,
    reasons: Array.from(new Set(reasons)),
    warnings: Array.from(new Set(warnings)),
  };
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log('Usage: node scripts/exam_runner_preflight.js [--json] [--live]'); process.exit(0); }
  const r = runPreflight();
  if (args.json) console.log(JSON.stringify(r, null, 2));
  else console.log(JSON.stringify({ ok: r.ok, mode: r.mode, dryRunOk: r.dryRunOk, liveBlocked: r.liveBlocked, liveCode: r.liveCode, platforms: r.platforms, moduleCount: r.moduleCount, g4: r.g4, warnings: r.warnings, reasons: r.reasons }, null, 2));
  if (args.live) {
    if (!r.liveOk) process.exit(2);
  } else if (!r.dryRunOk) process.exit(1);
  process.exit(0);
}

module.exports = { runPreflight, parseArgs };
