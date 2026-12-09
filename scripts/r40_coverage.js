// scripts/r40_coverage.js — 第 40 条 P0：50 只大盘股「5 接口关键字段」覆盖率抽样（只读）
//
// 干什么：从新浪成交额榜取前 N 只（默认 50），逐只调工作台既有 5 个接口，统计每只
//         "5 个关键字段"里有几个取到值，输出达标率 JSON + 控制台表。
//
// 为什么必须"冷启动首访口径"：缓存热了的股票必然 100% 达标，用热值抽样等于自欺。
//   实测（12-09）冷门股 /api/deep-analysis 首访只回 64B 的 {"status":"running"}，
//   所以本脚本把 status=running 记为"未覆盖"，并要求在服务刚预热/未跟踪股上抽样。
//
// 铁律：只读、不写库、不改任何业务文件；接口都是本地 127.0.0.1。
//
// 用法：
//   node scripts/r40_coverage.js                 # 50 只，端口 3006，并发 3
//   node scripts/r40_coverage.js --sample 20 --port 3005
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'data', 'backfill');

function argOf(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const PORT = Number(argOf('port', '3006'));
const SAMPLE = Number(argOf('sample', '50'));
const CONC = Number(argOf('concurrency', '3'));
const BASE = `http://127.0.0.1:${PORT}`;

async function getJson(url, ms) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms || 20000) });
    if (!res.ok) return { ok: false, why: `HTTP ${res.status}` };
    const j = await res.json();
    return { ok: true, j };
  } catch (e) {
    return { ok: false, why: (e && e.message) || 'fetch failed' };
  }
}

async function fetchPool() {
  const url = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData'
    + `?page=1&num=${SAMPLE}&sort=amount&asc=0&node=hs_a&symbol=&_s_r_a=page`;
  const r = await getJson(url, 15000);
  if (!r.ok) throw new Error('样本池取数失败：' + r.why);
  const arr = Array.isArray(r.j) ? r.j : [];
  return arr.map(x => ({ symbol: String(x.symbol || ''), name: String(x.name || '') }))
    .filter(x => /^(sh|sz)\d{6}$/.test(x.symbol));
}

// 5 个关键字段的判定口径（与前端决策页消费的字段一一对应）
function judge(deep, same, ana, pa, ind) {
  const d = deep && deep.sections && deep.sections.conclusion;
  const c1 = !!(d && d.overallRating);
  const deepState = deep && deep.status === 'running' ? 'running' : (deep ? 'ok' : 'null');
  const c2 = !!(same && same.judgment && same.judgment.verdict);
  const c3 = !!(ana && ana.fundamental && ana.fundamental.score != null);
  const c4 = !!(pa && pa.shortTerm && Array.isArray(pa.shortTerm.resistances) && pa.shortTerm.resistances.length);
  const c5 = !!(ind && ind.industry && (ind.industry.induName || ind.industry.name));
  return { score: [c1, c2, c3, c4, c5].filter(Boolean).length, deepState, fields: { c1, c2, c3, c4, c5 } };
}

async function probeOne(item) {
  const s = item.symbol;
  const t0 = Date.now();
  const [deep, same, ana, pa, ind] = await Promise.all([
    getJson(`${BASE}/api/deep-analysis/${s}`, 25000),
    getJson(`${BASE}/api/sameday-judgment/${s}`, 25000),
    getJson(`${BASE}/api/analysis/${s}`, 25000),
    getJson(`${BASE}/api/price-action/${s}`, 25000),
    getJson(`${BASE}/api/industry-analysis/${s}`, 25000),
  ]);
  const j = judge(deep.j, same.j, ana.j, pa.j, ind.j);
  return {
    symbol: s, name: item.name, ms: Date.now() - t0,
    score: j.score, deepState: j.deepState, fields: j.fields,
    http: { deep: deep.ok, same: same.ok, ana: ana.ok, pa: pa.ok, ind: ind.ok },
  };
}

async function runPool(items, worker, conc) {
  const out = new Array(items.length);
  let idx = 0;
  async function next() {
    while (idx < items.length) {
      const i = idx++; out[i] = await worker(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(conc, items.length) }, next));
  return out;
}

(async () => {
  const pool = await fetchPool();
  if (!pool.length) { console.error('[FAIL] 样本池为空'); process.exit(2); }
  console.log(`[P0] 样本 ${pool.length} 只 · 端口 ${PORT} · 并发 ${CONC} · ${new Date().toISOString()}`);
  const res = await runPool(pool, probeOne, CONC);

  const covered = res.filter(r => r.score >= 4);        // 5 字段里 ≥4 个有值 = 该股覆盖达标
  const pct = res.length ? (covered.length / res.length * 100) : 0;
  const rows = res.map(r => `${r.symbol.padEnd(9)} ${r.name.padEnd(8)} ${r.score}/5  deep=${r.deepState}`);

  const report = {
    checkedAt: new Date().toISOString(), port: PORT, sampleSize: res.length,
    coveredThreshold: '5 字段中 ≥4 有值',
    coveredCount: covered.length, coveredPct: Number(pct.toFixed(1)),
    verdict: pct >= 80 ? 'PASS(≥80%)' : 'FAIL(<80%)',
    deepRunningCount: res.filter(r => r.deepState === 'running').length,
    detail: res,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `r40-coverage-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');

  console.log(rows.join('\n'));
  console.log(`\n[汇总] 达标(≥4/5) ${covered.length}/${res.length} = ${pct.toFixed(1)}% → ${report.verdict}`);
  console.log(`[冷启动壳] deep-analysis status=running 的 ${report.deepRunningCount} 只`);
  console.log(`[JSON] ${file}`);
  process.exit(pct >= 80 ? 0 : 1);
})().catch(e => { console.error('[FAIL]', e && e.message); process.exit(2); });
