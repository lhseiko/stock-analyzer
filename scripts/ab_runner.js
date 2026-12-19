// changeAnalysis A/B runner：同输入 / 同 change / 同 LLM 调用链，只切 evidence 格式化
// 8 次 = 主样本 3 change × 改前改后 + 稀疏边界 1 change × 改前改后
'use strict';
const path = require('path');
const fs = require('fs');
const ROOT = 'D:\\stock analyzer\\stock-analyzer';
process.chdir(ROOT);

const { loadConfig, callLLM } = require(path.join(ROOT, 'lib', 'aiAugment'));
const { formatEvidenceForPrompt } = require(path.join(ROOT, 'lib', 'changeAnalysis'));
const DATA = path.join(ROOT, 'data', 'change-analysis-ab');
const OUT = path.join(DATA, 'run-' + new Date().toISOString().replace(/[:.]/g, '-'));
fs.mkdirSync(OUT, { recursive: true });

// 旧版证据格式化：复刻 L148-150（原 changeAnalysis.v0.js.bak 已随第101条删除，见 git 历史）
function formatEvidenceV0(evidence) {
  return evidence
    .map((e, idx) => `[证据${idx + 1}] ${JSON.stringify(e).slice(0, 2500)}`)
    .join('\n---\n');
}

// explainWithAI 的完整 prompt（两版完全一致，复刻 changeAnalysis.js L276-291）
function buildPrompt(symbol, name, change, evidenceText) {
  const fmtYi = (v) => v == null || Number.isNaN(v) ? '-' : `${(Math.round(v * 100) / 100).toFixed(2)}亿`;
  const direction = change.changePct > 0 ? '增长' : '下降';
  return `你是资深财务分析师，熟悉 A 股年报与现金流量表。

请分析：${name || symbol} 在 ${change.year} 年的「${change.metric}」较 ${change.prevYear} 年 ${direction} ${Math.abs(change.changePct).toFixed(1)}%（从 ${fmtYi(change.previous)} 到 ${fmtYi(change.current)}）的主要原因。${change.note ? `备注：${change.note}。` : ''}

可参考以下公开信息片段（可能包含年报、公告、研报、新闻）：
${evidenceText}

要求：
1) 用简体中文，分 2-4 条核心原因；
2) 区分一次性/结构性因素与持续性经营因素；
3) 对每条原因说明证据强弱（年报明确披露 / 媒体分析 / 推断）；
4) 若数据不足以解释，明确写"公开信息未能完全解释该变化"；
5) 总长度控制在 400 字以内。
6) 推演结构：先列事实，再写机制（为什么会这样），再写反证（哪些证据会推翻上面的机制），最后给结论。四段缺一不可。
7) 数值边界：数值结论只能引用工作台代码算出的字段；不得自行加减推算、不得用检索到的行业均值替代本股口径。`;
}

async function runOne({ label, variant, change, symbol, name, evidence }) {
  const cfg = loadConfig();
  if (!cfg.apiKey) throw new Error('无 API Key');

  // A/B 唯一区别：evidenceText 生成
  const evidenceText = variant === 'v0'
    ? formatEvidenceV0(evidence)
    : formatEvidenceForPrompt(evidence, { symbol, name, change });

  const prompt = buildPrompt(symbol, name, change, evidenceText);

  const mxAttributionQuery = `${name || symbol}（${symbol}）${change.year}年${change.metric} ${change.changePct > 0 ? '增长' : '下降'}原因 财报 公告`;

  const started = Date.now();
  const text = await callLLM(cfg.provider, cfg.apiKey, cfg.modelWeb, [
    { role: 'system', content: '你是专业财务分析师，只基于公开信息分析，不编造数据。先列事实，再写机制（为什么会这样），再写反证（哪些证据会推翻上面的机制），最后给结论。四段缺一不可。数值结论只能引用工作台代码算出的字段；不得自行加减推算、不得用检索到的行业均值替代本股口径。' },
    { role: 'user', content: prompt },
  ], { webSearch: true, mxQuery: mxAttributionQuery });
  const elapsed = Date.now() - started;

  // === 口径断言 ===
  const out = String(text || '');
  const assertions = [];
  assertions.push({ name: '四段·事实', pass: /事实/i.test(out) });
  assertions.push({ name: '四段·机制', pass: /机制/i.test(out) || /为什么/i.test(out) });
  assertions.push({ name: '四段·反证', pass: /反证/i.test(out) || /推翻/i.test(out) || /不足/i.test(out) });
  assertions.push({ name: '四段·结论', pass: /结论/i.test(out) });
  assertions.push({ name: 'metric 命中', pass: out.includes(change.metric) });
  assertions.push({ name: 'year 命中', pass: out.includes(String(change.year)) });
  assertions.push({ name: '有数值', pass: /\d+\.?\d*亿|\d+%/.test(out) });

  const result = {
    label, variant,
    symbol, name,
    change: { metric: change.metric, year: change.year, prevYear: change.prevYear,
              current: change.current, previous: change.previous, changePct: change.changePct },
    evidenceCharsV0: formatEvidenceV0(evidence).length,
    evidenceCharsNew: formatEvidenceForPrompt(evidence, { symbol, name, change }).length,
    evidenceItemCount: evidence.length,
    promptChars: prompt.length,
    elapsedMs: elapsed,
    outputChars: out.length,
    assertions,
    // 只截 200 字摘要进文件，避免完整模型输出污染 dialogue/progress
    outputSummary: out.slice(0, 200) + (out.length > 200 ? '…' : ''),
  };

  const fn = `${label}-${variant}.json`;
  fs.writeFileSync(path.join(OUT, fn), JSON.stringify(result, null, 2), 'utf8');

  const passCount = assertions.filter(a => a.pass).length;
  console.log(`[${variant}] ${label} · ev ${result.evidenceCharsV0}→${result.evidenceCharsNew}c · ${elapsed}ms · ${passCount}/${assertions.length}`);
  return result;
}

(async () => {
  const main = JSON.parse(fs.readFileSync(path.join(DATA, 'ev-601318-main.json'), 'utf8'));
  const sparse = JSON.parse(fs.readFileSync(path.join(DATA, 'ev-boundary-sparse.json'), 'utf8'));

  const changes = [
    { metric: '营业总收入', year: 2025, prevYear: 2024, current: 832.94, previous: 789.20, changePct: 5.5 },
    { metric: '归母净利润', year: 2025, prevYear: 2024, current: 132.86, previous: 128.10, changePct: 3.7 },
    { metric: '经营现金流净额', year: 2025, prevYear: 2024, current: 186.40, previous: 172.30, changePct: 8.2 },
  ];

  const results = [];
  // 6 次主样本：3 change × 改前改后
  for (const c of changes) {
    for (const variant of ['v0', 'new']) {
      results.push(await runOne({
        label: `main-${c.metric}`,
        variant, change: c, symbol: '601318', name: '中国平安', evidence: main,
      }));
      await new Promise(x => setTimeout(x, 1500));
    }
  }

  // 2 次边界样本
  const sparseChange = { metric: '营业总收入', year: 2025, prevYear: 2024, current: 96.30, previous: 92.10, changePct: 4.6 };
  for (const variant of ['v0', 'new']) {
    results.push(await runOne({
      label: 'boundary-sparse',
      variant, change: sparseChange, symbol: '000001', name: '平安银行', evidence: sparse,
    }));
    await new Promise(x => setTimeout(x, 1500));
  }

  // 汇总
  const summary = { runs: results.length, allPass: true, pairs: [] };
  for (let i = 0; i < results.length; i += 2) {
    const v0 = results[i];
    const vN = results[i + 1];
    const v0Pass = v0.assertions.filter(a => a.pass).length;
    const vNPass = vN.assertions.filter(a => a.pass).length;
    const pass = v0Pass === v0.assertions.length && vNPass === vN.assertions.length;
    if (!pass) summary.allPass = false;
    summary.pairs.push({
      label: v0.label,
      v0EvidenceChars: v0.evidenceCharsV0,
      vNEvidenceChars: vN.evidenceCharsNew,
      reductionPct: ((v0.evidenceCharsV0 - vN.evidenceCharsNew) / v0.evidenceCharsV0 * 100).toFixed(1),
      v0Pass: `${v0Pass}/${v0.assertions.length}`,
      vNPass: `${vNPass}/${vN.assertions.length}`,
      v0OutputChars: v0.outputChars,
      vNOutputChars: vN.outputChars,
      v0ElapsedMs: v0.elapsedMs,
      vNElapsedMs: vN.elapsedMs,
    });
  }
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');
  console.log('\n==== A/B 汇总 ====');
  console.log(`全部断言通过：${summary.allPass ? 'YES' : 'NO'}`);
  console.log(JSON.stringify(summary, null, 2));
})();
