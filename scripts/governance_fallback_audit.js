#!/usr/bin/env node
/**
 * fallback 存量只读审计脚本 —— 第 102 条 工作台治理六期（Q1/Q4=甲）
 * --------------------------------------------------------------
 * 运行：node scripts/governance_fallback_audit.js
 * 输出：docs/governance-fallback-audit-20261219.md（固定文件名，重跑覆盖同一文件）
 *
 * 硬约束（07 v1 S3' / C9）：
 *  - 只读扫描：只读取业务/脚本源码并写一份报告，不修改任何业务代码、不删除任何 fallback/空 catch；
 *  - 零网络、不调用任何模型或业务 API；
 *  - 扫描范围、排除目录、关键词正则与 scripts/governance_audit.js 保持一致：
 *      businessFiles = lib/**\/*.js + routes/**\/*.js + public/**\/*.{js,html} + server.js
 *      measuredScripts = scripts/**\/*.js 除去 SELF_INSTRUMENTS（含本脚本自身）
 *      行级匹配 /fallback|兜底/i
 *  - 报告仅为人工复核的关键词候选清单，**不是删除清单**。
 *
 * 分类仅为关键词启发式，供后续另立条人工复核，不构成删除或保留裁决：
 *  A 合法降级链：已知合法模块（lib/ai/fallbackGuard.js、lib/feedFallback.js、lib/capitalFlow.js）
 *    或其 require/引用行（fallbackGuard/feedFallback）；
 *  B 空 catch / 错误降级：非注释命中行且其 ±2 行上下文出现 catch/error/err/fail/失败/异常/degraded/降级；
 *  C 旧实现或双轨候选：其余非注释的命中代码行（需人工复核是否双轨/旧实现）；
 *  D 仅注释 / 说明：行首为 //、*、/* 的命中行。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_REL = 'docs/governance-fallback-audit-20261219.md';
const EXCLUDE_DIRS = new Set(['tmp', 'data', 'logs', 'node_modules', '.git']);
// 与 scripts/governance_audit.js:61 SELF_INSTRUMENTS（102 C7 后）对齐
const SELF_INSTRUMENTS = [
  'scripts/governance_audit.js',
  'scripts/test_governance_guard.js',
  'scripts/governance_fallback_audit.js',
];
const KNOWN_LEGAL_FILES = new Set([
  'lib/ai/fallbackGuard.js',
  'lib/feedFallback.js',
  'lib/capitalFlow.js',
]);
const RE = /fallback|兜底/i;

function walkFiles(root, dirRel, out, filter) {
  const abs = path.join(root, dirRel);
  let ents;
  try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch (e) { return out; }
  for (const ent of ents) {
    if (EXCLUDE_DIRS.has(ent.name)) continue;
    const rel = dirRel ? path.join(dirRel, ent.name) : ent.name;
    if (ent.isDirectory()) walkFiles(root, rel, out, filter);
    else if (filter(rel)) out.push(rel.split(path.sep).join('/'));
  }
  return out;
}

function isCommentLine(ln) {
  return /^\s*(\/\/|\*|\/\*)/.test(ln);
}

function classifyLine(rel, ln, lines, idx) {
  if (isCommentLine(ln)) return 'D';
  const ctx = lines.slice(Math.max(0, idx - 2), Math.min(lines.length, idx + 3)).join('\n');
  const hit = (ln.match(RE) || [''])[0];
  if (KNOWN_LEGAL_FILES.has(rel)) return 'A';
  if (/fallbackGuard|feedFallback/.test(ln) || /require\([^)]*(fallbackGuard|feedFallback)/.test(ln)) return 'A';
  if (/catch\b|\berr\b|\berror\b|fail|失败|异常|degraded|降级/i.test(ln) ||
      /catch\b|\.catch\s*\(/i.test(ctx)) return 'B';
  void hit;
  return 'C';
}

function scanFallback(root = ROOT) {
  const businessFiles = [
    ...walkFiles(root, 'lib', [], (rel) => rel.endsWith('.js')),
    ...walkFiles(root, 'routes', [], (rel) => rel.endsWith('.js')),
    ...walkFiles(root, 'public', [], (rel) => rel.endsWith('.js') || rel.endsWith('.html')),
  ];
  if (fs.existsSync(path.join(root, 'server.js'))) businessFiles.push('server.js');
  const scriptFiles = walkFiles(root, 'scripts', [], (rel) => rel.endsWith('.js'));
  const measuredScripts = scriptFiles.filter((rel) => !SELF_INSTRUMENTS.includes(rel));
  const scopeFiles = [...businessFiles, ...measuredScripts];

  const files = [];
  const buckets = { A: { files: 0, lines: 0 }, B: { files: 0, lines: 0 }, C: { files: 0, lines: 0 }, D: { files: 0, lines: 0 } };
  let totalLines = 0;
  for (const rel of scopeFiles) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    const lines = text.split('\n');
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
      if (!RE.test(lines[i])) continue;
      const cat = classifyLine(rel, lines[i], lines, i);
      hits.push({ line: i + 1, cat, text: lines[i].trim().slice(0, 180) });
    }
    if (!hits.length) continue;
    const counts = { A: 0, B: 0, C: 0, D: 0 };
    for (const h of hits) counts[h.cat]++;
    let primary = 'D';
    for (const k of ['A', 'B', 'C']) { if (counts[k] > 0) { primary = k; break; } }
    files.push({ rel, count: hits.length, counts, primary, hits });
    totalLines += hits.length;
  }
  files.sort((a, b) => b.count - a.count || a.rel.localeCompare(b.rel));
  for (const f of files) {
    buckets[f.primary].files++;
    for (const k of ['A', 'B', 'C', 'D']) buckets[k].lines += f.counts[k];
  }
  return {
    generatedAt: new Date().toISOString(),
    regex: '/fallback|兜底/i',
    scope: { businessFiles: businessFiles.length, measuredScripts: measuredScripts.length, totalFilesScanned: scopeFiles.length, excludedSelf: SELF_INSTRUMENTS },
    totalFiles: files.length,
    totalLines,
    buckets,
    files,
  };
}

function renderReport(r) {
  const L = [];
  const now = new Date();
  const ts = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
  L.push('# fallback 存量只读审计报告（2026-12-19）');
  L.push('');
  L.push(`> 生成时间：${ts}（Asia/Shanghai，本地时间）`);
  L.push('> 属性：第 102 条 工作台治理六期 · fallback 存量**只读**审计（Q1/Q4=甲）；固定文件名，重跑覆盖本文件。');
  L.push('> **重要：关键词候选报告，不是删除清单；本次不删任何 fallback / 空 catch；删除需另立条经评审 + 施工 + 验收。**');
  L.push('> 合法 fallback 链（如 `lib/ai/fallbackGuard.js`、`lib/feedFallback.js`、`lib/capitalFlow.js` 旧注释）本期未删改；空 catch 基线保持 `total=210 / route=0`。');
  L.push('');
  L.push('## 口径与总账');
  L.push('');
  L.push('- 复现命令：`node scripts/governance_fallback_audit.js`（只读扫描；仅写本报告）。');
  L.push(`- 正则：\`${r.regex}\`（行级；与 \`scripts/governance_audit.js\` 一致）。`);
  L.push(`- 扫描范围：businessFiles ${r.scope.businessFiles} 个文件 + measuredScripts ${r.scope.measuredScripts} 个（合计 ${r.scope.totalFilesScanned}；scripts 已排除量具自身：${r.scope.excludedSelf.map(s => '`' + s + '`').join('、')}）。`);
  L.push(`- **命中总账：${r.totalFiles} 个文件 / ${r.totalLines} 行**（与治理体检 fallback 观察项的上线口径一致；量具自身已排除，不自计）。`);
  L.push('- 说明：仅按 `/fallback|兜底/i` 命中行的上下文做**启发式分类**，用于人工盘点线索；分类不是删除/保留裁决，亦不代表对业务正确性的判定。');
  L.push('');
  L.push('## 分类桶（按文件主类别；优先级 A > B > C > D）');
  L.push('');
  L.push('| 类别 | 含义 | 命中行数 | 文件数（主类别） |');
  L.push('|---|---|---:|---:|');
  L.push(`| A 合法降级链 | 已知合法模块或其 require/引用（fallbackGuard / feedFallback / capitalFlow 等） | ${r.buckets.A.lines} | ${r.buckets.A.files} |`);
  L.push(`| B 空 catch / 错误降级 | 非注释命中行且 ±2 行上下文含 catch/error/fail/失败/异常/degraded/降级 | ${r.buckets.B.lines} | ${r.buckets.B.files} |`);
  L.push(`| C 旧实现或双轨候选 | 其余非注释命中代码行，需后续人工复核是否双轨/旧实现 | ${r.buckets.C.lines} | ${r.buckets.C.files} |`);
  L.push(`| D 仅注释 / 说明 | 命中行位于 //、* 或 /* 注释行，仅文字说明 | ${r.buckets.D.lines} | ${r.buckets.D.files} |`);
  L.push(`| **合计** | — | **${r.totalLines}** | **${r.totalFiles}** |`);
  L.push('');
  L.push('## Top 20 命中文件（含行号样例）');
  L.push('');
  L.push('| 排名 | 文件 | 命中行数 | 主类别 | A/B/C/D | 前 8 个命中行号 |');
  L.push('|---:|---|---:|---|---|---|');
  r.files.slice(0, 20).forEach((f, i) => {
    L.push(`| ${i + 1} | \`${f.rel}\` | ${f.count} | ${f.primary} | ${f.counts.A}/${f.counts.B}/${f.counts.C}/${f.counts.D} | ${f.hits.slice(0, 8).map(h => h.line).join(', ')} |`);
  });
  L.push('');
  L.push('## 各类别样例（文件:行号 + 原文摘录）');
  L.push('');
  for (const k of ['A', 'B', 'C', 'D']) {
    L.push(`### ${k} 类样例`);
    L.push('');
    const samples = [];
    for (const f of r.files) {
      for (const h of f.hits) if (h.cat === k) samples.push({ rel: f.rel, ...h });
      if (samples.length >= 12) break;
    }
    if (!samples.length) L.push('（无）');
    else for (const s of samples.slice(0, 12)) {
      L.push(`- \`${s.rel}:${s.line}\` — \`${s.text.replace(/`/g, "'")}\``);
    }
    L.push('');
  }
  L.push('## 全量文件清单（232 文件主类别与命中计数）');
  L.push('');
  L.push('| 文件 | 命中行数 | 主类别 | A/B/C/D | 命中行号（最多 12 个） |');
  L.push('|---|---:|---|---|---|');
  for (const f of r.files) {
    L.push(`| \`${f.rel}\` | ${f.count} | ${f.primary} | ${f.counts.A}/${f.counts.B}/${f.counts.C}/${f.counts.D} | ${f.hits.slice(0, 12).map(h => h.line).join(', ')} |`);
  }
  L.push('');
  L.push('## 边界与后续');
  L.push('');
  L.push('- 本报告只做盘点：**不删除、不修改**任何 fallback / 空 catch / 业务代码；本期无业务代码、判定逻辑、取数逻辑改动。');
  L.push('- 若后续要清理或合并 fallback：须从本报告按类别人工复核，另立条经评审 + 施工 + 验收，不得按关键词命中自动删代码。');
  L.push('- 合法 fallback 链（`lib/ai/fallbackGuard.js`、`lib/feedFallback.js`、`lib/capitalFlow.js` 等）本次保持不动；空 catch 守卫基线保持 210/0。');
  L.push('- 量具自排除：`scripts/governance_audit.js`、`scripts/test_governance_guard.js`、`scripts/governance_fallback_audit.js` 不计入本总账，避免新脚本自增命中。');
  L.push('');
  return L.join('\n');
}

if (require.main === module) {
  const r = scanFallback(ROOT);
  const out = path.join(ROOT, OUT_REL);
  fs.writeFileSync(out, renderReport(r), 'utf8');
  console.log(`[governance_fallback_audit] 命中 ${r.totalFiles} 文件 / ${r.totalLines} 行；分类文件数 A=${r.buckets.A.files} B=${r.buckets.B.files} C=${r.buckets.C.files} D=${r.buckets.D.files}`);
  console.log(`[governance_fallback_audit] 只读报告已写入 ${OUT_REL}（重跑覆盖同一文件）`);
}

module.exports = { scanFallback, SELF_INSTRUMENTS, OUT_REL };