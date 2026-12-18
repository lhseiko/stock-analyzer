/**
 * Main Application Logic
 */

// 20261025a：量能档位视觉区分（放量系暖色 / 缩量系冷色 / 平量与数据不足默认白，用户 2026-10-25 要求）。
// [20261109b] 全工作台颜色铁律修正：放量 ≠ 利好、缩量 ≠ 利空（放量下跌同样是利空），
// 原先返回 cap-pos(红)/cap-neg(绿) 会把「量能状态」误读成方向结论。
// 改为不改语义的暖/冷中性色，保留用户要的「一眼可分辨」，但不占用红绿方向色。
// 档位真值源 lib/volumeEngine.js VOLUME_TIERS：极度缩量/温和缩量/平量/温和放量/大量/天量；
// 60日确认：放量确认/缩量确认/平量。正则覆盖全部档位词，仅对量能语义字段使用。
function volTierCls(s) {
  const t = String(s == null ? '' : s);
  if (/放量|大量|天量/.test(t)) return 'tp-vol-active';
  if (/缩量|地量/.test(t)) return 'tp-vol-quiet';
  return '';
}

// [D2-a 第 4 期返工] 资金量能综合判断视图模型（纯函数，零 DOM / 零网络）。
// 逐字复刻 app.js 原 renderViewEngine 内联逻辑（conclusion.rows + conclusion.verdict → HTML 字符串），
// 抽离目的：使「同 fixture 输入 → 新旧渲染输出逐字相等」可被行为测试证明。
// 输入：conclusion={rows:[{icon,label,text,tone,wide}], verdict:{label,tone,bull,bear,breakdown,flowSourceLabel,gateNote}} / isEstimated:boolean / esc:转义函数。
function renderCapitalConclusionHtml(conclusion, isEstimated, esc, summaryState) {
  if (!(conclusion && Array.isArray(conclusion.rows) && conclusion.rows.length)) return '';
  const v = conclusion.verdict || {};
  // [第66条 20261214c] 绿框（结论横幅）支持三态：
  //   idle/fail → 原样显示「🎯 资金面中性偏空」；loading → 附「正在逐卡解读…」；
  //   ok → 换成两阶段生成的整页总结正文，档位降为左上角小徽标（不让 AI 改写档位）。
  const ss = summaryState || null;
  const ssOk = !!(ss && ss.status === 'ok' && ss.overall);
  const ssLoading = !!(ss && ss.status === 'loading');
  // [第63条 S4] 卡片重排为五段：结论行（含三段账）→ 前置否决小字条 → 加权计分网格 → 提炼句 → 来源。
  // 旧的两枚多空票数胶囊已删：它们并列在结论旁，是「结论偏空、票数看多」的观感根因。
  // 两块均为 .ve-verdict 的兄弟块——该容器 flex 无 wrap，塞第三个子项窄屏必溢出（第13条实测教训）。
  const fmtSigned = (n, d) => (typeof n === 'number' && isFinite(n))
    ? `${n > 0 ? '+' : ''}${n.toFixed(typeof d === 'number' ? d : 1)}`
    : '—';

  // ---- ③ 结论行 + 三段账（证据 → 前置约束 → 结论；结论分由 finalRank 反查，永远同向）----
  const ts = v.threeStage;
  const threeStageHtml = (ts && ts.evidence && ts.constraint && ts.conclusion) ? `
      <div class="ve-three-stage">
        <span class="ve-ts-step"><b>证据</b> 净率 ${fmtSigned(ts.evidence.netRate, 3)}（可计 ${ts.evidence.avail} 分权重）→ 计分档 ${ts.evidence.scoreRank}（${fmtSigned(ts.evidence.score, 1)}）</span>
        <span class="ve-ts-arrow">→</span>
        <span class="ve-ts-step ve-ts-constraint"><b>前置约束</b> ${esc((ts.constraint.hitLabels || []).join('、') || '未命中')} → 折损 ${fmtSigned(ts.constraint.loss, 1)}</span>
        <span class="ve-ts-arrow">→</span>
        <span class="ve-ts-step ve-ts-conclusion"><b>结论</b> 档 ${ts.conclusion.finalRank}（${fmtSigned(ts.conclusion.score, 1)}）</span>
      </div>` : '';
  const verdictHtml = v.label ? `
      <div class="ve-verdict ve-verdict-${esc(v.tone || 'neutral')}${ssOk ? ' is-summarized' : ''}">
        ${ssOk ? `
        <div class="ve-summary-head">
          <span class="ve-summary-badge">🎯 ${esc(v.label)}${isEstimated ? '（资金流为估算）' : ''}</span>
          <span class="ve-summary-tag">逐卡解读 ${Array.isArray(ss.cards) ? ss.cards.length : 0} 张 → 整页总结${ss.cached ? ' · 缓存' : ''}</span>
        </div>
        <div class="ve-summary-text">${esc(ss.overall)}</div>` : `
        <span class="ve-verdict-label">🎯 ${esc(v.label)}${isEstimated ? '（资金流为估算）' : ''}</span>${ssLoading
          ? '<span class="ve-summary-loading">正在逐卡解读…</span>'
          : (ss && ss.status === 'fail'
            ? `<span class="ve-summary-loading is-fail" title="${esc(ss.message || '')}">整页总结未生成（保留原判定）</span>`
            : '')}`}
      </div>${threeStageHtml}` : '';

  // ---- ① 前置否决小字条：4 个观测位常驻，命中项按档上色，悬停给判定线 ----
  // [第68条 20261214d] 命中拆两档：is-veto（红，该位命中即独立构成一条生效否决）/ is-warn（灰黄，敏感区提示，单独不构成否决）。
  // 档位由后端 observations[].level 给，前端不判定；悬停改 data-tip 自定义浮层（原生 title 慢且易被读成结论）。
  const obs = (v.digest && Array.isArray(v.digest.observations)) ? v.digest.observations : null;
  const vetoHtml = obs ? `
      <div class="ve-veto-note">前置否决：${obs.map(o => `<span class="ve-veto-item${o.hit ? (o.level === 'veto' ? ' is-veto' : ' is-warn') : ''}" data-tip="${esc(o.hint || '')}">${esc(o.label)} ${esc(o.value)}</span>`).join('<span class="ve-veto-sep">·</span>')}</div>` : '';

  // ---- ② 加权计分网格：11 格（MFI 占格但不计分）----
  // [第68条 20261214d] ①悬停改 data-tip 自定义浮层；②「资金行为」格塞的是整段定性长文，会把格子撑变形——
  // 格内只留前 12 字 + 省略号，全文进悬停（其余 10 格本就是「值 ×权重 得分」单行，不受影响）。
  const dgItems = Array.isArray(v.digestItems) ? v.digestItems : null;
  const VE_RAW_MAX = 12;
  const gridHtml = dgItems ? `
      <div class="ve-digest-grid">${dgItems.map(it => {
        const full = String(it.raw == null ? '—' : it.raw);
        const truncated = it.key === 'behavior' && full.length > VE_RAW_MAX;
        const shown = truncated ? full.slice(0, VE_RAW_MAX) + '…' : full;
        const tip = truncated ? full : (it.note || '');
        return `<span class="ve-dg-item${it.missing ? ' is-missing' : ''}${it.counted ? '' : ' is-uncounted'}"${tip ? ` data-tip="${esc(tip)}"` : ''}><span class="ve-dg-label">${esc(it.label)}</span><span class="ve-dg-raw">${esc(shown)}</span><span class="ve-dg-weight">×${it.weight}</span><span class="ve-dg-points ve-tone-${esc(it.tone || 'neutral')}">${esc(it.display)}</span></span>`;
      }).join('')}</div>` : '';

  // ---- ④′ 单卡解读：两阶段的第一阶段产物，默认收起，供核对「总总结是不是从每张卡长出来的」----
  const cardReadsHtml = (ssOk && Array.isArray(ss.cards) && ss.cards.length) ? `
      <details class="ve-card-reads">
        <summary>展开 ${ss.cards.length} 张卡的单卡解读</summary>
        <div class="ve-card-reads-body">${ss.cards.map(c => `<div class="ve-card-read"><span class="ve-cr-label">${esc(c.label)}</span><span class="ve-cr-text">${esc(c.summary)}</span></div>`).join('')}</div>
      </details>` : '';

  // ---- 旧 payload 回落：无 digest 时保留第 13 条那套拆解行 ----
  const bd = Array.isArray(v.breakdown) && v.breakdown.length ? v.breakdown : null;
  const breakdownHtml = (!gridHtml && bd) ? `
      <div class="ve-breakdown">${bd.map(b => {
        const label = esc(b && b.label || '');
        const display = esc(b && b.display || '—');
        const capped = b && b.display && String(b.display).indexOf('已封顶') >= 0;
        return `<span class="ve-bd-item${capped ? ' is-capped' : ''}">${label} ${display}</span>`;
      }).join('')}${v.gateNote ? `<span class="ve-bd-gate">${esc(v.gateNote)}</span>` : ''}</div>` : '';

  // ---- ④ 提炼句（后端拼好，前端不二次推导）----
  const digestLineHtml = (v.digest && typeof v.digest.digestLine === 'string' && v.digest.digestLine) ? `
      <div class="ve-src-note">${esc(v.digest.digestLine)}</div>` : '';
  const srcNoteHtml = v.flowSourceLabel ? `
      <div class="ve-src-note">${esc(v.flowSourceLabel)}</div>` : '';

  // 20261212f（第 56 条 S2）的 MFI 两句长文已整体移出本卡（第63条 S4）：
  // 内容改挂 MFI 指标卡的悬停提醒，本卡下方不再出现，避免灰字淹没结论。

  const ccHtml = (r) => `
        <div class="ve-cc">
          <span class="ve-cc-label">${esc(r.icon || '')} ${esc(r.label || '')}</span>
          <span class="ve-cc-text ${r.tone === 'bull' ? 've-tone-bull' : r.tone === 'bear' ? 've-tone-bear' : ''}">${r.text || ''}</span>
        </div>`;
  const wideHtml = conclusion.rows.filter(r => r.wide).map(r => `
        <div class="ve-cc-wide">
          <span class="ve-cc-label">${esc(r.icon || '')} ${esc(r.label || '')}</span>
          <span class="ve-cc-text ${r.tone === 'bull' ? 've-tone-bull' : r.tone === 'bear' ? 've-tone-bear' : ''}">${r.text || ''}</span>
        </div>`).join('');
  const flowItems = conclusion.rows.filter(r => !r.wide);
  const flowHtml = flowItems.length ? `<div class="ve-flow-row">${flowItems.map(ccHtml).join('')}</div>` : '';
  return `
      <div class="ve-section-title">资金量能综合判断</div>
      ${verdictHtml}
      ${vetoHtml}
      ${gridHtml}
      ${cardReadsHtml}
      ${breakdownHtml}
      ${digestLineHtml}
      ${srcNoteHtml}
      ${wideHtml}
      ${flowHtml}`;
}

// === INDUSTRY_TAB_RANK_BEGIN ===
// [20261124a] 个股「行业分析」tab 上榜染色判定（纯函数，零 DOM / 零网络）。
// 输入：个股二级行业名 + 首页两份榜单缓存；输出：'up'(红) / 'down'(绿) / ''(不上榜)。
// 口径（用户 2026-11-24 裁决）：只算四个**单日**前五榜单——行业涨幅前5 / 行业跌幅前5 /
//   主力净流入前5 / 主力净流出前5；7日涨跌与近5日资金等累计榜单一律不参与。
// 取色按**榜单归属**（涨/净流入=红，跌/净流出=绿），不按该行业当日涨跌幅符号。
// 冲突优先级：涨跌榜优先于资金流榜；同级内红优先于绿（故顺序为 涨→跌→流入→流出）。
function _industryTabNormName(s) {
  return String(s == null ? '' : s)
    .replace(/[\s\u3000]+/g, '')
    .replace(/[ⅠⅡⅢⅣⅤ]+$/g, '');
}
function industryTabRankClass(industryName, marketData, capitalFlowData) {
  const target = _industryTabNormName(industryName);
  if (!target) return '';
  const listHas = (list) => Array.isArray(list) && list.some((x) => {
    if (!x || typeof x !== 'object') return false;
    return [x.name, x.rawName].some((v) => v != null && v !== '' && _industryTabNormName(v) === target);
  });
  const m = marketData && typeof marketData === 'object' ? marketData : {};
  const c = capitalFlowData && typeof capitalFlowData === 'object' ? capitalFlowData : {};
  if (listHas(m.sectorsUp)) return 'up';
  if (listHas(m.sectorsDown)) return 'down';
  if (listHas(c.todayInflowTop5)) return 'up';
  if (listHas(c.todayOutflowTop5)) return 'down';
  return '';
}
// === INDUSTRY_TAB_RANK_END ===

// === VALUE_TRAP_LABEL_BEGIN ===
// [任务卡 #064] 低估值陷阱标签渲染契约（纯函数，零 DOM / 零网络，供守卫沙箱真跑）。
// 只在 lowValuation=true 且 status 为 TRAP_HIGH / TRAP_SUSPECT 时激活；其它三态一律空态。
// 两态同时带 ⚠ 文字与图标，不依赖红/橙颜色单一区分（项目红涨绿跌语义）。
function valueTrapLabelSpec(vt) {
  const empty = { active: false, cls: '', text: '', title: '' };
  if (!vt || vt.lowValuation !== true || (vt.status !== 'TRAP_HIGH' && vt.status !== 'TRAP_SUSPECT')) return empty;
  const high = vt.status === 'TRAP_HIGH';
  const gaps = Array.isArray(vt.data_gap_warnings) ? vt.data_gap_warnings : [];
  const lines = [];
  if (vt.decision) lines.push('判定：' + vt.decision);
  if (vt.windowNote) lines.push('窗口：' + vt.windowNote);
  const vetoes = (vt.hardVetoes || []).map(x => x.label).filter(Boolean);
  if (vetoes.length) lines.push('硬否决：' + vetoes.join('；'));
  const deds = (vt.deductions || []).map(x => x.label + (x.weight > 1 ? `（按 ${x.weight} 条计）` : '')).filter(Boolean);
  if (deds.length) lines.push('扣分项：' + deds.join('；'));
  if (gaps.length) lines.push(gaps.join(' '));
  const reversals = (vt.reversalNotes || []).filter(Boolean);
  if (reversals.length) lines.push('反转信号：' + reversals.join('；'));
  const text = high ? '⚠ 低估值陷阱·高风险' : '⚠ 低估值陷阱·疑似，待人工排雷';
  return {
    active: true,
    cls: high ? 'value-trap-high' : 'value-trap-suspect',
    text: text + (gaps.length ? ' ℹ' : ''),
    title: lines.join('\n').slice(0, 1200)
  };
}
// === VALUE_TRAP_LABEL_END ===

// === PEG_FRESH_BEGIN ===
// [任务卡 #061/#064] PEG 取数时效判定（纯函数，零 DOM / 零网络）：超过 400 天的口径不作当前估值信号。
// 背景：圣湘生物 688289 的东财 PEG 取数日实测停在 2020-12-31（距今 2160 天），仍被当成当前 PEG 展示并使用。
// 常量与 lib/valueTrap.js 的 PEG_MAX_AGE_DAYS 必须同值，守卫 test_peg_data.js 双向校验。
const PEG_MAX_AGE_DAYS = 400;
function pegFresh(dateStr, nowMs) {
  if (!dateStr) return false;
  const t = Date.parse(String(dateStr).slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(t)) return false;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  return (now - t) / 86400000 <= PEG_MAX_AGE_DAYS;
}
// === PEG_FRESH_END ===

// 20261101：全局后台预加载状态指示。打开个股页即并发预读所有分页（见 renderDashboard 的自动加载块），
// 但进度条原本藏在未激活的 tab 面板里，用户看不到预读在进行，误以为"切换页面后才开始读取"。
// 此指示器把"正在预读哪些分页"常驻显示在顶部导航，让预读过程可见。
const bgPreload = {
  _set: new Set(),
  el: null,
  _ensure() {
    if (this.el && document.body.contains(this.el)) return this.el;
    const nav = document.querySelector('.global-nav');
    const el = document.createElement('span');
    el.id = 'bgPreloadPill';
    el.style.cssText = 'display:none;margin-left:12px;padding:3px 10px;border-radius:12px;font-size:12px;background:rgba(240,185,123,0.92);color:#1a1a1a;white-space:nowrap;vertical-align:middle;';
    if (nav) nav.appendChild(el); else document.body.appendChild(el);
    this.el = el;
    return el;
  },
  start(label) {
    this._set.add(label);
    this._render();
  },
  finish(label) {
    this._set.delete(label);
    this._render();
  },
  _render() {
    const el = this._ensure();
    if (this._set.size === 0) { el.style.display = 'none'; return; }
    el.style.display = 'inline-block';
    el.textContent = '⏳ 后台预加载：' + Array.from(this._set).join('、');
  }
};

// 关键指标释义（点击指标标签后的「?」图标展示）
const METRIC_HELP = {
  '市盈率(PE)': { title: '市盈率 PE', body: '市盈率 = 股价 ÷ 每股收益，表示按当前盈利多少年回本。<br>· 越低通常越便宜，但过低可能反映市场对其增长预期差；<br>· 不同行业不可直接比，成长股 PE 天然偏高。' },
  '市盈率(PE·TTM)': { title: '市盈率 PE(TTM)', body: '<b>PE(TTM) = 总市值 ÷ 近12个月归母净利（滚动12个月口径）</b>，随行情每日更新，不绑定某一财报期。<br>· 亏损股 PE 为负，市盈率失效；<br>· 不同行业不可直接比，成长股 PE 天然偏高。' },
  '市净率(PB)': { title: '市净率 PB', body: '市净率 = 股价 ÷ 每股净资产，反映股价相对账面资产的溢价。<br>· 每股净资产为<b>最新报告期（MRQ）时点值</b>，非 TTM 概念；<br>· PB&lt;1（破净）可能低估，但也可能是资产质量差；<br>· 银行、地产等重资产行业常用 PB 估值。' },
  '市销率(PS)': { title: '市销率 PS', body: '市销率 = 市值 ÷ 营业收入，适合尚未盈利的成长型公司。<br>· 看"收入规模"与估值的匹配度；<br>· PS 低不代表便宜，需结合利润率看。' },
  '市销率(PS·TTM)': { title: '市销率 PS(TTM)', body: '<b>PS(TTM) = 总市值 ÷ 近12个月营业收入（滚动12个月口径）</b>，随行情每日更新。<br>· 分母为东方财富 PS_TTM 权威值；<br>· PS 低不代表便宜，需结合利润率看。' },
  'PEG': { title: 'PEG', body: 'PEG = 市盈率 PE(TTM) ÷（盈利增长率×100）。<br>· PEG≈1 表示估值与成长性匹配；<br>· &lt;1 可能被低估，&gt;1 可能偏贵（仅适用于正增长公司）。<br>· 当前行情数据源未提供 PEG 字段时，本工具显示「--」而不估算。' },
  'ROE': { title: '净资产收益率 ROE', body: 'ROE = 净利润 ÷ 净资产，衡量用股东投入赚钱的能力。<br>· 长期 ROE&gt;15% 是优质公司的标志；<br>· 但过高的 ROE 也可能来自高杠杆（债务），需结合资债比看。' },
  '毛利率': { title: '毛利率', body: '毛利率 =（营业收入 − 营业成本）÷ 营业收入。<br>· 反映产品竞争力与定价权，越高越能抵御成本上涨；<br>· 茅台式高毛利代表强品牌护城河。' },
  '净利率': { title: '净利率', body: '净利率 = 净利润 ÷ 营业收入，扣除税费、利息、费用后的真实盈利能力。<br>· 比毛利率更综合，受费用率、减值等影响。' },
  '营收增长': { title: '营收增长', body: '营业收入同比增速（YoY）。<br><b>20261102a 起为「单季优先」口径：</b>优先展示最新单季营收同比（东财主要指标 DJD_TOI_YOY），单季缺失时回退报告期累计同比并在悬浮标注。<br>· 单季更能反映<b>当期</b>业务扩张速度，累计值易被上半年高基数/低基数平滑；<br>· &gt;15% 通常视为高成长；负增长一般偏利空（金融/周期类需结合行业阶段看）。' },
  '归母净利润': { title: '归母净利润', body: '归母净利润同比增速（YoY）。<br><b>20261102a 起为「单季优先」口径：</b>优先展示最新单季归母净利同比（DJD_DPNP_YOY），单季缺失时回退报告期累计同比并在悬浮标注。<br>· 比营收增长更关键，需警惕"增收不增利"；<br>· 单季口径对偶发大额损益更敏感，请结合扣非增速一起看。' },
  '扣非净利润增长': { title: '扣非净利润增长', body: '扣非归母净利润同比增长（YoY）——剔除政府补助、资产处置、公允价值变动等<b>非经常性损益</b>后的归母净利润增速。<br><b>20261102a 起为「单季优先」口径：</b>优先展示最新单季扣非同比（DJD_DEDUCTDPNP_YOY），单季缺失时回退报告期累计同比并在悬浮标注。<br>· 比「利润增长」更能反映<b>主营业务的真实盈利趋势</b>；<br>· 若扣非增速显著低于归母增速，说明利润中含较多一次性收益，需警惕；<br>· 来源：东方财富 F10 主要指标（单季 DJD_DEDUCTDPNP_YOY 优先，累计 KCFJCXSYJLRTZ 回退；与左卡、深度分析同源）。' },
  '营运利润': { title: '营运利润（利润表「营业利润」）', body: '<b>本行取自利润表「营业利润」科目</b>（通用会计口径，全个股统一）= 营业收入 − 营业成本 − 税金及附加 − 期间费用 + 投资收益等，位于利润表中段，<b>尚未扣所得税与少数股东损益</b>。<br><b>20261102a 起为「单季优先」口径：</b>优先展示最新单季值（本期累计 − 上期累计差分，Q1 报告期单季=累计），单季不可得（缺上期累计）时如实回退累计并在悬浮标注。<br><b>与「扣非净利润」的区别：</b><br>· 营业利润看<b>经营盘面的整体盈利规模</b>（含投资收益/公允价值变动/减值等波动项，金融企业的利息与投资收入都计入其中）；<br>· 扣非净利润看<b>落到归母股东手里的经常性盈利</b>（剔除非经常项、已扣税）；<br>· 营业利润适合看盈利规模与结构，扣非增速适合看主业趋势。<br><i>注：中国平安等公司财报另披露一个非通用口径的「营运利润」（剔除短期投资波动等），本工具不采用该口径。</i>' },
  'NBV(新业务价值)': { title: 'NBV 新业务价值（保险股专属）', body: '<b>NBV = 新签保单在未来可贡献利润的折现值</b>，是寿险公司「新业务造血能力」的核心指标，<b>保险股专属</b>（非保险股无此概念）。<br>· 衡量的是「未来利润的现值」而非当期现金流，与净利润/扣非净利润口径完全不同；<br>· 同比为<b>去年同期同累计阶段</b>口径（如 2026H1 vs 2025H1），跨阶段不可比；<br>· 历史数据受精算假设调整影响（长期投资回报率假设 5%→4.5%→4%），跨年口径需注意；<br>· 数据来源：妙想金融数据 + 公司年报（备查库）。' },
  '资产负债率': { title: '资产负债率 · 信号算法详解', body: '<b>一、取数来源（两个口径，已自动识别）</b><br>· <b>A 股</b>：取东方财富 F10 资产负债表「资产负债率 ZCFZL」，单位是 <b>%</b>（如 89.88 表示 89.88%）。本工具已加 <code>debtMetricPct</code> 标记；<br>· <b>港股 / 美股</b>：取「带息债 ÷ 所有者权益」<b>比值</b>（无单位小数，如 0.27）。<br><br><b>二、信号判定步骤（evaluateSignals）</b><br>第 1 步：读取数值 d = 资产负债率（A股用% / 港股美股用比值）；<br>第 2 步：判断是否金融业（银行/保险/证券等）→ 直接判 <b>中性</b>（高负债是经营常态，不红不绿）；<br>第 3 步：非金融业，按口径分档：<br>&nbsp;&nbsp;▸ A股（%）：<b>＞70%</b> → 利空(绿)；<b>＜40%</b> → 利好(红)；40%~70% 合理区间不提示；<br>&nbsp;&nbsp;▸ 港股/美股（比值）：<b>＞2</b> → 利空(绿)；<b>＜0.5</b> → 利好(红)；中间不提示。<br><br><b>三、健康评分里的算法（fundamentalAnalysis）</b><br>同口径分档累加（满分 25 再按权重缩放）：A股 资产负债率 ＜40% 加12、40%~70% 加9、70%~90% 加5、＞90% 不加分；金融业 80%~96% 视为正常加10。<br><br><b>四、颜色与边界</b><br>红=利好、绿=利空，仅适用于<b>非金融</b>公司；金融业一律中性。例：中国平安 89.88%→中性；贵州茅台（A股，约 20%出头）→利好(红)。' },
  '流动比率': { title: '流动比率', body: '流动比率 = 流动资产 ÷ 流动负债，衡量短期偿债能力。<br>· &gt;2 较安全，&lt;1 可能短期资金紧张；<br>· 不同行业合理区间差异大（如零售天然较低）。' },
  '股息率': { title: '股息率', body: '股息率 = 每股分红 ÷ 股价（年化）。<br>· 红利型公司（银行、电力、煤炭等）看重此指标；<br>· 高股息率通常偏利好，但需警惕"分红不可持续"。' },
  '股息率(TTM)': { title: '股息率(TTM)', body: '<b>股息率(TTM) = 近12个月已实施除息的每股分红合计 ÷ 当前股价</b>（滚动12个月口径）。<br>· 无近12个月分红记录时回退「最近完整年度」口径并已在悬浮说明标注；<br>· 红利型公司（银行、电力、煤炭等）看重此指标；<br>· 高股息率通常偏利好，但需警惕"分红不可持续"。' },
  '每股经营现金流': { title: '每股经营现金流', body: '每股经营现金流 = 经营活动现金流量净额 ÷ 总股本。<br>· 反映公司日常经营真正产生了多少现金，比净利润更难粉饰；<br>· 若长期高于每股收益，说明盈利质量高、回款好。' },
};

const App = {
  // [D2-a] 资金量能综合判断视图模型（纯函数，零 DOM/零网络，见顶部 renderCapitalConclusionHtml 定义）。
  // 挂到 App 上以便 this.renderCapitalConclusionHtml 调用，同时保持纯函数可被独立测试。
  renderCapitalConclusionHtml,
  currentData: null,
  currentSymbol: null,
  currentRange: '1y',
  searchDebounce: null,
  deepDataLoaded: false,
  deepData: null,
  capitalDataLoaded: false,
  capitalData: null,
  deepLoadedSymbol: null,
  capitalLoadedSymbol: null,
  shareholderLoadedSymbol: null,
  shareholderData: null,
  // 价格行为趋势推演（技术面页）
  paLoadedSymbol: null,
  paData: null,
  // [第93条] 技术面整页总结状态（只读缓存 + 唯一 POST 入口）
  _techSummarySymbol: null,
  _techSummaryState: null,
  _techSummaryInFlight: false,
  _techSummaryPaSettled: false,
  _techSummaryPaError: false,
  // 仪表盘三栏布局：中栏图表周期 / 自选股排序状态
  currentPeriod: 'daily',
  dailyHistory: [],
  dailyTechnical: null,
  history60m: [],
  technical60m: null,
  watchlistQuotes: {},
  watchlistSortKey: null,
  watchlistSortDir: 1,
  watchlistNavIndex: -1,   // ↑/↓ 键盘导航当前高亮项（-1 表示无）
  searchCursor: -1,        // 搜索下拉当前高亮项

  init() {
    this.bindEvents();
    this.renderWatchlist();
    // 自选股真源在服务端：启动后从服务端拉取，拉取完成再重渲染（localStorage 仅离线兜底）
    if (typeof Storage !== 'undefined' && Storage.initWatchlist) {
      Storage.initWatchlist().then(() => { this.renderWatchlist(); this.loadWatchlistQuotes(); this.startWatchlistQuoteRefresh(); }).catch(() => {});
    }
    // 详情页当前个股实时刷新（每 60s，与左侧自选股同源同频，消除「同一只股两个价」）
    this.startCurrentQuoteRefresh();
    this.renderHistory();
    // Initialize notes (投资心得 / 大盘记录 / 个股亮点雷点)
    if (typeof Notes !== 'undefined') {
      Notes.init();
    }
    // 深度分析折叠分组（仅执行一次，重组 #deepContent 内的卡片）
    this.initDeepGroups();
    // 20260914h：打开工作台即静默预热本地事实库（东财 F10：公司概况/经营范围/主营构成，
    // 纯抓取零 LLM 费用），并秒显已存的信息分析资料——无需用户点击、不自动联网。
    this._prefetchCompanyFacts();
    // 首页实时大盘概览
    this.loadMarketOverview();
    // 首页·大盘估值趋势（上证50 / 沪深300 / 科创50 近5年PE-TTM）
    this.loadIndexPeTrend();
    // 首页·大盘技术分析（上证/深证/创业板指 融合版六步 + 短线结构 + 外部变量）
    this.loadMarketTechnical();
    // 顶栏大盘行情状态栏（上证/深证/创业板/科创50/日经指数/恒生/纳斯达克/道琼斯）
    this.loadTopbarIndices();
    // 顶栏数据通道指示灯（第12条 S1：只读探针，60s 刷新）
    this.initChannelHealth();
    // 首页「今日财经热点」卡片
    if (typeof HomeNews !== 'undefined') {
      HomeNews.bind();
      HomeNews.load();
    }
    // 首页「今日最热股票投资话题」卡片（AI 联网聚合同花顺/雪球/东方财富）
    if (typeof HomeHotTopics !== 'undefined') {
      HomeHotTopics.bind();
      HomeHotTopics.load();
    }
    // 首页「每日宏观 & 政策」卡片
    if (typeof MacroNews !== 'undefined') {
      MacroNews.bind();
      MacroNews.load();
    }
    // 首页「基金 & 机构重仓排行」卡片
    if (typeof HomeRank !== 'undefined') {
      HomeRank.bind();
      HomeRank.load();
    }
    // 首页「数据健康」卡片（P2-2 可观测性：近7日 API 统计，仅进入时加载 + 手动刷新，不参与轮询）
    if (typeof HealthPanel !== 'undefined') {
      HealthPanel.bind();
      HealthPanel.load();
    }
    // 首页「市场情绪拐点」全局预警条
    this.loadSentimentTurningPoint();
    // 首页「行业板块拥挤度」
    this.loadSectorCrowding();
    const crowdingRefreshBtn = document.getElementById('crowdingRefreshBtn');
    if (crowdingRefreshBtn) {
      crowdingRefreshBtn.addEventListener('click', () => this.loadSectorCrowding(true));
    }
    // 首页日期
    const homeDate = document.getElementById('homeDate');
    if (homeDate) homeDate.textContent = new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
    // AI 配置（用于判断补全按钮是否需要提示先设置 Key）
    this.loadAIConfig();
    // 首页卡片折叠（默认收起，localStorage 记忆）
    this.initHomeCollapsible();

    // URL 携带 ?symbol= 时，启动后自动加载该个股，刷新即可保留在当前页面
    try {
      const params = new URLSearchParams(location.search);
      const symbolFromUrl = params.get('symbol');
      if (symbolFromUrl) {
        // 延迟到 init 完成后再加载，确保 DOM/事件已就绪
        // [20261110f B0-3] 大盘复盘【明日核心观察池】「个股复盘 →」入口带 #stockreview：
        // 个股加载完成后自动切到「每日复盘」tab，形成大盘复盘 → 个股复盘的直达链路。
        setTimeout(() => {
          const p = this.analyze(symbolFromUrl);
          if (location.hash === '#stockreview') {
            Promise.resolve(p).then(() => this.switchTab('stockreview')).catch(() => {});
          }
        }, 0);
      }
    } catch (e) {}
    const marketRefreshBtn = document.getElementById('marketRefreshBtn');
    if (marketRefreshBtn) {
      marketRefreshBtn.addEventListener('click', () => this.loadMarketOverview());
    }
    const marketAIBtn = document.getElementById('marketAIBtn');
    if (marketAIBtn) {
      // 20261024l：点击=确保有解读（同一交易日复用缓存，缺失才调 LLM）；Alt+点击=强制重新解读
      marketAIBtn.addEventListener('click', (e) => this.loadMarketAI(e.altKey ? true : 'ensure'));
    }
    const indexPeTrendRefresh = document.getElementById('indexPeTrendRefresh');
    if (indexPeTrendRefresh) {
      indexPeTrendRefresh.addEventListener('click', () => this.loadIndexPeTrend());
    }
    const marketTechnicalRefresh = document.getElementById('marketTechnicalRefresh');
    if (marketTechnicalRefresh) {
      marketTechnicalRefresh.addEventListener('click', () => {
        this.loadMarketTechnical(true);
      });
    }
    // 首页可见时每 60 秒自动刷新行情；离开首页则暂停
    setInterval(() => {
      // 顶栏大盘行情常驻，任何页面每 60 秒刷新一次
      this.loadTopbarIndices();
      const empty = document.getElementById('emptyState');
      if (empty && !empty.classList.contains('hidden')) {
        this.loadMarketOverview();
        this.loadIndexPeTrend();
        this.loadMarketTechnical();
        this.loadSentimentTurningPoint();
        this.loadSectorCrowding();
      }
    }, 60000);
  },

  bindEvents() {
    // Search
    const input = document.getElementById('searchInput');
    const btn = document.getElementById('searchBtn');

    btn.addEventListener('click', () => this.handleSearch());
    input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        this.navigateSearch(e.key === 'ArrowDown' ? 1 : -1, e);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        // 下拉有高亮项则直达该项，否则常规搜索
        const active = this.getSearchActiveItem();
        if (active) this.chooseSearchResult(active);
        else this.handleSearch();
      } else if (e.key === 'Escape') {
        document.getElementById('searchResults').classList.remove('show');
        this.searchCursor = -1;
      }
    });
    input.addEventListener('input', () => {
      clearTimeout(this.searchDebounce);
      this.searchCursor = -1;
      this.searchDebounce = setTimeout(() => this.searchSuggest(input.value), 200);
    });

    // Click outside to close search results
    document.addEventListener('click', e => {
      if (!e.target.closest('.search-section')) {
        document.getElementById('searchResults').classList.remove('show');
      }
    });

    // 20261106f：「20日涨跌日量能比」数值解读下拉面板。document 级委托同时覆盖
    // ① 量能分析卡五联行（本文件 renderVolumeEngine）② 资金概要兼容渲染路径（capitalCharts.js）；
    // 静默轮询 innerHTML 全量重建后无需重新绑定。面板是卡片行的下一个兄弟、普通流跨整行，
    // 展开不撑破 ve-cols-5 五列等宽，也不被 .main-content 滚动容器裁剪。
    document.addEventListener('click', e => {
      const trigger = e.target && e.target.closest ? e.target.closest('.cm-interpret-trigger') : null;
      if (!trigger) return;
      const row = trigger.closest('.ve-tile-row, .cap-metrics-row');
      // [任务卡 #022] 带 data-interpret-id 的触发器按配对 id 找面板（新卡 20日均量比），
      // 无 id 仍走 row.nextElementSibling（首卡 20日涨跌日量能比，行为逐字不变）。
      const pid = trigger.getAttribute('data-interpret-id');
      const scope = row && row.parentElement ? row.parentElement : document;
      const panel = pid
        ? scope.querySelector(`.cm-interpret-panel[data-interpret-id="${pid}"]`)
        : (row && row.nextElementSibling);
      if (!panel || !panel.classList.contains('cm-interpret-panel')) return;
      const opening = panel.hasAttribute('hidden');
      if (opening) panel.removeAttribute('hidden');
      else panel.setAttribute('hidden', '');
      trigger.classList.toggle('is-open', opening);
      trigger.setAttribute('aria-expanded', opening ? 'true' : 'false');
    });

    // Quick links
    document.querySelectorAll('.quick-link').forEach(el => {
      el.addEventListener('click', () => {
        this.analyze(el.dataset.stock, el.dataset.name);
      });
    });

    // Clear history
    document.getElementById('clearHistory').addEventListener('click', () => {
      Storage.clearHistory();
      this.renderHistory();
      this.toast('搜索历史已清除');
    });

    // Tabs
    document.querySelectorAll('.tab').forEach(tab => {
      tab.addEventListener('click', () => this.switchTab(tab.dataset.tab));
    });
    // 20261025l：个股记录 tab 初始化（日期默认今天、添加/删除事件绑定）
    if (typeof StockLog !== 'undefined') StockLog.init();

    // Range buttons
    document.querySelectorAll('.range-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.range-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.currentRange = btn.dataset.range;
        // 换时间范围语义是"必须重取历史"，绕开同股在飞去重（20261022i）
        if (this.currentSymbol) this.analyze(this.currentSymbol, this.currentData?.name, 0, { force: true });
      });
    });

    // Stock actions
    document.getElementById('addToWatchlist').addEventListener('click', () => this.toggleWatchlist());
    document.getElementById('backHomeBtn').addEventListener('click', () => this.backHome());
    // 评分计算追溯（issue7）
    document.getElementById('techScoreCard').addEventListener('click', () => this.toggleScoreTrace('tech'));
    document.getElementById('fundScoreCard').addEventListener('click', () => this.toggleScoreTrace('fund'));
    document.getElementById('capitalScoreCard').addEventListener('click', () => this.toggleScoreTrace('capital'));
    document.getElementById('deepRefreshBtn').addEventListener('click', () => this.loadDeepAnalysis(true));
    document.getElementById('exportHTML').addEventListener('click', () => this.exportHTML());
    document.getElementById('exportJSON').addEventListener('click', () => this.exportJSON());
    document.getElementById('refreshBtn').addEventListener('click', () => {
      // 手动刷新语义是"强制重取"，必须绕开同股在飞去重（20261022i）
      if (this.currentSymbol) this.analyze(this.currentSymbol, this.currentData?.name, 0, { force: true });
    });
    const companyDeepAiBtn = document.getElementById('companyDeepAiBtn');
    if (companyDeepAiBtn) companyDeepAiBtn.addEventListener('click', () => this.loadCompanyDeep(true));
    let companyDeepRefresh = document.getElementById('companyDeepRefresh');
    // 20260914h：单按钮口径——「✨ AI 联网获取」/「🔄 重新搜索」由主按钮自适应，
    // 原独立「🔄 重新搜索」按钮不再显示（功能与主按钮重复），仅保留兜底绑定以防旧缓存 HTML
    if (companyDeepRefresh) companyDeepRefresh.style.display = 'none';
    const industryOverviewAiBtn = document.getElementById('industryOverviewAiBtn');
    if (industryOverviewAiBtn) industryOverviewAiBtn.addEventListener('click', () => this.loadIndustryBoardIndex(true));
    const industryOverviewRefresh = document.getElementById('industryOverviewRefresh');
    if (industryOverviewRefresh) industryOverviewRefresh.addEventListener('click', () => this.loadIndustryBoardIndex(true));
    const valuationAiBtn = document.getElementById('valuationAiBtn');
    // 20260905m：单按钮口径——打开自动读保存的结果（loadValuationAICache），点「✨ AI 估值」= 重新估值并保存；
    // 原「🔄 重新估值」按钮已删除（与主按钮功能重复）
    if (valuationAiBtn) valuationAiBtn.addEventListener('click', () => this.runValuationAI(true));
    document.getElementById('aiSettingsBtn').addEventListener('click', () => this.openAISettings());
    document.getElementById('aiSettingsClose').addEventListener('click', () => this.closeAISettings());
    document.getElementById('aiSettingsCancel').addEventListener('click', () => this.closeAISettings());
    document.getElementById('aiSettingsSave').addEventListener('click', () => this.saveAISettings());
    // 20260903n：切换联网搜索方式时，按需显示对应厂商的 Key 输入框
    const aiSearchModeSel = document.getElementById('aiSearchMode');
    if (aiSearchModeSel) aiSearchModeSel.addEventListener('change', () => this.syncSearchModeFields());
    // 20261126b：切换服务商时，按分桶带出该家模型名与 Key 状态
    const aiProviderSel = document.getElementById('aiProvider');
    if (aiProviderSel) aiProviderSel.addEventListener('change', () => this.syncProviderFields());
    document.getElementById('aiSettingsModal').addEventListener('click', (e) => {
      if (e.target === document.getElementById('aiSettingsModal')) this.closeAISettings();
    });
    // 市场情绪拐点·首页重新检测
    const homeTpRefresh = document.getElementById('homeSentimentRefresh');
    if (homeTpRefresh) homeTpRefresh.addEventListener('click', () => this.loadSentimentTurningPoint(true));

    // 个股近期热点（20260827c）：单按钮重新联网分析
    const htRefresh = document.getElementById('hotTopicRefreshBtn');
    if (htRefresh) htRefresh.addEventListener('click', () => this.refreshHotTopics());

    document.addEventListener('keydown', (e) => this.handleGlobalKeydown(e));

    // 右键菜单：事件代理 + 点击别处关闭
    const ctxMenu = document.getElementById('watchlistContextMenu');
    if (ctxMenu) {
      ctxMenu.addEventListener('click', e => {
        const item = e.target.closest('.ctx-item');
        if (!item) return;
        this.handleContextAction(item.dataset.act, item.dataset.group);
      });
      ctxMenu.addEventListener('contextmenu', e => e.preventDefault());
    }
    document.addEventListener('click', e => {
      if (!e.target.closest('#watchlistContextMenu')) this.closeContextMenu();
    });

    // 20261104f：banner 右侧「回到顶部」（用户指令：点击后回到页面顶端）。
    // 20261104g 修复「点击无反应」：html/body 为 overflow:hidden（style.css 105 行），
    // window 从不滚动——真正的内容滚动容器是 <main class="main-content">（overflow-y:auto），
    // 必须滚动该容器；window.scrollTo 仅作容器缺失时兜底。
    const bttBtn = document.getElementById('backToTopBtn');
    if (bttBtn) {
      bttBtn.addEventListener('click', () => {
        const mainEl = document.querySelector('.main-content');
        if (mainEl && typeof mainEl.scrollTo === 'function') {
          mainEl.scrollTo({ top: 0, behavior: 'smooth' });
        } else {
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
      });
    }


    // 20261104b：增长口径一键切换（用户指令：单季 ↔ 累计，切换后对应指标分析同步切换）
    // 按钮位于左卡「关键财务指标」卡头（index.html 静态节点，此处一次性绑定）。
    // 点击 → POST /api/growth-caliber（服务端持久化 data/settings.json 并清空 /api/analysis TTL 缓存）
    // → 重载当前个股分析（analyze 自带 loading 遮罩与请求令牌），左卡数值/右卡指标分析/顶栏判定/历史百分位全链路同口径切换。
    const gcBtn = document.getElementById('growthCaliberBtn');
    if (gcBtn) {
      gcBtn.addEventListener('click', async () => {
        if (gcBtn.disabled) return;
        const cur = (this.currentData && this.currentData.metricAnalysis && this.currentData.metricAnalysis.growthCaliber) || 'sq';
        const next = cur === 'sq' ? 'cum' : 'sq';
        const oldText = gcBtn.textContent;
        gcBtn.disabled = true;
        gcBtn.textContent = '切换中…';
        try {
          const resp = await fetch('/api/growth-caliber', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ caliber: next })
          });
          const r = await resp.json();
          if (!r.ok) throw new Error(r.error || '服务端拒绝');
          const cs = window.currentStock || {};
          if (cs.code) {
            await this.analyze(cs.code, cs.name || ''); // 重载后 renderDashboard 会按新口径同步按钮文案
          } else {
            this.setGrowthCaliberBtn(r.caliber);
          }
        } catch (err) {
          console.error('[GrowthCaliber] 切换失败:', err);
          gcBtn.textContent = oldText;
          this.showErrorBanner('增长口径切换失败：' + err.message, null);
        } finally {
          gcBtn.disabled = false;
        }
      });
    }

    // 快捷键提示
    const kbBtn = document.getElementById('keyboardHelpBtn');
    if (kbBtn) kbBtn.addEventListener('click', () => this.toggleKeyboardHelp());
    const kbClose = document.getElementById('keyboardHelpClose');
    if (kbClose) kbClose.addEventListener('click', () => this.toggleKeyboardHelp(false));

    // 确认弹窗
    const cfCancel = document.getElementById('confirmCancel');
    if (cfCancel) cfCancel.addEventListener('click', () => this.closeConfirm());
    const cfClose = document.getElementById('confirmClose');
    if (cfClose) cfClose.addEventListener('click', () => this.closeConfirm());
    const cfOk = document.getElementById('confirmOk');
    if (cfOk) cfOk.addEventListener('click', () => this.confirmOk());
    const confirmDialog = document.getElementById('confirmDialog');
    if (confirmDialog) {
      confirmDialog.addEventListener('click', e => { if (e.target === confirmDialog) this.closeConfirm(); });
    }

    // 错误占位横幅重试
    const errRetry = document.getElementById('errorBannerRetry');
    if (errRetry) errRetry.addEventListener('click', () => this.retryBanner());
    const errClose = document.getElementById('errorBannerClose');
    if (errClose) errClose.addEventListener('click', () => this.hideErrorBanner());

    // 顶栏：大盘行情折叠/展开
    const topbarCollapse = document.getElementById('topbarCollapse');
    if (topbarCollapse) {
      topbarCollapse.addEventListener('click', () => {
        const bar = document.getElementById('marketTopbar');
        bar.classList.toggle('collapsed');
        topbarCollapse.textContent = bar.classList.contains('collapsed') ? '▸' : '▾';
      });
    }
    // 中栏图表：周期切换（日K/周K/月K/60分钟）
    document.querySelectorAll('.period-btn').forEach(btn => {
      btn.addEventListener('click', () => this.switchPeriod(btn.dataset.period));
    });

    // Resize charts
    window.addEventListener('resize', () => {
      Object.values(Charts.instances).forEach(c => { try { c.resize(); } catch {} });
    });
  },

  // ---- Search ----
  async handleSearch() {
    const input = document.getElementById('searchInput');
    const q = input.value.trim();
    if (!q) return;
    document.getElementById('searchResults').classList.remove('show');

    // If input looks like a stock code (digits, letters, dots, with optional suffix), analyze directly
    if (/^[0-9A-Za-z.]+$/.test(q)) {
      this.analyze(q);
      return;
    }

    // Chinese name or mixed input — search first, then analyze the best match
    try {
      this.showLoading('正在搜索股票...');
      const resp = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
      const results = await resp.json();
      this.hideLoading();
      if (results && results.length > 0) {
        const first = results[0];
        this.analyze(first.symbol || first.code, first.name);
      } else {
        this.toast('未找到匹配的股票，请尝试输入股票代码', 'error');
      }
    } catch (e) {
      this.hideLoading();
      this.toast('搜索失败: ' + e.message, 'error');
    }
  },

  // For DocStore company card click
  searchAndSelect(code) {
    const input = document.getElementById('searchInput');
    if (input) input.value = code;
    this.analyze(code);
  },

  async searchSuggest(query) {
    if (!query || query.length < 1) {
      document.getElementById('searchResults').classList.remove('show');
      return;
    }

    try {
      const resp = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
      const results = await resp.json();
      this.renderSearchResults(results);
    } catch (e) {
      console.error('Search suggest failed:', e);
    }
  },

  renderSearchResults(results) {
    const container = document.getElementById('searchResults');
    if (!results || results.length === 0) {
      container.innerHTML = '<div class="search-empty">未找到匹配，请输入代码 / 名称 / 拼音首字母</div>';
      container.classList.add('show');
      this.searchCursor = -1;
      return;
    }

    container.innerHTML = results.slice(0, 10).map(r => `
      <div class="search-result-item" data-symbol="${this.escapeHtml(r.symbol || r.code)}" data-name="${this.escapeHtml(r.name)}">
        <div>
          <div class="name">${this.escapeHtml(r.name)}</div>
          <div class="code">${this.escapeHtml(r.code || r.symbol)}</div>
        </div>
        <span class="market-tag">${this.escapeHtml(r.market || '')}</span>
      </div>
    `).join('');

    container.classList.add('show');
    this.searchCursor = -1;

    container.querySelectorAll('.search-result-item').forEach((el, i) => {
      el.addEventListener('mousemove', () => {
        if (this.searchCursor !== i) {
          this.searchCursor = i;
          container.querySelectorAll('.search-result-item').forEach((it, j) => it.classList.toggle('active', j === i));
        }
      });
      el.addEventListener('click', () => this.chooseSearchResult(el));
    });
  },

  // 高亮搜索下拉项
  getSearchActiveItem() {
    const items = document.querySelectorAll('#searchResults .search-result-item');
    if (!items.length || this.searchCursor < 0) return null;
    return items[Math.min(this.searchCursor, items.length - 1)];
  },

  navigateSearch(dir, e) {
    const items = document.querySelectorAll('#searchResults .search-result-item');
    if (!items.length) return;
    e && e.preventDefault();
    if (this.searchCursor < 0) this.searchCursor = dir > 0 ? 0 : items.length - 1;
    else this.searchCursor = (this.searchCursor + dir + items.length) % items.length;
    items.forEach((it, i) => it.classList.toggle('active', i === this.searchCursor));
    const cur = items[this.searchCursor];
    if (cur) cur.scrollIntoView({ block: 'nearest' });
  },

  chooseSearchResult(el) {
    const input = document.getElementById('searchInput');
    document.getElementById('searchResults').classList.remove('show');
    if (input) input.value = '';
    this.searchCursor = -1;
    this.analyze(el.dataset.symbol, el.dataset.name);
  },

  // ---- 全局快捷键 ----
  handleGlobalKeydown(e) {
    const t = e.target;
    const tag = (t && t.tagName) || '';
    const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable);

    // Esc：关闭所有弹层（右键菜单/快捷键提示/下拉/设置弹窗/确认框）
    if (e.key === 'Escape') {
      if (this.closeAllPopups()) e.preventDefault();
      return;
    }
    // `/` 聚焦搜索
    if (e.key === '/' && !isTyping) { e.preventDefault(); this.focusSearch(); return; }
    // 数字键切换周期：0分时 1日K 2周K 3月K 4=60分钟（20261017h 新增 0=分时）
    if (!isTyping && /^[0-4]$/.test(e.key)) {
      const periods = ['minute', 'daily', 'weekly', 'monthly', '60m'];
      const p = periods[parseInt(e.key, 10)];
      if (p && this.currentSymbol) { e.preventDefault(); this.switchPeriod(p); }
      return;
    }
    // 输入框内由 input 自身处理；此处不重复
    if (isTyping) return;
    // ↑/↓ 切换自选、Enter 查看
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      this.navigateWatchlist(e.key === 'ArrowDown' ? 1 : -1);
      e.preventDefault();
      return;
    }
    if (e.key === 'Enter') { this.openWatchlistSelection(); e.preventDefault(); }
  },

  navigateWatchlist(dir) {
    const list = this.getDisplayWatchlist();
    if (!list.length) return;
    if (this.watchlistNavIndex < 0) this.watchlistNavIndex = dir > 0 ? 0 : list.length - 1;
    else this.watchlistNavIndex = (this.watchlistNavIndex + dir + list.length) % list.length;
    this.updateWatchlistNavHighlight();
    const item = list[this.watchlistNavIndex];
    const row = item && document.querySelector(`.wl-row[data-symbol="${this.escapeAttr(item.symbol)}"]`);
    if (row) row.scrollIntoView({ block: 'nearest' });
  },

  openWatchlistSelection() {
    const list = this.getDisplayWatchlist();
    if (!list.length) return;
    let item = (this.watchlistNavIndex >= 0 && list[this.watchlistNavIndex]) || list.find(s => s.symbol === this.currentSymbol) || list[0];
    if (item) this.analyze(item.symbol, item.name);
  },

  focusSearch() {
    const input = document.getElementById('searchInput');
    if (input) { input.focus(); input.select(); }
  },

  closeAllPopups() {
    let closed = false;
    const sr = document.getElementById('searchResults');
    if (sr && sr.classList.contains('show')) { sr.classList.remove('show'); this.searchCursor = -1; closed = true; }
    this.closeContextMenu();
    const hint = document.getElementById('keyboardHelp');
    if (hint && !hint.classList.contains('hidden')) { hint.classList.add('hidden'); closed = true; }
    const m = document.getElementById('aiSettingsModal');
    if (m && !m.classList.contains('hidden')) { this.closeAISettings(); closed = true; }
    const cf = document.getElementById('confirmDialog');
    if (cf && !cf.classList.contains('hidden')) { this.closeConfirm(); closed = true; }
    return closed;
  },

  escapeAttr(s) {
    return String(s).replace(/[^\w\u4e00-\u9fa5.-]/g, '');
  },

  // ---- Analyze ----
  // 同步当前股票代码到 URL（?symbol=xxx），刷新后可回到当前个股；
  // 首页/返回时传 null 删除 symbol 参数。始终保留 ?v= 等其它参数。
  updateUrlSymbol(symbol) {
    try {
      const url = new URL(location.href);
      if (symbol) url.searchParams.set('symbol', symbol);
      else url.searchParams.delete('symbol');
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    } catch (e) {}
  },

  async analyze(symbol, name = '', _retry = 0, opts = null) {
    // 20261022i：同一只股票的请求"在飞去重"。
    // 症状：切股时（冷缓存 2~4 秒）用户以为没点上而连点多次，旧逻辑每次点击都 _reqToken++
    // 并重新 fetch，前一次结果被 token 校验丢弃 → 连点等于不断重置读条，越点越切不过去。
    // 规则：若该股票已有仍在飞的请求、且它就是当前最新请求（token === _reqToken），直接忽略本次点击。
    // force=true（刷新按钮 / 快捷键强刷）时跳过去重，语义不变。
    const force = !!(opts && opts.force);
    this._inflightTokens = this._inflightTokens || {};
    if (!force && this._inflightTokens[symbol] && this._inflightTokens[symbol] === this._reqToken) return;
    // 请求令牌：每次调用自增；后续若用户切换到别的股票/再触发分析，
    // 旧请求的返回值会被丢弃，避免"慢的旧请求覆盖快的新请求"或闪烁。
    const token = (this._reqToken = (this._reqToken || 0) + 1);
    this._inflightTokens[symbol] = token;
    this.currentSymbol = symbol;
    // 立刻高亮目标行：给"点击已生效"的第一时间反馈（此前要等 fetch 回来才在 renderDashboard 里高亮）
    this.updateWatchlistSelection();
    this.updateUrlSymbol(symbol);
    this.deepDataLoaded = false;
    this.deepData = null;
    this.capitalDataLoaded = false;
    this.capitalData = null;
    // 切换新股：重置各 tab 的"已加载股票"标记，避免沿用旧股票数据 / 误判已完成
    this.deepLoadedSymbol = null;
    this.capitalLoadedSymbol = null;
    this.shareholderLoadedSymbol = null;
    this.paLoadedSymbol = null;
    this.paData = null;
    // 切换新股：复位不会随 analyze 自动重渲染的面板，避免残留上一只股票的数据
    this.resetTransientPanels();
    // Update current stock info for journal
    window.currentStock = { code: symbol, name: name };
    // 20260917j：切股后立即用新个股重渲染「个股亮点/雷点」（数据取自 Notes 本地镜像）。
    // 修复用户反馈「亮点/雷点不随个股页面切换」：此前只在该 tab 为 journal 时才重渲染，
    // 且 AI 生成的异步回调会用旧 symbol 重画，导致容器长期停留在上一只股票。
    // 此处是「当前个股」唯一变更点，在此重渲染可确保内容始终跟随当前个股。
    if (typeof Notes !== 'undefined' && document.getElementById('stockNotesContainer')) {
      Notes.renderStock(symbol, name);
    }
    // 20261025l：切股后重置「个股记录」tab（下一切换/渲染时按新 symbol 拉取）
    if (typeof StockLog !== 'undefined') StockLog.setStock(symbol, name);
    // Update DocStore stock info
    DocStore.setStock(symbol, name);
    DeepCharts.disposeAll();
    this.showLoading(`正在加载 ${name || symbol}…`);

    try {
      const range = this.currentRange;
      const resp = await fetch(`/api/analysis/${encodeURIComponent(symbol)}?range=${range}&name=${encodeURIComponent(name)}`);
      const data = await resp.json();

      if (token !== this._reqToken) return; // 已有更新的请求，丢弃本次过期结果

      if (data.error) {
        this.hideLoading();
        this.showErrorBanner(data.error, () => this.analyze(symbol, name));
        return;
      }

      this.currentData = data;
      this.renderDashboard(data);

      // Add to history
      Storage.addToHistory({ symbol: data.symbol, name: data.name, market: data.market });
      this.renderHistory();

      this.hideLoading();

      // 若切换股票时正停留在"按当前股票懒加载"的 Tab，立即重载之，避免残留上一只股票的内容
      const activeTabEl = document.querySelector('.tab.active');
      const activeTab = activeTabEl ? activeTabEl.dataset.tab : 'overview';
      if (activeTab === 'deep') {
        // 注意：不要清空 #deepContent —— 章节骨架是 index.html 内的静态 HTML，
        // 清空会导致 renderAll 找不到章节元素而整页空白（切换股票时的白屏根因）。
        // 加载遮罩 + 透明度已覆盖过渡，骨架保留即可。
        this.loadDeepAnalysis();
      } else if (activeTab === 'capital') {
        this.loadCapitalFlow();
      } else if (activeTab === 'shareholders') {
        this.loadShareholders();
      } else if (activeTab === 'journal') {
        if (typeof Notes !== 'undefined') Notes.renderStock(this.currentSymbol, this.currentData?.name);
      } else if (activeTab === 'docs') {
        if (typeof DocStore !== 'undefined') DocStore.onTabSwitch();
      } else if (activeTab === 'stockreview') {
        // 切换股票时若停在每日复盘 tab，立即重载为新股票的复盘（懒加载同口径）
        if (typeof StockReviewUI !== 'undefined') StockReviewUI.onTabSwitch(this.currentSymbol, this.currentData && this.currentData.name);
      }
    } catch (e) {
      if (token !== this._reqToken) return; // 过期请求，不弹错误、不干扰新请求
      // 20260909o：网络层瞬断（服务重启窗口/瞬时断连）自动重试 2 次——服务恢复即自愈，用户无感；穷尽才弹错误条
      const msg = String((e && e.message) || e);
      if (_retry < 2 && /Failed to fetch|NetworkError|Load failed/i.test(msg)) {
        this.showLoading(`连接中断，正在自动重连（${_retry + 1}/2）…`);
        await new Promise(r => setTimeout(r, 2500));
        if (token !== this._reqToken) return; // 重连期间用户已切换其他股票
        // 递归重试前必须清掉在飞标记，否则重试自己会被"在飞去重"拦下（20261022i）
        delete this._inflightTokens[symbol];
        return this.analyze(symbol, name, _retry + 1);
      }
      this.hideLoading();
      this.showErrorBanner('获取数据失败: ' + e.message, () => this.analyze(symbol, name, 0, { force: true }));
      console.error(e);
    } finally {
      // 无论成功/失败/被 token 丢弃，都要清掉本股的在飞标记（只清自己那一笔，避免误删后来的请求）
      if (this._inflightTokens && this._inflightTokens[symbol] === token) delete this._inflightTokens[symbol];
    }
  },

  // ---- Dashboard rendering ----
  renderDashboard(data) {
    document.getElementById('emptyState').classList.add('hidden');
    document.getElementById('dashboard').classList.remove('hidden');
    this.hideErrorBanner();
    // 20261124a：换股时先清除上一只股票的行业上榜染色，待本股行业数据就绪后再刷新
    const indTabForReset = document.querySelector('.tab[data-tab="industry"]');
    if (indTabForReset) indTabForReset.classList.remove('tab-rank-up', 'tab-rank-down');

    // 个股页顶部导航显示操作按钮（首页/自选/导出/刷新/AI补全）
    const navExtra = document.getElementById('globalNavExtra');
    if (navExtra) navExtra.classList.remove('hidden');

    this.renderStockHeader(data);
    // 20261104b：增长口径按钮文案随服务端设置同步（单一数据源 metricAnalysis.growthCaliber）
    this.setGrowthCaliberBtn(data.metricAnalysis && data.metricAnalysis.growthCaliber);
    this.renderKeyMetrics(data);
    this.renderScores(data);
    this.renderOverview(data);
    this.renderTechnical(data);
    this.renderFundamental(data);

    // 缓存中栏图表所需的日K历史 + 技术指标（周期切换 / 指标 Tab 切换复用）
    this.dailyHistory = data.history || [];
    this.dailyTechnical = data.technical || null;
    // 切换股票后清空 60分钟缓存，避免串股
    this.history60m = [];
    this.technical60m = null;
    // 20261017h：切换股票后清空分时缓存，避免串股（renderMinute 另有 symbol 校验兜底）
    this.minuteData = null;
    // 中栏指标图初始化（周期默认日K / 指标默认 MACD）
    this.renderDashboardCharts(data);
    // 左栏选中行高亮
    this.updateWatchlistSelection();

    // Update watchlist button
    this.updateWatchlistButton();

    // 异步预加载资金量能数据，用于计算资金热度评分（不阻塞页面渲染）
    if (this.currentSymbol && this.capitalLoadedSymbol !== this.currentSymbol) {
      setTimeout(() => this.loadCapitalFlow(), 50);
    } else if (this.capitalData) {
      this.renderCapitalScore(this.capitalData);
    }

    // 自动加载已存的 AI 联网补全缓存（一次搜索、长期留存，无需每次手动点击/联网）
    if (this.currentSymbol) {
      setTimeout(() => this.loadAICache(), 60);
    }
    // 20260906：切股即重置估值面板（清旧股 AI 视图残留、回规则版占位；新股已存估值由下方 loadValuationAICache 自动接管）
    const _vaiBodyReset = document.getElementById('valuationAiBody');
    if (_vaiBodyReset) { _vaiBodyReset.style.display = 'none'; _vaiBodyReset.innerHTML = ''; }
    const _vDeepConcReset = document.getElementById('deepConclusion');
    if (_vDeepConcReset) _vDeepConcReset.style.display = '';
    const _vaiDateReset = document.getElementById('valuationAiDate');
    if (_vaiDateReset) _vaiDateReset.textContent = '';
    // 自动加载已存的 AI 估值大模型缓存（打开个股页即显示，无需手动点击）
    if (this.currentSymbol) {
      setTimeout(() => this.loadValuationAICache(), 60);
    }

    // 概览补充卡片：行业政策 / 股东户数变化 / 最大亮点雷点（异步加载，不随切换页面中断）
    if (this.currentSymbol) {
      setTimeout(() => this.loadOverviewExtras(data), 70);
    }

    // 20260914h：切换个股后同样静默预热本地事实库 + 秒显已存信息分析（会话内每股一次）
    if (this.currentSymbol) {
      setTimeout(() => {
        try { this._prefetchCompanyFacts(); } catch (e) { console.error('Auto prefetchCompanyFacts failed:', e); }
      }, 80);
    }

    // 全局自动加载：打开个股页后，后台并发拉取所有 tab 数据，无需用户切换到对应页面才触发
    if (this.currentSymbol) {
      setTimeout(() => {
        try { this.loadDeepAnalysis(); } catch (e) { console.error('Auto loadDeepAnalysis failed:', e); }
      }, 100);
      setTimeout(() => {
        try { this.loadPriceAction(); } catch (e) { console.error('Auto loadPriceAction failed:', e); }
      }, 150);
      setTimeout(() => {
        try { this.loadCapitalFlow(); } catch (e) { console.error('Auto loadCapitalFlow failed:', e); }
      }, 200);
      setTimeout(() => {
        try { this.loadIndustryAnalysis(); } catch (e) { console.error('Auto loadIndustryAnalysis failed:', e); }
      }, 300);
      setTimeout(() => {
        try { this.loadShareholders(); } catch (e) { console.error('Auto loadShareholders failed:', e); }
      }, 400);
    }
  },

  // ---- 概览补充卡片：行业政策评分 / 股东户数变化 / 最大亮点雷点 ----
  // 这三个请求都只按元素 id 填充固定卡片，与当前激活的 tab 无关，
  // 因此切换页面/标签不会中断；返回时若已切换股票则丢弃结果，避免串数据。
  loadOverviewExtras(mainData) {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    this.overviewExtraSymbol = symbol;
    const name = this.currentData?.name || mainData?.quote?.name || '';
    const industry = mainData?.quote?.industry || '';

    // 复位为加载态
    const setLoad = (vId, dId, dText) => {
      const v = document.getElementById(vId);
      const d = document.getElementById(dId);
      if (v) { v.textContent = '加载中…'; v.className = 'score-value' + (vId === 'aspectValue' ? ' aspect' : '') + ' neutral'; }
      if (d) d.textContent = dText || '';
    };
    setLoad('industryScore', 'industryScoreDetail', '行业政策库分析中…');
    this._setSameDayLoading();
    this._setLongTermLoading();
    setLoad('aspectValue', 'aspectDetail', 'AI 亮点/雷点读取中…');

    this._loadIndustryProspect(symbol, name, industry);
    this._loadSameDayJudgment(symbol, name, industry);
    this._loadLongTermJudgment(symbol, name, industry);
    this._loadAspectBrief(symbol, name, industry);
    this.loadHotTopics(symbol, name);
  },

  async _loadIndustryProspect(symbol, name, industry) {
    const v = document.getElementById('industryScore');
    const d = document.getElementById('industryScoreDetail');
    if (!v || !d) return;
    try {
      const resp = await fetch(`/api/industry-analysis/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name || '')}`);
      const data = await resp.json();
      if (this.overviewExtraSymbol !== symbol) return; // 已切换股票，丢弃
      const pol = data && data.policy;
      const indName = (data && data.industry && data.industry.name) || industry || '—';
      if (!pol) { v.textContent = '—'; v.className = 'score-value neutral'; d.textContent = `${indName} · 无政策数据`; return; }
      const { rating, cls } = this._industryLevelToRating(pol.level);
      v.textContent = rating;
      v.className = 'score-value ' + cls;
      d.textContent = `${indName} · 来源：行业政策库`;
      v.title = `${pol.level}：${pol.summary || ''}`;
    } catch (e) {
      if (this.overviewExtraSymbol !== symbol) return;
      v.textContent = '—'; v.className = 'score-value neutral';
      d.textContent = '行业政策加载失败';
    }
  },

  _industryLevelToRating(level) {
    if (!level) return { rating: '一般', cls: 'average' };
    if (level.includes('国家战略扶持')) return { rating: '优秀', cls: 'excellent' };
    if (level.includes('战略扶持')) return { rating: '良好', cls: 'good' };
    if (level.includes('受限')) return { rating: '较弱', cls: 'weak' };
    if (level.includes('中性')) return { rating: '一般', cls: 'average' };
    return { rating: '一般', cls: 'average' };
  },

  _setSameDayLoading() {
    const v = document.getElementById('samedayVerdict');
    const d = document.getElementById('samedayDetail');
    const acc = document.getElementById('samedayAccuracy');
    const btn = document.getElementById('samedayLogicBtn');
    const logic = document.getElementById('samedayLogic');
    const conf = document.getElementById('samedayConfidence');
    const title = document.getElementById('samedayTitle');
    const target = document.getElementById('samedayTarget');
    if (v) { v.textContent = '判断中…'; v.className = 'score-value sameday-verdict neutral'; }
    if (d) d.textContent = '正在汇聚技术面/行业/期货/资金/消息面/大盘六类信号…';
    if (acc) acc.textContent = '';
    if (conf) { conf.textContent = ''; conf.className = 'sameday-badge'; }
    if (title) title.textContent = '短期行情';
    if (target) target.textContent = '';
    if (btn) btn.style.display = 'none';
    if (logic) { logic.style.display = 'none'; logic.innerHTML = ''; }
    this._samedayShownSymbol = this.overviewExtraSymbol;
  },

  async _loadSameDayJudgment(symbol, name, industry) {
    const v = document.getElementById('samedayVerdict');
    const d = document.getElementById('samedayDetail');
    if (!v || !d) return;
    try {
      const resp = await fetch(`/api/sameday-judgment/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name || '')}&industry=${encodeURIComponent(industry || '')}`);
      const data = await resp.json();
      if (this.overviewExtraSymbol !== symbol) return; // 已切换股票，丢弃
      if (!data || data.success === false) {
        v.textContent = '—'; v.className = 'score-value sameday-verdict neutral';
        d.textContent = (data && data.error) ? ('判断失败：' + data.error) : '判断加载失败';
        return;
      }
      // 防御性校验：如果后端返回了错误股票的判断（跨股污染/缓存串号），自动强制刷新一次
      if (data.judgment && data.judgment.symbol && data.judgment.symbol !== symbol) {
        console.warn(`[SameDay] symbol mismatch: requested=${symbol} received=${data.judgment.symbol}, forcing refresh`);
        try {
          const r2 = await fetch(`/api/sameday-judgment/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name || '')}&industry=${encodeURIComponent(industry || '')}&refresh=1`);
          const d2 = await r2.json();
          if (this.overviewExtraSymbol !== symbol) return;
          if (d2 && d2.success !== false && d2.judgment && d2.judgment.symbol === symbol) {
            this.renderSameDayJudgment(d2, symbol);
            return;
          }
        } catch (e) {}
        v.textContent = '—'; v.className = 'score-value sameday-verdict neutral';
        d.textContent = '判断数据与当前股票不一致，请重新选择股票或刷新';
        return;
      }
      this.renderSameDayJudgment(data, symbol);
    } catch (e) {
      if (this.overviewExtraSymbol !== symbol) return;
      v.textContent = '—'; v.className = 'score-value sameday-verdict neutral';
      d.textContent = '判断加载失败';
    }
  },

  renderSameDayJudgment(data, symbol) {
    const j = data.judgment;
    const acc = data.accuracy;
    const v = document.getElementById('samedayVerdict');
    const d = document.getElementById('samedayDetail');
    const conf = document.getElementById('samedayConfidence');
    const btn = document.getElementById('samedayLogicBtn');
    const logic = document.getElementById('samedayLogic');
    const accEl = document.getElementById('samedayAccuracy');
    const titleEl = document.getElementById('samedayTitle');
    const targetEl = document.getElementById('samedayTarget');
    if (!v || !j) return;

    // 动态标题：预判的目标交易日 + 行情判断（统一为收盘后下一交易日预判）
    const targetLabel = '下一交易日走势';
    const fmtMD = (s) => { const p = String(s || '').split('-'); return (p.length >= 3) ? `${+p[1]}月${+p[2]}日` : ''; };
    const titleDate = j.targetDate || j.date; // 优先用预判目标交易日，兼容旧记录
    if (titleEl && titleDate) {
      titleEl.textContent = `${fmtMD(titleDate)}短期行情`;
    }
    if (targetEl) {
      let t = `收盘后预判 · 目标：${targetLabel}${titleDate ? `（${fmtMD(titleDate)}）` : ''}`;
      if (j.generatedAt) {
        const dt = new Date(j.generatedAt);
        if (!isNaN(dt)) {
          const hh = String(dt.getHours()).padStart(2, '0');
          const mm = String(dt.getMinutes()).padStart(2, '0');
          t += ` · 判断时间 ${hh}:${mm}`;
        }
      }
      targetEl.textContent = t;
    }

    const cls = j.dir === '涨' ? 'strong-bullish' : j.dir === '跌' ? 'strong-bearish' : 'neutral';
    v.textContent = j.verdict;
    v.className = 'score-value sameday-verdict ' + cls;
    v.title = `综合分 ${j.score} / 100 · 置信度${j.confidence} · 预测${targetLabel}：${j.dir}`;
    d.textContent = `收盘后预判下一交易日 · 综合分 ${j.score > 0 ? '+' : ''}${j.score}/100 · 置信度${j.confidence}${j.industry ? ' · ' + j.industry : ''}`;
    if (conf) {
      const confCls = j.confidence === '高' ? 'conf-high' : j.confidence === '中' ? 'conf-mid' : 'conf-low';
      conf.className = 'sameday-badge ' + confCls;
      conf.textContent = j.confidence + '置信';
    }
    if (btn) btn.style.display = '';
    if (logic) { logic.style.display = 'none'; logic.innerHTML = ''; }
    if (accEl) {
      accEl.className = 'sameday-accuracy' + (acc && acc.overdueCount ? ' sameday-acc-warn' : '');
      if (!acc || !acc.settledCount) {
        accEl.textContent = '该股准确率：样本不足（达到结算条件后自动核算）';
      } else {
        const parts = [];
        if (acc.bullRate != null) parts.push(`看涨 ${acc.bullRate}%`);
        if (acc.bearRate != null) parts.push(`看跌 ${acc.bearRate}%`);
        let byTgt = '';
        if (acc.nextdayRate != null) {
          byTgt = `（次日 ${acc.nextdayRate}%）`;
        }
        let tail = '';
        if (acc.pendingCount) tail += ` · 待结算 ${acc.pendingCount} 条`;
        if (acc.overdueCount) tail += ` ⚠️${acc.overdueCount} 条过期未结算`;
        accEl.textContent = `该股预测 ${acc.settledCount} 次，命中 ${acc.correct} 次，准确率 ${acc.accuracy != null ? acc.accuracy + '%' : '—'}` + (parts.length ? `（${parts.join(' / ')}）` : '') + byTgt + tail;
      }
    }
    // 20260821f：财报事件 → 资料库同步状态提示（一致性：判断引擎捕捉到的中报/年报发布，
    // 资料库是否已同步，在此直观呈现；缺口时自动触发后端下载）
    const syncEl = document.getElementById('samedayReportSync');
    if (syncEl) {
      const evt = j.reportEvent;
      if (evt) {
        const label = evt.type === 'semi' ? '半年报' : evt.type === 'annual' ? '年报' : '季报';
        const dateTxt = evt.date ? `（${String(evt.date).slice(0, 10)}）` : '';
        syncEl.className = 'sameday-report-sync' + (j.reportGap ? ' sync-gap' : ' sync-ok');
        syncEl.innerHTML = j.reportGap
          ? `📥 检测到 ${evt.year}${label}发布${dateTxt}，资料库缺此报告，正在自动同步…`
          : `✅ ${evt.year}${label}已同步至资料库${dateTxt}`;
        syncEl.style.display = '';
      } else {
        syncEl.style.display = 'none';
        syncEl.innerHTML = '';
      }
    }
    // 链接指向「该股」判断记录（而非全部）
    const allLink = document.getElementById('samedayAllLink');
    if (allLink) {
      const nm = (this.currentData && this.currentData.name) ? this.currentData.name : '';
      allLink.href = 'judgments.html?symbol=' + encodeURIComponent(symbol) + (nm ? '&name=' + encodeURIComponent(nm) : '');
    }
    if (btn) {
      // 用 cloneNode 彻底清除旧点击监听器，避免切换股票后点击逻辑框仍显示上一只股票数据
      const freshBtn = btn.cloneNode(true);
      btn.parentNode.replaceChild(freshBtn, btn);
      freshBtn.addEventListener('click', () => this._toggleSameDayLogic(j, symbol));
    }
    this._lastSameDayJudgment = j;
    // 渲染短路：若 judgment.symbol 与当前激活 symbol 不一致，立即清空 logic 框并强制重新渲染，
    // 防止出现「切换股票后，逻辑框仍展开且仍展示旧股票 HTML」的污染窗口。
    const logicBox = document.getElementById('samedayLogic');
    if (logicBox) {
      if (j && j.symbol && j.symbol !== symbol) {
        logicBox.innerHTML = '<div class="sd-factor"><div class="sd-factor-detail">⚠️ 判断数据与当前股票不一致，正在重新拉取…</div></div>';
        logicBox.style.display = '';
      } else if (logicBox.style.display !== 'none') {
        // logic 框处于展开态：直接用最新判断重新渲染其内容
        logicBox.innerHTML = this._renderSameDayLogicHtml(j, symbol);
        this._bindSameDayLogicExtras(logicBox);
      }
    }
  },

  // ============ 市场情绪拐点（全市场级，仅首页展示）============
  async loadSentimentTurningPoint(refresh) {
    try {
      const url = '/api/sentiment-turning-point' + (refresh ? '?refresh=1' : '');
      const resp = await fetch(url);
      const data = await resp.json();
      if (!data || data.success === false) { this._tpRenderError(); return; }
      this.renderHomeTpPanel(data);
    } catch (e) {
      this._tpRenderError();
    }
  },

  _tpRenderError() {
    const homeBody = document.getElementById('homeSentimentBody');
    if (homeBody) homeBody.innerHTML = '<div class="ai-empty">情绪拐点检测失败，请稍后重试</div>';
  },

  // [任务卡 #015] 因子归纳：把 10 个打分因子 + 4 个观察项收成一段大白话，放在「风险提示」下方。
  // 硬边界：只做「读数 → 人话」翻译，不新增打分/权重/方向判断；方向一律取贡献值符号，与总分同源。
  // 术语剔除：不写「净权重 / 方向 × 权重 / 贡献度」，统一用「加分 / 减分 / 影响最大」表达。
  _emoPlainSummary(data) {
    const fs = Array.isArray(data && data.factors) ? data.factors : [];
    if (!fs.length) return '';
    const contrib = (f) => (typeof f.contribution === 'number' ? f.contribution : 0);
    // 因子大白话：名字 / 偏多时说明 / 偏空时说明（只做语义转述，不新增事实）
    const PLAIN = {
      volumePrice: ['成交量能和量价配合', '买盘跟得上、成交在配合', '量价配合转弱、追高意愿不足'],
      breadthExtreme: ['市场宽度（赚钱效应）', '上涨的股票在变多、赚钱面在扩散', '赚钱面偏窄、多数股票跟不上'],
      indexMomentum: ['大盘涨跌势头', '指数自身还在往上走', '指数近期在走弱'],
      margin: ['两融余额（杠杆资金）', '融资盘在加仓', '融资盘在减仓'],
      mainCapital: ['主力资金流向', '大资金在净流入', '大资金在净流出'],
      discussionHeat: ['股吧讨论热度', '散户讨论降温（反向偏正面）', '散户讨论升温（反向偏负面）'],
      riskAversion: ['避险情绪', '避险情绪升温', '避险情绪缓和'],
      etfFlow: ['宽基ETF申赎', '宽基ETF在净申购、有增量资金进场', '宽基ETF在净赎回、场内资金在撤'],
      domesticMacro: ['国内宏观数据', '国内数据偏暖', '国内数据偏冷'],
      usMacro: ['美国宏观事件', '海外事件对A股偏正面', '海外事件对A股偏负面'],
    };
    const plainOf = (f, pos) => {
      const p = PLAIN[f.key];
      if (p) return { name: p[0], infer: pos ? p[1] : p[2] };
      return {
        name: String(f.name || f.key || '因子').replace(/（.*?）/g, ''),
        infer: pos ? '在给市场加分' : '在给市场减分',
      };
    };

    const bull = fs.filter(f => contrib(f) > 0).length;
    const bear = fs.filter(f => contrib(f) < 0).length;
    const flat = fs.length - bull - bear;
    const notTrig = fs.filter(f => f && f.conditional && !f.triggered).length;
    const degraded = fs.filter(f => f && f.degraded).length;

    let s = `打分因子共 ${fs.length} 项：${bull} 项偏多、${bear} 项偏空、${flat} 项中性`;
    const zeroNote = [];
    if (notTrig) zeroNote.push('避险未触发、不计分');
    if (degraded) zeroNote.push(`${degraded} 项数据缺失、不计分`);
    if (zeroNote.length) s += `（${zeroNote.join('；')}）`;
    s += '。';

    // 当日影响最大的两项：只挑真正有加减分、且数据完整的因子
    const ranked = fs
      .filter(f => f && !f.degraded && contrib(f) !== 0)
      .sort((a, b) => Math.abs(contrib(b)) - Math.abs(contrib(a)));
    const top = ranked.slice(0, 2);
    const total = (typeof data.totalScore === 'number') ? data.totalScore : null;
    if (top.length >= 2) {
      const p0 = contrib(top[0]) > 0;
      const p1 = contrib(top[1]) > 0;
      const a = plainOf(top[0], p0);
      const b = plainOf(top[1], p1);
      let judge;
      if (p0 === p1) {
        if (p0) judge = (total != null && total < 0) ? '两项都在给今天加分，但抵不过其余因子的减分' : '两项都在给今天加分';
        else judge = (total != null && total > 0) ? '两项都在给今天减分，但其余因子的加分更多' : '两项都在给今天减分，是读数偏弱的主要原因';
      } else {
        judge = '一项加分、一项减分，彼此抵消了一部分';
      }
      s += `影响最大的是「${a.name}」和「${b.name}」：${a.infer}、${b.infer}，${judge}。`;
    } else if (top.length === 1) {
      const p0 = contrib(top[0]) > 0;
      const a = plainOf(top[0], p0);
      s += `今天最起作用的是「${a.name}」（${a.infer}），${p0 ? '是读数的主要支撑' : '是读数偏弱的主要原因'}。`;
    } else {
      s += '各因子今天影响都很小，读数接近中性。';
    }

    // 观察项不占权重，但一并总结（用户裁决：观察因子也要一起总结）
    const watchItems = (data.watchIndicators && Array.isArray(data.watchIndicators.items))
      ? data.watchIndicators.items : [];
    if (watchItems.length) {
      const ready = watchItems.filter(x => x && x.status === 'ready');
      const miss = watchItems.filter(x => x && x.status === 'unavailable');
      const brief = (x) => {
        const nm = String(x.name || '').replace(/（.*?）/g, '');
        const v = (x.value == null) ? '—' : x.value;
        const chg = x.change;
        if (x.key === 'volatility') {
          const dirWord = chg ? (chg.direction === 'up' ? '上升' : chg.direction === 'down' ? '下降' : '基本持平') : '';
          const sense = !chg || chg.direction === 'flat'
            ? '市场情绪与上周差不多'
            : (chg.direction === 'up' ? '市场比上周更不安、波动在放大' : '市场比上周更平稳、波动在收敛');
          return `指数波动水平约 ${v}%${chg ? `，比一周前${dirWord} ${Math.abs(Number(chg.delta) || 0)} 个点` : ''}，${sense}`;
        }
        if (x.key === 'sectorLead') {
          const n = Number(v);
          const sense = !isFinite(n) ? '暂时看不出主线强弱'
            : n >= 40 ? '领涨板块有延续、主线较清晰'
              : n >= 20 ? '主线一般、热点有切换'
                : '领涨板块几乎天天换、热点分散，追涨难度大';
          return `板块主线延续度 ${v}%，${sense}`;
        }
        if (x.key === 'newsFlow') {
          const n = Number(v) || 0;
          const sense = n === 0 ? '消息面清淡、暂无驱动'
            : n <= 2 ? '消息面偏清淡，暂未形成板块级主线'
              : '消息面较热闹，留意板块轮动';
          return `仍在生效的消息 ${v} 条，${sense}`;
        }
        return `${nm} ${v}${x.unit || ''}`;
      };
      const parts = ready.slice(0, 3).map(brief);
      s += `另有 ${watchItems.length} 项观察指标只看不计分`;
      if (parts.length) s += `：${parts.join('；')}`;
      if (miss.length) s += `${parts.length ? '；' : '：'}${miss.map(x => {
        const nm = String(x.name || '').replace(/（.*?）/g, '');
        return nm === '期指基差' ? '期指基差暂无数据，暂时看不出期货资金的态度' : `${nm}暂无数据`;
      }).join('、')}`;
      s += '。';
    }
    return s;
  },

  // ============ 行业板块拥挤度 ============
  async loadSectorCrowding(refresh) {
    try {
      if (refresh) {
        const el = document.getElementById('sectorCrowding');
        if (el) el.innerHTML = '<div class="deep-loading"><div class="loading-spinner"></div><p>正在联网获取历史行业板块数据，首次约需 1-2 分钟，请稍候…</p></div>';
      }
      const url = '/api/sector-crowding' + (refresh ? '?refresh=1' : '');
      const resp = await fetch(url);
      const data = await resp.json();
      if (!data || data.success === false) { this._renderCrowdingError(); return; }
      this.renderSectorCrowding(data);
    } catch (e) {
      this._renderCrowdingError();
    }
  },

  _renderCrowdingError() {
    const el = document.getElementById('sectorCrowding');
    if (el) el.innerHTML = '<div class="ai-empty">行业拥挤度加载失败，请稍后重试</div>';
  },

  _crowdingRow(item, rank) {
    const chg = (item.changePct != null) ? item.changePct : null;
    const chgCls = chg == null ? '' : (chg >= 0 ? 'up' : 'down');
    const chgStr = chg == null ? '—' : (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%';
    const rankCls = rank === 0 ? 'rank-1' : rank === 1 ? 'rank-2' : rank === 2 ? 'rank-3' : '';
    return `<tr class="${rankCls}">
      <td class="crowd-rank">${rank + 1}</td>
      <td class="crowd-name">${this.escapeHtml(item.name)}</td>
      <td class="crowd-val">${item.crowding != null ? item.crowding.toFixed(2) + '%' : '—'}</td>
      <td class="crowd-amt">${item.amount != null ? item.amount.toFixed(1) : '—'}</td>
      <td class="crowd-chg ${chgCls}">${chgStr}</td>
    </tr>`;
  },

  _crowdingCol(title, list, dateStr) {
    const rows = (list && list.length)
      ? list.map((it, i) => this._crowdingRow(it, i)).join('')
      : '<tr><td colspan="5" class="crowd-empty">暂无数据</td></tr>';
    const head = `<div class="crowd-col-head">${title}${dateStr ? `<span class="crowd-col-date">${dateStr}</span>` : ''}</div>`;
    return `<div class="crowd-col">
      ${head}
      <table class="crowd-table">
        <thead><tr><th>序</th><th>行业</th><th>拥挤度</th><th>成交额(亿)</th><th>涨跌幅</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  },

  renderSectorCrowding(data) {
    const el = document.getElementById('sectorCrowding');
    if (!el) return;
    // 用户要求只保留日期，不显示“当日/本周/本月”前缀
    const todayDate = data.date || '';
    const weekRange = (data.weekDates && data.weekDates.length) ? `${data.weekDates[0]}~${data.weekDates[data.weekDates.length - 1]}` : '';
    const monthRange = (data.monthDates && data.monthDates.length) ? `${data.monthDates[0]}~${data.monthDates[data.monthDates.length - 1]}` : '';
    el.innerHTML =
      this._crowdingCol(todayDate, data.today, '') +
      this._crowdingCol(weekRange, data.week, '') +
      this._crowdingCol(monthRange, data.month, '');

    const mt = document.getElementById('crowdingMarketTotal');
    if (mt) mt.textContent = data.marketTotal != null ? `全市场成交 ${data.marketTotal.toLocaleString('zh-CN', { maximumFractionDigits: 0 })} 亿` : '';
    const note = document.getElementById('sectorCrowdingNote');
    if (note) {
      note.innerHTML = `${data.denominatorNote || ''}${data.note ? '；' + data.note : ''}｜来源：${data.source || '同花顺'}｜口径：拥挤度 = 板块成交额 ÷ 全市场成交额 ×100%；当日=单日值，本周/本月=区间累计（成交额、涨跌幅均按区间累计）`;
    }
    const upd = document.getElementById('crowdingUpdated');
    if (upd) upd.textContent = '更新 ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  },

  _tpPlainDir(d) {
    if (!d) return '震荡';
    return String(d).replace(/（.*?）/g, '').replace(/\(.*?\)/g, '').trim() || '震荡';
  },

  // 读取「市场情绪拐点」详情折叠状态（默认展开，用户可手动折叠）。
  _isTpDetailOpen() {
    try {
      return localStorage.getItem('sa_tp_detail_open_v1') !== 'false';
    } catch (e) {
      return true;
    }
  },

  // 首页情绪面板（20260917d：大盘量能情绪分析模型 / 旧版情绪拐点检测器）
  renderHomeTpPanel(data, symbol) {
    // 若用户已离开首页，丢弃旧请求
    const empty = document.getElementById('emptyState');
    if (empty && empty.classList.contains('hidden')) return;
    if (data && data.model === 'volume-emotion-v2') { this._renderEmotionPanel(data); return; }
    this._renderTpPanelInto({ panelId: 'homeSentimentPanel', bodyId: 'homeSentimentBody', updatedId: 'homeSentimentUpdated' }, data, symbol, { guardSymbol: false, hideSensitivity: true });
  },

  // ============ 首页·大盘量能情绪分析模型（20260917d，20261015k 起 9 因子确定性计算）============


  _renderEmotionPanel(data) {
    const panel = document.getElementById('homeSentimentPanel');
    const body = document.getElementById('homeSentimentBody');
    const updated = document.getElementById('homeSentimentUpdated');
    if (!body) return;
    if (panel) panel.style.display = '';
    if (updated) updated.textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN');
    this._emoData = data;                       // 详情折叠状态变化时重渲染用

    // 20261025p：情绪总分改「权重比合计净值」（±分制）——totalScore(−1~1) × 100 = 各因子净权重之和
    const score = (typeof data.totalScore === 'number') ? data.totalScore : null;
    const points = (score != null) ? Number((score * 100).toFixed(2)) : null;
    const scoreCls = points == null ? 'flat' : points >= 20 ? 'bull' : points <= -20 ? 'bear' : 'flat';
    const dirCls = data.tendencyKey === 'bull' ? 'pos' : data.tendencyKey === 'bear' ? 'neg' : 'neu';
    const detailOpen = this._isTpDetailOpen();
    const esc = (s) => this.escapeHtml(s == null ? '' : String(s));

    let html = '';
    html += `<div class="tp-status-row tp-emo ${scoreCls}">`;
    html += `<span class="tp-status-badge">情绪总分 ${points != null ? (points > 0 ? '+' : '') + points.toFixed(2) + ' 分' : '—'}</span>`;
    html += `<span class="tp-status-dir">短期倾向：<b class="${dirCls}">${esc(data.tendency || '中性')}</b></span>`;
    // [20261115c A6] 披露去重：量能状态已在下方「六行结论」完整展示（含 _dirColorize 语义着色），
    // 顶部胶囊不再重复同一句话（截图实测同屏两次）。胶囊只承载总分 / 短期倾向 / 熔断。
    if (data.circuit) html += `<span class="tp-status-z">⛔ 极端行情熔断</span>`;
    html += `</div>`;

    // —— §十 最终输出：六行结论（始终可见）——
    const line = (k, v, cls) => `<div class="tp-emo-line"><span class="tp-emo-k">${k}</span><span class="tp-emo-v ${cls || ''}">${v}</span></div>`;
    html += `<div class="tp-emo-lines">`;
    html += line('情绪总分', `${points != null ? (points > 0 ? '+' : '') + points.toFixed(2) + ' 分' : '—'}<span class="tp-emo-sub">（范围 −100 ~ +100 分，正值乐观；= 各因子计入总分的合计）</span>`);
    html += line('短期倾向', `<b class="${dirCls}">${esc(data.tendency || '中性')}</b>`);
    html += line('核心驱动', this._dirColorize(data.coreDriver || '—'));
    html += line('量能状态', this._dirColorize(data.volumeState || '—'), volTierCls(data.volumeState));
    // [20261109b] 操作建议 / 风险提示是「提示」而非方向信号，不着红绿，
    // 否则会把 .tp-emo-warn / .tp-emo-risk 的琥珀警示色染成方向色（数值符号 ≠ 方向）。
    html += line('操作建议', esc(data.advice || '—'), data.circuit ? 'tp-emo-warn' : '');
    html += line('风险提示', esc(data.riskTip || '—'), 'tp-emo-risk');
    // [任务卡 #015] 因子归纳：一段大白话，覆盖 10 个打分因子 + 4 个观察项；
    // 替代已删除的「今日市场情绪速览」整块，结论只在这一行出现一次。
    const plainSummary = this._emoPlainSummary(data);
    if (plainSummary) html += line('因子归纳', this._dirColorize(plainSummary));
    html += `</div>`;
    // 20261122b #046：「展开详情」移到因子归纳下方——结论读完再决定是否展开，避免视线从胶囊回跳。
    // 间距沿用 .tp-emo-lines 的 margin-bottom:12px 与按钮自身 margin-bottom:10px，CSS 零改动。
    html += `<button class="tp-detail-toggle" data-action="toggle-tp-detail">${detailOpen ? '▾ 隐藏详情' : '▸ 展开详情'}</button>`;

    // 20261025p：删除「情绪因子明细 / 宽基 ETF 申赎」页签——ETF 明细改独立网页 /etf-flow.html，
    // 因子卡片内按钮直达（open-etf-page），首页卡片回归单视图，保持排版对称。

    html += `<div class="tp-detail-body ${detailOpen ? '' : 'collapsed'}">`;

    // 因子网格（与后端同源，数值一致）
    const fs = Array.isArray(data.factors) ? data.factors : [];
    if (fs.length) {
      // [20261115c A6] 标题精简为一句：计分口径已由 scoreRuleNote 在结论层完整披露，
      // 此处不再重复「强度分仅用于文案分档」等长串说明。
      html += `<div class="tp-block-title">因子明细（8 常驻 + 2 非常驻 · 计入总分 = 方向 × 本卡权重；两融双栏各按半格）</div>`;
      html += '<div class="tp-comp-grid">';
      fs.forEach(f => {
        // 20261025n：权重=评分（对齐个股短期判断模块）——大字显示「计入总分 ±X 分」（方向满格×本卡权重），
        // 不再显示 -1~1 的强度得分；强度信息保留在 detail 文案里
        const contrib = (typeof f.contribution === 'number') ? f.contribution : 0;
        const sigCls = contrib > 0 ? 'tp-sig-bull' : contrib < 0 ? 'tp-sig-bear' : 'tp-sig-flat';
        // [20261116b 补] 用户反馈：「权重 11.66%」与「净权重 -11.66%」只差一个负号，易被读成权重变负。
        // 大字改为「计入总分 ±X 分」，卡头改为「本卡权重 X%」，两者语义一眼可分；数值口径不变。
        const signTxt = `计入总分 ${contrib > 0 ? '+' : ''}${contrib.toFixed(2)} 分`;
        // [20261109a] 两融余额：一张卡内融资/融券双栏，各占本卡 50% 权重
        const isDual = f.key === 'margin' && Array.isArray(f.subs) && f.subs.length === 2;
        html += `<div class="tp-comp${f.degraded ? ' tp-comp-degraded' : ''}${isDual ? ' tp-comp-dual-card' : ''}">`;
        html += `<div class="tp-comp-label">${esc(f.name)}<span class="tp-comp-w">本卡权重 ${f.weight != null ? f.weight.toFixed(2) : '—'}%</span></div>`;
        html += `<div class="tp-comp-sig ${sigCls}">${signTxt}</div>`;
        // [任务卡 #017] 人话层：卡面只显示一句直白结论；原始数据保留但默认收起，点「展开数据」可见。
        if (f.plain) html += `<div class="tp-comp-plain">${esc(f.plain)}</div>`;
        html += '<details class="tp-comp-raw"><summary>展开数据</summary>';
        if (isDual) {
          // 方向色按**语义**给（利好=红 / 利空=绿），不经过 _dirColorize：
          // 融券余额「+2%」是增加=利空，若按数值符号染红就与本卡语义错位（用户铁律：禁止方向与颜色语义错位）。
          html += '<div class="tp-comp-dual">';
          f.subs.forEach(sub => {
            const tCls = sub.tone === 'bull' ? 'tp-sig-bull' : sub.tone === 'bear' ? 'tp-sig-bear' : 'tp-sig-flat';
            const dirTxt = sub.absent ? '不计分' : sub.dir > 0 ? '利好' : sub.dir < 0 ? '利空' : '中性';
            html += `<div class="tp-comp-sub${sub.absent ? ' tp-comp-sub-absent' : ''}">`
              + `<div class="tp-comp-sub-hd">${esc(sub.name)}<span>${esc(String(sub.weightPct != null ? sub.weightPct : 50))}%</span></div>`
              + `<div class="tp-comp-sub-val ${tCls}">${esc(sub.value || '—')}</div>`
              + `<div class="tp-comp-sub-dir ${tCls}" title="${esc(sub.label || '')}">${esc(dirTxt)}</div>`
              + `<div class="tp-comp-sub-note">${esc(sub.note || '')}</div>`
              + '</div>';
          });
          html += '</div>';
        } else {
          html += `<div class="tp-comp-value">${this._dirColorize(f.value || '')}</div>`;
        }
        // 20261025p：ETF 明细改独立网页 /etf-flow.html（弹窗/页签废弃），卡片按钮新标签打开
        const detailTxt = f.key === 'etfFlow'
          ? '份额较上一收盘增加 → 折算净申赎额；口径说明、ETF 名单与逐股明细见独立页（点下方按钮新标签打开）。'
          : (f.detail || '');
        html += `<div class="tp-comp-detail">${isDual ? esc(detailTxt) : this._dirColorize(detailTxt)}</div>`;
        if (isDual && f.splitNote) html += `<div class="tp-comp-detail tp-emo-info">ℹ️ ${esc(f.splitNote)}</div>`;
        // 20261023j：卡片补「数据日期」——原来只有结论没有日期，用户无法判断数据新旧（2026-10-23 截图报障）。
        // [20261115c A1] 原则 A/C 日期回退链：因子真实数据日 → 专属口径日（ETF etfDate /
        //   讨论热度 heatDate）→ 基准日 → 运行日。旧链把 data.date（运行日）排在 baselineDate 前，
        //   8/10 因子 dataDate=null 时全屏显示周日 2026-11-15，与页脚「基准日 2026-11-13」矛盾。
        //   降级因子无可用数据，不渲染「数据日期」，改渲染「无可用数据」（原因见下方 ⚠ 行，不重复）。
        const isMacroF = f.key === 'domesticMacro' || f.key === 'usMacro';
        const fmtD = (s) => /^\d{8}$/.test(String(s)) ? `${String(s).slice(0, 4)}-${String(s).slice(4, 6)}-${String(s).slice(6)}` : String(s);
        const dateTxt = f.degraded ? '' : (
          (f.key === 'etfFlow' && f.etfDate) ? fmtD(f.etfDate)
            : (f.key === 'discussionHeat' && f.heatDate) ? String(f.heatDate).slice(0, 10)
              : fmtD(f.dataDate || data.baselineDate || data.date || '')
        );
        if (!isMacroF && dateTxt) html += `<div class="tp-comp-date">数据日期 ${esc(dateTxt)}</div>`;
        else if (!isMacroF && f.degraded) html += `<div class="tp-comp-date">无可用数据</div>`;
        // 20261110g P0-3：代理口径「代理」角标（中性色，裁决③只做展示不进打分）
        if (window.honestyBadge && window.honestyBadge.isProxy(f)) {
          html += `<div class="tp-comp-detail">${window.honestyBadge.badgeHTML(f.honesty || f.proxyKeys)}</div>`;
        }
        // [20261115b F7] 单源缺失：只做如实标注，不改计分
        if (f.partial && f.partialNote) html += `<div class="tp-comp-detail tp-emo-info">ℹ️ ${esc(f.partialNote)}</div>`;
        if (f.degraded) html += `<div class="tp-comp-detail tp-emo-warn">⚠ ${esc(f.reason || '数据不可用')} → 权重已归零并按比例分摊</div>`;
        else if (f.fallback) html += `<div class="tp-comp-detail tp-emo-warn">⊕ ${esc(f.reason || '节假日兜底：显示最近一次成功数据')}</div>`;
        else if (f.lagged) {
          // 20261023l：区分「T+1 例行披露」（融资余额等，最新可得就是上一交易日）与「异常滞后」。
          //   前者不再用 ⏱ 警告口吻，改为中性说明：8 折是模型规则，不是数据缺失。
          const lagDate = f.dataDate ? fmtD(f.dataDate) : (f.lagDays != null ? `${f.lagDays} 个交易日前` : '上一交易日');
          const cadenceTxt = f.lagNote || `T+1 例行披露（最新可得 ${lagDate}）`;
          html += f.lagKind === 'cadence'
            ? `<div class="tp-comp-detail tp-emo-info">ℹ️ ${esc(cadenceTxt)} → 模型规则权重 ×0.8 后再按合计 100% 归一（惯例折扣，折扣会部分转嫁给其他因子，非数据异常）</div>`
            : `<div class="tp-comp-detail tp-emo-warn">⏱ 数据滞后${f.lagDays != null ? ` ${f.lagDays} 个交易日` : '（日期未知）'} → 权重按规则打 8 折</div>`;
        }
        html += '</details>';
        // ETF 明细按钮留在折叠区外，避免「想看明细」还要先展开原始数据。
        if (f.key === 'etfFlow') html += `<button type="button" class="tp-comp-more" data-action="open-etf-page">查看宽基ETF明细 →</button>`;
        html += `</div>`;
      });
      html += '</div>';
    }

    // 自学习 + 准确率台账
    const acc = data.accuracy || {};
    const ll = Array.isArray(data.learnLog) ? data.learnLog : [];
    const ld = Array.isArray(data.learnDetail) ? data.learnDetail : [];
    // 20261027c：learnLog 为空 ≠ 样本不足——可能是已顶 5%~30% 权重上限或处于 45%~60% 死区。
    // 逐因子诚实三分态：adjusted（本次调整）/ cap_up·cap_down（顶上限/踩下限）/ deadzone（死区）/ insufficient（样本不足）。
    let learnTxt;
    if (ll.length) {
      learnTxt = `本次调整 ${ll.length} 项：${ll.map(x => `${esc(x.name)} ${x.from}%→${x.to}%`).join('、')}`;
    } else if (ld.length) {
      const fmtRate = (r) => (r == null ? '—' : Math.round(r * 100) + '%');
      const ready = ld.filter(x => x.status !== 'insufficient');
      const ins = ld.filter(x => x.status === 'insufficient');
      if (ready.length) {
        const parts = [];
        // [20261115b S4] 自学习已改「按自然日去重」：同日重复请求只回诊断、不再动权重
        const todayDone = ready.filter(x => x.status === 'already_today');
        const capped = ready.filter(x => x.status === 'cap_up' || x.status === 'cap_down');
        const dz = ready.filter(x => x.status === 'deadzone');
        if (todayDone.length) parts.push(`今日已完成自学习（按日去重，同日重复请求不再调整权重）：${todayDone.length} 个因子维持当前权重`);
        if (capped.length) parts.push(`已顶权重边界（不再同向调整）：${capped.map(x => `${esc(x.name)} 近窗命中 ${fmtRate(x.rate)}（权重 ${x.weight}%）`).join('、')}`);
        if (dz.length) parts.push(`死区观望（45%~60% 按规则不动）：${dz.map(x => `${esc(x.name)} 近窗命中 ${fmtRate(x.rate)}（权重 ${x.weight}%）`).join('、')}`);
        if (ins.length) {
          const maxN = Math.max(...ins.map(x => x.n || 0));
          parts.push(`待积累 ${ins.length} 个因子（样本最高 ${maxN}/20）`);
        }
        learnTxt = `自学习已在运行、权重维持不动：${parts.join('；')}`;
      } else {
        const maxN = Math.max(...ld.map(x => x.n || 0));
        learnTxt = `当前样本不足（因子样本最高 ${maxN}/20），权重保持固定（只记录不调整）`;
      }
    } else {
      learnTxt = '当前样本不足，权重保持固定（只记录不调整）';
    }
    html += '<div class="tp-learn-block">';
    html += '<div class="tp-block-title">越用越准（自动学习）</div>';
    html += `<div class="tp-learn-line">权重自学习：需累计 <b>20</b> 次以上预测样本后才自动调整（命中率 &gt;60% 上调、&lt;45% 下调，常驻因子权重恒定在 <b>5%~30%</b>）；${learnTxt}</div>`;
    if (acc.totalRecords != null) {
      let line = `准确率台账：已记录 <b>${acc.totalRecords}</b> 条预测，已结算 <b>${acc.settledCount}</b> 条`;
      if (acc.accuracy != null) {
        line += `，命中率 <b>${acc.accuracy}%</b>`;
        // [任务卡 #021] 震荡标签下拆成三态：小幅同向命中 / 小幅反向 / 方向真错
        const flatHit = acc.smallFlatHitCount || 0;
        const flatBad = acc.flatMissCount || 0;
        const dirBad = acc.dirMissCount || 0;
        if (acc.flatMissCount != null && flatHit + flatBad + dirBad > 0) {
          line += `（其中小幅同向命中 <b>${flatHit}</b> / 小幅反向 <b>${flatBad}</b> / 方向真错 <b>${dirBad}</b>）`;
        }
      }
      line += `（口径：${esc(acc.horizonLabel || 'T+1 / T+3 / T+5')}）`;
      html += `<div class="tp-learn-line">${line}</div>`;
      // 20261023g：列出待结算的具体日期，避免「已记录 20 / 已结算 18」看不出差在哪两天
      if (Array.isArray(acc.pendingList) && acc.pendingList.length) {
        const d0 = new Date();
        const todayStr = `${d0.getFullYear()}-${String(d0.getMonth() + 1).padStart(2, '0')}-${String(d0.getDate()).padStart(2, '0')}`;
        const parts = acc.pendingList.map(p => {
          const b = String(p.baseDate || '').slice(5);
          const t = String(p.targetDate || '').slice(5);
          const wait = p.targetDate === todayStr ? '待今日收盘' : '未到目标日';
          return `${b}（目标 ${t}，${wait}）`;
        });
        html += `<div class="tp-learn-line">待结算 ${acc.pendingList.length} 条：${parts.join(' · ')}</div>`;
      }
    }
    if (data.health && data.health.report) {
      const hr = data.health.report;
      // [20261115a F08] 回退读到的旧月报必须标明「最近一次」，不能让人误以为是本月
      // [20261115c A7] 后端已透出 health.backfilled：补生成月报须标明「回溯补生成，非月末实时快照」
      const healthTags = [];
      if (data.health.stale) healthTags.push('最近一次月报，本月报告未生成');
      if (data.health.backfilled) healthTags.push('回溯补生成，非月末实时快照');
      const staleTag = healthTags.length ? `（${healthTags.join('；')}）` : '';
      html += `<div class="tp-learn-line">模型健康度（${esc(hr.month)}）${staleTag}：结算 ${hr.settledCount} 条${hr.accuracy != null ? `，准确率 ${hr.accuracy}%` : ''}${(hr.failedFactors || []).length ? `；⚠ ${esc(hr.failedFactors.join('；'))}` : ''}</div>`;
    }
    html += '</div>';

    // [20261115d] 任务卡 #011 阶段一：观察指标层（仅展示 · 不参与打分）。
    // 与因子网格解耦：观察项没有权重/净权重/方向强度，复用 tp-comp 卡片容器但卡内不出现权重；
    // 数值统一用中性灰 tp-sig-flat，不占红绿方向色（避免把「波动率上升」误读成看涨/看跌）。
    // watchIndicators 缺失（旧进程 / 观察层算失败）时整块静默不渲染，不影响主结论。
    const watch = data.watchIndicators;
    if (watch && Array.isArray(watch.items) && watch.items.length) {
      const readyItems = watch.items.filter(x => x && x.status === 'ready');
      const missingItems = watch.items.filter(x => x && x.status === 'unavailable');
      html += '<div class="tp-watch-block">';
      html += '<div class="tp-block-title">观察指标（仅展示 · 不参与打分）</div>';
      if (readyItems.length) {
        html += '<div class="tp-comp-grid">';
        readyItems.forEach(w => {
          const valTxt = (w.value == null || w.value === '') ? '—' : `${esc(String(w.value))}${esc(w.unit || '')}`;
          const chg = w.change;
          const chgWord = chg ? (chg.direction === 'up' ? '上升' : chg.direction === 'down' ? '下降' : '持平') : '';
          html += '<div class="tp-comp tp-watch-comp">';
          html += `<div class="tp-comp-label">${esc(w.name)}<span class="tp-comp-w">观察项</span></div>`;
          html += `<div class="tp-comp-sig tp-sig-flat">${valTxt}</div>`;
          // [任务卡 #017] 观察项同样「人话在上、原始数据收起」
          if (w.plain) html += `<div class="tp-comp-plain">${esc(w.plain)}</div>`;
          html += '<details class="tp-comp-raw"><summary>展开数据</summary>';
          if (chg) html += `<div class="tp-comp-value">${chgWord} ${Math.abs(Number(chg.delta) || 0)} ${esc(chg.unit || '百分点')}</div>`;
          html += `<div class="tp-comp-detail">${esc(w.detail || '')}</div>`;
          html += `<div class="tp-comp-detail">口径：${esc(w.method || '')}</div>`;
          html += `<div class="tp-comp-detail">来源：${esc(w.source || '')}｜${esc(w.completeness || '')}</div>`;
          const dateLabel = w.asOfKind === 'event-time' ? '事件时间' : '数据日期';
          if (w.asOf) html += `<div class="tp-comp-date">${dateLabel} ${esc(w.asOf)}${w.asOfKind === 'event-time' ? '（非行情数据日）' : ''}</div>`;
          else html += '<div class="tp-comp-date">无可用日期</div>';
          html += '</details>';
          html += '</div>';
        });
        html += '</div>';
      }
      if (missingItems.length) {
        html += `<div class="tp-sample-note">数据源待接入：${missingItems.map(x => `${esc(x.name)}（${esc(x.plain || x.detail || '')}）`).join('；')}</div>`;
      }
      if (watch.summary) html += `<div class="tp-sample-note">${esc(watch.summary)}</div>`;
      if (watch.note) html += `<div class="tp-sample-note tp-emo-info">${esc(watch.note)}</div>`;
      html += '</div>';
    }

    // [20261115c A6] 披露去重：dataNote（降级 / 权重越界 / 采集层明细）与 warnings 合并成一行，
    // 且只补 warnings 中 dataNote 尚未覆盖的条目；不再硬加与内容矛盾的「数据缺口：」前缀。
    // 条数统计统一由 sampleNote 唯一总览负责，避免「采集层警告 1 条」「curl exit=56」同屏多次。
    const noteBase = String(data.dataNote || '');
    const warnExtra = (Array.isArray(data.warnings) ? data.warnings : [])
      .filter(w => w && noteBase.indexOf(String(w)) < 0);
    const dataLine = [noteBase, warnExtra.join('；')].filter(Boolean).join(' ').trim();
    if (dataLine) html += `<div class="tp-sample-note tp-emo-warn">数据说明：${esc(dataLine)}</div>`;
    // sampleNote 是唯一总览（有效权重 / 降级 / 兜底 / 滞后 / 单源 / 警告条数只在此出现一次）
    if (data.sampleNote) html += `<div class="tp-sample-note">${esc(data.sampleNote)}</div>`;
    if (Array.isArray(data.issues) && data.issues.length) html += `<div class="tp-sample-note tp-emo-warn">数据自检：${esc(data.issues.map(i => i.msg).join('；'))}</div>`;
    // [20261115a F10] 滞后口径因子汇总上提到结论层（卡片内仍保留各自的「数据日期」）
    if (data.timelinessNote) html += `<div class="tp-sample-note tp-emo-info">${esc(data.timelinessNote)}</div>`;
    // [20261115b S1/S2/S10/S11] 计分口径、有效权重与结论置信度如实披露（算法零改动）
    if (data.scoreRuleNote) html += `<div class="tp-sample-note">${esc(data.scoreRuleNote)}</div>`;
    if (data.confidenceNote) html += `<div class="tp-sample-note tp-emo-info">${esc(data.confidenceNote)}</div>`;
    html += `<div class="tp-source-note">数据来源：${esc(data.source || '')}｜基准日 ${esc(data.baselineDate || data.date || '')}｜规则：大盘量能情绪分析模型（完整版）。</div>`;
    html += `</div>`;

    body.innerHTML = html;
  },

  _renderTpPanelInto(ids, data, symbol, opts) {
    opts = opts || {};
    if (opts.guardSymbol && this.currentSymbol && this.currentSymbol !== symbol) return; // 已切换股票，丢弃
    const panel = document.getElementById(ids.panelId);
    const body = document.getElementById(ids.bodyId);
    const updated = document.getElementById(ids.updatedId);
    if (!panel || !body) return;
    panel.style.display = '';
    if (updated) updated.textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN');

    const levelCls = 'tp-level-' + (data.levelKey || 'none');
    const lvlLabel = { none: '无预警', watch: '关注', warn: '预警', strong: '强烈预警' }[data.levelKey] || '无预警';

    let html = '';
    const detailOpen = this._isTpDetailOpen();
    // 顶部状态行
    html += `<div class="tp-status-row ${levelCls}">`;
    html += `<span class="tp-status-badge">${lvlLabel}</span>`;
    html += `<span class="tp-status-dir">短期倾向：<b>${this._tpPlainDir(data.impliedDir)}</b></span>`;
    html += `<span class="tp-status-idx">情绪评分 ${data.index != null ? data.index : '—'}（在 -1~1 之间，越接近 1 越乐观） · 偏离值 ${data.zScore != null ? data.zScore : '—'} · 短期均线 ${data.ma5 != null ? data.ma5 : '—'} / 长期均线 ${data.ma20 != null ? data.ma20 : '—'}</span>`;
    html += `<span class="tp-status-z">警戒线 ${data.extremeZ != null ? data.extremeZ : '—'}</span>`;
    html += `</div>`;
    html += `<button class="tp-detail-toggle" data-action="toggle-tp-detail">${detailOpen ? '▾ 隐藏详情' : '▸ 展开详情'}</button>`;
    html += `<div class="tp-detail-body ${detailOpen ? '' : 'collapsed'}">`;

    // 分量网格（与后端同源，数值一致）
    const comps = Array.isArray(data.components) ? data.components : [];
    if (comps.length) {
      html += '<div class="tp-comp-grid">';
      comps.forEach(c => {
        const sig = (typeof c.signal === 'number') ? c.signal : 0;
        // 20261016b（审计 L4）：阈值对齐后端判色口径 ±0.05
        // （短期判断因子 lib/sameDayJudgment.js:209/1040，大盘情绪分量 lib/marketEmotionModel.js:526）
        // 旧值 ±0.03 会导致「文字显示中性、颜色却染成偏多/偏空」的语义错位。
        const sigCls = sig > 0.05 ? 'tp-sig-bull' : sig < -0.05 ? 'tp-sig-bear' : 'tp-sig-flat';
        const signTxt = (sig >= 0 ? '+' : '') + sig.toFixed(2);
        html += `<div class="tp-comp">`;
        html += `<div class="tp-comp-label">${c.label}<span class="tp-comp-w">占${c.weight != null ? (c.weight * 100).toFixed(0) : '—'}%</span></div>`;
        html += `<div class="tp-comp-sig ${sigCls}">${signTxt}</div>`;
        html += `<div class="tp-comp-value">${this._dirColorize(c.value || '')}</div>`;
        html += `<div class="tp-comp-detail">${this._dirColorize(c.detail || '')}</div>`;
        html += `</div>`;
      });
      html += '</div>';
    }

    // 拐点原因
    const rs = Array.isArray(data.reasons) ? data.reasons : [];
    if (rs.length) {
      html += '<div class="tp-reasons-block"><div class="tp-block-title">提醒原因</div>';
      rs.forEach(r => {
        html += `<div class="tp-reason-line tp-reason-${r.type || 'info'}">${r.text}</div>`;
      });
      html += `</div>`;
    }

    // 自适应学习状态
    const lr = data.learning || {};
    html += '<div class="tp-learn-block">';
    html += '<div class="tp-block-title">越用越准（自动学习）</div>';
    html += `<div class="tp-learn-line">警戒线（判断是否到极端）：<b>${lr.extremeZ != null ? lr.extremeZ : '—'}</b>`;
    if (lr.calibratedFrom) html += `（首次根据大盘历史数据自动设定）`;
    html += `</div>`;
    html += `<div class="tp-learn-line">已记录 <b>${lr.total || 0}</b> 次"情绪到极端"的情况，其中 <b>${lr.correct || 0}</b> 次之后市场确实反转了`;
    if (lr.hitRate != null) html += `，准确率 <b>${(lr.hitRate * 100).toFixed(0)}%</b>`;
    html += `</div>`;
    if (lr.lastUpdated) html += `<div class="tp-learn-line tp-learn-sub">最近学习：${new Date(lr.lastUpdated).toLocaleString('zh-CN')}</div>`;
    html += '</div>';

    // 个股市场敏感度（首页隐藏）
    if (!opts.hideSensitivity && data.sensitivity) {
      html += '<div class="tp-sens-block">';
      html += `<div class="tp-block-title">这只股票对大盘情绪的敏感程度</div>`;
      html += `<div class="tp-sens-line">敏感度系数 = <b>${data.sensitivity.beta != null ? data.sensitivity.beta : '—'}</b> · ${data.sensitivity.note || ''}</div>`;
      html += '</div>';
    }

    if (data.sampleNote) {
      html += `<div class="tp-sample-note">${data.sampleNote}</div>`;
    }
    html += `<div class="tp-source-note">数据来源：东方财富（涨停跌停 / 融资余额 / 股吧讨论）+ 全网消息抓取 + 大盘自身涨跌；每天收盘后自动存档，用于识别情绪拐点和自动学习。</div>`;
    html += `</div>`;

    body.innerHTML = html;
  },

  _toggleSameDayLogic(j, symbol) {
    const logic = document.getElementById('samedayLogic');
    if (!logic) return;
    if (logic.style.display === 'none') {
      logic.innerHTML = this._renderSameDayLogicHtml(j, symbol);
      logic.style.display = '';
      this._bindSameDayLogicExtras(logic);
      const refresh = logic.querySelector('#samedayRefreshBtn');
      if (refresh) refresh.addEventListener('click', async () => {
        refresh.disabled = true;
        refresh.textContent = '重新判断中…';
        try {
          const name = this.currentData?.name || '';
          const industry = this.currentData?.quote?.industry || '';
          const resp = await fetch(`/api/sameday-judgment/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name)}&industry=${encodeURIComponent(industry)}&refresh=1`);
          const data = await resp.json();
          if (data && data.success !== false && data.judgment) {
            this.renderSameDayJudgment(data, symbol);
            logic.innerHTML = this._renderSameDayLogicHtml(data.judgment, symbol);
            const rb = logic.querySelector('#samedayRefreshBtn');
            if (rb) rb.addEventListener('click', () => this._rebindRefresh(symbol));
          }
        } catch (e) {
          refresh.textContent = '重试';
        } finally {
          refresh.disabled = false;
        }
      });
    } else {
      logic.style.display = 'none';
    }
  },

  _rebindRefresh(symbol) {
    const logic = document.getElementById('samedayLogic');
    const refresh = logic && logic.querySelector('#samedayRefreshBtn');
    if (!refresh) return;
    refresh.disabled = true;
    refresh.textContent = '重新判断中…';
    (async () => {
      try {
        const name = this.currentData?.name || '';
        const industry = this.currentData?.quote?.industry || '';
        const resp = await fetch(`/api/sameday-judgment/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name)}&industry=${encodeURIComponent(industry)}&refresh=1`);
        const data = await resp.json();
        if (data && data.success !== false && data.judgment) {
          this.renderSameDayJudgment(data, symbol);
          logic.innerHTML = this._renderSameDayLogicHtml(data.judgment, symbol);
          this._bindSameDayLogicExtras(logic);
          const rb = logic.querySelector('#samedayRefreshBtn');
          if (rb) rb.addEventListener('click', () => this._rebindRefresh(symbol));
        }
      } catch (e) {} finally { refresh.disabled = false; }
    })();
  },

  // 影响程度评分：优先用后端 combineFactors 下发的 impactScore（唯一权威源），
  // 旧缓存无该字段时按 signal 现算兜底，保证任何展示位置数值一致（规则一·指标级单源）。
  _impactOf(f) {
    if (f == null) return 0;
    if (typeof f.impactScore === 'number') return f.impactScore;
    // 旧缓存兜底：与后端 ruleCore.toImpactScore 同口径
    // （对称舍入 + 方向保底，避免 -0.5 被舍成 -1 而 +0.5 舍成 +2 的正负不对称）
    const sig = (typeof f.signal === 'number') ? f.signal : 0;
    const raw = Math.max(-3, Math.min(3, sig * 3));
    let s = raw >= 0 ? Math.round(raw) : -Math.round(-raw);
    if (s === 0 && Math.abs(sig) >= 0.02) s = sig > 0 ? 1 : -1;
    return s;
  },

  // 方向色类名：由影响程度评分统一决定（与徽章同源），杜绝「圆点红、徽章灰」的错位
  _impactCls(f) {
    const s = this._impactOf(f);
    return s > 0 ? 'pos' : s < 0 ? 'neg' : 'neu';
  },

  // 方向徽章：红=利好 / 绿=利空 / 灰=中性（20261025g：统一口径，只显示文字方向，不再显示 ±档位数字）
  _impactBadge(f) {
    const s = (typeof f === 'number') ? f : this._impactOf(f);
    const cls = s > 0 ? 'pos' : s < 0 ? 'neg' : 'neu';
    const label = s > 0 ? '利好' : s < 0 ? '利空' : '中性';
    return `<span class="sd-impact ${cls}" title="方向：${label}（红=利好，绿=利空）">${label}</span>`;
  },

  // 20260906：因子名渲染——板块跷跷板标题中的「负相关」用黄色高亮（用户要求，仅此因子；其他因子名原样）
  _factorNameHtml(f) {
    const name = this._escapeHtml(f.name);
    if (f.key === 'seesaw') return name.replace(/负相关/g, '<span class="sd-rel-hl">负相关</span>');
    return name;
  },

  // 渲染单个因子的详情体：含子维度的因子用卡片网格分段，否则保留原有密集文本
  _renderFactorBody(f) {
    const subs = f.subFactors;
    if (subs && subs.length >= 1) {
      const cards = subs.map(sf => {
        // 颜色由影响程度评分统一决定，保证圆点/取值/徽章三者同向
        const signCls = this._impactCls(sf);
        // 20260906：板块跷跷板因子子卡片不做利好/利空/中性判断，只标注「负相关」（黄色；用户要求，仅此因子）
        const badge = (f.key === 'seesaw')
          ? '<span class="sd-impact rel" title="该板块与个股呈负相关关系（跷跷板效应），不做方向判断">负相关</span>'
          : this._impactBadge(sf);
        // 20261025j：子卡片显示「权重 ±X%」= 因子内份额 × 因子有效权重（方向入符号、带方向色）
        const eff = (typeof f.effectiveWeight === 'number') ? f.effectiveWeight : 0;
        const hasW = typeof sf.weight === 'number' && sf.weight > 0 && sf.signal !== 0;
        const wPart = hasW
          ? `<span class="sd-factor-contrib ${signCls}">权重 ${sf.signal > 0 ? '+' : '-'}${(Math.abs(sf.weight) * eff * 100).toFixed(0)}%</span>`
          : '';
        return `<div class="sd-sub-card">
          <div class="sd-sub-head">
            <span class="sd-dot ${signCls}"></span>
            <span class="sd-sub-name">${this._escapeHtml(sf.name)}</span>
            ${badge}${wPart}
          </div>
          <div class="sd-sub-value ${signCls}">${this._dirColorize(String(sf.value || '—'))}</div>
          <div class="sd-sub-detail">${this._dirColorize(sf.detail || '')}</div>
          ${sf.note ? `<div class="ve-src-note">${this._escapeHtml(sf.note)}</div>` : ''}
        </div>`;
      }).join('');
      // 20260914i：移除顶部「汇总取值」白字行（用户要求）——
      // 该行内容与下方子卡片里的红/绿着色文字完全重复（如「食品饮料▲中度 ｜ 原油(主连)▼轻微·合计50.0%」
      // 与子卡的「▲利好·食品饮料·中度·剩105天」重复），且白字不携带方向语义、反而干扰阅读。
      // 方向信息一律由子卡片的有色文字承载。
      const summary = '';
      const caption = f.caption
        ? `<div class="sd-factor-caption">${this._escapeHtml(f.caption)}</div>` : '';
      return `${summary}<div class="sd-sub-grid">${cards}</div>${caption}`;
    }
    return `<div class="sd-factor-detail">${this._escapeHtml(f.detail)}</div>
      <div class="sd-factor-val">取值：${this._escapeHtml(String(f.value))}</div>`;
  },

  _renderSameDayLogicHtml(j, symbol) {
    // 重构：主导因子优先 + 紧凑横向条 + 逐因子手风琴，避免密集堆叠
    const all = (j.factors || []).filter(f => f.applicable);
    const maxAbs = all.reduce((m, f) => Math.max(m, Math.abs(f.contribution || 0)), 0) || 1;
    const topN = 3; // 默认只展示贡献最大的前 3 个因子，其余折叠
    // 20260905f：类型级一致性，所有个股按 FACTOR_KEYS 规范顺序（与 lib/sameDayJudgment.js 一致），
    // 一级排序=规范顺序，二级排序=贡献分绝对值降序（保证可视化稳定性，贡献大的优先）。
    // 这样无论两只股票数据是否相同，渲染顺序都一致（用户可对照同位置比较）。
    // 20260917i：因子重组后同步——删除 market（原「大盘及行业板块短期走势」），其余顺序保持
    const FACTOR_ORDER = { sentiment: 0, capital: 1, futures: 2, holdings: 3, sectorLimit: 4, seesaw: 5, technicalShort: 6 };
    const sorted = all.slice().sort((a, b) => {
      const oa = (FACTOR_ORDER[a.key] != null) ? FACTOR_ORDER[a.key] : 999;
      const ob = (FACTOR_ORDER[b.key] != null) ? FACTOR_ORDER[b.key] : 999;
      if (oa !== ob) return oa - ob;
      return Math.abs(b.contribution || 0) - Math.abs(a.contribution || 0);
    });
    const rows = sorted.map((f, i) => {
      // 颜色由影响程度评分统一决定（与圆点/条形同源）；条形方向仍按贡献分符号（左右分侧）
      const signCls = this._impactCls(f);
      const pct = Math.min(50, Math.abs(f.contribution || 0) / maxAbs * 50); // 双向条：从中线向两侧延伸
      const barStyle = f.contribution >= 0 ? `left:50%;width:${pct}%` : `left:${50 - pct}%;width:${pct}%`;
      const hidden = i >= topN ? ' is-hidden' : '';
      // 20261025j：权重=评分铺满全模块——子卡 weight 统一为「因子内份额」，显示份额×因子有效权重；
      // 因子行「净权重 X%（最高 Y%）」= Σ(份额×eff×方向)，即该因子评分；无加权子卡的因子仍显示「权重 X%」。
      const effW = (typeof f.effectiveWeight === 'number') ? f.effectiveWeight : 0;
      const subW = (f.subFactors || []).filter(sf => typeof sf.weight === 'number' && sf.weight > 0 && sf.signal !== 0);
      const netW = subW.length ? subW.reduce((a, sf) => a + sf.weight * effW * (sf.signal > 0 ? 1 : -1), 0) : null;
      const wHtml = (netW != null)
        ? `<span class="sd-factor-contrib ${netW > 0 ? 'pos' : netW < 0 ? 'neg' : 'neu'}">净权重 ${(netW * 100).toFixed(0)}%</span><span class="sd-factor-w">（最高 ${Math.round((f.effectiveWeight || 0) * 100)}%）</span>`
        : `<span class="sd-factor-w">权重 ${Math.round((f.effectiveWeight || 0) * 100)}%</span>`;
      return `<div class="sd-factor-row${hidden}">
        <button class="sd-factor-toggle" type="button" aria-expanded="false">
          <span class="sd-dot ${signCls}"></span>
          <span class="sd-factor-name">${this._factorNameHtml(f)}</span>
          <span class="sd-bar-track"><span class="sd-bar ${signCls}" style="${barStyle}"></span></span>
          ${wHtml}
          <span class="sd-chevron">▾</span>
        </button>
        <div class="sd-factor-body">
          ${this._renderFactorBody(f)}
        </div>
      </div>`;
    }).join('');
    const targetLabel = '下一交易日走势';
    const fmtMD = (s) => { const p = String(s || '').split('-'); return (p.length >= 3) ? `${+p[1]}月${+p[2]}日` : ''; };
    const titleDate = j.targetDate || j.date;
    const targetWithDate = `${targetLabel}${titleDate ? `（${fmtMD(titleDate)}）` : ''}`;
    const cls = j.dir === '涨' ? 'bull' : j.dir === '跌' ? 'bear' : 'neu';
    const confCls = j.confidence === '高' ? 'conf-high' : j.confidence === '中' ? 'conf-mid' : 'conf-low';
    const settleBasis = '次日收盘 vs 今日收盘';
    const hist = (j.settled)
      ? `<div class="sd-settle">✅ 已结算：${j.actualTargetLabel || '实际'} ${j.actualChgPct >= 0 ? '+' : ''}${j.actualChgPct}%（实际${j.actualDir}），${j.correct ? '判断正确' : '判断错误'}</div>`
      : `<div class="sd-settle sd-pending">⏳ 待结算（口径：${settleBasis}）</div>`;
    const expandBtn = sorted.length > topN
      ? `<button class="sd-expand-btn" id="sdExpandBtn" type="button">展开全部 ${sorted.length} 个因子 ▾</button>`
      : '';
    return `<div class="sd-logic-box">
      <div class="sd-summary">
        <span class="sd-verdict-pill ${cls}">${this._escapeHtml(j.verdict)}</span>
        <div class="sd-summary-meta">
          <span>预测 ${this._escapeHtml(targetWithDate)}</span>
          <span>综合分 <b>${j.score > 0 ? '+' : ''}${j.score}</b>/100</span>
          <span class="sd-conf ${confCls}">${this._escapeHtml(j.confidence)}置信</span>
        </div>
      </div>
      <div class="sd-drivers">${rows}</div>
      ${expandBtn}
      <div class="sd-weight-note">权重按当日可用因子自动归一化；对标期货不适用时不参与打分。数据缺失的因子按 signal=0 占位但仍计入归一化，会摊薄有效因子权重（如仅 5/7 因子有效时，有效因子合计权重约降至 5/7）。</div>
      ${hist}
      <div class="sd-actions">
        <button class="ai-trigger-btn" id="samedayRefreshBtn" type="button">重新判断</button>
      </div>
    </div>`;
  },

  // 绑定逻辑框内的交互：因子手风琴 + 展开/收起全部
  _bindSameDayLogicExtras(logic) {
    if (!logic) return;
    const expandBtn = logic.querySelector('#sdExpandBtn');
    if (expandBtn) {
      expandBtn.addEventListener('click', () => {
        const rows = Array.from(logic.querySelectorAll('.sd-factor-row'));
        const anyHidden = rows.some(el => el.classList.contains('is-hidden'));
        if (anyHidden) {
          rows.forEach(el => el.classList.remove('is-hidden'));
          expandBtn.textContent = '收起 ▴';
          expandBtn.classList.add('is-expanded');
        } else {
          rows.forEach((el, i) => { if (i >= 3) el.classList.add('is-hidden'); });
          expandBtn.textContent = `展开全部 ${rows.length} 个因子 ▾`;
          expandBtn.classList.remove('is-expanded');
        }
      });
    }
    logic.querySelectorAll('.sd-factor-toggle').forEach(btn => {
      btn.addEventListener('click', () => {
        const row = btn.closest('.sd-factor-row');
        const body = row && row.querySelector('.sd-factor-body');
        if (!body) return;
        const open = body.classList.toggle('is-open');
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        btn.classList.toggle('is-open', open);
      });
    });
  },

  // [20261109b] 全工作台颜色语义铁律（用户 2026-11-09 指令）：
  //   只有「利好 / 正面」才能红色，只有「利空 / 负面」才能绿色；数值符号 ≠ 方向。
  // 旧版对任意带符号数值机械染红/绿，会把「融券余额 +2.08%」「亏损扩大 +30%」这类
  // 正数值但语义负面的内容误染成利好红，也会让风险提示里的数字覆盖琥珀警示色。
  // 现在改为三级契约：
  //   ① _dirColorize(text)                    自由文本：仅按【显式语义词】着色，不看数值符号
  //   ② _dirColorize(text, { tone:'bull' })  调用方已有确定性语义方向：整段按 tone 着色
  //   ③ _dirColorize(text, { numeric:true }) 仅限「语义与符号严格一致」的涨跌幅字段，显式 opt-in
  // 纯文本着色统一用 tp-sig-* 语义类（不带 !important），避免 .up/.down 覆盖父级琥珀警示色。
  _dirColorize(text, opts) {
    const o = opts || {};
    const s = this._escapeHtml(text == null ? '' : String(text));
    if (o.tone === 'bull' || o.tone === 'bear' || o.tone === 'flat') {
      const cls = o.tone === 'bull' ? 'tp-sig-bull' : o.tone === 'bear' ? 'tp-sig-bear' : 'tp-sig-flat';
      return `<span class="${cls}">${s}</span>`;
    }
    if (o.numeric === true) {
      return s.replace(/(^|[^0-9A-Za-z%./])([+\-−]\d+(?:\.\d+)?%?)/g, (m, p, num) =>
        /^[-−]/.test(num) ? `${p}<span class="down">${num}</span>` : `${p}<span class="up">${num}</span>`);
    }
    // 长词优先；NEUTRAL 中的组合词整体跳过，避免「涨跌幅」被拆成红「涨」+绿「跌」
    // NEUTRAL：组合词整体跳过（避免「涨跌幅」被拆成红涨+绿跌）；风险/状态词保持琥珀或灰，不染方向色
    const NEUTRAL = '涨跌幅|涨跌家数|涨跌停|涨跌幅分布|风险|风控|压力|隐忧|承压|放缓|缺口|缺失|未核验|待验证|中性|震荡|持平|未通过';
    const BULL = '上涨|涨停|增持|净流入|利好|偏多|看多|低估|超预期|改善|回升|向好|突破|站上|转正|新高|高增|亮眼|加速|涨';
    const BEAR = '下跌|跌停|减持|净流出|利空|偏空|看空|高估|不及预期|低于预期|恶化|亏损|走弱|回落|下滑|收窄|转负|未站上|跌';
    const bullRe = new RegExp('^(?:' + BULL + ')$');
    const re = new RegExp('(' + NEUTRAL + '|' + BULL + '|' + BEAR + ')', 'g');
    return s.replace(re, (w) => {
      if (new RegExp('^(?:' + NEUTRAL + ')$').test(w)) return w;
      return `<span class="${bullRe.test(w) ? 'tp-sig-bull' : 'tp-sig-bear'}">${w}</span>`;
    });
  },

  _escapeHtml(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  },


  // ---- 长期行情判断（中长期走势，不核算准确率，每次打开自动联网更新）----
  _setLongTermLoading() {
    const v = document.getElementById('longtermVerdict');
    const d = document.getElementById('longtermDetail');
    const conf = document.getElementById('longtermConfidence');
    const title = document.getElementById('longtermTitle');
    const sub = document.getElementById('longtermSubtitle');
    const btn = document.getElementById('longtermLogicBtn');
    const logic = document.getElementById('longtermLogic');
    const note = document.getElementById('longtermNote');
    if (v) { v.textContent = '分析中…'; v.className = 'score-value sameday-verdict neutral'; }
    if (d) d.textContent = '正在联网抓取基本面/行业政策/期货/指数长期走势…';
    if (conf) { conf.textContent = ''; conf.className = 'sameday-badge'; }
    if (title) title.textContent = '长期行情';
    if (sub) sub.textContent = '';
    if (note) note.textContent = '';
    if (btn) btn.style.display = 'none';
    if (logic) { logic.style.display = 'none'; logic.innerHTML = ''; }
  },

  async _loadLongTermJudgment(symbol, name, industry) {
    const v = document.getElementById('longtermVerdict');
    const d = document.getElementById('longtermDetail');
    if (!v || !d) return;
    try {
      const resp = await fetch(`/api/long-term-judgment/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name || '')}`);
      const data = await resp.json();
      if (this.overviewExtraSymbol !== symbol) return;
      if (!data || data.success === false || !data.judgment) {
        v.textContent = '—'; v.className = 'score-value sameday-verdict neutral';
        d.textContent = (data && data.error) ? ('分析失败：' + data.error) : '长期分析加载失败';
        return;
      }
      const j = data.judgment;
      if (j.symbol !== symbol) {
        // 后端返回了非当前股票的数据（缓存/竞态污染），强制刷新重试一次
        console.warn('[LongTerm] symbol mismatch, retry with refresh:', symbol, j.symbol);
        const retry = await fetch(`/api/long-term-judgment/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name || '')}&refresh=1`);
        const data2 = await retry.json();
        if (this.overviewExtraSymbol !== symbol) return;
        if (data2 && data2.success !== false && data2.judgment && data2.judgment.symbol === symbol) {
          this.renderLongTermJudgment(data2.judgment, symbol);
        } else {
          v.textContent = '—'; v.className = 'score-value sameday-verdict neutral';
          d.textContent = '长期分析数据与当前股票不一致';
        }
        return;
      }
      this.renderLongTermJudgment(j, symbol);
    } catch (e) {
      if (this.overviewExtraSymbol !== symbol) return;
      v.textContent = '—'; v.className = 'score-value sameday-verdict neutral';
      d.textContent = '长期分析加载失败';
    }
  },

  renderLongTermJudgment(j, symbol) {
    const v = document.getElementById('longtermVerdict');
    const d = document.getElementById('longtermDetail');
    const conf = document.getElementById('longtermConfidence');
    const btn = document.getElementById('longtermLogicBtn');
    const logic = document.getElementById('longtermLogic');
    const note = document.getElementById('longtermNote');
    const titleEl = document.getElementById('longtermTitle');
    const sub = document.getElementById('longtermSubtitle');
    if (!v || !j) return;
    if (j.symbol !== symbol) {
      console.warn('[renderLongTermJudgment] symbol mismatch, skip render:', symbol, j.symbol);
      return;
    }

    const fmtMD = (s) => { const p = String(s || '').split('-'); return (p.length >= 3) ? `${+p[1]}月${+p[2]}日` : ''; };
    if (titleEl) titleEl.textContent = '长期行情';
    if (sub) {
      let t = `中长期（约 3~12 个月）· ${j.horizonLabel || ''}`;
      if (j.generatedAt) {
        const dt = new Date(j.generatedAt);
        if (!isNaN(dt)) {
          const hh = String(dt.getHours()).padStart(2, '0');
          const mm = String(dt.getMinutes()).padStart(2, '0');
          t += ` · 更新 ${hh}:${mm}`;
        }
      }
      sub.textContent = t;
    }

    const cls = j.dir === '涨' ? 'strong-bullish' : j.dir === '跌' ? 'strong-bearish' : 'neutral';
    v.textContent = j.verdict;
    v.className = 'score-value sameday-verdict ' + cls;
    v.title = `长期综合分 ${j.score} / 100 · 置信度${j.confidence} · 判断：${j.verdict}`;
    d.textContent = `中长期走势 · 综合分 ${j.score > 0 ? '+' : ''}${j.score}/100 · 置信度${j.confidence}${j.industry ? ' · ' + j.industry : ''}`;
    if (conf) {
      const confCls = j.confidence === '高' ? 'conf-high' : j.confidence === '中' ? 'conf-mid' : 'conf-low';
      conf.className = 'sameday-badge ' + confCls;
      conf.textContent = j.confidence + '置信';
    }
    if (note) {
      note.className = 'sameday-accuracy';
      note.textContent = j.autoUpdated ? '🔄 每次打开自动联网更新 · 暂不核算准确率' : '暂不核算准确率';
    }
    if (btn) {
      btn.style.display = '';
      // 用 cloneNode 彻底清除旧点击监听器，避免切换股票后点击逻辑框仍显示上一只股票数据
      const freshBtn = btn.cloneNode(true);
      btn.parentNode.replaceChild(freshBtn, btn);
      freshBtn.addEventListener('click', () => this._toggleLongTermLogic(j, symbol));
    }
    if (logic) { logic.style.display = 'none'; logic.innerHTML = ''; }
  },

  _toggleLongTermLogic(j, symbol) {
    const logic = document.getElementById('longtermLogic');
    if (!logic) return;
    if (logic.style.display === 'none') {
      logic.innerHTML = this._renderLongTermLogicHtml(j, symbol);
      logic.style.display = '';
      const refresh = logic.querySelector('#longtermRefreshBtn');
      if (refresh) refresh.addEventListener('click', async () => {
        refresh.disabled = true;
        refresh.textContent = '重新分析中…';
        try {
          const name = this.currentData?.name || '';
          const resp = await fetch(`/api/long-term-judgment/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name)}&refresh=1`);
          const data = await resp.json();
          if (data && data.success !== false && data.judgment) {
            this.renderLongTermJudgment(data.judgment, symbol);
            logic.innerHTML = this._renderLongTermLogicHtml(data.judgment, symbol);
            const rb = logic.querySelector('#longtermRefreshBtn');
            if (rb) rb.addEventListener('click', async () => {
              const n2 = this.currentData?.name || '';
              const r2 = await fetch(`/api/long-term-judgment/${encodeURIComponent(symbol)}?name=${encodeURIComponent(n2)}&refresh=1`);
              const d2 = await r2.json();
              if (d2 && d2.success !== false && d2.judgment) {
                this.renderLongTermJudgment(d2.judgment, symbol);
                logic.innerHTML = this._renderLongTermLogicHtml(d2.judgment, symbol);
              }
            });
          }
        } catch (e) {
          refresh.textContent = '重试';
        } finally {
          refresh.disabled = false;
        }
      });
    } else {
      logic.style.display = 'none';
    }
  },

  _renderLongTermLogicHtml(j, symbol) {
    const factors = (j.factors || []).filter(f => f.applicable);
    const rows = factors.map(f => {
      // 箭头文字与颜色均由影响程度评分统一决定：利好=红「看多」/ 利空=绿「看空」/ 中性=灰
      const imp = this._impactOf(f);
      const arrow = imp > 0 ? '▲ 看多' : imp < 0 ? '▼ 看空' : '— 中性';
      const signCls = imp > 0 ? 'pos' : imp < 0 ? 'neg' : 'neu';
      return `<div class="sd-factor">
        <div class="sd-factor-head">
          <span class="sd-factor-name">${this._factorNameHtml(f)}</span>
          <span class="sd-factor-signal ${signCls}">${arrow}</span>
          <span class="sd-factor-w">权重 ${(f.effectiveWeight * 100).toFixed(0)}%</span>
        </div>
        <div class="sd-factor-detail">${this._dirColorize(f.detail)}</div>
        <div class="sd-factor-val">取值：${this._dirColorize(String(f.value))}</div>
      </div>`;
    }).join('');
    return `<div class="sd-logic-box">
      <div class="sd-logic-title">长期判断逻辑（${j.horizonLabel || '中长期'}：${j.dir === '涨' ? '看多' : j.dir === '跌' ? '看空' : '中性'}，综合分 ${j.score > 0 ? '+' : ''}${j.score}/100，置信度${j.confidence}）</div>
      ${rows}
      <div class="sd-weight-note">长期判断不核算准确率，每次打开工作台即时重算；对标期货不适用时不参与打分。数据缺失的因子按 signal=0 占位但仍计入归一化，会摊薄有效因子权重。</div>
      <div class="sd-actions">
        <button class="ai-trigger-btn" id="longtermRefreshBtn" type="button">重新分析</button>
      </div>
    </div>`;
  },



  async _loadAspectBrief(symbol, name, industry) {
    const v = document.getElementById('aspectValue');
    const d = document.getElementById('aspectDetail');
    if (!v || !d) return;
    // 20260904a：先查用户手动设的主项（localStorage 里的笔记 mainFor:true）；
    // 有主项时优先展示用户选的，否则回退到 AI 接口的第一条。
    let userHL = null, userRK = null;
    try {
      const all = (Notes && Notes.notes) || [];
      const forStock = all.filter(n => n.scope === symbol && (n.aspect === 'highlight' || n.aspect === 'risk'));
      userHL = forStock.find(n => n.aspect === 'highlight' && n.mainFor) || null;
      userRK = forStock.find(n => n.aspect === 'risk' && n.mainFor) || null;
    } catch {}

    if (userHL || userRK) {
      const hlTxt = (userHL && userHL.content) ? String(userHL.content).slice(0, 70) : '—';
      const rkTxt = (userRK && userRK.content) ? String(userRK.content).slice(0, 70) : '—';
      v.innerHTML = `<div class="asp-hl">✅ ${this.escapeHtml(hlTxt)}</div><div class="asp-rk">⚠️ ${this.escapeHtml(rkTxt)}</div>`;
      v.className = 'score-value aspect';
      const dt = userHL ? new Date(userHL.date).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      d.textContent = `⭐ 用户手动指定${dt ? '（' + dt + '）' : ''}`;
      return;
    }

    try {
      const resp = await fetch(`/api/ai/aspects/${encodeURIComponent(symbol)}`);
      const data = await resp.json();
      if (this.overviewExtraSymbol !== symbol) return;
      if (!data || data.success === false || !Array.isArray(data.highlights) || !Array.isArray(data.risks)) {
        v.innerHTML = '<span class="asp-empty">尚未生成</span>';
        v.className = 'score-value aspect neutral';
        // 20261016b（审计 H2）：原仅提示「点个股页某按钮」，概览卡内无入口，用户常无从下手。
        // 改为在本卡内直接给一个生成按钮（POST /api/ai/aspects），失败时如实回显原因。
        d.innerHTML = '<span class="asp-gen-hint">尚未生成 · </span>'
          + `<button type="button" class="asp-gen-btn" id="aspectGenBtn">立即生成</button>`;
        const genBtn = document.getElementById('aspectGenBtn');
        if (genBtn) {
          genBtn.addEventListener('click', async () => {
            genBtn.disabled = true;
            genBtn.textContent = '生成中…';
            d.innerHTML = '<span class="asp-gen-hint">AI 联网生成中，通常需要数秒…</span>';
            try {
              const r = await fetch('/api/ai/aspects', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ symbol, stockName: name, industry: industry || '' })
              });
              const j = await r.json();
              if (j && j.success !== false) {
                await this._loadAspectBrief(symbol, name, industry);
              } else {
                d.innerHTML = `<span class="asp-gen-hint">⚠️ 生成失败：${this.escapeHtml((j && (j.message || j.error)) || '未知原因')}</span>`;
              }
            } catch (err) {
              d.innerHTML = `<span class="asp-gen-hint">⚠️ 生成异常：${this.escapeHtml(err.message || '网络错误')}</span>`;
            }
          });
        }
        return;
      }
      // 20260904a：亮点/雷点可能是 {text,outdated} 对象或字符串（向后兼容）
      const _asText = (x) => (x && typeof x === 'object' && x.text != null) ? String(x.text) : (x == null ? '' : String(x));
      const hl = _asText(data.highlights[0]).slice(0, 70);
      const rk = _asText(data.risks[0]).slice(0, 70);
      v.innerHTML = `<div class="asp-hl">✅ ${this.escapeHtml(hl) || '—'}</div><div class="asp-rk">⚠️ ${this.escapeHtml(rk) || '—'}</div>`;
      v.className = 'score-value aspect';
      const dt = data.date ? new Date(data.date).toISOString().slice(0, 10) : '';
      const latestLabel = data.latestReportLabel ? ` · 最新报告期 ${data.latestReportLabel}` : '';
      // 20261016b（审计 H1）：旧结论别当成当天观点展示。
      // [第73条] 时效改由后端三态契约给（expired/reason/freshness），前端不再自算天数——
      //   两套口径并存会出现「后端判新鲜、前端判过期」的双标（W6）。旧自算只作后端未升级时的兜底。
      let staleTip = '';
      if (data.expired === true) {
        const asOfDay = (data.freshness && data.freshness.asOf) ? String(data.freshness.asOf).slice(0, 10) : (dt || '未知时间');
        staleTip = ` · ⚠️ 旧结论（生成于 ${asOfDay}，非当日观点）`;
      } else if (data.expired === undefined && dt) {
        const ageDays = Math.floor((Date.now() - new Date(dt + 'T00:00:00').getTime()) / 86400000);
        if (Number.isFinite(ageDays) && ageDays > 7) staleTip = ` · ⚠️ 已过期（生成于 ${ageDays} 天前）`;
      }
      d.textContent = `来源：AI 联网生成${dt ? '（' + dt + '）' : ''}${latestLabel}${staleTip}`;
    } catch (e) {
      if (this.overviewExtraSymbol !== symbol) return;
      v.innerHTML = '<span class="asp-empty">加载失败</span>';
      v.className = 'score-value aspect neutral';
      d.textContent = 'AI 亮点/雷点加载失败';
    }
  },

  // ---- 个股近期热点追踪与分析（20260826g） ----
  // 注意：必须显式接收 symbol/name，不可读 this.currentData?.name——
  // 切换股票时 this.currentData 可能残留上一只股票的数据，导致 name 与 symbol 错配
  // （曾出现 600460 配「长江证券」，AI 全部证据检索基于错误公司，整卡不可信）
  async loadHotTopics(symbol, name) {
    if (!symbol) return;
    this.hotTopicsSymbol = symbol;
    try {
      const resp = await fetch(`/api/hot-topics/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name || '')}`);
      const data = await resp.json();
      if (this.hotTopicsSymbol !== symbol) return; // 已切换股票，丢弃
      this.renderHotTopics(data);
    } catch (e) {
      if (this.hotTopicsSymbol !== symbol) return;
      const empty = document.getElementById('hotTopicsEmpty');
      if (empty) { empty.textContent = '热点追踪加载失败'; empty.style.display = ''; }
    }
  },

  renderHotTopics(data) {
    if (!data) return;
    const analysisEl = document.getElementById('hotTopicsAnalysis');
    const dateEl = document.getElementById('hotTopicsDate');
    const emptyEl = document.getElementById('hotTopicsEmpty');
    if (!analysisEl) return;

    // 状态行
    if (dateEl) {
      if (data.analysis && data.analysis.date) dateEl.textContent = '更新于 ' + data.analysis.date;
      else if (!data.hasKey) dateEl.textContent = '（未配置 AI Key）';
      else dateEl.textContent = '';
    }

    if (!data.analysis) {
      if (emptyEl) {
        emptyEl.style.display = '';
        emptyEl.textContent = data.hasKey
          ? '正在联网分析该股的网络讨论热点…'
          : '未配置 AI API Key，无法联网分析。请在「AI 设置」中配置 Key。';
      }
      analysisEl.innerHTML = '';
      return;
    }
    if (emptyEl) emptyEl.style.display = 'none';

    const a = data.analysis;
    // 20260913f：股吧讨论热度/焦点帖（确定性摘要，与「舆情与讨论热度（个股）」因子同一数据源），
    // 单独一行置顶展示，避免 LLM 综述遗漏或否认「无热议话题」时卡片信息缺失/与舆情卡打架。
    const discStrip = (a.discussion && a.discussion.digest)
      ? `<div class="ht-discussion"><span class="ht-disc-label">📌 股吧讨论热度</span><span class="ht-disc-text">${this.escapeHtml(a.discussion.digest)}</span></div>`
      : '';
    let html = discStrip;

    if (a.mode === 'priceChange') {
      // 模式一：当日异动归因（涨跌幅 ≥3% 或 振幅 >3%，20261013g）
      const up = a.changePct > 0;
      const sign = up ? '+' : '';
      const cls = up ? 'ht-pc-up' : 'ht-pc-down';
      const src = Array.isArray(a.sources) && a.sources.length ? '参考来源：' + a.sources.map(s => this.escapeHtml(s)).join('、') : '';
      const cachedTag = a.cached ? '<span class="ht-cached">（今日已分析）</span>' : '';
      // 20261013g：触发来源角标——涨跌幅触发显示涨跌幅；振幅触发（收盘平盘但盘中震荡大）额外显示振幅
      const ampTxt = (a.amplitude != null && a.amplitude > 0) ? `<span class="ht-pc-amp">振幅 ${a.amplitude.toFixed(2)}%</span>` : '';
      html += `<div class="ht-price-change ${cls}">`;
      html += `<div class="ht-pc-head">🔥 当日异动归因 <span class="ht-pc-pct">${sign}${a.changePct.toFixed(2)}%</span>${ampTxt}${cachedTag}</div>`;
      html += `<div class="ht-pc-analysis">${this.escapeHtml(a.analysis || '')}</div>`;
      if (src) html += `<div class="ht-pc-sources">${src}</div>`;
      html += `</div>`;
    } else if (a.mode === 'trending') {
      // 模式二：网络热议话题（涨跌幅 <3% 且振幅 ≤3%，20261013g）
      const src = Array.isArray(a.sources) && a.sources.length ? '参考来源：' + a.sources.map(s => this.escapeHtml(s)).join('、') : '';
      const cachedTag = a.cached ? '<span class="ht-cached">（今日已分析）</span>' : '';
      html += `<div class="ht-trending">`;
      html += `<div class="ht-trend-head">🌐 网络热议话题 <span class="ht-trend-count">${Array.isArray(a.topics) ? a.topics.length : 0} 个</span>${cachedTag}</div>`;
      if (a.content) html += `<div class="ht-trend-summary">${this.escapeHtml(a.content)}</div>`;
      if (Array.isArray(a.topics) && a.topics.length) {
        html += '<div class="ht-topic-list">';
        a.topics.forEach(t => {
          const sentCls = { '利好': 'pos', '利空': 'neg', '中性': 'neu', '未知': 'unk' }[t.sentiment] || 'unk';
          html += `<div class="ht-topic-item">
            <div class="ht-topic-head">
              <span class="ht-topic-kw">${this.escapeHtml(t.keyword || '')}</span>
              <span class="ht-topic-heat heat-${t.heat}">${t.heat}热度</span>
              <span class="ht-topic-sent ${sentCls}">${t.sentiment}</span>
            </div>
            ${t.desc ? `<div class="ht-topic-desc">${this.escapeHtml(t.desc)}</div>` : ''}
          </div>`;
        });
        html += '</div>';
      }
      if (src) html += `<div class="ht-pc-sources">${src}</div>`;
      html += `</div>`;
    }

    // 20260923h：投资者问答子卡（沪市→上证e互动 / 深市→巨潮互动易，与「个股近期热点」同一数据源）
    // 无问答/获取失败时如实标注原因，不静默隐藏（诚实降级）
    const irm = a.irmQa;
    if (irm) {
      if (irm.ok && Array.isArray(irm.posts) && irm.posts.length) {
        const shownAnswered = irm.posts.filter(p => p.answered).length;
        const total = Number(irm.count) || irm.posts.length;
        const cntTxt = `${irm.posts.length} 条问答` +
          (shownAnswered ? `，其中 ${shownAnswered} 条已回复` : '（暂未获回复）') +
          (total > irm.posts.length ? `（平台近期共 ${total} 条）` : '') +
          (irm.unansweredList ? '·均为未回复提问' : '');
        const srcTag = irm.source ? `<span class="ht-irm-src">${this.escapeHtml(irm.source)}</span>` : '';
        html += `<div class="ht-irm"><div class="ht-irm-head">💬 投资者问答 ${srcTag}<span class="ht-irm-count">${cntTxt}</span></div><div class="ht-irm-list">`;
        irm.posts.forEach(p => {
          const time = p.askTime ? `<span class="ht-irm-time">${this.escapeHtml(p.askTime)}</span>` : '';
          html += `<div class="ht-irm-item">
            <div class="ht-irm-q"><span class="ht-irm-q-tag">问</span>${this.escapeHtml(p.question || '')}${time}</div>
            ${p.answer
              ? `<div class="ht-irm-a"><span class="ht-irm-a-tag">答</span>${this.escapeHtml(p.answer)}</div>`
              : `<div class="ht-irm-a ht-irm-a-none"><span class="ht-irm-a-tag">答</span>公司暂未回复</div>`}
          </div>`;
        });
        html += `</div></div>`;
      } else if (irm.note) {
        const srcTag = irm.source ? `<span class="ht-irm-src">${this.escapeHtml(irm.source)}</span>` : '';
        html += `<div class="ht-irm"><div class="ht-irm-head">💬 投资者问答 ${srcTag}</div>`
          + `<div class="ht-irm-note">${this.escapeHtml(irm.note)}</div></div>`;
      }
    }

    analysisEl.innerHTML = html;
  },

  async refreshHotTopics() {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    const name = this.currentData?.name || '';
    const empty = document.getElementById('hotTopicsEmpty');
    if (empty) { empty.style.display = ''; empty.textContent = '正在重新联网分析…'; }
    try {
      const resp = await fetch(`/api/hot-topics/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name || '')}&refresh=1`);
      const data = await resp.json();
      if (this.hotTopicsSymbol !== symbol) return; // 已切换股票，丢弃
      this.renderHotTopics(data);
    } catch (e) {
      if (this.hotTopicsSymbol !== symbol) return;
      const empty2 = document.getElementById('hotTopicsEmpty');
      if (empty2) { empty2.style.display = ''; empty2.textContent = '重新分析失败'; }
    }
  },

  // 打开个股页时自动读取并渲染已存的 AI 联网补全（不联网）
  async loadAICache() {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    const body = document.getElementById('aiAugmentBody');
    if (!body) return;
    // 切换股票后若已被其他逻辑覆盖，放弃本次异步结果
    try {
      const resp = await fetch(`/api/ai/augment/${encodeURIComponent(symbol)}`);
      const data = await resp.json();
      if (this.currentSymbol !== symbol) return; // 已切换到别的股票
      if (data.success && data.cached && data.content) {
        this.renderAIAugment(data);
        // [第73条] 过期=黄条（内容保留）；重算由用户点「一键补全」，这里绝不自动联网
        const note = this._freshnessNoteHtml(data);
        if (note) body.insertAdjacentHTML('afterbegin', note);
      } else {
        // 无缓存：保持提示态
        body.innerHTML = '<div class="ai-empty">点击上方「一键补全」，让 AI 联网搜索 <b>' + this.escapeHtml(symbol) + '</b> 的近期资料（搜索一次后将长期留存，不再重复联网）。</div>';
      }
    } catch {
      body.innerHTML = '<div class="ai-empty">点击上方「一键补全」，让 AI 联网搜索 <b>' + this.escapeHtml(symbol) + '</b> 的近期资料。</div>';
    }
  },

  // 仅更新头部「价格 / 涨跌幅 / 行情日期+时间」——打开页面时渲染与 60s 实时刷新共用同一段逻辑，
  // 保证头部价格口径单点，不会出现「渲染」与「刷新」两套格式。
  applyLiveQuote(quote, market) {
    if (!quote) return;
    const priceEl = document.getElementById('stockPrice');
    const changeEl = document.getElementById('stockChange');
    const dateEl = document.getElementById('stockDate');

    if (priceEl) priceEl.textContent = quote.price ? (market === 'US' ? '$' : market === 'HK' ? 'HK$' : '¥') + Storage.formatNumber(quote.price) : '--';

    if (changeEl && quote.changePct !== undefined) {
      const isUp = quote.change >= 0;
      changeEl.textContent = `${isUp ? '+' : ''}${Storage.formatNumber(quote.change)} (${Storage.formatPercent(quote.changePct)})`;
      changeEl.className = 'stock-change ' + (isUp ? 'up' : 'down') + this.boldClass(quote.changePct);
      if (priceEl) priceEl.style.color = isUp ? 'var(--red)' : 'var(--green)';
    }

    // 标注行情日期/时间，方便了解这是哪一刻的股价
    // 20261016b（审计 S6）：服务端未返回可解析日期时 date 为本机日期，旧版静默展示易被误读为真实交易日，此处如实标注。
    if (dateEl) {
      const d = quote.date || '';
      dateEl.textContent = d ? (quote.time ? `${d} ${quote.time}` : d) : '—';
      if (d && quote.dateFallback === true) {
        dateEl.textContent += ' ⚠️ 日期解析失败，显示为本机日期';
        dateEl.title = '行情接口未返回可解析的交易日，此处显示的是本机系统日期，非真实交易日';
      }
    }

    // 20261101n（用户两张截图指令）：换手率/成交额从页首固定指标条移入个股标题卡信息行，
    // 与行情日期/财务报告期同行展示；applyLiveQuote 为打开页面渲染与 60s 实时刷新的共用单点，
    // 两值随行情同步更新。US/HK 口径同源（quote.turnover/quote.amount，缺失时整段隐藏）。
    const turnEl = document.getElementById('stockTurnover');
    const amtEl = document.getElementById('stockAmount');
    if (turnEl) {
      if (quote.turnover) {
        turnEl.textContent = Storage.formatNumber(quote.turnover) + '%';
        turnEl.style.display = '';
      } else {
        turnEl.style.display = 'none';
      }
    }
    // 20261106d（用户截图指令）：换手率之后补「量比」。数据源 = 腾讯行情原生字段 quote.volumeRatio
    // （当日成交量 ÷ 前5日均量，基准不含当日），与量能引擎 volumeState.ratio5 同源
    // （ratio5Basis='tencent_quote' 时数值一致）。盘中为半天累计量、收盘后定论；
    // 字段缺失或非正数时整段隐藏，不用均值反推、不编造。
    const vrEl = document.getElementById('stockVolRatio');
    if (vrEl) {
      if (typeof quote.volumeRatio === 'number' && isFinite(quote.volumeRatio) && quote.volumeRatio > 0) {
        vrEl.textContent = quote.volumeRatio.toFixed(2);
        vrEl.title = `量比 = 当日成交量 ÷ 前5日均量（基准不含当日）= ${quote.volumeRatio.toFixed(2)}；小于1为缩量、大于1为放量。腾讯行情口径，盘中为半天累计量、收盘后定论；与量能引擎 volumeState.ratio5 同源（20261106l 起「5日量能比」卡退役，本 banner 为 ÷5 口径唯一展示处）`;
        vrEl.style.display = '';
      } else {
        vrEl.style.display = 'none';
      }
    }
    if (amtEl) {
      if (quote.amount) {
        amtEl.textContent = Storage.formatNumber(quote.amount);
        amtEl.style.display = '';
      } else {
        amtEl.style.display = 'none';
      }
    }
  },

  renderStockHeader(data) {
    const { quote, name, symbol, market } = data;

    document.getElementById('stockName').textContent = name;
    document.getElementById('stockCode').textContent = symbol;
    document.getElementById('stockMarket').textContent = this.marketLabel(market);

    if (quote) {
      this.applyLiveQuote(quote, market);

      // 标注财务数据报告期：PE/PB 等所用的每股收益、每股净资产来自该报告期
      const finEl = document.getElementById('stockFinDate');
      if (finEl) {
        const rep = quote.fundamentals?.reportDate;
        const repPeriod = quote.fundamentals?.reportPeriod;
        if (rep) {
          finEl.textContent = repPeriod || rep;
          finEl.title = 'PB 所用每股净资产来自该报告期（MRQ）；PE(TTM)/PS(TTM)/ROE(TTM) 为滚动12个月口径，随行情更新，不绑定财报期';
        } else {
          finEl.textContent = '';
          finEl.removeAttribute('title');
        }
      }
    }

    // [任务卡 #064] 横幅状态标签：只切换 .active 并写入一个标签，不动评分/信号/权重/交易判断。
    // 换股时 data.valueTrap 变化会重建标签；未命中则清空并移除 .active，横幅回到 #063 空态。
    this.renderValueTrapLabel(data.valueTrap);
  },

  renderValueTrapLabel(vt) {
    const el = document.getElementById('stockStatusTags');
    if (!el) return;
    const spec = valueTrapLabelSpec(vt);
    if (!spec.active) {
      el.classList.remove('active');
      el.textContent = '';
      el.removeAttribute('title');
      return;
    }
    el.classList.add('active');
    // 标签本体承载两态样式；gap 提示以 ℹ 图标 + tooltip 呈现，不额外撑高横幅。
    el.innerHTML = '';
    const tag = document.createElement('span');
    tag.className = 'value-trap-tag ' + spec.cls;
    tag.textContent = spec.text;
    tag.title = spec.title;
    tag.setAttribute('role', 'status');
    el.appendChild(tag);
    el.removeAttribute('title');
  },

  marketLabel(market) {
    const labels = { CN: 'A股', HK: '港股', US: '美股' };
    return labels[market] || market || '';
  },

  // 20261104b：增长口径切换按钮文案（'sq'=单季优先 / 'cum'=累计；未知值按单季显示）
  setGrowthCaliberBtn(caliber) {
    const btn = document.getElementById('growthCaliberBtn');
    if (btn) btn.textContent = caliber === 'cum' ? '口径：累计' : '口径：单季';
  },

  renderKeyMetrics(data) {
    const { quote } = data;
    const container = document.getElementById('keyMetrics');
    const metrics = [];
    const f = quote?.fundamentals || {};
    // ★ 20261015e：顶栏 PE/PB/PS/ROE 与「基本面·关键财务指标」联动——
    //   数值优先取 fundamental.metrics（基本面左卡同一权威口径，杜绝两处分裂）；
    //   着色复用 evaluateSignals 的利好/利空信号：利好=红、利空=绿（与左卡 sig-bull/sig-bear 同一判定），
    //   判定依据追加进 title，鼠标悬停可见。
    const fm = (data.fundamental && !data.fundamental.error && data.fundamental.metrics) || {};
    const sigMap = {};
    (data.signals?.signals || []).forEach(s => { sigMap[s.key] = s; });
    // ★ 20261103d：五维多数决统一判定（用户指令）——右卡「指标分析」judgment 已按多数决覆盖，
    //   顶栏 tiles 与左卡徽标/右卡三处消费同一 judgment（单一数据源，杜绝「五维利空 vs 总体利好」打架）。
    (data.metricAnalysis?.metrics || []).forEach(mm => { if (mm && mm.key && mm.judgment) sigMap[mm.key] = mm.judgment; });
    const sigColor = (key) => {
      const s = sigMap[key];
      if (!s) return '';
      return s.signal === 'bull' ? 'red' : s.signal === 'bear' ? 'green' : '';
    };
    const sigNote = (key) => {
      const s = sigMap[key];
      if (!s || !s.reason) return '';
      const tag = s.signal === 'bull' ? '利好' : s.signal === 'bear' ? '利空' : '中性';
      return ` · 信号判定（${tag}）：${String(s.reason).replace(/"/g, '&quot;')}`;
    };
    const repDate = f.reportDate;
    const repPeriod = f.reportPeriod;
    const finLabel = repPeriod || repDate || '';
    const priceDate = quote?.date || '—';
    const priceTime = quote?.time || '';
    const priceDateTime = priceDate + (priceTime ? ` ${priceTime}` : '');

    if (quote) {
      // Real-time quote metrics (跟随行情每日更新)
      const priceSrc = '腾讯行情';
      const prevClose = quote.prevClose || 0;
      const quoteColor = (v) => v > prevClose ? 'red' : (v < prevClose ? 'green' : '');
      const quoteSub = `行情 ${priceDateTime}`;
      if (quote.high) metrics.push({ label: '最高', value: Storage.formatNumber(quote.high), source: priceSrc, sub: quoteSub, valueColor: quoteColor(quote.high), title: `当日最高价 · 来源：${priceSrc} · ${quoteSub}` });
      if (quote.low) metrics.push({ label: '最低', value: Storage.formatNumber(quote.low), source: priceSrc, sub: quoteSub, valueColor: quoteColor(quote.low), title: `当日最低价 · 来源：${priceSrc} · ${quoteSub}` });
      if (quote.open) metrics.push({ label: '开盘', value: Storage.formatNumber(quote.open), source: priceSrc, sub: quoteSub, valueColor: quoteColor(quote.open), title: `当日开盘价 · 来源：${priceSrc} · ${quoteSub}` });
      if (quote.prevClose) metrics.push({ label: '昨收', value: Storage.formatNumber(quote.prevClose), source: priceSrc, sub: quoteSub, title: `昨日收盘价 · 来源：${priceSrc} · ${quoteSub}` });
      // 20261101n（用户两张截图指令）：「换手率」「成交额」tile 从本指标条删除，
      // 数据移至个股标题卡信息行（#stockTurnover/#stockAmount，applyLiveQuote 同点刷新）。
      if (quote.totalValue) metrics.push({ label: '总市值', value: Storage.formatNumber(quote.totalValue) + (this.currentData?.market === 'US' ? '亿美元' : '亿'), source: priceSrc, sub: quoteSub, title: `总市值 · 来源：${priceSrc} · ${quoteSub}` });

      // Valuation / fundamental metrics (with type, source and report period)
      // ★ 20261015e：数值优先 fundamental.metrics（与基本面「关键财务指标」同源同值），
      //   并按 signals 信号着色：利好=红(red)、利空=绿(green)、中性=默认白色。
      const peVal = fm.pe || f.pe || quote.pe;
      if (peVal) metrics.push({
        label: '市盈率(TTM)',
        value: Storage.formatNumber(peVal),
        source: f.peSource || '行情数据',
        sub: `股价 ${priceDate} · TTM 随行情更新`,
        valueColor: sigColor('pe'),
        title: `PE(TTM) = 总市值 ÷ 近12个月归母净利（滚动12个月，随行情每日更新，不绑定某一财报期） · 来源：${f.peSource || '行情数据'}${sigNote('pe')}`
      });
      const pbVal = fm.pb || f.pb || quote.pb;
      if (pbVal) metrics.push({
        label: '市净率(PB)',
        value: Storage.formatNumber(pbVal),
        source: f.pbSource || '行情数据',
        sub: finLabel ? `股价 ${priceDate} · 财报 ${finLabel}` : `股价 ${priceDate}`,
        valueColor: sigColor('pb'),
        title: finLabel ? `PB = 股价(${priceDate}) ÷ 每股净资产(财报 ${finLabel}) · 来源：${f.pbSource || '行情数据'}${sigNote('pb')}` : '市净率 PB'
      });
      const psVal = fm.ps || f.ps;
      if (psVal) {
        // 20260909j 审计：PS 主口径为东财 PS_TTM（真 TTM）；本地兜底（总市值÷最新一期营收）为单期口径，须分开标注避免假 TTM
        const psIsTtm = f.psSource && String(f.psSource).indexOf('PS_TTM') >= 0;
        metrics.push({
          label: psIsTtm ? '市销率(PS·TTM)' : '市销率(PS)',
          value: Storage.formatNumber(psVal),
          source: f.psSource || '本地计算',
          sub: psIsTtm
            ? `总市值(行情 ${priceDate}) ÷ 近12个月营收`
            : (finLabel ? `总市值(行情 ${priceDate}) ÷ 营收(财报 ${finLabel}，单期)` : `总市值(行情 ${priceDate}) ÷ 营收`),
          valueColor: sigColor('ps'),
          title: (psIsTtm
            ? `PS(TTM) = 总市值(行情 ${priceDate}) ÷ 近12个月营业收入（滚动12个月，随行情更新） · 来源：${f.psSource || '本地计算'}`
            : `PS = 总市值(行情 ${priceDate}) ÷ 最新一期营业收入(财报 ${finLabel}，单期口径非TTM) · 来源：${f.psSource || '本地计算'}`) + sigNote('ps')
        });
      }
      // ROE：优先 TTM（与基本面左卡 metrics.roe 同口径），回退最新披露期值
      const roeVal = f.roeTtm != null ? f.roeTtm : (typeof fm.roe === 'number' ? fm.roe : f.roe);
      if (roeVal != null) metrics.push({
        label: '净资产收益率(ROE)',
        value: Storage.formatNumber(roeVal) + '%',
        source: f.roeSource || '财报数据',
        sub: f.roeTtm != null ? `TTM（截至 ${priceDate}）` : (finLabel ? `财报 ${finLabel}` : ''),
        valueColor: sigColor('roe'),
        title: (f.roeTtm != null
          ? `ROE(TTM) = 近12个月归母净利 ÷ 期末归母净资产（滚动12个月，与关键财务指标页/深度分析同源） · 来源：${f.roeSource || '财报数据'}`
          : `ROE = 归母净利润 ÷ 净资产(财报 ${finLabel}) · 来源：${f.roeSource || '财报数据'}`) + sigNote('roe')
      });
    }

    container.innerHTML = metrics.map(m => `
      <div class="metric-item"${m.title ? ` title="${m.title}"` : ''}>
        <div class="metric-label">${m.label}</div>
        <div class="metric-value ${m.valueColor || ''}">${m.value}</div>
        ${m.sub ? `<div class="metric-sub">${m.sub}</div>` : ''}
        ${m.source ? `<div class="metric-source">来源：${m.source}</div>` : ''}
      </div>
    `).join('');
  },

  renderScores(data) {
    // Technical score
    const techScore = data.technical?.techScore || '--';
    const techEl = document.getElementById('techScore');
    techEl.textContent = techScore;
    techEl.className = 'score-value ' + this.scoreClass(techScore, 'tech');
    document.getElementById('techScoreDetail').textContent = data.technical?.signals?.trend || '';

    // Fundamental score
    const fundScore = data.fundamental?.overall || '--';
    const fundEl = document.getElementById('fundScore');
    fundEl.textContent = fundScore + (data.fundamental?.score ? ` (${data.fundamental.score}/100)` : '');
    fundEl.className = 'score-value ' + this.scoreClass(fundScore, 'fund');
    document.getElementById('fundScoreDetail').textContent = data.fundamental?.rating || '';

    // Capital activity score：资金量能加载前显示占位，加载后由 loadCapitalFlow 更新
    const capEl = document.getElementById('capitalScore');
    capEl.textContent = '--';
    capEl.className = 'score-value neutral';
    document.getElementById('capitalScoreDetail').textContent = '资金量能加载后更新';

    // 保存可追溯数据，供"查看计算"面板使用（issue7）
    this.scoreTraceData = {
      technical: {
        techScore,
        trendScore: data.technical?.trendScore,
        signals: data.technical?.signals,
      },
      fundamental: data.fundamental,
      capital: null,
    };
  },

  // 根据资金量能数据计算并渲染资金热度评分
  renderCapitalScore(data) {
    const result = typeof CapitalCharts !== 'undefined' ? CapitalCharts.calculateScore(data) : null;
    const capEl = document.getElementById('capitalScore');
    const capDetail = document.getElementById('capitalScoreDetail');
    if (!capEl || !result) return;

    capEl.textContent = result.score;
    capEl.className = 'score-value ' + result.className;
    if (capDetail) capDetail.textContent = result.grade;

    if (this.scoreTraceData) {
      this.scoreTraceData.capital = result;
    } else {
      this.scoreTraceData = { capital: result };
    }
  },

  // 20261017f：量能分析引擎渲染（lib/volumeEngine.js，spec 十三步链路 + 7.4/7.5/11.2-11.4 归集）。
  // 口径约束：红涨绿跌；仅客观分析标签（后端已做禁交易指令扫描，此处转义防注入）；
  // 数据不足/样本不足如实展示，不伪造；引擎失败不影响其他资金量能维度。
  // 20261017f 新增：三个强制归集总结卡片（位置量价/常见矛盾信号/量比实战口诀），
  // 无论是否命中逐条完整输出，未命中=灰、数据不足=琥珀、命中按多空语义配色。
  // [第66条 20261214c] 资金量能页「整页总结」：物理两阶段（逐卡解读 → 整合），前端只搬原料、不判方向。
  // 位置按用户拍板 B：结论横幅（绿框）里那句「资金面中性偏空」换成整页总结正文。
  _collectCapitalCards(data) {
    const parts = (typeof CapitalCharts !== 'undefined' && typeof CapitalCharts.buildConclusionParts === 'function')
      ? CapitalCharts.buildConclusionParts(data) : null;
    const v = (parts && parts.verdict) || {};
    const items = Array.isArray(v.digestItems) ? v.digestItems : [];
    const ts = v.threeStage || {};
    const dg = v.digest || {};
    const cards = items.map(it => ({
      label: it.label,
      raw: it.raw,
      weight: it.weight,
      points: it.points,
      display: it.display,
      counted: it.counted !== false,
      missing: !!it.missing,
      note: it.note || '',
    }));
    const context = {
      symbol: data && data.symbol,
      name: data && data.name,
      label: v.label || '',
      finalRank: v.finalRank,
      scoreRank: v.scoreRank,
      rankDropped: v.rankDropped,
      netRate: dg.netRate,
      avail: dg.avail,
      evidence: ts.evidence ? `净率 ${ts.evidence.netRate}（可计 ${ts.evidence.avail}/15 分权重）→ 计分档 ${ts.evidence.scoreRank}` : '',
      constraint: ts.constraint ? `命中「${(ts.constraint.hitLabels || []).join('、') || '无'}」→ 折损 ${ts.constraint.loss}` : '',
      stageConclusion: ts.conclusion ? `结论档 ${ts.conclusion.finalRank}` : '',
      vetoHits: Array.isArray(v.veto) ? v.veto.filter(x => x && x.hit).map(x => x.label) : [],
      gateNote: v.gateNote || '',
      flowSourceLabel: v.flowSourceLabel || '',
      extraNotes: [],
    };
    return { cards, context };
  },

  _paintCapitalConclusionBlock() {
    const block = document.getElementById('capConclusionBlock');
    const parts = this._capitalConclusionParts;
    if (!block || !parts) return;
    const esc = (s) => this._veEsc(s);
    block.innerHTML = this.renderCapitalConclusionHtml(parts, this._capitalConclusionIsEstimated, esc, this._capitalSummaryState);
    this._paintCapitalSummaryFreshness(block);
  },

  /**
   * [第73条] 「数据时效」提示条（黄条 + 角标），全工作台 AI 只读卡共用。
   *   入参 j = 后端三态契约返回体：{success, unavailable, expired, reason, freshness:{asOf,ageDays}}。
   *   返回 HTML 字符串；'' = 不需要提示。
   * 【契约红线】本函数只产 HTML，内部不含任何 fetch / 自动生成——
   *   过期后要不要重算，只能由用户点按钮决定（这一条是第 73 条防复发的核心）。
   */
  _freshnessNoteHtml(j, opts) {
    const o = opts || {};
    if (!j) return '';
    const f = j.freshness || null;
    const asOf = (f && f.asOf) ? String(f.asOf).slice(0, 16).replace('T', ' ') : '';
    const asOfDay = asOf ? asOf.slice(0, 10) : '';
    if (j.unavailable) {
      return `<div class="ai-fresh-note ai-fresh-note-empty" style="margin:6px 0;padding:6px 10px;border-left:3px solid var(--text-tertiary);background:rgba(127,127,127,.08);font-size:12px;color:var(--text-secondary);border-radius:4px;line-height:1.6;">ℹ️ 暂无可用内容${o.emptyHint ? '：' + this.escapeHtml(o.emptyHint) : ''}${o.actionHtml || ''}</div>`;
    }
    if (!j.expired) {
      return asOfDay
        ? `<span class="ai-fresh-badge" style="font-size:11px;color:var(--text-tertiary);" title="生成于 ${this.escapeHtml(asOf)}">数据截至 ${this.escapeHtml(asOfDay)}</span>`
        : '';
    }
    const REASON_TEXT = {
      'cross-natural-day': '已跨自然日，不是今天的结论',
      'cross-trading-day': '已跨交易日',
      'input-changed': '卡片输入已变化，与这条结论对不上',
      'hash-mismatch': '输入指纹不符',
      'version-mismatch': '生成口径已升级',
      'no-date': '没有生成时间，按过期处理',
    };
    const why = REASON_TEXT[String(j.reason || '')] || '已过期';
    return `<div class="ai-fresh-note" style="margin:6px 0;padding:6px 10px;border-left:3px solid #d9a13b;background:rgba(217,161,59,.10);font-size:12px;color:var(--text-secondary);border-radius:4px;line-height:1.6;">⚠️ 旧结论保留：生成于 <b>${this.escapeHtml(asOf || '未知时间')}</b>（${this.escapeHtml(why)}），仅供参考；<b>不会自动重新生成</b>。${o.actionHtml || ''}</div>`;
  },

  /**
   * [第73条] 资金量能总结的时效提示：过期=黄条+角标+「重新生成」；无内容=灰条+「生成」。
   *   提示条插在 capConclusionBlock 之前（既有安全位置，不挤 .ve-verdict 的 flex 容器——第 13 条实测教训）。
   */
  _paintCapitalSummaryFreshness(block) {
    const NOTE_ID = 'capSummaryFreshNote';
    const prev = document.getElementById(NOTE_ID);
    if (prev) prev.remove();
    const st = this._capitalSummaryState;
    if (!block || !st) return;
    let html = '';
    if (st.status === 'ok' && st.expired) {
      html = this._freshnessNoteHtml(
        { expired: true, reason: st.reason, freshness: st.freshness },
        { actionHtml: '<button type="button" class="ai-trigger-btn" id="capSummaryRegenBtn" style="margin-left:8px;">重新生成</button>' }
      );
    } else if (st.status === 'empty') {
      html = this._freshnessNoteHtml(
        { unavailable: true },
        {
          emptyHint: '这份总结还没生成过（打开页面不消耗额度，点按钮才生成）',
          actionHtml: '<button type="button" class="ai-trigger-btn" id="capSummaryRegenBtn" style="margin-left:8px;">生成整页总结</button>',
        }
      );
    }
    if (!html) return;
    block.insertAdjacentHTML('beforebegin', html.replace('<div class="ai-fresh-note', '<div id="' + NOTE_ID + '" class="ai-fresh-note'));
    const btn = document.getElementById('capSummaryRegenBtn');
    if (btn) btn.onclick = () => this._triggerCapitalCardSummary();
  },

  async loadCapitalCardSummary(data) {
    const symbol = (data && data.symbol) ? String(data.symbol) : '';
    if (!symbol) return;
    if (this._capitalSummarySymbol !== symbol) {
      this._capitalSummarySymbol = symbol;
      this._capitalSummaryState = null;
      this._capitalSummaryInFlight = false;
    }
    // [第73条] 早退收紧：只有「新鲜且已渲染」才早退；过期态允许重判，但本函数只读不生成。
    if (this._capitalSummaryState && this._capitalSummaryState.status === 'ok' && !this._capitalSummaryState.expired) return;
    if (this._capitalSummaryInFlight) return;

    const packed = this._collectCapitalCards(data);
    if (!packed.cards.length) return;

    // ① 先读缓存：打开页面不耗额度
    try {
      const r = await fetch('/api/ai/capital-card-summary/' + encodeURIComponent(symbol));
      const j = await r.json();
      if (this._capitalSummarySymbol !== symbol) return;
      if (j && j.success && j.overall) {
        this._capitalSummaryState = {
          status: 'ok', overall: j.overall, cards: j.cards || [], cached: true,
          expired: j.expired === true,
          reason: j.reason || '',
          freshness: j.freshness || null,
        };
        this._paintCapitalConclusionBlock();
        return;   // ←【第73条 契约红线】过期也在此返回，绝不落到生成分支
      }
    } catch (e) {
      console.warn('[资金量能总结] 读缓存失败：', e && e.message);
    }

    // ② 无内容：只给「尚未生成 + 按钮」，不自动 POST。
    //   [第73条 契约红线] 原实现在这里直接 POST（旧 :2955 自动生成链），是「打开页面就烧额度」的根源，已移除。
    if (this._capitalSummarySymbol !== symbol) return;
    this._capitalSummaryState = { status: 'empty' };
    this._paintCapitalConclusionBlock();
  },

  /**
   * [第73条] 资金量能总结的唯一生成入口——只由用户点按钮调用。
   *   原 loadCapitalCardSummary 里「无缓存即自动 POST」的链已搬到这里，且不再有任何自动调用点。
   *   位置放在读缓存函数之后：文件里「先读缓存、后生成」的静态顺序保持，既有 S7 守卫原样通过。
   */
  async _triggerCapitalCardSummary() {
    const symbol = this.currentSymbol;
    if (!symbol || this._capitalSummaryInFlight) return;
    const packed = this._collectCapitalCards(this.currentData || {});
    if (!packed.cards.length) return;
    if (this._capitalSummarySymbol !== symbol) this._capitalSummarySymbol = symbol;
    this._capitalSummaryState = { status: 'loading' };
    this._paintCapitalConclusionBlock();
    this._capitalSummaryInFlight = true;
    try {
      const r = await fetch('/api/ai/capital-card-summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, stockName: packed.context.name, cards: packed.cards, context: packed.context, force: true }),
      });
      const j = await r.json();
      if (this._capitalSummarySymbol !== symbol) return;
      if (j && j.success && j.overall) {
        this._capitalSummaryState = {
          status: 'ok', overall: j.overall, cards: j.cards || [], cached: !!j.cached,
          expired: false, reason: 'within-ttl',
          freshness: j.date ? { asOf: j.date } : null,
        };
      } else {
        this._capitalSummaryState = { status: 'fail', message: (j && (j.message || j.error)) || '总结生成失败' };
        console.warn('[资金量能总结] 生成失败：', this._capitalSummaryState.message);
      }
    } catch (e) {
      this._capitalSummaryState = { status: 'fail', message: e && e.message };
      console.warn('[资金量能总结] 生成异常：', e && e.message);
    } finally {
      this._capitalSummaryInFlight = false;
      this._paintCapitalConclusionBlock();
    }
  },

  renderVolumeEngine(data) {
    const el = document.getElementById('capVolumeEngine');
    if (!el) return;
    // [第3期 D1 返工] 后端数据不足分支现在会回 degraded/degradedReason；
    //   在量能分析卡上方渲染灰字原因（验收实测此前空）。
    if (data && data.degraded) {
      const reason = data.degradedReason || data.note || '数据降级';
      const hint = `<div class="conclusion-meta" style="color:var(--text-tertiary);padding:2px 0 6px;font-size:12px;">ℹ️ ${this.escapeHtml(reason)}</div>`;
      el.insertAdjacentHTML('beforebegin', hint);
    }
    const ve = data && data.volumeEngine;
    if (!ve) {
      el.innerHTML = '<p style="color:var(--text-secondary);text-align:center;padding:20px;">量能分析引擎暂不可用（数据源异常），不影响上方资金量能维度</p>';
      return;
    }
    if (ve.ok === false) {
      el.innerHTML = `<p style="color:var(--text-secondary);text-align:center;padding:20px;">${this._veEsc(ve.error || '量能分析数据不足')}</p>`;
      return;
    }
    const esc = (s) => this._veEsc(s);
    const num = (v, d = 2) => (typeof v === 'number' && isFinite(v) ? v.toFixed(d) : '--');
    // 20261106f：「20日涨跌日量能比」数值解读下拉面板。展开状态在静默轮询 innerHTML 全量重建前读取、
    // 重建后原样恢复，避免每 60s 刷新把用户点开的面板自动收起（20261104j 轮询渲染铁律同源）。
    // 规则与文案的单一真值源 = capitalCharts.js 的 VpRatioInterpret（同页先加载）。
    const interpretOpen = !!el.querySelector('.cm-interpret-panel[data-cm-interpret]:not([data-interpret-id]):not([hidden])');
    const interpretTrigger = VpRatioInterpret.buildTrigger(interpretOpen);
    // [任务卡 #022] 新增「20日均量比」卡（当日量 ÷ 前20日均量），独立配对解读面板。
    // 展开状态按 data-interpret-id 单独读取，避免与首卡面板互相串开合。
    const r20Open = !!el.querySelector('.cm-interpret-panel[data-interpret-id="r20"]:not([hidden])');
    const r20Trigger = VpRatioInterpret.buildTrigger(r20Open, 'r20');
    // [任务卡 #022][20261117f 修复] 此前误引用 renderVolumePrice 的局部变量 vp（本函数不存在），
    // 运行时抛 ReferenceError 导致整个「量能分析」模块渲染中断、正文空白（用户 17:06 截图报障）。
    // 正确取数：data.volumeIndicators.volumePrice.unified.ratio20 优先，回退 ratio20Series 末值。
    const vpVE = (data && data.volumeIndicators && data.volumeIndicators.volumePrice) || null;
    const veSeries20 = (data && data.volumeIndicators && data.volumeIndicators.series && Array.isArray(data.volumeIndicators.series.ratio20Series)) ? data.volumeIndicators.series.ratio20Series : [];
    const r20FromSeries = veSeries20.length ? veSeries20[veSeries20.length - 1] : null;
    const r20Val = (vpVE && vpVE.unified && typeof vpVE.unified.ratio20 === 'number') ? vpVE.unified.ratio20
      : (typeof r20FromSeries === 'number' ? r20FromSeries : null);
    const r20Panel = VpRatioInterpret.buildRatio20Panel(
      r20Val,
      (vpVE && typeof vpVE.dayChangePct === 'number') ? vpVE.dayChangePct : null,
      { open: r20Open, id: 'r20' }
    );

    // 量能指标行
    // 20261106l（用户裁决）：「5日量能比」卡退役——÷前5日均量口径由顶部 banner「量比」（腾讯行情直采）
    // 继续展示；volumeState.ratio5/level API 字段保留（引擎内部判据 + banner 同源），仅前端不再单独占格。
    const pos = ve.position || {};
    // 20261106e（用户裁决「换回60日卡」）：第 3 格恢复「60日量能确认」（历史决策留档）。
    // 20261106k（用户裁决）：「60日量能确认」卡整卡退役——60 日 confirm 口径的数据与引擎语义
    // （生死位五规则、四维度「量能状态」、capitalFlow 资金行为文案、风险标签）全部保留，
    // 仅前端展示层不再单独占格；口径在下方 135 格综合判定卡「口径说明」中披露。
    // 「5日量能比」新名与 20261106d 其余四项改动（日均资金/涨跌日着色/量比 banner）保持不变。
    // [20261024d] 括号内说明文字缩小一号（用户 2026-10-24 要求）：包 .cm-paren，样式见 style.css。
    // 关键支撑/压力的 kind 内可能自带嵌套括号（如「MA250（上翘）」），外层整体包 span 即可全部继承小字号。
    // 20261101j：四维度「资金行为 / 筹码转移」单一数组字面量（下方指标行与量价配合卡共用，
    // 守卫测试 test_pos_volume_matrix 依赖该字面量）。原「价格位置」tile 由本 tile 替换——
    // 位置信息与下方量价判定·第一步「位置定位」重复，不再单独占格。
    const dim = ve.dimensions || {};
    // 20261103f（用户截图指令）：资金行为/筹码转移按语义方向着色（tone 由引擎输出，bull=红/bear=绿）
    const toneCls = (t) => t === 'bull' ? ' ve-tone-bull' : t === 'bear' ? ' ve-tone-bear' : '';
    const dimTexts = [
      ['资金行为', dim.capitalBehavior], ['筹码转移', dim.chipTransfer],
    ];
    // 20261102c（历史布局决策；卡片名现为「5日量能比 / 60日量能确认」，20261106d+e）：
    // 「资金行为」定性长文本上移至指标行首位（span4），两枚量能卡下移至量价统计行，
    // 与 20 日三张数值卡并列——指标行=定性四维（资金行为/筹码转移/支撑/压力），量价行=量能数值五联。
    const metrics = [
      ['筹码转移', `<span class="cm-value-text${toneCls(dim.chipTransferTone)}">${esc(dimTexts[1][1] || '数据不足')}</span>`],
      ['关键支撑', pos.support && pos.support.price != null ? `${num(pos.support.price)}<span class="cm-paren">（${esc(pos.support.kind)}）</span>` : '--'],
      ['关键压力', pos.resistance && pos.resistance.price != null ? `${num(pos.resistance.price)}<span class="cm-paren">（${esc(pos.resistance.kind)}）</span>` : '--'],
    ];
    const metricsHtml = `<div class="cap-metric ve-span4"><span class="cm-label">资金行为</span><span class="cm-value-text${toneCls(dim.capitalBehaviorTone)}">${esc(dimTexts[0][1] || '数据不足')}</span></div>` + metrics.map(([k, v]) =>
      `<div class="cap-metric"><span class="cm-label">${esc(k)}</span><span class="cm-value">${v}</span></div>`).join('');

    // 20261024i：量价关系分析合并进本卡（原独立「量价关系分析」卡删除）。
    // 去重原则——「量比 / 量能热度」与上方「5日量能比」同源，不再重复展示。
    // 数据缺失时给出明确原因（不整卡空白），上方量能分析照常展示。
    // 20261101j（用户截图指令）：① 量价中间文字说明行（信号徽标 + 长描述）整行删除——
    // 描述与四维度「资金行为」卡同源重复；② 「今日涨跌」卡与页头涨跌幅重复 → 该卡位改放
    // 四维度「资金行为」（原独立小节删除，内容上移至此）；卡片行保持 4 张，布局对称不变。
    // 20261101k（用户截图指令）：量价配合区块标题删除（守卫禁此字面量，注释同理规避）——卡片行紧跟上方指标行，
    // 语义已由各卡 cm-label 自明，无需区块标题；降级说明同理去掉标题（说明文字自含语义）。
    const vi = data && data.volumeIndicators;
    const vp = vi && vi.volumePrice;
    // 20261102c：量能 tile 独立成变量——量价数据不足（vp 缺失）时仍保留 5日量能比，
    // 20 日三卡随量价数据缺失降级（数据诚实：量能引擎数据与 vp 无关，不静默消失）。
    // 20261106c：量能卡可见 .cm-sub 计算方法副行；完整口径放 title。
    // 20261106d：「量能档位」→「5日量能比」（命名直接暴露分母；主值纯比值 ×，定性档位以括号保留）。
    // 20261106e（历史）：第 3 格曾恢复「60日量能确认」；20261106k（用户裁决）该卡退役，
    // 60 日口径转为引擎内部判据（生死位规则/资金行为文案/风险标签），不再单独占格展示。
    // 20261106l（用户裁决）：「5日量能比」卡退役，四联改三联（ve-cols-3）。
    let vpHtml = '';
    if (vp) {
      const nc = typeof vp.netChangePct === 'number' ? vp.netChangePct : null;
      const ncCls = nc == null ? '' : (nc > 0 ? 'cap-pos' : nc < 0 ? 'cap-neg' : '');
      const ratioCls = typeof vp.ratio === 'number' ? (vp.ratio > 1 ? 'cap-pos' : 'cap-neg') : '';
      // 20261106d（用户截图指令）：涨天数 > 跌天数标红、反之标绿、持平/数据不足中性（全站红涨绿跌）。
      const daysCls = (typeof vp.upDays === 'number' && typeof vp.downDays === 'number')
        ? (vp.upDays > vp.downDays ? 'cap-pos' : vp.upDays < vp.downDays ? 'cap-neg' : '') : '';
      const vpDate = (vi.series && Array.isArray(vi.series.dates) && vi.series.dates.length)
        ? vi.series.dates[vi.series.dates.length - 1] : '';
      // 20261102c：量价统计行原五联等宽（ve-cols-5，与原指标行同构）；20261101r：10 列基准栅格沿用。
      // 20261106c（用户截图指令）：「20日涨跌日量能比」上移到第一张量能卡右边，其余卡顺次后移；
      // 20261106k（用户裁决）：「60日量能确认」卡退役，五联改四联（ve-cols-4）；
      // 20261106l（用户裁决）：「5日量能比」卡退役，四联改三联（ve-cols-3）。
      const vpRatioSub = '近20日涨日均量 ÷ 跌日均量';
      const vpRatioTip = `近20日上涨日平均成交量 ÷ 下跌日平均成交量 = ${vp.ratio != null ? vp.ratio : '--'}；≥1.15 视为量价健康（与「量价判定」⑤量价健康度同源）`;
      // 20261106f：触发器在卡片标签行内（不额外占高度），展开面板在数值行下方普通流跨整行，
      // 不用绝对定位浮层 → 不受 .main-content 滚动容器裁剪，也不破坏 ve-cols-3 三列等宽。
      const interpretPanel = VpRatioInterpret.buildPanel(vp, { open: interpretOpen });
      const vpRatioTile = `<div class="cap-metric cm-has-interpret"><span class="cm-label" title="近20日上涨日均量 ÷ 下跌日均量，衡量量价健康度（与「量价判定」⑤量价健康度同源）">20日涨跌日量能比${interpretTrigger}</span><span class="cm-value ${ratioCls}">${vp.ratio != null ? vp.ratio : '--'}<span class="cm-sub" title="${esc(vpRatioTip)}">${esc(vpRatioSub)}</span></span></div>`;
      // [任务卡 #022] 新卡「20日均量比」放最左；÷20 阈值着色（>1.3 放量红 / <0.8 缩量绿 / 区间中性）。
      const r20Val = (vp.unified && typeof vp.unified.ratio20 === 'number') ? vp.unified.ratio20 : null;
      const r20Cls = r20Val == null ? '' : (r20Val > 1.3 ? 'cap-pos' : r20Val < 0.8 ? 'cap-neg' : '');
      const r20Sub = '当日量 ÷ 前20日均量';
      const r20Tip = `当日成交量 ÷ 前20日均量（不含当日）= ${r20Val != null ? r20Val : '--'} 倍；放量 >1.3 / 平量 0.8~1.3 / 缩量 <0.8（与量价判定同源）`;
      const r20Tile = `<div class="cap-metric cm-has-interpret"><span class="cm-label" title="当日成交量 ÷ 前20日均量（不含当日），全站量价判定统一口径">20日均量比${r20Trigger}</span><span class="cm-value ${r20Cls}">${r20Val != null ? r20Val : '--'}<span class="cm-sub" title="${esc(r20Tip)}">${esc(r20Sub)}</span></span></div>`;
      vpHtml = `
      <div class="ve-tile-row ve-cols-4">
        ${r20Tile}
        ${vpRatioTile}
        <div class="cap-metric"><span class="cm-label" title="近20日上涨天数 / 下跌天数；涨天数多于跌天数标红，反之标绿（全站红涨绿跌）">20日涨跌日</span><span class="cm-value ${daysCls}">${vp.upDays != null ? vp.upDays : '--'}天/${vp.downDays != null ? vp.downDays : '--'}天</span></div>
        <div class="cap-metric"><span class="cm-label">20日净涨跌</span><span class="cm-value ${ncCls}">${nc == null ? '--' : (nc > 0 ? '+' : '') + nc + '%'}</span></div>
      </div>
      ${r20Panel}
      ${interpretPanel}
      <div class="cap-date-note">量价统计截止 ${esc(vpDate || '--')} · K线 · 本地计算｜口径说明：全量价判定已统一为 当日量 ÷ 20 日均量（与 135 格推演图同源）；本行「20日涨跌日量能比」= 近20日上涨日均量 ÷ 下跌日均量，为显式标注分母的原始指标卡（非量价判定结论），与 ÷20 统一口径分母不同，数值不应相等；「5日量能比」「60日量能确认」已退役——20261106n 起 60 日均量口径整体退役，全量价判定与文字分析统一使用 20 日量能比（当日量 ÷ 20 日均量），5 日均量原始值由顶部「量比」（腾讯行情直采）继续展示</div>`;
    } else {
      // 20261106l：5日量能比退役后降级分支无独立量能卡可保留，仅输出诚实降级说明（不渲染空行）
      vpHtml = `
      <div class="ve-src-notes"><div class="ve-gap-item">· 量价数据不足（可用日K不足 20 根或数据源暂不可用），不影响上方量能分析结论</div></div>`;
    }

    // 四维度客观描述 —— 20261101h 仅保留「资金行为」「筹码转移」两行；
    // 20261101j：独立小节整体删除，两行内容并入上方卡片（指标行「筹码转移」tile +
    // 量价配合行「资金行为」卡，共用 dimTexts 单一数组）。后端 dimensions 四键保留不动
    // （铁律第一条：仅展示层过滤，API 输出格式零变化）。

    // 20261106k（用户裁决）：「生死位规则（五大）」独立卡删除，五规则融合进 135 格综合判定模块——
    // 规则1-4（低位吸筹/高位派发/假突破量能不确认/放量破位）参考天量/地量「异常特例」特殊提醒样式，
    // 命中才显示、带方向色、不挂起主判（与 pj.special 的「综合判定挂起」语义区分）；
    // 规则5「分时无量拉升」作为特殊判定并入信号叠加层（与背离/极端量能/弱方向异动并列）。
    // 引擎 ve.rules 输出与评分链（_classify noBull/observeOnly/forceBear + riskTags）零改动，
    // API 输出格式不变（铁律第一条：仅前端展示层重排）。
    const rules = Array.isArray(ve.rules) ? ve.rules : [];
    const lifeDirTone = { bull: 've-bull', bear: 've-bear', 'bear-block': 've-block' };
    const lifeHits = rules.filter(r => r.matched && r.id !== 5);
    const lifeSpecialHtml = lifeHits.length
      ? `<div class="ve-posj-step ve-posj-anomaly"><span class="ve-posj-step-label">📍 生死位特殊提醒</span><div class="ve-posj-anomaly-list">${lifeHits.map(r =>
          `<div class="ve-posj-anomaly-item"><span class="ve-rule-badge ${lifeDirTone[r.direction] || ''}">${esc(r.name)}${r.partial ? ' · 初步触发' : ' · 命中'}</span><span class="ve-posj-pos-note">${esc(r.conclusion)}</span></div>`).join('')}</div></div>`
      : '';
    // 规则5 分时无量拉升 → 信号叠加层适配项：命中=触发（明细给结论）、未命中=未触发 chip
    const lifeAmpRule = rules.find(r => r.id === 5) || null;
    const lifeAmpSignal = lifeAmpRule
      ? { triggered: !!lifeAmpRule.matched, pending: false, type: lifeAmpRule.matched ? (lifeAmpRule.partial ? '初步触发' : '命中') : null, note: lifeAmpRule.conclusion || '', state: lifeAmpRule.matched ? null : '未触发' }
      : null;

    // 风险标签
    const riskHtml = (ve.riskTags && ve.riskTags.length)
      ? `<div class="ve-risk-row">${ve.riskTags.map(t => `<span class="ve-risk-tag">${esc(t)}</span>`).join('')}</div>` : '';

    // 20261106j：原「位置量价补充（7.4）/ 常见矛盾信号（11.3）/ 量比实战口诀（7.5）/ 预期量能规则」
    // 四张归集卡按用户裁决「引擎级彻底合并」删除——其判定逻辑已并入 135 格推演图（posModel135）
    // 与引擎评分/风险标签（_classify / riskTags / bullSupport 备注），同屏只保留唯一的量价判定模块。
    // 引擎仍计算 pv / contra / exp / ratio 对象供评分与风险标签复用，不再单独输出归集总结卡片。

    // 20261101d：位置感知量价判定主判（图片 24 格矩阵）—— 先定位置 → 量能×涨跌幅 → 判定
    const posHtml = (() => {
      // 20261105f：底层=量价判定模型合并版 v2；20261105f-b UI 重排（用户反馈「输出展示效果非常差」）——
      // ① 锚点参考从第一步行内移出（原右挤竖排块），统一放底部参考表；② 五步判定链从第二步行内移出为独立紧凑区；
      // ③ 信号叠加层未触发时压缩为单行 chips（长说明仅触发卡展开）；④ 三步骤行回归「label + 结果 + 一句话依据」。
      const pj = ve.posJudgment;
      if (!pj) return '';
      const mainCls = (d) => d === 'bull' ? 'bull' : d === 'bear' ? 'bear' : 'observe';
      const pos = pj.position || {};
      const vol = pj.volume || {};
      const pri = pj.price || {};
      const mode = pj.mode || null;
      const grayTxt = mode && mode.gray ? '（灰色地带）' : '';
      // 三步骤行：label + 结果 + 一句话依据（无内嵌子列表）
      const basisShort = (pos.basis || '').replace(/^锚点一（默认判定源）：/, '');
      const stateNote = mode ? (mode.note || '').replace(/^(ADX 未达趋势阈值（或方向不明），|ADX <20，)/, '') : '';
      const step3Note = vol.tier && pri.walk
        ? `<span class="ve-posj-combo-note" title="当日成交量 ÷ 前20日均量，用于 135 格量能归格；盘中为半天累计量，收盘后定论">当日 ${esc(pri.text || '?')}${vol.ratio20 != null ? ` · 当日量/20日均量 ${esc(vol.ratio20)}` : ''}</span>`
        : `<span class="ve-posj-combo-note">${esc(vol.basis || '')}｜涨跌幅 ${esc(pri.text || '数据不足')}</span>`;
      // 20261106c（用户截图指令）：紧跟第三步文案常驻高亮提醒——「当日成交量 ÷ 20日均量」是
      // 收盘后才成立的全日口径，盘中只有半天累计量，无法完成判定；收盘后以全日成交量定论。
      // 这句是口径属性说明（不随当前时间变化），故常驻展示，不引入盘中/收盘条件分支；
      // 与信号叠加层「极端量能·盘中停判」互补：那里说规则停判，这里说数值口径本身不成立。
      const step3CaliberWarn = `<span class="ve-posj-caliber-warn" title="当日成交量 ÷ 20日均量是收盘后才成立的全日口径；盘中数值为半天累计量，与全天量能阈值不可比">注意：「当日成交量 ÷ 20日均量」这个全日口径，盘中无法完成判定，收盘后以全日成交量定论</span>`;
      const stepHtml = `
        <div class="ve-posj-step"><span class="ve-posj-step-label">第一步 · 位置定位</span><span class="ve-posj-pos">${esc(pos.display || '数据不足')}</span><span class="ve-posj-pos-note">${esc(basisShort)}</span></div>
        <div class="ve-posj-step"><span class="ve-posj-step-label">第二步 · 运行状态</span><span class="ve-posj-combo">${mode ? esc((mode.key || '数据不足') + grayTxt) : '数据不足'}</span><span class="ve-posj-pos-note">${esc(stateNote)}</span></div>
        <div class="ve-posj-step"><span class="ve-posj-step-label">第三步 · 量能 × 涨跌幅</span><span class="ve-posj-combo">${vol.tier ? esc(vol.tier) + (vol.extreme ? `（${esc(vol.extreme)}）` : '') + ' + ' + (pri.walk ? esc(pri.walk) : '方向不明') : '量能数据不足'}</span>${step3Note}${step3CaliberWarn}</div>`;
      // 五步判定链：独立紧凑区（单列小字，每行「徽标 + 结论」，可审计）
      const chainHtml = mode && Array.isArray(mode.steps) && mode.steps.length
        ? `<div class="ve-posj-chain"><div class="ve-posj-chain-title">运行状态 · 五步判定链</div>${mode.steps.map(s =>
            `<div class="ve-posj-chain-item"><span class="ve-rule-badge ${s.hit ? '' : 've-miss'}">${esc(s.k)}</span><span class="ve-posj-chain-text">${esc(s.v)}</span></div>`).join('')}</div>`
        : '';
      // 信号叠加层：未触发压缩为单行 chips；任一触发时展开明细（触发卡带 note，未触发卡保持短句）
      const signals = pj.signals || {};
      // 20261106k：规则5「分时无量拉升」作为特殊判定并入信号叠加层（lifeAmp 适配项，数据源 ve.rules id=5）
      const sigGet = (k) => k === 'lifeAmp' ? lifeAmpSignal : signals[k];
      const trigCount = [signals.divergence, signals.extreme, signals.weak, lifeAmpSignal].filter(s => s && (s.triggered || s.pending)).length;
      const SIG_META = [['divergence', '背离'], ['extreme', '极端量能'], ['weak', '弱方向异动'], ['lifeAmp', '分时无量拉升']];
      const sigChip = (k, name) => {
        const it = sigGet(k);
        const t = !it ? '未触发' : (it.pending ? '盘中停判' : it.triggered ? (it.type || '触发') : (it.state === '不予采纳' ? '不予采纳' : '未触发'));
        const cls = it && (it.triggered || it.pending) ? 've-block' : '';
        return `<span class="ve-sig-chip"><span class="ve-rule-badge ${cls}">${esc(t)}</span>${esc(name)}</span>`;
      };
      const sigDetail = (k, name) => {
        const it = sigGet(k);
        if (!it || (!it.triggered && !it.pending)) return '';
        return `<div class="ve-posj-anomaly-item"><span class="ve-rule-badge ve-block">${esc(name)}${it.type ? ' · ' + esc(it.type) : ''}</span><span class="ve-posj-pos-note">${esc(it.note || '')}</span></div>`;
      };
      const resonanceHtml = signals.resonance ? `<div class="ve-posj-path">⚡ ${esc(signals.resonanceNote || '三卡共振，信号可靠性升级')}</div>` : '';
      const anomalyHtml = (pj.signals || pj.anomaly || lifeAmpSignal)
        ? `<div class="ve-posj-step ve-posj-anomaly"><span class="ve-posj-step-label">信号叠加层</span>${trigCount === 0
            ? `<span class="ve-sig-row">${sigChip('divergence', '背离')}${sigChip('extreme', '极端量能')}${sigChip('weak', '弱方向异动')}${sigChip('lifeAmp', '分时无量拉升')}</span>`
            : `<div class="ve-posj-anomaly-list">${sigDetail('divergence', '背离')}${sigDetail('extreme', '极端量能')}${sigDetail('weak', '弱方向异动')}${sigDetail('lifeAmp', '分时无量拉升')}</div>`}</div>${resonanceHtml}`
        : '';
      // 异常特例（命中则主判挂起）
      const specialHtml = pj.special
        ? `<div class="ve-posj-step ve-posj-anomaly"><span class="ve-posj-step-label">⚠️ 异常特例生效</span><div class="ve-posj-anomaly-list"><div class="ve-posj-anomaly-item"><span class="ve-rule-badge ve-block">${esc(pj.special.type)}</span><span class="ve-posj-pos-note">${esc(pj.special.note || '')}</span></div></div></div>`
        : '';
      // 主判横幅（每日唯一生效判定；特例挂起时由 summary 说明）
      const banner = pj.cell || null;
      const mainHtml = banner
        ? `<div class="ve-posj-main ${mainCls(banner.direction)}"><span class="ve-posj-dir">135 格综合判定 · ${esc(banner.dirText || '')}</span>${esc(banner.conclusion)}</div>`
        : `<div class="ve-note">${esc(pj.summary || '')}</div>`;
      const pathHtml = banner
        ? `<div class="ve-posj-path">生效路径：主轴 135 格归格 · ${esc(banner.key)}${banner.derived ? '（推导格）' : ''}——信号叠加层与异常特例今日${pj.special ? '有特例命中（综合判定已挂起）' : (signals.resonance ? '存在共振（可靠性升级）' : '均未改变综合判定')}</div>`
        : '';
      // 20261106i（用户裁决「只统一结论展示」）+ 20261106j（分母统一 ÷20）：同屏只保留一个「今日量价关系判定」结论，
      // 且全量价判定的分母已统一为 ÷20 日均量（与本卡 135 格推演图同源），故同屏结论不再互斥。
      // 20261106l：「5日量能比」「60日量能确认」均已退役，5 日均量口径由顶部「量比」继续展示。
      // 20261109c（用户裁决「工作台已统一 20 日量能比，不应出现其他标准」）：异常特例层已接入同一真值源，
      // 口径说明必须把覆盖范围写全，不能再只声明 135 格 / 今日量价关系 / 资金行为三处。
      const caliberHtml = `<div class="ve-posj-path">📐 口径说明：全量价判定（本卡 135 格综合判定 / 资金量能综合判断·今日量价关系判定 / 资金行为）已统一为 当日量 ÷ 20 日均量（与 135 格推演图同源：放量 >1.3 / 平量 0.8~1.3 / 缩量 <0.8），同屏结论不再互斥；「20日涨跌日量能比」（近20日涨日均量 ÷ 跌日均量）为显式标注分母的原始指标卡，仅作辅助参考，不承担量价判定结论；「5日量能比」「60日量能确认」已退役——20261106n 起 60 日均量口径整体退役，全量价判定与文字分析统一使用 20 日量能比（当日量 ÷ 20 日均量），5 日均量原始值由顶部「量比」（腾讯行情直采）继续展示。〔20261109c 覆盖补完〕异常特例层（生死位五规则）、11.3.1「该放量未放量」、口诀 4「连续低成交」、缩量止跌观察与资金卡回退分档，已全部接入唯一真值源 lib/volumeCaliber.js（放量 >1.3 / 平量 0.8~1.3 / 缩量 <0.8），引擎内不再存在 ×1.5 或「当日量必须超过前高量能」等第二套标准；前高对应量能改取「同价位带最近前高」并仅作展示参照、不参与判定。显式标注分母的原始指标（顶部量比、每日量比趋势图、20日涨跌日量能比、箱体放量穿越线）为 ÷前5日均量或独立口径，不承担量价判定结论，与 ÷20 统一口径分母不同，数值不应相等。</div>`;
      // 参考锚点表（唯一渲染处；仅参考提醒不参与判定）
      const refRows = (pos.refs || []).map(r =>
        `<tr><td>${esc(r.k)}</td><td><span class="ve-rule-badge ${r.available ? '' : 've-miss'}">${r.available ? '参考' : '未接入'}</span></td><td>${esc(r.v)}</td></tr>`).join('');
      const tableHtml = refRows
        ? `<table class="ve-posj-table"><thead><tr><th>参考锚点</th><th>状态</th><th>说明</th></tr></thead><tbody>${refRows}</tbody></table>
          <div class="ve-ten-fw">注：判定采用锚点一（250 日价格分位，默认判定源）；锚点二/三/四仅为参考提醒、不参与量价判定（完整判定标准见推演图页「量价判定模型（合并版）」）。本卡为当日唯一的 135 格综合判定；信号叠加层命中追加警示不覆盖综合判定；异常特例命中综合判定挂起。</div>`
        : `<div class="ve-ten-fw">${esc(pj.summary || '量价判定数据不足。')}</div>`;
      const basisHtml = pos.basis ? `<div class="ve-ten-fw">位置依据：${esc(pos.basis)}${pos.divergence ? `；${esc(pos.divergence)}` : ''}</div>` : '';
      return `<div class="ve-section-title">量价判定（先定位置 × 运行状态 × 量能 × 涨跌幅）</div>
        <div class="ve-posj">
          ${stepHtml}
          ${chainHtml}
          ${specialHtml}
          ${anomalyHtml}
          ${lifeSpecialHtml}
          ${mainHtml}
          ${pathHtml}
          ${caliberHtml}
          ${tableHtml}
          ${basisHtml}
        </div>`;
    })();

    // 20261101e：量价十口诀卡整卡移除（用户 2026-11-01 截图指令「图片里面的内容无需再展示」）。
    // 引擎层 tenRules 字段保留不动（铁律第一条：仅前端展示层移除，后端输出格式零变化）。

    // 20261101k：原顶部「量能信号」横幅（信号档 + 得分）整块删除，由「资金量能综合判断」
    // 上移替换——CapitalCharts.buildConclusionParts(data) 与旧卡同一数据源（data.volumeIndicators
    // / moneyFlow / marginTrading / conclusion），静默刷新 refreshCapitalFlowSilent 内随本函数
    // 一并同步更新；原 #capConclusion 独立卡已删除，避免同内容双份展示。
    // 20261101p（用户截图指令，uicraft 重排版）：原 8 行通栏纵向列表改为两级结构——
    // ① 多空结论提炼为语义着色的结论横幅（偏多红晕 / 偏空绿晕 / 中性灰底）+ 多空比分徽标；
    // ② 指标条目改网格（量价关系长文本通栏）。数据内容口径与重排版前完全一致。
    // 20261102b（用户截图指令「展示卡片杂乱无章、毫无设计美感和对称性」）：原固定 3 列网格
    // 在条目数非 3 的倍数时右侧留大块空白（如融资融券独占 1/3 行），且列缝与下方 5 列/10 列
    // 基准网格断裂 → 改「等分满行」：通栏项（量价关系）各自占整行，其余条目（短期/中期资金、
    // OBV/VR/MFI、融资融券，数量 2~6 动态）包进同一 flex 行等分等高，无论几项都满行对称；
    // 阅读顺序理顺为 标题 → 结论横幅 → 通栏摘要 → 等分明细行。
    const conclusion = (typeof CapitalCharts !== 'undefined' && typeof CapitalCharts.buildConclusionParts === 'function')
      ? CapitalCharts.buildConclusionParts(data) : null;
    // E2：只看根部 moneyFlow.source（不引入并行来源字段）；api/unknown 不加后缀。
    const isEstimated = !!(data && data.moneyFlow && data.moneyFlow.source === 'estimated');
    // [D2-a] 抽离为纯函数 renderCapitalConclusionHtml，行为测试 test_render_conclusion_parts.js 证明逐字相等。
    // [第66条 20261214c] 结论横幅支持「整页总结」三态：把本次渲染用的原料与状态挂在实例上，
    // 供 loadCapitalCardSummary 异步回填后局部重绘（不整卡重画，避免丢滚动位置与折叠状态）。
    this._capitalConclusionParts = conclusion;
    this._capitalConclusionIsEstimated = isEstimated;
    const summaryState = this._capitalSummaryState;
    let conclusionHtml = this.renderCapitalConclusionHtml(conclusion, isEstimated, esc, summaryState);

    // 20261023f：把「真·数据不足（影响置信度）」与「数据来源/口径说明（不影响结论）」分开。
    // 原实现把日K降级、当日bar覆写、量比直采、分时未收盘等来源说明全塞进红色「数据不足」框，
    // 用户看到满屏"数据不足"误以为数据缺失（2026-10-23 截图报障）。
    const allGaps = Array.isArray(ve.dataGaps) ? ve.dataGaps : [];
    const TRUE_GAP_RE = /数据不足|样本仅|不足 ?250|推算值|未包含今日|未包含最近交易日|窗口仅/;
    const trueGaps = allGaps.filter(g => TRUE_GAP_RE.test(g));
    const sourceNotes = allGaps.filter(g => !TRUE_GAP_RE.test(g));
    const gapsHtml = trueGaps.length
      ? `<div class="ve-gaps"><div class="ve-gaps-title">⚠️ 数据不足（影响结论置信度）</div>${trueGaps.map(g => `<div class="ve-gap-item">· ${esc(g)}</div>`).join('')}</div>` : '';
    const notesHtml = sourceNotes.length
      ? `<div class="ve-src-notes"><div class="ve-src-title">数据来源与口径说明（不影响结论）</div>${sourceNotes.map(g => `<div class="ve-gap-item">· ${esc(g)}</div>`).join('')}</div>` : '';

    // 20261101n：20261101m 的置顶卡换手率注入块已回滚（m 版理解错用户截图指向，真实目标
    // 是页首固定指标条与个股标题卡，与本函数无关）。

    el.innerHTML = `
      <div id="capConclusionBlock">${conclusionHtml}</div>
      <div class="ve-tile-row ve-cols-10">${metricsHtml}</div>
      ${vpHtml}
      ${posHtml}
      ${riskHtml}
      <div class="ve-section-title">结论提示</div>
      <div class="ve-conclusion">${esc(ve.conclusion || '')}</div>
      ${ve.marketEnvNote ? `<div class="ve-note">${esc(ve.marketEnvNote)}</div>` : ''}
      ${gapsHtml}
      ${notesHtml}
      <div class="cap-date-note">${esc(ve.disclaimer || '')} 数据源：同花顺日K（降级腾讯/东财）/腾讯分时/交易所公告 · 本地计算</div>
      ${data && data.moneyFlow ? (() => {
        const mf = data.moneyFlow;
        // [D4 返工] 披露 / 估算双值并排标注（禁混算：仅展示，不参与任何计算）
        // [D4 返工 → 第22条] 双值并排：披露口径（东财 f62，源已封锁恒待回填）+ 新浪全单净额（当日）。
        // [第23条 20261206a] 主力净额已由外部回补源补上，改为展示「近20日主力累计」+ 外部回补标注；
        // 该窗口主力不齐时不再笼统写「待回填」，而是说清是窗口不齐还是整体没回补。
        const mfm = mf.mainNetMeta || null;
        const sm20 = (mf.summary && mf.summary.summary) ? mf.summary.summary['20d'] : null;
        // [第45条 S2 20261211d] 窗口末端＝接口 asOf（已定稿交易日），今日未定稿行不进累计
        const asOf20 = (mf.summary && mf.summary.asOf) ? mf.summary.asOf : null;
        const disc = (sm20 && typeof sm20.mainNet === 'number')
          ? `${sm20.mainNet > 0 ? '+' : ''}${sm20.mainNet} 亿（${(mfm && mfm.autoFetched) ? '东财API自动取数' : `外部回补${mfm && mfm.approx ? '·近似' : ''}`}${asOf20 ? `，截至 ${asOf20}` : ''}）`
          : (mfm && mfm.available ? `—（近20日主力不齐，补录后恢复${asOf20 ? `；窗口截至 ${asOf20}` : ''}）` : '—（主力未回补）');
        // [第27条 20261206d] 去掉「· 全单净额：…」段：该值恒为「—（无数据）」，是用户截图里最扎眼的一句。
        // r5/lastR/net 失去引用已一并移除；title 同步裁掉全单描述。
        return `<div class="conclusion-dual" title="主力口径=${esc((mfm && mfm.sourceLabel) || '东方财富回补')}">近20日主力：${esc(disc)}</div>`;
      })() : ''}
      ${data && data._meta ? `<div class="conclusion-meta" title="${esc(data._meta.source + ' · ' + data._meta.channelUsed + ' · ' + (data._meta.finality ? '已收盘定稿' : '盘中（未定稿）'))}">${esc(data._meta.source)} · ${esc(data._meta.channelUsed)} · ${esc(data._meta.finality ? '已收盘定稿' : '盘中（未定稿）')}</div>` : ''}
    `;
  },

  // 量能引擎渲染用转义（与后端禁交易指令扫描互补，防 XSS）
  _veEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  },

  scoreClass(score, type) {
    if (type === 'tech') {
      if (score === '强烈看多') return 'strong-bullish';
      if (score === '偏多') return 'bullish';
      if (score === '偏空') return 'bearish';
      if (score === '强烈看空') return 'strong-bearish';
      return 'neutral';
    }
    if (type === 'fund') {
      if (score === '优秀') return 'excellent';
      if (score === '良好') return 'good';
      if (score === '一般') return 'average';
      if (score === '较弱') return 'weak';
      if (score === '较差') return 'poor';
      return 'neutral';
    }
    if (type === 'sentiment') {
      if (score === '积极') return 'strong-bullish';
      if (score === '偏多') return 'bullish';
      if (score === '偏空') return 'bearish';
      if (score === '消极') return 'strong-bearish';
      return 'neutral';
    }
    if (type === 'capital') {
      if (score === '非常活跃') return 'strong-bullish';
      if (score === '活跃') return 'bullish';
      if (score === '低迷') return 'bearish';
      if (score === '极度低迷') return 'strong-bearish';
      return 'neutral';
    }
    return 'neutral';
  },

  // ---- Overview tab ----
  renderOverview(data) {
    // [第40条 P2] 去试点门槛：全部个股简介 tab 渲染「决策式一页纸」；
    // [第42条 A] 改为彻底不回退：接口未就绪时先渲染决策页并后台补拉，旧简介不再自动出现（restoreOverview 仅手动/异常出口）
    if (typeof renderStockDecision !== 'undefined' && this.currentSymbol) {
      renderStockDecision(this.currentSymbol);
      return;
    }
    const { history, technical, fundamental } = data;
    // 20261012：留存 overview 数据，供信息分析卡加载完成后回填「主要产品」截图
    this._overviewData = data;

    // 公司概况（公司全称 / 企业性质 / 所属行业 / 控股股东 / 总部地点）
    this.renderCompanyProfile(data);

    // Candlestick chart
    if (history.length > 0) {
      Charts.candlestick('candlestickChart', history, technical);
    }

    // 期货关联走势面板（产品型公司，异步加载，不阻塞概览渲染）
    this.renderFuturesPanel(this.currentSymbol, data.name);

    // 概览内嵌 AI 信息分析（CFA 统一框架，仅读缓存，不自动联网）
    if (this.currentSymbol) {
      this.loadCompanyDeep(false);
    }
  },

  // 公司概况卡片渲染（issue6）：突出主要产品、主要客户、企业性质
  // 20261012：简介页面新增「主要产品」截图区——复用信息分析卡已抓取的 productsServices.imageLocal
  // （含必应搜图兜底），让商品截图直接展示在「📊 简介」tab 的公司概况卡；信息分析卡仍保留完整产品与服务详情。
  renderCompanyProfile(data) {
    const el = document.getElementById('companyProfile');
    const badgeEl = document.getElementById('companyTypeBadge');
    if (!el) return;
    const profile = data.companyProfile || {};
    const ct = data.fundamental?.companyTypeName;
    if (badgeEl && ct) {
      badgeEl.textContent = ct;
      badgeEl.className = 'company-type-badge-inline';
    }

    const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
    const row = (label, value) => `
      <div class="cp-row">
        <span class="cp-label">${label}</span>
        <span class="cp-value">${value || '<span class="cp-empty">—</span>'}</span>
      </div>`;

    let html = `
      <div class="cp-grid">
        ${row('公司全称', profile.companyName)}
        ${row('企业性质', profile.ownership)}
        ${row('所属行业', profile.industry)}
        ${row('控股股东', profile.controllingShareholder)}
        ${row('总部地点', profile.province)}
      </div>
      ${(() => {
        // 20261016b（审计 P1）：mainBusiness 后端已返回（lib/shareholderData.js:307-314，取自东财 F10 经营范围/主营构成原文），
        // 前端此前从未渲染，导致「简介」缺了最关键的经营口径。此处补上，超长截断并保留全文于 title。
        const mb = profile.mainBusiness ? String(profile.mainBusiness) : '';
        if (!mb) return '';
        const shown = mb.length > 300 ? mb.slice(0, 300) + '…' : mb;
        return `<div class="cp-row"><span class="cp-label">主营业务 / 经营范围</span><span class="cp-value" title="${esc(mb)}">${esc(shown)}</span></div>`;
      })()}
      ${profile.intro ? `<div class="cp-intro">${profile.intro}</div>` : ''}
    `;

    // 主要产品截图（简介页面）：复用信息分析卡 productsServices（含必应兜底图）；未加载时不阻塞简介渲染
    try {
      const ps = (this.companyDeepData && this.companyDeepData.profile && this.companyDeepData.profile.productsServices) || [];
      if (ps.length) {
        html += `<div class="cp-prod-title">主要产品</div>`;
        html += '<div class="cp-prod-grid">' + ps.map(p => {
          const img = p.imageLocal || '';
          return `<div class="cp-prod">
            <div class="cp-prod-img">${img ? `<img src="${esc(img)}" alt="${esc(p.name)}" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}<span class="cp-ph">🏷️</span></div>
            <div class="cp-prod-name">${esc(p.name)}</div>
          </div>`;
        }).join('') + '</div>';
      }
    } catch (e) { /* 信息分析未加载时跳过产品图 */ }

    // 20261016b 诚实性修正（审计 P2）：「企业性质」由股东结构推断（shareholderData.js:466 inferOwnership），
    // 非东财 F10 权威登记口径；旧文案整块标「东方财富F10」属虚假归因，此处分层如实标注。
    html += `<div class="cp-source">来源：东方财富F10 · 公司基本资料（⚠️「企业性质」为按股东结构推断，非权威登记口径）</div>`;
    el.innerHTML = html;
  },

  // ---- 期货关联走势面板（需求1） ----
  async renderFuturesPanel(symbol, name) {
    const panel = document.getElementById('futuresPanel');
    const nameEl = document.getElementById('futuresName');
    const badgeEl = document.getElementById('futuresCorrBadge');
    const conclEl = document.getElementById('futuresConclusion');
    if (!panel) return;
    panel.style.display = 'none';
    if (!symbol) return;
    // 异步竞态保护：本次请求的唯一令牌，切换股票后令牌变化，旧响应将被丢弃
    const token = (this.futuresToken = (this.futuresToken || 0) + 1);
    try {
      const resp = await fetch(`/api/futures-correlation/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name || '')}`);
      const d = await resp.json();
      if (token !== this.futuresToken) return; // 已切换到其他股票，丢弃旧响应
      if (!d.hasFutures) {
        // 释放上一只有期货时的残留图表实例
        if (Charts.instances && Charts.instances['futuresChart']) {
          try { Charts.instances['futuresChart'].dispose(); } catch {}
          delete Charts.instances['futuresChart'];
        }
        return; // 该公司无关联期货，保持隐藏
      }

      panel.style.display = '';
      nameEl.textContent = d.futuresName || '期货';

      if (d.correlation === null) {
        badgeEl.textContent = '';
        badgeEl.className = 'corr-badge';
        conclEl.innerHTML = `<div class="sc-summary"><span class="sc-icon">📌</span><span>${d.conclusion || '暂无法进行关联分析。'}</span></div>`;
        return;
      }

      // 渲染归一化对比图
      Charts.futuresCorrelation('futuresChart', d);

      // 关联度徽章
      const levelColor = {
        '高度': '#F0B90B', '中度': '#cdab74', '弱': '#94a3b8', '基本无': '#94a3b8',
      }[d.level] || '#94a3b8';
      badgeEl.textContent = `相关系数 ${d.correlation.toFixed(2)} · ${d.level}${d.direction}相关`;
      badgeEl.style.background = levelColor + '22';
      badgeEl.style.color = levelColor;
      badgeEl.style.borderColor = levelColor;

      // 结论 + 论证过程（可展开）
      const hasR = Array.isArray(d.reasoning) && d.reasoning.length > 0;
      let html = `<div class="sc-summary"><span class="sc-icon">📌</span><span>${d.conclusion || ''}</span></div>`;
      if (hasR) {
        html += `<button type="button" class="sc-toggle" id="futuresToggle">查看论证过程 ▾</button>`;
        html += `<div class="sc-reasoning hidden" id="futuresReasoning">${d.reasoning.map(r => `<div class="sc-reason-item">• ${r}</div>`).join('')}</div>`;
      }
      conclEl.innerHTML = html;

      if (hasR) {
        const btn = document.getElementById('futuresToggle');
        const re = document.getElementById('futuresReasoning');
        btn.addEventListener('click', () => {
          const hidden = re.classList.toggle('hidden');
          btn.textContent = hidden ? '查看论证过程 ▾' : '收起论证过程 ▴';
        });
      }
    } catch (e) {
      console.error('Futures panel error:', e);
    }
  },

  // ---- 价格行为趋势推演（Price Action 框架：长期/短期预判 + 趋势一致性矩阵 + 证伪临界点） ----
  async loadPriceAction() {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    if (this.paLoadedSymbol === symbol) return;
    bgPreload.start('价格行为推演');
    const token = this._reqToken;
    try {
      const resp = await fetch(`/api/price-action/${encodeURIComponent(symbol)}`);
      const data = await resp.json();
      if (token !== this._reqToken || this.currentSymbol !== symbol) return; // 已切到别的股票，丢弃过期结果
      if (!data || data.error || !data.success) {
        this._renderPaError(data?.error || '价格行为推演数据获取失败');
        return;
      }
      // 20261021d：手动阻力/支撑区间与主数据**一起取**，保证 ②卡 一次渲染成型
      // （若在渲染后再补，模型清单会先少两条再跳出来）。失败按空处理，不影响模型内容。
      this.manualZones = await this._fetchManualZones(symbol);
      this.paData = data;
      this.paLoadedSymbol = symbol;
      this.renderPriceAction(data);
      bgPreload.finish('价格行为推演');
    } catch (e) {
      if (token !== this._reqToken) return;
      bgPreload.finish('价格行为推演');
      this._renderPaError('价格行为推演加载失败：' + e.message);
    }
  },

  _renderPaError(msg) {
    const meta = document.getElementById('paMeta');
    if (meta) meta.textContent = '';
    const html = `<div class="pa-error"><span class="pe-icon">⚠️</span><span>${this.escapeHtml(msg || '数据不足')}</span></div>`;
    ['paLongTerm', 'paShortTerm', 'paCoord', 'paEdges'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = html;
    });
    // [第93条] PA 失败即终态：允许已有 ≥3 张有效卡时生成，并让总结卡重判按钮态/缺失数
    this._techSummaryPaSettled = true;
    this._techSummaryPaError = true;
    this._paintTechSummary();
    this.loadTechCardSummary(this.currentData || {});
  },

  // 趋势定性 → 视觉等级（涨红 / 跌绿 / 震荡金，与全站规范一致）
  _paVerdictClass(v) {
    if (v === '上行' || v === '偏上' || v === '超跌反弹') return 'up';
    if (v === '下行' || v === '偏下' || v === '冲高回落') return 'down';
    return 'side';
  },

  // 单箱体精简一行（20261020j）：旧版「多窗口箱体表格」已彻底移除，此处只留一行结论。
  // 口径来源 lib/rangeDetector.js；与②卡下方阻力/支撑区间的有效性检验（lib/zoneValidity.js）
  // 是两套完全独立的口径，禁止互相引用或互相当作验证。
  // ---- 20261021d：手动阻力/支撑区间（②卡「手动添加」页签）----
  // 口径：用户自填，只做展示；**不进** zoneValidity 的有效性检验、**不进**侵蚀、不影响方向判断与准确率统计。
  // 落盘在服务端 data/manual-zones/<symbol>.json（换设备/清缓存都不丢），与模型数据互不相干。
  _emptyManualZones() {
    return { resistances: [], supports: [], total: 0, limits: { maxPerSide: 20, noteMax: 40 } };
  },

  async _fetchManualZones(symbol) {
    try {
      const r = await fetch(`/api/manual-zones/${encodeURIComponent(symbol)}`);
      const d = await r.json();
      if (!d || !d.success) return this._emptyManualZones();
      return {
        resistances: d.resistances || [],
        supports: d.supports || [],
        total: d.total || 0,
        limits: d.limits || this._emptyManualZones().limits,
      };
    } catch (e) {
      console.warn('[ManualZones] 读取失败（按空处理，不影响模型内容）:', e && e.message);
      return this._emptyManualZones();
    }
  },

  async _saveManualZone(side, low, high, note) {
    const symbol = this.currentSymbol;
    try {
      const r = await fetch(`/api/manual-zones/${encodeURIComponent(symbol)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ side, low, high, note }),
      });
      const d = await r.json();
      if (!d || !d.success) return { ok: false, error: (d && d.error) || '保存失败' };
      this.manualZones = {
        resistances: d.resistances || [], supports: d.supports || [],
        total: d.total || 0, limits: d.limits || this._emptyManualZones().limits,
      };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: '网络异常：' + (e && e.message ? e.message : '') };
    }
  },

  async _deleteManualZone(id) {
    const symbol = this.currentSymbol;
    try {
      const r = await fetch(`/api/manual-zones/${encodeURIComponent(symbol)}/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const d = await r.json();
      if (!d || !d.success) return { ok: false, error: (d && d.error) || '删除失败' };
      this.manualZones = {
        resistances: d.resistances || [], supports: d.supports || [],
        total: d.total || 0, limits: d.limits || this._emptyManualZones().limits,
      };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: '网络异常：' + (e && e.message ? e.message : '') };
    }
  },

  /** 「手动添加」页签正文：表单 + 已添加清单（含有效性检验结果） */
  _renderManualZonesPanel(shortTerm) {
    const mz = this.manualZones || this._emptyManualZones();
    const fmt = (v) => (v == null ? '—' : Storage.formatNumber(v));
    const rowTxt = (z) => (Number(z.low) === Number(z.high)
      ? fmt(z.low)
      : `${fmt(z.low)} ~ ${fmt(z.high)}`);
    // 20261021e：后端已把手动区间并入短期清单并跑过两条有效性检验，这里按 manualId 取回结论，
    // 让用户在「手动添加」页签里就能看到「通过 / 未通过 + 原因」，而不是纳闷"为什么模型清单里没有"。
    // 20261103h：手动区间被放量有效突破后会反转成对侧区间（原条目移出清单）——从 manualZonesMeta.reversed
    // 取回反转事件，页签标注「已反转」，避免用户纳闷"为什么清单里找不到我加的那条"。
    const checked = {};
    const revMap = {};
    const st = shortTerm || {};
    [].concat(st.resistances || [], st.supports || []).forEach(z => {
      if (z && z.isManual && z.manualId) checked[z.manualId] = z;
    });
    ((st.manualZonesMeta || {}).reversed || []).forEach(r => {
      if (r && r.manualId) revMap[r.manualId] = r;
    });
    const sideTxt = (s) => (s === 'resistance' ? '上方阻力' : '下方支撑');
    const group = (arr, side, title) => {
      if (!arr.length) return '';
      return `<div class="pa-mz-group ${side}">
        <div class="pa-mz-group-title">${title}<span class="pa-mz-count">${arr.length}</span></div>
        ${arr.map(z => {
          const info = checked[z.id];
          const rev = revMap[z.id];
          const invalid = info && info.valid === false;
          const reasons = invalid && Array.isArray(info.invalidReasons) ? info.invalidReasons.join('；') : '';
          const badge = rev
            ? `<span class="pa-mz-badge reversed" title="已放量有效突破反转">已反转</span>`
            : !info
              ? '<span class="pa-mz-badge unknown">未检验</span>'
              : invalid
                ? `<span class="pa-mz-badge invalid" title="${this.escapeHtml(reasons)}">检验未通过</span>`
                : '<span class="pa-mz-badge ok">通过检验</span>';
          const revTip = rev
            ? `你标注的这条${sideTxt(side)}已于 ${rev.date || '近期'} 被<b>放量有效突破</b>（量比 ${rev.vr} > 1.2，以当日收盘价为准），按「放量突破 → 角色反转」规则转换为${sideTxt(rev.to)}，出现在模型清单里（带「反转」标）。它继续接受有效性检验（无放量轻松穿越 → 无效移除）。`
            : '';
          const tip = rev
            ? revTip
            : invalid
              ? `${reasons}\n（未通过有效性检验，因此不在下方/上方的模型清单里显示；你仍可删除它）`
              : '已通过本模块的有效性检验：无放量轻松突破 → 无效（放量有效突破则反转为对侧区间）';
          return `<div class="pa-mz-row ${side}${invalid ? ' invalid' : ''}${rev ? ' reversed' : ''}" title="${this.escapeHtml(tip)}">
            <span class="pa-mz-range">${rowTxt(z)}</span>
            <span class="pa-mz-note-text">${this.escapeHtml(z.note || '')}</span>
            ${badge}
            <button type="button" class="pa-mz-del" data-mz-del="${this.escapeHtml(z.id)}" title="删除这条手动区间">删除</button>
          </div>`;
        }).join('')}
      </div>`;
    };
    const body = (mz.resistances.length || mz.supports.length)
      ? group(mz.resistances, 'resistance', '手动阻力') + group(mz.supports, 'support', '手动支撑')
      : '<div class="pa-mz-empty">还没有手动区间。上面填一个价位（只填一个就代表单点），点「添加」即可。</div>';
    return `
      <div class="pa-mz-tip">手动区间与模型区间<b>走同一条生命周期</b>（20261103h）：无放量轻松突破 → 无效，不进上方清单、本页标原因；<b>放量有效突破 → 反转为对侧区间</b>（本页标「已反转」，模型清单出现带「反转」标的对侧条目）。
        但<b>不参与</b>侵蚀收缩，也不影响方向判断、概率与准确率统计。</div>
      <div class="pa-mz-form">
        <select id="paMzSide" class="pa-mz-input pa-mz-side">
          <option value="resistance">加为上方阻力</option>
          <option value="support">加为下方支撑</option>
        </select>
        <input id="paMzLow" class="pa-mz-input" type="number" step="0.01" min="0" placeholder="价位（下沿）">
        <span class="pa-mz-sep">~</span>
        <input id="paMzHigh" class="pa-mz-input" type="number" step="0.01" min="0" placeholder="上沿（留空=单点）">
        <input id="paMzNote" class="pa-mz-input pa-mz-note" type="text" maxlength="${mz.limits.noteMax}" placeholder="备注（可选）">
        <button type="button" id="paMzAdd" class="pa-mz-add">添加</button>
      </div>
      <div class="pa-mz-err" id="paMzErr"></div>
      ${body}
    `;
  },

  /** 绑定 ②卡 页签与手动区间表单（每次重渲染后重新绑定；DOM 是新的） */
  _wirePriceActionTabs(stEl) {
    const tabs = stEl.querySelectorAll('[data-pa-tab]');
    const bodies = stEl.querySelectorAll('[data-pa-body]');
    const activate = (key) => {
      this._paTab = key;
      tabs.forEach(b => b.classList.toggle('active', b.getAttribute('data-pa-tab') === key));
      bodies.forEach(b => b.classList.toggle('hidden', b.getAttribute('data-pa-body') !== key));
    };
    tabs.forEach(btn => {
      btn.addEventListener('click', () => activate(btn.getAttribute('data-pa-tab')));
    });
    // 恢复上次停留的页签（同一页面内反复增删/刷新不会跳回模型页）
    activate(this._paTab === 'manual' ? 'manual' : 'model');

    const addBtn = stEl.querySelector('#paMzAdd');
    if (!addBtn) return;
    const errEl = stEl.querySelector('#paMzErr');
    const showErr = (msg) => { if (errEl) errEl.textContent = msg || ''; };
    addBtn.addEventListener('click', async () => {
      const side = (stEl.querySelector('#paMzSide') || {}).value || 'resistance';
      const lowRaw = ((stEl.querySelector('#paMzLow') || {}).value || '').trim();
      const highRaw = ((stEl.querySelector('#paMzHigh') || {}).value || '').trim();
      const note = ((stEl.querySelector('#paMzNote') || {}).value || '').trim();
      if (!lowRaw) { showErr('请先填价位'); return; }
      const low = Number(lowRaw);
      const high = highRaw ? Number(highRaw) : low;   // 只填一个 = 单点区间
      if (!Number.isFinite(low) || !Number.isFinite(high)) { showErr('价格必须是数字'); return; }
      if (low > high) { showErr('下沿不能高于上沿'); return; }
      addBtn.disabled = true;
      const r = await this._saveManualZone(side, low, high, note);
      addBtn.disabled = false;
      if (!r.ok) { showErr(r.error || '保存失败'); return; }
      this._paTab = 'manual';
      if (this.paData) this.renderPriceAction(this.paData);   // 重渲染：模型清单同步出现该条（带「手动」标）
    });
    stEl.querySelectorAll('[data-mz-del]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-mz-del');
        btn.disabled = true;
        const r = await this._deleteManualZone(id);
        if (!r.ok) { showErr(r.error || '删除失败'); btn.disabled = false; return; }
        this._paTab = 'manual';
        if (this.paData) this.renderPriceAction(this.paData);
      });
    });
  },

  _renderSingleBoxRow(sr) {
    if (!sr || sr.ok === false) return '';   // 数据不足/异常 → 整行隐藏，不占位
    const fmt = (v) => (v == null ? '—' : Storage.formatNumber(v));
    const basis = (sr.tolerance && sr.tolerance.basis) || '';
    const rule = (sr.invalidation && sr.invalidation.rule) || '';
    const commonTip = [
      `箱体口径：${basis}`,
      `失效规则：${rule}`,
      '箱体区间=箱体存续期内的收盘实际区间；失效线=中轴±容差（连续 3 日收盘越过失效线即箱体失效，与是否放量无关）。',
      '注意：与本卡下方「阻力/支撑区间」的有效性检验是两套独立口径，不可互相验证。',
    ].filter(Boolean).join('\n');

    if (sr.state !== 'active' || !sr.box) {
      const li = sr.lastInvalid;
      const nf = sr.nextFormation || {};
      let txt;
      if (li) {
        txt = `上一个箱体 ${li.startDate}~${li.endDate}（${li.days} 日）已于 ${li.invalidDate} 失效：连续 ${li.invalidStreak} 日收盘${li.invalidDir}突破 ${fmt(li.invalidLevel)}`
          + (nf.remaining > 0 ? ` · 新箱体还差 ${nf.remaining} 个交易日` : ' · 已够 20 日种子，但振幅尚未收窄到容差内');
      } else {
        txt = sr.conclusion || '未形成箱体';
      }
      return `<div class="pa-box-row none" title="${this.escapeHtml(`${sr.conclusion || ''}\n${commonTip}`)}"><span class="pb-tag">箱体</span><span class="pb-empty">${this.escapeHtml(txt)}</span></div>`;
    }

    const b = sr.box;
    const inv = sr.invalidation || {};
    const tip = [
      sr.conclusion,
      `中轴 ${fmt(b.mid)}｜容差 ±${b.tolPct}%｜收盘区间 ${fmt(b.envL)}~${fmt(b.envU)}（振幅 ${b.ampEnvPct}%，最大半幅 ${b.halfDevPct}%）｜假突破 ${b.fakeBreaks} 次`,
      `上下限已并入下方清单：上沿 ${fmt(b.envU)} 列入「上方关键阻力区间」、下沿 ${fmt(b.envL)} 列入「下方关键支撑区间」。`,
      commonTip,
    ].filter(Boolean).join('\n');
    // 20261020l：**绝不显示「距失效还需 N 日」这种倒计时**——失效条件是「连续 3 日收盘在失效线外」，
    // 股价还在箱体里震荡时该条件根本没被触发，倒数会让人误以为「三日后自动失效」（用户实测报障）。
    // 只有真的已连续越界（currentStreak>0）才显示「已连续 N 日在外，再有 M 日失效」。
    const riskTxt = inv.currentStreak > 0
      ? `已连续 ${inv.currentStreak} 日在失效线外，再有 ${inv.remainDays} 日失效`
      : '未触发失效';
    return `<div class="pa-box-row" title="${this.escapeHtml(tip)}">
      <span class="pb-tag">箱体</span>
      <span class="pb-main">自 ${this.escapeHtml(b.startDate || '')} 起 <b>${b.days}</b> 个交易日</span>
      <span class="pb-kv">失效线 <b class="up">${fmt(b.bandU)}</b> / <b class="down">${fmt(b.bandL)}</b></span>
      <span class="pb-risk ${inv.currentStreak > 0 ? 'warn' : ''}">${riskTxt}</span>
    </div>`;
  },

  // ─────────────────────────────────────────────────────────────
  // 20261022g：②卡「共振带」展示（紧凑清单 + 点开看详情）
  // 数据全部来自后端 lib/zoneResonance.js，前端不重算强度/失效位，只负责排版。
  // ─────────────────────────────────────────────────────────────
  /**
   * 排序：**上方 / 下方两段统一，都按价格从高到低、自上而下排列**（用户 20261022i 要求）。
   *   → 上方阻力：最高的一条在最上面，越靠下越接近现价
   *   → 下方支撑：最高的一条（最接近现价）在最上面，越靠下越远
   * 整张卡自上而下价格**单调下降**，等价于一根竖直的价格轴：
   *   6.62 … 5.48（阻力） → 4.99 … 4.59（支撑），读起来与看盘软件的纵轴方向一致。
   * ⚠ 历史：20261022h 曾写成「阻力 low 升序 / 支撑 low 降序」（两段都是"离现价最近的在最上"），
   *   结果两段方向相反、整卡不连续，用户指出"做错了"。现改为单一口径，不再区分 side。
   * ⚠ 只排**副本**：后端数组顺序恒为「阻力 low 升序 / 支撑 low 降序」，
   *   ④卡反转边界取 [0]、量能规则4 取就近位都依赖该顺序，前端不得改动接口数据。
   */
  _sortZones(arr, side) {
    const list = (Array.isArray(arr) ? arr : []).slice();
    const lo = (z) => (Number.isFinite(Number(z && z.low)) ? Number(z.low) : 0);
    // 统一按 low 降序（高价在上、低价在下）；side 参数保留只为兼容既有调用点，不参与排序
    list.sort((a, b) => lo(b) - lo(a));
    return list;
  },

  /** 共振带统计条：ATR / 候选数 / 方法数 / 合并统计 / 算不出的方法
   *  （20261022h：排序切换已删除，清单固定按价格高低排列） */
  _renderZoneMetaBar(zm, resAll, supAll) {
    const parts = [];
    if (zm && Number.isFinite(zm.atr)) parts.push(`ATR(20) ${Storage.formatNumber(zm.atr)}`);
    if (zm && zm.candidateCount != null) parts.push(`候选 ${zm.candidateCount} 条`);
    if (zm && Array.isArray(zm.methods) && zm.methods.length) parts.push(`${zm.methods.length} 种方法命中`);
    parts.push(`共振带 阻 ${resAll.length} / 撑 ${supAll.length}`);
    const st = (zm && zm.stats) || {};
    const stats = [];
    if (st.merged) stats.push(`合并 ${st.merged} 组`);
    if (st.overlapCut) stats.push(`切重叠 ${st.overlapCut} 处`);
    if (st.droppedWeakOnly) stats.push(`弃单点关口 ${st.droppedWeakOnly} 个`);
    const skipped = (zm && Array.isArray(zm.skipped)) ? zm.skipped : [];
    return `<div class="pa-zone-bar">
      <span class="pa-zone-bar-meta">${this.escapeHtml(parts.join(' · '))}${stats.length ? ` ｜ ${this.escapeHtml(stats.join(' / '))}` : ''}</span>
      ${skipped.length ? `<span class="pa-zone-bar-skip">未算出：${this.escapeHtml(skipped.join('；'))}</span>` : ''}
    </div>`;
  },

  /** 单条共振带：紧凑行 + 展开详情（详情默认隐藏，点行展开） */
  _renderZoneRow(z, cls, zm) {
    const fmt = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? '—' : Storage.formatNumber(v));
    const lo = Number(z && z.low);
    const hi = Number(z && z.high);
    // 箱体边界是单点价（low===high）→ 渲染单值，避免「8.54 ~ 8.54」
    const single = lo === hi;
    const rangeTxt = single ? fmt(lo) : `${fmt(lo)} ~ ${fmt(hi)}`;
    const er = z && z.erosion;
    // 强度徽标：共振带给 强/中/弱；特殊条目给语义标签（避免缺失感，也不冒充强度）
    const sm = z && z.strength
      ? { text: z.strength, cls: z.strength === '强' ? 'strong' : z.strength === '中' ? 'mid' : 'weak' }
      : z.isReversed ? { text: '反转', cls: 'special' }
        : z.isManual ? { text: '自定', cls: 'special' }
          : z.isBox ? { text: '结构', cls: 'special' }
            : null;
    const tags = [
      z.isReversed ? `<span class="pz-rev">反转×${z.flipCount || 1}</span>` : '',
      z.isManual ? '<span class="pz-manual">手动</span>' : '',
      z.isBox ? '<span class="pz-box">箱体</span>' : '',
      er ? '<span class="pz-erode">已收紧</span>' : '',
    ].join('');
    if (!(this._paZoneOpen instanceof Set)) this._paZoneOpen = new Set();
    // 稳定 key：同一只股票重渲染/切排序后，已展开的行不会莫名收起或错位
    const key = `${cls === 'resistance' ? 'R' : 'S'}|${lo}|${hi}|${String(z.source || '').slice(0, 40)}`;
    const open = this._paZoneOpen.has(key);
    const rowCls = `pa-zone-row ${cls}${z.isBox ? ' box-edge' : ''}${z.isManual ? ' manual' : ''}${z.isReversed ? ' reversed' : ''}${open ? ' open' : ''}`;
    return `<div class="${rowCls}" data-zone-key="${this.escapeHtml(key)}" role="button" tabindex="0" aria-expanded="${open ? 'true' : 'false'}">
        <span class="pz-badge ${sm ? sm.cls : 'none'}">${sm ? sm.text : '—'}</span>
        <span class="pz-range">${rangeTxt}</span>
        <span class="pz-src">${this.escapeHtml(z.source || '')}${tags}</span>
        <span class="pz-caret">▾</span>
      </div>
      <div class="pa-zone-detail ${cls}${open ? '' : ' hidden'}">${this._renderZoneDetail(z, cls, zm, { single })}</div>`;
  },

  /** 展开详情：几何 / 来源明细 / 确认信号 / 失效位 / 侵蚀 / 数据说明 */
  _renderZoneDetail(z, cls, zm, ctx) {
    const fmt = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? '—' : Storage.formatNumber(v));
    const atr = zm && Number.isFinite(zm.atr) ? zm.atr : null;
    const price = zm && Number.isFinite(zm.price) ? zm.price : null;
    const out = [];

    // ── 几何
    const geo = [];
    if (Number.isFinite(Number(z.center))) geo.push(`中心价 <b>${fmt(z.center)}</b>`);
    const lo = Number(z.low);
    const hi = Number(z.high);
    const width = (Number.isFinite(lo) && Number.isFinite(hi)) ? hi - lo : null;
    if (width != null && width > 0) geo.push(`带宽 <b>${fmt(width)}</b>${atr ? `（ATR×${(width / atr).toFixed(2)}）` : ''}`);
    if (width === 0) geo.push('带宽 <b>单点</b>');
    if (z.methodCount != null) geo.push(`方法 <b>${z.methodCount}</b> / 大周期 <b>${z.majorCount || 0}</b>`);
    if (z.touches != null) geo.push(`近60日触碰 <b>${z.touches}</b> 次${z.lastTouchDate ? `（最近 ${this.escapeHtml(z.lastTouchDate)}）` : ''}`);
    if (price && Number.isFinite(Number(z.center))) {
      const pct = ((Number(z.center) - price) / price) * 100;
      geo.push(`距现价 <b>${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%</b>`);
    }
    if (geo.length) out.push(`<div class="pzd-grid">${geo.map(g => `<span>${g}</span>`).join('')}</div>`);

    // ── 来源明细（用户规范第三部分：每个区域要知道「凭什么这么画」）
    const srcs = Array.isArray(z.sources) ? z.sources : [];
    if (srcs.length) {
      const li = srcs.map(s => {
        const slo = Number(s.low);
        const shi = Number(s.high);
        const rng = (Number.isFinite(slo) && Number.isFinite(shi) && slo !== shi) ? `${fmt(slo)} ~ ${fmt(shi)}` : fmt(slo);
        return `<li>${this.escapeHtml(s.source || s.method || '')}
          <span class="pzd-tier ${s.tier === 'major' ? 'major' : ''}">${s.tier === 'major' ? '大周期' : '日内'}</span>
          <span class="pzd-num">${rng}</span>
          ${s.weakOnly ? '<span class="pzd-weak">仅与其他方法重合时采用</span>' : ''}
          ${s.note ? `<span class="pzd-note">${this.escapeHtml(s.note)}</span>` : ''}</li>`;
      }).join('');
      out.push(`<div class="pzd-sec"><span class="pzd-label">来源明细</span><ul class="pzd-list">${li}</ul></div>`);
    }

    // ── 确认信号
    const sigs = Array.isArray(z.confirmSignals) ? z.confirmSignals : [];
    if (sigs.length) {
      out.push(`<div class="pzd-sec"><span class="pzd-label">确认信号</span><ul class="pzd-list">${sigs.map(s => `<li>${this.escapeHtml(s)}</li>`).join('')}</ul></div>`);
    }

    // ── 失效位 / 失效条件
    if (z.invalidationText) {
      out.push(`<div class="pzd-sec"><span class="pzd-label">失效位</span><b class="pzd-inv">${fmt(z.invalidationLevel)}</b>
        <p class="pzd-text">${this.escapeHtml(z.invalidationText)}</p>
        <p class="pzd-text pzd-dim">判定口径：一律以<b>当日收盘价</b>为准，不认分时价；含 ATR×0.3 缓冲，盘中短暂刺穿不算失效。</p></div>`);
    }

    // ── 特殊条目（反转 / 手动 / 箱体 / 仅过标准1的模型区间）的说明
    const notes = [];
    if (z.isReversed) {
      // 20261103h：手动来源反转的首条说明区分「你手动添加的」与模型区间
      notes.push(z.originManual
        ? `由你手动添加的${z.reversedFrom === 'support' ? '下方支撑' : '上方阻力'}经「放量有效突破」反转而来（累计反转 ${z.flipCount || 1} 次）`
        : `由${z.reversedFrom === 'support' ? '下方支撑' : '上方阻力'}经「放量有效突破」反转而来（累计反转 ${z.flipCount || 1} 次）`);
      notes.push('放量突破后角色互换：支撑被放量下破 → 变阻力；阻力被放量上破 → 变支撑；允许多次反转');
      notes.push('突破/破位/打穿一律以当日收盘价为准，不认分时价');
      const hist = Array.isArray(z.reversalHistory) ? z.reversalHistory : [];
      hist.slice(-3).forEach(h => notes.push(`${h.date || ''} 收盘 ${fmt(h.close)}（量比 ${h.vr}）${h.from === 'support' ? '支撑→阻力' : '阻力→支撑'}`));
      notes.push('待有效性检验（标准1：无放量轻松突破）判无效时自动从记录移除');
    } else if (z.isManual) {
      notes.push('你手动添加的区间（保存在服务端，换设备也在）');
      notes.push('与模型区间走同一条有效性检验（无放量轻松突破 → 无效则不在本清单显示）');
      notes.push('但不参与侵蚀收缩，也不影响方向判断与准确率统计');
    } else if (z.isBox) {
      if (z.note) notes.push(z.note);
      notes.push('该条目为箱体边界（本模块判定），与其余区间的有效性检验是两套独立口径，不参与其过滤');
    } else if (z.zoneCheck) {
      const ck = z.zoneCheck;
      notes.push(ck.lastBreakDate
        ? `最近一次${ck.side === 'resistance' ? '向上突破' : '向下跌破'} ${ck.lastBreakDate}（按当日收盘价判定），量比 ${ck.lastBreakVr == null ? '数据不足' : ck.lastBreakVr}（需 >${ck.breakVolMin} 才算放量；无放量轻松穿越 → 判无效）`
        : `近${ck.lookbackDays}日未发生收盘穿越（该位置尚未被测试，保留）`);
      notes.push('区间有效性已通过检验才展示（仅标准1：无放量轻松突破 → 本次不展示；一律以当日收盘价为准）');
    }
    if (notes.length) {
      out.push(`<div class="pzd-sec"><span class="pzd-label">口径说明</span><ul class="pzd-list">${notes.map(n => `<li>${this.escapeHtml(n)}</li>`).join('')}</ul></div>`);
    }

    // ── 侵蚀
    const er = z.erosion;
    if (er) {
      out.push(`<div class="pzd-sec"><span class="pzd-label">侵蚀</span>
        <p class="pzd-text">${this.escapeHtml(`${er.date || '近'} 收盘 ${er.close} 侵入区间内部（量比 ${er.vr} ≤ ${er.volRatioMax}，未放量且未打穿）→ 区间由 ${er.rangeFrom} 收紧为 ${er.rangeTo}，远端不变`)}</p>
        ${er.guardNote ? `<p class="pzd-text pzd-warn">${this.escapeHtml(er.guardNote)}</p>` : ''}</div>`);
    }

    // ── 备注（来源方法自带的短说明）
    if (z.note && !z.isBox) out.push(`<p class="pzd-text pzd-dim pzd-note-line">${this.escapeHtml(z.note)}</p>`);
    return out.join('');
  },

  /** 展开/收起 + 排序切换（每次重渲染后重新绑定，DOM 是新的） */
  _wireZoneToggle(stEl) {
    if (!(this._paZoneOpen instanceof Set)) this._paZoneOpen = new Set();
    stEl.querySelectorAll('.pa-zone-row[data-zone-key]').forEach(row => {
      const toggle = () => {
        const key = row.getAttribute('data-zone-key');
        const panel = row.nextElementSibling;
        const isOpen = row.classList.toggle('open');
        if (panel && panel.classList.contains('pa-zone-detail')) panel.classList.toggle('hidden', !isOpen);
        row.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        if (isOpen) this._paZoneOpen.add(key); else this._paZoneOpen.delete(key);
      };
      row.addEventListener('click', toggle);
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
      });
    });
  },

  renderPriceAction(data) {
    // [第93条] PA 成功渲染即终态，解除总结生成按钮的 PA 门控
    this._techSummaryPaSettled = true;
    this._techSummaryPaError = false;
    // [第3期 D1 返工] 后端 business-internal "数据不足" 分支现在也带 degraded/degradedReason 了；
    //   前端在这里渲染一行灰字，别等 error 才显（验收实测此前空）。
    const paWrap = document.getElementById('paCard') || document.getElementById('priceAction') || null;
    if (data && data.degraded) {
      const reason = data.degradedReason || data.note || '数据降级';
      const hint = `<div class="conclusion-meta" style="color:var(--text-tertiary);padding:4px 0 0;font-size:12px;">ℹ️ ${this.escapeHtml(reason)}</div>`;
      if (paWrap) paWrap.insertAdjacentHTML('afterbegin', hint);
    }
    const { longTerm, shortTerm, coordination, falsification, meta } = data;
    const metaEl = document.getElementById('paMeta');
    if (metaEl) {
      // [D2 返工] 技术面自证头：K线窗口 + 真实命中源 + 定稿状态
      const baseText = `K线 ${meta.range} · 日K ${meta.dailyBars} 根 / 月K ${meta.monthlyBars} 根 · ${meta.source}`;
      const dm = data._meta;
      metaEl.innerHTML = this.escapeHtml(baseText) + (dm
        ? `<div class="conclusion-meta" title="${this.escapeHtml(dm.source + ' · ' + dm.channelUsed + ' · ' + (dm.finality ? '已收盘定稿' : '盘中（未定稿）'))}">${this.escapeHtml(dm.source)} · ${this.escapeHtml(dm.channelUsed)} · ${this.escapeHtml(dm.finality ? '已收盘定稿' : '盘中（未定稿）')}</div>`
        : '');
    }

    // 20260914i：技术面准确率条（未来 5 个交易日口径，后端随 /api/price-action 一并返回）
    this.renderTechFaceAccuracy(data.accuracy);

    // 顶部速览条
    const summaryEl = document.getElementById('paSummary');
    if (summaryEl) {
      summaryEl.innerHTML = `
        <div class="pa-sum-chip"><span class="psc-label">长期趋势</span><span class="psc-value ${this._paVerdictClass(longTerm.verdict)}">${longTerm.verdict}</span></div>
        <div class="pa-sum-chip"><span class="psc-label">短期动向</span><span class="psc-value ${this._paVerdictClass(shortTerm.direction)}">${shortTerm.direction}（概率${shortTerm.probability}）</span></div>
        <div class="pa-sum-chip"><span class="psc-label">推演场景</span><span class="psc-value side">${this.escapeHtml(coordination.scenario)}</span></div>
        <div class="pa-sum-chip"><span class="psc-label">主导力量</span><span class="psc-value neutral">${this.escapeHtml(coordination.dominant)}</span></div>
      `;
    }

    // 1. 长期趋势定性
    const ltEl = document.getElementById('paLongTerm');
    if (ltEl) {
      ltEl.innerHTML = `
        <h4>① 长期趋势定性 <span class="pa-verdict ${this._paVerdictClass(longTerm.verdict)}">${longTerm.verdict}</span></h4>
        <ul class="pa-evidence">${longTerm.evidence.map(e => `<li>${this.escapeHtml(e)}</li>`).join('')}</ul>
      `;
    }

    // 2. 短期动向预判（未来1-5个交易日）
    const stEl = document.getElementById('paShortTerm');
    if (stEl) {
      // 20261020j：②卡恢复箱体，但改为「单箱体精简一行」；20261020i 删掉的是旧「固定多窗口」表格版。
      // 20261022g：区间清单改为「共振带」——后端（zoneMethods + zoneResonance）已按 10 种方法
      //   （筹码/枢轴/均线/斐波那契/VWAP/整数关口/缺口/趋势线/摆动点 + 周线层）聚类合并，
      //   并为每条带给出强度、确认信号、失效位。前端只做展示，不重算任何数。
      //
      // 展示仍先过有效性检验（lib/zoneValidity.js，仅剩标准1）：
      //   标准1 最近一次方向性穿越日量比 ≤1.2（不需要放量就突破/跌破）→ 本次不展示、不落永久黑名单
      // 用户决策（20261022g）：「紧凑清单 + 点开看详情」——默认只显示强度徽标 + 区间 + 来源摘要，
      //   点开才展开来源明细 / 确认信号 / 失效位 / 侵蚀与数据说明，保证一屏可读且信息不丢。
      const boxRow = this._renderSingleBoxRow(data.singleRange);
      const validOnly = (arr) => (arr || []).filter(z => z && z.valid !== false);
      // 20261020k：箱体上下限并入「上方关键阻力区间 / 下方关键支撑区间」（用户要求合并展示）。
      // 铁律：箱体条目 isBox=true，**不得**交给 zoneValidity 过滤（两套检验必须独立），
      // 箱体是否失效只由 rangeDetector「连续 3 日突破」判定；有效性过滤只作用于模型/手动区间。
      const edges = (data.singleRange && data.singleRange.edges) || null;
      const asZone = (e) => (e ? { low: e.price, high: e.price, source: e.source, isBox: true, note: e.note } : null);
      const boxRes = asZone(edges && edges.upper);
      const boxSup = asZone(edges && edges.lower);
      // 20261021e：手动区间**由后端并入** shortTerm.resistances/supports（同一条有效性检验），
      // 前端不再自己 concat，否则会重复渲染两条；是否展示统一按 valid !== false 过滤。
      const mz = this.manualZones || this._emptyManualZones();
      const resAll = this._sortZones(validOnly(shortTerm.resistances).concat(boxRes ? [boxRes] : []), 'resistance');
      const supAll = this._sortZones(validOnly(shortTerm.supports).concat(boxSup ? [boxSup] : []), 'support');
      const mzCount = (mz.resistances || []).length + (mz.supports || []).length;
      stEl.innerHTML = `
        <h4>② 短期动向预判（1-5个交易日） <span class="pa-verdict ${this._paVerdictClass(shortTerm.direction)}">${shortTerm.direction} · 概率${shortTerm.probability}</span></h4>
        <div class="pa-tabs">
          <button type="button" class="pa-tab active" data-pa-tab="model">模型判定</button>
          <button type="button" class="pa-tab" data-pa-tab="manual">手动添加${mzCount ? `<span class="pa-tab-badge">${mzCount}</span>` : ''}</button>
        </div>
        <div class="pa-tab-body" data-pa-body="model">
          <ul class="pa-evidence">${shortTerm.evidence.map(e => `<li>${this.escapeHtml(e)}</li>`).join('')}</ul>
          ${boxRow}
          ${this._renderZoneMetaBar(shortTerm.zoneMethods, resAll, supAll)}
          ${resAll.length ? `<div class="pa-zone-title resistance">上方关键阻力区间<span class="pa-zone-count">${resAll.length}</span></div>${resAll.map(z => this._renderZoneRow(z, 'resistance', shortTerm.zoneMethods)).join('')}` : ''}
          ${supAll.length ? `<div class="pa-zone-title support">下方关键支撑区间<span class="pa-zone-count">${supAll.length}</span></div>${supAll.map(z => this._renderZoneRow(z, 'support', shortTerm.zoneMethods)).join('')}` : ''}
        </div>
        <div class="pa-tab-body hidden" data-pa-body="manual">${this._renderManualZonesPanel(shortTerm)}</div>
      `;
      this._wireZoneToggle(stEl);
      this._wirePriceActionTabs(stEl);
    }

    // 3. 长短周期协调性评估
    const coEl = document.getElementById('paCoord');
    if (coEl) {
      coEl.innerHTML = `
        <h4>③ 长短周期协调性评估 <span class="pa-verdict ${coordination.consistent ? 'up' : 'side'}">${coordination.consistent ? '趋势一致' : '长短背离'}</span></h4>
        <div class="pa-scenario">${this.escapeHtml(coordination.scenario)}</div>
        <p class="pa-scenario-text">${this.escapeHtml(coordination.text)}</p>
        <div class="pa-dom-row"><span class="pd-label">最终主导力量预判</span><span class="pd-value">${this.escapeHtml(coordination.dominant)}</span></div>
      `;
    }

    // 4. 趋势延续与反转的量化边界
    const edEl = document.getElementById('paEdges');
    if (edEl) {
      edEl.innerHTML = `
        <h4>④ 趋势延续与反转的量化边界</h4>
        <ul class="pa-edges">${falsification.edges.map(e => `<li><span class="pe-cond">${this.escapeHtml(e.condition)}</span><span class="pe-effect">${this.escapeHtml(e.effect)}</span></li>`).join('')}</ul>
      `;
    }

    // 图表：月线趋势结构 + 成交密集区（独立容错：图表失败不影响上方卡片）
    const chartError = (id, msg) => {
      try {
        if (Charts.instances && Charts.instances[id]) { Charts.instances[id].dispose(); delete Charts.instances[id]; }
      } catch {}
      const el = document.getElementById(id);
      if (el) {
        el.removeAttribute('_echarts_instance_');
        el.innerHTML = `<div class="pa-error"><span class="pe-icon">⚠️</span><span>${this.escapeHtml(msg)}</span></div>`;
      }
    };
    try {
      if (typeof Charts !== 'undefined' && data.charts && data.charts.monthly) {
        Charts.paMonthly('paMonthlyChart', data.charts.monthly, data.charts.trendline);
      }
    } catch (e) {
      console.error('paMonthly render error:', e);
      chartError('paMonthlyChart', '月线图渲染失败：' + e.message);
    }
    try {
      if (typeof Charts !== 'undefined' && data.charts && data.charts.profile) {
        Charts.paProfile('paProfileChart', data.charts.profile);
      }
    } catch (e) {
      console.error('paProfile render error:', e);
      chartError('paProfileChart', '密集区图渲染失败：' + e.message);
    }
    // [第93条] PA 已就绪：按最新 12 卡原料重判总结按钮/缺失标注
    this._paintTechSummary();
  },

  // ---- Technical tab ----
  renderTechnical(data) {
    const { history, technical, quote } = data;
    if (!technical || technical.error) {
      // [第93条] 即使技术指标异常，也立即只读已存的技术面总结（不耗额度）
      this.loadTechCardSummary(data);
      return;
    }

    // 技术面数据日期范围（用于标注来源时效）
    const firstDate = history?.length ? history[0].date : '';
    const lastDate = history?.length ? history[history.length - 1].date : (quote?.date || '');
    const techDateNote = lastDate ? `K线 ${firstDate && firstDate !== lastDate ? firstDate + ' ~ ' + lastDate : lastDate} · 本地计算` : '本地计算';

    // 技术指标信号 + 支撑阻力（从概览迁移至此，issue6）
    if (technical.signals) {
      const s = technical.signals;
      const signalClass = v => {
        if (['上升趋势', '多头', '金叉', '偏多', '超卖', '放量', '温和放量'].includes(v)) return 'positive';
        if (['下降趋势', '空头', '死叉', '偏空', '超买'].includes(v)) return 'negative';
        return 'neutral';
      };
      const metaEl = document.getElementById('signalGridMeta');
      if (metaEl) metaEl.textContent = techDateNote;
      const sigEl = document.getElementById('signalSummary');
      if (sigEl) sigEl.innerHTML = [
        { label: '趋势', value: s.trend },
        { label: 'RSI', value: s.rsiSignal },
        { label: 'MACD', value: s.macdSignal },
        { label: 'KDJ', value: s.kdjSignal },
        { label: '布林带', value: s.bollPosition },
        { label: '成交量', value: `${s.volumeTrend}(${s.volumeRatio})` },
      ].map(sig => `
        <div class="signal-item" title="${sig.label} · ${techDateNote}">
          <span class="sig-label">${sig.label}</span>
          <span class="sig-value ${signalClass(sig.value)}">${sig.value}</span>
        </div>
      `).join('');
    }
    Charts.macd('macdChart', history, technical);
    Charts.rsi('rsiChart', history, technical);
    Charts.kdj('kdjChart', history, technical);
    Charts.boll('bollChart', history, technical);

    // 各指标结论与论证（需求4）
    this.renderTechnicalConclusions(technical);

    // Volume analysis
    if (technical.signals) {
      const s = technical.signals;
      const ind = technical.indicators;
      document.getElementById('volumeAnalysis').innerHTML = `
        <div class="vol-meta">${techDateNote}</div>
        <div class="vol-item"><span class="vl-label">成交量趋势</span><span class="vl-value">${s.volumeTrend}</span></div>
        <div class="vol-item"><span class="vl-label">量比</span><span class="vl-value">${s.volumeRatio}</span></div>
        <div class="vol-item"><span class="vl-label">RSI(14)</span><span class="vl-value">${ind?.rsi || '--'}</span></div>
        <div class="vol-item"><span class="vl-label">MACD柱</span><span class="vl-value">${ind?.macd?.histogram || '--'}</span></div>
        <div class="vol-item"><span class="vl-label">MA5</span><span class="vl-value">${ind?.ma5 || '--'}</span></div>
        <div class="vol-item"><span class="vl-label">MA20</span><span class="vl-value">${ind?.ma20 || '--'}</span></div>
        <div class="vol-item"><span class="vl-label">MA60</span><span class="vl-value">${ind?.ma60 || '--'}</span></div>
        <div class="vol-item"><span class="vl-label">布林上轨</span><span class="vl-value">${ind?.boll?.upper || '--'}</span></div>
      `;
    }
    // [第93条] renderTechnical 完成后立即只读已存总结，不等 PA（C4）
    this.loadTechCardSummary(data);
  },

  // ---- 技术面各指标「结论 + 论证」（需求4） ----
  renderTechnicalConclusions(technical) {
    const s = technical?.signals;
    const ind = technical?.indicators;
    if (!s) return;
    const captions = {
      macdChart: this._macdConclusion(s, ind),
      rsiChart: this._rsiConclusion(s, ind),
      kdjChart: this._kdjConclusion(s, ind),
      bollChart: this._bollConclusion(s, ind),
    };
    for (const [id, text] of Object.entries(captions)) {
      if (!text) continue;
      const chartEl = document.getElementById(id);
      if (!chartEl) continue;
      const card = chartEl.closest('.chart-card') || chartEl.parentElement;
      const prev = card.querySelector(':scope > .chart-conclusion');
      if (prev) prev.remove();
      const cap = document.createElement('div');
      cap.className = 'chart-conclusion';
      cap.innerHTML = `<span class="cc-icon">💡</span><span>${text}</span>`;
      card.appendChild(cap);
    }
  },

  _macdConclusion(s, ind) {
    const sig = s.macdSignal;
    let txt = `MACD 当前为「${sig}」`;
    if (ind?.macd?.histogram !== undefined && ind?.macd?.histogram !== null) {
      txt += `，柱值 ${Storage.formatNumber(ind.macd.histogram)}`;
    }
    if (sig.includes('金叉')) txt += '，短线动能转强，偏多信号。';
    else if (sig.includes('死叉')) txt += '，短线动能转弱，偏空信号。';
    else if (sig === '多头') txt += '，DIF 位于信号线上方，多头排列。';
    else if (sig === '空头') txt += '，DIF 位于信号线下方，空头排列。';
    else txt += '，多空力量相对均衡。';
    return txt;
  },

  _rsiConclusion(s, ind) {
    const v = ind?.rsi;
    let txt = `RSI(14) 当前 ${typeof v === 'number' ? Storage.formatNumber(v) : '--'}（${s.rsiSignal}）`;
    if (s.rsiSignal === '超买') txt += '，已进入超买区，注意回调风险。';
    else if (s.rsiSignal === '超卖') txt += '，已进入超卖区，关注反弹机会。';
    else if (s.rsiSignal === '偏强') txt += '，动能偏强。';
    else if (s.rsiSignal === '偏弱') txt += '，动能偏弱。';
    else txt += '，处于中性区间。';
    return txt;
  },

  _kdjConclusion(s, ind) {
    let txt = `KDJ 当前「${s.kdjSignal}」`;
    const j = ind?.kdj?.j;
    if (typeof j === 'number') {
      if (j > 100) txt += '，J 值 >100 超买。';
      else if (j < 0) txt += '，J 值 <0 超卖。';
    }
    return txt;
  },

  _bollConclusion(s) {
    return `布林带位置：${s.bollPosition}，反映股价在通道中的相对高低。${s.bollPosition.includes('上轨') ? '贴近上轨，短期偏强但注意回落。' : s.bollPosition.includes('下轨') ? '贴近下轨，短期偏弱但关注反弹。' : ''}`;
  },

  // ---- [第93条] 技术面整页总结：12 卡采集 / 只读缓存 / 唯一 POST / 安全渲染 ----
  _techSummaryClipRaw(s) {
    const v = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    if (!v) return '暂无数据';
    return v.slice(0, 400);
  },

  _techSummarySubstantiveLen(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return 0;
    return s
      .replace(/暂无数据|暂无单卡解读|暂无|无数据/g, '')
      .replace(/[\s:：,，。.;；!！?？()（）\[\]【】\-—_~～·]/g, '')
      .length;
  },

  _countSubstantiveTechCards(cards) {
    return (Array.isArray(cards) ? cards : []).filter(c => c && this._techSummarySubstantiveLen(c.raw) >= 10).length;
  },

  /** 采集技术面 12 卡原料 + 白名单上下文；缺源一律「暂无数据」，不重算任何技术指标 */
  _collectTechCards(data) {
    const d = (data && typeof data === 'object') ? data : (this.currentData || {});
    const pa = (this.paData && typeof this.paData === 'object') ? this.paData : null;
    const quote = (d && d.quote) || {};
    const tech = (d && d.technical) || {};
    const signals = tech.signals || null;
    const ind = tech.indicators || {};
    const fmt = (v) => {
      if (typeof v !== 'number' || !isFinite(v)) return '--';
      if (typeof Storage !== 'undefined' && Storage.formatNumber) return Storage.formatNumber(v);
      return String(Math.round(v * 100) / 100);
    };
    const lastNum = (arr) => {
      if (!Array.isArray(arr)) return null;
      for (let i = arr.length - 1; i >= 0; i--) {
        if (typeof arr[i] === 'number' && isFinite(arr[i])) return arr[i];
      }
      return null;
    };
    const lt = (pa && pa.longTerm) || {};
    const st = (pa && pa.shortTerm) || {};
    const co = (pa && pa.coordination) || {};
    const meta = (pa && pa.meta) || {};
    const acc = (pa && pa.accuracy) || {};
    const context = {
      symbol: String(d.symbol || this.currentSymbol || ''),
      stockName: String(d.name || quote.name || ''),
      quoteDate: String(quote.date || (meta.range ? String(meta.range).slice(-10) : '')),
      price: (typeof quote.price === 'number' && isFinite(quote.price)) ? quote.price : null,
      changePct: (typeof quote.changePct === 'number' && isFinite(quote.changePct)) ? quote.changePct : null,
      longTermVerdict: String(lt.verdict || ''),
      shortTermDirection: String(st.direction || ''),
      shortTermProbability: String(st.probability || ''),
      scenario: String(co.scenario || ''),
      dominant: String(co.dominant || ''),
      consistent: co.consistent === true,
      accuracy: (typeof acc.accuracy === 'number' && isFinite(acc.accuracy)) ? acc.accuracy : null,
      meta: meta.range ? `K线窗口 ${meta.range} · 日K ${meta.dailyBars} 根 / 月K ${meta.monthlyBars} 根` : '',
    };

    // ① 长期趋势定性
    let raw1 = '暂无数据';
    if (pa && lt.verdict) {
      const parts = [`判定${lt.verdict}（得分${lt.score != null ? lt.score : '--'}）`];
      if (lt.ma250) parts.push(`年线MA250 ${fmt(lt.ma250.value)}（${lt.ma250.slopeState || '--'}，偏离${fmt(lt.ma250.positionPct)}%）`);
      if (lt.ma120) parts.push(`半年线MA120 ${fmt(lt.ma120.value)}（价格位于其${lt.ma120.position || '--'}）`);
      if (lt.monthlyMacd && lt.monthlyMacd.available) {
        const md = lt.monthlyMacd;
        const state = md.lastCross || md.zeroPos || '';
        parts.push(`月线MACD DIF ${fmt(md.dif)}、DEA ${fmt(md.dea)}、柱 ${fmt(md.hist)}${state ? '，' + state : ''}`);
      }
      if (lt.structure) parts.push(`结构${lt.structure}`);
      if (Array.isArray(lt.evidence) && lt.evidence.length) parts.push(lt.evidence.join('；'));
      raw1 = parts.join('；');
    }

    // ② 短期动向预判
    let raw2 = '暂无数据';
    if (pa && st.direction) {
      const parts = [
        `方向${st.direction}（概率${st.probability || '--'}）`,
        `bias5 ${fmt(st.bias5)}`, `biasZ ${fmt(st.biasZ)}`, `slopeSpread ${fmt(st.slopeSpread)}`,
        `形态${st.pattern || '暂无'}`, `量比${fmt(st.volRatio)}`,
      ];
      if (st.high20 != null || st.low20 != null) parts.push(`20日高${fmt(st.high20)}/低${fmt(st.low20)}`);
      if (pa.singleRange && pa.singleRange.conclusion) parts.push(`箱体：${pa.singleRange.conclusion}`);
      const zones = (arr, name) => {
        const xs = (Array.isArray(arr) ? arr : []).slice(0, 3).map(z => `${fmt(z.low)}~${fmt(z.high)}`);
        if (xs.length) parts.push(`${name}：${xs.join('、')}`);
      };
      zones(st.resistances, '阻力上3');
      zones(st.supports, '支撑下3');
      if (Array.isArray(st.evidence) && st.evidence.length) parts.push(st.evidence.join('；'));
      raw2 = parts.join('；');
    }

    // ③ 长短周期协调性评估
    let raw3 = '暂无数据';
    if (pa && co && (co.scenario || co.text)) {
      const parts = [
        co.consistent === true ? '趋势一致' : '长短背离',
        `场景${co.scenario || '--'}`,
        `最终主导力量${co.dominant || '--'}`,
      ];
      if (co.text) parts.push(co.text);
      raw3 = parts.join('；');
    }

    // ④ 趋势延续与反转的量化边界
    let raw4 = '暂无数据';
    if (pa && pa.falsification && Array.isArray(pa.falsification.edges) && pa.falsification.edges.length) {
      const edges = pa.falsification.edges.slice(0, 5).map(e => `${e.condition || '--'}→${e.effect || '--'}`);
      const parts = [`边界${pa.falsification.edges.length}条：${edges.join('；')}`];
      const tl = pa.falsification.trendline || (pa.charts && pa.charts.trendline);
      if (tl && typeof tl.value === 'number') {
        parts.push(`趋势线 ${fmt(tl.value)}（${tl.broken ? '已跌破' : '未破'}；与月线卡趋势线同源，不重复计权）`);
      }
      raw4 = parts.join('；');
    }

    // 月线趋势结构（长期视角）
    let raw5 = '暂无数据';
    if (pa && pa.charts && pa.charts.monthly && Array.isArray(pa.charts.monthly.labels) && pa.charts.monthly.labels.length) {
      const m = pa.charts.monthly;
      const n = m.labels.length;
      const first = m.labels[0];
      const last = m.labels[n - 1];
      let close = null;
      if (Array.isArray(m.ohlc) && m.ohlc.length) {
        const lastBar = m.ohlc[m.ohlc.length - 1];
        if (Array.isArray(lastBar)) close = typeof lastBar[1] === 'number' ? lastBar[1] : null;
        else if (lastBar && typeof lastBar === 'object') close = lastBar.close;
      }
      const parts = [`月K ${n} 根（${first}~${last}）`];
      if (close != null) parts.push(`最新月收盘${fmt(close)}`);
      parts.push(`MA5 ${fmt(lastNum(m.ma5))}、MA10 ${fmt(lastNum(m.ma10))}、MA30 ${fmt(lastNum(m.ma30))}`);
      if (m.macd) parts.push(`月线MACD DIF ${fmt(lastNum(m.macd.dif))}、DEA ${fmt(lastNum(m.macd.dea))}、柱 ${fmt(lastNum(m.macd.hist))}`);
      const tl = pa.charts.trendline || (pa.falsification && pa.falsification.trendline);
      if (tl && typeof tl.value === 'number') parts.push(`月线趋势线 ${fmt(tl.value)}（${tl.broken ? '已跌破' : '未破'}；与边界卡同源）`);
      raw5 = parts.join('；');
    }

    // 成交密集区与价格引力（近3年）
    let raw6 = '暂无数据';
    const prof = (pa && pa.longTerm && pa.longTerm.profile) || (pa && pa.charts && pa.charts.profile) || null;
    if (prof && (prof.currentPrice != null || prof.abovePct != null || prof.belowPct != null)) {
      const parts = [];
      if (prof.currentPrice != null) parts.push(`现价${fmt(prof.currentPrice)}`);
      if (prof.abovePct != null) parts.push(`上方筹码${fmt(prof.abovePct)}%`);
      if (prof.belowPct != null) parts.push(`下方筹码${fmt(prof.belowPct)}%`);
      if (prof.resistance) parts.push(`上方阻力带${fmt(prof.resistance.low)}~${fmt(prof.resistance.high)}（${fmt(prof.resistance.pct)}%）`);
      if (prof.support) parts.push(`下方支撑带${fmt(prof.support.low)}~${fmt(prof.support.high)}（${fmt(prof.support.pct)}%）`);
      if (Array.isArray(prof.bins) && prof.bins.length) {
        const peaks = prof.bins
          .filter(b => b && typeof b.pct === 'number' && isFinite(b.pct) && b.low != null && b.high != null)
          .slice().sort((a, b) => b.pct - a.pct).slice(0, 3);
        if (peaks.length) parts.push('成交密集峰Top3：' + peaks.map(b => `${fmt(b.low)}~${fmt(b.high)}（${fmt(b.pct)}%）`).join('、'));
      }
      if (parts.length) raw6 = parts.join('；');
    }

    // 技术指标信号（七项 + technical.techScore/trendScore，路径在 technical 下）
    let raw7 = '暂无数据';
    if (signals) {
      const parts = [
        `趋势${signals.trend || '--'}`,
        `RSI信号${signals.rsiSignal || '--'}`,
        `MACD信号${signals.macdSignal || '--'}`,
        `KDJ信号${signals.kdjSignal || '--'}`,
        `布林位置${signals.bollPosition || '--'}`,
        `量能${signals.volumeTrend || '--'}（量比${signals.volumeRatio != null ? fmt(signals.volumeRatio) : '--'}）`,
      ];
      if (tech.techScore != null) parts.push(`技术评分${tech.techScore}`);
      if (tech.trendScore != null) parts.push(`趋势评分${tech.trendScore}`);
      raw7 = parts.join('；');
    }

    // MACD 指标
    let raw8 = '暂无数据';
    if (signals && (signals.macdSignal || (ind.macd && (ind.macd.dif != null || ind.macd.signal != null || ind.macd.histogram != null)))) {
      const parts = [`信号${signals.macdSignal || '--'}`];
      if (ind.macd) parts.push(`DIF ${fmt(ind.macd.dif)}、DEA ${fmt(ind.macd.signal)}、柱 ${fmt(ind.macd.histogram)}`);
      if (signals) parts.push(this._macdConclusion(signals, ind));
      raw8 = parts.join('；');
    }

    // RSI (14)
    let raw9 = '暂无数据';
    if (signals && (signals.rsiSignal || ind.rsi != null)) {
      const parts = [`信号${signals.rsiSignal || '--'}`, `RSI(14) ${fmt(ind.rsi)}`];
      if (signals) parts.push(this._rsiConclusion(signals, ind));
      raw9 = parts.join('；');
    }

    // KDJ 指标
    let raw10 = '暂无数据';
    if (signals && (signals.kdjSignal || ind.kdj)) {
      const parts = [`信号${signals.kdjSignal || '--'}`];
      if (ind.kdj) parts.push(`K ${fmt(ind.kdj.k)}、D ${fmt(ind.kdj.d)}、J ${fmt(ind.kdj.j)}`);
      if (signals) parts.push(this._kdjConclusion(signals, ind));
      raw10 = parts.join('；');
    }

    // 布林带 + 均线
    let raw11 = '暂无数据';
    if (signals && (signals.bollPosition || ind.boll || ind.ma5 != null || ind.ma20 != null)) {
      const parts = [`布林位置${signals.bollPosition || '--'}`];
      if (ind.boll) parts.push(`上轨${fmt(ind.boll.upper)}、中轨${fmt(ind.boll.middle)}、下轨${fmt(ind.boll.lower)}`);
      parts.push(`MA5 ${fmt(ind.ma5)}、MA10 ${fmt(ind.ma10)}、MA20 ${fmt(ind.ma20)}、MA60 ${fmt(ind.ma60)}、MA120 ${fmt(ind.ma120)}`);
      if (signals && signals.bollPosition) parts.push(this._bollConclusion(signals));
      raw11 = parts.join('；');
    }

    // 成交量分析（只拼接 #volumeAnalysis 已展示字段，不重算）
    let raw12 = '暂无数据';
    if (signals) {
      const parts = [`成交量趋势${signals.volumeTrend || '--'}`, `量比${signals.volumeRatio != null ? fmt(signals.volumeRatio) : '--'}`];
      if (ind.rsi != null) parts.push(`RSI(14) ${fmt(ind.rsi)}`);
      if (ind.macd && ind.macd.histogram != null) parts.push(`MACD柱 ${fmt(ind.macd.histogram)}`);
      if (ind.ma5 != null) parts.push(`MA5 ${fmt(ind.ma5)}`);
      if (ind.ma20 != null) parts.push(`MA20 ${fmt(ind.ma20)}`);
      if (ind.ma60 != null) parts.push(`MA60 ${fmt(ind.ma60)}`);
      if (ind.boll && ind.boll.upper != null) parts.push(`布林上轨 ${fmt(ind.boll.upper)}`);
      raw12 = parts.join('；');
    }

    const cards = [
      { label: '①长期趋势定性', raw: this._techSummaryClipRaw(raw1) },
      { label: '②短期动向预判', raw: this._techSummaryClipRaw(raw2) },
      { label: '③长短周期协调性评估', raw: this._techSummaryClipRaw(raw3) },
      { label: '④趋势延续与反转的量化边界', raw: this._techSummaryClipRaw(raw4) },
      { label: '月线趋势结构（长期视角）', raw: this._techSummaryClipRaw(raw5) },
      { label: '成交密集区与价格引力（近3年）', raw: this._techSummaryClipRaw(raw6) },
      { label: '技术指标信号', raw: this._techSummaryClipRaw(raw7) },
      { label: 'MACD 指标', raw: this._techSummaryClipRaw(raw8) },
      { label: 'RSI (14)', raw: this._techSummaryClipRaw(raw9) },
      { label: 'KDJ 指标', raw: this._techSummaryClipRaw(raw10) },
      { label: '布林带 + 均线', raw: this._techSummaryClipRaw(raw11) },
      { label: '成交量分析', raw: this._techSummaryClipRaw(raw12) },
    ];
    return { cards, context };
  },

  /** 技术面总结卡渲染：LLM 正文/单卡解读一律 textContent，绝不直喂 innerHTML */
  _paintTechSummary() {
    const body = document.getElementById('techSummaryBody');
    const note = document.getElementById('techSummaryNote');
    const btn = document.getElementById('techSummaryRegenBtn');
    const details = document.getElementById('techCardReads');
    const readsBody = document.getElementById('techCardReadsBody');
    if (!body) return;
    const packed = this._collectTechCards(this.currentData || {});
    const valid = this._countSubstantiveTechCards(packed.cards);
    const missing = Math.max(0, packed.cards.length - valid);
    const st = this._techSummaryState || { status: 'loading' };
    const hasOverall = !!(st && st.overall);
    const settled = this._techSummaryPaSettled === true;
    const inFlight = this._techSummaryInFlight === true || st.status === 'loading';

    if (btn) {
      if (inFlight) { btn.disabled = true; btn.textContent = '生成中…'; }
      else if (!settled || valid < 3) { btn.disabled = true; btn.textContent = '生成技术面总结'; }
      else { btn.disabled = false; btn.textContent = hasOverall ? '重新生成' : (st.status === 'fail' ? '重试' : '生成技术面总结'); }
      btn.title = !settled ? '价格行为卡加载中' : (valid < 3 ? '有效卡片不足 3 张' : '点击后调用火山本地模型两阶段生成');
      btn.onclick = () => this._triggerTechCardSummary();
    }

    body.innerHTML = '';
    const appendText = (cls, text) => {
      const el = document.createElement('div');
      el.className = cls;
      el.textContent = text;
      body.appendChild(el);
      return el;
    };
    if (st.status === 'loading' && !hasOverall) {
      appendText('tech-summary-loading', '正在读取已存的技术面总结…');
    } else if (hasOverall) {
      const p = document.createElement('div');
      p.className = 'tech-summary-text';
      p.textContent = String(st.overall);
      body.appendChild(p);
      if (st.status === 'fail' && st.message) {
        appendText('tech-summary-fail', '总结生成失败：' + st.message + '（已保留旧总结，可点击重试）');
      }
      if (missing > 0) appendText('tech-summary-gap', missing + ' 张卡暂无数据');
    } else if (st.status === 'empty') {
      appendText('tech-summary-empty', '这份总结还没生成过（打开页面不消耗额度，点按钮才生成）');
      if (missing > 0) appendText('tech-summary-gap', missing + ' 张卡暂无数据');
    } else if (st.status === 'fail') {
      appendText('tech-summary-fail', '总结生成失败：' + (st.message || '未知错误') + '，可点击重试');
      if (missing > 0) appendText('tech-summary-gap', missing + ' 张卡暂无数据');
    } else if (!settled) {
      appendText('tech-summary-empty', '价格行为卡加载中，加载完成后可生成技术面总结');
      if (missing > 0) appendText('tech-summary-gap', missing + ' 张卡暂无数据');
    }

    if (note) {
      if (st.status === 'ok' && st.expired) {
        note.innerHTML = this._freshnessNoteHtml({ expired: true, reason: st.reason, freshness: st.freshness }, {});
      } else if (st.status === 'ok' && st.freshness) {
        note.innerHTML = this._freshnessNoteHtml({ expired: false, freshness: st.freshness }, {});
      } else if (!settled) {
        note.textContent = '价格行为卡加载中…';
      } else if (valid < 3) {
        note.textContent = '有效卡片不足 3 张，至少 3 张卡有内容后才能生成';
      } else {
        note.textContent = '';
      }
    }

    const cards = Array.isArray(st.cards) ? st.cards : [];
    if (details && readsBody) {
      if (cards.length && hasOverall) {
        details.style.display = '';
        readsBody.innerHTML = '';
        for (const c of cards) {
          const row = document.createElement('div');
          row.className = 'tech-card-read';
          const lb = document.createElement('span');
          lb.className = 'tech-cr-label';
          lb.textContent = String((c && c.label) || '');
          const tx = document.createElement('span');
          tx.className = 'tech-cr-text';
          tx.textContent = String((c && c.summary) || '暂无单卡解读');
          row.appendChild(lb);
          row.appendChild(tx);
          readsBody.appendChild(row);
        }
      } else {
        details.style.display = 'none';
        readsBody.innerHTML = '';
      }
    }
  },

  /** 只读缓存入口：打开/切换股票只 GET，URL 不带 cardsHash；任何过期/空态都不自动 POST */
  async loadTechCardSummary(data) {
    const d = (data && typeof data === 'object') ? data : (this.currentData || {});
    const symbol = String((d && d.symbol) || this.currentSymbol || '');
    if (!symbol) return;
    if (this._techSummarySymbol !== symbol) {
      this._techSummarySymbol = symbol;
      this._techSummaryState = null;
      this._techSummaryInFlight = false;
    }
    this._techSummarySymbol = symbol;
    if (this._techSummaryInFlight) { this._paintTechSummary(); return; }
    if (this._techSummaryState && (this._techSummaryState.status === 'ok' || this._techSummaryState.status === 'empty')) {
      this._paintTechSummary();
      return;
    }
    this._techSummaryState = { status: 'loading' };
    this._techSummaryInFlight = true;
    this._paintTechSummary();
    try {
      // [第73条] 一期 GET 不传输入指纹（D2①）；只读缓存，不耗额度
      const r = await fetch('/api/ai/tech-card-summary/' + encodeURIComponent(symbol));
      const j = await r.json();
      if (this._techSummarySymbol !== symbol) return;
      if (j && j.success && j.overall) {
        this._techSummaryState = {
          status: 'ok', overall: j.overall, cards: Array.isArray(j.cards) ? j.cards : [], cached: true,
          expired: j.expired === true, reason: j.reason || '', freshness: j.freshness || null,
        };
      } else {
        this._techSummaryState = { status: 'empty' };
      }
    } catch (e) {
      if (this._techSummarySymbol !== symbol) return;
      console.warn('[技术面总结] 读缓存失败：', e && e.message);
      this._techSummaryState = { status: 'empty' };
    } finally {
      if (this._techSummarySymbol === symbol) {
        this._techSummaryInFlight = false;
        this._paintTechSummary();
      }
    }
  },

  /** 唯一 POST 入口：只由用户点击「生成/重新生成」按钮调用 */
  async _triggerTechCardSummary() {
    const symbol = this.currentSymbol;
    if (!symbol || this._techSummaryInFlight) return;
    if (!this._techSummaryPaSettled) return;
    const packed = this._collectTechCards(this.currentData || {});
    if (this._countSubstantiveTechCards(packed.cards) < 3) return;
    if (this._techSummarySymbol !== symbol) this._techSummarySymbol = symbol;
    const prev = this._techSummaryState || {};
    this._techSummaryState = {
      status: 'loading', overall: prev.overall || '', cards: Array.isArray(prev.cards) ? prev.cards : [],
      expired: false, freshness: prev.freshness || null,
    };
    this._techSummaryInFlight = true;
    this._paintTechSummary();
    try {
      const r = await fetch('/api/ai/tech-card-summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol, stockName: packed.context.stockName, cards: packed.cards,
          context: packed.context, force: true,
        }),
      });
      const j = await r.json();
      if (this._techSummarySymbol !== symbol) return;
      if (j && j.success && j.overall) {
        this._techSummaryState = {
          status: 'ok', overall: j.overall, cards: Array.isArray(j.cards) ? j.cards : [], cached: !!j.cached,
          expired: false, reason: 'within-ttl',
          freshness: j.date ? { asOf: j.date } : null,
        };
      } else {
        const msg = (j && (j.message || j.error)) || '总结生成失败';
        this._techSummaryState = {
          status: 'fail', message: msg, overall: prev.overall || '',
          cards: Array.isArray(prev.cards) ? prev.cards : [], expired: false, freshness: prev.freshness || null,
        };
        console.warn('[技术面总结] 生成失败：', msg);
      }
    } catch (e) {
      if (this._techSummarySymbol !== symbol) return;
      console.warn('[技术面总结] 生成异常：', e && e.message);
      this._techSummaryState = {
        status: 'fail', message: (e && e.message) || '网络异常', overall: prev.overall || '',
        cards: Array.isArray(prev.cards) ? prev.cards : [], expired: false, freshness: prev.freshness || null,
      };
    } finally {
      if (this._techSummarySymbol === symbol) {
        this._techSummaryInFlight = false;
        this._paintTechSummary();
      }
    }
  },

  // ---- Fundamental tab ----
  renderFundamental(data) {
    const { fundamental, companyType } = data;
    if (!fundamental || fundamental.error) {
      document.getElementById('fundScoreBreakdown').innerHTML = '<p style="color:var(--text-secondary);text-align:center;padding:40px;">暂无基本面数据</p>';
      return;
    }

    // Company type badge
    const badgeEl = document.getElementById('fundCompanyTypeBadge');
    if (badgeEl && companyType) {
      badgeEl.className = 'company-type-badge ' + (companyType.type || 'balanced');
      badgeEl.innerHTML = `${companyType.typeIcon || ''} ${companyType.typeName || ''} — ${companyType.focusText || ''}`;
      badgeEl.style.display = 'inline-flex';
    } else if (badgeEl) {
      badgeEl.style.display = 'none';
    }

    // Score breakdown
    const scores = fundamental.scores || {};
    const colors = { valuation: '#3b82f6', profitability: '#f59e0b', growth: '#22c55e', health: '#8b5cf6' };
    let breakdownHTML = '';
    for (const [key, val] of Object.entries(scores)) {
      const pct = (val.score / val.max) * 100;
      const color = colors[key] || '#3b82f6';
      breakdownHTML += `
        <div class="score-bar-item">
          <div class="score-bar-header">
            <span class="score-bar-label">${val.label}</span>
            <span class="score-bar-value">${val.score}/${val.max}</span>
          </div>
          <div class="score-bar-track">
            <div class="score-bar-fill" style="width:${pct}%;background:${color}"></div>
          </div>
        </div>
      `;
    }
    document.getElementById('fundScoreBreakdown').innerHTML = breakdownHTML;

    // Metrics table
    const m = fundamental.metrics || {};
    const qf = data.quote?.fundamentals || {};
    const finLabel = qf.reportPeriod || qf.reportDate || '';
    const priceDate = data.quote?.date || '—';
    const comp = data.comparison || {};
    const pctOf = comp.percentiles || {};
    const ind = comp.industryAvg || {};
    const ocfLabel = qf.operatingCashFlowPeriodName || finLabel || '';
    // 去年同期：按「去年同月日」报告期精确匹配（zyzbHistory 为降序多期序列，最新在前）。
    // 20260909j 修复：原 zyzb[zyzb.length-2] 在降序序列中取到的是接近最早期的数据（如 300319 实际取到 2024-09-30 的值），并非去年同期。
    const zyzb = Array.isArray(qf.zyzbHistory) ? qf.zyzbHistory : [];
    const latestZyzb = zyzb.length ? zyzb[0] : null;
    const priorYoy = (() => {
      if (!latestZyzb) return null;
      const ld = String(latestZyzb.REPORT_DATE || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}/.test(ld)) return null;
      const tgt = (parseInt(ld.slice(0, 4), 10) - 1) + ld.slice(4);
      return zyzb.find(x => String(x.REPORT_DATE || '').slice(0, 10) === tgt) || null;
    })();
    // 20261102a（用户指令：指标优先最新单季口径）：单季同比优先——DJD_* 为东财主要指标行内自带「单季同比」字段，
    // 缺失时回退报告期累计同比（*_TZ），与 lib/fundamentalScore/analysis/metricAnalysis 同口径。
    const parsePct = (v) => { const n = parseFloat(v); return (v == null || isNaN(n)) ? null : n; };
    const yoyRaw = (row, sqKey, cumKey) => (row == null) ? null : (row[sqKey] != null ? row[sqKey] : row[cumKey]);
    const priorRevenueYoy = priorYoy && !isNaN(parseFloat(yoyRaw(priorYoy, 'DJD_TOI_YOY', 'TOTALOPERATEREVETZ'))) ? parsePct(yoyRaw(priorYoy, 'DJD_TOI_YOY', 'TOTALOPERATEREVETZ')) : null;
    const priorProfitYoy = priorYoy && !isNaN(parseFloat(yoyRaw(priorYoy, 'DJD_DPNP_YOY', 'PARENTNETPROFITTZ'))) ? parsePct(yoyRaw(priorYoy, 'DJD_DPNP_YOY', 'PARENTNETPROFITTZ')) : null;
    // ROE 去年同期：优先与当前值同口径的 TTM（取数层 roeTtmPrev）；无则回退同期披露加权 ROE(ROEJQ)，文字明确标注口径
    const priorRoeTtm = (typeof qf.roeTtmPrev === 'number') ? qf.roeTtmPrev : null;
    const priorRoeJQ = priorYoy && !isNaN(parseFloat(priorYoy.ROEJQ)) ? parseFloat(priorYoy.ROEJQ) : null;
    const priorRoeTxt = priorRoeTtm != null
      ? `去年同期(TTM同口径) ${priorRoeTtm.toFixed(2)}%`
      : (priorRoeJQ != null ? `去年同期(同期加权) ${priorRoeJQ.toFixed(2)}%` : null);
    // 扣非净利润同比：与营收/归母同源，取自东财 ZYZBAjaxNew 主要指标（zyzbHistory.KCFJCXSYJLRTZ）
    // ★ 20260923m 修复：去年同期原先取 `zyzb[zyzb.length - 2]`（降序序列的倒数第二项 ≈ 接近最早的一期），
    //   与上方 priorYoy / priorRevenueYoy / priorProfitYoy 的「去年同期·同报告期」口径不一致。
    //   实证 长江证券 000783：最新期 2026-06-30 扣非同比 +84.93%，去年同期应为 2025-06-30 的 +123.28%；
    //   旧写法却取到 2024-09-30 的 +21.06% → 左卡显示「去年同期 21.06%」，而右卡「指标分析」/「判定依据」
    //   显示「去年同期 123.3%」，同一只股票同一指标两处打架。
    //   现统一改用 priorYoy（同上「去年同月日报告期」精确匹配），与 lib/metricAnalysis.js `samePeriodPair`、
    //   lib/analysis.js `samePeriodYoY`、lib/fundamentalScore.js `yoyPair` 三处保持同一口径。
    //   20261102a：扣非去年同期同样「单季优先」（DJD_DEDUCTDPNP_YOY），缺失回退累计 KCFJCXSYJLRTZ。
    const priorDedYoy = priorYoy ? parsePct(yoyRaw(priorYoy, 'DJD_DEDUCTDPNP_YOY', 'KCFJCXSYJLRTZ')) : null;
    // 数据期标注：报表指标引用具体财报期；估值类为 TTM；股息率为历史分红（均非财报期）
    const stmtPeriod = finLabel ? '财报 ' + finLabel : '';
    const valPeriod = 'TTM';
    const divPeriod = 'TTM·分红';
    const ocflowPeriod = ocfLabel ? '财报 ' + ocfLabel : stmtPeriod;
    // 20261117a 任务卡 #018：商誉（最新一期资产负债表，分母=归母净资产）
    // 取不到时显示 -- 并沿用缺失规则；「没有商誉」backend 给数值 0 / 占比 0%，此处必须显示 0.00 而非 --。
    const gwData = data.goodwill || null;
    const gwOk = !!(gwData && gwData.available && gwData.ratio != null && gwData.goodwillYi != null);
    const gwValue = gwOk
      ? Number(gwData.goodwillYi).toFixed(2) + '亿 · 占净资产 ' + Number(gwData.ratio).toFixed(2) + '%'
      : '--';
    const gwPrior = (gwOk && gwData.priorRatio != null) ? '去年同期 ' + Number(gwData.priorRatio).toFixed(2) + '%' : null;
    const gwPeriod = (gwOk && gwData.date) ? ('财报 ' + gwData.date) : '';
    // PEG 有效 = 有值且取数日在 400 天内；过期口径（如圣湘生物停在 2020-12-31）不当作当前信号
    const pegOk = m.peg > 0 && pegFresh(m.pegDate);
    const rows = [
      // ★ 20260923l：估值三项由 `m.pe?.toFixed(2)` 改为「真值判定」——与右卡「指标分析」统一 0/-- 口径
      //   （0 的 PE/PB/PS 不是可信数值，属兜底哨兵 → 显示 `--` 而非 `0.00`）。
      ['市盈率(PE·TTM)', m.pe ? m.pe.toFixed(2) : '--', `PE(TTM) · 总市值 ÷ 近12个月归母净利（滚动12个月，随行情每日更新，不绑定财报期） · 来源：${qf.peSource || '行情数据'}`, { indKey: 'pe', pctKey: 'pe' }, valPeriod],
      ['市净率(PB)', m.pb ? m.pb.toFixed(2) : '--', `PB · 股价 ${priceDate} ÷ 每股净资产${finLabel ? '(财报 ' + finLabel + ')' : ''} · 来源：${qf.pbSource || '行情数据'}`, { indKey: 'pb', pctKey: 'pb' }, valPeriod],
      [(qf.psSource && String(qf.psSource).indexOf('PS_TTM') >= 0) ? '市销率(PS·TTM)' : '市销率(PS)', m.ps ? m.ps.toFixed(2) : '--', (qf.psSource && String(qf.psSource).indexOf('PS_TTM') >= 0) ? `PS(TTM) · 总市值 ÷ 近12个月营收（滚动12个月，随行情更新） · 来源：${qf.psSource || '东方财富估值(PS_TTM)'}` : `PS · 总市值 ÷ 最新一期营收（财报 ${finLabel}，单期口径非TTM） · 来源：${qf.psSource || '本地计算'}`, { indKey: null, pctKey: 'ps' }, (qf.psSource && String(qf.psSource).indexOf('PS_TTM') >= 0) ? valPeriod : stmtPeriod],
      // [任务卡 #061/#064] PEG 取东财估值口径(m.peg)；PE(TTM)口径仅放悬停说明，不与本卡腾讯 PE 并列。
      // 取数失败 m.peg<=0，或取数日超过 400 天（过期口径）→ 一律 '--' 并说明原因，不把旧值当当前信号。
      ['PEG', pegOk ? m.peg.toFixed(2) : '--',
        pegOk
          ? `PEG = PE(TTM) ÷ 盈利增长率 · 东财估值口径（取数日 ${m.pegDate || '—'}）${m.pegPeTtm > 0 ? `，该口径 PE(TTM)=${m.pegPeTtm.toFixed(2)}` : ''} · 来源：${m.pegSource || '东方财富估值'}（此 PE 与本卡腾讯 PE 口径不同，仅用于说明 PEG 出处，勿并列比较）`
          : (m.peg > 0
            ? `PEG · 东财取数日停在 ${m.pegDate}，距今已超过 400 天，属过期口径，不作为当前估值信号，显示「--」`
            : 'PEG · 数据源暂未提供有效值（取数失败或个股亏损/无增速），显示「--」，本工具不做估算'),
        { indKey: null, pctKey: null }, pegOk ? (m.pegDate || '--') : '--'],
      ['ROE', m.roe ? m.roe.toFixed(2) + '%' : '--',
        qf.roeTtm != null
          ? `ROE(TTM) = 近12个月归母净利 ÷ 期末归母净资产（滚动12个月，与深度分析 ROE 走势图同源一致） · 来源：${qf.roeSource || '东方财富财报'}`
          : `ROE · 归母净利润 ÷ 净资产${finLabel ? '(财报 ' + finLabel + ')' : ''} · 来源：${qf.roeSource || '财报数据'}`,
        { indKey: 'roe', pctKey: 'roe', prior: priorRoeTxt }, qf.roeTtm != null ? valPeriod : stmtPeriod],
      ['毛利率', m.grossMargin ? m.grossMargin.toFixed(2) + '%' : '--',
        qf.grossMarginTtm != null
          ? `毛利率(TTM) = 近12个月毛利额 ÷ 近12个月营收（滚动12个月） · 来源：${qf.reportSource || '东方财富财报'}`
          : `毛利率 · 来源：${qf.reportSource || '东方财富财报'}${finLabel ? ' · 财报 ' + finLabel : ''}`,
        { indKey: null, pctKey: 'grossMargin' }, qf.grossMarginTtm != null ? valPeriod : stmtPeriod],
      ['净利率', m.netMargin ? m.netMargin.toFixed(2) + '%' : '--',
        qf.netMarginTtm != null
          ? `净利率(TTM) = 近12个月净利额 ÷ 近12个月营收（滚动12个月） · 来源：${qf.reportSource || '东方财富财报'}`
          : `净利率 · 来源：${qf.reportSource || '东方财富财报'}${finLabel ? ' · 财报 ' + finLabel : ''}`,
        { indKey: null, pctKey: 'netMargin' }, qf.netMarginTtm != null ? valPeriod : stmtPeriod],
      ['营收增长', m.revenueGrowth ? m.revenueGrowth.toFixed(2) + '%' : '--', `营收同比增长（单季优先，缺单季回退累计口径） · 来源：${qf.reportSource || '东方财富财报'}${finLabel ? ' · 财报 ' + finLabel : ''}`, { indKey: null, pctKey: 'revenueGrowth', prior: priorRevenueYoy != null ? `去年同期单季 ${priorRevenueYoy.toFixed(2)}%` : null }, finLabel ? '财报 ' + finLabel + ' · 单季优先' : ''],
      ['归母净利润', m.profitGrowth ? m.profitGrowth.toFixed(2) + '%' : '--', `归母净利润同比增长（单季优先，缺单季回退累计口径） · 来源：${qf.reportSource || '东方财富财报'}${finLabel ? ' · 财报 ' + finLabel : ''}`, { indKey: null, pctKey: 'profitGrowth', prior: priorProfitYoy != null ? `去年同期单季 ${priorProfitYoy.toFixed(2)}%` : null }, finLabel ? '财报 ' + finLabel + ' · 单季优先' : ''],
      ['扣非净利润增长', m.deductedProfitGrowth ? m.deductedProfitGrowth.toFixed(2) + '%' : '--', `扣非归母净利润同比增长（单季优先，缺单季回退累计口径） · 来源：东方财富财报${finLabel ? ' · 财报 ' + finLabel : ''}`, { indKey: null, pctKey: null, prior: priorDedYoy != null ? `去年同期单季 ${priorDedYoy.toFixed(2)}%` : null }, finLabel ? '财报 ' + finLabel + ' · 单季优先' : ''],
      ['资产负债率', m.debtToEquity ? m.debtToEquity.toFixed(2) + (m.debtMetricPct ? '%' : '') : '--', `资产负债率 · 来源：${qf.reportSource || '东方财富财报'}${finLabel ? ' · 财报 ' + finLabel : ''}`, { indKey: null, pctKey: 'debtToEquity' }, stmtPeriod],
      ['流动比率', m.currentRatio ? m.currentRatio.toFixed(2) : '--', `流动比率 · 来源：${qf.reportSource || '东方财富财报'}${finLabel ? ' · 财报 ' + finLabel : ''}`, { indKey: null, pctKey: 'currentRatio' }, stmtPeriod],
      ['股息率(TTM)', m.dividendYield ? m.dividendYield.toFixed(2) + '%' : '--', '股息率(TTM) = 近12个月已实施除息的每股分红合计 ÷ 当前股价（滚动12个月口径；无近12个月分红记录时回退最近完整年度） · 来源：东方财富分红数据', { indKey: null, pctKey: null }, divPeriod],
      ['每股经营现金流', m.operatingCashFlowPerShare ? m.operatingCashFlowPerShare.toFixed(2) : '--', `每股经营现金流 = 经营现金流净额 ÷ 总股本${ocfLabel ? ' · 财报 ' + ocfLabel : ''} · 来源：${qf.operatingCashFlowSource || '东方财富财报'}`, { indKey: null, pctKey: null }, ocflowPeriod],
      // ★ 20261117a #018：商誉固定在最下方，样式/字段结构/分析按钮与其他行完全一致。
      ['商誉', gwValue, gwOk
        ? `商誉 = 历史并购支付对价高于被收购方可辨认净资产公允价值的差额；主要来自非同一控制下企业合并（具体收购对象以财报附注为准，本工具不编造来源名称）。本值取${gwData.reportName || gwData.date}资产负债表，占总资产 ${gwData.assetRatio != null ? Number(gwData.assetRatio).toFixed(2) + '%' : '--'}、占归母净资产 ${Number(gwData.ratio).toFixed(2)}%。判定：>10% 利空、<5% 利好、5%~10%（含边界）中性；无商誉按 0% 利好。 · 来源：${gwData.source || '东方财富 F10 资产负债表'}`
        : `商誉取最新一期资产负债表；当前取数失败或归母净资产不可得，如实显示 --，不参与评分。 · 来源：东方财富 F10 资产负债表（zcfzbAjaxNew）`,
        { indKey: null, pctKey: null, prior: gwPrior }, gwPeriod],
    ];
    // ★ 20261029a：在「扣非净利润增长」之后条件插入「营运利润」(全个股) 与「NBV(新业务价值)」(保险股专属)。
    //   数据由 /api/analysis 下发（opProfit / insuranceNBV），取不到时整行不渲染（左右两卡一致，绝不编造）。
    {
      const _dedIdx = rows.findIndex(r => r[0] === '扣非净利润增长');
      const _ins = [];
      const opP = data.opProfit;
      // 20261102a（用户指令：指标优先最新单季口径）：营运利润优先展示最新单季（sqCur = 本期累计 − 上期累计，Q1 单季=累计），
      // 单季不可得（缺上期累计等）时如实回退累计并标注，绝不编造。
      const _opSqOk = !!(opP && opP.sqCur && typeof opP.sqCur.opProfitYi === 'number');
      if (opP && opP.cur && typeof opP.cur.opProfitYi === 'number') {
        _ins.push(['营运利润', _opSqOk ? opP.sqCur.opProfitYi.toFixed(2) + '亿' : opP.cur.opProfitYi.toFixed(2) + '亿',
          `营业利润 = 营业收入 − 营业成本 − 税金及附加 − 期间费用 + 投资收益等（利润表中段科目，未扣所得税/少数股东损益，与扣非净利润口径不同）${_opSqOk ? ' · 当前为<b>最新单季</b>（本期累计 − 上期累计差分）' : ' · 单季值不可得（缺上期累计），已如实回退<b>累计口径</b>'} · 来源：东方财富 F10 利润表 OPERATE_PROFIT`,
          { indKey: null, pctKey: null, prior: _opSqOk ? ((opP.sqPrev && typeof opP.sqPrev.opProfitYi === 'number') ? `去年同期单季 ${opP.sqPrev.opProfitYi.toFixed(2)}亿` : null) : ((opP.prev && typeof opP.prev.opProfitYi === 'number') ? `去年同期同报告期 ${opP.prev.opProfitYi.toFixed(2)}亿` : null) }, '财报 ' + opP.cur.date + (_opSqOk ? ' · 单季' : ' · 累计')]);
      }
      const nbvS = data.insuranceNBV;
      if (nbvS && typeof nbvS.valueYi === 'number') {
        _ins.push(['NBV(新业务价值)', nbvS.valueYi.toFixed(2) + '亿',
          `NBV = 新签保单未来可贡献利润的折现值（寿险新业务造血能力，保险股专属） · ${nbvS.periodText || ''}累计口径 · 来源：${nbvS.source || '备查库'}`,
          { indKey: null, pctKey: null, prior: (nbvS.prevValueYi != null) ? `去年同期同阶段 ${nbvS.prevLabel || ''} ${nbvS.prevValueYi.toFixed(2)}亿` : null }, nbvS.label ? ('报告期 ' + nbvS.label) : '']);
      }
      if (_ins.length) {
        if (_dedIdx >= 0) rows.splice(_dedIdx + 1, 0, ..._ins);
        else rows.push(..._ins);
      }
    }
    // 卡片级数据期说明（报表指标 vs 估值指标，避免把 TTM 误读为财报期）
    const periodNote = `报表指标引用：<b>${finLabel || '—'}</b>${qf.reportDate ? '（' + qf.reportDate + '）' : ''} · 来源 ${qf.reportSource || '东方财富财报'} ｜ 估值指标 PE/PS 为 TTM 滚动口径（截至 ${priceDate}）· PB 为最新报告期账面值 · 股息率为 TTM 口径（近12个月实际分红）`;
    // 指标行按信号着色：利好(红)/利空(绿)
    const sigMap = {};
    (data.signals?.signals || []).forEach(s => { sigMap[s.key] = s; });
    // ★ 20261103d：五维多数决统一判定——左卡徽标消费与右卡/顶栏同一 judgment（单一数据源）；
    //   多数决与信号判定冲突时 reason 已带「已按多数决为准」标注，悬停判定依据可见。
    (data.metricAnalysis?.metrics || []).forEach(mm => { if (mm && mm.key && mm.judgment) sigMap[mm.key] = mm.judgment; });
    const keyOf = (label) => ({ '市盈率(PE)': 'pe', '市盈率(PE·TTM)': 'pe', '市净率(PB)': 'pb', '市销率(PS)': 'ps', '市销率(PS·TTM)': 'ps', 'PEG': 'peg', 'ROE': 'roe', '毛利率': 'grossMargin', '净利率': 'netMargin', '营收增长': 'growth', '归母净利润': 'profitGrowth', '扣非净利润增长': 'dedProfitGrowth', '营运利润': 'opProfit', 'NBV(新业务价值)': 'nbv', '资产负债率': 'debt', '流动比率': 'currentRatio', '股息率': 'div', '股息率(TTM)': 'div', '每股经营现金流': 'ocf', '商誉': 'goodwill' }[label]);
    const metricsEl = document.getElementById('fundMetrics');
    const periodNoteHtml = `<div class="metrics-period-note">${periodNote}</div>`;
    metricsEl.innerHTML = periodNoteHtml + rows.map(r => {
      const s = keyOf(r[0]) ? sigMap[keyOf(r[0])] : null;
      const cls = s ? (s.signal === 'bull' ? ' sig-bull' : s.signal === 'bear' ? ' sig-bear' : ' sig-neutral') : '';
      const tag = s ? (s.signal === 'bull' ? '<span class="mr-tag bull">利好</span>' : s.signal === 'bear' ? '<span class="mr-tag bear">利空</span>' : '<span class="mr-tag neutral">中性</span>') : '';
      const help = METRIC_HELP[r[0]] ? `<span class="metric-help" data-help="${r[0]}" title="点击查看释义">?</span>` : '';
      const extra = r[3] || {};
      const extras = [];
      if (r[4]) extras.push(`<span class="mr-period">${r[4]}</span>`);
      if (extra.prior) extras.push(extra.prior);
      if (extra.indKey && ind[extra.indKey] != null && ind[extra.indKey] !== 0) {
        extras.push(`行业均值 ${Number(ind[extra.indKey]).toFixed(2)}${r[0] === 'ROE' ? '%' : ''}`);
      }
      if (extra.pctKey != null && pctOf[extra.pctKey] != null) {
        extras.push(`历史百分位 ${pctOf[extra.pctKey]}%`);
      }
      const extraHtml = extras.length ? `<div class="mr-extra">${extras.join(' · ')}</div>` : '';
      // ★ 20261013i：每个指标右侧加「分析」tab，点击展示右卡「指标分析」对应卡片（20261013j 按需单卡）。
      //   键口径：左卡 keyOf(label) ↔ 右卡 metricAnalysis.metrics[].key（同一套 14 键，单一权威）。
      // ★ 20261013j：激活态在渲染时按 this.activeMetricKey 直接带上——实时刷新/切股重渲染后不丢失。
      const jumpKey = keyOf(r[0]);
      const jump = jumpKey
        ? `<button type="button" class="metric-jump${this.activeMetricKey === jumpKey ? ' active' : ''}" data-key="${jumpKey}" title="查看「${r[0]}」的指标分析">分析<span class="metric-jump-arrow">▸</span></button>`
        : '';
      return `<div class="metric-row${cls}" title="${r[2] || ''}">
        <span class="mr-label">${r[0]}${help}</span>
        <span class="mr-value">${r[1] || '--'}${tag}${extraHtml}</span>
        ${jump}
      </div>`;
    }).join('');
    // 指标释义「?」图标：点击展开浮层
    metricsEl.querySelectorAll('.metric-help').forEach(el => {
      el.addEventListener('click', (e) => { e.stopPropagation(); this.showMetricHelp(el.dataset.help, el); });
    });
    // ★ 20261104m：「分析」tab 点击 → 在该指标行正下方展开行内分析面板（手风琴，与指标行同一水平），
    //   右卡「指标分析」同步显示当前项；再次点击同一 tab 收起（移除面板 + 右卡回空态）。
    //   右卡数据缺失时 toast 明示，不静默失败。
    metricsEl.querySelectorAll('.metric-jump').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const key = btn.dataset.key;
        if (!key) return;
        const next = (this.activeMetricKey === key) ? null : key; // 再次点击当前项 → 收起
        if (next && !document.querySelector('#metricAnalysis .ma-row[data-key="' + next + '"]')) {
          this.toast('该指标暂无分析数据', 'info', 2000);
          return;
        }
        this.showMetricAnalysis(next, next ? btn.closest('.metric-row') : null);
      });
    });

    // 指标分析（20260919a）：替代原「分析师评级」——对左侧「关键财务指标」做确定性五维对比 + 判定依据
    const maEl = document.getElementById('metricAnalysis');
    if (maEl) maEl.innerHTML = this.renderMetricAnalysis(data.metricAnalysis, this.activeMetricKey); // 20261104l：按需单卡，激活态重渲染不丢

    // ★ 20261104m：重渲染（实时刷新/切股）后恢复行内展开面板——分析内容与所点指标行同水平的
    //   展开状态在 DOM 重建后会丢失，按 activeMetricKey 重新展开到对应行下方；指标已不存在时清空选择。
    if (this.activeMetricKey) {
      const kEl = metricsEl.querySelector('.metric-jump[data-key="' + this.activeMetricKey + '"]');
      if (kEl) {
        this.showMetricAnalysis(this.activeMetricKey, kEl.closest('.metric-row'));
      } else {
        this.activeMetricKey = null;
      }
    }

    // 基本面结论 + 评分明细 + 关键指标概况 + 论证过程（20261117c #020：整卡上移，内容扩写）
    const fc = this.buildFundamentalConclusion(fundamental, data, rows);
    const fcEl = document.getElementById('fundConclusion');
    if (fcEl && fc) {
      fcEl.style.display = '';
      const hasR = !!(fc.reasoning && fc.reasoning.length > 0);
      const toneCls = (t) => (t === 'bull' || t === 'bear' || t === 'neutral' || t === 'na') ? t : 'na';
      let html = `<h3>📋 基本面结论</h3><div class="section-conclusion">
        <div class="sc-summary"><span class="sc-icon">📌</span><span>${fc.conclusion}</span></div>
        <div class="fc-block-title">评分明细</div>
        <div class="fc-score-grid">${(fc.scoreRows || []).map(r => `<div class="fc-score-row"><span class="fc-score-label">${r.label}</span><span class="fc-score-val">${r.score}/${r.max}</span><span class="fc-score-word ${toneCls(r.tone)}">${r.word}</span></div>`).join('')}</div>
        <div class="fc-block-title">关键财务指标</div>
        <div class="fc-metric-grid">${(fc.metricRows || []).map(r => `<div class="fc-metric-row"><span class="fc-metric-name">${r.label}</span><span class="fc-metric-val">${r.value}</span><span class="fc-metric-word ${toneCls(r.tone)}">${r.word}</span></div>`).join('')}</div>
        <div class="fc-plain">${fc.plain}</div>`;
      if (hasR) {
        html += `<button type="button" class="sc-toggle" id="fundToggle">查看论证过程 ▾</button>`;
        html += `<div class="sc-reasoning hidden" id="fundReasoning">${fc.reasoning.map(r => `<div class="sc-reason-item">• ${r}</div>`).join('')}</div>`;
      }
      html += '</div>';
      fcEl.innerHTML = html;
      if (hasR) {
        const btn = document.getElementById('fundToggle');
        const re = document.getElementById('fundReasoning');
        btn.addEventListener('click', () => {
          const hidden = re.classList.toggle('hidden');
          btn.textContent = hidden ? '查看论证过程 ▾' : '收起论证过程 ▴';
        });
      }
    } else if (fcEl) {
      fcEl.style.display = 'none';
    }

    // 全局兜底提示：有指标无法取值时，弹窗告知用户（不改动版面/字体/颜色，仅复用既有 toast 浮层）
    if (fundamental.notice) {
      setTimeout(() => this.toast(fundamental.notice, 'info', 8000), 600);
    }
  },

  // 指标分析渲染（20260919a）：替代原「分析师评级」
  // 展示每只关键财务指标的「当前值 + 五维对比（同比/环比/行业均值/历史百分位/边际变化）+ 判定依据」
  // ★ 20261104l（用户澄清指令，回退 20261104k 全量展示）：恢复按需单卡展示——右卡默认只显示与
  //   左卡选中指标对应的一张，其他指标默认隐藏（ma-hidden）；activeKey 由 showMetricAnalysis 维护
  //   （this.activeMetricKey），实时刷新 / 切股后重渲染仍保持用户当前选择的指标。
  // ★ 20261104m（用户澄清第二轮）：单卡 HTML 抽成 renderMetricAnalysisCard 共用生成器——
  //   右卡与左卡「行内展开面板」同一结构（单一数据源），见 showMetricAnalysis。
  renderMetricAnalysis(data, activeKey) {
    if (!data || !Array.isArray(data.metrics) || !data.metrics.length) {
      return '<p style="color:var(--text-secondary);padding:12px 0;">暂无指标分析数据</p>';
    }
    const esc = (s) => this.escapeHtml(String(s == null ? '' : s));
    const rows = data.metrics.map(m => {
      // ★ 20261104l：非当前查看项默认隐藏（按需单卡展示）
      const isActive = !!activeKey && m.key === activeKey;
      return `<div class="ma-row${isActive ? '' : ' ma-hidden'}" data-key="${esc(m.key || '')}">${this.renderMetricAnalysisCard(m)}</div>`;
    }).join('');
    const emptyHtml = `<div class="ma-empty${activeKey ? ' hidden' : ''}">👈 点击左侧「关键财务指标」任一指标右侧的「分析 ▸」，在该指标行下方查看五维对比与判定依据；再次点击同一 tab 可收起。</div>`;
    return `<div class="ma-note">${esc(data.note || '')}</div>${emptyHtml}${rows}`;
  },

  // ★ 20261104m：指标分析单卡 HTML 生成器（右卡 .ma-row 内体与左卡行内展开面板共用，单一数据源）。
  //   注意：外层 .ma-row 容器（含 data-key 与 ma-hidden 状态）由调用方拼接，本方法只生成卡体内容。
  renderMetricAnalysisCard(m) {
    const esc = (s) => this.escapeHtml(String(s == null ? '' : s));
    const sigBadge = (signal) => {
      const map = { bull: ['利好', 'ma-bull'], bear: ['利空', 'ma-bear'], neutral: ['中性', 'ma-neutral'] };
      const sm = map[signal] || ['—', 'ma-neutral'];
      return `<span class="ma-badge ${sm[1]}">${sm[0]}</span>`;
    };
    const dimChip = (d) => {
      if (!d) return '';
      const sigCls = d.signal === 'bull' ? 'ma-dim-bull' : d.signal === 'bear' ? 'ma-dim-bear' : d.signal === 'neutral' ? 'ma-dim-neutral' : 'ma-dim-na';
      return `<div class="ma-dim ${sigCls}"><span class="ma-dim-label">${esc(d.label)}</span><span class="ma-dim-text">${esc(d.text)}</span></div>`;
    };
    const dims = m.dims || {};
    // 20261130a（03-指标体检 R1）：单季维度按需插入——只有指标自带 singleQ 才显示，
    // 避免给其余指标都渲染一个空 chip。位置紧跟「环比」，因为它是环比的单季口径版本。
    const dimOrder = [
      ['yoy', '同比'], ['qoq', '环比'],
      ...(dims.singleQ ? [['singleQ', '单季']] : []),
      ['industry', '行业均值'], ['pct', '历史百分位'], ['marginal', '边际变化'],
    ];
    const dimHtml = dimOrder.map(([k, label]) => {
      const d = Object.assign({ label }, dims[k] || {});
      return dimChip(d);
    }).join('');
    const j = m.judgment || {};
    return `
        <div class="ma-row-head">
          <span class="ma-row-label">${esc(m.label)}</span>
          <span class="ma-row-value">${esc(m.valueText)}</span>
          ${sigBadge(j.signal)}
        </div>
        <div class="ma-dims">${dimHtml}</div>
        <div class="ma-reason">${esc(j.reason || '—')}</div>
        ${m.note ? `<div class="ma-metric-note">📌 ${esc(m.note)}</div>` : ''}
      `;
  },

  // ★ 20261104m（用户澄清第二轮，核心改动）：分析内容与所点指标行**同一水平**——
  //   点击左卡「分析 ▸」时在该指标行正下方展开行内分析面板（手风琴，flex column 兄弟节点全宽），
  //   面板内容 = 右卡对应单卡的克隆（renderMetricAnalysisCard 同一结构），
  //   不再把页面滚动到上方右卡模块（l 版 scrollIntoView 回弹问题的根治）。
  //   右卡「指标分析」仍按需单卡同步显示当前项（用户在上方浏览时可见），key=null 收起回空态。
  //   当前选择维护在 this.activeMetricKey：实时刷新 / 切股后重渲染仍恢复展开，用户选择不丢。
  showMetricAnalysis(key, rowEl) {
    const maEl = document.getElementById('metricAnalysis');
    if (maEl) {
      const rows = maEl.querySelectorAll('.ma-row[data-key]');
      rows.forEach(r => {
        const isTarget = !!key && r.dataset.key === key;
        r.classList.toggle('ma-hidden', !isTarget);
      });
      const empty = maEl.querySelector('.ma-empty');
      if (empty) empty.classList.toggle('hidden', !!key);
    }
    // 左卡 tab 激活态同步（让用户看到当前展开的是哪一项）
    document.querySelectorAll('#fundMetrics .metric-jump').forEach(btn => {
      btn.classList.toggle('active', !!key && btn.dataset.key === key);
    });
    this.activeMetricKey = key || null;
    // 20261104m：行内展开面板——先移除旧面板（手风琴同时只展开一项），再在选中行下方插入
    document.querySelectorAll('.ma-inline-panel').forEach(p => p.remove());
    if (!key) return;
    const srcRow = maEl ? maEl.querySelector('.ma-row[data-key="' + key + '"]') : null;
    if (!srcRow) { this.toast('该指标暂无分析数据', 'info', 2000); return; }
    if (rowEl) {
      const panel = document.createElement('div');
      panel.className = 'ma-inline-panel';
      panel.appendChild(srcRow.cloneNode(true));
      rowEl.insertAdjacentElement('afterend', panel);
      // 面板紧邻点击行（同一水平），block:'nearest' 仅在面板底部超出视口时轻微下滚使其可见，不回弹
      panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      panel.classList.add('ma-flash');
      void panel.offsetWidth; // 强制重排，使重复点击也能重新触发闪烁动画
      window.setTimeout(() => panel.classList.remove('ma-flash'), 1800);
    }
  },

  // 指标释义浮层（点击指标标签后的「?」图标）
  showMetricHelp(key, anchor) {
    const info = METRIC_HELP[key];
    if (!info) return;
    let pop = document.getElementById('metricHelpPop');
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'metricHelpPop';
      pop.className = 'metric-help-pop';
      document.body.appendChild(pop);
      // 点击浮层外部或按 Esc 关闭
      document.addEventListener('click', (e) => {
        if (pop.classList.contains('show') && !pop.contains(e.target) && !(e.target.classList && e.target.classList.contains('metric-help'))) {
          pop.classList.remove('show');
        }
      });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') pop.classList.remove('show'); });
    }
    const isOpen = pop.classList.contains('show') && pop.dataset.key === key;
    if (isOpen) { pop.classList.remove('show'); return; } // 再次点击同一项则收起
    pop.dataset.key = key;
    pop.innerHTML = `<div class="mhp-title">${info.title}</div><div class="mhp-body">${info.body}</div>`;
    pop.classList.add('show');
    // 定位（图标下方，避免超出视口右边界）
    const r = anchor.getBoundingClientRect();
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    const vw = document.documentElement.clientWidth;
    let left = r.left + window.scrollX;
    let top = r.bottom + window.scrollY + 6;
    if (left + pw > window.scrollX + vw - 8) left = window.scrollX + vw - pw - 8;
    if (left < 8) left = 8;
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  },

  // 由基本面评分对象生成「结论 + 评分明细 + 关键指标概况 + 论证」（20261117c 任务卡 #020）
  // ★ 确定性代码拼装，零 LLM、零估算；所有数字直接复用左卡 rows 与评分对象，与页面其他位置同源。
  // ★ 用户裁决：保留「较弱」(C) 评级代号；评分明细默认展开；关键指标固定 6 条；原论证过程折叠保留。
  buildFundamentalConclusion(fund, data, rows) {
    if (!fund) return null;
    const { overall, rating, score, scores } = fund;
    const typeName = fund.companyTypeName || '均衡型';
    const pctOfScore = (v) => (v && typeof v.score === 'number' && typeof v.max === 'number' && v.max > 0)
      ? Math.round(v.score / v.max * 100) : null;
    const tierOf = (pct) => (pct == null) ? 'na' : (pct >= 70 ? 'high' : pct >= 45 ? 'mid' : 'low');

    // ── ① 一句话结论：保留评级代号，但把话说明白 ──
    const arr = Object.values(scores || {});
    let best = null, worst = null;
    if (arr.length) {
      const sorted = arr.slice().sort((a, b) => (pctOfScore(b) || 0) - (pctOfScore(a) || 0));
      best = sorted[0]; worst = sorted[sorted.length - 1];
    }
    const parts = [];
    parts.push(`${typeName}综合评级「${overall}」(${rating}，${score}/100)。`);
    if (best && worst && best !== worst) {
      const bp = pctOfScore(best), wp = pctOfScore(worst);
      parts.push(`说白了：${best.label}还可以（${bp}分），但${worst.label}拖了后腿（${wp}分）。`);
    }
    const conclusion = parts.join('');

    // ── ② 评分明细：四项默认展开，分数 + 大白话（与评分明细卡逐项同值）──
    const SCORE_WORDS = {
      valuation:     { high: '估值便宜',   mid: '估值适中',   low: '估值偏贵' },
      profitability: { high: '赚钱能力强', mid: '赚钱能力一般', low: '赚钱能力弱' },
      growth:        { high: '成长快',     mid: '成长一般',   low: '成长乏力' },
      health:        { high: '财务稳健',   mid: '财务尚可',   low: '财务偏紧' },
    };
    const TONE_OF_TIER = { high: 'bull', mid: 'neutral', low: 'bear', na: 'na' };
    const scoreRows = ['valuation', 'profitability', 'growth', 'health']
      .filter(k => scores && scores[k])
      .map(k => {
        const v = scores[k];
        const pct = pctOfScore(v);
        const tier = tierOf(pct);
        const word = (SCORE_WORDS[k] && SCORE_WORDS[k][tier]) || '数据不足，无法解读';
        return { key: k, label: v.label || k, score: v.score, max: v.max, pct, tone: TONE_OF_TIER[tier], word };
      });

    // ── ③ 关键财务指标概况：固定 6 条，数值复用左卡 rows，解读复用现有判定信号 ──
    const sigMap = {};
    const ma = (data && data.metricAnalysis && data.metricAnalysis.metrics) || [];
    ma.forEach(mm => { if (mm && mm.key && mm.judgment) sigMap[mm.key] = mm.judgment.signal; });
    const sg = (data && data.signals && data.signals.signals) || [];
    sg.forEach(s => { if (s && s.key && !sigMap[s.key]) sigMap[s.key] = s.signal; });

    const METRIC_WORDS = {
      pe:           { bull: '估值不贵',         bear: '估值偏贵',         neutral: '估值处于正常区间' },
      pb:           { bull: '股价接近或低于净资产', bear: '股价明显高于净资产', neutral: '股价与净资产比例正常' },
      roe:          { bull: '赚钱效率不错',       bear: '赚钱效率偏低',     neutral: '赚钱效率一般' },
      growth:       { bull: '营收扩张快',         bear: '营收增长乏力',     neutral: '营收增长平稳' },
      profitGrowth: { bull: '利润增长明显',       bear: '利润增长乏力',     neutral: '利润增长平稳' },
      debt:         { bull: '负债压力小',         bear: '负债压力偏大',     neutral: '负债水平正常' },
    };
    const KEY_ROWS = [
      { key: 'pe', label: '市盈率', match: ['市盈率'] },
      { key: 'pb', label: '市净率', match: ['市净率'] },
      { key: 'roe', label: 'ROE', match: ['ROE'] },
      { key: 'growth', label: '营收增长', match: ['营收增长'] },
      { key: 'profitGrowth', label: '归母净利润', match: ['归母净利润'] },
      { key: 'debt', label: '资产负债率', match: ['资产负债率'] },
    ];
    const rowList = Array.isArray(rows) ? rows : [];
    const metricRows = KEY_ROWS.map(cfg => {
      const row = rowList.find(r => Array.isArray(r) && cfg.match.some(x => String(r[0] || '').indexOf(x) >= 0));
      const value = row && row[1] != null && String(row[1]).trim() !== '' ? String(row[1]) : '--';
      const signal = sigMap[cfg.key];
      const hasValue = value !== '--';
      const words = METRIC_WORDS[cfg.key] || {};
      const word = !hasValue ? '数据不足，无法解读'
        : (words[signal] || '暂无明确判定，只列数值');
      return { key: cfg.key, label: (row && row[0]) || cfg.label, value, signal: signal || null, tone: hasValue ? (signal || 'na') : 'na', word };
    });

    // ── ④ 极简大白话收尾 ──
    const scorePct = (typeof score === 'number' && score > 0) ? score : null;
    const plain = (best && worst && scorePct != null)
      ? `一句话：${best.label}是亮点，${worst.label}是短板，整体基本面${tierOf(Math.round(scorePct)) === 'high' ? '不错' : tierOf(Math.round(scorePct)) === 'mid' ? '一般' : '偏弱'}。`
      : '一句话：基本面数据不完整，暂无法给出可靠解读。';

    // ── ⑤ 原「查看论证过程」折疊区保留（真实推导链，不由本次改写）──
    const reasoning = [];
    const dl = fund.dimensionLogic || {};
    const order = ['valuation', 'profitability', 'growth', 'health'];
    for (const k of order) {
      const v = scores && scores[k]; if (!v) continue;
      const pct = pctOfScore(v);
      const judge = pct == null ? '无法判断' : pct >= 70 ? '表现良好' : pct >= 45 ? '表现一般' : '表现偏弱';
      let line = `${v.label}：${v.score}/${v.max} 分（${pct}%），${judge}。`;
      if (dl[k] && dl[k].rule) line += ` 推导：${dl[k].rule}。`;
      reasoning.push(line);
    }
    return { conclusion, scoreRows, metricRows, plain, reasoning };
  },

  // 20261124a：行业分析 tab 上榜染色——按当前个股二级行业与首页四张单日榜单缓存刷新标签颜色。
  // 缓存缺失 / 无行业名 / 未上榜一律中性（移除两个 class），不报错、不伪造上榜。
  refreshIndustryTabRank() {
    const tab = document.querySelector('.tab[data-tab="industry"]');
    if (!tab) return;
    const industry = this.industryData && this.industryData.industry;
    const name = industry && industry.name ? industry.name : '';
    const tone = industryTabRankClass(name, this.lastMarketData, this.lastCapitalFlow);
    tab.classList.remove('tab-rank-up', 'tab-rank-down');
    if (tone) tab.classList.add(tone === 'up' ? 'tab-rank-up' : 'tab-rank-down');
  },

  // ---- Tab switching ----
  switchTab(tabName) {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    document.querySelector(`.tab[data-tab="${tabName}"]`).classList.add('active');
    document.getElementById(`tab-${tabName}`).classList.add('active');

    // Resize charts after tab switch
    setTimeout(() => {
      Object.values(Charts.instances).forEach(c => { try { c.resize(); } catch {} });
      Object.values(DeepCharts.instances).forEach(c => { try { c.resize(); } catch {} });
    }, 50);

    // 深度分析：仅当"当前股票"尚未加载时才转圈拉取；已加载则直接重渲染（issue2）
    if (tabName === 'deep') {
      if (this.currentSymbol && this.deepLoadedSymbol !== this.currentSymbol) {
        this.loadDeepAnalysis();
      } else if (this.deepData) {
        setTimeout(() => { try { DeepCharts.renderAll(this.deepData.sections, this.currentSymbol, this.currentData?.name); } catch (e) {} }, 100);
      }
    }

    // 资金量能：同上，按当前股票追踪（issue2）
    if (tabName === 'capital') {
      if (this.currentSymbol && this.capitalLoadedSymbol !== this.currentSymbol) {
        this.loadCapitalFlow();
      } else if (this.capitalData) {
        setTimeout(() => { try { CapitalCharts.renderAll(this.capitalData); } catch (e) {} }, 100);
      }
    }

    // 20261025l：个股记录——切到该 tab 时按当前股票拉取（同股已加载则模块内部跳过）
    if (tabName === 'stocklog' && typeof StockLog !== 'undefined' && this.currentSymbol) {
      StockLog.setStock(this.currentSymbol, this.currentData && this.currentData.name);
    }

    // 个股每日复盘（20261110e：替换原「策略」tab）
    if (tabName === 'stockreview' && typeof StockReviewUI !== 'undefined') {
      StockReviewUI.onTabSwitch(this.currentSymbol, this.currentData && this.currentData.name);
    }

    // 行业分析（按当前股票追踪）
    if (tabName === 'industry') {
      // 20261124a：切到本 tab 即按缓存榜单刷新染红/绿标示（缓存未就绪时保持中性）
      this.refreshIndustryTabRank();
      if (this.currentSymbol && this.industryLoadedSymbol !== this.currentSymbol) {
        this.loadIndustryAnalysis();
      } else if (this.industryData) {
        setTimeout(() => {
          try { IndustryCharts.renderAll(this.industryData, this.industryBoardData, this.industryHistoryData, this.industryStockMarketCapData, this._industryRenderOpts()); }
          catch (e) { console.error('Industry charts render error:', e); }
        }, 100);
        this.loadIndustryBoardIndex(false);
      }
      // 20260913e：切到本页后补一次图表初始化/尺寸重算。
      // 覆盖两类时序：① 数据在 tab 隐藏期间到达 → 图表被挂起，此处补初始化；
      //               ② 图表曾在隐藏期被 echarts.init 退化成 100×100 → 此处 resize 复原。
      setTimeout(() => { try { IndustryCharts.reflow(); } catch (e) { /* ignore */ } }, 80);
      setTimeout(() => { try { IndustryCharts.reflow(); } catch (e) { /* ignore */ } }, 320);
    }

    // 技术面：图表曾在隐藏 tab 期被 echarts.init 退化成小尺寸（20261003f 已注册实例），
    // 切回后统一 resize 复原（与上方 50ms 统一 resize 形成双保险）
    if (tabName === 'technical') {
      setTimeout(() => { try { Object.values(Charts.instances).forEach(c => c.resize()); } catch (e) { /* ignore */ } }, 120);
    }

    // 股东分析（issue5）
    if (tabName === 'shareholders') {
      if (this.currentSymbol && this.shareholderLoadedSymbol !== this.currentSymbol) {
        this.loadShareholders();
      } else if (this.shareholderData) {
        this.renderShareholders(this.shareholderData);
      }
    }

    // 个股亮点/雷点 记录（issue4）
    if (tabName === 'journal' && this.currentSymbol) {
      if (typeof Notes !== 'undefined') Notes.renderStock(this.currentSymbol, this.currentData?.name);
    }

    // Docs tab
    if (tabName === 'docs') {
      if (this.currentSymbol) {
        const name = this.currentData?.name || '';
        DocStore.setStock(this.currentSymbol, name);
      }
      DocStore.onTabSwitch();
    }
  },

  // ---- Deep Analysis ----
  async loadDeepAnalysis(forceRefresh = false) {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    const loadingEl = document.getElementById('deepLoading');
    const contentEl = document.getElementById('deepContent');
    const cacheBar = document.getElementById('deepCacheBar');
    // 首次且骨架完整时，捕获静态章节骨架，供后续恢复（避免任何意外清空/错误占位后白屏）
    if (!this._deepSkeletonHTML && contentEl && document.getElementById('deepResearchReports')) {
      this._deepSkeletonHTML = contentEl.innerHTML;
    }
    // 已加载且同股、非强制刷新 → 直接重渲染，不重新拉取（避免切回页面重新转圈）
    if (!forceRefresh && this.deepLoadedSymbol === symbol && this.deepData && this.deepData.sections) {
      this.ensureDeepSkeleton();
      this.updateDeepCacheBar(this.deepData);
      setTimeout(() => { try { DeepCharts.renderAll(this.deepData.sections, symbol, this.currentData?.name); } catch (e) {} try { this.syncDeepGroupsVisibility(); } catch (e) {} }, 100);
      if (loadingEl) loadingEl.classList.add('hidden');
      if (contentEl) contentEl.style.opacity = '1';
      return;
    }
    if (forceRefresh) { this.deepData = null; this.deepLoadedSymbol = null; }

    bgPreload.start('深度分析/财报解读');
    if (loadingEl) { loadingEl.innerHTML = '<div style="text-align:center;padding:40px;color:var(--text-secondary);">⏳ 正在加载深度分析…</div>'; loadingEl.classList.remove('hidden'); }
    if (contentEl) contentEl.style.opacity = '0.3';
    if (cacheBar) cacheBar.classList.add('hidden');

    // 20261021k：后台任务轮询——服务端任务脱离请求生命周期，切页/断连都不中断；
    // 本函数只负责「秒回状态 + 轮询 + 完成后渲染」，不阻塞、不 abort。
    const pollToken = (this._deepPollToken = (this._deepPollToken || 0) + 1);
    const startTime = Date.now();
    const self = this;

    const showRunning = () => {
      if (!loadingEl) return;
      const secs = Math.floor((Date.now() - startTime) / 1000);
      loadingEl.innerHTML = `<div style="text-align:center;padding:40px;color:var(--text-secondary);">
        <div style="font-size:15px;margin-bottom:8px;">📡 深度分析 / 财报解读正在<b>后台进行中</b>…（已 ${secs}s）</div>
        <div style="font-size:13px;">可随意切换页面，完成后自动显示，无需等待。</div>
      </div>`;
      loadingEl.classList.remove('hidden');
      if (contentEl) contentEl.style.opacity = '1';
    };

    const renderDone = (data) => {
      self.deepData = data;
      self.deepDataLoaded = true;
      self.deepLoadedSymbol = symbol;
      if (!data.sections) {
        bgPreload.finish('深度分析/财报解读');
        if (contentEl) contentEl.innerHTML = `<div style="text-align:center;padding:60px;color:var(--text-secondary);"><h3>⚠️ 深度分析数据不完整</h3><p>本次未能获取到完整的分析数据，请点击「刷新」重试。</p></div>`;
        if (loadingEl) loadingEl.classList.add('hidden');
        if (contentEl) contentEl.style.opacity = '1';
        return;
      }
      if (data.auditWarning) { const w = document.getElementById('auditWarning'); if (w) { w.textContent = data.auditWarning; w.classList.remove('hidden'); } }
      self.ensureDeepSkeleton();
      self.updateDeepCacheBar(data);
      setTimeout(() => { try { DeepCharts.renderAll(data.sections, symbol, self.currentData?.name); } catch (e) { console.error('DeepCharts render error:', e); } try { self.syncDeepGroupsVisibility(); } catch (e) {} }, 100);
      self.toast(forceRefresh ? '已重新分析完成' : (data.fromCache ? '已加载缓存数据' : '深度分析数据加载完成'));
      bgPreload.finish('深度分析/财报解读');
      if (loadingEl) loadingEl.classList.add('hidden');
      if (contentEl) contentEl.style.opacity = '1';
    };

    const tryOnce = async () => {
      if (self._deepPollToken !== pollToken) return;       // 已切股/重入，放弃本轮
      if (self.currentSymbol !== symbol) return;
      const params = [];
      if (forceRefresh) params.push('refresh=1');
      const nm = self.currentData?.name || '';
      if (nm) params.push('name=' + encodeURIComponent(nm));
      const qs = params.length ? '?' + params.join('&') : '';
      let data;
      try {
        const resp = await fetch(`/api/deep-analysis/${encodeURIComponent(symbol)}${qs}`, { cache: 'no-store' });
        data = await resp.json();
      } catch (e) {
        if (self._deepPollToken !== pollToken || self.currentSymbol !== symbol) return;
        bgPreload.finish('深度分析/财报解读');
        self.toast('深度分析请求失败: ' + (e && e.message), 'error');
        if (loadingEl) loadingEl.classList.add('hidden');
        if (contentEl) contentEl.style.opacity = '1';
        return;
      }
      if (self._deepPollToken !== pollToken || self.currentSymbol !== symbol) return;
      if (data.error) {
        bgPreload.finish('深度分析/财报解读');
        if (contentEl) contentEl.innerHTML = `<div style="text-align:center;padding:60px;color:var(--text-secondary);"><h3>⚠️ ${data.error}</h3><p>深度分析目前仅支持A股市场，且需要该股票有完整的财务报表数据。</p></div>`;
        if (loadingEl) loadingEl.classList.add('hidden');
        if (contentEl) contentEl.style.opacity = '1';
        return;
      }
      if (data.status === 'running') {
        const deepActive = document.querySelector('.tab[data-tab="deep"]') && document.querySelector('.tab[data-tab="deep"]').classList.contains('active');
        if (deepActive) showRunning();   // 仅在深度分析 tab 可见时刷新可见 loading 文案
        // 20261101：后台预加载——无论是否停留在本 tab 都继续轮询，直到服务端落盘结果写入 deepData，
        // 切回时直接秒显（不再重新转圈）。服务端任务脱离请求生命周期，轮询间隔 4s 足够轻量。
        setTimeout(tryOnce, 4000);
        return;
      }
      renderDone(data); // done（含 fromCache / background）
    };

    tryOnce();
  },

  // 恢复深度分析静态章节骨架（首屏成功渲染前调用）。
  // 章节骨架是 index.html 内的静态 HTML；若被清空或错误占位冲掉，
  // 没有骨架 renderAll 会找不到元素而整页空白。这里用首次捕获的 HTML 重建。
  ensureDeepSkeleton() {
    const content = document.getElementById('deepContent');
    if (!content) return;
    const hasSkeleton = document.getElementById('deepResearchReports') || document.getElementById('deepAnnouncements') || document.getElementById('cninfoAnnouncements');
    if (hasSkeleton) return;
    if (this._deepSkeletonHTML) {
      content.innerHTML = this._deepSkeletonHTML;
    } else {
      content.innerHTML = '<div style="text-align:center;padding:60px;color:var(--text-secondary);"><h3>⚠️ 页面结构异常</h3><p>请刷新页面后重试。</p></div>';
    }
  },

  // 更新深度分析缓存状态条
  updateDeepCacheBar(data) {
    const bar = document.getElementById('deepCacheBar');
    const status = document.getElementById('deepCacheStatus');
    if (!bar || !status) return;
    const ts = data.cachedAt ? new Date(data.cachedAt).toLocaleString('zh-CN') : '';
    // 20261016b（审计 G7）：深度分析管线不消费事件引擎（lib/deepAnalysis.js 及 lib/deep/* 均无 eventEngine 引用），
    // 事件仅在个股页事件区单独展示，未并入本页结论。旧文案未披露，易被误读为「已纳入事件影响」，此处如实标注。
    const sourceNote = '数据来源：东方财富财报 / 分红 / 股东数据 · 本地规则计算；⚠️ 事件引擎识别的突发事件未并入本页结论（仅在个股页事件区单独展示）';
    if (data.fromCache) {
      status.innerHTML = `📦 已加载缓存数据 · 更新于 ${ts} · ${sourceNote}`;
      status.className = 'deep-cache-status cached';
    } else {
      status.innerHTML = `✅ 已生成最新分析 · ${ts} · ${sourceNote}`;
      status.className = 'deep-cache-status fresh';
    }
    bar.classList.remove('hidden');
  },

  // 首页卡片折叠（除实时大盘/左侧边栏外默认收起，localStorage 记忆用户选择）
  initHomeCollapsible() {
    const COLLAPSE_KEY = 'sa_home_collapsed_v1';
    const defaultCollapsed = ['homeSentimentPanel', 'indexPeTrendCard', 'sectorCrowdingCard', 'homeNewsCard', 'homeHotTopicsCard', 'macroCard', 'rankCard', 'healthCard', 'historyPanel'];
    let state;
    try { state = JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '{}'); } catch { state = {}; }
    const firstVisit = !localStorage.getItem(COLLAPSE_KEY);
    document.querySelectorAll('[data-collapsible="true"]').forEach(card => {
      const id = card.id;
      const btn = document.querySelector(`.btn-collapse[data-collapse-target="${id}"]`);
      if (!btn) return;
      if (firstVisit) state[id] = defaultCollapsed.includes(id);
      // historyPanel 为后续新增：老用户 localStorage 无此键时默认折叠（undefined 视为折叠，显式 false 才展开）
      const collapsed = id === 'historyPanel' ? state[id] !== false : !!state[id];
      if (collapsed) {
        card.classList.add('collapsed');
        btn.classList.add('collapsed');
        btn.title = '展开';
      }
      btn.addEventListener('click', () => {
        const isCollapsed = card.classList.toggle('collapsed');
        btn.classList.toggle('collapsed', isCollapsed);
        btn.title = isCollapsed ? '展开' : '折叠';
        state[id] = isCollapsed;
        try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(state)); } catch {}
        if (!isCollapsed) {
          // 展开后触发图表 resize，避免 ECharts 在隐藏容器初始化后尺寸为 0
          setTimeout(() => {
            if (typeof Charts !== 'undefined' && Charts.instances) {
              Object.values(Charts.instances).forEach(c => { try { c.resize(); } catch {} });
            }
          }, 60);
        }
      });
    });

    // 市场情绪拐点：详情区（分量网格 / 提醒原因 / 越用越准 / 数据来源）可折叠，保留顶部状态行。
    const tpBody = document.getElementById('homeSentimentBody');
    if (tpBody) {
      tpBody.addEventListener('click', (e) => {
        // 20261025p：卡片内「查看宽基ETF明细」→ 新标签打开独立网页 /etf-flow.html（页签/弹窗废弃）
        const openEtf = e.target.closest('[data-action="open-etf-page"]');
        if (openEtf) {
          window.open('/etf-flow.html', '_blank', 'noopener');
          return;
        }
        const btn = e.target.closest('.tp-detail-toggle');
        if (!btn) return;
        const detail = tpBody.querySelector('.tp-detail-body');
        if (!detail) return;
        const collapsed = detail.classList.toggle('collapsed');
        btn.textContent = collapsed ? '▸ 展开详情' : '▾ 隐藏详情';
        try { localStorage.setItem('sa_tp_detail_open_v1', String(!collapsed)); } catch {}
      });
    }

    if (firstVisit) {
      try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(state)); } catch {}
    }
  },

  // 深度分析：将 #deepContent 内的卡片按主题分组为可折叠区块（仅执行一次）
  initDeepGroups() {
    if (this._deepGroupsReady) return;
    const root = document.getElementById('deepContent');
    if (!root || root.querySelector('.deep-group')) { this._deepGroupsReady = true; return; }
    const audit = document.getElementById('auditWarning');
    const helper = (id) => document.getElementById(id);
    const gridOf = (id) => { const el = helper(id); return el ? (el.closest('.chart-grid') || el) : null; };
    const cardOf = (id) => { const el = helper(id); return el ? (el.closest('.chart-card') || el) : null; };

    const groups = [
      // [20261118c] 任务卡 #028 修复：全卡片总结必须登记进分组，否则下方「移除所有子节点再按组装回」
      // 会把它当作未登记节点直接丢弃（用户实测看不到卡片与按钮）。
      { id: 'group-summary', title: '🧭 全卡片总结', open: true,
        nodes: [cardOf('deepSummary')] },
      { id: 'group-overview', title: '📋 综合估值', open: true,
        nodes: [document.querySelector('.valuation-merged')] },
      { id: 'group-earnings', title: '📑 财报解读',
        nodes: [cardOf('deepEarningsReport')] },
      { id: 'group-revenue', title: '📊 营收与盈利趋势',
        nodes: [cardOf('deepRevenueCost'), cardOf('deepRoeMargin'), cardOf('deepSegmentProduct'), cardOf('deepSegmentRegion'), cardOf('deepRevVsCost'), cardOf('deepMargin'), cardOf('deepRevVsExp')] },
      { id: 'group-balance', title: '🏦 资产与负债结构',
        nodes: [gridOf('deepShortTermRisk'), gridOf('deepAssetComp'), cardOf('deepLiabComp'), gridOf('deepGrowth'), gridOf('deepPayable')] },
      { id: 'group-cashflow', title: '💵 现金流与业绩真实性',
        nodes: [cardOf('deepRevVsCash'), cardOf('deepProfitVsCash')] },
      { id: 'group-mcap', title: '📈 市值对比分析',
        nodes: [cardOf('deepRevVsMC'), cardOf('deepProfitVsMC'), cardOf('deepNAVVsMC')] },
      { id: 'group-valuation', title: '⚖️ 估值分析',
        nodes: [gridOf('deepPE'), gridOf('deepPB'), gridOf('deepPS'), cardOf('deepDCF'), gridOf('deepPEV'), gridOf('deepDDM')] },
      { id: 'group-product', title: '🧮 主营业务构成',
        nodes: [cardOf('deepProductMargin')] },
      { id: 'group-dividend', title: '💰 分红分析',
        nodes: [cardOf('deepDividend'), cardOf('deepDividendBar'), cardOf('deepDivYield')] },
      { id: 'group-research', title: '📚 研报与重要公告',
        nodes: [cardOf('deepResearchReports'), cardOf('deepAnnouncements'), cardOf('cninfoAnnouncements')] },
      { id: 'group-insurance', title: '🏦 保险公司专属分析', hidden: true,
        nodes: [helper('deepInsuranceAnalysis')] },
    ];

    // 收集除审计警告外的所有子节点并暂时移除，随后装入各分组
    const collected = Array.from(root.children).filter(c => c !== audit);
    collected.forEach(c => { if (c.parentNode) c.parentNode.removeChild(c); });

    groups.forEach(g => {
      const sec = document.createElement('section');
      sec.className = 'deep-group' + (g.open ? '' : ' collapsed');
      sec.id = g.id;
      if (g.hidden) sec.style.display = 'none';
      const header = document.createElement('div');
      header.className = 'deep-group-header';
      header.innerHTML = '<span>' + g.title + '</span><span class="chevron">▾</span>';
      const body = document.createElement('div');
      body.className = 'deep-group-body';
      Array.from(new Set(g.nodes.filter(Boolean))).forEach(n => { if (n) body.appendChild(n); });
      sec.appendChild(header);
      sec.appendChild(body);
      root.appendChild(sec);
    });

    // 绑定折叠 / 展开
    root.querySelectorAll('.deep-group-header').forEach(header => {
      header.addEventListener('click', () => {
        const group = header.closest('.deep-group');
        if (!group) return;
        group.classList.toggle('collapsed');
        if (typeof DeepCharts !== 'undefined' && !group.classList.contains('collapsed')) {
          setTimeout(() => { try { DeepCharts.resizeVisibleCharts(); } catch (e) {} }, 50);
        }
      });
    });

    this._deepGroupsReady = true;
  },

  // 根据渲染结果，隐藏无数据的分组（保险专属）
  syncDeepGroupsVisibility() {
    [['group-insurance', 'deepInsuranceAnalysis']].forEach(([gid, pid]) => {
      const g = document.getElementById(gid);
      const p = document.getElementById(pid);
      if (g && p) g.style.display = p.classList.contains('hidden') ? 'none' : '';
    });
  },

  // 加入自选股后，后台预生成并缓存深度分析（fire-and-forget）
  preCacheAnalysis(symbol, name) {
    const params = [];
    if (name) params.push('name=' + encodeURIComponent(name));
    const qs = params.length ? '?' + params.join('&') : '';
    fetch(`/api/deep-analysis/${encodeURIComponent(symbol)}${qs}`).catch(() => {});
  },

  // ---- Capital Flow Analysis ----
  async loadCapitalFlow() {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    // [20261202b] 请求去重 + 代次守卫：页面初始化会在 3 处触发本函数（换股 50ms / 全局预载 200ms / 切 tab），
    // 同一只股票同时发 2-3 个相同请求；后发请求先成功时，先前请求的 15s 超时会用「加载超时」覆盖已渲染好的内容
    // （实测现象：卡片显示“加载超时”，右下角同时弹“资金量能数据加载完成”）。故同股在途直接复用，换股才取消上一只。
    if (this._capitalReq && this._capitalReq.symbol === symbol) return;
    if (this._capitalReq && this._capitalAbort) { try { this._capitalAbort.abort(); } catch (e) {} }
    const token = (this._capitalReqSeq || 0) + 1;
    this._capitalReqSeq = token;
    this._capitalReq = { symbol, token };
    const stale = () => (this._capitalReqSeq !== token) || (this.currentSymbol !== symbol);

    const loadingEl = document.getElementById('capitalLoading');
    const contentEl = document.getElementById('capitalContent');
    if (loadingEl) loadingEl.classList.remove('hidden');
    if (contentEl) contentEl.style.opacity = '0.3';
    bgPreload.start('资金量能');

    // 前端硬超时：避免后端长时间无响应时 capitalContent 一直停在 opacity:0.3 + loading
    const controller = new AbortController();
    this._capitalAbort = controller;
    const fetchTimer = setTimeout(() => controller.abort(), 15000);

    try {
      const name = this.currentData?.name || '';
      const resp = await fetch(`/api/capital-flow/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name)}`, { signal: controller.signal });
      clearTimeout(fetchTimer);
      const data = await resp.json();
      // 已换股/已被更新请求接管：结果作废，绝不写界面（旧结果覆盖新结果就是“超时”假象的来源）
      if (stale()) return;

      if (data.error) {
        if (loadingEl) loadingEl.classList.add('hidden');
        if (contentEl) {
          contentEl.style.opacity = '1';
          contentEl.innerHTML = `<div style="text-align:center;padding:60px;color:var(--text-secondary);">
            <h3>⚠️ ${data.error}</h3>
            <p>数据加载失败，请稍后刷新重试（可能是行情源超时或网络异常，并非仅限 A 股）。</p>
          </div>`;
          const sc = document.getElementById('capitalScore');
          if (sc) sc.textContent = '加载失败';
          const scd = document.getElementById('capitalScoreDetail');
          if (scd) scd.textContent = '资金量能数据加载失败';
        }
        return;
      }

      this.capitalData = data;
      this.capitalDataLoaded = true;
      this.capitalLoadedSymbol = symbol; // issue2：标记已为当前股票加载
      this._capitalRetryOnce = false;
      // [第66条 20261214c] 资金量能页整页总结：数据就绪后异步补齐（先读缓存，无则两阶段生成）。
      // 不阻塞卡片渲染；失败只降级为原「资金面中性偏空」横幅，不弹错。
      try { this.loadCapitalCardSummary(data); } catch (e) { console.warn('[资金量能总结] 启动失败：', e && e.message); }

      if (loadingEl) loadingEl.classList.add('hidden');
      if (contentEl) contentEl.style.opacity = '1';

      // 单个图表渲染异常不应阻断资金热度（评分卡）渲染
      setTimeout(() => {
        if (stale()) return; // 100ms 内已换股：丢弃旧股渲染，避免覆盖新卡片
        try {
          CapitalCharts.renderAll(data);
        } catch (re) {
          console.error('CapitalCharts.renderAll error:', re);
        }
        try {
          this.renderCapitalScore(data);
        } catch (re) {
          console.error('renderCapitalScore error:', re);
        }
        try {
          this.renderVolumeEngine(data);
        } catch (re) {
          console.error('renderVolumeEngine error:', re);
        }
      }, 100);

      this.toast('资金量能数据加载完成');
    } catch (e) {
      clearTimeout(fetchTimer);
      // 过期请求的失败绝不打到界面（这是“假超时”的根因）
      if (stale()) return;
      if (loadingEl) loadingEl.classList.add('hidden');
      const aborted = (e && e.name === 'AbortError');
      // 首次硬超时：自动重试一次（后端实测冷启动 5-8s，超时多为上游抖动），界面如实说“正在重试”而不是“失败”
      if (aborted && !this._capitalRetryOnce) {
        this._capitalRetryOnce = true;
        if (contentEl) {
          contentEl.style.opacity = '1';
          contentEl.innerHTML = `<div style="text-align:center;padding:60px;color:var(--text-secondary);">
            <h3>⏳ 资金量能取数较慢，正在自动重试</h3>
            <p>首次请求超过 15 秒未返回，已自动再取一次；若持续失败请稍后刷新页面。</p>
          </div>`;
        }
        this._capitalReq = null;
        setTimeout(() => { if (this.currentSymbol === symbol) this.loadCapitalFlow(); }, 1500);
        return;
      }
      if (contentEl) {
        contentEl.style.opacity = '1';
        contentEl.innerHTML = `<div style="text-align:center;padding:60px;color:var(--text-secondary);">
          <h3>⚠️ 资金量能数据加载超时</h3>
          <p>数据源响应较慢或网络异常，请稍后刷新重试。</p>
        </div>`;
      }
      this.toast('资金量能分析加载失败: ' + e.message, 'error');
      console.error('Capital flow error:', e);
    } finally {
      bgPreload.finish('资金量能');
      if (this._capitalReq && this._capitalReq.token === token) this._capitalReq = null;
      if (this._capitalAbort === controller) this._capitalAbort = null;
    }
  },

  // ---- Industry Analysis ----
  async loadIndustryAnalysis() {
    const loadingEl = document.getElementById('industryLoading');
    const contentEl = document.getElementById('industryContent');
    if (loadingEl) loadingEl.classList.remove('hidden');
    if (contentEl) contentEl.style.opacity = '0.3';
    bgPreload.start('行业分析');

    try {
      const name = this.currentData?.name || '';
      const resp = await fetch(`/api/industry-analysis/${encodeURIComponent(this.currentSymbol)}?name=${encodeURIComponent(name)}`);
      const data = await resp.json();

      if (data.error) {
        if (loadingEl) loadingEl.classList.add('hidden');
        if (contentEl) {
          contentEl.style.opacity = '1';
          contentEl.innerHTML = `<div style="text-align:center;padding:60px;color:var(--text-secondary);">
            <h3>⚠️ ${data.error}</h3>
            <p>行业分析目前主要支持A股市场。</p>
          </div>`;
        }
        return;
      }

      this.industryData = data;
      this.industryDataLoaded = true;
      this.industryLoadedSymbol = this.currentSymbol; // 标记已为当前股票加载
      // 20261124a：拿到该股二级行业名后刷新 tab 上榜染色（榜单缓存可能先于本请求就绪）
      this.refreshIndustryTabRank();

      // 行业板块指数 AI 分析 + 历史行情（K线）并行加载
      // 20260913d：读取期间置 loading 标记 —— 避免 100ms 后的首次渲染先闪出"暂无 AI 分析"再被内容覆盖
      if (!(this.industryBoardLoadedSymbol === this.currentSymbol && this.industryBoardData)) {
        this.industryBoardLoading = true;
      }
      this.loadIndustryBoardIndex(false);
      this.loadIndustryIndexHistory();
      this.loadIndustryProsperity();

      if (loadingEl) loadingEl.classList.add('hidden');
      if (contentEl) contentEl.style.opacity = '1';

      setTimeout(() => {
        try { IndustryCharts.renderAll(data, this.industryBoardData, this.industryHistoryData, this.industryStockMarketCapData, this._industryRenderOpts()); } catch (e) { console.error('Industry charts render error:', e); }
      }, 100);

      this.toast('行业分析数据加载完成');
      bgPreload.finish('行业分析');
    } catch (e) {
      bgPreload.finish('行业分析');
      if (loadingEl) loadingEl.classList.add('hidden');
      if (contentEl) contentEl.style.opacity = '1';
      this.toast('行业分析加载失败: ' + e.message, 'error');
      console.error('Industry analysis error:', e);
    }
  },

  // ---- 行业板块指数 AI 分析（联网获取） ----
  async loadIndustryBoardIndex(force = false) {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    const ind = this.industryData && this.industryData.industry;
    if (!ind) return;
    const induCode = ind.induCode ? ind.induCode : '';
    const industryName = ind.name ? ind.name : '';
    const induName = ind.induName ? ind.induName : '';
    const pollParams = { symbol, induCode, industryName, induName };

    // 已加载且非强制刷新：直接渲染，无需重新查询
    if (!force && this.industryBoardLoadedSymbol === symbol && this.industryBoardData) {
      this.industryBoardLoading = false;
      this._renderIndustryOverview();
      this._updateIndustryOverviewHeader(this.industryBoardData);
      return;
    }

    if (force) {
      // 触发后台联网获取（fire-and-forget，不阻塞界面）；随后由轮询自动显示结果。
      // 20260913d：若已有内容，保留旧内容并标记 refreshing（刷新期间不清空，避免"内容消失"）
      const prev = (this.industryBoardData && this.industryBoardData.status === 'done') ? this.industryBoardData : null;
      this.industryBoardData = prev ? Object.assign({}, prev, { refreshing: true }) : { status: 'running' };
      this.industryBoardLoading = false;
      this._renderIndustryOverview();
      fetch('/api/ai/industry-index', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, industry: industryName, induName, induCode, force: true }),
      }).catch(() => {});
      this.pollIndustryBoardIndex(pollParams);
      return;
    }

    // 自动加载：先查缓存（命中 done 直接渲染；命中 running 则接手轮询；error 提示）
    try {
      const q = new URLSearchParams({
        induCode: induCode || '',
        industry: industryName || '',
        induName: induName || '',
      }).toString();
      const resp = await fetch(`/api/ai/industry-index/${encodeURIComponent(symbol)}?${q}`);
      const cached = await resp.json();
      if (this.currentSymbol !== symbol) return;
      this.industryBoardLoading = false;
      if (cached.success && cached.status === 'done') {
        this.industryBoardData = cached;
        this.industryBoardLoadedSymbol = symbol;
        this._renderIndustryOverview();
        this._updateIndustryOverviewHeader(cached);
        // 后台正在刷新：继续轮询，完成后覆盖为最新内容
        if (cached.refreshing) this.pollIndustryBoardIndex(pollParams);
        return;
      }
      if (cached.success && cached.status === 'running') {
        this.industryBoardData = cached;
        this._renderIndustryOverview();
        this.pollIndustryBoardIndex(pollParams);
        return;
      }
      if (cached.success && cached.status === 'error') {
        this.industryBoardData = cached;
        this._renderIndustryOverview();
        return;
      }
      this.industryBoardData = null;
      this._renderIndustryOverview();
    } catch (e) {
      this.industryBoardLoading = false;
      this.industryBoardData = { status: 'error', message: e.message };
      this._renderIndustryOverview();
    }
  },

  // 轮询行业板块指数后台任务：与 currentSymbol 解耦，切换页面/股票不中断；
  // 仅当当前显示的仍是该股票时才把结果渲染到 DOM，否则仅更新内存，待切回时显示。
  pollIndustryBoardIndex(params) {
    if (!this._industryPoll) this._industryPoll = {};
    const key = (params.induCode || params.industryName || '') + '|' + params.symbol;
    if (this._industryPoll[key]) return; // 已在轮询，避免重复

    const q = new URLSearchParams({
      induCode: params.induCode || '',
      industry: params.industryName || '',
      induName: params.induName || '',
    }).toString();
    let attempts = 0;
    const maxAttempts = 40; // ~2 分钟（3 秒/次）
    const tick = async () => {
      attempts++;
      try {
        const resp = await fetch(`/api/ai/industry-index/${encodeURIComponent(params.symbol)}?${q}`);
        const cached = await resp.json();
        if (cached.success && cached.status === 'running') {
          if (attempts < maxAttempts) return;
        }
        if (cached.success && cached.status === 'done') {
          this.industryBoardData = cached;
          this.industryBoardLoadedSymbol = params.symbol;
          if (this.currentSymbol === params.symbol) {
            this._renderIndustryOverview();
            this._updateIndustryOverviewHeader(cached);
          }
          return true; // 结束轮询
        }
        if (cached.success && cached.status === 'error') {
          this.industryBoardData = cached;
          if (this.currentSymbol === params.symbol) this._renderIndustryOverview();
          return true;
        }
        // 暂无缓存（后端可能尚未写入 running），继续等待
        if (attempts < maxAttempts) return;
      } catch (e) {
        if (attempts >= maxAttempts) {
          // 20260913d：超时也保留已有内容（只在完全无内容时才显示错误），避免刷新失败把上次分析顶掉
          const prev = (this.industryBoardData && this.industryBoardData.status === 'done') ? this.industryBoardData : null;
          this.industryBoardData = prev || { status: 'error', message: '获取超时，请稍后点击右上角重新获取。' };
          if (this.currentSymbol === params.symbol) this._renderIndustryOverview();
        }
      }
      return false; // 继续轮询
    };
    const timer = setInterval(async () => {
      const done = await tick();
      if (done || attempts >= maxAttempts) {
        clearInterval(timer);
        delete this._industryPoll[key];
      }
    }, 3000);
    this._industryPoll[key] = timer;
  },

  // 行业指数历史行情（同花顺 K 线），不依赖 AI，与 AI 分析并行加载
  async loadIndustryIndexHistory() {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    this.industryStockMarketCapData = null; // 清空旧市值数据，避免切换股票时短暂显示上个股票
    const ind = this.industryData && this.industryData.industry;
    if (!ind) return;
    // 优先用同花顺 K 线专用板块（命中覆盖表时填充，如海天味业→食品加工制造），
    // 否则回退到归一化行业名（ind.name）。boardName 为空时不影响既有逻辑。
    const industryName = ind.boardName || (ind.name ? ind.name : (ind.induName || ''));
    if (!industryName) return;

    // 20260913d：板块成分股总市值合计走势（按东方财富板块代码，如 BK1278）。
    // 独立加载，失败仅隐藏该卡片，不影响上方 K 线。
    this.loadSectorMarketCap();

    try {
      const q = new URLSearchParams({ industry: industryName, induName: ind.induName || '' }).toString();
      const [resp, mcResp] = await Promise.all([
        fetch(`/api/industry-index-history/${encodeURIComponent(symbol)}?${q}`),
        fetch(`/api/stock-market-cap-history/${encodeURIComponent(symbol)}`),
      ]);
      const data = await resp.json();
      const mcData = await mcResp.json().catch(() => ({ success: false }));
      if (this.currentSymbol !== symbol) return;
      this.industryHistoryData = data;
      this.industryStockMarketCapData = mcData;
      this._renderIndustryOverview();
    } catch (e) {
      this.industryHistoryData = { success: false, error: e.message };
      this.industryStockMarketCapData = { success: false, error: e.message };
      this._renderIndustryOverview();
    }
  },

  // 行业景气度：行业总营收(TTM) vs 总市值 双轴走势（服务端按申万二级行业全量汇总）
  // 独立加载，失败仅隐藏卡片，不影响上方 K 线与其他模块。所有个股同口径执行。
  async loadIndustryProsperity() {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    const stockName = (this.currentData && this.currentData.name) || '';
    // 先复位，避免切换股票时短暂显示上一只股票
    try { this._resetIndustryProsperity(); } catch (e) { /* ignore */ }
    try {
      const q = stockName ? ('?name=' + encodeURIComponent(stockName)) : '';
      const resp = await fetch(`/api/industry-prosperity/${encodeURIComponent(symbol)}${q}`);
      const data = await resp.json();
      if (this.currentSymbol !== symbol) return;
      this.industryProsperityData = data;
      if (data && data.success) {
        IndustryCharts.renderIndustryProsperity(data, { stockName });
      } else {
        // 非 A 股 / 无申万二级 / 无数据：隐藏卡片
        const card = document.getElementById('indProsperityCard');
        if (card) card.style.display = 'none';
      }
    } catch (e) {
      console.error('loadIndustryProsperity error:', e);
      const card = document.getElementById('indProsperityCard');
      if (card) card.style.display = 'none';
    }
  },

  // 板块成分股总市值合计走势「统一模板」（20260916 重构）
  // 流程：解析个股所属申万一级/二级/三级行业板块 → 生成三张卡片骨架 → 并行取各层级板块市值走势 → 逐张填充。
  // 无对应三级板块时自动省略第三张（后端 levels 只回有数据的层级）。所有个股同口径执行。
  async loadSectorMarketCap() {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    const stockName = (this.currentData && this.currentData.name) || '';
    this._resetSectorCap(); // 复位容器/实例，避免残留上一只股票
    try {
      const q0 = stockName ? ('?name=' + encodeURIComponent(stockName)) : '';
      const lvResp = await fetch(`/api/stock-sector-levels/${encodeURIComponent(symbol)}${q0}`);
      const lvData = await lvResp.json();
      if (this.currentSymbol !== symbol) return;
      const levels = (lvData && Array.isArray(lvData.levels)) ? lvData.levels : [];
      if (!levels.length) return;

      // 1) 生成一/二/三级三张卡片骨架（无三级则两张）
      IndustryCharts.renderSectorCapGroup(lvData, { stockName });

      const suffixOf = (lv) => ({ '一级': 'L1', '二级': 'L2', '三级': 'L3' }[lv] || ('L' + lv));
      // 2) 并行取各层级板块总市值走势，各自到达即渲染（渐进呈现，互不阻塞）
      await Promise.all(levels.map(async (lv) => {
        try {
          const q = new URLSearchParams({
            name: lv.sectorName || '',
            benchmark: symbol,
            benchmarkName: stockName,
            days: '250',
          }).toString();
          const resp = await fetch(`/api/sector-market-cap-history/${encodeURIComponent(lv.sectorCode)}?${q}`);
          const data = await resp.json();
          if (this.currentSymbol !== symbol) return;
          IndustryCharts.renderSectorMarketCap(data, {
            suffix: suffixOf(lv.swLevel),
            stockName,
            swLevel: lv.swLevel,
          });
        } catch (e) {
          console.error('Sector market cap chart error:', lv && lv.swLevel, e);
        }
      }));
    } catch (e) {
      console.error('loadSectorMarketCap error:', e);
    }
  },

  // 复位板块总市值走势容器：清空卡片骨架 + 释放一/二/三级图表实例
  _resetSectorCap() {
    const box = document.getElementById('sectorCapGroup');
    if (box) box.innerHTML = '';
    try {
      if (window.Charts && Charts.instances) {
        ['sectorCapChart-L1', 'sectorCapChart-L2', 'sectorCapChart-L3'].forEach((k) => {
          if (Charts.instances[k]) { Charts.instances[k].dispose(); delete Charts.instances[k]; }
        });
      }
    } catch (e) { /* ignore */ }
  },

  // 复位行业景气度卡片：隐藏容器 + 释放图表实例，避免残留上一只股票
  _resetIndustryProsperity() {
    const card = document.getElementById('indProsperityCard');
    if (card) card.style.display = 'none';
    try {
      if (window.Charts && Charts.instances && Charts.instances['indProsperityChart']) {
        Charts.instances['indProsperityChart'].dispose();
        delete Charts.instances['indProsperityChart'];
      }
    } catch (e) { /* ignore */ }
    this.industryProsperityData = null;
  },

  // 行业分析卡片渲染参数：stockName 供 K 线图例标注；boardLoading 用于避免闪出"暂无"
  _industryRenderOpts() {
    return {
      stockName: (this.currentData && this.currentData.name) || '',
      boardLoading: !!this.industryBoardLoading,
    };
  },

  _renderIndustryOverview() {
    try {
      IndustryCharts.renderIndustryOverview(
        this.industryData && this.industryData.industry,
        this.industryBoardData,
        this.industryHistoryData,
        this.industryData && this.industryData.policy,
        this.industryStockMarketCapData,
        this._industryRenderOpts()
      );
    } catch (e) {
      console.error('Industry overview render error:', e);
    }
  },

  _updateIndustryOverviewHeader(data) {
    const dateEl = document.getElementById('industryOverviewDate');
    const rf = document.getElementById('industryOverviewRefresh');
    const aiBtn = document.getElementById('industryOverviewAiBtn');
    if (dateEl && data && data.date) {
      const d = new Date(data.date);
      const pad = (n) => String(n).padStart(2, '0');
      dateEl.textContent = '更新于 ' + `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }
    // [第73条] 过期角标：与其它 AI 只读卡同一口径（后端 expired/freshness 说了算，前端不自算天数）
    if (dateEl && data && data.expired === true) {
      const asOfDay = (data.freshness && data.freshness.asOf)
        ? String(data.freshness.asOf).slice(0, 10)
        : ((data.asOf && /^\d{4}-\d{2}-\d{2}/.test(String(data.asOf))) ? String(data.asOf).slice(0, 10) : '未知时间');
      dateEl.textContent += ` · ⚠️ 旧结论（${asOfDay} 生成，非当日）`;
    }
    // 20261209：外部研究卡片不提供「AI 联网获取」入口，避免覆盖人工分析产出
    const external = !!(data && data.external);
    if (aiBtn) aiBtn.style.display = external ? 'none' : '';
    if (rf) rf.style.display = external ? 'none' : '';
  },

  // ---- Shareholders Analysis (issue5) ----
  async loadShareholders() {
    const container = document.getElementById('shareholdersContainer');
    if (container) container.innerHTML = `<div class="deep-loading"><div class="loading-spinner"></div><p>正在获取股东与机构持仓数据，请稍候...</p></div>`;
    bgPreload.start('股东分析');
    try {
      const resp = await fetch(`/api/shareholders/${encodeURIComponent(this.currentSymbol)}?name=${encodeURIComponent(this.currentData?.name || '')}`);
      const data = await resp.json();
      this.shareholderData = data;
      this.shareholderLoadedSymbol = this.currentSymbol;
      this.renderShareholders(data);
      bgPreload.finish('股东分析');
    } catch (e) {
      bgPreload.finish('股东分析');
      if (container) container.innerHTML = `<div style="text-align:center;padding:60px;color:var(--text-secondary);"><h3>⚠️ 股东数据加载失败</h3><p>${e.message}</p></div>`;
      console.error('Shareholders error:', e);
    }
  },

  renderShareholders(data) {
    const container = document.getElementById('shareholdersContainer');
    if (!container) return;
    if (data.error) {
      container.innerHTML = `<div style="text-align:center;padding:60px;color:var(--text-secondary);"><h3>⚠️ ${data.error}</h3></div>`;
      return;
    }
    // 渲染交给 ShareholderCharts 模块（图表 + 文字），缺失数据优雅降级
    if (typeof ShareholderCharts !== 'undefined') {
      ShareholderCharts.renderAll(container, data);
    }
  },

  // ---- Watchlist ----
  toggleWatchlist() {
    if (!this.currentData) return;
    const symbol = this.currentData.symbol;
    if (Storage.isInWatchlist(symbol)) {
      Storage.removeFromWatchlist(symbol);
      this.toast('已从自选股移除');
    } else {
      Storage.addToWatchlist({
        symbol,
        name: this.currentData.name,
        market: this.currentData.market
      });
      this.toast('已加入自选股');
      // 加入自选股后，后台预生成并缓存深度分析数据，下次打开即瞬时加载
      this.preCacheAnalysis(symbol, this.currentData.name);
    }
    this.renderWatchlist();
    this.updateWatchlistButton();
  },

  updateWatchlistButton() {
    const btn = document.getElementById('addToWatchlist');
    if (Storage.isInWatchlist(this.currentSymbol)) {
      btn.textContent = '★ 已自选';
      btn.classList.add('active');
    } else {
      btn.textContent = '☆ 自选';
      btn.classList.remove('active');
    }
  },

  // 返回首页（issue3）：显示美化的首页，隐藏分析面板
  backHome() {
    document.getElementById('dashboard').classList.add('hidden');
    document.getElementById('emptyState').classList.remove('hidden');
    this.updateUrlSymbol(null);
    // 首页不需要个股操作按钮
    const navExtra = document.getElementById('globalNavExtra');
    if (navExtra) navExtra.classList.add('hidden');
    if (typeof Notes !== 'undefined') Notes.renderHome();
    // 回到首页时刷新财经热点与宏观政策（走前端节流，不会频繁打接口）
    if (typeof HomeNews !== 'undefined') HomeNews.load();
    if (typeof MacroNews !== 'undefined') MacroNews.load();
    if (typeof HomeRank !== 'undefined') HomeRank.load();
  },

  // 切换股票时复位"不会随 analyze 自动重渲染"的面板，避免残留上一只股票的数据
  resetTransientPanels() {
    // 价格行为趋势推演面板：复位为加载态，待 loadPriceAction 重新拉取
    const paMeta = document.getElementById('paMeta');
    if (paMeta) paMeta.textContent = '数据加载中…';
    const paSummary = document.getElementById('paSummary');
    if (paSummary) paSummary.innerHTML = '';
    ['paLongTerm', 'paShortTerm', 'paCoord', 'paEdges'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = '<div class="pa-loading"><span class="skeleton sk-line"></span><span class="skeleton sk-line short"></span><span class="skeleton sk-line"></span></div>';
    });

    // 技术指标信号 meta 行：复位，避免残留上一只股票
    const signalMeta = document.getElementById('signalGridMeta');
    if (signalMeta) signalMeta.textContent = '';

    // [第93条] 技术面总结卡：换股立即清空旧 DOM 与状态，不等 GET 回包，避免串股票/串总结
    const tsBody = document.getElementById('techSummaryBody');
    if (tsBody) tsBody.textContent = '正在加载当前股票的技术面总结…';
    const tsNote = document.getElementById('techSummaryNote');
    if (tsNote) tsNote.textContent = '';
    const tsBtn = document.getElementById('techSummaryRegenBtn');
    if (tsBtn) { tsBtn.disabled = true; tsBtn.textContent = '生成技术面总结'; }
    const tsDetails = document.getElementById('techCardReads');
    if (tsDetails) { tsDetails.style.display = 'none'; tsDetails.open = false; }
    const tsReads = document.getElementById('techCardReadsBody');
    if (tsReads) tsReads.innerHTML = '';
    this._techSummarySymbol = null;
    this._techSummaryState = null;
    this._techSummaryInFlight = false;
    this._techSummaryPaSettled = false;
    this._techSummaryPaError = false;

    // 关闭可能打开的指标释义浮层，避免残留上一只股票
    const helpPop = document.getElementById('metricHelpPop');
    if (helpPop) helpPop.classList.remove('show');

    // AI 补全卡片：先清空，待 loadAICache 自动加载已存缓存（或显示提示）
    const aiBody = document.getElementById('aiAugmentBody');
    const aiDate = document.getElementById('aiAugmentDate');
    const aiRefresh = document.getElementById('aiAugmentRefresh');
    if (aiBody) aiBody.innerHTML = '<div class="ai-empty">正在检查已存的 AI 联网资料...</div>';
    if (aiDate) aiDate.textContent = '';
    if (aiRefresh) aiRefresh.style.display = 'none';
    this.aiAugmentSymbol = null;

    // 短期判断卡片的「财报资料同步」提示：复位，避免残留上一只股票
    const sdSync = document.getElementById('samedayReportSync');
    if (sdSync) { sdSync.style.display = 'none'; sdSync.innerHTML = ''; }

    // 行业分析总览卡片：复位，避免残留上一只股票数据
    const ibBody = document.getElementById('industryOverviewBody');
    const ibDate = document.getElementById('industryOverviewDate');
    const ibRefresh = document.getElementById('industryOverviewRefresh');
    if (ibBody) ibBody.innerHTML = '<div class="ai-empty">正在加载行业信息…</div>';
    if (ibDate) ibDate.textContent = '';
    if (ibRefresh) ibRefresh.style.display = 'none';
    this.industryBoardLoadedSymbol = null;
    this.industryBoardData = null;
    this.industryBoardLoading = false;
    this.industryHistoryData = null;
    this.industryStockMarketCapData = null;
    // 板块总市值走势（一/二/三级三图）：清空骨架并释放实例，避免残留上一只股票的图
    this._resetSectorCap();
    // 行业景气度卡片：隐藏容器 + 释放实例，避免残留上一只股票
    this._resetIndustryProsperity();


    // 评分追溯面板：关闭并取消卡片高亮，避免残留上一只股票的评分依据
    const stp = document.getElementById('scoreTracePanel');
    if (stp) stp.classList.add('hidden');
    ['techScoreCard', 'fundScoreCard', 'capitalScoreCard'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.classList.remove('active');
    });

    // 资金热度评分复位为占位态
    const capEl = document.getElementById('capitalScore');
    const capDetail = document.getElementById('capitalScoreDetail');
    if (capEl) { capEl.textContent = '--'; capEl.className = 'score-value neutral'; }
    if (capDetail) capDetail.textContent = '资金量能加载后更新';

    // 概览补充卡片：复位，避免残留上一只股票数据
    this.overviewExtraSymbol = null;
    const resetExtra = (vId, dId, vText, dText) => {
      const v = document.getElementById(vId);
      const d = document.getElementById(dId);
      if (v) { v.textContent = vText; v.className = 'score-value' + (vId === 'aspectValue' ? ' aspect' : '') + ' neutral'; }
      if (d) d.textContent = dText || '';
    };
    resetExtra('industryScore', 'industryScoreDetail', '--', '');
    resetExtra('samedayVerdict', 'samedayDetail', '--', '');
    const accEl = document.getElementById('samedayAccuracy'); if (accEl) accEl.textContent = '';
    const confEl = document.getElementById('samedayConfidence'); if (confEl) { confEl.textContent = ''; confEl.className = 'sameday-badge'; }
    const titleEl = document.getElementById('samedayTitle'); if (titleEl) titleEl.textContent = '短期行情';
    const targetEl = document.getElementById('samedayTarget'); if (targetEl) targetEl.textContent = '';
    const btnEl = document.getElementById('samedayLogicBtn'); if (btnEl) btnEl.style.display = 'none';
    const logicEl = document.getElementById('samedayLogic'); if (logicEl) { logicEl.style.display = 'none'; logicEl.innerHTML = ''; }
    // 长期行情卡片复位
    resetExtra('longtermVerdict', 'longtermDetail', '--', '');
    const ltNote = document.getElementById('longtermNote'); if (ltNote) ltNote.textContent = '';
    const ltConf = document.getElementById('longtermConfidence'); if (ltConf) { ltConf.textContent = ''; ltConf.className = 'sameday-badge'; }
    const ltSub = document.getElementById('longtermSubtitle'); if (ltSub) ltSub.textContent = '';
    const ltBtn = document.getElementById('longtermLogicBtn'); if (ltBtn) ltBtn.style.display = 'none';
    const ltLogic = document.getElementById('longtermLogic'); if (ltLogic) { ltLogic.style.display = 'none'; ltLogic.innerHTML = ''; }
    resetExtra('aspectValue', 'aspectDetail', '--', '');

    // 期货关联面板：递增令牌，使上一只股票的迟到异步响应失效
    this.futuresToken = (this.futuresToken || 0) + 1;

    // 信息分析面板（CFA 统一框架）：复位，避免残留上一只股票内容
    const cdBody = document.getElementById('companyDeepBody');
    const cdDate = document.getElementById('companyDeepDate');
    if (cdBody) cdBody.innerHTML = '<div class="ai-empty">正在检查已存的信息分析资料...</div>';
    if (cdDate) cdDate.textContent = '';
    // 20260914h：按钮回默认态（无资料 → 「✨ AI 联网获取」）
    this._setCompanyDeepButtons(false);
    this.companyDeepLoadedSymbol = null;
    this.companyDeepData = null;
  },

  // ---- AI 联网资料补全（issue：内嵌 AI 工具，补全本地未覆盖资料）----
  async loadAIConfig() {
    try {
      const r = await fetch('/api/ai/config');
      this.aiConfig = await r.json();
    } catch {
      this.aiConfig = {
        provider: 'volc', hasKey: false, modelWeb: '', modelLocal: '', modelBackup: '',
        searchMode: 'builtin', hasVolcKey: false, volcModel: '', hasBaiduKey: false,
        mcpQuota: null,
        useCustomProtocol: true,
      };
    }
    return this.aiConfig;
  },

  // 20260903n：按当前搜索方式显示/隐藏对应厂商的 Key 输入框
  syncSearchModeFields() {
    const modeEl = document.getElementById('aiSearchMode');
    const mode = modeEl ? modeEl.value : 'builtin';
    const volcBox = document.getElementById('aiVolcFields');
    const baiduBox = document.getElementById('aiBaiduFields');
    if (volcBox) volcBox.classList.toggle('hidden', mode !== 'volc');
    if (baiduBox) baiduBox.classList.toggle('hidden', mode !== 'baidu');
  },

  // 20261126b：切换服务商时，自动带出该家已存的模型名与 Key 状态。
  // 后端配置按 profiles[provider] 分桶，切回阿里（qwen）只需把下拉拨回去，Key/模型自动回来。
  syncProviderFields() {
    const provEl = document.getElementById('aiProvider');
    const provider = provEl ? provEl.value : 'volc';
    const cfg = this.aiConfig || {};
    const p = (cfg.profiles && cfg.profiles[provider]) || null;
    const webEl = document.getElementById('aiModelWeb');
    const backupEl = document.getElementById('aiModelBackup');
    const localEl = document.getElementById('aiModelLocal');
    const keyEl = document.getElementById('aiApiKey');
    if (webEl) {
      webEl.value = p ? (p.modelWeb || '') : '';
      webEl.placeholder = (p && p.defModel) ? `留空使用默认（${p.defModel}）` : '留空使用默认';
    }
    // 20261127f：备用模型随服务商分桶切换，与另两个模型一起回填
    if (backupEl) backupEl.value = p ? (p.modelBackup || '') : '';
    if (localEl) localEl.value = p ? (p.modelLocal || '') : '';
    if (keyEl) {
      keyEl.value = '';
      // 火山：对话与搜索共用一把 Ark Key，桶里没有但 volcApiKey 已存，也算「已配置」
      const hasKey = (p && p.hasKey) || (provider === 'volc' && !!cfg.hasVolcKey);
      keyEl.placeholder = hasKey ? '该服务商已存 Key，留空保持不变' : '粘贴该服务商的 API Key';
    }
  },

  // 20260902d：双模型设置 —— 联网模型（modelWeb）/ 本地模型（modelLocal）/ useCustomProtocol
  // 20260903n：新增联网搜索方式回填（此前未回填，重开弹窗会被重置为 builtin）+ 火山/百度 Key 字段
  async openAISettings() {
    // 20260917：打开前强制重新拉取服务端最新配置，避免 init 时 loadAIConfig() 未 await 完成
    // 导致 this.aiConfig 为 undefined/旧值，从而误显示「尚未配置 API Key」「内置联网搜索」。
    try { await this.loadAIConfig(); } catch {}
    const cfg = this.aiConfig || { provider: 'volc', modelWeb: '', modelLocal: '', hasKey: false, useCustomProtocol: true };
    document.getElementById('aiProvider').value = cfg.provider || 'volc';
    // 20261126b：按当前服务商带出该家已存的模型名与 Key 状态（分桶后切家即可回填）
    this.syncProviderFields();
    const modeEl = document.getElementById('aiSearchMode');
    if (modeEl) modeEl.value = cfg.searchMode || 'builtin';
    const volcKeyEl = document.getElementById('aiVolcApiKey');
    if (volcKeyEl) volcKeyEl.value = '';
    // 20261127e：火山联网搜索模型已与联网模型共用同一个输入框（#aiModelWeb），不再单独回填。
    const baiduKeyEl = document.getElementById('aiBaiduApiKey');
    if (baiduKeyEl) baiduKeyEl.value = '';
    this.syncSearchModeFields();
    const statusEl = document.getElementById('aiSettingsStatus');
    const localNote = cfg.modelLocal ? '｜本地模型已配置' : '｜本地模型未配置，财报解读将回退到联网模型';
    const protoNote = cfg.useCustomProtocol !== false ? '｜useCustomProtocol 已开启' : '｜useCustomProtocol 已关闭';
    const modeLabels = { builtin: '内置搜索', mcp: '阿里百炼 MCP', volc: '火山豆包', baidu: '百度千帆' };
    let searchNote = '｜搜索方式：' + (modeLabels[cfg.searchMode] || '内置搜索');
    if (cfg.searchMode === 'volc' && !cfg.hasVolcKey) searchNote += '（⚠️ 未配置火山 Key，联网类任务将只做纯推理）';
    if (cfg.searchMode === 'baidu' && !cfg.hasBaiduKey) searchNote += '（⚠️ 未配置百度 Key，联网类任务将只做纯推理）';
    // 阿里 MCP 免费额度本地计数展示：用尽后只做纯推理，不自动改走内置搜索
    const mq = cfg.mcpQuota;
    if (cfg.searchMode === 'mcp' && mq && typeof mq.count === 'number') {
      if (mq.count >= mq.limit) {
        searchNote += `（⚠️ 免费额度已用尽：本地成功调用 ${mq.count}/${mq.limit}，联网类任务将只做纯推理）`;
      } else if (mq.count >= (mq.warnAt || 1800)) {
        searchNote += `（⚠️ 免费额度即将用尽：已成功调用 ${mq.count}/${mq.limit}，用尽后只做纯推理）`;
      } else {
        searchNote += `（免费额度已用 ${mq.count}/${mq.limit}，用尽后只做纯推理）`;
      }
    }
    const provLabel = (cfg.profiles && cfg.profiles[cfg.provider] && cfg.profiles[cfg.provider].label) || cfg.provider;
    // 20261127f：展示最近一次备用兜底及失败分类，让用户知道模型为何被换掉
    let backupNote = '';
    const bf = cfg.lastBackupFallback;
    if (bf && bf.from && bf.to) backupNote = `｜🛟 最近兜底：${bf.from} → ${bf.to}（${bf.label || bf.kind}）`;
    statusEl.textContent = `服务商：${provLabel}｜` + (cfg.hasKey ? '✅ 已配置 API Key（如无需更改请留空）' : '⚠️ 尚未配置 API Key') + localNote + protoNote + searchNote + backupNote;
    statusEl.className = 'ai-settings-status ' + (cfg.hasKey ? 'ok' : 'warn');
    document.getElementById('aiSettingsModal').classList.remove('hidden');
  },

  closeAISettings() {
    document.getElementById('aiSettingsModal').classList.add('hidden');
  },

  async saveAISettings() {
    const provider = document.getElementById('aiProvider').value;
    const apiKey = document.getElementById('aiApiKey').value;
    const modelWeb = document.getElementById('aiModelWeb').value;
    const modelBackupEl = document.getElementById('aiModelBackup');
    const modelBackup = modelBackupEl ? modelBackupEl.value : '';
    const modelLocal = document.getElementById('aiModelLocal').value;
    const searchMode = document.getElementById('aiSearchMode').value;
    const volcEl = document.getElementById('aiVolcApiKey');
    const baiduEl = document.getElementById('aiBaiduApiKey');
    const volcApiKey = volcEl ? volcEl.value : '';
    // 20261127e：单输入框同源——火山联网搜索模型与联网模型强制一致，避免两处取值冲突。
    const volcModel = modelWeb;
    const baiduApiKey = baiduEl ? baiduEl.value : '';
    const statusEl = document.getElementById('aiSettingsStatus');
    statusEl.textContent = '保存中…';
    statusEl.className = 'ai-settings-status';
    try {
      const r = await fetch('/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider, apiKey, modelWeb, modelBackup, modelLocal, useCustomProtocol: true,
          searchMode, volcApiKey, volcModel, baiduApiKey,
        }),
      });
      const j = await r.json();
      if (j.success) {
        this.aiConfig = j.config;
        const modeLabels = { builtin: '内置搜索', mcp: '阿里百炼 MCP', volc: '火山豆包（每月500次免费）', baidu: '百度千帆（每日100次免费）' };
        let warn = '';
        if (j.config.searchMode === 'volc' && !j.config.hasVolcKey) warn = '，⚠️ 火山 Key 为空将回退内置搜索';
        if (j.config.searchMode === 'baidu' && !j.config.hasBaiduKey) warn = '，⚠️ 百度 Key 为空将回退内置搜索';
        // 20260904c：保存后回显阿里 MCP 免费额度本地计数
        if (j.config.searchMode === 'mcp' && j.config.mcpQuota && typeof j.config.mcpQuota.count === 'number') {
          warn += `，免费额度已用 ${j.config.mcpQuota.count}/${j.config.mcpQuota.limit}（用尽自动回退内置）`;
        }
        statusEl.textContent = `✅ 已保存（搜索方式：${modeLabels[j.config.searchMode] || '内置搜索'}${warn}）`;
        statusEl.className = 'ai-settings-status ok';
        // 20261126b：不兼容组合（如火山模型 + 阿里 MCP）→ 保持弹窗展示警告，不自动关闭
        if (Array.isArray(j.warnings) && j.warnings.length) {
          statusEl.textContent = '⚠️ 已保存，但该组合不会生效：' + j.warnings.join('；');
          statusEl.className = 'ai-settings-status warn';
          return;
        }
        setTimeout(() => this.closeAISettings(), 1200);
      } else {
        statusEl.textContent = '❌ 保存失败：' + (j.error || '未知错误');
        statusEl.className = 'ai-settings-status warn';
      }
    } catch (e) {
      statusEl.textContent = '❌ 网络错误：' + e.message;
      statusEl.className = 'ai-settings-status warn';
    }
  },

  async runAIAugment(force) {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    const body = document.getElementById('aiAugmentBody');
    const btn = document.getElementById('aiAugmentBtn');
    const refreshBtn = document.getElementById('aiAugmentRefresh');
    if (!body || !btn) return; // 概览页 AI 补全卡已移除，安全退出
    if (!this.aiConfig || !this.aiConfig.hasKey) {
      this.aiConfig = await this.loadAIConfig();
    }
    if (!this.aiConfig || !this.aiConfig.hasKey) {
      body.innerHTML = '<div class="ai-empty">⚠️ 尚未配置 API Key。请点击左侧栏「⚙️ AI 联网设置」填入当前服务商的 API Key。</div>';
      return;
    }
    btn.disabled = true;
    btn.textContent = '搜索中…';
    refreshBtn.style.display = 'none';
    body.innerHTML = '<div class="ai-loading"><div class="loading-spinner"></div><p>AI 正在联网搜索 ' + (this.escapeHtml(this.currentData?.name || symbol)) + ' 的最新资料…</p></div>';
    try {
      const r = await fetch('/api/ai/augment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, stockName: this.currentData?.name || '', industry: '', force: !!force }),
      });
      const j = await r.json();
      if (j.success) {
        this.renderAIAugment(j);
      } else {
        body.innerHTML = '<div class="ai-empty">❌ ' + this.escapeHtml(j.message || '请求失败') + '</div>';
      }
    } catch (e) {
      body.innerHTML = '<div class="ai-empty">❌ 网络错误：' + this.escapeHtml(e.message) + '</div>';
    } finally {
      btn.disabled = false;
      btn.textContent = '一键补全';
    }
  },

  renderAIAugment(j) {
    const body = document.getElementById('aiAugmentBody');
    const dateEl = document.getElementById('aiAugmentDate');
    const refreshBtn = document.getElementById('aiAugmentRefresh');
    this.aiAugmentSymbol = this.currentSymbol; // 记录当前补全所属股票，供切换判断
    const d = new Date(j.date);
    const pad = (n) => String(n).padStart(2, '0');
    dateEl.textContent = (j.cached ? '缓存于 ' : '更新于 ') +
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    refreshBtn.style.display = '';
    let html = '<div class="ai-markdown">' + this.renderMarkdown(j.content) + '</div>';
    if (j.sources && j.sources.length) {
      html += '<div class="ai-sources"><div class="ai-sources-title">参考链接</div><ul>' +
        j.sources.map((u) => '<li><a href="' + this.escapeHtml(u) + '" target="_blank" rel="noopener">' + this.escapeHtml(u) + '</a></li>').join('') +
        '</ul></div>';
    }
    if (j.stale) {
      const lu = (j.fetchedAt || j.factMaxDate || '').toString().slice(0, 10);
      html += '<div class="mx-stale-note">⚠️ 本地事实已过期（最后更新 ' + this.escapeHtml(lu || '未知') + '），点击「一键补全」可重新抓取最新数据</div>';
    }
    const modeText = j.mode === 'local' ? '由本地公开资料（东财F10/巨潮）生成，未联网' : '由 AI 联网搜索生成';
    html += '<div class="ai-foot-note">' + modeText + '，仅供参考，请自行核实。模型：' + this.escapeHtml(j.model || '') + '</div>';
    body.innerHTML = html;
  },

  // ---- AI 估值大模型（提示词驱动，读取 prompts/valuation-system.md）----
  async loadValuationAICache() {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    const body = document.getElementById('valuationAiBody');
    if (!body) return;
    try {
      const resp = await fetch(`/api/ai/valuation/${encodeURIComponent(symbol)}`);
      const data = await resp.json();
      if (this.currentSymbol !== symbol) return;
      if (data.success && (data.dedicated || (data.cached && data.content))) {
        // 20260908l：登记券商专属模型标的（供 runValuationAI 跳过 apiKey 校验/保留综合估值卡）
        if (data.dedicated && data.broker) {
          this._brokerSymbols = this._brokerSymbols || new Set();
          this._brokerSymbols.add(symbol);
        }
        this.renderValuationAI(data);
      } else if (data.expiredByAnchor && body) {
        // 20261127a：财报期已更新（新一期财报入库）→ 上一期 AI 结论作废，提示用户按新财报重新生成（不消耗额度）
        body.innerHTML = '<div style="color:#888;font-size:13px;padding:8px 0">财报期已更新，上一期 AI 估值结论已失效。点击「✨ AI 估值」可按新财报重新生成。</div>';
      }
    } catch {}
  },

  // 20260908l/p/q/r + 20260916g + 20260919f：该标的是否走专属确定性估值模型（601318 平安 / 券商 / 688289 圣湘 / 603288 海天 / 600460 士兰 / 600909 华安 / 000783 长江 / 300319 麦捷 / 688660 电气风电 / 000902 新洋丰 / 002643 万润）
  _isDedicated(sym) {
    const bare = String(sym || '').replace(/^(sh|sz|bj)/i, '');
    return bare === '601318' || bare === '688289' || bare === '603288' || bare === '600460' || bare === '600909' || bare === '000783' || bare === '300319' || bare === '688660' || bare === '000902' || bare === '002643' || !!(this._brokerSymbols && this._brokerSymbols.has(sym));
  },

  async runValuationAI(force) {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    const body = document.getElementById('valuationAiBody');
    const btn = document.getElementById('valuationAiBtn');
    if (!body || !btn) return;
    // 20260905j：点击即切换到 AI 视图（隐藏规则版估值，同一模块原地展示 AI 结果）
    // 20260908c/l：601318 与券商专属模型标的保留规则版综合估值卡片，只把 AI 估值文本卡片换成专属明细卡
    const deepConc = document.getElementById('deepConclusion');
    if (deepConc && !this._isDedicated(this.currentSymbol)) deepConc.style.display = 'none';
    body.style.display = '';
    // 20260908b/l：专属确定性估值模型（601318/券商配置标的）无需 API Key，跳过密钥校验
    if (!this._isDedicated(this.currentSymbol)) {
      if (!this.aiConfig || !this.aiConfig.hasKey) {
        this.aiConfig = await this.loadAIConfig();
      }
      if (!this.aiConfig || !this.aiConfig.hasKey) {
        body.innerHTML = '<div class="ai-empty">⚠️ 尚未配置 API Key。请点击左侧栏「⚙️ AI 联网设置」填入当前服务商的 API Key。</div>';
        return;
      }
    }
    btn.disabled = true;
    btn.textContent = '估值中…';
    body.innerHTML = '<div class="ai-loading"><div class="loading-spinner"></div><p>AI 估值大模型正在联网检索 ' + (this.escapeHtml(this.currentData?.name || symbol)) + ' 的行情/财报…</p></div>';
    try {
      const r = await fetch('/api/ai/valuation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, stockName: this.currentData?.name || '', industry: '', force: !!force }),
      });
      const j = await r.json();
      if (this.currentSymbol !== symbol) return;
      if (j.success) {
        this.renderValuationAI(j);
      } else {
        body.innerHTML = '<div class="ai-empty">❌ ' + this.escapeHtml(j.message || '请求失败') + '</div>';
      }
    } catch (e) {
      body.innerHTML = '<div class="ai-empty">❌ 网络错误：' + this.escapeHtml(e.message) + '</div>';
    } finally {
      btn.disabled = false;
      btn.textContent = this._isDedicated(this.currentSymbol) ? '专属估值模型' : 'AI 估值';
    }
  },

  // 20260905k：解析 AI 估值输出的【机器可读摘要】JSON 块（提示词要求正文末尾固定附）
  _parseValuationSummary(content) {
    const text = String(content || '');
    const blocks = text.match(/```json\s*([\s\S]*?)```/g);
    if (!blocks || !blocks.length) return null;
    let s;
    try { s = JSON.parse(blocks[blocks.length - 1].replace(/```json\s*|\s*```/g, '').trim()); } catch { return null; }
    if (!s || !s.overallRating) return null;
    const lo = Number(s.fairValueLow), hi = Number(s.fairValueHigh);
    return {
      overallRating: String(s.overallRating),
      currentPrice: Number(s.currentPrice),
      fairValueRange: (isFinite(lo) && isFinite(hi)) ? [lo, hi] : null,
      fairValueCenter: isFinite(Number(s.fairValueCenter)) ? Number(s.fairValueCenter) : null,
      methodsUsed: Array.isArray(s.methodsUsed) ? s.methodsUsed.map(x => String(x)) : [],
    };
  },

  _stripValuationSummary(content) {
    return String(content || '')
      .replace(/```json[\s\S]*?```/g, '')
      .replace(/【机器可读摘要】[^\n]*/g, '')
      .trim();
  },

  _colorizeValuationText(html) {
    // 20260905r → 20260906e：AI 估值结论文本的语义着色（仅展示层，跳过 HTML 标签内部）
    // 实测 AI 正文从不出现「利好/利空」字面词，改为按标点切段、整段语义着色：
    // 利好段=红，利空段=绿，同段多空混合=黄；章节标题/命中提示/警告符号=黄
    return html.split(/(<[^>]+>)/g).map(part => {
      if (!part || /^</.test(part)) return part; // 标签原样
      return this._colorizeValuationChunk(part);
    }).join('');
  },

  _colorizeValuationChunk(text) {
    // 利好关键词（红）
    const RE_BULL = /(低估|被低估|安全边际|保护|支撑|提振|看好|积极|正面|乐观|充裕|稳健|修复|改善|优势|吸引力|高股息|竞争优势|护城河强)/;
    // 利空关键词（绿）。（?<!无)风险 排除"无风险利率"误判
    const RE_BEAR = /(亏损|恶化|偏高|过高|承压|压力大|压力较大|缩水|回避|高估|负面|悲观|侵蚀|流出|为负|下滑|下行|疲弱|疲软|减值|质押|退市|杠杆|占用严重|谨慎|跌破|回落|失效|失真|紧张|存疑|偏离|价格战|评级：弱|依赖|拖累|(?<!无)风险)/;
    // 用占位符保护已确定的着色片段，避免二次包裹
    const parts = [];
    const hold = (wrapped) => { parts.push(wrapped); return `\u0000${parts.length - 1}\u0000`; };
    let t = text
      .replace(/【[^】]+】/g, m => hold(`<span class="ai-text-key">${m}</span>`))
      .replace(/命中\d+项|⚠/g, m => hold(`<span class="ai-text-key">${m}</span>`));
    // 按句读切段，整段判色（同段多空并存→黄）
    t = t.replace(/[^，。；！？\n]+[，。；！？]?/g, seg => {
      if (!seg.trim()) return seg;
      const bull = RE_BULL.test(seg), bear = RE_BEAR.test(seg);
      if (bull && bear) return hold(`<span class="ai-text-key">${seg}</span>`);
      if (bull) return hold(`<span class="ai-text-bullish">${seg}</span>`);
      if (bear) return hold(`<span class="ai-text-bearish">${seg}</span>`);
      return seg;
    });
    return t.replace(/\u0000(\d+)\u0000/g, (_, i) => parts[Number(i)]);
  },

  renderValuationAI(j) {
    const body = document.getElementById('valuationAiBody');
    const dateEl = document.getElementById('valuationAiDate');
    if (!body) return;
    // 20260905j：AI 内容渲染时切换视图（缓存命中/生成成功均隐藏规则版估值，同模块原地显示 AI 结果）
    // 20260908c：专属模型(601318)保留规则版估值卡片，只替换 AI 估值文本卡片
    // 20260908m：顶部「综合估值评级」可视化卡对所有个股常显（统一平安模板布局：顶部滑条卡 + 明细卡）
    const deepConc = document.getElementById('deepConclusion');
    if (deepConc) deepConc.style.display = '';
    body.style.display = '';
    // ===== 20260908l：券商专属「分类+估值」卡片（仅配置了券商模型的标的），展示方式参照 601318 样本 =====
    // ① 券商分类判定（6指标+来源 → 三维评分 → 决策树） ② 估值模型计算过程（假设/乘数 + 输入数据出处）
    if (j && j.dedicated && j.broker) {
      const btn = document.getElementById('valuationAiBtn');
      if (btn) btn.textContent = '专属估值模型';
      if (dateEl) dateEl.textContent = (j.reportLabel ? j.reportLabel + ' · ' : '') + '确定性计算（无 AI 参与）';
      const ratingMap = { '低估': 'vd-rating-low', '买入': 'vd-rating-low', '合理': 'vd-rating-mid', '高估': 'vd-rating-high', '需人工复核': 'vd-rating-mid', '无法评级': 'vd-rating-mid' };
      const ratingCls = ratingMap[j.rating] || 'vd-rating-mid';
      const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
      const fmt = (x) => (x == null || x === '' ? 'N/A' : Number(x).toFixed(2));
      const fmtRange = (r) => (r && r.length === 2) ? `${fmt(r[0])} ~ ${fmt(r[1])}` : 'N/A';
      const metricsRows = (j.metricsRows || []).map(m => `
        <tr><td class="vd-label">${esc(m.label)}</td><td class="vd-value">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const scoreRows = (j.scoreRows || []).map(m => `
        <tr><td class="vd-label">${esc(m.label)}</td><td class="vd-value">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const modelRows = (j.modelRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);font-variant-numeric:tabular-nums;">${esc(m.value)}</td></tr>`).join('');
      const srcRows = (j.modelSources || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      body.innerHTML = `
        <div class="vd-card">
          <div class="vd-head">
            <span class="vd-title">🏦 ${esc(j.stockName || '')}（${esc(j.symbol || '')}）券商专属估值模型</span>
            <span class="vd-badge ${ratingCls}">${esc(j.rating || 'N/A')}</span>
          </div>
          <div class="vd-intervals">
            <div class="vd-iv"><span>综合估值区间（${esc(j.typeName || '')} · ${esc(j.primaryModel || '')}）</span><b>${fmtRange(j.fairValueRange)}</b></div>
            <div class="vd-iv"><span>当前股价${j.currentPB != null ? ' / 当前PB ' + fmt(j.currentPB) + ' 倍' : ''}</span><b>${j.currentPrice != null ? '¥' + fmt(j.currentPrice) : 'N/A'}</b></div>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">① 券商分类判定（6 指标 → 三维评分 → 决策树）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>核心指标</th><th>数值</th><th>来源</th></tr></thead>
              <tbody>${metricsRows}</tbody>
            </table>
            <table class="vd-table vd-src-table">
              <thead><tr><th>三维评分</th><th>得分</th><th>阈值（写死）</th></tr></thead>
              <tbody>${scoreRows}</tbody>
            </table>
            <div class="vd-formula">${esc(j.decisionNote || '')}</div>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">② 估值模型计算过程（${esc(j.primaryModel || '')}）</div>
            <table class="vd-table">
              <thead><tr><th>步骤</th><th>算式与结果</th></tr></thead>
              <tbody>${modelRows}</tbody>
            </table>
            <div class="vd-src-block">
              <div class="vd-src-title">输入数据出处</div>
              <table class="vd-table vd-src-table">
                <tbody>${srcRows}</tbody>
              </table>
            </div>
          </div>
          <div class="vd-foot">口径：分类与估值全部由确定性代码计算（阈值/乘数写死，输入锁死 ⇒ 结果锁死，与 AI 模型无关）。核心风险：${esc(j.riskPoint || '')}</div>
        </div>`;
      body.classList.add('dedicated-valuation');
      return;
    }
    // ===== 20260908t→20260922b/c：华安证券（600909）动态估值框架 V3.0 卡片（指令9：SOTP 权重自适应 + 影子股模式） =====
    // 布局 = 平安统一模板（vd-card 骨架）；内容 = 守门员自检 + 口径分离 + PB/SOTP/PE 动态加权（指令9）+ 评级与对比 + 风险监测；权重/模式随指令9实时计算动态渲染。
    if (j && j.dedicated && j.huaan) {
      const btn = document.getElementById('valuationAiBtn');
      if (btn) btn.textContent = '专属估值模型';
      if (dateEl) dateEl.textContent = (j.reportLabel ? j.reportLabel + ' · ' : '') + '确定性计算（无 AI 参与）';
      const ratingMap = { '低估': 'vd-rating-low', '买入': 'vd-rating-low', '合理': 'vd-rating-mid', '高估': 'vd-rating-high', '需人工复核': 'vd-rating-mid', '无法评级': 'vd-rating-mid' };
      const ratingCls = ratingMap[j.rating] || 'vd-rating-mid';
      const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
      // 指令9：权重/模式/标题随实时计算动态渲染（不再写死 V2.0 固定权重）
      const hVer = j.version || 'V3.0';
      const sd = j.sotpDynamic || {};
      const sdModeLabel = { shadow: '影子股模式', elevated: '显著参股模式', normal: '常规模式' }[sd.mode] || '';
      const sdW = sd.weights || { pb: 0.6, sotp: 0.3, pe: 0.1 };
      const wLabel = `PB ${Math.round(sdW.pb * 100)}% + SOTP ${Math.round(sdW.sotp * 100)}% + PE ${Math.round(sdW.pe * 100)}%`;
      const frStrip = (j.freshnessRows && j.freshnessRows.length) ? (() => {
        const stale = j.freshnessRows.filter(f => f.stale);
        const items = j.freshnessRows.map(f => esc(f.label) + ' ' + esc(f.asOf) + '（' + f.ageDays + '天）' + (f.stale ? '⚠️' : ''));
        return '<div class="vd-note">⏱ 数据时效：' + items.join(' · ') + (stale.length ? '　⚠️ ' + stale.length + ' 项超龄，请复核更新' : '　✅ 全部在有效期内') + '</div>';
      })() : '';
      const fmt = (x) => (x == null || x === '' ? 'N/A' : Number(x).toFixed(2));
      const fmtRange = (r) => (r && r.length === 2) ? `${fmt(r[0])} ~ ${fmt(r[1])}` : 'N/A';
      const guardRows = (j.guardRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);white-space:nowrap;">${esc(m.status)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const dualEpsRows = (j.dualEpsRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const detailRows = (j.detailRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const compareRows = (j.compareRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const riskRows = (j.riskMonitorRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.light)}</td></tr>`).join('');
      // 20261029p：V3.0 异步数据自适应架构新区块——数据契约表 / 权重说明 / 降级留痕 / 三态输出+置信度
      const contractRows = (j.contractRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const dlogRows = (j.downgradeLog || []).map(d => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(d.item)}</td><td style="text-align:left;color:var(--text-primary);">${esc(d.why)}</td><td style="text-align:center;color:var(--text-primary);white-space:nowrap;">${esc(d.level)}</td><td style="text-align:left;color:var(--text-primary);">${esc(d.impact)}</td></tr>`).join('');
      // 20261030c：估值结构拆解 · 强制披露（五条：分项拆解/评级口径/影子股溢价/置信度/PB口径）
      const structureRows = (j.structureRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const stateBadge = j.outputState ? `<span style="margin-left:8px;padding:2px 8px;border-radius:10px;font-size:12px;background:rgba(240,185,123,0.15);color:var(--accent,#F0B97B);">${esc(j.outputState)} · 置信度 ${esc(j.confidence)}%</span>` : '';
      body.innerHTML = `
        <div class="vd-card">
          <div class="vd-head">
            <span class="vd-title">🛡️ ${esc(j.stockName || '')}（${esc(j.symbol || '')}）动态估值框架 ${esc(hVer)}${sdModeLabel ? ' · ' + esc(sdModeLabel) : ''}${stateBadge}</span>
            <span class="vd-badge ${ratingCls}">${esc(j.rating || 'N/A')}</span>
          </div>
          <div class="vd-intervals">
            <div class="vd-iv"><span>综合目标价（${wLabel}）/ 当前股价</span><b>¥${fmt(j.fairValueCenter)} / ${j.currentPrice != null ? '¥' + fmt(j.currentPrice) : 'N/A'}</b></div>
            <div class="vd-iv"><span>目标价区间（下限×0.9 触发低估 ~ 上限×1.05 触发高估）</span><b>${fmtRange(j.fairValueRange)}</b></div>
          ${frStrip}
          ${j.summaryNote ? `<div class="vd-note">📋 ${esc(j.summaryNote)}</div>` : ''}
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">① 守门员自检（指令0：不通过即终止估值）</div>
            <table class="vd-table">
              <thead><tr><th>检测项</th><th>状态</th><th>检测详情</th></tr></thead>
              <tbody>${guardRows}</tbody>
            </table>
            <div class="vd-formula"><b>${esc(j.caliberNote || '')}</b></div>
          </div>
          ${contractRows ? `
          <div class="vd-sec">
            <div class="vd-sec-title">② 数据契约表（异步数据自适应·第一层：无契约裸数据一律拒收）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>指标（层级）</th><th>期差/成熟度/结转标注</th><th>数值 ｜ 频率 ｜ 来源 ｜ 报告期</th></tr></thead>
              <tbody>${contractRows}</tbody>
            </table>
          </div>` : ''}
          <div class="vd-sec">
            <div class="vd-sec-title">${contractRows ? '③' : '②'} 核心数据摘要（双 EPS 口径分离 · 指令1）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源（附时间戳）</th></tr></thead>
              <tbody>${dualEpsRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">${contractRows ? '④' : '③'} 估值过程明细表（指令2 / 指令9 / 规则9：权重 ${wLabel}）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>步骤</th><th>算式与结果</th><th>来源</th></tr></thead>
              <tbody>${detailRows}</tbody>
            </table>
          </div>
          ${j.weightsNote ? `
          <div class="vd-sec">
            <div class="vd-sec-title">${contractRows ? '⑤' : '④'} 本次权重及调整原因（规则7-8：方法成熟度动态加权）</div>
            <div class="vd-formula">${esc(j.weightsNote)}</div>
          </div>` : ''}
          ${dlogRows ? `
          <div class="vd-sec">
            <div class="vd-sec-title">${contractRows ? '⑥' : '⑤'} 降级留痕（第四层：L0 正常 → L1 结转 → L2 区间化 → L3 降权 → L4 待更新）</div>
            <table class="vd-table">
              <thead><tr><th>指标</th><th>原因</th><th>级别</th><th>对目标价的影响</th></tr></thead>
              <tbody>${dlogRows}</tbody>
            </table>
          </div>` : ''}
          ${structureRows ? `
          <div class="vd-sec">
            <div class="vd-sec-title">${contractRows ? '⑦' : '⑤'} 估值结构拆解 · 强制披露（分项拆解 / 评级口径 / 影子股溢价 / 置信度 / PB口径）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>披露项</th><th>内容（全部动态计算）</th><th>依据</th></tr></thead>
              <tbody>${structureRows}</tbody>
            </table>
          </div>` : ''}
          <div class="vd-sec">
            <div class="vd-sec-title">${contractRows ? '⑧' : '④'} 综合目标价、评级与上次对比（指令3 / 规则12 区间判定）</div>
            <div class="vd-formula">${esc(j.positionNote || '')}</div>
            <table class="vd-table" style="margin-top:8px;">
              <tbody>${compareRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">${contractRows ? '⑨' : '⑤'} 风险监测（指令4）</div>
            <table class="vd-table">
              <tbody>${riskRows}</tbody>
            </table>
          </div>
          <div class="vd-foot">口径：全部由确定性代码计算（输入锁死 ⇒ 结果锁死，与 AI 模型无关）；守门员任一项终止则历史结论不再外推；异步数据自适应架构下黄/红项自动区间化并留痕，不输出伪精确点值。${esc(j.decisionNote || '')}【关键风险】${esc(j.riskNote || '')}</div>
        </div>`;
      body.classList.add('dedicated-valuation');
      return;
    }
    // ===== 20260908w：圣湘生物（688289）专属「V2.0_全动态」卡片 =====
    // 布局 = 平安统一模板（vd-card 骨架：头部+徽章 / 区间行 / 分节 / 脚注）；
    // 内容 = 动态时间引擎 + 画像诊断 + 动态SOTP + 五重交叉验证 + 权重自适应 + 三情景 + 兜底状态。
    if (j && j.dedicated && j.sanxi) {
      const btn = document.getElementById('valuationAiBtn');
      if (btn) btn.textContent = '专属估值模型';
      if (dateEl) dateEl.textContent = (j.reportLabel ? j.reportLabel + ' · ' : '') + (j.version || 'V2.0_全动态') + '（无 AI 参与）';
      const ratingMap = { '低估': 'vd-rating-low', '买入': 'vd-rating-low', '合理': 'vd-rating-mid', '高估': 'vd-rating-high', '需人工复核': 'vd-rating-mid', '无法评级': 'vd-rating-mid' };
      const ratingCls = ratingMap[j.rating] || 'vd-rating-mid';
      const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
      const frStrip = (j.freshnessRows && j.freshnessRows.length) ? (() => {
        const stale = j.freshnessRows.filter(f => f.stale);
        const items = j.freshnessRows.map(f => esc(f.label) + ' ' + esc(f.asOf) + '（' + f.ageDays + '天）' + (f.stale ? '⚠️' : ''));
        return '<div class="vd-note">⏱ 数据时效：' + items.join(' · ') + (stale.length ? '　⚠️ ' + stale.length + ' 项超龄，请复核更新' : '　✅ 全部在有效期内') + '</div>';
      })() : '';
      const fmt = (x) => (x == null || x === '' ? 'N/A' : Number(x).toFixed(2));
      const fmtRange = (r) => (r && r.length === 2) ? `${fmt(r[0])} ~ ${fmt(r[1])}` : 'N/A';
      const reportHeadRows = (j.reportHeadRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source || '')}</td></tr>`).join('');
      const diagRows = (j.diagRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const coreRows = (j.coreRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const sotpRows = (j.sotpRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const xvalRows = (j.xvalRows || []).map(m => `
        <tr><td class="vd-label">${esc(m.model)}</td><td class="vd-value">${fmt(m.perShare)}</td><td class="vd-value">${esc(m.weight)}</td><td class="vd-value">${fmt(m.contribution)}</td><td style="text-align:left;color:var(--text-secondary);font-size:12px;">${esc(m.note)}</td></tr>`).join('');
      const weightRows = (j.weightRows || []).map(m => `<div class="vd-note">⚖️ ${esc(m.text)}</div>`).join('');
      const fallbackRows = (j.fallbackFlags || []).map(s => `<div class="vd-note vd-warn">🛟 ${esc(s)}</div>`).join('') || '<div class="vd-note">✅ 机构预期 / 最新季报 / 行业倍数三项数据齐备，未触发兜底回退</div>';
      const scenRows = (j.scenRows || []).map(m => `
        <tr><td class="vd-label">${esc(m.name)}</td><td class="vd-value">¥${fmt(m.value)}</td><td style="text-align:left;color:var(--text-secondary);font-size:12px;">${esc(m.note)}</td></tr>`).join('');
      // 20261029r：V3.0 三轨并行新区块——五表锚定/三轨明细/风险折价/异常警报
      const fiveTableRows = (j.fiveTableRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}${m.source ? `<div class="vd-src" style="display:block;margin-top:2px;font-size:11px;">${esc(m.source)}</div>` : ''}</td></tr>`).join('');
      const threeTrackRows = (j.threeTrackRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}${m.source ? `<div class="vd-src" style="display:block;margin-top:2px;font-size:11px;">${esc(m.source)}</div>` : ''}</td></tr>`).join('');
      const riskDiscRows = (j.riskDiscRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.item)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.trigger)}</td><td class="vd-value" style="white-space:nowrap;">${m.disc > 0 ? '−' + (m.disc * 100).toFixed(1) + '%' : '不触发'}</td><td style="text-align:left;color:var(--text-secondary);font-size:12px;">${esc(m.scope)}</td></tr>`).join('');
      const alertNotes = (j.alerts && j.alerts.length)
        ? j.alerts.map(s => `<div class="vd-note vd-warn">⚠️ ${esc(s)}</div>`).join('')
        : '<div class="vd-note">✅ 未触发任何异常检测（5 触发器全部通过）</div>';
      body.innerHTML = `
        <div class="vd-card">
          <div class="vd-head">
            <span class="vd-title">🧬 ${esc(j.stockName || '')}（${esc(j.symbol || '')}）专属估值模型${j.version ? ' · ' + esc(j.version) : ''}</span>
            <span class="vd-badge ${ratingCls}">${esc(j.rating || 'N/A')}</span>
          </div>
          <div class="vd-intervals">
            <div class="vd-iv"><span>三轨并行最终区间（折价后 · 每股）</span><b>${fmtRange(j.fairValueRange)}</b></div>
            <div class="vd-iv"><span>三轨合成中枢 / 当前股价</span><b>¥${fmt(j.fairValueCenter)} / ${j.currentPrice != null ? '¥' + fmt(j.currentPrice) : 'N/A'}</b></div>
          ${frStrip}
          ${j.summaryNote ? `<div class="vd-note">📋 ${esc(j.summaryNote)}</div>` : ''}
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">数据层 · 五表锚定（表A硬锚 / 表B软锚禁倒推 / 表C TTM唯一合法桥接 / 表D实时 / 表E可比中位）</div>
            <table class="vd-table">
              <thead><tr><th>锚定表</th><th>数值与出处</th></tr></thead>
              <tbody>${fiveTableRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">估值层 · 三轨并行（轨道I 相对估值 50% + 轨道II SOTP 35% + 轨道III 历史分位 15%，缺口权重再分配）</div>
            <table class="vd-table">
              <thead><tr><th>轨道</th><th>算式与结果</th></tr></thead>
              <tbody>${threeTrackRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">异常检测 · 5 触发器状态（区间倒挂 / 轨间背离 / TTM 缺口 / 极端分位 / 商誉）</div>
            ${alertNotes}
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">风险折价（合成后施加 · 仅下调不回加；合计系数 ${j.totalDiscCoef != null ? esc(j.totalDiscCoef) : 'N/A'}）</div>
            <table class="vd-table">
              <thead><tr><th>折价项</th><th>触发条件</th><th>幅度</th><th>作用范围</th></tr></thead>
              <tbody>${riskDiscRows}</tbody>
            </table>
          </div>
          ${j.consoNote ? `<div class="vd-note">🔗 ${esc(j.consoNote)}</div>` : ''}
          <div class="vd-note">—— 以下为 V2.1 六模型 legacy 附录（完整保留运行 · 参照不参与三轨合成）——</div>
          <div class="vd-sec">
            <div class="vd-sec-title">⓪ 动态时间引擎（基准日=系统日，自动映射财报期）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源</th></tr></thead>
              <tbody>${reportHeadRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">① 公司画像动态诊断（每次运行自动刷新 → 模型路由）</div>
            <table class="vd-table">
              <thead><tr><th>诊断项</th><th>判定与路由</th></tr></thead>
              <tbody>${diagRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">② 核心假设与数据出处</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源</th></tr></thead>
              <tbody>${coreRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">③ 动态 SOTP 分部估值明细（核心模型）</div>
            <table class="vd-table">
              <thead><tr><th>板块 / 步骤</th><th>算式与结果</th></tr></thead>
              <tbody>${sotpRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">④ 六模型交叉验证汇总（基准情景 · 权重自适应后）</div>
            <table class="vd-table">
              <thead><tr><th>模型</th><th>每股(元)</th><th>权重</th><th>加权贡献</th><th>说明</th></tr></thead>
              <tbody>${xvalRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑤ 权重自适应分配（±5%规则联动）与兜底状态</div>
            ${weightRows}
            ${fallbackRows}
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑥ 三情景测试（行业倍数 ±10%）</div>
            ${(j.secAxis && j.secAxis.note) ? `<div class="vd-note vd-axis-hl">🔎 ${esc(j.secAxis.note)}</div>` : ''}
            ${(j.secAxis && j.secAxis.anchorLine) ? `<div class="vd-note vd-axis-anchor">📐 ${esc(j.secAxis.anchorLine)}</div>` : ''}
            <table class="vd-table">
              <thead><tr><th>情景</th><th>综合每股(元)</th><th>参数设定</th></tr></thead>
              <tbody>${scenRows}</tbody>
            </table>
          </div>
          ${(j.sellExpRows && j.sellExpRows.length) ? `
          <div class="vd-sec">
            <div class="vd-sec-title">⑦ 销售费用显性调整模块（性质拆解 / SOTP 差异化 / Forward PE 费用效率 / EV-EBITDA 列示）</div>
            <table class="vd-table">
              <thead><tr><th>步骤 / 判定项</th><th>判定与算式</th></tr></thead>
              <tbody>${j.sellExpRows.map(m => `<tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}${m.source ? `<div class="vd-src" style="display:block;margin-top:2px;font-size:11px;">${esc(m.source)}</div>` : ''}</td></tr>`).join('')}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑧ 销售费用情景测试（费用优化 / 基准 / 费用恶化）</div>
            <table class="vd-table">
              <thead><tr><th>情景</th><th>综合每股(元)</th><th>参数设定与传导</th></tr></thead>
              <tbody>${(j.sellExpScenRows || []).map(m => `<tr><td class="vd-label">${esc(m.name)}</td><td class="vd-value">¥${fmt(m.value)}</td><td style="text-align:left;color:var(--text-secondary);font-size:12px;">${esc(m.note)}</td></tr>`).join('')}</tbody>
            </table>
          </div>` : ''}
          <div class="vd-formula">${esc(j.decisionNote || '')}</div>
          <div class="vd-foot">口径：顶层结论（评级/区间/中枢）= V3.0 三轨并行（五表锚定+TTM拼接唯一合法桥接+风险折价仅下调），全部由确定性代码计算，与 AI 模型无关；V2.1 六模型附录参照不参与合成。假设项已在表中标注。【关键风险】${esc(j.riskNote || '')}</div>
        </div>`;
      body.classList.add('dedicated-valuation');
      return;
    }
    // ===== 20260908o：海天味业（603288）专属「动态估值引擎」卡片 =====
    // 布局 = 平安统一模板（vd-card 骨架）；内容 = DCF锚 + PE校准 + 三情景，确定性计算。
    if (j && j.dedicated && j.haitian) {
      const btn = document.getElementById('valuationAiBtn');
      if (btn) btn.textContent = '专属估值模型';
      if (dateEl) dateEl.textContent = (j.reportLabel ? j.reportLabel + ' · ' : '') + '动态估值引擎（无 AI 参与）';
      const ratingMap = { '低估': 'vd-rating-low', '买入': 'vd-rating-low', '合理': 'vd-rating-mid', '高估': 'vd-rating-high', '需人工复核': 'vd-rating-mid', '无法评级': 'vd-rating-mid' };
      const ratingCls = ratingMap[j.rating] || 'vd-rating-mid';
      const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
      const frStrip = (j.freshnessRows && j.freshnessRows.length) ? (() => {
        const stale = j.freshnessRows.filter(f => f.stale);
        const items = j.freshnessRows.map(f => esc(f.label) + ' ' + esc(f.asOf) + '（' + f.ageDays + '天）' + (f.stale ? '⚠️' : ''));
        return '<div class="vd-note">⏱ 数据时效：' + items.join(' · ') + (stale.length ? '　⚠️ ' + stale.length + ' 项超龄，请复核更新' : '　✅ 全部在有效期内') + '</div>';
      })() : '';
      const fmt = (x) => (x == null || x === '' ? 'N/A' : Number(x).toFixed(2));
      const fmtRange = (r) => (r && r.length === 2) ? `${fmt(r[0])} ~ ${fmt(r[1])}` : 'N/A';
      const paramRows = (j.paramRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const matrixRows = (j.matrixRows || []).map(m => `
        <tr class="${m.method === '综合建议区间' ? 'vd-seg-total' : ''}"><td class="vd-label">${esc(m.method)}</td><td class="vd-value">¥${fmt(m.low)}</td><td class="vd-value">¥${fmt(m.mid)}</td><td class="vd-value">¥${fmt(m.high)}</td><td style="text-align:left;color:var(--text-secondary);font-size:12px;">${esc(m.note)}</td></tr>`).join('');
      const scenRows = (j.scenRows || []).map(m => `
        <tr><td class="vd-label">${esc(m.name)}</td><td class="vd-value">¥${fmt(m.value)}</td><td style="text-align:left;color:var(--text-secondary);font-size:12px;">${esc(m.note)}</td></tr>`).join('');
      // 20260908v：V2.0_修复版 输出协议（运行报告头 + 情景横幅 + 替代警告 + QA状态）
      const reportHeadRows = (j.reportHeadRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const substituteRows = (j.substituteRows || []).map(s => `<div class="vd-note vd-warn">⚠️ ${esc(s)}</div>`).join('');
      const qaRows = (j.qaRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.light)}</td></tr>`).join('');
      const scenarioBanner = j.scenarioBanner ? `<div class="vd-note" style="border:1px solid var(--accent);border-radius:8px;padding:8px 10px;color:var(--accent);">🔀 ${esc(j.scenarioBanner)}</div>` : '';
      // 20261029n：V3.0 输出协议新增区块（架构声明 / 数据时效矩阵 / 混频处理声明·健康度 / WACC×g 敏感性）
      const archRows = (j.archRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const timeMatrixRows = (j.timeMatrixRows || []).map(v => `
        <tr><td class="vd-label">${esc(v.name)}</td><td class="vd-value">${v.value != null ? esc(v.value) : 'N/A'}</td><td class="vd-value">${esc(v.period)}</td><td class="vd-value">${esc(v.frequency)}</td><td class="vd-value">${v.staleness}天</td><td style="text-align:left;color:var(--text-secondary);font-size:12px;">${esc(v.caliber || '')}</td><td style="text-align:center;">${esc(v.flag)}</td></tr>`).join('');
      const mixingNote = j.mixingNote ? `<div class="vd-formula">${esc(j.mixingNote)}</div>` : '';
      const sens = j.sensitivity;
      const sensTable = (sens && sens.grid && sens.waccs && sens.gs) ? (() => {
        const head = `<tr><th>WACC % \\ g %</th>${sens.gs.map(g => `<th>${g}${g === sens.baseG ? '（基准g）' : ''}</th>`).join('')}</tr>`;
        const body = sens.grid.map((row, i) => `<tr><td class="vd-label">${sens.waccs[i]}${sens.waccs[i] === sens.baseWacc ? '（基准WACC）' : ''}</td>${row.map(v => `<td class="vd-value" style="${v == null ? 'color:var(--text-secondary);' : ''}${(v != null && sens.waccs[i] === sens.baseWacc && sens.gs[row.indexOf(v)] === sens.baseG) ? 'font-weight:bold;color:var(--accent);' : ''}">${v == null ? '不满足硬约束' : '¥' + v}</td>`).join('')}</tr>`).join('');
        return `<table class="vd-table"><thead>${head}</thead><tbody>${body}</tbody></table><div class="vd-note">口径：主模型 DCF 每股价值（元）；金色加粗 = 基准情景；「不满足硬约束」= 该组合 WACC − g &lt; 1.5pct（第六章硬约束自动拦截）。</div>`;
      })() : '';
      const healthChip = j.healthScore != null ? `<div class="vd-note">💊 数据健康度：<b>${j.healthScore}/100</b>（${esc(j.healthLabel)}）${j.healthWarning ? '　' + esc(j.healthWarning) : ''}</div>` : '';
      body.innerHTML = `
        <div class="vd-card">
          <div class="vd-head">
            <span class="vd-title">🧂 ${esc(j.stockName || '')}（${esc(j.symbol || '')}）动态估值引擎 ${esc(j.version || 'V3.0_架构重构版')}</span>
            <span class="vd-badge ${ratingCls}">${esc(j.rating || 'N/A')}</span>
          </div>
          <div class="vd-intervals">
            <div class="vd-iv"><span>综合建议区间（保守边界 ~ 高估边界）</span><b>${fmtRange(j.fairValueRange)}</b></div>
            <div class="vd-iv"><span>综合中枢 / 当前股价</span><b>¥${fmt(j.fairValueCenter)} / ${j.currentPrice != null ? '¥' + fmt(j.currentPrice) : 'N/A'}</b></div>
          ${frStrip}
          </div>
          ${scenarioBanner}
          ${substituteRows}
          <div class="vd-sec">
            <div class="vd-sec-title">⓪ 估值引擎运行报告（输出协议 · 补丁#7）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>内容</th><th>说明</th></tr></thead>
              <tbody>${reportHeadRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⓪.5 架构声明（V3.0 四大支柱 · 第十一章）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>架构项</th><th>声明</th><th>来源</th></tr></thead>
              <tbody>${archRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⓪.6 数据时效矩阵（图例：🟢季报级最新 / 🟡年报比率反推 / 🔴超1年未更新）</div>
            <table class="vd-table">
              <thead><tr><th>变量</th><th>数值</th><th>数据截止期</th><th>频率</th><th>距今天数</th><th>口径</th><th>状态</th></tr></thead>
              <tbody>${timeMatrixRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⓪.7 混频处理声明 + 数据健康度（第七/八/十章）</div>
            ${healthChip}
            ${mixingNote}
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⓪.8 WACC（±0.5pct）× g（±0.5pct）敏感性矩阵（3×3）</div>
            ${sensTable}
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">① 模型参数输入（本次运行采用）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>参数</th><th>取值</th><th>来源</th></tr></thead>
              <tbody>${paramRows}</tbody>
            </table>
            <div class="vd-formula">${esc(j.decisionNote || '')}</div>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">② 估值结论矩阵（动态区间，禁止单一目标价）</div>
            <table class="vd-table">
              <thead><tr><th>估值方法</th><th>低估边界</th><th>合理中枢</th><th>高估边界</th><th>说明</th></tr></thead>
              <tbody>${matrixRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">③ 三情景压力测试（量化触发条件 · 补丁#5）</div>
            <table class="vd-table">
              <thead><tr><th>情景</th><th>综合中枢(元)</th><th>参数设定与触发条件</th></tr></thead>
              <tbody>${scenRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">④ 当前位置判断</div>
            <div class="vd-formula">${esc(j.positionNote || '')}</div>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑤ QA 检查状态（估值输出前最后关卡 · 补丁#4）</div>
            <table class="vd-table">
              <tbody>${qaRows}</tbody>
            </table>
          </div>
          <div class="vd-foot">口径：全部由确定性代码计算（全量重算+输入锁死 ⇒ 结果锁死，与 AI 模型无关）；核心估值逻辑（DCF 50% + 动态PE 50% + 三情景）不变，架构按 V3.0 四大支柱重构。【关键扰动因子】${esc(j.riskNote || '')}</div>
        </div>`;
      body.classList.add('dedicated-valuation');
      return;
    }
    // ===== 20260908s：士兰微（600460）专属景气度动态估值引擎卡片 =====
    // 布局 = 平安统一模板（vd-card 骨架）；内容 = 景气度评分→情景权重→PE/PB/PS(+DCF)情景加权，确定性计算。
    if (j && j.dedicated && j.silan) {
      const btn = document.getElementById('valuationAiBtn');
      if (btn) btn.textContent = '专属估值模型';
      if (dateEl) dateEl.textContent = (j.reportLabel ? j.reportLabel + ' · ' : '') + '确定性计算（无 AI 参与）';
      const ratingMap = { '低估': 'vd-rating-low', '买入': 'vd-rating-low', '合理': 'vd-rating-mid', '高估': 'vd-rating-high', '需人工复核': 'vd-rating-mid', '无法评级': 'vd-rating-mid' };
      const ratingCls = ratingMap[j.rating] || 'vd-rating-mid';
      const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
      const frStrip = (j.freshnessRows && j.freshnessRows.length) ? (() => {
        const stale = j.freshnessRows.filter(f => f.stale);
        const items = j.freshnessRows.map(f => esc(f.label) + ' ' + esc(f.asOf) + '（' + f.ageDays + '天）' + (f.stale ? '⚠️' : ''));
        return '<div class="vd-note">⏱ 数据时效：' + items.join(' · ') + (stale.length ? '　⚠️ ' + stale.length + ' 项超龄，请复核更新' : '　✅ 全部在有效期内') + '</div>';
      })() : '';
      const fmt = (x) => (x == null || x === '' ? 'N/A' : Number(x).toFixed(2));
      const fmtRange = (r) => (r && r.length === 2) ? `${fmt(r[0])} ~ ${fmt(r[1])}` : 'N/A';
      const cycRows = (j.cycRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.status)}（${m.score > 0 ? '+' : ''}${esc(m.score)} 分）</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const scenRows = (j.scenRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.name)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const matrixRows = (j.matrixRows || []).map(m => `
        <tr class="${m.method.indexOf('情景综合') === 0 ? 'vd-seg-total' : ''}"><td class="vd-label">${esc(m.method)}</td><td class="vd-value">${m.low == null ? '—' : '¥' + fmt(m.low)}</td><td class="vd-value">${m.mid == null ? '—' : '¥' + fmt(m.mid)}</td><td class="vd-value">${m.high == null ? '—' : '¥' + fmt(m.high)}</td><td style="text-align:left;color:var(--text-secondary);font-size:12px;">${esc(m.note)}</td></tr>`).join('');
      const assumpRows = (j.assumpRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const coreRows = (j.coreRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      // 20261029q：数据治理升级版新区块——报告期身份证台账/级别矩阵/口径锁定/自检清单/完整度徽章
      const ledgerRows = (j.dataLedgerRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);white-space:nowrap;">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const lvlRows = (j.levelMatrixRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.level)}级</td><td style="text-align:left;color:var(--text-primary);">${esc(m.period)}</td><td style="text-align:center;color:var(--text-primary);">${m.synced === true ? '✅ 同步' : (m.synced === false ? '⚠️ 滞后' : '—')}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.note)}</td></tr>`).join('');
      const calRows = (j.caliberRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);white-space:nowrap;">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const chkRows = (j.checklistRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${m.pass ? '✅' : '⚠️'} ${esc(m.name)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.detail)}</td></tr>`).join('');
      const compBadge = j.completeness != null ? `<span style="margin-left:8px;padding:2px 8px;border-radius:10px;font-size:12px;background:rgba(240,185,123,0.15);color:var(--accent,#F0B97B);">完整度 ${esc(j.completeness)}/100${j.anchor ? ' · 锚点 ' + esc(j.anchor.asOf) + '（' + esc(j.anchor.stageLabel) + '）' : ''}</span>` : '';
      body.innerHTML = `
        <div class="vd-card">
          <div class="vd-head">
            <span class="vd-title">⚡ ${esc(j.stockName || '')}（${esc(j.symbol || '')})专属景气度动态估值引擎${compBadge}</span>
            <span class="vd-badge ${ratingCls}">${esc(j.rating || 'N/A')}</span>
          </div>
          <div class="vd-intervals">
            <div class="vd-iv"><span>最终目标价（三情景按景气度权重加权）/ 当前股价</span><b>¥${fmt(j.fairValueCenter)} / ${j.currentPrice != null ? '¥' + fmt(j.currentPrice) : 'N/A'}</b></div>
            <div class="vd-iv"><span>情景综合区间（悲观 ~ 乐观）</span><b>${fmtRange(j.fairValueRange)}</b></div>
          ${frStrip}
          ${j.summaryNote ? `<div class="vd-note">📋 ${esc(j.summaryNote)}</div>` : ''}
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">① 景气度判断（H级高频数据·指令第三步：评分 → 情景权重）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>指标</th><th>最新状态</th><th>数据来源（附时间戳）</th></tr></thead>
              <tbody>${cycRows}</tbody>
            </table>
          </div>
          ${ledgerRows ? `
          <div class="vd-sec">
            <div class="vd-sec-title">② 数据报告期身份证台账（第一道防火墙：无三要素标签禁入估值公式）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>数据项（级别）</th><th>报告期 ｜ 获取方式</th><th>取值与备注</th></tr></thead>
              <tbody>${ledgerRows}</tbody>
            </table>
            <div class="vd-formula"><b>${esc(j.decisionNote || '')}</b></div>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">③ 级别-报告期矩阵（第五章 5.2：滞后级别自动触发替代规则）</div>
            <table class="vd-table">
              <thead><tr><th>级别</th><th>当前对应报告期</th><th>与锚点同步</th><th>处理说明</th></tr></thead>
              <tbody>${lvlRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">④ 口径锁定指标（第四章：分子=基准日总市值，分母强制同报告期；拦截规则生效）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>指标</th><th>数值</th><th>口径（分子÷分母）</th></tr></thead>
              <tbody>${calRows}</tbody>
            </table>
          </div>` : ''}
          <div class="vd-sec">
            <div class="vd-sec-title">${ledgerRows ? '⑤' : '②'} 各情景目标价明细（适用财年 2026E/2027E）</div>
            <table class="vd-table">
              <tbody>${scenRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">${ledgerRows ? '⑥' : '③'} 估值方法矩阵与情景合成</div>
            <table class="vd-table">
              <thead><tr><th>估值方法</th><th>悲观</th><th>基准</th><th>乐观</th><th>说明</th></tr></thead>
              <tbody>${matrixRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">${ledgerRows ? '⑦' : '④'} 关键假设汇总表（变量取值依据）</div>
            <table class="vd-table">
              <tbody>${assumpRows}</tbody>
            </table>
            <div class="vd-sec-sub">数据出处补充</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源</th></tr></thead>
              <tbody>${coreRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">${ledgerRows ? '⑧' : '⑤'} 当前估值水位（实时口径 + 预期涨幅评级）</div>
            <div class="vd-formula">${esc(j.positionNote || '')}</div>
            ${(j.sensHints && j.sensHints.length) ? `<div class="vd-note">📏 口径敏感性提示：${j.sensHints.map(h => esc(h)).join('；')}</div>` : ''}
          </div>
          ${chkRows ? `
          <div class="vd-sec">
            <div class="vd-sec-title">⑨ 输出前自检清单（第八章：任一不通过则标注警示）</div>
            <table class="vd-table">
              <tbody>${chkRows}</tbody>
            </table>
          </div>` : ''}
          <div class="vd-foot">口径：全部由确定性代码计算（输入锁死 ⇒ 结果锁死，与 AI 模型无关）；本模型自动适配任意时点，景气度回落时情景权重自动切换，财报披露后锚点自动前移。【关键风险】${esc(j.riskNote || '')}</div>
        </div>`;
      body.classList.add('dedicated-valuation');
      return;
    }
    // ===== 20260909b：麦捷科技（300319）专属动态逻辑估值引擎卡片 =====
    // 布局 = 平安统一模板（vd-card 骨架）；内容 = 时间引擎 + 画像诊断 + 三情景 + 四路估值矩阵 + 交叉验证 + 监控指标。
    if (j && j.dedicated && j.maijie) {
      const btn = document.getElementById('valuationAiBtn');
      if (btn) btn.textContent = '专属估值模型';
      if (dateEl) dateEl.textContent = (j.reportLabel ? j.reportLabel + ' · ' : '') + '确定性计算（无 AI 参与）';
      const ratingMap = { '低估': 'vd-rating-low', '买入': 'vd-rating-low', '合理': 'vd-rating-mid', '高估': 'vd-rating-high', '需人工复核': 'vd-rating-mid', '无法评级': 'vd-rating-mid' };
      const ratingCls = ratingMap[j.rating] || 'vd-rating-mid';
      const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
      const frStrip = (j.freshnessRows && j.freshnessRows.length) ? (() => {
        const stale = j.freshnessRows.filter(f => f.stale);
        const items = j.freshnessRows.map(f => esc(f.label) + ' ' + esc(f.asOf) + '（' + f.ageDays + '天）' + (f.stale ? '⚠️' : ''));
        return '<div class="vd-note">⏱ 数据时效：' + items.join(' · ') + (stale.length ? '　⚠️ ' + stale.length + ' 项超龄，请复核更新' : '　✅ 全部在有效期内') + '</div>';
      })() : '';
      const alertStrip = (j.alerts && j.alerts.length) ? '<div class="vd-note">⚠️ ' + j.alerts.map(a => esc(a)).join('；') + '</div>' : '';
      const fmt = (x) => (x == null || x === '' ? 'N/A' : Number(x).toFixed(2));
      const fmtRange = (r) => (r && r.length === 2) ? `${fmt(r[0])} ~ ${fmt(r[1])}` : 'N/A';
      const segRows = (j.segRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.name)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const scenRows = (j.scenRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.name)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const matrixRows = (j.matrixRows || []).map(m => `
        <tr class="${m.method.indexOf('情景综合') === 0 ? 'vd-seg-total' : ''}"><td class="vd-label">${esc(m.method)}</td><td class="vd-value">${m.low == null ? '—' : '¥' + fmt(m.low)}</td><td class="vd-value">${m.mid == null ? '—' : '¥' + fmt(m.mid)}</td><td class="vd-value">${m.high == null ? '—' : '¥' + fmt(m.high)}</td><td style="text-align:left;color:var(--text-secondary);font-size:12px;">${esc(m.note)}</td></tr>`).join('');
      const assumpRows = (j.assumpRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const coreRows = (j.coreRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const monitorRows = (j.monitorRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.name)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      body.innerHTML = `
        <div class="vd-card">
          <div class="vd-head">
            <span class="vd-title">⚡ ${esc(j.stockName || '')}（${esc(j.symbol || '')}）专属动态逻辑估值引擎</span>
            <span class="vd-badge ${ratingCls}">${esc(j.rating || 'N/A')}</span>
          </div>
          <div class="vd-intervals">
            <div class="vd-iv"><span>综合中枢（三情景加权）/ 当前股价</span><b>¥${fmt(j.fairValueCenter)} / ${j.currentPrice != null ? '¥' + fmt(j.currentPrice) : 'N/A'}</b></div>
            <div class="vd-iv"><span>综合区间（悲观 ~ 乐观）</span><b>${fmtRange(j.fairValueRange)}</b></div>
            <div class="vd-iv"><span>保守目标价（安全边际后）/ 上行空间</span><b>¥${fmt(j.conservativeTarget)} / ${j.upside != null ? j.upside + '%' : 'N/A'}</b></div>
          ${frStrip}
          ${alertStrip}
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">① 画像诊断（业务拆分 + 生命周期判定）</div>
            <table class="vd-table">
              <tbody>${segRows}</tbody>
            </table>
            <div class="vd-formula">${esc(j.decisionNote || '')}</div>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">② 三情景财务预测与目标价明细</div>
            <table class="vd-table">
              <tbody>${scenRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">③ 四路估值矩阵与情景合成</div>
            <table class="vd-table">
              <thead><tr><th>估值方法</th><th>悲观</th><th>基准</th><th>乐观</th><th>说明</th></tr></thead>
              <tbody>${matrixRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">④ 关键假设汇总表（变量取值依据）</div>
            <table class="vd-table">
              <tbody>${assumpRows}</tbody>
            </table>
            <div class="vd-sec-sub">数据出处补充</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源</th></tr></thead>
              <tbody>${coreRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑤ 当前估值水位与交叉验证</div>
            <div class="vd-formula">${esc(j.positionNote || '')}</div>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑥ 关键监控指标（触发条件）</div>
            <table class="vd-table">
              <tbody>${monitorRows}</tbody>
            </table>
          </div>
          <div class="vd-foot">口径：全部由确定性代码计算（输入锁死 ⇒ 结果锁死，与 AI 模型无关）；模型自动适配最新报告期与实时行情。【核心风险】${esc(j.riskNote || '')}</div>
        </div>`;
      body.classList.add('dedicated-valuation');
      return;
    }
    // ===== 20261030d：新洋丰（000902）专属「全自动动态估值 V2.0」引擎卡片 =====
    // 布局 = 统一 vd-card 骨架；内容 = 〇内生判定(三信号) → 一期间锚定与数据质量(R1-R6) → 二核心输入量 → 三估值三角(PE-TTM/EV-EBIT/PB-ROE) → 四三情景 → 五期权增量(独立) → 六反向验证 → 七结论与置信度。确定性计算。
    if (j && j.dedicated && j.xinyangfeng) {
      const btn = document.getElementById('valuationAiBtn');
      if (btn) btn.textContent = '专属估值模型';
      if (dateEl) dateEl.textContent = (j.reportLabel ? j.reportLabel + ' · ' : '') + '确定性计算（无 AI 参与）';
      const ratingMap = { '低估': 'vd-rating-low', '买入': 'vd-rating-low', '合理': 'vd-rating-mid', '高估': 'vd-rating-high', '需人工复核': 'vd-rating-mid', '无法评级': 'vd-rating-mid' };
      const ratingCls = ratingMap[j.rating] || 'vd-rating-mid';
      const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
      const cfoStrip = j.cfoVeto ? '<div class="vd-note" style="color:#F0B97B;border:1px solid #F0B97B;border-radius:8px;padding:8px 10px;font-weight:600;background:rgba(240,185,123,0.08);">⚠️ ' + esc(j.cfoVetoWarning || '现金流硬性否决已触发') + ' 置信度已锁定【低】，保守情景 E_TTM 下调系数强制加深至 0.82~0.84。</div>' : '';
      const openingStrip = j.openingStatement ? '<div class="vd-note" style="border:1px solid var(--accent);border-radius:8px;padding:8px 10px;">📌 ' + esc(j.openingStatement) + '</div>' : '';
      const frStrip = (j.freshnessRows && j.freshnessRows.length) ? (() => {
        const stale = j.freshnessRows.filter(f => f.stale);
        const items = j.freshnessRows.map(f => esc(f.label) + ' ' + esc(f.asOf) + '（' + f.ageDays + '天）' + (f.stale ? '⚠️' : ''));
        return '<div class="vd-note">⏱ 数据时效：' + items.join(' · ') + (stale.length ? '　⚠️ ' + stale.length + ' 项超龄，请复核更新' : '　✅ 全部在有效期内') + '</div>';
      })() : '';
      const alertStrip = (j.alerts && j.alerts.length) ? '<div class="vd-note">⚠️ ' + j.alerts.map(a => esc(a)).join('；') + '</div>' : '';
      const fmt = (x) => (x == null || x === '' ? 'N/A' : Number(x).toFixed(2));
      const fmtRange = (r) => (r && r.length === 2) ? `${fmt(r[0])} ~ ${fmt(r[1])}` : 'N/A';
      const kv = (arr, cls) => (arr || []).map(m => `
        <tr class="${cls || ''}"><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td>${m.source ? '<td class="vd-src">' + esc(m.source) + '</td>' : ''}</tr>`).join('');
      const nvRows = (arr) => (arr || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.name)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const revRows = (arr) => (arr || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.id)}</td><td style="text-align:center;color:var(--text-primary);">${esc(m.result)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.detail)}</td></tr>`).join('');
      const failRows = (j.failRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.id)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.text)}</td><td class="vd-src" style="white-space:nowrap;">${esc(m.status)}${m.threshold != null ? '（阈值 ' + esc(m.threshold) + '）' : ''}</td></tr>`).join('');
      body.innerHTML = `
        <div class="vd-card">
          <div class="vd-head">
            <span class="vd-title">⚡ ${esc(j.stockName || '')}（${esc(j.symbol || '')}）专属「全自动动态估值 V2.1（六项防呆防错补丁）」引擎</span>
            <span class="vd-badge ${ratingCls}">${esc(j.rating || 'N/A')}</span>
          </div>
          ${cfoStrip}
          ${openingStrip}
          <div class="vd-intervals">
            <div class="vd-iv"><span>基准合理价（中枢）/ 当前股价</span><b>¥${fmt(j.fairValueCenter)} / ${j.currentPrice != null ? '¥' + fmt(j.currentPrice) : 'N/A'}</b></div>
            <div class="vd-iv"><span>三情景区间（保守 ~ 乐观）</span><b>${fmtRange(j.fairValueRange)}</b></div>
            <div class="vd-iv"><span>保守目标价（区间下沿）/ 相对现价</span><b>¥${fmt(j.conservativeTarget)} / ${j.conservativePct != null ? (j.conservativePct >= 0 ? '+' : '') + j.conservativePct + '%' : (j.upside != null ? j.upside + '%（乐观情景空间）' : 'N/A')}</b></div>
          ${frStrip}
          ${alertStrip}
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">〇 内生判定声明（A1 三信号多数决 · CYCLE_VIEW=${esc(j.cycleView || '中性')}）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源/判定</th></tr></thead>
              <tbody>${kv(j.cycleRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">一 期间锚定与数据质量声明（R1-R6 · 硬约束：不静默替代）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源/标记</th></tr></thead>
              <tbody>${kv(j.periodRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">二 核心输入量（构造路径标签）</div>
            <table class="vd-table">
              <tbody>${kv(j.coreRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">三 估值三角（① PE-TTM 主 / ② EV/EBIT 交叉 / ③ PB-ROE 锚）</div>
            <table class="vd-table">
              <tbody>${kv(j.tripleRows)}</tbody>
            </table>
            <div class="vd-formula">${esc(j.decisionNote || '')}</div>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">四 三情景估值（保守 / 基准 / 乐观 · 同向 E×PE 调整）</div>
            <table class="vd-table">
              <tbody>${nvRows(j.scenRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">五 期权增量（独立列示，不并入基准目标价）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值/条件</th><th>来源</th></tr></thead>
              <tbody>${kv(j.optionRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">六 反向验证清单（逐项 是/否/不适用）</div>
            <table class="vd-table">
              <thead><tr><th>编号</th><th>结果</th><th>说明</th></tr></thead>
              <tbody>${revRows(j.reverseRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">七 结论与置信度（指令集六档）</div>
            <div class="vd-formula">${esc(j.summaryNote || '')}</div>
            <div class="vd-note">置信度【${esc(j.confidence || 'N/A')}】：${esc(j.confidenceNote || '')}</div>
            <div class="vd-note">硬约束核验：${esc(j.hardConstraintNote || '')}</div>
            <div class="vd-sec-sub">模型失效预警</div>
            <div class="vd-formula">${esc(j.modelFailureNote || '')}</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>编号</th><th>失效条件</th><th>状态</th></tr></thead>
              <tbody>${failRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">八 当前估值水位</div>
            <div class="vd-formula">${esc(j.positionNote || '')}</div>
          </div>
          <div class="vd-foot">口径：全部由确定性代码计算（配置锁死权威快照 + 全动态算法，与 AI 模型无关）；算法框架 100% 按 v2.0 指令集实现。【关键风险】${esc(j.riskNote || '')}</div>
        </div>`;
      body.classList.add('dedicated-valuation');
      return;
    }

    // ===== 20260919f：万润股份（002643）专属「永久逻辑」估值引擎卡片（替换旧通用 PE估值带 模型）=====
    // 布局 = 统一 vd-card 骨架；内容 = 三层加权（PB-ROE 50% / PE 35% / DCF 15%）→ 五业务单元叙事 → 三情景 → 敏感性(两矩阵) → 防失真规则 → 失效预警。确定性计算。
    if (j && j.dedicated && j.wanrun) {
      const btn = document.getElementById('valuationAiBtn');
      if (btn) btn.textContent = '专属估值模型';
      if (dateEl) dateEl.textContent = (j.reportLabel ? j.reportLabel + ' · ' : '') + '确定性计算（无 AI 参与）';
      const ratingMap = { '低估': 'vd-rating-low', '买入': 'vd-rating-low', '合理': 'vd-rating-mid', '高估': 'vd-rating-high', '需人工复核': 'vd-rating-mid', '无法评级': 'vd-rating-mid' };
      const ratingCls = ratingMap[j.rating] || 'vd-rating-mid';
      const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
      const frStrip = (j.freshnessRows && j.freshnessRows.length) ? (() => {
        const stale = j.freshnessRows.filter(f => f.stale);
        const items = j.freshnessRows.map(f => esc(f.label) + ' ' + esc(f.asOf) + '（' + f.ageDays + '天）' + (f.stale ? '⚠️' : ''));
        return '<div class="vd-note">⏱ 数据时效：' + items.join(' · ') + (stale.length ? '　⚠️ ' + stale.length + ' 项超龄，请复核更新' : '　✅ 全部在有效期内') + '</div>';
      })() : '';
      const alertStrip = (j.alerts && j.alerts.length) ? '<div class="vd-note">⚠️ ' + j.alerts.map(a => esc(a)).join('；') + '</div>' : '';
      const fmt = (x) => (x == null || x === '' ? 'N/A' : Number(x).toFixed(2));
      const fmtRange = (r) => (r && r.length === 2) ? `${fmt(r[0])} ~ ${fmt(r[1])}` : 'N/A';
      const kv = (arr, cls) => (arr || []).map(m => `
        <tr class="${cls || ''}"><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td>${m.source ? '<td class="vd-src">' + esc(m.source) + '</td>' : ''}</tr>`).join('');
      const nvRows = (arr) => (arr || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.name)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const failRows = (j.failRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.id)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.text)}</td><td class="vd-src" style="white-space:nowrap;">${esc(m.status)}${m.threshold != null ? '（阈值 ' + esc(m.threshold) + '）' : ''}</td></tr>`).join('');
      body.innerHTML = `
        <div class="vd-card">
          <div class="vd-head">
            <span class="vd-title">⚡ ${esc(j.stockName || '')}（${esc(j.symbol || '')}）专属估值引擎${j.version ? ' · ' + esc(j.version) : ''}${j.anchor2 && j.anchor2.asOf ? `<span style="margin-left:8px;padding:2px 8px;border-radius:10px;font-size:12px;background:rgba(240,185,123,0.15);color:var(--accent,#F0B97B);">锚点 ${esc(j.anchor2.asOf)}（${esc(j.anchor2.stageLabel)}）</span>` : ''}</span>
            <span class="vd-badge ${ratingCls}">${esc(j.rating || 'N/A')}</span>
          </div>
          <div class="vd-intervals">
            <div class="vd-iv"><span>三层加权目标价 / 当前股价</span><b>¥${fmt(j.fairValueCenter)} / ${j.currentPrice != null ? '¥' + fmt(j.currentPrice) : 'N/A'}</b></div>
            <div class="vd-iv"><span>置信度区间（半宽 ±${j.confLayers ? esc(j.confLayers.halfPct) : '—'}% · 平均置信度 ${j.confLayers ? esc(j.confLayers.avg) : '—'}）</span><b>${fmtRange(j.fairValueRange)}</b></div>
            <div class="vd-iv"><span>保守目标价（安全边际后）/ 上行空间</span><b>¥${fmt(j.conservativeTarget)} / ${j.upside != null ? j.upside + '%' : 'N/A'}</b></div>
          ${frStrip}
          ${alertStrip}
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">① 估值基准与数据来源</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源</th></tr></thead>
              <tbody>${kv(j.reportHeadRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">② 数据更新表（最新财报 + 行情 + 行业 + 一致预期）</div>
            <table class="vd-table">
              <tbody>${kv(j.diagRows)}</tbody>
            </table>
            <div class="vd-formula">${esc(j.decisionNote || '')}</div>
          </div>
          ${(j.cbRows && j.cbRows.length) ? `
          <div class="vd-sec">
            <div class="vd-sec-title">②·0 v2.1 四项熔断状态表（数据熔断与异常校准，强制开启不可关闭）</div>
            <table class="vd-table">
              <tbody>${j.cbRows.map(m => `<tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('')}</tbody>
            </table>
          </div>` : ''}
          ${(j.spliceRows && j.spliceRows.length) ? `
          <div class="vd-sec">
            <div class="vd-sec-title">②·1 v2.0 数据拼接与置信度表（外推/插补/近似逐项标注，点估计不变）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>字段</th><th>层级</th><th>替代规则</th><th>置信度</th><th>数值</th></tr></thead>
              <tbody>${j.spliceRows.map(m => `<tr><td class="vd-label" style="white-space:nowrap;">${esc(m.field)}</td><td style="text-align:center;color:var(--accent,#F0B97B);">${esc(m.layer)}</td><td style="text-align:left;color:var(--text-primary);font-size:12px;">${esc(m.method)}</td><td style="text-align:center;">${m.conf != null ? esc(m.conf) : '—'}</td><td style="text-align:left;color:var(--text-primary);white-space:nowrap;">${esc(m.value)}<div class="vd-src" style="font-size:11px;">截止 ${esc(m.asOf)}</div></td></tr>`).join('')}</tbody>
            </table>
          </div>` : ''}
          ${(j.weightRows && j.weightRows.length) ? `
          <div class="vd-sec">
            <div class="vd-sec-title">②·2 v2.0 权重调整与置信度传导（先 DCF 再平衡 → 再置信度调整 → 归一化）</div>
            <table class="vd-table">
              <tbody>${kv(j.weightRows)}</tbody>
            </table>
          </div>` : ''}
          ${(j.checkRows && j.checkRows.length) ? `
          <div class="vd-sec">
            <div class="vd-sec-title">②·3 v2.0 一致性校验四条（总和 / 趋势 / 环比 / 交叉）</div>
            <table class="vd-table">
              <thead><tr><th>校验</th><th>结果与处理</th></tr></thead>
              <tbody>${j.checkRows.map(m => `<tr><td class="vd-label" style="white-space:nowrap;">${m.pass ? '✅' : '⚠️'} ${esc(m.id)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.detail)}</td></tr>`).join('')}</tbody>
            </table>
          </div>` : ''}
          <div class="vd-sec">
            <div class="vd-sec-title">③ 三层加权估值（第一层 PB-ROE 主锚 / 第二层 PE 相对 / 第三层 DCF 辅助）</div>
            <table class="vd-table">
              <tbody>${kv(j.layerRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">④ 业务估值单元（显示 / 环保 / 半导体 / 生命科学 / 新能源 · 叙事，不单独估值）</div>
            <table class="vd-table">
              <tbody>${kv(j.unitRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑤ 三情景估值（悲观 / 基准 / 乐观）</div>
            <table class="vd-table">
              <tbody>${nvRows(j.scenRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑥ 敏感性分析（矩阵一 可持续ROE×目标PE / 矩阵二 预测净利×目标PE）</div>
            <table class="vd-table">
              <tbody>${nvRows(j.sensRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑦ 防失真规则落地（汇兑剥离 / 季报ROE / 股本 / 分歧预警 / 大客户 / 新产能）</div>
            <table class="vd-table">
              <tbody>${kv(j.distortionRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑧ 关键假设与数据出处</div>
            <table class="vd-table">
              <tbody>${kv(j.assumpRows)}</tbody>
            </table>
            <div class="vd-sec-sub">数据出处</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源</th></tr></thead>
              <tbody>${kv(j.coreRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑨ 模型触发条件与失效预警</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>编号</th><th>触发条件</th><th>状态</th></tr></thead>
              <tbody>${failRows}</tbody>
            </table>
            <div class="vd-formula">${esc(j.modelFailureNote || '')}</div>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑩ 当前估值水位</div>
            <div class="vd-formula">${esc(j.positionNote || '')}</div>
          </div>
          ${j.versionNote ? `<div class="vd-sec">
            <div class="vd-sec-title">⑪ 版本记录（本次更新日期 / 数据截止期 / 关键假设变化）</div>
            <div class="vd-formula">${esc(j.versionNote)}</div>
          </div>` : ''}
          <div class="vd-foot">口径：v2.1 数据熔断与异常校准——v2.0 四层分级基础上强制开启四项熔断（①行业PE极值熔断 >60倍/80%分位 → 基准PE=min(中位数,60)；②市场隐含定价反向约束 隐含利润vs一致预期偏差>30% → 取均值；③D层行情时效 >5交易日标滞后+置信度0.6、>15交易日禁止方向信号；④层间背离一票否决 差异>100% → 取较低者合并、释放权重转 DCF）。A层流量统一「累计转单季再滚动TTM」、存量用最近时点、置信度只影响区间宽度与层权重（点估计不变），全部由确定性代码计算，与 AI 模型无关；三层加权框架永久不变。【关键风险】${esc(j.riskNote || '')}</div>
        </div>`;
      body.classList.add('dedicated-valuation');
      return;
    }
    // ===== 20261104i：威高血净（603014）专属「动态估值引擎 V1.0」卡片（九指令整合版） =====
    // 布局 = 统一 vd-card 骨架；内容 = 〇并表状态与口径声明 → 一三口径桥接表 → 二数据新鲜度总览 → 三核心财务矩阵 →
    // 四业绩承诺追踪 → 五DCF三档 → 六相对估值交叉验证+PE归因 → 七协同期权(独立) → 八对价合理性(独立) →
    // 九反向验证 → 十结论与置信度+跟踪变量 → 十一当前水位。确定性计算。
    if (j && j.dedicated && j.weigao) {
      const btn = document.getElementById('valuationAiBtn');
      if (btn) btn.textContent = '专属估值模型';
      if (dateEl) dateEl.textContent = (j.reportLabel ? j.reportLabel + ' · ' : '') + '确定性计算（无 AI 参与）';
      const ratingMap = { '低估': 'vd-rating-low', '买入': 'vd-rating-low', '合理': 'vd-rating-mid', '高估': 'vd-rating-high', '需人工复核': 'vd-rating-mid', '无法评级': 'vd-rating-mid' };
      const ratingCls = ratingMap[j.rating] || 'vd-rating-mid';
      const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
      const openingStrip = j.openingStatement ? '<div class="vd-note" style="border:1px solid var(--accent);border-radius:8px;padding:8px 10px;">📌 ' + esc(j.openingStatement) + '</div>' : '';
      const frStrip = (j.freshnessRows && j.freshnessRows.length) ? (() => {
        const stale = j.freshnessRows.filter(f => f.stale);
        const items = j.freshnessRows.map(f => esc(f.label) + ' ' + esc(f.asOf) + '（' + f.ageDays + '天）' + (f.stale ? '⚠️' : ''));
        return '<div class="vd-note">⏱ 数据时效：' + items.join(' · ') + (stale.length ? '　⚠️ ' + stale.length + ' 项超龄，请复核更新' : '　✅ 全部在有效期内') + '</div>';
      })() : '';
      const alertStrip = (j.alerts && j.alerts.length) ? '<div class="vd-note">⚠️ ' + j.alerts.map(a => esc(a)).join('；') + '</div>' : '';
      const fmt = (x) => (x == null || x === '' ? 'N/A' : Number(x).toFixed(2));
      const fmtRange = (r) => (r && r.length === 2) ? `${fmt(r[0])} ~ ${fmt(r[1])}` : 'N/A';
      const kv = (arr, cls) => (arr || []).map(m => `
        <tr class="${cls || ''}"><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td>${m.source ? '<td class="vd-src">' + esc(m.source) + '</td>' : ''}</tr>`).join('');
      const nvRows = (arr) => (arr || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.name)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const revRows = (arr) => (arr || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.id)}</td><td style="text-align:center;color:var(--text-primary);">${esc(m.result)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.detail)}</td></tr>`).join('');
      const failRowsHtml = (j.failRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.id)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.text)}</td><td class="vd-src" style="white-space:nowrap;">${esc(m.status)}${m.threshold != null ? '（阈值 ' + esc(m.threshold) + '）' : ''}</td></tr>`).join('');
      body.innerHTML = `
        <div class="vd-card">
          <div class="vd-head">
            <span class="vd-title">⚡ ${esc(j.stockName || '')}（${esc(j.symbol || '')}）专属「动态估值引擎（九指令整合版）」</span>
            <span class="vd-badge ${ratingCls}">${esc(j.rating || 'N/A')}</span>
          </div>
          ${openingStrip}
          <div class="vd-intervals">
            <div class="vd-iv"><span>DCF 基准合理价 / 当前股价</span><b>¥${fmt(j.fairValueCenter)} / ${j.currentPrice != null ? '¥' + fmt(j.currentPrice) : 'N/A'}</b></div>
            <div class="vd-iv"><span>DCF 三档区间（悲观 ~ 乐观）</span><b>${fmtRange(j.fairValueRange)}</b></div>
            <div class="vd-iv"><span>加协同期权中值后综合基准价值</span><b>${j.synergyAdjCenter != null ? '¥' + fmt(j.synergyAdjCenter) : 'N/A'}（期权独立列示，不并入基准）</b></div>
          ${frStrip}
          ${alertStrip}
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">〇 并表状态与口径声明（指令二：P/C/F 状态表 + 三口径定义）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源/判定</th></tr></thead>
              <tbody>${kv(j.consolidationRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">一 三口径桥接表（指令三：缺项视为运行无效）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>standalone｜普瑞全期｜备考｜法定合并｜并表</th><th>桥接规则</th></tr></thead>
              <tbody>${kv(j.bridgeRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">二 数据新鲜度总览（指令四：A/B/C 分级与降级协议）</div>
            <div class="vd-formula">${esc(j.freshnessOverview || '')}</div>
            <div class="vd-note">质量折价规则：改变权重，不改变原始数值——A 级权重 1.0；B 级增长率假设 ×0.85 收缩；C 级不进基准现金流、行业中值保守替代并强制标注。</div>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">三 核心财务矩阵（指令五：[报告期 | 新鲜度 | 口径 | 质量标记]）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>指标</th><th>数值（含四联标注）</th><th>来源/校验</th></tr></thead>
              <tbody>${kv(j.coreRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">四 业绩承诺追踪与商誉减值敏感性（指令六 · 口径③）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>规则/说明</th></tr></thead>
              <tbody>${kv(j.promiseRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">五 DCF 三档估值（指令七·轨道A：分部双轨，DCF 主锚）</div>
            <table class="vd-table">
              <tbody>${nvRows(j.dcfRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">六 相对估值分部交叉验证（指令七·轨道B）与 PE 归因</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源/规则</th></tr></thead>
              <tbody>${kv(j.compRows)}</tbody>
            </table>
            <table class="vd-table vd-src-table" style="margin-top:6px;">
              <thead><tr><th>PE 口径</th><th>数值</th><th>口径/归因</th></tr></thead>
              <tbody>${kv(j.peRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">七 协同效应看涨期权（指令八：独立列示，不并入基准 DCF）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值/条件</th><th>来源</th></tr></thead>
              <tbody>${kv(j.optionRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">八 对价合理性检验（指令八：独立结论，与 DCF 并列）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源/规则</th></tr></thead>
              <tbody>${kv(j.considerationRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">九 反向验证清单（逐项 是/否）</div>
            <table class="vd-table">
              <thead><tr><th>编号</th><th>结果</th><th>说明</th></tr></thead>
              <tbody>${revRows(j.reverseRows)}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">十 结论与置信度 + 核心跟踪变量（指令九⑨⑪）</div>
            <div class="vd-formula">${esc(j.summaryNote || '')}</div>
            <div class="vd-note">置信度【${esc(j.confidence || 'N/A')}】：${esc(j.confidenceNote || '')}</div>
            <div class="vd-note">硬约束核验：${esc(j.hardConstraintNote || '')}</div>
            <div class="vd-sec-sub">核心跟踪变量（下一报告期重点校验项）</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>内容</th><th>说明</th></tr></thead>
              <tbody>${kv(j.trackRows)}</tbody>
            </table>
            <div class="vd-sec-sub">模型失效/人工干预预警</div>
            <div class="vd-formula">${esc(j.modelFailureNote || '')}</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>编号</th><th>失效条件</th><th>状态</th></tr></thead>
              <tbody>${failRowsHtml}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">十一 当前估值水位</div>
            <div class="vd-formula">${esc(j.positionNote || '')}</div>
          </div>
          <div class="vd-foot">口径：全部由确定性代码计算（配置锁死权威快照 + 全动态算法，与 AI 模型无关）；算法框架 100% 按九指令整合版实现。执行顺序：并表状态识别 → 三口径桥接 → 数据新鲜度分级 → 核心矩阵构建 → 估值引擎 → 动态结论。【关键风险】${esc(j.riskNote || '')}</div>
        </div>`;
      body.classList.add('dedicated-valuation');
      return;
    }

    // ===== 20260908r：长江证券（000783）专属 PB-ROE 动态估值引擎卡片 =====
    // 布局 = 平安统一模板（vd-card 骨架）；内容 = PB-ROE主模型 + 理论PB + SOTP交叉验证 + 敏感性/信号/风险看板，确定性计算。
    if (j && j.dedicated && j.changjiang) {
      const btn = document.getElementById('valuationAiBtn');
      if (btn) btn.textContent = '专属估值模型';
      if (dateEl) dateEl.textContent = (j.reportLabel ? j.reportLabel + ' · ' : '') + '确定性计算（无 AI 参与）';
      const ratingMap = { '低估': 'vd-rating-low', '买入': 'vd-rating-low', '合理': 'vd-rating-mid', '高估': 'vd-rating-high', '需人工复核': 'vd-rating-mid', '无法评级': 'vd-rating-mid' };
      const ratingCls = ratingMap[j.rating] || 'vd-rating-mid';
      const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
      const frStrip = (j.freshnessRows && j.freshnessRows.length) ? (() => {
        const stale = j.freshnessRows.filter(f => f.stale);
        const items = j.freshnessRows.map(f => esc(f.label) + ' ' + esc(f.asOf) + '（' + f.ageDays + '天）' + (f.stale ? '⚠️' : ''));
        return '<div class="vd-note">⏱ 数据时效：' + items.join(' · ') + (stale.length ? '　⚠️ ' + stale.length + ' 项超龄，请复核更新' : '　✅ 全部在有效期内') + '</div>';
      })() : '';
      const fmt = (x) => (x == null || x === '' ? 'N/A' : Number(x).toFixed(2));
      const fmtRange = (r) => (r && r.length === 2) ? `${fmt(r[0])} ~ ${fmt(r[1])}` : 'N/A';
      const coreRows = (j.coreRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      // 20260922e 补丁F：矩阵行支持 emph（估值体系重构警告行 → 红字粗体 + 淡红底，置顶）
      const matrixRows = (j.matrixRows || []).map(m => {
        const warn = !!m.emph;
        const cls = warn ? 'vd-mat-warn' : (m.method.indexOf('综合') === 0 ? 'vd-seg-total' : '');
        // 20260922e 补丁F：矩阵行 emph 为「估值体系重构警告」→ 琥珀橙（风险/口径提示，非利好利空）
        const trSt = warn ? ' style="background:rgba(240,185,123,0.10);"' : '';
        const cellSt = warn ? ' style="color:#F0B97B;font-weight:700;"' : '';
        const noteSt = warn ? ' style="text-align:left;color:#F0B97B;font-weight:600;font-size:12px;"' : ' style="text-align:left;color:var(--text-secondary);font-size:12px;"';
        return `<tr class="${cls}"${trSt}><td class="vd-label"${cellSt}>${esc(m.method)}</td><td class="vd-value"${cellSt}>${m.low == null ? '—' : '¥' + fmt(m.low)}</td><td class="vd-value"${cellSt}>${m.mid == null ? '—' : '¥' + fmt(m.mid)}</td><td class="vd-value"${cellSt}>${m.high == null ? '—' : '¥' + fmt(m.high)}</td><td${noteSt}>${esc(m.note)}</td></tr>`;
      }).join('');
      const sotpRows = (j.sotpRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const sensRows = (j.sensRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);font-variant-numeric:tabular-nums;">¥${esc(m.value)}</td></tr>`).join('');
      const riskRows = (j.riskLights || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.light)}</td></tr>`).join('');
      // 20260922e 补丁F：区间标签改为由模型输出动态生成（原硬编码「BVPS × PB 1.33/1.40/1.50」已失效）
      const pF = j.patchF || {};
      const rangeLabel = pF.boundaryFixed
        ? `目标价区间（动态锚基准 × ${Number(pF.downMult || 0.75).toFixed(2)} ~ × ${Number(pF.upMult || 1.2).toFixed(2)}，补丁F 强制外扩）`
        : '目标价区间（极端悲观 PB 10%分位 ~ 极端乐观 PB 90%分位）';
      const fStrip = pF.anchorBreached ? '<div class="vd-note" style="color:#F0B97B;font-weight:600;">⚠️ 估值体系重构警告：' + esc(pF.reframeNote || '') + '</div>' : '';
      // 20260922f 补丁G：动态锚跌破历史50%分位 → 周期底部估值体系防御提示条
      const pG = j.patchG || {};
      const gStrip = pG.anchorFloorActive
        ? '<div class="vd-note" style="color:#F0B97B;font-weight:600;">🛡️ 补丁G·周期底部估值体系防御：' + esc(pG.anchorFloorNote || '') + '（估值底线 = 近5年真实50%分位 ' + Number(pG.floorPb || 0).toFixed(3) + ' 倍 → ¥' + fmt(pG.floorPrice) + '）</div>'
        : '';
      // 20260922g 补丁G·规则4 + 补丁J·规则③：长周期均值锚（1.33倍）→ 乐观复苏情景（仅备注，不参与主模型；双闸门未满足则不展示）。
      // 补丁J：若主模型中枢 > 长周期均值锚（倒挂），则自动转为「均值回归底线」（下行保护参考），不再标注「乐观复苏」。
      const vLabel = (pG.recovery && pG.recovery.inverted) ? '📉 均值回归底线（仅备注，不参与主模型）' : '🌟 乐观复苏情景（仅备注，不参与主模型）';
      const vStrip = (pG.recovery && pG.recovery.active)
        ? '<div class="vd-note" style="color:#8AB4F8;font-weight:600;">' + vLabel + '：' + esc(pG.recovery.note || '') + '</div>'
        : '';
      // 20261030e 补丁I：极值纠偏、逻辑闭环与动态数据强同步（规则①②③④ 渲染）
      const pI = j.patchI || {};
      const iStrip = (pI.rule1) ? (() => {
        const parts = [];
        const r1 = pI.rule1 || {};
        const psLabel = ({ 'caller-injected-live': '调用方注入实时价', 'live-quote-fallback': '实时行情快照回退' })[r1.priceSource] || r1.priceSource || 'N/A';
        parts.push('<div class="vd-note" style="color:#F0B97B;font-weight:600;">🔄 补丁I·规则①运行时态数据强同步：强制使用当日行情快照现价（来源：' + esc(psLabel) + '），严禁历史残留现价（如 8.51）</div>');
        const r2 = pI.rule2 || {};
        if (r2.anchorCapped) {
          parts.push('<div class="vd-note" style="color:#F0B97B;font-weight:600;">📌 补丁I·规则②三位一体向下约束（防悬空）：' + esc(r2.cappedNote || '') + '</div>');
        }
        const r2b = pI.rule2b || {};
        const r3 = pI.rule3 || {};
        if (r2b.floorBreached) {
          parts.push('<div class="vd-note" style="color:#F0B97B;font-weight:700;">⚠️ 补丁I·规则③边界常识校验：' + esc(r2b.floorBreachWarn || '') + '</div>');
        } else if (r3.maxDownsidePct != null) {
          parts.push('<div class="vd-note" style="color:#F0B97B;font-weight:600;">📉 补丁I·规则③边界常识校验：极端悲观已锁历史铁底 ¥' + fmt(r3.extremeLowLocked) + ' → 潜在最大下行风险仅 ' + esc(r3.maxDownsidePct) + '%</div>');
        }
        const r4 = pI.rule4 || {};
        if (r4.ratingDowngraded) {
          parts.push('<div class="vd-note" style="color:#F0B97B;font-weight:700;">⚠️ 补丁I·规则④戴维斯双杀预警 + 熔断降级（重大机会）：' + esc(r4.davisNote || '') + (r4.buyRange ? '　💡 买入区间建议：¥' + fmt(r4.buyRange[0]) + ' ~ ¥' + fmt(r4.buyRange[1]) : '') + '</div>');
        }
        return parts.join('');
      })() : '';
      // 20261029o V3-五法则：核心逻辑摘要条带（输出模板③，≤200字）
      const sumStrip = j.summaryNote ? '<div class="vd-note" style="border:1px solid var(--accent);border-radius:8px;padding:8px 10px;">📋 核心逻辑摘要：' + esc(j.summaryNote) + '</div>' : '';
      // 20261029o V3-五法则：数据新鲜度仪表盘（输出模板①：刚性实时层/柔性平滑层报告期标签）
      const dashRows = (j.dashboardRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-value">${esc(m.period || '')}</td></tr>`).join('');
      const dashSec = dashRows ? `
          <div class="vd-sec">
            <div class="vd-sec-title">⓪ 数据新鲜度仪表盘（第一法则：刚性实时层［最新报告期］/ 柔性平滑层［推算估算值］）</div>
            <table class="vd-table">
              <thead><tr><th>数据项</th><th>数值</th><th>报告期/基准</th></tr></thead>
              <tbody>${dashRows}</tbody>
            </table>
          </div>` : '';
      // 20261029o V3-五法则：SOTP 休眠降级条带（第三法则）
      const dormStrip = (j.layers && j.layers.sotpDormant) ? '<div class="vd-note" style="color:#F0B97B;font-weight:600;">⏸️ SOTP 休眠降级（' + esc(j.layers.sotpStageLabel || '') + '）：因财报披露颗粒度不足，SOTP暂不作为决策依据，其估值结果仅作参考上限。</div>' : '';
      body.innerHTML = `
        <div class="vd-card">
          <div class="vd-head">
            <span class="vd-title">⚡ ${esc(j.stockName || '')}（${esc(j.symbol || '')}）专属 PB-ROE 动态估值引擎 ${esc(j.version || '')}</span>
            <span class="vd-badge ${ratingCls}">${esc(j.rating || 'N/A')}</span>
          </div>
          <div class="vd-intervals">
            <div class="vd-iv"><span>${esc(rangeLabel)}</span><b>${fmtRange(j.fairValueRange)}</b></div>
            <div class="vd-iv"><span>中枢目标价 / 当前股价</span><b>¥${fmt(j.fairValueCenter)} / ${j.currentPrice != null ? '¥' + fmt(j.currentPrice) : 'N/A'}</b></div>
          ${frStrip}
          ${fStrip}
          ${gStrip}
          ${vStrip}
          ${iStrip}
          ${sumStrip}
          </div>
          ${dashSec}
          <div class="vd-sec">
            <div class="vd-sec-title">① 核心假设与数据出处</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源</th></tr></thead>
              <tbody>${coreRows}</tbody>
            </table>
            <div class="vd-formula">${esc(j.decisionNote || '')}</div>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">② 估值结论矩阵</div>
            <table class="vd-table">
              <thead><tr><th>估值方法</th><th>低估边界</th><th>合理中枢</th><th>高估边界</th><th>说明</th></tr></thead>
              <tbody>${matrixRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">③ SOTP 分部加总${(j.layers && j.layers.sotpDormant) ? '（休眠降级 · 仅参考上限）' : '（交叉验证）'}</div>
            ${dormStrip}
            <table class="vd-table vd-src-table">
              <thead><tr><th>分部</th><th>估值过程</th><th>来源</th></tr></thead>
              <tbody>${sotpRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">④ 敏感性 · 买卖信号 · 风险看板</div>
            <table class="vd-table">
              <tbody>${sensRows}</tbody>
            </table>
            <div class="vd-formula">${esc(j.yieldNote || '')}</div>
            <div class="vd-formula">${esc(j.positionNote || '')}</div>
            <table class="vd-table" style="margin-top:8px;">
              <tbody>${riskRows}</tbody>
            </table>
          </div>
          <div class="vd-foot">口径：全部由确定性代码计算（输入锁死 ⇒ 结果锁死，与 AI 模型无关）；假设项已标注。【关键风险】${esc(j.riskNote || '')}</div>
        </div>`;
      body.classList.add('dedicated-valuation');
      return;
    }
    // ===== 20260909h：电气风电（688660）专属「动态周期估值模型 DCAVM v1.0」卡片 =====
    // 布局 = 平安统一模板（vd-card 骨架）；内容 = 景气周期评分 + 业务/SOTP分部 + 多路估值矩阵 + 三情景 + 假设 + 敏感性 + 监控。
    if (j && j.dedicated && j.dcavm) {
      const btn = document.getElementById('valuationAiBtn');
      if (btn) btn.textContent = '专属估值模型';
      if (dateEl) dateEl.textContent = (j.reportLabel ? j.reportLabel + ' · ' : '') + '确定性计算（无 AI 参与）';
      const ratingMap = { '低估': 'vd-rating-low', '买入': 'vd-rating-low', '合理': 'vd-rating-mid', '高估': 'vd-rating-high', '需人工复核': 'vd-rating-mid', '无法评级': 'vd-rating-mid' };
      const ratingCls = ratingMap[j.rating] || 'vd-rating-mid';
      const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
      const frStrip = (j.freshnessRows && j.freshnessRows.length) ? (() => {
        const stale = j.freshnessRows.filter(f => f.stale);
        const items = j.freshnessRows.map(f => esc(f.label) + ' ' + esc(f.asOf) + '（' + f.ageDays + '天）' + (f.stale ? '⚠️' : ''));
        return '<div class="vd-note">⏱ 数据时效：' + items.join(' · ') + (stale.length ? '　⚠️ ' + stale.length + ' 项超龄，请复核更新' : '　✅ 全部在有效期内') + '</div>';
      })() : '';
      const alertStrip = (j.alerts && j.alerts.length) ? '<div class="vd-note">⚠️ ' + j.alerts.map(a => esc(a)).join('；') + '</div>' : '';
      const fmt = (x) => (x == null || x === '' ? 'N/A' : Number(x).toFixed(2));
      const fmtRange = (r) => (r && r.length === 2) ? `${fmt(r[0])} ~ ${fmt(r[1])}` : 'N/A';
      const cycRows = (j.cycRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.name)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const segRows = (j.segRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.name)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const sotpSegRows = (j.sotpSegRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.name)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const scenRows = (j.scenRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.name)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const matrixRows = (j.matrixRows || []).map(m => `
        <tr class="${m.method.indexOf('动态加权合成') === 0 ? 'vd-seg-total' : ''}"><td class="vd-label">${esc(m.method)}</td><td class="vd-value">${m.low == null ? '—' : '¥' + fmt(m.low)}</td><td class="vd-value">${m.mid == null ? '—' : '¥' + fmt(m.mid)}</td><td class="vd-value">${m.high == null ? '—' : '¥' + fmt(m.high)}</td><td style="text-align:left;color:var(--text-secondary);font-size:12px;">${esc(m.note)}</td></tr>`).join('');
      const sensRows = (j.sensRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td class="vd-value">${m.tpDCF == null ? '—' : '¥' + fmt(m.tpDCF)}</td></tr>`).join('');
      const assumpRows = (j.assumpRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      const coreRows = (j.coreRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.label)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td><td class="vd-src">${esc(m.source)}</td></tr>`).join('');
      const monitorRows = (j.monitorRows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m.name)}</td><td style="text-align:left;color:var(--text-primary);">${esc(m.value)}</td></tr>`).join('');
      body.innerHTML = `
        <div class="vd-card">
          <div class="vd-head">
            <span class="vd-title">🌬 ${esc(j.stockName || '')}（${esc(j.symbol || '')}）专属动态周期估值模型 DCAVM</span>
            <span class="vd-badge ${ratingCls}">${esc(j.rating || 'N/A')}</span>
          </div>
          <div class="vd-intervals">
            <div class="vd-iv"><span>综合中枢（周期动态加权）/ 当前股价</span><b>¥${fmt(j.fairValueCenter)} / ${j.currentPrice != null ? '¥' + fmt(j.currentPrice) : 'N/A'}</b></div>
            <div class="vd-iv"><span>综合区间（悲观 ~ 乐观）</span><b>${fmtRange(j.fairValueRange)}</b></div>
            <div class="vd-iv"><span>保守目标价（安全边际后）/ 上行空间</span><b>¥${fmt(j.conservativeTarget)} / ${j.upside != null ? j.upside + '%' : 'N/A'}</b></div>
          ${frStrip}
          ${alertStrip}
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">① 景气周期评分（量化子指标加权 → 周期阶段）</div>
            <table class="vd-table">
              <tbody>${cycRows}</tbody>
            </table>
            <div class="vd-formula">综合评分 ${esc(j.cycleScore)}/100 → 当前阶段【${esc(j.cycleBand)}】；WACC ${esc(j.wacc)}%；可比 PE 中位 ${esc(j.peMedian)}× / PB 中位 ${esc(j.pbMedian)}×。</div>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">② 业务分部与 SOTP 分部估值</div>
            <div class="vd-sec-sub">业务结构（收入占比）</div>
            <table class="vd-table">
              <tbody>${segRows}</tbody>
            </table>
            <div class="vd-sec-sub">SOTP 分部加总明细</div>
            <table class="vd-table">
              <tbody>${sotpSegRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">③ 多路估值矩阵与动态加权合成</div>
            <table class="vd-table">
              <thead><tr><th>估值方法</th><th>悲观</th><th>基准</th><th>乐观</th><th>说明</th></tr></thead>
              <tbody>${matrixRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">④ 三情景综合目标价</div>
            <table class="vd-table">
              <tbody>${scenRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑤ 关键假设汇总与数据出处</div>
            <table class="vd-table">
              <tbody>${assumpRows}</tbody>
            </table>
            <div class="vd-sec-sub">数据出处补充</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>项目</th><th>数值</th><th>来源</th></tr></thead>
              <tbody>${coreRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑥ DCF 敏感性（对永续增长 g）</div>
            <table class="vd-table">
              <tbody>${sensRows}</tbody>
            </table>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑦ 当前估值水位与交叉验证</div>
            <div class="vd-formula">${esc(j.positionNote || '')}</div>
          </div>
          <div class="vd-sec">
            <div class="vd-sec-title">⑧ 关键监控指标（触发条件）</div>
            <table class="vd-table">
              <tbody>${monitorRows}</tbody>
            </table>
          </div>
          <div class="vd-foot">口径：全部由确定性代码计算（输入锁死 ⇒ 结果锁死，与 AI 模型无关）；模型自动适配最新报告期与实时行情。DCAVM = 动态周期估值模型，针对风电设备强周期、TTM PE 常为负的特征，以归一化盈利 + 资产锚 + 周期阶段动态加权合成。【核心风险】${esc(j.riskNote || '')}</div>
        </div>`;
      body.classList.add('dedicated-valuation');
      return;
    }
    // ===== 20260908x：中国平安（601318）「滚动估值协议 v2.0」—— 统一单卡片：
    //   ⓪ 协议汇总表（固定模板逐格填充）｜① SOTP 分部明细（熔断可跳过）｜② DDM 简表 ｜③ P/EV 简表
    if (j && j.dedicated) {
      const btn = document.getElementById('valuationAiBtn');
      if (btn) btn.textContent = '专属估值模型';
      if (dateEl) dateEl.textContent = (j.reportLabel ? j.reportLabel + ' · ' : '') + (j.version || '滚动估值协议') + '（无 AI 参与）';
      const ratingMap = { '低估': 'vd-rating-low', '买入': 'vd-rating-low', '合理': 'vd-rating-mid', '高估': 'vd-rating-high', '需人工复核': 'vd-rating-mid', '无法评级': 'vd-rating-mid' };
      const ratingCls = ratingMap[j.rating] || 'vd-rating-mid';
      const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
      const frStrip = (j.freshnessRows && j.freshnessRows.length) ? (() => {
        const stale = j.freshnessRows.filter(f => f.stale);
        const items = j.freshnessRows.map(f => esc(f.label) + ' ' + esc(f.asOf) + '（' + f.ageDays + '天）' + (f.stale ? '⚠️' : ''));
        return '<div class="vd-note">⏱ 数据时效：' + items.join(' · ') + (stale.length ? '　⚠️ ' + stale.length + ' 项超龄，请复核更新' : '　✅ 全部在有效期内') + '</div>';
      })() : '';
      const fmt = (x) => (x == null || x === '' ? 'N/A' : Number(x).toFixed(2));
      const fmtRange = (r) => (r && r.length === 2) ? `${fmt(r[0])} ~ ${fmt(r[1])}` : 'N/A';
      const sotp = j.sotpDetails || {};
      const ddm = j.ddmDetails || {};
      const pev = j.pevDetails || {};
      const Nrow = (sotp.inputs || []).find(i => i.key === 'N');
      const Nval = Nrow ? Nrow.value : null;

      // ⓪ 协议汇总表（逐格填充）
      const sumRows = (j.summaryRows || j.rows || []).map(m => `
        <tr><td class="vd-label" style="white-space:nowrap;">${esc(m[0])}</td><td class="vd-value" style="text-align:left;color:var(--text-primary);">${esc(m[1])}</td></tr>`).join('');
      // 报告期自适应告警
      const alertRows = (j.alerts || []).map(s => `<div class="vd-note vd-warn">⚠️ ${esc(s)}</div>`).join('');

      // v3.1.1 缺失变量处理规则：缺失只在备注行汇总说明，禁止在备注行之外单独输出 ⚠️ 缺失警告
      const skipNote = (j.sotpSkipped || (sotp && sotp.skipped))
        ? `<div class="vd-note vd-warn">🛟 ${esc(j.sotpSkipReason || sotp.skipReason || 'SOTP：数据不足，已跳过')}</div>` : '';

      // ① SOTP 分部估值明细表（折扣系数 + 分部价值）——熔断跳过时隐藏
      const segRows = (sotp.segments || []).map(s => `
        <tr>
          <td class="vd-label">${esc(s.name)}</td>
          <td class="vd-value">${fmt(s.value)}</td>
          <td class="vd-value">×${fmt(s.multiplier)}</td>
          <td class="vd-value">${fmt(s.result)}</td>
        </tr>`).join('');
      // SOTP 原始数据出处表
      const srcRows = (sotp.inputs || []).map(i => `
        <tr>
          <td class="vd-label">${esc(i.key)}</td>
          <td class="vd-label">${esc(i.label)}</td>
          <td class="vd-value">${fmt(i.value)}${i.unit ? ' ' + esc(i.unit) : ''}</td>
          <td class="vd-src">${esc(i.source)}</td>
        </tr>`).join('');
      const sotpSec = (j.sotpSkipped || (sotp && sotp.skipped)) ? '' : `
        <div class="vd-sec">
          <div class="vd-sec-title">① SOTP 分部估值（参与极值法合成 · ±${fmt(sotp.band != null ? sotp.band * 100 : 10)}%）</div>
          <div class="vd-sec-sub">分部折扣系数（写死）：寿险(EV_L 内含价值口径，仅作乘数) ×0.80 · 产险(E_PC 会计净资产) ×0.84 · 银行(E_BK 会计净资产) ×0.83 · FVOCI权益 ×1.00 · FVTPL权益 ×0.60 · 陆金所(条件估值) · 非权益其他资产 ×0.60（净资产扣减一律会计口径 E_L/E_PC/E_BK，严禁用 EV_L）</div>
          <table class="vd-table vd-seg-table">
            <thead><tr><th>分部</th><th>估值基础（亿元）</th><th>折扣系数</th><th>分部价值（亿元）</th></tr></thead>
            <tbody>${segRows}
              <tr class="vd-seg-total"><td class="vd-label" colspan="3">分部合计（SOTP 总价值）</td><td class="vd-value">${fmt(sotp.totalValue)}</td></tr>
            </tbody>
          </table>
          <div class="vd-formula">非权益其他资产（协议公式）：${esc(sotp.otherAssetsFormula)}</div>
          <div class="vd-sec-sub">SOTP 目标价 = 分部合计 ${fmt(sotp.totalValue)} ÷ 总股本 N ${fmt(Nval)} = ${fmt(sotp.targetPrice)}；区间 = ${fmt(sotp.targetPrice)} ×(1±${fmt(sotp.band != null ? sotp.band * 100 : 10)}%) = ${fmtRange(sotp.range)}</div>
          <div class="vd-src-block">
            <div class="vd-src-title">原始数据出处</div>
            <table class="vd-table vd-src-table">
              <thead><tr><th>变量</th><th>含义</th><th>数值</th><th>来源</th></tr></thead>
              <tbody>${srcRows}</tbody>
            </table>
          </div>
        </div>`;

      body.innerHTML = `
        <div class="vd-card">
          <div class="vd-head">
            <span class="vd-title">🧮 中国平安（601318）专属估值模型 · 滚动估值协议</span>
            <span class="vd-badge ${ratingCls}">${esc(j.rating || 'N/A')}</span>
          </div>

          <div class="vd-intervals">
            <div class="vd-iv"><span>合成估值区间（极值法：P/EV + DDM + SOTP 各自极值）</span><b>${fmtRange(j.fairValueRange)}</b></div>
            <div class="vd-iv"><span>核心聚焦区间（P/EV 0.65x~0.90x）/ 当前股价</span><b>${fmtRange(j.focusRange)} / ${j.raw && j.raw.P != null ? '¥' + fmt(j.raw.P) : 'N/A'}</b></div>
          ${frStrip}
          </div>

          <!-- ⓪ 协议汇总表 -->
          <div class="vd-sec">
            <div class="vd-sec-title">⓪ 滚动估值协议汇总表（固定模板 · 逐格填充）</div>
            <table class="vd-table">
              <thead><tr><th>项目</th><th>计算结果（元/股）</th></tr></thead>
              <tbody>${sumRows}</tbody>
            </table>
            ${alertRows}
          </div>

          ${sotpSec}

          <!-- ② DDM 简表 -->
          <div class="vd-sec">
            <div class="vd-sec-title">② DDM 股息贴现（参与极值法合成）</div>
            <div class="vd-sec-sub">每股股息 D（TTM口径，M固定=12）= ${fmt(ddm.d)} ${esc(ddm.unit || '')} ｜ 保守 r=${fmt(ddm.conservative && ddm.conservative.r)}、g=${fmt(ddm.conservative && ddm.conservative.g)} ｜ 乐观 r=${fmt(ddm.optimistic && ddm.optimistic.r)}、g=${fmt(ddm.optimistic && ddm.optimistic.g)}</div>
            <div class="vd-iv"><span>DDM 估值区间（保守 ~ 乐观）</span><b>${fmt(ddm.conservative && ddm.conservative.value)} ~ ${fmt(ddm.optimistic && ddm.optimistic.value)}</b></div>
            <div class="vd-src">数据来源：${esc(ddm.source)}</div>
          </div>

          <!-- ③ P/EV 简表 -->
          <div class="vd-sec">
            <div class="vd-sec-title">③ P/EV 内含价值倍数（核心锚 · 永远优先计算）</div>
            <div class="vd-sec-sub">每股内含价值 EVPS = ${fmt(pev.evps)}（内含价值 EV ${fmt(pev.ev)} ÷ 总股本 N ${fmt(pev.n)}）｜ 倍数区间 ${fmt(pev.pevLow)}x ~ ${fmt(pev.pevHigh)}x</div>
            <div class="vd-iv"><span>P/EV 核心聚焦区间</span><b>${fmtRange(pev.range)}</b></div>
            <div class="vd-src">数据来源：${esc(pev.source)}</div>
          </div>

          <div class="vd-foot">滚动协议 v3.1 口径：无日期硬编码，报告期自适应（M 由月算法自动判定）；合成估值区间=极值法（P/EV、DDM、SOTP 中成功计算的模型各取极值，N/A 模型排除）；SOTP v3.1 修正版：净资产扣减一律会计口径（E_L/E_PC/E_BK，严禁用 EV_L），缺失变量记 N/A 并跳过对应分支（严禁填 0 落入其他资产池），其他资产<0 时警告并暂停 SOTP；核心聚焦区间=[EVPS×0.65, EVPS×0.90]；动态EV中枢=[(EV+年化NBV)÷N]×0.80 与 FVOCI税后浮盈/股 为辅助行，不参与合成；当前股价仅展示、不参与区间合成。模型：${esc(j.model || '确定性计算')}</div>
          ${skipNote}
        </div>`;
      body.classList.add('dedicated-valuation');
      return;
    }
    body.classList.remove('dedicated-valuation');
    const d = new Date(j.date);
    const pad = (n) => String(n).padStart(2, '0');
    if (dateEl) dateEl.textContent = (j.cached ? '缓存于 ' : '更新于 ') +
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    // 20260908m：综合估值卡片布局统一固化为中国平安模板（vd-card 骨架：头部标题+评级徽章 / 区间行 / 明细分节 / 口径脚注）。
    // 只固定布局模板，与估值模型和数据无关——普通股把 AI 估值结论文本装进同一骨架。
    // 顶部「综合估值评级」滑条卡（deepConclusion）已常显，此处不再重复渲染 vc-card，避免双滑条。
    const stockName = this.currentData?.name || '';
    const livePrice = this.currentData?.quote?.price;
    const summary = this._parseValuationSummary(j.content);
    const ratingRaw = summary ? String(summary.overallRating || '') : '';
    // 评级词模糊归档（AI 可能输出"合理偏低"等复合词，按关键词命中取语义色，徽章仍显示原词）
    const ratingKey = ['低估', '高估', '偏高', '合理'].find(k => ratingRaw.includes(k));
    const ratingCls = ratingKey === '低估' ? 'vd-rating-low'
      : (ratingKey === '高估' || ratingKey === '偏高') ? 'vd-rating-high' : 'vd-rating-mid';
    const fmt2 = (x) => (x == null || x === '' || !isFinite(Number(x))) ? 'N/A' : Number(x).toFixed(2);
    const fmtRange2 = (r) => (r && r.length === 2) ? `¥${fmt2(r[0])} ~ ¥${fmt2(r[1])}` : 'N/A';
    // 20260906：当前股价用工作台头部权威实时价（腾讯行情，单一权威源），无效时回退摘要自带价
    const dispPrice = (livePrice != null && isFinite(Number(livePrice)) && Number(livePrice) > 0) ? Number(livePrice) : (summary ? summary.currentPrice : null);
    // 明细内容：摘要可解析 → 语义着色结论文本；否则兜底 markdown（均装进同一 vd-sec 分节）
    let detailHTML = '';
    if (summary) {
      const bodyText = this._stripValuationSummary(j.content);
      detailHTML = '<div class="conclusion-text">' + bodyText.split('\n').filter(l => l.trim()).map(l => `<p>${this.escapeHtml(l)}</p>`).join('') + '</div>';
      detailHTML = this._colorizeValuationText(detailHTML);
    } else {
      detailHTML = this._colorizeValuationText('<div class="ai-markdown">' + this.renderMarkdown(j.content) + '</div>');
    }
    const srcNote = summary ? (j.localDataUsed ? '历史财务：本地年报数据库；实时数据：联网搜索 · ' : '数据来源：联网搜索（补抓） · ') : '';
    body.innerHTML = `
      <div class="vd-card">
        <div class="vd-head">
          <span class="vd-title">✨ ${this.escapeHtml(stockName)}（${this.escapeHtml(this.currentSymbol || '')}）综合估值</span>
          <span class="vd-badge ${ratingCls}">${this.escapeHtml(ratingRaw || 'N/A')}</span>
        </div>
        <div class="vd-intervals">
          <div class="vd-iv"><span>综合合理估值区间</span><b>${summary ? fmtRange2(summary.fairValueRange) : 'N/A'}</b></div>
          <div class="vd-iv"><span>当前股价</span><b>${dispPrice != null ? '¥' + fmt2(dispPrice) : 'N/A'}</b></div>
        </div>
        <div class="vd-sec">
          <div class="vd-sec-title">估值分析结论</div>
          ${detailHTML}
        </div>
        <div class="vd-foot">由 AI 估值大模型生成（${srcNote}模型：${this.escapeHtml(j.model || '')}），仅供参考，请自行核实。</div>
      </div>`;
  },

  // ---- 信息分析（CFA 统一框架 · 20260914f）----
  // 合并原「公司综合介绍 / 供应链与成本 / 主要产品&客户」三模块为单一分析：
  // 七段输出（一句话定位与摘要 / 基本面画像 / 供应链与成本 / 客户与竞争 / 跨模块联动 / 风险提示 / 来源与缺失说明）。

  // 20260914h：静默预热本地事实库（东财 F10：公司概况 / 经营范围 / 主营构成）。
  // 纯数据抓取、零 LLM 费用，用于下次「✨ AI 联网获取」时作为补充上下文；
  // 每只股票每个会话只预热一次，失败静默且解除标记以便下次重试。
  _prefetchCompanyFacts() {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    this._factsPrefetched = this._factsPrefetched || {};
    if (this._factsPrefetched[symbol]) return;
    this._factsPrefetched[symbol] = true;
    const name = this.currentData?.name || '';
    fetch('/api/ai/prefetch-facts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol, stockName: name }),
    }).then((r) => r.json()).then((d) => {
      // 预热失败则解除标记，下次打开/切股再试
      if (!d || d.success === false) this._factsPrefetched[symbol] = false;
    }).catch(() => { this._factsPrefetched[symbol] = false; });
  },

  async loadCompanyDeep(force = false) {
    const symbol = this.currentSymbol;
    const body = document.getElementById('companyDeepBody');
    if (!symbol || !body) return;
    if (!force && this.companyDeepLoadedSymbol === symbol && this.companyDeepData) {
      this.renderCompanyDeep(this.companyDeepData);
      return;
    }
    try {
      if (!force) {
        const resp = await fetch(`/api/ai/company-deep/${encodeURIComponent(symbol)}`);
        const cached = await resp.json();
        if (this.currentSymbol !== symbol) return;
        if (cached.success) {
          this.companyDeepData = cached;
          this.companyDeepLoadedSymbol = symbol;
          this.renderCompanyDeep(cached);
          // [第73条] 过期=黄条；重算由用户点「✨ AI 联网获取」，这里绝不自动 POST
          const note = this._freshnessNoteHtml(cached);
          if (note) body.insertAdjacentHTML('afterbegin', note);
          // 20261012：信息分析加载完成，回填简介卡「主要产品」截图
          if (this._overviewData) this.renderCompanyProfile(this._overviewData);
          return;
        }
        // 无缓存：主按钮保持「✨ AI 联网获取」，隐藏「🔄 重新搜索」
        this._setCompanyDeepButtons(false);
        body.innerHTML = '<div class="ai-empty">暂无已存的信息分析资料。<br>简介类资料（基本面画像 / 供应链与成本 / 客户与竞争 / 重大事件）更新频率很低，'
          + '生成一次后会<b>永久保存</b>在本机，之后每次打开工作台自动秒显、无需重复联网。<br>'
          + '点击右上角「✨ AI 联网获取」即可联网生成。</div>';
        return;
      }
      body.innerHTML = '<div class="ai-loading"><div class="loading-spinner"></div><p>正在联网进行信息分析（CFA 七段框架，含产品/供应商/竞争对手图片），内容较长请稍候（约 3-4 分钟）…</p></div>';
      const aiBtn = document.getElementById('companyDeepAiBtn');
      if (aiBtn) { aiBtn.disabled = true; aiBtn.textContent = '分析中…'; }
      let data;
      try {
        const resp = await fetch('/api/ai/company-deep', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol, force: true, companyName: this.currentData?.name, industry: this.currentData?.industry, companyType: this.currentData?.companyType?.type }),
        });
        data = await resp.json();
      } finally {
        if (aiBtn) { aiBtn.disabled = false; }
        // 按钮文案按是否已有资料自适应
        this._setCompanyDeepButtons(!!(this.companyDeepData && this.companyDeepLoadedSymbol === symbol));
      }
      if (this.currentSymbol !== symbol) return;
      if (data.success) {
        this.companyDeepData = data;
        this.companyDeepLoadedSymbol = symbol;
        this.renderCompanyDeep(data);
        // 20261012：信息分析加载完成，回填简介卡「主要产品」截图
        if (this._overviewData) this.renderCompanyProfile(this._overviewData);
      } else if (!data.success && data.error === 'NO_KEY') {
        body.innerHTML = '<div class="ai-empty">尚未配置 AI API Key，无法联网获取。请先在「⚙️ AI 设置」中配置。</div>';
      } else {
        body.innerHTML = '<div class="ai-empty">获取失败：' + this.escapeHtml(data.message || data.error || '未知错误') + '</div>';
      }
    } catch (e) {
      if (force) body.innerHTML = '<div class="ai-empty">获取失败：' + this.escapeHtml(e.message) + '</div>';
    }
  },

  // 20260914h：信息分析卡片按钮状态自适应
  // hasData=true → 主按钮「🔄 重新搜索」（强制重跑），隐藏副按钮
  // hasData=false → 主按钮「✨ AI 联网获取」，隐藏副按钮
  // 副按钮 companyDeepRefresh 保留在 DOM 中但不再单独显示，避免两按钮功能重复
  _setCompanyDeepButtons(hasData) {
    const aiBtn = document.getElementById('companyDeepAiBtn');
    const rf = document.getElementById('companyDeepRefresh');
    if (aiBtn) {
      aiBtn.disabled = false;
      aiBtn.textContent = hasData ? '🔄 重新搜索' : '✨ AI 联网获取';
    }
    if (rf) rf.style.display = 'none';
  },

  renderCompanyDeep(data) {
    const body = document.getElementById('companyDeepBody');
    if (!body) return;
    const dateEl = document.getElementById('companyDeepDate');
    if (dateEl && data.date) {
      const d = new Date(data.date);
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      // 20260914h：永久保存口径——明确告知「已永久保存，无需重复联网」
      dateEl.textContent = `已保存 · 更新于 ${stamp}`;
    }
    // 有资料 → 主按钮切为「🔄 重新搜索」
    this._setCompanyDeepButtons(true);

    const esc = (s) => this.escapeHtml(s == null ? '' : String(s));
    const val = (s) => (s == null || s === '' ? '未披露' : esc(s));
    const A = (arr) => (Array.isArray(arr) ? arr : []);
    const imgOf = (o) => (o.imageLocal || '');
    const secTitle = (t) => `<h4 class="cd-sec">${esc(t)}</h4>`;
    const blockTitle = (t) => `<div class="cd-block-title">${esc(t)}</div>`;
    // 文本块：颜色由内容语义决定（利好红 / 利空绿 / 风险黄），与全局口径一致
    const textCls = (s) => {
      const t = String(s || '');
      if (/未披露|未检索到|待核实|未提供|未获取/.test(t)) return 'cd-muted';
      if (/置顶|风险|处罚|诉讼|退市|违规|质押|下滑|承压/.test(t)) return 'cd-warn';
      return '';
    };

    const bi = (data.profile && data.profile.basicInfo) || {};
    const profile = data.profile || {};
    const sc = data.supplyChain || {};
    const comp = data.competition || {};

    let html = '';

    // ===== 置顶重大风险 =====
    const flags = A(data.flags);
    const dangerFlags = flags.filter(f => f.level === 'danger');
    if ((data.topWarning && data.topWarning !== '无') || dangerFlags.length) {
      const items = [];
      if (data.topWarning && data.topWarning !== '无') items.push(data.topWarning);
      dangerFlags.forEach(f => { if (!items.includes(f.text)) items.push(f.text); });
      html += `<div class="cd-topwarn">⚠️ 置顶风险提示<div class="cd-topwarn-body">${items.map(t => `<div>${esc(t)}</div>`).join('')}</div></div>`;
    }

    // ===== 一、一句话定位与投资摘要 =====
    html += secTitle('一、公司一句话定位与投资摘要');
    html += `<div class="cd-oneliner">${esc(data.oneLiner || '未披露')}</div>`;
    if (data.investmentSummary) html += `<div class="cd-summary">${esc(data.investmentSummary)}</div>`;
    // 代码判定的确定性 flags（成本敏感型 / 传导强弱 / 客户集中 / 收入依赖 / 红线）
    if (flags.length) {
      html += '<div class="cd-flags">' + flags.map(f => `<span class="cd-flag cd-flag-${esc(f.level)}">${esc(f.text)}</span>`).join('') + '</div>';
    }

    // ===== 二、公司基本面画像 =====
    html += secTitle('二、公司基本面画像');
    const biRows = [
      ['公司全称', bi.fullName], ['办公地点', bi.officeLocation], ['注册地址', bi.registeredAddress],
      ['成立日期', bi.foundedDate], ['上市日期', bi.listedDate], ['所属行业', bi.industry],
      ['员工人数', bi.employeeCount], ['高管人数', bi.execCount],
      ['高管平均薪酬', bi.execAvgSalary + (bi.execSalaryBasis ? `（口径：${bi.execSalaryBasis}）` : '')],
    ];
    html += '<div class="cd-bi">' + biRows.map(([k, v]) => `<div class="cd-bi-row"><span class="cd-k">${esc(k)}</span><span class="cd-v">${val(v)}</span></div>`).join('') + '</div>';

    // 产品与服务
    const ps = A(profile.productsServices);
    html += blockTitle('产品与服务');
    if (ps.length) {
      html += '<div class="cd-prod-grid">' + ps.map(p => {
        const img = imgOf(p);
        return `<div class="cd-prod">
          <div class="cd-prod-img">${img ? `<img src="${esc(img)}" alt="${esc(p.name)}" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}<span class="cd-ph">🏷️</span></div>
          <div class="cd-prod-name">${esc(p.name)}</div>
          ${p.revenueShare ? `<div class="cd-prod-share">收入占比 ${esc(p.revenueShare)}</div>` : ''}
          ${p.content ? `<div class="cd-prod-line"><b>服务内容：</b>${esc(p.content)}</div>` : ''}
          ${p.scenario ? `<div class="cd-prod-line"><b>应用场景：</b>${esc(p.scenario)}</div>` : ''}
          ${p.customerType ? `<div class="cd-prod-line"><b>主要客户类型：</b>${esc(p.customerType)}</div>` : ''}
          ${p.imageNote ? `<div class="cd-imgnote">${esc(p.imageNote)}</div>` : ''}
        </div>`;
      }).join('') + '</div>';
    } else html += '<div class="cd-muted">未披露</div>';

    // 文化 · 品牌
    const cul = profile.culture || {};
    html += blockTitle('经营宗旨 / 企业文化 / 品牌');
    const culRows = [['经营宗旨', cul.mission], ['企业文化', cul.culture], ['公司愿景', cul.vision], ['核心价值观', cul.values], ['商标情况', cul.trademarks]];
    html += '<div class="cd-bi">' + culRows.map(([k, v]) => `<div class="cd-bi-row"><span class="cd-k">${esc(k)}</span><span class="cd-v">${val(v)}</span></div>`).join('') + '</div>';
    if (A(cul.brands).length) html += '<div class="cd-chips">' + A(cul.brands).map(b => `<span class="cd-chip">${esc(b)}</span>`).join('') + '</div>';

    // 专利创新
    const pat = profile.patents || {};
    html += blockTitle('专利与创新');
    html += `<div class="cd-stat-row">
      <div class="cd-stat"><span class="cd-stat-l">专利总数</span><span class="cd-stat-v">${val(pat.total)}</span></div>
      <div class="cd-stat"><span class="cd-stat-l">发明专利占比</span><span class="cd-stat-v">${val(pat.inventionRatio)}</span></div>
      <div class="cd-stat"><span class="cd-stat-l">近3年年均增速</span><span class="cd-stat-v">${val(pat.yoy3y)}</span></div>
      <div class="cd-stat"><span class="cd-stat-l">行业分位</span><span class="cd-stat-v">${val(pat.industryPercentile)}</span></div>
    </div>`;

    // 实控人
    const ctl = profile.controller || {};
    html += blockTitle('实际控制人与治理');
    html += `<div class="cd-bi">
      <div class="cd-bi-row"><span class="cd-k">有无实控人</span><span class="cd-v">${val(ctl.hasController)}</span></div>
      <div class="cd-bi-row"><span class="cd-k">姓名 / 类型</span><span class="cd-v">${val(ctl.name)}</span></div>
      <div class="cd-bi-row"><span class="cd-k">持股比例</span><span class="cd-v">${val(ctl.holdingPct)}</span></div>
      <div class="cd-bi-row"><span class="cd-k">控制路径</span><span class="cd-v">${val(ctl.controlPath)}</span></div>
      <div class="cd-bi-row"><span class="cd-k">一致行动人</span><span class="cd-v">${A(ctl.concertParties).length ? esc(A(ctl.concertParties).join('、')) : '未披露'}</span></div>
      <div class="cd-bi-row"><span class="cd-k">背景</span><span class="cd-v">${val(ctl.background)}</span></div>
      <div class="cd-bi-row"><span class="cd-k">质押情况</span><span class="cd-v ${textCls(ctl.pledge)}">${val(ctl.pledge)}</span></div>
      <div class="cd-bi-row"><span class="cd-k">潜在治理风险</span><span class="cd-v ${textCls(ctl.governanceRisk)}">${val(ctl.governanceRisk)}</span></div>
      ${ctl.equityStructure ? `<div class="cd-bi-row"><span class="cd-k">股权结构特征</span><span class="cd-v">${esc(ctl.equityStructure)}</span></div>` : ''}
    </div>`;

    // 近10年重大事件时间线
    const events = A(profile.majorEvents);
    html += blockTitle('近10年重大事件雷达');
    if (events.length) {
      html += '<div class="cd-events">' + events.map(e => {
        const lv = (e.impactLevel || '').includes('高') ? 'high' : (e.impactLevel || '').includes('低') ? 'low' : 'mid';
        return `<div class="cd-event">
          <span class="cd-ev-date">${esc(e.date || '')}</span>
          <div class="cd-ev-body">
            <div class="cd-ev-head"><span class="cd-ev-cat">${esc(e.category || '事件')}</span><span class="cd-ev-lv cd-ev-lv-${lv}">${esc(e.impactLevel || '中')}</span></div>
            <div class="cd-ev-title">${esc(e.title)}</div>
            ${e.desc ? `<div class="cd-ev-desc">${esc(e.desc)}</div>` : ''}
            ${e.impactOn ? `<div class="cd-ev-impact">影响：${esc(e.impactOn)}</div>` : ''}
          </div>
        </div>`;
      }).join('') + '</div>';
    } else html += '<div class="cd-muted">未检索到</div>';

    // ===== 三、供应链与成本 =====
    html += secTitle('三、供应链与成本');
    const posCls = /上游/.test(sc.chainPosition || '') ? 'up' : /下游/.test(sc.chainPosition || '') ? 'down' : /中游/.test(sc.chainPosition || '') ? 'mid' : 'neutral';
    html += `<div class="cd-bi-row"><span class="cd-k">产业链位置</span><span class="cd-v"><span class="cd-pos cd-pos-${posCls}">${val(sc.chainPosition)}</span>${sc.positionBasis ? ` <span class="cd-muted">（${esc(sc.positionBasis)}）</span>` : ''}</span></div>`;

    const mats = A(sc.materials);
    html += blockTitle('主要原材料 / 服务与供应商');
    if (mats.length) {
      html += '<div class="cd-mats">' + mats.map(m => {
        const img = imgOf(m);
        return `<div class="cd-mat">
          <div class="cd-mat-img">${img ? `<img src="${esc(img)}" alt="${esc(m.name)}" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}<span class="cd-ph">🔩</span></div>
          <div class="cd-mat-info">
            <div class="cd-mat-name">${esc(m.name)}</div>
            ${m.desc ? `<div class="cd-mat-line">${esc(m.desc)}</div>` : ''}
            <div class="cd-mat-line"><span class="cd-k2">前五大供应商</span>${val(m.supplierTop5)}</div>
            <div class="cd-mat-line"><span class="cd-k2">采购占比</span>${val(m.procureShare)}</div>
            <div class="cd-mat-line"><span class="cd-k2">供应内容</span>${val(m.supplyContent)}</div>
            <div class="cd-mat-line"><span class="cd-k2">合作稳定性</span>${val(m.stability)}</div>
            ${m.imageNote ? `<div class="cd-imgnote">${esc(m.imageNote)}</div>` : ''}
          </div>
        </div>`;
      }).join('') + '</div>';
    } else html += '<div class="cd-muted">未披露</div>';

    // 成本传导与敏感性
    html += blockTitle('成本传导与敏感性分析');
    html += `<div class="cd-stat-row">
      <div class="cd-stat"><span class="cd-stat-l">直接材料占营业成本</span><span class="cd-stat-v">${val(sc.directMaterialRatio)}</span></div>
      <div class="cd-stat"><span class="cd-stat-l">成本传导系数</span><span class="cd-stat-v">${sc.conductionCoef == null ? '未披露' : esc(sc.conductionCoef)}</span></div>
      <div class="cd-stat"><span class="cd-stat-l">毛利率敏感系数</span><span class="cd-stat-v">${sc.grossMarginSensitivity == null ? '未披露' : esc(sc.grossMarginSensitivity)}</span></div>
    </div>`;
    const smRows = A(sc.sensitivityMatrix);
    if (smRows.length) {
      html += `<div class="cd-table-wrap"><table class="cd-table">
        <thead><tr><th>原材料价格变动</th><th>对毛利率影响</th><th>对净利润影响</th><th>对现金流影响</th></tr></thead><tbody>
        ${smRows.map(r => `<tr><td>${esc(r.priceChange)}</td><td>${esc(r.grossMargin)}</td><td>${esc(r.netProfit)}</td><td>${esc(r.cashFlow)}</td></tr>`).join('')}
        </tbody></table></div>`;
    }
    if (sc.sensitivityNote) html += `<div class="cd-note">${esc(sc.sensitivityNote)}</div>`;

    // 成本控制方法
    const cc = A(sc.costControl);
    html += blockTitle('成本控制方法');
    if (cc.length) {
      html += '<div class="cd-ctrl">' + cc.map(c => `<div class="cd-ctrl-item"><span class="cd-ctrl-type">${esc(c.type || '方法')}</span><div><div>${esc(c.practice)}</div>${c.costImpact ? `<div class="cd-muted">成本影响：${esc(c.costImpact)}</div>` : ''}</div></div>`).join('') + '</div>';
    } else html += '<div class="cd-muted">未披露</div>';

    // 成本风险结论
    const crlv = (sc.costRiskLevel || '').includes('高') ? 'high' : (sc.costRiskLevel || '').includes('低') ? 'low' : 'mid';
    html += `<div class="cd-concl cd-concl-${crlv}"><b>成本风险等级：${val(sc.costRiskLevel)}</b>${sc.costRiskReason ? `<div>${esc(sc.costRiskReason)}</div>` : ''}</div>`;

    // ===== 四、客户与竞争 =====
    html += secTitle('四、客户与竞争格局');
    // 客户
    const custs = A(comp.customers);
    html += blockTitle('主要客户与集中度');
    if (custs.length) {
      html += '<div class="cd-table-wrap"><table class="cd-table"><thead><tr><th>客户</th><th>收入占比</th><th>集中度</th><th>行业分位</th></tr></thead><tbody>'
        + custs.map(c => `<tr><td>${esc(c.name)}</td><td>${esc(c.revenueShare)}</td><td>${esc(c.concentration)}</td><td>${esc(c.industryPercentile)}</td></tr>`).join('')
        + '</tbody></table></div>';
    } else html += '<div class="cd-muted">未披露</div>';

    // 竞争对手
    const comps = A(comp.competitors);
    html += blockTitle('主要竞争对手');
    if (comps.length) {
      html += '<div class="cd-comps">' + comps.map(c => {
        const img = imgOf(c);
        return `<div class="cd-comp">
          <div class="cd-comp-img">${img ? `<img src="${esc(img)}" alt="${esc(c.name)}" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}<span class="cd-ph">🏢</span></div>
          <div class="cd-comp-name">${esc(c.name)}</div>
          ${c.marketShare ? `<div class="cd-comp-line">市场份额：${esc(c.marketShare)}</div>` : ''}
          <div class="cd-comp-tags">
            ${c.productOverlap ? `<span class="cd-tag">产品重叠 ${esc(c.productOverlap)}</span>` : ''}
            ${c.customerOverlap ? `<span class="cd-tag">客户重叠 ${esc(c.customerOverlap)}</span>` : ''}
            ${c.regionOverlap ? `<span class="cd-tag">区域重叠 ${esc(c.regionOverlap)}</span>` : ''}
            ${c.priceStrategy ? `<span class="cd-tag cd-tag-ps">${esc(c.priceStrategy)}</span>` : ''}
          </div>
          ${c.imageNote ? `<div class="cd-imgnote">${esc(c.imageNote)}</div>` : ''}
        </div>`;
      }).join('') + '</div>';
    } else html += '<div class="cd-muted">未披露</div>';

    // 竞争格局图谱
    if (comp.landscapeGraph) html += `<div class="cd-block-title">竞争格局图谱</div><div class="cd-graph">${esc(comp.landscapeGraph)}</div>`;

    // 对手价格变动影响模拟
    const ws = comp.priceWarSimulation || {};
    html += blockTitle('竞争对手价格变动影响模拟');
    html += `<div class="cd-stat-row">
      <div class="cd-stat"><span class="cd-stat-l">产品同质化</span><span class="cd-stat-v">${val(ws.homogeneity)}</span></div>
      <div class="cd-stat"><span class="cd-stat-l">客户转换成本</span><span class="cd-stat-v">${val(ws.switchingCost)}</span></div>
      <div class="cd-stat"><span class="cd-stat-l">品牌溢价</span><span class="cd-stat-v">${val(ws.brandPremium)}</span></div>
      <div class="cd-stat"><span class="cd-stat-l">渠道粘性</span><span class="cd-stat-v">${val(ws.channelStickiness)}</span></div>
    </div>`;
    const scen = A(ws.scenarios);
    if (scen.length) {
      html += '<div class="cd-table-wrap"><table class="cd-table"><thead><tr><th>应对策略</th><th>收入变化</th><th>毛利率变化</th><th>净利润变化</th><th>市场份额变化</th></tr></thead><tbody>'
        + scen.map(s => `<tr><td>${esc(s.strategy)}</td><td>${esc(s.revenue || '未提供')}</td><td>${esc(s.grossMargin || '未提供')}</td><td>${esc(s.netProfit || '未提供')}</td><td>${esc(s.marketShare || '未提供')}</td></tr>`).join('')
        + '</tbody></table></div>';
    }

    // 竞争风险与定价权结论
    const krlv = (comp.competitionRiskLevel || '').includes('高') ? 'high' : (comp.competitionRiskLevel || '').includes('低') ? 'low' : 'mid';
    html += `<div class="cd-concl cd-concl-${krlv}"><b>竞争风险等级：${val(comp.competitionRiskLevel)}</b>${comp.pricingPower ? `<div>定价权判断：${esc(comp.pricingPower)}</div>` : ''}</div>`;
    const rs = A(comp.riskSignals);
    if (rs.length) html += '<div class="cd-block-title">建议关注的风险信号</div><ul class="cd-list cd-list-warn">' + rs.map(x => `<li>${esc(x)}</li>`).join('') + '</ul>';

    // ===== 五、跨模块联动结论 =====
    html += secTitle('五、跨模块联动结论');
    html += `<div class="cd-summary">${val(data.linkage)}</div>`;

    // ===== 六、风险提示 =====
    html += secTitle('六、风险提示');
    const rn = A(data.riskNotes);
    html += rn.length ? '<ul class="cd-list cd-list-warn">' + rn.map(x => `<li>${esc(x)}</li>`).join('') + '</ul>' : '<div class="cd-muted">未提供</div>';

    // ===== 七、数据来源、日期与缺失说明 =====
    html += secTitle('七、数据来源、日期与缺失说明');
    const ds = A(data.dataSources);
    if (ds.length) {
      html += '<div class="cd-table-wrap"><table class="cd-table"><thead><tr><th>结论/数据项</th><th>来源</th><th>日期</th></tr></thead><tbody>'
        + ds.map(d => `<tr><td>${esc(d.item)}</td><td>${esc(d.source)}</td><td>${esc(d.date)}</td></tr>`).join('')
        + '</tbody></table></div>';
    }
    const mn = A(data.missingNotes);
    if (mn.length) html += '<ul class="cd-list">' + mn.map(x => `<li>${esc(x)}</li>`).join('') + '</ul>';

    // 页脚：模式与来源
    const modeNote = data.mode === 'local'
      ? '本地事实模式（东财 F10 预下载事实 + 不联网模型纯推理，零联网费）'
      : '联网模式（受网站访问限制，部分数据可能为公开信息推断）';
    html += `<div class="cd-foot">分析引擎：证券分析师 CFA 框架（七段统一输出）· ${esc(modeNote)}${data.model ? ` · 模型：${esc(data.model)}` : ''} · 由代码判定确定性阈值（成本敏感型/传导强弱/客户集中度/收入依赖/置顶风险），AI 仅负责叙事。</div>`;

    body.innerHTML = html;
  },



  escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  },

  renderMarkdown(text) {
    const lines = this.escapeHtml(text).split(/\r?\n/);
    let html = '';
    let inUl = false;
    let inOl = false;
    const closeLists = () => {
      if (inUl) { html += '</ul>'; inUl = false; }
      if (inOl) { html += '</ol>'; inOl = false; }
    };
    for (let raw of lines) {
      let line = raw.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
      if (/^###\s+/.test(line)) { closeLists(); html += '<h5>' + line.replace(/^###\s+/, '') + '</h5>'; }
      else if (/^##\s+/.test(line)) { closeLists(); html += '<h4>' + line.replace(/^##\s+/, '') + '</h4>'; }
      else if (/^#\s+/.test(line)) { closeLists(); html += '<h3>' + line.replace(/^#\s+/, '') + '</h3>'; }
      else if (/^\s*\d+\.\s+/.test(line)) {
        if (!inOl) { closeLists(); html += '<ol>'; inOl = true; }
        html += '<li>' + line.replace(/^\s*\d+\.\s+/, '') + '</li>';
      } else if (/^\s*[-*]\s+/.test(line)) {
        if (!inUl) { closeLists(); html += '<ul>'; inUl = true; }
        html += '<li>' + line.replace(/^\s*[-*]\s+/, '') + '</li>';
      } else if (line.trim() === '') { closeLists(); }
      else { closeLists(); html += '<p>' + line + '</p>'; }
    }
    closeLists();
    return html;
  },

  // 首页实时大盘概览（大盘指数 / 美国股指 / 热门板块）
  async loadMarketOverview() {
    const container = document.getElementById('marketOverview');
    if (!container) return;
    if (!container.dataset.loaded) {
      container.innerHTML = '<div class="mo-loading">加载行情中…</div>';
    }
    try {
      const resp = await fetch('/api/market-overview');
      const data = await resp.json();
      if (!data || data.success === false) {
        container.innerHTML = '<div class="mo-loading">行情暂时不可用，点击右上角「刷新」重试</div>';
        return;
      }
      this.lastMarketData = data;
      // 20261124a：行业涨跌幅榜缓存就绪，刷新行业分析 tab 上榜染色
      this.refreshIndustryTabRank();
      this.renderMarketOverview(data);
      const upd = document.getElementById('marketUpdated');
      if (upd) {
        const d = new Date(data.updatedAt || Date.now());
        const hh = String(d.getHours()).padStart(2, '0');
        const mm = String(d.getMinutes()).padStart(2, '0');
        upd.textContent = `更新于 ${hh}:${mm}`;
      }
      container.dataset.loaded = '1';
      // 行情刷新后，自动尝试读取已缓存的大盘 AI 解读（不强制联网）
      this.loadMarketAI(false);
      // 近一周涨跌前五高频板块提醒
      this.loadSectorRankReminder();
      // 行业板块资金流向（主力净流入/流出前五 + 近5日最大）
      this.loadSectorCapitalFlow();
    } catch (e) {
      if (!container.dataset.loaded) {
        container.innerHTML = '<div class="mo-loading">行情加载失败，点击右上角「刷新」重试</div>';
      }
    }
  },

  // 首页·大盘估值趋势（上证50 / 沪深300 / 科创50 近5年PE-TTM）
  async loadIndexPeTrend() {
    const container = document.getElementById('indexPeTrendBody');
    if (!container) return;
    if (!container.dataset.loaded) {
      container.innerHTML = '<div class="mo-loading">加载估值趋势中…</div>';
    }
    try {
      const resp = await fetch('/api/index-pe-trend');
      const data = await resp.json();
      if (!data || data.success === false) {
        container.innerHTML = '<div class="mo-loading">估值趋势暂时不可用，点击右上角「刷新」重试</div>';
        return;
      }
      this.renderIndexPeTrend(data);
      const upd = document.getElementById('indexPeTrendUpdated');
      if (upd && data.updatedAt) {
        const d = new Date(data.updatedAt.replace(' ', 'T') || Date.now());
        const hh = String(d.getHours()).padStart(2, '0');
        const mm = String(d.getMinutes()).padStart(2, '0');
        upd.textContent = `更新于 ${hh}:${mm}`;
      }
      container.dataset.loaded = '1';
    } catch (e) {
      console.error('loadIndexPeTrend error:', e);
      if (!container.dataset.loaded) {
        container.innerHTML = '<div class="mo-loading">估值趋势加载失败，点击右上角「刷新」重试</div>';
      }
    }
  },

  renderIndexPeTrend(data) {
    const container = document.getElementById('indexPeTrendBody');
    const note = document.getElementById('indexPeTrendNote');
    if (!container) return;
    const items = Object.entries(data.data || {}).map(([name, item]) => ({
      name,
      latest: item.latest,
      quantile: item.quantile,
      quantileAll: item.quantileAll, // 20261105b：全历史百分位（东方财富估值页同款口径）
      source: item.source,
      peField: item.peField,
      length: (item.series || []).length,
    }));
    const latestHtml = items.map(it => {
      const pe = it.latest && it.latest.pe != null ? it.latest.pe.toFixed(2) : '—';
      // ★ 20261105b（用户指令）：停止「近5年新高」标注，按东方财富估值页样式使用「历史百分位」（全部历史口径）
      const q = it.quantileAll != null
        ? `<span class="ipe-quantile">历史百分位 ${it.quantileAll}%</span>`
        : (it.quantile != null ? `<span class="ipe-quantile">近5年百分位 ${it.quantile}%</span>` : '');
      const colorClass = it.name === '上证50' ? 'ipe-sz50' : (it.name === '沪深300' ? 'ipe-hs300' : (it.name === '中证1000' ? 'ipe-ci1000' : 'ipe-kc50'));
      return `<div class="ipe-stat ${colorClass}">
        <div class="ipe-name">${this.escapeHtml(it.name)}</div>
        <div class="ipe-pe">${pe}<span class="ipe-unit">倍</span></div>
        <div class="ipe-meta">${this.escapeHtml(it.peField)} · ${this.escapeHtml(it.source)}</div>
        ${q}
      </div>`;
    }).join('');
    container.innerHTML = `
      <div class="ipe-stats">${latestHtml}</div>
      <div id="indexPeTrendChart" class="ipe-chart"></div>
    `;
    if (note) {
      // 20261016 审计修复：数据源不可达回退缓存时，诚实标注而非静默展示旧数据
      const staleHtml = data.stale
        ? `<div class="ipe-stale-warn">${this.escapeHtml(data.staleNote || '⚠️ 实时数据源暂不可达，当前展示缓存数据。')}</div>`
        : '';
      note.innerHTML = staleHtml + this.escapeHtml(data.note || '');
    }
    // 渲染图表
    requestAnimationFrame(() => {
      Charts.indexPETrend('indexPeTrendChart', data.data);
    });
  },

  // ---- 20260914i：准确率检查展示（大盘技术分析 / 个股技术面）----
  // 口径：命中＝方向一致，「震荡」以涨跌绝对值 ≤ 容差计；样本不足时诚实显示「样本积累中」，不伪造数字。
  _accChip(label, rate, total, extra) {
    if (rate == null || !total) {
      return `<span class="mt-acc-chip muted"><span class="mac-label">${label}</span><span class="mac-value">样本积累中</span></span>`;
    }
    const cls = rate >= 60 ? 'good' : rate >= 45 ? 'mid' : 'bad';
    return `<span class="mt-acc-chip ${cls}"><span class="mac-label">${label}</span><span class="mac-value">${rate}%</span><span class="mac-sub">${total} 次</span>${extra ? `<span class="mac-sub">${extra}</span>` : ''}</span>`;
  },

  renderMarketTechAccuracy(acc) {
    const el = document.getElementById('marketTechAccuracy');
    if (!el) return;
    if (!acc || !acc.short) { el.innerHTML = ''; return; }
    const s = acc.short, m = acc.mid, f = acc.fusion || {};
    const chips = [
      this._accChip('短期方向', s.accuracy, s.settledCount, s.pendingCount ? `待验证 ${s.pendingCount}` : ''),
      this._accChip('中期方向', m.accuracy, m.settledCount, m.pendingCount ? `待验证 ${m.pendingCount}` : ''),
      this._accChip('融合信号', f.accuracy, f.settledCount),
    ].join('');
    const warn = (s.overdueCount > 0)
      ? `<span class="mt-acc-warn" title="目标日已过但数据未就绪，未能结算，会影响统计真实性">⚠️ ${s.overdueCount} 条过期未结算</span>` : '';
    el.innerHTML = `
      <div class="mt-acc-bar">
        <span class="mt-acc-title">🎯 准确率检查</span>
        ${chips}
        <span class="mt-acc-note">${this.escapeHtml(acc.horizonLabel || '')} · 基准 ${this.escapeHtml(acc.benchmark || '')}</span>
        ${warn}
        <a class="mt-acc-link" href="accuracy.html?tab=market" target="_blank">明细 →</a>
      </div>`;
  },

  renderTechFaceAccuracy(acc) {
    const el = document.getElementById('techFaceAccuracy');
    if (!el) return;
    if (!acc) { el.innerHTML = ''; return; }
    const chips = [
      this._accChip('短期方向', acc.accuracy, acc.settledCount, acc.pendingCount ? `待验证 ${acc.pendingCount}` : ''),
    ].join('');
    const warn = (acc.overdueCount > 0)
      ? `<span class="mt-acc-warn">⚠️ ${acc.overdueCount} 条过期未结算</span>` : '';
    el.innerHTML = `
      <div class="mt-acc-bar">
        <span class="mt-acc-title">🎯 准确率检查</span>
        ${chips}
        <span class="mt-acc-note">${this.escapeHtml(acc.horizonLabel || '')}</span>
        ${warn}
        <a class="mt-acc-link" href="accuracy.html?tab=tech&symbol=${encodeURIComponent(acc.symbol || this.currentSymbol || '')}" target="_blank">明细 →</a>
      </div>`;
  },

  async loadMarketTechnical(force) {
    const container = document.getElementById('marketTechnicalBody');
    if (!container) return;
    if (!container.dataset.loaded) {
      container.innerHTML = '<div class="mo-loading">正在对三大指数进行收盘后技术面推演…</div>';
    }
    try {
      const qs = force ? '?refresh=1' : '';
      const resp = await fetch('/api/market-technical' + qs);
      const data = await resp.json();
      if (!data || data.success === false) {
        container.innerHTML = '<div class="mo-loading">大盘技术分析暂时不可用，点击右上角「刷新」重试</div>';
        return;
      }
      this.renderMarketTechnical(data);
      const upd = document.getElementById('marketTechnicalUpdated');
      if (upd && data.updatedAt) {
        const d = new Date(data.updatedAt);
        const hh = String(d.getHours()).padStart(2, '0');
        const mm = String(d.getMinutes()).padStart(2, '0');
        upd.textContent = `更新于 ${hh}:${mm}`;
      }
      container.dataset.loaded = '1';
      // 20260914i：拉取准确率统计（独立接口，失败不影响主卡片）
      fetch('/api/market-tech/records').then(r => r.json()).then(a => {
        if (a && a.success) this.renderMarketTechAccuracy(a.accuracy);
      }).catch(() => {});
    } catch (e) {
      console.error('loadMarketTechnical error:', e);
      if (!container.dataset.loaded) {
        container.innerHTML = '<div class="mo-loading">大盘技术分析加载失败，点击右上角「刷新」重试</div>';
      }
    }
  },

  renderMarketTechnical(data) {
    const container = document.getElementById('marketTechnicalBody');
    const note = document.getElementById('marketTechnicalNote');
    if (!container) return;
    const dirClass = (d) => d === '看多' ? 'mt-dir-bull' : (d === '看空' ? 'mt-dir-bear' : 'mt-dir-flat');
    const chgClass = (v) => v > 0 ? 'mt-up' : (v < 0 ? 'mt-down' : '');
    const fmt = (v) => (v == null ? '—' : v);
    const cards = (data.indices || []).map(x => {
      if (x.error) {
        return `<div class="mt-index mt-index-error"><div class="mt-name">${this.escapeHtml(x.name)}</div><div class="mt-err">${this.escapeHtml(x.error)}</div></div>`;
      }
      const s1 = x.step1, s2 = x.step2, s3 = x.step3, s4 = x.step4, s5 = x.step5, s6 = x.step6;
      const ss = x.shortStruct || {};
      const ssDirCls = ss.direction === '看多' ? 'mt-dir-bull' : (ss.direction === '看空' ? 'mt-dir-bear' : 'mt-dir-flat');
      const ssVolCls = ss.volumeEffective ? 'up' : 'down';
      const ssOffCls = ss.offensiveConfirm ? 'up' : 'down';
      return `<div class="mt-index">
        <div class="mt-index-head">
          <span class="mt-name">${this.escapeHtml(x.name)}</span>
          <span class="mt-close">${x.lastClose}</span>
          <span class="mt-chg ${chgClass(x.changePct)}">${x.changePct > 0 ? '+' : ''}${x.changePct}%</span>
          <span class="mt-date">${this.escapeHtml(x.date)}</span>
        </div>
        <div class="mt-steps">
          <div class="mt-step">① 趋势定性：<b class="${dirClass(s1.trendLabel.includes('上涨') ? '看多' : s1.trendLabel.includes('下跌') ? '看空' : '震荡')}">${this.escapeHtml(s1.trendLabel)}</b>（${this.escapeHtml(s1.arrangement)}，ADX ${fmt(s1.adx)} ${this.escapeHtml(s1.adxState)}）</div>
          <div class="mt-step">② 形态识别：${this.escapeHtml(s2.structure)}${s2.pattern && s2.pattern.name ? '｜形态：' + this.escapeHtml(s2.pattern.name) : ''}</div>
          <div class="mt-step">③ 量价验证：${this.escapeHtml(s3.health)}（${this.escapeHtml(s3.volState)}）${s3.divergence ? '｜⚠️缩量新高背离' : ''}</div>
          <div class="mt-step">④ 指标共振：<b>${this.escapeHtml(s4.resonance)}</b>（看多${s4.bull}/看空${s4.bear}｜MACD${s4.detail.MACD}/KDJ${s4.detail.KDJ}/RSI${s4.detail.RSI}/BOLL${s4.detail.BOLL}）</div>
          <div class="mt-step">⑤ 周期共振：<b>${this.escapeHtml(s5.conclusion)}</b>（月${s5.monthDir}/周${s5.weekDir}/日${s5.dayDir}/30分${s5.m30Dir}）</div>
        </div>
        <div class="mt-verdict">
          <div class="mt-block mt-mid">
            <div class="mt-block-title">中期研判（1-6 个月）</div>
            <div class="mt-dir ${dirClass(s6.midTerm.direction)}">方向：${this.escapeHtml(s6.midTerm.direction)}</div>
            <div class="mt-line">${this.escapeHtml(s6.midTerm.logic)}</div>
            <div class="mt-line mt-lv">支撑 ${fmt(s6.midTerm.support)} · 压力 ${fmt(s6.midTerm.pressure)}</div>
          </div>
          <div class="mt-block mt-short">
            <div class="mt-block-title">短期研判（1-4 周）</div>
            <div class="mt-dir ${dirClass(s6.shortTerm.direction)}">方向：${this.escapeHtml(s6.shortTerm.direction)}</div>
            <div class="mt-line">${this.escapeHtml(s6.shortTerm.logic)}</div>
            <div class="mt-line mt-lv">支撑 ${fmt(s6.shortTerm.support)} · 压力 ${fmt(s6.shortTerm.pressure)}</div>
          </div>
          <div class="mt-block mt-strategy">
            <div class="mt-block-title">操作策略建议</div>
            <div class="mt-line">仓位：${this.escapeHtml(s6.strategy.position)}</div>
            <div class="mt-line">策略：${this.escapeHtml(s6.strategy.action)}</div>
            <div class="mt-line mt-watch">观测：${this.escapeHtml(s6.strategy.watch)}</div>
            <div class="mt-line mt-muted">口径说明：以上为本指数单口径分因子建议；综合仓位以本卡「🧩 大盘融合研判 → 仓位区间」为准（20261016 审计标注）。</div>
          </div>
          <div class="mt-risk">⚠️ 风险提示：${this.escapeHtml(s6.risk)}</div>
        </div>
        <div class="mt-short-foot">
          <span class="mt-sf-title">短线结构：</span>
          <span class="mt-dir ${ssDirCls}">${this.escapeHtml(ss.direction || '—')}</span>
          <span class="${ss.aboveMA5 ? 'up' : 'down'}">${ss.aboveMA5 ? '站上5日' : '未站上5日'}</span>
          <span class="${ssVolCls}">${this.escapeHtml(ss.volumeNature || '—')}</span>
          <span class="${ssOffCls}">${ss.offensiveConfirm ? '已重新站上MA5(进攻确认)' : '进攻未确认'}</span>
          <span class="mt-sf-anchor">防守锚(前低) ${ss.shortDefensive != null ? ss.shortDefensive : '—'}</span>
        </div>
      </div>`;
    }).join('');

    // ===== 融合决策块（§7 融合版单一输出，替代原「短线结构研判」独立模块）=====
    const f = data.fused || {};
    let fusedHtml = '';
    if (f && f.fusionSignal) {
      const fusionCls = ({ '强多':'fu-bull-strong','偏多':'fu-bull','震荡':'fu-flat','偏空':'fu-bear','强空':'fu-bear-strong','反弹':'fu-amber','回调风险':'fu-amber' })[f.fusionSignal] || 'fu-flat';
      const stateCls = ({ '止跌转强':'fu-bull','破位风险':'fu-bear','弱势震荡':'fu-flat' })[f.state] || 'fu-flat';
      const confCls = ({ '高':'fu-conf-high','中':'fu-conf-mid','低':'fu-conf-low' })[f.confidence] || 'fu-conf-mid';
      const extBias = (f.external && f.external.bias) ? f.external.bias : '中性';
      const extCls = extBias === '偏鹰' ? 'fu-ext-hawk' : (extBias === '偏鸽' ? 'fu-ext-dove' : 'fu-ext-neutral');
      const a = f.anchors || {};
      // 20261016 审计修复：锚点代表与后端口径一致（优先上证，失败顺延第一个可用指数），标签不再硬编码「上证」
      const repIdx = (data.indices || []).find(x => x.code === 'sh000001' && !x.error)
        || (data.indices || []).find(x => !x.error) || {};
      const repName = repIdx.name || '上证';
      const anchorCell = (label, val, extra) => `<div class="mt-anchor"><span class="mt-anchor-label">${this.escapeHtml(label)}</span><span class="mt-anchor-val">${val == null ? '—' : val}${extra ? '<small>' + this.escapeHtml(extra) + '</small>' : ''}</span></div>`;
      const anchorsHtml = `<div class="mt-anchors">
        ${anchorCell('短期防守锚(前低)', a.shortDefensive, repName)}
        ${anchorCell('结构防守锚', a.structuralDefensive, '摆动低')}
        ${anchorCell('中期支撑', a.midSupport)}
        ${anchorCell('中期压力', a.midPressure)}
        ${anchorCell('进攻确认', a.offensiveConfirm ? '✓ 已站上MA5' : '✗ 未站上')}
      </div>`;
      const vol = f.volume || {};
      const volCls = vol.effective ? 'fu-vol-eff' : 'fu-vol-weak';
      const pos = f.position || {};
      const posRange = pos.finalText || (pos.finalRange ? pos.finalRange.join('–') + ' 成' : '—');
      const listHtml = (arr, cls) => (arr || []).map(s => `<li class="${cls || ''}">${this.escapeHtml(s)}</li>`).join('');
      const extNote = (f.external && f.external.note) || '';
      const extDisc = (f.external && f.external.disclaimer) || '';
      fusedHtml = `<div class="mt-fused">
        <div class="mt-fused-head">
          <span class="mt-block-title">🧩 大盘融合研判（技术 + 短线 + 外部）</span>
          <span class="mt-fusion-badge ${fusionCls}">${this.escapeHtml(f.fusionSignal)}</span>
          <span class="mt-state-badge ${stateCls}">${this.escapeHtml(f.state)}</span>
          <span class="mt-conf-badge ${confCls}">置信度 ${this.escapeHtml(f.confidence || '—')}</span>
          <span class="mt-reli-badge ${f.reliable ? 'ok' : 'warn'}">${f.reliable ? '信号可靠' : '可靠度下降'}</span>
        </div>
        ${anchorsHtml}
        <div class="mt-fused-row">
          <div class="mt-block"><div class="mt-block-title">量能辨析</div>
            <span class="mt-vol-badge ${volCls}">${this.escapeHtml(vol.nature || '—')}</span>
            <div class="mt-line">${this.escapeHtml(vol.detail || '')}</div>
          </div>
          <div class="mt-block"><div class="mt-block-title">外部变量</div>
            <span class="mt-ext-badge ${extCls}">${this.escapeHtml(extBias)}</span>
            <div class="mt-line">${this.escapeHtml(extNote)}</div>
            <div class="mt-line mt-muted">${this.escapeHtml(extDisc)}</div>
          </div>
          <div class="mt-block"><div class="mt-block-title">仓位区间（非确定值）</div>
            <div class="mt-pos-range ${pos.noAdd ? 'no-add' : ''}">${this.escapeHtml(posRange)}</div>
            <div class="mt-line mt-muted">上限 ${pos.cap != null ? pos.cap : '—'} 成${pos.noAdd ? ' · 风控否决禁止加仓' : ''}</div>
            <div class="mt-line mt-muted">中期中枢 ${this.escapeHtml(pos.midCenter || '—')} × 短线系数 ${this.escapeHtml(pos.shortCoef || '—')} × 外部系数 ${this.escapeHtml(pos.extCoef || '—')}</div>
          </div>
        </div>
        <div class="mt-block mt-bias-block"><div class="mt-block-title">操作倾向</div><div class="mt-line">${this.escapeHtml(f.bias || '—')}</div></div>
        <div class="mt-fused-cols">
          <div class="mt-block"><div class="mt-block-title">关键信号</div><ul class="mt-sig-list">${listHtml(f.signals)}</ul></div>
          <div class="mt-block mt-risk-block"><div class="mt-block-title">风险条件（按优先级）</div><ul class="mt-risk-list">${listHtml(f.risk, 'mt-risk-item')}</ul></div>
        </div>
        <div class="mt-block"><div class="mt-block-title">证据链（可解释）</div><ul class="mt-evi-list">${listHtml(f.evidenceChain)}</ul></div>
        <div class="mt-resonance">🔗 共振：${this.escapeHtml((f.resonance && f.resonance.indicator) || '—')}｜周期共振「${this.escapeHtml((f.resonance && f.resonance.cycle) || '—')}」｜跨指数「${this.escapeHtml((f.resonance && f.resonance.cross) || '—')}」</div>
      </div>`;
    }

    container.innerHTML = `<div class="mt-list">${cards}</div>${fusedHtml}`;
    if (note) {
      const fbHtml = data.fallback ? `<div class="mt-fallback-note">⚠️ ${this.escapeHtml(data.fallbackNote || '当前展示的是最近一个有效交易日的缓存数据')}</div>` : '';
      note.innerHTML = `<div class="mt-synthesis">${this.escapeHtml(data.synthesis || '')}</div>
        <div class="mt-src">数据源：腾讯行情 K 线（日/周/月/30分）· 收盘后融合推演 · 分析期 ${this.escapeHtml(data.date || '')} · 外部变量：宏观快讯语义研判（非精确实时报价）</div>${fbHtml}`;
    }
  },

  // 近一周涨跌前五高频板块提醒（红涨绿跌：红=上涨，绿=下跌）
  // 数据缓存到 this.lastSectorReminder，由 renderMarketOverview 同步渲染到
  // 涨幅/跌幅前5 卡片末尾的 .mo-tiles-reminder 槽位；本函数只负责拉取最新数据并就地更新槽位，
  // 不再用 insertAdjacentHTML('beforeend') 追加，避免 60s 定时整块 innerHTML 重渲染时卡片丢失/重复。
  async loadSectorRankReminder() {
    try {
      const resp = await fetch('/api/sector-rank-reminder');
      const data = await resp.json();
      if (!data || data.success === false) return;
      this.lastSectorReminder = data;
      this.updateSectorReminderDom();
    } catch (e) {
      console.error('loadSectorRankReminder error:', e);
    }
  },

  // 从缓存生成单个槽位（up/down）的提醒卡片 HTML
  buildReminderHtml(slot) {
    const d = this.lastSectorReminder;
    if (!d || d.success === false) return '';
    const s = slot === 'up' ? d.featuredUp : d.featuredDown;
    if (!s) return '';
    const dir = slot === 'up' ? 'up' : 'down';
    const label = slot === 'up' ? '7日涨幅最大' : '7日跌幅最大';
    const chg = s.weekChgPct == null ? '—' : (s.weekChgPct >= 0 ? '+' : '') + s.weekChgPct + '%';
    const badge = s.swLevel ? `<span class="mo-sw-level">${this.escapeHtml(s.swLevel)}</span>` : '';
    return `<div class="mo-tile ${dir}">
      <div class="mo-name">${label}</div>
      <div class="mo-price">${this.escapeHtml(s.name)}${badge}</div>
      <div class="mo-chg">${chg}</div>
    </div>`;
  },

  // 仅就地更新两个提醒槽位（replace，不追加），与 renderMarketOverview 的整块刷新解耦
  updateSectorReminderDom() {
    ['up', 'down'].forEach(slot => {
      const el = document.querySelector(`.mo-tiles-reminder[data-slot="${slot}"]`);
      if (el) el.innerHTML = this.buildReminderHtml(slot);
    });
  },

  // 首页·行业板块资金流向（主力净流入/流出前五 + 近5日最大）
  // 数据缓存到 this.lastCapitalFlow，由 renderMarketOverview 同步渲染进 #moCapitalFlow 容器；
  // 本函数只负责拉取最新数据并就地 replace 该容器，不再整块追加，杜绝 60s 定时刷新导致的丢失/重复。
  async loadSectorCapitalFlow() {
    if (this._scfLoading) return;
    this._scfLoading = true;
    try {
      const resp = await fetch('/api/sector-capital-flow');
      const data = await resp.json();
      if (!data) return;
      // 即使 success===false（数据源不可用）也缓存并渲染，展示友好空态而非整块空白
      this.lastCapitalFlow = data;
      // 20261124a：主力资金榜缓存就绪，刷新行业分析 tab 上榜染色
      this.refreshIndustryTabRank();
      this.updateCapitalFlowDom();
    } catch (e) {
      console.error('loadSectorCapitalFlow error:', e);
    } finally {
      this._scfLoading = false;
    }
  },

  // 由缓存生成行业资金流向卡片 HTML（与 renderMarketOverview 共用，避免重复拼接逻辑）
  buildCapitalFlowHtml(data) {
    if (!data) return '';
    // 数据源不可用（东财与同花顺备用源均失败）：渲染友好空态，避免整块空白
    if (data.ok === false) {
      const errMsg = data.error ? this.escapeHtml(data.error) : '未知错误';
      // [第3期 D1 返工] 后端现在会回 degraded/degradedReason；前端渲染灰字（此前 error 分支全靠通用文案）
      const degradeHint = data.degraded
        ? `<span class="mo-src" style="color:var(--text-tertiary);">ℹ️ ${this.escapeHtml(data.degradedReason || data.note || '数据降级')}</span>`
        : '';
      return `<div class="mo-row mo-capital-flow">
        <div class="mo-row-head"><span class="mo-flag">💰</span><span class="mo-row-name">行业板块资金流向</span><span class="mo-src mo-src-warn">数据源暂不可用</span>${degradeHint}</div>
        <div class="mo-tiles"><span class="mo-empty">⚠️ 资金流向获取失败：${errMsg}。已尝试东方财富与同花顺备用源仍不可用，请稍后刷新重试。</span></div>
      </div>`;
    }
    const fmtPct = (n) => (n === null || n === undefined || isNaN(n)) ? '—' : (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
    const fmtNet = (n) => {
      if (n === null || n === undefined || isNaN(n)) return '—';
      return (n >= 0 ? '+' : '') + Number(n).toFixed(2) + '亿';
    };
    const swBadge = (it) => it && it.swLevel ? `<span class="mo-sw-level">${this.escapeHtml(it.swLevel)}</span>` : '';
    const renderTile = (it, dirOverride, netLabel) => {
      if (!it) return '';
      const dir = dirOverride || (it.mainNet > 0 ? 'up' : (it.mainNet < 0 ? 'down' : 'flat'));
      const prefix = it.leaderKind === 'gainLead' ? '领涨' : '净流入最大';
      const sub = it.leader ? `${prefix}：${this.escapeHtml(it.leader)}` : `${netLabel || '主力净流'}：${fmtNet(it.mainNet)}`;
      return `<div class="mo-tile ${dir}">
        <div class="mo-name">${this.escapeHtml(it.name)}${swBadge(it)}</div>
        <div class="mo-price">${this.escapeHtml(sub)}</div>
        <div class="mo-chg">${fmtPct(it.changePct)}</div>
      </div>`;
    };
    const renderFiveDay = (it, label) => {
      if (!it || !it.name) {
        return `<div class="mo-tile flat">
          <div class="mo-name">${this.escapeHtml(label)}</div>
          <div class="mo-price">暂无数据</div>
          <div class="mo-chg">—</div>
        </div>`;
      }
      const dir = it.mainNet > 0 ? 'up' : (it.mainNet < 0 ? 'down' : 'flat');
      return `<div class="mo-tile ${dir}">
        <div class="mo-name">${this.escapeHtml(label)}</div>
        <div class="mo-price">${this.escapeHtml(it.name)}${swBadge(it)}</div>
        <div class="mo-chg">${fmtNet(it.mainNet)}</div>
      </div>`;
    };
    const renderRow = (items, label, fiveDay, cls, srcNote, netLabel) => {
      const body = (items && items.length)
        ? items.map(it => renderTile(it, null, netLabel)).join('')
        : '<span class="mo-empty">— 暂无数据 —</span>';
      const srcWarn = data.fallbackWarning ? `<span class="mo-src mo-src-warn" title="${this.escapeHtml(data.fallbackWarning)}">${this.escapeHtml(data.source)}</span>`
        : `<span class="mo-src">${this.escapeHtml(data.source)}</span>`;
      const noteText = srcNote || data.note;
      const note = noteText ? `<span class="mo-count" title="${this.escapeHtml(noteText)}">口径说明</span>` : '';
      // 20260924：资金流数据日期 + 收盘口径标注做成可见标签（不再只藏在来源 title 悬浮里），
      // 让用户一眼知道是上一交易日收盘数据、盘中不更新，消除「卡死」错觉。
      const dateTag = data.date
        ? `<span class="mo-src mo-src-date" title="资金流数据日期">截至 ${this.escapeHtml(data.date)}${data.fallbackWarning ? ' · 收盘口径' : ''}</span>`
        : '';
      return `<div class="mo-row mo-capital-flow ${cls}">
        <div class="mo-row-head"><span class="mo-flag">💰</span><span class="mo-row-name">${this.escapeHtml(label)}</span>${dateTag}${srcWarn}${note}</div>
        <div class="mo-tiles">${body}${renderFiveDay(fiveDay, cls === 'mo-capital-in' ? '近5日净流入最大' : '近5日净流出最大')}</div>
      </div>`;
    };
    // 20260909o：新增散户（小单）净流入/流出前五两行——与主力卡同模板，数据源同接口小单口径
    const RETAIL_NOTE = '散户净流入 = 小单净流入（单笔＜2万股或＜4万元的散户口径）';
    // [D2 返工] 结论卡数据自证头（行业资金）：channelUsed 取后端真实来源，不写死
    const cfMeta = data._meta ? `<div class="conclusion-meta" title="${this.escapeHtml(data._meta.source + ' · ' + data._meta.channelUsed + ' · ' + (data._meta.finality ? '已收盘定稿' : '盘中（未定稿）'))}">${this.escapeHtml(data._meta.source)} · ${this.escapeHtml(data._meta.channelUsed)} · ${this.escapeHtml(data._meta.finality ? '已收盘定稿' : '盘中（未定稿）')}</div>` : '';
    return renderRow(data.todayInflowTop5, '主力资金净流入前五（含暗盘）', data.fiveDayMaxInflow, 'mo-capital-in') +
      renderRow(data.todayOutflowTop5, '主力资金净流出前五（含暗盘）', data.fiveDayMaxOutflow, 'mo-capital-out') +
      (data.retailInflowTop5 ? renderRow(data.retailInflowTop5, '散户（小单）资金净流入前五', data.retailFiveDayMaxInflow, 'mo-capital-in', RETAIL_NOTE, '散户净流') : '') +
      (data.retailOutflowTop5 ? renderRow(data.retailOutflowTop5, '散户（小单）资金净流出前五', data.retailFiveDayMaxOutflow, 'mo-capital-out', RETAIL_NOTE, '散户净流') : '') +
      cfMeta;
  },

  // 仅就地更新资金流向容器（replace，不追加），消除整块刷新导致的卡片丢失/重复
  updateCapitalFlowDom() {
    const el = document.getElementById('moCapitalFlow');
    if (el && this.lastCapitalFlow) el.innerHTML = this.buildCapitalFlowHtml(this.lastCapitalFlow);
  },

  // 首页大盘/板块 AI 滚动解读
  async loadMarketAI(force) {
    const btn = document.getElementById('marketAIBtn');
    if (btn) btn.disabled = true;
    try {
      let result;
      if (force === 'ensure') {
        // 20261024l：按需确保——同一交易日（含周末沿用最近交易日）已有缓存则直接复用，不调 LLM；
        // 仅当该交易日还没解读过才生成。force:false 由后端「按 asOf 交易日缓存」判定。
        const resp = await fetch('/api/ai/market-overview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: this.lastMarketData || {}, force: false }),
        });
        result = await resp.json();
      } else if (force) {
        const resp = await fetch('/api/ai/market-overview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: this.lastMarketData || {}, force: true }),
        });
        result = await resp.json();
      } else {
        const resp = await fetch('/api/ai/market-overview');
        result = await resp.json();
      }
      if (!result || !result.success) {
        // [20261015c] 失败必须可见（诚实合规）：以前只有 NO_KEY 弹窗，API_ERROR（如模型免费额度
        // 耗尽 403）静默返回 → 用户点按钮毫无反应，误以为功能坏了。现在所有失败都给出明确原因。
        if (force) {
          if (result && result.error === 'NO_KEY') {
            alert(result.message || '请先在「⚙️ AI 设置」中配置 API Key');
          } else if (result && (result.error || result.message)) {
            alert('AI 解读生成失败：' + (result.message || result.error));
          } else {
            alert('AI 解读暂不可用：服务端未返回内容，请稍后重试');
          }
        }
        return;
      }
      this.renderMarketAITexts(result);
    } catch (e) {
      console.error('loadMarketAI error:', e);
      alert('AI 解读请求失败：' + (e && e.message ? e.message : '网络异常，请稍后重试'));
    } finally {
      if (btn) btn.disabled = false;
    }
  },

  renderMarketAITexts(result) {
    const map = { cn: 'cn', gainers: 'gainers', losers: 'losers' };
    this.lastMarketAITexts = this.lastMarketAITexts || {};
    Object.keys(map).forEach(key => {
      const text = result[key];
      if (!text) return;
      this.lastMarketAITexts[map[key]] = text;
      const el = document.querySelector(`.mo-ai-bar[data-ai-key="${map[key]}"] .mo-ai-text`);
      if (!el) return;
      const escaped = this.escapeHtml(text);
      el.textContent = text;
      el.title = text;
    });
  },

  renderMarketOverview(data) {
    // 四个分组各自占一行（国内股指 / 涨幅前5 / 跌幅前5 / 美国股指），组内横向排列
    const groups = [
      { key: 'cn', country: '中国指数', flag: '🇨🇳', cls: 'mo-cn', aiKey: 'cn', source: data.indexSource, isEm: data.indexIsEastmoney },
      { key: 'sectorsUp', country: '行业板块涨幅前5', flag: '📈', cls: 'mo-up', aiKey: 'gainers', source: data.panelSource || data.sectorSource, isEm: data.panelIsEastmoney != null ? data.panelIsEastmoney : data.sectorIsEastmoney, reminderSlot: 'up' },
      { key: 'sectorsDown', country: '行业板块跌幅前5', flag: '📉', cls: 'mo-down', aiKey: 'losers', source: data.panelSource || data.sectorSource, isEm: data.panelIsEastmoney != null ? data.panelIsEastmoney : data.sectorIsEastmoney, reminderSlot: 'down' },
      // 20261021a：美国指数行的来源标签单独取 usSource——该行末尾追加了「美债10年期收益率（日线）」，
      // 数据来自美国财政部而非腾讯行情，混在「腾讯行情」标签下就是虚假标注（诚实合规）。
      { key: 'us', country: '美国指数', flag: '🇺🇸', cls: 'mo-us', aiKey: null, source: data.usSource || data.indexSource, isEm: data.indexIsEastmoney },
    ];
    const fmt = (n) => (n === null || n === undefined || isNaN(n)) ? '--' : n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const fmtPct = (n) => (n === null || n === undefined || isNaN(n)) ? '--' : (n >= 0 ? '+' : '') + n.toFixed(2) + '%';

    const warnHtml = data.sectorWarning
      ? `<div class="mo-warn">⚠️ ${this.escapeHtml(data.sectorWarning)}</div>`
      : '';
    const noteHtml = data.sectorNote
      ? `<div class="mo-note">ℹ️ ${this.escapeHtml(data.sectorNote)}</div>`
      : '';
    // 单个 group 渲染为可复用的函数（items 由调用方构造，便于末尾追加「当日最多涨停/跌停板块」卡）
    const swBadge = (it) => it && it.swLevel ? `<span class="mo-sw-level">${this.escapeHtml(it.swLevel)}</span>` : '';
    const renderTile = (it) => {
      // 20261015l：当日最多涨停/跌停板块卡（追加在两组榜单末尾，涨红跌绿与其他卡一致）
      if (it.kind === 'limitUpTop' || it.kind === 'limitDownTop') {
        const isUp = it.kind === 'limitUpTop';
        const sub = it.leader ? `${isUp ? '封板最早' : '代表'}：${this.escapeHtml(it.leader)}` : '--';
        return `<div class="mo-tile ${isUp ? 'up' : 'down'}">
          <div class="mo-name">${this.escapeHtml(it.name || '')}<span class="mo-limit-tag">${isUp ? '涨停最多' : '跌停最多'}</span></div>
          <div class="mo-price">${sub}</div>
          <div class="mo-chg">${it.count} 家${isUp ? '涨停' : '跌停'}</div>
        </div>`;
      }
      const dir = (!it.unavailable && it.changePct > 0) ? 'up' : ((!it.unavailable && it.changePct < 0) ? 'down' : 'flat');
      // 20261021a：美债 10 年期收益率（日线）——收益率与点位是两种量纲，不能套 fmt()/fmtPct()：
      //   · 主值：5.15%（收益率百分数），不是「点位」
      //   · 变动：+6.0bp（基点，1bp = 0.01 个百分点，债券市场通用表达），不是「+1.18%」
      //   · 红涨绿跌沿用：收益率上行=红、下行=绿
      //   · 右上角「日线 · MM-DD」= 数据频率 + 截至日期，明示这不是实时报价，避免与道指/纳指误读
      if (it.kind === 'yield') {
        const bp = (it.changeBp === null || it.changeBp === undefined || isNaN(it.changeBp)) ? null : Number(it.changeBp);
        const yDir = bp == null ? 'flat' : (bp > 0 ? 'up' : (bp < 0 ? 'down' : 'flat'));
        const priceTxt = (it.price === null || it.price === undefined || isNaN(it.price)) ? '--' : Number(it.price).toFixed(2) + '%';
        const bpTxt = bp == null ? '--' : (bp >= 0 ? '+' : '') + bp.toFixed(1) + 'bp';
        const tip = [
          `截至 ${it.asOf || '--'}（日线，非实时行情）`,
          `来源：${it.sourceLabel || '美国财政部'}`,
          (it.prevClose != null) ? `前一交易日 ${Number(it.prevClose).toFixed(2)}%，变动 ${bpTxt}` : '',
          it.staleWarn ? `⚠ 该数据已 ${it.staleDays} 天未更新（周末/美国假日或源站延迟）` : '',
          it.linkUrl ? `点击打开 ${it.linkLabel || '东方财富行情页'}——该页是盘中实时报价，与本卡日线口径不同，数值可能不一致` : '',
        ].filter(Boolean).join('\n');
        const inner = `<div class="mo-name">${this.escapeHtml(it.name || '美债10年期')}<span class="mo-bond-tag">日线·${this.escapeHtml(it.dateLabel || '--')}</span></div>
          <div class="mo-price">${priceTxt}</div>
          <div class="mo-chg">${bpTxt}${it.staleWarn ? ' ⚠' : ''}</div>`;
        // 20261021b：整卡可点，跳东财「美国10年期国债收益率」行情页（用户 2026-10-21 要求）。
        // 用 <a> 而不是给 div 挂 click——浏览器原生行为（中键新窗口、复制链接、状态栏显示目标）都保留。
        if (it.linkUrl) {
          return `<a class="mo-tile bond mo-tile-link ${yDir}" href="${this.escapeHtml(it.linkUrl)}" target="_blank" rel="noopener noreferrer" title="${this.escapeHtml(tip)}">${inner}<span class="mo-link-mark">↗</span></a>`;
        }
        return `<div class="mo-tile bond ${yDir}" title="${this.escapeHtml(tip)}">${inner}</div>`;
      }
      // 20260924：数据中心报表不提供板块指数点位（price=0）→ 视为缺失回退显示领涨/涨跌家数，
      // 否则会渲染出 "0.00" 误导用户以为数据卡死。
      let priceTxt = (it.price && Number(it.price) !== 0) ? fmt(it.price) : '--';
      let subInfo = priceTxt;
      if (subInfo === '--') {
        if (it.leader) subInfo = `${it.leaderKind === 'gainLead' ? '领涨' : '净流入最大'}：${it.leader}`;
        else if (it.upCount != null && it.downCount != null) subInfo = `涨${it.upCount} / 跌${it.downCount}`;
      }
      return `<div class="mo-tile ${dir}">
        <div class="mo-name">${it.name || it.code}${swBadge(it)}</div>
        <div class="mo-price">${subInfo}</div>
        <div class="mo-chg">${fmtPct(it.changePct)}</div>
      </div>`;
    };
    const renderGroup = (g, items) => {
      const html = (items || []).map(renderTile).join('');
      const emptyMsg = (g.key === 'sectorsUp' && data.sectorUpCount === 0)
        ? '— 市场普跌，暂无上涨板块 —'
        : (g.key === 'sectorsDown' && data.sectorDownCount === 0)
          ? '— 市场普涨，暂无下跌板块 —'
          : '— 暂无数据 —';
      const body = html || `<span class="mo-empty">${emptyMsg}</span>`;
      const cachedText = (g.aiKey && this.lastMarketAITexts && this.lastMarketAITexts[g.aiKey]) ? this.lastMarketAITexts[g.aiKey] : '';
      const aiHint = cachedText || '点击右上角「✨ AI 解读」获取大盘/板块联网分析';
      const aiBar = g.aiKey ? `<div class="mo-ai-bar" data-ai-key="${g.aiKey}"><span class="mo-ai-text" title="${this.escapeHtml(aiHint)}">${this.escapeHtml(aiHint)}</span></div>` : '';
      const cntTag = (g.key === 'sectorsUp' || g.key === 'sectorsDown') && (data.sectorUpCount != null)
        ? `<span class="mo-count">涨${data.sectorUpCount} · 跌${data.sectorDownCount} · 平${data.sectorFlatCount}</span>`
        : '';
      // 20260924：数据中心（收盘口径）通道下，明确标注「截至 X · 收盘口径」，避免用户误以为盘中实时数据卡死。
      const dateTag = (g.key === 'sectorsUp' || g.key === 'sectorsDown') && data.sectorChannel === 'datacenter' && data.sectorDataDate
        ? `<span class="mo-src mo-src-date">截至 ${this.escapeHtml(data.sectorDataDate)} · 收盘口径</span>`
        : '';
      const srcTag = g.source ? `<span class="mo-src${g.isEm ? '' : ' mo-src-warn'}">${g.source}</span>${cntTag}${dateTag}` : '';
      // 提醒卡片槽位：由 renderMarketOverview 同步从缓存生成，整块刷新时不会丢失
      const reminderSlot = g.reminderSlot ? `<div class="mo-tiles-reminder" data-slot="${g.reminderSlot}">${this.buildReminderHtml(g.reminderSlot)}</div>` : '';
      return `${aiBar}<div class="mo-row ${g.cls}">
        <div class="mo-row-head"><span class="mo-flag">${g.flag}</span><span class="mo-row-name">${g.country}</span>${srcTag}</div>
        <div class="mo-tiles">${body}${reminderSlot}</div>
      </div>`;
    };
    // 中国指数 / 行业板块涨幅前5 / 行业板块跌幅前5 / 美国指数，各自占一行；
    // 近一周高频板块（7日涨幅/跌幅最大）由 buildReminderHtml 同步渲染进 .mo-tiles-reminder 槽位；
    // 当日最多涨停/跌停板块卡（20261015l）追加在涨幅/跌幅两组末尾（数据缺失时不渲染，不伪造）；
    // 行业资金流向由 buildCapitalFlowHtml 同步渲染进 #moCapitalFlow 容器（均来自缓存，整块刷新不再丢失）。
    // 20261015l：两组榜单末尾各追加一卡——涨幅组「当日最多涨停板块」、跌幅组「当日最多跌停板块」
    const upItems = (data.sectorsUp || []).slice();
    const topUp = data.topLimitUpBoard;
    if (topUp && topUp.name && topUp.count > 0) {
      upItems.push({ kind: 'limitUpTop', name: topUp.name, count: topUp.count, leader: topUp.leader || '' });
    }
    const downItems = (data.sectorsDown || []).slice();
    const topDown = data.topLimitDownBoard;
    if (topDown && topDown.name && topDown.count > 0) {
      downItems.push({ kind: 'limitDownTop', name: topDown.name, count: topDown.count, leader: topDown.leader || '' });
    }
    const cnHtml = renderGroup(groups.find(g => g.key === 'cn'), data.cn || []);
    const usHtml = renderGroup(groups.find(g => g.key === 'us'), data.us || []);
    const sectorsUpHtml = renderGroup(groups.find(g => g.key === 'sectorsUp'), upItems);
    const sectorsDownHtml = renderGroup(groups.find(g => g.key === 'sectorsDown'), downItems);
    const capitalFlowHtml = this.lastCapitalFlow ? this.buildCapitalFlowHtml(this.lastCapitalFlow) : '';
    const html = warnHtml + noteHtml + '<div class="mo-stack">' +
      cnHtml +
      sectorsUpHtml +
      sectorsDownHtml +
      `<div id="moCapitalFlow">${capitalFlowHtml}</div>` +
      usHtml +
      '</div>';
    document.getElementById('marketOverview').innerHTML = html;
  },

  // 评分计算追溯面板（issue7）
  toggleScoreTrace(kind) {
    const panel = document.getElementById('scoreTracePanel');
    if (!panel) return;

    // 高亮当前选中的评分卡
    ['techScoreCard', 'fundScoreCard', 'capitalScoreCard'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.classList.remove('active');
    });

    if (!panel.classList.contains('hidden') && panel.dataset.kind === kind) {
      panel.classList.add('hidden');
      return;
    }
    const activeCard = kind === 'tech' ? 'techScoreCard' : kind === 'fund' ? 'fundScoreCard' : 'capitalScoreCard';
    const activeEl = document.getElementById(activeCard);
    if (activeEl) activeEl.classList.add('active');

    panel.dataset.kind = kind;
    panel.innerHTML = this.buildScoreTrace(kind);
    panel.classList.remove('hidden');
    // 打开后自动滚动到面板可视区域，避免用户以为没反应
    setTimeout(() => panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 30);
  },

  buildScoreTrace(kind) {
    const t = this.scoreTraceData;
    if (!t) return '';
    if (kind === 'tech') {
      const td = t.technical || {};
      const s = td.signals || {};
      const sigRows = [
        ['趋势', s.trend], ['RSI', s.rsiSignal], ['MACD', s.macdSignal],
        ['KDJ', s.kdjSignal], ['布林带', s.bollPosition], ['成交量', `${s.volumeTrend}(${s.volumeRatio})`],
      ].map(([k, v]) => `<div class="st-row"><span>${k}</span><span>${v || '--'}</span></div>`).join('');
      return `
        <div class="st-head">🔍 技术面评分计算依据</div>
        <div class="st-note">技术面评分由以下 4 类信号综合打分得出（MA 趋势、RSI、MACD、KDJ，每类按其多空方向贡献 ±分数，累加为 <b>trendScore</b>，再映射为等级；布林带与成交量仅作展示、不参与计分）。其中 MACD 与 KDJ 各含两个<b>可叠加</b>子项（MACD：多头/空头 ±1 与金叉/死叉 ±1.5；KDJ：超买超卖 ±0.5 与 K-D 方向 ±0.5），故 trendScore 理论区间为 <b>−6.5 ~ +6.5</b>：</div>
        <div class="st-sub">当前 trendScore = <b>${td.trendScore ?? '--'}</b> → 等级：<b>${td.techScore}</b></div>
        <div class="st-grid">${sigRows}</div>
        <div class="st-rule">等级判定：trendScore ≥3 强烈看多；≥1.5 偏多；≤-3 强烈看空；≤-1.5 偏空；其余为中性。</div>`;
    }
    if (kind === 'fund') {
      const f = t.fundamental || {};
      const scores = f.scores || {};
      const dims = ['valuation', 'profitability', 'growth', 'health'];
      const dimRows = dims.map(k => {
        const d = scores[k];
        if (!d) return '';
        return `<div class="st-row"><span>${d.label}</span>
          <span><b>${d.score}</b> / ${d.max}（权重 ${Math.round(d.max / 100 * 100)}%）</span></div>`;
      }).join('');
      const m = f.metrics || {};
      const metricRows = [
        ['市盈率 PE(TTM)', m.pe], ['市净率 PB(MRQ)', m.pb], ['ROE(TTM)', m.roe],
        ['净利率(TTM)', m.netMargin], ['营收增速', m.revenueGrowth], ['股息率(TTM)', m.dividendYield],
      ].map(([k, v]) => `<div class="st-row"><span>${k}</span><span>${v ?? '--'}</span></div>`).join('');
      return `
        <div class="st-head">🔍 基本面评分计算依据</div>
        <div class="st-note">基本面评分 = 估值 + 盈利能力 + 成长性 + 财务健康 四项加权求和（满分 100），再映射为等级。各维度固定权重各 25 分，不随公司类型浮动。</div>
        <div class="st-sub">总分 = <b>${f.score ?? '--'}</b> → 等级：<b>${f.overall}</b>（${f.rating}）</div>
        <div class="st-grid">${dimRows}</div>
        <div class="st-rule">主要参考指标：</div>
        <div class="st-grid">${metricRows}</div>`;
    }
    // capital
    const c = t.capital;
    if (!c) {
      return `<div class="st-head">🔍 资金热度评分计算依据</div>
        <div class="st-note">资金量能数据尚未加载完成，请切换到「资金量能」Tab 加载数据后查看。</div>`;
    }
    const reasonRows = c.reasons.map(r => `<div class="st-row"><span>•</span><span>${r}</span></div>`).join('');
    const raw = c.raw || {};
    const mf5 = raw.moneyFlow?.['5d'];
    const mf20 = raw.moneyFlow?.['20d'];
    const ind = raw.indicators || {};
    const margin = raw.margin || {};
    // [第24条 20261206b] 主力展示与说明必须同口径：
    // 上表 8629-8630 已经会把 mainNet 打出来（第 23 条回补后可取值），
    // 旧说明却写「暂无替代、该口径不计分」→ 上表出数、下文说不可用，自相矛盾。
    // 覆盖区间按 mainNetMeta 动态实算，不写死日期。
    const mmeta = (raw.moneyFlow && raw.moneyFlow.mainNetMeta) || null;
    const covTxt = (mmeta && mmeta.available && mmeta.firstDate && mmeta.lastDate)
      ? `覆盖 ${mmeta.firstDate}~${mmeta.lastDate}，共 ${mmeta.days} 个交易日`
      : '当前无回补数据';
    const detailRows = [
      // [第45条 S2 20261211d] 先交代窗口末端，再给数字：今日未定稿时总和天然不含今日，必须先说清
      ['资金窗口截止', (raw.moneyFlow && raw.moneyFlow.asOf) ? `${raw.moneyFlow.asOf}（最近已定稿交易日）` : '--（未定稿）'],
      // [第22条 20261205d] 主力 f62 无源，原样显示 `--` 并注明原因（不把 undefined 打成一串数字，也不填空了事）；
      // 同时在下面单列「全单净额」作为当前可用口径，避免读的人以为「资金面什么都没测」。
      ['近5日主力净流', (mf5 && typeof mf5.mainNet === 'number') ? `${mf5.mainNet > 0 ? '+' : ''}${mf5.mainNet.toFixed(2)}亿` : '--（口径不可用）'],
      ['近20日主力净流', (mf20 && typeof mf20.mainNet === 'number') ? `${mf20.mainNet > 0 ? '+' : ''}${mf20.mainNet.toFixed(2)}亿` : '--（口径不可用）'],
      // [第27条 20261206d] 「近5日/近20日全单净额」两行已删：用户要求只保留主力净流向，
      // 两行在全单未满窗口时恒显「--（未满窗口）」，属截图里的空值噪音。
      ['OBV 趋势', ind.obvTrend || '--'],
      ['VR 信号', ind.vrSignal || '--'],
      ['MFI 信号', ind.mfiSignal || '--'],
      ['换手率', ind.turnover ? `${ind.turnover}%${ind.turnoverAvg > 0 ? '（月均' + ind.turnoverAvg + '%）' : ''}` : '--'],
      ['融资余额变化', margin.rzChange !== undefined ? `${margin.rzChange > 0 ? '+' : ''}${(margin.rzChange/1e8).toFixed(2)}亿` : '--'],
    ].map(([k, v]) => `<div class="st-row"><span>${k}</span><span>${v}</span></div>`).join('');
    return `
      <div class="st-head">🔍 资金热度评分计算依据</div>
      <div class="st-note">资金热度以 50 分为中性起点，综合量能（交易量，方向无关）、全单净额、量能指标（OBV/VR；MFI 仅作展示、不参与计分）、融资融券余额变化与换手率（相对月均）计算，满分 100。<br>主力净流入来自外部回补（${covTxt}），仅展示、不参与计分，故不显示 +/-15、±10 两项。</div>
      <div class="st-sub">得分 = <b>${c.score}</b> → 等级：<b>${c.grade}</b></div>
      <div class="st-grid">${reasonRows}</div>
      <div class="st-rule">主要参考数据：</div>
      <div class="st-grid">${detailRows}</div>`;
  },

  // ---- 左栏自选股列表（名称/代码 + 现价 + 涨跌幅标签 + 三态排序 + 拖拽排序 + 右键菜单） ----
  renderWatchlist() {
    const list = Storage.getWatchlist();
    document.getElementById('watchlistCount').textContent = list.length;
    const container = document.getElementById('watchlist');
    const sortArrow = (key) => {
      if (this.watchlistSortKey !== key) return '';
      return this.watchlistSortDir === 1 ? ' ↑' : ' ↓';
    };
    const header = `
      <div class="wl-head">
        <span data-key="name">名称/代码${sortArrow('name')}</span>
        <span data-key="price" style="text-align:right">现价${sortArrow('price')}</span>
        <span data-key="chg" style="text-align:center">涨跌幅${sortArrow('chg')}</span>
      </div>`;
    const chips = this.buildGroupChips();
    if (list.length === 0) {
      container.innerHTML = header + '<div class="wl-empty">暂无自选股，搜索后点击「☆ 自选」添加</div>';
    } else {
      const display = this.getDisplayWatchlist();
      container.innerHTML = chips + header + this.buildWatchlistRows(display);
    }
    // 列头排序高亮 + 升降箭头
    document.querySelectorAll('.wl-head span[data-key]').forEach(h => {
      h.classList.toggle('active', h.dataset.key === this.watchlistSortKey);
    });
    this.bindWatchlistEvents(container);
    this.bindGroupChips(container);
    this.updateWatchlistSelection();
    // 键盘导航高亮复位到当前选中股
    this.watchlistNavIndex = Math.max(0, this.getDisplayWatchlist().findIndex(s => s.symbol === this.currentSymbol));
    this.updateWatchlistNavHighlight();
  },

  // 分组筛选条（含分组时显示）
  buildGroupChips() {
    const groups = Storage.getGroups();
    if (!groups.length) return '';
    const chips = ['', ...groups].map(g => {
      const label = g === '' ? '全部' : this.escapeHtml(g);
      const active = (g === '' ? this.watchlistGroupFilter === 'all' : this.watchlistGroupFilter === g);
      return `<button class="wl-group-chip${active ? ' on' : ''}" data-group="${g === '' ? 'all' : this.escapeHtml(g)}">${label}</button>`;
    }).join('');
    return `<div class="wl-groups">${chips}</div>`;
  },

  bindGroupChips(container) {
    container.querySelectorAll('.wl-group-chip').forEach(chip => {
      chip.addEventListener('click', () => {
        this.watchlistGroupFilter = chip.dataset.group || 'all';
        this.renderWatchlist();
      });
    });
  },

  // 展示用列表：先按分组过滤，再按列排序（排序键为空时保持原始顺序）
  getDisplayWatchlist() {
    let list = Storage.getWatchlist().slice();
    if (this.watchlistGroupFilter && this.watchlistGroupFilter !== 'all') {
      list = list.filter(s => (s.group || '') === this.watchlistGroupFilter);
    }
    return this.sortWatchlist(list);
  },

  buildWatchlistRows(list) {
    const draggable = this.watchlistSortKey ? '' : 'draggable="true"';
    return list.map(s => {
      const q = this.watchlistQuotes[s.symbol];
      const price = q && q.price != null ? Number(q.price).toFixed(2) : '--';
      const dir = q ? (q.changePct > 0 ? 'up' : (q.changePct < 0 ? 'down' : 'flat')) : 'flat';
      const chg = q && q.changePct != null ? (q.changePct >= 0 ? '+' : '') + Number(q.changePct).toFixed(2) + '%' : '--';
      const groupTag = s.group ? `<span class="wl-tag" title="分组">${this.escapeHtml(s.group)}</span>` : '';
      return `<div class="wl-row" data-symbol="${this.escapeHtml(s.symbol)}" data-name="${this.escapeHtml(s.name)}" ${draggable}>
        <div><div class="wl-nm">${this.escapeHtml(s.name)}${groupTag}</div><div class="wl-cd">${this.escapeHtml(s.symbol)}</div></div>
        <div class="wl-price">${price}</div>
        <div class="wl-chg ${dir}${this.boldClass(q && q.changePct)}">${chg}</div>
        <div class="wl-remove" data-symbol="${this.escapeHtml(s.symbol)}">×</div>
      </div>`;
    }).join('');
  },

  bindWatchlistEvents(container) {
    container.querySelectorAll('.wl-head span[data-key]').forEach(h => {
      h.addEventListener('click', () => this.toggleWatchlistSort(h.dataset.key));
    });
    // 20261022i：行导航收敛为唯一入口 navigateToRow，由 click 和 pointerup 两条通道共同触发。
    // 根因：默认顺序下行带 draggable="true"，指针按下时只要有几像素移动，浏览器就判定为
    // HTML5 拖拽并**不再派发 click** → 用户必须点好几次才切得过去（触控板/手抖鼠标尤甚）。
    // pointerup 一定会触发，因此用它做兜底：位移 ≤ 6px 且间隔 < 900ms 才认为是一次单击。
    const navigateToRow = (row, idx) => {
      this._wlLastNavAt = Date.now();
      this._wlLastNavSymbol = row.dataset.symbol;
      this.watchlistNavIndex = idx;
      this.updateWatchlistNavHighlight();
      this.analyze(row.dataset.symbol, row.dataset.name);
    };
    // pointerup 先于 click 触发；若 pointerup 已为**同一只股票**导航过，紧随其后的 click 直接忽略。
    // 必须带 symbol 维度：否则"快速点 A 再点 B"会被误判成重复点击（20261022i）
    const navDeduped = (symbol) => this._wlLastNavSymbol === symbol && this._wlLastNavAt && Date.now() - this._wlLastNavAt < 600;
    container.querySelectorAll('.wl-row').forEach((row, idx) => {
      row.addEventListener('click', e => {
        if (e.target.classList.contains('wl-remove')) {
          e.stopPropagation();
          this.confirmRemoveWatchlist(row.dataset.symbol);
        } else if (!navDeduped(row.dataset.symbol)) {
          navigateToRow(row, idx);
        }
      });
      row.addEventListener('pointerdown', e => {
        if (e.target.classList.contains('wl-remove')) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;   // 只认左键
        this._wlPress = { symbol: row.dataset.symbol, x: e.clientX, y: e.clientY, t: Date.now() };
      });
      row.addEventListener('pointerup', e => {
        const p = this._wlPress;
        this._wlPress = null;
        if (!p || p.symbol !== row.dataset.symbol) return;
        if (e.target.classList.contains('wl-remove')) return;       // 停在 × 上不导航
        if (Date.now() - p.t > 900) return;                         // 长按不算单击
        // 位移阈值 6px：超过即视为拖拽排序意图，绝不导航
        if (Math.abs(e.clientX - p.x) > 6 || Math.abs(e.clientY - p.y) > 6) return;
        if (navDeduped(row.dataset.symbol)) return;
        navigateToRow(row, idx);
      });
      row.addEventListener('pointercancel', () => { this._wlPress = null; });
      row.addEventListener('contextmenu', e => this.openContextMenu(e, row.dataset.symbol, row.dataset.name));
      // 拖拽排序（仅在默认顺序下启用）
      if (row.getAttribute('draggable') === 'true') {
        row.addEventListener('dragstart', e => this.onWlDragStart(e, row.dataset.symbol));
        row.addEventListener('dragover', e => this.onWlDragOver(e));
        row.addEventListener('dragleave', e => this.onWlDragLeave(e));
        row.addEventListener('drop', e => this.onWlDrop(e, row.dataset.symbol));
        row.addEventListener('dragend', () => {
          this._dragSymbol = null;
          container.querySelectorAll('.wl-row').forEach(r => r.classList.remove('dragging', 'drag-over'));
        });
      }
    });
  },

  toggleWatchlistSort(key) {
    if (this.watchlistSortKey === key) {
      // 升 -> 降 -> 默认（取消排序）
      if (this.watchlistSortDir === 1) this.watchlistSortDir = -1;
      else { this.watchlistSortKey = null; this.watchlistSortDir = 1; }
    } else {
      this.watchlistSortKey = key;
      this.watchlistSortDir = 1;
    }
    this.renderWatchlist();
  },

  sortWatchlist(list) {
    const key = this.watchlistSortKey;
    if (!key) return list;
    const dir = this.watchlistSortDir;
    const val = (s) => {
      if (key === 'name') return s.name;
      const q = this.watchlistQuotes[s.symbol];
      if (!q) return -Infinity;
      if (key === 'price') return q.price ?? -Infinity;
      if (key === 'chg') return q.changePct ?? -Infinity;
      return 0;
    };
    return list.slice().sort((a, b) => {
      const va = val(a), vb = val(b);
      if (typeof va === 'string' && typeof vb === 'string') return va.localeCompare(vb) * dir;
      return (va - vb) * dir;
    });
  },

  updateWatchlistSelection() {
    document.querySelectorAll('.wl-row').forEach(r => {
      r.classList.toggle('selected', r.dataset.symbol === this.currentSymbol);
    });
  },

  updateWatchlistNavHighlight() {
    document.querySelectorAll('.wl-row').forEach((r, i) => {
      r.classList.toggle('nav-active', i === this.watchlistNavIndex);
    });
  },

  // ---- 拖拽排序 ----
  onWlDragStart(e, symbol) {
    this._dragSymbol = symbol;
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', symbol); } catch {}
    e.currentTarget.classList.add('dragging');
  },
  onWlDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const row = e.target.closest('.wl-row');
    if (row) row.classList.add('drag-over');
  },
  onWlDragLeave(e) {
    const row = e.target.closest('.wl-row');
    if (row) row.classList.remove('drag-over');
  },
  onWlDrop(e, targetSymbol) {
    e.preventDefault();
    const src = this._dragSymbol;
    const row = e.target.closest('.wl-row');
    if (row) row.classList.remove('drag-over');
    if (!src || src === targetSymbol) return;
    const list = Storage.getWatchlist().slice();
    const from = list.findIndex(s => s.symbol === src);
    const to = list.findIndex(s => s.symbol === targetSymbol);
    if (from >= 0 && to >= 0) {
      const [item] = list.splice(from, 1);
      list.splice(to, 0, item);
      Storage.setWatchlist(list);
      this.renderWatchlist();
      this.toast('顺序已更新', 'success');
    }
    this._dragSymbol = null;
  },

  // ---- 右键菜单 ----
  openContextMenu(e, symbol, name) {
    e.preventDefault();
    e.stopPropagation();
    const menu = document.getElementById('watchlistContextMenu');
    if (!menu) return;
    const groups = Storage.getGroups();
    const groupItems = ['', ...groups].map(g =>
      `<div class="ctx-item" data-act="group" data-group="${g === '' ? '' : this.escapeHtml(g)}">${g === '' ? '未分组' : this.escapeHtml(g)}</div>`
    ).join('');
    menu.innerHTML = `
      <div class="ctx-item" data-act="view">查看详情</div>
      <div class="ctx-item" data-act="pin">置顶</div>
      <div class="ctx-sep"></div>
      <div class="ctx-label">移动到分组</div>
      ${groupItems}
      <div class="ctx-item" data-act="newgroup">＋ 新建分组…</div>
      <div class="ctx-sep"></div>
      <div class="ctx-item danger" data-act="remove">移除自选</div>`;
    menu.dataset.symbol = symbol;
    menu.dataset.name = name || '';
    menu.classList.remove('hidden');
    // 视口边界校正
    const rect = menu.getBoundingClientRect();
    let x = e.clientX, y = e.clientY;
    if (x + rect.width > window.innerWidth - 8) x = window.innerWidth - rect.width - 8;
    if (y + rect.height > window.innerHeight - 8) y = window.innerHeight - rect.height - 8;
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
  },
  closeContextMenu() {
    const menu = document.getElementById('watchlistContextMenu');
    if (menu) menu.classList.add('hidden');
  },
  handleContextAction(act, group) {
    const menu = document.getElementById('watchlistContextMenu');
    const symbol = menu.dataset.symbol;
    const name = menu.dataset.name;
    this.closeContextMenu();
    if (!symbol) return;
    if (act === 'view') this.analyze(symbol, name);
    else if (act === 'pin') { Storage.pinToTop(symbol); this.renderWatchlist(); this.toast('已置顶', 'success'); }
    else if (act === 'group' || group !== undefined) {
      Storage.moveToGroup(symbol, group === undefined ? '' : group);
      this.renderWatchlist();
      this.toast(group ? `已移入「${group}」` : '已移出分组', 'success');
    }
    else if (act === 'newgroup') this.promptNewGroup(symbol);
    else if (act === 'remove') this.confirmRemoveWatchlist(symbol);
  },
  promptNewGroup(symbol) {
    const name = window.prompt('输入新分组名称（如：核心仓 / 观察池）');
    if (name === null) return;
    const g = String(name).trim();
    if (!g) return;
    Storage.moveToGroup(symbol, g);
    this.watchlistGroupFilter = g;
    this.renderWatchlist();
    this.toast(`已加入分组「${g}」`, 'success');
  },
  confirmRemoveWatchlist(symbol) {
    this.showConfirm('移除自选股', `确定将「${symbol}」从自选股移除吗？`, () => {
      Storage.removeFromWatchlist(symbol);
      delete this.watchlistQuotes[symbol];
      this.renderWatchlist();
      this.updateWatchlistButton();
      this.toast('已从自选股移除', 'success');
    });
  },

  // 单只股票拉取：失败重试（指数退避）+ 错误日志，让用户能在浏览器 console 看到失败原因
  async fetchOneWatchlistQuote(symbol, attempt = 1) {
    const url = `/api/quote/${encodeURIComponent(symbol)}`;
    try {
      const resp = await fetch(url, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const text = await resp.text();
      let q;
      try { q = JSON.parse(text); } catch (parseErr) { throw new Error(`JSON.parse 失败: ${parseErr.message}; 前 80 字节: ${text.slice(0, 80)}`); }
      if (!q || q.price == null) throw new Error(`响应缺少 price 字段`);
      return q;
    } catch (e) {
      if (attempt < 3) {
        // 指数退避：第2次 400ms、第3次 800ms
        await new Promise(r => setTimeout(r, 200 * Math.pow(2, attempt - 1)));
        return this.fetchOneWatchlistQuote(symbol, attempt + 1);
      }
      console.warn(`[自选股行情] ${symbol} 拉取失败（已重试 ${attempt - 1} 次）: ${e.message}`);
      return null;
    }
  },

  async loadWatchlistQuotes() {
    const list = Storage.getWatchlist();
    if (!list.length) return;
    const results = await Promise.all(list.map(async s => {
      const q = await this.fetchOneWatchlistQuote(s.symbol);
      if (q) this.watchlistQuotes[s.symbol] = q;
      else delete this.watchlistQuotes[s.symbol];
    }));
    this.renderWatchlist();
    // 给前端一个完成信号（供调试 / 第三方调用）
    document.dispatchEvent(new CustomEvent('watchlist-quotes-loaded'));
  },

  // 定时刷新自选股行情（每 60s 一次，不重渲染整个列表，只更新价格/涨跌幅单元）
  startWatchlistQuoteRefresh() {
    if (this._wlQuoteTimer) return;
    this._wlQuoteTimer = setInterval(async () => {
      if (document.hidden) return; // [4-2 生命周期守卫] 后台 tab 不刷新（切页/切股后定时器仍在但静默）
      const list = Storage.getWatchlist();
      if (!list.length) return;
      // 静默刷新（不 console.warn，仅失败时不写入）；单只失败被吞，watchlistQuotes 不变
      await Promise.all(list.map(async s => {
        try {
          const resp = await fetch(`/api/quote/${encodeURIComponent(s.symbol)}`, { cache: 'no-store' });
          if (resp.ok) {
            const q = await resp.json();
            if (q && q.price != null) this.watchlistQuotes[s.symbol] = q;
          }
        } catch {}
      }));
      // 20261022i：这里原来直接调 renderWatchlist() 整体 innerHTML 重建（与上一行注释矛盾）——
      // 每 60 秒把整个列表 DOM 推倒重来，会重置滚动位置与悬浮态，还可能吃掉"按下时有、抬起时没了"
      // 的那一次点击。改为只 patch 价格/涨跌幅单元格；只有在按列排序时（价格变化会改变顺序）才整体重排。
      this.patchWatchlistPrices();
    }, 60000);
  },

  // 只更新已渲染行的价格/涨跌幅，不动 DOM 结构与顺序（20261022i）
  patchWatchlistPrices() {
    if (this.watchlistSortKey) { this.renderWatchlist(); return; }  // 排序态：价格变化会改变行序，必须重排
    const container = document.getElementById('watchlist');
    if (!container) return;
    container.querySelectorAll('.wl-row').forEach(row => {
      const q = this.watchlistQuotes[row.dataset.symbol];
      if (!q) return;
      const priceEl = row.querySelector('.wl-price');
      if (priceEl && q.price != null) priceEl.textContent = Number(q.price).toFixed(2);
      const chgEl = row.querySelector('.wl-chg');
      if (chgEl) {
        const dir = q.changePct > 0 ? 'up' : (q.changePct < 0 ? 'down' : 'flat');
        chgEl.className = `wl-chg ${dir}${this.boldClass(q.changePct)}`;
        chgEl.textContent = q.changePct != null
          ? (q.changePct >= 0 ? '+' : '') + Number(q.changePct).toFixed(2) + '%'
          : '--';
      }
    });
  },

  // ---- 详情页「当前个股」实时刷新（每 60s，与左侧自选股同源 / 同频）----
  // 目的：详情页头部价格、关键指标网格、资金量能·量价卡此前只在打开该股时取一次（快照），
  // 而左侧自选股每 60s 刷新 → 时间越久两边越不一致（同一只股两个价）。此定时器把详情页
  // 拉回实时口径：仅刷新「行情派生」展示；技术面/基本面等属分析快照，不在本定时器内刷新。
  startCurrentQuoteRefresh() {
    if (this._curQuoteTimer) return;
    this._curQuoteTimer = setInterval(() => {
      if (document.hidden) return; // [4-2 生命周期守卫] 后台 tab 不刷新（refreshCurrentQuoteTick 内部已有 dash/currentSymbol 守卫，此处再加一层）
      this.refreshCurrentQuoteTick();
    }, 60000);
  },

  refreshCurrentQuoteTick() {
    if (document.hidden) return;                              // 后台标签页不刷新
    if (!this.currentSymbol || !this.currentData) return;     // 未选股（首页）不刷新
    const dash = document.getElementById('dashboard');
    if (!dash || dash.classList.contains('hidden')) return;   // 详情页不可见（回到首页）时不刷新
    this.refreshCurrentQuote();
  },

  async refreshCurrentQuote() {
    const symbol = this.currentSymbol;
    if (!symbol || !this.currentData || this.currentData.symbol !== symbol) return;   // 仅对当前个股的快照做刷新
    try {
      const resp = await fetch(`/api/quote/${encodeURIComponent(symbol)}`, { cache: 'no-store' });
      if (!resp.ok) return;
      const q = await resp.json();
      if (!q || q.price == null) return;
      if (symbol !== this.currentSymbol || this.currentData.symbol !== symbol) return;   // 期间已切股：丢弃本次结果，避免串股

      // 把最新行情合并进当前分析快照的 quote：覆盖行情字段（价格/涨跌/高低/换手/量额/PE/PB…），
      // 保留分析期其余字段（reportDate/reportPeriod/roeTtm 等），保证格网与头部同步、无新差异。
      const prevQuote = this.currentData.quote || {};
      const merged = Object.assign({}, prevQuote, q);
      if (q.fundamentals) {
        merged.fundamentals = Object.assign({}, prevQuote.fundamentals || {}, q.fundamentals);
      }
      this.currentData = Object.assign({}, this.currentData, { quote: merged });

      this.applyLiveQuote(merged, this.currentData.market);
      try { this.renderKeyMetrics(this.currentData); } catch (e) { console.error('[实时刷新] 关键指标渲染失败:', e); }

      // 资金量能·量价卡（量价信号/今日涨跌/今日量比…）静默刷新（仅在该股资金数据已加载时）
      if (this.capitalDataLoaded && this.capitalLoadedSymbol === symbol) {
        this.refreshCapitalFlowSilent();
      }

      // 20261017h：分时视图跟随 60s 刷新重绘——盘中分时是逐分钟增长的，静态画面会误导。
      // （K 线主图本身仍不刷新，属既有 S11 缺陷：分析快照不重算，仅分时视图走增量重绘。）
      if (this.currentPeriod === 'minute' && symbol === this.currentSymbol) {
        this.minuteData = null;                 // 丢弃缓存，强制取最新分时
        await this.renderMinute({ silent: true });
      }
    } catch (e) {
      // 静默失败：保留上一次数值，不打扰用户
    }
  },

  // 静默刷新资金量能「量价卡」：只更新文本卡片（量价信号 / 今日涨跌 / 今日量比 / 20日… / 量能热度）
  // 与资金热度评分；不重建 ECharts 图表，避免每 60s 一次全量重绘造成闪烁。
  async refreshCapitalFlowSilent() {
    const symbol = this.currentSymbol;
    if (!symbol) return;
    try {
      const name = this.currentData?.name || '';
      const resp = await fetch(`/api/capital-flow/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name)}`, { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      if (!data || data.error) return;
      if (symbol !== this.currentSymbol) return;
      this.capitalData = data;
      // 20261024i：量价关系已合并进「量能分析」卡（renderVolumeEngine 内一并刷新），不再单独渲染
      try { this.renderCapitalScore(data); } catch (e) { console.error('[实时刷新] 资金评分渲染失败:', e); }
      try { this.renderVolumeEngine(data); } catch (e) { console.error('[实时刷新] 量能引擎渲染失败:', e); }
    } catch (e) { /* 静默：保留上一次数值 */ }
  },

  // 涨跌幅绝对值 ≥10% 时返回加粗类（如涨停/跌停），其余为空
  boldClass(pct) {
    return (pct != null && !isNaN(pct) && Math.abs(pct) >= 10) ? ' chg-strong' : '';
  },

  // ---- 顶栏大盘行情状态栏 ----
  loadTopbarIndices() {
    const container = document.getElementById('marketTopbarIndices');
    if (!container) return;
    fetch('/api/market-overview', { cache: 'no-store' })
      .then(r => r.json())
      .then(data => {
        if (data && data.topbar) this.renderTopbarIndices(data.topbar);
        else container.innerHTML = '<span class="tb-loading">大盘行情暂不可用</span>';
      })
      .catch(() => { container.innerHTML = '<span class="tb-loading">大盘行情暂不可用</span>'; });
  },

  // ---- 顶栏数据通道指示灯（第12条 S1：只读探针，三态文案分开） ----
  initChannelHealth() {
    const dot = document.getElementById('channelHealthDot');
    if (!dot) return;
    dot.addEventListener('click', () => this.toggleChannelHealthPanel());
    this.loadChannelHealth();
    clearInterval(this._channelHealthTimer);
    this._channelHealthTimer = setInterval(() => {
      if (document.hidden) return; // [4-2 生命周期守卫] 后台 tab 不刷新
      this.loadChannelHealth();
    }, 60000);
  },

  channelHealthText(ch) {
    if (!ch) return '探针不可达';
    if (ch.level === 'green' && ch.reason === 'ok') return '正常（探针直连，不经缓存）';
    if (ch.reason === 'pending') return '待首轮探测';
    if (ch.reason === 'unreachable' || ch.level === 'red') return '探针不可达';
    return '探针通但业务取数失败';
  },

  loadChannelHealth() {
    const dot = document.getElementById('channelHealthDot');
    const panel = document.getElementById('channelHealthPanel');
    if (!dot) return;
    fetch('/api/health', { cache: 'no-store' })
      .then(r => r.json())
      .then(data => {
        const chs = Array.isArray(data && data.dataChannels) ? data.dataChannels : [];
        if (!chs.length) return;
        this._channelHealth = chs;
        const level = chs.some(c => c.level === 'red') ? 'red' : (chs.some(c => c.level === 'yellow') ? 'yellow' : 'green');
        dot.className = 'channel-dot ' + level;
        // 全局横幅：演练 / 异常两种文案严格区分（第12条 S4）
        const banner = document.getElementById('channelBanner');
        const drillActive = !!(data && data.channelDrill && data.channelDrill.active);
        if (banner) {
          if (drillActive) {
            banner.className = 'channel-banner drill';
            banner.textContent = '数据通道演练中：演练请求走备用源，不代表真实故障（5 分钟后自动结束）';
          } else if (level === 'red') {
            banner.className = 'channel-banner alert';
            banner.textContent = '数据通道异常：上游通道不可达，系统正在自动绕行（详见顶栏指示灯）';
          } else {
            banner.className = 'channel-banner hidden';
            banner.textContent = '';
          }
        }
        const bad = chs.filter(c => c.level !== 'green');
        dot.title = '数据通道：' + (bad.length
          ? bad.map(c => `${c.label} ${this.channelHealthText(c)}`).join('；')
          : '正常（探针直连，不经缓存）');
        if (panel && !panel.classList.contains('hidden')) this.renderChannelHealthPanel(chs);
      })
      .catch(() => {
        dot.className = 'channel-dot yellow';
        dot.title = '数据通道状态暂不可用';
      });
  },

  renderChannelHealthPanel(chs) {
    const panel = document.getElementById('channelHealthPanel');
    if (!panel) return;
    panel.innerHTML = '<div class="chp-title">数据通道（探针只读，不经业务缓存）</div>' +
      chs.map(c => {
        const lvl = c.level === 'green' ? 'green' : (c.level === 'red' ? 'red' : 'yellow');
        const when = c.lastOkAt ? new Date(c.lastOkAt).toLocaleTimeString('zh-CN', { hour12: false }) : '--';
        const ms = (c.lastMs == null) ? '--' : `${c.lastMs}ms`;
        return `<div class="chp-row"><span class="chp-dot ${lvl}">●</span>` +
          `<span class="chp-name">${this.escapeHtml(c.label || c.key)}</span>` +
          `<span class="chp-state ${lvl}">${this.escapeHtml(this.channelHealthText(c))}</span>` +
          `<span class="chp-meta">${when} · ${ms} · 连败 ${c.consecutiveFail || 0}</span></div>`;
      }).join('');
  },

  toggleChannelHealthPanel() {
    const panel = document.getElementById('channelHealthPanel');
    if (!panel) return;
    const show = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !show);
    if (show && this._channelHealth) this.renderChannelHealthPanel(this._channelHealth);
  },

  renderTopbarIndices(indices) {
    const container = document.getElementById('marketTopbarIndices');
    if (!container) return;
    if (!indices || !indices.length) { container.innerHTML = '<span class="tb-loading">暂无大盘行情</span>'; return; }
    if (!this._topbarPrev) this._topbarPrev = {};
    container.innerHTML = indices.map(i => {
      if (i.unavailable) {
        this._topbarPrev[i.code] = null;
        return `<span class="tb-index" data-code="${this.escapeHtml(i.code)}" title="数据暂不可用"><span class="tb-name">${this.escapeHtml(i.name)}</span><span class="tb-price">--</span><span class="tb-chg flat">--</span></span>`;
      }
      const pct = (i.changePct ?? 0);
      const price = (i.price ?? 0);
      const dir = pct > 0 ? 'up' : (pct < 0 ? 'down' : 'flat');
      const chg = (pct >= 0 ? '+' : '') + pct.toFixed(2) + '%';
      // 仅数字位闪动：与上次相比价格/涨跌幅变化的才加 num-flash，避免整行重绘闪烁
      const prev = this._topbarPrev[i.code];
      const priceFlash = prev && prev.price !== price ? ' num-flash' : '';
      const chgFlash = prev && prev.pct !== pct ? ' num-flash' : '';
      this._topbarPrev[i.code] = { price, pct };
      return `<span class="tb-index" data-code="${this.escapeHtml(i.code)}" title="${this.escapeHtml(i.name)}">
        <span class="tb-name">${this.escapeHtml(i.name)}</span>
        <span class="tb-price${priceFlash}">${price.toFixed(2)}</span>
        <span class="tb-chg ${dir}${this.boldClass(pct)}${chgFlash}">${chg}</span>
      </span>`;
    }).join('');
  },

  fmtMarketCap(v) {
    if (v === null || v === undefined || isNaN(v)) return '--';
    if (v >= 10000) return (v / 10000).toFixed(2) + '万亿';
    return Storage.formatNumber(v) + '亿';
  },

  // ---- 中栏图表：周期初始化（日K/周K/月K/60分钟） ----
  renderDashboardCharts(data) {
    this.currentPeriod = 'daily';
    document.querySelectorAll('.period-btn').forEach(b => b.classList.toggle('active', b.dataset.period === 'daily'));
    this._syncRangeControls('daily');
  },

  // ---- 中栏图表：周期切换（分时/日K/周K/月K/60分钟） ----
  // 「时间范围」只对日/周/月K 有意义；分时与 60 分钟无此概念 → 隐藏范围按钮
  _syncRangeControls(period) {
    const el = document.getElementById('rangeControls');
    if (el) el.style.display = (period === 'minute' || period === '60m') ? 'none' : '';
  },

  async switchPeriod(period) {
    if (!this.currentSymbol) return;
    document.querySelectorAll('.period-btn').forEach(b => b.classList.toggle('active', b.dataset.period === period));
    this._syncRangeControls(period);
    if (period === 'minute') {
      this.currentPeriod = period;
      await this.renderMinute();
      return;
    }
    if (period === '60m') {
      this.currentPeriod = period;
      await this.render60m();
      return;
    }
    this.currentPeriod = period;
    this.renderMainChart(period);
  },

  // 分时走势（20261017h）：与量能引擎同源的腾讯分时数据 + 均价线 + 分钟量柱
  // opts.silent = 静默模式（60s 实时刷新用）：失败仅留痕，不弹提示、不切回日K，避免打断阅读
  async renderMinute(opts = {}) {
    const silent = !!(opts && opts.silent);
    const symbol = this.currentSymbol;
    try {
      if (!this.minuteData || this.minuteData.symbol !== symbol) {
        const resp = await fetch(`/api/minute/${encodeURIComponent(symbol)}`, { cache: 'no-store' });
        const data = await resp.json();
        if (data && data.success && Array.isArray(data.minutes) && data.minutes.length) {
          this.minuteData = { symbol, minutes: data.minutes, prevClose: data.prevClose, minuteDate: data.minuteDate || null };
        } else {
          if (silent) { console.warn('[实时刷新] 分时数据暂不可用，保留上次画面'); return; }
          this.toast('分时数据暂不可用，已切回日K', 'info');
          this.fallbackToDaily();
          return;
        }
      }
      Charts.minute('candlestickChart', this.minuteData);
    } catch (e) {
      if (silent) { console.warn('[实时刷新] 分时重绘失败:', e && e.message); return; }
      this.toast('分时数据加载失败，已切回日K', 'error');
      this.fallbackToDaily();
    }
  },

  // 60分钟周期：东财 klt=60，第一根收盘价与实时价同口径（不复权）
  async render60m() {
    const symbol = this.currentSymbol;
    try {
      if (!this.history60m || !this.history60m.length) {
        const resp = await fetch(`/api/history60/${encodeURIComponent(symbol)}`, { cache: 'no-store' });
        const data = await resp.json();
        if (data && data.success && data.history && data.history.length) {
          this.history60m = data.history;
          this.technical60m = data.technical || null;
        } else {
          this.toast('60分钟数据暂不可用，已切回日K', 'info');
          this.fallbackToDaily();
          return;
        }
      }
      Charts.candlestick('candlestickChart', this.history60m, this.technical60m);
    } catch (e) {
      this.toast('60分钟数据加载失败，已切回日K', 'error');
      this.fallbackToDaily();
    }
  },

  renderMainChart(period) {
    const history = this.dailyHistory || [];
    if (!history.length) return;
    if (period === 'daily') {
      Charts.candlestick('candlestickChart', history, this.dailyTechnical);
    } else if (period === 'weekly' || period === 'monthly') {
      const resampled = this.resampleHistory(history, period);
      if (resampled.length) Charts.candlestick('candlestickChart', resampled, { series: this.computeMA(resampled) });
    }
  },

  fallbackToDaily() {
    this.currentPeriod = 'daily';
    document.querySelectorAll('.period-btn').forEach(b => b.classList.toggle('active', b.dataset.period === 'daily'));
    this._syncRangeControls('daily');
    this.renderMainChart('daily');
  },

  // ---- 周/月K 重采样（日K聚合） ----
  resampleHistory(history, period) {
    const buckets = new Map();
    history.forEach(d => {
      const key = period === 'weekly' ? this.isoWeekKey(d.date) : (d.date ? d.date.slice(0, 7) : 'unknown');
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(d);
    });
    const out = [];
    buckets.forEach((bars) => {
      bars.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
      const first = bars[0], last = bars[bars.length - 1];
      out.push({
        date: last.date,
        open: first.open,
        close: last.close,
        high: Math.max(...bars.map(b => b.high)),
        low: Math.min(...bars.map(b => b.low)),
        volume: bars.reduce((s, b) => s + (b.volume || 0), 0),
        amount: bars.reduce((s, b) => s + (b.amount || 0), 0),
        turnover: last.turnover || 0,
      });
    });
    return out;
  },

  isoWeekKey(dateStr) {
    const d = new Date(dateStr + 'T00:00:00');
    if (isNaN(d)) return dateStr;
    const day = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - day + 3);
    const week1 = new Date(d.getFullYear(), 0, 4);
    const week = Math.round(((d - week1) / 86400000 - 3 + (week1.getDay() + 6) % 7) / 7);
    return d.getFullYear() + '-W' + String(week).padStart(2, '0');
  },

  computeMA(history) {
    const closes = history.map(d => d.close);
    const ma = (n) => closes.map((_, i) => {
      if (i < n - 1) return null;
      let sum = 0;
      for (let j = i - n + 1; j <= i; j++) sum += closes[j];
      return +(sum / n).toFixed(2);
    });
    return { ma5: ma(5), ma10: ma(10), ma20: ma(20), ma60: ma(60) };
  },

  // ---- History ----
  renderHistory() {
    const list = Storage.getHistory();
    const container = document.getElementById('historyList');

    if (list.length === 0) {
      container.innerHTML = '<p style="color:var(--text-on-dark-secondary);font-size:12px;padding:8px 0;">暂无搜索历史</p>';
      return;
    }

    container.innerHTML = list.map(s => `
      <div class="history-item" data-symbol="${s.symbol}" data-name="${s.name}">
        <span class="h-name">${s.name}</span>
        <span class="h-time">${Storage.formatTime(s.time)}</span>
      </div>
    `).join('');

    container.querySelectorAll('.history-item').forEach(el => {
      el.addEventListener('click', () => {
        this.analyze(el.dataset.symbol, el.dataset.name);
      });
    });
  },

  // ---- Export ----
  exportHTML() {
    if (!this.currentData) return;
    Exporter.toHTML(this.currentData);
    this.toast('HTML报告已导出');
  },

  exportJSON() {
    if (!this.currentData) return;
    Exporter.toJSON(this.currentData);
    this.toast('JSON数据已导出');
  },

  // ---- Loading & Toast ----
  // 非阻塞加载指示：顶部进度条 + 加载胶囊文字，绝不使用全屏遮罩拦截交互。
  // 这样在切换个股 / 搜索 / 加载分析时，用户仍可点击自选股、切 tab、滚动页面。
  // 20261022i：此前 text 参数被完全丢弃，只剩一条 3px 进度条；切股冷缓存要 2~4 秒，
  // 期间屏幕仍是上一只股票的内容，用户以为"没点上"而反复点击 → 每次都重新发起请求，
  // 反而把等待时间不断重置。现在把 text 显示为胶囊，点击后立刻有可见反馈。
  showLoading(text = '正在获取数据...') {
    const bar = document.getElementById('topProgressBar');
    if (bar) {
      bar.classList.remove('hidden', 'done');
      // 强制回流，使 width 过渡从 0 重新触发
      void bar.offsetWidth;
      bar.classList.add('active');
    }
    const pill = document.getElementById('loadingPill');
    if (pill) {
      pill.textContent = text || '正在获取数据...';
      pill.classList.remove('hidden');
      // 强制回流，让 .on 的淡入过渡每次都重新播放
      void pill.offsetWidth;
      pill.classList.add('on');
    }
  },

  hideLoading() {
    const bar = document.getElementById('topProgressBar');
    const pill = document.getElementById('loadingPill');
    if (pill) {
      pill.classList.remove('on');
      // 等淡出过渡结束再挂 hidden，避免文字"啪"地消失
      setTimeout(() => { if (!pill.classList.contains('on')) pill.classList.add('hidden'); }, 200);
    }
    if (!bar) return;
    bar.classList.add('done');
    setTimeout(() => {
      bar.classList.remove('active');
      bar.classList.add('hidden');
    }, 320);
  },

  // ---- 二次确认弹窗 ----
  showConfirm(title, message, onConfirm) {
    const dlg = document.getElementById('confirmDialog');
    if (!dlg) { if (typeof onConfirm === 'function') onConfirm(); return; }
    const t = document.getElementById('confirmTitle');
    const m = document.getElementById('confirmMessage');
    if (t) t.textContent = title || '确认操作';
    if (m) m.textContent = message || '';
    this._confirmCb = typeof onConfirm === 'function' ? onConfirm : null;
    dlg.classList.remove('hidden');
  },
  closeConfirm() {
    const dlg = document.getElementById('confirmDialog');
    if (dlg) dlg.classList.add('hidden');
    this._confirmCb = null;
  },
  confirmOk() {
    const cb = this._confirmCb;
    this.closeConfirm();
    if (typeof cb === 'function') cb();
  },

  // ---- 快捷键提示层 ----
  toggleKeyboardHelp(force) {
    const hint = document.getElementById('keyboardHelp');
    if (!hint) return;
    const show = typeof force === 'boolean' ? force : hint.classList.contains('hidden');
    hint.classList.toggle('hidden', !show);
  },

  // ---- 错误占位横幅（断网 / 接口异常，保留已展示数据，提供重试） ----
  showErrorBanner(message, retryFn) {
    const banner = document.getElementById('errorBanner');
    if (!banner) return;
    const msgEl = document.getElementById('errorBannerMsg');
    const btn = document.getElementById('errorBannerRetry');
    if (msgEl) msgEl.textContent = message || '数据加载失败';
    this._errorRetry = retryFn || null;
    if (btn) btn.style.display = retryFn ? '' : 'none';
    banner.classList.remove('hidden');
  },
  hideErrorBanner() {
    const banner = document.getElementById('errorBanner');
    if (banner) banner.classList.add('hidden');
  },
  retryBanner() {
    const fn = this._errorRetry;
    this.hideErrorBanner();
    if (typeof fn === 'function') fn();
  },

  // ---- Toast 通知（success / error / info / loading） ----
  toast(message, type = 'info', duration = 3000) {
    const el = document.getElementById('toast');
    if (!el) return;
    clearTimeout(this.toastTimer);
    el.className = 'toast show ' + type;
    const icons = { success: '✓', error: '✕', info: 'ℹ', loading: '◌' };
    const icon = icons[type] || '';
    el.innerHTML = (icon ? `<span class="toast-icon">${icon}</span>` : '') +
      `<span class="toast-msg">${this.escapeHtml(message)}</span>`;
    if (type === 'loading') return; // loading 持久到显式 hideToast
    this.toastTimer = setTimeout(() => el.classList.remove('show'), duration);
  },
  hideToast() {
    const el = document.getElementById('toast');
    if (el) el.classList.remove('show');
  },
};

// === 第62条 S5：数据到位橙条（首页独立逻辑，不属于 Analyzer）===
// 为什么独立：showErrorBanner 是 Analyzer 实例方法（绑着「重试分析」业务、控制 #errorBanner），
// 首页没有該实例；且橙条要能在 60s 轮询里自行消失，不能挂在错误横幅的生命周期上。
// 显隐判据用后端 arrivals.alert（已含「15:40 前不亮」「停牌候选抑制」），前端不重算一遍。
(function initDataAlertBanner() {
  var CLOSED_KEY = 'dataAlertClosedDueDate';
  var POLL_MS = 60000;
  var shownFor = null;

  function fmtList(list, lastDates) {
    if (!list || !list.length) return '无';
    return list.map(function (s) {
      var d = (lastDates && lastDates[s]) || '无记录';
      return s + '（最后 ' + d + '）';
    }).join('、');
  }

  function render(arrivals) {
    var box = document.getElementById('dataAlertBanner');
    var text = document.getElementById('dataAlertText');
    var detail = document.getElementById('dataAlertDetailBox');
    if (!box || !text) return;
    if (!arrivals || arrivals.stale || !arrivals.alert) {
      box.style.display = 'none';
      if (detail) detail.style.display = 'none';
      return;
    }
    // 同一应到位日关过就不再弹（本次会话内）
    try {
      if (sessionStorage.getItem(CLOSED_KEY) === arrivals.dueDate) { box.style.display = 'none'; return; }
    } catch (e) { void e; }

    var bars = arrivals.dailyBars || {};
    var flow = arrivals.capitalFlow || {};
    var nb = bars.missingTotal || 0;
    var nf = flow.missingTotal || 0;
    text.textContent = '数据到位告警（应到位日 ' + (arrivals.dueDate || '—') + '）：'
      + (nb ? '日K 缺 ' + nb + ' 只' : '')
      + (nb && nf ? '，' : '')
      + (nf ? '主力资金缺 ' + nf + ' 只' : '');
    if (detail) {
      detail.innerHTML = '<b>日K</b>：' + fmtList(bars.missing, bars.lastDates)
        + '<br><b>主力资金</b>：' + fmtList(flow.missing, flow.lastDates)
        + '<br><span style="opacity:.75">系统会自动尝试补数；补齐后本提示自动消失。</span>';
    }
    box.style.display = 'block';
    shownFor = arrivals.dueDate;
  }

  function poll() {
    fetch('/api/health', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { if (j && j.arrivals) render(j.arrivals); })
      .catch(function () { /* 探活失败静默，不打扰用户 */ });
  }

  document.addEventListener('DOMContentLoaded', function () {
    var box = document.getElementById('dataAlertBanner');
    var detail = document.getElementById('dataAlertDetailBox');
    var closeBtn = document.getElementById('dataAlertCloseBtn');
    var detailBtn = document.getElementById('dataAlertDetailBtn');
    if (closeBtn) closeBtn.addEventListener('click', function () {
      if (box) box.style.display = 'none';
      if (detail) detail.style.display = 'none';
      try { if (shownFor) sessionStorage.setItem(CLOSED_KEY, shownFor); } catch (e) { void e; }
    });
    if (detailBtn && detail) detailBtn.addEventListener('click', function () {
      detail.style.display = (detail.style.display === 'none' || !detail.style.display) ? 'block' : 'none';
    });
    poll();
    setInterval(poll, POLL_MS);
  });
})();

// Initialize
document.addEventListener('DOMContentLoaded', () => App.init());

// [第68条 20261214d] 自定义悬停浮层：替代原生 title 气泡（延迟约 1s、样式不可控、长文挤成一行）。
// 只作用于 [data-tip]（当前仅量能卡的否决观测位与计分网格使用）。fixed 定位 → 不被滚动容器裁切；
// pointer-events:none → 不遮挡相邻格；靠右靠顶时自动翻转/夹边。
(function initVeTip() {
  if (typeof document === 'undefined' || !document.addEventListener) return;
  var tip = null;
  var current = null;
  function ensure() {
    if (tip && tip.parentNode) return tip;
    tip = document.createElement('div');
    tip.className = 've-tip';
    tip.setAttribute('role', 'tooltip');
    document.body.appendChild(tip);
    return tip;
  }
  function hide() {
    current = null;
    if (tip) tip.style.display = 'none';
  }
  function show(el) {
    var text = el.getAttribute('data-tip');
    if (!text) { hide(); return; }
    if (current === el && tip && tip.style.display === 'block') return;
    var t = ensure();
    t.textContent = text;
    t.style.display = 'block';
    var r = el.getBoundingClientRect();
    var tw = t.offsetWidth;
    var th = t.offsetHeight;
    var left = r.left + r.width / 2 - tw / 2;
    if (left < 8) left = 8;
    if (left + tw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - tw - 8);
    var top = r.top - th - 8;
    if (top < 8) top = r.bottom + 8;
    t.style.left = Math.round(left) + 'px';
    t.style.top = Math.round(top) + 'px';
    current = el;
  }
  document.addEventListener('mouseover', function (e) {
    var el = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (el) show(el); else hide();
  });
  document.addEventListener('mouseout', function (e) {
    var el = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (el) hide();
  });
  document.addEventListener('focusin', function (e) {
    var el = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (el) show(el);
  });
  document.addEventListener('focusout', hide);
  // 守卫/SSR 沙箱里 window 可能只有桩对象（无 addEventListener），此处必须防御，否则 eval 直接抛错。
  if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
  }
})();
