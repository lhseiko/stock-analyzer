// @test-scope: local — 全脱网（G2 / decisionFeed / ivdAnalysis 纯本地；页面组用 DOM + fetch 桩，不触外网）
// scripts/test_r92_ivd_standards.js — 第 92 条守卫：圣湘生物（688289）IVD 专属标准
// 分组：A 文件/纯同步/版本 / B 识别 / C 十项结构 / D 三值转写 / E 跨表误用 /
//       F 不设 gateVeto / G Q2 六维全缺 / H 档位边界 −10…+10 / I 不归一化 / J 条文模板与摘要 /
//       K 688289 真实文件 / L 非 IVD 逐字回归 / M 页面渲染与接线
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }
process.on('unhandledRejection', function (e) { console.log('[UNHANDLED]', (e && e.stack) || e); });

const G2 = require(path.join(ROOT, 'public/js/stockDecisionG2.js'));
const FEED = require(path.join(ROOT, 'lib/decisionFeed.js'));
const IVD = require(path.join(ROOT, 'lib/ivdAnalysis.js'));
const sha = function (v) { return crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex'); };

function ivdFeed(tokens, texts) {
  const t = tokens || {};
  const dims = ['install', 'price', 'volume', 'localization', 'cashflow', 'overseas'];
  const points = {};
  dims.forEach(function (d) {
    points['ivd.' + d] = {
      verdict: t[d] === undefined ? null : t[d],
      confidence: 'mid',
      sourceUrl: '',
      text: (texts && texts[d]) || ('占位原文-' + d)
    };
  });
  return {
    ok: true, expired: false, asOf: '2026-12-17', source: 'ai_search',
    points: points,
    texts: {
      'factors.ivd.verdictLine': { text: (texts && texts.verdictLine) || '综合判定：占位原文', confidence: 'mid', sourceUrl: '' }
    }
  };
}
const ZERO4 = { fairValueLow: 10, fairValueHigh: 12, currentPrice: 11, fundamentalScore: 30, techVerdict: '震荡', prosperityTone: 'neutral' };
// ZERO4 原四项：(0)+0+(-1)+0 = -1；改用 price 9 使估值为 +1，原四项和为 0
const ORIG0 = { fairValueLow: 10, fairValueHigh: 12, currentPrice: 9, fundamentalScore: 30, techVerdict: '震荡', prosperityTone: 'neutral' };
const POS4 = { fairValueLow: 10, fairValueHigh: 12, currentPrice: 9, fundamentalScore: 80, techVerdict: '上行', prosperityTone: 'bull' };
const NEG4 = { fairValueLow: 10, fairValueHigh: 12, currentPrice: 13, fundamentalScore: 40, techVerdict: '下行', prosperityTone: 'bear' };
const ALL_WATCH = { install: 'watch', price: 'watch', volume: 'watch', localization: 'watch', cashflow: 'watch', overseas: 'watch' };
function tokensForDimScore(d) {
  const o = Object.assign({}, ALL_WATCH);
  const dims = ['install', 'price', 'volume', 'localization', 'cashflow', 'overseas'];
  if (d > 0) for (let i = 0; i < d; i++) o[dims[i]] = 'confirm';
  if (d < 0) for (let i = 0; i < -d; i++) o[dims[i]] = 'risk';
  return o;
}
function ivdBase(extra) { return Object.assign({ ivd: true }, ORIG0, extra || {}); }

// ---------------------------------------------------------------- A 文件/纯同步/版本
console.log('\n[A 文件/纯同步/版本]');
{
  ok(fs.existsSync(path.join(ROOT, 'lib/ivdAnalysis.js')), 'lib/ivdAnalysis.js 存在');
  const src = fs.readFileSync(path.join(ROOT, 'lib/ivdAnalysis.js'), 'utf8');
  ok(/IVD_CODES\s*=\s*\{\s*'688289':\s*'圣湘生物'\s*\}/.test(src), 'IVD_CODES 显式白名单仅 688289=圣湘生物');
  ok(!/require\(|axios|https?:\/\/|fetch\(|fs\./.test(src), 'ivdAnalysis.js 纯同步、无 I/O、无网络');
  ok(/module\.exports\s*=\s*\{[\s\S]*IVD_CODES[\s\S]*isIvdCompany/.test(src), '导出 IVD_CODES / isIvdCompany');
  ok(G2.G2_DECISION_SCHEMA_VERSION === '20261215-g', 'G2 口径号 = 20261215-g');
  ok(FEED.FEED_SCHEMA_VERSION === 'feed-4', 'FEED_SCHEMA_VERSION = feed-4');
  const svr = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  ok(/const APP_VERSION = '20261219r';/.test(svr) && !/const APP_VERSION = '20261219q';/.test(svr), 'server.js APP_VERSION = 20261219r');
  const hr = fs.readFileSync(path.join(ROOT, 'routes/healthRoutes.js'), 'utf8');
  const mew = fs.readFileSync(path.join(ROOT, 'lib/marketEmotionWatch.js'), 'utf8');
  ok(/const APP_VERSION = '20261219r';/.test(hr), 'routes/healthRoutes.js APP_VERSION 同步 r');
  ok(/const WATCH_VERSION = '20261219r';/.test(mew), 'lib/marketEmotionWatch.js WATCH_VERSION 同步 r');
  const htmls = fs.readdirSync(path.join(ROOT, 'public')).filter(function (f) { return f.endsWith('.html'); });
  ok(htmls.length === 9, 'public/*.html 恰 9 个（第104条新增 health-alerts.html）');
  ok(htmls.every(function (f) { return fs.readFileSync(path.join(ROOT, 'public', f), 'utf8').indexOf('20261219q') < 0; }), '9 个 html 均无旧版本串 20261219q');
  ok(htmls.every(function (f) { return /20261219r/.test(fs.readFileSync(path.join(ROOT, 'public', f), 'utf8')); }), '9 个 html 均已切换到 20261219r');
}

// ---------------------------------------------------------------- B 识别（lib + server）
console.log('\n[B 识别：白名单 ∩ 自选股]');
{
  ok(IVD.isIvdCompany('688289', '') === true && IVD.isIvdCompany('688289', '任意') === true, '688289 按代码命中');
  ok(IVD.isIvdCompany('', '圣湘生物') === true && IVD.isIvdCompany('688289.XSHG', '圣湘生物') === true, '按名称命中（代码非白名单也可，名称精确）');
  ok(IVD.isIvdCompany(' 688289 ', '') === true, '代码前后空白 trim 后可命中');
  ok(IVD.isIvdCompany('600909', '华安证券') === false && IVD.isIvdCompany('000783', '长江证券') === false
    && IVD.isIvdCompany('601318', '中国平安') === false && IVD.isIvdCompany('600460', '士兰微') === false, '非 IVD 自选股全部 false');
  ok(IVD.isIvdCompany('6882890', '') === false && IVD.isIvdCompany('123456', '圣湘') === false
    && IVD.isIvdCompany('', '') === false && IVD.isIvdCompany(null, undefined) === false, '不做前缀/模糊/空值匹配');
  const wl = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/watchlist.json'), 'utf8'));
  const hits = wl.filter(function (x) { return x && IVD.isIvdCompany(String(x.symbol), x.name); }).map(function (x) { return String(x.symbol); }).sort();
  ok(hits.join(',') === '688289', 'watchlist ∩ 白名单 = 仅 688289（实测 ' + hits.join(',') + '）');
  const svr = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const at = svr.indexOf("app.get('/api/decision-snapshot/:symbol'");
  const slice = svr.slice(at, at + 5600);
  ok(/isIvdCompany/.test(slice) && /ivd\s*=/.test(slice), '快照路由内做 ivd 判定');
  ok(/readWatchlistFile\(\)/.test(slice), '只读本地 watchlist');
  ok(/ivd detect error/.test(slice), '独立 try/catch 异常 false');
  const codePart = slice.slice(0, slice.indexOf('res.json')).split(/\r?\n/)
    .filter(function (ln) { const t = ln.trim(); return !(t.indexOf('//') === 0 || t.indexOf('*') === 0 || t.indexOf('/*') === 0); })
    .join('\n');
  ok(!/\bawait\b/.test(codePart), '判定段无 await（无网络调用）');
  ok(/ivd,\s*\n\s*schemaVersion: decisionSnapshot\.DECISION_SCHEMA_VERSION/.test(slice), 'res.json 顶层含 ivd 且位于 schemaVersion 前');
}

// ---------------------------------------------------------------- C IVD 十项结构
console.log('\n[C IVD 分支：十标准结构]');
{
  const g = G2.judge(ivdBase());
  ok(g.ivd === true && g.insurance === undefined && g.securities === undefined, 'ivd=true 且不串保险/证券标志');
  ok(g.total === 10 && g.items.length === 10, 'IVD total=10 / items=10');
  ok(g.items.map(function (i) { return i.no + ':' + i.key; }).join(',')
    === '①:install,②:price,③:volume,④:localization,⑤:cashflow,⑥:overseas,⑦:valuation,⑧:prosperity,⑨:fundamental,⑩:tech',
    '项序 ①装机 ②集采 ③量端 ④国产替代 ⑤渠道现金流 ⑥出海 ⑦估值 ⑧景气 ⑨基本面 ⑩技术面');
  ok(g.items.every(function (i) { return i.key !== 'longTerm'; }), 'IVD 分支不构造 longTerm 项');
  ok(g.items.every(function (i) { return (i.points || []).every(function (p) { return p.key !== 'lt.cross'; }); }), 'IVD 分支无 lt.cross 互证点');
  ok(g.items.slice(0, 6).every(function (i) { return i.score === null; }), '六维无供料时均为不可判（null）');
  ok(g.items.slice(0, 6).every(function (i) { return i.points.length === 1 && i.points[0].role === 'feedscore'; }), '六维各 1 个 feedscore 点');
  ok(g.scoreMin === -10 && g.scoreMax === 10, 'scoreMin/scoreMax = -10 / +10');
  ok(Array.isArray(G2.IVD_TABLE) && G2.IVD_TABLE.length === 3
    && G2.IVD_TABLE[0].min === 6 && G2.IVD_TABLE[0].max === 10 && G2.IVD_TABLE[0].verdictText === '建议买入'
    && G2.IVD_TABLE[1].min === 0 && G2.IVD_TABLE[1].max === 5 && G2.IVD_TABLE[1].verdictText === '审慎买入'
    && G2.IVD_TABLE[2].min === -10 && G2.IVD_TABLE[2].max === -1 && G2.IVD_TABLE[2].verdictText === '不建议买入', 'IVD 三档表边界 6~10 / 0~5 / -10~-1');
  ok(G2.IVD_ENUMS.install.join(',') === 'confirm,watch,risk' && G2.IVD_ENUMS.overseas.join(',') === 'confirm,watch,risk', '六维统一三值枚举 confirm/watch/risk');
  ok(G2.IVD_SCORE.install.confirm === 1 && G2.IVD_SCORE.install.watch === 0 && G2.IVD_SCORE.install.risk === -1, 'IVD_SCORE confirm=+1 / watch=0 / risk=-1');
}

// ---------------------------------------------------------------- D 三值转写 18 组
console.log('\n[D 三值转写 18 组（6 维 × 3 值）]');
{
  const dims = ['install', 'price', 'volume', 'localization', 'cashflow', 'overseas'];
  const expectScore = { confirm: 1, watch: 0, risk: -1 };
  let bad = 0, badText = 0, badValue = 0;
  dims.forEach(function (d, di) {
    ['confirm', 'watch', 'risk'].forEach(function (tok) {
      const tokObj = Object.assign({}, ALL_WATCH); tokObj[d] = tok;
      const g = G2.judge(ivdBase({ ext: { feed: ivdFeed(tokObj, { [d]: '原文-' + d + '-' + tok }) } }));
      const p = g.items[di].points[0];
      if (p.verdict !== expectScore[tok]) bad += 1;
      if (p.feedValue !== tok + '（mid）') badValue += 1;
      if (p.longText !== '原文-' + d + '-' + tok) badText += 1;
      if (!(p.stdText && p.stdText.indexOf('：') > 0)) badText += 1;
    });
  });
  ok(bad === 0, '18 组 token→score 全部正确（confirm=+1 / watch=0 / risk=-1，bad=' + bad + '）');
  ok(badValue === 0, '18 组点值透传 token（feedValue=token（mid））');
  ok(badText === 0, '18 组原文 longText + 标准释义 stdText 均挂上');
  const gBad = G2.judge(ivdBase({ ext: { feed: ivdFeed(Object.assign({}, ALL_WATCH, { install: 'solid' })) } }));
  ok(gBad.items[0].points[0].verdict === null, '未知 token（solid）→ 不可判 null（不猜、不估）');
  const gBad2 = G2.judge(ivdBase({ ext: { feed: ivdFeed(Object.assign({}, ALL_WATCH, { cashflow: 'confirm2' })) } }));
  ok(gBad2.items[4].points[0].verdict === null, '非法 token（confirm2）→ null');
}

// ---------------------------------------------------------------- E 跨表误用双向
console.log('\n[E 跨表误用双向断言（保险/证券 token 不得流入 IVD 表）]');
{
  const g = G2.judge(ivdBase({ ext: { feed: ivdFeed(Object.assign({}, ALL_WATCH, { install: 'solid', price: 'trap', volume: 'advance' })) } }));
  ok(g.items[0].points[0].verdict === null && g.items[1].points[0].verdict === null && g.items[2].points[0].verdict === null,
    '证券 token solid/trap/advance 喂给 IVD → 全部不可判 null');
  const gIns = G2.judge(Object.assign({ insurance: true }, ORIG0, { ext: { feed: ivdFeed({ install: 'confirm', price: 'risk' }) } }));
  const insPts = gIns.items.slice(0, 3).map(function (i) { return i.points[0]; });
  ok(insPts.every(function (p) { return p.verdict === null; }), 'IVD feed 喂给保险 ①–③ → 保险三关全部 null（不串表）');
  const gSec = G2.judge(Object.assign({ securities: true }, ORIG0, { ext: { feed: ivdFeed({ install: 'confirm', cashflow: 'risk' }) } }));
  const secPts = gSec.items.slice(0, 3).map(function (i) { return i.points[0]; });
  ok(secPts.every(function (p) { return p.verdict === null; }), 'IVD feed 喂给证券 ①–③ → 证券三关全部 null（不串表）');
  // 反向：保险/证券枚举 token 流入 IVD 的另一个维度也 null
  const g2 = G2.judge(ivdBase({ ext: { feed: ivdFeed(Object.assign({}, ALL_WATCH, { cashflow: 'observe' })) } }));
  ok(g2.items[4].points[0].verdict === null, '保险 token observe 喂给 IVD 渠道现金流 → null');
}

// ---------------------------------------------------------------- F 不设 gateVeto
console.log('\n[F 不设前置否决（IVD 无 gateVeto）]');
{
  const gRisk = G2.judge(ivdBase({ ext: { feed: ivdFeed(Object.assign({}, ALL_WATCH, { cashflow: 'risk' })) } }));
  ok(!gRisk.gateVeto, 'cashflow=risk 不触发 gateVeto');
  ok(G2.judge(ivdBase({ ext: { feed: ivdFeed({ install: 'risk', price: 'risk', volume: 'risk', localization: 'risk', cashflow: 'risk', overseas: 'risk' }) } })).gateVeto === undefined, '六维全 risk 也不设 gateVeto');
  const gAllConfirm = G2.judge(ivdBase());
  ok(gAllConfirm.gateVeto === undefined, '无任何 IVD gateVeto 字段');
  // 保险/证券的 gateVeto 行为保持
  const insVeto = G2.judge(Object.assign({ insurance: true }, ORIG0, { ext: { feed: { ok: true, expired: false, asOf: '2026-12-17', source: 'x', points: { 'ins.spread': { verdict: 'veto', confidence: 'mid', text: '' }, 'ins.nbv': { verdict: 'pass', confidence: 'mid', text: '' }, 'ins.pev': { verdict: 'confirm', confidence: 'mid', text: '' } }, texts: {} } } }));
  ok(insVeto.gateVeto && insVeto.gateVeto.key === 'spreadCushion' && insVeto.verdictText === '不建议买入', '保险 ①veto 的 gateVeto 未被破坏');
  const secVeto = G2.judge(Object.assign({ securities: true }, ORIG0, { ext: { feed: { ok: true, expired: false, asOf: '2026-12-17', source: 'x', points: { 'sec.roe': { verdict: 'hollow', confidence: 'mid', text: '' }, 'sec.pb': { verdict: 'confirm', confidence: 'mid', text: '' }, 'sec.struct': { verdict: 'advance', confidence: 'mid', text: '' } }, texts: {} } } }));
  ok(secVeto.gateVeto && secVeto.gateVeto.key === 'roeQuality' && secVeto.verdictText === '不建议买入', '证券 ①hollow 的 gateVeto 未被破坏');
}

// ---------------------------------------------------------------- G Q2 六维全缺
console.log('\n[G Q2 六维全缺 → 观察 / ivdCoreMissing]');
{
  const g = G2.judge(ivdBase());
  ok(g.ivdCoreMissing === true, 'ivdCoreMissing = true（六维全缺）');
  ok(g.verdictText === '观察' && g.tone === 'watch', '六维全缺落「观察」（覆盖原四项总分档位）');
  ok(g.judged === 4 && g.score === 0 && g.total === 10 && g.skipped === 6, 'judged 仍按原四项=4，score=0，total=10（不被短路改 scored 语义）');
  const gPartial = G2.judge(ivdBase({ ext: { feed: ivdFeed(Object.assign({}, ALL_WATCH, { install: 'confirm' })) } }));
  ok(gPartial.ivdCoreMissing === false && gPartial.verdictText === '审慎买入' && gPartial.score === 1, '仅 1 维可判 → 不短路，按绝对分 1 落「审慎买入」');
  const g0 = G2.judge({ ivd: true, ext: {} });
  ok(g0.judged === 0 && g0.ivdCoreMissing === true && g0.verdictText === '观察', 'judged=0 且六维全缺 → 观察 / ivdCoreMissing');
  const s0 = G2.summaryText(g0);
  ok(/十标准/.test(s0) && !/五标准/.test(s0), 'judged=0 走 IVD 专属文案（十标准，含 IVD 字样；无五标准）');
  ok(!/五标准/.test(G2.summaryText(G2.judge(ivdBase()))), 'ivdCoreMissing 短路文案不出现「五标准」');
}

// ---------------------------------------------------------------- H 档位边界 −10…+10
console.log('\n[H 档位边界 −10…+10 全覆盖]');
{
  const cases = [-10, -9, -8, -7, -6, -5, -1, 0, 1, 5, 6, 7, 8, 9, 10];
  let bad = 0;
  cases.forEach(function (s) {
    let base, d;
    if (s >= 7) { base = POS4; d = s - 4; }
    else if (s <= -7) { base = NEG4; d = s + 4; }
    else { base = ORIG0; d = s; }
    const g = G2.judge(Object.assign({ ivd: true }, base, { ext: { feed: ivdFeed(tokensForDimScore(d)) } }));
    const exp = s >= 6 ? '建议买入' : (s >= 0 ? '审慎买入' : '不建议买入');
    if (g.score !== s || g.verdictText !== exp) { bad += 1; console.log('    boundary miss', s, g.score, g.verdictText); }
  });
  ok(bad === 0, '15 个边界分值全部落对档位（bad=' + bad + '）');
  // 极端：+10 / -10 可达成
  const hi = G2.judge(Object.assign({ ivd: true }, POS4, { ext: { feed: ivdFeed({ install: 'confirm', price: 'confirm', volume: 'confirm', localization: 'confirm', cashflow: 'confirm', overseas: 'confirm' }) } }));
  const lo = G2.judge(Object.assign({ ivd: true }, NEG4, { ext: { feed: ivdFeed({ install: 'risk', price: 'risk', volume: 'risk', localization: 'risk', cashflow: 'risk', overseas: 'risk' }) } }));
  ok(hi.score === 10 && hi.total === 10 && hi.verdictText === '建议买入', '满分 +10 → 建议买入');
  ok(lo.score === -10 && lo.total === 10 && lo.verdictText === '不建议买入', '最低 -10 → 不建议买入');
}

// ---------------------------------------------------------------- I 不归一化
console.log('\n[I 计分不归一化 + 满分域 +10]');
{
  const g = G2.judge(ivdBase({ ext: { feed: ivdFeed({ install: 'confirm' }) } }));
  ok(g.score === 1 && g.judged === 5 && g.total === 10 && g.skipped === 5, '仅 1 维可判为正面（+ 原四项）时 score 仍为 1（不按可判项比例归一）');
  ok(g.verdictText === '审慎买入', '不归一化后按绝对分 1 落「审慎买入」（非建议买入）');
  ok(g.scoreMax === 10 && G2.IVD_SCORE_MAX === 10 && G2.IVD_SCORE_MIN === -10, '分值域固定 -10~+10，不随可判项变化');
  const g2 = G2.judge(Object.assign({ ivd: true }, POS4, { ext: { feed: ivdFeed({ install: 'confirm', price: 'confirm' }) } }));
  ok(g2.score === 6 && g2.judged === 6 && g2.total === 10 && g2.skipped === 4 && g2.verdictText === '建议买入', 'POS4+2 正面=6，6/10 可判仍判「建议买入」（档位按绝对分不看百分比）');
}

// ---------------------------------------------------------------- J 条文模板与静态摘要
console.log('\n[J 通用框架条文/静态摘要：00-原话码点级抽取]');
{
  const md = fs.readFileSync(path.join(ROOT, 'dialogue/92-圣湘专属标准/00-原话.md'), 'utf8');
  const mm = md.match(/```text\n([\s\S]*?)\n```/);
  ok(!!mm, '00-原话.md 围栏代码块存在');
  const text = mm[1];
  const lines = text.split('\n');
  const anchor = '下面是附带的圣湘生物新标准的外部供料分析：';
  const anchorIdx = lines.findIndex(function (l) { return l.indexOf(anchor) >= 0; });
  const join = function (a, b) { return lines.slice(a, b + 1).join('\n'); };
  const srcT = { install: join(2, 6), price: join(7, 10), volume: join(11, 14), localization: join(15, 18), cashflow: join(19, 23), overseas: join(24, 28) };
  const srcSummary = [join(29, 36), lines[37], lines[39]].join('\n');
  ok(text.length === 10318 && lines.length === 77 && anchorIdx === 41, '00-原话代码块元信息：10318 字 / 77 行 / 唯一锚 index=41');
  ok((text.match(/[\u200c\u200d\u2060\ufeff\ufffc]/g) || []).length === 0, '第 1 轮代码块无不可见字符（与第 91 条 000783 不同）');
  ok(Object.keys(srcT).every(function (k) { return G2.IVD_STD_TEMPLATES[k] === srcT[k]; }), '六维标准释义与 00-原话逐码点相等');
  ok(G2.IVD_SUMMARY_TEXT === srcSummary, 'IVD_SUMMARY_TEXT 与 00-原话选行（仪表盘+总结段+免责声明）逐码点相等');
  ok(G2.IVD_SUMMARY_TEXT.indexOf('一个可量化的IVD判定仪表盘') === 0 && G2.IVD_SUMMARY_TEXT.indexOf('不构成对任何具体个股的买入或卖出建议') > 0, '摘要含仪表盘标题与免责声明');
  ok(G2.IVD_SUMMARY_TEXT.indexOf('单机试剂产出') > 0 && G2.IVD_SUMMARY_TEXT.indexOf('出海质量') > 0 && G2.IVD_SUMMARY_TEXT.indexOf('IVD框架不是没有量化角度') > 0, '摘要含 6 行仪表盘与总结段');
  ok((text.match(/https?:\/\/[^\s\u4e00-\u9fff]+/g) || []).length === 42 && (lines.slice(anchorIdx).join('\n').match(/https?:\/\/[^\s\u4e00-\u9fff]+/g) || []).length === 21, '原话 42 URL / 圣湘段 21 URL');
}

// ---------------------------------------------------------------- K 688289 真实文件
console.log('\n[K 688289.json：feed-4 真实文件与原文照登]');
{
  const p = path.join(ROOT, 'data/feed/decision/688289.json');
  const raw = fs.readFileSync(p, 'utf8');
  const j = JSON.parse(raw);
  ok(j.symbol === '688289' && j.asOf === '2026-12-17' && j.source === 'ai_search', 'symbol=688289 / asOf=2026-12-17 / source=ai_search');
  ok(j.note.indexOf('第92条') > 0 && j.note.indexOf('2026-12-17') > 0, 'note 追加第92条供料说明（不覆盖历史注记）');
  ok(sha(j.factors.industry) === 'a368de0ef2ae0ba186bf202f7997889c6267d879cb27888aab8b89e720a84d5c', '现有 factors.industry 逐字未动（hash）');
  ok(sha(j.factors.company) === '698fda43c05eeb4838e104bebe52faf1491911eab17b307ef61cd7f052be5323', '现有 factors.company 逐字未动（hash）');
  ok(sha(j.factors.valuation) === '1c65589d62156d40bf95c6a13d16c515bc2becef470dff0aa25e49de1abf9d19', '现有 factors.valuation 逐字未动（hash）');
  ok(sha(j.factors.anchor) === '4c3b5a61bb6d90cc6621709625b16a36243ebd7286a64f1144fb375424881085', '现有 factors.anchor 逐字未动（hash）');
  const iv = j.factors.ivd;
  ok(!!iv && Object.keys(iv).sort().join(',') === 'cashflow,instrument,localization,overseas,price,verdictLine,volume', 'factors.ivd 恰 7 键（六维 + verdictLine，无 footNote）');
  const token = { instrument: 'watch', price: 'watch', volume: 'watch', localization: 'watch', cashflow: 'risk', overseas: 'watch' };
  ok(Object.keys(token).every(function (k) { return iv[k].verdict === token[k] && iv[k].confidence === 'mid' && iv[k].sourceUrl === ''; }), '六维 verdict/confidence/sourceUrl = 5 watch + cashflow risk / mid / 空');
  ok(iv.verdictLine.confidence === 'mid' && iv.verdictLine.sourceUrl === '' && !('verdict' in iv.verdictLine), 'verdictLine 仅 text/confidence/sourceUrl（无 verdict）');
  const lens = { instrument: 979, price: 1050, volume: 612, localization: 505, cashflow: 613, overseas: 616, verdictLine: 798 };
  ok(Object.keys(lens).every(function (k) { return (iv[k].text || '').length === lens[k]; }), '七段原文长度 979/1050/612/505/616/613/798 全等');
  const md = fs.readFileSync(path.join(ROOT, 'dialogue/92-圣湘专属标准/00-原话.md'), 'utf8').match(/```text\n([\s\S]*?)\n```/)[1];
  const lines = md.split('\n');
  const anchor = '下面是附带的圣湘生物新标准的外部供料分析：';
  const ai = lines.findIndex(function (l) { return l.indexOf(anchor) >= 0; });
  const join = function (a, b) { return lines.slice(a, b + 1).join('\n'); };
  const exp = {
    instrument: join(ai, ai + 4).slice(anchor.length),
    price: join(ai + 5, ai + 9),
    volume: join(ai + 10, ai + 13),
    localization: join(ai + 14, ai + 17),
    cashflow: join(ai + 18, ai + 21),
    overseas: join(ai + 22, ai + 25),
    verdictLine: join(ai + 26, ai + 35)
  };
  ok(Object.keys(exp).every(function (k) { return iv[k].text === exp[k]; }), '七段原文与 00-原话锚点切片逐码点相等');
  ok((raw.match(/https?:\/\//g) || []).length >= 21, '688289.json 中 URL 总数 ≥ 21（含对账）');
  const urls = Object.keys(token).map(function (k) { return (iv[k].text.match(/https?:\/\/[^\s\u4e00-\u9fff]+/g) || []).length; });
  ok(urls.join(',') === '6,5,2,2,3,3' && urls.reduce(function (a, b) { return a + b; }, 0) === 21, '六维 URL 分布 6/5/2/2/3/3 = 21（原文照登未丢链）');
  const r = FEED.decisionFeedOf('688289');
  ok(r.ok === true && r.schemaVersion === 'feed-4' && r.asOf === '2026-12-17', 'decisionFeedOf(688289) ok / feed-4 / asOf 2026-12-17');
  const ptExpect = { install: 'watch', price: 'watch', volume: 'watch', localization: 'watch', cashflow: 'risk', overseas: 'watch' };
  ok(Object.keys(ptExpect).every(function (d) { return r.points['ivd.' + d].verdict === ptExpect[d]; }), '六维 verdict 从文件正确读出（5 watch + cashflow risk）');
  ok(r.points['ivd.install'].verdict === 'watch' && r.points['ivd.install'].confidence === 'mid' && r.points['ivd.install'].text === exp.instrument, 'ivd.install 点含 verdict/confidence/text');
  ok(r.texts['factors.ivd.verdictLine'] && r.texts['factors.ivd.verdictLine'].text === exp.verdictLine, 'verdictLine 从文件正确读出（798 字）');
  ok(!r.texts['factors.ivd.footNote'] && !FEED.FEED_SCHEMA.fields['factors.ivd.footNote'], '不建 footNote（schema / texts 均无）');
  ok(!r.problems.some(function (x) { return x.code === 'unknown-field' || x.code === 'enum-invalid' || x.code === 'bad-json'; }), '无 unknown-field / enum-invalid / bad-json');
  ok(Array.isArray(FEED.POINT_MAP['ivd.install'].paths) && FEED.POINT_MAP['ivd.install'].paths[0] === 'factors.ivd.instrument'
    && FEED.POINT_MAP['ivd.cashflow'].paths[0] === 'factors.ivd.cashflow', 'POINT_MAP ivd.* 六键路径指向正确');
  ok(FEED.FEED_SCHEMA.sections.indexOf('ivd') >= 0 && FEED.FEED_SCHEMA.ivdVerdictEnum.join(',') === 'confirm,watch,risk', 'SECTIONS 含 ivd / 枚举闭集登记');
}

// ---------------------------------------------------------------- L 非 IVD 逐字回归
console.log('\n[L 非 IVD 回归锚：601318 / 600909 / 000783 / 600460（hash 对改前）]');
{
  const BASE_FIX = { rating: '合理', fairValueLow: 10, fairValueHigh: 20, currentPrice: 15, fundamentalScore: 60, techVerdict: '震荡', prosperityTone: 'neutral', longTermVerdict: '中性' };
  function h(sym, flags, extra) {
    const inp = Object.assign({}, BASE_FIX, flags, extra || {}, { ext: { feed: FEED.decisionFeedOf(sym) } });
    const o = G2.judge(inp);
    delete o.schemaVersion;
    return sha(o);
  }
  ok(h('600460', {}) === '9da822df5035cc8a80df0a756583fc8d1cd511c5db65fdc0f6d9ca42cf7568c8', '600460 默认五标准输出与改前逐字一致（sha256）');
  ok(h('600460', { ivd: false }) === '9da822df5035cc8a80df0a756583fc8d1cd511c5db65fdc0f6d9ca42cf7568c8', '显式 ivd:false 与缺省输出一致');
  ok(h('601318', { insurance: true }) === '75b31c7732147e81dc7f30c20a60c547aa7679756337ede29455869d185bf822', '601318 保险输出与改前逐字一致');
  ok(h('600909', { securities: true }) === 'bf477d5ec758eaf5abbf7f31d1e61da4f9e0862f500d4fa818fc2697cd23539b', '600909 证券输出与改前逐字一致');
  ok(h('000783', { securities: true }) === '61fb4285ec05a1e8a7c7f80608181ede4388684babb7b48d29408efea2197bab', '000783 证券输出与改前逐字一致');
  const d = G2.judge(Object.assign({}, BASE_FIX, { ext: { feed: FEED.decisionFeedOf('600460') } }));
  ok(d.ivd === undefined && d.ivdTexts === undefined && d.ivdCoreMissing === undefined, '非 IVD 返回体 ivd 相关键均 undefined');
  ok(JSON.stringify(d).indexOf('"ivd"') < 0 && JSON.stringify(d).indexOf('ivdCoreMissing') < 0, '非 IVD JSON 序列化无 ivd 键（逐字不变）');
}

// ---------------------------------------------------------------- M 页面渲染 + 接线
console.log('\n[M 页面渲染：688289 十标准 / 600460 五标准回归]');
{
  const NS = fs.readFileSync(path.join(ROOT, 'public/js/newStockDecision.js'), 'utf8');
  ok(/var isIvdG2 = \(g2\.ivd === true\);/.test(NS), 'newStockDecision 渲染开关 isIvdG2');
  ok(/isIvdG2 \? '十标准逐条核对'/.test(NS), 'newStockDecision 标题分支 → 十标准逐条核对');
  ok(/g2Api\.IVD_SUMMARY_TEXT/.test(NS), 'newStockDecision 注入 IVD_SUMMARY_TEXT 静态摘要');
  ok(/extra\.ivd = \(r\.ivd === true\);/.test(NS) && /ivd: ex\.ivd === true/.test(NS), 'extra.ivd / g2Input.ivd 透传');
  ok(/loadFull\(symbol, onSettle, force, feedIn, insIn, secIn, ivdIn\)/.test(NS) && /r\.ivd = \(r\.ivd === true\) \|\| \(s2\.ivd === true\)/.test(NS), 'loadFull 第 7 参数 ivdIn + unknown 回退补读 ivd');
  ok(/cache\[symbol\] = \{ at: Date\.now\(\), res: res, prosperity: prosperity, feed: feed, insurance: !!ins, securities: !!sec, ivd: !!ivd \}/.test(NS), 'cache 条目同步 ivd');

  // 检查 688289 真实 feed 的 G2 judge 口径文本关键句
  const g = G2.judge(Object.assign({ ivd: true }, ORIG0, { ext: { feed: FEED.decisionFeedOf('688289') } }));
  ok(g.verdictText === '不建议买入' && g.score === -1 && g.ivdCoreMissing === false, '688289 真实供料：基础夹具得分 -1 → 不建议买入（绝对分档）');
  const chk = G2.buildChecklistHtml(g);
  ok(/十标准逐条核对/.test(chk) && !/五标准逐条核对/.test(chk), '688289 checklist 标题＝十标准逐条核对（无五标准）');
  ok(/得分 -1 \/ \+10/.test(chk), '688289 脚注 / +10');
  ok(!/sd-g2-label">长期走势/.test(chk) && !/class="sd-g2-veto"/.test(chk), '688289 无长期走势项 / 无否决行');
  ok((chk.match(/data-no="/g) || []).length === 10, '688289 checklist 10 个折叠（十项，锚点另由 buildAnchorBlock 渲染），实测 ' + (chk.match(/data-no="/g) || []).length);
  ok(/装机与单机产出：装机数据在加速/.test(chk) && /综合判定：装机前置指标在通过/.test(chk), '展开区含六维原文与综合判定原文');
  ok(/标准释义：装机与单机产出：用“存量装机 × 单机产出”量化收入基础/.test(chk), '展开区含六维标准释义模板');

  // 完整页面渲染（DOM + fetch 桩，离线）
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
  global.StockDecisionG2 = G2;
  global.StockDecisionRules = require(path.join(ROOT, 'public/js/stockDecisionRules.js'));
  global.document = {
    getElementById: function (id) { return registry.get(id) || null; },
    createElement: function (tag) { return El(tag); }
  };
  const panel = El('div'); panel.id = 'tab-overview'; panel.appendChild(El('div')); registry.set('tab-overview', panel);

  const DEEP = { status: 'done', sections: { conclusion: { overallRating: '合理', fairValueRange: [10, 12], fairValueCenter: 11, currentPrice: 11 } } };
  const ANA = { quote: { price: 11, name: '圣湘生物' }, fundamental: { score: 72, rating: 'B', overall: '中性' }, timestamp: '2026-12-17 15:20' };
  const PA = { data: { longTerm: { verdict: '震荡' } }, shortTerm: { resistances: [] }, singleRange: null };
  const PROS = { ok: true, success: true, verdict: { tone: 'neutral', headline: '中性' }, drivers: ['分子诊断'], falsify: [], evidence: [] };
  global.fetch = function (url, opts) {
    return new Promise(function (resolve) {
      setTimeout(function () {
        const u = String(url);
        const method = (opts && opts.method) || 'GET';
        let j = null;
        if (u.indexOf('/api/decision-snapshot/') >= 0) {
          if (method === 'POST') { j = (u.indexOf('/regenerate') >= 0) ? { success: true, accepted: true } : { success: true }; }
          else {
            const is688 = /688289/.test(u);
            j = { success: true, snapshot: null, stale: true, reasons: ['no-snapshot'], insurance: false, securities: false, ivd: is688, feed: is688 ? FEED.decisionFeedOf('688289') : null };
          }
        } else if (u.indexOf('/api/industry-prosperity/') >= 0) j = PROS;
        else if (u.indexOf('/api/long-term-judgment/') >= 0) j = { judgment: { verdict: '看多' } };
        else if (u.indexOf('/api/deep-analysis/') >= 0) j = DEEP;
        else if (u.indexOf('/api/sameday-judgment/') >= 0) j = { judgment: { verdict: '看涨', score: 66 } };
        else if (u.indexOf('/api/analysis/') >= 0) j = ANA;
        else if (u.indexOf('/api/price-action/') >= 0) j = PA;
        else if (u.indexOf('/api/industry-analysis/') >= 0) j = { industry: { induName: '医疗器械' } };
        resolve({ ok: j != null, json: function () { return Promise.resolve(j); } });
      }, 20);
    });
  };
  require(path.join(ROOT, 'public/js/stockDecisionRules.js'));
  require(path.join(ROOT, 'public/js/stockDecisionG2.js'));
  require(path.join(ROOT, 'public/js/newStockDecision.js'));

  (async function () {
    window.renderStockDecision('688289');
    await new Promise(function (r) { setTimeout(r, 900); });
    const html = document.getElementById('sdRoot').innerHTML;
    ok(/十标准逐条核对/.test(html) && !/五标准逐条核对/.test(html), '688289 页面标题＝十标准逐条核对（不出现五标准）');
    ok(/判定口径（G2，代码级）：圣湘生物 IVD 专属六维/.test(html), '688289 口径长行走 IVD 第四套文本');
    ok(/不设闸门/.test(html) && /只扣 -1 分，不压档/.test(html), 'IVD 口径披露：不设闸门（现金流风险只扣分）/ 不归一化 / 六维全缺');
    ok(/不归一化/.test(html) && /六维全缺时不出档位/.test(html), 'IVD 口径披露：不归一化 / 六维全缺');
    ok(/\[−5,\+3\]/.test(html) && /六维全 confirm 得 \+6/.test(html), 'IVD 口径披露：不归一化两后果（六维 +6 触顶下沿 / 688289 [−5,+3] 到不了建议买入）');
    ok(/一个可量化的IVD判定仪表盘/.test(html) && /不构成对任何具体个股的买入或卖出建议/.test(html), '静态摘要仪表盘与免责声明入页');
    ok(/装机与单机产出：用“存量装机 × 单机产出”量化收入基础/.test(html), '六维标准释义入页');
    ok(/综合判定：装机前置指标在通过/.test(html), '综合判定原文入页');
    ok(/得分 [+\-]?\d+ \/ \+10/.test(html) && !/得分 [+\-]?\d+ \/ 5/.test(html), '688289 脚注 / +10（无 /5 残留）');
    ok(!/sd-g2-label">长期走势/.test(html), '688289 页面无长期走势项');
    ok(!/class="sd-g2-veto"/.test(html), '688289 页面无否决行');
    ok(/可判 10\/共 10/.test(html), '688289 可判 10/共 10');
    ok((html.match(/data-no="/g) || []).length === 11, '688289 页面 11 折叠（10 项 + 锚点），实测 ' + (html.match(/data-no="/g) || []).length);
    ok(/供料 -1/.test(html) && /供料 0/.test(html), '688289 六维点值渲染为「供料 ±1/0」');

    // 600460 非 IVD 页面回归（五标准双锚）
    window.renderStockDecision('600460');
    await new Promise(function (r) { setTimeout(r, 900); });
    const html2 = document.getElementById('sdRoot').innerHTML;
    ok(/五标准逐条核对/.test(html2) && !/十标准逐条核对/.test(html2), '600460 页面仍「五标准逐条核对」');
    ok(!/一个可量化的IVD判定仪表盘/.test(html2) && !/圣湘生物 IVD 专属六维/.test(html2), '600460 页面无 IVD 摘要/口径残留');
    ok(/得分 [+\-]?\d+ \/ 5/.test(html2), '600460 页面脚注仍 / 5');

    const pass = results.filter(function (r) { return r.pass; }).length;
    console.log('\n=== 汇总：通过 ' + pass + '/' + results.length + ' ===');
    if (pass !== results.length) {
      console.log('失败项：');
      results.filter(function (r) { return !r.pass; }).forEach(function (r) { console.log(' - ' + r.name); });
      process.exitCode = 1;
    }
  })();
}
