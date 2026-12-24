'use strict';
// relay/scanner.js — 只读解析 WAKE.md / STATUS.md
const fs = require('fs');
const path = require('path');
const { sha256 } = require('./audit');

const WAKE_STATES = ['待接', '派发中', '待用户', '已接', '失败', '额度暂停', '过期'];
const TERMINAL_STATES = ['已接', '过期', '失败', '额度暂停'];
const REASONS = ['评审', '汇总', '拍板', '拍板信号', '施工', '验收', '返工', '外审意见', '指令', 'ASK', 'ASK回传', '额度暂停'];
const ROLE_WORDS = ['评审方', '汇总方', '施工方', '验收方', '提案方'];
const DISCUSSION_REASON = '讨论';
const DISCUSSION_ROLE = '讨论方';

// 解析目标：具体名字 / 角色词(名字) / 用户；裸角色词判非法
// 关闭态（默认）不识别讨论方角色；仅 allowDiscussion 开启时扩展闭集。
function parseTarget(raw, opts) {
  const o = opts || {};
  const roles = o.allowDiscussion ? ROLE_WORDS.concat([DISCUSSION_ROLE]) : ROLE_WORDS;
  // 容错：全角括号、中文逗号、顿号、空白、行尾括号注释
  const t = String(raw || '').trim()
    .replace(/（/g, '(').replace(/）/g, ')')
    .replace(/，|、/g, ',')
    .replace(/\s*\(\s*/g, '(').replace(/\s*\)\s*$/g, ')')
    .replace(/\s*,\s*/g, ',');
  if (!t) return { ok: false, error: 'empty_target' };
  if (t === '用户') return { ok: true, kind: 'user', name: '用户', raw: t };
  let m = /^([\u4e00-\u9fa5A-Za-z]+)\(([^()]+)\)$/.exec(t);
  if (m) {
    if (!roles.includes(m[1])) return { ok: false, error: 'unknown_role_word' };
    const names = m[2].split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean);
    if (!names.length) return { ok: false, error: 'empty_names' };
    return { ok: true, kind: 'role_list', role: m[1], names, raw: String(raw || '').trim() };
  }
  if (roles.includes(t)) return { ok: false, error: 'bare_role_word', raw: t };
  return { ok: true, kind: 'name', name: t, raw: String(raw || '').trim() };
}

// WAKE 7 列：写入时间 | 目标 | 事由 | 第 NN 条 | 状态 | 依据STATUS | 备注（备注内 \| 转义）
function splitWakeLine(line) {
  const out = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && line[i + 1] === '|') { cur += '\\|'; i++; continue; }
    if (ch === '|') { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function escapeNote(note) {
  return String(note || '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

function parseWake(text, opts) {
  const o = opts || {};
  const reasons = o.allowDiscussion ? REASONS.concat([DISCUSSION_REASON]) : REASONS;
  const lines = String(text || '').split(/\r?\n/);
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim()) continue;
    if (raw.trim().startsWith('#')) continue;
    if (/^\s*\|/.test(raw)) continue; // 表头/表格不属于 WAKE 行
    const cols = splitWakeLine(raw);
    if (cols.length < 6) { rows.push({ lineNo: i + 1, raw, ok: false, error: 'columns_lt_6', cols }); continue; }
    const [time, target, reason, item, state, basis] = cols;
    const note = cols.slice(6).join(' | ');
    const t = parseTarget(target, o);
    const base = { lineNo: i + 1, raw, time, target, reason, item, state, basis, note };
    if (!t.ok) { rows.push({ ...base, ok: false, error: t.error }); continue; }
    if (!reasons.includes(reason)) { rows.push({ ...base, ok: false, error: 'reason_not_in_set' }); continue; }
    let stateNorm = state;
    let claimInfo = null;
    if (/^派发中\s+/.test(state)) { claimInfo = state; stateNorm = '派发中'; }
    if (!WAKE_STATES.includes(stateNorm)) { rows.push({ ...base, ok: false, error: 'bad_state' }); continue; }
    rows.push({ ...base, state: stateNorm, claimInfo, ok: true, parsedTarget: t });
  }
  return rows;
}

function buildWakeLine({ time, target, reason, item, state, basis, note }, opts) {
  const o = opts || {};
  const reasons = o.allowDiscussion ? REASONS.concat([DISCUSSION_REASON]) : REASONS;
  if (!reasons.includes(reason)) throw new Error('reason_not_in_set');
  if (!WAKE_STATES.includes(state)) throw new Error('bad_state');
  const t = parseTarget(target, o);
  if (!t.ok) throw new Error('bad_target:' + t.error);
  if (!/^第 \d+ 条$/.test(item)) throw new Error('bad_item');
  return [time, target, reason, item, state, basis, escapeNote(note)].join(' | ');
}

// 目标包含某名字（含括号内逐个比对）
function targetIncludes(row, name) {
  if (!row.ok) return false;
  const t = row.parsedTarget;
  if (t.kind === 'user') return name === '用户';
  if (t.kind === 'name') return t.name === name;
  if (t.kind === 'role_list') return t.names.includes(name);
  return false;
}

function parseStatus(text) {
  const s = String(text || '');
  const grab = (label) => {
    const m = new RegExp('^' + label + '：(.*)$', 'm').exec(s);
    return m ? m[1].trim() : null;
  };
  return {
    task: grab('任务'),
    phase: grab('阶段'),
    waiting: grab('等谁'),
    participants: grab('参与方'),
    basis: (() => {
      const m = /^更新时间：(.*)$/m.exec(s);
      return m ? m[1].trim() : null;
    })(),
    raw: s,
    hash: sha256(s)
  };
}

function readStatus(file) {
  return parseStatus(fs.readFileSync(file, 'utf8'));
}

function readWake(file) {
  return parseWake(fs.readFileSync(file, 'utf8'));
}

function isTerminal(state) { return TERMINAL_STATES.includes(state); }

// 排序键：item 数字
function itemNo(item) {
  const m = /^第 (\d+) 条$/.exec(String(item || ''));
  return m ? parseInt(m[1], 10) : null;
}

module.exports = {
  WAKE_STATES, TERMINAL_STATES, REASONS, ROLE_WORDS, DISCUSSION_REASON, DISCUSSION_ROLE,
  parseTarget, splitWakeLine, escapeNote, parseWake, buildWakeLine,
  targetIncludes, parseStatus, readStatus, readWake, isTerminal, itemNo
};