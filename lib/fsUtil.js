'use strict';
/**
 * lib/fsUtil.js — 共享目录确保工具（第 100 条四期 helper 合流）
 * ---------------------------------------------------------------------------
 * ensureDir(dir)                 不存在则递归创建；失败向上抛错（原 A/B/G 类语义）
 * ensureDirSafe(dir, onError)    不存在则递归创建；失败交给 onError 回调；
 *                                不传回调时静默（原 C/D/E/F 类语义）
 */
const fs = require('fs');

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function ensureDirSafe(dir, onError) {
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    if (typeof onError === 'function') onError(e);
  }
}

module.exports = { ensureDir, ensureDirSafe };