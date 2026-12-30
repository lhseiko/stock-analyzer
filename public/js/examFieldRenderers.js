/* public/js/examFieldRenderers.js — 第 141 条 试卷化 P2：10 逻辑题 / 12 张整卡的外部文本块适配器
 * 口径（07 v1 §4.6/§4.8）：
 *   - 只做展示适配；不写台账/feed、不调本地模型、不覆盖本地数值/图表/判定。
 *   - 整卡展示走 /api/exam/feed/:feedModule/lookup?target=&date=，仅 EXAM_OUTSOURCE=on + 有效双阅 pass 才展示。
 *   - M039/M046/M052 三卡同题：共享 M039 feed；三卡必须全部 done_ext 且 examId 相同才展示。
 *   - M006/M015 字段级复用既有 #samedayExtRead / #homeHotTopicsExtRead 与 ExamBadge.applyFeed，不新建 DOM、不加徽标。
 *   - M104 独立页使用 #m104ExtRead，本文件提供 refreshM104；不接管 dailyReview 的本地 Markdown 渲染。
 */
(function () {
  'use strict';

  const CARD_DEFS = [
    { moduleId: 'M010', feedModule: 'M010', selector: '#marketOverviewCard', title: '外部 AI 大盘解读（已校验+双阅）', fields: ['marketTrend', 'fundFlow', 'sentiment'], labels: { marketTrend: '大盘走势', fundFlow: '资金流向', sentiment: '市场情绪' }, targetKind: 'market' },
    { moduleId: 'M004', feedModule: 'M004', selector: '#hotTopicsCard', title: '外部 AI 热点解读（已校验+双阅）', fields: ['hotTopics'], labels: { hotTopics: '近期热点' }, targetKind: 'stock' },
    { moduleId: 'M008', feedModule: 'M008', selector: '#aspectCard', title: '外部 AI 亮点/雷点（已校验+双阅）', fields: ['aspects'], labels: { aspects: '最大亮点 / 雷点' }, targetKind: 'stock' },
    { moduleId: 'M037', feedModule: 'M037', selector: '.valuation-merged', title: '外部 AI 估值解读（已校验+双阅）', fields: ['valuation'], labels: { valuation: '估值' }, targetKind: 'stock' },
    { moduleId: 'M039', feedModule: 'M039', selector: '#deepRevenueCost', selectorIsInner: true, group: ['M039', 'M046', 'M052'], title: '外部 AI 重大变化归因（已校验+双阅）', fields: ['cardM039'], labels: { cardM039: '营收与成本趋势' }, targetKind: 'stock' },
    { moduleId: 'M046', feedModule: 'M039', selector: '#deepRevVsCash', selectorIsInner: true, group: ['M039', 'M046', 'M052'], title: '外部 AI 重大变化归因（已校验+双阅）', fields: ['cardM046'], labels: { cardM046: '营收 vs 经营现金流净额' }, targetKind: 'stock' },
    { moduleId: 'M052', feedModule: 'M039', selector: '#deepRevVsExp', selectorIsInner: true, group: ['M039', 'M046', 'M052'], title: '外部 AI 重大变化归因（已校验+双阅）', fields: ['cardM052'], labels: { cardM052: '营收 vs 三费' }, targetKind: 'stock' },
    { moduleId: 'M064', feedModule: 'M064', selector: '#deepResearchReports', selectorIsInner: true, title: '外部 AI 研报总结（已校验+双阅）', fields: ['researchSummary'], labels: { researchSummary: '近一年券商研报观点' }, targetKind: 'stock' },
    { moduleId: 'M065', feedModule: 'M065', selector: '#deepAnnouncements', selectorIsInner: true, title: '外部 AI 公告总结（已校验+双阅）', fields: ['announcementSummary'], labels: { announcementSummary: '近一年重要公告' }, targetKind: 'stock' },
    { moduleId: 'M079', feedModule: 'M079', selector: '#industryOverviewCard', title: '外部 AI 行业指数解读（已校验+双阅）', fields: ['industryIndex'], labels: { industryIndex: '行业指数' }, targetKind: 'sector' },
    { moduleId: 'M080', feedModule: 'M080', selector: '#indProsperityCard', title: '外部 AI 行业景气度解读（已校验+双阅）', fields: ['prosperity'], labels: { prosperity: '行业景气度' }, targetKind: 'sector' },
    // 第 143 条 P3：三张整页总结卡（三题三卡，单选 summary；外部块 id/位置见 07 v1 §5.3）
    { moduleId: 'M023', feedModule: 'M023', p3: true, selector: '#techSummaryCard', extId: 'm023ExtRead', extAnchor: '#techSummaryBody', title: '外部 AI 答案（已校验+双阅）｜非本地判断', fields: ['summary'], labels: { summary: '' }, targetKind: 'stock' },
    { moduleId: 'M083', feedModule: 'M083', p3: true, selector: '#capSummaryCard', extId: 'm083ExtRead', extAnchor: '#capVolumeEngine', title: '外部 AI 答案（已校验+双阅）｜非本地判断', fields: ['summary'], labels: { summary: '' }, targetKind: 'stock' },
    { moduleId: 'M036', feedModule: 'M036', p3: true, selector: '#deepSummaryCard', extId: 'm036ExtRead', extAnchor: '#deepSummary', title: '外部 AI 答案（已校验+双阅）｜非本地判断', fields: ['summary'], labels: { summary: '' }, targetKind: 'stock' },
  ];
  const P3_IDS = ['M023', 'M083', 'M036'];
  const P3_STATE_NOTE = { modes: {} };
  const P2_STATE_NOTE = { modules: null, outsource: false, m008LocalCard: true, loadedAt: 0 };
  const cache = {};
  const last = { cards: {}, fields: {}, m104: null, p3: {} };

  function $(sel) { try { return document.querySelector(sel); } catch (_) { return null; } }
  function doubleOk(review) {
    return !!(review && review.reviewMode === 'double'
      && Array.isArray(review.reviewers) && new Set(review.reviewers).size >= 2
      && review.doublePass === true && review.dispute !== true && review.result === 'pass');
  }
  function isYmd(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }
  function validTarget(kind, target) {
    const s = String(target || '');
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(s) || /^\.+$/.test(s) || s.includes('..')) return false;
    if (kind === 'market') return s === 'MKT-ALL';
    if (kind === 'stock') return /^\d{6}$/.test(s);
    if (kind === 'sector') return /^IND-[A-Za-z0-9._-]{1,60}$/.test(s);
    if (kind === 'week') return /^WEEK-\d{4}-W\d{2}$/.test(s);
    return false;
  }
  function syncedState() {
    const eb = (typeof window !== 'undefined' && window.ExamBadge && window.ExamBadge.state) || null;
    if (eb && Array.isArray(eb.modules)) {
      P2_STATE_NOTE.modules = eb.modules;
      P2_STATE_NOTE.outsource = !!eb.outsource;
      P2_STATE_NOTE.m008LocalCard = eb.m008LocalCard !== false;
    }
    return P2_STATE_NOTE;
  }
  async function ensureState(force) {
    const st = syncedState();
    if (!force && st.modules && Date.now() - st.loadedAt < 1500) return st;
    try {
      const r = await fetch('/api/exam/modules', { cache: 'no-store' });
      const j = await r.json();
      st.modules = j.modules || []; st.outsource = !!j.outsource; st.m008LocalCard = j.m008LocalCard !== false; st.loadedAt = Date.now();
      const eb = window.ExamBadge && window.ExamBadge.state;
      if (eb) { eb.modules = st.modules; eb.outsource = st.outsource; eb.m008LocalCard = st.m008LocalCard; }
    } catch (e) { /* 读取失败按不展示处理，不影响本地 */ }
    return st;
  }
  function moduleOf(st, id) { return (st.modules || []).find((m) => m.moduleId === id) || null; }
  function hideBlock(moduleId) {
    const el = document.querySelector('[data-exam-field-block="' + moduleId + '"]');
    if (el) { el.hidden = true; el.innerHTML = ''; }
    const card = el && el.closest('[data-module-id]');
    // 外部块隐藏时不改本地数值/图表；仅移除本模块自己挂的“外”徽标
    document.querySelectorAll('.exam-badge[data-p2-module-id="' + moduleId + '"], .exam-badge[data-module-id="' + moduleId + '"]').forEach((b) => b.remove());
    if (card && card.getAttribute('data-origin') === 'ext') card.setAttribute('data-origin', 'none');
    last.cards[moduleId] = { display: false };
  }
  function ensureBlock(card, moduleId, title) {
    let el = card.querySelector(':scope > .exam-p2-ext[data-exam-field-block="' + moduleId + '"]');
    if (!el) {
      el = document.createElement('div');
      el.className = 'exam-p2-ext';
      el.setAttribute('data-exam-field-block', moduleId);
      el.setAttribute('data-readonly', '1');
      card.appendChild(el);
    }
    el.hidden = false;
    el.innerHTML = '';
    const t = document.createElement('div'); t.className = 'exam-p2-ext-title'; t.textContent = title; el.appendChild(t);
    return el;
  }
  function markExtBadge(card, m) {
    if (!card || !m) return;
    card.setAttribute('data-origin', 'ext');
    card.querySelectorAll('.exam-badge[data-p2-module-id="' + m.moduleId + '"]').forEach((b) => b.remove());
    const b = document.createElement('span');
    b.className = 'exam-badge exam-badge-ext';
    b.textContent = '外';
    b.title = '来源：外部 AI 答案（已校验+阅卷）';
    b.setAttribute('data-module-id', m.moduleId);
    b.setAttribute('data-p2-module-id', m.moduleId);
    const host = card.querySelector(':scope > .score-label, :scope > h3, :scope .chart-header h3, :scope h3, :scope .hot-topics-head .score-label') || card;
    host.appendChild(b);
  }
  function renderFields(card, moduleId, title, fields, labels, meta) {
    const el = ensureBlock(card, moduleId, title);
    (fields.length ? fields : Object.keys(meta)).forEach((f) => {
      const raw = meta[f];
      if (raw == null || raw === '') return;
      const row = document.createElement('div'); row.className = 'exam-p2-ext-item'; row.setAttribute('data-exam-field', f);
      const lab = document.createElement('div'); lab.className = 'exam-p2-ext-label'; lab.textContent = (labels && labels[f]) || f;
      const body = document.createElement('div'); body.className = 'exam-p2-ext-text'; body.textContent = String(raw);
      row.appendChild(lab); row.appendChild(body); el.appendChild(row);
    });
  }
  // ===== 第 143 条 P3：三张整页总结卡（M023/M083/M036）外部块、四态与本地只读降级 =====
  function p3ClearBadge(card, moduleId) {
    if (!card) return;
    card.querySelectorAll('.exam-badge[data-p2-module-id="' + moduleId + '"], .exam-badge[data-module-id="' + moduleId + '"]').forEach((b) => b.remove());
    if (card.getAttribute('data-origin') === 'ext') card.setAttribute('data-origin', 'none');
  }
  function p3EnsureExt(def, card) {
    let el = card.querySelector(':scope > .exam-p2-ext[data-exam-field-block="' + def.moduleId + '"]');
    if (!el) {
      el = document.createElement('div');
      el.className = 'exam-p2-ext';
      el.setAttribute('data-exam-field-block', def.moduleId);
      el.setAttribute('data-readonly', '1');
      const anchor = def.extAnchor ? card.querySelector(def.extAnchor) : null;
      if (anchor && anchor.parentNode === card) card.insertBefore(el, anchor.nextSibling);
      else card.appendChild(el);
    }
    el.id = def.extId;
    el.setAttribute('data-readonly', '1');
    return el;
  }
  function p3HideExternal(def) {
    const card = findCard(def);
    const el = (card && card.querySelector(':scope > .exam-p2-ext[data-exam-field-block="' + def.moduleId + '"]')) || document.getElementById(def.extId);
    if (el) { el.hidden = true; el.innerHTML = ''; }
    if (card) p3ClearBadge(card, def.moduleId);
    last.cards[def.moduleId] = { display: false };
  }
  function p3EnsureNote(card, def) {
    let n = card.querySelector(':scope > .exam-p3-local-note[data-exam-p3-note="' + def.moduleId + '"]');
    if (!n) {
      n = document.createElement('div');
      n.className = 'exam-p3-local-note';
      n.setAttribute('data-exam-p3-note', def.moduleId);
      const anchor = def.extAnchor ? card.querySelector(def.extAnchor) : null;
      if (anchor && anchor.parentNode === card) card.insertBefore(n, anchor);
      else card.appendChild(n);
    }
    return n;
  }
  // mode: 'normal'（off / 非 done_ext，原样本地）| 'ext'（有效外部答案，隐藏本地总结）| 'readonly'（on+done_ext 但无有效外部答案：本地旧缓存只读、禁生成）
  function p3SetLocal(def, mode) {
    const card = findCard(def);
    if (!card) return;
    const note = p3EnsureNote(card, def);
    note.hidden = (mode !== 'readonly');
    note.textContent = mode === 'readonly' ? '本地旧缓存（只读，非外部答案）' : '';
    P3_STATE_NOTE.modes[def.moduleId] = mode;
    if (def.moduleId === 'M023') {
      const body = document.getElementById('techSummaryBody');
      const noteEl = document.getElementById('techSummaryNote');
      if (mode === 'ext') {
        card.setAttribute('data-exam-ext-active', 'M023'); card.removeAttribute('data-exam-p3-lock');
        if (body) { body.hidden = true; body.style.display = 'none'; }
        if (noteEl) { noteEl.hidden = true; noteEl.style.display = 'none'; }
      } else if (mode === 'readonly') {
        card.removeAttribute('data-exam-ext-active'); card.setAttribute('data-exam-p3-lock', 'M023');
        if (body) { body.hidden = false; body.style.display = ''; }
        if (noteEl) { noteEl.hidden = false; noteEl.style.display = ''; }
      } else {
        card.removeAttribute('data-exam-ext-active'); card.removeAttribute('data-exam-p3-lock');
        if (body) { body.hidden = false; body.style.display = ''; }
        if (noteEl) { noteEl.hidden = false; noteEl.style.display = ''; }
      }
      return;
    }
    if (def.moduleId === 'M083') {
      if (mode === 'ext') { card.setAttribute('data-exam-ext-active', 'M083'); card.removeAttribute('data-exam-p3-lock'); }
      else if (mode === 'readonly') { card.removeAttribute('data-exam-ext-active'); card.setAttribute('data-exam-p3-lock', 'M083'); }
      else { card.removeAttribute('data-exam-ext-active'); card.removeAttribute('data-exam-p3-lock'); }
      return;
    }
    if (def.moduleId === 'M036') {
      const box = document.getElementById('deepSummary');
      if (mode === 'ext') {
        card.setAttribute('data-exam-ext-active', 'M036'); card.removeAttribute('data-exam-p3-lock');
        if (box) { box.hidden = true; box.style.display = 'none'; }
      } else if (mode === 'readonly') {
        card.removeAttribute('data-exam-ext-active'); card.setAttribute('data-exam-p3-lock', 'M036');
        if (box) { box.hidden = false; box.style.display = ''; }
      } else {
        card.removeAttribute('data-exam-ext-active'); card.removeAttribute('data-exam-p3-lock');
        if (box) { box.hidden = false; box.style.display = ''; }
      }
    }
  }
  async function renderP3(def, st, ctx) {
    const m = moduleOf(st, def.moduleId);
    const card = findCard(def);
    // off：不展示外部块/外标，本地 UI 原样
    if (!st.outsource) { p3HideExternal(def); if (card) p3SetLocal(def, 'normal'); last.p3[def.moduleId] = { mode: 'normal', display: false, reason: 'outsource-off' }; return; }
    // on 但非 done_ext（suggest/partial/mixed 等）：不展示外部，本地正常
    if (!m || m.state !== 'done_ext') { p3HideExternal(def); if (card) p3SetLocal(def, 'normal'); last.p3[def.moduleId] = { mode: 'normal', display: false, reason: 'state:' + ((m && m.state) || 'missing') }; return; }
    const target = ctxTarget(def, ctx);
    const date = String(ctx.date || '');
    if (!card) { last.p3[def.moduleId] = { mode: 'readonly', display: false, reason: 'card-missing' }; return; }
    if (!validTarget(def.targetKind, target) || !isYmd(date)) { p3HideExternal(def); p3SetLocal(def, 'readonly'); last.p3[def.moduleId] = { mode: 'readonly', display: false, reason: 'invalid-target' }; return; }
    let res;
    try { res = await lookup(def.feedModule, target, date); } catch (e) { res = { status: 0, json: {} }; }
    const j = res.json || {};
    const f = j.feed;
    const ok = res.status === 200 && j.ok !== false && !j.expired && f && doubleOk(f.review) && f.fields && typeof f.fields.summary === 'string' && f.fields.summary.trim() !== '';
    if (!ok) {
      // on+done_ext 但无有效 feed/过期/未双阅：外块隐藏清空无外标；本地旧缓存只读展示 + 标注，禁生成
      p3HideExternal(def);
      p3SetLocal(def, 'readonly');
      last.p3[def.moduleId] = { mode: 'readonly', display: false, target, date, reason: j.expired ? 'expired' : 'no-valid-feed' };
      return;
    }
    const el = p3EnsureExt(def, card);
    el.hidden = false;
    el.innerHTML = '';
    const t = document.createElement('div'); t.className = 'exam-p2-ext-title'; t.textContent = '外部 AI 答案（已校验+双阅）｜非本地判断';
    const b = document.createElement('div'); b.className = 'exam-p2-ext-text'; b.setAttribute('data-exam-field', 'summary'); b.textContent = String(f.fields.summary);
    el.appendChild(t); el.appendChild(b);
    p3SetLocal(def, 'ext');
    markExtBadge(card, m);
    last.cards[def.moduleId] = { display: true, examId: f.examId || null, validUntil: f.validUntil || null, fields: ['summary'] };
    last.p3[def.moduleId] = { mode: 'ext', display: true, examId: f.examId || null, target, date };
  }
  function findCard(def) {
    const root = $(def.selector);
    if (!root) return null;
    if (def.selectorIsInner) return root.closest('.chart-card, .home-card, .card, .panel, section') || root.parentElement;
    return root;
  }
  function ctxTarget(def, ctx) {
    if (def.targetKind === 'market') return 'MKT-ALL';
    if (def.targetKind === 'stock') return String(ctx.symbol || '');
    if (def.targetKind === 'sector') {
      const code = String(ctx.industryCode || '').trim();
      if (!code) return '';
      return code.startsWith('IND-') ? code : 'IND-' + code;
    }
    return '';
  }
  async function lookup(moduleId, target, date) {
    const key = moduleId + '|' + target + '|' + date;
    const r = await fetch('/api/exam/feed/' + encodeURIComponent(moduleId) + '/lookup?target=' + encodeURIComponent(target) + '&date=' + encodeURIComponent(date), { cache: 'no-store' });
    let j = null; try { j = await r.json(); } catch (_) { j = null; }
    return { status: r.status, json: j || {} };
  }
  async function renderOneGroup(st, def, ctx) {
    if (def.p3) { await renderP3(def, st, ctx); return; }
    const group = def.group || [def.moduleId];
    // 三卡同题门禁（客户端兜底；服务端 lookup 也校验）
    if (group.length > 1) {
      const ms = group.map((id) => moduleOf(st, id));
      const examId = ms[0] && ms[0].examId;
      if (!ms.every((m) => m && m.state === 'done_ext' && m.examId && m.examId === examId)) { group.forEach(hideBlock); return; }
    }
    const m = moduleOf(st, def.moduleId);
    if (!m || m.state !== 'done_ext') { group.forEach(hideBlock); return; }
    if (!st.outsource) { group.forEach(hideBlock); return; }
    const target = ctxTarget(def, ctx);
    const date = String(ctx.date || '');
    if (!validTarget(def.targetKind, target) || !isYmd(date)) { group.forEach(hideBlock); return; }
    const key = def.feedModule + '|' + target + '|' + date;
    let res = cache[key];
    // 每次刷新都重查（轻量 GET），避免 TTL 到期/撤卷后残留旧正文
    try { res = await lookup(def.feedModule, target, date); cache[key] = res; } catch (e) { res = cache[key] || { status: 0, json: {} }; }
    const j = res.json || {};
    const f = j.feed;
    const ok = res.status === 200 && j.ok !== false && !j.expired && f && doubleOk(f.review) && f.fields;
    if (!ok) { group.forEach(hideBlock); return; }
    // 三卡同题：feed.examId 须与三卡当前 examId 一致
    if (group.length > 1) {
      const ids = group.map((id) => (moduleOf(st, id) || {}).examId);
      if (!ids.every((x) => x === f.examId)) { group.forEach(hideBlock); return; }
    }
    for (const id of group) {
      const gdef = CARD_DEFS.find((d) => d.moduleId === id) || def;
      const gm = moduleOf(st, id);
      const card = findCard(gdef);
      if (!card || !gm) { hideBlock(id); continue; }
      const vals = {};
      for (const fn of gdef.fields) if (f.fields[fn] != null && f.fields[fn] !== '') vals[fn] = f.fields[fn];
      if (!Object.keys(vals).length) { hideBlock(id); continue; }
      renderFields(card, id, gdef.title, gdef.fields, gdef.labels, vals);
      markExtBadge(card, gm);
      last.cards[id] = { display: true, examId: f.examId, validUntil: f.validUntil, fields: gdef.fields.filter((x) => x in vals) };
    }
  }
  let _latestDateCache = null;
  function localYmd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  async function latestTradingDate() {
    if (_latestDateCache) return _latestDateCache;
    const d = new Date();
    for (let i = 0; i < 14; i++) {
      const ymd = localYmd(d);
      try {
        const r = await fetch('/api/calendar/is-trading-day?date=' + ymd, { cache: 'no-store' });
        const j = await r.json();
        if (j && j.success !== false && (j.is_trading_day === true || j.is_trading_day === 1 || j.is_trading_day === '1')) { _latestDateCache = ymd; return ymd; }
      } catch (e) { /* fallback continue */ }
      d.setDate(d.getDate() - 1);
    }
    _latestDateCache = localYmd(new Date());
    return _latestDateCache;
  }
  function isoWeekKey(ymd) {
    const dt = new Date(ymd + 'T00:00:00');
    dt.setDate(dt.getDate() + 3 - ((dt.getDay() + 6) % 7));
    const week1 = new Date(dt.getFullYear(), 0, 4);
    const w = 1 + Math.round(((dt - week1) / 86400000 - 3 + ((week1.getDay() + 6) % 7)) / 7);
    return 'WEEK-' + dt.getFullYear() + '-W' + String(w).padStart(2, '0');
  }
  async function refresh(ctx) {
    const c = Object.assign({}, ctx || {});
    if (!isYmd(c.date)) c.date = await latestTradingDate();
    const st = await ensureState(!!c.forceState);
    const seen = new Set();
    for (const def of CARD_DEFS) {
      const gk = (def.group || [def.moduleId]).join(',');
      if (seen.has(gk)) continue; seen.add(gk);
      try { await renderOneGroup(st, def, c); } catch (e) { (def.group || [def.moduleId]).forEach(hideBlock); }
    }
    return last.cards;
  }

  function fieldEl(moduleId) {
    return document.getElementById(moduleId === 'M006' ? 'samedayExtRead' : 'homeHotTopicsExtRead')
      || document.querySelector('[data-module-id="' + moduleId + '"][data-exam-field="extRead"]');
  }
  async function refreshField(moduleId, target, date) {
    if (!isYmd(date)) date = await latestTradingDate();
    if (moduleId === 'M015' && !validTarget('week', target)) target = isoWeekKey(date);
    const st = await ensureState(false);
    const el = fieldEl(moduleId);
    const m = moduleOf(st, moduleId) || { moduleId, state: 'mixed' };
    const hide = () => { if (el) { el.hidden = true; el.innerHTML = ''; } last.fields[moduleId] = { display: false }; };
    if (!el) return { display: false };
    if (!st.outsource || !isYmd(date)) { hide(); return { display: false }; }
    const kind = moduleId === 'M015' ? 'week' : 'stock';
    if (!validTarget(kind, target)) { hide(); return { display: false }; }
    let res;
    try { res = await lookup(moduleId, target, date); } catch (e) { hide(); return { display: false }; }
    const j = res.json || {};
    if (res.status !== 200 || j.ok !== true || j.display !== true || typeof j.extRead !== 'string' || !j.extRead) { hide(); return { display: false }; }
    if (window.ExamBadge && typeof window.ExamBadge.applyFeed === 'function') {
      window.ExamBadge.applyFeed(el, m, { fields: { extRead: j.extRead } });
    } else {
      el.textContent = j.extRead; el.hidden = false;
    }
    last.fields[moduleId] = { display: true, examId: j.examId || null, validUntil: j.validUntil || null };
    return last.fields[moduleId];
  }

  // M104 独立页：refreshM104(date) 只写 #m104ExtRead，不覆盖 #drMain
  function m104Box() {
    let el = document.getElementById('m104ExtRead');
    if (!el) {
      const main = document.getElementById('drMain');
      if (!main || !main.parentNode) return null;
      el = document.createElement('div'); el.id = 'm104ExtRead'; el.className = 'exam-p2-ext m104-ext-read'; el.hidden = true;
      main.parentNode.insertBefore(el, main);
    }
    return el;
  }
  async function refreshM104(date, force, gaps) {
    const st = await ensureState(!!force);
    const el = m104Box();
    const main = document.getElementById('drMain');
    const m = moduleOf(st, 'M104');
    const extOn = !!(st.outsource && m && m.state === 'done_ext');
    const esc104 = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const settle = (state, extra) => {
      if (el) { el.hidden = state !== 'feed'; if (state !== 'feed') el.innerHTML = ''; }
      if (main) {
        if (state === 'feed') { main.hidden = true; main.style.display = 'none'; }
        else { main.hidden = false; main.style.display = ''; }
      }
      last.m104 = Object.assign({ display: state === 'feed', state, skipLocal: extOn, date: date || null }, extra || {});
      return last.m104;
    };
    if (!extOn) {
      // off 或非 done_ext：外部块隐藏，本地以 dailyReview 原逻辑渲染
      return settle('local', { reason: 'local-mode' });
    }
    if (!isYmd(date)) return settle('empty', { reason: 'INVALID_DATE', gaps: 'breadth=null、quote=null' });
    const showEmpty = (reason) => {
      const g = (gaps == null ? 'breadth=null、quote=null' : String(gaps));
      if (main) {
        main.hidden = false; main.style.display = '';
        main.innerHTML = '<div class="dr-empty m104-waiting" data-m104-state="empty">'
          + '<h2>外部供料缺失 · 待供料</h2>'
          + '<p>M104 已外包（EXAM_OUTSOURCE=on），' + esc104(date) + ' 无有效外部答案（已校验+双阅）。按规则不渲染本地旧版或降级快照。</p>'
          + (g ? '<p class="m104-gaps">数据缺口：' + esc104(g) + '</p>' : '')
          + '</div>';
      }
      return settle('empty', { reason: reason || 'NO_VALID_FEED', gaps: g });
    };
    let res;
    try { res = await lookup('M104', 'MKT-ALL', date); } catch (e) { return showEmpty('LOOKUP_FAILED'); }
    const j = res.json || {};
    const f = j.feed;
    const ok = res.status === 200 && j.ok !== false && !j.expired && f && doubleOk(f.review) && f.fields && typeof f.fields.dailyReview === 'string' && f.fields.dailyReview;
    if (!ok) return showEmpty(j.expired ? 'FEED_EXPIRED' : 'NO_VALID_FEED');
    const settled = settle('feed', { examId: f.examId || null, validUntil: f.validUntil || null });
    if (el) {
      el.hidden = false;
      el.innerHTML = '';
      const t = document.createElement('div'); t.className = 'exam-p2-ext-title'; t.textContent = '外部 AI 每日复盘（已校验+双阅）';
      const b = document.createElement('div'); b.className = 'exam-p2-ext-text'; b.textContent = f.fields.dailyReview;
      el.appendChild(t); el.appendChild(b);
    }
    return settled;
  }
  function shouldSkipLocal(moduleId) {
    // [第 144 条] P3 三张整页总结卡本地生成链已物理删除，恒短路（与开关/台账/有效 feed 均无关）。
    if (P3_IDS.includes(moduleId)) return true;
    const st = syncedState();
    if (moduleId === 'M008' && st.m008LocalCard === false) return true;
    if (!st.outsource || !Array.isArray(st.modules)) return false;
    const m = moduleOf(st, moduleId);
    if (!m || m.state !== 'done_ext') return false;
    if (moduleId === 'M008') return true;
    return !!moduleId;
  }
  // 第 155 条 v17：M008/M124 本地生成已删除，前端不再允许本地调用
  function m008LocalAllowed() { return false; }
  function m104LocalAllowed() { return false; }

  const api = { refresh, refreshField, refreshM104, latestTradingDate, isoWeekKey, shouldSkipLocal, m008LocalAllowed, m104LocalAllowed, doubleOk, lookup, _defs: CARD_DEFS, _p3Defs: CARD_DEFS.filter((d) => d.p3), P3_IDS, _last: last, _state: P2_STATE_NOTE, _p3State: P3_STATE_NOTE };
  if (typeof window !== 'undefined') window.ExamFieldRenderers = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();