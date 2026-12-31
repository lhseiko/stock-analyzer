/**
 * scripts/test_152_field_evidence_preserve.js — 第 152 条旧红回归修复
 * 覆盖：字段到期保留 evidence、同 examId 继承、prev 空值防御、旧 examId 守卫、approved 幂等、
 * reaper 仅 prepare+commit 两行、受控历史修复 repairFieldApprovalEvidence 成功/幂等/全负例/审计失败回滚。
 * 零网络、零业务模型；只写沙箱 tmp/test-152-field-evidence-<pid>，不写生产 exam/ 与 data/。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const PROD_MODULES = path.join(ROOT, 'exam', 'modules.json');
const BASE_MODULES_RAW = fs.readFileSync(PROD_MODULES, 'utf8');
const EV141 = 'dialogue/141-试卷化P2/14-验收-Trae.md';
const M006_EXAM = 'M006-600909-20261225-716999d5';
const M015_EXAM = 'M015-WEEK-2026-W52-20261225-4ca43866';

const SANDBOX = path.join(ROOT, 'tmp', 'test-152-field-evidence-' + process.pid);
const EXAM_DIR = path.join(SANDBOX, 'exam');
const FEED_DIR = path.join(SANDBOX, 'data', 'feed', 'exam');
const DATA_DIR = path.join(SANDBOX, 'data', 'exam');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(path.join(EXAM_DIR, 'ledger'), { recursive: true });
fs.mkdirSync(FEED_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
process.env.SA_EXAM_DIR = EXAM_DIR;
process.env.SA_EXAM_FEED_DIR = FEED_DIR;
process.env.SA_EXAM_DATA_DIR = DATA_DIR;
delete process.env.EXAM_OUTSOURCE;

const U = require('../lib/examUtil');
const L = require('../lib/examLedger');

const realLog = console.log;
let pass = 0, fail = 0;
function t(name, fn) {
  try { const note = fn(); pass += 1; realLog('  ✓ ' + name + (note !== undefined ? '  ' + (typeof note === 'string' ? note : JSON.stringify(note)) : '')); }
  catch (e) { fail += 1; realLog('  ✗ ' + name + ' → ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e)); }
}
function okIf(v, msg) { if (!v) throw new Error(msg || '期望为真'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || '不相等') + `：实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}`); }
function eqJson(a, b, msg) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || '对象不相等') + '：实际 ' + JSON.stringify(a).slice(0, 300) + ' / 期望 ' + JSON.stringify(b).slice(0, 300)); }
function rejects(fn, code) {
  try { fn(); } catch (e) {
    if (code && !String(e.code || e.message).includes(code)) throw new Error('错误码不符：期望 ' + code + '，实际 ' + (e.code || e.message));
    return e;
  }
  throw new Error('应抛错但未抛（期望 ' + code + '）');
}
const shaFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const jl = (p) => fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
const modPath = () => path.join(EXAM_DIR, 'modules.json');
const logPath = () => path.join(EXAM_DIR, 'state-log.jsonl');
const repPath = () => path.join(EXAM_DIR, 'ledger', 'fieldEvidenceRepair.jsonl');
const backupPath = () => path.join(SANDBOX, 'backup-modules.json');

function rec(status, examId, evidence, validUntil) {
  return { status, examId, validUntil: validUntil || '2026-12-28 09:15:00', reviewRound: 1, evidence, updatedAt: '2026-12-28 10:33:00' };
}
function resetFixture(opts = {}) {
  const doc = JSON.parse(BASE_MODULES_RAW);
  const setRec = (id, r) => {
    const m = doc.modules.find((x) => x.moduleId === id);
    if (!m) throw new Error('fixture missing ' + id);
    if (r === undefined) { delete m.fieldApprovals; }
    else { m.fieldApprovals = m.fieldApprovals || {}; m.fieldApprovals.extRead = r; }
  };
  setRec('M006', opts.m006);
  setRec('M015', opts.m015);
  if (opts.m006State) doc.modules.find((x) => x.moduleId === 'M006').state = opts.m006State;
  if (opts.m015State) doc.modules.find((x) => x.moduleId === 'M015').state = opts.m015State;
  fs.writeFileSync(modPath(), JSON.stringify(doc, null, 2) + '\n', 'utf8');
  const logLines = opts.stateLogLines || [];
  fs.writeFileSync(logPath(), logLines.join('\n') + (logLines.length ? '\n' : ''), 'utf8');
  fs.rmSync(repPath(), { recursive: true, force: true });
  fs.rmSync(path.join(EXAM_DIR, 'ledger', 'reaper.jsonl'), { force: true });
  fs.rmSync(path.join(EXAM_DIR, '.lock'), { force: true });
  fs.writeFileSync(backupPath(), JSON.stringify(doc), 'utf8');
}
const dummyLog = (n) => Array.from({ length: n }, (_, i) => JSON.stringify({ phase: 'dummy', i: i + 1 }));

realLog('[152] 字段 evidence 保留与受控历史修复沙箱测试');

t('T1 到期保留 evidence：approved→reaper expired 后 evidence 仍在、顶层 mixed；prepare 带 evidence；reaper 仅追加 prepare+commit 2 行', () => {
  const baseRows = [{ phase: 'baseline', i: 1 }, { phase: 'baseline', i: 2 }];
  resetFixture({
    m006: rec('approved', M006_EXAM, EV141, '2026-12-28 09:15:00'),
    m015: rec('approved', M015_EXAM, EV141, '2026-12-30 09:15:00'),
    stateLogLines: baseRows.map((r) => JSON.stringify(r)),
  });
  const rep = L.reapExpired(new Date('2026-12-29T05:00:00Z'), { readFeed: () => null });
  eq(rep.count, 1, '仅 M006 到期');
  const m6 = L.getModuleState('M006');
  eq(m6.state, 'mixed', 'M006 顶层仍 mixed');
  eq(m6.fieldApprovals.extRead.status, 'expired', 'M006 extRead 应 expired');
  eq(m6.fieldApprovals.extRead.evidence, EV141, '到期后 evidence 必须保留');
  const m15 = L.getModuleState('M015');
  eq(m15.fieldApprovals.extRead.status, 'approved', '未到期 M015 不变');
  const rows = jl(logPath());
  eq(rows.length, 4, '基线 2 行 + reaper 1 笔 prepare+commit 2 行');
  eqJson(rows.slice(0, 2), baseRows, '历史日志不得修改/删除');
  eq(rows[2].phase, 'prepare'); eq(rows[3].phase, 'commit');
  eq(rows[2].scope, 'field'); eq(rows[2].moduleId, 'M006');
  eq(rows[2].evidence, EV141, '新 prepare 日志必须带实际生效 evidence');
});

t('T2 同 examId expired 不传 evidence 继承旧 evidence；prev=null 不抛异常', () => {
  resetFixture({ m006: rec('approved', M006_EXAM, EV141), m015: undefined });
  const r = L.setFieldApproval('M006', 'extRead', { status: 'expired', examId: M006_EXAM, validUntil: '2026-12-28 09:15:00', reviewRound: 1, reason: 'ttl_expired', by: 'reaper' });
  eq(r.skipped, false);
  const m6 = L.getModuleState('M006');
  eq(m6.fieldApprovals.extRead.status, 'expired');
  eq(m6.fieldApprovals.extRead.evidence, EV141, '未传 evidence 时应继承同 examId 旧值');
  const rows = jl(logPath());
  eq(rows[0].evidence, EV141, '继承值须写入 prepare 日志');
  // prev=null（无旧字段审批）approved 不传 evidence：不得抛异常，evidence 写 null
  resetFixture({ m006: undefined, m015: undefined });
  const r2 = L.setFieldApproval('M006', 'extRead', { status: 'approved', examId: M006_EXAM, validUntil: '2026-12-31 09:15:00', reviewRound: 1 });
  eq(r2.skipped, false);
  eq(L.getModuleState('M006').fieldApprovals.extRead.evidence, null, 'prev=null 且未传 evidence 应写 null');
});

t('T3 旧 examId 到期守卫仍返回 examId-guard，不影响新卷', () => {
  resetFixture({ m006: rec('approved', 'M006-new-exam', EV141, '2026-12-31 09:15:00') });
  const r = L.setFieldApproval('M006', 'extRead', { status: 'expired', examId: 'M006-old-exam', validUntil: '2026-12-28 09:15:00', reviewRound: 1 });
  eq(r.skipped, true); eq(r.reason, 'examId-guard');
  const m6 = L.getModuleState('M006');
  eq(m6.fieldApprovals.extRead.status, 'approved');
  eq(m6.fieldApprovals.extRead.examId, 'M006-new-exam');
  eq(m6.fieldApprovals.extRead.evidence, EV141);
  eq(jl(logPath()).length, 0, '守卫拒绝不得写 state-log');
});

t('T4 approved 同键幂等 skipped:true；再次调用不追加 state-log', () => {
  resetFixture({ m006: undefined, m015: undefined });
  const args = { status: 'approved', examId: M006_EXAM, validUntil: '2026-12-31 09:15:00', reviewRound: 1, evidence: EV141 };
  const r1 = L.setFieldApproval('M006', 'extRead', args);
  eq(r1.skipped, false);
  const before = fs.readFileSync(logPath(), 'utf8');
  const r2 = L.setFieldApproval('M006', 'extRead', args);
  eq(r2.skipped, true);
  eq(fs.readFileSync(logPath(), 'utf8'), before, '幂等跳过不得追加 state-log');
});

t('T5 repairFieldApprovalEvidence 成功：仅改 evidence，updatedAt/lastTxn/state-log 不变，审计字段齐全；重复运行 skipped 不增行', () => {
  resetFixture({ m006: rec('expired', M006_EXAM, null), m015: rec('expired', M015_EXAM, null), stateLogLines: dummyLog(42) });
  const beforeBuf = fs.readFileSync(modPath());
  const beforeDoc = JSON.parse(beforeBuf.toString('utf8'));
  const beforeLog = fs.readFileSync(logPath(), 'utf8');
  const beforeSha = shaFile(modPath());
  const meta = { examId: M006_EXAM, evidence: EV141, reason: '152 修复 12-28 reaper 到期清空字段 evidence 的历史回填', by: '豆包', sourceBackup: backupPath() };
  const r = L.repairFieldApprovalEvidence('M006', 'extRead', meta);
  eq(r.skipped, false);
  okIf(r.repairId && r.repairId.startsWith('repair-'), 'repairId 应为独立 id');
  eq(r.moduleId, 'M006'); eq(r.field, 'extRead'); eq(r.examId, M006_EXAM); eq(r.evidence, EV141);
  eq(r.modulesShaBefore, beforeSha, 'before sha 应与修复前一致');
  const afterBuf = fs.readFileSync(modPath());
  eq(r.modulesShaAfter, shaFile(modPath()), 'after sha 应与修复后一致');
  okIf(!beforeBuf.equals(afterBuf), 'modules.json 应发生一次写入');
  const afterDoc = JSON.parse(afterBuf.toString('utf8'));
  const bm = beforeDoc.modules.find((x) => x.moduleId === 'M006');
  const am = afterDoc.modules.find((x) => x.moduleId === 'M006');
  eq(am.fieldApprovals.extRead.evidence, EV141);
  eqJson(am.fieldApprovals.extRead, Object.assign({}, bm.fieldApprovals.extRead, { evidence: EV141 }), '仅 evidence 改变');
  eq(am.updatedAt, bm.updatedAt, '模块 updatedAt 不变');
  eq(am.lastTxn, bm.lastTxn, '模块 lastTxn 不变');
  eq(am.state, bm.state, '模块 state 不变');
  const clone = JSON.parse(JSON.stringify(beforeDoc));
  clone.modules.find((x) => x.moduleId === 'M006').fieldApprovals.extRead.evidence = EV141;
  eqJson(afterDoc, clone, '除 M006 extRead.evidence 外全文件不得有差异');
  eq(fs.readFileSync(logPath(), 'utf8'), beforeLog, 'state-log 不得变化');
  const audit = jl(repPath());
  eq(audit.length, 1, 'repair 审计应恰新增 1 行');
  const a = audit[0];
  eq(a.kind, 'field-evidence-backfill'); eq(a.moduleId, 'M006'); eq(a.field, 'extRead'); eq(a.examId, M006_EXAM);
  eqJson(a.before, { status: 'expired', evidence: null, updatedAt: bm.fieldApprovals.extRead.updatedAt });
  eqJson(a.after, { status: 'expired', evidence: EV141 });
  eq(a.reason, meta.reason); eq(a.by, '豆包'); eq(a.sourceBackup, backupPath());
  eq(a.modulesShaBefore, beforeSha); eq(a.modulesShaAfter, r.modulesShaAfter);
  eq(a.stateLogLinesBefore, 42); eq(a.stateLogLinesAfter, 42);
  okIf(a.ts && a.repairId === r.repairId, '审计 ts/repairId 字段');
  // 重复运行：skipped 不重复写审计、不重复写盘
  const afterBuf2 = fs.readFileSync(modPath());
  const r2 = L.repairFieldApprovalEvidence('M006', 'extRead', meta);
  eq(r2.skipped, true); eq(r2.reason, 'already-set');
  eq(fs.readFileSync(modPath()).equals(afterBuf2), true, '重复运行不得再写 modules');
  eq(jl(repPath()).length, 1, '重复运行不得追加审计');
  eq(fs.readFileSync(logPath(), 'utf8'), beforeLog, '重复运行不得改 state-log');
  // M015 正例
  const r15 = L.repairFieldApprovalEvidence('M015', 'extRead', Object.assign({}, meta, { examId: M015_EXAM }));
  eq(r15.skipped, false);
  eq(L.getModuleState('M015').fieldApprovals.extRead.evidence, EV141);
  eq(jl(repPath()).length, 2);
});

t('T6 repair 全负例 fail-closed：不改 modules / state-log / 审计', () => {
  function snap() { return { mod: shaFile(modPath()), log: fs.readFileSync(logPath(), 'utf8'), audit: fs.existsSync(repPath()) ? fs.readFileSync(repPath(), 'utf8') : null }; }
  function expectCase(label, code, fixtureOpts, moduleId, field, meta) {
    resetFixture(Object.assign({ m006: rec('expired', M006_EXAM, null), m015: rec('expired', M015_EXAM, null), stateLogLines: dummyLog(42) }, fixtureOpts || {}));
    const before = snap();
    rejects(() => L.repairFieldApprovalEvidence(moduleId, field, Object.assign({ examId: M006_EXAM, evidence: EV141, reason: 'r', by: '豆包', sourceBackup: backupPath() }, meta || {})), code);
    const after = snap();
    eq(after.mod, before.mod, label + ' modules 不得变');
    eq(after.log, before.log, label + ' state-log 不得变');
    eq(after.audit, before.audit, label + ' 审计不得变');
  }
  expectCase('非 M006/M015', 'MODULE_NOT_ALLOWED', null, 'M010', 'extRead', { examId: 'x' });
  expectCase('非 extRead 字段', 'FIELD_NOT_ALLOWED', null, 'M006', 'summary', {});
  expectCase('当前非 expired', 'FIELD_NOT_EXPIRED', { m006: rec('approved', M006_EXAM, null) }, 'M006', 'extRead', {});
  expectCase('examId 不匹配', 'EXAM_ID_MISMATCH', null, 'M006', 'extRead', { examId: 'M006-other' });
  expectCase('evidence 非白名单', 'EVIDENCE_NOT_ALLOWED', null, 'M006', 'extRead', { evidence: 'dialogue/999-不存在/14-验收-Trae.md' });
  expectCase('已有非空不同 evidence', 'EVIDENCE_ALREADY_SET', { m006: rec('expired', M006_EXAM, 'dialogue/138-复盘转正式/14-验收-Trae.md') }, 'M006', 'extRead', {});
  expectCase('缺 reason', 'REPAIR_META_REQUIRED', null, 'M006', 'extRead', { reason: '' });
  expectCase('缺 by', 'REPAIR_META_REQUIRED', null, 'M006', 'extRead', { by: '   ' });
  expectCase('缺 sourceBackup', 'REPAIR_META_REQUIRED', null, 'M006', 'extRead', { sourceBackup: '' });
  expectCase('sourceBackup 不存在', 'SOURCE_BACKUP_MISSING', null, 'M006', 'extRead', { sourceBackup: path.join(SANDBOX, 'no-such-backup.json') });
  expectCase('stateLogLinesBefore≠42', 'STATE_LOG_LINES_UNEXPECTED', { stateLogLines: dummyLog(41) }, 'M006', 'extRead', {});
  expectCase('模块非 mixed', 'MODULE_NOT_MIXED', { m006State: 'done_ext' }, 'M006', 'extRead', {});
});

t('T7 审计追加失败：锁内恢复 modules 原字节并抛 REPAIR_AUDIT_FAILED', () => {
  resetFixture({ m006: rec('expired', M006_EXAM, null), m015: rec('expired', M015_EXAM, null), stateLogLines: dummyLog(42) });
  const beforeBuf = fs.readFileSync(modPath());
  const beforeLog = fs.readFileSync(logPath(), 'utf8');
  // 让 appendLineSync 打开追加路径失败：把目标路径做成目录
  fs.mkdirSync(repPath(), { recursive: true });
  const e = rejects(() => L.repairFieldApprovalEvidence('M006', 'extRead', { examId: M006_EXAM, evidence: EV141, reason: 'r', by: '豆包', sourceBackup: backupPath() }), 'REPAIR_AUDIT_FAILED');
  okIf(String(e.message).includes('已回滚'), '错误应说明已回滚');
  okIf(fs.readFileSync(modPath()).equals(beforeBuf), '审计失败后 modules 必须恢复为原字节');
  eq(fs.readFileSync(logPath(), 'utf8'), beforeLog, 'state-log 不得变');
  fs.rmSync(repPath(), { recursive: true, force: true });
  eq(fs.existsSync(path.join(EXAM_DIR, '.lock')), false, '锁应已释放');
});

realLog('\n结果：通过 ' + pass + ' / 失败 ' + fail + '（共 ' + (pass + fail) + '）');
try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch (_) {}
process.exit(fail ? 1 : 0);
