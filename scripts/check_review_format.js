#!/usr/bin/env node
/**
 * check_review_format.js — 03 评审格式提交前自检（第 139 条）
 *
 * 复用 relay/review-roster.js 的 inspectReviewFile 判定，不另立口径。
 * 只读：不写项目目录、不调用模型、不 require 业务模块。
 * 注意：--file 会在系统临时目录（os.tmpdir()）创建一次性草稿副本（03-评审-<agent>.md + 当前 02-提案.md）
 *       试判，并在结束后清理；不是严格零写入文件系统。
 *
 * 用法：
 *   node scripts/check_review_format.js --case 139 --agent Trae
 *   node scripts/check_review_format.js --case 139
 *   node scripts/check_review_format.js --file <草稿路径> --agent Trae --case 139
 *   node scripts/check_review_format.js --scan-all
 *   可选：--json  --root <项目根>
 *
 * 退出码：0 = 合规；1 = 存在无效项；2 = 用法错误。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const rr = require('../relay/review-roster');
const { findCaseDir } = require('./check_acceptance_verbatim');

const USAGE = [
  '用法：',
  '  node scripts/check_review_format.js --case <NN> --agent <名字>     检查 dialogue/NN-*/03-评审-<名字>.md',
  '  node scripts/check_review_format.js --case <NN>                   列出该任务全部 03-评审-*.md 判定',
  '  node scripts/check_review_format.js --file <草稿> --agent <名字> --case <NN>  用系统临时目录副本试判草稿（--agent 必填）',
  '  node scripts/check_review_format.js --scan-all                    只读扫描全部任务并统计',
  '选项：--json（机读输出）  --root <项目根>（默认脚本上级目录）',
  '说明：本脚本不写项目目录、不调用模型；--file 会在系统临时目录创建草稿副本并在判定后清理。',
  '退出码：0 合规 / 1 存在无效项 / 2 用法错误。',
].join('\n');

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function parseArgs(argv) {
  const out = { caseNo: null, agent: null, file: null, scanAll: false, json: false, root: null, help: false, bad: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => {
      const v = argv[++i];
      if (v === undefined || String(v).startsWith('--')) { out.bad.push(a + ' 缺少参数值'); return null; }
      return v;
    };
    if (a === '--case') out.caseNo = take();
    else if (a.startsWith('--case=')) out.caseNo = a.slice(7);
    else if (a === '--agent') out.agent = take();
    else if (a.startsWith('--agent=')) out.agent = a.slice(8);
    else if (a === '--file') out.file = take();
    else if (a.startsWith('--file=')) out.file = a.slice(7);
    else if (a === '--root') out.root = take();
    else if (a.startsWith('--root=')) out.root = a.slice(7);
    else if (a === '--scan-all') out.scanAll = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else out.bad.push('未知参数：' + a);
  }
  return out;
}

function fixFor(errcode, result, agent) {
  const cur = result && result.current02 ? result.current02 : null;
  const wantLine = cur ? '本轮应写：评审对象：02 v' + cur.version + ' / sha256=' + cur.hash : '';
  if (errcode === 'review_target_missing') {
    return '缺「评审对象：02 vN / sha256=…」。' + (wantLine || '请在本轮段写入当前 02 版本与 sha256。');
  }
  if (errcode === 'review_target_mismatch') {
    const got = (result && result.review_target) || {};
    return '评审对象与当前 02 不匹配：写的 v' + got.version + ' / sha256=' + got.hash + '；当前 02 是 v' + (cur && cur.version) + ' / sha256=' + (cur && cur.hash) + '。' + (wantLine || '请按当前 02 重评。');
  }
  if (errcode === 'status_not_valid') {
    return '缺「状态：有效」。本轮段里单独一行写 状态：有效（独占一行，不加前后缀）。';
  }
  if (errcode === 'original_check_missing') {
    return '缺「原话核对」。必须是顶格 ## 原话核对，前面不能有 §二、一、 等字样（### 原话核对校验器也认但不推荐）。';
  }
  if (errcode === 'body_empty') {
    return '正文为空。请补 §零 独立结论 / §一 与提案方对照 等正文内容。';
  }
  if (errcode === 'review_file_missing') {
    return '03-评审-' + agent + '.md 不存在。请按 SKILL「03 评审文件固定模板（第 139 条，硬）」新建。';
  }
  if (String(errcode).startsWith('read_failed:')) {
    return '读取失败（' + String(errcode).slice(12) + '）。检查文件权限或路径是否为目录。';
  }
  return '按 evaluate 结果修正：' + errcode;
}

function describeTarget(caseDir) {
  const t = rr.parse02Target(caseDir);
  if (!t) return { version: null, hash: null, present: false };
  return { version: t.version, hash: t.hash, present: true };
}

function printSingleHuman(label, result, caseNo, targetInfo) {
  console.log('# check_review_format · 第 ' + caseNo + ' 条' + (label ? ' · ' + label : ''));
  if (targetInfo.present) console.log('当前 02：v' + targetInfo.version + ' / sha256=' + targetInfo.hash);
  else console.log('当前 02：无（legacy 任务，按旧任务格式兼容判定）');
  if (result.exists) console.log('最新评审段：' + (result.round_heading || '(无)'));
  if (result.file) console.log('文件：' + result.file);
  if (result.valid) {
    console.log('判定：✓ 有效');
    return;
  }
  const errs = Array.isArray(result.errors) && result.errors.length ? result.errors : [result.error || 'unknown'];
  console.log('判定：✗ 无效（' + errs.length + ' 项）');
  const agent = path.basename(String(result.file || '')).replace(/^03-评审-/, '').replace(/\.md$/, '');
  errs.forEach((e, i) => {
    console.log('  ' + (i + 1) + '. [' + e + '] ' + fixFor(e, result, agent));
  });
}

function pickSummary(result) {
  return {
    ok: !!result.ok,
    valid: !!result.valid,
    legacy: !!result.legacy,
    exists: !!result.exists,
    error: result.error || null,
    errors: Array.isArray(result.errors) ? result.errors : (result.error ? [result.error] : []),
    round_heading: result.round_heading || null,
    review_target: result.review_target || null,
    current02: result.current02 || null,
    statusValid: result.statusValid,
    hasOriginal: result.hasOriginal,
    bodyNonEmpty: result.bodyNonEmpty,
    file: result.file || null,
  };
}

function runSingle(caseDir, agent, caseNo, targetInfo, asJson) {
  const result = rr.inspectReviewFile(caseDir, agent);
  if (asJson) {
    console.log(JSON.stringify({ mode: 'agent', case: Number(caseNo), agent, current02: targetInfo, result: pickSummary(result) }, null, 2));
  } else {
    printSingleHuman(agent, result, caseNo, targetInfo);
  }
  return result.valid ? 0 : 1;
}

function runCaseList(caseDir, caseNo, targetInfo, asJson) {
  const files = fs.readdirSync(caseDir).filter((f) => /^03-评审-.+\.md$/.test(f)).sort();
  const items = files.map((f) => {
    const agent = f.replace(/^03-评审-/, '').replace(/\.md$/, '');
    const r = rr.inspectReviewFile(caseDir, agent);
    return { agent, result: r };
  });
  if (asJson) {
    console.log(JSON.stringify({ mode: 'case', case: Number(caseNo), current02: targetInfo, total: items.length, valid: items.filter((x) => x.result.valid).length, items: items.map((x) => Object.assign({ agent: x.agent }, pickSummary(x.result))) }, null, 2));
  } else {
    console.log('# check_review_format · 第 ' + caseNo + ' 条（全部评审文件）');
    if (targetInfo.present) console.log('当前 02：v' + targetInfo.version + ' / sha256=' + targetInfo.hash);
    else console.log('当前 02：无（legacy 任务，按旧任务格式兼容判定）');
    if (!items.length) console.log('未找到 03-评审-*.md');
    let valid = 0;
    for (const it of items) {
      const r = it.result;
      if (r.valid) valid++;
      const errs = Array.isArray(r.errors) && r.errors.length ? r.errors : (r.error ? [r.error] : []);
      console.log('- ' + it.agent + '：' + (r.valid ? '✓ 有效' : '✗ 无效（' + errs.join(', ') + '）') + ' · 最新段：' + (r.round_heading || '(无)'));
      if (!r.valid) errs.forEach((e) => console.log('    [' + e + '] ' + fixFor(e, r, it.agent)));
    }
    console.log('合计：' + items.length + ' 份，有效 ' + valid + '，无效 ' + (items.length - valid));
  }
  return items.length > 0 && items.every((x) => x.result.valid) ? 0 : 1;
}

function runFileDraft(draftPath, agent, caseDir, caseNo, targetInfo, asJson) {
  const f02 = path.join(caseDir, '02-提案.md');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r139-check-'));
  let result;
  try {
    if (fs.existsSync(f02)) fs.copyFileSync(f02, path.join(tmpDir, '02-提案.md'));
    fs.copyFileSync(draftPath, path.join(tmpDir, '03-评审-' + agent + '.md'));
    result = rr.inspectReviewFile(tmpDir, agent);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
  let draftSha = null;
  try { draftSha = sha256File(draftPath); } catch (_) {}
  if (asJson) {
    console.log(JSON.stringify({ mode: 'file', case: Number(caseNo), agent, draft: draftPath, draft_sha256: draftSha, temp_cleaned: !fs.existsSync(tmpDir), current02: targetInfo, result: pickSummary(result) }, null, 2));
  } else {
    console.log('# check_review_format · 第 ' + caseNo + ' 条 · 草稿试判（' + agent + '）');
    console.log('草稿：' + draftPath + (draftSha ? ' · sha256=' + draftSha : ''));
    console.log('临时目录（已清理）：' + tmpDir);
    printSingleHuman(agent + ' 草稿', result, caseNo, targetInfo);
  }
  return result.valid ? 0 : 1;
}

function walkCases(root) {
  const dialogue = path.join(root, 'dialogue');
  if (!fs.existsSync(dialogue)) return [];
  return fs.readdirSync(dialogue).filter((n) => {
    try { return fs.statSync(path.join(dialogue, n)).isDirectory(); } catch (_) { return false; }
  }).sort();
}

function runScanAll(root, asJson) {
  const cases = walkCases(root);
  const dist = {};
  let total = 0; let valid = 0;
  const rows = [];
  for (const c of cases) {
    const dir = path.join(root, 'dialogue', c);
    const files = fs.readdirSync(dir).filter((f) => /^03-评审-.+\.md$/.test(f)).sort();
    for (const f of files) {
      const agent = f.replace(/^03-评审-/, '').replace(/\.md$/, '');
      const r = rr.inspectReviewFile(dir, agent);
      total++;
      if (r.valid) valid++;
      const k = r.valid ? '(valid)' : (r.error || 'unknown');
      dist[k] = (dist[k] || 0) + 1;
      rows.push({ case: c, agent, valid: !!r.valid, error: r.error || null, errors: r.errors || [], round_heading: r.round_heading || null });
    }
  }
  if (asJson) {
    console.log(JSON.stringify({ mode: 'scan-all', root, total, valid, invalid: total - valid, errors: dist, items: rows }, null, 2));
  } else {
    console.log('# check_review_format · --scan-all');
    console.log('根目录：' + root);
    console.log('总数：' + total + ' 份 · 有效：' + valid + ' · 无效：' + (total - valid));
    console.log('错误分布：');
    Object.keys(dist).sort().forEach((k) => console.log('  - ' + k + '：' + dist[k]));
  }
  return 0;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(USAGE); process.exit(0); }
  const root = path.resolve(args.root || path.join(__dirname, '..'));
  if (args.bad.length) { console.error(args.bad.join('\n') + '\n' + USAGE); process.exit(2); }
  if (!args.scanAll && !args.caseNo) { console.error('缺少 --case（或使用 --scan-all）。\n' + USAGE); process.exit(2); }
  if (args.file && !args.agent) { console.error('--file 必须同时提供 --agent。\n' + USAGE); process.exit(2); }
  if (args.scanAll) {
    if (args.caseNo || args.agent || args.file) { console.error('--scan-all 不能与 --case/--agent/--file 混用。\n' + USAGE); process.exit(2); }
    process.exit(runScanAll(root, args.json));
  }
  const caseNo = Number(args.caseNo);
  if (!Number.isFinite(caseNo) || caseNo <= 0) { console.error('--case 必须是正整数条号。\n' + USAGE); process.exit(2); }
  const caseDir = findCaseDir(caseNo, root);
  if (!caseDir) { console.error('未找到第 ' + caseNo + ' 条目录（' + path.join(root, 'dialogue') + '）。'); process.exit(2); }
  const targetInfo = describeTarget(caseDir);
  if (args.file) {
    if (!fs.existsSync(args.file)) { console.error('草稿文件不存在：' + args.file); process.exit(2); }
    process.exit(runFileDraft(args.file, args.agent, caseDir, caseNo, targetInfo, args.json));
  }
  if (args.agent) process.exit(runSingle(caseDir, args.agent, caseNo, targetInfo, args.json));
  process.exit(runCaseList(caseDir, caseNo, targetInfo, args.json));
}

if (require.main === module) main();

module.exports = { parseArgs, fixFor, describeTarget };