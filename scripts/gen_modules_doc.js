// scripts/gen_modules_doc.js — 第 135 条 P0：由 exam/modules.json 再生《02-附录A-全量模块归类表.md》（文档快照，不手改）
// 规则：§三 逐项清单全部来自 modules.json（moduleId / state / page / titleAnchor / title / aiInvolvement / externalFeed / note）；
//       §一 / §四 / §五 为固定说明（随 07 v1 口径），§二 计数由 modules.json 实时计算。
// 用法：node scripts/gen_modules_doc.js [--check]   --check = 只比对不写（附录A 与 modules.json 不一致则 exit 1）
// 零 LLM。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const MODS = path.join(ROOT, 'exam', 'modules.json');
const DOC = path.join(ROOT, 'dialogue', '135-试卷化方案', '02-附录A-全量模块归类表.md');

const STATE_LABEL = {
  done_ext: (m) => `外（已完成试卷化外包（标外）${m.examId ? ' examId=' + m.examId : ''}）`,
  partial: '部（部分完成·待完成外包（当前不标））',
  mixed: '混（永久混合（不标））',
  suggest: '建（建议外包（待出题，当前不标））',
  unsuitable: '禁（不适合外包）',
  local: '本（不需要外包·纯本地（标本））',
  nontopic: '非（不需要外包·运维/自记/设置（非题））',
  hidden: '隐（隐藏/异常回退（正常运行时不可见））',
};
const badgeOf = (s) => (s === 'done_ext' ? '外' : s === 'local' ? '本' : '不标');

function build(modules, modsSha, now) {
  const cnt = {}; modules.forEach((m) => { cnt[m.state] = (cnt[m.state] || 0) + 1; });
  const by = (...s) => modules.filter((m) => s.includes(m.state));
  const vis = modules.filter((m) => m.state !== 'hidden').length;
  const hid = modules.filter((m) => m.state === 'hidden');
  const L = [];
  L.push(`# 02-附录A：全量模块归类表（模块台账，脚本再生快照）`);
  L.push('');
  L.push(`归属：提案方豆包建档；性质：**本地确定性台账（不是外包题，不调外部 AI）**；维护：\`exam/modules.json\` 是运行时唯一真源（只由 \`lib/examLedger.js\` 的 \`setModuleState()\` / \`setFieldApproval()\` 写），本表由 \`scripts/gen_modules_doc.js\` 再生、**不手改**。`);
  L.push(`数据源：\`exam/modules.json\`（sha256=${modsSha}；${modules.length} 条登记 = 可见 ${vis} + 隐藏 ${hid.length}）；再生时间：${now}。本快照按 07-最终方案.md v1 H1/H3 口径：M006/M015 字段级外包试点（仅 extRead，整卡不标）、动态 h3 一律容器选择器、M034=「关键财务指标」；另附后端 AI 任务 ↔ 卡片映射（§四，不单独计数）。`);
  L.push('');
  L.push('## 一、口径说明');
  L.push('- **登记单位**：用户可见的卡片/页面区块；同一卡片内的内嵌 AI 归到父卡片行（不另立裸任务行），后端任务映射见 §四。');
  L.push('- **状态（`exam/modules.json` 的 `state`，唯一真源；本表为其文档快照）**：`done_ext`=已完成试卷化外包（标「外」）；`partial`=已列入外包计划/通道、尚未完成回填（当前不标，验收通过→`done_ext`；**仅有一份外包清单不算**；M038 本期不排期）；`mixed`=永久混合（始终不标；**M006/M015 为字段级外包文字解读试点：只回填 `extRead` 文本块，走同一卷子/校验/阅卷/回填链路，打分/排名/判断仍归本地，整卡不标**）；`suggest`=建议外包（未外包，不标）；`unsuitable`=不适合外包（不标）；`local`=不纳入外包、**且卡片内无任何模型参与**（标「本」）；`nontopic`=运维/自记/设置（不标、不触发未登记告警，不渲染徽标）；`hidden`=**隐藏/异常回退**（M020–M022，决策页正常运行时被 `#sdOriginalWrap` 隐藏；不计入可见模块数、不排期、不标不告警）。');
  L.push('- **titleAnchor 取法（07 H3）**：`h3-text` = index.html 静态 h3 纯文本（clone 后剔除内嵌 `<a>`/`<button>`/`.btn`/`[role=button]` 子树，去首尾空白、压缩连续空白）；任何运行时文案或含子控件的 h3 一律用稳定容器选择器（`selector` / `js-h3`），由 `scripts/audit_modules.js` 从真实 DOM / JS 模板对账，不手抄。');
  L.push('- `logicModel.js` 67 模块=前端静态说明树；`moduleSync.js` 14=后端缓存联动图；`modelPolicy.js` 19=AI 任务登记（第144条已退役 deep_summary）；三者与本台账口径不同（详见 §四映射）。');
  L.push('');
  L.push('## 二、分类汇总');
  L.push(`- 已完成试卷化外包（done_ext，标「外」）：**${cnt.done_ext || 0} 项**`);
  L.push(`- 部分完成·待完成外包（partial，当前不标）：**${cnt.partial || 0} 项**：${by('partial').map((m) => `${m.title} ${m.moduleId}${m.scheduleNote ? '（' + m.scheduleNote + '）' : ''}`).join('、')}`);
  L.push(`- 永久混合（mixed，始终不标）：**${cnt.mixed || 0} 项**：${by('mixed').map((m) => `${m.title.replace(/（.*$/, '')} ${m.moduleId}`).join('、')}${by('mixed').some((m) => m.fieldApprovals) ? '（其中 ' + by('mixed').filter((m) => m.fieldApprovals).map((m) => m.moduleId).join('/') + ' 为字段级外包文字解读试点、整卡不标）' : ''}`);
  L.push(`- 建议外包（suggest，当前不标）：**${cnt.suggest || 0} 张卡**（P2/P3 排期见 02 §3；凡卡片内嵌任何 AI 调用的都不标「本」）`);
  L.push(`- 不适合外包（unsuitable）：**${cnt.unsuitable || 0} 项**：${by('unsuitable').map((m) => `${m.title} ${m.moduleId}`).join('、')}`);
  L.push(`- 不需要外包：纯本地（local，标「本」）**${cnt.local || 0} 项** + 运维/自记/设置（nontopic，不标）**${cnt.nontopic || 0} 项** + 隐藏/异常回退（hidden，不标不告警）**${cnt.hidden || 0} 项**`);
  L.push(`- 合计登记：**${modules.length} 条 = 可见 ${vis} + 隐藏 ${hid.length}**；分类计数 本 ${cnt.local || 0} / 建 ${cnt.suggest || 0} / 部 ${cnt.partial || 0} / 混 ${cnt.mixed || 0} / 非 ${cnt.nontopic || 0} / 禁 ${cnt.unsuitable || 0} / 隐 ${cnt.hidden || 0} = ${modules.length}；**现状「外」标 = ${cnt.done_ext || 0}**`);
  L.push('');
  L.push('## 三、逐项清单');
  const is38 = (m) => m.anchorKind === 'js-h3' && ['个股·行业分析', '个股·基本面', '个股·深度分析'].includes(m.page);
  const SUBS = [
    ['3.1 首页 / 个股·简介 / 技术面 / 基本面 / 深度分析', (m) => !is38(m) && ['首页', '个股页顶部', '个股页上方常驻', '个股·简介', '个股·技术面', '个股·基本面', '个股·深度分析'].includes(m.page)],
    ['3.2 个股·行业分析', (m) => m.page === '个股·行业分析' && !is38(m)],
    ['3.3 个股·资金量能', (m) => m.page === '个股·资金量能'],
    ['3.4 个股·记录 / 全局弹窗', (m) => m.page === '个股·记录/全局弹窗'],
    ['3.5 动态 tab 与动态块（无 h3 或 JS 渲染 h3）', (m) => ['个股·股东分析', '个股·每日复盘', '个股·资料库', '个股·亮点/雷点 tab', '个股·个股记录'].includes(m.page)],
    ['3.6 独立页面（public/*.html）', (m) => m.page.startsWith('独立页')],
    ['3.7 决策页 G2', (m) => m.page === '决策页 G2'],
    ['3.8 JS 注入 h3 的可见卡片', is38],
  ];
  for (const [title, pred] of SUBS) {
    const rows = modules.filter(pred);
    if (!rows.length) continue;
    L.push(`### ${title}`);
    L.push('| moduleId | 归类 | 页面/位置（titleAnchor） | 标题/块 | 有 AI 参与 | 已有外部供料 | 依据 |');
    L.push('|---|---|---|---|---|---|---|');
    for (const m of rows) {
      const lab = STATE_LABEL[m.state];
      const cat = typeof lab === 'function' ? lab(m) : lab;
      const anchor = m.anchorKind === 'none' ? `${m.page}（无独立卡片）` : `${m.page}（${m.titleAnchor}${m.anchorKind !== 'h3-text' ? '；' + m.anchorKind : ''}）`;
      let ai = m.aiInvolvement || '—';
      if (m.fieldApprovals) ai = '本地 AI：否（确定性引擎）；外部字段级：是（P2，仅 extRead，字段级外包试点·整卡不标）';
      const note = [m.note || '', m.scheduleNote ? '【' + m.scheduleNote + '】' : '', m.fieldApprovals ? '【字段级外包试点（整卡不标）；徽标=' + badgeOf(m.state) + '】' : ''].filter(Boolean).join(' ');
      L.push(`| ${m.moduleId} | ${cat} | ${anchor} | ${m.title} | ${ai} | ${m.externalFeed || '无'} | ${note} |`);
    }
    L.push('');
  }
  L.push('- 决策页动态渲染的 sd-h 小标题（newStockDecision.js）属 M112 决策页整体（mixed 不标），不另立行；');
  L.push('- 各卡片「⚠️ 数据加载失败/取数较慢」类空态/错误态 h3（app.js）为错误提示态，不计入台账（audit_modules 显式 allowlist）；');
  L.push('- notes.js「编辑记录/新建记录」为 M124 的编辑弹窗，不另立行；markdown 渲染动态 h3 不计入。');
  L.push(`- **隐藏项说明**：${hid.map((m) => `${m.moduleId} ${m.title}`).join(' / ')} 位于 \`#tab-overview\` 内，被 \`newStockDecision.js\` 移入 \`#sdOriginalWrap\` 并 \`display:none\`；仅 \`showDegrade\` 或手动 \`restoreOverview\` 时可见。hidden 项不渲染徽标、不触发未登记告警、不计入可见模块数。`);
  L.push('');
  L.push('## 四、后端 AI 任务 ↔ 可见卡片映射（不单独计数；共 19 登记 + 2 未登记 callLLM）');
  L.push('| AI 任务 / 调用点 | 登记情况 | 渲染/归属 moduleId | 当前卡片状态 |');
  L.push('|---|---|---|---|');
  const MAP = [
    ['stock_review 个股每日复盘', 'modelPolicy', 'M099', 'partial（P0.5 首个外标）'],
    ['daily_review 大盘每日复盘', 'modelPolicy', 'M104', 'suggest（P2）'],
        ['research_summary 研报总结', 'modelPolicy', 'M064', 'suggest（P2）'],
    ['announcement_summary 公告总结', 'modelPolicy', 'M065', 'suggest（P2）'],
    ['augment_local / augment_web 公司资料补全', 'modelPolicy（2）', '无当前可见卡片（aiAugmentBody 已移除；app.js 安全退出）', '不计入台账（v7 删除幽灵 M101）'],
    ['event_triage / event_heat / event_verify 事件引擎', 'modelPolicy（3）', '无独立可见卡片（后台事件引擎）', 'unsuitable（不对外包、不标）'],
    ['hot_price_change / hot_topics 个股热点', 'modelPolicy（2）', 'M004', 'suggest（P2）'],
    ['market_overview 大盘三段解读', 'modelPolicy', 'M010（内嵌「AI 解读」）', 'suggest（P2）'],
    ['market_industry 行业指数 AI', 'modelPolicy', 'M079（内嵌「AI 联网获取」）', 'suggest（P2）'],
    ['change_attribution 财务变化归因', 'modelPolicy', 'M039 等 3 卡内嵌归因', 'suggest（P2）'],
    ['earnings_read 财报解读', 'modelPolicy', 'M038', 'partial（本期不排期）'],
    ['valuation 估值分析', 'modelPolicy', 'M037（「✨ AI 估值」）', 'suggest（P2）'],
    ['cpi_food CPI 食品烟酒子项抓取', 'modelPolicy', '后台数据抓取（无独立可见卡片）', 'suggest（数据抓取型，待评估；不单独标徽）'],
    ['company_deep_web / company_deep_local 公司深度', 'modelPolicy（2）', 'M021（位于隐藏区）', 'hidden（正常运行时不可见，移出 P2、不排期；登记保留）'],
    ['augmentStock.analyzeAspects 最大亮点/雷点', '未登记 callLLM', 'M008（P2 外包后卡片停用本地调用）+ M124（按钮保留本地 AI；端点不删除）', 'suggest（P2；M124 mixed 不标）'],
    ['capitalCardSummary 量能整页总结（第144条已删除本地生成链）', '已下线（原未登记 callLLM）', 'M083（只读旧缓存）', 'done_ext（143 迁移；144 清理本地生成后只读）'],
['techCardSummary 技术面整页总结（第144条已删除本地生成链）', '已下线（原未登记 callLLM）', 'M023（只读旧缓存）', 'done_ext（143 迁移；144 清理本地生成后只读）'],
['industryProsperityAnalysis 行业景气度', '未登记 callLLM', 'M080', 'suggest（P2）'],
  ];
  MAP.forEach((r) => L.push('| ' + r.join(' | ') + ' |'));
  L.push('');
  L.push('- M036（原 deep_summary 个股全卡片总结）、M083、M023 的本地生成链已于第 144 条清理（模型登记与三个本地 POST 同步删除），三张卡只保留 GET 只读旧缓存；M036 不再对应后端 AI 任务。');
  L.push('## 五、维护规则');
  L.push('- 本表为工作台本地台账的**文档快照**：`exam/modules.json` 为运行时唯一真源（只由后端 `lib/examLedger.js` 的 `setModuleState()` / `setFieldApproval()` 写，文件锁 + 幂等 + 两阶段 state-log）；本表由 `scripts/gen_modules_doc.js` 再生、不手改；`scripts/audit_modules.js` 做「本表 ↔ modules.json ↔ 真实 DOM/JS 模板」三方一致性对账。');
  L.push('- 未登记可见模块默认不标并告警；`nontopic` / `unsuitable` / `hidden` 仅在台账登记、不渲染徽标、不触发误报。');
  L.push('- **双向对账（P0）**：`audit_modules.js` 静态扫描 `index.html` 全部 h3（含 3 隐藏）+ `public/js/*.js` 中 `<h3>` 模板 + 选择器清单 + 显式 allowlist（sd-h 归 M112、空态/错误态 h3、notes 弹窗 h3、markdown 动态 h3），生成 DOM 候选清单与本表双向核对；幽灵项守卫：`suggest` / `partial` / `local` 的每个 moduleId 必须能定位到当前 DOM/JS 模板；`local` 条目卡片内不得含 callLLM / `/api/ai/` 调用点；「JS h3 模板组数」一律以扫描实测为准，不手写数字。');
  L.push('- 状态迁移写入者与顺序见 02 §2.4 + 07 v1（`setModuleState()` 唯一写、幂等键含 `reviewRound`、两阶段 state-log、启动 `reconcileStateLog()`、09:20 reaper；TTL 到期由后端 reaper 写，前端只读降级不写）。');
  L.push('');
  return L.join('\n');
}

const raw = fs.readFileSync(MODS);
const modsSha = crypto.createHash('sha256').update(raw).digest('hex');
const doc = build(JSON.parse(raw).modules, modsSha, require('../lib/localDate').localDateTime(new Date()) + '（北京时间）');
if (process.argv.includes('--check')) {
  const cur = fs.existsSync(DOC) ? fs.readFileSync(DOC, 'utf8') : '';
  // 比对时忽略再生时间行
  const strip = (s) => s.replace(/再生时间：[^\n]*/, '');
  if (strip(cur) !== strip(doc)) { console.error('[gen_modules_doc] 附录A 与 modules.json 不一致（需再生）'); process.exit(1); }
  console.log('[gen_modules_doc] 附录A 与 modules.json 一致');
} else {
  fs.writeFileSync(DOC, doc);
  console.log('[gen_modules_doc] 已再生', path.relative(ROOT, DOC), doc.split('\n').length, '行');
}
