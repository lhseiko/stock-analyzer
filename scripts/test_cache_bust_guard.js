/**
 * 缓存破坏守卫（零网络）
 * --------------------------------------------------------------
 * 运行： node scripts/test_cache_bust_guard.js
 * 防御 R11：?v= 忘更 / 文件不在 FRONTEND_BUST_FILES / SCHEMA_VERSION 忘升
 *         → 浏览器沿用旧缓存（deepCharts 三个月前科）。
 * 守护点：public 下所有 HTML 引用的本地 /js/*.js 与 /css/*.css 必须带 ?v= 戳；
 *         FRONTEND_BUST_FILES 名单里的 js/css 必须仍被某 HTML 实际引用（避免脱节死名单）。
 * vendor/ 第三方库（echarts 等）不参与戳校验（有 CDN 兜底，版本恒定）。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

let pass = 0, fail = 0, warn = 0;
function ok(c, m) { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } }
function info(c, m) { if (c) { pass++; console.log('  ✓', m); } else { warn++; console.log('  ⚠', m); } }

// 1) 解析 server.js 中的 FRONTEND_BUST_FILES 名单
const bustMatch = serverSrc.match(/FRONTEND_BUST_FILES\s*=\s*new\s+Set\(\s*\[([\s\S]*?)\]\s*\)/);
ok(!!bustMatch, 'server.js 中存在 FRONTEND_BUST_FILES 定义');
const bustSet = new Set();
if (bustMatch) {
  const items = bustMatch[1].match(/'([^']+)'/g) || [];
  items.forEach(i => bustSet.add(i.slice(1, -1)));
}
console.log(`\n[1] FRONTEND_BUST_FILES 含 ${bustSet.size} 项`);

// 2) 扫描 public 下所有 html 的本地 js/css 引用
const publicDir = path.join(ROOT, 'public');
const htmlFiles = fs.existsSync(publicDir)
  ? fs.readdirSync(publicDir).filter(f => f.endsWith('.html'))
  : [];
console.log(`\n[2] 扫描 public/*.html（${htmlFiles.length} 个）的本地脚本/样式引用`);

// [第74条 B4-C] 负向断言 (?<![-\w])：只认真正的 src= / href= 属性名，
//   不让 data-src= / data-href= 这类业务属性被误当成静态资源引用（否则会把业务参数混进版本比对）
const refRe = /(?<![-\w])(?:src|href)\s*=\s*["']([^"']+\.(?:js|css)(?:\?[^"']*)?)["']/g;
const canon = s => s.replace(/^\.?\//, '');
// [第74条] 名单项与 html 引用口径统一（名单写 '/js/app.js'、html 写 'js/app.js'），
//   否则「非名单内但带戳」会把全部引用都算进去，读数失真
const bustSetNorm = new Set(Array.from(bustSet).map(canon));
let totalRefs = 0, missingV = 0, notInBust = 0;
const problems = [];
const referenced = new Set();
for (const hf of htmlFiles) {
  const html = fs.readFileSync(path.join(publicDir, hf), 'utf8');
  refRe.lastIndex = 0;
  let m;
  while ((m = refRe.exec(html))) {
    const ref = m[1];
    if (/^https?:\/\//.test(ref)) continue;        // 跳过外链
    if (/vendor\//.test(ref)) continue;            // 第三方库不参与戳校验
    const hasV = /[?&]v=/.test(ref);
    totalRefs++;
    referenced.add(canon(ref.split('?')[0]));
    if (!hasV) { missingV++; problems.push(`${hf}: 引用 ${ref} 缺少 ?v= 戳`); }
    else if (!bustSetNorm.has(canon(ref.split('?')[0]))) { notInBust++; }
  }
}

ok(missingV === 0, `所有本地 js/css 引用均带 ?v= 戳（共 ${totalRefs} 处，缺戳 ${missingV} 处）`);
problems.forEach(p => console.log('     -', p));
console.log(`  ℹ 非 FRONTEND_BUST_FILES 名单内但已带 ?v= 的引用 ${notInBust} 处（HTML 作者显式带戳，可接受）`);

// 3) 反向：BUST 名单里的 js/css 至少应在某 html 被引用（避免死名单 / 脱节）
let deadBust = 0;
for (const b of bustSet) {
  if ((b.endsWith('.js') || b.endsWith('.css')) && !referenced.has(canon(b))) {
    deadBust++;
    console.log(`     - BUST 项 ${b} 未在任一 public html 中被引用`);
  }
}
info(deadBust === 0, `FRONTEND_BUST_FILES 中的 js/css 均被引用（脱节 ${deadBust} 项）`);

// 4) [第74条 B4-A] APP_VERSION 与所有 html 静态 ?v= 必须逐字相同
//    —— 这是 73 条黄条不可见的第二潜在坑：server 顶回的版本号与页面写的版本号不一致，
//    浏览器就会一直拿旧缓存。旧守卫只看「有没有戳」，不看「戳是不是这个版本」。
console.log('\n[4] APP_VERSION 与静态 ?v= 的一致性');
const verMatch = serverSrc.match(/(?:const|let|var)\s+APP_VERSION\s*=\s*['"]([^'"]+)['"]/);
ok(!!verMatch, 'server.js 中存在 APP_VERSION 定义');
const APP_VERSION = verMatch ? verMatch[1] : null;
if (APP_VERSION) {
  let badV = 0;
  for (const hf of htmlFiles) {
    const html = fs.readFileSync(path.join(publicDir, hf), 'utf8');
    refRe.lastIndex = 0;
    let m;
    while ((m = refRe.exec(html))) {
      const ref = m[1];
      if (/^https?:\/\//.test(ref) || /vendor\//.test(ref)) continue;
      const vm = ref.match(/[?&]v=([^&"']+)/);
      if (!vm) continue;
      if (vm[1] !== APP_VERSION) {
        badV++;
        if (badV <= 5) console.log(`     - ${hf}: ${ref.split('?')[0]} 的 v=${vm[1]} ≠ APP_VERSION=${APP_VERSION}`);
      }
    }
  }
  ok(badV === 0, `所有静态 ?v= 与 APP_VERSION 逐字相同（APP_VERSION=${APP_VERSION}，不一致 ${badV} 处）`);
}

// 5) [第74条 B4-B] JS 改动必须伴随 html 改动（同一次 diff 内）
//    只告警不判错：纯 JS 内部重构也可能不需要升版；但「改了 js、html 一处没动」正是
//    73 条那种「用户看不到修好」的形态，必须留痕给人看。
console.log('\n[5] JS 改动是否伴随 html 改动（同 diff）');
try {
  const { execSync } = require('child_process');
  const changed = execSync('git diff --name-only HEAD', { cwd: ROOT, encoding: 'utf8' })
    .split('\n').map(s => s.trim()).filter(Boolean);
  const jsChanged = changed.filter(f => /^public\/js\/.+\.js$/.test(f));
  const htmlChanged = changed.filter(f => /^public\/.*\.html$/.test(f));
  if (jsChanged.length && !htmlChanged.length) {
    warn++; console.log('  ⚠ 有计划内的 JS 改动但没有任何 html 改动（未升 ?v=，浏览器可能沿用旧文件）：');
    jsChanged.forEach(f => console.log('     -', f));
  } else {
    pass++; console.log(`  ✓ JS 改动与 html 改动配对正常（js ${jsChanged.length} 个 / html ${htmlChanged.length} 个）`);
  }
} catch (e) {
  warn++; console.log('  ⚠ 无法读取 git diff（非仓库或 git 不可用），跳过第 5 项');
}

// 6) [第74条 B4-C] 只认 src= / href=，不把业务参数算进比对
//    反例：/api/deep-analysis/601318?v=123 这类接口参数不是静态资源戳，不能被当成版本戳比对。
console.log('\n[6] 比对口径：只认 src= / href=');
{
  const probe = '<span data-src="a.js?v=9"></span><script src="b.js?v=2"></script><link href="c.css?v=3">';
  refRe.lastIndex = 0;
  const got = [];
  let m;
  while ((m = refRe.exec(probe))) got.push(m[1]);
  ok(got.length === 2 && got[0] === 'b.js?v=2' && got[1] === 'c.css?v=3',
    'refRe 只命中 src= / href= 的静态资源引用（data-src 等业务参数不计入）');
}

console.log(`\n===== 缓存破坏守卫：通过 ${pass} / 警告 ${warn} / 失败 ${fail} =====`);
process.exit(fail ? 1 : 0);
