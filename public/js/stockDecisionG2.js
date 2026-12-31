/**
 * public/js/stockDecisionG2.js — 第 47 条 S3：G2 可买判定（五标准）
 * ==================================================================================
 * 为什么要有它：G1（stockDecisionRules.js）只做「高估→不建议 / 低估+非看跌+基本面≥60→可考虑」的三档查表，
 * 不看行业景气、不看技术面、不看长期走势，用户 47 条的要求是「可买判定要讲清楚哪几条标准满足了」。
 * G2 在同一批既有数据上加两条标准（行业景气 / 技术面长期），并把结论从「黑箱一句话」变成「逐条核对」。
 *
 * 口径演进：
 *   [第51条] 命中数 → 六档直映（5→优质股…0→远离地雷），且「高估」一票否决。
 *   [第53条] 命中数 → **计分制**：正面 +1（打勾）/ 中性 0（不打勾也不打叉）/ 负面 -1（打叉），
 *            总分 -5~+5，按总分出三档：3~5 建议买入 / 0~2 审慎买入 / -5~-1 不建议买入；
 *            **高估前置否决删除**——「高估」只记 -1 分，五标准照常打分、按总分出档（用户 16:33:46 裁决）。
 *   [第55条] ① 估值 → **位置法**：`fairValueRange` + `currentPrice` 比位置（与 deepCharts.js:963 同式算分位）。
 *   [第69条] **判定逻辑内化（批次一）**：
 *            - 每项由「一个计分点 + 若干解释点/供料点」组成，项分由计分点聚合而来（`aggregatePoints`）；
 *            - v1 每项**只有 1 个计分点**，规则③ 单点等价性保证**分数与今日逐股完全一致**；
 *            - 每项渲染为 `<details>` 折叠：标题行只留「项名 + 项分 + 一句结论 + 可判 X/Y 点」，
 *              判定解释收进展开区（用户 69 条第 1 轮原话：长解释做成隐藏展示）；
 *            - 折叠正文由固定模板填现有字段值产出，**不出现方法论原文、不调 AI 生成解释**（第 2 轮两行明令）；
 *            - ⑥ 参考锚点块：不打分、不进总分，落在段③（见 `buildAnchorBlock`）。
 *            口径版本号：`G2_DECISION_SCHEMA_VERSION = '20261215-a'`（07 §四 S1）。
 *
 * 与 G1 的关系（13 卡 H6，不得越线）：
 *   - G1 模块（stockDecisionRules.js）**不删、不改**，SAFETY_MARGIN / FUNDAMENTAL_SCORE_THRESHOLD 常量**不迁移**；
 *   - G2 仅在 window.StockDecisionG2 加载成功时接管段① 主判定；未加载时 newStockDecision.js 回落到 G1.decide()（降级展示）；
 *   - 段③ 进场锚仍用 G1 的 SAFETY_MARGIN（常量留在 G1），G2 不碰价位计算（⑥ 块只读它算好的值）。
 *
 * 五标准（每一项三值打分或不可判，不可判的**不进总分也不进分母**，绝不默认给 0 分）：
 *   ① 估值      **位置法优先**（第55条）：深析快照价 vs 合理区间 → 低于下沿 +1 / 区间内 0 / 高于上沿 -1
 *               回退：overallRating ∈ {低估,合理,高估} → +1/0/-1（无区间的老路径行为不变）
 *               两者都不可用 → 不可判
 *   ② 行业景气   industry-prosperity verdict.tone：bull +1 / neutral 0 / bear -1（NO_SW2_SECTOR 等 → 不可判）
 *   ③ 基本面    analysis fundamental.score：≥60 记 +1 / <60 记 -1               （无分数 → 不可判）
 *   ④ 技术面    price-action data.longTerm.verdict：上行 +1 / 震荡 0 / 下行 -1    （未取到 → 不可判）
 *               [第53条 16:32:56] **只看长期**；当日方向（看涨/看跌/震荡）不进判定、不进 note、不进 source
 *   ⑤ 长期走势   long-term-judgment verdict：看多 +1 / 中性 0 / 看空 -1          （AI 未算完/无数据 → 不可判）
 *
 * 兜底（第51条 ③A 保留）：一条都判不了（judged === 0）→ 「观察」，不硬给档位。
 *
 * 三套枚举锚点（H8，严禁混用；只认下列字面值，其它一律按「不可判」处理，不猜测、不做同义词映射）：
 *   当日方向（stockDecisionRules.js）  看涨 / 看跌 / 震荡      ← 第53条起 G2 不再使用（ENUMS 常量保留导出）
 *   技术面长期（priceAction.js）        上行 / 下行 / 震荡
 *   长期判断（longTermJudgment.js）     看多 / 看空 / 中性
 *
 * 导出：window.StockDecisionG2 = { judge, summaryText, buildVerdictBlock, buildChecklistHtml,
 *                                  buildAnchorBlock, aggregatePoints, css, ENUMS, SCORE_TABLE,
 *                                  VERSION, G2_DECISION_SCHEMA_VERSION }
 */
(function () {
  'use strict';

  var VERSION = 'r55-v1';
  // [第69条 S1] 判定口径版本号：改「计分点身份 / 聚合规则 / 折叠模板」= 改口径，必须升这里。
  //   与 APP_VERSION（服务+页面缓存戳）、DECISION_SCHEMA_VERSION（决策链）三个版本号互不同步。
  // [第70条] 升 a→b：feed 点折叠模板从「恒 FEED_TEXT」变为「有供料值时显示值 + 日期 + 来源」。
  // [第71条] 升 b→c：val.peers 由「恒等外部供料」改为四态（外部同行均值 / 内部东财行业均值 / 双双无效回落），
  //   显示名改「PE 行业均值」；折叠模板本身未变，改的是取值来源与文案口径。
  // [第72条] 升 c→d：tech.pattern 由「恒等外部供料（role=feed）」改为内部现成数据四态对拍，
  //   role 静态改 'explain'（不进聚合分母，分数零变动）；两指标方向冲突不仲裁，走态 2'。
  // [第90条] 升 d→e：保险股分支 7 项（①②③ 三关 feedscore、④–⑦ 原四项）、前置否决 gateVeto、
  //   ±7 档位表、长文本原文照登；非保险股输出不变（仅本版本号变化）。
  // [第91条] 升 e→f：证券股分支 7 项（①②③ 三关 feedscore、④–⑦ 原四项；删 ⑤ 长期走势）、
  //   ① hollow 前置否决 gateVeto、±7 档位表、Q6 三关全缺落「观察」、长文本原文照登；保险/非证券输出不变。
  // [第92条] 升 f→g：IVD（圣湘生物）分支 10 项（六维 ①–⑥ feedscore + 原四项 ⑦–⑩；删 ⑤ 长期走势）、
  //   六维统一 confirm/watch/risk 各 ±1、±10 档位表、不设 gateVeto、六维全缺落「观察」；非 IVD 输出不变。
  var G2_DECISION_SCHEMA_VERSION = '20261215-g';

  // 三套枚举：逐字锚定既有模块，改这里=改口径，必须同步升 DECISION_SCHEMA_VERSION
  // [第53条] sameday 仅保留导出（其它模块口径），G2 判定不再读取
  var ENUMS = {
    sameday: ['看涨', '看跌', '震荡'],   // stockDecisionRules.js VERDICTS
    tech: ['上行', '下行', '震荡'],       // priceAction.js longTerm.verdict
    longTerm: ['看多', '看空', '中性']    // longTermJudgment.js VERDICT_LABEL
  };

  // [第53条 S1] 三档总分表：按总分区间取文案与色调（满分 +5、最低 -5；0 分归「审慎买入」）
  var SCORE_TABLE = [
    { min: 3, max: 5, verdictText: '建议买入', tone: 'yes' },
    { min: 0, max: 2, verdictText: '审慎买入', tone: 'watch' },
    { min: -5, max: -1, verdictText: '不建议买入', tone: 'no' }
  ];
  var FUNDAMENTAL_MIN = 60;   // 与 G1 同值（只读比对，不迁移常量）
  var SCORE_MIN = -5;
  var SCORE_MAX = 5;

  // 三值映射（不认识的取值一律 null = 不可判，不做同义词映射）
  var VALUATION_SCORE = { '低估': 1, '合理': 0, '高估': -1 };
  var TECH_SCORE = { '上行': 1, '震荡': 0, '下行': -1 };
  var LONGTERM_SCORE = { '看多': 1, '中性': 0, '看空': -1 };

  // ---------------------------------------------------------------- [第90条] 保险股专属分支
  // 只对「自选股里的保险股」（input.insurance === true）生效；缺省/false 走原五标准路径，一字不改。
  // 三套枚举逐字锚定 decisionFeed.js 的 INSURANCE_*_ENUM（不做同义词映射，未知 token 一律 null = 不可判）。
  var INSURANCE_ENUMS = {
    spread: ['safe', 'observe', 'veto'],
    nbv: ['pass', 'slow', 'shrink'],
    pev: ['confirm', 'watch', 'trap']
  };
  var INSURANCE_SCORE = {
    spread: { safe: 1, observe: 0, veto: -1 },
    nbv: { pass: 1, slow: 0, shrink: -1 },
    pev: { confirm: 1, watch: 0, trap: -1 }
  };
  // [第90条 Q4] 保险档位表：7 项全 ±1，总分 −7~+7；④ 利差 verdict=veto 时由 gateVeto 覆盖本表
  var INSURANCE_SCORE_TABLE = [
    { min: 4, max: 7, verdictText: '建议买入', tone: 'yes' },
    { min: 0, max: 3, verdictText: '审慎买入', tone: 'watch' },
    { min: -7, max: -1, verdictText: '不建议买入', tone: 'no' }
  ];
  var INSURANCE_SCORE_MIN = -7;
  var INSURANCE_SCORE_MAX = 7;
  // 标准释义条文（07 v3 §3 逐字；页面放各关折叠「标准释义」行，每只保险股共用）
  var INSURANCE_STD_TEMPLATES = {
    spread: '① 利差安全垫——买入的前置否决项：核心看「净投资收益率 − 负债刚性成本（预定利率 / 新业务刚性负债成本）」的轧差。+1 安全：轧差为正且趋势改善或企稳。0 观察但不否决：轧差仍为正但安全垫薄或趋势恶化，不给通过确认。−1 否决：覆盖为负且没有明确的负债成本下行路径（预定利率下调 / 分红险替代 / 存量业务自然到期）→ 直接否决，P/EV 再低也不构成买入理由。',
    nbv: '② NBV 增速——增量价值是否在创造：+1 通过：增速方向与可持续性可验证（量补价、CSM 正增）。0 观察：方向不明或增速放缓待验。−1 不通过：NBV 连续多期负增长，且看不到负债端产品结构或渠道效率改善的路径。',
    pev: '③ P/EV 估值——价格是否已反映足够悲观的情形：+1 确认：P/EV 处历史较低分位，且利差安全垫未击穿、NBV 增速企稳或转正。0 折价合理：低估值成立但部分折价是合理的。−1 价值陷阱：低 P/EV 是因为利差安全垫正在消失。'
  };
  var INSURANCE_VETO_TEXT = '第一关否决：利差安全垫为负且无负债成本下行路径（P/EV 再低亦不构成买入理由）';

  // ---------------------------------------------------------------- [第91条] 证券股专属分支
  // 只对「自选股里的证券股」（input.securities === true）生效；缺省/false 走原路径，一字不改。
  // 三套枚举逐字对齐 decisionFeed.js 的 SECURITIES_*_ENUM（未知 token 一律 null = 不可判）。
  // 注意：pb 的 trap 与保险 ③ 的 trap 同名不同义，禁跨表复用（按 (dim,token) 查本表）
  var SECURITIES_ENUMS = {
    roe: ['solid', 'watch', 'hollow'],      // ① ROE 含金量
    pb: ['confirm', 'watch', 'trap'],       // ② PB-ROE 匹配
    struct: ['advance', 'watch', 'stall']   // ③ 业务结构演进
  };
  var SECURITIES_SCORE = {
    roe: { solid: 1, watch: 0, hollow: -1 },
    pb: { confirm: 1, watch: 0, trap: -1 },
    struct: { advance: 1, watch: 0, stall: -1 }
  };
  // [第91条 Q4＝甲] 证券档位表：7 项全 ±1，总分 −7~+7；① verdict=hollow 时由 gateVeto 覆盖本表
  var SECURITIES_SCORE_TABLE = [
    { min: 4, max: 7, verdictText: '建议买入', tone: 'yes' },
    { min: 0, max: 3, verdictText: '审慎买入', tone: 'watch' },
    { min: -7, max: -1, verdictText: '不建议买入', tone: 'no' }
  ];
  var SECURITIES_SCORE_MIN = -7;
  var SECURITIES_SCORE_MAX = 7;
  // 标准释义条文（00-原话 第 1 轮程序化抽取；α 原字符、不可见字符零删改）
  // 静态摘要（「证券股判定摘要」表 + 「最典型的误判」段）：只作说明文案，不单独计分
  var SECURITIES_STD_TEMPLATES = {"roe":"第一关：ROE 的可持续性——拆解“含金量”，而非只看水平\n \n券商 ROE 的绝对水平容易产生误导。2025年上市券商加权平均 ROE 约6.91%，头部券商如国泰海通、中信证券、招商证券分别达到11.1%、9.8%、9.2%。但同样是10%的 ROE，如果主要由自营方向性收益驱动，与主要由经纪、资管、投行等轻资本业务驱动，其可持续性和应得的估值倍数完全不同。\n \n判定核心是轻资本业务收入占比与 ROE 稳定性的关系。2025年券商板块轻资本业务收入占比约47%，但近15年轻资本业务 CAGR 仅约4.0%，远低于净资产12.6%的增速，这意味着行业整体 ROE 中枢被重资本扩张所摊薄。轻资本业务占比高且增速能跟上净资产扩张的公司，ROE 的“含金量”更高；反之，重资本业务占比越高、盈利越依赖市场方向，ROE 的可持续性折价应越大。‌￼\n \n否决条件：ROE 的改善主要来自自营方向性收益或一次性投资收益，轻资本业务收入停滞或费率持续下行，且没有明确的业务结构转型路径。这类 ROE 在方向逆转时会迅速回吐，对应的低 PB 是合理的。","pb":"第二关：PB 与 ROE 的匹配——低 PB 本身不是理由\n \n券商的估值锚是 PB，但 PB 必须与 ROE 的结构和质量联合解读。历史经验提供了一个参照：当上市券商年化 ROE 处于7%—8%区间时，证券指数 PB 通常在1.75—2倍；ROE 预期上行时靠近上沿，反之靠近下沿。当前（2026年初）板块 PB 约1.39倍，对应 ROE 约8.7%，明显低于历史同 ROE 水平下的1.62—2.15倍区间。这一背离本身说明：市场定价的不是“ROE 有多高”，而是“这个 ROE 能持续多久、有多少是运气”。‌￼‌￼\n \n买入确认信号：PB 处于历史低位，同时 ROE 的构成中轻资本业务贡献在提升、自营非方向化转型有可验证的进展、或杠杆利用效率在改善。低 PB 只有在 ROE 质量同步改善的背景下，才构成买入意义上的“错配”；若低 PB 对应的是 ROE 质量持续恶化，则背离可以长期存在。","struct":"第三关：业务结构的演进方向——α 的来源\n \n在板块 β 属性减弱的背景下，券商个股的可识别性实际上在增强。买入判定需要确认公司正在做的事情是否指向更高的 ROE 稳定性或更高的资本效率，而非仅仅等待市场成交额放大。‌￼\n \n可验证的方向包括：财富管理与国际业务的收入占比提升（降低对通道佣金和本土方向性自营的依赖）、自营非方向化转型的进展（做市、衍生品等资本消耗型但收益相对可预测的业务）、以及杠杆利用效率——头部券商在资本约束边际放松后，能否将增量杠杆配置到高 ROE 方向，而非低效扩张。‌￼‌￼\n \n否决条件：业务结构长期停留在“经纪通道 + 方向性自营”的同质化模式，轻资本业务增速持续跑输净资产增速，且没有可见的转型抓手。这类公司即使 PB 跌破1倍，其折价也可能是结构性的而非周期性的。"};
  var SECURITIES_SUMMARY_TEXT = "证券股判定摘要\n层级 核心问题 买入确认条件 否决条件\nROE 含金量 盈利中有多少是可持续的 轻资本占比提升或自营非方向化有进展 ROE 改善靠方向性自营，轻资本停滞\nPB-ROE 匹配 低 PB 是否对应被低估的 ROE 质量 低 PB + ROE 质量在改善 低 PB 对应 ROE 质量持续恶化\n业务结构演进 是否在构建更高的 ROE 稳定性 财富管理/国际/做市等方向收入占比提升 停留在同质化通道+方向性模式\n \n最典型的误判：看到 PB 处于历史低位就判定“便宜”，却忽略了市场对“看天吃饭”的 ROE 给予结构性折价可能是理性的；低 PB 只有在 ROE 的可持续性出现可验证改善时，才转化为买入依据。";
  var SECURITIES_VETO_TEXT = '第一关否决：ROE 含金量不通过（改善主要来自自营方向性收益或一次性投资收益，轻资本停滞或费率持续下行），低 PB 亦不构成买入理由';

  // ---------------------------------------------------------------- [第92条] IVD（圣湘生物）专属分支
  // 只对「自选股里的 IVD 白名单股」（input.ivd === true）生效；缺省/false 走原路径，一字不改。
  // 六维统一枚举 confirm/watch/risk，按 (dim,token) 查 IVD_SCORE，严禁与保险/证券表复用或跨表流转。
  var IVD_ENUMS = {
    install: ['confirm', 'watch', 'risk'],
    price: ['confirm', 'watch', 'risk'],
    volume: ['confirm', 'watch', 'risk'],
    localization: ['confirm', 'watch', 'risk'],
    cashflow: ['confirm', 'watch', 'risk'],
    overseas: ['confirm', 'watch', 'risk']
  };
  var IVD_SCORE = {
    install: { confirm: 1, watch: 0, risk: -1 },
    price: { confirm: 1, watch: 0, risk: -1 },
    volume: { confirm: 1, watch: 0, risk: -1 },
    localization: { confirm: 1, watch: 0, risk: -1 },
    cashflow: { confirm: 1, watch: 0, risk: -1 },
    overseas: { confirm: 1, watch: 0, risk: -1 }
  };
  // [第92条 Q2=甲] IVD 档位表：六维各 ±1 + 原四项各 ±1，总分 −10~+10；不设 gateVeto
  var IVD_TABLE = [
    { min: 6, max: 10, verdictText: '建议买入', tone: 'yes' },
    { min: 0, max: 5, verdictText: '审慎买入', tone: 'watch' },
    { min: -10, max: -1, verdictText: '不建议买入', tone: 'no' }
  ];
  var IVD_SCORE_MIN = -10;
  var IVD_SCORE_MAX = 10;
  // 标准释义条文（00-原话 第 1 轮通用框架，程序化抽取；URL 原样保留）
  var IVD_STD_TEMPLATES = {"install":"装机与单机产出：用“存量装机 × 单机产出”量化收入基础\nIVD的收入高度后置到试剂复购环节，装机是先行指标，单机产出是质量指标。两者都可量化：\n单机试剂产出是迈克生物等公司在调研中直接披露的经营指标。其披露的口径是：免疫单机平均试剂产出约20万元，流水线平均超100万元，大型流水线可达150万元。这意味着“装机增长但单机产出下滑”可以被直接计算和识别——如果一家公司中大型机占比在提升但整体单机产出停滞，说明新增装机可能集中在低产出场景，收入基础在质量上并未加固。https://basic.10jqka.com.cn/300463/#7211024030765996167\n装机结构同样可量化。2025年国内化学发光装机1462台，大型机占比79.14%；面向市场销售的试剂覆盖250项，服务三级医院1930家。迈瑞对“突破大客户”的定义本身就是量化的：试剂量至少要达到医院使用总量的30%以上才算突破，其定位的2200多家双大客户中，截至三季度末突破70家；TLA流水线国内装机180套，发光高速机CL-8000i装机超700台，全年预计超1000台。这些数字直接构成了“装机质量”的量化分母。https://basic.10jqka.com.cn/300760/#11464769633427455544 https://www.leadleo.com/wiki/brief/692822550701357bc6a2607f#2\n另一个可计算的先行指标是仪器收入与试剂收入的增速差。迈克生物2026年上半年大型仪器出库1856台，仪器销售收入同比+54.46%，而自主试剂收入同比-8.08%。仪器先行、试剂滞后的缺口，本身就是一个量化信号：它提示装机正在发生，但试剂放量尚未兑现，后续需要观察这个增速差的收敛节奏。https://basic.10jqka.com.cn/300463/#7211024030765996167","price":"集采与价格：不只看降幅，要看“量价对冲后的毛利率残值”\n集采降幅是公开数字——化学发光肿标+甲功联盟集采平均降幅50%以上，江西生化集采平均降幅约70%，HPV核酸检测试剂集采后销量小幅上升但营业收入大幅下降。但真正可量化的判定，不是降幅本身，而是降价发生的位置和集采后仍能保留的毛利率。https://paper.cnstock.com/html/2026-06/09/content_2229129.htm#1 https://www.leadleo.com/mobile/wiki/brief/692822550701357bc6a2607f#3\n迈克生物提供了一个可直接对照的量化截面：自主试剂毛利率77.46%，在集采大背景下仅下降2.35个百分点；同时核心原料自给率提升至70%以上，成本管控对冲了价格压力。这意味着“集采对利润的冲击”可以被量化为：（集采后毛利率 − 刚性费用率）是否仍为正，以及毛利率降幅是否在收窄。迈克2026年上半年自主试剂出厂价同比仍为下降，但降幅较2025年全年明显收窄，这也是一个可追踪的边际量化信号。https://basic.10jqka.com.cn/300463/#7211024030765996167\n更底层的量化指标是核心原料自给率。化学发光试剂的成本结构高度受制于抗原抗体、诊断酶、磁珠等上游原料，原料自主程度直接决定试剂成本与质量的可控程度。迈瑞已覆盖从生物原材料到试剂产品的完整环节，多个免疫试剂项目使用自产原料。自给率每提升一个台阶，就是在集采降价环境中多保留一块毛利率缓冲，这是一个可以逐期追踪的量化变量。https://www.leadleo.com/wiki/brief/692822550701357bc6a2607f#2","volume":"量端压力：DRG/DIP的量化传导，可以用“测试量增速 vs. 收入增速”来度量\nDRG/DIP从量端独立施压，但“量”本身是可以量化的。一个可直接构造的指标是试剂测试量增速。迈克生物2026年上半年免疫试剂测试量同比+7.56%，临检+5.83%，仅生化因集采影响-2.96%；而同期自主试剂收入是-8.08%。测试量为正、收入为负的“剪刀差”，精确地分离出了两个因素：量端在集采和DRG下仍有真实临床需求支撑（免疫测试量仍在增长），收入下滑的主因是价格而非需求消失。https://basic.10jqka.com.cn/300463/#7211024030765996167\n行业层面的对照数据同样可量化：2025年国内免疫诊断市场规模302亿元，同比-20.00%，但化学发光试剂销量仍增长3.20%——收入承压源于价格下行，而非需求坍塌。集采地区的住院检查检验费用对照研究显示较未改革地区下降19.00%，这是DRG/DIP对单次检验费用量级的量化锚点。https://www.leadleo.com/wiki/brief/692822550701357bc6a2607f#2\n因此，量端压力的量化判定不是“DRG有没有影响”，而是：测试量增速是否转负、以及测试量增速与收入增速的剪刀差是在收窄还是在走阔。如果测试量维持正增长而收入降幅收窄，说明价格端的边际改善在传导；如果测试量本身转负，则量价双杀，判定应直接降级。","localization":"国产替代深度：从“装机台数占比”下沉到“试剂份额”和“高速机单机产出”\n装机占比是一个容易获得的量化数字，但框架反复提示它不充分。真正可量化的替代深度指标是试剂收入份额和高速机/流水线的单机产出。\n迈瑞的量化目标直接给出了可追踪的刻度：核心IVD业务（化学发光、生化、凝血）国内市占率要从10%提升至20%（三年目标）；进口品牌在化学发光领域占有率仍超过60%，凝血更高，且份额高度集中在大样本量医院。国产全自动化学发光系统已占国内检测量约55%—65%，约五年前为35%—45%；二级及三级医院的国产与进口装机比已从约四比六转向六比四。行业化学发光国产化率目前约20%，进口品牌在三级医院高端市场仍占主要份额。https://basic.10jqka.com.cn/300760/#11464769633427455544 https://www.leadleo.com/mobile/wiki/brief/692822550701357bc6a2607f#3 https://www.indexbox.io/zh-hans/store/china-automatic-chemiluminescence-immunoassay-system-market-analysis-forecast-size-trends-and-insights/#1\n这些数字构成了一个可计算的替代进度条：国产试剂收入份额是否在向国产化率的上限收敛、进口品牌在三级医院的试剂份额是否在下降、国产高速机在高端客户中的单机试剂产出是否在向上追赶。迈瑞在上海某头部三甲医院替换进口品牌后，一套免疫流水线加凝血流水线预计带来的年化试剂产出超千万，这就是“替代深度”的一个可量化样本，而不仅仅是“又装了一台机器”。https://basic.10jqka.com.cn/300760/#11464769633427455544","cashflow":"渠道现金流：应收账款周转天数是IVD最刚性的量化预警\n上一轮提到的渠道风险，在量化上是最直接可计算的。应收账款周转天数和经营性现金流与净利润的匹配度，是IVD框架中门槛最清晰的量化指标。\n安图生物的披露提供了一个可参照的分层基准：整体应收账款周转天数103天，其中经销业务52天，直销业务361天。经销与直销的周转天数差异巨大，意味着应收账龄的恶化程度高度取决于渠道结构，不能只看合并数字。行业层面的压力同样可量化：IVD上市公司经营现金流净额2024年较2022年缩水37%，应收账款周转率降至1.67次，回款周期延长至216天。https://www.bseinfo.net/disclosure/2026/2026-03-13/1773387018_675677.pdf#22 https://www.caclp.com/article/?detail_13560.html#1\n个股层面的极端值展示了量化的预警效力：明德生物应收账款周转天数843天（约2.3年），远超百家医疗器械企业136天的平均水平，周转率仅0.45次/年，这是利润表尚未充分反映、但现金流已经确认的实质性恶化。积极的边际信号同样可量化：万孚生物2026年Q2应收账款周转天数缩短39天至127天，经营性现金流由负转正至4.24亿元。https://www.sohu.com/a/960844743_115362#1 https://vipwt1.cfi.net.cn/p20261001000095.html#1\n可操作的量化阈值：应收账款周转天数是否持续走阔、经销/直销渠道的周转天数是否出现结构性恶化、经营性现金流净额/归母净利润是否持续低于1。任一条件持续成立，买入判定应直接降级。","overseas":"出海质量：注册证数量、海外收入占比、区域分散度\n出海的量化不只看海外收入增速，而要看准入资产的积累和收入的地理分布。\n迈克生物2026年上半年海外收入1.39亿元，同比+28.80%；经销商从370余家扩展至430余家，覆盖国家从近100个扩展至102个；新增注册证从2025年全年的106项大幅增至上半年的251项。但海外当前以仪器销售为主，海外毛利率降至24.97%（2025年全年为51.38%），这是“装机先行、试剂滞后”在海外重演的一个可量化截面——仪器先出海，试剂复购的毛利率要等装机存量积累到一定程度才能兑现。https://basic.10jqka.com.cn/300463/#7211024030765996167\n基蛋生物的量化口径是：覆盖约130个国家和地区，超过500家经销商，累计取得近4600个产品入境许可。理邦仪器的数据显示迈瑞国际收入占比首次冲到53%，海外反超国内，这是收入结构位移的一个清晰量化节点。https://cnfin.com/announ/detail/index.html?announ=lc&code=603387&dannoun=lcdetail&id=842807857670#1 https://synapse.zhihuiya.com/organization/25be55af28610a94b3a650382abfa22d#2\n可构造的量化指标：海外收入占比及其趋势、新增注册证数量与存量注册证的比值（反映准入加速还是放缓）、经销商数量增速、以及海外毛利率与国内毛利率的差值（反映海外是停留在低毛利仪器销售还是正在向试剂复购迁移）。"};
  // 静态摘要（仪表盘 + 总结段 + 免责声明；只作说明文案，不单独计分）
  var IVD_SUMMARY_TEXT = "一个可量化的IVD判定仪表盘\n维度 | 可量化指标 | 量化观察方向\n装机质量 | 单机试剂产出（免疫/流水线分层）、大型机占比、仪器收入 vs 试剂收入增速差 | 单机产出稳定或上升；增速差收敛\n集采传导 | 集采后自主试剂毛利率及降幅、核心原料自给率、出厂价降幅收窄幅度 | 毛利率残值覆盖刚性费用；自给率提升\n量端压力 | 试剂测试量增速、测试量增速与收入增速的剪刀差 | 测试量维持正增长，剪刀差收窄\n国产替代深度 | 国产试剂收入份额、进口品牌三级医院份额、高速机单机产出 | 份额向国产化率上限收敛，单机产出追赶\n渠道现金流 | 应收账款周转天数（分经销/直销）、经营现金流/净利润 | 周转天数稳定或缩短，现金流匹配利润\n出海质量 | 海外收入占比、新增注册证数量、经销商数量增速、海外毛利率趋势 | 注册覆盖加速，毛利率向试剂复购迁移\nIVD框架不是没有量化角度，而是量化指标需要从经营披露的经营数据中构造，而不是直接取自通用财务比率。单机产出、测试量增速、原料自给率、分渠道应收周转天数、新增注册证数量——这些都是可以逐季追踪、可以跨公司比较、可以设定通过/否决阈值的硬数字。定性判断只发生在最后一步：这些量化信号组合在一起，指向的是“存量价值在加固”还是“在侵蚀”。\n说明：以上量化指标及数据来自公开披露和行业研究，不构成对任何具体个股的买入或卖出建议。不同公司的指标披露口径存在差异（如单机产出的统计范围、测试量的口径），跨公司比较时需先校准口径。";

  // [第69条] 「等外部供料」统一文案：一个字都不许改成 0 / 「未取数」/ 估算
  var FEED_TEXT = '等外部供料，未取到';
  // [第138条 S4] 外部供料 G2 角标判定：confidence 白名单与后端 FEED_SCHEMA.confidenceEnum 去 'unavailable' 等价（测试直接对拍，不改 decisionFeed.js；前端不 require 服务端）
  var FEED_CONFIDENCE_WHITELIST = Object.freeze(['high', 'mid', 'low']);
  function isFeedConfidence(c) { return typeof c === 'string' && FEED_CONFIDENCE_WHITELIST.indexOf(c) >= 0; }
  function isFeedVerdict(v) { return typeof v === 'string' && v.trim().length > 0; }
  /**
   * 判定决策 feed.points 是否存在「足够支撑部分参考」的供料证据：
   *   - feed.ok===true 且 expired!==true；points 必须是字典（非数组、至少 1 键）；
   *   - 普通点（含 role:'feed' / role:'feedscore'）：verdict 非空字符串且 confidence ∈ high|mid|low；
   *   - fun.m4 只按 parts 逐段判，任一段满足即 true；全 unavailable/空/非白名单不算；
   *   - 不读 g2.items[].points 与 internal 兜底点。
   */
  function hasFeedEvidence(feed) {
    if (!feed || typeof feed !== 'object') return false;
    if (feed.ok !== true || feed.expired === true) return false;
    var pts = feed.points;
    if (!pts || typeof pts !== 'object' || Array.isArray(pts)) return false;
    var keys = Object.keys(pts);
    if (!keys.length) return false;
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      var p = pts[key];
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
      if (p.internal === true) continue;
      if (key === 'fun.m4') {
        var parts = p.parts;
        if (!parts || typeof parts !== 'object') continue;
        var pk = Object.keys(parts);
        for (var j = 0; j < pk.length; j++) {
          var seg = parts[pk[j]];
          if (seg && typeof seg === 'object' && !Array.isArray(seg) && isFeedVerdict(seg.verdict) && isFeedConfidence(seg.confidence)) return true;
        }
        continue;
      }
      if (isFeedVerdict(p.verdict) && isFeedConfidence(p.confidence)) return true;
    }
    return false;
  }
  // [第69条] 逻辑止损与退出条件：静态清单（纯文本方框，不渲染 input，物理上无法联动）
  var LOGIC_STOP_LIST = ['业绩证伪', '行业逻辑逆转', '护城河实质性侵蚀', '估值透支需减仓', '盈利达标分批兑现', '行业集中度超限'];

  /**
   * [第55条] 估值位置法：深析快照价 vs 合理区间。
   *   price <  low        → 低估 +1
   *   low ≤ price ≤ high  → 合理  0
   *   price >  high       → 高估 -1
   * 区间不可用（非数 / 倒挂 / 现价缺失）→ 返回 null，由调用方回退词表。
   * 分位 p = (price − low) / (high − low) × 100，取整；与 deepCharts.js:963 同式，避免两卡口径打架。
   */
  function valuationByPosition(low, high, price) {
    var lo = numOf(low);
    var hi = numOf(high);
    var p = numOf(price);
    if (lo == null || hi == null || p == null) return null;
    if (!(hi > lo)) return null;                      // 倒挂或等宽：不可用，不硬判
    var pct = Math.round((p - lo) / (hi - lo) * 100);
    var tag = '区间 ' + lo + '–' + hi;
    if (p < lo) {
      var below = Math.round((lo - p) / lo * 1000) / 10;   // 低于下沿百分比，保留 1 位
      return { score: 1, note: '现价 ' + p + ' 低于' + tag + '下沿（低 ' + below + '%）', pct: pct, tier: '低估' };
    }
    if (p > hi) {
      var above = Math.round((p - hi) / hi * 1000) / 10;
      return { score: -1, note: '现价 ' + p + ' 高于' + tag + '上沿（高 ' + above + '%）', pct: pct, tier: '高估' };
    }
    return { score: 0, note: '现价 ' + p + ' 位于' + tag + '（分位 ' + pct + '%）', pct: pct, tier: '合理' };
  }

  // [第90条] 第二参 table 可换保险档位表；缺省仍走 SCORE_TABLE（非保险口径一字不变）
  function tierOfScore(score, table) {
    var tb = Array.isArray(table) ? table : SCORE_TABLE;
    for (var t = 0; t < tb.length; t++) {
      if (score >= tb[t].min && score <= tb[t].max) return tb[t];
    }
    return { verdictText: '观察', tone: 'watch' };   // 理论不可达：档位表必须覆盖全区间
  }

  function fmtScore(n) {
    return (n > 0 ? '+' : '') + n;
  }

  function fmt2(n) {
    var v = numOf(n);
    return v == null ? null : String(Math.round(v * 100) / 100);
  }

  function inEnum(list, v) {
    return typeof v === 'string' && list.indexOf(v) >= 0;
  }

  function numOf(v) {
    if (v == null || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  // ---------------------------------------------------------------- 考察点模型（第69条）

  /**
   * 一个考察点。
   *   role = 'score'   → 参与项内聚合（v1 每项最多 1 个）
   *   role = 'explain' → 只展示，不参与判定
   *   role = 'feed'    → 需外部供料（第70条起可接上 data/feed/decision/<symbol>.json）
   * verdict ∈ {1, 0, -1, null}；explain / feed 的 verdict 恒为 null，**不代表不可判**。
   * [第70条 N7] feed 点另挂三个展示字段（feedValue / feedAsOf / feedSource）：
   *   **供料值绝不写进 verdict**（verdict 只收 ±1/0/null，口径不破）。
   */
  function mkPoint(key, label, role, verdict, note, source, feedMeta, title) {
    var fm = feedMeta || null;
    return {
      key: key, label: label, role: role,
      verdict: (verdict === 1 || verdict === 0 || verdict === -1) ? verdict : null,
      note: note == null ? '' : String(note),
      source: source == null ? '' : String(source),
      feedValue: (fm && fm.value != null) ? String(fm.value) : null,
      feedAsOf: (fm && fm.asOf) ? String(fm.asOf) : '',
      feedSource: (fm && fm.source) ? String(fm.source) : '',
      feedUrl: (fm && fm.url) ? String(fm.url) : '',
      // [第74条 S3] 悬停解释（只加属性不占版面）；缺省空串 → 渲染层不输出 title 属性
      title: title == null ? '' : String(title)
    };
  }

  /**
   * [第69条 S2] 项内聚合，四条规则钉死（07 §四 S2）：
   *   ① 不可判计分点 / 计分点总数 >= 1/2 → 项分 = null（整项不可判，不进总分分母）
   *   ② 否则 项分 = sign(Σ verdict)
   *   ③ 单点等价性：计分点仅 1 个时，项分 == 该点 verdict（= 今日口径）
   *   ④ 不加权重、不加一票否决、不加置信度系数
   *
   * 【分母口径·必须看清】规则① 的分母取**计分点数**，不取全部考察点数：
   *   07 §三 给每项挂了 5–7 个解释/供料点，若按全部考察点算「不可判过半」，六项会全被判 null，
   *   与 07 §二第 1 条、§四 S2③（v1 分数零变动）直接冲突。按「不产生分数变动」的一侧解读。
   */
  function aggregatePoints(points) {
    var list = Array.isArray(points) ? points : [];
    var scoring = [];
    for (var k = 0; k < list.length; k++) {
      // [第90条] feedscore = 外部供料判定转写来的 ±1，按计分点同等对待（非保险股无此 role）
      if (list[k] && (list[k].role === 'score' || list[k].role === 'feedscore')) scoring.push(list[k]);
    }
    if (!scoring.length) return null;
    var nullCount = 0;
    var sum = 0;
    var avail = 0;
    for (var j = 0; j < scoring.length; j++) {
      var v = scoring[j].verdict;
      if (v === null || v === undefined) { nullCount += 1; continue; }
      sum += v;
      avail += 1;
    }
    if (nullCount / scoring.length >= 0.5) return null;   // 规则①
    if (avail === 0) return null;
    return sum > 0 ? 1 : (sum < 0 ? -1 : 0);              // 规则②
  }

  /**
   * 一条标准。score 由聚合规则算出（不再直接传入），hit 为兼容字段：
   *   +1→true、-1→false、0 与不可判→null；**渲染一律按 score 走**。
   */
  function mkItem(no, key, label, points, note, source) {
    var score = aggregatePoints(points);
    return {
      no: no, key: key, label: label,
      score: score,
      hit: score === 1 ? true : (score === -1 ? false : null),
      note: note, source: source,
      points: points || []
    };
  }

  /** 区间带描述：低于下沿 / 区间内 / 高于上沿（与位置法同族，不发明分位数字） */
  function bandOf(value, stats) {
    var v = numOf(value);
    if (v == null || !stats) return null;
    var lo = numOf(stats.low);
    var hi = numOf(stats.high);
    if (lo == null || hi == null || !(hi > lo)) return null;
    var tag = lo + '–' + hi + (numOf(stats.mean) != null ? '，均值 ' + stats.mean : '');
    if (v < lo) return v + '，低于历史区间下沿（' + tag + '）';
    if (v > hi) return v + '，高于历史区间上沿（' + tag + '）';
    return v + '，处于历史区间内（' + tag + '）';
  }

  /**
   * 输入约定（第55条起 ① 为位置法；第69条起新增 ext 解释点原料，全部**只读现有接口字段**）：
   *   fairValueLow/High  : deep-analysis sections.conclusion.fairValueRange[0]/[1]（① 位置法主依据）
   *   currentPrice       : deep-analysis sections.conclusion.currentPrice（缺则用 analysis quote.price 兜底）
   *   rating             : deep-analysis sections.conclusion.overallRating（① 无区间时的词表兜底）
   *   fundamentalScore   : analysis fundamental.score
   *   techVerdict        : price-action longTerm.verdict（第53条起只用这一项）
   *   prosperityTone     : industry-prosperity verdict.tone（bull/neutral/bear）
   *   prosperityError    : industry-prosperity 的 error（如 NO_SW2_SECTOR → 不可判）
   *   longTermVerdict    : long-term-judgment judgment.verdict
   *   ext                : [第69条] 解释点原料，字段全可选，缺即「等外部供料 / 未取到」
   *     .pe .pb .peg .roe .debtToEquity .ocfPerShare .netMargin
   *     .peStats{low,high,mean} .pbStats{low,high,mean}
   *     .dcfPerShare .dcfPremium .companyType .companyTypeName .debtLine
   *     .ma250{value,positionPct,slopeState} .ma120{value,position}
   *     .volRatio .bias5 .support{low,high,center}
   *     .prosperityDrivers[]（② 的驱动文本，原样透传）
   *     .entryAnchor（段③ 已算好的进场价，⑥ 块只读它，不重算）
   * 注：samedayVerdict 入参已按第53条 16:32:56 修订**退出本模型**，传了也不读。
   */
  function judge(input) {
    var i = input || {};
    var ext = i.ext || {};
    var rating = i.rating == null ? null : String(i.rating);
    var tech = i.techVerdict == null ? null : String(i.techVerdict);
    var lt = i.longTermVerdict == null ? null : String(i.longTermVerdict);
    var fscore = numOf(i.fundamentalScore);
    var tone = i.prosperityTone == null ? null : String(i.prosperityTone);
    // [第90条] 保险股分支开关：缺省/false → 走原五标准路径（输出一字不变）
    var isIns = !!(i && i.insurance === true);
    // [第91条] 证券股分支开关：缺省/false → 走原路径（输出一字不变）
    var isSec = !!(i && i.securities === true);
    // [第92条] IVD 分支开关：缺省/false → 走原路径（输出一字不改）
    var isIvd = !!(i && i.ivd === true);

    // ---------------------------------------------------------------- [第70条] 外部供料消费
    // 消费条件（WB-C3）：ext.feed 可能整体缺失（服务端 READ_FAILED 响应无该键），
    //   故一律写 (i.ext && i.ext.feed)，绝不写 ext.feed.ok —— undefined.ok 会抛 TypeError 打断整页。
    // expired:true = 整份不可判（过期），8 个已接点全部回落 FEED_TEXT。
    var feed = (i.ext && i.ext.feed) ? i.ext.feed : null;
    var feedOn = !!(feed && feed.ok === true && feed.expired !== true);
    var feedAsOf = (feedOn && feed.asOf) ? String(feed.asOf) : '';
    var feedSource = (feedOn && feed.source) ? String(feed.source) : '';

    /** 取一个「真有值」的供料点：整份不可用 / 过期 / 点缺席 / verdict 空 / confidence=unavailable → null */
    function feedPointOf(key) {
      if (!feedOn || !feed || !feed.points) return null;
      var p = feed.points[key];
      if (!p || typeof p !== 'object') return null;
      if (p.parts) {   // fun.m4：1 点 3 段，只要有一段有值就算「已供料」
        var any = false;
        for (var kk in p.parts) {
          if (p.parts[kk] && typeof p.parts[kk].verdict === 'string' && p.parts[kk].verdict) any = true;
        }
        return any ? p : null;
      }
      if (typeof p.verdict !== 'string' || !p.verdict) return null;
      if (p.confidence === 'unavailable') return null;
      return p;
    }

    /** [第90条] 取 longtext 原文（verdictLine / footNote）：只展示、不进计分 */
    function insTextOf(dotted) {
      if (!feedOn || !feed || !feed.texts) return null;
      var t = feed.texts[dotted];
      if (!t || typeof t.text !== 'string' || !t.text) return null;
      return t;
    }

    /** [第92条] 取 IVD longtext 原文（verdictLine）：只展示、不进计分 */
    function ivdTextOf(dotted) {
      if (!feedOn || !feed || !feed.texts) return null;
      var t = feed.texts[dotted];
      if (!t || typeof t.text !== 'string' || !t.text) return null;
      return t;
    }

    /** 造一个 feed 点：有供料值 → 值 + 日期/来源三字段；否则**一个字不改**回落原 FEED_TEXT 文案 */
    function mkFeedPoint(key, label, noFeedNote) {
      var p = feedPointOf(key);
      if (!p) return mkPoint(key, label, 'feed', null, noFeedNote, '需外部供料');
      return mkPoint(key, label, 'feed', null, label + '：' + p.verdict, '外部供料 · 未经本系统核验', {
        value: p.verdict, asOf: feedAsOf, source: feedSource, url: p.sourceUrl || ''
      });
    }

    // ---------------------------------------------------------------- [第90条] 保险三关（feedscore）
    // 供料判定 token → ±1（INSURANCE_SCORE）；未知 token / 缺供料 / 过期 → null（不可判）。
    // 供料原文 p.text 另挂 longText 只做展示，**绝不写进 verdict**（第70条口径不破）。
    var INSURANCE_NOTE = {
      spread: {
        safe: '安全（轧差为正且趋势企稳或改善）',
        observe: '观察但不否决（轧差为正但安全垫薄或趋势收窄）',
        veto: '前置否决 · 不建议买入'
      },
      nbv: {
        pass: '通过（增速企稳/转正，量补价成立）',
        slow: '放缓（仍为正但增速收窄）',
        shrink: '不通过（连续多期负增长且无改善路径）'
      },
      pev: {
        confirm: '确认（低分位＋利差安全＋NBV企稳）',
        watch: '折价合理（低分位但前两关未同时成立）',
        trap: '价值陷阱（低 P/EV 且利差安全垫消失）'
      }
    };
    var INSURANCE_TITLE = {
      spread: '净投资收益率 − 负债刚性成本（新业务预定利率/刚性负债成本）的轧差',
      nbv: 'NBV 增速：量补价是否成立、增量的可持续性',
      pev: '历史分位口径（非 pevLow/pevHigh 模型参数）'
    };

    /** 三关之一 → 计分点（role:'feedscore'）：verdict 收 ±1/0/null，供料原文另存 longText */
    function mkInsPoint(no, dim, label, feedKey) {
      var p = feedPointOf(feedKey);
      var token = (p && typeof p.verdict === 'string' && p.verdict) ? p.verdict : null;
      var sc = (token != null && Object.prototype.hasOwnProperty.call(INSURANCE_SCORE[dim], token))
        ? INSURANCE_SCORE[dim][token] : null;
      var note = (token != null && INSURANCE_NOTE[dim][token]) ? INSURANCE_NOTE[dim][token] : FEED_TEXT;
      var pt = mkPoint(feedKey, label, 'feedscore', sc, note,
        token == null ? '需外部供料' : '外部供料 · 未经本系统核验',
        token == null ? null : { value: token + '（' + p.confidence + '）', asOf: feedAsOf, source: feedSource, url: p.sourceUrl || '' },
        INSURANCE_TITLE[dim]);
      pt.longText = (p && typeof p.text === 'string') ? p.text : '';
      pt.stdText = INSURANCE_STD_TEMPLATES[dim];
      return pt;
    }

    var insSpreadToken = null;
    if (isIns) {
      var _sp = feedPointOf('ins.spread');
      insSpreadToken = (_sp && typeof _sp.verdict === 'string') ? _sp.verdict : null;
    }

    // ---------------------------------------------------------------- [第91条] 证券三关（feedscore）
    // 供料判定 token → ±1（SECURITIES_SCORE，按 (dim,token) 查本表，严禁跨表流转）；
    // 未知 token / 缺供料 / 过期 → null（不可判）。供料原文另挂 longText 只做展示，绝不写进 verdict。
    var SECURITIES_NOTE = {
      roe: {
        solid: '通过（轻资本占比高且增速跟得上净资产扩张 / 自营非方向化有进展）',
        watch: '中性（数据未分化）',
        hollow: '前置否决 · 不建议买入'
      },
      pb: {
        confirm: '确认（PB 历史低位且轻资本贡献提升 / 非方向化可验证 / 杠杆效率改善）',
        watch: '低 PB 但 ROE 质量未同步改善（背离可长期存在）',
        trap: '低 PB 对应 ROE 质量持续恶化'
      },
      struct: {
        advance: '推进（财富管理 / 国际 / 做市等方向收入占比提升、非方向化进展、杠杆配到高 ROE）',
        watch: '方向不明或混合',
        stall: '停滞（长期停留「经纪通道＋方向性自营」同质化，轻资本增速持续跑输净资产增速且无转型抓手）'
      }
    };
    var SECURITIES_TITLE = {
      roe: '轻资本业务收入占比与 ROE 稳定性：ROE 的改善是否来自可持续的轻资本业务',
      pb: 'PB 与 ROE 的结构和质量联合解读（历史分位口径）',
      struct: 'α 的来源：业务结构是否指向更高的 ROE 稳定性或资本效率'
    };

    /** 三关之一 → 计分点（role:'feedscore'）：verdict 收 ±1/0/null，供料原文另存 longText */
    function mkSecPoint(no, dim, label, feedKey) {
      var p = feedPointOf(feedKey);
      var token = (p && typeof p.verdict === 'string' && p.verdict) ? p.verdict : null;
      var sc = (token != null && Object.prototype.hasOwnProperty.call(SECURITIES_SCORE[dim], token))
        ? SECURITIES_SCORE[dim][token] : null;
      var note = (token != null && SECURITIES_NOTE[dim][token]) ? SECURITIES_NOTE[dim][token] : FEED_TEXT;
      var pt = mkPoint(feedKey, label, 'feedscore', sc, note,
        token == null ? '需外部供料' : '外部供料 · 未经本系统核验',
        token == null ? null : { value: token + '（' + p.confidence + '）', asOf: feedAsOf, source: feedSource, url: p.sourceUrl || '' },
        SECURITIES_TITLE[dim]);
      pt.longText = (p && typeof p.text === 'string') ? p.text : '';
      pt.stdText = SECURITIES_STD_TEMPLATES[dim];
      return pt;
    }

    var secRoeToken = null;
    var secPbToken = null;
    var secStructToken = null;
    if (isSec) {
      var _sr = feedPointOf('sec.roe');
      var _spb = feedPointOf('sec.pb');
      var _sst = feedPointOf('sec.struct');
      secRoeToken = (_sr && typeof _sr.verdict === 'string') ? _sr.verdict : null;
      secPbToken = (_spb && typeof _spb.verdict === 'string') ? _spb.verdict : null;
      secStructToken = (_sst && typeof _sst.verdict === 'string') ? _sst.verdict : null;
    }

    // ---------------------------------------------------------------- [第92条] IVD 六维（feedscore）
    // 供料判定 token → ±1（IVD_SCORE，按 (dim,token) 查本表，严禁跨表流转）；
    // 未知 token / 缺供料 / 过期 → null（不可判）。供料原文另挂 longText 只做展示，绝不写进 verdict。
    var IVD_NOTE = {
      install: {
        confirm: '确认（装机与单机产出同步验证）',
        watch: '观察（前置指标通过，质量指标待验证）',
        risk: '风险（装机或单机产出走弱）'
      },
      price: {
        confirm: '确认（集采后毛利率残值覆盖刚性费用且降幅收窄）',
        watch: '观察（毛利率残值尚可，需观察企稳）',
        risk: '风险（集采与价格挤压超预期）'
      },
      volume: {
        confirm: '确认（测试量正增长且剪刀差收窄）',
        watch: '观察（间接信号偏正但核心量化缺失）',
        risk: '风险（测试量转负，量价双杀）'
      },
      localization: {
        confirm: '确认（国产试剂份额提升可验证）',
        watch: '观察（装机推进，份额深度待验证）',
        risk: '风险（份额深度验证失败）'
      },
      cashflow: {
        confirm: '确认（应收周转稳定且现金流匹配利润）',
        watch: '观察（应收/利润偏高但经营现金流转正中）',
        risk: '风险（应收/利润偏高叠加经营现金流为负）'
      },
      overseas: {
        confirm: '确认（海外占比与增速形成第二曲线）',
        watch: '观察（高毛利但低体量低增速）',
        risk: '风险（海外占比与增速走弱）'
      }
    };
    var IVD_TITLE = {
      install: '存量装机 × 单机产出：装机先行指标与单机产出质量指标',
      price: '集采与价格：量价对冲后的毛利率残值',
      volume: '量端压力：测试量增速 vs. 收入增速',
      localization: '国产替代深度：试剂份额与高速机单机产出',
      cashflow: '渠道现金流：应收账款周转天数与经营现金流匹配度',
      overseas: '出海质量：注册证数量、海外收入占比、区域分散度'
    };

    /** IVD 六维之一 → 计分点（role:'feedscore'）：verdict 收 ±1/0/null，供料原文另存 longText */
    function mkIvdPoint(no, dim, label, feedKey) {
      var p = feedPointOf(feedKey);
      var token = (p && typeof p.verdict === 'string' && p.verdict) ? p.verdict : null;
      var sc = (token != null && Object.prototype.hasOwnProperty.call(IVD_SCORE[dim], token))
        ? IVD_SCORE[dim][token] : null;
      var note = (token != null && IVD_NOTE[dim][token]) ? IVD_NOTE[dim][token] : FEED_TEXT;
      var pt = mkPoint(feedKey, label, 'feedscore', sc, note,
        token == null ? '需外部供料' : '外部供料 · 未经本系统核验',
        token == null ? null : { value: token + '（' + p.confidence + '）', asOf: feedAsOf, source: feedSource, url: p.sourceUrl || '' },
        IVD_TITLE[dim]);
      pt.longText = (p && typeof p.text === 'string') ? p.text : '';
      pt.stdText = IVD_STD_TEMPLATES[dim];
      return pt;
    }

    var ivdInstallToken = null;
    var ivdPriceToken = null;
    var ivdVolumeToken = null;
    var ivdLocalizationToken = null;
    var ivdCashflowToken = null;
    var ivdOverseasToken = null;
    if (isIvd) {
      var _ivI = feedPointOf('ivd.install');
      var _ivP = feedPointOf('ivd.price');
      var _ivV = feedPointOf('ivd.volume');
      var _ivL = feedPointOf('ivd.localization');
      var _ivC = feedPointOf('ivd.cashflow');
      var _ivO = feedPointOf('ivd.overseas');
      ivdInstallToken = (_ivI && typeof _ivI.verdict === 'string') ? _ivI.verdict : null;
      ivdPriceToken = (_ivP && typeof _ivP.verdict === 'string') ? _ivP.verdict : null;
      ivdVolumeToken = (_ivV && typeof _ivV.verdict === 'string') ? _ivV.verdict : null;
      ivdLocalizationToken = (_ivL && typeof _ivL.verdict === 'string') ? _ivL.verdict : null;
      ivdCashflowToken = (_ivC && typeof _ivC.verdict === 'string') ? _ivC.verdict : null;
      ivdOverseasToken = (_ivO && typeof _ivO.verdict === 'string') ? _ivO.verdict : null;
    }

    var items = [];

    // [第92条] IVD 分支：六维 ①②③④⑤⑥ 排在原四项之前（原四项顺延为 ⑦–⑩；第 ⑤ 长期走势整项不构造）
    if (isIvd) {
      items.push(mkItem('①', 'install', '装机与单机产出',
        [mkIvdPoint('①', 'install', '装机与单机产出', 'ivd.install')],
        ivdInstallToken == null ? FEED_TEXT : (IVD_NOTE.install[ivdInstallToken] || FEED_TEXT),
        '外部供料 · 未经本系统核验'));
      items.push(mkItem('②', 'price', '集采与价格',
        [mkIvdPoint('②', 'price', '集采与价格', 'ivd.price')],
        ivdPriceToken == null ? FEED_TEXT : (IVD_NOTE.price[ivdPriceToken] || FEED_TEXT),
        '外部供料 · 未经本系统核验'));
      items.push(mkItem('③', 'volume', '量端压力',
        [mkIvdPoint('③', 'volume', '量端压力', 'ivd.volume')],
        ivdVolumeToken == null ? FEED_TEXT : (IVD_NOTE.volume[ivdVolumeToken] || FEED_TEXT),
        '外部供料 · 未经本系统核验'));
      items.push(mkItem('④', 'localization', '国产替代深度',
        [mkIvdPoint('④', 'localization', '国产替代深度', 'ivd.localization')],
        ivdLocalizationToken == null ? FEED_TEXT : (IVD_NOTE.localization[ivdLocalizationToken] || FEED_TEXT),
        '外部供料 · 未经本系统核验'));
      items.push(mkItem('⑤', 'cashflow', '渠道现金流',
        [mkIvdPoint('⑤', 'cashflow', '渠道现金流', 'ivd.cashflow')],
        ivdCashflowToken == null ? FEED_TEXT : (IVD_NOTE.cashflow[ivdCashflowToken] || FEED_TEXT),
        '外部供料 · 未经本系统核验'));
      items.push(mkItem('⑥', 'overseas', '出海质量',
        [mkIvdPoint('⑥', 'overseas', '出海质量', 'ivd.overseas')],
        ivdOverseasToken == null ? FEED_TEXT : (IVD_NOTE.overseas[ivdOverseasToken] || FEED_TEXT),
        '外部供料 · 未经本系统核验'));
    }

    // [第91条] 证券分支：①②③ 三关排在最前（原四项顺延为 ④–⑦；第 ⑤ 长期走势整项不构造）
    if (isSec) {
      items.push(mkItem('①', 'roeQuality', 'ROE 的可持续性（含金量）',
        [mkSecPoint('①', 'roe', 'ROE 的可持续性（含金量）', 'sec.roe')],
        secRoeToken == null ? FEED_TEXT : (SECURITIES_NOTE.roe[secRoeToken] || FEED_TEXT),
        '外部供料 · 未经本系统核验'));
      items.push(mkItem('②', 'pbRoeMatch', 'PB 与 ROE 的匹配',
        [mkSecPoint('②', 'pb', 'PB 与 ROE 的匹配', 'sec.pb')],
        secPbToken == null ? FEED_TEXT : (SECURITIES_NOTE.pb[secPbToken] || FEED_TEXT),
        '外部供料 · 未经本系统核验'));
      items.push(mkItem('③', 'bizStructure', '业务结构的演进方向',
        [mkSecPoint('③', 'struct', '业务结构的演进方向', 'sec.struct')],
        secStructToken == null ? FEED_TEXT : (SECURITIES_NOTE.struct[secStructToken] || FEED_TEXT),
        '外部供料 · 未经本系统核验'));
    }

    // [第90条] 保险分支：①②③ 三关排在最前（原四项顺延为 ④–⑦）
    if (isIns) {
      items.push(mkItem('①', 'spreadCushion', '利差安全垫（前置否决）',
        [mkInsPoint('①', 'spread', '利差安全垫', 'ins.spread')],
        insSpreadToken == null ? FEED_TEXT : (INSURANCE_NOTE.spread[insSpreadToken] || FEED_TEXT),
        '外部供料 · 未经本系统核验'));
      var _nbv = feedPointOf('ins.nbv');
      var _nbvTok = (_nbv && typeof _nbv.verdict === 'string') ? _nbv.verdict : null;
      items.push(mkItem('②', 'nbvGrowth', 'NBV 增速',
        [mkInsPoint('②', 'nbv', 'NBV 增速', 'ins.nbv')],
        _nbvTok == null ? FEED_TEXT : (INSURANCE_NOTE.nbv[_nbvTok] || FEED_TEXT),
        '外部供料 · 未经本系统核验'));
      var _pev = feedPointOf('ins.pev');
      var _pevTok = (_pev && typeof _pev.verdict === 'string') ? _pev.verdict : null;
      items.push(mkItem('③', 'pevValuation', 'P/EV 估值',
        [mkInsPoint('③', 'pev', 'P/EV 估值', 'ins.pev')],
        _pevTok == null ? FEED_TEXT : (INSURANCE_NOTE.pev[_pevTok] || FEED_TEXT),
        '外部供料 · 未经本系统核验'));
    }

    /** 原 ①–④ 的序号：保险/证券分支顺延为 ④–⑦，IVD 分支顺延为 ⑦–⑩，其余原样；三表互不复用 */
    function noFor(n) {
      if (!isIns && !isSec && !isIvd) return n;
      if (isIvd) return ({ '①': '⑦', '②': '⑧', '③': '⑨', '④': '⑩' })[n] || n;
      return ({ '①': '④', '②': '⑤', '③': '⑥', '④': '⑦' })[n] || n; // 保险/证券原表不动
    }

    // ---------------------------------------------------------------- [第71条 S1] PE 行业均值·四态显示矩阵
    // 07 §三 3.1（显示矩阵）/ 3.2（算术公式钉死）/ 3.3（来源标签随数据源切换）/ 3.4（内部兜底不连坐 feed）。
    // 定位：本点 role 仍是 'feed'、verdict 恒 null —— 不参与聚合、不进分母，分数零变动（§三 3.5）。
    var PEERS_LABEL = 'PE 行业均值';
    var PEERS_NOFEED = PEERS_LABEL + '：' + FEED_TEXT;

    /** 有效正数才返回数值；null/非数/0/负 一律 null（态 0 有效性闸用，M1/W1） */
    function peersPos(v) {
      var n = numOf(v);
      return (n == null || n <= 0) ? null : n;
    }

    /** 外部文案里抠第一个正数（抠不到返回 null，绝不替外部编数） */
    function peersNumIn(text) {
      var m = String(text == null ? '' : text).match(/-?\d+(?:\.\d+)?/);
      return m ? peersPos(parseFloat(m[0])) : null;
    }

    /** 相对倍数：ratio = 行业均值 ÷ 个股 PE；持平带 [0.95,1.05] → 「接近行业均值」（§三 3.2，禁写「相对低 1.01×」）*/
    function peersRelText(pe, avg) {
      var ratio = avg / pe;
      if (ratio >= 0.95 && ratio <= 1.05) return '接近行业均值';
      return (pe < avg ? '相对低 ' : '相对高 ') + fmt2(ratio) + '×（约 ' + (pe / avg * 100).toFixed(0) + '%）';
    }

    /** val.peers 四态：态 0 闸 → 态 1/3 外部优先 → 态 2 内部兜底 → 原文案 */
    function mkPeersPoint() {
      var pe = peersPos(ext.pe);           // 个股 PE（g2Ext.pe ← fundamental.metrics.pe）
      var avgIn = peersPos(ext.industryPe); // 内部东财行业均值（g2Ext.industryPe ← analysis.comparison）
      var pEx = feedPointOf('val.peers');   // 外部同行样本（可能 null / 过期不连坐内部）
      var exText = pEx ? pEx.verdict : '';
      // 态 0：个股 PE 无效，或内外均值全无 → 原文案。优先级最高，禁渲染「PE -8.20 vs 15.93」
      if (pe == null || (avgIn == null && !pEx)) {
        return mkPoint('val.peers', PEERS_LABEL, 'feed', null, PEERS_NOFEED, '需外部供料');
      }
      // 态 1 / 3：外部优先（同行样本），内部有值则作尾注（不并列两行）
      if (pEx) {
        var exNum = peersNumIn(exText);
        var noteEx = 'PE ' + fmt2(pe) + ' 倍 · 同行均值 ' + exText;
        if (exNum != null) noteEx += ' · ' + peersRelText(pe, exNum);
        noteEx += '（外部供料' + (feedAsOf ? ' · ' + feedAsOf : '') + '）';
        if (avgIn != null) noteEx += ' · 东财行业均值 ' + fmt2(avgIn);
        return mkPoint('val.peers', PEERS_LABEL, 'feed', null, noteEx, '外部供料 · 未经本系统核验', {
          value: exText, asOf: feedAsOf, source: feedSource, url: pEx.sourceUrl || ''
        });
      }
      // 态 2：内部有值、外部无 —— 只搬算术，不写任何结论词（§三 3.6）
      var noteIn = 'PE ' + fmt2(pe) + ' 倍 · 行业均值 ' + fmt2(avgIn) + ' 倍（东财行业估值）· ' + peersRelText(pe, avgIn);
      var ptIn = mkPoint('val.peers', PEERS_LABEL, 'feed', null, noteIn, 'analysis · comparison.industryAvg（东财行业均值）');
      // [第91条补丁] 态 2 为内部东财行业均值兜底（非外部供料）：标 internal，渲染为「说明」而非「缺口」
      ptIn.internal = true;
      return ptIn;
    }

    // ================= [第72条 20261215-d] 形态识别 × 多指标金叉对拍 =================
    // 定位：④ 技术面第 6 点由「恒等外部供料（role=feed）」改为内部现成数据四态对拍。
    // 取数（全部只读现成字段，不新增请求、不新增计算）：
    //   形态 ← price-action · shortTerm.pattern（实指 capitalFlow.computeVolumeIndicators 的
    //          breakout.pattern，capitalFlow.js:700-706 四值；「（近20日）」是判定窗口说明，源值不带）
    //   指标 ← analysis · technical.signals.macdSignal / kdjSignal（analysis.js:443-467）
    // **方向取自源模块 trendScore 的符号，本处不自行解释**（下表即全部映射，禁临时加同义词）。
    // role 恒 'explain'（静态，不随输入变）：不进 aggregatePoints 分母，分数零变动。
    var PATTERN_TITLE = '形态识别与多指标金叉对拍';
    var PATTERN_SRC = 'price-action · shortTerm.pattern + analysis · technical.signals';
    var PATTERN_SIGN = { '放量突破前高': 1, '放量跌破前低': -1, '缩量新高': -1, '无显著形态': 0 };
    var MACD_SIGN = { '金叉': 1, '多头': 1, '死叉': -1, '空头': -1, '中性': 0 };
    var KDJ_SIGN = { '偏多': 1, '超卖': 1, '偏空': -1, '超买': -1, '中性': 0 };
    // 三个非零形态枚举统一带「（近20日）」；「无显著形态」不加（它是结论，不是窗口描述）
    var PATTERN_20D = { '放量突破前高': 1, '放量跌破前低': 1, '缩量新高': 1 };

    function patternTextOf(raw) {
      var s = String(raw);
      return PATTERN_20D[s] ? (s + '（近20日）') : s;
    }
    /** 符号查表：不在表内返回 null（= 取值不在枚举内，绝不静默降级为 0） */
    function signOf(map, raw) {
      var v = map[String(raw)];
      return (v == null) ? null : v;
    }
    /**
     * 关系词（07 §三 3.2，2026-12-15 用户裁定后修正）：只说事实，不写「另一侧未给出方向」这类含糊话。
     *   同向（共振）/ 方向相反（不写「背离」）/ 形态为中性，仅指标给出方向 / 指标为中性，仅形态给出方向 / 均为中性，无共振
     */
    function relTextOf(p, s) {
      if (p === 0 && s === 0) return '形态与指标均为中性，无共振';
      if (p === 0) return '形态为中性，仅指标给出方向';
      if (s === 0) return '指标为中性，仅形态给出方向';
      return (p === s) ? '同向（共振）' : '方向相反';
    }

    /**
     * tech.pattern 四态 + 态 2'（07 §三 3.1）：
     *   态 0  两侧全缺 → 逐字回落 FEED_TEXT（与其余 9 个 feed 点同一文案）；
     *   态 1  形态 + 指标方向齐 → 对拍关系词；
     *   态 2  只有一侧 → 缺的一侧写「无法对拍」；形态侧缺=「形态数据未取到」，
     *         与源模块的「无显著形态」（明确结论）严格区分，禁互相退化；
     *   态 2' 两指标方向相反 → 「指标内部方向不一致，无法对拍」，不仲裁、不给方向词。
     */
    function mkPatternPoint() {
      var rawP = (ext.pattern == null) ? '' : String(ext.pattern);
      var rawM = (ext.macdSignal == null) ? '' : String(ext.macdSignal);
      var rawK = (ext.kdjSignal == null) ? '' : String(ext.kdjSignal);
      var pHas = !!rawP;
      var mHas = !!rawM;
      var kHas = !!rawK;

      // 态 0：全缺 → 原文案逐字（页面「等外部供料，未取到」字样因此点保留）
      if (!pHas && !mHas && !kHas) {
        return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
          PATTERN_TITLE + '：' + FEED_TEXT, '需外部供料');
      }

      var pTxt = pHas ? patternTextOf(rawP) : '形态数据未取到';
      var idxTxt = [mHas ? ('MACD ' + rawM) : '', kHas ? ('KDJ ' + rawK) : '']
        .filter(function (x) { return !!x; }).join(' / ');

      // 态 3：形态侧缺（指标有值也不冒充形态结论）
      if (!pHas) {
        var mS3 = mHas ? signOf(MACD_SIGN, rawM) : null;
        var kS3 = kHas ? signOf(KDJ_SIGN, rawK) : null;
        if (mS3 !== null && kS3 !== null && mS3 !== 0 && kS3 !== 0 && mS3 !== kS3) {
          return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
            PATTERN_TITLE + '：形态数据未取到；指标：' + idxTxt + ' → 指标内部方向不一致，无法对拍', PATTERN_SRC);
        }
        return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
          PATTERN_TITLE + '：形态数据未取到；指标：' + (idxTxt || '未取到') + ' → 缺形态侧，无法对拍', PATTERN_SRC);
      }

      // 态 2（形态有、指标侧不齐，含全缺）：不臆测方向
      if (!mHas || !kHas) {
        var missTxt = (!mHas && !kHas) ? 'MACD / KDJ 均未取到' : ((mHas ? 'KDJ' : 'MACD') + ' 未取到');
        return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
          PATTERN_TITLE + '：形态：' + pTxt + '；指标：' + (idxTxt ? (idxTxt + '，' + missTxt) : missTxt)
            + ' → 缺指标侧方向，无法对拍', PATTERN_SRC);
      }

      // 态 2'：两指标方向相反 → 不仲裁
      var mS = signOf(MACD_SIGN, rawM);
      var kS = signOf(KDJ_SIGN, rawK);
      if (mS !== null && kS !== null && mS !== 0 && kS !== 0 && mS !== kS) {
        return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
          PATTERN_TITLE + '：形态：' + pTxt + '；指标：' + idxTxt + ' → 指标内部方向不一致，无法对拍', PATTERN_SRC);
      }

      // 态 1：指标侧聚合（同号取号，中性不参与方向）+ 与形态对拍
      var pS = signOf(PATTERN_SIGN, rawP);
      var iS = (mS !== null && mS !== 0) ? mS : kS;
      if (pS === null || iS === null) {
        return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
          PATTERN_TITLE + '：形态：' + pTxt + '；指标：' + idxTxt + ' → 取值不在枚举内，无法对拍', PATTERN_SRC);
      }
      return mkPoint('tech.pattern', PATTERN_TITLE, 'explain', null,
        PATTERN_TITLE + '：形态：' + pTxt + '；指标：' + idxTxt + ' → ' + relTextOf(pS, iS), PATTERN_SRC);
    }
    // ================= [第72条 结束] =================


    // ① 估值：位置法优先（第55条）→ 词表兜底 → 不可判。位置法解决「评级词被覆盖成买入/卖出导致整项作废」。
    var vpos = valuationByPosition(i.fairValueLow, i.fairValueHigh, i.currentPrice);
    var vPoints = [];
    var vScoreVerdict = null;
    var vNote;
    var vSource;
    var vTitle = '';   // [第74条 S3] 悬停解释，只在位置法分支填
    if (vpos) {
      vScoreVerdict = vpos.score;
      // [第74条 S2] 主标签改「数据时点」，不再把快照价说成「现价」（07 v1.2 A-2 / W1）：
      //   插入位置＝数值之后、「位于/低于/高于」之前；数字后的空格原样保留 → 恰好一个空格接关系词。
      // [第79条 A] 盘中/收盘判定（07 §2.1 A1 修正表）——按**抓取时刻**判，不猜本机时钟：
      //   ① 当日抓当日价（fetchTime 日 == dataTime 日）：fetchTime 的 UTC+8 钟点 ≥ 15:00 → 收盘价，< 15:00 → 盘中价（取等归收盘）
      //   ② 跨日抓（fetchTime 日 > dataTime 日）：价已冻结（收盘后不再变，停牌冻结价同为最后收盘）→ 收盘价
      //   ③ fetchTime 日 < dataTime 日（未来价不可信）/ fetchTime 缺失或解析失败 → 退 A3 中立文案「数据时点」
      //   实现钉死：fetchTime 是 UTC ISO，阈值用 UTC 07:00 表示（07:00Z ≡ 15:00 北京），**禁止** getHours()（浏览器本地时区）
      //   与 new Date() 当前时刻参与判定（07 §2.1 实现约束）。
      var asOfTxt = (function () {
        if (!i.priceAsOf) return '数据时点未取到';
        var day = String(i.priceAsOf).slice(0, 10);
        var dayTxt = String(i.priceAsOf).slice(5) + ' ';
        var ft = i.priceFetchAt ? String(i.priceFetchAt) : '';
        var ftDay = /^\d{4}-\d{2}-\d{2}/.test(ft) ? ft.slice(0, 10) : '';
        var ftHm = ftDay ? ft.slice(11, 16) : '';
        if (!ftDay || !/^\d{2}:\d{2}$/.test(ftHm)) return dayTxt + '数据时点';   // 缺失/不可解析 → A3
        if (ftDay > day) return dayTxt + '收盘价';                                // 跨日抓 → 已冻结
        if (ftDay < day) return dayTxt + '数据时点';                              // 未来价 → A3
        return dayTxt + (ftHm >= '07:00' ? '收盘价' : '盘中价');                  // 同日按时点分（15:00 取等归收盘）
      })();
      vNote = vpos.note.replace(/^现价 ([\d.]+)/, '深析快照价 $1（' + asOfTxt + '）');
      // [第74条 R2] 时点不进来源串（只在主标签出现一次）；但必须保留「位置法」字样——
      //   test_r55_val_position 有「source 标注位置法，便于追溯与词表路径区分」的守卫断言（R2 的边界）
      vSource = 'deep-analysis · 深析快照价（位置法，非实时）';
      // 口径理由 + 生成时刻（生成时刻只此一处，不进主标签）
      vTitle = '判定与综合估值卡同源（第 55 条 S2），故用深析快照价'
        + (i.genAt ? ('；生成于 ' + i.genAt) : '');
    } else if (!rating) {
      vNote = '深度分析未就绪';
      vSource = 'deep-analysis · overallRating';
    } else if (rating in VALUATION_SCORE) {
      vScoreVerdict = VALUATION_SCORE[rating];
      vNote = rating;
      vSource = 'deep-analysis · overallRating';
    } else {
      vNote = '取值不在枚举内：' + rating;
      vSource = 'deep-analysis · overallRating';
    }
    vPoints.push(mkPoint('val.pos', '深析快照价 vs 合理区间（位置法）', 'score', vScoreVerdict, vNote, vSource, null, vTitle));
    // 解释点：PE 历史区间带（区间带描述，不发明分位百分数）
    if (numOf(ext.pe) != null) {
      var peBand = bandOf(ext.pe, ext.peStats);
      vPoints.push(mkPoint('val.pe', 'PE 历史区间位置', 'explain', null,
        peBand ? ('PE ' + peBand) : ('PE ' + ext.pe + '（历史区间未取到，只列现值）'),
        'deep-analysis · sections.valuation.peStats + fundamental.metrics.pe'));
    } else {
      vPoints.push(mkPoint('val.pe', 'PE 历史区间位置', 'feed', null, 'PE：' + FEED_TEXT, 'fundamental.metrics.pe'));
    }
    // 解释点：PEG（只作初筛提示，不硬判分）
    if (numOf(ext.peg) != null) {
      var pegV = numOf(ext.peg);
      vPoints.push(mkPoint('val.peg', 'PEG 初筛', 'explain', null,
        'PEG ' + pegV + (pegV < 1 ? ' < 1，初筛偏便宜；按口径只作提示，不作硬判分' : ' ≥ 1，初筛不占优；只作提示，不作硬判分'),
        'analysis · fundamental.metrics.peg'));
    } else {
      vPoints.push(mkPoint('val.peg', 'PEG 初筛', 'explain', null, 'PEG 未取到', 'fundamental.metrics.peg'));
    }
    // 解释点：PB 与行业类型
    if (numOf(ext.pb) != null) {
      var pbBand = bandOf(ext.pb, ext.pbStats);
      vPoints.push(mkPoint('val.pb', 'PB 与行业类型', 'explain', null,
        'PB ' + (pbBand || ext.pb) + '；行业类型 ' + (ext.companyTypeName || '未标注')
          + '（PB 主要服务重资产 / 周期低谷，其余类型只作参考）',
        'deep-analysis · pbStats + conclusion.companyTypeName'));
    } else {
      vPoints.push(mkPoint('val.pb', 'PB 与行业类型', 'explain', null, 'PB 未取到', 'fundamental.metrics.pb'));
    }
    // 解释点：DCF 保守锚（理论锚，不作硬判分）
    if (numOf(ext.dcfPerShare) != null) {
      vPoints.push(mkPoint('val.dcf', 'DCF 保守锚', 'explain', null,
        'DCF 每股 ' + fmt2(ext.dcfPerShare) + ' 元'
          + (numOf(ext.dcfPremium) != null ? '（现价相对其溢价 ' + fmt2(ext.dcfPremium) + '%）' : '')
          + '；DCF 高度依赖假设，只作理论锚',
        'deep-analysis · sections.dcf.perShareValue/premium'));
    } else {
      vPoints.push(mkPoint('val.dcf', 'DCF 保守锚', 'explain', null, 'DCF 明细未取到', 'deep-analysis · sections.dcf'));
    }
    // 供料点：PE 行业均值（[第71条] 内部东财行业均值兜底）、增速修正
    //   （第70条起接 data/feed/decision/<symbol>.json；无值/过期一律回落原句）
    vPoints.push(mkPeersPoint());
    vPoints.push(mkFeedPoint('val.revise', '增速修正 / PEG 陷阱', '增速修正 / PEG 陷阱：' + FEED_TEXT));
    items.push(mkItem(noFor('①'), 'valuation', '估值', vPoints, vNote, vSource));

    // ② 行业景气（[第52条 S3] 双层判定：note 由后端合成表给出，前端不再二次判断）
    var pPoints = [];
    var pVerdict = null;
    var pNote;
    if (tone && (tone === 'bull' || tone === 'neutral' || tone === 'bear')) {
      pVerdict = tone === 'bull' ? 1 : (tone === 'bear' ? -1 : 0);
      pNote = i.prosperityNote ? String(i.prosperityNote)
        : (tone === 'bull' ? '景气上行' : (tone === 'bear' ? '景气下行' : '景气中性'));
    } else {
      pNote = i.prosperityError === 'NO_SW2_SECTOR' ? '无申万二级归属，不可判'
        : (i.prosperityError === 'PROSPERITY_ANALYSIS_UNKNOWN' ? '外部证据不足，景气不可判' : '景气度未取到，不可判');
    }
    pPoints.push(mkPoint('pro.tone', '景气方向（研报 tone）', 'score', pVerdict, pNote,
      'industry-prosperity · verdict.tone（合成档）'));
    // 解释点：供需与产能（取后端给出的驱动文本原文；不给就不编）
    var pDrivers = Array.isArray(ext.prosperityDrivers) ? ext.prosperityDrivers.filter(function (s) { return s; }) : [];
    if (pDrivers.length) {
      pPoints.push(mkPoint('pro.supply', '供需格局与产能', 'explain', null,
        '驱动原文：' + pDrivers.slice(0, 3).join('；'),
        'industry-prosperity · analysis.drivers'));
    } else {
      pPoints.push(mkPoint('pro.supply', '供需格局与产能', 'explain', null,
        '本条景气结论未附驱动原文（研报未取到结构化驱动）',
        'industry-prosperity · analysis.drivers'));
    }
    pPoints.push(mkFeedPoint('pro.stage', '渗透率阶段', '渗透率阶段：' + FEED_TEXT));
    pPoints.push(mkFeedPoint('pro.capex', '资本开支周期', '资本开支周期：' + FEED_TEXT));
    pPoints.push(mkFeedPoint('pro.tech', '技术路线替代风险', '技术路线替代风险：' + FEED_TEXT));
    pPoints.push(mkFeedPoint('pro.chain', '产业链位置与利润分配', '产业链位置与利润分配：' + FEED_TEXT));
    pPoints.push(mkFeedPoint('pro.trend', '真趋势 vs 一次性主题', '真趋势 vs 一次性主题：' + FEED_TEXT));
    items.push(mkItem(noFor('②'), 'prosperity', '行业景气', pPoints, pNote,
      'industry-prosperity · verdict.tone（合成档）'));

    // ③ 基本面：≥60 记 +1，<60 记 -1（第53条保留「低于 60 记 -1」）
    var fPoints = [];
    var fVerdict = null;
    var fNote;
    if (fscore == null) {
      fNote = '评分未取到';
    } else {
      fVerdict = fscore >= FUNDAMENTAL_MIN ? 1 : -1;
      fNote = fscore + ' 分（阈值 ' + FUNDAMENTAL_MIN + '）';
    }
    fPoints.push(mkPoint('fun.score', '基本面评分', 'score', fVerdict, fNote, 'analysis · fundamental.score'));
    if (numOf(ext.roe) != null) {
      var roe = numOf(ext.roe);
      fPoints.push(mkPoint('fun.roe', 'ROE 水平', 'explain', null,
        'ROE ' + fmt2(roe) + '%，' + (roe >= 10 ? '长期不低于 10% 的门槛之上' : '低于 10% 门槛，盈利质量需打折'),
        'analysis · fundamental.metrics.roe'));
    } else {
      fPoints.push(mkPoint('fun.roe', 'ROE 水平', 'explain', null, 'ROE 未取到', 'fundamental.metrics.roe'));
    }
    if (numOf(ext.ocfPerShare) != null) {
      fPoints.push(mkPoint('fun.cash', '经营现金流', 'explain', null,
        '每股经营现金流 ' + fmt2(ext.ocfPerShare) + ' 元（为正）；现金流与净利润的匹配度需 CFO 总额与净利润比值，'
          + '本页只取到每股口径，不据此判「匹配」',
        'analysis · fundamental.metrics.operatingCashFlowPerShare'));
    } else {
      fPoints.push(mkPoint('fun.cash', '经营现金流', 'explain', null, '经营现金流未取到', 'fundamental.metrics.operatingCashFlowPerShare'));
    }
    if (ext.debtLine) {
      fPoints.push(mkPoint('fun.debt', '资产负债率与行业相称', 'explain', null,
        String(ext.debtLine), 'analysis · fundamental.dimensionLogic.health'));
    } else if (numOf(ext.debtToEquity) != null) {
      fPoints.push(mkPoint('fun.debt', '资产负债率与行业相称', 'explain', null,
        '资产负债率 ' + fmt2(ext.debtToEquity) + '%（未取到该行业合理区间，只列现值）',
        'analysis · fundamental.metrics.debtToEquity'));
    } else {
      fPoints.push(mkPoint('fun.debt', '资产负债率与行业相称', 'explain', null, '资产负债率未取到', 'fundamental.metrics.debtToEquity'));
    }
    // 供料点：4M 三段（1 点 3 段逐项列，缺段写「未供料」，不合并成一个判定值、不因缺一段整点丢弃）
    var m4 = feedPointOf('fun.m4');
    if (!m4) {
      fPoints.push(mkPoint('fun.m4', '商业模式 / 护城河 / 管理层', 'feed', null,
        '商业模式 / 护城河 / 管理层（4M）：' + FEED_TEXT, '需外部供料'));
    } else {
      var m4segs = [['businessModel', '商业模式'], ['moat', '护城河'], ['management', '管理层']];
      var m4parts = [];
      var m4url = '';
      for (var mi = 0; mi < m4segs.length; mi += 1) {
        var pp = m4.parts[m4segs[mi][0]];
        var pv = (pp && typeof pp.verdict === 'string' && pp.verdict && pp.confidence !== 'unavailable') ? pp.verdict : '未供料';
        m4parts.push(m4segs[mi][1] + '：' + pv);
        if (pp && pp.sourceUrl && !m4url) m4url = pp.sourceUrl;
      }
      var m4txt = '4M：' + m4parts.join('；');
      fPoints.push(mkPoint('fun.m4', '商业模式 / 护城河 / 管理层', 'feed', null, m4txt,
        '外部供料 · 未经本系统核验', { value: m4txt, asOf: feedAsOf, source: feedSource, url: m4url }));
    }
    items.push(mkItem(noFor('③'), 'fundamental', '基本面', fPoints, fNote, 'analysis · fundamental.score'));

    // ④ 技术面：只看技术面长期（上行 +1 / 震荡 0 / 下行 -1）；当日方向不进判定/note/source
    // [第94条 P9] TECH_SCORE 映射不改；震荡显式说明「中性 0 分（不是缺数据）」并展示 score/阈值
    var tPoints = [];
    var tVerdict = null;
    var tNote;
    var tScore = (i && typeof i.longTermScore === 'number' && isFinite(i.longTermScore)) ? i.longTermScore
      : (ext && typeof ext.longTermScore === 'number' && isFinite(ext.longTermScore)) ? ext.longTermScore
        : (typeof window !== 'undefined' && window.__lastPriceAction && window.__lastPriceAction.longTerm
          && typeof window.__lastPriceAction.longTerm.score === 'number' && isFinite(window.__lastPriceAction.longTerm.score))
          ? window.__lastPriceAction.longTerm.score : null;
    var tScoreText = tScore == null ? '' : ((tScore > 0 ? '+' : '') + tScore);
    if (inEnum(ENUMS.tech, tech)) {
      tVerdict = TECH_SCORE[tech];
      if (tech === '震荡') {
        tNote = '长期震荡 · 技术面中性 0 分（不是缺数据）'
          + (tScoreText ? ('；score=' + tScoreText + '，未达 ±1.0 阈值') : '');
        tPoints.push(mkPoint('tech.explain', '技术面长期判定说明', 'explain', null, tNote,
          'price-action · data.longTerm.score/verdict'));
      } else {
        tNote = '长期' + tech;
        if (tScoreText) {
          tPoints.push(mkPoint('tech.explain', '技术面长期判定说明', 'explain', null,
            '长期判定' + tech + '，技术面 ' + (tVerdict > 0 ? '+1' : '-1') + ' 分；score=' + tScoreText,
            'price-action · data.longTerm.score/verdict'));
        }
      }
    } else {
      tNote = tech ? ('数据不可判：取值不在枚举内：' + tech) : '数据不可判：技术面长期未取到';
    }
    tPoints.push(mkPoint('tech.verdict', '技术面长期趋势', 'score', tVerdict, tNote,
      'price-action · data.longTerm.verdict'));
    var ma250 = ext.ma250 || null;
    var ma120 = ext.ma120 || null;
    if (ma250 && numOf(ma250.value) != null) {
      tPoints.push(mkPoint('tech.ma', '长期均线结构', 'explain', null,
        '年线 ' + fmt2(ma250.value) + (ma250.slopeState ? '（' + ma250.slopeState + '）' : '')
          + (numOf(ma250.positionPct) != null ? '，价格偏离 ' + fmt2(ma250.positionPct) + '%' : '')
          + (ma120 && numOf(ma120.value) != null ? '；半年线 ' + fmt2(ma120.value) + (ma120.position ? '（价格在其' + ma120.position + '）' : '') : ''),
        'price-action · longTerm.ma250/ma120'));
    } else {
      tPoints.push(mkPoint('tech.ma', '长期均线结构', 'explain', null, '长期均线未取到', 'price-action · longTerm.ma250'));
    }
    var volRatio = numOf(ext.volRatio);
    if (volRatio != null) {
      tPoints.push(mkPoint('tech.vol', '量价配合', 'explain', null,
        '量比 ' + volRatio + (volRatio < 1 ? '（缩量）' : '（放量）')
          + (volRatio >= 1.5 ? '，放量但需与价格方向同向才算确认' : '，未出现放量突破'),
        'price-action · shortTerm.volRatio'));
    } else {
      tPoints.push(mkPoint('tech.vol', '量价配合', 'explain', null, '量比未取到', 'price-action · shortTerm.volRatio'));
    }
    var bias5 = numOf(ext.bias5);
    if (bias5 != null) {
      tPoints.push(mkPoint('tech.chase', '追高陷阱', 'explain', null,
        '5 日乖离 ' + fmt2(bias5) + '%' + (Math.abs(bias5) >= 8 ? '，已明显远离短期均线，属追高区' : '，未远离均线，未触发追高'),
        'price-action · shortTerm.bias5'));
    } else {
      tPoints.push(mkPoint('tech.chase', '追高陷阱', 'explain', null, '乖离率未取到', 'price-action · shortTerm.bias5'));
    }
    if (volRatio != null) {
      tPoints.push(mkPoint('tech.break', '放量跌破支撑', 'explain', null,
        volRatio < 1.5 ? '当前缩量（量比 ' + volRatio + '），未构成放量跌破' : '当前放量，需盯关键支撑是否失守',
        'price-action · shortTerm.volRatio + supports'));
    } else {
      tPoints.push(mkPoint('tech.break', '放量跌破支撑', 'explain', null, '量比未取到，无法判', 'price-action · shortTerm'));
    }
    // [第72条] 原「恒等外部供料（role=feed）」→ 内部现成数据四态对拍（role 恒 explain，不进聚合分母）
    tPoints.push(mkPatternPoint());
    items.push(mkItem(noFor('④'), 'tech', '技术面', tPoints, tNote, 'price-action · data.longTerm.verdict'));

    // ⑤ 长期走势（[第52条 S6-c] 三态分开说：计算中 / 未取到（数据不足）/ 未就绪）
    // [第90条] 保险分支整项不构造（含 lt.cross 互证解释点），不留空壳
    // [第91条] 证券分支同样整项不构造（删第 ⑤ 项长期走势，含 lt.cross）
    // [第92条] IVD 分支同样整项不构造（删第 ⑤ 项长期走势，含 lt.cross）
    if (!isIns && !isSec && !isIvd) {
    var lPoints = [];
    var lVerdict = null;
    var lNote;
    if (!inEnum(ENUMS.longTerm, lt)) {
      lNote = '长期判断未就绪';
      if (i.longTermNote) lNote = String(i.longTermNote);
      else if (i.longTermState === 'pending') lNote = '长期判断计算中（最长约 60s，算完自动刷新）';
      else if (i.longTermState === 'failed') lNote = '长期判断未取到（数据不足）';
      if (lt) lNote = '取值不在枚举内：' + lt;
    } else {
      lVerdict = LONGTERM_SCORE[lt];
      lNote = lt;
    }
    lPoints.push(mkPoint('lt.verdict', '长期走势判断', 'score', lVerdict, lNote,
      'long-term-judgment · judgment.verdict'));
    // 解释点：与 ①–④ 的互证/反证一句话（只解释不重判，本地分值拼句）
    var prev = items.slice(0, 4);
    var agree = 0;
    var clash = 0;
    var parts = [];
    for (var q = 0; q < prev.length; q++) {
      var sPrev = prev[q].score;
      parts.push(prev[q].no + (sPrev == null ? '—' : fmtScore(sPrev)));
      if (lVerdict != null && sPrev != null) {
        if (sPrev === lVerdict || (sPrev >= 0 && lVerdict >= 0)) agree += 1;
        else clash += 1;
      }
    }
    lPoints.push(mkPoint('lt.cross', '与前四项的互证', 'explain', null,
      '前四项分值 ' + parts.join(' / ') + '；同向 ' + agree + ' 项、反向 ' + clash + ' 项（只做互证说明，不重判分值）',
      '本页 ①–④ 项分（本地拼句）'));
    items.push(mkItem('⑤', 'longTerm', '长期走势', lPoints, lNote,
      'long-term-judgment · judgment.verdict'));
    }

    var judged = 0;
    var score = 0;
    var positive = 0;
    var neutral = 0;
    var negative = 0;
    for (var k = 0; k < items.length; k++) {
      var s = items[k].score;
      if (s === null || s === undefined) continue;
      judged += 1;
      score += s;
      if (s > 0) positive += 1;
      else if (s < 0) negative += 1;
      else neutral += 1;
    }
    var total = items.length;

    // [第90条 Q2＝乙] 前置否决：只认 ① 利差 ins.spread.verdict==='veto'（②shrink / ③trap 只记 −1，不压档）
    // [第91条 Q2＝乙] 证券前置否决：只认 ① ROE 含金量 sec.roe.verdict==='hollow'（②trap / ③stall 只记 −1，不压档）
    var gateVeto = ((isIns && insSpreadToken === 'veto') || (isSec && secRoeToken === 'hollow'))
      ? (isIns && insSpreadToken === 'veto'
        ? { key: 'spreadCushion', label: '第一关否决', reason: '利差安全垫为负且无负债成本下行路径' }
        : { key: 'roeQuality', label: '第一关否决', reason: 'ROE 含金量不通过（改善主要来自自营方向性收益或一次性投资收益，轻资本停滞或费率持续下行）' })
      : null;

    var tierTable = isSec ? SECURITIES_SCORE_TABLE : (isIns ? INSURANCE_SCORE_TABLE : (isIvd ? IVD_TABLE : SCORE_TABLE));
    var scoreMin = isSec ? SECURITIES_SCORE_MIN : (isIns ? INSURANCE_SCORE_MIN : (isIvd ? IVD_SCORE_MIN : SCORE_MIN));
    var scoreMax = isSec ? SECURITIES_SCORE_MAX : (isIns ? INSURANCE_SCORE_MAX : (isIvd ? IVD_SCORE_MAX : SCORE_MAX));
    // [第91条 Q6＝甲] 三关全缺：不出档位、落「观察」；不改 judged 语义（judged 仍为 4）
    var secCoreMissing = isSec && secRoeToken === null && secPbToken === null && secStructToken === null;
    // [第92条 Q2=甲] 六维全缺：不出档位、落「观察」；不改 judged 语义（judged 仍为原四项可判数）
    var ivdCoreMissing = isIvd && ivdInstallToken === null && ivdPriceToken === null
      && ivdVolumeToken === null && ivdLocalizationToken === null
      && ivdCashflowToken === null && ivdOverseasToken === null;

    var verdictText;
    var tone_;
    if (judged === 0) {
      verdictText = '观察';       // [第51条 ③A] 一条都判不了 → 不硬给档位
      tone_ = 'watch';
    } else if (secCoreMissing) {
      // [第91条 Q6＝甲] 必须落在 tierOfScore 之前（judged=4 的场景 judged===0 分支盖不住）
      verdictText = '观察';
      tone_ = 'watch';
    } else if (ivdCoreMissing) {
      // [第92条 Q2=甲] 必须落在 tierOfScore 之前（原四项有分的场景 judged===0 分支盖不住）
      verdictText = '观察';
      tone_ = 'watch';
    } else {
      // [第53条 S1] 三档总分查表（保险/证券分支换各自 ±7 表）
      var tier = tierOfScore(score, tierTable);
      verdictText = tier.verdictText;
      tone_ = tier.tone;
    }
    if (gateVeto) {
      // 前置否决覆盖总分档位：P/EV 再低也不构成买入理由
      verdictText = '不建议买入';
      tone_ = 'no';
    }

    return {
      version: VERSION,
      schemaVersion: G2_DECISION_SCHEMA_VERSION,
      verdictText: verdictText,
      tone: tone_,
      score: score,          // [第53条] 总分（可判项之和）
      hits: positive,        // 兼容字段：正面项数（=旧 hits 语义）
      judged: judged,
      positive: positive,
      neutral: neutral,
      negative: negative,
      total: total,
      skipped: total - judged,
      items: items,
      // [第90条] 以下字段只在保险分支出现：非保险股返回体与改前**逐字一致**（A9 硬要求）
      insurance: isIns ? true : undefined,
      // [第92条] IVD 分支标记（非 IVD 序列化键集合逐字不变）
      ivd: isIvd ? true : undefined,
      // [第91条] 保险/证券分支各自带 scoreMin/scoreMax（±7）；[第92条] IVD 带 ±10；其余仍缺省（逐字一致）
      scoreMin: (isIns || isSec || isIvd) ? scoreMin : undefined,
      scoreMax: (isIns || isSec || isIvd) ? scoreMax : undefined,
      gateVeto: gateVeto || undefined,
      insuranceTexts: isIns ? {
        verdictLine: insTextOf('factors.insurance.verdictLine'),
        footNote: insTextOf('factors.insurance.footNote')
      } : undefined,
      // [第91条] 以下字段只在证券分支出现：非证券/保险股返回体与改前逐字一致
      securities: isSec ? true : undefined,
      securitiesTexts: isSec ? {
        verdictLine: insTextOf('factors.securities.verdictLine')
      } : undefined,
      coreMissing: isSec ? secCoreMissing : undefined,
      // [第92条] 以下字段只在 IVD 分支出现：非 IVD 股返回体与改前逐字一致（新增独立键，不改 coreMissing 行）
      ivdTexts: isIvd ? {
        verdictLine: ivdTextOf('factors.ivd.verdictLine')
      } : undefined,
      ivdCoreMissing: isIvd ? ivdCoreMissing : undefined,
      // [第52条 S3] ② 的展开区数据（原样透传，渲染时才转义；null = 不出展开区）
      prosperityDetail: i.prosperityDetail || null,
      // [第70条] 供料状态摘要（只给「段② 底部一行」用；不参与打分、不进 items）
      feedInfo: feed ? {
        ok: feed.ok === true,
        expired: feed.expired === true,
        asOf: feed.asOf || null,
        source: feed.source || null,
        problems: Array.isArray(feed.problems) ? feed.problems : []
      } : null
    };
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  /**
   * 主判定一句话（结论文案口径固定）
   * [第50条 S1-2] 预留未渲染：页面自第 50 条起不再渲染该行（见 buildVerdictBlock）。
   * 保留理由：scripts/test_r47_g2_rules.js 的文案守卫仍直接调用 G2.summaryText() 校验口径文案。
   * [第53条 S2] 文案改计分口径，前置否决分支删除。
   */
  function summaryText(g) {
    var r = g || judge({});
    if (r.judged === 0) {
      // [第90条] 保险分支文案（非保险股维持原文一字不改）
      if (r.insurance === true) return '保险专属标准均不可判：' + r.total + ' 项数据未就绪，暂不给结论';
      // [第91条] 证券分支文案（非证券股维持原文一字不改）
      if (r.securities === true) return '证券专属标准均不可判：' + r.total + ' 项数据未就绪，暂不给结论';
      // [第92条] IVD 分支文案（非 IVD 股维持原文一字不改）
      if (r.ivd === true) return 'IVD 十标准均不可判：' + r.total + ' 项数据未就绪，暂不给结论';
      return '五标准均不可判：' + r.total + ' 项数据未就绪，暂不给结论';
    }
    return '得分 ' + fmtScore(r.score) + '（可判 ' + r.judged + '/共 ' + r.total + '）：' + r.verdictText;
  }

  /** 段① 主判定块（只保留结论主句；明细已按第50条 S1 迁出） */
  function buildVerdictBlock(input) {
    var g = judge(input);
    // [第50条 S1-1] 只保留 sd-verdict 结论主句 div。
    // 原 sd-g2-sum（summaryText 渲染行）与 sd-g2-meta（口径行）两行已删除：
    //   口径行随判定口径长行移入段②（第50条 S2-2），summaryText 行按用户裁决整行不再展示。
    // 对应 CSS（.sd-g2-sum / .sd-g2-meta）暂留不删，见第 50 条 progress.md D3。
    return {
      g: g,
      text: g.verdictText,
      tone: 'sd-v-' + (g.tone === 'yes' ? 'yes' : (g.tone === 'no' ? 'no' : 'watch')),
      html: '<div class="sd-verdict sd-v-' + (g.tone === 'yes' ? 'yes' : (g.tone === 'no' ? 'no' : 'watch')) + '">' + esc(g.verdictText) + '</div>'
        + (g.gateVeto ? '<div class="sd-g2-veto">' + esc(vetoTextOf(g)) + '</div>' : '')
    };
  }

  /** [第91条] 前置否决行文案按分支取（保险→保险文案；证券→证券文案；禁复用保险文案） */
  function vetoTextOf(g) {
    return (g && g.insurance === true) ? INSURANCE_VETO_TEXT : SECURITIES_VETO_TEXT;
  }

  /** [第52条 S3] ② 展开区：3 条驱动 + 2 条证伪信号 + 来源链接 + asOf。
   *  「不新增第 6 行、不改表结构」——它插在 ② 项展开区内，仍属同一个 sd-g2-box。
   *  无证据时只说「未取到外部证据」，绝不出空壳（不渲染空 <ul>）。 */
  function buildExtBlock(det) {
    if (!det) return '';
    var ev = Array.isArray(det.evidence) ? det.evidence : [];
    var drivers = Array.isArray(det.drivers) ? det.drivers : [];
    var falsify = Array.isArray(det.falsify) ? det.falsify : [];
    var parts = [];
    var tierText = { up: '扩张', flat: '持平', down: '收缩', unknown: '证据不足' }[det.tier] || '未知';
    parts.push('<div class="sd-g2-ext-h">② 外部证据：' + esc(tierText)
      + (det.confidence ? '（置信 ' + esc(det.confidence) + '）' : '')
      + (det.asOf ? ' · 截至 ' + esc(det.asOf) : '') + '</div>');
    if (det.headline) parts.push('<div class="sd-g2-ext-line">结论：' + esc(det.headline) + '</div>');
    if (drivers.length) parts.push('<div class="sd-g2-ext-line">驱动：' + esc(drivers.slice(0, 3).join('；')) + '</div>');
    if (falsify.length) parts.push('<div class="sd-g2-ext-line">证伪信号：' + esc(falsify.slice(0, 2).join('；')) + '</div>');
    if (ev.length) {
      var links = ev.slice(0, 6).map(function (e) {
        var okUrl = /^https?:\/\//i.test(String(e.url || ''));
        return okUrl
          ? '<a class="sd-g2-ext-a" href="' + esc(e.url) + '" target="_blank" rel="noopener">' + esc(e.title) + '</a>（' + esc(e.date) + '）'
          : esc(e.title) + '（' + esc(e.date) + '）';
      }).join('；');
      parts.push('<div class="sd-g2-ext-line">来源：' + links + '</div>');
    } else {
      parts.push('<div class="sd-g2-ext-line">未取到外部证据' + (det.unknownReason ? '（' + esc(det.unknownReason) + '）' : '') + '</div>');
    }
    return '<div class="sd-g2-ext">' + parts.join('') + '</div>';
  }

  /** 点值渲染：+1 / 0 / −1 / 缺口 / 已供料（[第70条] 供料不是 ±1 判定，用中性色，不得用红绿） */
  function pointMark(p) {
    if (p.role === 'feed') {
      if (p.feedValue) return { cls: 'sd-g2-pt-feed', text: '已供料' };
      // [第91条补丁] 内部数据兜底（val.peers 态 2）有值 → 「说明」；真无数据才「缺口」
      if (p.internal === true) return { cls: 'sd-g2-pt-na', text: '说明' };
      return { cls: 'sd-g2-pt-na', text: '缺口' };
    }
    // [第90条] 供料判定转写来的 ±1：中性灰，不走红绿（供料不是本系统判定）
    if (p.role === 'feedscore') {
      if (p.verdict === null || p.verdict === undefined) return { cls: 'sd-g2-pt-na', text: '缺口' };
      return { cls: 'sd-g2-pt-feedscore', text: '供料 ' + (p.verdict > 0 ? '+1' : (p.verdict < 0 ? '-1' : '0')) };
    }
    if (p.role === 'explain') return { cls: 'sd-g2-pt-na', text: '说明' };
    if (p.verdict === null) return { cls: 'sd-g2-pt-na', text: '—' };
    if (p.verdict > 0) return { cls: 'sd-g2-pt-ok', text: '+1' };
    if (p.verdict < 0) return { cls: 'sd-g2-pt-no', text: '-1' };
    return { cls: 'sd-g2-pt-mid', text: '0' };
  }

  /** [第70条] 供料四要素之一二：日期 + 来源（+ 原文链接，仅 http(s)）；文本一律过 esc */
  function feedMetaHtml(p) {
    if (!p || !p.feedValue) return '';
    var out = '<span class="sd-g2-ptfeed">供料日期 ' + esc(p.feedAsOf || '—')
      + ' · 来源 ' + esc(p.feedSource || '—');
    if (p.feedUrl && /^https?:\/\//i.test(String(p.feedUrl))) {
      out += ' · <a class="sd-g2-ext-a" href="' + esc(p.feedUrl) + '" target="_blank" rel="noopener">原文</a>';
    }
    out += ' · 外部供料 · 未经本系统核验</span>';
    return out;
  }

  /**
   * [第70条] 段② 底部「供料状态」一行（同屏至多一行，优先级：整份错误 > 过期 > 字段无效）。
   *   整份错误码 → 「供料文件无法读取（code）」；过期 → 「供料已过期（asOf）」；
   *   字段无效 → 「供料有 N 项字段无效（字段:码；…）」，只列字段名+原因码，不列原始值、不含路径。
   *   file-missing / bad-symbol / ignored-by-scope 不上页面。
   */
  function buildFeedLine(fi) {
    if (!fi) return '';
    var probs = Array.isArray(fi.problems) ? fi.problems : [];
    var fatalCodes = ['too-large', 'bad-json', 'symbol-mismatch', 'bad-asof', 'bad-source'];
    var fatal = null;
    for (var a = 0; a < probs.length; a += 1) {
      if (fatalCodes.indexOf(probs[a].code) >= 0) { fatal = probs[a].code; break; }
    }
    if (fatal) return '<div class="sd-g2-feedline">供料文件无法读取（' + esc(fatal) + '）</div>';
    if (fi.expired) return '<div class="sd-g2-feedline">供料已过期（' + esc(fi.asOf || '—') + '）</div>';
    var counted = probs.filter(function (q) { return q.code === 'enum-invalid' || q.code === 'unknown-field'; });
    if (counted.length) {
      var list = counted.slice(0, 3).map(function (q) { return esc(q.field) + ':' + esc(q.code); }).join('；');
      if (counted.length > 3) list += '；…';
      return '<div class="sd-g2-feedline">供料有 ' + counted.length + ' 项字段无效（' + list + '）</div>';
    }
    return '';
  }

  /** 展开区：考察点逐条（点值 + 一句解释 + 来源字段名）；extHtml = ② 的外部证据块（可为空） */
  function buildPointsHtml(it, extHtml) {
    var pts = Array.isArray(it.points) ? it.points : [];
    var rows = pts.map(function (p) {
      var m = pointMark(p);
      return '<div class="sd-g2-ptline">'
        + '<span class="sd-g2-ptv ' + m.cls + '">' + esc(m.text) + '</span>'
        + '<span class="sd-g2-ptl">' + esc(p.label) + '：</span>'
        + '<span class="sd-g2-ptn"' + (p.title ? ' title="' + esc(p.title) + '"' : '') + '>' + esc(p.note) + '</span>'
        + (p.source ? '<span class="sd-g2-ptsrc">' + esc(p.source) + '</span>' : '')
        + feedMetaHtml(p)
        + '</div>'
        // [第90条] 标准释义（模板条文）＋ 分析结果原文（外部供料，esc 转义、保留换行）
        + (p.stdText ? '<div class="sd-g2-std">标准释义：' + esc(p.stdText) + '</div>' : '')
        + (p.longText ? '<div class="sd-g2-longtext">' + esc(p.longText) + '</div>' : '');
    }).join('');
    var cov = '可判 ' + pts.filter(function (p) { return (p.role === 'score' || p.role === 'feedscore') && p.verdict !== null; }).length
      + '/' + pts.filter(function (p) { return p.role === 'score' || p.role === 'feedscore'; }).length + ' 计分点 · 共 ' + pts.length + ' 个考察点';
    return '<div class="sd-g2-body">'
      + '<div class="sd-g2-bh">' + esc(it.label) + ' · ' + esc(cov) + '</div>'
      + rows
      + '<div class="sd-g2-psrc">判定来源：' + esc(it.source) + '</div>'
      + (it.key === 'prosperity' ? (extHtml || '') : '')
      + '</div>';
  }

  /** 段② 五标准逐条核对（[第69条] 每项一个折叠：标题行常显、解释收进展开区）
   *  标题行四要素：项名 + 项分 + 一句结论 + 可判 X/Y 点（07 §四 S5 / S7-3）。
   *  保留 `<div class="sd-g2-row">` 字面结构（5 行，既有守卫按它计数）。 */
  function buildChecklistHtml(input) {
    var g = (input && input.items && input.score != null) ? input : judge(input);
    var extHolder = buildExtBlock(g.prosperityDetail);
    var rows = g.items.map(function (it) {
      var s = (it.score === undefined) ? null : it.score;
      var mark = s === null ? '—' : (s > 0 ? '✓' : (s < 0 ? '✗' : '·'));
      var cls = s === null ? 'sd-g2-na' : (s > 0 ? 'sd-g2-ok' : (s < 0 ? 'sd-g2-no' : 'sd-g2-mid'));
      var pts = Array.isArray(it.points) ? it.points : [];
      var scoring = pts.filter(function (p) { return p.role === 'score' || p.role === 'feedscore'; });
      var okScoring = scoring.filter(function (p) { return p.verdict !== null; });
      var sum = fmtScore(s == null ? 0 : s);
      return '<details class="sd-g2-fold" data-no="' + esc(it.no) + '">'
        + '<summary class="sd-g2-sum">'
        + '<div class="sd-g2-row">'
        + '<span class="sd-g2-mark ' + cls + '">' + mark + '</span>'
        + '<span class="sd-g2-no">' + esc(it.no) + '</span>'
        + '<span class="sd-g2-label">' + esc(it.label) + '</span>'
        + '<span class="sd-g2-note">' + esc(it.note) + '</span>'
        + '<span class="sd-g2-pt">' + (s === null ? '不可判' : sum) + '</span>'
        + '<span class="sd-g2-cov">可判 ' + okScoring.length + '/' + scoring.length + ' 点</span>'
        + '<span class="sd-g2-src">' + esc(it.source) + '</span>'
        + '</div></summary>'
        + buildPointsHtml(it, extHolder)
        + '</details>';
    }).join('');
    var meta = ['可判 ' + g.judged + '/共 ' + g.total];
    if (g.neutral) meta.push('中性 ' + g.neutral + ' 项');
    if (g.total - g.judged) meta.push((g.total - g.judged) + ' 项不可判');
    // [第90条] 保险分支脚注写 +7（非保险仍 / 5，文本一字不变）
    // [第91条] 保险/证券分支统一读 g.scoreMax（不再硬取常量；非证券仍 SCORE_MAX）
    var capText = ((g.insurance === true || g.securities === true) || g.ivd === true)
      ? ('+' + (g.scoreMax != null ? g.scoreMax : (g.insurance === true ? INSURANCE_SCORE_MAX : (g.securities === true ? SECURITIES_SCORE_MAX : IVD_SCORE_MAX))))
      : SCORE_MAX;
    var foot = '<div class="sd-g2-foot">得分 ' + fmtScore(g.score) + ' / ' + capText + '（' + meta.join('，') + '）'
      + '<span class="sd-g2-ver">口径 ' + esc(G2_DECISION_SCHEMA_VERSION) + '</span></div>';
    // [第70条] 供料状态行：`.sd-g2-foot` 之前、同屏至多一行（优先级见 buildFeedLine）
    var feedLine = buildFeedLine(g.feedInfo);
    // [第91条] 标题三分支：保险/证券 → 七标准逐条核对；其余五标准
    // [第92条] 四分支：IVD → 十标准逐条核对
    var title = (g.ivd === true) ? '十标准逐条核对' : ((g.insurance === true || g.securities === true) ? '七标准逐条核对' : '五标准逐条核对');
    var vetoLine = g.gateVeto ? '<div class="sd-g2-veto">' + esc(vetoTextOf(g)) + '</div>' : '';
    return '<div class="sd-g2-box"><div class="sd-g2-h">' + title + '</div>' + vetoLine + rows
      + (g.insurance === true ? buildInsuranceSummary(g.insuranceTexts) : '')
      + (g.securities === true ? buildInsuranceSummary(g.securitiesTexts) : '')
      + (g.ivd === true ? buildInsuranceSummary(g.ivdTexts) : '')
      + feedLine + foot + '</div>';
  }

  /** [第90条] 三关之后统一一块「综合判定（外部供料原文）」：只展示原文，不进计分 */
  function buildInsuranceSummary(t) {
    if (!t) return '';
    var parts = [];
    if (t.verdictLine && t.verdictLine.text) parts.push('<div class="sd-g2-longtext">' + esc(t.verdictLine.text) + '</div>');
    if (t.footNote && t.footNote.text) parts.push('<div class="sd-g2-longtext">' + esc(t.footNote.text) + '</div>');
    if (!parts.length) return '';
    return '<div class="sd-g2-ins-sum"><div class="sd-g2-bh">综合判定（外部供料原文）</div>' + parts.join('') + '</div>';
  }

  /**
   * [第69条 S4] ⑥ 参考锚点块：不打分、不进总分，落在段③ 内部（不是段② 的第六行），
   *   因为段③ 已有「进场参考锚」常显行，再挂一个含进场价的块会让同页出现两个进场价。
   * 三行静态展示 + 仓位上限：①技术止损位 ②逻辑止损与退出条件（静态清单）③仓位上限；
   *   进场价参考由段③ 既有行承担，这里只标注去重。
   * 按 11-拍板 §三 第 3 项：**不实现「逻辑止损已触发」结论区灰字提示**，勾选不产生任何跨区联动。
   */
  function buildAnchorBlock(input) {
    var i = input || {};
    var ext = i.ext || {};
    var sup = ext.support || null;
    var supC = sup ? numOf(sup.center) : null;
    if (supC == null && sup) {
      var sl = numOf(sup.low), sh = numOf(sup.high);
      if (sl != null && sh != null) supC = Math.round((sl + sh) / 2 * 1000) / 1000;
    }
    var rows = [];
    rows.push('<div class="sd-g2-ptline"><span class="sd-g2-ptv sd-g2-pt-na">1</span>'
      + '<span class="sd-g2-ptl">进场价参考：</span><span class="sd-g2-ptn">'
      + (numOf(ext.entryAnchor) != null
        ? ('¥' + fmt2(ext.entryAnchor) + '（合理区间下沿 × 安全边际，已在上方「进场参考锚」行给出）')
        : '等估值区间（上方进场参考锚未取到）')
      + '</span><span class="sd-g2-ptsrc">段③·进场参考锚</span></div>');
    rows.push('<div class="sd-g2-ptline"><span class="sd-g2-ptv sd-g2-pt-na">2</span>'
      + '<span class="sd-g2-ptl">技术止损位：</span><span class="sd-g2-ptn">'
      + (supC != null
        ? ('¥' + fmt2(supC) + '（关键支撑带' + (sup.low != null && sup.high != null ? ' ' + fmt2(sup.low) + '~' + fmt2(sup.high) : '') + '中线），跌破即技术止损；MA20 未取到，未参与取低')
        : '未取到关键支撑位')
      + '</span><span class="sd-g2-ptsrc">price-action · shortTerm.supports</span></div>');
    rows.push('<div class="sd-g2-ptline"><span class="sd-g2-ptv sd-g2-pt-na">3</span>'
      + '<span class="sd-g2-ptl">逻辑止损与退出条件：</span><span class="sd-g2-ptn">'
      + LOGIC_STOP_LIST.map(function (x) { return '□ ' + x; }).join('　')
      + '（静态清单，勾选不产生任何联动、不改档、不改分）'
      + '</span><span class="sd-g2-ptsrc">用户在买入前自行确认</span></div>');
    rows.push('<div class="sd-g2-ptline"><span class="sd-g2-ptv sd-g2-pt-na">4</span>'
      + '<span class="sd-g2-ptl">仓位上限：</span><span class="sd-g2-ptn">需手工填写（未配置）——工作台没有总资金与风险偏好数据，不推算、不默认</span>'
      + '<span class="sd-g2-ptsrc">未接入</span></div>');
    return '<details class="sd-g2-fold sd-g2-anchor" data-no="⑥">'
      + '<summary class="sd-g2-sum"><div class="sd-g2-arow">'
      + '<span class="sd-g2-mark sd-g2-na">·</span>'
      + '<span class="sd-g2-no">⑥</span>'
      + '<span class="sd-g2-label">参考锚点</span>'
      + '<span class="sd-g2-note">进场价 / 技术止损 / 逻辑止损清单 / 仓位上限</span>'
      + '<span class="sd-g2-pt">不计分</span>'
      + '<span class="sd-g2-cov">执行层</span>'
      + '</div></summary>'
      + '<div class="sd-g2-body"><div class="sd-g2-bh">参考锚点 · 不打分、不进总分</div>' + rows.join('') + '</div>'
      + '</details>';
  }

  function css() {
    return ''
      + '#sdRoot .sd-g2-sum{font-size:13px;color:#cfd9e4;margin:-4px 0 4px}'
      + '#sdRoot .sd-g2-meta{font-size:11px;color:#7f8b9a;margin-bottom:8px}'
      + '#sdRoot .sd-g2-box{margin-top:10px;border-top:1px dashed #232b36;padding-top:8px}'
      + '#sdRoot .sd-g2-h{font-size:12px;color:#8b98a8;margin-bottom:4px}'
      + '#sdRoot .sd-g2-row{display:flex;flex-wrap:wrap;gap:8px;align-items:baseline;font-size:12px;padding:3px 0;border-bottom:1px dashed #1d2430}'
      + '#sdRoot .sd-g2-row:last-child{border-bottom:none}'
      + '#sdRoot .sd-g2-mark{width:14px;text-align:center;font-weight:700}'
      + '#sdRoot .sd-g2-ok{color:#7ad0a2}'
      + '#sdRoot .sd-g2-no{color:#e08b8b}'
      + '#sdRoot .sd-g2-na{color:#6f7c8c}'
      + '#sdRoot .sd-g2-mid{color:#d9c07a}'
      + '#sdRoot .sd-g2-no2{color:#8b98a8}'
      + '#sdRoot .sd-g2-label{min-width:64px;color:#cfd9e4}'
      + '#sdRoot .sd-g2-note{color:#9aa7b6;flex:1 1 140px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
      + '#sdRoot .sd-g2-src{color:#6f7c8c;margin-left:auto;font-size:11px}'
      + '#sdRoot .sd-g2-foot{margin-top:6px;font-size:11px;color:#7f8b9a}'
      + '#sdRoot .sd-g2-ver{color:#5d6a79;margin-left:8px}'
      // [第69条 S5] 折叠：原生 details/summary，默认收起，窄屏纵向流
      + '#sdRoot .sd-g2-fold{border-bottom:1px dashed #1d2430}'
      + '#sdRoot .sd-g2-fold:last-of-type{border-bottom:none}'
      + '#sdRoot .sd-g2-sum{display:block;cursor:pointer;list-style:none;padding:2px 0}'
      + '#sdRoot .sd-g2-sum::-webkit-details-marker{display:none}'
      + '#sdRoot .sd-g2-sum::marker{display:none;content:""}'
      + '#sdRoot .sd-g2-sum .sd-g2-row{border-bottom:none;padding:2px 0}'
      + '#sdRoot .sd-g2-sum:hover .sd-g2-label{color:#e6edf5}'
      + '#sdRoot .sd-g2-pt{color:#cfd9e4;font-weight:700;font-variant-numeric:tabular-nums}'
      + '#sdRoot .sd-g2-cov{color:#6f7c8c;font-size:11px;white-space:nowrap}'
      + '#sdRoot .sd-g2-fold[open] > .sd-g2-sum .sd-g2-label{color:#e6edf5}'
      + '#sdRoot .sd-g2-body{margin:2px 0 8px 22px;padding:6px 8px;border-left:2px solid #26313f;background:rgba(255,255,255,.02);font-size:11px;color:#9aa7b6;line-height:1.65}'
      + '#sdRoot .sd-g2-bh{color:#cfd9e4;margin-bottom:3px}'
      + '#sdRoot .sd-g2-ptline{display:flex;flex-wrap:wrap;gap:4px;align-items:baseline;margin-top:3px}'
      + '#sdRoot .sd-g2-ptv{min-width:34px;font-weight:700;flex:0 0 auto}'
      + '#sdRoot .sd-g2-pt-ok{color:#7ad0a2}'
      + '#sdRoot .sd-g2-pt-no{color:#e08b8b}'
      + '#sdRoot .sd-g2-pt-mid{color:#d9c07a}'
      + '#sdRoot .sd-g2-pt-na{color:#6f7c8c}'
      // [第70条] 已供料：中性色（供料不是 ±1 判定，严禁复用 ok/no 红绿）
      + '#sdRoot .sd-g2-pt-feed{color:#8fb6d9}'
      // [第90条] 供料判定点（feedscore）中性灰底；长文本原文块；前置否决行
      + '#sdRoot .sd-g2-pt-feedscore{color:#9aa7b6;background:rgba(255,255,255,.06);border-radius:3px;padding:0 4px}'
      + '#sdRoot .sd-g2-std{margin:4px 0 2px;padding:5px 8px;border-left:2px solid #26313f;background:rgba(255,255,255,.03);font-size:11px;color:#8b98a8;line-height:1.65;white-space:pre-wrap}'
      + '#sdRoot .sd-g2-longtext{margin:4px 0 2px;padding:5px 8px;border-left:2px solid #3b4b5e;background:rgba(255,255,255,.04);font-size:11px;color:#aab7c6;line-height:1.7;white-space:pre-wrap;word-break:break-word}'
      + '#sdRoot .sd-g2-ins-sum{margin-top:8px;padding:6px 8px;border:1px solid #26313f;border-radius:4px;background:rgba(255,255,255,.02)}'
      + '#sdRoot .sd-g2-veto{margin:6px 0;padding:5px 8px;border-left:3px solid #b5564f;background:rgba(181,86,79,.12);color:#e8a8a4;font-size:12px}'
      + '#sdRoot .sd-g2-ptfeed{color:#5b8fb9;font-size:10px;flex:1 1 100%;margin-top:1px}'
      + '#sdRoot .sd-g2-feedline{margin-top:6px;font-size:11px;color:#d9c07a}'
      + '#sdRoot .sd-g2-ptl{color:#cfd9e4;flex:0 0 auto}'
      + '#sdRoot .sd-g2-ptn{color:#9aa7b6;flex:1 1 160px;min-width:0;word-break:break-word}'
      + '#sdRoot .sd-g2-ptsrc{color:#5d6a79;font-size:10px;flex:0 0 auto;margin-left:auto}'
      + '#sdRoot .sd-g2-psrc{color:#5d6a79;margin-top:4px}'
      + '#sdRoot .sd-g2-anchor .sd-g2-mark{color:#6f7c8c}'
      // ⑥ 锚点标题行：与五标准行同观感，但独立类名（避免与段② 的 5 行计数混杂）
      + '#sdRoot .sd-g2-arow{display:flex;flex-wrap:wrap;gap:8px;align-items:baseline;font-size:12px;padding:2px 0}'
      // 段② 口径长行折叠（默认收起，文本一字未改）
      + '#sdRoot .sd-g2-meth{margin-top:6px}'
      + '#sdRoot .sd-g2-meth-s{cursor:pointer;font-size:11px;color:#8b98a8;list-style:none}'
      + '#sdRoot .sd-g2-meth-s::-webkit-details-marker{display:none}'
      + '#sdRoot .sd-g2-meth[open] > .sd-g2-meth-s{color:#cfd9e4}'
      // [第52条 S3] ② 展开区（外部证据），落在 ② 项展开区内
      + '#sdRoot .sd-g2-ext{margin:6px 0 2px;padding:6px 8px;border-left:2px solid #26313f;background:rgba(255,255,255,.03);font-size:11px;color:#9aa7b6;line-height:1.6}'
      + '#sdRoot .sd-g2-ext-h{color:#cfd9e4;margin-bottom:2px}'
      + '#sdRoot .sd-g2-ext-line{margin-top:2px}'
      + '#sdRoot .sd-g2-ext-a{color:#5b8fb9;text-decoration:none}'
      // 375px 窄屏：标题行不溢出、展开区纵向流
      + '@media(max-width:420px){#sdRoot .sd-g2-row{gap:6px}#sdRoot .sd-g2-label{min-width:52px}'
      + '#sdRoot .sd-g2-note{flex:1 1 80px}#sdRoot .sd-g2-body{margin-left:8px}}';
  }

  var API = {
    VERSION: VERSION,
    G2_DECISION_SCHEMA_VERSION: G2_DECISION_SCHEMA_VERSION,
    ENUMS: ENUMS,
    SCORE_TABLE: SCORE_TABLE,
    FUNDAMENTAL_MIN: FUNDAMENTAL_MIN,
    SCORE_MIN: SCORE_MIN,
    SCORE_MAX: SCORE_MAX,
    // [第90条] 保险分支口径（导出供守卫直接测档位边界与枚举，不承诺对外稳定）
    INSURANCE_ENUMS: INSURANCE_ENUMS,
    INSURANCE_SCORE: INSURANCE_SCORE,
    INSURANCE_SCORE_TABLE: INSURANCE_SCORE_TABLE,
    INSURANCE_SCORE_MIN: INSURANCE_SCORE_MIN,
    INSURANCE_SCORE_MAX: INSURANCE_SCORE_MAX,
    INSURANCE_STD_TEMPLATES: INSURANCE_STD_TEMPLATES,
    // [第91条] 证券分支口径（导出供守卫直接测档位边界与枚举，不承诺对外稳定）
    SECURITIES_ENUMS: SECURITIES_ENUMS,
    SECURITIES_SCORE: SECURITIES_SCORE,
    SECURITIES_SCORE_TABLE: SECURITIES_SCORE_TABLE,
    SECURITIES_SCORE_MIN: SECURITIES_SCORE_MIN,
    SECURITIES_SCORE_MAX: SECURITIES_SCORE_MAX,
    SECURITIES_STD_TEMPLATES: SECURITIES_STD_TEMPLATES,
    SECURITIES_SUMMARY_TEXT: SECURITIES_SUMMARY_TEXT,
    SECURITIES_VETO_TEXT: SECURITIES_VETO_TEXT,
    // [第92条] IVD 分支口径（导出供守卫直接测档位边界与枚举，不承诺对外稳定）
    IVD_ENUMS: IVD_ENUMS,
    IVD_SCORE: IVD_SCORE,
    IVD_TABLE: IVD_TABLE,
    IVD_SCORE_TABLE: IVD_TABLE,
    IVD_SCORE_MIN: IVD_SCORE_MIN,
    IVD_SCORE_MAX: IVD_SCORE_MAX,
    IVD_STD_TEMPLATES: IVD_STD_TEMPLATES,
    IVD_SUMMARY_TEXT: IVD_SUMMARY_TEXT,
    FEED_TEXT: FEED_TEXT,
    FEED_CONFIDENCE_WHITELIST: FEED_CONFIDENCE_WHITELIST,
    hasFeedEvidence: hasFeedEvidence,
    LOGIC_STOP_LIST: LOGIC_STOP_LIST,
    // [第55条] ① 位置法（导出供守卫与其它模块复用，避免第二处实现漂移）
    valuationByPosition: valuationByPosition,
    // [第69条] 聚合规则（导出供等价性 / 四分支守卫直接测）
    aggregatePoints: aggregatePoints,
    mkPoint: mkPoint,
    judge: judge,
    summaryText: summaryText,
    buildVerdictBlock: buildVerdictBlock,
    buildChecklistHtml: buildChecklistHtml,
    buildAnchorBlock: buildAnchorBlock,
    css: css
  };

  if (typeof window !== 'undefined') window.StockDecisionG2 = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})();
