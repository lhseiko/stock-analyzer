/**
 * 治理棘轮守卫 —— 第 96 条 工作台治理 S2'
 * --------------------------------------------------------------
 * 运行：node scripts/test_governance_guard.js
 *      node scripts/test_governance_guard.js --rebase="非空理由"
 *      node scripts/test_governance_guard.js --root=<夹具根>
 *
 * 机制（07 v1 §二 S2' / C6 / C8）：
 *  - 基线不存在 → 调 scan({root}) 写 docs/governance-baseline.json（reason:'initial'）后通过；
 *  - 基线存在   → 默认**只校验、绝不改基线**；
 *  - 唯一写入口 = --rebase="非空理由"：重写基线并记 rebaseReason / rebasedAt / old / new；
 *    空理由或缺理由直接拒绝（exit 1）。
 *  - --root 供 A3 夹具（tmp/r96-fixture/）自测：tmp/ 在主仓扫描排除名单内，
 *    夹具必须自带基线并指定自己的 root 才看得到。
 *
 * 硬闸（不得增加；总数或任一文件级计数增加即失败）：
 *  - 样式三项（HTML+JS）：styleBlocks / inlineStyle / hexColors（hexUnique 仅信息）
 *  - business3005（业务面；scripts 只观察）
 *  - helperFiles 五名（ensureDir/localDate/readCache/writeCache/esc）
 *  - 根目录 .md 文件数 ≤ 5
 * 不设硬闸（信息项）：scripts3005、fallback 关键词、docs 递归数、dialogue 数、INDEX active。
 */
const fs = require('fs');
const path = require('path');
const { scan, HELPERS } = require('./governance_audit');

const ROOT_DEFAULT = path.join(__dirname, '..');

function argValue(argv, name) {
  const hit = argv.find((a) => a === name || a.startsWith(name + '='));
  if (!hit) return null;
  const eq = hit.indexOf('=');
  return eq === -1 ? '' : hit.slice(eq + 1);
}

function main(argv = process.argv.slice(2)) {
  const root = argValue(argv, '--root') || ROOT_DEFAULT;
  const rebase = argValue(argv, '--rebase');
  const baselinePath = path.join(root, 'docs', 'governance-baseline.json');
  const snap = scan({ root });

  let pass = 0, fail = 0;
  const okLine = (m) => { pass++; console.log('  ✓ ' + m); };
  const badLine = (m) => { fail++; console.log('  ✗ ' + m); };

  const flat = {
    styleBlocks: snap.totals.styleBlocks,
    inlineStyle: snap.totals.inlineStyle,
    hexColors: snap.totals.hexColors,
    hexUnique: snap.totals.hexUnique,
    business3005: snap.totals.business3005,
    scripts3005: snap.totals.scripts3005,
    helperFiles: snap.totals.helperFiles,
    rootMd: snap.totals.rootMd,
    docsRecursiveMd: snap.docs.docsRecursiveMd,
    dialogueNumbered: snap.docs.dialogueNumbered,
    indexActive: snap.docs.indexActive,
  };

  const payload = {
    generated: snap.generatedAt,
    asOf: new Date().toISOString(),
    head: snap.head,
    dirtyCount: snap.dirtyCount,
    proxySample: snap.proxySample,
    scope: snap.scope,
    method: snap.method,
    totals: flat,
    perFile: snap.perFile,
    helpers: snap.helpers,
    docs: snap.docs,
    observations: snap.observations,
  };

  // ── 唯一写入口：--rebase ──
  if (rebase !== null) {
    const reason = String(rebase).trim();
    if (!reason) {
      console.log('[governance_guard] --rebase 需要非空理由，例如 --rebase="本轮合法新增 3 处样式"');
      console.log('\n===== 治理棘轮：通过 0 / 失败 1 =====');
      return 1;
    }
    let old = null;
    if (fs.existsSync(baselinePath)) {
      try { old = JSON.parse(fs.readFileSync(baselinePath, 'utf8')).totals || null; } catch (e) { old = null; }
    }
    payload.reason = reason;
    payload.rebaseReason = reason;
    payload.rebasedAt = payload.asOf;
    payload.old = old;
    payload.new = flat;
    fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
    fs.writeFileSync(baselinePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    console.log(`[governance_guard] 已按理由重写基线：${path.relative(root, baselinePath) || baselinePath}`);
    console.log(`  理由：${reason}`);
    console.log(`  旧：${old ? JSON.stringify(old) : '（无基线）'}`);
    console.log(`  新：${JSON.stringify(flat)}`);
    console.log('\n===== 治理棘轮：通过 1 / 失败 0（REBASE） =====');
    return 0;
  }

  // ── 首次：无基线 → 建立 ──
  if (!fs.existsSync(baselinePath)) {
    payload.reason = 'initial';
    payload.rebaseReason = 'initial';
    payload.rebasedAt = payload.asOf;
    payload.old = null;
    payload.new = flat;
    fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
    fs.writeFileSync(baselinePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    console.log(`[governance_guard] 首次运行：已建立基线 ${path.relative(root, baselinePath)}（reason=initial）`);
    console.log(`  ${JSON.stringify(flat)}`);
    console.log('\n===== 治理棘轮：通过 1 / 失败 0（基线初建） =====');
    return 0;
  }

  // ── 有基线：只校验 ──
  let base;
  try { base = JSON.parse(fs.readFileSync(baselinePath, 'utf8')); } catch (e) {
    console.log(`[governance_guard] 基线 JSON 解析失败：${e.message}`);
    console.log('\n===== 治理棘轮：通过 0 / 失败 1 =====');
    return 1;
  }
  const bt = base.totals || {};
  console.log(`[governance_guard] 基线：generated=${base.generated} head=${base.head || 'n/a'} dirty=${base.dirtyCount == null ? 'n/a' : base.dirtyCount}`);
  console.log(`[governance_guard] 当前：head=${snap.head || 'n/a'} dirty=${snap.dirtyCount == null ? 'n/a' : snap.dirtyCount}`);

  // 1) 样式三项（总数）
  for (const key of ['styleBlocks', 'inlineStyle', 'hexColors']) {
    const now = flat[key], was = bt[key];
    if (was == null) { okLine(`${key}: 基线无该项（跳过，可在下次 --rebase 收编）now=${now}`); continue; }
    if (now > was) badLine(`${key} 增加：${was} → ${now}（+${now - was}）`);
    else okLine(`${key}: ${now} ≤ ${was}`);
  }

  // 2) 样式三项（文件级）
  const baseStyle = (base.perFile && base.perFile.style) || {};
  const nowStyle = snap.perFile.style || {};
  const styleWorse = [];
  for (const [f, v] of Object.entries(nowStyle)) {
    const b = baseStyle[f] || { styleBlocks: 0, inlineStyle: 0, hexColors: 0 };
    if (v.styleBlocks > b.styleBlocks) styleWorse.push(`${f} <style> ${b.styleBlocks}→${v.styleBlocks}`);
    if (v.inlineStyle > b.inlineStyle) styleWorse.push(`${f} style= ${b.inlineStyle}→${v.inlineStyle}`);
    if (v.hexColors > b.hexColors) styleWorse.push(`${f} hex ${b.hexColors}→${v.hexColors}`);
  }
  if (styleWorse.length) badLine(`文件级样式增加：${styleWorse.join('；')}`);
  else okLine(`文件级样式未增加（${Object.keys(nowStyle).length} 个文件逐一对齐基线）`);

  // 3) 业务面 3005
  const nowBiz = flat.business3005, wasBiz = bt.business3005;
  if (wasBiz == null) okLine(`business3005: 基线无该项（跳过）now=${nowBiz}`);
  else if (nowBiz > wasBiz) badLine(`business3005 增加：${wasBiz} → ${nowBiz}`);
  else okLine(`business3005: ${nowBiz} ≤ ${wasBiz}`);

  const baseHc = (base.perFile && base.perFile.hardcode) || {};
  const nowHc = snap.perFile.hardcode || {};
  const bizWorse = [];
  for (const [f, n] of Object.entries(nowHc)) {
    if (f.startsWith('scripts/')) continue; // scripts 只观察
    const b = baseHc[f] || 0;
    if (n > b) bizWorse.push(`${f} ${b}→${n}`);
  }
  if (bizWorse.length) badLine(`文件级业务面 3005 增加：${bizWorse.join('；')}`);
  else okLine('文件级业务面 3005 未增加');

  // 4) helper 重复声明
  for (const name of HELPERS) {
    const now = flat.helperFiles[name], was = bt.helperFiles ? bt.helperFiles[name] : undefined;
    if (was == null) { okLine(`helper ${name}: 基线无该项（跳过）now=${now}`); continue; }
    if (now > was) badLine(`helper ${name} 声明文件数增加：${was} → ${now}`);
    else okLine(`helper ${name}: ${now} ≤ ${was}`);
  }

  // 5) 根目录 .md
  const wasRoot = bt.rootMd;
  if (wasRoot == null) okLine(`rootMd: 基线无该项（跳过）now=${flat.rootMd}`);
  else if (flat.rootMd > wasRoot) badLine(`根目录 .md 增加：${wasRoot} → ${flat.rootMd}（新文档请放 docs/ 或 dialogue/）`);
  else okLine(`rootMd: ${flat.rootMd} ≤ ${wasRoot}`);

  // 信息项（不设闸）
  console.log(`  · 信息项（不设闸）：scripts3005=${flat.scripts3005} / docs 递归 md=${flat.docsRecursiveMd} / dialogue 编号目录=${flat.dialogueNumbered} / INDEX active=${flat.indexActive} / hexUnique=${flat.hexUnique}`);
  const fb = snap.observations && snap.observations.fallback;
  if (fb) console.log(`  · 观察项：fallback 关键词命中文件 ${fb.files} 个（不设闸、不自动删）；空 catch 基线 total=${snap.observations.swallowCatch.total} route=${snap.observations.swallowCatch.routeTotal}`);

  if (fail === 0) console.log('[governance_guard] 基线未被修改（只校验）');
  console.log(`\n===== 治理棘轮：通过 ${pass} / 失败 ${fail} =====`);
  return fail === 0 ? 0 : 1;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = { main };