/**
 * scripts/test_earnings_feed_readonly.js —— 第 103 条只读红线与接线守卫
 * ---------------------------------------------------------------------------
 * 覆盖 A2/A3/A4/A5/A7 静态与运行断言：
 *  - earnings.js 运行路径无 callLLM/pickModelFor/buildVerifiedQuarterFacts/writeFileSync/旧缓存 require
 *  - analyzeEarningsReport 只读包装（无供料 NO_FEED，不抛异常）
 *  - routes POST 固定 410 EXTERNAL_FEED_ONLY；GET 走 readEarningsFeedDetailed + serveReadonlyCache
 *  - valuation 不再读 earningsReport；reportSync 不再删缓存；server 无条件覆写/置 null；pipeline 不读旧 _earnings
 *  - 前端不再有「重新解读」、无 POST 生成；含 NO_FEED/BAD_FEED 空态错误态与（换行）供料标签
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

let pass = 0;
const fail = [];
function check(name, fn) {
  try { fn(); pass++; } catch (e) { fail.push(`✗ ${name}\n    ${e.message}`); }
}
function must(src, re, msg, invert) {
  const hit = re.test(src);
  if (invert ? hit : !hit) throw new Error(msg || `断言失败：${re}`);
}
async function checkAsync(name, fn) {
  try { await fn(); pass++; } catch (e) { fail.push(`✗ ${name}\n    ${e.message}`); }
}

const earn = read('lib/ai/earnings.js');
const cache = read('lib/ai/cache.js');
const pipeline = read('lib/deep/pipeline.js');
const server = read('server.js');
const routes = read('routes/aiRoutes.js');
const val = read('lib/ai/valuation.js');
const reportSync = read('lib/reportSync.js');
const deepCharts = read('public/js/deepCharts.js');
const tpl = read('docs/earnings-feed-供料模板.md');

check('earnings.js 无模型/写盘/旧缓存依赖', () => {
  must(earn, /\bcallLLM\b|pickModelFor\(/, '仍含模型调用', true);
  must(earn, /buildVerifiedQuarterFacts|buildVerifiedInsuranceFacts/, '仍含取数事实构建', true);
  must(earn, /writeFileSync|appendFileSync|createWriteStream/, '仍含写盘', true);
  must(earn, /require\(['"]\.\/cache['"]\)/, '仍 require ./cache', true);
  must(earn, /EARNINGS_SYSTEM_PROMPT|EARNINGS_LOCAL_SYSTEM_PROMPT/, '仍含旧提示词', true);
  must(earn, /twoRound\s*:\s*true/, '仍声明 twoRound', true);
  must(earn, /readEarningsFeedDetailed/, '未走外部供料读取');
});

check('earnings.analyzeEarningsReport 只读包装：无供料返回 NO_FEED、不抛', () => {
  const E = require('../lib/ai/earnings');
  const r = E.analyzeEarningsReport('999993');
  if (!r || r.success !== false) throw new Error('无供料应 success:false');
  if (r.error !== 'NO_FEED') throw new Error('应 NO_FEED，实际 ' + r.error);
  if (JSON.stringify(r).includes(root) || JSON.stringify(r).includes(path.sep + 'Users')) throw new Error('返回体泄露绝对路径');
});

check('cache.readEarningsCache 不再读旧 *_earnings，包装带保险事实来源', () => {
  must(cache, /readCache\([^)]*'_earnings'/, '仍在读旧缓存', true);
  must(cache, /readEarningsFeed\(symbol, opts\)/, '未走 earningsFeed');
  must(cache, /getVerifiedInsuranceFacts/);
  // 旧缓存文件存在也不被读取
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'r103-ro-'));
  try {
    fs.writeFileSync(path.join(DIR, '999992_earnings.json'), JSON.stringify({ summary: '旧缓存', date: new Date().toISOString() }), 'utf8');
    if (require('../lib/ai/cache').readEarningsCache('999992', { dir: DIR }) !== null) throw new Error('旧 _earnings 被读到了');
  } finally { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch {} }
});

check('pipeline 不再 readCache(symbol, _earnings)，改 readEarningsCache', () => {
  must(pipeline, /readCache\(symbol,\s*'_earnings'\)/, '仍在读旧 _earnings', true);
  must(pipeline, /readEarningsCache\(symbol\)/);
  must(pipeline, /aiEarnings\s*=\s*readEarningsCache\(symbol\)/);
});

check('server._attachDeepAICache 无条件用 feed 覆盖（无/坏 → null）', () => {
  const m = server.match(/function _attachDeepAICache\(symbol, cached\) \{[\s\S]*?\n\}/);
  if (!m) throw new Error('找不到 _attachDeepAICache');
  const body = m[0];
  must(body, /readCache\(symbol,\s*'_earnings'\)/, '仍读旧缓存', true);
  must(body, /cached\.sections\.earningsReport\s*=\s*readEarningsCache\(symbol\)\s*\|\|\s*null/);
  must(body, /catch\s*\{\s*cached\.sections\.earningsReport\s*=\s*null;\s*\}/);
});

check('routes POST /api/ai/earnings 固定 410 EXTERNAL_FEED_ONLY 且不调模型', () => {
  const m = routes.match(/router\.post\('\/api\/ai\/earnings'[\s\S]*?\n\}\);/);
  if (!m) throw new Error('找不到 POST 路由');
  const b = m[0];
  must(b, /410/);
  must(b, /EXTERNAL_FEED_ONLY/);
  must(b, /analyzeEarningsReport|callLLM|pickModelFor|writeFileSync/, 'POST 仍触发生成/写盘', true);
});

check('routes GET /api/ai/earnings/:symbol 走 feed + serveReadonlyCache + NO_FEED/BAD_FEED', () => {
  const m = routes.match(/router\.get\('\/api\/ai\/earnings\/:symbol'[\s\S]*?\n\}\);/);
  if (!m) throw new Error('找不到 GET 路由');
  const b = m[0];
  must(b, /readEarningsFeedDetailed\(symbol\)/);
  must(b, /NO_FEED/);
  must(b, /BAD_FEED/);
  must(b, /serveReadonlyCache\(res/);
  must(b, /policyKey:\s*'ai\.earnings'/);
  must(b, /payload:\s*detail\.feed/);
  must(b, /payload:\s*cached/, '仍引用未定义的 cached', true);
  must(b, /status\(500\)/, 'GET 不应 500', true);
});

check('valuation.js 不再读/注入 earningsReport', () => {
  must(val, /earningsBlock/, '仍含 earningsBlock', true);
  must(val, /sections\.earningsReport/, '仍读 earningsReport', true);
});

check('reportSync 不再调用/定义 invalidateEarningsCache，不 unlink 财报缓存', () => {
  must(reportSync, /invalidateEarningsCache/, '仍含 invalidateEarningsCache', true);
  must(reportSync, /_earnings\.json/, '仍拼 _earnings.json', true);
});

check('deepCharts 前端：无「重新解读」、无 earnings POST；有 NO_FEED/BAD_FEED 与供料标签', () => {
  must(deepCharts, /重新解读/, '仍残留「重新解读」', true);
  must(deepCharts, /_loadEarningsFeed/);
  must(deepCharts, /NO_FEED/);
  must(deepCharts, /BAD_FEED/);
  must(deepCharts, /\/api\/ai\/earnings\/' \+ encodeURIComponent\(symbol\), \{ method: 'GET' \}/);
  must(deepCharts, /外部供料 · 供料方：/);
  const fn = deepCharts.match(/_loadEarningsFeed\(symbol, stockName\) \{[\s\S]*?\n  \},/);
  if (!fn) throw new Error('找不到 _loadEarningsFeed');
  must(fn[0], /method:\s*'POST'|body:\s*JSON\.stringify/, '_loadEarningsFeed 不得 POST', true);
  // A6/F1：NO_FEED、坏供料 else、catch 三分支都必须先删同会话 _aiCache
  const noFeedAt = fn[0].indexOf("data.error === 'NO_FEED'");
  const emptyAt = fn[0].indexOf('_renderEarningsEmpty');
  const badFeedRenderAt = fn[0].indexOf('this._renderEarningsBadFeed(el, symbol, stockName, (data');
  const catchAt = fn[0].indexOf('.catch(');
  const netRenderAt = fn[0].indexOf("code: 'NETWORK_ERROR'");
  if ([noFeedAt, emptyAt, badFeedRenderAt, catchAt, netRenderAt].some(i => i < 0)) throw new Error('找不到 NO_FEED/BAD_FEED/catch 分支定位点');
  const delAt = [...fn[0].matchAll(/delete this\._aiCache\[elKey\]/g)].map(m => m.index);
  if (delAt.length < 3) throw new Error('_loadEarningsFeed 三个失败分支未各自 delete _aiCache[elKey]');
  if (!delAt.some(i => i > noFeedAt && i < emptyAt)) throw new Error('NO_FEED 分支未在渲染空态前清 _aiCache');
  if (!delAt.some(i => i > noFeedAt && i < badFeedRenderAt)) throw new Error('BAD_FEED 分支未在渲染坏供料前清 _aiCache');
  if (!delAt.some(i => i > catchAt && i < netRenderAt)) throw new Error('catch 分支未在渲染前清 _aiCache');
  const ren = deepCharts.match(/renderEarningsReport\(ai, symbol, stockName\) \{[\s\S]*?\n  \},/);
  if (!ren) throw new Error('找不到 renderEarningsReport');
  const renCode = ren[0].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  must(renCode, /_aiCache/, 'renderEarningsReport 仍用 _aiCache 兜底（F1 不得复活旧解读）', true);
  must(ren[0], /ai\.model/, '仍渲染模型名', true);
  must(ren[0], /AI 联网生成|AI 本地解读/, '仍渲染旧模式文案', true);
  must(ren[0], /escapeHtml\(String\(s\.url/, '来源 URL 未转义');
});

check('模板文档含 schemaVersion、字段约束与五段质量契约', () => {
  must(tpl, /earnings-feed-1/);
  must(tpl, /symbol.*stockName.*reportPeriod/s);
  must(tpl, /一、一句话核心结论[\s\S]*五、极简大白话翻译/);
  must(tpl, /累计同比/);
  must(tpl, /身份确认/);
});

check('纯读取层依赖闭包：仅 fs/path/localDate，无 HTTP/LLM/子进程依赖；freshness 关闭空 reportAnchor', () => {
  const feedSrc = read('lib/earningsFeed.js');
  const reqs = [...feedSrc.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map(m => m[1]);
  const allowed = new Set(['fs', 'path', './localDate']);
  if (!reqs.length || reqs.some(r => !allowed.has(r))) throw new Error('earningsFeed 依赖越界: ' + reqs.join(','));
  must(feedSrc, new RegExp('ax' + 'ios|child_process|require\\([\'"]https?[\'"]\\)|callLLM|pickModelFor'), '纯层含越界依赖', true);
  const fresh = read('lib/ai/freshness.js');
  const block = fresh.match(/'ai\.earnings':\s*\{[\s\S]*?\n  \},/);
  if (!block) throw new Error('freshness 缺少 ai.earnings');
  must(block[0], /reportAnchor:\s*true/, 'ai.earnings 仍有 reportAnchor:true', true);
  must(block[0], /reportAnchor:\s*false/, 'ai.earnings 未显式关闭 reportAnchor');
});

(async () => {
  await checkAsync('deepCharts 行为：合法→NO_FEED/BAD_FEED/catch 清 _aiCache，renderEarningsReport(null) 不复活旧解读', async () => {
    const els = {
      deepEarningsReport: { innerHTML: '', querySelector() { return null; } },
      deepEarningsReportTitle: { textContent: '' },
    };
    let nextFetch = () => Promise.reject(new Error('未配置 fetch'));
    const ctx = {
      window: {},
      document: { getElementById: id => els[id] || null },
      fetch: () => nextFetch(),
      console, setTimeout, clearTimeout, Promise, encodeURIComponent,
    };
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(deepCharts + '\n;this.__DeepCharts = DeepCharts;', ctx, { filename: 'deepCharts.js' });
    const dc = ctx.__DeepCharts;
    if (!dc || typeof dc._loadEarningsFeed !== 'function') throw new Error('deepCharts vm 加载失败');
    dc._symbol = '600460';
    const SYM = '600460';
    const KEY = 'earnings_' + SYM;
    const OLD = '旧解读_绝不应在无供料后复活';
    const good = {
      success: true, symbol: SYM, stockName: '士兰微', reportPeriod: '2026年三季报',
      summary: OLD, verdict: '测试', supplier: '测试供料方', feedSource: 'ai_search',
      asOf: '2026-12-18', sources: [{ title: '来源', url: 'https' + '://example.com/x' }],
    };
    const fetchWith = payload => {
      nextFetch = () => Promise.resolve({ json: () => Promise.resolve(payload) });
    };
    const fetchReject = msg => { nextFetch = () => Promise.reject(new Error(msg)); };
    const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
    const load = async () => { dc._loadEarningsFeed(SYM, '士兰微'); await flush(); };

    fetchWith(good);
    await load();
    if (!dc._aiCache || !dc._aiCache[KEY]) throw new Error('合法 feed 未写入 _aiCache');
    if (!els.deepEarningsReport.innerHTML.includes(OLD)) throw new Error('合法 feed 未渲染 summary');

    fetchWith({ success: false, error: 'NO_FEED', unavailable: true, problems: [] });
    await load();
    if (Object.prototype.hasOwnProperty.call(dc._aiCache || {}, KEY)) throw new Error('NO_FEED 后 _aiCache 仍残留旧解读');
    if (!els.deepEarningsReport.innerHTML.includes('暂无外部财报解读供料')) throw new Error('NO_FEED 空态未渲染');
    dc.renderEarningsReport(null, SYM, '士兰微');
    if (els.deepEarningsReport.innerHTML.includes(OLD)) throw new Error('renderEarningsReport(null) 复活旧 summary');
    await flush();
    if (Object.prototype.hasOwnProperty.call(dc._aiCache || {}, KEY)) throw new Error('renderEarningsReport(null) 重取后缓存出现旧内容');
    if (els.deepEarningsReport.innerHTML.includes(OLD)) throw new Error('renderEarningsReport(null) 重取后仍显示旧 summary');
    if (!els.deepEarningsReport.innerHTML.includes('暂无外部财报解读供料')) throw new Error('renderEarningsReport(null) 未回到空态');

    fetchWith(good);
    await load();
    if (!dc._aiCache[KEY]) throw new Error('BAD_FEED 前置成功未写入缓存');
    fetchWith({ success: false, error: 'BAD_FEED', problems: [{ code: 'bad-summary', field: 'summary', message: 'summary 非法' }] });
    await load();
    if (Object.prototype.hasOwnProperty.call(dc._aiCache || {}, KEY)) throw new Error('BAD_FEED 后 _aiCache 仍残留旧解读');
    if (!els.deepEarningsReport.innerHTML.includes('BAD_FEED')) throw new Error('BAD_FEED 未渲染');
    if (els.deepEarningsReport.innerHTML.includes(OLD)) throw new Error('BAD_FEED 后仍显示旧 summary');

    fetchWith(good);
    await load();
    if (!dc._aiCache[KEY]) throw new Error('catch 前置成功未写入缓存');
    fetchReject('boom');
    await load();
    if (Object.prototype.hasOwnProperty.call(dc._aiCache || {}, KEY)) throw new Error('catch 后 _aiCache 仍残留旧解读');
    if (!els.deepEarningsReport.innerHTML.includes('NETWORK_ERROR')) throw new Error('catch 未渲染网络错误');
    if (els.deepEarningsReport.innerHTML.includes(OLD)) throw new Error('catch 后仍显示旧 summary');
  });

  console.log(`\n共 ${pass + fail.length} 项：通过 ${pass}，失败 ${fail.length}`);
  if (fail.length) { fail.forEach(f => console.log(f)); process.exitCode = 1; } else { console.log('全部通过'); }
})();