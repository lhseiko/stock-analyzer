/**
 * ai-consensus 全链生成器（带冲突守卫）
 * ----------------------------------------------------------------
 * 真源（唯一）：docs/ai-consensus/SKILL.md
 *   真源放在仓库里的理由：可版本化、可 review、clone 即得、豆包重装不会丢。
 *   AppData 下的安装副本是**产物**，不是真源——它在重装/换机时会消失。
 *
 * 派生方向（单向）：
 *   真源 ──派生──→ docs/ai-consensus/SKILL-WorkBuddy.md    （换 SELF_NAME + 加两行预置说明）
 *        ├─安装──→ ~/.workbuddy/skills/ai-consensus/SKILL.md （多 3 个技能规范字段）
 *        ├─拷贝──→ 豆包 .user_skills/ai-consensus/SKILL.md   （与真源逐字一致）
 *        ├─派生──→ Trae 文档 docs/ai-consensus/SKILL-Trae.md + ~/.trae-cn/skills/ai-consensus/SKILL.md（复用 make_trae_skill.buildTrae）
 *        └─派生──→ dsh 两份：仓库 .dsh/skills/ai-consensus/SKILL.md 与 ../.dsh/skills/ai-consensus/SKILL.md（SELF_NAME = dsh）
 *
 * 为什么需要冲突守卫：
 *   两个 AI 各自编辑自己读得到的那份文件。谁先改谁先赢的「静默覆盖」会让另一方的修改
 *   无声消失，而且不报错——事后无法分辨「没写进去」还是「被冲掉」。所以目标文件内容与
 *   派生结果不一致时：拒绝覆盖、列出差异、退出码 2，等人裁决。
 *
 * 用法：
 *   node scripts/install_ai_consensus_skill.js                  # 校验并派生（有冲突则拒绝）
 *   node scripts/install_ai_consensus_skill.js --force          # 以真源为准，强行覆盖副本（仍先跑漂移判据）
 *   node scripts/install_ai_consensus_skill.js --force --accept-drift  # 已裁决丢弃副本独有行时跳过漂移阻断
 *   node scripts/install_ai_consensus_skill.js --absorb=<path>  # 把某个副本的改动收编为新真源
 *
 * 退出码：0 = 全链一致；1 = 真源自检失败（未写盘）；2 = 副本有本地改动，需裁决（未写盘）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'docs', 'ai-consensus');
const SOURCE = path.join(DIR, 'SKILL.md'); // 真源
const WB_DOC = path.join(DIR, 'SKILL-WorkBuddy.md');
const WB_INSTALL = path.join(os.homedir(), '.workbuddy', 'skills', 'ai-consensus', 'SKILL.md');
const DB_INSTALL = path.join(
  os.homedir(),
  'AppData', 'Local', 'Doubao', 'User Data', 'Default', '.doubao',
  'agent_mode', 'workspace', '.user_skills', 'ai-consensus', 'SKILL.md'
);

const SELF_DB = 'SELF_NAME = 豆包';
const SELF_WB = 'SELF_NAME = WorkBuddy';
const SELF_DSH = 'SELF_NAME = dsh';
const WB_PREAMBLE = '本文件已预置为 WorkBuddy，无需再改；若你的名字不是 WorkBuddy，改下面这一行。';
const DSH_PREAMBLE = '本文件已预置为 dsh，无需再改；若 dialogue/agents.json 登记的名字不是 dsh，改下面这一行。';
const EXTRA_FIELDS = ['version: 1.0.0', 'display_name: 多AI协商台'];
const TAIL_FIELD = 'agent_created: true';
const DSH_EXTRA_FIELDS = ['version: 1.0.0-dsh', 'display_name: 多AI协商台（dsh 版）'];
const DSH_WHEN = 'whenToUse: 用户要求多方 AI 协商、评审、外审、留档，或显式点名本技能时';

// dsh 的两份实际加载副本：仓库内 + 项目根上一级（D:\\stock analyzer\\.dsh）
const DSH_DOC = path.join(ROOT, '.dsh', 'skills', 'ai-consensus', 'SKILL.md');
const DSH_INSTALL = path.resolve(ROOT, '..', '.dsh', 'skills', 'ai-consensus', 'SKILL.md');

// Trae 侧复用既有生成器，不另写一套派生算法（frontmatter 只留 name / description）
const { buildTrae } = require('./make_trae_skill');
const TRAE_DOC = path.join(DIR, 'SKILL-Trae.md');
const TRAE_INSTALL = path.join(os.homedir(), '.trae-cn', 'skills', 'ai-consensus', 'SKILL.md');

const ARGS = process.argv.slice(2);
const FORCE = ARGS.includes('--force');
const ACCEPT_DRIFT = ARGS.includes('--accept-drift');
const absorbArg = ARGS.find((a) => a.startsWith('--absorb='));

function atomicWrite(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function splitFrontmatter(text) {
  const lines = text.split('\n');
  if (lines[0].trim() !== '---') throw new Error('第一行不是 ---，frontmatter 缺失');
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      return { fm: lines.slice(1, i), body: lines.slice(i + 1).join('\n') };
    }
  }
  throw new Error('frontmatter 未闭合');
}

/** 打印两个文本的前若干处差异，每行截断，避免刷屏 */
function reportDiff(label, expected, actual, limit) {
  const a = expected.split('\n');
  const b = actual.split('\n');
  const max = Math.max(a.length, b.length);
  let shown = 0;
  console.log('  [' + label + '] 差异（期望 vs 实际）：');
  for (let i = 0; i < max && shown < (limit || 4); i++) {
    if ((a[i] || '') !== (b[i] || '')) {
      shown++;
      console.log('   行' + (i + 1) + ' 期望: ' + String(a[i] || '(无)').slice(0, 90));
      console.log('   行' + (i + 1) + ' 实际: ' + String(b[i] || '(无)').slice(0, 90));
    }
  }
  if (!shown) console.log('   （行级无差异，仅末尾换行或空白不同）');
}

// ---- 0. 收编模式：把某个副本的改动提升为新真源 ----
if (absorbArg) {
  const from = absorbArg.slice('--absorb='.length);
  if (!fs.existsSync(from)) {
    console.error('[失败] --absorb 指定的文件不存在：' + from);
    process.exit(1);
  }
  const text = fs.readFileSync(from, 'utf8');
  try {
    splitFrontmatter(text);
  } catch (e) {
    console.error('[失败] 待收编文件 frontmatter 非法：' + e.message);
    process.exit(1);
  }
  if (!new RegExp('^' + SELF_DB + '$', 'm').test(text)) {
    console.error('[失败] 待收编文件里找不到「' + SELF_DB + '」，不是豆包版真源');
    process.exit(1);
  }
  if (text !== fs.readFileSync(SOURCE, 'utf8')) {
    atomicWrite(SOURCE, text);
    console.log('[完成] 已收编为新真源：' + from + ' → ' + SOURCE);
  } else {
    console.log('[完成] 待收编文件与真源已一致，无需写入');
  }
}

// ---- 1. 真源自检 ----
const master = fs.readFileSync(SOURCE, 'utf8');
const problems = [];
const selfCount = master.split('\n').filter((l) => l.trim() === SELF_DB).length;
if (selfCount !== 1) problems.push('真源里「' + SELF_DB + '」应恰好 1 处，实际 ' + selfCount + ' 处');
if (master.includes(SELF_WB)) problems.push('真源里不应出现 WorkBuddy 身份行（派生方向反了）');
if (master.split('\n').filter((l) => l.trim() === '## 身份').length !== 1) {
  problems.push('真源里「## 身份」应恰好 1 处');
}
if (problems.length) {
  problems.forEach((p) => console.error('[失败] ' + p));
  process.exit(1);
}

// ---- 2. 计算三份期望内容 ----
const wbFull = master
  .replace('## 身份\n\n', '## 身份\n\n' + WB_PREAMBLE + '\n\n')
  .replace(SELF_DB, SELF_WB);

if (!wbFull.includes(WB_PREAMBLE)) problems.push('派生失败：预置说明未插入');
if (wbFull.split('\n').filter((l) => l.trim() === SELF_WB).length !== 1) problems.push('派生后 WorkBuddy 身份行不唯一');
if (wbFull.includes(SELF_DB)) problems.push('派生后仍残留豆包身份行');

const { fm, body } = splitFrontmatter(wbFull);
const nameLine = fm.find((l) => l.startsWith('name:'));
const descLine = fm.find((l) => l.startsWith('description:'));
if (!nameLine || !descLine) problems.push('派生件缺 name 或 description');
const installText = ['---', nameLine, ...EXTRA_FIELDS, descLine, TAIL_FIELD, '---', body].join('\n');

const back = splitFrontmatter(installText);
if (back.body !== body) problems.push('安装副本正文与派生件不一致');
if (!/^name:\s*ai-consensus\s*$/m.test(installText)) problems.push('安装副本 name 与目录不同名');
if (!back.fm.includes(TAIL_FIELD)) problems.push('安装副本缺 agent_created');

// dsh 两份：换 SELF_NAME=dsh，加预置说明，清掉旧 DeepSeek 身份残留
const dshFull = master
  .replace('## 身份\n\n', '## 身份\n\n' + DSH_PREAMBLE + '\n\n')
  .replace(SELF_DB, SELF_DSH);
if (dshFull.split('\n').filter((l) => l.trim() === SELF_DSH).length !== 1) problems.push('派生后 dsh 身份行不唯一');
if (dshFull.includes(SELF_DB) || dshFull.includes(SELF_WB)) problems.push('dsh 派生件仍残留其他身份行');
if (dshFull.includes('DeepSeek')) problems.push('dsh 派生件仍残留 DeepSeek');
const dshSplit = splitFrontmatter(dshFull);
const dshFm = dshSplit.fm;
const dshNameLine = dshFm.find((l) => l.startsWith('name:'));
const dshDescLine = dshFm.find((l) => l.startsWith('description:'));
const dshInstallText = ['---', dshNameLine, ...DSH_EXTRA_FIELDS, dshDescLine, DSH_WHEN, TAIL_FIELD, '---', dshSplit.body].join('\n');
if (dshInstallText.includes('DeepSeek')) problems.push('dsh 安装副本仍残留 DeepSeek');

// Trae 两份期望内容：直接调 buildTrae（内部自带真源自检）
let trae = null;
try {
  trae = buildTrae(master);
} catch (e) {
  problems.push('Trae 派生失败：' + e.message);
}

if (problems.length) {
  problems.forEach((p) => console.error('[失败] ' + p));
  process.exit(1);
}

// ---- 3. 冲突检测（不覆盖任何有本地改动的副本） ----
const targets = [
  { label: 'WorkBuddy 版', file: WB_DOC, expected: wbFull, required: true },
  { label: 'WorkBuddy 安装副本', file: WB_INSTALL, expected: installText, required: false },
  { label: '豆包安装副本', file: DB_INSTALL, expected: master, required: false },
  { label: 'Trae 文档', file: TRAE_DOC, expected: trae ? trae.docText : '', required: true },
  { label: 'Trae 安装副本', file: TRAE_INSTALL, expected: trae ? trae.installText : '', required: false },
  { label: 'dsh 仓库副本', file: DSH_DOC, expected: dshInstallText, required: true },
  { label: 'dsh 上一级安装副本', file: DSH_INSTALL, expected: dshInstallText, required: true },
];

const conflicts = [];
const writes = [];
const notes = [];

targets.forEach((t) => {
  if (!fs.existsSync(t.file)) {
    if (t.required) {
      writes.push(t); // docs 内的派生件不存在就直接生成
    } else {
      notes.push(t.label + '：目录不存在，跳过（该侧尚未安装本技能）');
    }
    return;
  }
  const actual = fs.readFileSync(t.file, 'utf8');
  if (actual === t.expected) {
    notes.push(t.label + '：已是同一内容');
  } else {
    conflicts.push({ label: t.label, file: t.file, expected: t.expected, actual, forced: FORCE });
  }
});

const realConflicts = conflicts.filter((c) => !c.forced);
if (realConflicts.length) {
  console.error('[需裁决] 以下副本有本地改动，与真源派生结果不一致，本次未写盘：');
  realConflicts.forEach((c) => {
    console.error('- ' + c.label + '：' + c.file);
    reportDiff(c.label, c.expected, c.actual);
  });
  console.error('');
  console.error('两种处理，二选一：');
  console.error('  a) 那些改动该保留 → 收编为新真源，再重新派生：');
  console.error('     node scripts/install_ai_consensus_skill.js --absorb="<上面那个文件>"');
  console.error('  b) 那些改动该丢弃 → 以真源为准强制覆盖：');
  console.error('     node scripts/install_ai_consensus_skill.js --force');
  process.exit(2);
}

// ---- 3.5 --force 前的漂移判据：Trae 两份有独有内容就停手，不许盲目覆盖 ----
if (FORCE && !ACCEPT_DRIFT) {
  const driftScript = path.join(__dirname, 'check_skill_drift.js');
  const driftFiles = [TRAE_DOC, TRAE_INSTALL, DSH_DOC, DSH_INSTALL].filter((p) => fs.existsSync(p));
  if (driftFiles.length) {
    console.log('[判据] --force 前先跑漂移判据：' + driftFiles.length + ' 份派生副本');
    try {
      execFileSync(process.execPath, [driftScript].concat(driftFiles), { stdio: 'inherit' });
    } catch (e) {
      console.error('');
      console.error('[中断] 漂移判据未通过（见上方「停手」清单），本次未写任何文件。');
      console.error('       那些独有行可能是人的改动，--force 会静默冲掉。先裁决，再决定是否覆盖。');
      process.exit(2);
    }
  }
}

// ---- 4. 写盘 ----
const toWrite = writes.concat(conflicts.filter((c) => c.forced));
toWrite.forEach((t) => {
  fs.mkdirSync(path.dirname(t.file), { recursive: true });
  atomicWrite(t.file, t.expected);
  console.log('[完成] ' + t.label + '：已写入' + (t.forced ? '（--force 覆盖）' : '') + ' → ' + t.file);
});
notes.forEach((n) => console.log('[完成] ' + n));

// ---- 5. 终验 ----
const read = (p) => fs.readFileSync(p, 'utf8');
const verify = [
  ['真源 SELF_NAME = 豆包', read(SOURCE).includes(SELF_DB)],
  ['WorkBuddy 版 SELF_NAME = WorkBuddy', read(WB_DOC).includes(SELF_WB)],
  ['WorkBuddy 版 = 真源派生结果', read(WB_DOC) === wbFull],
  ['WorkBuddy 安装副本正文 = 派生正文', splitFrontmatter(read(WB_INSTALL)).body === splitFrontmatter(wbFull).body],
  ['豆包安装副本 = 真源', !fs.existsSync(DB_INSTALL) || read(DB_INSTALL) === read(SOURCE)],
  ['Trae 文档 = 派生结果', fs.existsSync(TRAE_DOC) && read(TRAE_DOC) === (trae ? trae.docText : '')],
  ['Trae 安装副本正文 = 派生正文', fs.existsSync(TRAE_INSTALL) && splitFrontmatter(read(TRAE_INSTALL)).body === splitFrontmatter(trae ? trae.docText : '').body],
  ['dsh 仓库副本 SELF_NAME = dsh', read(DSH_DOC).includes(SELF_DSH)],
  ['dsh 仓库副本 = 派生结果', read(DSH_DOC) === dshInstallText],
  ['dsh 上一级副本 = 派生结果', read(DSH_INSTALL) === dshInstallText],
  ['dsh 两份无 DeepSeek 残留', !read(DSH_DOC).includes('DeepSeek') && !read(DSH_INSTALL).includes('DeepSeek')],
];
verify.forEach(([label, ok]) => (ok ? console.log('[通过] ' + label) : console.error('[失败] ' + label)));
if (verify.some(([, ok]) => !ok)) process.exit(1);
console.log('全链一致。');
