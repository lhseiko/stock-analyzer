/**
 * [第34条 个股决策试点] G1 汇总规则离线守卫（对应 07 v3 §1.1 / C6）
 * ==================================================================================
 * 覆盖：
 *  1) 三档裁决 7 组用例（含「恰好 60 分」边界、字段缺失兜底）
 *  2) 常量口径：安全边际 0.85（v1 改 0.9 已回退）、阈值 60、反对档仅「看跌」
 *  3) verdict 取值域枚举 = 看涨/看跌/震荡（lib/sameDayJudgment.js:243 实测同源，无「看多」）
 *  4) 静态断言：规则文件内部零网络（无 fetch / XHR），渲染文件不自算评分（无 parseFloat / 无除法评分）
 * 全程零网络、零外网请求（@test-scope: local）
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

let pass = 0, fail = 0;
const failures = [];
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; failures.push(msg); console.log('  ✗ ' + msg); }
}

const RULES_PATH = path.join(ROOT, 'public', 'js', 'stockDecisionRules.js');
const UI_PATH = path.join(ROOT, 'public', 'js', 'newStockDecision.js');

console.log('===== 第34条 G1 规则纯函数守卫 =====');

const R = require(RULES_PATH);
const decide = R.decide;

// 1) 三档裁决
{
  ok(typeof decide === 'function', 'decide 可被 require 调用（双导出生效）');

  ok(decide({ overallRating: '高估', verdict: '看涨', fundamentalScore: 70 }) === '不建议',
    '用例1 高估（看涨+70）→ 不建议');

  ok(decide({ overallRating: '低估', verdict: '看涨', fundamentalScore: 70 }) === '可考虑',
    '用例2 低估 + 看涨 + 70 → 可考虑');

  ok(decide({ overallRating: '低估', verdict: '看跌', fundamentalScore: 70 }) === '观察',
    '用例3 低估 + 看跌 + 70 → 观察（方向反对）');

  ok(decide({ overallRating: '低估', verdict: '看涨', fundamentalScore: 55 }) === '观察',
    '用例4 低估 + 看涨 + 55 → 观察（阈值以下）');

  ok(decide({ overallRating: '低估', verdict: '看涨', fundamentalScore: 60 }) === '可考虑',
    '用例5 低估 + 看涨 + 60 → 可考虑（边界 >=60）');

  ok(decide({ overallRating: '合理', verdict: '看涨', fundamentalScore: 70 }) === '观察',
    '用例6 合理 → 观察');

  ok(decide({ overallRating: '低估', verdict: '震荡', fundamentalScore: 70 }) === '可考虑',
    '用例6b 低估 + 震荡 + 70 → 可考虑（震荡=中性档，不算反对）');

  ok(decide({}) === '观察', '用例7a 全空入参 → 观察（不瞎判）');
  ok(decide({ overallRating: null, verdict: '看涨', fundamentalScore: 70 }) === '观察', '用例7b 评级缺失 → 观察');
  ok(decide({ overallRating: '低估', verdict: null, fundamentalScore: 70 }) === '观察', '用例7c 方向缺失 → 观察');
  ok(decide({ overallRating: '低估', verdict: '看涨', fundamentalScore: null }) === '观察', '用例7d 评分缺失 → 观察');
  ok(decide(null) === '观察', '用例7e 入参 null → 观察');
  ok(decide({ overallRating: '低估', verdict: '看涨', fundamentalScore: '不是数字' }) === '观察', '用例7f 评分非数字 → 观察');
}

// 2) 常量口径
{
  ok(R.SAFETY_MARGIN === 0.85, `安全边际 = 0.85（实测 ${R.SAFETY_MARGIN}；v1 曾改 0.9 已回退）`);
  ok(R.FUNDAMENTAL_SCORE_THRESHOLD === 60, `基本面阈值 = 60（实测 ${R.FUNDAMENTAL_SCORE_THRESHOLD}）`);
  ok(Array.isArray(R.VERDICT_AGAINST) && R.VERDICT_AGAINST.length === 1 && R.VERDICT_AGAINST[0] === '看跌',
    `反对档仅「看跌」（实测 ${JSON.stringify(R.VERDICT_AGAINST)}）`);
  ok(Array.isArray(R.VERDICTS) && R.VERDICTS.join(',') === '看涨,看跌,震荡',
    `verdict 取值域 = 看涨/看跌/震荡（实测 ${(R.VERDICTS || []).join(',')}；无「看多」）`);
  ok(!R.VERDICTS.includes('看多') && !R.VERDICTS.includes('中性'),
    '取值域不含「看多」「中性」（v1/v2 误写的两个词）');
}

// 3) 与后端枚举同源（源码静态对照，不联网）
{
  const sameDay = fs.readFileSync(path.join(ROOT, 'lib', 'sameDayJudgment.js'), 'utf8');
  ok(/\{\s*涨:\s*'看涨',\s*跌:\s*'看跌',\s*震荡:\s*'震荡'\s*\}/.test(sameDay),
    '后端取值域映射与前端枚举一致（lib/sameDayJudgment.js VERdict_LABEL）');
}

// 4) 静态断言（C6 三条）
{
  const rulesSrc = fs.readFileSync(RULES_PATH, 'utf8');
  ok(!/\bfetch\s*\(/.test(rulesSrc), '规则文件无 fetch(（不吃网络）');
  ok(!/XMLHttpRequest/.test(rulesSrc), '规则文件无 XMLHttpRequest');
  ok(!/['"\u0060]\/api\//.test(rulesSrc), '规则文件无接口字符串字面量（/api/…）');

  const uiSrc = fs.readFileSync(UI_PATH, 'utf8');
  ok(!/parseFloat/.test(uiSrc), '渲染文件无 parseFloat（不自算分）');
  ok(!/score\s*=/.test(uiSrc), '渲染文件无本地评分赋值');
  ok(/StockDecisionRules/.test(uiSrc) && /\.decide\(/.test(uiSrc), '渲染文件裁决只走 StockDecisionRules.decide（唯一入口）');
  ok(/SLICE_MARK/.test(uiSrc) === false, '占位检查：无遗留标记');
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exit(1); }
process.exit(0);
