/**
 * etfFlow.js — 宽基 ETF 申购赎回跟踪（20261022h 新建；20261026a：shareDate 改按采集日推 + 披露未跨日守卫，修跨日补采假 Δ=0）
 * =========================================================
 * 目的：把「宽基 ETF 的申购/赎回」变成可进情绪模型的资金流信号 —— 宽基 ETF 被净申购
 * = 增量资金通过一篮子股票入市（成分股被"买"）；被净赎回 = 一篮子股票被卖回市场。
 *
 * 【口径必须说清，否则会骗人】
 *   1. 交易所 PCF（申购赎回清单）只是「申赎一篮子要交什么」的**模板**，本身不含当日实际申赎量。
 *   2. 真正反映申赎的是**基金总份额的变化**（东财 f84，单位：份）。
 *      份额是"净"概念：Δ份额 = 当日申购 − 当日赎回。所以**分不出申购总量与赎回总量两个绝对数**。
 *   3. 本模块的做法：按日归集方向 —— Δ>0 的日计入「净申购」，Δ<0 的日计入「净赎回」，
 *      分别累计。这给出的是「净申购日累计 / 净赎回日累计」，不是「申购总量 / 赎回总量」，
 *      文案一律写明，不允许含糊成"申购了多少"。
 *   4. 逐股股数 = 篮数 × 该股每篮份数，其中 篮数 = Δ份额 ÷ 最小申赎单位。
 *      这是申赎带来的**理论**增减股数（基金实际会因现金替代/取整有偏差）。
 *
 * 【文件结构】
 *   data/etf-flow/<TRADING_DAY>.json   每日快照（份额 + 全篮成分），保留最近 N 天
 *   data/etf-flow/pcf-cache/<date>.json  当日 PCF 缓存（同一交易日重复运行不重复抓）
 *   data/etf-flow/ledger.json          累计台账（净申购/净赎回日累计），幂等：同日只累加一次
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const { localCompact, localDateTime, bjParts } = require('./localDate');
const { previousTradingDay } = require('./cnTradingCalendar');
// 快照日期是紧凑格式 20261023，而 previousTradingDay 只认 2026-10-23 → 统一归一后再回紧凑。
const _prevTd = (compact) => {
  const dashed = /^\d{8}$/.test(String(compact))
    ? `${String(compact).slice(0, 4)}-${String(compact).slice(4, 6)}-${String(compact).slice(6)}`
    : String(compact);
  return previousTradingDay(dashed).replace(/-/g, '');
};
// PCF 缓存键 = 中国自然日（YYYYMMDD）。用 UTC 日期会在早盘前段错位一天，
// 让「今天该抓的清单」被当成「昨天已抓过」而读到空缓存。

// 允许用环境变量覆盖存储目录（离线回归测试用；生产默认 data/etf-flow）
const DIR = process.env.SA_ETF_FLOW_DIR
  ? path.resolve(process.env.SA_ETF_FLOW_DIR)
  : path.join(__dirname, '..', 'data', 'etf-flow');
const PCF_DIR = path.join(DIR, 'pcf-cache');
const LEDGER = path.join(DIR, 'ledger.json');
// [任务卡 #023] 个股流通股缓存（腾讯行情字段72）：fetchStockNames 同批请求顺带缓存，
// 零新增网络请求；computeFromSnapshots 同步读此缓存给 stocks[].floatShares 赋值。
const FLOAT_CACHE = path.join(DIR, 'stock-float-shares.json');
// [20261103g] 最近一次成功因子兜底（用户指令：节假日只读取最后一次更新的数据，避免节假日/假后第一天取数报错）：
// _computeEtfFlow 每次产出有效因子（非 degraded）时落盘；实时取数失败/超时时回读并如实标注兜底日期。
const LAST_FACTOR_FILE = path.join(DIR, 'last-factor.json');
const KEEP_DAYS = 10;            // 快照保留天数（够算"上一交易日"即可）
const MAX_ETF = 40;              // 全量抓取上限，防请求过多（20+4+4+3+3 = 34，留余量）
const SHARE_BASE = 20e8;         // 净申赎额归一基准：20 亿元 ≈ score ±0.76
const FETCH_TIMEOUT = 20000;
const CONCURRENCY = 4;

const SSE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  'Referer': 'https://www.sse.com.cn/disclosure/fund/etflist/',
  'Accept': 'application/json, text/javascript, */*; q=0.01',
};
const EM_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  'Referer': 'https://quote.eastmoney.com/',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
};
// 东财 push2 族镜像：本机 Node 的 TLS 指纹常被对端直接 reset（socket hang up），
// 只靠单主机单通道会全军覆没。策略同 lib/stockData.js：多镜像 × (Node https → 系统 curl)。
const EM_HOSTS = [
  'https://push2.eastmoney.com',
  'https://push2delay.eastmoney.com',
  'https://82.push2.eastmoney.com',
  'https://16.push2.eastmoney.com',
];
const EM_UT = 'fa5fd1943c7b386f172d6893dbfba10b';

// 宽基家族定义：名称关键词 + 期望成分数（成分数用于排除行业/策略/增强衍生品）
const GROUPS = [
  { key: 'csi300',   label: '沪深300',  kw: '沪深300',  comps: 300, cls: ['03'], max: 20 },
  { key: 'sse50',    label: '上证50',   kw: '上证50',   comps: 50,  cls: ['01', '03'], max: 4 },
  { key: 'csi500',   label: '中证500',  kw: '中证500',  comps: 500, cls: ['03'], max: 4 },
  { key: 'csi1000',  label: '中证1000', kw: '中证1000', comps: 1000, cls: ['03'], max: 3 },
  { key: 'star50',   label: '科创50',   kw: '科创板50', comps: 50,  cls: ['09'], max: 3 },   // 上交所全称是「上证科创板50成份」，写「科创50」匹配不到
];
// 名称里出现这些词 = 行业/策略/增强衍生品，不是纯宽基复制
const DERIV = /医药|红利|ESG|增强|价值|成长|低波|质量|动量|等权|非银|银行|消费|科技|信息|军工|有色|能源|地产|国企|央企|龙头|优选|量化|策略|REIT/i;

// ── [20261109a] 名单完整性「绝对基准」 ──
// 事故根因（20261028、20261106 两次）：上交所名单按 03/01/09 三个分类分别查询，任一分类
// 失败被静默吞成空数组 → 名单从 34 缩到 7；旧判据只比「成功 PCF 数 < 当次名单数」，
// 分子分母一起缩水 → partial=false → 残缺快照被标 settled:true，又被跨日重采守卫当成
// 「已定稿完整快照」保护起来，自愈通道被反锁。
// 故完整性必须锚定独立绝对基准：5 个宽基家族全覆盖 + 总数不低于理论上限的 80%。
const UNIVERSE_FULL_SIZE = GROUPS.reduce((s, g) => s + g.max, 0);   // 34
const UNIVERSE_MIN_RATIO = 0.8;
function universeIntegrity(universe) {
  const list = universe || [];
  const families = new Set(list.map(u => u.group));
  const missing = GROUPS.filter(g => !families.has(g.key)).map(g => g.label);
  const minSize = Math.floor(UNIVERSE_FULL_SIZE * UNIVERSE_MIN_RATIO);
  return {
    ok: missing.length === 0 && list.length >= minSize,
    size: list.length,
    minSize,
    families: families.size,
    expectedFamilies: GROUPS.length,
    missing,
  };
}

/**
 * 内部错误台账：所有 try/catch 都把原因记进来（而不是静默吞掉），
 * 由 getEtfFlow 汇总进 gaps 一并披露 —— 采集"部分失败"与"全部失败"必须能区分。
 */
const _errs = [];
function noteErr(where, e) {
  if (_errs.length >= 20) return;
  const msg = `${where}：${e && e.message ? e.message : e}`;
  if (_errs.indexOf(msg) < 0) _errs.push(msg);
}
function drainErrs() { return _errs.splice(0, _errs.length); }

function ensureDir(p) { try { if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true }); } catch (e) { noteErr('创建目录 ' + p, e); } }
function readJson(p, dft) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return dft; } }
function writeJson(p, v) {
  try {
    ensureDir(path.dirname(p));
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(v), 'utf8');
    fs.renameSync(tmp, p);
    return true;
  } catch (e) { return false; }
}
const num = (v) => { const n = Number(String(v == null ? '' : v).replace(/[￥,\s%]/g, '')); return Number.isFinite(n) ? n : null; };
const round = (x, n = 2) => { const p = Math.pow(10, n); return Math.round(x * p) / p; };

/**
 * 该交易日的份额变动是否已「定稿」。
 * 份额（f84）是盘中实时更新的，盘中读到的 Δ份额 只是半天进度。
 * 累计台账必须只吃定稿值，否则 10:00 那次采样的半天增量会被永久写进台账
 * （幂等闸门 lastDate===date 会把收盘后的真实值挡在外面）。
 * 定稿判据与 zoneValidity.finalizedBars 同口径：交易日 15:05 后；历史日期天然定稿。
 */
function sessionSettled(tradeDate) {
  if (!tradeDate) return false;
  const now = localDateTime();                 // 'YYYY-MM-DD HH:mm'
  const d = now.slice(0, 10).replace(/-/g, '');
  if (tradeDate < d) return true;
  if (tradeDate > d) return false;
  return now.slice(11, 16) >= '15:05';
}

function httpGet(url, headers, timeout = FETCH_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout }, (res) => {
      const bufs = [];
      res.on('data', (c) => bufs.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
        resolve(Buffer.concat(bufs).toString('utf8'));
      });
    });
    req.on('timeout', () => req.destroy(new Error('超时')));
    req.on('error', reject);
  });
}
/** 原样返回 Buffer（腾讯行情是 GBK，不能用 utf8 解读） */
function httpGetBuf(url, headers, timeout = FETCH_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout }, (res) => {
      const bufs = [];
      res.on('data', (c) => bufs.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
        resolve(Buffer.concat(bufs));
      });
    });
    req.on('timeout', () => req.destroy(new Error('超时')));
    req.on('error', reject);
  });
}
const getJson = async (u, h) => JSON.parse(await httpGet(u, h));

/**
 * 东财 push2 族请求：逐镜像尝试，每个镜像先走 Node https，被 reset 再交给系统 curl。
 * 任一条能拿到含 data 的 JSON 即返回，全部失败抛错（由调用方降级）。
 *
 * 熔断：本机对 push2 全族常常整体不可达（4 镜像 × 2 通道 × 超时 ≈ 90s），
 * 只要失败一次就进入 10 分钟静默期，避免每条降级路径都把请求拖成分钟级。
 * @param {string} apiPath 形如 '/api/qt/ulist.np/get?fltt=2&fields=...'
 */
let _emDownUntil = 0;
async function getJsonEm(apiPath) {
  if (Date.now() < _emDownUntil) throw new Error('东财通道处于静默期（近期全部镜像不可达）');
  let lastErr = null;
  for (const host of EM_HOSTS) {
    const url = host + apiPath + (apiPath.includes('?') ? '&' : '?') + `ut=${EM_UT}&invt=2`;
    try {
      const j = await getJson(url, EM_HEADERS);
      if (j && j.data) return j;
      lastErr = new Error('返回无 data');
    } catch (e) { lastErr = e; }
    // Node TLS 被重置时用系统 curl（schannel 指纹）二次尝试
    try {
      const out = await execFileAsync('curl', ['-s', '--max-time', '8', '-H', 'Referer: https://quote.eastmoney.com/', url],
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
      const j = JSON.parse(out.stdout);
      if (j && j.data) return j;
      lastErr = new Error('curl 返回无 data');
    } catch (e) { lastErr = e; }
  }
  _emDownUntil = Date.now() + 10 * 60 * 1000;
  throw lastErr || new Error('东财接口全部镜像不可达');
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const k = i++;
      if (k >= items.length) return;
      try { out[k] = await fn(items[k], k); } catch (e) { out[k] = { __err: e.message, __item: items[k] }; }
    }
  }));
  return out;
}

// ── 上交所接口 ──
const Q = 'https://query.sse.com.cn/commonQuery.do';
const listUrl = (cls) => `${Q}?isPagination=true&pageHelp.pageSize=600&pageHelp.pageNo=1&pageHelp.beginPage=1&pageHelp.cacheSize=1&pageHelp.endPage=1&sqlId=COMMON_SSE_PL_ETFGGSGSHQD_L&ETF_CLASS=${cls}&type=inParams&FUND_CODE=&KEY_WORDS=`;
const jbxxUrl = (code) => `${Q}?isPagination=false&FUNDID2=${code}&sqlId=COMMON_SSE_CP_JJLB_ETFJJGK_GGSGSHQD_JBXX_C`;
const compUrl = (code) => `${Q}?isPagination=false&FUNDID2=${code}&sqlId=COMMON_SSE_CP_JJLB_ETFJJGK_GGSGSHQD_COMPONENT_C`;

/** 选出宽基 ETF 名单（按家族、成分数、排除衍生词） */
async function selectUniverse() {
  const byCls = {};
  for (const cls of ['03', '01', '09']) {
    let rows = null, lastErr = null;
    // [20261109a] 名单分类查询失败不得静默吞掉：重试 1 次；两次都失败才记入内部错误台账，
    // 由 getEtfFlow 的 drainErrs() 并入 gaps 披露，故障必须可观测。
    for (let attempt = 0; attempt < 2 && !rows; attempt++) {
      try {
        const j = await getJson(listUrl(cls), SSE_HEADERS);
        const arr = ((j.pageHelp && j.pageHelp.data) || []).map(x => ({
          code: x.FUNDID2, name: x.ETF_FULLNAME || '', comp: x.FUND_COMP_NAME || '', cls,
        }));
        if (arr.length) rows = arr;
        else lastErr = new Error('返回空列表');
      } catch (e) { lastErr = e; }
    }
    if (!rows) noteErr(`上交所 ETF 名单分类 ${cls}（重试 2 次仍失败）`, lastErr || new Error('未知'));
    byCls[cls] = rows || [];
  }
  const picked = [];
  const seen = new Set();
  for (const g of GROUPS) {
    const pool = [];
    for (const cls of g.cls) {
      for (const it of (byCls[cls] || [])) {
        if (!it.name.includes(g.kw)) continue;
        if (DERIV.test(it.name)) continue;
        pool.push(it);
      }
    }
    pool.sort((a, b) => a.code.localeCompare(b.code));
    let n = 0;
    for (const it of pool) {
      if (n >= g.max || seen.has(it.code)) continue;
      picked.push(Object.assign({}, it, { group: g.key, groupLabel: g.label, expectComps: g.comps }));
      seen.add(it.code);
      n++;
    }
  }
  return picked.slice(0, MAX_ETF);
}

/** 抓一只 ETF 的 PCF（基本信息 + 成分股） */
async function fetchPcf(code) {
  const [j, c] = await Promise.all([getJson(jbxxUrl(code), SSE_HEADERS), getJson(compUrl(code), SSE_HEADERS)]);
  const base = (j.result && j.result[0]) || null;
  if (!base) throw new Error('无当日清单');
  const comps = (c.result || [])
    .filter(x => x && x.INSTRUMENT_ID && num(x.QUANTITY) > 0)   // 股数 0 = 纯现金替代，不构成实物持仓
    .map(x => [x.INSTRUMENT_ID, num(x.QUANTITY) || 0]);
  return {
    code,
    name: base.FUND_NAME,
    tradeDate: base.TRADING_DAY,
    nav: num(base.NAV),
    unit: num(base.CREATION_REDEMPTION_UNIT),
    navPerCu: num(base.NAVPERCU),
    cash: num(base.ESTIMATED_CASH_COMPONENT),
    compCount: num(base.RECORD_NUM),
    comps,
  };
}

/**
 * 腾讯行情批量取数（GBK，字段位固定）。
 * 为什么份额用腾讯而不是东财：本机 push2 全族常整体不可达（socket hang up），
 * 而 qt.gtimg.cn 是本项目主行情源、稳定可达；一次请求可批量 60 只。
 * 字段（下标从 0 起，`~` 分隔）：1=名称 3=现价 72=流通股本/份额 73=总股本/份额 78=净值(IOPV)
 * 交叉验证（20261022 实测）：510300 现价 4.107、总市值 1240.28 亿 → 份额 = 1240.28e8/4.107 = 301.99 亿份，
 * 与字段 72 = 30199087700 完全一致；601318 字段 72=106.6 亿（A股流通）/73=181.08 亿（总股本）亦正确。
 * ETF 的 72 与 73 相等（无流通/非流通之分），取 72 优先、73 兜底。
 */
const TX_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  'Referer': 'https://gu.qq.com/',
};
const txPrefix = (c) => (/^(5|6|9)/.test(c) ? 'sh' : 'sz') + c;

async function tencentQuotes(codes, timeout = 12000) {
  const out = {};
  const BATCH = 60;
  for (let i = 0; i < codes.length; i += BATCH) {
    const chunk = codes.slice(i, i + BATCH);
    try {
      const buf = await httpGetBuf('https://qt.gtimg.cn/q=' + chunk.map(txPrefix).join(','), TX_HEADERS, timeout);
      const txt = new TextDecoder('gbk').decode(buf);
      for (const seg of txt.split(';')) {
        const s = seg.trim();
        if (!s || s.indexOf('~') < 0) continue;
        const a = s.split('~');
        const m = /v_[a-z]{2}(\d{6})/.exec(s);
        const code = a[2] || (m && m[1]);
        if (!code) continue;
        out[code] = {
          name: a[1] || '',
          price: num(a[3]),
          shares: num(a[72]) || num(a[73]),
          nav: num(a[78]),
        };
      }
    } catch (e) { noteErr('腾讯行情批量取数', e); }
  }
  return out;
}

/** 东财实时份额（f84，单位：份）—— 仅作腾讯缺失时的备链 */
async function fetchSharesEastmoney(codes) {
  const out = {};
  const q = codes.map(c => (/^(6|9)/.test(c) ? '1.' : '0.') + c).join(',');
  try {
    const j = await getJsonEm(`/api/qt/ulist.np/get?fltt=2&fields=f12,f14,f84&secids=${q}`);
    const list = (j.data && j.data.diff) || [];
    for (const it of (Array.isArray(list) ? list : Object.values(list))) {
      const v = num(it.f84);
      if (it.f12 && v) out[it.f12] = v;
    }
  } catch (e) { noteErr('东财 f84 备链', e); }
  return out;
}

/** 基金份额（份）：腾讯 → 东财备链。返回 {code: 份} */
async function fetchShares(codes) {
  if (!codes.length) return {};
  const tx = await tencentQuotes(codes);
  const out = {};
  for (const c of codes) if (tx[c] && tx[c].shares) out[c] = tx[c].shares;
  const missing = codes.filter(c => !out[c]);
  if (missing.length) {
    const em = await fetchSharesEastmoney(missing);
    for (const c of missing) if (em[c]) out[c] = em[c];
  }
  return out;
}

/**
 * 成分股名称（只抓缺的，永久累积到 stock-names.json）。
 * PCF 只给 INSTRUMENT_ID，不给名称；页签要显示"哪只股票被申购"就必须补名称。
 * 一次全市场宽基交集约 1400~1600 只，首轮约 25 个批次，之后基本零请求。
 */
const NAME_CACHE = path.join(DIR, 'stock-names.json');
async function fetchStockNames(codes) {
  let cache = readJson(NAME_CACHE, null);
  if (!cache || typeof cache !== 'object') cache = {};
  // [任务卡 #023] 流通股与名称共用同一批腾讯行情请求：missing = 名称缺失 ∪ 流通股缺失。
  // 首轮把「名称已有但流通股未缓存」的存量代码也补齐；之后两份缓存都满 → 零请求。
  let fcache = readJson(FLOAT_CACHE, null);
  if (!fcache || typeof fcache !== 'object') fcache = {};
  const missing = Array.from(new Set(codes)).filter(c => c && (!cache[c] || !(fcache[c] > 0)));
  if (missing.length) {
    const got = await tencentQuotes(missing);
    let n = 0, f = 0;
    for (const c of Object.keys(got)) {
      if (got[c] && got[c].name && !cache[c]) { cache[c] = got[c].name; n++; }
      // 流通股仅缓存 >0 的有效值（0/缺失不写入，避免污染分母）
      if (got[c] && typeof got[c].shares === 'number' && got[c].shares > 0 && !(fcache[c] > 0)) { fcache[c] = got[c].shares; f++; }
    }
    if (n) writeJson(NAME_CACHE, cache);
    if (f) writeJson(FLOAT_CACHE, fcache);
  }
  return cache;
}

// ── 快照 ──
function snapPath(date) { return path.join(DIR, `${date}.json`); }
function pcfCachePath(date) { return path.join(PCF_DIR, `${date}.json`); }
function listSnapshots() {
  try {
    return fs.readdirSync(DIR)
      .filter(f => /^\d{8}\.json$/.test(f))
      .map(f => f.replace('.json', ''))
      .sort();
  } catch (e) { return []; }
}
function pruneSnapshots() {
  const all = listSnapshots();
  for (const d of all.slice(0, Math.max(0, all.length - KEEP_DAYS))) {
    try { fs.unlinkSync(snapPath(d)); } catch (e) { noteErr('清理过期快照 ' + d, e); }
  }
}

// [20261201 第06条] 状态条 additive 展示字段（原样随 factor 透传；不参与任何因子计算）。
// server.js:1225 以 Object.assign 拷贝整个 factor、:1285 原样透传 factor → 前端可读 d.factor.etfFlowStatus。
function statusMeta(date, degradedReason) {
  const snap = readJson(snapPath(date), null);
  return {
    dataDate: date || null,
    snapshotDate: snap && snap.date ? snap.date : null,
    savedAt: snap && snap.savedAt ? snap.savedAt : null,
    degradedReason: degradedReason || null,
  };
}

/**
 * [20261201 第06条 4e] 份额指纹：与上一份已定稿快照逐 code 比对份额，判定「官方份额是否已前进到当日」。
 * 纯函数（只读快照文件，不写）；返回 { changedCodes, comparableCodes, maxDeltaPct, baseDate, baseShareDate }。
 * 判据由豆包评审 R1 裁定「指纹优先、时间兜底」，15:05 只写 gap 日志不参与判定。
 */
function shareFingerprint(etfs, beforeDate) {
  let base = null;
  for (const d of listSnapshots()) {
    if (d >= beforeDate) continue;
    const s = readJson(snapPath(d), null);
    if (s && s.settled && !s.partial) base = s;   // 与 computeFromSnapshots:588-593 同一遍历口径
  }
  const prevShares = {};
  for (const e of ((base && base.etfs) || [])) prevShares[e.code] = e.shares;
  let changedCodes = 0, comparableCodes = 0, maxDeltaPct = 0;
  for (const e of (etfs || [])) {
    const prev = prevShares[e.code];
    if (prev == null || !(Number(prev) > 0) || !(Number(e.shares) > 0)) continue;
    comparableCodes++;
    const pct = Math.abs(Number(e.shares) - Number(prev)) / Number(prev);
    if (pct > maxDeltaPct) maxDeltaPct = pct;
    if (pct > 0.001) changedCodes++;              // 0.1% 阈值
  }
  return { changedCodes, comparableCodes, maxDeltaPct, baseDate: base ? base.date : null, baseShareDate: base ? (base.shareDate || null) : null };
}

/**
 * 采集当日快照（PCF 当日缓存 + 份额实时）。
 * @returns {{ok:boolean, date:string, etfs:Array, gaps:string[]}}
 */
async function collect(opts = {}) {
  const gaps = [];
  // [20261103g] 测试注入口：opts.universe/fetchPcf/fetchShares 可覆盖外呼（回归测试用；生产不传走默认实现）
  const _fetchPcf = opts.fetchPcf || fetchPcf;
  const _fetchShares = opts.fetchShares || fetchShares;
  const universe = opts.universe || await selectUniverse();
  if (!universe.length) return { ok: false, date: null, etfs: [], gaps: ['上交所宽基 ETF 名单为空'] };

  // [20261109a] 名单完整性硬判据（A）：opts.universe 是白盒测试注入口（生产永不传），
  // 夹具自担基准，可用 assumeCompleteUniverse 显式豁免；生产一律走绝对基准校验。
  const uInt = opts.assumeCompleteUniverse ? null : universeIntegrity(universe);
  const universeBad = !!uInt && !uInt.ok;
  if (universeBad) {
    gaps.push(`ETF 名单不完整：仅 ${uInt.size} 只（下限 ${uInt.minSize} 只），家族覆盖 ${uInt.families}/${uInt.expectedFamilies}`
      + (uInt.missing.length ? `，缺 ${uInt.missing.join('、')}` : '')
      + '；本次快照标记残缺、不定稿、不作基期，待重采自愈');
  }

  // PCF 缓存键用**北京日期**：同一自然日内 RPC 内容固定（开市前已发布），重复运行不必重抓。
  // 交易日由 PCF 自己的 TRADING_DAY 决定（非交易日会返回上一交易日清单）→ 天然规避假期。
  const cacheKey = opts.cacheKey || localCompact();
  const cache = readJson(pcfCachePath(cacheKey), null);

  let tradeDate = null;
  let pcfs;
  if (cache && cache.byCode) {
    tradeDate = cache.date;
    pcfs = universe.map(u => cache.byCode[u.code] || null);
    // 缓存命中的只是「当时那份名单」。名单扩容（修正关键词/放宽配额）后，新增的 ETF 不能被
    // cache 一挡就是一整天 —— 只补抓缺的那几只，并回写缓存（其它已有条目不动）。
    const missCodes = universe.filter(u => !cache.byCode[u.code]).map(u => u.code);
    if (missCodes.length) {
      const extra = await mapLimit(missCodes, CONCURRENCY, (code) => _fetchPcf(code));
      let added = 0;
      missCodes.forEach((code, i) => {
        const p = extra[i];
        if (p && !p.__err) { cache.byCode[code] = p; added++; }
        else gaps.push(`${code} 无当日清单${p && p.__err ? '（' + p.__err + '）' : ''}`);
      });
      if (added) {
        writeJson(pcfCachePath(cacheKey), { date: tradeDate, savedAt: new Date().toISOString(), byCode: cache.byCode });
        gaps.push(`名单扩容：补抓 ${added} 只新增 ETF 的当日清单`);
      }
      pcfs = universe.map(u => cache.byCode[u.code] || null);
    }
  } else {
    pcfs = await mapLimit(universe.map(u => u.code), CONCURRENCY, (code) => _fetchPcf(code));
    const okList = pcfs.filter(p => p && !p.__err);
    if (!okList.length) return { ok: false, date: null, etfs: [], gaps: ['PCF 全部抓取失败'] };
    tradeDate = okList[0].tradeDate;
    const byCode = {};
    for (const p of okList) byCode[p.code] = p;
    writeJson(pcfCachePath(cacheKey), { date: tradeDate, savedAt: new Date().toISOString(), byCode });
  }

  const okPcfs = [];
  pcfs.forEach((p, i) => {
    if (!p) { gaps.push(`${universe[i].code} 无当日清单`); return; }
    if (p.__err) { gaps.push(`${universe[i].code} 抓取失败：${p.__err}`); return; }
    okPcfs.push(p);
  });

  // [20261103g] 跨日重采守卫（根修 11-01 周日覆盖 10-30 定稿快照事故）：
  // 节假日/周末触发 collect 时，PCF 返回的是上一交易日清单 → tradeDate 为历史日期。
  // 若该历史 tradeDate 已有「已定稿且非残缺」快照，必须保留原快照（不覆盖、不重抓份额）——
  // 覆盖会让 shareDate 按 T+1 采集日语义前推一个交易日（10-29→10-30），导致：
  //   ① 与下一交易日快照同值 → 逐日表该日显示假 Δ=0（真实申赎丢失）；
  //   ② 台账按新 shareDate 再次入账 → 相邻交易日的增量被重复计入累计值。
  // partial（残缺）快照不拦截：重采自愈通道（20261029j）保留；无历史快照时跨日补采通道（20261026a）保留。
  {
    const todayCompact = localCompact();
    const existHist = readJson(snapPath(tradeDate), null);
    if (String(tradeDate) < todayCompact && existHist && existHist.settled && !existHist.partial) {
      return {
        ok: true,
        date: tradeDate,
        etfs: existHist.etfs || [],
        gaps: [...gaps, `节假日/跨日重采：tradeDate ${tradeDate} 已有定稿快照（份额披露日 ${existHist.shareDate || '—'}），按「节假日只读取最后一次更新数据」原则保留原快照，不覆盖`],
        settled: true,
      };
    }
  }

  const shares = await _fetchShares(okPcfs.map(p => p.code));
  const missingShare = okPcfs.filter(p => !shares[p.code]).map(p => p.code);
  if (missingShare.length) gaps.push(`份额缺失 ${missingShare.length} 只（${missingShare.slice(0, 5).join('、')}${missingShare.length > 5 ? ' 等' : ''}）`);

  const etfs = okPcfs.map((p) => {
    const u = universe.find(x => x.code === p.code) || {};
    return {
      code: p.code,
      name: p.name,
      group: u.group || 'other',
      groupLabel: u.groupLabel || '其他',
      nav: p.nav,
      unit: p.unit,
      navPerCu: p.navPerCu,
      cash: p.cash,
      compCount: p.compCount,
      shares: shares[p.code] || null,
      comps: p.comps,
    };
  });

  // [20261201 第06条 4e] shareDate 标注 = 份额指纹优先、时间兜底（07 v2 §2 施工1）
  // 旧规则一律 _prevTd(采集日)（20261026a），在「周末补采 + 紧接交易日采集」组合下会把
  // 两份不同披露值标成同一天 → overlap 守卫把真实 Δ 判成假 0（11-27/11-30 事故，19.7 亿丢失）。
  // 新规则三段：①非交易日补采 → 维持旧口径；②交易日<15:05 → 维持旧口径（盘中份额仍是上一披露日）；
  // ③交易日>=15:05 → 指纹判定：changedCodes>=3（可比<3 时>=1）标当日；否则保守标前一日 + gap + confidence:low。
  // \"交易日\"以 PCF 返回的 tradeDate == 采集日 localCompact() 为准（非交易日 PCF 回历史日）。
  const todayCompact = localCompact();
  const nowHM = localDateTime().slice(11, 16);
  const isTradingCollect = String(tradeDate) === todayCompact;
  const fp = shareFingerprint(etfs, tradeDate);
  let snapShareDate = _prevTd(todayCompact);
  let shareDateConfidence = 'high';              // 新增 additive 字段，仅审计用，不改变任何既有语义
  if (!isTradingCollect) {
    // ①非交易日补采：旧口径 + 钳回
    gaps.push(`非交易日补采（PCF 交易日 ${tradeDate} ≠ 采集日 ${todayCompact}），披露日沿用前一交易日并钳回`);
  } else if (nowHM < '15:05') {
    // ②交易日盘中：份额仍是上一披露日值，旧口径不动
    gaps.push(`盘中 ${nowHM} 采集，份额仍为上一披露日值，披露日按前一交易日保守标注`);
  } else {
    // ③交易日收盘后：指纹优先
    const threshold = fp.comparableCodes < 3 ? 1 : 3;
    if (fp.changedCodes >= threshold) {
      snapShareDate = String(tradeDate);          // 官方份额已前进到当日 → 标当日
    } else {
      shareDateConfidence = 'low';
      gaps.push(`收盘后 ${nowHM} 采集，份额与上一快照基本一致（变动 ${fp.changedCodes}/${fp.comparableCodes} 只），按前一披露日保守标注，披露日置信度低`);
    }
  }
  if (snapShareDate > tradeDate) snapShareDate = tradeDate;   // 防日期倒挂（沿用旧钳回）
  // [20261029j] 残缺快照守卫：只要有 ETF 没采全（PCF 失败或份额缺失），即使过了 15:05 也不得定稿。
  // 残缺快照一旦 settled，次日会被选为基期，缺失的 code 全部误报「基期无快照（新入名单）」
  // （20261028 事故：27/34 只 PCF 失败却定稿，10-29 沪深300 组全军覆没，用户报障）。
  // 未定稿（settled:false + partial:true）留待重采自愈：后续重采可覆盖，基期选择自动回退上一份完整快照。
  // [20261109a] 双保险（B）：① 名单完整性绝对判据；② 相对判据（PCF 成功数 < 当次名单数）；
  // ③ 绝对只数下限（名单即使被缩水或注入绕过也不放过）；④ 份额缺失。
  // 只要任一命中，快照一律 partial:true / settled:false —— 跨日重采守卫不会保护它，
  // computeFromSnapshots 也不会选它作基期，重采自愈通道保持打开。
  const partial = universeBad
    || okPcfs.length < universe.length
    || (!!uInt && okPcfs.length < uInt.minSize)
    || missingShare.length > 0;
  // [20261201 第06条 4a] 指纹双保险：上一份定稿快照 shareDate 与本次相同、但份额已变 → 只写 gap，不改计算结论。
  if (fp.baseShareDate && fp.baseShareDate === snapShareDate && fp.changedCodes >= 1) {
    gaps.push(`份额与上一快照披露日相同（${snapShareDate}）但值已变：${fp.changedCodes}/${fp.comparableCodes} 只变动（最大 ${(fp.maxDeltaPct * 100).toFixed(2)}%），疑披露日标注冲突`);
  }
  const snap = {
    date: tradeDate,
    shareDate: snapShareDate,
    savedAt: new Date().toISOString(),
    settled: sessionSettled(tradeDate) && !partial,
    etfs,
    shareDateConfidence,   // additive 审计字段：low 表示指纹比对后保守标注
  };
  if (partial) { snap.partial = true; snap.gaps = gaps.slice(); }

  // 成分股名称补齐（只抓缺失、永久累积；失败不阻断，展示时用代码兜底）
  try {
    const allCodes = [];
    for (const e of etfs) for (const [c] of e.comps) allCodes.push(c);
    const names = await fetchStockNames(allCodes);
    if (Object.keys(names || {}).length) snap.stockNames = names;
  } catch (e) { gaps.push('成分股名称抓取失败（将只显示代码）'); }

  // 已定稿的快照不允许被盘中读数降级覆盖（否则次日算 Δ份额 会以半天数据为基期）
  const exist = readJson(snapPath(tradeDate), null);
  if (!(exist && exist.settled && !snap.settled)) writeJson(snapPath(tradeDate), snap);
  pruneSnapshots();
  return { ok: true, date: tradeDate, etfs, gaps, settled: snap.settled };
}

// ── 计算 ──
/**
 * [20261214 第60条] 台账 → 逐股累计清单（纯函数，零 IO，供降级态与守卫夹具共用）。
 * 降级态（overlap / noPrev）算不出当日增量，但台账里的历史累计是真数据，必须透出——
 * "数据有、卡片空"是本次报障的根因，不是"没数据"。
 * 当日字段 dayBuy/daySell 一律 null：绝不能写 0，否则前端会把"不可算"渲染成"当日 0 申赎"（红线）。
 */
function buildCumStocks(ledger, names, floats) {
  const cum = (ledger && ledger.cum) || {};
  const nm = names || {}, fl = floats || {};
  const mag = (v) => Math.abs(v || 0);
  const out = [];
  for (const code of Object.keys(cum)) {
    const c = cum[code] || {};
    const buy = c.buyShares || 0, sell = c.sellShares || 0;
    if (!buy && !sell) continue;
    out.push({
      code,
      name: nm[code] || '',
      groups: [],            // 台账按股票聚合、不保留家族归属（同一股票可能跨家族），故留空而非臆造
      groupLabel: '',
      dayBuy: null,
      daySell: null,
      cumBuy: buy,
      cumSell: sell,
      buyDays: c.buyDays || 0,
      sellDays: c.sellDays || 0,
      floatShares: (fl[code] > 0) ? fl[code] : null,
    });
  }
  out.sort((x, y) => (mag(y.cumBuy) + mag(y.cumSell)) - (mag(x.cumBuy) + mag(x.cumSell)));
  return out;
}

/**
 * [20261214 第60条] 降级态统一上下文：逐股累计 + 五家族骨架（数字全 null）。
 * 家族金额与家族累计都给不出：台账 cum 只有股数、无家族归属（见 buildCumStocks），
 * 按 nav 折算金额＝估算，触第06条 V1 红线。故家族卡只画骨架，前端渲染"当日净申赎不可算"。
 */
function cumContext() {
  const ledger = readJson(LEDGER, { lastDate: null, cum: {}, days: 0 }) || { lastDate: null, cum: {}, days: 0 };
  const names = readJson(NAME_CACHE, {}) || {};
  const floats = readJson(FLOAT_CACHE, {}) || {};
  return {
    stocks: buildCumStocks(ledger, names, floats),
    groups: GROUPS.map(g => ({ key: g.key, label: g.label, netAmount: null, buyAmount: null, sellAmount: null, etfCount: 0, cumUnavailable: true })),
    ledgerDays: ledger.days || 0,
    ledgerDate: ledger.lastDate || null,
  };
}

/** 净申赎额 → 因子得分（±1，tanh 软饱和；基准 SHARE_BASE 元 ≈ ±0.76） */
function scoreOf(totalNet) {
  const v = Number(totalNet);
  if (!Number.isFinite(v)) return 0;
  return Math.max(-1, Math.min(1, Math.tanh(v / SHARE_BASE)));
}

/**
 * 以「本日快照 − 最近一份已定稿快照」算净申赎，并把定稿日的增量累加到台账。
 * 基期只认 settled:true 的快照：份额是盘中实时值，若拿 10:00 的半天读数当基期，
 * 次日算出来的 Δ份额 会虚增。
 * @returns {object} 明细（供因子与前端页签使用）
 */
function computeFromSnapshots(date) {
  const today = readJson(snapPath(date), null);
  if (!today) return { ok: false, reason: '当日快照缺失' };

  // 20261023j：腾讯行情 field 72（基金份额）是 T-1 披露值——10-23 收盘后取到的份额，权威数据实际
  // 对应上一交易日（510300 实测：本站 32,729,887,700 份 = 东财 2026-10-22 的 327.3 亿份）。
  // 因此「数据日」必须用份额披露日 shareDate，不能用快照的 tradeDate，否则会「标注今日、数据是昨天」。
  const shareDate = today.shareDate || _prevTd(today.date);

  // 基期 = 本日之前最近一份「已定稿」快照
  let baseDate = null, base = null;
  for (const d of listSnapshots()) {
    if (d >= date) continue;
    const s = readJson(snapPath(d), null);
    // [20261029j] 双保险：partial（残缺）快照即使 settled 也不得作为基期——残缺基期会让缺失 code 全部误报「新入名单」
    if (s && s.settled && !s.partial) { baseDate = d; base = s; }
  }
  const baseShareDate = base ? (base.shareDate || _prevTd(base.date)) : null;

  // 20261026a 守卫：基期披露日 ≥ 本期披露日 → 两份快照拿到的是同一披露日的份额，
  // 相减必得假 Δ=0（2026-10-23 数据日实测事故）。宁可诚实报「无法计算」，不可输出假 0。
  if (baseShareDate && baseShareDate >= shareDate) {
    // [20261201 第06条 4a] 用份额指纹区分「份额真变了」与「份额未变」，只写 reason，不改 null 结论。
    const fpBase = shareFingerprint(today.etfs, today.date);
    const shareChanged = fpBase.changedCodes >= 1;
    // [20261214 第60条] 降级不再清空：逐股累计从台账透出，家族卡只给骨架（金额/家族累计都给不出，见 cumContext）
    const cumCtx = cumContext();
    return {
      ok: false,
      overlap: true,
      date: shareDate,
      snapshotDate: today.date,
      baseDate,
      degradedReason: 'overlap',                  // additive：前端据此出互斥文案
      reason: `份额披露未跨日：本期与基期快照拿到的都是 ${shareDate} 收盘份额（基期快照 ${baseDate} 为跨日补采，未捕获更早披露日），净申赎无法计算。下一交易日快照披露跨日后自动恢复。`
        + (shareChanged
          ? ` 注：本期份额较上一快照已变（${fpBase.changedCodes}/${fpBase.comparableCodes} 只，最大 ${(fpBase.maxDeltaPct * 100).toFixed(2)}%），疑披露日标注冲突。`
          : ' 注：本期份额较上一快照未变，符合未跨日特征。'),
      etfs: today.etfs.map(e => ({ code: e.code, name: e.name, group: e.group, groupLabel: e.groupLabel, nav: e.nav, unit: e.unit, shares: e.shares, dShares: null, baskets: null, netAmount: null, note: '' })),
      stocks: cumCtx.stocks,                      // 当日增量全 null，只有历史累计
      groups: cumCtx.groups,                      // 五家族骨架，netAmount 全 null
      basis: 'cum',                               // additive：本卡为台账累计口径
      ledgerDays: cumCtx.ledgerDays,
      ledgerDate: cumCtx.ledgerDate,
      settled: !!today.settled,
    };
  }
  // 基期披露日与本期不相邻（跨多日）：Δ 为多日合计，须标注，防止误读为单日申赎
  const spanNote = (baseShareDate && _prevTd(shareDate) !== baseShareDate)
    ? `基期披露日 ${baseShareDate} 与本期 ${shareDate} 不相邻，净申赎为多日合计值`
    : null;
  if (!base) {
    // [20261214 第60条] 同 overlap：降级不清空，逐股累计从台账透出
    const cumCtx = cumContext();
    return {
      ok: false,
      noPrev: true,
      date: shareDate,
      snapshotDate: today.date,
      baseDate: null,
      degradedReason: 'noPrev',                   // [20261214 第60条] additive：与其他降级态对齐，前端可统一判态
      reason: `已建立基线（${shareDate}），下一交易日出现第二份定稿快照后即可计算净申赎`,
      etfs: today.etfs.map(e => ({ code: e.code, name: e.name, group: e.group, groupLabel: e.groupLabel, nav: e.nav, unit: e.unit, shares: e.shares, dShares: null, baskets: null, netAmount: null, note: '' })),
      stocks: cumCtx.stocks,                      // [20261214 第60条] 同 overlap：当日增量全 null，只透累计
      groups: cumCtx.groups,                      // 五家族骨架，netAmount 全 null
      basis: 'cum',
      ledgerDays: cumCtx.ledgerDays,
      ledgerDate: cumCtx.ledgerDate,
      settled: !!today.settled,
    };
  }
  const prevMap = {};
  for (const e of (base.etfs || [])) prevMap[e.code] = e;

  const etfRows = [];
  const stockAgg = new Map();     // group|code -> {buyShares, sellShares, buyDays?, ...}
  const groupAgg = new Map();
  let totalNet = 0;
  let priced = 0;

  for (const e of today.etfs) {
    const p = prevMap[e.code];
    const row = {
      code: e.code, name: e.name, group: e.group, groupLabel: e.groupLabel,
      nav: e.nav, unit: e.unit, shares: e.shares, prevShares: p ? p.shares : null,
      dShares: null, baskets: null, netAmount: null, note: '',
    };
    if (!p) { row.note = '基期无快照（新入名单）'; etfRows.push(row); continue; }
    if (!e.shares || !p.shares) { row.note = '份额缺失'; etfRows.push(row); continue; }
    const dShares = e.shares - p.shares;
    row.dShares = dShares;
    row.baskets = e.unit ? dShares / e.unit : null;
    row.netAmount = (e.nav || p.nav) ? dShares * (e.nav || p.nav) : null;
    if (row.baskets != null && Math.abs(row.baskets - Math.round(row.baskets)) > 0.05 && dShares !== 0) {
      row.note = `Δ份额 ÷ 申赎单位 = ${round(row.baskets, 3)}，非整数（可能含分红/拆分或份额口径差异）`;
    }
    if (row.netAmount != null) { totalNet += row.netAmount; priced++; }
    etfRows.push(row);

    // 逐股：篮数 × 每篮份数（用当日篮子；篮子若调仓，差额归因于调仓，不归因于申赎）
    // 聚合键用**股票代码**而不是「家族|代码」：用户要看的是"这只股票一共被申购多少"，
    // 同一只股票同时属于沪深300与中证500篮子时必须合并，拆成两行会让人以为只被买了半份。
    if (row.baskets) {
      for (const [code, qty] of e.comps) {
        let a = stockAgg.get(code);
        if (!a) { a = { code, buyShares: 0, sellShares: 0, groups: new Set() }; stockAgg.set(code, a); }
        a.groups.add(e.group);
        const delta = row.baskets * qty;
        if (delta > 0) a.buyShares += delta; else a.sellShares += delta;
      }
      let g = groupAgg.get(e.group);
      if (!g) { g = { key: e.group, label: e.groupLabel, netAmount: 0, buyAmount: 0, sellAmount: 0, etfCount: 0 }; groupAgg.set(e.group, g); }
      if (row.netAmount != null) {
        g.netAmount += row.netAmount;
        if (row.netAmount > 0) g.buyAmount += row.netAmount; else g.sellAmount += row.netAmount;
        g.etfCount++;
      }
    }
  }

  // 累计台账（幂等：同一代码同日只累加一次；只吃「已定稿」的收盘值，盘中增量不进台账）
  // settled 取**快照里记录的**标志，不按当前时间重算：一份 14:00 采的快照到了晚上依然是盘中值，
  // 若按当前时间重算就会把半天增量当成收盘值记进累计台账。
  const ledger = readJson(LEDGER, { lastDate: null, cum: {}, days: 0 }) || { lastDate: null, cum: {}, days: 0 };
  // 20261023j 一次性迁移：旧台账把 lastDate 记成 tradeDate（20261023），实际份额日期是 20261022。
  if (ledger.lastDate && ledger.lastDate === today.date && shareDate !== today.date) {
    ledger.lastDate = shareDate;
    writeJson(LEDGER, ledger);
  }
  const settled = !!today.settled;
  const already = ledger.lastDate === shareDate;
  if (settled && !already) {
    for (const [key, a] of stockAgg) {
      let c = ledger.cum[key];
      if (!c) { c = { buyShares: 0, sellShares: 0, buyDays: 0, sellDays: 0 }; ledger.cum[key] = c; }
      if (a.buyShares > 0) { c.buyShares += a.buyShares; c.buyDays += 1; }
      if (a.sellShares < 0) { c.sellShares += a.sellShares; c.sellDays += 1; }
    }
    ledger.lastDate = shareDate;
    ledger.days = (ledger.days || 0) + 1;
    writeJson(LEDGER, ledger);
  }

  // 逐股清单 = 今日篮子 ∪ 台账历史（已退出篮子的股票其累计值仍要展示，否则"一共被申购了多少"会少算）
  const names = today.stockNames || readJson(NAME_CACHE, {}) || {};
  // [任务卡 #023] 同步读流通股缓存（腾讯字段72，fetchStockNames 同批采集），
  // 供前端算「净申赎占比 = 累计净申赎股数 ÷ 流通股数」。缓存缺值 → floatShares=null，前端显示「—」不臆造。
  const floats = readJson(FLOAT_CACHE, {}) || {};
  const gLabel = (k) => (GROUPS.find(g => g.key === k) || {}).label || k;
  const keys = new Set(Object.keys(ledger.cum || {}));
  for (const k of stockAgg.keys()) keys.add(k);
  const stocks = [];
  for (const code of keys) {
    const a = stockAgg.get(code);
    const c = (ledger.cum || {})[code] || { buyShares: 0, sellShares: 0, buyDays: 0, sellDays: 0 };
    if (!c.buyShares && !c.sellShares && !(a && (a.buyShares || a.sellShares))) continue;
    const groups = a ? Array.from(a.groups) : [];
    stocks.push({
      code,
      name: names[code] || '',
      groups,
      groupLabel: groups.map(gLabel).join(' / '),
      dayBuy: a ? a.buyShares : 0, daySell: a ? a.sellShares : 0,
      cumBuy: c.buyShares, cumSell: c.sellShares,
      buyDays: c.buyDays, sellDays: c.sellDays,
      // [任务卡 #023] 流通股（股）：仅有效正值才透出，缺值= null（前端降级「—」）
      floatShares: (floats[code] > 0) ? floats[code] : null,
    });
  }
  const mag = (v) => Math.abs(v || 0);
  stocks.sort((x, y) => (mag(y.cumBuy) + mag(y.cumSell)) - (mag(x.cumBuy) + mag(x.cumSell))
    || (mag(y.dayBuy) + mag(y.daySell)) - (mag(x.dayBuy) + mag(x.daySell)));

  return {
    ok: true,
    date: shareDate,
    snapshotDate: today.date,
    baseDate: baseShareDate,
    settled,
    spanNote,
    etfs: etfRows,
    stocks,
    groups: Array.from(groupAgg.values()).map(g => Object.assign(g, {
      netAmount: round(g.netAmount, 0), buyAmount: round(g.buyAmount, 0), sellAmount: round(g.sellAmount, 0),
    })),
    totalNet: round(totalNet, 0),
    pricedCount: priced,
    ledgerDays: ledger.days || 0,
    ledgerDate: ledger.lastDate,
    ledgerIncludesToday: already || (settled && ledger.lastDate === date),
  };
}

/**
 * 对外入口：返回 {ok, date, factor:{score,value,detail}, detail:{...}, gaps}
 * 失败一律降级（不抛错、不影响情绪模型其它因子）。
 *
 * 缓存两层：
 *   1. 内存 memo（TTL 3 分钟）+ in-flight 去重 —— 情绪模型与前端页签同时要数据时
 *      只发一轮请求（上交所接口对高频调用会 502）。
 *   2. 磁盘 PCF 缓存（按中国自然日）—— 同一自然日内清单不变，跨进程重启也免重抓。
 * refresh=true 绕过内存 memo（磁盘缓存仍生效，因为清单本身就是当日固定的）。
 */
const MEMO_TTL = 3 * 60 * 1000;
let _memo = null;
// 20261110g P1-1：收编为 lib/inflight.js 通用 singleflight（原模块级 _inflight 单值等价替换）
const { inflight: _sf } = require('./inflight');

function getEtfFlow(opts = {}) {
  const refresh = !!opts.refresh;
  if (!refresh && _memo && Date.now() - _memo.at < MEMO_TTL) {
    return Promise.resolve(Object.assign({}, _memo.result, { fromMemo: true }));
  }
  return _sf('etfFlow', async () => {
    try {
      const r = await _computeEtfFlow(opts);
      const r2 = withLastFactorFallback(r);
      _memo = { at: Date.now(), result: r2 };
      return r2;
    } catch (e) {
      // 等价语义：原实现 catch 在共享 promise 链上，fn 永不 reject——所有并发调用者都拿兜底对象
      return withLastFactorFallback({ ok: false, gaps: [`采集异常：${e && e.message ? e.message : e}`], detail: null, factor: null });
    }
  });
}

// [20261103g] 节假日/取数失败兜底（用户指令：节假日只读取最后一次更新的数据）：
// 当次取不到有效因子（采集异常/PCF 全失败/基线期/披露未跨日）时，回读最近一次成功因子，
// 显式标注兜底日期与当前原因——宁可展示「标注了日期的旧数据」，不出报错/空值。
// 正常交易日不触发（跨日守卫保证节假日 collect 返回已有定稿快照，因子照常有效）。
function withLastFactorFallback(r) {
  if (r && r.ok && r.factor && !r.factor.degraded) return r;
  const last = getLastSuccessfulFactor();
  if (!last) return r;
  const reason = (r && r.gaps && r.gaps.length) ? r.gaps.join('；') : ((r && r.reason) || '实时取数失败');
  return Object.assign({}, r, {
    ok: true,
    date: last.date,
    fallback: true,
    factor: Object.assign({}, last.factor, {
      fallback: true,
      reason: `节假日/取数兜底：显示最近一次成功数据（${last.date}）；当前原因：${reason}`,
    }),
  });
}

async function _computeEtfFlow(opts = {}) {
  const gaps = [];
  let collected = null;
  try {
    collected = await collect(opts);
  } catch (e) {
    return { ok: false, gaps: [`采集失败：${e && e.message ? e.message : e}`], detail: null, factor: null };
  }
  if (!collected.ok) return { ok: false, gaps: collected.gaps || ['无数据'], detail: null, factor: null };
  gaps.push(...(collected.gaps || []));
  // 采集过程中的非致命错误（某批行情失败、备链不可达等）如实并入 gaps
  const errs = drainErrs();
  if (errs.length) gaps.push(...errs.slice(0, 5));

  const calc = computeFromSnapshots(collected.date);
  if (!calc.ok) {
    // [20261201 第06条 4a] baselineOnly 字段名与 true 语义保留（server.js:1283 透传、首页情绪因子消费不变），
    // 仅新增 degradedReason additive 字段供前端出互斥文案。
    return {
      ok: true,
      date: calc.date || collected.date,
      baselineOnly: true,
      degradedReason: calc.overlap ? 'overlap' : (calc.noPrev ? 'noPrev' : null),
      reason: calc.reason,
      gaps,
      factor: {
        score: 0, degraded: true, reason: calc.reason,
        value: calc.overlap ? '披露未跨日，净申赎无法计算' : '基线日（尚无定稿基期快照）',
        detail: calc.reason,
        etfFlowStatus: statusMeta(calc.snapshotDate || collected.date, calc.overlap ? 'overlap' : (calc.noPrev ? 'noPrev' : null)),
      },
      detail: calc,
    };
  }
  if (calc.spanNote) gaps.push(calc.spanNote);

  const totalNet = calc.totalNet;
  const score = scoreOf(totalNet);
  const yi = (v) => (v == null ? '—' : (v / 1e8).toFixed(2) + ' 亿');
  const valid = calc.etfs.filter(e => e.netAmount != null);
  const nBuy = valid.filter(e => e.netAmount > 0).length;
  const nSell = valid.filter(e => e.netAmount < 0).length;
  const value = `${totalNet >= 0 ? '净申购' : '净赎回'} ${yi(Math.abs(totalNet))} · ${nBuy} 只净申购 / ${nSell} 只净赎回`;
  const sessText = calc.settled ? '已收盘定稿' : '盘中读数（收盘后定稿）';
  const detail = `宽基 ETF（${calc.groups.map(g => g.label).join('、')}，有效 ${valid.length} 只）份额较上一收盘 ${calc.baseDate} `
    + `${totalNet >= 0 ? '合计增加' : '合计减少'} → 折算${totalNet >= 0 ? '净申购' : '净赎回'} ${yi(Math.abs(totalNet))}（${sessText}）。`
    + `口径：Δ份额 ÷ 最小申赎单位 = 篮数，再乘每篮成分股数得逐股理论增减量；份额本身是「净」概念，无法拆出申购总量与赎回总量。`;
  const factor = {
    score: round(score, 3), degraded: false, value, detail,
    totalNet, ledgerDays: calc.ledgerDays, settleStatus: calc.settled ? 'settled' : 'intraday',
    etfFlowStatus: statusMeta(calc.snapshotDate, null),
  };
  // [20261103g] 每次产出有效因子即落盘，供节假日/取数失败时兜底回读
  saveLastSuccessfulFactor(calc.date, factor);
  return {
    ok: true,
    date: calc.date,              // 20261023j：份额披露日（T-1），不是快照 tradeDate
    snapshotDate: calc.snapshotDate,
    baseDate: calc.baseDate,
    settled: calc.settled,
    gaps,
    factor,
    detail: calc,
  };
}

// [20261103g] 有效因子（非 degraded）落盘为「最近一次成功数据」；取数失败时回读兜底
function saveLastSuccessfulFactor(date, factor) {
  try {
    writeJson(LAST_FACTOR_FILE, { date, factor, savedAt: new Date().toISOString() });
  } catch (e) { /* 兜底文件写失败不影响主流程 */ }
}
function getLastSuccessfulFactor() {
  const r = readJson(LAST_FACTOR_FILE, null);
  return (r && r.factor) ? r : null;
}

/**
 * 某只成分股「当月逐日」被宽基 ETF 申购/赎回/净申赎（20261027a 新建；20261027b 修标签口径）。
 * 口径与累计台账一致：只认已定稿(settled)快照；相邻两份快照的 ETF Δ份额 ÷ 申赎单位 = 篮数，
 * 篮数 × 该股在该 ETF 篮子里的股数 = 该股当日理论增减；多只 ETF 含同一股票时按代码合并。
 * 20261027b（用户质询「今日数据怎么来的」）：行标签必须用**份额披露日 shareDate（数据日）**，
 * 不能用快照 tradeDate——快照 20261027 里的份额是 T+1 披露的 20261026 官方值，标成 20261027
 * 会「标注今日、数据是昨天」（与 20261023j 主卡修正同规则）。基期取全量快照链中前一份已定稿
 * 快照（正确处理跨月/跨假期）；披露日不相邻时打 spanNote「多日合计」，绝不吃掉跨度。
 *
 * [20261109a] 用户指令「11月5日和6日的数据为什么缺少，无法区分也可以一并合计入统计表格里面」：
 * 原实现只吃 settled && !partial 的定稿快照，把最后一份「可计算但未定稿」的盘中快照整条丢掉，
 * 于是 11-04→11-06 已经算得出的份额差凭空消失。现把该快照以**一条多日合计行**纳入 rows/totals，
 * 行上带 spanNote「多日合计（A→B）· 含未定稿读数」+ provisional:true 供前端诚实标注。
 * 硬边界：① 只取定稿链之后最新的一份，且披露日严格晚于最后一行（绝不重复计数）；
 * ② 该快照必须 partial:false 且 ETF 名单未缩水（≥ 基期 × UNIVERSE_MIN_RATIO），防残缺数据造出假 Δ；
 * ③ 累计台账 computeFromSnapshots() 仍只吃 settled，本函数只读快照、不写任何状态，未定稿值不入台账。
 */
function stockMonthlyFlow(code, month) {
  const target = String(code || '').trim();
  if (!target) return { ok: false, error: '缺少股票代码' };
  const prefix = String(month || '').trim() ||
    (function () { const d = new Date(); return '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0'); })();
  const all = listSnapshots()
    .map(d => readJson(snapPath(d), null))
    .filter(s => s && Array.isArray(s.etfs) && s.etfs.length)
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  // 定稿链口径完全不变：残缺快照既不能当基期，也不能当本期
  const snaps = all.filter(s => s.settled && !s.partial);

  // 相邻两份快照对某只成分股的 Δ（定稿行与未定稿多日合计行共用同一套算法，保证口径一致）
  function deltaRow(p, s) {
    const shareDate = s.shareDate || _prevTd(s.date);
    const baseShareDate = p.shareDate || _prevTd(p.date);
    const prevMap = {};
    for (const e of (p.etfs || [])) prevMap[e.code] = e;
    let buy = 0, sell = 0;
    for (const e of s.etfs) {
      const q = prevMap[e.code];
      if (!q || !e.shares || !q.shares || !e.unit) continue;
      const dBaskets = (e.shares - q.shares) / e.unit;
      if (!isFinite(dBaskets) || dBaskets === 0) continue;
      const comp = (e.comps || []).find(c => c && c[0] === target);
      if (!comp) continue;
      const delta = dBaskets * (comp[1] || 0);
      if (delta > 0) buy += delta; else sell += Math.abs(delta);
    }
    const spanNote = (baseShareDate && _prevTd(shareDate) !== baseShareDate)
      ? `多日合计（${baseShareDate}→${shareDate}）` : null;
    return {
      date: shareDate,          // 数据日 = 份额披露日（T+1），不是快照采集日
      snapshotDate: s.date,     // 溯源：哪天的收盘快照取到的
      buy: Math.round(buy), sell: Math.round(sell), net: Math.round(buy - sell),
      spanNote,
    };
  }

  const rows = [];
  for (let i = 1; i < snaps.length; i++) {
    const s = snaps[i], p = snaps[i - 1];
    const shareDate = s.shareDate || _prevTd(s.date);
    if (!shareDate || !shareDate.startsWith(prefix)) continue;
    rows.push(deltaRow(p, s));
  }

  // ---- 未定稿多日合计行（20261109a）----
  let provisionalRows = 0;
  const lastSettled = snaps[snaps.length - 1];
  if (lastSettled) {
    const lastRowDate = rows.length ? rows[rows.length - 1].date : null;
    const candidates = all
      .filter(s => !s.settled && !s.partial)
      .filter(s => (s.date || '') > (lastSettled.date || ''))
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    const latest = candidates[0];
    if (latest) {
      const shareDate = latest.shareDate || _prevTd(latest.date);
      const baseShareDate = lastSettled.shareDate || _prevTd(lastSettled.date);
      const minSize = Math.floor((lastSettled.etfs || []).length * UNIVERSE_MIN_RATIO);
      const okUniverse = (latest.etfs || []).length >= minSize;
      const okDate = shareDate && shareDate.startsWith(prefix)
        && shareDate > baseShareDate && shareDate > (lastRowDate || '');
      if (okUniverse && okDate) {
        const r = deltaRow(lastSettled, latest);
        r.spanNote = r.spanNote ? `${r.spanNote} · 含未定稿读数` : '含未定稿读数';
        r.provisional = true;
        rows.push(r);
        provisionalRows = 1;
      }
    }
  }

  const totals = rows.reduce((a, r) => ({ buy: a.buy + r.buy, sell: a.sell + r.sell, net: a.net + r.net }), { buy: 0, sell: 0, net: 0 });
  return { ok: true, code: target, month: prefix, rows, totals, settledDays: snaps.length, provisionalRows };
}

// 20261028a：全部宽基 ETF「持仓比例 vs 现金比例」日度趋势（折线图数据源）。
// 口径：PCF 预估现金部分（ESTIMATED_CASH_COMPONENT，含现金替代与现金差额）÷ 每篮净值（NAVPERCU）= 现金比例；
// 持仓比例 = 1 − 现金比例。按各 ETF 总市值（nav × shares）加权汇总。
// 快照磁盘只保留 KEEP_DAYS=10 天（pruneSnapshots 滚动清理），趋势另存 ratio-history.json 持久累积：
// 磁盘快照永远优先（更新鲜），历史文件只补磁盘已清理的日期 → 幂等、可跨越清理窗口。
const RATIO_HIST = path.join(DIR, 'ratio-history.json');

function _addDaysDashed(dashed, delta) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dashed || ''));
  if (!m) return '';
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + delta * 86400000;
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function cashPositionTrend(opts = {}) {
  const points = [];
  const gaps = [];
  for (const d of listSnapshots()) {
    const snap = readJson(snapPath(d), null);
    if (!snap || !Array.isArray(snap.etfs) || !snap.etfs.length) continue;
    let wSum = 0, cashWSum = 0, valid = 0;
    for (const e of snap.etfs) {
      if (!e || e.navPerCu == null || e.cash == null || !e.nav || !e.shares || !e.unit) continue;
      const cashRatio = e.cash / e.navPerCu;
      // 异常守卫：正常现金比例在 0~5% 量级，超出 ±50% 视为脏数据直接剔除（不让单只异常带偏全市场均值）
      if (!isFinite(cashRatio) || cashRatio <= -0.5 || cashRatio >= 0.5) continue;
      const w = e.nav * e.shares;
      if (!isFinite(w) || w <= 0) continue;
      wSum += w;
      cashWSum += cashRatio * w;
      valid++;
    }
    if (!wSum || !valid) { gaps.push(`${d} 无有效现金/净值数据`); continue; }
    const cashRatioPct = round(cashWSum / wSum * 100, 2);
    // [20261029k] 数据日铁律（20261027b 全台适用）：点标签必须用份额披露日 shareDate，不能用快照
    // tradeDate——清单「预估现金部分」按 T-1 收盘净值计算，加权份额也是 T+1 披露，整个点都是
    // T-1 收盘口径（用户指出：10-29 的点曾按 tradeDate 标 10-29，实际全是 10-28 收盘结构）。
    const shareDate = snap.shareDate || _prevTd(snap.date);
    points.push({
      date: shareDate,           // 数据日 = 份额披露日（T+1），与 ETF 明细 / 台账口径一致
      snapshotDate: snap.date,   // 溯源：哪份清单（tradeDate）采的
      cashRatioPct,
      stockRatioPct: round(100 - cashRatioPct, 2),
      etfCount: valid,
      settled: snap.settled === true,   // 盘中未定稿的读数是参考值，收盘定稿后会被覆盖修正
    });
  }
  const hist = readJson(RATIO_HIST, { points: [] });
  const byDate = {};
  points.forEach(p => { byDate[p.date] = p; });
  (Array.isArray(hist.points) ? hist.points : []).forEach(p => {
    if (p && p.date && !byDate[p.date]) byDate[p.date] = p;
  });
  const mergedRaw = Object.values(byDate).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  // [20261218a 第78条 S3'] 幽灵点（未定稿点被同源定稿点取代）收窄版去重：落点在 merged 生成之后、写盘之前——
  //   幽灵点住在 hist 里、由 :1167-1169 按 date 合并进 merged，合并前去重是空转（points 由快照重建、本身不产幽灵）。
  //   丢弃条件：该点 settled===false 且存在同 snapshotDate 的 settled===true 点。
  //   天然性质（不是靠外部断言兜）：定稿点未生成时条件为假 → 盘中先行点保留、展示不断档；末点不会回退到更早日期。
  //   双保险（通用式断言，不硬编码任何具体日期）：① 每个被丢弃点必须真有同 snapshotDate 的定稿点；② 去重后末点不得早于去重前。
  //   任一不成立 → 保留原点并记日志，宁可不清理也不误删（拍板 1A，2026-12-16）。
  const _settledSnaps = new Set(
    mergedRaw.filter(p => p && p.settled === true).map(p => String(p.snapshotDate || ''))
  );
  let merged = mergedRaw;
  {
    const dropped = mergedRaw.filter(p => p && p.settled === false && p.snapshotDate && _settledSnaps.has(String(p.snapshotDate)));
    if (dropped.length) {
      const candidate = mergedRaw.filter(p => dropped.indexOf(p) < 0);
      const lastRaw = String((mergedRaw[mergedRaw.length - 1] || {}).date || '');
      const lastCand = String((candidate[candidate.length - 1] || {}).date || '');
      const allPaired = dropped.every(p => _settledSnaps.has(String(p.snapshotDate || '')));
      if (allPaired && lastCand >= lastRaw) {
        merged = candidate;
      } else {
        noteErr('幽灵点去重·前置断言不通过，保留原点', new Error(`dropped=${dropped.map(p => p.date).join(',')} lastRaw=${lastRaw} lastCand=${lastCand}`));
      }
    }
  }
  try {
    if (JSON.stringify(hist.points || []) !== JSON.stringify(merged)) {
      writeJson(RATIO_HIST, { savedAt: new Date().toISOString(), points: merged });
    }
  } catch (e) { noteErr('写持仓比例历史', e); }
  const unsettledDates = merged.filter(p => p.settled === false).map(p => p.date);

  // [20261218a 第78条 S1'] 双口径已合一（20261218a 第78条）：黄条 = 清单口径 = 运维口径。
  //   判据统一看「申赎清单是否落盘」（listSnapshots() 文件名＝tradeDate），清单在、点不在（数据被 :1149 剔除）
  //   属数据质量问题，只作 admin 提示（进 gaps），不进黄条——否则与图上点位自相矛盾。
  //   历史：12-03 案例当时 chart 口径缺 ['20261203']、运维口径缺 ['20261201','20261203']，两口径不一致即本条缺陷来源。
  let missingTradingDays = [];
  let missingSnapshotDates = [];
  let missingPointDates = [];
  // 报警窗口收窄（第78条 S1'，Trae M3＝WB M4-③）：黄条只对最近 10 个交易日逐一报日期，更早的折叠成「另有 N 天」
  let missingTradingRecentDays = [];
  let missingTradingOlderCount = 0;
  try {
    const p = bjParts(opts.now === undefined || opts.now === null ? new Date() : opts.now);
    if (p) {
      const todayDashed = `${p.year}-${p.month}-${p.day}`;
      const mins = parseInt(p.hour, 10) * 60 + parseInt(p.minute, 10);
      // 今天尚未到 15:35 时，当日尚未到披露窗口，不算缺口
      const endDashed = mins >= 15 * 60 + 35 ? todayDashed : _addDaysDashed(todayDashed, -1);
      const fromDashed = _addDaysDashed(endDashed, -90);
      const endCompact = endDashed.replace(/-/g, '');
      let rows;
      if (typeof opts.getTradingDays === 'function') {
        rows = opts.getTradingDays({ from: fromDashed, to: endDashed, end: endCompact });
      } else {
        // 延迟引入：不 require 交易日历的调用方（如纯份额测试）零副作用
        rows = require('./tradeCalendar').getRange(fromDashed, endDashed);
      }
      const days = (Array.isArray(rows) ? rows : [])
        // getRange() 把 SQLite 的 0/1 归一成 boolean；测试注入常用 1，两种都要认
        .filter(r => r && (r.is_trading_day === 1 || r.is_trading_day === true))
        .map(r => String(r.date || '').replace(/-/g, ''))
        .filter(d => /^\d{8}$/.test(d) && d <= endCompact)
        .sort();
      if (days.length && merged.length) {
        const firstPoint = String(merged[0].date || '').replace(/-/g, '');
        // 起点不早于第一个点，避免把模块启用前的所有日期都报成缺口
        const window = days.filter(d => !firstPoint || d >= firstPoint).slice(-30);
        const pointDates = new Set(merged.map(x => String(x.date || '').replace(/-/g, '')));
        const snapDates = new Set(listSnapshots());
        // 单一清单口径：快照（申赎清单）未落盘才算缺口；12-16 这类「清单在、点由同日定稿生成」不再误报
        missingTradingDays = window.filter(d => !snapDates.has(d));
        missingSnapshotDates = window.filter(d => !snapDates.has(d));
        // 防御位（不进黄条）：清单在但点缺失（数据异常被 :1149 剔除），只作 admin 提示
        missingPointDates = window.filter(d => snapDates.has(d) && !pointDates.has(d));
        missingPointDates.forEach(d => gaps.push(`${d} 清单在但趋势点未生成（快照数据被剔除，属数据质量问题）`));
        const recentWindow = window.slice(-10);
        missingTradingRecentDays = missingTradingDays.filter(d => recentWindow.indexOf(d) >= 0);
        missingTradingOlderCount = missingTradingDays.length - missingTradingRecentDays.length;
      }
    }
  } catch (e) {
    // 日历不可用 / 表为空 → 宁可不提示，也不误报缺口
    missingTradingDays = [];
    missingSnapshotDates = [];
    noteErr('缺口窗口计算', e);
  }
  return {
    ok: merged.length > 0,
    points: merged,
    unsettledDates,
    missingTradingDays,
    missingTradingRecentDays,
    missingTradingOlderCount,
    missingSnapshotDates,
    missingPointDates,
    gaps,
    note: merged.length ? null : '暂无快照，无法计算趋势',
  };
}

// ── [20261204a 第17条 S1/S2] 收盘自动采集判定（纯函数，不写文件、不发请求） ──
const ETF_COLLECT_SLOTS = ['15:35', '16:10', '17:00', '20:00'];
function _slotMinutes(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : -1;
}
function _tradingFlag(v) {
  if (v === true || v === false) return v;
  if (v && typeof v === 'object') {
    if (v.is_trading_day === true) return true;
    if (v.is_trading_day === false) return false;
  }
  return null;   // 日历不可用 → 不采集（fail safe）
}

/**
 * 是否触发当日 ETF 快照采集。
 * @param {object}  p
 * @param {Date|number|string} p.now 可注入的当前时间（默认取真实时间，北京时区）
 * @param {function} p.isTradingDay 入参 'YYYY-MM-DD'，返回 boolean 或 {is_trading_day}
 * @param {object}  p.snapshotState { date:'YYYYMMDD'|null, settled:boolean, attempt:number }
 * @param {string[]} p.slots 默认 15:35 / 16:10 / 17:00 / 20:00
 * @returns {{shouldCollect:boolean, reason:string, attempt:number}}
 */
function shouldCollectEtfSnapshot({ now, isTradingDay, snapshotState = {}, slots = ETF_COLLECT_SLOTS } = {}) {
  const part = bjParts(now === undefined || now === null ? new Date() : now);
  if (!part) return { shouldCollect: false, reason: 'invalid-now', attempt: 0 };
  const todayCompact = `${part.year}${part.month}${part.day}`;
  const todayDashed = `${part.year}-${part.month}-${part.day}`;
  const mins = parseInt(part.hour, 10) * 60 + parseInt(part.minute, 10);
  const list = (Array.isArray(slots) && slots.length ? slots : ETF_COLLECT_SLOTS)
    .map(_slotMinutes).filter(n => n >= 0).sort((a, b) => a - b);
  const passed = list.filter(n => mins >= n).length;
  const prior = Math.max(0, parseInt(snapshotState.attempt, 10) || 0);
  if (!passed) return { shouldCollect: false, reason: 'before-first-slot', attempt: prior };
  let flag = null;
  try { flag = typeof isTradingDay === 'function' ? _tradingFlag(isTradingDay(todayDashed)) : null; }
  catch (e) { flag = null; }
  if (flag === null) return { shouldCollect: false, reason: 'calendar-unavailable', attempt: prior };
  if (flag === false) return { shouldCollect: false, reason: 'non-trading-day', attempt: prior };
  if (String(snapshotState.date || '') === todayCompact && snapshotState.settled === true) {
    return { shouldCollect: false, reason: 'already-settled', attempt: prior };
  }
  if (prior >= list.length) return { shouldCollect: false, reason: 'attempt-exhausted', attempt: prior };
  if (passed <= prior) return { shouldCollect: false, reason: 'slot-consume', attempt: prior };
  return { shouldCollect: true, reason: `slot-${passed}`, attempt: prior + 1 };
}

/**
 * 三条件成功判据：跨日守卫（:522-540）会返回 ok:true 但不写新快照，
 * 所以必须 date===today && settled===true && gaps 无「跨日重采」，不能只看 ok。
 */
function isEtfSnapshotCollectSuccess(result, todayCompact) {
  if (!result || String(result.date || '') !== String(todayCompact)) return false;
  if (result.settled !== true) return false;
  const gaps = Array.isArray(result.gaps) ? result.gaps : [];
  return !gaps.some(g => /跨日重采/.test(String(g)));
}

/** 采集编排（可注入 collect / isTradingDay / now；server.js 传真实实现） */
async function runEtfDailyCollect({ now, isTradingDay, snapshotState = {}, collectFn = collect } = {}) {
  const d = shouldCollectEtfSnapshot({ now, isTradingDay, snapshotState });
  if (!d.shouldCollect) {
    return { attempted: false, ok: false, reason: d.reason, attempt: d.attempt };
  }
  const part = bjParts(now === undefined || now === null ? new Date() : now);
  const todayCompact = part ? `${part.year}${part.month}${part.day}` : '';
  let r;
  try { r = await collectFn({}); }
  catch (e) {
    return {
      attempted: true, ok: false, attempt: d.attempt, date: todayCompact,
      reason: 'collect-error', error: (e && e.message) || String(e),
    };
  }
  const okSnap = isEtfSnapshotCollectSuccess(r, todayCompact);
  return {
    attempted: true, ok: okSnap, attempt: d.attempt, date: todayCompact,
    gaps: (r && r.gaps) || [], reason: okSnap ? 'settled' : 'not-settled',
  };
}

module.exports = {
  GROUPS, DERIV, SHARE_BASE,
  universeIntegrity, UNIVERSE_FULL_SIZE, UNIVERSE_MIN_RATIO,
  selectUniverse, fetchPcf, fetchShares, tencentQuotes, collect, computeFromSnapshots, scoreOf, getEtfFlow, stockMonthlyFlow,
  getLastSuccessfulFactor,
  cashPositionTrend,
  shouldCollectEtfSnapshot, isEtfSnapshotCollectSuccess, runEtfDailyCollect, ETF_COLLECT_SLOTS,
  sessionSettled, listSnapshots, snapPath, pcfCachePath, LEDGER, NAME_CACHE, DIR,
  buildCumStocks, cumContext,   // [20261214 第60条] 降级态逐股累计构造（纯函数，供守卫注入夹具）
};
