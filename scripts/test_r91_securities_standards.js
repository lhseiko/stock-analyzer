// @test-scope: local — 全脱网（G2 / decisionFeed / securitiesAnalysis 纯本地；页面组用 DOM + fetch 桩，不触外网）
// scripts/test_r91_securities_standards.js — 第 91 条守卫：证券股专属标准（7 项 ±1 + ① 闸门 + Q6 三关全缺 + 两只供料原文照登）
// 分组：A 非证券回归锚 / B 保险回归锚 / C 证券 7 项结构 / D 转写层 / E 跨表误用双向 / F 闸门 /
//       G Q6 三关全缺 / H 识别 / I feed-3 合同 / J 真实文件 / K 页面渲染 / L 六处开关源码断言
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..');

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }
process.on('unhandledRejection', function (e) { console.log('[UNHANDLED]', (e && e.stack) || e); });

const G2 = require(path.join(ROOT, 'public/js/stockDecisionG2.js'));
const FEED = require(path.join(ROOT, 'lib/decisionFeed.js'));
const SECU = require(path.join(ROOT, 'lib/securitiesAnalysis.js'));
const A = require(path.join(ROOT, 'tmp/r91-code-before/stockDecisionG2.js'));

function stripSchema(o) {
  const c = JSON.parse(JSON.stringify(o));
  delete c.schemaVersion;
  return c;
}

// ---------------------------------------------------------------- 夹具
function secFeed(tokens, texts) {
  const t = tokens || {};
  return {
    ok: true, expired: false, asOf: '2026-12-17', source: 'ai_search',
    points: {
      'sec.roe': { verdict: t.roe === undefined ? null : t.roe, confidence: 'mid', sourceUrl: null, text: (texts && texts.roe) || '占位原文-ROE含金量' },
      'sec.pb': { verdict: t.pb === undefined ? null : t.pb, confidence: 'mid', sourceUrl: null, text: (texts && texts.pb) || '占位原文-PB-ROE' },
      'sec.struct': { verdict: t.struct === undefined ? null : t.struct, confidence: 'mid', sourceUrl: null, text: (texts && texts.struct) || '占位原文-业务结构' }
    },
    texts: {
      'factors.securities.verdictLine': { text: (texts && texts.vl) || '占位原文-综合判定', confidence: 'mid', sourceUrl: null }
    }
  };
}
function insFeed(tokens, texts) {
  const t = tokens || {};
  return {
    ok: true, expired: false, asOf: '2026-12-17', source: 'ai_search',
    points: {
      'ins.spread': { verdict: t.spread === undefined ? null : t.spread, confidence: 'mid', sourceUrl: null, text: (texts && texts.spread) || '占位原文-利差' },
      'ins.nbv': { verdict: t.nbv === undefined ? null : t.nbv, confidence: 'high', sourceUrl: null, text: (texts && texts.nbv) || '占位原文-NBV' },
      'ins.pev': { verdict: t.pev === undefined ? null : t.pev, confidence: 'mid', sourceUrl: null, text: (texts && texts.pev) || '占位原文-PEV' }
    },
    texts: {
      'factors.insurance.verdictLine': { text: (texts && texts.vl) || '占位原文-综合判定', confidence: 'mid', sourceUrl: null },
      'factors.insurance.footNote': { text: (texts && texts.fn) || '占位原文-跟踪变量', confidence: 'high', sourceUrl: null }
    }
  };
}
const ALL_POS = {
  fairValueLow: 10, fairValueHigh: 12, currentPrice: 9,   // 低于下沿 → +1
  fundamentalScore: 80, techVerdict: '上行', prosperityTone: 'bull',
  longTermVerdict: '看多', longTermState: 'ready'
};
const NEUTRAL4 = {
  fairValueLow: 10, fairValueHigh: 12, currentPrice: 11,  // 区间内 → 0
  fundamentalScore: 72, techVerdict: '震荡', prosperityTone: 'neutral'
};
const SEC_BASE = Object.assign({ securities: true }, NEUTRAL4);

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
// ---------------------------------------------------------------- A 非证券回归锚
console.log('\n[A 非证券 6 只回归锚（与 r91 改前备份逐字一致）]');
{
  const fixtures = [
    [{ fairValueLow: 10, fairValueHigh: 12, currentPrice: 9.5, fundamentalScore: 72, techVerdict: '上行', prosperityTone: 'bull', longTermVerdict: '看多' }, '全判偏多'],
    [{}, '空入参'],
    [{ fairValueLow: 10, fairValueHigh: 12, currentPrice: 12.5, fundamentalScore: 40, techVerdict: '下行', prosperityTone: 'bear', longTermVerdict: '看空' }, '全判偏空'],
    [{ fairValueLow: 10, fairValueHigh: 12, currentPrice: 11, fundamentalScore: 50, techVerdict: '震荡', prosperityTone: 'neutral', longTermVerdict: '中性', securities: false, insurance: false }, '显式 false'],
    [{ rating: '低估', fundamentalScore: 65, prosperityTone: 'neutral', longTermVerdict: '看多', ext: { pe: 12, pb: 1.5 } }, '词表+ext'],
    [{ rating: '高估', longTermState: 'pending', prosperityError: 'NO_SW2_SECTOR' }, '缺数据/不可判']
  ];
  let diff = 0;
  fixtures.forEach(function (fx) {
    const a = normR94(A.judge(JSON.parse(JSON.stringify(fx[0]))));
    const b = normR94(G2.judge(JSON.parse(JSON.stringify(fx[0]))));
    if (JSON.stringify(stripSchema(a)) !== JSON.stringify(stripSchema(b))) diff += 1;
  });
  ok(diff === 0, '6 组非证券夹具 judge() 与改前备份逐字一致（diff=' + diff + '，仅 schemaVersion 除外）');
  ok(G2.SCORE_MIN === -5 && G2.SCORE_MAX === 5, '模块级 SCORE_MIN/MAX 仍 ±5');
  ok(G2.FUNDAMENTAL_MIN === 60, 'FUNDAMENTAL_MIN 仍 60');
}

// ---------------------------------------------------------------- B 保险回归锚
console.log('\n[B 601318 保险回归锚 + 复跑 test_r90]');
{
  const insInput = Object.assign({ insurance: true }, NEUTRAL4, {
    ext: { feed: insFeed({ spread: 'observe', nbv: 'shrink', pev: 'watch' }) }
  });
  const a = normR94(A.judge(JSON.parse(JSON.stringify(insInput))));
  const b = normR94(G2.judge(JSON.parse(JSON.stringify(insInput))));
  ok(JSON.stringify(stripSchema(a)) === JSON.stringify(stripSchema(b)), '601318 保险分支 judge() 与改前备份逐字一致（仅 schemaVersion 除外）');
  ok(b.insurance === true && b.securities === undefined && b.coreMissing === undefined, '保险返回体不带 securities / coreMissing 键');
  let r90ok = false;
  let r90tail = '';
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'test_r90_insurance_standards.js')], { cwd: ROOT, timeout: 90000, encoding: 'utf8' });
    r90ok = /通过 (\d+)\/\1/.test(out);
    r90tail = (out.match(/=== 汇总：.* ===/) || [''])[0];
  } catch (e) {
    r90tail = String(e && (e.stdout || e.message)).slice(-300);
  }
  ok(r90ok, '复跑 test_r90_insurance_standards.js 全绿（' + r90tail + '）');
}

// ---------------------------------------------------------------- C 证券 7 项结构
console.log('\n[C 证券分支 7 项结构]');
{
  const g = G2.judge(Object.assign({}, ALL_POS, { securities: true }));
  ok(g.total === 7 && g.items.length === 7, '证券 7 项（total=7）');
  ok(g.items.map(function (i) { return i.no + ':' + i.key; }).join(',')
    === '①:roeQuality,②:pbRoeMatch,③:bizStructure,④:valuation,⑤:prosperity,⑥:fundamental,⑦:tech', '项序 ①roeQuality ②pbRoeMatch ③bizStructure ④估值 ⑤景气 ⑥基本面 ⑦技术面');
  ok(g.items.every(function (i) { return i.key !== 'longTerm'; }), '证券分支不构造 longTerm 项（删第 ⑤ 项长期走势）');
  ok(g.items.every(function (i) { return (i.points || []).every(function (p) { return p.key !== 'lt.cross'; }); }), '证券分支无 lt.cross 互证点');
  ok(g.items.slice(0, 3).every(function (i) { return i.points.length === 1 && i.points[0].role === 'feedscore'; }), '①②③ 计分点 role=feedscore（各 1 点）');
  ok(g.scoreMin === -7 && g.scoreMax === 7, '证券 scoreMin/scoreMax = ±7');
  ok(g.securities === true && g.insurance === undefined, 'securities=true / insurance 缺省');
  ok(g.schemaVersion === '20261215-g', 'G2 口径号 = 20261215-g');
  ok(G2.SECURITIES_SCORE_MIN === -7 && G2.SECURITIES_SCORE_MAX === 7, '模块级 SECURITIES_SCORE_MIN/MAX = ±7');
  ok(G2.SECURITIES_SCORE_TABLE.filter(function (t) { return t.min === 4 && t.max === 7 && t.tone === 'yes'; }).length === 1, '档位表 +4~+7 建议买入');
  ok(G2.SECURITIES_SCORE_TABLE.filter(function (t) { return t.min === 0 && t.max === 3 && t.tone === 'watch'; }).length === 1, '档位表 0~+3 审慎买入');
  ok(G2.SECURITIES_SCORE_TABLE.filter(function (t) { return t.min === -7 && t.max === -1 && t.tone === 'no'; }).length === 1, '档位表 −7~−1 不建议买入');
}

// ---------------------------------------------------------------- D 转写层
console.log('\n[D 三值转写 9 组 + unknown → null]');
{
  const cases = [
    ['roe', 'solid', 1], ['roe', 'watch', 0], ['roe', 'hollow', -1],
    ['pb', 'confirm', 1], ['pb', 'watch', 0], ['pb', 'trap', -1],
    ['struct', 'advance', 1], ['struct', 'watch', 0], ['struct', 'stall', -1]
  ];
  const dimIdx = { roe: 0, pb: 1, struct: 2 };
  let bad = 0;
  cases.forEach(function (c) {
    const toks = { roe: 'watch', pb: 'watch', struct: 'watch' };
    toks[c[0]] = c[1];
    const g = G2.judge(Object.assign({}, ALL_POS, { securities: true, ext: { feed: secFeed(toks) } }));
    if (g.items[dimIdx[c[0]]].score !== c[2]) { bad += 1; console.log('  ✗ ' + c[0] + '=' + c[1] + ' 期望 ' + c[2] + ' 实测 ' + g.items[dimIdx[c[0]]].score); }
  });
  ok(bad === 0, '3 关 × ±1/0 共 9 组转写全部正确');
  const unknown = [['roe', 'veto'], ['pb', 'pass'], ['struct', 'safe']];
  let ubad = 0;
  unknown.forEach(function (u) {
    const toks = { roe: 'watch', pb: 'watch', struct: 'watch' };
    toks[u[0]] = u[1];
    const g = G2.judge(Object.assign({}, ALL_POS, { securities: true, ext: { feed: secFeed(toks) } }));
    if (g.items[dimIdx[u[0]]].score !== null) ubad += 1;
  });
  ok(ubad === 0, '三关 unknown token → null（不可判，不做同义词映射）');
  const miss = G2.judge(Object.assign({}, ALL_POS, { securities: true, ext: { feed: { ok: true, expired: false, asOf: '2026-12-17', source: 'ai_search', points: {} } } }));
  ok(miss.items.slice(0, 3).every(function (i) { return i.score === null; }), '点缺席 → 三关不可判');
  const exp = G2.judge(Object.assign({}, ALL_POS, { securities: true, ext: { feed: Object.assign(secFeed({ roe: 'solid', pb: 'confirm', struct: 'advance' }), { expired: true }) } }));
  ok(exp.items.slice(0, 3).every(function (i) { return i.score === null; }), '整份过期 → 三关不可判');
  const fed = G2.judge(Object.assign({}, ALL_POS, { securities: true, ext: { feed: secFeed({ roe: 'watch', pb: 'watch', struct: 'watch' }) } }));
  ok(fed.items[0].points[0].longText === '占位原文-ROE含金量' && fed.items[0].points[0].stdText === G2.SECURITIES_STD_TEMPLATES.roe, '三关点携带 longText 原文与 stdText 标准释义（不写进 verdict）');
}

// ---------------------------------------------------------------- E 跨表误用双向
console.log('\n[E 跨表误用双向断言]');
{
  const gSec = G2.judge(Object.assign({}, ALL_POS, { securities: true, ext: { feed: secFeed({ roe: 'veto', pb: 'confirm', struct: 'advance' }) } }));
  ok(gSec.items[0].score === null, '保险 spread 的 veto 喂证券 ① → null（不跨表）');
  ok(!gSec.gateVeto, '保险 veto 喂证券 ① 不触发证券闸门');
  const gIns = G2.judge(Object.assign({}, ALL_POS, { insurance: true, ext: { feed: insFeed({ spread: 'hollow', nbv: 'pass', pev: 'confirm' }) } }));
  ok(gIns.items[0].score === null, '证券 ① 的 hollow 喂保险 spread → null（不跨表）');
  ok(!gIns.gateVeto, '证券 hollow 喂保险 spread 不触发保险闸门');
  const gPb = G2.judge(Object.assign({}, ALL_POS, { securities: true, ext: { feed: secFeed({ roe: 'watch', pb: 'veto', struct: 'advance' }) } }));
  ok(gPb.items[1].score === null, '保险 veto 喂证券 ② → null');
}

// ---------------------------------------------------------------- F 闸门
console.log('\n[F 闸门（只认证券 ① hollow）]');
{
  const veto = G2.judge(Object.assign({}, ALL_POS, { securities: true, ext: { feed: secFeed({ roe: 'hollow', pb: 'confirm', struct: 'advance' }) } }));
  ok(!!veto.gateVeto && veto.gateVeto.key === 'roeQuality', 'roe=hollow → gateVeto 非空（key=roeQuality）');
  ok(veto.verdictText === '不建议买入' && veto.tone === 'no', '前置否决覆盖总分档位（即使总分 +5）');
  ok(veto.score === 5, '其余 6 项照常计分（实测总分 ' + veto.score + '）');
  const watch = G2.judge(Object.assign({}, ALL_POS, { securities: true, ext: { feed: secFeed({ roe: 'watch', pb: 'confirm', struct: 'advance' }) } }));
  ok(!watch.gateVeto, 'roe=watch 不触发闸门');
  const trap = G2.judge(Object.assign({}, ALL_POS, { securities: true, ext: { feed: secFeed({ roe: 'solid', pb: 'trap', struct: 'advance' }) } }));
  ok(!trap.gateVeto && trap.score === 5, 'pb=trap 只记 −1 不压档（总分 ' + trap.score + '）');
  const stall = G2.judge(Object.assign({}, ALL_POS, { securities: true, ext: { feed: secFeed({ roe: 'solid', pb: 'confirm', struct: 'stall' }) } }));
  ok(!stall.gateVeto && stall.score === 5, 'struct=stall 只记 −1 不压档（总分 ' + stall.score + '）');
}

// ---------------------------------------------------------------- G Q6 三关全缺
console.log('\n[G Q6 三关全缺 → 观察 / coreMissing]');
{
  const g = G2.judge(Object.assign({}, ALL_POS, { securities: true }));
  ok(g.judged === 4, 'judged 语义不变（仍为 4，不因 Q6 改分母）');
  ok(g.coreMissing === true, 'coreMissing === true');
  ok(g.verdictText === '观察' && g.tone === 'watch', '三关全缺 → 结论「观察」/ watch');
  ok(g.securities === true && g.scoreMax === 7, 'securities=true / scoreMax=7（总分仍计算：实测 ' + g.score + '）');
  ok(G2.summaryText(g) === '得分 +4（可判 4/共 7）：观察', 'summaryText 证券分支按「观察」输出（实测 ' + G2.summaryText(g) + '）');
  const g0 = G2.judge({ securities: true });
  ok(g0.judged === 0 && g0.verdictText === '观察' && G2.summaryText(g0) === '证券专属标准均不可判：7 项数据未就绪，暂不给结论', 'judged=0 走证券专属文案');
  const ins = G2.judge(Object.assign({}, ALL_POS, { insurance: true }));
  ok(ins.coreMissing === undefined && ins.verdictText !== '观察', '保险无供料不走 Q6 短路（仍按 ±7 表出档）');
  const plain = G2.judge(Object.assign({}, ALL_POS));
  ok(plain.coreMissing === undefined, '非证券返回体无 coreMissing 键');
}

// ---------------------------------------------------------------- H 识别
console.log('\n[H 证券股识别（白名单 ∩ watchlist）]');
{
  ok(SECU.isSecuritiesCompany('600909', '华安证券') === true, '600909 华安证券 → true');
  ok(SECU.isSecuritiesCompany('000783', '长江证券') === true, '000783 长江证券 → true');
  ok(SECU.isSecuritiesCompany('sh600909', '') === true, 'sh600909（前缀归一）→ true');
  ok(SECU.isSecuritiesCompany('600030', '中信证券') === false, '非白名单证券 600030 中信证券 → false');
  ok(SECU.isSecuritiesCompany('688289', '圣湘生物') === false, '自选内非证券 688289 → false');
  ok(SECU.isSecuritiesCompany('600030', null) === false, '名称缺失 + 非白名单 → false');
  ok(SECU.isSecuritiesCompany('', '') === false, '空入参 → false（不抛）');
  const wl = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/watchlist.json'), 'utf8'));
  const list = Array.isArray(wl) ? wl : (wl.stocks || wl.items || []);
  const hits = list.filter(function (x) { return x && SECU.isSecuritiesCompany(String(x.symbol), x.name); }).map(function (x) { return String(x.symbol); }).sort();
  ok(hits.join(',') === '000783,600909', 'watchlist ∩ 白名单 = 600909 / 000783（实测 ' + hits.join(',') + '）');
  const src = fs.readFileSync(path.join(ROOT, 'lib/securitiesAnalysis.js'), 'utf8');
  ok(!/require\(|axios|https?:\/\/|fetch\(|fs\./.test(src), 'securitiesAnalysis.js 纯同步、无 I/O、无网络');
  const SVR = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const at = SVR.indexOf("app.get('/api/decision-snapshot/:symbol'");
  const slice = SVR.slice(at, at + 4600);
  ok(/isSecuritiesCompany/.test(slice) && /securities\s*=/.test(slice), '快照路由内做 securities 判定');
  ok(/readWatchlistFile\(\)/.test(slice), '只读本地 watchlist');
  ok(/securities detect error/.test(slice), '独立 try/catch 异常 false');
  const codePart = slice.slice(0, slice.indexOf('res.json')).split(/\r?\n/)
    .filter(function (ln) { const t = ln.trim(); return !(t.indexOf('//') === 0 || t.indexOf('*') === 0 || t.indexOf('/*') === 0); })
    .join('\n');
  ok(!/\bawait\b/.test(codePart), '判定段无 await（不调 resolveStockSectorLevels）');
  ok(/securities,\s*\n\s*ivd,\s*\n\s*schemaVersion/.test(slice), '响应体顶层含 securities 字段（其后紧邻第92条新增 ivd，再到 schemaVersion）');
  const NS = fs.readFileSync(path.join(ROOT, 'public/js/newStockDecision.js'), 'utf8');
  ok(/SNAPSHOT_READ_TIMEOUT_MS = 10000/.test(NS), '快照读超时放宽到 10s（原 3s 忙时会误判不可用）');
  ok(/if \(st === 'unknown'\) \{[\s\S]{0,400}loadSnapshot\(symbol\)\.then\(function \(s2\)/.test(NS), 'unknown 实拉回退后补读快照恢复 feed/insurance/securities');
  ok(/cache\[symbol\]\.securities = r\.securities === true/.test(NS), 'unknown 回退补读后同步内存缓存标志');
}

// ---------------------------------------------------------------- I feed-3 合同
console.log('\n[I feed-4 合同 + 旧文件兼容]');
{
  ok(FEED.FEED_SCHEMA_VERSION === 'feed-4', 'FEED_SCHEMA_VERSION = feed-4');
  ok(FEED.FEED_SCHEMA.sections.indexOf('securities') >= 0 && FEED.FEED_SCHEMA.sections.length === 6, 'SECTIONS 追加 securities（第92条起共 6 段，含 ivd）');
  ok(!!FEED.FEED_SCHEMA.fields['factors.securities.roeQuality'] && !!FEED.FEED_SCHEMA.fields['factors.securities.pbRoeMatch']
    && !!FEED.FEED_SCHEMA.fields['factors.securities.bizStructure'] && !!FEED.FEED_SCHEMA.fields['factors.securities.verdictLine'], 'FEED_SCHEMA.fields 新增 4 条证券字段');
  ok(!FEED.FEED_SCHEMA.fields['factors.securities.footNote'], '不建 footNote 字段（W5）');
  ok(Object.keys(FEED.POINT_MAP).length === 20, 'POINT_MAP 20 键（第92条起含 ivd 6 键）');
  let paths = 0;
  Object.keys(FEED.POINT_MAP).forEach(function (k) { paths += FEED.POINT_MAP[k].paths.length; });
  ok(paths === 22, 'POINT_MAP 路径 22 条');
  ok(FEED.POINT_MAP['sec.roe'].paths[0] === 'factors.securities.roeQuality'
    && FEED.POINT_MAP['sec.pb'].paths[0] === 'factors.securities.pbRoeMatch'
    && FEED.POINT_MAP['sec.struct'].paths[0] === 'factors.securities.bizStructure', 'sec.* 三键路径正确');
  ok(FEED.FEED_SCHEMA.securitiesRoeEnum.join(',') === 'solid,watch,hollow', 'securitiesRoeEnum 闭集登记');
  ok(FEED.FEED_SCHEMA.securitiesPbEnum.join(',') === 'confirm,watch,trap', 'securitiesPbEnum 闭集登记');
  ok(FEED.FEED_SCHEMA.securitiesStructEnum.join(',') === 'advance,watch,stall', 'securitiesStructEnum 闭集登记');
  ok(FEED.PROBLEM_CODES.length === 11 && Object.keys(FEED.EXPLICIT_UNMAPPED).length === 2, 'PROBLEM_CODES 11 / EXPLICIT_UNMAPPED 2 不动');

  const DIR = path.join(ROOT, 'data', 'feed', 'decision');
  const created = [];
  function writeFix(sym, obj) {
    const p = path.join(DIR, sym + '.json');
    fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
    created.push(p);
    return p;
  }
  const pad2 = function (n) { return String(n).padStart(2, '0'); };
  function dayOffset(days) {
    const d = new Date(Date.now() + 8 * 3600 * 1000 - days * 86400000);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }
  function mk(sym, factors, asOf) {
    return { symbol: sym, asOf: asOf || dayOffset(0), source: 'provider', factors: factors };
  }
  const secGood = { securities: {
    roeQuality: { verdict: 'hollow', confidence: 'mid', text: '第一关原文' },
    pbRoeMatch: { verdict: 'trap', confidence: 'mid', text: '第二关原文' },
    bizStructure: { verdict: 'watch', confidence: 'mid', text: '第三关原文' },
    verdictLine: { text: '综合判定原文', confidence: 'mid' }
  } };
  try {
    writeFix('T910001', mk('T910001', JSON.parse(JSON.stringify(secGood))));
    const r1 = FEED.decisionFeedOf('T910001');
    ok(r1.ok === true && r1.problems.length === 0 && r1.points['sec.roe'].verdict === 'hollow' && r1.points['sec.pb'].verdict === 'trap'
      && r1.points['sec.struct'].verdict === 'watch' && r1.texts['factors.securities.verdictLine'].text === '综合判定原文', 'feed-4 新节合法通过');
    writeFix('T910002', mk('T910002', { securities: { roeQuality: { verdict: 'veto', confidence: 'mid' } } }));
    const r2 = FEED.decisionFeedOf('T910002');
    ok(r2.points['sec.roe'].verdict === null && r2.problems.some(function (p) { return p.field === 'factors.securities.roeQuality' && p.code === 'enum-invalid'; }), '非法枚举 → enum-invalid（该字段失效）');
    writeFix('T910003', mk('T910003', { securities: { extraThing: { verdict: 'x', confidence: 'mid' } } }));
    const r3 = FEED.decisionFeedOf('T910003');
    ok(r3.problems.some(function (p) { return p.field === 'factors.securities.extraThing' && p.code === 'unknown-field'; }), '未登记字段 → unknown-field');
    writeFix('T910004', mk('T910004', { securities: { roeQuality: { verdict: 'hollow', confidence: 'mid', text: 'x'.repeat(1201) } } }));
    const r4 = FEED.decisionFeedOf('T910004');
    ok(r4.points['sec.roe'].verdict === 'hollow' && r4.points['sec.roe'].text === null
      && r4.problems.some(function (p) { return p.field === 'factors.securities.roeQuality.text' && p.code === 'enum-invalid'; }), 'text 超 1200 → 只丢 text，verdict 仍有效');
    writeFix('T910005', mk('T910005', JSON.parse(JSON.stringify(secGood)), dayOffset(91)));
    const r5 = FEED.decisionFeedOf('T910005');
    ok(r5.ok === true && r5.expired === true && r5.problems.some(function (p) { return p.code === 'stale-asof'; }), '超 90 天 → stale-asof / expired');
    // 旧 feed-1（无版本字段，无 insurance/securities 段）
    writeFix('T910006', mk('T910006', { valuation: { peersPE: { verdict: null, confidence: 'unavailable' } }, industry: {}, company: {} }));
    const r6 = FEED.decisionFeedOf('T910006');
    ok(r6.ok === true && r6.problems.length === 0 && r6.schemaVersion === 'feed-4', '旧 feed-1 文件仍可读（problems=0）');
    // 旧 feed-2（有 insurance 段，无 securities 段）
    writeFix('T910007', mk('T910007', { insurance: { spreadCushion: { verdict: 'safe', confidence: 'mid' } } }));
    const r7 = FEED.decisionFeedOf('T910007');
    ok(r7.ok === true && r7.problems.length === 0 && r7.points['ins.spread'].verdict === 'safe', '旧 feed-2 文件仍可读（insurance 三关照常）');
  } finally {
    created.forEach(function (p) { try { fs.unlinkSync(p); } catch (e) { /* ignore */ } });
  }
}

// ---------------------------------------------------------------- J 真实文件
console.log('\n[J 真实文件 600909 / 000783 与 00-原话码点级子串]');
{
  const SRC = fs.readFileSync(path.join(ROOT, 'dialogue/91-证券股专属标准/00-原话.md'), 'utf8');
  const blocks = [...SRC.matchAll(/```text\r?\n([\s\S]*?)```/g)].map(function (m) { return m[1].replace(/\r?\n$/, ''); });
  ok(blocks.length === 3, '00-原话 3 轮块可读');
  const [r1, r2, r3] = blocks;
  ok(blocks[0].length === 1577 && blocks[1].length === 1465 && blocks[2].length === 1392, '三轮字数 1577 / 1465 / 1392 实算一致');

  const f1 = FEED.decisionFeedOf('600909');
  ok(f1.ok === true && f1.schemaVersion === 'feed-4', '600909 ok / feed-4');
  ok(f1.points['sec.roe'].verdict === 'hollow' && f1.points['sec.pb'].verdict === 'trap' && f1.points['sec.struct'].verdict === 'watch', '600909 三关 token = hollow / trap / watch');
  const p1 = f1.problems.filter(function (p) { return p.code === 'unknown-field' || p.code === 'enum-invalid' || p.code === 'bad-json'; });
  ok(p1.length === 0, '600909 无 unknown-field / enum-invalid / bad-json（实测 ' + p1.length + '）');
  const j600 = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/feed/decision/600909.json'), 'utf8'));
  ok(j600.asOf === '2026-12-17' && j600.source === 'ai_search', '600909 asOf=2026-12-17 / source=ai_search');
  ok(Object.keys(j600.factors.securities).join(',') === 'roeQuality,pbRoeMatch,bizStructure,verdictLine', '600909 只有 4 字段（不建 footNote）');
  const t600 = ['roeQuality', 'pbRoeMatch', 'bizStructure'].map(function (k) { return j600.factors.securities[k].text; }).concat([j600.factors.securities.verdictLine.text]);
  ok(t600.every(function (t) { return r2.indexOf(t) >= 0; }), '600909 四段供料与第 2 轮原话码点级子串一致（含不可见字符零删改）');
  const inv600 = t600.join('').match(/\u200C|\uFFFC/g) || [];
  ok(inv600.length === 14, '600909 供料内不可见字符 14 个（U+200C×7 + U+FFFC×7）原样保留');

  const f2 = FEED.decisionFeedOf('000783');
  ok(f2.ok === true && f2.schemaVersion === 'feed-4', '000783 ok / feed-4');
  ok(f2.points['sec.roe'].verdict === 'watch' && f2.points['sec.pb'].verdict === 'watch' && f2.points['sec.struct'].verdict === 'watch', '000783 三关 token = watch / watch / watch');
  const p2 = f2.problems.filter(function (p) { return p.code === 'unknown-field' || p.code === 'enum-invalid' || p.code === 'bad-json'; });
  ok(p2.length === 0, '000783 无 unknown-field / enum-invalid / bad-json（实测 ' + p2.length + '）');
  const j783 = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/feed/decision/000783.json'), 'utf8'));
  ok(j783.asOf === '2026-12-17' && j783.source === 'ai_search', '000783 asOf=2026-12-17 / source=ai_search');
  ok(Object.keys(j783.factors.securities).join(',') === 'roeQuality,pbRoeMatch,bizStructure,verdictLine', '000783 只有 4 字段（不建 footNote）');
  const t783 = ['roeQuality', 'pbRoeMatch', 'bizStructure'].map(function (k) { return j783.factors.securities[k].text; }).concat([j783.factors.securities.verdictLine.text]);
  ok(t783.every(function (t) { return r3.indexOf(t) >= 0; }), '000783 四段供料与第 3 轮原话码点级子串一致（含不可见字符零删改）');
  const inv783 = t783.join('').match(/\u200C|\uFFFC/g) || [];
  ok(inv783.length === 14, '000783 供料内不可见字符 14 个（U+200C×7 + U+FFFC×7）原样保留');

  ok(r1.indexOf(G2.SECURITIES_STD_TEMPLATES.roe) >= 0 && r1.indexOf(G2.SECURITIES_STD_TEMPLATES.pb) >= 0
    && r1.indexOf(G2.SECURITIES_STD_TEMPLATES.struct) >= 0 && r1.indexOf(G2.SECURITIES_SUMMARY_TEXT) >= 0, '三关条文模板与静态摘要均为第 1 轮原话码点级子串');
  ok(G2.SECURITIES_STD_TEMPLATES.struct.indexOf('α') >= 0, 'α 原字符保留（未写成 alpha）');
  ok(G2.SECURITIES_VETO_TEXT !== '第一关否决：利差安全垫为负且无负债成本下行路径（P/EV 再低亦不构成买入理由）', '证券否决文案独立（不复用保险文案）');
}

// ---------------------------------------------------------------- K 页面渲染
console.log('\n[K 页面渲染：600909 / 000783 证券七标准 + 688289 五标准双锚]');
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
  global.StockDecisionG2 = G2;
  global.StockDecisionRules = require(path.join(ROOT, 'public/js/stockDecisionRules.js'));
  global.document = {
    getElementById: function (id) { return registry.get(id) || null; },
    createElement: function (tag) { return El(tag); }
  };
  const panel = El('div'); panel.id = 'tab-overview';
  panel.appendChild(El('div'));
  registry.set('tab-overview', panel);

  const FEED600 = FEED.decisionFeedOf('600909');
  const FEED783 = FEED.decisionFeedOf('000783');
  const DEEP = { status: 'done', sections: { conclusion: { overallRating: '合理', fairValueRange: [10, 12], fairValueCenter: 11, currentPrice: 11 } } };
  const ANA = { quote: { price: 11, name: '证券股' }, fundamental: { score: 72, rating: 'B', overall: '中性' }, timestamp: '2026-12-17 15:20' };
  const PA = { data: { longTerm: { verdict: '震荡' } }, shortTerm: { resistances: [] }, singleRange: null };
  const PROS = { ok: true, success: true, verdict: { tone: 'neutral', headline: '中性' }, drivers: ['经纪佣金'], falsify: [], evidence: [] };
  global.fetch = function (url, opts) {
    return new Promise(function (resolve) {
      setTimeout(function () {
        const u = String(url);
        const method = (opts && opts.method) || 'GET';
        let j = null;
        if (u.indexOf('/api/decision-snapshot/') >= 0) {
          if (method === 'POST') { j = (u.indexOf('/regenerate') >= 0) ? { success: true, accepted: true } : { success: true }; }
          else {
            const is600 = /600909/.test(u);
            const is783 = /000783/.test(u);
            j = {
              success: true, snapshot: null, stale: true, reasons: ['no-snapshot'],
              insurance: false,
              securities: (is600 || is783),
              feed: is600 ? FEED600 : (is783 ? FEED783 : null)
            };
          }
        } else if (u.indexOf('/api/industry-prosperity/') >= 0) j = PROS;
        else if (u.indexOf('/api/long-term-judgment/') >= 0) j = { judgment: { verdict: '看多' } };
        else if (u.indexOf('/api/deep-analysis/') >= 0) j = DEEP;
        else if (u.indexOf('/api/sameday-judgment/') >= 0) j = { judgment: { verdict: '看涨', score: 66 } };
        else if (u.indexOf('/api/analysis/') >= 0) j = ANA;
        else if (u.indexOf('/api/price-action/') >= 0) j = PA;
        else if (u.indexOf('/api/industry-analysis/') >= 0) j = { industry: { induName: '证券Ⅱ' } };
        resolve({ ok: j != null, json: function () { return Promise.resolve(j); } });
      }, 20);
    });
  };
  require(path.join(ROOT, 'public/js/stockDecisionRules.js'));
  require(path.join(ROOT, 'public/js/stockDecisionG2.js'));
  require(path.join(ROOT, 'public/js/newStockDecision.js'));

  (async function () {
    window.renderStockDecision('600909');
    await new Promise(function (r) { setTimeout(r, 900); });
    const html = document.getElementById('sdRoot').innerHTML;
    ok(/七标准逐条核对/.test(html), '600909 标题＝七标准逐条核对');
    ok(!/五标准逐条核对/.test(html), '600909 不出现「五标准逐条核对」');
    ok(!/sd-g2-label">长期走势/.test(html), '600909 无「长期走势」项');
    ok((html.match(/data-no="/g) || []).length === 8, '600909 八项折叠（7 项 + 锚点），实测 ' + (html.match(/data-no="/g) || []).length);
    ok(/口径 20261215-g/.test(html), '600909 口径角标 20261215-g');
    ok(/判定口径（G2，代码级）：证券股 7 项各 ±1 分/.test(html), '口径长行走证券第三套文本');
    ok(/三关全不可判时不出档位（落「观察」）/.test(html), '口径长行含 Q6 说明句');
    ok(/并存，两者可能给出不同方向，非同义重复/.test(html), '口径长行披露 ④估值 与 ②PB-ROE 并存、可能不同向');
    ok(/得分 -1 \/ \+7/.test(html), '600909 脚注：得分 -1 / +7（三关 −2 + 基本面 +1，实测 ' + (html.match(/得分 ([+\-]?\d+) \/ \+7/) || [])[1] + '）');
    ok(/可判 7\/共 7/.test(html), '600909 可判 7/共 7');
    ok(/不建议买入/.test(html), '600909 结论＝不建议买入（闸门覆盖）');
    ok(/第一关否决：ROE 含金量不通过/.test(html), '600909 否决行用证券文案（不复用保险文案）');
    ok(!/第一关否决：利差安全垫为负/.test(html), '600909 不出现保险否决文案');
    ok(/sd-g2-ptv sd-g2-pt-feedscore/.test(html), '600909 三关用中性「供料」样式');
    ok(/供料 -1/.test(html) && /供料 0/.test(html), '600909 三关点值渲染为「供料 ±1/0」');
    ok(/外部供料 · 未经本系统核验/.test(html), '600909 三关标注「未经本系统核验」');
    ok(/标准释义：第一关：ROE 的可持续性——拆解/.test(html), '600909 展开区含第一关标准释义（模板条文）');
    ok(/α 的来源/.test(html), '600909 展开区含第三关标准释义（α 原字符）');
    ok(/第一关：ROE含金量——不通过/.test(html), '600909 展开区含第一关供料原文（逐字）');
    ok(/综合判定（外部供料原文）/.test(html), '600909 有三关之后「综合判定（外部供料原文）」块');
    ok(/华安综合判定：不满足买入确认条件。/.test(html), '600909 综合判定块含原文首句');
    ok(/证券股判定摘要/.test(html) && /最典型的误判/.test(html), '600909 口径折叠内落静态摘要表 + 最典型误判段');

    window.renderStockDecision('000783');
    await new Promise(function (r) { setTimeout(r, 900); });
    const html2 = document.getElementById('sdRoot').innerHTML;
    ok(/七标准逐条核对/.test(html2), '000783 标题＝七标准逐条核对');
    ok((html2.match(/data-no="/g) || []).length === 8, '000783 八项折叠，实测 ' + (html2.match(/data-no="/g) || []).length);
    ok(/得分 \+1 \/ \+7/.test(html2), '000783 脚注：得分 +1 / +7（全 watch + 基本面 +1）');
    ok(/可判 7\/共 7/.test(html2), '000783 可判 7/共 7');
    ok(/审慎买入/.test(html2), '000783 结论＝审慎买入（档位按 7 项和）');
    ok(!/class="sd-g2-veto"/.test(html2), '000783 不渲染否决行');
    ok(/长江综合判定：处于“有条件观察”，尚未进入买入确认。/.test(html2), '000783 综合判定块含原文首句');

    window.renderStockDecision('688289');
    await new Promise(function (r) { setTimeout(r, 900); });
    const html3 = document.getElementById('sdRoot').innerHTML;
    ok(/五标准逐条核对/.test(html3), '688289 仍「五标准逐条核对」');
    ok((html3.match(/data-no="/g) || []).length === 6, '688289 六项折叠（5 项 + 锚点），实测 ' + (html3.match(/data-no="/g) || []).length);
    ok(/得分 [+\-]?\d+ \/ 5/.test(html3), '688289 脚注仍 / 5');
    ok(!/七标准逐条核对/.test(html3) && !/sd-g2-ptv sd-g2-pt-feedscore/.test(html3), '688289 无证券/保险分支残留');
    ok(/正面 \+1 分、中性 0 分、负面 -1 分/.test(html3), '688289 口径长行文本未变');
    ok(!/证券股判定摘要/.test(html3), '688289 不出现证券摘要静态文案');

    groupL();
    const pass = results.filter(function (r) { return r.pass; }).length;
    console.log('\n=== 汇总：通过 ' + pass + '/' + results.length + ' ===');
    if (pass !== results.length) process.exitCode = 1;
  })().catch(function (e) {
    console.log('[K ERROR]', (e && e.stack) || e);
    process.exitCode = 1;
  });
}

// ---------------------------------------------------------------- L 六处开关源码断言
function groupL() {
  console.log('\n[L 六处分支开关源码断言]');
  const SRC = fs.readFileSync(path.join(ROOT, 'public/js/stockDecisionG2.js'), 'utf8');
  // 1 noFor
  const noForIdx = SRC.indexOf('function noFor(n)');
  const noForSlice = SRC.slice(noForIdx, noForIdx + 200);
  ok(/if \(!isIns && !isSec && !isIvd\) return n;/.test(noForSlice), 'L1 noFor 条件含 !isIns && !isSec && !isIvd（三表隔离，r92 同步）');
  // 2 :804 ⑤ 整块
  ok(/if \(!isIns && !isSec && !isIvd\) \{\s*\n\s*var lPoints = \[\];/.test(SRC), 'L2 第 ⑤ 项整块同条件 !isIns && !isSec && !isIvd（r92 同步）');
  // 3 capText 读 g.scoreMax
  const capIdx = SRC.indexOf('var capText =');
  const capSlice = SRC.slice(capIdx, capIdx + 320);
  ok(/\(g\.insurance === true \|\| g\.securities === true\)/.test(capSlice) && /g\.scoreMax/.test(capSlice) && !/g\.insurance === true \? \('\+'/.test(capSlice), 'L3 capText 改读 g.scoreMax（消硬编码）');
  // 4 标题四分支
  ok(/var title = \(g\.ivd === true\) \? '十标准逐条核对' : \(\(g\.insurance === true \|\| g\.securities === true\) \? '七标准逐条核对' : '五标准逐条核对'\);/.test(SRC), 'L4 标题四分支（IVD → 十标准；保险/证券 → 七标准；其余五标准）');
  // 5 / 6 vetoLine 按分支取文案
  ok(/function vetoTextOf\(g\) \{\s*\n\s*return \(g && g\.insurance === true\) \? INSURANCE_VETO_TEXT : SECURITIES_VETO_TEXT;/.test(SRC), 'vetoTextOf 按分支取 INSURANCE_VETO_TEXT / SECURITIES_VETO_TEXT');
  const vIdx = SRC.indexOf('function buildVerdictBlock(input)');
  const vSlice = SRC.slice(vIdx, SRC.indexOf('function vetoTextOf', vIdx));
  ok(/vetoTextOf\(g\)/.test(vSlice) && !/INSURANCE_VETO_TEXT/.test(vSlice), 'L6 buildVerdictBlock 否决行走 vetoTextOf（不硬取保险文案）');
  const cIdx = SRC.indexOf('function buildChecklistHtml(input)');
  const cSlice = SRC.slice(cIdx, cIdx + 3200);
  ok(/vetoTextOf\(g\)/.test(cSlice) && !/INSURANCE_VETO_TEXT/.test(cSlice), 'L5 buildChecklistHtml vetoLine 走 vetoTextOf（不硬取保险文案）');
  // gateVeto 扩展 + Q6 位置
  ok(/\(isIns && insSpreadToken === 'veto'\) \|\| \(isSec && secRoeToken === 'hollow'\)/.test(SRC), 'gateVeto 扩展 (isIns&&spread===veto)||(isSec&&roe===hollow)');
  const vStart = SRC.indexOf('var verdictText;');
  const vEnd = SRC.indexOf('if (gateVeto)', vStart);
  const verdictSlice = SRC.slice(vStart, vEnd);
  ok(verdictSlice.indexOf('secCoreMissing') >= 0 && verdictSlice.indexOf('tierOfScore') > 0 && verdictSlice.indexOf('secCoreMissing') < verdictSlice.indexOf('tierOfScore'), 'Q6 短路位于 tierOfScore 之前');
  ok(/coreMissing: isSec \? secCoreMissing : undefined/.test(SRC), '返回体 coreMissing 仅证券分支出现');
  ok(/securities: isSec \? true : undefined/.test(SRC) && /securitiesTexts: isSec \? \{/.test(SRC), '返回体 securities / securitiesTexts 仅证券分支出现');
}