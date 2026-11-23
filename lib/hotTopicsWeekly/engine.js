/**
 * 板块舆情热度周榜 · 周聚合计算引擎（20260913h 双社区源）
 * --------------------------------------------------------------
 * 流程：本周已有每日采集文件 → 帖子/快讯按 id 去重 → 五项原始指标（A 舆情曝光 / B 社区讨论 /
 * C 韭菜讨论 / D 舆情情感 / E 社区情感）→ Min-Max 归一化(A/B/C) → 加权基础分 →
 * 三路交叉验证修正(5 组合，外部输入=行业5日涨幅/主力5日净占比/归一化A、B) →
 * 热度等级 + 情绪标签 + 告警 → 降序榜单。
 *
 * 铁律：全部确定性代码计算，无 LLM；社区源缺失时自动降级（权重重分配并在 meta 标注）。
 * 口径：A=本周归属快讯条数（快讯无曝光量字段，以条数为代理指标）；B=社区讨论帖累计增量+
 *       采样帖浏览/评论之和；C=采样帖中韭菜句式帖数；D/E=看多占比(%)。
 * 社区源（20260913h 起双源合并）：`gubaEm`=东方财富股吧板块吧（真实散户帖，**只参与 C/E**）；
 *       `guba`=同花顺讨论 API（同时提供 B 的帖数增量与互动量）；两源任一有数据即不降级。
 *       ⚠️ B 的量级项一律取同花顺单源：东财 post_click_count 是真·浏览量（十万级）、同花顺 clicks 是
 *          点赞+转发（十位级），相加会让 B 被东财浏览量压垮并使排名偏向「恰好被东财覆盖的板块」。
 *          东财 `count`（板块总帖数）已采集存档，待「全量覆盖/分源归一化」后再用于 B 的增量。
 * 雪球热度（20261114c）：`xueqiu.boards` = 雪球公开 A 股关注榜按板块代表性成分股归集。
 *       只作**第六个参考维度**参与交叉验证修正（xqConfirm：共振 +3 / 单源热只标记不扣分），
 *       不进 A/B/C/D/E 加权、不进 Min-Max 归一化池；回传 topStock/topRank 使板块热度可落到个股。
 *       合规：社区热度代理，非权威行情，不作数字类结论依据。
 */
'use strict';
const { classifySentiment, isRookiePost, isSpam, normalizeText, buildMatcher } = require('./nlp');
const { buildPlatformCoverage } = require('./sources');
const { computeAvailableScore } = require('./score');
const { extractTopics } = require('./topics');

// ---------- ISO 周工具 ----------
function isoWeekKey(d) {
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((date - yearStart) / 86400000) + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
function mondayOf(d) {
  const date = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = date.getDay() || 7;
  date.setDate(date.getDate() - (day - 1));
  return date;
}
function fmtDate(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
/** 本自然周 周一..今天 的日期串列表（含端点） */
function weekDatesUntilToday(now) {
  const mon = mondayOf(now);
  const out = [];
  for (let i = 0; ; i++) {
    const d = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + i);
    out.push(fmtDate(d));
    if (fmtDate(d) === fmtDate(now)) break;
    if (i > 10) break; // 保险
  }
  return out;
}

// ---------- 归一化 ----------
function minMaxNormalize(values) {
  // values: Map<code, raw|null> → Map<code, 0..100|null>
  const entries = [...values.entries()].filter(([, v]) => v != null);
  const out = new Map();
  if (!entries.length) return out;
  let min = Infinity, max = -Infinity;
  for (const [, v] of entries) { if (v < min) min = v; if (v > max) max = v; }
  for (const [k, v] of values) {
    if (v == null) { out.set(k, null); continue; }
    out.set(k, max === min ? 50 : ((v - min) / (max - min)) * 100);
  }
  return out;
}

function clampScore(v) { return Math.max(0, Math.min(100, v)); }

/**
 * 交叉验证修正（#033 抽取为纯函数；新旧分共用同一套阈值，避免两套口径漂移）
 * @param {number} base 参与修正的基础分
 * @param {number|null} An A 归一化值
 * @param {number|null} Bn B 归一化值
 * @param {object} m 行情行
 * @param {object|null} xq 雪球板块数据
 * @param {object} cfg 配置
 */
function computeCrossAdjust(base, An, Bn, m, xq, cfg) {
  const cc = cfg.crossCheck || {};
  let xqSoloHot = false;
  if (cc.enabled === false || base == null) return { adj: 0, xqSoloHot };
  const parts = [];
  if (m.netPct5d != null && base >= (cc.fundConfirm?.scoreMin ?? 60) && m.netPct5d >= (cc.fundConfirm?.netPctMin ?? 1)) parts.push(cc.fundConfirm?.adj ?? 4);
  if (m.netPct5d != null && base >= (cc.fundDiverge?.scoreMin ?? 60) && m.netPct5d <= (cc.fundDiverge?.netPctMax ?? -1)) parts.push(cc.fundDiverge?.adj ?? -6);
  if (m.pct5d != null && base >= (cc.chaseOverheat?.scoreMin ?? 70) && m.pct5d >= (cc.chaseOverheat?.pctMin ?? 5)) parts.push(cc.chaseOverheat?.adj ?? -6);
  if (An != null && Bn != null && An >= (cc.resonance?.aMin ?? 70) && Bn >= (cc.resonance?.bMin ?? 70)) parts.push(cc.resonance?.adj ?? 4);
  if (An != null && Bn != null && Math.abs(An - Bn) >= (cc.resonance?.gapMin ?? 50)) parts.push(cc.resonance?.gapAdj ?? -3);
  const xqc = cc.xqConfirm || {};
  if (xqc.enabled !== false && xq && typeof xq.score === 'number' && xq.score >= (xqc.xqMin ?? 70)) {
    if (An != null && An <= (xqc.soloMaxA ?? 15)) {
      xqSoloHot = true;
      const gapAdj = xqc.gapAdj ?? 0;
      if (gapAdj) parts.push(gapAdj);
    } else if (An != null && An >= (xqc.aMin ?? 30)) {
      parts.push(xqc.adj ?? 3);
    }
  }
  const maxA = Math.abs(cc.maxAdjust ?? 8);
  const sum = parts.reduce((s, x) => s + x, 0);
  return { adj: Math.max(-maxA, Math.min(maxA, sum)), xqSoloHot };
}

function computeWeekly(boards, dailies, cfg) {
  const normName = s => String(s || '').toLowerCase().replace(/\s+/g, '');
  const baseName = s => String(s || '').replace(/[ⅠⅡⅢIV]+$/g, '').trim();

  // 0) 最新有效行情行（交叉验证输入）
  let marketRows = [];
  for (const d of dailies) {
    if (d.data.market && d.data.market.status === 'ok' && Array.isArray(d.data.market.rows) && d.data.market.rows.length) {
      marketRows = d.data.market.rows; // 取最近一个成功日
    }
  }
  // 0b) 雪球公开热度榜 → 板块归集（20261114c；取本周最近一个成功日）
  //     ⚠️ 只参与交叉验证修正，不进 A/B/C/D/E 加权，也不改变 Min-Max 的条数基数，
  //        因此新增本通道不会引起榜单名次系统性漂移。
  let xqBoards = {};
  let xqRows = 0;
  for (const d of dailies) {
    const x = d.data.xueqiu;
    if (x && x.status === 'ok' && x.boards && Object.keys(x.boards).length) {
      xqBoards = x.boards;
      xqRows = Number(x.rows) || 0;
    }
  }
  const xqAvailable = Object.keys(xqBoards).length > 0;
  const marketAvailable = marketRows.length > 0;
  // 快讯通道是否真的产出样本：status=ok 但 items=0 时 A 对全板块等值，按缺失处理。
  let newsAvailable = false;
  for (const d of dailies) {
    const n = d.data && d.data.news;
    if (n && n.status === 'ok' && Array.isArray(n.items) && n.items.length) { newsAvailable = true; break; }
  }
  // 社交平台覆盖只读现有文件，不补数；覆盖不足时页面标注，不按 0 分参与。
  const platformCoverage = buildPlatformCoverage(dailies);
  const marketByName = new Map();
  const marketByCode = new Map();
  for (const r of marketRows) {
    if (r.code) marketByCode.set(String(r.code).toUpperCase(), r);
    marketByName.set(normName(r.name), r);
    marketByName.set(normName(baseName(r.name)), r);
  }

  // 1) 匹配器（含主导股名归属）
  const leadingStocks = new Map();
  for (const r of marketRows) {
    if (r.maxStock) {
      const key = normName(baseName(r.name));
      if (!leadingStocks.has(key)) leadingStocks.set(key, []);
      leadingStocks.get(key).push(r.maxStock);
    }
  }
  const matcher = buildMatcher(boards, leadingStocks);

  // 2) 聚合容器
  const agg = new Map(); // code -> {name, newsCount, newsBull, newsBear, newsTotal, posts Map, clicks, comments, rookie, gubaBull, gubaBear, gubaTotal, countByDate}
  const boardByCode = new Map();
  for (const b of boards) {
    boardByCode.set(b.code, b);
    agg.set(b.code, {
      name: b.name, newsCount: 0, newsBull: 0, newsBear: 0, newsTotal: 0,
      posts: new Map(), clicks: 0, comments: 0, rookie: 0,
      gubaBull: 0, gubaBear: 0, gubaTotal: 0, countByDate: new Map(),
      clicksCounted: new Set(), // 已计入 B 互动量的帖 id（防跨日/跨源重复累加）
      bSeen: false,             // 同花顺是否覆盖到该板块（#033：区分“没覆盖”和“有覆盖但 0 帖”）
      eSeen: false,             // 社区是否采到该板块的非垃圾帖（#033：E 缺失不按 0 计）
    });
  }

  // 3) 舆情文本归属（跨日 + 按来源去重）
  // #044 用户裁决：同一数据源内同一条新闻只计一次；不同数据源允许重复计入，
  // 因为四路快讯各自进入 A（曝光）指标，跨源重复代表多通道独立曝光。
  const newsSeen = new Set();
  const newsBySource = {};
  let newsItemsTotal = 0;
  for (const d of dailies) {
    const items = (d.data.news && d.data.news.items) || [];
    for (const it of items) {
      const text = `${it.title || ''} ${it.text || ''}`.trim();
      if (!text) continue;
      const source = String(it.source || '未标注来源');
      const key = source + '|' + normalizeText(it.title || it.text || '').slice(0, 60);
      if (!key || newsSeen.has(key)) continue;
      newsSeen.add(key);
      newsItemsTotal++;
      newsBySource[source] = (newsBySource[source] || 0) + 1;
      const codes = matcher.attribute(text);
      const sent = classifySentiment(text);
      for (const code of codes) {
        const a = agg.get(code);
        if (!a) continue;
        a.newsCount++;
        a.newsTotal++;
        if (sent === 'bullish') a.newsBull++;
        else if (sent === 'bearish') a.newsBear++;
      }
    }
  }

  // 4) 社区帖子聚合（双源：东财股吧板块吧 'gubaEm' + 同花顺讨论 API 'guba'；跨日跨源按 post_id 去重；置顶帖不计入采样）
  //
  //    ⚠️ 口径边界（重要，勿混算）：两源的「互动量」量级不可比 —— 东财 `post_click_count` 是**真·浏览量**
  //    （单帖可达十万级），同花顺 `clicks` = 点赞+转发（十位级）。若相加，B 会被东财浏览量彻底压垮，
  //    且排名会偏向「恰好被东财覆盖到的板块」（东财受风控，本次仅覆盖 62/92 板块）。
  //    因此本版口径：**B 的「帖数增量 + 互动量」统一取同花顺**（口径一致、覆盖全部板块）；
  //    东财只贡献**采样帖**进入 C/E（占比/计数，不涉及量级混算），并在 sources 中单独报告。
  //    东财 `count`（板块总帖数）已随日文件采集存档，待「全量覆盖 或 分源归一化」后再用于 B 的增量。
  const COMMUNITY_SOURCES = [
    { key: 'gubaEm', tag: 'em', feedsB: false }, // 东方财富股吧（板块吧）
    { key: 'guba', tag: 'ths', feedsB: true },   // 同花顺讨论 API（B 的量级项来源）
  ];
  let gubaOkDays = 0;                  // 至少一个社区源提供数据的天数
  const srcOkDays = { em: 0, ths: 0 }; // 各源提供数据的天数（含 challenge 部分成功的天数）
  for (const d of dailies) {
    let dayAnyOk = false;
    for (const S of COMMUNITY_SOURCES) {
      const g = d.data[S.key];
      // ⚠️ 'challenge'（采集到一半被风控拦截）**已拿到的板块数据仍然有效**，必须照常并入——
      //    熔断的目的就是保住已抓到的数据，不能因为 status 不是 'ok' 就整包丢弃。
      //    仅当该源完全没产出板块数据（error/disabled/空）时才跳过。
      if (!g || !g.boards || !Object.keys(g.boards).length) continue;
      srcOkDays[S.tag]++;
      dayAnyOk = true;
      for (const [code, bd] of Object.entries(g.boards)) {
        const a = agg.get(code);
        if (!a) continue;
        if (S.feedsB) a.bSeen = true; // 同花顺覆盖到该板块；即使 0 帖也是“有覆盖的 0”，不是缺失
        if (S.feedsB && bd.count != null) a.countByDate.set(d.date, bd.count);
        for (const p of (bd.posts || [])) {
          if (!p.id) continue;
          const isNew = !a.posts.has(p.id);
          if (isNew) a.posts.set(p.id, p); // 帖子身份去重容器
          if (p.pinned) continue;
          if (isSpam(p.title)) continue;
          // B 的互动量：本源 feedsB（同花顺）且本帖尚未计入过同花顺互动量 → 累加一次。
          // ⚠️ 即便该帖身份此前由东财登记过，也不应丢失同花顺的互动量（两源 ID 命名空间不同，
          //     同一 id 跨源碰撞极罕见；但若发生，同花顺 clicks/comments 才是 B 的口径来源）。
          if (S.feedsB && !a.clicksCounted.has(p.id)) {
            a.clicksCounted.add(p.id);
            a.clicks += p.clicks || 0;
            a.comments += p.comments || 0;
          }
          // E/C（情绪/韭菜）按帖子身份去重：仅首次见到的帖参与采样（跨日/跨源各计一次）
          if (isNew) {
            if (isRookiePost(p.title)) a.rookie++;
            const sent = classifySentiment(p.title);
            a.gubaTotal++;
            a.eSeen = true;
            if (sent === 'bullish') a.gubaBull++;
            else if (sent === 'bearish') a.gubaBear++;
          }
        }
      }
    }
    if (dayAnyOk) gubaOkDays++;
  }

  // 5) 原始指标
  for (const [code, a] of agg) {
    // B 的帖数增量：相邻有效日 count 差值之和；单日 → 采样帖数近似（口径见文件头）
    const dates = [...a.countByDate.keys()].sort();
    let delta = null;
    if (dates.length >= 2) {
      delta = 0;
      for (let i = 1; i < dates.length; i++) delta += Math.max(0, a.countByDate.get(dates[i]) - a.countByDate.get(dates[i - 1]));
    } else if (dates.length === 1) {
      delta = a.posts.size; // 首日种子：采样帖数近似
    }
    a.B_raw = (delta != null || a.clicks || a.comments) ? (delta || 0) + a.clicks + a.comments : 0;
    a.A_raw = a.newsCount;
    a.C_raw = a.rookie;
    a.D_raw = a.newsTotal ? (a.newsBull / a.newsTotal) * 100 : null;
    a.E_raw = a.gubaTotal ? (a.gubaBull / a.gubaTotal) * 100 : null;
  }

  // 6) 榜单池：任一指标有值的板块（E 也算一个指标——只有社区情绪、A/B/C 皆 0 的板块不应被丢弃）
  const universe = [...agg.entries()].filter(([, a]) => (a.A_raw || 0) > 0 || (a.B_raw || 0) > 0 || (a.C_raw || 0) > 0 || a.E_raw != null);

  // 7) 归一化（A/B/C 计数型 Min-Max；D/E 本身 0~100 百分比，保留绝对口径）
  const A_n = minMaxNormalize(new Map(universe.map(([c, a]) => [c, a.A_raw])));
  const B_n = minMaxNormalize(new Map(universe.map(([c, a]) => [c, a.B_raw])));
  const C_n = minMaxNormalize(new Map(universe.map(([c, a]) => [c, a.C_raw])));

  // 8) 通道可用性与权重
  //    #033：不再把缺失指标按 0 计入；逐板块按 A/B/D/E 的实际可用性重分配。
  const thsAvailable = srcOkDays.ths > 0;
  const emAvailable = srcOkDays.em > 0;
  const communityAvailable = gubaOkDays > 0;
  const gubaAvailable = communityAvailable; // 兼容旧字段名（前端/外部读取）
  const legacyWeights = communityAvailable ? cfg.weights : cfg.degradeWeights;

  // 9) 逐板块算分
  const rows = [];
  const scoreBasisCounts = {};
  for (const [code, a] of universe) {
    const An = A_n.get(code), Bn = B_n.get(code), Cn = C_n.get(code);
    const xq = xqBoards[code] || null;

    // 可用性：全局通道可用 + 板块是否真的被该通道覆盖。
    // B：同花顺覆盖到板块才算可用；覆盖到但 0 帖是“有覆盖的 0”，仍然是可用值。
    // E：板块至少有一条非垃圾社区帖才有“看多占比”，无样本不是 0%。
    const avail = {
      A: newsAvailable,
      B: thsAvailable && a.bSeen,
      D: a.newsTotal > 0,
      E: communityAvailable && a.eSeen && a.gubaTotal > 0,
    };
    const AnAdj = avail.A ? An : null;
    const BnAdj = avail.B ? Bn : null;
    const DVal = avail.D ? a.D_raw : null;
    const EVal = avail.E ? a.E_raw : null;

    const scored = computeAvailableScore(
      { A: An, B: Bn, D: a.D_raw, E: a.E_raw },
      avail,
      cfg
    );
    const base = scored.score;
    if (base == null) continue;

    // 旧综合分：完整保留“缺失按 0 + 社区全挂才降级”的审计口径，便于前后对照。
    let legacyBase = 0;
    if (An != null) legacyBase += (legacyWeights.A || 0) * An;
    if (gubaAvailable && Bn != null) legacyBase += (legacyWeights.B || 0) * Bn;
    if (a.D_raw != null) legacyBase += (legacyWeights.D || 0) * a.D_raw;
    if (gubaAvailable && a.E_raw != null) legacyBase += (legacyWeights.E || 0) * a.E_raw;

    const m = marketByCode.get(String(code).toUpperCase()) ||
      marketByName.get(normName(a.name)) || marketByName.get(normName(baseName(a.name))) || {};
    const adjRes = computeCrossAdjust(base, AnAdj, BnAdj, m, xq, cfg);
    const legacyAdjRes = computeCrossAdjust(legacyBase, An, Bn, m, xq, cfg);
    const score = clampScore(base + adjRes.adj);
    const rawScore = clampScore(legacyBase + legacyAdjRes.adj);
    const xqSoloHot = adjRes.xqSoloHot;

    // 热度等级（按合并分）
    const lv = cfg.levels || {};
    let level = '热度一般';
    if (score >= (lv.hot ?? 72)) level = '最热';
    else if (score >= (lv.warm ?? 60)) level = '有点挤';

    // 情绪标签（优先级自上而下；只展示，不改分）
    const st = cfg.sentimentTags || {};
    let tag = null;
    if (m.pct5d != null && score >= (st.runAway?.scoreMin ?? 70) && m.pct5d <= (st.runAway?.pctMax ?? -3)) tag = '比谁跑得快';
    else if (EVal != null && EVal <= (st.panic?.eMax ?? 25) && score >= (st.panic?.scoreMin ?? 50)) tag = '极度恐慌';
    else if (m.netPct5d != null && m.netPct5d >= (st.crowded?.netPctMin ?? 3) && score >= (st.crowded?.scoreMin ?? 70)) tag = '资金拥挤';
    else if (DVal != null && EVal != null && DVal >= (st.kolSwarm?.dMin ?? 85) && EVal >= (st.kolSwarm?.eMin ?? 75) && score >= (st.kolSwarm?.scoreMin ?? 60)) tag = 'KOL蜂拥';
    else if (DVal != null && EVal != null && Math.abs(DVal - EVal) >= (st.divergence?.dEGapMin ?? 35) && score >= (st.divergence?.scoreMin ?? 40)) tag = '分化磨盘';
    else if (score >= (st.numb?.scoreMin ?? 40) && score < (st.numb?.scoreMax ?? 60) && Math.abs(m.netPct5d || 0) < (st.numb?.netPctAbs ?? 1) && Math.abs(m.pct5d || 0) < (st.numb?.pctAbs ?? 2)) tag = '筹码钝化';

    // 告警
    const al = cfg.alarm || {};
    const alarm = !!(Cn != null && Cn >= (al.cNorm ?? 90) && score >= (al.score ?? 70));

    scoreBasisCounts[scored.basis] = (scoreBasisCounts[scored.basis] || 0) + 1;
    const roundedScore = Math.round(score * 10) / 10;
    const roundedRaw = Math.round(rawScore * 10) / 10;
    // #036：话题维度从本周已聚合的社区帖子本地确定性提炼，只标注不进 A/B/D/E、不改排序。
    // a.posts 是 Map<postId, post>，跨日/跨源已去重；无社区样本时 extractTopics 返回 null。
    const topicInfo = extractTopics([...a.posts.values()]);
    rows.push({
      code, name: a.name,
      score: roundedScore,
      combinedScore: roundedScore,
      rawScore: roundedRaw,             // 原综合分，审计用，不参与排序
      scoreBasis: scored.basis,
      scoreBasisLabel: scored.basisLabel,
      weightsUsed: scored.weightsUsed,  // 本板块实际使用的归一化权重
      inputs: { A: avail.A, B: avail.B, D: avail.D, E: avail.E },
      level, tag, alarm,
      A: { raw: a.A_raw, n: An == null || !avail.A ? null : Math.round(An) },
      B: { raw: a.B_raw, n: Bn == null || !avail.B ? null : Math.round(Bn) },
      C: { raw: a.C_raw, n: Cn == null ? null : Math.round(Cn) },
      D: DVal == null ? null : Math.round(DVal),
      E: EVal == null ? null : Math.round(EVal),
      pct5d: m.pct5d != null ? m.pct5d : null,
      netPct5d: m.netPct5d != null ? m.netPct5d : null,
      maxStock: m.maxStock || '',
      // 20261114c 雪球热度（无该板块数据时为 null，前端不展示）
      xq: xq ? {
        score: Math.round(Number(xq.score || 0) * 10) / 10,
        topStock: xq.topStock || '',
        topRank: xq.topRank == null ? null : xq.topRank,
        hits: Number(xq.hits || 0),
        soloHot: xqSoloHot,
      } : null,
      // #036 独立话题标注（只展示，不参与排序/计分）
      topics: topicInfo ? {
        list: topicInfo.topics,
        distinct: topicInfo.distinct,
        samples: topicInfo.samples,
        authors: topicInfo.authors,
      } : null,
    });
  }
  rows.sort((x, y) => y.score - x.score);

  return {
    ok: rows.length > 0,
    rows,
    meta: {
      boardsTotal: boards.length,
      rankedCount: rows.length,
      newsItemsTotal,
      newsBySource,                  // #044：各快讯源去重后实际计入 A 的条数
      newsAvailable,
      gubaAvailable,                 // 兼容旧字段：任一社区源有数据即 true
      communityAvailable,
      thsAvailable,
      emAvailable,
      communitySrcOkDays: srcOkDays, // { em, ths } 各源提供数据的天数（含 challenge 部分成功）
      gubaOkDays,                    // 至少一个社区源提供数据的天数
      marketRows: marketRows.length,
      marketAvailable,
      xqAvailable,                    // 20261114c：雪球热度通道本周是否有数据
      xqBoards: Object.keys(xqBoards).length,
      xqRows,
      platformCoverage,              // #033/#044：11 个来源（3 社区 + 4 快讯 + 1 信号 + 3 待授权）覆盖
      scoreModel: 'available-data-v1',
      scoreDegraded: !!platformCoverage.degraded || !communityAvailable || !newsAvailable,
      scoreBasisCounts,
      weightsUsed: cfg.weights,      // 全指标权重（兼容旧字段）
      degradeWeightsUsed: cfg.degradeWeights,
      topicOnlyWeightsUsed: cfg.topicOnlyWeights || { B: 0.8, E: 0.2 },
      sourceAvailability: { news: newsAvailable, ths: thsAvailable, em: emAvailable, xq: xqAvailable, market: marketAvailable },
      degradeMode: !communityAvailable,
      generatedAt: new Date().toISOString(),
    },
  };
}

module.exports = { computeWeekly, isoWeekKey, weekDatesUntilToday, fmtDate };
