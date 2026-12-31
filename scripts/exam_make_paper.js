/**
 * scripts/exam_make_paper.js — 第 135 条 试卷化 P0：出卷器（读模板 → 填空 → 脱敏审计 → 落盘卷子）
 * 用法：node scripts/exam_make_paper.js --spec exam/papers/specs/M099.json [--out exam/papers] [--print]
 *   生成：exam/papers/<module>/<examId>.md（卷首三行由本脚本计算，不手填）；exam/audit/<examId>-export.json（脱敏审计）
 *   --check <paper.md>：只核卷（examIngest.verifyPaper + 路径），不出卷
 * 不调用模型、不写 feed、不改台账。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const E = require('../lib/examIngest');
const U = require('../lib/examUtil');

const PRIVACY_PATTERNS = [
  { re: /[A-Za-z]:\\Users\\|\/home\/|\/Users\//, why: '本机绝对路径' },
  { re: /\bsk-[A-Za-z0-9_-]{10,}|\bBearer\s+[A-Za-z0-9._-]{10,}/i, why: '密钥 / Token' },
  { re: /\b(cookie|set-cookie)\b/i, why: 'Cookie' },
  { re: /持仓(金额|市值|成本)|买入成本|账户余额|资金账号/, why: '持仓 / 账户信息' },
];
function privacyAudit(text) {
  const hits = [];
  for (const p of PRIVACY_PATTERNS) if (p.re.test(text)) hits.push(p.why);
  return { ok: hits.length === 0, hits };
}

function fill(template, vars) {
  return template.replace(/\{\{(\w+)\}\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : m));
}

function makePaper(spec, opts = {}) {
  if (!/^M\d{3}$/.test(String(spec.module))) throw new Error('spec.module 须为 M+3 位数字');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(String(spec.targetSlug)) || String(spec.targetSlug).includes('..')) throw new Error('spec.targetSlug 不安全');
  const date = String(spec.date || (spec.collectDate || '').replace(/-/g, ''));
  if (!/^\d{8}$/.test(date)) throw new Error('spec.date 须为 YYYYMMDD');
  const ttlKind = (spec.ttl && spec.ttl.kind) || 'opinion';
  const windowKind = (spec.window && spec.window.kind) || 'default';
  const vu = E.computeValidUntil(ttlKind, spec.collectDate);
  const ws = E.windowStart(windowKind, spec.collectDate);
  const snapshot = Array.isArray(spec.snapshot) ? spec.snapshot.map((s) => '- ' + s).join('\n') : String(spec.snapshot || '');
  const audit = privacyAudit([spec.question, snapshot, spec.basis].join('\n'));
  if (!audit.ok && !opts.allowPrivacyHits) throw new Error('脱敏审计未通过：' + audit.hits.join('、'));
  const vars = {
    module: spec.module, targetSlug: spec.targetSlug, date, title: spec.title || '', question: spec.question || '',
    snapshot, basis: spec.basis || '未声明（以卷面数据为准）',
    allowedSources: (spec.allowedDomains || U.loadRules().sources.defaultAllowedDomains).map((d) => '- ' + d).join('\n'),
    window: `${windowKind}（起点 ${ws || '以上次官方发布日为准'}；收卷日 ${spec.collectDate}）`,
    ttl: `${ttlKind} → validUntil = ${vu.validUntil}（北京时间）`, collectDate: spec.collectDate, validUntil: vu.validUntil,
    partialPolicy: spec.examSchema && spec.examSchema.partialPolicy === 'degrade' ? 'degrade' : 'reject',
    answerTemplate: JSON.stringify(spec.answerTemplate || { examId: '<examId>', fields: {}, sources: [] }, null, 2),
    examSchema: JSON.stringify(spec.examSchema, null, 2),
  };
  const tpl = fs.readFileSync(path.join(U.PATHS.examDir, 'templates', 'paper.md'), 'utf8');
  // 模板自带的卷首三行 + `---` 只是占位说明，不进正文；正文 = 首个单独成行 `---` 之后的部分（卷首由本脚本按哈希重新计算）
  const tplLines = tpl.replace(/\r\n?/g, '\n').split('\n');
  const sep = tplLines.findIndex((l) => l === '---');
  if (sep < 0) throw new Error('paper.md 模板缺少单独成行 ---');
  const body = E.normalizePaperBody(fill(tplLines.slice(sep + 1).join('\n'), vars));
  const paperId = `${spec.module}-${spec.targetSlug}-${date}`;
  const sha = E.shaOfBody(body);
  const examId = E.examIdFor(paperId, sha);
  const text = `examId: ${examId}\npaperId: ${paperId}\npaperSha256: ${sha}\n---\n${body}`;
  return { examId, paperId, paperSha256: sha, text, validUntil: vu, windowStart: ws, audit };
}

function writePaper(made) {
  const paper = { module: made.paperId.split('-')[0] };
  const file = E.paperPath({ module: paper.module, examId: made.examId });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, made.text, 'utf8');
  const auditFile = path.join(U.PATHS.audit, `${made.examId}-export.json`);
  fs.mkdirSync(U.PATHS.audit, { recursive: true });
  fs.writeFileSync(auditFile, JSON.stringify({ examId: made.examId, ts: U.bjDateTime(), privacyAudit: made.audit, whitelist: '行情/财务数值/自选只到代码' }, null, 2) + '\n', 'utf8');
  return { file, auditFile };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const get = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  if (get('--check')) {
    const r = E.verifyPaper(fs.readFileSync(get('--check'), 'utf8'), { expectPath: get('--check') });
    console.log('[exam_make_paper] 核卷通过', r.paper.examId, r.paper.paperSha256.slice(0, 8));
    process.exit(0);
  }
  const specPath = get('--spec');
  if (!specPath) { console.error('用法：--spec <spec.json> | --check <paper.md>'); process.exit(2); }
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  const made = makePaper(spec, { allowPrivacyHits: argv.includes('--allow-privacy-hits') });
  const w = writePaper(made);
  const verified = E.verifyPaper(fs.readFileSync(w.file, 'utf8'), { expectPath: w.file });
  console.log(JSON.stringify({ file: w.file, auditFile: w.auditFile, examId: made.examId, paperSha256: made.paperSha256, validUntil: made.validUntil, windowStart: made.windowStart, verified: verified.ok }));
  if (get('--print')) console.log('\n----- 卷子全文 -----\n' + made.text);
}

module.exports = { makePaper, writePaper, privacyAudit, fill };
