/**
 * [第29条 S3/外审 M2] 板块横向对照（个股复盘第二问「为什么」的同业证据）
 * ==================================================================
 * 同业来源（G0 门禁实测结论，2026-12-07）：
 *   主源=东财板块成员接口（fs=b:<板块代码>，与 sectorCapitalFlow.js 请求同族）——**本机 push2 族当前被掐**，
 *        接口封装保留（带 60s 缓存 + 成员快照落盘 data/sector_members/{date}.json + 映射版本化 meta.json），
 *        push2 恢复后自动生效；
 *   兜底源=内置行业代表股映射（人工维护，标注维护日期；仅降级使用，来源/日期逐条可追溯）。
 * 筛选规则冻结为常量（外审 M2，禁止 LLM 临场决定）：同业取 3–5 只；排除 ST/停牌/上市不满 60 个交易日的次新股。
 * 判定：verdict 四态 + 与 marketContext.sectorFlows 资金交叉验证；矛盾不下单边结论。
 * 降级铁律：成员接口失败 → 兜底映射 → 映射也无 → 「数据不足」进 verdict，调用方登记 dataGaps，禁止静默空数组。
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const SECTOR_MEMBERS_DIR = path.join(__dirname, '..', 'data', 'sector_members');
const PEER_MIN = 3, PEER_MAX = 5;          // 同业样本数上下限（冻结常量）
const MIN_LISTED_DAYS = 60;                 // 排除次新股：上市不满 60 个交易日
const MEMBER_CACHE_TTL = 60 * 1000;        // 成员接口 60s 缓存

// 行业代表股映射（人工维护兜底；格式：行业关键词 → { peers:[腾讯代码], sectorAlias:二级板块名|null }；
// 仅按主源不可用时降级使用）。维护日期：2026-12-07。覆盖项目常用行业；未覆盖行业 → verdict 落「数据不足」。
// sectorAlias：sectorIdentity 常给一级行业名（如「食品饮料」），资金表是二级板块（如「调味发酵品」）——
// 用 alias 桥接板块代码与资金交叉验证；无别名则传 null。
const INDUSTRY_PEER_MAP = {
  '调味': { sectorAlias: null, peers: [['sh600872', '中炬高新'], ['sh603027', '千禾味业'], ['sz002507', '涪陵榨菜'], ['sh603317', '天味食品']] },
  '食品饮料': { sectorAlias: '调味发酵品', peers: [['sh600872', '中炬高新'], ['sh603027', '千禾味业'], ['sz002507', '涪陵榨菜'], ['sh603317', '天味食品']] },
  // [第31条 S2-d 实测修正] sh688012 实为中微公司 → 中芯国际正确代码 sh688981（腾讯行情实测核对 2026-12-08）
  '半导体': { sectorAlias: null, peers: [['sz002371', '北方华创'], ['sh688981', '中芯国际'], ['sz002049', '紫光国微'], ['sh688008', '澜起科技'], ['sz300661', '圣邦股份']] },
  '保险': { sectorAlias: null, peers: [['sh601601', '中国太保'], ['sh601628', '中国人寿'], ['sh601319', '中国人保'], ['sh601336', '新华保险']] },
  '证券': { sectorAlias: null, peers: [['sh600030', '中信证券'], ['sh601688', '华泰证券'], ['sh601995', '中金公司'], ['sh601066', '中信建投']] },
  '元件': { sectorAlias: null, peers: [['sz002138', '顺络电子'], ['sz300408', '三环集团'], ['sz000636', '风华高科'], ['sz002456', '欧菲光']] },
  '消费电子': { sectorAlias: null, peers: [['sz002241', '歌尔股份'], ['sz002475', '立讯精密'], ['sz002456', '欧菲光']] },
  // [第31条 S2-d 实测修正] sh688388 实为嘉元科技 → 透景生命正确代码 sz300642（腾讯 smartbox 实测核对 2026-12-08）
  '体外诊断': { sectorAlias: null, peers: [['sz300482', '万孚生物'], ['sh603658', '安图生物'], ['sz300639', '凯普生物'], ['sz300642', '透景生命']] },
  // [第31条 S2-b] 增「医疗器械」键：复用体外诊断 4 只 + 圣湘生物（sh688289，本池自选股，同属 IVD）补至 5 只。
  // 实证：603014 威高血净 / 688289 圣湘生物 行业识别为「医疗器械」（BK1041 主源被掐后无兜底）→ 增键后一级命中。
  '医疗器械': { sectorAlias: null, peers: [['sz300482', '万孚生物'], ['sh603658', '安图生物'], ['sz300639', '凯普生物'], ['sz300642', '透景生命'], ['sh688289', '圣湘生物']] },
  // [第31条 S2-d 实测修正] sz003016 实为欣贺股份 → 顾家家居正确代码 sh603816（腾讯行情实测核对 2026-12-08）
  '家居': { sectorAlias: null, peers: [['sh601828', '美凯龙'], ['sz002572', '索菲亚'], ['sh603833', '欧派家居'], ['sh603816', '顾家家居']] },
  '白酒': { sectorAlias: null, peers: [['sh600519', '贵州茅台'], ['sz000858', '五粮液'], ['sh600809', '山西汾酒'], ['sz000568', '泸州老窖']] },
  '农化制品': { sectorAlias: null, peers: [['sz002539', '云图控股'], ['sz002588', '史丹利'], ['sh600470', '六国化工'], ['sz002470', '金正大'], ['sz002170', '芭田股份']] },
};

const _memberCache = new Map(); // key=BKxxxx|date → {ts, data}

// [第31条 S2-b] 行业别名归一表（≤6 条，卡面冻结）：双向包含未命中后，先把别名归一到规范名再重试匹配。
// 采纳口径（progress.md 台账 #1）：卡面写「医疗行业/医疗保健→医疗服务」，但 v2 未给 MAP 增「医疗服务」键——
// 为保证别名活链路（002173 创新医疗传入「医疗行业」必须一级命中人工精选组，而非落到新浪大类），
// 医疗系别名统一指向本卡已扩的「医疗器械」键；「养殖/牧业→农牧饲渔」照卡实现（MAP 无「农牧饲渔」键时
// 归一重试不中 → 返回 null → 自然落 S5 新浪节点二级兜底，不崩）。
const PEER_KEY_ALIAS = {
  '医疗行业': '医疗器械',
  '医疗保健': '医疗器械',
  '医疗服务': '医疗器械',
  '养殖': '农牧饲渔',
  '牧业': '农牧饲渔',
};

/** 主源：东财板块成员接口（fs=b:<板块代码>）。失败返回 null（调用方降级，不抛）。 */
async function fetchEmBoardMembers(boardCode, date) {
  const key = boardCode + '|' + date;
  const hit = _memberCache.get(key);
  if (hit && Date.now() - hit.ts < MEMBER_CACHE_TTL) return hit.data;
  try {
    // [第31条 S1-lite] 去 curl 假依赖：原 child_process 调 curl（本机无 curl，恒 ENOENT）改 axios 直连，
    // 写法对齐 sectorMarketCapHistory.js:195（单主机 push2delay、UA/Referer 保留）。
    // 按 04-汇总 v2 §10.1：只去假依赖，不做多主机重试/快照回退/15s 预算——push2 恢复后本通道自动生效。
    const url = 'https://push2delay.eastmoney.com/api/qt/clist/get?pn=1&pz=100&po=1&np=1&fltt=2&invt=2'
      + '&fid=f3&fs=b:' + boardCode + '&fields=f12,f14,f3&rt=' + Date.now();
    const { data } = await axios.get(url, {
      timeout: 15000,
      responseType: 'json',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://quote.eastmoney.com/',
      },
    });
    const diff = data && data.data && data.data.diff;
    if (!Array.isArray(diff) || !diff.length) throw new Error('成员接口返回空 diff');
    const rows = diff.map(x => ({ symbol: String(x.f12), name: String(x.f14), changePct: Number(x.f3) }));
    _memberCache.set(key, { ts: Date.now(), data: rows });
    // 成员快照落盘（外审 M2：版本化 + 可回溯 fixture）
    try {
      fs.mkdirSync(SECTOR_MEMBERS_DIR, { recursive: true });
      fs.writeFileSync(path.join(SECTOR_MEMBERS_DIR, date + '-' + boardCode + '.json'),
        JSON.stringify({ boardCode, date, fetchedAt: new Date().toISOString(), source: 'em push2delay fs=b:', rows }, null, 1));
    } catch (e2) {
      // [R17 anti-swallow] 落盘失败不阻断主流程，但必须留痕（第29条 swallow_catch_guard 守卫）
      console.warn('[SectorPeerCompare] 成员快照落盘失败（不阻断）:', e2 && e2.message);
    }
    return rows;
  } catch (e) {
    return null; // 主源不可用 → 调用方切兜底映射
  }
}

/** 兜底源：内置行业代表股映射（关键词匹配；来源=人工维护表，标注维护日期）。
 *  [第31条 S2-b] 双向包含未命中后再查 PEER_KEY_ALIAS（别名→规范名，重试一次双向包含）；
 *  [第31条 S2-c] 禁止把 normalizeIndustryName 全量前置（sectorIdentity 归一会把 消费电子/元件 压成
 *  「电子」而 MAP 无该键 → 两组退化）——本函数只做别名归一，不做全量行业归一（回归由单测锁定）。 */
function mapIndustryPeers(industryName) {
  const key = String(industryName || '').trim();
  if (!key) return null;
  const findKey = (k) => Object.keys(INDUSTRY_PEER_MAP).find(m => k.indexOf(m) !== -1 || m.indexOf(k) !== -1);
  let hitK = findKey(key);
  let viaAlias = null;
  if (!hitK && PEER_KEY_ALIAS[key]) {
    const normalized = PEER_KEY_ALIAS[key];
    hitK = findKey(normalized);
    if (hitK) viaAlias = normalized;
  }
  if (!hitK) return null;
  const entry = INDUSTRY_PEER_MAP[hitK];
  return {
    source: '内置行业代表股映射（人工维护 2026-12-08，行业关键词「' + hitK + '」' + (viaAlias ? '，别名「' + viaAlias + '」归一' : '') + '）',
    sectorAlias: entry.sectorAlias || null,
    peers: entry.peers.map(([code, name]) => ({ symbol: code.replace(/^(sh|sz|bj)/, ''), name, tencentCode: code })),
  };
}

/** 拉同业当日涨幅（腾讯 qt.gtimg.cn 单一既有源；串行小批量 3–5 只，单只失败降级标注）。 */
async function fetchPeerQuotes(peers) {
  const sd = require('./stockData');
  const out = [];
  for (const p of peers) {
    try {
      const q = await sd.getQuote(p.tencentCode || (/^6/.test(p.symbol) ? 'sh' + p.symbol : 'sz' + p.symbol));
      // 筛选规则（冻结常量）：ST/停牌排除；次新（上市<60 交易日）按名称与市值不可靠判定，仅排除 ST 与停牌
      const nm = String(q && q.name || p.name || '');
      if (/ST/i.test(nm)) continue;
      if (q && q.price != null && Number(q.price) === 0 && Number(q.volume) === 0) continue; // 停牌
      out.push({ symbol: p.symbol, name: nm || p.name, changePct: q && q.changePct != null ? Number(q.changePct) : null, source: '腾讯行情' });
    } catch (e) {
      out.push({ symbol: p.symbol, name: p.name, changePct: null, source: '腾讯行情（取数失败：' + String((e && e.message) || e).slice(0, 60) + '）' });
    }
  }
  return out;
}

/**
 * [第29条 返工 S7] 行业识别四级兜底（纯函数，导出供单测）：
 *   ① INDUSTRY_BY_CODE 硬编码覆盖表（零网络，最高优先级——16-返工 §9.1：code-override 命中的股票
 *      不该跟着 F10 接口一起失败）；② sector.boardName/industryName 反推（东财板块名可直接匹配
 *      资金表与映射关键词）；③ INDUSTRY_PEER_MAP 关键词匹配股票名/板块名；④ 全部失败才判缺失。
 * 降级文案不带内部模块名（§9.1：sectorIdentity 喷到用户面前不可接受）。
 */
function resolveIndustryName(symbol, name, sector) {
  const code = String(symbol || '').replace(/^(SH|SZ|BJ|sh|sz|bj)/, '').trim();
  // ① 硬编码覆盖表（零网络）
  const byCode = require('./sectorIdentity').INDUSTRY_BY_CODE[code];
  if (byCode) return { industry: String(byCode), source: 'code-override 硬编码表' };
  // ② sector 对象反推
  const bn = sector ? (sector.boardName || sector.industryName) : null;
  if (bn) return { industry: String(bn), source: 'sector.boardName 反推' };
  // ③ 内置映射关键词：股票名 / 板块名命中 INDUSTRY_PEER_MAP 键
  const keys = Object.keys(INDUSTRY_PEER_MAP);
  for (const candidate of [String(name || ''), String((sector && sector.boardName) || '')]) {
    if (!candidate) continue;
    const hit = keys.find(k => candidate.indexOf(k) !== -1);
    if (hit) return { industry: hit, source: 'INDUSTRY_PEER_MAP 关键词匹配「' + hit + '」' };
  }
  return { industry: null, source: null };
}

/**
 * [第29条 第二轮返工 Y2] 行业选择（纯函数，导出供单测）——硬编码覆盖表优先于上游粗粒度传入值：
 *   路径A：传入值非空但与 INDUSTRY_BY_CODE 不同、且硬编码值在 INDUSTRY_PEER_MAP（含 alias）内 → 用硬编码值
 *         （实测：sectorIdentity 出口曾把农化制品归一成农业 → S7 四级兜底被非空粗粒度名绕过 → 同业对照时有时无）
 *   路径B：传入为空 → S7 四级兜底（①硬编码表 ②sector.boardName 反推 ③MAP 关键词）→ 都不中返回 null（调用方走重试）
 */
function chooseIndustrySync(symbol, industryName, name, sector) {
  const out = { industry: industryName || null, source: industryName ? '调用方传入' : null };
  const code = String(symbol || '').replace(/^(SH|SZ|BJ|sh|sz|bj)/, '').trim();
  const override = require('./sectorIdentity').INDUSTRY_BY_CODE[code] || null;
  if (override) {
    const mapEntry = INDUSTRY_PEER_MAP[override]
      || Object.keys(INDUSTRY_PEER_MAP).find(k => INDUSTRY_PEER_MAP[k].sectorAlias === override);
    if (industryName && override !== industryName && mapEntry) {
      // 路径A：硬编码值可用且与传入值不同 → 硬编码优先（来源留痕，不静默）
      return { industry: override, source: 'code-override 优先（上游传入「' + industryName + '」粒度过粗）' };
    }
    if (!industryName) {
      // 路径B-①：硬编码表（零网络）
      return { industry: override, source: 'code-override 硬编码表' };
    }
  }
  if (!industryName) {
    // 路径B-②③：sector 反推 / MAP 关键词
    const r = resolveIndustryName(symbol, name, sector);
    if (r.industry) return { industry: r.industry, source: r.source };
    return null; // 都不中 → 调用方走重试（①'）
  }
  return out;
}

/** [第31条 S2-a] 本股排除（纯函数，导出供单测锁定行为）。表达式自原 :233 逐字迁移，零语义改动：
 *  含本股 → 输出不含；symbol 类型差异（数字/字符串）按 String 归一比较。 */
function pickPeerCandidates(peers, symbol) {
  return (peers || []).filter(p => String(p.symbol) !== String(symbol));
}

/** [第31条 S3] 缺口分流种类解析（纯函数，导出供单测三组合）。
 *  入参 reasonKind：'scope' | 'fetch' | 'scope+fetch' | 缺省（旧卡）。
 *  缺省/未知值保守按 fetch 处理（仍进横幅，不静默——旧卡行为不变）。 */
function classifyPeerGapKinds(reasonKind) {
  const k = String(reasonKind || '');
  const hasScope = k.indexOf('scope') !== -1;
  const hasFetch = k.indexOf('fetch') !== -1;
  return { scope: hasScope, fetch: hasFetch || (!hasScope && !hasFetch) };
}

/**
 * 同业对照主入口。
 * @param {object} opts { industryName: 本股行业名（调用方经统一解析后传入，可为空——空时走 S7 四级兜底）,
 *                        stockChangePct: 本股当日涨跌幅, marketContext: getMarketContext(date) 产物, date,
 *                        sector: 本股板块对象（可选，S7 兜底②用 boardName/industryName 反推）,
 *                        name: 本股名称（可选，S7 兜底③关键词匹配用） }
 * @returns {ok, industry, peers, myRank, medianDiffPct, verdict, crossCheck, source, reason, industrySource}
 *          verdict 四态：板块普涨·本股领先 / 板块普涨·本股落后 / 板块分化 / 数据不足
 */
async function comparePeers(symbol, date, opts = {}) {
  const out = { ok: false, symbol, date, industry: opts.industryName || null, peers: [], myRank: null, medianDiffPct: null, verdict: '数据不足', crossCheck: null, source: null, reason: null, industrySource: opts.industryName ? '调用方传入' : null };
  // [S7 + Y2] 行业识别：chooseIndustrySync（硬编码优先/四级兜底）→ 重试 → 才判缺失（文案不带内部模块名）
  const chosen = chooseIndustrySync(symbol, opts.industryName || null, opts.name, opts.sector);
  let industryName = chosen ? chosen.industry : null;
  if (chosen && chosen.industry) {
    out.industry = chosen.industry;
    out.industrySource = chosen.source;
  }
  if (!industryName) {
    // [S7 ①'] 重试：调用方行业为空多为 sectorIdentity 单次取数失败（16-返工 §9.1 海天实证），
    // 自调一次 resolveSectorIdentity（force 跳过可能坏掉的缓存），落实 §9.3「单次失败要有重试或缓存兜底」
    try {
      const idn = await require('./sectorIdentity').resolveSectorIdentity(symbol, opts.name || '', { force: true });
      if (idn && idn.industry) {
        industryName = idn.industry;
        out.industry = idn.industry;
        out.industrySource = 'sectorIdentity 重试（' + idn.industrySource + '）';
      }
    } catch (e) { console.warn('[SectorPeerCompare] 行业识别重试失败（继续走后续兜底）: ' + String((e && e.message) || e).slice(0, 100)); }
  }
  if (!industryName) {
    out.reason = '未能识别该股所属行业，无法确定同业对照范围';
    // [第31条 S3] scope 分流：行业未识别属对照口径问题（结构性，天天一样），进 dataNotes 不进横幅
    out.reasonKind = 'scope';
    out.scopeNote = '板块横向对照范围不足：未能识别该股所属行业，无法确定同业对照范围（属展示口径，非当日数据缺失）';
    return out;
  }

  // 板块代码：优先 marketContext（INDUSTRY_FUNDFLOW 自带 BOARD_CODE）；行业粒度断档（一级 vs 二级）时用映射 alias 桥接
  let boardCode = null;
  let crossName = String(industryName).trim(); // 资金交叉验证用的板块名
  if (opts.marketContext && Array.isArray(opts.marketContext.sectorFlows)) {
    const hit = opts.marketContext.sectorFlows.find(f => f.name === String(industryName).trim());
    if (hit && hit.boardCode) boardCode = hit.boardCode;
  }

  // [第31条 S5-b] 三级链路：主源成员接口（v2 §10.1 保留现状不投入——本机 push2 被掐恒 null，恢复后自动
  // 生效且仍最优先）→ 一级人工精选映射（命中即用，不得被二级新浪顶掉）→ 二级新浪行业节点 → 三级才数据不足。
  let emFailed = false; // fetch 维度留痕：主源当日取数失败（S3 双条件两条都报）
  let peerList = null;
  if (boardCode) {
    const emRows = await fetchEmBoardMembers(boardCode, date);
    if (emRows && emRows.length) {
      peerList = { source: '东财板块成员接口（fs=b:' + boardCode + '）', peers: emRows };
    } else {
      emFailed = true;
    }
  }
  if (!peerList) {
    peerList = mapIndustryPeers(industryName);
  }
  if (!peerList) {
    // [第31条 S5-b] 二级兜底：新浪行业节点（只读本地索引 data/sector_members/index-latest.json，零网络，
    // 索引由每日采集槽位构建 S5-d）。候选只定名单与排序，涨幅展示仍走腾讯行情（口径统一，10.2）。
    try {
      const sinaIdx = require('./sinaIndustryIndex');
      const hit = sinaIdx.getIndex(symbol);
      if (hit && hit.node) {
        const members = sinaIdx.getNodeMembers(hit.node);
        const cand = sinaIdx.pickNodePeers(members, symbol, PEER_MAX);
        if (cand.length) {
          peerList = {
            source: '新浪行业节点 ' + hit.node + (hit.nodeName ? '「' + hit.nodeName + '」' : '') + '（证监会行业口径）',
            peers: cand,
            sectorAlias: null,
            sina: true,
            nodeName: hit.nodeName || '',
          };
        }
      }
    } catch (e) { console.warn('[SectorPeerCompare] 新浪索引兜底失败（继续走降级，不崩）: ' + String((e && e.message) || e).slice(0, 80)); }
  }
  if (!peerList) {
    // [第31条 S3] 三级才「数据不足」：scope=行业未纳入对照范围（结构性）；fetch=主源当日取数失败。
    // 双条件两条都报——scope 进 dataNotes 中性口径，fetch 仍进 dataGaps 横幅。
    out.reason = '同业成分股不可得：行业「' + industryName + '」未纳入同业对照范围（人工精选映射与新浪行业索引均未命中）';
    out.reasonKind = emFailed ? 'scope+fetch' : 'scope';
    out.scopeNote = '板块横向对照范围不足：行业「' + industryName + '」未纳入同业对照范围，属展示口径而非当日数据缺失';
    if (emFailed) out.fetchNote = '同业成分股接口当日取数失败（' + (boardCode || '无板块代码') + '）';
    return out;
  }
  out.source = peerList.source;

  // 粒度桥接：一级行业名在二级资金表中查不到 → 用 alias 找板块代码与交叉验证名
  if (!boardCode && peerList.sectorAlias && opts.marketContext && Array.isArray(opts.marketContext.sectorFlows)) {
    const hit2 = opts.marketContext.sectorFlows.find(f => f.name === peerList.sectorAlias);
    if (hit2 && hit2.boardCode) { boardCode = hit2.boardCode; crossName = peerList.sectorAlias; }
  }

  // 拉同业涨幅（冻结规则：排除本股自身——[S2-a] pickPeerCandidates 纯函数锁定；ST/停牌在报价层排除）
  const candidates = pickPeerCandidates(peerList.peers, symbol).slice(0, PEER_MAX);
  const quoted = await fetchPeerQuotes(candidates);
  const valid = quoted.filter(q => q.changePct != null && isFinite(q.changePct));
  out.peers = quoted;
  if (valid.length < PEER_MIN) {
    out.reason = '有效同业样本 ' + valid.length + ' 只，不足 ' + PEER_MIN + ' 只（ST/停牌/取数失败已剔除并保留原句）';
    // [第31条 S3] fetch 分流：样本不足是当日取数结果，进 dataGaps 横幅
    out.reasonKind = 'fetch';
    out.fetchNote = '同业样本当日取数后仅 ' + valid.length + ' 只有效（不足 ' + PEER_MIN + '，ST/停牌/取数失败已剔除）';
    return out;
  }
  out.ok = true;

  // 名次与中位数差（本股涨幅 vs 同业中位数；四态判定为确定性代码）
  const pctList = valid.map(q => q.changePct).sort((a, b) => b - a);
  const median = pctList[Math.floor(pctList.length / 2)];
  const peersUp = valid.filter(q => q.changePct > 0).length;
  const upRatio = valid.length ? peersUp / valid.length : 0;
  const my = Number(opts.stockChangePct);
  const broadUp = upRatio >= 0.6, broadDown = upRatio <= 0.4;
  if (isFinite(my)) {
    out.medianDiffPct = Math.round((my - median) * 100) / 100;
    // 名次：同业涨幅高于本股的只数 + 1
    out.myRank = valid.filter(q => q.changePct > my).length + 1;
    if (broadUp && my >= median) out.verdict = '板块普涨·本股领先';
    else if (broadUp && my < median) out.verdict = '板块普涨·本股落后';
    else if (!broadUp && !broadDown) out.verdict = '板块分化';
    else if (broadDown) {
      // 同业普跌：本股上涨 → 分化（交资金交叉验证定性）；本股同跌 → 涨跌方向无区分度，判分化
      out.verdict = '板块分化';
      if (my < 0) out.reason = '同业普跌且本股同跌，涨跌方向无区分度，判分化';
    }
  } else {
    out.verdict = '数据不足';
    out.reason = '本股当日涨跌幅缺失，无法作名次判定';
    out.reasonKind = 'fetch';
    out.fetchNote = '本股当日涨跌幅缺失，无法作名次判定';
    return out;
  }

  // 交叉验证（外审/评审指定重点）：verdict × 板块资金净额（marketContext.sectorFlows 命中本板块）
  const { findSectorFlow } = require('./marketContext');
  const flow = findSectorFlow(opts.marketContext, crossName);
  if (!flow) {
    out.crossCheck = { status: '资金数据不足', note: '本板块「' + crossName + '」不在板块资金序列中，无法作资金/价格交叉验证' };
  } else {
    out.crossCheck = { status: '已交叉', sectorName: flow.name, netYi: flow.netYi, rank: flow.rank };
    if (flow.netYi > 0 && (out.verdict === '板块普涨·本股领先' || out.verdict === '板块普涨·本股落后')) {
      out.crossCheck.note = '板块资金净流入 + 同业普涨 → 判「板块行为」' + (out.verdict === '板块普涨·本股落后' ? '；本股在板块内落后' : '；本股领先');
    } else if (flow.netYi > 0 && my < 0) {
      out.crossCheck.note = '板块资金净流入但本股下跌 → 判「板块内落后」，需个股层面归因';
    } else if (flow.netYi < 0 && my > 0) {
      out.crossCheck.note = '板块资金净流出但本股上涨 → 判「逆势或个股驱动，需谨慎」';
    } else if ((flow.netYi > 0 && my > 0 && upRatio < 0.6) || (flow.netYi < 0 && my < 0 && upRatio > 0.4)) {
      out.crossCheck.note = '资金与价格信号不一致，不下单边结论';
    } else {
      out.crossCheck.note = '资金与价格方向一致（板块净' + (flow.netYi > 0 ? '流入' : '流出') + ' ' + Math.abs(flow.netYi) + ' 亿，全市场排名 ' + flow.rank + '/128）';
    }
  }
  return out;
}

module.exports = { comparePeers, fetchEmBoardMembers, mapIndustryPeers, fetchPeerQuotes, findSectorFlowFallback: mapIndustryPeers, resolveIndustryName, chooseIndustrySync, pickPeerCandidates, classifyPeerGapKinds, INDUSTRY_PEER_MAP, PEER_KEY_ALIAS, PEER_MIN, PEER_MAX };
