/**
 * lib/ai/valuation.js —— aiAugment 领域子模块：AI 估值（拆分重构 202609）
 * ----------------------------------------------------------------
 * 20260905k：历史财务优先走本地财报数据库（buildLocalEarningsContext：近8期结构化财务+年报PDF节选，
 * 与财报解读同源），实时行情/可比公司/宏观保留联网搜索；数据库未覆盖该标的时自动纯联网并标注"补抓"。
 * VALUATION_VER 随缓存门控语义迁至 ai/cache.js，本模块反向 require。
 * 注意：深度分析磁盘缓存目录 data/cache/deep-analysis 的 path.join 层级已随 __dirname 变化 +1
 * （lib/ → lib/ai/），最终字符串与拆分前逐字节一致。
 */
const fs = require('fs');
const path = require('path');
const { getCompanyProfile } = require('../shareholderData');
const { CACHE_DIR, SEMI_STATIC_TTL_MS, PROVIDERS, loadPromptFile, ensureDirs, loadConfig } = require('./config');
const { callLLM, pickModelFor } = require('./llm');
const { VALUATION_VER, VALUATION_TTL_MS } = require('./cache');
const { buildLocalEarningsContext } = require('./earnings');
const { localDate, localCompact, localDateFromTs } = require('../localDate');

// 20261126d（用户裁决）：估值结果复用窗口 120 天（常量统一在 ./cache 定义，GET/POST 同一口径）。
// 财报期锚点（factAnchor）是主门控：新一期财报入库即失效，与 TTL 无关。

async function analyzeValuation({ symbol, stockName, industry, force, companyName }) {
  ensureDirs();
  // ===== 个股专属估值模型（20260908b）：601318 走确定性计算，绝不读旧 AI 缓存、绝不调用 LLM =====
  // 放在最前：连 apiKey 都不依赖。数据锁死 ⇒ 结果唯一（1+1=2），与 AI 模型选择无关。
  const bareSym = String(symbol || '').replace(/^(sh|sz|bj)/i, '');
  if (bareSym === '601318') {
    const paModel = require('../valuation/pingAn601318.js');
    const paCfg = paModel.loadInputs();
    if (paCfg) {
      let name60 = stockName || companyName || '中国平安';
      try {
        const { getQuote } = require('../stockData');
        const q = await getQuote('sh601318');
        if (q && q.price) {
          // 20261029c：数据时效规则——实时覆盖 P 时同步写 asOf=当日（P 为实时量，取数日期即运行日）
          paCfg.inputs.P = Object.assign({}, paCfg.inputs.P, { value: q.price, source: `实时行情(腾讯) ${q.date || ''}`, asOf: localDate() });
          if (q.name) name60 = q.name;
        }
      } catch (e) { /* 取不到实时价则用配置中的收盘价 */ }
      const r = paModel.compute(paCfg);
      if (r && r.ok) {
        return {
          success: true, dedicated: true, symbol: '601318', stockName: name60,
          date: new Date().toISOString(), reportDate: r.reportDate, reportLabel: r.reportLabel,
          rating: r.rating, fairValueRange: r.fairValueRange, fairValueCenter: r.fairValueCenter,
          focusRange: r.focusRange, rows: r.summaryRows, summaryRows: r.summaryRows, methodsUsed: r.methodsUsed,
          sotpDetails: r.sotpDetails, ddmDetails: r.ddmDetails, pevDetails: r.pevDetails,
          fvociDetails: r.fvociDetails, synthBasis: r.synthBasis, remarks: r.remarks,
          noPeriodVars: r.noPeriodVars, periodAnnotation: r.periodAnnotation,
          missing: r.missing, zeroFilled: r.zeroFilled, skippedBranches: r.skippedBranches, notSplit: r.notSplit,
          sotpDegraded: r.sotpDegraded, sotpSkipped: r.sotpSkipped, sotpSkipReason: r.sotpSkipReason, sotpAnomaly: r.sotpAnomaly,
          alerts: r.alerts, freshnessRows: r.freshnessRows || [], reportPeriod: r.reportPeriod,
          raw: r.raw, model: 'pingAnRolling_v3（滚动估值协议·确定性计算，无AI参与）', ver: 'DEDICATED',
        };
      }
      // 专属模型计算失败才回退旧 AI 流程（理论上配置文件在就不会发生）
      console.warn('[AI 估值] 601318 专属模型失败，回退旧流程:', r && r.error);
    }
  }
  // ===== 券商专属「分类+估值」（20260908l）：仅限 data/valuation/{symbol}.json kind==='broker' 的标的 =====
  // 闸门在配置文件：未配置券商模型的股票一律不走本分支（其他类型公司零改动）。
  try {
    const brokerModel = require('../valuation/brokerModel');
    if (brokerModel.isBrokerModel(bareSym)) {
      let price = null;
      try {
        const { getQuote } = require('../stockData');
        const q = await getQuote(symbol);
        if (q && q.price) price = q.price;
      } catch (e) { /* 取不到实时价则评级为 N/A */ }
      const br = brokerModel.run(bareSym, { price });
      if (br && br.ok) {
        return Object.assign({}, br, {
          success: true, dedicated: true,
          stockName: stockName || companyName || (brokerModel.loadInputs(bareSym) || {}).name || '',
        });
      }
      console.warn('[AI 估值] 券商专属模型失败，回退旧流程:', br && br.message);
    }
  } catch (e) { console.warn('[AI 估值] 券商专属模型加载失败:', e.message); }
  // ===== 圣湘生物专属「六模型交叉验证」（20260908n）：data/valuation/688289.json kind==='sanxi' 闸门 =====
  // SOTP 35% + 修正动态PE 25% + PS 12% + DCF 10% + EV/EBITDA 10% + rNPV 8%，乐观/基准/保守三情景。
  try {
    const sanxiModel = require('../valuation/sanxi688289.js');
    if (sanxiModel.isSanxiModel(bareSym)) {
      let price = null;
      try {
        const { getQuote } = require('../stockData');
        const q = await getQuote(symbol);
        if (q && q.price) price = q.price;
      } catch (e) { /* 取不到实时价则评级为 N/A */ }
      const sx = await sanxiModel.run(bareSym, { price });
      if (sx && sx.ok) {
        return Object.assign({}, sx, {
          success: true, dedicated: true, date: new Date().toISOString(),
          stockName: stockName || companyName || sx.stockName,
          ver: 'DEDICATED',
        });
      }
      console.warn('[AI 估值] 圣湘专属模型失败，回退旧流程:', sx && sx.error);
    }
  } catch (e) { console.warn('[AI 估值] 圣湘专属模型加载失败:', e.message); }
  // ===== 海天味业专属「动态估值引擎」（20260908o）：data/valuation/603288.json kind==='haitian' 闸门 =====
  // 绝对估值锚定（DCF 50%）+ 相对估值校准（动态PE 50%）+ 三情景压力测试，确定性计算。
  try {
    const haitianModel = require('../valuation/haitian603288.js');
    if (haitianModel.isHaitianModel(bareSym)) {
      let price = null;
      try {
        const { getQuote } = require('../stockData');
        const q = await getQuote(symbol);
        if (q && q.price) price = q.price;
      } catch (e) { /* 取不到实时价则评级为 N/A */ }
      // 20261029n：V3.0 全量重算架构 → run 改 async（每次实时拉三表，禁读缓存）
      const ht = await haitianModel.run(bareSym, { price });
      if (ht && ht.ok) {
        return Object.assign({}, ht, {
          success: true, dedicated: true, date: new Date().toISOString(),
          stockName: stockName || companyName || ht.stockName,
          ver: 'DEDICATED',
        });
      }
      console.warn('[AI 估值] 海天专属模型失败，回退旧流程:', ht && ht.error);
    }
  } catch (e) { console.warn('[AI 估值] 海天专属模型加载失败:', e.message); }
  // ===== 士兰微专属估值模型（20260908p）：data/valuation/600460.json kind==='silan' 闸门 =====
  // PE三年加权 + PB + PS(辅助) + DCF五年显性 + WACC×g敏感性矩阵，盈利波动权重（DCF50%+PB30%+PE20%）。
  try {
    const silanModel = require('../valuation/silan600460.js');
    if (silanModel.isSilanModel(bareSym)) {
      let price = null;
      try {
        const { getQuote } = require('../stockData');
        const q = await getQuote(symbol);
        if (q && q.price) price = q.price;
      } catch (e) { /* 取不到实时价则评级为 N/A */ }
      const sl = await silanModel.run(bareSym, { price }); // 20261029q 数据治理升级版改 async（三表实时拉取）
      if (sl && sl.ok) {
        return Object.assign({}, sl, {
          success: true, dedicated: true, date: new Date().toISOString(),
          stockName: stockName || companyName || sl.stockName,
          ver: 'DEDICATED',
        });
      }
      console.warn('[AI 估值] 士兰专属模型失败，回退旧流程:', sl && sl.error);
    }
  } catch (e) { console.warn('[AI 估值] 士兰专属模型加载失败:', e.message); }
  // ===== 华安证券专属「动态估值框架 V2.0」（20260908t）：data/valuation/600909.json kind==='huaan' 闸门 =====
  // 守门员自检 + 口径分离 + PB法60% + SOTP法30%（长鑫市值×80%）+ PE法10%（仅常态EPS）。
  // 20260908q 起 600909 从券商通用模型剥离（config kind 不再是 'broker'），改走本专用模型；20260908t 升级为 V2.0。
  try {
    const huaanModel = require('../valuation/huaan600909.js');
    if (huaanModel.isHuaanModel(bareSym)) {
      let price = null;
      try {
        const { getQuote } = require('../stockData');
        const q = await getQuote(symbol);
        if (q && q.price) price = q.price;
      } catch (e) { /* 取不到实时价则评级为 N/A */ }
      const ha = await huaanModel.run(bareSym, { price });
      if (ha && ha.ok) {
        return Object.assign({}, ha, {
          success: true, dedicated: true, date: new Date().toISOString(),
          stockName: stockName || companyName || ha.stockName,
          ver: 'DEDICATED',
        });
      }
      console.warn('[AI 估值] 华安专属模型失败，回退旧流程:', ha && ha.error);
    }
  } catch (e) { console.warn('[AI 估值] 华安专属模型加载失败:', e.message); }
  // ===== 长江证券专属「PB-ROE动态估值引擎」（20260908r）：data/valuation/000783.json kind==='changjiang' 闸门 =====
  // PB-ROE主模型（BVPS×PB三维锚定）+ SOTP四分部交叉验证 + 折溢价评级 + 买卖信号。
  // 20260908r 起 000783 从券商通用模型剥离（config kind 不再是 'broker'），改走本专用模型。
  try {
    const cjModel = require('../valuation/changjiang000783.js');
    if (cjModel.isChangjiangModel(bareSym)) {
      let price = null;
      try {
        const { getQuote } = require('../stockData');
        const q = await getQuote(symbol);
        if (q && q.price) price = q.price;
      } catch (e) { /* 取不到实时价则评级为 N/A */ }
      // 20261029o：V3-五法则 全量重算架构 → run 改 async（每次实时拉三表，刚性层取最新报告期）
      const cj = await cjModel.run(bareSym, { price });
      if (cj && cj.ok) {
        return Object.assign({}, cj, {
          success: true, dedicated: true, date: new Date().toISOString(),
          stockName: stockName || companyName || cj.stockName,
          ver: 'DEDICATED',
        });
      }
      console.warn('[AI 估值] 长江专属模型失败，回退旧流程:', cj && cj.error);
    }
  } catch (e) { console.warn('[AI 估值] 长江专属模型加载失败:', e.message); }
  // ===== 麦捷科技专属「动态逻辑估值模型 V1.0」（20260909b）：data/valuation/300319.json kind==='maijie' 闸门 =====
  // 时间引擎 + 画像诊断 + 三情景（基准60/乐观20/悲观20）+ 四路估值（PE30/PB-ROE25/EV-EBITDA20/DCF25）
  // + 相对/绝对交叉验证 + 安全边际 + 三档评级（低估/合理/高估）。
  try {
    const mjModel = require('../valuation/maijie300319.js');
    if (mjModel.isMaijieModel(bareSym)) {
      let price = null, pe = null, pb = null;
      try {
        const { getQuote } = require('../stockData');
        const q = await getQuote(symbol);
        if (q && q.price) price = q.price;
        if (q && q.pe) pe = q.pe;
        if (q && q.pb) pb = q.pb;
      } catch (e) { /* 取不到实时价则评级为 N/A */ }
      const mj = mjModel.run(bareSym, { price, pe, pb });
      if (mj && mj.ok) {
        return Object.assign({}, mj, {
          success: true, dedicated: true, date: new Date().toISOString(),
          stockName: stockName || companyName || mj.stockName,
          ver: 'DEDICATED',
        });
      }
      console.warn('[AI 估值] 麦捷专属模型失败，回退旧流程:', mj && mj.error);
    }
  } catch (e) { console.warn('[AI 估值] 麦捷专属模型加载失败:', e.message); }
  // ===== 电气风电专属「动态周期估值模型 DCAVM v1.0」（20260909h）：data/valuation/688660.json kind==='dcavm' 闸门 =====
  // 针对风电设备强周期、TTM PE 常为负：景气周期评分 + 归一化盈利 + 三阶段FCFF·DCF + 相对(PE/PB-ROE/EV-EBITDA/EV-Sales) + SOTP + 订单辅助 + 周期阶段动态加权合成。
  try {
    const dcavmModel = require('../valuation/dcavm688660.js');
    if (dcavmModel.isDcavmModel(bareSym)) {
      let price = null, pe = null, pb = null;
      try {
        const { getQuote } = require('../stockData');
        const q = await getQuote(symbol);
        if (q && q.price) price = q.price;
        if (q && q.pe) pe = q.pe;
        if (q && q.pb) pb = q.pb;
      } catch (e) { /* 取不到实时价则评级为 N/A */ }
      const dv = dcavmModel.run(bareSym, { price, pe, pb });
      if (dv && dv.ok) {
        return Object.assign({}, dv, {
          success: true, dedicated: true, date: new Date().toISOString(),
          stockName: stockName || companyName || dv.stockName,
          ver: 'DEDICATED',
        });
      }
      console.warn('[AI 估值] 电气风电 DCAVM 专属模型失败，回退旧流程:', dv && dv.error);
    }
  } catch (e) { console.warn('[AI 估值] 电气风电 DCAVM 专属模型加载失败:', e.message); }

  // ===== 20260916g：新洋丰（000902）专属「永久逻辑」估值引擎 =====
  // 指令要点：逻辑框架永久不变、参数按最新财报/公告动态更新；正常化盈利为锚（禁止单一年份 PE）；
  // 分部优先再汇总（磷复肥主业 / 磷矿资源增量 / 磷酸铁与精细化工）；
  // 模块 A 正常化PE(主) / B PB-ROE(交叉) / C DCF(参考) / D 磷矿资源期权(独立) / E 磷酸铁(期权)；
  // 三情景（悲观/基准/乐观）+ 敏感性 + 失效预警。全部确定性计算，不调用 LLM。
  try {
    const xyfModel = require('../valuation/xinyangfeng000902.js');
    if (xyfModel.isXinyangfengModel(bareSym)) {
      let price = null, pe = null, pb = null;
      try {
        const { getQuote } = require('../stockData');
        const q = await getQuote(symbol);
        if (q && q.price) price = q.price;
        if (q && q.pe) pe = q.pe;
        if (q && q.pb) pb = q.pb;
      } catch (e) { /* 取不到实时价则评级为 N/A，仅输出区间 */ }
      const xy = xyfModel.run(bareSym, { price, pe, pb });
      if (xy && xy.ok) {
        return Object.assign({}, xy, {
          success: true, dedicated: true, date: new Date().toISOString(),
          stockName: stockName || companyName || xy.stockName,
          ver: 'DEDICATED',
        });
      }
      console.warn('[AI 估值] 新洋丰专属模型失败，回退旧流程:', xy && xy.error);
    }
  } catch (e) { console.warn('[AI 估值] 新洋丰专属模型加载失败:', e.message); }

  // ===== 20260919f：万润股份（002643）专属「永久逻辑」估值引擎 =====
  // 依《万润股份永久有效逻辑估值模型》：三层加权 PB-ROE 50% / PE 35% / DCF 15%；
  // 五业务单元（显示/环保/半导体/生命科学/新能源）仅叙事、新能源按期权价值不单独估值；
  // 防失真规则（汇兑剥离/季报ROE八折/股本追踪/分歧预警>50%/大客户/汇率/新产能）。全部确定性计算，不调用 LLM。
  try {
    const wrModel = require('../valuation/wanrun002643.js');
    if (wrModel.isWanrunModel(bareSym)) {
      let price = null, pe = null, pb = null;
      try {
        const { getQuote } = require('../stockData');
        const q = await getQuote(symbol);
        if (q && q.price) price = q.price;
        if (q && q.pe) pe = q.pe;
        if (q && q.pb) pb = q.pb;
      } catch (e) { /* 取不到实时价则评级为 N/A，仅输出区间 */ }
      // 20261029s：v2.0 数据频率自适应版 → run 改 async（每次实时拉东财三表，禁读静态配置估值）
      const wr = await wrModel.run(bareSym, { price, pe, pb });
      if (wr && wr.ok) {
        return Object.assign({}, wr, {
          success: true, dedicated: true, date: new Date().toISOString(),
          stockName: stockName || companyName || wr.stockName,
          ver: 'DEDICATED',
        });
      }
      console.warn('[AI 估值] 万润专属模型失败，回退旧流程:', wr && wr.error);
    }
  } catch (e) { console.warn('[AI 估值] 万润专属模型加载失败:', e.message); }

  // ===== 20261104i：威高血净（603014）专属「动态估值引擎」（九指令整合版） =====
  // 并表状态 P/C/F 识别 → 三口径桥接 → 新鲜度分级 → 核心矩阵 → 承诺追踪 → DCF 分部三档 →
  // 协同期权（独立）→ 相对估值交叉 → PE 归因 → 对价检验 → 指令九 11 节输出。全部确定性计算，不调用 LLM。
  try {
    const wgModel = require('../valuation/weigao603014.js');
    if (wgModel.isWeigaoModel(bareSym)) {
      let price = null, pe = null, pb = null;
      try {
        const { getQuote } = require('../stockData');
        const q = await getQuote(symbol);
        if (q && q.price) price = q.price;
        if (q && q.pe) pe = q.pe;
        if (q && q.pb) pb = q.pb;
      } catch (e) { /* 取不到实时价则用配置快照价 */ }
      const wg = wgModel.run(bareSym, { price, pe, pb });
      if (wg && wg.ok) {
        return Object.assign({}, wg, {
          success: true, dedicated: true, date: new Date().toISOString(),
          stockName: stockName || companyName || wg.stockName,
          ver: 'DEDICATED',
        });
      }
      console.warn('[AI 估值] 威高血净专属模型失败，回退旧流程:', wg && wg.error);
    }
  } catch (e) { console.warn('[AI 估值] 威高血净专属模型加载失败:', e.message); }

  const cacheFile = path.join(CACHE_DIR, `${symbol}_valuation.json`);
  // 第149条：M037 门禁先于密钥/取数；on 时只允许读已存在的有效只读缓存，其余直接短路
  if (require('../examGate').localAiBlocked('M037')) {
    if (!force && fs.existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        const ttlOk = Date.now() - new Date(cached.date).getTime() < VALUATION_TTL_MS;
        if (cached.frozen || (ttlOk && cached.ver === VALUATION_VER)) return { success: true, ...cached, cached: true };
      } catch {}
    }
    return require('../examGate').localAiBlockResult('M037');
  }
  const cfg = loadConfig();
  if (!cfg.apiKey) {
    return { success: false, error: 'NO_KEY', message: '请先在「⚙️ AI 设置」中配置 API Key' };
  }
  let name = stockName || companyName;
  let ind = industry;
  if (!name) {
    try {
      const prof = await getCompanyProfile(symbol);
      name = prof.companyName;
      ind = prof.industry;
    } catch {}
  }
  // 本地财报数据库上下文（与财报解读模块同源；PDF 节选 12000 字，控制上下文体积）
  const localFin = await buildLocalEarningsContext(symbol, { pdfCharCap: 12000 }).catch(() => ({ ok: false }));
  const factAnchor = localFin.ok ? String(localFin.reportDate || '') : '';
  // 20261126d：读取条件不再以 !force 为前提——frozen（冻结复用）必须能压过 force，
  // 否则点一次「重新估值」就会把冻结的历史结论覆盖掉。普通缓存仍受 !force 约束。
  if (fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      const ttlOk = Date.now() - new Date(cached.date).getTime() < VALUATION_TTL_MS;
      // v2 锚点联动：本地财报期变化（新一期财报入库）即视为过期，避免缓存里历史财务长期不更新
      const anchorOk = !localFin.ok || (cached.ver === VALUATION_VER && cached.factAnchor === factAnchor);
      // 20261126d（用户裁决）：frozen = 复用某次既有结论（如阿里模型历史产出），
      // 在财报期未变的前提下即使 force 重算也直接返回它，避免被新模型产出覆盖。
      // 只有在本地财报入库（factAnchor 变化）或手写去掉 frozen 字段时才失效。
      if (cached.frozen && anchorOk && cached.ver === VALUATION_VER) {
        console.log(`[AI 估值] ${symbol} 命中冻结结论（${cached.model || '?'}，${String(cached.date || '').slice(0, 10)}），沿用至下一财报期`);
        return { success: true, ...cached, cached: true, frozen: true };
      }
      if (!force && ttlOk && anchorOk && cached.ver === VALUATION_VER) {
        return { success: true, ...cached, cached: true };
      }
    } catch {}

  }
  // 第149条：专属确定性估值分支已全部在前（不拦）；此处仅拦非专属的 AI 估值生成/刷新，缓存命中已返回
  {
    const _blocked = require('../examGate').localAiBlockResult('M037');
    if (_blocked) return _blocked;
  }
  const systemPrompt = loadPromptFile('valuation-system.md');
  const modelPick = pickModelFor(cfg, 'web');
  // 第129条（2026-12-23 用户指令）：活跃服务商统一为阿里百炼（qwen）。估值仍跟随全局
  // cfg.provider，不单独硬编码专用桶；切换服务商通过 AI 设置完成，估值链路不越权选型。
  // 历史记录：20261126d 曾固定走阿里 qwen 桶，20261127 改为跟随全局，20261223 恢复百炼为主用口径。
  const valProvider = cfg.provider;
  const valApiKey = cfg.apiKey;
  const valModel = modelPick.model || '';
  console.log(`[AI 估值] ${symbol} 使用模型：${valProvider} / ${valModel}`);
  const localBlock = localFin.ok
    ? `\n\n————【本地财报数据 · 来自工作台年报数据库】————\n${localFin.text}\n————（以上为本地年报数据库注入，历史财务必须优先引用本块，来源标注"年报数据库"）————`
    : `\n\n（注：本地年报数据库暂未覆盖该标的，历史财务请用上网搜索补抓，来源标注"补抓（上网搜索）+日期"。）`;
  // 20260905l：融合模式——读取工作台规则估值模型结论（深度分析磁盘缓存），注入给 AI 交叉验证
  // [第103条 20261219] 外部供料时代：AI 估值不再读取旧解读正文（避免旧内容/过期供料二次喂给模型）。
  let ruleBlock = '';
  try {
    const dir = path.join(__dirname, '..', '..', 'data', 'cache', 'deep-analysis');
    const bare = String(symbol).replace(/^(sh|sz|bj)/i, '');
    const candidates = [path.join(dir, `${symbol}.json`), path.join(dir, `${bare}.json`)];
    let cachedDeep = null;
    for (const p of candidates) {
      if (fs.existsSync(p)) { cachedDeep = JSON.parse(fs.readFileSync(p, 'utf8')); break; }
    }
    const cc = cachedDeep && cachedDeep.sections && cachedDeep.sections.conclusion;
    if (cc && cc.overallRating && cc.overallRating !== '数据不足') {
      const ruleDate = cachedDeep.cachedAt ? localDate(cachedDeep.cachedAt) : '未知';
      const fmtV = v => (v != null && isFinite(Number(v))) ? Number(v).toFixed(2) : '--';
      const lines = [];
      lines.push(`综合估值评级：${cc.overallRating}${cc.companyTypeName ? `（${cc.companyTypeName}）` : ''}`);
      if (Array.isArray(cc.ratings) && cc.ratings.length) {
        lines.push('各方法明细（确定性规则计算）：');
        cc.ratings.forEach(r => {
          let l = `- ${r.method}（权重 ${r.weight != null ? Math.round(r.weight * 100) + '%' : '--'}）：评级 ${r.rating}`;
          if (r.fairValue != null && isFinite(Number(r.fairValue))) l += `，合理估值 ¥${fmtV(r.fairValue)}`;
          if (Array.isArray(r.fairValueRange) && r.fairValueRange.length === 2) l += `，合理区间 ¥${fmtV(r.fairValueRange[0])} ~ ¥${fmtV(r.fairValueRange[1])}`;
          if (r.detail) l += `；${String(r.detail).slice(0, 200)}`;
          lines.push(l);
        });
      }
      if (Array.isArray(cc.fairValueRange) && cc.fairValueRange.length === 2) {
        lines.push(`综合合理估值区间：¥${fmtV(cc.fairValueRange[0])} ~ ¥${fmtV(cc.fairValueRange[1])}${cc.fairValueCenter != null ? `（中枢 ¥${fmtV(cc.fairValueCenter)}）` : ''}`);
      }
      if (cc.currentPrice != null && isFinite(Number(cc.currentPrice))) lines.push(`规则模型所用当前股价：¥${fmtV(cc.currentPrice)}`);
      if (cc.conclusionText) lines.push('规则模型结论文本（节选）：\n' + String(cc.conclusionText).slice(0, 1500));
      ruleBlock = `\n\n————【工作台规则估值模型计算结果】（内置确定性规则引擎，生成于 ${ruleDate}）————\n${lines.join('\n')}\n————（请对你的估值结果与上述规则模型结果交叉验证：方向与区间基本一致时在【当前判断】中明确说明"与工作台规则模型结论一致"以增强置信度；存在矛盾时必须解释差异原因（方法选择/参数假设/数据口径），给出你更认可的一方及理由；不得直接照抄规则模型数字，也不得无视矛盾）————`;
      console.log(`[AI 估值] ${symbol} 已注入规则估值模型结论（缓存 ${ruleDate}）`);
    } else {
      console.log(`[AI 估值] ${symbol} 深度分析缓存无规则估值结论，AI 独立估值`);
    }
  } catch (e) {
    console.warn('[AI 估值] 规则模型结论读取失败（不影响估值主流程）:', e.message);
  }
  const mode = localFin.ok ? 'local+web' : 'web';
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: `请对以下 A 股上市公司做估值分析：\n公司：${name || symbol}（代码 ${symbol}${ind ? '，行业：' + ind : ''}）。${localBlock}${ruleBlock}\n\n请用【上网搜索】仅补足上述注入块未覆盖的实时数据（最新行情、可比公司估值与宏观利率），严格按你的系统提示词中的"输出模板"给出结构化结论（内在价值区间 / 当前判断 / 安全边际 / 主要风险），并在每条数据后标注来源与日期。` },
  ];
  try {
    // 20261126c：估值链路联网+长上下文+长输出；实测豆包输出速度约 12 字/秒（qwen 约 26），
    // 叠加前置采集与火山检索后 180s 不够，按用户裁决放宽到 5 分钟。
    // 20261126d：mergeIntoUser —— 检索块并入 user 消息，保持「单 system」。
    // 实测豆包在双 system + 超长注入下会吐 <|FunctionCallBegin|> 标记或超时，单 system 正常。
    // 2026-11-30 第 05 条（S1-1 + S1-3）：语义化检索词 + 允许补二轮（估值属 4 类任务）
    const valOpts = { webSearch: true, timeoutMs: 300000, mergeIntoUser: true, twoRound: true, twoRoundGap: '可比公司 估值 宏观利率 最新行情', searchQuery: `${name || symbol} ${symbol} 估值 PE PB 行业对比 ${new Date().getFullYear()}年` };
    // 20261127：取消「阿里优先 + 权限失败回落」双层逻辑——估值只用当前服务商，失败就如实报错，
    // 不再静默切到另一个服务商（避免绕过用户的模型纪律，也让排障看到真实错误）。
    const content = await callLLM(valProvider, valApiKey, valModel, messages, valOpts);
    const text = String(content || '').trim();
    // 20261126d：输出合法性护栏——估值缓存窗口已放宽到 120 天，绝不能让「工具调用标记 / 空壳内容」写进缓存。
    // 实测豆包 doubao-seed-2-1-pro 曾在 300s 长输出下返回 87 字符的 <|FunctionCallBegin|> 标记。
    if (/<\|FunctionCall/i.test(text) || text.length < 300) {
      console.warn(`[AI 估值] ${symbol} 输出不合法（${text.length} 字符，含FunctionCall=${/<\|FunctionCall/i.test(text)}），放弃写入缓存`);
      return {
        success: false, error: 'BAD_OUTPUT',
        message: `模型未返回有效估值正文（返回 ${text.length} 字符，疑似工具调用标记或内容过短）。已放弃写入缓存，请重试；若持续出现请更换服务商。`,
        raw: text.slice(0, 200),
      };
    }
    const result = {
      symbol,
      stockName: name || symbol,
      industry: ind || '',
      content: String(content || '').trim(),
      date: new Date().toISOString(),
      model: valModel || (PROVIDERS[valProvider] ? PROVIDERS[valProvider].defModel : ''),
      provider: valProvider,
      mode, modelKind: modelPick.webSearch ? 'web' : 'web-noSearch',
      localDataUsed: localFin.ok,
      factAnchor,
      ver: VALUATION_VER,
    };
    try { fs.writeFileSync(cacheFile, JSON.stringify(result, null, 2), 'utf8'); } catch {}
    return { success: true, ...result, cached: false };
  } catch (e) {
    const status = e.response && e.response.status;
    let message = e.message;
    if (status === 400) message = '模型不支持该请求（400），请检查 AI 设置中的模型是否支持联网搜索。';
    else if (status === 401 || status === 403) message = 'API Key 无效或未授权（' + status + '），请检查 AI 设置。';
    return { success: false, error: 'LLM_ERROR', status, message, raw: (e.response && e.response.data ? JSON.stringify(e.response.data) : '').slice(0, 400) };
  }
}

/** 该标的是否拥有专属确定性估值模型（601318 平安 / 券商 / 688289 圣湘 / 603288 海天 / 600460 士兰），供路由闸门使用 */
function hasDedicatedValuation(symbol) {
  const bare = String(symbol || '').replace(/^(sh|sz|bj)/i, '');
  if (bare === '601318') return true;
  try {
    if (require('../valuation/brokerModel').isBrokerModel(bare)) return true;
    if (require('../valuation/sanxi688289.js').isSanxiModel(bare)) return true;
    if (require('../valuation/haitian603288.js').isHaitianModel(bare)) return true;
    if (require('../valuation/silan600460.js').isSilanModel(bare)) return true;
    if (require('../valuation/huaan600909.js').isHuaanModel(bare)) return true;
    if (require('../valuation/changjiang000783.js').isChangjiangModel(bare)) return true;
    if (require('../valuation/maijie300319.js').isMaijieModel(bare)) return true;
    if (require('../valuation/dcavm688660.js').isDcavmModel(bare)) return true;
    if (require('../valuation/xinyangfeng000902.js').isXinyangfengModel(bare)) return true;
    if (require('../valuation/wanrun002643.js').isWanrunModel(bare)) return true;
    if (require('../valuation/weigao603014.js').isWeigaoModel(bare)) return true;
  } catch (e) { /* fallthrough */ }
  return false;
}

module.exports = { analyzeValuation, hasDedicatedValuation };
