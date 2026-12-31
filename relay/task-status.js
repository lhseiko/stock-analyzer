'use strict';
// relay/task-status.js — 第 148 条：统一任务状态清单（STATUS 为唯一阶段真源）
// 本模块只读各任务 STATUS.md，派生 dialogue/TASK_STATUS.md 与实时标准答案；任一刷新失败只返回错误，不抛出。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const audit = require('./audit');

const SCHEMA = 1;
const SNAPSHOT_REL = 'dialogue/TASK_STATUS.md';
const OFFICIAL_IN_PROGRESS = ['待提案', '待评审', '待汇总', '待会签', '待拍板', '待外审', '待执行', '待测试', '待验收'];
// 现盘 149 份 STATUS 的 `阶段：` 值中未出现这些别名；仅作防御性兼容，新写入仍必须使用协议官方阶段值。
const DEFENSIVE_ALIASES = ['待施工', '评审中', '汇总中', '施工中', '测试中', '验收中', '验收通过待归档'];
const CLOSED_PREFIXES = ['已归档', '已收口', '已关闭', '已取消'];
const CATEGORY_KEYS = ['in_progress', 'paused', 'unknown', 'closed'];

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function toText(buf) {
  return Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf == null ? '' : buf);
}

function stripBom(text) {
  return text && text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

function classifyPhase(phaseRaw) {
  const s = String(phaseRaw == null ? '' : phaseRaw).trim();
  if (!s || s === '无') return 'unknown';
  if (s.startsWith('暂停')) return 'paused';
  if (CLOSED_PREFIXES.some((p) => s.startsWith(p))) return 'closed';
  if (OFFICIAL_IN_PROGRESS.some((p) => s.startsWith(p))) return 'in_progress';
  if (DEFENSIVE_ALIASES.some((p) => s.startsWith(p))) return 'in_progress';
  return 'unknown';
}

function classifyLegacyStatus(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (s.includes('已归档')) return 'closed';
  if (s.includes('暂停')) return 'paused';
  return 'unknown';
}

function parseUpdated(text) {
  const re = /^更新时间：(.*)$/gm;
  const values = [];
  let m;
  while ((m = re.exec(text)) !== null) values.push(String(m[1] || '').trim());
  const valid = [];
  const invalid = [];
  let lastDate = null;
  for (const raw of values) {
    const fm = /(\d{4}-\d{2}-\d{2})[\sT]+(\d{1,2}):(\d{2})/.exec(raw);
    if (fm) {
      lastDate = fm[1];
      valid.push(lastDate + ' ' + String(fm[2]).padStart(2, '0') + ':' + fm[3]);
      continue;
    }
    const hm = /^(\d{1,2}):(\d{2})(?:\b|$)/.exec(raw);
    if (hm && lastDate) {
      valid.push(lastDate + ' ' + String(hm[1]).padStart(2, '0') + ':' + hm[2]);
      continue;
    }
    invalid.push(raw);
  }
  valid.sort();
  return {
    count: values.length,
    values,
    valid,
    invalid,
    updated: valid.length ? valid[valid.length - 1] : null
  };
}

function phaseHead(s) {
  const t = String(s == null ? '' : s).trim();
  if (!t) return '';
  const m = /^([^\s（(·\/—-]+)/.exec(t);
  return m ? m[1] : t;
}

function parseTaskStatus(projectRoot, dirName, opts) {
  const o = opts || {};
  const dialogueDir = path.join(path.resolve(projectRoot), 'dialogue');
  const dirPath = path.join(dialogueDir, dirName);
  const statusFile = path.join(dirPath, 'STATUS.md');
  const dirMatch = /^(\d+)-(.*)$/.exec(dirName);
  const dirNumber = dirMatch ? parseInt(dirMatch[1], 10) : null;
  const name = dirMatch ? dirMatch[2] : dirName;
  const anomalies = [];
  const base = { dir: dirName, dir_number: dirNumber, name };

  if (!fs.existsSync(statusFile)) {
    anomalies.push({
      type: 'missing_status', number: dirNumber, dir: dirName,
      detail: '任务目录缺少 STATUS.md，按状态待确认计数'
    });
    return {
      task: {
        number: dirNumber, dir: dirName, name, phase_raw: '', category: 'unknown',
        waiting: '未写明', updated: null, source_hash: null, missing_status: true,
        task_line_number: null, last_action: ''
      },
      anomalies
    };
  }

  const rawBuf = fs.readFileSync(statusFile);
  const rawHash = sha256(rawBuf);
  const text = stripBom(toText(rawBuf));

  // 任务号：优先 STATUS 行首 `任务：` 的编号，无则回退目录前缀。
  const taskLineM = /^任务：(.*)$/m.exec(text);
  const taskLine = taskLineM ? taskLineM[1].trim() : null;
  let number = null;
  let taskLineNumber = null;
  if (taskLineM && /^\s*(\d+)/.test(taskLine)) {
    taskLineNumber = parseInt(/^\s*(\d+)/.exec(taskLine)[1], 10);
    number = taskLineNumber;
    if (dirNumber !== null && taskLineNumber !== dirNumber) {
      anomalies.push({
        type: 'number_prefix_mismatch', number: taskLineNumber, dir: dirName,
        detail: '目录前缀为 ' + dirNumber + '，STATUS 的 `任务：` 行写明第 ' + taskLineNumber + ' 条；按 ' + taskLineNumber + ' 计数'
      });
    }
  } else {
    number = dirNumber;
    anomalies.push({
      type: 'missing_task_number', number: dirNumber, dir: dirName,
      detail: taskLineM ? '`任务：` 行无数字编号，回退目录前缀 ' + dirNumber : '缺行首 `任务：` 行，回退目录前缀 ' + dirNumber
    });
  }

  // 状态：首选行首 `阶段：`；缺失时兼容旧式 `- 状态：**…**`。
  const phaseM = /^阶段：(.*)$/m.exec(text);
  let phaseRaw = '';
  let legacy = false;
  let category = 'unknown';
  if (phaseM) {
    phaseRaw = String(phaseM[1] || '').trim();
    category = classifyPhase(phaseRaw);
    if (category === 'unknown') {
      anomalies.push({
        type: 'unrecognized_phase', number, dir: dirName,
        detail: '阶段值无法识别：' + (phaseRaw ? '`' + phaseRaw + '`' : '（空）')
      });
    }
  } else {
    const legM = /^\s*-\s*状态：\*\*(.+?)\*\*\s*$/m.exec(text);
    if (legM) {
      legacy = true;
      phaseRaw = legM[1].trim();
      category = classifyLegacyStatus(phaseRaw);
      anomalies.push({
        type: 'legacy_status', number, dir: dirName,
        detail: '旧式 `- 状态：**…**` 原文：' + phaseRaw + ' → ' + category
      });
    } else {
      anomalies.push({
        type: 'missing_phase', number, dir: dirName,
        detail: '缺行首 `阶段：` 且无旧式 `- 状态：**…**`，按状态待确认计数'
      });
    }
  }

  // 等谁 / 上一动作
  const waitM = /^等谁：(.*)$/m.exec(text);
  const waiting = waitM && String(waitM[1] || '').trim() ? String(waitM[1]).trim() : '未写明';
  const lastM = /^上一动作：(.*)$/m.exec(text);
  const lastAction = lastM ? String(lastM[1] || '').trim().slice(0, 160) : '';

  // 更新时间：收集全部行首 `更新时间：`，仅 HH:MM 继承此前最近一个完整日期，取全部候选中最新。
  const upd = parseUpdated(text);
  if (upd.count > 1) {
    anomalies.push({
      type: 'updated_multiple', number, dir: dirName,
      detail: '共 ' + upd.count + ' 条 `更新时间：`，首条 ' + (upd.values[0] || '') + '，取最新 ' + (upd.updated || '（无可解析）')
    });
  }
  if (!upd.updated) {
    anomalies.push({
      type: 'updated_invalid', number, dir: dirName,
      detail: upd.count ? '更新时间均不可解析：' + upd.values.join(' / ') : '缺行首 `更新时间：`'
    });
  }

  return {
    task: {
      number, dir: dirName, name,
      phase_raw: phaseRaw, category, waiting,
      updated: upd.updated, updated_raw: upd.values,
      source_hash: rawHash, missing_status: false, legacy_status: legacy,
      task_line_number: taskLineNumber, last_action: lastAction
    },
    anomalies
  };
}

function parseIndexRows(indexText) {
  const rows = [];
  const lines = String(indexText || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^\s*\|/.test(line)) continue;
    let t = line.trim();
    if (/^\|\s*-{2,}/.test(t)) continue;
    t = t.replace(/^\|/, '').replace(/\|$/, '');
    const cells = t.split('|').map((s) => s.trim());
    if (!cells.length) continue;
    if (cells[0] === '编号') continue;
    const number = parseInt(cells[0], 10);
    if (!Number.isFinite(number)) continue;
    rows.push({
      line_no: i + 1,
      number,
      phase: cells.length > 2 ? cells[2] : '',
      updated: cells.length > 3 ? cells[3] : '',
      status: cells.length ? String(cells[cells.length - 1] || '').toLowerCase() : ''
    });
  }
  return rows;
}

function auditIndex(dialogueDir, tasks) {
  const file = path.join(dialogueDir, 'INDEX.md');
  if (!fs.existsSync(file)) {
    return {
      exists: false, rows: 0, unique_numbers: 0, duplicates: [],
      missing: [], extra: [], mismatches: [], presence_148: false
    };
  }
  const rows = parseIndexRows(fs.readFileSync(file, 'utf8'));
  const byNum = new Map();
  for (const r of rows) {
    if (!byNum.has(r.number)) byNum.set(r.number, []);
    byNum.get(r.number).push(r);
  }
  const duplicates = [];
  for (const [num, rs] of byNum) {
    if (rs.length > 1) duplicates.push({ number: num, count: rs.length });
  }
  duplicates.sort((a, b) => a.number - b.number);
  const taskNums = new Set(tasks.map((t) => t.number));
  const indexNums = new Set(byNum.keys());
  const missing = [];
  for (const n of taskNums) if (!indexNums.has(n)) missing.push(n);
  missing.sort((a, b) => a - b);
  const extra = [];
  for (const n of indexNums) if (!taskNums.has(n)) extra.push(n);
  extra.sort((a, b) => a - b);

  const taskByNum = new Map();
  for (const t of tasks) if (!taskByNum.has(t.number)) taskByNum.set(t.number, t);
  const mismatches = [];
  for (const r of rows) {
    const t = taskByNum.get(r.number);
    if (!t) continue;
    const kinds = [];
    const idxArchived = r.status === 'archived';
    const stClosed = t.category === 'closed';
    if (idxArchived !== stClosed) kinds.push('archived');
    if (phaseHead(r.phase) !== phaseHead(t.phase_raw)) kinds.push('phase');
    if (kinds.length) {
      mismatches.push({
        number: r.number, dir: t.dir, kinds,
        index_phase: r.phase, index_status: r.status,
        status_phase: t.phase_raw, status_category: t.category
      });
    }
  }
  const presence148 = byNum.has(148);
  return {
    exists: true, rows: rows.length, unique_numbers: byNum.size,
    duplicates, missing, extra, mismatches, presence_148: presence148
  };
}

function buildTaskStatus(projectRoot, opts) {
  const o = opts || {};
  const root = path.resolve(projectRoot || path.join(__dirname, '..'));
  const dialogueDir = path.join(root, 'dialogue');
  const now = o.now instanceof Date ? o.now : (o.now ? new Date(o.now) : new Date());
  const generatedAt = o.generated_at || audit.nowIso(now);
  let names = [];
  if (fs.existsSync(dialogueDir)) {
    names = fs.readdirSync(dialogueDir).filter((d) => {
      if (!/^\d+-/.test(d)) return false;
      try { return fs.statSync(path.join(dialogueDir, d)).isDirectory(); } catch (_) { return false; }
    }).sort();
  }

  const tasks = [];
  const anomalies = [];
  for (const d of names) {
    const parsed = parseTaskStatus(root, d, o);
    tasks.push(parsed.task);
    for (const a of parsed.anomalies) anomalies.push(a);
  }

  // 重号异常：同一规范化号出现两次及以上
  const groups = new Map();
  for (const t of tasks) {
    if (!groups.has(t.number)) groups.set(t.number, []);
    groups.get(t.number).push(t);
  }
  for (const [num, arr] of groups) {
    if (arr.length > 1) {
      anomalies.push({
        type: 'duplicate_number', number: num, dir: arr.map((x) => x.dir).join('、'),
        detail: '同一规范化号 #' + num + ' 出现 ' + arr.length + ' 次：' + arr.map((x) => x.dir).join('、')
      });
    }
  }

  // counts 不变量：sum(counts) === source_count === 实际任务目录数
  const counts = { in_progress: 0, paused: 0, unknown: 0, closed: 0 };
  for (const t of tasks) counts[t.category] += 1;
  const sourceCount = names.length;
  if (tasks.length !== sourceCount) {
    anomalies.push({ type: 'count_invariant', number: null, dir: '', detail: '任务记录数 ' + tasks.length + ' != 目录数 ' + sourceCount });
  }
  const uniqueNumbers = new Set(tasks.map((t) => t.number)).size;

  // source_digest：按目录名排序，覆盖 目录名 + 规范化号 + 整份 STATUS 原始字节 sha256 + 阶段原文 + 分类 + 等谁 + updated
  const digestRows = tasks.slice().sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0)).map((t) => [
    t.dir, String(t.number), t.source_hash || '', t.phase_raw, t.category, t.waiting, t.updated || ''
  ]);
  const sourceDigest = sha256(JSON.stringify(digestRows));

  const sortedTasks = tasks.slice().sort((a, b) => (a.number - b.number) || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  const indexAudit = auditIndex(dialogueDir, tasks);
  const result = {
    ok: true,
    schema: SCHEMA,
    generated_at: generatedAt,
    source_count: sourceCount,
    unique_numbers: uniqueNumbers,
    counts,
    source_digest: sourceDigest,
    tasks: sortedTasks,
    anomalies,
    index_audit: indexAudit
  };
  result.answer = renderAnswer(result);
  return result;
}

function renderAnswer(result) {
  const c = result.counts || { in_progress: 0, paused: 0, unknown: 0, closed: 0 };
  const tasks = result.tasks || [];
  const inProg = tasks.filter((t) => t.category === 'in_progress');
  const paused = tasks.filter((t) => t.category === 'paused');
  const unknown = tasks.filter((t) => t.category === 'unknown');
  const fmtIn = (t) => '#' + t.number + ' ' + t.name + '（等谁：' + (t.waiting || '未写明') + '）';
  const fmtPause = (t) => '#' + t.number + ' ' + t.name + '（等谁：' + (t.waiting || '未写明') + '；阶段：' + (t.phase_raw || '（空）') + '）';
  const fmtUnknown = (t) => '#' + t.number + ' ' + t.name + '（STATUS 原文：' + (t.missing_status ? '缺 STATUS' : (t.phase_raw || '（空）')) + '）';
  const inTxt = inProg.length ? inProg.map(fmtIn).join('；') : '无';
  const pauseTxt = paused.length ? paused.map(fmtPause).join('；') : '无';
  const unknownTxt = unknown.length ? unknown.map(fmtUnknown).join('；') : '无';
  const unfinished = c.in_progress + c.paused + c.unknown;
  return [
    '任务状态统一清单（实时）',
    '数据指纹：' + result.source_digest,
    '任务总数：' + result.source_count,
    '- 流转中（' + c.in_progress + '）：' + inTxt,
    '- 暂停（' + c.paused + '）：' + pauseTxt,
    '- 状态待确认（' + c.unknown + '）：' + unknownTxt,
    '- 已闭环（' + c.closed + '）',
    '结论：未完成 = 流转中 + 暂停 + 状态待确认，共 ' + unfinished + ' 条；完整清单见 dialogue/TASK_STATUS.md（快照未经 --check 0 不得引用）'
  ].join('\n');
}

function mdCell(v) {
  return String(v == null ? '' : v).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

function renderSection(title, list) {
  const out = ['## ' + title + '（' + list.length + '）', ''];
  if (!list.length) {
    out.push('无');
    out.push('');
    return out;
  }
  out.push('| 编号 | 任务名 | 目录 | 阶段原文 | 等谁 | 更新时间 |');
  out.push('|---|---|---|---|---|---|');
  for (const t of list) {
    out.push('| ' + t.number + ' | ' + mdCell(t.name) + ' | ' + mdCell(t.dir) + ' | ' + mdCell(t.phase_raw || '（空）') + ' | ' + mdCell(t.waiting || '未写明') + ' | ' + mdCell(t.updated || '（无）') + ' |');
  }
  out.push('');
  return out;
}

function anomalyDetail(a) {
  if (a.detail) return a.detail;
  return a.type || '';
}

function renderAnomalies(anomalies) {
  const out = ['## 附录 A：解析异常', ''];
  if (!anomalies || !anomalies.length) {
    out.push('无');
    out.push('');
    return out;
  }
  out.push('共 ' + anomalies.length + ' 条（只报告，不改任何历史 STATUS）：');
  out.push('');
  out.push('| 类型 | 编号 | 目录 | 说明 |');
  out.push('|---|---|---|---|');
  for (const a of anomalies) {
    out.push('| ' + mdCell(a.type) + ' | ' + mdCell(a.number == null ? '' : '#' + a.number) + ' | ' + mdCell(a.dir || '') + ' | ' + mdCell(anomalyDetail(a)) + ' |');
  }
  out.push('');
  return out;
}

function renderIndexAudit(ia) {
  const out = ['## 附录 B：INDEX 偏差（只报告，不改历史数据行）', ''];
  if (!ia || !ia.exists) {
    out.push('- INDEX.md：不存在');
    out.push('');
    return out;
  }
  const dupTxt = ia.duplicates.length
    ? ia.duplicates.map((d) => '#' + d.number + ' 重复 ' + d.count + ' 行').join('；')
    : '无';
  const missTxt = ia.missing.length ? ia.missing.map((n) => '#' + n).join('、') : '无';
  const extraTxt = ia.extra.length ? ia.extra.map((n) => '#' + n).join('、') : '无';
  out.push('- 表格行数：' + ia.rows);
  out.push('- 唯一编号数：' + ia.unique_numbers);
  out.push('- 重复编号与次数：' + dupTxt);
  out.push('- 缺失编号（任务 STATUS 有而 INDEX 无）：' + missTxt);
  out.push('- 多余编号（INDEX 有而任务 STATUS 无）：' + extraTxt);
  out.push('- #148 已在 INDEX：' + (ia.presence_148 ? '是' : '否'));
  out.push('- 阶段 / archived 与 STATUS 不一致：' + ia.mismatches.length + ' 条');
  for (const m of ia.mismatches) {
    out.push('  - #' + m.number + ' ' + m.dir + '：INDEX 阶段「' + (m.index_phase || '（空）') + '」/ ' + (m.index_status || '（空）') + '；STATUS「' + (m.status_phase || '（空）') + '」→ ' + m.status_category + '；差异=' + m.kinds.join(','));
  }
  out.push('');
  return out;
}

function renderTaskStatus(result) {
  const tasks = result.tasks || [];
  const sections = [
    ['流转中', tasks.filter((t) => t.category === 'in_progress')],
    ['暂停', tasks.filter((t) => t.category === 'paused')],
    ['状态待确认', tasks.filter((t) => t.category === 'unknown')],
    ['已闭环', tasks.filter((t) => t.category === 'closed')]
  ];
  const meta = {
    schema: result.schema,
    generated_at: result.generated_at,
    source_count: result.source_count,
    unique_numbers: result.unique_numbers,
    source_digest: result.source_digest,
    counts: result.counts
  };
  const out = [];
  out.push('# 任务状态统一清单（TASK_STATUS）');
  out.push('');
  out.push('> 本快照生成于 ' + result.generated_at + '；过期请运行 `node scripts/task_status.js --write`（引用前先 `node scripts/task_status.js --check`）。');
  out.push('> 唯一权威：`node scripts/task_status.js --answer` 实时输出；本文件仅为快照，须 `--check` 退出 0 且 digest 一致才可引用。');
  out.push('> 数据来源：仅派生自各任务 `dialogue/<数字>-<主题>/STATUS.md`，不读 INDEX / USER_STATUS 作为状态依据。');
  out.push('');
  out.push('<!-- task-status-meta ' + JSON.stringify(meta) + ' -->');
  out.push('');
  out.push('## 标准答案（与 `node scripts/task_status.js --answer` 逐字一致）');
  out.push('');
  out.push('```text');
  out.push(result.answer);
  out.push('```');
  out.push('');
  for (const [title, list] of sections) out.push(...renderSection(title, list));
  out.push(...renderAnomalies(result.anomalies));
  out.push(...renderIndexAudit(result.index_audit));
  return out.join('\n').replace(/\n*$/, '\n');
}

function extractMeta(text) {
  const m = /<!--\s*task-status-meta\s+(\{[\s\S]*?\})\s*-->/.exec(String(text || ''));
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch (_) { return null; }
}

function extractAnswerBlock(text) {
  const m = /##\s*标准答案[^\n]*\n+\s*```text\r?\n([\s\S]*?)\r?\n```/.exec(String(text || ''));
  return m ? m[1] : null;
}

function countsEqual(a, b) {
  if (!a || !b) return false;
  for (const k of CATEGORY_KEYS) if (Number(a[k]) !== Number(b[k])) return false;
  return true;
}

function sanitizeError(e, root) {
  let msg = e && e.message ? e.message : String(e);
  if (root) {
    const r = path.resolve(root);
    const variants = [r, r.replace(/\\/g, '/'), r.replace(/\//g, '\\')];
    for (const v of variants) if (v) msg = msg.split(v).join('<root>');
  }
  // 去掉带引号的路径片段（含 <root> 或斜杠），避免告警/日志泄露绝对或半绝对路径。
  msg = msg.replace(/'[^']*(?:<root>|[\\/])[^']*'/g, "'<path>'");
  return msg;
}

function checkTaskStatus(projectRoot, opts) {
  const root = path.resolve(projectRoot || path.join(__dirname, '..'));
  try {
    const file = path.join(root, 'dialogue', 'TASK_STATUS.md');
    if (!fs.existsSync(file)) return { ok: false, fresh: false, error: 'missing_snapshot' };
    const text = fs.readFileSync(file, 'utf8');
    const meta = extractMeta(text);
    if (!meta) return { ok: false, fresh: false, error: 'invalid_meta' };
    const fresh = buildTaskStatus(root, opts);
    const diffs = [];
    if (meta.schema !== fresh.schema) diffs.push('schema');
    if (Number(meta.source_count) !== fresh.source_count) diffs.push('source_count');
    if (Number(meta.unique_numbers) !== fresh.unique_numbers) diffs.push('unique_numbers');
    if (meta.source_digest !== fresh.source_digest) diffs.push('source_digest');
    if (!countsEqual(meta.counts, fresh.counts)) diffs.push('counts');
    const ans = extractAnswerBlock(text);
    if (ans === null) diffs.push('answer_missing');
    else if (ans !== fresh.answer) diffs.push('answer');
    if (diffs.length) {
      return {
        ok: false, fresh: false, error: 'stale_snapshot', diffs,
        expected_digest: fresh.source_digest, actual_digest: meta.source_digest,
        expected_counts: fresh.counts, actual_counts: meta.counts
      };
    }
    return { ok: true, fresh: true, source_digest: fresh.source_digest, counts: fresh.counts, meta };
  } catch (e) {
    return { ok: false, fresh: false, error: sanitizeError(e, root) };
  }
}

function refreshTaskStatus(projectRoot, opts) {
  const root = path.resolve(projectRoot || path.join(__dirname, '..'));
  try {
    const res = buildTaskStatus(root, opts);
    const md = renderTaskStatus(res);
    audit.writeAtomic(path.join(root, 'dialogue', 'TASK_STATUS.md'), md);
    return { ok: true, source_digest: res.source_digest, counts: res.counts, file: SNAPSHOT_REL, error: null };
  } catch (e) {
    return { ok: false, error: sanitizeError(e, root), source_digest: null, counts: null };
  }
}

function ensureTaskStatusFresh(projectRoot, opts) {
  try {
    const c = checkTaskStatus(projectRoot, opts);
    if (c.ok) return { ok: true, skipped: true, source_digest: c.source_digest, counts: c.counts };
    const r = refreshTaskStatus(projectRoot, Object.assign({}, opts, { reason: (opts && opts.reason) || 'entry.ensure' }));
    return Object.assign({ skipped: false, repaired_from: c.error || 'stale_snapshot' }, r);
  } catch (e) {
    return { ok: false, error: sanitizeError(e, projectRoot), source_digest: null, counts: null };
  }
}

function answerTaskStatus(projectRoot, opts) {
  try {
    const res = buildTaskStatus(projectRoot, opts);
    return {
      ok: true, answer: res.answer, source_digest: res.source_digest,
      source_count: res.source_count, unique_numbers: res.unique_numbers,
      counts: res.counts,
      meta: {
        schema: res.schema, generated_at: res.generated_at,
        source_count: res.source_count, unique_numbers: res.unique_numbers,
        source_digest: res.source_digest, counts: res.counts
      }
    };
  } catch (e) {
    return { ok: false, error: sanitizeError(e, projectRoot) };
  }
}

function toJsonResult(res) {
  return {
    ok: true,
    meta: {
      schema: res.schema, generated_at: res.generated_at,
      source_count: res.source_count, unique_numbers: res.unique_numbers,
      source_digest: res.source_digest, counts: res.counts
    },
    source_count: res.source_count,
    unique_numbers: res.unique_numbers,
    counts: res.counts,
    source_digest: res.source_digest,
    answer: res.answer,
    tasks: res.tasks,
    anomalies: res.anomalies,
    index_audit: res.index_audit
  };
}

function projectRootFromStatusFile(statusFile) {
  return path.dirname(path.dirname(path.dirname(path.resolve(statusFile))));
}

module.exports = {
  SCHEMA, SNAPSHOT_REL,
  OFFICIAL_IN_PROGRESS, DEFENSIVE_ALIASES, CLOSED_PREFIXES, CATEGORY_KEYS,
  classifyPhase, classifyLegacyStatus, parseUpdated, phaseHead,
  buildTaskStatus, renderAnswer, renderTaskStatus, checkTaskStatus,
  refreshTaskStatus, ensureTaskStatusFresh, answerTaskStatus, toJsonResult,
  extractMeta, extractAnswerBlock, parseIndexRows, auditIndex,
  projectRootFromStatusFile, sanitizeError
};