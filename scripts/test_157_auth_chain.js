'use strict';
const T = require('./test_157_helpers');
const fs = require('fs');
const path = require('path');
const Auth = require('../lib/examRunnerAuth');
const V = require('../lib/examV17');

T.test('auth_chain', async () => {
  const taskDirReal = path.join(T.ROOT, 'dialogue', '157-生产执行器');
  const real = Auth.verifyAuthChain({ root: T.ROOT, taskDir: taskDirReal });
  // 生产根在生成 auth 前后都必须是“无 auth 的合法旧链”或“合法已授权链”，不得出现校验失败
  if (real.authExists) T.ok(real.ok === true && real.authOk === true, 'production auth chain valid: ' + JSON.stringify(real.reasons));
  else T.eq(real.reasons, ['AUTH_MISSING'], 'only auth missing');
  T.eq(real.policySha256, '8a0a978284e3d993379e4d2b535ff9cfe511dfc0d73e2e56aee24f361d5e2624', 'policy canonical hash');
  T.eq(real.hashes.taskCard, '33797243c094b929fa438bfec4ec28237693736e65e0c6a7ba8fbce00668b7cf', '13 hash');
  T.eq(real.hashes.verbatim, 'bfe6b01536a9afa38e2424ee38bb879dd9289b58771f44c44af76e1a3f15981c', '00 hash');
  const lg0 = Auth.liveGate({ root: T.ROOT, taskDir: taskDirReal });
  if (real.authExists) T.ok(lg0.ok === true, 'valid production auth opens live gate');
  else T.ok(lg0.ok === false && lg0.code === 'LIVE_AUTH_MISSING', 'live missing auth fail-closed');

  // 13 策略块禁止未来产物 hash（有环/后件引用）
  const bad = Auth.parsePolicyBlock('```exam-runner-auth\n' + JSON.stringify({ policyVersion: 'v1', taskId: 157, approvedBoardSha256: 'x' }) + '\n```');
  T.ok(bad.ok === false && bad.code === 'POLICY_FORBIDDEN_FUTURE_HASH', 'forbidden future hash rejected');
  // 13 不含自身/11 hash
  const txt13 = fs.readFileSync(path.join(taskDirReal, '13-任务卡.md'), 'utf8');
  T.ok(!txt13.includes(real.hashes.board) && !txt13.includes(real.hashes.taskCard), '13 no 11/self hash');

  // 临时 taskDir 副本 + 未来 auth：只读校验可行，且不会写生产
  const tmpDir = T.tmp('auth');
  try {
    for (const f of ['00-原话.md', '11-拍板.md', '13-任务卡.md']) fs.copyFileSync(path.join(taskDirReal, f), path.join(tmpDir, f));
    const scripts = Auth.runnerScriptsHash(T.ROOT);
    const parsed = Auth.parsePolicyBlock(fs.readFileSync(path.join(tmpDir, '13-任务卡.md'), 'utf8'));
    const policy = parsed.policy;
    const g4 = V.verifyG4Trust(T.ROOT, { checkFiles: false });
    const mkAuth = (over = {}) => Object.assign({
      authorizationId: 'test-auth', approvedBy: 'user', approvedAt: '2026-12-31T09:00:00+08:00',
      userLiveQuote: '测试用未来确认，不落生产', approvedBoardSha256: Auth.sha256File(path.join(tmpDir, '11-拍板.md')),
      approvedTaskCardSha256: Auth.sha256File(path.join(tmpDir, '13-任务卡.md')), policySha256: parsed.policySha256,
      verbatimSha256: Auth.sha256File(path.join(tmpDir, '00-原话.md')), liveConfigSha256: Auth.sha256File(path.join(T.ROOT, 'config', 'exam-runner.json')),
      runnerEntrySha256: Auth.sha256File(path.join(T.ROOT, 'scripts', 'exam_runner.js')), runnerScriptsSha256: scripts.sha256,
      g4Tag: policy.g4Tag, g4ManifestSha256: g4.digest, dispatchOwner: 'runner', paperContextBoundary: 'db_file_only', liveAuthorized: true,
      externalModels: ['deepseek', 'qwen', 'glm', 'chatgpt'], billing: { basis: 'actual_usage', paidOverflowTeacher: 'WorkBuddy', dailyMax: 20, authorized: true },
      firstOperatingDate: '2026-12-31', startWindow: null,
      sameDayRemaining: true, manualRunAuthorized: true, fileBridgeEnabled: false,
      undispatchedNormalPolicy: 'defer_offline_boot_until_done',
      graderMailbox: { authorized: false }, feedSourcesEnabled: false, opsTriggerEnabled: false,
      startupCatchUp: JSON.parse(JSON.stringify(parsed.policy.startupCatchUp)),
    }, over);
    fs.writeFileSync(path.join(tmpDir, 'exam-runner-auth.json'), JSON.stringify(mkAuth(), null, 2));
    const good = Auth.liveGate({ root: T.ROOT, taskDir: tmpDir });
    T.ok(good.ok === true, 'valid future auth passes: ' + JSON.stringify(good.reasons));
    // 篡改 config hash → 失效
    fs.writeFileSync(path.join(tmpDir, 'exam-runner-auth.json'), JSON.stringify(mkAuth({ liveConfigSha256: '0'.repeat(64) }), null, 2));
    const badGate = Auth.liveGate({ root: T.ROOT, taskDir: tmpDir });
    T.ok(badGate.ok === false && badGate.code === 'LIVE_AUTH_INVALID', 'config tamper rejected');
    T.ok(badGate.reasons.includes('AUTH_CONFIG_SHA_MISMATCH'), 'config mismatch reason');
  } finally { T.rm(tmpDir); }
  T.ok(Auth.loadAuth(taskDirReal).exists === real.authExists, 'production auth state consistent');
});

T.test('auth_chain_negative_matrix', async () => {
  const tmpRoot = T.tmp('authroot');
  const tmpTask = T.tmp('authtask');
  try {
    T.copyConfigs(tmpRoot);
    for (const rel of ['config/g4-trust.json', 'exam/g4-manifest.json']) {
      const dst = path.join(tmpRoot, rel); fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(T.ROOT, rel), dst);
    }
    const fileList = Object.keys(Auth.runnerScriptsHash(T.ROOT).manifest);
    for (const rel of fileList) {
      const dst = path.join(tmpRoot, rel); fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(T.ROOT, rel), dst);
    }
    for (const f of ['00-原话.md', '11-拍板.md', '13-任务卡.md']) fs.copyFileSync(path.join(T.ROOT, 'dialogue', '157-生产执行器', f), path.join(tmpTask, f));
    const parsed = Auth.parsePolicyBlock(fs.readFileSync(path.join(tmpTask, '13-任务卡.md'), 'utf8'));
    const policy = parsed.policy;
    const g4 = V.verifyG4Trust(tmpRoot, { checkFiles: false });
    const scripts = Auth.runnerScriptsHash(tmpRoot);
    const mkAuth = (over = {}) => Object.assign({
      authorizationId: 'neg-auth', approvedBy: 'user', approvedAt: '2026-12-31T09:00:00+08:00',
      userLiveQuote: '测试用未来确认，不落生产', approvedBoardSha256: Auth.sha256File(path.join(tmpTask, '11-拍板.md')),
      approvedTaskCardSha256: Auth.sha256File(path.join(tmpTask, '13-任务卡.md')), policySha256: parsed.policySha256,
      verbatimSha256: Auth.sha256File(path.join(tmpTask, '00-原话.md')), liveConfigSha256: Auth.sha256File(path.join(tmpRoot, 'config', 'exam-runner.json')),
      runnerEntrySha256: Auth.sha256File(path.join(tmpRoot, 'scripts', 'exam_runner.js')), runnerScriptsSha256: scripts.sha256,
      g4Tag: policy.g4Tag, g4ManifestSha256: g4.digest, dispatchOwner: 'runner', paperContextBoundary: 'db_file_only', liveAuthorized: true,
      externalModels: ['deepseek', 'qwen', 'glm', 'chatgpt'], billing: { basis: 'actual_usage', paidOverflowTeacher: 'WorkBuddy', dailyMax: 20, authorized: true },
      firstOperatingDate: '2026-12-31', startWindow: null,
      sameDayRemaining: true, manualRunAuthorized: true, fileBridgeEnabled: false,
      undispatchedNormalPolicy: 'defer_offline_boot_until_done',
      graderMailbox: { authorized: false }, feedSourcesEnabled: false, opsTriggerEnabled: false,
      startupCatchUp: JSON.parse(JSON.stringify(parsed.policy.startupCatchUp)),
    }, over);
    const authFile = path.join(tmpTask, 'exam-runner-auth.json');
    const writeAuth = (a) => fs.writeFileSync(authFile, JSON.stringify(a, null, 2));
    const gate = () => Auth.liveGate({ root: tmpRoot, taskDir: tmpTask });
    writeAuth(mkAuth());
    T.ok(gate().ok === true, 'base valid auth passes');
    // 写回执不改 11/13，仍通过
    fs.mkdirSync(path.join(tmpTask, 'outbox', 'evidence'), { recursive: true });
    fs.writeFileSync(path.join(tmpTask, 'outbox', 'evidence', 'receipt.json'), '{"receipt":true}');
    T.ok(gate().ok === true, 'receipt appended after auth still passes');
    // auth 字段负例
    const authNeg = [
      [{ liveAuthorized: false }, 'AUTH_LIVE_NOT_TRUE'],
      [{ dispatchOwner: 'doubao' }, 'AUTH_DISPATCH_OWNER_MISMATCH'],
      [{ dispatchOwner: undefined }, 'AUTH_DISPATCH_OWNER_MISMATCH'],
      [{ paperContextBoundary: 'chat_context' }, 'POLICY_CONTEXT_BOUNDARY_INVALID'],
      [{ paperContextBoundary: undefined }, 'POLICY_CONTEXT_BOUNDARY_INVALID'],
      [{ approvedBy: 'ai' }, 'AUTH_NOT_USER'],
      [{ approvedBoardSha256: '0'.repeat(64) }, 'AUTH_BOARD_SHA_MISMATCH'],
      [{ approvedTaskCardSha256: '0'.repeat(64) }, 'AUTH_TASK_CARD_SHA_MISMATCH'],
      [{ policySha256: '0'.repeat(64) }, 'AUTH_POLICY_SHA_MISMATCH'],
      [{ verbatimSha256: '0'.repeat(64) }, 'AUTH_VERBATIM_SHA_MISMATCH'],
      [{ liveConfigSha256: '0'.repeat(64) }, 'AUTH_CONFIG_SHA_MISMATCH'],
      [{ runnerEntrySha256: '0'.repeat(64) }, 'AUTH_ENTRY_SHA_MISMATCH'],
      [{ runnerScriptsSha256: '0'.repeat(64) }, 'AUTH_SCRIPTS_SHA_MISMATCH'],
      [{ g4ManifestSha256: '0'.repeat(64) }, 'AUTH_G4_SHA_MISMATCH'],
      [{ graderMailbox: { authorized: true } }, 'AUTH_GRADER_MAILBOX_EXCEEDS_POLICY'],
      [{ fileBridgeEnabled: true }, 'AUTH_FILE_BRIDGE_EXCEEDS_POLICY'],
      [{ feedSourcesEnabled: true }, 'AUTH_FEED_SOURCES_EXCEEDS_POLICY'],
      [{ opsTriggerEnabled: true }, 'AUTH_OPS_TRIGGER_EXCEEDS_POLICY'],
      [{ externalModels: ['deepseek', 'qwen', 'glm', 'chatgpt', 'doubao'] }, 'AUTH_EXTERNAL_MODELS_MISMATCH'],
      [{ startWindow: ['09:00', '09:35'] }, 'STARTUP_CATCH_UP_POLICY_MISMATCH'],
      [{ sameDayRemaining: false }, 'STARTUP_CATCH_UP_POLICY_MISMATCH'],
      [{ undispatchedNormalPolicy: 'close_not_carried' }, 'STARTUP_CATCH_UP_POLICY_MISMATCH'],
    ];
    for (const [over, code] of authNeg) {
      writeAuth(mkAuth(over));
      const g = gate();
      T.ok(g.ok === false && g.reasons.includes(code), 'auth neg ' + code + ' reasons=' + JSON.stringify(g.reasons));
    }
    // 旧窗口策略 allowFirstRunLateStart=false 不可继续通过
    const oldSc = JSON.parse(JSON.stringify(parsed.policy.startupCatchUp)); oldSc.allowFirstRunLateStart = false;
    writeAuth(mkAuth({ startupCatchUp: oldSc }));
    T.ok(gate().ok === false && gate().reasons.includes('STARTUP_CATCH_UP_POLICY_MISMATCH'), 'old allowFirstRunLateStart=false rejected');
    // 旧 156 auth 复用（缺 policy/verbatim/runnerScripts 等）
    writeAuth({ authorizationId: 'old-156', approvedBy: 'user', liveAuthorized: true, dispatchOwner: 'runner' });
    T.ok(gate().ok === false && gate().reasons.some((r) => r.startsWith('AUTH_FIELD_MISSING_')), 'old 156 auth rejected');
    writeAuth(mkAuth());
    T.ok(gate().ok === true, 'restore auth passes');
    // 改 11 任一字节必拒
    const p11 = path.join(tmpTask, '11-拍板.md'); const orig11 = fs.readFileSync(p11);
    fs.appendFileSync(p11, '\n');
    T.ok(gate().ok === false && gate().reasons.includes('AUTH_BOARD_SHA_MISMATCH'), 'tamper 11 rejected');
    fs.writeFileSync(p11, orig11);
    // 缺 00
    const p00 = path.join(tmpTask, '00-原话.md'); const orig00 = fs.readFileSync(p00);
    fs.unlinkSync(p00);
    T.ok(Auth.verifyAuthChain({ root: tmpRoot, taskDir: tmpTask }).reasons.includes('MISSING_00'), 'missing 00 rejected');
    fs.writeFileSync(p00, orig00);
    // 策略篡改：dispatchOwner / paperContextBoundary / 未来 hash / 自身 hash
    const p13 = path.join(tmpTask, '13-任务卡.md'); const orig13 = fs.readFileSync(p13, 'utf8');
    const policyNeg = [
      ['"dispatchOwner": "runner"', '"dispatchOwner": "doubao"', 'AUTH_DISPATCH_OWNER_MISMATCH'],
      ['"paperContextBoundary": "db_file_only"', '"paperContextBoundary": "chat_context"', 'POLICY_CONTEXT_BOUNDARY_INVALID'],
    ];
    for (const [from, to, code] of policyNeg) {
      fs.writeFileSync(p13, orig13.replace(from, to));
      const ch = Auth.verifyAuthChain({ root: tmpRoot, taskDir: tmpTask });
      T.ok(ch.ok === false && ch.reasons.includes(code), 'policy neg ' + code + ' reasons=' + JSON.stringify(ch.reasons));
    }
    fs.writeFileSync(p13, orig13.replace('"approvedVerbatimRounds"', '"approvedBoardSha256": "x", "approvedVerbatimRounds"'));
    T.ok(Auth.parsePolicyBlock(fs.readFileSync(p13, 'utf8')).code === 'POLICY_FORBIDDEN_FUTURE_HASH', 'policy future hash rejected');
    fs.writeFileSync(p13, orig13);
    // 配置侧 dispatchOwner / boundary 机检
    const pCfg = path.join(tmpRoot, 'config', 'exam-runner.json'); const origCfg = fs.readFileSync(pCfg, 'utf8');
    let cfgObj = JSON.parse(origCfg);
    fs.writeFileSync(pCfg, JSON.stringify(Object.assign({}, cfgObj, { dispatchOwner: 'doubao' }), null, 2));
    T.ok(Auth.verifyAuthChain({ root: tmpRoot, taskDir: tmpTask }).reasons.includes('AUTH_DISPATCH_OWNER_MISMATCH'), 'config dispatchOwner rejected');
    fs.writeFileSync(pCfg, JSON.stringify(Object.assign({}, cfgObj, { paperContextBoundary: 'chat_context' }), null, 2));
    T.ok(Auth.verifyAuthChain({ root: tmpRoot, taskDir: tmpTask }).reasons.includes('POLICY_CONTEXT_BOUNDARY_INVALID'), 'config boundary rejected');
    fs.writeFileSync(pCfg, origCfg);
    // G4 manifest 篡改
    const g4f = path.join(tmpRoot, 'exam', 'g4-manifest.json'); const origG4 = fs.readFileSync(g4f, 'utf8');
    const go = JSON.parse(origG4); go.files[0].sha256 = '0'.repeat(64); fs.writeFileSync(g4f, JSON.stringify(go));
    T.ok(Auth.verifyAuthChain({ root: tmpRoot, taskDir: tmpTask }).reasons.includes('G4_TRUST_INVALID'), 'g4 manifest tamper rejected');
    fs.writeFileSync(g4f, origG4);
    // runner 脚本篡改
    const ent = path.join(tmpRoot, 'scripts', 'exam_runner.js'); const origEnt = fs.readFileSync(ent, 'utf8');
    fs.appendFileSync(ent, '\n// tamper\n');
    const entCh = Auth.verifyAuthChain({ root: tmpRoot, taskDir: tmpTask });
    T.ok(entCh.reasons.includes('AUTH_ENTRY_SHA_MISMATCH') && entCh.reasons.includes('AUTH_SCRIPTS_SHA_MISMATCH'), 'runner tamper rejected');
    fs.writeFileSync(ent, origEnt);
    T.ok(gate().ok === true, 'all restored passes');
  } finally { T.rm(tmpRoot); T.rm(tmpTask); }
});
