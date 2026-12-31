// scripts/p135_patch_dom2.js — 第 135 条 P0：徽标脚本挂载 + M099 feed 展示块（第 2 批 DOM 补丁；每处断言原串恰 1 次）
'use strict';
const fs = require('fs'); const crypto = require('crypto'); const path = require('path');
const ROOT = 'D:/stock analyzer/stock-analyzer';
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
function backup(rel, name) {
  const buf = fs.readFileSync(path.join(ROOT, rel));
  const dst = path.join(ROOT, 'tmp/r135-before', name);
  if (!fs.existsSync(dst)) {
    fs.writeFileSync(dst, buf);
    fs.appendFileSync(path.join(ROOT, 'tmp/r135-before/MANIFEST.txt'), `${rel} | ${sha(buf)} | ${buf.length} | tmp\\r135-before\\${name}\n`);
  }
}
function patchOnce(rel, from, to, name) {
  backup(rel, name);
  let s = read(rel); const eol = s.includes('\r\n') ? '\r\n' : '\n';
  const fromE = from.split('\n').join(eol), toE = to.split('\n').join(eol);
  const n = s.split(fromE).length - 1;
  if (n !== 1) throw new Error(`${rel}: 原串命中 ${n} 次（应为 1）`);
  s = s.replace(fromE, toE);
  fs.writeFileSync(path.join(ROOT, rel), s, 'utf8');
  console.log('patched', rel);
}
// 1) index.html：挂载 examBadge.js（app.js 之后）
patchOnce('public/index.html',
  '  <script src="js/app.js?v=20261223b"></script>',
  '  <script src="js/app.js?v=20261223b"></script>\n  <script src="js/examBadge.js?v=20261225"></script>',
  'public__index.html.step2');
// 2) stockReviewUI.js：M099 标题后加 feed 展示块（EXAM_OUTSOURCE=on 且 feed 有效时才显示）
patchOnce('public/js/stockReviewUI.js',
  `'<h3 data-module-id="M099" class="sr-module-title">每日复盘</h3>' +`,
  `'<h3 data-module-id="M099" class="sr-module-title">每日复盘</h3>' +\n'<div class="exam-feed-block" data-module-id="M099" data-exam-field="conclusion" hidden></div>' +`,
  'public__js__stockReviewUI.js.step2');
// 3) style.css：徽标 / 外部解读块样式（追加到文件末尾）
backup('public/css/style.css', 'public__css__style.css');
fs.appendFileSync(path.join(ROOT, 'public/css/style.css'), [
  '',
  '/* [第 135 条 P0] 试卷化徽标与外部解读块（三态：外 / 本 / 不标；不标的卡片不渲染任何徽标） */',
  '.exam-badge{display:inline-block;margin-left:8px;padding:0 6px;border-radius:4px;font-size:11px;line-height:18px;vertical-align:middle;font-weight:600;letter-spacing:1px;}',
  '.exam-badge-local{background:#e8f0fe;color:#1a56db;border:1px solid #c6d6f5;}',
  '.exam-badge-ext{background:#fff3e0;color:#b45309;border:1px solid #f5d5a8;}',
  '.exam-ext-read,.exam-feed-block{margin:8px 0 4px;padding:8px 10px;border-left:3px solid #f5a524;background:rgba(245,165,36,.06);font-size:13px;line-height:1.6;white-space:pre-line;}',
  '.exam-ext-read-title{font-weight:600;margin-bottom:4px;color:#b45309;}',
  '.sr-module-title{margin:6px 0 4px;font-size:15px;}',
  '',
].join('\r\n'), 'utf8');
console.log('style.css appended');
