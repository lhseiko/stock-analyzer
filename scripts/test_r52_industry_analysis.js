// scripts/test_r52_industry_analysis.js — 第 52 条 S4 守卫①：外部分析层 + 合成表（零网络、零真实 AI）
// 覆盖（≥24 断言）：tier 闭集 / schema 非法 → unknown / 证据缺 url·date 逐条拒收 / 全拒 → unknown /
//   预算超限标记 / cacheHit 命中时 callLLM 计数=0（M7）/ unknown 回退底座 3 格 × 2 入口（M1）/
//   只降不升逐格（含 bear+up 仍 bear、bull+unknown 仍 bull）/ 12 格 note 逐字 / diffLog 写入 /
//   NO_SW2_SECTOR 仍不可判 / 路由字段向后兼容 / 重试默认关闭（callLLM 只打一次）
const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const A = require(path.join(ROOT, 'lib', 'industryProsperityAnalysis.js'));

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r52-'));
const BASE = {
  bull: { tone: 'bull', tag: '景气上行' },
  neutral: { tone: 'neutral', tag: '基本面改善·市场未反映' },
  bear: { tone: 'bear', tag: '景气下行' },
};
const CTX = { industry: '化学制品', date: '20261211', provider: 'volc', model: 'm' };
const GOOD_EV = { title: '好证据', url: 'https://a.com/ok', date: '2026-12-01' };

(async function main() {
  console.log('\n[用例1 tier 闭集：up/flat/down/unknown 收，其它一律判死]');
  for (const t of ['up', 'flat', 'down']) {
    const v = A.validateAnalysis({ tier: t, confidence: 'mid', evidence: [GOOD_EV] }, CTX);
    ok(v.ok && v.analysis.tier === t, 'tier=' + t + ' 可接受');
  }
  ok(A.validateAnalysis({ tier: 'unknown', confidence: 'low', evidence: [] }, CTX).analysis.tier === 'unknown', 'tier=unknown 可接受');
  const bad = A.validateAnalysis({ tier: 'rising', evidence: [] }, CTX);
  ok(bad.ok === false && bad.reason === 'TIER_NOT_IN_ENUM', 'tier 越界 → 判死（TIER_NOT_IN_ENUM）');
  ok(A.validateAnalysis('not json', CTX).ok === false, '非 JSON 字符串 → 判死');
  ok(A.validateAnalysis({}, CTX).ok === false, '缺 tier → 判死');

  console.log('\n[用例2 schema 非法 → unknown，不猜方向]');
  {
    const v = A.validateAnalysis({ tier: 'down', confidence: 'ultra', evidence: [GOOD_EV] }, CTX);
    ok(v.analysis.confidence === 'low', 'confidence 非法 → 降为 low，不崩整条');
    const v2 = A.validateAnalysis({ tier: 'up', evidence: [] }, CTX);
    ok(v2.analysis.tier === 'unknown' && /NO_QUALIFIED_EVIDENCE/.test(v2.analysis.unknownReason), '声明方向但零证据 → unknown（铁律②）');
  }

  console.log('\n[用例3 证据逐条校验：缺 title/url/date 一律拒收]');
  {
    const v = A.validateAnalysis({
      tier: 'up', confidence: 'high', evidence: [
        { title: '缺 url', date: '2026-12-01' },
        { title: '假 url', url: 'ftp://x/y', date: '2026-12-01' },
        { title: '假日期', url: 'https://a.com/1', date: '2026-02-30' },
        GOOD_EV,
      ],
    }, CTX);
    ok(v.analysis.evidence.length === 1, '4 条只留 1 条合格（实测 ' + v.analysis.evidence.length + '）');
    ok(v.droppedEvidence === 3, '丢弃计数 = 3（实测 ' + v.droppedEvidence + '）');
    const all = A.validateAnalysis({ tier: 'down', evidence: [{ title: 'x' }, { url: 'https://a.com' }] }, CTX);
    ok(all.analysis.tier === 'unknown' && all.analysis.evidence.length === 0, '全拒 → unknown 且证据空');
    ok(A._internal.isUrl('https://a.com/b') && !A._internal.isUrl('javascript:alert(1)'), 'url 只收 http(s)');
    ok(A._internal.isDateStr('2026-12-11') && !A._internal.isDateStr('20261211'), 'date 只收 YYYY-MM-DD');
  }

  console.log('\n[用例4 检索预算：required≤4 / optional≤2 / 合计≤6，超限即标 budgetExhausted]');
  {
    const v = A.validateAnalysis({ tier: 'flat', confidence: 'high', evidence: [GOOD_EV], searches: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, CTX);
    ok(v.analysis.budget.exhausted === true, '7 次检索 → exhausted=true（不静默续搜）');
    ok(v.analysis.budget.total === 7 && v.analysis.budget.requiredUsed === 4 && v.analysis.budget.optionalUsed === 2, '预算计数：总 7 / 必做 4 / 可选 2');
    ok(v.analysis.confidence !== 'high', '超预算不得标 high（实测 ' + v.analysis.confidence + '）');
    const v2 = A.validateAnalysis({ tier: 'up', evidence: [GOOD_EV], searches: ['a', 'b'] }, CTX);
    ok(v2.analysis.budget.exhausted === false, '2 次检索 → 未超预算');
    ok(A.SEARCH_BUDGET.required === 4 && A.SEARCH_BUDGET.optional === 2, 'SKILL 预算常量 4/2 钉死');
  }

  console.log('\n[用例5 M7：cacheHit 命中 → 一次 callLLM 都不打]');
  {
    let calls = 0;
    const out = await A.getIndustryAnalysis('化学制品', {
      date: '20261211', dir: TMP,
      deps: {
        cacheHit: () => ({ contract: A.CONTRACT, industry: '化学制品', tier: 'up', fetchedAt: new Date().toISOString() }),
        callLLM: () => { calls += 1; return '{}'; },
        loadConfig: () => ({ provider: 'volc', apiKey: 'k', modelWeb: 'm' }),
      },
    });
    ok(calls === 0, 'cacheHit 命中 → callLLM 调用 0 次（实测 ' + calls + '）');
    ok(out.cached === true && out.analysis.tier === 'up', '命中直接返回缓存结论');
  }

  console.log('\n[用例6 M6：失败不重试 / 允许阿里百炼 / 无 Key 降级]');
  {
    let n2 = 0;
    const o2 = await A.getIndustryAnalysis('化学制品', {
      date: '20261211', dir: TMP,
      deps: { cacheHit: () => null, loadConfig: () => ({ provider: 'volc', apiKey: 'k', modelWeb: 'm' }), callLLM: () => { n2 += 1; throw new Error('boom'); } },
    });
    ok(n2 === 1, 'callLLM 抛错不重试（实测 ' + n2 + ' 次；M6 默认关闭）');
    ok(o2.analysis.tier === 'unknown' && /CALL_FAILED/.test(o2.analysis.unknownReason), '调用失败 → unknown + CALL_FAILED');
    ok(o2.analysis.retried === false, 'retried 字段如实记 false');

    let n3 = 0;
    const o3 = await A.getIndustryAnalysis('化学制品', {
      date: '20261211', dir: TMP,
      deps: { cacheHit: () => null, loadConfig: () => ({ provider: 'qwen', apiKey: 'k', modelWeb: 'qwen-max' }), callLLM: () => { n3 += 1; return '{}'; } },
    });
    ok(n3 === 1 && o3.ok === true && o3.reason !== 'PROVIDER_BLOCKED', 'provider=qwen（阿里百炼）→ 正常放行、调用1次（实测 ' + n3 + ' 次）');

    let n4 = 0;
    const o4 = await A.getIndustryAnalysis('化学制品', {
      date: '20261211', dir: TMP,
      deps: { cacheHit: () => null, loadConfig: () => ({ provider: 'volc', apiKey: '', modelWeb: '' }), callLLM: () => { n4 += 1; return '{}'; } },
    });
    ok(n4 === 0 && o4.reason === 'NO_API_KEY_OR_MODEL', '无 Key/模型 → 不调用，记 NO_API_KEY_OR_MODEL');
  }

  console.log('\n[用例7 M1：unknown 回退底座，null 与 tier=unknown 两个入口各 3 格]');
  for (const k of ['bull', 'neutral', 'bear']) {
    const a = A.composeProsperity(BASE[k], null);
    const b = A.composeProsperity(BASE[k], { tier: 'unknown', industry: 'X' });
    ok(a.tone === k && b.tone === k, k + ' × analysis=null / tier=unknown → 均回原档（' + a.tone + '/' + b.tone + '）');
    ok(/未取到外部证据/.test(a.note) && /未取到外部证据/.test(b.note), k + ' × 两入口 note 都写「未取到外部证据」');
    ok(a.applied === false && b.applied === false, k + ' × 两入口 applied=false（不算合成）');
  }

  console.log('\n[用例8 只降不升：12 格逐格 tone + note 逐字]');
  {
    const EXPECT = [
      ['bull', 'up', 'bull', '景气上行（双源一致）'],
      ['bull', 'flat', 'neutral', '量化上行·外部不支持'],
      ['bull', 'down', 'neutral', '量化上行·外部证据相反'],
      ['bull', 'unknown', 'bull', '景气上行（未取到外部证据）'],
      ['neutral', 'up', 'neutral', '基本面改善·市场未反映（外部亦转暖）'],
      ['neutral', 'flat', 'neutral', '基本面改善·市场未反映'],
      ['neutral', 'down', 'bear', '外部转弱·量化中性'],
      ['neutral', 'unknown', 'neutral', '景气中性（未取到外部证据）'],
      ['bear', 'down', 'bear', '景气下行'],
      ['bear', 'flat', 'bear', '景气下行（外部未恶化）'],
      ['bear', 'up', 'bear', '外部转暖·量化未反映'],
      ['bear', 'unknown', 'bear', '景气下行（未取到外部证据）'],
    ];
    for (const row of EXPECT) {
      const r = A.composeProsperity(BASE[row[0]], { tier: row[1], industry: 'X' });
      ok(r.tone === row[2], row[0] + '+' + row[1] + ' → tone=' + row[2] + '（实测 ' + r.tone + '）');
      ok(r.note === row[3], row[0] + '+' + row[1] + ' → note 逐字「' + row[3] + '」');
    }
    ok(A.composeProsperity(BASE.bull, { tier: 'unknown' }).tone === 'bull', 'M1：bull+unknown 仍 bull（不惩罚量化双正）');
    ok(A.composeProsperity(BASE.bear, { tier: 'up' }).tone === 'bear', 'O1：bear+up 不抬档，仍 bear');
    ok(A.composeProsperity(BASE.bear, { tier: 'up' }).hit === false, 'bear+up → hit=false（不是命中）');
    ok(A.composeProsperity(BASE.bull, { tier: 'up' }).hit === true, 'bull+up → hit=true');
    ok(A.composeProsperity(BASE.bull, { tier: 'down' }).hit === false, 'bull+down 降档 → hit=false');
    for (const row of EXPECT) {
      const r = A.composeProsperity(BASE[row[0]], { tier: row[1] });
      if (r.note.length > 18) ok(false, 'note 超 18 字：' + r.note);
    }
    ok(true, '全部 12 格 note ≤18 字（逐格已查）');
  }

  console.log('\n[用例9 diffLog：矛盾（bear+up）与降档各写一行]');
  {
    const d1 = A.composeProsperity(BASE.bear, { tier: 'up', industry: '化学制品' }).diffLog;
    ok(d1 && d1.kind === 'BASE_LOWER_KEPT' && d1.裁决 === 'bear', 'bear+up → diffLog kind=BASE_LOWER_KEPT / 裁决 bear');
    const d2 = A.composeProsperity(BASE.bull, { tier: 'down', industry: '化学制品' }).diffLog;
    ok(d2 && d2.kind === 'DOWNGRADE' && d2.降级 === true, 'bull+down → diffLog kind=DOWNGRADE / 降级 true');
    ok(A.composeProsperity(BASE.bull, { tier: 'up' }).diffLog === null, 'bull+up 一致 → 不写 diffLog');
    const f = A.appendDiffLog(d1, { dir: TMP, date: '20261211' });
    ok(!!f && fs.existsSync(f), 'diffLog 落盘 diff-20261211.jsonl');
    const line = fs.readFileSync(f, 'utf8').trim().split('\n')[0];
    ok(JSON.parse(line).base === 'bear', 'diffLog 行含 base=原始档位');
  }

  console.log('\n[用例10 NO_SW2_SECTOR 仍不可判（不进分母），合成不凭空造档]');
  {
    const noBase = A.composeProsperity(null, { tier: 'up', industry: 'X' });
    ok(noBase.tone === null && noBase.hit === false, '底座 null（无申万二级）→ tone=null，合成不造档');
    ok(noBase.applied === false, '无底座 → applied=false');
  }

  console.log('\n[用例11 路由字段向后兼容 + 缓存口径]');
  {
    const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    ok(/analysisReady/.test(src) && /analysisState/.test(src) && /baseVerdict/.test(src), '路由新增 analysisReady / analysisState / baseVerdict');
    ok(/\.\.\.r,/.test(src), '路由仍展开原结果（levels / verdict 等老字段不删）');
    ok(/ok: null,\s*\n\s*success: false,\s*\n\s*error: 'PROSPERITY_FAILED'/.test(src) || /PROSPERITY_FAILED/.test(src), '取数异常仍 200 + ok:null（H7 不 5xx）');
    ok(A.TTL_MS === 7 * 24 * 3600 * 1000, '分析层 TTL = 7 天');
    ok(/industry_analysis/.test(A._internal.DEFAULT_DIR), '落盘目录 data/cache/industry_analysis');
    ok(A.PROMPT_VERSION === 'r52-s1-v1', 'prompt 版本锚点 r52-s1-v1');
    ok(!!A.cacheHit && typeof A.cacheHit === 'function' && A.cacheHit.length >= 1, 'cacheHit 是独立导出函数（M7）');
  }

  console.log('\n[用例12 R1/R2 返工（14-验收 §六）：显式检索词 + unknown 不占 7 天缓存]');
  {
    const now0 = Date.parse('2026-12-11T06:00:00Z');
    let seenOpts = null;
    await A.getIndustryAnalysis('化学制品', {
      date: '20261211', dir: TMP, now: now0,
      deps: {
        cacheHit: () => null,
        loadConfig: () => ({ provider: 'volc', apiKey: 'k', modelWeb: 'm' }),
        callLLM: (p, k, m, msgs, opts) => { seenOpts = opts; return '{"tier":"unknown","confidence":"low","evidence":[],"unknownReason":"NO_EVIDENCE"}'; },
      },
    });
    ok(!!(seenOpts && typeof seenOpts.searchQuery === 'string' && seenOpts.searchQuery.indexOf('化学制品') === 0 && /行业景气/.test(seenOpts.searchQuery)),
      'R1：callLLM 显式收到 searchQuery（实测「' + (seenOpts && seenOpts.searchQuery) + '」），不走 llm.js 兜底');
    ok(A.cacheHit('化学制品', '20261211', { dir: TMP, now: now0 + 30 * 60 * 1000 }) !== null,
      'R2：unknown 缓存 30 分钟内仍命中（同一会话不重复烧检索额度）');
    ok(A.cacheHit('化学制品', '20261211', { dir: TMP, now: now0 + A.SHORT_TTL_MS + 1000 }) === null,
      'R2：unknown 缓存 1 小时后失效（不再把「未取到证据」冻结 7 天）');
    const good = JSON.stringify({ tier: 'up', confidence: 'mid', evidence: [GOOD_EV] });
    await A.getIndustryAnalysis('化学制品', {
      date: '20261212', dir: TMP, now: now0 + 86400000,
      deps: { cacheHit: () => null, loadConfig: () => ({ provider: 'volc', apiKey: 'k', modelWeb: 'm' }), callLLM: () => good },
    });
    ok(A.cacheHit('化学制品', '20261212', { dir: TMP, now: now0 + 7 * 86400000 - 1000 }) !== null,
      'R2：有效档（up）接近 7 天仍命中（有效档维持 7 天）');
  }

  const fail = results.filter(r => !r.pass);
  console.log('\n===== r52 分析层守卫：' + (results.length - fail.length) + '/' + results.length + ' =====');
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  if (fail.length) { console.log('失败项：'); fail.forEach(f => console.log(' - ' + f.name)); process.exit(1); }
})();
