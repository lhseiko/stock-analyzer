'use strict';
// 第 139 条「评审格式固化」测试：T1–T9
// 纯内存 / 系统临时目录夹具，零模型，不读写项目业务文件；不读取 dialogue/138-* 实时目录。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const rr = require('../relay/review-roster');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(__dirname, 'check_review_format.js');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmpDirs = [];
function mkTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
function make02(text) {
  return '# 02-提案：测试\n\n版本：v2\n状态：有效\n\n正文\n';
}
function makeCase(opts) {
  const o = opts || {};
  const dir = mkTmp('r139-t-');
  const t02 = o.proposal || make02();
  fs.writeFileSync(path.join(dir, '02-提案.md'), t02, 'utf8');
  const h = sha(Buffer.from(t02, 'utf8'));
  return { dir, h, v: o.version || 2 };
}
function write03(dir, name, content) {
  fs.writeFileSync(path.join(dir, '03-评审-' + name + '.md'), content, 'utf8');
}
let passed = 0;
function ok(label) { passed++; console.log('  ✓ ' + label); }

try {
  // ---------- T1 模板样例 ----------
  {
    const c = makeCase();
    const body = [
      '## 第 1 轮评审（Trae）',
      '',
      '角色：评审方',
      '作者：Trae',
      '时间：2026-12-28 10:00',
      '状态：有效',
      '评审对象：02 v2 / sha256=' + c.h,
      '已回读 `00-原话.md` 第 1 轮，锚点核对一致（首10=abc / 末10=xyz / 总字数=39）。',
      '',
      '### §零 我的独立结论（未读 01/02 定性前先取的我自己的证）',
      '',
      '取证表……',
      '',
      '### §一 与提案方对照',
      '',
      '差异表……',
      '',
      '## 原话核对',
      '',
      '（表：轮次 / 用户原话逐字 / 提案的理解 / 我的判定）',
      '',
      '### §三 必须改（阻断）/ 建议（非阻断）',
      '',
      '无。',
      '',
      '### §四 立场与置信度',
      '',
      '- **立场：同意**',
      '- 置信度：高',
    ].join('\n');
    write03(c.dir, 'Trae', body);
    const r = rr.inspectReviewFile(c.dir, 'Trae');
    assert.strictEqual(r.valid, true, JSON.stringify(r));
    assert.deepStrictEqual(r.errors, []);
    assert.strictEqual(r.error, null);
    assert.strictEqual(r.round_heading, '## 第 1 轮评审（Trae）');
    assert.strictEqual(r.review_target.matched, true);
    ok('T1 模板样例 valid:true / errors:[]');
  }

  // ---------- T2 轮次切分正反例 ----------
  {
    const positives = [
      '## 第 1 轮评审（x）',
      '## 第 1 轮追加（dsh）',
      '## 第 3 轮追加（Trae，针对 02 v2）',
      '## 第 2 轮（WorkBuddy · 02 v2 复评）',
      '## 第 2 轮（WorkBuddy · 02 v2 复评 · 独立取证后对照）',
      '## 第 1 轮评审 · §零 我的独立结论（…）',
      '## 第 7 轮评审（Trae，append-only）',
    ];
    for (const h of positives) {
      const blocks = rr.splitReviewRounds('前言\n' + h + '\n正文\n');
      assert.strictEqual(blocks.length, 2, '应切出新轮：' + h + ' => ' + JSON.stringify(blocks.map((b) => b.heading)));
      assert.strictEqual(blocks[1].heading, h.trim(), '轮次头应保留：' + h);
    }
    ok('T2a 轮次切分正例 7 条全切');
    const negatives = [
      '### 第 2 轮评审（x）',
      '##第 1 轮评审',
      '## 第 1 次评审',
      '## 第 2 轮对照',
      '## 第 2 轮复盘',
      '## §二 原话核对（00-原话 第 1 轮，3 句）',
      '## 原话核对（第8轮）',
      '## 第 1 轮追加说明',
    ];
    for (const h of negatives) {
      const blocks = rr.splitReviewRounds('## 第 1 轮评审（x）\n正文\n' + h + '\n后续\n');
      assert.strictEqual(blocks.length, 1, '不应切出新轮：' + h + ' => ' + JSON.stringify(blocks.map((b) => b.heading)));
      assert.ok(blocks[0].lines.includes(h), '非轮次头应留在当前段：' + h);
    }
    ok('T2b 轮次切分反例 8 条均不切');
  }

  // ---------- T3 原话核对兼容边界 ----------
  {
    const cases = [
      ['## 原话核对', true],
      ['## §二 原话核对', false],
      ['### 原话核对', true],
      ['### §二 原话核对', false],
    ];
    for (const [heading, expected] of cases) {
      const c = makeCase();
      write03(c.dir, 'Trae', ['## 第 1 轮评审（Trae）', '', '状态：有效', '评审对象：02 v2 / sha256=' + c.h, '', heading, '', '内容'].join('\n'));
      const r = rr.inspectReviewFile(c.dir, 'Trae');
      assert.strictEqual(r.hasOriginal, expected, heading + ' hasOriginal 应为 ' + expected);
      assert.strictEqual(r.valid, expected, heading + ' valid 应为 ' + expected + ' :' + JSON.stringify(r.errors));
      if (!expected) assert.deepStrictEqual(r.errors, ['original_check_missing']);
    }
    ok('T3 原话核对顶格/兼容边界 4 例');
  }

  // ---------- T4 errors 一次报全 ----------
  {
    const c = makeCase();
    const hOld = 'f'.repeat(64);
    write03(c.dir, 'Trae', '## 第 2 轮评审（Trae）\n\n只有正文，没有任何标记\n');
    let r = rr.inspectReviewFile(c.dir, 'Trae');
    assert.strictEqual(r.valid, false);
    assert.deepStrictEqual(r.errors, ['review_target_missing', 'status_not_valid', 'original_check_missing']);
    assert.strictEqual(r.error, r.errors[0]);
    assert.ok(String(r.hint || '').includes('本轮应写：评审对象：02 v2 / sha256=' + c.h));

    write03(c.dir, 'Trae', ['## 第 2 轮评审（Trae）', '', '评审对象：02 v2 / sha256=' + hOld, '', '正文'].join('\n'));
    r = rr.inspectReviewFile(c.dir, 'Trae');
    assert.strictEqual(r.valid, false);
    assert.deepStrictEqual(r.errors, ['review_target_mismatch', 'status_not_valid', 'original_check_missing']);
    assert.strictEqual(r.error, r.errors[0]);
    assert.ok(String(r.hint || '').includes(c.h));

    write03(c.dir, 'Trae', ['## 第 2 轮评审（Trae）', '', '评审对象：02 v2 / sha256=' + c.h, '## 原话核对', '', '正文'].join('\n'));
    r = rr.inspectReviewFile(c.dir, 'Trae');
    assert.deepStrictEqual(r.errors, ['status_not_valid']);
    assert.strictEqual(r.error, 'status_not_valid');
    ok('T4 errors 一次报全（三项 / mismatch+缺项 / 仅缺状态）');
  }

  // ---------- T5 文件头对象不顶用 ----------
  {
    const c = makeCase();
    write03(c.dir, 'Trae', [
      '# 03-评审-Trae', '', '状态：有效', '评审对象：02 v2 / sha256=' + c.h, '',
      '## 第 2 轮评审（Trae）', '', '正文没有本轮标记', '',
    ].join('\n'));
    const r = rr.inspectReviewFile(c.dir, 'Trae');
    assert.strictEqual(r.valid, false);
    assert.deepStrictEqual(r.errors, ['review_target_missing', 'status_not_valid', 'original_check_missing']);
    assert.strictEqual(r.error, 'review_target_missing');
    ok('T5 文件头对象/状态不顶用，且 errors 带齐其它缺项');
  }

  // ---------- T6 旧轮不冒充新轮 + 列表状态兼容 ----------
  {
    const c = makeCase();
    const hOld = 'f'.repeat(64);
    const good = (n, h) => ['## 第 ' + n + ' 轮评审（Trae）', '', '状态：有效', '评审对象：02 v2 / sha256=' + h, '', '## 原话核对', '', '正文', ''].join('\n');
    write03(c.dir, 'Trae', good(1, c.h) + good(2, hOld));
    let r = rr.inspectReviewFile(c.dir, 'Trae');
    assert.strictEqual(r.valid, false);
    assert.strictEqual(r.error, 'review_target_mismatch');
    assert.ok(/第\s*2\s*轮/.test(r.round_heading));

    const listed = ['## 第 2 轮评审（Trae）', '', '- 状态：有效', '评审对象：02 v2 / sha256=' + c.h, '', '## 原话核对', '', '正文'].join('\n');
    write03(c.dir, 'Trae', listed);
    r = rr.inspectReviewFile(c.dir, 'Trae');
    assert.strictEqual(r.valid, true, JSON.stringify(r));
    assert.strictEqual(r.legacy, true, '列表状态且无裸行时 legacy 应为 true');

    const both = ['## 第 2 轮评审（Trae）', '', '状态：有效', '- 状态：有效', '评审对象：02 v2 / sha256=' + c.h, '', '## 原话核对', '', '正文'].join('\n');
    write03(c.dir, 'Trae', both);
    r = rr.inspectReviewFile(c.dir, 'Trae');
    assert.strictEqual(r.valid, true);
    assert.strictEqual(r.legacy, false, '有裸状态时 legacy 应为 false');
    ok('T6 旧轮不冒充新轮 / - 状态：有效兼容 / legacy=listed&&!bare');
  }

  // ---------- T7 138 冻结夹具（不读实时 138 目录） ----------
  {
    const c = makeCase({ version: 1, proposal: '# 02-提案：第 138 条\n\n版本：v1\n\n正文\n' });
    const mk = (h2) => [
      '## 第 1 轮评审（Trae）', '',
      '状态：有效', '评审对象：02 v1 / sha256=' + c.h, '',
      h2, '', '一致', '',
    ].join('\n');
    for (const badHead of ['### §二 原话核对（00-原话 第 1 轮，3 句）', '## §二 原话核对（00-原话 第 1 轮，3 句）']) {
      write03(c.dir, 'Trae', mk(badHead));
      const r = rr.inspectReviewFile(c.dir, 'Trae');
      assert.strictEqual(r.valid, false, badHead + ' 应判无效');
      assert.strictEqual(r.error, 'original_check_missing');
      assert.deepStrictEqual(r.errors, ['original_check_missing']);
      assert.strictEqual(r.round_heading, '## 第 1 轮评审（Trae）', 'round_heading 不应被原话核对标题取代');
    }
    ok('T7 138 冻结夹具：带前缀的原话核对仍判 original_check_missing，round_heading 不被误切');
  }

  // ---------- T8 CLI ----------
  {
    const root = mkTmp('r139-cli-root-');
    const cdir = path.join(root, 'dialogue', '900-样例');
    fs.mkdirSync(cdir, { recursive: true });
    const t02 = make02();
    fs.writeFileSync(path.join(cdir, '02-提案.md'), t02, 'utf8');
    const h = sha(Buffer.from(t02, 'utf8'));
    const goodText = ['## 第 1 轮评审（Trae）', '', '状态：有效', '评审对象：02 v2 / sha256=' + h, '', '## 原话核对', '', '正文', ''].join('\n');
    fs.writeFileSync(path.join(cdir, '03-评审-Trae.md'), goodText, 'utf8');

    const run = (args) => spawnSync(process.execPath, [CLI].concat(args), { encoding: 'utf8' });
    let p = run(['--case', '900', '--agent', 'Trae', '--root', root]);
    assert.strictEqual(p.status, 0, p.stderr + p.stdout);
    assert.ok(p.stdout.includes('✓ 有效'), p.stdout);
    assert.ok(p.stdout.includes('v2 / sha256=' + h), p.stdout);

    const draftDir = mkTmp('r139-draft-');
    const draft = path.join(draftDir, 'draft.md');
    fs.writeFileSync(draft, '## 第 1 轮评审（Trae）\n\n只写了一段总结，没有任何标记\n', 'utf8');
    const before02 = sha(fs.readFileSync(path.join(cdir, '02-提案.md')));
    const before03 = sha(fs.readFileSync(path.join(cdir, '03-评审-Trae.md')));
    const tmpBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('r139-check-')).length;
    p = run(['--file', draft, '--agent', 'Trae', '--case', '900', '--root', root]);
    assert.strictEqual(p.status, 1, p.stderr + p.stdout);
    for (const k of ['review_target_missing', 'status_not_valid', 'original_check_missing']) assert.ok(p.stdout.includes(k), '缺项未列出：' + k + '\n' + p.stdout);
    assert.ok(p.stdout.includes('本轮应写：评审对象：02 v2 / sha256=' + h), p.stdout);
    assert.strictEqual(sha(fs.readFileSync(path.join(cdir, '02-提案.md'))), before02, '--file 不得改项目 02');
    assert.strictEqual(sha(fs.readFileSync(path.join(cdir, '03-评审-Trae.md'))), before03, '--file 不得改项目 03');
    const tmpAfter = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('r139-check-')).length;
    assert.strictEqual(tmpAfter, tmpBefore, '临时副本目录应已清理');
    p = run(['--file', draft, '--agent', 'Trae', '--case', '900', '--root', root, '--json']);
    assert.strictEqual(p.status, 1);
    const j = JSON.parse(p.stdout);
    assert.strictEqual(j.temp_cleaned, true, JSON.stringify(j));
    assert.deepStrictEqual(j.result.errors, ['review_target_missing', 'status_not_valid', 'original_check_missing']);
    assert.strictEqual(j.result.error, j.result.errors[0]);

    p = run(['--file', draft, '--case', '900', '--root', root]);
    assert.strictEqual(p.status, 2, '--file 缺 --agent 应 exit 2');
    p = run(['--agent', 'Trae', '--root', root]);
    assert.strictEqual(p.status, 2, '无 --case 应 exit 2');
    p = run(['--file', draft, '--agent', 'Trae']);
    assert.strictEqual(p.status, 2, '--file 无 --case 应 exit 2');
    ok('T8 CLI：合规 exit0 / 缺三项 exit1 全列出 / 用法错 exit2 / 项目 sha 不变且临时目录已清理');
  }

  // ---------- T9 边界分支 ----------
  {
    const no02 = mkTmp('r139-legacy-');
    write03(no02, 'WorkBuddy', '## 第 1 轮评审（WorkBuddy）\n\n状态：有效\n\n## 原话核对\n\n正文\n');
    let r = rr.inspectReviewFile(no02, 'WorkBuddy');
    assert.strictEqual(r.valid, true, JSON.stringify(r));
    assert.strictEqual(r.legacy, true);
    assert.deepStrictEqual(r.errors, []);
    assert.strictEqual(r.error, null);

    write03(no02, 'Trae', '## 第 1 轮评审（Trae）\n\n   \n');
    r = rr.inspectReviewFile(no02, 'Trae');
    assert.strictEqual(r.valid, false);
    assert.deepStrictEqual(r.errors, ['status_not_valid', 'original_check_missing', 'body_empty']);
    assert.strictEqual(r.error, r.errors[0]);

    r = rr.inspectReviewFile(no02, '不存在');
    assert.strictEqual(r.valid, false);
    assert.deepStrictEqual(r.errors, ['review_file_missing']);
    assert.strictEqual(r.error, r.errors[0]);

    fs.mkdirSync(path.join(no02, '03-评审-dsh.md'));
    r = rr.inspectReviewFile(no02, 'dsh');
    assert.strictEqual(r.valid, false);
    assert.ok(r.errors[0].startsWith('read_failed:'), JSON.stringify(r));
    assert.strictEqual(r.error, r.errors[0]);
    ok('T9 legacy / 缺文件 / 读失败边界与 errors[0] 语义');
  }

  console.log('PASS test_139_review_format: ' + passed + ' 组全过（T1–T9）');
} finally {
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
}