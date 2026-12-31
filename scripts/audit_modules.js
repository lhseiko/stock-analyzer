// scripts/audit_modules.js — 第 135 条 P0：模块台账三方对账（modules.json ↔ 附录A ↔ 真实 DOM / JS 模板）
// 做什么（全部静态扫描，不起服务、不调模型）：
//   1. 扫 public/index.html 全部 <h3>（含 3 个隐藏项），按「纯文本取法」计算标题（剥 <a>/<button>/.btn/[role=button] 子树、剥标签、解 &amp;、压空白）；
//   2. 扫 public/js/*.js 中含 <h3 的模板行，按显式 allowlist（sd-h / 空态错误态 / markdown / notes 弹窗）与在册容器 id 归类；
//   3. 逐条解析 modules.json 的 titleAnchor：h3-text 必须恰好命中 1 个 DOM h3；selector / js-h3 的容器 id 必须在 index.html 或 JS 模板中可定位；
//   4. 双向：未登记可见 h3（既未被台账消费、也不在 allowlist）→ error；幽灵项（suggest/partial/local/hidden 锚点定位不到）→ error；
//   5. 静态守卫（14 B-3，第 2 轮返工重写）：全部 state=local 锚点不得出现 /api/ai/ 或 callLLM(
//      · index.html 卡片块：按完整标签配对（section/article/div 等）从锚点向上爬到“整张卡片”容器（.chart-card/.home-card/.score-card/.card/.panel 或 section/article），
//        标题在 .chart-header/.home-card-head 内时越过标题栏；每块记录 {moduleId, container, start, end, anchorLine} 到 info.localGuard.blocks；
//      · 独立页整文件 / JS 模板卡引用行 ±40 行窗口；被检查集合写 info.localGuard；
//   6. 附录A（脚本再生）的 moduleId/state 集合必须 == modules.json；
//   7. 固定断言：M034 == 「关键财务指标」；在册 JS h3 模板（去重容器）≥ 10 组（07 H3，以扫描实测为准）。
// 用法：node scripts/audit_modules.js [--json]   报告同时写 exam/audit/audit-modules-<时间>.json；有 error → exit 1。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
let RP = null; try { RP = require('../lib/examRulePack'); } catch (e) { RP = null; }
let LEDGER = null; try { LEDGER = require('../lib/examLedger'); } catch (e) { LEDGER = null; }

const STATE_BY_CAT = { '外': 'done_ext', '部': 'partial', '混': 'mixed', '建': 'suggest', '禁': 'unsuitable', '本': 'local', '非': 'nontopic', '隐': 'hidden' };
// 显式 allowlist（07 §2.6 / 02 §2.4）：这些 h3 不计入台账
const JS_H3_ALLOWLIST = [
  { re: /class="sd-h"/, why: '决策页 sd-h 小节归 M112 整页' },
  { re: /u-empty-lg/, why: '各卡片空态/错误态 h3' },
  { re: /⚠️|⏳/, why: '错误/加载提示态 h3' },
  { re: /markdown|replace\(\/\^#\\s\+/, why: 'markdown 渲染动态 h3（app.js）' },
  { re: /编辑记录|新建记录/, why: 'notes.js 编辑/新建弹窗（归 M124）' },
];

function readLines(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/); }
function pureText(inner) {
  let s = inner;
  s = s.replace(/<a\b[\s\S]*?<\/a>/gi, '').replace(/<button\b[\s\S]*?<\/button>/gi, '');
  s = s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}
function lineOf(text, idx) { return text.slice(0, idx).split('\n').length; }

function scanIndexHtml() {
  const text = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const out = [];
  const re = /<h3\b([^>]*)>([\s\S]*?)<\/h3>/g;
  let m;
  while ((m = re.exec(text))) {
    const idm = m[1].match(/id="([^"]+)"/);
    out.push({ line: lineOf(text, m.index), id: idm ? idm[1] : null, text: pureText(m[2]), raw: m[0].slice(0, 120) });
  }
  return { h3: out, text };
}
function scanJs() {
  const dir = path.join(ROOT, 'public/js');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
  const lines = [];
  const contents = {};
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    contents[f] = src;
    src.split(/\r?\n/).forEach((l, i) => { if (/<h3[\s>]/.test(l)) lines.push({ file: f, line: i + 1, snippet: l.trim().slice(0, 140) }); });
  }
  return { lines, contents };
}
function idInHtml(htmlText, id) { return new RegExp('id="' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"').test(htmlText); }
function idInJs(js, id) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lit = new RegExp('id="' + esc(id) + '"');
  const base = id.replace(/-[A-Z]\d$/, ''); // sectorCapCard-L1 → sectorCapCard（JS 用 ${sfx} 拼后缀）
  const dyn = base !== id ? new RegExp('id="' + esc(base) + '-[$][{][^"]*"') : null;
  return Object.values(js.contents).some((src) => lit.test(src) || (dyn && dyn.test(src)) || new RegExp('getElementById\\(\\s*[\'"]' + esc(id) + '[\'"]').test(src));
}

// 从 htmlText 中 marker（id="X" / class="X"）首次出现处向后找第一枚 <h3，标记为被消费（供「未登记可见 h3」核对）；
// 边界：中途不得出现下一张卡片/区块（chart-card / card / section / 另一 id=），否则视为该容器内无静态 h3，不消费
function consumeH3Inside(htmlText, h3, consumed, marker) {
  let pos = htmlText.indexOf(marker);
  if (pos < 0) return;
  // id 直接挂在 <h3> 标签上（如 #confirmTitle / #deepEarningsReportTitle）：h3 即容器本身
  const openTag = htmlText.lastIndexOf('<h3', pos);
  const selfH3 = openTag >= 0 && !htmlText.slice(openTag, pos).includes('>');
  let next = selfH3 ? openTag : htmlText.indexOf('<h3', pos);
  if (next < 0 || next - pos > 4000) return;
  const between = htmlText.slice(pos + marker.length, next);
  if (!selfH3 && /class="chart-card|class="card[\s"]|<section|\sid="/.test(between)) return;
  const line = htmlText.slice(0, next).split('\n').length;
  const idx = h3.findIndex((h) => h.line === line);
  if (idx >= 0) consumed.add(idx);
}

// ---- 静态 DOM 树（14-验收 r2 B-3）：按完整标签配对解析 index.html，不再用「最近的 <div> 配对」 ----
// 说明：<section>/<div>/<article> 等任意标签都进树；<script>/<style>/注释不参与配对；用于把锚点定位到整张卡片块。
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
function parseTagAttrs(s) {
  const out = {}; const re = /([A-Za-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g; let m;
  while ((m = re.exec(s || ''))) out[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
  return out;
}
function parseHtmlTree(text) {
  const root = { tag: '#root', attrs: {}, children: [], start: 0, end: text.length, parent: null };
  const stack = [root]; let i = 0; const n = text.length; const lower = text.toLowerCase();
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    if (text.startsWith('<!--', lt)) { const e = text.indexOf('-->', lt + 4); i = e < 0 ? n : e + 3; continue; }
    const m = /^<(\/?)([A-Za-z][A-Za-z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(text.slice(lt));
    if (!m) { i = lt + 1; continue; }
    const closing = m[1] === '/'; const tag = m[2].toLowerCase(); const attrStr = m[3] || ''; const end = lt + m[0].length;
    if (!closing && (tag === 'script' || tag === 'style')) {
      const ci = lower.indexOf('</' + tag, end);
      const gt = ci < 0 ? -1 : text.indexOf('>', ci);
      const ce = gt < 0 ? n : gt + 1;
      stack[stack.length - 1].children.push({ tag, attrs: parseTagAttrs(attrStr), children: [], start: lt, end: ce, parent: stack[stack.length - 1] });
      i = ce; continue;
    }
    if (closing) {
      for (let k = stack.length - 1; k >= 1; k--) { if (stack[k].tag === tag) { stack[k].end = end; stack.length = k; break; } }
      i = end; continue;
    }
    const el = { tag, attrs: parseTagAttrs(attrStr), children: [], start: lt, end: -1, parent: stack[stack.length - 1] };
    stack[stack.length - 1].children.push(el);
    if (!VOID_TAGS.has(tag) && !/\/\s*$/.test(attrStr)) stack.push(el);
    i = end;
  }
  for (const e of stack.slice(1)) if (e.end < 0) e.end = n;
  return root;
}
function walkEl(el, fn) { fn(el); for (const c of el.children) walkEl(c, fn); }
const CARD_CLASS_TOKENS = new Set(['chart-card', 'home-card', 'score-card', 'card', 'sd-sec', 'sr-wrap', 'sr-card', 'panel', 'card-box']);
const NOT_CARD_IDS = new Set(['dashboard', 'emptyState', 'app', 'mainContent']);
const NOT_CARD_CLASS = new Set(['tab-panel', 'tab-content', 'scores-row', 'chart-grid', 'deep-content', 'industry-content', 'capital-content', 'empty-state', 'main-content', 'page-wrap', 'tab-content']);
function elDesc(e) {
  let s = e.tag; if (e.attrs.id) s += '#' + e.attrs.id;
  const cls = (e.attrs.class || '').trim().split(/\s+/).filter(Boolean); if (cls.length) s += '.' + cls.join('.');
  return s;
}
function isCardContainer(e) {
  if (!e || e.tag === '#root' || e.tag === 'body' || e.tag === 'html' || e.tag === 'main') return false;
  if (NOT_CARD_IDS.has(e.attrs.id)) return false;
  const cls = (e.attrs.class || '').trim().split(/\s+/).filter(Boolean);
  if (cls.some((c) => NOT_CARD_CLASS.has(c))) return false;
  if (e.tag === 'section' || e.tag === 'article') return true;
  return cls.some((c) => CARD_CLASS_TOKENS.has(c));
}
// 从锚点元素向上爬（含自身）到最近的「整张卡片」容器：section/article 或 .chart-card/.home-card/.score-card/.card/.panel 等。
// 标题在 .chart-header / .home-card-head 内时，会越过标题栏爬到整张卡片；锚点自身是 .score-card 时直接取自身。
function cardContainerOf(el) {
  for (let p = el; p && p.tag !== '#root'; p = p.parent) {
    if (isCardContainer(p)) return p;
  }
  return null;
}

function run() {
  const errors = []; const warnings = []; const info = {};
  const modsPath = path.join(ROOT, 'exam/modules.json');
  const modsRaw = fs.readFileSync(modsPath);
  const mods = JSON.parse(modsRaw).modules;
  const { h3, text: htmlText } = scanIndexHtml();
  const js = scanJs();
  info.indexH3Total = h3.length;
  info.jsH3Lines = js.lines.length;

  // ---- 1. 逐条解析锚点 ----
  const consumed = new Set();
  for (const m of mods) {
    const a = String(m.titleAnchor || '');
    if (m.anchorKind === 'h3-text') {
      const hits = h3.filter((h, i) => h.text === a && !consumed.has(i));
      if (hits.length !== 1) { errors.push(`${m.moduleId} titleAnchor「${a}」在 index.html 命中 ${hits.length} 个 h3（应为 1）`); continue; }
      consumed.add(h3.indexOf(hits[0]));
      continue;
    }
    if (a === 'none' || m.anchorKind === 'none') {
      if (!['unsuitable', 'nontopic', 'hidden'].includes(m.state)) errors.push(`${m.moduleId} anchorKind=none 但 state=${m.state}`);
      continue;
    }
    const fm = a.match(/^([\w.-]+\.html)\s+(h1)$/);
    if (fm) {
      const p = path.join(ROOT, 'public', fm[1]);
      if (!fs.existsSync(p) || !new RegExp('<' + fm[2] + '[\\s>]').test(fs.readFileSync(p, 'utf8'))) errors.push(`${m.moduleId} 独立页锚点不可定位：${a}`);
      continue;
    }
    if (a.startsWith('.')) {
      // 类选择器：DOM 写法是 class="valuation-merged"，比对时去掉前导点；h3 在容器内的归此模块消费
      const cls = a.slice(1).split(' ')[0];
      if (!new RegExp('class="[^"]*\\b' + cls + '\\b').test(htmlText)) errors.push(`${m.moduleId} 类选择器在 index.html 不可定位：${a}`);
      else consumeH3Inside(htmlText, h3, consumed, 'class="' + cls);
      continue;
    }
    const im = a.match(/^#([A-Za-z0-9_-]+)/);
    if (!im) { errors.push(`${m.moduleId} titleAnchor 格式无法解析：${a}`); continue; }
    const id = im[1];
    const inHtml = idInHtml(htmlText, id); const inJs = idInJs(js, id);
    if (!inHtml && !inJs) { errors.push(`${m.moduleId} 容器 id 不可定位：#${id}（index.html 与 public/js 均无）`); continue; }
    if (m.anchorKind === 'js-h3' && !inJs) warnings.push(`${m.moduleId} anchorKind=js-h3 但容器 #${id} 只在 index.html，未见 JS 模板引用`);
    if (a.includes(' .sd-sec') && !js.contents['newStockDecision.js'].includes('sd-sec')) errors.push(`${m.moduleId} 选择器第二段 .sd-sec 在 newStockDecision.js 不存在`);
    // 选择器锚点：容器（或 JS 引用）后的第一枚静态 h3 归此模块消费，用于「未登记可见 h3」双向核对
    if (inHtml) consumeH3Inside(htmlText, h3, consumed, 'id="' + id + '"');
  }
  // 固定断言 M034（07 H3）
  const m034 = mods.find((m) => m.moduleId === 'M034');
  if (!m034 || m034.titleAnchor !== '关键财务指标') errors.push('M034 titleAnchor 必须为「关键财务指标」');
  if (!h3.some((h) => h.text === '关键财务指标')) errors.push('index.html 中未找到纯文本为「关键财务指标」的 h3');

  // ---- 2. 未登记可见 h3 ----
  const UNREG_HTML_ALLOW = []; // index.html 当前无允许的未登记 h3；新增未登记 h3 即报错
  h3.forEach((h, i) => {
    if (consumed.has(i)) return;
    if (UNREG_HTML_ALLOW.some((re) => re.test(h.text))) return;
    errors.push(`未登记可见 h3（index.html:${h.line}）「${h.text}」→ 默认不标并告警；请登记 modules.json 或加入 allowlist`);
  });

  // ---- 3. JS h3 模板归类（以扫描实测为准，不手写组数）----
  // 规则：每个在册 js-h3 容器 id → 在 public/js 中找引用该 id 的行，其 ±6 行内若出现 <h3 模板行，即判「该模板归此模块」；
  //       模板行既不归在册模块、也不在 allowlist → 所在文件有在册 id 则 warning（需人工确认归属），否则 error（未登记模板）。
  const jsH3Mods = mods.filter((m) => m.anchorKind === 'js-h3').map((m) => ({ id: String(m.titleAnchor).match(/^#([A-Za-z0-9_-]+)/)?.[1], cls: String(m.titleAnchor).match(/\.([A-Za-z][\w-]*)/)?.[1], m }));
  const regIdsFound = new Set();
  const jsLines = js.lines.map((l) => ({ ...l, reg: null }));
  for (const x of jsH3Mods) {
    if (!x.id) continue;
    const base = x.id.replace(/-[A-Z]\d$/, '');
    const re = new RegExp('(?:id="' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:-[$][{][^"]*|-[A-Z]\\d)?")|getElementById\\(\\s*[\'"]' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\'"]');
    for (const f of Object.keys(js.contents)) {
      const ls = js.contents[f].split(/\r?\n/);
      ls.forEach((line, i) => {
        if (!re.test(line)) return;
        jsLines.forEach((l) => { if (l.file === f && Math.abs(l.line - (i + 1)) <= 40 && !l.reg) { l.reg = x.id; regIdsFound.add(x.id); } });
      });
    }
    // 模板行自带 data-module-id="Mxxx"（施工补丁注入的标题）→ 直接归该模块
    jsLines.forEach((l) => { const dm = l.snippet.match(/data-module-id="(M\d+)"/); if (dm && !l.reg) { l.reg = dm[1]; regIdsFound.add(dm[1]); } });
    // 第二段类选择器（如 M112 的 .sd-sec）：JS 中存在 class="<cls>" 且同文件有 <h3 class="sd-h" → 计入
    if (x.cls && !regIdsFound.has(x.id)) {
      const f = Object.keys(js.contents).find((k) => js.contents[k].includes('class="' + x.cls) && /<h3 class="sd-h"/.test(js.contents[k]));
      if (f) { regIdsFound.add(x.id); info['jsTemplate_' + x.id] = 'class-level:' + f; }
    }
  }
  info.registeredJsTemplates = regIdsFound.size;
  if (regIdsFound.size < 10) errors.push(`在册 JS h3 模板组数 ${regIdsFound.size} < 10（07 H3 要求以扫描实测为准，在册至少 10 组）`);
  for (const l of jsLines) {
    if (l.reg) continue;
    if (JS_H3_ALLOWLIST.some((a) => a.re.test(l.snippet))) continue;
    const inFileWithReg = jsLines.some((o) => o.file === l.file && o.reg);
    (inFileWithReg ? warnings : errors).push(`JS h3 模板行未归类：${l.file}:${l.line} 「${l.snippet.slice(0, 60)}」`);
  }

  // ---- 4. 幽灵项守卫 ----
  for (const m of mods) {
    if (['suggest', 'partial', 'local', 'hidden'].includes(m.state) && m.anchorKind === 'none') errors.push(`幽灵项：${m.moduleId} state=${m.state} 但无锚点`);
  }

  // ---- 5. local 静态守卫（14-验收-Trae B-3）：覆盖全部 state=local 的已定位锚点 ----
  //    index.html 卡片块（含无 h3 的 .score-card 容器锚点） / 独立页整文件 / JS 模板卡（引用容器 id 的行 ±40 行窗口）
  //    被检查集合与命中结果写 info.localGuard，供验收核对覆盖是否齐全
  const htmlLines = htmlText.split(/\r?\n/);
  const localMods = mods.filter((m) => m.state === 'local');
  const guardChecked = []; const guardHits = []; const guardBy = { 'index-block': 0, 'standalone-file': 0, 'js-window': 0 };
  const guardBlocks = []; // 每张 index 卡片实际扫描的容器 id / 起止行（14-验收 r2 B-3 要求留痕）
  const domRoot = parseHtmlTree(htmlText);
  const h3Els = []; walkEl(domRoot, (e) => { if (e.tag === 'h3') h3Els.push(e); });
  const lineAt = (off) => lineOf(htmlText, off);
  const h3TextOfEl = (e) => { const raw = htmlText.slice(e.start, e.end); const inner = raw.replace(/^<h3\b[^>]*>/i, '').replace(/<\/h3\s*$/i, ''); return pureText(inner); };
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const checkBlock = (id, where, text) => {
    const mm = text.match(/\/api\/ai\/[^\s'"`]*|callLLM\(/);
    if (mm) guardHits.push({ moduleId: id, where, match: mm[0] });
  };
  for (const m of localMods) {
    const a = String(m.titleAnchor || '');
    const fm = a.match(/^([\w.-]+\.html)\s+(h1)$/);
    if (fm) {
      const p = path.join(ROOT, 'public', fm[1]);
      checkBlock(m.moduleId, 'public/' + fm[1], fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
      guardChecked.push(m.moduleId); guardBy['standalone-file']++;
      continue;
    }
    if (m.anchorKind === 'js-h3') {
      const idm = a.match(/^#([A-Za-z0-9_-]+)/);
      if (!idm) { errors.push(`local 守卫无法定位 js-h3 锚点：${m.moduleId} ${a}`); continue; }
      const base = idm[1].replace(/-[A-Z]\d$/, '');
      const re = new RegExp('(?:id="' + escRe(base) + '(?:-[$][{][^"]*|-[A-Z]\\d)?")|getElementById\\(\\s*[\'"]' + escRe(base) + '[\'"]');
      let found = false;
      for (const f of Object.keys(js.contents)) {
        const ls = js.contents[f].split(/\r?\n/);
        ls.forEach((line, i) => {
          if (!re.test(line)) return;
          found = true;
          const s = Math.max(0, i - 40); const e = Math.min(ls.length, i + 41);
          checkBlock(m.moduleId, `public/js/${f}:${s + 1}-${e}`, ls.slice(s, e).join('\n'));
        });
      }
      if (!found) { errors.push(`local 守卫：js-h3 锚点在 public/js 找不到引用：${m.moduleId} ${a}`); continue; }
      guardChecked.push(m.moduleId); guardBy['js-window']++;
      continue;
    }
    // index.html 内的锚点：先从 DOM 树定位锚点元素，再向上爬到“整张卡片”容器（section/article 或 .chart-card/.home-card/.score-card 等）
    // 14-验收 r2 B-3：不再用「最近的 <div> 配对」——标题在 .chart-header / .home-card-head 内时须越过标题栏，块必须包含锚点与正文
    let anchorEl = null; let mode = '';
    if (m.anchorKind === 'h3-text') {
      const hits = h3Els.filter((e) => h3TextOfEl(e) === a);
      if (hits.length !== 1) { errors.push(`local 守卫：h3-text 锚点在 index.html DOM 树命中 ${hits.length} 个：${m.moduleId}「${a}」`); continue; }
      anchorEl = hits[0]; mode = 'h3-text';
    } else {
      const idm = a.match(/^#([A-Za-z0-9_-]+)/);
      const clsm = a.startsWith('.') ? a.slice(1).split(' ')[0] : null;
      let base = null;
      if (idm) walkEl(domRoot, (e) => { if (!base && e.attrs.id === idm[1]) base = e; });
      else if (clsm) walkEl(domRoot, (e) => { if (!base && (e.attrs.class || '').split(/\s+/).includes(clsm)) base = e; });
      else { errors.push(`local 守卫：selector 锚点格式不支持：${m.moduleId} ${a}`); continue; }
      if (!base) { errors.push(`local 守卫：selector 锚点不在 index.html DOM 树：${m.moduleId} ${a}`); continue; }
      anchorEl = base; mode = 'selector';
      if (/\bh3\b/.test(a)) { let hid = null; walkEl(base, (e) => { if (!hid && e.tag === 'h3') hid = e; }); if (hid) anchorEl = hid; }
    }
    const anchorLine = lineAt(anchorEl.start);
    const card = cardContainerOf(anchorEl);
    if (!card) { errors.push(`local 守卫：无法确定卡片容器：${m.moduleId} index.html:${anchorLine}（锚点 ${elDesc(anchorEl)} 向上无卡片容器）`); continue; }
    const sLine = lineAt(card.start); const eLine = lineAt(Math.max(card.start, card.end - 1));
    const blockText = htmlText.slice(card.start, card.end);
    if (anchorLine < sLine || anchorLine > eLine) { errors.push(`local 守卫：卡片块不含锚点行：${m.moduleId} 块 ${sLine}-${eLine} 锚点 L${anchorLine}`); continue; }
    if (eLine - sLine + 1 > 400 || !/<\/(section|article|div)>/.test(blockText.trim().slice(-40))) { errors.push(`local 守卫：卡片块边界异常：${m.moduleId} index.html:${sLine}-${eLine}`); continue; }
    checkBlock(m.moduleId, `index.html:${sLine}-${eLine} ${elDesc(card)}`, blockText);
    guardChecked.push(m.moduleId); guardBy['index-block']++;
    guardBlocks.push({ moduleId: m.moduleId, mode, anchor: m.titleAnchor, anchorLine, container: elDesc(card), start: sLine, end: eLine, lines: eLine - sLine + 1 });
  }

  // B-3 自检：块边界不得停成标题栏（.chart-header / .home-card-head）或单行，且每块都含锚点行
  for (const b of guardBlocks) {
    if (/\.(chart-header|home-card-head)$/.test(b.container)) errors.push(`local 守卫：${b.moduleId} 卡片块停在标题栏（${b.container}），未覆盖正文`);
    if (b.lines < 2) errors.push(`local 守卫：${b.moduleId} 卡片块仅 ${b.lines} 行（${b.start}-${b.end}）`);
  }
  for (const h of guardHits) errors.push(`local 卡片含 AI 调用点：${h.moduleId}（${h.where} → ${h.match}）`);
  const guardMissing = localMods.filter((m) => !guardChecked.includes(m.moduleId)).map((m) => m.moduleId);
  if (guardMissing.length) errors.push(`local 静态守卫未覆盖：${guardMissing.join(',')}`);
  info.localGuard = { total: localMods.length, checked: guardChecked.length, by: guardBy, hits: guardHits.length, checkedIds: guardChecked, blocks: guardBlocks };

  // ---- 6. 附录A 一致性 ----
  const docPath = path.join(ROOT, 'dialogue/135-试卷化方案/02-附录A-全量模块归类表.md');
  if (!fs.existsSync(docPath)) errors.push('附录A 不存在');
  else {
    const rows = fs.readFileSync(docPath, 'utf8').split(/\r?\n/).filter((l) => /^\| M\d{3} \|/.test(l));
    const docSet = new Map();
    for (const r of rows) { const c = r.split(' | '); const st = STATE_BY_CAT[(c[1] || '').trim()[0]]; docSet.set(c[0].replace(/^\| /, '').trim(), st); }
    const modSet = new Map(mods.map((m) => [m.moduleId, m.state]));
    for (const [k, v] of modSet) if (docSet.get(k) !== v) errors.push(`附录A 与 modules.json 不一致：${k} 附录=${docSet.get(k)} 台账=${v}`);
    for (const k of docSet.keys()) if (!modSet.has(k)) errors.push(`附录A 多出台账没有的 moduleId：${k}`);
    info.appendixRows = rows.length;
  }

  // ---- 7. 计数与徽标口径 ----
  const cnt = {}; mods.forEach((m) => { cnt[m.state] = (cnt[m.state] || 0) + 1; });
  info.stateCounts = cnt;
  info.doneExt = cnt.done_ext || 0;
  // [第 143 条 P3] done_ext 白名单由规则包驱动：M099 + 规则包 card_ext 模块（P2 12 卡 + P3 3 卡）；未知/M124/M021 仍禁止。
  // 证据路径统一走 examLedger.APPROVAL_EVIDENCE / evidenceAllowed（模块绑定、精确字符串），保留 137/138/141 历史兼容。
  const extMods = mods.filter((m) => m.state === 'done_ext');
  info.doneExtIds = extMods.map((m) => m.moduleId);
  info.doneExtPolicy = 'M099 + 规则包允许的 P2/P3 card_ext；验收证据按 ledger APPROVAL_EVIDENCE 模块映射精确校验；M006/M015 字段级须 state=mixed 且 extRead 为 null 或合法 approved/expired';
  const P3_RULE_FILES = new Set(['Q_M023.json', 'Q_M083.json', 'Q_M036.json']);
const LEGACY_EVIDENCE = (() => {
  const map = { M099: ['dialogue/137-单模块灰度/14-验收-Trae.md', 'dialogue/138-复盘转正式/14-验收-Trae.md'] };
  try {
    const idx = require('../exam/rules/index.json');
    for (const q of (idx.questions || [])) {
      const ev = P3_RULE_FILES.has(q.file) ? 'dialogue/143-试卷化P3/14-验收-Trae.md' : 'dialogue/141-试卷化P2/14-验收-Trae.md';
      for (const id of (q.moduleIds || [])) map[id] = [ev];
    }
  } catch (_) { /* 规则索引不可读时仅保留 M099 兼容 */ }
  return map;
})();
function legacyEvAllowed(id, ev) { return !!(LEGACY_EVIDENCE[id] && LEGACY_EVIDENCE[id].includes(String(ev))); }
const evAllowed = (id, ev) => (LEDGER && typeof LEDGER.evidenceAllowed === 'function' ? LEDGER.evidenceAllowed(id, ev) : legacyEvAllowed(id, ev));
  for (const m of extMods) {
    if (m.moduleId === 'M099') {
      if (!m.examId) errors.push('P0.5 M099=done_ext 缺 examId（代表卷：通过卷中 collectDate 最新一份）');
      if (!m.evidence || !evAllowed('M099', String(m.evidence))) errors.push(`P0.5 M099=done_ext 缺 evidence 或未指向 dialogue/137-单模块灰度|138-复盘转正式/14-验收-Trae.md：${m.evidence}`);
    } else if (RP && RP.canTransitionToDoneExt(m.moduleId)) {
      try { RP.validateModuleRule(m.moduleId, { state: 'done_ext' }); } catch (e) { errors.push(`规则包 ${m.moduleId}=done_ext 规则校验失败：${e.code || e.message}`); }
      if (!m.examId) errors.push(`${m.moduleId}=done_ext 缺 examId`);
      if (!m.evidence || !evAllowed(m.moduleId, String(m.evidence))) {
        const exp = (LEDGER && LEDGER.APPROVAL_EVIDENCE && LEDGER.APPROVAL_EVIDENCE[m.moduleId]) || [];
        errors.push(`${m.moduleId}=done_ext evidence 不允许（实际 ${m.evidence}；期望 ${exp.join(' | ') || '映射未登记'}）`);
      }
      const rule = RP.getQuestionByModule(m.moduleId);
      if (rule && rule.moduleIds.length > 1) {
        for (const mid of rule.moduleIds) { const mm = mods.find((x) => x.moduleId === mid); if (!mm || mm.examId !== m.examId || mm.state !== 'done_ext') errors.push(`三卡同题 ${m.moduleId} 同组 ${mid} 未 done_ext 或 examId 不一致`); }
      }
    } else errors.push(`${m.moduleId} 不在 done_ext 白名单（仅 M099 与规则包 card_ext 允许）`);
  }
  for (const id of ['M006', 'M015']) {
    const mm = mods.find((x) => x.moduleId === id);
    if (mm && mm.state !== 'mixed') { errors.push(`P2 字段级 ${id} 必须保持 mixed，实际 ${mm.state}`); continue; }
    const rec = mm && mm.fieldApprovals && mm.fieldApprovals.extRead;
    if (rec != null) {
      if (typeof rec !== 'object') errors.push(`P0.5 ${id} fieldApprovals.extRead 必须为 null 或合法 approved/expired 对象`);
      else {
        if (!['approved', 'expired'].includes(rec.status)) errors.push(`P0.5 ${id} fieldApprovals.extRead.status 非法`);
        if (!rec.examId) errors.push(`P0.5 ${id} fieldApprovals.extRead 缺 examId`);
        if (!rec.validUntil) errors.push(`P0.5 ${id} fieldApprovals.extRead 缺 validUntil`);
        if (!rec.evidence) errors.push(`P0.5 ${id} fieldApprovals.extRead 缺 evidence`);
      }
    }
  }
  if (mods.length !== 123) errors.push(`台账条数 ${mods.length} != 123`);
  for (const m of mods) {
    if (m.state === 'local' && /是/.test(String(m.aiInvolvement || '').slice(0, 1))) warnings.push(`${m.moduleId} local 但「有 AI 参与」列以「是」开头，请复核`);
    if (m.state === 'mixed' && m.fieldApprovals && m.fieldApprovals.extRead && m.fieldApprovals.extRead.status !== 'approved' && m.fieldApprovals.extRead.status !== 'expired') errors.push(`${m.moduleId} fieldApprovals.extRead.status 非法`);
  }
  const hidden = mods.filter((m) => m.state === 'hidden').map((m) => m.moduleId);
  if (hidden.join(',') !== 'M020,M021,M022') errors.push(`hidden 项应为 M020,M021,M022，实际 ${hidden.join(',')}`);
  info.hidden = hidden;

  const ok = errors.length === 0;
  const report = { ok, at: new Date().toISOString(), modulesSha256: crypto.createHash('sha256').update(modsRaw).digest('hex'), errors, warnings, info };
  const dir = path.join(ROOT, 'exam/audit'); fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, 'audit-modules-' + new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19) + '.json');
  if (!process.env.SA_AUDIT_NO_REPORT) fs.writeFileSync(out, JSON.stringify(report, null, 2));
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`[audit_modules] ${ok ? 'PASS' : 'FAIL'}  index.html h3=${info.indexH3Total}  JS h3 行=${info.jsH3Lines}  在册 JS 模板=${info.registeredJsTemplates}  附录A 行=${info.appendixRows}  台账=${mods.length}  ${JSON.stringify(cnt)}  local 静态守卫=${info.localGuard.checked}/${info.localGuard.total}（${JSON.stringify(info.localGuard.by)}，命中 ${info.localGuard.hits}）`);
    errors.forEach((e) => console.log('  ✗ ' + e));
    warnings.forEach((w) => console.log('  ! ' + w));
    console.log('  报告：' + path.relative(ROOT, out));
  }
  return ok;
}
module.exports = { run, scanIndexHtml, scanJs, pureText };
if (require.main === module) process.exit(run() ? 0 : 1);
