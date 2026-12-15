/**
 * [第70条 S1] 决策页「外部供料」读取侧（纯本地、纯只读、可空）
 *
 * 定位：外部把 JSON 放到 data/feed/decision/<symbol>.json，本模块只读它、校验它、把它变成
 *   G2 八个已接 feed 点能显示的 {verdict, confidence, sourceUrl}；读不到 / null / 非法 / 过期
 *   一律回落页面既有的 FEED_TEXT 原句（「等外部供料，未取到」，一字不改）。
 *
 * 三条硬边界（07 §四 / §八）：
 *   ① 不产数据、不调模型、不联网、不起子进程 —— require 只允许 fs / path / ./decisionSnapshot；
 *   ② 不写任何文件（快照文件、fingerprintsOf()、save()、patchSource() 一概不碰）；
 *   ③ 永不返回裸 null、永不抛异常（全包 try/catch，兜底给 ok:false + bad-json）。
 *
 * 返回结构（唯一形状）：
 *   { ok, symbol, asOf, source, ageDays, expired, points, problems, schemaVersion }
 *   Point = { verdict: string|null, confidence: 'high'|'mid'|'low'|'unavailable', sourceUrl: string|null }
 *   fun.m4（1 点 3 段）= { verdict: null, confidence: 'mid'|'unavailable', sourceUrl: null, parts: {...} }
 */
'use strict';

const fs = require('fs');
const path = require('path');
const decisionSnapshot = require('./decisionSnapshot');   // 只用 normSymbol()，不读写快照

// ---------------------------------------------------------------- 版本与闭集

/** [第70条] 供料格式版本号：只在这里导出（07 裁决⑥）；G2 窗口不新增导出 */
const FEED_SCHEMA_VERSION = 'feed-1';

const SOURCE_ENUM = ['manual', 'ai_search', 'provider', 'placeholder'];
const CONFIDENCE_ENUM = ['high', 'mid', 'low', 'unavailable'];
const PENETRATION_STAGE_ENUM = ['导入期', '加速期', '成熟期', '衰退期'];

/** problems.code 11 值闭集（07 §四 4.1 / 裁决④）：码名不许自创、不许同义化 */
const PROBLEM_CODES = [
  'bad-symbol',        // 整份：入参非法 / 疑似目录穿越（不上页面）
  'file-missing',      // 整份：文件不存在（正常「尚未供料」，不上页面）
  'too-large',         // 整份：> 256KB
  'bad-json',          // 整份：解析失败 / 顶层非对象 / factors 非对象
  'symbol-mismatch',   // 整份：文件内 symbol ≠ 入参
  'bad-asof',          // 整份：asOf 缺失 / 格式非法 / 未来日期
  'bad-source',        // 整份：source 缺失 / 不在四值枚举
  'stale-asof',        // 整份：ageDays > 90（过期行）
  'enum-invalid',      // 字段：verdict 不在白名单 / 文案型越界 / confidence 越界 / sourceUrl 超长
  'unknown-field',     // 字段：未登记字段名或未知段（页面「N 项字段无效」计数）
  'ignored-by-scope',  // 字段：factors.anchor.*（按范围忽略，不上页面、不计 N）
];

const MAX_BYTES = 256 * 1024;   // 256KB 上限（Trae M5）
const MAX_AGE_DAYS = 90;        // 自然日 90 天（Q2）
const MAX_TEXT_LEN = 40;        // 文案型 verdict 长度上限（07 §四 4.1）
const MAX_URL_LEN = 300;        // sourceUrl 长度上限

const SECTIONS = ['industry', 'company', 'valuation'];
const ANCHOR_SECTION = 'anchor';

// ---------------------------------------------------------------- 格式合同（FEED_SCHEMA）

/**
 * FEED_SCHEMA = 格式合同本体（07 裁决③：不新增 docs/*.json，全部在代码里）。
 * fields 的键就是 JSON 点路径，值是该字段的校验规格；POINT_MAP 的路径必须全部落在这里（守卫 G23 第 5 条）。
 */
const FEED_SCHEMA = {
  schemaVersion: FEED_SCHEMA_VERSION,
  file: 'data/feed/decision/<symbol>.json',
  top: {
    symbol: { type: 'string', note: '与入参归一化后必须相等' },
    asOf: { type: 'date', format: 'YYYY-MM-DD', note: '供料日期；自然日 90 天内有效，未来日期非法' },
    source: { type: 'enum', values: SOURCE_ENUM },
    factors: { type: 'object' },
    note: { type: 'string?', note: '自由备注，读取侧不读不展示' },
  },
  sections: SECTIONS,
  anchorSection: ANCHOR_SECTION,   // 整段忽略：不读不校验不展示，出现即 ignored-by-scope
  confidenceEnum: CONFIDENCE_ENUM,
  penetrationStageEnum: PENETRATION_STAGE_ENUM,
  sourceEnum: SOURCE_ENUM,
  textMaxLen: MAX_TEXT_LEN,
  urlMaxLen: MAX_URL_LEN,
  maxBytes: MAX_BYTES,
  maxAgeDays: MAX_AGE_DAYS,
  fields: {
    // ① 估值
    'factors.valuation.peersPE': { type: 'text' },
    'factors.valuation.growthRevision': { type: 'text' },
    // ② 行业景气
    'factors.industry.penetrationStage': { type: 'enum', enum: 'penetrationStageEnum' },
    'factors.industry.capexCycle': { type: 'text' },
    'factors.industry.techSubstitution': { type: 'text' },
    'factors.industry.chainPosition': { type: 'text' },
    'factors.industry.trendVsTheme': { type: 'text' },
    // ③ 基本面（4M 三段）
    'factors.company.businessModel': { type: 'text' },
    'factors.company.moat': { type: 'text' },
    'factors.company.management': { type: 'text' },
    // ⑥ 锚点段（整段忽略，登记在此仅为「已知段」判定，不进 POINT_MAP）
    'factors.anchor.logicStopLoss': { type: 'ignored' },
    'factors.anchor.exitCondition': { type: 'ignored' },
  },
};

// ---------------------------------------------------------------- 映射表（8 接 / 2 不接）

/**
 * POINT_MAP：G2 的 8 个 feed 点 ← 供料 JSON 路径（07 §四 4.2）。
 * fun.m4 是「1 点 3 段」：paths 三条，逐段独立判，缺段为 null（页面写「未供料」），不合并、不整点丢弃。
 */
const POINT_MAP = {
  // [第71条 B4] label 改名「PE 同行比较」→「PE 行业均值」（东财给的是全行业均值单值，无同行样本集合）；
  //   paths 映射关系不动（禁区：70 条 POINT_MAP 映射关系只许改 label）
  'val.peers': { label: 'PE 行业均值', paths: ['factors.valuation.peersPE'], type: 'text' },
  'val.revise': { label: '增速修正 / PEG 陷阱', paths: ['factors.valuation.growthRevision'], type: 'text' },
  'pro.stage': { label: '渗透率阶段', paths: ['factors.industry.penetrationStage'], type: 'enum' },
  'pro.capex': { label: '资本开支周期', paths: ['factors.industry.capexCycle'], type: 'text' },
  'pro.tech': { label: '技术路线替代风险', paths: ['factors.industry.techSubstitution'], type: 'text' },
  'pro.chain': { label: '产业链位置与利润分配', paths: ['factors.industry.chainPosition'], type: 'text' },
  'pro.trend': { label: '真趋势 vs 一次性主题', paths: ['factors.industry.trendVsTheme'], type: 'text' },
  'fun.m4': {
    label: '商业模式 / 护城河 / 管理层',
    paths: ['factors.company.businessModel', 'factors.company.moat', 'factors.company.management'],
    type: 'multi',
    partKeys: ['businessModel', 'moat', 'management'],
  },
};

/**
 * EXPLICIT_UNMAPPED：G2 里**不接外部供料**的点，必须带理由（守卫三态断言用）。
 *   - val.pe：有 PE 值时它是 explain（条件 feed），改它=改计分点身份=改口径，另立项；
 *   - tech.pattern：**第 72 条起已由内部现成数据承接**（形态取 price-action shortTerm.pattern、
 *     指标取 analysis technical.signals，四态对拍），role 已静态改 explain，外部供料通道不再开通；
 *     值仍保留为字符串（键位登记，便于日后若要外部覆盖时一眼找到改点）。
 */
const EXPLICIT_UNMAPPED = {
  'val.pe': '条件 feed：ext.pe 有值时降为 explain；改它=改计分点身份=改口径，另立项',
  'tech.pattern': '已由内部现成数据承接解释点（第 72 条）：形态取 price-action shortTerm.pattern、指标取 analysis technical.signals 四态对拍；外部供料通道不再开通，如后续要外部覆盖另立条',
};

// ---------------------------------------------------------------- 小工具

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * 「当天」= UTC+8 算术取的日期（不读宿主机时区，沿用 decisionSnapshot.sessionSlot 的做法）。
 * 导出 _todayOf 只为守卫能钉边界（G26）。
 */
function _todayOf(ms) {
  const t = (ms == null) ? Date.now() : Number(ms);
  const d = new Date(t + 8 * 3600 * 1000);
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
}

function _dayMsOf(dateStr) {
  return Date.parse(String(dateStr) + 'T00:00:00Z');
}

/** 严格日期：格式 + 真实存在（2026-13-99 / 2026-02-30 一律非法） */
function isRealDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const ms = _dayMsOf(s);
  if (!isFinite(ms)) return false;
  const d = new Date(ms);
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) === s;
}

/** 文案型字段的护栏：长度上限 + 危险字符零容忍（`< > & " '` 任一出现即判非法） */
function textGuard(v) {
  if (typeof v !== 'string') return 'not-string';
  if (v.length > MAX_TEXT_LEN) return 'too-long';
  if (/[<>&"']/.test(v)) return 'danger-char';
  if (/[\u0000-\u001f\u007f]/.test(v)) return 'control-char';
  return null;
}

function emptyResult(sym) {
  return {
    ok: false,
    symbol: sym,
    asOf: null,
    source: null,
    ageDays: null,
    expired: false,
    points: {},
    problems: [],
    schemaVersion: FEED_SCHEMA_VERSION,
  };
}

/** 供料文件路径（不导出文件名规则之外的东西；守卫可用 _fileOf 造夹具） */
function _fileOf(sym) {
  return path.join(__dirname, '..', 'data', 'feed', 'decision', String(sym) + '.json');
}

function specOf(dotted) {
  return Object.prototype.hasOwnProperty.call(FEED_SCHEMA.fields, dotted) ? FEED_SCHEMA.fields[dotted] : null;
}

// ---------------------------------------------------------------- 字段级取值

/**
 * 读一个点：校验 verdict / confidence / sourceUrl，出 {verdict, confidence, sourceUrl}。
 * 任何字段非法 → 记 enum-invalid，但只让「该字段」失效，不推翻整份。
 */
function readPoint(factors, dotted, problems) {
  const missing = { verdict: null, confidence: 'unavailable', sourceUrl: null };
  const spec = specOf(dotted);
  if (!spec) return missing;
  const segs = dotted.split('.');
  let node = factors;
  for (let i = 1; i < segs.length; i += 1) {
    if (!node || typeof node !== 'object') return missing;
    node = node[segs[i]];
  }
  if (!node || typeof node !== 'object' || Array.isArray(node)) return missing;

  let verdict = null;
  let confidence = 'unavailable';
  let sourceUrl = null;

  // verdict：枚举型 / 自由文本型
  if (node.verdict != null) {
    if (spec.type === 'enum') {
      if (typeof node.verdict !== 'string' || PENETRATION_STAGE_ENUM.indexOf(node.verdict) < 0) {
        problems.push({ field: dotted, code: 'enum-invalid' });
      } else {
        verdict = node.verdict;
      }
    } else {
      const err = textGuard(node.verdict);
      if (err) problems.push({ field: dotted, code: 'enum-invalid' });
      else verdict = node.verdict;
    }
  }

  // confidence：四值枚举；verdict 不可用时一律回落 unavailable（不冒充「有值」）
  if (node.confidence != null) {
    if (typeof node.confidence !== 'string' || CONFIDENCE_ENUM.indexOf(node.confidence) < 0) {
      problems.push({ field: dotted + '.confidence', code: 'enum-invalid' });
    } else if (verdict != null) {
      confidence = node.confidence;
    }
  }
  if (verdict == null) confidence = 'unavailable';

  // sourceUrl：只做字符串 + 长度校验（协议前缀判断在前端渲染时做）
  if (node.sourceUrl != null) {
    if (typeof node.sourceUrl !== 'string' || node.sourceUrl.length > MAX_URL_LEN) {
      problems.push({ field: dotted + '.sourceUrl', code: 'enum-invalid' });
    } else {
      sourceUrl = node.sourceUrl;
    }
  }

  return { verdict, confidence, sourceUrl };
}

/**
 * 逐字段校验：八个已接点全部出现在 points 里（缺席点用 null verdict / unavailable 表示），
 * 字段级问题不推翻 ok:true，只记 problems；anchor 段按范围忽略。
 */
function buildPoints(factors, problems) {
  const points = {};

  // 未知段：factors 下出现 industry/company/valuation/anchor 之外的段
  Object.keys(factors).forEach((sec) => {
    if (SECTIONS.indexOf(sec) < 0 && sec !== ANCHOR_SECTION) {
      problems.push({ field: 'factors.' + sec, code: 'unknown-field' });
    }
  });

  // 锚点段：整段忽略（不读不校验不展示），只记 ignored-by-scope
  const anchor = factors[ANCHOR_SECTION];
  if (anchor && typeof anchor === 'object' && !Array.isArray(anchor)) {
    Object.keys(anchor).forEach((k) => {
      problems.push({ field: 'factors.anchor.' + k, code: 'ignored-by-scope' });
    });
  }

  // 三段内的未登记字段名 → unknown-field（R3：字段名写错不再静默变不可判）
  SECTIONS.forEach((sec) => {
    const body = factors[sec];
    if (!body || typeof body !== 'object' || Array.isArray(body)) return;
    Object.keys(body).forEach((k) => {
      if (!specOf('factors.' + sec + '.' + k)) {
        problems.push({ field: 'factors.' + sec + '.' + k, code: 'unknown-field' });
      }
    });
  });

  // 八个已接点
  Object.keys(POINT_MAP).forEach((key) => {
    const spec = POINT_MAP[key];
    if (spec.type === 'multi') {
      const parts = {};
      let any = false;
      spec.paths.forEach((dotted, idx) => {
        const p = readPoint(factors, dotted, problems);
        parts[spec.partKeys[idx]] = p;
        if (p.verdict != null) any = true;
      });
      points[key] = {
        verdict: null,                              // 三段不合并成一个判定值
        confidence: any ? 'mid' : 'unavailable',
        sourceUrl: null,
        parts: parts,
      };
      return;
    }
    points[key] = readPoint(factors, spec.paths[0], problems);
  });

  return points;
}

// ---------------------------------------------------------------- 主入口

/**
 * 读一只票的外部供料。
 * @param {string|number} symbol 股票代码（可带 sh/sz 前缀或 .SS/.SZ 后缀）
 * @returns {{ok:boolean,symbol:string,asOf:string|null,source:string|null,ageDays:number|null,
 *            expired:boolean,points:Object,problems:Array,schemaVersion:string}}
 */
function decisionFeedOf(symbol) {
  let sym = '';
  try {
    // 步 1：归一化 + 字符集白名单（不过就直接回，绝不拼路径 → 防目录穿越）
    //   纯数字必须是 6 位（A 股/北交所口径；'60131' 这种 5 位残码一律 bad-symbol，见守卫 G05）；
    //   带字母的（若日后并入港股等）走 2–10 位字母数字白名单。
    sym = decisionSnapshot.normSymbol(String(symbol == null ? '' : symbol));
    const okNumeric = /^\d{6}$/.test(sym);
    const okAlnum = /^(?=.*[A-Z])[0-9A-Z]{2,10}$/.test(sym);
    if (!okNumeric && !okAlnum) {
      const r0 = emptyResult(String(symbol == null ? '' : symbol));
      r0.problems.push({ field: 'symbol', code: 'bad-symbol' });
      return r0;
    }

    const out = emptyResult(sym);
    const file = _fileOf(sym);

    // 步 2：文件存在（不存在=正常「尚未供料」，不是错误）
    let st = null;
    try {
      st = fs.statSync(file);
    } catch (e) {
      out.problems.push({ field: 'file', code: 'file-missing' });
      return out;
    }

    // 步 3：体积上限
    if (st && typeof st.size === 'number' && st.size > MAX_BYTES) {
      out.problems.push({ field: 'file', code: 'too-large' });
      return out;
    }

    // 步 4：读 + 解析（全包）
    let doc = null;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      out.problems.push({ field: 'file', code: 'bad-json' });
      return out;
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      out.problems.push({ field: 'file', code: 'bad-json' });
      return out;
    }

    // 步 5：symbol 与入参一致
    if (String(doc.symbol == null ? '' : doc.symbol) !== sym) {
      out.problems.push({ field: 'symbol', code: 'symbol-mismatch' });
      return out;
    }

    // 步 6：asOf 合法且非未来
    if (!isRealDate(doc.asOf)) {
      out.problems.push({ field: 'asOf', code: 'bad-asof' });
      return out;
    }
    const today = _todayOf();
    const ageDays = Math.floor((_dayMsOf(today) - _dayMsOf(doc.asOf)) / 86400000);
    if (!isFinite(ageDays) || ageDays < 0) {
      out.problems.push({ field: 'asOf', code: 'bad-asof' });
      return out;
    }
    out.asOf = doc.asOf;
    out.ageDays = ageDays;

    // 步 7：source 四值枚举
    if (typeof doc.source !== 'string' || SOURCE_ENUM.indexOf(doc.source) < 0) {
      out.problems.push({ field: 'source', code: 'bad-source' });
      return out;
    }
    out.source = doc.source;

    // 步 8：factors 是对象
    if (!doc.factors || typeof doc.factors !== 'object' || Array.isArray(doc.factors)) {
      out.problems.push({ field: 'factors', code: 'bad-json' });
      return out;
    }

    // 步 9：整份过期（> 90 自然日）→ ok:true + expired:true，不再做字段校验展示
    if (ageDays > MAX_AGE_DAYS) {
      out.ok = true;
      out.expired = true;
      out.problems.push({ field: 'asOf', code: 'stale-asof' });
      return out;
    }

    // 步 10：逐段逐字段校验 → 填 points
    out.ok = true;
    out.points = buildPoints(doc.factors, out.problems);
    return out;
  } catch (e) {
    // 兜底：永不抛（07 §四 4.1）
    const r = emptyResult(sym || String(symbol == null ? '' : symbol));
    r.problems.push({ field: 'file', code: 'bad-json' });
    return r;
  }
}

module.exports = {
  decisionFeedOf,
  POINT_MAP,
  EXPLICIT_UNMAPPED,
  FEED_SCHEMA,
  FEED_SCHEMA_VERSION,
  PROBLEM_CODES,
  // 守卫用（不承诺对外稳定）
  _todayOf,
  _fileOf,
  _readPoint: readPoint,
};
