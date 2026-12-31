// scripts/bootstrap_modules_json.js — 第 135 条 P0 一次性引导脚本
// 作用：由《02-附录A-全量模块归类表.md》v8 首次生成 exam/modules.json（123 条 = 120 可见 + 3 hidden），
//       并按 07-最终方案.md v1 §2.3 H3 更正锚点、§2.1 H1 落 fieldApprovals schema。
// 用后即止：此后 exam/modules.json 是唯一真源（只由 lib/examLedger.js 的 setModuleState 写），
//          附录A 改由 scripts/gen_modules_doc.js 从 modules.json 再生，不再手改。
// 零 LLM：不 require 任何模型模块。  用法：node scripts/bootstrap_modules_json.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
// 附录A v8 原件在首次再生后已由脚本快照替代；引导脚本优先读施工前备份（tmp/r135-before/），保证可复现
const APPX_LIVE = path.join(ROOT, 'dialogue', '135-试卷化方案', '02-附录A-全量模块归类表.md');
const APPX_BAK = path.join(ROOT, 'tmp', 'r135-before', 'dialogue__135-试卷化方案__02-附录A-全量模块归类表.md');
const APPX = fs.existsSync(APPX_BAK) ? APPX_BAK : APPX_LIVE;
const OUT = path.join(ROOT, 'exam', 'modules.json');
const EXPECT_APPX_SHA = '3b403fa623af2fa89280b3199ebb9a26947d1e7fc8dee3d968c3d61a45152313';

const raw = fs.readFileSync(APPX);
const sha = crypto.createHash('sha256').update(raw).digest('hex');
if (sha !== EXPECT_APPX_SHA) { console.error('附录A sha 不符，拒绝生成：', sha); process.exit(1); }

const STATE_BY_PREFIX = { '本': 'local', '建': 'suggest', '部': 'partial', '混': 'mixed', '非': 'nontopic', '禁': 'unsuitable', '隐': 'hidden' };
const clean = (s) => s.replace(/\s+/g, ' ').trim();

// ---- 07 H3 / H1 / 位置 覆盖表（moduleId → { titleAnchor, anchorKind, page?, title? }）----
// anchorKind: h3-text（index.html 静态 h3 纯文本）| selector（稳定容器/选择器）| js-h3（JS 模板注入 h3 的容器选择器）| none（无独立卡片）
const OV = {
  // 无 h3 卡片（个股页顶部 #dashboard）
  M001: { titleAnchor: '#techScoreCard', anchorKind: 'selector', page: '个股页顶部', title: '技术面评分' },
  M002: { titleAnchor: '#fundScoreCard', anchorKind: 'selector', page: '个股页顶部', title: '基本面评分' },
  M003: { titleAnchor: '#capitalScoreCard', anchorKind: 'selector', page: '个股页顶部', title: '资金热度' },
  M004: { titleAnchor: '#hotTopicsCard', anchorKind: 'selector', page: '个股页顶部', title: '🔥 个股近期热点' },
  M005: { titleAnchor: '#industryScoreCard', anchorKind: 'selector', page: '个股页顶部', title: '行业政策评分' },
  M006: { titleAnchor: '#samedayCard', anchorKind: 'selector', page: '个股页顶部', title: '短期行情' },
  M007: { titleAnchor: '#longtermCard', anchorKind: 'selector', page: '个股页顶部', title: '长期行情' },
  M008: { titleAnchor: '#aspectCard', anchorKind: 'selector', page: '个股页顶部', title: '最大亮点 / 雷点' },
  // 首页
  M009: { titleAnchor: '#homeSentimentPanel h3', anchorKind: 'selector', page: '首页' },
  M015: { titleAnchor: '#homeHotTopicsCard h3', anchorKind: 'selector', page: '首页' },
  // 个股页常驻 / 简介隐藏项 / 技术面
  M019: { titleAnchor: '#klineCard h3', anchorKind: 'selector', page: '个股页上方常驻' },
  M022: { titleAnchor: '#futuresPanel h3', anchorKind: 'selector', page: '个股·简介' },
  // 深度分析
  M037: { titleAnchor: '.valuation-merged', anchorKind: 'selector', page: '个股·深度分析' },
  M038: { titleAnchor: '#deepEarningsReportTitle', anchorKind: 'selector', page: '个股·深度分析' },
  M097: { titleAnchor: '#deepExternalClaimsCard', anchorKind: 'selector', page: '个股·深度分析' },
  // 基本面：M034 的 h3 含 <button id="growthCaliberBtn">口径：单季</button>，按纯文本取法剥掉 → 「关键财务指标」（07 H3）
  M034: { titleAnchor: '关键财务指标', anchorKind: 'h3-text', page: '个股·基本面', title: '关键财务指标' },
  // 行业分析
  M078: { titleAnchor: '#indFuturesCard h3', anchorKind: 'selector', page: '个股·行业分析' },
  M080: { titleAnchor: '#indProsperityCard h3', anchorKind: 'selector', page: '个股·行业分析' },
  M081: { titleAnchor: '#indCompanyReportCard h3', anchorKind: 'selector', page: '个股·行业分析' },
  M082: { titleAnchor: '#indIndustryReportCard h3', anchorKind: 'selector', page: '个股·行业分析' },
  // 资金量能
  M083: { titleAnchor: '#capConclusionBlock', anchorKind: 'js-h3', page: '个股·资金量能' }, // app.js:3394 JS 注入的页顶结论块
  // 全局弹窗
  M094: { titleAnchor: '#confirmTitle', anchorKind: 'selector', page: '个股·记录/全局弹窗' },
  // 动态 tab / 动态块
  M098: { titleAnchor: '#shHolderCountCard h3', anchorKind: 'js-h3', page: '个股·股东分析' },
  M114: { titleAnchor: '#shInstHoldCard h3', anchorKind: 'js-h3', page: '个股·股东分析' },
  M115: { titleAnchor: '#shFundHoldCard h3', anchorKind: 'js-h3', page: '个股·股东分析' },
  M116: { titleAnchor: '#shTopRatioCard h3', anchorKind: 'js-h3', page: '个股·股东分析' },
  M117: { titleAnchor: '#shTopHoldersCard h3', anchorKind: 'js-h3', page: '个股·股东分析' },
  M099: { titleAnchor: '#tab-stockreview h3[data-module-id="M099"]', anchorKind: 'js-h3', page: '个股·每日复盘' },
  M100: { titleAnchor: '#docStoreContainer h3', anchorKind: 'js-h3', page: '个股·资料库' },
  M124: { titleAnchor: '#stockNotesContainer', anchorKind: 'selector', page: '个股·亮点/雷点 tab' },
  M102: { titleAnchor: '#tab-stocklog', anchorKind: 'selector', page: '个股·个股记录' },
  // 独立页
  M103: { titleAnchor: 'accuracy.html h1', anchorKind: 'selector', page: '独立页 accuracy.html' },
  M104: { titleAnchor: 'daily-review.html h1', anchorKind: 'selector', page: '独立页 daily-review.html' },
  M105: { titleAnchor: 'etf-flow.html h1', anchorKind: 'selector', page: '独立页 etf-flow.html' },
  M106: { titleAnchor: 'health-alerts.html h1', anchorKind: 'selector', page: '独立页 health-alerts.html' },
  M107: { titleAnchor: 'judgments.html h1', anchorKind: 'selector', page: '独立页 judgments.html' },
  M108: { titleAnchor: 'logic-model.html h1', anchorKind: 'selector', page: '独立页 logic-model.html' },
  M109: { titleAnchor: 'notes.html h1', anchorKind: 'selector', page: '独立页 notes.html' },
  M110: { titleAnchor: 'runtime-bugs.html h1', anchorKind: 'selector', page: '独立页 runtime-bugs.html' },
  M111: { titleAnchor: 'volume-map.html h1', anchorKind: 'selector', page: '独立页 volume-map.html' },
  // 决策页 G2
  M112: { titleAnchor: '#tab-overview .sd-sec', anchorKind: 'js-h3', page: '决策页 G2' },
  M113: { titleAnchor: 'none', anchorKind: 'none', page: '决策页 G2' },
  // JS 注入 h3 卡
  M118: { titleAnchor: '#sectorCapCard-L1 h3', anchorKind: 'js-h3', page: '个股·行业分析' },
  M119: { titleAnchor: '#sectorCapCard-L2 h3', anchorKind: 'js-h3', page: '个股·行业分析' },
  M120: { titleAnchor: '#sectorCapCard-L3 h3', anchorKind: 'js-h3', page: '个股·行业分析' },
  M121: { titleAnchor: '#indPolicy h3', anchorKind: 'js-h3', page: '个股·行业分析' },
  M122: { titleAnchor: '#fundConclusion h3', anchorKind: 'js-h3', page: '个股·基本面' },
  M123: { titleAnchor: '#deepLocalDocs h3', anchorKind: 'js-h3', page: '个股·深度分析' },
};
// TTL 口径：opinion=总结/观点类 30 自然日；market=行情/热点类 下一交易日 09:15；null=不排期
const TTL = {
  opinion: ['M036', 'M037', 'M038', 'M039', 'M046', 'M052', 'M064', 'M065', 'M079', 'M080', 'M083', 'M081', 'M082', 'M023', 'M099', 'M104', 'M008'],
  market: ['M004', 'M006', 'M010', 'M015'],
};
const FIELD_LEVEL = { M006: ['extRead'], M015: ['extRead'] };

const lines = raw.toString('utf8').split('\n');
// 真实 DOM h3（与 audit_modules 同一取法），用于静态 h3 的 titleAnchor 自动对齐
const DOM_H3 = require('./audit_modules').scanIndexHtml().h3;
const rows = lines.filter((l) => /^\| M\d{3} \|/.test(l));
if (rows.length !== 123) { console.error('附录A 表行数 != 123：', rows.length); process.exit(1); }
const modules = rows.map((l) => {
  const c = l.split(' | ').map((x) => x.replace(/^\|/, '').replace(/\|$/, '').trim());
  const moduleId = c[0];
  const cat = c[1];
  const state = STATE_BY_PREFIX[cat[0]];
  if (!state) throw new Error('未知归类 ' + cat);
  const page = clean(c[2].split('（')[0]);
  const ov = OV[moduleId];
  const title = clean((ov && ov.title) || c[3].split('（')[0]);
  let titleAnchor; let anchorKind;
  if (ov) { titleAnchor = ov.titleAnchor; anchorKind = ov.anchorKind; }
  else {
    // 静态 h3：titleAnchor = 真实 DOM h3 纯文本（07 H3 取法），以 title 前缀在 index.html 唯一匹配；不手抄文案
    const hits = DOM_H3.filter((h) => h.text.startsWith(title));
    if (hits.length !== 1) throw new Error(`${moduleId} 静态 h3 前缀「${title}」在 index.html 命中 ${hits.length} 个`);
    titleAnchor = hits[0].text; anchorKind = 'h3-text';
  }
  const ttl = TTL.opinion.includes(moduleId) ? { kind: 'opinion' } : (TTL.market.includes(moduleId) ? { kind: 'market' } : null);
  const m = {
    moduleId, page: (ov && ov.page) || page, title, titleAnchor, anchorKind, state,
    dataOrigin: state === 'local' ? 'local' : 'none',
    ttl, updatedAt: '2026-12-25 17:10', examId: null, evidence: null,
    aiInvolvement: c[4], externalFeed: c[5], note: c[6], // 附录A v8 原列（有 AI 参与 / 已有外部供料 / 依据），供 gen_modules_doc 再生
  };
  if (state === 'hidden') m.hiddenReason = '决策页正常运行时不可见（#sdOriginalWrap display:none），仅 showDegrade / restoreOverview 可见';
  if (FIELD_LEVEL[moduleId]) {
    m.fieldApprovals = {};
    for (const f of FIELD_LEVEL[moduleId]) m.fieldApprovals[f] = null; // null = 尚无通过记录
    m.fieldLevelNote = '字段级外包试点（仅 extRead 文本；整卡保持 mixed、不标）';
  }
  if (moduleId === 'M038') m.scheduleNote = '本期不排期（earningsFeed 补实供后另立任务）';
  return m;
});
const ids = new Set(modules.map((m) => m.moduleId));
if (ids.size !== 123) throw new Error('moduleId 去重后 != 123');

const out = {
  _meta: {
    name: 'stock-analyzer 模块台账（试卷化）',
    version: 1,
    generatedAt: '2026-12-25 17:10',
    generatedBy: 'scripts/bootstrap_modules_json.js',
    source: '02-附录A-全量模块归类表.md v8 sha256=' + sha,
    rules: '唯一写函数 = lib/examLedger.js setModuleState()/setFieldApproval()；前端只读；附录A 由 scripts/gen_modules_doc.js 再生',
    badge: { done_ext: '外', local: '本', other: '不标' },
  },
  modules,
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
const cnt = {}; modules.forEach((m) => { cnt[m.state] = (cnt[m.state] || 0) + 1; });
console.log('written', OUT, modules.length, JSON.stringify(cnt));
