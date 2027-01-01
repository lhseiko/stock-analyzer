/**
 * public/js/stockReviewUI.js — 个股每日复盘 UI（20261110e · 替换原「策略」tab）
 * ==================================================================================
 * 联动：
 *  - [20261113b] 观察池带入 / 代码输入已按用户指令删除；生成对象固定为当前个股
 *  - 按 Symbol 查看当日复盘卡片（第 155 条 v17 本地生成已删除，仅展示外部答案或空态）
 *  - 历史追踪（GET /api/stock-review/:symbol/history）+ 连续失效反查横幅；日期由日历菜单切换
 * 渲染：本地随包 Markdown 渲染器（window.Markdown，零 CDN），复用全局 .dr-markdown 样式。
 * 严禁：本模块只做观察记录展示，不输出任何买卖建议。
 */
(function () {
  'use strict';

  const state = { symbol: null, name: null, pool: [], history: [], built: false, forceNext: false, busy: false, examOutsource: false, paperOnly: true, defaultDate: null, examCfgAt: 0, feedTarget: null, feedDate: null };
  // 第 137 条 P0.5：M099 多卷外部答案 + 只读错题集（只读，不写状态；EXAM_OUTSOURCE=on 时按钮/请求短路，不调本地模型）
  let feedToken = 0;
  // [20261113a] 页面切换竞态令牌：onTabSwitch 每次切 tab 都会发 GET，返回后无条件写 DOM。
  // 若该 GET 晚于用户点击「生成今日复盘」返回，会把 loading 卡片与状态覆盖回旧快照，
  // 表现为「按钮变灰但没反应」。所有异步写 DOM 前必须校验自己仍是最新一代。
  let viewToken = 0;

  function browserTodayStr() {
    const t = new Date();
    const p = function (n) { return String(n).padStart(2, '0'); };
    return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate());
  }
  // [第154条 S1/N6] 默认“今日”统一以后端 history 返回的 defaultDate（按交易日历）为准；未取得前才退回浏览器本地日期
  function todayStr() {
    return (state && state.defaultDate) || browserTodayStr();
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function mdHtml(md) {
    if (window.Markdown && typeof window.Markdown.render === 'function') {
      return '<article class="dr-markdown">' + window.Markdown.render(md) + '</article>';
    }
    return '<pre class="sr-fallback">' + esc(md) + '</pre>';
  }

  function ensureStyles() {
    if (document.getElementById('sr-style')) return;
    const st = document.createElement('style');
    st.id = 'sr-style';
    // [20261110f B0-8] 取色纪律：一律 var() 令牌（DESIGN.md §10），不再散落裸 hex。
    // 语义色：评级 S/A=红（正面）、B=中性灰、C=绿（负面）；失效判定=中性灰（原判断是否被证伪的逻辑状态，不代表利好/利空方向，不染色）。
    st.textContent = [
      '.sr-wrap{max-width:980px;margin:0 auto;padding:14px 6px;}',
      '.sr-toolbar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;background:var(--bg-card);border:1px solid var(--border);border-radius:12px;padding:12px 14px;margin-bottom:12px;}',
      '.sr-toolbar select,.sr-toolbar input{background:var(--bg-input);border:1px solid var(--border);color:var(--text-primary);border-radius:8px;padding:7px 10px;font-size:13px;outline:none;}',
      '.sr-toolbar input{width:130px;}',
      '.sr-btn{background:var(--bg-elevated);color:var(--text-primary);border:1px solid var(--border-strong);border-radius:8px;padding:7px 14px;font-size:13px;cursor:pointer;}',
      '.sr-btn:hover{background:var(--bg-hover);}',
      '.sr-btn-accent{background:var(--accent-light);color:var(--accent);border-color:var(--accent);font-weight:600;}',
      '.sr-btn:disabled{opacity:.5;cursor:not-allowed;}',
      '.sr-status{font-size:12px;color:var(--text-secondary);margin-left:4px;}',
      '.sr-banner{display:none;background:var(--tint-green);border:1px solid var(--green);color:var(--green);border-radius:10px;padding:10px 14px;font-size:13px;margin-bottom:12px;line-height:1.7;}',
      // [第29条 A3 返工 R3] caliber 固有口径折叠区（默认折叠、琥珀口径色、不抢正文注意力）
      '.sr-gap-caliber{margin-top:6px;font-size:12px;}',
      '.sr-gap-caliber summary{cursor:pointer;color:var(--accent);opacity:.85;user-select:none;}',
      '.sr-gap-caliber div{color:var(--text-secondary);margin-top:4px;line-height:1.6;}',
      '.sr-meta{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 12px;}',
      '.sr-chip{display:inline-flex;align-items:center;gap:6px;background:var(--bg-card);border:1px solid var(--border);border-radius:999px;padding:4px 12px;font-size:12px;color:var(--text-primary);}',
      '.sr-chip b{font-weight:600;}',
      '.sr-chip-up{color:var(--red);border-color:var(--red);}',
      '.sr-chip-down{color:var(--green);border-color:var(--green);}',
      '.sr-chip-flat{color:var(--flat);border-color:var(--border);}',
      // [20261113b] 日历菜单（替代原「往日复盘记录」日期 chip 列表）
      '.sr-date-label{font-size:13px;color:var(--text-secondary);}',
      '.sr-date-input{background:var(--bg-input);border:1px solid var(--border);color:var(--text-primary);border-radius:8px;padding:6px 10px;font-size:13px;color-scheme:dark;}',
      '.sr-date-input:focus{outline:none;border-color:var(--accent);}',
      '.sr-date-nav{padding:6px 11px;line-height:1;font-size:15px;}',
      '.sr-card{background:var(--bg-card);border:1px solid var(--border);border-radius:12px;padding:6px 18px 14px;}',
      '.sr-empty{color:var(--text-secondary);font-size:13px;padding:24px 0;text-align:center;}',
      '.sr-loading{display:flex;align-items:center;gap:10px;color:var(--text-secondary);font-size:13px;padding:18px 4px;}',
      '.sr-spinner{width:16px;height:16px;border:2px solid var(--border-strong);border-top-color:var(--accent);border-radius:50%;animation:sr-spin .8s linear infinite;}',
      '@keyframes sr-spin{to{transform:rotate(360deg)}}',
      '.sr-fallback{background:var(--bg-input);color:var(--text-primary);border-radius:8px;padding:14px;white-space:pre-wrap;font-size:13px;}',
      // [第 137 条 P0.5] M099 外部答案块（四字段）与只读错题集块
      '.sr-exam-feed{margin:10px 0 12px;background:var(--bg-card);border:1px solid var(--accent);border-radius:12px;padding:12px 16px;font-size:13px;line-height:1.75;}',
      '.sr-exam-feed h4{margin:0 0 6px;font-size:13px;color:var(--accent);font-weight:600;}',
      '.sr-exam-feed .sr-ef-meta{color:var(--text-secondary);font-size:12px;margin-bottom:8px;word-break:break-all;}',
      '.sr-exam-feed .sr-ef-item{margin:4px 0;}',
      '.sr-exam-feed .sr-ef-item b{color:var(--text-primary);}',
      '.sr-exam-feed .exam-review-flag{display:inline-block;border:1px solid var(--border-strong);border-radius:999px;padding:1px 8px;font-size:11px;color:var(--text-secondary);margin-left:4px;}',
      '.sr-mistakes{margin-top:14px;background:var(--bg-card);border:1px solid var(--border);border-radius:12px;padding:12px 16px;font-size:13px;line-height:1.7;}',
      '.sr-mistakes h4{margin:0 0 6px;font-size:13px;color:var(--text-primary);font-weight:600;}',
      '.sr-mistakes .sr-mk-note{color:var(--text-secondary);font-size:12px;margin-bottom:8px;}',
      '.sr-mistakes table{width:100%;border-collapse:collapse;font-size:12px;margin:6px 0 10px;}',
      '.sr-mistakes th,.sr-mistakes td{border:1px solid var(--border);padding:4px 6px;text-align:left;vertical-align:top;}',
      '.sr-mistakes .sr-mk-empty{color:var(--text-secondary);font-size:12px;}',
    ].join('\n');
    document.head.appendChild(st);
  }

  function buildDom(root) {
    root.innerHTML =
      '<div class="sr-wrap">' +
        '<div class="sr-toolbar">' +
          '<span class="sr-date-label">复盘日期</span>' +
          '<button id="srPrev" class="sr-btn sr-date-nav" type="button" title="上一个有复盘的日期">‹</button>' +
          '<input type="date" id="srDate" class="sr-date-input" title="点选任意日期查看当日复盘" />' +
          '<button id="srNext" class="sr-btn sr-date-nav" type="button" title="下一个有复盘的日期">›</button>' +
          '<button id="srRun" class="sr-btn sr-btn-accent">生成今日复盘</button>' +
          '<span id="srStatus" class="sr-status"></span>' +
        '</div>' +
        '<div id="srBanner" class="sr-banner"></div>' +
        '<div id="srMeta" class="sr-meta"></div>' +
        '<h3 data-module-id="M099" class="sr-module-title">每日复盘</h3>' +
'<div class="exam-feed-block" data-module-id="M099" data-exam-field="conclusion" hidden></div>' +
'<div id="srExamFeed" class="sr-exam-feed" hidden></div>' +
'<div id="srCard" class="sr-card" data-module-id="M099"><div class="sr-empty">点「生成今日复盘」生成当日卡片；上方日期可切换查看往日复盘。</div></div>' +
'<div id="srMistakes" class="sr-mistakes" aria-readonly="true"></div>' +
      '</div>';

    root.querySelector('#srRun').addEventListener('click', runToday);
    root.querySelector('#srPrev').addEventListener('click', function () { stepDate(1); });
    root.querySelector('#srNext').addEventListener('click', function () { stepDate(-1); });
    root.querySelector('#srDate').addEventListener('change', function () {
      const d = this.value;
      syncRunButtonLabel(); // [第19条 P2-9] 按钮文案随选中日期变
      if (d && state.symbol) viewDate(state.symbol, d);
    });
  }

  // ===== 第 137 条 P0.5：外部答案（多卷绑定）/ 只读错题集 / EXAM_OUTSOURCE 短路 =====
  async function loadExamConfig() {
    try {
      const r = await fetch('/api/exam/config', { cache: 'no-store' });
      const j = await r.json();
      state.examOutsource = true;
      state.paperOnly = true;
      state.examCfgAt = Date.now();
      const btn = document.getElementById('srRun');
      if (btn) { btn.disabled = true; btn.title = '第 155 条 v17 试卷模式：本地生成已删除，仅展示外部答案或空态'; }
    } catch (e) { state.examOutsource = false; state.paperOnly = true; }
    return state.examOutsource;
  }
  function examDoubleOk(feed) {
    return !!(window.ExamBadge && typeof window.ExamBadge.doubleOk === 'function' && window.ExamBadge.doubleOk(feed && feed.review));
  }
  function renderExamFeed(feed) {
    const box = document.getElementById('srExamFeed');
    if (!box) return;
    // 第 138 条 S4：fail-closed —— 未双阅通过（或徽标组件/纯函数缺失）一律不渲染正文、不写单阅标
    if (!state.examOutsource || !feed || feed.expired || !feed.fields || !examDoubleOk(feed)) { hideExamFeed(); return; }
    const f = feed.fields || {};
    const rv = feed.review || {};
    const flags = [];
    if (feed.notice) flags.push(esc(feed.notice));
    const takerMap = { qwen: '千问 Qwen', deepseek: 'DeepSeek', glm: '智谱清言 GLM', chatgpt: 'ChatGPT' };
    const takerLabel = takerMap[feed.takerPlatform] || feed.takerPlatform || '外部考生';
    const reviewLabel = rv.mode === 'direct_internal_review'
      ? '内部阅卷通过（' + esc(rv.reviewer || '') + '）'
      : '双阅通过（' + esc((rv.reviewers || []).join(' + ')) + '）';
    const isV17 = f.whatHappened != null || f.why != null || f.whatNext != null;
    let bodyHtml = '';
    if (isV17) {
      const srcs = Array.isArray(f.sources) ? f.sources : [];
      bodyHtml =
        '<div class="sr-ef-item"><b>今天发生了什么：</b>' + esc(f.whatHappened || '') + '</div>' +
        '<div class="sr-ef-item"><b>为什么会这样：</b>' + esc(f.why || '') + '</div>' +
        '<div class="sr-ef-item"><b>之后怎么看：</b>' + esc(f.whatNext || '') + '</div>' +
        '<div class="sr-ef-item"><b>数据截至：</b>' + esc(f.asOf || '') + '</div>' +
        '<div class="sr-ef-item"><b>来源：</b>' + (srcs.length ? '<ul>' + srcs.map(function (x) { return '<li>' + esc((x && x.url) || x) + '（' + esc((x && x.date) || '') + '）</li>'; }).join('') + '</ul>' : '') + '</div>';
    } else {
      const pts = Array.isArray(f.points) ? f.points : (f.points ? [f.points] : []);
      const risks = Array.isArray(f.risks) ? f.risks : (f.risks ? [f.risks] : []);
      bodyHtml =
        '<div class="sr-ef-item"><b>结论：</b>' + esc(f.conclusion || '') + '</div>' +
        '<div class="sr-ef-item"><b>要点：</b>' + (pts.length ? '<ul>' + pts.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '') + '</div>' +
        '<div class="sr-ef-item"><b>风险：</b>' + (risks.length ? '<ul>' + risks.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '') + '</div>' +
        '<div class="sr-ef-item"><b>当日涨跌幅：</b>' + esc(f.changePct == null ? '' : f.changePct) + '%</div>';
    }
    box.innerHTML =
      '<h4>外部试卷答案（已校验 · 仅作参考，非本地判断）</h4>' +
      '<div class="sr-ef-meta">examId：' + esc(feed.examId || '') + ' · 交易日：' + esc(feed.collectDate || '') + ' · 股票：' + esc(feed.targetSlug || '') + ' · 考生：' + takerLabel + ' · 有效期至：' + esc(feed.validUntil || '') + ' · ' + reviewLabel + (flags.length ? '<br>' + flags.join(' ') : '') + '</div>' +
      bodyHtml;
    box.hidden = false;
  }
  function hideExamFeed() { const box = document.getElementById('srExamFeed'); if (box) { box.hidden = true; box.innerHTML = ''; } }
  function notifyBadge090(symbol, date, feed) {
    try { if (window.ExamBadge && typeof window.ExamBadge.applyM099Lookup === 'function') window.ExamBadge.applyM099Lookup({ target: symbol || null, date: date || null, feed: feed || null }); } catch (e) { /* 徽标组件缺失不阻断 */ }
  }
  /** 按当前 symbol/date 查询 M099 的已通过 feed；无匹配/过期/失败只隐藏外部块并展示空态，绝不串股串日 */
  async function loadM099Feed(symbol, date) {
    const tk = ++feedToken;
    state.feedTarget = symbol || null; state.feedDate = date || null;
    if (!state.examOutsource) { hideExamFeed(); notifyBadge090(symbol, date, null); return null; }
    if (!symbol || !date) { hideExamFeed(); notifyBadge090(symbol, date, null); return null; }
    try {
      const res = await fetch('/api/exam/feed/M099/lookup?target=' + encodeURIComponent(symbol) + '&date=' + encodeURIComponent(date), { cache: 'no-store' });
      const j = await res.json().catch(function () { return null; });
      if (tk !== feedToken) return null; // 已切股/切日期，丢弃过期响应
      if (res.ok && j && j.ok && j.feed && j.feed.expired !== true && j.feed.fields && examDoubleOk(j.feed)) { renderExamFeed(j.feed); notifyBadge090(symbol, date, j.feed); return j.feed; }
      hideExamFeed(); notifyBadge090(symbol, date, (j && j.feed) || null);
      // 当前日期无匹配：仅提示该股已有哪些交易日的通过答案（仍需用户在日历手动切到该日查看，绝不自动串日展示）
      if (j && Array.isArray(j.availableDates) && j.availableDates.length) {
        const box = document.getElementById('srExamFeed');
        if (box) { box.innerHTML = '<div class="sr-ef-meta">该股（' + esc(symbol) + '）已通过校验的外部答案交易日：' + esc(j.availableDates.join('、')) + '；请在上方日历选择对应日期查看。</div>'; box.hidden = false; }
      }
      return null;
    } catch (e) { if (tk === feedToken) { hideExamFeed(); notifyBadge090(symbol, date, null); } return null; }
  }
  /** 只读错题集块：数据来自 GET /api/exam/mistakes?module=M099；不提供任何写/编辑入口 */
  async function loadMistakes() {
    const box = document.getElementById('srMistakes');
    if (!box) return;
    box.innerHTML = '<h4>错题集 · M099（只读）</h4><div class="sr-mk-note">加载中…</div>';
    try {
      const r = await fetch('/api/exam/mistakes?module=M099', { cache: 'no-store' });
      const j = await r.json();
      if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
      const list = j.list || []; const freq = j.freq || []; const high = j.highFreq || [];
      const note = '口径：' + ((j.caliber && j.caliber.last30d) || '近 30 天=最近 30 天内不同错题 key 数') + '；' + ((j.caliber && j.caliber.percent) || '20% 为全量 key 占比') + '；只读展示，不可编辑。';
      let h = '<h4>错题集 · M099（只读）</h4><div class="sr-mk-note">' + esc(note) + '</div>';
      if (!list.length) h += '<div class="sr-mk-empty">暂无错题（真实错题来自真实拒收/阅卷不通过，如实为 0，不伪造）。</div>';
      else {
        h += '<table><thead><tr><th>时间</th><th>examId</th><th>字段</th><th>类型</th><th>判定方</th><th>次数</th><th>原因</th><th>处置</th></tr></thead><tbody>';
        list.forEach(function (x) { h += '<tr><td>' + esc(x.lastTs || x.ts || '') + '</td><td>' + esc(x.examId || '') + '</td><td>' + esc(x.field || '') + '</td><td>' + esc(x.type || '') + '</td><td>' + esc(x.judge || '') + '</td><td>' + esc(x.attempts == null ? '' : x.attempts) + '</td><td>' + esc(x.reason || '') + '</td><td>' + esc(x.disposition || '') + '</td></tr>'; });
        h += '</tbody></table>';
      }
      h += '<h4>频率（近 30 天 / 全量）</h4>';
      if (!freq.length) h += '<div class="sr-mk-empty">暂无频率数据。</div>';
      else {
        h += '<table><thead><tr><th>字段</th><th>类型</th><th>近30天</th><th>全量</th></tr></thead><tbody>';
        freq.forEach(function (x) { h += '<tr><td>' + esc(x.field || '') + '</td><td>' + esc(x.type || '') + '</td><td>' + esc(x.last30d == null ? '' : x.last30d) + '</td><td>' + esc(x.total == null ? '' : x.total) + '</td></tr>'; });
        h += '</tbody></table>';
      }
      h += '<h4>高频错题 TOP</h4>';
      if (!high.length) h += '<div class="sr-mk-empty">暂无高频错题（阈值：近 30 天不同错题 key 数 ≥3，或占该字段全量 key 比例 ≥20%）。</div>';
      else h += '<ul>' + high.map(function (x) { return '<li>' + esc(x.field || '') + ' / ' + esc(x.type || '') + '：近 30 天 ' + esc(x.last30d) + ' 次，全量 ' + esc(x.total) + ' 次</li>'; }).join('') + '</ul>';
      box.innerHTML = h;
    } catch (e) {
      box.innerHTML = '<h4>错题集 · M099（只读）</h4><div class="sr-mk-empty">读取失败（不影响复盘查看）：' + esc(e.message || e) + '</div>';
    }
  }

  /** [第19条 P2-9] 按钮文案随选中日期变：历史日期不再误写「生成今日复盘」。 */
  function syncRunButtonLabel() {
    const btn = document.getElementById('srRun');
    const inp = document.getElementById('srDate');
    if (!btn || !inp) return;
    // 第 155 条 v17：M099 本地生成已删除，按钮恒为停用，只展示外部答案或空态
    btn.textContent = '本地生成已停用（试卷模式）'; btn.title = '第 155 条 v17：本地生成已删除，仅展示外部答案或空态'; btn.disabled = true; return;
  }

  /** [20261113b] 日历菜单：按历史记录日期前后跳转（dir=+1 更早、-1 更新）。
   *  历史由 loadHistory 在每次切股/生成后写入 state.history；为空时兜底提示，不发请求。 */
  function stepDate(dir) {
    if (!state.symbol) { setStatus('请先切换个股'); return; }
    if (!state.history.length) { setStatus('暂无历史复盘可切换'); return; }
    const dates = state.history.map(function (r) { return r.date; });
    const inp = document.getElementById('srDate');
    const cur = (inp && inp.value) || '';
    let idx = dates.indexOf(cur);
    if (idx < 0) idx = 0;
    const next = Math.min(dates.length - 1, Math.max(0, idx + dir));
    if (next === idx) { setStatus(dir > 0 ? '已是最早一份复盘' : '已是最新一份复盘'); return; }
    viewDate(state.symbol, dates[next]);
  }

  function setStatus(msg) {
    const el = document.getElementById('srStatus');
    if (el) el.textContent = msg || '';
  }
  function setLoading(on) {
    const btn = document.getElementById('srRun');
    if (btn) btn.disabled = !!on || true;
    const card = document.getElementById('srCard');
    if (on && card) card.innerHTML = '<div class="sr-loading"><span class="sr-spinner"></span>正在采集行情 / 板块 / 资金 / 消息面数据并生成复盘…（首次约需 1-3 分钟）</div>';
    // 数据加载完成或失败时立即移除 loading 状态，不残留
    if (!on && card && card.querySelector('.sr-loading')) card.innerHTML = '<div class="sr-empty">生成失败，请重试。</div>';
  }

  async function api(url, opts) {
    const res = await fetch(url, opts);
    const j = await res.json().catch(() => null);
    if (!res.ok || !j || j.success === false) {
      const err = new Error((j && j.error) || ('HTTP ' + res.status));
      err.status = res.status;
      err.code = (j && j.code) || null;
      throw err;
    }
    return j;
  }

  /** [20261113b] 只拉取历史日期供日历菜单前后切换，不再渲染日期 chip 列表。
   *  [第154条 S1] 返回契约改为对象 {reviews, defaultDate, today}；不再把日历回落到最新历史日期（修复默认显示 12-28）。 */
  async function loadHistory(symbol) {
    const out = { reviews: [], defaultDate: browserTodayStr(), today: browserTodayStr() };
    if (!symbol) { state.history = []; return out; }
    try {
      const j = await api('/api/stock-review/' + encodeURIComponent(symbol) + '/history');
      state.history = Array.isArray(j.reviews) ? j.reviews : [];
      out.reviews = state.history;
      const ymd = /^\d{4}-\d{2}-\d{2}$/;
      out.defaultDate = (j.defaultDate && ymd.test(String(j.defaultDate))) ? String(j.defaultDate) : browserTodayStr();
      out.today = (j.today && ymd.test(String(j.today))) ? String(j.today) : browserTodayStr();
      state.defaultDate = out.defaultDate;
    } catch (e) {
      state.history = [];
      state.defaultDate = browserTodayStr();
      out.reviews = [];
      out.defaultDate = state.defaultDate;
      out.today = state.defaultDate;
    }
    const inp = document.getElementById('srDate');
    if (inp) {
      if (state.history.length) {
        const dates = state.history.map(function (r) { return r.date; }).sort();
        inp.min = dates[0];
        inp.title = '点选任意日期查看当日复盘（已有复盘 ' + state.history.length + ' 份）';
      } else {
        inp.removeAttribute('min');
        inp.title = '点选任意日期查看当日复盘（暂无历史记录）';
      }
      inp.max = out.today || out.defaultDate;
    }
    return out;
  }

  function renderMeta(rec) {
    const box = document.getElementById('srMeta');
    if (!box) return;
    const chips = [];
    if (rec.name) chips.push('<span class="sr-chip"><b>' + esc(rec.name) + '</b>（' + esc(rec.symbol) + '）</span>');
    if (rec.marks && rec.marks.rating) {
      // [20261110f B0-8] 语义色：S/A=红（正面）、B=中性灰（观察）、C=绿（负面），不把 B 染成红。
      const r = rec.marks.rating;
      const cls = (r === 'S' || r === 'A') ? 'sr-chip-up' : (r === 'C' ? 'sr-chip-down' : 'sr-chip-flat');
      chips.push('<span class="sr-chip">评级判定 <b class="' + cls + '">' + esc(r) + '</b></span>');
    }
    if (rec.marks && rec.marks.giveupTriggered != null) {
      // [20261124b] 「放弃信号」改口径为「失效判定」：触发/未触发均为中性逻辑状态，不染红绿（方向由评级与正文承载）
      chips.push('<span class="sr-chip">失效判定 <b class="sr-chip-flat">' + (rec.marks.giveupTriggered ? '触发' : '未触发') + '</b></span>');
    }
    if (rec.giveupStreak > 0) {
      chips.push('<span class="sr-chip">连续失效 <b>' + esc(rec.giveupStreak) + '</b> 天</span>');
    }
    if (rec.poolEntry) {
      chips.push('<span class="sr-chip">来自大盘复盘观察池（' + esc(rec.poolDate || '') + '）</span>');
    }
    // [任务卡 #059] 盘面归因 chip：归因是逻辑状态、非涨跌方向，一律中性灰不染红绿。
    // 历史记录无 marketLinkage 字段 → 不渲染；note 作为 title 悬停提示，说明属于哪一种归因。
    if (rec.marketLinkage && rec.marketLinkage.type) {
      const LINKAGE_LABEL = {
        systemicAligned: '随大盘同步', counterTrend: '逆势表现', systemicContext: '大盘环境说明',
        divergent: '个股自身差异', sectorDriven: '板块因素驱动', weak: '弱化大盘因素', insufficient: '数据不足',
      };
      const mlLabel = LINKAGE_LABEL[rec.marketLinkage.type] || rec.marketLinkage.type;
      const mlTip = rec.marketLinkage.note ? (' title="' + esc(rec.marketLinkage.note) + '"') : '';
      chips.push('<span class="sr-chip sr-chip-flat"' + mlTip + '>盘面归因 <b>' + esc(mlLabel) + '</b></span>');
    }
    if (rec.llm && rec.llm.degraded) {
      chips.push('<span class="sr-chip sr-chip-flat">AI 暂不可用，已发布数据快照</span>');
    } else if (rec.llm && rec.llm.model) {
      chips.push('<span class="sr-chip">AI 生成 · ' + esc(rec.llm.model) + '</span>');
    }
    box.innerHTML = chips.join('');
  }

  function renderBanner(rec) {
    const b = document.getElementById('srBanner');
    if (!b) return;
    const gaps = (rec && Array.isArray(rec.dataGaps)) ? rec.dataGaps : [];
    // [第29条 返工 R0] 口径/来源说明独立容器：只进「数据口径」折叠区（默认折叠），永不进横幅正文行
    const notes = (rec && Array.isArray(rec.dataNotes)) ? rec.dataNotes : [];
    const giveup = rec && rec.giveupStreak >= 3;
    if (giveup || gaps.length || notes.length) {
      b.style.display = 'block';
      const parts = [];
      if (giveup) {
        parts.push('⚠️ 该股已连续 <b>' + esc(rec.giveupStreak) + '</b> 个复盘日触发失效条件——今日卡片末尾的「连续失效反查」一节已用历史记录反查 AI 漏看的数据与环境变化，请重点阅读。');
      }
      // [20261113d] 历史补生成 / 数据缺口如实告知（不静默）
      // [第29条 A3 返工 R3] 横幅分层：只报 missing（⚠️ 数据不足）与 anomaly（ℹ️ 当日数据提示），
      // 每条压一行内；caliber（固有口径，每天一样）收进「数据口径」可展开区（默认折叠），不占横幅。
      // [第31条 S3-ui] scope 类缺口防御性分流：结构性口径句（行业未识别/未纳入对照范围——天天一样，非当日故障）
      // 不进 ⚠️ 横幅，改入「数据口径」折叠区。新记录由服务端 reasonKind 分流（scope 进 dataNotes），
      // 此处兜底旧记录 dataGaps 里已落盘的 scope 句（S4 重跑前历史卡）。
      const isScopeGap = function (t) {
        return /未能识别该股所属行业|未纳入同业对照范围|未覆盖内置映射/.test(String(t || ''));
      };
      // 兼容旧记录：无 dataGapItems 时整组按 missing 处理（旧读不静默）。
      const items = (rec && Array.isArray(rec.dataGapItems) && rec.dataGapItems.length)
        ? rec.dataGapItems.map(function (it) {
            return (it.class === 'missing' && isScopeGap(it.text)) ? { text: it.text, class: 'caliber' } : it;
          })
        : gaps.map(function (g) { return { text: g, class: isScopeGap(g) ? 'caliber' : 'missing' }; });
      const missing = items.filter(function (it) { return it.class === 'missing'; });
      const anomaly = items.filter(function (it) { return it.class === 'anomaly'; });
      // [第29条 返工 R0] dataNotes 并入口径区：与 dataGaps 的 caliber 类同区展示（文本不同不重复），
      // 旧记录无 dataNotes 时自然为空数组，行为不变
      const caliber = items.filter(function (it) { return it.class === 'caliber'; })
        .concat(notes.map(function (n) { return { text: n, class: 'caliber' }; }));
      const oneLine = function (it) {
        const t = esc(it.text || '');
        return t.length > 90 ? t.slice(0, 90) + '…' : t;
      };
      if (missing.length) {
        parts.push('⚠️ 数据不足：' + missing.map(oneLine).join('；'));
      }
      if (anomaly.length) {
        parts.push('ℹ️ 当日数据提示：' + anomaly.map(oneLine).join('；'));
      }
      if (caliber.length) {
        parts.push('<details class="sr-gap-caliber"><summary>数据口径说明（' + caliber.length + ' 条，默认折叠）</summary>'
          + caliber.map(function (it) { return '<div>' + oneLine(it) + '</div>'; }).join('') + '</details>');
      }
      b.innerHTML = parts.join('<br>');
    } else {
      b.style.display = 'none';
      b.innerHTML = '';
    }
  }

  function renderReview(rec) {
    renderMeta(rec);
    renderBanner(rec);
    const card = document.getElementById('srCard');
    if (card) card.innerHTML = mdHtml(rec.markdown || '');
  }

  async function viewDate(symbol, date) {
    const tk = ++viewToken;
    const inp = document.getElementById('srDate');
    if (inp && date) inp.value = date; // 日历菜单与当前查看日期保持同步
    syncRunButtonLabel(); // [第19条 P2-9] 按钮文案随日期变
    setLoading(false);
    setStatus('查看 ' + date + ' …');
    try {
      const j = await api('/api/stock-review/' + encodeURIComponent(symbol) + '/' + date);
      if (tk !== viewToken) return;
      renderReview(j.review);
      // 当日缓存为 LLM 降级快照 → 标记下次点击「生成」自动 force 重生成（M099 局部恢复后也适用；外部模式不重生成）
      const defaultDay = state.defaultDate || todayStr();
      state.forceNext = (!true) && (j.review.date === defaultDay) && !!(j.review.llm && j.review.llm.degraded);
      if (true) setStatus('已加载本地缓存 ' + j.review.date + '（仅只读参考；外部答案按当前交易日查询，无答案显示空态）');
      else if (state.forceNext) setStatus('今日卡片是降级数据快照，点「生成今日复盘」将自动重新生成正式版');
      else setStatus('正在查看历史复盘 ' + date);
    } catch (e) {
      if (tk !== viewToken) return;
      // [第154条 S1/N2] 404 显式置空态并清空旧卡片/旧 meta/旧 banner；空态写入在 setLoading(false) 之后
      setLoading(false);
      const card = document.getElementById('srCard');
      const meta = document.getElementById('srMeta');
      const banner = document.getElementById('srBanner');
      if (meta) meta.innerHTML = '';
      if (banner) { banner.style.display = 'none'; banner.innerHTML = ''; }
      const defaultDay = state.defaultDate || todayStr();
      const isToday = date === defaultDay;
      const is404 = (e && e.status === 404) || /该日期无复盘记录/.test(String((e && e.message) || e));
      let emptyMsg;
      if (is404) {
        if (true) {
          emptyMsg = isToday
            ? ('今日（' + defaultDay + '）暂无复盘；外部试卷模式不新调本地模型，若存在已通过的外部答案将显示在上方。')
            : ('该日期（' + date + '）暂无复盘；外部试卷模式不新调本地模型，若存在已通过的外部答案将显示在上方。');
        } else {
          emptyMsg = isToday
            ? ('今日（' + defaultDay + '）暂无复盘，点上方「生成今日复盘」生成。')
            : ('该日期（' + date + '）暂无复盘，可点上方「生成 ' + date + ' 复盘」生成。');
        }
      } else if (true) {
        emptyMsg = isToday
          ? ('今日（' + defaultDay + '）暂无复盘；外部试卷模式不新调本地模型，若存在已通过的外部答案将显示在上方。')
          : ('该日期（' + date + '）暂无复盘；外部试卷模式不新调本地模型，若存在已通过的外部答案将显示在上方。');
      } else {
        emptyMsg = '读取失败：' + ((e && e.message) || e);
      }
      if (card) card.innerHTML = '<div class="sr-empty">' + esc(emptyMsg) + '</div>';
      setStatus(is404 ? (isToday ? ('今日（' + defaultDay + '）暂无复盘') : (date + ' 暂无复盘')) : (true ? '无外部答案（试卷模式空态）' : ('读取失败：' + ((e && e.message) || e))));
    }
    return loadM099Feed(symbol, date);
  }

  async function runToday() {
    // [20261113b] 观察池/代码输入已移除：生成对象固定为当前个股
    const symbol = state.symbol;
    const name = state.name || null;
    if (!symbol) { setStatus('请先切换个股'); return; }
    // [20261113c] 生成日期 = 日历选中日期（原实现永远按「今天」生成，周末会把最近交易日数据
    // 写成休息日卡片）。日历为空时回落今天；非交易日由后端拒绝并回显原因。
    const dateInp = document.getElementById('srDate');
    const targetDate = (dateInp && dateInp.value) || todayStr();
    // 第 155 条 v17：本地生成/刷新调用点已删除；按钮只刷新外部答案展示或空态，不 POST /run
    setStatus('第 155 条 v17 试卷模式：本地生成已删除，仅展示已校验外部答案或空态');
    loadM099Feed(symbol, targetDate);
    return;
  }

  async function onTabSwitch(symbol, name) {
    ensureStyles();
    const root = document.getElementById('tab-stockreview');
    if (!root) return;
    if (!state.built) { buildDom(root); state.built = true; }
    // 第 137 条 P0.5：先读 EXAM_OUTSOURCE（只读配置）与只读错题集；再按当前股/日拉本地缓存与外部答案
    await loadExamConfig();
    syncRunButtonLabel();
    loadMistakes();
    // 回到该 tab 时若没有在途生成，强制复位按钮——修「上次成功后按钮永久置灰」
    if (!state.busy) setLoading(false);
    if (symbol && symbol !== state.symbol) {
      state.symbol = symbol;
      state.name = name || null;
      state.forceNext = false;
      const tk = ++viewToken;
      setStatus('');
      // [第154条 S1/N2] 先 await history 拿 defaultDate，再按其走按日期 GET（不再调 latest 接口，不再回落 12-28）
      const hist = await loadHistory(symbol);
      if (tk !== viewToken) return; // 已切股或已点生成，丢弃过期响应
      const defaultDate = hist.defaultDate || todayStr();
      const inp = document.getElementById('srDate');
      if (inp) inp.value = defaultDate; // 默认停在今日（交易日口径）
      // 按日期 GET 当前默认日；无记录时 viewDate 内显式置「今日（defaultDate）暂无复盘」空态并清空旧卡片
      const feed = await viewDate(symbol, defaultDate);
      if (feed && state.examOutsource && state.symbol === symbol) setStatus('已展示外部试卷答案（' + feed.collectDate + ' · ' + feed.targetSlug + '）');
    } else if (symbol) {
      const inp2 = document.getElementById('srDate');
      loadM099Feed(symbol, (inp2 && inp2.value) || todayStr());
    }
  }

  window.StockReviewUI = { onTabSwitch: onTabSwitch, __test: { loadM099Feed: loadM099Feed, loadExamConfig: loadExamConfig, renderExamFeed: renderExamFeed, hideExamFeed: hideExamFeed, notifyBadge090: notifyBadge090, loadHistory: loadHistory, viewDate: viewDate, todayStr: todayStr, syncRunButtonLabel: syncRunButtonLabel, state: state } };
})();
