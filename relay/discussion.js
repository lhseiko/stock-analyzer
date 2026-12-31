'use strict';
// relay/discussion.js — 第120条 阶段A：讨论票单一权威 outbox/discussion.json、四态、回复/豁免、STATUS/INDEX 投影、INBOX
const fs = require('fs');
const path = require('path');
const audit = require('./audit');
const sc = require('./scanner');

const STATUSES = ['待讨论', '已归档', '已取消', '已超时'];
const TERMINAL = ['已归档', '已取消', '已超时'];
const DEFAULT_TIMEOUT_MS = 24 * 60 * 60 * 1000;

function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }
function nowDate(v) { return v instanceof Date ? v : new Date(v !== undefined ? v : Date.now()); }
function nowIso(v) { return audit.nowIso(nowDate(v)); }
function parseMs(s) { const t = Date.parse(String(s || '').replace(' ', 'T')); return Number.isNaN(t) ? null : t; }
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }
function utf8Compare(a, b) { return Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8')); }
function isTerminal(status) { return TERMINAL.includes(status); }
function validAnchor(a) {
  if (!a) return false;
  if (typeof a === 'string') return a.trim().length > 0 && /10/.test(a) && /(字|锚点|首|末)/.test(a);
  if (typeof a === 'object') {
    const first = a.first10 || a.first || a.head10;
    const last = a.last10 || a.last || a.tail10;
    const count = a.wordCount !== undefined ? a.wordCount : (a.chars !== undefined ? a.chars : (a.count !== undefined ? a.count : a.total));
    return typeof first === 'string' && first.length > 0 && typeof last === 'string' && last.length > 0 && typeof count === 'number' && Number.isFinite(count) && count >= 0;
  }
  return false;
}
function validEvidence(e) {
  if (!e || typeof e !== 'object') return false;
  return typeof e.quote === 'string' && e.quote.trim().length > 0 && validAnchor(e.anchor) && typeof e.time === 'string' && e.time.trim().length > 0;
}
function itemParts(projectRoot, itemDir) {
  const dirName = path.basename(itemDir);
  const m = /^(\d+)-/.exec(dirName);
  const taskNo = m ? String(parseInt(m[1], 10)) : null;
  return { dirName, taskNo, itemLabel: taskNo ? ('第 ' + taskNo + ' 条') : null, dialogueDir: path.join(projectRoot, 'dialogue') };
}
function ticketPath(itemDir) { return path.join(itemDir, 'outbox', 'discussion.json'); }
function repliesDir(itemDir) { return path.join(itemDir, 'outbox', 'replies'); }
function inboxPath(itemDir) { return path.join(itemDir, 'outbox', 'INBOX.md'); }

function readTicket(itemDir) {
  const f = ticketPath(itemDir);
  if (!exists(f)) return null;
  const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (!doc || !STATUSES.includes(doc['状态'])) throw new Error('discussion_status_invalid');
  return doc;
}
function writeTicket(itemDir, ticket) {
  audit.writeAtomic(ticketPath(itemDir), JSON.stringify(ticket, null, 2) + '\n');
  return ticket;
}

function makeWakeId(ticketId, name, idx) {
  const safe = String(name).replace(/[^A-Za-z0-9\u4e00-\u9fa5_-]/g, '_');
  const h = audit.sha256([ticketId, name, String(idx)].join('|')).slice(0, 6);
  return 'disc-' + String(ticketId).replace(/[^A-Za-z0-9_-]/g, '_') + '-' + safe + '-' + h;
}

function expectedProjection(ticket) {
  const status = ticket['状态'];
  const unreplied = Array.isArray(ticket['未回名单']) ? ticket['未回名单'] : [];
  if (status === '待讨论') {
    const names = unreplied.length ? unreplied : (ticket.participants || []);
    return {
      statusPhase: '待讨论',
      statusWaiting: '讨论方(' + names.join(',') + ')',
      indexPhase: '待讨论',
      indexState: 'active',
      previousAction: '讨论票待讨论；未回名单：' + (names.join('、') || '无') + '；已有回复在 outbox/replies/'
    };
  }
  if (status === '已归档') {
    return { statusPhase: '已归档', statusWaiting: '无', indexPhase: '已归档', indexState: 'archived', previousAction: '讨论票已归档；' + (ticket['结束原因'] || '全员到齐') };
  }
  return {
    statusPhase: '已归档',
    statusWaiting: '无',
    indexPhase: status,
    indexState: 'archived',
    previousAction: '讨论票已' + status.slice(1) + '；' + (ticket['结束原因'] || '')
  };
}

function statusText(ticket, proj) {
  const time = ticket['结束时间'] || ticket.updated_at || ticket.created_at || nowIso();
  const participants = (ticket.participants || []).join(',');
  return [
    '任务：' + (ticket.task_no ? ticket.task_no + '-' : '') + (ticket.topic || '讨论票'),
    '阶段：' + proj.statusPhase,
    '等谁：' + proj.statusWaiting,
    '参与方：讨论方=' + participants + '；权威文件=outbox/discussion.json（秘书唯一写者）',
    '上一动作：' + time + ' ' + proj.previousAction,
    '更新时间：' + time,
    ''
  ].join('\n');
}

function indexLine(ticket) {
  const proj = expectedProjection(ticket);
  const no = String(ticket.task_no || '').replace(/^0+/, '') || String(ticket.task_no || '');
  return '| ' + no + ' | ' + (ticket.topic || '讨论票') + ' | ' + proj.indexPhase + ' | ' + (ticket['结束时间'] || ticket.updated_at || ticket.created_at || nowIso()) + ' | 讨论票（participants=' + (ticket.participants || []).join(',') + '；权威=outbox/discussion.json） | ' + proj.indexState + ' |';
}
function indexProjectionFields(line) {
  const cols = String(line || '').split('|').map((s) => s.trim());
  return { phase: cols[3] || null, state: cols[6] || null };
}

function projectIndex(projectRoot, ticket, opts) {
  const o = opts || {};
  const file = path.join(projectRoot, 'dialogue', 'INDEX.md');
  const no = String(ticket.task_no || '').replace(/^0+/, '') || String(ticket.task_no || '');
  const line = indexLine(ticket);
  let text = exists(file) ? fs.readFileSync(file, 'utf8') : '# 任务索引\n\n| 编号 | 主题 | 阶段 | 更新时间 | 一句话 | 状态 |\n|---|---|---|---|---|---|\n';
  const lines = text.split(/\r?\n/);
  const re = new RegExp('^\\|\\s*' + no + '\\s*\\|');
  let hit = -1;
  for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) { hit = i; break; }
  let mismatch = false;
  let before = null;
  let firstProjection = false;
  let shouldWrite = false;
  if (hit >= 0) {
    const oldLine = lines[hit];
    const cur = indexProjectionFields(oldLine);
    const exp = indexProjectionFields(line);
    before = { line: oldLine, phase: cur.phase, state: cur.state };
    mismatch = cur.phase !== exp.phase || cur.state !== exp.state;
    shouldWrite = mismatch || oldLine.trim() !== line.trim();
    lines[hit] = line;
  } else {
    firstProjection = true;
    shouldWrite = true;
    if (!/^\|\s*编号\s*\|/.test(lines.find((l) => l.startsWith('|')) || '')) {
      lines.push('| 编号 | 主题 | 阶段 | 更新时间 | 一句话 | 状态 |', '|---|---|---|---|---|---|');
    }
    if (lines.length && lines[lines.length - 1] === '') lines.splice(lines.length - 1, 0, line);
    else lines.push(line);
  }
  if (shouldWrite) audit.writeAtomic(file, lines.join('\n').replace(/\n*$/, '\n'));
  if (mismatch && o.audit && typeof o.audit.log === 'function') {
    const afterFields = indexProjectionFields(line);
    o.audit.log('discussion_status_mismatch', {
      ticket_id: ticket.ticket_id, task_no: ticket.task_no, target: 'INDEX',
      before, after: { line, phase: afterFields.phase, state: afterFields.state }, repaired_from: 'discussion.json'
    });
  }
  return { ok: true, file, line, mismatch, repaired: mismatch, first_projection: firstProjection, before, wrote: shouldWrite };
}

function projectStatus(projectRoot, itemDir, ticket, opts) {
  const o = opts || {};
  const proj = expectedProjection(ticket);
  const statusFile = path.join(itemDir, 'STATUS.md');
  let statusMismatch = false;
  let firstProjection = false;
  let before = null;
  if (exists(statusFile)) {
    const cur = sc.readStatus(statusFile);
    before = { phase: cur.phase, waiting: cur.waiting };
    if (cur.phase !== proj.statusPhase || cur.waiting !== proj.statusWaiting) statusMismatch = true;
  } else {
    firstProjection = true;
  }
  if (firstProjection || statusMismatch) {
    audit.writeAtomic(statusFile, statusText(ticket, proj));
    // 第 148 条：STATUS 写回成功后 fail-soft 刷新统一任务状态清单（失败只告警）
    try {
      const ts = require('./task-status');
      const rr = ts.refreshTaskStatus(projectRoot, { reason: 'discussion.projectStatus' });
      if (rr && rr.ok === false) console.warn('[task-status] 刷新失败（不影响 STATUS 写回）：' + rr.error);
    } catch (e) {
      console.warn('[task-status] 刷新异常（不影响 STATUS 写回）：' + (e && e.message ? e.message : String(e)));
    }
    if (statusMismatch && o.audit && typeof o.audit.log === 'function') {
      o.audit.log('discussion_status_mismatch', {
        ticket_id: ticket.ticket_id, task_no: ticket.task_no, target: 'STATUS',
        before, after: { phase: proj.statusPhase, waiting: proj.statusWaiting }, repaired_from: 'discussion.json'
      });
    }
  }
  const idx = projectIndex(projectRoot, ticket, { audit: o.audit });
  const mismatch = statusMismatch || !!idx.mismatch;
  return {
    ok: true, mismatch, repaired: mismatch, statusMismatch, indexMismatch: !!idx.mismatch,
    firstProjection: firstProjection || !!idx.first_projection, statusFile, index: idx
  };
}

function refreshReplies(itemDir, ticket, opts) {
  const o = opts || {};
  const now = nowIso(o.now);
  const dir = repliesDir(itemDir);
  const replies = ticket.replies && typeof ticket.replies === 'object' ? Object.assign({}, ticket.replies) : {};
  const waivers = Array.isArray(ticket.user_waivers) ? ticket.user_waivers : [];
  const wakes = ticket.wakes || {};
  const participants = Array.isArray(ticket.participants) ? ticket.participants : [];
  const unreplied = [];
  let replyCount = 0;
  let lastReply = ticket.last_reply_at || null;
  for (const name of participants) {
    const wid = wakes[name] || null;
    const file = wid ? path.join(dir, wid + '.md') : null;
    let valid = false;
    let replyTime = null;
    if (file && exists(file)) {
      try {
        const txt = fs.readFileSync(file, 'utf8');
        if (txt.trim().length > 0) { valid = true; replyTime = nowIso(fs.statSync(file).mtimeMs); }
      } catch (_) {}
    }
    const waived = waivers.find((w) => w && w.name === name && validEvidence(w));
    if (valid) {
      replyCount++;
      if (!replies[name]) replies[name] = { wake_id: wid, file: 'outbox/replies/' + wid + '.md', replied_at: replyTime || now };
      else if (!replies[name].replied_at) replies[name].replied_at = replyTime || now;
      if (!lastReply || (parseMs(replies[name].replied_at) || 0) > (parseMs(lastReply) || 0)) lastReply = replies[name].replied_at;
    } else if (waived) {
      replies[name] = replies[name] || { wake_id: wid, waived: true, waived_at: waived.time, waiver_quote: waived.quote, waiver_anchor: waived.anchor };
    } else {
      unreplied.push(name);
    }
  }
  ticket.replies = replies;
  ticket['回复数'] = replyCount;
  ticket['未回名单'] = unreplied;
  ticket.last_reply_at = lastReply;
  ticket.updated_at = now;
  if (isTerminal(ticket['状态']) && replyCount > (ticket.reply_count_at_terminal || ticket['回复数Terminal'] || 0)) {
    // 终态后迟到回复：只留记录，不重开
    ticket.late_replies = Array.isArray(ticket.late_replies) ? ticket.late_replies : [];
    for (const name of participants) {
      const r = replies[name];
      if (r && r.replied_at && !ticket.late_replies.some((x) => x.name === name && x.replied_at === r.replied_at)) {
        ticket.late_replies.push({ name, replied_at: r.replied_at, file: r.file });
      }
    }
  }
  return ticket;
}

function evaluateTicket(ticket, opts) {
  const o = opts || {};
  const now = nowDate(o.now);
  if (isTerminal(ticket['状态'])) return ticket;
  // 1) 用户明确取消（须证据）
  if (ticket.cancel && validEvidence(ticket.cancel)) {
    ticket['状态'] = '已取消';
    ticket['结束原因'] = ticket.cancel.reason || '用户明确取消';
    ticket['结束时间'] = ticket.cancel.time || nowIso(now);
    ticket['取消人'] = ticket.cancel.by || '用户';
    ticket.cancel_ref = ticket.cancel;
    ticket.updated_at = nowIso(now);
    return ticket;
  }
  // 2) 用户确认结论归档（须证据）
  if (ticket.user_confirm && validEvidence(ticket.user_confirm)) {
    ticket['状态'] = '已归档';
    ticket['结束原因'] = ticket.user_confirm.reason || '用户确认结论';
    ticket['结束时间'] = ticket.user_confirm.time || nowIso(now);
    ticket['归档人'] = ticket.user_confirm.by || '用户';
    ticket.user_confirm_ref = ticket.user_confirm;
    ticket.updated_at = nowIso(now);
    return ticket;
  }
  // 3) 全员回复或豁免
  if (Array.isArray(ticket['未回名单']) && ticket['未回名单'].length === 0) {
    ticket['状态'] = '已归档';
    ticket['结束原因'] = '全员到齐（回复或用户豁免）';
    ticket['结束时间'] = nowIso(now);
    ticket['归档人'] = '秘书';
    ticket.updated_at = nowIso(now);
    return ticket;
  }
  // 4) 24h 无新回复超时：从建票/末次回复较晚者起算
  const base = Math.max(parseMs(ticket.last_reply_at) || 0, parseMs(ticket.created_at) || 0);
  const timeout = typeof o.timeoutMs === 'number' ? o.timeoutMs : DEFAULT_TIMEOUT_MS;
  if (base && now.getTime() - base >= timeout) {
    ticket['状态'] = '已超时';
    ticket['结束原因'] = '自建票/最后回复较晚起 24h 无任何新回复';
    ticket['结束时间'] = nowIso(now);
    ticket['归档人'] = '秘书';
    ticket.updated_at = nowIso(now);
    return ticket;
  }
  ticket.updated_at = nowIso(now);
  return ticket;
}

function writeTicketWakeRows(projectRoot, itemDir, ticket, opts) {
  const o = opts || {};
  const wakeFile = path.join(projectRoot, 'dialogue', 'WAKE.md');
  const parts = itemParts(projectRoot, itemDir);
  let text = exists(wakeFile) ? fs.readFileSync(wakeFile, 'utf8') : '';
  const rows = sc.parseWake(text, { allowDiscussion: true });
  const participants = Array.isArray(ticket.participants) ? ticket.participants : [];
  ticket.wakes = ticket.wakes || {};
  const now = nowIso(o.now);
  for (let i = 0; i < participants.length; i++) {
    const name = participants[i];
    const wid = ticket.wakes[name] || makeWakeId(ticket.ticket_id, name, i);
    ticket.wakes[name] = wid;
    const existsRow = rows.some((r) => r.ok && r.reason === '讨论' && r.item === parts.itemLabel && String(r.note || '').includes('ticket_id=' + ticket.ticket_id) && String(r.note || '').includes('wake_id=' + wid));
    if (existsRow) continue;
    const line = sc.buildWakeLine({
      time: now, target: '讨论方(' + name + ')', reason: '讨论', item: parts.itemLabel,
      state: '待接', basis: '待讨论 / ' + now,
      note: 'ticket_id=' + ticket.ticket_id + ' wake_id=' + wid + '；参与讨论并写 outbox/replies/' + wid + '.md'
    }, { allowDiscussion: true });
    text = String(text).replace(/\r\n/g, '\n').replace(/\n*$/, '\n') + line + '\n';
  }
  audit.writeAtomic(wakeFile, text);
  return ticket;
}

function expireTicketWakeRows(projectRoot, ticket, opts) {
  const wakeFile = path.join(projectRoot, 'dialogue', 'WAKE.md');
  if (!exists(wakeFile)) return { ok: true, changed: 0 };
  const text = fs.readFileSync(wakeFile, 'utf8');
  const lines = text.split(/\r?\n/);
  const parts = { itemLabel: '第 ' + String(ticket.task_no) + ' 条' };
  let changed = 0;
  for (let i = 0; i < lines.length; i++) {
    const cols = sc.splitWakeLine(lines[i]);
    if (cols.length < 7) continue;
    if (cols[2] !== '讨论' || cols[3] !== parts.itemLabel) continue;
    if (!String(cols[6] || '').includes('ticket_id=' + ticket.ticket_id)) continue;
    const state = cols[4];
    if (state === '已接' || state === '过期') continue;
    cols[4] = '过期';
    cols[6] = (cols[6] ? cols[6] + ' ‖ ' : '') + '讨论票已' + ticket['状态'] + '（' + nowIso(opts && opts.now) + '）';
    lines[i] = cols.join(' | ');
    changed++;
  }
  if (changed) audit.writeAtomic(wakeFile, lines.join('\n').replace(/\n*$/, '\n'));
  return { ok: true, changed };
}

function markRepliedWakeRows(projectRoot, itemDir, ticket, opts) {
  const wakeFile = path.join(projectRoot, 'dialogue', 'WAKE.md');
  if (!exists(wakeFile)) return { ok: true, changed: 0 };
  const text = fs.readFileSync(wakeFile, 'utf8');
  const lines = text.split(/\r?\n/);
  const wakes = ticket.wakes || {};
  const replies = ticket.replies || {};
  let changed = 0;
  for (let i = 0; i < lines.length; i++) {
    const cols = sc.splitWakeLine(lines[i]);
    if (cols.length < 7) continue;
    if (cols[2] !== '讨论') continue;
    if (!String(cols[6] || '').includes('ticket_id=' + ticket.ticket_id)) continue;
    if (cols[4] === '已接' || cols[4] === '过期') continue;
    if (!['待接', '派发中'].includes(cols[4]) && !/^派发中\s+/.test(cols[4])) continue;
    let matched = null;
    for (const name of Object.keys(wakes)) {
      if (String(cols[6] || '').includes('wake_id=' + wakes[name]) && replies[name] && replies[name].replied_at && !replies[name].waived) { matched = name; break; }
    }
    if (!matched) continue;
    const replyExists = exists(path.join(repliesDir(itemDir), wakes[matched] + '.md'));
    cols[4] = '已接';
    cols[6] = (cols[6] ? cols[6] + ' ‖ ' : '') + '回复核验=outbox/replies/' + wakes[matched] + '.md（' + nowIso(opts && opts.now) + (replyExists ? '·存在' : '') + '）';
    lines[i] = cols.join(' | ');
    changed++;
  }
  if (changed) audit.writeAtomic(wakeFile, lines.join('\n').replace(/\n*$/, '\n'));
  return { ok: true, changed };
}

function rebuildInbox(itemDir) {
  const dir = repliesDir(itemDir);
  const out = ['<!-- generated by relay/discussion.js · 秘书锁内重建 -->', '# INBOX', ''];
  if (exists(dir)) {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort(utf8Compare);
    if (!files.length) out.push('- （暂无回复）');
    for (const f of files) {
      const txt = fs.readFileSync(path.join(dir, f), 'utf8').trim();
      out.push('## ' + f.replace(/\.md$/, ''));
      out.push('');
      out.push(txt || '（空回复）');
      out.push('');
    }
  } else out.push('- （暂无回复）');
  const body = out.join('\n').replace(/\n*$/, '\n');
  const dest = inboxPath(itemDir);
  if (!exists(dest) || fs.readFileSync(dest, 'utf8') !== body) audit.writeAtomic(dest, body);
  return { ok: true, file: dest, sha256: audit.sha256(body) };
}

// 秘书单轮：刷新回复→判四态→先写权威 discussion.json→投影 STATUS/INDEX→终态改 WAKE→重建 INBOX
function applyRound(projectRoot, itemDir, opts) {
  const o = opts || {};
  if (!exists(ticketPath(itemDir))) return { ok: false, error: 'discussion_ticket_missing' };
  const before = readTicket(itemDir);
  let ticket = JSON.parse(JSON.stringify(before));
  const wasTerminal = isTerminal(ticket['状态']);
  refreshReplies(itemDir, ticket, o);
  if (!wasTerminal) {
    // 回复到达且票仍未终态：秘书核验后把对应 WAKE 行改「已接」
    markRepliedWakeRows(projectRoot, itemDir, ticket, o);
  }
  if (!wasTerminal) {
    // 若单据已带用户取消/确认证据，evaluateTicket 会处理
    evaluateTicket(ticket, o);
    if (isTerminal(ticket['状态'])) ticket.reply_count_at_terminal = ticket['回复数'];
  }
  writeTicket(itemDir, ticket);
  const auditObj = o.audit || audit.createAudit(path.join(itemDir, 'outbox'));
  const proj = projectStatus(projectRoot, itemDir, ticket, { audit: auditObj });
  if (isTerminal(ticket['状态'])) expireTicketWakeRows(projectRoot, ticket, o);
  const inbox = rebuildInbox(itemDir);
  return { ok: true, ticket, projection: proj, inbox, changed: JSON.stringify(before) !== JSON.stringify(ticket) };
}

function createTicket(projectRoot, opts) {
  const o = opts || {};
  const dialogueDir = path.join(projectRoot, 'dialogue');
  ensureDir(dialogueDir);
  if (!exists(path.join(dialogueDir, 'INDEX.md'))) {
    audit.writeAtomic(path.join(dialogueDir, 'INDEX.md'), '# 任务索引\n\n| 编号 | 主题 | 阶段 | 更新时间 | 一句话 | 状态 |\n|---|---|---|---|---|---|\n');
  }
  const participants = Array.isArray(o.participants) ? o.participants.map(String).filter(Boolean) : [];
  if (!participants.length) return { ok: false, error: 'participants_required' };
  const topic = String(o.topic || '讨论').trim() || '讨论';
  const topicSafe = topic.replace(/[\\/:*?"<>|]/g, '_').slice(0, 20);
  let num = o.taskNo ? String(parseInt(o.taskNo, 10)) : null;
  if (!num) {
    const dirs = fs.readdirSync(dialogueDir).filter((d) => /^\d+-/.test(d));
    const nums = dirs.map((d) => parseInt(d.split('-')[0], 10)).filter((n) => Number.isFinite(n));
    const idxText = exists(path.join(dialogueDir, 'INDEX.md')) ? fs.readFileSync(path.join(dialogueDir, 'INDEX.md'), 'utf8') : '';
    const idxNums = Array.from(idxText.matchAll(/^\|\s*(\d+)\s*\|/gm)).map((m) => parseInt(m[1], 10)).filter((n) => Number.isFinite(n));
    num = String(Math.max(0, ...nums, ...idxNums) + 1);
  }
  const now = nowIso(o.now);
  let itemDir = null;
  if (o.taskNo) {
    const explicitNo = String(parseInt(num, 10));
    const collision = fs.readdirSync(dialogueDir).find((d) => new RegExp('^' + explicitNo + '-').test(d));
    if (collision) return { ok: false, error: 'item_already_exists', taskNo: explicitNo, existingDir: path.join(dialogueDir, collision) };
  } else {
    for (let attempt = 0; attempt < 50; attempt++) {
      const n = String(parseInt(num, 10) + attempt);
      const dir = path.join(dialogueDir, n + '-' + topicSafe);
      try { fs.mkdirSync(dir); itemDir = dir; num = n; break; } catch (e) {
        if (e && e.code === 'EEXIST') continue;
        throw e;
      }
    }
    if (!itemDir) return { ok: false, error: 'no_free_item_number' };
  }
  if (o.taskNo) {
    itemDir = path.join(dialogueDir, String(parseInt(num, 10)) + '-' + topicSafe);
    try { fs.mkdirSync(itemDir); } catch (e) {
      if (e && e.code === 'EEXIST') return { ok: false, error: 'item_already_exists', taskNo: String(parseInt(num, 10)), existingDir: itemDir };
      throw e;
    }
  }
  ensureDir(path.join(itemDir, 'outbox'));
  ensureDir(repliesDir(itemDir));
  const taskNo = String(parseInt(num, 10));
  const original = String(o.original_text || o.original || o.text || '');
  const anchor = o.anchor || (original ? { first10: Array.from(original).slice(0, 10).join(''), last10: Array.from(original).slice(-10).join(''), wordCount: Array.from(original).length } : null);
  const ticketId = String(o.ticket_id || (taskNo + '-D1'));
  const ticket = {
    ticket_id: ticketId, task_no: taskNo, task_dir: path.basename(itemDir), topic,
    participants, '状态': '待讨论', created_at: now, last_reply_at: null,
    user_confirm_ref: null, user_waivers: [], '结束原因': null, '结束时间': null, '归档人': null,
    '回复数': 0, '未回名单': participants.slice(), reopen_of: o.reopen_of || null,
    updated_at: now, wakes: {}, replies: {}
  };
  // 原话文件（只存原话+锚点，不改历史）
  const origLines = [
    '# 00-原话 · 第' + taskNo + '条 讨论票',
    '',
    '轮次 | 时间 | 来源窗口',
    '第 1 轮 | ' + now + ' | ' + (o.source_window || '第120条秘书建票'),
    '',
    '```text',
    original,
    '```',
    '',
    '锚点：首10字=' + (anchor && anchor.first10 || '') + ' / 末10字=' + (anchor && anchor.last10 || '') + ' / 总字数=' + (anchor && anchor.wordCount !== undefined ? anchor.wordCount : '') + '（正文口径）',
    ''
  ];
  audit.writeAtomic(path.join(itemDir, '00-原话.md'), origLines.join('\n'));
  writeTicketWakeRows(projectRoot, itemDir, ticket, o);
  writeTicket(itemDir, ticket);
  const auditObj = o.audit || audit.createAudit(path.join(itemDir, 'outbox'));
  projectStatus(projectRoot, itemDir, ticket, { audit: auditObj });
  rebuildInbox(itemDir);
  // W3=B：讨论票建票即按 115 autoGrant 初始化独立账本（唯一 budget_id，5×N，每 CLI AI 5）
  let budget = null;
  if (o.initBudget !== false) {
    const agents = (Array.isArray(o.cliAgents) && o.cliAgents.length ? o.cliAgents : audit.DEFAULT_CLI_AGENTS).slice();
    const per = Number.isInteger(o.perAgent) && o.perAgent > 0 ? o.perAgent : audit.AUTO_GRANT_PER_AGENT;
    budget = audit.initAutoBudget(path.join(itemDir, 'outbox'), {
      budget_id: 'relay-disc-' + taskNo + '-' + ticketId,
      agents, perAgent: per
    });
    if (budget && budget.budget) ticket.budget_id = budget.budget.budget_id;
    else if (exists(path.join(itemDir, 'outbox', 'budget.json'))) {
      try { ticket.budget_id = JSON.parse(fs.readFileSync(path.join(itemDir, 'outbox', 'budget.json'), 'utf8')).budget_id || null; } catch (_) {}
    }
    writeTicket(itemDir, ticket);
  }
  return { ok: true, ticket, itemDir, taskNo, budget };
}

function listDiscussionItems(projectRoot) {
  const dialogueDir = path.join(projectRoot, 'dialogue');
  const out = [];
  if (!exists(dialogueDir)) return out;
  const dirs = fs.readdirSync(dialogueDir).filter((d) => /^\d+-/.test(d)).sort(utf8Compare);
  for (const d of dirs) {
    const itemDir = path.join(dialogueDir, d);
    try { if (!fs.statSync(itemDir).isDirectory()) continue; } catch (_) { continue; }
    if (!exists(ticketPath(itemDir))) continue;
    try { out.push({ itemDir, dirName: d, ticket: readTicket(itemDir) }); } catch (_) {}
  }
  return out;
}

module.exports = {
  STATUSES, TERMINAL, DEFAULT_TIMEOUT_MS,
  ticketPath, repliesDir, inboxPath, readTicket, writeTicket, expectedProjection,
  projectStatus, projectIndex, indexProjectionFields, refreshReplies, evaluateTicket,
  writeTicketWakeRows, expireTicketWakeRows, markRepliedWakeRows, rebuildInbox, applyRound, createTicket,
  listDiscussionItems, validAnchor, validEvidence, makeWakeId, isTerminal
};