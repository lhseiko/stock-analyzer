'use strict';
/**
 * 第 157 条 C4：无环线性授权链读取/校验。
 * 只读文件、算哈希；不写 00/11/13/config/runner，不创建 auth 文件，不联网不调模型。
 * 当前状态：无 exam-runner-auth.json → 只能 dry-run；--live 一律 fail-closed。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const V = require('./examV17');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const POLICY_BLOCK_RE = /```exam-runner-auth\s*\r?\n([\s\S]*?)\r?\n```/m;
const FORBIDDEN_POLICY_KEYS = new Set([
  'approvedBoardSha256', 'boardSha256', 'approvedTaskCardSha256', 'taskCardSha256',
  'liveConfigSha256', 'runnerEntrySha256', 'runnerScriptsSha256', 'configSha256',
  'authSha256', 'approvedAuthSha256', 'taskCard', 'board',
]);
const AUTH_REQUIRED_HASHES = [
  'approvedBoardSha256', 'approvedTaskCardSha256', 'policySha256', 'verbatimSha256',
  'liveConfigSha256', 'runnerEntrySha256', 'runnerScriptsSha256', 'g4ManifestSha256',
];
const STARTUP_CATCH_UP_FIELDS = [
  'localPassEnabled', 'collectExistingReplies', 'allowLiveDispatch', 'allowNewAttempt',
  'lateBootCatchUp', 'allowFirstRunLateStart', 'maxBoundaryReplayTradingDays', 'catchUpWindowPolicy',
];
const STARTUP_CATCH_UP_BOOL_FIELDS = [
  'localPassEnabled', 'collectExistingReplies', 'allowLiveDispatch', 'allowNewAttempt',
  'lateBootCatchUp', 'allowFirstRunLateStart',
];
const UNDISPATCHED_NORMAL_POLICY = 'defer_offline_boot_until_done';
const POLICY_CORE_FIELDS = [
  'firstOperatingDate', 'startWindow', 'sameDayRemaining', 'undispatchedNormalPolicy',
  'manualRunAuthorized', 'fileBridgeEnabled', 'externalModels', 'feedSourcesEnabled', 'opsTriggerEnabled',
];

function pickStartupCatchUp(sc) {
  if (!sc || typeof sc !== 'object' || Array.isArray(sc)) return null;
  const out = {};
  for (const k of STARTUP_CATCH_UP_FIELDS) out[k] = sc[k] === undefined ? null : sc[k];
  return out;
}
function pickPolicyCore(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  return {
    firstOperatingDate: obj.firstOperatingDate === undefined ? null : obj.firstOperatingDate,
    // 第12轮 13 v4：startWindow=null 与字段缺省等价，均表示取消固定开工门槛
    startWindow: obj.startWindow === undefined ? null : obj.startWindow,
    sameDayRemaining: obj.sameDayRemaining === true,
    undispatchedNormalPolicy: obj.undispatchedNormalPolicy === undefined ? null : obj.undispatchedNormalPolicy,
    manualRunAuthorized: obj.manualRunAuthorized === true,
    fileBridgeEnabled: obj.fileBridgeEnabled === true,
    externalModels: Array.isArray(obj.externalModels) ? obj.externalModels.slice() : null,
    feedSourcesEnabled: obj.feedSourcesEnabled === true,
    opsTriggerEnabled: obj.opsTriggerEnabled === true,
  };
}
function pickBilling(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  return {
    basis: b.basis === undefined ? null : b.basis,
    paidOverflowTeacher: b.paidOverflowTeacher === undefined ? null : b.paidOverflowTeacher,
    dailyMax: b.dailyMax === undefined ? null : b.dailyMax,
    authorized: b.authorized === true,
  };
}
function validatePolicyCoreShape(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'policy core missing' };
  }
  if (obj.startWindow !== null && obj.startWindow !== undefined) {
    return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'startWindow must be null' };
  }
  if (obj.sameDayRemaining !== true) {
    return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'sameDayRemaining must be true' };
  }
  if (obj.undispatchedNormalPolicy !== UNDISPATCHED_NORMAL_POLICY) {
    return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'undispatchedNormalPolicy must be ' + UNDISPATCHED_NORMAL_POLICY };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(obj.firstOperatingDate || ''))) {
    return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'bad firstOperatingDate' };
  }
  for (const k of ['manualRunAuthorized', 'fileBridgeEnabled', 'feedSourcesEnabled', 'opsTriggerEnabled']) {
    if (typeof obj[k] !== 'boolean') return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'bad bool ' + k };
  }
  if (!Array.isArray(obj.externalModels) || obj.externalModels.some((x) => typeof x !== 'string')) {
    return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'bad externalModels' };
  }
  return { ok: true, code: null, reason: null, value: pickPolicyCore(obj) };
}
function deepEqual(a, b) {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(sortDeep(a)) === JSON.stringify(sortDeep(b));
}
function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = sortDeep(v[k]);
    return o;
  }
  return v;
}
function validateStartupCatchUpShape(sc) {
  if (!sc || typeof sc !== 'object' || Array.isArray(sc)) {
    return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'startupCatchUp missing' };
  }
  for (const k of STARTUP_CATCH_UP_BOOL_FIELDS) {
    if (typeof sc[k] !== 'boolean') return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'bad bool ' + k };
  }
  if (!Number.isInteger(sc.maxBoundaryReplayTradingDays) || sc.maxBoundaryReplayTradingDays < 1 || sc.maxBoundaryReplayTradingDays > 365) {
    return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'bad maxBoundaryReplayTradingDays' };
  }
  if (!['existing_rules', 'late_boot_before_cutoff'].includes(sc.catchUpWindowPolicy)) {
    return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'bad catchUpWindowPolicy' };
  }
  if (sc.allowFirstRunLateStart !== true) {
    return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'allowFirstRunLateStart must be true' };
  }
  if (sc.collectExistingReplies === true && sc.allowLiveDispatch !== true) return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'collectExistingReplies requires allowLiveDispatch' };
  if (sc.allowNewAttempt === true && sc.allowLiveDispatch !== true) return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'allowNewAttempt requires allowLiveDispatch' };
  if (sc.lateBootCatchUp === true && (sc.allowNewAttempt !== true || sc.catchUpWindowPolicy !== 'late_boot_before_cutoff')) {
    return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'lateBootCatchUp requires allowNewAttempt + late_boot_before_cutoff' };
  }
  if (sc.lateBootCatchUp === false && sc.catchUpWindowPolicy === 'late_boot_before_cutoff') {
    return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'late_boot_before_cutoff requires lateBootCatchUp' };
  }
  return { ok: true, code: null, reason: null, value: pickStartupCatchUp(sc) };
}
function hasTopLevelStartupCatchUpFields(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return STARTUP_CATCH_UP_FIELDS.some((k) => Object.prototype.hasOwnProperty.call(obj, k));
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function safeRead(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
}
function safeJson(file) {
  const s = safeRead(file);
  if (s == null) return null;
  try { return JSON.parse(s); } catch (e) { return null; }
}
function sha256Canonical(obj) { return V.sha256Hex(V.canonicalize(obj)); }

function findForbiddenPolicyKeys(obj, prefix = '') {
  const found = [];
  if (!obj || typeof obj !== 'object') return found;
  for (const k of Object.keys(obj)) {
    const p = prefix ? prefix + '.' + k : k;
    if (FORBIDDEN_POLICY_KEYS.has(k)) found.push(p);
    if (obj[k] && typeof obj[k] === 'object' && !Array.isArray(obj[k])) found.push(...findForbiddenPolicyKeys(obj[k], p));
  }
  return found;
}

function parsePolicyBlock(taskCardText) {
  const m = POLICY_BLOCK_RE.exec(String(taskCardText || ''));
  if (!m) return { ok: false, code: 'POLICY_BLOCK_MISSING' };
  let policy;
  try { policy = JSON.parse(m[1]); } catch (e) { return { ok: false, code: 'POLICY_BLOCK_BAD_JSON', detail: e.message }; }
  const forbidden = findForbiddenPolicyKeys(policy);
  if (forbidden.length) return { ok: false, code: 'POLICY_FORBIDDEN_FUTURE_HASH', forbidden, policy };
  if (policy.taskId !== 157 || policy.policyVersion !== 'v1') return { ok: false, code: 'POLICY_VERSION_MISMATCH', policy };
  if (policy.dispatchOwner !== 'runner') return { ok: false, code: 'AUTH_DISPATCH_OWNER_MISMATCH', policy };
  if (policy.paperContextBoundary !== 'db_file_only') return { ok: false, code: 'POLICY_CONTEXT_BOUNDARY_INVALID', policy };
  if (hasTopLevelStartupCatchUpFields(policy)) return { ok: false, code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reason: 'top-level startupCatchUp fields', policy };
  const corev = validatePolicyCoreShape(policy);
  if (!corev.ok) return { ok: false, code: corev.code, reason: corev.reason, policy };
  const scv = validateStartupCatchUpShape(policy.startupCatchUp);
  if (!scv.ok) return { ok: false, code: scv.code, reason: scv.reason, policy };
  return { ok: true, policy, policySha256: sha256Canonical(policy) };
}

function parseApprovedHashes(boardText) {
  const t = String(boardText || '');
  // 11-拍板.md 按用户要求只追加不覆盖：取最后一次批准值（旧链仅历史）
  const pick = (k) => {
    const re = new RegExp('`?' + k + '`?\\s*[=:]\\s*`?([0-9a-f]{64})`?', 'gi');
    let m, last = null;
    while ((m = re.exec(t)) !== null) last = m[1];
    return last ? last.toLowerCase() : null;
  };
  return {
    approvedTaskCardSha256: pick('approvedTaskCardSha256'),
    approvedAuthPolicySha256: pick('approvedAuthPolicySha256'),
  };
}

/** 计算 runner 新 lib 文件集合哈希（排序 manifest 的 canonical hash） */
function runnerScriptsHash(root, extraFiles = []) {
  const files = [
    'scripts/exam_runner.js', 'scripts/exam_runner_preflight.js', 'scripts/exam_runner_dryrun.js',
    'scripts/exam_internal_review.js',
    'lib/examPlatforms.js', 'lib/examRunnerAuth.js', 'lib/examRunnerPlan.js', 'lib/examPaperSpecV17.js',
    'lib/examLocalMaterials.js', 'lib/examPaperRenderV17.js', 'lib/examV17IngestBridge.js',
    'lib/examRunnerRoutes.js', 'lib/examV17Ops.js', 'lib/examRunnerState.js', 'lib/examRunnerJournal.js',
    'lib/examRunnerMetrics.js', 'lib/examRunnerApiClient.js', 'lib/graderBridge.js', 'lib/transport/fake.js', 'lib/transport/fileBridge.js',
    'lib/transport/webCdp.js', 'lib/transport/webCdpClient.js', 'lib/examRunnerScheduler.js', 'lib/examRunnerPass.js',
    'lib/examRunnerTransportFactory.js', ...extraFiles,
  ].sort();
  const manifest = {};
  for (const rel of files) {
    const abs = path.join(root, rel);
    manifest[rel] = fs.existsSync(abs) ? sha256File(abs) : null;
  }
  return { sha256: sha256Canonical(manifest), manifest };
}

function loadAuth(taskDir) {
  const file = path.join(taskDir, 'exam-runner-auth.json');
  if (!fs.existsSync(file)) return { exists: false, file, auth: null };
  const auth = safeJson(file);
  if (!auth) return { exists: true, file, auth: null, error: 'AUTH_BAD_JSON' };
  return { exists: true, file, auth, sha256: sha256File(file) };
}

/**
 * 完整授权链校验。返回 {ok, dryRunOnly, reasons[], hashes...}
 * ok=true 仅代表“若存在 auth，则 auth 校验通过”；live 仍以 auth 文件存在且 liveAuthorized===true 为唯一闸门。
 */
function verifyAuthChain(opts = {}) {
  const root = path.resolve(opts.root || DEFAULT_ROOT);
  const taskDir = path.resolve(opts.taskDir || path.join(root, 'dialogue', '157-生产执行器'));
  const reasons = [];
  const f00 = path.join(taskDir, '00-原话.md');
  const f11 = path.join(taskDir, '11-拍板.md');
  const f13 = path.join(taskDir, '13-任务卡.md');
  const fCfg = path.join(root, 'config', 'exam-runner.json');
  const fEntry = path.join(root, 'scripts', 'exam_runner.js');
  for (const [name, f] of [['00', f00], ['11', f11], ['13', f13], ['config', fCfg]]) {
    if (!fs.existsSync(f)) reasons.push('MISSING_' + name);
  }
  const hashes = {
    verbatim: fs.existsSync(f00) ? sha256File(f00) : null,
    board: fs.existsSync(f11) ? sha256File(f11) : null,
    taskCard: fs.existsSync(f13) ? sha256File(f13) : null,
    config: fs.existsSync(fCfg) ? sha256File(fCfg) : null,
    runnerEntry: fs.existsSync(fEntry) ? sha256File(fEntry) : null,
  };
  // 配置侧归属/卷面边界机检（与 13 策略、auth、preflight、runner/webCdp 一致）
  const cfgObj = safeJson(fCfg);
  let cfgStartupCatchUp = null, cfgCore = null, cfgBilling = null;
  if (cfgObj) {
    if (cfgObj.dispatchOwner !== 'runner') reasons.push('AUTH_DISPATCH_OWNER_MISMATCH');
    if (cfgObj.paperContextBoundary !== 'db_file_only') reasons.push('POLICY_CONTEXT_BOUNDARY_INVALID');
    if (hasTopLevelStartupCatchUpFields(cfgObj.scheduler)) reasons.push('STARTUP_CATCH_UP_POLICY_MISMATCH');
    const cfgScv = validateStartupCatchUpShape(cfgObj.scheduler && cfgObj.scheduler.startupCatchUp);
    if (!cfgScv.ok) reasons.push(cfgScv.code); else cfgStartupCatchUp = cfgScv.value;
    const cfgCorev = validatePolicyCoreShape(cfgObj);
    if (!cfgCorev.ok) reasons.push(cfgCorev.code); else cfgCore = cfgCorev.value;
    cfgBilling = pickBilling(cfgObj.billing);
  }
  let policy = null, policySha256 = null, policyStartupCatchUp = null, policyCore = null, policyBilling = null;
  if (fs.existsSync(f13)) {
    const pr = parsePolicyBlock(safeRead(f13));
    if (!pr.ok) reasons.push(pr.code);
    else {
      policy = pr.policy; policySha256 = pr.policySha256;
      policyStartupCatchUp = pickStartupCatchUp(policy.startupCatchUp);
      policyCore = pickPolicyCore(policy);
      policyBilling = pickBilling(policy.billing);
    }
  }
  if (policyStartupCatchUp && cfgStartupCatchUp && !deepEqual(policyStartupCatchUp, cfgStartupCatchUp)) {
    if (cfgStartupCatchUp.lateBootCatchUp === true && policyStartupCatchUp.lateBootCatchUp !== true) reasons.push('LATE_BOOT_NOT_AUTHORIZED');
    else reasons.push('STARTUP_CATCH_UP_POLICY_MISMATCH');
  }
  if (policyCore && cfgCore && !deepEqual(policyCore, cfgCore)) {
    if (policyCore.fileBridgeEnabled === false && cfgCore.fileBridgeEnabled === true) reasons.push('CONFIG_FILE_BRIDGE_EXCEEDS_POLICY');
    else if (policyCore.feedSourcesEnabled === false && cfgCore.feedSourcesEnabled === true) reasons.push('CONFIG_FEED_SOURCES_EXCEEDS_POLICY');
    else if (policyCore.opsTriggerEnabled === false && cfgCore.opsTriggerEnabled === true) reasons.push('CONFIG_OPS_TRIGGER_EXCEEDS_POLICY');
    else if (!deepEqual(policyCore.externalModels, cfgCore.externalModels)) reasons.push('CONFIG_EXTERNAL_MODELS_MISMATCH');
    else reasons.push('STARTUP_CATCH_UP_POLICY_MISMATCH');
  }
  if (policyBilling && cfgBilling && policyBilling.authorized === false && cfgBilling.authorized === true) reasons.push('CONFIG_BILLING_EXCEEDS_POLICY');
  if (policy && cfgObj && policy.graderMailbox && policy.graderMailbox.authorized === false && cfgObj.graderMailbox && cfgObj.graderMailbox.authorized === true) reasons.push('CONFIG_GRADER_MAILBOX_EXCEEDS_POLICY');
  let board = null;
  if (fs.existsSync(f11)) board = parseApprovedHashes(safeRead(f11));
  if (policy) {
    if (hashes.verbatim && hashes.verbatim !== policy.verbatimSha256) reasons.push('VERBATIM_SHA_MISMATCH');
    if (board && board.approvedTaskCardSha256 && hashes.taskCard && board.approvedTaskCardSha256 !== hashes.taskCard) reasons.push('TASK_CARD_SHA_MISMATCH');
    if (board && board.approvedAuthPolicySha256 && policySha256 && board.approvedAuthPolicySha256 !== policySha256) reasons.push('POLICY_SHA_MISMATCH');
    if (board && (!board.approvedTaskCardSha256 || !board.approvedAuthPolicySha256)) reasons.push('BOARD_APPROVED_HASH_MISSING');
  }
  // G4 信任锚 + policy.g4ManifestSha256
  let g4 = null;
  try { g4 = V.verifyG4Trust(root, { checkFiles: false }); } catch (e) { g4 = { ok: false, reason: e.message }; }
  if (!g4 || !g4.ok) reasons.push('G4_TRUST_INVALID');
  else if (policy && policy.g4ManifestSha256 && policy.g4ManifestSha256 !== g4.digest) reasons.push('G4_MANIFEST_SHA_MISMATCH');

  const scriptsHash = fs.existsSync(fEntry) ? runnerScriptsHash(root, opts.extraFiles || []) : null;
  const authInfo = loadAuth(taskDir);
  let authOk = false;
  if (authInfo.exists) {
    const a = authInfo.auth;
    if (!a) reasons.push(authInfo.error || 'AUTH_BAD_JSON');
    else {
      for (const k of AUTH_REQUIRED_HASHES) if (!a[k]) reasons.push('AUTH_FIELD_MISSING_' + k);
      if (a.approvedBy !== 'user') reasons.push('AUTH_NOT_USER');
      if (a.liveAuthorized !== true) reasons.push('AUTH_LIVE_NOT_TRUE');
      if (a.dispatchOwner !== 'runner') reasons.push('AUTH_DISPATCH_OWNER_MISMATCH');
      if (a.paperContextBoundary !== 'db_file_only') reasons.push('POLICY_CONTEXT_BOUNDARY_INVALID');
      if (hasTopLevelStartupCatchUpFields(a)) reasons.push('STARTUP_CATCH_UP_POLICY_MISMATCH');
      const authCorev = validatePolicyCoreShape(a);
      if (!authCorev.ok) reasons.push(authCorev.code);
      else if (policyCore && !deepEqual(authCorev.value, policyCore)) {
        if (policyCore.fileBridgeEnabled === false && authCorev.value.fileBridgeEnabled === true) reasons.push('AUTH_FILE_BRIDGE_EXCEEDS_POLICY');
        else if (policyCore.feedSourcesEnabled === false && authCorev.value.feedSourcesEnabled === true) reasons.push('AUTH_FEED_SOURCES_EXCEEDS_POLICY');
        else if (policyCore.opsTriggerEnabled === false && authCorev.value.opsTriggerEnabled === true) reasons.push('AUTH_OPS_TRIGGER_EXCEEDS_POLICY');
        else if (!deepEqual(authCorev.value.externalModels, policyCore.externalModels)) reasons.push('AUTH_EXTERNAL_MODELS_MISMATCH');
        else reasons.push('STARTUP_CATCH_UP_POLICY_MISMATCH');
      }
      const authScv = validateStartupCatchUpShape(a.startupCatchUp);
      if (!authScv.ok) reasons.push(authScv.code);
      else {
        const authSc = authScv.value;
        if (policyStartupCatchUp && !deepEqual(authSc, policyStartupCatchUp)) {
          if (authSc.lateBootCatchUp === true && policyStartupCatchUp.lateBootCatchUp !== true) reasons.push('LATE_BOOT_NOT_AUTHORIZED');
          else reasons.push('STARTUP_CATCH_UP_POLICY_MISMATCH');
        }
        if (cfgStartupCatchUp && !deepEqual(authSc, cfgStartupCatchUp)) reasons.push('STARTUP_CATCH_UP_POLICY_MISMATCH');
      }
      if (a.approvedBoardSha256 && hashes.board && a.approvedBoardSha256 !== hashes.board) reasons.push('AUTH_BOARD_SHA_MISMATCH');
      if (a.approvedTaskCardSha256 && hashes.taskCard && a.approvedTaskCardSha256 !== hashes.taskCard) reasons.push('AUTH_TASK_CARD_SHA_MISMATCH');
      if (a.policySha256 && policySha256 && a.policySha256 !== policySha256) reasons.push('AUTH_POLICY_SHA_MISMATCH');
      if (a.verbatimSha256 && hashes.verbatim && a.verbatimSha256 !== hashes.verbatim) reasons.push('AUTH_VERBATIM_SHA_MISMATCH');
      if (a.liveConfigSha256 && hashes.config && a.liveConfigSha256 !== hashes.config) reasons.push('AUTH_CONFIG_SHA_MISMATCH');
      if (a.runnerEntrySha256 && hashes.runnerEntry && a.runnerEntrySha256 !== hashes.runnerEntry) reasons.push('AUTH_ENTRY_SHA_MISMATCH');
      if (a.runnerScriptsSha256 && scriptsHash && a.runnerScriptsSha256 !== scriptsHash.sha256) reasons.push('AUTH_SCRIPTS_SHA_MISMATCH');
      if (a.g4ManifestSha256 && g4 && g4.digest && a.g4ManifestSha256 !== g4.digest) reasons.push('AUTH_G4_SHA_MISMATCH');
      if (!a.userLiveQuote || !a.approvedAt) reasons.push('AUTH_FUTURE_CONFIRM_MISSING');
      // 禁止策略块中的授权项反向放宽
      if (policy && policy.billing && policy.billing.authorized === false && a.billing && a.billing.authorized === true) reasons.push('AUTH_BILLING_EXCEEDS_POLICY');
      if (policy && policy.graderMailbox && policy.graderMailbox.authorized === false && a.graderMailbox && a.graderMailbox.authorized === true) reasons.push('AUTH_GRADER_MAILBOX_EXCEEDS_POLICY');
      authOk = reasons.length === 0;
    }
  } else {
    reasons.push('AUTH_MISSING');
  }
  return {
    ok: reasons.length === 0,
    authOk,
    dryRunOnly: !authInfo.exists || !authOk,
    authExists: authInfo.exists,
    auth: authInfo.auth || null,
    authFile: authInfo.file,
    authSha256: authInfo.sha256 || null,
    policy,
    policySha256,
    startupCatchUp: policyStartupCatchUp,
    hashes,
    scriptsHash,
    g4Digest: g4 && g4.digest || null,
    reasons: Array.from(new Set(reasons)),
  };
}

/** 任何 --live 必须在调用此函数且 ok=true 后才可继续。 */
function liveGate(opts = {}) {
  const chain = verifyAuthChain(opts);
  if (!chain.authExists) return { ok: false, code: 'LIVE_AUTH_MISSING', reasons: chain.reasons, chain };
  if (!chain.authOk) return { ok: false, code: 'LIVE_AUTH_INVALID', reasons: chain.reasons, chain };
  return { ok: true, code: null, reasons: [], chain };
}

/**
 * 自动 --catch-up-pass 门检（与手动 --live/--run-day 分离；manualRunAuthorized 不参与、不替代）。
 * 返回 mode:'authorized' 或 mode:'local_only'（fail-closed，不构造 transport）。
 */
function startupCatchUpGate(opts = {}) {
  const root = path.resolve(opts.root || DEFAULT_ROOT);
  const taskDir = path.resolve(opts.taskDir || path.join(root, 'dialogue', '157-生产执行器'));
  let cfg = opts.config || null;
  if (!cfg) {
    try {
      const EP = require('./examPlatforms');
      cfg = EP.safeLoadRunnerConfig({ configPath: opts.configPath || path.join(root, 'config', 'exam-runner.json') }) || {};
    } catch (e) { cfg = {}; }
  }
  const chain = verifyAuthChain({ root, taskDir, extraFiles: opts.extraFiles });
  const sched = (cfg && cfg.scheduler) || {};
  if (hasTopLevelStartupCatchUpFields(sched)) {
    return { ok: false, mode: 'local_only', code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reasons: ['TOP_LEVEL_STARTUP_CATCH_UP_FIELD'], chain, config: cfg };
  }
  const cfgv = validateStartupCatchUpShape(sched.startupCatchUp);
  if (!cfgv.ok) return { ok: false, mode: 'local_only', code: cfgv.code, reasons: [cfgv.reason], chain, config: cfg };
  const cfgCorev = validatePolicyCoreShape(cfg);
  if (!cfgCorev.ok) return { ok: false, mode: 'local_only', code: cfgCorev.code, reasons: [cfgCorev.reason], chain, config: cfg };
  const policySc = chain.policy ? pickStartupCatchUp(chain.policy.startupCatchUp) : null;
  if (!policySc) return { ok: false, mode: 'local_only', code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reasons: ['POLICY_STARTUP_CATCH_UP_MISSING'], chain, config: cfg };
  const policyCore = chain.policy ? pickPolicyCore(chain.policy) : null;
  if (!policyCore || !deepEqual(cfgCorev.value, policyCore)) {
    return { ok: false, mode: 'local_only', code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reasons: ['POLICY_CONFIG_CORE_MISMATCH'], chain, config: cfg };
  }
  if (cfgv.value.lateBootCatchUp === true && policySc.lateBootCatchUp !== true) {
    return { ok: false, mode: 'local_only', code: 'LATE_BOOT_NOT_AUTHORIZED', reasons: ['LATE_BOOT_NOT_AUTHORIZED'], chain, config: cfg };
  }
  if (!deepEqual(cfgv.value, policySc)) {
    return { ok: false, mode: 'local_only', code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reasons: ['POLICY_CONFIG_STARTUP_CATCH_UP_MISMATCH'], chain, config: cfg };
  }
  if (sched.owner !== 'workbench_process' || sched.mode !== 'startup_catch_up_and_tick') {
    return { ok: false, mode: 'local_only', code: 'STARTUP_CATCH_UP_POLICY_MISMATCH', reasons: ['SCHEDULER_OWNER_OR_MODE_INVALID'], chain, config: cfg };
  }
  if (!chain.authExists) return { ok: false, mode: 'local_only', code: 'LIVE_AUTH_MISSING', reasons: chain.reasons, chain, config: cfg };
  if (!chain.authOk) {
    const coreMismatch = ['STARTUP_CATCH_UP_POLICY_MISMATCH', 'AUTH_EXTERNAL_MODELS_MISMATCH', 'AUTH_FILE_BRIDGE_EXCEEDS_POLICY', 'AUTH_FEED_SOURCES_EXCEEDS_POLICY', 'AUTH_OPS_TRIGGER_EXCEEDS_POLICY']
      .some((r) => chain.reasons.includes(r));
    const code = chain.reasons.includes('LATE_BOOT_NOT_AUTHORIZED') ? 'LATE_BOOT_NOT_AUTHORIZED'
      : (coreMismatch ? 'STARTUP_CATCH_UP_POLICY_MISMATCH' : 'LIVE_AUTH_INVALID');
    return { ok: false, mode: 'local_only', code, reasons: chain.reasons, chain, config: cfg };
  }
  const authSc = pickStartupCatchUp(chain.auth && chain.auth.startupCatchUp);
  if (!authSc || !deepEqual(authSc, policySc)) {
    const code = authSc && authSc.lateBootCatchUp === true && policySc.lateBootCatchUp !== true ? 'LATE_BOOT_NOT_AUTHORIZED' : 'STARTUP_CATCH_UP_POLICY_MISMATCH';
    return { ok: false, mode: 'local_only', code, reasons: [code], chain, config: cfg };
  }
  if (cfg.enabled !== true || cfg.live !== true) {
    return { ok: false, mode: 'local_only', code: 'LIVE_CONFIG_DISABLED', reasons: ['LIVE_CONFIG_DISABLED'], chain, config: cfg };
  }
  return {
    ok: true, mode: 'authorized', code: null, reasons: [], chain, config: cfg,
    startupCatchUp: policySc,
    startWindow: policyCore.startWindow,
    sameDayRemaining: policyCore.sameDayRemaining,
    allowFirstRunLateStart: policySc.allowFirstRunLateStart === true,
    undispatchedNormalPolicy: policyCore.undispatchedNormalPolicy,
    transportAllowed: policySc.allowLiveDispatch === true,
    fetchReplyAllowed: policySc.allowLiveDispatch === true && policySc.collectExistingReplies === true,
    sendAllowed: policySc.allowLiveDispatch === true && policySc.allowNewAttempt === true,
    lateBootCatchUp: policySc.lateBootCatchUp === true,
    maxBoundaryReplayTradingDays: policySc.maxBoundaryReplayTradingDays,
    catchUpWindowPolicy: policySc.catchUpWindowPolicy,
  };
}

module.exports = {
  POLICY_BLOCK_RE,
  FORBIDDEN_POLICY_KEYS,
  STARTUP_CATCH_UP_FIELDS,
  STARTUP_CATCH_UP_BOOL_FIELDS,
  UNDISPATCHED_NORMAL_POLICY,
  POLICY_CORE_FIELDS,
  pickStartupCatchUp,
  validateStartupCatchUpShape,
  pickPolicyCore,
  validatePolicyCoreShape,
  pickBilling,
  hasTopLevelStartupCatchUpFields,
  deepEqual,
  sha256File,
  sha256Canonical,
  runnerScriptsHash,
  parsePolicyBlock,
  parseApprovedHashes,
  loadAuth,
  verifyAuthChain,
  liveGate,
  startupCatchUpGate,
};
