#!/usr/bin/env node
'use strict';
/**
 * scripts/build_g4_manifest.js — 生成 exam/cutover.json、exam/g4-manifest.json、config/g4-trust.json
 * 纯本地零模型。清单文件列表固定为 24 套 prompt/schema + v17 配置 + 关键实现/验证脚本 + 启动脚本。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const V = require(path.join(ROOT, 'lib', 'examV17'));
const U = require(path.join(ROOT, 'lib', 'examUtil'));
const FROZEN_TAG = process.argv.includes('--tag') ? process.argv[process.argv.indexOf('--tag') + 1] : 'exam-v17-g4-20261230';

const MODULES = V.MODULE_IDS_24;
function cutoverDoc() {
  const modules = {};
  for (const id of MODULES) {
    let classification = 'full_outsource';
    if (id === 'M038') classification = 'partial';
    else if (['M006', 'M015', 'M124'].includes(id)) classification = 'mixed';
    else if (id === 'M014' || id === 'M016' || id === 'M097') classification = 'external_feed_raw';
    else if (id === 'M112') classification = 'mixed_external_fetch';
    modules[id] = {
      moduleId: id, classification,
      state: 'pending_external_feed_verified', externalFeedVerified: false, localDeleted: false,
      feedReady: false, localDeletedRequiresExternalFeedVerified: true,
      note: '未达 external_feed_verified 不得 local_deleted（本文件由 build_g4_manifest.js 生成，仅登记不伪造已验证）',
    };
  }
  return {
    version: 'v17', generatedAt: '2026-12-30', status: 'pre_cutover', cutoverExecuted: false,
    rule: '未达 external_feed_verified 不得 local_deleted；local_deleted 仅可在外部 feed 实测通过并回填后逐模块登记',
    modules,
  };
}

function protectedFiles() {
  const out = [];
  for (const id of MODULES) {
    const p = fs.existsSync(path.join(ROOT, 'exam', 'prompts', 'P-' + id + '-v1.v1.md')) ? 'P-' + id + '-v1' : 'FEED-' + id + '-v1';
    const s = fs.existsSync(path.join(ROOT, 'exam', 'schemas', 'S-' + id + '-v1.v1.json')) ? 'S-' + id + '-v1' : 'S-FEED-' + id + '-v1';
    out.push('exam/prompts/' + p + '.v1.md', 'exam/schemas/' + s + '.v1.json');
  }
  out.push(
    'config/exam-limits.json', 'exam/schedule.json', 'exam/limits.json', 'exam/answer-contracts.json', 'exam/cutover.json',
    'lib/examV17.js', 'lib/examLedger.js', 'lib/examGate.js', 'lib/examRoutes.js', 'lib/examReviewGate.js', 'lib/examUtil.js',
    'routes/aiRoutes.js', 'scripts/verify_g4_manifest.js', 'scripts/build_v17_exam_assets.js', 'scripts/build_g4_manifest.js',
    'scripts/check_outsource_readiness.js', 'start.vbs', 'start.bat', 'exam/modules.json',
    'public/js/examBadge.js', 'public/js/examFieldRenderers.js', 'public/js/stockReviewUI.js', 'public/js/notes.js', 'public/js/app.js',
    'config/exam-rules.json', 'package.json'
  );
  if (fs.existsSync(path.join(ROOT, 'package-lock.json'))) out.push('package-lock.json');
  return [...new Set(out)].filter((p) => fs.existsSync(path.join(ROOT, p)));
}

function main() {
  U.writeFileAtomic(path.join(ROOT, 'exam', 'cutover.json'), JSON.stringify(cutoverDoc(), null, 2) + '\n');
  const files = protectedFiles().sort().map((rel) => {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    return { path: rel, sha256: U.sha256(buf), bytes: buf.length };
  });
  const version = 'g4-v1';
  const digest = V.sha256Hex(V.canonicalize({ version, files }));
  const manifest = {
    version, frozenTag: FROZEN_TAG, createdAt: '2026-12-30', modelCalls: 0,
    digestAlgorithm: 'sha256(RFC8785-JCS({version,files:[{path,sha256,bytes}] sorted by path}))',
    manifestSha256: digest, files,
  };
  U.writeFileAtomic(path.join(ROOT, 'exam', 'g4-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const trust = {
    version: 'v17',
    g4TrustRemote: {
      enabled: true,
      remoteRef: 'origin',
      frozenTag: FROZEN_TAG,
      manifestSha256: digest,
      manifestPath: 'exam/g4-manifest.json',
      anchorPath: 'outbox/evidence/g4-anchor.json',
      protectionEvidencePath: 'outbox/evidence/g4-remote-protection.md',
      productionDefaultEnabled: true,
      failClosed: true,
      errorCode: 'G4_TRUST_ANCHOR_INVALID',
      note: '缺失/关闭/校验失败/哈希不符均报 G4_TRUST_ANCHOR_INVALID；生产默认 enabled=true',
    },
    protectedCount: files.length,
  };
  U.writeFileAtomic(path.join(ROOT, 'config', 'g4-trust.json'), JSON.stringify(trust, null, 2) + '\n');
  console.log(JSON.stringify({ ok: true, frozenTag: FROZEN_TAG, manifestSha256: digest, files: files.length, cutoverModules: MODULES.length }, null, 2));
}
if (require.main === module) main();
module.exports = { cutoverDoc, protectedFiles };