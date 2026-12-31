'use strict';
// relay/writer.js — 受控写手：严格解析、期望转移硬门、路径防逃、逐字落盘、会签单行、快照恢复
const fs = require('fs');
const path = require('path');
const { sha256, writeAtomic, nowIso } = require('./audit');

const ALLOWED_STATUS_PHASE = ['待评审', '待汇总', '待会签', '待拍板', '待执行', '待测试', '待验收', '已归档', '暂停'];
// 调度器不得自行设定的终态/用户节点（除非预期就是它，且预期来自转移表）
const SENSITIVE_STATUS = ['已归档', '待拍板'];

// ---------- 严格输出解析 ----------
function findLineStarts(buf) {
  const starts = [{ pos: 0 }];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) starts.push({ pos: i + 1 });
  }
  return starts.map((s) => s.pos);
}

function lineTextAt(buf, start) {
  let end = buf.indexOf(0x0a, start);
  if (end === -1) end = buf.length;
  let s = buf.slice(start, end).toString('utf8');
  if (s.endsWith('\r')) s = s.slice(0, -1);
  return { text: s, next: end === buf.length ? buf.length : end + 1 };
}

// 返回 { ok, file, status, body(buf), blocks, error }
function parseCliOutput(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input == null ? '' : input), 'utf8');
  const starts = findLineStarts(buf);
  // 第130条 S1：标记块必须位于整段回复最前面（仅允许前置空行）；
  // 正文在前、标记块在末尾的旧回退写法已退役，按 no_block 拒绝。
  let firstNonEmpty = -1;
  for (let i = 0; i < starts.length; i++) {
    if (lineTextAt(buf, starts[i]).text.trim() !== '') { firstNonEmpty = i; break; }
  }
  if (firstNonEmpty === -1) return { ok: false, error: 'no_block', blocks: [] };
  const firstLn = lineTextAt(buf, starts[firstNonEmpty]);
  if (!/^FILE:/.test(firstLn.text)) return { ok: false, error: 'no_block', blocks: [] };
  const blocks = [];
  for (let i = 0; i < starts.length; i++) {
    const ln = lineTextAt(buf, starts[i]);
    if (/^FILE:/.test(ln.text)) {
      const file = ln.text.replace(/^FILE:\s*/, '').trim();
      const st = lineTextAt(buf, ln.next);
      if (!/^STATUS:/.test(st.text)) {
        return { ok: false, error: 'status_marker_missing', blocks };
      }
      const status = st.text.replace(/^STATUS:\s*/, '').trim();
      blocks.push({ fileStart: starts[i], bodyStart: st.next, file, status });
    }
  }
  if (blocks.length === 0) return { ok: false, error: 'no_block', blocks };
  if (blocks.length > 1) return { ok: false, error: 'multiple_blocks', blocks };
  const b = blocks[0];
  const body = buf.slice(b.bodyStart);
  if (body.length === 0 || body.toString('utf8').trim() === '') return { ok: false, error: 'empty_body', blocks };
  return { ok: true, file: b.file, status: b.status, body, stdout: buf, blocks };
}

// 第121条 M3：解析全部 FILE 块（多块先全量校验再应用，任一非法整批拒绝）
function parseFileBlocks(input, opts) {
  const o = opts || {};
  const limits = Object.assign({ singleBytes: 256 * 1024, totalBytes: 1024 * 1024, blocks: 10 }, o.limits || {});
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input == null ? '' : input), 'utf8');
  const starts = findLineStarts(buf);
  // 第130条 S1：只认开头连续两行（允许前置空行），拒绝正文前置/末尾标记块回退。
  let firstNonEmpty = -1;
  for (let i = 0; i < starts.length; i++) {
    if (lineTextAt(buf, starts[i]).text.trim() !== '') { firstNonEmpty = i; break; }
  }
  if (firstNonEmpty === -1) return { ok: false, error: 'no_block', blocks: [] };
  if (!/^FILE:/.test(lineTextAt(buf, starts[firstNonEmpty]).text)) return { ok: false, error: 'no_block', blocks: [] };
  const heads = [];
  for (let i = 0; i < starts.length; i++) {
    const ln = lineTextAt(buf, starts[i]);
    if (/^FILE:/.test(ln.text)) {
      const file = ln.text.replace(/^FILE:\s*/, '').trim();
      const st = lineTextAt(buf, ln.next);
      if (!/^STATUS:/.test(st.text)) return { ok: false, error: 'status_marker_missing', blocks: [] };
      heads.push({ fileStart: starts[i], bodyStart: st.next, file, status: st.text.replace(/^STATUS:\s*/, '').trim() });
    }
  }
  if (heads.length === 0) return { ok: false, error: 'no_block', blocks: [] };
  if (heads.length > limits.blocks) return { ok: false, error: 'too_many_file_blocks', count: heads.length, limit: limits.blocks };
  const blocks = []; const seen = new Set(); let total = 0;
  for (let i = 0; i < heads.length; i++) {
    const h = heads[i]; const end = i + 1 < heads.length ? heads[i + 1].fileStart : buf.length;
    const body = buf.slice(h.bodyStart, end);
    if (body.length === 0 || body.toString('utf8').trim() === '') return { ok: false, error: 'empty_body', file: h.file };
    if (seen.has(h.file)) return { ok: false, error: 'duplicate_file_block', file: h.file };
    seen.add(h.file);
    if (body.length > limits.singleBytes) return { ok: false, error: 'file_block_too_large', file: h.file };
    total += body.length;
    if (total > limits.totalBytes) return { ok: false, error: 'file_blocks_total_too_large' };
    if (/^[A-Za-z]:/.test(h.file) || h.file.startsWith('/') || h.file.includes('\\')) return { ok: false, error: 'path_escape', file: h.file };
    if (h.file.includes('..')) return { ok: false, error: 'dotdot', file: h.file };
    if (h.file !== path.basename(h.file)) return { ok: false, error: 'subpath', file: h.file };
    blocks.push({ file: h.file, status: h.status, body, bodyStart: h.bodyStart, fileStart: h.fileStart, body_sha256: sha256(body) });
  }
  return { ok: true, blocks, file: blocks[0].file, status: blocks[0].status, body: blocks[0].body, stdout: buf };
}

// 从 traecli JSONL 或 dsh stdout 取「最终文本」（返回字符串/buffer），不进命令、不改字节
function extractFinalText(cliName, stdout, opts) {
  const o = opts || {};
  const s = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout || '');
  if (cliName === 'traecli') {
    const eventName = o.eventName || 'agent_message'; // 可配置、不硬编码
    let last = null;
    for (const l of s.split(/\r?\n/)) {
      if (!l.trim()) continue;
      let obj;
      try { obj = JSON.parse(l); } catch (_) { return { ok: false, error: 'jsonl_parse_error' }; }
      if (obj && obj.type === 'item.completed' && obj.item && obj.item.type === eventName && typeof obj.item.text === 'string') last = obj.item.text;
    }
    if (last === null) return { ok: false, error: 'event_not_found:' + eventName };
    return { ok: true, text: last };
  }
  // dsh：标准输出即最终答案文本
  return { ok: true, text: s };
}

// 期望转移硬门：STATUS 字段必须逐字等于预期（由 router 依转移表算出）
function checkExpectedStatus(parsedStatus, expected) {
  if (!expected || !expected.phase) return { ok: false, error: 'expected_missing' };
  if (parsedStatus !== expected.statusText) return { ok: false, error: 'status_mismatch', got: parsedStatus, expected: expected.statusText };
  if (SENSITIVE_STATUS.includes(expected.phase) && !expected.fromTransitionTable) return { ok: false, error: 'sensitive_status_not_from_table' };
  return { ok: true };
}

// ---------- 路径安全 ----------
function validateFileName(baseDir, fileName, expectedFile) {
  if (typeof fileName !== 'string' || !fileName) return { ok: false, error: 'empty_file' };
  if (fileName !== expectedFile) return { ok: false, error: 'unexpected_file', got: fileName, expected: expectedFile };
  if (path.isAbsolute(fileName)) return { ok: false, error: 'absolute_path' };
  if (/[\\/]/.test(fileName)) return { ok: false, error: 'path_separator' };
  if (fileName.includes('..')) return { ok: false, error: 'dotdot' };
  if (fileName.includes(':')) return { ok: false, error: 'ads_or_drive' };
  if (fileName !== path.basename(fileName)) return { ok: false, error: 'not_basename' };
  const baseReal = path.resolve(baseDir);
  const full = path.resolve(baseReal, fileName);
  const rel = path.relative(baseReal, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: 'path_escape' };
  if (fs.existsSync(full) && fs.lstatSync(full).isSymbolicLink()) return { ok: false, error: 'symlink_target' };
  return { ok: true, full, rel };
}

// 目标文件已存在且哈希非本次生成 → 停不覆盖
function checkTargetWritable(full, expectedBodySha) {
  if (!fs.existsSync(full)) return { ok: true, exists: false };
  const cur = sha256(fs.readFileSync(full));
  if (cur === expectedBodySha) return { ok: true, exists: true, same: true };
  return { ok: false, error: 'target_exists_diff_hash', existingHash: cur };
}

function provenanceLine({ cliName, time, stdoutSha, bodySha }) {
  return `<!-- relay-provenance: cli=${cliName}; time=${time}; stdout_sha256=${stdoutSha}; body_sha256=${bodySha} -->\n`;
}

// ---------- 第136条 S4：验收 14 统一追加段构造（同步 router / 异步 scheduler 共用） ----------
function relayResultMarker(report) {
  return `<!-- relay-result: wake_id=${report.wake_id}; round=${report.round}; body_sha256=${report.body_sha256}; task_no=${report.task_no}; file=${report.expected_file || report.file} -->`;
}

function nextAcceptanceRound(existingText, fallbackRound) {
  const text = String(existingText || '');
  const rounds = [...text.matchAll(/^\s*##\s*第\s*(\d+)\s*次验收/gm)].map((m) => Number(m[1]));
  const fromText = (rounds.length ? Math.max(...rounds) : 0) + 1;
  const fb = Number(fallbackRound) || 1;
  return Math.max(fromText, fb);
}

function acceptanceSection(report, body, opts) {
  const o = opts || {};
  const time = o.time || nowIso();
  return `## 第 ${report.round} 次验收/复验\n\n${relayResultMarker(report)}\n- wake_id：${report.wake_id}\n- round：r${report.round}\n- body_sha256：${report.body_sha256}\n- 记录时间：${time}\n\n${String(body == null ? '' : body).replace(/\s+$/, '')}\n`;
}

function appendAcceptanceFile({ baseDir, fileName, expectedFile, file, body, cliName, stdout, time, audit, report }) {
  // 第136条返工 B1：验收追加写盘必须过与 writeResultFile 相同的期望文件名与路径防逃校验
  let full;
  if (baseDir !== undefined || fileName !== undefined) {
    const v = validateFileName(baseDir, fileName, expectedFile);
    if (!v.ok) return { ok: false, error: v.error, got: v.got, expected: v.expected };
    full = v.full;
  } else {
    if (typeof file !== 'string' || !file) return { ok: false, error: 'empty_file' };
    const parts = file.split(/[\\/]/);
    if (path.isAbsolute(file) || parts.includes('..')) return { ok: false, error: 'path_escape' };
    if (expectedFile && path.basename(file) !== expectedFile) return { ok: false, error: 'unexpected_file', got: path.basename(file), expected: expectedFile };
    full = path.resolve(file);
  }
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(String(body == null ? '' : body), 'utf8');
  const bodyText = bodyBuf.toString('utf8');
  const oldBuf = fs.existsSync(full) ? fs.readFileSync(full) : Buffer.alloc(0);
  const oldText = oldBuf.toString('utf8');
  const bodySha = sha256(bodyBuf);
  const rep = Object.assign({}, report || {});
  rep.wake_id = rep.wake_id || 'sync';
  rep.task_no = String(rep.task_no || '');
  rep.expected_file = rep.expected_file || expectedFile || path.basename(full);
  rep.body_sha256 = bodySha;
  const markerKey = `wake_id=${rep.wake_id};`;
  const alreadyWritten = oldText.split(/\r?\n/).some((ln) => ln.includes('relay-result:')
    && ln.includes(markerKey) && ln.includes(`body_sha256=${bodySha}`) && ln.includes(`file=${rep.expected_file}`));
  if (alreadyWritten) {
    return { ok: true, already: true, path: full, bodySha, round: Number(rep.round) || 1 };
  }
  const round = nextAcceptanceRound(oldText, rep.round);
  const effReport = Object.assign({}, rep, { round });
  const stdoutSha = sha256(stdout || '');
  const stamp = time || nowIso();
  if (oldText.includes(relayResultMarker(effReport))) {
    return { ok: true, already: true, path: full, bodySha, round };
  }
  const header = oldBuf.length ? '' : provenanceLine({ cliName: cliName || 'unknown', time: stamp, stdoutSha, bodySha });
  const sep = oldBuf.length ? (oldText.endsWith('\n') ? '\n' : '\n\n') : '';
  const next = oldText + sep + header + acceptanceSection(effReport, bodyText, { time: stamp });
  writeAtomic(full, next);
  if (audit) audit.log('acceptance_append_write', { path: path.basename(full), round, old_sha256: oldBuf.length ? sha256(oldBuf) : null, new_sha256: sha256(fs.readFileSync(full)), cli: cliName || null });
  return { ok: true, path: full, bodySha, stdoutSha, round, appended: oldBuf.length > 0, oldSha: oldBuf.length ? sha256(oldBuf) : null };
}

// 正文以 UTF-8 原样落盘（保留字节），只在正文前加单独一行来源元数据
function writeResultFile({ baseDir, fileName, expectedFile, body, cliName, stdout, time, audit }) {
  const v = validateFileName(baseDir, fileName, expectedFile);
  if (!v.ok) return { ok: false, error: v.error };
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const bodySha = sha256(bodyBuf);
  const w = checkTargetWritable(v.full, bodySha);
  if (!w.ok) return { ok: false, error: w.error };
  if (w.same) {
    return { ok: true, already: true, path: v.full, bodySha, stdoutSha: sha256(stdout || '') };
  }
  const stdoutSha = sha256(stdout || Buffer.alloc(0));
  if (sha256(stdout || Buffer.alloc(0)) && bodyBuf.length && stdout) {
    // 抽取块哈希与正文哈希一致性：正文必须逐字来自 stdout（由调用方保证切片；此处校验 stdout 包含 body）
    const idx = Buffer.isBuffer(stdout) ? stdout.indexOf(bodyBuf) : Buffer.from(String(stdout)).indexOf(bodyBuf);
    if (idx === -1) return { ok: false, error: 'body_not_verbatim_from_stdout' };
  }
  const header = provenanceLine({ cliName, time: time || nowIso(), stdoutSha, bodySha });
  const finalBuf = Buffer.concat([Buffer.from(header, 'utf8'), bodyBuf]);
  writeAtomic(v.full, finalBuf);
  if (audit) audit.log('write_file', { path: path.basename(v.full), stdout_sha256: stdoutSha, body_sha256: bodySha, on_disk_sha256: sha256(fs.readFileSync(v.full)) });
  return { ok: true, path: v.full, bodySha, stdoutSha, headerSha: sha256(Buffer.from(header, 'utf8')) };
}

// ---------- 会签：只写该 AI 自己一行，绑定 07 哈希；diff 仅一行 ----------
// W2/B4：仅 trim；严格单行；接受可选前缀「- 名字：」或「名字：」；前缀名字必须等于任务目标。
function validateCosignText(text, opts) {
  const o = opts || {};
  const raw = String(text == null ? '' : text);
  // 仅去掉首尾空白（含末尾换行）；中间任何非空行都属于多行回执
  const t = raw.replace(/^\s+/, '').replace(/\s+$/, '');
  if (!t) return { ok: false, error: 'cosign_text_invalid' };
  if (/[\r\n]/.test(t)) return { ok: false, error: 'cosign_body_not_single_line' };
  if (/^要改第\s*\d+\s*条(?:[：:].+)?$/.test(t)) return { ok: true, decision: '要改', body: t, prefixName: null };
  let body = t;
  let prefixName = null;
  const pm = /^(?:-\s*)?([^：\n]{1,40})：\s*(.+)$/.exec(t);
  if (pm) {
    prefixName = pm[1].trim();
    body = pm[2].trim();
    if (o.agent && prefixName !== String(o.agent)) return { ok: false, error: 'agent_identity_mismatch', prefix_name: prefixName, expected: o.agent };
  }
  if (/^认可 \/ \d{4}-\d{2}-\d{2} \d{2}:\d{2} \/ .+$/.test(body)) return { ok: true, decision: '认可', body, prefixName };
  if (/^要改第\s*\d+\s*条(?:[：:].+)?$/.test(body)) return { ok: true, decision: '要改', body, prefixName };
  return { ok: false, error: 'cosign_text_invalid', body };
}

// 仅会签节内每行冒号后的签名内容可变；其余正文任何变化都会改变此绑定哈希
function cosignBindingHash(text) {
  const s = String(text || '');
  const lines = s.split(/\r?\n/);
  let sec = -1;
  for (let i = 0; i < lines.length; i++) if (/^##\s*(?:[一二三四五六七八九十]+、)?\s*会签/.test(lines[i])) { sec = i; break; }
  if (sec === -1) return sha256(s);
  const out = lines.slice();
  for (let i = sec + 1; i < out.length && !/^##\s/.test(out[i]); i++) {
    const m = /^(- [^：]+：).*$/.exec(out[i]);
    if (m) out[i] = m[1] + '<cosign-value>';
  }
  return sha256(out.join('\n'));
}
function cosignOnlyChanged(oldText, newText) {
  const norm = (s) => String(s || '').split(/\r?\n/).map((l) => l.replace(/^(- [^：]+：).*$/, '$1<cosign-value>')).join('\n');
  // 仅比较会签区段之外是否完全一致；会签节内允许任意行签名内容变化
  const strip = (s) => {
    const lines = String(s || '').split(/\r?\n/); let sec = -1; const out = [];
    for (let i = 0; i < lines.length; i++) if (/^##\s*(?:[一二三四五六七八九十]+、)?\s*会签/.test(lines[i])) { sec = i; break; }
    if (sec === -1) return lines.join('\n');
    let end = lines.length;
    for (let i = sec + 1; i < lines.length; i++) if (/^##\s/.test(lines[i])) { end = i; break; }
    return lines.slice(0, sec + 1).concat(lines.slice(end)).join('\n');
  };
  return strip(oldText) === strip(newText);
}

function writeCosignLine(file, agentName, text, boundHash, audit) {
  const orig = fs.readFileSync(file, 'utf8');
  const v = validateCosignText(text, { agent: agentName });
  if (!v.ok) return v;
  if (v.decision === '要改') return { ok: true, decision: '要改', write07: false }; // 不碰 07 正文，交汇总方
  const rawOk = !boundHash || sha256(orig) === boundHash;
  const canonOk = !boundHash || cosignBindingHash(orig) === boundHash;
  if (boundHash && !rawOk && !canonOk) {
    if (audit) audit.log('cosign_reject', { reason: '07_hash_changed', expected: boundHash, actual: sha256(orig), canonical: cosignBindingHash(orig) });
    return { ok: false, error: '07_hash_changed_or_invalidated' };
  }
  const lines = orig.split(/\r?\n/);
  let secIdx = -1;
  for (let i = 0; i < lines.length; i++) if (/^##\s*(?:[一二三四五六七八九十]+、)?\s*会签/.test(lines[i])) { secIdx = i; break; }
  if (secIdx === -1) return { ok: false, error: 'cosign_section_missing' };
  const prefix = '- ' + agentName + '：';
  let hit = -1;
  for (let i = secIdx + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) {
    if (lines[i].startsWith(prefix)) { hit = i; break; }
  }
  if (hit === -1) return { ok: false, error: 'cosign_line_missing' };
  const newLines = lines.slice();
  newLines[hit] = prefix + v.body;
  const diff = [];
  for (let i = 0; i < lines.length; i++) if (lines[i] !== newLines[i]) diff.push(i);
  if (diff.length !== 1) return { ok: false, error: 'diff_not_single_line', diff };
  writeAtomic(file, newLines.join('\n'));
  const newHash = sha256(fs.readFileSync(file));
  if (audit) audit.log('cosign_write', { agent: agentName, line: hit + 1, diff_lines: diff.length, old_hash: boundHash || null, new_hash: newHash });
  return { ok: true, decision: '认可', write07: true, line: hit + 1, newHash };
}

// 07 一经改动：既有会签作废并停（不静默沿用）
function check07Unchanged(currentHash, recordedHash) {
  if (!recordedHash) return { ok: true };
  if (currentHash !== recordedHash) return { ok: false, error: '07_changed_all_cosigns_void', stop: true };
  return { ok: true };
}

// 会签全员认可判定（机械）：每行 "- 名字：认可 / ..."；要改与未签分开
function evaluateCosigns(text, requiredNames) {
  const lines = String(text || '').split(/\r?\n/);
  let sec = -1;
  for (let i = 0; i < lines.length; i++) if (/^##\s*(?:[一二三四五六七八九十]+、)?\s*会签/.test(lines[i])) { sec = i; break; }
  const signed = {};
  if (sec !== -1) {
    for (let i = sec + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) {
      const m = /^- ([^：]+)：(认可 \/ \d{4}-\d{2}-\d{2} \d{2}:\d{2} \/ .+)$/.exec(lines[i]);
      if (m) signed[m[1].trim()] = true;
      const c = /^- ([^：]+)：(要改第\s*\d+\s*条.*)$/.exec(lines[i]);
      if (c) signed[c[1].trim()] = false;
    }
  }
  const wantChange = requiredNames.filter((n) => signed[n] === false);
  const unsigned = requiredNames.filter((n) => signed[n] === undefined);
  return { allSigned: unsigned.length === 0 && wantChange.length === 0, unsigned, wantChange };
}

// 第131条 W6：按需会签门（07 写「免签声明」时）：
// - substantive === false（07 差异表逐项判定无实质出入）→ 免签：可直接待拍板，不进入待会签、不生成会签 WAKE；
// - substantive !== false（有实质 / 未判定）→ 免签声明无效，必须走 evaluateCosigns 3 名评审全员认可，缺任一 → 待会签。
function evaluateCosignGate(text, requiredNames, opts) {
  const o = opts || {};
  const lines = String(text || '').split(/\r?\n/);
  let sec = -1;
  for (let i = 0; i < lines.length; i++) if (/^##\s*(?:[一二三四五六七八九十]+、)?\s*会签/.test(lines[i])) { sec = i; break; }
  const secLines = [];
  if (sec !== -1) for (let i = sec + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) secLines.push(lines[i]);
  const secText = secLines.join('\n');
  const waived = sec !== -1 && /免签|无需重签|无实质出入/.test(secText);
  if (waived) {
    if (o.substantive === false) return { ok: true, mode: 'waived', nextStatus: '待拍板 / 等用户', needCosignWake: false, allSigned: true };
    return { ok: false, mode: 'waiver_rejected', error: 'waiver_not_allowed_when_substantive', nextStatus: '待会签', needCosignWake: true };
  }
  const ev = evaluateCosigns(text, requiredNames || []);
  if (ev.allSigned) return { ok: true, mode: 'cosign_all', nextStatus: '待拍板 / 等用户', needCosignWake: false, allSigned: true, ev };
  return { ok: false, mode: 'cosign_incomplete', error: 'cosign_incomplete', nextStatus: '待会签', needCosignWake: true, allSigned: false, ev };
}

// 公共身份门（W2/R7）：只解析显式 作者：/执行方：/agent: 字段；缺失不拒收，显式不一致报错
function validateIdentityGate(text, expectedAgent) {
  if (!expectedAgent) return { ok: true, skipped: true };
  const s = String(text || '');
  const hits = [];
  const re = /^(?:-\s*)?(作者|执行方|agent)\s*[:：]\s*([^\r\n]+?)\s*$/gim;
  let m;
  while ((m = re.exec(s))) hits.push({ field: m[1], value: m[2].trim() });
  if (!hits.length) return { ok: true, found: false };
  const bad = hits.filter((h) => h.value !== String(expectedAgent));
  if (bad.length) return { ok: false, error: 'agent_identity_mismatch', got: bad[0].value, expected: expectedAgent, fields: hits };
  return { ok: true, found: true };
}

// 追加式复审（W7/M4）：03 已存在且是新 WAKE 复审时追加，不覆盖旧评审；保留旧文件状态/原话核对
function appendReviewFile({ file, body, cliName, stdout, time, audit }) {
  if (!fs.existsSync(file)) return writeResultFile({ baseDir: path.dirname(file), fileName: path.basename(file), expectedFile: path.basename(file), body, cliName, stdout, time, audit });
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const old = fs.readFileSync(file, 'utf8');
  if (old.includes(bodyBuf.toString('utf8'))) return { ok: true, already: true, path: file, appended: false };
  const header = `\n\n---\n\n## 追加复审回执（${time || nowIso()}）\n`;
  const next = old.replace(/\s*$/, '') + header + bodyBuf.toString('utf8');
  writeAtomic(file, next);
  if (audit) audit.log('review_append_write', { path: path.basename(file), old_sha256: sha256(old), new_sha256: sha256(fs.readFileSync(file)), cli: cliName || null });
  return { ok: true, path: file, appended: true, bodySha: sha256(bodyBuf), oldSha: sha256(old) };
}

// ---------- WAKE/STATUS 受控改（只改目标行与阶段/等谁，历史行不动） ----------
function snapshotFiles(files, snapDir, stamp) {
  fs.mkdirSync(snapDir, { recursive: true });
  const out = [];
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    const name = path.basename(f) + '.' + stamp + '.snap';
    const dest = path.join(snapDir, name);
    fs.copyFileSync(f, dest);
    out.push({ src: f, snap: dest, sha256: sha256(fs.readFileSync(dest)) });
  }
  return out;
}

// 只恢复 WAKE 目标行：current 中保留其他行原样，按 key（条号+目标+事由）从 snap 恢复该整行
function restoreWakeTargetRow(currentText, snapText, key) {
  const cur = String(currentText).split(/\r?\n/);
  const snap = String(snapText).split(/\r?\n/);
  const match = (ln) => {
    const cols = ln.split(/\s\|\s/);
    if (cols.length < 4) return false;
    return cols[2] === key.reason && cols[3] === key.item && (key.target ? cols[1] === key.target : true);
  };
  const snapRow = snap.find(match);
  if (!snapRow) return { ok: false, error: 'snap_row_missing' };
  let hit = 0;
  const out = cur.map((ln) => {
    if (match(ln)) { hit++; return snapRow; }
    return ln;
  });
  if (hit !== 1) return { ok: false, error: 'target_row_count_' + hit };
  return { ok: true, text: out.join('\n'), diffLines: 1 };
}

// 只恢复 STATUS 的阶段与等谁两行；其余字段保持当前
function restoreStatusPhase(currentText, snapText) {
  const snap = String(snapText);
  const g = (label, s) => { const m = new RegExp('^' + label + '：(.*)$', 'm').exec(s); return m ? m[1] : null; };
  const phase = g('阶段', snap);
  const waiting = g('等谁', snap);
  if (phase === null || waiting === null) return { ok: false, error: 'snap_missing_fields' };
  let out = String(currentText)
    .replace(/^阶段：.*$/m, '阶段：' + phase)
    .replace(/^等谁：.*$/m, '等谁：' + waiting);
  return { ok: true, text: out };
}

// 成功路径写回 STATUS：只改「阶段 / 等谁 / 更新时间」三行，其余字段逐字保留
function applyStatusTransition(currentText, phase, waiting, time) {
  const cur = String(currentText || '');
  if (!/^阶段：.*$/m.test(cur) || !/^等谁：.*$/m.test(cur)) return { ok: false, error: 'status_fields_missing' };
  let out = cur.replace(/^阶段：.*$/m, '阶段：' + phase).replace(/^等谁：.*$/m, '等谁：' + waiting);
  if (/^更新时间：.*$/m.test(out)) out = out.replace(/^更新时间：.*$/m, '更新时间：' + time);
  else out = out.replace(/(\r?\n)*$/, '\n更新时间：' + time + '$&');
  return { ok: true, text: out };
}

// 第三方并发修改检测：写入前再次比对当前哈希与读入时哈希
function detectConcurrentChange(beforeHash, currentBuf) {
  const h = sha256(currentBuf);
  return { changed: h !== beforeHash, currentHash: h };
}

// ---------- 无 CLI 节点完成判据（二值三条件） ----------
function judgeNoCliCompletion({ itemDir, fileName, wakeRows, item, targetName, needOriginalCheck }) {
  const full = path.join(itemDir, fileName);
  let exists = false;
  let valid = false;
  let hasOriginalCheck = false;
  if (fs.existsSync(full)) {
    const s = fs.readFileSync(full, 'utf8');
    exists = s.trim().length > 0;
    valid = /^状态：有效\s*$/m.test(s);
    hasOriginalCheck = /^##+\s*原话核对/m.test(s);
  }
  const wakeClaimed = (wakeRows || []).some((r) => r.ok && r.item === item && require('./scanner').targetIncludes(r, targetName) && r.state === '已接');
  const c1 = exists;
  const c2 = needOriginalCheck ? (valid && hasOriginalCheck) : valid;
  const c3 = wakeClaimed;
  return { done: c1 && c2 && c3, c1_exists: c1, c2_valid: c2, c3_wake_claimed: c3 };
}

// 第120条：讨论态白名单只在秘书总开关显式开启时生效，默认关闭旧闭集/旧常量不变
function isAllowedStatusPhase(phase, opts) {
  const o = opts || {};
  if (ALLOWED_STATUS_PHASE.includes(phase)) return true;
  if (o.allowDiscussion && phase === '待讨论') return true;
  return false;
}

module.exports = {
  parseFileBlocks, parseCliOutput, extractFinalText, checkExpectedStatus, validateFileName,
  checkTargetWritable, provenanceLine, writeResultFile, validateCosignText,
  cosignBindingHash, cosignOnlyChanged, appendReviewFile, validateIdentityGate,
  relayResultMarker, nextAcceptanceRound, acceptanceSection, appendAcceptanceFile,
  writeCosignLine, check07Unchanged, evaluateCosigns, evaluateCosignGate, snapshotFiles,
  restoreWakeTargetRow, restoreStatusPhase, applyStatusTransition, detectConcurrentChange, judgeNoCliCompletion,
  isAllowedStatusPhase, ALLOWED_STATUS_PHASE,
  SENSITIVE_STATUS
};