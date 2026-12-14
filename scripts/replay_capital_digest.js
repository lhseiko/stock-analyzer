'use strict';
/**
 * 第 63 条 S6 回放：新旧判定对照（不改任何库、不写判断快照）。
 *
 * 旧判定（第 63 条前）：diff = bullScore − bearScore → 三档映射
 *   diff >= 3 → 4 / >= 1 → 3 / <= -3 → 0 / <= -1 → 1 / 其余 2
 * 新判定（第 63 条后）：11 项加权 → netRate → RANK_CUTS 分档（scoreRank），再过前置否决压档（finalRank）
 *
 * 三线停工判据（07 §三 S6）：变档率 > 30%，或出现「偏多 ↔ 偏空」跨极性翻转。
 * 「偏多」= 档 3/4，「偏空」= 档 0/1，档 2 = 中性不明。
 *
 * 用法：
 *   node scripts/replay_capital_digest.js
 *   node scripts/replay_capital_digest.js --symbols=601318,600460
 *
 * @test-scope: local
 */
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const root = path.join(__dirname, '..');
const { analyzeCapitalFlow } = require(path.join(root, 'lib', 'capitalFlow'));
const { RANK_LABELS, RANK_SCORE } = require(path.join(root, 'lib', 'capitalDigest'));

const DEFAULT_SYMBOLS = ['600460', '000902', '000783', '600909', '601318', '603014', '603288', '688289'];
const argSyms = (process.argv.find(a => a.startsWith('--symbols=')) || '').split('=')[1];
const symbols = argSyms ? argSyms.split(',').map(s => s.trim()).filter(Boolean) : DEFAULT_SYMBOLS;

const db = new DatabaseSync(path.join(root, 'data', 'stock_analyzer.db'), { readOnly: true });

/** 旧判定：diff → 档（第 63 条施工前的 computeCapitalConclusion 内联逻辑，逐字复刻） */
function legacyRank(diff) {
  if (diff >= 3) return 4;
  if (diff >= 1) return 3;
  if (diff <= -3) return 0;
  if (diff <= -1) return 1;
  return 2;
}
const polarity = (r) => (r === null || r === undefined ? '?' : r >= 3 ? 'bull' : r <= 1 ? 'bear' : 'flat');

function loadBars(symbol) {
  const rows = db.prepare(
    "SELECT trade_date, open, high, low, close, volume, amount, turnover FROM daily_bars WHERE symbol=? ORDER BY trade_date ASC"
  ).all(symbol);
  return rows.map(r => ({
    date: r.trade_date,
    open: r.open, high: r.high, low: r.low, close: r.close,
    volume: r.volume, amount: r.amount, turnover: r.turnover,
  }));
}

/** 流通市值（亿元）：volume ÷ 换手率% = 流通股数，× 收盘价。无换手率则返回 0（下游按缺数据处理）。 */
function deriveFloatCapYi(bars) {
  for (let i = bars.length - 1; i >= 0; i -= 1) {
    const b = bars[i];
    if (b.volume > 0 && b.turnover > 0 && b.close > 0) {
      const shares = b.volume / (b.turnover / 100);
      return (shares * b.close) / 1e8;
    }
  }
  return 0;
}

(async () => {
  console.log(`回放样本：${symbols.length} 只（${symbols.join(' / ')}）\n`);
  const out = [];
  for (const sym of symbols) {
    const bars = loadBars(sym);
    if (bars.length < 60) {
      console.log(`${sym}  跳过：库内日K仅 ${bars.length} 根（< 60，量能引擎无法定档）`);
      continue;
    }
    const last = bars[bars.length - 1];
    const prev = bars[bars.length - 2];
    const floatCapYi = deriveFloatCapYi(bars);
    const quote = {
      price: last.close,
      changePct: prev && prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : null,
      amount: last.amount,
      turnover: last.turnover,
      circulationValue: floatCapYi,
      date: last.date,
    };
    let r;
    try {
      r = await analyzeCapitalFlow(sym, sym, quote, bars);
    } catch (e) {
      console.log(`${sym}  失败：${e && e.message}`);
      continue;
    }
    const c = (r && r.conclusion) || {};
    const diff = (typeof c.bullScore === 'number' ? c.bullScore : 0) - (typeof c.bearScore === 'number' ? c.bearScore : 0);
    const oldRank = legacyRank(diff);
    const newScoreRank = (typeof c.scoreRank === 'number') ? c.scoreRank : null;
    const newFinalRank = (typeof c.finalRank === 'number') ? c.finalRank : null;
    // 线上最终档（旧代码跑出来的 label）→ 反查档位，作为「用户当时看到什么」的基线
    const oldFinalRank = RANK_LABELS.indexOf(c.label);
    const row = {
      sym,
      floatCapYi: Math.round(floatCapYi),
      diff,
      bull: c.bullScore, bear: c.bearScore,
      oldRank, oldFinalRank: oldFinalRank >= 0 ? oldFinalRank : null,
      newScoreRank, newFinalRank,
      netRate: c.digest ? c.digest.netRate : null,
      avail: c.digest ? c.digest.avail : null,
      label: c.label || '—',
      changed: newFinalRank !== null && oldFinalRank >= 0 && newFinalRank !== oldFinalRank,
      flipped: oldFinalRank >= 0 && newFinalRank !== null
        && polarity(oldFinalRank) !== 'flat' && polarity(newFinalRank) !== 'flat'
        && polarity(oldFinalRank) !== polarity(newFinalRank),
      veto: ((c.veto || []).filter(v => v.hit).map(v => v.key).join(',') || '—'),
    };
    out.push(row);
    console.log(
      `${sym}  流通市值≈${row.floatCapYi}亿  旧 diff=${diff} 档${oldRank}→最终${row.oldFinalRank}  `
      + `新 netRate=${row.netRate} 档${newScoreRank}→最终${newFinalRank}  `
      + `avail=${row.avail}  veto=${row.veto}  ${row.changed ? '【变档】' : ''}${row.flipped ? '【翻极性】' : ''}`
    );
    console.log(`      结论：${row.label}`);
  }

  const judged = out.filter(r => r.oldFinalRank >= 0 && r.newFinalRank !== null);
  const changed = judged.filter(r => r.changed);
  const flipped = judged.filter(r => r.flipped);
  const rate = judged.length ? changed.length / judged.length : 0;

  console.log('\n=== 汇总 ===');
  console.log(`可比样本 ${judged.length} 只；变档 ${changed.length} 只（${(rate * 100).toFixed(1)}%）；跨极性翻转 ${flipped.length} 只`);
  console.log(`scoreRank 与旧档（未过闸门）不一致 ${out.filter(r => r.newScoreRank !== r.oldRank).length} 只`);
  if (flipped.length) console.log(`翻转清单：${flipped.map(r => `${r.sym} ${r.oldFinalRank}→${r.newFinalRank}`).join('，')}`);
  console.log('');
  if (rate > 0.3) {
    console.log('⚠ 停工线触发：变档率 > 30%，按 07 §三 S6 必须停下回报，不得继续推进。');
    process.exit(2);
  }
  if (flipped.length) {
    console.log('⚠ 停工线触发：出现「偏多 ↔ 偏空」跨极性翻转，按 07 §三 S6 必须停下回报。');
    process.exit(2);
  }
  console.log('✓ 未触发停工线（变档率 ≤ 30% 且无跨极性翻转）。');
  console.log(`参考：档位分数 RANK_SCORE = ${JSON.stringify(RANK_SCORE)}`);
})().catch(e => { console.error('回放异常：', e); process.exit(1); });
