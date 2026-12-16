// etfFlowPage.js — 宽基 ETF 申赎独立页（20261025p，用户要求：删除首页页签、保留卡片按钮直达本页）
// 内容自 app.js 的 _renderEtfFlowPane/_loadEtfFlow 整体迁移（渲染逻辑与口径一字不改），
// 数据源 /api/etf-flow，与情绪模型 etfFlow 因子同源。

// === ETF_TREND_AXIS_BEGIN ===
// [20261125c] 趋势图纵轴自适应：按「当前图例可见线」重算范围，纯粹函数（零 DOM / 零 echarts）。
// 输入 stock/cash 两条序列 + selected（ECharts legendselectchanged 的 selected 映射：
//   { '持仓比例': true/false, '现金比例': true/false }；null/undefined 表示两条都可见）。
// 输出 { min, max } 或 null（无可见数据 → 调用方保持上次范围，不报错、不伪造）。
// 算法沿用建图时口径：可见值合并后 min=floor(最小-0.5)、max=ceil(最大+0.5)，外扩 0.5 个百分点留白。
// 两线都可见时结果与建图时完全一致（等价 stock.concat(cash)），故默认视图零变化。
function etfTrendAxisRange(stock, cash, selected) {
  const visible = (name) => !selected || selected[name] !== false;
  const finite = (arr) => Array.isArray(arr) ? arr.filter(v => typeof v === 'number' && isFinite(v)) : [];
  const vals = [];
  if (visible('持仓比例')) vals.push(...finite(stock));
  if (visible('现金比例')) vals.push(...finite(cash));
  if (!vals.length) return null;
  return {
    min: Math.floor(Math.min(...vals) - 0.5),
    max: Math.ceil(Math.max(...vals) + 0.5),
  };
}
// === ETF_TREND_AXIS_END ===

(function () {
  'use strict';

  let DATA = null;
  let LOADING = false;
  let showAll = false;
  let selectedStock = null;     // 20261027a：累计表点击选中的股票 {code,name}
  let stockMonthData = null;    // 20261027a：当月逐日明细（来自 /api/etf-flow/stock-monthly）
  let trendData = null;         // 20261028a：持仓比例 vs 现金比例趋势（/api/etf-flow/cash-trend）
  let trendChart = null;        // 20261028a：趋势图实例（重渲染前 dispose，防泄漏）
  let stockSort = { key: null, dir: 0 }; // 20261116e：累计表列排序（key=cumBuy/cumSell，dir=1 升序 / -1 降序；空=后端默认顺序）

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function _fmtShares(v) {
    if (v == null || !isFinite(v)) return '—';
    const a = Math.abs(v);
    if (a >= 1e8) return (v / 1e8).toFixed(2) + ' 亿份';
    if (a >= 1e4) return (v / 1e4).toFixed(2) + ' 万份';
    return Math.round(v) + ' 份';
  }
  function _fmtMoney(v, sign) {
    if (v == null || !isFinite(v)) return '—';
    const a = Math.abs(v);
    let s;
    if (a >= 1e8) s = (v / 1e8).toFixed(2) + ' 亿';
    else if (a >= 1e4) s = (v / 1e4).toFixed(2) + ' 万';
    else s = Math.round(v) + ' 元';
    return sign && v > 0 ? '+' + s : s;
  }
  function _fmtQty(v) {
    if (v == null || !isFinite(v)) return '—';
    const a = Math.abs(v);
    if (a >= 1e8) return (v / 1e8).toFixed(2) + ' 亿股';
    if (a >= 1e4) return (v / 1e4).toFixed(2) + ' 万股';
    return Math.round(v).toLocaleString() + ' 股';
  }
  function _fmtBaskets(v) {
    if (v == null || !isFinite(v)) return '—';
    return (v > 0 ? '+' : '') + (Math.round(v * 100) / 100);
  }
  function _netCls(v) { return v == null ? '' : v > 0 ? 'etf-pos' : v < 0 ? 'etf-neg' : ''; }

  // 20261116f：负数股数统一按「−绝对值」显示（cumSell / daySell 本身带负号，避免出现双减号「−−763.81 万股」）
  function _fmtNegQty(v) {
    if (v == null || !isFinite(v)) return '—';
    return '−' + _fmtQty(Math.abs(v));
  }
  // 20261116f：累计净申赎（股）= 累计被申购 − 累计被赎回（cumSell 存负数，故直接相加）
  function _cumNet(s) {
    const v = Number((s && s.cumBuy) || 0) + Number((s && s.cumSell) || 0);
    return isFinite(v) ? v : 0;
  }
  // [任务卡 #023] 净申赎占比（%）= 累计净申赎股数 ÷ 该股流通股数 × 100。
  // 分母来自腾讯行情字段72（后端 stocks[].floatShares，缓存累积）；分母缺失/≤0 → null，前端显示「—」不臆造。
  function _netRatio(s) {
    const f = Number(s && s.floatShares);
    if (!(f > 0) || !isFinite(f)) return null;
    return (_cumNet(s) / f) * 100;
  }
  function _fmtPct(v) {
    if (v == null || !isFinite(v)) return '—';
    return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(2) + '%';
  }

  // 20261116e：累计表排序——按绝对值比较；空值 / 0 恒定沉底；未选列时保持后端默认顺序（按申赎总量降序）
  // 20261116f：「累计净申赎」是带符号净额，按原值比较（升序 = 净赎回最多在前），不取绝对值
  function _sortStocks(list) {
    if (!stockSort.key) return list;
    const k = stockSort.key, d = stockSort.dir;
    const val = (s) => {
      // [任务卡 #023] netRatio 与 cumNet 同为带符号净额，按原值排（升序=净赎回最多在前）；
      // 分母缺失返回 null → 恒沉底，不因 0 分母虚构成 0%。
      const raw = (k === 'cumNet' || k === 'netRatio') ? (k === 'netRatio' ? _netRatio(s) : _cumNet(s)) : Math.abs(Number(s[k]));
      return isFinite(raw) && raw !== 0 ? raw : null;
    };
    return list.slice().sort((a, b) => {
      const va = val(a), vb = val(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (va === vb) return 0;
      return (va - vb) * d;
    });
  }
  // 20261116e：表头 ▲/▼（同一列同时只有一个箭头点亮；再点已点亮的箭头 → 取消排序回默认）
  function _sortBtn(key, dir, label) {
    const on = stockSort.key === key && stockSort.dir === dir;
    return `<button type="button" class="etf-sort-btn" data-sort-key="${key}" data-sort-dir="${dir}"`
      + ` aria-pressed="${on ? 'true' : 'false'}" title="${label}" aria-label="${label}">${dir === 1 ? '▲' : '▼'}</button>`;
  }

  function render(d) {
    const body = document.getElementById('efBody');
    if (!body) return;
    const _rawDate = String((d && d.date) || '');
    const dataDate = /^\d{8}$/.test(_rawDate)
      ? `${_rawDate.slice(0, 4)}-${_rawDate.slice(4, 6)}-${_rawDate.slice(6)}` : _rawDate;
    const dataDateShort = dataDate ? dataDate.slice(5) : '当日';
    if (!d) {
      body.innerHTML = '<div class="etf-empty">📡 正在读取宽基 ETF 申赎数据…<div class="etf-empty-sub">首次读取需向上交所取当日申赎清单（约 2~6 秒），之后 3 分钟内走缓存。</div></div>';
      return;
    }
    // [20261214 第60条] 降级原因提到前置读取：降级态（overlap / noPrev / 基线日）接口是 ok:false，
    // 但它有「逐股历史累计」可展示，不能再整页判死（这正是卡片整块消失的直接原因）。
    const statusMeta = (d && d.factor && d.factor.etfFlowStatus) || {};
    const degradedReason = statusMeta.degradedReason || null;
    // [20261214 第60条] 判据以 baselineOnly 为主：降级态 factor 会被「上次成功因子兜底」覆盖，
    // factor.etfFlowStatus.degradedReason 可能被抹成 null，只有 baselineOnly 与 detail 是当场真实值。
    const cumBasis = d.baselineOnly === true || degradedReason === 'overlap' || degradedReason === 'noPrev';
    if (d.error || (d.ok === false && !cumBasis)) {
      body.innerHTML = `<div class="etf-empty etf-warn">⚠ 宽基 ETF 申赎数据不可用：${esc(d.error || (d.gaps || []).join('；') || '未知原因')}<div class="etf-empty-sub">该因子在情绪模型里已按规则降级（权重归零并分摊），不影响其余因子。</div></div>`;
      return;
    }

    const sum = d.summary || {};
    const etfs = Array.isArray(d.etfs) ? d.etfs : [];
    const stocks = Array.isArray(d.stocks) ? d.stocks : [];
    const groups = Array.isArray(sum.groups) ? sum.groups : [];
    const settled = d.settled === true;
    const effCount = etfs.filter(e => e.netAmount != null).length;
    const nBuy = etfs.filter(e => e.netAmount != null && e.netAmount > 0).length;
    const nSell = etfs.filter(e => e.netAmount != null && e.netAmount < 0).length;
    const totalNet = sum.totalNet;

    // [20261201 第06条] 降级原因与状态条：来自 factor 原样透传的 additive 字段 etfFlowStatus。
    // 该字段由 lib/etfFlow.js statusMeta() 生成，不参与任何因子计算；server.js 未改动。
    // [20261214 第60条] 该读取已上移（降级态需前置判活），此处不再重复声明。

    let html = '';

    // ① 概览
    html += '<div class="etf-head">';
    html += '<div class="etf-head-row">';
    html += `<span class="etf-k">数据日</span><span class="etf-v">${esc(d.date || '—')}</span>`;
    html += `<span class="etf-k">对比基期</span><span class="etf-v">${esc(d.baseDate || '—')}</span>`;
    html += `<span class="etf-k">口径</span><span class="etf-v">${settled ? '收盘定稿' : '盘中读数（收盘后定稿）'}</span>`;
    html += `<span class="etf-k">有效 ETF</span><span class="etf-v">${effCount} / ${etfs.length} 只</span>`;
    html += '</div>';
    if (totalNet != null) {
      html += `<div class="etf-total ${_netCls(totalNet)}">`
        + `合计 ${totalNet >= 0 ? '净申购' : '净赎回'} <b>${_fmtMoney(Math.abs(totalNet))}</b>`
        + `<span class="etf-total-sub">${nBuy} 只净申购 / ${nSell} 只净赎回 · 累计台账 ${sum.ledgerDays || 0} 个交易日（至 ${esc(sum.ledgerDate || '—')}）</span>`
        + '</div>';
    } else {
      html += `<div class="etf-total flat">${esc(d.reason || '尚无基期快照，无法计算净申赎')}<span class="etf-total-sub">本模块每个交易日收盘后自动留存一份快照（份额 + 全篮成分），下一交易日即可算出净申赎。</span></div>`;
    }
    html += '</div>';

    // ② 持仓比例 vs 现金比例趋势（20261028a：云端任务本地重做）
    html += '<div class="etf-block-title">全部宽基 ETF 持仓比例 vs 现金比例（日度趋势）</div>';
    // [20261204a 第17条 S3] 黄条是图表兄弟节点，不塞进 ECharts 容器；无缺口时隐藏。
    html += '<div id="etfTrendGap" class="etf-month-note etf-warn" hidden style="display:none"></div>';
    html += '<div id="etfTrendChart" class="etf-trend-chart">📡 正在读取趋势数据…</div>';
    html += '<div class="etf-month-note">口径：① 现金比例 = 申赎清单「预估现金部分」÷ 每篮净值，持仓比例 = 1 − 现金比例（清单现金含现金替代与现金差额，故略高于真实闲置现金，两者相加恒为 100%）；'
      + '② 按各 ETF 总市值（净值 × 份额）加权汇总；'
      + '③ 快照磁盘仅保留最近 10 个交易日，本趋势经历史文件持久累积、不受清理影响；'
      + '④ 标「盘中参考值」的日期为未定稿读数，收盘定稿后自动修正；周末 / 法定节假日无数据；'
      + '⑤ 数据日 = 份额披露日；每点结构取自当日采到的申赎清单，清单现金按清单交易日前一收盘计算，故结构日可能比点标签早 1 个交易日——点标签相邻不代表结构日相邻，遇快照缺失还会跳空（缺口见本图上方黄条）；⑥ 净申购＝宽基 ETF 份额的净变化（申购 − 赎回，资金流量）；持仓 / 现金比例＝申赎清单一篮子股票的现金占比结构。两者各算各的——份额净增时，现金占比照样可升可降。</div>';

    // ③ 家族汇总
    // [20261214 第60条] 降级态 groups 是五家族骨架、netAmount 恒 null：只画家族名 + "当日净申赎不可算"，不出任何数字。
    // 家族金额算不出（台账无家族归属、无金额），给数即估算，触口径红线；单只累计在下方明细表里。
    if (groups.length) {
      html += '<div class="etf-groups">';
      groups.forEach(g => {
        const unk = g.netAmount == null;
        html += `<div class="etf-group ${unk ? 'flat' : _netCls(g.netAmount)}">`
          + `<span class="etf-group-name">${esc(g.label)}</span>`
          + `<span class="etf-group-net">${unk ? '当日净申赎不可算' : (g.netAmount >= 0 ? '净申购' : '净赎回') + ' ' + _fmtMoney(Math.abs(g.netAmount))}</span>`
          + `<span class="etf-group-sub">${unk ? '单只累计见下方明细' : g.etfCount + ' 只有效'}</span>`
          + '</div>';
      });
      html += '</div>';
    }

    // ④ ETF 明细
    if (etfs.length) {
      // [20261201 第06条] 纯文本状态条（数据日 / 快照日 / 采集于 / 状态），复用既有 etf-month-note 样式类，
      // 不新增样式、不动字体颜色布局；不放任何份额数字（口径红线）。
      const snapDateTxt = statusMeta.snapshotDate
        ? String(statusMeta.snapshotDate).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3') : '—';
      let savedAtTxt = '—';
      if (statusMeta.savedAt) {
        const dt = new Date(statusMeta.savedAt);
        if (!isNaN(dt.getTime())) savedAtTxt = dt.toLocaleString('zh-CN', { hour12: false });
      }
      const stateTxt = degradedReason === 'overlap' ? '披露未跨日（无法计算）'
        : degradedReason === 'noPrev' ? '基线日（尚无对比基期）' : (d.baselineOnly ? '降级' : '正常');
      html += `<div class="etf-month-note">数据日 ${esc(d.date || '—')} · 快照日 ${esc(snapDateTxt)} · 采集于 ${esc(savedAtTxt)} · 状态 ${esc(stateTxt)}</div>`;
      html += `<div class="etf-block-title">各宽基 ETF 申赎（${etfs.length} 只）· 数据日 ${esc(dataDate || '未知')}</div>`;
      html += '<div class="etf-scroll"><table class="etf-table"><thead><tr>'
        + '<th>代码</th><th>名称</th><th>家族</th><th class="num">最小申赎单位</th><th class="num">基金份额</th>'
        + '<th class="num">份额变动</th><th class="num">篮数</th><th class="num">净申赎额</th><th>备注</th>'
        + '</tr></thead><tbody>';
      etfs.slice().sort((a, b) => (b.netAmount == null ? -1e18 : b.netAmount) - (a.netAmount == null ? -1e18 : a.netAmount))
        .forEach(e => {
          html += `<tr class="${e.netAmount == null ? 'row-dim' : ''}">`
            + `<td class="mono">${esc(e.code)}</td>`
            + `<td class="name">${esc((e.name || '').replace(/交易型开放式指数证券投资基金|交易型开放式指数基金|ETF|交易型开放式/g, '').slice(0, 14) || e.name || '')}</td>`
            + `<td>${esc(e.groupLabel || '')}</td>`
            + `<td class="num">${e.unit != null ? (e.unit / 1e4).toFixed(0) + ' 万份' : '—'}</td>`
            + `<td class="num">${_fmtShares(e.shares)}</td>`
            + `<td class="num ${_netCls(e.dShares)}">${e.dShares == null ? '—' : _fmtShares(e.dShares).replace(/^/, e.dShares > 0 ? '+' : '')}</td>`
            + `<td class="num ${_netCls(e.baskets)}">${_fmtBaskets(e.baskets)}</td>`
            + `<td class="num ${_netCls(e.netAmount)}">${e.netAmount == null ? '—' : _fmtMoney(e.netAmount, true)}</td>`
            + `<td class="note">${esc(e.note || '')}</td>`
            + '</tr>';
        });
      html += '</tbody></table></div>';
    }

    // ⑤ 逐股明细
    if (stocks.length) {
      if (cumBasis) {
        // [20261214 第60条] 降级态：当日增量全 null，不排序不出榜（写 0 会被读成"当日 0 申赎"），只留占位一句话。
        // 原因取 d.reason 关键字（降级态 factor 可能被兜底覆盖，statusMeta 不可靠）。
        const why = /未跨日/.test(d.reason || '') ? '份额披露未跨日'
          : (/基线/.test(d.reason || '') ? '尚无对比基期' : '当日数据未定稿');
        html += `<div class="etf-block-title">被申购 / 被赎回最多的成分股（${esc(dataDate || '数据日未知')}）</div>`;
        html += `<div class="etf-month-note">当日净申赎不可算（${esc(why)}），本卡暂不出榜；历史累计见下表，截至 ${esc(sum.ledgerDate || '—')}（台账 ${sum.ledgerDays || 0} 个交易日）。</div>`;
      } else {
        const topBuy = stocks.slice().sort((a, b) => (b.dayBuy || 0) - (a.dayBuy || 0)).slice(0, 10);
        const topSell = stocks.slice().sort((a, b) => (a.daySell || 0) - (b.daySell || 0)).slice(0, 10);
        html += `<div class="etf-block-title">被申购 / 被赎回最多的成分股（${esc(dataDate || '数据日未知')}）</div>`;
        html += '<div class="etf-two-col">';
        html += '<div class="etf-col"><div class="etf-col-head etf-pos">▲ 被买入最多（净申购篮子里占比最高）</div>';
        topBuy.filter(s => (s.dayBuy || 0) > 0).forEach(s => {
          html += `<div class="etf-li"><span class="etf-li-name">${esc(s.name || s.code)}<em>${esc(s.code)}</em></span>`
            + `<span class="etf-li-val etf-pos">+${_fmtQty(s.dayBuy)}</span></div>`;
        });
        html += '</div>';
        html += '<div class="etf-col"><div class="etf-col-head etf-neg">▼ 被卖出最多（净赎回篮子里占比最高）</div>';
        topSell.filter(s => (s.daySell || 0) < 0).forEach(s => {
          html += `<div class="etf-li"><span class="etf-li-name">${esc(s.name || s.code)}<em>${esc(s.code)}</em></span>`
            + `<span class="etf-li-val etf-neg">−${_fmtQty(s.daySell)}</span></div>`;
        });
        html += '</div></div>';
      }

      // 全量逐股表（独立页空间充足，默认展开）
      html += `<div class="etf-block-title">全部成分股累计（台账 ${sum.ledgerDays || 0} 个交易日）</div>`;
      // [任务卡 #050] 删宽基分组列：宽基信息仍保留在上方家族汇总区，逐股表只留申赎数据，避免横向滚动
      html += '<div class="etf-scroll etf-scroll-tall"><table class="etf-table"><thead><tr>'
        + `<th>代码</th><th>名称</th><th class="num">${esc(dataDateShort)} 买</th><th class="num">${esc(dataDateShort)} 卖</th>`
        + `<th class="num">累计被申购<span class="etf-sort-group">${_sortBtn('cumBuy', 1, '累计被申购 · 升序（绝对值）')}${_sortBtn('cumBuy', -1, '累计被申购 · 降序（绝对值）')}</span></th>`
        + `<th class="num">累计被赎回<span class="etf-sort-group">${_sortBtn('cumSell', 1, '累计被赎回 · 升序（绝对值）')}${_sortBtn('cumSell', -1, '累计被赎回 · 降序（绝对值）')}</span></th>`
        + `<th class="num">累计净申赎<span class="etf-sort-group">${_sortBtn('cumNet', 1, '累计净申赎 · 升序（带符号）')}${_sortBtn('cumNet', -1, '累计净申赎 · 降序（带符号）')}</span></th>`
        // [任务卡 #023] 末列「买/卖天数」原位替换为「净申赎占比」（累计净申赎股数 ÷ 流通股数），带符号排序
        + `<th class="num" title="累计净申赎股数 ÷ 该股流通股数 × 100%；分母取腾讯行情流通股本，缺失显示 —">净申赎占比<span class="etf-sort-group">${_sortBtn('netRatio', 1, '净申赎占比 · 升序（带符号）')}${_sortBtn('netRatio', -1, '净申赎占比 · 降序（带符号）')}</span></th>`
        + '</tr></thead><tbody>';
      _sortStocks(stocks).forEach(s => {
        const net = _cumNet(s);
        html += '<tr>'
          + `<td class="mono">${esc(s.code)}</td>`
          + `<td class="name"><a class="etf-stock-link" data-code="${esc(s.code)}" data-name="${esc(s.name || s.code)}" title="查看该股票当月逐日申赎明细">${esc(s.name || '—')}</a></td>`
          + `<td class="num ${_netCls(s.dayBuy)}">${s.dayBuy ? '+' + _fmtQty(s.dayBuy) : '—'}</td>`
          + `<td class="num ${_netCls(s.daySell)}">${s.daySell ? _fmtNegQty(s.daySell) : '—'}</td>`
          + `<td class="num etf-pos">${s.cumBuy ? '+' + _fmtQty(s.cumBuy) : '—'}</td>`
          + `<td class="num etf-neg">${s.cumSell ? _fmtNegQty(s.cumSell) : '—'}</td>`
          + `<td class="num ${_netCls(net)}">${net ? (net > 0 ? '+' + _fmtQty(net) : _fmtNegQty(net)) : '—'}</td>`
          // [任务卡 #023] 占比与净申赎同号同源着色（净申购红 / 净赎回绿），分母缺失显示「—」
          + `<td class="num ${_netCls(_netRatio(s))}">${_fmtPct(_netRatio(s))}</td>`
          + '</tr>';
      });
      html += '</tbody></table></div>';
      html += '<div class="etf-month-note">口径：累计净申赎 = 累计被申购 − 累计被赎回（台账累计净额，<b>股数</b>口径，正为净申购、负为净赎回）；'
        + '与页面上方「合计净申赎」的金额口径不同（后者为当期净额按净值折算），两者不可直接相加。'
        + '<b>净申赎占比</b> = 累计净申赎股数 ÷ 该股<b>流通股本</b>（腾讯行情字段72，缓存累积）× 100%；'
        + '分母缺失时显示「—」不臆造，占比为<b>台账累计区间</b>的相对量、不代表单日。</div>';

      // ⑥ 选中股票的当月逐日明细（点击累计表股票名触发，20261027a；20261027b 修标签口径）
      if (selectedStock) {
        html += `<div class="etf-block-title">${esc(selectedStock.name || selectedStock.code)}（${esc(selectedStock.code)}）当月逐日申赎明细</div>`;
        if (stockMonthData && stockMonthData.ok && stockMonthData.rows) {
          const t = stockMonthData.totals || { buy: 0, sell: 0, net: 0 };
          const fmtD = (d8) => (/^\d{8}$/.test(String(d8)) ? `${String(d8).slice(0,4)}-${String(d8).slice(4,6)}-${String(d8).slice(6)}` : String(d8 || '—'));
          html += '<div class="etf-scroll"><table class="etf-table etf-month-table"><thead><tr>'
            + '<th>数据日</th><th class="num">申购(股)</th><th class="num">赎回(股)</th><th class="num">净申赎(股)</th>'
            + '</tr></thead><tbody>';
          stockMonthData.rows.forEach(r => {
            // [20261109a] 未定稿多日合计行：淡色底 + 标签，与定稿行视觉区分（数据不凭空消失，也不冒充定稿）
            html += `<tr${r.provisional ? ' class="etf-month-provisional"' : ''}>`
              + `<td class="mono">${esc(fmtD(r.date))}${r.spanNote ? `<em class="etf-month-tag">${esc(r.spanNote)}</em>` : ''}</td>`
              + `<td class="num etf-pos">${_fmtQty(r.buy)}</td>`
              + `<td class="num etf-neg">${_fmtQty(r.sell)}</td>`
              + `<td class="num ${_netCls(r.net)}">${_fmtQty(r.net)}</td>`
              + '</tr>';
          });
          const sumLabel = stockMonthData.provisionalRows
            ? `当月合计（${stockMonthData.rows.length} 行 · 含 ${stockMonthData.provisionalRows} 行未定稿多日合计）`
            : `当月合计（${stockMonthData.rows.length} 个交易日）`;
          html += `<tr class="etf-month-total"><td>${sumLabel}</td>`
            + `<td class="num etf-pos">${_fmtQty(t.buy)}</td>`
            + `<td class="num etf-neg">${_fmtQty(t.sell)}</td>`
            + `<td class="num ${_netCls(t.net)}">${_fmtQty(t.net)}</td></tr>`;
          html += '</tbody></table></div>';
          html += '<div class="etf-month-note">口径：① 「数据日」= 基金份额披露日（<b>T+1</b>）——当日收盘后采集的快照拿到的是上一交易日的官方份额，故当日申赎数据次日才出现；'
            + '② 逐股股数为<b>理论推导值</b>（ETF Δ份额 ÷ 申赎单位 = 篮数，篮数 × 每篮股数），受现金替代 / 取整影响，<b>不是交易所公布的实际申赎</b>；'
            + '③ 逐行以已定稿快照为基期；带<b>「多日合计 · 含未定稿读数」</b>标签的行来自收盘前最新可计算快照，其份额差覆盖多个交易日、<b>无法拆分到单日</b>，已一并计入当月合计，'
            + '但<b>不进入累计台账</b>（台账只吃收盘定稿值）；周末 / 节假日无数据。</div>';
          html += '<div class="etf-month-close"><a class="etf-stock-clear">收起明细</a> · 点击上方其他股票名可切换</div>';
        } else if (stockMonthData && stockMonthData.error) {
          html += `<div class="etf-empty etf-warn">⚠ ${esc(stockMonthData.error)}</div>`;
        } else {
          html += '<div class="etf-empty">📡 正在读取当月逐日明细…</div>';
        }
      }
    }

    // ⑦ 口径与缺口（诚实披露，不允许含糊成"申购了多少"）
    html += '<div class="etf-notes">';
    html += '<div class="etf-note-item"><b>怎么算的：</b>交易所申赎清单（PCF）只说明「一篮子要交哪些股票」，不含实际申赎量；真实申赎看<b>基金总份额变动</b>：Δ份额 ÷ 最小申赎单位 = 篮数，篮数 × 每篮成分股数 = 该股理论增减股数。</div>';
    html += '<div class="etf-note-item etf-warn"><b>必须说清的口径：</b>份额本身是<b>净</b>概念（申购 − 赎回）。本模块只能给出<b>净申赎额</b>与「净申购日 / 净赎回日」的累计，<b>无法拆出申购总量与赎回总量两个绝对数</b>。逐股股数为理论值，实际受现金替代、取整影响会有偏差。</div>';
    // [20261201 第06条] groups 为空时不显示「宽基（—）」占位符，静态列出五个家族常量。
    // 来源与 lib/etfFlow.js:80-86 GROUPS 一致；此处为前端同份兜底，口径不得漂移。
    const groupLabels = groups.length ? groups.map(g => esc(g.label)).join('、') : '沪深300、上证50、中证500、中证1000、科创50';
    html += `<div class="etf-note-item"><b>口径边界：</b>只统计宽基（${groupLabels}）的纯指数复制 ETF；行业/主题/红利/增强/策略类 ETF 已排除（它们的资金流不代表大盘增量资金）。</div>`;
    if (!settled) html += '<div class="etf-note-item etf-warn"><b>盘中提示：</b>当前份额是盘中实时值，此处为预览；15:05 收盘定稿后才计入累计台账，避免把半天进度永久记成全天。</div>';
    // [20261201 第06条] baselineOnly 分支按 degradedReason 出互斥文案（overlap / noPrev）。
    if (d.baselineOnly) {
      if (degradedReason === 'overlap') {
        html += '<div class="etf-note-item etf-warn"><b>披露未跨日：</b>本期与基期快照的份额披露日相同，净申赎暂不可算；下一交易日披露跨日后自动恢复。</div>';
      } else {
        html += '<div class="etf-note-item etf-warn"><b>基线日：</b>本次是模块第一次留存快照，尚无对比基期；下一交易日起可算出净申赎与逐股增减。</div>';
      }
    }
    const gaps = Array.isArray(d.gaps) ? d.gaps.filter(Boolean) : [];
    if (gaps.length) html += `<div class="etf-note-item etf-warn"><b>数据缺口（${gaps.length}）：</b>${gaps.map(esc).join('；')}</div>`;
    html += '</div>';

    body.innerHTML = html;
    renderTrendChart();
  }

  // [20261218a 第78条 S1'] 缺口黄条：口径已合一——黄条 = 清单（申赎清单落盘）口径 = 运维口径，
  // 只报 missingTradingDays（后端已按「清单未落盘」单一判据计算）；清单在、点被剔除属数据质量问题，
  // 走上方「数据缺口」明细（gaps），不进黄条。报警窗口：最近 10 个交易日逐一报日期，更早折叠为「另有 N 天」。
  function renderTrendGap() {
    const gapEl = document.getElementById('etfTrendGap');
    if (!gapEl) return;
    const all = (trendData && Array.isArray(trendData.missingTradingDays)) ? trendData.missingTradingDays : [];
    const recent = (trendData && Array.isArray(trendData.missingTradingRecentDays)) ? trendData.missingTradingRecentDays : all;
    const older = (trendData && typeof trendData.missingTradingOlderCount === 'number') ? trendData.missingTradingOlderCount : 0;
    if (!all.length && !recent.length) {
      gapEl.textContent = '';
      gapEl.hidden = true;
      gapEl.style.display = 'none';
      return;
    }
    const fmt = d => String(d).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
    const txt = recent.map(fmt).join('、');
    const tail = older > 0 ? `；另有 ${older} 天结构缺失（10 个交易日以前，折叠）` : '';
    gapEl.textContent = `⚠ 结构缺口：${txt || '（近 10 个交易日无需报）'} 的申赎清单未落盘（该日结构缺失）${tail}`;
    gapEl.hidden = false;
    gapEl.style.display = '';
  }

  // 20261028a：「持仓比例 vs 现金比例」折线趋势图（持仓红=风偏进攻 / 现金绿=防守，红涨绿跌同源语义）
  function renderTrendChart() {
    renderTrendGap();
    const el = document.getElementById('etfTrendChart');
    if (!el) return;
    if (trendChart) { try { trendChart.dispose(); } catch (e) {} trendChart = null; }
    const pts = trendData && trendData.ok && Array.isArray(trendData.points) ? trendData.points : [];
    if (!pts.length) {
      el.innerHTML = `<div class="etf-empty etf-warn">⚠ 趋势数据不可用：${esc((trendData && (trendData.note || trendData.error)) || '无快照')}</div>`;
      return;
    }
    if (typeof echarts === 'undefined') {
      el.innerHTML = '<div class="etf-empty etf-warn">⚠ 图表库未就绪（vendor/echarts.min.js 加载失败，渲染失败原因需透出不得吞掉）</div>';
      return;
    }
    const dates = pts.map(p => String(p.date).slice(4, 6) + '-' + String(p.date).slice(6));
    const stock = pts.map(p => p.stockRatioPct);
    const cash = pts.map(p => p.cashRatioPct);
    // [20261218a 第78条 S2'] shareShifted 前端即时派生（零落盘）：点日期 === 溯源清单日 ⇔ 份额已前进到标签日。
    // 为 false 的点用空心 symbol（份额未前进到标签日，读数属推断/盘中），不写归因、不新增后端字段。
    // 轴范围计算仍用数值数组 stock/cash；series.data 用对象数组承载逐点样式（value 即数值，tooltip/scale 不变）。
    const shifted = pts.map(p => String(p.date) === String(p.snapshotDate || p.date));
    const withStyle = (vals, color) => vals.map((v, i) => (shifted[i]
      ? { value: v, symbol: 'circle', symbolSize: 7, itemStyle: { color } }
      : { value: v, symbol: 'emptyCircle', symbolSize: 7, itemStyle: { color: '#0D1117', borderColor: color, borderWidth: 2 } }));
    const stockSeries = withStyle(stock, '#3B82F6');
    const cashSeries = withStyle(cash, '#F5A524');
    const unsettled = new Set(trendData.unsettledDates || []);
    // y 轴贴近数据区间（两线恒和 100%，固定 0~100 会把趋势压平看不出变化）
    // [20261125c] 改用纯函数算初始范围（两线可见时与旧算法等价），图例切换时按可见线重算
    const initialRange = etfTrendAxisRange(stock, cash, null);
    const lo = initialRange ? initialRange.min : 0;
    const hi = initialRange ? initialRange.max : 100;
    trendChart = echarts.init(el, 'softDark');
    if (window.SA_CHART) trendChart = SA_CHART.attach(trendChart); // [20261114a] 补齐 attach：图例语义与方案 A 色板对齐
    trendChart.setOption({
      animation: false,
      grid: { left: 56, right: 24, top: 34, bottom: 32 },
      legend: { top: 0, textStyle: { color: '#E6EDF3', fontSize: 12 } },
      tooltip: {
        trigger: 'axis',
        formatter: (params) => {
          const p = pts[params[0].dataIndex];
          if (!p) return '';
          let s = `${p.date.slice(0, 4)}-${p.date.slice(4, 6)}-${p.date.slice(6)}`;
          if (unsettled.has(p.date)) s += '（盘中参考值，收盘定稿后修正）';
          // [20261218a 第78条 S2'] 推断分支：份额未前进到标签日（点日期≠溯源清单日）。文案只陈述事实，不写归因。
          if (String(p.date) !== String(p.snapshotDate || p.date)) s += '<br/><span style="color:#8B949E">推断：份额未前进到标签日（置信度未记录）</span>';
          params.forEach(x => { s += `<br/>${x.marker}${esc(x.seriesName)}：<b>${x.value}%</b>`; });
          s += `<br/><span style="color:#8B949E">有效 ETF ${p.etfCount} 只</span>`;
          return s;
        },
      },
      xAxis: {
        type: 'category', data: dates, boundaryGap: false,
        axisLabel: { color: '#8B949E' }, axisLine: { lineStyle: { color: '#30363D' } },
      },
      yAxis: {
        type: 'value', min: lo, max: hi,
        axisLabel: { color: '#8B949E', formatter: '{value}%' },
        splitLine: { lineStyle: { color: '#21262D' } },
      },
      series: [
        // [20261114a] 持仓比例 / 现金比例是「结构占比序列」，不是利好/利空 → 方案 A 亮蓝 / 琥珀橙
        { name: '持仓比例', type: 'line', data: stockSeries, symbolSize: 7,
          lineStyle: { width: 2, color: '#3B82F6' }, itemStyle: { color: '#3B82F6' } },
        { name: '现金比例', type: 'line', data: cashSeries, symbolSize: 7,
          lineStyle: { width: 2, color: '#F5A524' }, itemStyle: { color: '#F5A524' } },
      ],
    });
    // [20261125c] 图例切换只留一条线时，纵轴改为贴合该线数据范围，方便看波动趋势。
    // setOption 只更新 yAxis.min/max，不改 series/data/图例状态；两条都隐藏时返回 null → 保持上次范围。
    trendChart.on('legendselectchanged', (params) => {
      if (!trendChart) return;
      const range = etfTrendAxisRange(stock, cash, params && params.selected);
      if (!range) return;
      trendChart.setOption({ yAxis: { min: range.min, max: range.max } });
    });
    if (!renderTrendChart._resizeBound) {
      renderTrendChart._resizeBound = true;
      window.addEventListener('resize', () => { if (trendChart) trendChart.resize(); });
    }
  }

  async function load(force) {
    if (LOADING) return;
    LOADING = true;
    const status = document.getElementById('efStatus');
    try {
      // 20261028a：趋势数据并行拉取（读磁盘快照+历史文件，代价极小）；失败不阻塞主数据
      const [r, tr] = await Promise.all([
        fetch('/api/etf-flow' + (force ? '?refresh=1' : ''), { cache: 'no-store' }),
        fetch('/api/etf-flow/cash-trend', { cache: 'no-store' }).catch(() => null),
      ]);
      DATA = await r.json();
      try { trendData = (tr && tr.ok) ? await tr.json() : { ok: false, note: '趋势接口不可用' }; }
      catch (e) { trendData = { ok: false, note: e && e.message ? e.message : String(e) }; }
    } catch (e) {
      DATA = { ok: false, error: e && e.message ? e.message : String(e) };
    }
    LOADING = false;
    const okFlag = DATA && DATA.ok !== false && !DATA.error;
    if (status) status.textContent = okFlag ? `数据日 ${DATA.date || '—'} · ${DATA.settled ? '收盘定稿' : '盘中读数'}` : '数据不可用';
    const upd = document.getElementById('efUpdated');
    if (upd) upd.textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN');
    // [D2 返工] 结论卡数据自证头：宽基 ETF（channelUsed 取后端真实来源，不写死）
    renderMeta(DATA && DATA._meta);
    render(DATA);
  }

  // [D2 返工] 在状态栏下方渲染统一灰字自证头（375px 单行省略，不溢出）
  function renderMeta(meta) {
    let el = document.getElementById('efMeta');
    if (!meta) { if (el) el.textContent = ''; return; }
    if (!el) {
      el = document.createElement('div');
      el.id = 'efMeta';
      el.className = 'conclusion-meta';
      const anchor = document.getElementById('efStatus');
      if (anchor && anchor.parentNode) anchor.parentNode.appendChild(el);
      else return;
    }
    el.textContent = meta.source + ' · ' + meta.channelUsed + ' · ' + (meta.finality ? '已收盘定稿' : '盘中（未定稿）');
    el.title = el.textContent;
  }

  // 20261027a：点击累计表股票名 → 拉取并显示该股票当月逐日申赎明细
  async function loadStockMonth() {
    if (!selectedStock) return;
    const now = new Date();
    const m = '' + now.getFullYear() + String(now.getMonth() + 1).padStart(2, '0');
    try {
      const r = await fetch(`/api/etf-flow/stock-monthly?code=${encodeURIComponent(selectedStock.code)}&month=${m}`, { cache: 'no-store' });
      stockMonthData = await r.json();
    } catch (e) {
      stockMonthData = { ok: false, error: e && e.message ? e.message : String(e) };
    }
    render(DATA);
  }

  const efBody = document.getElementById('efBody');
  if (efBody) {
    efBody.addEventListener('click', (ev) => {
      // 20261116e：累计表列排序（▲ 升序 / ▼ 降序；再点已点亮的箭头取消，回到后端默认顺序）
      const sortBtn = ev.target.closest('.etf-sort-btn');
      if (sortBtn) {
        ev.preventDefault();
        const key = sortBtn.dataset.sortKey;
        const dir = Number(sortBtn.dataset.sortDir) === 1 ? 1 : -1;
        stockSort = (stockSort.key === key && stockSort.dir === dir)
          ? { key: null, dir: 0 }
          : { key, dir };
        render(DATA);
        return;
      }
      const link = ev.target.closest('.etf-stock-link');
      if (link) {
        ev.preventDefault();
        selectedStock = { code: link.dataset.code, name: link.dataset.name };
        stockMonthData = null;
        loadStockMonth();
        return;
      }
      if (ev.target.closest('.etf-stock-clear')) {
        ev.preventDefault();
        selectedStock = null;
        stockMonthData = null;
        render(DATA);
      }
    });
  }

  document.getElementById('efRefresh').addEventListener('click', () => load(true));
  load(false);

  // [20261214 第60条] 暴露渲染入口供守卫做运行时 DOM 断言（守卫此前只做源码字符串检查，运行时零覆盖=本 bug 复发原因）。
  // 只读引用，不改任何渲染行为。
  if (typeof window !== 'undefined') window.EtfFlowPage = { render };
})();
