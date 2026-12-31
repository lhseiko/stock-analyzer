/* 首页「板块舆情热度周榜」卡片 —— 调用后端 /api/home-hot-topics（20260913h 双社区源）
 * 五指标(A 舆情曝光/B 社区讨论/C 韭菜讨论/D 舆情情感/E 社区情感) + 三路交叉验证 + 情绪标签 + 告警。
 * 社区讨论为双源合并去重：东方财富股吧板块吧（gubaEm）+ 同花顺讨论 API（guba）；两源任一可用即不降级。
 * 热度≠涨跌预测；NLP 词典法存在误差；全部口径以后端 footnotes 为准。 */
const HomeHotTopics = (() => {
  let loading = false;
  let lastLoad = 0;
  let retryTimer = null;
  let retryCount = 0;
  const THROTTLE = 8000;      // 前端 8 秒内不重复请求
  const RETRY_INTERVAL = 30000; // 采集中自动重试间隔
  const RETRY_MAX = 10;

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  const LEVEL_CLS = { '最热': 'lv-hot', '有点挤': 'lv-warm', '热度一般': 'lv-cool' };
  const TAG_CLS = {
    '比谁跑得快': 'tag-run', '极度恐慌': 'tag-panic', '资金拥挤': 'tag-crowd',
    'KOL蜂拥': 'tag-kol', '分化磨盘': 'tag-div', '筹码钝化': 'tag-numb',
  };

  function pctCell(v) {
    if (v == null) return '<span class="htw-dim">--</span>';
    const cls = v > 0 ? 'htw-up' : (v < 0 ? 'htw-down' : 'htw-dim');
    return `<span class="${cls}">${v > 0 ? '+' : ''}${v}%</span>`;
  }

  function rowHtml(r, idx) {
    const alarm = r.alarm ? '<span class="htw-alarm" title="韭菜讨论归一化值≥90 且综合分≥70">⚠️ 韭菜蜂拥</span>' : '';
    const tag = r.tag ? `<span class="htw-tag2 ${TAG_CLS[r.tag] || ''}">${escapeHtml(r.tag)}</span>` : '';
    const level = `<span class="htw-level ${LEVEL_CLS[r.level] || ''}">${escapeHtml(r.level)}</span>`;
    const basis = r.scoreBasisLabel ? `<span class="htw-basis" title="本板块实际参与计分的指标组合">${escapeHtml(r.scoreBasisLabel)}</span>` : '';
    const sub = [];
    sub.push(`舆情A ${r.A.raw}(${r.A.n == null ? '--' : r.A.n})`);
    if (r.B) sub.push(`社区B ${r.B.raw}(${r.B.n == null ? '--' : r.B.n})`);
    if (r.C) sub.push(`韭菜C ${r.C.raw}(${r.C.n == null ? '--' : r.C.n})`);
    sub.push(`舆情看多 ${r.D == null ? '--' : r.D + '%'}`);
    if (r.E != null) sub.push(`社区看多 ${r.E}%`);
    // 20261114c 雪球热度：板块分 + 榜内最热成分股（让板块热度可落到个股）
    if (r.xq && r.xq.score != null) {
      const xqStock = r.xq.topStock ? `(${r.xq.topStock} 第${r.xq.topRank}名)` : '';
      sub.push(`雪球 ${r.xq.score}${xqStock}${r.xq.soloHot ? '·雪球单源热' : ''}`);
    }
    const maxStock = r.maxStock ? `<span class="htw-stock" title="5日主力净流入最大股">${escapeHtml(r.maxStock)}</span>` : '';
    // #036 独立话题标注：从本周自动采集的社区帖本地提炼，只展示、不进综合分、不改排序
    let topicHtml = '';
    if (r.topics && r.topics.list && r.topics.list.length) {
      const chips = r.topics.list.map(t => `<span class="htw-topic">${escapeHtml(t.name)} ${t.hits}</span>`).join('');
      topicHtml = `<div class="htw-topics" title="从本周自动采集的社区帖标题按词典法提炼的话题命中帖数；只标注、不进综合分、存在词典法误差">独立话题 ${chips}<span class="htw-topic-meta">（${r.topics.samples}帖/${r.topics.authors}作者）</span></div>`;
    } else if (r.topics) {
      topicHtml = '<div class="htw-topics htw-topic-thin">独立话题：样本不足，未提炼（不臆造）</div>';
    }
    const rawTip = r.rawScore == null ? '' : `；原综合分 ${r.rawScore}（审计）`;
    return `
      <div class="htw-item${r.alarm ? ' htw-alarm-row' : ''}">
        <div class="htw-rank">${idx + 1}</div>
        <div class="htw-main">
          <div class="htw-title-row">
            <span class="htw-name">${escapeHtml(r.name)}</span>
            ${level}${tag}${alarm}${maxStock}
          </div>
          <div class="htw-sub">${sub.map(escapeHtml).join(' · ')}</div>
          ${topicHtml}
        </div>
        <div class="htw-right">
          <div class="htw-score" title="可用数据合并分${rawTip}"><span class="htw-score-label">综合分</span>${r.score}${basis}</div>
          <div class="htw-market">5日 ${pctCell(r.pct5d)} · 资金 ${r.netPct5d == null ? '--' : (r.netPct5d > 0 ? '+' : '') + r.netPct5d + '%'}</div>
        </div>
      </div>`;
  }

  function render(data) {
    const body = document.getElementById('homeHotTopicsBody');
    if (!body) return;
    const updEl = document.getElementById('homeHotTopicsUpdated');
    const updated = data && data.updated ? new Date(data.updated) : null;
    if (updEl) {
      updEl.textContent = updated ? '更新于 ' + updated.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
    }
    stopRetry();

    // 采集中 / 失败状态
    if (!data || data.ok !== true) {
      const msg = (data && data.message) || '周榜数据尚未就绪。';
      if (data && data.collecting) startRetry();
      body.innerHTML = `<div class="htw-status"><span class="htw-spin"></span>${escapeHtml(msg)}</div>`;
      return;
    }

    const rows = data.rows || [];
    const cp = data.completeness || {};
    const src = data.sources || {};
    const meta = data.meta || {};
    const cov = meta.platformCoverage || src.platformCoverage || null;
    const degrade = meta.degradeMode;
    const covTier = cov ? ({ full: '完整覆盖', partial: '部分覆盖', single: '单平台', none: '无覆盖' }[cov.tier] || cov.tier) : '';
    const covScored = cov ? (cov.scored != null ? cov.scored : cov.available) : 0;
    const covSignal = cov ? (cov.signal || 0) : 0;
    const covAuth = cov ? (cov.auth || 0) : 0;
    const covMissing = cov && cov.missing && cov.missing.length ? cov.missing.join('、') : '无';
    const covSignalNames = cov && cov.signalNames && cov.signalNames.length ? `（${cov.signalNames.join('、')}）` : '';
    const covAuthNames = cov && cov.authNames && cov.authNames.length ? `（${cov.authNames.join('、')}）` : '';
    const covDetail = `可计分 ${covScored}/${cov ? cov.total : 0}（${escapeHtml(covTier)}） · 仅信号 ${covSignal}${escapeHtml(covSignalNames)} · 待授权 ${covAuth}${escapeHtml(covAuthNames)}`;
    const notice = data.status === 'refreshing'
      ? '<div class="htw-notice">🔄 后台正在重新采集今日数据，本列表先用已保存数据计算；完成后自动更新。</div>'
      : '';
    const coverageHtml = cov && cov.degraded
      ? `<div class="htw-notice htw-notice-warn">⚠️ 本周数据源覆盖：${covDetail}，未计分：${escapeHtml(covMissing)}。未计分平台不补 0、不进入计分分母；历史比较只在相同覆盖集合下有效。</div>`
      : (cov ? `<div class="htw-notice">本周数据源覆盖：${covDetail}，未计分：${escapeHtml(covMissing)}。</div>` : '');
    const degradeHtml = degrade
      ? '<div class="htw-notice htw-notice-warn">⚠️ 社区讨论通道（东方财富股吧 + 同花顺讨论）本周均不可用，社区类指标(B/E)缺失，当前只按可用 A/D 计分（A×0.8+D×0.2；D 也缺失时仅 A）。</div>'
      : '';

    if (!rows.length) {
      body.innerHTML = `<div class="ai-empty">${escapeHtml(data.message || '本周暂无可统计数据。')}</div>`;
      return;
    }

    const list = rows.map((r, i) => rowHtml(r, i)).join('');
    const completeness = cp.collectedDays != null
      ? `<span class="htw-chip">${escapeHtml(cp.status || '数据累积中')}（${cp.collectedDays}/${cp.expectedDays} 天）</span>`
      : '';
    const srcChips = [
      `<span class="htw-chip">舆情快讯: ${escapeHtml(src.news || '--')}</span>`,
      `<span class="htw-chip">社区讨论: 东财股吧 ${escapeHtml(src.gubaEm || '--')}（${escapeHtml(src.gubaEmBoards || '--')}）· 同花顺 ${escapeHtml(src.guba || '--')}（${escapeHtml(src.gubaBoards || '--')}）</span>`,
      `<span class="htw-chip">5日资金流: ${escapeHtml(src.market || '--')}</span>`,
      `<span class="htw-chip">雪球热度: ${escapeHtml(src.xq || '--')}（${escapeHtml(src.xqBoards || '--')} 板块 / 榜内 ${escapeHtml(src.xqRows || '--')} 只）</span>`,
      cov ? `<span class="htw-chip${cov.degraded ? ' htw-chip-warn' : ''}">本周平台: 可计分 ${covScored}/${cov.total} · 仅信号 ${covSignal} · 待授权 ${covAuth}${cov.degraded ? ' · 降级' : ''}</span>` : '',
    ].join('');
    // #037 同覆盖集历史基线：只有覆盖集合相同的两周才比较，不同则如实标注不可比
    let baselineHtml = '';
    const bl = data.baseline;
    if (bl) {
      if (bl.comparable) {
        const s = bl.summary || {};
        baselineHtml = `<div class="htw-notice">同口径周环比（覆盖集合相同）：上涨 ${s.up || 0} · 下跌 ${s.down || 0} · 持平 ${s.flat || 0} · 新进 ${s.added || 0}，共 ${s.total || 0} 板块。仅覆盖集合一致时比较。</div>`;
      } else {
        baselineHtml = `<div class="htw-notice htw-notice-warn">周环比：${escapeHtml(bl.reason || '覆盖口径不同，不可比')}。</div>`;
      }
    }
    // #038 源健康告警：连续失败达阈值的源明确标注，不静默用旧数据冒充当日
    let healthHtml = '';
    const h = data.health;
    if (h && h.degraded && h.alerts && h.alerts.length) {
      healthHtml = `<div class="htw-notice htw-notice-warn">⚠️ 数据源连续异常：${h.alerts.map(a => `${escapeHtml(a.source)}（连续 ${a.streak} 天，当前 ${escapeHtml(a.status)}）`).join('；')}。相关来源已降级，不代表当日无数据。</div>`;
    }
    const foot = ((data.footnotes || []).map(f => `<div class="htw-foot-line">${escapeHtml(f)}</div>`)).join('');
    const more = data.rowsTotal > rows.length ? `<div class="htw-foot-line">共 ${data.rowsTotal} 个板块有数据，当前显示前 ${rows.length} 名。</div>` : '';

    body.innerHTML = `${notice}${coverageHtml}${degradeHtml}${healthHtml}${baselineHtml}
      <div class="htw-meta">${completeness}${srcChips}</div>
      ${list}${more}
      <div class="htw-foot">${foot}</div>`;
  }

  // ---------- 采集中自动重试 ----------
  function startRetry() {
    stopRetry();
    retryCount = 0;
    retryTimer = setInterval(() => {
      retryCount++;
      if (retryCount > RETRY_MAX) { stopRetry(); return; }
      load(false, true);
    }, RETRY_INTERVAL);
  }
  function stopRetry() {
    if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
  }

  async function load(force, isAuto) {
    const now = Date.now();
    if (loading) return;
    if (!force && !isAuto && now - lastLoad < THROTTLE) return;
    loading = true;
    lastLoad = now;
    const body = document.getElementById('homeHotTopicsBody');
    if (body && !body.querySelector('.htw-item') && !isAuto) {
      body.innerHTML = '<div class="ai-empty">正在加载板块舆情热度周榜…</div>';
    }
    try {
      const resp = await fetch('/api/home-hot-topics' + (force ? '?refresh=1' : ''));
      const data = await resp.json();
      render(data);
      if (window.ExamFieldRenderers) window.ExamFieldRenderers.refreshField('M015', '', '').catch(() => {});
    } catch (e) {
      if (body) body.innerHTML = `<div class="ai-empty">周榜加载失败：${escapeHtml(e.message)}</div>`;
    } finally {
      loading = false;
    }
  }

  function refresh() { return load(true); }

  function bind() {
    const btn = document.getElementById('homeHotTopicsRefresh');
    if (btn && !btn.dataset.bound) {
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => refresh());
    }
  }

  return { load, refresh, bind };
})();
