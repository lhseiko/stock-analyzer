// Muse 电脑端小帮手（第142条：工作台隐藏托管 / 可手工独立启动）
//
// 解决什么问题：
//   Muse 现在能读写电脑上的文件、能点窗口，但跑不了命令。
//   派活的脚本 relay\entry.js 是现成的，就是没人跑它。
//   这个小帮手跑在电脑上，帮 Muse 跑“白名单里”的命令。
//
// 怎么工作（只用文件传话，不用新网络连接）：
//   1. Muse 把派活请求写成一个 .json 文件，放进 inbox\ 文件夹。
//   2. 小帮手每 5 秒看一次 inbox；请求先过白名单/纯数字检查，再跑，结果写 outbox\，原请求移 done\。
//   3. 每次跑什么、什么时候跑的、成没成，都记进 bridge.log。
//   4. 第142条起：由工作台 server.js 隐藏托管启动（单实例锁 helper.lock + 父 PID 守卫 + 看门狗）；
//      也可手工 node relay\muse-bridge\helper.js 独立运行（不传 SA_HELPER_PARENT_PID 则不做父退检查）。
//
// 安全规则（写死在代码里，未改）：
//   - 只跑白名单里的命令，现在只有一条：派活 node relay\entry.js --item <号>。
//   - 只在项目目录（由 SA_HELPER_ROOT / __dirname 推导）里跑，不去别的地方。
//   - 不经过 shell（cmd / PowerShell），直接调 node，不怕命令被拼接坏东西。
//   - 编号只认纯数字，不是数字直接拒绝，不跑。
//   - 单次最多跑 3 分钟，超时就停掉；stdout/stderr 各最多 20 万字符。
//   - 停止：设 SA_NO_MUSE_HELPER=1 或结束 helper（不要同时保留旧手工 helper，避免双开）。
//
// 导出函数供测试；require(helper.js) 本身不建目录、不写日志、不起定时器。

'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const aiState = require('../ai-state');
const supervisor = require('./supervisor');

// ---- 路径与环境（测试可经 SA_HELPER_ROOT / SA_HELPER_NODE_EXE 覆盖） ----
const PROJECT_ROOT = path.resolve(process.env.SA_HELPER_ROOT || path.join(__dirname, '..', '..'));
const NODE_EXE = process.env.SA_HELPER_NODE_EXE || process.execPath;
const BASE_DIR = path.join(PROJECT_ROOT, 'relay', 'muse-bridge');
const INBOX_DIR = path.join(BASE_DIR, 'inbox');
const OUTBOX_DIR = path.join(BASE_DIR, 'outbox');
const DONE_DIR = path.join(BASE_DIR, 'done');
const LOG_FILE = path.join(BASE_DIR, 'bridge.log');
const POLL_MS = 5000;          // 每 5 秒看一次
const RUN_TIMEOUT_MS = 180000; // 单次最多跑 3 分钟
const MAX_OUTPUT = 200000;     // 结果里最多记 20 万字输出，防撑爆

let pollTimer = null;
let busy = false;
let exiting = false;
let parentGone = false;
let parentPid = null;
let lockToken = null;
let currentChildPid = null;

// ---- 白名单：现在只有“派活”这一条 ----
// 以后要加新命令，必须改这里、经用户同意，不能靠请求文件里写什么就跑什么。
function buildCommand(req) {
  if (req && req.command === 'dispatch') {
    // 编号只认纯数字，例如 138
    if (!/^\d+$/.test(String(req.item || ''))) {
      return { error: '编号必须是纯数字' };
    }
    return {
      exe: NODE_EXE,
      args: ['relay\\entry.js', '--item', String(req.item)],
      cwd: PROJECT_ROOT,
      label: 'dispatch item ' + req.item
    };
  }
  return { error: '不在白名单里的命令：' + String(req && req.command) };
}

function logLine(msg) {
  const line = new Date().toISOString() + ' ' + msg + '\r\n';
  try { fs.appendFileSync(LOG_FILE, line, 'utf8'); } catch (e) { /* 记不进日志也不停 */ }
  try { process.stdout.write(line); } catch (_) {}
}

function ensureDirs() {
  for (const d of [BASE_DIR, INBOX_DIR, OUTBOX_DIR, DONE_DIR]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

function writeResult(id, result) {
  const outPath = path.join(OUTBOX_DIR, id + '.json');
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');
}

function cleanupAndExit(reason, code) {
  if (exiting) return;
  exiting = true;
  try { if (pollTimer) clearInterval(pollTimer); } catch (_) {}
  try { if (lockToken) supervisor.releaseHelperLock(PROJECT_ROOT, lockToken); } catch (_) {}
  try { logLine('小帮手退出：' + reason + '（pid=' + process.pid + (currentChildPid ? ' childPid=' + currentChildPid : '') + '）'); } catch (_) {}
  process.exit(typeof code === 'number' ? code : 0);
}

function processOne(file) {
  if (busy || exiting) return;
  const reqPath = path.join(INBOX_DIR, file);
  let req;
  try {
    req = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
  } catch (e) {
    logLine('请求文件读不懂，已跳过：' + file);
    try { fs.renameSync(reqPath, path.join(DONE_DIR, file)); } catch (e2) {}
    return;
  }
  const id = String(req.id || path.basename(file, '.json'));
  const cmd = buildCommand(req);
  if (cmd.error) {
    logLine('拒绝：' + cmd.error + '（' + file + '）');
    writeResult(id, { id, ok: false, error: cmd.error, finishedAt: new Date().toISOString() });
    try { fs.renameSync(reqPath, path.join(DONE_DIR, file)); } catch (e) {}
    return;
  }

  busy = true;
  logLine('开始跑：' + cmd.label);
  let settled = false;
  let child = null;
  const finish = (result, logMessage) => {
    if (settled) return;
    settled = true;
    try { logLine(logMessage); } catch (_) {}
    try { writeResult(id, result); } catch (e) { try { logLine('写结果失败：' + (e && e.message || e)); } catch (_) {} }
    try { fs.renameSync(reqPath, path.join(DONE_DIR, file)); } catch (e) {}
    busy = false;
    const finishedChildPid = currentChildPid || (child && child.pid) || null;
    currentChildPid = null;
    if (parentGone) cleanupAndExit('parent_gone_after_busy' + (finishedChildPid ? '（childPid=' + finishedChildPid + '）' : ''), 0);
  };
  try {
    child = spawn(cmd.exe, cmd.args, { cwd: PROJECT_ROOT, shell: false, timeout: RUN_TIMEOUT_MS, windowsHide: true });
  } catch (e) {
    finish({ id, ok: false, error: String(e && e.message || e), finishedAt: new Date().toISOString() }, '跑失败：' + cmd.label + ' spawn异常 ' + (e && e.message || e));
    return;
  }
  currentChildPid = child.pid || null;
  let stdout = '';
  let stderr = '';
  if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString('utf8'); if (stdout.length > MAX_OUTPUT) stdout = stdout.slice(0, MAX_OUTPUT); });
  if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString('utf8'); if (stderr.length > MAX_OUTPUT) stderr = stderr.slice(0, MAX_OUTPUT); });
  child.on('error', (err) => {
    finish({ id, ok: false, error: String(err && err.message || err), childPid: child.pid || null, finishedAt: new Date().toISOString() },
      '跑失败：' + cmd.label + ' 子PID=' + (child.pid || '') + ' ' + (err && err.message || err));
  });
  child.on('close', (code) => {
    finish({ id, ok: code === 0, exitCode: code, childPid: child.pid || null, stdout, stderr, finishedAt: new Date().toISOString() },
      '跑完：' + cmd.label + ' 子PID=' + (child.pid || '') + ' 退出码=' + code);
  });
}

function poll() {
  if (exiting) return;
  // 父检查：每轮 poll() 入口最前、busy 判断之前执行；仅 alive===false 置 parentGone
  if (parentPid) {
    let alive = null;
    try {
      const ident = aiState.checkProcessIdentity(parentPid, null);
      alive = ident && (ident.alive === true || ident.alive === false) ? ident.alive : null;
    } catch (_) { alive = null; }
    if (alive === false) parentGone = true;
  }
  if (parentGone) {
    if (busy) return; // busy 不中断、不接新单，等当前子进程收尾后再退
    cleanupAndExit('parent_gone', 0);
    return;
  }
  if (busy) return;
  let files;
  try {
    files = fs.readdirSync(INBOX_DIR).filter((f) => f.endsWith('.json')).sort();
  } catch (e) {
    return;
  }
  if (files.length > 0) processOne(files[0]); // 一次只跑一个，按顺序来
}

function start() {
  ensureDirs();
  const rawParent = Number(process.env.SA_HELPER_PARENT_PID);
  parentPid = rawParent > 0 ? rawParent : null;
  const token = crypto.randomBytes(12).toString('hex');
  const acq = supervisor.acquireHelperLock(PROJECT_ROOT, {
    pid: process.pid, token, parentPid,
    getProcessStartTime: () => aiState.getProcessStartTime(process.pid)
  });
  if (!acq.ok) {
    logLine('小帮手未启动：' + (acq.error || 'lock_failed') + (acq.pid ? '（已有 pid=' + acq.pid + '）' : ''));
    try { process.exit(2); } catch (_) {}
    return 2;
  }
  lockToken = token;
  logLine('小帮手启动了，pid=' + process.pid + '，只认白名单命令，正在看 inbox……（工作台隐藏托管或手工独立启动；停止：SA_NO_MUSE_HELPER=1 或结束 helper）');
  process.on('SIGTERM', () => cleanupAndExit('sigterm', 0));
  process.on('SIGINT', () => cleanupAndExit('sigint', 0));
  process.on('exit', () => { try { if (lockToken) supervisor.releaseHelperLock(PROJECT_ROOT, lockToken); } catch (_) {} });
  pollTimer = setInterval(poll, POLL_MS);
  poll();
  return 0;
}

module.exports = {
  PROJECT_ROOT, NODE_EXE, BASE_DIR, INBOX_DIR, OUTBOX_DIR, DONE_DIR, LOG_FILE,
  POLL_MS, RUN_TIMEOUT_MS, MAX_OUTPUT,
  buildCommand, ensureDirs, logLine, writeResult, processOne, poll, cleanupAndExit, start,
  isBusy: () => busy,
  isParentGone: () => parentGone
};

if (require.main === module) {
  start();
}