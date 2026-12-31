/**
 * lib/examLedger.js — 第 135 条 试卷化 P0：模块台账唯一写函数 + 两阶段 state-log + reaper + 启动对账 + 任务状态表
 * 真源：exam/modules.json（唯一 canonical）；日志：exam/state-log.jsonl（append-only）；审计：exam/ledger/。
 * 迁移表（02 §2.4）：(partial|suggest)→done_ext（验收报告落盘，需 examId）；done_ext→partial（TTL 到期 / 复核不合格）。
 * 其余迁移一律拒绝（mixed / local / nontopic / hidden / unsuitable 不迁移；P0 不得把 mixed 迁成 done_ext）。
 * 幂等键：整卡 = moduleId + to + examId + reviewRound；字段级 = moduleId + field + examId + reviewRound（07 S-T23）。
 * 所有写操作共用 exam/.lock 文件锁；两阶段协议：append prepare → 写 modules.json.tmp → rename → append commit。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const U = require('./examUtil');

const STATES = ['done_ext', 'partial', 'mixed', 'suggest', 'unsuitable', 'local', 'nontopic', 'hidden'];
const ALLOWED_TRANSITIONS = {
  done_ext: ['partial', 'done_ext'], // 第 138 条 S2.1：done_ext→done_ext 仅复核回填（reviewRound 严增 + 138/14 证据白名单）
  partial: ['done_ext'],
  suggest: ['done_ext'],
  mixed: [], unsuitable: [], local: [], nontopic: [], hidden: [],
};
// 第 155 条 v17：8 个任务状态，无「本地代答/回退」状态；失败只空态/未交卷/已拒收/过期只读
const TASK_STATES = ['待出卷', '已出卷', '作答中', '校验中', '已回填', '已拒收', '未交卷', '待续跑'];

function readModules() { return JSON.parse(fs.readFileSync(U.PATHS.modules, 'utf8')); }
function writeModulesAtomic(obj) { U.writeFileAtomic(U.PATHS.modules, JSON.stringify(obj, null, 2) + '\n'); }
function getModule(doc, moduleId) {
  const m = doc.modules.find((x) => x.moduleId === moduleId);
  if (!m) throw new Error(`module not found: ${moduleId}`);
  return m;
}
function txnId() { return crypto.randomBytes(6).toString('hex') + '-' + Date.now().toString(36); }
function nowStr() { return U.bjDateTime(); }
function appendLog(row) { U.appendLineSync(U.PATHS.stateLog, row); }

/** 重放 state-log：只采信有 commit 的 txn；返回 {committed:[], danglingPrepare:[], states:{moduleId:state}} */
function replayStateLog() {
  const rows = U.readJsonl(U.PATHS.stateLog).filter((r) => !r._parseError);
  const committed = new Set(rows.filter((r) => r.phase === 'commit').map((r) => r.txnId));
  const states = {};
  const dangling = [];
  for (const r of rows) {
    if (r.phase !== 'prepare') continue;
    if (!committed.has(r.txnId)) { dangling.push(r); continue; }
    if (r.scope === 'module' && r.moduleId && r.to) states[r.moduleId] = r.to;
  }
  return { states, dangling, committedTxns: [...committed], rows };
}

/** 迁移前置校验（不写） */
function checkTransition(m, to, meta) {
  if (!STATES.includes(to)) throw new Error(`unknown state: ${to}`);
  if (!ALLOWED_TRANSITIONS[m.state] || !ALLOWED_TRANSITIONS[m.state].includes(to)) {
    throw new Error(`transition not allowed: ${m.moduleId} ${m.state} → ${to}`);
  }
  if (to === 'done_ext') {
    if (!meta || !meta.examId) throw new Error('done_ext 需要 meta.examId');
    if (!meta || !meta.evidence) throw new Error('done_ext 需要 meta.evidence（验收报告路径）');
  }
  if (to === 'partial' && m.state === 'done_ext') {
    if (!meta || !meta.examId) throw new Error('done_ext→partial 需要 meta.examId（TTL 到期记录 examId 守卫）');
    if (m.examId && m.examId !== meta.examId) throw new Error(`examId 守卫：模块当前 examId=${m.examId}，到期记录 examId=${meta.examId}（旧卷到期不得清掉新卷）`);
  }
  const reviewRound = meta && meta.reviewRound != null ? meta.reviewRound : 1;
  return { key: `${m.moduleId}|${to}|${meta.examId}|${reviewRound}`, reviewRound };
}

/** 两阶段写入（调用方须已持锁） */
function applyTxn(doc, m, scope, change, logRow) {
  const id = txnId();
  const base = { txnId: id, ts: nowStr(), scope, moduleId: m.moduleId, ...logRow };
  appendLog({ phase: 'prepare', ...base });
  change(m, id);
  m.lastTxn = id;
  m.updatedAt = nowStr();
  writeModulesAtomic(doc);
  appendLog({ phase: 'commit', txnId: id, ts: nowStr(), scope, moduleId: m.moduleId, idemKey: base.idemKey || null });
  return id;
}

/**
 * 唯一状态写函数：setModuleState(moduleId, to, meta={examId, evidence, by, reason, reviewRound})
 * 幂等：同键（moduleId+to+examId+reviewRound）已 commit → 跳过并返回 {skipped:true}
 */
function ledgerErr(code, message) { const e = new Error(code + ': ' + message); e.code = code; return e; }
// 第 143 条 P3：验收报告证据白名单按模块绑定（精确字符串，不放宽前缀/通配）
const EV_137 = 'dialogue/137-单模块灰度/14-验收-Trae.md';
const EV_138 = 'dialogue/138-复盘转正式/14-验收-Trae.md';
const EV_141 = 'dialogue/141-试卷化P2/14-验收-Trae.md';
const EV_143 = 'dialogue/143-试卷化P3/14-验收-Trae.md';
const APPROVAL_EVIDENCE = Object.freeze({
  M099: Object.freeze([EV_137, EV_138]),
  M010: Object.freeze([EV_141]), M104: Object.freeze([EV_141]), M004: Object.freeze([EV_141]),
  M008: Object.freeze([EV_141]), M037: Object.freeze([EV_141]), M039: Object.freeze([EV_141]),
  M046: Object.freeze([EV_141]), M052: Object.freeze([EV_141]), M064: Object.freeze([EV_141]),
  M065: Object.freeze([EV_141]), M079: Object.freeze([EV_141]), M080: Object.freeze([EV_141]),
  M023: Object.freeze([EV_143]), M083: Object.freeze([EV_143]), M036: Object.freeze([EV_143]),
  // 第 152 条：M006/M015 字段级审批（extRead）证据精确绑定 141 验收报告；不放开整卡迁移
  M006: Object.freeze([EV_141]), M015: Object.freeze([EV_141]),
});
/** 纯函数：该模块的 done_ext 证据是否在允许清单内（精确匹配） */
const P3_MODULES = new Set(['M023', 'M083', 'M036']);
function evidenceAllowed(moduleId, evidence) {
  const allow = APPROVAL_EVIDENCE[moduleId];
  return Array.isArray(allow) && allow.includes(String(evidence == null ? '' : evidence));
}
// 兼容 P0/P0.5 冻结夹具中的非正式沙箱相对路径（如 reviews/fixture.md、r.md）；P3 三卡与任何 dialogue/*/14-验收-Trae.md 正式路径一律严格按映射校验
function isLegacyFixtureEvidence(evidence) {
  const s = String(evidence == null ? '' : evidence);
  return !s.startsWith('dialogue/') && !/14-验收-Trae\.md$/.test(s);
}
function evidenceGatePass(moduleId, evidence) {
  if (evidenceAllowed(moduleId, evidence)) return true;
  return !P3_MODULES.has(moduleId) && isLegacyFixtureEvidence(evidence);
}
const EVIDENCE_ERR_HINT = (moduleId) => `模块 ${moduleId} 允许的验收报告：${(APPROVAL_EVIDENCE[moduleId] || []).join(' | ') || '（无）'}`;

function setModuleState(moduleId, to, meta = {}) {
  return U.withLock(() => {
    const doc = readModules();
    const m = getModule(doc, moduleId);
    if (!STATES.includes(to)) throw new Error(`unknown state: ${to}`);
    const from = m.state;
    // 第 141 条 P2：只有 M099 与规则包 card_ext 模块允许 done_ext；M124/M021/未知/字段级一律拒绝
    if (to === 'done_ext' && from === 'mixed') checkTransition(m, to, meta);
    if (to === 'done_ext' && moduleId !== 'M099') {
      const RP = require('./examRulePack');
      if (!RP.canTransitionToDoneExt(moduleId)) throw ledgerErr('MODULE_NOT_ALLOWED', `只有 M099 与规则包 card_ext 模块可迁 done_ext：${moduleId}`);
    }
    const currentRound = Number.isInteger(m.reviewRound) && m.reviewRound > 0 ? m.reviewRound : 1;
    // 步骤 0：reviewRound 合法性优先（非整数/≤0 → REVIEW_ROUND_INVALID）；缺省按当前轮次幂等候选
    let explicitRound = null;
    if (meta.reviewRound != null) {
      if (!Number.isInteger(meta.reviewRound) || meta.reviewRound <= 0) throw ledgerErr('REVIEW_ROUND_INVALID', `reviewRound 须为正整数：${meta.reviewRound}`);
      explicitRound = meta.reviewRound;
    }
    const cand = explicitRound != null ? explicitRound : Math.max(currentRound, 1);
    const key = `${moduleId}|${to}|${meta.examId}|${cand}`;
    const rep = replayStateLog();
    const commits = rep.rows.filter((r) => r.phase === 'commit' && r.scope === 'module' && r.moduleId === moduleId && r.idemKey === key);
    const prepOf = (txnId) => rep.rows.find((r) => r.phase === 'prepare' && r.scope === 'module' && r.moduleId === moduleId && r.txnId === txnId);
    const sameCall = (prep) => !!prep && prep.to === to && (prep.examId || null) === (meta.examId || null)
      && (prep.evidence || null) === (meta.evidence || null) && (prep.trigger || 'manual') === (meta.reason || 'manual');
    const stateGuard = (c) => (m.state === to || m.lastTxn === c.txnId);
    // 步骤 0 幂等：同键同调用且状态守卫成立（当前仍在该 to，或 lastTxn 即该 commit）→ skipped:true
    for (const c of commits) {
      if (!stateGuard(c)) continue;
      if (sameCall(prepOf(c.txnId))) return { skipped: true, idemKey: key, moduleId, from: m.state, to };
    }
    // 步骤 1：复核（done_ext→done_ext）权威契约：任何 reviewRound<=当前一律 REVIEW_ROUND_NOT_INCREASING；IDEM_CONFLICT 不用于本迁移
    let effective = cand;
    if (from === 'done_ext' && to === 'done_ext') {
      const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
      if (!nonEmpty(meta.examId) || !nonEmpty(meta.evidence) || !nonEmpty(meta.reason)) throw ledgerErr('RECHECK_META_REQUIRED', 'done_ext→done_ext 必须同时提供非空 examId/evidence/reason');
      if (!evidenceGatePass(moduleId, meta.evidence)) throw ledgerErr('EVIDENCE_NOT_ALLOWED', `复核证据不允许（${EVIDENCE_ERR_HINT(moduleId)}）：${meta.evidence}`);
      if (explicitRound == null || explicitRound <= currentRound) throw ledgerErr('REVIEW_ROUND_NOT_INCREASING', `done_ext→done_ext 要求 reviewRound > 当前 ${currentRound}，实际 ${explicitRound == null ? '缺省' : explicitRound}`);
      effective = explicitRound;
    } else {
      if (explicitRound != null && explicitRound < currentRound) throw ledgerErr('REVIEW_ROUND_DECREASING', `reviewRound 不得小于当前 ${currentRound}：${explicitRound}`);
      effective = cand;
    }
    // 步骤 2：仅步骤 1 已通过后可达；同调用兜底（含状态守卫）→ skipped；同键不同调用 → IDEM_CONFLICT（done_ext→done_ext 永不 IDEM_CONFLICT）
    for (const c of commits) {
      if (stateGuard(c) && sameCall(prepOf(c.txnId))) return { skipped: true, idemKey: key, moduleId, from: m.state, to };
      if (from === 'done_ext' && to === 'done_ext') throw ledgerErr('REVIEW_ROUND_NOT_INCREASING', `done_ext→done_ext 命中历史同键 commit 但 reviewRound 未递增：${key}`);
      throw ledgerErr('IDEM_CONFLICT', `幂等键已提交但调用内容/状态不同：${key}`);
    }
    // 步骤 3：既有迁移前置校验（状态迁移表 / examId / evidence 守卫等）
    checkTransition(m, to, meta);
    // 第 143 条 P3：规则包模块进入 done_ext（含初次 suggest/partial→done_ext）须凭本模块允许的验收报告
    if (to === 'done_ext' && !evidenceGatePass(moduleId, meta.evidence)) {
      throw ledgerErr('EVIDENCE_NOT_ALLOWED', `迁移证据不允许（${EVIDENCE_ERR_HINT(moduleId)}）：${meta.evidence}`);
    }
    // 步骤 4：两阶段写入（reviewRound 记录实际生效轮次）
    const txn = applyTxn(doc, m, 'module', (mm) => {
      mm.state = to;
      mm.dataOrigin = to === 'done_ext' ? 'ext' : (mm.dataOrigin === 'ext' ? 'local' : mm.dataOrigin);
      mm.examId = to === 'done_ext' ? meta.examId : (meta.keepExamId ? mm.examId : null);
      mm.evidence = meta.evidence || null;
      mm.reviewRound = effective;
      if (meta.ttl) mm.ttl = meta.ttl;
    }, { from, to, examId: meta.examId || null, trigger: meta.reason || 'manual', evidence: meta.evidence || null, by: meta.by || null, reviewRound: effective, idemKey: key });
    return { skipped: false, txnId: txn, moduleId, from, to, idemKey: key };
  });
}

// 字段级白名单（07 H1 / 14-验收-Trae O-1）：唯一允许的字段级通道 = extRead，且只允许 mixed 试点模块 M006 / M015
const FIELD_ALLOW = { extRead: ['M006', 'M015'] };

/**
 * 字段级通过记录（07 H1）：setFieldApproval(moduleId, field, meta={status:'approved'|'expired', examId, validUntil, reviewRound, evidence})
 * 同锁、同两阶段 state-log（scope:"field"）；不改顶层 state。幂等键 = moduleId+field+examId+reviewRound(+status)
 * 越权字段/越权模块直接拒绝（FIELD_ALLOW 白名单）。
 */
function setFieldApproval(moduleId, field, meta = {}) {
  if (!['approved', 'expired'].includes(meta.status)) throw new Error('setFieldApproval: status 须为 approved|expired');
  if (!meta.examId || !meta.validUntil) throw new Error('setFieldApproval: 需要 examId 与 validUntil');
  if (!Object.prototype.hasOwnProperty.call(FIELD_ALLOW, field)) throw new Error(`setFieldApproval: 字段不在白名单（只允许 ${Object.keys(FIELD_ALLOW).join(',')}）：${field}`);
  if (!FIELD_ALLOW[field].includes(moduleId)) throw new Error(`setFieldApproval: 模块不在 ${field} 白名单（只允许 ${FIELD_ALLOW[field].join(',')}）：${moduleId}`);
  return U.withLock(() => {
    const doc = readModules();
    const m = getModule(doc, moduleId);
    const reviewRound = meta.reviewRound != null ? meta.reviewRound : 1;
    const key = `${moduleId}|${field}|${meta.examId}|${reviewRound}|${meta.status}`;
    const rep = replayStateLog();
    if (rep.rows.some((r) => r.phase === 'commit' && r.scope === 'field' && r.idemKey === key)) return { skipped: true, idemKey: key };
    // expired 只处理当前记录 examId 一致的项（旧卷到期不得清掉新卷）
    if (meta.status === 'expired') {
      const cur = m.fieldApprovals && m.fieldApprovals[field];
      if (!cur || cur.examId !== meta.examId) return { skipped: true, reason: 'examId-guard', current: cur && cur.examId, expired: meta.examId };
    }
    m.fieldApprovals = m.fieldApprovals || {};
    const prev = m.fieldApprovals[field] || null;
    // 第 152 条：字段到期保留 evidence（传入优先；否则 expired 且同 examId 时继承 prev.evidence；带 prev 空值防御）
    const effectiveEvidence = (typeof meta.evidence === 'string' && meta.evidence.trim().length > 0)
      ? meta.evidence
      : (meta.status === 'expired' && prev && prev.examId === meta.examId ? (prev.evidence || null) : null);
    const txn = applyTxn(doc, m, 'field', (mm) => {
      mm.fieldApprovals[field] = { status: meta.status, examId: meta.examId, validUntil: meta.validUntil, reviewRound, evidence: effectiveEvidence, updatedAt: nowStr() };
    }, { field, from: prev ? prev.status : null, to: meta.status, examId: meta.examId, trigger: meta.reason || (meta.status === 'expired' ? 'ttl_expired' : 'review_passed'), by: meta.by || null, evidence: effectiveEvidence, reviewRound, idemKey: key });
    return { skipped: false, txnId: txn, moduleId, field, idemKey: key };
  });
}

/**
 * 第 152 条：受控历史修复写口 — 仅回填字段审批 evidence（生产 12-28 reaper 清空的历史值）。
 * 同一 withLock；仅 extRead 的 M006/M015；当前须 expired + 精确 examId + 旧 evidence 为空；
 * 只改目标 fieldApprovals[field].evidence，不改 updatedAt/lastTxn/status/examId/validUntil/reviewRound/顶层字段；
 * 不调用 applyTxn、不写 state-log；向 exam/ledger/fieldEvidenceRepair.jsonl 追加独立 append-only 审计。
 */
function countStateLogLines() {
  if (!fs.existsSync(U.PATHS.stateLog)) return 0;
  return fs.readFileSync(U.PATHS.stateLog, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0).length;
}
function repairFieldApprovalEvidence(moduleId, field, meta = {}) {
  if (!Object.prototype.hasOwnProperty.call(FIELD_ALLOW, field)) throw ledgerErr('FIELD_NOT_ALLOWED', `字段不在白名单：${field}`);
  if (!FIELD_ALLOW[field].includes(moduleId)) throw ledgerErr('MODULE_NOT_ALLOWED', `模块不在 ${field} 白名单：${moduleId}`);
  if (meta == null || typeof meta !== 'object') throw ledgerErr('REPAIR_META_REQUIRED', 'meta 必须为对象');
  const reason = typeof meta.reason === 'string' ? meta.reason.trim() : '';
  const by = typeof meta.by === 'string' ? meta.by.trim() : '';
  const sourceBackupRaw = typeof meta.sourceBackup === 'string' ? meta.sourceBackup.trim() : '';
  if (!reason || !by || !sourceBackupRaw) throw ledgerErr('REPAIR_META_REQUIRED', 'reason/by/sourceBackup 必须非空');
  if (typeof meta.examId !== 'string' || !meta.examId.trim()) throw ledgerErr('REPAIR_META_REQUIRED', 'examId 必须非空');
  const allow = APPROVAL_EVIDENCE[moduleId] || [];
  if (typeof meta.evidence !== 'string' || !allow.includes(meta.evidence)) {
    throw ledgerErr('EVIDENCE_NOT_ALLOWED', `修复证据不允许（${EVIDENCE_ERR_HINT(moduleId)}）：${meta.evidence}`);
  }
  const backupPath = path.isAbsolute(sourceBackupRaw) ? sourceBackupRaw : path.resolve(U.ROOT, sourceBackupRaw);
  let backupStat = null;
  try { backupStat = fs.statSync(backupPath); } catch (_) { backupStat = null; }
  if (!backupStat || !backupStat.isFile()) throw ledgerErr('SOURCE_BACKUP_MISSING', `sourceBackup 不存在或不是文件：${sourceBackupRaw}`);
  return U.withLock(() => {
    const stateLogLinesBefore = countStateLogLines();
    if (stateLogLinesBefore !== 42) {
      throw ledgerErr('STATE_LOG_LINES_UNEXPECTED', `state-log 行数须为 42，实际 ${stateLogLinesBefore}`);
    }
    const origBuf = fs.readFileSync(U.PATHS.modules);
    const modulesShaBefore = U.sha256(origBuf);
    const doc = JSON.parse(origBuf.toString('utf8'));
    const m = getModule(doc, moduleId);
    if (m.state !== 'mixed') throw ledgerErr('MODULE_NOT_MIXED', `字段审批模块须保持 mixed：${moduleId}=${m.state}`);
    const rec = m.fieldApprovals && m.fieldApprovals[field];
    if (!rec || typeof rec !== 'object') throw ledgerErr('FIELD_RECORD_MISSING', `缺少字段审批记录：${moduleId}.${field}`);
    if (rec.status !== 'expired') throw ledgerErr('FIELD_NOT_EXPIRED', `字段审批须为 expired，实际 ${rec.status}`);
    if (rec.examId !== meta.examId) throw ledgerErr('EXAM_ID_MISMATCH', `examId 不匹配：当前 ${rec.examId}，请求 ${meta.examId}`);
    const curEvidence = rec.evidence == null ? null : rec.evidence;
    if (curEvidence === meta.evidence) return { skipped: true, reason: 'already-set', moduleId, field, examId: meta.examId, evidence: meta.evidence };
    if (curEvidence != null && String(curEvidence).trim() !== '') {
      throw ledgerErr('EVIDENCE_ALREADY_SET', `字段 evidence 已为非空其他值，禁止覆盖：${curEvidence}`);
    }
    const before = { status: rec.status, evidence: curEvidence, updatedAt: rec.updatedAt == null ? null : rec.updatedAt };
    rec.evidence = meta.evidence;
    const repairId = 'repair-' + crypto.randomBytes(6).toString('hex') + '-' + Date.now().toString(36);
    const ts = nowStr();
    const newBuf = Buffer.from(JSON.stringify(doc, null, 2) + '\n', 'utf8');
    U.writeFileAtomic(U.PATHS.modules, newBuf);
    const auditPath = path.join(U.PATHS.ledger, 'fieldEvidenceRepair.jsonl');
    try {
      const stateLogLinesAfter = countStateLogLines();
      if (stateLogLinesAfter !== 42) {
        throw ledgerErr('STATE_LOG_LINES_CHANGED', `修复后 state-log 行数须仍为 42，实际 ${stateLogLinesAfter}`);
      }
      const modulesShaAfter = U.sha256(fs.readFileSync(U.PATHS.modules));
      const auditRow = {
        repairId, ts, kind: 'field-evidence-backfill', moduleId, field, examId: meta.examId,
        before, after: { status: rec.status, evidence: meta.evidence },
        reason, by, sourceBackup: sourceBackupRaw,
        modulesShaBefore, modulesShaAfter, stateLogLinesBefore, stateLogLinesAfter,
      };
      U.appendLineSync(auditPath, auditRow);
      return { skipped: false, repairId, moduleId, field, examId: meta.examId, evidence: meta.evidence, modulesShaBefore, modulesShaAfter, auditPath };
    } catch (e) {
      try { U.writeFileAtomic(U.PATHS.modules, origBuf); } catch (_) { /* 恢复失败仍抛原错误 */ }
      if (e && e.code === 'STATE_LOG_LINES_CHANGED') throw e;
      throw ledgerErr('REPAIR_AUDIT_FAILED', `repair 审计追加失败，已回滚 modules.json：${e && e.message ? e.message : e}`);
    }
  });
}

/** 读当前记录（只读） */
function getModuleState(moduleId) { return getModule(readModules(), moduleId); }

/**
 * reaper（TTL 到期）：只处理 state=done_ext 且 feed.validUntil < now 的模块 → done_ext→partial（examId 守卫）；
 * 字段级：fieldApprovals[field].status==='approved' 且 validUntil < now 且模块未登记 examId 或与记录一致 → expired；顶层 state 不动。
 * feedReader(module, examId) 可注入（测试用），默认读 data/feed/exam/<module>/<examId>.json。
 */
function reapExpired(now = new Date(), opts = {}) {
  const readFeed = opts.readFeed || ((moduleId, examId) => {
    const RP = require('./examRulePack');
    const fm = RP.resolveFeedModule(moduleId);
    const f = path.join(U.PATHS.feedDir, fm, examId + '.json');
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  });
  const E = require('./examIngest');
  const doc = readModules();
  const results = [];
  for (const m of doc.modules) {
    if (m.state === 'done_ext' && m.examId) {
      const feed = readFeed(m.moduleId, m.examId);
      const vu = feed && feed.validUntil;
      if (vu && E.isExpired(vu, now)) {
        results.push({ kind: 'module', moduleId: m.moduleId, examId: m.examId, validUntil: vu, ...(setModuleState(m.moduleId, 'partial', { examId: m.examId, reason: 'ttl_expired', by: 'reaper' })) });
      }
    }
    for (const [field, rec] of Object.entries(m.fieldApprovals || {})) {
      if (rec && rec.status === 'approved' && rec.validUntil && E.isExpired(rec.validUntil, now)) {
        results.push({ kind: 'field', moduleId: m.moduleId, field, examId: rec.examId, validUntil: rec.validUntil, ...(setFieldApproval(m.moduleId, field, { status: 'expired', examId: rec.examId, validUntil: rec.validUntil, reviewRound: rec.reviewRound, evidence: rec.evidence, reason: 'ttl_expired', by: 'reaper' })) });
      }
    }
  }
  if (results.length) U.appendLineSync(path.join(U.PATHS.ledger, 'reaper.jsonl'), { ts: nowStr(), now: now.toISOString(), count: results.length, results });
  return { ts: nowStr(), count: results.length, results };
}

/**
 * 启动对账：prepare 无 commit → 若 modules.json 中该模块 lastTxn == txnId 则补写 commit；否则丢弃（state 以 modules.json 为准）。
 * 返回 {repaired:[], dropped:[], replayMismatch:[]}；replayMismatch = 重放 commit 行得到的 state 与当前不一致（只报告，不改）。
 */
function reconcileStateLog(opts = {}) {
  return U.withLock(() => {
    const doc = readModules();
    const rep = replayStateLog();
    const repaired = []; const dropped = [];
    for (const r of rep.dangling) {
      const m = doc.modules.find((x) => x.moduleId === r.moduleId);
      if (m && m.lastTxn === r.txnId) { appendLog({ phase: 'commit', txnId: r.txnId, ts: nowStr(), scope: r.scope, moduleId: r.moduleId, repaired: true }); repaired.push(r.txnId); }
      else { appendLog({ phase: 'abort', txnId: r.txnId, ts: nowStr(), scope: r.scope, moduleId: r.moduleId, reason: 'prepare-without-commit and lastTxn!=txnId' }); dropped.push(r.txnId); }
    }
    const rep2 = replayStateLog();
    const mismatch = [];
    for (const [moduleId, to] of Object.entries(rep2.states)) {
      const m = doc.modules.find((x) => x.moduleId === moduleId);
      if (m && m.state !== to) mismatch.push({ moduleId, replayed: to, current: m.state });
    }
    const out = { ts: nowStr(), repaired, dropped, replayMismatch: mismatch };
    if (repaired.length || dropped.length || mismatch.length) U.appendLineSync(path.join(U.PATHS.ledger, 'reconcile.jsonl'), out);
    return out;
  });
}

/** 审计追加（校验结果 / 送卷上传清单 / 导出脱敏审计索引） */
function appendAudit(kind, row) {
  const safe = String(kind).replace(/[^A-Za-z0-9_-]/g, '');
  U.appendLineSync(path.join(U.PATHS.ledger, `${safe}.jsonl`), { ts: nowStr(), ...row });
}

// ---------------- 任务状态表（第 135 条 key=examId；第 138 条：deepseek=<examId>，qwen=<examId>|qwen） ----------------
const TASK_KEY_EXAM_RE = /^[A-Za-z0-9._-]{8,120}$/;
function taskErr(code, message) { const e = new Error(code + ': ' + message); e.code = code; return e; }
/** 第 138 条 S2.2：任务键唯一解析入口；只认 <examId>（deepseek）与 <examId>|qwen，其他（含 |deepseek、多段）抛 BAD_TASK_KEY */
function parseTaskKey(key) {
  if (typeof key !== 'string' || !key) throw taskErr('BAD_TASK_KEY', `空或非字符串任务键：${key}`);
  if (key.includes('|')) {
    const m = key.match(/^([A-Za-z0-9._-]{8,120})\|([a-z][a-z0-9_-]{1,31})$/);
    if (!m || m[1].includes('..') || m[2] === 'deepseek') throw taskErr('BAD_TASK_KEY', `任务键只允许 <examId> 或 <examId>|<非deepseek平台键>：${key}`);
    return { examId: m[1], takerPlatform: m[2], taskKey: key };
  }
  if (!TASK_KEY_EXAM_RE.test(key) || key.includes('..')) throw taskErr('BAD_TASK_KEY', `任务键只允许 <examId> 或 <examId>|qwen：${key}`);
  return { examId: key, takerPlatform: 'deepseek', taskKey: key };
}
function readTasks() { return fs.existsSync(U.PATHS.tasks) ? JSON.parse(fs.readFileSync(U.PATHS.tasks, 'utf8')) : { _meta: { name: 'exam tasks', key: 'examId' }, tasks: {} }; }
/**
 * setTaskStatus(examId, status, extra)：同 examId 不新建；作答/校验重试覆盖暂存（staging）；拒收原因进 rejectHistory；已回填可被新 examId 覆盖（同模块同考生旧已回填任务标 supersededBy）。
 * 第 138 条：extra.takerPlatform 缺省 deepseek，qwen 键为 <examId>|qwen；examId 字段始终存无后缀规范 examId；supersede 仅同考生生效。
 */
function setTaskStatus(examId, status, extra = {}) {
  if (!TASK_STATES.includes(status)) throw new Error('unknown task status: ' + status);
  if (!TASK_KEY_EXAM_RE.test(String(examId)) || String(examId).includes('..')) throw new Error('bad examId: ' + examId);
  const takerPlatform = extra.takerPlatform == null ? 'deepseek' : extra.takerPlatform;
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(String(takerPlatform))) throw taskErr('BAD_TAKER_PLATFORM', `takerPlatform 只允许小写平台键：${takerPlatform}`);
  const taskKey = takerPlatform === 'deepseek' ? examId : `${examId}|${takerPlatform}`;
  return U.withLock(() => {
    const doc = readTasks();
    doc.tasks = doc.tasks || {};
    doc._meta = doc._meta || { name: 'exam tasks', key: 'examId' };
    doc._meta.takerKeyFormat = '<examId> (deepseek) | <examId>|qwen (qwen)';
    const prev = doc.tasks[taskKey] || { examId, takerPlatform, module: extra.module || null, targetSlug: extra.targetSlug || null, createdAt: nowStr(), history: [], rejectHistory: [], attempts: 0 };
    const t = prev;
    t.examId = examId; t.takerPlatform = takerPlatform;
    t.module = extra.module || t.module; t.targetSlug = extra.targetSlug || t.targetSlug;
    if (['作答中', '校验中'].includes(status) && t.status === status) t.attempts = (t.attempts || 0) + 1;
    if (extra.staging) t.staging = Object.assign({}, t.staging, extra.staging); // 覆盖旧暂存
    if (status === '已拒收' && extra.reason) t.rejectHistory = (t.rejectHistory || []).concat([{ ts: nowStr(), reason: extra.reason }]);
    if (status === '已回填' && extra.supersede) {
      // 同模块同考生旧卷已回填 → 新 examId 覆盖：记旧版去向；不得跨考生互相覆盖
      const old = Object.values(doc.tasks).find((x) => x && x !== t && x.module === t.module && x.status === '已回填' && x.examId !== examId && (x.takerPlatform || 'deepseek') === takerPlatform);
      if (old) {
        // v17：旧已回填答卷只读保留，仅登记 supersededBy，不改写成任何本地代答状态
        old.supersededBy = taskKey; old.supersededAt = nowStr();
        old.history.push({ ts: nowStr(), from: old.status, to: old.status, action: 'superseded', by: taskKey });
      }
    }
    t.history.push({ ts: nowStr(), from: t.status || null, to: status, note: extra.note || null });
    t.status = status; t.updatedAt = nowStr();
    if (extra.paperSha256) t.paperSha256 = extra.paperSha256;
    if (extra.platform) t.platform = Object.assign({}, t.platform, extra.platform);
    doc.tasks[taskKey] = t;
    U.writeFileAtomic(U.PATHS.tasks, JSON.stringify(doc, null, 2) + '\n');
    return { examId, taskKey, takerPlatform, status, attempts: t.attempts, rejectHistory: t.rejectHistory };
  });
}

/**
 * 第 141 条 P2：三卡同题迁移协议（M039/M046/M052）
 * 迁移前：全部卡须为 suggest；重试时允许已完成卡为 done_ext 且 examId/evidence 完全一致；不得混入其他 examId。
 * 按规则包 moduleIds 固定顺序逐卡调用 setModuleState；中途失败保留已完成 done_ext，可同 meta 重试；失败结果返回 completed/failed。
 * 回滚：rollbackQuestion 用同一 examId 将已完成卡退回 partial（一致非展示态）。
 */
function migrateQuestion(questionId, to, meta = {}) {
  const RP = require('./examRulePack');
  const rule = RP.getRule(questionId);
  if (!rule) return { ok: false, error: 'QUESTION_NOT_FOUND', questionId };
  if (rule.mode !== 'card_ext') return { ok: false, error: 'FIELD_LEVEL_NO_GROUP_MIGRATION', questionId };
  if (to !== 'done_ext') return { ok: false, error: 'ONLY_DONE_EXT_SUPPORTED', questionId };
  if (!meta.examId || !meta.evidence) return { ok: false, error: 'META_REQUIRED', questionId };
  if (rule.moduleIds.length > 1) {
    const doc = readModules();
    for (const mid of rule.moduleIds) {
      const m = getModule(doc, mid);
      if (m.state === 'suggest') continue;
      if ((m.state === 'done_ext' || m.state === 'partial') && m.examId === meta.examId && m.evidence === meta.evidence) continue;
      return { ok: false, error: 'GROUP_PRECONDITION_FAILED', questionId, moduleId: mid, state: m.state, examId: m.examId || null, evidence: m.evidence || null };
    }
  }
  const completed = [];
  for (const mid of rule.moduleIds) {
    try {
      const r = setModuleState(mid, 'done_ext', meta);
      completed.push({ moduleId: mid, skipped: !!r.skipped, txnId: r.txnId || null });
    } catch (e) {
      return { ok: false, error: e.code || e.message, questionId, completed, failed: mid, message: e.message };
    }
  }
  return { ok: true, questionId, completed };
}

/** 回滚三卡同题：仅用同一 examId 把已完成卡退回 partial（需提供 evidence） */
function rollbackQuestion(questionId, examId, meta = {}) {
  const RP = require('./examRulePack');
  const rule = RP.getRule(questionId);
  if (!rule) return { ok: false, error: 'QUESTION_NOT_FOUND', questionId };
  if (!examId) return { ok: false, error: 'EXAM_ID_REQUIRED', questionId };
  const doc = readModules();
  const done = rule.moduleIds.filter((mid) => { const m = getModule(doc, mid); return m.state === 'done_ext' && m.examId === examId; });
  if (!done.length) return { ok: false, error: 'NOTHING_TO_ROLLBACK', questionId };
  const rolledBack = [];
  for (const mid of done) {
    try {
      const r = setModuleState(mid, 'partial', { examId, keepExamId: true, evidence: meta.evidence || 'group_rollback', reason: meta.reason || 'group_rollback', by: meta.by || null });
      rolledBack.push({ moduleId: mid, skipped: !!r.skipped, txnId: r.txnId || null });
    } catch (e) { return { ok: false, error: e.code || e.message, rolledBack, failed: mid, message: e.message }; }
  }
  return { ok: true, questionId, examId, rolledBack };
}

module.exports = {
  STATES, ALLOWED_TRANSITIONS, TASK_STATES, FIELD_ALLOW, APPROVAL_EVIDENCE, evidenceAllowed,
  readModules, getModuleState, setModuleState, setFieldApproval, repairFieldApprovalEvidence,
  reapExpired, reconcileStateLog, replayStateLog, appendAudit,
  readTasks, setTaskStatus, parseTaskKey,
  migrateQuestion, rollbackQuestion,
};
