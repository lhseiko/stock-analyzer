'use strict';
// relay/regenerate-08.js — W8 P1 外审包重生：校验 07 版本/hash、会签 3/3 与时间戳，失败写 failures/ASK/STATUS
const fs = require('fs');
const path = require('path');
const audit = require('./audit');
const sc = require('./scanner');
const wr = require('./writer');
const rr = require('./review-roster');
const ar = require('./agent-roster');
const handoff = require('./cosign-handoff');

const MAX_TOTAL_HAN = 4000;
const MAX_0_4_HAN = 1500;
// 第131条 W3：02 基线判定（08 只基于 02；旧任务「本包基于 07 / vN」仅兼容历史）
function is02Baseline(text) { return /本包基于\s*02\b/.test(String(text || '')); }
function isLegacy07Baseline(text) { const t = String(text || ''); return !is02Baseline(t) && /本包基于\s*(?:07\s*)?v\d+/.test(t); }
function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }
function hanCount(text) { return (String(text || '').match(/[\u4e00-\u9fff]/g) || []).length; }
function stripBlocksForCount(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/^\|.*\|$/gm, '')
    .replace(/^\s*\d+\..*$/gm, '');
}
function fail(itemDir, outboxDir, err, detail) {
  try {
    const L = require('../lib/runtimeBugLedger');
    const root = L.rootFromOutboxDir(outboxDir);
    if (L.hookEnabled(root)) L.recordFailureHook({ stage: 'regenerate_08', error: err, error_class: detail ? JSON.stringify(detail).slice(0, 300) : '' }, { source: 'scheduler', component: 'regenerate-08', title: '外审包重生:' + err });
  } catch (_) {}
  try { audit.appendJsonl(path.join(outboxDir, 'failures.jsonl'), Object.assign({ ts: audit.nowIso(), stage: 'regenerate_08', error: err }, detail || {})); } catch (_) {}
  handoff.appendAsk(itemDir, '外审包重生失败：' + err + (detail ? ' ' + JSON.stringify(detail) : ''));
  return { ok: false, error: err, detail: detail || null };
}
function parse07Version(txt) {
  const m = /^版本：\s*v(\d+)/m.exec(txt);
  if (m) return Number(m[1]);
  const m2 = /^#.*?\bv(\d+)\b/m.exec(txt);
  return m2 ? Number(m2[1]) : null;
}
function parseSignatures(txt) {
  const lines = String(txt || '').split(/\r?\n/);
  let sec = -1;
  for (let i = 0; i < lines.length; i++) if (/^##\s*(?:[一二三四五六七八九十]+、)?\s*会签/.test(lines[i])) { sec = i; break; }
  const out = {};
  if (sec === -1) return out;
  for (let i = sec + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) {
    const m = /^- ([^：]+)：(认可 \/ (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) \/ .+)$/.exec(lines[i]);
    if (m) out[m[1].trim()] = { time: m[3], text: m[2] };
  }
  return out;
}

function build08Text({ itemNo, v, hash, generatedAt, names, signatures, signedCount }) {
  const sigLines = names.map((n) => '- ' + n + '：认可 / ' + (signatures[n] ? signatures[n].time : '待签')).join('\n');
  return [
    '# 08-外审包 · 第 ' + itemNo + ' 条',
    '',
    '本包基于 v' + v + '，冻结 07 sha256=`' + hash + '`',
    '生成时间：' + generatedAt,
    '07 版本：v' + v,
    '07 hash：' + hash,
    '会签：' + signedCount + '/' + names.length,
    sigLines,
    '',
    '## 0. 速览',
    '本包供技能覆盖范围外第三方 AI 审核第 ' + itemNo + ' 条最终方案；冻结版本与 hash 见上。',
    '待外审问题：方案是否覆盖用户原话三轮要求，是否存在阻断缺口。',
    '通过条件：无未闭合阻断项，或阻断项均给出可验证验收口径。',
    '轮次上限：默认 2 轮。',
    '',
    '## 1. 项目介绍',
    'stock-analyzer 的 ai-consensus 协作调度器（Node.js），改动限定 relay/、scripts/ 与 dialogue/agents.json。',
    '术语：07=最终方案；08=外审包；12=外审回复；13=任务卡；会签=三方认可；拍板=用户确认；WAKE=交接行；STATUS=任务状态。',
    '',
    '## 2. 外审对象位置与作用',
    '对象为 dialogue/' + itemNo + '-*/07-最终方案.md 的推荐方案与总验收门；调度器、评审与用户按此执行。',
    '坏了的表现为派发错误、标签错写、会签漏派、拒收后锁不释放与会签停摆。',
    '',
    '## 3. 改什么',
    '按 07 v' + v + ' 的 W1–W8 落地：名册、会签契约与身份门、状态投影、可观测与幂等、异步链路、动态成员、会签交接闭环、拒收恢复与 08 重生。',
    '施工方按 W1→W8 顺序实现并配回归测试，不改业务代码。',
    '',
    '## 4. 改后理想状态',
    '命令式：新增/既有测试全绿；脱敏回放产出 cosign_rejected→lock_reclaimed→retry_scheduled；待会签扫描能补齐会签 WAKE。',
    '清单式：会签 3/3、锁回收精确匹配、前缀正反测试、08 重生校验字段。',
    '',
    '## 5. 一致项与分歧项',
    '一致项：00-原话.md、02-提案.md、03-评审-*.md、07-最终方案.md。',
    '分歧项：无未闭合阻断；非阻断建议列入施工验收证据。',
    '',
    '## 6. 证据',
    '见 dialogue/' + itemNo + '-*/03-评审-*.md、12-外审回复.md、outbox/audit.jsonl。',
    '',
    '## 7. 成本',
    '业务 AI 调用次数 = 0；未执行项见验收证据清单。',
    '',
    '## 8. 风险与回滚',
    '风险：会签并发、锁回收误释、重试风暴；回滚：不提交、按 git diff 与备份恢复。',
    '',
    '## 9. 版本、时间戳与上一轮处理表',
    '生成时间：' + generatedAt + '；07 v' + v + '；hash=' + hash + '；会签 ' + signedCount + '/' + names.length + '。',
    sigLines,
    '上一轮意见处理见 12-外审回复.md；时间戳均不晚于生成时间。'
  ].join('\n') + '\n';
}

function regenerate08(opts) {
  const o = opts || {};
  const projectRoot = path.resolve(o.projectRoot || path.join(__dirname, '..'));
  const itemArg = o.item;
  let task;
  try {
    task = require('./entry').resolveTaskDir(projectRoot, itemArg);
  } catch (e) {
    // 避免循环依赖：直接按目录名查找
    const dialogueDir = path.join(projectRoot, 'dialogue');
    const num = String(itemArg).replace(/\D/g, '');
    const dir = fs.existsSync(dialogueDir) ? fs.readdirSync(dialogueDir).find((d) => new RegExp('^0*' + num + '(?:-|$)').test(d)) : null;
    if (!dir) return { ok: false, error: 'item_not_found:' + itemArg };
    task = { itemDir: path.join(dialogueDir, dir), dialogueDir, dirName: dir, itemNo: String(parseInt(num, 10)), itemLabel: '第 ' + parseInt(num, 10) + ' 条' };
  }
  const itemDir = task.itemDir;
  const outboxDir = path.join(itemDir, 'outbox');
  // 第131条 W3：08 只基于 02；本函数 07 基线路径仅保留给历史/旧任务（含 本包基于 07 的既有 08）
  const outPath = o.outFile ? path.resolve(o.outFile) : path.join(itemDir, '08-外审包.md');
  const existing08 = exists(outPath) ? (() => { try { return fs.readFileSync(outPath, 'utf8'); } catch (_) { return ''; } })() : '';
  if (is02Baseline(existing08)) return fail(itemDir, outboxDir, '08_is_02_baseline', { file: outPath, note: '现有 08 为 02 基线，禁止用 07 基线重生成覆盖' });
  const has02 = exists(path.join(itemDir, '02-提案.md'));
  if (has02 && !isLegacy07Baseline(existing08) && !o.legacy07) {
    return fail(itemDir, outboxDir, '08_07_baseline_legacy_only', { file: outPath, note: '新任务 08 只基于 02（外审时由外审联络方产出）；07 基线仅限旧任务既有 本包基于 07 的 08 或显式 legacy07' });
  }
  const f07 = path.join(itemDir, '07-最终方案.md');
  if (!exists(f07)) return fail(itemDir, outboxDir, '07_missing');
  const txt07 = fs.readFileSync(f07, 'utf8');
  const v = parse07Version(txt07);
  if (!v) return fail(itemDir, outboxDir, '07_version_missing');
  const hash = audit.sha256(txt07);
  const expectedHash = o.expectHash || null;
  if (expectedHash && expectedHash !== hash) return fail(itemDir, outboxDir, '07_hash_mismatch', { expected: expectedHash, actual: hash });
  const roster = ar.loadRoster(projectRoot, { noSnapshot: true });
  const resolved = rr.resolveCosignRosterForTask({ statusText: fs.readFileSync(path.join(itemDir, 'STATUS.md'), 'utf8'), txt07, roster, itemDir });
  if (!resolved.ok) return fail(itemDir, outboxDir, resolved.error, { detail: resolved.errors });
  const names = resolved.required;
  const ev = wr.evaluateCosigns(txt07, names);
  if (!ev.allSigned) return fail(itemDir, outboxDir, 'cosign_incomplete', { unsigned: ev.unsigned, want_change: ev.wantChange, required: names });
  const signatures = parseSignatures(txt07);
  const genAt = o.generatedAt ? new Date(o.generatedAt) : new Date();
  if (Number.isNaN(genAt.getTime())) return fail(itemDir, outboxDir, 'generated_at_invalid');
  for (const n of names) {
    const sig = signatures[n];
    if (!sig) return fail(itemDir, outboxDir, 'cosign_time_missing:' + n);
    const st = Date.parse(sig.time.replace(' ', 'T'));
    if (Number.isNaN(st)) return fail(itemDir, outboxDir, 'cosign_time_invalid:' + n, { value: sig.time });
    if (st > genAt.getTime()) return fail(itemDir, outboxDir, 'cosign_time_after_generated_at', { agent: n, cosign_time: sig.time, generated_at: audit.nowIso(genAt) });
  }
  const text = build08Text({ itemNo: task.itemNo, v, hash, generatedAt: audit.nowIso(genAt), names, signatures, signedCount: names.length });
  const totalHan = hanCount(stripBlocksForCount(text));
  const seg04 = text.split(/^## 5\./m)[0] || '';
  const seg04Han = hanCount(stripBlocksForCount(seg04));
  if (totalHan > MAX_TOTAL_HAN || seg04Han > MAX_0_4_HAN) return fail(itemDir, outboxDir, '08_word_limit_exceeded', { total_han: totalHan, seg04_han: seg04Han });
  const out = o.outFile ? path.resolve(o.outFile) : path.join(itemDir, '08-外审包.md');
  if (!o.dryRun) {
    audit.writeAtomic(out, text);
    try { const a = audit.createAudit(outboxDir); a.log('08_regenerated', { item: task.itemNo, version: 'v' + v, hash, signed: names.length + '/' + names.length, generated_at: audit.nowIso(genAt), total_han: totalHan, seg04_han: seg04Han }); } catch (_) {}
  }
  return { ok: true, file: out, version: 'v' + v, hash, signed: names.length + '/' + names.length, names, signatures, generatedAt: audit.nowIso(genAt), total_han: totalHan, seg04_han: seg04Han, text };
}

module.exports = { regenerate08, build08Text, parse07Version, parseSignatures, hanCount, is02Baseline, isLegacy07Baseline, MAX_TOTAL_HAN, MAX_0_4_HAN };