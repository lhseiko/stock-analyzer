#!/usr/bin/env node
/**
 * check_acceptance_verbatim.js — 验收原话逐轮逐句硬闸（第123条，第130条 S3 按块匹配加固）
 *
 * 唯一验收报告：14-验收-<agent>.md（历史 04-验收-* 仅兼容回放）。
 * 校验口径：00-原话.md 的每一轮 × 每一条要求句；严格子句模式对含逗号子句拆句，
 * 每条要求句必须在同一表格行/列表项/段落块内同时出现「判定 + 非空证据」；
 * 禁止跨要求借用判定/证据；无证据的「已覆盖」同样拒绝。
 * --legacy-compat 仅用于 127/128 历史报告（按整句旧口径），其他条号不生效。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const JUDGE_RE = /(已覆盖|未覆盖|理解有偏差)/;
const JUDGE_RE_G = /(已覆盖|未覆盖|理解有偏差)/g;
const EVIDENCE_KEY_RE = /(证据|依据|路径|行号|输出|命令|diff|锚点|测试|单测|夹具|文件|代码|结果|日志|sha256|[A-Za-z0-9_\-]+\.(?:js|json|md|txt|log|jsonl|ps1|py))/i;

function normalize(s) {
  return String(s || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[“”"'「」『』`]/g, '');
}

function stripTrailingPunct(s) {
  return String(s || '').replace(/[。！？!?；;，,、\s]+$/g, '').trim();
}

function parseOriginalRounds(text) {
  const src = String(text || '');
  const blocks = src.split(/^#{1,6}\s*第\s*(\d+)\s*轮[^\n]*\n/m);
  const rounds = [];
  for (let i = 1; i < blocks.length; i += 2) {
    const n = Number(blocks[i]);
    const body = blocks[i + 1] || '';
    const code = body.match(/(`{2,})text\s*\r?\n([\s\S]*?)\r?\n\1/);
    const raw = code ? code[2] : '';
    const am = /锚点：([^\n]+)/.exec(body);
    rounds.push({ n, text: raw.trim(), anchor: am ? am[1].trim() : '' });
  }
  return rounds;
}

function verifyRoundAnchor(r) {
  const a = String(r.anchor || '');
  const m = /首10字=(.*?)\s*\/\s*末10字=(.*?)\s*\/\s*总字数=(\d+)/.exec(a);
  if (!m) return { ok: false, error: '锚点缺失或格式不符（需 首10字=/末10字=/总字数=）' };
  const text = String(r.text || '');
  const first = text.slice(0, 10);
  const last = text.slice(-10);
  if (first !== m[1]) return { ok: false, error: `首10字不符：实际「${first}」声明「${m[1]}」` };
  if (last !== m[2]) return { ok: false, error: `末10字不符：实际「${last}」声明「${m[2]}」` };
  if (text.length !== Number(m[3])) return { ok: false, error: `总字数不符：实际 ${text.length} 声明 ${m[3]}` };
  return { ok: true };
}

function splitTopLevelCommas(s) {
  const out = []; let buf = ''; let depth = 0;
  const open = '（(【[「『“'; const close = '）)】]」』”';
  for (const ch of String(s || '')) {
    if (open.includes(ch)) depth++;
    else if (close.includes(ch) && depth > 0) depth--;
    if ((ch === '，' || ch === ',') && depth === 0) { out.push(buf); buf = ''; continue; }
    buf += ch;
  }
  out.push(buf);
  return out;
}

function splitRequirementSentences(roundText, opts) {
  const o = opts || {};
  const text = String(roundText || '').replace(/\r/g, '');
  if (!text.trim()) return [];
  const strictClauses = !!o.strictClauses;
  const out = [];
  const pushPiece = (p) => {
    const s = stripTrailingPunct(p.replace(/^\s*(?:[-*]|\d+[.、)])\s*/, ''));
    if (normalize(s).length >= 2) out.push(s);
  };
  const pieces = text.split(/[。！？!?；;\n]+/);
  for (const p of pieces) {
    const clauses = strictClauses ? splitTopLevelCommas(p) : [p];
    for (const c of clauses) pushPiece(c);
  }
  return out;
}

function findCaseDir(no, root) {
  const dialogue = path.join(root, 'dialogue');
  const pref = String(no).padStart(2, '0') + '-';
  if (!fs.existsSync(dialogue)) return null;
  const hit = fs.readdirSync(dialogue).filter((n) =>
    n.startsWith(pref) && fs.statSync(path.join(dialogue, n)).isDirectory()
  );
  return hit.length ? path.join(dialogue, hit[0]) : null;
}

function findAcceptanceFile(caseDir, agent, explicit) {
  if (explicit) return fs.existsSync(explicit) ? explicit : null;
  const files = fs.readdirSync(caseDir).filter((f) => /^14-验收-.+\.md$/.test(f));
  if (agent) {
    const named = files.find((f) => f.includes(`14-验收-${agent}.md`));
    if (named) return path.join(caseDir, named);
  }
  const legacy = fs.readdirSync(caseDir).filter((f) => /^04-验收-.+\.md$/.test(f));
  const all = files.length ? files : legacy;
  return all.length ? path.join(caseDir, all[0]) : null;
}

function checkWaiver(caseDir, statusText, decisionText) {
  const status = String(statusText || '');
  const decision = String(decisionText || '');
  const m = status.match(/用户直接归档豁免[，,]\s*证据\s*=\s*11-拍板\.md#([^\s|｜]+)/);
  if (!m) return { ok: false, error: '无 14 报告且无合法用户直接归档豁免：STATUS 缺「用户直接归档豁免，证据=11-拍板.md#<锚点>」' };
  const anchor = m[1];
  const dFile = path.join(caseDir, '11-拍板.md');
  if (!fs.existsSync(dFile)) return { ok: false, error: '豁免失败：11-拍板.md 不存在' };
  const dText = decisionText !== undefined && decisionText !== null ? decision : fs.readFileSync(dFile, 'utf8');
  if (!/用户直接归档|用户原话/.test(dText) || !dText.includes('原话')) {
    return { ok: false, error: '豁免失败：11-拍板.md 缺用户原话' };
  }
  if (!/锚点/.test(dText) || !dText.includes(anchor)) {
    return { ok: false, error: `豁免失败：11-拍板.md 缺与 STATUS 一致的锚点 ${anchor}` };
  }
  if (!/(时间|20\d{2}-\d{2}-\d{2})/.test(dText)) {
    return { ok: false, error: '豁免失败：11-拍板.md 缺时间' };
  }
  if (!/未覆盖|差异|跳过|豁免/.test(dText)) {
    return { ok: false, error: '豁免失败：11-拍板.md 未写明未覆盖差异' };
  }
  return { ok: true, anchor };
}

// ---------- 第130条 S3：块解析 ----------
function isTableLine(line) { return /^\s*\|/.test(line); }
function isListItemStart(line) { return /^\s*(?:[-*+]|\d+[.、)])\s+/.test(line); }
function isHeading(line) { return /^\s*#{1,6}\s+/.test(line); }

function parseBlocks(reportText) {
  const lines = String(reportText || '').replace(/\r/g, '').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (isTableLine(line)) {
      blocks.push({ kind: 'table', lineNo: i + 1, text: line });
      i++; continue;
    }
    if (isHeading(line)) {
      blocks.push({ kind: 'heading', lineNo: i + 1, text: line });
      i++; continue;
    }
    if (isListItemStart(line)) {
      const start = i;
      const buf = [line];
      i++;
      while (i < lines.length && lines[i].trim() && !isListItemStart(lines[i]) && !isTableLine(lines[i]) && !isHeading(lines[i])) {
        buf.push(lines[i]); i++;
      }
      blocks.push({ kind: 'list', lineNo: start + 1, text: buf.join('\n') });
      continue;
    }
    const start = i;
    const buf = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !isTableLine(lines[i]) && !isHeading(lines[i]) && !isListItemStart(lines[i])) {
      buf.push(lines[i]); i++;
    }
    blocks.push({ kind: 'paragraph', lineNo: start + 1, text: buf.join('\n') });
  }
  return blocks;
}

function hasNonEmptyEvidence(tailAfterJudge) {
  let tail = String(tailAfterJudge || '').trim();
  tail = tail.replace(/^[：:，,、；;\s*|]+/, '').replace(/[|｜\s]+$/, '');
  if (!tail) return false;
  // 只写「证据：」「依据：」后面为空、只剩标点/表格分隔，不算证据
  const meaningful = tail.replace(/[。；;，,、：:\s|｜*\-]/g, '');
  if (meaningful.length < 3) return false;
  if (/^(?:证据|依据)[：:]?(?:无|空|略)?$/.test(tail)) return false;
  const short = tail.replace(/^[：:，,、；;\s|]+/, '').replace(/[|｜\s]+$/, '');
  if (EVIDENCE_KEY_RE.test(short) && meaningful.length >= 3) return true;
  // 允许直接给可核查内容（路径/命令/行号），但要求至少 4 个有效字符
  return meaningful.length >= 4 && /(证据|依据|[\/\\._:：|]|\d)/.test(short);
}

function evaluateText(reportText, rounds, opts) {
  const o = opts || {};
  const strictClauses = o.strictClauses !== false;
  const errors = [];
  const missingRounds = [];
  const missingSentences = [];
  const badJudgments = [];
  const badEvidence = [];
  const blocks = parseBlocks(reportText);
  const blockNorms = blocks.map((b) => normalize(b.text));

  // 先收集所有轮次的要求项，供跨要求借用检测
  const items = [];
  for (const r of rounds) {
    for (const s of splitRequirementSentences(r.text, { strictClauses })) {
      const ns = normalize(stripTrailingPunct(s));
      if (ns) items.push({ round: r.n, sentence: s, norm: ns });
    }
  }

  for (const r of rounds) {
    if (!new RegExp(`第\\s*${r.n}\\s*轮`).test(reportText)) {
      missingRounds.push(r.n);
      errors.push(`缺第 ${r.n} 轮`);
    }
    for (const item of items.filter((x) => x.round === r.n)) {
      const { sentence: s, norm: ns } = item;
      const occ = [];
      for (let bi = 0; bi < blockNorms.length; bi++) {
        if (blockNorms[bi].includes(ns)) occ.push(bi);
      }
      if (!occ.length) {
        missingSentences.push({ round: r.n, sentence: s, occurrences: [] });
        errors.push(`缺第 ${r.n} 轮要求句：${s}`);
        continue;
      }
      let valid = false;
      let sawJudgmentNoEvidence = false;
      for (const bi of occ) {
        const b = blocks[bi];
        const bn = blockNorms[bi];
        const pos = bn.indexOf(ns);
        const tail = bn.slice(pos + ns.length);
        // 跨要求借用：同块包含多条要求且判定数不足，整块不作为任何一条的放行依据
        const contained = items.filter((it) => bn.includes(it.norm)).length;
        const judges = (bn.match(JUDGE_RE_G) || []).length;
        if (contained > 1 && judges < contained) continue;
        const jm = tail.match(JUDGE_RE);
        if (!jm) continue;
        const afterJudge = tail.slice(jm.index + jm[0].length);
        if (!hasNonEmptyEvidence(afterJudge)) {
          sawJudgmentNoEvidence = true;
          continue;
        }
        valid = true;
        break;
      }
      if (valid) continue;
      const occLines = occ.map((bi) => blocks[bi].lineNo);
      const previews = occ.map((bi) => `L${blocks[bi].lineNo}: ${String(blocks[bi].text).split('\n')[0].slice(0, 80)}`);
      if (sawJudgmentNoEvidence) {
        badEvidence.push({ round: r.n, sentence: s, occurrences: occLines });
        errors.push(`第 ${r.n} 轮要求句判定无同块非空证据：${s}；出现行号：${occLines.join(',')}；预览：${previews.join(' || ')}`);
      } else {
        badJudgments.push({ round: r.n, sentence: s, occurrences: occLines });
        errors.push(`第 ${r.n} 轮要求句缺同块判定（已覆盖/未覆盖/理解有偏差）：${s}；出现行号：${occLines.join(',')}；预览：${previews.join(' || ')}`);
      }
    }
  }
  return { errors, missingRounds, missingSentences, badJudgments, badEvidence };
}

// 127/128 历史报告旧口径（仅 --legacy-compat 使用）
function evaluateLegacyText(reportText, rounds) {
  const errors = [];
  const missingRounds = [];
  const missingSentences = [];
  const badJudgments = [];
  const badEvidence = [];
  const reportNorm = normalize(reportText);
  const lines = String(reportText || '').replace(/\r/g, '').split('\n');
  for (const r of rounds) {
    if (!new RegExp(`第\\s*${r.n}\\s*轮`).test(reportText)) {
      missingRounds.push(r.n);
      errors.push(`缺第 ${r.n} 轮`);
    }
    for (const s of splitRequirementSentences(r.text)) {
      const ns = normalize(s);
      if (!ns) continue;
      const pos = reportNorm.indexOf(ns);
      if (pos < 0) {
        missingSentences.push({ round: r.n, sentence: s });
        errors.push(`缺第 ${r.n} 轮要求句：${s}`);
        continue;
      }
      let lineIdx = lines.findIndex((l) => normalize(l).includes(ns));
      let windowText = '';
      if (lineIdx >= 0) {
        windowText = lines.slice(lineIdx, Math.min(lines.length, lineIdx + 3)).join('\n');
        if (!JUDGE_RE.test(lines[lineIdx])) windowText = lines.slice(lineIdx, Math.min(lines.length, lineIdx + 2)).join('\n');
      } else {
        windowText = reportNorm.slice(Math.max(0, pos - 80), pos + ns.length + 260);
      }
      const jm = windowText.match(JUDGE_RE);
      if (!jm) {
        badJudgments.push({ round: r.n, sentence: s });
        errors.push(`第 ${r.n} 轮要求句缺判定（已覆盖/未覆盖/理解有偏差）：${s}`);
        continue;
      }
      if (jm[1] !== '已覆盖') {
        if (!EVIDENCE_KEY_RE.test(windowText)) {
          badEvidence.push({ round: r.n, sentence: s, judgment: jm[1] });
          errors.push(`第 ${r.n} 轮「${jm[1]}」无证据：${s}`);
        }
      }
    }
  }
  return { errors, missingRounds, missingSentences, badJudgments, badEvidence };
}

function latestAcceptanceSection(reportText) {
  const text = String(reportText || '').replace(/\r/g, '');
  const lines = text.split('\n');
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*##\s*第\s*\d+\s*次验收/.test(lines[i])) start = i;
  }
  return start >= 0 ? lines.slice(start).join('\n') : text;
}

function validateStrictHeader(reportText) {
  const errors = [];
  const t = latestAcceptanceSection(reportText);
  const lines = t.split('\n');
  const grab = (label) => {
    const m = new RegExp('^' + label + '[：:]\\s*(.*)$', 'm').exec(t);
    return m ? m[1].trim() : null;
  };
  const role = grab('角色'); const author = grab('作者'); const time = grab('时间');
  if (!role) errors.push('验收报告缺文件头：角色');
  if (!author) errors.push('验收报告缺文件头：作者');
  if (!time) errors.push('验收报告缺文件头：时间');
  const statusLines = lines.filter((l) => /^状态[：:]/.test(l.trim()));
  if (statusLines.length === 0) errors.push('验收报告缺文件头：状态');
  else if (statusLines.length > 1) errors.push(`验收报告状态头重复（${statusLines.length} 处），状态必须唯一`);
  else {
    const val = statusLines[0].replace(/^状态[：:]\s*/, '').trim();
    if (/作废/.test(val) || /硬闸拒绝/.test(val) || /硬闸拒绝/.test(t)) errors.push('验收报告状态为作废/含硬闸拒绝标记，不得作为有效验收');
    else if (!/^有效/.test(val)) errors.push(`验收报告状态无效：${val}`);
  }
  return errors;
}

function validateAcceptance(opts) {
  const o = opts || {};
  const root = path.resolve(o.root || path.join(__dirname, '..'));
  const caseDir = o.caseDir || findCaseDir(o.caseNo, root);
  const caseNo = Number(o.caseNo);
  const legacyCompat = !!o.legacyCompat && (caseNo === 127 || caseNo === 128);
  const result = {
    ok: false, waived: false, errors: [], missingRounds: [], missingSentences: [],
    badJudgments: [], badEvidence: [], caseDir: caseDir || null, reportFile: null, rounds: 0, legacyCompat,
  };
  if (o.legacyCompat && !legacyCompat) {
    result.errors.push('--legacy-compat 仅覆盖 127/128 历史报告');
    return result;
  }
  if (!caseDir) { result.errors.push(`未找到第 ${o.caseNo} 条目录`); return result; }
  const ori = path.join(caseDir, '00-原话.md');
  if (!fs.existsSync(ori)) { result.errors.push('缺 00-原话.md，无法验收'); return result; }
  const rounds = parseOriginalRounds(fs.readFileSync(ori, 'utf8'));
  if (!rounds.length) { result.errors.push('00-原话.md 未解析到任何轮次'); return result; }
  result.rounds = rounds.length;
  if (!legacyCompat) {
    for (const r of rounds) {
      if (!String(r.text || '').trim()) { result.errors.push(`00-原话 第 ${r.n} 轮正文为空`); continue; }
      if (!r.anchor) { result.errors.push(`00-原话 第 ${r.n} 轮缺锚点`); continue; }
      const av = verifyRoundAnchor(r);
      if (!av.ok) result.errors.push(`00-原话 第 ${r.n} 轮锚点不一致：${av.error}`);
    }
    if (result.errors.length) return result;
  }

  let reportFile;
  let rawReportText;
  if (o.reportText !== undefined) {
    reportFile = o.reportLabel || '<stdin>';
    rawReportText = String(o.reportText == null ? '' : o.reportText);
    result.reportFile = reportFile;
  } else {
    reportFile = findAcceptanceFile(caseDir, o.agent, o.reportFile);
    if (!reportFile) {
      const statusPath = path.join(caseDir, 'STATUS.md');
      const statusText = o.statusText !== undefined ? o.statusText : (fs.existsSync(statusPath) ? fs.readFileSync(statusPath, 'utf8') : '');
      const w = checkWaiver(caseDir, statusText, o.decisionText, rounds);
      if (w.ok && o.allowWaiver !== false) {
        result.ok = true; result.waived = true; result.waiverAnchor = w.anchor;
        return result;
      }
      result.errors.push('缺 14-验收-<agent>.md（历史 04-验收 仅兼容回放）' + (w.ok ? '；虽有豁免但当前未允许' : `；${w.error}`));
      return result;
    }
    result.reportFile = reportFile;
    rawReportText = fs.readFileSync(reportFile, 'utf8');
  }
  const reportText = legacyCompat ? rawReportText : latestAcceptanceSection(rawReportText);
  if (!legacyCompat) {
    const herr = validateStrictHeader(reportText);
    if (herr.length) { result.errors.push(...herr); return result; }
  }
  const ev = legacyCompat ? evaluateLegacyText(reportText, rounds) : evaluateText(reportText, rounds, { strictClauses: true });
  Object.assign(result, ev);
  result.ok = result.errors.length === 0;
  return result;
}

function parseArgs(argv) {
  const out = { caseNo: null, root: path.join(__dirname, '..'), file: null, agent: null, allowWaiver: false, json: false, legacyCompat: false, stdin: false, text: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--case') out.caseNo = argv[++i];
    else if (a.startsWith('--case=')) out.caseNo = a.slice(7);
    else if (a === '--root') out.root = argv[++i];
    else if (a.startsWith('--root=')) out.root = a.slice(7);
    else if (a === '--file') out.file = argv[++i];
    else if (a.startsWith('--file=')) out.file = a.slice(7);
    else if (a === '--stdin') out.stdin = true;
    else if (a === '--text') out.text = argv[++i];
    else if (a.startsWith('--text=')) out.text = a.slice(7);
    else if (a === '--agent') out.agent = argv[++i];
    else if (a.startsWith('--agent=')) out.agent = a.slice(8);
    else if (a === '--allow-waiver') out.allowWaiver = true;
    else if (a === '--legacy-compat') out.legacyCompat = true;
    else if (a === '--json') out.json = true;
  }
  return out;
}

function printHuman(res, caseNo) {
  console.log(`# check_acceptance_verbatim · 第 ${caseNo} 条`);
  if (res.waived) { console.log(`✓ 通过（用户直接归档豁免，锚点=${res.waiverAnchor}）`); return; }
  if (res.reportFile) console.log(`验收报告：${res.reportFile}`);
  console.log(`轮次：${res.rounds || 0}${res.legacyCompat ? '（legacy-compat）' : ''}`);
  if (res.ok) { console.log('✓ 逐轮逐要求句校验通过'); return; }
  console.log(`✗ 验收硬闸拒绝（${res.errors.length} 项）：`);
  for (const e of res.errors) console.log('  - ' + e);
  if (res.missingRounds.length) console.log('缺失轮次：' + res.missingRounds.join('、'));
  for (const m of res.missingSentences) console.log(`  缺第 ${m.round} 轮要求句：${m.sentence}`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.caseNo) {
    console.error('用法：node scripts/check_acceptance_verbatim.js --case <条号> [--root <项目根>] [--file <14-验收> | --stdin | --text <文本>] [--allow-waiver] [--legacy-compat] [--json]');
    process.exit(2);
  }
  let opts = {
    caseNo: Number(args.caseNo), root: args.root, reportFile: args.file, agent: args.agent,
    allowWaiver: args.allowWaiver, legacyCompat: args.legacyCompat,
  };
  if (args.stdin || args.text !== null) {
    const text = args.stdin ? fs.readFileSync(0, 'utf8') : String(args.text == null ? '' : args.text);
    if (!String(text || '').trim()) {
      const res = {
        ok: false, waived: false, errors: [args.stdin ? '--stdin 未收到候选报告文本（标准输入为空）' : '--text 候选报告文本为空'],
        missingRounds: [], missingSentences: [], badJudgments: [], badEvidence: [], reportFile: '<stdin>', rounds: 0, legacyCompat: false,
      };
      if (args.json) console.log(JSON.stringify(res, null, 2));
      else printHuman(res, args.caseNo);
      process.exit(1);
    }
    opts = Object.assign(opts, { reportText: text, reportLabel: '<stdin>' });
  }
  const res = validateAcceptance(opts);
  if (args.json) console.log(JSON.stringify(res, null, 2));
  else printHuman(res, args.caseNo);
  process.exit(res.ok ? 0 : 1);
}

if (require.main === module) main();

module.exports = {
  parseOriginalRounds,
  splitRequirementSentences,
  validateAcceptance,
  checkWaiver,
  evaluateText,
  evaluateLegacyText,
  parseBlocks,
  hasNonEmptyEvidence,
  latestAcceptanceSection,
  validateStrictHeader,
  findCaseDir,
  findAcceptanceFile,
};