#!/usr/bin/env node
'use strict';
/**
 * scripts/verify_g4_manifest.js — 第 155 条 v17 G4 信任锚校验（零模型、零业务写入）
 * 用法：
 *   node scripts/verify_g4_manifest.js             # 本地校验 config/g4-trust.json + exam/g4-manifest.json + 全部文件 sha256
 *   node scripts/verify_g4_manifest.js --remote    # 另核远程 annotated 冻结标签存在且 peeled commit 与锚点一致
 *   node scripts/verify_g4_manifest.js --json
 * 退出码：0 当且仅当校验通过；失败错误码 G4_TRUST_ANCHOR_INVALID / G4_MANIFEST_MISMATCH。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const V = require(path.join(ROOT, 'lib', 'examV17'));
const U = require(path.join(ROOT, 'lib', 'examUtil'));

function git(args, opts = {}) {
  return execFileSync('git', ['-C', opts.root || ROOT].concat(args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: opts.timeout || 20000 }).trim();
}

function checkRemote(root, tr, anchor) {
  const ref = 'refs/tags/' + tr.frozenTag;
  let out;
  try { out = git(['ls-remote', tr.remoteRef || 'origin', ref, ref + '^{}'], { root }); }
  catch (e) { return { ok: false, code: V.ERROR_CODES.G4_TRUST_ANCHOR_INVALID, reason: 'git ls-remote failed: ' + String(e.message || e).slice(0, 200) }; }
  const lines = out.split(/\r?\n/).filter(Boolean).map((l) => l.split(/\s+/));
  const tagLine = lines.find((x) => x[1] === ref);
  const peeledLine = lines.find((x) => x[1] === ref + '^{}');
  if (!tagLine || !peeledLine) return { ok: false, code: V.ERROR_CODES.G4_TRUST_ANCHOR_INVALID, reason: 'remote annotated tag or peeled commit missing for ' + ref };
  const remoteTagObject = tagLine[0];
  const remoteCommit = peeledLine[0];
  // 必须确实是 annotated tag（tag 对象 != 解引用后的 commit）
  if (remoteTagObject === remoteCommit) return { ok: false, code: V.ERROR_CODES.G4_TRUST_ANCHOR_INVALID, reason: 'remote tag is lightweight, annotated required' };
  if (!anchor || !anchor.freezeCommit) return { ok: false, code: V.ERROR_CODES.G4_TRUST_ANCHOR_INVALID, reason: 'outbox/evidence/g4-anchor.json missing freezeCommit' };
  if (anchor.freezeCommit !== remoteCommit) return { ok: false, code: V.ERROR_CODES.G4_TRUST_ANCHOR_INVALID, reason: 'freezeCommit mismatch remote peeled commit' };
  if (anchor.tagObjectSha && anchor.tagObjectSha !== remoteTagObject) return { ok: false, code: V.ERROR_CODES.G4_TRUST_ANCHOR_INVALID, reason: 'tagObjectSha mismatch' };
  if (anchor.frozenTag !== tr.frozenTag || anchor.manifestSha256 !== tr.manifestSha256) return { ok: false, code: V.ERROR_CODES.G4_TRUST_ANCHOR_INVALID, reason: 'anchor/trust mismatch' };
  // 校验冻结 commit 中的 manifest 与 trust 锚一致（若对象存在本地）
  try {
    const blob = git(['show', remoteCommit + ':exam/g4-manifest.json'], { root });
    const remoteManifest = JSON.parse(blob);
    if (V.manifestDigest(remoteManifest) !== tr.manifestSha256 || remoteManifest.manifestSha256 !== tr.manifestSha256) return { ok: false, code: V.ERROR_CODES.G4_MANIFEST_MISMATCH, reason: 'remote manifest digest mismatch' };
  } catch (e) {
    return { ok: false, code: V.ERROR_CODES.G4_MANIFEST_MISMATCH, reason: 'cannot read manifest from freezeCommit: ' + String(e.message || e).slice(0, 160) };
  }
  return { ok: true, remoteTagObject, remoteCommit };
}

function main() {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const root = rootIdx >= 0 ? path.resolve(args[rootIdx + 1]) : ROOT;
  const local = V.verifyG4Trust(root);
  let remote = null;
  if (local.ok && args.includes('--remote')) {
    const anchorPath = path.join(root, 'outbox', 'evidence', 'g4-anchor.json');
    const anchor = fs.existsSync(anchorPath) ? JSON.parse(fs.readFileSync(anchorPath, 'utf8')) : null;
    const trust = JSON.parse(fs.readFileSync(path.join(root, 'config', 'g4-trust.json'), 'utf8')).g4TrustRemote;
    remote = checkRemote(root, trust, anchor);
  }
  const ok = local.ok && (remote == null || remote.ok);
  const out = { ok, code: local.code || (remote && remote.code) || null, local, remote, checkedAt: new Date().toISOString(), modelCalls: 0 };
  if (args.includes('--json')) console.log(JSON.stringify(out, null, 2));
  else console.log('[G4 verify] ' + (ok ? 'OK' : 'FAIL') + ' ' + JSON.stringify({ code: out.code, local: local.ok, reason: local.reason || (remote && remote.reason) || null, manifestSha256: local.digest || null, remote: remote && remote.ok }));
  process.exit(ok ? 0 : 1);
}
if (require.main === module) main();
module.exports = { checkRemote };