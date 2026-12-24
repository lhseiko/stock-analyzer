'use strict';

/**
 * 调度器适配器接口（P1 fake/通用白名单 CLI 工厂 + P2 豆包专用适配器挂接）。
 *
 * 适配器接口：
 *   adapter = {
 *     name: string,
 *     kind: 'fake' | 'cli',
 *     isAvailable(): boolean | {available:boolean, reason?:string},
 *     invoke(ctx): Promise<{
 *       ok?: boolean,
 *       exitCode?: number|null,
 *       errorType?: string,
 *       unavailable?: boolean,
 *       timedOut?: boolean,
 *       killedConfirmed?: boolean,
 *       treeKillOk?: boolean,
 *       stderr?: string,
 *       stdout?: string
 *     }>,
 *     cancel?(): boolean
 *   }
 * ctx = {
 *   prompt: string,               // 只经 stdin 传给 CLI；调度器日志不记录
 *   target, targetRaw, task, reason, note,
 *   cwd, env, timeoutMs,
 *   heartbeat: () => Promise<boolean>,   // 租约续期（写回 WAKE 派发中时间）
 *   shouldStop: () => boolean,
 *   signal?: AbortSignal
 * }
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

function createFakeAdapter(opts = {}) {
  const name = opts.name || 'fake';
  const handler = typeof opts.handler === 'function' ? opts.handler : async () => ({ ok: true, exitCode: 0 });
  let unavailable = opts.available === false;
  const unavailableReason = opts.unavailableReason || 'CLI_MISSING';
  let cancelled = false;

  return {
    name,
    kind: 'fake',
    testOnly: true,
    isAvailable() {
      return unavailable ? { available: false, reason: unavailableReason } : true;
    },
    setAvailable(value, reason) {
      unavailable = value === false;
      return unavailableReason;
    },
    async invoke(ctx) {
      if (unavailable) return { ok: false, unavailable: true, errorType: unavailableReason, exitCode: null };
      cancelled = false;
      const signal = ctx && ctx.signal;
      const res = await handler(ctx || {}, { isCancelled: () => cancelled, signal });
      if (!res || typeof res !== 'object') return { ok: true, exitCode: 0 };
      return res;
    },
    cancel() {
      // fake 调用可立即丢弃；调度器会忽略晚到的 Promise 结果
      cancelled = true;
      return true;
    },
  };
}

const BASE_ENV_ALLOWLIST = ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LANG'];

/**
 * 最小环境变量白名单：
 * - 固定基础六项（各平台现有运行必需）；
 * - extraAllowlist 是适配器代码常量（如 LOCALAPPDATA），不从 WAKE/任务文本/任意配置读取；
 * - extraValues 是适配器代码固定常量（如 DOUBAO_CLI_NO_UPDATE_CHECK=1）。
 * 严禁整体继承 process.env 或带入任何凭据/token/业务密钥。
 */
function minimalEnv(extra, extraAllowlist) {
  const out = {};
  const allow = BASE_ENV_ALLOWLIST.slice();
  if (Array.isArray(extraAllowlist)) {
    for (const k of extraAllowlist) {
      if (typeof k === 'string' && k && !allow.includes(k)) allow.push(k);
    }
  }
  for (const k of allow) {
    if (typeof process.env[k] === 'string' && process.env[k] !== '') out[k] = process.env[k];
  }
  if (extra && typeof extra === 'object') {
    for (const [k, v] of Object.entries(extra)) {
      if (typeof v === 'string') out[k] = v;
    }
  }
  return out;
}

function isPidAliveLocal(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e && e.code === 'EPERM') return true;
    return false;
  }
}

/**
 * 终止子进程树（P2 B6）。Windows 使用系统固定绝对路径 taskkill.exe /PID <pid> /T /F，
 * shell:false，参数仅为本次 spawn 的数字 PID，不按进程名误杀其它同族进程。
 * 返回 treeKillOk 只代表 taskkill 命令成功；调用方仍需确认子进程退出与无晚写回。
 */
function terminateProcessTree(child) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) {
    return { attempted: false, ok: false, method: null, exitCode: null };
  }
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || '';
    const exe = sysRoot ? path.join(sysRoot, 'System32', 'taskkill.exe') : null;
    if (exe && path.isAbsolute(exe) && fs.existsSync(exe)) {
      try {
        const r = spawnSync(exe, ['/PID', String(child.pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          timeout: 5000,
          env: minimalEnv(),
        });
        return { attempted: true, ok: r.status === 0, method: 'taskkill', exitCode: r.status };
      } catch (e) {
        return { attempted: true, ok: false, method: 'taskkill', exitCode: null };
      }
    }
  }
  try {
    const ok = child.kill('SIGKILL');
    return { attempted: true, ok: Boolean(ok), method: 'child.kill', exitCode: null };
  } catch (_) {
    return { attempted: true, ok: false, method: 'child.kill', exitCode: null };
  }
}

/**
 * 通用白名单 CLI 适配器工厂。
 * - command 必须是绝对路径；args 在构造时固定；WAKE 内容绝不决定命令/参数；
 * - spawn shell:false；prompt 仅经 stdin（UTF-8）；
 * - env 由构造期固定 allowlist/extra 生成，调用期不从 WAKE/config 动态取；
 * - 超时终止子进程树；killedConfirmed 仅在确认退出（Windows 还需 taskkill 树成功）时为 true。
 */
function createWhitelistedCliAdapter(opts = {}) {
  const name = opts.name || 'cli';
  const command = opts.command;
  const args = opts.args === undefined ? [] : opts.args;
  const defaultTimeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 10 * 60 * 1000;
  if (typeof command !== 'string' || !path.isAbsolute(command)) {
    throw new Error('CLI adapter command 必须是绝对路径（白名单）');
  }
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
    throw new Error('CLI adapter args 必须是固定字符串数组');
  }
  const fixedArgs = args.slice();
  const fixedEnvAllowlist = Array.isArray(opts.envAllowlist) ? opts.envAllowlist.slice() : [];
  const fixedEnvExtra = opts.envExtra && typeof opts.envExtra === 'object' ? { ...opts.envExtra } : null;
  const fixedEnv = minimalEnv(fixedEnvExtra, fixedEnvAllowlist);
  let lastChild = null;
  let lastTreeKill = null;

  return {
    name,
    kind: 'cli',
    command,
    args: fixedArgs.slice(),
    env: { ...fixedEnv },
    isAvailable() {
      try {
        if (!fs.existsSync(command)) return { available: false, reason: 'CLI_MISSING' };
        return { available: true };
      } catch (_) {
        return { available: false, reason: 'CLI_CHECK_FAILED' };
      }
    },
    async invoke(ctx) {
      const timeoutMs = ctx && Number(ctx.timeoutMs) > 0 ? Number(ctx.timeoutMs) : defaultTimeoutMs;
      const cwd = ctx && ctx.cwd ? ctx.cwd : path.dirname(path.dirname(__dirname));
      if (!fs.existsSync(command)) {
        return { ok: false, unavailable: true, errorType: 'CLI_MISSING', exitCode: null };
      }
      if (ctx && typeof ctx.shouldStop === 'function' && ctx.shouldStop()) {
        return { ok: false, errorType: 'STOPPED_BEFORE_CALL', exitCode: null };
      }
      return await new Promise((resolve) => {
        let settled = false;
        let timedOut = false;
        let exitSeen = false;
        let exitCode = null;
        let signalSeen = null;
        let stdout = '';
        let stderr = '';
        let spawnError = null;
        let killTimer = null;
        let hardTimer = null;
        let graceTimer = null;
        let treeKilledOk = false;

        const child = spawn(command, fixedArgs, {
          cwd,
          env: ctx && ctx.env && typeof ctx.env === 'object' && !Array.isArray(ctx.env) ? ctx.env : fixedEnv,
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        lastChild = child;

        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(graceTimer);
          clearTimeout(hardTimer);
          clearTimeout(killTimer);
          resolve(result);
        };
        const graceMs = timeoutMs;
        graceTimer = setTimeout(() => {
          if (settled || exitSeen) return;
          timedOut = true;
          try { child.stdin.destroy(); } catch (_) { /* ignore */ }
          const tk = terminateProcessTree(child);
          lastTreeKill = tk;
          treeKilledOk = tk.ok;
          if (!tk.ok) {
            try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
          }
          // 给进程最多 800ms 退出确认
          killTimer = setTimeout(() => {
            if (!exitSeen) {
              try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
            }
          }, 200);
          hardTimer = setTimeout(() => {
            const dead = exitSeen || !isPidAliveLocal(child.pid);
            const confirmed = dead && (process.platform === 'win32' ? treeKilledOk : true);
            finish({
              ok: false,
              timedOut: true,
              killedConfirmed: confirmed,
              treeKillOk: treeKilledOk,
              errorType: 'TIMEOUT',
              exitCode: exitSeen ? exitCode : null,
              stdout,
              stderr,
            });
          }, 800);
        }, graceMs);

        child.stdout.on('data', (d) => {
          if (stdout.length < 65536) stdout += d.toString('utf8');
        });
        child.stderr.on('data', (d) => {
          if (stderr.length < 65536) stderr += d.toString('utf8');
        });
        child.on('error', (e) => {
          spawnError = e;
          if (e && (e.code === 'ENOENT' || e.code === 'EACCES')) {
            finish({ ok: false, unavailable: e.code === 'ENOENT', errorType: e.code === 'ENOENT' ? 'CLI_MISSING' : 'CLI_NOT_EXECUTABLE', exitCode: null });
          } else {
            finish({ ok: false, errorType: 'SPAWN_ERROR', exitCode: null });
          }
        });
        child.on('exit', (code, sig) => {
          exitSeen = true;
          exitCode = code;
          signalSeen = sig;
        });
        child.on('close', (code, sig) => {
          exitSeen = true;
          exitCode = code;
          signalSeen = sig;
          if (spawnError) return;
          if (timedOut) {
            const dead = exitSeen || !isPidAliveLocal(child.pid);
            const confirmed = dead && (process.platform === 'win32' ? treeKilledOk : true);
            finish({ ok: false, timedOut: true, killedConfirmed: confirmed, treeKillOk: treeKilledOk, errorType: 'TIMEOUT', exitCode: code, stdout, stderr });
            return;
          }
          if (code === 0) {
            finish({ ok: true, exitCode: 0, stdout, stderr });
          } else {
            finish({ ok: false, exitCode: code, errorType: code === null ? 'TERMINATED' : 'NON_ZERO_EXIT', stdout, stderr });
          }
        });

        try {
          child.stdin.end(String((ctx && ctx.prompt) || ''), 'utf8');
        } catch (_) { /* error 事件会处理 */ }
      });
    },
    cancel() {
      if (!lastChild) return true;
      const child = lastChild;
      if (!isPidAliveLocal(child.pid)) return true;
      const tk = terminateProcessTree(child);
      lastTreeKill = tk;
      if (!tk.ok) {
        try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      }
      const dead = !isPidAliveLocal(child.pid) || child.exitCode !== null || child.signalCode !== null;
      return Boolean(tk.ok && dead);
    },
    getLastTreeKill() {
      return lastTreeKill ? { ...lastTreeKill } : null;
    },
  };
}

// P2：豆包专用适配器（实现在 ./doubao.js；由硬编码注册表按名称取用）
function createDoubaoAdapter(opts = {}) {
  // 延迟 require，避免 index/doubao 循环依赖；doubao.js 复用本文件的工厂与 minimalEnv。
  return require('./doubao').createDoubaoAdapter(opts, {
    createWhitelistedCliAdapter,
    minimalEnv,
  });
}

module.exports = {
  createFakeAdapter,
  createWhitelistedCliAdapter,
  createDoubaoAdapter,
  minimalEnv,
  BASE_ENV_ALLOWLIST,
  terminateProcessTree,
};