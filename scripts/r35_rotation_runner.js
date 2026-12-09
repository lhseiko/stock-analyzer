// scripts/r35_rotation_runner.js — 第 35 条供料轮换协议执行器（23 号「轮换规则（常设）」）
//
// 协议（2026-12-09 12:20 用户裁定钉死）：
//   - ISO 周数偶数 = WorkBuddy 当值；奇数 = 豆包当值
//   - 每周第一个交易日 = 切换日，双方都跑（双源对照），台账标注「双源对照日」
//   - 非当值日：只探活 GET /api/health + 台账写「<日期> | <AI 名> | 轮休探活 OK」，不 POST
//   - 当值连续 2 日失败 → 用户裁定临时换班
//   - 留痕钉死格式：日期 | AI 名 | POST 数 | 2xx 数 | 新增行数 | 失败原因
//
// 用法：
//   node scripts\r35_rotation_runner.js                   # 计划+探活；轮休日自动写台账
//   node scripts\r35_rotation_runner.js --record --post 3 --ok 3 --rows 9 --fail ""   # 当值日供料完成后写台账
//   node scripts\r35_rotation_runner.js --json            # 只输出机器可读结果（供定时任务解析）
//
// 退出码：0=正常；2=探活失败（服务不可达，需人工/换班裁定）
const path = require('path');
const fs = require('fs');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const LEDGER = path.join(ROOT, 'dialogue', '35-模块剥离录入', '23-供料台账.md');
const SERVER_LOG = path.join(ROOT, 'logs', 'server.log');
const ME = '豆包';
const OTHER = 'WorkBuddy';
const PORT = process.env.PORT || 3005;

function pad(n) { return String(n).padStart(2, '0'); }
function fmtDate(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }

// ISO 8601 周数（周一为周首）
function isoWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return { week: Math.ceil(((d - yearStart) / 86400000 + 1) / 7), year: d.getUTCFullYear() };
}

function mondayOf(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = d.getDay() || 7;
  d.setDate(d.getDate() - (day - 1));
  return d;
}

function isTradingDay(dateStr) {
  try { return require(path.join(ROOT, 'lib', 'cnTradingCalendar')).isTradingDay(dateStr); } catch (e) {
    const dow = new Date(dateStr + 'T00:00:00').getDay();
    return dow >= 1 && dow <= 5;
  }
}

function firstTradingDayOfWeek(date) {
  const monday = mondayOf(date);
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday);
    d.setDate(d.getDate() + i);
    const s = fmtDate(d);
    if (isTradingDay(s)) return s;
  }
  return null;
}

function health() {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: Number(PORT), path: '/api/health', method: 'GET', timeout: 5000 }, (res) => {
      res.resume();
      resolve({ ok: res.statusCode === 200, code: res.statusCode });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, code: 0, reason: 'timeout' }); });
    req.on('error', (e) => resolve({ ok: false, code: 0, reason: e.code || e.message }));
    req.end();
  });
}

function switchBackCountToday() {
  try {
    const today = fmtDate(new Date());
    const lines = fs.readFileSync(SERVER_LOG, 'utf8').split(/\r?\n/);
    let n = 0;
    for (const l of lines) {
      if (l.includes('[feedFallback][switch-back]') && l.includes(today)) n++;
    }
    return n;
  } catch (e) { return -1; }
}

const SECTION = '### 逐日留痕（轮换协议自动行）';
const HEADER = `| 日期 | AI 名 | POST 数 | 2xx 数 | 新增行数 | 失败原因 |
| --- | --- | --- | --- | --- | --- |`;

// 只维护一张表：首次写入建块，之后插到该表最后一行之后；同一天同一 AI 不重复写
function appendLedger(row) {
  let text = '';
  try { text = fs.readFileSync(LEDGER, 'utf8'); } catch (e) { text = ''; }
  const lines = text.split(/\r?\n/);
  const start = lines.lastIndexOf(SECTION);
  if (start === -1) {
    const block = `${SECTION}\n\n${HEADER}\n${row}\n`;
    fs.appendFileSync(LEDGER, (text.endsWith('\n') ? '\n' : '\n\n') + block, 'utf8');
    return { ok: true, action: 'create_block' };
  }
  // 找到该表最后一条数据行（跳过表头与分隔行）
  let lastRow = -1;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l) { if (lastRow > -1) break; continue; }
    if (l.startsWith('|')) { lastRow = i; continue; }
    if (lastRow > -1) break;
  }
  const key = row.split('|').slice(1, 3).join('|');       // 日期 | AI 名
  const dup = lines.some((l) => l.trim().startsWith('|') && l.split('|').slice(1, 3).join('|') === key);
  if (key && dup) return { ok: true, action: 'skip_duplicate' };
  if (lastRow === -1) {
    fs.appendFileSync(LEDGER, '\n' + HEADER + '\n' + row + '\n', 'utf8');
    return { ok: true, action: 'create_table' };
  }
  lines.splice(lastRow + 1, 0, row);
  fs.writeFileSync(LEDGER, lines.join('\n'), 'utf8');
  return { ok: true, action: 'insert_row' };
}

function args() {
  const a = process.argv.slice(2);
  const out = { json: a.includes('--json'), record: a.includes('--record') };
  const pick = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  out.post = pick('--post'); out.ok = pick('--ok'); out.rows = pick('--rows'); out.fail = pick('--fail');
  return out;
}

(async () => {
  const now = new Date();
  const today = fmtDate(now);
  const { week } = isoWeek(now);
  const myDuty = week % 2 === 1;
  const dutyName = myDuty ? ME : OTHER;
  const firstTD = firstTradingDayOfWeek(now);
  const isSwitchDay = firstTD === today;
  const trading = isTradingDay(today);
  const a = args();
  const h = await health();
  const sb = switchBackCountToday();

  const state = {
    date: today,
    isoWeek: week,
    duty: dutyName,
    myDuty,
    isSwitchDay,
    switchDayOfWeek: firstTD,
    tradingDay: trading,
    health: h.ok,
    healthCode: h.code,
    switchBackToday: sb,
    mode: !trading ? 'non_trading' : (myDuty || isSwitchDay ? 'supply' : 'rest_probe'),
  };

  if (a.record) {
    const row = `| ${today} | ${ME} | ${a.post || 0} | ${a.ok || 0} | ${a.rows || 0} | ${a.fail || '—'} |`;
    if (trading) {
      const res = appendLedger(row);
      state.recorded = res.action === 'skip_duplicate' ? '同日已有行，跳过重复写' : row.trim();
    } else {
      state.recorded = '非交易日不写台账';
    }
  } else if (state.mode === 'rest_probe' && trading) {
    const healthNote = h.ok ? '轮休探活 OK' : `轮休探活失败（health=${h.code}）`;
    const fail = h.ok ? '轮休探活 OK（非当值）' : healthNote;
    const res = appendLedger(`| ${today} | ${ME} | 0 | 0 | 0 | ${fail} |`);
    state.recorded = res.action === 'skip_duplicate'
      ? '今日轮休探活行已存在（跳过重复写）'
      : `${fail}（ISO 第 ${week} 周=${dutyName} 当值）`;
  }

  if (a.json) {
    console.log(JSON.stringify(state));
  } else {
    console.log(`[rotation] 日期=${today} ISO 第 ${week} 周 → 当值=${dutyName}${myDuty ? '（豆包）' : ''}`);
    console.log(`[rotation] 本周切换日=${firstTD || '无'}${isSwitchDay ? ' ← 今天就是切换日（双跑对照）' : ''}`);
    console.log(`[rotation] 交易日=${trading} 服务探活=${h.ok ? 'OK' : '失败(' + h.code + ')'} 今日 switch-back=${sb}`);
    console.log(`[rotation] 模式=${state.mode}${state.recorded ? '｜台账：' + state.recorded : ''}`);
    if (state.mode === 'supply') {
      console.log('[rotation] 下一步：按 21-供料模板.md 供料并 POST；完成后跑 --record --post N --ok M --rows K 写台账');
      if (isSwitchDay) console.log('[rotation] 今天是切换日：本方可照常供料，另一方也会跑，差异按 22 号 C 系列核对；台账失败原因栏标注「双源对照日」');
    }
    if (!h.ok) console.log('[rotation] 警告：服务不可达，探活失败应先处理（不可 POST 到无监听端口）');
  }
  process.exit(h.ok || !trading ? 0 : 2);
})();
