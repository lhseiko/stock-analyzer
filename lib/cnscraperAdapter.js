/**
 * cn-financial-scraper 后台接入适配器（Node 端）
 * --------------------------------------------------------------
 * 通过异步 execFile 调用 scripts/cnscraper_adapter.py，把 cn-financial-scraper
 * v7.2.0 的「全网舆情 / 定期报告解读 / 交易所公告 / 监管政策资讯 / 货币政策」
 * 作为后台数据源接入工作台。
 *
 * 关键约束（见项目记忆）：
 *   * 必须 async execFile + JSON.parse(out.stdout)（不是 JSON.parse(out)）——
 *     promisify(execFile) 的返回值是 {stdout,stderr} 对象，直接 parse 会抛错。
 *   * 禁止同步子进程（execFileSync 会冻结事件循环）。
 *   * 所有函数失败时返回 {ok:false, ...} 而非抛异常，让上层判断逻辑优雅降级，
 *     绝不因外挂数据源不可用而拖垮个股判断。
 *   * 外挂源在本机沙箱/受限网络下常返回空（stub 已由 Python 层过滤），
 *     因此以「ok:true 但 count=0」的方式降级，而非报错。
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { promisify } = require('util');
const axios = require('axios');
const execFileAsync = promisify(cp.execFile);
const { findPythonForScript } = require('./stockData');
const { localDate, localCompact, localDateFromTs } = require('./localDate');
const aiLog = require('./aiUsageLog'); // 第07条 S3′ 步骤0：公告列表出站观测（此前 logOutbound 命中数为 0）

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const SCRIPT = path.join(__dirname, '..', 'scripts', 'cnscraper_adapter.py');
const CACHE_TTL = 5 * 60 * 1000; // 5 分钟内存缓存（舆情/解读/宏观）
// 第07条 S3′ 步骤5：公告列表 TTL 取 30 分钟（替换原 5 分钟层，不做二层叠加）。
// 理由：5 分钟档在真实调用间隔下几乎不产生去重收益；公告以「当日批量披露」为主，30 分钟内列表基本不变。
const ANN_CACHE_TTL = 30 * 60 * 1000;

let _cache = {};
function _getCache(key) {
  const hit = _cache[key];
  if (!hit) return undefined;
  if (Date.now() - hit.ts < (hit.ttl || CACHE_TTL)) return hit.data;
  return undefined;
}
function _setCache(key, data, ttlMs) {
  _cache[key] = { ts: Date.now(), data, ttl: ttlMs || CACHE_TTL };
}

async function _run(args) {
  const py = await findPythonForScript();
  if (!py) return { ok: false, error: '未找到 Python 解释器，无法调用 cn-financial-scraper 适配器' };
  if (!fs.existsSync(SCRIPT)) return { ok: false, error: 'cnscraper_adapter.py 不存在: ' + SCRIPT };
  try {
    const out = await execFileAsync(py, [SCRIPT, ...args], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 70000,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    const parsed = JSON.parse(out.stdout);
    return parsed || { ok: false, error: '空结果' };
  } catch (e) {
    // 解析失败 / 超时 / 非零退出，一律降级为 ok:false，不让异常上抛
    return { ok: false, error: (e && e.message) ? String(e.message).slice(0, 200) : 'cnscraper 调用失败' };
  }
}

/**
 * 全网舆情：按目标名（个股名/机构名/行业词）爬取 60+ 源舆情，聚合情绪。
 * 返回 { ok, count, positive, negative, neutral, avg_score, signal, articles, note }
 */
async function getGlobalSentiment(targets, opts = {}) {
  const t = Array.isArray(targets) ? targets : String(targets || '').split(',');
  const names = t.map(s => String(s).trim()).filter(Boolean);
  if (!names.length) return { ok: false, error: '未提供目标名', count: 0 };
  const days = opts.days || 3;
  const max = opts.maxArticles || 15;
  const budget = opts.budget || 12;
  const key = 'sent:' + names.join('|') + ':' + days;
  const cached = _getCache(key);
  if (cached) return cached;

  const r = await _run(['sentiment', '--targets', names.join(','), '--days', String(days), '--max', String(max), '--budget', String(budget)]);
  _setCache(key, r);
  return r;
}

/**
 * 定期报告解读：拉取东财财务数据并规则引擎解读。
 * 返回 { ok, code, name, revenue, net_profit, revenue_yoy, profit_yoy, gross_margin,
 *         roe, cash_ratio, score, rating, highlights, risks, ... }
 */
async function interpretReport(code) {
  const c = String(code || '').trim();
  if (!c) return { ok: false, error: '未提供股票代码' };
  const key = 'rep:' + c;
  const cached = _getCache(key);
  if (cached) return cached;
  const r = await _run(['report', '--code', c]);
  _setCache(key, r);
  return r;
}

/**
 * 沪深交易所公告搜索。
 * 返回 { ok, keyword, count, items:[{market,title,stock_code,stock_name,publish_date,url,category}] }
 */
async function searchAnnouncements(keyword, max = 30) {
  const kw = String(keyword || '').trim();
  if (!kw) return { ok: false, error: '未提供搜索词', items: [] };
  // S3′ 步骤3：公告 key 追加「条数」，避免 15 条与 30 条互相撞键返回不同长度
  const key = 'ann:' + kw + ':' + max;
  const cached = _getCache(key);
  if (cached) return cached;
  const searchUrl = 'cnscraper://announcements?keyword=' + encodeURIComponent(kw) + '&max=' + Number(max);
  let r, ok = false, chars = 0;
  try {
    r = await _run(['announcements', '--keyword', kw, '--max', String(max)]);
    ok = !!(r && r.ok);
    chars = ok ? JSON.stringify(r).length : 0;
    return r;
  } finally {
    try { aiLog.logOutbound({ provider: 'cnscraper', endpoint: '交易所公告搜索', url: searchUrl, chars, ok }); } catch (e) {
      if (process.env.DEBUG_OUTBOUND) console.warn('[outbound] cnscraper 观测落盘失败：', e && e.message);
    }
    if (r && r.ok) _setCache(key, r, ANN_CACHE_TTL); // 失败不缓存，避免 30 分钟窗口内一直返回旧错误
  }
}

/**
 * 交易所公告·按股票代码兜底（东方财富 np-anotice）。
 * 深交所公告源（cn-financial-scraper 的 search_announcements）在本机常因接口 500/熔断失效，
 * 导致回购/分红/增持等公告一条都抓不到。此函数直接用东财接口按 6 位代码拉取近一年公告，
 * 作为公告源的可靠兜底。返回 { ok, keyword, count, items:[{title,date,stock_code,stock_name,url}] }
 */
async function searchAnnouncementsByCode(symbol, max = 30) {
  const code = String(symbol || '').replace(/^(SH|SZ|BJ)/i, '').replace(/\.(SS|SZ|BJ)$/i, '').trim();
  if (!/^\d{6}$/.test(code)) return { ok: false, error: '非A股代码', items: [] };
  // S3′ 步骤3：key 追加条数（n 由 max 夹取为 10~60，避免 20/30 条撞键）
  const n = Math.min(Math.max(max, 10), 60);
  const key = 'anncode:' + code + ':' + n;
  const cached = _getCache(key);
  if (cached) return cached;
  // 20260922i：东财 np-anotice 旧路径 /api/security/announcement 已失效（HTTP 200 空 body，count=0）。
  // 实际可用路径为 /api/security/ann，且必须带 ann_type=A&client_source=web&f_node=0&s_node=0，
  // 否则只返回全市场公告。响应体结构：resp.data.data.list[].{title,notice_date,eiTime,columns,...}。
  const url = `https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=${n}&page_index=1&ann_type=A&client_source=web&stock_list=${code}&f_node=0&s_node=0`;
  let r;
  try {
    const resp = await axios.get(url, {
      headers: { 'User-Agent': UA, 'Referer': 'https://data.eastmoney.com/' },
      timeout: 10000,
    });
    const list = resp.data?.data?.list || resp.data?.list || resp.data?.announcements || resp.data?.data || [];
    if (!Array.isArray(list) || !list.length) {
      r = { ok: true, keyword: code, count: 0, items: [] };
    } else {
      const start = new Date();
      start.setFullYear(start.getFullYear() - 1);
      const cutoff = localDate(start);
      const items = list
        .map(a => ({
          // 20260922i：东财 /ann 的 title 已是「公司名:标题」完整串，直接采用
          title: a.title || a.notice_title || a.title_ch || '',
          date: String(a.notice_date || a.ei_time || a.display_time || a.datetime || '').slice(0, 10),
          stock_code: code,
          stock_name: a.stock_name || (Array.isArray(a.codes) ? a.codes.join('') : '') || '',
          url: a.url || a.notice_url || '',
          category: a.columns || '',
          // [任务卡 #064-C] 透出 art_code 与交易所官方分类名，供公告事件解析（减持/质押）使用。
          // 旧实现把这两个字段丢掉了，只剩标题正则；官方分类（如「股东/实际控制人股份减持」）
          // 比标题措辞稳定得多，是识别「拟减持 / 减持进展 / 届满未减持」的主锚点。
          art_code: a.art_code || a.artCode || '',
          columnName: Array.isArray(a.columns) && a.columns[0]
            ? String(a.columns[0].column_name || '')
            : (typeof a.columns === 'string' ? a.columns : ''),
        }))
        .filter(a => a.title && a.date >= cutoff);
      r = { ok: true, keyword: code, count: items.length, items };
    }
  } catch (e) {
    r = { ok: false, error: (e && e.message ? String(e.message) : '东财公告请求失败').slice(0, 200), items: [] };
  }
  try {
    aiLog.logOutbound({
      provider: 'eastmoney',
      endpoint: '东财公告列表',
      url,
      chars: (r && r.ok) ? JSON.stringify(r).length : 0,
      ok: !!(r && r.ok),
    });
  } catch (e) {
    if (process.env.DEBUG_OUTBOUND) console.warn('[outbound] 东财公告观测落盘失败：', e && e.message);
  }
  if (r && r.ok) _setCache(key, r, ANN_CACHE_TTL); // 失败不缓存
  return r;
}

/**
 * 监管/政策资讯（宏观政策 + 财经要闻 + 公告）。
 * 返回 { ok, agency, count, items:[{title,url,source,date}] }
 */
async function getRegulatoryNews(agency = 'all', limit = 15) {
  const key = 'reg:' + agency + ':' + limit;
  const cached = _getCache(key);
  if (cached) return cached;
  const r = await _run(['regulatory', '--agency', agency, '--limit', String(limit)]);
  _setCache(key, r);
  return r;
}

/**
 * 货币政策/财经要闻摘要（LPR、公开市场、宏观资讯）。
 */
async function getMonetaryPolicy() {
  const key = 'mon';
  const cached = _getCache(key);
  if (cached) return cached;
  const r = await _run(['monetary']);
  _setCache(key, r);
  return r;
}

/**
 * 财政部《财政收支情况》公告解析（一般公共预算收入/支出）。
 * 经 cn-financial-scraper 检索最新公告 → 抓正文 → 正则解析。
 * 返回 { ok, date, source, title, url, revenue:{acc,yoy}, expenditure:{acc,yoy} }。
 * 任一外挂源失败返回 {ok:false}，绝不抛异常。
 */
async function getFiscalData() {
  const key = 'fiscal';
  const cached = _getCache(key);
  if (cached) return cached;
  const r = await _run(['fiscal', '--limit', '40']);
  _setCache(key, r);
  return r;
}

module.exports = {
  getGlobalSentiment,
  interpretReport,
  searchAnnouncements,
  searchAnnouncementsByCode,
  getRegulatoryNews,
  getMonetaryPolicy,
  getFiscalData,
};
