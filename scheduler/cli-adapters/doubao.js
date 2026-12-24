'use strict';

/**
 * 第 97 条 P2 · 豆包 CLI 专用适配器（仅豆包单家）。
 *
 * 固定入口（硬编码绝对路径，不接受 WAKE/config 传入命令/路径）：
 *   D:\nodejs\node.exe
 *   D:\nodejs\node_modules\@bytedance\doubao-cli\scripts\run.cjs
 * 适用版本：doubao CLI 2.41.1。
 *
 * 安全边界：
 * - spawn shell:false；prompt 只经 stdin（-p -）；argv 构造后固定；
 * - env 只放基础六项 + LOCALAPPDATA（实测最小集）+ 固定 DOUBAO_CLI_NO_UPDATE_CHECK=1；
 * - 永不添加 --dangerously-bypass-approvals-and-sandbox；
 * - always_allow 只由 wake_scheduler 在 P2 行级白名单 + 水位同时生效时传入本次调用，
 *   不是全局默认，不来自 WAKE/任务文本。
 */

const fs = require('fs');
const path = require('path');

const DOUBAO_NODE_PATH = 'D:\\nodejs\\node.exe';
const DOUBAO_RUN_CJS = 'D:\\nodejs\\node_modules\\@bytedance\\doubao-cli\\scripts\\run.cjs';
const DOUBAO_PACKAGE_JSON = 'D:\\nodejs\\node_modules\\@bytedance\\doubao-cli\\package.json';
const DOUBAO_VERSION = '2.41.1';
const DOUBAO_ENV_ALLOWLIST = ['LOCALAPPDATA'];
const DOUBAO_ENV_EXTRA = { DOUBAO_CLI_NO_UPDATE_CHECK: '1' };
const ALLOWED_PERMISSION_MODES = ['ask_always', 'ask_risky', 'always_allow'];
const FORBIDDEN_BYPASS_FLAG = '--dangerously-bypass-approvals-and-sandbox';

function defaultNativeExePath() {
  const local = process.env.LOCALAPPDATA;
  if (typeof local !== 'string' || !path.isAbsolute(local)) return null;
  return path.join(local, 'doubao_cli', 'app', 'current', 'doubao.exe');
}

function buildDoubaoArgs(projectRoot, permissionMode) {
  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) {
    throw new Error('豆包适配器 projectRoot 必须是绝对路径');
  }
  if (!ALLOWED_PERMISSION_MODES.includes(permissionMode)) {
    throw new Error('豆包适配器 permissionMode 仅允许 ask_always / ask_risky / always_allow');
  }
  const args = ['-C', projectRoot, '--permission-mode', permissionMode, '--json', '-p', '-'];
  if (args.includes(FORBIDDEN_BYPASS_FLAG)) {
    throw new Error('禁止使用 bypass 参数');
  }
  return args;
}

function checkDoubaoPreflight(opts = {}) {
  const nodePath = opts.nodePath || DOUBAO_NODE_PATH;
  const runCjsPath = opts.runCjsPath || DOUBAO_RUN_CJS;
  const packageJsonPath = opts.packageJsonPath || DOUBAO_PACKAGE_JSON;
  const expectedVersion = opts.expectedVersion || DOUBAO_VERSION;
  const nativeExePath = opts.nativeExePath === undefined ? defaultNativeExePath() : opts.nativeExePath;

  if (typeof nodePath !== 'string' || !path.isAbsolute(nodePath) || !fs.existsSync(nodePath)) {
    return { available: false, reason: 'CLI_MISSING', detail: 'node' };
  }
  if (typeof runCjsPath !== 'string' || !path.isAbsolute(runCjsPath) || !fs.existsSync(runCjsPath)) {
    return { available: false, reason: 'CLI_MISSING', detail: 'run.cjs' };
  }
  let actualVersion = null;
  try {
    actualVersion = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')).version || null;
  } catch (_) {
    actualVersion = null;
  }
  if (actualVersion !== expectedVersion) {
    return { available: false, reason: 'CLI_VERSION_MISMATCH', expectedVersion, actualVersion };
  }
  if (!nativeExePath || typeof nativeExePath !== 'string' || !path.isAbsolute(nativeExePath) || !fs.existsSync(nativeExePath)) {
    return { available: false, reason: 'CLI_RUNTIME_MISSING', expectedVersion, actualVersion };
  }
  return {
    available: true,
    reason: null,
    version: actualVersion,
    nodePath,
    runCjsPath,
    packageJsonPath,
    nativeExePath,
  };
}

function createDoubaoAdapter(opts = {}, helpers = {}) {
  const factory = helpers.createWhitelistedCliAdapter || ((o) => require('./index').createWhitelistedCliAdapter(o));
  const projectRoot = path.resolve(opts.projectRoot || path.resolve(__dirname, '..', '..'));
  const permissionMode = opts.permissionMode || 'ask_risky';
  const nodePath = opts.nodePath || DOUBAO_NODE_PATH;
  const runCjsPath = opts.runCjsPath || DOUBAO_RUN_CJS;
  const packageJsonPath = opts.packageJsonPath || DOUBAO_PACKAGE_JSON;
  const expectedVersion = opts.expectedVersion || DOUBAO_VERSION;
  const nativeExePath = opts.nativeExePath;
  const cliArgs = buildDoubaoArgs(projectRoot, permissionMode);
  if (typeof runCjsPath !== 'string' || !path.isAbsolute(runCjsPath)) {
    throw new Error('豆包适配器 runCjsPath 必须是绝对路径');
  }
  const args = [runCjsPath, ...cliArgs];

  const preflightOpts = { nodePath, runCjsPath, packageJsonPath, expectedVersion, nativeExePath };
  const base = factory({
    name: 'doubao',
    command: nodePath,
    args,
    envAllowlist: DOUBAO_ENV_ALLOWLIST,
    envExtra: DOUBAO_ENV_EXTRA,
  });

  return {
    name: 'doubao',
    kind: 'cli',
    vendor: 'doubao-cli',
    version: expectedVersion,
    permissionMode,
    command: nodePath,
    args: base.args.slice(),
    projectRoot,
    env: { ...base.env },
    preflight() {
      return checkDoubaoPreflight(preflightOpts);
    },
    isAvailable() {
      const pf = checkDoubaoPreflight(preflightOpts);
      if (!pf.available) return { available: false, reason: pf.reason };
      return { available: true };
    },
    async invoke(ctx) {
      const pf = checkDoubaoPreflight(preflightOpts);
      if (!pf.available) {
        return { ok: false, unavailable: true, errorType: pf.reason, exitCode: null };
      }
      const res = await base.invoke(ctx);
      if (res && typeof res.stdout === 'string') {
        const trimmed = res.stdout.trim();
        if (trimmed) {
          try {
            JSON.parse(trimmed);
            res.jsonParsed = true;
          } catch (_) {
            res.jsonParsed = false;
          }
        }
      }
      return { ...res, vendor: 'doubao-cli', version: expectedVersion, permissionMode };
    },
    cancel() {
      return base.cancel();
    },
    getLastTreeKill() {
      return typeof base.getLastTreeKill === 'function' ? base.getLastTreeKill() : null;
    },
  };
}

module.exports = {
  DOUBAO_NODE_PATH,
  DOUBAO_RUN_CJS,
  DOUBAO_PACKAGE_JSON,
  DOUBAO_VERSION,
  DOUBAO_ENV_ALLOWLIST,
  DOUBAO_ENV_EXTRA,
  ALLOWED_PERMISSION_MODES,
  FORBIDDEN_BYPASS_FLAG,
  buildDoubaoArgs,
  checkDoubaoPreflight,
  createDoubaoAdapter,
};