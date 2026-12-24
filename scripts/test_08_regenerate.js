'use strict';
// 第125条 W8/P1：外审包重生校验（07 版本/hash、3/3 会签、时间戳、字数上限、失败落 ASK/failures）
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const regen = require('../relay/regenerate-08');
const audit = require('../relay/audit');

function makeFixture(tag, opts) {
  const o = opts || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'regen08-' + tag + '-'));
  const itemDir = path.join(root, 'dialogue', '125-调度根因修复');
  const outbox = path.join(itemDir, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(root, 'dialogue', 'agents.json'), JSON.stringify({
    project: 'stock-analyzer', root: 'stock-analyzer', agents: [
      { name: '豆包', roles: ['proposer', 'builder'], cli: null },
      { name: 'WorkBuddy', roles: ['reviewer'], cli: null },
      { name: 'Trae', roles: ['reviewer', 'acceptor'], cli: 'traecli' },
      { name: 'dsh', roles: ['reviewer', 'summarizer'], cli: 'dsh' }
    ]
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(itemDir, 'STATUS.md'), [
    '任务：125-调度根因修复', '', '阶段：待拍板', '等谁：用户',
    '参与方：提案方=豆包；施工方=豆包；评审方=WorkBuddy,Trae,dsh；汇总方=dsh；验收方=Trae',
    '上一动作：测试', '更新时间：2026-12-23 12:30', ''
  ].join('\n'), 'utf8');
  const sig = o.sig || ['- WorkBuddy：认可 / 2026-12-23 12:10 / 03-评审-WorkBuddy.md', '- dsh：认可 / 2026-12-23 12:13 / 03-评审-dsh.md', '- Trae：认可 / 2026-12-23 12:25 / 03-评审-Trae.md'].join('\n');
  const f07 = [
    '# 07-最终方案', '版本：v3', '状态：有效', '', '## 推荐方案', 'W1–W8 落地。', '',
    '## 会签（全部「认可」才可进拍板）', sig, '', '## 风险', '已列。', ''
  ].join('\n');
  fs.writeFileSync(path.join(itemDir, '07-最终方案.md'), f07, 'utf8');
  return { root, itemDir, outbox, f07, hash: audit.sha256(fs.readFileSync(path.join(itemDir, '07-最终方案.md'))) };
}

// 1) 正常重生：v3/hash/3/3/时间戳/字数，写 08 与审计
{
  const fx = makeFixture('ok');
  const r = regen.regenerate08({ projectRoot: fx.root, item: '125', generatedAt: '2026-12-23T12:30:00+08:00' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.version, 'v3');
  assert.strictEqual(r.hash, fx.hash);
  assert.strictEqual(r.signed, '3/3');
  assert.ok(r.total_han <= 4000 && r.seg04_han <= 1500, JSON.stringify({ t: r.total_han, s: r.seg04_han }));
  const out = fs.readFileSync(path.join(fx.itemDir, '08-外审包.md'), 'utf8');
  assert.ok(out.includes('v3') && out.includes(fx.hash) && out.includes('3/3'));
  assert.ok(out.includes('2026-12-23 12:10') && out.includes('2026-12-23 12:13') && out.includes('2026-12-23 12:25'));
  assert.ok(out.includes('生成时间：2026-12-23'));
  const ev = audit.createAudit(fx.outbox).entries().find((e) => e.event === '08_regenerated');
  assert.ok(ev && ev.signed === '3/3' && ev.hash === fx.hash);
}

// 2) 拒绝“会签时间晚于生成时间”的包（防倒挂），不覆盖旧 08，写 ASK + failures
{
  const fx = makeFixture('future');
  const old08 = '旧 08 保留\n';
  fs.writeFileSync(path.join(fx.itemDir, '08-外审包.md'), old08, 'utf8');
  const r = regen.regenerate08({ projectRoot: fx.root, item: '125', generatedAt: '2026-12-23T12:18:00+08:00' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'cosign_time_after_generated_at');
  assert.strictEqual(fs.readFileSync(path.join(fx.itemDir, '08-外审包.md'), 'utf8'), old08);
  assert.ok(fs.readFileSync(path.join(fx.itemDir, 'ASK.md'), 'utf8').includes('cosign_time_after_generated_at'));
  assert.ok(audit.readJsonl(path.join(fx.outbox, 'failures.jsonl')).some((x) => x.error === 'cosign_time_after_generated_at'));
}

// 3) 会签不全拒绝
{
  const fx = makeFixture('partial', { sig: '- WorkBuddy：认可 / 2026-12-23 12:10 / x\n- dsh：待签\n- Trae：待签' });
  const r = regen.regenerate08({ projectRoot: fx.root, item: '125', generatedAt: '2026-12-23T12:30:00+08:00' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'cosign_incomplete');
  assert.deepStrictEqual(r.detail.unsigned.sort(), ['Trae', 'dsh']);
}

// 4) 指定 expectHash 不一致拒绝
{
  const fx = makeFixture('hash');
  const r = regen.regenerate08({ projectRoot: fx.root, item: '125', expectHash: 'deadbeef', generatedAt: '2026-12-23T12:30:00+08:00' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, '07_hash_mismatch');
}

// 5) 07 缺会签节/版本拒绝
{
  const fx = makeFixture('noversion');
  fs.writeFileSync(path.join(fx.itemDir, '07-最终方案.md'), '# 07\n\n## 会签\n- WorkBuddy：认可 / 2026-12-23 12:10 / x\n', 'utf8');
  const r = regen.regenerate08({ projectRoot: fx.root, item: '125', generatedAt: '2026-12-23T12:30:00+08:00' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, '07_version_missing');
}

// 6) W3（第131条）：02 基线 08 不被 07 基线重生成覆盖
{
  const fx = makeFixture('02base');
  fs.writeFileSync(path.join(fx.itemDir, '02-提案.md'), '# 02-提案\n版本：v6\n', 'utf8');
  const base02 = '> 本包基于 02 v6，02 sha256=' + 'a'.repeat(64) + '\n\n# 08\n正文\n';
  fs.writeFileSync(path.join(fx.itemDir, '08-外审包.md'), base02, 'utf8');
  const r = regen.regenerate08({ projectRoot: fx.root, item: '125', generatedAt: '2026-12-23T12:30:00+08:00' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, '08_is_02_baseline');
  assert.strictEqual(fs.readFileSync(path.join(fx.itemDir, '08-外审包.md'), 'utf8'), base02);
}

// 7) W3：新任务（有 02、无既有 07 基线 08）不得用 07 基线产出新 08
{
  const fx = makeFixture('newtask');
  fs.writeFileSync(path.join(fx.itemDir, '02-提案.md'), '# 02-提案\n版本：v6\n', 'utf8');
  const r = regen.regenerate08({ projectRoot: fx.root, item: '125', generatedAt: '2026-12-23T12:30:00+08:00' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, '08_07_baseline_legacy_only');
  assert.ok(!fs.existsSync(path.join(fx.itemDir, '08-外审包.md')));
}

// 8) W3：旧任务兼容——既有 08 为「本包基于 07」时允许 07 路径重生成
{
  const fx = makeFixture('legacy07');
  fs.writeFileSync(path.join(fx.itemDir, '02-提案.md'), '# 02-提案\n版本：v6\n', 'utf8');
  fs.writeFileSync(path.join(fx.itemDir, '08-外审包.md'), '> 本包基于 07 v2，hash=' + 'b'.repeat(64) + '\n\n# 08 外审包\n旧\n', 'utf8');
  const r = regen.regenerate08({ projectRoot: fx.root, item: '125', generatedAt: '2026-12-23T12:30:00+08:00' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
}

console.log('PASS test_08_regenerate: 全部通过');