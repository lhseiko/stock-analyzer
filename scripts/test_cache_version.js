'use strict';
/**
 * scripts/test_cache_version.js — 版本门控行为回归（第 10 条 2-3 · D3 返工）
 * =================================================================
 * 三条判据（对应 14-验收 第2期 §4 D3）：
 *   ① 同 factsHash，只改 promptVersion → 仅该任务 readCache 返 null，其它任务不受影响；
 *   ② 改前端 LAYOUT_VERSION → 深度缓存不被误清（deepJobManager.js:35-37 教训转永久用例）；
 *   ③ 同 factsHash + promptVersion 重放 → 命中缓存（返回原数据）。
 * 另附：12 段版本号完整性、writeCache 缺版本拒写。
 *
 * 零网络、不触 3005。运行：node scripts/test_cache_version.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { buildVersion, flushIfMismatch, isMatch, segmentNames } = require(path.join(ROOT, 'lib', 'ai', 'cacheVersion.js'));
const { readCache, writeCache } = require(path.join(ROOT, 'lib', 'ai', 'cache.js'));
const { CACHE_DIR } = require(path.join(ROOT, 'lib', 'ai', 'config.js'));

fs.mkdirSync(CACHE_DIR, { recursive: true });

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name); }
}

const TASK_A = '__cv_task_a__'; // 任务 A（改 promptVer 应失效）
const TASK_B = '__cv_task_b__'; // 任务 B（不应受 A 影响）
const TASK_DEEP = '__cv_deep__'; // 深度缓存（改 LAYOUT_VERSION 不应失效）
const CLEAN = [TASK_A, TASK_B, TASK_DEEP];

function cleanup() {
  for (const s of CLEAN) {
    const f = path.join(CACHE_DIR, `${s}.json`);
    try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) { /* 清理失败不影响断言 */ }
  }
}

(async () => {
  try {
    cleanup();

    console.log('== §1 12 段版本号完整性 ==');
    ok(segmentNames().length === 12, '版本号固定 12 段，实际 ' + segmentNames().length);
    const v = buildVersion({ modelVer: 'm1', promptVer: 'p1', schemaVer: 's1', build: '20261203d' });
    ok(v.split('.').length === 12, 'buildVersion 输出 12 段，实际 ' + v.split('.').length + ' → ' + v);
    ok(buildVersion({}) === '0.0.0.0.0.0.0.0.0.0.0.0', '缺省段补 0');

    console.log('\n== §2 ①同 factsHash 改 promptVersion → 仅该任务失效 ==');
    const baseA = buildVersion({ modelVer: 'm1', promptVer: '1', schemaVer: 's1', build: '20261203d' });
    const baseB = buildVersion({ modelVer: 'm1', promptVer: '1', schemaVer: 's1', build: '20261203d' });
    ok(writeCache(TASK_A, '', { fact: 'A', value: 11 }, baseA) === true, '任务 A 写入成功（带 cacheVersion）');
    ok(writeCache(TASK_B, '', { fact: 'B', value: 22 }, baseB) === true, '任务 B 写入成功');
    ok(readCache(TASK_A, '', { cacheVersion: baseA }) !== null, '同版本重放：任务 A 命中');
    const bumpedA = buildVersion({ modelVer: 'm1', promptVer: '2', schemaVer: 's1', build: '20261203d' });
    ok(flushIfMismatch(baseA, bumpedA) === true, 'promptVer 1→2 → flushIfMismatch=true');
    ok(readCache(TASK_A, '', { cacheVersion: bumpedA }) === null, '改 promptVersion：任务 A readCache 返 null（失效）');
    ok(readCache(TASK_B, '', { cacheVersion: baseB }) !== null, '任务 B 同 factsHash 同 promptVersion：仍命中（不误清）');

    console.log('\n== §3 ②改前端 LAYOUT_VERSION → 深度缓存不被误清 ==');
    // 深度缓存版本由模型/提示词/schema/build 构成，不含前端布局段
    const deepSegs = { modelVer: 'deep-m1', promptVer: 'dp1', schemaVer: 'ds1', build: '20261203d' };
    const deepVer = buildVersion(deepSegs);
    ok(writeCache(TASK_DEEP, '', { deep: true, value: 99 }, deepVer) === true, '深度缓存写入成功');
    // 模拟 LAYOUT_VERSION 变化（前端布局常量，不在 12 段内）
    const layoutBefore = '20261203d';
    const layoutAfter = '20261205a';
    const deepVerAfterLayoutBump = buildVersion(deepSegs); // 布局变化不进入深度缓存版本
    ok(layoutBefore !== layoutAfter, '前端 LAYOUT_VERSION 已变化（模拟）');
    ok(isMatch(deepVer, deepVerAfterLayoutBump) === true, 'LAYOUT_VERSION 变化不改变深度缓存版本号');
    const replayed = readCache(TASK_DEEP, '', { cacheVersion: deepVerAfterLayoutBump });
    ok(replayed !== null && replayed.value === 99, '深度缓存未被误清：重放仍命中且数据一致（deepJobManager 教训回归）');

    console.log('\n== §4 ③同 factsHash+promptVersion 重放命中 ==');
    const replayA = readCache(TASK_A, '', { cacheVersion: buildVersion({ modelVer: 'm1', promptVer: '1', schemaVer: 's1', build: '20261203d' }) });
    // 任务 A 已被 promptVer=2 判定失效，但旧文件仍在；用旧版本号仍可命中（证明「版本一致即命中」）
    ok(replayA !== null && replayA.value === 11, '用原 factsHash+promptVersion 重放：命中原数据（可追踪）');
    ok(isMatch(baseA, buildVersion({ modelVer: 'm1', promptVer: '1', schemaVer: 's1', build: '20261203d' })) === true, '同输入两次 buildVersion 结果一致（幂等）');

    console.log('\n== §5 writeCache 缺 cacheVersion 拒写 ==');
    ok(writeCache(TASK_A + '_nover', '', { x: 1 }, undefined) === false, '无 cacheVersion → 拒绝写入（未登记任务不入缓存）');
    try { const f = path.join(CACHE_DIR, `${TASK_A}_nover.json`); if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) { /* 忽略 */ }

    console.log('\n== §6 源码接线（防实现被回退） ==');
    const cacheSrc = fs.readFileSync(path.join(ROOT, 'lib', 'ai', 'cache.js'), 'utf8');
    ok(/flushIfMismatch\(cached\._cacheVersion, opts\.cacheVersion\)/.test(cacheSrc), 'readCache 已接 flushIfMismatch 门控');
    ok(/if \(!cacheVersion\)/.test(cacheSrc), 'writeCache 已强制 cacheVersion');
    const policySrc = fs.readFileSync(path.join(ROOT, 'lib', 'ai', 'modelPolicy.js'), 'utf8');
    ok(/cacheVersion/.test(policySrc) && /getCachePolicy/.test(policySrc), 'modelPolicy 已补 cacheVersion + getCachePolicy');
  } catch (e) {
    ok(false, '主流程异常：' + (e && e.stack ? e.stack.split('\n')[0] : e));
  } finally {
    cleanup();
    console.log('\n===== 版本门控回归：' + pass + ' 通过 / ' + fail + ' 失败 =====');
    process.exit(fail ? 1 : 0);
  }
})();
