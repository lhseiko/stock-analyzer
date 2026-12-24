'use strict';
// 第125条 W2/B4：会签文本正反测试（可选前缀/非法/序列 diff/身份门/绑定哈希）
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const wr = require('../relay/writer');
const audit = require('../relay/audit');

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), 'cosign-text-' + tag + '-')); }

// 1) 合法前缀与裸文本
for (const [name, text, agent] of [
  ['bare', 'dsh：认可 / 2026-12-23 11:52 / 依据 07 v3', 'dsh'],
  ['dash-prefix', '- dsh：认可 / 2026-12-23 11:52 / 依据 07 v3', 'dsh'],
  ['spaces', '  - dsh： 认可 / 2026-12-23 11:52 / 依据…  \n', 'dsh'],
  ['bare-ok', '认可 / 2026-12-23 11:52 / 依据…', 'dsh'],
  ['want-change', '要改第 3 条：补充说明', 'dsh']
]) {
  const r = wr.validateCosignText(text, { agent });
  assert.strictEqual(r.ok, true, name + ' ' + JSON.stringify(r));
}

// 2) 非法文本 / 多行 / 名字与任务目标不一致
for (const [name, text, err] of [
  ['invalid', '我认可', 'cosign_text_invalid'],
  ['bad-date', '认可 / 2026/12/23 / x', 'cosign_text_invalid'],
  ['empty', '   ', 'cosign_text_invalid'],
  ['multiline', '认可 / 2026-12-23 11:52 / a\n依据：b', 'cosign_body_not_single_line'],
  ['wrong-name', '- Trae：认可 / 2026-12-23 11:52 / x', 'agent_identity_mismatch']
]) {
  const r = wr.validateCosignText(text, { agent: 'dsh' });
  assert.strictEqual(r.ok, false, name);
  assert.strictEqual(r.error, err, name + ' ' + JSON.stringify(r));
}
// 不传 agent 时只做语法校验；前缀仍被剥离
assert.strictEqual(wr.validateCosignText('- dsh：认可 / 2026-12-23 11:52 / x').ok, true);

// 3) 会签写入：canonical bound hash 允许仅其他会签行变化；非会签正文变化仍拒
{
  const dir = tmp('line');
  const f = path.join(dir, '07-最终方案.md');
  const orig = '# 07 v3\n\n## 会签\n- WorkBuddy：待签\n- Trae：待签\n- dsh：待签\n\n## 六\n正文不可改\n';
  fs.writeFileSync(f, orig, 'utf8');
  const bound = wr.cosignBindingHash(orig);
  const aud = audit.createAudit(dir);
  const r1 = wr.writeCosignLine(f, 'dsh', '- dsh：认可 / 2026-12-23 12:13 / 07 v3', bound, aud);
  assert.strictEqual(r1.ok, true, JSON.stringify(r1));
  assert.strictEqual(r1.line, 6);
  const after1 = fs.readFileSync(f, 'utf8');
  assert.strictEqual(after1.split('\n')[5], '- dsh：认可 / 2026-12-23 12:13 / 07 v3');
  // pinned hash 仍为 canonical => 另一位会签可写，原始文件 hash 已变也不拒
  const r2 = wr.writeCosignLine(f, 'Trae', '- Trae：认可 / 2026-12-23 12:25 / 07 v3', bound, aud);
  assert.strictEqual(r2.ok, true, JSON.stringify(r2));
  const after2 = fs.readFileSync(f, 'utf8');
  const d1 = orig.split('\n'), d2 = after2.split('\n');
  const diff = [];
  for (let i = 0; i < d1.length; i++) if (d1[i] !== d2[i]) diff.push(i + 1);
  assert.deepStrictEqual(diff, [5, 6]);
  // 非法不写盘、不推进
  const h = audit.sha256(fs.readFileSync(f));
  const bad = wr.writeCosignLine(f, 'WorkBuddy', '乱写', wr.cosignBindingHash(after2), aud);
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.error, 'cosign_text_invalid');
  assert.strictEqual(audit.sha256(fs.readFileSync(f)), h);
  // 正文被改 => canonical 变，旧 bound 拒写
  const tampered = after2.replace('正文不可改', '正文被改');
  fs.writeFileSync(f, tampered, 'utf8');
  const r3 = wr.writeCosignLine(f, 'WorkBuddy', '认可 / 2026-12-23 12:30 / 07 v3', wr.cosignBindingHash(after2), aud);
  assert.strictEqual(r3.ok, false);
  assert.strictEqual(r3.error, '07_hash_changed_or_invalidated');
  // 旧原始 hash 兼容旧调用：本文件会签被他人改动后仍拒绝（保护旧测试口径）
  const dir2 = tmp('legacy');
  const f2 = path.join(dir2, '07.md');
  const t2 = '## 会签\n- Trae：认可 / 2026-12-20 17:30 / a\n- dsh：待签\n';
  fs.writeFileSync(f2, t2, 'utf8');
  const rawBound = audit.sha256(Buffer.from(t2));
  assert.strictEqual(wr.writeCosignLine(f2, 'dsh', '认可 / 2026-12-20 17:36 / x', rawBound).ok, true);
}

// 4) 公共身份门：显式作者字段不一致拒；无字段放行
assert.strictEqual(wr.validateIdentityGate('作者：dsh\n状态：有效', 'dsh').ok, true);
const badId = wr.validateIdentityGate('作者：Trae\n状态：有效', 'dsh');
assert.strictEqual(badId.ok, false);
assert.strictEqual(badId.error, 'agent_identity_mismatch');
assert.strictEqual(wr.validateIdentityGate('- 执行方：WorkBuddy\n', 'dsh').ok, false);
assert.strictEqual(wr.validateIdentityGate('# 无作者字段正文', 'dsh').ok, true);

// 5) 追加式复审不覆盖旧评审
{
  const dir = tmp('append');
  const f = path.join(dir, '03-评审-dsh.md');
  fs.writeFileSync(f, '状态：有效\n## 原话核对\n一致\n旧内容\n', 'utf8');
  const r = wr.appendReviewFile({ file: f, body: Buffer.from('## 原话核对\n新内容\n'), time: '2026-12-23 13:00' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.appended, true);
  const s = fs.readFileSync(f, 'utf8');
  assert.ok(s.includes('旧内容') && s.includes('追加复审回执') && s.includes('新内容'));
}

console.log('PASS test_cosign_text: 全部通过');