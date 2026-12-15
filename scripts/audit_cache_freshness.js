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

function argOf(flag) {
  const i = process.argv.indexOf(flag);
  return i > 0 ? process.argv[i + 1] : null;
}
const DIR = argOf('--dir') ? path.resolve(argOf('--dir')) : CACHE_DIR;
const DRY = process.argv.indexOf('--dry') >= 0;

/** 文件名 → 时效策略键；返回 null=白名单不属本契约，'legacy'=未识别的历史遗留文件（单列，不混入统计） */
function policyKeyOf(file) {
  const base = file.replace(/\.json$/i, '');
  if (base === '_audit') return null;
  if (/\.status$/.test(base)) return null;                 // 行业指数 running/error 侧车
  if (base === 'market_overview') return null;             // 白名单：按交易日 + 4h
  if (/_valuation$/.test(base)) return null;               // 白名单：120 天 + 财报锚点
  if (/_companyDeep$/.test(base)) return 'ai.company-deep';
  if (/_aspects$/.test(base)) return 'ai.aspects';
  if (/_research$/.test(base)) return 'ai.research';
  if (/_announcements$/.test(base)) return 'ai.announcements';
  if (/_earnings$/.test(base)) return 'ai.earnings';
  if (/_deep_summary$/.test(base)) return 'ai.deep-summary';
  if (/_capital_card_summary$/.test(base)) return 'ai.capital-card-summary';
  if (/^industry_index_/.test(base)) return 'ai.industry-index';
  // 裸 <代码>.json 才是 AI 联网补全（augmentStock.js:208 的落盘名）
  if (/^(sh|sz|bj)?\d{6}$/i.test(base)) return 'ai.augment';
  return 'legacy';   // 旧三模块 company/products/supply/holders 等遗留文件：当前代码不再按此路径读取
}

function main() {
  if (!fs.existsSync(DIR)) {
    console.error(`[audit] 缓存目录不存在：${DIR}`);
    process.exit(2);
  }
  const files = fs.readdirSync(DIR).filter(f => /\.json$/i.test(f) && f !== '_audit.json');
  const report = {
    generatedAt: new Date().toISOString(),
    cacheDir: DIR,
    note: '只读审计快照：过期与否永远由读取时的 policy+asOf 实时计算，本文件不是第二真源；本脚本不删除、不改写任何缓存',
    totalFiles: files.length,
    byPolicy: {},
    exempt: [],
    legacy: [],
    unparsable: [],
    expired: [],
    freshCount: 0,
    expiredCount: 0,
  };

  for (const f of files) {
    const fp = path.join(DIR, f);
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch (e) {
      report.unparsable.push({ file: f, error: String(e && e.message || e) });
      continue;
    }
    const key = policyKeyOf(f);
    if (key === null) { report.exempt.push(f); continue; }
    if (key === 'legacy') { report.legacy.push(f); continue; }
    const v = assertFresh(payload, key, {});
    const bucket = report.byPolicy[key] || (report.byPolicy[key] = {
      label: FRESHNESS_POLICY[key].label, maxAgeDays: FRESHNESS_POLICY[key].maxAgeDays,
      total: 0, fresh: 0, expired: 0,
    });
    bucket.total += 1;
    if (v.expired) {
      bucket.expired += 1;
      report.expiredCount += 1;
      report.expired.push({
        file: f, policyKey: key, reason: v.reason,
        asOf: v.freshness && v.freshness.asOf, ageDays: v.freshness && v.freshness.ageDays,
      });
    } else {
      bucket.fresh += 1;
      report.freshCount += 1;
    }
  }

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
