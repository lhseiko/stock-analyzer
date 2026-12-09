/**
 * [第29条 S2-a] 大盘共识层（个股复盘的 marketContext 唯一出口）
 * ==================================================================
 * 目标：第二问「为什么」用系统已有数据作答——板块资金走结构化模块（sectorFundFlowEmDc.getSectorFlowByDate，
 *       全量序列含排名，禁复用 Top5 出口）；全市场宽度与主力净额只抽 data/reviews 两类固定句式；
 *       指数点位读 data/market-tech baseClose。
 * 降级铁律（外审 M5）：板块资金失败 / reviews 解析失败 / 非交易日 / 空结果 —— 一律由调用方登记 dataGaps，
 *       本模块返回 { ok:false, reason }，禁止静默 null。
 * 句式抽取边界：仅抽两类（涨跌家数、全市场主力净额），不解析板块资金自然语言段（结构化数据走模块出口）。
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const REVIEWS_DIR = path.join(DATA_DIR, 'reviews');
const MARKET_TECH_DIR = path.join(DATA_DIR, 'market-tech');

/** 从大盘复盘 markdown 抽「上涨 X 家、下跌 Y 家、平盘 Z 家」——实测句式含语序变体（G0-③），正则容忍两组顺序。 */
function extractBreadth(markdown) {
  const md = String(markdown || '');
  // 变体1：上涨…家、下跌…家、平盘…家（含「仅」修饰）；变体2：下跌…家、上涨…家
  const m1 = md.match(/上涨(?:仅)?\s*([\d.]+)\s*家[\s\S]{0,40}?下跌(?:仅)?\s*([\d.]+)\s*家[\s\S]{0,40}?平盘(?:仅)?\s*([\d.]+)\s*家/);
  const m2 = md.match(/下跌(?:仅)?\s*([\d.]+)\s*家[\s\S]{0,40}?上涨(?:仅)?\s*([\d.]+)\s*家[\s\S]{0,40}?平盘(?:仅)?\s*([\d.]+)\s*家/);
  if (m1) return { up: Number(m1[1]), down: Number(m1[2]), flat: Number(m1[3]) };
  if (m2) return { up: Number(m2[1]), down: Number(m2[2]), flat: Number(m2[3]) };
  return null;
}

/** 从大盘复盘 markdown 抽「全市场主力净额/净流出/净流入 X 亿」（带符号）。 */
function extractMainNetYi(markdown) {
  const md = String(markdown || '');
  // 「全市场主力净额 -384.23 亿」/「主力资金全天净流出 384.23 亿」/「全市场主力净流出 384.23 亿」
  const m1 = md.match(/全市场主力净额\s*(-?[\d.]+)\s*亿/);
  if (m1) return Number(m1[1]);
  const m2 = md.match(/(?:全市场|主力资金)[^\n]{0,12}主力净流出\s*([\d.]+)\s*亿/);
  if (m2) return -Number(m2[1]);
  const m3 = md.match(/(?:全市场|主力资金)[^\n]{0,12}主力净流入\s*([\d.]+)\s*亿/);
  if (m3) return Number(m3[1]);
  return null;
}

/**
 * [第29条 返工 S8] 等价 readMarketSnapshot：读 versions[].snapshot（currentVersion 优先，最后版本兜底）。
 * 结构化快照恒在（16-返工 §9.2：两版都有 breadth/marketSnapshot），正文句式会漂移——新版已不含「平盘」。
 * 独立实现而非 require stockReview.readMarketSnapshot：避免 reviewService→stockReview→marketContext 循环依赖。
 */
function readReviewSnapshot(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return null;
  try {
    const rp = path.join(REVIEWS_DIR, date + '.json');
    if (!fs.existsSync(rp)) return null;
    const doc = JSON.parse(fs.readFileSync(rp, 'utf8'));
    const vs = Array.isArray(doc.versions) ? doc.versions : [];
    const v = vs.find(x => x && x.version === doc.currentVersion) || vs.slice(-1)[0] || null;
    return (v && v.snapshot && typeof v.snapshot === 'object') ? v.snapshot : null;
  } catch (e) { return null; }
}

/**
 * [第29条 返工 S8] 结构化宽度抽取（纯函数，导出供单测）：
 * snapshot.breadth 优先（{up,down,flat,limitUp,limitDown}），marketSnapshot.breadthUp/Down 等价备用；flat 允许缺省。
 * 两版 12-07 实测均取到 1534/3555——正文「平盘」字样漂移不再影响宽度可得性。
 */
function breadthFromSnapshot(snap) {
  const s = snap || null;
  if (!s || typeof s !== 'object') return null;
  const b = (s.breadth && typeof s.breadth === 'object') ? s.breadth : null;
  if (b && isFinite(Number(b.up)) && isFinite(Number(b.down))) {
    return { up: Number(b.up), down: Number(b.down), flat: (b.flat != null && isFinite(Number(b.flat))) ? Number(b.flat) : null };
  }
  const ms = (s.marketSnapshot && typeof s.marketSnapshot === 'object') ? s.marketSnapshot : null;
  if (ms && isFinite(Number(ms.breadthUp)) && isFinite(Number(ms.breadthDown))) {
    return { up: Number(ms.breadthUp), down: Number(ms.breadthDown), flat: (ms.breadthFlat != null && isFinite(Number(ms.breadthFlat))) ? Number(ms.breadthFlat) : null };
  }
  return null;
}

/** [第29条 返工 S8] 结构化主力净额抽取（纯函数）：先查 snapshot 结构化字段（现无则 null），由调用方回退正文正则。 */
function mainNetYiFromSnapshot(snap) {
  const s = snap || null;
  if (!s || typeof s !== 'object') return null;
  const ms = (s.marketSnapshot && typeof s.marketSnapshot === 'object') ? s.marketSnapshot : {};
  for (const v of [ms.mainNetYi, s.mainNetYi, ms.mainNet]) {
    if (v != null && isFinite(Number(v))) return Number(v);
  }
  return null;
}

/**
 * @param {string} date YYYY-MM-DD
 * @returns {Promise<{ok:boolean, date:string, index:{baseClose,changePct,source}|null, breadth:{up,down,flat}|null,
 *                     breadthSource:string|null, mainNetYi:number|null, mainNetYiSource:string|null,
 *                     sectorFlows:Array<{name,netYi,rank,changePct,boardCode}>, reason?:string, internalNote?:string}>}
 */
async function getMarketContext(date) {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
    return { ok: false, date: date || null, index: null, breadth: null, mainNetYi: null, sectorFlows: [], reason: '日期参数非法（需 YYYY-MM-DD）' };
  }
  const out = { ok: true, date, index: null, breadth: null, breadthSource: null, mainNetYi: null, mainNetYiSource: null, sectorFlows: [], reason: null, internalNote: null };

  // ① 板块资金：结构化模块唯一出口（全量 + 排名）
  const { getSectorFlowByDate } = require('./sectorFundFlowEmDc');
  const sf = await getSectorFlowByDate(date);
  if (sf.ok) {
    out.sectorFlows = sf.rows.map(r => ({ name: r.name, netYi: r.mainNetYi, rank: r.rank, changePct: r.changePct, boardCode: r.boardCode }));
  } else {
    out.ok = false;
    out.reason = '板块资金取数失败：' + (sf.reason || '未知');
  }

  // ② 大盘宽度 / 指数涨跌幅 / 全市场主力净额（[第29条 返工 S8] 主读 versions[].snapshot 结构化快照；
  //    正文句式只作旧记录兜底——新版正文已不含「平盘」，正则整体失配即废，16-返工 §9.2）。
  //    句式/快照失配属内部提示走 internalNote，不得进 reason → 用户可见横幅（S8 明文）。
  const internalNotes = [];
  try {
    const snap = readReviewSnapshot(date);
    if (snap) {
      out.breadth = breadthFromSnapshot(snap);
      if (out.breadth) out.breadthSource = 'reviews.snapshot 结构化';
      // index.changePct 增补结构化值（不再只有 baseClose；market-tech 未落盘时也能给出涨跌幅）
      const ms = (snap.marketSnapshot && typeof snap.marketSnapshot === 'object') ? snap.marketSnapshot : {};
      const snapPct = (ms.indexChangePct != null && isFinite(Number(ms.indexChangePct))) ? Number(ms.indexChangePct) : null;
      if (snapPct != null) {
        if (out.index) {
          out.index.changePct = snapPct;
          out.index.changePctSource = 'reviews.snapshot.marketSnapshot';
        } else {
          out.index = { baseClose: null, changePct: snapPct, name: ms.name || null, code: null, source: 'data/reviews snapshot' };
        }
      }
      // mainNetYi：结构化优先，找不到才正文正则兜底（S8 明文）
      const structured = mainNetYiFromSnapshot(snap);
      if (structured != null) {
        out.mainNetYi = structured;
        out.mainNetYiSource = 'reviews.snapshot 结构化';
      }
    }
    if (!out.breadth || out.mainNetYi == null) {
      const rp = path.join(REVIEWS_DIR, date + '.json');
      if (fs.existsSync(rp)) {
        const j = JSON.parse(fs.readFileSync(rp, 'utf8'));
        if (!out.breadth) {
          out.breadth = extractBreadth(j.markdown); // 旧记录无结构化快照 → 正文正则兜底
          if (out.breadth) out.breadthSource = 'reviews.markdown 正则兜底';
          else internalNotes.push('宽度结构化快照与正文句式均未匹配');
        }
        if (out.mainNetYi == null) {
          out.mainNetYi = extractMainNetYi(j.markdown);
          if (out.mainNetYi != null) out.mainNetYiSource = 'reviews.markdown 正则兜底';
          else internalNotes.push('全市场主力净额结构化字段与正文句式均未匹配');
        }
      } else {
        internalNotes.push('大盘复盘 data/reviews/' + date + '.json 未落盘');
      }
    }
  } catch (e) {
    internalNotes.push('reviews 解析失败：' + String((e && e.message) || e).slice(0, 100));
  }
  out.internalNote = internalNotes.length ? internalNotes.join('；') : null;

  // ③ 指数点位（market-tech baseClose）
  try {
    const mp = path.join(MARKET_TECH_DIR, date + '.json');
    if (fs.existsSync(mp)) {
      const j = JSON.parse(fs.readFileSync(mp, 'utf8'));
      if (j && isFinite(Number(j.baseClose))) {
        // [第29条 返工 S8] market-tech 读数与 reviews 快照 changePct 合并：② 段（reviews 快照）先设的
        // changePct 不得被本段整对象赋值覆盖——点位（market-tech）与涨跌幅（结构化快照）双源合并
        const prevPct = (out.index && out.index.changePct != null) ? out.index.changePct : null;
        const prevPctSrc = (out.index && out.index.changePctSource) || null;
        out.index = { baseClose: Number(j.baseClose), name: j.benchName || null, code: j.benchCode || null, source: 'data/market-tech' };
        if (prevPct != null) { out.index.changePct = prevPct; out.index.changePctSource = prevPctSrc || 'reviews.snapshot.marketSnapshot'; }
      }
    } // 未落盘不置 reason（点位为可选增强，宽度与板块资金才是判定主干）
  } catch (e) {
    // [R17 anti-swallow] 点位读取失败留痕不阻断（可选增强；第29条 swallow_catch_guard 守卫）
    console.warn('[MarketContext] 指数点位读取失败（不阻断）:', e && e.message);
  }

  return out;
}

/** 本股所属板块在 sectorFlows 中的命中（含净额与排名）；查不到返回 null（调用方如实降级，禁止臆判）。 */
function findSectorFlow(marketContext, industryName) {
  if (!marketContext || !Array.isArray(marketContext.sectorFlows) || !industryName) return null;
  const key = String(industryName).trim();
  return marketContext.sectorFlows.find(f => f.name === key)
    || marketContext.sectorFlows.find(f => f.name.indexOf(key) !== -1 || key.indexOf(f.name) !== -1)
    || null;
}

module.exports = { getMarketContext, extractBreadth, extractMainNetYi, findSectorFlow, readReviewSnapshot, breadthFromSnapshot, mainNetYiFromSnapshot };
