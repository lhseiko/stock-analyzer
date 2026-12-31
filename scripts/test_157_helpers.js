'use strict';
/** 第 157 条测试公共小工具：仅本地临时目录/loopback，0 外部网络/0 模型/0 计费。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

function ok(cond, msg) { if (!cond) throw new Error(msg || 'assert failed'); }
function eq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error((msg || 'eq failed') + ' | actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
  }
}
function includes(arr, v, msg) { if (!Array.isArray(arr) || !arr.includes(v)) throw new Error((msg || 'includes failed') + ' missing=' + v + ' arr=' + JSON.stringify(arr)); }
function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), 'sa157-' + String(prefix || 't') + '-')); }
function rm(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
function copyConfigs(root) {
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'exam'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'config', 'exam-runner.json'), path.join(root, 'config', 'exam-runner.json'));
  fs.copyFileSync(path.join(ROOT, 'config', 'exam-rules.json'), path.join(root, 'config', 'exam-rules.json'));
  const contracts = JSON.parse(fs.readFileSync(path.join(ROOT, 'exam', 'answer-contracts.json'), 'utf8'));
  return contracts;
}

async function test(name, fn) {
  try {
    await fn();
    console.log('PASS', name);
  } catch (e) {
    console.error('FAIL', name, e && e.stack || e);
    process.exitCode = 1;
  }
}
module.exports = { ROOT, ok, eq, includes, tmp, rm, copyConfigs, test };
