#!/usr/bin/env node
'use strict';

/**
 * 第161条：应急中文答卷真实导入后的可复现校验器。
 * 用法：
 *   node scripts/exam_emergency_validate.js --package <pkgId> [--file-no 1]
 *     [--import <impId>] [--reparse] [--collect-date YYYY-MM-DD]
 *     [--platform doubao_emergency] [--attestation doubao_emergency_file]
 *     [--out evidence/xxx.json]
 *
 * 这里不创建阅卷 grant、不写正式 feed；只做解析版本迁移、旧 Bridge 校验、
 * M023 严格形状检查和来源域名审计，并把结果落 JSON 证据。
 */

const fs = require('fs');
const path = require('path');
const E = require('../lib/examEmergency');
const Spec = require('../lib/examPaperSpecV17');
const Bridge = require('../lib/examV17IngestBridge');
const Util = require('../lib/examUtil');

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else { args[key] = next; i += 1; }
    }
  }
  return args;
}

function hostAllowed(host, domains) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  return domains.some((d) => {
    const base = String(d).toLowerCase().replace(/^\*\./, '');
    return h === base || h.endsWith(`.${base}`);
  });
}

function auditSources(raw, domains) {
  const urls = [...String(raw || '').matchAll(/https?:\/\/[^\s，,。；;）)】\]]+/g)].map((m) => m[0]);
  const seen = new Set();
  const items = [];
  for (const url of urls) {
    if (seen.has(url)) continue;
    seen.add(url);
    let host = null;
    let validUrl = true;
    try { host = new URL(url).hostname.toLowerCase(); } catch (_) { validUrl = false; }
    items.push({ url, host, validUrl, domainAllowed: host ? hostAllowed(host, domains) : false });
  }
  return {
    urlCount: items.length,
    allowedCount: items.filter((x) => x.domainAllowed).length,
    disallowedHosts: [...new Set(items.filter((x) => !x.domainAllowed).map((x) => x.host).filter(Boolean))],
    invalidUrls: items.filter((x) => !x.validUrl).map((x) => x.url),
    items,
    publicLinkMissingMentions: (String(raw || '').match(/未提供公开网页链接|公开链接无法确认|链接无法确认/g) || []).length,
    note: 'M023 现行 AC/Schema 的来源字段名为 evidence，旧 Bridge 只对 sources 数组执行域名/日期窗口校验；本审计是第161条应急链路的额外显式门禁，不把短链伪装成已通过原始域名白名单。',
  };
}

function strictM023Shape(answer) {
  const issues = [];
  for (const key of ['technicalSummary', 'levels', 'evidence', 'asOf']) {
    if (!(key in answer)) issues.push({ code: 'MISSING_FIELD', field: key });
  }
  if (answer.technicalSummary !== undefined && (typeof answer.technicalSummary !== 'string' || !answer.technicalSummary.trim())) {
    issues.push({ code: 'BAD_TYPE', field: 'technicalSummary', expected: 'non-empty string' });
  }
  for (const key of ['levels', 'evidence']) {
    if (answer[key] !== undefined && !Array.isArray(answer[key])) {
      issues.push({ code: 'BAD_TYPE', field: key, expected: 'array' });
    } else if (Array.isArray(answer[key]) && answer[key].length === 0) {
      issues.push({ code: 'EMPTY_ARRAY', field: key });
    }
  }
  if (answer.asOf !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(answer.asOf))) {
    issues.push({ code: 'BAD_DATE', field: 'asOf', expected: 'YYYY-MM-DD' });
  }
  return { ok: issues.length === 0, issues };
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.package) throw new Error('--package is required');
  const fileNo = Number(args['file-no'] || 1);
  const store = new E.EmergencyStore();
  let pkg = store.getPackage(args.package);
  let record = args.import
    ? pkg.imports.find((x) => x.importId === args.import)
    : pkg.imports.filter((x) => Number(x.fileNo) === fileNo).at(-1);
  if (!record) throw Object.assign(new Error('IMPORT_NOT_FOUND'), { code: 'IMPORT_NOT_FOUND' });

  let reparse = null;
  if (args.reparse) {
    reparse = store.reparseImport(args.package, record.importId);
    pkg = store.getPackage(args.package);
    record = pkg.imports.find((x) => x.importId === record.importId);
  }

  const examId = record.examIds[0];
  const answer = record.normalized && record.normalized[examId];
  if (!answer) {
    const result = { ok: false, code: 'NO_NORMALIZED_ANSWER', packageId: args.package, importId: record.importId, issues: record.issues };
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = 2;
    return;
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(store.packageDir(args.package), 'manifest.json'), 'utf8'));
  const mf = manifest.files.find((x) => Number(x.fileNo) === fileNo);
  const paperFile = pkg.files.find((x) => Number(x.fileNo) === fileNo);
  const contracts = Spec.loadContracts();
  const contract = contracts.modules[mf.moduleId];
  const rules = Util.loadRules();
  const allowedDomains = rules.sources.defaultAllowedDomains;
  const collectDate = args['collect-date'] || '2026-12-31';
  const raw = fs.readFileSync(path.join(store.packageDir(args.package), record.originalPath), 'utf8');

  const question = (mf.questions || []).find((x) => x.examId === examId) || mf.questions[0];
  const paper = {
    examId,
    module: mf.moduleId,
    questionHash: question && question.questionHash,
    paperSha256: paperFile && paperFile.paperSha256,
    allowedDomains,
    collectDate,
    windowKind: 'market',
    ttlKind: 'market',
  };
  const transportMeta = {
    attestedPlatform: args.platform || record.takerPlatform || 'doubao_emergency',
    attestation: args.attestation || record.attestation || 'doubao_emergency_file',
    dispatchId: args.package,
    sessionId: record.importId,
    humanSavedOnce: record.transport === 'M_A_FILE',
    automaticFileTransport: record.transport === 'M_B_DIR' || record.transport === 'M_B_HTTP',
    transport: record.transport,
    source: record.source,
  };

  const bridge = Bridge.validateV17Answer({
    contract,
    paper,
    answer,
    transportMeta,
    collectDate,
    now: args.now || new Date().toISOString(),
  });
  const strictShape = strictM023Shape(answer);
  const sourceAudit = auditSources(raw, allowedDomains);
  const sourceGate = sourceAudit.disallowedHosts.length === 0 && sourceAudit.invalidUrls.length === 0;

  const result = {
    schemaVersion: 'r161-a12-validation-v1',
    validatedAt: new Date().toISOString(),
    packageId: args.package,
    eventId: pkg.eventId || null,
    fileNo,
    importId: record.importId,
    examId,
    moduleId: mf.moduleId,
    sourceReplyHash: record.sourceReplyHash,
    parserVersion: record.parserVersion,
    reparsed: reparse ? { at: record.reparsedAt, issues: reparse.issues, state: reparse.importRecord.state } : null,
    storedState: record.state,
    importIssues: record.issues,
    bridge: {
      ok: bridge.ok,
      level: bridge.level,
      code: bridge.code,
      errors: bridge.errors,
      collectDate: bridge.collectDate,
      windowStart: bridge.windowStart,
      validUntil: bridge.validUntil,
      attestedPlatform: bridge.attestedPlatform,
      platform: bridge.platform,
      transportMetaDigest: bridge.transportMetaDigest,
    },
    strictM023Shape: strictShape,
    sourceAudit,
    gates: {
      importParsed: record.state === 'IMPORTED' && record.issues.length === 0,
      legacyBridge: bridge.ok === true,
      strictShape: strictShape.ok,
      sourceDomainAutoPass: sourceGate,
      readyForGrantedHumanReview: bridge.ok === true && strictShape.ok && record.state === 'IMPORTED',
      candidateWritten: false,
      grantCreated: false,
    },
    normalizedPreview: {
      technicalSummaryChars: answer.technicalSummary ? answer.technicalSummary.length : 0,
      levelsCount: Array.isArray(answer.levels) ? answer.levels.length : null,
      evidenceCount: Array.isArray(answer.evidence) ? answer.evidence.length : null,
      asOf: answer.asOf,
      firstLevel: Array.isArray(answer.levels) ? answer.levels[0] || null : null,
      firstEvidence: Array.isArray(answer.evidence) ? answer.evidence[0] || null : null,
    },
  };
  result.ok = result.gates.importParsed && result.gates.legacyBridge && result.gates.strictShape;
  result.needsDecision = !sourceGate;

  const json = JSON.stringify(result, null, 2);
  if (args.out) {
    const outPath = path.resolve(args.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, json + '\n', 'utf8');
  }
  console.log(json);
  if (!result.ok) process.exitCode = 2;
}

try {
  main();
} catch (err) {
  console.error(err && err.stack ? err.stack : String(err));
  process.exitCode = 1;
}
