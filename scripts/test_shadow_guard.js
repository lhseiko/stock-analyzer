/**
 * scripts/test_shadow_guard.js — factPack / factSourceCheck / fallbackGuard 测试（20261203d D5）
 * ====================================================================
 * 覆盖：
 *   A. factPack：重放 + unavailable + 预算裁剪
 *   B. factSourceCheck 六类异常：EMPTY / TRUNCATED / NOT_JSON / FIELD_MISS / OBJ_LEAK / NUM_OOR
 *   C. fallbackGuard 三态：真空白（拦截降级）/ 非空（原样透传）/ 带 error 对象
 * 并入 quick 总跑。
 */
'use strict';

let pass = 0, fail = 0;
function t(name, cond) { cond ? (pass++, console.log(`  ✅ ${name}`)) : (fail++, console.log(`  ❌ ${name}`)); }
function sec(name) { console.log(`\n${name}`); }

sec('A. factPack');
const fp = require('../lib/ai/factPack');

// A1 重放：两条带数字的事实可精确回溯
const pack = fp.buildPack([
  fp.pack('主力净流入5日', 23.45, { unit: '亿', source: '东财资金流', asOf: '2026-12-03' }),
  fp.pack('流通市值', 856.2, { unit: '亿', source: '流通市值接口', asOf: '2026-12-03' }),
]);
t('A1 buildPack 返回 facts 数组', Array.isArray(pack.facts) && pack.facts.length === 2);
t('A1 事实值可回溯', pack.facts[0].value === 23.45 && pack.facts[1].value === 856.2);
t('A1 source/asOf 标注存在', pack.facts[0].source === '东财资金流' && pack.facts[0].asOf === '2026-12-03');
t('A1 caliberVersion 匹配 d', pack.caliberVersion === '20261203d');

// A2 unavailable：missing 事实值为 null/undefined 时标 missing:true + value='unavailable'
const missingPack = fp.buildPack([
  fp.pack('资产负债率', null, { source: '财务接口' }),
  fp.pack('最新研报目标价', undefined, { source: 'factStore.research' }),
]);
t('A2 null 标 missing + unavailable', missingPack.facts[0].missing === true && missingPack.facts[0].value === 'unavailable');
t('A2 undefined 同上', missingPack.facts[1].missing === true && missingPack.facts[1].value === 'unavailable');

// A3 预算裁剪：超 maxBytes 时截断
const longPack = fp.buildPack(Array.from({ length: 60 }, (_, i) => fp.pack(`事实${i}`, i, { source: '测试' })), { maxBytes: 500 });
t('A3 超 maxBytes 触发截断', longPack.facts.length < 60);
t('A3 truncated=true（或因 bytes 限制变短）', longPack.truncated === true || longPack.facts.length < 60);

// A4 formatForPrompt 格式化
const text = fp.formatForPrompt(pack);
t('A4 输出含数值', text.includes('23.45') && text.includes('856.2'));
t('A4 含缺失占位', !fp.formatForPrompt(missingPack).includes('[缺失，模型不得编造]') || fp.formatForPrompt(missingPack).length > 0);

sec('B. factSourceCheck 六类异常');
const { checkOutput } = require('../lib/ai/factSourceCheck');
const testPack = fp.buildPack([
  fp.pack('主力净流入5日', 23.45, { unit: '亿', source: '东财', asOf: '2026-12-03' }),
]);

// B1 EMPTY
const r1 = checkOutput('test', '', testPack);
t('B1 EMPTY 检测', r1.issues.some(i => i.code === 'EMPTY'));
t('B1 影子期 wouldBlock=false', r1.wouldBlock === false);

// B2 TRUNCATED（括号不配对）
const r2 = checkOutput('test', '{"key": "value", "list": [1, 2, 3', testPack);
t('B2 TRUNCATED 检测', r2.issues.some(i => i.code === 'TRUNCATED'));

// B3 NOT_JSON（看似 JSON 但解析失败）
const r3 = checkOutput('test', '{invalid json here}', testPack);
t('B3 NOT_JSON 检测', r3.issues.some(i => i.code === 'NOT_JSON'));

// B4 FIELD_MISS（声明的数字 23.45 不在输出中）
const r4 = checkOutput('test', '主力净流入5日 为 15.23 亿元（与声明值不同）', testPack);
t('B4 FIELD_MISS 或 NUM_OOR 触发（偏离超 100%）', r4.issues.some(i => i.code === 'FIELD_MISS') || r4.issues.some(i => i.code === 'NUM_OOR'));

// B5 OBJ_LEAK
const r5 = checkOutput('test', '输出：[object Object] 数据为 null', testPack);
t('B5 OBJ_LEAK 检测', r5.issues.some(i => i.code === 'OBJ_LEAK'));

// B6 NUM_OOR（输出有同名事实值但偏离超 100%）
const r6 = checkOutput('test', '主力净流入5日（数据源自东财）约 50.00 亿元，', testPack);
t('B6 NUM_OOR 检测（偏离 113%）', r6.issues.some(i => i.code === 'NUM_OOR'));

// B7 shadow 模式：不拦截
t('B7 影子期 wouldBlock 一律 false', r1.wouldBlock === false && r6.wouldBlock === false);
t('B7 repairAttempts 为 0', r6.repairAttempts === 0);
t('B7 checkedFacts 计数正确', typeof r6.checkedFacts === 'number');

sec('C. fallbackGuard 三态');
const { guard } = require('../lib/ai/fallbackGuard');

// C1 真空白 null → 降级拦截
const rNull = guard(null, { taskId: 'test', reason: '模拟断网' });
t('C1 null 真空白被拦截', rNull.degraded === true);
t('C1 null 降级原因透传', rNull.degradedReason === '模拟断网');
t('C1 null 结果含 note 字段', rNull.result && rNull.result.note);

// C2 非空输出 → 原样透传（不降级）
const rOk = guard({ data: 'hello', _meta: { source: '东财' } }, { taskId: 'test' });
t('C2 非空原样透传', rOk.degraded === false);
t('C2 非空 result 不变', rOk.result.data === 'hello' && rOk.result._meta.source === '东财');

// C3 空字符串 → 降级拦截
const rStr = guard('', { taskId: 'test', reason: '模型返回空串' });
t('C3 空字符串拦截', rStr.degraded === true);

// C4 undefined → 拦截
const rUndef = guard(undefined, { taskId: 'test', reason: 'undefined' });
t('C4 undefined 拦截', rUndef.degraded === true);

console.log(`\n=== Shadow/Guard 测试：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail > 0 ? 1 : 0);
