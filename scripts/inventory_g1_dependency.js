#!/usr/bin/env node
/**
 * 第 10 条 0-1 · G1 依赖图（只读扫描）
 * 扫描 lib/**、routes/*、server.js、public/js/* 的 require 关系，输出：
 *   docs/inventory-g1-dependency.md
 * 零业务写入、零写 data/、零写库；重复执行结果一致（时间取 git 最后提交时间）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'inventory-g1-dependency.md');

function walk(dir, acc) {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
      walk(p, acc);
    } else if (ent.isFile() && p.endsWith('.js')) acc.push(p);
  }
  return acc;
}

const files = [];
walk(path.join(ROOT, 'lib'), files);
for (const f of fs.readdirSync(path.join(ROOT, 'routes'))) {
  if (f.endsWith('.js')) files.push(path.join(ROOT, 'routes', f));
}
files.push(path.join(ROOT, 'server.js'));
for (const f of fs.readdirSync(path.join(ROOT, 'public', 'js'))) {
  if (f.endsWith('.js')) files.push(path.join(ROOT, 'public', 'js', f));
}

const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');
const fileSet = new Set(files.map(rel));

// 按行剔除注释行再扫描（不做块级删除，避免字符串里的 "/*" 吞掉代码）
function stripComments(s) {
  return s.split(/\r?\n/).filter((l) => {
    const t = l.trim();
    return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
  }).join('\n');
}

const edges = new Map();
const dynamic = [];
for (const abs of files) {
  const from = rel(abs);
  const src = stripComments(fs.readFileSync(abs, 'utf8'));
  const out = [];
  const re = /require\(\s*(['"])([^'"]+)\1\s*\)/g;
  let m;
  while ((m = re.exec(src))) {
    const spec = m[2];
    if (!spec.startsWith('.')) continue;
    const base = path.resolve(path.dirname(abs), spec);
    const cands = [base, base + '.js', path.join(base, 'index.js')];
    for (const c of cands) {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) { out.push(rel(c)); break; }
    }
  }
  edges.set(from, Array.from(new Set(out)).sort());
  const dynCount = (src.match(/require\(\s*[^'"\s)]/g) || []).length;
  if (dynCount) dynamic.push({ file: from, count: dynCount });
}

const inbound = new Map();
const outbound = new Map();
for (const f of fileSet) { inbound.set(f, 0); outbound.set(f, (edges.get(f) || []).length); }
for (const [from, tos] of edges) {
  for (const to of tos) {
    if (to === from) continue;
    inbound.set(to, (inbound.get(to) || 0) + 1);
  }
}

// 环检测（DFS + 规范化去重）
const cycles = new Set();
const WHITE = 0, GRAY = 1, BLACK = 2;
const color = new Map();
for (const f of fileSet) color.set(f, WHITE);
const stack = [];
function dfs(u) {
  color.set(u, GRAY);
  stack.push(u);
  for (const v of (edges.get(u) || [])) {
    if (!fileSet.has(v)) continue;
    if (color.get(v) === GRAY) {
      const idx = stack.indexOf(v);
      const cyc = stack.slice(idx);
      let min = 0;
      for (let i = 1; i < cyc.length; i++) if (cyc[i] < cyc[min]) min = i;
      const norm = cyc.slice(min).concat(cyc.slice(0, min));
      cycles.add(norm.join(' -> '));
    } else if (color.get(v) === WHITE) {
      dfs(v);
    }
  }
  stack.pop();
  color.set(u, BLACK);
}
for (const f of Array.from(fileSet).sort()) if (color.get(f) === WHITE) dfs(f);

const god = Array.from(inbound.entries())
  .filter(([f, n]) => f.startsWith('lib/') && n > 10)
  .sort((a, b) => b[1] - a[1]);
const orphans = Array.from(inbound.entries())
  .filter(([f, n]) => f.startsWith('lib/') && n === 0)
  .map(([f]) => f)
  .sort();

const layers = [
  ['lib（根目录）', /^lib\/[^/]+$/],
  ['lib/ai', /^lib\/ai\//],
  ['lib/deep', /^lib\/deep\//],
  ['routes', /^routes\//],
  ['public/js', /^public\/js\//],
  ['server.js', /^server\.js$/],
];

let generated = 'unknown';
try { generated = execSync('git log -1 --format=%cI', { cwd: ROOT }).toString().trim(); } catch (e) { /* 无 git 时保持 unknown */ }

const lines = [];
lines.push('# G1 · 依赖图与模块分层（第 10 条第 0 期盘点）');
lines.push('');
lines.push('- 生成方式：`node scripts/inventory_g1_dependency.js`（只读扫描，无副作用）');
lines.push('- 生成时间基准：git 最后提交 `' + generated + '`（不用系统时钟，保证重跑一致）');
lines.push('- 扫描范围：`lib/**/*.js` + `routes/*.js` + `server.js` + `public/js/*.js`，共 **' + fileSet.size + '** 个文件');
lines.push('- 口径：仅统计相对路径 `require()`；裸包名（npm 依赖）不计边；动态 `require(变量)` 单列「人工核对」，不强行解析');
lines.push('');
lines.push('## 1 分层规模');
lines.push('');
lines.push('| 层 | 文件数 | 生产内部出边 | 说明 |');
lines.push('|---|---|---|---|');
for (const [name, re] of layers) {
  const fs_ = Array.from(fileSet).filter((f) => re.test(f));
  const e = fs_.reduce((s, f) => s + (edges.get(f) || []).length, 0);
  lines.push('| ' + name + ' | ' + fs_.length + ' | ' + e + ' | ' + (name === 'server.js' ? '进程入口' : '') + ' |');
}
lines.push('');
lines.push('## 2 环清单（可复现判据：本脚本重跑输出一致）');
lines.push('');
if (cycles.size === 0) {
  lines.push('未发现 require 环。');
} else {
  lines.push('| # | 环路径 |');
  lines.push('|---|---|');
  Array.from(cycles).sort().forEach((c, i) => lines.push('| ' + (i + 1) + ' | `' + c + '` |'));
}
lines.push('');
lines.push('## 3 上帝模块（被引用 > 10 次）');
lines.push('');
if (god.length === 0) {
  lines.push('无。');
} else {
  lines.push('| 模块 | 被引用次数 |');
  lines.push('|---|---|');
  for (const [f, n] of god) lines.push('| `' + f + '` | ' + n + ' |');
}
lines.push('');
lines.push('## 4 孤儿模块（生产代码内被引用 0 次）');
lines.push('');
lines.push('> 说明：仅扫描生产集合（lib/routes/server/public）；`scripts/` 与测试的引用不计入，故「孤儿」= 生产零引用但可能被测试引用，人工核对后再处置。');
lines.push('');
if (orphans.length === 0) {
  lines.push('无。');
} else {
  lines.push('| # | 模块 |');
  lines.push('|---|---|');
  orphans.forEach((f, i) => lines.push('| ' + (i + 1) + ' | `' + f + '` |'));
}
lines.push('');
lines.push('## 5 动态 require（人工核对清单）');
lines.push('');
if (dynamic.length === 0) {
  lines.push('未发现动态 require。');
} else {
  lines.push('| 文件 | 动态 require 次数 |');
  lines.push('|---|---|');
  for (const d of dynamic) lines.push('| `' + d.file + '` | ' + d.count + ' |');
  lines.push('');
  lines.push('> 以上为 `require(变量)` 或模板拼接，静态扫描无法解析目标；按任务卡「允许人工核对补充」处理。');
}
lines.push('');
lines.push('## 6 复现命令');
lines.push('');
lines.push('```bash');
lines.push('node scripts/inventory_g1_dependency.js');
lines.push('git status --short docs/inventory-g1-dependency.md');
lines.push('```');
lines.push('');

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, lines.join('\n'), 'utf8');
console.log('[0-1 G1] 已生成 ' + rel(OUT) + '：文件 ' + fileSet.size + ' · 环 ' + cycles.size + ' · 上帝模块 ' + god.length + ' · 孤儿 ' + orphans.length + ' · 动态 require 文件 ' + dynamic.length);
