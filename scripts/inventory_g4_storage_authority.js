#!/usr/bin/env node
/**
 * 第 10 条 0-4 · G4 存储权威源登记表（只读扫描）
 * 扫 data/ 一级目录 + 生产代码中的引用文件，输出：
 *   docs/inventory-g4-storage-authority.md
 * 只读：不写 data/、不写库、不迁移任何文件。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const OUT = path.join(ROOT, 'docs', 'inventory-g4-storage-authority.md');

function walkFiles(dir, acc) {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, acc);
    else if (ent.isFile()) acc.push(p);
  }
  return acc;
}

const dirs = fs.readdirSync(DATA, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

// 人工分类（依据目录名 + 历史条沉淀；未确定者标「待确认」，不臆造）
function classify(name) {
  if (/bak|backup|_backup/i.test(name)) return { kind: 'backup', retention: '只读归档（建议保留，不参与业务扫描）' };
  if (/^(ai_cache|cache|index_cache)$/.test(name)) return { kind: 'cache', retention: '覆盖式重算（TTL 无统一声明）' };
  if (name === 'logs') return { kind: 'derived', retention: '按文件滚动（观测日志，非业务事实）' };
  if (name === 'preview') return { kind: 'derived', retention: '按需重建' };
  if (/^(reports|analysis-reports|change-analysis-ab|audit|consistency-audit|learning|sentiment-accuracy|test-scenes)$/.test(name)) {
    return { kind: 'derived', retention: '可重建（由权威源推导）' };
  }
  return { kind: 'authority', retention: '长期保留（无自动清理，需人工归档）' };
}

// 生产代码引用扫描（只看 lib/routes/server，避免测试与脚本噪声）
const prodFiles = [];
function walkProd(dir, acc) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkProd(p, acc);
    else if (ent.isFile() && p.endsWith('.js')) acc.push(p);
  }
  return acc;
}
walkProd(path.join(ROOT, 'lib'), prodFiles);
for (const f of fs.readdirSync(path.join(ROOT, 'routes'))) if (f.endsWith('.js')) prodFiles.push(path.join(ROOT, 'routes', f));
prodFiles.push(path.join(ROOT, 'server.js'));

const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');
const prodSrc = prodFiles.map((f) => ({ file: rel(f), text: fs.readFileSync(f, 'utf8') }));

function refsFor(name) {
  const needle = "'" + name + "'";
  const needle2 = '"' + name + '"';
  return prodSrc.filter((x) => x.text.includes(needle) || x.text.includes(needle2)).map((x) => x.file).sort();
}

const rows = [];
for (const name of dirs) {
  const abs = path.join(DATA, name);
  const files = walkFiles(abs, []);
  let bytes = 0;
  for (const f of files) { try { bytes += fs.statSync(f).size; } catch (e) { /* ignore */ } }
  const c = classify(name);
  const refs = refsFor(name);
  rows.push({
    name, kind: c.kind, retention: c.retention,
    count: files.length, kb: Math.round(bytes / 1024),
    refs,
    writer: refs.length === 1 ? refs[0] : (refs.length === 0 ? '生产代码未直接引用' : '多文件引用（' + refs.length + '），读写需人工区分'),
  });
}

const backups = rows.filter((r) => r.kind === 'backup');
const multiRef = rows.filter((r) => r.refs.length > 1);

let generated = 'unknown';
try { generated = execSync('git log -1 --format=%cI', { cwd: ROOT }).toString().trim(); } catch (e) { /* ignore */ }

const lines = [];
lines.push('# G4 · 存储权威源登记表（第 10 条第 0 期盘点）');
lines.push('');
lines.push('- 生成方式：`node scripts/inventory_g4_storage_authority.js`（只读：不写 data/、不写库、不迁移）');
lines.push('- 生成时间基准：git 最后提交 `' + generated + '`');
lines.push('- 扫描范围：`data/` 一级目录 **' + dirs.length + '** 个；引用扫描 = `lib/**/*.js` + `routes/*.js` + `server.js`');
lines.push('- 判定口径：分类按目录名 + 历史条沉淀人工判定（authority=业务权威 / cache=可重算缓存 / derived=派生报告 / backup=归档）；保留期无代码声明的写「未定义」，不臆造；文件数为生成时快照（业务运行会变化），分类与写者关系可复现。');
lines.push('');
lines.push('## 1 登记表（每域：唯一写者 + 保留期）');
lines.push('');
lines.push('| # | 目录 | 分类 | 文件数 | 大小KB | 生产引用/写者候选 | 唯一写者判定 | 保留期 | schema 版本 |');
lines.push('|---|---|---|---|---|---|---|---|---|');
rows.forEach((r, i) => {
  const schema = r.kind === 'cache' ? '无' : (r.name === 'judgments' ? '见 lib 判定存储版本字段（未统一）' : '未声明（JSON 目录）');
  lines.push('| ' + (i + 1) + ' | `data/' + r.name + '/` | ' + r.kind + ' | ' + r.count + ' | ' + r.kb + ' | ' + (r.refs.length ? r.refs.map((x) => '`' + x + '`').join('<br>') : '—') + ' | ' + r.writer + ' | ' + r.retention + ' | ' + schema + ' |');
});
lines.push('');
lines.push('## 2 备份 / 归档目录（只读，不参与业务扫描）');
lines.push('');
if (backups.length === 0) {
  lines.push('无。');
} else {
  for (const b of backups) lines.push('- `data/' + b.name + '/`（' + b.count + ' 文件，' + b.kb + 'KB）');
  lines.push('');
  lines.push('> 建议：以上目录只读保留，任何清理动作走人工审批；本条只登记、不迁移。');
}
lines.push('');
lines.push('## 3 多引用目录（读写者需人工区分）');
lines.push('');
if (multiRef.length === 0) {
  lines.push('无。');
} else {
  for (const m of multiRef) lines.push('- `data/' + m.name + '/`：' + m.refs.map((x) => '`' + x + '`').join('、'));
}
lines.push('');
lines.push('## 4 复现命令');
lines.push('');
lines.push('```bash');
lines.push('node scripts/inventory_g4_storage_authority.js');
lines.push('```');
lines.push('');

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, lines.join('\n'), 'utf8');
console.log('[0-4 G4] 已生成 ' + rel(OUT) + '：目录 ' + dirs.length + ' · 备份目录 ' + backups.length + ' · 多引用 ' + multiRef.length);
