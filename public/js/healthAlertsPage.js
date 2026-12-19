/* [第104条] 运行告警台账查询页（只读 GET /api/health/alerts）
 * 所有动态文本均经 escapeHtml；无写接口/确认/忽略/重试按钮；页面仅刷新（GET）与筛选。
 */
(function () {
  'use strict';

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtTime(iso) {
    const s = String(iso == null ? '' : iso);
    if (!s) return '-';
    return s.replace('T', ' ').replace(/\.\d+Z$/, 'Z').slice(0, 19);
  }

  function $(id) { return document.getElementById(id); }
  let loading = false;

  function renderCounts(c) {
    const box = $('haCounts');
    if (!box) return;
    const counts = c || {};
    const byCat = counts.byCategory && typeof counts.byCategory === 'object' ? counts.byCategory : {};
    const catText = Object.keys(byCat).sort().map(k => `${k}: ${escapeHtml(byCat[k])}`).join(' · ') || '无';
    box.innerHTML = [
      '<div class="ha-count-card"><span class="ha-count-label">未恢复</span><span class="ha-count-value">' + escapeHtml(counts.open || 0) + '</span></div>',
      '<div class="ha-count-card"><span class="ha-count-label">近30天已恢复</span><span class="ha-count-value">' + escapeHtml(counts.resolvedRecent || 0) + '</span></div>',
      '<div class="ha-count-card"><span class="ha-count-label">high</span><span class="ha-count-value ha-sev-high">' + escapeHtml(counts.high || 0) + '</span></div>',
      '<div class="ha-count-card"><span class="ha-count-label">medium</span><span class="ha-count-value ha-sev-medium">' + escapeHtml(counts.medium || 0) + '</span></div>',
      '<div class="ha-count-card"><span class="ha-count-label">low</span><span class="ha-count-value ha-sev-low">' + escapeHtml(counts.low || 0) + '</span></div>',
      '<div class="ha-count-card ha-count-wide"><span class="ha-count-label">未恢复分类</span><span class="ha-count-cats">' + catText + '</span></div>'
    ].join('');
  }

  function renderRows(alerts) {
    const tbody = $('haTbody');
    if (!tbody) return;
    if (!alerts || !alerts.length) {
      tbody.innerHTML = '<tr><td class="ha-empty" colspan="7">暂无符合条件的告警</td></tr>';
      return;
    }
    tbody.innerHTML = alerts.map(a => {
      const sev = String(a.severity || '');
      const sevCls = sev === 'high' ? 'ha-badge ha-badge-high' : (sev === 'medium' ? 'ha-badge ha-badge-medium' : 'ha-badge ha-badge-low');
      const stateText = a.status === 'resolved' ? '已恢复' : '未恢复';
      const reopened = Number(a.reopenedCount) > 0 ? `（重开 ${escapeHtml(a.reopenedCount)} 次）` : '';
      return '<tr>'
        + '<td><span class="' + sevCls + '">' + escapeHtml(sev || '-') + '</span></td>'
        + '<td class="ha-title-cell">' + escapeHtml(a.title || '') + '</td>'
        + '<td class="ha-detail-cell">' + escapeHtml(a.detail || '') + '</td>'
        + '<td>' + escapeHtml(a.category || '') + '</td>'
        + '<td class="ha-time-cell">' + escapeHtml(fmtTime(a.firstSeenAt)) + '</td>'
        + '<td class="ha-time-cell">' + escapeHtml(fmtTime(a.lastSeenAt)) + '</td>'
        + '<td>' + escapeHtml(stateText) + reopened + '</td>'
        + '</tr>';
    }).join('');
  }

  function renderError(msg) {
    const st = $('haState');
    if (st) st.textContent = msg || '告警台账暂不可用';
    const tbody = $('haTbody');
    if (tbody) tbody.innerHTML = '';
  }

  async function load() {
    if (loading) return;
    loading = true;
    const btn = $('haRefresh');
    const prev = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '加载中…'; }
    try {
      const params = new URLSearchParams();
      const status = $('haStatus') ? $('haStatus').value : 'open';
      const category = $('haCategory') ? $('haCategory').value : '';
      const severity = $('haSeverity') ? $('haSeverity').value : '';
      const limit = $('haLimit') ? $('haLimit').value : '100';
      params.set('status', status || 'open');
      if (category) params.set('category', category);
      if (severity) params.set('severity', severity);
      params.set('limit', limit || '100');
      const resp = await fetch('/api/health/alerts?' + params.toString(), { cache: 'no-store' });
      let data = null;
      try { data = await resp.json(); } catch (e) { data = null; }
      if (!resp.ok || !data || data.ok === false) {
        renderError('告警台账暂不可用' + (data && data.error ? '（' + data.error + '）' : ''));
        const upd = $('haUpdated');
        if (upd) upd.textContent = '';
        return;
      }
      renderCounts(data.counts);
      renderRows(data.alerts);
      const upd = $('haUpdated');
      if (upd) upd.textContent = data.checked === false ? '首轮巡检尚未完成' : ('最近巡检 ' + fmtTime(data.lastRunAt));
      const st = $('haState');
      if (st) {
        const parts = [];
        if (data.checked === false) parts.push('首轮巡检尚未完成');
        else {
          parts.push('统计更新 ' + fmtTime(data.updatedAt));
          if (data.lastSlowRunAt) parts.push('慢道最近 ' + fmtTime(data.lastSlowRunAt));
        }
        const skipVal = data.lastSkip && data.lastSkip.valuation && typeof data.lastSkip.valuation === 'object' ? data.lastSkip.valuation : null;
        const skipKeys = skipVal ? Object.keys(skipVal) : [];
        if (skipKeys.length) parts.push('估值配置跳过 ' + skipKeys.length + ' 只（无显式阈值，不判过期）：' + skipKeys.join('、'));
        st.textContent = parts.join(' · ');
      }
    } catch (e) {
      renderError('告警台账暂不可用');
    } finally {
      loading = false;
      if (btn) { btn.disabled = false; btn.textContent = prev || '刷新'; }
    }
  }

  function bind() {
    const btn = $('haRefresh');
    if (btn) btn.addEventListener('click', load);
    for (const id of ['haStatus', 'haCategory', 'haSeverity', 'haLimit']) {
      const el = $(id);
      if (el) el.addEventListener('change', load);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { bind(); load(); });
  } else {
    bind();
    load();
  }
})();