'use strict';
// 从真源派生 Trae 版（严格沿用 install_ai_consensus_skill.js 的派生算法）
// 两种用法：直接跑（写盘 + 打印）；被 install 脚本 require 复用 buildTrae()。
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'docs/ai-consensus/SKILL.md');
const OUT_DOC = path.join(ROOT, 'docs/ai-consensus/SKILL-Trae.md');
const OUT_INSTALL = path.join(os.homedir(), '.trae-cn/skills/ai-consensus/SKILL.md');

const SELF_DB = 'SELF_NAME = 豆包';
const SELF_TR = 'SELF_NAME = Trae';
const PRE = '本文件已预置为 Trae，无需再改；若你的名字不是 Trae，改下面这一行。';

function buildTrae(master) {
  const cnt = master.split('\n').filter((l) => l.trim() === SELF_DB).length;
  if (cnt !== 1) throw new Error('真源身份行应恰好 1 处，实际 ' + cnt);
  if (master.includes(SELF_TR)) throw new Error('真源里不应出现 Trae 身份行（派生方向反了）');
  if (master.split('\n').filter((l) => l.trim() === '## 身份').length !== 1) {
    throw new Error('真源里「## 身份」应恰好 1 处');
  }

  const traeFull = master
    .replace('## 身份\n\n', '## 身份\n\n' + PRE + '\n\n')
    .replace(SELF_DB, SELF_TR);

  if (!traeFull.includes(PRE)) throw new Error('预置说明未插入');
  if (traeFull.split('\n').filter((l) => l.trim() === SELF_TR).length !== 1) throw new Error('Trae 身份行不唯一');
  if (traeFull.includes(SELF_DB)) throw new Error('派生后仍残留豆包身份行');

  const lines = traeFull.split('\n');
  if (lines[0].trim() !== '---') throw new Error('frontmatter 缺失');
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') { end = i; break; }
  }
  if (end < 0) throw new Error('frontmatter 未闭合');
  const fm = lines.slice(1, end);
  const body = lines.slice(end + 1).join('\n');
  const nameLine = fm.find((l) => l.startsWith('name:'));
  const descLine = fm.find((l) => l.startsWith('description:'));
  if (!nameLine || !descLine) throw new Error('缺 name 或 description');

  // Trae 侧本地技能的既有格式只有 name + description（见 .trae-cn/skills/task-card-gate），沿用最简
  const installText = ['---', nameLine, descLine, '---', body].join('\n');

  return { docText: traeFull, installText, body };
}

module.exports = { buildTrae, SELF_DB, SELF_TR, PRE, SRC, OUT_DOC, OUT_INSTALL };

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

if (require.main === module) {
  const master = fs.readFileSync(SRC, 'utf8');
  const { docText, installText, body } = buildTrae(master);

  atomicWrite(OUT_DOC, docText);
  atomicWrite(OUT_INSTALL, installText);

  const crypto = require('crypto');
  const md5 = (t) => crypto.createHash('md5').update(t, 'utf8').digest('hex').slice(0, 8).toUpperCase();
  console.log('真源      ' + master.split('\n').length + ' 行 / ' + Buffer.byteLength(master,'utf8') + ' 字节 / ' + md5(master));
  console.log('Trae 文档 ' + docText.split('\n').length + ' 行 / ' + Buffer.byteLength(docText,'utf8') + ' 字节 / ' + md5(docText) + ' → ' + OUT_DOC);
  console.log('Trae 安装 ' + installText.split('\n').length + ' 行 / ' + Buffer.byteLength(installText,'utf8') + ' 字节 / ' + md5(installText) + ' → ' + OUT_INSTALL);
  console.log('检查：安装副本正文 = 派生正文 → ' + (installText.split('\n').slice(4).join('\n') === body));
}