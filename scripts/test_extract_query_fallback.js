#!/usr/bin/env node
/**
 * scripts/test_extract_query_fallback.js — S1-1 兜底搜索词单测（第 05 条验收第 9 条）
 * ============================================================================
 * 断言对象：`lib/ai/llm.js` 的 `extractUserQueryFallback(messages)`
 * 为什么必须有本单测（P1）：`llm.js` 检索分支是 14 处联网入口的唯一兜底出口，
 *   9 处 pickModelFor(cfg,'web') 与 hotTopics:297 都靠它生成检索词；
 *   只靠 `grep -c "searchQuery:" ≥ 9` 验不到「兜底函数本身写坏」的情况。
 *
 * 覆盖 5 类用例（与 07 第三节验收第 9 条一一对应）：
 *   1) 含 ```json``` 块的消息
 *   2) 含裸 {...} 大块的消息
 *   3) 纯模板句开头（整段都是模板句）
 *   4) 正常自然语句
 *   5) 含 6 位股票代码
 * 断言：输出**不含**「以下是工作台代码采集」且**保留**股票代码。
 *
 * 用法：node scripts/test_extract_query_fallback.js
 * 零网络、零额度、不读写 data/。
 */
'use strict';

const { extractUserQueryFallback, extractUserQuery } = require('../lib/ai/llm');

const TPL = '以下是工作台代码采集并计算好的当日原始数据，JSON 是唯一事实来源';
let pass = 0;
let fail = 0;
function ok(cond, msg, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + msg); }
  else { fail += 1; console.log('  ✗ ' + msg + (extra ? '  → 实得：' + extra : '')); }
}
function hasTpl(s) { return String(s || '').includes('以下是工作台代码采集'); }

console.log('\n§1 含 ```json``` 块');
{
  const msgs = [{ role: 'user', content: `${TPL}：\n\n\`\`\`json\n{"symbol":"600909","pe":12.3}\n\`\`\`\n请分析华安证券 600909 的减持与质押情况。` }];
  const q = extractUserQueryFallback(msgs);
  ok(!hasTpl(q), '不含模板句「以下是工作台代码采集」', q);
  ok(q.includes('600909'), '保留 6 位股票代码 600909', q);
}

console.log('\n§2 含裸 {...} 大块');
{
  const msgs = [{ role: 'user', content: `${TPL}：\n{"symbol":"600909","pe":12.3,"pb":1.1,"roe":8.2,"debt":100,"cash":20}\n600909 今天为什么异动？` }];
  const q = extractUserQueryFallback(msgs);
  ok(!hasTpl(q), '不含模板句', q);
  ok(!q.includes('"pe"') && !q.includes('12.3'), '裸 JSON 主体被剥掉（不把字段名当检索词）', q);
  ok(q.includes('600909'), '保留股票代码', q);
}

console.log('\n§3 纯模板句开头（整段都是模板句，只有 JSON 与日期）');
{
  const msgs = [{ role: 'user', content: `${TPL}：\n{"symbol":"603014","name":"威高血净","reportDate":"2026-09-30","revenue":1.2}\n统计期间 2026-09-30，请按 JSON 作答。` }];
  const q = extractUserQueryFallback(msgs);
  ok(!hasTpl(q), '不含模板句（模板前缀被剥掉）', q);
  ok(q.includes('603014'), '仍保留股票代码 603014', q);
  ok(q.length > 0 && q.length <= 120, '非空且不超过 120 字', q);
}

console.log('\n§4 正常自然语句（不该被改写）');
{
  const msgs = [{ role: 'user', content: '华安证券最新公告里有没有减持或质押的消息？' }];
  const q = extractUserQueryFallback(msgs);
  ok(q.startsWith('华安证券最新公告'), '自然语句原样优先（不被模板剥离逻辑误伤）', q);
  ok(!hasTpl(q), '不含模板句', q);
}

console.log('\n§5 含 6 位代码（代码必须留住）');
{
  const msgs = [{ role: 'user', content: '请解读 688289 圣湘生物这一期的现金流与净利差异。' }];
  const q = extractUserQueryFallback(msgs);
  ok(q.includes('688289'), '保留 688289', q);
  ok(!hasTpl(q), '不含模板句', q);

  const msgs2 = [{ role: 'user', content: `${TPL}：\n{"a":1}\n对比一下这组数据。` }];
  const q2 = extractUserQueryFallback(msgs2);
  ok(!hasTpl(q2), '（补）整段无代码时也不吐模板句', q2);
}

console.log('\n§6 边界：非数组 / 无 user / 空内容');
{
  ok(extractUserQueryFallback(null) === '', 'null → 空串');
  ok(extractUserQueryFallback([]) === '', '空数组 → 空串');
  ok(extractUserQueryFallback([{ role: 'system', content: 'x' }]) === '', '无 user 消息 → 空串');
  ok(extractUserQueryFallback([{ role: 'user', content: '   ' }]) === '', '空白内容 → 空串');
}

console.log('\n§7 老函数行为不变（隔离修改）');
{
  const msgs = [{ role: 'user', content: `${TPL}：\n${'长'.repeat(300)}` }];
  const legacy = extractUserQuery(msgs);
  ok(legacy.length <= 200, 'extractUserQuery 仍截前 200 字（未改老行为）');
  ok(hasTpl(legacy), '老函数仍会吐出模板句（这正是新函数存在的理由，佐证不能只靠老函数）');
}

console.log(`\n=== 汇总：通过 ${pass}，失败 ${fail} ===`);
if (fail > 0) {
  console.log('❌ 兜底搜索词单测未通过');
  process.exit(1);
}
console.log('✅ 兜底搜索词单测通过');
