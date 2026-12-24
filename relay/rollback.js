'use strict';
// relay/rollback.js — 第121条 07 v16 §三12 回滚验收：manifest、按 task_no 合并恢复、
// 已归档保守跳过与 archived_ambiguous_skipped/ASK、三选项 keep/restore/archive、rollback_unapplied。
const fs = require('fs');
const path = require('path');
const { sha256, writeAtomic, nowIso } = require('./audit');
const S = require('./scheduler-v16');

function readJson(file, fallback) {
  try { if (!fs.existsSync(file)) return fallback; return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify(obj, null, 2) + '\n');
}
function readText(file) { try { return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''; } catch (_) { return ''; } }
function auditLog(projectRoot, event, data) { S.auditLog(projectRoot, event, data); }
function ensureAsk(itemDir, line, key) {
  const f = path.join(itemDir, 'ASK.md');
  const txt = readText(f);
  if (key && txt.includes(key)) return { ok: true, noop: true };
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.appendFileSync(f, line.endsWith('\n') ? line : line + '\n', 'utf8');
  return { ok: true, noop: false };
}
function askId(taskNo, kind, hash) {
  return sha256(Buffer.from(`${kind}|${taskNo}|${hash || ''}`, 'utf8'));
}

// F9（CWE-22 路径穿越防护）：manifest 中的相对路径规范化后必须落在指定根内；
// 拒绝绝对路径、盘符、`..` 逃逸、路径分量中的 symlink/junction（重解析点），并对
// 最近存在祖先做 canonical containment——目标尚不存在但其父目录是链接时同样拦截
//（仅对已存在 full 做 realpath 会漏掉「父目录链接 + 新文件」绕过，Trae 20:21 §9.2）。
// 返回 { ok, full } 或 { ok:false, error }。
function assertInside(rootAbs, rel, label) {
  if (typeof rel !== 'string' || !rel.trim()) return { ok: false, error: label + '_empty_path' };
  if (/^[A-Za-z]:[\\/]/.test(rel) || rel.startsWith('/') || rel.startsWith('\\')) return { ok: false, error: label + '_absolute_path', path: rel };
  const root = path.resolve(rootAbs);
  const full = path.resolve(rootAbs, rel);
  const relNorm = path.relative(root, full);
  if (!relNorm || relNorm.startsWith('..') || path.isAbsolute(relNorm)) return { ok: false, error: label + '_path_escape', path: rel };
  try {
    // ① 逐分量检查：root 之下任何已存在分量不得是 symlink/junction（Windows junction 对 lstat 亦表现为 symlink）
    let deepest = root;
    for (const seg of relNorm.split(path.sep)) {
      const p = path.join(deepest, seg);
      let stt = null;
      try { stt = fs.lstatSync(p); } catch (_) { break; } // 该分量不存在 → 其后分量也不会存在，逐分量检查到此为止
      if (stt.isSymbolicLink()) return { ok: false, error: label + '_symlink_component', path: rel, component: p };
      deepest = p;
    }
    // ② 最近存在祖先 canonical containment：deepest 为 root 之下最近的存在祖先（或 full 本身若存在）；
    //    其 realpath 与 full（若存在）的 realpath 都必须落在 realpath(root) 之内
    const realRoot = fs.realpathSync(root);
    const realAnchor = fs.realpathSync(deepest);
    let realRel = path.relative(realRoot, realAnchor);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) return { ok: false, error: label + '_symlink_escape', path: rel };
    if (fs.existsSync(full)) {
      const realFull = fs.realpathSync(full);
      realRel = path.relative(realRoot, realFull);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) return { ok: false, error: label + '_symlink_escape', path: rel };
    }
  } catch (_) { return { ok: false, error: label + '_realpath_failed', path: rel }; }
  return { ok: true, full };
}
function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') return { ok: false, error: 'rollback_manifest_missing' };
  if (manifest.schema !== 'ai-consensus-rollback-manifest/v1') return { ok: false, error: 'rollback_manifest_schema_invalid', schema: manifest.schema || null };
  if (!Array.isArray(manifest.files)) return { ok: false, error: 'rollback_manifest_files_missing' };
  if (manifest.backup_dir && (typeof manifest.backup_dir !== 'string' || /^[A-Za-z]:/.test(manifest.backup_dir) || manifest.backup_dir.startsWith('/'))) return { ok: false, error: 'rollback_manifest_backup_dir_invalid' };
  for (const f of manifest.files) {
    if (!f || typeof f.path !== 'string' || !/^[0-9a-f]{64}$/.test(String(f.old_hash || ''))) return { ok: false, error: 'rollback_manifest_entry_invalid', entry: f && f.path || null };
  }
  return { ok: true };
}

function createRollbackManifest(opts) {
  const o = opts || {};
  const projectRoot = o.projectRoot, itemDir = o.itemDir, backupDir = o.backupDir;
  const taskNo = String(o.task_no || o.taskNo || '121');
  const manifestFile = o.manifestFile || path.join(itemDir, 'outbox', 'rollback-manifest.json');
  const currentList = path.join(backupDir, 'CURRENT.sha256');
  const backupList = path.join(backupDir, 'MANIFEST.sha256');
  if (!fs.existsSync(currentList) || !fs.existsSync(backupList)) {
    return { ok: false, error: 'backup_manifest_missing', backupDir };
  }
  const parsePairs = (f) => readText(f).split(/\r?\n/).filter(Boolean).map((line) => {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line);
    return m ? { hash: m[1], rel: m[2].replace(/\\/g, '/') } : null;
  }).filter(Boolean);
  const current = parsePairs(currentList), backed = parsePairs(backupList);
  const backedByRel = new Map(backed.map((x) => [x.rel.replace(/^tmp\/[^/]+\//, ''), x]));
  const files = current.map((x) => {
    const b = backedByRel.get(x.rel);
    return {
      path: x.rel, old_hash: b ? b.hash : x.hash,
      backup_path: b ? b.rel : null,
      current_hash: fs.existsSync(path.join(projectRoot, x.rel)) ? sha256(fs.readFileSync(path.join(projectRoot, x.rel))) : null
    };
  });
  const dialogueDir = path.join(projectRoot, 'dialogue');
  const stateSnapshot = {
    execution_state: readJson(path.join(itemDir, 'outbox', 'execution-state.json'), null),
    WAKE: readText(path.join(dialogueDir, 'WAKE.md')),
    STATUS: readText(path.join(itemDir, 'STATUS.md')),
    INDEX: readText(path.join(dialogueDir, 'INDEX.md')),
    task_no: taskNo
  };
  const manifest = {
    schema: 'ai-consensus-rollback-manifest/v1', created_at: nowIso(), task_no: taskNo,
    backup_dir: path.relative(projectRoot, backupDir).replace(/\\/g, '/'),
    snapshot: stateSnapshot,
    snapshot_hashes: {
      execution_state: stateSnapshot.execution_state ? sha256(Buffer.from(JSON.stringify(stateSnapshot.execution_state))) : null,
      WAKE: sha256(Buffer.from(stateSnapshot.WAKE)),
      STATUS: sha256(Buffer.from(stateSnapshot.STATUS)),
      INDEX: sha256(Buffer.from(stateSnapshot.INDEX))
    },
    preserve: ['outbox/reports', 'outbox/versions', 'audit'],
    files
  };
  writeJson(manifestFile, manifest);
  auditLog(projectRoot, 'rollback_manifest_created', { task_no: taskNo, files: files.length, backup_dir: manifest.backup_dir });
  return { ok: true, manifest, manifest_file: manifestFile };
}

function taskArchivedFlags(manifest, taskNo) {
  const snap = (manifest && manifest.snapshot) || {};
  const es = snap.execution_state || {};
  const states = Object.values(es.states || {}).filter((r) => String(r.task_no) === String(taskNo));
  const esDone = states.length > 0 && states.every((r) => r.state === 'DONE');
  const statusArchived = /阶段：\s*已归档/.test(snap.STATUS || '');
  const idxLine = (snap.INDEX || '').split(/\r?\n/).find((l) => new RegExp('^\\s*' + String(taskNo).padStart(2, '0') + '\\s*\\|').test(l) || new RegExp('^\\s*' + String(taskNo) + '\\s*\\|').test(l));
  const indexArchived = !!(idxLine && idxLine.includes('archived'));
  return { esDone, statusArchived, indexArchived, any: esDone || statusArchived || indexArchived };
}

function projectionRepair(projectRoot, itemDir, taskNo) {
  const dialogueDir = path.join(projectRoot, 'dialogue');
  const wakeFile = path.join(dialogueDir, 'WAKE.md');
  const es = S.loadExecutionState(itemDir);
  const mismatches = [];
  const lines = readText(wakeFile).split(/\r?\n/);
  for (const rec of Object.values(es.states || {})) {
    if (taskNo && String(rec.task_no) !== String(taskNo)) continue;
    const expected = S.wakeStateFor(rec.state);
    if (!expected) continue;
    const idx = lines.findIndex((l) => l.includes('第 ' + String(rec.task_no).padStart(2, '0') + ' 条') && l.includes(rec.wake_id));
    if (idx === -1) { mismatches.push({ task_no: rec.task_no, wake_id: rec.wake_id, reason: 'wake_missing', expected }); continue; }
    const cols = lines[idx].split('|');
    if (cols.length >= 6 && cols[5].trim() !== expected) {
      mismatches.push({ task_no: rec.task_no, wake_id: rec.wake_id, expected, actual: cols[5].trim(), line: idx + 1 });
      cols[5] = ' ' + expected + ' ';
      lines[idx] = cols.join('|');
    }
  }
  if (mismatches.length) {
    writeAtomic(wakeFile, lines.join('\n'));
    auditLog(projectRoot, 'state_projection_mismatch', { task_no: taskNo || null, count: mismatches.length, mismatches });
  }
  return mismatches;
}

function rollbackFromManifest(opts) {
  const o = opts || {};
  const projectRoot = o.projectRoot, itemDir = o.itemDir, manifest = o.manifest;
  const taskNo = String(o.task_no || o.taskNo || (manifest && manifest.task_no) || '121');
  const actor = o.actor || null;
  if (!manifest || !Array.isArray(manifest.files)) return { ok: false, error: 'rollback_manifest_missing' };
  const mv = validateManifest(manifest);
  if (!mv.ok) return mv;
  const backupRoot = path.resolve(projectRoot, manifest.backup_dir || '');
  const stop = o.stopCheck && o.stopCheck();
  if (stop) return { ok: false, error: 'resolve_blocked_by_stop' };

  // F9：恢复目标必须落在项目根内、备份文件必须落在项目根内且位于 manifest.backup_dir 之下；先整表校验再动手（任一越界整单拒绝）
  for (const f of manifest.files) {
    const ct = assertInside(projectRoot, f.path, 'restore_target');
    if (!ct.ok) { auditLog(projectRoot, 'rollback_path_rejected', { path: f.path, error: ct.error }); return { ok: false, error: 'rollback_path_escape', detail: ct.error, path: f.path }; }
    if (f.backup_path) {
      const bt = assertInside(projectRoot, f.backup_path, 'restore_backup');
      if (!bt.ok) { auditLog(projectRoot, 'rollback_path_rejected', { path: f.backup_path, error: bt.error }); return { ok: false, error: 'rollback_path_escape', detail: bt.error, path: f.backup_path }; }
      if (manifest.backup_dir) {
        const relToBackup = path.relative(backupRoot, bt.full);
        if (!relToBackup || relToBackup.startsWith('..') || path.isAbsolute(relToBackup)) {
          auditLog(projectRoot, 'rollback_path_rejected', { path: f.backup_path, error: 'restore_backup_outside_backup_dir' });
          return { ok: false, error: 'rollback_path_escape', detail: 'restore_backup_outside_backup_dir', path: f.backup_path };
        }
      }
    }
  }

  const flags = taskArchivedFlags(manifest, taskNo);
  const skippedArchived = [];
  const ambiguous = [];
  const askIds = [];
  if (flags.any) {
    if (flags.esDone !== flags.statusArchived || flags.statusArchived !== flags.indexArchived) {
      const aid = askId(taskNo, 'archived_ambiguous_review', manifest.snapshot_hashes && manifest.snapshot_hashes.STATUS);
      ambiguous.push({ task_no: taskNo, flags, ask_id: aid });
      askIds.push(aid);
      ensureAsk(itemDir, `- [${nowIso()}] archived_ambiguous_review task_no=${taskNo} ask_id=${aid} 多源归档标记不一致，已保守跳过不自动恢复；请 --resolve-archived-ambiguous ${taskNo} --decision keep|restore|archive --expect-state-hash <hash> --confirm --actor <user>${o.confirmArchivedOverride ? ' --confirm-archived-override' : ''}`, `archived_ambiguous_review task_no=${taskNo} ask_id=${aid}`);
      auditLog(projectRoot, 'archived_ambiguous_skipped', { task_no: taskNo, flags, ask_id: aid });
    } else {
      skippedArchived.push(taskNo);
      auditLog(projectRoot, 'rollback_task_skipped_archived', { task_no: taskNo, flags });
    }
  }

  const restored = [], failed = [];
  if (!flags.any) {
    for (const f of manifest.files) {
      if (o.taskScope && !String(f.path).includes(o.taskScope)) continue;
      const full = path.join(projectRoot, f.path);
      const backupFull = f.backup_path ? path.join(projectRoot, f.backup_path) : null;
      if (!backupFull || !fs.existsSync(backupFull)) {
        failed.push({ path: f.path, error: 'backup_missing' }); continue;
      }
      const bHash = sha256(fs.readFileSync(backupFull));
      if (bHash !== f.old_hash) { failed.push({ path: f.path, error: 'backup_hash_mismatch', expected: f.old_hash, actual: bHash }); continue; }
      const curHash = fs.existsSync(full) ? sha256(fs.readFileSync(full)) : null;
      if (curHash !== f.old_hash) { fs.mkdirSync(path.dirname(full), { recursive: true }); writeAtomic(full, fs.readFileSync(backupFull)); }
      const after = sha256(fs.readFileSync(full));
      if (after !== f.old_hash) { failed.push({ path: f.path, error: 'restore_readback_mismatch' }); continue; }
      restored.push({ path: f.path, hash: after });
    }
  }

  // 已 stage 未 apply 报告保留原处并标 rollback_unapplied，不自动 apply
  const stagedUnapplied = [];
  const reportsRoot = path.join(itemDir, 'outbox', 'reports');
  if (fs.existsSync(reportsRoot)) {
    for (const dir of fs.readdirSync(reportsRoot)) {
      const ep = path.join(reportsRoot, dir, 'envelope.json');
      const env = readJson(ep, null);
      if (!env || !Array.isArray(env.reports)) continue;
      let changed = false;
      for (const rp of env.reports) {
        if (!rp.applied && rp.state !== 'discarded' && rp.state !== 'rollback_unapplied') {
          rp.state = 'rollback_unapplied'; rp.rollback_unapplied_at = nowIso(); changed = true;
          stagedUnapplied.push({ wake_id: rp.wake_id, round: rp.round, path: rp.path });
        }
      }
      if (changed) writeJson(ep, env);
    }
  }
  if (stagedUnapplied.length) auditLog(projectRoot, 'rollback_unapplied', { count: stagedUnapplied.length, items: stagedUnapplied });

  // 新 task 不在快照：保留现状并审计 + ASK
  const tasksNotInSnapshot = [];
  try {
    const esNow = S.loadExecutionState(itemDir);
    const snapStates = ((manifest.snapshot && manifest.snapshot.execution_state) || {}).states || {};
    for (const rec of Object.values(esNow.states || {})) {
      if (!snapStates[S.stateKey(rec.task_no, rec.wake_id)]) {
        const k = `${rec.task_no}::${rec.wake_id}`;
        if (!tasksNotInSnapshot.includes(k)) tasksNotInSnapshot.push(k);
      }
    }
  } catch (_) {}
  if (tasksNotInSnapshot.length) {
    auditLog(projectRoot, 'rollback_task_not_in_snapshot', { tasks: tasksNotInSnapshot });
    const aid = askId(taskNo, 'task_not_in_snapshot_review', tasksNotInSnapshot.join(','));
    askIds.push(aid);
    ensureAsk(itemDir, `- [${nowIso()}] task_not_in_snapshot_review ask_id=${aid} tasks=${tasksNotInSnapshot.join(',')} 保留现状不删不覆盖；请 --ack-task-preserved ${taskNo} --expect-state-hash <hash> --confirm --actor <user>`, `task_not_in_snapshot_review ask_id=${aid}`);
  }

  const projectionMismatchCount = projectionRepair(projectRoot, itemDir, o.repairTaskNo || null).length;
  const rec = {
    rollback_at: nowIso(), actor, task_scope: taskNo,
    files: restored.map((x) => x.path), failed,
    snapshot_refs: manifest.snapshot_hashes || {},
    skipped_archived: skippedArchived,
    archived_ambiguous_skipped: ambiguous,
    projection_mismatch_count: projectionMismatchCount,
    staged_unapplied: stagedUnapplied,
    ask_ids: askIds,
    tasks_not_in_snapshot: tasksNotInSnapshot,
    manual_review_required: ambiguous.length > 0 || tasksNotInSnapshot.length > 0
  };
  auditLog(projectRoot, 'rollback_applied', rec);
  return { ok: failed.length === 0 && ambiguous.length === 0, error: failed.length ? 'rollback_restore_failed' : (ambiguous.length ? 'archived_ambiguous_skipped' : null), rollback: rec };
}

function resolveArchivedAmbiguous(opts) {
  const o = opts || {};
  const projectRoot = o.projectRoot, itemDir = o.itemDir, taskNo = String(o.task_no || o.taskNo || '');
  const decision = o.decision;
  if (!['keep', 'restore', 'archive'].includes(decision)) return { ok: false, error: 'archived_ambiguous_invalid_decision' };
  if (decision !== 'keep' && !o.confirm_archived_override) return { ok: false, error: 'archived_override_confirm_required' };
  if (!o.confirm || !o.actor) return { ok: false, error: 'confirm_and_actor_required' };
  if (o.stopCheck && o.stopCheck()) return { ok: false, error: 'resolve_blocked_by_stop' };
  const stateFile = S.stateFile(itemDir);
  const curHash = fs.existsSync(stateFile) ? sha256(fs.readFileSync(stateFile)) : null;
  if (o.expect_state_hash && curHash !== o.expect_state_hash) return { ok: false, error: 'archived_ambiguous_cas_failed' };
  const rf = path.join(itemDir, 'outbox', 'archived-ambiguous-resolution.json');
  const doc = readJson(rf, { schema: 'ai-consensus-archived-ambiguous-resolution/v1', decisions: {} });
  const prev = doc.decisions[taskNo];
  if (prev) {
    if (prev.decision === decision) { auditLog(projectRoot, 'archived_ambiguous_resolve_noop', { task_no: taskNo, decision }); return { ok: true, noop: true, decision }; }
    return { ok: false, error: 'archived_ambiguous_already_resolved', previous: prev.decision };
  }
  const aid = askId(taskNo, 'archived_ambiguous_review', o.ask_hash || curHash);
  if (decision === 'restore') {
    const manifest = o.manifest;
    const mv = validateManifest(manifest);
    if (!mv.ok) return mv;
    const backupRootR = path.resolve(projectRoot, manifest.backup_dir || '');
    // F9：restore 同样受路径 containment 约束，先整表校验再恢复（任一越界整单拒绝）
    for (const f of manifest.files) {
      const ct = assertInside(projectRoot, f.path, 'restore_target');
      if (!ct.ok) { auditLog(projectRoot, 'rollback_path_rejected', { path: f.path, error: ct.error }); return { ok: false, error: 'rollback_path_escape', detail: ct.error, path: f.path }; }
      const bt = assertInside(projectRoot, f.backup_path, 'restore_backup');
      if (!bt.ok) { auditLog(projectRoot, 'rollback_path_rejected', { path: f.backup_path, error: bt.error }); return { ok: false, error: 'rollback_path_escape', detail: bt.error, path: f.backup_path }; }
      if (manifest.backup_dir) {
        const relToBackup = path.relative(backupRootR, bt.full);
        if (!relToBackup || relToBackup.startsWith('..') || path.isAbsolute(relToBackup)) return { ok: false, error: 'rollback_path_escape', detail: 'restore_backup_outside_backup_dir', path: f.backup_path };
      }
    }
    for (const f of manifest.files) {
      const b = path.resolve(projectRoot, f.backup_path);
      if (!fs.existsSync(b) || sha256(fs.readFileSync(b)) !== f.old_hash) return { ok: false, error: 'restore_backup_hash_mismatch', path: f.path };
    }
    for (const f of manifest.files) {
      const full = assertInside(projectRoot, f.path, 'restore_target').full;
      fs.mkdirSync(path.dirname(full), { recursive: true });
      writeAtomic(full, fs.readFileSync(path.resolve(projectRoot, f.backup_path)));
    }
  } else if (decision === 'archive') {
    const s = S.loadExecutionState(itemDir);
    for (const rec of Object.values(s.states || {})) if (String(rec.task_no) === taskNo) rec.state = 'DONE';
    S.saveExecutionState(itemDir, s);
  }
  doc.decisions[taskNo] = { decision, actor: o.actor, at: nowIso(), expect_state_hash: o.expect_state_hash, ask_id: aid, manual_exception: true };
  writeJson(rf, doc);
  try {
    const askFile = path.join(itemDir, 'ASK.md');
    const txt = readText(askFile);
    const tag = `closed_by=decision:${decision};task_no=${taskNo}`;
    if (txt.includes('archived_ambiguous_review') && !txt.includes(tag)) {
      fs.appendFileSync(askFile, `\n- [已答] archived_ambiguous_review task_no=${taskNo} / ${tag} / ${aid} / ${nowIso()}\n`, 'utf8');
    }
  } catch (_) {}
  projectionRepair(projectRoot, itemDir, taskNo);
  auditLog(projectRoot, 'archived_ambiguous_resolved', { task_no: taskNo, decision, actor: o.actor, ask_id: aid, manual_exception: true });
  return { ok: true, decision, ask_id: aid, manual_exception: true };
}

function ackTaskPreserved(opts) {
  const o = opts || {};
  const projectRoot = o.projectRoot, itemDir = o.itemDir, taskNo = String(o.task_no || o.taskNo || '');
  if (!o.confirm || !o.actor) return { ok: false, error: 'confirm_and_actor_required' };
  const stateFile = S.stateFile(itemDir);
  const curHash = fs.existsSync(stateFile) ? sha256(fs.readFileSync(stateFile)) : null;
  if (o.expect_state_hash && curHash !== o.expect_state_hash) return { ok: false, error: 'ack_cas_failed' };
  const rf = path.join(itemDir, 'outbox', 'task-preserved-ack.json');
  const doc = readJson(rf, { schema: 'ai-consensus-task-preserved-ack/v1', acks: {} });
  if (doc.acks[taskNo]) { auditLog(projectRoot, 'ack_task_preserved_noop', { task_no: taskNo }); return { ok: true, noop: true }; }
  doc.acks[taskNo] = { actor: o.actor, at: nowIso(), expect_state_hash: o.expect_state_hash };
  writeJson(rf, doc);
  const aid = askId(taskNo, 'task_not_in_snapshot_review', '');
  try {
    const askFile = path.join(itemDir, 'ASK.md');
    const txt = readText(askFile);
    if (txt.includes('task_not_in_snapshot_review') && !txt.includes(`closed_by=ack-task-preserved;task_no=${taskNo}`)) {
      fs.appendFileSync(askFile, `\n- [已答] task_not_in_snapshot_review task_no=${taskNo} / closed_by=ack-task-preserved;task_no=${taskNo} / ${aid} / ${nowIso()}\n`, 'utf8');
    }
  } catch (_) {}
  auditLog(projectRoot, 'task_preserved_acked', { task_no: taskNo, actor: o.actor, ask_id: aid });
  return { ok: true, task_no: taskNo, ask_id: aid };
}

module.exports = {
  createRollbackManifest, rollbackFromManifest, resolveArchivedAmbiguous, ackTaskPreserved,
  taskArchivedFlags, projectionRepair, askId, assertInside, validateManifest
};
