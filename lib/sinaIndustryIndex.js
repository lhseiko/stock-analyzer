/**
 * [第31条 S5-a] 新浪行业节点索引（证监会行业口径自动兜底）
 * ==================================================================
 * 背景（04-汇总 v2 §10.2 实测，tmp/r31-sina-node-probe.out.txt）：
 *   - 东财 push2 族 clist 路径本机被掐 → 主源恒 null；人工精选映射只覆盖 12 个行业关键词（8.6%）。
 *   - 新浪 Market_Center.getHQNodes 返回 109 个 hangye_* 证监会行业节点；getHQNodeData 逐节点返回
 *     全部 A 股成分（code/name/changepercent/mktcap/turnoverratio），实测可用（300760/688289 → hangye_ZC27）。
 * 设计（三级链路的二级，不得顶掉一级人工精选）：
 *   索引构建（每天一次，挂在 server.js 每日复盘调度槽位，不进单卡同步链）：
 *     getHQNodes → 逐节点 getHQNodeData 翻页（num=100，串行 120ms）→ 落
 *     data/sector_members/index-{date}.json + index-latest.json（{symbol: node} + 节点成员表）。
 *   单卡侧只读 index-latest.json（零网络）：comparePeers 一级人工精选未命中 → 按本股 symbol 查节点 →
 *     取节点成员按当日涨幅排序取中间可比样本（去本股/ST）→ 涨幅展示值仍走腾讯行情（口径统一）。
 * 编码（10.2 硬约束）：getHQNodeData 是 UTF-8；getHQNodes 兼容探测（UTF-8 优先，出现 U+FFFD 再 GBK 解码）。
 * 取舍（10.2 必须接受）：新浪行业是证监会大类（如医疗器械/制药/生物制品同属「医药制造业」），
 *   二级兜底的名次是跟大类比——正文必须标注「证监会行业口径」，细分靠一级人工精选。
 */
const fs = require('fs');
const path = require('path');

const SECTOR_MEMBERS_DIR = path.join(__dirname, '..', 'data', 'sector_members');
const NODES_URL = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodes';
const NODE_DATA_URL = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const PAGE_SIZE = 100;
const PAGE_GAP_MS = 120;      // 逐节点翻页串行间隔（10.2 翻页参数）
const NODE_GAP_MS = 80;       // 逐节点间隔
const _cache = { ts: 0, index: null };   // 单卡侧 60s 读缓存
const CACHE_TTL = 60 * 1000;

function _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/** 按端点分别解码：UTF-8 优先，出现替换符再 GBK（10.2：不许一把梭）。 */
function _decode(buf, preferGbk) {
  let s = buf.toString('utf8');
  if (preferGbk || /\uFFFD/.test(s)) {
    try {
      const iconv = require('iconv-lite');
      if (iconv) { const g = iconv.decode(buf, 'gbk'); if (!/\uFFFD/.test(g)) s = g; }
    } catch (e) { console.warn('[SinaIndustryIndex] iconv 解码失败，保持 utf8 原样:', String((e && e.message) || e).slice(0, 60)); }
  }
  return s;
}

async function _get(url, preferGbk) {
  const axios = require('axios');
  const r = await axios.get(url, {
    timeout: 12000,
    responseType: 'arraybuffer',
    headers: { 'User-Agent': UA, 'Referer': 'https://finance.sina.com.cn/' },
  });
  return _decode(Buffer.from(r.data), preferGbk);
}

/**
 * 解析节点树：优先 JSON.parse（树形 [name, node, children][]），失败退回正则配对（名称, hangye_*）。
 * 返回 [{ node, name }]；解析不出名称时 name 为 ''（索引仍可用，仅日志可读性下降）。
 */
function parseNodeTree(raw) {
  const out = [];
  const seen = new Set();
  const push = (node, name) => {
    if (!node || !/^hangye_[A-Za-z0-9]+$/.test(node) || seen.has(node)) return;
    seen.add(node);
    out.push({ node, name: String(name || '').trim() });
  };
  try {
    const tree = JSON.parse(raw);
    (function walk(arr) {
      if (!Array.isArray(arr)) return;
      // 实测树形两种形态并存（2026-12-08 getHQNodes）：
      //   记录 ["农业","","hangye_ZA01"] —— 名称在 arr[0]，节点 ID 是本层任意字符串槽（无 children）
      //   容器 ["证监会行业",[...children]] —— 纯分组，字符串槽不命中节点正则，仅下钻 children
      if (typeof arr[0] === 'string') {
        for (let i = 1; i < arr.length; i++) {
          if (typeof arr[i] === 'string') push(arr[i], arr[0]);
        }
      }
      for (const item of arr) if (Array.isArray(item)) walk(item);
    })(tree);
  } catch (e) {
    // 正则配对兜底："名称","hangye_XX" → 再扫一遍裸节点 ID（无名称也可入索引，仅日志可读性下降）
    const re = /"([^"]{1,24})"\s*,\s*"(hangye_[A-Za-z0-9]+)"/g;
    let m;
    while ((m = re.exec(raw)) !== null) push(m[2], m[1]);
    const re2 = /(hangye_[A-Za-z0-9]+)/g;
    while ((m = re2.exec(raw)) !== null) push(m[1], '');
  }
  return out;
}

// ---------- 第 85 条：节点级可观测 + 单页重试（S1/S3）----------
// 口径来源：dialogue/85-行业索引重建链/07-最终方案.md v1.1 §四 S1/S3（会签三签齐）+ 11-拍板三项全 A。
// 立案根因是「失败静默」：原 :101 一抛错就 warn+break，半截成员照样计入且无人知道。
// 三条硬边界（评审已证）：①空节点是常态（109 节点 vs 85 个有成员，24 个合法空）→ 空节点必须 ok:true；
// ②失败一律**整节点丢弃**（pickNodePeers 直接拿 members 排序取中位，半截=错误样本）；
// ③重试只救翻页抖动，救不回来就要在 nodeFailures 里带 caught（已抓数）留痕。
const PAGE_RETRY_DELAYS = [300, 900];   // 单页失败重试 2 次（300ms/900ms 退避）

/**
 * 拉单节点全部分页成分，返回**明细**（供 buildIndex 记账；对外仍由 fetchNodeMembers 返回数组）。
 * @returns {{ok:boolean, members:Array, reason:string, caught:number, pages:number}}
 */
async function _fetchNode(node, opts) {
  const o = opts || {};
  const G = o.get || _get;
  const pageGap = o.pageGapMs == null ? PAGE_GAP_MS : o.pageGapMs;
  const delays = o.retryDelays || PAGE_RETRY_DELAYS;
  const members = [];
  let pages = 0;
  for (let page = 1; page <= 60; page++) {
    const url = NODE_DATA_URL + '?page=' + page + '&num=' + PAGE_SIZE + '&sort=symbol&asc=1&node=' + encodeURIComponent(node);
    let arr = null;
    let err = null;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        const s = await G(url, false); // getHQNodeData 是 UTF-8（10.2 实测）
        arr = JSON.parse(s);
        err = null;
        break;
      } catch (e) {
        err = e;
        if (attempt < delays.length) await _sleep(delays[attempt]);
      }
    }
    if (err) {
      // 重试仍失败 → 该节点作废（整节点丢弃），caught 记已抓数
      console.warn('[SinaIndustryIndex] ' + node + ' page' + page + ' 重试后仍失败，该节点本次丢弃（已抓 '
        + members.length + ' 条）:', String((err && err.message) || err).slice(0, 60));
      return { ok: false, members, reason: 'page' + page + ' 取数失败：' + String((err && err.message) || err).slice(0, 60), caught: members.length, pages: pages };
    }
    if (!Array.isArray(arr) || !arr.length) break;   // 空节点/翻到末页：合法结束，不是失败
    pages += 1;
    for (const it of arr) {
      if (it && it.code) members.push({
        symbol: String(it.code),
        name: String(it.name || ''),
        changePct: (it.changepercent != null && isFinite(Number(it.changepercent))) ? Number(it.changepercent) : null,
      });
    }
    if (arr.length < PAGE_SIZE) break;
    if (pageGap) await _sleep(pageGap);
  }
  return { ok: true, members, reason: '', caught: members.length, pages };
}

/** 拉单节点全部分页成分。返回 [{symbol,name,changePct}]；节点不存在/空返回 []，失败也返回已抓部分（老契约）。 */
async function fetchNodeMembers(node, opts) {
  const r = await _fetchNode(node, opts);
  return r.members;
}

/** 读上一版 index-latest.json 的摘要（1% 闸基准）；缺失/损坏 → null。 */
function _readPrevLatest(dir) {
  const f = path.join(dir || SECTOR_MEMBERS_DIR, 'index-latest.json');
  try {
    const idx = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!idx || !Number.isFinite(Number(idx.stockCount))) return null;
    return { stockCount: Number(idx.stockCount), partial: idx.partial === true, date: idx.date || '' };
  } catch (e) { return null; }
}

/** 拒落盘留痕（S6）：原子写 last-failure.json，reason+上版数+本次数+失败节点数。 */
function _writeFailure(dir, payload) {
  const d = dir || SECTOR_MEMBERS_DIR;
  try {
    fs.mkdirSync(d, { recursive: true });
    const f = path.join(d, 'last-failure.json');
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
    fs.renameSync(tmp, f);
  } catch (e) { console.warn('[SinaIndustryIndex] last-failure.json 写入失败:', String((e && e.message) || e).slice(0, 60)); }
}

/**
 * 构建当日索引（40–60 秒量级，只允许在采集槽位/手动触发，禁止进单卡同步链）。
 * 产出：data/sector_members/index-{date}.json + index-latest.json（原子写）。
 * 第 85 条新增：nodeStats / nodeFailures / partial；1% 相对闸（无上一版→跳闸；上版 partial→4000 硬闸）；
 * 拒落盘写 last-failure.json。
 * @param {string} dateStr 交易日 'YYYY-MM-DD'
 * @param {{get?:Function, dir?:string, force?:boolean, pageGapMs?:number, nodeGapMs?:number, retryDelays?:number[]}} [opts]
 *        注入口仅供守卫（假 _get / 临时目录），生产调用方不传。
 * @returns {ok, date, nodeCount, stockCount, partial, nodeFailures, durationMs, gate} 或 {ok:false, reason, nodeFailures, partial}
 */
async function buildIndex(dateStr, opts) {
  const t0 = Date.now();
  const o = opts || {};
  const G = o.get || _get;
  const dir = o.dir || SECTOR_MEMBERS_DIR;
  const nodeGap = o.nodeGapMs == null ? NODE_GAP_MS : o.nodeGapMs;
  const force = !!o.force;

  let raw;
  try { raw = await G(NODES_URL, true); } catch (e) { return { ok: false, reason: '节点树取数失败：' + String((e && e.message) || e).slice(0, 80), nodeFailures: [], partial: false }; }
  const nodes = parseNodeTree(raw);
  if (!nodes.length) return { ok: false, reason: '节点树解析失败：0 个 hangye_* 节点', nodeFailures: [], partial: false };

  const symbolToNode = {};
  const nodeMembers = {};
  const nodeStats = [];
  const nodeFailures = [];
  for (const { node, name } of nodes) {
    const r = await _fetchNode(node, Object.assign({}, o, { get: G }));
    const stat = { node, name, pages: r.pages, members: r.members.length, ok: r.ok, reason: r.reason };
    nodeStats.push(stat);
    if (!r.ok) {
      // S3：失败整节点不入库，只留痕（caught=已抓数），避免半截成员当完整样本排序
      nodeFailures.push({ node, name, reason: r.reason, caught: r.caught });
      continue;
    }
    if (!r.members.length) continue;   // S1：空节点合法（24/109 常态），ok:true 已记，不进 nodeMembers
    nodeMembers[node] = { name, count: r.members.length, members: r.members };
    for (const m of r.members) {
      // 同一股票出现在多节点时保留首个（证监会行业唯一为主，重复极少；不覆盖先前命中，保证幂等）
      if (!symbolToNode[m.symbol]) symbolToNode[m.symbol] = node;
    }
    if (nodeGap) await _sleep(nodeGap);
  }
  const stockCount = Object.keys(symbolToNode).length;
  const partial = nodeFailures.length > 0;
  if (partial) console.warn('[SinaIndustryIndex] 本次不完整：failed=' + nodeFailures.length + ' nodes');

  // ---- S2 两道闸：1% 相对闸（有健康上一版时）+ 4000 硬闸（任何时候都在）----
  const prev = _readPrevLatest(dir);
  let gate = '';
  const reject = (reason) => {
    console.warn('[SinaIndustryIndex] 拒绝落盘：' + reason + '；上版=' + (prev ? prev.stockCount : '无') + ' 本次=' + stockCount + ' 失败节点=' + nodeFailures.length);
    _writeFailure(dir, {
      date: dateStr,
      at: new Date().toISOString(),
      reason,
      prevStockCount: prev ? prev.stockCount : null,
      prevDate: prev ? prev.date : null,
      prevPartial: prev ? prev.partial : null,
      stockCount,
      failedNodes: nodeFailures.length,
      nodeFailures,
      gate,
      note: '次日 15:25 槽会自动重试（幂等按日期）；如需强写用 --force',
    });
    return { ok: false, reason, date: dateStr, stockCount, nodeCount: nodes.length, nodeFailures, partial, gate, durationMs: Date.now() - t0 };
  };
  if (prev && prev.stockCount > 0 && prev.partial === true) {
    // 方案 A（会签裁）：上版 partial 是残版，基准污染 → 不拿它比，退回 4000 硬闸并标注
    gate = 'hard-4000（上版 partial=true，基准不完整）';
    console.warn('[SinaIndustryIndex] 上一版索引 partial=true（残版），1% 相对闸跳过，改用 4000 硬闸');
  } else if (prev && prev.stockCount > 0) {
    const dropPct = (prev.stockCount - stockCount) / prev.stockCount * 100;
    gate = 'relative-1%';
    if (dropPct > 1 && !force) {
      return reject('索引条数较上版下跌 ' + dropPct.toFixed(2) + '%（' + prev.stockCount + '→' + stockCount + '），超过 1% 闸');
    }
  } else {
    gate = 'hard-4000（无上一版，相对闸跳过）';
  }
  if (stockCount < 4000) {
    gate = gate + '+4000硬闸';
    if (!force) return reject('索引条数 ' + stockCount + ' < 4000（疑似解析异常，拒绝落盘）');
  }

  const payload = {
    date: dateStr,
    fetchedAt: new Date().toISOString(),
    source: '新浪行业节点 Market_Center.getHQNodes/getHQNodeData（证监会行业口径）',
    nodeCount: nodes.length,
    stockCount,
    partial,
    nodeStats,
    nodeFailures,
    symbolToNode,
    nodeMembers,
  };
  fs.mkdirSync(dir, { recursive: true });
  const fDate = path.join(dir, 'index-' + dateStr + '.json');
  const fLatest = path.join(dir, 'index-latest.json');
  for (const f of [fDate, fLatest]) {
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload));
    fs.renameSync(tmp, f); // 原子替换
  }
  _cache.ts = 0; _cache.index = null; _cache.warnedTs = 0; // 失效读缓存
  return { ok: true, date: dateStr, nodeCount: nodes.length, stockCount, partial, nodeFailures, gate, durationMs: Date.now() - t0 };
}

function _loadLatest(opts) {
  const o = opts || {};
  const dir = o.dir || SECTOR_MEMBERS_DIR;
  const useCache = dir === SECTOR_MEMBERS_DIR;
  if (useCache && _cache.index && Date.now() - _cache.ts < CACHE_TTL) return _cache.index;
  const f = path.join(dir, 'index-latest.json');
  try {
    const idx = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!idx || !idx.symbolToNode || !idx.nodeMembers) return null;
    if (useCache) { _cache.index = idx; _cache.ts = Date.now(); }
    // S5：索引不完整时打一行（每次加载只打一次，不刷屏）
    const failed = Array.isArray(idx.nodeFailures) ? idx.nodeFailures.length : 0;
    if (idx.partial === true && !_cache.warnedTs) {
      _cache.warnedTs = Date.now();
      console.warn('[SinaIndustryIndex] 索引不完整：failed=' + failed + ' nodes（' + (idx.date || '?') + '）');
    }
    if (idx.partial !== true) _cache.warnedTs = 0;
    return idx;
  } catch (e) { return null; } // 文件不存在/损坏 → null（三级降级，不崩）
}

/**
 * 查本股归属节点。返回 {node, nodeName, indexDate, partial, failedNodes} | null（索引缺失/未命中 → null）。
 * [第85条 S5] 只增 partial / failedNodes 两字段，nodeName / indexDate 语义原样；老索引（无 partial 键）读 partial===false 不抛错。
 */
function getIndex(symbol, opts) {
  const idx = _loadLatest(opts);
  if (!idx) return null;
  const code = String(symbol || '').replace(/^(SH|SZ|BJ|sh|sz|bj)/, '').trim();
  const node = idx.symbolToNode[code];
  if (!node) return null;
  const meta = idx.nodeMembers[node] || {};
  return {
    node,
    nodeName: meta.name || '',
    indexDate: idx.date || '',
    partial: idx.partial === true,
    failedNodes: Array.isArray(idx.nodeFailures) ? idx.nodeFailures.length : 0,
  };
}

/** [第31条 S5-d] 读 index-latest.json 的归属日期（幂等判断用；无索引返回 ''）。 */
function latestIndexDate() {
  const idx = _loadLatest();
  return idx ? (idx.date || '') : '';
}

/** 取节点成员（含 name/changePct）。索引缺失/节点不存在 → []。 */
function getNodeMembers(node) {
  const idx = _loadLatest();
  if (!idx || !node) return [];
  const meta = idx.nodeMembers[node];
  return (meta && Array.isArray(meta.members)) ? meta.members : [];
}

/** 腾讯代码前缀：6→sh，0/3→sz，4/8/9（北交所 920xxx 等）→bj。 */
function tencentPrefix(symbol) {
  const s = String(symbol || '');
  if (/^6/.test(s)) return 'sh';
  if (/^[03]/.test(s)) return 'sz';
  return 'bj';
}

/**
 * [第31条 S5-b] 二级兜底候选选取（纯函数，零网络，导出供单测）：
 * 过滤本股/ST → 按当日涨幅降序 → 取中位附近的中间可比样本（不吃头部尾部极值）。
 * 展示涨幅仍由腾讯行情统一提供（口径统一，10.2「两个涨幅口径不打架」）。
 */
function pickNodePeers(members, symbol, max) {
  const self = String(symbol || '').replace(/^(SH|SZ|BJ|sh|sz|bj)/, '');
  const valid = (members || [])
    .filter(m => m && m.symbol && String(m.symbol) !== self)
    .filter(m => !/ST/i.test(String(m.name || '')))
    .slice();
  if (!valid.length) return [];
  valid.sort((a, b) => (b.changePct == null ? -Infinity : b.changePct) - (a.changePct == null ? -Infinity : a.changePct));
  const start = Math.max(0, Math.floor((valid.length - max) / 2));
  return valid.slice(start, start + max).map(m => ({
    symbol: m.symbol,
    name: m.name,
    tencentCode: tencentPrefix(m.symbol) + m.symbol,
  }));
}

module.exports = {
  buildIndex, parseNodeTree, fetchNodeMembers, getIndex, getNodeMembers,
  pickNodePeers, tencentPrefix, latestIndexDate, SECTOR_MEMBERS_DIR,
  // [第85条] 仅供守卫读上一版摘要 / 验留痕
  _readPrevLatest, _writeFailure,
};
