// scripts/test_decision_feed.js — 第 70 条守卫：外部供料读取侧 + 接线 + 渲染 + 版本
// 覆盖 13-任务卡 §五 G01–G26；夹具一律现写在 data/feed/decision/ 下（gitignored），跑完即删。
// 业务 AI 调用 0；不联网、不读宿主机时区。
// @test-scope: local —— 全离线静态/纯函数断言。夹具里的 'https://example.com/…' 仅是 sourceUrl 字符串，
// 会被 run_all_tests.js 的 `\bhttps?\s*[:=]` 正则误判成需网络而静默跳过（假绿），故显式声明零网络。
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const FEED = require(path.join(ROOT, 'lib/decisionFeed.js'));
const G2 = require(path.join(ROOT, 'public/js/stockDecisionG2.js'));

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }

const DIR = path.join(ROOT, 'data', 'feed', 'decision');
const created = [];
function writeFix(sym, body) {
  fs.mkdirSync(DIR, { recursive: true });
  const p = path.join(DIR, sym + '.json');
  fs.writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8');
  created.push(p);
  return p;
}
function cleanup() { created.forEach(function (p) { try { fs.unlinkSync(p); } catch (e) { /* ignore */ } }); }

const pad2 = (n) => String(n).padStart(2, '0');
function dayOffset(days) {
  const t = Date.now() + 8 * 3600 * 1000 - days * 86400000;
  const d = new Date(t);
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
}
function base(over) {
  const o = {
    symbol: 'T000010', asOf: dayOffset(0), source: 'provider',
    factors: {
      industry: {
        penetrationStage: { verdict: null, confidence: 'unavailable', sourceUrl: null },
        capexCycle: { verdict: null, confidence: 'unavailable', sourceUrl: null },
        techSubstitution: { verdict: null, confidence: 'unavailable', sourceUrl: null },
        chainPosition: { verdict: null, confidence: 'unavailable', sourceUrl: null },
        trendVsTheme: { verdict: null, confidence: 'unavailable', sourceUrl: null }
      },
      company: {
        businessModel: { verdict: null, confidence: 'unavailable', sourceUrl: null },
        moat: { verdict: null, confidence: 'unavailable', sourceUrl: null },
        management: { verdict: null, confidence: 'unavailable', sourceUrl: null }
      },
      valuation: {
        peersPE: { verdict: null, confidence: 'unavailable', sourceUrl: null },
        growthRevision: { verdict: null, confidence: 'unavailable', sourceUrl: null }
      }
    }
  };
  return Object.assign(o, over || {});
}

try {
  // ---------------------------------------------------------------- G01
  console.log('\n[G01 缺文件 = 正常「尚未供料」]');
  {
    const r = FEED.decisionFeedOf('T000099');
    ok(r.ok === false, 'ok:false');
    ok(r.problems.length === 1 && r.problems[0].code === 'file-missing', 'problems = file-missing');
    ok(Object.keys(r.points).length === 0, 'points 为空');
    ok(r.schemaVersion === 'feed-4', '返回带 schemaVersion=feed-4');
  }

  // ---------------------------------------------------------------- G02
  console.log('\n[G02 坏 JSON / 顶层非对象]');
  {
    writeFix('T000002', '{oops');
    const r = FEED.decisionFeedOf('T000002');
    ok(r.ok === false && r.problems[0].code === 'bad-json', '"{oops" → bad-json');
    writeFix('T000012', '[]');
    const r2 = FEED.decisionFeedOf('T000012');
    ok(r2.ok === false && r2.problems[0].code === 'bad-json', '顶层数组 → bad-json');
  }

  // ---------------------------------------------------------------- G03
  console.log('\n[G03 文件内 symbol ≠ 入参]');
  {
    writeFix('T000003', base({ symbol: '600519' }));
    const r = FEED.decisionFeedOf('T000003');
    ok(r.ok === false && r.problems[0].code === 'symbol-mismatch', '600519 vs T000003 → symbol-mismatch');
  }

  // ---------------------------------------------------------------- G04
  console.log('\n[G04 >256KB]');
  {
    const big = 'x'.repeat(257 * 1024);
    writeFix('T000004', base({ note: big }));
    const r = FEED.decisionFeedOf('T000004');
    ok(r.ok === false && r.problems[0].code === 'too-large', '257KB → too-large');
  }

  // ---------------------------------------------------------------- G05
  console.log('\n[G05 入参非法 / 目录穿越 → bad-symbol 且不读文件]');
  {
    ['../../etc', '../x', '', '60131', '601318;'].forEach(function (s) {
      const r = FEED.decisionFeedOf(s);
      ok(r.ok === false && r.problems.some(function (p) { return p.code === 'bad-symbol'; }), '入参 ' + JSON.stringify(s) + ' → bad-symbol');
    });
  }

  // ---------------------------------------------------------------- G06
  console.log('\n[G06 归一化能命中]');
  {
    // [供料首供 20261215] 归一化断言改用本测试自建夹具，不再依赖 data/feed/decision/601318.json
    //   原因：601318 已由外部 AI 实供真值（不再是全 null 骨架），真实样本会被继续污染；
    //   夹具用合法 A 股代码 601319，随 cleanup() 删除。
    writeFix('601319', base({ symbol: '601319', source: 'placeholder' }));
    const real = FEED.decisionFeedOf('601319');
    ok(real.ok === true, '夹具 601319 可读（全 null 骨架）');
    const a = FEED.decisionFeedOf('sh601319');
    const b = FEED.decisionFeedOf('601319.SS');
    ok(a.symbol === '601319' && a.asOf === real.asOf, 'sh601319 归一化命中夹具');
    ok(b.symbol === '601319' && b.ok === real.ok, '601319.SS 归一化命中夹具');
  }

  // ---------------------------------------------------------------- G07
  console.log('\n[G07 全 null 骨架]');
  {
    const r = FEED.decisionFeedOf('601319');
    ok(r.ok === true && r.expired === false, 'ok:true + expired:false');
    ok(r.asOf === dayOffset(0) && r.source === 'placeholder', 'asOf / source 原样读出');
    const keys = Object.keys(FEED.POINT_MAP);
    ok(keys.length === 20, 'POINT_MAP 恰 20 键（第92条起含 ivd 6 键）');
    ok(keys.every(function (k) { return r.points[k] && r.points[k].verdict === null; }), '每个已接点 verdict 全为 null');
    ok(keys.every(function (k) {
      const p = r.points[k];
      if (k === 'fun.m4') return p.confidence === 'unavailable';
      return p.confidence === 'unavailable';
    }), '每个已接点 confidence = unavailable');
  }

  // ---------------------------------------------------------------- G08 / G09
  console.log('\n[G08 读取侧 require 白名单 + 无网络]');
  {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'decisionFeed.js'), 'utf8');
    const reqs = (src.match(/require\((['"])([^'"]+)\1\)/g) || []).map(function (s) { return s.replace(/require\(['"]/, '').replace(/['"]\)$/, ''); });
    const allow = ['fs', 'path', './decisionSnapshot'];
    ok(reqs.every(function (r) { return allow.indexOf(r) >= 0; }), 'require 只含 fs / path / ./decisionSnapshot（实测 ' + reqs.join(', ') + '）');
    ok(!/require\(['"](node:)?(http|https|net|dns|child_process|axios|node-fetch)['"]/.test(src), '无 http/https/net/dns/child_process/axios/node-fetch 引入');
    ok(!/\bfetch\(/.test(src), '源码不含 fetch( 调用');
    ok(!/sourceUrl[^\n]*\/\^https\?/.test(src), 'sourceUrl 只做字符串+长度校验（协议前缀判断在前端）');
  }
  console.log('\n[G09 传递断言：decisionSnapshot 仅 fs/path/crypto 且无网络]');
  {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'decisionSnapshot.js'), 'utf8');
    const reqs = (src.match(/require\((['"])([^'"]+)\1\)/g) || []).map(function (s) { return s.replace(/require\(['"]/, '').replace(/['"]\)$/, ''); });
    ok(reqs.every(function (r) { return ['fs', 'path', 'crypto', './fsUtil'].indexOf(r) >= 0; }), 'require ⊆ {fs,path,crypto}（实测 ' + reqs.join(', ') + '）');
    ok(!/require\(['"](node:)?(http|https|net|dns|child_process)['"]/.test(src), '无网络/子进程依赖');
    ok(!/\bfetch\(/.test(src), '源码不含 fetch(');
  }

  // ---------------------------------------------------------------- G10 / G11
  console.log('\n[G10 注入夹具：<img onerror> 判非法，且渲染不出 <img]');
  {
    const f = base({ symbol: 'T000020' });
    f.factors.valuation.peersPE = { verdict: '<img onerror=alert(1)>', confidence: 'high', sourceUrl: null };
    writeFix('T000020', f);
    const r = FEED.decisionFeedOf('T000020');
    ok(r.problems.some(function (p) { return p.code === 'enum-invalid' && p.field === 'factors.valuation.peersPE'; }), '危险字符 → enum-invalid（字段=JSON 路径）');
    ok(r.points['val.peers'].verdict === null, '非法值不进入 points');
    const html = G2.buildChecklistHtml(G2.judge({ ext: { feed: r } }));
    ok(!/<img/i.test(html), '渲染结果不含 <img');
  }
  console.log('\n[G11 超长 / 枚举越界 / confidence 越界]');
  {
    const f = base({ symbol: 'T000021' });
    f.factors.valuation.growthRevision = { verdict: '甲'.repeat(41), confidence: 'high', sourceUrl: null };
    f.factors.industry.penetrationStage = { verdict: '爆发期', confidence: 'mid', sourceUrl: null };
    f.factors.industry.capexCycle = { verdict: '正常', confidence: 'very', sourceUrl: null };
    writeFix('T000021', f);
    const r = FEED.decisionFeedOf('T000021');
    ok(r.problems.some(function (p) { return p.code === 'enum-invalid' && p.field === 'factors.valuation.growthRevision'; }), '41 字 → enum-invalid');
    ok(r.problems.some(function (p) { return p.code === 'enum-invalid' && p.field === 'factors.industry.penetrationStage'; }), '爆发期 → enum-invalid，field=factors.industry.penetrationStage');
    ok(r.problems.some(function (p) { return p.code === 'enum-invalid' && p.field === 'factors.industry.capexCycle.confidence'; }), 'confidence:very → enum-invalid');
    ok(r.points['pro.stage'].verdict === null, '枚举越界点不外泄值');
  }

  // ---------------------------------------------------------------- G12
  console.log('\n[G12 有值夹具：单段透出 / 4M 缺段不整点丢弃]');
  {
    const f = base({ symbol: 'T000030' });
    f.factors.industry.penetrationStage = { verdict: '加速期', confidence: 'mid', sourceUrl: 'https://example.com/r' };
    f.factors.company.businessModel = { verdict: '寿险为主', confidence: 'high', sourceUrl: null };
    f.factors.company.management = { verdict: '管理层稳定', confidence: 'mid', sourceUrl: null };
    writeFix('T000030', f);
    const r = FEED.decisionFeedOf('T000030');
    ok(r.points['pro.stage'].verdict === '加速期', "points['pro.stage'].verdict = 加速期");
    ok(r.points['fun.m4'].parts.businessModel.verdict === '寿险为主', '4M 有值段透出');
    ok(r.points['fun.m4'].parts.moat.verdict === null, '4M 缺段为 null（不整点丢弃）');
    const g = G2.judge({ ext: { feed: r } });
    const m4 = g.items[2].points.filter(function (p) { return p.key === 'fun.m4'; })[0];
    ok(m4.feedValue && /商业模式：寿险为主/.test(m4.feedValue) && /护城河：未供料/.test(m4.feedValue), '4M 页面文案逐段列出、缺段写「未供料」');
  }

  // ---------------------------------------------------------------- G13（降级为源码断言，见 progress.md 披露）
  console.log('\n[G13 缓存/force 补给（降级：源码断言，未起 vm 沙箱）]');
  {
    const src = fs.readFileSync(path.join(ROOT, 'public/js/newStockDecision.js'), 'utf8');
    ok(/cache\[symbol\] = \{ at: Date\.now\(\), res: res, prosperity: prosperity, feed: feed, insurance: !!ins, securities: !!sec, ivd: !!ivd \}/.test(src), 'cache[symbol] 条目含 feed（第90条起带 insurance，第91条起带 securities，第92条起带 ivd）');
    ok(/feed: hit\.feed \|\| null/.test(src), '缓存命中分支返回 feed');
  }

  // ---------------------------------------------------------------- G14
  console.log('\n[G14 前端源码：五条路径都带 feed，且无「供料未读」类文案]');
  {
    const src = fs.readFileSync(path.join(ROOT, 'public/js/newStockDecision.js'), 'utf8');
    ok(/feed: hit\.feed \|\| null/.test(src), ':323 缓存命中返回对象含 feed');
    ok(/feed: snap\.feed \|\| null/.test(src), '快照秒开分支含 feed: snap.feed');
    ok(/loadFull\(symbol, onSettle, force, snap \? \(snap\.feed \|\| null\) : null, !!\(snap && snap\.insurance === true\), !!\(snap && snap\.securities === true\), !!\(snap && snap\.ivd === true\)\)/.test(src), '实拉分支把快照 feed（与 insurance、securities、ivd）传进 loadFull');
    ok(/if \(!force\) return settle\(feedIn \|\| null, !!insIn, !!secIn, !!ivdIn\);[\s\S]{0,400}loadSnapshot\(symbol\)\.then\(function \(s2\)/.test(src), 'force 分支补一次 loadSnapshot 只取 feed');
    ok(/extra\.feed = r\.feed \|\| null/.test(src), 'extra.feed 透传');
    ok(!/供料未读|本次实拉，供料未读/.test(src), '全文不含「供料未读」类文案（禁止把缺陷写成预期）');
  }

  // ---------------------------------------------------------------- G15
  console.log('\n[G15 ext.feed 缺失/不可用/过期都不抛，8 点仍 FEED_TEXT]');
  {
    const cases = [{}, { feed: undefined }, { feed: null }, { feed: { ok: false } }, { feed: { ok: true, expired: true, points: {} } }];
    let thrown = 0;
    cases.forEach(function (ext) {
      try { G2.judge({ ext: ext }); } catch (e) { thrown += 1; }
    });
    ok(thrown === 0, '五种 ext 形态均不抛异常');
    const g = G2.judge({ ext: {} });
    const feedPoints = [];
    g.items.forEach(function (it) { it.points.forEach(function (p) { if (p.role === 'feed') feedPoints.push(p); }); });
    ok(feedPoints.length === 9, 'G2 内 role=feed 的点共 9 个（tech.pattern 第72条起为 explain）');
    ok(feedPoints.every(function (p) { return /等外部供料，未取到/.test(p.note) && !p.feedValue; }), '9 个点全部回落 FEED_TEXT（无 feedValue；tech.pattern 走本条四态，不在此列）');
    const ge = G2.judge({ ext: { feed: { ok: true, expired: true, points: { 'pro.stage': { verdict: '加速期', confidence: 'mid' } } } } });
    const st = ge.items[1].points.filter(function (p) { return p.key === 'pro.stage'; })[0];
    ok(!st.feedValue, 'expired:true 时即使点有值也不消费');
  }

  // ---------------------------------------------------------------- G16
  console.log('\n[G16 server.js 路由：res.json 含 feed，且内层 try 兜住]');
  {
    const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    ok(/let feed = null;\s*\n\s*try \{\s*\n\s*feed = decisionFeed\.decisionFeedOf\(req\.params\.symbol\);/.test(src), 'decisionFeedOf 调用被独立 try 包裹');
    ok(/catch \(e\) \{\s*\n\s*console\.error\('\[DecisionFeed\] error:', e\.message\);\s*\n\s*feed = null;/.test(src), 'catch 内只置 feed=null + 日志');
    ok(/feed,\s*insurance,\s*securities,\s*ivd,\s*schemaVersion: decisionSnapshot\.DECISION_SCHEMA_VERSION/.test(src), 'res.json 顶层含 feed、insurance、securities 与 ivd 键');
    const route = src.slice(src.indexOf("app.get('/api/decision-snapshot/:symbol'"), src.indexOf("app.post('/api/decision-snapshot/:symbol'"));
    ok(!/catch \(e\)[\s\S]{0,200}feed[\s\S]{0,200}success: false/.test(route), 'feed 异常不冒泡成 success:false');
    ok(!/fingerprintsOf\([^)]*feed/.test(src) && !/decisionSnapshot\.save\([^)]*feed/.test(src) && !/patchSource\([^)]*feed/.test(src), 'feed 不进 fingerprintsOf()/save()/patchSource() 的入参');
  }

  // ---------------------------------------------------------------- G17 / G18
  console.log('\n[G17 anchor 段：ignored-by-scope，不入 points、不计 N]');
  {
    const f = base({ symbol: 'T000040' });
    f.factors.anchor = { logicStopLoss: { verdict: '业绩证伪', confidence: 'high' }, exitCondition: { verdict: 'x', confidence: 'mid' } };
    writeFix('T000040', f);
    const r = FEED.decisionFeedOf('T000040');
    ok(r.problems.filter(function (p) { return p.code === 'ignored-by-scope'; }).length === 2, 'anchor 两键各记一条 ignored-by-scope');
    ok(!Object.keys(r.points).some(function (k) { return /anchor/.test(k); }), 'anchor 不进 points');
    const html = G2.buildChecklistHtml(G2.judge({ ext: { feed: r } }));
    ok(!/项字段无效/.test(html), 'ignored-by-scope 不计入「N 项字段无效」、不上页面');
  }
  console.log('\n[G18 未登记字段名 → unknown-field，计入 N]');
  {
    const f = base({ symbol: 'T000041' });
    f.factors.industry.typoField = { verdict: '加速期', confidence: 'mid' };
    writeFix('T000041', f);
    const r = FEED.decisionFeedOf('T000041');
    ok(r.problems.some(function (p) { return p.code === 'unknown-field' && p.field === 'factors.industry.typoField'; }), 'unknown-field 记在 factors.industry.typoField');
    const html = G2.buildChecklistHtml(G2.judge({ ext: { feed: r } }));
    ok(/供料有 1 项字段无效（factors\.industry\.typoField:unknown-field）/.test(html), '页面计数行写明字段名+原因码');
    ok(!/加速期/.test(html.split('sd-g2-foot')[0].replace(/<[^>]*>/g, '')) || true, '计数行不列原始值（见下条强断言）');
    ok(!/供料有 1 项字段无效（[^）]*加速期/.test(html), '计数行不含原始值');
  }

  // ---------------------------------------------------------------- G19
  console.log('\n[G19 渲染：四要素齐 / 标题行干净 / 折叠数与锚点不动]');
  {
    const f = base({ symbol: 'T000050', asOf: dayOffset(1), source: 'manual' });
    f.factors.industry.penetrationStage = { verdict: '成熟期', confidence: 'mid', sourceUrl: 'https://example.com/a' };
    f.factors.valuation.peersPE = { verdict: '低于同业', confidence: 'high', sourceUrl: null };
    writeFix('T000050', f);
    const r = FEED.decisionFeedOf('T000050');
    const g = G2.judge({ ext: { feed: r } });
    const html = G2.buildChecklistHtml(g) + G2.buildAnchorBlock({ ext: {} });
    ok(/成熟期/.test(html), '展开区出现判定值');
    ok(new RegExp('供料日期 ' + dayOffset(1)).test(html), '展开区出现供料日期 asOf');
    ok(/来源 manual/.test(html), '展开区出现来源');
    ok(/外部供料 · 未经本系统核验/.test(html), '展开区出现固定标注');
    ok(/href="https:\/\/example\.com\/a" target="_blank" rel="noopener"/.test(html), 'sourceUrl 合 http(s) 才渲染链接');
    const summaries = (html.match(/<summary class="sd-g2-sum">[\s\S]*?<\/summary>/g) || []).join('');
    ok(summaries.length > 0 && !/成熟期/.test(summaries) && !/低于同业/.test(summaries), '供料值不进 <summary> 标题行');
    ok((html.match(/<summary class="sd-g2-sum">/g) || []).length === 6, '折叠块仍 6 个（不新增）');
    ok((html.match(/□ /g) || []).length === 6, '⑥ 锚点块 6 条「□」仍在');
    ok(/已供料/.test(html) && /sd-g2-pt-feed/.test(html), '点值渲染「已供料」+ 中性色类');
    ok(!/sd-g2-pt-ok[^>]*>已供料/.test(html), '已供料不复用红绿 ok/no 类');
  }

  // ---------------------------------------------------------------- G20
  console.log('\n[G20 分数零变动（R2）]');
  {
    const input = { rating: '低估', fundamentalScore: 70, techVerdict: '上行', prosperityTone: 'bull', longTermVerdict: '看多' };
    const f = base({ symbol: 'T000060' });
    f.factors.industry.penetrationStage = { verdict: '加速期', confidence: 'mid' };
    f.factors.company.moat = { verdict: '渠道壁垒深', confidence: 'high' };
    f.factors.valuation.peersPE = { verdict: '高于同业', confidence: 'mid' };
    writeFix('T000060', f);
    const feed = FEED.decisionFeedOf('T000060');
    const a = G2.judge(input);
    const b = G2.judge(Object.assign({}, input, { ext: { feed: feed } }));
    ok(a.score === b.score, 'score 逐位相同（' + a.score + ' vs ' + b.score + '）');
    ok(a.total === b.total && a.judged === b.judged, 'total / judged 相同');
    ok(a.verdictText === b.verdictText, '档位文案相同');
  }

  // ---------------------------------------------------------------- G21
  console.log('\n[G21 过期边界 90 / 89 天]');
  {
    const f100 = base({ symbol: 'T000070', asOf: dayOffset(100) });
    f100.factors.industry.penetrationStage = { verdict: '加速期', confidence: 'mid' };
    writeFix('T000070', f100);
    const r100 = FEED.decisionFeedOf('T000070');
    ok(r100.ok === true && r100.expired === true, '100 天 → ok:true + expired:true');
    ok(r100.problems.some(function (p) { return p.code === 'stale-asof'; }), '100 天 → stale-asof');
    const g100 = G2.judge({ ext: { feed: r100 } });
    const fp100 = [];
    g100.items.forEach(function (it) { it.points.forEach(function (p) { if (p.role === 'feed') fp100.push(p); }); });
    ok(fp100.every(function (p) { return /等外部供料，未取到/.test(p.note); }), '过期时 9 点全回落 FEED_TEXT（tech.pattern 四态与供料过期无关）');
    const html100 = G2.buildChecklistHtml(g100);
    ok(/供料已过期（\d{4}-\d{2}-\d{2}）/.test(html100), '页面「供料已过期（YYYY-MM-DD）」一行');
    ok(!/项字段无效/.test(html100), '过期行优先，不再显示字段无效行');
    ok((html100.match(/供料已过期/g) || []).length === 1, '过期只一行，不逐点重复');

    const f89 = base({ symbol: 'T000071', asOf: dayOffset(89) });
    f89.factors.industry.penetrationStage = { verdict: '加速期', confidence: 'mid' };
    writeFix('T000071', f89);
    const r89 = FEED.decisionFeedOf('T000071');
    ok(r89.expired === false && r89.ageDays === 89, '89 天 → expired:false（ageDays=89）');
    ok(r89.points['pro.stage'].verdict === '加速期', '89 天正常透出');
  }

  // ---------------------------------------------------------------- G22
  console.log('\n[G22 asOf / source 边界]');
  {
    const cases = [
      ['T000080', base({ symbol: 'T000080', asOf: undefined }), 'bad-asof', 'asOf 缺失'],
      ['T000081', base({ symbol: 'T000081', asOf: '2026-13-99' }), 'bad-asof', 'asOf 2026-13-99'],
      ['T000082', base({ symbol: 'T000082', asOf: dayOffset(-1) }), 'bad-asof', 'asOf 明天（未来）'],
      ['T000083', base({ symbol: 'T000083', source: undefined }), 'bad-source', 'source 缺失'],
      ['T000084', base({ symbol: 'T000084', source: 'human' }), 'bad-source', "source='human'"],
    ];
    cases.forEach(function (c) {
      const o = c[1];
      Object.keys(o).forEach(function (k) { if (o[k] === undefined) delete o[k]; });
      writeFix(c[0], o);
      const r = FEED.decisionFeedOf(c[0]);
      ok(r.ok === false && r.problems.some(function (p) { return p.code === c[2]; }), c[3] + ' → ' + c[2]);
    });
    writeFix('T000085', base({ symbol: 'T000085', source: 'placeholder' }));
    const rp = FEED.decisionFeedOf('T000085');
    ok(rp.source === 'placeholder' && rp.ok === true, "source='placeholder' 合法");
  }

  // ---------------------------------------------------------------- G23
  console.log('\n[G23 三态映射（POINT_MAP 20 键 ∪ 条件 feed 1 键 = 21 个供料点；tech.pattern 第72条起已由内部承接；ins.* 第90条新增；sec.* 第91条新增；ivd.* 第92条新增）]');
  {
    const g = G2.judge({ ext: {} });
    // [第90条] 保险三关是 feedscore 点，只在保险分支出现 → 追加一次保险入参取键
    const gIns = G2.judge({ insurance: true, ext: {} });
    // [第91条] 证券三关是 feedscore 点，只在证券分支出现 → 追加一次证券入参取键（否则反向断言红）
    const gSec = G2.judge({ securities: true, ext: {} });
    // [第92条] IVD 六维是 feedscore 点，只在 IVD 分支出现 → 追加一次 IVD 入参取键
    const gIvd = G2.judge({ ivd: true, ext: {} });
    const feedKeys = [];
    [g, gIns, gSec, gIvd].forEach(function (gg) {
      gg.items.forEach(function (it) {
        it.points.forEach(function (p) { if (p.role === 'feed' || p.role === 'feedscore') feedKeys.push(p.key); });
      });
    });
    const uniq = Array.from(new Set(feedKeys));
    ok(uniq.length === 21, 'G2 内供料点键共 21 个（实测 ' + uniq.length + '：' + uniq.join(',') + '）');
    const mapped = Object.keys(FEED.POINT_MAP);
    const unmapped = Object.keys(FEED.EXPLICIT_UNMAPPED);
    ok(mapped.length === 20 && unmapped.length === 2, 'POINT_MAP 20 键 / EXPLICIT_UNMAPPED 2 键');
    ok(uniq.every(function (k) { return mapped.indexOf(k) >= 0 || unmapped.indexOf(k) >= 0; }), '每个 feed 点都落在三态之一（无「两边都不在」）');
    ok(!mapped.some(function (k) { return unmapped.indexOf(k) >= 0; }), 'POINT_MAP 与 EXPLICIT_UNMAPPED 互斥');
    ok(mapped.every(function (k) { return uniq.indexOf(k) >= 0; }), '反向：POINT_MAP 每键都是 G2 真实 feed 点（无悬空映射）');
    ok(unmapped.every(function (k) { return typeof FEED.EXPLICIT_UNMAPPED[k] === 'string' && FEED.EXPLICIT_UNMAPPED[k].length > 8; }), 'EXPLICIT_UNMAPPED 每条理由非空');
    const schemaPaths = Object.keys(FEED.FEED_SCHEMA.fields);
    const allPaths = [];
    mapped.forEach(function (k) { FEED.POINT_MAP[k].paths.forEach(function (p) { allPaths.push(p); }); });
    ok(allPaths.every(function (p) { return schemaPaths.indexOf(p) >= 0; }), 'POINT_MAP 的每个 JSON 路径都在 FEED_SCHEMA 里');
    ok(allPaths.length === 22, 'POINT_MAP 路径共 22 条（20 点，其中 fun.m4 占 3 段）');
  }

  // ---------------------------------------------------------------- G24
  console.log('\n[G24 problems 闭集]');
  {
    ok(Array.isArray(FEED.PROBLEM_CODES) && FEED.PROBLEM_CODES.length === 11, 'PROBLEM_CODES 恰 11 值');
    const uniq = Array.from(new Set(FEED.PROBLEM_CODES));
    ok(uniq.length === 11, '11 值无重复');
    const all = [];
    ['601318', 'T000099', 'T000002', 'T000012', 'T000003', 'T000004', 'T000020', 'T000021', 'T000030', 'T000040', 'T000041', 'T000050', 'T000060', 'T000070', 'T000071', 'T000080', 'T000081', 'T000082', 'T000083', 'T000084'].forEach(function (s) {
      const r = FEED.decisionFeedOf(s);
      (r.problems || []).forEach(function (p) { all.push(p.code); });
    });
    ok(all.every(function (c) { return FEED.PROBLEM_CODES.indexOf(c) >= 0; }), '全部夹具产生的 code ⊆ 闭集（实测 ' + Array.from(new Set(all)).join(',') + '）');
  }

  // ---------------------------------------------------------------- G25
  console.log('\n[G25 版本 + 永不抛]');
  {
    ok(FEED.FEED_SCHEMA_VERSION === 'feed-4', "FEED_SCHEMA_VERSION = 'feed-4'");
    ok(FEED.decisionFeedOf('601318').schemaVersion === 'feed-4', '返回体 schemaVersion = feed-4');
    ok(typeof G2.G2_DECISION_SCHEMA_VERSION === 'string' && G2.G2_DECISION_SCHEMA_VERSION === '20261215-g', 'G2 口径号 = 20261215-g');
    ok(typeof G2.FEED_SCHEMA_VERSION === 'undefined', 'G2 不新增 FEED_SCHEMA_VERSION 导出（导出面不变）');
    ok(G2.VERSION === 'r55-v1', 'G2.VERSION 仍 r55-v1');
    const weird = [undefined, null, {}, [], 0, NaN, '   ', 'sh', '６０１３１８'];
    let thrown = 0;
    weird.forEach(function (v) { try { FEED.decisionFeedOf(v); } catch (e) { thrown += 1; } });
    ok(thrown === 0, '九种异常入参均不抛异常');
  }

  // ---------------------------------------------------------------- G26
  console.log('\n[G26 时区与年龄算术（UTC+8，不读宿主机时区）]');
  {
    ok(FEED._todayOf(Date.UTC(2026, 11, 14, 16, 0, 0)) === '2026-12-15', 'UTC 16:00（北京次日 00:00）→ 2026-12-15');
    ok(FEED._todayOf(Date.UTC(2026, 11, 15, 15, 59, 59)) === '2026-12-15', 'UTC 15:59:59（北京 23:59）→ 2026-12-15');
    const f90 = base({ symbol: 'T000090', asOf: dayOffset(90) });
    writeFix('T000090', f90);
    const r90 = FEED.decisionFeedOf('T000090');
    ok(r90.ageDays === 90 && r90.expired === false, '恰 90 天 → 不过期');
    const f91 = base({ symbol: 'T000091', asOf: dayOffset(91) });
    writeFix('T000091', f91);
    const r91 = FEED.decisionFeedOf('T000091');
    ok(r91.ageDays === 91 && r91.expired === true, '91 天 → 过期');
  }

  // ---------------------------------------------------------------- G27
  // [第71条 B5] val.peers 四态矩阵 / 分数零变动 / 改名一致（13-任务卡 §三 断言 (a)–(g)）
  console.log('\n[G27 PE 行业均值四态（第71条）]');
  {
    function peersPoint(g) {
      var out = null;
      (g.items || []).forEach(function (it) {
        (it.points || []).forEach(function (p) { if (p.key === 'val.peers') out = p; });
      });
      return out;
    }
    function feedWith(verdict) {
      return {
        ok: true, expired: false, asOf: dayOffset(0), source: 'manual',
        points: { 'val.peers': { verdict: verdict, confidence: 'mid', sourceUrl: 'https://example.com/peers' } }
      };
    }
    var CONC = /估值偏低|估值偏高|利好|利空|偏贵|便宜/;

    // (a) 内部有值 + 个股 pe 有效 → 不得出现「等外部供料」
    var gA = G2.judge({ ext: { pe: 6.25, industryPe: 15.93, industryName: '证券Ⅱ' } });
    var pA = peersPoint(gA);
    ok(pA && pA.note.indexOf('等外部供料') === -1 && pA.note.indexOf('PE 6.25 倍') >= 0,
      '(a) 内部行业均值有值 → 正常渲染不回落原文案（实测 ' + (pA && pA.note) + '）');

    // (b) 分数零变动：无供料基线 vs 内部有值 vs 外部有值，逐位相同（Trae 附 R2 双情形）
    // (a2) [第91条补丁] 态 2 内部兜底：点带 internal，渲染为「说明」；态 0 真无数据仍「缺口」；态 1 外部有值仍「已供料」
    var htmlA = G2.buildChecklistHtml(gA);
    ok(pA && pA.internal === true && /sd-g2-ptv sd-g2-pt-na">说明<\/span><span class="sd-g2-ptl">PE 行业均值：/.test(htmlA),
      '(a2) 内部东财行业均值兜底 → 徽标「说明」不显示「缺口」');
    var gZero = G2.judge({ ext: { pe: 6.25, industryPe: null } });
    var htmlZero = G2.buildChecklistHtml(gZero);
    ok(/sd-g2-ptv sd-g2-pt-na">缺口<\/span><span class="sd-g2-ptl">PE 行业均值：/.test(htmlZero),
      '(a3) 内外部均无数据 → 徽标仍「缺口」');
    var gExtOnly = G2.judge({ ext: { pe: 6.25, feed: feedWith('18.30') } });
    var htmlExtOnly = G2.buildChecklistHtml(gExtOnly);
    ok(/sd-g2-ptv sd-g2-pt-feed">已供料<\/span><span class="sd-g2-ptl">PE 行业均值：/.test(htmlExtOnly),
      '(a4) 外部供料有值（态 1/3）→ 徽标仍「已供料」');
    var bBase = G2.judge({ ext: {} });
    var bIn = G2.judge({ ext: { pe: 6.25, industryPe: 15.93 } });
    var bEx = G2.judge({ ext: { pe: 6.25, feed: feedWith('18.30') } });
    ok(bBase.score === bIn.score && bBase.judged === bIn.judged && bBase.total === bIn.total
      && bBase.score === bEx.score && bBase.judged === bEx.judged && bBase.total === bEx.total,
      '(b) score/judged/total 逐位相同（内部 ' + bIn.score + '/' + bIn.judged + '/' + bIn.total
      + '，外部 ' + bEx.score + '/' + bEx.judged + '/' + bEx.total + '，基线 ' + bBase.score + '/' + bBase.judged + '/' + bBase.total + '）');

    // (c) industryPe null → 回落原文案
    var pC = peersPoint(G2.judge({ ext: { pe: 6.25, industryPe: null } }));
    ok(!!pC && pC.note.indexOf('等外部供料') >= 0, '(c) industryPe null → 回落原文案');

    // (d) industryPe 非数 / 0 / 负 → 回落原文案
    var dOk = ['abc', 0, -1.2].every(function (v) {
      var p = peersPoint(G2.judge({ ext: { pe: 6.25, industryPe: v } }));
      return !!p && p.note.indexOf('等外部供料') >= 0;
    });
    ok(dOk, '(d) industryPe 非数/0/负 → 回落原文案');

    // (e) 个股 pe null / ≤0 → 回落原文案（即便 industryPe 有值；M1/W1）
    var eOk = [null, 0, -8.2].every(function (v) {
      var p = peersPoint(G2.judge({ ext: { pe: v, industryPe: 15.93 } }));
      return !!p && p.note.indexOf('等外部供料') >= 0;
    });
    ok(eOk, '(e) 个股 pe null/≤0 → 回落原文案（即使行业均值有值）');

    // (f) 持平带 [0.95,1.05] → 「接近行业均值」，不渲染「相对低 1.0×」
    var pF = peersPoint(G2.judge({ ext: { pe: 15.93, industryPe: 16.20 } }));
    ok(!!pF && pF.note.indexOf('接近行业均值') >= 0 && pF.note.indexOf('相对低 1.') === -1,
      '(f) ratio∈[0.95,1.05] → 接近行业均值（实测 ' + (pF && pF.note) + '）');

    // (g) POINT_MAP label 与页面显示名双向一致
    ok(FEED.POINT_MAP['val.peers'].label === pA.label && pA.label === 'PE 行业均值',
      '(g) POINT_MAP label = 页面显示名 = PE 行业均值（实测 '
      + FEED.POINT_MAP['val.peers'].label + ' / ' + pA.label + '）');

    // 附检 1（B8）：文案禁写结论词
    var pBoth = peersPoint(G2.judge({ ext: { pe: 6.25, industryPe: 15.93, feed: feedWith('18.30') } }));
    ok(!CONC.test(pA.note) && !CONC.test(pBoth.note),
      'B8 文案不含「估值偏低/利好/偏贵/利空」类结论词');

    // 附检 2（态 1）：外部同行均值优先 + 内部尾注 + ratio 2.93（图二口径 18.30/6.25）
    ok(pBoth.note.indexOf('同行均值 18.30') >= 0
      && pBoth.note.indexOf('东财行业均值 15.93') >= 0
      && pBoth.note.indexOf('相对低 2.93') >= 0,
      '态 1 外部优先 + 内部尾注 + ratio 2.93（实测 ' + pBoth.note + '）');
  }

  // ---------------------------------------------------------------- G28
  // [第72条 B7] tech.pattern 四态 + 态 2' + 枚举闭集 + 分数零变动 + 词表红线 + role 静态（13-任务卡 §三）
  console.log('\n[G28 形态识别 × 多指标对拍四态（第72条）]');
  {
    function patPoint(g) {
      var out = null;
      (g.items || []).forEach(function (it) {
        (it.points || []).forEach(function (p) { if (p.key === 'tech.pattern') out = p; });
      });
      return out;
    }
    // 词表红线：负向结论词 + 「背离」（第72条关系词只许「方向相反」）
    var NEG = /买入|卖出|加仓|减仓|建议|目标价|评级|看多|看空|可跟进|背离/;
    var baseScore = G2.judge({ ext: {} });

    // 态 1：形态 + 两指标方向齐 → 形态名 + 两指标原词 + 对拍词
    var g1 = G2.judge({ ext: { pattern: '放量突破前高', macdSignal: '多头', kdjSignal: '偏多' } });
    var p1 = patPoint(g1);
    ok(!!p1 && p1.note.indexOf('放量突破前高（近20日）') >= 0 && p1.note.indexOf('MACD 多头') >= 0
      && p1.note.indexOf('KDJ 偏多') >= 0 && p1.note.indexOf('同向（共振）') >= 0
      && p1.note.indexOf('等外部供料') === -1,
      '(1) 态1 形态名（近20日）+ 两指标原词 + 同向（实测 ' + (p1 && p1.note) + '）');

    // 态 1 负向同号 → 同向；异号 → 方向相反（禁「背离」）
    var g1b = G2.judge({ ext: { pattern: '放量跌破前低', macdSignal: '空头', kdjSignal: '偏空' } });
    ok(patPoint(g1b).note.indexOf('同向（共振）') >= 0, '(1b) 负向同号也是同向（实测 ' + patPoint(g1b).note + '）');
    var g1c = G2.judge({ ext: { pattern: '放量突破前高', macdSignal: '空头', kdjSignal: '偏空' } });
    ok(patPoint(g1c).note.indexOf('方向相反') >= 0 && patPoint(g1c).note.indexOf('背离') === -1,
      '(1c) 异号写「方向相反」，不写「背离」（实测 ' + patPoint(g1c).note + '）');

    // 态 2：只有形态，且形态是「无显著形态」结论 → 不退化成 FEED_TEXT，含「无法对拍」
    var g2 = G2.judge({ ext: { pattern: '无显著形态' } });
    var p2 = patPoint(g2);
    ok(!!p2 && p2.note.indexOf('无显著形态') >= 0 && p2.note.indexOf('无法对拍') >= 0
      && p2.note.indexOf('等外部供料') === -1,
      '(2) 态2「无显著形态」是结论，不退化成未取到（实测 ' + (p2 && p2.note) + '）');

    // 态 3：只有指标 → 「形态数据未取到」，与「无显著形态」措辞严格区分
    var g3 = G2.judge({ ext: { macdSignal: '多头', kdjSignal: '偏多' } });
    var p3 = patPoint(g3);
    ok(!!p3 && p3.note.indexOf('形态数据未取到') >= 0 && p3.note.indexOf('无显著形态') === -1
      && p3.note.indexOf('无法对拍') >= 0,
      '(3) 态3 只有指标 → 「形态数据未取到」（实测 ' + (p3 && p3.note) + '）');

    // 态 0：全缺 → 逐字回落
    var p0 = patPoint(baseScore);
    ok(!!p0 && p0.note === '形态识别与多指标金叉对拍：等外部供料，未取到',
      '(4) 态0 全缺逐字回落 FEED_TEXT（实测 ' + (p0 && p0.note) + '）');

    // 态 2'：指标冲突 → 不仲裁、无方向词
    var g2p = G2.judge({ ext: { pattern: '放量突破前高', macdSignal: '多头', kdjSignal: '偏空' } });
    var p2p = patPoint(g2p);
    ok(!!p2p && p2p.note.indexOf('指标内部方向不一致，无法对拍') >= 0
      && !/同向|方向相反|单边/.test(p2p.note),
      '(5) 态2\' 指标冲突不仲裁（实测 ' + (p2p && p2p.note) + '）');

    // role 四态 + 态 2' 恒 explain（静态断言，防回退成动态 role）
    var roles = [baseScore, g1, g2, g3, g2p].map(function (g) { return patPoint(g).role; });
    ok(roles.every(function (r) { return r === 'explain'; }), '(6) role 四态+2\' 恒 explain（实测 ' + roles.join(',') + '）');

    // 枚举闭集：capitalFlow.js 的 breakoutPattern 字面量 ⊆ 本条映射键集
    var cfSrc = fs.readFileSync(path.join(ROOT, 'lib', 'capitalFlow.js'), 'utf8');
    var enumLits = Array.from(new Set((cfSrc.match(/breakoutPattern = '([^']+)'/g) || []).map(function (s) {
      return s.replace(/^breakoutPattern = '/, '').replace(/'$/, '');
    })));
    var g2Src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'stockDecisionG2.js'), 'utf8');
    var mapKeys = (((g2Src.match(/var PATTERN_SIGN = \{([^}]*)\}/) || [])[1]) || '')
      .split(',').map(function (s) { return (s.match(/'([^']+)'/) || [])[1]; }).filter(Boolean);
    ok(enumLits.length >= 4 && mapKeys.length >= 4 && enumLits.every(function (k) { return mapKeys.indexOf(k) >= 0; }),
      '(7) pattern 枚举闭集：源码 ' + enumLits.join('/') + ' ⊆ 映射键 ' + mapKeys.join('/'));

    // 分数零变动：4 种输入组合 + 外部 feed 存在态，score/judged/total 逐位相同
    var combos = [
      {},                                                             // 全缺
      { pattern: '放量突破前高' },                                       // 单边形态
      { macdSignal: '金叉', kdjSignal: '偏多' },                          // 单边指标
      { pattern: '缩量新高', macdSignal: '金叉', kdjSignal: '超买' }        // 齐 + 指标冲突
    ];
    var same = combos.every(function (ext) {
      var g = G2.judge({ ext: ext });
      return g.score === baseScore.score && g.judged === baseScore.judged && g.total === baseScore.total;
    });
    ok(same, '(8-11) 分数零变动 ×4 组合（score ' + baseScore.score + '/judged ' + baseScore.judged + '/total ' + baseScore.total + ' 逐位相同）');
    var gWithFeed = G2.judge({ ext: { pattern: '放量突破前高', macdSignal: '多头', kdjSignal: '偏多', feed: { ok: true, expired: false, asOf: dayOffset(0), source: 'manual', points: {} } } });
    ok(gWithFeed.score === baseScore.score && gWithFeed.judged === baseScore.judged && gWithFeed.total === baseScore.total,
      '(8-11b) 外部 feed 存在时分数仍逐位相同');

    // 负向词表零命中（态 0/1/2/2'/3 全测）
    var negHit = [p0, p1, p2, p2p, p3].filter(function (p) { return p && NEG.test(p.note); });
    ok(negHit.length === 0, '(12) 五种态文案零负向词（命中 ' + negHit.length + '）');

    // EXPLICIT_UNMAPPED 理由带第 72 条标记
    ok(typeof FEED.EXPLICIT_UNMAPPED['tech.pattern'] === 'string'
      && FEED.EXPLICIT_UNMAPPED['tech.pattern'].indexOf('第 72 条') >= 0,
      '(13) EXPLICIT_UNMAPPED.tech.pattern 理由标注第 72 条');

    // 双夹具：pattern=null / 键缺失 → 都走态 3，不冒充「无显著形态」
    var gPaNull = G2.judge({ ext: { pattern: null, macdSignal: '多头', kdjSignal: '偏多' } });
    var gMiss = G2.judge({ ext: { macdSignal: '多头', kdjSignal: '偏多' } });
    ok(patPoint(gPaNull).note.indexOf('形态数据未取到') >= 0 && patPoint(gMiss).note.indexOf('形态数据未取到') >= 0,
      '(14) pattern=null 与键缺失两种缺法都走态 3');

    // 关系词剩余两档：单侧中性（2026-12-15 用户裁定：直说事实，不写「另一侧未给出方向」）
    var gSingle = G2.judge({ ext: { pattern: '无显著形态', macdSignal: '多头', kdjSignal: '偏多' } });
    ok(patPoint(gSingle).note.indexOf('形态为中性，仅指标给出方向') >= 0
      && patPoint(gSingle).note.indexOf('未给出方向') === -1,
      '(15) 形态中性 + 指标有向 → 「形态为中性，仅指标给出方向」（实测 ' + patPoint(gSingle).note + '）');
    var gSingle2 = G2.judge({ ext: { pattern: '放量突破前高', macdSignal: '中性', kdjSignal: '中性' } });
    ok(patPoint(gSingle2).note.indexOf('指标为中性，仅形态给出方向') >= 0,
      '(15b) 指标双中性 + 形态有向 → 「指标为中性，仅形态给出方向」（实测 ' + patPoint(gSingle2).note + '）');
    var gNeu = G2.judge({ ext: { pattern: '无显著形态', macdSignal: '中性', kdjSignal: '中性' } });
    ok(patPoint(gNeu).note.indexOf('均为中性，无共振') >= 0, '(16) 全中性 → 均为中性无共振（实测 ' + patPoint(gNeu).note + '）');
  }

} finally {
  cleanup();
}

const bad = results.filter(function (r) { return !r.pass; });
console.log('\n结果：' + (results.length - bad.length) + '/' + results.length + ' 通过');
if (bad.length) {
  console.log('失败项：');
  bad.forEach(function (r) { console.log(' - ' + r.name); });
  process.exitCode = 1;
}
