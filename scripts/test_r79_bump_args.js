// scripts/test_r79_bump_args.js — 第 79 条 C 件守卫：bump_version.js 位置参数解析十例（零网络、零副作用、零 AI）
// 覆盖（07 §2.3 表）：
//   例1  ['20261216a']                              → 20261216a / note ''
//   例2  ['20261216a','--note','第79条 三处小缺陷']  → 20261216a / note 原串
//   例3  ['--dry-run','20261216a']                  → 20261216a / dryRun=true
//   例4  ['20261216a','--note','20261216a']         → 20261216a / note '20261216a'
//   例5  ['20261216a','--note']（无值）              → 20261216a / note ''
//   例6  ['20261216a','--note','--xx']              → 显式报错（不支持）
//   例7  ['--note','--xx','20261216a']              → 显式报错（不支持）
//   例8  ['--dry-run','20261216a','--note','n1']    → 20261216a / note 'n1'
//   例9  ['20261216b','额外']（双位置参数）          → 20261216b（取首个）
//   例10 ['20261216a','--dry-run']（版本在 flag 后） → 20261216a / dryRun=true
// 解析逻辑**从源码抽取求值**（不手抄一份复刻式），防「守卫绿了、源码飘了」；例6/7 走真实 CLI 子进程验报错。
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SRC_PATH = path.join(ROOT, 'scripts/bump_version.js');
const SRC = fs.readFileSync(SRC_PATH, 'utf8');

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }

console.log('\n[源码抽取：真实解析式求值]');
const noteLine = SRC.match(/^const note = (.+);$/m);
const nextLine = SRC.match(/^const nextVer = (.+);$/m);
ok(!!noteLine, '源码存在 `const note = …` 行');
ok(!!nextLine, '源码存在 `const nextVer = …` 行');
let parse = null;
if (noteLine && nextLine) {
  const noteExpr = noteLine[1];
  const nextExpr = nextLine[1];
  parse = function (args) {
    const noteIdx = args.indexOf('--note');
    const note = new Function('args', 'noteIdx', 'return (' + noteExpr + ');')(args, noteIdx);
    const nextVer = new Function('args', 'noteIdx', 'return (' + nextExpr + ');')(args, noteIdx);
    const dryRun = args.includes('--dry-run');
    return { note: note, nextVer: nextVer, dryRun: dryRun };
  };
}

console.log('\n[十例解析]');
const CASES = [
  [1, ['20261216a'], '20261216a', '', false],
  [2, ['20261216a', '--note', '第79条 三处小缺陷'], '20261216a', '第79条 三处小缺陷', false],
  [3, ['--dry-run', '20261216a'], '20261216a', '', true],
  [4, ['20261216a', '--note', '20261216a'], '20261216a', '20261216a', false],
  [5, ['20261216a', '--note'], '20261216a', '', false],
  [8, ['--dry-run', '20261216a', '--note', 'n1'], '20261216a', 'n1', true],
  [9, ['20261216b', '额外'], '20261216b', '', false],
  [10, ['20261216a', '--dry-run'], '20261216a', '', true]
];
for (const [no, args, wantVer, wantNote, wantDry] of CASES) {
  const r = parse ? parse(args) : {};
  ok(r.nextVer === wantVer, `例${no} 输入 ${JSON.stringify(args)} → nextVer ${r.nextVer}（期望 ${wantVer}）`);
  ok(r.note === wantNote, `例${no} note = ${JSON.stringify(r.note)}（期望 ${JSON.stringify(wantNote)}）`);
  ok(r.dryRun === wantDry, `例${no} dryRun = ${r.dryRun}（期望 ${wantDry}）`);
}

console.log('\n[例6/例7：--note 值以 -- 开头 → 显式报错（真实 CLI 子进程）]');
{
  const runs = [
    ['例6', ['20261216a', '--note', '--xx']],
    ['例7', ['--note', '--xx', '20261216a']]
  ];
  for (const [tag, args] of runs) {
    const r = spawnSync(process.execPath, [SRC_PATH].concat(args), { encoding: 'utf8' });
    const msg = (r.stderr || '') + (r.stdout || '');
    ok(r.status === 1, `${tag} 退出码 1（实得 ${r.status}）`);
    ok(/不能以 "--" 开头/.test(msg), `${tag} stderr 明示「不能以 "--" 开头」`);
    ok(!/DRY-RUN|共 \d+ 处文件变更/.test(msg), `${tag} 未执行任何升版动作（不静默吞）`);
  }
}

console.log('\n[反漂移：源码口径断言]');
{
  // 去掉注释行再断言：修正式解释里会引述旧式原文，那是留痕、不是代码
  const CODE = SRC.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  ok(/noteIdx < 0 \|\| i !== noteIdx \+ 1/.test(CODE), '源码含修正式 (noteIdx < 0 || i !== noteIdx + 1)');
  ok(!/args\.indexOf\(a\) !== noteIdx \+ 1/.test(CODE), '旧的 args.indexOf(a) !== noteIdx + 1 已移除（仅注释可引述）');
  ok(/args\[noteIdx \+ 1\]\.startsWith\('--'\)/.test(CODE), '源码含 --note 值以 -- 开头的报错判据');
  ok(/^const args = process\.argv\.slice\(2\);$/m.test(CODE), '参数取自 argv.slice(2)（未被改写入口）');
}

const pass = results.filter(r => r.pass).length;
console.log('\n===== r79 bump_version 参数解析守卫：' + pass + '/' + results.length + ' =====');
if (pass !== results.length) {
  console.log('失败项：');
  results.filter(r => !r.pass).forEach(r => console.log('  - ' + r.name));
  process.exit(1);
}
