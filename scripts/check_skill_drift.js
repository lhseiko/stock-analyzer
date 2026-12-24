#!/usr/bin/env node
/**
 * check_skill_drift.js —— 覆盖副本之前的漂移判据
 * ----------------------------------------------------------------
 * 为什么需要它：install 脚本的冲突守卫只看「内容是否与派生结果相同」，
 * 分辨不出「副本多了几行自己加的话」还是「派生算法变了」。直接 --force
 * 会把副本上别人写的东西静默冲掉。本脚本先回答一个问题：
 *   「这份副本的内容，归一化之后是都在真源里吗？」
 * 全都在 → 它只是一份滞后的派生件，可以安全 --force 覆盖。
 * 有真源里找不到的行 → 那份副本有独占内容，停手，交人裁决。
 *
 * 归一化（这一步不能省，省了判据当场失效）：
 *   1. frontmatter 只保留 name: / description:（跳过 version / display_name / agent_created）
 *   2. 正文剥掉派生时插入的预置说明行（WorkBuddy / Trae 各一行）
 *   3. SELF_NAME = 豆包 | WorkBuddy | Trae 一律归一成 SELF_NAME = *
 *
 * 用法：node scripts/check_skill_drift.js <副本路径> [<副本路径2> ...]
 * 退出码：0 = 零独有，可 --force；2 = 有独有，停手；1 = 参数缺失 / 文件不存在 / 真源读不到
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = path.join(ROOT, 'docs', 'ai-consensus', 'SKILL.md');

const SELF_RE = /^SELF_NAME = (豆包|WorkBuddy|Trae|dsh)\s*$/;
const PREAMBLES = [
  '本文件已预置为 WorkBuddy，无需再改；若你的名字不是 WorkBuddy，改下面这一行。',
  '本文件已预置为 Trae，无需再改；若你的名字不是 Trae，改下面这一行。',
  '本文件已预置为 dsh，无需再改；若 dialogue/agents.json 登记的名字不是 dsh，改下面这一行。',
];
const FM_KEEP = ['name:', 'description:'];

function splitFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== '---') throw new Error('第一行不是 ---');
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') { end = i; break; }
  }
  if (end < 0) throw new Error('frontmatter 未闭合');
  return { fm: lines.slice(1, end), body: lines.slice(end + 1) };
}

function normalize(text) {
  const { fm, body } = splitFrontmatter(text);
  const fmKeep = fm
    .filter((l) => FM_KEEP.some((k) => l.trim().startsWith(k)))
    .map((l) => l.trim());
  const bodyLines = body
    .filter((l) => !PREAMBLES.includes(l.trim()))
    .map((l) => l.trim().replace(SELF_RE, 'SELF_NAME = *'))
    .filter((l) => l !== '');
  return fmKeep.concat(bodyLines);
}

function main() {
  const files = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  if (!files.length) {
    console.error('用法：node scripts/check_skill_drift.js <副本路径> [<副本路径2> ...]');
    process.exit(1);
  }
  if (!fs.existsSync(SOURCE)) {
    console.error('[失败] 真源不存在：' + SOURCE);
    process.exit(1);
  }

  let masterSet;
  try {
    masterSet = new Set(normalize(fs.readFileSync(SOURCE, 'utf8')));
  } catch (e) {
    console.error('[失败] 真源归一化失败：' + e.message);
    process.exit(1);
  }

  let code = 0;
  for (const file of files) {
    if (!fs.existsSync(file)) {
      console.error('[失败] 副本不存在：' + file);
      code = 1;
      continue;
    }
    let norms;
    try {
      norms = normalize(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      console.error('[失败] ' + file + ' 归一化失败：' + e.message);
      code = 1;
      continue;
    }
    const orphan = [];
    const raw = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    norms.forEach((line) => {
      if (!masterSet.has(line)) orphan.push(line);
    });
    if (orphan.length === 0) {
      console.log('[滞后] ' + file + '：归一化后 0 行独有 ⇒ 可 --force 覆盖（' + norms.length + ' 行全部命中真源）');
    } else {
      console.error('[停手] ' + file + '：归一化后 ' + orphan.length + ' 行独有（真源里找不到），不予覆盖');
      orphan.slice(0, 20).forEach((l, i) => {
        // 行号：在原文里找该行首次出现的位置，找不到就标 +N
        const idx = raw.findIndex((r) => r.trim() === l);
        console.error('   ' + (idx >= 0 ? '行 ' + (idx + 1) : '另有 ') + '：' + (l.length > 100 ? l.slice(0, 100) + '…' : l));
      });
      if (orphan.length > 20) console.error('   …共 ' + orphan.length + ' 行，只列前 20');
      code = 2;
    }
  }
  process.exit(code);
}

main();