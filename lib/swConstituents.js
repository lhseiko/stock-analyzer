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
function _indexFromRaw(raw, date) {
  const map = new Map();
  for (const it of (raw.industries || [])) {
    const key = normalizeIndustryName(it.name);
    if (!key) continue;
    map.set(key, it);
  }
  return { ok: true, date, fetchedAt: raw.fetchedAt || '', source: raw.source || '', industryCount: map.size, map, failed: raw.failed || [], runError: raw.runError || null, runScope: raw.runScope || '' };
}

function readFile(date) {
  const p = fileOf(date);
  if (!fs.existsSync(p)) return null;
  try {
    return _indexFromRaw(JSON.parse(fs.readFileSync(p, 'utf8')), date);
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

/** 跑 python 脚本：'index' 只刷清单；'members' 抓指定行业成分并合并进当日文件 */
async function runScript(mode, opts = {}) {
  const py = await require('./stockData').findPythonForScript();
  if (!py) return { ok: false, envMissing: true, reason: '未找到 Python 解释器（scripts/sw_constituents.py 无法运行）' };
  const date = todayStr();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const out = fileOf(date);
  const args = [SCRIPT, '--out', out];
  if (mode === 'index') args.push('--index-only');
  else {
    // [第86条] 支持一次多码（python 侧 --only 收逗号分隔），白名单预热 6 个行业一次跑完
    const codes = Array.isArray(opts.codes) && opts.codes.length ? opts.codes : (opts.code ? [opts.code] : []);
    if (!codes.length) return { ok: false, reason: '缺行业代码' };
    args.push('--only', codes.join(','), '--merge-into', out);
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

// ---------- 第 86 条：白名单每日预热（S0/S1）----------
// 口径来源：dialogue/86-申万成分明细补数/07-最终方案.md §四 S0/S1（会签三签齐）+ 11-拍板两项全 A。
// 六码 = 下游真实在用（801153 医疗器械 / 801193 证券Ⅱ / 801194 保险Ⅱ）+ 测试断言（801053/801081/801125）并集。
// 硬前置（Trae M1）：members 的 --merge-into 指向**当日文件**，文件不存在 python 直接 exit 4
// （scripts/sw_constituents.py:161-167 MERGE_BASE_UNREADABLE）→ 必须**先 index-only 建当日清单，再抓 members**。
const WARM_CODES = ['801053.SI', '801081.SI', '801125.SI', '801153.SI', '801193.SI', '801194.SI'];
const WARM_LABEL = '[申万预热]';

function _writeAtomic(p, obj) {
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, p);
}

/** 把 Node 侧失败并入当日文件 failed[]（python 侧失败由脚本自己写），保证「不静默」。 */
function appendFailed(date, entries) {
  if (!entries || !entries.length) return false;
  const p = fileOf(date);
  try {
    if (!fs.existsSync(p)) return false;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    raw.failed = (Array.isArray(raw.failed) ? raw.failed : []).concat(entries);
    raw.updatedAt = new Date().toISOString();
    _writeAtomic(p, raw);
    return true;
  } catch (e) {
    console.warn(WARM_LABEL + ' 写 failed[] 失败：' + String((e && e.message) || e).slice(0, 80));
    return false;
  }
}

/**
 * 清理「已补齐的码」在当日文件 failed[] 里的假失败记录。
 * 为什么需要：python 侧首次失败会先记 failed，**重试成功后仍留着那条**（实测 801194 保险Ⅱ：
 * failed 记 ValueError: No tables found，但最终 members=5 = count、match=true）。留着 = 假失败，
 * 会让 07 §五 A3「failed=[]」永远做不到，下游也会误判该行业不可用。
 * 只删本次确认 ok（members 齐且 match）的码，其它记录原样保留（不粉饰）。
 * （第 89 条起：warmMembers 已不走它，ok 码移出并入 reconcileWarmResult；本函数作为原语保留导出，r88 守卫直接测它。）
 */
function pruneFailed(date, okCodes) {
  if (!okCodes || !okCodes.length) return 0;
  const p = fileOf(date);
  try {
    if (!fs.existsSync(p)) return 0;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const before = Array.isArray(raw.failed) ? raw.failed : [];
    const keep = before.filter((f) => !okCodes.includes(String(f.code)));
    if (keep.length === before.length) return 0;
    raw.failed = keep;
    raw.updatedAt = new Date().toISOString();
    _writeAtomic(p, raw);
    console.log(WARM_LABEL + ` 清掉 ${before.length - keep.length} 条已补齐的假失败记录`);
    return before.length - keep.length;
  } catch (e) {
    console.warn(WARM_LABEL + ' 清理 failed[] 失败：' + String((e && e.message) || e).slice(0, 80));
    return 0;
  }
}

// ---------- 第 89 条：整批失败拆出为顶层 runError + failed[] 同码合并（C1/C2/C3）----------
// 口径来源：dialogue/89-整批失败混装/07-最终方案.md v1 §四 C1–C3（会签三签齐；11-拍板 Q1=甲 / Q2=甲）。
//   - code:'*' 三处整批失败不进 failed[]，改顶层单对象 runError（盘上无错不写键；warmMembers 返回值恒带 runError:null）
//   - failed[] 只装本次尝试过的行业码，同码只落一条：python 原文存 pyReason（≤200 字，超出标 truncated:true），
//     Node 判定存 nodeReason / reason（已知前缀只留一层，剥尽重复的 site-empty: 等）
//   - 老文件里的 code:'*' 只在读时归一（normalizeLegacyFailed），不批量迁移历史数据
const KNOWN_REASON_PREFIXES = ['site-empty', 'env-missing', 'base-missing', 'script-failed'];
const PY_REASON_MAX = 200;

/** 剥尽重复的已知原因前缀（"site-empty: site-empty: X" → "X"）；不认识的（如 "ValueError:"）原样保留。 */
function normalizeReason(raw) {
  let s = String(raw == null ? '' : raw).trim();
  let guard = 0;
  let changed = true;
  while (changed && guard < 20) {
    changed = false;
    guard += 1;
    for (const p of KNOWN_REASON_PREFIXES) {
      const re = new RegExp('^' + p + '\\s*:\\s*', 'i');
      if (re.test(s)) { s = s.replace(re, '').trim(); changed = true; }
    }
  }
  return s;
}

/** Node 侧判定文本：剥尽后只保留一层原前缀（site-empty / mismatch / …）。 */
function _oneLayerReason(raw) {
  const s = String(raw == null ? '' : raw).trim();
  const m = /^(site-empty|env-missing|base-missing|script-failed|mismatch)\s*:\s*/i.exec(s);
  const bare = normalizeReason(s);
  return m ? (m[1].toLowerCase() + ': ' + bare) : bare;
}

function _isNodeStyleReason(raw) {
  return /^(site-empty|env-missing|base-missing|script-failed|mismatch)\s*:/i.test(String(raw == null ? '' : raw).trim());
}

function _pyReasonOf(raw) {
  const s = normalizeReason(raw);
  if (s.length <= PY_REASON_MAX) return { text: s, truncated: false };
  return { text: s.slice(0, PY_REASON_MAX), truncated: true };
}

/**
 * 老形状归一（纯函数，不写盘）：failed[] 里 code:'*' 的整批条移入 runError；行业条按 code 去重
 * （先到者为准，不做事后覆盖——旧 Map 写法同码后者覆盖前者会掩盖 python 原始 ValueError）。
 * @returns {{failed:Array, runError:object|null}}
 */
function normalizeLegacyFailed(raw) {
  const src = (raw && Array.isArray(raw.failed)) ? raw.failed : [];
  const order = [];
  const map = new Map();
  const stars = [];
  for (const f of src) {
    if (!f || f.code == null) continue;
    const code = String(f.code);
    if (code === '*') { stars.push(f); continue; }
    const rawReason = f.reason == null ? '' : String(f.reason);
    const nodeStyle = _isNodeStyleReason(rawReason);
    if (!map.has(code)) {
      const e = { code };
      if (f.name) e.name = f.name;
      const pySrc = f.pyReason != null ? f.pyReason : (nodeStyle ? '' : rawReason);
      if (pySrc) {
        const py = _pyReasonOf(pySrc);
        if (py.text) { e.pyReason = py.text; if (py.truncated) e.truncated = true; }
      }
      if (f.nodeReason != null) e.nodeReason = _oneLayerReason(f.nodeReason);
      else if (nodeStyle) e.nodeReason = _oneLayerReason(rawReason);
      map.set(code, e);
      order.push(code);
    } else {
      const e = map.get(code);
      if (!e.nodeReason && nodeStyle) e.nodeReason = _oneLayerReason(rawReason);
      else if (!e.pyReason && !nodeStyle && rawReason) {
        const py = _pyReasonOf(rawReason);
        if (py.text) { e.pyReason = py.text; if (py.truncated) e.truncated = true; }
      }
    }
  }
  const failed = order.map((c) => {
    const e = map.get(c);
    e.reason = e.nodeReason || e.pyReason || '';
    return e;
  });
  let runError = null;
  if (stars.length) {
    const reasons = [];
    for (const s of stars) {
      // 老 code:'*' 只会来自整批失败：剥尽多余前缀后若已无已知前缀，统一补一层 script-failed:（A1 断言口径）
      let t = _oneLayerReason(s.reason);
      if (t && !/^(site-empty|env-missing|base-missing|script-failed)\s*:/i.test(t)) t = 'script-failed: ' + t;
      if (t && !reasons.includes(t)) reasons.push(t);
    }
    const last = stars[stars.length - 1];
    runError = {
      at: last.at || (raw && (raw.updatedAt || raw.failedAt)) || null,
      source: last.source || 'node',
      reason: reasons.join(' ‖ ') || '整批失败（历史数据无 reason）',
    };
    if (stars.length > 1) runError.legacyCount = stars.length;
  }
  return { failed, runError };
}

/**
 * 第 89 条核心纯函数：把「盘上 raw + 本次 Node 结果」折成新 raw（不原地改入参）。
 * @param {object} raw  盘上 JSON（或回放样本）
 * @param {{nodeFailed?:Array, runError?:object|null, okCodes?:string[], nowIso?:string}} ctx
 *   - nodeFailed：本次 Node 侧行业失败（{code,name,reason}），合并进 failed[]（同码只留一条，Node 判定为 reason）
 *   - runError：显式对象 → 写入顶层；显式 null → 删除顶层（本次运行没有整批失败，清掉早前遗留）；缺省 → 保留盘上 / 历史推导
 *   - okCodes：本次确认 ok 的码，从 failed[] 移出（原 pruneFailed 语义并入）
 */
function reconcileWarmResult(raw, ctx = {}) {
  const nowIso = ctx.nowIso || new Date().toISOString();
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? JSON.parse(JSON.stringify(raw)) : {};
  const legacy = normalizeLegacyFailed(src);
  const map = new Map();
  const order = [];
  for (const e of legacy.failed) { map.set(e.code, e); order.push(e.code); }

  const nodeFailed = Array.isArray(ctx.nodeFailed) ? ctx.nodeFailed : [];
  for (const nf of nodeFailed) {
    if (!nf || nf.code == null) continue;
    const code = String(nf.code);
    if (code === '*') continue;                 // failed[] 永不接受整批码
    let e = map.get(code);
    if (!e) { e = { code }; map.set(code, e); order.push(code); }
    if (nf.name && !e.name) e.name = nf.name;
    e.nodeReason = _oneLayerReason(nf.reason);
    e.reason = e.nodeReason;
  }

  const okSet = new Set((Array.isArray(ctx.okCodes) ? ctx.okCodes : []).map(String));
  const failed = [];
  for (const code of order) {
    if (okSet.has(code)) continue;
    const e = map.get(code);
    e.reason = e.nodeReason || e.pyReason || normalizeReason(e.reason);
    failed.push(e);
  }

  const out = src;
  out.failed = failed;
  let runError = null;
  if (Object.prototype.hasOwnProperty.call(ctx, 'runError')) {
    runError = (ctx.runError && typeof ctx.runError === 'object') ? ctx.runError : null;
  } else if (legacy.runError) {
    runError = legacy.runError;
  } else if (src.runError && typeof src.runError === 'object') {
    runError = src.runError;
  }
  if (runError) out.runError = runError; else delete out.runError;

  if (failed.length) out.failedAt = nowIso; else delete out.failedAt;
  out.updatedAt = nowIso;
  return out;
}

/** 第 89 条 C1：单一原子提交（读 raw → reconcileWarmResult → 原子写一次）。无当日文件不凭空造（沿用 appendFailed 旧边界）。 */
function commitWarmResult(date, ctx = {}) {
  const p = fileOf(date);
  try {
    if (!fs.existsSync(p)) return false;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const next = reconcileWarmResult(raw, { nowIso: new Date().toISOString(), ...ctx });
    // 与旧 pruneFailed 对齐：真的没有变化就不写盘（不无谓刷 updatedAt）
    if (JSON.stringify({ ...next, updatedAt: raw.updatedAt }) === JSON.stringify(raw)) return false;
    _writeAtomic(p, next);
    return true;
  } catch (e) {
    console.warn(WARM_LABEL + ' 提交预热结果失败：' + String((e && e.message) || e).slice(0, 80));
    return false;
  }
}

/** 第 89 条 C3：申万预热日志（纯函数）。failed= 只数行业条；整批失败单独报 runError=1(<原因前 40 字>)，不再伪装成 failed=1。 */
function formatWarmLog(w) {
  const m = (w && typeof w === 'object') ? w : {};
  const failed = Array.isArray(m.failed) ? m.failed : [];
  const re = (m.runError && typeof m.runError === 'object') ? m.runError : null;
  const reTxt = re ? '1(' + String(re.reason || '').slice(0, 40) + ')' : '0';
  const total = Array.isArray(m.codes) ? m.codes.length : 0;
  const filled = Number.isFinite(m.filled) ? m.filled : 0;
  let s = WARM_LABEL + ' ' + (m.date || '') + ' filled=' + filled + '/' + total + ' failed=' + failed.length + ' runError=' + reTxt;
  if (m.skipped) s += '（' + (m.reason || 'skipped') + '）';
  if (m.elapsedMs != null) s += ' ' + m.elapsedMs + 'ms';
  return s;
}

/**
 * 白名单每日预热：先 index-only 建当日清单（缺才建），再一次跑 6 个行业的 members。
 * 失败只 warn + 写当日文件（经 commitWarmResult 单次原子提交），**不抛错、不阻断调度**（07 §四 S1）。
 * [第89条 C2] 整批失败 → runError（不再写 code:'*'）；行业失败 → failed[] 同码合并；ok 码移出（原 prune 语义并入 reconcile）。
 * @param {{codes?:string[], today?:string, runScript?:Function, readFile?:Function, commitWarmResult?:Function}} [opts]
 *        注入口仅供守卫（假脚本/假文件/假提交），生产调用不传。
 * @returns {{ok:boolean, skipped?:boolean, date:string, codes:string[], filled:number, failed:Array, detail:Array,
 *            elapsedMs:number, runScope:string, runError:object|null, reason?:string, committed?:boolean}}
 */
async function warmMembers(opts = {}) {
  const codes = Array.isArray(opts.codes) ? opts.codes.filter(Boolean) : WARM_CODES.slice();
  const run = opts.runScript || runScript;
  const read = opts.readFile || readFile;
  const commit = opts.commitWarmResult || commitWarmResult;
  const date = opts.today || todayStr();
  const t0 = Date.now();
  const failed = [];
  const detail = [];
  const runScope = (Array.isArray(opts.codes) && opts.codes.length) ? ('only:' + codes.join(',')) : 'all';

  const mkRunError = (stage, reason) => ({ at: new Date().toISOString(), stage, source: 'node', reason });
  // [第89条 C4 / Q2=甲] python 侧脚本级失败可能已在盘上写了 runError → 先读盘采纳（不覆盖 source/reason），没有才用 Node 自造
  const adoptRunError = (fallback) => {
    try {
      const cur = read(date);
      if (cur && cur.runError && typeof cur.runError === 'object' && cur.runError.source === 'python') return cur.runError;
    } catch (e) {
      console.warn(WARM_LABEL + ' 读盘采纳 python runError 失败（退回 Node 自造）：' + String((e && e.message) || e).slice(0, 80));
    }
    return fallback;
  };

  const done = (runError) => {
    const filled = detail.filter((d) => d.ok).length;
    const okCodes = detail.filter((d) => d.ok).map((d) => d.code);
    const err = (runError && typeof runError === 'object') ? runError : null;
    // 第 89 条 C1/C2：一次原子提交（旧实现是失败 appendFailed / 成功 pruneFailed 两次独立写）
    const committed = commit(date, { nodeFailed: failed.slice(), runError: err, okCodes });
    if (err) {
      console.warn(WARM_LABEL + ` 本次整批失败：${String(err.reason || '').slice(0, 80)}`);
    } else if (failed.length) {
      console.warn(WARM_LABEL + ` 本次失败 ${failed.length} 个：` + failed.map((f) => f.code + '(' + String(f.reason).slice(0, 40) + ')').join(' '));
    } else {
      console.log(WARM_LABEL + ` ${date} 预热完成 filled=${filled}/${codes.length} ${Date.now() - t0}ms`);
    }
    return {
      ok: failed.length === 0 && !err,
      date, codes, filled, failed, detail, elapsedMs: Date.now() - t0,
      runScope, runError: err, reason: err ? err.reason : undefined, committed: !!committed,
    };
  };
  if (!codes.length) {
    // 白名单空 → 明确 skipped，不空转、不落 failed
    return { ok: true, skipped: true, reason: '白名单为空，不空转', date, codes: [], filled: 0, failed: [], detail: [], elapsedMs: 0, runScope, runError: null };
  }

  // S0 硬前置：当日清单不存在 → 先 index-only（否则 members 的 merge 基文件读不到）
  // 第 89 条：python 侧 runError 只写文件、没有 industries（industryCount 0）时也算「没有可用清单」，必须重跑 index。
  let base = read(date);
  if (!base || !base.ok || !base.industryCount) {
    const ir = await run('index');
    if (!ir.ok) {
      const reason = (ir.envMissing ? 'env-missing: ' : 'base-missing: ') + normalizeReason(ir.reason);
      return done(adoptRunError(mkRunError('index', reason)));
    }
    base = read(date);
    if (!base || !base.ok || !base.industryCount) {
      return done(adoptRunError(mkRunError('index', 'base-missing: index-only 跑完仍读不到当日清单')));
    }
  }

  const mr = await run('members', { codes });
  if (!mr.ok) {
    const reason = (mr.envMissing ? 'env-missing: ' : 'script-failed: ') + normalizeReason(mr.reason);
    return done(adoptRunError(mkRunError('members', reason)));
  }

  const after = read(date) || base;
  const items = after && after.map ? Array.from(after.map.values()) : [];
  const byCode = new Map(items.map((it) => [String(it.code), it]));
  // [第89条 W2①] 同码多条时取「第一条」python 原文，禁止后覆盖（旧 Map 构造是后者覆盖前者 → 掩盖 python 原始 ValueError）
  const pyFailed = new Map();
  for (const f of ((after && after.failed) || [])) {
    if (!f || f.code == null) continue;
    const k = String(f.code);
    if (k === '*' || pyFailed.has(k)) continue;
    pyFailed.set(k, f.reason);
  }
  for (const code of codes) {
    const it = byCode.get(code);
    if (!it) {
      failed.push({ code, reason: 'site-empty: 当日清单里没有该行业' });
      detail.push({ code, ok: false, reason: 'site-empty' });
      continue;
    }
    const members = Array.isArray(it.members) ? it.members : [];
    const count = typeof it.count === 'number' ? it.count : null;
    if (!members.length) {
      const pyRaw = pyFailed.get(code);
      // [第89条 W2②] 归一后只拼一层前缀（旧写法把已带 site-empty: 的旧 reason 再包一层，逐轮叠加）
      const why = pyRaw ? 'site-empty: ' + normalizeReason(pyRaw).slice(0, 60) : 'site-empty: 站点返空或限流';
      failed.push({ code, name: it.name, reason: why });
      detail.push({ code, name: it.name, ok: false, count, members: 0, reason: 'site-empty' });
      continue;
    }
    if (count != null && members.length !== count) {
      failed.push({ code, name: it.name, reason: `mismatch: ${members.length} ≠ ${count}` });
      detail.push({ code, name: it.name, ok: false, count, members: members.length, reason: 'mismatch' });
      continue;
    }
    if (it.match === false) {
      failed.push({ code, name: it.name, reason: `mismatch: 脚本判 match=false（${it.rowCount} 行）` });
      detail.push({ code, name: it.name, ok: false, count, members: members.length, reason: 'mismatch' });
      continue;
    }
    detail.push({ code, name: it.name, ok: true, count, members: members.length, reason: '' });
  }
  // [第89条 W1] 原 :337-342「python 失败的码若不在 detail 里再 push 一条」是死代码（循环五分支都 detail.push，判断恒假），已删；
  // 真实同码双计＝python 已写盘的 failed + done() 经 appendFailed concat Node 的 failed，现由 reconcileWarmResult 合并。
  return done(null);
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
  // [第86条] 白名单预热 + 守卫用的只读辅助
  WARM_CODES, warmMembers, appendFailed, pruneFailed, readFile, findLatestFile, _indexFromRaw,
  // [第89条] runError 拆分与同码合并（C1 纯函数层 + C3 日志）
  normalizeReason, normalizeLegacyFailed, reconcileWarmResult, commitWarmResult, formatWarmLog,
};