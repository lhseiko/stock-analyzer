'use strict';
/**
 * lib/channelDrill.js — 断源演练开关（第 12 条 S4 · 20261203b）
 * ============================================================================
 * 运行期文件开关 data/.channel-drill：
 *   - **按请求读取**（不要启动时缓存，否则等于又变成启动期开关）；
 *   - 默认 5 分钟自动失效（按文件 mtime 计时，过期即删）；
 *   - 默认影子模式：只影响探针判定 + canary，真实用户请求仍走原源；
 *   - 真实链路演练需带 `X-Channel-Drill: 1` 头，drill 请求禁写业务缓存；
 *   - drill 档案在 incidentStore 里标 "drill": true，不计入真实事故统计。
 *
 * 本模块用 AsyncLocalStorage 把「本次请求是否 drill」传到深层取数函数；
 * 事件总线 lib/channelEvents.js 不依赖 als（硬约束）。
 */
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

const FILE = path.join(__dirname, '..', 'data', '.channel-drill');
const TTL_MS = 5 * 60 * 1000;
const als = new AsyncLocalStorage();

function readSwitch() {
  try {
    const st = fs.statSync(FILE);
    if (Date.now() - st.mtimeMs > TTL_MS) {
      try { fs.unlinkSync(FILE); } catch (e) { if (e && e.code !== 'ENOENT') console.warn('[ChannelDrill] 删除过期开关失败:', e.message); }
      return { active: false, expired: true, expiresAt: new Date(st.mtimeMs + TTL_MS).toISOString() };
    }
    let mode = 'shadow';
    try {
      const raw = fs.readFileSync(FILE, 'utf8').trim();
      if (raw) { const j = JSON.parse(raw); if (j && j.mode) mode = String(j.mode); }
    } catch (e) { console.debug('[ChannelDrill] 开关内容非 JSON，按 shadow 处理:', e && e.message); }
    return {
      active: true,
      mode,
      startedAt: new Date(st.mtimeMs).toISOString(),
      expiresAt: new Date(st.mtimeMs + TTL_MS).toISOString(),
    };
  } catch (e) {
    return { active: false };
  }
}

function isDrillRequest(req) {
  return String((req && req.headers && req.headers['x-channel-drill']) || '') === '1';
}

/** 每个请求读一次开关；drill 只对带头的真实链路演练生效（shadow 不改真实流量） */
function middleware(req, res, next) {
  const state = readSwitch();
  // 只要开关在有效期内且带 X-Channel-Drill: 1，就是真实链路演练；不带头的真实请求不受影响
  const isDrill = state.active && isDrillRequest(req);
  als.run({ drill: isDrill, state }, () => next());
}

function isDrill() {
  const s = als.getStore();
  return !!(s && s.drill);
}

function start(mode = 'shadow') {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify({ mode, startedAt: new Date().toISOString() }), 'utf8');
  return readSwitch();
}

function stop() {
  try { fs.unlinkSync(FILE); } catch (e) { if (e && e.code !== 'ENOENT') console.warn('[ChannelDrill] 停止演练失败:', e.message); }
  return readSwitch();
}

module.exports = { FILE, TTL_MS, readSwitch, middleware, isDrill, start, stop };
