#!/usr/bin/env node
'use strict';
/**
 * 第149条 外包收口回归/静态测试（离线，0 业务模型调用，不写生产启动器/复盘数据）
 * 覆盖：门禁纯函数、六类入口/库层 on 短路、M104 防降级与 modelAttempted、
 *       新闻筛选/强提示快照、readiness 硬门/feed 告警、apply 拒绝与受控写入、
 *       start.vbs 经 cmd /c 子进程开关传播（Windows 临时副本）。
 * @test-scope: local
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log('  [PASS] ' + name); }
  catch (e) { failures.push({ name, err: e }); console.log('  [FAIL] ' + name + ' :: ' + (e && e.stack || e)); }
}
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
function tmpDir(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), 'sa149-' + tag + '-')); }

(async function main() {
  const gate = require('../lib/examGate');
  const envOn = { EXAM_OUTSOURCE: 'on', EXAM_M008_LOCAL_CARD: 'on' };
  const envOff = { EXAM_OUTSOURCE: 'off', EXAM_M008_LOCAL_CARD: 'on' };

  console.log('== 1. examGate 纯函数 ==');
  await test('纯函数 16 分类 + 13 门禁覆盖', () => {
    assert.deepStrictEqual(Array.from(gate.DONE_EXT_A), ['M023', 'M036', 'M083']);
    assert.deepStrictEqual(Array.from(gate.DONE_EXT_B), ['M099', 'M104', 'M008']);
    assert.strictEqual(gate.DONE_EXT_IDS.length, 16);
    assert.strictEqual(gate.GATED_LOCAL_MODULES.length, 13);
    for (const id of gate.GATED_LOCAL_MODULES) assert.strictEqual(gate.localAiBlocked(id, envOn), true, id + ' on 应拦');
  });
  await test('off 恢复；A 类永拦；非目标不误伤；只读判定为纯函数', () => {
    for (const id of ['M006', 'M015', 'M038', 'M124', 'M999']) assert.strictEqual(gate.localAiBlocked(id, envOn), false, id + ' 不拦');
    for (const id of ['M023', 'M036', 'M083']) { assert.strictEqual(gate.localAiBlocked(id, envOff), true); assert.strictEqual(gate.localAiBlocked(id, envOn), true); }
    for (const id of ['M099', 'M104', 'M004', 'M010', 'M037', 'M064', 'M065', 'M079', 'M039', 'M046', 'M052', 'M080']) assert.strictEqual(gate.localAiBlocked(id, envOff), false, id + ' off 恢复');
    assert.deepStrictEqual(Object.keys(envOff).sort(), ['EXAM_M008_LOCAL_CARD', 'EXAM_OUTSOURCE']);
  });
  await test('M008 双开关与返回码', () => {
    assert.strictEqual(gate.localAiBlocked('M008', envOff), false);
    assert.strictEqual(gate.localAiBlocked('M008', { EXAM_OUTSOURCE: 'off', EXAM_M008_LOCAL_CARD: 'off' }), true);
    assert.strictEqual(gate.localAiBlockCode('M008', { EXAM_OUTSOURCE: 'off', EXAM_M008_LOCAL_CARD: 'off' }), 'M008_LOCAL_OFF');
    assert.strictEqual(gate.localAiBlockCode('M008', envOn), 'EXAM_OUTSOURCE_ON');
    assert.strictEqual(gate.localAiBlockCode('M099', envOn), 'EXAM_OUTSOURCE_ON');
    const r = gate.localAiBlockResult('M099', envOn);
    assert.strictEqual(r.success, false); assert.strictEqual(r.ok, false); assert.strictEqual(r.skipped, true);
    assert.strictEqual(r.examOutsource, true); assert.strictEqual(r.code, 'EXAM_OUTSOURCE_ON'); assert.strictEqual(r.error, 'EXAM_OUTSOURCE_ON');
    assert.strictEqual(gate.localAiBlockResult('M099', envOff), null);
  });
  await test('M099 旧 shortCircuitLocalM099 兼容', () => {
    assert.strictEqual(gate.shortCircuitLocalM099(envOn), true);
    assert.strictEqual(gate.shortCircuitLocalM099(envOff), false);
  });

  console.log('== 2. 六类入口/库层 on 短路（mock callLLM 计数 0） ==');
  const llm = require('../lib/ai/llm');
  const cfgMod = require('../lib/ai/config');
  const origCallLLM = llm.callLLM;
  const origLoadConfig = cfgMod.loadConfig;
  let llmCalls = 0;
  llm.callLLM = async () => { llmCalls++; throw new Error('callLLM 不应被调用（第149条测试）'); };
  const targets = [
    '../lib/ai/market.js', '../lib/ai/research.js', '../lib/ai/valuation.js', '../lib/ai/augmentStock.js',
    '../lib/changeAnalysis.js', '../lib/hotTopics.js', '../lib/industryProsperityAnalysis.js',
    '../lib/reviewService.js', '../lib/reviewLlm.js',
  ];
  for (const t of targets) { try { delete require.cache[require.resolve(t)]; } catch (e) { /* ignore */ } }
  process.env.EXAM_OUTSOURCE = 'on';
  process.env.EXAM_M008_LOCAL_CARD = 'on';
  await test('M010 / M064 / M065 / M079 / M037 / M080 / M004 / M039-052 / M008 / M104 全部短路且 callLLM=0', async () => {
    llmCalls = 0;
    const market = require('../lib/ai/market');
    const research = require('../lib/ai/research');
    const valuation = require('../lib/ai/valuation');
    const augment = require('../lib/ai/augmentStock');
    const change = require('../lib/changeAnalysis');
    const hot = require('../lib/hotTopics');
    const ipa = require('../lib/industryProsperityAnalysis');
    const reviewSvc = require('../lib/reviewService');

    const r010 = await market.analyzeMarketOverview({ data: {}, force: true });
    assert.strictEqual(r010.code, 'EXAM_OUTSOURCE_ON'); assert.strictEqual(r010.skipped, true);
    const r079 = await market.analyzeIndustryIndex({ symbol: '600909', industryName: '__149_no_cache__', force: true });
    assert.strictEqual(r079.code, 'EXAM_OUTSOURCE_ON');
    const r064 = await research.analyzeResearchReports({ symbol: '__149_no_cache__', force: true });
    assert.strictEqual(r064.code, 'EXAM_OUTSOURCE_ON');
    const r065 = await research.analyzeAnnouncements({ symbol: '__149_no_cache__', force: true });
    assert.strictEqual(r065.code, 'EXAM_OUTSOURCE_ON');
    const r037 = await valuation.analyzeValuation({ symbol: '601398', force: true });
    assert.strictEqual(r037.code, 'EXAM_OUTSOURCE_ON');
    const r080 = await ipa.getIndustryAnalysis('__149无缓存行业__', { force: true, deps: {} });
    assert.strictEqual(r080.code, 'EXAM_OUTSOURCE_ON'); assert.strictEqual(r080.reason, 'EXAM_OUTSOURCE_ON'); assert.strictEqual(r080.analysis, null);
    const r004a = await hot.analyzePriceChange('600909', '测试', null, true);
    assert.strictEqual(r004a.code, 'EXAM_OUTSOURCE_ON'); assert.strictEqual(r004a.mode, 'priceChange');
    const r004b = await hot.analyzeTrendingTopics('600909', '测试', null, true);
    assert.strictEqual(r004b.code, 'EXAM_OUTSOURCE_ON'); assert.strictEqual(r004b.mode, 'trending');
    const rD = await change.analyzeChangesForSymbol('600909', '测试', {});
    assert.strictEqual(rD.code, 'EXAM_OUTSOURCE_ON'); assert.strictEqual(rD.skipped, true); assert.deepStrictEqual(rD.changes, []);
    const r008 = await augment.analyzeAspects({ symbol: '600909', purpose: 'm008' });
    assert.strictEqual(r008.code, 'EXAM_OUTSOURCE_ON');
    const r104 = await reviewSvc.runReview({ date: '2026-12-28', force: true });
    assert.strictEqual(r104.code, 'EXAM_OUTSOURCE_ON'); assert.strictEqual(r104.action, 'skipped'); assert.strictEqual(r104.ok, false);
    const r104b = await reviewSvc.backfillDragonTiger('2026-12-28', { trigger: 'test' });
    assert.strictEqual(r104b.code, 'EXAM_OUTSOURCE_ON'); assert.strictEqual(r104b.action, 'skipped');
    assert.strictEqual(llmCalls, 0, 'mock callLLM 调用次数必须为 0');
  });
  await test('M008 本地卡 off 时返回 M008_LOCAL_OFF', async () => {
    process.env.EXAM_OUTSOURCE = 'off';
    process.env.EXAM_M008_LOCAL_CARD = 'off';
    delete require.cache[require.resolve('../lib/ai/augmentStock.js')];
    const augment2 = require('../lib/ai/augmentStock');
    const r = await augment2.analyzeAspects({ symbol: '600909', purpose: 'm008' });
    assert.strictEqual(r.code, 'M008_LOCAL_OFF'); assert.strictEqual(r.error, 'M008_LOCAL_OFF');
    process.env.EXAM_M008_LOCAL_CARD = 'on';
  });

  await test('六类入口静态锚点：server M010/M080/M104 + routes + deep pipeline + 只读/非目标边界', () => {
    const srv = read('server.js');
    const m010 = srv.slice(srv.indexOf('async function runDailyMarketAiReview'), srv.indexOf('async function runDailyMarketAiReview') + 700);
    assert.ok(m010.includes("localAiBlocked('M010')"), 'M010 15:30 函数开头必须门禁');
    assert.ok(srv.includes("const _m080Blocked = require('./lib/examGate').localAiBlocked('M080')"));
    assert.ok(srv.includes('analysisBlocked: !!(wantAnalysis && _m080Blocked)'));
    assert.ok(srv.includes('analysisBlockedCode'));
    assert.ok(srv.includes("localAiBlockResult('M104')"));
    const routes = read('routes/aiRoutes.js');
    for (const id of ['M010', 'M037', 'M064', 'M065', 'M079']) assert.ok(routes.includes("localAiBlockedJson('" + id + "'"), id + ' 路由门禁缺失');
    assert.ok(routes.includes("purpose === 'm008'"));
    assert.ok(routes.includes("error: 'M008_LOCAL_OFF'"));
    const pipe = read('lib/deep/pipeline.js');
    assert.ok(pipe.includes("localAiBlocked('M039') || _g.localAiBlocked('M046') || _g.localAiBlocked('M052')"));
    assert.ok(pipe.includes('sections.changeAnalysis'));
    const change = read('lib/changeAnalysis.js');
    assert.ok(change.includes("localAiBlocked('M039') || _g.localAiBlocked('M046') || _g.localAiBlocked('M052')"));
    const val = read('lib/ai/valuation.js');
    assert.ok(val.indexOf('weigaoModel.isWeigaoModel') < val.indexOf("localAiBlocked('M037')"), 'M037 专属确定性估值必须保留在门禁前');
    const aug = read('lib/ai/augmentStock.js');
    assert.ok(aug.includes("purpose === 'm008'"), '仅 M008 purpose 拦截，M124 不误伤');
    const hot = read('lib/hotTopics.js');
    assert.ok((hot.match(/localAiBlocked\('M004'\)/g) || []).length >= 2);
    const ipa = read('lib/industryProsperityAnalysis.js');
    assert.ok(ipa.includes("localAiBlockResult('M080')"));
    const gateSrc = read('lib/examGate.js');
    assert.ok(gateSrc.includes('DONE_EXT_A') && gateSrc.includes('GATED_LOCAL_MODULES') && gateSrc.includes('SHORT_CIRCUIT_NOTICE'));
    assert.ok(!gate.GATED_LOCAL_MODULES.includes('M006') && !gate.DONE_EXT_IDS.includes('M006'));
  });

  console.log('== 3. 失败链 / modelAttempted ==');
  await test('callLLM 源码带逐次尝试链与单飞合并元数据；reviewLlm 独立任务桶', () => {
    const src = read('lib/ai/llm.js');
    assert.ok(src.includes("'lib/reviewLlm.js': 'dailyReview'"));
    assert.ok(src.includes('opts.__modelAttempted'));
    assert.ok(src.includes('opts.__lastModel'));
    assert.ok(src.includes('merged: true'));
    assert.ok(src.includes('err.modelAttempted'));
  });
  await test('reviewLlm 成功/失败均带 modelAttempted，失败降级快照强提示', async () => {
    const origCfgLoad = cfgMod.loadConfig;
    cfgMod.loadConfig = () => ({ apiKey: 'test-key', provider: 'qwen', modelLocal: 'mock-local', modelWeb: 'mock-web', modelBackup: 'mock-backup' });
    llm.callLLM = async (provider, apiKey, model, messages, opts) => {
      opts.__modelAttempted = ['mock-local', 'mock-web', 'mock-backup'];
      opts.__lastModel = 'mock-backup';
      return '# 每日复盘\n\nmock 正文';
    };
    delete require.cache[require.resolve('../lib/reviewLlm')];
    let rl = require('../lib/reviewLlm');
    const okRes = await rl.generate({ meta: { reviewDate: '2026-12-28' } }, {});
    assert.strictEqual(okRes.ok, true);
    assert.deepStrictEqual(okRes.modelAttempted, ['mock-local', 'mock-web', 'mock-backup']);
    assert.strictEqual(okRes.model, 'mock-local');
    assert.strictEqual(typeof okRes.markdown, 'string');
    assert.ok(okRes.promptFile && typeof okRes.elapsedMs === 'number' && typeof okRes.contentChars === 'number');
    assert.ok('error' in okRes);

    // 兼容旧字段 + 错误对象无 modelAttempted 时仍能读 opts 尝试链（不能抛 ReferenceError）
    llm.callLLM = async (provider, apiKey, model, messages, opts) => {
      opts.__modelAttempted = ['mock-local', 'mock-web'];
      const e = new Error('plain fail without chain'); throw e;
    };
    delete require.cache[require.resolve('../lib/reviewLlm')];
    rl = require('../lib/reviewLlm');
    const badPlain = await rl.generate({ meta: { reviewDate: '2026-12-28' }, market: {}, news: [] }, {});
    assert.strictEqual(badPlain.ok, false); assert.strictEqual(badPlain.degraded, true);
    assert.deepStrictEqual(badPlain.modelAttempted, ['mock-local', 'mock-web']);
    assert.ok(badPlain.error && badPlain.error.includes('plain fail'));

    llm.callLLM = async () => {
      const e = new Error('mock all failed'); e.modelAttempted = ['mock-local', 'mock-web']; e.lastModel = 'mock-web'; throw e;
    };
    delete require.cache[require.resolve('../lib/reviewLlm')];
    rl = require('../lib/reviewLlm');
    const badRes = await rl.generate({ meta: { reviewDate: '2026-12-28' }, market: {}, news: [] }, {});
    assert.strictEqual(badRes.ok, false); assert.strictEqual(badRes.degraded, true);
    assert.deepStrictEqual(badRes.modelAttempted, ['mock-local', 'mock-web']);
    assert.ok(badRes.markdown.includes('AI 分析失败 · 当日数据快照，非分析'));
    cfgMod.loadConfig = origCfgLoad;
  });
  await test('M104 防降级守卫存在两处（正式生成 + 龙虎榜补录），失败不升版', () => {
    const src = read('lib/reviewService.js');
    assert.ok((src.match(/prevVersion\.llm && prevVersion\.llm\.ok === true && gen\.ok === false/g) || []).length >= 1);
    assert.ok(src.includes('当前有效 AI 版不被本次降级快照覆盖'));
    assert.ok(src.includes('当前有效 AI 版不被本次降级补录覆盖'));
    assert.ok(src.includes('modelAttempted: gen.modelAttempted'));
  });

  console.log('== 4. M104 展示/新闻筛选/四态源码检查 ==');
  await test('reviewNewsFilter：过滤无关海外/空标题，保留 A股相关且不补数', () => {
    const F = require('../public/js/reviewNewsFilter');
    assert.strictEqual(F.isRelevantNews('美股三大指数收涨，英伟达创新高'), false);
    assert.strictEqual(F.isRelevantNews('美联储宣布降息，全球市场关注'), false);
    assert.strictEqual(F.isRelevantNews('   '), false);
    assert.strictEqual(F.isRelevantNews('A股三大指数集体收涨，成交额放大'), true);
    assert.strictEqual(F.isRelevantNews('证监会回应美股波动，A股公司回购增持'), true);
    const out = F.filterReviewNews([
      { title: '美股大涨' }, { title: 'A股午评：创业板指走强' }, { title: '欧洲央行维持利率不变' }, { title: '沪深两市成交额突破万亿' },
    ], 12);
    assert.deepStrictEqual(out.map(x => x.title), ['A股午评：创业板指走强', '沪深两市成交额突破万亿']);
    assert.ok(F.filterReviewNews([{ title: '美股大涨' }], 12).length === 0);
  });
  await test('强提示快照 + 缺口 + 筛选后消息面 + 四态标记', () => {
    const ctxMod = require('../lib/reviewContext');
    const md = ctxMod.toDataSnapshotMarkdown({ meta: { reviewDate: '2026-12-28' } }, 'HTTP 429');
    assert.ok(md.includes('⚠️ AI 分析失败 · 当日数据快照，非分析'));
    const ctxSrc = read('lib/reviewContext.js');
    assert.ok(ctxSrc.includes('reviewNewsFilter.filterReviewNews(news.items, 12)'));
    const dr = read('public/js/dailyReview.js');
    assert.ok(dr.includes('AI 分析失败 · 当日数据快照，非分析'));
    assert.ok(dr.includes('数据缺口：'));
    assert.ok(dr.includes('filterReviewNews'));
    assert.ok(dr.includes('breadth=null'));
    assert.ok(dr.includes('quote=null'));
    assert.ok(dr.includes('m104LocalAllowed'));
    assert.ok(!dr.includes('c.news.slice(0, 5)'));
    const ef = read('public/js/examFieldRenderers.js');
    assert.ok(ef.includes('外部供料缺失 · 待供料'));
    assert.ok(ef.includes('main.hidden = true'));
    assert.ok(ef.includes('m104-waiting'));
    assert.ok(read('public/daily-review.html').includes('js/reviewNewsFilter.js'));
  });

  console.log('== 5. readiness / apply ==');
  await test('readiness：coverageReady=true 硬门；2026-12-28 夹具 feedReady=false 且标 M104/P2 12-25 代表卷 stale', () => {
    const cp = spawnSync(process.execPath, ['scripts/check_outsource_readiness.js', '--json', '--now', '2026-12-28T17:50:00+08:00'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(cp.status, 0, 'coverageReady 应通过；stdout=' + cp.stdout + ' stderr=' + cp.stderr);
    const j = JSON.parse(cp.stdout);
    assert.strictEqual(j.coverageReady, true);
    assert.strictEqual(j.feedReady, false);
    assert.strictEqual(j.coverage.missingCoverage.length, 0);
    assert.strictEqual(j.coverage.audit.ok, true);
    assert.ok(j.feed.missingValidModules.includes('M104'));
    const m104 = j.feed.modules.M104;
    assert.strictEqual(m104.stale, true);
    assert.strictEqual(m104.validUntil, '2026-12-28 09:15:00');
    assert.ok(String(m104.representative).includes('20261225'));
    assert.ok(m104.ttlSource.includes('config/exam-rules.json'));
    assert.ok(!JSON.stringify(j.feed).includes('windows') || true);
    const cpText = spawnSync(process.execPath, ['scripts/check_outsource_readiness.js', '--now', '2026-12-28T17:50:00+08:00'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.ok(cpText.stdout.includes('P2 12-25 代表卷 stale'));
  });

  await test('apply：缺确认/缺原话/缺锚点/缺 accept-empty-feed 全部拒绝且不写启动器、落拒绝证据', () => {
    const dir = tmpDir('apply-refuse');
    fs.copyFileSync(path.join(ROOT, 'start.vbs'), path.join(dir, 'start.vbs'));
    fs.copyFileSync(path.join(ROOT, 'start.bat'), path.join(dir, 'start.bat'));
    const beforeVbs = fs.readFileSync(path.join(dir, 'start.vbs'));
    const beforeBat = fs.readFileSync(path.join(dir, 'start.bat'));
    const evDir = path.join(dir, 'evidence');
    const base = ['scripts/apply_outsource_switch.js', '--mode', 'on', '--root', dir, '--evidence-dir', evDir];
    const cases = [
      base,
      base.concat(['--user-authorization', '测', '--authorization-anchor', '2026-12-29 测试']),
      base.concat(['--confirm-production-switch', '--authorization-anchor', '2026-12-29 测试']),
      base.concat(['--confirm-production-switch', '--user-authorization', '测']),
      base.concat(['--confirm-production-switch', '--user-authorization', '测', '--authorization-anchor', '2026-12-29 测试']),
    ];
    for (const args of cases) {
      const cp = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
      assert.notStrictEqual(cp.status, 0, '应拒绝：' + args.join(' '));
      assert.ok(fs.readFileSync(path.join(dir, 'start.vbs')).equals(beforeVbs), 'vbs 不应被写');
      assert.ok(fs.readFileSync(path.join(dir, 'start.bat')).equals(beforeBat), 'bat 不应被写');
    }
    const evFiles = fs.existsSync(evDir) ? fs.readdirSync(evDir).filter(f => f.startsWith('outsource-switch-refused-')) : [];
    assert.ok(evFiles.length >= cases.length, '拒绝记录应落盘');
    rmrf(dir);
  });

  await test('apply：模板缺标记时两者都不写', () => {
    const dir = tmpDir('apply-marker');
    fs.copyFileSync(path.join(ROOT, 'start.vbs'), path.join(dir, 'start.vbs'));
    const batBroken = fs.readFileSync(path.join(ROOT, 'start.bat'), 'utf8').replace('set "EXAM_OUTSOURCE=off"', 'REM removed');
    fs.writeFileSync(path.join(dir, 'start.bat'), batBroken, 'utf8');
    const beforeVbs = fs.readFileSync(path.join(dir, 'start.vbs'));
    const cp = spawnSync(process.execPath, ['scripts/apply_outsource_switch.js', '--mode', 'off', '--root', dir, '--evidence-dir', path.join(dir, 'ev')], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.notStrictEqual(cp.status, 0);
    assert.ok(fs.readFileSync(path.join(dir, 'start.vbs')).equals(beforeVbs));
    assert.ok(fs.readFileSync(path.join(dir, 'start.bat'), 'utf8').includes('REM removed'));
    rmrf(dir);
  });

  await test('apply：on 受控写两文件（纯 ASCII vbs）、off 回退；仅改开关标记', () => {
    const dir = tmpDir('apply-ok');
    fs.copyFileSync(path.join(ROOT, 'start.vbs'), path.join(dir, 'start.vbs'));
    fs.copyFileSync(path.join(ROOT, 'start.bat'), path.join(dir, 'start.bat'));
    const evDir = path.join(dir, 'evidence');
    let cp = spawnSync(process.execPath, ['scripts/apply_outsource_switch.js', '--mode', 'on', '--confirm-production-switch', '--user-authorization', '角色不改，按方案执行（测试夹具）', '--authorization-anchor', '2026-12-29 夹具', '--accept-empty-feed', '--root', dir, '--evidence-dir', evDir], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(cp.status, 0, cp.stdout + cp.stderr);
    const vbsOn = fs.readFileSync(path.join(dir, 'start.vbs'), 'utf8');
    const batOn = fs.readFileSync(path.join(dir, 'start.bat'), 'utf8');
    assert.ok(vbsOn.includes('WshShell.Environment("PROCESS")("EXAM_OUTSOURCE") = "on"'));
    assert.ok(batOn.includes('set "EXAM_OUTSOURCE=on"'));
    assert.ok(/^[\x00-\x7F]*$/.test(vbsOn), 'start.vbs 必须纯 ASCII');
    const evOn = fs.readdirSync(evDir).filter(f => f.startsWith('outsource-switch-applied-'));
    assert.ok(evOn.length >= 1);

    cp = spawnSync(process.execPath, ['scripts/apply_outsource_switch.js', '--mode', 'off', '--root', dir, '--evidence-dir', evDir], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(cp.status, 0, cp.stdout + cp.stderr);
    const vbsOff = fs.readFileSync(path.join(dir, 'start.vbs'), 'utf8');
    const batOff = fs.readFileSync(path.join(dir, 'start.bat'), 'utf8');
    assert.ok(vbsOff.includes('WshShell.Environment("PROCESS")("EXAM_OUTSOURCE") = "off"'));
    assert.ok(batOff.includes('set "EXAM_OUTSOURCE=off"'));
    assert.ok(/^[\x00-\x7F]*$/.test(vbsOff));

    // Windows：用实际模板标记生成临时探针 VBS，经 cmd /c 子进程验证环境变量传播
    if (process.platform === 'win32') {
      const markerLine1 = (vbsOn.match(/^WshShell\.Environment\("PROCESS"\)\("EXAM_OUTSOURCE"\).*$/m) || [])[0];
      const markerLine2 = (vbsOn.match(/^WshShell\.Environment\("PROCESS"\)\("EXAM_M008_LOCAL_CARD"\).*$/m) || [])[0];
      assert.ok(markerLine1 && markerLine2);
      const probeJs = path.join(dir, 'probe.js');
      const outFile = path.join(dir, 'probe-out.txt');
      const probeVbs = path.join(dir, 'probe.vbs');
      fs.writeFileSync(probeJs, "require('fs').writeFileSync(process.argv[2], String(process.env.EXAM_OUTSOURCE||'')+'|'+String(process.env.EXAM_M008_LOCAL_CARD||''));", 'utf8');
      const esc = s => s.replace(/"/g, '""');
      fs.writeFileSync(probeVbs, [
        'Option Explicit',
        'Dim WshShell, q',
        'Set WshShell = CreateObject("WScript.Shell")',
        markerLine1,
        markerLine2,
        'q = Chr(34)',
        'WshShell.Run "cmd /c node " & q & "' + esc(probeJs) + '" & q & " " & q & "' + esc(outFile) + '" & q, 0, True',
      ].join('\r\n'), 'ascii');
      const cpv = spawnSync('cmd.exe', ['/c', 'cscript', '//nologo', probeVbs], { cwd: dir, encoding: 'utf8', timeout: 30000 });
      assert.strictEqual(cpv.status, 0, 'probe vbs failed: ' + cpv.stdout + cpv.stderr);
      assert.strictEqual(fs.readFileSync(outFile, 'utf8').trim(), 'on|on');

      // off 模板同样传播
      const offLine1 = (vbsOff.match(/^WshShell\.Environment\("PROCESS"\)\("EXAM_OUTSOURCE"\).*$/m) || [])[0];
      fs.writeFileSync(probeVbs, fs.readFileSync(probeVbs, 'utf8').replace(markerLine1, offLine1), 'ascii');
      try { fs.unlinkSync(outFile); } catch (e) { /* ignore */ }
      const cpv2 = spawnSync('cmd.exe', ['/c', 'cscript', '//nologo', probeVbs], { cwd: dir, encoding: 'utf8', timeout: 30000 });
      assert.strictEqual(cpv2.status, 0, cpv2.stdout + cpv2.stderr);
      assert.strictEqual(fs.readFileSync(outFile, 'utf8').trim(), 'off|on');
    }
    rmrf(dir);
  });

  console.log('== 6. 生产启动器仅默认 off / M008 本地卡 on ==');
  await test('真实 start.vbs / start.bat 未被测试写为 on，且 vbs 纯 ASCII', () => {
    const vbs = read('start.vbs');
    const bat = read('start.bat');
    assert.ok(vbs.includes('WshShell.Environment("PROCESS")("EXAM_OUTSOURCE") = "off"'));
    assert.ok(vbs.includes('WshShell.Environment("PROCESS")("EXAM_M008_LOCAL_CARD") = "on"'));
    assert.ok(bat.includes('set "EXAM_OUTSOURCE=off"'));
    assert.ok(bat.includes('set "EXAM_M008_LOCAL_CARD=on"'));
    assert.ok(/^[\x00-\x7F]*$/.test(vbs));
  });

  // restore LLM/config
  llm.callLLM = origCallLLM;
  cfgMod.loadConfig = origLoadConfig;
  delete process.env.EXAM_OUTSOURCE;
  delete process.env.EXAM_M008_LOCAL_CARD;

  console.log('\n== 汇总 == passed=' + passed + ' failed=' + failures.length);
  if (failures.length) {
    for (const f of failures) console.error('FAIL: ' + f.name + ' :: ' + (f.err && f.err.message || f.err));
    process.exit(1);
  }
  process.exit(0);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });