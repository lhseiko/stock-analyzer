'use strict';
// 第131条「技能外审优化」W3/W4/W5/W6 单元测试：
//  W5 03 评审按 02 版本+hash 绑定（旧 hash 不计入 / 当前 hash 计入 / 追加新轮旧轮不误计）
//  W6 按需会签：需签 3 人全集、缺任一 allSigned=false；免签仅无实质放行，有实质不得绕过
//  W4 旧 05-汇总 只读兼容（146 起合并进 07，不再新建）；check_verbatim 引用清单含 05/01/08/12 兼容历史
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const rr = require('../relay/review-roster');
const wr = require('../relay/writer');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// ---------- W5 ----------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r131-w5-'));
  const f02 = path.join(dir, '02-提案.md');
  fs.writeFileSync(f02, '# 02-提案\n版本：v6\n状态：有效\n\n正文\n', 'utf8');
  const hCur = sha(fs.readFileSync(f02));
  const hOld = 'f'.repeat(64);
  const round = (n, tag, hash, state) => ['## 第 ' + n + ' 轮追加（Trae）', '', '状态：' + state, '评审对象：02 v6 / sha256=' + hash, '', '## 原话核对', '一致（' + tag + '）', '', '## 立场', '同意', ''].join('\n');

  // 1) 旧 hash 的 03：即便 状态：有效 也不计入
  fs.writeFileSync(path.join(dir, '03-评审-Trae.md'), '# 03\n\n' + round(1, 'old', hOld, '有效'), 'utf8');
  let r = rr.inspectReviewFile(dir, 'Trae');
  assert.strictEqual(r.valid, false, JSON.stringify(r));
  assert.strictEqual(r.error, 'review_target_mismatch');

  // 2) 当前 hash：计入
  fs.writeFileSync(path.join(dir, '03-评审-Trae.md'), '# 03\n\n' + round(2, 'cur', hCur, '有效'), 'utf8');
  r = rr.inspectReviewFile(dir, 'Trae');
  assert.strictEqual(r.valid, true, JSON.stringify(r));
  assert.strictEqual(r.review_target.matched, true);

  // 3) 同一文件追加新轮：旧轮旧 hash + 新轮当前 hash → 以最新轮为准，计入
  fs.writeFileSync(path.join(dir, '03-评审-Trae.md'), '# 03\n\n' + round(1, 'old', hOld, '有效') + '\n' + round(2, 'cur', hCur, '有效'), 'utf8');
  r = rr.inspectReviewFile(dir, 'Trae');
  assert.strictEqual(r.valid, true, JSON.stringify(r));
  assert.ok(/第\s*2\s*轮/.test(r.round_heading));

  // 4) 同一文件：旧轮当前 hash（有效）+ 最新轮旧 hash → 旧轮不误计
  fs.writeFileSync(path.join(dir, '03-评审-Trae.md'), '# 03\n\n' + round(1, 'cur', hCur, '有效') + '\n' + round(2, 'old', hOld, '有效'), 'utf8');
  r = rr.inspectReviewFile(dir, 'Trae');
  assert.strictEqual(r.valid, false, JSON.stringify(r));
  assert.strictEqual(r.error, 'review_target_mismatch');

  // 5) 最新轮当前 hash 但最新轮状态非有效（文件头旧 状态：有效 不顶用）→ 无效
  fs.writeFileSync(path.join(dir, '03-评审-Trae.md'), '# 03\n状态：有效\n\n' + round(1, 'cur', hCur, '有效') + '\n' + round(2, 'cur', hCur, '作废'), 'utf8');
  r = rr.inspectReviewFile(dir, 'Trae');
  assert.strictEqual(r.valid, false, JSON.stringify(r));
  assert.strictEqual(r.error, 'status_not_valid');

  // 6) 含 评审对象 标记但最新轮缺标记 → review_target_missing
  fs.writeFileSync(path.join(dir, '03-评审-Trae.md'), '# 03\n\n' + round(1, 'cur', hCur, '有效') + '\n## 第 2 轮追加（Trae）\n\n状态：有效\n\n## 原话核对\n一致\n', 'utf8');
  r = rr.inspectReviewFile(dir, 'Trae');
  assert.strictEqual(r.valid, false, JSON.stringify(r));
  assert.strictEqual(r.error, 'review_target_missing');

  // 7) 存在 02-提案.md 时，无任何 评审对象 标记的新/近格式 03 不得走 legacy 放行 → review_target_missing
  fs.writeFileSync(path.join(dir, '03-评审-WorkBuddy.md'), '# 03\n状态：有效\n## 原话核对\n一致\n结论：同意\n', 'utf8');
  r = rr.inspectReviewFile(dir, 'WorkBuddy');
  assert.strictEqual(r.valid, false, JSON.stringify(r));
  assert.strictEqual(r.legacy, false, JSON.stringify(r));
  assert.strictEqual(r.error, 'review_target_missing');
  assert.ok(/存在02-提案\.md/.test(String(r.hint || '')));

  // 8) listReviewers 只计当前 hash 有效者；存在 02 但缺标记的 WorkBuddy 不计入（不可绕过）
  fs.writeFileSync(path.join(dir, '03-评审-dsh.md'), '# 03\n\n' + round(1, 'old', hOld, '有效'), 'utf8');
  fs.writeFileSync(path.join(dir, '03-评审-Trae.md'), '# 03\n\n' + round(1, 'cur', hCur, '有效'), 'utf8');
  const names = rr.listReviewers(dir).sort();
  assert.deepStrictEqual(names, ['Trae']);

  // 9) legacy 兼容边界：仅无 02-提案.md 的旧任务才按旧格式兼容判定
  const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r131-w5-old-'));
  fs.writeFileSync(path.join(oldDir, '03-评审-WorkBuddy.md'), '# 03\n状态：有效\n## 原话核对\n一致\n结论：同意\n', 'utf8');
  r = rr.inspectReviewFile(oldDir, 'WorkBuddy');
  assert.strictEqual(r.valid, true, JSON.stringify(r));
  assert.strictEqual(r.legacy, true, JSON.stringify(r));
  assert.ok(/无02-提案\.md/.test(String(r.legacy_hint || '')));
  assert.deepStrictEqual(rr.listReviewers(oldDir).sort(), ['WorkBuddy']);
}

// ---------- W5 补：02 版本行允许 Markdown 列表前缀（第 143 条 B3） ----------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r143-b3-'));
  const text = '# 02-提案：第 143 条\n\n- 版本：v2（2026-12-27）\n\n### 2.3 首轮评审吸收（v1 → v2）\n';
  const round = (n, tag, h, state) => ['## 第 ' + n + ' 轮追加（Trae）', '', '状态：' + state, '评审对象：02 v2 / sha256=' + h, '', '## 原话核对', '一致（' + tag + '）', ''].join('\n');
  fs.writeFileSync(path.join(dir, '02-提案.md'), text, 'utf8');
  const hash = sha(Buffer.from(text, 'utf8'));
  const target = rr.parse02Target(dir);
  assert.strictEqual(target.version, 2, '列表前缀的版本行应解析为 v2，不得被正文历史标题 v1 抢先匹配');
  assert.strictEqual(target.hash, hash);

  fs.writeFileSync(path.join(dir, '03-评审-Trae.md'), '# 03\n\n' + round(1, 'v2-list-header', hash, '有效'), 'utf8');
  const r = rr.inspectReviewFile(dir, 'Trae');
  assert.strictEqual(r.valid, true, JSON.stringify(r));
  assert.strictEqual(r.review_target.version, 2);
  assert.strictEqual(r.review_target.matched, true);

  // 既有裸版本行格式保持不变。
  fs.writeFileSync(path.join(dir, '02-提案.md'), '# 02-提案\n版本：v6\n', 'utf8');
  assert.strictEqual(rr.parse02Target(dir).version, 6);
}

// ---------- W6 ----------
{
  const three = ['WorkBuddy', 'Trae', 'dsh'];
  const cosign = (lines) => '# 07\n版本：v2\n\n## 会签（按需会签）\n' + lines.join('\n') + '\n';
  const okLine = (n) => '- ' + n + '：认可 / 2026-12-24 18:00 / 03-评审-' + n + '.md';

  // 1) 需签路径始终 3 人全集：1 人认可 + 2 人写免签 → allSigned=false（免签行不算认可）
  const mixed = cosign([okLine('WorkBuddy'), '- Trae：免签', '- dsh：免签']);
  let ev = wr.evaluateCosigns(mixed, three);
  assert.strictEqual(ev.allSigned, false);
  assert.deepStrictEqual(ev.unsigned.sort(), ['Trae', 'dsh']);

  // 2) 缺任一 → false；3 人齐全 → true
  const partial = cosign([okLine('WorkBuddy'), okLine('Trae'), '- dsh：待签']);
  assert.strictEqual(wr.evaluateCosigns(partial, three).allSigned, false);
  const full = cosign(three.map(okLine));
  assert.strictEqual(wr.evaluateCosigns(full, three).allSigned, true);

  // 3) 免签：无实质出入 → 放行直接待拍板；不进入待会签、不派会签 WAKE
  const waived = '# 07\n版本：v2\n\n## 会签（本轮免签）\n- 与 03 无实质出入，无需重签；应签对象为空。\n';
  let g = wr.evaluateCosignGate(waived, three, { substantive: false });
  assert.strictEqual(g.ok, true);
  assert.strictEqual(g.mode, 'waived');
  assert.strictEqual(g.nextStatus, '待拍板 / 等用户');
  assert.strictEqual(g.needCosignWake, false);

  // 4) 有实质（或未判定）不得用免签绕过
  g = wr.evaluateCosignGate(waived, three, { substantive: true });
  assert.strictEqual(g.ok, false);
  assert.strictEqual(g.error, 'waiver_not_allowed_when_substantive');
  assert.strictEqual(g.nextStatus, '待会签');
  g = wr.evaluateCosignGate(waived, three, {});
  assert.strictEqual(g.ok, false);
  assert.strictEqual(g.nextStatus, '待会签');

  // 5) 有实质时 3 人全员认可才放行；缺任一 → 待会签
  g = wr.evaluateCosignGate(full, three, { substantive: true });
  assert.strictEqual(g.ok, true);
  assert.strictEqual(g.mode, 'cosign_all');
  assert.strictEqual(g.nextStatus, '待拍板 / 等用户');
  g = wr.evaluateCosignGate(partial, three, { substantive: true });
  assert.strictEqual(g.ok, false);
  assert.strictEqual(g.nextStatus, '待会签');
  assert.strictEqual(g.needCosignWake, true);
  assert.strictEqual(g.ev.allSigned, false);
}

// ---------- W4 ----------
{
  const root = path.resolve(__dirname, '..');
  const cv = fs.readFileSync(path.join(root, 'scripts', 'check_verbatim.js'), 'utf8');
  for (const n of ['05-汇总.md', '01-约束.md', '08-外审包.md', '12-外审回复.md']) {
    assert.ok(cv.includes("'" + n + "'"), 'check_verbatim 引用清单缺 ' + n);
  }
  assert.ok(!/REF_FILES\s*=\s*\[[^\]]*04-汇总\.md/.test(cv), 'REF_FILES 不应再含 04-汇总.md');
  const f05 = path.join(root, 'dialogue', '131-技能外审优化', '05-汇总.md');
  if (fs.existsSync(f05)) {
    const t = fs.readFileSync(f05, 'utf8');
    assert.ok(!/^\s*(?:<!--\s*)?relay-summary-segment-begin/m.test(t), '05-汇总.md 不应写 summary-chain 段头');
  }
  const sk = fs.readFileSync(path.join(root, 'docs', 'ai-consensus', 'SKILL.md'), 'utf8');
  for (const w of ['待会签', '按需会签', '反跳过硬闸', 'G1 触发即锁定', 'G5 落盘回执', '05-汇总.md` 已合并进 `07-最终方案.md`', '外审收口门禁', '本包基于 02 vN', '评审对象：02 vN / sha256=', '协商台 AI 受反跳过硬闸 G1–G5 约束', '原话→提案（仅此阶段可外审回环）→多方评审→汇总→按需会签→拍板→施工→自动测试关→验收', '**legacy 兼容边界**：仅当任务没有 `02-提案.md`（旧任务）时才按旧格式兼容判定', '存在 `02-提案.md`，03 最新评审段缺 `评审对象：` 标记一律 `review_target_missing`', '存在 `02-提案.md` 即 `review_target_missing`、不计入到齐']) {
    assert.ok(sk.includes(w), 'SKILL 真源缺锚点：' + w);
  }
  assert.ok(!/12 由汇总方写|12 与 `07` 仍按汇总方职责|汇总方收到外审意见/.test(sk), 'SKILL 真源仍残留 12 归汇总方旧口径');
  const proto = fs.readFileSync(path.join(root, 'dialogue', 'PROTOCOL.md'), 'utf8');
  for (const w of ['待会签', '按需会签', '外审联络方：豆包', '12 归豆包执笔、dsh 在 07 核对', '唯一汇总载体', '自动测试关', 'G4 越级停止', '评审对象：02 vN / sha256=', '存在 `02-提案.md` 时缺标记即 `review_target_missing` 不计入到齐', '存在 02 时缺标记即 `review_target_missing` 不计入']) {
    assert.ok(proto.includes(w), 'PROTOCOL 缺锚点：' + w);
  }
  const entrySrc = fs.readFileSync(path.join(root, 'relay', 'entry.js'), 'utf8');
  assert.ok(entrySrc.includes('评审对象：02 vN / sha256=<当前 02-提案.md 的 sha256 前 8–64 位>'), 'entry.js 评审提示缺评审对象绑定要求');
  assert.ok(entrySrc.includes('存在 02 却缺该标记按 review_target_missing 不计入到齐'), 'entry.js 评审提示缺缺标记后果');
}

console.log('PASS test_131_skill_audit: 全部通过');
