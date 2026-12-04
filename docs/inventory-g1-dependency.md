# G1 · 依赖图与模块分层（第 10 条第 0 期盘点）

- 生成方式：`node scripts/inventory_g1_dependency.js`（只读扫描，无副作用）
- 生成时间基准：git 最后提交 `2026-12-03T16:39:49+08:00`（不用系统时钟，保证重跑一致）
- 扫描范围：`lib/**/*.js` + `routes/*.js` + `server.js` + `public/js/*.js`，共 **217** 个文件
- 口径：仅统计相对路径 `require()`；裸包名（npm 依赖）不计边；动态 `require(变量)` 单列「人工核对」，不强行解析

## 1 分层规模

| 层 | 文件数 | 生产内部出边 | 说明 |
|---|---|---|---|
| lib（根目录） | 141 | 315 |  |
| lib/ai | 13 | 63 |  |
| lib/deep | 9 | 50 |  |
| routes | 5 | 30 |  |
| public/js | 27 | 0 |  |
| server.js | 1 | 93 | 进程入口 |

## 2 环清单（可复现判据：本脚本重跑输出一致）

| # | 环路径 |
|---|---|
| 1 | `lib/ai/augmentStock.js -> lib/ai/earnings.js -> lib/deepAnalysis.js -> lib/deep/pipeline.js -> lib/changeAnalysis.js -> lib/aiAugment.js` |
| 2 | `lib/ai/companyDeep.js -> lib/factStore.js -> lib/deepAnalysis.js -> lib/deep/pipeline.js -> lib/changeAnalysis.js -> lib/aiAugment.js` |
| 3 | `lib/ai/earnings.js -> lib/deepAnalysis.js -> lib/deep/pipeline.js -> lib/changeAnalysis.js -> lib/aiAugment.js` |
| 4 | `lib/ai/earnings.js -> lib/deepAnalysis.js -> lib/deep/pipeline.js -> lib/changeAnalysis.js -> lib/aiAugment.js -> lib/ai/valuation.js` |
| 5 | `lib/analysis.js -> lib/capitalFlow.js -> lib/priceActionHub.js -> lib/priceAction.js` |
| 6 | `lib/analysis.js -> lib/capitalFlow.js -> lib/priceActionHub.js -> lib/priceAction.js -> lib/zoneMethods.js` |
| 7 | `lib/analysis.js -> lib/capitalFlow.js -> lib/volumeEngine.js` |
| 8 | `lib/capitalFlow.js -> lib/priceActionHub.js -> lib/priceAction.js` |
| 9 | `lib/reviewService.js -> lib/stockReview.js` |

## 3 上帝模块（被引用 > 10 次）

| 模块 | 被引用次数 |
|---|---|
| `lib/stockData.js` | 40 |
| `lib/localDate.js` | 37 |
| `lib/cnTradingCalendar.js` | 23 |
| `lib/ai/config.js` | 15 |
| `lib/ai/llm.js` | 12 |
| `lib/inflight.js` | 11 |

## 4 孤儿模块（生产代码内被引用 0 次）

> 说明：仅扫描生产集合（lib/routes/server/public）；`scripts/` 与测试的引用不计入，故「孤儿」= 生产零引用但可能被测试引用，人工核对后再处置。

| # | 模块 |
|---|---|
| 1 | `lib/ai/modelPolicy.js` |
| 2 | `lib/f10Status.js` |

## 5 动态 require（人工核对清单）

未发现动态 require。

## 6 复现命令

```bash
node scripts/inventory_g1_dependency.js
git status --short docs/inventory-g1-dependency.md
```
