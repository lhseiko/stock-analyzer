// scripts/test_r90_insurance_standards.js — 第 90 条守卫：保险股专属标准（7 项 ±1 + 三关外部供料原文照登）
// 全脱网：G2/decisionFeed 纯本地；页面组用最小 DOM + fetch 桩（同 r47_page_g2 口径）。
// 分组：A 识别 / B 非保险回归锚 / C 保险分支 / D 转写层 / E 档位边界 / F 前置否决 / G feed-3 / H 页面。
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }
process.on('unhandledRejection', function (e) { console.log('[UNHANDLED]', (e && e.stack) || e); });

// ---------------------------------------------------------------- A 识别
console.log('\n[A 保险股识别]');
{
  const { isInsuranceCompany } = require(path.join(ROOT, 'lib/insuranceAnalysis.js'));
  ok(isInsuranceCompany('601318', '中国平安') === true, '601318 中国平安 → true');
  ok(isInsuranceCompany('601628', '中国人寿') === true, '601628 中国人寿 → true');
  ok(isInsuranceCompany('000001', '平安银行') === false, '000001 平安银行 → false（无裸「平安」）');
  ok(isInsuranceCompany('688289', '圣湘生物') === false, '688289 圣湘生物 → false');
  ok(isInsuranceCompany('', '') === false, '空入参 → false（不抛）');
  const SVR = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const at = SVR.indexOf("app.get('/api/decision-snapshot/:symbol'");
  const slice = SVR.slice(at, at + 3200);
  ok(/insurance/.test(slice) && /isInsuranceCompany/.test(slice), '快照路由内做 insurance 判定（watchlist ∩ isInsuranceCompany）');
  // 只查代码行（注释里出现「await」是说明文字，不算）
  const codePart = slice.slice(0, slice.indexOf('res.json')).split(/\r?\n/)
    .filter(function (ln) { const t = ln.trim(); return !(t.indexOf('//') === 0 || t.indexOf('*') === 0 || t.indexOf('/*') === 0); })
    .join('\n');
  ok(!/\bawait\b/.test(codePart), '快照路由判定段无 await（只读本地，不调行业解析）');
  ok(/readWatchlistFile\(\)/.test(slice), '只读本地 watchlist 文件');
}

// ---------------------------------------------------------------- G2 / FEED 载入
const G2 = require(path.join(ROOT, 'public/js/stockDecisionG2.js'));
const FEED = require(path.join(ROOT, 'lib/decisionFeed.js'));

function feedFixture(tokens, texts) {
  const pts = {
    'ins.spread': { verdict: tokens.spread, confidence: 'mid', sourceUrl: null, text: (texts && texts.spread) || '占位原文-利差' },
    'ins.nbv': { verdict: tokens.nbv, confidence: 'high', sourceUrl: null, text: (texts && texts.nbv) || '占位原文-NBV' },
    'ins.pev': { verdict: tokens.pev, confidence: 'mid', sourceUrl: null, text: (texts && texts.pev) || '占位原文-PEV' }
  };
  return {
    ok: true, expired: false, asOf: '2026-12-17', source: 'ai_search',
    points: pts,
    texts: {
      'factors.insurance.verdictLine': { text: (texts && texts.vl) || '占位原文-综合判定', confidence: 'mid', sourceUrl: null },
      'factors.insurance.footNote': { text: (texts && texts.fn) || '占位原文-跟踪变量', confidence: 'high', sourceUrl: null }
    }
  };
}
const BASE = {
  insurance: true,
  fairValueLow: 10, fairValueHigh: 12, currentPrice: 10.5,   // 区间内 → 0
  fundamentalScore: 72, techVerdict: '震荡', prosperityTone: 'neutral', longTermVerdict: '看多'
};

// ---------------------------------------------------------------- B 非保险回归锚
console.log('\n[B 非保险回归锚]');
{
  const g = G2.judge({ fairValueLow: 10, fairValueHigh: 12, currentPrice: 9.5, fundamentalScore: 72, techVerdict: '上行', prosperityTone: 'bull', longTermVerdict: '看多' });
  ok(g.total === 5 && g.items.length === 5, '非保险仍 5 项（total=5）');
  ok(g.items.map(function (i) { return i.key; }).join(',') === 'valuation,prosperity,fundamental,tech,longTerm', '非保险项序 ①–⑤ 原样（含 longTerm）');
  ok(G2.SCORE_MIN === -5 && G2.SCORE_MAX === 5, '模块级 SCORE_MIN/MAX 仍 ±5');
  ok(G2.FUNDAMENTAL_MIN === 60, 'FUNDAMENTAL_MIN 仍 60');
  ok(!g.insurance && g.scoreMax === undefined && g.gateVeto === undefined, '非保险返回体不含保险字段（逐字一致：insurance/scoreMax/gateVeto 均缺省）');
  // A9：与改前备份逐字比对（仅剔除 schemaVersion 一行）
  const A = require(path.join(ROOT, 'tmp/r90-code-before/stockDecisionG2.js'));
  // [第94条 P9] 仅归一化技术面 ④ 的新增中性说明与「数据不可判：」前缀，其余逐字比对
  function normR94(g) {
    (g.items || []).forEach(function (it) {
      if (it.key === 'tech') {
        it.note = String(it.note || '').replace(/^数据不可判：/, '').replace(/^长期震荡.*/, '长期震荡');
        it.points = (it.points || []).filter(function (p) { return p.key !== 'tech.explain'; });
      }
      (it.points || []).forEach(function (p) { p.note = String(p.note || '').replace(/^数据不可判：/, '').replace(/^长期震荡.*/, '长期震荡'); });
    });
    return g;
  }
  let diff = 0;
  [{ fairValueLow: 10, fairValueHigh: 12, currentPrice: 9.5, fundamentalScore: 72, techVerdict: '上行', prosperityTone: 'bull', longTermVerdict: '看多' },
    {},
    { fairValueLow: 10, fairValueHigh: 12, currentPrice: 12.5, fundamentalScore: 40, techVerdict: '下行', prosperityTone: 'bear', longTermVerdict: '看空' }].forEach(function (c) {
    const a = normR94(A.judge(JSON.parse(JSON.stringify(c))));
    const b = normR94(G2.judge(JSON.parse(JSON.stringify(c))));
    delete a.schemaVersion; delete b.schemaVersion;
    if (JSON.stringify(a) !== JSON.stringify(b)) diff += 1;
  });
  ok(diff === 0, 'A9 非保险 judge() 输出与改前逐字一致（3 组夹具 diff=' + diff + '，仅 schemaVersion 除外）');
  ok(G2.G2_DECISION_SCHEMA_VERSION === '20261215-g', 'G2 口径号 = 20261215-g');
}

// ---------------------------------------------------------------- C 保险分支
console.log('\n[C 保险分支 7 项]');
{
  const noFeed = G2.judge(Object.assign({}, BASE));
  ok(noFeed.total === 7 && noFeed.items.length === 7, '保险 7 项（total=7）');
  ok(noFeed.items.map(function (i) { return i.no + ':' + i.key; }).join(',')
    === '①:spreadCushion,②:nbvGrowth,③:pevValuation,④:valuation,⑤:prosperity,⑥:fundamental,⑦:tech', '保险项序 ①spread ②nbv ③pev ④估值 ⑤景气 ⑥基本面 ⑦技术面');
  ok(noFeed.items.every(function (i) { return i.key !== 'longTerm'; }), '保险分支不构造 longTerm 项');
  ok(noFeed.items.every(function (i) { return (i.points || []).every(function (p) { return p.key !== 'lt.cross'; }); }), '保险分支无 lt.cross 互证点');
  ok(noFeed.items.slice(0, 3).every(function (i) { return i.score === null; }), '无供料时三关均不可判（null）');
  ok(noFeed.scoreMax === 7 && noFeed.scoreMin === -7, '保险 scoreMax/scoreMin = ±7');
  const fed = G2.judge(Object.assign({}, BASE, { ext: { feed: feedFixture({ spread: 'observe', nbv: 'shrink', pev: 'watch' }) } }));
  const s = fed.items.map(function (i) { return i.score; });
  ok(s[0] === 0 && s[1] === -1 && s[2] === 0, '三关转写 observe→0 / shrink→−1 / watch→0');
  ok(fed.items[0].points[0].role === 'feedscore', '三关计分点 role = feedscore');
  ok(fed.items[0].points[0].longText === '占位原文-利差', '三关计分点携带 longText 原文（不写进 verdict）');
}

// ---------------------------------------------------------------- D 转写层
console.log('\n[D 转写层（未知 token 一律不可判）]');
{
  ['OK', 'safe ', 'unknown', 'SAFE'].forEach(function (t) {
    const g = G2.judge(Object.assign({}, BASE, { ext: { feed: feedFixture({ spread: t, nbv: 'pass', pev: 'confirm' }) } }));
    ok(g.items[0].score === null, '未知 spread token「' + t + '」→ null（不做同义词/大小写归一）');
  });
  const miss = G2.judge(Object.assign({}, BASE, { ext: { feed: { ok: true, expired: false, asOf: '2026-12-17', source: 'ai_search', points: {} } } }));
  ok(miss.items[0].score === null, '点缺席 → 三关不可判');
  const exp = G2.judge(Object.assign({}, BASE, { ext: { feed: Object.assign(feedFixture({ spread: 'safe', nbv: 'pass', pev: 'confirm' }), { expired: true }) } }));
  ok(exp.items[0].score === null, '整份过期 → 三关不可判');
}

// ---------------------------------------------------------------- E 档位边界
console.log('\n[E 档位边界 −7…+7 全覆盖]');
{
  const tb = G2.INSURANCE_SCORE_TABLE;
  let covered = 0;
  for (let v = -7; v <= 7; v += 1) {
    if (tb.some(function (t) { return v >= t.min && v <= t.max; })) covered += 1;
  }
  ok(covered === 15, '档位表覆盖 −7…+7 全部 15 个整数（实测 ' + covered + '）');
  ok(tb.filter(function (t) { return t.min === 4 && t.max === 7 && t.tone === 'yes'; }).length === 1, '+4~+7 → 建议买入 / yes');
  ok(tb.filter(function (t) { return t.min === 0 && t.max === 3 && t.tone === 'watch'; }).length === 1, '0~+3 → 审慎买入 / watch');
  ok(tb.filter(function (t) { return t.min === -7 && t.max === -1 && t.tone === 'no'; }).length === 1, '−7~−1 → 不建议买入 / no');
  const allUp = G2.judge(Object.assign({}, BASE, {
    fairValueLow: 10, fairValueHigh: 12, currentPrice: 9, fundamentalScore: 80, techVerdict: '上行', prosperityTone: 'bull',
    ext: { feed: feedFixture({ spread: 'safe', nbv: 'pass', pev: 'confirm' }) }
  }));
  ok(allUp.score === 7 && allUp.verdictText === '建议买入' && allUp.tone === 'yes', '七项全 +1 → 得分 +7 建议买入（无兜底「观察」）');
  const mid = G2.judge({
    insurance: true, fairValueLow: 10, fairValueHigh: 12, currentPrice: 10.5,
    fundamentalScore: 40, techVerdict: '震荡', prosperityTone: 'bear',
    ext: { feed: feedFixture({ spread: 'observe', nbv: 'shrink', pev: 'watch' }) }
  });
  ok(mid.score === -3 && mid.verdictText === '不建议买入' && mid.tone === 'no', '平安首份实测口径：−3 / +7 → 不建议买入');
}

// ---------------------------------------------------------------- F 前置否决
console.log('\n[F 前置否决（只认 ① spread=veto）]');
{
  const veto = G2.judge(Object.assign({}, BASE, {
    fairValueLow: 10, fairValueHigh: 12, currentPrice: 9, fundamentalScore: 80, techVerdict: '上行', prosperityTone: 'bull',
    ext: { feed: feedFixture({ spread: 'veto', nbv: 'pass', pev: 'confirm' }) }
  }));
  ok(!!veto.gateVeto && veto.gateVeto.key === 'spreadCushion', 'spread=veto → gateVeto 非空');
  ok(veto.verdictText === '不建议买入' && veto.tone === 'no', '前置否决覆盖总分档位（即使总分 +8 口径亦不建议买入）');
  ok(veto.score === 5, '其余 6 项照常计分（总分仍计算：三关 −1 +1 +1，四项 +1… 实测 ' + veto.score + '）');
  const nbv = G2.judge(Object.assign({}, BASE, { ext: { feed: feedFixture({ spread: 'safe', nbv: 'shrink', pev: 'watch' }) } }));
  ok(!nbv.gateVeto, 'nbv=shrink 不触发 gateVeto（只记 −1）');
  const trap = G2.judge(Object.assign({}, BASE, { ext: { feed: feedFixture({ spread: 'safe', nbv: 'pass', pev: 'trap' }) } }));
  ok(!trap.gateVeto, 'pev=trap 不触发 gateVeto（只记 −1）');
}

// ---------------------------------------------------------------- G feed-3 合同
console.log('\n[G feed-4 合同与真实文件]');
{
  ok(FEED.FEED_SCHEMA_VERSION === 'feed-4', 'FEED_SCHEMA_VERSION = feed-4');
  ok(Object.keys(FEED.POINT_MAP).length === 20, 'POINT_MAP 20 键（第92条起含 ivd 6 键）');
  let paths = 0;
  Object.keys(FEED.POINT_MAP).forEach(function (k) { paths += FEED.POINT_MAP[k].paths.length; });
  ok(paths === 22, 'POINT_MAP 路径 22 条');
  ok(Object.keys(FEED.EXPLICIT_UNMAPPED).length === 2, 'EXPLICIT_UNMAPPED 仍 2 键');
  ok(Array.isArray(FEED.FEED_SCHEMA.insuranceSpreadEnum) && FEED.FEED_SCHEMA.insuranceSpreadEnum.join(',') === 'safe,observe,veto', 'spread 枚举闭集登记');
  ok(FEED.FEED_SCHEMA.insuranceNbvEnum.join(',') === 'pass,slow,shrink', 'nbv 枚举闭集登记（含 shrink）');
  ok(FEED.FEED_SCHEMA.insurancePevEnum.join(',') === 'confirm,watch,trap', 'pev 枚举闭集登记');

  const probs = [];
  const good = { insurance: { spreadCushion: { verdict: 'observe', confidence: 'mid' } } };
  ok(FEED._readPoint(good, 'factors.insurance.spreadCushion', probs).verdict === 'observe' && probs.length === 0, '合法枚举通过');
  const bad = { insurance: { spreadCushion: { verdict: 'veto2', confidence: 'mid' } } };
  const pb = [];
  ok(FEED._readPoint(bad, 'factors.insurance.spreadCushion', pb).verdict === null && pb[0].code === 'enum-invalid', '非法枚举 → enum-invalid');
  const longBad = { insurance: { spreadCushion: { verdict: 'safe', confidence: 'mid', text: 'x'.repeat(1201) } } };
  const pl = [];
  const rl = FEED._readPoint(longBad, 'factors.insurance.spreadCushion', pl);
  ok(rl.verdict === 'safe' && rl.text === null && pl[0].field === 'factors.insurance.spreadCushion.text', 'text 超 1200 → 只丢 text，verdict 仍有效');
  const ctrl = { insurance: { spreadCushion: { verdict: 'safe', confidence: 'mid', text: 'a\u0001b' } } };
  const pc = [];
  ok(FEED._readPoint(ctrl, 'factors.insurance.spreadCushion', pc).text === null && pc.length === 1, 'text 含控制字符 → 只丢 text');
  const keep = { insurance: { spreadCushion: { verdict: 'safe', confidence: 'mid', text: '第一行\n第二行 & "引号"' } } };
  ok(FEED._readPoint(keep, 'factors.insurance.spreadCushion', []).text.indexOf('\n') > 0, '换行与中文引号/& 均不拦（原文照登）');

  const real = FEED.decisionFeedOf('601318');
  ok(real.ok === true && real.schemaVersion === 'feed-4', '真实文件 601318 ok / feed-4');
  ok(real.points['ins.spread'].verdict === 'observe' && real.points['ins.nbv'].verdict === 'shrink' && real.points['ins.pev'].verdict === 'watch', '真实文件三关 token = observe / shrink / watch');
  const badProbs = real.problems.filter(function (p) { return p.code === 'unknown-field' || p.code === 'enum-invalid'; });
  ok(badProbs.length === 0, '真实文件无 unknown-field / enum-invalid（实测 ' + badProbs.length + '）');
  ok(real.texts['factors.insurance.verdictLine'].text.length > 100 && real.texts['factors.insurance.footNote'].text.length > 100, '综合判定 / 跟踪变量 两段原文已取到');
  const others = ['600909', '000783', '600460', '688289', '603288', '000902', '603014'];
  const bad2 = others.filter(function (s) { const r = FEED.decisionFeedOf(s); return r.problems.some(function (p) { return p.code === 'unknown-field' || p.code === 'enum-invalid' || p.code === 'bad-json'; }); });
  ok(bad2.length === 0, '其余 7 只自选股不新增 problems（实测异常 ' + bad2.join(',') + '）');
}

// ---------------------------------------------------------------- H 页面渲染（DOM + fetch 桩）
console.log('\n[H 页面渲染：601318 七标准 / 688289 五标准双锚]');
{
  const registry = new Map();
  function El(tag) {
    return {
      tagName: tag || 'div', id: '', className: '', style: {}, textContent: '', _html: '',
      children: [], parentNode: null,
      get firstChild() { return this.children[0] || null; },
      set innerHTML(v) { this._html = String(v); this.children = []; },
      get innerHTML() { return this._html; },
      appendChild(c) {
        if (c.parentNode && c.parentNode !== this) c.parentNode.removeChild(c);
        this.children.push(c); c.parentNode = this; if (c.id) registry.set(c.id, c); return c;
      },
      removeChild(c) { this.children = this.children.filter(function (x) { return x !== c; }); if (c.id) registry.delete(c.id); c.parentNode = null; return c; },
      querySelector(sel) { if (String(sel).startsWith('#')) return registry.get(String(sel).slice(1)) || null; return null; },
      querySelectorAll() { return []; }
    };
  }
  global.window = global;
  // 顶层 require 时 window 还不存在，G2/Rules 的 window 挂载没执行 → 这里显式挂回（顺序同 index.html）
  global.StockDecisionG2 = G2;
  global.StockDecisionRules = require(path.join(ROOT, 'public/js/stockDecisionRules.js'));
  global.document = {
    getElementById: function (id) { return registry.get(id) || null; },
    createElement: function (tag) { return El(tag); }
  };
  const panel = El('div'); panel.id = 'tab-overview';
  panel.appendChild(El('div'));
  registry.set('tab-overview', panel);

  const FEEDREAL = FEED.decisionFeedOf('601318');
  const DEEP = { status: 'done', sections: { conclusion: { overallRating: '低估', fairValueRange: [10, 12], fairValueCenter: 11, currentPrice: 11 } } };
  const ANA = { quote: { price: 11, name: '中国平安' }, fundamental: { score: 40, rating: 'C', overall: '偏弱' }, timestamp: '2026-12-17 15:20' };
  const PA = { data: { longTerm: { verdict: '震荡' } }, shortTerm: { resistances: [] }, singleRange: null };
  const PROS = { ok: true, success: true, verdict: { tone: 'bear', headline: '承压' }, drivers: ['寿险负债成本'], falsify: [], evidence: [] };
  global.fetch = function (url, opts) {
    return new Promise(function (resolve) {
      setTimeout(function () {
        const u = String(url);
        const method = (opts && opts.method) || 'GET';
        let j = null;
        if (u.indexOf('/api/decision-snapshot/') >= 0) {
          if (method === 'POST') { j = (u.indexOf('/regenerate') >= 0) ? { success: true, accepted: true } : { success: true }; }
          else {
            const isIns = /601318/.test(u);
            j = { success: true, snapshot: null, stale: true, reasons: ['no-snapshot'], insurance: isIns, feed: isIns ? FEEDREAL : null };
          }
        } else if (u.indexOf('/api/industry-prosperity/') >= 0) j = PROS;
        else if (u.indexOf('/api/long-term-judgment/') >= 0) j = { judgment: { verdict: '看多' } };
        else if (u.indexOf('/api/deep-analysis/') >= 0) j = DEEP;
        else if (u.indexOf('/api/sameday-judgment/') >= 0) j = { judgment: { verdict: '看涨', score: 66 } };
        else if (u.indexOf('/api/analysis/') >= 0) j = ANA;
        else if (u.indexOf('/api/price-action/') >= 0) j = PA;
        else if (u.indexOf('/api/industry-analysis/') >= 0) j = { industry: { induName: '保险Ⅱ' } };
        resolve({ ok: j != null, json: function () { return Promise.resolve(j); } });
      }, 20);
    });
  };
  require(path.join(ROOT, 'public/js/stockDecisionRules.js'));
  require(path.join(ROOT, 'public/js/stockDecisionG2.js'));
  require(path.join(ROOT, 'public/js/newStockDecision.js'));

  (async function () {
    window.renderStockDecision('601318');
    await new Promise(function (r) { setTimeout(r, 900); });
    const html = document.getElementById('sdRoot').innerHTML;
    ok(/七标准逐条核对/.test(html), '601318 标题＝七标准逐条核对');
    ok(!/五标准逐条核对/.test(html), '601318 不出现「五标准逐条核对」');
    ok(!/sd-g2-label">长期走势/.test(html), '601318 无「长期走势」项');
    ok((html.match(/data-no="/g) || []).length === 8, '601318 八项折叠（7 项 + 锚点），实测 ' + (html.match(/data-no="/g) || []).length);
    const mFoot = html.match(/得分 ([+\-]?\d+) \/ \+7/);
    ok(!!mFoot && mFoot[1] === '-3', '601318 脚注：得分 -3 / +7（实测 ' + (mFoot ? mFoot[1] : '未匹配') + '）');
    ok(/可判 7\/共 7/.test(html), '601318 可判 7/共 7');
    ok(/口径 20261215-g/.test(html), '601318 口径角标 20261215-g');
    ok(/sd-g2-ptv sd-g2-pt-feedscore/.test(html), '601318 三关用中性「供料」样式（sd-g2-pt-feedscore）');
    ok(/供料 -1|供料 0/.test(html), '601318 三关点值渲染为「供料 ±1/0」');
    ok(/外部供料 · 未经本系统核验/.test(html), '601318 三关标注「未经本系统核验」');
    ok(/第一关：利差安全垫——净投资收益率的韧性/.test(html), '601318 展开区含利差关原文（逐字）');
    ok(/第二关：NBV——从“通过”降级为“不通过”/.test(html), '601318 展开区含 NBV 关原文（逐字）');
    ok(/综合判定（外部供料原文）/.test(html), '601318 有三关之后「综合判定（外部供料原文）」块');
    ok(/综合判定：从“有条件观察”下调为/.test(html), '综合判定块含原文首句');
    ok(!/第一关否决：利差安全垫为负/.test(html), 'spread=observe 不渲染否决行');
    ok(/判定口径（G2，代码级）：保险股 7 项各 ±1 分/.test(html), '口径长行走保险分支');
    ok(/七项不相互独立/.test(html), '口径长行披露「①与⑦同向敏感、七项不独立」');
    ok(/标准释义：① 利差安全垫/.test(html), '展开区含标准释义（模板条文）');

    window.renderStockDecision('688289');
    await new Promise(function (r) { setTimeout(r, 900); });
    const html2 = document.getElementById('sdRoot').innerHTML;
    ok(/五标准逐条核对/.test(html2), '688289 仍「五标准逐条核对」');
    ok((html2.match(/data-no="/g) || []).length === 6, '688289 六项折叠（5 项 + 锚点），实测 ' + (html2.match(/data-no="/g) || []).length);
    ok(/得分 [+\-]?\d+ \/ 5/.test(html2), '688289 脚注仍 / 5');
    ok(!/七标准逐条核对/.test(html2) && !/sd-g2-ptv sd-g2-pt-feedscore/.test(html2), '688289 无保险分支残留');
    ok(/正面 \+1 分、中性 0 分、负面 -1 分/.test(html2), '688289 口径长行文本未变');

    const pass = results.filter(function (r) { return r.pass; }).length;
    console.log('\n=== 汇总：通过 ' + pass + '/' + results.length + ' ===');
    if (pass !== results.length) process.exitCode = 1;
  })();
}
