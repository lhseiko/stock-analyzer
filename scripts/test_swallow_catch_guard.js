/**
 * 静默吞错扫描（空 catch 分诊清单）（零网络）
 * --------------------------------------------------------------
 * 运行： node scripts/test_swallow_catch_guard.js
 * 防御 R17：路由内空 catch 仍返 200 → 错误常年不落盘、排障全靠猜。
 * 产物：docs/swallow-catch-manifest.md（分诊清单）。
 * 回归机制：首次运行建立基线（docs/swallow-catch-baseline.json）并通过；
 *          后续运行若「空 catch 总数」或「路由处理内空 catch 数」增加则判失败。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TARGETS = ['server.js'];
if (fs.existsSync(path.join(ROOT, 'app.js'))) TARGETS.push('app.js');
const routesDir = path.join(ROOT, 'routes');
if (fs.existsSync(routesDir)) for (const f of fs.readdirSync(routesDir)) if (f.endsWith('.js')) TARGETS.push(path.join('routes', f));

// [第66条后补 20261214] 扫描面修补：原实现只 readdirSync(lib) 取单层 lib/*.js，
// lib/ai、lib/deep、lib/hotTopicsWeekly、lib/valuation 四个子目录（48 个文件）整体漏扫，
// 新建模块只要放在 lib/<子目录>/ 就等于脱离静默吞错监控。此处改为递归收全。
function walkJs(dir, relPrefix) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relPrefix ? path.join(relPrefix, ent.name) : ent.name;
    if (ent.isDirectory()) walkJs(path.join(dir, ent.name), rel);
    else if (ent.name.endsWith('.js')) TARGETS.push(rel);
  }
}
const libDir = path.join(ROOT, 'lib');
if (fs.existsSync(libDir)) walkJs(libDir, 'lib');

const docsDir = path.join(ROOT, 'docs');
if (!fs.existsSync(docsDir)) fs.mkdirSync(docsDir, { recursive: true });
const manifestPath = path.join(docsDir, 'swallow-catch-manifest.md');
const baselinePath = path.join(docsDir, 'swallow-catch-baseline.json');

const ROUTE_RE = /(?:app|router)\.(?:get|post|put|delete|use|all|patch)\s*\(/g;

function lineOf(src, pos) { return src.slice(0, pos).split('\n').length; }

// 返回该文件所有「空 catch」块的位置（体仅空白/注释），并标注是否在路由处理内
function scanFile(absPath) {
  const src = fs.readFileSync(absPath, 'utf8');
  const rel = path.relative(ROOT, absPath);
  const routePos = [];
  ROUTE_RE.lastIndex = 0;
  let rm;
  while ((rm = ROUTE_RE.exec(src))) routePos.push(rm.index);
  const empty = [];
  let i = 0;
  while ((i = src.indexOf('catch', i)) !== -1) {
    const brace = src.indexOf('{', i);
    if (brace === -1) break;
    let depth = 0, j = brace, end = -1;
    for (; j < src.length; j++) {
      const ch = src[j];
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = j; break; } }
    }
    if (end === -1) break;
    const body = src.slice(brace + 1, end);
    const stripped = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').trim();
    if (stripped === '') {
      const inRoute = routePos.some(p => p <= i && i - p <= 800);
      empty.push({ line: lineOf(src, i), inRoute });
    }
    i = end + 1;
  }
  return { rel, empty };
}

let pass = 0, fail = 0;
const all = [];
let total = 0, routeTotal = 0;
const perFile = {}; // [第66条后补] 文件级记账：新增文件/某文件空 catch 变多都能被抓到
for (const t of TARGETS) {
  const r = scanFile(path.join(ROOT, t));
  if (r.empty.length) {
    perFile[r.rel] = r.empty.length;
    all.push(`\n### ${r.rel}（空 catch ${r.empty.length} 处）`);
    for (const e of r.empty) {
      const tag = e.inRoute ? '🔴 路由处理内' : '🟡 其他';
      all.push(`- L${e.line}  ${tag}`);
      total++;
      if (e.inRoute) routeTotal++;
    }
  }
}

const manifest = '# 静默吞错（空 catch）分诊清单\n\n自动生成，勿手改。\n\n' +
  `_总计 ${total} 处空 catch；其中路由处理内 🔴 ${routeTotal} 处（最高优先级）。_\n\n` +
  all.join('\n') + '\n';
fs.writeFileSync(manifestPath, manifest);

let baseline = null;
if (fs.existsSync(baselinePath)) {
  try { baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')); } catch (e) { baseline = null; }
}

console.log(`\n[扫描] 空 catch 共 ${total} 处（路由处理内 🔴 ${routeTotal} 处）`);
console.log(`[产物] 分诊清单 → ${path.relative(ROOT, manifestPath)}`);

// [第66条后补 20261214] --rebase="理由"：确认新增额度全为既有存量后重建基线（会把理由写进 triageNote）。
const rebaseArg = process.argv.slice(2).find(a => a.indexOf('--rebase') === 0);
if (rebaseArg) {
  const note = rebaseArg.includes('=') ? rebaseArg.slice(rebaseArg.indexOf('=') + 1) : '（未填理由）';
  const prev = baseline && baseline.total !== undefined ? { total: baseline.total, routeTotal: baseline.routeTotal } : undefined;
  fs.writeFileSync(baselinePath, JSON.stringify({
    total, routeTotal, perFile, generated: new Date().toISOString(), triageNote: note, previous: prev,
  }, null, 2));
  console.log(`\n[REBASE] 已重建基线：total=${total}, route=${routeTotal}，文件级记账 ${Object.keys(perFile).length} 个文件；理由：${note}`);
  process.exit(0);
}

if (!baseline) {
  fs.writeFileSync(baselinePath, JSON.stringify({ total, routeTotal, perFile, generated: new Date().toISOString() }, null, 2));
  console.log(`[基线] 首次运行已建立基线（total=${total}, route=${routeTotal}），本次通过。`);
} else {
  console.log(`[基线] 历史基线 total=${baseline.total}, route=${baseline.routeTotal}`);
  if (total > baseline.total) { fail++; console.log(`  ✗ 空 catch 总数增加（+${total - baseline.total}），疑似新增静默吞错`); }
  else { pass++; console.log(`  ✓ 空 catch 总数未增加（${total} ≤ ${baseline.total}）`); }
  if (routeTotal > baseline.routeTotal) { fail++; console.log(`  ✗ 路由处理内空 catch 增加（+${routeTotal - baseline.routeTotal}），R17 回归`); }
  else { pass++; console.log(`  ✓ 路由处理内空 catch 未增加（${routeTotal} ≤ ${baseline.routeTotal}）`); }

  // [第66条后补 20261214] 文件级增量：总数不变也可能「这边清一处、那边新增一处」互相抵消，故逐文件比对。
  // 基线含 perFile 时才启用（旧基线只有 total/routeTotal，先 --rebase 收编一次）。
  if (baseline.perFile) {
    const worse = [];
    for (const [f, n] of Object.entries(perFile)) {
      const b = baseline.perFile[f] || 0;
      if (n > b) worse.push(`${f} ${b}→${n}`);
    }
    if (worse.length) { fail++; console.log(`  ✗ 文件级空 catch 增加：${worse.join('；')}`); }
    else { pass++; console.log(`  ✓ 文件级空 catch 未增加（${Object.keys(perFile).length} 个文件逐一对齐基线）`); }
  } else {
    console.log('  ⚠ 基线无 perFile 明细，文件级增量检测未启用（执行 --rebase 一次即收编）');
  }
}

console.log(`\n===== 静默吞错扫描：通过 ${pass} / 失败 ${fail} =====`);
process.exit(fail ? 1 : 0);
