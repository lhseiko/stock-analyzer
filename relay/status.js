'use strict';
/**
 * 第 122 条 Phase 1a–1d · 秘书进度看板核心聚合 / CLI / 渲染 / 中断重派
 * 只读：STATUS.md、WAKE.md、ai-state.json、audit.jsonl、failures.jsonl、workers/*
 * 写入：dialogue/USER_STATUS.md、dialogue/dashboard.html、dialogue/.scheduler/{board.lock,board-render.log}
 * 显式写路径：performRedispatch（用户看板确认后走 relay/entry.js，不造第二套派发）
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const sc = require('./scanner');
const st = require('./ai-state');
const audit = require('./audit');
const secretary = require('./secretary');

const SCHEMA = 'r122-user-status-v1';
const META_PREFIX = '<!-- progress-board-meta ';
const META_SUFFIX = ' -->';
const DEFAULT_STALE_HINT_MS = 300000;
const DEFAULT_HEARTBEAT_STALE_MS = 900000;
const DEFAULT_T3_MS = st.DEFAULT_NO_REPLY_MS || 3600000;
const T3_NEAR_RATIO = 0.8;
const BOARD_LOCK_STALE_MS = 60000;
const REDISPATCH_LOCK_TTL_MS = 5 * 60 * 1000;
const SECRETARY_CONFIG_FILE = path.join(__dirname, 'secretary.config.json');

function nowMsFrom(o) {
  if (o && o.now !== undefined) {
    const n = typeof o.now === 'number' ? o.now : Date.parse(String(o.now));
    if (Number.isFinite(n)) return n;
  }
  return Date.now();
}
function iso(ms) { return new Date(ms).toISOString(); }
function sha256(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }
function norm(s) { return String(s === undefined || s === null ? '' : s).replace(/\r\n/g, '\n').replace(/\r/g, '\n'); }
function normSpace(s) { return norm(s).replace(/[ \t]+/g, ' ').trim(); }
function posixRel(root, p) { return path.relative(root, p).split(path.sep).join('/'); }
function exists(p) { try { fs.accessSync(p, fs.constants.R_OK); return true; } catch (_) { return false; } }
function writeAtomic(file, data) { audit.writeAtomic(file, data); }
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }
function pad2(v) { return String(v).padStart(2, '0'); }
function itemDigits(v) {
  const m = String(v === undefined || v === null ? '' : v).match(/\d+/);
  return m ? String(parseInt(m[0], 10)) : '';
}
function itemLabel(itemNo) { return '第 ' + itemDigits(itemNo) + ' 条'; }

function redact(text, max) {
  let s = String(text === undefined || text === null ? '' : text).replace(/\r\n/g, '\n');
  s = s
    .replace(/\b(?:sk|ak|pk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1[REDACTED_TOKEN]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret)\s*[=:]\s*)[^\s,;&"']{4,}/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|key|api_key|password)=)[^&\s]+/gi, '$1[REDACTED]');
  const lim = max || 200;
  if (s.length > lim) s = s.slice(0, lim) + '…（已截断）';
  return s;
}
function truncate(s, n) { s = String(s === undefined || s === null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; }
function escHtml(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function fmtAge(ms) {
  if (!Number.isFinite(ms)) return '未知';
  const abs = Math.abs(ms);
  if (abs < 1000) return Math.round(ms) + ' 毫秒';
  if (abs < 60000) return Math.round(ms / 1000) + ' 秒';
  if (abs < 3600000) return Math.round(ms / 60000) + ' 分钟';
  return Math.round(ms / 3600000) + ' 小时';
}
function readConfig(projectRoot) {
  try {
    const p = path.join(projectRoot, 'relay', 'secretary.config.json');
    const raw = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : (fs.existsSync(SECRETARY_CONFIG_FILE) ? fs.readFileSync(SECRETARY_CONFIG_FILE, 'utf8') : '{}');
    return JSON.parse(raw || '{}');
  } catch (_) { return {}; }
}
function thresholds(projectRoot, opts) {
  const o = opts || {};
  const cfg = readConfig(projectRoot);
  const trig = (cfg && cfg.secretaryTrigger) || {};
  return {
    staleHintMs: Number.isFinite(o.staleHintMs) ? o.staleHintMs : (Number.isFinite(cfg.staleHintMs) ? cfg.staleHintMs : DEFAULT_STALE_HINT_MS),
    heartbeatStaleMs: Number.isFinite(o.heartbeatStaleMs) ? o.heartbeatStaleMs : (Number.isFinite(trig.heartbeatStaleMs) ? trig.heartbeatStaleMs : DEFAULT_HEARTBEAT_STALE_MS),
    t3Ms: Number.isFinite(o.t3Ms) ? o.t3Ms : (Number.isFinite(trig.t3Ms) ? trig.t3Ms : DEFAULT_T3_MS),
    t3NearRatio: Number.isFinite(o.t3NearRatio) ? o.t3NearRatio : T3_NEAR_RATIO,
    boardLockStaleMs: Number.isFinite(o.boardLockStaleMs) ? o.boardLockStaleMs : BOARD_LOCK_STALE_MS
  };
}

// ---------------- 发现活跃任务 ----------------
function listTaskDirs(projectRoot) {
  const dlg = path.join(projectRoot, 'dialogue');
  let ents = [];
  try { ents = fs.readdirSync(dlg, { withFileTypes: true }); } catch (_) { return []; }
  const out = [];
  for (const ent of ents) {
    if (!ent.isDirectory()) continue;
    const m = /^(\d{1,4})-(.+)$/.exec(ent.name);
    if (!m) continue;
    out.push({ itemNo: String(parseInt(m[1], 10)), padded: pad2(m[1]), title: m[2], dirName: ent.name, itemDir: path.join(dlg, ent.name) });
  }
  out.sort((a, b) => Number(a.itemNo) - Number(b.itemNo) || a.dirName.localeCompare(b.dirName));
  return out;
}
function parseIndex(text) {
  const lines = norm(text).split('\n');
  const rows = [];
  let sawHeader = false;
  for (const line of lines) {
    if (!/^\s*\|/.test(line)) continue;
    const cells = line.split('|').map((x) => x.trim());
    // "| 编号 | 主题 | 阶段 | 更新时间 | 一句话 | 状态 |" => ['', '编号', ... , '']
    if (cells.length < 8) continue;
    if (cells[1] === '编号' && cells[2] === '主题') { sawHeader = true; continue; }
    if (/^-+$/.test(cells[1] || '')) continue;
    if (!/^\d{1,4}$/.test(cells[1])) continue;
    rows.push({ itemNo: String(parseInt(cells[1], 10)), subject: cells[2], phase: cells[3], updated: cells[4], summary: cells[5], status: cells[cells.length - 2] || cells[6] });
  }
  return { sawHeader, rows, valid: sawHeader && rows.length >= 0 };
}
function wakeItemMatches(row, itemNo) { return row && row.ok && itemDigits(row.item) === itemDigits(itemNo); }
function discoverActiveTasks(projectRoot, opts) {
  const o = opts || {};
  const dirs = listTaskDirs(projectRoot);
  const byNo = new Map();
  for (const d of dirs) { if (!byNo.has(d.itemNo)) byNo.set(d.itemNo, d); }
  const makeTask = (itemNo, row, source) => {
    const d = byNo.get(itemDigits(itemNo)) || null;
    return {
      itemNo: itemDigits(itemNo),
      itemLabel: itemLabel(itemNo),
      title: row && row.subject ? row.subject : (d ? d.title : '未找到目录'),
      dirName: d ? d.dirName : null,
      itemDir: d ? d.itemDir : null,
      dirRel: d ? posixRel(projectRoot, d.itemDir) : null,
      exists: !!d,
      source: source || 'index'
    };
  };
  let scopeMode = 'index';
  const indexFile = path.join(projectRoot, 'dialogue', 'INDEX.md');
  let indexed = null;
  try {
    if (fs.existsSync(indexFile)) {
      const txt = fs.readFileSync(indexFile, 'utf8');
      if (txt.trim()) {
        const parsed = parseIndex(txt);
        if (parsed.valid) indexed = parsed;
      }
    }
  } catch (_) { indexed = null; }

  let tasks = [];
  if (indexed) {
    for (const r of indexed.rows) {
      if (String(r.status || '').toLowerCase() === 'active') tasks.push(makeTask(r.itemNo, r, 'index'));
    }
  } else {
    scopeMode = 'index_missing_fallback';
    const set = new Map();
    // 非终态 WAKE 行
    try {
      const wakeFile = path.join(projectRoot, 'dialogue', 'WAKE.md');
      if (fs.existsSync(wakeFile)) {
        const rows = sc.parseWake(fs.readFileSync(wakeFile, 'utf8'));
        for (const r of rows) {
          if (!r.ok) continue;
          if (!sc.isTerminal(r.state)) {
            const n = itemDigits(r.item);
            if (n && byNo.has(n)) set.set(n, { source: 'wake_fallback' });
          }
        }
      }
    } catch (_) {}
    // 非终态 ai-state 记录
    for (const d of dirs) {
      try {
        const aiFile = path.join(d.itemDir, 'outbox', 'ai-state.json');
        if (!fs.existsSync(aiFile)) continue;
        const ai = st.loadAiState(d.itemDir, d.itemNo);
        const hasActive = Object.values(ai.wakes || {}).some((w) => !st.isTerminalWake(w.state));
        if (hasActive) set.set(d.itemNo, { source: 'ai_state_fallback' });
      } catch (_) {}
    }
    tasks = Array.from(set.keys()).sort((a, b) => Number(a) - Number(b)).map((n) => makeTask(n, null, 'fallback'));
  }

  // 若指定 --item：即使任务已归档，也按目录定位并纳入本次单任务视图
  if (o.item !== undefined && o.item !== null && String(o.item) !== '') {
    const n = itemDigits(o.item);
    if (!n || !/^\d{1,4}$/.test(String(o.item).trim())) return { error: 'invalid_item', message: '未找到任务 ' + String(o.item) };
    const d = byNo.get(n);
    if (!d) return { error: 'item_not_found', message: '未找到任务 ' + n };
    const idxRow = indexed ? indexed.rows.find((r) => itemDigits(r.itemNo) === n) : null;
    tasks = [makeTask(n, idxRow, 'item')];
    scopeMode = scopeMode === 'index_missing_fallback' && !indexed ? 'index_missing_fallback' : 'item';
  }
  // 去重 + 按目录升序固定 scope
  const seen = new Set();
  tasks = tasks.filter((t) => { if (seen.has(t.itemNo)) return false; seen.add(t.itemNo); return true; });
  tasks.sort((a, b) => String(a.dirName || a.itemNo).localeCompare(String(b.dirName || b.itemNo)) || Number(a.itemNo) - Number(b.itemNo));
  return { tasks, scopeMode };
}

// ---------------- 只读哈希 ----------------
function readonlyFileList(projectRoot, tasks) {
  const rels = [];
  rels.push('dialogue/WAKE.md');
  for (const t of tasks) {
    if (!t.dirRel) continue;
    rels.push(t.dirRel + '/STATUS.md');
    rels.push(t.dirRel + '/outbox/ai-state.json');
    rels.push(t.dirRel + '/outbox/audit.jsonl');
    rels.push(t.dirRel + '/outbox/failures.jsonl');
  }
  return Array.from(new Set(rels)).sort((a, b) => a.localeCompare(b));
}
function computeReadonlyHashes(projectRoot, tasks) {
  const out = {};
  for (const rel of readonlyFileList(projectRoot, tasks)) {
    const f = path.join(projectRoot, rel.split('/').join(path.sep));
    try { out[rel] = fs.existsSync(f) ? sha256(fs.readFileSync(f, 'utf8')) : 'MISSING'; } catch (_) { out[rel] = 'MISSING'; }
  }
  return out;
}
function hashesEqual(a, b) {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b || {}).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i] || a[ka[i]] !== b[kb[i]]) return false;
  }
  return true;
}

// ---------------- 读任务输入 ----------------
function safeJson(file) {
  try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null; } catch (e) { return { __error: e.message }; }
}
function readWorkers(itemDir) {
  const wd = path.join(itemDir, 'outbox', 'workers');
  let ents = [];
  try { ents = fs.readdirSync(wd, { withFileTypes: true }); } catch (_) { return []; }
  const out = [];
  for (const ent of ents) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(wd, ent.name);
    const started = safeJson(path.join(dir, 'started.json'));
    const heartbeat = safeJson(path.join(dir, 'heartbeat.json'));
    const event = safeJson(path.join(dir, 'event.json'));
    const hasStarted = fs.existsSync(path.join(dir, 'started.json'));
    const hasHeartbeat = fs.existsSync(path.join(dir, 'heartbeat.json'));
    const hasEvent = fs.existsSync(path.join(dir, 'event.json'));
    const stdoutFile = path.join(dir, 'stdout.log');
    out.push({
      dirName: ent.name, dir, started: started && !started.__error ? started : (hasStarted ? { __error: started && started.__error } : null),
      heartbeat: heartbeat && !heartbeat.__error ? heartbeat : (hasHeartbeat ? { __error: heartbeat && heartbeat.__error } : null),
      event: event && !event.__error ? event : (hasEvent ? { __error: event && event.__error } : null),
      hasStarted, hasHeartbeat, hasEvent, stdoutFile, hasStdout: fs.existsSync(stdoutFile),
      stdoutRel: null // filled by caller with root
    });
  }
  out.sort((a, b) => a.dirName.localeCompare(b.dirName));
  return out;
}
function readWakeRows(projectRoot) {
  const f = path.join(projectRoot, 'dialogue', 'WAKE.md');
  if (!fs.existsSync(f)) return { exists: false, rows: [], text: '' };
  const raw = fs.readFileSync(f, 'utf8');
  const rows = sc.parseWake(raw).map((r) => Object.assign({}, r, { rawLineHash: r.raw ? sha256(String(r.lineNo) + '|' + r.raw) : null }));
  return { exists: true, rows, text: raw };
}
function readAuditEvents(itemDir) {
  const f = path.join(itemDir, 'outbox', 'audit.jsonl');
  if (!fs.existsSync(f)) return [];
  const rows = audit.readJsonl(f).map((e, i) => Object.assign({ __idx: i }, e));
  rows.sort((a, b) => {
    const sa = Number.isFinite(Number(a.seq)) ? Number(a.seq) : -1;
    const sb = Number.isFinite(Number(b.seq)) ? Number(b.seq) : -1;
    if (sa !== sb) return sa - sb;
    return String(a.ts || '').localeCompare(String(b.ts || ''));
  });
  return rows;
}
function readFailures(itemDir) {
  const f = path.join(itemDir, 'outbox', 'failures.jsonl');
  if (!fs.existsSync(f)) return [];
  return audit.readJsonl(f);
}
function extractWakeIdFromText(s) {
  const m = /wake_id\s*=\s*([^\s|，,;；]+)/.exec(String(s || ''));
  return m ? m[1] : null;
}
function findWorkerByWake(workers, wakeId, agent) {
  if (wakeId) {
    const hit = workers.find((w) => w.dirName === wakeId || (w.started && w.started.wake_id === wakeId) || (w.event && w.event.wake_id === wakeId));
    if (hit) return hit;
  }
  if (agent) {
    const hit = workers.find((w) => String(w.dirName).includes('-' + agent + '-') || (w.started && w.started.agent === agent));
    if (hit) return hit;
  }
  return null;
}
function stdoutRelFor(root, worker) {
  if (!worker) return null;
  if (worker.hasStdout) return posixRel(root, worker.stdoutFile);
  return posixRel(root, path.join(worker.dir, 'stdout.log'));
}

// ---------------- 事件人话映射 ----------------
function eventHuman(e) {
  const ev = String((e && e.event) || '');
  const wake = (e && (e.wake_id || extractWakeIdFromText(e.reason) || extractWakeIdFromText(e.note))) || '未提供';
  const who = (e && (e.agent || e.to || e.target)) ? String(e.agent || e.to || e.target) : '未知对象';
  switch (ev) {
    case 'dispatch': return '自动派发：派给 ' + who + '（mode=' + (e.mode || '未知') + '，worker_pid=' + (e.worker_pid || '未知') + '，wake_id=' + wake + '）';
    case 'card_written': return '复制卡已生成，待用户递送（' + (e.file || '卡片路径不可得') + '）';
    case 'dispatch_ai_lock_blocked': return '被同 AI 占用锁挡住（ai_lock_blocked），等下一轮或重跑；wake_id=' + wake;
    case 'ai_lock_busy': return '该 AI 正忙（ai_lock_busy），本次未派发；wake_id=' + wake;
    case 'budget_block': return '预算/冷却阻断（budget_block），本次未派发；wake_id=' + wake;
    case 'report_superseded': return '报告比当前状态旧被整份丢弃（report_superseded），结论可能未进档案，需重跑或人工补录；wake_id=' + wake;
    case 'report_rejected': return '报告被拒收（report_rejected），未落盘；wake_id=' + wake;
    case 'cosign:cosign_text_invalid': return '会签签名文本格式校验失败（cosign_text_invalid），结果未写入目标文件；wake_id=' + wake;
    case 'worker_event_consumed': return (e.ok === false ? 'worker 事件消费失败（worker_event_consumed ok:false），请检查 worker 目录与重跑' : 'worker 事件已消费') + '；wake_id=' + wake;
    case 'worker_lost': return '失联回收（worker_lost：进程已死且无事件；不自动重派）；wake_id=' + wake;
    case 'worker_finished': return 'worker 已结束（exit_code=' + (e.exit_code === undefined ? '未知' : e.exit_code) + '，state=' + (e.state || '未知') + '）；wake_id=' + wake;
    case 'write_file': return '报告已写入 ' + (e.path || '未知路径') + '；wake_id=' + wake;
    case 'state_writeback': return '状态写回：' + (e.status_before || '未知') + ' → ' + (e.status_after || '未知') + '；wake_id=' + wake;
    case 'inspection': return '秘书巡检：阶段=' + (e.phase || '未知') + '；wake_id=' + wake;
    default: return '事件 ' + (ev || '未知') + '（wake_id=' + wake + '）';
  }
}
function eventSeverity(e) {
  const ev = String((e && e.event) || '');
  if (['report_superseded', 'report_rejected', 'cosign:cosign_text_invalid', 'silent_not_landed'].includes(ev)) return 'orange';
  if (ev === 'worker_lost' || ev === 'dispatch_ai_lock_blocked' || ev === 'budget_block') return 'warn';
  if (ev === 'worker_event_consumed' && e.ok === false) return 'orange';
  return 'info';
}
function actionSetForAnomaly(type, verdict) {
  if (type === 'cosign_invalid' || type === 'report_rejected') return ['rerun', 'manual_patch'];
  if (type === 'report_superseded') return ['rerun'];
  if (type === 'worker_event_consumed_failed') return ['rerun'];
  if (type === 'silent_not_landed' || type === 'uncertain') return ['rerun', 'manual_patch'];
  if (type === 'partial_landed') return ['rerun', 'manual_patch'];
  return [];
}
function actionLabels(actions) {
  const map = { rerun: '重跑（走 entry.js / 闸门 / 幂等 / audit）', manual_patch: '人工补录（只给 stdout 路径/复制，不自动写目标文件、不绕 cosign）', redispatch: '中断重派', none: '不开放按钮' };
  return (actions || []).map((a) => ({ type: a, label: map[a] || a, automaticWrite: false }));
}

// ---------------- 静默未落盘比对 ----------------
const SIG_RE = /(认可|要改|不认可|通过|退回|有条件认可)[^\n/]*\/\s*\d{4}[-/]\d{1,2}[-/]\d{1,2}[^\n]*\/[^\n]*/;
function isSignatureLine(line) {
  const s = String(line || '').trim();
  if (!s) return false;
  // <名字>：认可|要改|… / 时间 / 依据
  return /^[-*>#\s]*[^：:\n]{1,30}[：:]\s*.+?\/\s*\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(s) || SIG_RE.test(s);
}
function extractStdoutFeatures(stdoutText) {
  const raw = norm(stdoutText);
  const wakeM = /wake_id\s*=\s*([^\s|，,;；]+)/.exec(raw);
  const wakeId = wakeM ? wakeM[1] : null;
  const fenceRe = /```[^\n]*\n([\s\S]*?)```/g;
  const blocks = [];
  let m;
  while ((m = fenceRe.exec(raw)) !== null) {
    const b = norm(m[1]).trim();
    if (b) blocks.push(b);
  }
  if (!blocks.length) return { ok: false, not_applicable: true, reason: 'stdout 无结构化输出块（找不到 ``` 包裹的报告块）', wake_id: wakeId };
  const bodyBlock = blocks[blocks.length - 1];
  const lines = bodyBlock.split('\n');
  const sigLine = lines.find((l) => isSignatureLine(l));
  if (!sigLine) return { ok: false, not_applicable: true, reason: 'stdout 输出块中没有可识别的签名行（非报告型输出）', wake_id: wakeId, block_preview: truncate(bodyBlock, 120) };
  const titleLine = lines.find((l) => l.trim() && l !== sigLine) || lines[0];
  const rest = lines.filter((l) => l.trim() && l !== sigLine && l !== titleLine).join('\n').trim();
  const bodyText = normSpace(rest || bodyBlock);
  if (!bodyText) return { ok: false, reason: 'stdout 输出块正文为空', wake_id: wakeId };
  const signature = normSpace(sigLine);
  const report_title = normSpace(titleLine);
  const body_hash = sha256(bodyText);
  const feature = signature + bodyText.slice(0, 80);
  return { ok: true, wake_id: wakeId, signature, report_title, body_text: bodyText, body_hash, feature, body_preview: truncate(bodyText, 80) };
}
function targetSections(targetText) {
  const t = norm(targetText);
  const secs = [];
  // 段落级 + 滑动行组，覆盖 07 会签节/03 评审/STATUS 行内嵌正文
  for (const part of t.split(/\n\s*\n+/)) {
    const s = normSpace(part);
    if (s) secs.push(s);
  }
  for (const line of t.split('\n')) {
    const s = normSpace(line);
    if (s) secs.push(s);
  }
  return Array.from(new Set(secs));
}
function compareFeatures(features, targetText) {
  const tn = norm(targetText);
  const ts = normSpace(tn);
  const tsecs = targetSections(tn);
  const sigNorm = normSpace(features.signature);
  const bodyNorm = normSpace(features.body_text);
  const featureNorm = normSpace(features.feature);
  const sigHit = !!sigNorm && (tn.includes(features.signature) || ts.includes(sigNorm));
  let bodyHashHit = false;
  if (bodyNorm) {
    if (ts.includes(bodyNorm)) bodyHashHit = true;
    if (!bodyHashHit) {
      for (const s of tsecs) {
        if (sha256(s) === features.body_hash) { bodyHashHit = true; break; }
        if (s.includes(bodyNorm)) { bodyHashHit = true; break; }
      }
    }
  }
  const featureHit = !!featureNorm && (ts.includes(featureNorm) || tn.includes(features.feature));
  const contentHit = bodyHashHit || featureHit;
  const wakeHit = !!features.wake_id && tn.includes('wake_id=' + features.wake_id);
  const titleHit = !!features.report_title && features.report_title.length >= 4 && ts.includes(normSpace(features.report_title));
  let verdict, label, row;
  if (sigHit && contentHit) { verdict = 'landed'; label = '已落盘（双确认）'; row = 1; }
  else if (sigHit && !contentHit) { verdict = 'partial'; label = '部分落盘 / 需复核'; row = 2; }
  else if (!sigHit && contentHit) { verdict = 'partial'; label = '部分落盘 / 需复核'; row = 3; }
  else if (wakeHit || titleHit) { verdict = 'partial'; label = '部分落盘 / 需复核（参考证据命中）'; row = 4; }
  else { verdict = 'not_landed'; label = '未落盘'; row = 4; }
  return {
    verdict, label, row,
    hits: { signature: sigHit, body_hash: bodyHashHit, feature: featureHit, content_any: contentHit, wake_id: wakeHit, report_title: titleHit },
    evidence: [
      '行' + row + '（签名行=' + (sigHit ? '命中' : '未命中') + '；正文哈希/特征串=' + (contentHit ? '至少一项命中' : '均未命中') + '）',
      '特征：wake_id=' + (features.wake_id || '未提取') + '；签名行=' + truncate(features.signature, 60) + '；正文哈希=' + features.body_hash + '；特征串前80=' + truncate(features.feature, 80),
      '参考证据：wake_id=' + (wakeHit ? '命中' : '未命中') + '，报告标题=' + (titleHit ? '命中' : '未命中')
    ]
  };
}
function analyzeSilentNotLanded(opts) {
  const o = opts || {};
  const features = o.features || extractStdoutFeatures(o.stdoutText || '');
  if (!features.ok) {
    return { type: 'silent_not_landed', verdict: 'suspected', type_code: 'uncertain', label: '疑似未落盘 / 未证实', row: null, features, evidence: [features.reason || '特征提取失败'], wake_id: features.wake_id || null };
  }
  if (o.targetReadable === false) {
    return { type: 'silent_not_landed', verdict: 'suspected', type_code: 'uncertain', label: '疑似未落盘 / 未证实', row: null, features, evidence: ['目标文件不可读/编码异常，无法比对'], wake_id: features.wake_id || null };
  }
  const cmp = compareFeatures(features, o.targetText || '');
  return Object.assign({ type: 'silent_not_landed', features }, cmp, { wake_id: features.wake_id || null });
}
function resolveTargetFiles(task, worker, wakeId) {
  if (!task || !task.itemDir) return [];
  const files = [];
  const ev = worker && worker.event ? worker.event : {};
  const explicit = ev.expected_file || ev.target_file || (ev.report && ev.report.expected_file);
  if (explicit) {
    const p = path.isAbsolute(String(explicit)) ? String(explicit) : path.join(task.itemDir, String(explicit));
    if (fs.existsSync(p)) files.push(p);
  }
  const agent = (worker && worker.started && worker.started.agent) || (ev.agent) || '';
  if (agent) {
    const f = path.join(task.itemDir, '03-评审-' + agent + '.md');
    if (fs.existsSync(f)) files.push(f);
  }
  for (const name of ['07-最终方案.md', 'STATUS.md']) {
    const f = path.join(task.itemDir, name);
    if (fs.existsSync(f)) files.push(f);
  }
  try {
    for (const n of fs.readdirSync(task.itemDir)) {
      if (/^03-评审-.*\.md$/.test(n)) {
        const f = path.join(task.itemDir, n);
        if (!files.includes(f)) files.push(f);
      }
    }
  } catch (_) {}
  return Array.from(new Set(files));
}
function detectSilentAnomalies(projectRoot, task, workers, auditEvents) {
  const out = [];
  const rejectedWakeIds = new Set();
  for (const e of auditEvents) {
    const ev = String(e.event || '');
    if (ev === 'report_superseded' || ev === 'report_rejected' || ev === 'cosign:cosign_text_invalid' || (ev === 'worker_event_consumed' && e.ok === false)) {
      const wid = e.wake_id || extractWakeIdFromText(e.reason) || extractWakeIdFromText(e.note);
      if (wid) rejectedWakeIds.add(wid);
    }
  }
  for (const w of workers) {
    if (!w.hasStdout) continue;
    const ev = w.event || {};
    const doneLike = w.hasEvent && (Number(ev.exit_code) === 0 || ev.state === '完成' || ev.state === 'completed' || ev.ok === true);
    if (!doneLike) continue;
    const stdoutText = fs.readFileSync(w.stdoutFile, 'utf8');
    const feats = extractStdoutFeatures(stdoutText);
    const preWake = (ev.wake_id || extractWakeIdFromText(stdoutText) || (w.started && w.started.wake_id) || null);
    if (preWake && rejectedWakeIds.has(preWake)) continue;
    if (feats.not_applicable) {
      // F4：worker 正常结束但 stdout 无结构化输出块 → 无法比对，任务级标「疑似未落盘 / 未证实」橙色不落绿
      const widNA = preWake || feats.wake_id || (w.dirName || null);
      const targetsNA = resolveTargetFiles(task, w, widNA);
      const aNA = analyzeSilentNotLanded({ features: feats, targetReadable: false });
      out.push(finishSilentAnomaly(projectRoot, task, w, widNA, aNA, targetsNA, targetsNA));
      continue;
    }
    const wid = (feats.wake_id || ev.wake_id || extractWakeIdFromText(stdoutText) || (w.started && w.started.wake_id) || null);
    if (wid && rejectedWakeIds.has(wid)) continue; // 已有显式拒绝事件，不重复标静默
    const targets = resolveTargetFiles(task, w, wid);
    const candidateAnoms = [];
    if (!targets.length) {
      const a = analyzeSilentNotLanded({ features: feats, targetReadable: false });
      if (a.verdict !== 'landed') candidateAnoms.push(finishSilentAnomaly(projectRoot, task, w, wid, a, targets, []));
    } else {
      let landed = false;
      for (const tf of targets) {
        let text = '';
        let readable = true;
        try { text = fs.readFileSync(tf, 'utf8'); } catch (_) { readable = false; }
        const a = analyzeSilentNotLanded({ features: feats, targetText: text, targetReadable: readable });
        if (a.verdict === 'landed') { landed = true; break; } // 任一目标文件双确认已落盘即可
        candidateAnoms.push(finishSilentAnomaly(projectRoot, task, w, wid, a, [tf], targets));
      }
      if (landed) candidateAnoms.length = 0;
    }
    for (const a of candidateAnoms) out.push(a);
  }
  // 去重：同一 wake 只保留最严重/首个未落盘
  const seen = new Set();
  return out.filter((x) => { const k = x.wake_id + '|' + x.type_code; if (seen.has(k)) return false; seen.add(k); return true; });
}
function finishSilentAnomaly(projectRoot, task, worker, wakeId, a, targets, allTargets) {
  const stdout_rel = posixRel(projectRoot, worker.stdoutFile);
  const targetRels = (allTargets && allTargets.length ? allTargets : targets).map((p) => posixRel(projectRoot, p));
  const typeCode = a.verdict === 'partial' ? 'partial_landed' : (a.verdict === 'suspected' ? 'uncertain' : 'silent_not_landed');
  const verdictLabel = a.verdict === 'partial' ? '部分落盘 / 需复核'
    : (a.verdict === 'suspected' ? '疑似未落盘 / 未证实' : '未落盘（静默未落盘）');
  const safeFeatures = a.features && a.features.ok ? {
    wake_id: a.features.wake_id, signature: redact(a.features.signature, 120), report_title: redact(a.features.report_title, 80),
    body_hash: a.features.body_hash, feature: redact(a.features.feature, 120), body_preview: redact(a.features.body_preview, 80)
  } : null;
  const human = redact((typeCode === 'partial_landed'
    ? '静默比对结果：部分落盘 / 需复核（不落绿）；'
    : typeCode === 'uncertain'
      ? '静默比对结果：疑似未落盘 / 未证实（不落绿）；'
      : '静默未落盘：worker 已 exit 0 且 stdout 含报告/签名块，但目标文件未命中对应内容且无拒绝事件；')
    + 'wake_id=' + (wakeId || '未提取') + '；stdout.log=' + stdout_rel + '；目标文件=' + (targetRels.join('、') || '不可得') + '；'
    + (a.evidence ? a.evidence.join('；') : '无依据'), 360);
  return {
    type: 'silent_not_landed', type_code: typeCode, verdict: a.verdict, verdict_label: verdictLabel,
    label: '结果被拒 / 未落盘', wake_id: wakeId, stdout_log: stdout_rel, target_files: targetRels,
    features: safeFeatures, evidence: (a.evidence || []).map((x) => redact(x, 200)), hits: a.hits || null, row: a.row === undefined ? null : a.row,
    human, actions: actionLabels(actionSetForAnomaly(typeCode))
  };
}

// ---------------- 功能四：显式拒绝事件 ----------------
function collectExplicitAnomalies(projectRoot, task, workers, auditEvents, failures) {
  const out = [];
  const all = auditEvents.map((e) => ({ src: 'audit', e })).concat(failures.map((e) => ({ src: 'failures', e })));
  const cosignList = [];
  for (const item of all) {
    const e = item.e || {};
    const ev = String(e.event || '');
    const textAll = [e.error, e.reason, e.message, e.code, ev].filter(Boolean).join(' ');
    const wid = e.wake_id || extractWakeIdFromText(e.reason) || extractWakeIdFromText(e.note) || null;
    const worker = findWorkerByWake(workers, wid, e.agent || e.to || e.target);
    const stdout_rel = e.stdout_log ? posixRel(projectRoot, path.isAbsolute(e.stdout_log) ? e.stdout_log : path.join(projectRoot, e.stdout_log))
      : (worker ? stdoutRelFor(projectRoot, worker)
        : (task.dirRel && wid ? task.dirRel + '/outbox/workers/' + wid + '/stdout.log' : (task.dirRel ? task.dirRel + '/outbox/workers/<未知>/stdout.log' : '不可得')));
    const target = e.target_file || e.file || e.path || (task.itemDir ? (() => {
      const files = [];
      try { for (const n of fs.readdirSync(task.itemDir)) if (/^03-评审-.*\.md$/.test(n) || n === '07-最终方案.md' || n === 'STATUS.md') files.push(posixRel(projectRoot, path.join(task.itemDir, n))); } catch (_) {}
      return files.length ? files.join('、') : '不可得';
    })() : '不可得');
    const make = (typeCode, human, actions) => out.push({
      type: typeCode === 'cosign_invalid' ? 'cosign:cosign_text_invalid' : typeCode,
      type_code: typeCode, label: '结果被拒 / 未落盘', verdict_label: typeCode === 'worker_event_consumed_failed' ? '结果被拒 / 未落盘（worker 事件消费失败）' : '结果被拒 / 未落盘',
      wake_id: wid || '不可得', stdout_log: stdout_rel || '不可得', target_file: target, source: item.src,
      evidence: ['事件：' + (ev || typeCode) + (e.seq !== undefined ? '（seq=' + e.seq + '）' : ''), '原文摘要：' + redact(textAll || '无', 160)],
      human, actions: actionLabels(actions)
    });
    if (/cosign_text_invalid/i.test(textAll) || ev === 'cosign:cosign_text_invalid') {
      cosignList.push(e);
      make('cosign_invalid', '会签签名文本格式校验失败（cosign:cosign_text_invalid）：' + (e.agent || e.to || '报告方') + ' 的报告在会签节点被拒写，结果未写入目标文件；wake_id=' + (wid || '不可得') + '；stdout.log=' + (stdout_rel || '不可得') + '；目标文件=' + target, ['rerun', 'manual_patch']);
    } else if (ev === 'report_rejected' || /report_rejected/.test(textAll)) {
      make('report_rejected', '报告被拒收（report_rejected）：' + (e.agent || e.to || '报告方') + ' 的报告未落盘；wake_id=' + (wid || '不可得') + '；stdout.log=' + (stdout_rel || '不可得') + '；目标文件=' + target, ['rerun', 'manual_patch']);
    } else if (ev === 'report_superseded' || /report_superseded/.test(textAll)) {
      make('report_superseded', '报告比当前状态旧被整份丢弃（report_superseded）：结论可能未进档案，建议重跑对应节点；wake_id=' + (wid || '不可得') + '；stdout.log=' + (stdout_rel || '不可得') + '；原因=' + redact(e.reason || textAll, 120), ['rerun']);
    } else if (ev === 'worker_event_consumed' && e.ok === false) {
      make('worker_event_consumed_failed', 'worker 事件消费失败（worker_event_consumed ok:false）：' + redact(e.error || e.reason || '未提供错误', 120) + '；wake_id=' + (wid || '不可得') + '；stdout.log=' + (stdout_rel || '不可得') + '；请检查 worker 目录与重跑', ['rerun']);
    }
  }
  // 去重（同事件类型同 wake 只留一条，避免 audit/failures 双读重复计数）
  const seen = new Set();
  const dedup = out.filter((x) => { const k = x.type_code + '|' + x.wake_id; if (seen.has(k)) return false; seen.add(k); return true; });
  // F4：按事件时间顺序统计「连续」cosign 失败（相邻事件必须都是 cosign 格式失败；中间有成功/其他事件则清零）
  let cosignRun = 0;
  let cosignStreak = 0;
  for (const e of auditEvents) {
    const evName = String((e && e.event) || '');
    const txt = [e && e.error, e && e.reason, e && e.message, e && e.code, evName].filter(Boolean).join(' ');
    const isFail = evName === 'cosign:cosign_text_invalid' || /cosign_text_invalid/i.test(txt);
    if (isFail) { cosignRun++; if (cosignRun > cosignStreak) cosignStreak = cosignRun; } else cosignRun = 0;
  }
  return { anomalies: dedup, cosignStreak };
}

// ---------------- 卡住三档 ----------------
function evaluateWorker(root, task, worker, aiRec, ctx) {
  const th = ctx.thresholds;
  const now = ctx.now;
  const started = (worker && worker.started) || {};
  const hb = (worker && worker.heartbeat) || {};
  const rec = aiRec || {};
  const wakeId = (worker && worker.dirName) || started.wake_id || rec.wake_id || '未知';
  const agent = started.agent || rec.agent || (worker && worker.dirName ? (worker.dirName.split('-')[2] || '未知') : '未知');
  const pid = started.worker_pid || hb.pid || rec.worker_pid || null;
  const startedAt = started.worker_started_at || rec.worker_started_at || started.confirmed_at || null;
  const lastHeartbeatAt = hb.last_heartbeat_at || rec.last_heartbeat_at || null;
  const lastReplyAt = hb.last_reply_at || rec.last_reply_at || null;
  const hasEvent = !!(worker && worker.hasEvent);
  const event = (worker && worker.event) || null;
  const identity = ctx.checkIdentity(pid, startedAt);
  const procLabel = identity.alive === true ? '进程活着' : identity.alive === false ? '进程确认不在' : '未知';
  const hbAge = lastHeartbeatAt ? now - Date.parse(lastHeartbeatAt) : NaN;
  const replyAge = lastReplyAt ? now - Date.parse(lastReplyAt) : NaN;
  const stdoutRel = worker ? posixRel(root, worker.stdoutFile) : null;
  const state = String(rec.state || started.state || (event && (event.state || '事件已产生')) || '未知');
  const terminalReason = rec.terminal_reason || null;

  let stuck;
  const baseEvidence = [
    '进程身份：' + procLabel + '（' + identity.reason + '；pid=' + (pid || '无') + '，启动时间=' + (startedAt || '无') + '）',
    'event.json：' + (hasEvent ? '存在' : '不存在'),
    '最后心跳：' + (lastHeartbeatAt || '无') + (Number.isFinite(hbAge) ? '（距今 ' + fmtAge(hbAge) + '）' : ''),
    'last_reply_at：' + (lastReplyAt || '无') + (Number.isFinite(replyAge) ? '（距今 ' + fmtAge(replyAge) + '）' : ''),
    '阈值：heartbeatStaleMs=' + th.heartbeatStaleMs + '，t3Ms=' + th.t3Ms + '，t3NearRatio=' + th.t3NearRatio
  ];

  if (hasEvent) {
    const evText = String((event && (event.state || event.event || event.reason || '')) || '');
    if (event && (event.exit_code === 0 || evText === '完成' || evText === 'completed' || evText === 'done')) {
      stuck = { level: 'done', label: '已交（worker 已完成）', evidence: baseEvidence.concat(['事件：' + redact(evText || '完成', 80)]) };
    } else if (/fail|error|lost|超时|失败|崩溃|killed/i.test(evText) || (event && event.ok === false)) {
      stuck = { level: 'red', label: '已中断', evidence: baseEvidence.concat(['事件显示失败：' + redact(evText, 100)]) };
    } else {
      stuck = { level: 'neutral', label: 'worker 已有事件（待消费/待写回）', evidence: baseEvidence.concat(['事件：' + redact(evText, 100)]) };
    }
  } else if (identity.alive === null) {
    stuck = { level: 'unknown', label: '未知（进程身份无法判定，不标红/不标死）', evidence: baseEvidence };
  } else if (identity.alive === false) {
    if (Number.isFinite(hbAge) && hbAge > th.heartbeatStaleMs) {
      stuck = { level: 'red', label: '已中断', evidence: baseEvidence.concat(['判定：确认死亡 + 无 event + 心跳超过 heartbeatStaleMs']) };
    } else {
      stuck = { level: 'confirm', label: '已中断待确认（不落绿）', evidence: baseEvidence.concat(['判定：确认死亡 + 无 event，但心跳尚未超过 heartbeatStaleMs，不得落绿']) };
    }
  } else { // alive === true
    if (Number.isFinite(replyAge) && replyAge >= th.t3Ms * th.t3NearRatio) {
      stuck = { level: 'yellow', label: '活着但长期无回复', evidence: baseEvidence.concat(['判定：进程仍活且距 last_reply_at ≥ ' + th.t3NearRatio + ' × T3']) };
    } else if (Number.isFinite(hbAge) && hbAge <= th.heartbeatStaleMs) {
      stuck = { level: 'green', label: '正常（有活动心跳且未超阈）', evidence: baseEvidence };
    } else {
      stuck = { level: 'unknown', label: '未知（进程活着但心跳陈旧/缺失，不落绿）', evidence: baseEvidence };
    }
  }
  return {
    wake_id: wakeId, agent, who: agent, pid, started_at: startedAt,
    last_heartbeat_at: lastHeartbeatAt, last_heartbeat_age_ms: Number.isFinite(hbAge) ? hbAge : null,
    last_reply_at: lastReplyAt, last_reply_age_ms: Number.isFinite(replyAge) ? replyAge : null,
    process: { alive: identity.alive, reason: identity.reason, label: procLabel },
    has_event: hasEvent, state, terminal_reason: terminalReason,
    event_exists: hasEvent, stdout_log: stdoutRel,
    is_running: !hasEvent && (st ? !st.isTerminalWake(state) : false),
    is_done: stuck.level === 'done', is_lost: stuck.level === 'red' || terminalReason === 'worker_lost',
    stuck, actions: []
  };
}

function buildTaskView(projectRoot, task, ctx) {
  const th = ctx.thresholds;
  const now = ctx.now;
  const itemDir = task.itemDir;
  const statusFile = itemDir ? path.join(itemDir, 'STATUS.md') : null;
  let status = { task: null, phase: null, waiting: null, basis: null, hash: null };
  let statusError = null;
  if (statusFile && fs.existsSync(statusFile)) {
    try { status = sc.readStatus(statusFile); } catch (e) { statusError = e.message; }
  }
  let ai = { version: 0, updated_at: null, wakes: {} };
  let aiError = null;
  if (itemDir) {
    try { ai = st.loadAiState(itemDir, task.itemNo); } catch (e) { aiError = e.message; }
  }
  const wake = readWakeRows(projectRoot);
  const rows = wake.rows.filter((r) => wakeItemMatches(r, task.itemNo));
  const auditEvents = itemDir ? readAuditEvents(itemDir) : [];
  const failures = itemDir ? readFailures(itemDir) : [];
  const workers = itemDir ? readWorkers(itemDir) : [];

  // 合并 worker 来源：workers 目录 ∪ ai-state wakes
  const aiWakes = ai.wakes || {};
  const workerRecords = [];
  const workerByWake = new Map();
  for (const w of workers) workerByWake.set(w.dirName, w);
  for (const [wid, rec] of Object.entries(aiWakes)) {
    if (!workerByWake.has(wid)) workerByWake.set(wid, { dirName: wid, started: null, heartbeat: null, event: null, hasStarted: false, hasHeartbeat: false, hasEvent: false, stdoutFile: itemDir ? path.join(itemDir, 'outbox', 'workers', wid, 'stdout.log') : '', hasStdout: false, dir: itemDir ? path.join(itemDir, 'outbox', 'workers', wid) : '' });
  }
  for (const [wid, w] of workerByWake.entries()) {
    const rec = aiWakes[wid] || null;
    const includesWorker = w.hasStarted || w.hasEvent || rec;
    if (!includesWorker) continue;
    // 只纳入仍然相关的：非终态、worker_lost、或已有 worker 目录文件
    const recState = rec ? String(rec.state || '') : '';
    const terminalOk = rec && st.isTerminalWake(recState) && rec.terminal_reason !== 'worker_lost' && !(w.hasEvent && Number((w.event || {}).exit_code) !== 0 && (w.event || {}).state === '失败');
    if (terminalOk && !w.hasStdout) {
      // 已完成且无 stdout 的终态记录也保留为已交/历史，展示 L796 已交
    }
    const wv = evaluateWorker(projectRoot, task, w, rec, ctx);
    // 已终结且无异常的中断/失败不当作仍在跑
    workerRecords.push(wv);
  }
  workerRecords.sort((a, b) => String(a.wake_id).localeCompare(String(b.wake_id)));

  // 结果被拒 / 静默未落盘
  const explicit = collectExplicitAnomalies(projectRoot, task, workers, auditEvents, failures);
  const silent = detectSilentAnomalies(projectRoot, task, workers, auditEvents);
  const anomalies = explicit.anomalies.concat(silent);
  const cosignWarning = explicit.cosignStreak >= 2 ? '校验格式疑似模板问题：cosign_text_invalid 已连续出现 ' + explicit.cosignStreak + ' 次，请检查任务包输出格式模板' : null;

  // 缺失 stdout 路径补齐（事件人话要求附相对路径）
  for (const a of anomalies) {
    if ((!a.stdout_log || a.stdout_log === '不可得') && a.wake_id && a.wake_id !== '不可得') {
      const w = findWorkerByWake(workers, a.wake_id, null);
      if (w) a.stdout_log = stdoutRelFor(projectRoot, w);
    }
  }

  // 最近事件：audit 最后 5 条 + 关键异常 + WAKE 人工推断
  const recent = [];
  const tail = auditEvents.slice(-5);
  for (const e of tail) {
    const anomaly = anomalies.find((a) => a.wake_id && a.wake_id === (e.wake_id || '') && a.type_code && ['cosign_invalid', 'report_rejected', 'report_superseded', 'worker_event_consumed_failed'].includes(a.type_code));
    recent.push({
      seq: e.seq === undefined ? null : e.seq, ts: e.ts || null, event: e.event || '未知',
      human: anomaly ? anomaly.human : eventHuman(e), severity: eventSeverity(e),
      wake_id: e.wake_id || extractWakeIdFromText(e.reason) || extractWakeIdFromText(e.note) || null
    });
  }
  for (const a of anomalies) {
    if (!recent.some((r) => r.event === 'silent_not_landed' && r.wake_id === a.wake_id) && a.type === 'silent_not_landed') {
      recent.push({ seq: null, ts: null, event: 'silent_not_landed', human: a.human, severity: 'orange', wake_id: a.wake_id });
    }
    if (a.type_code && a.type_code !== 'silent_not_landed' && !recent.some((r) => r.wake_id === a.wake_id && r.severity === 'orange' && r.human === a.human)) {
      recent.push({ seq: null, ts: null, event: a.type, human: a.human, severity: 'orange', wake_id: a.wake_id });
    }
  }
  // WAKE 已接但无 dispatch → 人工递卡/人工补写（推断）
  const dispatchWakeIds = new Set(auditEvents.filter((e) => e.event === 'dispatch' && e.wake_id).map((e) => e.wake_id));
  const dispatchLineNos = new Set(auditEvents.filter((e) => e.event === 'dispatch' && e.line_no !== undefined && e.line_no !== null).map((e) => Number(e.line_no)));
  const manualInferences = [];
  for (const r of rows) {
    if (r.state !== '已接') continue;
    const wid = extractWakeIdFromText(r.note) || extractWakeIdFromText(r.raw);
    const hasDispatch = wid ? dispatchWakeIds.has(wid) : dispatchLineNos.has(Number(r.lineNo));
    if (!hasDispatch) {
      const widLabel = wid || ('WAKE-L' + r.lineNo + '（无 wake_id）');
      const human = 'WAKE L' + r.lineNo + ' 已接但无 dispatch 记录 → 人工递卡/人工补写（推断）；依据：WAKE L' + r.lineNo + ' + audit 无对应 dispatch（wake_id=' + widLabel + '）';
      manualInferences.push({ lineNo: r.lineNo, wake_id: widLabel, human });
      recent.push({ seq: null, ts: r.time || null, event: 'inferred_manual', human, severity: 'info', wake_id: widLabel });
    }
  }
  recent.sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
  const manualRecent = recent.filter((r) => r.event === 'inferred_manual');
  const recent5 = (manualRecent.length ? manualRecent.slice(0, 2).concat(recent.filter((r) => r.event !== 'inferred_manual')) : recent).slice(0, 5);

  // 源冲突 / 异常提示
  const conflicts = [];
  const nonTerminalRows = rows.filter((r) => !sc.isTerminal(r.state));
  if (status.phase === '已归档' && nonTerminalRows.length) conflicts.push('异常提示：STATUS 阶段为已归档，但 WAKE 仍有非终态行（L' + nonTerminalRows.map((r) => r.lineNo).join(',L') + '）');
  const activeAiWakes = Object.values(aiWakes).filter((w) => !st.isTerminalWake(w.state));
  if (status.phase === '已归档' && activeAiWakes.length) conflicts.push('异常提示：STATUS 阶段为已归档，但 ai-state 仍有非终态 worker（' + activeAiWakes.map((w) => w.wake_id).join('、') + '）');
  if (aiError) conflicts.push('ai-state 读取异常：' + redact(aiError, 120));
  if (statusError) conflicts.push('STATUS 读取异常：' + redact(statusError, 120));
  if ((status.phase === '待评审' || status.phase === '待会签') && /评审方\([^)]*\)/.test(String(status.waiting || '')) === false && status.waiting && /施工|提案/.test(String(status.waiting))) {
    conflicts.push('异常提示：阶段=待评审/待会签 但等谁=' + status.waiting + '（与固定角色矛盾，原文展示不改旧状态）');
  }

  // F3：WAKE 过期与评审报告（03）缺失的人话提示（118 三处异常：report_superseded / 03 缺失 / WAKE 过期）
  const expiredWakes = rows.filter((r) => r.state === '过期').map((r) => ({
    line_no: r.lineNo, target: r.target, reason: r.reason, basis: r.basis || r.time || null,
    human: 'WAKE L' + r.lineNo + ' 已过期：目标=' + r.target + '，事由=' + r.reason + '（依据 ' + (r.basis || r.time || '未知') + '；不执行，需重写新行）'
  }));
  const missingReports = [];
  if (itemDir) {
    for (const r of rows) {
      if (r.reason !== '评审' || r.state !== '已接') continue;
      const m = /评审方\(([^,，)]+)\)/.exec(String(r.target || ''));
      if (!m) continue;
      const ag = m[1].trim();
      const fname = '03-评审-' + ag + '.md';
      if (!fs.existsSync(path.join(itemDir, fname))) {
        missingReports.push({
          file: fname, agent: ag, line_no: r.lineNo,
          human: '评审报告 03 缺失：WAKE L' + r.lineNo + ' 已接（评审方 ' + ag + '），但目录缺少 ' + fname + '（03 缺失，需补交或重派）'
        });
      }
    }
  }
  const wakeHints = [];
  for (const x of expiredWakes) wakeHints.push(x.human);
  for (const x of missingReports) wakeHints.push(x.human);
  if (wakeHints.length) {
    for (const hnt of wakeHints) conflicts.push('WAKE/报告提示：' + hnt);
  }

  // 任务整体卡住档位（红优先，其次橙色异常，不落绿）
  const levels = workerRecords.map((w) => w.stuck.level);
  const anyLostOrRed = workerRecords.some((w) => w.stuck.level === 'red' || w.is_lost) || rows.some((r) => r.state === '失败' && /worker_lost/.test(String(r.note || r.raw || '')));
  let stuck;
  if (anyLostOrRed) {
    const redW = workerRecords.find((w) => w.stuck.level === 'red' || w.is_lost);
    stuck = { level: 'red', label: '已中断（红）', basis: (redW ? redW.stuck.evidence : []).concat(redW ? ['失联 worker：' + redW.wake_id] : ['WAKE 存在 worker_lost 失败记录']), worker: redW ? redW.wake_id : null };
    if (redW && redW.stuck.level !== 'red') stuck.evidence = ['WAKE 标记失败 worker_lost 且无 event，进程确认不在', 'wake_id=' + redW.wake_id, 'stdout.log=' + (redW.stdout_log || '不可得')];
  } else if (anomalies.length) {
    const primary = anomalies.find((a) => a.type_code === 'partial_landed') || anomalies.find((a) => a.type_code === 'uncertain') || anomalies[0];
    stuck = { level: 'orange', label: primary.type_code === 'partial_landed' ? '结果被拒 / 未落盘 · 部分落盘 / 需复核' : (primary.type_code === 'uncertain' ? '结果被拒 / 未落盘 · 疑似未落盘 / 未证实' : '结果被拒 / 未落盘'), basis: anomalies.map((a) => a.human), worker: primary.wake_id || null };
  } else if (levels.includes('yellow')) {
    const yw = workerRecords.find((w) => w.stuck.level === 'yellow');
    stuck = { level: 'yellow', label: '活着但长期无回复（黄）', basis: yw.stuck.evidence, worker: yw.wake_id };
  } else if (levels.includes('confirm')) {
    const cw = workerRecords.find((w) => w.stuck.level === 'confirm');
    stuck = { level: 'confirm', label: '已中断待确认（不落绿）', basis: cw.stuck.evidence, worker: cw.wake_id };
  } else if (levels.includes('green')) {
    const gw = workerRecords.find((w) => w.stuck.level === 'green');
    stuck = { level: 'green', label: '正常（绿）', basis: gw.stuck.evidence, worker: gw.wake_id };
  } else if (levels.includes('unknown') || activeAiWakes.length) {
    stuck = { level: 'unknown', label: '未知（不标红/不标死）', basis: ['存在无法判定身份的 worker/ai-state'], worker: null };
  } else if (status.phase === '已归档') {
    stuck = { level: 'idle', label: '已归档（无活动 worker）', basis: ['STATUS=' + (status.phase || '未知') + '；worker 均已结束'], worker: null };
  } else {
    stuck = { level: 'idle', label: '当前无运行中 worker', basis: ['STATUS=' + (status.phase || '未知') + '；等谁=' + (status.waiting || '未知')], worker: null };
  }

  // 最近事件需要包含卡住依据：若结果异常必须把人话同时放进「最近事件」与「卡住依据」
  // (stuck.basis 对 orange 已包含 anomalies 的人话；recent 已包含 anomaly 人话)

  const needUser = /待拍板|待用户|暂停/.test(String(status.phase || '')) || /用户/.test(String(status.waiting || '')) || rows.some((r) => r.state === '待用户');
  let attention = [];
  if (needUser) attention.push('需要你处理：' + (status.phase || '待用户') + ' / ' + (status.waiting || '等用户'));
  if (stuck.level === 'red') attention.push('任务已中断，可在看板点「中断重派」：' + (stuck.worker || ''));
  if (stuck.level === 'orange') attention.push('结果被拒/未落盘：可选重跑或人工补录（' + anomalies[0].type_code + '）');
  if (stuck.level === 'confirm') attention.push('已中断待确认：不落绿，请复核（' + (stuck.worker || '') + '）');
  if (cosignWarning) attention.push(cosignWarning);

  const pendingWakeRows = rows.filter((r) => !sc.isTerminal(r.state));
  const redispatchAvailable = stuck.level === 'red';
  const redispatchCandidate = (() => {
    if (!redispatchAvailable) return null;
    const redW = workerRecords.find((w) => w.stuck.level === 'red' || w.is_lost);
    let row = null;
    if (redW) row = rows.find((r) => (extractWakeIdFromText(r.note) || extractWakeIdFromText(r.raw)) === redW.wake_id) || null;
    if (!row) row = rows.find((r) => r.state === '失败') || null;
    if (!row) row = rows.filter((r) => !sc.isTerminal(r.state)).slice().reverse().find((r) => r.state === '待接' || r.state === '派发中') || null;
    return {
      wake_id: (redW && redW.wake_id) || (row ? (extractWakeIdFromText(row.note) || extractWakeIdFromText(row.raw) || null) : null),
      target: row ? row.target : (redW ? ('评审方(' + redW.agent + ')') : '未知'),
      reason: row ? row.reason : '评审',
      line_no: row ? row.lineNo : null,
      agent: redW ? redW.agent : null
    };
  })();

  return {
    item_no: task.itemNo, item_label: task.itemLabel, title: task.title,
    dir: task.dirRel || ('dialogue/' + (task.dirName || (pad2(task.itemNo) + '-' + task.title))),
    phase: status.phase || '未知（STATUS.md 缺失）', waiting: status.waiting || '未知', status_basis: status.basis || '不可得',
    status_hash: status.hash || null,
    ai_version: ai.version || 0, ai_updated_at: ai.updated_at || null,
    running: workerRecords,
    workers: workerRecords,
    wakes: rows.slice(-30).map((r) => ({ line_no: r.lineNo, time: r.time, target: r.target, reason: r.reason, state: r.state, basis: r.basis, wake_id: extractWakeIdFromText(r.note) || extractWakeIdFromText(r.raw) || null })),
    pending_wake_count: pendingWakeRows.length,
    stuck,
    result_anomalies: anomalies,
    result_banner: anomalies.length ? (anomalies.some((a) => a.type_code === 'partial_landed') ? '结果被拒 / 未落盘 · 部分落盘 / 需复核' : (anomalies.some((a) => a.type_code === 'uncertain') ? '结果被拒 / 未落盘 · 疑似未落盘 / 未证实' : '结果被拒 / 未落盘')) : null,
    cosign_warning: cosignWarning,
    recent_events: recent5,
    manual_inferences: manualInferences,
    conflict_notes: conflicts,
    expired_wakes: expiredWakes,
    missing_reports: missingReports,
    wake_hints: wakeHints,
    need_user: needUser,
    attention,
    next_step: attention.length ? attention[0] : (stuck.level === 'green' ? '无需操作，继续运行' : '暂无需要用户处理的明确事项（依据不可得时不猜测）'),
    redispatch: { available: redispatchAvailable, candidate: redispatchCandidate, label: redispatchAvailable ? '中断重派' : '不开放重派按钮' },
    redispatch_candidate: redispatchCandidate,
    sources: {
      status: task.dirRel ? task.dirRel + '/STATUS.md' : 'MISSING',
      wake: 'dialogue/WAKE.md', ai_state: task.dirRel ? task.dirRel + '/outbox/ai-state.json' : 'MISSING',
      audit: task.dirRel ? task.dirRel + '/outbox/audit.jsonl' : 'MISSING',
      failures: task.dirRel ? task.dirRel + '/outbox/failures.jsonl' : 'MISSING',
      workers: workers.map((w) => task.dirRel + '/outbox/workers/' + w.dirName)
    }
  };
}

function buildStatusSnapshot(projectRoot, opts) {
  const o = opts || {};
  const now = nowMsFrom(o);
  const th = thresholds(projectRoot, o);
  const disc = discoverActiveTasks(projectRoot, o);
  if (disc.error) return { __error: disc };
  const tasks = disc.tasks;
  const identityOpts = o.identityOpts || {};
  let checkIdentity = o.checkIdentity;
  if (!checkIdentity) {
    checkIdentity = (pid, startedAt) => {
      if (identityOpts.aliveOverride !== undefined) {
        // 仅测试用注入：统一覆盖存活判定
        return { alive: identityOpts.aliveOverride, reason: identityOpts.reason || 'injected' };
      }
      return st.checkProcessIdentity(pid, startedAt, identityOpts);
    };
  }
  const ctx = { now, thresholds: th, checkIdentity };
  const before = computeReadonlyHashes(projectRoot, tasks);
  const taskViews = tasks.map((t) => buildTaskView(projectRoot, t, ctx));

  // 陈旧提示：存在非终态 worker 且距上次生成时间 > staleHintMs
  const oldMeta = readProjectionMeta(projectRoot);
  const lastGeneratedMs = oldMeta.generated_at ? Date.parse(oldMeta.generated_at) : NaN;
  const hasNonTerminalWorker = taskViews.some((tv) => (tv.workers || []).some((w) => !w.has_event && !['完成', '已交'].includes(w.state)));
  const staleWarning = hasNonTerminalWorker && Number.isFinite(lastGeneratedMs) && (now - lastGeneratedMs > th.staleHintMs);
  const attention = [];
  for (const tv of taskViews) for (const a of tv.attention || []) attention.push({ item_no: tv.item_no, item_label: tv.item_label, text: a });

  // 汇总
  const counts = { total: taskViews.length, red: 0, orange: 0, yellow: 0, green: 0, confirm: 0, unknown: 0, idle: 0 };
  for (const tv of taskViews) { const lv = tv.stuck.level; if (counts[lv] !== undefined) counts[lv]++; }
  const scopeFiles = readonlyFileList(projectRoot, tasks);
  const inputFiles = [];
  inputFiles.push('dialogue/INDEX.md');
  for (const t of tasks) {
    if (!t.dirRel) continue;
    for (const r of ['STATUS.md', 'outbox/ai-state.json', 'outbox/audit.jsonl', 'outbox/failures.jsonl']) inputFiles.push(t.dirRel + '/' + r);
    const wd = path.join(t.itemDir, 'outbox', 'workers');
    try {
      for (const ent of fs.readdirSync(wd, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        for (const f of ['started.json', 'heartbeat.json', 'event.json', 'stdout.log']) {
          const fp = path.join(wd, ent.name, f);
          if (fs.existsSync(fp)) inputFiles.push(posixRel(projectRoot, fp));
        }
      }
    } catch (_) {}
  }
  const snapshot = {
    schema: SCHEMA,
    generated_at: iso(now),
    generated_at_local: new Date(now).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }),
    generation: oldMeta.generation || 0,
    thresholds: th,
    stale_hint: { applicable: hasNonTerminalWorker, warning: !!staleWarning, message: staleWarning ? '看板数据可能陈旧：请运行 status.js 或让任意 AI 查询' : null, last_generated_at: oldMeta.generated_at || null },
    scope: {
      mode: disc.scopeMode,
      index_missing_fallback: disc.scopeMode === 'index_missing_fallback',
      active_count: tasks.length,
      tasks: tasks.map((t) => ({ item_no: t.itemNo, item_label: t.itemLabel, dir: t.dirRel || ('dialogue/' + (t.dirName || '')), title: t.title, exists: t.exists })),
      authority_files: scopeFiles,
      input_files: Array.from(new Set(inputFiles)).sort(),
      excluded: ['dialogue/USER_STATUS.md', 'dialogue/dashboard.html', 'dialogue/.scheduler/board-render.log', 'dialogue/.scheduler/board.lock', '<unique-temp-files>']
    },
    no_active_tasks: taskViews.length === 0,
    summary: counts,
    top_attention: attention,
    tasks: taskViews,
    readonly: { hashes: before, verified: true },
    daemon: o.daemonStatus || null
  };
  return snapshot;
}

// ---------------- 投影元数据 / 锁 / 原子写 ----------------
function readProjectionMeta(projectRoot) {
  const files = ['USER_STATUS.md', 'dashboard.html'].map((n) => path.join(projectRoot, 'dialogue', n));
  let gen = 0;
  let generatedAt = null;
  let sigParts = [];
  let mtimeMs = 0;
  for (const f of files) {
    if (!fs.existsSync(f)) { sigParts.push('MISSING'); continue; }
    let stt = null;
    try { stt = fs.statSync(f); mtimeMs = Math.max(mtimeMs, stt.mtimeMs); } catch (_) {}
    let txt = '';
    try { txt = fs.readFileSync(f, 'utf8'); } catch (_) {}
    const idx = txt.indexOf(META_PREFIX);
    if (idx >= 0) {
      const end = txt.indexOf(META_SUFFIX, idx + META_PREFIX.length);
      const raw = end >= 0 ? txt.slice(idx + META_PREFIX.length, end) : '';
      try {
        const j = JSON.parse(raw);
        if (Number.isFinite(Number(j.generation))) gen = Math.max(gen, Number(j.generation));
        if (j.generated_at && (!generatedAt || j.generated_at > generatedAt)) generatedAt = j.generated_at;
        sigParts.push(JSON.stringify({ g: j.generation, at: j.generated_at }));
      } catch (_) { sigParts.push('badmeta'); }
    } else sigParts.push('nometa');
  }
  return { generation: gen, generated_at: generatedAt, signature: sigParts.join('|'), mtimeMs: mtimeMs || null };
}
function schedulerDir(projectRoot) { return path.join(projectRoot, 'dialogue', '.scheduler'); }
function boardLockPath(projectRoot) { return path.join(schedulerDir(projectRoot), 'board.lock'); }
function appendRenderLog(projectRoot, entry) {
  try {
    ensureDir(schedulerDir(projectRoot));
    const rec = Object.assign({ ts: new Date().toISOString() }, entry || {});
    fs.appendFileSync(path.join(schedulerDir(projectRoot), 'board-render.log'), JSON.stringify(rec) + '\n', 'utf8');
  } catch (_) {}
}
function acquireBoardLock(projectRoot, now, staleMs) {
  const lockPath = boardLockPath(projectRoot);
  ensureDir(path.dirname(lockPath));
  let processStart = null;
  try { processStart = st.getProcessStartTime(process.pid); } catch (_) {}
  const token = crypto.randomBytes(12).toString('hex');
  const payload = { pid: process.pid, process_start: processStart || null, token, time: now || Date.now(), started_at: iso(now || Date.now()) };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, JSON.stringify(payload));
      fs.closeSync(fd);
      return { ok: true, token, lockPath, payload, tookOverStale: attempt > 0 };
    } catch (e) {
      if (e.code !== 'EEXIST') return { ok: false, error: 'lock_io_error:' + e.message };
      let info = null;
      try { info = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (_) {}
      const age = info && Number.isFinite(Number(info.time)) ? (now || Date.now()) - Number(info.time) : Infinity;
      if (age > (staleMs || BOARD_LOCK_STALE_MS)) {
        appendRenderLog(projectRoot, { action: 'lock_takeover', stale_age_ms: age, stale_pid: info && info.pid, stale_token: info && info.token, new_token: token });
        try { fs.unlinkSync(lockPath); } catch (_) {}
        continue;
      }
      return { ok: false, error: 'lock_busy', holder: info };
    }
  }
  return { ok: false, error: 'lock_busy_after_takeover' };
}
function readBoardLock(projectRoot) {
  try { return JSON.parse(fs.readFileSync(boardLockPath(projectRoot), 'utf8')); } catch (_) { return null; }
}
function releaseBoardLock(projectRoot, token) {
  try {
    const cur = readBoardLock(projectRoot);
    if (cur && cur.token === token) fs.unlinkSync(boardLockPath(projectRoot));
    return cur && cur.token === token;
  } catch (_) { return false; }
}

// ---------------- 渲染 ----------------
function renderUserStatusMarkdown(snapshot, opts) {
  const o = opts || {};
  const secretaryByItem = o.secretaryByItem || {};
  const lines = [];
  const meta = JSON.stringify({ schema: snapshot.schema, generation: snapshot.generation, generated_at: snapshot.generated_at });
  lines.push(META_PREFIX + meta + META_SUFFIX);
  lines.push('# 秘书进度看板（USER_STATUS）');
  lines.push('');
  lines.push('- 生成时间（数据截至）：' + snapshot.generated_at + (snapshot.generated_at_local ? '（' + snapshot.generated_at_local + '）' : ''));
  lines.push('- 代际 generation：' + snapshot.generation);
  lines.push('- 范围：' + (snapshot.scope.index_missing_fallback ? 'INDEX 缺失/不可用 → 回退（index_missing_fallback）' : 'INDEX active / 单任务视图') + '；活跃任务 ' + snapshot.scope.active_count + ' 个');
  if (snapshot.stale_hint && snapshot.stale_hint.warning) lines.push('- ⚠ ' + snapshot.stale_hint.message);
  if (snapshot.daemon) lines.push('- 值班状态：' + (snapshot.daemon.summary || '不可得'));
  lines.push('');
  lines.push('## 需要你处理');
  if (!snapshot.top_attention.length) lines.push('- 当前无需要用户处理的事项');
  else for (const a of snapshot.top_attention) lines.push('- ' + a.item_label + '：' + a.text);
  lines.push('');
  if (snapshot.no_active_tasks) {
    lines.push('当前没有活跃任务。');
  } else {
    lines.push('## 全部任务进度');
    for (const t of snapshot.tasks) {
      lines.push('');
      lines.push('### ' + t.item_label + ' · ' + t.title);
      lines.push('- 阶段：' + t.phase + '；等谁：' + t.waiting + '；STATUS 更新时间：' + t.status_basis);
      lines.push('- 卡住档位：**' + t.stuck.label + '**' + (t.result_banner ? '；结果档：**' + t.result_banner + '**' : ''));
      if (t.phase === '待拍板' || t.need_user) lines.push('- 待拍板/需要你：是（阶段=' + t.phase + '，等谁=' + t.waiting + '）');
      if (t.running && t.running.length) {
        lines.push('- 正在跑/最近 worker：');
        for (const w of t.running) {
          const ev = w.stuck && (w.stuck.level === 'done') ? '已交' : (w.has_event ? '有事件' : '无 event');
          lines.push('  - ' + w.who + '（wake_id=' + w.wake_id + '，' + w.stuck.label + '；进程=' + w.process.label + '；开始=' + (w.started_at || '未知') + '；最后心跳=' + (w.last_heartbeat_at || '未知') + '；PID=' + (w.pid || '未知') + '；' + ev + '）');
        }
      } else {
        lines.push('- 正在跑谁：无运行中 worker（未知一律写未知，不猜测）');
      }
      lines.push('- 卡住依据：');
      for (const b of (t.stuck.basis || []).slice(0, 12)) lines.push('  - ' + b);
      if (t.result_banner) {
        lines.push('- 结果被拒 / 未落盘：**' + t.result_banner + '**（橙色档，不落绿）');
        for (const a of t.result_anomalies) {
          lines.push('  - ' + a.human);
          lines.push('    - 动作：' + a.actions.map((x) => x.label).join('；'));
        }
        if (t.cosign_warning) lines.push('- ⚠ ' + t.cosign_warning);
      }
      lines.push('- 最近事件：');
      if (!t.recent_events.length) lines.push('  - （无事件记录）');
      else for (const e of t.recent_events) lines.push('  - ' + (e.ts ? ('[' + e.ts + '] ') : '') + e.human);
      if (t.wake_hints && t.wake_hints.length) {
        lines.push('- WAKE/报告提示（人话）：');
        for (const hnt of t.wake_hints) lines.push('  - ' + hnt);
      }
      if (t.conflict_notes.length) for (const c of t.conflict_notes) lines.push('- ' + c);
      lines.push('- 下一步：' + t.next_step);
      lines.push('- 中断重派按钮：' + (t.redispatch.available ? '可用（仅红/失联；服务端会现场重算；需确认）' : '不可用（' + t.redispatch.label + '）'));
      const sec = secretaryByItem[String(t.item_no)];
      if (sec) {
        lines.push('- 秘书既有口径（复用 relay/secretary.js）：' + (sec.error ? ('生成失败：' + sec.error) : (sec.user_report || '见 buildSecretaryLatest')));
        if (sec.md) for (const sl of String(sec.md).split('\n').slice(1, 1 + 40)) if (sl.trim()) lines.push('  ' + sl);
      }
    }
  }
  lines.push('');
  lines.push('## 只读范围（5 类权威文件 SHA-256）');
  for (const [k, v] of Object.entries(snapshot.readonly.hashes || {})) lines.push('- `' + k + '`：' + v);
  lines.push('');
  lines.push('> 本文件由 relay/status.js 生成，只读输入，禁止手改；生成路径不写 STATUS.md / WAKE.md / ai-state.json / audit.jsonl / failures.jsonl。');
  return lines.join('\n') + '\n';
}

function levelClass(level) {
  return { red: 'lvl-red', orange: 'lvl-orange', yellow: 'lvl-yellow', green: 'lvl-green', confirm: 'lvl-confirm', unknown: 'lvl-unknown', idle: 'lvl-idle', neutral: 'lvl-idle', done: 'lvl-done' }[level] || 'lvl-idle';
}
function renderDashboardHtml(snapshot, opts) {
  const o = opts || {};
  const secretaryByItem = o.secretaryByItem || {};
  const interactive = o.interactive !== false; // 静态 dashboard 也可带按钮（POST 仅工作台来源可用）
  const itemMode = snapshot.scope && snapshot.scope.mode === 'item';
  const allTasks = snapshot.tasks || [];
  const visibleTasks = itemMode ? allTasks : allTasks.filter((t) => t.phase !== '已归档');
  const hiddenTasks = itemMode ? [] : allTasks.filter((t) => t.phase === '已归档');
  const visibleIds = new Set(visibleTasks.map((t) => String(t.item_no)));
  const visibleAttention = (snapshot.top_attention || []).filter((a) => visibleIds.has(String(a.item_no)));
  const hiddenFlagged = hiddenTasks.filter((t) => (t.attention && t.attention.length) || t.result_banner || t.stuck.level === 'red' || t.stuck.level === 'orange');
  const meta = JSON.stringify({ schema: snapshot.schema, generation: snapshot.generation, generated_at: snapshot.generated_at });
  const h = [];
  h.push('<!DOCTYPE html>');
  h.push('<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">');
  h.push('<title>秘书进度看板</title>');
  h.push(META_PREFIX + meta.replace(/</g, '\\u003c') + META_SUFFIX);
  h.push('<style>');
  h.push('body{font-family:-apple-system,"Microsoft YaHei",sans-serif;margin:0;background:#f6f7f9;color:#1f2328;line-height:1.6;padding:18px 22px 40px}');
  h.push('h1{font-size:22px;margin:0 0 6px}h2{font-size:17px;margin:22px 0 8px}.muted{color:#656d76;font-size:13px}');
  h.push('.top{background:#fff;border:1px solid #d0d7de;border-radius:10px;padding:14px 16px;margin-bottom:14px}');
  h.push('.alert{background:#fff3cd;border:1px solid #e0a800;border-radius:8px;padding:8px 12px;margin:8px 0;color:#7a4b00}');
  h.push('.alert-red{background:#ffebe9;border-color:#cf222e;color:#82071e}.alert-orange{background:#fff1e5;border-color:#d96c00;color:#8a3d00}');
  h.push('.card{background:#fff;border:1px solid #d0d7de;border-radius:10px;padding:14px 16px;margin:10px 0}[hidden]{display:none!important}');
  h.push('.card-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px}.card-head .task-toggle{margin-left:auto}.task-summary{margin-top:4px}');
  h.push('.badge{display:inline-block;padding:2px 8px;border-radius:12px;font-size:12px;font-weight:600;border:1px solid transparent;margin-right:6px}');
  h.push('.lvl-red{background:#ffebe9;color:#a40e26;border-color:#cf222e}.lvl-orange{background:#fff1e5;color:#9a4600;border-color:#d96c00}');
  h.push('.lvl-yellow{background:#fff8c5;color:#7d4e00;border-color:#d4a72c}.lvl-green{background:#dafbe1;color:#116329;border-color:#1a7f37}');
  h.push('.lvl-confirm{background:#fbefff;color:#6639ba;border-color:#8250df}.lvl-unknown{background:#eaeef2;color:#57606a;border-color:#8c959f}');
  h.push('.lvl-idle,.lvl-done{background:#eaeef2;color:#424a53;border-color:#afb8c1}');
  h.push('table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid #eaeef2;padding:6px 8px;text-align:left;vertical-align:top;word-break:break-word}');
  h.push('code{background:#eff1f3;padding:1px 5px;border-radius:4px;font-size:12px}.btn{cursor:pointer;border:1px solid #cf222e;background:#cf222e;color:#fff;border-radius:6px;padding:6px 12px;font-size:13px}');
  h.push('.btn[disabled]{opacity:.45;cursor:not-allowed;background:#8c959f;border-color:#8c959f}.btn-sec{border-color:#d0d7de;background:#fff;color:#24292f}');
  h.push('ul{margin:4px 0 4px 20px;padding:0}li{margin:2px 0}.kv{display:grid;grid-template-columns:90px 1fr;gap:4px 8px;font-size:13px}');
  h.push('</style></head><body>');
  h.push('<h1>秘书进度看板</h1>');
  h.push('<div class="top">');
  h.push('<div class="muted">数据截至（generated_at）：<b id="generatedAt">' + escHtml(snapshot.generated_at) + '</b> · generation <b id="generation">' + escHtml(snapshot.generation) + '</b> · 范围：' + escHtml(snapshot.scope.index_missing_fallback ? 'INDEX 回退（index_missing_fallback）' : snapshot.scope.mode) + ' · 活跃 ' + escHtml(snapshot.scope.active_count) + ' 个 · 可见 ' + escHtml(visibleTasks.length) + ' 个 · 已隐藏 ' + escHtml(hiddenTasks.length) + ' 个（已归档）</div>');
  if (hiddenFlagged.length) h.push('<div class="alert alert-orange">已隐藏 ' + escHtml(hiddenTasks.length) + ' 个已归档任务；其中 ' + escHtml(hiddenFlagged.length) + ' 个带待处理提醒或红/橙异常（可用 --item 查看）</div>');
  if (snapshot.stale_hint && snapshot.stale_hint.warning) h.push('<div class="alert">⚠ ' + escHtml(snapshot.stale_hint.message) + '</div>');
  if (snapshot.daemon) h.push('<div class="' + (snapshot.daemon.degraded ? 'alert alert-orange' : 'muted') + '">值班状态：' + escHtml(snapshot.daemon.summary || '不可得') + (snapshot.daemon.detail ? '；' + escHtml(snapshot.daemon.detail) : '') + '</div>');
  h.push('</div>');

  h.push('<h2>需要你处理</h2>');
  if (!visibleAttention.length) h.push('<div class="card muted">当前无需要用户处理的事项</div>');
  else {
    h.push('<div class="card"><ul>');
    for (const a of visibleAttention) h.push('<li><b>' + escHtml(a.item_label) + '</b>：' + escHtml(a.text) + '</li>');
    h.push('</ul></div>');
  }

  if (snapshot.no_active_tasks) {
    h.push('<div class="card"><b>当前没有活跃任务</b><div class="muted">已生成空态快照（generation ' + escHtml(snapshot.generation) + '），旧任务红字不会保留。</div></div>');
  } else if (!visibleTasks.length) {
    h.push('<div class="card"><b>当前没有显示中的活跃任务</b><div class="muted">已隐藏 ' + escHtml(hiddenTasks.length) + ' 个已归档任务。</div></div>');
  } else {
    h.push('<h2>全部任务</h2>');
    for (const t of visibleTasks) {
      h.push('<div class="card" data-item="' + escHtml(t.item_no) + '">');
      h.push('<div class="card-head"><span class="badge ' + levelClass(t.stuck.level) + '">' + escHtml(t.stuck.label) + '</span>');
      if (t.result_banner) h.push('<span class="badge lvl-orange">' + escHtml(t.result_banner) + '</span>');
      h.push('<b>' + escHtml(t.item_label) + ' · ' + escHtml(t.title) + '</b>');
      h.push('<button type="button" class="btn btn-sec task-toggle" data-toggle-task="' + escHtml(t.item_no) + '" aria-controls="task-body-' + escHtml(t.item_no) + '" aria-expanded="false" onclick="toggleTask(this)">展开详情</button></div>');
      h.push('<div class="muted task-summary">阶段 / 等谁：' + escHtml(t.phase) + ' / ' + escHtml(t.waiting) + '（STATUS 更新：' + escHtml(t.status_basis) + '）</div>');
      h.push('<div style="margin-top:8px">');
      const disabled = !t.redispatch.available || !interactive;
      h.push('<button type="button" class="btn" data-redispatch="' + escHtml(t.item_no) + '"' + (disabled ? ' disabled' : '') + ' onclick="redispatch(this)">' + escHtml(t.redispatch.available ? '中断重派' : '中断重派（不可用：' + t.redispatch.label + '）') + '</button>');
      h.push('<div class="muted" id="rd-msg-' + escHtml(t.item_no) + '" style="margin-top:4px"></div>');
      h.push('</div>');
      h.push('<div id="task-body-' + escHtml(t.item_no) + '" class="task-body" hidden>');
      h.push('<div class="kv" style="margin-top:8px">');
      h.push('<div class="muted">阶段 / 等谁</div><div>' + escHtml(t.phase) + ' / ' + escHtml(t.waiting) + '（STATUS 更新：' + escHtml(t.status_basis) + '）</div>');
      h.push('<div class="muted">待拍板</div><div>' + (t.need_user || /待拍板|待用户/.test(t.phase) ? '是（阶段=' + escHtml(t.phase) + '，等谁=' + escHtml(t.waiting) + '）' : '否') + '</div>');
      h.push('<div class="muted">谁在跑</div><div>');
      if (!t.running.length) h.push('无运行中 worker（无法判定写「未知」）');
      else {
        h.push('<table><tr><th>谁</th><th>wake_id</th><th>状态</th><th>进程</th><th>开始</th><th>最后心跳</th><th>PID</th><th>stdout</th></tr>');
        for (const w of t.running) {
          h.push('<tr><td>' + escHtml(w.who) + '</td><td><code>' + escHtml(w.wake_id) + '</code></td><td><span class="badge ' + levelClass(w.stuck.level) + '">' + escHtml(w.stuck.label) + '</span>' + (w.has_event ? '已有 event' : '无 event') + '</td><td>' + escHtml(w.process.label) + '（' + escHtml(w.process.reason) + '）</td><td>' + escHtml(w.started_at || '未知') + '</td><td>' + escHtml(w.last_heartbeat_at || '未知') + '</td><td>' + escHtml(w.pid || '未知') + '</td><td><code>' + escHtml(w.stdout_log || '不可得') + '</code></td></tr>');
        }
        h.push('</table>');
      }
      h.push('</div>');
      h.push('<div class="muted">卡住依据</div><div><ul>');
      for (const b of (t.stuck.basis || []).slice(0, 14)) h.push('<li>' + escHtml(b) + '</li>');
      h.push('</ul></div>');
      if (t.result_banner) {
        h.push('<div class="muted">结果被拒/未落盘</div><div><b>' + escHtml(t.result_banner) + '</b>（橙色档，不落绿）<ul>');
        for (const a of t.result_anomalies) {
          h.push('<li>' + escHtml(a.human) + ' <span class="muted">｜stdout：<code>' + escHtml(a.stdout_log || '不可得') + '</code></span>');
          h.push('<div class="muted">动作：' + escHtml(a.actions.map((x) => x.label).join('；')) + '</div>');
          h.push('<button type="button" class="btn btn-sec" data-copy="' + escHtml(a.stdout_log || '') + '" onclick="copyPath(this)">复制 stdout 路径</button>');
          h.push(' <span class="muted">补录仅由汇总方人工确认执行；系统不自动写目标文件、不绕过 cosign</span></li>');
        }
        h.push('</ul>');
        if (t.cosign_warning) h.push('<div class="alert alert-orange">⚠ ' + escHtml(t.cosign_warning) + '</div>');
        h.push('</div>');
      }
      h.push('<div class="muted">最近事件</div><div><ul>');
      if (!t.recent_events.length) h.push('<li class="muted">（无事件记录）</li>');
      else for (const e of t.recent_events) h.push('<li>' + (e.ts ? '<span class="muted">[' + escHtml(e.ts) + ']</span> ' : '') + escHtml(e.human) + '</li>');
      h.push('</ul></div>');
      if (t.wake_hints && t.wake_hints.length) h.push('<div class="muted">WAKE/报告提示</div><div><ul>' + t.wake_hints.map((x) => '<li>' + escHtml(x) + '</li>').join('') + '</ul></div>');
      const sec = secretaryByItem[String(t.item_no)];
      if (sec) {
        h.push('<div class="muted">秘书既有口径（复用 relay/secretary.js）</div><div>');
        if (sec.error) h.push('<div>生成失败：' + escHtml(sec.error) + '</div>');
        else {
          h.push('<div>' + escHtml(sec.user_report || '见 buildSecretaryLatest') + '</div>');
          if (sec.md) {
            const secLines = String(sec.md).split('\n').slice(1, 1 + 40).filter((sl) => sl.trim()).join('\n');
            if (secLines) h.push('<pre style="white-space:pre-wrap;font-size:12px;background:#f6f8fa;padding:8px;border-radius:6px;overflow:auto;max-height:260px;margin:6px 0 0">' + escHtml(secLines) + '</pre>');
          }
        }
        h.push('</div>');
      }
      if (t.conflict_notes.length) h.push('<div class="muted">源冲突</div><div><ul>' + t.conflict_notes.map((c) => '<li>' + escHtml(c) + '</li>').join('') + '</ul></div>');
      h.push('<div class="muted">下一步</div><div>' + escHtml(t.next_step) + '</div>');
      h.push('</div>');
      h.push('</div>');
      h.push('</div>');
    }
  }
  if (o.daemon && snapshot.daemon) {
    h.push('<h2>值班状态</h2><div class="card ' + (snapshot.daemon.degraded ? 'alert alert-orange' : '') + '">');
    h.push('<div>运行状态：' + escHtml(snapshot.daemon.summary || '不可得') + '</div>');
    if (snapshot.daemon.detail) h.push('<div class="muted">' + escHtml(snapshot.daemon.detail) + '</div>');
    h.push('</div>');
  } else if (snapshot.daemon) {
    h.push('<h2>值班状态</h2><div class="card ' + (snapshot.daemon.degraded ? 'alert alert-orange' : '') + '">');
    h.push('<div>' + escHtml(snapshot.daemon.summary || '不可得') + '</div><div class="muted">' + escHtml(snapshot.daemon.detail || '') + '</div></div>');
  }
  h.push('<h2>只读范围（5 类权威文件 SHA-256）</h2><div class="card"><table><tr><th>相对路径</th><th>SHA-256</th></tr>');
  for (const [k, v] of Object.entries(snapshot.readonly.hashes || {})) h.push('<tr><td><code>' + escHtml(k) + '</code></td><td><code>' + escHtml(v) + '</code></td></tr>');
  h.push('</table><div class="muted">生成路径只读输入；不写 STATUS.md / WAKE.md / ai-state.json / audit.jsonl / failures.jsonl；生成失败只写 stderr 与 board-render.log。</div></div>');
  h.push('<script>');
  h.push('function toggleTask(btn){var id=btn.getAttribute("aria-controls");var body=id?document.getElementById(id):null;var open=btn.getAttribute("aria-expanded")==="true";if(body){body.hidden=open;}btn.setAttribute("aria-expanded",open?"false":"true");btn.textContent=open?"展开详情":"收起详情";}');
  h.push('function copyPath(btn){var p=btn.getAttribute("data-copy")||"";if(navigator.clipboard&&p){navigator.clipboard.writeText(p).then(function(){btn.textContent="已复制";}).catch(function(){btn.textContent="请手动复制："+p;});}else{btn.textContent="请手动复制："+p;}}');
  h.push('function redispatch(btn){var item=btn.getAttribute("data-redispatch");var msg=document.getElementById("rd-msg-"+item);if(!confirm("确认对第 "+item+" 条执行中断重派？将走现有 entry.js 派发与闸门检查。")){return;}msg.textContent="正在请求服务端现场重算并派发…";btn.disabled=true;fetch("/progress-board/redispatch",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({item:item,confirm:true})}).then(function(r){return r.json().then(function(j){return {status:r.status,body:j};});}).then(function(x){var j=x.body||{};msg.textContent=(j.message||(j.ok?"已受理":"请求失败"))+"（HTTP "+x.status+"）";if(!j.ok&&x.status!==409){btn.disabled=false;}}).catch(function(e){msg.textContent="自动派发未成，需用户复制/重试（"+String(e && e.message || e)+"）";btn.disabled=false;});}');
  h.push('</script>');
  h.push('</body></html>');
  return h.join('\n') + '\n';
}

function renderHumanSummary(snapshot, opts) {
  const o = opts || {};
  const lines = [];
  lines.push('秘书进度看板 · ' + snapshot.generated_at + '（generation ' + snapshot.generation + '）');
  lines.push('范围：' + (snapshot.scope.index_missing_fallback ? 'index_missing_fallback（INDEX 缺失/不可用，已回退 WAKE+ai-state）' : snapshot.scope.mode) + '；活跃任务 ' + snapshot.scope.active_count + ' 个');
  if (snapshot.stale_hint && snapshot.stale_hint.warning) lines.push('⚠ ' + snapshot.stale_hint.message);
  if (snapshot.no_active_tasks) { lines.push('当前没有活跃任务'); lines.push('已生成空态快照：dialogue/USER_STATUS.md、dialogue/dashboard.html'); return lines.join('\n') + '\n'; }
  if (snapshot.top_attention.length) {
    lines.push('需要你处理：');
    for (const a of snapshot.top_attention) lines.push('- ' + a.item_label + '：' + a.text);
  } else lines.push('需要你处理：无');
  for (const t of snapshot.tasks) {
    lines.push('');
    lines.push('【' + t.item_label + ' ' + t.title + '】');
    lines.push('阶段：' + t.phase + '；等谁：' + t.waiting + '；STATUS 更新时间：' + t.status_basis);
    lines.push('卡住档位：' + t.stuck.label + (t.result_banner ? '；结果档：' + t.result_banner : ''));
    if (t.running.length) {
      for (const w of t.running) lines.push('- ' + w.who + ' | ' + w.wake_id + ' | ' + w.stuck.label + ' | ' + w.process.label + '(' + w.process.reason + ') | 心跳=' + (w.last_heartbeat_at || '未知') + ' | PID=' + (w.pid || '未知') + ' | ' + (w.has_event ? '已有 event' : '无 event'));
    } else lines.push('- 正在跑谁：无');
    lines.push('卡住依据：' + (t.stuck.basis || []).slice(0, 4).join('；'));
    if (t.result_banner) {
      lines.push('结果被拒/未落盘：' + t.result_banner);
      for (const a of t.result_anomalies) lines.push('  - ' + a.human);
      if (t.cosign_warning) lines.push('⚠ ' + t.cosign_warning);
    }
    if (t.recent_events.length) {
      lines.push('最近事件：');
      for (const e of t.recent_events.slice(0, 3)) lines.push('  - ' + e.human);
    }
    lines.push('下一步：' + t.next_step);
    lines.push('重派按钮：' + (t.redispatch.available ? '可用（红/失联）' : '不可用'));
  }
  lines.push('');
  lines.push('投影：dialogue/USER_STATUS.md ; dialogue/dashboard.html');
  return lines.join('\n') + '\n';
}

// ---------------- 生成投影（锁+generation+二次校验+失败隔离） ----------------
function generateProjections(projectRoot, opts) {
  const o = opts || {};
  const now = nowMsFrom(o);
  const th = thresholds(projectRoot, o);
  let lock = null;
  const tmps = [];
  try {
    const disc = discoverActiveTasks(projectRoot, o);
    if (disc.error) return { ok: false, usageError: true, error: disc.error, message: disc.message };
    const tasks = disc.tasks;
    const before = computeReadonlyHashes(projectRoot, tasks);
    const snapshot = buildStatusSnapshot(projectRoot, o);
    if (snapshot.__error) return { ok: false, usageError: true, error: snapshot.__error.error, message: snapshot.__error.message };
    snapshot.readonly.hashes = before;
    snapshot.readonly.verified = true;

    lock = acquireBoardLock(projectRoot, now, th.boardLockStaleMs);
    if (!lock.ok) throw new Error(lock.error || 'lock_busy');
    // 持锁后重新读取现有投影 generation/generated_at
    const meta = readProjectionMeta(projectRoot);
    const newGen = (meta.generation || 0) + 1;
    snapshot.generation = newGen;
    // F6：真正复用 relay/secretary.js 既有渲染口径（buildProgressMarkdown / buildSecretaryLatest / writeGeneratedViews）
    const secretaryByItem = {};
    for (const t of tasks) {
      if (!t.itemDir) continue;
      try {
        const sw = st.resolveSwitches({ master: true, generatedViews: true });
        secretary.writeGeneratedViews(projectRoot, t, { switches: sw, now });
        const secMd = secretary.buildProgressMarkdown(projectRoot, t, { now });
        const latest = secretary.buildSecretaryLatest(projectRoot, t, { now });
        secretaryByItem[t.itemNo] = { md: secMd, latest_md: latest.md, user_report: latest.json.user_report };
      } catch (e) {
        secretaryByItem[t.itemNo] = { error: redact(e && e.message || e, 160) };
      }
    }
    const md = renderUserStatusMarkdown(snapshot, { secretaryByItem });
    const html = (typeof o.renderDashboard === 'function' ? o.renderDashboard(snapshot, { secretaryByItem }) : renderDashboardHtml(snapshot, { secretaryByItem }));

    // 生成后（写入前）只读哈希全等
    const afterRender = computeReadonlyHashes(projectRoot, tasks);
    if (!hashesEqual(before, afterRender)) throw new Error('readonly_hash_changed_after_render');
    // 失败注入：渲染阶段抛错走 catch，不产生半截文件
    if (o._injectRenderError) throw new Error(o._injectRenderError === true ? 'injected_render_error' : String(o._injectRenderError));

    const mdPath = path.join(projectRoot, 'dialogue', 'USER_STATUS.md');
    const htmlPath = path.join(projectRoot, 'dialogue', 'dashboard.html');
    ensureDir(path.dirname(mdPath));
    const suffix = process.pid + '-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
    const tmpMd = mdPath + '.' + suffix + '.tmp';
    const tmpHtml = htmlPath + '.' + suffix + '.tmp';
    tmps.push(tmpMd, tmpHtml);
    fs.writeFileSync(tmpMd, md, 'utf8');
    fs.writeFileSync(tmpHtml, html, 'utf8');

    // 测试注入：模拟 temp 写入后、rename 前另一个写者接管（旧 generation 不能覆盖新快照）
    if (typeof o._beforeRenameHook === 'function') {
      try { o._beforeRenameHook({ projectRoot, token: lock.token, meta, newGen }); } catch (_) {}
    }
    // rename 前二次校验：锁 token + 重新读取投影 generation/generated_at（与持锁后首次比较值核对）
    const curLock = readBoardLock(projectRoot);
    if (!curLock || curLock.token !== lock.token) throw new Error('second_check_lock_token_lost');
    const meta2 = readProjectionMeta(projectRoot);
    if (Number(meta2.generation || 0) !== Number(meta.generation || 0) || String(meta2.generated_at || '') !== String(meta.generated_at || '') || Number(meta2.mtimeMs || 0) !== Number(meta.mtimeMs || 0)) {
      throw new Error('second_check_generation_changed');
    }
    // 原子替换（每个文件 rename 原子）
    fs.renameSync(tmpMd, mdPath);
    fs.renameSync(tmpHtml, htmlPath);
    tmps.length = 0;
    const afterWrite = computeReadonlyHashes(projectRoot, tasks);
    if (!hashesEqual(before, afterWrite)) throw new Error('readonly_hash_changed_after_write');
    snapshot.readonly.hashes = before;
    snapshot.readonly.verified = true;
    appendRenderLog(projectRoot, {
      action: 'generated', generation: newGen, generated_at: snapshot.generated_at,
      scope_mode: disc.scopeMode, tasks: tasks.map((t) => t.dirRel || t.itemNo),
      readonly_files: readonlyFileList(projectRoot, tasks),
      input_files_read: snapshot.scope.input_files,
      readonly_hashes_unchanged: true
    });
    releaseBoardLock(projectRoot, lock.token);
    lock = null;
    return { ok: true, generation: newGen, snapshot, files: { markdown: mdPath, html: htmlPath }, hashesUnchanged: true };
  } catch (e) {
    for (const t of tmps) { try { fs.unlinkSync(t); } catch (_) {} }
    if (lock && lock.token) releaseBoardLock(projectRoot, lock.token);
    // 失败隔离：stderr + board-render.log；不写 audit.jsonl；不产生半截文件
    try { process.stderr.write('[status] 生成失败：' + redact(e && e.message || e, 300) + '\n'); } catch (_) {}
    appendRenderLog(projectRoot, { action: 'failed', error: redact(e && e.message || e, 300), pending_tmp_cleaned: true });
    if (o.rethrow) throw e;
    return { ok: false, error: e && e.message || String(e) };
  }
}

// ---------------- 中断重派（显式写路径） ----------------
function logTaskAudit(task, event, data) {
  if (!task || !task.itemDir) return null;
  const outboxDir = path.join(task.itemDir, 'outbox');
  try {
    ensureDir(outboxDir);
    const auditObj = audit.createAudit(outboxDir);
    const seqBox = { n: secretary.maxAuditSeq(outboxDir) + 1 };
    return secretary.logEvent(outboxDir, auditObj, event, data, seqBox);
  } catch (_) { return null; }
}
function redispatchLockFile(projectRoot, itemNo) {
  return path.join(schedulerDir(projectRoot), 'redispatch-locks', 'item-' + pad2(itemNo) + '.json');
}
function readRedispatchLock(projectRoot, itemNo) {
  try { return JSON.parse(fs.readFileSync(redispatchLockFile(projectRoot, itemNo), 'utf8')); } catch (_) { return null; }
}
function acquireRedispatchLock(projectRoot, itemNo, data) {
  const file = redispatchLockFile(projectRoot, itemNo);
  ensureDir(path.dirname(file));
  try {
    const fd = fs.openSync(file, 'wx');
    fs.writeSync(fd, JSON.stringify(Object.assign({ time: Date.now(), started_at: iso(Date.now()) }, data || {})));
    fs.closeSync(fd);
    return { ok: true, file };
  } catch (e) { return { ok: false, error: 'lock_exists' }; }
}
function releaseRedispatchLock(projectRoot, itemNo) {
  try { fs.unlinkSync(redispatchLockFile(projectRoot, itemNo)); return true; } catch (_) { return false; }
}
function defaultEntryRunner(projectRoot, itemNo, opts) {
  const o = opts || {};
  const args = [path.join(__dirname, 'entry.js'), '--item', String(itemNo), '--project', projectRoot, '--max-steps', '1', '--json'];
  const r = cp.spawnSync(process.execPath, args, { cwd: projectRoot, encoding: 'utf8', timeout: o.timeoutMs || 60000, windowsHide: true });
  let parsed = null;
  const out = String(r.stdout || '').trim();
  if (out) {
    try { parsed = JSON.parse(out); } catch (_) {
      const last = out.split(/\r?\n/).reverse().find((l) => /^\{/.test(l.trim()));
      if (last) { try { parsed = JSON.parse(last); } catch (_) {} }
    }
  }
  return { code: r.status, stdout: out, stderr: String(r.stderr || ''), parsed, signal: r.signal || null, error: r.error ? String(r.error.message || r.error) : null };
}
function gateReasonHuman(reason) {
  const r = String(reason || '');
  if (/STOP/i.test(r)) return 'STOP 存在，已停止派发（闸门拦截）';
  if (/cooldown/i.test(r)) return '60 秒冷却中（闸门拦截）';
  if (/NEEDS_USER|待用户|PENDING_CONFLICT/i.test(r)) return '任务等待用户/存在冲突（NEEDS_USER 闸门拦截）';
  if (/safety|安全阀/i.test(r)) return '安全阀已触发（闸门拦截）';
  if (/ai_lock_busy/.test(r)) return '该 AI 正忙（ai_lock_busy），请稍后重试';
  if (/budget|预算|额度/.test(r)) return '预算/额度阻断（闸门拦截）';
  return '派发闸门拦截：' + redact(r || '未提供原因', 140);
}
function performRedispatch(projectRoot, payload, opts) {
  const o = opts || {};
  const body = payload || {};
  const rawItem = body.item !== undefined ? body.item : (body.task_no !== undefined ? body.task_no : body.item_no);
  const itemNo = itemDigits(rawItem);
  if (!itemNo || !/^\d{1,4}$/.test(String(rawItem === undefined ? '' : rawItem).trim())) {
    return { ok: false, status: 400, error: 'invalid_item', message: '缺少有效任务号' };
  }
  const confirmed = body.confirm === true || body.confirmed === true || body.__confirmed === true;
  if (!confirmed) {
    return { ok: false, status: 400, error: 'confirm_required', message: '中断重派需要先确认（confirm:true）' };
  }
  // 服务端强制现场重算（不信任前端状态）
  const snap = buildStatusSnapshot(projectRoot, { item: itemNo, now: o.now, identityOpts: o.identityOpts, checkIdentity: o.checkIdentity });
  if (snap.__error) return { ok: false, status: 404, error: snap.__error.error, message: snap.__error.message };
  const task = snap.tasks && snap.tasks[0];
  if (!task) return { ok: false, status: 404, error: 'item_not_found', message: '未找到任务 ' + itemNo };
  const dirInfo = listTaskDirs(projectRoot).find((d) => d.itemNo === itemNo) || null;
  const auditTask = dirInfo ? { itemDir: dirInfo.itemDir, dirName: dirInfo.dirName } : null;
  if (!task.redispatch.available || task.stuck.level !== 'red') {
    const reason = 'not_red:' + task.stuck.level + ':' + task.stuck.label;
    logTaskAudit(auditTask, 'redispatch_rejected', { item: itemNo, reason, source: 'progress-board', detail: '服务端现场重算后拒绝非红/失联任务的中断重派 POST' });
    return { ok: false, status: 409, error: 'not_red', message: '已拒绝：任务 ' + itemNo + ' 当前不是已中断（红）/失联状态（实际：' + task.stuck.label + '）', current: { level: task.stuck.level, label: task.stuck.label } };
  }
  // 幂等键：同一任务重派已受理未完成期间不重复派发
  const candidate = task.redispatch.candidate || {};
  const idemKey = 'redispatch:' + itemNo + ':' + (candidate.wake_id || 'task');
  const existingLock = readRedispatchLock(projectRoot, itemNo);
  if (existingLock && (Date.now() - Number(existingLock.time || 0)) < (o.redispatchLockTtlMs || REDISPATCH_LOCK_TTL_MS)) {
    return { ok: true, accepted: false, duplicate: true, status: 200, error: 'duplicate_inflight', message: '重派已受理，正在处理中，请勿重复点击（幂等键 ' + (existingLock.key || idemKey) + '）', wake_id: existingLock.wake_id || candidate.wake_id || null };
  }
  const lockRes = acquireRedispatchLock(projectRoot, itemNo, { key: idemKey, wake_id: candidate.wake_id || null, pid: process.pid });
  if (!lockRes.ok) {
    return { ok: true, accepted: false, duplicate: true, status: 200, error: 'duplicate_inflight', message: '重派已受理，正在处理中，请勿重复点击（幂等键 ' + idemKey + '）' };
  }

  // 复用现有 WAKE 写行纪律：若没有同键未终态 WAKE 行，新增一条待接派发行；历史行不改
  let newWake = null;
  try {
    const wakeFile = path.join(projectRoot, 'dialogue', 'WAKE.md');
    const wakeText = fs.existsSync(wakeFile) ? fs.readFileSync(wakeFile, 'utf8') : '';
    const rows = sc.parseWake(wakeText).filter((r) => r.ok && itemDigits(r.item) === itemNo);
    const target = candidate.target || '评审方(未知)';
    const reason = candidate.reason || '评审';
    const activeSame = rows.find((r) => r.target === target && r.reason === reason && !sc.isTerminal(r.state));
    if (!activeSame) {
      const prevCount = rows.filter((r) => r.target === target && r.reason === reason).length;
      const nowDate = new Date(o.now !== undefined ? o.now : Date.now());
      const pad = (n) => String(n).padStart(2, '0');
      const timeStr = nowDate.getFullYear() + '-' + pad(nowDate.getMonth() + 1) + '-' + pad(nowDate.getDate()) + ' ' + pad(nowDate.getHours()) + ':' + pad(nowDate.getMinutes()) + ':' + pad(nowDate.getSeconds());
      const rowSpec = {
        time: timeStr, target, reason, item: itemLabel(itemNo), state: '待接',
        basis: task.phase + ' / ' + task.status_basis,
        note: '第 ' + (prevCount + 1) + ' 次要求（看板中断重派）：' + (candidate.wake_id ? '原 wake_id=' + candidate.wake_id + '；' : '') + '由 /progress-board 显式重派触发，走 relay/entry.js 派发路径与闸门'
      };
      const router = require('./router');
      const add = router.addWakeRowIdempotent(wakeText, rowSpec, { relay: false, summary: '看板中断重派' });
      if (add && add.ok && add.added) {
        writeAtomic(wakeFile, add.text);
        newWake = { lineNo: add.lineNo || null, line: add.line || rowSpec };
      } else if (add && add.ok && add.updated) {
        writeAtomic(wakeFile, add.text);
        newWake = { lineNo: add.lineNo || null, deduped: true };
      }
    } else {
      newWake = { lineNo: activeSame.lineNo, existing_pending: true };
    }
  } catch (e) {
    releaseRedispatchLock(projectRoot, itemNo);
    logTaskAudit(auditTask, 'dispatch', { mode: 'redispatch', source: 'progress-board', item: itemNo, wake_id: candidate.wake_id || null, ok: false, error: 'wake_row_failed:' + e.message });
    return { ok: false, status: 500, error: 'wake_row_failed', message: '自动派发未成，需用户复制/重试（写 WAKE 派发行失败：' + redact(e.message, 120) + '）' };
  }

  let res;
  try {
    const runner = typeof o.entryRunner === 'function' ? o.entryRunner : defaultEntryRunner;
    res = runner(projectRoot, itemNo, { timeoutMs: o.timeoutMs });
  } catch (e) {
    res = { code: null, parsed: null, stdout: '', stderr: '', error: e && e.message || String(e) };
  }
  const parsed = res && res.parsed ? res.parsed : null;
  const reasonStr = String((parsed && (parsed.reason || parsed.error || (parsed.stopped && parsed.reason))) || res.error || '');
  const gateBlocked = /STOP_present|blocked_by_stop|cooldown|NEEDS_USER|PENDING_CONFLICT|safety|ai_lock_busy|budget_block|gate/i.test(reasonStr) || res.code === 20 || (parsed && parsed.stopped && /STOP|NEEDS_USER|cooldown|safety|budget|lock/i.test(reasonStr));
  const hasCards = !!(parsed && (parsed.cards && parsed.cards.length || parsed.card_generated || /card_generated_stop/.test(reasonStr)));
  const okish = !!(res && !res.error && ((parsed && (parsed.ok === true || hasCards)) || (res.code === 0 && !gateBlocked)));

  if (gateBlocked) {
    const human = gateReasonHuman(reasonStr);
    releaseRedispatchLock(projectRoot, itemNo);
    logTaskAudit(auditTask, 'dispatch', { mode: 'redispatch', source: 'progress-board', item: itemNo, wake_id: candidate.wake_id || null, ok: false, blocked: true, reason: reasonStr, human });
    return { ok: false, status: 409, blocked: true, error: /ai_lock_busy/.test(reasonStr) ? 'ai_lock_busy' : 'gate_blocked', message: human, detail: reasonStr, new_wake: newWake };
  }
  if (!okish) {
    releaseRedispatchLock(projectRoot, itemNo);
    const errText = redact(reasonStr || res.error || ('exit_code=' + (res && res.code)), 160);
    logTaskAudit(auditTask, 'dispatch', { mode: 'redispatch', source: 'progress-board', item: itemNo, wake_id: candidate.wake_id || null, ok: false, error: errText });
    return { ok: false, status: 502, error: 'dispatch_failed', message: '自动派发未成，需用户复制/重试（' + errText + '）', new_wake: newWake };
  }
  // 成功（或生成复制卡）：保留幂等锁，直到状态推进/超时；写 dispatch 口径 audit
  const dispatchedWakeId = (parsed && (parsed.wake_id || parsed.dispatched_wake_id)) || (parsed && parsed.result && parsed.result.wake_id) || null;
  const humanMsg = hasCards && !(parsed && parsed.wake_id) ? '已受理：已生成复制卡，请按卡片人工递送（或重试）；' + (res && res.parsed ? '' : '') : '已受理：已通过 relay/entry.js 派发（幂等键 ' + idemKey + '）';
  logTaskAudit(auditTask, 'dispatch', { mode: 'redispatch', source: 'progress-board', item: itemNo, wake_id: dispatchedWakeId || candidate.wake_id || null, original_wake_id: candidate.wake_id || null, ok: true, idempotency_key: idemKey, entry_exit_code: res ? res.code : null, card_generated: hasCards });
  // 更新幂等锁中的 wake_id
  try {
    const lf = redispatchLockFile(projectRoot, itemNo);
    const cur = JSON.parse(fs.readFileSync(lf, 'utf8'));
    cur.wake_id = dispatchedWakeId || cur.wake_id;
    cur.accepted_at = iso(Date.now());
    writeAtomic(lf, JSON.stringify(cur));
  } catch (_) {}
  return { ok: true, accepted: true, duplicate: false, status: 200, message: humanMsg, idempotency_key: idemKey, new_wake: newWake, wake_id: dispatchedWakeId || candidate.wake_id || null };
}

// 人工补录留痕入口：只能由显式人工动作调用（UI 确认/汇总方执行），渲染路径不调用
function writeManualPatchLog(projectRoot, entry, opts) {
  const o = opts || {};
  if (!o.confirmedByUser) return { ok: false, error: 'manual_action_required', message: '补录留痕只能由人工补录动作写入；渲染/查看路径只读' };
  const srcStdout = entry && entry.stdout_log ? String(entry.stdout_log) : '';
  if (!srcStdout) return { ok: false, error: 'stdout_source_required', message: '补录必须提供来源 stdout.log 相对路径' };
  const rec = {
    ts: iso(Date.now()), actor: o.actor || '人工', action: 'manual_patch', item: entry.item_no || entry.item || null,
    wake_id: entry.wake_id || null, source_stdout: srcStdout, target_file: entry.target_file || null,
    note: redact(entry.note || '人工逐字补录（来源 stdout 原文）', 300), confirmed_by_user: true
  };
  ensureDir(schedulerDir(projectRoot));
  fs.appendFileSync(path.join(schedulerDir(projectRoot), 'patch-log.jsonl'), JSON.stringify(rec) + '\n', 'utf8');
  return { ok: true, record: rec };
}

// ---------------- CLI ----------------
function parseArgs(argv) {
  const a = { project: null, item: null, json: false, open: false };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (s === '--json') a.json = true;
    else if (s === '--open') a.open = true;
    else if (s === '--item' || s === '--project') {
      const v = argv[i + 1];
      if (v === undefined || /^--/.test(v)) return { error: 'missing_value:' + s };
      if (s === '--item') a.item = v; else a.project = v;
      i++;
    } else if (/^--/.test(s)) return { error: 'unknown_option:' + s };
    else return { error: 'unexpected_arg:' + s };
  }
  return a;
}
function openLocal(absPath, opts) {
  const o = opts || {};
  try {
    if (typeof o.openFn === 'function') { o.openFn(absPath); return true; }
    if (process.platform === 'win32') cp.spawn('cmd', ['/c', 'start', '', absPath], { stdio: 'ignore', detached: true, windowsHide: true }).unref();
    else if (process.platform === 'darwin') cp.spawn('open', [absPath], { stdio: 'ignore', detached: true }).unref();
    else cp.spawn('xdg-open', [absPath], { stdio: 'ignore', detached: true }).unref();
    return true;
  } catch (_) { return false; }
}
async function main(argv) {
  const args = parseArgs(argv || []);
  if (args.error) {
    process.stderr.write('用法错误：' + args.error + '\n用法：node relay/status.js [--project <根>] [--item NN] [--json] [--open]\n');
    return 2;
  }
  const projectRoot = args.project ? path.resolve(args.project) : path.resolve(__dirname, '..');
  const o = {};
  if (args.item !== null) o.item = args.item;
  if (args.json && args.open) { /* allowed: --json output pure JSON, --open still opens after generate */ }
  // 不存在任务：退出码 2
  const disc = discoverActiveTasks(projectRoot, o.item !== undefined ? o : {});
  if (disc.error) {
    process.stderr.write((disc.error === 'item_not_found' || disc.error === 'invalid_item') ? ('未找到任务 ' + itemDigits(args.item !== null ? args.item : '')) + '\n' : (disc.message || disc.error) + '\n');
    return 2;
  }
  const res = generateProjections(projectRoot, o);
  if (!res.ok) {
    if (res.usageError) {
      process.stderr.write((res.error === 'item_not_found' || res.error === 'invalid_item' ? '未找到任务 ' + itemDigits(args.item !== null ? args.item : '') : (res.message || res.error)) + '\n');
      return 2;
    }
    return 1;
  }
  if (args.json) {
    // stdout 只输出纯 JSON；提示走 stderr
    if (res.snapshot.no_active_tasks) process.stderr.write('当前没有活跃任务（已生成空态快照）\n');
    process.stdout.write(JSON.stringify(res.snapshot, null, 2) + '\n');
  } else {
    const txt = args.item !== null ? renderHumanSummary(Object.assign({}, res.snapshot), { item: args.item }) : renderHumanSummary(res.snapshot);
    process.stdout.write(txt);
  }
  const htmlAbs = path.resolve(projectRoot, 'dialogue', 'dashboard.html');
  if (args.open) {
    process.stdout.write('看板绝对路径：' + htmlAbs + '\n');
    const ok = openLocal(htmlAbs, o);
    if (!ok) {
      process.stderr.write('自动打开失败，请手动打开绝对路径：' + htmlAbs + '\n');
      process.stdout.write(htmlAbs + '\n');
    }
  }
  return 0;
}

module.exports = {
  SCHEMA, META_PREFIX, META_SUFFIX,
  DEFAULT_STALE_HINT_MS, DEFAULT_HEARTBEAT_STALE_MS, DEFAULT_T3_MS, T3_NEAR_RATIO, BOARD_LOCK_STALE_MS,
  thresholds, discoverActiveTasks, parseIndex, readonlyFileList, computeReadonlyHashes, hashesEqual,
  extractStdoutFeatures, compareFeatures, analyzeSilentNotLanded, detectSilentAnomalies,
  buildStatusSnapshot, renderUserStatusMarkdown, renderDashboardHtml, renderHumanSummary,
  generateProjections, readProjectionMeta, acquireBoardLock, releaseBoardLock, readBoardLock, appendRenderLog,
  performRedispatch, writeManualPatchLog, redact, escHtml, parseArgs, main
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e) => {
    try { process.stderr.write('[status] 失败：' + redact(e && e.message || e, 300) + '\n'); } catch (_) {}
    process.exitCode = 1;
  });
}