# G4 · 存储权威源登记表（第 10 条第 0 期盘点）

- 生成方式：`node scripts/inventory_g4_storage_authority.js`（只读：不写 data/、不写库、不迁移）
- 生成时间基准：git 最后提交 `2026-12-03T16:39:49+08:00`
- 扫描范围：`data/` 一级目录 **43** 个；引用扫描 = `lib/**/*.js` + `routes/*.js` + `server.js`
- 判定口径：分类按目录名 + 历史条沉淀人工判定（authority=业务权威 / cache=可重算缓存 / derived=派生报告 / backup=归档）；保留期无代码声明的写「未定义」，不臆造；文件数为生成时快照（业务运行会变化），分类与写者关系可复现。

## 1 登记表（每域：唯一写者 + 保留期）

| # | 目录 | 分类 | 文件数 | 大小KB | 生产引用/写者候选 | 唯一写者判定 | 保留期 | schema 版本 |
|---|---|---|---|---|---|---|---|---|
| 1 | `data/_backup_20260916_xyf_old/` | backup | 4 | 201 | — | 生产代码未直接引用 | 只读归档（建议保留，不参与业务扫描） | 未声明（JSON 目录） |
| 2 | `data/ai_cache/` | cache | 242 | 18254 | `lib/ai/config.js`<br>`lib/marketTechnical.js`<br>`lib/reportSync.js`<br>`routes/aiRoutes.js` | 多文件引用（4），读写需人工区分 | 覆盖式重算（TTL 无统一声明） | 无 |
| 3 | `data/analysis-reports/` | derived | 2 | 14 | — | 生产代码未直接引用 | 可重建（由权威源推导） | 未声明（JSON 目录） |
| 4 | `data/audit/` | derived | 2 | 80 | — | 生产代码未直接引用 | 可重建（由权威源推导） | 未声明（JSON 目录） |
| 5 | `data/cache/` | cache | 1589 | 42570 | `lib/ai/valuation.js`<br>`lib/deep/research.js`<br>`lib/indexBarsCache.js`<br>`lib/industryIndexHistory.js`<br>`lib/industryProsperity.js`<br>`lib/pdfText.js`<br>`lib/reportSync.js`<br>`lib/sectorMarketCapHistory.js`<br>`lib/stockData.js`<br>`lib/thsDailyCache.js`<br>`lib/webSearchMcp.js`<br>`server.js` | 多文件引用（12），读写需人工区分 | 覆盖式重算（TTL 无统一声明） | 无 |
| 6 | `data/change-analysis/` | authority | 26 | 1755 | `lib/changeAnalysis.js` | lib/changeAnalysis.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 7 | `data/change-analysis-ab/` | derived | 12 | 33 | — | 生产代码未直接引用 | 可重建（由权威源推导） | 未声明（JSON 目录） |
| 8 | `data/companies/` | authority | 0 | 0 | `lib/docStore.js`<br>`lib/reportSync.js` | 多文件引用（2），读写需人工区分 | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 9 | `data/consistency-audit/` | derived | 30 | 1936 | `lib/consistencyAudit.js` | lib/consistencyAudit.js | 可重建（由权威源推导） | 未声明（JSON 目录） |
| 10 | `data/dedicatedFactors/` | authority | 3 | 2 | `lib/dedicatedFactor.js` | lib/dedicatedFactor.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 11 | `data/etf-flow/` | authority | 69 | 10457 | `lib/etfFlow.js` | lib/etfFlow.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 12 | `data/events/` | authority | 8 | 79 | `lib/eventEngine.js`<br>`lib/marketEmotionWatch.js` | 多文件引用（2），读写需人工区分 | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 13 | `data/f10-status/` | authority | 3 | 1 | `lib/f10Status.js` | lib/f10Status.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 14 | `data/fund_holdings/` | authority | 4 | 17256 | `lib/fundIndustryMatrix.js` | lib/fundIndustryMatrix.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 15 | `data/hot-topics/` | authority | 50 | 168 | `lib/hotTopics.js` | lib/hotTopics.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 16 | `data/hotTopics/` | authority | 36 | 10174 | `lib/ai/llm.js`<br>`lib/hotTopicsWeekly/index.js` | 多文件引用（2），读写需人工区分 | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 17 | `data/incidents/` | authority | 2 | 1 | `lib/incidentStore.js` | lib/incidentStore.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 18 | `data/index_cache/` | cache | 2 | 4 | `lib/indexConstituents.js` | lib/indexConstituents.js | 覆盖式重算（TTL 无统一声明） | 无 |
| 19 | `data/judgments/` | authority | 79 | 8237 | `lib/sameDayJudgment.js` | lib/sameDayJudgment.js | 长期保留（无自动清理，需人工归档） | 见 lib 判定存储版本字段（未统一） |
| 20 | `data/judgments.bak/` | backup | 13 | 229 | — | 生产代码未直接引用 | 只读归档（建议保留，不参与业务扫描） | 未声明（JSON 目录） |
| 21 | `data/judgments.bak-pre-v2/` | backup | 6 | 259 | `lib/sameDayJudgment.js` | lib/sameDayJudgment.js | 只读归档（建议保留，不参与业务扫描） | 未声明（JSON 目录） |
| 22 | `data/learning/` | derived | 1 | 41 | `lib/sameDayJudgment.js` | lib/sameDayJudgment.js | 可重建（由权威源推导） | 未声明（JSON 目录） |
| 23 | `data/limit-pool/` | authority | 1 | 4 | — | 生产代码未直接引用 | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 24 | `data/logs/` | derived | 3 | 317 | `lib/aiUsageLog.js`<br>`lib/requestLogger.js`<br>`lib/searchCache.js`<br>`server.js` | 多文件引用（4），读写需人工区分 | 按文件滚动（观测日志，非业务事实） | 未声明（JSON 目录） |
| 25 | `data/manual-zones/` | authority | 2 | 1 | `lib/manualZones.js` | lib/manualZones.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 26 | `data/market-emotion/` | authority | 11 | 157 | `lib/indexBarsCache.js`<br>`lib/marketEmotionModel.js` | 多文件引用（2），读写需人工区分 | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 27 | `data/market-tech/` | authority | 51 | 50 | `lib/marketTechJudgment.js` | lib/marketTechJudgment.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 28 | `data/note-attachments/` | authority | 0 | 0 | `server.js` | server.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 29 | `data/preview/` | derived | 1 | 357 | — | 生产代码未直接引用 | 按需重建 | 未声明（JSON 目录） |
| 30 | `data/reports/` | derived | 176 | 450189 | `lib/docStore.js`<br>`lib/reportSync.js`<br>`server.js` | 多文件引用（3），读写需人工区分 | 可重建（由权威源推导） | 未声明（JSON 目录） |
| 31 | `data/reviews/` | authority | 22 | 2065 | `lib/limitPoolStore.js`<br>`lib/reviewService.js`<br>`lib/stockReview.js` | 多文件引用（3），读写需人工区分 | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 32 | `data/sector_rank_history.bak/` | backup | 1 | 6 | — | 生产代码未直接引用 | 只读归档（建议保留，不参与业务扫描） | 未声明（JSON 目录） |
| 33 | `data/sentiment-accuracy/` | derived | 49 | 50 | `lib/sentimentAccuracy.js` | lib/sentimentAccuracy.js | 可重建（由权威源推导） | 未声明（JSON 目录） |
| 34 | `data/sentiment-index/` | authority | 2 | 135 | `lib/marketEmotionModel.js`<br>`lib/marketSentimentIndex.js`<br>`lib/sentimentTurningPoint.js` | 多文件引用（3），读写需人工区分 | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 35 | `data/sentiment-macro/` | authority | 1 | 0 | `lib/macroSentimentFactors.js` | lib/macroSentimentFactors.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 36 | `data/social-pulse/` | authority | 1 | 7 | — | 生产代码未直接引用 | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 37 | `data/stock-log/` | authority | 5 | 2 | `lib/stockLog.js` | lib/stockLog.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 38 | `data/stock-reviews/` | authority | 190 | 1041 | `lib/stockReview.js` | lib/stockReview.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 39 | `data/tech-face/` | authority | 24 | 284 | `lib/techFaceJudgment.js` | lib/techFaceJudgment.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 40 | `data/tech-face-backup-20261111a/` | backup | 22 | 156 | — | 生产代码未直接引用 | 只读归档（建议保留，不参与业务扫描） | 未声明（JSON 目录） |
| 41 | `data/test-scenes/` | derived | 147 | 324 | — | 生产代码未直接引用 | 可重建（由权威源推导） | 未声明（JSON 目录） |
| 42 | `data/valuation/` | authority | 12 | 169 | `lib/ai/llm.js`<br>`lib/moduleSync.js`<br>`lib/valuation/brokerModel.js`<br>`lib/valuation/pingAn601318.js`<br>`server.js` | 多文件引用（5），读写需人工区分 | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |
| 43 | `data/zone-reversals/` | authority | 1 | 1 | `lib/zoneReversal.js` | lib/zoneReversal.js | 长期保留（无自动清理，需人工归档） | 未声明（JSON 目录） |

## 2 备份 / 归档目录（只读，不参与业务扫描）

- `data/_backup_20260916_xyf_old/`（4 文件，201KB）
- `data/judgments.bak/`（13 文件，229KB）
- `data/judgments.bak-pre-v2/`（6 文件，259KB）
- `data/sector_rank_history.bak/`（1 文件，6KB）
- `data/tech-face-backup-20261111a/`（22 文件，156KB）

> 建议：以上目录只读保留，任何清理动作走人工审批；本条只登记、不迁移。

## 3 多引用目录（读写者需人工区分）

- `data/ai_cache/`：`lib/ai/config.js`、`lib/marketTechnical.js`、`lib/reportSync.js`、`routes/aiRoutes.js`
- `data/cache/`：`lib/ai/valuation.js`、`lib/deep/research.js`、`lib/indexBarsCache.js`、`lib/industryIndexHistory.js`、`lib/industryProsperity.js`、`lib/pdfText.js`、`lib/reportSync.js`、`lib/sectorMarketCapHistory.js`、`lib/stockData.js`、`lib/thsDailyCache.js`、`lib/webSearchMcp.js`、`server.js`
- `data/companies/`：`lib/docStore.js`、`lib/reportSync.js`
- `data/events/`：`lib/eventEngine.js`、`lib/marketEmotionWatch.js`
- `data/hotTopics/`：`lib/ai/llm.js`、`lib/hotTopicsWeekly/index.js`
- `data/logs/`：`lib/aiUsageLog.js`、`lib/requestLogger.js`、`lib/searchCache.js`、`server.js`
- `data/market-emotion/`：`lib/indexBarsCache.js`、`lib/marketEmotionModel.js`
- `data/reports/`：`lib/docStore.js`、`lib/reportSync.js`、`server.js`
- `data/reviews/`：`lib/limitPoolStore.js`、`lib/reviewService.js`、`lib/stockReview.js`
- `data/sentiment-index/`：`lib/marketEmotionModel.js`、`lib/marketSentimentIndex.js`、`lib/sentimentTurningPoint.js`
- `data/valuation/`：`lib/ai/llm.js`、`lib/moduleSync.js`、`lib/valuation/brokerModel.js`、`lib/valuation/pingAn601318.js`、`server.js`

## 4 复现命令

```bash
node scripts/inventory_g4_storage_authority.js
```
