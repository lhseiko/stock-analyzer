#!/usr/bin/env node
'use strict';
/**
 * scripts/desktop_launcher.js — 第 153 条桌面启动器（替代被 SAC 拦截的 start.vbs 桌面外壳）
 *
 * 设计边界（见 dialogue/153-桌面启动被拦/13-任务卡.md）：
 *   - 不关闭/修改 Windows 智能应用控制，不改注册表/组策略；
 *   - 只读解析 start.vbs 的 EXAM_OUTSOURCE / EXAM_M008_LOCAL_CARD 并强制继承，
 *     缺失/非法/重复即 fail-closed 拒绝启动；apply_outsource_switch.js 仍是唯一写入口；
 *   - 子进程固定用 process.execPath（D:\nodejs\node.exe）启动 server.js，全链不使用裸 node、不依赖 PATH；
 *   - 支持 --check / --dry-run 零副作用模式。
 */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const PORT = '3005';
const BROWSER_URL = 'http://localhost:3005';
const READY_TIMEOUT_MS = 12000;
const READY_POLL_MS = 100;
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_RETENTION_DAYS = 14;

const VBS_OUTSOURCE_RE = /^WshShell\.Environment\("PROCESS"\)\("EXAM_OUTSOURCE"\)\s*=\s*"(on|off)"\s*$/;
const VBS_M008_RE = /^WshShell\.Environment\("PROCESS"\)\("EXAM_M008_LOCAL_CARD"\)\s*=\s*"(on|off)"\s*$/;
const VBS_M099_RE = /^WshShell\.Environment\("PROCESS"\)\("EXAM_M099_LOCAL"\)\s*=\s*"(on|off)"\s*$/;

function launchError(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

function extractMarker(vbsText, key, re) {
  const lines = String(vbsText == null ? '' : vbsText).replace(/^\uFEFF/, '').split(/\r?\n/);
  const needle = '"' + key + '"';
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(needle)) hits.push({ index: i + 1, line: lines[i] });
  }
  if (hits.length === 0) {
    throw launchError('MARKER_MISSING_' + key, key + ' 标记缺失（start.vbs）');
  }
  if (hits.length > 1) {
    throw launchError('MARKER_DUPLICATE_' + key, key + ' 标记重复（start.vbs 行 ' + hits.map((h) => h.index).join(',') + '）');
  }
  const m = hits[0].line.match(re);
  if (!m) {
    throw launchError('MARKER_INVALID_' + key, key + ' 标记非法（start.vbs 行 ' + hits[0].index + '）');
  }
  return m[1];
}

/** [第154条 S2] 可选第三标记：不存在返回 undefined；重复/非法仍抛 fail-closed 错误。 */
function extractOptionalMarker(vbsText, key, re) {
  const lines = String(vbsText == null ? '' : vbsText).replace(/^\uFEFF/, '').split(/\r?\n/);
  const needle = '"' + key + '"';
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(needle)) hits.push({ index: i + 1, line: lines[i] });
  }
  if (hits.length === 0) return undefined;
  if (hits.length > 1) {
    throw launchError('MARKER_DUPLICATE_' + key, key + ' 标记重复（start.vbs 行 ' + hits.map((h) => h.index).join(',') + '）');
  }
  const m = hits[0].line.match(re);
  if (!m) {
    throw launchError('MARKER_INVALID_' + key, key + ' 标记非法（start.vbs 行 ' + hits[0].index + '）');
  }
  return m[1];
}

/** 只读解析 start.vbs 两个 149 必选开关标记 + 第154条可选第三标记；异常一律抛 fail-closed 错误。 */
function parseStartMarkers(vbsText) {
  const markers = {
    examOutsource: extractMarker(vbsText, 'EXAM_OUTSOURCE', VBS_OUTSOURCE_RE),
    m008LocalCard: extractMarker(vbsText, 'EXAM_M008_LOCAL_CARD', VBS_M008_RE),
  };
  const m099Local = extractOptionalMarker(vbsText, 'EXAM_M099_LOCAL', VBS_M099_RE);
  if (m099Local !== undefined) markers.m099Local = m099Local;
  return markers;
}

/** 强制继承 start.vbs 标记，并固定桌面启动所需环境变量；EXAM_M099_LOCAL 仅第三标记存在时强制覆盖。 */
function buildLaunchEnv(baseEnv, markers) {
  const env = Object.assign({}, baseEnv || {});
  env.PORT = PORT;
  env.SA_NO_AUTO_OPEN = '1';
  env.SA_NO_BG_AI = '1';
  env.EXAM_OUTSOURCE = markers.examOutsource;
  env.EXAM_M008_LOCAL_CARD = markers.m008LocalCard;
  if (markers && Object.prototype.hasOwnProperty.call(markers, 'm099Local') && markers.m099Local !== undefined) {
    env.EXAM_M099_LOCAL = markers.m099Local;
  }
  return env;
}

/** 解析 netstat -ano 输出中监听指定端口的 PID（去重）。 */
function parseListeningPids(netstatOutput, port) {
  const targetPort = String(port || PORT);
  const pids = [];
  const lines = String(netstatOutput || '').split(/\r?\n/);
  for (const line of lines) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    if (String(cols[0]).toUpperCase() !== 'TCP') continue;
    if (String(cols[3]).toUpperCase() !== 'LISTENING') continue;
    if (!String(cols[1]).endsWith(':' + targetPort)) continue;
    const pid = Number(cols[4]);
    if (Number.isInteger(pid) && pid > 0 && !pids.includes(pid)) pids.push(pid);
  }
  return pids;
}

function defaultRunSync(command, args, options) {
  return spawnSync(command, args, Object.assign({ encoding: 'utf8', windowsHide: true }, options || {}));
}

/** 清理旧的 3005 监听（只杀监听该端口的 PID；命令走 netstat/taskkill）。 */
function killPort3005(options) {
  const opts = options || {};
  const runSync = opts.runSync || defaultRunSync;
  const port = String(opts.port || PORT);
  const r = runSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
  if (!r || r.status !== 0) {
    return { pids: [], attempted: [], failures: [{ step: 'netstat', status: r && r.status }] };
  }
  const pids = parseListeningPids(r.stdout, port);
  const attempted = [];
  const failures = [];
  for (const pid of pids) {
    if (pid === process.pid) continue;
    const k = runSync('taskkill', ['/F', '/PID', String(pid)], { encoding: 'utf8', windowsHide: true });
    attempted.push(pid);
    if (!k || k.status !== 0) failures.push({ pid, status: k && k.status });
  }
  return { pids, attempted, failures };
}

function formatDate(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 5MB 轮转 + 保留 14 天（对齐 start.vbs RotateServerLog 行为）。 */
function rotateServerLog(logFile, options) {
  const opts = options || {};
  const f = opts.fsImpl || fs;
  const now = opts.now instanceof Date ? opts.now : new Date();
  const logDir = path.dirname(logFile);
  let rotated = false;
  try {
    if (!f.existsSync(logFile)) return { rotated: false };
    if (f.statSync(logFile).size > LOG_MAX_BYTES) {
      const arch = path.join(logDir, 'server.' + formatDate(now) + '.log');
      if (f.existsSync(arch)) f.unlinkSync(arch);
      f.renameSync(logFile, arch);
      rotated = true;
    }
    if (f.existsSync(logDir)) {
      const dayMs = 24 * 60 * 60 * 1000;
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      for (const name of f.readdirSync(logDir)) {
        const m = /^server\.(\d{4})-(\d{2})-(\d{2})\.log$/.exec(name);
        if (!m) continue;
        const fd = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
        if (Math.floor((today - fd) / dayMs) > LOG_RETENTION_DAYS) {
          try { f.unlinkSync(path.join(logDir, name)); } catch (e) { /* ignore */ }
        }
      }
    }
  } catch (e) {
    return { rotated, error: String(e && e.message || e) };
  }
  return { rotated };
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));
  } catch (e) {
    const end = Date.now() + Math.max(0, ms);
    while (Date.now() < end) { /* fallback busy wait */ }
  }
}

/** 轮询 .server-ready（最多 timeoutMs），不抛异常。 */
function pollReady(readyFile, options) {
  const opts = options || {};
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : READY_TIMEOUT_MS;
  const pollMs = Number.isFinite(opts.pollMs) ? opts.pollMs : READY_POLL_MS;
  const sleep = opts.sleepImpl || sleepSync;
  const exists = opts.existsImpl || fs.existsSync;
  const start = Date.now();
  for (;;) {
    if (exists(readyFile)) return true;
    const left = timeoutMs - (Date.now() - start);
    if (left <= 0) return false;
    sleep(Math.min(pollMs, left));
  }
}

function openBrowser(url, options) {
  const opts = options || {};
  const spawnImpl = opts.spawnImpl || spawn;
  const target = url || BROWSER_URL;
  const child = spawnImpl('cmd.exe', ['/c', 'start', '', target], {
    windowsHide: true,
    detached: true,
    stdio: 'ignore',
  });
  if (child && typeof child.unref === 'function') child.unref();
  return child;
}

function resolveNodePath(execPath) {
  const p = execPath || process.execPath;
  if (!p || typeof p !== 'string' || !path.isAbsolute(p)) {
    throw launchError('NODE_PATH_NOT_ABSOLUTE', 'node 必须使用绝对路径（process.execPath），禁止裸 node/PATH：' + String(p));
  }
  return p;
}

function readPlanConfig(options) {
  const opts = options || {};
  const root = opts.root || PROJECT_ROOT;
  const execPath = opts.execPath || process.execPath;
  const f = opts.fsImpl || fs;
  const vbsPath = path.join(root, 'start.vbs');
  if (!f.existsSync(vbsPath)) throw launchError('START_VBS_MISSING', '找不到 start.vbs：' + vbsPath);
  const markers = parseStartMarkers(f.readFileSync(vbsPath, 'utf8'));
  const nodePath = resolveNodePath(execPath);
  if (!f.existsSync(nodePath)) throw launchError('NODE_PATH_NOT_FOUND', '找不到 node 绝对路径：' + nodePath);
  const serverJs = path.join(root, 'server.js');
  if (!f.existsSync(serverJs)) throw launchError('SERVER_JS_MISSING', '找不到 server.js：' + serverJs);
  const envPreview = buildLaunchEnv(opts.env || process.env, markers);
  return {
    root,
    vbsPath,
    markers,
    nodePath,
    serverJs,
    readyFile: path.join(root, 'data', '.server-ready'),
    logPath: path.join(root, 'logs', 'server.log'),
    env: {
      PORT: envPreview.PORT,
      SA_NO_AUTO_OPEN: envPreview.SA_NO_AUTO_OPEN,
      SA_NO_BG_AI: envPreview.SA_NO_BG_AI,
      EXAM_OUTSOURCE: envPreview.EXAM_OUTSOURCE,
      EXAM_M008_LOCAL_CARD: envPreview.EXAM_M008_LOCAL_CARD,
      EXAM_M099_LOCAL: envPreview.EXAM_M099_LOCAL,
    },
  };
}

function buildDryRunPlan(options) {
  const cfg = readPlanConfig(options);
  return {
    ok: true,
    mode: 'dry-run',
    sideEffects: false,
    root: cfg.root,
    nodePath: cfg.nodePath,
    nodeVersion: process.version,
    markers: cfg.markers,
    serverJs: cfg.serverJs,
    readyFile: cfg.readyFile,
    logPath: cfg.logPath,
    env: cfg.env,
    plannedActions: [
      'netstat -ano -> taskkill /F /PID <3005 listener>',
      'remove ' + cfg.readyFile,
      'rotate/append ' + cfg.logPath,
      'spawn <nodePath> [serverJs] detached with inherited markers',
      'poll ' + cfg.readyFile + ' <= 12s then open ' + BROWSER_URL,
    ],
  };
}

function buildCheckResult(options) {
  const cfg = readPlanConfig(options);
  return {
    ok: true,
    mode: 'check',
    sideEffects: false,
    root: cfg.root,
    nodePath: cfg.nodePath,
    nodeVersion: process.version,
    markers: cfg.markers,
    serverJs: cfg.serverJs,
    env: cfg.env,
  };
}

function runLaunch(options) {
  const opts = options || {};
  const root = opts.root || PROJECT_ROOT;
  const f = opts.fsImpl || fs;
  const cfg = readPlanConfig({
    root,
    execPath: opts.execPath || process.execPath,
    env: opts.env || process.env,
    fsImpl: f,
  });
  const spawnImpl = opts.spawnImpl || spawn;
  const runSync = opts.runSync || defaultRunSync;
  const openBrowserImpl = opts.openBrowserImpl || openBrowser;
  const sleepImpl = opts.sleepImpl || sleepSync;
  const pollReadyImpl = opts.pollReadyImpl || pollReady;

  const killed = killPort3005({ runSync, port: PORT });
  sleepImpl(300);
  if (f.existsSync(cfg.readyFile)) f.unlinkSync(cfg.readyFile);
  f.mkdirSync(path.dirname(cfg.logPath), { recursive: true });
  rotateServerLog(cfg.logPath, { now: typeof opts.now === 'function' ? opts.now() : new Date(), fsImpl: f });

  let fd = null;
  let child = null;
  try {
    fd = f.openSync(cfg.logPath, 'a');
    child = spawnImpl(cfg.nodePath, [cfg.serverJs], {
      cwd: root,
      env: buildLaunchEnv(opts.env || process.env, cfg.markers),
      stdio: ['ignore', fd, fd],
      detached: true,
      windowsHide: true,
    });
    if (!child || typeof child.unref !== 'function') {
      throw launchError('SPAWN_FAILED', '无法创建 server.js 子进程');
    }
    child.unref();
  } finally {
    if (fd !== null) {
      try { f.closeSync(fd); } catch (e) { /* ignore */ }
    }
  }

  const ready = pollReadyImpl(cfg.readyFile, {
    timeoutMs: READY_TIMEOUT_MS,
    pollMs: READY_POLL_MS,
    sleepImpl,
    existsImpl: f.existsSync.bind(f),
  });
  try {
    openBrowserImpl(BROWSER_URL, { spawnImpl: opts.browserSpawnImpl || spawn });
  } catch (e) { /* 浏览器打开失败不改变服务已启动事实 */ }

  return {
    ok: true,
    mode: 'launch',
    pid: child.pid,
    ready,
    markers: cfg.markers,
    nodePath: cfg.nodePath,
    serverJs: cfg.serverJs,
    logPath: cfg.logPath,
    readyFile: cfg.readyFile,
    killedPids: killed.attempted,
    killFailures: killed.failures,
    browserUrl: BROWSER_URL,
  };
}

function argValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : '';
}

function runCli(argv, deps) {
  const args = argv || process.argv.slice(2);
  const d = deps || {};
  const log = d.log || console.log;
  const rootArg = argValue(args, '--root');
  const root = rootArg ? path.resolve(rootArg) : (d.root || PROJECT_ROOT);
  const execPath = d.execPath || process.execPath;
  const env = d.env || process.env;
  if (args.includes('--help') || args.includes('-h')) {
    const usage = '用法: desktop_launcher.js [--check|--dry-run] [--root <项目根>]';
    log(usage);
    return { ok: true, mode: 'help', sideEffects: false, usage };
  }
  const check = args.includes('--check');
  const dry = args.includes('--dry-run');
  if (check && dry) throw launchError('BAD_ARGS', '--check 与 --dry-run 不能同时使用');
  if (check) {
    const result = buildCheckResult({ root, execPath, env, fsImpl: d.fsImpl || fs });
    log(JSON.stringify(result, null, 2));
    return result;
  }
  if (dry) {
    const result = buildDryRunPlan({ root, execPath, env, fsImpl: d.fsImpl || fs });
    log(JSON.stringify(result, null, 2));
    return result;
  }
  const result = runLaunch(Object.assign({ root, execPath, env }, d));
  log(JSON.stringify(result, null, 2));
  return result;
}

if (require.main === module) {
  try {
    runCli(process.argv.slice(2));
  } catch (e) {
    const code = e && e.code ? String(e.code) : 'LAUNCH_FAILED';
    console.error(JSON.stringify({ ok: false, code, message: String(e && e.message || e) }));
    process.exitCode = code.startsWith('MARKER_') || code === 'BAD_ARGS' ? 2 : 1;
  }
}

module.exports = {
  PROJECT_ROOT,
  PORT,
  BROWSER_URL,
  READY_TIMEOUT_MS,
  READY_POLL_MS,
  LOG_MAX_BYTES,
  LOG_RETENTION_DAYS,
  VBS_OUTSOURCE_RE,
  VBS_M008_RE,
  VBS_M099_RE,
  parseStartMarkers,
  buildLaunchEnv,
  parseListeningPids,
  killPort3005,
  rotateServerLog,
  sleepSync,
  pollReady,
  openBrowser,
  resolveNodePath,
  buildDryRunPlan,
  buildCheckResult,
  runLaunch,
  runCli,
};