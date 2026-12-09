/**
 * r35_static_audit.js — 第 35 条「外审阶段静态核验」v2
 * 目的：让没有仓库写权限、不跑业务、不联网的第四方，既能读断言、也能看到每条断言的原始证据。
 * 口径：只做静态断言（读源码文本 / 数行号 / 查文件存在性 / 校验 JSON），不建表、不写库、不发请求。
 * 退出码：0 = 全部硬断言通过；1 = 有失败项。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const results = [];
function check(id, desc, fn) {
  try {
    const r = fn();
    results.push({ id, desc, ok: r.ok, detail: r.detail, evidence: r.evidence || [] });
  } catch (e) {
    results.push({ id, desc, ok: false, detail: 'ERR: ' + e.message, evidence: [] });
  }
}
const rel = (p) => p;
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const lines = (p) => read(p).split(/\r?\n/);
const findLine = (p, s) => lines(p).findIndex(l => l.includes(s)) + 1;

check('S1', '三张旧表存在，且 UNIQUE(symbol, key) 落在 data_points 建表块内（块级断言）', () => {
  const t = read('lib/db.js');
  const ev = [];
  const blockOf = (name) => {
    const i = t.indexOf(`CREATE TABLE IF NOT EXISTS ${name}`);
    if (i < 0) return null;
    const j = t.indexOf(');', i);
    return j < 0 ? null : t.slice(i, j + 2);
  };
  const tables = ['series', 'data_points', 'analysis_snapshots'];
  let okTables = true;
  for (const n of tables) {
    const b = blockOf(n);
    const line = b ? t.slice(0, t.indexOf(`CREATE TABLE IF NOT EXISTS ${n}`)).split(/\r?\n/).length : 0;
    ev.push(`${n} 建表块: ${b ? 'found @ line ' + line : 'MISSING'}`);
    if (!b) okTables = false;
  }
  const dp = blockOf('data_points') || '';
  const hasUniq = /UNIQUE\s*\(\s*symbol\s*,\s*key\s*\)/.test(dp);
  ev.push(`data_points 块内含 UNIQUE(symbol, key): ${hasUniq}`);
  const misplaced = tables.filter(n => n !== 'data_points' && /UNIQUE\s*\(\s*symbol\s*,\s*key\s*\)/.test(blockOf(n) || ''));
  ev.push(`唯一键错位落在别的表块: ${misplaced.join(',') || '无'}`);
  const ok = okTables && hasUniq && misplaced.length === 0;
  return { ok, detail: ok ? '三表齐 + 唯一键在 data_points 块内' : '缺表或唯一键错位', evidence: ev };
});

check('S2', '幽灵外键三连（db_denied / FOREIGN KEY / PRAGMA foreign_keys 均应为 0）', () => {
  const files = ['lib/db.js', 'server.js'];
  const ev = files.map(f => {
    const t = read(f);
    const c = (s) => t.split(s).length - 1;
    return `${f}: db_denied=${c('db_denied')} FOREIGN KEY=${c('FOREIGN KEY')} PRAGMA_foreign_keys=${c('PRAGMA foreign_keys')}`;
  });
  const bad = files.filter(f => {
    const t = read(f);
    return t.includes('db_denied') || t.includes('FOREIGN KEY') || t.includes('PRAGMA foreign_keys');
  });
  return { ok: bad.length === 0, detail: bad.length ? '命中: ' + bad.join(',') : '三连全 0', evidence: ev };
});

check('S3', 'sameDayJudgment.js 五处抓取源行号与 07 §2 一致', () => {
  const map = [[24, 'stockData'], [26, 'newsSearch'], [27, 'capitalFlow'], [51, 'cnscraperAdapter'], [52, 'aiAugment']];
  const ev = map.map(([n, m]) => `lib/sameDayJudgment.js:${n} → require('./${m}') ${(lines('lib/sameDayJudgment.js')[n - 1] || '').includes(`require('./${m}')`) ? '✓' : '✗ 实际: ' + (lines('lib/sameDayJudgment.js')[n - 1] || '').trim().slice(0, 60)}`);
  const ok = map.every(([n, m]) => (lines('lib/sameDayJudgment.js')[n - 1] || '').includes(`require('./${m}')`));
  return { ok, detail: ok ? '五处全部命中' : '有行号不符', evidence: ev };
});

check('S4', '板块舆情引擎仍导出可调用函数、五指标原料在函数体内、四依赖在、上层已引用（行为断言）', () => {
  const eng = read('lib/hotTopicsWeekly/engine.js');
  const ev = [];
  const m = /module\.exports\s*=\s*\{([\s\S]*?)\}/.exec(eng);
  const exported = m ? m[1].split(',').map(s => s.trim()).filter(Boolean) : [];
  ev.push(`module.exports 导出: ${exported.join(', ') || 'MISSING'}`);
  const fnStart = eng.indexOf('function computeWeekly');
  const fnEnd = m ? eng.indexOf(m[0]) : -1;
  const body = fnStart >= 0 && fnEnd > fnStart ? eng.slice(fnStart, fnEnd) : '';
  const used = ['A_raw', 'B_raw', 'C_raw', 'D_raw', 'E_raw'].filter(k => body.includes(k));
  ev.push(`computeWeekly 函数体内五指标原料: ${used.join(',') || '无'}（${used.length}/5）`);
  const deps = ['nlp', 'sources', 'score', 'topics'].filter(d => eng.includes(`require('./${d}')`));
  ev.push(`引擎 require: ${deps.join(',') || '无'}（${deps.length}/4）`);
  const cfg = fs.existsSync(path.join(ROOT, 'lib/hotTopicsWeekly/config.js'));
  const base = fs.existsSync(path.join(ROOT, 'lib/hotTopicsWeekly/baseline.js'));
  ev.push(`config.js: ${cfg}  baseline.js: ${base}`);
  const callers = ['server.js', 'lib/hotTopicsWeekly/index.js', 'lib/hotTopicsWeekly/compute.js']
    .filter(f => fs.existsSync(path.join(ROOT, f)) && read(f).includes('hotTopicsWeekly'));
  ev.push(`上层引用 hotTopicsWeekly: ${callers.join(',') || '无'}`);
  const ok = exported.some(n => /^compute[A-Z]/.test(n)) && used.length === 5 && deps.length === 4 && base && callers.length > 0;
  return { ok, detail: ok ? '导出可调用 + 五指标在体内 + 四依赖 + 上层已引用' : '任一不满足（见证据）', evidence: ev };
});

check('S5', 'PROTOCOL.md 两节存在且含 0.5% / 1% 阈值', () => {
  const t = read('dialogue/PROTOCOL.md');
  const ev = [`双源仲裁节 @ line ${findLine('dialogue/PROTOCOL.md', '双源仲裁')}`, `分歧裁决节 @ line ${findLine('dialogue/PROTOCOL.md', '分歧裁决')}`,
    `含 0.5%: ${t.includes('0.5%')}`, `含 1%: ${t.includes('1%')}`];
  const ok = t.includes('双源仲裁') && t.includes('分歧裁决') && t.includes('0.5%') && t.includes('1%');
  return { ok, detail: ok ? '两节与阈值均在' : '有缺失', evidence: ev };
});

check('S6', '07 v3 七项锚点各自落在「应有章节」内（按节范围判，不是全文搜串）', () => {
  const p = 'dialogue/35-模块剥离录入/07-最终方案.md';
  const arr = lines(p);
  const secLines = [];
  arr.forEach((l, i) => { if (l.startsWith('## ')) secLines.push([i, l.replace('## ', '').trim()]); });
  const secRange = (prefix) => {
    const idx = secLines.findIndex(([, h]) => h.startsWith(prefix));
    if (idx < 0) return null;
    const start = secLines[idx][0];
    const end = idx + 1 < secLines.length ? secLines[idx + 1][0] : arr.length;
    return [start, end];
  };
  const s3 = secRange('§3');
  const s4 = secRange('§4');
  const inSec = (range, key) => range ? arr.slice(range[0], range[1]).some(l => l.includes(key)) : false;
  const cases = [
    ['固定 JSON Schema + 幂等 version_seq', s4, '§4'],
    ['判断权代码保留', s4, '§4'],
    ['缺料降级非阻塞', s4, '§4'],
    ['兜底回退开关', s4, '§4'],
    ['UNIQUE(source, symbol, data_type, key_path, asof, version_seq)', s3, '§3'],
    ['single_source', s3, '§3'],
    ['external_claims', s3, '§3'],
  ];
  const ev = cases.map(([k, r, n]) => `「${k.slice(0, 16)}…」在 ${n}: ${inSec(r, k)}`);
  const ok = cases.every(([k, r]) => inSec(r, k));
  return { ok, detail: ok ? '七项全部落在应有章节' : '有锚点不在应有章节（见证据）', evidence: ev };
});

check('S7', '验收脚本现状统计（仅报告，不判失败）', () => {
  const list = ['test_feed_data_idempotent', 'test_feed_data_missing', 'test_output_schema_static', 'test_no_external_judgment',
    'test_degrade_not_block', 'test_fallback_switch', 'test_schema_diff', 'test_diff_log', 'test_platform_purity',
    'test_rollback_48h', 'test_single_source_enforce', 'test_no_direct_feed_read','test_arbitrated_single_source',
    'test_feed_ingest_auth', 'test_value_type_gate', 'test_sync_gate'];
  const ev = list.map(n => `${n}.js 存在: ${fs.existsSync(path.join(ROOT, 'scripts', n + '.js'))}`);
  const exist = list.filter(n => fs.existsSync(path.join(ROOT, 'scripts', n + '.js')));
  return { ok: true, detail: `已存在 ${exist.length}/${list.length}`, evidence: ev };
});

check('S8', '08 包自身合规：脱敏 / 绝对路径 / 禁词 / 字数', () => {
  const t = read('dialogue/35-模块剥离录入/08-外审包.md');
  const sec = /(api[_-]?key|access[_-]?key|secret|password|bearer\s|sk-[a-z0-9]{8,})/i.test(t);
  const abs = /[CD]:\\/.test(t);
  const forbidden = ['见上文', '如前述', '参考上一轮'].filter(s => t.includes(s));
  const strip = t.replace(/```[\s\S]*?```/g, '').split(/\r?\n/).filter(l => !l.trim().startsWith('|')).join('\n');
  const han = (strip.match(/[\u4e00-\u9fff]/g) || []).length;
  const hanHead = ((strip.split(/## 0 ·/)[1] || '').split(/## 5 ·/)[0].match(/[\u4e00-\u9fff]/g) || []).length;
  return { ok: !sec && !abs && forbidden.length === 0 && han <= 4000 && hanHead <= 1500,
    detail: `密钥=${sec} 绝对路径=${abs} 禁词=${forbidden.join(',') || '无'} 汉字=${han} 0-4段=${hanHead}`,
    evidence: [`汉字=${han}（上限 4000）`, `0-4 段=${hanHead}（上限 1500）`] };
});

check('S9', 'feed_keypath_whitelist.json 合法且覆盖 10 张表类型 + value 方向词含中英文各若干类', () => {
  const p = 'dialogue/35-模块剥离录入/08-附件/feed_keypath_whitelist.json';
  if (!fs.existsSync(path.join(ROOT, p))) return { ok: false, detail: '白名单附件不存在', evidence: [p] };
  const j = JSON.parse(read(p));
  const need = ['quote', 'kline_daily', 'capital_flow', 'news', 'sector_hot', 'fund_holding', 'macro_event', 'company_profile', 'valuation_input', 'deterministic_output'];
  const missing = need.filter(k => !j.prefixes || !Array.isArray(j.prefixes[k]));
  const vb = j.value_blacklist || [];
  const cn = vb.filter(w => /[\u4e00-\u9fff]/.test(w)).length;
  const en = vb.filter(w => /[a-z]/i.test(w)).length;
  const newFields = ['value_type_rule', 'value_scan_rule', 'auth_rule', 'sync_write_rule'].filter(k => !j[k]);
  const noList = !(j.numeric_keys || []).length || !(j.text_keys || []).length;
  const num = (j.numeric_keys || []), txt = (j.text_keys || []);
  const placement = [
    [`macro_event.actual ∈ numeric`, num.includes('macro_event.actual')],
    [`macro_event.actual ∉ text`, !txt.includes('macro_event.actual')],
    [`macro_event.name ∈ text`, txt.includes('macro_event.name')],
    [`macro_event.forecast ∈ numeric`, num.includes('macro_event.forecast')],
    [`fund_holding.weight ∈ numeric`, num.includes('fund_holding.weight')],
    [`company_profile.main_business ∈ text`, txt.includes('company_profile.main_business')],
    [`sector_hot.<code>.E.seen ∈ numeric`, num.includes('sector_hot.<code>.E.seen')],
    [`applies_to 含 sync_from_station`, String(j.applies_to || '').includes('sync_from_station')],
    [`建议增持 入 value 词表`, (j.value_blacklist || []).includes('建议增持')],
  ];
  const ev = [`文件: ${p}`, `data_type 覆盖 ${Object.keys(j.prefixes || {}).length} 类`,
    `黑名单词 ${(j.blacklist_tokens || []).length} 个`,
    `value 方向词 中文${cn} 英文${en}`,
    `值类型闸: numeric_keys ${(j.numeric_keys || []).length} / text_keys ${(j.text_keys || []).length}`,
    `新字段缺失: ${newFields.join(',') || '无'}`]
    .concat(placement.map(([n, okc]) => `${okc ? '✓' : '✗'} ${n}`));
  const badPlace = placement.filter(([, okc]) => !okc);
  const ok = missing.length === 0 && (j.blacklist_tokens || []).length > 0 && cn > 0 && en > 0 && newFields.length === 0 && !noList && badPlace.length === 0;
  return { ok, detail: ok ? '10 类前缀齐 + value 词表中英文均在 + 值类型清单/鉴权/同步器字段齐 + 关键叶子归类正确' : (missing.length ? '缺: ' + missing.join(',') : '缺字段或叶子归类错'), evidence: ev };
});

check('S10', '消费方直读 feed_data 的引用数（建设前基线 0；定义/摄入/兜底文件不计，与验收 10 同一排除名单）', () => {
  const dirs = ['lib', 'routes', 'public/js', 'server.js'];
  const allow = new Set(['lib/db.js', 'lib/feedIngest.js', 'lib/feedFallback.js', 'scripts/sync_facts.js']);
  let hits = 0;
  const ev = [];
  const walk = (p) => {
    if (allow.has(p.split(path.sep).join('/'))) return;  // 第16次裁定1-A：路径归一化（Windows 反斜杠与排除名单正斜杠对齐）
    const abs = path.join(ROOT, p);
    if (!fs.existsSync(abs)) return;
    const st = fs.statSync(abs);
    if (st.isDirectory()) { for (const f of fs.readdirSync(abs)) walk(path.join(p, f)); return; }
    if (!/\.(js|html)$/.test(p)) return;
    const raw = (fs.readFileSync(abs, 'utf8').match(/feed_data(_usable|_latest)?\b/g) || []).length;
    const arb = (fs.readFileSync(abs, 'utf8').match(/feed_data_arbitrated/g) || []).length;
    if (arb) ev.push(`${p}: feed_data_arbitrated ${arb} 处（合法读，不计入裸表）`);
    if (raw) { hits += raw; ev.push(`${p}: 裸表 ${raw} 处`); }
  };
  dirs.forEach(walk);
  return { ok: hits === 0, detail: hits === 0 ? '零直读裸表（合法读 arbitrated 不计）' : `裸表命中 ${hits} 处`, evidence: ev.concat(['排除名单: ' + [...allow].join(', ')]) };
});

check('S11', 'DDL 行为断言（真跑 SQL）：单源清单内=single_source（<code> 非点展开）/ 空 code·多级=degraded / ISO-TTL 过期 / 代表行优先级与值侧直出', () => {
  const t = read('dialogue/35-模块剥离录入/08-外审包.md');
  const m = t.match(/```sql\r?\n([\s\S]*?)```/);
  if (!m) return { ok: false, detail: '08 内未找到 sql 代码块', evidence: [] };
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const ev = [];
  try {
    db.exec(m[1]);
    ev.push('DDL 在内存库执行: 通过（不碰项目 data/）');
    const cols = 'symbol,data_type,key_path,value_json,three_state,source,asof,ttl,version_seq,status,entry_time';
    const ins = db.prepare(`INSERT INTO feed_data (${cols}) VALUES (?,?,?,?,?,?,?,?,?,'ok',?)`);
    ins.run('', 'macro_event', 'macro_event.actual', '"CPI_5.2"', 'observed', 'external_agent', '2026-12-08T00:00:00Z', null, 1, '2026-12-08T00:00:00Z');
    ins.run('', 'valuation_input', 'valuation_input.pe_ttm', '"18"', 'observed', 'external_agent', '2026-12-08T00:00:00Z', null, 1, '2026-12-08T00:00:00Z');
    ins.run('', 'macro_event', 'macro_event_foo', '"1"', 'observed', 'external_agent', '2026-12-08T00:00:00Z', null, 1, '2026-12-08T00:00:00Z');
    ins.run('000001', 'quote', 'price.last', '"12.34"', 'proxy', 'external_agent', '2026-12-08T00:00:00Z', null, 1, '2026-12-08T00:00:00Z');
    ins.run('000001', 'quote', 'price.last', '"12.35"', 'observed', 'sync_from_station', '2026-12-08T00:00:00Z', null, 1, '2026-12-08T00:00:00Z');
    ins.run('000002', 'quote', 'turnover.ttl_probe', '"1"', 'observed', 'external_agent', '2026-12-08T00:00:00Z', 1, 1, '2026-12-08T00:00:00Z');
    ins.run('', 'sector_hot', 'sector_hot.BK1041.B.posts_raw', '"42"', 'observed', 'external_agent', '2026-12-08T00:00:00Z', null, 1, '2026-12-08T00:00:00Z');
    ins.run('', 'sector_hot', 'sector_hot..B.posts_raw', '"1"', 'observed', 'external_agent', '2026-12-08T00:00:00Z', null, 1, '2026-12-08T00:00:00Z');
    ins.run('', 'sector_hot', 'sector_hot.BK1041.B.C.posts_raw', '"1"', 'observed', 'external_agent', '2026-12-08T00:00:00Z', null, 1, '2026-12-08T00:00:00Z');
    ins.run('', 'macro_event', 'macro_event.impact_note', '"本机观点"', 'observed', 'local_deterministic', '2026-12-08T00:00:00Z', null, 1, '2026-12-08T00:00:00Z');
    const ss = db.prepare('INSERT INTO feed_single_source (data_type,key_path_prefix,reason) VALUES (?,?,?)');
    ss.run('macro_event', 'macro_event.name', '仅外部 AI');
    ss.run('macro_event', 'macro_event.actual', '仅外部 AI');
    ss.run('sector_hot', 'sector_hot.BK[0-9]*.B.posts_raw', '同花顺讨论只覆盖部分板块');
    ss.run('sector_hot', 'sector_hot.BK[0-9]*.C.guba_raw', '同花顺讨论只覆盖部分板块');
    ss.run('sector_hot', 'sector_hot.BK[0-9]*.D.topics_raw', '同花顺讨论只覆盖部分板块');
    ss.run('sector_hot', 'sector_hot.BK[0-9]*.E.seen', '同花顺讨论只覆盖部分板块');
    const rows = db.prepare('SELECT symbol,data_type,key_path,value_json,three_state,effective_status,source_cnt FROM feed_data_arbitrated ORDER BY data_type, key_path').all();
    ev.push('arbitrated: ' + rows.map(r => `${r.data_type}/${r.effective_status}/src${r.source_cnt}`).join(' | '));
    const macro = rows.find(r => r.key_path === 'macro_event.actual');
    const val = rows.find(r => r.data_type === 'valuation_input');
    const quote = rows.find(r => r.key_path === 'price.last');
    const prefixEdge = rows.find(r => r.key_path === 'macro_event_foo');
    const sector = rows.find(r => r.key_path === 'sector_hot.BK1041.B.posts_raw');
    const secEmpty = rows.find(r => r.key_path === 'sector_hot..B.posts_raw');
    const secMulti = rows.find(r => r.key_path === 'sector_hot.BK1041.B.C.posts_raw');
    const impact = rows.find(r => r.key_path === 'macro_event.impact_note');
    ev.push(`前缀边界 macro_event_foo（无点号）: ${prefixEdge && prefixEdge.effective_status}`);
    ev.push(`sector_hot 单源（<code> 展开）: ${sector && sector.effective_status}`);
    ev.push(`本机写 macro_event.impact_note: ${impact && impact.effective_status}（源=${impact && impact.source_cnt}，不得 single_source）`);
    ev.push(`sector_hot 空 code / 多级: ${secEmpty && secEmpty.effective_status} / ${secMulti && secMulti.effective_status}`);
    ev.push(`值侧直出: macro=${macro && macro.value_json}(${macro && macro.three_state}) sector=${sector && sector.value_json} quote=${quote && quote.value_json}(${quote && quote.three_state})`);
    const stale = db.prepare("SELECT effective_status FROM feed_data_usable WHERE key_path='turnover.ttl_probe'").get();
    ev.push(`TTL: asof=2026-12-08T00:00:00Z, ttl=1 → ${stale && stale.effective_status}`);
    const ok = macro && macro.effective_status === 'single_source'
      && macro.value_json === '"CPI_5.2"' && macro.three_state === 'observed'
      && sector && sector.effective_status === 'single_source'
      && secEmpty && secEmpty.effective_status === 'degraded'
      && secMulti && secMulti.effective_status === 'degraded'
      && impact && impact.effective_status === 'degraded'
      && val && val.effective_status === 'degraded' && val.value_json === '"18"'
      && quote && quote.effective_status === 'ok' && quote.value_json === '"12.35"' && quote.three_state === 'observed'
      && prefixEdge && prefixEdge.effective_status === 'degraded'
      && stale && stale.effective_status === 'stale';
    return { ok, detail: ok ? '清单内 single_source（含 sector_hot 展开 + 值直出 + 代表行取内部）/ 空 code·多级 degraded / 双源 ok / ISO-TTL stale 全符合' : '有行为不符（见证据）', evidence: ev };
  } catch (e) {
    return { ok: false, detail: 'SQL 执行失败: ' + e.message, evidence: ev };
  } finally {
    db.close();
  }
});

check('S12', '第 4 条黑名单本身可审计：R3–R7 命名变体规范化后被拦、正例不误杀（纯字符串，不建表不联网）', () => {
  const p = 'dialogue/35-模块剥离录入/08-附件/feed_keypath_whitelist.json';
  if (!fs.existsSync(path.join(ROOT, p))) return { ok: false, detail: '白名单附件不存在', evidence: [p] };
  const j = JSON.parse(read(p));
  const toks = (j.blacklist_tokens || []).map(t => t.toLowerCase().replace(/[_\-.\s]/g, ''));
  const aux = (j.aux_tokens || []).map(t => t.toLowerCase());
  const norm = (s) => s.toLowerCase().replace(/[_\-.\s]/g, '');
  const hits = (kp) => {
    const n = norm(kp);
    const hard = toks.filter(t => t && n.includes(t));
    const soft = aux.filter(t => new RegExp(`(^|[^a-z])${t}($|[^a-z])`).test(kp.toLowerCase()) && /price|target/i.test(kp));
    return hard.concat(soft);
  };
  const bad = [
    ['valuation_input.fairValue_center', 'fairvalue_center（驼峰）'],
    ['valuation_input.target_price_range', 'target_price_range'],
    ['valuation_input.fair_value_range', 'fair_value_range'],
    ['valuation_input.rating_letter', 'rating_letter'],
    ['macro_event.verdict_hint', 'verdict_hint（换 data_type）'],
    ['news.tp_price_note', 'tp + price 语义（辅助词规则生效）'],
  ];
  const good = ['valuation_input.pe_ttm', 'quote.price.last', 'news.title', 'capital_flow.main_net', 'quote.tp_note'];
  const ev = bad.map(([kp, d]) => `应拦 ${kp}（${d}）→ 命中: ${hits(kp).join(',') || '无 ✗'}`);
  const ev2 = good.map(kp => `应放 ${kp} → 命中: ${hits(kp).join(',') || '无'}`);
  const okBad = bad.every(([kp]) => hits(kp).length > 0);
  const okGood = good.every(kp => hits(kp).length === 0);
  return { ok: okBad && okGood, detail: okBad && okGood ? '六反例全拦、五正例全放（黑名单逻辑本身可审计）' : `反例漏拦或正例误杀（见证据）`, evidence: ev.concat(ev2) };
});

check('S13', 'key_path 联合闸（纯字符串）：黑名单 token + 完整 key/后缀白名单（点号后只允许登记后缀）、`<code>` 非空、deterministic_output 仅本机', () => {
  const p = 'dialogue/35-模块剥离录入/08-附件/feed_keypath_whitelist.json';
  if (!fs.existsSync(path.join(ROOT, p))) return { ok: false, detail: '白名单附件不存在', evidence: [p] };
  const j = JSON.parse(read(p));
  const pre = j.prefixes || {};
  const sfx = new Set((j.suffix_whitelist || []).map(s => s.toLowerCase()));
  const toks = (j.blacklist_tokens || []).map(x => x.toLowerCase().replace(/[_\-.\s]/g, ''));
  const norm = (s) => s.toLowerCase().replace(/[_\-.\s]/g, '');
  const black = (kp) => toks.filter(x => x && norm(kp).includes(x));
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const toRe = (pf) => new RegExp('^' + pf.split('<code>').map(esc).join('BK[0-9]+') + '$');
  const matchKey = (dt, kp) => {
    if (!/^[A-Za-z0-9._-]+$/.test(kp)) return false;              // key_path 只允许 ASCII
    const list = pre[dt] || [];
    if (list.some(pf => toRe(pf).test(kp))) return true;
    const dot = kp.lastIndexOf('.');
    if (dot < 0) return false;
    const head = kp.slice(0, dot), tail = kp.slice(dot + 1).toLowerCase();
    return sfx.has(tail) && list.some(pf => toRe(pf).test(head));
  };
  const allow = (dt, kp, source) => (source !== 'external_agent' || black(kp).length === 0) && matchKey(dt, kp) && (dt !== 'deterministic_output' || source === 'local_deterministic');
  const cases = [
    ['valuation_input.pe_ttm', 'valuation_input', 'external_agent', true],
    ['valuation_input.pe_ttm_bullish', 'valuation_input', 'external_agent', false],
    ['valuation_input.pe_ttm_outlook', 'valuation_input', 'external_agent', false],
    ['valuation_input.pe_ttm.bullish', 'valuation_input', 'external_agent', false],
    ['valuation_input.pe_ttm.positive', 'valuation_input', 'external_agent', false],
    ['valuation_input.pe_ttm.negative', 'valuation_input', 'external_agent', false],
    ['valuation_input.pe_ttm.overweight', 'valuation_input', 'external_agent', false],
    ['valuation_input.custom_cash', 'valuation_input', 'external_agent', false],
    ['sector_hot.BK1041.A.news_raw', 'sector_hot', 'external_agent', true],
    ['sector_hot.强烈看多.A.news_raw', 'sector_hot', 'external_agent', false],
    ['sector_hot.BK1041.B.posts_raw.note', 'sector_hot', 'external_agent', true],
    ['sector_hot.BK1041.B.posts_raw.outlook', 'sector_hot', 'external_agent', false],
    ['sector_hot..A.news_raw', 'sector_hot', 'external_agent', false],
    ['sector_hot.BK1041.Z.news_raw', 'sector_hot', 'external_agent', false],
    ['deterministic_output.fairvalue_local', 'deterministic_output', 'external_agent', false],
    ['deterministic_output.fairvalue_local', 'deterministic_output', 'local_deterministic', true],
    ['quote.price.last', 'quote', 'external_agent', true],
    ['quote.price.last.up', 'quote', 'external_agent', false],
    ['quote.price.last.down', 'quote', 'external_agent', false],
    ['quote.price.last.bullish', 'quote', 'external_agent', false],
    ['news.title.outlook', 'news', 'external_agent', false],
    ['quote.price:bullish', 'quote', 'external_agent', false],
    ['quote.price.last', 'kline_daily', 'external_agent', false],
  ];
  const ev = cases.map(([kp, dt, src, want]) => {
    const got = allow(dt, kp, src);
    return `${want === got ? '✓' : '✗'} ${kp} @${dt}/src=${src} → 期望${want ? '放' : '拒'}，实际${got ? '放' : '拒'}`;
  });
  const ok = cases.every(([kp, dt, src, want]) => allow(dt, kp, src) === want);
  return { ok, detail: ok ? '二十四条联合闸用例全对（完整 key + 后缀枚举 + BK\\d+ 板块码 + ASCII 键）' : '有匹配用例不符（见证据）', evidence: ev };
});

check('S14', 'value 侧闸（纯字符串复现规则）：值类型校验（默认只收 number）+ 递归扫对象内字符串 + 英文词边界', () => {
  const p = 'dialogue/35-模块剥离录入/08-附件/feed_keypath_whitelist.json';
  const j = JSON.parse(read(p));
  const words = (j.value_blacklist || []).map(w => w.toLowerCase());
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escG = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const globRe = (k) => new RegExp('^' + k.split('<code>').map(escG).join('BK[0-9]+') + '$');
  const isNumKey = (kp) => (j.numeric_keys || []).some(k => globRe(k).test(kp));
  const isTextKey = (kp) => (j.text_keys || []).some(k => globRe(k).test(kp));
  // 英文按词边界，中文按子串
  const hitWords = (s) => words.filter(w => /[\u4e00-\u9fff]/.test(w)
    ? s.includes(w)
    : new RegExp('\\b' + escRe(w) + '\\b', 'i').test(s));
  const collect = (v, out) => {
    if (v === null || v === undefined) return;
    if (typeof v === 'string') { out.push(v); return; }
    if (Array.isArray(v)) { v.forEach(x => collect(x, out)); return; }
    if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) { out.push(k); collect(x, out); }   // 键名也扫
    }
  };
  // 返回拒收原因；空串 = 放行。闸只对 external_agent / sync_from_station 生效
  const judge = (kp, raw, src) => {
    const s0 = src || 'external_agent';
    if (s0 !== 'external_agent' && s0 !== 'sync_from_station') return '';
    let v;
    try { v = JSON.parse(raw); } catch (e) { return '解析失败：不接受裸文本'; }
    if (isNumKey(kp)) {
      const isWrap = v && typeof v === 'object' && !Array.isArray(v) && typeof v.value === 'number';
      if (typeof v !== 'number' && !isWrap) return '类型不符：数值叶子必须是 number 或 {value:number}';
    } else if (!isTextKey(kp) && typeof v !== 'number') {
      return '类型不符：未登记 text_keys 的 key 默认只收 number';
    }
    const strs = [];
    collect(v, strs);
    const hits = strs.flatMap(s => hitWords(s)).filter((x, i, a) => a.indexOf(x) === i);
    return hits.length ? '命中方向词：' + hits.join(',') : '';
  };
  const bad = [
    ['macro_event.actual', '"CPI 同比 5.2%，显著超预期"', '数值叶子写成散文（上一轮第 1 条）'],
    ['macro_event.forecast', '"市场预期偏乐观"', '同上（第 2 条）'],
    ['fund_holding.weight', '"建议超配"', '同上 + 超配（第 3 条）'],
    ['company_profile.intro', '"行业龙头，长期看好"', '文本叶子 + 看好（第 4 条）'],
    ['sector_hot.BK1041.B.posts_raw', '"资金持续流入，机构看好"', '文本叶子 + 看好（第 6 条）'],
    ['sector_hot.BK1041.E.seen', '"覆盖度高，情绪积极"', '数值叶子写散文（第 7 条）'],
    ['quote.price', '{"value":12.34,"note":"positive sentiment"}', '包装对象内自由文本（第 8 条）'],
    ['news.text', '{"sentiment":"positive"}', '嵌套 JSON 值（第十二轮第 6 条）'],
    ['quote.price', '"12.34"', '数值写成字符串'],
    ['macro_event.actual', '{"value":5.2,"rating":"buy"}', '包装对象夹带 rating'],
    ['macro_event.name', '"建议增持"', '单源 text 叶子 + 中性动作词组合（第十四轮 P1-1）'],
    ['fund_holding.fund_name', '"建议增持的基金"', '同上，另一叶子（第十四轮 P1-1）'],
    ['news.text', '{"notes":["建议增持"]}', '数组元素也要递归扫（第十四轮 P1-2）'],
    ['macro_event.actual', '"CPI 5.2%，超预期"', '同步器路径同样拦（第十四轮 P0-1）', 'sync_from_station'],
  ];
  const good = [
    ['macro_event.actual', '5.2', '数值叶子正常'],
    ['quote.price', '12.34', '数值正常'],
    ['news.text', '"9 月社融增量 3.1 万亿元"', '事实文本'],
    ['news.text', '"supply chain 稳定"', '英文词边界不误杀 up'],
    ['company_profile.main_business', '"主营白酒生产与销售"', '中性业务描述'],
    ['quote.price', '{"value":12.34,"note":"收盘价"}', '包装对象内中性 note'],
    ['macro_event.name', '"公司公告：股东增持 1%"', '裸「增持」不硬拦（事实动作）'],
    ['macro_event.actual', '5.2', 'local 写入不受该闸约束（鉴权另管）', 'local_deterministic'],
  ];
  const residual = ['company_profile.main_business', '"护城河深，竞争力强"', '评价性描述（残余风险）'];
  // 逐词覆盖：64 个词每个都要有可命中样本（不靠抽样）
  const uncovered = words.filter(w => !judge('news.text', JSON.stringify({ note: '本条为词表覆盖探针，含 ' + w + ' 字样' })));
  const ev = bad.map(([kp, v, d, src]) => `${judge(kp, v, src) ? '✓' : '✗'} 应拒 ${kp}=${v}（${d}）→ ${judge(kp, v, src) || '放行 ✗'}`)
    .concat(good.map(([kp, v, d, src]) => `${judge(kp, v, src) ? '✗' : '✓'} 应放 ${kp}=${v}（${d}）→ ${judge(kp, v, src) || '放行'}`))
    .concat([`※ 逐词覆盖: value_blacklist ${words.length} 词，探针未命中 ${uncovered.length} 个（${uncovered.join(',') || '无'}）`])
    .concat([`※ 残余（不参与判定）${residual[0]}=${residual[1]} → ${judge(residual[0], residual[1], 'external_agent') || '仍放行'}，已在 §6 残余风险表声明`]);
  const ok = bad.every(([kp, v, d, src]) => judge(kp, v, src)) && good.every(([kp, v, d, src]) => !judge(kp, v, src)) && uncovered.length === 0;
  return { ok, detail: ok ? `十四反例全拦（含同步器源、数组元素、中性动作词组合）、八正例全放、${words.length} 词逐词覆盖无遗漏` : '有误判（见证据）', evidence: ev };
});

const pass = results.filter(r => r.ok).length;
console.log(`# 第 35 条 外审阶段静态核验 v2（${new Date().toISOString()}）`);
console.log(`# 仓库根: ${path.basename(ROOT)}/  说明: 只读断言，不建表不写库不联网\n`);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.id} ${r.desc}`);
  console.log(`     结论: ${r.detail}`);
  for (const e of r.evidence) console.log(`     证据: ${e}`);
}
console.log(`\n合计 ${pass}/${results.length} 通过，硬失败 ${results.length - pass} 项。`);
process.exit(results.every(r => r.ok) ? 0 : 1);
