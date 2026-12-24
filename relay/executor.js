'use strict';
// relay/executor.js — 启动 CLI（S1 仅假 CLI 离线用例）；120 秒超时杀整棵进程树；失败不重试
const { spawn, execFileSync } = require('child_process');
const os = require('os');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function pidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) {
    return e && e.code === 'EPERM';
  }
}

// 杀整棵进程树：Windows 用 taskkill /T /F；POSIX 用进程组
function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch (_) { /* 已退出 */ }
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch (_) {}
    try { process.kill(pid, 'SIGKILL'); } catch (_) {}
  }
}

// 从 traecli --json 的 JSONL stdout 中取最终文本（事件名可配置，不硬编码）
function extractTraecliFinalText(stdout, eventName) {
  const name = eventName || 'agent_message';
  const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let last = null;
  for (const l of lines) {
    let obj;
    try { obj = JSON.parse(l); } catch (_) { continue; }
    if (obj && obj.type === 'item.completed' && obj.item && obj.item.type === name && typeof obj.item.text === 'string') {
      last = obj.item.text;
    }
  }
  return last;
}

// S2：从 traecli JSONL 的 turn.completed.usage 自报字段取值（无自报返回 null，不填 0）
function parseTraecliUsage(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let usage = null;
  for (const l of lines) {
    let obj;
    try { obj = JSON.parse(l); } catch (_) { continue; }
    if (obj && obj.type === 'turn.completed' && obj.usage && typeof obj.usage === 'object') usage = obj.usage;
  }
  if (!usage) return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : '不可得');
  return {
    input_tokens: num(usage.input_tokens),
    output_tokens: num(usage.output_tokens),
    reasoning_output_tokens: num(usage.reasoning_output_tokens)
  };
}

// 运行一条固定命令；options: {cwd, timeoutMs, env, getSpawn, killImpl, residualCheck}
function runCommand(spec, options) {
  const opts = options || {};
  const timeoutMs = opts.timeoutMs || 120000;
  const spawnFn = opts.spawn || spawn;
  const killImpl = opts.kill || killTree;
  const started = Date.now();
  return new Promise((resolve) => {
    if (!spec || spec.shell !== false || !Array.isArray(spec.args)) {
      return resolve({ ok: false, error: 'invalid_spawn_spec' });
    }
    let child;
    try {
      // F6：仅合并 spec 中写死的固定 env（如 ELECTRON_RUN_AS_NODE=1），不含任何用户文本
      const baseEnv = opts.env || process.env;
      const env = spec.env ? Object.assign({}, baseEnv, spec.env) : baseEnv;
      child = spawnFn(spec.cmd, spec.args, {
        cwd: opts.cwd || process.cwd(),
        shell: false,
        windowsHide: true,
        env,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (e) {
      return resolve({ ok: false, error: 'spawn_failed:' + e.message });
    }
    // F7：先 Buffer.concat 再统一 UTF-8 解码，避免多字节中文跨 chunk 损坏
    const outChunks = [];
    const errChunks = [];
    let timedOut = false;
    let finished = false;
    const childPids = [child.pid];
    if (child.pid) childPids.push(child.pid);

    const timer = setTimeout(() => {
      timedOut = true;
      try { killImpl(child.pid); } catch (_) {}
    }, timeoutMs);

    child.stdout.on('data', (d) => { outChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)); });
    child.stderr.on('data', (d) => { errChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)); });
    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const stdoutBuf = Buffer.concat(outChunks);
      const stderrBuf = Buffer.concat(errChunks);
      resolve({ ok: false, error: 'spawn_error:' + err.message, stdout: stdoutBuf.toString('utf8'), stderr: stderrBuf.toString('utf8'), timedOut, endedAt: Date.now(), durationMs: Date.now() - started });
    });
    child.on('close', async (code, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      // 超时后等进程树真正退出再查残留
      let residual = 0;
      if (timedOut) {
        for (let i = 0; i < 20; i++) {
          residual = childPids.filter(pidAlive).length;
          if (residual === 0) break;
          await sleep(100);
        }
      }
      const stdoutBuf = Buffer.concat(outChunks);
      const stderrBuf = Buffer.concat(errChunks);
      resolve({
        ok: !timedOut && code === 0,
        code: code === null ? -1 : code,
        signal: signal || null,
        stdout: stdoutBuf.toString('utf8'),
        stderr: stderrBuf.toString('utf8'),
        timedOut,
        residual,
        argv: [spec.cmd].concat(spec.args),
        cwd: opts.cwd || process.cwd(),
        startedAt: started,
        endedAt: Date.now(),
        durationMs: Date.now() - started
      });
    });
    try {
      if (spec.input !== undefined && spec.input !== null) child.stdin.end(spec.input, 'utf8');
      else child.stdin.end();
    } catch (_) {}
  });
}

// 带失败不重试的包装：返回结果与是否扣次标记
async function runOnce(spec, options) {
  const res = await runCommand(spec, options);
  return Object.assign({ retried: false, deduct: true }, res);
}

function defaultTmpCwd() { return os.tmpdir(); }

module.exports = { runCommand, runOnce, killTree, pidAlive, extractTraecliFinalText, parseTraecliUsage, defaultTmpCwd };