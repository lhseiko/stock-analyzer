# Learnings — Stock Analyzer

> 由 self-improvement 流程维护。格式：LRN-YYYYMMDD-XXX。
> **瘦身口径（2026-11-10）**：本文件是**索引**（每行：ID / 日期 / 状态 / 摘要首句），全部条目逐字全文在 `archive/LEARNINGS-full-20261110.md`，需要细节时按 ID 检索归档。
> 新条目只写精简版（Summary + ≤6 行 Details + Suggested Action + Metadata）；每月归档一次，主文件永远保持可全读。
> 技能提炼只在用户明确说「沉淀成技能」时才做，不自动提炼。

---

## 索引摘要（非任务清单；任务台账以 dialogue/INDEX.md 为准）

> 状态说明：本文件是经验库，pending / candidate / active 等仅表示经验条目复盘状态，不代表工作台任务待办；以下旧条目已按修复记录对账归档。

- **LRN-20261124-002**（2026-11-24 · resolved）用户纠正：截图红框真正的问题是「换手率样本仅249天」恒定出现，不是我上轮修的「未包含今日数据」——诊断要先锁定用户指的具体文案，别凭第一眼的矛盾感改错对象。
- **LRN-20261124-001**（2026-11-24 · resolved）_staleBarGapText 在「交易日 + 末根=今日」仍输出假缺口——补齐后的末根被当成缺口证据，同屏出现「日K最新一根为今日，未包含今日数据」自相矛盾。
- **LRN-20261115-001**（2026-11-15 · resolved）新增结论层披露字段前必须先做同屏去重：已在 20261115c（#010）披露去重落地，同一条事实不再重复三遍。
- **LRN-20261115-002**（2026-11-15 · resolved）新增字段须覆盖降级/回溯分支：已在 20261115c（#010）补齐日期回退链与「回溯补生成」标注。
- **LRN-20261103-001**（2026-11-03 · resolved）位置驱动的展示分支曾让横盘股版面显得「坏了」；已由 20261103b 横盘箱体接入主判承接（见 LRN-20261103-002）。
- **LRN-20261106-005**（2026-11-06 · archived）三条工程教训：① 守卫版本戳批量升级时负断言必须指向「上一版」并用占位符保护；② curl | python - <<EOF 存在 stdin 冲突须落盘脚本；③ fixture 造数前先探测引擎实际值。属长期工程最佳实践，非待办任务。

## 已解决（按日期倒序，共 52 条）

- **LRN-20261110-001**（2026-11-10 · resolved）「数据最新性」不能只按自然日/交易日设 TTL，还须按数据源的实际发布时刻分级：收盘即得型（涨停池/行情快照）与盘后延迟发布型（龙虎榜等）必须有不同的就绪窗口与回补路径；否则「取数成功但取早了」会被固化成永久缺失。
- **LRN-20261109-001**（2026-11-09 · resolved）用户截图质疑「宽基 ETF 页面是不是少了一张统计个股申赎数量合计的卡片」。实证结论：代码从未删除任何卡片（本次同步 4374127 完全未触及 ETF 文件，独立页自 20261025p 起区块结构固定 7 块）；真实…
- **LRN-20261109-002**（2026-11-09 · resolved）追查「出问题的原因能不能保证不再出现」时实证复现了 LRN-20261109-001 的真正根因：不是 PCF 抓取失败，而是 selectUniverse() 的上交所分类名单查询部分失败被 catch (e) { b…
- **LRN-20261109-003**（2026-11-09 · resolved）实现 FEAT-20261109-002（两融双栏）时，calcMargin() 已正确返回 subs/splitNote/subScore，纯函数守卫 63 项、静态源码断言、既有模型守卫 64 项全部通过；但端到端渲…
- **LRN-20261109-004**（2026-11-09 · resolved）scripts/market_emotion.py::fetch_margin() 扩展解析「融券余额」列时，若沿用旧写法 if "融券余额" in str(c)，会先命中列名「融资融券余额」（字符序列 [融,资,融,券…
- **LRN-20261109-005**（2026-11-09 · resolved）app.js::_dirColorize() 与 dailyReview.js::colorize() 旧版用正则 ([+-]\d+...) 给任意带符号数值套 .up(红)/.down(绿)。这在「涨跌幅」字段是对的，…
- **LRN-20261109-006**（2026-11-09 · resolved）用户截图（威高血净 603014，行情日 2026-11-09）抓出同屏正面矛盾：第三步「量能 × 涨跌幅」判 放量 + 下跌（当日 −2.29%，当日量/20日均量 1.47），而「缩量假突破 / 结论提示」判 量能未…
- **LRN-20261106-002**（2026-11-06 · resolved）同屏「20日量价比 1.19」与「量比(20日) 1.07」被读成同一指标而报「数据不一致」，实为两个不同公式；判读前必须先还原「标签 × 公式 × 数据源」三要素。
- **LRN-20261106-003**（2026-11-06 · resolved）20261105f 新增的「135 格主判」未接入引擎既有的「量价信号/量能热度/资金行为三处同源」铁律，
- **LRN-20261106-004**（2026-11-06 · resolved）20261106j「量能分母统一 ÷20」漏改 _comboEngine 的 amplified/shrunk（仍用 ratio51.2/<0.8 旧 ÷5 链），
- **LRN-20261106-006**（2026-11-06 · resolved）跨模块「判定一致」类改动只统一了单一维度（量能）而漏掉其余维度（涨跌判定/运行状态）——
- **LRN-20261106-007**（2026-11-06 · resolved）「截图数值与实测不符」的诊断纪律：三路实测（独立重算 + 现役实例 API + 聚类明细对照）全部健康后才可定性为「陈旧异常态」，禁止无法复现时臆造根因。
- **LRN-20261106-008**（2026-11-06 · resolved）批量升版 sed 的三个盲区：① 元断言守卫（test_pos_vm_strong 遍历断言其他守卫文件含版本字符串）必须同步；② 复合引号字符串 'homeRank.js?v=20261106o' 不被 '202611…
- **LRN-20261104-002**（2026-11-04 · resolved）文案括号挂靠对象歧义：「融资余额15.7亿，净买入0.27亿（占流通市值4.46%）」括号跟在净买入后，用户读成「净买入占流通市值4.46%」，实际指融资余额占比。
- **LRN-20261103-001**（2026-11-03 · resolved）手动阻力/支撑区间此前只走标准1（无放量轻松突破→无效），未接入「放量有效突破→角色反转」生命周期，导致被突破的手动阻力一直以原方向挂在清单里。
- **LRN-20261103-002**（2026-11-03 · resolved）用户明确纠正：思维导图形态表（含横盘箱体表）不是参考，是主要判定逻辑——任何展示的判定表都必须有命中行并作为当日主判生效，全灰「参考」表被用户视为判定缺失。
- **LRN-20261103-003**（2026-11-03 · resolved）用户两条规则：①「指标分析」的总体判定必须由五维多数决决定（如 5 项中 3 项利空 → 总体利空），不得与维度方向打架；②环比无法直接从财报获得时，用各季报数据本地差分计算，并标明「本机计算」。
- **LRN-20261103-003**（2026-11-03 · resolved）新增与既有表同构的知识表时，键名凭显示文案重打而非从既有表复制——撞上「键名与显示名不同源」的既有约定，导致仅一个位置静默 miss。
- **LRN-20261103-004**（2026-11-03 · resolved）「在对应位置添加 X」类指令只覆盖了最近的语义组（趋势运行），漏了同类兄弟组（箱体）——用户以截图指认箱体组缺失，二次返工。
- **LRN-20261103-005**（2026-11-03 · resolved）参考行徽标统一写「参考」二字，把该形态的方向含义（偏多/看空/警惕/观察）整个隐藏了——用户直接问「为什么没有偏空」，信息透明度缺陷。
- **LRN-20261101-001**（2026-11-01 · resolved）量价判定主判卡的「当前位置 6 格对照表」里，非命中行（如放量上涨·偏多）也用方向色徽标（红/绿/琥珀）着色——士兰微当日实际是「平量+下跌=观察」，但表里「放量上涨·偏多」红标很显眼，用户误读为当前判多。
- **LRN-20261101-001**（2026-11-01 · unknown）
- **LRN-20261101-002**（2026-11-01 · resolved）四维度·量能状态写「60 日均量口径未确认」（暗示缺数据），同卡 60 日均量注释却给出实际比值 1.34 倍——confirm=null（60 日口径中间地带 0.7~1.5×，判「平量」）被兜底文案误写成「未确认」。
- **LRN-20261101-002**（2026-11-01 · unknown）
- **LRN-20261030-001**（2026-10-30 · resolved）同名财务指标「页面 0.37 vs 引擎 -2.39」看似矛盾，实为中报 vs 三季报口径差异；判错前必须先还原报告期链条并做双源数值闭环。
- **LRN-20261030-002**（2026-10-30 · resolved）getRecentReportDates 月份硬编码（10月→只请求到中报）导致 xjllb 系财务卡在三季报披露后整月不同步；数据抓取的「报告期可得性推断」必须对齐法定披露日历，不得按旧披露节奏猜。
- **LRN-20261030-003**（2026-10-30 · unknown）
- **LRN-20261029-004**（2026-10-29 · resolved）平安估值卡误告「引擎按月算法判定最新已披露报告期为 M=6（半年度）…数据库尚无更新期数据，请复核更新」——而用户资料库里三季报 PDF 已上传、估值配置 M=9 已更新至三季报口径。告警方向完全颠倒。
- **LRN-20261029-005**（2026-10-29 · resolved）用户报「两卡数据不一致/三季报更新出错」，排查后真因是口径差异（TTM vs 报告期累计）被旧文案「同比 -4.54%（68.44% vs 去年同期 72.98%）」隐藏——数值不同的两个口径并排出现而不标注口径，用户必…
- **LRN-20261029-006**（2026-10-29 · resolved）用户报「昨日的数据为什么无法获取？」——ETF 申赎面板沪深300 组 15 只全部「基期无快照（新入名单）」。根因：10-28 18:42 采集时 27/34 只 PCF 抓取失败，残缺快照（仅 7 只）却被 sett…
- **LRN-20261029-007**（2026-10-29 · resolved）用户报「华安证券 600909 三季报已公布，但资料库和财报解读无法同步更新」。根因：reportSync 传 --types quarterly，download_reports.py 合法键仅 annual/semi…
- **LRN-20261029-008**（2026-10-29 · resolved）用户再报「海天味业和长江证券也发布了三季报，工作台没有获取到」。修复 quarterly 静默降级后仍有两处堵点：①hasReportDoc 假阳性——docStore.year 取公告日期年份，「2026-04-28 …
- **LRN-20261029-009**（2026-10-29 · unknown）实施海天估值 V3.0（全量重算支柱）时实测：emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/{lrb,zcfzb,xjllb}AjaxNew 对裸代…
- **LRN-20261029-010**（2026-10-29 · unknown）实施长江证券 V3-五法则 E2E 验证时发现：仪表盘「手续费及佣金净收入=0 亿元 / 利息净收入=0 亿元」为假 0——东财券商利润表（lrbAjaxNew，companyType=1）根本不存在 FEE_COMMI…
- **LRN-20261029-011**（2026-10-29 · unknown）华安证券估值引擎升级 V3.0 异步数据自适应架构（用户下发十四规则规范）：旧架构固定影子股权重 50/40/10 的问题在于无视「该方法依赖的数据是否新鲜」。新架构为每个指标生成数据契约（期差/容忍期差/成熟度绿黄红）…
- **LRN-20261029-012**（2026-10-29 · unknown）士兰微估值引擎升级数据治理升级版（用户下发规范）：旧模型静态配置（2025 年报作 DCF 基数、净债务 52.43 假设值）的问题在于每次财报更新需人工改年份。新机制：东财三表实时拉取 + 锚点自动识别（三季报→中报→…
- **LRN-20261028-001**（2026-10-28 · resolved）volumeEngine 规则3「缩量假突破」盘中误触发：用「当日未走完的累计量」与「前高全天量/60日均量×1.5」直接比较，上午结构上必然判「未有效放大」→ 假命中。
- **LRN-20261028-002**（2026-10-28 · resolved）笔记云端同步（pushToServer）失败完全静默：catch 只 console.warn，且 HTTP 500 时 fetch 不抛错未检查 resp.ok——用户写的大盘记录「股市口诀坑」保存失败后丢失，全程无任…
- **LRN-20261028-003**（2026-10-28 · resolved）个股页「大盘」因子引用首页「市场情绪提醒」（中性·关注，-3.9 分）却标「利空」徽标 + 「权重 -13%」——单源引用被渲染层重新判档，违反单源同义。
- **LRN-20261025-001**（2026-10-25 · resolved）判断卡片评分展示口径连续三轮反复（删得分 → 要回得分 → 权重=评分），每轮只按字面单向执行，未先对齐"最终卡片形态"就动手。
- **LRN-20261020-001**（2026-10-20 · unknown）情绪准确率台账「已结算数永久少于已记录数」：2026-10-18（周日）日线通道瞬时失败，baselineDate 兜底为 today=周日，留档基准日落非交易日 → 上证无该日 K 线 → settleRecord 的…
- **LRN-20261020-002**（2026-10-20 · resolved）个股量能卡同时显示「该放量未放量，资金没有跟上」+「该缩量反放巨量，分歧未结束」——两个互斥期望同时命中（用户截图报障）。根因是该放量/该缩量两侧场景清单独立收集，「低位区间+前期平台整理」无条件同时进两侧，且该缩量侧的…
- **LRN-20261019-001**（2026-10-19 · resolved）个股页「资金量能」内三处量能结论互相矛盾——量价信号（缩量回调）/ 量能热度（量能平稳）/ 量能分析·资金行为（平量下跌）。用户原话：「这些结论严重的违反了工作台的核心逻辑数据的一致性」。实测 20 只样本 14 只（7…
- **LRN-20261019-002**（2026-10-19 · resolved）用户连续两轮反馈量比与东方财富 App 不一致（000783 长江证券 → 20261019a 修复；000902 新洋丰 → 本条 20261019b）。第一轮修复后同类缺陷换了形态复发：同花顺当日 bar 带「今日日…
- **LRN-20261019-003**（2026-10-19 · resolved）用户指令：「把模型的量比数据直接向 mcp 或通过腾讯或者同花顺等数据源取值，不要在本地工作台进行计算」。量比（volume ratio）改为数据源直采，不再在本地用「今日量 ÷ 前 5 日均量」重算。
- **LRN-20261019-004**（2026-10-19 · resolved）用户提供「什么时候该放量/该缩量」规范性判定清单（📈该放量 4 类 / 📉该缩量 4 类 / 💎位置决定性质），要求去重后补入模型。覆盖度比对：6 类与既有规则重复（不补），4 类缺口补入 _expectedVol…
- **LRN-20261019-005**（2026-10-19 · resolved）量价信号标签「量价齐跌」与解释「下跌放量」自相矛盾（用户海天味业 603288 截图报障「严重违反工作台核心原则」）：capitalFlow.js 下跌分支 amp 档标签是 20 日窗口时代的遗留词（义为价跌+20日量…
- **LRN-20261019-006**（2026-10-19 · resolved）缩量定档标准与市场标准矛盾（用户新洋丰 000902 截图报障：量比(÷5日均量) 0.99 却显示「缩量上涨」/量能热度「缩量」）：_volumeTier 定档写为 amplified = confirm==='放量'…
- **LRN-20260930-003**（2026-09-30 · resolved）首页「今日财经热点」新闻→板块关联误判：「风电设备板块表现活跃」被误归「医疗器械」。根因是医疗器械词表把裸通用词「设备」当专属词（×3 分），而「风电设备」命中该子串。这是同类「泛词抢答」第 3 次复发（① 消费→食品饮…
- **LRN-20260928-001**（2026-09-28 · resolved）个股「短期行情判定」记录此前只在用户打开该个股页时才生成（GET /api/sameday-judgment/:symbol → getJudgmentWithAccuracy → buildJudgment+saveJ…
- **LRN-20260928-002**（2026-09-28 · resolved）日K线历史取数全线失效：所有个股 getHistory(sym,'6m') 返回 0 根 → 日K线图空白、策略回测报「历史数据不足（0 根）」。实时行情(qt.gtimg.cn)与 60 分钟 K 线(ifzq.gti…
- **LRN-20260923-001**（2026-09-23 · resolved）「证券交易所」被关键词 '证券' 字面命中 → 境外交易所的本地规则被误归到 A 股券商板块，并经「论坛热度 +1 跨阈值」放大 4 倍权重、锁 105 天，最终成为华安证券（600909）短期判断里的事件驱动利空。
## [LRN-20261110-001] knowledge_gap

**Logged**: 2026-11-10T21:50:00+08:00
**Priority**: high
**Status**: resolved
**Area**: backend

### Summary
新模块接既有数据源前必须 runtime probe 字段名与单位，不能凭 guess 写映射。

### Details
stockReview.js 首版凭直觉写了 q.turnoverRate / amount=亿 / getHistory 有 amount / summary 是字符串 四个假设，实测全错。正确契约：实时行情 `turnover`(%) + `amount`(元)；含成交额历史走 fetchEastmoneyHistory；moneyFlow.summary 双层嵌套且 direction 含「净」；getSectorLimitStats 失败返回 ok:false 而非 throw。

### Suggested Action
**凡是给新模块接既有 lib 数据源：先写 3 行 node -e 运行时探针打印 keys 与样本值，再写映射代码**（本次若先探针可省一轮返工）。

### Metadata
- Source: error
- Related Files: lib/stockReview.js, lib/stockData.js, lib/capitalFlow.js, lib/sectorLimitStats.js
- Tags: data-contract, runtime-probe, stockData
- Pattern-Key: harden.runtime_probe_before_mapping
- Recurrence-Count: 2（此前 20261110a 每日复盘接数据源也踩过字段形状）
- First-Seen: 2026-11-10 / Last-Seen: 2026-11-10

---

## [LRN-20261115-001] correction

**Logged**: 2026-11-15T17:39:00+08:00
**Priority**: high
**Status**: resolved（20261115c / #010 披露去重已落地，提交 7c5491e）
**Area**: frontend | backend

### Summary
新增结论层披露字段前必须先做「同屏去重」：任务卡 #007 加 `confidenceNote` 时没删原处重复，同一事实在首页情绪模块最多出现 3 次；归档 `LRN-20261020-013` 第 3 条已写过同一条规则，属重犯。

### Details
- 用户 17:26 两张截图反馈。接口字段交叉命中实测：「采集层警告」同时在 `dataNote` / `sampleNote` / `confidenceNote`（3 处）、「滞后口径」在 `sampleNote` / `timelinessNote` / `confidenceNote`（3 处）、「有效权重」在 `sampleNote` / `confidenceNote`（2 处）、`curl exit=56` 在 `dataNote` / `warnings`（2 处）。
- 根因：#007 的目标是「把健康信息透出来」，于是把 `confidenceNote` 当作一条独立新增行接上，没有盘点 `app.js:1383~1392` 已有 7 条披露行（dataNote / sampleNote / issues / warnings / timelinessNote / scoreRuleNote / confidenceNote）各自的职责边界，也没删 `sampleNote` 里已含的同类汇总。
- 数值正确、守卫 52/0 全绿、全量回归不新增失败，但界面读起来像同一段话复制三遍——**结构守卫验证不了「信息重复」**。
- 同类第 2 次：2026-10-20 把箱体边界并入价位清单时，也是「并入后没删原处展示」，当时已写进归档条目。

### Suggested Action
新增/改写任何结论层文案前：①列出该区块所有同源字段与渲染行，做关键词交叉命中表；②每个事实只保留一个权威行，其余改为引用或删除；③守卫加「同一关键词跨字段命中 ≤1」的纯字符串断言（可确定性验证）；④改完必须读一次真实接口产出的完整文案，不能只跑单测。

### Metadata
- Source: user_feedback（2026-11-15 17:26 截图）
- Related Files: lib/marketEmotionModel.js, public/js/app.js, scripts/test_emotion_factor_audit.js
- Tags: disclosure, duplication, ui-copy, market-emotion
- See Also: LRN-20261020-013, LRN-20261115-002
- Pattern-Key: simplify.no_duplicate_disclosure
- Recurrence-Count: 2
- First-Seen: 2026-10-20 / Last-Seen: 2026-11-15

---

## [LRN-20261115-002] correction

**Logged**: 2026-11-15T17:39:00+08:00
**Priority**: medium
**Status**: resolved（20261115c / #010 日期回退链与回溯标注已落地，提交 7c5491e）
**Area**: frontend | backend

### Summary
新增字段/数据时只接了正常路径，漏了降级与回溯路径的展示语义：降级因子仍显示「数据日期」，回溯补生成的月报没透出「回溯」标记。

### Details
- 截图 2：「市场宽度与极端情绪」已降级（涨跌家数缺失、权重 0.00%），卡片却写「数据日期 2026-11-15」。根因 `app.js` 的 `dateTxt = fmtD(f.dataDate || data.date || data.baselineDate)`：降级时 `dataDate=null` 回退到 `data.date`（模型运行日），而同模块页脚写「基准日 2026-11-13」，同屏两个日期互相矛盾。与 20261023k（ETF 降级漏透 etfDate）同型，#006 F06 修过一次、#007 F07 又只补了单源标注。
- 截图 1：「模型健康度（2026-11）：结算 12 条，准确率 16.7%」是 #007 S9 回溯补生成的月报，但 `maybeMonthlyHealth` 非月末分支 `return { month, generatedAt, report }` 没有透出 JSON 里已写好的 `backfilled` / `method`，前端 `staleTag` 只在 stale 时显示 → 界面看起来像运行时实时月报。
- 共性：**新增数据源/字段时只验证「主路径字段存在」，没验证降级、兜底、回溯三类分支的渲染语义**；数据文件里写了标注，界面拿不到等于没写。

### Suggested Action
①降级因子不渲染「数据日期」，改渲染「无可用数据（原因）」；②`dateTxt` 回退链不要用 `data.date`（运行日）冒充数据日，优先 `baselineDate`；③`maybeMonthlyHealth` 非月末分支把 `backfilled` / `method` 一并返回，前端 health 行加「回溯补生成」标注；④守卫对每个新增字段补「降级态 + 回溯态」两条渲染断言。

### Metadata
- Source: user_feedback（2026-11-15 17:26 截图）
- Related Files: public/js/app.js, lib/marketEmotionModel.js, scripts/rebuild_emotion_factor_audit.js
- Tags: degraded-fallback, date-label, backfill-disclosure, market-emotion
- See Also: LRN-20261115-001
- Pattern-Key: harden.render_all_branches
- Recurrence-Count: 2
- First-Seen: 2026-10-23 / Last-Seen: 2026-11-15

---

## [LRN-20261115-003] correction

**Logged**: 2026-11-15T17:52:00+08:00
**Priority**: medium
**Status**: resolved（20261115c / #010 标签语义与披露全链路已修复）
**Area**: frontend | backend

### Summary
复核补充（不回改 001/002）：披露行还有「标签与内容自相矛盾」；日期回退链缺陷是**常态**不是仅降级态；数据文件里的标注必须一路追到接口再到界面，任一环断开等于没写。

### Details
- 17:5x 当场实测 `/api/sentiment-turning-point`（`20261115b`）：
  - `dataNote` 内容为「采集层警告 1 条：mainFund… curl exit=56（主链失败时已自动切换备链，**数据块仍齐备**）」，前端 `app.js:1383` 却硬加前缀「**数据缺口**：」→ 标签说缺数据、内容说数据齐备，同一行自相矛盾。
  - 关键词交叉命中比截图更细：「采集/警告」在 `dataNote`/`sampleNote`/`confidenceNote` 3 处 + 独立渲染的「采集警告」行 = 同屏 **4 次**；「滞后」3 处；「有效权重 43.12%」2 处；`curl exit=56` 2 处。
  - **对 002 的范围更正**：当前 `degradedFactors=[]`、`issues=[]`，截图里的「涨跌家数缺失 / 权重 0.00%」已恢复；但实测 **8/10 因子 `dataDate=null`**，`dateTxt` 一律回退到 `data.date=2026-11-15`（运行日），页脚写「基准日 2026-11-13」。日期矛盾覆盖绝大多数卡片，降级只是其中最刺眼的一种。
  - `health/2026-11.json` 磁盘写有 `backfilled:true` + `method`，`maybeMonthlyHealth` 非月末分支只返回 `{month, generatedAt, report}`，接口 `health` 无这两个字段，前端 `staleTag` 只在 stale 时显示 → 三层链路在数据文件→接口处断掉。
- 共性：#007 的目标是「把健康信息透出来」，验证时只查了「字段是否存在」与「守卫是否全绿」，没查「同屏读起来是什么」和「标注是否走完 数据文件→接口→界面 全链路」。结构守卫验证不了文案语义。

### Suggested Action
①新增结论层文案后，除关键词去重表外，再做一次「标签词 vs 内容语义」一致性核对；②任何新增标注字段，用真实接口回包核对是否在响应里，再核对前端是否渲染；③降级 / 兜底 / 回溯三类分支各补一条渲染断言；④守卫加「同一关键词跨披露字段命中 ≤1」的纯字符串断言。

### Metadata
- Source: user_feedback（2026-11-15 17:26 两张截图）+ 17:5x 接口实测复核
- Related Files: public/js/app.js, lib/marketEmotionModel.js, scripts/test_emotion_factor_audit.js
- Tags: disclosure, label-semantics, degraded-fallback, backfill-disclosure, full-chain-verification
- See Also: LRN-20261115-001, LRN-20261115-002, LRN-20261020-013
- Pattern-Key: harden.verify_render_full_chain
- Recurrence-Count: 1
- First-Seen: 2026-11-15 / Last-Seen: 2026-11-15

---

## [LRN-20261115-004] correction

**Logged**: 2026-11-15T18:12:00+08:00
**Priority**: high
**Status**: resolved（已沉淀至 docs/logic/common-01-data-source.md 与任务卡前置检索纪律）
**Area**: backend | docs

### Summary
出推荐方案前必须先检索「既有设计原则 + 用户历史指令 + 模块内裁决注释」：本次把 ETF 全零缓存误判为「无效数据」、把非交易日误判为「数据过期」，两条★推荐都违反项目里已存在数周的规则。

### Details
- 18:0x 出任务卡 #009 时，P0② 推荐「全零即 degraded」、P1④ 推荐「非交易日降级归零」。18:12 用户裁决纠正：数据因子以最近一个交易日收盘为准、非交易日不得归零；ETF 采用最近一次更新数据、不得随意归零。
- 核查发现原则**早已存在**：`lib/etfFlow.js:770-773` 的 20261103g 用户指令「节假日只读取最后一次更新的数据」「宁可展示标注了日期的旧数据，不出报错/空值」，`withLastFactorFallback()` + `saveLastSuccessfulFactor()`（仅非 degraded 落盘）已实现；`docs/logic/common-01-data-source.md` §二.3 已有交易日感知三态（判断失败 null ≠ 非交易日、`countTradingDaysBetween=0` 保守判仍为最新可得）。
- 根因：出卡前上下文采集只做 git status / WAL / DESIGN 版本规则 / 测试基线 / 改动点行号，**没有按「数据基准 / 时效 / 降级 / 兜底 / 归零 / 交易日」这类业务关键词 grep 既有原则文档与模块头部裁决注释**；把「数值为 0」与「数据不可用」混同，把「非交易日」与「数据过期」混同。
- 更严重：#007 F8 已落盘的 `server.js:1165-1168` 本身就违反该原则，说明不止方案错，既有实现也需按原则回退；守卫里对 F8 的断言也要同步。

### Suggested Action
①任务卡出卡前的上下文采集固定增加一步：按业务关键词 grep `docs/logic/**`、模块文件头部裁决注释、`.learnings/` 归档；②任何「降级 / 归零」类推荐，先确认既有用户指令是否禁止；③始终区分「数值为 0（有效中性方向）」与「数据文件不存在（不可用）」；④原则类裁决立即固化到既有设计文档，不另造新文档。

### Metadata
- Source: user_feedback（2026-11-15 18:12 裁决）
- Related Files: docs/logic/common-01-data-source.md, lib/etfFlow.js, lib/marketEmotionModel.js, server.js, .workbuddy/taskcards/20261115-emotion-improvement-plan.md
- Tags: principle, trading-day-basis, fallback, no-zeroing, pre-card-context
- See Also: LRN-20261115-001, LRN-20261115-002, LRN-20261115-003
- Pattern-Key: research.existing_principles_before_recommending
- Recurrence-Count: 1
- First-Seen: 2026-11-15 / Last-Seen: 2026-11-15

## [LRN-20261116-001] correction

**Logged**: 2026-11-16T11:15:00+08:00
**Priority**: medium
**Status**: archived（诊断纪律留档，非任务）
**Area**: backend

### Summary
用户带截图报「数据大量缺失」时，必须先实测当前接口再回答——截图是瞬时状态，5 分钟后已自愈，凭截图答因会答错。

### Details
11:03 截图全因子归零 → 11:08 实测 0 降级恢复正常。直接按截图推断「未收盘导致」会误导；
实测 + 落盘核查（records/snapshots/SQLite/复盘文件）才能区分「瞬时数据源失败」与「持久化缺失」。

### Suggested Action
诊断类交付固定三步：①当前接口实测 ②落盘逐类核查 ③截图现象时间窗与服务启动时间对齐。

### Metadata
- Source: conversation
- Tags: 诊断流程, 瞬时状态, 截图报障
- Pattern-Key: diagnose.verify_current_state_first

---

## [LRN-20261116-002] knowledge_gap

**Logged**: 2026-11-16T11:45:00+08:00
**Priority**: medium
**Status**: resolved（7c5491e 已修 bump WATCH_VERSION 覆盖盲区）
**Area**: tests

### Summary
bump_version.js 对 lib/ 下自有版本常量（如 marketEmotionWatch.js 的 WATCH_VERSION）是覆盖盲区——连续两次升版（#013、#014）都需手动补升，第二次才识别为重复模式。

### Details
bump 只改 server.js APP_VERSION、public/*.html ?v=、以及"版本戳语境"白名单脚本；lib 里的独立版本常量不会被改，守卫期望值却已被 bump 同步更新 → 守卫失败。

### Suggested Action
①每次 bump 后固定复跑 test_emotion_watch.js；②长期可把 WATCH_VERSION 纳入 bump 白名单或改为从 APP_VERSION 派生（需另出卡）。

### Metadata
- Source: error
- Tags: 升版盲区, 守卫协同, 重复模式
- Pattern-Key: bump.version_constants_blindspot
- Recurrence-Count: 2
- First-Seen: 2025-11-15
- Last-Seen: 2025-11-16
- See Also: LRN-20261116-001

---

## [LRN-20261117-001] best_practice

**Logged**: 2026-11-17T11:47:32+08:00
**Priority**: high
**Status**: promoted
**Area**: backend

### Summary
用户给出的阈值规则是硬约束，不能让通用「五维多数决」覆盖；新增此类指标必须显式跳出投票。

### Details
商誉阈值（<5% 利好 / 5%~10% 中性 / >10% 利空）由用户拍板。接入 `metricAnalysis` 后，五维多数决把「商誉占比同比上升」视为利空票，实测把海天味业 0.71%（利好档）改判为中性，违背用户规则。正解：商誉判定不参与 `dimsVote`，五维只展示对比，判定始终取阈值信号。

### Suggested Action
以后凡用户给出明确业务阈值/分档的指标，接入通用投票/加权引擎前先判断「是否允许被其他维度改判」；不允许时在投票循环里显式跳过，并写断言用「低档但占比上升」夹具锁定。

### Metadata
- Source: error
- Tags: 硬阈值, 多数决, 业务规则优先级
- Pattern-Key: hard_threshold_bypass_generic_vote
- Recurrence-Count: 1
- First-Seen: 2026-11-17
- Last-Seen: 2026-11-17
- Promoted: .workbuddy/memory/MEMORY.md §10

---

## [LRN-20261117-002] best_practice

**Logged**: 2026-11-17T12:55:00+08:00
**Priority**: medium
**Status**: candidate
**Area**: testing

### Summary
全量回归出现与本任务无关的守卫失败时，用「单独复跑 + 二次全量」区分真回归与测试间顺序/残留污染。

### Details
任务卡 #019 升版后首次全量 `--quick` 为 144/146，失败两项均在「手动区间」模块，与本次营运利润改动无文件交集。按失败现场 `index.json` 与 `.log` 先定位：两项分别使用独立测试代码（999001 / 999999），排除手动区间文件互相覆盖。随后单独复跑分别 36/36、74/74 全绿，二次全量 146/146 全绿，确认为间歇性顺序/残留污染，未改业务代码、未回滚。

### Suggested Action
遇到全量回归失败且失败模块与改动文件无交集时，先读失败现场日志、再单独复跑失败守卫、最后二次全量确认；三项证据齐备才判定为环境性间歇失败。避免直接复跑自愈而跳过根因定位，也避免把无关失败误判为回归后回滚正确改动。

### Metadata
- Source: verification
- Tags: 全量回归, 间歇失败, 顺序污染, 根因诊断
- Pattern-Key: flaky_full_suite_vs_real_regression
- Recurrence-Count: 1
- First-Seen: 2026-11-17
- Last-Seen: 2026-11-17

---

## [LRN-20261117-003] user_correction

**Logged**: 2026-11-17T14:10:00+08:00
**Priority**: high
**Status**: candidate
**Area**: market-emotion

### Summary
「震荡」是展示标签，不是「无方向」；小幅同向必须命中，不能把标签语义当命中语义。

### Details
任务卡 #021 用户纠正：判跌遇次日 −0.2% 也应命中，不能因为 ±0.5% 标为震荡就算未命中。此前两处把标签与判定绑死：界面台账 `correct = dir === actualDir`、模型 `correctT1 = pred === dir`，因子学习更把 flat 整日跳过，造成 26 个有方向的小幅日被丢弃。修复方式是把两者解耦：阈值继续决定展示标签，符号判定统一走 `lib/directionHit.js`，并让历史记录按已存涨跌幅重算且原值留痕。

### Suggested Action
任何「标签 + 判定」双态设计都要先问用户：标签是否参与命中？不要把展示分档直接当判定条件。用户确认后以纯函数单源实现，台账与模型内部同步改，历史重算保留原值以便追溯。

### Metadata
- Source: user_correction
- Tags: 市场情绪, 命中判定, 标签与判定解耦, 历史重算
- Pattern-Key: label_is_not_verdict
- Recurrence-Count: 1
- First-Seen: 2026-11-17
- Last-Seen: 2026-11-17

---
## [LRN-20261117-001] best_practice

**Logged**: 2026-11-17T17:16:00+08:00
**Priority**: high
**Status**: resolved
**Area**: frontend

### Summary
同一改动落在多条渲染路径时，静态守卫（node --check + 源码字符串断言）无法发现「变量作用域错位」类运行时错误；渲染函数必须沙箱实跑验证。

### Details
任务卡 #022 在 app.js 两条渲染路径同步新增卡片：主路径的量价数据局部变量叫 vp，引擎路径 renderVolumeEngine(data) 里同名数据在 data.volumeIndicators.volumePrice。照抄主路径写法导致引擎路径引用未定义变量，模块整块空白，而全部静态守卫通过、语法检查通过。用户以截图报障才发现。修复后守卫补「提取方法体 + 真实 payload 沙箱实跑 + 断言输出内容」一节，同类问题今后在测试阶段即被拦截。

### Suggested Action
凡修改 JS 渲染函数（尤其同名改动跨多个函数/路径时）：① 先核对新函数签名与作用域内实际存在的变量，禁止凭上一处代码的记忆照抄；② 守卫必须含实跑断言（提取方法体 + stub DOM + 真实数据结构 payload），不能只做字符串匹配。

### Metadata
- Source: user_feedback
- Related Files: public/js/app.js, scripts/test_volume_20day_avg_ratio.js
- Tags: frontend, runtime-error, guard-design, multi-path
- Pattern-Key: harden.runtime_exec_verification
- First-Seen: 2026-11-17
- Last-Seen: 2026-11-17

---

## [LRN-20261124-001] correction

**Logged**: 2026-11-24T11:40:00+08:00
**Priority**: high
**Status**: resolved
**Area**: backend

### Summary
_staleBarGapText 在「交易日 + 末根=今日」仍输出假缺口，同屏出现自相矛盾的「日K最新一根为 2026-11-24，未包含今日数据」。

### Details
用户 2026-11-24 11:36 截图（圣湘生物 688289）「数据不足」红框显示两条互斥说明：① 日K最新一根为 2026-11-24，未包含今日数据；② 各日K通道均未提供今日数据，当日 bar 已由腾讯实时行情补齐（2026-11-24，close 13.91 / 量 1931196）。根因：_reconcileTodayBar 走 appended 分支把当日 bar push 进 bars（末根变今日），但缺口文案 _staleBarGapText(lastD, todayStr) 的交易日分支只看 isTradingDay，不校验 lastD 是否真 < todayStr，于是 lastD=今日 时照字面输出「未包含今日数据」。现役实例 /api/capital-flow/688289 实跑复现，dataGaps 同时含上述两条。守卫 test_volume_gap_label.js / test_non_trading_day_policy.js 只覆盖「末根 < 今日」，漏掉「末根=今日」。

### Suggested Action
_staleBarGapText 交易日分支增加 lastD < todayStr 前置校验：lastD >= todayStr 时返回 null（末根已到今日，无缺口）；非交易日分支同理。守卫补 lastD=today 与 lastD>today 两组断言。

### Metadata
- Source: user_feedback
- Related Files: lib/volumeEngine.js, scripts/test_volume_gap_label.js, scripts/test_non_trading_day_policy.js
- Tags: backend, data-freshness, false-gap, self-contradiction, guard-gap
- Pattern-Key: harden.freshness_boundary_equality
- First-Seen: 2026-11-24
- Last-Seen: 2026-11-24

---

### Resolution
- **Resolved**: 2026-11-24T11:50:00+08:00
- **Notes**: _staleBarGapText 增加 lastD >= todayStr → null 前置校验；test_volume_gap_label.js 补末根=今日/末根>今日/非交易日末根=今日三组断言（41/0）；端到端 /api/capital-flow/688289 复验矛盾缺口消失，服务已重启（PID 8080，版本 20261123a）。

---

## [LRN-20261124-002] correction

**Logged**: 2026-11-24T12:03:00+08:00
**Priority**: high
**Status**: resolved
**Area**: backend

### Summary
用户纠正：截图红框里真正的问题是「换手率样本仅249天（不足250）」每天恒定出现，不是我上一轮修的「未包含今日数据」自相矛盾。

### Details
用户 11:36 发截图 + @self-improvement，未写文字。我自行判断「日K末根=今日却报未包含今日数据」是矛盾并修复（LRN-001）。12:01 用户澄清：他指的是换手率样本恒 249。教训：用户发图不写文字时，先确认他指的是哪一处，或对红框内每一条都逐一诊断，不要凭「第一眼最刺眼的矛盾」就锁定对象动手。
根因（本条真实 bug）：_reconcileTodayBar 补齐当日 bar 时构造的 qBar 没有 turnover 字段；同花顺历史 250 根本来全部有换手率（实测 250/250），但当日实时补齐的 qBar turnover=0，被 turnoverWin.filter(t>0) 滤掉 → 恒定 249。而 quote.turnover 其实有实时值（实测 0.34，就是页面顶部显示的那个），只是没写进 qBar。

### Suggested Action
① 诊断纪律：用户截图+技能但无文字时，逐条列出可疑项并请用户确认指向，或对红框每条都诊断，禁止单点臆断。② 代码修复：_reconcileTodayBar 构造 qBar 时带上 quote.turnover（当日实时换手率），使 250 日窗口完整；守卫补断言。

### Metadata
- Source: user_feedback
- Related Files: lib/volumeEngine.js, lib/stockData.js, scripts/test_volume_gap_label.js
- Tags: backend, diagnosis-scope, false-gap, turnover, user-correction
- Pattern-Key: diagnose.confirm_target_before_fixing
- See Also: LRN-20261124-001, LRN-20261106-003（同型复发：新路径未接入既有真值源）
- First-Seen: 2026-11-24
- Last-Seen: 2026-11-24

---

### Resolution
- **Resolved**: 2026-11-24T12:10:00+08:00
- **Notes**: _reconcileTodayBar 补齐当日 bar 时写入 quote.turnover（实测 0.34），250 日窗口恢复完整；test_volume_consistency 补 2 组断言（231/0）；端到端 /api/capital-flow/688289 复验「换手率样本仅249天」消失。

---

## [LRN-20261127-001] correction

**Logged**: 2026-11-27T15:55:00+08:00
**Priority**: high
**Status**: archived（诊断结论留档，非任务）
**Area**: backend

### Summary
「大盘复盘 ↔ 个股复盘联动完全没生效」是误判：联动本身正常，600909 华安证券本就不在观察池里，因此没有「来自大盘复盘观察池」chip 是正确的。

### Details
用户看华安证券（600909）2026-11-27 复盘卡片，发现没有「来自大盘复盘观察池」标记，判定联动机制失效。实测：
- `sr.getPool()` 正常返回 `{date:'2026-11-27', rows:3, layout:'code6'}`，解析出旋极信息/全筑股份/证通电子；
- 2026-11-24~27 四份 `data/reviews/*.json` 的 markdown 都含【明日核心观察池】且各解析出 3~5 只；
- 四天池子里**都不含 600909**；
- 600909 复盘记录 `poolDate:'2026-11-26'`、`poolEntry:null`，前端 `stockReviewUI.js:185` 只在 `rec.poolEntry` 为真时才显示该 chip → 不显示是正确行为。

### Suggested Action
1. 向用户解释联动正常、600909 不在池，chip 不显示符合预期；
2. 单独核查 `poolDate` 写入逻辑：为何非池内个股会带 poolDate（但 poolEntry=null）；
3. 若要「所有个股复盘都带大盘联动标记」，需先改大盘观察池口径（让池子包含更多标的），属产品范围变更，需用户裁决。

### Metadata
- Source: user_feedback
- Related Files: lib/stockReview.js (getPool/parseWatchPool/poolMarksSummary), public/js/stockReviewUI.js:185, data/reviews/*.json, data/stock-reviews/600909/2026-11-27.json
- Tags: linkage, watch-pool, misdiagnosis, 600909

---

## [LRN-20261127-002] correction

**Logged**: 2026-11-27T16:00:00+08:00
**Priority**: high
**Status**: archived（诊断结论留档，非任务）
**Area**: backend

### Summary
用户指出前一轮对「联动没生效」的检查方向完全错了：应查**首页每日复盘（大盘级独立页面）↔ 个股页每日复盘 tab** 的双向联动，而不是去查 data/notes.json 里的精简笔记标题或 data/reviews 观察池是否含某只股。

### Details
用户诉求是解释机制是什么功能，不是判断某只股在不在池子里。正确的机制链路：
- 正向：大盘复盘正文【明日核心观察池】表格原有「个股复盘 →」直达按钮（带 ?symbol=#stockreview 自动切 tab），2026-11-13 用户指令已删除（dailyReview.js:306-309 已停用 decorateWatchPool），正向入口当前是断的。
- 反向：写新一份大盘复盘时 reviewService.js:603-604 调 poolMarksSummary(prevDate)，汇总上一份观察池个股的个股复盘评级/失效判定，注入 history.stockMarks，由 prompt 第 21 行让大模型在「昨日判断对照」用一句话写出落地情况——这条链路仍生效。
- 个股落盘 stockReview.js:969 用 poolEntry 判定是否池内股，前端 stockReviewUI.js:185 据此显示「来自大盘复盘观察池」chip。

### Suggested Action
向用户用非技术语言解释：机制=大盘选观察股→追踪这些股的个股复盘结果→写回下一份大盘复盘做对照；并说明正向按钮已被其本人要求删除、华安证券从未进过观察池两点事实。

### Metadata
- Source: user_feedback
- Related Files: public/js/dailyReview.js:306-309, lib/reviewService.js:603-604, prompts/daily-review-system.md:21, lib/stockReview.js:969, public/js/stockReviewUI.js:185
- Tags: linkage, misdirection, correction, daily-review

---

## [LRN-20261127-003] correction

**Logged**: 2026-11-27T17:12:00+08:00
**Priority**: medium
**Status**: archived（非任务；若用户再提再开新卡）
**Area**: frontend

### Summary
#059 已把 marketLinkage 落盘 + 前端加了「盘面归因」chip，用户截图仍反馈「看不到和大盘的联动机制反馈的复盘分析」——诊断要先分清「机制是否已工作」和「用户能否看见」两件事，别急着再改代码。

### Details
实测四层全通：①在线服务 20261127h；②600460 11-27 复盘记录 schema=20261127h 且带 marketLinkage={type:divergent,introduce:true,available:true,note:'个股明显强于大盘…'}；③API GET 返回该字段；④在线 JS 含 7 处 marketLinkage / 2 处「盘面归因」chip。正文已写「市场层面今日普涨（大盘涨3.73%、上涨5025对下跌181家），个股明显强于大盘，属于环境与板块双重驱动」。
用户截图显示的是复盘正文卡片（markdown）本身，没有 chip 条；chip 在正文上方 srMeta 容器，截图顶部被行情条占据，可能未截到 / 需 Ctrl+F5 硬刷新。真正要确认的是：用户期待的是「正文里有显式的联动归因段落」还是「顶部有归因 chip」，两者不同。

### Suggested Action
先向用户用直白话说明机制其实已生效（正文里那段大盘对照就是归因结果），并给出两个选项：A 保持 chip 在顶部（需硬刷新验证）；B 在复盘正文里增加一段固定「盘面归因」小节，让归因在正文可见。等用户裁决再动代码，不擅自改。

### Metadata
- Source: user_feedback
- Related Files: lib/stockReview.js, public/js/stockReviewUI.js, prompts/stock-review-system.md
- Tags: linkage, visibility, correction, stock-review
- See Also: ERR-20261127-002, LRN-20261127-002

---

## [LRN-20261129-004] knowledge_gap

**Logged**: 2026-11-29T15:20:00+08:00
**Priority**: medium
**Status**: resolved（2026-11-29 15:3x 用户纠正后重写；旧结论「免费源无 PEG」作废）
**Area**: backend

### Summary
查「免费源是否提供 PEG」不能只按接口名/函数名做 `peg` 关键词搜索：AKShare `stock_value_em(symbol)` 的返回列直接含 `PEG值` 和同行 `PE(TTM)`，此前「免费源普遍不提供 PEG」的结论是漏查，不是事实。

### Details
- 初查只搜含 `peg` 的 akshare 接口名 → 空列表，据此误判；用户给出路径一后实测 `stock_value_em('600460')` 返回 2160 行 / 13 列，列含 `PEG值`、`PE(TTM)`、`数据日期`。
- 最新一日样本：`date=2026-11-27`、`PEG值=1.060398`、`PE(TTM)=63.596958`；工作台截图里的 PE `10.11` 是腾讯口径，与东财估值口径不是同一个数。
- 已按方案 A 接入：`scripts/stock_value_em.py` 取东财 PEG → `lib/stockData.js` 60s 缓存并注入 fundamentals → `lib/analysis.js` 透出口径 → 前端 PEG 行取值或 `--`。

### Suggested Action
数据源可得性核查必须做「接口名 + 返回列 + 真实样本值」三层探针，不能停在函数名关键词搜索；找到字段后还要核对同表口径字段（日期/PE），再决定展示方式。

### Metadata
- Source: user_feedback
- Related Files: scripts/stock_value_em.py, lib/stockData.js, lib/analysis.js, public/js/app.js
- Tags: peg, data-source, runtime-probe, knowledge-gap
- See Also: LRN-20261129-005, LRN-20261110-001

---

## [LRN-20261129-005] correction

**Logged**: 2026-11-29T15:37:55+08:00
**Priority**: high
**Status**: resolved
**Area**: frontend | backend

### Summary
用户纠正：PEG 与 PE 是两个不同概念，不能因为同一行出现 `PE(TTM)` 就把 PEG 当 PE 展示；`stock_value_em` 取数失败必须回退显示 `--`，不得用腾讯 PE 或财报增长率自行推算。

### Details
- 前端 PEG 行只使用 `m.peg`（东财估值口径）；`m.pegPeTtm` 和 `m.pegDate` 只写进悬停说明，并显式标注「此 PE 与本卡腾讯 PE 口径不同，仅用于说明 PEG 出处，勿并列比较」。
- `m.peg <= 0` 或脚本失败 → `fetchPeg()` 返回 `null` → 前端显示 `--`，提示「数据源暂未提供有效值……本工具不做估算」。没有用 PEG=PE 兜底，也没有用本地公式补算。
- 守卫 `scripts/test_peg_data.js` 26 项覆盖：脚本契约、注入、失败降级、透出落盘、前端 PEG/PE 口径隔离。

### Suggested Action
凡新增与既有指标同名缩写/相近口径的字段（PEG/PE、TTM/报告期、量比两个公式），先写「标签 × 公式 × 数据源」三要素对照，再决定是并列展示还是仅放悬停说明；失败态必须显式标注，不能静默借用近似字段。

### Metadata
- Source: user_feedback
- Related Files: public/js/app.js, lib/stockData.js, lib/analysis.js, scripts/test_peg_data.js
- Tags: peg, caliber-isolation, correction, no-estimation
- See Also: LRN-20261129-004, LRN-20261106-002

---

## [LRN-20261129-006] best_practice

**Logged**: 2026-11-29T15:42:00+08:00
**Priority**: medium
**Status**: resolved
**Area**: tests

### Summary
「新字段不得回填历史」类守卫的时间切分点必须用**功能上线日常量**，不能用运行当天；否则上线当天正常产出的记录隔几天就会被误判成历史回填。

### Details
- `test_market_linkage.js` 原用 `todayISO = sr.todayStr()` 切分，11-27 #059 上线当天生成的 13 份带 `marketLinkage` 记录，到 11-29 全被划进「历史」→ 全量 187/188。
- 落盘探针先于改守卫执行：带字段 13 份全为 11-27，上线前 133 份零字段，证明业务数据正确。
- 修复为 `LINKAGE_LAUNCH_DATE = '2026-11-27'`：上线前零字段、上线后带字段为预期，复跑 50/0。

### Suggested Action
凡写「历史不回填」守卫，先确定并写死上线日期常量，断言文案同时写出该常量；不要用 `today` / `now` 做跨天不稳定的时间切分。

### Metadata
- Source: error
- Related Files: scripts/test_market_linkage.js
- Tags: test-isolation, time-cutoff, no-backfill, regression-guard
- See Also: ERR-20261129-003, LRN-20261110-001

---

## [LRN-20261129-007] best_practice

**Logged**: 2026-11-29T15:52:00+08:00
**Priority**: high
**Status**: resolved
**Area**: backend | tests

### Summary
新增输出字段时必须在「正常生产路径」验证，不能只改兜底分支就认为接线完成；静态守卫也要断言主路径，否则全绿但线上缺字段。

### Details
- #061 初版把 PEG 口径字段写进 `legacyFundamentalAnalysis()`，但线上 `fundamentalAnalysis()` 正常委托 `computeFundamentalScore()`，导致 `/api/analysis/600460` 的 `fundamental.metrics` 只有 `peg`，缺 `pegDate/pegSource/pegPeTtm`。
- 纯静态守卫扫描 `lib/analysis.js` 命中 legacy 文本就 27/0 通过，无法发现主路径漏接；是「测试通过 ≠ 线上生效」的实例。
- 修复放在两路径共同出口 `fundamentalAnalysis()`，统一补口径字段 + `persistPeg()`；守卫新增「新引擎正常路径同样透出」断言；在线 API 复跑三字段齐全。

### Suggested Action
①动手前先画清调用链（正常路径 / 兜底路径 / 共同出口）；②字段写入共同出口，避免只改 fallback；③守卫至少一条主路径断言；④改完必须打一次真实接口看字段，不只看源码断言。

### Metadata
- Source: error
- Related Files: lib/analysis.js, scripts/test_peg_data.js
- Tags: wiring, main-path-vs-fallback, online-probe, guard-blindspot
- See Also: ERR-20261129-004, LRN-20261110-001

---

## [LRN-20261129-008] correction

**Logged**: 2026-11-29T15:55:00+08:00
**Priority**: medium
**Status**: resolved
**Area**: docs

### Summary
汇报在线核验结果时必须把股票代码/名称紧贴数值写明；用户拿另一只股票的截图对照时会把不同标的的样本值误认为同一只股票的数据错误。

### Details
- 上条汇报写「`/api/analysis/600460` 返回 `pegPeTtm=63.597`」，但正文没有突出这是士兰微样本；用户截图是中国平安 `601318`，看到 PE(TTM)=10.11，质疑取数错误。
- 复核：`601318` 脚本输出 `peg=1.6298 / pegPeTtm=10.1058 / date=2026-11-27`，在线 API 同值，四舍五入即截图 10.11；`600460` 才是 63.597。代码与数据均正确，错在汇报样本标注不够醒目。
- 用户以截图指认时，默认他对照的是截图中的同一标的，不能期望他从 URL 里的数字代码自行映射标的。

### Suggested Action
凡列多个标的的实测数值，一律写成「股票代码（名称）：字段=值」的整行格式；只举一个样本时也要在句首写明标的，禁止把裸数值放进总结段。

### Metadata
- Source: user_feedback（2026-11-29 15:37 截图）
- Related Files: SESSION-STATE.md, scripts/stock_value_em.py
- Tags: reporting, sample-attribution, screenshot-diagnosis
- See Also: LRN-20261129-005

---

## [LRN-20261129-009] correction

**Logged**: 2026-11-29T16:12:22+08:00
**Priority**: high
**Status**: resolved
**Area**: backend | data

### Summary
财务历史落库必须按「财报是否直接披露 + 免费平台是否保存历史」裁剪白名单；不能把全部关键财务指标都做本地快照，否则把权威财报时序复制成第二数据源，反制造一致性风险。

### Details
- 用户裁决 #062：只持久化 PE(TTM)、PEG、滚动归母净利润(TTM) 这类财报不披露、免费平台不保历史的累计/滚动值；PB/PS/ROE/毛利率/负债率等财报可回溯指标仍走原权威源。
- 白名单收敛为 3 项，写入 `series` 表（`as_of/source/fetched_at` + `extra.status`），不新增 schema；同月同日 ready 幂等跳过。
- 同比/环比读月末快照；历史不足时返回「已有 N 期、需 M 期」，而不是旧文案「无同比口径」或估算值。

### Suggested Action
设计本地持久化前先做「三问」：财报是否披露？平台是否保历史？当前缺口是否因此产生？三问都指向本地缺口才入库；其余指标保持单一权威源，避免数据分叉。

### Metadata
- Source: user_feedback
- Related Files: lib/financeHistory.js, lib/metricAnalysis.js, server.js
- Tags: data-scope, whitelist, single-source, no-backfill
- See Also: LRN-20261110-001, LRN-20261129-005

---

## [LRN-20261129-010] best_practice

**Logged**: 2026-11-29T16:16:00+08:00
**Priority**: medium
**Status**: resolved
**Area**: tests | backend

### Summary
空 catch 守卫失败时，正确动作是补齐错误处理并把错误变成可追踪状态；抬高基线、只删新文件、或用注释伪装非空 catch 都是规避，不是修复。

### Details
- #062 新增代码中的 catch 即便写了 `return null` 也应留下 `lastError` 这类可查状态，否则排障时仍不知失败原因。
- 扫描器位置变化会让原先被跳过的旧空 catch 暴露；这次 `rotateLogIfLarge` 4 处旧空 catch 一并补 `console.error`，总数回落到基线 140。
- 从基线 140 到 144 的差额不是「新模块 4 个 bug」，但要如实修到 ≤ 基线，不改基线文件。

### Suggested Action
新增任何 catch：① 要么处理并向上返回明确状态；② 要么写日志/状态变量；③ 禁止 `{ /* ignore */ }`；④ 守卫失败先定位行号再改，不碰基线。

### Metadata
- Source: error
- Related Files: scripts/test_swallow_catch_guard.js, lib/financeHistory.js, server.js
- Tags: empty-catch, guard-baseline, error-visibility
- See Also: ERR-20261129-005

---
