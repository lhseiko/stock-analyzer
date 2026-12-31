# 工作台 AI 模型使用规范

> 版本：20261127a｜任务卡 #054｜适用范围：`D:\stock analyzer\stock-analyzer` 全站所有 AI 调用
> 代码入口：`lib/ai/modelPolicy.js`（任务登记表 + 策略解析 + 质量自检 + 注册表审计）
> 自检脚本：`node scripts/test_model_policy.js`

## 〇、当前服务商与硬纪律（2026-12-23 第129条更新）

- **现行服务商：阿里百炼（通义千问，`provider='qwen'`、`searchMode='mcp'`）**。第129条用户原话：「保持百炼，检查还有没有其他地方绑定了火山，都改成阿里百炼。」「glm-5.4属于百炼」；模型由用户在 AI 设置里自主选择：当前联网模型 `qwen4-35b-a3b`、本地模型 `qwen4-35b-a3b`、备用模型 `glm-5.4`（均属阿里百炼）。推理保持模型默认（不注入 `thinking:{type:'disabled'}`）。
- **旧硬纪律已被第129条覆盖**：2026-11-27「未获明确指令不得调用阿里百炼任何模型」现仅保存在第十二节历史记录中，不再作为现行口径；活跃绑定统一走阿里百炼（provider=qwen）。估值链路仍跟随全局 `cfg.provider`，不越权切换服务商（`lib/ai/valuation.js`）。
- **无配置时默认百炼**：`EMPTY_CONFIG` / 配置缺省或非法的 provider 一律兜底 `qwen`（第129条，取代 20261127c 的 `volc` 兜底）；`searchMode` 空配置默认仍为 `builtin`，已有配置里的 provider 优先。
- **休眠火山通道保留**：`PROVIDERS.volc`、`profiles.volc`、`volcApiKey`/`volcModel`、`searchMode='volc'` 与相关前端折叠框仅作可选休眠通道保留，不得作为默认、兜底或活跃硬闸被自动激活；切换服务商仍通过「AI 设置」并保留各桶原值。
- **切换即锁定（20261127b）**：保存设置后，`callLLM` 入口强制校验两件事——服务商必须是当前生效服务商（`PROVIDER_MISMATCH`）、模型名必须是当前服务商的已知模型（`MODEL_MISMATCH`）。旧服务商的 Key/模型名只留在配置里供切回回填，**任何调用路径都用不了**；未知服务商不再静默回退端点。休眠火山搜索模型（`volcModel`）仍保留原有兼容逻辑。
- **休眠火山通道模型 ID 规则（历史说明）**：火山方舟常规模型 ID 必须带版本后缀，如 `doubao-seed-2-1-pro-260915`、`deepseek-v4-1-flash-economy-261017`、`kimi-k3-1-pro-261024`、`glm-5-3-flash-260828`；无后缀展示名 `doubao-seed-2-1-pro` 报 `NotFound`。当前主用百炼模型以 `data/ai_config.json` 与百炼控制台为准。
- **成本口径（历史火山实测）**：此前火山模型实测一句「什么是市盈率」completion 1337 token 中 reasoning 1287（≈92%），估值类长任务单次 1–1.5 万 token 输入 + 长输出；该记录仅用于成本提醒，不改变当前百炼主用口径。

## 一、为什么要有这份规范

全站有 19 个 AI 调用点（第 144 条已下线 `deep_summary` 本地生成链），原先由各处手写 `pickModelFor(cfg,'web'/'local')` 决定用哪个模型。写错不会报错，只会在账单上体现。实测发现「个股复盘」「大盘复盘」两处任务早已明确 `webSearch:false`（纯本地数据推理），却仍取 `modelWeb`（联网模型），等于用最贵的模型做本地归纳。

规范要解决的不是"哪个模型更好"，而是：**哪个任务该用哪类模型，必须可判定、可审计、可复原。**

## 二、判据：什么时候必须联网

只有两条，命中任一条才允许 `needsWeb: true`：

- **判据 A｜本地无源**：这项数据工作台采集不到，只能靠检索。例如：最新公告、新闻、研报、股吧讨论、官方统计（统计局 CPI）、可比公司估值、指数点位。
- **判据 B｜需外部共识**：判断"市场是否已定价/是否已被预期/是否已被官方证实"，本地数据无法回答。

**两条都不命中 → `needsWeb: false`，用 `modelLocal`，禁止开搜索。**

判断"本地有没有源"，看一件事就够：**Context 是不是由工作台代码采集并序列化传入的 JSON，且提示词声明"JSON 是唯一事实来源"。** 如果是，就是本地推理。

## 三、local-first 原则（新增功能的默认姿势）

1. 新增任何 AI 功能，`needsWeb` **默认 `false`**，模型默认取 `modelLocal`。
2. 要改成 `true`，必须在注册表填 `webJustification`：写明命中的是判据 A 还是 B，以及具体证据。
3. **填不出判据即为缺陷，不允许合入。** `scripts/test_model_policy.js` 会断言这一点。
4. 未登记的任务 id 由 `resolveTask()` 按 local-first 兜底（走本地 + 打告警），不会静默烧联网额度。

## 四、"质量明显不行"的判定线

不允许凭感觉。必须先在 `modelLocal` 上跑够样本：**≥3 个真实标的，或 ≥3 个交易日**，且覆盖难度差异（大盘股/中小盘、有财报/无财报各至少一例）。

样本满足后，以下任一条命中，才可升级为联网模型：

| 编号 | 类型 | 判定 |
|---|---|---|
| Q1 | 结构失败 | JSON 解析失败率 ≥ 30%；或必备段落/必备键缺失；或输出长度 < 要求值的 50% |
| Q2 | 事实失败 | 数字与传入 Context 不一致（幻觉）；编造 Context 里没有的字段；出现 `[object Object]`；出现 `undefined`；字段名/数据源名泄漏 |
| Q3 | 覆盖失败 | 同一类内容在 3 个样本里都缺失；或连续复读同一句（`qaCheck` 的 REPEAT 项） |

`qaCheck(text, gate)` 已实现 Q1 的长度线与 Q2 的对象泄漏/undefined、Q3 的复读检测，可直接用于对比打分。

## 五、先查数据，再怪模型（防幻觉的关键一条）

本地模型质量差，必须先区分是**模型能力问题**还是**Context 没给全**：

1. 先查 Context 完整性：数据抓取是否失败、字段是否为空、是否走了降级分支。
2. **缺数据就先补采集，不许用联网模型绕过缺口。**
3. 只有 Context 完整、数据齐全，本地模型仍达不到第四节的三条线，才算"质量明显不行"。

理由：换联网模型会把"本地没抓到的数据"变成"模型搜来的数据"，看起来变好了，实际引入了不可验证的外部数字。这是本项目最不能接受的一类风险。

## 六、升级是任务级、有留痕、可复原

1. 升级只针对**那一个任务**，禁止把 `modelWeb` 改成全局默认。
2. 每次升级必须在下方「联网豁免清单」追加一行：任务 id / 升级日期 / 命中哪条质量线 / 证据（样本数与现象）/ 复检日期。
3. **复检**：每季度交换一次，以及每次更换模型时，把豁免任务重跑一次本地模型；质量达标就撤回豁免。避免一次将就永久焊死。

## 七、硬约束（代码层面）

| # | 约束 |
|---|---|
| 1 | 任何 `callLLM` 调用禁止直接传 `cfg.modelWeb`，必须经 `modelPolicy.resolveTask(taskId, cfg)` 取模型 |
| 2 | `needsWeb:false` 的任务必须登记失败回退策略（默认 `web-retry-once`：用 `modelWeb` 重试一次，**仍不联网**） |
| 3 | 回退是"换模型保证有内容"，不是"升级去检索"；回退请求的 `webSearch` 必须保持 `false` |
| 4 | 本地任务的上下文超出 `ctxBudget` 时，只允许升级模型、不允许开搜索 |
| 5 | 新增 AI 功能必须先登记任务再接线；未登记即视为缺陷 |

## 八、19 个调用点登记表

### 本地推理（7 处，`needsWeb:false`）

| 任务 id | 名称 | 代码位置 | ctxBudget | 质量线 |
|---|---|---|---|---|
| `stock_review` | 个股每日复盘 | `lib/stockReview.js:1117` | 24000 | 900 字 |
| `daily_review` | 大盘每日复盘 | `lib/reviewLlm.js:117` | 24000 | 1400 字 |
| `research_summary` | 研报总结（本地分支） | `lib/ai/research.js:84` | 8000 | 200 字 |
| `announcement_summary` | 公告总结（本地分支） | `lib/ai/research.js:180` | 8000 | 200 字 |
| `augment_local` | 资料补全（本地 F10） | `lib/ai/augmentStock.js:228` | 8000 | 200 字 |
| `event_triage` | 事件定性分档 T2 | `lib/eventEngine.js:481` | 12000 | 40 字 |
| `company_deep_local` | 公司深度（本地兜底） | `lib/ai/companyDeep.js:256` | 20000 | 400 字 |

### 必须联网（12 处，`needsWeb:true`）

| 任务 id | 名称 | 代码位置 | 判据 |
|---|---|---|---|
| `hot_price_change` | 个股异动归因 | `lib/hotTopics.js:450` | A |
| `hot_topics` | 个股热议话题 | `lib/hotTopics.js:621` | A |
| `market_overview` | 大盘三段解读 | `lib/ai/market.js:79` | A |
| `market_industry` | 行业板块指数 | `lib/ai/market.js:201` | A |
| `change_attribution` | 财务变化归因 | `lib/changeAnalysis.js:173` | A |
| `earnings_read` | 财报解读 | `lib/ai/earnings.js:601` | A |
| `valuation` | 估值分析 | `lib/ai/valuation.js:410` | B |
| `event_heat` | 事件论坛热度 | `lib/eventEngine.js:547` | A |
| `event_verify` | 事件核查 | `lib/eventEngine.js:565` | B |
| `cpi_food` | CPI 食品烟酒子项 | `lib/dedicatedFactor.js:227` | A |
| `company_deep_web` | 公司深度（主路径） | `lib/ai/companyDeep.js:244` | A |
| `augment_web` | 资料补全（联网降级） | `lib/ai/augmentStock.js:228` | A |

## 九、联网豁免清单（每个 needsWeb:true 必须在此留痕）

> 行数必须与 `webExemptions()` 返回条数一致（当前 12 条），`test_model_policy.js` 会校验。

| 任务 id | 登记日期 | 判据 | 证据 | 复检日期 |
|---|---|---|---|---|
| `hot_price_change` | 20261126 | A | 需当日公告/新闻/板块异动原因 | 2027-03 |
| `hot_topics` | 20261126 | A | 需股吧/雪球/微博真实讨论帖 | 2027-03 |
| `market_overview` | 20261126 | A | 需宏观政策事件解释涨跌 | 2027-03 |
| `market_industry` | 20261126 | A | 需指数代码/点位/年初至今 | 2027-03 |
| `change_attribution` | 20261126 | A | 需年报/公告/研报解释同比 | 2027-03 |
| `earnings_read` | 20261126 | A | 本地财务库跨公司串号污染 | 2027-03 |
| `valuation` | 20261126 | B | 需可比公司估值/实时行情/利率 | 2027-03 |
| `event_heat` | 20261126 | A | 提示词要求四论坛搜索 | 2027-03 |
| `event_verify` | 20261126 | B | 需判断 pricedIn/官方证实 | 2027-03 |
| `cpi_food` | 20261126 | A | 需统计局官方月度数据 | 2027-03 |
| `company_deep_web` | 20261126 | A | 客户/供应商/对手/专利外部资料 | 2027-03 |
| `augment_web` | 20261126 | A | 仅本地 F10 不可用时走此分支 | 2027-03 |

## 十、接线范围（当前：2 处接线，19 处登记）

**2026-11-26b 用户裁决**：`decision-model` 路线作废（TypeSafe System One 协议、不生成文本，详见第十一节），两处复盘改为按 local-first 取 `modelLocal`：`lib/stockReview.js`、`lib/reviewLlm.js` 均用 `pickModelFor(cfg, 'local')` 且 `webSearch:false`；`WIRED_TASKS=['stock_review','daily_review']`，其余 5 个本地任务的本地分支本就用 local，`'web'` 只在「本地数据不可用」降级分支出现，无需改动。2026-11-27 全局服务商切火山后，接线口径不变：模型名跟随当前 `cfg.provider`，新生成内容只走当前服务商，旧历史记录不修改。（2026-12-23 第129条更新：现行服务商已统一为阿里百炼 `qwen`，旧「全局切火山」口径已被覆盖；接线跟随 `cfg.provider` 的原则不变。）

历史列出的两项不一致，当前口径如下：

1. `lib/ai/market.js:76/201`、`lib/changeAnalysis.js:170`、`lib/hotTopics.js:297` 直接传 `cfg.modelWeb` —— 这些都属于注册表判据 A/B 的 `needsWeb:true` 联网任务，与登记表一致；注册表用于审计与接线守卫，不要求所有调用点改写。
2. `lib/ai/llm.js` 的 `guardCtxBudget` 默认 6000 字符仍是未接线任务的历史值；已接线的两处复盘不调用 `guardCtxBudget`，其超时与预算由调用点显式传入，注册表 `ctxBudget` 用于 `auditRegistry()` 与静态守卫。

## 十一、特别说明：decision-model 不能填在「本地模型」位

`decision-model` 是百炼的**决策模型**，与 qwen4-max 这类通用对话模型**协议不同**，2026-11-26 实测核实：

| 项 | decision-model | qwen4-max |
|---|---|---|
| 协议 | TypeSafe System One | Chat Completions |
| 端点 | `POST /compatible-mode/v1/systemone`（须挂业务空间网关 `https://{WorkspaceId}.{region}.maas.aliyuncs.com`） | `/compatible-mode/v1/chat/completions` |
| 请求体 | `state` + `questions`（`choice`/`noul`/`score`） | `messages` |
| 返回 | 选项/概率/置信度，**不生成文本** | 自然语言文本 |
| 上下文 | 正式版 268,288 token；预览版 65,536 token | — |

两条硬结论：

1. **它不能替代任何「写文字」的任务**（复盘、异动归因、财报解读、研报总结、深度分析），因为它根本不产出文本。原「复盘切 decision-model 省额度」方案**已作废**。
2. **不能把 `decision-model` 填进「本地模型」位**。当前工作台的所有调用都走 chat/completions 通道，填进去只会每张卡先吃一次 `400 url error` 再回退，纯噪音。

它的正确用法（若将来接入）是 typed 判断：事件是否构成外生事件（`noul`）、事件类型/利好利空/评级（`choice`）、影响强度与五维评分（`score`）、失效条件是否触发（`noul`）。接入前提：拿到 WorkspaceId + 业务空间已开通该模型 + 新建一条 System One 调用通道（P1 级）。

## 十二、变更记录

- **20261126a**：建立注册表（20 条）、判据、local-first、质量线、豁免清单。
- **20261126a 更正①**：初版把 `decision-model` 记为「模型不存在」，实际是协议/端点不匹配且不生成文本；已补第十一节，作废「复盘切 decision-model」方案。
- **20261126a 撤回**：用户裁决「保留规范、放弃使用 decision-model 的修改」。复盘两处接线已回滚到原写法，`WIRED_TASKS` 置空，文档与测试同步改为「登记态」。
- **20261126b**：服务商分桶（`profiles`）落地并新增火山方舟；复盘两处按 local-first 重新接线 `modelLocal`；估值取消「阿里优先」固定桶；火山搜索超时 120s、`mergeIntoUser` 与输出护栏落地。
- **20261126c**：估值链路超时放宽至 300s（豆包长输出实测）。
- **20261126d**：估值缓存窗口 120 天；新增 `frozen` 冻结复用与财报期锚点门控；用户明确「旧阿里结论只读沿用、不重新生成」。
- **20261126e~h**：切换即锁定（`PROVIDER_MISMATCH` / `MODEL_MISMATCH`）、空配置默认火山（历史口径，已被第129条覆盖）、吞错清单重扫、版本 `20261126h` 收口。
- **20261127（用户硬纪律）**：未获明确指令不得调用阿里百炼任何模型（历史口径，已由 20261223 第129条覆盖：活跃绑定统一走阿里百炼）；估值改跟随全局 `cfg.provider`，失败如实报错，不再静默跨服务商回落。
- **20261127c**：空配置 / 非法 provider 一律兜底 `volc`（历史口径，已由第129条覆盖：现兜底 `qwen`），避免配置损坏时默认指向阿里端点。
- **20261127d（本轮）**：清理界面与注释中的旧服务商/旧模型文案；明确旧历史记录与缓存不修改、切换后新生成内容只走当前服务商；搜索模型允许由用户自主选择、不再强制等于联网模型。
- **20261223（第129条）**：用户原话「保持百炼，检查还有没有其他地方绑定了火山，都改成阿里百炼」「glm-5.4属于百炼」；活跃绑定统一为阿里百炼（provider=qwen）；空配置/非法 provider 兜底改 `qwen`；r95、技术面总结、行业景气度硬闸改 qwen；前端默认与文案改为主用阿里百炼；休眠火山通道（`PROVIDERS.volc`、`searchMode='volc'`、`volcApiKey`/`volcModel`、火山 Key 折叠框）保留作可选通道。
- **20261227（第144条）**：清理节点 B 下线 M023/M083/M036 本地生成链，移除 `deep_summary` 任务登记（20→19，本地 8→7），三张整页总结卡只保留只读缓存。
