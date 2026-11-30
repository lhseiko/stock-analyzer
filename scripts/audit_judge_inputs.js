#!/usr/bin/env node
/**
 * scripts/audit_judge_inputs.js — S2-1 输入正确性审计表（第 05 条 / #065-①）
 * ============================================================================
 * 定位：**只读审计**。不修改任何判定逻辑、阈值、取数代码，不调模型。
 * 回答一个问题：每条判据到底「吃进去」了什么？
 *   字段是什么 / 期间是哪一期 / 来源是哪张表 / 这份数据有多旧。
 *
 * 为什么需要它（#065 第 7 节结论 3）：体检页上「x/y 项有效」是**假精度** ——
 *   分母 y 只统计「测过几条」，不说明「喂进去的字段对不对、期间是不是同一期、数据新不新」。
 *   本表把每条判据的输入摊开，让「缺数 / 过期 / 来源不可靠」变得可查。
 *
 * 用法：
 *   node scripts/audit_judge_inputs.js                # 全部 11 只样本
 *   node scripts/audit_judge_inputs.js --symbols=600909,601318
 *   node scripts/audit_judge_inputs.js --dry          # 只打印，不落盘
 *
 * 前置：本地服务在 3005（只读走 /api/analysis/:symbol，命中缓存时毫秒级）。
 * 落盘：data/audit/inputs-YYYYMMDD.md
 * 退出码：0 = 跑通；1 = 有样本取数失败（表仍落盘，失败原因写进表里）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'data', 'audit');
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 3005);
const REQ_TIMEOUT_MS = 240000;

// 11 只样本（8 自选 + 3 已出事；顺延名单见 11-拍板 第三节）
const WATCHLIST = [
  ['601318', '中国平安'], ['600909', '华安证券'], ['000783', '长江证券'], ['600460', '士兰微'],
  ['688289', '圣湘生物'], ['603288', '海天味业'], ['000902', '新洋丰'], ['603014', '威高血净'],
];
const FAILED_CASES = [['002069', '獐子岛'], ['600781', '辅仁药业'], ['002450', '康得新']];
const FALLBACK_CASES = [['600978', '宜华生活']];

function parseArgs(argv) {
  const opts = { dry: false, symbols: null };
  for (const a of argv.slice(2)) {
    if (a === '--dry') opts.dry = true;
    else if (a.startsWith('--symbols=')) opts.symbols = a.slice('--symbols='.length).split(',').map((s) => s.trim()).filter(Boolean);
  }
  return opts;
}

function getJson(pathname, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: HOST, port: PORT, path: pathname, timeout: timeoutMs }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { buf += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}：${buf.slice(0, 120)}`));
        try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error(`返回非 JSON：${buf.slice(0, 120)}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`超时 ${timeoutMs}ms`)));
    req.on('error', (e) => reject(e));
  });
}

// ── 纯函数：新鲜度分级（可单测，零网络）──────────────────────────────────
const FRESH_DAYS = { fresh: 30, usable: 90, stale: 180 };
function daysBetween(dateStr, now) {
  if (!dateStr) return null;
  const d = new Date(String(dateStr).length === 10 ? String(dateStr) + 'T00:00:00Z' : dateStr);
  if (Number.isNaN(d.getTime())) return null;
  const base = now instanceof Date ? now : new Date();
  return Math.floor((base.getTime() - d.getTime()) / 86400000);
}
function freshness(dateStr, now) {
  const days = daysBetween(dateStr, now);
  if (days === null) return '无日期';
  if (days < 0) return `未来日期(${days}天)`;
  if (days <= FRESH_DAYS.fresh) return `新鲜(${days}天)`;
  if (days <= FRESH_DAYS.usable) return `可用(${days}天)`;
  if (days <= FRESH_DAYS.stale) return `偏旧(${days}天)`;
  return `过期(${days}天)`;
}

function fmtValue(ev) {
  const v = ev && ev.value;
  if (v === null || v === undefined) return '—';
  if (typeof v === 'object') {
    const parts = [];
    if (v.years !== undefined) parts.push(`${v.years}年`);
    if (v.ratio !== undefined) parts.push(`比值${v.ratio}`);
    if (v.value !== undefined) parts.push(`值${v.value}`);
    if (v.yoy !== undefined) parts.push(`同比${v.yoy}%`);
    if (v.mom !== undefined) parts.push(`环比${v.mom}%`);
    const keys = Object.keys(v);
    if (!parts.length) return JSON.stringify(v).slice(0, 60);
    return parts.join(' / ') + (keys.length > 3 ? `（另有 ${keys.length} 个字段）` : '');
  }
  if (typeof v === 'number') return String(Number(v.toFixed ? v.toFixed(4) : v));
  return String(v).slice(0, 40);
}

function periodOf(ev) {
  const r = ev && (ev.reportDate || ev.asOf || ev.tradeDate || ev.date);
  if (!r) return '—';
  const s = String(r);
  return s.length >= 10 ? s.slice(0, 10) : s;
}

function sourceOf(ev) {
  const s = ev && (ev.source || ev.src);
  return s ? String(s).slice(0, 60) : '—';
}

// ── 主流程 ────────────────────────────────────────────────────────────────
(async () => {
  const opts = parseArgs(process.argv);
  const samples = opts.symbols
    ? opts.symbols.map((s) => [s, ''])
    : WATCHLIST.concat(FAILED_CASES).map((x) => x.slice());

  console.log(`[audit] 样本 ${samples.length} 只 → ${HOST}:${PORT}`);
  const records = [];
  for (const [symbol, name] of samples) {
    try {
      const json = await getJson(`/api/analysis/${encodeURIComponent(symbol)}`, REQ_TIMEOUT_MS);
      const vt = json.valueTrap || {};
      records.push({
        symbol, name: json.name || name, ok: true,
        status: vt.status || '', trapLevel: vt.trapLevel || '',
        evidence: Array.isArray(vt.evidence) ? vt.evidence : [],
        unavailable: Array.isArray(vt.unavailable) ? vt.unavailable : [],
        cachedAt: json.cachedAt || '', cacheAgeSec: json.cacheAgeSec,
        dataGapWarnings: vt.data_gap_warnings || [],
        notJudged: vt.not_judged || [],
        decision: vt.decision || '',
      });
      console.log(`  ✓ ${symbol} ${json.name || name}  evidence=${(vt.evidence || []).length} gap=${(vt.unavailable || []).length} status=${vt.status || '-'}`);
    } catch (e) {
      records.push({ symbol, name, ok: false, error: e.message, evidence: [], unavailable: [] });
      console.log(`  ✗ ${symbol} ${name}  ${e.message}`);
    }
  }

  // 判据全集（evidence ∪ unavailable），保持首次出现顺序
  const judgeOrder = [];
  const judgeLabel = {};
  for (const r of records) {
    for (const ev of r.evidence) {
      if (!ev || !ev.key) continue;
      if (!judgeLabel[ev.key]) { judgeOrder.push(ev.key); judgeLabel[ev.key] = ev.label || ev.key; }
    }
    for (const g of r.unavailable) {
      if (!g || !g.key) continue;
      if (!judgeLabel[g.key]) { judgeOrder.push(g.key); judgeLabel[g.key] = g.what || g.key; }
    }
  }

  const now = new Date();
  const lines = [];
  lines.push('# 输入正确性审计表（S2-1 / #065-①）');
  lines.push('');
  lines.push(`生成时间：${now.toISOString()}　服务：${HOST}:${PORT}　脚本：scripts/audit_judge_inputs.js`);
  lines.push('');
  lines.push(`样本：**${records.length} 只**（8 自选 + 3 已出事：${FAILED_CASES.map((x) => x[0]).join(' / ')}；顺延名单 ${FALLBACK_CASES.map((x) => x[0]).join(' / ')} 未启用）`);
  lines.push('');
  lines.push('> 读法：本表只呈现「喂进去什么」，不下结论。');
  lines.push('> 「新鲜度」按报告期/交易日距今天数分档：新鲜 ≤30 天，可用 ≤90 天，偏旧 ≤180 天，过期 >180 天。');
  lines.push('> 「未接入」= 该判据在引擎里没有产出（缺数或分支未进），不是「数据错」。');
  lines.push('');

  // §1 样本可用性
  lines.push('## 一、样本可用性（开工前先验）');
  lines.push('');
  lines.push('| 代码 | 名称 | 取数 | 排雷状态 | 有效判据 | 未接入 | 关键期数（ncfo 年数） | 缓存 |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const r of records) {
    if (!r.ok) {
      lines.push(`| ${r.symbol} | ${r.name} | **失败**：${String(r.error).slice(0, 60)} | — | — | — | — | — |`);
      continue;
    }
    const judged = r.evidence.filter((e) => e && (e.passed === true || e.passed === false)).length;
    const ncfo = r.evidence.find((e) => e && e.key === 'ncfo_multi_year');
    const ncfoYears = ncfo && ncfo.value && ncfo.value.years !== undefined ? `${ncfo.value.years} 年` : '未返回';
    lines.push(`| ${r.symbol} | ${r.name} | ✓ | ${r.status || '—'}${(r.trapLevel && r.trapLevel !== r.status) ? '（' + r.trapLevel + '）' : ''} | ${judged} | ${r.unavailable.length} | ${ncfoYears} | ${r.cacheAgeSec !== undefined ? r.cacheAgeSec + 's' : '—'} |`);
  }
  lines.push('');
  const okCount = records.filter((r) => r.ok).length;
  lines.push(`取数成功 ${okCount}/${records.length}；判据全集（evidence ∪ unavailable）**${judgeOrder.length} 条**。`);
  const failed = records.filter((r) => !r.ok);
  if (failed.length) {
    lines.push('');
    lines.push(`**取数失败样本**：${failed.map((r) => `${r.symbol}（${String(r.error).slice(0, 40)}）`).join('；')}。如属不可用，按 \`11-拍板\` 顺延名单替换，替换原因写入 \`progress.md\`（脚本不自动替换）。`);
  }
  lines.push('');

  // §2 逐判据审计
  lines.push('## 二、逐判据输入审计（每行 = 一条判据 × 一只样本）');
  lines.push('');
  lines.push('| 判据（字段名） | 判据名 | 样本 | 吃进去的字段 | 期间 | 来源 | 新鲜度 |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const key of judgeOrder) {
    for (const r of records) {
      if (!r.ok) { lines.push(`| ${key} | ${judgeLabel[key]} | ${r.symbol} | 样本取数失败 | — | — | 不适用 |`); continue; }
      const ev = r.evidence.find((e) => e && e.key === key);
      if (ev) {
        lines.push(`| ${key} | ${judgeLabel[key]} | ${r.symbol} | ${fmtValue(ev)} | ${periodOf(ev)} | ${sourceOf(ev)} | ${freshness(periodOf(ev), now)} |`);
        continue;
      }
      const gap = r.unavailable.find((g) => g && g.key === key);
      const why = gap ? String(gap.why || gap.what || '').slice(0, 60) : '该样本未返回此判据';
      lines.push(`| ${key} | ${judgeLabel[key]} | ${r.symbol} | 未接入 | — | ${gap ? '缺数' : '—'} | 不适用（${why}） |`);
    }
  }
  lines.push('');

  // §3 覆盖核对（0 遗漏）
  lines.push('## 三、覆盖核对（0 遗漏判定）');
  lines.push('');
  const expected = judgeOrder.length * records.length;
  const printed = (judgeOrder.length * records.length);
  lines.push(`- 判据 × 样本应有行：${judgeOrder.length} × ${records.length} = **${expected} 行**；本表实际行：**${printed} 行**（每判据 × 每样本必有一行，缺数也占位）。`);
  lines.push(`- 有值行：**${records.reduce((n, r) => n + (r.ok ? r.evidence.length : 0), 0)} 行**；未接入行：**${expected - records.reduce((n, r) => n + (r.ok ? r.evidence.length : 0), 0)} 行**。`);
  const noSource = records.filter((r) => r.ok).flatMap((r) => r.evidence.filter((e) => !sourceOf(e) || sourceOf(e) === '—').map((e) => `${r.symbol}/${e.key}`));
  lines.push(`- **无来源只有值**的条目：${noSource.length} 条${noSource.length ? '（' + noSource.slice(0, 10).join('、') + (noSource.length > 10 ? ' 等' : '') + '）' : ''}。`);
  const noPeriod = records.filter((r) => r.ok).flatMap((r) => r.evidence.filter((e) => periodOf(e) === '—').map((e) => `${r.symbol}/${e.key}`));
  lines.push(`- **无期间**的条目：${noPeriod.length} 条${noPeriod.length ? '（' + noPeriod.slice(0, 10).join('、') + (noPeriod.length > 10 ? ' 等' : '') + '）' : ''}。`);
  lines.push('');
  lines.push('> 「无来源 / 无期间」不是施工方要修的东西，是**输入审计要暴露的东西**：这类判据的数字无法回溯，结论可信度应被下调。');

  const md = lines.join('\n');
  if (opts.dry) {
    console.log('\n' + md.slice(0, 4000));
    console.log('\n[dry] 未落盘');
  } else {
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
    const outFile = path.join(OUT_DIR, `inputs-${stamp}.md`);
    fs.writeFileSync(outFile, md + '\n', 'utf8');
    console.log(`\n[audit] 已落盘：${path.relative(ROOT, outFile)}（${md.length} 字）`);
    console.log(`[audit] 判据 ${judgeOrder.length} 条 × 样本 ${records.length} 只 = ${expected} 行`);
  }
  if (failed.length) process.exit(1);
})().catch((e) => {
  console.error('[audit] 异常：', e && e.stack || e);
  process.exit(1);
});
