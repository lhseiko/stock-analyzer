#!/usr/bin/env node
/**
 * check_verbatim.js — 原话保真自查工具（第 65 条 S6）
 *
 * 定位：检测器，不是执法器。按需手动跑，**不挂 quick，exit 恒 0**。
 * 职责两项：
 *   1) 重算 00-原话.md 各轮锚点（含全文/正文双口径判定），与声明比对；
 *   2) 扫条目内引用（00-任务 / 02 / 03 / 04 / 07 / 11 / 13 / progress / STATUS / WAKE 本条行），
 *      逐字比对 + 强约束词计数比对，输出一致 / 失真清单；并能识别「引用了别的条目原话」的跨条串号。
 *
 * 用法：
 *   node scripts/check_verbatim.js --case 65
 *   node scripts/check_verbatim.js --case 66 --root "D:/stock analyzer/stock-analyzer"
 *
 * 口径规则（第 65 条 S4-a）：
 *   正文口径 = 围栏代码块内文字，含标点与空格，不含开头的 markdown 链接前缀与前后空行（默认）
 *   全文口径 = 含开头链接前缀的整段
 *   声明了哪个口径就按哪个口径算；只给数字不报口径 → 按正文口径判并提示。
 */

const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
function argOf(name, dflt) {
  const i = argv.findIndex(a => a === name || a.startsWith(name + '='));
  if (i < 0) return dflt;
  const eq = argv[i].indexOf('=');
  return eq >= 0 ? argv[i].slice(eq + 1) : argv[i + 1];
}
const CASE_NO = argOf('--case', null);
const ROOT = argOf('--root', path.join(__dirname, '..'));
const DIALOGUE = path.join(ROOT, 'dialogue');

const CONSTRAIN_WORDS = ['不', '别', '禁止', '必须', '只', '无法', '没有', '不得'];

if (!CASE_NO) {
  console.log('用法：node scripts/check_verbatim.js --case <条号> [--root <项目根>]');
  console.log('（按需工具，exist 恒 0；不挂 quick）');
  process.exit(0);
}

function findCaseDir(no) {
  const pref = String(no).padStart(2, '0') + '-';
  if (!fs.existsSync(DIALOGUE)) return null;
  const hit = fs.readdirSync(DIALOGUE).filter(n => n.startsWith(pref) && fs.statSync(path.join(DIALOGUE, n)).isDirectory());
  return hit.length ? path.join(DIALOGUE, hit[0]) : null;
}

function parseRounds(file) {
  const src = fs.readFileSync(file, 'utf8');
  const rounds = [];
  const blocks = src.split(/^##\s*第\s*(\d+)\s*轮/m);
  // blocks: [前言, '1', 内容, '2', 内容, ...]
  for (let i = 1; i < blocks.length; i += 2) {
    const n = Number(blocks[i]);
    const body = blocks[i + 1] || '';
    const codeMatch = body.match(/```(?:text)?\r?\n([\s\S]*?)\r?\n```/);
    const anchors = [];
    const anchorLines = body.match(/^(?:[-*]\s*)?锚点[^\n]*$/gm) || [];
    for (const line of anchorLines) {
      const scope = /全文/.test(line) ? 'full' : 'body';
      const clean = line.replace(/`/g, '');
      const h = clean.match(/首10字\s*=\s*(.*?)(?=\s*(?:[\/｜|;；]\s*)?(?:末10字|总字数|$))/);
      const t = clean.match(/末10字\s*=\s*(.*?)(?=\s*(?:[\/｜|;；]\s*)?(?:总字数|首10字|$))/);
      const L = clean.match(/总字数\s*=\s*\*{0,2}(\d+)\*{0,2}/);
      anchors.push({
        scope,
        hasScopeWord: /全文|正文/.test(line),
        head: h ? h[1].trim() : null,
        tail: t ? t[1].trim() : null,
        len: L ? Number(L[1]) : null,
      });
    }
    rounds.push({ n, hasText: !!codeMatch, text: codeMatch ? codeMatch[1] : '', anchors });
  }
  return { src, rounds };
}

function bodyOf(text) {
  return text.replace(/^\[[^\]]*\]\(\s*<?[^>]*>?\s*\)\s*/, '');
}

function measure(round) {
  const full = round.text.trim();
  const body = bodyOf(full);
  return {
    full: { text: full, len: full.length, head: full.slice(0, 10), tail: full.slice(-10) },
    body: { text: body, len: body.length, head: body.slice(0, 10), tail: body.slice(-10) },
  };
}

function wordCount(s) {
  const out = {};
  for (const w of CONSTRAIN_WORDS) {
    const re = new RegExp(w, 'g');
    out[w] = (s.match(re) || []).length;
  }
  return out;
}

const dir = findCaseDir(CASE_NO);
const report = [];
const say = (s) => { report.push(s); console.log(s); };

say(`# check_verbatim · 第 ${CASE_NO} 条`);
if (!dir) {
  say(`✗ 未找到 dialogue/${String(CASE_NO).padStart(2, '0')}-* 目录`);
  process.exit(0);
}
say(`条目：${path.basename(dir)}`);

const oriFile = path.join(dir, '00-原话.md');
if (!fs.existsSync(oriFile)) {
  say('✗ 00-原话.md 不存在：本条建档未完成（旧条目按 S4-b 用替代事实源，见 SKILL）');
  process.exit(0);
}

const { rounds } = parseRounds(oriFile);
say(`轮次：${rounds.length} 轮（第 ${rounds.map(r => r.n).join('、')} 轮）`);

// —— 1. 锚点重算 ——
let anchorFail = 0;
const allText = [];
for (const r of rounds) {
  if (!r.hasText) { say(`\n## 第 ${r.n} 轮 — 无原话正文（空轮，跳过）`); continue; }
  const m = measure(r);
  allText.push({ n: r.n, full: m.full.text, body: m.body.text });
  say(`\n## 第 ${r.n} 轮锚点重算`);
  say(`  正文口径：${m.body.len} 字 / 首10=${m.body.head} / 末10=${m.body.tail}`);
  say(`  全文口径：${m.full.len} 字 / 首10=${m.full.head} / 末10=${m.full.tail}`);
  if (!r.anchors.length) { anchorFail++; say('  ✗ 未声明锚点（缺 S4-a 三件套，按失真计，不得假绿）'); continue; }
  for (const a of r.anchors) {
    const act = a.scope === 'full' ? m.full : m.body;
    const probs = [];
    if (a.len !== null && a.len !== act.len) probs.push(`字数 声明${a.len} 实算${act.len}`);
    if (a.head && a.head !== act.head) probs.push(`首10 声明「${a.head}」实算「${act.head}」`);
    if (a.tail && a.tail !== act.tail) probs.push(`末10 声明「${a.tail}」实算「${act.tail}」`);
    if (!a.hasScopeWord) say('  ⚠ 该锚点行未声明口径（按正文口径判）');
    if (probs.length) { anchorFail++; say(`  ✗ ${a.scope === 'full' ? '全文' : '正文'}口径锚点失真：${probs.join('；')}`); }
    else say(`  ✓ ${a.scope === 'full' ? '全文' : '正文'}口径锚点吻合`);
  }
}

// —— 2. 引用扫描 ——
// 第131条 W4：引用清单补 05-汇总.md / 01-约束.md / 08-外审包.md / 12-外审回复.md；04-汇总.md 已废弃（不再扫描；历史文件只读）
const REF_FILES = ['00-任务.md', '01-约束.md', '02-提案.md', '05-汇总.md', '07-最终方案.md', '08-外审包.md', '11-拍板.md', '12-外审回复.md', '13-任务卡.md', 'progress.md', 'STATUS.md', 'ASK.md'];
function listRefFiles() {
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (REF_FILES.includes(f) || /^03-评审-.+\.md$/.test(f) || /^14-验收-.+\.md$/.test(f) || /^interject-\d+\.md$/.test(f)) out.push(path.join(dir, f));
  }
  const wake = path.join(DIALOGUE, 'WAKE.md');
  if (fs.existsSync(wake)) out.push(wake);
  return out;
}

// 其它条目的原话，用于跨条串号识别
function loadOtherOriginals() {
  const list = [];
  if (!fs.existsSync(DIALOGUE)) return list;
  for (const n of fs.readdirSync(DIALOGUE)) {
    if (!/^\d{2,}-/.test(n)) continue;
    if (path.join(DIALOGUE, n) === dir) continue;
    const f = path.join(DIALOGUE, n, '00-原话.md');
    if (!fs.existsSync(f)) continue;
    try {
      const { rounds: rs } = parseRounds(f);
      for (const r of rs) if (r.hasText) list.push({ caseDir: n, n: r.n, text: r.text });
    } catch (e) { /* 单条目解析失败不影响整体 */ }
  }
  return list;
}

function isSub(s, t) { return t && s && t.indexOf(s) >= 0; }
function longestCommon(a, b) {
  // 只看 a 是否有 >=12 字片段出现在 b 中（够判串号嫌疑）
  const step = 12;
  if (a.length < step) return 0;
  let best = 0;
  for (let i = 0; i + step <= a.length; i += 3) {
    const chunk = a.slice(i, i + step);
    if (b.indexOf(chunk) >= 0) best = Math.max(best, step);
  }
  return best;
}

const others = loadOtherOriginals();
let refTotal = 0, refOk = 0, refBad = 0, crossHits = 0, crossDeclared = 0;
say('\n## 引用扫描（「」内片段）');
for (const f of listRefFiles()) {
  const rel = path.relative(ROOT, f);
  let txt = fs.readFileSync(f, 'utf8');
  if (path.basename(f) === 'WAKE.md') {
    txt = txt.split('\n').filter(l => l.indexOf(`第 ${CASE_NO} 条`) >= 0 || l.indexOf(`第${CASE_NO}条`) >= 0).join('\n');
    if (!txt.trim()) continue;
  }
  const lines = txt.split('\n');
  const seen = new Set();
  for (let li = 0; li < lines.length; li++) {
    const lineText = lines[li];
    const quoteMatches = [...lineText.matchAll(/「([^「」\n]{6,200})」/g)];
    for (const qm of quoteMatches) {
      const q = qm[1];
      const key = rel + '\u0000' + q;
      if (seen.has(key)) continue;
      seen.add(key);
      const inCase = allText.some(t => isSub(q, t.full));
      if (inCase) { refTotal++; refOk++; continue; }
      let cross = null;
      for (const o of others) {
        if (isSub(q, o.text) || longestCommon(q, o.text) >= 12) { cross = o; break; }
      }
      if (cross) {
        // 已标明来源的跨条引用属合规。只看引号附近 ±80 字符窗口里的条号标注，
        // 不能看整行——WAKE 行首的「第 65 条」是目标条号，会误判成来源标注。
        const at = qm.index;
        const win = lineText.slice(Math.max(0, at - 80), at + q.length + 80);
        const nos = [...win.matchAll(/第\s*(\d+)\s*条/g)].map(m => Number(m[1])).filter(n => n !== Number(CASE_NO));
        const looseDecl = /跨条|另一条|不属本条|仅作.{0,4}背景|另参考/.test(win);
        if (nos.length || looseDecl) {
          crossDeclared++; refTotal++;
          say(`  ○ 已标注跨条引用 ${rel}：「${q.slice(0, 34)}${q.length > 34 ? '…' : ''}」← ${cross.caseDir} 第 ${cross.n} 轮（附近有来源标注，合规）`);
        } else {
          crossHits++; refBad++;
          say(`  ✗ 跨条串号嫌疑 ${rel}：「${q.slice(0, 40)}${q.length > 40 ? '…' : ''}」→ 命中 ${cross.caseDir} 第 ${cross.n} 轮，不属本条且未标来源`);
        }
      } else {
        refTotal++; // 业务引号，如「资金面中性偏空」，不计失真
      }
    }
  }
}
say(`  统计：引用片段 ${refTotal} 处（逐字命中本条 ${refOk} / 已标注跨条 ${crossDeclared} / 未标来源串号 ${crossHits} / 其余按业务文案忽略）`);

// —— 3. 强约束词计数 ——
say('\n## 强约束词计数（锚点第四位）');
for (const t of allText) {
  const wc = wordCount(t.body);
  say(`  第 ${t.n} 轮：` + CONSTRAIN_WORDS.map(w => `${w}=${wc[w]}`).join(' / '));
}

// —— 4. 结论 ——
say('\n## 结论');
say(`  锚点：${anchorFail ? anchorFail + ' 处失真' : '全部吻合'}`);
say(`  跨条串号：${crossHits ? crossHits + ' 处' : '未发现'}`);
say(`  ${anchorFail || crossHits ? '⚠ 有失真项：按 SKILL「失真判定与处置」写 ASK，不许顺着一路走下去' : '✓ 未发现失真'}`);
say('\n（本工具为按需检测器：不挂 quick，exit 恒 0；失真由人裁决，不自动阻断）');
process.exit(0);
