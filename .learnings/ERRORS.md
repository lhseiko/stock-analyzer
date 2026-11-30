# ERRORS.md — 命令/操作/集成失败记录（self-improving skill）

> 格式见 self-improving skill：ERR-YYYYMMDD-XXX + Summary/Error/Context/Suggested Fix/Metadata。
> 修复后把 Status 改 resolved 并补 Resolution 块。

## [ERR-20261020-001] sentiment_accuracy_weekend_basedate_stuck

**Logged**: 2026-10-20T03:50:00Z
**Priority**: high
**Status**: resolved（20261020a 三处修复完成，用户 2026-10-20 确认「按完整三步修复」）
**Area**: backend

### Summary
市场情绪提醒准确率台账（data/sentiment-accuracy/）出现「基准日落非交易日 → 记录永久卡在待结算」：2026-10-18（周日）留档的预测 baseDate=2026-10-18，上证指数日 K 无此日线，settleRecord 找不到基准日 K 线（baseIdx=-1）直接 return，任何重启/定时结算都无法结算，台账「已结算数」永久少于「已记录数」。用户 2026-10-20 截图报障「结算的数量比预测的数量少太大」。

### Error
```
rec: 2026-10-18 -> 2026-10-19 dir: 跌
hist bars: 321 | last 3 dates: 2026-10-16, 2026-10-19, 2026-10-20
has 10-18 bar: false | has 10-19 bar: true
after settleRecord: settled = false | actualDir = undefined
```

### Context
- 触发链：周日下午首页调 /api/sentiment-turning-point → buildHomeMarketEmotion → computeMarketEmotion 内 `rec.baselineDate = bars.length ? bars[bars.length-1].date : today`（marketEmotionModel.js:832）——本机东财/网络瞬时失败（logs 满屏 socket hang up）致 index bars 为空 → baselineDate 兜底为 today=2026-10-18（周日）→ server.js:942 以 `{ baseDate: emo.baselineDate }` 留档 → sentimentAccuracy 写 baseDate=2026-10-18、targetDate=nextTradingDay=2026-10-19。
- settleRecord（sentimentAccuracy.js:131）只有 targetDate 防呆（20261013f：目标日撞休市日则重算），**baseDate 侧无防呆**；`hist.findIndex(h => h.date === rec.baseDate)` 找不到周日线 → -1 → return rec，永久 pending。
- 佐证：marketEmotionModel 自己的 records.json 同日记录 baselineDate=2026-10-16（后一次成功调用 upsert 修正），证明周日数据基准确是上一个交易日 10-16；且 10-16 留档（已结算）与 10-18 留档预测目标同为 10-19、方向同为跌——10-18 记录是纯 bug 产物，无独立信息。
- 影响面：每个周末只要发生「页面访问 + 日线通道瞬时失败」就会复造一条卡死记录；当前台账 18 记录/15 结算/3 待结算，其中 10-18 为卡死，10-19（目标 10-20 今日交易中）与 10-20（目标 10-21 未来）为正常待结算。

### Suggested Fix（待用户确认后实施）
1. **结算侧防呆**（lib/sentimentAccuracy.js settleRecord）：baseDate 非交易日时回滚上一个交易日（`previousTradingDay`，cnTradingCalendar 已导出，sameDayJudgment:211 有 wrapper），与 targetDate 防呆对称；修后 settleAll 可自愈旧卡死记录。
2. **留档侧防呆**（lib/sentimentAccuracy.js recordDailyJudgment）：`meta.baseDate || localDate()` 之后，非交易日回滚 previousTradingDay——周末调用的数据基准本就是上个交易日，回滚后与既有留档幂等去重（prev.settled 早退），不再产生卡死记录。
3. **存量卡死记录**：建议删除 data/sentiment-accuracy/2026-10-18.json（与 10-16 记录同数据基准、同预测目标、同方向，属重复计数）；或保留待修复 1 自动补结算（会重复计一次未命中）。

### Resolution（20261020a 已实施）
1. 结算侧：`settleRecord` 基准日比对改走新增纯函数 `resolveBaseDate`（非交易日→previousTradingDay 回滚，空值透传）；不变量 `nextTradingDay(d)==nextTradingDay(previousTradingDay(d))` 由测试锁定，目标日不受影响。
2. 留档侧：`recordDailyJudgment` 同样回滚，并追加保护——**回滚而来的记录不得覆盖回滚目标日的既有留档**（实证 10-18 周日降级结论只剩融资余额单因子、indexValue 为 null，若允许覆盖会顶替 10-16 正常记录；原 Suggested Fix 的「幂等去重」仅防 settled 覆盖，此处加固）。
3. 存量：`data/sentiment-accuracy/2026-10-18.json` 已删除，台账回到 17 条。
- 验证：test_event_weight_sentiment_acc.js 新增 9 项防呆用例（resolveBaseDate 4 项 + 不变量 1 项 + 接线断言 1 项 + 留档功能实测 3 项，44/44 全绿）；全量回归 50/53（3 个在档旧失败零新增）；node 直调 settleRecord 复刻周日记录 `settled=true`（回滚 10-16 基准 3716.28 vs 10-19 目标 3730.92，+0.39% 震荡未命中）；磁盘台账 overdue=0。版本戳 APP_VERSION 20261020a + public 31 处。
- 附带发现（未修，用户批准另开一轮）：权重自学习「当前样本不足」文案与实际不符——priceVolume 旧 key 28 样本不参与学习（不在 BASE_WEIGHTS）、volumePrice 新 key 仅 3 样本、indexMomentum/margin 已到 W_MAX=30 → learnLog 恒空。

### Metadata
- Reproducible: yes（node -e 调 settleRecord 实证，见上；零网络可复现路径：构造 baseDate=周日的 rec）
- Related Files: lib/sentimentAccuracy.js, lib/marketEmotionModel.js, server.js, data/sentiment-accuracy/2026-10-18.json
- Tags: sentiment-accuracy, weekend-baseline, stuck-settlement, degrade-fallback
- Pattern-Key: backend.accuracy_ledger_nontrading_basedate
- Recurrence-Count: 1
- First-Seen: 2026-10-18
- Last-Seen: 2026-10-20

## [ERR-20261104-001] llm_temperature_unsupported_model

**Logged**: 2026-11-04T16:10:00+08:00
**Priority**: high
**Status**: resolved
**Area**: backend

### Summary
用户把联网模型换成 kimi-k3 后，所有 AI 功能（首页 AI 解读等）报 400：`InternalError.Algo.InvalidParameter: Parameter 'temperature'=0.3 is not supported for kimi-k3 model`。

### Error
```
<400> InternalError.Algo.InvalidParameter: Parameter 'temperature'=0.3 is not supported for kimi-k3 model.
```

### Context
- lib/ai/llm.js buildRequestBody 对所有模型硬编码 `temperature: 0.3`（阿里百炼 DashScope Kimi 系模型不接受采样温度参数）
- 既有 400 兜底（去掉 enable_search 重试）条件要求请求体带联网参数，本例无 → 错误直抛前端 alert

### Suggested Fix
① buildRequestBody 对 kimi 系模型（isNoTemperatureModel：名以 kimi- 开头）预判剔除 temperature；
② postLLM 能力自学习补第三分支：400 + temperature + not supported/InvalidParameter → 记忆 NO_TEMPERATURE_MODELS + 剔除重发（首见即记忆，进程内 Set）。

### Resolution
- **Resolved**: 2026-11-04T16:10:00+08:00
- **Notes**: 版本 20261104c；守卫 test_llm_stream_fallback 扩 §F（桩服务验证 400→剔除重发→记忆零请求浪费）；真实 E2E：kimi-k3 AI 解读 42.8s 返回完整内容。
- **通用教训**：LLM 网关「参数不兼容」类报错应统一走能力自学习层（stream/enable_search/temperature 三维度），新增硬编码参数前先确认目标模型白名单；**See Also**: 源码 lib/ai/llm.js 20260918b 注释块。

---

## [ERR-20261104-002] back_to_top_window_scroll

**Logged**: 2026-11-04T17:45:00+08:00
**Priority**: medium
**Status**: resolved
**Area**: frontend

### Summary
「回到顶部」按钮点击无反应：app.js 绑定 window.scrollTo({top:0})，但 Stock Analyzer 的 html/body 为 overflow:hidden（style.css 105 行），window 从不滚动，页面真正的内容滚动容器是 <main class="main-content">（overflow-y:auto）。

### Error
```
无 JS 报错——scrollTo 调用成功但作用于从不滚动的 window，用户感知为「点击后没有反应」
```

### Context
- 20261104f 新增 #backToTopBtn 绑定 window.scrollTo
- 页面布局：body flex（sidebar + .main-content），滚动发生在 .main-content

### Suggested Fix
滚动目标必须是实际 overflow-y:auto 的容器：document.querySelector('.main-content').scrollTo({top:0,behavior:'smooth'})，window.scrollTo 仅作容器缺失兜底。

### Resolution
- **Resolved**: 2026-11-04T17:48:00+08:00
- **Notes**: 20261104g 修复绑定目标；教训=**该布局下任何「滚到顶/滚到底/锚点定位」类功能都必须作用于 .main-content 而非 window**（同类排查点：shares 跳转、图表定位、锚点高亮等）

### Metadata
- Reproducible: yes
- Related Files: public/js/app.js, public/css/style.css
- Pattern-Key: frontend.scroll_container_not_window

---

## ERR-20261104-003
**Date**: 2026-11-04
**Severity**: medium
**Status**: resolved
**Area**: engine

### Symptom
威高血净 603014 专属估值模型 E2E：`POST /api/ai/valuation` 返回 200 但响应无 `weigao` 专属字段，服务日志出现「[AI 估值] 603014 已注入财报解读摘要（复用已检索数据，免重复上网）」——标的掉进通用 LLM 流程而非专属确定性分支。

### Root Cause
专属模型接线四处、只接了三处：`hasDedicatedValuation()` 闸门 / `conclusion.js` / `app.js` 均已接线并通过静态断言，但 `analyzeValuation()` 主体的**逐标的内联执行分支**遗漏——闸门函数只供前端判断免 API Key，不参与服务端执行分流。

### Resolution
- **Resolved**: 2026-11-04T19:40:00+08:00
- **Notes**: `lib/ai/valuation.js` 万润分支后补 weigao 内联分支（getQuote→run→return DEDICATED）；守卫新增第四处接线断言 + E2E 断言 `ver:'DEDICATED'`。修复后 804ms 确定性返回。教训归档 LRN-20261104-004（dedicated_model_four_point_wiring）。

### Metadata
- Reproducible: yes
- Related Files: lib/ai/valuation.js
- Pattern-Key: engine.dedicated_model_missing_inline_branch

---

## ERR-20261104-004
**Logged**: 2026-11-04T19:55:00+08:00
**Severity**: medium
**Status**: resolved
**Area**: frontend

### Summary
基金行业配置名单（homeRank.js）向下浏览时自动回弹到名单前面。

### Error
```
无报错——行为缺陷：分批更新期间（q.published && !q.done）每 3 秒轮询 →
render() 无条件 body.innerHTML 全量重建（状态条+KPI+20 行表格）→
浏览器滚动锚定 anchor 落在被销毁子树内失效 → .main-content 滚动位置回弹。
```

### Context
- 东财 2026Q3 分批披露期间轮询常开（每日 19:00 检查、批次跨日推进）
- 轮询中大多数轮次数据未变，重建纯属打断浏览
- 滚动容器=.main-content（20261104g 口径），列表非独立滚动容器

### Suggested Fix
已实施（20261104j）双保险：① dataSig 数据签名比对（未变轮次跳过重建）；② 重建时滚动锚定恢复（重建前记录 .fmr-table-wrap 相对视口 top，重建后差值校正回 .main-content.scrollTop）；手动刷新强制重建保留视觉反馈。

### Metadata
- Reproducible: yes
- Related Files: public/js/homeRank.js
- See Also: ERR-20261104-002（滚动容器=.main-content 同源教训）

---

## ERR-20261104-005
**Logged**: 2026-11-04T21:40:00+08:00
**Severity**: medium
**Status**: fixed
**Area**: data-caliber

### Summary
威高血净页右卡「指标分析」毛利率同比显示 41.47%（去年同期 43.89%），左卡毛利率显示 37.78%——用户报「毛利率的数据不一致」。

### Error
```
主值 cur = val('grossMarginTtm') → TTM 口径 37.78%
同比 yoy = samePeriodPair(zyzb,'XSMLL') → 报告期累计口径 41.47%/43.89%
环比 qoq = consecutivePair(zyzb,'XSMLL') → 累计口径 37.88%
同一张卡三套数字两个口径，note 口径解释句无法阻止用户误读为数据错误。
```

### Context
- computeTtmMetrics 是 TTM 单一权威源，但当时只产出本期值（+ROE 的 roePrev）
- ROE 同比已有 TTM 同口径范式（roeTtmPrev 优先）但毛利率/净利率未跟进
- 20261104b 增长口径切换只覆盖成长类指标，水平型比率指标未覆盖环比同口径

### Suggested Fix
已实施（20261104k）：computeTtmMetrics 抽 marginsOf helper 补三套 TTM 窗口（本期/去年同期/上一报告期），metricAnalysis 三指标（毛利率/净利率/ROE）同比+环比维度 TTM 同口径优先、累计回退；note 改「与左卡数值完全一致」。守卫 test_margin_caliber_rename.js（46 断言，含数值复算 + 端到端文案 + 哨兵回退）。

### Metadata
- Reproducible: yes
- Related Files: lib/stockData.js, lib/metricAnalysis.js
- See Also: LRN-20261104-006

---

## ERR-20261106-001
**Logged**: 2026-11-06T15:45:00+08:00
**Severity**: high
**Status**: fixed
**Area**: frontend

### Summary
20261106g 纯 CSS「对称化」把五步判定链的中文徽标压成竖排单字，用户截图判定「界面优化完全失败」。

### Error
```
用户截图「屏幕截图 2026-11-06 153824.png」（士兰微 600460）：
「运行状态 · 五步判定链」下方的「道氏结构 / ADX 强度 / 均线排列 / 箱体量化 /
量价健康度」被拆成逐字竖排的一列，5 行内容左边界错乱、整块判定链不可用。
对照 15:21 截图（g 版尚未加载）一切正常 → 崩坏由 g 版 CSS 引入。
```

### Context
- 真实 DOM 是 `public/js/app.js:2614-2615`：
  `<div class="ve-posj-chain-item"><span class="ve-rule-badge">${s.k}</span><span class="ve-posj-chain-text">${s.v}</span></div>`。
  `s.k` 来自 `lib/volumeEngine.js:1829-1833` 的 `_runState` steps，值是
  `① 道氏结构 / ② ADX 强度 / ③ 均线排列 / ④ 箱体量化 / ⑤ 量价健康度`——**中文标签，不是 28px 圆形数字徽标**。
- g 版按类名想当然，写 `.ve-posj-chain-item { display:grid; grid-template-columns: 28px minmax(0,1fr) }`，
  28px 只放得下一个汉字 → 中文逐字换行竖排。
- **验证是假阳性**：g 版用 Edge 无头渲染「复刻页」截图两轮，但复刻页里徽标用了短数字，
  与真实 DOM 不一致，所以两轮截图都没抓到 bug；守卫 `test_posj_symmetry.js` 只断言 CSS 字符串 /
  生效值，既没断言真实 DOM 的子元素内容，也没做含真实文案的浏览器渲染。
- 另一次生问题：守卫断言「旧字符串不存在」与「末尾覆盖块」设计自相矛盾，改了两次才通过，
  进一步说明只测 CSS 文本、不测真实渲染不可靠。

### Suggested Fix
已实施（20261106h）：整块撤销 g 版覆盖规则，恢复 20261105f-b 的 flex 基线；只保留三处零风险修正——
① `.ve-posj-chain` 去掉单侧 `margin-left:140px` 使左右边界与三步骤/警示/主判/参考表对齐；
② `.ve-posj-chain-item > .ve-rule-badge { flex:0 0 96px; white-space:nowrap }` 让 5 行文字起点统一，
   并永久防止中文标签被压窄（96px 足够容纳「⑤ 量价健康度」）；
③ 窄屏说明文字 `flex:1 1 100%` 独占整行，消除右侧裁切。
复刻页改用**与 app.js 一字不差的中文标签**，宽屏 1100px / 窄屏 420px 双视口截图逐张目检确认。

### Metadata
- Reproducible: yes
- Related Files: public/css/style.css, public/js/app.js, lib/volumeEngine.js, scripts/test_posj_symmetry.js
- See Also: LRN-20261106-003
- Pattern-Key: frontend.css_assume_dom_children_by_classname
- Recurrence-Count: 1
- First-Seen: 2026-11-06
- Last-Seen: 2026-11-06

---

## [ERR-20261109-001] akshare_import_pandas_dll_blocked

**Logged**: 2026-11-09T12:51:54+08:00
**Priority**: medium
**Status**: pending
**Area**: infra / tests

### Summary
在 Bash 工具里执行 `python -c "import akshare as ak; ..."` 失败：`pandas` 的 C 扩展 DLL 被「应用程序控制策略」拦截，无法 import。但 3005 服务能正常取到两融数据（卡片显示 22710 亿），说明服务进程使用的 Python/环境不受该策略影响 —— 是**工具沙箱环境问题，不是项目代码或数据源故障**。

### Error
```
ImportError: DLL load failed while importing offsets: 应用程序控制策略已阻止此文件。
  File "pandas/_libs/tslibs/conversion.pyx", line 1, in init pandas._libs.tslibs.conversion
（触发链：akshare.__init__ → pandas → pandas._libs.tslibs）
Python: C:\Users\16507\.workbuddy\binaries\python\versions\3.13.12\python.exe
```

### Context
- 目的：实证 akshare `macro_china_market_margin_sh/sz()` 是否返回「融券余额」列（FEAT-20261109-002 前置数据可用性核查）。
- 环境：WorkBuddy Bash 工具，非交互；`python` 解析到 WorkBuddy 自带 3.13.12。
- 服务侧：`lib/marketEmotionData.js::runScript()` 通过 `findPythonForScript()` 选解释器，子进程方式调用 `scripts/market_emotion.py`，线上正常。

### Suggested Fix
不必修环境。改用**两步纯文本/HTTP 实证**绕过：① 直接读 akshare 源码取列名定义（`macro_china.py:900-907 / 931-939`）；② 用 Node `https` 直连上游 `cdn.jin10.com/data_center/reports/fs_1.json` / `fs_2.json` 拉真实数值校验。两步都已成功，结论：融券余额列存在且数值可用（2026-11-05 沪深合计 288.11 亿）。
若将来确实需要在本工具内跑 Python 脚本，优先尝试服务侧解释器或让服务自身暴露诊断接口，不要在 Bash 里硬试。

### Update（2026-11-09 / 20261109a，已找到纯标准库绕过法）
本轮 FEAT-20261109-002 落地时需要**真正执行** `fetch_margin()` 的列解析逻辑，环境限制仍在，但已用不依赖 pandas 的方式完整实测：
- `ast.parse()` 读 `scripts/market_emotion.py`，提取 `fetch_margin` 内的两个嵌套函数 `_to_map` / `_series`，`compile` 后在注入 `to_float` 的命名空间里 `exec`；
- 用 `urllib.request` 直连 `cdn.jin10.com/data_center/reports/fs_1.json` / `fs_2.json`（沙箱允许），把 `values` 转成只有 `columns/iterrows/__len__` 的 stub DataFrame；
- 结果：融资 22709.8 亿 / 5日 −3.33% / 2026-11-05，融券 288.11 亿 / 5日 +2.08% / 2026-11-05；并验证误取「融资融券余额」列会得到 11992.4 亿（陷阱可观测）。
**结论**：pandas 被拦只影响 `import akshare`，不影响验证「本项目自己写的解析函数」。凡 Python 侧纯逻辑改动，优先用 ast 提取 + stub 依赖的方式做离线/半在线实测，不要因为环境报错就跳过验证。环境本身未修（服务端解释器正常，无需修）。

### Metadata
- Reproducible: yes
- Related Files: scripts/market_emotion.py, lib/marketEmotionData.js:201-214
- See Also: FEAT-20261109-002
- Pattern-Key: infra.sandbox_python_dll_policy

---

## [ERR-20261110-001] 龙虎榜 T+1 仍显「缺失」：取数时点早于盘后发布 + 一次性落盘无回补

**Logged**: 2026-11-10T11:49:18+08:00
**Priority**: high
**Status**: resolved（20261110a 已实施并通过 43 项守卫；用户裁决「晚间 + 次日双槽」并入每日复盘全量替换规格）
**Area**: backend

### Resolution（2026-11-10 12:50 实施）
用户后续给出「每日复盘全量替换」长文本规格，第三部分把修复方案固化为 15:35 formal / 20:30 补录 / 次日 15:35 兜底，替代了本条目里的方案 A（T+1 早间 08:30 全量重跑）。实际落地：
- `lib/reviewService.js` 新增 `backfillDragonTiger()` / `needsBackfill()` 与 `formal → complete` 状态机；补录只重抓当日龙虎榜（不重跑 13 源、不重算其余段落），只替换第八段与第十段，同一日期 complete 幂等唯一、接口抖动不降级。
- `lib/boardReviewData.js` 新增 `getLhbOnly()`（不写缓存、补录前 `clearCache()`）；`scripts/board_review_data.py` 新增 `--lhb-only` 且空结果 `ok` 保持 True 以便把诚实 note 送回 Node。
- `server.js` `REVIEW_SLOTS` 增加 20:30 补录槽；15:35 主跑前先检查昨日 `needsBackfill()`；`POST /api/review/backfill` 与 `task_type="dragon_tiger_update"` 两种触发入口。
- 误导性 note 已改为「龙虎榜为盘后延迟发布数据：当前时点尚未发布…标注『待晚间补录』」；输出层把 15:35 未发布与「数据缺失」分开标注。
- **反向实证**：`python scripts/board_review_data.py --date 20261109 --lhb-only` 返回 `lhb.ok=true, count=67`，证明 11-09 数据本就存在，只是 15:35 取早了。
- 守卫 `scripts/test_daily_review.js` 新增 [2b] 6 个状态机用例（formal / pending / completed / 幂等 / task_type 路由 / 不降级），43 项全过。

### Summary
每日复盘在收盘后 15:35 抓龙虎榜，而东财龙虎榜明细是**盘后晚间才发布**；取到空结果后被写进当天复盘快照并判定为「完整正式版」，此后**既无次日回补、也无按源重取**，导致第二天打开工作台龙虎榜仍停在「缺失」。不是接口故障、不是计算错误。

### Error
```
页面「数据源」表：龙虎榜模块 | 资金/龙虎榜模块 | 失败 | 缺失 | 数据时间=缺失
获取时间 2026-11-09T07:35:56.226Z（= 北京 15:35:56）
缺失原因：当日龙虎榜明细无数据（非交易日或接口不可用），本项标注「缺失」

落盘 data/reviews/2026-11-09.json：
generatedAt 2026-11-09T07:36:08.203Z（= 北京 15:36:08）
completeness.score=94, limited=false, missing=[{key:'dragonTiger', reason:'当日龙虎榜明细无数据…'}]
```

### Context
- 用户报障原话：「龙虎榜数据是当天晚上才更新，但是到了第二天工作台还没有数据，应该是获取数据的机制出现问题。」
- **决定性对照实验**（2026-11-10 上午用工作台 Python `akshare 1.18.94` 实测）：
  - `stock_lhb_detail_em(start_date='20261109', end_date='20261109')` → **67 行**
  - `stock_lhb_detail_em(start_date='20261106', end_date='20261106')` → 79 行
  - 即 11-09 数据已正常发布、接口可用。
- **历史复盘对照**：`data/reviews/2026-11-06.json`（generatedAt 2026-11-08 16:45，隔日生成）dragonTiger=`ok`、完整度 100；`2026-11-09.json`（当天 15:36 生成）dragonTiger=`failed`、94。同一套代码，仅生成时刻不同 → 排除接口/算法故障，坐实「时点」问题。
- 完整机制链（四段，缺一不可）：
  1. `server.js:2510-2514` `REVIEW_SLOTS` = 15:35 主跑 + 15:40/45/50 补跑，**是唯一自动取数窗口**，且只传 `date: today`。
  2. `scripts/board_review_data.py:679` `ak.stock_lhb_detail_em(start_date=d, end_date=d)` 只查复盘日当天；15:35 尚未发布 → 空 → `:282` `build_lhb` 返回 `ok:false` + 误导性 note「非交易日或接口不可用」（真实原因是「尚未发布」）。
  3. `lib/reviewService.js:186` `block.ok === false` → throw → `collect` 标 `status:'failed'`；`runReview` 15:36 把整份快照 `writeReviewSync` 落盘（94 分 / limited:false）。
  4. `server.js:2545-2552` 补跑判定 `completeness.score >= 90 && !limited` → **94 ≥ 90 直接跳过三个补跑槽**；即便跑，15:50 数据仍未发布。`getToday()/getByDate()` 纯读盘不重取；全代码库无按历史日期的 review 回补（grep `backfill|回补|T+1` 只命中板块拥挤度/ETF/分红，均非复盘）。
- 次要因素：`lib/boardReviewData.js:23` `CACHE_TTL=10min` 只影响同进程内复用，不是跨天主因。
- 违反项目三条底层规则之「数据最新性（按类型 TTL + 交易日感知 + 过期标注）」：龙虎榜属**盘后延迟发布型**数据源，却与涨停池共用 15:35 单一窗口；跨天后旧快照未标注「龙虎榜未在发布窗口内取到」。

### Suggested Fix
待用户确认后实施，勿擅改既有代码（用户铁律：修既有代码前必须核实）：
- **方案 A（推荐，隔离/新增机制）**：新增 T+1 早间回补槽（如次日 08:30），扫前一交易日已落盘且 `dragonTiger.status==='failed'` 的复盘，仅对缺失源重取后走 `runReview` 修订版逻辑生成 v2。94→100 为升分，符合现有「不得用更差数据覆盖」保护（`reviewService.js:902-906`）。
- 方案 B：把龙虎榜主跑后移到晚间 19:30 单独一次；会改变整份复盘生成时刻，影响面大。
- 方案 C：路由层懒回补 —— 读档发现 `failed` 且已过发布窗口时按日期触发重取。
- 方案 D：仅修正 note 文案与过期标注（诚实性），不解决数据缺失。
- 无论选哪个，须把 note 从「非交易日或接口不可用」改为「盘后数据尚未发布」，并给龙虎榜单独的类型 TTL / 就绪时刻。

### Metadata
- Reproducible: yes（每个交易日 15:35 必现）
- Related Files: server.js:2510-2562, lib/reviewService.js:117-133/182-191/794-805/846-905/1012-1030, lib/boardReviewData.js:23-106, scripts/board_review_data.py:272-283/655-702, data/reviews/2026-11-09.json
- See Also: LRN-20261110-001
- Tags: 盘后延迟发布, 取数时点, 一次性落盘, 无回补, 补跑阈值, 数据最新性, 按类型TTL, 诚实标注
- Pattern-Key: data.late_publish_source_needs_t1_backfill
- Recurrence-Count: 1
- First-Seen: 2026-11-10
- Last-Seen: 2026-11-10

---
## [ERR-20261110-001] stockReview LLM 超时降级

**Logged**: 2026-11-10T21:45:00+08:00
**Priority**: high
**Status**: resolved
**Area**: backend

### Summary
个股每日复盘首次实测 LLM 180s 超时，降级为数据快照。

### Error
```
AI 生成暂不可用（LLM 调用失败：大模型请求超时（180000ms 无响应））
```

### Context
- 首版 Context 含 quoteHub.analysis/shortTerm 序列统计 + capital recent10Flow，体积偏大
- 每日复盘同链路（reviewLlm.js）实测大 Context 会逼近 240s，已用 300s

### Suggested Fix（已实施）
Context 瘦身（hub 只留 latest 五要素；recent10Flow→recent5Flow 且只留 date+mainNet亿；news 12→10）→ 实测 Context ≈3.2KB；TIMEOUT_MS 180s→300s 对齐每日复盘。

### Resolution
- **Resolved**: 2026-11-10T21:50:00+08:00
- **Notes**: test_stock_review.js 46/46；套件复跑 129/130

---

## [ERR-20261110-002] stockReview 数据单位/字段名三连错（快照表格数值错误）

**Logged**: 2026-11-10T21:45:00+08:00
**Priority**: high
**Status**: resolved
**Area**: backend

### Summary
首版快照：成交额显示 raw 元（269790000 误标「亿」）、换手率「-」（字段名错）、前日成交额「-」（通道选错）。

### Error
```
换手率/成交额(亿) → "- / 269790000"；前一交易日成交额(亿) → "-"
```

### Context
- 实时行情（qt.gtimg.cn）字段实为 `turnover`（换手率%），不是 turnoverRate；`amount` 单位是**元**
- `getHistory()` tencent 通道的 bar **没有 amount/turnover 字段**；含成交额的历史通道是 `fetchEastmoneyHistory`（bar = {date,open,close,high,low,volume,amount(元),turnover(%)}）

### Suggested Fix（已实施）
amount/1e8 转亿；换手率改读 q.turnover；前日成交额/换手率改从 fetchEastmoneyHistory(symbol,6) 取 date<今日 的最近一根。

### Resolution
- **Resolved**: 2026-11-10T21:50:00+08:00
- **Notes**: 运行时实测 000783：amountYi=2.7、prev={2.55, 0.66%}

---

## [ERR-20261110-003] 快照 [object Object] 与板块 raw JSON dump

**Logged**: 2026-11-10T21:45:00+08:00
**Priority**: medium
**Status**: resolved
**Area**: backend

### Summary
资金摘要渲染出 "[object Object]"；板块联动整包 JSON 倾倒（含 ok:false 全 null 字段）。

### Error
```
资金摘要 → [object Object]
板块联动 → {"source":"东方财富涨跌停池 + 同花顺行业板块","ok":false,"industryName":null,...}
```

### Context
- analyzeCapitalFlow 的 moneyFlow.summary 是**双层嵌套** { summary:{'5d':{mainNet,direction,...}}, recent5:[...] }
- getSectorLimitStats 行业识别失败时不 throw，而是返回 ok:false + 全 null 字段

### Suggested Fix（已实施）
代码拆双层取 '5d'/'10d'/'20d' mainNet+direction 拼可读字符串（注意 direction 已含「净」字，勿再拼接）；sector 判 ok:false → `{missing:true, note}`，快照按字段渲染绝不 JSON.stringify 整包。

### Resolution
- **Resolved**: 2026-11-10T21:55:00+08:00
- **Notes**: 实测 "5日主力净流出 0.69 亿；10日…；20日…"；守卫新增 4 条回归断言（无 [object Object]/无 {" dump/亿单位/换手率%）

## [ERR-20261116-001] market_emotion_all_factors_zero_on_startup

**Logged**: 2026-11-16T11:15:00+08:00
**Priority**: high
**Status**: pending
**Area**: backend

### Summary
服务启动初期（约 11:03 截图）10 个情绪因子全部「降级归零并按比例分摊」，用户感知为「数据大量缺失」；约 5 分钟后实测已自愈（0 降级、有效权重 64.65%）。

### Error
```
截图 11:03:58：全部因子 净权重 0.00% / 权重 0.00%、「无可用数据」；
量价：上证/深证日线不足 21 根；宽度：涨跌家数缺失；两融/主力资金缺失；
避险：汇率/国债缺失；警告含 mainFund: RuntimeError: curl exit=56
```

### Context
- 服务 10:59 由 Stock Analyzer.lnk 重启（/api/health version=20261115e, uptime=535s@11:08）
- 根因方向：启动初期多个外部数据源瞬断（东财 curl 56 / 乐咕 / 汇率 / 国债 / 腾讯行情），
  且模型对原始行情日线**无本地落盘回退**——实时拉不到即归零，无「沿用上一交易日行情」路径
- 与「今日未收盘」无关：未收盘只影响 ETF/热度/两融/主力的 T-1 定稿口径（正常也不归零，只标滞后）；
  盘中日线接口本就含 300+ 根历史 K 线，「不足 21 根」只能是请求失败
- 已持久化且实测完好：records.json（59 条含 11-13）、snapshots.json、limit_pool_daily 15 行、
  data/reviews/2026-11-13.json、ETF 兜底缓存、MSI 热度序列
- 未持久化：原始行情日线 / 当日资金流 / 涨跌家数 / 汇率 / 国债

### Suggested Fix
候选方向（需用户确认后另出任务卡，未擅自改）：
1) 行情日线本地缓存：当日实时失败时沿用最近交易日收盘序列（原则 A）；
2) 降级策略改为「沿用最近一次成功计算结果 + 如实标注」，替代直接归零；
3) 启动后首次情绪计算增加预热重试（数据源就绪前不落归零结论）。

### Metadata
- Reproducible: intermittent（启动初期网络瞬断窗口）
- Related Files: lib/marketEmotionModel.js, server.js
- Tags: 数据源瞬断, 归零策略, 回退缺口

---

## [ERR-20261117-001] goodwill_tdz_before_first_use

**Logged**: 2026-11-17T11:47:32+08:00
**Priority**: high
**Status**: resolved
**Area**: backend

### Summary
商誉快照变量声明晚于首次使用，导致 /api/analysis 运行时 TDZ ReferenceError。

### Error
```
ReferenceError: Cannot access 'goodwill' before initialization
Analysis error: ReferenceError: Cannot access 'goodwill' before initialization
```
全量 `--quick` 中 4 个分析 E2E 守卫同时失败（A/B/C/D/health 组）。

### Context
- 任务卡 #018 接线时，把 `let goodwill = null` 与取数块放在营运利润/NBV 之后，但 `fundamentalAnalysis(..., { goodwill })` 与 `evaluateSignals(..., { goodwill })` 在其之前执行。
- `let` 声明存在暂时性死区；静态 `node --check` 通过，只有真实路由运行才暴露。

### Suggested Fix
所有下游共用的新入参，声明+赋值必须前移到第一个消费者之前；并用 E2E 路由实跑覆盖，而非只靠语法检查/静态守卫。

### Metadata
- Reproducible: yes
- Related Files: server.js
- Tags: TDZ, 声明顺序, E2E 必测

### Resolution
- **Resolved**: 2026-11-17T11:47:32+08:00
- **Notes**: 取数块前移至评分/信号之前；四个 E2E 守卫复跑全绿；全量 `--quick` 146/146。

---
## [ERR-20261117-001] frontend_runtime_reference_error

**Logged**: 2026-11-17T17:15:00+08:00
**Priority**: high
**Status**: resolved
**Area**: frontend

### Summary
任务卡 #022（20261117e）在 app.js 的 renderVolumeEngine 中误引用了 renderVolumePrice 的局部变量 vp，运行时抛 ReferenceError，导致资金量能页「量能分析」模块正文整块空白。

### Error
```
ReferenceError: vp is not defined
```

### Context
- 新增 20日均量比 卡时，两处渲染路径（主路径 vpHtml / 引擎路径 renderVolumeEngine）同步加卡；
- 引擎路径函数签名是 renderVolumeEngine(data)，量价数据在 data.volumeIndicators.volumePrice，函数内并无 vp 变量；
- 静态守卫（node --check + 字符串断言）全部通过，因为语法合法、字符串存在——只有真执行才暴露。

### Suggested Fix
已修复：引擎路径改为 data.volumeIndicators.volumePrice.unified.ratio20 优先 + series.ratio20Series 末值回退（20261117f）。

### Resolution
- **Resolved**: 2026-11-17T17:15:00+08:00
- **Notes**: 守卫 test_volume_20day_avg_ratio.js 新增第 7 节：从 app.js 提取 renderVolumeEngine 方法体、以真实 payload 沙箱实跑，断言不抛错且输出含新卡/真实值/配对面板。静态断言永远抓不到运行时 ReferenceError——渲染函数改动必须实跑验证。

---

## [ERR-20261127-001] sector_limit_stats_akshare_module_missing

**Logged**: 2026-11-27T15:56:00+08:00
**Priority**: high
**Status**: wont_fix
**Area**: backend

### Summary
个股复盘「板块涨停/跌停/成分股家数统计暂不可用」——根因是板块统计脚本运行环境缺 `akshare` 模块，涨跌停池五天全部获取失败。

### Error
```
[sector_limit] 涨跌停池获取失败 20261127: No module named 'akshare'
... (20261126~20261123 同样失败)
{"source":"东方财富涨跌停池 + 同花顺行业板块","date":"2026-11-27","ok":false,
 "industryName":"证券","limitUp":null,"limitDown":null,"total":null,
 "note":"涨跌停池数据不可用，板块涨跌停占比按中性处理"}
```

### Context
- `lib/sectorLimitStats.js` 用 `findPythonForScript()` 找到 `C:/Users/16507/.workbuddy/binaries/python/envs/default/Scripts/python.exe`；
- 直接执行 `python scripts/sector_limit_stats.py --symbol 600909 --name 华安证券 --industry 证券` 复现，脚本依赖 `akshare`；
- 该环境无 `akshare`，脚本按设计降级返回 `ok:false` + 全 null；
- 上层 `lib/stockReview.js:330` 捕获后转 `sector.missing=true`，提示词 `stock-review-system.md:40` 要求此时写中文行业 +「统计暂不可用」，即截图中的表现。

### Suggested Fix
1. 给该 Python 环境安装 akshare（注意 ERR-20261109-001：Bash 沙箱内 pandas DLL 被拦，但服务进程用另一环境可正常工作——需确认服务实际用的解释器与 `findPythonForScript()` 是否同一个）；
2. 或给 `sector_limit_stats.py` 增加无 akshare 时的 HTTP 直连降级（复用项目内已有的东财涨跌停池抓取路径），避免完全依赖 Python 包；
3. 短期：在个股复盘卡片明确标注「板块统计缺 akshare 环境」而非笼统「暂不可用」，便于定位。

### Metadata
- Reproducible: yes
- Related Files: lib/sectorLimitStats.js, scripts/sector_limit_stats.py, lib/stockReview.js:330, prompts/stock-review-system.md:40
- See Also: ERR-20261109-001

### Resolution
- **Resolved**: 2026-11-27T21:40:00+08:00
- **Notes**: 误判——沙箱拦截造成假象；无沙箱实测数据链路完整(ok=true)，非真实缺陷。见 ERR-20261127-003。（akshare/pandas 环境问题）, ERR-20261110-003（板块 ok:false 降级处理）

---

## [ERR-20261127-002] market_linkage_computed_but_never_persisted

**Logged**: 2026-11-27T16:08:00+08:00
**Priority**: critical
**Status**: pending
**Area**: backend

### Summary
用户反映「这两天建立的大盘↔个股涨跌归因联动机制完全消失」。实查：判定逻辑完整、测试全绿、提示词已接线、大盘快照已落盘，但 **生成的个股复盘记录从不保存 marketLinkage 字段**——机制算了却没落盘，等于对外不可见。

### Error
```
data/stock-reviews/600909/2026-11-27.json 字段：
schemaVersion,symbol,name,date,createdAt,poolEntry,poolDate,resolve,
giveupStreak,historical,dataGaps,marks,llm,markdown
→ 无 marketLinkage
11-26 起 20 份新复盘，带 marketLinkage 的 0 份
```

### Context
- `buildContext()` 在 stockReview.js:975-985 正确计算 `marketLinkage`，放入返回 Context 传给 `llmGenerate(context)`；
- `prompts/stock-review-system.md:25-28` 已要求模型按 introduce/type 写归因（引入/弱化/同步优先归因环境/逆势说明）；
- 大盘复盘 `data/reviews/2026-11-27.json` 的 `snapshot.marketSnapshot` 存在（indexChangePct=3.73、upRatio=0.965、regime=bigUp），读得到；
- **漏网点**：`lib/stockReview.js:1306-1325` 的落盘 `rec` 对象没有把 `context.marketLinkage` 写进去（旁边 poolEntry/poolDate 都写了）。结果：LLM 当次可能按提示词写了归因正文，但记录里没有判定明细，前端 stockReviewUI.js 也无展示位。
- 测试 test_market_linkage.js 47/0、test_market_snapshot.js 27/0 只验纯函数/快照读取/字段存在，**没有任何一条断言「落盘记录含 marketLinkage」**，所以绿灯掩盖了断裂。

### Suggested Fix
1. `rec` 对象增加 `marketLinkage: context.marketLinkage || null`；
2. 因给每条记录新增字段，按用户项目铁律同步升 `SCHEMA_VERSION`（stock-review-20261111d → 新版本），但注意历史复盘不回填；
3. 补一条测试：新建复盘记录必须含 marketLinkage 且 introduce/type 与快照一致；
4. 前端 stockReviewUI.js 可选加归因展示 chip（需用户裁决是否要）。

### Metadata
- Reproducible: yes
- Related Files: lib/stockReview.js:975-985,1306-1325, prompts/stock-review-system.md:25-28, scripts/test_market_linkage.js, data/stock-reviews/600909/2026-11-27.json
- See Also: ERR-20261127-001

---

## [ERR-20261127-003] sector_limit_false_alarm_sandbox_intercept

**Logged**: 2026-11-27T21:40:00+08:00
**Priority**: medium
**Status**: resolved
**Area**: infra

### Summary
ERR-20261127-001「板块涨跌停统计暂不可用」是误判——根因不是缺 akshare，也不是接口故障，是**我诊断时用的工具沙箱拦截了 q.10jqka.com.cn**，把沙箱假象当成了真实服务的网络环境。

### Error
沙箱内实测：`No module named 'akshare'`（用错 python）+ `q.10jqka.com.cn:80 被拦截`；据此判定数据源不可用。
无沙箱复测：`stock_board_industry_summary_ths()` 正常返回 HTTP 200 / 63KB；脚本 `ok=true`，半导体涨停 64 / 跌停 0 / 总数 190 / signal=1.0；Node 侧真实调用链也 `ok=true`。

### Context
- 工具沙箱对 q.10jqka.com.cn 有拦截规则；实际服务进程无沙箱，不受影响。
- akshare 1.18.94 已装在 WorkBuddy 默认 Python 环境，`findPythonForScript` 候选第一项即命中。
- 三级证据：域名连通性 → 脚本直跑 → Node 调用链，全部通过。

### Suggested Fix
诊断"数据源不可用"时必须区分「工具沙箱环境」与「真实服务进程环境」：先用无沙箱模式复测，再下结论。不要基于沙箱失败判定线上数据源故障。ERR-20261127-001 标记 wont_fix（非真实缺陷）。

### Metadata
- Reproducible: no（仅沙箱内复现）
- Related Files: scripts/sector_limit_stats.py, lib/stockLimitStats.js, lib/stockData.js
- See Also: ERR-20261127-001

## [ERR-20261129-001] gubaEm_anti_scraping_challenge_8days

**Logged**: 2026-11-29T11:58:00+08:00
**Priority**: low
**Status**: wont_fix
**Area**: infra

### Summary
板块舆情热度周榜告警「数据源连续异常：gubaEm（连续 8 天，当前 error）」——是东财股吧真实反爬（身份核实页），外部风控，代码层无法根治；系统已按设计降级，同花顺单源承担社区数据，属预期行为非故障。

### Error
`https://guba.eastmoney.com/list,bk1036.html` 无沙箱实测：HTTP 200 但 `<title>身份核实</title>`、含 captcha、无 article_list → `is_challenge()` 命中 → collect_guba_em 熔断 status=challenge → 台账 gubaEm 连续 8 天失败（11-21 blocked + 11-22~29 error）→ 前端 health 告警。

### Context
- 与 ERR-20261127-003（沙箱假象）不同：这次无沙箱复测仍失败，是真实反爬，不是误判。
- 代码已内建止损：emFailStreakMax=3 单次熔断、emDailyBlock=true 当日跳过重采、em_blocked_date.txt=2026-11-29、社区双源 guba(同花顺) ok 承担数据、前端如实标注「已降级不代表当日无数据」。
- 告警阈值 3 天（sourceHealth.js DEFAULT_FAIL_STREAK_ALERT），台账实际 streak=8，告警正确触发。

### Suggested Fix
不改代码。这是外部反爬 + 系统按设计降级，告警如实告知用户即为正确行为。若要恢复 gubaEm，需更新 em_cookies.txt 有效登录态（治标，反爬仍会复发）或更换数据源（需另出任务卡）。

### Metadata
- Reproducible: yes（无沙箱稳定复现）
- Related Files: scripts/hot_topics_collect.py, lib/hotTopicsWeekly/sourceHealth.js, data/hotTopics/source-health.json, data/hotTopics/em_blocked_date.txt
- See Also: ERR-20261127-003（对照：那次是沙箱假象，这次是真反爬）

## [ERR-20261129-002] peg_guard_regex_multiline

**Logged**: 2026-11-29T15:37:55+08:00
**Priority**: low
**Status**: resolved
**Area**: tests

### Summary
新建 `scripts/test_peg_data.js` 首跑 23 通过 / 3 失败，原因是守卫按单行正则读取跨多行的前端 PEG 行，以及 `persistPeg` 正则被嵌套括号截断，并非业务代码缺陷。

### Error
```
首跑：23 通过 / 3 失败（PEG 行跨行未取全、persistPeg 正则截断）
修复后：26 通过 / 0 失败
```

### Context
- `public/js/app.js` 的 PEG 行包含三元表达式和模板字符串，跨多行；守卫只读一行导致口径提示断言误判。
- `persistPeg(...)` 调用内层有括号，单行正则的 `\)` 提前匹配到内层右括号。

### Suggested Fix
守卫读源码时按「数组元素块」拼接多行内容；`persistPeg` 改为更宽的 `[\s\S]*?` 非贪婪块匹配，避免嵌套括号截断。已实施并复跑 26/0。

### Metadata
- Reproducible: yes（修复前稳定失败）
- Related Files: scripts/test_peg_data.js, public/js/app.js
- See Also: LRN-20261129-005

---

## [ERR-20261129-003] linkage_guard_today_cutoff

**Logged**: 2026-11-29T15:42:00+08:00
**Priority**: medium
**Status**: resolved
**Area**: tests

### Summary
全量测试 187/188，唯一失败是 `test_market_linkage.js` 的历史零回填断言：`dateStr < today` 把 #059 上线当日（2026-11-27）正常生成的 13 份带 `marketLinkage` 复盘误判为「历史回填」。

### Error
```
✗ 历史 146 份个股复盘零回填 marketLinkage 字段
现象快照：data/test-scenes/scene-2026-11-29T07-41-14-882Z/index.json
```

### Context
- 先查失败现场，再单跑守卫；落盘探针确认「带字段 13 份全部为 2026-11-27，上线前 133 份零字段」，业务数据无异常。
- 守卫用 `sr.todayStr()`（11-29）切分，导致 11-27 新生成记录随时间推移被划入「历史」，属守卫设计缺陷，不是 #059 回归。

### Suggested Fix
时间切分点改为功能上线日常量 `LINKAGE_LAUNCH_DATE = '2026-11-27'`：上线前必须零字段，上线后带字段为预期。已实施，单跑 50/0。

### Metadata
- Reproducible: yes（11-29 起稳定失败）
- Related Files: scripts/test_market_linkage.js
- See Also: LRN-20261129-006

---

## [ERR-20261129-004] peg_metadata_only_in_legacy_path

**Logged**: 2026-11-29T15:52:00+08:00
**Priority**: medium
**Status**: resolved
**Area**: backend

### Summary
PEG 口径字段只加在 `legacyFundamentalAnalysis()` 兜底路径，线上正常走 `computeFundamentalScore()` 新引擎，`/api/analysis` 拿不到 `pegDate/pegSource/pegPeTtm`，前端悬停只能显示「取数日 —」。

### Error
```
在线实测 /api/analysis/600460：
quote.fundamentals.peg=1.0604 / pegDate=2026-11-27 / pegPeTtm=63.597 均有；
fundamental.metrics 只有 peg=1.0604，三个口径字段缺失。
```

### Context
- `fundamentalAnalysis()` 正常路径委托 `lib/fundamentalScore.js::computeFundamentalScore()`，legacy 函数仅异常兜底；初版改动只落在 legacy，静态守卫也只扫到 legacy 文本，因此 27/0 全绿却线上缺字段。
- 修复点放在两条路径的共同出口 `fundamentalAnalysis()`：取 `quote.fundamentals` 的三个口径字段写入 `result.metrics`，并调用 `persistPeg()`；`peg`/`pe` 数值本身不动。

### Suggested Fix
改动「分析/评分」类字段时，先定位正常生产路径与兜底路径的共同出口；在出口统一透出，并补一条「新引擎正常路径同样透出」的守卫。已实施，守卫 27/0，在线 API 三字段齐全。

### Metadata
- Reproducible: yes
- Related Files: lib/analysis.js, lib/fundamentalScore.js, scripts/test_peg_data.js, public/js/app.js
- See Also: LRN-20261129-007

---

## [ERR-20261129-005] swallow_guard_empty_catch_increase

**Logged**: 2026-11-29T16:16:00+08:00
**Priority**: medium
**Status**: resolved
**Area**: tests | backend

### Summary
任务卡 #062 全量回归 188/189，唯一失败是 `test_swallow_catch_guard`：空 catch 总数从基线 140 增到 144。根因是新增调度/采集代码里存在空 catch，且扫描位置变化后 `rotateLogIfLarge` 里原有的 4 处空 catch 也被计入。

### Error
```
✗ 空 catch 总数增加（+4），疑似新增静默吞错
[扫描] 空 catch 共 144 处（路由处理内 4 处）
```

### Context
- `lib/financeHistory.js` 3 处 catch 虽非「空体」但先改为记录 `lastError` 并导出 `getLastError()`，保证读库/读清单失败可追踪；测试文件 finally 清理失败改为显式报错并置 `exitCode=1`。
- `server.js` 财务调度探测 catch 改为写 `lastFinanceProbeError`；`rotateLogIfLarge` 里 4 处原来被扫描跳过的空 catch 补上 `console.error`，不抬高基线。
- 未改业务数据流；只是把静默吞错改为显式记录。

### Suggested Fix
空 catch 守卫失败时先定位具体 catch 块并补真实处理/日志，禁止通过抬高基线绕过；新增 lib/server 代码一律不用 `{ /* ignore */ }` 形式。复跑 140 ≤ 140、2/0。

### Metadata
- Reproducible: yes
- Related Files: lib/financeHistory.js, server.js, scripts/test_finance_history.js, docs/swallow-catch-manifest.md
- See Also: LRN-20261129-010

---
