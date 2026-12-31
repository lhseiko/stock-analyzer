'use strict';
// @test-scope: local
/**
 * 第 159 条验收测试补强：S1 runner 阻断集成 / S2a 顶层 platform 拒收 / S2b 14 类 date 正负例 / S3 21 模块夹具渲染矩阵。
 * 0 联网 / 0 模型 / 0 计费；只读本地 DB 与离线夹具；不发真实外部卷、不启 HTTP、不触达付费 API。
 * 不改业务实现、契约白名单、四态/阻断码口径、G4、启动脚本、157 冻结件。
 */
const T = require('./test_157_helpers');
const fs = require('fs');
const path = require('path');
const os = require('os');
const ROOT = T.ROOT;

const Mat = require(path.join(ROOT, 'lib', 'examMaterialV17.js'));
const Spec = require(path.join(ROOT, 'lib', 'examPaperSpecV17.js'));
const Render = require(path.join(ROOT, 'lib', 'examPaperRenderV17.js'));
const Brief = require(path.join(ROOT, 'lib', 'examPaperBriefV17.js'));
const Bridge = require(path.join(ROOT, 'lib', 'examV17IngestBridge.js'));
const Pass = require(path.join(ROOT, 'lib', 'examRunnerPass.js'));
const Api = require(path.join(ROOT, 'lib', 'examRunnerApiClient.js'));

const NOW = Date.parse('2026-12-31T10:00:00+08:00');
const NOW_ISO = '2026-12-31T10:00:00+08:00';
const BLOCKER_CODES = new Set(Object.values(Mat.BLOCKER));

const INTERNAL = ['moduleId', 'examId', 'operatingDate', 'targetSlug', 'answerContractId', 'rubricVersion',
  'classification', 'inputType', 'allowedDomains', 'windowKind', 'dataKey', 'AC-M', 'rubric', 'schemaId', 'answerContract'];
function leakTerms(markdown) { return INTERNAL.filter((t) => markdown.includes(t)); }

function assemble(o) {
  return Mat.assembleMaterials(Object.assign({ now: NOW, scope: 'watchlist', symbol: '600909' }, o));
}
function codesOf(bundle) { return bundle.blockers.map((b) => b.code); }
function hasCode(bundle, code) { return bundle.blockers.some((b) => b.code === code); }

// 简易只读 DB 桩：rows[].match(...getArgs) 命中即返回该 row；否则 null。
function stubDb(rows) {
  return { prepare: () => ({ get: (...a) => { for (const r of rows) { if (r.match(...a)) return r.row; } return null; } }) };
}

// ============ S1：直调 runner 建卷前阻断分支（非复刻） ============

T.test('S1_runner_gate_blocks_without_paper_and_no_api_call', async () => {
  // 红线核对：未新增 processTask 导出、未改业务源文件（运行时导出面核对）。
  T.ok(typeof Pass.processTask === 'undefined', 'processTask 仍未对外导出（未新增导出）');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa159-s1-'));
  const gate = {
    ok: true, code: null, reasons: [],
    transportAllowed: true, sendAllowed: true,
    startupCatchUp: { allowFirstRunLateStart: true },
  };
  const stubOps = { store: { read: () => null }, readPaperMeta: () => null };
  const stubState = {
    recoverStaleLeases() {}, read: () => ({}), acquireLease: () => ({ ok: true }),
    releaseLease() {}, recordPassStep() {}, setPhase() {},
  };
  const stubJournal = { append() {} };
  const stubMetrics = {};
  const descriptor = {
    examId: 'M064-600909-20261231-1200', hasPaper: false, meta: {},
    task: { moduleId: 'M064', targetSlug: '600909', scope: 'watchlist', operatingDate: '2026-12-31' },
  };

  let apiCalls = 0;
  const origPost = Api.postPaperWithReconcile;
  Api.postPaperWithReconcile = async () => { apiCalls++; return { ok: false, code: 'SHOULD_NOT_HIT' }; };
  try {
    const r = await Pass.runCatchUpPass({
      root, config: {}, now: NOW_ISO, gate, tasks: [descriptor],
      ops: stubOps, state: stubState, journal: stubJournal, metrics: stubMetrics,
      maxTasks: 5, maxMs: 5000,
    });
    T.eq(r.mode, 'authorized', '注入 gate 后进入 authorized 链路');
    T.ok(Array.isArray(r.processed) && r.processed.length === 1, '恰好处理注入的 1 个任务');
    const out = r.processed[0];
    T.eq(out.step, 'build_paper', '阻断发生在建卷步 build_paper');
    T.eq(out.status, 'skipped', '阻断任务 skipped，不建卷');
    T.ok(out.code && BLOCKER_CODES.has(out.code), '首阻断码合法: ' + out.code);
    T.eq(apiCalls, 0, '阻断在 postPaperWithReconcile 之前返回，Api 调用 0');
    T.eq(r.sent, 0, '未派发');
    T.eq(r.backfilled, 0, '未回填');
    const papersDir = path.join(root, 'exam', 'run', 'papers');
    const written = fs.existsSync(papersDir) && fs.readdirSync(papersDir, { recursive: true }).some((f) => f.endsWith('.md'));
    T.ok(!written, 'papers 目录未写出卷面');
  } finally {
    Api.postPaperWithReconcile = origPost;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============ S2a：顶层信封 platform 拒收 ============

const CONTRACTS = Spec.loadContracts().modules;
const BRIDGE_PAPER = {
  examId: 'M010-ALL-20261231-0900', module: 'M010', paperSha256: 'a'.repeat(64),
  takerPlatform: 'glm', allowedDomains: ['example.com'], windowKind: 'market', ttlKind: 'market', collectDate: '2026-12-31',
};
const BRIDGE_TM = { attestedPlatform: 'glm', attestation: 'fake_fixture', dispatchId: 'gd_1', sessionId: 's1' };
const GOOD_ANSWER = {
  marketRead: '结构偏强', fundFlow: '资金偏券商方向', sentiment: '情绪偏暖',
  sources: [{ url: 'https://example.com/a', date: '2026-12-31' }], asOf: '2026-12-31',
};

T.test('S2a_envelope_platform_rejected', () => {
  const rPlatform = Bridge.validateV17Answer({
    contract: CONTRACTS.M010, paper: BRIDGE_PAPER,
    answer: Object.assign({ platform: 'glm' }, GOOD_ANSWER),
    transportMeta: BRIDGE_TM, now: NOW_ISO, collectDate: '2026-12-31',
  });
  T.eq(rPlatform.code, 'FIELD_NOT_ALLOWED', '顶层 platform 拒收: ' + JSON.stringify(rPlatform));
  T.ok(rPlatform.ok === false, '含 platform 信封答案不通过');
});

// ============ S2b：14 类材料 date 正负例矩阵 ============

// —— 3 个 feed 供料类：不产答题材料、无 date 校验分支，不得硬套 MATERIAL_STALE ——
T.test('S2b_feed_types_no_material_no_stale', () => {
  ['announcement_feed', 'external_news_feed', 'rating_feed'].forEach((t) => {
    const b = assemble({ materialTypes: [t] });
    T.eq(b.materials.length, 0, t + ' 供料通道不产答题材料块');
    T.ok(!hasCode(b, Mat.BLOCKER.MATERIAL_STALE), t + ' 不套 MATERIAL_STALE');
    T.ok(b.feed === true, t + ' 标记为 feed 供料');
  });
});

// —— 1. market_snapshot：date=日K trade_date；无年龄阈值分支，缺件归 MISSING，不套 STALE ——
T.test('S2b_market_snapshot_date_positive_negative', () => {
  // 正例：注入日 K 行，材料 date 取行内 trade_date
  const db = stubDb([{ match: () => true, row: { trade_date: '2026-12-31', open: 10, high: 10.5, low: 9.8, close: 10.2, volume: 12345, volume_unit: '股' } }]);
  const pos = assemble({ materialTypes: ['market_snapshot'], db });
  T.eq(pos.materials.length, 1, '个股行情正例出材料');
  T.eq(pos.materials[0].date, '2026-12-31', 'date 取自日 K trade_date');
  T.ok(!hasCode(pos, Mat.BLOCKER.MATERIAL_STALE), 'market_snapshot 无年龄过期分支，不落 STALE');
  // 反例：无日 K 行 → MISSING，不落 STALE
  const neg = assemble({ materialTypes: ['market_snapshot'], db: stubDb([]) });
  T.ok(hasCode(neg, Mat.BLOCKER.MATERIAL_MISSING), '缺日 K 归 MISSING');
  T.ok(!hasCode(neg, Mat.BLOCKER.MATERIAL_STALE), '缺日 K 不落 STALE');
});

// —— 2. fund_flow_snapshot：date=资金流 trade_date；无年龄阈值分支 ——
T.test('S2b_fund_flow_snapshot_date_positive_negative', () => {
  const db = stubDb([{ match: () => true, row: { trade_date: '2026-12-31', main_net: 1, super_large_net: 2, large_net: 3, medium_net: 4, small_net: 5, net_amount: 6 } }]);
  const pos = assemble({ materialTypes: ['fund_flow_snapshot'], db });
  T.eq(pos.materials.length, 1, '资金流正例出材料');
  T.eq(pos.materials[0].date, '2026-12-31', 'date 取资金流 trade_date');
  T.ok(!hasCode(pos, Mat.BLOCKER.MATERIAL_STALE), 'fund_flow_snapshot 无年龄过期分支');
  const neg = assemble({ materialTypes: ['fund_flow_snapshot'], db: stubDb([]) });
  T.ok(hasCode(neg, Mat.BLOCKER.MATERIAL_MISSING), '缺资金流行归 MISSING');
  T.ok(!hasCode(neg, Mat.BLOCKER.MATERIAL_STALE), '缺资金流不落 STALE');
});

// —— 3. financial_report：TTL(valid_until) 判 STALE；三表序列缺件 MISSING ——
T.test('S2b_financial_report_ttl_stale', () => {
  const fresh = stubDb([{ match: () => true, row: { as_of: '2026-12-30', valid_until: '2027-01-30T00:00:00+08:00', value_text: JSON.stringify({ dims: '主营' }) } }]);
  const pos = assemble({ materialTypes: ['financial_report'], db: fresh });
  T.ok(!hasCode(pos, Mat.BLOCKER.MATERIAL_STALE), 'TTL 内 segment 不落 STALE');
  const stale = stubDb([{ match: () => true, row: { as_of: '2026-12-01', valid_until: '2026-12-30T00:00:00+08:00', value_text: JSON.stringify({ dims: '主营' }) } }]);
  const neg = assemble({ materialTypes: ['financial_report'], db: stale });
  T.ok(hasCode(neg, Mat.BLOCKER.MATERIAL_STALE), 'TTL 过期落 MATERIAL_STALE');
});

// —— 4. valuation_snapshot：dataAsOf 年龄 >30d 落 STALE；缺文件/缺日期 MISSING ——
T.test('S2b_valuation_snapshot_age_stale', () => {
  const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa159-val-f-'));
  fs.mkdirSync(path.join(freshRoot, 'data', 'valuation'), { recursive: true });
  fs.writeFileSync(path.join(freshRoot, 'data', 'valuation', '600909.json'), JSON.stringify({ name: '华安证券', kind: 'pe', dataAsOf: '2026-12-20' }));
  const pos = assemble({ materialTypes: ['valuation_snapshot'], root: freshRoot });
  T.ok(!hasCode(pos, Mat.BLOCKER.MATERIAL_STALE), '30 天内估值不落 STALE');
  T.eq(pos.materials.length, 1, '估值正例出材料');
  T.eq(pos.materials[0].date, '2026-12-20', 'date 取 dataAsOf');
  const staleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa159-val-s-'));
  fs.mkdirSync(path.join(staleRoot, 'data', 'valuation'), { recursive: true });
  fs.writeFileSync(path.join(staleRoot, 'data', 'valuation', '600909.json'), JSON.stringify({ name: 'x', kind: 'pe', dataAsOf: '2026-11-01' }));
  const neg = assemble({ materialTypes: ['valuation_snapshot'], root: staleRoot });
  T.ok(hasCode(neg, Mat.BLOCKER.MATERIAL_STALE), '超 30 天估值落 STALE');
  const miss = assemble({ materialTypes: ['valuation_snapshot'], root: fs.mkdtempSync(path.join(os.tmpdir(), 'sa159-val-m-')) });
  T.ok(hasCode(miss, Mat.BLOCKER.MATERIAL_MISSING), '缺估值文件归 MISSING');
  [freshRoot, staleRoot].forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});

// —— 5. industry_snapshot：date 年龄 >14d 落 STALE；未命中 MISSING ——
T.test('S2b_industry_snapshot_age_stale', () => {
  const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa159-ind-f-'));
  fs.mkdirSync(path.join(freshRoot, 'data', 'cache', 'industry_prosperity'), { recursive: true });
  fs.writeFileSync(path.join(freshRoot, 'data', 'cache', 'industry_prosperity', 'a.json'), JSON.stringify({ symbol: '600909', date: '2026-12-25', industry: { sectorName: '证券' }, verdict: '偏暖' }));
  const pos = assemble({ materialTypes: ['industry_snapshot'], root: freshRoot });
  T.ok(!hasCode(pos, Mat.BLOCKER.MATERIAL_STALE), '14 天内景气不落 STALE');
  T.eq(pos.materials.length, 1, '景气正例出材料');
  T.eq(pos.materials[0].date, '2026-12-25', '景气材料 date');
  const staleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa159-ind-s-'));
  fs.mkdirSync(path.join(staleRoot, 'data', 'cache', 'industry_prosperity'), { recursive: true });
  fs.writeFileSync(path.join(staleRoot, 'data', 'cache', 'industry_prosperity', 'b.json'), JSON.stringify({ symbol: '600909', date: '2026-11-01', industry: { sectorName: '证券' }, verdict: '冷' }));
  const neg = assemble({ materialTypes: ['industry_snapshot'], root: staleRoot });
  T.ok(hasCode(neg, Mat.BLOCKER.MATERIAL_STALE), '超 14 天景气落 STALE');
  const miss = assemble({ materialTypes: ['industry_snapshot'], root: fs.mkdtempSync(path.join(os.tmpdir(), 'sa159-ind-m-')) });
  T.ok(hasCode(miss, Mat.BLOCKER.MATERIAL_MISSING), '未命中景气归 MISSING');
  [freshRoot, staleRoot].forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});

// —— 6. industry_weekly：latest.date 年龄 >14d 落 STALE；周/背景均缺 MISSING ——
T.test('S2b_industry_weekly_age_stale', () => {
  const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa159-wk-f-'));
  fs.mkdirSync(path.join(freshRoot, 'data', 'hotTopics', 'weekly'), { recursive: true });
  fs.writeFileSync(path.join(freshRoot, 'data', 'hotTopics', 'weekly', '2026-W52.json'), JSON.stringify({ weekKey: '2026-W52', date: '2026-12-25', completeness: 'full' }));
  const pos = assemble({ materialTypes: ['industry_weekly'], root: freshRoot });
  T.ok(!hasCode(pos, Mat.BLOCKER.MATERIAL_STALE), '14 天内周报不落 STALE');
  T.eq(pos.materials.length, 1, '周报正例出材料');
  T.eq(pos.materials[0].date, '2026-12-25', '周报材料 date');
  const staleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa159-wk-s-'));
  fs.mkdirSync(path.join(staleRoot, 'data', 'hotTopics', 'weekly'), { recursive: true });
  fs.writeFileSync(path.join(staleRoot, 'data', 'hotTopics', 'weekly', '2026-W44.json'), JSON.stringify({ weekKey: '2026-W44', date: '2026-11-01', completeness: 'full' }));
  const neg = assemble({ materialTypes: ['industry_weekly'], root: staleRoot });
  T.ok(hasCode(neg, Mat.BLOCKER.MATERIAL_STALE), '超 14 天周报落 STALE');
  const miss = assemble({ materialTypes: ['industry_weekly'], root: fs.mkdtempSync(path.join(os.tmpdir(), 'sa159-wk-m-')) });
  T.ok(hasCode(miss, Mat.BLOCKER.MATERIAL_MISSING), '周报/背景均缺归 MISSING');
  [freshRoot, staleRoot].forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});

// —— 7. input_snapshots：ttlExpiry 过期 → INPUT_SNAPSHOT_EXPIRED；字段缺 → DEPENDENCY_MISSING；无 ref URL/date → SOURCE_URL_MISSING ——
T.test('S2b_input_snapshots_expiry_dependency_ref', () => {
  const full = [{
    sourceModuleId: 'M037', sourceExamId: 'E1', sourceAttemptId: 'A1', backfillRef: 'R1',
    sourceDataDate: '2026-12-31', ttlExpiry: '2027-01-30T00:00:00+08:00', contentHash: 'h',
    sourceUrl: 'https://quote.eastmoney.com/sh600909.html', sourceDate: '2026-12-31',
  }];
  const pos = assemble({ materialTypes: ['input_snapshots'], inputSnapshots: full });
  T.ok(!hasCode(pos, Mat.BLOCKER.INPUT_SNAPSHOT_EXPIRED), 'ttl 内上游快照不落过期');
  T.ok(!hasCode(pos, Mat.BLOCKER.DEPENDENCY_MISSING), '字段齐全不落依赖缺件');
  const expired = [Object.assign({}, full[0], { ttlExpiry: '2026-12-30T00:00:00+08:00' })];
  const negExp = assemble({ materialTypes: ['input_snapshots'], inputSnapshots: expired });
  T.ok(hasCode(negExp, Mat.BLOCKER.INPUT_SNAPSHOT_EXPIRED), 'ttl 过期落 INPUT_SNAPSHOT_EXPIRED');
  const dep = [{ sourceModuleId: 'M037' }];
  const negDep = assemble({ materialTypes: ['input_snapshots'], inputSnapshots: dep });
  T.ok(hasCode(negDep, Mat.BLOCKER.DEPENDENCY_MISSING), '字段缺落 DEPENDENCY_MISSING');
  const noRef = [Object.assign({}, full[0], { sourceUrl: null, sourceDate: null })];
  const negRef = assemble({ materialTypes: ['input_snapshots'], inputSnapshots: noRef });
  T.ok(hasCode(negRef, Mat.BLOCKER.SOURCE_URL_MISSING), '无合规来源 URL/日期落 SOURCE_URL_MISSING');
});

// —— 8. weekly_snapshot：TTL 判 STALE；无行 MISSING ——
T.test('S2b_weekly_snapshot_ttl_stale', () => {
  const fresh = stubDb([{ match: () => true, row: { as_of: '2026-12-30', valid_until: '2027-01-30T00:00:00+08:00', value_text: JSON.stringify({ items: [{ title: '研报A' }] }) } }]);
  const pos = assemble({ materialTypes: ['weekly_snapshot'], db: fresh });
  T.ok(!hasCode(pos, Mat.BLOCKER.MATERIAL_STALE), 'TTL 内研报不落 STALE');
  const stale = stubDb([{ match: () => true, row: { as_of: '2026-12-01', valid_until: '2026-12-30T00:00:00+08:00', value_text: JSON.stringify({ items: [] }) } }]);
  const neg = assemble({ materialTypes: ['weekly_snapshot'], db: stale });
  T.ok(hasCode(neg, Mat.BLOCKER.MATERIAL_STALE), 'TTL 过期研报落 STALE');
  const miss = assemble({ materialTypes: ['weekly_snapshot'], db: stubDb([]) });
  T.ok(hasCode(miss, Mat.BLOCKER.MATERIAL_MISSING), '无研报行归 MISSING');
});

// —— 9. event_snapshot：TTL 判 STALE；合规公告条目出材料；无行 MISSING ——
T.test('S2b_event_snapshot_ttl_stale', () => {
  const freshRow = { as_of: '2026-12-30', valid_until: '2027-01-30T00:00:00+08:00', value_text: JSON.stringify({ items: [{ url: 'https://quote.eastmoney.com/sh600909.html', date: '2026-12-31', title: '公告A', category: '披露' }] }) };
  const pos = assemble({ materialTypes: ['event_snapshot'], db: stubDb([{ match: () => true, row: freshRow }]) });
  T.eq(pos.materials.length, 1, '合规公告条目出材料');
  T.eq(pos.materials[0].date, '2026-12-31', '公告条目 date');
  T.ok(!hasCode(pos, Mat.BLOCKER.MATERIAL_STALE), 'TTL 内公告不落 STALE');
  const staleRow = { as_of: '2026-12-01', valid_until: '2026-12-30T00:00:00+08:00', value_text: JSON.stringify({ items: [] }) };
  const neg = assemble({ materialTypes: ['event_snapshot'], db: stubDb([{ match: () => true, row: staleRow }]) });
  T.ok(hasCode(neg, Mat.BLOCKER.MATERIAL_STALE), 'TTL 过期公告落 STALE');
  const miss = assemble({ materialTypes: ['event_snapshot'], db: stubDb([]) });
  T.ok(hasCode(miss, Mat.BLOCKER.MATERIAL_MISSING), '无公告行归 MISSING');
});

// —— 10. trend_snapshot：无落盘、无 date 判定分支；双码 MISSING+URL，不落 STALE ——
T.test('S2b_trend_snapshot_no_date_branch', () => {
  const b = assemble({ materialTypes: ['trend_snapshot'] });
  T.ok(hasCode(b, Mat.BLOCKER.MATERIAL_MISSING), '趋势无落盘归 MISSING');
  T.ok(hasCode(b, Mat.BLOCKER.SOURCE_URL_MISSING), '趋势无合规 URL');
  T.ok(!hasCode(b, Mat.BLOCKER.MATERIAL_STALE), 'trend_snapshot 无日期分支，不落 STALE');
  T.eq(b.materials.length, 0, '趋势无可装材料');
});

// —— 11. symbol_request：asOf 超 7 天归 MATERIAL_MISSING（口径同缺件，非 STALE）；无日期 MISSING；URL 缺 SOURCE_URL_MISSING ——
T.test('S2b_symbol_request_history_is_missing_not_stale', () => {
  const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa159-sym-f-'));
  fs.mkdirSync(path.join(freshRoot, 'data', 'feed', 'decision'), { recursive: true });
  fs.writeFileSync(path.join(freshRoot, 'data', 'feed', 'decision', '600909.json'), JSON.stringify({ asOf: '2026-12-28', note: '用户提问' }));
  const pos = assemble({ materialTypes: ['symbol_request'], root: freshRoot });
  T.ok(!hasCode(pos, Mat.BLOCKER.MATERIAL_MISSING), '7 天内请求件不落缺件');
  const staleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa159-sym-s-'));
  fs.mkdirSync(path.join(staleRoot, 'data', 'feed', 'decision'), { recursive: true });
  fs.writeFileSync(path.join(staleRoot, 'data', 'feed', 'decision', '600909.json'), JSON.stringify({ asOf: '2026-12-01', note: '旧件' }));
  const neg = assemble({ materialTypes: ['symbol_request'], root: staleRoot });
  T.ok(hasCode(neg, Mat.BLOCKER.MATERIAL_MISSING), '历史请求件归 MATERIAL_MISSING');
  T.ok(!hasCode(neg, Mat.BLOCKER.MATERIAL_STALE), '历史请求件口径不是 STALE');
  const missRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa159-sym-m-'));
  fs.mkdirSync(path.join(missRoot, 'data', 'feed', 'decision'), { recursive: true });
  fs.writeFileSync(path.join(missRoot, 'data', 'feed', 'decision', '600909.json'), JSON.stringify({ note: '无日期' }));
  const miss = assemble({ materialTypes: ['symbol_request'], root: missRoot });
  T.ok(hasCode(miss, Mat.BLOCKER.MATERIAL_MISSING), '缺有效日期归 MISSING');
  [freshRoot, staleRoot, missRoot].forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});

// ============ S3：21 答题模块逐行夹具渲染矩阵 ============

// 21 答题模块（去掉 3 供料 M014/M016/M097）；夹具材料对象固定 now/固定值，不读实时 DB。
const ANSWER_MODULES = ['M004', 'M006', 'M008', 'M010', 'M015', 'M023', 'M036', 'M037', 'M038', 'M039',
  'M046', 'M052', 'M064', 'M065', 'M079', 'M080', 'M083', 'M099', 'M104', 'M112', 'M124'];

function fixtureMaterial(moduleId, type) {
  return {
    type, label: '夹具材料·' + moduleId, date: '2026-12-31',
    url: Mat.quoteUrl('600909'), sourceName: 'offline-fixture',
    facts: { note: '离线固定夹具，非实时行情', asOf: '2026-12-31' },
  };
}

T.test('S3_21_modules_render_with_fixture_materials', () => {
  const all = Brief.loadAllBriefs();
  T.ok(all.ok, 'brief 全绿: ' + JSON.stringify(all.errors));
  T.eq(ANSWER_MODULES.length, 21, '21 个答题模块');
  ANSWER_MODULES.forEach((mid) => {
    const brief = all.briefs[mid].brief;
    const types = Spec.MODULE_MATERIALS[mid] || [];
    const materials = types.map((t) => fixtureMaterial(mid, t));
    const task = { examId: mid + '-T-20261231', moduleId: mid, operatingDate: '2026-12-31', targetSlug: '600909' };
    const spec = Spec.buildPaperSpec(task, { brief, materials, targetLabel: '夹具标的' });
    const out = Render.renderPaper(spec);
    // 材料块可读：夹具 label/日期/固定事实值出现；无内部词泄漏；合格标准段在。
    materials.forEach((m) => {
      T.ok(out.markdown.includes(m.label), mid + ' 材料块 label 出现: ' + m.label);
      T.ok(out.markdown.includes(m.date), mid + ' 材料日期出现');
    });
    T.ok(out.markdown.includes('离线固定夹具，非实时行情'), mid + ' 夹具事实值可读');
    T.eq(leakTerms(out.markdown), [], mid + ' 无内部词泄漏');
    T.ok(out.markdown.includes('## 合格标准'), mid + ' 含合格标准段');
  });
});

// 供料模块在渲染层保留空材料回退（不喂夹具材料、无 brief 文件，走无 brief 回退）。
T.test('S3_feed_modules_fallback_empty_materials', () => {
  ['M014', 'M016', 'M097'].forEach((mid) => {
    const task = { examId: mid + '-T-20261231', moduleId: mid, operatingDate: '2026-12-31', targetSlug: '600909' };
    const spec = Spec.buildPaperSpec(task, { materials: [], targetLabel: '夹具标的' });
    const out = Render.renderPaper(spec);
    T.eq(leakTerms(out.markdown), [], mid + ' 供料回退卷面无内部词');
    T.ok(out.markdown.includes('随附材料'), mid + ' 含材料段');
  });
});
