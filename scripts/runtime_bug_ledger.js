#!/usr/bin/env node
'use strict';
// 第127条：运行期 bug 台账 CLI
// 用法：node scripts/runtime_bug_ledger.js <list|record|update|stats> [参数] [--json]
// 依赖 SA_DB_PATH 可注入临时库；默认生产库 data/stock_analyzer.db（仅显式 record/update 写入）

const L = require('../lib/runtimeBugLedger');

function parse(argv) {
  const args = argv.slice();
  const cmd = args.shift() || 'help';
  const flags = { json: false, help: false };
  const vals = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') { flags.json = true; continue; }
    if (a === '--help' || a === '-h') { flags.help = true; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) { vals[a.slice(2, eq).replace(/-/g, '_')] = a.slice(eq + 1); continue; }
      const key = a.slice(2).replace(/-/g, '_');
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) { vals[key] = next; i++; } else { vals[key] = '1'; }
    }
  }
  return { cmd, flags, vals };
}

function out(flags, obj, text) {
  if (flags.json) console.log(JSON.stringify(obj));
  else console.log(text);
}
function die(flags, code, error) {
  if (flags.json) console.log(JSON.stringify({ ok: false, code, error }));
  else console.error('[runtime-bug-ledger] ' + (error || code));
  process.exitCode = 1;
}

const { cmd, flags, vals } = parse(process.argv.slice(2));
if (flags.help || cmd === 'help' || cmd === '--help') {
  console.log([
    '用法: node scripts/runtime_bug_ledger.js <命令> [选项] [--json]',
    '  list   [--source X] [--status X] [--severity X] [--q 关键词] [--since ISO] [--limit 50] [--offset 0]',
    '  record --title "标题" [--summary 说明] [--source manual] [--component manual] [--severity medium] [--event 事件] [--error-text 错误] [--fix-ref 引用] [--note 备注] [--bug-key 64hex]',
    '  update --id N [--status open|triaged|fixing|fixed|verified|ignored] [--severity critical|high|medium|low] [--summary 说明] [--fix-ref 引用] [--note 备注]',
    '  stats',
  ].join('\n'));
  process.exitCode = 0;
} else if (cmd === 'list') {
  try {
    const r = L.listBugs({ source: vals.source, status: vals.status, severity: vals.severity, q: vals.q, since: vals.since, limit: vals.limit, offset: vals.offset });
    if (!r.ok) die(flags, r.code, r.error);
    else out(flags, r, [
      `运行期Bug台账：共 ${r.total} 条（本页 ${r.rows.length} 条，limit=${r.limit} offset=${r.offset}；最近24h新增按 first_seen_at 口径 ${r.stats.last_24h_new} 条）`,
      ...r.rows.map(x => `#${x.id} [${x.severity}/${x.status}] ${x.source}/${x.component} ${x.event || '-'} 次=${x.occurrence_count} 复发=${x.reopen_count} 最近=${x.last_seen_at} ${x.title}`),
    ].join('\n'));
  } catch (e) { die(flags, 'DB', e && e.message ? e.message : String(e)); }
} else if (cmd === 'record') {
  try {
    const payload = {
      title: vals.title, summary: vals.summary, source: vals.source || 'manual', component: vals.component || 'manual',
      severity: vals.severity || 'medium', event: vals.event, error_text: vals.error_text, fix_ref: vals.fix_ref, note: vals.note, bug_key: vals.bug_key,
    };
    const r = L.recordBug(payload, { manual: true });
    if (!r.ok) die(flags, r.code, r.error);
    else out(flags, r, r.created ? `已登记 #${r.id}` : `已累计 #${r.id}（复发=${!!r.reopened}）`);
  } catch (e) { die(flags, 'DB', e && e.message ? e.message : String(e)); }
} else if (cmd === 'update') {
  try {
    const id = Number(vals.id);
    if (!validId(id)) { die(flags, 'VALIDATION', '--id 必填且为正整数'); }
    else {
      const patch = {};
      for (const k of ['status', 'severity', 'summary', 'fix_ref', 'note']) if (vals[k] !== undefined) patch[k] = vals[k];
      const r = L.updateBug(id, patch);
      if (!r.ok) die(flags, r.code, r.error);
      else out(flags, r, `已更新 #${r.id}（状态=${r.bug.status} 级别=${r.bug.severity}）`);
    }
  } catch (e) { die(flags, 'DB', e && e.message ? e.message : String(e)); }
} else if (cmd === 'stats') {
  try {
    const s = L.getBugStats();
    out(flags, { ok: true, ...s }, [
      `运行期Bug台账统计：总 ${s.total}，open=${s.open} triaged=${s.triaged} fixing=${s.fixing} fixed=${s.fixed} verified=${s.verified} ignored=${s.ignored}，累计复发=${s.reopened_total}，最近24h新增=${s.last_24h_new}（口径：first_seen_at）`,
      `按来源：${JSON.stringify(s.by_source)}；按级别：${JSON.stringify(s.by_severity)}`,
    ].join('\n'));
  } catch (e) { die(flags, 'DB', e && e.message ? e.message : String(e)); }
} else {
  die(flags, 'VALIDATION', '未知命令：' + cmd + '（可用：list / record / update / stats）');
}
function validId(n) { return Number.isInteger(n) && n > 0; }