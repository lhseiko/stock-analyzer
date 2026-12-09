'use strict';
/**
 * 申万二级行业「成分股名单」取数出口（第32条 S4）
 * ------------------------------------------------------------------
 * 背景：行业景气度（industryProsperity）要的是「这个二级行业里有哪些股票」，
 * 东财板块成分接口（push2delay clist fs=b:BKxxx / slist/get / RPT_BOARD_CONSTITUENT）
 * 在本机全部不通或返空；新浪节点是证监会大类口径（医药制造业 328 只），与申万二级
 * （医疗服务 51 只）不是一套。故新增本模块，走「申万二级官方分类」的第三方镜像：
 *   - 清单：legulegu.com/stockdata/sw-industry-overview/items?level=2（异步接口，131 个二级行业）
 *   - 成分：index-composition?industryCode=<二级码>（akshare sw_index_third_cons 同端点）
 * 抓取交给 scripts/sw_constituents.py（已有 python+akshare+lxml 环境，和 ths_sector_summary.py 同一套路），
 * Node 侧只做：跑脚本、当日落盘、名称规范化、按名取成员。
 *
 * 纪律（对应 07 §四 风险）：
 *   1. 源是第三方镜像、非申万官网 → 每交易日落一份 data/sw_constituents/{date}.json，不覆盖历史；
 *   2. 行数必须等于官方成份个数（count）→ 不等即判 mismatch，调用方按「不可用」处理，不塞假数据；
 *   3. 脚本失败/站点改版 → 返回 ok:false + reason，由调用方写 gap，不静默。
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data', 'sw_constituents');
const SCRIPT = path.join(ROOT, 'scripts', 'sw_constituents.py');
const STALE_MAX_DAYS = 7;          // 找不到当日文件时，允许沿用的历史文件上限
const SCRIPT_TIMEOUT_MS = 180000;  // 131 个行业 × 限速 3 并发，实测 ~25s；给足冗余

let _mem = { date: '', index: null };

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function fileOf(date) { return path.join(DATA_DIR, `${date}.json`); }

/**
 * 名称规范化：工作台用「白酒」「医疗服务」，官方清单里有「白酒Ⅱ」「保险Ⅱ」等带罗马数字后缀的写法。
 * 只做确定性的后缀剥离（Ⅱ/Ⅲ/Ⅱ/Ⅲ 与英文 II/III），不做模糊匹配——对不上就走 gap，绝不猜码。
 */
function normalizeIndustryName(name) {
  let s = String(name || '').trim();
  s = s.replace(/[（(].*?[)）]/g, '');           // 去掉「(11)」这类括号注记
  s = s.replace(/\s+/g, '');
  s = s.replace(/(Ⅱ|Ⅲ|Ⅰ|II|III|I)$/g, '');      // 罗马数字层级后缀
  return s.trim();
}

/** 读一份已落盘文件 → { ok, date, fetchedAt, map } */
function readFile(date) {
  const p = fileOf(date);
  if (!fs.existsSync(p)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const map = new Map();
    for (const it of (raw.industries || [])) {
      const key = normalizeIndustryName(it.name);
      if (!key) continue;
      map.set(key, it);
    }
    return { ok: true, date, fetchedAt: raw.fetchedAt || '', source: raw.source || '', industryCount: map.size, map, failed: raw.failed || [] };
  } catch (e) {
    return { ok: false, date, reason: '解析落盘文件失败：' + e.message, map: new Map() };
  }
}

/** 最近一份可用落盘文件（当日优先，其次 ≤STALE_MAX_DAYS 天） */
function findLatestFile(maxAgeDays = STALE_MAX_DAYS) {
  if (!fs.existsSync(DATA_DIR)) return null;
  const files = fs.readdirSync(DATA_DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f));
  if (!files.length) return null;
  files.sort();
  const today = todayStr();
  const newest = files[files.length - 1].replace('.json', '');
  const ageMs = new Date(today + 'T00:00:00Z') - new Date(newest + 'T00:00:00Z');
  const ageDays = Math.round(ageMs / 86400000);
  if (ageDays > maxAgeDays) return null;
  return newest;
}

/** 跑 python 脚本：'index' 只刷清单；'members' 抓单个行业成分并合并进当日文件 */
async function runScript(mode, opts = {}) {
  const py = await require('./stockData').findPythonForScript();
  if (!py) return { ok: false, reason: '未找到 Python 解释器（scripts/sw_constituents.py 无法运行）' };
  const date = todayStr();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const out = fileOf(date);
  const args = [SCRIPT, '--out', out];
  if (mode === 'index') args.push('--index-only');
  else {
    if (!opts.code) return { ok: false, reason: '缺行业代码' };
    args.push('--only', opts.code, '--merge-into', out);
  }
  try {
    const t0 = Date.now();
    const { stdout } = await execFileAsync(py, args, {
      encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: SCRIPT_TIMEOUT_MS, windowsHide: true,
    });
    const summary = JSON.parse((stdout || '').trim().split('\n').pop() || '{}');
    console.log(`[swConstituents] ${mode} 抓取完成 ${Date.now() - t0}ms industries=${summary.industryCount} filled=${summary.membersFilled} failed=${summary.failed}`);
    if (summary.mismatch && summary.mismatch.length) {
      console.warn('[swConstituents] 行数与官方不一致：', JSON.stringify(summary.mismatch).slice(0, 200));
    }
    return { ok: true, date, summary };
  } catch (e) {
    return { ok: false, reason: '脚本执行失败：' + (e && (e.stderr || e.message) ? String(e.stderr || e.message).slice(0, 200) : 'unknown') };
  }
}

/**
 * 取当日索引（必要时现抓）。
 * @param {{force?:boolean}} opts force=true 忽略缓存强制重抓
 */
async function ensureIndex(opts = {}) {
  const date = todayStr();
  if (!opts.force) {
    if (_mem.index && _mem.date === date) return _mem.index;
    const cached = readFile(date);
    if (cached && cached.ok) { _mem = { date, index: cached }; return cached; }
    const latest = findLatestFile();
    if (latest) {
      const prev = readFile(latest);
      if (prev && prev.ok) {
        // 沿用历史文件（当日尚未抓取）：标记 stale，调用方/日志可区分
        console.warn(`[swConstituents] 无当日文件，沿用 ${latest}（stale）`);
        _mem = { date, index: { ...prev, stale: true } };
        return { ...prev, stale: true };
      }
    }
  }
  const run = await runScript('index', { force: !!opts.force });
  if (!run.ok) return { ok: false, reason: run.reason, map: new Map(), industryCount: 0 };
  const after = readFile(date);
  if (!after || !after.ok) return { ok: false, reason: '抓取后仍读不到落盘文件', map: new Map(), industryCount: 0 };
  _mem = { date, index: after };
  return after;
}

/**
 * 按申万二级「行业名」取成分股名单。
 * @returns {{ok:boolean, source:string, code:string, name:string, count:number, members:Array, mismatch:boolean, reason?:string}}
 */
async function getMembersByName(industryName, opts = {}) {
  const want = normalizeIndustryName(industryName);
  if (!want) return { ok: false, source: 'sw:legulegu', reason: '行业名为空', members: [] };
  const idx = await ensureIndex(opts);
  if (!idx.ok) return { ok: false, source: 'sw:legulegu', reason: idx.reason || '索引不可用', members: [], stale: !!idx.stale };
  let hit = idx.map.get(want);
  if (!hit) {
    return { ok: false, source: 'sw:legulegu', reason: `申万二级清单里没有「${want}」（已收录样例：${industriesNames(idx)}）`, members: [], unmapped: true };
  }
  let members = Array.isArray(hit.members) ? hit.members : [];
  if (!members.length) {
    // 当日清单只含行业名与官方成份个数；成分按「用到的行业」按需抓一次并合并回当日文件，
    // 避免一次打 131 个行业被站点限流（实测并发 8 时 3/5 返空表，之后直接 504）。
    const run = await runScript('members', { code: hit.code });
    if (!run.ok) return { ok: false, source: 'sw:legulegu', code: hit.code, name: hit.name, reason: `成分抓取失败（${run.reason}）`, members: [] };
    const fresh = readFile(idx.date);
    if (fresh && fresh.ok) {
      _mem = { date: todayStr(), index: fresh };
      hit = fresh.map.get(want) || hit;
    }
    members = Array.isArray(hit.members) ? hit.members : [];
    if (!members.length) {
      return { ok: false, source: 'sw:legulegu', code: hit.code, name: hit.name, reason: '脚本未返回成分（站点限流或改版）', members: [] };
    }
  }
  const mismatch = (typeof hit.count === 'number') && (members.length !== hit.count);
  if (mismatch) {
    return {
      ok: false, source: 'sw:legulegu', code: hit.code, name: hit.name,
      count: hit.count, members: [], mismatch: true, stale: !!idx.stale,
      reason: `行数与官方成份个数不一致（${members.length} ≠ ${hit.count}）`,
    };
  }
  return { ok: true, source: 'sw:legulegu', code: hit.code, name: hit.name, count: hit.count, members, mismatch: false, stale: !!idx.stale, fileDate: idx.date };
}

function industriesNames(idx) {
  const names = Array.from((idx && idx.map) ? idx.map.keys() : []);
  return names.slice(0, 8).join('/') + (names.length > 8 ? '…' : '');
}

function _resetMem() { _mem = { date: '', index: null }; }

module.exports = {
  normalizeIndustryName,
  ensureIndex,
  getMembersByName,
  todayStr,
  fileOf,
  DATA_DIR,
  _resetMem,
};
