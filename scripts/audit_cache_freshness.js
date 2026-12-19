// scripts/audit_cache_freshness.js — 第 73 条存量缓存时效审计（**只读出报告，不写回、不删除**）
// ---------------------------------------------------------------------------
// 用法：
//   node scripts/audit_cache_freshness.js            # 审计真实 data/ai_cache，报告写 data/ai_cache/_audit.json
//   node scripts/audit_cache_freshness.js --dir D:\x  # 审计指定目录（演练/复核用）
//   node scripts/audit_cache_freshness.js --dry      # 只打印不落报告
//
// 纪律（07 §三 3.6 M7）：
//   ① 只读：除 `_audit.json` 这一个独立报告文件外，不改写、不删除任何缓存文件；
//   ② 「是否过期」永远由读取时的 policy + asOf 实时算，报告只是那一刻的快照，不是第二真源；
//   ③ 存量处理 = 标记 + 提示用户手动重新生成（Q4★b），批量重生成需另列额度清单。
'use strict';
const fs = require('fs');
const path = require('path');
const { FRESHNESS_POLICY, assertFresh } = require('../lib/ai/freshness');
const { CACHE_DIR } = require('../lib/ai/config');
// [第104条] policyKeyOf / 扫描口径抽到 lib/healthAlerts/freshness.js 共享；本脚本 CLI 输出与只读语义不变
const { policyKeyOf, scanCacheDir } = require('../lib/healthAlerts/freshness');

function argOf(flag) {
  const i = process.argv.indexOf(flag);
  return i > 0 ? process.argv[i + 1] : null;
}
const DIR = argOf('--dir') ? path.resolve(argOf('--dir')) : CACHE_DIR;
const DRY = process.argv.indexOf('--dry') >= 0;

// 只读：除 `_audit.json` 外不写任何缓存；审计脚本与汇聚层共用同一 policyKeyOf/扫描实现
function main() {
  const scan = scanCacheDir(DIR, { now: Date.now() });
  if (!scan.ok) {
    console.error(`[audit] 缓存目录不存在：${DIR}`);
    process.exit(2);
  }
  const byPolicy = {};
  for (const k of Object.keys(scan.byPolicy)) {
    const b = scan.byPolicy[k];
    byPolicy[k] = { label: b.label, maxAgeDays: b.maxAgeDays, total: b.total, fresh: b.fresh, expired: b.expired };
  }
  const report = {
    generatedAt: new Date().toISOString(),
    cacheDir: DIR,
    note: '只读审计快照：过期与否永远由读取时的 policy+asOf 实时计算，本文件不是第二真源；本脚本不删除、不改写任何缓存',
    totalFiles: scan.totalFiles,
    byPolicy,
    // 兼容旧 CLI 输出：_valuation 仍列白名单（由第104条估值输出缓存类另行只读判断）
    exempt: [...scan.exempt, ...scan.valuationFiles],
    legacy: scan.legacy,
    unparsable: scan.unparsable,
    expired: scan.expired,
    freshCount: scan.freshCount,
    expiredCount: scan.expiredCount,
  };

  // 按「最老」排序，方便优先处理
  report.expired.sort((a, b) => (b.ageDays || 0) - (a.ageDays || 0));

  console.log(`[audit] 目录 ${DIR}`);
  console.log(`[audit] 缓存文件 ${report.totalFiles} 个：新鲜 ${report.freshCount} / 过期 ${report.expiredCount} / 白名单 ${report.exempt.length} / 遗留 ${report.legacy.length} / 解析失败 ${report.unparsable.length}`);
  for (const k of Object.keys(report.byPolicy)) {
    const b = report.byPolicy[k];
    console.log(`  - ${k.padEnd(26)} 共 ${String(b.total).padStart(3)}  过期 ${String(b.expired).padStart(3)}  （policy ${b.maxAgeDays} 天）`);
  }
  if (report.expired.length) {
    console.log('[audit] 最老 10 条：');
    report.expired.slice(0, 10).forEach(e => {
      console.log(`    ${String(e.ageDays).padStart(4)} 天前  ${e.file}  [${e.reason}]`);
    });
  }

  if (DRY) {
    console.log('[audit] --dry：不落报告');
    return;
  }
  const out = path.join(DIR, '_audit.json');
  fs.writeFileSync(out, JSON.stringify(report, null, 2), 'utf8');
  console.log(`[audit] 报告已写入 ${out}（只读审计；存量只标记，不删除）`);
}

main();
