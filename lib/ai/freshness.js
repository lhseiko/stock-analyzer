/**
 * lib/ai/freshness.js —— AI 只读缓存的时效契约（第 73 条 · 缓存时效契约）
 * ============================================================================
 * 事故背景：601318 量能页 2026-12-15 展示 2026-12-14 13:32 生成的「当日下跌 0.33%」结论，
 *   与页面顶部实时行情（−2.55%）直接矛盾。根因是 GET 只读接口「有文件就 success:true」，
 *   readCache() 只读不判时效，前端 `j.success` 命中即当最新结论渲染。
 *
 * 本模块提供**唯一出站口** `serveReadonlyCache`，所有 AI 只读 GET 必须过闸（G5 静态断言守着）。
 *
 * 三态正交契约（07 §二 · 第 73 条定案，任何改动=改契约，须另立条）：
 *   ① 新鲜        → { success:true,  expired:false, freshness:{asOf,ageDays} }
 *   ② 过期有内容  → { success:true,  expired:true,  reason, freshness:{…} }
 *   ③ 无内容      → { success:false, unavailable:true, reason }
 *
 * 【契约红线·不得违反】过期态**绝不自动重新生成**。过期只加黄条/角标/按钮，
 *   生成必须由用户显式点击触发。任何「命中过期 → 自动 POST」的写法一律视为缺陷
 *   （第 73 条事故里前端 :2955 那段自动 POST 链就是烧额度的铁证）。
 *
 * reason 闭集（7 值，守卫 G3 断言闭集，禁自增）：
 *   within-ttl / cross-natural-day / cross-trading-day / input-changed /
 *   hash-mismatch / version-mismatch / no-date
 */
const { localDate } = require('../localDate');

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 各只读缓存面的时效策略（唯一真源；页面与守卫都读这里，不各自硬编码天数）。
 *   maxAgeDays       允许留存的自然日数（1 = 跨自然日即过期）
 *   basis            'natural-day'（第 73 条 Q3★：跨自然日）/ 'trading-day'（保留档，当前无面启用）
 *   inputFingerprint 该面缓存的「输入指纹」字段名（与当前输入比对，不符即 input-changed）
 *   reportAnchor     是否按财报期锚点判（缓存 factAnchor 与当前锚点比对）
 *   note             给验收方看的落地理由
 */
const FRESHNESS_POLICY = {
  // —— 当日驱动类：口径跨自然日即过期（Q3★A）；资金量能卡另叠输入指纹（M2）——
  'ai.capital-card-summary': {
    label: '资金量能本卡总结', maxAgeDays: 1, basis: 'natural-day',
    inputFingerprint: 'cardsHash',
    note: '卡片数字每天随行情变，昨天的总结不能当今天的；同日输入变了由 cardsHash 判 input-changed',
  },
  'ai.tech-card-summary': {
    label: '技术面整页总结', maxAgeDays: 1, basis: 'natural-day',
    inputFingerprint: 'cardsHash',
    note: '技术面数字与价位每日随行情变，昨日总结不能当今日；一期同日输入变化靠用户手动重新生成，strict hash 留二期',
  },
  'ai.industry-index': {
    label: '行业指数解读', maxAgeDays: 1, basis: 'natural-day',
    note: '指数点位时效性强（沿用 INDUSTRY_INDEX_TTL_MS=1 天）',
  },
  // —— 中速类：财报/全卡总结按 7 天（沿用既有 CACHE_TTL_MS 语义，与 stale 标记合流）——
  'ai.earnings': {
    label: '最新财报解读', maxAgeDays: 7, basis: 'natural-day', reportAnchor: false,
    note: '沿用 CACHE_TTL_MS=7 天；另有 promptVersion→stale 标记（只复用不改语义）',
  },
  'ai.deep-summary': {
    label: '全卡片总结', maxAgeDays: 7, basis: 'natural-day',
    note: '沿用 CACHE_TTL_MS=7 天；另有 promptVersion→stale 标记（只复用不改语义）',
  },
  // —— 慢变量类（Q1★：90 天上限 + 财报期锚点；公司类事实变一次财报才该变）——
  'ai.company-deep': {
    label: '公司信息分析', maxAgeDays: 90, basis: 'natural-day', reportAnchor: true,
    note: 'Q1★：90 天上限 + 财报期锚点（companyDeep 缓存自带 factAnchor）',
  },
  'ai.augment': {
    label: 'AI 联网补全', maxAgeDays: 90, basis: 'natural-day', reportAnchor: true,
    note: 'Q1★：90 天上限；缓存带 factAnchor 时叠加锚点判，不带则只按天数（缺一不判）',
  },
  'ai.aspects': {
    label: '亮点/雷点', maxAgeDays: 90, basis: 'natural-day', reportAnchor: true,
    note: 'Q1★：同上（ai.augment 同族）',
  },
  'ai.research': {
    label: '研报总结', maxAgeDays: 90, basis: 'natural-day',
    note: 'Q1★：研报/公告这类总结时效弱，90 天',
  },
  'ai.announcements': {
    label: '公告总结', maxAgeDays: 90, basis: 'natural-day',
    note: 'Q1★：同上',
  },
};

/** reason 闭集（7 值）。新增取值=改契约，必须同步 07/守卫，禁止在调用点写裸字符串。 */
const FRESHNESS_REASONS = [
  'within-ttl',
  'cross-natural-day',
  'cross-trading-day',
  'input-changed',
  'hash-mismatch',
  'version-mismatch',
  'no-date',
];

/** 北京时间的自然日串（YYYY-MM-DD）——与文件名/日切口径一致，不看宿主机时区。 */
function localDateOf(ms) {
  const t = Number(ms);
  if (!isFinite(t)) return null;
  return localDate(new Date(t));
}

/** 两个时刻相差几个自然日（同日=0，隔一天=1）。 */
function naturalDayGap(fromMs, toMs) {
  const a = localDateOf(fromMs);
  const b = localDateOf(toMs);
  if (!a || !b) return null;
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY_MS);
}

/**
 * 从缓存对象里取「生成时刻」（毫秒）。
 * 兼容三种既有落盘形态：date（ISO 串）/ cachedAt（毫秒）/ asOf（YYYY-MM-DD，只有日精度）。
 * 取不到 → null（由 assertFresh 判 no-date，保守算过期，禁静默通过）。
 */
function generatedAtOf(cached) {
  if (!cached || typeof cached !== 'object') return null;
  if (cached.date) {
    const t = new Date(cached.date).getTime();
    if (isFinite(t)) return t;
  }
  if (isFinite(Number(cached.cachedAt)) && Number(cached.cachedAt) > 0) return Number(cached.cachedAt);
  if (cached.asOf && /^\d{4}-\d{2}-\d{2}/.test(String(cached.asOf))) {
    const t = new Date(String(cached.asOf).slice(0, 10) + 'T00:00:00+08:00').getTime();
    if (isFinite(t)) return t;
  }
  return null;
}

function policyOf(policyKey) {
  const p = FRESHNESS_POLICY[policyKey];
  if (!p) throw new Error(`[freshness] 未登记的策略键：${policyKey}（必须先在 FRESHNESS_POLICY 声明）`);
  return p;
}

/**
 * 判一份缓存是否新鲜。
 * @param {object} cached        缓存内容（readCache / read*Cache 的返回值）
 * @param {string} policyKey     FRESHNESS_POLICY 键
 * @param {object} [opts]
 * @param {number} [opts.now]           基准时刻（守卫钉边界用，缺省 Date.now()）
 * @param {string} [opts.anchor]        当前财报期锚点（policy.reportAnchor 启用时比对）
 * @param {string} [opts.fingerprint]   当前输入指纹（policy.inputFingerprint 启用时比对）
 * @param {boolean} [opts.strictHash]   true=指纹不符判「无内容」（hash-mismatch）；false=只标过期（input-changed）
 * @returns {{ok:boolean, expired:boolean, reason:string, freshness:object, detail:string}}
 */
function assertFresh(cached, policyKey, opts) {
  const o = opts || {};
  const policy = policyOf(policyKey);
  const now = isFinite(Number(o.now)) ? Number(o.now) : Date.now();

  const asOfRaw = generatedAtOf(cached);
  const base = {
    policyKey: policyKey,
    maxAgeDays: policy.maxAgeDays,
    basis: policy.basis,
    asOf: asOfRaw ? new Date(asOfRaw).toISOString() : null,
    ageDays: null,
  };

  if (!cached) {
    return { ok: false, expired: true, reason: 'no-date', freshness: base, detail: '无缓存内容' };
  }

  // ① 无生成时间：保守判过期，禁静默通过（Trae M3）
  if (asOfRaw == null) {
    return { ok: false, expired: true, reason: 'no-date', freshness: base, detail: '缓存无生成时间，保守判过期' };
  }

  const gap = naturalDayGap(asOfRaw, now);
  base.ageDays = gap == null ? null : gap;
  base.ageHours = Math.round((now - asOfRaw) / 3600000 * 10) / 10;

  // ② 输入指纹（Trae M2）：同日输入被改写 → 旧结论对不上新输入
  const fpField = policy.inputFingerprint;
  if (fpField && o.fingerprint != null && o.fingerprint !== '') {
    const cachedFp = cached[fpField] ? String(cached[fpField]) : '';
    if (!cachedFp) {
      // 缓存没有指纹字段 → 无法证明对应当前输入
      if (o.strictHash) {
        return { ok: false, expired: true, reason: 'hash-mismatch', freshness: base, detail: '缓存无 ' + fpField + '，无法与当前输入比对' };
      }
    } else if (cachedFp !== String(o.fingerprint)) {
      return {
        ok: false, expired: true,
        reason: o.strictHash ? 'hash-mismatch' : 'input-changed',
        freshness: base,
        detail: `${fpField} 不符（缓存 ${cachedFp.slice(0, 8)}… / 当前 ${String(o.fingerprint).slice(0, 8)}…）`,
      };
    }
  }

  // ③ 财报期锚点（Q1★）：缓存与当前锚点都有才判，缺一不判（同 valuation 20261127a）
  if (policy.reportAnchor && o.anchor && cached.factAnchor
      && String(cached.factAnchor) !== String(o.anchor)) {
    return {
      ok: false, expired: true, reason: 'input-changed', freshness: base,
      detail: `财报期已变（缓存 ${cached.factAnchor} → 当前 ${o.anchor}）`,
    };
  }

  // ④ 时效：跨自然日口径（Q3★）
  if (gap != null) {
    if (policy.maxAgeDays <= 1 && gap >= 1) {
      return {
        ok: false, expired: true, reason: 'cross-natural-day', freshness: base,
        detail: `跨自然日（生成于 ${base.asOf.slice(0, 10)}，今日 ${localDateOf(now)}）`,
      };
    }
    if (policy.maxAgeDays > 1 && gap > policy.maxAgeDays) {
      return {
        ok: false, expired: true, reason: 'cross-natural-day', freshness: base,
        detail: `超过 ${policy.maxAgeDays} 天（已 ${gap} 个自然日）`,
      };
    }
  }

  return { ok: true, expired: false, reason: 'within-ttl', freshness: base, detail: '新鲜' };
}

/**
 * 唯一出站口：把缓存按三态契约发给前端。
 *
 * 【红线】本函数只读缓存、只标时效，**不做任何生成/写盘/网络调用**。
 *   过期态返回 success:true + expired:true，前端只能加黄条/角标/按钮；
 *   绝不允许前端在 expired 分支里自动 POST（G5 静态断言 + 人工 review 双重守）。
 *
 * @param {object} res  Express response
 * @param {object} opt
 * @param {string} opt.policyKey       FRESHNESS_POLICY 键
 * @param {object} opt.payload         缓存对象（已由调用方读取；null=无内容）
 * @param {object} [opt.extra]         额外并入返回体的字段（如行业指数的 running/lastError）
 * @param {boolean} [opt.hasContent]   调用方判定的「内容可用」（如 capital summary 需有 overall）
 * @param {boolean} [opt.versionOk]    false → 版本不符，判无内容（version-mismatch）
 * @param {string} [opt.anchor]        当前财报期锚点
 * @param {string} [opt.fingerprint]   当前输入指纹
 * @param {boolean} [opt.strictHash]   指纹不符是否判无内容（显式按输入索取时用）
 */
function serveReadonlyCache(res, opt) {
  const o = opt || {};
  const policyKey = o.policyKey;
  policyOf(policyKey); // 未登记即抛错（配置错误要响，不静默放行）
  const extra = o.extra || {};

  const empty = !o.payload || o.hasContent === false;
  if (empty) {
    // ③ 无内容态：success:false + unavailable:true。reason 只在「有内容但版本/指纹不符」时有值。
    return res.json(Object.assign({}, extra, {
      success: false, cached: false, unavailable: true, reason: null, policyKey: policyKey,
    }));
  }

  if (o.versionOk === false) {
    // 旧口径结论不可当最新展示 → 按无内容处理（07 §二 表）
    return res.json(Object.assign({}, extra, {
      success: false, cached: false, unavailable: true, reason: 'version-mismatch', policyKey: policyKey,
    }));
  }

  const verdict = assertFresh(o.payload, policyKey, {
    now: o.now, anchor: o.anchor, fingerprint: o.fingerprint, strictHash: o.strictHash,
  });

  // hash-mismatch 的语义是「按当前输入索取的那份不存在」→ 归入③无内容态（07 §二 返回体表）。
  // 常规打开（不显式传 fingerprint）走的是 input-changed，仍属②过期有内容，内容照常展示。
  if (verdict.reason === 'hash-mismatch') {
    return res.json(Object.assign({}, extra, {
      success: false, cached: false, unavailable: true, reason: 'hash-mismatch', policyKey: policyKey,
      freshness: verdict.freshness,
    }));
  }

  // 契约字段放在 payload 之后，保证不被缓存里的同名字段带偏。
  const out = Object.assign({}, o.payload, extra, {
    success: true,
    cached: true,
    expired: verdict.expired,
    reason: verdict.reason,
    freshness: verdict.freshness,
    policyKey: policyKey,
  });
  return res.json(out);
}

module.exports = {
  FRESHNESS_POLICY,
  FRESHNESS_REASONS,
  assertFresh,
  serveReadonlyCache,
  generatedAtOf,
  localDateOf,
  naturalDayGap,
};
