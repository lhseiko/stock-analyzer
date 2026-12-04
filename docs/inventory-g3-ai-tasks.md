# G3 · AI 链路现状表（第 10 条第 0 期盘点）

- 生成方式：`node scripts/inventory_g3_ai_tasks.js`（只读，读取 `lib/ai/modelPolicy.js` 的 TASKS 登记表 + 本脚本内人工核对表）
- 生成时间基准：git 最后提交 `2026-12-03T16:39:49+08:00`
- 扫描范围：`lib/ai/modelPolicy.js` 登记的 **20** 个 AI 任务；兜底/超时/缓存逐任务实读调用点代码核对（2026-12-03）
- 覆盖率口径（可复算）：**按 20 个 AI 任务计**——「注入本地事实」= 提示词里带代码采集的结构化事实块；「部分」= 只带标题/参数名；「无」= 纯联网检索。**不以 17/145 的模块比作分母**（模块级分母需第 1 期 RunRecord 上线后才能精确统计）。

## 1 汇总

| 指标 | 数值 |
|---|---|
| 登记任务总数 | 20 |
| 本地推理任务（needsWeb:false） | 8 |
| 必须联网任务（needsWeb:true） | 12 |
| 注入本地事实（含混合） | 14 / 20（70%） |
| 部分（仅标题/参数） | 5 |
| 无本地事实（纯检索） | 1 |
| 注册表自检 auditRegistry | 通过 |

> 「额度耗尽=空白」已证伪：本轮读码确认多数任务在失败时返回快照/缓存/明确错误文案，真空白集中在 `deep_summary`（NO_KEY/EMPTY）与 `augment_*`（无快照）等少数路径，第 3-3 期按四态逐个修「真空白」即可。

## 2 20 任务明细

| # | 任务 id | 人话名 | 落点 | 注入事实 | 联网 | 兜底四态（实读） | 思考开关 | 超时 | 缓存版本 |
|---|---|---|---|---|---|---|---|---|---|
| 1 | `stock_review` | 个股每日复盘 | `lib/stockReview.js:1117` | context 全量 JSON（行情/量能/资金/融资融券/技术面），JSON 即唯一事实源 | 否 | 本地失败→llm 兜底链（modelWeb→modelBackup）；最终 degraded→快照 markdown（非空白） | 未设置（默认） | TIMEOUT_MS=300s + overallBudgetMs=360s（stockReview.js:34,37） | 无缓存版本门控；promptSha1 只进元信息 |
| 2 | `daily_review` | 大盘每日复盘 | `lib/reviewLlm.js:117` | context JSON（大盘指数/板块/情绪/涨停等） | 否 | 失败→degraded 快照 markdown（非空白） | 未设置（默认） | TIMEOUT_MS=300s（reviewLlm.js:27） | 无缓存版本门控；promptSha1 进元信息 |
| 3 | `deep_summary` | 个股全卡片总结 | `lib/ai/deepSummary.js:107` | 个股全卡片 digest（前端/后端汇总后的卡片数据） | 否 | 缓存命中→缓存保护；NO_KEY/EMPTY→结构化失败（无快照，可能空白） | 未设置（默认） | 默认 180s | DEEP_SUMMARY_VERSION + digestHash + TTL |
| 4 | `research_summary` | 研报总结（本地分支） | `lib/ai/research.js:84` | 本地研报列表文本（local 分支） | 否 | 本地不可用→web-fallback（modelWeb）；失败→API_ERROR；半静态缓存可命中 | 未设置（默认） | 默认 180s | SEMI_STATIC_TTL_MS（无版本门控） |
| 5 | `announcement_summary` | 公告总结（本地分支） | `lib/ai/research.js:180` | 本地公告列表文本（local 分支） | 否 | 本地不可用→web-fallback；失败→API_ERROR；半静态缓存可命中 | 未设置（默认） | 默认 180s | SEMI_STATIC_TTL_MS（无版本门控） |
| 6 | `augment_local` | 公司资料补全（本地 F10 分支） | `lib/ai/augmentStock.js:228` | F10 本地事实文本 | 否 | 本地事实不可用→web-fallback；模型失败→错误（无快照） | 未设置（默认） | 默认 180s | 结果缓存（date + TTL） |
| 7 | `event_triage` | 事件定性分档 T2 | `lib/eventEngine.js:481` | 候选快讯数组（id/title/summary 截断 200 字） | 否 | 失败→返回空判定，不阻断事件流水 | 未设置（默认） | cfg.models.triageTimeoutMs || 180s | 无 |
| 8 | `company_deep_local` | 公司深度分析（本地兜底） | `lib/ai/companyDeep.js:256` | 本地事实文本（公司画像/财务） | 否 | web 失败且本地可用→本地纯推理；再失败→抛错 | 未设置（默认） | 240s | 无（调用方分析缓存） |
| 9 | `hot_price_change` | 个股异动归因 | `lib/hotTopics.js:450` | 抓取 evidenceText（公告/舆情片段） | 是 | 历史成功缓存→stale 快照；否则明确提示（非空白） | 未设置（默认） | 默认 180s（callLLMWithRetry） | price-change.json + 漂移检查 |
| 10 | `hot_topics` | 个股热议话题 | `lib/hotTopics.js:621` | evidenceText（舆情/公告/股吧讨论） | 是 | 空话题→原始条目兜底；失败→缓存/明确提示 | 未设置（默认） | 默认 180s（callLLMWithRetry） | hot-topics 缓存 |
| 11 | `market_overview` | 大盘三段解读 | `lib/ai/market.js:79` | 大盘指数摘要 + 涨跌前 5 板块 | 是 | 失败→API_ERROR 返回（调用方展示缓存/错误） | 未设置（默认） | 默认 180s | 缓存文件（cachedAt/asOfTradingDate） |
| 12 | `market_industry` | 行业板块指数 | `lib/ai/market.js:201` | 仅行业名/代码（无本地事实块） | 是 | 失败→状态侧车 + 报错 | 未设置（默认） | 默认 180s | 主缓存 cachedAt |
| 13 | `change_attribution` | 财务变化归因 | `lib/changeAnalysis.js:173` | evidence items（研报/公告/妙想片段，按相关度排序） | 是 | 失败→报错（调用方降级） | 未设置（默认） | 默认 180s | 分析结果缓存 |
| 14 | `earnings_read` | 财报解读 | `lib/ai/earnings.js:601` | 保险/季度事实块 + 规则模型结论 | 是 | 失败→报错（不写缓存） | 显式关闭（noThinking:true，llm.js:37-41） | 180s | EARNINGS_PROMPT_VERSION 门控 |
| 15 | `valuation` | 估值分析 | `lib/ai/valuation.js:410` | localBlock + earningsBlock + 规则估值 ruleBlock | 是 | 失败或输出 <300 字/含 FunctionCall→放弃写缓存并报错 | 未设置（默认） | 300s | VALUATION_VER + TTL（120 天） |
| 16 | `event_heat` | 事件论坛热度 | `lib/eventEngine.js:547` | 仅快讯标题（无本地事实块） | 是 | 失败→null，不阻断 | 未设置（默认） | 90s | 无（日配额 30） |
| 17 | `event_verify` | 事件核查（已定价/已证实） | `lib/eventEngine.js:565` | 仅快讯标题（无本地事实块） | 是 | 失败→null，不阻断 | 未设置（默认） | 60s | 无（日配额 20） |
| 18 | `cpi_food` | CPI 食品烟酒子项抓取 | `lib/dedicatedFactor.js:227` | 仅统计期间参数（无本地事实块） | 是 | 失败/notFound→null（由种子数据兜底） | 未设置（默认） | 90s | 结果落库（月度因子） |
| 19 | `company_deep_web` | 公司深度分析（主路径） | `lib/ai/companyDeep.js:244` | 无本地注入（主路径为联网检索） | 是 | web 失败且本地可用→本地纯推理兜底 | 未设置（默认） | 240s | 无（调用方分析缓存） |
| 20 | `augment_web` | 公司资料补全（联网降级分支） | `lib/ai/augmentStock.js:228` | 仅公司名/行业（无本地事实块） | 是 | 失败→错误（无快照） | 未设置（默认） | 默认 180s | 结果缓存（date + TTL） |

## 3 兜底四态归类（按实读，不按旧表）

| 四态 | 任务 | 说明 |
|---|---|---|
| 缓存保护 | deep_summary / research_summary / announcement_summary / augment_local / augment_web / hot_price_change / hot_topics / market_overview / market_industry / valuation | 命中缓存或半静态缓存时直接返回 |
| 纯推理降级 / 快照降级 | stock_review / daily_review / hot_price_change / hot_topics / company_deep_web | 失败后给带标注的降级内容或快照，不出空白 |
| 结构化失败 | deep_summary（NO_KEY/EMPTY）/ augment_local / augment_web / research_summary / announcement_summary / change_attribution / earnings_read / valuation / event_triage / event_heat / event_verify / cpi_food | 返回错误码或 null，由调用方展示错误/保持旧值 |
| 真空白（待修） | deep_summary（无缓存且无 Key/空输出）/ augment_local（无快照）/ augment_web | 第 3-3 期统一 `fallback()` 出口再逐个消 |

## 4 复现命令

```bash
node scripts/inventory_g3_ai_tasks.js
```
