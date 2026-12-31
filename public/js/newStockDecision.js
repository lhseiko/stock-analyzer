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
 * 第 47 条（07 v1.0 / 13 卡 S1-S3）改动：
 *   - S1 删头部副标题（.sd-sub 那行）；
 *   - S2 快照持久化：先 GET /api/decision-snapshot/:symbol 秒开，未命中/陈旧才拉 6 源，
 *        拉完 POST 回写快照（服务端负责 SHA-256 指纹 + 三档门控 + 节流 + 单飞）；
 *        APIS 由 5 项扩到 6 项（新增 /api/long-term-judgment/:symbol）；
 *   - S3 段① 主判定改调 window.StockDecisionG2（五标准三命中），G1 仅在 G2 未加载时降级兜底；
 *        行业景气走新增 /api/industry-prosperity/:symbol（NO_SW2_SECTOR → 该项不可判，不进分母）。
 *
 * 边界（07 v3 步 1「不做」清单，第 40 条沿用）：
 *   - 不新增取数口径、不写库、不动 SCHEMA_VERSION；快照只落 data/decision_snapshots/<symbol>.json 单文件
 *   - 不复活决策引擎：判定只走 G2 查表（G2 未加载则退 G1.decide），本文件不算分、不设阈值
 *   - 不输出仓位/止损/增减持等操作指令
 *
 * 依赖：public/js/stockDecisionRules.js、public/js/stockDecisionG2.js（均须先于本文件加载）、app.js renderOverview hook
 * 导出：window.renderStockDecision(symbol, opts) / window.restoreOverview()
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
  // [第52条 S6-a] 长判断独立预算：/api/long-term-judgment 内部并发拉 9 个外部源。
  //   实测冷路径 **50.1s**（2026-12-11 13:5x 本机 000902 复测：45s 超时 → 再测 50060ms 回 verdict=看多），
  //   8s 的通用单接口预算必砍 → 这就是 ⑤ 长期显示「未就绪」的真因。
  //   给它 60s（与补拉上限同量级；服务端进程内缓存 5 分钟，第二轮起秒回），
  //   它仍不参与首屏判定（首屏照旧 3 项或 1.5s 先画），慢只慢在 ⑤ 那一行。
  var LTJ_TIMEOUT_MS = 60000;
  // [第52条 S3] 外部分析层（LLM 联网检索）最长 25s 服务端预算 + 传输，前端给 30s
  var PROSPERITY_ANALYSIS_TIMEOUT_MS = 30000;
  // [第52条 S6-a] 缺源补拉：时间为主（60s）+ 3 轮保底（M5 定死，不采「30s 放弃」以免变相永久固化）
  var POLL_ROUNDS = 3;
  // 慢源：深度分析（0，服务端排队计算）、长期判断（5，9 源并发）
  var SLOW_SOURCES = [0, 5];

  // 6 个既有接口（顺序即 res 下标，与 buildHtml 的 res[0..5] 一一对应）
  // [第47条 S2] 第 6 项长判断：server.js 既有 /api/long-term-judgment/:symbol，本前端此前未消费
  var APIS = [
    { key: 'deep-analysis', label: '深度分析', path: function (s) { return '/api/deep-analysis/' + s; }, refreshable: true },
    { key: 'sameday-judgment', label: '当日判断', path: function (s) { return '/api/sameday-judgment/' + s; } },
    { key: 'analysis', label: '综合分析', path: function (s) { return '/api/analysis/' + s; } },
    { key: 'price-action', label: '价格行为', path: function (s) { return '/api/price-action/' + s; }, refreshable: true },
    { key: 'industry-analysis', label: '行业分析', path: function (s) { return '/api/industry-analysis/' + s; } },
    { key: 'long-term-judgment', label: '长期判断', path: function (s) { return '/api/long-term-judgment/' + s; }, timeoutMs: LTJ_TIMEOUT_MS }
  ];

  // [第47条 S2] 快照端点：GET 读（判陈旧在服务端做，只用本地元信息）/ POST 回写 / POST regenerate（用户手动重算）
  var SNAPSHOT_READ_TIMEOUT_MS = 10000; // [第91条补丁] 原 3000：快照响应可达 1.1MB，服务端忙时耗时 3035ms 会误判端点不可用并丢失证券/保险/供料标志；放宽到 10s
  var SNAPSHOT_WRITE_TIMEOUT_MS = 5000;
  function snapshotPath(s) { return '/api/decision-snapshot/' + encodeURIComponent(s); }
  function prosperityPath(s) { return '/api/industry-prosperity/' + encodeURIComponent(s); }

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
  // [第53条] G2 总分展示（+3 / 0 / -2，带符号）
  function fscoreText(v) {
    var n = num(v);
    if (n == null) return '—';
    return (n > 0 ? '+' : '') + n;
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

  // ---- 第47条 S2：快照优先取数链路 ----
  /** POST JSON（快照回写 / 手动重算），失败一律吞成 null：快照是加速层，挂掉不能挡住主链路 */
  function postJson(url, body, ms) {
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) { try { ctl.abort(); } catch (e) { /* 超时后 abort 失败可忽略：请求已结束 */ } } }, ms || SNAPSHOT_WRITE_TIMEOUT_MS);
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: ctl ? ctl.signal : undefined
    }).then(function (r) { return r.ok ? r.json().catch(function () { return null; }) : null; })
      .catch(function () { return null; })
      .then(function (j) { clearTimeout(timer); return j; });
  }

  /** 与服务端 lib/decisionSnapshot.sessionSlot 同口径（北京时区固定 UTC+8）：盘前 / 盘中 / 收盘后 */
  function sessionSlotOf(nowMs) {
    var t = nowMs == null ? Date.now() : nowMs;
    var dayStart = Math.floor((t + 8 * 3600 * 1000) / 86400000) * 86400000 - 8 * 3600 * 1000;
    var secs = Math.floor((t - dayStart) / 1000);
    if (secs < 9 * 3600 + 30 * 60) return '盘前';
    if (secs < 15 * 3600 + 40 * 60) return '盘中';
    return '收盘后';
  }

  // 同一档内只回写一次快照（三档节流的客户端一半；服务端还有自己的 (symbol,slot) 授权计数）
  var savedKeys = {};

  /**
   * 读快照：判陈旧在服务端做（本函数不猜）。返回四态之一，供页面显示「数据从哪来」：
   *   snapshot = 命中可用快照 / stale = 有过期快照（带原因，继续实拉）/ first = 从没有过快照 / unknown = 端点不可用
   */
  function loadSnapshot(symbol) {
    return fetchJson(snapshotPath(symbol), SNAPSHOT_READ_TIMEOUT_MS).then(function (j) {
      if (!j || j.success === false) return { state: 'unknown' };
      var snap = j.snapshot || null;
      var res = snap && Array.isArray(snap.res) ? snap.res : null;
      // [第70条 S3-C] 外部供料随快照响应逐跳透传（服务端已单独 try/catch，失败时该键为 null 或缺失）
      var feed = j.feed || null;
      // [第90条] 保险股标志（服务端 watchlist ∩ isInsuranceCompany 同步判定，缺省 false）
      var insFlag = (j.insurance === true);
      // [第91条] 证券股标志（服务端 watchlist ∩ isSecuritiesCompany 同步判定，缺省 false）
      var secFlag = (j.securities === true);
      // [第92条] IVD 标志（服务端 watchlist ∩ isIvdCompany 同步判定，缺省 false）
      var ivdFlag = (j.ivd === true);
      if (!snap) return { state: 'first', sessionSlot: j.sessionSlot, feed: feed, insurance: insFlag, securities: secFlag, ivd: ivdFlag };
      if (j.stale || !res || res.length !== APIS.length) {
        return { state: 'stale', snapshot: snap, reasons: j.reasons || [], sessionSlot: j.sessionSlot, feed: feed, insurance: insFlag, securities: secFlag, ivd: ivdFlag };
      }
      return { state: 'snapshot', snapshot: snap, sessionSlot: j.sessionSlot, feed: feed, insurance: insFlag, securities: secFlag, ivd: ivdFlag };
    });
  }

  /**
   * 行业景气度（五标准②的数据源；NO_SW2_SECTOR 是合法结论不是错误，原样交给 G2 判「不可判」）。
   * [第52条 S3] wantAnalysis=true 时带 analysis=1：服务端跑外部分析层（命中 7 天缓存则秒回），
   *   并把合成档写进 verdict.tone；不带则维持第 47 条秒开口径。
   */
  function fetchProsperity(symbol, wantAnalysis) {
    var url = prosperityPath(symbol) + (wantAnalysis ? '?analysis=1' : '');
    var ms = wantAnalysis ? PROSPERITY_ANALYSIS_TIMEOUT_MS : API_TIMEOUT_MS;
    return fetchJson(url, ms).then(function (j) {
      return j || null;
    });
  }

  /** [第52条 S6-b] 单源局部回写快照（服务端只改 res[index]，不重写其余 5 源与元信息） */
  function patchSnapshotSource(symbol, index, value) {
    return postJson(snapshotPath(symbol) + '/source', { index: index, value: value }, SNAPSHOT_WRITE_TIMEOUT_MS)
      .then(function (j) {
        if (!j || j.success === false) { if (typeof console !== 'undefined') console.debug('[决策页] 单源回写未成功', j && (j.error || j.message)); }
        return j;
      });
  }

  function saveSnapshot(symbol, res, prosperity) {
    var key = symbol + '|' + sessionSlotOf();
    if (savedKeys[key]) return;
    savedKeys[key] = true;
    postJson(snapshotPath(symbol), { res: res, prosperity: prosperity }, SNAPSHOT_WRITE_TIMEOUT_MS).then(function (j) {
      // 回写失败（只读盘/服务端未起）不告警刷屏，但留一行 debug 便于排障
      if (!j || j.success === false) { if (typeof console !== 'undefined') console.debug('[决策页] 快照回写未成功', j && j.error); }
    });
  }

  // [第47条 S2] 一次性强制标记（签名保持不变，见 renderStockDecision 注释）
  var forceOnce = {};
  var loadAllForce = false;
  // [第52条 S6-b/S3] 每会话首读一次的闸：老快照 null 源补拉、② 分析层补齐，各只做一次
  //   （「每会话一次」不是「永久一次」：刷新页面即重置。nullAt 只记录、永不作为放弃判据）
  var ltjPatched = {};
  var analysisTried = {};
  // [第47条 D9 补丁] 「重新生成」按钮防连点：点击即置忙，页面重绘后自动复位（配合服务端 3 秒去重双保险）
  var regenBusy = false;
  function setRegenBusy(on) {
    regenBusy = !!on;
    var el = document.getElementById('sdRegenLink');
    if (!el) return;
    el.textContent = on ? '重算中…' : '重新生成';
    el.className = on ? 'sd-regen is-busy' : 'sd-regen';
    if (on) el.setAttribute('aria-disabled', 'true');
  }

  // [第40条 P1] 删掉原 ?name=圣湘生物 参数：接口按 symbol 自查，股名只用于展示
  // [第47条 S2] 顺序改为：内存缓存 → 快照（秒开）→ 6 源实拉（拉完回写快照）
  // [第47条 D9 补丁] 同时把「数据来源态」带回页面（验收 2 的 stale 三态要有可见证据）
  function loadAll(symbol, onSettle) {
    var force = !!loadAllForce;
    var hit = cache[symbol];
    if (!force && hit && (Date.now() - hit.at) < CACHE_TTL_MS) {
      APIS.forEach(function (a, i) { if (typeof onSettle === 'function') onSettle(i, isUsable(i, hit.res[i]), hit.res[i]); });
      // [第70条 B1/WB-C1] 缓存命中分支也要带供料：feed 随 cache 条目一起存（见 loadFull 落缓存处）
      return Promise.resolve({ res: hit.res, fromCache: true, fromSnapshot: false, snapState: 'memory', prosperity: hit.prosperity || null, feed: hit.feed || null, insurance: hit.insurance === true, securities: hit.securities === true, ivd: hit.ivd === true });
    }
    // [第70条 B4] force 模式不在此补读快照；feed/insurance 均由 loadFull 内那一次 loadSnapshot 取
    var head = force ? Promise.resolve({ state: 'force' }) : loadSnapshot(symbol);
    return head.then(function (snap) {
      var st = (snap && snap.state) ? snap.state : 'unknown';
      if (st !== 'snapshot') {
        // [第70条] stale / first / force / unknown 四态都走实拉：
        //   stale / first 用 loadSnapshot 已经拿到的 feed；force 由 loadFull 内部补一次轻读再取 feed；
        //   unknown（快照端点 READ_FAILED/超时）= 真失败降级，feed:null，不补读、
        //   也绝不把「因为没发请求所以没数据」写成页面预期文案。
        return loadFull(symbol, onSettle, force, snap ? (snap.feed || null) : null, !!(snap && snap.insurance === true), !!(snap && snap.securities === true), !!(snap && snap.ivd === true)).then(function (r) {
          r.snapState = st;
          r.staleInfo = (st === 'stale')
            ? { reasons: snap.reasons || [], at: snap.snapshot && snap.snapshot.at, slot: snap.sessionSlot }
            : null;
          // [第91条补丁] unknown（快照端点超时/瞬断）实拉完成后补读一次快照，恢复 feed / insurance / securities 标志；
          //   否则 6 源回退会把证券股误当普通股（显示「建议买入」）且供料点全落「缺口」。
          if (st === 'unknown') {
            return loadSnapshot(symbol).then(function (s2) {
              if (s2 && s2.state && s2.state !== 'unknown') {
                r.feed = s2.feed || r.feed || null;
                r.insurance = (r.insurance === true) || (s2.insurance === true);
                r.securities = (r.securities === true) || (s2.securities === true);
                r.ivd = (r.ivd === true) || (s2.ivd === true);
                if (cache[symbol]) {
                  cache[symbol].feed = r.feed || null;
                  cache[symbol].insurance = r.insurance === true;
                  cache[symbol].securities = r.securities === true;
                  cache[symbol].ivd = r.ivd === true;
                }
              }
              return r;
            }, function () { return r; });
          }
          return r;
        });
      }
      var res = snap.snapshot.res;
      APIS.forEach(function (a, i) {
        if (typeof onSettle === 'function') onSettle(i, isUsable(i, res[i]), res[i]);
      });
      var p = snap.snapshot.prosperity ? Promise.resolve(snap.snapshot.prosperity) : fetchProsperity(symbol);
      return p.then(function (prosperity) {
        return {
          res: res, fromCache: false, fromSnapshot: true, snapshot: snap.snapshot,
          snapState: 'snapshot', prosperity: prosperity,
          // [第70条 S3-C] 秒开分支：feed 来自快照响应
          feed: snap.feed || null,
          // [第90条] 保险标志同样随快照响应透传
          insurance: snap.insurance === true,
          // [第91条] 证券标志同样随快照响应透传
          securities: snap.securities === true,
          // [第92条] IVD 标志同样随快照响应透传
          ivd: snap.ivd === true
        };
      });
    });
  }

  function loadFull(symbol, onSettle, force, feedIn, insIn, secIn, ivdIn) {
    var jobs = APIS.map(function (a, i) {
      var url = a.path(symbol);
      // 手动重算（force）才对支持 refresh 的接口加 refresh=1，避免日常打开白烧 AI 额度
      if (force && a.refreshable) url += (url.indexOf('?') >= 0 ? '&' : '?') + 'refresh=1';
      return fetchJson(url, a.timeoutMs || API_TIMEOUT_MS, onSettle, i);
    });
    // [第40条 P3 第 3 步] Promise.all → allSettled：fetchJson 自身不抛，这里是防将来改回抛错的加固
    return Promise.allSettled(jobs).then(function (rs) {
      var res = rs.map(function (r) { return (r && r.status === 'fulfilled') ? r.value : null; });
      // 只缓存"可用"的结果；空壳/半残不缓存，避免把一次失败冻 5 分钟
      var usable = validCountOf(res) >= MIN_VALID && !isDeepRunning(res[0]);
      return fetchProsperity(symbol).then(function (prosperity) {
        // [第70条 B1/B4] 落缓存与返回都要带 feed：
        //   feedIn = stale/first 分支从快照响应拿到的供料；force 分支再补一次轻读；
        //   unknown（真失败）恒 null。**只对本次确实写入缓存的结果写 feed**，不污染旧条目。
        var settle = function (feed, ins, sec, ivd) {
          if (usable) {
            cache[symbol] = { at: Date.now(), res: res, prosperity: prosperity, feed: feed, insurance: !!ins, securities: !!sec, ivd: !!ivd };
            saveSnapshot(symbol, res, prosperity);
          }
          return { res: res, fromCache: false, fromSnapshot: false, prosperity: prosperity, feed: feed, insurance: !!ins, securities: !!sec, ivd: !!ivd };
        };
        if (!force) return settle(feedIn || null, !!insIn, !!secIn, !!ivdIn);
        // [第70条 B4] 手动重算：loadFull 完成后补一次 loadSnapshot，**只取 .feed**
        //   （忽略其 snapshot / autoRefresh，不触发任何重算；失败/超时 → feed:null）
        return loadSnapshot(symbol).then(function (s2) {
          return settle((s2 && s2.feed) || null, !!(s2 && s2.insurance === true), !!(s2 && s2.securities === true), !!(s2 && s2.ivd === true));
        }, function () {
          return settle(null, false, false, false);
        });
      });
    });
  }

  // ---- 组装 ----
  /**
   * [第47条 D9 补丁] 数据来源态文案（验收 2 的「stale 三态」可见化）：
   *   命中快照 / 快照过期（带原因）/ 首次生成（无快照）/ 手动重算 / 会话缓存 / 读取中
   */
  var STALE_REASON_TEXT = {
    'app-version': '代码已升级',
    'schema-version': '快照口径已升级',
    slot: '交易档位已切换',
    expired: '早于本档起点',
    'no-snapshot': '无快照'
  };
  function snapTextOf(ex) {
    var st = ex && ex.snapState;
    if (st === 'snapshot') {
      return { cls: 'sd-snap-ok', text: '本地快照 · ' + (fmtTime(ex.snapshotAt) || '时间未知') + ' 生成，秒开；要最新数据点右上「重新生成」' };
    }
    if (st === 'memory') {
      return { cls: 'sd-snap-ok', text: '本次会话已取数（5 分钟内不重复拉取）' };
    }
    if (st === 'stale') {
      var info = ex.staleInfo || {};
      var why = (info.reasons || []).map(function (r) { return STALE_REASON_TEXT[r] || r; }).join(' + ');
      return {
        cls: 'sd-snap-warn',
        text: '快照已过期' + (why ? '（' + why + '）' : '') + '，已重新取 6 源'
          + (info.at ? '（旧快照生成于 ' + fmtTime(info.at) + '）' : '')
      };
    }
    if (st === 'force') {
      return { cls: 'sd-snap-warn', text: '手动重算中：已跳过快照，重新取 6 源（deep/price-action 带 refresh=1）' };
    }
    if (st === 'first') {
      return { cls: 'sd-snap-na', text: '首次生成：本次实拉 6 源，完成后自动落快照，下次同档打开即秒开' };
    }
    if (st === 'unknown') {
      return { cls: 'sd-snap-na', text: '快照端点不可用（服务端可能是旧版本），本次直接实拉 6 源' };
    }
    return { cls: 'sd-snap-na', text: '正在读取（优先本地快照，未命中才实拉）' };
  }

  function buildHtml(symbol, res, extra) {
    var ex = extra || {};
    var deep = res[0], same = res[1], ana = res[2], pa = res[3], ind = res[4], ltj = res[5];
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

    // [第47条 S3] 第 6 源：长期判断（技术面之外的中长期取向，供 G2 标准⑤ 用）
    ltj = ltj || null;
    var ltjObj = (ltj && ltj.judgment) ? ltj.judgment : null;
    var ltjVerdict = ltjObj ? ltjObj.verdict : null;
    var ltjTime = ltjObj ? (ltjObj.generatedAt || ltjObj.date || null) : null;

    // [第47条 S3] 行业景气度（五标准②）：来自 /api/industry-prosperity/:symbol，
    //   NO_SW2_SECTOR 等「无申万二级归属」是合法结论 → 交给 G2 记「不可判」（不进分母），不是错误
    var prosperity = ex.prosperity || null;
    var prosperityTone = (prosperity && prosperity.verdict && prosperity.verdict.tone) ? prosperity.verdict.tone : null;
    var prosperityError = (prosperity && prosperity.success === false) ? prosperity.error : null;
    var prosperityTime = (prosperity && (prosperity.date || prosperity.fetchedAt || (prosperity.verdict && prosperity.verdict.asof))) || null;
    // [第52条 S3] ② 的合成 note 与展开区：只在服务端真的做了合成（verdict.composed）时才透传，
    //   否则留空 → G2 回落第 47/51 条的三词文案，老页面零变化
    var prosperityNote = (prosperity && prosperity.verdict && prosperity.verdict.composed && prosperity.verdict.note) ? prosperity.verdict.note : null;
    var prosperityDetail = (prosperity && prosperity.analysis) ? prosperity.analysis : null;

    // ① 结论：G2 五标准优先；G2 未加载 → 回落 G1 查表（13 卡 H6：G1 模块不删、只做降级展示）
    var ruleApi = window.StockDecisionRules || null;
    var g2Api = window.StockDecisionG2 || null;
    var techVerdict = (pa && pa.data && pa.data.longTerm) ? pa.data.longTerm.verdict : ((pa && pa.longTerm) ? pa.longTerm.verdict : null);
    // [第53条 16:32:56] 当日方向（samedayVerdict）退出 G2 判定：④ 只看技术面长期，
    //   故这里不再传该字段（传了也不读；ENUMS.sameday 常量仍由 G2 导出，其它模块口径不变）
    // [第55条 S2] ① 估值位置法入参：区间上下沿 + 现价。
    //   现价优先用 conclusion.currentPrice（与综合估值卡同源，避免「卡上 23.18、判定按 23.05」的错位），
    //   它缺失时才回退到 analysis 的实时 quote.price。
    var valPrice = concl ? num(concl.currentPrice) : null;
    if (valPrice == null) valPrice = price;
    // [第69条 S3] 解释点原料外挂：把 deep / analysis / price-action 已取到的字段塞进 G2 的 ext。
    //   **只读现有字段**，不新增任何请求、不新增任何计算；缺即 null → G2 写「等外部供料 / 未取到」。
    //   peStats/pbStats 只取低/高/均值（区间带描述用，不在前端发明分位百分数）。
    var fm = (fund && fund.metrics) ? fund.metrics : {};
    var valSec = (deep && deep.sections && deep.sections.valuation) ? deep.sections.valuation : null;
    var dcfSec = (deep && deep.sections && deep.sections.dcf) ? deep.sections.dcf : null;
    var paLT = (pa && pa.data && pa.data.longTerm) ? pa.data.longTerm : ((pa && pa.longTerm) ? pa.longTerm : null);
    var paST = (pa && pa.shortTerm) ? pa.shortTerm : null;
    // 资产负债率一句：优先用基本面页 health 维度里那条现成文字（避免前端自己算行业区间）
    var debtLine = null;
    var dlHealth = (fund && fund.dimensionLogic && fund.dimensionLogic.health && Array.isArray(fund.dimensionLogic.health.metrics))
      ? fund.dimensionLogic.health.metrics : null;
    if (dlHealth) {
      for (var hi = 0; hi < dlHealth.length; hi++) {
        if (/资产负债率/.test(String(dlHealth[hi]))) { debtLine = String(dlHealth[hi]); break; }
      }
    }
    // 技术止损位取「现价下方最近的关键支撑带」；没有就在下方取强度最高的一条；再没有交给 G2 写未取到
    var supPick = null;
    var supList = (paST && Array.isArray(paST.supports)) ? paST.supports : [];
    supList.forEach(function (s) {
      var c = num(s && s.center);
      if (c == null) return;
      var below = (valPrice == null) ? true : (c < valPrice);
      if (below) {
        if (!supPick || c > num(supPick.center)) supPick = s;
      } else if (!supPick) {
        supPick = s;
      }
    });
    var g2Ext = {
      pe: fm.pe, pb: fm.pb, peg: fm.peg, roe: fm.roe,
      debtToEquity: fm.debtToEquity, ocfPerShare: fm.operatingCashFlowPerShare, netMargin: fm.netMargin,
      peStats: valSec ? valSec.peStats : null,
      pbStats: valSec ? valSec.pbStats : null,
      dcfPerShare: dcfSec ? dcfSec.perShareValue : null,
      dcfPremium: dcfSec ? dcfSec.premium : null,
      companyType: concl ? concl.companyType : null,
      companyTypeName: concl ? concl.companyTypeName : null,
      debtLine: debtLine,
      ma250: paLT ? paLT.ma250 : null,
      ma120: paLT ? paLT.ma120 : null,
      volRatio: paST ? paST.volRatio : null,
      bias5: paST ? paST.bias5 : null,
      support: supPick,
      prosperityDrivers: (prosperityDetail && Array.isArray(prosperityDetail.drivers)) ? prosperityDetail.drivers : null,
      entryAnchor: null,   // 段③ 算好后回填，⑥ 块只读不算
      // [第71条 S1] 内部行业均值：只读 ana.comparison（server.js:1169 顶层直出，无白名单裁剪）
      //   缺省 null，G2 侧按「态 0 有效性闸」兜；industryName 目前是「证券Ⅱ」这类二级板块名
      industryPe: (ana && ana.comparison && ana.comparison.industryAvg) ? num(ana.comparison.industryAvg.pe) : null,
      industryName: (ana && ana.comparison && ana.comparison.industryName) ? String(ana.comparison.industryName) : null,
      // [第72条 S1] 形态 × 指标对拍原料（只读现成字段，不新增请求、不新增计算）：
      //   pattern ← price-action · shortTerm.pattern（capitalFlow breakout.pattern 四值，含「无显著形态」结论）
      //   macdSignal / kdjSignal ← analysis · technical.signals（analysis.js:514-519）
      pattern: (paST && paST.pattern != null) ? String(paST.pattern) : null,
      macdSignal: (ana && ana.technical && ana.technical.signals && ana.technical.signals.macdSignal != null)
        ? String(ana.technical.signals.macdSignal) : null,
      kdjSignal: (ana && ana.technical && ana.technical.signals && ana.technical.signals.kdjSignal != null)
        ? String(ana.technical.signals.kdjSignal) : null,
      // [第70条 S3-D] 外部供料：缺省 null，G2 侧按空值兜
      // [第71条 S1] 键数登记更正（M2/W5）：本对象实测 24 键（加 feed 后 22 + 本批 2）；
      //   旧注释「现有 20 键」早于 entryAnchor 计数，别再照抄注释数
      // [第72条 S1] 再 +3 键（pattern / macdSignal / kdjSignal）→ 本对象实测 27 键（含 feed）
      feed: ex.feed || null
    };
    // [第74条 S1] 数据时点与生成时刻分开取（07 v1.2 A-1 / W1）：
    //   priceAsOf = 该价所属的行情日（sections.quoteRules.latest.price.dataTime → '2026-12-14'），进主标签；
    //   genAt     = 本次计算生成时刻（fmtTime(timestamp) → '12-15 00:51'），只进 title。
    //   **禁止** priceAsOf 取 timestamp / cachedAt / deepTime——那三个是生成/落盘时刻，
    //   会把 12-14 的收盘价说成 12-15 的价，A 档目的只达成一半（W1 指出的错位）。
    var deepQr = (deep && deep.sections && deep.sections.quoteRules) ? deep.sections.quoteRules : null;
    var deepDataTime = (deepQr && deepQr.latest && deepQr.latest.price) ? deepQr.latest.price.dataTime : null; var deepFetchAt = (deepQr && deepQr.latest && deepQr.latest.price) ? deepQr.latest.price.fetchTime : null; // [第79条 A] 抓取时刻（UTC ISO），G2 侧据此换算 UTC+8 钟点判盘中/收盘（07 §2.1）
    var deepGenAt = deep ? fmtTime(deep.timestamp) : null;

    var g2Input = {
      rating: rating,
      // [第55条] ① 位置法（区间与现价都来自 deep-analysis 原始字段）
      fairValueLow: (range && range.length >= 2) ? num(range[0]) : null,
      fairValueHigh: (range && range.length >= 2) ? num(range[1]) : null,
      currentPrice: valPrice,
      // [第74条 S1] 只加到 g2Input 顶层；**不得**放进 ext（第72条 27 键守卫基线，加键必红）
      priceAsOf: deepDataTime,
      genAt: deepGenAt, priceFetchAt: deepFetchAt, // [第79条 A] 抓取时刻单传（禁 dataTime/genAt 顶替）
      fundamentalScore: anaScore,
      techVerdict: techVerdict,
      prosperityTone: prosperityTone,
      prosperityError: prosperityError,
      // [第52条 S3] 合成档短句（≤18 字）与展开区数据，均由后端合成表给出，前端不二次判断
      prosperityNote: prosperityNote,
      prosperityDetail: prosperityDetail,
      longTermVerdict: ltjVerdict,
      // [第52条 S6-c] ⑤ 三态：pending（计算中）/ failed（未取到）/ ready
      longTermState: ex.ltjState || null,
      // [第90条] 保险股标志（服务端快照响应 insurance，缺省 false → 走原五标准路径）；只加顶层，不进 ext
      insurance: ex.insurance === true,
      // [第91条] 证券股标志（服务端快照响应 securities，缺省 false → 走原路径）；只加顶层，不进 ext
      securities: ex.securities === true,
      // [第92条] IVD 标志（服务端快照响应 ivd，缺省 false → 走原路径）；只加顶层，不进 ext
      ivd: ex.ivd === true,
      // [第69条 S3] 解释点原料（只读现有字段；全可缺）
      ext: g2Ext
    };
    var g2 = g2Api ? g2Api.judge(g2Input) : null;
    var verdictText = g2
      ? g2.verdictText
      : (ruleApi ? ruleApi.decide({ overallRating: rating, verdict: verdict, fundamentalScore: anaScore }) : '观察');
    var tone = verdictText === '不建议' ? 'sd-v-no' : (verdictText === '可考虑' ? 'sd-v-yes' : 'sd-v-watch');

    // ③ 进场锚：合理区间下沿 × 安全边际（系数来自规则文件，不在本文件设值）
    var margin = ruleApi ? ruleApi.SAFETY_MARGIN : null;
    var entryAnchor = (range && margin != null) ? round2(num(range[0]) * margin) : null;
    // [第69条 S4] ⑥ 锚点块只读这个已算好的进场价，不重算（同页只出现一处进场价数值来源）
    g2Ext.entryAnchor = entryAnchor;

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
    // [第47条 S3] G2 自有样式随主样式一起注入（G2 文件不单独插 <style>，避免同页重复）
    html.push('<style>', css(), (g2Api && typeof g2Api.css === 'function' ? g2Api.css() : ''), '</style>');
    // [第47条 S1 v2] 删头部副标题（原「全部个股通用视图 · 只做既有数据整合，不含仓位/止损等操作指令」整行移除）。
    // .sd-sub 的 CSS 保留不删：骨架态小字仍复用该组字号/颜色类样式（删 CSS 会波及骨架行）。
    // [第47条 D9 补丁] 副标题位置改放「数据来源态」（快照/过期/首次），既不留空白也不写废话。
    var snapInfo = snapTextOf(ex);
    html.push('<div class="sd-head"><div class="sd-title">📄 决策式一页纸 · ' + esc(symbol)
      + (quote && quote.name ? ' ' + esc(quote.name) : '')
      + '</div><a href="#" id="sdRegenLink" class="sd-regen" onclick="return (window.__sdRegen ? window.__sdRegen(\'' + esc(symbol) + '\') : false)">重新生成</a></div>');
    html.push('<div class="sd-snap ' + snapInfo.cls + '">' + esc(snapInfo.text) + '</div>');

    // 段①
    html.push('<section class="sd-sec">');
    html.push('<h3 class="sd-h">① 结论：能不能买</h3>');
    // [第47条 S3 展示位①] 主判定由 G1 单句 → G2 判定块；G2 未加载时退回 G1 单句。
    // [第50条 S1] 判定块自本条起只含结论主句（命中统计行与口径行已迁出：口径行随表进段②）。
    if (g2) {
      html.push(g2Api.buildVerdictBlock(g2Input).html);
    } else {
      html.push('<div class="sd-verdict ' + tone + '">' + esc(verdictText) + '</div>');
    }
    // [第50条 S1-3] 段① 四行明细（估值评级 / 当日方向 / 基本面评分 / 现价）无条件删除：
    //   用户裁决「『能不能买』卡只保留结论」，四行明细在段② 五标准表与③段锚点里已有对应数据，属重复表达。
    // G2 生效路径的五标准表与判定口径长行已移入段②（第50条 S2-2）；
    // G1 降级路径保留汇总规则行在段①（卡 S1-3 括注：段① 只留 verdict 主句 + 降级时的汇总规则行）。
    if (!g2) {
      html.push('<div class="sd-rule">汇总规则（G1，代码级）：<b>高估</b> → 不建议；<b>低估</b> 且当日方向非看跌 且 基本面 ≥ '
        + esc(ruleApi ? ruleApi.FUNDAMENTAL_SCORE_THRESHOLD : 60) + ' 分 → 可考虑；其余 → 观察。'
        + '阈值与系数为经验值，非模型输出，仅供参考。</div>');
    }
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
    // [第50条 S2] 段② 内容换位：G2 生效 → 五标准逐条核对表 + 判定口径长行（从段① 移入，文本原样）；
    //   G1 降级（g2 为 null）→ 回退渲染原四维理由 dims 四行，避免降级页空白（卡 S2-3 二选一：取「回退标题」）。
    // dims 构建代码保留（卡 S2-4：降级回退专用，不得误删）。
    if (g2) {
      // [第138条 S4] 部分口径来自外部供料（decision feed）的唯一角标；无供料/过期/无命中/降级/纯 internal 不渲染
      var feed = ex.feed || (g2Ext && g2Ext.feed) || null;
      var g2PartialRefHtml = (feed && feed.ok === true && feed.expired !== true && g2Api && typeof g2Api.hasFeedEvidence === 'function' && g2Api.hasFeedEvidence(feed))
        ? '<span id="sdG2PartialRef" class="sd-g2-partial-ref" data-role="partial-ref" title="部分口径来自外部供料（decision feed），未经本系统核验；评分与结论由本地确定性内核给出">部分参考</span>'
        : '';
      var isInsG2 = (g2.insurance === true);
      var isSecG2 = (g2.securities === true);
      var isIvdG2 = (g2.ivd === true);
      // [第90条] 口径长行分保险/非保险两套；[第91条] 新增证券第三套；[第92条] 新增 IVD 第四套
      var methText = isIvdG2
        ? ('判定口径（G2，代码级）：圣湘生物 IVD 专属六维 + 原四项共 10 项，各项 ±1 分，总分 -10~+10；'
          + '总分 +6~+10→建议买入；0~+5→审慎买入；-10~-1→不建议买入。'
          + '六维（①装机与单机产出 / ②集采与价格 / ③量端压力 / ④国产替代深度 / ⑤渠道现金流 / ⑥出海质量）判定来自外部供料（外部原文未经本系统核验），系统只做枚举→±1 转写；'
          + '<b>不设闸门</b>：渠道现金流判定为 risk 只扣 -1 分，不压档；'
          + '计分只累加可判项、<b>不归一化</b>（六维全 confirm 得 +6、原四项全不可判时已落「建议买入」下沿；688289 拟值当前区间 [−5,+3]，任何组合到不了「建议买入」，三档标签不代表原文综合判定）；六维全缺时不出档位（落「观察」）；'
          + '⑦估值 / ⑧行业景气 / ⑨基本面 / ⑩技术面沿用原口径。'
          + '本判定为经验计分表，非模型输出，仅供参考。')
        : (isSecG2
        ? ('判定口径（G2，代码级）：证券股 7 项各 ±1 分，总分 -7~+7；'
          + '总分 +4~+7→建议买入；0~+3→审慎买入；-7~-1→不建议买入。'
          + '<b>第一关 ROE 含金量</b>为闸门项：判定为否决（hollow）即「不建议买入」（覆盖总分档位，低 PB 亦不构成买入理由）；'
          + '②PB-ROE 匹配、③业务结构演进只计分、不压档。①②③ 三关判定来自外部供料（未经本系统核验），系统只做枚举→±1 转写；'
          + '④估值（位置法）与 ②PB-ROE 匹配<b>并存，两者可能给出不同方向，非同义重复</b>；'
          + '⑤行业景气 / ⑥基本面 / ⑦技术面沿用原口径；三关全不可判时不出档位（落「观察」）。'
          + '本判定为经验计分表，非模型输出，仅供参考。')
        : (isInsG2
          ? ('判定口径（G2，代码级）：保险股 7 项各 ±1 分，总分 -7~+7；'
          + '总分 +4~+7→建议买入；0~+3→审慎买入；-7~-1→不建议买入。'
          + '<b>第一关利差安全垫为闸门项</b>：判定为否决即「不建议买入」（覆盖总分档位，P/EV 再低也不构成买入理由）；'
          + '②NBV 增速、③P/EV 估值只扣分、不压档。①②③ 三关判定来自外部供料（未经本系统核验），系统只做枚举→±1 转写；'
          + '④估值 / ⑤行业景气 / ⑥基本面 / ⑦技术面沿用原口径。<b>注意</b>：①估值区间对平安为 P/EV+DDM+SOTP 极值法合成，与 ⑦ 对同一投资收益率假设同向敏感，七项不相互独立。'
          + '本判定为经验计分表，非模型输出，仅供参考。')
        : ('判定口径（G2，代码级）：正面 +1 分、中性 0 分、负面 -1 分，总分 -5~+5；'
          + '总分 3~5→建议买入；0~2→审慎买入；-5~-1→不建议买入。'
          + '<b>高估</b>只记 -1 分（不再一票否决）；无申万二级/接口未就绪的项记「不可判」，不进总分。'
          + '估值按「深析快照价 vs 合理区间」位置判定：低于下沿=低估、区间内=合理、高于上沿=高估；无可用区间时回退评级词。'
          + '本判定为经验计分表，非模型输出，仅供参考。')));
      html.push('<section class="sd-sec"><h3 class="sd-h">② 为什么：' + (isIvdG2 ? '十标准逐条核对' : ((isInsG2 || isSecG2) ? '七标准逐条核对' : '五标准逐条核对')) + '</h3>'
        + g2PartialRefHtml
        + g2Api.buildChecklistHtml(g2)
        // [第69条 S5] 口径长行收进默认收起的折叠（非保险文本保持原样；保险/证券/IVD 分支见上）
        + '<details class="sd-g2-meth"><summary class="sd-g2-meth-s">判定口径说明 · 点开看计分与不可判规则</summary>'
        + '<div class="sd-rule">' + methText + '</div>'
        // [第91条] 证券分支：判定摘要表 + 最典型的误判（静态说明文案，不单独计分）
        + (isSecG2 ? '<div class="sd-g2-std">' + esc(g2Api.SECURITIES_SUMMARY_TEXT || '') + '</div>' : '')
        // [第92条] IVD 分支：仪表盘 + 总结段 + 免责声明（静态说明文案，不单独计分）
        + (isIvdG2 ? '<div class="sd-g2-std">' + esc(g2Api.IVD_SUMMARY_TEXT || '') + '</div>' : '')
        + '</details></section>');
    } else {
      html.push('<section class="sd-sec"><h3 class="sd-h">② 为什么：四维理由（G2 未加载降级）</h3>' + dims.join('') + '</section>');
    }

    // 段③（M4：结论=不建议 时顶部固定提示；V3：价格一律插值，禁字面值）
    html.push('<section class="sd-sec">');
    html.push('<h3 class="sd-h">③ 参考锚点：可考虑的进场价位</h3>');
    // [第47条 S3 展示位③] 顶部提示触发条件：结论未达可买档（tone ≠ yes）
    // [第53条 S2] 高估不再前置否决，「gate === '前置否决'」条件随 gate 字段一并删除；
    //   判据只看 tone（yes=建议买入档），与三档总分查表一致
    var warnNeeded = g2 ? (g2.judged > 0 && g2.tone !== 'yes') : (verdictText === '不建议');
    if (warnNeeded) {
      html.push('<div class="sd-warn">现价 ' + (price != null ? '¥' + esc(fmtMoney(price)) : '（现价缺失）')
        + ' 元；可买判定未达可买档（得分 '
        + esc(g2 ? fscoreText(g2.score) : '—')
        + (g2 ? '，可判 ' + esc(g2.judged) : '')
        + '），下列价格为参考锚，不构成进场条件</div>');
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
    // [第69条 S4] ⑥ 参考锚点折叠块：落在段③ 内部（不打分、不进总分，避免同页两个进场价）
    if (g2) html.push(g2Api.buildAnchorBlock(g2Input));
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
      { name: 'industry-analysis', t: indTime, note: '行业识别 / 政策 / 研报' },
      { name: 'long-term-judgment', t: ltjTime, note: ltjVerdict ? ('长期走势 ' + ltjVerdict) : (ex.ltjState === 'pending' ? '长期走势（计算中）' : (ex.ltjState === 'failed' ? '长期走势（未取到）' : '长期走势（未就绪）')) },
      { name: 'industry-prosperity', t: prosperityTime, note: prosperityTone ? ('行业景气 ' + prosperityTone) : (prosperityError || '景气度（未就绪）') }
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
      + '#sdRoot .sd-head{padding:6px 2px 14px;display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}'
      + '#sdRoot .sd-title{font-size:18px;font-weight:700;color:#e8eef6}'
      + '#sdRoot .sd-regen{font-size:12px;color:#7ab6d0;text-decoration:underline;margin-left:auto}'
      + '#sdRoot .sd-regen.is-busy{color:#6f7c8c;text-decoration:none;cursor:default;pointer-events:none}'
      + '#sdRoot .sd-snap{font-size:11px;line-height:1.5;padding:0 2px 10px}'
      + '#sdRoot .sd-snap-ok{color:#7ad0a2}'
      + '#sdRoot .sd-snap-warn{color:#d9c07a}'
      + '#sdRoot .sd-snap-na{color:#6f7c8c}'
      + '#sdRoot .sd-sub{font-size:12px;color:#8b98a8;margin-top:4px}'
      + '#sdRoot .sd-sec{background:#151a21;border:1px solid #232b36;border-radius:10px;padding:14px 16px;margin-bottom:12px}'
      + '#sdRoot .sd-h{margin:0 0 10px;font-size:15px;color:#cfd9e4;font-weight:600}'
      + '#sdRoot .sd-verdict{display:inline-block;font-size:26px;font-weight:800;letter-spacing:2px;padding:4px 14px;border-radius:8px;margin-bottom:10px}'
      + '#sdRoot .sd-v-yes{color:#e08b8b;background:rgba(224,139,139,.12);border:1px solid rgba(224,139,139,.32)}'
      + '#sdRoot .sd-v-watch{color:#d9c07a;background:rgba(217,192,122,.12);border:1px solid rgba(217,192,122,.32)}'
      + '#sdRoot .sd-v-no{color:#7ad0a2;background:rgba(122,208,162,.12);border:1px solid rgba(122,208,162,.35)}'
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

  // [第40条 P3] 骨架预留每个接口独立状态位 + 计数位，fetchJson 每次 settle 即更新，不再整段写死
  function renderSkeleton(root, symbol) {
    var rows = APIS.map(function (a, i) {
      return '<div class="sd-prog-row"><span class="sd-prog-name">' + esc(a.label) + '</span>'
        + '<span class="sd-prog-state" id="sdProgState' + i + '">等待</span></div>';
    }).join('');
    root.innerHTML = '<style>' + css() + '</style>'
      + '<div class="sd-head"><div class="sd-title">📄 决策式一页纸 · ' + esc(symbol) + '</div>'
      + '<div class="sd-sub">正在读取 ' + APIS.length + ' 个接口 <b id="sdProgCount">已就绪 0/' + APIS.length + '</b>｜优先读本地快照，未命中才实拉；单接口 8 秒超时、总预算 10 秒</div></div>'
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
    if (cnt) cnt.textContent = '已就绪 ' + n + '/' + APIS.length; // [第47条] 6 源后不再写死 /5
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
   * [第47条 S2] 手动重算不复用入参：renderStockDecision / loadAll 的签名被 r40_verify 的 P1/P2 断言锁死，
   *            这里用一次性标记 forceOnce[symbol] + loadAllForce 传递，不动第 40 条的守卫文本。
   * @param {string} symbol
   */
  function renderStockDecision(symbol) {
    var force = !!forceOnce[symbol];
    delete forceOnce[symbol];
    var root = ensureRoot();
    if (!root) return;
    clearBanner();
    // [第42条 A] 切股先停掉上一只票的深度补拉，避免串写
    if (state.deepTimer) { clearInterval(state.deepTimer); state.deepTimer = null; }
    var token = ++state.token;
    renderSkeleton(root, symbol);

    var partial = emptySlots();
    // [第47条 S2] 非 6 源附属数据（景气度 / 快照来源态），随渲染一起带进 buildHtml
    var extra = { prosperity: null, fromSnapshot: false, snapshotAt: null, snapState: 'loading', staleInfo: null, ltjState: null, insurance: false, securities: false, ivd: false };
    var decided = false;
    var firstPaintDone = false;
    var deepPollUsed = false;
    var startedAt = Date.now();
    // [第52条 S6-a] 记录「哪些源的请求已经回过」，避免补拉与首拉互相打同一源造成外部源双份压力
    var settledIdx = {};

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
        + buildHtml(symbol, partial, extra)
        + (failed.length
          ? '<section class="sd-sec"><div class="sd-note">本次未就绪的接口：' + esc(failed.join(' / '))
            + '（对应字段如实显示「数据不足」，非估算）</div></section>'
          : '');
      firstPaintDone = true;
      // [第47条 D9 补丁] 页面已重绘，新的「重新生成」按钮就位 → 解除忙态（否则永远点不动）
      if (regenBusy) setRegenBusy(false);
    }

    // [第42条 A / 第52条 S6-a] 慢源后台补拉（泛化：不再只认深度分析一个源）
    //   触发：只要 0（深度）/5（长期判断）里有不可用的就补；停止：时间 60s 为主 + 3 轮保底（M5 定死）
    //   每轮对每个缺源各打一次（带自身 timeoutMs），任一源变可用就重绘，绝不空转刷屏。
    function ensureDeepPoll() {
      if (deepPollUsed || token !== state.token) return;
      deepPollUsed = true;
      var pollStart = Date.now();
      var rounds = 0;
      state.deepTimer = setInterval(function () {
        if (token !== state.token) { clearInterval(state.deepTimer); state.deepTimer = null; return; }
        rounds += 1;
        // 时间为主（60s）+ 3 轮保底：60s 到了但还没满 3 轮 → 补满 3 轮再停（避免慢服务端一次抖动就永久放弃）
        if (Date.now() - pollStart > DEEP_POLL_MAX_MS && rounds >= POLL_ROUNDS) { clearInterval(state.deepTimer); state.deepTimer = null; return; }
        var missing = [];
        for (var j = 0; j < SLOW_SOURCES.length; j++) {
          var ix = SLOW_SOURCES[j];
          if (!settledIdx[ix]) continue;                       // 首拉还在路上 → 不重复打同一源
          if (ix === APIS.length - 1 && ltjPatched[symbol]) continue; // 快照 null 补拉已接管第 6 源
          if (!isUsable(ix, partial[ix])) missing.push(ix);
        }
        if (!missing.length) { clearInterval(state.deepTimer); state.deepTimer = null; return; }
        var pending = missing.length;
        missing.forEach(function (ix) {
          fetchJson(APIS[ix].path(symbol), APIS[ix].timeoutMs || API_TIMEOUT_MS, null, ix).then(function (v) {
            if (token !== state.token) return;
            pending -= 1;
            if (v != null) partial[ix] = v;
            if (ix === APIS.length - 1) extra.ltjState = (v && v.judgment) ? 'ready' : 'failed';
            // 只剩最后一个源在等且它仍是 running 壳 → 不重绘，等下一轮
            if (pending === 0) {
              if (missing.every(function (k) { return isUsable(k, partial[k]); })) {
                clearInterval(state.deepTimer); state.deepTimer = null;
              }
              paintNow(isDeepRunning(partial[0]));
            }
          });
        });
      }, DEEP_POLL_MS);
    }

    /** [第52条 S6-c] ⑤ 是否真拿到了枚举内的长期判断（拿到才算 ready） */
    function ltjUsable(v) {
      var j = v && v.judgment ? v.judgment : null;
      return !!(j && ['看多', '看空', '中性'].indexOf(j.verdict) >= 0);
    }

    /**
     * [第52条 S6-b] 老快照 null 源补拉（每会话首读一次）：
     *   快照里第 6 源是 null 时（601318 实锤 res[5]=null），先秒开 5 源，再单独把这一个源补上，
     *   补到就 patchSource 局部回写（不整份 save，避免把另 5 源覆盖成前端当前 partial）。
     *   resNullAt 只记录，永远不作为「放弃补拉」的判据（用户 12:45 拍板）。
     */
    function kickLtjPatchIfNeeded(r) {
      if (!r || !r.fromSnapshot) return;      // 实拉路径交给 ensureDeepPoll 按轮补
      if (ltjUsable(partial[5])) return;
      if (ltjPatched[symbol]) return;
      ltjPatched[symbol] = true;
      var ix = APIS.length - 1;
      extra.ltjState = 'pending';
      paintNow(isDeepRunning(partial[0]));
      fetchJson(APIS[ix].path(symbol), LTJ_TIMEOUT_MS, null, ix).then(function (v) {
        if (token !== state.token) return;
        if (ltjUsable(v)) {
          partial[ix] = v;
          extra.ltjState = 'ready';
          patchSnapshotSource(symbol, ix, v);
        } else {
          partial[ix] = v == null ? null : v;
          extra.ltjState = 'failed';
        }
        updateProgress(token, ix, ltjUsable(v));
        paintNow(isDeepRunning(partial[0]));
      });
    }

    /**
     * [第52条 S3] ② 外部分析层补齐：先用底座结论秒开，再异步打一次 analysis=1 拿合成档与证据。
     *   合成档由后端合成表给，前端只重绘不改判；失败就保持底座结论（不写 NaN、不弹错）。
     */
    function kickProsperityAnalysis() {
      var p = extra.prosperity;
      if (!p || p.success === false) return;   // 无申万二级归属等「不可判」不进分析层
      if (p.analysisReady === true) return;    // 已合成（命中 7 天缓存时首屏就是合成档）
      if (analysisTried[symbol]) return;
      analysisTried[symbol] = true;
      fetchProsperity(symbol, true).then(function (j) {
        if (token !== state.token || !j) return;
        extra.prosperity = j;
        paintNow(isDeepRunning(partial[0]));
      }).catch(function (e) {
        // 分析层失败：保留底座结论，不弹错；但要留一行排障线索（不静默吞错）
        if (typeof console !== 'undefined') console.debug('[决策页] 景气分析层补齐失败，保留底座结论', e && e.message);
      });
    }

    function decide(budgetHit) {
      if (decided || token !== state.token) return;
      decided = true;
      // [第52条 S6-a] 慢源（0 深度 / 5 长期判断）有缺就挂后台补拉；不再只在 deep 壳时才补
      var slowMissing = false;
      for (var sj = 0; sj < SLOW_SOURCES.length; sj++) {
        var sIx = SLOW_SOURCES[sj];
        if (settledIdx[sIx] && !isUsable(sIx, partial[sIx])) slowMissing = true;
      }
      // 原降级门①（第42条 A 改）：deep 仍是 running 壳 → 先渲染 + 后台补拉，不回退
      if (isDeepRunning(partial[0])) {
        paintNow(true);
        ensureDeepPoll();
        kickProsperityAnalysis();
        return;
      }
      var valid = validCountOf(partial);
      // 原降级门②（第42条 A 改）：可用接口 <3 → 仍渲染（数据不足如实标注），不回退
      if (valid < MIN_VALID) {
        paintNow(false);
        if (slowMissing) ensureDeepPoll();
        kickProsperityAnalysis();
        return;
      }
      paintNow(false);
      if (slowMissing) ensureDeepPoll();
      // [第52条 S3] ② 的补齐在首屏决定时就发起，不等 6 源全 settle（长判断最长 60s，等它会拖到 60s 后）
      kickProsperityAnalysis();
    }

    // 降级门③（第42条 A 改）：总预算 10 秒到点只做「兜底首绘」，不再触发整页回退
    var budgetTimer = setTimeout(function () { decide(true); }, TOTAL_BUDGET_MS);

    loadAllForce = force;
    return loadAll(symbol, function (i, ok, val) {
      if (token !== state.token) return;
      partial[i] = val;
      settledIdx[i] = true;
      updateProgress(token, i, ok);
      // [第52条 S6-c] 第 6 源回来就立刻更新 ⑤ 的三态（ok=有枚举内 verdict）
      if (i === APIS.length - 1) extra.ltjState = ok ? 'ready' : 'pending';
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
      extra.prosperity = r.prosperity || extra.prosperity || null;
      extra.fromSnapshot = !!r.fromSnapshot;
      extra.snapshotAt = r.snapshot ? r.snapshot.at : null;
      extra.snapState = r.snapState || (r.fromSnapshot ? 'snapshot' : 'first');
      extra.staleInfo = r.staleInfo || null;
      // [第70条 S3-D] 外部供料（五条路径已在上游合并，这里只透传；null = 真失败降级或尚未供料）
      extra.feed = r.feed || null;
      // [第90条] 保险标志（同上五条路径合并；缺省 false）
      extra.insurance = (r.insurance === true);
      // [第91条] 证券标志（同上五条路径合并；缺省 false）
      extra.securities = (r.securities === true);
      // [第92条] IVD 标志（同上五条路径合并；缺省 false）
      extra.ivd = (r.ivd === true);
      // [第52条 S6-c] ⑤ 三态初判：有 verdict 才算 ready；没有则 pending（还在补），
      //   补拉/轮询结束仍没有才置 failed，绝不一开始就说「未就绪」
      // [第52条 S6-c] ⑤ 三态初判：有 verdict 才算 ready；老快照 null 且本会话还会补 → pending；
      //   确实回过且仍没有 → failed。绝不一开始就说「未就绪」
      var willPatchLtj = !!r.fromSnapshot && !ltjPatched[symbol] && !ltjUsable(partial[5]);
      extra.ltjState = ltjUsable(partial[5]) ? 'ready' : (willPatchLtj || !settledIdx[5] ? 'pending' : 'failed');
      decide(false);
      // [第52条 S6-b] 老快照里第 6 源是 null（如 601318 的 res[5]=null）→ 本会话首读补拉一次并局部回写
      kickLtjPatchIfNeeded(r);
    }).catch(function (e) {
      clearTimeout(budgetTimer);
      if (token !== state.token || decided) return;
      if (regenBusy) setRegenBusy(false); // [D9 补丁] 异常出口也要复位，否则按钮永久置灰
      showDegrade(symbol, '决策页渲染失败（' + (e && e.message ? e.message : 'unknown') + '）');
    });
  }

  /** 非试点股/离开试点时还原简介三块（第42条 A 后仅作手动/异常出口，不再自动触发） */
  function restoreOverview() {
    if (state.deepTimer) { clearInterval(state.deepTimer); state.deepTimer = null; }
    showOriginal();
  }

  /**
   * [第47条 S2] 用户点「重新生成」：唯一的手动重算入口（07 §二 2.2「只有我点才重算」）。
   * 服务端 /regenerate 只回 202 受理并登记（服务端不代拉 6 源，避免二次 AI 烧额度），
   * 实际重算由页面层带着 refresh=1 打那 6 个接口完成，算完照常回写快照。
   */
  function regenerate(symbol) {
    if (regenBusy) return false;          // [D9 补丁] 连点直接吞掉，不给服务端添乱
    savedKeys = {};                       // 本次是用户主动要的新一份，允许本档再回写
    delete cache[symbol];
    forceOnce[symbol] = true;             // 下一次 renderStockDecision 走「跳过快照+refresh=1 实拉」
    setRegenBusy(true);
    postJson(snapshotPath(symbol) + '/regenerate', { reason: 'user-click' }, SNAPSHOT_WRITE_TIMEOUT_MS).then(function (j) {
      // 服务端 3 秒去重：重复点击回 accepted:false/deduped:true → 不重复渲染，按钮复位即可
      if (j && j.deduped) { setRegenBusy(false); return; }
      renderStockDecision(symbol);
    });
    return false;
  }

  window.renderStockDecision = renderStockDecision;
  window.restoreOverview = restoreOverview;
  window.__sdRegen = regenerate;
})();
