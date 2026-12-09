// scripts/start_server.js — 第 35 条 K2 前置：服务启动时把 stdout/stderr 落盘 logs/server.log
//
// 背景（25 号 K2）：断供回退次数与原因需可追溯。原先 `node server.js` 的输出只存在于
// 启动它的终端里，进程一关（或终端滚动丢失）就查不到「今天切回 internal_only 几次、为什么」。
//
// 做法：不改 server.js 内部逻辑，只做启动包装：
//   - 以子进程启动 server.js（参数原样透传），cwd=仓库根，环境变量继承；
//   - stdout/stderr 每行同时写控制台与 logs/server.log（追加模式，行首带时间戳与流标记）；
//   - server.log 超过 20MB 自动滚动为 logs/server.log.bak-YYYYMMDD-HHmm（启动时检查一次）；
//   - 子进程退出码原样传播，Ctrl+C 同时结束子进程。
//
// 用法：npm start ≡ node scripts/start_server.js （参数：--port 3005 等仍透传给 server.js）
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LOG_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'server.log');
const MAX_BYTES = 20 * 1024 * 1024;

function stamp() {
  const d = new Date();
  const p = (n, w) => String(n).padStart(w || 2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function rotateIfNeeded() {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size > MAX_BYTES) {
      const bak = `${LOG_FILE}.bak-${stamp()}`;
      fs.renameSync(LOG_FILE, bak);
      console.log(`[start_server] server.log 超过 20MB，已滚动到 ${path.basename(bak)}`);
    }
  } catch (e) { /* 文件不存在即首次启动 */ }
}

fs.mkdirSync(LOG_DIR, { recursive: true });
rotateIfNeeded();

// 打开日志流：server.log 被占用（EBUSY，例如旧进程仍在前台写同一文件）时
// 自动退到 logs/server-YYYYMMDD.log，绝不因日志打不开而让服务起不来。
let stream = null;
let logPath = LOG_FILE;
function openLog() {
  const candidates = [LOG_FILE, path.join(LOG_DIR, `server-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.log`)];
  for (const p of candidates) {
    let fd = null;
    try {
      fd = fs.openSync(p, 'a');           // 同步探测：文件被别的进程锁住会在这里抛 EBUSY
      const s = fs.createWriteStream(null, { fd, flags: 'a' });
      s.on('error', (e) => { console.error(`[start_server] 日志写入失败（${path.basename(p)}）：${e.message}`); });
      logPath = p;
      return s;
    } catch (e) {
      if (fd != null) { try { fs.closeSync(fd); } catch (e2) { /* ignore */ } }
      console.warn(`[start_server] 无法打开 ${path.basename(p)}（${e.code || e.message}），改用下一个候选`);
    }
  }
  console.warn('[start_server] 日志落盘不可用，仅保留控制台输出');
  return null;
}
stream = openLog();

function pipeLine(tag, buf) {
  const text = String(buf);
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    const ts = new Date().toISOString();
    const out = `[${ts}] [${tag}] ${line}`;
    try { if (stream) stream.write(out + '\n'); } catch (e) { /* 写盘失败不影响服务 */ }
    (tag === 'err' ? process.stderr : process.stdout).write(line + '\n');
  }
}

const args = [path.join(ROOT, 'server.js')].concat(process.argv.slice(2));
console.log(`[start_server] 启动 node ${args.slice(1).join(' ')} → 日志落盘 ${logPath}`);
const child = spawn(process.execPath, args, { cwd: ROOT, env: process.env, stdio: ['inherit', 'pipe', 'pipe'] });
child.stdout.on('data', (b) => pipeLine('out', b));
child.stderr.on('data', (b) => pipeLine('err', b));

let shuttingDown = false;
function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  pipeLine('out', `[start_server] 收到 ${sig}，向子进程转发`);
  try { child.kill(sig); } catch (e) { /* 已退出 */ }
}
['SIGINT', 'SIGTERM'].forEach((sig) => process.on(sig, () => shutdown(sig)));

child.on('exit', (code, signal) => {
  pipeLine('out', `[start_server] 子进程退出 code=${code} signal=${signal || '-'}`);
  try { stream.end(); } catch (e) { /* ignore */ }
  process.exit(code == null ? 0 : code);
});
child.on('error', (e) => {
  pipeLine('err', `[start_server] 无法启动子进程：${e.message}`);
  process.exit(1);
});
