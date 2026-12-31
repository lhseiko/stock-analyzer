/**
 * lib/examMistakes.js — 第 135 条 试卷化 P0：错题集唯一写函数（02 §2.8）
 * 落盘：data/exam/mistakes.jsonl（append-only，kind=new|retry 两类行）；exam/mistakes/<module>.md 由 jsonl 只读派生，不手改。
 * 幂等键：examId + 字段 + 类型（同键只计 1 次；重复调用只累加 attempts）。
 * 调用方：examIngest 机器拒收（由收卷流程调 appendMistake）、阅卷不通过 / 争议汇总。其它代码不得直接写 jsonl/md。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const U = require('./examUtil');

const TYPES = ['格式错', '口径错', '数据错', '幻觉编造', '漏填', '超长截断', '跑题'];
const JUDGE_MACHINE = ['格式错', '漏填', '超长截断'];

function mistakeKey(examId, field, type) { return `${examId}|${field}|${type}`; }

/** 聚合读取（只读）：同键合并 new + retry → attempts；按模块+字段+类型算近 30 天 / 全量频率 */
function readMistakes(now = new Date()) {
  const rows = U.readJsonl(U.PATHS.mistakesJsonl).filter((r) => !r._parseError);
  const byKey = new Map();
  for (const r of rows) {
    if (!r.key) continue;
    const cur = byKey.get(r.key) || { ...r, attempts: 0, firstTs: r.ts, lastTs: r.ts };
    if (r.kind === 'new') { cur.attempts += 1; cur.firstTs = cur.firstTs || r.ts; }
    else cur.attempts += 1;
    cur.lastTs = r.ts;
    byKey.set(r.key, cur);
  }
  const list = [...byKey.values()];
  const cutoff = now.getTime() - 30 * 86400 * 1000;
  const in30 = (m) => new Date(m.lastTs.replace(' ', 'T') + '+08:00').getTime() >= cutoff;
  const freq = {};
  for (const m of list) {
    const k = `${m.module}|${m.field}|${m.type}`;
    freq[k] = freq[k] || { module: m.module, field: m.field, type: m.type, total: 0, last30d: 0 };
    freq[k].total += 1;
    if (in30(m)) freq[k].last30d += 1;
  }
  const fieldTotals = {};
  for (const k of Object.keys(freq)) { const f = freq[k].module + '|' + freq[k].field; fieldTotals[f] = (fieldTotals[f] || 0) + freq[k].total; }
  const highFreq = Object.values(freq).filter((x) => x.last30d >= 3 || (fieldTotals[x.module + '|' + x.field] && x.total / fieldTotals[x.module + '|' + x.field] >= 0.2))
    .sort((a, b) => b.last30d - a.last30d || b.total - a.total);
  return { count: list.length, list, freq: Object.values(freq), highFreq };
}

/**
 * 唯一写函数：appendMistake({examId, module, field, type, reason, by, platform, disposition})
 * - 机器判的格式类错误判定方必须写「机器」（by 缺省按类型推断）；其它类型判定方 = 阅卷老师 slug。
 * - 同键重复调用 → 只追加 kind=retry 行（attempts 累加），不新增条目。
 */
function appendMistake(input) {
  const { examId, field, type, reason } = input;
  if (!/^[A-Za-z0-9._-]{8,120}$/.test(String(examId))) throw new Error('appendMistake: bad examId');
  if (!TYPES.includes(type)) throw new Error('appendMistake: unknown type ' + type);
  const module = String(input.module || (examId.split('-')[0]) || '').toUpperCase();
  if (!/^M\d{3}$/.test(module)) throw new Error('appendMistake: bad module ' + module);
  const key = mistakeKey(examId, field || '*', type);
  return U.withLock(() => {
    const exists = U.readJsonl(U.PATHS.mistakesJsonl).some((r) => r.key === key && r.kind === 'new');
    const row = { ts: U.bjDateTime(), kind: exists ? 'retry' : 'new', key, examId, module, field: field || '*', type,
      judge: input.by || (JUDGE_MACHINE.includes(type) ? '机器' : null), reason: String(reason || '').slice(0, 500),
      platform: input.platform || null, disposition: input.disposition || null };
    U.appendLineSync(U.PATHS.mistakesJsonl, row);
    const agg = readMistakes().list.find((m) => m.key === key);
    return { key, attempts: agg ? agg.attempts : 1, deduped: exists };
  });
}

/** 只读派生：exam/mistakes/<module>.md（由 readMistakes 生成；内容 = 时间倒序列表 + 频率/高频） */
function renderModuleMarkdown(moduleId) {
  const all = readMistakes();
  const rows = all.list.filter((m) => m.module === moduleId).sort((a, b) => (a.lastTs < b.lastTs ? 1 : -1));
  const lines = [`# 错题集 · ${moduleId}`, '', '> 由 data/exam/mistakes.jsonl 只读派生（lib/examMistakes.js），不手改。', `> 生成时间：${U.bjDateTime()}`, '',
    '| 时间 | examId | 字段 | 类型 | 判定方 | 次数 | 原因 | 处置 |', '|---|---|---|---|---|---|---|---|'];
  for (const r of rows) lines.push(`| ${r.lastTs} | ${r.examId} | ${r.field} | ${r.type} | ${r.judge || ''} | ${r.attempts} | ${String(r.reason).replace(/\|/g, '｜')} | ${r.disposition || ''} |`);
  lines.push('', '## 频率（近 30 天 / 全量）', '', '| 模块 | 字段 | 类型 | 近30天 | 全量 |', '|---|---|---|---|---|');
  for (const f of all.freq.filter((x) => x.module === moduleId).sort((a, b) => b.last30d - a.last30d || b.total - a.total)) lines.push(`| ${f.module} | ${f.field} | ${f.type} | ${f.last30d} | ${f.total} |`);
  const hi = all.highFreq.filter((x) => x.module === moduleId);
  lines.push('', hi.length ? '## 高频错题（近 30 天不同错题 key 数 ≥3，或占该字段全量 key 比例 ≥20%）→ 建议先改卷子/判分表；须经人工确认，系统不自动改规则' : '## 高频错题：无');
  for (const h of hi) lines.push(`- ${h.field} / ${h.type}：近 30 天不同错题 key 数 ${h.last30d}，全量 ${h.total} 个 key`);
  return lines.join('\n') + '\n';
}
function writeModuleMarkdown(moduleId) {
  const out = path.join(U.PATHS.mistakesMd, moduleId + '.md');
  U.writeFileAtomic(out, renderModuleMarkdown(moduleId));
  return out;
}

module.exports = { TYPES, JUDGE_MACHINE, mistakeKey, appendMistake, readMistakes, renderModuleMarkdown, writeModuleMarkdown };
