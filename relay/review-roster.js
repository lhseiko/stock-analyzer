'use strict';
// relay/review-roster.js — W1 名册与有效评审提交分层
const fs = require('fs');
const path = require('path');
const rosterMod = require('./agent-roster');

function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }
function splitNames(raw) {
  const s = String(raw || '')
    .replace(/[（(]/g, '(').replace(/[）)]/g, ')')
    .replace(/[，、;；]/g, ',')
    .replace(/\s+/g, ',');
  return Array.from(new Set(s.split(',').map((x) => x.trim()).filter(Boolean)));
}

function parseStatusParticipants(statusText) {
  const s = String(statusText || '');
  const m = /^参与方：(.*)$/m.exec(s);
  if (!m) return { ok: false, error: 'participants_missing', reviewers: [] };
  const line = m[1];
  // 例：提案方=豆包；施工方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=dsh
  const segs = line.split(/[；;]/).map((x) => x.trim()).filter(Boolean);
  let reviewers = [];
  for (const seg of segs) {
    const r = /评审方\s*[=:：]\s*(.+)$/.exec(seg);
    if (r) { reviewers = splitNames(r[1]); break; }
  }
  if (!reviewers.length) {
    // 兼容“评审方(dsh,Trae)”或“评审方：WorkBuddy、Trae”写法
    const r2 = /评审方\s*(?:[=:：]|\(（)\s*([^；;]+?)[)）]?\s*(?:[；;]|$)/.exec(line);
    if (r2) reviewers = splitNames(r2[1]);
  }
  if (!reviewers.length) return { ok: false, error: 'participants_reviewers_missing', reviewers: [] };
  return { ok: true, reviewers };
}

function parseCosignNames(txt07) {
  const lines = String(txt07 || '').split(/\r?\n/);
  let sec = -1;
  for (let i = 0; i < lines.length; i++) if (/^##\s*(?:[一二三四五六七八九十]+、)?\s*会签/.test(lines[i])) { sec = i; break; }
  if (sec === -1) return { ok: false, error: 'cosign_section_missing', names: [] };
  const names = [];
  for (let i = sec + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) {
    const m = /^- ([^：]+)：(.*)$/.exec(lines[i]);
    if (m && String(m[1]).trim()) names.push(m[1].trim());
  }
  if (!names.length) return { ok: false, error: 'cosign_roster_missing', names: [] };
  return { ok: true, names: Array.from(new Set(names)) };
}

// 待会签应签全集 = STATUS 参与方评审方 ∪ 07 会签节应签名单（去重）；等谁不参与缩小全集
function resolveCosignRoster({ statusText, txt07, roster } = {}) {
  const p = parseStatusParticipants(statusText);
  const c = parseCosignNames(txt07);
  const errors = [];
  if (!p.ok) errors.push(p.error);
  if (!c.ok) errors.push(c.error);
  if (errors.length) return { ok: false, error: errors.join(','), errors, required: [], participantReviewers: p.reviewers || [], cosignNames: c.names || [] };
  const union = Array.from(new Set(p.reviewers.concat(c.names)));
  const overlap = p.reviewers.filter((n) => c.names.includes(n));
  if (!overlap.length) {
    return { ok: false, error: 'roster_conflict', errors: ['roster_conflict'], required: [], participantReviewers: p.reviewers, cosignNames: c.names };
  }
  if (roster && Array.isArray(roster.agents) && roster.agents.length) {
    const known = new Set(roster.agents.map((a) => a.name));
    const unknown = union.filter((n) => !known.has(n));
    if (unknown.length) {
      return { ok: false, error: 'roster_unknown_member:' + unknown.join(','), errors: ['roster_unknown_member'], unknown, required: union, participantReviewers: p.reviewers, cosignNames: c.names };
    }
  }
  return { ok: true, required: union, participantReviewers: p.reviewers, cosignNames: c.names };
}

// 有效评审提交：裸状态行或列表项状态行均兼容并记 legacy；必须含原话核对节且正文非空。
// 第131条 W5：评审对象版本绑定——03 的最新评审段须含「评审对象：02 vN / sha256=…」，
// 只认与当前 02-提案.md 版本+hash 匹配且最新段状态为有效者；旧轮保留在 append-only 历史中但不计入到齐。
// 兼容边界（第131条 W5 返工 r2）：仅当任务没有 02-提案.md（旧任务）时按 legacyVerdict 判定并标 legacy:true。
// 只要存在 02-提案.md，03 最新段缺「评审对象：02 vN / sha256=…」一律 review_target_missing、valid:false，
// 不再走 legacy 放行，必须按当前 02 补写新轮后方可计入到齐。
const crypto = require('crypto');
function sha256Hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function parse02Target(itemDir) {
  const f = path.join(itemDir, '02-提案.md');
  if (!exists(f)) return null;
  let buf; let t;
  try { buf = fs.readFileSync(f); t = buf.toString('utf8'); } catch (_) { return null; }
  let v = null;
  const m = /^\s*(?:[-*+]\s+)?版本[：:]\s*v?(\d+)/m.exec(t) || /^#.*?\bv(\d+)\b/m.exec(t);
  if (m) v = Number(m[1]);
  return { file: f, version: v, hash: sha256Hex(buf) };
}
// 第139条 S2：切轮次只认三类二级轮次头（`## 第 N 轮评审…` / `## 第 N 轮追加…` / `## 第 N 轮（…）`），
// 正文/原话核对标题里出现「第 N 轮」不再误切；只认阿拉伯数字 N，不认「第 N 次」；`##` 后须有空白。
const RE_ROUND_HEAD = /^##\s+第\s*\d+\s*轮\s*(?:(?:评审|追加)(?=\s|$|[（(：:·—\-])|[（(])/;
function splitReviewRounds(s) {
  const lines = String(s || '').split(/\r?\n/);
  const blocks = []; let cur = { heading: '(head)', lines: [] };
  for (const ln of lines) {
    if (RE_ROUND_HEAD.test(ln)) { blocks.push(cur); cur = { heading: ln.trim(), lines: [] }; }
    else cur.lines.push(ln);
  }
  blocks.push(cur);
  return blocks.filter((b) => b.heading !== '(head)' || b.lines.join('').trim().length > 0);
}
const RE_REVIEW_TARGET = /评审对象[：:]\s*02\b[^\n]*?v(\d+)[^\n]*?sha256\s*[=:]\s*`?([0-9a-fA-F]{8,64})`?/;

function inspectReviewFile(itemDir, name) {
  const file = path.join(itemDir, '03-评审-' + name + '.md');
  if (!exists(file)) return { ok: false, valid: false, legacy: false, exists: false, error: 'review_file_missing', errors: ['review_file_missing'], file };
  let s = '';
  try { s = fs.readFileSync(file, 'utf8'); } catch (e) {
    const em = 'read_failed:' + e.message;
    return { ok: false, valid: false, exists: true, error: em, errors: [em], file };
  }
  const target = parse02Target(itemDir);
  const blocks = splitReviewRounds(s);
  const latest = blocks.length ? blocks[blocks.length - 1] : { heading: '(head)', lines: s.split(/\r?\n/) };
  const lt = latest.lines.join('\n');
  const bare = /^状态：有效\s*$/m.test(lt);
  const listed = /^-\s*状态：有效\s*$/m.test(lt);
  const statusValid = bare || listed;
  const hasOriginal = /^##+\s*原话核对/m.test(lt);
  const bodyNonEmpty = s.replace(/<!--[\s\S]*?-->/g, '').trim().length > 0 && lt.trim().length > 0;
  // 第139条 S2：errors 一次报全，固定顺序 status → original → body（有 02 时 target 排最前）；
  // error 仍等于 errors[0] || null，保持旧调用方与既有断言兼容。
  const missingTail = [];
  if (!statusValid) missingTail.push('status_not_valid');
  if (!hasOriginal) missingTail.push('original_check_missing');
  if (!bodyNonEmpty) missingTail.push('body_empty');
  const base = { exists: true, statusValid, hasOriginal, bodyNonEmpty, file, round_heading: latest.heading, target: target ? { version: target.version, hash: target.hash } : null };
  const legacyVerdict = () => {
    const errors = missingTail.slice();
    const valid = errors.length === 0;
    return Object.assign({ ok: valid, valid, legacy: true, statusValid, hasOriginal, bodyNonEmpty, error: errors[0] || null, errors }, base);
  };
  if (!target) return Object.assign(legacyVerdict(), { legacy_hint: '无02-提案.md：按旧任务格式兼容判定（不适用于新任务）' });
  const mk = RE_REVIEW_TARGET.exec(lt);
  const wantV = target.version; const wantH = String(target.hash || '').toLowerCase();
  const current02 = { version: wantV, hash: wantH };
  const wantLine = '本轮应写：评审对象：02 v' + wantV + ' / sha256=' + wantH + '。';
  let targetErr = null; let gotV = null; let gotH = null;
  if (!mk) targetErr = 'review_target_missing';
  else {
    gotV = Number(mk[1]); gotH = String(mk[2]).toLowerCase();
    const verOk = wantV != null && gotV === wantV;
    const hashOk = wantH.startsWith(gotH);
    if (!verOk || !hashOk) targetErr = 'review_target_mismatch';
  }
  if (!mk) {
    const errors = ['review_target_missing'].concat(missingTail);
    return Object.assign({ ok: false, valid: false, legacy: false, statusValid, hasOriginal, bodyNonEmpty, error: errors[0], errors, current02, hint: '存在02-提案.md，但最新评审段缺「评审对象：02 vN / sha256=…」；新任务不再走 legacy 放行，须按当前 02 重评后方可计入到齐。' + wantLine }, base);
  }
  if (targetErr === 'review_target_mismatch') {
    const errors = ['review_target_mismatch'].concat(missingTail);
    return Object.assign({ ok: false, valid: false, legacy: false, statusValid, hasOriginal, bodyNonEmpty, error: errors[0], errors, review_target: { version: gotV, hash: gotH }, current02, hint: '评审对象与当前 02 不匹配（写的 v' + gotV + ' / sha256=' + gotH + '；当前 02 是 v' + wantV + ' / sha256=' + wantH + '），须按当前 02 重评。' + wantLine }, base);
  }
  const errors = missingTail.slice();
  const valid = errors.length === 0;
  const out = { ok: valid, valid, legacy: listed && !bare, statusValid, hasOriginal, bodyNonEmpty, error: errors[0] || null, errors, review_target: { version: gotV, hash: gotH, matched: true }, current02 };
  if (!valid) out.hint = '最新轮段缺项：' + errors.join('、') + '；' + wantLine;
  return Object.assign(out, base);
}

function validReviewFile(itemDir, name) { return inspectReviewFile(itemDir, name).valid; }
function listReviewers(itemDir) {
  if (!exists(itemDir)) return [];
  const out = [];
  for (const f of fs.readdirSync(itemDir)) {
    const m = /^03-评审-(.+)\.md$/.exec(f);
    if (m && validReviewFile(itemDir, m[1])) out.push(m[1]);
  }
  return out;
}
function listReviewFiles(itemDir) {
  if (!exists(itemDir)) return [];
  const out = [];
  for (const f of fs.readdirSync(itemDir)) {
    const m = /^03-评审-(.+)\.md$/.exec(f);
    if (m) out.push(inspectReviewFile(itemDir, m[1]));
  }
  return out;
}

// 兼容旧任务：STATUS 参与方尚未写评审方时，若已有有效评审文件，可按有效评审文件回退（仅入口/交接使用；resolveCosignRoster 本身仍 fail-closed）
function resolveCosignRosterForTask({ statusText, txt07, roster, itemDir } = {}) {
  const strict = resolveCosignRoster({ statusText, txt07, roster });
  if (strict.ok) return strict;
  if (/participants_reviewers_missing/.test(strict.error) && itemDir) {
    const legacy = listReviewers(itemDir);
    const c = parseCosignNames(txt07);
    if (legacy.length && c.ok) {
      return { ok: true, required: legacy, participantReviewers: legacy, cosignNames: c.names, legacy_fallback: 'valid_review_files', original_error: strict.error };
    }
  }
  return strict;
}

function resolveReviewRoster({ statusText, itemDir, roster } = {}) {
  const p = parseStatusParticipants(statusText);
  if (p.ok) return { ok: true, reviewers: p.reviewers, source: 'status' };
  const files = listReviewers(itemDir);
  if (files.length) return { ok: true, reviewers: files, source: 'files' };
  return { ok: false, error: p.error || 'reviewers_missing', reviewers: [] };
}

module.exports = {
  splitNames, parseStatusParticipants, parseCosignNames, resolveCosignRoster, resolveCosignRosterForTask,
  inspectReviewFile, validReviewFile, listReviewers, listReviewFiles, resolveReviewRoster,
  parse02Target, splitReviewRounds, defaultRoster: rosterMod.defaultRoster
};
