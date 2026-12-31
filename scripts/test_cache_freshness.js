// scripts/test_cache_freshness.js — 第 73 条「缓存时效契约」守卫（G1–G6 + 扩展断言）
// @test-scope: local —— 全程零网络、零真实缓存写入（夹具与副本全部落在 os.tmpdir()）
// ---------------------------------------------------------------------------
// 守什么：
//   G1 跨自然日必须判过期（事故形态：昨天的结论当今天用）
//   G2 口径一致性：全部面走 natural-day（Q3★），trading-day 只作保留档
//   G3 指纹不符：显式索取→无内容(hash-mismatch)；常规打开→过期有内容(input-changed)
//   G4 新鲜态必须带 freshness.asOf（前端角标靠它）
//   G5 静态扫描：所有 /api/ai/ GET 注册点必须过唯一出站口，白名单必须带理由
//   G6 反向自证：往 tmp 副本里注入「裸 res.json({success:true})」，扫描必须报红（仓库源码零触碰）
// 扩展：reason 闭集、no-date、三态对齐、CACHE_DIR 环境隔离、前端「过期不自动 POST」红线。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// 夹具根目录：先设环境变量，再 require 任何会读 config 的模块（顺序不能反）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r73-freshness-'));
process.env.SA_AI_CACHE_DIR = TMP;

const { FRESHNESS_POLICY, FRESHNESS_REASONS, assertFresh, serveReadonlyCache } = require('../lib/ai/freshness');
const config = require('../lib/ai/config');

let total = 0;
let failed = 0;
function ok(cond, msg, detail) {
  total += 1;
  if (cond) {
    console.log(`  ok   ${msg}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${msg}${detail ? ' → ' + detail : ''}`);
  }
}
function section(t) { console.log(`\n== ${t} ==`); }

const HOUR = 3600 * 1000;
const TODAY = new Date().toISOString();
const YESTERDAY = new Date(Date.now() - 26 * HOUR).toISOString();   // 保证跨自然日
const LONG_AGO = new Date(Date.now() - 100 * 24 * HOUR).toISOString();   // 超过 90 天慢变量窗口

// 捕获 res.json 的假 response（不起服务、不发请求）
function mockRes() {
  const box = { body: null, statusCode: 200 };
  return {
    status(c) { box.statusCode = c; return this; },
    json(b) { box.body = b; return this; },
    _box: box,
  };
}

// ---------------------------------------------------------------- G1 跨自然日
section('G1 跨自然日即过期（当日驱动面）');
{
  const r = assertFresh({ date: YESTERDAY, overall: 'x' }, 'ai.capital-card-summary');
  ok(r.expired === true && r.reason === 'cross-natural-day',
    '昨日生成的资金量能总结 → 过期 + reason=cross-natural-day', JSON.stringify(r));
  const r2 = assertFresh({ date: TODAY, overall: 'x' }, 'ai.capital-card-summary');
  ok(r2.expired === false && r2.reason === 'within-ttl',
    '今日生成 → 新鲜 + reason=within-ttl', JSON.stringify(r2));
  const r3 = assertFresh({ date: YESTERDAY, content: 'x' }, 'ai.industry-index');
  ok(r3.expired === true && r3.reason === 'cross-natural-day',
    '行业指数（1 天面）跨自然日 → 过期', JSON.stringify(r3));
  // 慢变量面：昨天生成不算过期（90 天窗口）
  const r4 = assertFresh({ date: YESTERDAY, content: 'x' }, 'ai.research');
  ok(r4.expired === false, '研报总结（90 天面）昨天生成 → 仍新鲜', JSON.stringify(r4));
  const r5 = assertFresh({ date: LONG_AGO, content: 'x' }, 'ai.research');
  ok(r5.expired === true && r5.reason === 'cross-natural-day', '研报总结 100 天前 → 过期（超 90 天慢变量窗口）', JSON.stringify(r5));
}

// ---------------------------------------------------------------- G2 口径一致
section('G2 口径：全部 natural-day，trading-day 仅保留档');
{
  const keys = Object.keys(FRESHNESS_POLICY);
  ok(keys.length === 10, `策略面登记 10 个（实测 ${keys.length}）`, keys.join(','));
  const trading = keys.filter(k => FRESHNESS_POLICY[k].basis === 'trading-day');
  ok(trading.length === 0, '无任何面声明 trading-day（Q3★ 统一跨自然日）', trading.join(','));
  ok(FRESHNESS_REASONS.indexOf('cross-trading-day') >= 0, 'reason 闭集保留 cross-trading-day 档位');
  const badKeys = keys.filter(k => !(FRESHNESS_POLICY[k].maxAgeDays > 0));
  ok(badKeys.length === 0, '每个面都有正数 maxAgeDays', badKeys.join(','));
}

// ---------------------------------------------------------------- G3 指纹判据
section('G3 输入指纹：hash-mismatch（无内容）/ input-changed（过期有内容）');
{
  const payload = { date: TODAY, cardsHash: 'aaaa1111', overall: '旧结论', cards: [] };
  const resStrict = mockRes();
  serveReadonlyCache(resStrict, {
    policyKey: 'ai.capital-card-summary', payload,
    hasContent: true, fingerprint: 'bbbb2222', strictHash: true,
  });
  const b1 = resStrict._box.body;
  ok(b1 && b1.success === false && b1.unavailable === true && b1.reason === 'hash-mismatch',
    '显式按输入索取且指纹不符 → 无内容 + hash-mismatch', JSON.stringify(b1));

  const resLoose = mockRes();
  serveReadonlyCache(resLoose, {
    policyKey: 'ai.capital-card-summary', payload,
    hasContent: true, fingerprint: 'bbbb2222', strictHash: false,
  });
  const b2 = resLoose._box.body;
  ok(b2 && b2.success === true && b2.expired === true && b2.reason === 'input-changed',
    '常规打开且指纹不符 → 过期有内容 + input-changed（不隐藏内容）', JSON.stringify(b2));

  const resSame = mockRes();
  serveReadonlyCache(resSame, {
    policyKey: 'ai.capital-card-summary', payload,
    hasContent: true, fingerprint: 'aaaa1111', strictHash: true,
  });
  const b3 = resSame._box.body;
  ok(b3 && b3.success === true && b3.expired === false,
    '指纹相同且在当日 → 新鲜', JSON.stringify(b3));

  // 财报期锚点：不符 → input-changed
  const rAnchor = assertFresh({ date: TODAY, content: 'x', factAnchor: '2026-09-30' }, 'ai.company-deep', { anchor: '2026-12-31' });
  ok(rAnchor.expired === true && rAnchor.reason === 'input-changed',
    '财报期锚点变了 → input-changed', JSON.stringify(rAnchor));
  const rAnchorNo = assertFresh({ date: TODAY, content: 'x' }, 'ai.company-deep', { anchor: '2026-12-31' });
  ok(rAnchorNo.expired === false, '缓存无 factAnchor 时锚点判据跳过（缺一不判），不被误杀', JSON.stringify(rAnchorNo));
}

// ---------------------------------------------------------------- G4 三态与 asOf
section('G4 三态正交 + freshness.asOf');
{
  const resFresh = mockRes();
  serveReadonlyCache(resFresh, { policyKey: 'ai.augment', payload: { date: TODAY, content: '补全内容' } });
  const f = resFresh._box.body;
  ok(f && f.success === true && f.expired === false, '新鲜 → success:true / expired:false', JSON.stringify(f && f.expired));
  ok(!!(f && f.freshness && f.freshness.asOf), '新鲜返回体带 freshness.asOf（前端角标来源）', JSON.stringify(f && f.freshness));
  ok(f && f.policyKey === 'ai.augment', '返回体带 policyKey，便于前端按面显示', String(f && f.policyKey));

  const resExp = mockRes();
  serveReadonlyCache(resExp, { policyKey: 'ai.augment', payload: { date: LONG_AGO, content: '旧内容' } });
  const e = resExp._box.body;
  ok(e && e.success === true && e.expired === true && !!e.content,
    '过期 → success:true + expired:true 且内容仍在（不隐藏）', JSON.stringify({ s: e && e.success, x: e && e.expired, has: !!(e && e.content) }));

  const resEmpty = mockRes();
  serveReadonlyCache(resEmpty, { policyKey: 'ai.augment', payload: null });
  const n = resEmpty._box.body;
  ok(n && n.success === false && n.unavailable === true, '无内容 → success:false + unavailable:true', JSON.stringify(n));

  const resVer = mockRes();
  serveReadonlyCache(resVer, { policyKey: 'ai.capital-card-summary', payload: { date: TODAY, overall: 'x' }, hasContent: true, versionOk: false });
  const v = resVer._box.body;
  ok(v && v.success === false && v.unavailable === true && v.reason === 'version-mismatch',
    '版本不符 → 无内容 + version-mismatch', JSON.stringify(v));
}

// ---------------------------------------------------------------- 扩展：reason 闭集 / no-date
section('扩展：reason 闭集与 no-date');
{
  const cases = [
    assertFresh({ date: TODAY, content: 'x' }, 'ai.augment').reason,
    assertFresh({ date: YESTERDAY, content: 'x' }, 'ai.industry-index').reason,
    assertFresh({ content: 'x' }, 'ai.augment').reason,
    assertFresh({ date: TODAY, content: 'x', cardsHash: 'a' }, 'ai.capital-card-summary', { fingerprint: 'b' }).reason,
    assertFresh({ date: TODAY, content: 'x', cardsHash: 'a' }, 'ai.capital-card-summary', { fingerprint: 'b', strictHash: true }).reason,
  ];
  const outside = cases.filter(r => FRESHNESS_REASONS.indexOf(r) < 0);
  ok(outside.length === 0, `场景产出的 reason 全部落在闭集 7 值内（越界 ${outside.length}）`, outside.join(','));
  ok(FRESHNESS_REASONS.length === 7, `闭集固定 7 值（实测 ${FRESHNESS_REASONS.length}）`, FRESHNESS_REASONS.join(','));
  const noDate = assertFresh({ content: 'x' }, 'ai.augment');
  ok(noDate.expired === true && noDate.reason === 'no-date', '无生成时间 → 保守判过期(no-date)，禁静默通过', JSON.stringify(noDate));
  let threw = false;
  try { assertFresh({ date: TODAY }, 'ai.not-registered'); } catch (e) { threw = true; }
  ok(threw, '未登记的策略键必须抛错（配置错误要响，不静默放行）');
}

// ---------------------------------------------------------------- G5 静态扫描
section('G5 静态扫描：/api/ai/ GET 必须过唯一出站口');
const NINE = ['augment', 'aspects', 'company-deep', 'research', 'announcements',
  'earnings', 'deep-summary', 'capital-card-summary', 'industry-index'];
const WHITELIST = {
  '/api/ai/market-overview': '已有「当前交易日 asOfTradingDate + 4h TTL」门控（lib/ai/market.js:34-48），跨交易日直接 success:false，无旧解读冒充当日的路径',
  '/api/ai/valuation': '已有 120 天 TTL + 财报期锚点门控（20261127a 用户裁决产物，禁区），且估值有规则卡可回落，语义不可移植到无替代内容的文本卡',
  '/api/ai/config': 'AI 配置读写接口，返回的是当前配置快照而不是可过期的结论缓存，无时效语义',
  '/api/ai/img': '静态产品图片文件服务（带扩展名白名单），按 URL 取图，不存在「旧图冒充今图」的结论性问题',
};

function listJsFiles(dir, acc) {
  const out = acc || [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return out; }
  for (const name of names) {
    if (name === 'node_modules' || name === '.git' || name === 'tmp' || name === 'data' || name === '_backup' || name === 'dialogue') continue;
    // scripts/ 是测试夹具目录：那边的 `router.get('/api/ai/...')` 全是断言里的字符串，不是生产注册点。
    // 生产注册面 = routes/ + server.js + lib/ 等（测试脚本若真起服务，也只在本机端口自测，不对外）。
    if (name === 'scripts') continue;
    const fp = path.join(dir, name);
    let st;
    try { st = fs.statSync(fp); } catch (e) { continue; }
    if (st.isDirectory()) listJsFiles(fp, out);
    else if (/\.js$/.test(name)) out.push(fp);
  }
  return out;
}

/** 扫描一组文件的 GET 注册点，返回 { hits, violations } */
function scanRouting(files) {
  const hits = {};
  const violations = [];
  const re = /router\.get\(\s*['"](\/api\/ai\/[A-Za-z0-9_-]+)/g;
  for (const fp of files) {
    const src = fs.readFileSync(fp, 'utf8');
    const marks = [];
    let m;
    while ((m = re.exec(src)) !== null) marks.push({ path: m[1], start: m.index });
    for (let i = 0; i < marks.length; i++) {
      const start = marks[i].start;
      const end = (i + 1 < marks.length) ? marks[i + 1].start : src.length;
      const block = src.slice(start, end);
      const served = block.indexOf('serveReadonlyCache') >= 0;
      const rel = path.relative(ROOT, fp).replace(/\\/g, '/') + ':' + (src.slice(0, start).split('\n').length);
      if (!hits[marks[i].path]) hits[marks[i].path] = [];
      hits[marks[i].path].push({ file: rel, served });
      if (!served && !WHITELIST[marks[i].path]) {
        violations.push({ path: marks[i].path, file: rel, why: 'GET 未过 serveReadonlyCache 且不在白名单' });
      }
    }
  }
  return { hits, violations };
}

const repoFiles = listJsFiles(ROOT);
const scan = scanRouting(repoFiles);
ok(scan.violations.length === 0,
  `仓库内所有 /api/ai/ GET 均已过闸或在白名单（扫描 ${repoFiles.length} 个 js 文件）`,
  scan.violations.map(v => v.path + ' @ ' + v.file).join(' ; '));

const missing = NINE.filter(k => {
  const hit = scan.hits['/api/ai/' + k];
  return !hit || !hit.length;
});
ok(missing.length === 0, '9 个名单接口全部存在（防改名/删点绕过扫描）', missing.join(','));

const unserved = NINE.filter(k => {
  const hit = scan.hits['/api/ai/' + k] || [];
  return hit.some(h => !h.served);
});
ok(unserved.length === 0, '9 个名单接口全部接了 serveReadonlyCache', unserved.join(','));

// 注册点必须是唯一且落在生产文件（routes/ 或 server.js）——防「同名接口在别处偷偷注册一份绕过闸」
const dupOrForeign = NINE.filter(k => {
  const hit = scan.hits['/api/ai/' + k] || [];
  if (hit.length !== 1) return true;
  return !/^(routes\/|server\.js)/.test(String(hit[0].file || '').replace(/\\/g, '/'));
});
ok(dupOrForeign.length === 0, '9 点注册点各恰好 1 处且位于 routes/ 或 server.js',
  dupOrForeign.map(k => k + ':' + JSON.stringify(scan.hits['/api/ai/' + k])).join(' ; '));

// 白名单必须带理由（有键无理由=开口子）
ok(Object.keys(WHITELIST).every(k => String(WHITELIST[k] || '').length > 20),
  '白名单每项都带书面理由（≥20 字）');

// ---------------------------------------------------------------- G6 反向自证
section('G6 反向自证：注入裸 success 必须报红（tmp 副本，仓库零触碰）');
{
  const routeFile = path.join(ROOT, 'routes', 'aiRoutes.js');
  const src = fs.readFileSync(routeFile, 'utf8');
  const broken = src.replace(
    /return serveReadonlyCache\(res, \{ policyKey: 'ai\.augment'[^\n]*\n/,
    'return res.json({ success: true, cached: true });\n'
  );
  ok(broken !== src, 'G6 预置：已在内存副本里把 augment 换回裸 res.json');
  const tmpFile = path.join(TMP, 'aiRoutes_broken.js');
  fs.writeFileSync(tmpFile, broken, 'utf8');
  const res2 = scanRouting([tmpFile]);
  ok(res2.violations.length >= 1, 'G6 反向演练：扫描必须报红（否则守卫是假的）',
    JSON.stringify(res2.violations));
  ok(res2.violations.some(v => v.path === '/api/ai/augment'), 'G6 报红定位到被注入的 /api/ai/augment');

  // 仓库源码必须未被改动：重新读原文，仍含 serveReadonlyCache
  const after = fs.readFileSync(routeFile, 'utf8');
  ok(after === src && after.indexOf("policyKey: 'ai.augment'") >= 0,
    'G6 仓库源码零触碰（原文与注入前逐字节一致）');
}

// ---------------------------------------------------------------- 扩展：夹具隔离 + 前端红线
section('扩展：夹具隔离与前端「过期不自动 POST」红线');
{
  ok(path.resolve(config.CACHE_DIR) === path.resolve(TMP),
    'SA_AI_CACHE_DIR 生效：CACHE_DIR 指向 tmp 夹具目录（真实 data/ai_cache 零写入）',
    config.CACHE_DIR);
  ok(path.resolve(config.CACHE_DIR).indexOf(path.join(ROOT, 'data')) !== 0,
    'CACHE_DIR 不在仓库 data 目录下', config.CACHE_DIR);

  const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  // 截出 loadCapitalCardSummary 函数体（到下一个同级方法前）
  const startIdx = appSrc.indexOf('async loadCapitalCardSummary(');
  ok(startIdx > 0, '前端存在 loadCapitalCardSummary');
  const tail = appSrc.slice(startIdx);
  const endIdx = tail.indexOf('\n  renderVolumeEngine(');
  const loadBody = endIdx > 0 ? tail.slice(0, endIdx) : tail.slice(0, 3000);
  ok(loadBody.indexOf('method: \'POST\'') < 0 && loadBody.indexOf('method: "POST"') < 0,
    'loadCapitalCardSummary 内没有任何 POST（读缓存函数绝不自动生成）');
  ok(loadBody.indexOf('契约红线') >= 0 && loadBody.indexOf("status: 'empty'") >= 0,
    '读缓存函数：过期早返回 + 无内容走 empty 态（两条都不落 POST）');

  // [第144条] 本地生成链已清理：不再有「生成/重新生成」按钮或触发入口，只读空态保留
  const paintIdx = appSrc.indexOf('_paintCapitalSummaryFreshness(block) {');
  ok(paintIdx > 0, '存在 _paintCapitalSummaryFreshness（黄条/角标渲染）');
  const paintBody = paintIdx > 0 ? appSrc.slice(paintIdx, paintIdx + 2500) : '';
  ok(!/capSummaryRegenBtn|_triggerCapitalCardSummary/.test(paintBody) && paintBody.includes('暂无本地旧缓存（只读，非外部答案）'),
    '第144条：资金总结只读渲染不再含生成按钮/触发入口，空态保持只读文案');

  const postUrlCount = (appSrc.match(/fetch\('\/api\/ai\/capital-card-summary'/g) || []).length;
  ok(postUrlCount === 0, `第144条：前端不再 POST 资金总结接口（实测 ${postUrlCount}，应为 0）`);
  ok(appSrc.indexOf('expired: j.expired === true') >= 0, 'GET 命中时把 expired 记进状态（供黄条用）');
  ok(appSrc.indexOf("status: 'empty'") >= 0, '无内容态用 empty，不落到 POST');
  ok(appSrc.indexOf('不会自动重新生成') >= 0, '黄条文案明示「不会自动重新生成」');

  const deepSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'deepCharts.js'), 'utf8');
  ok(deepSrc.indexOf("' · 已超7天'") < 0, '旧「· 已超7天」双标文案已移除（注释里提到不算）');
  ok(deepSrc.indexOf('不会自动重新生成') >= 0, '全卡总结角标与统一口径合流');

  // 守卫自身：不得写真实缓存目录
  ok(__filename.indexOf('test_cache_freshness') >= 0, '脚本自识别');
}

// ---------------------------------------------------------------- 汇总
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 清理失败不判红 */ }
console.log(`\n[test_cache_freshness] ${total - failed}/${total} 通过${failed ? '，失败 ' + failed : ''}`);
process.exit(failed ? 1 : 0);
