'use strict';
/**
 * 第 155 条 v17 测试公共工具（只读、本地、零网络、零模型调用）
 * 仅用于 test_155_v15_*.js；不参与业务运行。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..', '..');
const TASK_DIR = path.join(ROOT, 'dialogue', '155-全量试卷化改造');

function read(rel) {
  try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch (e) { return null; }
}
function readJSON(rel) {
  const t = read(rel);
  if (t === null) return { ok: false, error: 'MISSING', value: null };
  try { return { ok: true, error: null, value: JSON.parse(t) }; }
  catch (e) { return { ok: false, error: 'PARSE_ERROR: ' + e.message, value: null }; }
}
function exists(rel) {
  try { return fs.existsSync(path.join(ROOT, rel)); } catch (e) { return false; }
}
function sha256File(rel) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex'); }
  catch (e) { return null; }
}
function walk(dirAbs, out) {
  if (!fs.existsSync(dirAbs)) return;
  for (const ent of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'dialogue' || ent.name === '_backup') continue;
    const full = path.join(dirAbs, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (ent.isFile()) out.push(full);
  }
}
function codeCorpus() {
  const files = [];
  for (const rel of ['server.js']) {
    const p = path.join(ROOT, rel);
    if (fs.existsSync(p)) files.push(p);
  }
  walk(path.join(ROOT, 'lib'), files);
  walk(path.join(ROOT, 'routes'), files);
  walk(path.join(ROOT, 'exam'), files);
  return files
    .filter((f) => /\.(js|json)$/i.test(f) && !/g4-manifest\.json$/i.test(f))
    .map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, '/'), text: (() => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return ''; } })() }));
}
function codeText(corpus) {
  return (corpus || codeCorpus()).map((x) => x.text).join('\n');
}
function makeSuite(name) {
  let pass = 0;
  const fails = [];
  function ok(cond, msg) {
    if (cond) { pass++; console.log('  [PASS] ' + msg); }
    else { fails.push(msg); console.log('  [FAIL] ' + msg); }
  }
  function fail(msg) { fails.push(msg); console.log('  [FAIL] ' + msg); }
  function finish() {
    console.log(`\n${name}: pass=${pass} fail=${fails.length}`);
    if (fails.length) {
      console.log('失败项：');
      for (const m of fails) console.log(' - ' + m);
      process.exit(1);
    }
    process.exit(0);
  }
  return { ok, fail, finish, fails };
}

module.exports = { ROOT, TASK_DIR, read, readJSON, exists, sha256File, walk, codeCorpus, codeText, makeSuite };