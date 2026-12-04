# G2 · 口径重复表（第 10 条第 0 期盘点）

- 生成方式：`node scripts/inventory_g2_caliber.js`（只读扫描，无副作用）
- 生成时间基准：git 最后提交 `2026-12-03T16:39:49+08:00`
- 扫描范围：`lib/**/*.js` + `public/js/**/*.js` + `server.js`，共 **212** 个文件
- 判定口径（灰区规则）：①「同名不同义」仅在两口径会进入同一卡片/同一结论时才列为须统一；②「同义不同名」按实际消费链判断；③纯域隔离的同名字段（如不同业务的 changePct）列为备查、不强行合并。

## 1 首批双口径点（种子，逐点双侧引用）

| # | 口径点 | 位置一（文件:行号） | 位置二（文件:行号） | 判定口径 | 现状 |
|---|---|---|---|---|---|
| G2-1 | ratio20（当日量 ÷ 前20日均量） | `lib/volumeCaliber.js:10,33-34`（判定层口径定义：ratio20 = 当日量 ÷ 前 20 日均量，放量 1.3 / 缩量 0.8） | `lib/capitalFlow.js:728-730`（序列口径注释：前 20 日均量不含当日，与判定层同源）；另：`public/js/capitalCharts.js:334-339；public/js/capitalCharts.js:365-366` | 同义异层：后端算、前端只消费；当前同源，无独立实现。风险是前端若回退自算会分叉。 | 已同源（保留监控） |
| G2-2 | changePct（涨跌幅） | `lib/stockData.js:855-867`（行情接口字段直取（东财 f3/f170 等）） | `lib/marketTechnical.js:616`（由收盘价与昨收推算：((last-prev)/prev)*100）；另：`lib/db.js:141-146；lib/stockData.js:688` | 同名跨域：行情接口口径 vs 本地历史推算口径。两者可能因复权/精度不同产生小数差；当同一卡片同时混用两源时判为须统一。 | 待判定（跨域，当前按来源隔离） |
| G2-3 | moneyFlow.source（资金流来源标记） | `public/js/app.js:3040-3041`（前端只认根部 moneyFlow.source === estimated） | `lib/sameDayJudgment.js:333`（同日判定：estimated → 追加「资金流向为接口估算」）；另：`lib/stockReview.js:348` | 同一字段三处读，若写入方新增枚举（如 api/estimated/fallback）而读方未同步，会静默漏标注。 | 统一字段名，枚举未集中登记 |
| G2-4 | capitalCharts 资金结论计分 | `lib/capitalFlow.js:1173,1329`（后端判定层计分（changePct/ratio20 → vpScore）） | `public/js/capitalCharts.js:969-981`（前端优先消费后端 data.conclusion.score）；另：`public/js/capitalCharts.js:991-1072` | 第 13 条已删主自算路径，但回退分支仍在；两套权重若只改后端，前端回退时会给出旧口径分数。 | 主路径已统一，回退分支待登记 |
| G2-5 | 时点口径（盘中 / 收盘定稿） | `lib/capitalFlow.js:1450`（后端以 dayFinal 区分盘中与收盘定稿） | `public/js/app.js:2936`（前端文案：盘中为半天累计量，收盘后定论） | 同义多处表述：判断「是否定稿」必须只认后端 dayFinal，不得前端按本地时间自判。 | 口径已定，前端需继续只读 dayFinal |
| G2-6 | 资金结论文案模板 | `lib/capitalFlow.js:386`（后端结论文案：量能 + 当日量÷20日均量模板） | `public/js/capitalCharts.js:981`（前端摘要模板：资金热度 X 分 — 等级） | 前后端各有一套展示文案；改口径措辞时两处须同步，否则同卡上下句矛盾。 | 待统一（第 2 期自证头一并处理） |

## 2 同名函数跨文件清单（自动扫描，供人工复核）

> 说明：同名函数不等于双口径；本表只负责把「同名/疑似同义」摊开，是否合并由第 2 期口径登记表逐个裁决。共 **136** 组。

| # | 函数名 | 出现文件（跨文件数） |
|---|---|---|
| 1 | `_dateStr` | 3：`lib/aiUsageLog.js`、`lib/fundIndustryMatrix.js`、`lib/searchCache.js` |
| 2 | `_ensureDir` | 2：`lib/aiUsageLog.js`、`lib/fundIndustryMatrix.js` |
| 3 | `_getCache` | 3：`lib/cninfoAnnouncements.js`、`lib/cnscraperAdapter.js`、`lib/pbcMacro.js` |
| 4 | `_mean` | 3：`lib/marketSentimentIndex.js`、`lib/sentimentTurningPoint.js`、`lib/volumeEngine.js` |
| 5 | `_num` | 2：`lib/zoneMethods.js`、`lib/zoneValidity.js` |
| 6 | `_read` | 2：`lib/dedicatedFactor.js`、`lib/eventEngine.js` |
| 7 | `_reset` | 2：`lib/moduleSync.js`、`lib/searchCache.js` |
| 8 | `_resetForTests` | 5：`lib/channelEvents.js`、`lib/channelGateway.js`、`lib/channelHealth.js`、`lib/healthMetrics.js`、`lib/incidentStore.js` |
| 9 | `_setCache` | 3：`lib/cninfoAnnouncements.js`、`lib/cnscraperAdapter.js`、`lib/pbcMacro.js` |
| 10 | `_std` | 2：`lib/marketSentimentIndex.js`、`lib/sentimentTurningPoint.js` |
| 11 | `_today` | 2：`lib/hotTopicsWeekly/index.js`、`lib/reportSync.js` |
| 12 | `_write` | 3：`lib/dedicatedFactor.js`、`lib/eventEngine.js`、`lib/incidentStore.js` |
| 13 | `analyzeValuation` | 2：`lib/ai/valuation.js`、`lib/deep/statements.js` |
| 14 | `analyzeVolume` | 2：`lib/analysis.js`、`lib/volumeEngine.js` |
| 15 | `appendRunLog` | 3：`lib/valuation/changjiang000783.js`、`lib/valuation/haitian603288.js`、`lib/valuation/sanxi688289.js` |
| 16 | `authHeaders` | 2：`lib/miaoxiang.js`、`lib/miaoxiangMacro.js` |
| 17 | `avg` | 2：`lib/longTermJudgment.js`、`lib/sameDayJudgment.js` |
| 18 | `buildCandidates` | 2：`lib/reviewEngines.js`、`lib/zoneMethods.js` |
| 19 | `byKey` | 2：`lib/reviewContext.js`、`lib/reviewService.js` |
| 20 | `cacheFile` | 6：`lib/ai/deepSummary.js`、`lib/f10Status.js`、`lib/indexBarsCache.js`、`lib/industryIndexHistory.js`、`lib/industryProsperity.js`、`lib/sectorMarketCapHistory.js` |
| 21 | `cacheKey` | 3：`lib/channelGateway.js`、`lib/sectorLimitStats.js`、`lib/sectorTrend.js` |
| 22 | `clamp` | 5：`lib/dedicatedFactor.js`、`lib/marketEmotionModel.js`、`lib/marketTechnical.js`、`lib/ruleCore.js`、`lib/stockSentiment.js` |
| 23 | `classify` | 2：`lib/brokerClassification.js`、`lib/dataHonesty.js` |
| 24 | `classifyByRule` | 2：`lib/eventEngine.js`、`lib/tradeCalendar.js` |
| 25 | `cleanMarkdown` | 2：`lib/reviewLlm.js`、`lib/stockReview.js` |
| 26 | `close` | 3：`lib/incidentStore.js`、`lib/marketLogDb.js`、`lib/tradeCalendar.js` |
| 27 | `closeOnOrBefore` | 2：`lib/deep/yield.js`、`lib/macroSentimentFactors.js` |
| 28 | `collect` | 2：`lib/etfFlow.js`、`lib/reviewService.js` |
| 29 | `combineFactors` | 2：`lib/longTermJudgment.js`、`lib/sameDayJudgment.js` |
| 30 | `compute` | 5：`lib/valuation/changjiang000783.js`、`lib/valuation/haitian603288.js`、`lib/valuation/pingAn601318.js`、`lib/valuation/sanxi688289.js`、`lib/valuation/wanrun002643.js` |
| 31 | `computeAccuracy` | 6：`lib/marketEmotionModel.js`、`lib/marketTechJudgment.js`、`lib/sameDayJudgment.js`、`lib/sentimentAccuracy.js`、`lib/stockLog.js`、`lib/techFaceJudgment.js` |
| 32 | `dateOf` | 2：`lib/lookahead.js`、`lib/valueTrap.js` |
| 33 | `daysBetween` | 9：`lib/marketTechJudgment.js`、`lib/usTreasury.js`、`lib/valuation/changjiang000783.js`、`lib/valuation/dcavm688660.js`、`lib/valuation/huaan600909.js`、`lib/valuation/maijie300319.js`、`lib/valuation/sanxi688289.js`、`lib/valuation/silan600460.js`、`lib/valuation/wanrun002643.js` |
| 34 | `detectLatestReportMonths` | 3：`lib/valuation/dcavm688660.js`、`lib/valuation/maijie300319.js`、`lib/valuation/pingAn601318.js` |
| 35 | `dirArrow` | 2：`lib/dedicatedFactor.js`、`lib/eventEngine.js` |
| 36 | `dirLabel` | 2：`lib/dedicatedFactor.js`、`lib/eventEngine.js` |
| 37 | `dirOf` | 2：`lib/marketEmotionModel.js`、`lib/sameDayJudgment.js` |
| 38 | `effectiveWeight` | 2：`lib/dedicatedFactor.js`、`lib/eventEngine.js` |
| 39 | `ensureDataDir` | 2：`lib/analysisWarm.js`、`lib/marketRank.js` |
| 40 | `ensureDir` | 22：`lib/changeAnalysis.js`、`lib/consistencyAudit.js`、`lib/dedicatedFactor.js`、`lib/etfFlow.js`、`lib/eventEngine.js`、`lib/indexPETrend.js`、`lib/industryIndexHistory.js`、`lib/industryProsperity.js`、`lib/macroSentimentFactors.js`、`lib/manualZones.js`、`lib/marketEmotionModel.js`、`lib/marketSentimentIndex.js`、`lib/marketTechJudgment.js`、`lib/reviewService.js`、`lib/sameDayJudgment.js`、`lib/sectorMarketCapHistory.js`、`lib/sentimentAccuracy.js`、`lib/sentimentTurningPoint.js`、`lib/stockLog.js`、`lib/techFaceJudgment.js`、`lib/thsDailyCache.js`、`lib/zoneReversal.js` |
| 41 | `ensureDirs` | 3：`lib/ai/config.js`、`lib/docStore.js`、`lib/hotTopics.js` |
| 42 | `fetchAnnouncements` | 2：`lib/announcementEvents.js`、`lib/deep/research.js` |
| 43 | `fetchConstituents` | 2：`lib/industryProsperity.js`、`lib/sectorMarketCapHistory.js` |
| 44 | `fetchReport` | 2：`lib/emDataCenter.js`、`lib/macroData.js` |
| 45 | `fetchStatements` | 4：`lib/valuation/huaan600909.js`、`lib/valuation/sanxi688289.js`、`lib/valuation/silan600460.js`、`lib/valuation/wanrun002643.js` |
| 46 | `fetchTopShareholders` | 2：`lib/deep/financials.js`、`lib/shareholderData.js` |
| 47 | `fileFor` | 6：`lib/manualZones.js`、`lib/marketTechJudgment.js`、`lib/stockLog.js`、`lib/techFaceJudgment.js`、`lib/thsDailyCache.js`、`lib/zoneReversal.js` |
| 48 | `findPython` | 2：`lib/pyRuntime.js`、`lib/reportSync.js` |
| 49 | `findPythonForScript` | 2：`lib/indexPETrend.js`、`lib/stockData.js` |
| 50 | `fixed` | 2：`lib/reviewEngines.js`、`lib/topicEngines.js` |
| 51 | `fmtDate` | 3：`lib/hotTopicsWeekly/engine.js`、`lib/industryAnalysis.js`、`lib/sectorIdentity.js` |
| 52 | `fmtYi` | 2：`lib/changeAnalysis.js`、`lib/factStore.js` |
| 53 | `getAllRecords` | 3：`lib/marketTechJudgment.js`、`lib/sameDayJudgment.js`、`lib/sentimentAccuracy.js` |
| 54 | `getCached` | 2：`lib/analysisWarm.js`、`lib/sectorIdentity.js` |
| 55 | `getDb` | 3：`lib/db.js`、`lib/marketLogDb.js`、`lib/tradeCalendar.js` |
| 56 | `getDbInfo` | 2：`lib/db.js`、`lib/limitPoolStore.js` |
| 57 | `getHistory` | 2：`lib/reviewService.js`、`lib/stockData.js` |
| 58 | `getIntraday` | 2：`lib/boardReviewData.js`、`lib/channelGateway.js` |
| 59 | `getLearningState` | 2：`lib/newsImpactLearning.js`、`lib/sameDayJudgment.js` |
| 60 | `getSeries` | 3：`lib/db.js`、`lib/limitPoolStore.js`、`lib/marketSentimentIndex.js` |

> 仅列前 60 组（按字母序），其余见脚本输出（本文件由脚本生成，可直接重跑）。

## 3 复现命令

```bash
node scripts/inventory_g2_caliber.js
```
