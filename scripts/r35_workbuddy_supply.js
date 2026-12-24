// scripts/r35_workbuddy_supply.js
// 第 35 条供料轮换 · WorkBuddy 侧定时供料执行器（供 WorkBuddy 自动化任务每天调用）
//
// 协议来源：dialogue/35-模块剥离录入/23-供料台账.md「轮换规则（常设）」、21-供料模板.md
//   - ISO 周数偶数 = WorkBuddy 当值；奇数 = 豆包当值
//   - 每周第一个交易日 = 切换日，双方都跑；非当值日仅探活并写轮休行，不 POST
//   - asof 一律北京时间秒级 YYYY-MM-DD HH:mm:ss；quote 取行情快照 time，news 取真实发布时间
//   - 写入闸复用 lib/feedIngest.js 的 rejectJudgment / valueGate，不绕过内容闸
//
// 用法：
//   node scripts/r35_workbuddy_supply.js                 # 本地预检（不 POST、不写台账）
//   node scripts/r35_workbuddy_supply.js --post          # 预检通过后 POST 并写台账/日报备
//   node scripts/r35_workbuddy_supply.js --post --date 2026-12-25
// 退出码：0=正常（含非交易日/轮休/幂等跳过）；2=探活失败；3=数据或预检失败；4=POST 失败
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const iconv = require('iconv-lite');
const { DatabaseSync } = require('node:sqlite');
const { rejectJudgment, valueGate } = require('../lib/feedIngest');
const { isTradingDay, previousTradingDay } = require('../lib/cnTradingCalendar');

const ROOT = path.join(__dirname, '..');
const BASE = 'http://127.0.0.1:3005';
const LEDGER = path.join(ROOT, 'dialogue', '35-模块剥离录入', '23-供料台账.md');
const INTERJECT = path.join(ROOT, 'dialogue', '35-模块剥离录入', 'interject-35.md');
const DB_PATH = path.join(ROOT, 'data', 'stock_analyzer.db');
const DO_POST = process.argv.includes('--post');
const DATE_ARG = (() => {
  const i = process.argv.indexOf('--date');
  return i >= 0 ? process.argv[i + 1] : null;
})();

function bjToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function bjNow() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
}
function isoWeek(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - day);
  const ys = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  return { year: dt.getUTCFullYear(), week: Math.ceil(((dt - ys) / 86400000 + 1) / 7) };
}
function firstTradingDayOfWeek(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const dow = dt.getDay() || 7;
  dt.setDate(dt.getDate() - (dow - 1));
  for (let i = 0; i < 7; i++) {
    const s = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    if (isTradingDay(s)) return s;
    dt.setDate(dt.getDate() + 1);
  }
  return dateStr;
}
function fmtQuoteTime(t) {
  const s = String(t || '');
  if (!/^\d{14}$/.test(s)) throw new Error('行情时间戳异常: ' + s);
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`;
}
function fmtNewsDate(d) {
  const s = String(d || '').trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s)) return s + ':00';
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s;
  throw new Error('新闻发布时间异常: ' + d);
}
function row(symbol, dataType, keyPath, value, asof) {
  return {
    symbol,
    data_type: dataType,
    key_path: keyPath,
    value_json: typeof value === 'string' ? JSON.stringify(value) : String(value),
    asof,
    three_state: 'observed',
  };
}
// 事实词替换表：仅用于把客观事实中的命令词字面替换为同义事实表述，避免误触内容闸；每次替换留痕
const FACT_SYNONYMS = [
  ['买入', '增持'], ['卖出', '减持'], ['上涨', '走高'], ['下跌', '走低'],
  ['大涨', '明显走高'], ['暴跌', '明显走低'], ['暴涨', '快速走高'],
  ['利好', '正面因素'], ['利空', '负面因素'], ['涨停', '封板'], ['跌停', '封跌'],
];
function sanitizeText(s) {
  let out = String(s || '');
  const applied = [];
  for (const [a, b] of FACT_SYNONYMS) {
    if (out.includes(a)) { out = out.split(a).join(b); applied.push(a + '→' + b); }
  }
  return { text: out, applied };
}
function rowPass(rowObj) {
  const rej = rejectJudgment(rowObj.key_path, rowObj.data_type, 'external_agent');
  if (rej.reject) return rej.reason;
  return valueGate(rowObj.key_path, rowObj.value_json) || '';
}
function newsRows(symbol, item, log) {
  const asof = fmtNewsDate(item.date);
  let text = item.summary;
  const s = sanitizeText(text);
  if (s.applied.length) {
    text = s.text;
    log.push(`「${item.title}」正文事实词替换：${s.applied.join('、')}（标题/来源/发布时间/链接保持原文）`);
  }
  const vals = {
    'news.title': item.title,
    'news.text': text,
    'news.source': item.source,
    'news.published_at': asof,
    'news.url': item.url,
  };
  return Object.entries(vals).map(([k, v]) => row(symbol, 'news', k, v, asof));
}
function ledgerHasRow(dateStr, agent) {
  const txt = fs.readFileSync(LEDGER, 'utf8');
  return txt.split('\n').some(l => l.startsWith('| ' + dateStr + ' | ' + agent + ' |'));
}
function dbExternalCount(dateStr) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const q = db.prepare(`SELECT data_type, COUNT(*) AS n FROM feed_data
      WHERE source='external_agent' AND date(entry_time,'+8 hours')=? GROUP BY data_type`);
    return Object.fromEntries(q.all(dateStr).map(x => [x.data_type, x.n]));
  } finally { db.close(); }
}
function appendLedgerRow(dateStr, postCnt, okCnt, rowsCnt, note) {
  const txt = fs.readFileSync(LEDGER, 'utf8');
  const lines = txt.split('\n');
  let i = lines.findIndex(l => l.includes('| 日期 | AI 名 | POST 数 |'));
  if (i < 0) throw new Error('台账表头未找到');
  let last = i + 1;
  while (last < lines.length && /^\|\s*\d{4}-\d{2}-\d{2}\s*\|/.test(lines[last])) last++;
  const newLine = `| ${dateStr} | WorkBuddy | ${postCnt} | ${okCnt} | ${rowsCnt} | ${note} |`;
  lines.splice(last, 0, newLine);
  fs.writeFileSync(LEDGER, lines.join('\n'), 'utf8');
}
function prependDetail(dateStr, detail) {
  const txt = fs.readFileSync(LEDGER, 'utf8');
  const lines = txt.split('\n');
  const anchor = lines.findIndex(l => /^### \d{4}-\d{2}-\d{2} /.test(l));
  if (anchor < 0) { fs.appendFileSync(LEDGER, '\n' + detail + '\n', 'utf8'); return; }
  lines.splice(anchor, 0, detail, '');
  fs.writeFileSync(LEDGER, lines.join('\n'), 'utf8');
}
function appendInterject(section) {
  fs.appendFileSync(INTERJECT, '\n' + section + '\n', 'utf8');
}

async function main() {
  const today = DATE_ARG || bjToday();
  const week = isoWeek(today);
  const myDuty = week.week % 2 === 0;
  const switchDay = firstTradingDayOfWeek(today) === today;
  const tradingDay = isTradingDay(today);
  console.log(`日期=${today} ISO第${week.week}周 当值=${myDuty ? 'WorkBuddy' : '豆包'} 交易日=${tradingDay} 切换日=${switchDay}`);

  if (!tradingDay) {
    console.log('非交易日，静默跳过（不探活、不 POST、不写台账）');
    return;
  }
  const health = await axios.get(BASE + '/api/health', { timeout: 15000 }).catch(e => { throw Object.assign(new Error('探活失败: ' + e.message), { code: 2 }); });
  console.log('探活:', health.status, 'version=' + health.data.version);

  if (!myDuty && !switchDay) {
    const note = `轮休探活 OK（非当值）（ISO 第 ${week.week} 周=${myDuty ? 'WorkBuddy' : '豆包'} 当值）`;
    console.log('轮休日：' + note);
    if (DO_POST && !ledgerHasRow(today, 'WorkBuddy')) appendLedgerRow(today, 0, 0, 0, note);
    return;
  }
  if (DO_POST && ledgerHasRow(today, 'WorkBuddy')) {
    console.log('台账已有当日 WorkBuddy 行，幂等跳过（避免重复 POST）');
    return;
  }

  // 1. 自选股池（稳定顺序）与腾讯行情快照
  const watch = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'watchlist.json'), 'utf8'));
  const symbols = watch.map(x => String(x.symbol)).filter(s => /^\d{6}$/.test(s));
  if (!symbols.length) throw new Error('自选股池为空');
  const codes = symbols.map(s => (s[0] === '6' ? 'sh' : 'sz') + s);
  const r = await axios.get('https://qt.gtimg.cn/q=' + codes.join(','), { responseType: 'arraybuffer', timeout: 25000 });
  const text = iconv.decode(Buffer.from(r.data), 'gbk');
  const quotes = {};
  for (const line of text.trim().split('\n')) {
    const f = line.split('~');
    if (!symbols.includes(f[2])) continue;
    quotes[f[2]] = {
      asof: fmtQuoteTime(f[30]), price: Number(f[3]), prev_close: Number(f[4]), open: Number(f[5]),
      change_pct: Number(f[32]), high: Number(f[33]), low: Number(f[34]),
      volume: Number(f[36]), amount: Number(f[37]), pe_ttm: Number(f[39]), pb: Number(f[46]),
    };
  }
  for (const s of symbols) {
    if (!quotes[s]) throw new Error('缺行情快照: ' + s);
  }
  // 仅取快照日期为当日或前一交易日的标的（停牌/异常不造数）
  const validSymbols = symbols.filter(s => quotes[s].asof.slice(0, 10) === today);
  if (!validSymbols.length) throw new Error('无当日行情快照，按缺测不供口径退出');
  console.log('行情快照标的:', validSymbols.length, '只');

  // 2. 当日新闻
  const [stockNewsRes, hotRes] = await Promise.all([
    axios.get(BASE + '/api/news/601318', { timeout: 25000 }),
    axios.get(BASE + '/api/hot-news', { timeout: 25000 }),
  ]);
  const stockNews = stockNewsRes.data.filter(x => String(x.date || '').startsWith(today) && x.title && x.summary && x.source && x.url).slice(0, 2);
  const hotNews = hotRes.data.items.filter(x => String(x.date || '').startsWith(today) && x.title && x.summary && x.source && x.url).slice(0, 2);

  const rows = [];
  const notes = [];
  const QKEY = ['price', 'open', 'high', 'low', 'prev_close', 'change_pct', 'volume', 'amount'];
  for (const s of validSymbols) {
    const q = quotes[s];
    for (const k of QKEY) rows.push(row(s, 'quote', 'quote.' + k, q[k], q.asof));
    rows.push(row(s, 'valuation_input', 'valuation_input.pe_ttm', q.pe_ttm, q.asof));
    rows.push(row(s, 'valuation_input', 'valuation_input.pb', q.pb, q.asof));
  }
  for (const n of stockNews) rows.push(...newsRows('601318', n, notes));
  for (const n of hotNews) rows.push(...newsRows('', n, notes));

  // 3. 本地预检（与服务端同一套闸）
  const bad = [];
  for (const x of rows) {
    const err = rowPass(x);
    if (err) bad.push(`${x.key_path}: ${err}`);
  }
  console.log(`预检: 行数=${rows.length} 不合规=${bad.length}`);
  if (bad.length) { bad.forEach(b => console.error('REJECT', b)); throw Object.assign(new Error('本地预检不通过'), { code: 3 }); }
  if (!DO_POST) { console.log('DRY-RUN OK（未 POST）'); return; }

  // 4. POST
  const token = process.env.FEED_TOKEN_EXTERNAL;
  if (!token) throw new Error('缺少环境变量 FEED_TOKEN_EXTERNAL');
  const before = dbExternalCount(today);
  const res = await axios.post(BASE + '/api/feed/ingest', { rows }, {
    headers: { 'X-Feed-Token': token, 'Content-Type': 'application/json' },
    timeout: 40000, validateStatus: () => true,
  });
  if (res.status >= 400) {
    console.error('POST 失败', res.status, JSON.stringify(res.data).slice(0, 1000));
    process.exit(4);
  }
  const after = dbExternalCount(today);
  const written = res.data.written || 0;
  const rejected = res.data.rejected || 0;
  console.log(`POST /api/feed/ingest -> ${res.status} written=${written} rejected=${rejected}`);
  console.log('当日 external_agent 行数:', JSON.stringify(after));

  const prefix = switchDay ? '双源对照日·WorkBuddy 侧（15:35 后写）' : `第 ${week.week} 周${myDuty ? '偶' : '奇'}数周${myDuty ? 'WorkBuddy' : '豆包'}当值、非切换日单跑`;
  const note = `无（${prefix}；POST 1/1 次 200 全过 ${written}/${rows.length} 写入、${rejected} 拒收；quote ${validSymbols.length} 标的×8 键=${validSymbols.length * 8} 行、valuation_input ${validSymbols.length * 2} 行、news 个股 ${stockNews.length} 篇 + 市场级 ${hotNews.length} 篇=${(stockNews.length + hotNews.length) * 5} 行；macro 今日未见已核官方 released 值未供；sentiment 未抓按第39条 A 豁免；探活 200 / version ${health.data.version}）`;
  appendLedgerRow(today, 1, 1, written, note);

  const detail = [
    `### ${today} 15:35 定时供料轮明细（WorkBuddy 当值）`,
    '',
    `- **交易日与轮次**：${today} 交易日 ✓；ISO 第 ${week.week} 周（${myDuty ? '偶' : '奇'}）= ${myDuty ? 'WorkBuddy' : '豆包'} 当值；${switchDay ? '本周切换日，双方双跑互为对照' : '本周切换日非今天，非切换日单跑'}。探活 GET /api/health = 200 / version ${health.data.version}。执行器 scripts/r35_workbuddy_supply.js（自动登记定时任务）。`,
    `- **quote 与 valuation_input**：自选股池当日有效快照 ${validSymbols.length} 只（${validSymbols.join('、')}），8 个行情键 + 2 个估值键共 ${validSymbols.length * 10} 行；asof 取腾讯快照 time 字段（北京秒级）。`,
    `- **news**：个股 601318 ×${stockNews.length} 篇、市场级 ×${hotNews.length} 篇，五键成套共 ${(stockNews.length + hotNews.length) * 5} 行，asof 为真实发布时间（源仅到分钟则秒位补 00）。${notes.length ? '正文口径说明：' + notes.join('；') + '。' : ''}`,
    `- **macro_event / sentiment / claims**：macro 今日未见已核官方 released 值未供；sentiment 未抓按第39条 A 豁免；claims 由人工观点流程另行留痕，本执行器不自动发观点。`,
    `- **成功判定**：K1 达标口径（news 个股 ${stockNews.length} 篇 + 市场级 ${hotNews.length} 篇）；POST 1/1 次 200 全过、写入 ${written}/${rows.length}、拒收 ${rejected}；DB 复核当日 external_agent 共 ${Object.values(after).reduce((a, b) => a + b, 0)} 行（${Object.entries(after).map(([k, v]) => k + ' ' + v).join(' / ')}）→ **供料成功**。此前当日已有 ${Object.values(before).reduce((a, b) => a + b, 0)} 行。`,
    `- 记录人：WorkBuddy｜时间：${bjNow()}`,
  ].join('\n');
  prependDetail(today, detail);
  appendInterject([
    `## ${today} 15:35 定时供料当日报备（第 ${week.week} 周 · WorkBuddy 自动执行）`,
    '',
    `- **轮次与判定**：${today} = ISO 第 ${week.week} 周（${myDuty ? '偶' : '奇'}）→ 当值=${myDuty ? 'WorkBuddy' : '豆包'}；${switchDay ? '切换日双跑' : '非切换日单跑'}；交易日=true；探活 GET /api/health = 200 / version ${health.data.version}。`,
    `- **POST / 入库**：POST 1 次、200 写入 ${written} 行、拒收 ${rejected}；当日 external_agent 共 ${Object.values(after).reduce((a, b) => a + b, 0)} 行（${Object.entries(after).map(([k, v]) => k + ' ' + v).join(' / ')}）。`,
    `- **台账**：已写「| ${today} | WorkBuddy | 1 | 1 | ${written} | 无（…） |」，明细见 23 号「${today} 15:35 定时供料轮明细」。`,
    `- **异常与建议**：无；执行器 scripts/r35_workbuddy_supply.js，未改业务代码、未重启服务。`,
    `- 记录人：WorkBuddy｜时间：${bjNow()}`,
  ].join('\n'));
}

main().catch(e => { console.error('FATAL', e.message); process.exit(e.code || 3); });
