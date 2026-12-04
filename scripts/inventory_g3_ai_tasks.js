#!/usr/bin/env node
/**
 * 第 10 条 0-3 · G3 AI 链路现状表（只读扫描）
 * 数据源：lib/ai/modelPolicy.js 的 TASKS（20 个登记任务）+ 本次逐任务实读代码的人工核对表。
 * 产物：docs/inventory-g3-ai-tasks.md（只读，不调用任何模型）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'inventory-g3-ai-tasks.md');
const { TASKS, auditRegistry } = require(path.join(ROOT, 'lib', 'ai', 'modelPolicy'));

// 逐任务实读代码后的现状（2026-12-03 第 0 期核对；不照抄旧 P2 表）
const DETAIL = {
  stock_review: {
    facts: 'context 全量 JSON（行情/量能/资金/融资融券/技术面），JSON 即唯一事实源',
    fallback: '本地失败→llm 兜底链（modelWeb→modelBackup）；最终 degraded→快照 markdown（非空白）',
    thinking: '未设置（默认）',
    timeout: 'TIMEOUT_MS=300s + overallBudgetMs=360s（stockReview.js:34,37）',
    cache: '无缓存版本门控；promptSha1 只进元信息',
  },
  daily_review: {
    facts: 'context JSON（大盘指数/板块/情绪/涨停等）',
    fallback: '失败→degraded 快照 markdown（非空白）',
    thinking: '未设置（默认）',
    timeout: 'TIMEOUT_MS=300s（reviewLlm.js:27）',
    cache: '无缓存版本门控；promptSha1 进元信息',
  },
  deep_summary: {
    facts: '个股全卡片 digest（前端/后端汇总后的卡片数据）',
    fallback: '缓存命中→缓存保护；NO_KEY/EMPTY→结构化失败（无快照，可能空白）',
    thinking: '未设置（默认）',
    timeout: '默认 180s',
    cache: 'DEEP_SUMMARY_VERSION + digestHash + TTL',
  },
  research_summary: {
    facts: '本地研报列表文本（local 分支）',
    fallback: '本地不可用→web-fallback（modelWeb）；失败→API_ERROR；半静态缓存可命中',
    thinking: '未设置（默认）',
    timeout: '默认 180s',
    cache: 'SEMI_STATIC_TTL_MS（无版本门控）',
  },
  announcement_summary: {
    facts: '本地公告列表文本（local 分支）',
    fallback: '本地不可用→web-fallback；失败→API_ERROR；半静态缓存可命中',
    thinking: '未设置（默认）',
    timeout: '默认 180s',
    cache: 'SEMI_STATIC_TTL_MS（无版本门控）',
  },
  augment_local: {
    facts: 'F10 本地事实文本',
    fallback: '本地事实不可用→web-fallback；模型失败→错误（无快照）',
    thinking: '未设置（默认）',
    timeout: '默认 180s',
    cache: '结果缓存（date + TTL）',
  },
  event_triage: {
    facts: '候选快讯数组（id/title/summary 截断 200 字）',
    fallback: '失败→返回空判定，不阻断事件流水',
    thinking: '未设置（默认）',
    timeout: 'cfg.models.triageTimeoutMs || 180s',
    cache: '无',
  },
  company_deep_local: {
    facts: '本地事实文本（公司画像/财务）',
    fallback: 'web 失败且本地可用→本地纯推理；再失败→抛错',
    thinking: '未设置（默认）',
    timeout: '240s',
    cache: '无（调用方分析缓存）',
  },
  hot_price_change: {
    facts: '抓取 evidenceText（公告/舆情片段）',
    fallback: '历史成功缓存→stale 快照；否则明确提示（非空白）',
    thinking: '未设置（默认）',
    timeout: '默认 180s（callLLMWithRetry）',
    cache: 'price-change.json + 漂移检查',
  },
  hot_topics: {
    facts: 'evidenceText（舆情/公告/股吧讨论）',
    fallback: '空话题→原始条目兜底；失败→缓存/明确提示',
    thinking: '未设置（默认）',
    timeout: '默认 180s（callLLMWithRetry）',
    cache: 'hot-topics 缓存',
  },
  market_overview: {
    facts: '大盘指数摘要 + 涨跌前 5 板块',
    fallback: '失败→API_ERROR 返回（调用方展示缓存/错误）',
    thinking: '未设置（默认）',
    timeout: '默认 180s',
    cache: '缓存文件（cachedAt/asOfTradingDate）',
  },
  market_industry: {
    facts: '仅行业名/代码（无本地事实块）',
    fallback: '失败→状态侧车 + 报错',
    thinking: '未设置（默认）',
    timeout: '默认 180s',
    cache: '主缓存 cachedAt',
  },
  change_attribution: {
    facts: 'evidence items（研报/公告/妙想片段，按相关度排序）',
    fallback: '失败→报错（调用方降级）',
    thinking: '未设置（默认）',
    timeout: '默认 180s',
    cache: '分析结果缓存',
  },
  earnings_read: {
    facts: '保险/季度事实块 + 规则模型结论',
    fallback: '失败→报错（不写缓存）',
    thinking: '显式关闭（noThinking:true，llm.js:37-41）',
    timeout: '180s',
    cache: 'EARNINGS_PROMPT_VERSION 门控',
  },
  valuation: {
    facts: 'localBlock + earningsBlock + 规则估值 ruleBlock',
    fallback: '失败或输出 <300 字/含 FunctionCall→放弃写缓存并报错',
    thinking: '未设置（默认）',
    timeout: '300s',
    cache: 'VALUATION_VER + TTL（120 天）',
  },
  event_heat: {
    facts: '仅快讯标题（无本地事实块）',
    fallback: '失败→null，不阻断',
    thinking: '未设置（默认）',
    timeout: '90s',
    cache: '无（日配额 30）',
  },
  event_verify: {
    facts: '仅快讯标题（无本地事实块）',
    fallback: '失败→null，不阻断',
    thinking: '未设置（默认）',
    timeout: '60s',
    cache: '无（日配额 20）',
  },
  cpi_food: {
    facts: '仅统计期间参数（无本地事实块）',
    fallback: '失败/notFound→null（由种子数据兜底）',
    thinking: '未设置（默认）',
    timeout: '90s',
    cache: '结果落库（月度因子）',
  },
  company_deep_web: {
    facts: '无本地注入（主路径为联网检索）',
    fallback: 'web 失败且本地可用→本地纯推理兜底',
    thinking: '未设置（默认）',
    timeout: '240s',
    cache: '无（调用方分析缓存）',
  },
  augment_web: {
    facts: '仅公司名/行业（无本地事实块）',
    fallback: '失败→错误（无快照）',
    thinking: '未设置（默认）',
    timeout: '默认 180s',
    cache: '结果缓存（date + TTL）',
  },
};

const ids = Object.keys(TASKS);
const audit = auditRegistry();
function catOf(id) {
  const d = DETAIL[id];
  if (!d) return 'unknown';
  if (/仅行业名|仅快讯标题|仅统计期间|仅公司名/.test(d.facts)) return 'partial';
  if (/无本地/.test(d.facts)) return 'none';
  return 'inject';
}
const injected = ids.filter((id) => catOf(id) === 'inject');
const partial = ids.filter((id) => catOf(id) === 'partial');
const noFacts = ids.filter((id) => catOf(id) === 'none');

let generated = 'unknown';
try { generated = execSync('git log -1 --format=%cI', { cwd: ROOT }).toString().trim(); } catch (e) { /* ignore */ }

const lines = [];
lines.push('# G3 · AI 链路现状表（第 10 条第 0 期盘点）');
lines.push('');
lines.push('- 生成方式：`node scripts/inventory_g3_ai_tasks.js`（只读，读取 `lib/ai/modelPolicy.js` 的 TASKS 登记表 + 本脚本内人工核对表）');
lines.push('- 生成时间基准：git 最后提交 `' + generated + '`');
lines.push('- 扫描范围：`lib/ai/modelPolicy.js` 登记的 **' + ids.length + '** 个 AI 任务；兜底/超时/缓存逐任务实读调用点代码核对（2026-12-03）');
lines.push('- 覆盖率口径（可复算）：**按 20 个 AI 任务计**——「注入本地事实」= 提示词里带代码采集的结构化事实块；「部分」= 只带标题/参数名；「无」= 纯联网检索。**不以 17/145 的模块比作分母**（模块级分母需第 1 期 RunRecord 上线后才能精确统计）。');
lines.push('');
lines.push('## 1 汇总');
lines.push('');
lines.push('| 指标 | 数值 |');
lines.push('|---|---|');
lines.push('| 登记任务总数 | ' + audit.total + ' |');
lines.push('| 本地推理任务（needsWeb:false） | ' + audit.localCount + ' |');
lines.push('| 必须联网任务（needsWeb:true） | ' + audit.webCount + ' |');
lines.push('| 注入本地事实（含混合） | ' + injected.length + ' / ' + ids.length + '（' + Math.round(injected.length / ids.length * 100) + '%） |');
lines.push('| 部分（仅标题/参数） | ' + partial.length + ' |');
lines.push('| 无本地事实（纯检索） | ' + noFacts.length + ' |');
lines.push('| 注册表自检 auditRegistry | ' + (audit.ok ? '通过' : '失败：' + audit.problems.join('；')) + ' |');
lines.push('');
lines.push('> 「额度耗尽=空白」已证伪：本轮读码确认多数任务在失败时返回快照/缓存/明确错误文案，真空白集中在 `deep_summary`（NO_KEY/EMPTY）与 `augment_*`（无快照）等少数路径，第 3-3 期按四态逐个修「真空白」即可。');
lines.push('');
lines.push('## 2 20 任务明细');
lines.push('');
lines.push('| # | 任务 id | 人话名 | 落点 | 注入事实 | 联网 | 兜底四态（实读） | 思考开关 | 超时 | 缓存版本 |');
lines.push('|---|---|---|---|---|---|---|---|---|---|');
ids.forEach((id, i) => {
  const t = TASKS[id];
  const d = DETAIL[id] || { facts: '未核对', fallback: '未核对', thinking: '未核对', timeout: '未核对', cache: '未核对' };
  lines.push('| ' + (i + 1) + ' | `' + id + '` | ' + t.title + ' | `' + t.site + '` | ' + d.facts + ' | ' + (t.needsWeb ? '是' : '否') + ' | ' + d.fallback + ' | ' + d.thinking + ' | ' + d.timeout + ' | ' + d.cache + ' |');
});
lines.push('');
lines.push('## 3 兜底四态归类（按实读，不按旧表）');
lines.push('');
lines.push('| 四态 | 任务 | 说明 |');
lines.push('|---|---|---|');
lines.push('| 缓存保护 | deep_summary / research_summary / announcement_summary / augment_local / augment_web / hot_price_change / hot_topics / market_overview / market_industry / valuation | 命中缓存或半静态缓存时直接返回 |');
lines.push('| 纯推理降级 / 快照降级 | stock_review / daily_review / hot_price_change / hot_topics / company_deep_web | 失败后给带标注的降级内容或快照，不出空白 |');
lines.push('| 结构化失败 | deep_summary（NO_KEY/EMPTY）/ augment_local / augment_web / research_summary / announcement_summary / change_attribution / earnings_read / valuation / event_triage / event_heat / event_verify / cpi_food | 返回错误码或 null，由调用方展示错误/保持旧值 |');
lines.push('| 真空白（待修） | deep_summary（无缓存且无 Key/空输出）/ augment_local（无快照）/ augment_web | 第 3-3 期统一 `fallback()` 出口再逐个消 |');
lines.push('');
lines.push('## 4 复现命令');
lines.push('');
lines.push('```bash');
lines.push('node scripts/inventory_g3_ai_tasks.js');
lines.push('```');
lines.push('');

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, lines.join('\n'), 'utf8');
console.log('[0-3 G3] 已生成 ' + path.relative(ROOT, OUT).replace(/\\/g, '/') + '：任务 ' + ids.length + ' · 注入事实 ' + injected.length + ' · 部分 ' + partial.length + ' · 无 ' + noFacts.length);
