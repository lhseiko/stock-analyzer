#!/usr/bin/env node
// @test-scope: local
'use strict';
/** 第155条 v17 R1+R3 行为测试：G4 信任锚 ①–⑳ 负向/fail-closed + 远程保护证据实值/一致性（零模型） */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const H = require('./helpers/test155_v17');
const V = require('../lib/examV17');
const S = H.makeSuite('test_155_v15_g4_trust');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const mk = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), 'exam155-g4-' + tag + '-'));
function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}
function buildRoot(tag, opt = {}) {
  const root = mk(tag);
  const files = opt.files || [];
  const base = { version: 'g4-v1', files };
  const digest = V.manifestDigest(base);
  const manifest = Object.assign({}, base, { manifestSha256: digest });
  if (opt.mutateManifest) opt.mutateManifest(manifest);
  const tr = { enabled: opt.enabled !== false, remoteRef: opt.remoteRef === undefined ? 'origin' : opt.remoteRef, frozenTag: opt.frozenTag === undefined ? 'exam-test-r0' : opt.frozenTag, manifestSha256: opt.trustSha === undefined ? digest : opt.trustSha };
  if (opt.skipTrust) return { root, digest, manifest, files };
  writeFile(root, 'exam/g4-manifest.json', JSON.stringify(manifest, null, 2));
  if (opt.skipManifest) fs.rmSync(path.join(root, 'exam/g4-manifest.json'), { force: true });
  writeFile(root, 'config/g4-trust.json', JSON.stringify({ g4TrustRemote: tr }, null, 2));
  return { root, digest, manifest, files };
}
function entry(rel, content) { return { path: rel, sha256: sha(content), bytes: Buffer.byteLength(content) }; }
const status = (r) => r && r.ok === false ? r.code : 'OK';

// ① 缺信任配置
S.ok(status(V.verifyG4Trust(mk('missing-trust'))) === 'G4_TRUST_ANCHOR_INVALID', 'G4① 缺 config/g4-trust.json → G4_TRUST_ANCHOR_INVALID');
// ② 开关关闭
let t = buildRoot('disabled', { enabled: false }); S.ok(status(V.verifyG4Trust(t.root)) === 'G4_TRUST_ANCHOR_INVALID', 'G4② enabled=false → G4_TRUST_ANCHOR_INVALID');
// ③ remoteRef/frozenTag 缺失
t = buildRoot('no-ref', { remoteRef: null }); S.ok(status(V.verifyG4Trust(t.root)) === 'G4_TRUST_ANCHOR_INVALID', 'G4③ 缺 remoteRef → G4_TRUST_ANCHOR_INVALID');
t = buildRoot('no-tag', { frozenTag: '' }); S.ok(status(V.verifyG4Trust(t.root)) === 'G4_TRUST_ANCHOR_INVALID', 'G4③ 缺 frozenTag → G4_TRUST_ANCHOR_INVALID');
// ④ manifestSha 格式非法
t = buildRoot('bad-sha', { trustSha: 'not-a-sha' }); S.ok(status(V.verifyG4Trust(t.root)) === 'G4_TRUST_ANCHOR_INVALID', 'G4④ trust manifestSha256 非64位hex → G4_TRUST_ANCHOR_INVALID');
// ⑤ manifest 文件缺失
t = buildRoot('no-manifest', { skipManifest: true }); S.ok(status(V.verifyG4Trust(t.root)) === 'G4_TRUST_ANCHOR_INVALID', 'G4⑤ 缺 exam/g4-manifest.json → G4_TRUST_ANCHOR_INVALID');
// ⑥ manifest files 为空
t = buildRoot('empty-files', { files: [] }); S.ok(status(V.verifyG4Trust(t.root)) === 'G4_TRUST_ANCHOR_INVALID', 'G4⑥ manifest.files 为空 → G4_TRUST_ANCHOR_INVALID');
// ⑦ manifest 自身 manifestSha256 与内容不符
t = buildRoot('manifest-tamper', { files: [entry('a.txt', 'hello')] }); writeFile(t.root, 'a.txt', 'hello');
t.mutateManifest = (m) => { m.manifestSha256 = '0'.repeat(64); };
writeFile(t.root, 'exam/g4-manifest.json', JSON.stringify(Object.assign({}, t.manifest, { manifestSha256: '0'.repeat(64) }), null, 2));
S.ok(status(V.verifyG4Trust(t.root)) === 'G4_TRUST_ANCHOR_INVALID', 'G4⑦ manifest 内 manifestSha256 被改 → G4_TRUST_ANCHOR_INVALID');
// ⑧ trust 与 manifest 摘要不一致
t = buildRoot('trust-mismatch', { files: [entry('a.txt', 'hello')], trustSha: 'f'.repeat(64) }); writeFile(t.root, 'a.txt', 'hello');
S.ok(status(V.verifyG4Trust(t.root)) === 'G4_TRUST_ANCHOR_INVALID', 'G4⑧ trust.manifestSha256 与 manifest 计算值不一致 → G4_TRUST_ANCHOR_INVALID');
// ⑨ 受保护文件缺失
t = buildRoot('missing-file', { files: [entry('a.txt', 'hello')] });
S.ok(status(V.verifyG4Trust(t.root)) === 'G4_MANIFEST_MISMATCH', 'G4⑨ manifest 列出的受保护文件缺失 → G4_MANIFEST_MISMATCH');
// ⑩ 受保护文件内容被改（同字节数）
t = buildRoot('tamper-same-len', { files: [entry('a.txt', 'hello')] }); writeFile(t.root, 'a.txt', 'hello');
S.ok(V.verifyG4Trust(t.root).ok === true, 'G4⑩ 基线：未篡改时校验通过');
writeFile(t.root, 'a.txt', 'world');
S.ok(status(V.verifyG4Trust(t.root)) === 'G4_MANIFEST_MISMATCH', 'G4⑩ 受保护文件被改（同5字节）→ G4_MANIFEST_MISMATCH');
// ⑪ 受保护文件截断/字节数变化
writeFile(t.root, 'a.txt', 'wo');
S.ok(status(V.verifyG4Trust(t.root)) === 'G4_MANIFEST_MISMATCH', 'G4⑪ 受保护文件被截断 → G4_MANIFEST_MISMATCH');
// ⑫ 路径穿越
t = buildRoot('traversal', { files: [entry('../evil.txt', 'x')] });
S.ok(status(V.verifyG4Trust(t.root)) === 'G4_TRUST_ANCHOR_INVALID', 'G4⑫ manifest 路径含 .. → G4_TRUST_ANCHOR_INVALID');
// ⑬ 绝对路径
const absTarget = path.join(mk('abs'), 'a.txt'); fs.writeFileSync(absTarget, 'x');
t = buildRoot('absolute', { files: [{ path: absTarget, sha256: sha('x'), bytes: 1 }] });
S.ok(status(V.verifyG4Trust(t.root)) === 'G4_TRUST_ANCHOR_INVALID', 'G4⑬ manifest 路径为绝对路径 → G4_TRUST_ANCHOR_INVALID');
// ⑭ manifestDigest 与文件顺序无关（确定性）
const m1 = { version: 'g4-v1', files: [entry('a', '1'), entry('b', '2')] };
const m2 = { version: 'g4-v1', files: [entry('b', '2'), entry('a', '1')] };
S.ok(V.manifestDigest(m1) === V.manifestDigest(m2) && V.manifestDigest(m1) === V.manifestDigest(JSON.parse(JSON.stringify(m1))), 'G4⑭ manifestDigest 对文件顺序/对象拷贝确定一致');
// ⑮ claim 在信任校验失败时 fail-closed
t = buildRoot('claim-fail', { enabled: false });
const store = { leases: new Map() };
let code = null; try { V.claimPrimaryGrader(store, { examId: 'E', attemptId: 'A', graderId: 'Trae' }, { verifyTrust: () => V.verifyG4Trust(t.root) }); } catch (e) { code = e.code; }
S.ok(code === 'G4_TRUST_ANCHOR_INVALID' && store.leases.size === 0, 'G4⑮ claim 遇 G4 锚失效 fail-closed 抛 G4_TRUST_ANCHOR_INVALID 且不落租约');
// ⑯ verifyTrust 返回空值也拒绝
code = null; try { V.claimPrimaryGrader(store, { examId: 'E', attemptId: 'A', graderId: 'Trae' }, { verifyTrust: () => null }); } catch (e) { code = e.code; }
S.ok(code === 'G4_TRUST_ANCHOR_INVALID', 'G4⑯ verifyTrust 返回 null → G4_TRUST_ANCHOR_INVALID');
// ⑰ 缺字段请求被拒
code = null; try { V.claimPrimaryGrader(store, { examId: 'E', graderId: 'Trae' }, { verifyTrust: () => ({ ok: true }) }); } catch (e) { code = e.code; }
S.ok(code === 'BAD_CLAIM_REQUEST', 'G4⑰ 缺 attemptId 的主审占位 → BAD_CLAIM_REQUEST');
// ⑱ 首次占位返回完整 lease
const trustOk = () => ({ ok: true });
const lease = V.claimPrimaryGrader(store, { examId: 'E', attemptId: 'A', graderId: 'Trae' }, { verifyTrust: trustOk, now: '2026-12-30T10:00:00Z', leaseMs: 60000 });
S.ok(/^lease_[0-9a-f]{16}$/.test(lease.leaseId) && lease.claimedAt === '2026-12-30T10:00:00.000Z' && lease.expiresAt === '2026-12-30T10:01:00.000Z' && lease.graderRole === 'primary' && lease.graderId === 'Trae', 'G4⑱ 首次主审占位返回 leaseId/claimedAt/expiresAt/graderRole');
// ⑲ 二次并发占位冲突
code = null; try { V.claimPrimaryGrader(store, { examId: 'E', attemptId: 'A', graderId: 'WorkBuddy' }, { verifyTrust: trustOk, now: '2026-12-30T10:00:30Z' }); } catch (e) { code = e.code; }
S.ok(code === 'SINGLE_PRIMARY_MULTIPLE_GRADERS' && store.leases.size === 1, 'G4⑲ 租约有效期内二次占位 → SINGLE_PRIMARY_MULTIPLE_GRADERS 且原租约保留');
// ⑳ 租约过期后可重新占位
const lease2 = V.claimPrimaryGrader(store, { examId: 'E', attemptId: 'A', graderId: 'WorkBuddy' }, { verifyTrust: trustOk, now: '2026-12-30T10:02:00Z' });
S.ok(lease2.leaseId !== lease.leaseId && lease2.graderId === 'WorkBuddy' && store.leases.size === 1, 'G4⑳ 过期租约允许新主审占位');
for (const d of fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith('exam155-g4-'))) { try { fs.rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true }); } catch (_) {} }

// 真实仓库锚与证据一致性（第156条：当前 r5 本地锚；155 r4 历史证据归档只读）
const real = V.verifyG4Trust(V.ROOT);
S.ok(real.ok === true && real.trust && real.trust.enabled === true, '真实仓库 G4 信任锚校验通过（r5 本地锚）');
const trustCfg = H.readJSON('config/g4-trust.json').value.g4TrustRemote;
const manifest = H.readJSON('exam/g4-manifest.json').value;
S.ok(manifest.files.some((f) => f.path === 'lib/examV17.js') && manifest.files.some((f) => f.path === 'lib/examRoutes.js') && manifest.files.some((f) => f.path === 'exam/modules.json') && manifest.files.some((f) => f.path === 'config/exam-limits.json') && manifest.files.some((f) => f.path === 'exam/limits.json') && manifest.files.some((f) => f.path === 'scripts/build_v17_exam_assets.js'), 'manifest 包含 v17 核心/路由/四个156保护文件');
S.ok(real.digest === trustCfg.manifestSha256 && manifest.manifestSha256 === real.digest && trustCfg.frozenTag === 'exam-v17-g4-20261230-r5' && manifest.files.length > 50, 'trust 与 manifest 摘要一致，当前冻结标签 r5');
const anchor = H.readJSON('outbox/evidence/g4-anchor.json').value;
S.ok(anchor && anchor.frozenTag === 'exam-v17-g4-20261230-r5' && anchor.frozenTag === trustCfg.frozenTag && anchor.manifestSha256 === trustCfg.manifestSha256 && anchor.protectedFileCount === manifest.files.length, 'r5 anchor 与 trust/manifest 文件数一致');
S.ok(anchor && anchor.freezeCommit && /^[0-9a-f]{40}$/.test(anchor.freezeCommit) && anchor.tree && /^[0-9a-f]{40}$/.test(anchor.tree) && anchor.tagType === 'tag' && anchor.ordinaryCommitPushed === false && anchor.remotePushed === true && anchor.pushStatus === 'pushed' && anchor.pushedRef === 'refs/tags/exam-v17-g4-20261230-r5' && anchor.remoteTagObject === anchor.tagObjectSha && anchor.remoteCommit === anchor.freezeCommit, 'r5 anchor 含真实 commit/tree/annotated tag、未推普通分支、tag 已按授权推送且远端对象与本地一致');

const prot = H.read('outbox/evidence/g4-remote-protection.md') || '';
S.ok(prot.length > 200, 'r5 g4-remote-protection.md 存在且非空（本地证据）');
S.ok(!/\$tag\b|\$tagObj|\$commit|\$tree|\$remote|(^|[^e])xam\//.test(prot), 'R3：当前保护证据无 $tag/$commit 占位符、无 xam/ 乱码');
S.ok(prot.includes(trustCfg.frozenTag) && prot.includes(trustCfg.manifestSha256) && prot.includes(anchor.freezeCommit) && prot.includes(anchor.tree), 'R3：当前保护证据含 r5 冻结标签/manifestSha/commit/tree');
S.ok(/不纳入\s*manifest|未纳入\s*manifest|不在\s*manifest/.test(prot), 'R3：证据明确说明其自身不纳入 manifest（避免自引用循环）');
S.ok(/pushed|已推送/.test(prot) && !/local_only|local-only/.test(prot) && !/未推送/.test(prot), 'B4：r5 证据在用户授权「推 r5」后如实标已推送，不再是 local_only');

// 155 r4 历史证据只读归档
const r4dir = 'outbox/evidence/155-g4-r4/';
const anchorR4 = H.readJSON(r4dir + 'g4-anchor.json').value;
const protR4 = H.read(r4dir + 'g4-remote-protection.md') || '';
const logR4 = H.read(r4dir + 'g4-verify-remote.log') || '';
S.ok(anchorR4 && anchorR4.frozenTag === 'exam-v17-g4-20261230-r4' && anchorR4.freezeCommit === 'df1da8fe5366fd3bee4ee7c8b81f77a98ce81700' && anchorR4.manifestSha256 === 'bdaab9c7d651698dde83883277551f2d457dbf4a0f10f689fb8c0c9261fa23a3', '155 r4 历史 anchor 归档保持真实原值（r4）');
S.ok(protR4.length > 200 && /不纳入\s*manifest|未纳入\s*manifest|不在\s*manifest/.test(protR4), '155 r4 历史保护证据归档保留');
S.ok(logR4.includes('exam-v17-g4-20261230-r4') && /"ok"\s*:\s*true|ok:\s*true|"ok":true/.test(logR4), '155 r4 历史远程校验日志归档保留');
const anchor155copy = H.readJSON('dialogue/155-全量试卷化改造/outbox/evidence/g4-anchor.json').value;
S.ok(JSON.stringify(anchor155copy) === JSON.stringify(anchorR4), '155 历史 anchor 副本与 155-g4-r4 归档一致');
S.ok(anchorR4.frozenTag !== anchor.frozenTag && anchorR4.manifestSha256 !== anchor.manifestSha256, '当前 r5 anchor 与历史 r4 明确不同，未冒充历史');

const localLog = H.read('outbox/evidence/156-g4-verify-local.log') || '';
S.ok(localLog.includes('exam-v17-g4-20261230-r5') && localLog.includes(trustCfg.manifestSha256) && /local_only/.test(localLog) && !/git\s+push\s+origin/.test(localLog), 'B4：156-g4-verify-local.log 记录 r5 本地校验，标 local_only 且未执行推送');
const remoteLog = H.read('outbox/evidence/g4-verify-remote.log') || '';
S.ok(remoteLog.includes('exam-v17-g4-20261230-r5') && /"ok"\s*:\s*true/.test(remoteLog) && remoteLog.includes('b62fe948c7a4c1efa814f321d68ce8cf84829b2c') && remoteLog.includes('33333993b87ebca6d687b641809806b136cb5ade'), 'B4：r5 授权推送后已补真实 g4-verify-remote.log（ok=true，remote tag/commit 与本地一致）');

S.finish();