#!/usr/bin/env node
/**
 * scripts/test_144_cleanup_b.js — 第 144 条 P3 清理节点 B 专项回归
 * 覆盖：静态白名单清理面（无残留本地生成/按钮/三 POST/旧模块）、三 GET 只读与三 POST 404（on/off）、
 * 三张旧缓存 sha256 未变（改前基线 + 动态前后对比）、P3 外块/外标动态展示、M008/M124 不受影响、r95 停用壳。
 * 零真实 LLM、零网络；沙箱台账在 tmp/，不写生产 exam/ 与 data/。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const vm = require('vm');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');

let pass = 0;
const fails = [];
const tests = [];
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fails.push(name + ' :: ' + e.message); console.log('  ✗ ' + name + ' :: ' + e.message); }
}
function checkAsync(name, fn) {
  return (async () => { try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fails.push(name + ' :: ' + e.message); console.log('  ✗ ' + name + ' :: ' + e.message); } })();
}
const assert = (c, m) => { if (!c) throw new Error(m || '期望为真'); };
const eq = (a, b, m) => { if (a !== b) throw new Error((m || '不相等') + `：实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}`); };
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const EP = ['/api/ai/deep-summary', '/api/ai/capital-card-summary', '/api/ai/tech-card-summary'];
const P3 = ['M023', 'M083', 'M036'];
const BASE_600460 = {
  'data/ai_cache/600460_capital_card_summary.json': 'b2dfc743360acb502a7f0a5957295b8d584a9125bd4c4d49488de9a0bec27caf',
  'data/ai_cache/600460_deep_summary.json': 'c4e4d6298c331f5dd3e7a7fb6140495f93b622c35e3f99c771c6f91e6314959e',
  'data/ai_cache/600460_tech_card_summary.json': 'a8181ee691197435cc18257254e9289be9af6bbc6260a124b43e6b344b181980',
};
function snapshotSummaryCaches() {
  const dir = path.join(ROOT, 'data', 'ai_cache');
  return fs.readdirSync(dir).filter((f) => /_(tech_card_summary|capital_card_summary|deep_summary)\.json$/.test(f)).sort()
    .map((f) => f + ' ' + sha(path.join(dir, f)));
}

// ---------- 沙箱（必须在 require routes 之前设置，绝不碰生产 exam/data） ----------
const SANDBOX = path.join(os.tmpdir(), 'test-144-cleanup-b-' + process.pid);
const EXAM_DIR = path.join(SANDBOX, 'exam');
const FEED_DIR = path.join(SANDBOX, 'data', 'feed', 'exam');
const DATA_DIR = path.join(SANDBOX, 'data', 'exam');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(EXAM_DIR, { recursive: true }); fs.mkdirSync(FEED_DIR, { recursive: true }); fs.mkdirSync(DATA_DIR, { recursive: true });
fs.copyFileSync(path.join(ROOT, 'exam', 'modules.json'), path.join(EXAM_DIR, 'modules.json'));
fs.writeFileSync(path.join(EXAM_DIR, 'state-log.jsonl'), '', 'utf8');
process.env.SA_EXAM_DIR = EXAM_DIR; process.env.SA_EXAM_FEED_DIR = FEED_DIR; process.env.SA_EXAM_DATA_DIR = DATA_DIR;

// ---------- 极简 DOM（够用于 examFieldRenderers P3 外块/外标断言） ----------
function FakeEl(tag, attrs = {}) {
  this.tagName = String(tag).toUpperCase(); this.attrs = {}; this.children = []; this.parentNode = null;
  this.style = {}; this.hidden = false; this.disabled = false; this._text = ''; this._html = '';
  for (const k of Object.keys(attrs)) this.attrs[k] = String(attrs[k]);
  if (this.attrs.id) this.id = this.attrs.id;
}
FakeEl.prototype.setAttribute = function (k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); };
FakeEl.prototype.getAttribute = function (k) { return k in this.attrs ? this.attrs[k] : null; };
FakeEl.prototype.removeAttribute = function (k) { delete this.attrs[k]; };
FakeEl.prototype.hasAttribute = function (k) { return k in this.attrs; };
Object.defineProperty(FakeEl.prototype, 'className', { get() { return this.attrs.class || ''; }, set(v) { this.attrs.class = String(v); } });
Object.defineProperty(FakeEl.prototype, 'textContent', { get() { return this._text; }, set(v) { this._text = String(v); } });
Object.defineProperty(FakeEl.prototype, 'innerHTML', { get() { return this._html; }, set(v) { this._html = String(v); this.children = []; } });
FakeEl.prototype.appendChild = function (c) { if (c.parentNode) c.parentNode.children = c.parentNode.children.filter((x) => x !== c); c.parentNode = this; this.children.push(c); return c; };
FakeEl.prototype.insertBefore = function (c, ref) { if (c.parentNode) c.parentNode.children = c.parentNode.children.filter((x) => x !== c); c.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1; if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c; };
FakeEl.prototype.remove = function () { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((x) => x !== this); this.parentNode = null; };
function splitSel(sel) { const out = []; let cur = '', d = 0; for (const ch of String(sel)) { if (ch === '[') d++; if (ch === ']') d--; if (ch === ',' && d === 0) { out.push(cur.trim()); cur = ''; } else cur += ch; } if (cur.trim()) out.push(cur.trim()); return out; }
function simpleMatch(el, token) {
  if (!el || !token) return false;
  if (token.startsWith('.') || token.startsWith('[')) {
    let rest = token;
    while (rest) {
      if (rest[0] === '.') { const m = rest.match(/^\.([\w-]+)/); if (!m || !el.className.split(/\s+/).includes(m[1])) return false; rest = rest.slice(m[0].length); }
      else if (rest[0] === '[') { const m = rest.match(/^\[([^\]=]+)(?:="([^"]*)")?\]/); if (!m) return false; if (m[2] === undefined) { if (!el.hasAttribute(m[1])) return false; } else if (el.getAttribute(m[1]) !== m[2]) return false; rest = rest.slice(m[0].length); }
      else return false;
    }
    return true;
  }
  if (token.startsWith('#')) return el.id === token.slice(1);
  return el.tagName === token.toUpperCase();
}
function matchesFromScope(scope, el, sel) {
  const parts = sel.split(/\s+/).filter(Boolean);
  if (!simpleMatch(el, parts[parts.length - 1])) return false;
  let idx = parts.length - 2, cur = el.parentNode;
  while (idx >= 0 && cur && cur !== scope.parentNode) { if (simpleMatch(cur, parts[idx])) idx--; cur = cur.parentNode; }
  return idx < 0;
}
function scopeQuery(root, sel, all) {
  const out = []; const sels = splitSel(sel);
  const walk = (n) => { for (const c of n.children) { for (const s of sels) { let q = s.trim(); let direct = false; if (q.startsWith(':scope >')) { direct = true; q = q.slice(8).trim(); } else if (q.startsWith(':scope ')) { q = q.slice(7).trim(); } if (direct) { if (simpleMatch(c, q)) { out.push(c); break; } } else if (matchesFromScope(root, c, q)) { out.push(c); break; } } walk(c); } };
  walk(root); return all ? out : (out[0] || null);
}
FakeEl.prototype.querySelector = function (s) { return scopeQuery(this, s, false); };
FakeEl.prototype.querySelectorAll = function (s) { return scopeQuery(this, s, true); };

function makeFixtureDom() {
  const root = new FakeEl('body');
  const mk = (tag, attrs, parent, text) => { const e = new FakeEl(tag, attrs); if (text) e.textContent = text; if (parent) parent.appendChild(e); return e; };
  const techCard = mk('div', { id: 'techSummaryCard', class: 'chart-card large tech-summary-card', 'data-module-id': 'M023' }, root);
  mk('h3', {}, techCard, '技术面总结'); const techBody = mk('div', { id: 'techSummaryBody' }, techCard); mk('div', { id: 'techSummaryNote' }, techCard);
  const capCard = mk('div', { id: 'capSummaryCard', class: 'chart-card large', 'data-module-id': 'M083' }, root);
  mk('h3', {}, capCard, '量能分析'); const capVE = mk('div', { id: 'capVolumeEngine' }, capCard);
  const deepCard = mk('div', { id: 'deepSummaryCard', class: 'chart-card large', 'data-module-id': 'M036' }, root);
  mk('h3', {}, deepCard, '全卡片总结'); const deepSummary = mk('div', { id: 'deepSummary' }, deepCard); mk('div', { class: 'mx-summary' }, deepSummary, '本地旧总结');
  const byId = {}; const idx = (n) => { if (n.attrs.id) byId[n.attrs.id] = n; n.children.forEach(idx); }; idx(root);
  const document = { readyState: 'loading', body: root, documentElement: new FakeEl('html'), getElementById: (id) => byId[id] || scopeQuery(root, '#' + id, false), createElement: (t) => new FakeEl(t), querySelector: (s) => scopeQuery(root, s, false), querySelectorAll: (s) => scopeQuery(root, s, true), addEventListener() {} };
  return { root, document, byId, techCard, techBody, capCard, capVE, deepCard, deepSummary };
}

(async () => {
  console.log('== 第 144 条 P3 清理节点 B 专项回归 ==  node ' + process.version + '\n');

  // ================= A 静态白名单清理面 =================
  check('A1 三个本地模块/三个 POST/前端按钮与触发入口/旧短路函数/登记项全部清理', () => {
    for (const rel of ['lib/ai/techCardSummary.js', 'lib/ai/capitalCardSummary.js', 'lib/ai/deepSummary.js']) assert(!fs.existsSync(path.join(ROOT, rel)), rel + ' 应已删除');
    const files = [];
    const walk = (dir) => { for (const name of fs.readdirSync(dir)) { const fp = path.join(dir, name); const st = fs.statSync(fp); if (st.isDirectory()) walk(fp); else if (/\.(js|html|css)$/.test(name)) files.push(fp); } };
    for (const d of ['lib', 'routes', 'public']) walk(path.join(ROOT, d));
    files.push(path.join(ROOT, 'scripts', 'r95_capital_summary_daily.js'));
    const hits = [];
    const rules = [
      ['旧模块 require', /require\(\s*['"][^'"]*(techCardSummary|capitalCardSummary|deepSummary)(\.js)?['"]\s*\)/],
      ['旧分析函数', /analyze(TechCardSummary|CapitalCardSummary|DeepSummary)\b/],
      ['旧短路函数/模块清单', /\b(localSummaryBlocked|LOCAL_SUMMARY_MODULES|p3SummarySkipped)\b/],
      ['三 POST 路由', /router\.post\(\s*['"]\/api\/ai\/(deep-summary|capital-card-summary|tech-card-summary)['"]/],
      ['前端 POST 三接口', /fetch\(\s*['"]\/api\/ai\/(deep-summary|capital-card-summary|tech-card-summary)['"]\s*,/],
      ['P3 生成按钮/触发函数', /\b(techSummaryRegenBtn|capSummaryRegenBtn|deepSummaryBtn|_triggerCapitalCardSummary|_triggerTechCardSummary|_triggerDeepSummary)\b/],
    ];
    for (const fp of files) {
      const src = fs.readFileSync(fp, 'utf8'); const rel = path.relative(ROOT, fp).replace(/\\/g, '/');
      for (const [label, re] of rules) { const m = src.match(re); if (m) hits.push(rel + ' [' + label + '] ' + m[0]); }
    }
    assert(hits.length === 0, '白名单面仍残留：\n' + hits.join('\n'));
    const routes = read('routes/aiRoutes.js');
    for (const ep of EP) assert((routes.match(new RegExp("router\\.get\\('" + ep + "/:symbol'", 'g')) || []).length === 1, ep + ' GET 不唯一');
    for (const ep of EP) assert(!new RegExp("router\\.post\\('" + ep + "'").test(routes), ep + ' POST 仍存在');
    const gate = require(path.join(ROOT, 'lib', 'examGate'));
    assert(!('localSummaryBlocked' in gate) && !('LOCAL_SUMMARY_MODULES' in gate), 'examGate 仍导出旧短路函数');
    assert(typeof gate.outsourceOn === 'function' && typeof gate.shortCircuitLocalM099 === 'function' && typeof gate.m008LocalCardOn === 'function', 'examGate 其他函数受损');
    const policy = require(path.join(ROOT, 'lib', 'ai', 'modelPolicy'));
    assert(!('deep_summary' in policy.TASKS), 'modelPolicy 仍登记 deep_summary');
    assert(!read('lib/ai/llm.js').includes("'lib/ai/deepSummary.js': 'summary'"), 'llm TASK_BY_CALLER 仍含 deepSummary');
    const p3 = read('lib/ai/p3SummaryCache.js');
    assert(/readDeepSummaryCache/.test(p3) && /readCapitalCardSummaryCache/.test(p3) && /readTechCardSummaryCache/.test(p3), '只读层函数缺失');
    assert(!/require\(['"]\.\/(llm|techCardSummary|capitalCardSummary|deepSummary)['"]\)/.test(p3) && !/writeFile|appendFile|mkdir|unlink|rmSync/.test(p3), 'p3SummaryCache 不得含模型/写盘引用');
    const rd = read('public/js/examFieldRenderers.js');
    const skipBody = rd.slice(rd.indexOf('function shouldSkipLocal(moduleId)'), rd.indexOf('function m008LocalAllowed()'));
    assert(/function shouldSkipLocal\(moduleId\) \{\s*\/\/[^\n]*\n\s*if \(P3_IDS\.includes\(moduleId\)\) return true;/.test(skipBody), 'shouldSkipLocal P3 分支应置前恒 true');
    assert(rd.includes('本地旧缓存（只读，非外部答案）'), '只读文案缺失');
  });

  check('A2 旧模块不可 require、r95 停用壳 CLI 固定输出 exit 0', () => {
    for (const rel of ['lib/ai/techCardSummary.js', 'lib/ai/capitalCardSummary.js', 'lib/ai/deepSummary.js']) {
      let err = null; try { require(path.join(ROOT, rel)); } catch (e) { err = e; }
      assert(err && /MODULE_NOT_FOUND|Cannot find module/.test(String(err.code || err.message)), rel + ' 不应可加载');
    }
    for (const env of [{ EXAM_OUTSOURCE: 'off' }, { EXAM_OUTSOURCE: 'on' }, { EXAM_OUTSOURCE: 'on', SA_EXAM_DIR: path.join(SANDBOX, 'missing') }]) {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'r95_capital_summary_daily.js'), '--dry-run'], { cwd: ROOT, env: Object.assign({}, process.env, env), encoding: 'utf8', timeout: 20000 });
      eq(r.status, 0, 'r95 应 exit 0'); assert(String(r.stdout).includes('local-summary-removed') && String(r.stdout).includes('M083'), 'r95 stdout 缺固定停用提示');
    }
  });

  // ================= B 动态：GET 只读 / POST 404 / 旧缓存未变 / M008 未动 =================
  const cacheSnapBefore = snapshotSummaryCaches();
  check('B0 三张旧缓存 sha256 与改前基线一致（600460）', () => {
    for (const [rel, h] of Object.entries(BASE_600460)) eq(sha(path.join(ROOT, rel)), h, rel + ' sha 与改前不一致');
  });

  await checkAsync('B1 真路由：三 POST 恒 404（on/off）、三 GET 只读 200 且返回旧缓存；M008/aspects 仍 200', async () => {
    const express = require(path.join(ROOT, 'node_modules', 'express'));
    delete require.cache[require.resolve(path.join(ROOT, 'routes', 'aiRoutes.js'))];
    const router = require(path.join(ROOT, 'routes', 'aiRoutes.js'));
    const app = express(); app.use(express.json()); app.use(router);
    const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = 'http://127.0.0.1:' + srv.address().port;
    try {
      for (const envVal of ['on', 'off']) {
        process.env.EXAM_OUTSOURCE = envVal;
        for (const [i, ep] of EP.entries()) {
          const rp = await fetch(base + ep, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: '600460', force: true, cards: [], digest: {} }) });
          eq(rp.status, 404, ep + ' POST 在 ' + envVal + ' 下应 404');
          const rg = await fetch(base + ep + '/600460'); const j = await rg.json();
          eq(rg.status, 200, ep + ' GET 应 200');
          eq(j.success, true, ep + ' GET 应命中旧缓存 success=true：' + JSON.stringify(j).slice(0, 120));
          if (i === 0) assert(typeof j.summary === 'string' && j.summary.length > 0, 'deep-summary GET 缺 summary');
          const key = i === 0 ? 'summary' : 'overall';
          assert(typeof j[key] === 'string' && j[key].length > 0, ep + ' GET 缺 ' + key);
        }
      }
      process.env.EXAM_OUTSOURCE = 'on';
      const ra = await fetch(base + '/api/ai/aspects/600460');
      eq(ra.status, 200, 'M008 /api/ai/aspects 只读 GET 应仍 200');
      const routes = read('routes/aiRoutes.js');
      assert(routes.includes("router.post('/api/ai/aspects'") && routes.includes('m008LocalCardOn'), 'M008/aspects 路由或开关逻辑受损');
    } finally { srv.close(); process.env.EXAM_OUTSOURCE = 'on'; }
  });

  // ================= C 动态：P3 外块/外标（无残留生成按钮） =================
  await checkAsync('C1 examFieldRenderers 动态：有效双阅 feed → 三卡外块+外标+隐藏本地；无效 feed → readonly 无外标；shouldSkipLocal 恒 true', async () => {
    const dom = makeFixtureDom();
    const state = { outsource: true, modules: P3.map((id) => ({ moduleId: id, state: 'done_ext', examId: 'EX-' + id })), feeds: {} };
    const makeResp = (url) => {
      if (url.startsWith('/api/exam/modules') || url.startsWith('/api/exam/state')) return { ok: true, status: 200, json: async () => ({ modules: state.modules, outsource: state.outsource, m008LocalCard: true }) };
      if (url.startsWith('/api/exam/feed/')) {
        const u = new URL('http://x' + url); const moduleId = u.pathname.split('/')[4]; const target = u.searchParams.get('target');
        const entry = state.feeds[moduleId + '|' + target];
        if (!entry) return { ok: false, status: 404, json: async () => ({ ok: false }) };
        return { ok: true, status: entry.status || 200, json: async () => entry.body };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const fetchStub = async (url) => makeResp(String(url));
    const ctx = { window: {}, document: dom.document, fetch: fetchStub, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, encodeURIComponent };
    ctx.window = ctx; ctx.window.document = dom.document;
    vm.runInNewContext(read('public/js/examFieldRenderers.js'), ctx);
    const R = ctx.ExamFieldRenderers;
    const DATE = '2026-12-25';
    for (const id of P3) eq(R.shouldSkipLocal(id), true, id + ' shouldSkipLocal 应恒 true');
    for (const id of P3) {
      state.feeds[id + '|600460'] = { status: 200, body: { ok: true, expired: false, display: true, feed: { moduleId: id, examId: 'EX-' + id, validUntil: '2026-12-28T00:00:00+08:00', fields: { summary: '【外部' + id + '】已校验双阅的测试答案。' }, review: { reviewMode: 'double', reviewers: ['doubao', 'workbuddy'], doublePass: true, dispute: false, result: 'pass' } } } };
    }
    await R.refresh({ symbol: '600460', date: DATE, forceState: true });
    for (const id of P3) {
      eq(R._last.p3[id].mode, 'ext', id + ' 应进入 ext');
      const block = dom.document.getElementById('m' + id.slice(1) + 'ExtRead');
      assert(block && block.hidden === false, id + ' 外块缺失或隐藏');
      eq(block.children[0].textContent, '外部 AI 答案（已校验+双阅）｜非本地判断', id + ' 外块标题');
      eq(block.children[1].textContent, '【外部' + id + '】已校验双阅的测试答案。', id + ' 外块正文');
      const card = id === 'M023' ? dom.techCard : id === 'M083' ? dom.capCard : dom.deepCard;
      eq(card.getAttribute('data-exam-ext-active'), id, id + ' 外标属性');
      const badges = card.querySelectorAll('.exam-badge[data-module-id="' + id + '"]');
      eq(badges.length, 1, id + ' 应恰有 1 个外标'); eq(badges[0].textContent, '外', id + ' 外标文案');
      assert(!dom.document.getElementById('capSummaryRegenBtn') && !dom.document.getElementById('techSummaryRegenBtn') && !dom.document.getElementById('deepSummaryBtn'), 'DOM 不应出现已删生成按钮');
    }
    eq(dom.techBody.hidden, true, 'M023 本地正文应隐藏'); eq(dom.deepSummary.hidden, true, 'M036 本地正文应隐藏');
    // 去掉 M023 有效 feed → readonly、无外标，但本地生成仍恒短路
    delete state.feeds['M023|600460'];
    await R.refresh({ symbol: '600460', date: DATE, forceState: true });
    eq(R._last.p3.M023.mode, 'readonly', 'M023 无有效 feed 应 readonly');
    eq(dom.document.querySelectorAll('.exam-badge[data-module-id="M023"]').length, 0, 'M023 无有效 feed 不得有外标');
    assert(dom.techCard.getAttribute('data-exam-p3-lock') === 'M023' && dom.techBody.hidden === false, 'M023 readonly 锁/本地正文显示不符');
    eq(R.shouldSkipLocal('M023'), true, 'M023 readonly 下仍恒短路');
  });

  await checkAsync('C2 旧缓存 sha256 动态前后完全未变（全部三卡缓存文件）', async () => {
    eq(JSON.stringify(snapshotSummaryCaches()), JSON.stringify(cacheSnapBefore), '三卡旧缓存被改动或删除');
    for (const [rel, h] of Object.entries(BASE_600460)) eq(sha(path.join(ROOT, rel)), h, rel + ' sha 变了');
  });

  await Promise.all(tests);
  try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch (_) {}
  console.log(`\n结果：通过 ${pass} / 失败 ${fails.length}`);
  if (fails.length) { fails.forEach((f) => console.log('  FAIL ' + f)); process.exitCode = 1; }
})().catch((e) => { console.error('测试执行异常:', e); process.exitCode = 1; });
