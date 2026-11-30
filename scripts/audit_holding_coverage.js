#!/usr/bin/env node
/**
 * audit_holding_coverage.js —— [任务卡 #064-C] 减持/质押公告解析覆盖率人工核对工具
 * ---------------------------------------------------------------------------
 * 用途：把「减持类公告原文标题」与「解析器认到的分类/比例」并排打印，
 * 供人工逐条核对条数是否对齐。覆盖率 < 95% 时 buildHoldingRisk 会自动退回 uncovered。
 *
 * 用法：
 *   node scripts/audit_holding_coverage.js                 # 默认 8 只自选股
 *   node scripts/audit_holding_coverage.js 600909,000783   # 指定代码
 */
'use strict';

const ae = require('../lib/announcementEvents');

const DEFAULT = ['600909', '000783', '601318', '600460', '688289', '603288', '000902', '603014'];

async function main() {
  const arg = process.argv.slice(2).join(',');
  const symbols = arg ? arg.split(',').map(s => s.trim()).filter(Boolean) : DEFAULT;

  let sumAnn = 0, sumParsed = 0, bad = 0;
  for (const s of symbols) {
    const ann = await ae.fetchAnnouncements(s, 60);
    if (!ann.ok) { console.log(`${s} 公告取数失败：${ann.error}`); bad++; continue; }
    const rel = ann.items.filter(ae.isReductionAnn);
    const pledge = await ae.fetchPledgeLatest(s);
    const r = await ae.buildHoldingRisk(s, { max: 60 });

    console.log(`\n===== ${s} =====`);
    console.log(`  公告总数 ${ann.items.length} · 减持类 ${rel.length} 条`);
    rel.forEach(a => console.log(`    [${ae.annKind(a)}] ${a.date} ${a.title}`));
    if (r.ok && r.reduction) {
      const d = r.reduction;
      console.log(`  解析 → status=${d.status} 股东=${d.shareholder || '—'} 计划比例=${d.planRatio ?? '—'}% 已减=${d.soldRatio ?? '—'}%`);
      console.log(`         计划日=${d.planDate || '—'} 结果日=${d.resultDate || '—'} 期间=${d.period ? d.period.start + '~' + d.period.end : '—'}`);
    } else {
      console.log(`  解析 → 未达标/失败：${r.error || '—'}`);
    }
    console.log(`  质押 → ${pledge.ok ? (pledge.ratio + '% @' + (pledge.tradeDate || '无记录') + (pledge.stale ? '（已过期→按 0）' : '')) : '失败:' + pledge.error}`);
    console.log(`  覆盖率 → ${(r.coverage * 100).toFixed(1)}%`);
    sumAnn += rel.length;
    sumParsed += (r.ok ? rel.length : 0);
    if (rel.length > 0 && !r.ok) bad++;
  }

  console.log('\n──────── 汇总 ────────');
  console.log(`减持类公告合计 ${sumAnn} 条 · 成功纳入解析 ${sumParsed} 条 · 覆盖率 ${sumAnn ? (sumParsed / sumAnn * 100).toFixed(1) : '100.0'}%`);
  console.log(bad ? `⚠ ${bad} 只股票解析未达 95% 门槛（已退回 uncovered）` : '✅ 全部达到 95% 门槛');
}

main().catch(e => { console.error('审计失败：', e && e.message); process.exit(1); });
