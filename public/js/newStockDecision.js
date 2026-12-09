/**
 * public/js/newStockDecision.js — 个股「决策式一页纸」渲染入口（第 34 条试点，第 40 条推广全个股）
 * ==================================================================================
 * 作用：全部个股的「简介」tab 都换成四段决策展示：
 *   ① 结论（能不能买）→ ② 为什么（行业/基本面/股价/估值四维）→ ③ 进场参考锚
 *   → ④ 离场参考锚 → ⑤ 来源与观察点（每点带 source + dataTime）
 *
 * 第 40 条（07 v1.1）改动：
 *   - 去试点门槛：不再判断 688289，任何 symbol 都渲染；
 *   - 删 name 参数（原 ?name=圣湘生物 硬编码，两处删除；股名只用于展示，接口按 symbol 自查）；
 *   - 降级门（fail-open）：深度分析仍在计算（status=running）/ 有效接口 <3 / 总等待 >10s
 *     → 回退原简介并挂「决策页暂不可用 + 重试」条，绝不把空壳渲染成「结论=观察」；
 *   - 骨架实时反馈：5 接口各自 settle 即更新「已就绪 n/5」与失败项，单接口超时 8s、总预算 10s；
 *   - 同股 5 分钟内不重复拉（内存缓存）。
 *
 * 边界（07 v3 步 1「不做」清单，第 40 条沿用）：
 *   - 只读工作台既有 5 个 API，不新增取数、不改后端、不写库、不动 SCHEMA_VERSION
 *   - 不复活决策引擎：裁决只走 window.StockDecisionRules.decide（纯函数查表），本文件不算分、不设阈值
 *   - 不输出仓位/止损/增减持等操作指令
 *
 * 依赖：public/js/stockDecisionRules.js（须先于本文件加载）、app.js renderOverview hook
 * 导出：window.renderStockDecision(symbol) / window.restoreOverview()
 */
(function () {
  'use strict';

  var OV_PANEL_ID = 'tab-overview';
  var ORIG_WRAP_ID = 'sdOriginalWrap';
  var ROOT_ID = 'sdRoot';
  var BANNER_ID = 'sdDegradeBanner';

  // [第40条 P3/性能预算] 单接口 8s、总预算 10s、同股缓存 5 分钟（07 v1.1 §一 性能预算）
  var API_TIMEOUT_MS = 8000;
  var TOTAL_BUDGET_MS = 10000;
  // [第42条 A] 首绘不深度分析：满 3 项或 1.5 秒就先画，深度分析后台补拉（不再整页回退旧简介）
  var FIRST_PAINT_MS = 1500;
  var DEEP_POLL_MS = 4000;      // 深度分析未就绪时的补拉间隔
  var DEEP_POLL_MAX_MS = 60000; // 补拉最长 60 秒，超时则保留「计算中/数据不足」如实展示
  var CACHE_TTL_MS = 5 * 60 * 1000;
  var MIN_VALID = 3;

  // 5 个既有接口（顺序即 res 下标，与 buildHtml 的 res[0..4] 一一对应）
  var APIS = [
    { key: 'deep-analysis', label: '深度分析', path: function (s) { return '/api/deep-analysis/' + s; } },
    { key: 'sameday-judgment', label: '当日判断', path: function (s) { return '/api/sameday-judgment/' + s; } },
    { key: 'analysis', label: '综合分析', path: function (s) { return '/api/analysis/' + s; } },
    { key: 'price-action', label: '价格行为', path: function (s) { return '/api/price-action/' + s; } },
    { key: 'industry-analysis', label: '行业分析', path: function (s) { return '/api/industry-analysis/' + s; } }
  ];

  var state = { token: 0, busy: false };
  // 同股 5 分钟缓存：{ symbol: { at: ms, res: [...] } }，只缓存"完整可用"的结果，不缓存空壳
  var cache = {};

  // ---- 小工具 ----
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function fmtTime(v) {
    if (v == null || v === '') return null;
    var d;
    if (typeof v === 'number' || /^\d{10,13}$/.test(String(v))) {
      d = new Date(Number(v));
    } else {
      d = new Date(v);
    }
    if (isNaN(d.getTime())) return String(v);
    var p = function (n) { return String(n).padStart(2, '0'); };
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function num(v) {
    if (v == null || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  /** 07 步 1 表③：最终锚 = round(值 × 安全边际, 2)。仅取整，不是评分公式。 */
  function round2(v) {
    if (v == null || !isFinite(Number(v))) return null;
    return Math.round(Number(v) * 100) / 100;
  }

  function fmtMoney(v) {
    var n = num(v);
    return n == null ? null : n.toFixed(2);
  }

  /**
   * C3 渲染点：value + source + dataTime 三件套。
   * 缺 source 或 dataTime → 输出「来源缺失」字样（验收 grep 该字样计数应为 0）
   */
  function renderPoint(o) {
    var opt = o || {};
    var hasSrc = !!(opt.source && opt.dataTime);
    return '<div class="sd-pt">'
      + '<span class="sd-pt-label">' + esc(opt.label) + '</span>'
      + '<span class="sd-pt-value">' + (opt.value == null || opt.value === '' ? '<em class="sd-na">—</em>' : opt.value) + '</span>'
      + (hasSrc
        ? '<span class="sd-pt-src">来源：' + esc(opt.source) + ' · ' + esc(fmtTime(opt.dataTime)) + '</span>'
        : '<span class="sd-pt-src sd-src-missing">来源缺失</span>')
      + '</div>';
  }

  // ---- DOM 结构：原简介内容整体挪进隐藏容器，保证非试点股还原、其他函数仍能找到元素 ----
  function ensureStructure() {
    var panel = document.getElementById(OV_PANEL_ID);
    if (!panel) return null;
    var orig = panel.querySelector('#' + ORIG_WRAP_ID);
    if (!orig) {
      orig = document.createElement('div');
      orig.id = ORIG_WRAP_ID;
      while (panel.firstChild) orig.appendChild(panel.firstChild);
      panel.appendChild(orig);
    }
    return { panel: panel, orig: orig };
  }

  function showOriginal() {
    var panel = document.getElementById(OV_PANEL_ID);
    if (!panel) return;
    var orig = panel.querySelector('#' + ORIG_WRAP_ID);
    if (orig) orig.style.display = '';
    var root = panel.querySelector('#' + ROOT_ID);
    if (root) root.parentNode.removeChild(root);
  }

  function ensureRoot() {
    var s = ensureStructure();
    if (!s) return null;
    s.orig.style.display = 'none';
    var root = s.panel.querySelector('#' + ROOT_ID);
    if (!root) {
      root = document.createElement('div');
      root.id = ROOT_ID;
      s.panel.appendChild(root);
    }
    return root;
  }

  // ---- 取数 ----
  // [第40条 P3] 单接口超时 8s；每次 settle 回调 onSettle(index, ok, value) 供骨架实时更新
  function fetchJson(url, ms, onSettle, idx) {
    var done = false;
    function finish(ok, val) {
      if (done) return val;
      done = true;
      if (typeof onSettle === 'function') {
        // 进度回调异常不得影响取数主链路，但要留痕（静默吞错守卫要求 catch 体非空）
        try { onSettle(idx, ok, val); } catch (e) { if (typeof console !== 'undefined') console.debug('[决策页] 进度回调异常已忽略', e && e.message); }
      }
      return val;
    }
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) { try { ctl.abort(); } catch (e) {} } }, ms || API_TIMEOUT_MS);
    return fetch(url, ctl ? { signal: ctl.signal } : undefined)
      .then(function (r) { return r.ok ? r.json().catch(function () { return null; }) : null; })
      .catch(function () { return null; })
      .then(function (j) { clearTimeout(timer); return finish(j != null, j); });
  }

  function isDeepRunning(deep) { return !!(deep && deep.status === 'running'); }

  /** 第 i 个接口的结果是否算"可用"：深层分析还在算（status=running）不算可用 */
  function isUsable(i, v) {
    if (v == null) return false;
    if (i === 0) return !isDeepRunning(v);
    return true;
  }

  function validCountOf(res) {
    var n = 0;
    for (var i = 0; i < APIS.length; i++) { if (isUsable(i, res[i])) n += 1; }
    return n;
  }

  function emptySlots() {
    var a = [];
    for (var i = 0; i < APIS.length; i++) { a.push(null); }
    return a;
  }

  // [第40条 P1] 删掉原 ?name=圣湘生物 参数：接口按 symbol 自查，股名只用于展示
  function loadAll(symbol, onSettle) {
    var hit = cache[symbol];
    if (hit && (Date.now() - hit.at) < CACHE_TTL_MS) {
      APIS.forEach(function (a, i) { if (typeof onSettle === 'function') onSettle(i, true, hit.res[i]); });
      return Promise.resolve({ res: hit.res, fromCache: true });
    }
    var jobs = APIS.map(function (a, i) {
      return fetchJson(a.path(symbol), API_TIMEOUT_MS, onSettle, i);
    });
    // [第40条 P3 第 3 步] Promise.all → allSettled：fetchJson 自身不抛，这里是防将来改回抛错的加固
    return Promise.allSettled(jobs).then(function (rs) {
      var res = rs.map(function (r) { return (r && r.status === 'fulfilled') ? r.value : null; });
      // 只缓存"可用"的结果；空壳/半残不缓存，避免把一次失败冻 5 分钟
      if (validCountOf(res) >= MIN_VALID && !isDeepRunning(res[0])) {
        cache[symbol] = { at: Date.now(), res: res };
      }
      return { res: res, fromCache: false };
    });
  }

  // ---- 组装 ----
  function buildHtml(symbol, res) {
    var deep = res[0], same = res[1], ana = res[2], pa = res[3], ind = res[4];
    var concl = deep && deep.sections && deep.sections.conclusion ? deep.sections.conclusion : null;
    var rating = concl ? concl.overallRating : null;
    var range = concl && Array.isArray(concl.fairValueRange) && concl.fairValueRange.length >= 2 ? concl.fairValueRange : null;
    var center = concl ? num(concl.fairValueCenter) : null;
    var deepTime = deep ? (deep.cachedAt || deep.timestamp) : null;

    var j = same && same.judgment ? same.judgment : null;
    var verdict = j ? j.verdict : null;
    var jScore = j ? num(j.score) : null;
    var sameTime = j ? (j.generatedAt || j.date || same.today) : null;

    var fund = ana && ana.fundamental ? ana.fundamental : null;
    var anaScore = fund ? num(fund.score) : null;
    var quote = ana && ana.quote ? ana.quote : null;
    var price = quote ? num(quote.price) : null;
    var priceTime = quote ? ((quote.date || '') + ' ' + (quote.time || '')).trim() : null;
    var anaTime = ana ? ana.timestamp : null;

    var resist = (pa && pa.shortTerm && Array.isArray(pa.shortTerm.resistances)) ? pa.shortTerm.resistances : [];
    var box = (pa && pa.singleRange && pa.singleRange.edges && pa.singleRange.edges.upper) ? pa.singleRange : null;
    var paTime = (pa && ((pa._meta && pa._meta.dataTime) || pa.meta && pa.meta.time || null)) || null;
    var paSource = (pa && pa._meta && pa._meta.source) || 'price-action';

    var indName = (ind && ind.industry && (ind.industry.induName || ind.industry.name)) || null;
    var policy = (ind && ind.policy) || null;
    var indTime = (ind && ind.generatedAt) || null;

    // ① 结论：唯一裁决入口（纯函数查表）
    var ruleApi = window.StockDecisionRules || null;
    var verdictText = ruleApi ? ruleApi.decide({ overallRating: rating, verdict: verdict, fundamentalScore: anaScore }) : '观察';
    var tone = verdictText === '不建议' ? 'sd-v-no' : (verdictText === '可考虑' ? 'sd-v-yes' : 'sd-v-watch');

    // ③ 进场锚：合理区间下沿 × 安全边际（系数来自规则文件，不在本文件设值）
    var margin = ruleApi ? ruleApi.SAFETY_MARGIN : null;
    var entryAnchor = (range && margin != null) ? round2(num(range[0]) * margin) : null;

    // ④ 离场锚：三锚点取最低（fairValueCenter / 阻力中线 / 箱体上沿）
    var anchors = [];
    if (center != null) anchors.push({ v: center, from: '估值中枢' });
    resist.forEach(function (r) {
      var c = num(r && r.center);
      if (c != null) anchors.push({ v: c, from: '阻力区间中线' });
    });
    if (box) {
      var top = num(box.edges.upper.price);
      if (top != null) anchors.push({ v: top, from: '箱体上沿' });
    }
    var exitAnchor = anchors.length ? Math.min.apply(null, anchors.map(function (a) { return a.v; })) : null;
    var exitFrom = anchors.length ? anchors.filter(function (a) { return a.v === exitAnchor; }).map(function (a) { return a.from; }).join(' / ') : null;

    var html = [];
    html.push('<style>', css(), '</style>');
    html.push('<div class="sd-head"><div class="sd-title">📄 决策式一页纸 · ' + esc(symbol)
      + (quote && quote.name ? ' ' + esc(quote.name) : '')
      + '</div><div class="sd-sub">全部个股通用视图 · 只做既有数据整合，不含仓位/止损等操作指令</div></div>');

    // 段①
    html.push('<section class="sd-sec">');
    html.push('<h3 class="sd-h">① 结论：能不能买</h3>');
    html.push('<div class="sd-verdict ' + tone + '">' + esc(verdictText) + '</div>');
    html.push(renderPoint({
      label: '估值评级', value: rating ? '<b>' + esc(rating) + '</b>' : '<em class="sd-na">数据不足</em>',
      source: 'deep-analysis · sections.conclusion.overallRating', dataTime: deepTime
    }));
    html.push(renderPoint({
      label: '当日方向', value: verdict ? '<b>' + esc(verdict) + '</b>' + (jScore != null ? '（评分 ' + esc(jScore) + '）' : '') : '<em class="sd-na">数据不足</em>',
      source: 'sameday-judgment · judgment.verdict', dataTime: sameTime
    }));
    html.push(renderPoint({
      label: '基本面评分', value: anaScore != null ? '<b>' + esc(anaScore) + '</b> 分' + (fund && fund.rating ? '（评级 ' + esc(fund.rating) + '）' : '') : '<em class="sd-na">数据不足</em>',
      source: 'analysis · fundamental.score', dataTime: anaTime
    }));
    html.push(renderPoint({
      label: '现价', value: price != null ? '¥' + fmtMoney(price) : '<em class="sd-na">数据不足</em>',
      source: 'analysis · quote.price', dataTime: priceTime || anaTime
    }));
    html.push('<div class="sd-rule">汇总规则（G1，代码级）：<b>高估</b> → 不建议；<b>低估</b> 且当日方向非看跌 且 基本面 ≥ '
      + esc(ruleApi ? ruleApi.FUNDAMENTAL_SCORE_THRESHOLD : 60) + ' 分 → 可考虑；其余 → 观察。'
      + '阈值与系数为经验值，非模型输出，仅供参考。</div>');
    html.push('</section>');

    // 段②
    var dims = [];
    dims.push(renderPoint({
      label: '行业', value: (indName ? esc(indName) : '<em class="sd-na">行业识别缺失</em>')
        + (policy && policy.level ? ' · 政策：' + esc(policy.level) : '')
        + (policy && policy.summary ? '<span class="sd-q">' + esc(String(policy.summary).slice(0, 120)) + (String(policy.summary).length > 120 ? '…' : '') + '</span>' : ''),
      source: 'industry-analysis · industry/policy', dataTime: indTime
    }));
    dims.push(renderPoint({
      label: '基本面', value: fund ? (esc(fund.overall || '—') + ' · 评级 ' + esc(fund.rating || '—') + ' · ' + esc(anaScore != null ? anaScore + ' 分' : '—'))
        + (fund && fund.description ? '<span class="sd-q">' + esc(String(fund.description).slice(0, 120)) + (String(fund.description).length > 120 ? '…' : '') + '</span>' : '')
        : '<em class="sd-na">数据不足</em>',
      source: 'analysis · fundamental', dataTime: anaTime
    }));
    dims.push(renderPoint({
      label: '股价', value: (verdict ? '当日方向 ' + esc(verdict) + (j && j.dir ? '（' + esc(j.dir) + '）' : '') : '<em class="sd-na">数据不足</em>')
        + (box ? ' · 箱体 ' + esc(fmtMoney(box.edges.lower.price)) + '~' + esc(fmtMoney(box.edges.upper.price)) + '（' + esc(box.state || '') + '）' : ' · 箱体数据不足'),
      source: 'sameday-judgment · judgment / price-action · singleRange', dataTime: paTime || sameTime
    }));
    dims.push(renderPoint({
      label: '估值', value: (rating ? esc(rating) : '<em class="sd-na">数据不足</em>')
        + (range ? ' · 合理区间 ' + esc(fmtMoney(range[0])) + '~' + esc(fmtMoney(range[1])) : '')
        + (center != null ? ' · 中枢 ' + esc(fmtMoney(center)) : ''),
      source: 'deep-analysis · sections.conclusion.fairValueRange/fairValueCenter', dataTime: deepTime
    }));
    html.push('<section class="sd-sec"><h3 class="sd-h">② 为什么：四维理由</h3>' + dims.join('') + '</section>');

    // 段③（M4：结论=不建议 时顶部固定提示；V3：价格一律插值，禁字面值）
    html.push('<section class="sd-sec">');
    html.push('<h3 class="sd-h">③ 参考锚点：可考虑的进场价位</h3>');
    if (verdictText === '不建议') {
      html.push('<div class="sd-warn">现价 ' + (price != null ? '¥' + esc(fmtMoney(price)) : '（现价缺失）')
        + ' 元；结论为「不建议」时下列价格为参考锚，不构成进场条件</div>');
    }
    if (entryAnchor == null) {
      html.push('<div class="sd-na-box">锚点不足：合理区间未取到（deep-analysis sections.conclusion.fairValueRange）</div>');
    } else {
      html.push(renderPoint({
        label: '进场参考锚', value: '¥<b>' + esc(fmtMoney(entryAnchor)) + '</b>',
        source: 'deep-analysis · fairValueRange[0] × 安全边际 ' + esc(margin), dataTime: deepTime
      }));
      html.push('<div class="sd-note">算法：合理区间下沿 ' + esc(fmtMoney(range ? range[0] : null)) + ' × 安全边际 ' + esc(margin)
        + ' ＝ ' + esc(fmtMoney(entryAnchor)) + '（经验系数，非模型输出，仅供参考）</div>');
    }
    html.push('</section>');

    // 段④
    html.push('<section class="sd-sec">');
    html.push('<h3 class="sd-h">④ 参考锚点：可考虑的离场价位</h3>');
    if (exitAnchor == null) {
      html.push('<div class="sd-na-box">锚点不足：估值中枢 / 阻力区间 / 箱体上沿均未取到</div>');
    } else {
      html.push(renderPoint({
        label: '离场参考锚', value: '¥<b>' + esc(fmtMoney(exitAnchor)) + '</b>',
        source: 'deep-analysis fairValueCenter / price-action 阻力中线 / 箱体上沿',
        dataTime: deepTime || paTime
      }));
      html.push('<div class="sd-note">三锚点取最低：' + (function () {
        var grouped = {};
        anchors.forEach(function (a) { (grouped[a.from] = grouped[a.from] || []).push(a.v); });
        return Object.keys(grouped).map(function (k) {
          var vals = grouped[k];
          return esc(k) + ' ' + vals.slice(0, 3).map(function (v) { return '¥' + esc(fmtMoney(v)); }).join('/')
            + (vals.length > 3 ? '（共 ' + vals.length + ' 个）' : '');
        }).join(' ｜ ');
      })() + (exitFrom ? ' → 命中「' + esc(exitFrom) + '」' : '') + '（经验值，非模型输出，仅供参考）</div>');
    }
    html.push('</section>');

    // 段⑤
    var srcRows = [
      { name: 'deep-analysis', t: deepTime, note: '估值结论 / 合理区间' },
      { name: 'sameday-judgment', t: sameTime, note: '当日方向判断' },
      { name: 'analysis', t: anaTime, note: '基本面评分 / 现价' },
      { name: 'price-action', t: paTime, note: (paSource || '价格行为') },
      { name: 'industry-analysis', t: indTime, note: '行业识别 / 政策 / 研报' }
    ];
    var watch = [];
    var reports = (ind && Array.isArray(ind.industryReports)) ? ind.industryReports : [];
    reports.slice(0, 3).forEach(function (r) {
      if (!r || !r.title) return;
      watch.push(esc(r.title) + (r.org ? '（' + esc(r.org) + (r.publishDate ? ' · ' + esc(r.publishDate) : '') + '）' : ''));
    });
    var ownReports = (ind && Array.isArray(ind.companyReports)) ? ind.companyReports : [];
    ownReports.slice(0, 2).forEach(function (r) {
      if (!r || !r.title) return;
      watch.push(esc(r.title) + '（' + esc(r.org || '机构') + (r.rating ? ' · ' + esc(r.rating) : '') + '）');
    });

    html.push('<section class="sd-sec"><h3 class="sd-h">⑤ 来源与观察点</h3>');
    html.push('<div class="sd-src-list">' + srcRows.map(function (r) {
      return '<div class="sd-src-row"><span class="sd-src-name">' + esc(r.name) + '</span><span class="sd-src-note">' + esc(r.note) + '</span>'
        + (r.t ? '<span class="sd-src-time">' + esc(fmtTime(r.t)) + '</span>' : '<span class="sd-src-time sd-src-missing">来源缺失</span>')
        + '</div>';
    }).join('') + '</div>');
    if (watch.length) {
      html.push('<div class="sd-watch"><div class="sd-watch-h">观察点（机构公开观点，未核验，非本工作台结论）</div><ul>'
        + watch.map(function (w) { return '<li>' + w + '</li>'; }).join('') + '</ul></div>');
    } else {
      html.push('<div class="sd-watch sd-na-box">观察点数据不足：行业/公司研报未取到</div>');
    }
    html.push('</section>');

    return html.join('');
  }

  function css() {
    return ''
      + '#sdRoot{padding:4px 0 24px}'
      + '#sdRoot .sd-head{padding:6px 2px 14px}'
      + '#sdRoot .sd-title{font-size:18px;font-weight:700;color:#e8eef6}'
      + '#sdRoot .sd-sub{font-size:12px;color:#8b98a8;margin-top:4px}'
      + '#sdRoot .sd-sec{background:#151a21;border:1px solid #232b36;border-radius:10px;padding:14px 16px;margin-bottom:12px}'
      + '#sdRoot .sd-h{margin:0 0 10px;font-size:15px;color:#cfd9e4;font-weight:600}'
      + '#sdRoot .sd-verdict{display:inline-block;font-size:26px;font-weight:800;letter-spacing:2px;padding:4px 14px;border-radius:8px;margin-bottom:10px}'
      + '#sdRoot .sd-v-yes{color:#7ad0a2;background:rgba(122,208,162,.12);border:1px solid rgba(122,208,162,.35)}'
      + '#sdRoot .sd-v-watch{color:#d9c07a;background:rgba(217,192,122,.12);border:1px solid rgba(217,192,122,.32)}'
      + '#sdRoot .sd-v-no{color:#e08b8b;background:rgba(224,139,139,.12);border:1px solid rgba(224,139,139,.32)}'
      + '#sdRoot .sd-pt{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px;padding:6px 0;border-bottom:1px dashed #232b36}'
      + '#sdRoot .sd-pt:last-child{border-bottom:none}'
      + '#sdRoot .sd-pt-label{min-width:86px;font-size:12px;color:#8b98a8}'
      + '#sdRoot .sd-pt-value{font-size:14px;color:#e8eef6}'
      + '#sdRoot .sd-pt-src{font-size:11px;color:#6f7c8c;margin-left:auto}'
      + '#sdRoot .sd-src-missing{color:#e08b8b}'
      + '#sdRoot .sd-q{display:block;font-size:12px;color:#9aa7b6;margin-top:3px;line-height:1.5}'
      + '#sdRoot .sd-na{color:#8b98a8;font-style:normal}'
      + '#sdRoot .sd-na-box{font-size:12px;color:#d9c07a;background:rgba(217,192,122,.08);border:1px dashed rgba(217,192,122,.28);padding:8px 10px;border-radius:6px;margin:6px 0}'
      + '#sdRoot .sd-warn{font-size:12px;color:#8b98a8;background:#1a2028;border-left:3px solid #e08b8b;padding:8px 10px;border-radius:4px;margin-bottom:8px;line-height:1.5}'
      + '#sdRoot .sd-rule{font-size:12px;color:#9aa7b6;line-height:1.6;margin-top:8px}'
      + '#sdRoot .sd-note{font-size:11px;color:#7f8b9a;margin-top:6px;line-height:1.5}'
      + '#sdRoot .sd-src-list{margin-top:2px}'
      + '#sdRoot .sd-src-row{display:flex;gap:10px;font-size:12px;padding:4px 0;border-bottom:1px dashed #232b36}'
      + '#sdRoot .sd-src-name{color:#cfd9e4;min-width:150px}'
      + '#sdRoot .sd-src-note{color:#8b98a8;flex:1}'
      + '#sdRoot .sd-src-time{color:#7f8b9a}'
      + '#sdRoot .sd-watch{margin-top:10px}'
      + '#sdRoot .sd-watch-h{font-size:12px;color:#8b98a8;margin-bottom:4px}'
      + '#sdRoot .sd-watch ul{margin:0;padding-left:18px}'
      + '#sdRoot .sd-watch li{font-size:12px;color:#9aa7b6;line-height:1.6}'
      + '#sdRoot .sd-prog{display:flex;flex-wrap:wrap;gap:6px 18px}'
      + '#sdRoot .sd-prog-row{display:flex;gap:8px;font-size:12px;padding:2px 0;min-width:190px}'
      + '#sdRoot .sd-prog-name{color:#8b98a8}'
      + '#sdRoot .sd-prog-state{color:#7f8b9a}'
      + '#sdRoot .sd-prog-ok{color:#7ad0a2}'
      + '#sdRoot .sd-prog-fail{color:#e08b8b}';
  }

  // [第40条 P3] 骨架预留 5 行独立状态位 + 计数位，fetchJson 每次 settle 即更新，不再整段写死
  function renderSkeleton(root, symbol) {
    var rows = APIS.map(function (a, i) {
      return '<div class="sd-prog-row"><span class="sd-prog-name">' + esc(a.label) + '</span>'
        + '<span class="sd-prog-state" id="sdProgState' + i + '">等待</span></div>';
    }).join('');
    root.innerHTML = '<style>' + css() + '</style>'
      + '<div class="sd-head"><div class="sd-title">📄 决策式一页纸 · ' + esc(symbol) + '</div>'
      + '<div class="sd-sub">正在读取 5 个既有接口 <b id="sdProgCount">已就绪 0/5</b>｜单接口 8 秒超时、总预算 10 秒</div></div>'
      + '<section class="sd-sec"><div class="sd-prog">' + rows + '</div></section>';
  }

  // 单行状态更新 + 计数重算（只认当前 token，防切股串写）
  function updateProgress(token, idx, ok) {
    if (token !== state.token) return;
    var box = document.getElementById(ROOT_ID);
    if (!box) return;
    var el = box.querySelector('#sdProgState' + idx);
    if (el) {
      el.textContent = ok ? '已就绪' : '失败（超时或不可达）';
      el.className = 'sd-prog-state ' + (ok ? 'sd-prog-ok' : 'sd-prog-fail');
    }
    var n = box.querySelectorAll('.sd-prog-state.sd-prog-ok').length;
    var cnt = box.querySelector('#sdProgCount');
    if (cnt) cnt.textContent = '已就绪 ' + n + '/5';
  }

  // [第40条 P2 降级门] 回退旧简介 + 挂一条「暂不可用 + 重试」，不渲染空壳
  function showDegrade(symbol, reason) {
    var panel0 = document.getElementById(OV_PANEL_ID);
    if (panel0) {
      var old0 = panel0.querySelector('#' + BANNER_ID);
      if (old0) old0.parentNode.removeChild(old0);
    }
    showOriginal();
    var panel = document.getElementById(OV_PANEL_ID);
    if (!panel) return;
    var bar = document.createElement('div');
    bar.id = BANNER_ID;
    bar.setAttribute('style', 'margin:8px 0;padding:8px 10px;font-size:12px;line-height:1.5;color:#d9c07a;'
      + 'background:rgba(217,192,122,.08);border:1px dashed rgba(217,192,122,.32);border-radius:6px');
    bar.innerHTML = '决策页暂不可用（' + esc(reason) + '），已显示原简介。'
      + '<a href="#" id="sdRetryLink" style="margin-left:8px;color:#7ab6d0;text-decoration:underline">重试决策页</a>';
    panel.insertBefore(bar, panel.firstChild);
    var link = bar.querySelector('#sdRetryLink');
    if (link) {
      link.addEventListener('click', function (e) {
        e.preventDefault();
        if (bar.parentNode) bar.parentNode.removeChild(bar);
        renderStockDecision(symbol);
      });
    }
  }

  function clearBanner() {
    var panel = document.getElementById(OV_PANEL_ID);
    if (!panel) return;
    var b = panel.querySelector('#' + BANNER_ID);
    if (b) b.parentNode.removeChild(b);
  }

  /**
   * 个股决策页渲染入口（app.js renderOverview 首行调用，第 40 条起对全部个股生效）
   * @param {string} symbol
   */
  function renderStockDecision(symbol) {
    var root = ensureRoot();
    if (!root) return;
    clearBanner();
    // [第42条 A] 切股先停掉上一只票的深度补拉，避免串写
    if (state.deepTimer) { clearInterval(state.deepTimer); state.deepTimer = null; }
    var token = ++state.token;
    renderSkeleton(root, symbol);

    var partial = emptySlots();
    var decided = false;
    var firstPaintDone = false;
    var deepPollUsed = false;
    var startedAt = Date.now();

    function failedLabels() {
      var out = [];
      for (var i = 0; i < APIS.length; i++) { if (!isUsable(i, partial[i])) out.push(APIS[i].label); }
      return out;
    }

    // [第42条 A] 唯一渲染出口：永远渲染决策页（未就绪字段如实标「数据不足/计算中」），不再整页回退旧简介
    function paintNow(deepPending) {
      if (token !== state.token) return;
      var fresh = document.getElementById(ROOT_ID);
      if (!fresh) return;
      var failed = failedLabels();
      fresh.innerHTML = (deepPending
        ? '<div class="sd-note">深度分析仍在服务端计算：① 结论暂由其余三项占位，算完自动刷新（不会回退旧简介）</div>'
        : '')
        + buildHtml(symbol, partial)
        + (failed.length
          ? '<section class="sd-sec"><div class="sd-note">本次未就绪的接口：' + esc(failed.join(' / '))
            + '（对应字段如实显示「数据不足」，非估算）</div></section>'
          : '');
      firstPaintDone = true;
    }

    // [第42条 A] 深度分析后台补拉：4 秒一轮、最长 60 秒，算完用同一 token 重绘
    function ensureDeepPoll() {
      if (deepPollUsed || token !== state.token) return;
      deepPollUsed = true;
      var pollStart = Date.now();
      state.deepTimer = setInterval(function () {
        if (token !== state.token) { clearInterval(state.deepTimer); state.deepTimer = null; return; }
        if (Date.now() - pollStart > DEEP_POLL_MAX_MS) { clearInterval(state.deepTimer); state.deepTimer = null; return; }
        fetchJson(APIS[0].path(symbol), API_TIMEOUT_MS, null, 0).then(function (v) {
          if (token !== state.token) return;
          partial[0] = v;
          if (isDeepRunning(v)) return;
          clearInterval(state.deepTimer); state.deepTimer = null;
          paintNow(false);
        });
      }, DEEP_POLL_MS);
    }

    function decide(budgetHit) {
      if (decided || token !== state.token) return;
      decided = true;
      // 原降级门①（第42条 A 改）：deep 仍是 running 壳 → 先渲染 + 后台补拉，不回退
      if (isDeepRunning(partial[0])) {
        paintNow(true);
        ensureDeepPoll();
        return;
      }
      var valid = validCountOf(partial);
      // 原降级门②（第42条 A 改）：可用接口 <3 → 仍渲染（数据不足如实标注），不回退
      if (valid < MIN_VALID) {
        paintNow(false);
        return;
      }
      paintNow(false);
    }

    // 降级门③（第42条 A 改）：总预算 10 秒到点只做「兜底首绘」，不再触发整页回退
    var budgetTimer = setTimeout(function () { decide(true); }, TOTAL_BUDGET_MS);

    return loadAll(symbol, function (i, ok, val) {
      if (token !== state.token) return;
      partial[i] = val;
      updateProgress(token, i, ok);
      var settled = 0;
      for (var k = 0; k < APIS.length; k++) { if (partial[k] != null) settled += 1; }
      // [第42条 A] 首绘不等深度分析：已回 3 项或满 1.5 秒先画；后续每次返回增量重绘
      if (!firstPaintDone) {
        if (settled >= 3 || Date.now() - startedAt >= FIRST_PAINT_MS) {
          var deepPending = isDeepRunning(partial[0]);
          paintNow(deepPending);
          if (deepPending) ensureDeepPoll();
        }
      } else {
        paintNow(isDeepRunning(partial[0]));
      }
    }).then(function (r) {
      if (token !== state.token) return;
      clearTimeout(budgetTimer);
      partial = r.res;
      decide(false);
    }).catch(function (e) {
      clearTimeout(budgetTimer);
      if (token !== state.token || decided) return;
      showDegrade(symbol, '决策页渲染失败（' + (e && e.message ? e.message : 'unknown') + '）');
    });
  }

  /** 非试点股/离开试点时还原简介三块（第42条 A 后仅作手动/异常出口，不再自动触发） */
  function restoreOverview() {
    if (state.deepTimer) { clearInterval(state.deepTimer); state.deepTimer = null; }
    showOriginal();
  }

  window.renderStockDecision = renderStockDecision;
  window.restoreOverview = restoreOverview;
})();
