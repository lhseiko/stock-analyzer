> ⚠ 历史文档（最后更新 2026-12-07）：仅存证，不作当前依据；当前入口：dialogue/INDEX.md → 对应 STATUS.md / 09-接力包.md。
# progress.md — 第 28 条「每日复盘体检」施工进度

> 施工方：WorkBuddy（第 4 次拍板指定）；方案依据：07-最终方案.md v5（会签齐）
> 施工时间：2026-12-07；顺序：S0-a → S0-b → S0-c → S1 → S2 → S3 → S4 → S5（S0 为阻断项，已按序执行）

## S0-c 资金口径取值域调查结论（07 v5 §S0-c：只留痕、不合并、不据此改代码）

**实际取值域（已取证）**：`moneyFlow.source` ∈ `{ 'sina-ledger', 'unavailable' }`
- 证据：`lib/capitalFlow.js:1091` — `let flowSource = flowData.length ? 'sina-ledger' : 'unavailable'`
- `'sina-ledger'` = 新浪四档台账（第 22 条 20261205d 停用 K 线量价估算兜底后的唯一真值通道）；`'unavailable'` = 资金流不可达（降级）。
- 附带事实：`truthNetInflow` 恒为 `null`（东财 fflow 主力真值源被路径级封锁，`lib/capitalFlow.js:1094-1096`），主力口径仍缺。

**关键发现（登记处脱节）**：`lib/dataContract.js:25-30` 对 `moneyFlowSource` 的登记已过期——desc 写 `'api' | 'estimated'`，authority 指向 `lib/capitalFlow.js:1006`，而现行代码在 `:1091`。登记处留的是错误旧值。这正是 07 v5「取值域无可靠白名单」判断的实证：白名单不但没有，登记处还有一套与代码脱节的旧枚举。**按方案本条不改 dataContract（不顺手重构），仅留痕。**

**语义映射（供验收/次日对照参考，非白名单）**：`unavailable` ≈ 资金流降级（应触发「数据口径说明」而未登记的风险窗口）；`sina-ledger` = 有台账数据，但「有台账 ≠ 主力真值」。

**明确不在本条解决的后果**（07 v5 §S0-c 原文）：资金降级不触发前端「数据口径」横幅，只留 `diag.moneyFlowSource` 证据；次日新样本可做「正文提资金降级 vs source 实际取值」对照。

## 施工节点记录

| 步骤 | 内容 | 状态 |
|---|---|---|
| 第 0 步 | AC-9 基线：`data/stock-reviews` 全量 202 份 md5 落盘 `tmp/r28-md5-before.txt` | ✅ |
| S0-a | `lib/stockReview.js` buildContext 内接线 `mergeCapitalVolumeGaps(gaps, capital)`（元素引用入列、去重、禁止拷贝） | ✅ |
| S0-b | rec.diag 四键（metaGaps/volGaps 直接引用；sameSource 在 writeJsonAtomic 前一行由 computeDiagSameSource 落定；moneyFlowSource 只记原值） | ✅ |
| S0-c | 取值域调查（见上节），不改代码，结论落本文件 | ✅ |
| S1 | 纯函数 `stripUnregisteredDegradeNotes` + 关键词表 10 词写死；挂载点 sanitizeReviewMarkdown 之后（原 ：1699 位），入参 `context.meta.dataGaps` | ✅ |
| S2 | `prompts/stock-review-system.md` 铁律 9 收口：删「或 volume.dataGaps」、加空清单禁令；铁律 1「唯一事实来源」/铁律 5「数值权威」原样保留（已断言锁定） | ✅ |
| S3 | `tmp/r28-audit2.js` 只读审计（原提案版脚本备份为 `tmp/r28-audit2-proposal-备份.js`）；摘要留档 `tmp/r28-audit2-output.txt` | ✅ |
| S4 | 测试补强：test_stock_review_data_gaps.js 25/25、test_stock_review.js 162/162；三个跨测试（inv/market_linkage/mainnet_display）SCHEMA_VERSION 断言随升版协同 | ✅ |
| S5 | SCHEMA_VERSION → `stock-review-20261207a`；`REVIEW_SCHEMA_ALLOWED` 写死两版；缓存判据两处同改（复用侧 + batchIdempotency）；`SA_STOCK_REVIEW_SCHEMA_PIN` 只读开关（动态读 env）；APP_VERSION 未动 | ✅ |

## S3 审计结果（返工后口径：判定核心走生产函数 stripUnregisteredDegradeNotes）

- **返工后实扫 210 份**（基线 202 份 + 验收方 2026-12-07 15:31–15:36 探针/灰度生成的 8 份当日卡片）：**A 未登记 = 11**、B 0、C 0、合规 8、无降级 191、残留异常（二次 strip 不幂等）= 0。明细见 `tmp/r28-audit2-output.txt`。
- 返工前口径（审计自写正则、漏列表形态）A=6 的数字**作废**——16-返工 缺陷 2；现判定核心与生产 S1 完全同源。
- 19 条降级陈述行分层（验收方 tmp/r28-verify-leak2.js 口径）：返工前 S1 只处理 8、真漏 11；返工后 **13 条标签行全部处理（11 条未登记子句删净 + 2 条已登记正确保留）、标签行残留 = 0**；剩余 6 条降级表述嵌在「- **量价表现**：…」正文行内，属 16-返工 §四 方案裁决项（A/B 未定），不在 S1 两类行口径内。
- AC-9 补充说明：基线 202 份历史文件逐份 md5 比对**零差异**（返工全程复核）；新增 8 份 12-07 卡片为验收方生成（schema=stock-review-20261206a），非施工方写入——该 schema 也印证 3005 服务进程尚未重启、仍在跑施工前代码。
- 口径注记：方案「历史 17 份」为提案期旧口径（正文含前缀行即计）；返工后审计以生产函数判定为准。历史文件一律未改。

## 自验与演练结果

- 反向演练 1（注释 S0-a 合并段）：两处接线断言红（24/1、161/1）→ 恢复后回绿。暴露并修复断言缺陷：静态接线断言由 `includes` 改为行级正则（注释行不再误匹配）。
- 反向演练 2（volGaps 改 `[...arr]` 拷贝）：sameSource 实测 = false，AC-10 两条断言红（23/2）→ 恢复后回绿。
- `node scripts/run_all_tests.js --quick`：施工轮三轮 198/202 → 200/202 → **202/202 全绿**；**返工轮复跑 202/202 全绿**（零失败）。施工轮前两轮零星失败项（hot_topics_consistency / manual_zone_reversal / manual_zones / ths_daily_cache）单跑全绿、失败项逐轮随机变化，确认为既有并发竞态，与第 28 条改动无交集（第 28 条仅触 stockReview/prompt/复盘测试）。
- `node scripts/test_stock_review_data_gaps.js`：施工轮 25/25 → **返工后 33/33**（新增 8 条真实语料回归断言：4 份真实文件直接读 Markdown 列表项形态，禁止补裸前缀）。
- AC-7：`lib/` 生产代码全文无 `capital.volumeEngine.dataGaps`（scripts/test_stock_review.js 中的唯一出现是 AC-7 断言自身引用）。
- AC-9：基线 202 份历史文件 md5 前后全量比对一致（tmp/r28-md5-before.txt，返工后逐份复核零差异）。

## 已知边界（如实记录，不装作已堵）

- S1 防不住「本应提示却一字不写」；由 diag.moneyFlowSource 事后对照。
- 资金降级不触发前端横幅（07 v5 明确不在本条解决）。
- dataContract 对 moneyFlowSource 的过期登记未修（本条禁顺手重构），留待后续条目。
