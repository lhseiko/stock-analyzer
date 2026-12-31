#!/usr/bin/env node
'use strict';
/**
 * 第149条：外包收口只读体检（不联网、不调业务模型、不写数据）
 * 输出 coverageReady（硬门）与 feedReady（告警不阻断）。
 * 退出码：0 当且仅当 coverageReady=true。
 */
const fs = require('fs');
const path = require('path');
const PROJECT_ROOT = path.resolve(__dirname, '..');

const TASK_DIR_REL = path.join('dialogue', '149-外包收口补救');
const AUDIT_REL = path.join(TASK_DIR_REL, 'audit-outsource-modules.md');
const TEST_REL = path.join('scripts', 'test_149_outsource_closure.js');

const DONE_EXT = {
  A: ['M023', 'M036', 'M083'],
  B: ['M099', 'M104', 'M008'],
  C: ['M004', 'M010', 'M037', 'M064', 'M065', 'M079'],
  D: ['M039', 'M046', 'M052', 'M080'],
};
const DONE_EXT_IDS = [].concat(DONE_EXT.A, DONE_EXT.B, DONE_EXT.C, DONE_EXT.D);
const EXEMPT_A = DONE_EXT.A.slice();
const GATED_LOCAL_MODULES = [].concat(DONE_EXT.B, DONE_EXT.C, DONE_EXT.D);

// 底层调用点映射：非 done_ext 的归属明确写死，不能出现“待确认”
const CALLER_MAPPING = [
  { file: 'lib/ai/augmentStock.js', line: 259, module: 'M124', inScope: false, decision: '保留（M124 综合增强，非 done_ext）' },
  { file: 'lib/ai/augmentStock.js', line: 374, module: 'M008', inScope: true, decision: '仅 purpose=m008 时拦（M008 done_ext）' },
  { file: 'lib/ai/companyDeep.js', line: 247, module: 'non-done_ext', inScope: false, decision: '保留（公司深度分析，非目标模块）' },
  { file: 'lib/ai/companyDeep.js', line: 259, module: 'non-done_ext', inScope: false, decision: '保留（公司深度分析，非目标模块）' },
  { file: 'lib/ai/market.js', line: 76, module: 'M010', inScope: true, decision: '门禁 M010' },
  { file: 'lib/ai/market.js', line: 201, module: 'M079', inScope: true, decision: '门禁 M079' },
  { file: 'lib/ai/research.js', line: 85, module: 'M064', inScope: true, decision: '门禁 M064' },
  { file: 'lib/ai/research.js', line: 182, module: 'M065', inScope: true, decision: '门禁 M065' },
  { file: 'lib/ai/valuation.js', line: 432, module: 'M037', inScope: true, decision: '门禁 M037（专属确定性估值豁免）' },
  { file: 'lib/changeAnalysis.js', line: 295, module: 'M039/M046/M052', inScope: true, decision: '联合门禁 M039/M046/M052' },
  { file: 'lib/dedicatedFactor.js', line: 225, module: 'non-done_ext', inScope: false, decision: '保留（专属因子，非 done_ext）' },
  { file: 'lib/eventEngine.js', line: 0, module: 'non-done_ext', inScope: false, decision: '保留（事件引擎，非 done_ext）' },
  { file: 'lib/hotTopics.js', line: 297, module: 'M004', inScope: true, decision: '门禁 M004' },
  { file: 'lib/industryProsperityAnalysis.js', line: 323, module: 'M080', inScope: true, decision: '门禁 M080' },
  { file: 'lib/reviewLlm.js', line: 118, module: 'M104', inScope: true, decision: '门禁 M104（reviewService 层短路）' },
  { file: 'lib/stockReview.js', line: 1752, module: 'M099', inScope: true, decision: '既有 shortCircuitLocalM099 路径兼容保留' },
  { file: 'lib/ai/earnings.js', line: 0, module: 'non-done_ext', inScope: false, decision: '保留（财报解读，非 done_ext）' },
];

function walkJs(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === '_backup' || ent.name === 'dialogue') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJs(full, out);
    else if (ent.isFile() && /\.js$/i.test(ent.name)) out.push(full);
  }
}

function readText(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; }
}

function scanGateCoverage(root) {
  const files = [];
  walkJs(path.join(root, 'lib'), files);
  walkJs(path.join(root, 'routes'), files);
  const srv = path.join(root, 'server.js');
  if (fs.existsSync(srv)) files.push(srv);
  const corpus = files.map(f => ({ rel: path.relative(root, f).replace(/\\/g, '/'), text: readText(f) }));
  const result = [];
  for (const id of GATED_LOCAL_MODULES) {
    const needles = [
      "localAiBlocked('" + id + "')",
      'localAiBlocked("' + id + '")',
      "localAiBlockResult('" + id + "')",
      'localAiBlockResult("' + id + '")',
    ];
    if (id === 'M099') needles.push('shortCircuitLocalM099');
    const hits = [];
    for (const f of corpus) {
      if (needles.some(n => f.text.includes(n))) hits.push(f.rel);
    }
    result.push({ module: id, covered: hits.length > 0, files: hits });
  }
  return result;
}

function checkAudit(root) {
  const p = path.join(root, AUDIT_REL);
  const text = readText(p);
  const missingIds = DONE_EXT_IDS.filter(id => !text.includes(id));
  const pending = /待确认/.test(text);
  return {
    path: AUDIT_REL.replace(/\\/g, '/'),
    exists: !!text,
    hasAll16Ids: missingIds.length === 0,
    missingIds,
    hasPendingMarker: pending,
    ok: !!text && missingIds.length === 0 && !pending,
  };
}

function checkMapping(root) {
  const unresolved = [];
  for (const m of CALLER_MAPPING) {
    const exists = fs.existsSync(path.join(root, m.file));
    if (!exists || !m.decision || /待确认/.test(m.decision)) unresolved.push(m);
  }
  return { entries: CALLER_MAPPING, unresolved, ok: unresolved.length === 0 };
}

function parseValidUntil(s) {
  if (!s) return null;
  const str = String(s).trim();
  // 北京时间字面量：加 +08:00 显式解析，避免宿主时区影响
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(str)) {
    return new Date(str.replace(' ', 'T') + '+08:00');
  }
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

function loadTtlConfig(root) {
  try {
    const rules = JSON.parse(fs.readFileSync(path.join(root, 'config', 'exam-rules.json'), 'utf8'));
    return rules && rules.ttl ? rules.ttl : {};
  } catch (e) { return {}; }
}

function scanFeeds(root, feedDir, now, ttlCfg) {
  const base = feedDir || path.join(root, 'data', 'feed', 'exam');
  const modules = {};
  for (const id of GATED_LOCAL_MODULES) modules[id] = { module: id, files: [], staleCount: 0, validCount: 0, representative: null, hasValid: false, validUntil: null, ttlKind: null, ttlSource: null, stale: null };
  const staleList = [];
  if (!fs.existsSync(base)) return { modules, staleList };
  for (const name of fs.readdirSync(base)) {
    const dir = path.join(base, name);
    let st;
    try { st = fs.statSync(dir); } catch (e) { continue; }
    if (!st.isDirectory()) continue;
    for (const fn of fs.readdirSync(dir)) {
      if (!fn.endsWith('.json')) continue;
      let j;
      try { j = JSON.parse(fs.readFileSync(path.join(dir, fn), 'utf8')); } catch (e) { continue; }
      const mod = j.module || name;
      if (!modules[mod]) continue;
      const vu = parseValidUntil(j.validUntil);
      const expired = !vu || vu.getTime() < now.getTime();
      const ttlKind = j.ttlKind || null;
      const rec = {
        file: path.join(name, fn).replace(/\\/g, '/'),
        collectDate: j.collectDate || null,
        validUntil: j.validUntil || null,
        ttlKind,
        ttlSource: ttlKind ? ('config/exam-rules.json ttl.' + ttlKind) : 'missing-in-feed',
        configTtl: ttlKind && ttlCfg ? ttlCfg[ttlKind] || null : null,
        expired,
        platform: j.takerPlatform || null,
        target: j.targetSlug || null,
      };
      modules[mod].files.push(rec);
      if (expired) { modules[mod].staleCount++; staleList.push({ module: mod, ...rec }); } else modules[mod].validCount++;
    }
  }
  for (const id of GATED_LOCAL_MODULES) {
    const m = modules[id];
    m.files.sort((a, b) => String(b.collectDate || '').localeCompare(String(a.collectDate || '')) || String(b.validUntil || '').localeCompare(String(a.validUntil || '')));
    const rep = m.files[0] || null;
    m.representative = rep ? rep.file : null;
    m.validUntil = rep ? rep.validUntil : null;
    m.ttlKind = rep ? rep.ttlKind : null;
    m.ttlSource = rep ? rep.ttlSource : null;
    m.stale = rep ? rep.expired : true;
    m.hasValid = m.validCount > 0;
  }
  return { modules, staleList };
}

function loadCutover(root) {
  const p = path.join(root, 'exam', 'cutover.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

function evaluate(options) {
  const opts = options || {};
  const root = path.resolve(opts.root || PROJECT_ROOT);
  const now = opts.now ? new Date(opts.now) : new Date();
  const ttlCfg = loadTtlConfig(root);
  const coverage = scanGateCoverage(root);
  const missingCoverage = coverage.filter(c => !c.covered).map(c => c.module);
  const audit = checkAudit(root);
  const mapping = checkMapping(root);
  const testPresent = fs.existsSync(path.join(root, TEST_REL));
  const cutoverDoc = loadCutover(root);
  const cutoverModules = cutoverDoc && cutoverDoc.modules ? Object.values(cutoverDoc.modules) : [];
  const badLocalDeleted = cutoverModules.filter(m => m && m.localDeleted === true && m.state !== 'external_feed_verified' && m.externalFeedVerified !== true).map(m => m.moduleId);
  const cutoverReady = !!cutoverDoc && cutoverModules.length > 0 && badLocalDeleted.length === 0;
  const coverageReady = missingCoverage.length === 0 && audit.ok && mapping.ok && testPresent;
  const feedDir = opts.feedDir || path.join(root, 'data', 'feed', 'exam');
  const feed = scanFeeds(root, feedDir, now, ttlCfg);
  const feedMissing = GATED_LOCAL_MODULES.filter(id => !feed.modules[id].hasValid);
  // feedReady 仅看对应模块是否存在未过期外部 feed；缺 feed 只告警，不阻断 coverageReady 覆盖硬门
  const feedReady = feedMissing.length === 0;
  return {
    taskId: 149,
    schemaVersion: 'v17',
    generatedAt: new Date().toISOString(),
    now: now.toISOString(),
    readOnly: true,
    network: false,
    modelCalls: 0,
    coverageReady,
    coverage: {
      doneExt: DONE_EXT_IDS,
      gatedLocal: GATED_LOCAL_MODULES,
      exemptA: EXEMPT_A,
      coverage,
      missingCoverage,
      audit,
      mapping: { ok: mapping.ok, unresolved: mapping.unresolved, entries: mapping.entries.length },
      testScriptPresent: testPresent,
    },
    feedReady,
    cutover: {
      present: !!cutoverDoc,
      version: cutoverDoc ? cutoverDoc.version : null,
      moduleCount: cutoverModules.length,
      cutoverReady,
      badLocalDeleted,
      rule: '未达 external_feed_verified 不得 local_deleted',
      modules: cutoverDoc && cutoverDoc.modules ? cutoverDoc.modules : {},
    },
    feed: {
      note: 'feedReady 仅当全部历史外包模块存在有效外部 feed 为 true；coverageReady 是硬门，feedReady 只告警；TTL 只取 config/exam-rules.json 的 ttl.*（opinion=30自然日、market=次交易日09:15）',
      ttlConfig: ttlCfg,
      modules: feed.modules,
      missingValidModules: feedMissing,
      staleList: feed.staleList,
      cutoverFeedVerifiedCount: cutoverModules.filter(m => m && (m.state === 'external_feed_verified' || m.externalFeedVerified === true)).length,
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  const opts = { json: args.includes('--json') };
  const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  if (get('--root')) opts.root = path.resolve(get('--root'));
  if (get('--feed-dir')) opts.feedDir = path.resolve(get('--feed-dir'));
  if (get('--now')) opts.now = get('--now');
  const r = evaluate(opts);
  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    console.log('[149 readiness] coverageReady=' + r.coverageReady + ' | feedReady=' + r.feedReady);
    console.log('  13 个有本地链 done_ext 门禁覆盖: ' + (r.coverage.missingCoverage.length ? ('缺失 ' + r.coverage.missingCoverage.join(',')) : '全部覆盖') + '（A 类已删链豁免: ' + EXEMPT_A.join(',') + '）');
    console.log('  audit: ' + (r.coverage.audit.ok ? 'ok' : 'FAIL') + ' | mapping: ' + (r.coverage.mapping.ok ? 'ok' : 'FAIL') + ' | testScript: ' + (r.coverage.testScriptPresent ? 'present' : 'missing'));
    console.log('  feed 有效模块: ' + (GATED_LOCAL_MODULES.length - r.feed.missingValidModules.length) + '/' + GATED_LOCAL_MODULES.length + (r.feed.missingValidModules.length ? ('，缺失/过期: ' + r.feed.missingValidModules.join(',')) : ''));
    if (r.feed.missingValidModules.includes('M104')) {
      const m104 = r.feed.modules.M104;
      console.log('  P2 12-25 代表卷 stale: M104 ' + (m104.representative || '(无)') + ' validUntil=' + (m104.validUntil || 'n/a'));
    }
    console.log('  feedReady 仅告警，不阻断；coverageReady 为硬门。');
  }
  process.exit(r.coverageReady ? 0 : 1);
}

if (require.main === module) main();
module.exports = { evaluate, DONE_EXT, DONE_EXT_IDS, GATED_LOCAL_MODULES, EXEMPT_A, CALLER_MAPPING, loadCutover };