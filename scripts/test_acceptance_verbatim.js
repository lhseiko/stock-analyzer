#!/usr/bin/env node
/**
 * test_acceptance_verbatim.js — 第130条 S3 验收硬闸按块匹配 正反夹具
 * 覆盖：同块判定通过（先引文后表内判定/列表行）、跨要求借用拒、无证据已覆盖拒、
 * 未覆盖/理解有偏差须非空证据、状态作废/缺头/假锚点拒、伪造缺锚点豁免拒、
 * 多子句缺任一判定严格失败且错误含全部出现行号、127/128 --legacy-compat exit 0、
 * --legacy-compat 用于其他条号报错。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MOD = path.join(ROOT, 'scripts', 'check_acceptance_verbatim.js');
const cv = require(MOD);

const R1 = '把服务切回百炼，并保留火山休眠配置。';
const R2 = '验收改为wb，其他不变。';
function anchor(t) { return `首10字=${t.slice(0, 10)} / 末10字=${t.slice(-10)} / 总字数=${t.length}`; }
function originalMd() {
  return `# 原话\n\n## 第 1 轮\n\n\`\`\`text\n${R1}\n\`\`\`\n锚点：${anchor(R1)}\n\n## 第 2 轮\n\n\`\`\`text\n${R2}\n\`\`\`\n锚点：${anchor(R2)}\n`;
}
const GOOD_ROUND1 = '| 把服务切回百炼 | 已覆盖 | 证据：public/js/app.js L6500 |\n| 并保留火山休眠配置 | 已覆盖 | 证据：lib/ai/config.js L260 |\n';
const GOOD_ROUND2 = '- 要求句：验收改为wb → 已覆盖；证据：13-任务卡.md §4\n- 要求句：其他不变 → 已覆盖；证据：00-原话.md 第1轮锚点\n';
const HEAD = '角色：验收方(WorkBuddy)\n作者：WorkBuddy\n时间：2026-12-23 23:00\n状态：有效\n';
function goodBody() {
  return `${HEAD}## 第 1 轮\n${GOOD_ROUND1}## 第 2 轮\n${GOOD_ROUND2}`;
}

let seq = 0;
function fixture(name, report, opts) {
  const o = opts || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `r130-acv-${++seq}-`));
  const dir = path.join(root, 'dialogue', '999-夹具');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '00-原话.md'), o.original || originalMd(), 'utf8');
  if (o.status) fs.writeFileSync(path.join(dir, 'STATUS.md'), o.status, 'utf8');
  if (o.decision) fs.writeFileSync(path.join(dir, '11-拍板.md'), o.decision, 'utf8');
  if (report !== null && report !== undefined) fs.writeFileSync(path.join(dir, '14-验收-WorkBuddy.md'), report, 'utf8');
  return root;
}
function runCase(report, opts) {
  const root = fixture('x', report, opts);
  return cv.validateAcceptance(Object.assign({ caseNo: 999, root, agent: 'WorkBuddy', allowWaiver: true }, opts || {}));
}
function expectFail(name, report, re, opts) {
  const r = runCase(report, opts);
  assert.strictEqual(r.ok, false, `${name} 应拒绝，实际通过`);
  if (re) {
    const all = r.errors.join('\n');
    assert.ok(re.test(all), `${name} 错误信息不匹配 ${re}: ${all}`);
  }
  return r;
}
function expectOk(name, report, opts) {
  const r = runCase(report, opts);
  assert.strictEqual(r.ok, true, `${name} 应通过，实际拒绝：${r.errors.join(' ; ')}`);
  return r;
}

// 1) 同块通过：先引文/要求句，后表内判定与证据；表行块、列表行块均支持
expectOk('good table+list', goodBody());
expectOk('uncovered/misunderstood with evidence allowed', `${HEAD}## 第 1 轮
| 把服务切回百炼 | 理解有偏差 | 证据：public/js/app.js L1 与目标不符 |
| 并保留火山休眠配置 | 未覆盖 | 依据：lib/ai/config.js L2 尚未实现 |
## 第 2 轮
${GOOD_ROUND2}`);

// 2) 跨要求借用拒：第二条要求单独一块无判定，另起一行判定不共块
expectFail('cross-block borrow', `${HEAD}## 第 1 轮
| 把服务切回百炼 | 已覆盖 | 证据：public/js/app.js L6500 |
| 并保留火山休眠配置 | 待核 | 证据：无 |
判定：已覆盖；证据：lib/ai/config.js L260
## 第 2 轮
${GOOD_ROUND2}`, /跨|未.*判定|缺.*判定|证据|覆盖/);

// 3) 无证据“已覆盖”拒（空证据/缺证据字段）
expectFail('covered no evidence', `${HEAD}## 第 1 轮
| 把服务切回百炼 | 已覆盖 | 证据： |
| 并保留火山休眠配置 | 已覆盖 |  |
## 第 2 轮
${GOOD_ROUND2}`, /证据|覆盖/);

// 4) 未覆盖/理解有偏差也必须非空证据
expectFail('uncovered no evidence', `${HEAD}## 第 1 轮
| 把服务切回百炼 | 未覆盖 | 证据： |
| 并保留火山休眠配置 | 已覆盖 | 证据：lib/ai/config.js L260 |
## 第 2 轮
${GOOD_ROUND2}`, /证据|覆盖/);
expectFail('misunderstood no evidence', `${HEAD}## 第 1 轮
| 把服务切回百炼 | 理解有偏差 | 证据： |
| 并保留火山休眠配置 | 已覆盖 | 证据：lib/ai/config.js L260 |
## 第 2 轮
${GOOD_ROUND2}`, /证据|覆盖/);

// 5) 状态作废 / 缺头 / 重复状态头 / 假锚点
expectFail('status voided', goodBody().replace('状态：有效', '状态：作废：硬闸拒绝'), /作废|硬闸拒绝/);
expectFail('missing header', goodBody().replace('角色：验收方(WorkBuddy)\n', ''), /角色|文件头|缺/);
expectFail('missing status', goodBody().replace('状态：有效\n', ''), /状态|文件头/);
expectFail('fake anchor', goodBody(), /锚点|首10字|总字数/, { original: originalMd().replace(anchor(R1), '首10字=假的首十字啊 / 末10字=假的末十字啊 / 总字数=3') });
expectFail('anchor missing', goodBody(), /锚点|缺/, { original: originalMd().replace(`锚点：${anchor(R2)}`, '') });

// 5b) 多轮追加验收：只以最新一次验收段为准；旧段含历史拒绝标记/重复状态头不污染最新有效报告
const olderRejected = `<!-- relay-provenance: cli=traecli; time=2026-12-23 21:30:38; stdout_sha256=a; body_sha256=b -->
## 第 1 次验收/复验

<!-- relay-result: wake_id=w-old; round=1; body_sha256=b; task_no=999; file=14-验收-WorkBuddy.md -->
- wake_id：w-old

${goodBody()}

## 硬闸拒绝（check_acceptance_verbatim）
- 第 1 轮要求句缺判定：历史旧报告
`;
const latestGood = `## 第 2 次验收/复验

<!-- relay-result: wake_id=w-new; round=2; body_sha256=c; task_no=999; file=14-验收-WorkBuddy.md -->
- wake_id：w-new

${goodBody()}`;
expectOk('multi-round latest valid ignores earlier rejected section', `${olderRejected}\n\n${latestGood}`);
expectFail('multi-round latest duplicate status still rejects', `${latestGood}\n\n## 第 3 次验收/复验\n\n${goodBody().replace('状态：有效\n', '状态：有效\n状态：有效\n')}`, /状态头重复/);
expectFail('multi-round latest missing round rejects despite older valid', `${latestGood}\n\n## 第 3 次验收/复验\n\n${HEAD}## 第 1 轮\n${GOOD_ROUND1}`, /缺第 2 轮/);

// 6) 伪造缺锚点豁免拒：无 14，STATUS 声明豁免但 11 无对应锚点
const waiverStatus = '阶段：已归档\n等谁：无\n更新时间：2026-12-23 23:00\n';
expectFail('fake waiver', null, /豁免|拍板|锚点|13-任务卡/, {
  status: waiverStatus,
  decision: '# 拍板\n用户已口头同意归档（无锚点）。\n',
  allowWaiver: true,
});

// 7) 多子句缺任一判定严格失败；错误含所有出现行号与预览
const missClause = `${HEAD}## 第 1 轮
| 把服务切回百炼 | 已覆盖 | 证据：public/js/app.js L6500 |
| 并保留火山休眠配置 | 已覆盖 | 证据：lib/ai/config.js L260 |
## 第 2 轮
- 要求句：验收改为wb → 已覆盖；证据：13-任务卡.md §4\n`;
const rMiss = expectFail('multi clause missing one', missClause, /其他不变/);
// 出现多次但均无判定：错误必须含全部出现行号
const twiceNoJudge = `${HEAD}## 第 1 轮
- 把服务切回百炼 说明一
- 并保留火山休眠配置 证据：a.js L1
- 把服务切回百炼 说明二
- 并保留火山休眠配置 证据：b.js L2
## 第 2 轮
${GOOD_ROUND2}`;
const rLines = expectFail('all occurrence line numbers', twiceNoJudge, /出现行号：6,8/);
assert.ok(/出现行号：7,9/.test(rLines.errors.join('\n')));
assert.ok(/预览：L6:.*L8:/.test(rLines.errors.join('\n')));

// 8) 127/128 --legacy-compat 放行；其他条号用 legacy 报错
for (const n of [127, 128]) {
  const p = spawnSync(process.execPath, [MOD, '--case', String(n), '--root', ROOT, '--legacy-compat'], { encoding: 'utf8' });
  assert.strictEqual(p.status, 0, `case ${n} legacy 应 exit 0: ${p.stdout}\n${p.stderr}`);
}
const p130 = spawnSync(process.execPath, [MOD, '--case', '130', '--root', ROOT, '--legacy-compat'], { encoding: 'utf8' });
assert.notStrictEqual(p130.status, 0, 'case 130 legacy 应报错');
assert.ok(/仅覆盖 127\/128/.test(p130.stdout), p130.stdout);

// 9) 第136条 S3/S6：--stdin 只读输入壳（合规 exit 0；缺证据/缺点号/缺同块判定 exit 1；空输入清晰报错），--file 兼容
const r136a = '反复出现格式问题无法验收，这个有没有记录下来？';
const r136b = '立。完成135后，就推进.';
const r136c = '按方案执行';
const orig136 = `# 00-原话\n\n## 第 1 轮\n\n\`\`\`text\n${r136a}\n\`\`\`\n锚点：${anchor(r136a)}\n\n## 第 2 轮\n\n\`\`\`text\n${r136b}\n\`\`\`\n锚点：${anchor(r136b)}\n\n## 第 3 轮\n\n\`\`\`text\n${r136c}\n\`\`\`\n锚点：${anchor(r136c)}\n`;
const root136 = fs.mkdtempSync(path.join(os.tmpdir(), 'r136-acv-'));
const dir136 = path.join(root136, 'dialogue', '136-验收格式根治');
fs.mkdirSync(dir136, { recursive: true });
fs.writeFileSync(path.join(dir136, '00-原话.md'), orig136, 'utf8');
const body136 = `角色：验收方\n作者：Trae\n时间：2026-12-26 00:30\n状态：有效\n结论：通过\n流程状态：验收通过（已归档 / 无）\n## 第 1 轮\n- 反复出现格式问题无法验收 → 已覆盖；证据：relay/entry.js L409\n- 这个有没有记录下来 → 已覆盖；证据：dialogue/136-验收格式根治/STATUS.md\n## 第 2 轮\n- 完成135后 → 已覆盖；证据：dialogue/135-验收-Trae.md\n- 就推进. → 已覆盖；证据：dialogue/136-验收格式根治/11-拍板.md\n## 第 3 轮\n- 按方案执行 → 已覆盖；证据：dialogue/136-验收格式根治/11-拍板.md\n`;
const runStdin = (caseNo, root, input, extra) => spawnSync(process.execPath, [MOD, '--case', String(caseNo), '--root', root, '--stdin'].concat(extra || []), { encoding: 'utf8', input });
const p136ok = runStdin(136, root136, body136);
assert.strictEqual(p136ok.status, 0, `136 --stdin 合规应 exit 0: ${p136ok.stdout}\n${p136ok.stderr}`);
assert.ok(/逐轮逐要求句校验通过/.test(p136ok.stdout), p136ok.stdout);
const p136dot = runStdin(136, root136, body136.replace('- 就推进. → 已覆盖', '- 就推进 → 已覆盖'));
assert.notStrictEqual(p136dot.status, 0, '就推进 缺半角句点应拒绝');
assert.ok(/就推进\./.test(p136dot.stdout), p136dot.stdout);
const p136ev = runStdin(136, root136, body136.replace('证据：dialogue/136-验收格式根治/11-拍板.md\n## 第 3 轮', '证据：\n## 第 3 轮'));
assert.notStrictEqual(p136ev.status, 0, '已覆盖 空证据应拒绝');
assert.ok(/证据|覆盖/.test(p136ev.stdout), p136ev.stdout);
const body136cross = body136.replace('- 就推进. → 已覆盖；证据：dialogue/136-验收格式根治/11-拍板.md\n', '- 就推进.\n\n判定：已覆盖；证据：dialogue/136-验收格式根治/11-拍板.md\n');
const p136cross = runStdin(136, root136, body136cross);
assert.notStrictEqual(p136cross.status, 0, '跨块借判定应拒绝');
const p136empty = runStdin(136, root136, '');
assert.notStrictEqual(p136empty.status, 0, '空 stdin 应拒绝');
assert.ok(/标准输入为空|未收到候选报告文本/.test(p136empty.stdout), p136empty.stdout);
// --file 兼容
const file136 = path.join(dir136, '14-验收-Trae.md');
fs.writeFileSync(file136, body136, 'utf8');
const p136file = spawnSync(process.execPath, [MOD, '--case', '136', '--root', root136, '--file', file136], { encoding: 'utf8' });
assert.strictEqual(p136file.status, 0, `136 --file 兼容应 exit 0: ${p136file.stdout}\n${p136file.stderr}`);

console.log('PASS  S3 验收硬闸按块匹配正反夹具（含 127/128 legacy）');
console.log('PASS  missing clause preview sample:', (rMiss.errors[0] || '').slice(0, 120));
console.log('PASS  occurrence lines sample:', (rLines.errors[0] || '').slice(0, 160));
console.log('ALL PASSED (' + seq + ' fixtures)');