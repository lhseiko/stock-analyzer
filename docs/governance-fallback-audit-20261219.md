# fallback 存量只读审计报告（2026-12-19）

> 生成时间：2026-12-19 12:13:48（Asia/Shanghai，本地时间）
> 属性：第 102 条 工作台治理六期 · fallback 存量**只读**审计（Q1/Q4=甲）；固定文件名，重跑覆盖本文件。
> **重要：关键词候选报告，不是删除清单；本次不删任何 fallback / 空 catch；删除需另立条经评审 + 施工 + 验收。**
> 合法 fallback 链（如 `lib/ai/fallbackGuard.js`、`lib/feedFallback.js`、`lib/capitalFlow.js` 旧注释）本期未删改；空 catch 基线保持 `total=210 / route=0`。

## 口径与总账

- 复现命令：`node scripts/governance_fallback_audit.js`（只读扫描；仅写本报告）。
- 正则：`/fallback|兜底/i`（行级；与 `scripts/governance_audit.js` 一致）。
- 扫描范围：businessFiles 266 个文件 + measuredScripts 345 个（合计 611；scripts 已排除量具自身：`scripts/governance_audit.js`、`scripts/test_governance_guard.js`、`scripts/governance_fallback_audit.js`）。
- **命中总账：232 个文件 / 1168 行**（与治理体检 fallback 观察项的上线口径一致；量具自身已排除，不自计）。
- 说明：仅按 `/fallback|兜底/i` 命中行的上下文做**启发式分类**，用于人工盘点线索；分类不是删除/保留裁决，亦不代表对业务正确性的判定。

## 分类桶（按文件主类别；优先级 A > B > C > D）

| 类别 | 含义 | 命中行数 | 文件数（主类别） |
|---|---|---:|---:|
| A 合法降级链 | 已知合法模块或其 require/引用（fallbackGuard / feedFallback / capitalFlow 等） | 111 | 22 |
| B 空 catch / 错误降级 | 非注释命中行且 ±2 行上下文含 catch/error/fail/失败/异常/degraded/降级 | 108 | 45 |
| C 旧实现或双轨候选 | 其余非注释命中代码行，需后续人工复核是否双轨/旧实现 | 449 | 101 |
| D 仅注释 / 说明 | 命中行位于 //、* 或 /* 注释行，仅文字说明 | 500 | 64 |
| **合计** | — | **1168** | **232** |

## Top 20 命中文件（含行号样例）

| 排名 | 文件 | 命中行数 | 主类别 | A/B/C/D | 前 8 个命中行号 |
|---:|---|---:|---|---|---|
| 1 | `server.js` | 59 | A | 11/7/7/34 | 66, 157, 169, 170, 172, 179, 180, 181 |
| 2 | `lib/stockData.js` | 39 | B | 0/8/10/21 | 23, 27, 28, 180, 254, 312, 403, 700 |
| 3 | `public/js/app.js` | 33 | B | 0/1/15/17 | 302, 525, 575, 1002, 1644, 1788, 1945, 1949 |
| 4 | `lib/ai/modelPolicy.js` | 30 | C | 0/0/27/3 | 14, 34, 42, 53, 63, 73, 83, 93 |
| 5 | `lib/ai/llm.js` | 27 | B | 0/4/10/13 | 60, 126, 141, 152, 183, 455, 485, 500 |
| 6 | `scripts/inventory_g3_ai_tasks.js` | 26 | B | 0/19/7/0 | 20, 27, 34, 41, 48, 55, 62, 69 |
| 7 | `scripts/test_fallback_switch.js` | 25 | A | 16/2/5/2 | 1, 5, 14, 19, 22, 23, 27, 31 |
| 8 | `lib/stockReview.js` | 23 | A | 2/0/4/17 | 225, 445, 447, 765, 1032, 1057, 1071, 1124 |
| 9 | `lib/sectorPeerCompare.js` | 19 | B | 0/3/1/15 | 8, 11, 22, 38, 52, 95, 99, 143 |
| 10 | `lib/valuation/sanxi688289.js` | 19 | C | 0/0/16/3 | 158, 174, 180, 185, 203, 205, 208, 209 |
| 11 | `lib/etfFlow.js` | 18 | B | 0/2/5/11 | 50, 51, 308, 433, 564, 619, 914, 918 |
| 12 | `lib/metricAnalysis.js` | 18 | C | 0/0/3/15 | 28, 53, 56, 57, 69, 73, 121, 139 |
| 13 | `lib/volumeEngine.js` | 18 | B | 0/1/8/9 | 100, 222, 224, 266, 268, 275, 425, 430 |
| 14 | `scripts/test_extract_query_fallback.js` | 18 | C | 0/0/13/5 | 3, 5, 6, 8, 18, 23, 37, 45 |
| 15 | `lib/feedFallback.js` | 17 | A | 12/0/0/5 | 1, 12, 13, 24, 35, 37, 38, 103 |
| 16 | `scripts/test_emotion_learning_health.js` | 15 | B | 0/3/10/2 | 9, 113, 114, 115, 116, 118, 122, 124 |
| 17 | `lib/analysis.js` | 14 | B | 0/1/1/12 | 46, 532, 544, 559, 578, 605, 613, 648 |
| 18 | `lib/marketEmotionModel.js` | 14 | B | 0/1/7/6 | 341, 863, 864, 866, 872, 873, 874, 880 |
| 19 | `lib/hotTopics.js` | 13 | B | 0/2/8/3 | 68, 71, 74, 93, 107, 264, 523, 641 |
| 20 | `lib/usMacroEvents.js` | 13 | A | 1/0/8/4 | 2, 7, 9, 20, 22, 23, 24, 25 |

## 各类别样例（文件:行号 + 原文摘录）

### A 类样例

- `server.js:66` — `const { guard: fallbackGuard } = require('./lib/ai/fallbackGuard'); // [第3期 D1] 统一兜底：只修真空白，降级时保留 _meta`
- `server.js:333` — `const degraded = fallbackGuard(null, { taskId: 'price-action', reason: (data && data.error) || '价格行为推演数据不足', _meta: null });`
- `server.js:360` — `const degraded = fallbackGuard(null, { taskId: 'price-action', reason: err.message });`
- `server.js:1375` — `const degraded = fallbackGuard(null, { taskId: 'sector-capital-flow', reason: data.error || data.reason || '行业资金数据不足' });`
- `server.js:1383` — `const degraded = fallbackGuard(null, { taskId: 'sector-capital-flow', reason: err.message });`
- `server.js:1592` — `const degraded = fallbackGuard(null, { taskId: 'etf-flow', reason: r.reason || r.error || '宽基ETF数据不足' });`
- `server.js:1629` — `const degraded = fallbackGuard(null, { taskId: 'etf-flow', reason: e && e.message ? e.message : '宽基ETF分析异常' });`
- `server.js:2796` — `const degraded = fallbackGuard(null, { taskId: 'review/today', reason: err.message });`
- `server.js:3737` — `const feedFallback = require('./lib/feedFallback');`
- `server.js:3739` — `try { feedFallback.probe(48); } catch (e) { console.error('[feedFallback] probe failed:', e.message); }`
- `server.js:3743` — `} catch (e) { console.error('[feedFallback] probe wiring failed:', e.message); }`
- `scripts/test_fallback_switch.js:5` — `const feedFallback = require('../lib/feedFallback');`

### B 类样例

- `server.js:209` — `const APP_VERSION = '20261219p'; // [20261219p] 第101条五期 冗余清理（空catch补日志+死代码退场）. [20261219o] 第100条四期 helper 合流 localDate/ensureDir. [20261219n] 第99条三期 volume-map/charts/industryChart`
- `server.js:655` — `: '策划式清单兜底（自动抓取不可达）';`
- `server.js:3043` — `console.log('  [每日复盘] ${today} 15:35 次日兜底：${y} → ${bf.action}（${bf.reason || ''}）');`
- `server.js:3046` — `console.error('  [每日复盘] 次日兜底补录异常（不阻断今日生成）:', e && e.message);`
- `server.js:3388` — `const hist = await (require('./lib/stockData').getHistory('sh000001', '1mo')); // ② axios 兜底`
- `server.js:3443` — `console.log('  [SectorCrowding] 收盘补写·历史回填兜底:', JSON.stringify(bf));`
- `server.js:3825` — `} catch (e) { /* 补偿属兜底，异常不阻断启动 */ }`
- `lib/stockData.js:950` — `console.warn('[MarketOverview] 腾讯行情批量失败，切换新浪兜底:', e.message);`
- `lib/stockData.js:954` — `markDegraded('sina'); // [20261111f] 降级埋点：腾讯批量行情失败→新浪整批兜底`
- `lib/stockData.js:957` — `throw new Error('新浪兜底也无数据');`
- `lib/stockData.js:960` — `console.error('[MarketOverview] 新浪兜底也失败:', e2.message);`
- `lib/stockData.js:1016` — `sinaFallbackMap = new Map(JSON.parse(text.slice('__SINA_FALLBACK__'.length)));`

### C 类样例

- `server.js:1541` — `fallback: true,`
- `server.js:2498` — `const fallbackDate = (latest.REPORT_DATE || latest.REPORTDATE || '').slice(0, 10);`
- `server.js:2501` — `if (!fallbackDate) {`
- `server.js:2504` — `year = fallbackDate.slice(0, 4);`
- `server.js:2505` — `stage = ({ '03-31': '一季报', '06-30': '中报', '09-30': '三季报', '12-31': '年报' })[fallbackDate.slice(5)] || '年报';`
- `server.js:3042` — `const bf = await reviewService.backfillDragonTiger(y, { trigger: 'cron-fallback' });`
- `server.js:3070` — `console.log('  [每日复盘] 定时调度已启动：15:30 自选股池批量 + 15:35 主跑 + 15:40/45/50 补跑 + 20:30 龙虎榜补录 + 20:45 观察池个股复盘批量 + 次日兜底（Asia/Shanghai，先查 trade_calendar 表）');`
- `lib/stockData.js:713` — `let dateFallback = false;`
- `lib/stockData.js:717` — `dateFallback = true;`
- `lib/stockData.js:727` — `dateFallback, // true = 服务器未返回可解析日期，date 为本机日期（非真实交易日）`
- `lib/stockData.js:955` — `text = '__SINA_FALLBACK__' + JSON.stringify([...sinaMap.entries()]);`
- `lib/stockData.js:1013` — `let sinaFallbackMap = null;`

### D 类样例

- `server.js:157` — `// [20261021c] 修「老是出现无法结算准确率」（用户 2026-10-21 报障，大盘技术分析卡「过期未结算 2」）。根因两层：① **存储的 targetDate 落在法定节假日**——旧口径的 nextTradingDay 只跳周末，把 2026-09-24 的次日写成中秋 09-25、09-30 的次日写成国庆 10-01；结算时 'bar`
- `server.js:169` — `// [20261103d] 关键财务指标判定统一（用户指令：①「指标分析都是利空的绿色，怎么总体判定就是利好——三项绿色利空则总体应为利空」②「环比无法从财报直接获得时用季报数据计算并标明本机计算」）：① 百分数口径契约修复——analysis.js evaluateSignals 移除 A股字段「<1 即小数×100」启发式（DJD_*/ *_TZ 均为`
- `server.js:170` — `// [20261103e] 新增「跨板块数据一致性巡检」模块（用户指令：每日定期检查工作台所有数据——多个板块使用的同一数据，即使数据源不同也要核对展示值是否一致；⚠️ 严格区分累计数据与固定期数据（前三季度累计 vs 第三季度单季），口径差异注记不算错误）：① 新增 lib/consistencyAudit.js——auditPayload 纯函数核对 `
- `server.js:172` — `// [20261103g] ETF 情绪卡节假日/跨日取数三层防护（用户指令：「模块有没设定节假日只读取最后一次更新的数据，以避免节假日或假后第一天开盘无法获取数据的错误」；实查发现真实事故：11-01 周日手动触发 collect 跨日重采，把 10-30 已定稿快照覆盖污染——份额被 T+1 采集日语义前推成 10-30 收盘值，shareDate 前`
- `server.js:179` — `// [20261104a] 指标分析判定「五维多数决」升级「水平锚定多数决」（用户指令：便宜股/稳健指标因历史百分位口径被误判为利空）：六只自选股实测确认误判链——变化维度（同比/环比/历史百分位/边际）最多 4 票且高度同源，而「水平判定」（绝对水平好坏）不参与投票，导致绝对水平健康的稳健指标被变化票洪流覆盖成利空（圣湘负债率 26.4%/万润 29.4`
- `server.js:180` — `// [20261104b] 增长口径一键切换（用户指令：利润增长的单季/累计口径切换策略——一键切换，切换后对应指标分析同步切换）：① 新增 lib/growthCaliber.js——口径设置持久化 data/settings.json {growthCaliber: sq|cum}（默认 sq 沿用 20261102a 单季优先；mtime 检测缓存；`
- `server.js:181` — `// [20261104c] AI 解读生成失败修复（用户截图报障：首页「AI 解读」报 <400> InternalError.Algo.InvalidParameter: Parameter 'temperature'=0.3 is not supported for kimi-k3 model——用户把联网模型换成 kimi-k3 后，lib/ai/l`
- `server.js:203` — `// [20261104j] 基金行业配置名单滚动稳定修复（用户截图报障：名单向下浏览的时候会自动回弹到名单前面）：根因=东财 2026Q3 分批披露期间（badge「分批更新中」，q.published && !q.done）homeRank.js 每 3 秒轮询 → render() 无条件 body.innerHTML 全量重建整卡（状态条+KPI+2`
- `server.js:205` — `// [20261104h] 投资心得图片附件 + 标签分类展示管理（用户指令：① 写心得时可添加图片等附件；② 心得记录按标签分类展示和管理；③ 心得卡片右上角不再显示「💡 投资心得」改为记录对应的标签）：① 服务端——multer 上传 POST /api/notes/attachments（字段 file，仅图片 JPEG/PNG/GIF/WebP，`
- `server.js:206` — `// [20261104g] 「回到顶部」点击无反应修复（用户报障：tab 点击后没有反应）：根因=style.css 105 行 html,body{height:100%;overflow:hidden}——window 从不滚动，页面真正的内容滚动容器是 <main class="main-content">（overflow-y:auto），2026`
- `server.js:208` — `// [20261104e] 量价判定位置阶梯——趋势段优先 + 拉长参考时间（用户报障：量能涨跌关系分析推演图上只有四种股价定位（低位区/高位区/上涨途中/下跌途中），原则上不应有超出这四种的定位；无法判定时先参考公司短期股价是否呈趋势运行——新洋丰 000902 自 7 月约 11 元涨至今接近 15 元是趋势运行不是震荡；短期区间震荡则拉长参考时间再定`
- `server.js:212` — `// [20261114b] 修「机构持仓变化」卡片图例颜色未区分（用户 15:41 截图报障）：① 根因＝该卡片「占流通股比%」折线与全站另 2 处 series 完全没写颜色，颜色依赖 ECharts 主题色板隐式分色，而 SA3D.bar25D 把柱改写成 custom 且 data 项自带色时隐式分色不稳定；② chartTheme.js 新增 no`

## 全量文件清单（232 文件主类别与命中计数）

| 文件 | 命中行数 | 主类别 | A/B/C/D | 命中行号（最多 12 个） |
|---|---:|---|---|---|
| `server.js` | 59 | A | 11/7/7/34 | 66, 157, 169, 170, 172, 179, 180, 181, 203, 205, 206, 208 |
| `lib/stockData.js` | 39 | B | 0/8/10/21 | 23, 27, 28, 180, 254, 312, 403, 700, 711, 712, 713, 717 |
| `public/js/app.js` | 33 | B | 0/1/15/17 | 302, 525, 575, 1002, 1644, 1788, 1945, 1949, 2413, 2622, 2798, 3495 |
| `lib/ai/modelPolicy.js` | 30 | C | 0/0/27/3 | 14, 34, 42, 53, 63, 73, 83, 93, 103, 113, 116, 122 |
| `lib/ai/llm.js` | 27 | B | 0/4/10/13 | 60, 126, 141, 152, 183, 455, 485, 500, 534, 535, 537, 554 |
| `scripts/inventory_g3_ai_tasks.js` | 26 | B | 0/19/7/0 | 20, 27, 34, 41, 48, 55, 62, 69, 76, 83, 90, 97 |
| `scripts/test_fallback_switch.js` | 25 | A | 16/2/5/2 | 1, 5, 14, 19, 22, 23, 27, 31, 32, 33, 38, 41 |
| `lib/stockReview.js` | 23 | A | 2/0/4/17 | 225, 445, 447, 765, 1032, 1057, 1071, 1124, 1350, 1352, 1393, 1498 |
| `lib/sectorPeerCompare.js` | 19 | B | 0/3/1/15 | 8, 11, 22, 38, 52, 95, 99, 143, 170, 171, 216, 218 |
| `lib/valuation/sanxi688289.js` | 19 | C | 0/0/16/3 | 158, 174, 180, 185, 203, 205, 208, 209, 212, 227, 240, 253 |
| `lib/etfFlow.js` | 18 | B | 0/2/5/11 | 50, 51, 308, 433, 564, 619, 914, 918, 919, 924, 926, 928 |
| `lib/metricAnalysis.js` | 18 | C | 0/0/3/15 | 28, 53, 56, 57, 69, 73, 121, 139, 144, 146, 171, 365 |
| `lib/volumeEngine.js` | 18 | B | 0/1/8/9 | 100, 222, 224, 266, 268, 275, 425, 430, 526, 1062, 2477, 2478 |
| `scripts/test_extract_query_fallback.js` | 18 | C | 0/0/13/5 | 3, 5, 6, 8, 18, 23, 37, 45, 54, 63, 71, 76 |
| `lib/feedFallback.js` | 17 | A | 12/0/0/5 | 1, 12, 13, 24, 35, 37, 38, 103, 111, 125, 126, 128 |
| `scripts/test_emotion_learning_health.js` | 15 | B | 0/3/10/2 | 9, 113, 114, 115, 116, 118, 122, 124, 125, 126, 130, 135 |
| `lib/analysis.js` | 14 | B | 0/1/1/12 | 46, 532, 544, 559, 578, 605, 613, 648, 891, 944, 1017, 1099 |
| `lib/marketEmotionModel.js` | 14 | B | 0/1/7/6 | 341, 863, 864, 866, 872, 873, 874, 880, 1394, 1397, 1469, 1504 |
| `lib/hotTopics.js` | 13 | B | 0/2/8/3 | 68, 71, 74, 93, 107, 264, 523, 641, 644, 645, 678, 681 |
| `lib/usMacroEvents.js` | 13 | A | 1/0/8/4 | 2, 7, 9, 20, 22, 23, 24, 25, 26, 27, 28, 119 |
| `lib/sameDayJudgment.js` | 12 | A | 2/1/0/9 | 56, 124, 287, 368, 485, 605, 1230, 1482, 1523, 1617, 1666, 2287 |
| `scripts/test_etf_flow_holiday_guard.js` | 12 | B | 0/2/8/2 | 84, 97, 99, 100, 101, 103, 104, 105, 106, 117, 119, 121 |
| `scripts/test_p1_feed_read.js` | 12 | A | 11/0/1/0 | 19, 26, 58, 66, 70, 71, 74, 78, 79, 82, 86, 93 |
| `lib/ai/images.js` | 11 | B | 0/2/1/8 | 2, 38, 81, 82, 83, 122, 123, 124, 125, 137, 140 |
| `lib/eventEngine.js` | 11 | B | 0/2/2/7 | 51, 63, 144, 179, 181, 182, 231, 245, 249, 311, 498 |
| `lib/deep/statements.js` | 10 | C | 0/0/8/2 | 351, 352, 353, 354, 361, 365, 366, 367, 374, 412 |
| `lib/valuation/haitian603288.js` | 10 | B | 0/2/4/4 | 17, 348, 351, 356, 396, 402, 411, 417, 600, 608 |
| `scripts/test_feed_switchback_log.js` | 10 | A | 7/1/1/1 | 8, 20, 22, 37, 42, 54, 57, 66, 70, 110 |
| `lib/indexPETrend.js` | 9 | C | 0/0/8/1 | 93, 119, 135, 141, 147, 148, 149, 198, 199 |
| `lib/macroNews.js` | 9 | B | 0/3/3/3 | 60, 61, 70, 71, 81, 82, 105, 125, 126 |
| `lib/marketEmotionData.js` | 9 | C | 0/0/3/6 | 88, 90, 125, 133, 156, 169, 282, 285, 360 |
| `lib/newsSearch.js` | 9 | B | 0/2/5/2 | 121, 134, 327, 341, 345, 346, 347, 362, 363 |
| `lib/store.js` | 9 | B | 0/3/1/5 | 9, 10, 25, 27, 28, 30, 33, 36, 37 |
| `public/js/deepCharts.js` | 9 | C | 0/0/1/8 | 869, 1039, 1313, 1557, 1560, 1673, 1676, 1823, 1904 |
| `public/js/stockDecisionG2.js` | 9 | D | 0/0/0/9 | 38, 331, 332, 671, 695, 719, 827, 913, 1310 |
| `scripts/test_layer2_news.js` | 9 | A | 9/0/0/0 | 6, 18, 21, 24, 30, 39, 40, 43, 44 |
| `scripts/test_market_context_snapshot.js` | 9 | C | 0/0/7/2 | 4, 47, 70, 76, 88, 91, 126, 127, 146 |
| `lib/ai/companyDeep.js` | 8 | C | 0/0/1/7 | 15, 31, 137, 178, 249, 269, 270, 276 |
| `lib/ai/earnings.js` | 8 | D | 0/0/0/8 | 381, 389, 413, 415, 416, 417, 738, 740 |
| `lib/marketTechJudgment.js` | 8 | C | 0/0/6/2 | 40, 42, 204, 208, 211, 213, 228, 395 |
| `lib/reviewService.js` | 8 | A | 2/0/2/4 | 16, 66, 259, 261, 263, 752, 856, 918 |
| `scripts/test_backup_model.js` | 8 | B | 0/1/5/2 | 3, 8, 42, 70, 73, 74, 75, 96 |
| `scripts/test_market_tech_settle.js` | 8 | C | 0/0/6/2 | 10, 12, 106, 114, 123, 127, 134, 200 |
| `scripts/test_model_policy.js` | 8 | B | 0/2/4/2 | 88, 91, 93, 105, 106, 109, 112, 173 |
| `scripts/test_rollback_48h.js` | 8 | A | 8/0/0/0 | 5, 17, 18, 20, 24, 28, 29, 33 |
| `lib/capitalFlow.js` | 7 | A | 2/0/0/5 | 911, 987, 990, 1020, 1071, 1089, 1696 |
| `lib/channelGateway.js` | 7 | C | 0/0/5/2 | 16, 82, 123, 127, 149, 192, 195 |
| `lib/deep/research.js` | 7 | C | 0/0/2/5 | 107, 192, 293, 466, 468, 494, 499 |
| `lib/fundamentalScore.js` | 7 | C | 0/0/4/3 | 16, 48, 88, 89, 90, 115, 317 |
| `lib/macroData.js` | 7 | C | 0/0/2/5 | 19, 443, 487, 657, 698, 752, 761 |
| `scripts/test_r48_macro_collision.js` | 7 | A | 5/0/2/0 | 9, 16, 54, 72, 109, 112, 113 |
| `scripts/test_store.js` | 7 | C | 0/0/4/3 | 3, 22, 24, 34, 35, 37, 39 |
| `scripts/test_value_trap.js` | 7 | B | 0/1/4/2 | 10, 179, 180, 199, 393, 465, 471 |
| `scripts/test_volume_consistency.js` | 7 | C | 0/0/6/1 | 325, 329, 496, 502, 503, 504, 510 |
| `lib/ai/config.js` | 6 | C | 0/0/2/4 | 17, 78, 120, 231, 271, 272 |
| `lib/ai/research.js` | 6 | C | 0/0/2/4 | 5, 47, 76, 117, 144, 173 |
| `lib/deep/yield.js` | 6 | B | 0/1/1/4 | 59, 108, 149, 183, 218, 225 |
| `lib/marketContext.js` | 6 | C | 0/0/3/3 | 43, 112, 131, 143, 144, 149 |
| `lib/sectorIdentity.js` | 6 | C | 0/0/3/3 | 19, 22, 135, 137, 323, 327 |
| `lib/valueTrap.js` | 6 | C | 0/0/4/2 | 9, 72, 169, 176, 196, 799 |
| `scripts/test_capital_flow_main_direction.js` | 6 | C | 0/0/4/2 | 9, 92, 106, 107, 108, 118 |
| `scripts/test_channel_gateway_degradation.js` | 6 | C | 0/0/5/1 | 51, 59, 62, 65, 69, 112 |
| `scripts/test_layer2_macro.js` | 6 | A | 6/0/0/0 | 6, 18, 39, 43, 45, 46 |
| `scripts/test_layer2_wire.js` | 6 | A | 5/0/0/1 | 15, 16, 17, 18, 20, 25 |
| `scripts/test_stock_review.js` | 6 | C | 0/0/5/1 | 109, 113, 517, 541, 548, 584 |
| `lib/fundIndustryMatrix.js` | 5 | B | 0/3/1/1 | 63, 80, 81, 82, 594 |
| `public/js/capitalCharts.js` | 5 | D | 0/0/0/5 | 396, 420, 703, 736, 1002 |
| `routes/capitalFlowRoutes.js` | 5 | A | 3/0/0/2 | 13, 34, 38, 57, 58 |
| `scripts/e2e_analysis_harness.js` | 5 | B | 0/1/0/4 | 14, 16, 43, 45, 52 |
| `scripts/test_capital_flow_mainnet_display.js` | 5 | C | 0/0/4/1 | 10, 59, 81, 83, 86 |
| `scripts/test_fallback_chain_e2e.js` | 5 | C | 0/0/1/4 | 2, 14, 20, 61, 187 |
| `scripts/test_health_panel.js` | 5 | B | 0/2/2/1 | 14, 94, 97, 203, 211 |
| `scripts/test_market_log_db.js` | 5 | C | 0/0/3/2 | 8, 92, 98, 118, 122 |
| `scripts/test_metric_analysis_vote.js` | 5 | B | 0/1/3/1 | 39, 44, 90, 91, 92 |
| `scripts/test_r31_sector_peer_source.js` | 5 | C | 0/0/2/3 | 4, 39, 71, 76, 118 |
| `scripts/test_run_record_e2e.js` | 5 | B | 0/5/0/0 | 62, 83, 84, 85, 90 |
| `lib/ai/augmentStock.js` | 4 | B | 0/1/1/2 | 3, 213, 250, 271 |
| `lib/ai/fallbackGuard.js` | 4 | D | 0/0/0/4 | 2, 8, 10, 17 |
| `lib/dedicatedFactor.js` | 4 | B | 0/2/1/1 | 60, 62, 63, 214 |
| `lib/feedIngest.js` | 4 | C | 0/0/1/3 | 69, 71, 186, 211 |
| `lib/incidentStore.js` | 4 | C | 0/0/3/1 | 6, 45, 59, 60 |
| `lib/industryAnalysis.js` | 4 | C | 0/0/2/2 | 9, 19, 22, 99 |
| `lib/longTermJudgment.js` | 4 | A | 2/0/2/0 | 26, 279, 412, 435 |
| `lib/marketTechnical.js` | 4 | C | 0/0/3/1 | 876, 878, 909, 910 |
| `lib/shareholderData.js` | 4 | D | 0/0/0/4 | 4, 279, 296, 462 |
| `lib/sinaIndustryIndex.js` | 4 | D | 0/0/0/4 | 2, 16, 82, 349 |
| `public/js/stockReviewUI.js` | 4 | C | 0/0/2/2 | 35, 75, 119, 242 |
| `public/js/storage.js` | 4 | D | 0/0/0/4 | 3, 14, 33, 42 |
| `scripts/r35_static_audit.js` | 4 | A | 1/0/3/0 | 122, 134, 189, 191 |
| `scripts/test_color_semantics.js` | 4 | C | 0/0/3/1 | 173, 194, 195, 258 |
| `scripts/test_mainfund_stable_source.js` | 4 | B | 0/1/1/2 | 6, 12, 75, 88 |
| `scripts/test_shadow_guard.js` | 4 | A | 2/0/0/2 | 2, 7, 83, 84 |
| `lib/deep/pipeline.js` | 3 | C | 0/0/2/1 | 221, 223, 324 |
| `lib/deep/shared.js` | 3 | C | 0/0/2/1 | 57, 58, 61 |
| `lib/feedHttp.js` | 3 | C | 0/0/3/0 | 23, 27, 28 |
| `lib/financeHistory.js` | 3 | C | 0/0/1/2 | 11, 89, 97 |
| `lib/sectorCapitalFlow.js` | 3 | C | 0/0/2/1 | 144, 206, 263 |
| `lib/sectorMarketCapHistory.js` | 3 | C | 0/0/3/0 | 83, 262, 293 |
| `lib/sentimentAccuracy.js` | 3 | D | 0/0/0/3 | 117, 163, 195 |
| `lib/valuation/wanrun002643.js` | 3 | C | 0/0/3/0 | 304, 314, 735 |
| `lib/webSearchMcp.js` | 3 | D | 0/0/0/3 | 29, 64, 371 |
| `public/js/etfFlowPage.js` | 3 | D | 0/0/0/3 | 136, 245, 344 |
| `public/js/notes.js` | 3 | D | 0/0/0/3 | 70, 194, 250 |
| `scripts/test_chart_range_cursor.js` | 3 | B | 0/1/2/0 | 251, 253, 254 |
| `scripts/test_consistency_audit.js` | 3 | C | 0/0/3/0 | 106, 110, 128 |
| `scripts/test_finance_history.js` | 3 | C | 0/0/2/1 | 8, 94, 121 |
| `scripts/test_incident_regressions.js` | 3 | C | 0/0/2/1 | 69, 74, 82 |
| `scripts/test_inv_investigation.js` | 3 | C | 0/0/2/1 | 78, 137, 140 |
| `scripts/test_llm_stream_fallback.js` | 3 | B | 0/1/1/1 | 24, 138, 150 |
| `scripts/test_model_switch_lock.js` | 3 | C | 0/0/2/1 | 8, 50, 61 |
| `scripts/test_p2_news_read_fix.js` | 3 | A | 2/0/1/0 | 16, 19, 58 |
| `scripts/test_switch_stock.js` | 3 | C | 0/0/2/1 | 173, 175, 321 |
| `scripts/test_volume_engine.js` | 3 | B | 0/1/1/1 | 10, 602, 622 |
| `lib/ai/cacheVersion.js` | 2 | C | 0/0/1/1 | 17, 25 |
| `lib/ai/capitalCardSummary.js` | 2 | D | 0/0/0/2 | 167, 187 |
| `lib/cnscraperAdapter.js` | 2 | D | 0/0/0/2 | 129, 132 |
| `lib/db.js` | 2 | C | 0/0/2/0 | 96, 173 |
| `lib/decisionFeed.js` | 2 | D | 0/0/0/2 | 11, 513 |
| `lib/deep/conclusion.js` | 2 | D | 0/0/0/2 | 26, 39 |
| `lib/marketLogDb.js` | 2 | D | 0/0/0/2 | 41, 108 |
| `lib/miaoxiangMacro.js` | 2 | D | 0/0/0/2 | 160, 168 |
| `lib/requestLogger.js` | 2 | D | 0/0/0/2 | 103, 156 |
| `lib/sectorCrowding.js` | 2 | D | 0/0/0/2 | 143, 278 |
| `lib/sectorFundFlowEmDc.js` | 2 | C | 0/0/1/1 | 61, 187 |
| `lib/swConstituents.js` | 2 | C | 0/0/2/0 | 464, 471 |
| `lib/usTreasury.js` | 2 | C | 0/0/2/0 | 176, 250 |
| `public/js/charts.js` | 2 | D | 0/0/0/2 | 8, 107 |
| `public/js/dailyReview.js` | 2 | C | 0/0/2/0 | 94, 261 |
| `public/js/docStore.js` | 2 | C | 0/0/2/0 | 306, 909 |
| `public/js/logicModel.js` | 2 | C | 0/0/2/0 | 69, 122 |
| `public/js/newStockDecision.js` | 2 | D | 0/0/0/2 | 21, 1137 |
| `scripts/analyze_factor_corr.js` | 2 | B | 0/1/0/1 | 365, 594 |
| `scripts/audit_judge_inputs.js` | 2 | B | 0/1/1/0 | 40, 166 |
| `scripts/e2e_boot_analysis.js` | 2 | B | 0/1/1/0 | 84, 94 |
| `scripts/e2e_boot_contract.js` | 2 | C | 0/0/2/0 | 36, 70 |
| `scripts/r39_settle_check.js` | 2 | C | 0/0/2/0 | 38, 40 |
| `scripts/r40_coverage.js` | 2 | C | 0/0/2/0 | 23, 25 |
| `scripts/restore_drill.js` | 2 | C | 0/0/1/1 | 3, 36 |
| `scripts/test_analysis_observability_e2e.js` | 2 | C | 0/0/1/1 | 10, 77 |
| `scripts/test_capital_card_summary.js` | 2 | B | 0/1/1/0 | 80, 83 |
| `scripts/test_daily_review.js` | 2 | C | 0/0/1/1 | 20, 24 |
| `scripts/test_decision_feed.js` | 2 | C | 0/0/1/1 | 464, 467 |
| `scripts/test_e2e_chains.js` | 2 | B | 0/1/1/0 | 420, 421 |
| `scripts/test_emotion_factor_audit.js` | 2 | B | 0/1/1/0 | 141, 158 |
| `scripts/test_etf_card_layout.js` | 2 | C | 0/0/1/1 | 176, 179 |
| `scripts/test_factor_corr_preserve.js` | 2 | C | 0/0/2/0 | 141, 165 |
| `scripts/test_huaan_sotp.js` | 2 | C | 0/0/1/1 | 36, 38 |
| `scripts/test_industry_policy_match.js` | 2 | C | 0/0/2/0 | 57, 61 |
| `scripts/test_market_emotion_volume_text.js` | 2 | C | 0/0/2/0 | 145, 146 |
| `scripts/test_note_attachments_tags.js` | 2 | C | 0/0/2/0 | 74, 80 |
| `scripts/test_r32_data_source.js` | 2 | B | 0/1/1/0 | 45, 82 |
| `scripts/test_r55_val_position.js` | 2 | D | 0/0/0/2 | 3, 72 |
| `scripts/test_r84_asof_caliber.js` | 2 | C | 0/0/1/1 | 29, 32 |
| `scripts/test_r93_tech_card_summary.js` | 2 | B | 0/1/1/0 | 104, 107 |
| `scripts/test_review_gen_e2e.js` | 2 | C | 0/0/1/1 | 203, 208 |
| `scripts/test_us_treasury.js` | 2 | B | 0/1/1/0 | 82, 106 |
| `scripts/test_valuation_sanxi.js` | 2 | C | 0/0/2/0 | 76, 85 |
| `scripts/test_volume_merge.js` | 2 | C | 0/0/2/0 | 45, 46 |
| `scripts/test_zone_resonance.js` | 2 | C | 0/0/2/0 | 72, 73 |
| `scripts/verify_capital_conclusion_13.js` | 2 | C | 0/0/2/0 | 208, 211 |
| `lib/ai/cache.js` | 1 | D | 0/0/0/1 | 62 |
| `lib/ai/techCardSummary.js` | 1 | D | 0/0/0/1 | 294 |
| `lib/announcementEvents.js` | 1 | D | 0/0/0/1 | 50 |
| `lib/brokerSectorTurnover.js` | 1 | D | 0/0/0/1 | 15 |
| `lib/capitalFlowLedger.js` | 1 | D | 0/0/0/1 | 11 |
| `lib/companyType.js` | 1 | D | 0/0/0/1 | 18 |
| `lib/conclusionMeta.js` | 1 | D | 0/0/0/1 | 30 |
| `lib/consistencyAudit.js` | 1 | D | 0/0/0/1 | 67 |
| `lib/deep/dividends.js` | 1 | D | 0/0/0/1 | 144 |
| `lib/deep/financials.js` | 1 | D | 0/0/0/1 | 156 |
| `lib/deepJobManager.js` | 1 | C | 0/0/1/0 | 125 |
| `lib/factStore.js` | 1 | D | 0/0/0/1 | 15 |
| `lib/hotTopicsWeekly/index.js` | 1 | C | 0/0/1/0 | 267 |
| `lib/indexConstituents.js` | 1 | D | 0/0/0/1 | 173 |
| `lib/industryProsperityAnalysis.js` | 1 | D | 0/0/0/1 | 263 |
| `lib/mainnetGapHeal.js` | 1 | D | 0/0/0/1 | 6 |
| `lib/miaoxiang.js` | 1 | D | 0/0/0/1 | 72 |
| `lib/newsSectorImpact.js` | 1 | C | 0/0/1/0 | 224 |
| `lib/priceActionHub.js` | 1 | D | 0/0/0/1 | 41 |
| `lib/reportSync.js` | 1 | D | 0/0/0/1 | 310 |
| `lib/reviewContext.js` | 1 | D | 0/0/0/1 | 205 |
| `lib/sectorRankHistory.js` | 1 | D | 0/0/0/1 | 150 |
| `lib/securitiesAnalysis.js` | 1 | D | 0/0/0/1 | 11 |
| `lib/sentiment.js` | 1 | D | 0/0/0/1 | 44 |
| `lib/stockSectorLevels.js` | 1 | D | 0/0/0/1 | 28 |
| `lib/thsDailyCache.js` | 1 | D | 0/0/0/1 | 51 |
| `lib/tradeCalendar.js` | 1 | D | 0/0/0/1 | 17 |
| `lib/valuation/changjiang000783.js` | 1 | B | 0/1/0/0 | 240 |
| `lib/zoneLevelsHint.js` | 1 | D | 0/0/0/1 | 7 |
| `lib/zoneMethods.js` | 1 | D | 0/0/0/1 | 68 |
| `public/accuracy.html` | 1 | C | 0/0/1/0 | 115 |
| `public/js/healthPanel.js` | 1 | D | 0/0/0/1 | 4 |
| `public/js/judgments.js` | 1 | D | 0/0/0/1 | 82 |
| `scripts/check_report_gap.js` | 1 | D | 0/0/0/1 | 15 |
| `scripts/hitrate_suggest.js` | 1 | D | 0/0/0/1 | 32 |
| `scripts/inventory_g2_caliber.js` | 1 | C | 0/0/1/0 | 89 |
| `scripts/r35_rotation_runner.js` | 1 | A | 1/0/0/0 | 82 |
| `scripts/r40_verify.js` | 1 | C | 0/0/1/0 | 55 |
| `scripts/test_ai_provider_switch.js` | 1 | D | 0/0/0/1 | 76 |
| `scripts/test_analysis_cache_e2e.js` | 1 | C | 0/0/1/0 | 92 |
| `scripts/test_aspects_budget.js` | 1 | C | 0/0/1/0 | 114 |
| `scripts/test_cache_bust_guard.js` | 1 | D | 0/0/0/1 | 9 |
| `scripts/test_cap_vol_ratio_chart.js` | 1 | C | 0/0/1/0 | 59 |
| `scripts/test_capital_flow_ledger.js` | 1 | C | 0/0/1/0 | 68 |
| `scripts/test_dashboard_ui_d.js` | 1 | C | 0/0/1/0 | 40 |
| `scripts/test_deep_degraded_guard.js` | 1 | B | 0/1/0/0 | 124 |
| `scripts/test_emotion_judgment_consistency.js` | 1 | C | 0/0/1/0 | 115 |
| `scripts/test_emotion_rectification.js` | 1 | C | 0/0/1/0 | 52 |
| `scripts/test_etf_cumulative_columns.js` | 1 | C | 0/0/1/0 | 67 |
| `scripts/test_health_metrics_e2e.js` | 1 | B | 0/1/0/0 | 119 |
| `scripts/test_home_rank_scroll.js` | 1 | C | 0/0/1/0 | 29 |
| `scripts/test_hot_news_multisource.js` | 1 | D | 0/0/0/1 | 5 |
| `scripts/test_index_sina_fallback.js` | 1 | D | 0/0/0/1 | 4 |
| `scripts/test_metric_analysis_order.js` | 1 | D | 0/0/0/1 | 7 |
| `scripts/test_metric_analysis.js` | 1 | C | 0/0/1/0 | 75 |
| `scripts/test_minute_chart.js` | 1 | D | 0/0/0/1 | 37 |
| `scripts/test_moneyflow_hosts.js` | 1 | D | 0/0/0/1 | 12 |
| `scripts/test_peg_data.js` | 1 | C | 0/0/1/0 | 52 |
| `scripts/test_platform_purity.js` | 1 | A | 1/0/0/0 | 5 |
| `scripts/test_position_trend_segment.js` | 1 | C | 0/0/1/0 | 116 |
| `scripts/test_r47_g2_rules.js` | 1 | C | 0/0/1/0 | 92 |
| `scripts/test_r50_page_g2_moved.js` | 1 | D | 0/0/0/1 | 1 |
| `scripts/test_r52_industry_analysis.js` | 1 | C | 0/0/1/0 | 201 |
| `scripts/test_r52_longterm_ready.js` | 1 | C | 0/0/1/0 | 71 |
| `scripts/test_r90_insurance_standards.js` | 1 | C | 0/0/1/0 | 140 |
| `scripts/test_schema_diff.js` | 1 | C | 0/0/1/0 | 31 |
| `scripts/test_search_quota_guard.js` | 1 | C | 0/0/1/0 | 129 |
| `scripts/test_sector_market_cap_fallback.js` | 1 | D | 0/0/0/1 | 5 |
| `scripts/test_stock_decision_rules.js` | 1 | D | 0/0/0/1 | 5 |
| `scripts/test_stock_log.js` | 1 | D | 0/0/0/1 | 27 |
| `scripts/test_ths_kline.js` | 1 | D | 0/0/0/1 | 13 |
| `scripts/test_valuation_wanrun.js` | 1 | C | 0/0/1/0 | 150 |

## 边界与后续

- 本报告只做盘点：**不删除、不修改**任何 fallback / 空 catch / 业务代码；本期无业务代码、判定逻辑、取数逻辑改动。
- 若后续要清理或合并 fallback：须从本报告按类别人工复核，另立条经评审 + 施工 + 验收，不得按关键词命中自动删代码。
- 合法 fallback 链（`lib/ai/fallbackGuard.js`、`lib/feedFallback.js`、`lib/capitalFlow.js` 等）本次保持不动；空 catch 守卫基线保持 210/0。
- 量具自排除：`scripts/governance_audit.js`、`scripts/test_governance_guard.js`、`scripts/governance_fallback_audit.js` 不计入本总账，避免新脚本自增命中。
