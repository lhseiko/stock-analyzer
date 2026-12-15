// scripts/test_r52_page_g2_sync.js — 第 52 条 S4 守卫②：② 合成档 → 页面文案一一对应（零网络）
// 关键口径：页面只读后端合成后的 tone，前端不二次判断；note 必须与合成表逐格一致；
//   不可判（NO_SW2_SECTOR / 外部证据不足）仍 hit=null、不进分母；展开区无证据时不出空壳。
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const G2 = require(path.join(ROOT, 'public/js/stockDecisionG2.js'));
const A = require(path.join(ROOT, 'lib/industryProsperityAnalysis.js'));

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }

const BASE = {
  bull: { tone: 'bull', tag: '景气上行' },
  neutral: { tone: 'neutral', tag: '基本面改善·市场未反映' },
  bear: { tone: 'bear', tag: '景气下行' },
};
const FIVE = { rating: '低估', samedayVerdict: '看涨', fundamentalScore: 70, techVerdict: '上行', longTermVerdict: '看多' };

console.log('\n[用例1 12 格：合成 tone → ② 行 score/hit / note 与合成表逐字一致]');
{
  const TIERS = [['up', true], ['flat', false], ['down', false], ['unknown', false]];
  const TONE_SCORE = { bull: 1, neutral: 0, bear: -1 };
  for (const b of ['bull', 'neutral', 'bear']) {
    for (const [t] of TIERS) {
      const c = A.composeProsperity(BASE[b], { tier: t, industry: 'X' });
      const g = G2.judge(Object.assign({}, FIVE, { prosperityTone: c.tone, prosperityNote: c.note }));
      const it = g.items.find(x => x.no === '②');
      // [第53条] 计分制：bull +1 / neutral 0 / bear -1；hit 为兼容字段（+1→true / -1→false / 0→null）
      ok(it.score === TONE_SCORE[c.tone], b + '+' + t + ' → ② score=' + TONE_SCORE[c.tone] + '（实测 ' + it.score + '）');
      ok(it.hit === (c.tone === 'bull' ? true : (c.tone === 'bear' ? false : null)),
        b + '+' + t + ' → ② hit 兼容字段（实测 ' + it.hit + '）');
      ok(it.note === c.note, b + '+' + t + ' → ② note 与合成表一致「' + c.note + '」');
    }
  }
  ok(G2.VERSION === 'r55-v1', 'G2 VERSION = r55-v1（第55条估值位置法）');
}

console.log('\n[用例2 不可判分支：NO_SW2_SECTOR / 外部证据不足 都 hit=null、不进分母]');
{
  const g1 = G2.judge(Object.assign({}, FIVE, { prosperityTone: null, prosperityError: 'NO_SW2_SECTOR' }));
  const i1 = g1.items.find(x => x.no === '②');
  ok(i1.hit === null && g1.judged === 4 && g1.hits === 4, 'NO_SW2_SECTOR → ② 不可判、分母 4（实测 ' + g1.hits + '/' + g1.judged + '）');

  const g2 = G2.judge(Object.assign({}, FIVE, { prosperityTone: null, prosperityError: 'PROSPERITY_ANALYSIS_UNKNOWN' }));
  const i2 = g2.items.find(x => x.no === '②');
  ok(i2.hit === null && /外部证据不足/.test(i2.note), 'PROSPERITY_ANALYSIS_UNKNOWN → 「外部证据不足，景气不可判」');
  ok(g2.judged === 4, '该分支同样不进分母（judged=4）');
  ok(g2.total === 5, '五标准总行数仍 5（未新增第 6 行）');
}

console.log('\n[用例3 展开区：有证据出 3 驱动 + 2 证伪 + 来源链接 + asOf；无证据不出空壳]');
{
  const det = {
    tier: 'up', confidence: 'high', asOf: '2026-12-10', headline: '需求回升带动价格上行',
    drivers: ['地产竣工回暖', '原料价格上行', '出口订单回升'],
    falsify: ['地产新开工继续走弱', '旺季不旺'],
    evidence: [
      { title: '甲来源', url: 'https://a.com/1', date: '2026-12-01' },
      { title: '乙来源', url: 'https://a.com/2', date: '2026-12-05' },
      { title: '丙来源', url: 'not-a-url', date: '2026-12-06' },
    ],
  };
  const html = G2.buildChecklistHtml(Object.assign({}, FIVE, { prosperityTone: 'bull', prosperityNote: '景气上行（双源一致）', prosperityDetail: det }));
  ok(/sd-g2-ext/.test(html), '展开区容器存在');
  ok(/② 外部证据：扩张（置信 high）/.test(html), '标题含档位 + 置信 + asOf');
  ok(/驱动：地产竣工回暖；原料价格上行；出口订单回升/.test(html), '3 条驱动全出');
  ok(/证伪信号：地产新开工继续走弱；旺季不旺/.test(html), '2 条证伪全出');
  ok(/<a class="sd-g2-ext-a" href="https:\/\/a\.com\/1"/.test(html), '合格 url 渲染成可点链接');
  ok(/丙来源（2026-12-06）/.test(html) && !/href="not-a-url"/.test(html), '不合格 url 只出文字、不出 href');
  ok((html.match(/sd-g2-row/g) || []).length === 5, '仍 5 行（展开区不新增行）');

  const empty = G2.buildChecklistHtml(Object.assign({}, FIVE, {
    prosperityTone: 'neutral', prosperityNote: '景气中性（未取到外部证据）',
    prosperityDetail: { tier: 'unknown', confidence: 'low', drivers: [], falsify: [], evidence: [], unknownReason: 'NO_QUALIFIED_EVIDENCE' },
  }));
  ok(/未取到外部证据/.test(empty), '无证据 → 明说「未取到外部证据」');
  ok(!/sd-g2-ext-a/.test(empty) && !/来源：\s*</.test(empty), '无证据不出空链接/空来源行');

  const noDet = G2.buildChecklistHtml(Object.assign({}, FIVE, { prosperityTone: 'bull' }));
  ok(!/sd-g2-ext/.test(noDet), '不传 prosperityDetail → 完全不出展开区（老页面零变化）');
}

console.log('\n[用例4 页面接线：合成 note / 展开区 / ⑤ 三态都从接口取，前端不二次判断]');
{
  const NSD = fs.readFileSync(path.join(ROOT, 'public/js/newStockDecision.js'), 'utf8');
  ok(/prosperityNote: prosperityNote/.test(NSD), '页面把 prosperityNote 传给 G2');
  ok(/prosperityDetail: prosperityDetail/.test(NSD), '页面把 prosperityDetail 传给 G2');
  ok(/longTermState: ex\.ltjState \|\| null/.test(NSD), '页面把 ⑤ 三态传给 G2');
  ok(/verdict\.composed && prosperity\.verdict\.note/.test(NSD), '只有服务端真做了合成才透传 note（未合成回退三词文案）');
  ok(/analysis=1/.test(NSD) && /PROSPERITY_ANALYSIS_TIMEOUT_MS/.test(NSD), '补齐请求带 analysis=1 且用 30s 超时');

  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  // [第69条 S2-5 修既有红] 原断言写死 `?v=20261215a`，全站已升到 20261214d 后长期红；
  //   改读 server.js 的 APP_VERSION 单一来源，此后升版不再需要改这条守卫。
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const avm = serverSrc.match(/APP_VERSION = '([^']+)'/);
  const APP_VERSION = avm ? avm[1] : null;
  ok(!!APP_VERSION, 'server.js 的 APP_VERSION 可读（守卫取单一来源）', '当前 ' + APP_VERSION);
  ok(html.indexOf('stockDecisionG2.js?v=' + APP_VERSION) >= 0, 'index.html：G2 脚本 ?v=' + APP_VERSION);
  ok(html.indexOf('newStockDecision.js?v=' + APP_VERSION) >= 0, 'index.html：决策页脚本 ?v=' + APP_VERSION);
}

const fail = results.filter(r => !r.pass);
console.log('\n===== r52 页面同步守卫：' + (results.length - fail.length) + '/' + results.length + ' =====');
if (fail.length) { console.log('失败项：'); fail.forEach(f => console.log(' - ' + f.name)); process.exit(1); }
