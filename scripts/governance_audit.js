/**
 * 治理体检（只读基线扫描）—— 第 96 条 工作台治理 S1'
 * --------------------------------------------------------------
 * 运行：node scripts/governance_audit.js            # 只打印摘要，不写任何文件
 *      node scripts/governance_audit.js --json     # 打印完整 JSON（仍不写盘）
 *
 * 设计约束（07 v1 §二 S1' / C6）：
 *  - 零网络、只读：本脚本**任何情况下都不写文件**；基线唯一写入口是
 *    scripts/test_governance_guard.js 的 --rebase="理由"。
 *  - 导出 scan({ root })：root 可覆盖项目根，供 A3 夹具（tmp/r96-fixture/）自测。
 *  - 扫描排除：tmp/ data/ logs/ node_modules/ .git/
 *
 * 指标口径（写死在此，同时写进 baseline.scope / baseline.method）：
 *  1) 样式（scope = public/*.html + public/js/*.js，含子目录）
 *     - styleBlocks: /<style\b/g 命中数
 *     - inlineStyle: /(?:^|\s)style=/gm 命中数
 *     - hexColors  : /#[0-9a-fA-F]{6}\b/g 命中次数；hexUnique = 小写去重后的值个数
 *     - public/css/style.css 不计入（单文件集中样式，非「各写一套」）
 *  2) 硬编码（代理抽样，proxySample=true）
 *     - \b3005\b 分两栏：business = server.js + lib/** + routes/** + public/**
 *       scripts = scripts/**（只观察，不设闸）
 *  3) 重复逻辑（代理抽样，proxySample=true）
 *     - 五个 helper 的 `function 名(` 声明文件数；递归 lib/ public/js/ scripts/ routes/ + server.js
 *     - 只统计 .js（排除 .bak/.tmp），不把 `const esc =` 之类箭头定义算进来
 *  4) 冗余 fallback（只读复用既有基线，不重造判定）
 *     - 读 docs/swallow-catch-baseline.json 的 total / routeTotal / perFile 文件数
 *     - observations.fallback：/fallback|兜底/ 的命中文件与行号（只观察、不设闸、不自动删）
 *  5) 文档老化
 *     - rootMd / docsTopMd / docsRecursiveMd / dialogueNumbered / indexActive
 *     - staleCandidates：已知过期候补（本轮只登记，不改）
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const EXCLUDE_DIRS = new Set(['tmp', 'data', 'logs', 'node_modules', '.git']);

const SCOPE_NOTE = {
  styleRoots: ['public/*.html', 'public/js/**/*.js'],
  helperRoots: ['lib/**/*.js', 'public/js/**/*.js', 'scripts/**/*.js', 'routes/**/*.js', 'server.js'],
  hardcodeBusiness: ['server.js', 'lib/**/*.js', 'routes/**/*.js', 'public/**/*.js'],
  hardcodeScripts: ['scripts/**/*.js'],
  excluded: ['tmp/', 'data/', 'logs/', 'node_modules/', '.git/'],
};

const METHOD_NOTE = {
  styleBlocks: 'count of /<style\\b/g',
  inlineStyle: 'count of /(?:^|\\s)style=/gm',
  hexColors: 'count of /#[0-9a-fA-F]{6}\\b/g; hexUnique = lowercase dedup',
  hardcode3005: 'count of /\\b3005\\b/g, split business vs scripts (proxy sample)',
  helperFiles: 'count of distinct .js files declaring /function <name>\\s*\\(/ (proxy sample)',
  swallowCatch: 'read-only from docs/swallow-catch-baseline.json',
  fallbackKeywords: '/fallback|兜底/gi hits (observation only, no gate)',
};

const HELPERS = ['ensureDir', 'localDate', 'readCache', 'writeCache', 'esc'];

// 量具自身排除：本文件与守卫脚本里必然出现 "3005" 与 "fallback/兜底" 字面量
// （正则与注释），不排除会让「每次新增量具」都误报指标上涨。只排除这两个量具文件，
// 不排除任何业务文件；排除项写入 baseline.scope.excludedSelf 供审计核对。
const SELF_INSTRUMENTS = ['scripts/governance_audit.js', 'scripts/test_governance_guard.js', 'scripts/governance_fallback_audit.js'];

function posix(p) { return p.split(path.sep).join('/'); }

function walkFiles(root, dirRel, out, filter) {
  const abs = path.join(root, dirRel);
  let ents;
  try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch (e) { return out; }
  for (const ent of ents) {
    if (EXCLUDE_DIRS.has(ent.name)) continue;
    const rel = dirRel ? path.join(dirRel, ent.name) : ent.name;
    if (ent.isDirectory()) walkFiles(root, rel, out, filter);
    else if (filter(rel)) out.push(posix(rel));
  }
  return out;
}

function readText(root, rel) {
  try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch (e) { return null; }
}

function countMatches(text, re) {
  const m = text.match(re);
  return m ? m.length : 0;
}

function lineOf(src, idx) { return src.slice(0, idx).split('\n').length; }

function gitInfo(root) {
  const info = { head: null, dirtyCount: null };
  try {
    info.head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const st = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
    info.dirtyCount = st.split('\n').filter(Boolean).length;
  } catch (e) { /* 夹具或非 git 目录：留 null */ }
  return info;
}

function scan(opts = {}) {
  const root = opts.root ? path.resolve(opts.root) : path.join(__dirname, '..');

  // ---- 1) 样式（HTML + JS 同一 scope）----
  const htmlFiles = walkFiles(root, 'public', [], (rel) => rel.endsWith('.html'))
    .filter((rel) => !rel.startsWith('public/js/'));
  const jsFiles = walkFiles(root, 'public/js', [], (rel) => rel.endsWith('.js'));

  const stylePerFile = {};
  let styleBlocks = 0, inlineStyle = 0, hexColors = 0;
  const hexSet = new Set();
  for (const rel of [...htmlFiles, ...jsFiles]) {
    const text = readText(root, rel);
    if (text == null) continue;
    const sb = countMatches(text, /<style\b/g);
    const is = countMatches(text, /(?:^|\s)style=/gm);
    const hexes = text.match(/#[0-9a-fA-F]{6}\b/g) || [];
    hexes.forEach((h) => hexSet.add(h.toLowerCase()));
    if (sb || is || hexes.length) {
      stylePerFile[rel] = { styleBlocks: sb, inlineStyle: is, hexColors: hexes.length };
    }
    styleBlocks += sb; inlineStyle += is; hexColors += hexes.length;
  }

  // ---- 2) 硬编码（代理抽样）----
  const businessFiles = [
    ...walkFiles(root, 'lib', [], (rel) => rel.endsWith('.js')),
    ...walkFiles(root, 'routes', [], (rel) => rel.endsWith('.js')),
    ...walkFiles(root, 'public', [], (rel) => rel.endsWith('.js') || rel.endsWith('.html')),
  ];
  if (fs.existsSync(path.join(root, 'server.js'))) businessFiles.push('server.js');
  const scriptFiles = walkFiles(root, 'scripts', [], (rel) => rel.endsWith('.js'));
  const measuredScripts = scriptFiles.filter((rel) => !SELF_INSTRUMENTS.includes(rel));

  let business3005 = 0, scripts3005 = 0;
  const hardcodePerFile = {};
  for (const rel of businessFiles) {
    const text = readText(root, rel);
    if (text == null) continue;
    const n = countMatches(text, /\b3005\b/g);
    if (n) { hardcodePerFile[rel] = n; business3005 += n; }
  }
  for (const rel of measuredScripts) {
    const text = readText(root, rel);
    if (text == null) continue;
    const n = countMatches(text, /\b3005\b/g);
    if (n) { hardcodePerFile[rel] = n; scripts3005 += n; }
  }

  // ---- 3) 重复逻辑（代理抽样）----
  const helperFiles = {};
  for (const name of HELPERS) {
    const re = new RegExp('function\\s+' + name + '\\s*\\(', 'g');
    const files = new Set();
    const pool = [
      ...walkFiles(root, 'lib', [], (rel) => rel.endsWith('.js')),
      ...walkFiles(root, 'public/js', [], (rel) => rel.endsWith('.js')),
      ...scriptFiles,
      ...walkFiles(root, 'routes', [], (rel) => rel.endsWith('.js')),
    ];
    if (fs.existsSync(path.join(root, 'server.js'))) pool.push('server.js');
    for (const rel of pool) {
      const text = readText(root, rel);
      if (text == null) continue;
      re.lastIndex = 0;
      if (re.test(text)) files.add(rel);
    }
    helperFiles[name] = files.size;
  }

  // ---- 4) 冗余 fallback（复用既有基线 + 只观察）----
  let swallow = { total: null, routeTotal: null, files: null, generated: null };
  const swallowPath = path.join(root, 'docs', 'swallow-catch-baseline.json');
  if (fs.existsSync(swallowPath)) {
    try {
      const j = JSON.parse(fs.readFileSync(swallowPath, 'utf8'));
      swallow = {
        total: j.total, routeTotal: j.routeTotal,
        files: j.perFile ? Object.keys(j.perFile).length : null,
        generated: j.generated || null,
      };
    } catch (e) { swallow.error = String(e.message || e); }
  }
  const fallbackHits = [];
  for (const rel of [...businessFiles, ...measuredScripts]) {
    const text = readText(root, rel);
    if (text == null) continue;
    const lines = [];
    text.split('\n').forEach((ln, i) => { if (/fallback|兜底/i.test(ln)) lines.push(i + 1); });
    if (lines.length) fallbackHits.push({ file: rel, count: lines.length, sampleLines: lines.slice(0, 5) });
  }
  fallbackHits.sort((a, b) => b.count - a.count);

  // ---- 5) 文档老化 ----
  const rootMd = fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => e.name).sort();
  const docsTop = (() => {
    try {
      return fs.readdirSync(path.join(root, 'docs'), { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => e.name).sort();
    } catch (e) { return []; }
  })();
  const docsRecursive = walkFiles(root, 'docs', [], (rel) => rel.endsWith('.md'));
  const dialogueDirs = (() => {
    try {
      return fs.readdirSync(path.join(root, 'dialogue'), { withFileTypes: true })
        .filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (e) { return []; }
  })();
  const numbered = dialogueDirs.filter((n) => /^\d{2,}-/.test(n)).sort();
  const indexText = readText(root, 'dialogue/INDEX.md') || '';
  const indexActive = indexText.split('\n').filter((ln) => /\|\s*active\s*\|\s*$/.test(ln)).length;

  // [102六期 C8] 102 归档清理后归零；以后新过期候选靠人工盘点或另立条。
  // 注意：候选检测能力退场，不是增强（不自动发现新过期文档）。
  const staleCandidates = [].filter((rel) => fs.existsSync(path.join(root, rel)));

  const git = gitInfo(root);

  return {
    root: '.',
    generatedAt: new Date().toISOString(),
    head: git.head,
    dirtyCount: git.dirtyCount,
    proxySample: true,
    scope: { ...SCOPE_NOTE, excludedSelf: SELF_INSTRUMENTS },
    method: METHOD_NOTE,
    totals: {
      styleBlocks, inlineStyle, hexColors, hexUnique: hexSet.size,
      business3005, scripts3005,
      helperFiles,
      rootMd: rootMd.length,
    },
    perFile: { style: stylePerFile, hardcode: hardcodePerFile },
    helpers: helperFiles,
    docs: {
      rootMd,
      docsTopMd: docsTop.length,
      docsRecursiveMd: docsRecursive.length,
      dialogueNumbered: numbered.length,
      dialogueDirsTotal: dialogueDirs.length,
      indexActive,
      staleCandidates,
    },
    observations: {
      swallowCatch: swallow,
      fallback: {
        note: '仅观察，不设硬闸、不自动删除（07 v1 §二 S1\'.4 / A11）',
        files: fallbackHits.length,
        top: fallbackHits.slice(0, 20),
      },
    },
  };
}

function printSummary(r) {
  const t = r.totals;
  console.log('[governance_audit] 只读体检（不写任何文件）');
  console.log(`  1) 样式  HTML+JS：<style> ${t.styleBlocks} 处 / 内联 style= ${t.inlineStyle} 处 / 裸 hex ${t.hexColors} 次（唯一 ${t.hexUnique}）`);
  console.log(`  2) 硬编码 \\b3005\\b：业务面 ${t.business3005} 处 / scripts ${t.scripts3005} 处（代理抽样）`);
  console.log(`  3) 重复声明：${HELPERS.map((n) => `${n} ${t.helperFiles[n]}`).join(' / ')}（代理抽样，只认 function 名(）`);
  const sw = r.observations.swallowCatch;
  console.log(`  4) 冗余 fallback：空 catch 基线 total=${sw.total} route=${sw.routeTotal}（复用既有守卫）；fallback 关键词命中文件 ${r.observations.fallback.files} 个（只观察）`);
  const d = r.docs;
  console.log(`  5) 文档：根 .md ${t.rootMd} / docs 顶层 ${d.docsTopMd} / docs 递归 ${d.docsRecursiveMd} / dialogue 编号目录 ${d.dialogueNumbered}（总 ${d.dialogueDirsTotal}）/ INDEX active ${d.indexActive}`);
  console.log(`  staleCandidates：${d.staleCandidates.join('、') || '（无）'}`);
  console.log(`  head=${r.head || 'n/a'} dirtyCount=${r.dirtyCount == null ? 'n/a' : r.dirtyCount}`);
}

if (require.main === module) {
  const wantJson = process.argv.includes('--json');
  const rootArg = process.argv.find((a) => a.startsWith('--root='));
  const opts = rootArg ? { root: rootArg.slice('--root='.length) } : {};
  const res = scan(opts);
  if (wantJson) console.log(JSON.stringify(res, null, 2));
  else printSummary(res);
}

module.exports = { scan, HELPERS, SCOPE_NOTE, METHOD_NOTE };