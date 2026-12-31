'use strict';
/**
 * 第 157 条 C1：考生平台登记表（G4 两平台 + config/exam-runner.json 叠加层）。
 * 纯配置读取 + 纯函数；不联网、不调用模型、不发起任何浏览器操作。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'config', 'exam-runner.json');

// G4 已支持的两个平台（硬编码基线，避免自身配置误删导致回退）
const G4_PLATFORMS = [
  { id: 'deepseek', name: 'DeepSeek 网页版', entry: 'https://chat.deepseek.com', takerSuffix: '', enabled: true, free: true, base: true },
  { id: 'qwen', name: '千问（国内）', entry: 'https://www.qianwen.com', takerSuffix: '-qwen', enabled: true, free: true, base: true },
];

function loadRunnerConfig(opts = {}) {
  const p = opts.configPath || process.env.SA_EXAM_RUNNER_CONFIG || CONFIG_PATH;
  const raw = fs.readFileSync(p, 'utf8');
  return JSON.parse(raw);
}

function safeLoadRunnerConfig(opts = {}) {
  try { return loadRunnerConfig(opts); } catch (e) { return null; }
}

function normalizePlatform(p) {
  if (!p || typeof p !== 'object') return null;
  const id = String(p.id || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(id)) return null;
  const suffix = p.takerSuffix == null ? (id === 'deepseek' ? '' : '-' + id) : String(p.takerSuffix);
  if (suffix && !/^-[a-z0-9_-]{1,24}$/.test(suffix)) return null;
  return {
    id,
    name: String(p.name || id),
    entry: String(p.entry || ''),
    takerSuffix: suffix,
    enabled: p.enabled !== false,
    free: p.free !== false,
    base: p.base === true,
    source: p.base ? 'g4' : 'runner-config',
  };
}

/**
 * 合并平台表：G4 基线永远存在（除非显式 enabled:false 叠加层），叠加层可追加/覆盖显示名与入口，
 * 但禁止把 G4 平台从已知集合中删除，也禁止重复 id。
 */
function listPlatforms(opts = {}) {
  const cfg = opts.config || safeLoadRunnerConfig(opts) || {};
  const byId = new Map();
  for (const p of G4_PLATFORMS) {
    const n = normalizePlatform(p);
    if (!n) throw new Error('BAD_PLATFORM_REGISTRY: G4 platform invalid');
    byId.set(n.id, n);
  }
  const overlay = Array.isArray(cfg.platforms) ? cfg.platforms : [];
  for (const p of overlay) {
    const n = normalizePlatform(p);
    if (!n) throw new Error('BAD_PLATFORM_REGISTRY: invalid overlay platform ' + JSON.stringify(p && p.id));
    const old = byId.get(n.id);
    if (old && old.base) {
      // 只允许覆盖展示层/入口，不允许删除 G4 平台或改其后缀（G4 已冻结答案路径）
      byId.set(n.id, Object.assign({}, old, {
        name: n.name || old.name,
        entry: n.entry || old.entry,
        enabled: n.enabled,
        free: n.free,
        source: 'g4+runner-config',
      }));
    } else {
      byId.set(n.id, n);
    }
  }
  return Array.from(byId.values()).sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

function getPlatform(id, opts = {}) {
  const key = String(id == null ? '' : id).trim().toLowerCase();
  if (!key) return null;
  return listPlatforms(opts).find((p) => p.id === key) || null;
}

function isKnownTaker(id, opts = {}) {
  return !!getPlatform(id, opts);
}

/**
 * feed run 文件后缀约定：
 * deepseek 无后缀；qwen -qwen；glm -glm；chatgpt -chatgpt；未知平台返回 null（调用方必须 fail-closed）
 */
function suffixFor(id, opts = {}) {
  const p = getPlatform(id, opts);
  return p ? p.takerSuffix : null;
}

/** 回答/raw/阅卷路径用：未知平台返回空串（旧 deepseek 兼容），调用方需先校验 isKnownTaker */
function legacySuffix(id, opts = {}) {
  const p = getPlatform(id, opts);
  return p ? p.takerSuffix : '';
}

module.exports = {
  CONFIG_PATH,
  G4_PLATFORMS,
  loadRunnerConfig,
  safeLoadRunnerConfig,
  normalizePlatform,
  listPlatforms,
  getPlatform,
  isKnownTaker,
  suffixFor,
  legacySuffix,
};
