// scripts/test_p2_claims_zero_diff.js — 第 35 条 P-2 步 A 验收（P2-1~P2-6 的可执行部分）
// @test-scope: local
//
// 两层设计（24 号计划 §七-2，验收方 WorkBuddy 11:15）：
//   ① fixture 层（默认跑，零网络，入 CI）：临时库 + 固定 fixture，断言观点视图的
//      时效闸 / 最新版 / 转义 / 开关 / 零差异（attach 不改任何评分字段）+ 静态边界
//      （无评分模块 require 视图模块；pipeline 挂载点在 augmentSections 之后；前端 textContent）。
//   ② 实盘层（--live，盘后手工跑一次）：同一进程内 SA_CLAIMS_VIEW=off/on 两次跑真实深度分析，
//      比对 verdict/dir/score/weightsUsed/结论文本；若不同先排除数据漂移再判定。
//
// 用法：
//   node scripts/test_p2_claims_zero_diff.js          # fixture 层（CI）
//   node scripts/test_p2_claims_zero_diff.js --live   # 追加实盘层（601318，触网，数分钟）
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const TMP_DB = path.join(ROOT, 'tmp', 'r35-p2-claims.db');
for (const f of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) { /* 首次运行 */ } }
process.env.SA_DB_PATH = TMP_DB;
process.env.FEED_TOKEN_EXTERNAL = process.env.FEED_TOKEN_EXTERNAL || 'dev-external';
const TOKEN = process.env.FEED_TOKEN_EXTERNAL;
delete process.env.SA_CLAIMS_VIEW;

const claims = require(path.join(ROOT, 'lib', 'externalClaims'));
const view = require(path.join(ROOT, 'lib', 'feedClaimsView'));

let pass = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fails.push(name + (extra ? ` → ${extra}` : '')); console.log(`  ✗ ${name}${extra ? ' → ' + extra : ''}`); }
}
function eq(name, a, b) { ok(name, JSON.stringify(a) === JSON.stringify(b), `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); }

function d(deltaDays) {
  // 北京时间自然日（U6 落地后，固定时区保证 CI 在 00:00–08:00 也稳定）
  const x = new Date(Date.now() + 8 * 3600 * 1000 + deltaDays * 86400 * 1000);
  return x.toISOString().slice(0, 10);
}
function weekdayOf(dateStr) {
  return new Date(`${dateStr}T00:00:00Z`).getUTCDay(); // 0=周日 6=周六
}
// 最近一个「非今天」的周六（U5 fixture：周末观点）
function lastSaturday() {
  for (let k = 1; k <= 8; k++) { const s = d(-k); if (weekdayOf(s) === 6) return s; }
  return d(-7);
}
// 约 40 天前的周六（U5 fixture：周末 + 超窗，应仍被丢）
function oldSaturday() {
  for (let k = 38; k <= 50; k++) { const s = d(-k); if (weekdayOf(s) === 6) return s; }
  return d(-40);
}
const TODAY = d(0);

console.log('[1] 写入 fixture（观点表：新鲜 / 过期 / 未来 / 同五元组两版 / 含 HTML）');
const htmlText = '原文含标记 <b>加粗</b> 与 <script>alert(1)</script>，另含引号 "x" 与单引号 \'y\'';
const rows = [
  { symbol: '601318', claim_date: TODAY, agent_name: 'TestAgent', model_name: 'test-model', prompt_version: 'p35-v1', claim_text: '本次验收观点：融资净流入 1.42 亿元，连续三日为正', evidence: ['公告A', '公告B'] },
  { symbol: '601318', claim_date: d(-20), agent_name: 'TestAgent', model_name: 'test-model', prompt_version: 'p35-v1', claim_text: '过期观点：三月前的行业会议纪要摘要' },
  { symbol: '601318', claim_date: d(1), agent_name: 'TestAgent', model_name: 'test-model', prompt_version: 'p35-v1', claim_text: '未来观点：明天的预期（不应展示）' },
  { symbol: '601318', claim_date: TODAY, agent_name: 'TestAgent', model_name: 'test-model', prompt_version: 'p35-v1', claim_text: '同五元组第一版观点：口径为季度初稿' },
  { symbol: '601318', claim_date: TODAY, agent_name: 'TestAgent', model_name: 'test-model', prompt_version: 'p35-v1', claim_text: '同五元组第二版观点：口径为季度终稿（应只展示这版）' },
  { symbol: '601318', claim_date: TODAY, agent_name: 'HtmlAgent', model_name: 'test-model', prompt_version: 'p35-v1', claim_text: htmlText },
];
let wrote = 0;
for (const r of rows) {
  const res = claims.writeClaim(r, TOKEN);
  if (res.ok) wrote++;
}
ok('fixture 全部写入成功（6 条，5 元组重复自动升版）', wrote === 6, `写入 ${wrote} 条`);

console.log('[2] 最新版唯一 + 时效闸');
const block = view.getClaimsBlock('601318', { asOf: TODAY });
ok('getClaimsBlock 非空', !!block && Array.isArray(block.items) && block.items.length > 0);
const texts = (block ? block.items : []).map((i) => i.text);
ok('同五元组只回终稿版（不含"季度初稿"）',
  texts.every((t) => !t.includes('季度初稿')) && texts.some((t) => t.includes('季度终稿')));
ok('过期观点被丢弃', texts.every((t) => !t.includes('三月前')), texts.join('|').slice(0, 60));
ok('未来日期观点被丢弃', texts.every((t) => !t.includes('明天的预期')));
const dropped = (block && block.meta && block.meta.dropped) || [];
ok('meta.dropped 记录了过期与未来两类原因',
  dropped.some((x) => x.reason === 'stale') && dropped.some((x) => x.reason === 'future'));
eq('时效闸天数写进 meta', block && block.meta && block.meta.freshnessTradingDays, view.FRESH_TRADING_DAYS);

console.log('[2b] U5：周末/节假日 claim_date 折算 + U6：北京时间「今天」');
const SAT_RECENT = lastSaturday();
const SAT_OLD = oldSaturday();
claims.writeClaim({ symbol: '000651', claim_date: SAT_RECENT, agent_name: 'WeekendAgent', model_name: 'test-model', prompt_version: 'p35-v1', claim_text: '周末观点：周六发布的行业库存数据（应折算到前一交易日可见）' }, TOKEN);
claims.writeClaim({ symbol: '000651', claim_date: SAT_OLD, agent_name: 'WeekendAgent', model_name: 'test-model', prompt_version: 'p35-v1', claim_text: '旧周末观点：六周前的周末评论（超窗口应仍丢）' }, TOKEN);
const weekendBlock = view.getClaimsBlock('000651', { asOf: TODAY });
const weekendTexts = (weekendBlock ? weekendBlock.items : []).map((i) => i.text);
ok(`窗口内周末 claim 可见（claim_date=${SAT_RECENT}，折到前一交易日）`,
  weekendTexts.some((t) => t.includes('周六发布的行业库存数据')), weekendTexts.join('|').slice(0, 80));
ok(`超窗周末 claim 仍丢且原因标 stale（claim_date=${SAT_OLD}）`,
  weekendTexts.every((t) => !t.includes('六周前的周末评论'))
  && ((weekendBlock && weekendBlock.meta && weekendBlock.meta.dropped) || []).some((x) => x.reason === 'stale'));
eq('foldToTradingDay 对周末返回前一交易日（非周末原样返回）',
  [view.foldToTradingDay(SAT_RECENT, require(path.join(ROOT, 'lib', 'cnTradingCalendar'))),
    view.foldToTradingDay(TODAY, require(path.join(ROOT, 'lib', 'cnTradingCalendar')))]
    .map((x) => weekdayOf(x) !== 0 && weekdayOf(x) !== 6),
  [true, require(path.join(ROOT, 'lib', 'cnTradingCalendar')).isTradingDay(TODAY)]);
const bjToday = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
eq('U6 today() 取北京自然日（不是 UTC 日期）', view.today(), bjToday);
const noAsOf = view.getClaimsBlock('601318');
ok('U6 不传 asOf 时，北京「今天」的 claim 可见',
  !!noAsOf && noAsOf.items.some((i) => i.date === TODAY && i.text.includes('季度终稿')));

console.log('[3] 边界 5：转义（原文逐字保留 + 转义版无尖括号）');
const htmlItem = (block ? block.items : []).find((i) => i.agent === 'HtmlAgent');
ok('含 HTML 的观点仍在列表（视图不做过滤，只做转义）', !!htmlItem);
if (htmlItem) {
  eq('text 为入库原文逐字', htmlItem.text, htmlText);
  ok('text_html 已转义：无 < 与 >', !/<|>/.test(htmlItem.text_html), htmlItem.text_html.slice(0, 40));
  ok('text_html 含 &lt; / &quot; / &#39;', /&lt;/.test(htmlItem.text_html) && /&quot;/.test(htmlItem.text_html) && /&#39;/.test(htmlItem.text_html));
}

console.log('[4] P2-6 一键停用 + P2-3 零差异（attach 不改评分字段）');
const snapshot = () => ({
  symbol: '601318',
  sections: { conclusion: { conclusionText: '固定结论文本' }, valuation: { pe: 9.5, pb: 1.05 }, verdict: 'hold' },
  verdict: 'hold', dir: 'neutral', score: 55, weightsUsed: { quality: 0.4, value: 0.35, growth: 0.25 },
});
const scoringKeys = ['verdict', 'dir', 'score', 'weightsUsed'];
const a = snapshot(); view.attach(a, '601318');
const b = snapshot(); process.env.SA_CLAIMS_VIEW = 'off'; view.attach(b, '601318');
ok('off 时 getClaimsBlock 直接返回 null', view.getClaimsBlock('601318') === null);
delete process.env.SA_CLAIMS_VIEW;
for (const k of scoringKeys) eq(`A/B 逐字相同：${k}`, a[k], b[k]);
eq('A/B 逐字相同：sections.conclusion', a.sections.conclusion, b.sections.conclusion);
eq('A/B 逐字相同：sections.verdict', a.sections.verdict, b.sections.verdict);
ok('on 模式挂上 sections.externalClaims', !!a.sections.externalClaims && a.sections.externalClaims.items.length > 0);
ok('off 模式不产生 externalClaims 字段', !('externalClaims' in b.sections));

console.log('[5] 静态边界：判断权未外流');
function readLib(dir, acc) {
  acc = acc || [];
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    const st = fs.statSync(p);
    if (st.isDirectory()) readLib(p, acc);
    else if (f.endsWith('.js')) acc.push(p);
  }
  return acc;
}
const libFiles = readLib(path.join(ROOT, 'lib'));
const consumers = libFiles
  .filter((p) => !/feedClaimsView\.js$/.test(p))
  .filter((p) => /feedClaimsView/.test(fs.readFileSync(p, 'utf8')))
  .map((p) => path.relative(ROOT, p).replace(/\\/g, '/'));
eq('lib 下只有 deep/pipeline.js 引用观点视图（无第二消费方）', consumers, ['lib/deep/pipeline.js']);
const pipelineSrc = fs.readFileSync(path.join(ROOT, 'lib', 'deep', 'pipeline.js'), 'utf8');
ok('pipeline 挂载点在 augmentSections 之后',
  pipelineSrc.indexOf("require('../feedClaimsView')") > pipelineSrc.indexOf('augmentSections(sections,'));
const scoringDirs = ['valuation', 'judgment', 'decision'];
for (const dir of scoringDirs) {
  const dirPath = path.join(ROOT, 'lib', dir);
  if (!fs.existsSync(dirPath)) { ok(`评分目录 lib/${dir} 不存在或为空（跳过）`, true); continue; }
  const hits = readLib(dirPath).filter((p) => /external_claims|feedClaimsView|externalClaims/.test(fs.readFileSync(p, 'utf8')));
  ok(`评分目录 lib/${dir} 不读观点表/视图`, hits.length === 0, hits.map((h) => path.relative(ROOT, h)).join(','));
}
const chartsSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'deepCharts.js'), 'utf8');
const fnStart = chartsSrc.indexOf('renderExternalClaims(block)');
const fnBody = fnStart === -1 ? '' : chartsSrc.slice(fnStart, chartsSrc.indexOf('renderCompanyType(ct)'));
ok('前端渲染函数存在', fnStart !== -1);
ok('前端只用 textContent 渲染观点正文（函数体内无 innerHTML）',
  fnBody.length > 0 && !/innerHTML/.test(fnBody) && /textContent = String\(it\.text/.test(fnBody));
const idxSrc = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
ok('页面存在折叠块容器且默认隐藏',
  /id="deepExternalClaimsCard"/.test(idxSrc) && /deepExternalClaimsCard.*display:none/.test(idxSrc.replace(/\n/g, '')));
ok('固定免责句在位', /仅供参考/.test(idxSrc));

console.log('[6] K2 前置：启动包装脚本存在且 npm start 指向它');
ok('scripts/start_server.js 存在', fs.existsSync(path.join(ROOT, 'scripts', 'start_server.js')));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
eq('npm start 指向启动包装', pkg.scripts.start, 'node scripts/start_server.js');
ok('start_server.js 写 logs/server.log', /server\.log/.test(fs.readFileSync(path.join(ROOT, 'scripts', 'start_server.js'), 'utf8')));

if (process.argv.includes('--live')) {
  console.log('[7] 实盘层（--live）：同一进程 off/on 两次深度分析');
  // [20261209 修] deepAnalysis(symbol, name, quote, history) 是四参签名（pipeline.js:160），
  // 与 server 链路同法：先经行情网关取 quote/history 再传参（lib/deepJobManager.js:58-77 runOnce 即此写法）。
  // 原脚本裸调 deepAnalysis('601318') → quote undefined → pipeline.js:300 `quote.__priceRef` 必炸，
  // 与代理中断 / U5-U9 改动均无关（WorkBuddy 2026-12-09 17:2x 改判）。
  const { deepAnalysis } = require(path.join(ROOT, 'lib', 'deep', 'pipeline'));
  const stockData = require(path.join(ROOT, 'lib', 'stockData'));
  const pick = (r) => {
    const s = (r && r.sections) || {};
    return {
      verdict: r && r.verdict, dir: r && r.dir, score: r && r.score, weightsUsed: r && r.weightsUsed,
      conclusion: s.conclusion, valuation: s.valuation, currentPrice: s.currentPrice,
      claims: s.externalClaims ? s.externalClaims.meta.count : 0,
    };
  };
  (async () => {
    const [quote, history] = await Promise.all([
      stockData.getQuote('601318'),
      stockData.getHistory('601318', 'daily').catch(() => []),
    ]);
    ok('实盘行情已取到（quote 非空且带价格字段）', !!quote && (quote.price != null || quote.current != null),
      quote ? '字段：' + Object.keys(quote).slice(0, 8).join(',') : 'getQuote 返回空 → 行情网关不可达');
    ok('实盘历史已取到（history 为数组）', Array.isArray(history) && history.length > 0, `bar=${Array.isArray(history) ? history.length : 'n/a'}`);
    if (!quote) { console.log('  行情不可达，实盘层无法成立：先修数据链，不判定 P2 零差异'); report(); return; }
    // 两次调用各用一份深拷贝：pipeline.js:300 会写 quote.__priceRef（原地改参），
    // 共用同一对象会让第二次调用读到差异状态，污染「仅视图开关不同」这一前提。
    const name = quote.name || '中国平安';
    const cloneQ = () => (typeof structuredClone === 'function' ? structuredClone(quote) : JSON.parse(JSON.stringify(quote)));
    const cloneH = () => (typeof structuredClone === 'function' ? structuredClone(history) : JSON.parse(JSON.stringify(history)));
    process.env.SA_CLAIMS_VIEW = 'off';
    const A = await deepAnalysis('601318', name, cloneQ(), cloneH());
    delete process.env.SA_CLAIMS_VIEW;
    const B = await deepAnalysis('601318', name, cloneQ(), cloneH());
    const ka = pick(A), kb = pick(B);
    // 归一化：只剔除「抓价时刻」元数据（fetchTime/fetchedAt——两次调用必然不同，属采集时点，
    // 不是分析结果），并把只应存在于 on 模式的 claims 计数置 0；其余一律逐字比较。
    const strip = (v) => {
      if (Array.isArray(v)) return v.map(strip);
      if (v && typeof v === 'object') {
        const o = {};
        for (const k of Object.keys(v)) {
          // 运行时钟元数据：抓价时刻 / 快照生成时刻 / 数据龄——两次调用必然不同，不属分析结果
          if (/^(fetchTime|fetchedAt|ageMs|elapsedMs|latencyMs)$/.test(k) || /At$/.test(k)) continue;
          o[k] = strip(v[k]);
        }
        return o;
      }
      return v;
    };
    const norm = (k) => strip({ ...k, claims: 0 });
    const same = JSON.stringify(norm(ka)) === JSON.stringify(norm(kb));
    ok('实盘 A/B 除抓价时刻元数据外逐字相同（评分/方向/权重/结论/估值序列）', same);
    if (!same) {
      const firstDiff = (a, b, p) => {
        if (JSON.stringify(a) === JSON.stringify(b)) return null;
        if (a && b && typeof a === 'object' && typeof b === 'object') {
          const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
          for (const k of keys) { const r = firstDiff(a[k], b[k], p + '.' + k); if (r) return r; }
        }
        return `${p} → A=${JSON.stringify(a)?.slice(0, 80)} | B=${JSON.stringify(b)?.slice(0, 80)}`;
      };
      console.log('   首个差异路径：' + firstDiff(norm(ka), norm(kb), 'x'));
    }
    const aNoClaims = !A.sections || A.sections.externalClaims == null;
    ok('视图开关是唯一差异来源：off 无 claims 段、on 读出 2 条', aNoClaims && kb.claims === 2, `off=${aNoClaims}, on=${kb.claims}`);
    report();
  })();
} else {
  report();
}

function report() {
  console.log(`\n结果：${pass}/${pass + fails.length}`);
  if (fails.length) { console.log('失败项：\n - ' + fails.join('\n - ')); process.exitCode = 1; }
  for (const f of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) { /* ignore */ } }
}
