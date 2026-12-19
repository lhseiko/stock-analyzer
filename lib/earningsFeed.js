/**
 * lib/earningsFeed.js —— 财报解读「外部供料」只读读取与校验（第 103 条）
 * ---------------------------------------------------------------------------
 * 唯一事实源：data/feed/earnings/<6位代码>.json（schemaVersion = earnings-feed-1）。
 * 本模块零网络、零模型、零项目配置：只做文件读取 + 白名单字段校验 + 归一化。
 * 任何校验失败返回结构化 problems（闭集错误码），不抛异常、不泄露绝对路径。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { localDate } = require('./localDate');

const EARNINGS_FEED_SCHEMA_VERSION = 'earnings-feed-1';
const FEED_DIR = path.join(__dirname, '..', 'data', 'feed', 'earnings');
const MAX_FEED_BYTES = 256 * 1024;
const MAX_AGE_DAYS = 7;
const SUMMARY_MIN_CHARS = 50;
const SUMMARY_MAX_CHARS = 4000;
const SUMMARY_DIGEST_MAX_CHARS = 900;

const ALLOWED_TOP_FIELDS = new Set([
  'schemaVersion', 'symbol', 'stockName', 'reportPeriod', 'asOf', 'supplier',
  'source', 'signal', 'verdict', 'summary', 'sources', 'note',
]);
const REQUIRED_TOP_FIELDS = [
  'schemaVersion', 'symbol', 'stockName', 'reportPeriod', 'asOf', 'supplier',
  'source', 'signal', 'verdict', 'summary', 'sources',
];
const ALLOWED_SOURCE_FIELDS = new Set(['title', 'url', 'date']);
const ALLOWED_SOURCES = new Set(['ai_search', 'manual', 'provider']);

// 控制字符（允许 \t \n \r）；HTML 标签（任意开/闭标签、注释片段）
const RE_CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const RE_HTML_TAG = /<\/?[a-zA-Z][^>]*>|<!--/;
const RE_DATE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeEarningsSymbol(symbol) {
  if (symbol === null || symbol === undefined) return null;
  const s = String(symbol).trim();
  const m = s.match(/^(?:(?:sh|sz|bj))?(\d{6})$/i);
  return m ? m[1] : null;
}

function _isValidDateStr(s) {
  if (typeof s !== 'string' || !RE_DATE.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  if (isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === s;
}

function _dayGap(fromStr, now) {
  if (!_isValidDateStr(fromStr)) return null;
  const today = localDate(now || new Date());
  if (!_isValidDateStr(today)) return null;
  return Math.round((Date.parse(today + 'T00:00:00Z') - Date.parse(fromStr + 'T00:00:00Z')) / 86400000);
}

function normalizeReportPeriod(input) {
  if (input === null || input === undefined) return null;
  const raw = String(input).trim();
  if (!raw) return null;
  const compact = raw.replace(/\s+/g, '');
  const ym = compact.match(/^(\d{4})年?(.*)$/);
  if (!ym) return raw;
  const y = ym[1];
  const tail = ym[2];
  if (/^一季报|^第一季度报告|^第一季度|^一季/.test(tail)) return `${y}年一季报`;
  if (/^半年度报告|^半年报|^中期报告|^中报/.test(tail)) return `${y}年中报`;
  if (/^三季报|^第三季度报告|^第三季度|^三季/.test(tail)) return `${y}年三季报`;
  if (/^年报|^年度报告/.test(tail)) return `${y}年年报`;
  return raw;
}

function buildSummaryDigest(text, maxChars) {
  const cap = (maxChars && maxChars > 0) ? maxChars : SUMMARY_DIGEST_MAX_CHARS;
  const src = String(text == null ? '' : text).trim();
  if (!src || src.length <= cap) return src;
  const MARK = '（已截断）';
  const budget = cap - MARK.length;
  if (budget <= 0) return MARK.slice(0, cap);
  const head = src.slice(0, budget);
  const lastNl = head.lastIndexOf('\n');
  // 仅认「句末/换行」边界（与旧 _buildSummaryDigest 口径一致）
  const lastStop = Math.max(head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'));
  const boundary = Math.max(lastNl, lastStop >= 0 ? lastStop + 1 : -1);
  const cutAt = boundary >= budget * 0.6 ? boundary : budget;
  return head.slice(0, cutAt).trimEnd() + MARK;
}

function _push(problems, code, field, message) {
  problems.push({ code, field, message });
}

function _isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 校验并归一化一条 feed 对象（纯函数，可注入 now / ingestedAt）。
 * @returns {{ok:boolean, feed:object|null, problems:Array<{code,field,message}>}}
 */
function validateEarningsFeed(raw, opts = {}) {
  const now = opts.now || new Date();
  const bare = normalizeEarningsSymbol(opts.symbol);
  const problems = [];

  if (!_isPlainObject(raw)) {
    _push(problems, 'bad-schema', '', '供料文件顶层必须是 JSON 对象');
    return { ok: false, feed: null, problems };
  }

  const keys = Object.keys(raw);
  for (const k of keys) {
    if (!ALLOWED_TOP_FIELDS.has(k)) _push(problems, 'unknown-field', k, '不允许的顶层字段：' + k);
  }
  for (const k of REQUIRED_TOP_FIELDS) {
    if (!(k in raw) || raw[k] === null || raw[k] === undefined) _push(problems, 'bad-schema', k, '缺少必填字段：' + k);
  }

  if (raw.schemaVersion !== EARNINGS_FEED_SCHEMA_VERSION) {
    _push(problems, 'bad-schema', 'schemaVersion', 'schemaVersion 必须为 ' + EARNINGS_FEED_SCHEMA_VERSION);
  }

  if (bare && raw.symbol !== bare) {
    _push(problems, 'symbol-mismatch', 'symbol', '供料内 symbol 与文件名/请求代码不一致');
  }

  const stockName = typeof raw.stockName === 'string' ? raw.stockName.trim() : '';
  if (!stockName || stockName.length < 1 || stockName.length > 30 || RE_CTRL.test(stockName)) {
    _push(problems, 'bad-field', 'stockName', 'stockName 须为 1–30 字纯文本');
  }

  const reportPeriodRaw = typeof raw.reportPeriod === 'string' ? raw.reportPeriod.trim() : '';
  if (!reportPeriodRaw || reportPeriodRaw.length < 1 || reportPeriodRaw.length > 30 || RE_CTRL.test(reportPeriodRaw)) {
    _push(problems, 'bad-field', 'reportPeriod', 'reportPeriod 须为 1–30 字纯文本');
  }

  if (typeof raw.asOf !== 'string' || !_isValidDateStr(raw.asOf)) {
    _push(problems, 'bad-asof', 'asOf', 'asOf 须为真实存在的 YYYY-MM-DD 日期');
  } else if (raw.asOf > localDate(now)) {
    _push(problems, 'bad-asof', 'asOf', 'asOf 不能晚于北京时间今天');
  }

  const supplier = typeof raw.supplier === 'string' ? raw.supplier.trim() : '';
  if (!supplier || supplier.length < 1 || supplier.length > 30 || RE_CTRL.test(supplier)) {
    _push(problems, 'bad-field', 'supplier', 'supplier 须为 1–30 字纯文本');
  }

  if (typeof raw.source !== 'string' || !ALLOWED_SOURCES.has(raw.source)) {
    _push(problems, 'bad-field', 'source', 'source 须为 ai_search / manual / provider 之一');
  }

  if (typeof raw.signal !== 'number' || !Number.isInteger(raw.signal) || raw.signal < -3 || raw.signal > 3) {
    _push(problems, 'bad-signal', 'signal', 'signal 须为 -3..+3 的整数');
  }

  const verdict = typeof raw.verdict === 'string' ? raw.verdict.trim() : '';
  if (!verdict || verdict.length < 1 || verdict.length > 300 || RE_CTRL.test(verdict) || RE_HTML_TAG.test(verdict)) {
    _push(problems, 'bad-field', 'verdict', 'verdict 须为 1–300 字纯文本，且不含 HTML 标签');
  }

  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  if (!summary || summary.length < SUMMARY_MIN_CHARS || summary.length > SUMMARY_MAX_CHARS) {
    _push(problems, 'bad-summary', 'summary', 'summary 须为 ' + SUMMARY_MIN_CHARS + '–' + SUMMARY_MAX_CHARS + ' 字纯文本');
  } else if (RE_CTRL.test(summary) || RE_HTML_TAG.test(summary)) {
    _push(problems, 'bad-summary', 'summary', 'summary 不得包含控制字符或 HTML 标签');
  }

  let sources = [];
  if (!Array.isArray(raw.sources) || raw.sources.length < 1 || raw.sources.length > 12) {
    _push(problems, 'bad-sources', 'sources', 'sources 须为 1–12 条数组');
  } else {
    for (let i = 0; i < raw.sources.length; i++) {
      const s = raw.sources[i];
      if (!_isPlainObject(s)) {
        _push(problems, 'bad-sources', 'sources[' + i + ']', '来源条目须为对象');
        continue;
      }
      for (const k of Object.keys(s)) {
        if (!ALLOWED_SOURCE_FIELDS.has(k)) _push(problems, 'bad-sources', 'sources[' + i + '].' + k, '来源条目含不允许的字段：' + k);
      }
      const title = typeof s.title === 'string' ? s.title.trim() : '';
      const url = typeof s.url === 'string' ? s.url.trim() : '';
      if (!title || title.length > 150 || RE_CTRL.test(title)) {
        _push(problems, 'bad-sources', 'sources[' + i + '].title', '来源标题须为 1–150 字纯文本');
      }
      if (!url || url.length > 300 || !/^https?:\/\/[^\s]+$/i.test(url) || RE_CTRL.test(url)) {
        _push(problems, 'bad-sources', 'sources[' + i + '].url', '来源链接须为 http/https 且不超过 300 字');
      }
      if (s.date !== undefined && s.date !== null && s.date !== '') {
        if (!_isValidDateStr(s.date)) {
          _push(problems, 'bad-sources', 'sources[' + i + '].date', '来源日期须为 YYYY-MM-DD');
        }
      }
      if (title && url) sources.push({ title, url, date: (s.date && _isValidDateStr(s.date)) ? s.date : '' });
    }
  }

  let note = '';
  if (raw.note !== undefined && raw.note !== null) {
    if (typeof raw.note !== 'string' || raw.note.length > 2000 || RE_CTRL.test(raw.note)) {
      _push(problems, 'bad-field', 'note', 'note 须为不超过 2000 字的纯文本');
    } else {
      note = raw.note.trim();
    }
  }

  if (problems.length) return { ok: false, feed: null, problems };

  const ageDays = _dayGap(raw.asOf, now);
  const normalizedPeriod = normalizeReportPeriod(reportPeriodRaw) || reportPeriodRaw;
  const feed = {
    schemaVersion: EARNINGS_FEED_SCHEMA_VERSION,
    symbol: bare,
    stockName,
    reportPeriod: normalizedPeriod,
    asOf: raw.asOf,
    date: raw.asOf,
    supplier,
    source: raw.source,
    feedSource: raw.source,
    feedSchemaVersion: EARNINGS_FEED_SCHEMA_VERSION,
    signal: raw.signal,
    earningsSignal: raw.signal / 3,
    verdict,
    summary,
    summaryDigest: buildSummaryDigest(summary),
    sources,
    note,
    mode: 'external_feed',
    localDataUsed: false,
    ingestedAt: opts.ingestedAt || '',
    expired: ageDays != null ? ageDays > MAX_AGE_DAYS : true,
    ageDays: ageDays != null ? ageDays : null,
  };
  return { ok: true, feed, problems: [] };
}

/**
 * 读取并校验外部供料（无抛异常；不泄露绝对路径）。
 * @returns {{ok:boolean, feed:object|null, problems:Array<{code,field,message}>, symbol:string|null}}
 */
function readEarningsFeedDetailed(symbol, opts = {}) {
  const bare = normalizeEarningsSymbol(symbol);
  if (!bare) {
    return { ok: false, feed: null, problems: [{ code: 'bad-symbol', field: 'symbol', message: '股票代码须为 6 位数字（可带 sh/sz/bj 前缀）' }], symbol: null };
  }
  const dir = opts.dir || FEED_DIR;
  const file = path.join(dir, bare + '.json');
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return { ok: false, feed: null, problems: [{ code: 'file-missing', field: 'file', message: '未找到该标的的外部供料文件' }], symbol: bare };
    }
    return { ok: false, feed: null, problems: [{ code: 'read-error', field: 'file', message: '读取供料文件失败' }], symbol: bare };
  }
  if (!st.isFile()) {
    return { ok: false, feed: null, problems: [{ code: 'read-error', field: 'file', message: '供料路径不是普通文件' }], symbol: bare };
  }
  if (st.size > MAX_FEED_BYTES) {
    return { ok: false, feed: null, problems: [{ code: 'too-large', field: 'file', message: '供料文件超过 256KB 上限' }], symbol: bare };
  }
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { ok: false, feed: null, problems: [{ code: 'read-error', field: 'file', message: '读取供料文件失败' }], symbol: bare };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, feed: null, problems: [{ code: 'bad-json', field: 'file', message: '供料文件不是合法 JSON' }], symbol: bare };
  }
  const v = validateEarningsFeed(raw, { symbol: bare, now: opts.now || new Date(), ingestedAt: st.mtime.toISOString() });
  return { ok: v.ok, feed: v.feed, problems: v.problems, symbol: bare };
}

function readEarningsFeed(symbol, opts = {}) {
  const d = readEarningsFeedDetailed(symbol, opts);
  return d.ok ? d.feed : null;
}

module.exports = {
  EARNINGS_FEED_SCHEMA_VERSION,
  FEED_DIR,
  MAX_FEED_BYTES,
  MAX_AGE_DAYS,
  SUMMARY_MIN_CHARS,
  SUMMARY_MAX_CHARS,
  normalizeEarningsSymbol,
  normalizeReportPeriod,
  buildSummaryDigest,
  validateEarningsFeed,
  readEarningsFeedDetailed,
  readEarningsFeed,
};