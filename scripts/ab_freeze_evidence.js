// 冻结 A/B 对比用的真实 evidence
'use strict';
const path = require('path');
const fs = require('fs');
const ROOT = 'D:\\stock analyzer\\stock-analyzer';
process.chdir(ROOT);

const OUT = path.join(ROOT, 'data', 'change-analysis-ab');
fs.mkdirSync(OUT, { recursive: true });

const { searchAnnouncementsByCode, interpretReport } = require(path.join(ROOT, 'lib', 'cnscraperAdapter'));
const { searchFinancial } = require(path.join(ROOT, 'lib', 'miaoxiangSearch'));

async function freezeOne(label, symbol, name, sparse) {
  const keyword = `${name} 2023 营业总收入`;
  console.log(`[freeze] ${label}: ${symbol} ${name}`);
  const ann = await searchAnnouncementsByCode(symbol, sparse ? 1 : 20).catch(() => ({ ok: false, items: [] }));
  const rep = await interpretReport(symbol).catch(() => ({ ok: false }));
  let mx = null;
  try { mx = await searchFinancial(`${keyword} 原因`); } catch {}
  const evidence = [];
  if (ann && ann.ok && ann.items && ann.items.length) evidence.push({ ...ann, items: sparse ? ann.items.slice(0, 1) : ann.items });
  if (rep && rep.ok) evidence.push(rep);
  else if (rep) evidence.push({ ...rep, ok: false });
  if (mx) evidence.push({ ok: true, source: 'miaoxiang', content: mx });
  return evidence;
}

(async () => {
  // 主样本
  const main = await freezeOne('601318 主样本', '601318', '中国平安', false);
  fs.writeFileSync(path.join(OUT, 'ev-601318-main.json'), JSON.stringify(main, null, 2), 'utf8');
  console.log(`  → ev-601318-main.json (${main.length} 条)`);

  // 边界 A：interpretReport 空
  const sparse = await freezeOne('000001 稀疏', '000001', '平安银行', true);
  fs.writeFileSync(path.join(OUT, 'ev-boundary-sparse.json'), JSON.stringify(sparse, null, 2), 'utf8');
  console.log(`  → ev-boundary-sparse.json (${sparse.length} 条)`);

  // 边界 B：interpretReport 空（用 searchAnnouncements 但 interpretReport 失败的股票）
  const emptyReport = await freezeOne('空财报边界', '301510', '龙旗科技', false);
  fs.writeFileSync(path.join(OUT, 'ev-boundary-empty-report.json'), JSON.stringify(emptyReport, null, 2), 'utf8');
  console.log(`  → ev-boundary-empty-report.json (${emptyReport.length} 条)`);

  console.log('\n冻结完成。');
})();
