/* public/js/examBadge.js — 第 135 条 试卷化 P0：徽标组件（三态：外 / 本 / 不标）+ 未登记可见模块告警 + EXAM_OUTSOURCE 展示读 feed
 * 口径（02 §2.4）：done_ext=「外」；local=「本」；其余（mixed/partial/suggest/unsuitable/nontopic/hidden/未登记）=「不标」。
 * nontopic / unsuitable / hidden：不渲染徽标、不触发未登记告警。前端只读 modules.json / feed，不写状态。
 * 第 155 条 v17：只认服务端下发并由 /api/exam/feed 盖好的 reviewPass:true；无则展示空态，不在前端自行重算/覆盖。
 * 徽标按卡片下发（closest 容器），不按 tab / 整页标；M037 父子徽标：子块不随父面板标外（子块无 data-module-id 时不处理）。
 */
(function () {
  'use strict';
  const BADGE_LABEL = { done_ext: '外', local: '本' };
  const UNREG_ALLOW = [/^(⚠️|⏳)/, /数据不完整/, /加载中/, /确认操作$/, /编辑记录|新建记录/];
  const P2_CARDS = new Set(['M010','M104','M004','M008','M037','M039','M046','M052','M064','M065','M079','M080']);
  // 第 143 条 P3（H5）：P2 12 卡 + P3 三张整页总结卡统一为 lookup-only——不由模块级单 feed 渲染，
  // 外部块与「外」徽标只由 examFieldRenderers 按当前 target/date lookup 控制（否则会双徽标/切股残留）。
  const P3_CARDS = new Set(['M023','M083','M036']);
  const LOOKUP_ONLY = new Set([...P2_CARDS, ...P3_CARDS]);
  const state = { modules: null, feed: {}, outsource: false, m008LocalCard: true, m099: { target: null, date: null, feed: null, degraded: false }, report: { local: 0, doneExt: 0, none: 0, hiddenChecked: [], unregistered: [], resolved: 0, unresolved: [] } };

  // 第 155 条 v17：展示门禁仅认服务端下发的 reviewPass:true，前端不得自行重算/覆盖
  function doubleOk(review) {
    return !!(review && review.reviewPass === true);
  }

  function normText(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
  function h3PureText(h) {
    const c = h.cloneNode(true);
    c.querySelectorAll('a,button,.btn,[role="button"],.exam-badge').forEach((n) => n.remove());
    return normText(c.textContent);
  }
  function resolveAnchor(m) {
    const a = String(m.titleAnchor || '');
    if (!a || a === 'none' || m.anchorKind === 'none') return null;
    if (/\.html\s+h1$/i.test(a)) return null; // 独立页：不在本页
    if (m.anchorKind === 'h3-text') {
      const hs = [...document.querySelectorAll('h3')].filter((h) => h3PureText(h) === a);
      return hs.length === 1 ? hs[0] : null;
    }
    try { return document.querySelector(a); } catch (_) { return null; }
  }
  function cardOf(el) {
    const tagged = el.closest('[data-module-id]');
    if (tagged) {
      if (tagged !== el) return tagged;
      // 锚点自身就是带 data-module-id 的卡片（如 #techScoreCard / #samedayCard，含无 h3 的 .score-card）→ 卡片即本元素
      if (!/^H[1-6]$/.test(el.tagName)) return el;
    }
    return el.closest('.chart-card, .home-card, .card, .score-card, .sd-sec, .panel, section') || el.parentElement || el;
  }
  function setBadge(card, m, label) {
    card.querySelectorAll(':scope > .exam-badge, :scope .exam-badge[data-module-id="' + m.moduleId + '"], :scope .exam-badge[data-p2-module-id="' + m.moduleId + '"]').forEach((b) => b.remove());
    const b = document.createElement('span');
    b.className = 'exam-badge exam-badge-' + (label === '外' ? 'ext' : 'local');
    b.textContent = label; b.title = '来源：' + (label === '外' ? '外部 AI 答案（已校验+阅卷）' : '本地确定性计算');
    b.setAttribute('data-module-id', m.moduleId);
    // 标题位：无 h3 的 .score-card 挂到 .score-label（卡片自己的标题位），其余挂到卡内 h3
    const host = card.querySelector(':scope > .score-label, :scope > h3, :scope .chart-header h3, :scope h3') || card;
    host.appendChild(b);
  }
  function feedFor(m) {
    const f = state.feed[m.moduleId];
    if (!state.outsource || !f || f.expired) return null;
    return f;
  }
  function applyFeed(card, m, f) {
    const els = [...card.querySelectorAll('[data-exam-field]')];
    if (card.hasAttribute && card.hasAttribute('data-exam-field')) els.unshift(card);
    els.forEach((el) => {
      const field = el.getAttribute('data-exam-field');
      const v = f && f.fields ? f.fields[field] : undefined;
      if (v === undefined || v === null || v === '') { el.hidden = true; el.textContent = ''; return; }
      el.textContent = Array.isArray(v) ? v.map((x) => '· ' + x).join('\n') : String(v);
      el.hidden = false;
      if (field === 'extRead') {
        const t = document.createElement('div'); t.className = 'exam-ext-read-title'; t.textContent = '外部文字解读（非本地判断）';
        if (!el.querySelector('.exam-ext-read-title')) el.prepend(t);
      }
    });
  }

  // 第 137 条 P0.5（H1）：M099 为多卷模块——徽标不再由 /api/exam/modules 的模块级单 feed 决定，
  // 改由 stockReviewUI 按当前 symbol/date 调 /api/exam/feed/M099/lookup 后回传（window.ExamBadge.applyM099Lookup），
  // 断言挂在 .sr-wrap 的 data-origin / data-exam-degraded 上；其余模块保持 P0 逻辑不变。
  function m099Wrap(el) { return (el && el.closest && el.closest('.sr-wrap')) || (el && el.parentElement) || el; }
  function renderM099(m, el) {
    const wrap = m099Wrap(el);
    if (!wrap) return;
    wrap.querySelectorAll(':scope > .exam-badge, :scope .exam-badge[data-module-id="M099"]').forEach((b) => b.remove());
    wrap.removeAttribute('data-exam-degraded');
    if (m.state !== 'done_ext') { wrap.setAttribute('data-origin', m.state === 'local' ? 'local' : 'none'); state.report.none += 1; state.m099.degraded = false; return; }
    const f = state.outsource ? state.m099.feed : null;
    if (f && !f.expired) {
      if (doubleOk(f.review)) {
        wrap.setAttribute('data-origin', 'ext');
        state.m099.degraded = false;
        setBadge(wrap, m, '外');
        state.report.doneExt += 1;
      } else {
        // 第 138 条 S4：done_ext+on 但未双阅通过 → 不标外、不标本（混合默认不标），不置降级
        wrap.setAttribute('data-origin', 'none');
        state.m099.degraded = false;
        state.report.none += 1;
      }
    } else {
      // on 但当前 symbol/date 无 feed 或 TTL 到期：只读降级，不删文件不写状态；off 同样按本地展示且不标“外”
      wrap.setAttribute('data-origin', 'local');
      wrap.setAttribute('data-exam-degraded', '1');
      state.m099.degraded = true;
    }
  }
  /** stockReviewUI 按当前 symbol/date 查到（或查不到）M099 feed 后调用；info={target,date,feed|null} */
  function applyM099Lookup(info) {
    state.m099 = { target: (info && info.target) || null, date: (info && info.date) || null, feed: (info && info.feed) || null, degraded: false };
    if (state.modules) {
      const m = state.modules.find((x) => x.moduleId === 'M099');
      const el = m ? resolveAnchor(m) : null;
      if (m && el) {
        if (state.report.unresolved.includes('M099')) state.report.unresolved = state.report.unresolved.filter((x) => x !== 'M099');
        renderM099(m, el);
      }
      publishReport();
    }
    return state.m099;
  }

  function renderModule(m) {
    const el = resolveAnchor(m);
    if (!el) {
      if (['local', 'suggest', 'partial', 'done_ext'].includes(m.state)) state.report.unresolved.push(m.moduleId);
      return;
    }
    state.report.resolved += 1;
    if (m.moduleId === 'M099') { renderM099(m, el); return; }
    if (LOOKUP_ONLY.has(m.moduleId)) { return; } // 第 141 条 P2 / 第 143 条 P3：整卡展示由 examFieldRenderers 按 target/date lookup 后回填，不由模块级 feed 直接渲染
    const card = cardOf(el);
    card.setAttribute('data-origin', m.state === 'done_ext' ? 'ext' : m.state === 'local' ? 'local' : 'none');
    if (m.state === 'mixed') card.setAttribute('data-origin-mix', 'local,ext');
    // 第 141 条 P2：M006/M015 字段级由 examFieldRenderers 调 lookup 后走 applyFeed 注入；renderModule 不清空既有 DOM
    if (m.moduleId === 'M006' || m.moduleId === 'M015') { state.report.none += 1; return; }
    const f = m.state === 'done_ext' || (m.fieldApprovals && m.fieldApprovals.extRead) ? feedFor(m) : null;
    applyFeed(card, m, f);
    if (m.state === 'hidden') {
      const visible = !!(el.offsetParent || el.getClientRects().length);
      state.report.hiddenChecked.push({ moduleId: m.moduleId, visible });
      if (visible) console.warn('[examBadge] hidden 模块当前可见：', m.moduleId);
      return;
    }
    if (m.state === 'local') { setBadge(card, m, '本'); state.report.local += 1; return; }
    if (m.state === 'done_ext') {
      if (f) { setBadge(card, m, '外'); state.report.doneExt += 1; }
      else { card.setAttribute('data-origin', 'local'); card.setAttribute('data-exam-degraded', '1'); } // TTL 到期/无 feed：只读降级，不删文件不写状态
      return;
    }
    state.report.none += 1;
  }

  function isCoveredByModule(h) {
    const card = h.closest('[data-module-id]');
    if (card && state.modules.some((m) => card.getAttribute('data-module-id') === m.moduleId || String(m.titleAnchor).includes('#' + (card.id || '§')))) return true;
    const t = h3PureText(h);
    return state.modules.some((m) => {
      if (m.anchorKind === 'h3-text' && m.titleAnchor === t) return true;
      // 选择器锚点（含 id 直接挂在 h3 上的 #deepEarningsReportTitle、容器 h3 的 #xxx h3）→ 该锚点就是本 h3 时视为已登记（B-2）
      const a = String(m.titleAnchor || '');
      if (!a || a === 'none' || m.anchorKind === 'none' || !/^[#.]/.test(a)) return false;
      try { return document.querySelector(a) === h; } catch (_) { return false; }
    });
  }
  function scanUnregistered() {
    const seen = new Set();
    document.querySelectorAll('h3').forEach((h) => {
      if (!(h.offsetParent || h.getClientRects().length)) return; // 不可见（含 hidden 项）不告警
      const t = h3PureText(h);
      if (!t || UNREG_ALLOW.some((re) => re.test(t))) return;
      if (h.classList.contains('sr-module-title') && h.getAttribute('data-module-id')) return;
      if (h.classList.contains('sd-h')) return; // 决策页 sd-h 小节归 M112 整页（02 §2.4 allowlist）
      if (isCoveredByModule(h)) return;
      const sel = (h.id ? '#' + h.id : 'h3:' + t).slice(0, 120);
      if (seen.has(sel)) return; seen.add(sel);
      state.report.unregistered.push(sel);
      console.warn('[examBadge] 未登记可见模块 → 默认不标并告警：', sel);
      fetch('/api/exam/unregistered', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ selector: sel, text: t, page: location.pathname + location.hash }) }).catch(() => {});
    });
  }

  async function init() {
    try {
      const r = await fetch('/api/exam/modules', { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      state.modules = j.modules || []; state.feed = j.feed || {}; state.outsource = !!j.outsource; state.m008LocalCard = j.m008LocalCard !== false;
    } catch (e) { console.warn('[examBadge] 读取 /api/exam/modules 失败，页面不标：', e.message); return state.report; }
    renderAll();
    watchDom();
    return state.report;
  }
  function collectBadgeNodes() {
    const nodes = [...document.querySelectorAll('.exam-badge')].map((b) => {
      const own = b.getAttribute('data-module-id');
      const card = b.closest('[data-module-id]');
      const parent = b.parentElement || {};
      return { moduleId: own, label: b.textContent, parentTag: parent.tagName || null, parentId: parent.id || null, parentClass: typeof parent.className === 'string' ? parent.className : null, cardId: card ? (card.id || card.getAttribute('data-module-id')) : null, inOwnCard: !!(card && card.getAttribute('data-module-id') === own) };
    });
    return { count: nodes.length, nodes, mismatched: nodes.filter((n) => !n.inOwnCard) };
  }
  function publishReport() {
    // 运行时可审计（页面不显示）：报告写进 <html data-exam-badge-report>，真机验收 / 控制台可查
    const bad = collectBadgeNodes();
    state.report.badgeCount = bad.count;
    state.report.badgeNodes = bad.nodes;
    state.report.badgeMismatched = bad.mismatched;
    state.report.m099 = { target: state.m099.target, date: state.m099.date, examId: (state.m099.feed && state.m099.feed.examId) || null, expired: !!(state.m099.feed && state.m099.feed.expired), degraded: !!state.m099.degraded };
    if (bad.mismatched.length) console.warn('[examBadge] 徽标未挂在自身卡片内：', bad.mismatched);
    document.documentElement.setAttribute('data-exam-badge-report', JSON.stringify(state.report));
    document.documentElement.setAttribute('data-exam-outsource', state.outsource ? 'on' : 'off');
    window.__examBadge = state;
  }
  function renderAll() {
    state.report.local = 0; state.report.doneExt = 0; state.report.none = 0; state.report.resolved = 0; state.report.unresolved = []; state.report.hiddenChecked = []; state.report.unregistered = [];
    state.modules.forEach(renderModule);
    scanUnregistered();
    publishReport();
  }
  // JS 注入卡（股东卡 / 板块市值 / 复盘标题等）在切 tab 后才渲染：监听 DOM 变化，去抖后只补尚未定位的模块
  function watchDom() {
    if (!window.MutationObserver) return;
    let timer = null; let runs = 0;
    const mo = new MutationObserver(() => {
      if (timer || runs >= 60) return;
      timer = setTimeout(() => {
        timer = null; runs += 1;
        const pending = state.modules.filter((m) => state.report.unresolved.includes(m.moduleId));
        if (!pending.length) { mo.disconnect(); return; }
        state.report.unresolved = state.report.unresolved.filter((id) => !pending.some((m) => m.moduleId === id));
        pending.forEach(renderModule);
        state.report.unregistered = []; scanUnregistered();
        publishReport();
      }, 600);
    });
    mo.observe(document.body, { childList: true, subtree: true });
  }

  const api = { init, state, applyM099Lookup, applyFeed, doubleOk };
  if (typeof window !== 'undefined') window.ExamBadge = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => init()); else init();
  }
})();
