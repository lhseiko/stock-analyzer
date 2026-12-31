/**
 * scripts/test_model_policy.js — AI 模型使用规范回归（任务卡 #054，20261126a）
 * ==================================================================================
 * 守住 6 条硬约束：
 *   ① 注册表覆盖全部 19 个调用点（7 本地 / 12 联网；第 144 条已退役 deep_summary）
 *   ② needsWeb:true 必须写 webJustification（判据 A/B + 证据），否则视为缺陷
 *   ③ 本地任务必须有 ctxBudget 与 qualityGate.minChars
 *   ④ local-first：未登记任务默认本地（禁止静默升级到联网模型）
 *   ⑤ 复盘两处已接线（resolveTask + 主调用 webSearch 取自注册表 + 失败回退）
 *   ⑥ 规范文档存在，且联网豁免清单行数与 webExemptions() 一致
 *
 * 跨平台：路径统一 path.join，不写死分隔符。
 */
'use strict';

const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
let pass = 0;
const fails = [];

function ok(cond, label) {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fails.push(label); console.log('  ✗ ' + label); }
}
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function group(title) { console.log('\n' + title); }

const policy = require(path.join(ROOT, 'lib', 'ai', 'modelPolicy.js'));

/* ══════════════ §1 注册表完整性 ══════════════ */
group('§1 注册表完整性');
{
  const audit = policy.auditRegistry();
  ok(audit.total === 19, `登记 19 个调用点（实际 ${audit.total}）`);
  ok(audit.localCount === 7, `本地推理 7 个（实际 ${audit.localCount}）`);
  ok(audit.webCount === 12, `必须联网 12 个（实际 ${audit.webCount}）`);
  ok(!Object.prototype.hasOwnProperty.call(policy.TASKS, 'deep_summary'), '第 144 条：deep_summary 不得再登记（本地生成链已删除）');
  ok(audit.ok === true, 'auditRegistry 无缺陷：' + (audit.ok ? '通过' : audit.problems.join('; ')));
  ok(policy.DEFAULT_LOCAL_CTX_BUDGET > 0, '本地默认上下文预算已定义');

  // 每个联网任务都必须有关键字与证据
  const webIds = Object.keys(policy.TASKS).filter(id => policy.TASKS[id].needsWeb === true);
  ok(webIds.length === 12, '联网任务枚举 12 个');
  ok(webIds.every(id => {
    const j = policy.TASKS[id].webJustification;
    return j && ['A', 'B'].includes(j.rule) && String(j.evidence || '').trim().length > 0;
  }), '每个联网任务都写明判据 A/B 与具体证据');

  // 每个本地任务都必须有预算与质量线
  const localIds = Object.keys(policy.TASKS).filter(id => policy.TASKS[id].needsWeb !== true);
  ok(localIds.length === 7, '本地任务枚举 7 个');
  ok(localIds.every(id => {
    const t = policy.TASKS[id];
    return Number.isFinite(t.ctxBudget) && t.ctxBudget > 0 &&
      t.qualityGate && Number.isFinite(t.qualityGate.minChars);
  }), '每个本地任务都有 ctxBudget 与 qualityGate.minChars');

  // 登记表里的代码位置文件必须真实存在
  ok(Object.keys(policy.TASKS).every(id => {
    const site = policy.TASKS[id].site || '';
    const file = site.split(':')[0];
    return fs.existsSync(path.join(ROOT, file));
  }), '登记表里所有 site 指向的源文件都存在');
}

/* ══════════════ §2 策略解析（local-first） ══════════════ */
group('§2 策略解析与 local-first');
{
  const cfg = { provider: 'qwen', modelWeb: 'qwen4-max', modelLocal: 'decision-model' };

  // 复盘：本地优先、不联网
  const sr = policy.resolveTask('stock_review', cfg);
  ok(sr.model === 'decision-model', '个股复盘 → modelLocal（decision-model）');
  ok(sr.webSearch === false, '个股复盘 → 关闭联网');
  ok(sr.isLocal === true, '个股复盘 → 标记为本地');
  ok(sr.registered === true, '个股复盘 → 已登记');

  const dr = policy.resolveTask('daily_review', cfg);
  ok(dr.model === 'decision-model' && dr.webSearch === false, '大盘复盘 → 本地且不联网');
  ok(dr.ctxBudget >= 12000, '大盘复盘上下文预算 ≥ 1.2 万字符（避免被守卫误升级）');

  // 联网任务
  const val = policy.resolveTask('valuation', cfg);
  ok(val.model === 'qwen4-max' && val.webSearch === true, '估值分析 → modelWeb 且开启联网');
  ok(val.ctxBudget === 0, '联网任务不设本地上下文预算');

  // 内置兜底：未配 modelLocal 时退回 modelWeb，但仍不联网
  const noLocal = policy.resolveTask('stock_review', { modelWeb: 'qwen4-max', modelLocal: '' });
  ok(noLocal.model === 'qwen4-max' && noLocal.webSearch === false && noLocal.isLocal === false,
    '未配本地模型 → 退回 modelWeb 但保持不联网（内置兜底）');

  // 未登记任务：local-first 兜底，绝不静默走联网
  const unknown = policy.resolveTask('brand_new_task', cfg);
  ok(unknown.registered === false, '未登记任务 → 标记 registered:false');
  ok(unknown.model === 'decision-model' && unknown.webSearch === false,
    '未登记任务 → 默认本地且不联网（local-first 硬约束）');
}

/* ══════════════ §3 失败回退 ══════════════ */
group('§3 失败回退策略');
{
  const cfg = { modelWeb: 'qwen4-max', modelLocal: 'decision-model' };
  const localPick = policy.resolveTask('stock_review', cfg);
  ok(policy.fallbackModel(cfg, localPick) === 'qwen4-max', '本地模型失败 → 可回退 modelWeb');
  ok(localPick.fallback === 'web-retry-once', '默认回退策略为 web-retry-once');

  const webPick = policy.resolveTask('valuation', cfg);
  ok(policy.fallbackModel(cfg, webPick) === null, '已经是联网模型的任务不设回退（避免无意义重试）');

  const noLocal = policy.resolveTask('stock_review', { modelWeb: 'qwen4-max', modelLocal: '' });
  ok(policy.fallbackModel({ modelWeb: 'qwen4-max' }, noLocal) === null, '本地为空时无可回退（同一个模型不重试）');
}

/* ══════════════ §4 输出质量自检 ══════════════ */
group('§4 输出质量自检 qaCheck');
{
  const gate = { minChars: 900 };

  const good = '# 复盘\n\n' + '今天指数震荡回落，资金流向防御板块。'.repeat(80);
  ok(policy.qaCheck(good, gate).ok === true, '正常长文 → 通过');

  const short = '太短了';
  const q1 = policy.qaCheck(short, gate);
  ok(q1.ok === false && q1.issues.some(i => i.code === 'SHORT'), '明显偏短 → 命中 Q1 结构失败');

  const objLeak = '输出里混进了 [object Object] 这种东西' + '。'.repeat(900);
  const q2 = policy.qaCheck(objLeak, gate);
  ok(q2.ok === false && q2.issues.some(i => i.code === 'OBJ_LEAK'), '[object Object] → 命中 Q2 事实失败');

  const undef = '板块数据 undefined，涨跌幅为空' + '。'.repeat(900);
  const q2b = policy.qaCheck(undef, gate);
  ok(q2b.ok === false && q2b.issues.some(i => i.code === 'UNDEFINED'), 'undefined → 命中 Q2 事实失败');

  const repeat = ('这只股票今天放量下跌，主力资金明显流出，短期承压。\n').repeat(4) + '。'.repeat(900);
  const q3 = policy.qaCheck(repeat, gate);
  ok(q3.ok === false && q3.issues.some(i => i.code === 'REPEAT'), '连续复读同一行 → 命中 Q3 覆盖失败');

  ok(policy.qaCheck('', gate).ok === false, '空输出 → 直接判不通过');
}

/* ══════════════ §5 已接线：复盘两处按 local-first 取 modelLocal ══════════════ */
group('§5 接线校验（20261126b：个股/大盘复盘切 modelLocal）');
{
  ok(Array.isArray(policy.WIRED_TASKS) && policy.WIRED_TASKS.length === 2,
    `已接线任务 2 个（实际 ${policy.WIRED_TASKS.length}）`);
  ok(policy.WIRED_TASKS.includes('stock_review') && policy.WIRED_TASKS.includes('daily_review'),
    'WIRED_TASKS 恰为复盘两处（stock_review / daily_review）');
  ok(policy.WIRED_TASKS.every(id => !!policy.TASKS[id]),
    'WIRED_TASKS 里的 id 必须都能在登记表中找到（防拼写错）');

  // 源码静态断言：防有人把复盘取模型改回 'web'（那会白耗联网模型额度）
  const sr = read('lib/stockReview.js');
  ok(sr.includes("pickModelFor(cfg, 'local')"), '个股复盘：主调用取 modelLocal（local-first）');
  ok(sr.includes('webSearch: false'), '个股复盘：仍显式关闭联网');
  ok(!sr.includes('decision-model'), '个股复盘：源码不出现 decision-model');

  const dr = read('lib/reviewLlm.js');
  ok(dr.includes("pickModelFor(cfg, 'local')"), '大盘复盘：主调用取 modelLocal（local-first）');
  ok(dr.includes('webSearch: false'), '大盘复盘：仍显式关闭联网');
  ok(!dr.includes('decision-model'), '大盘复盘：源码不出现 decision-model');

  // 解析结果必须真的落在 modelLocal（两者不同名时不得串到 modelWeb）
  const cfg2 = { modelWeb: 'WEB-MODEL', modelLocal: 'LOCAL-MODEL' };
  const p1 = policy.resolveTask('stock_review', cfg2);
  ok(p1.model === 'LOCAL-MODEL' && p1.webSearch === false && p1.isLocal === true,
    'resolveTask：个股复盘 → modelLocal 且不联网');
  const p2 = policy.resolveTask('daily_review', cfg2);
  ok(p2.model === 'LOCAL-MODEL' && p2.webSearch === false,
    'resolveTask：大盘复盘 → modelLocal 且不联网');
  const p3 = policy.resolveTask('stock_review', { modelWeb: 'WEB-MODEL', modelLocal: '' });
  ok(p3.model === 'WEB-MODEL', 'modelLocal 为空 → 回退 modelWeb（不产生空模型）');
  ok(policy.fallbackModel(cfg2, p1) === 'WEB-MODEL', '本地模型失败 → 可回退 modelWeb 重试（仍不联网）');

  ok(policy.TASKS.stock_review.needsWeb === false, '登记表：个股复盘判定无需联网');
  ok(policy.TASKS.daily_review.needsWeb === false, '登记表：大盘复盘判定无需联网');
}

/* ══════════════ §6 规范文档 ══════════════ */
group('§6 规范文档与豁免清单');
{
  const docPath = path.join(ROOT, 'docs', 'ai-model-policy.md');
  ok(fs.existsSync(docPath), 'docs/ai-model-policy.md 存在');

  const doc = read('docs/ai-model-policy.md');
  ok(doc.includes('判据 A'), '文档写明判据 A（本地无源）');
  ok(doc.includes('判据 B'), '文档写明判据 B（需外部共识）');
  ok(doc.includes('local-first'), '文档写明 local-first 原则');
  ok(doc.includes('质量明显不行'), '文档写明「质量明显不行」的判定线');
  ok(doc.includes('先查数据'), '文档写明「先查数据再怪模型」');
  ok(doc.includes('联网豁免清单'), '文档含联网豁免清单章节');

  // 豁免清单行数必须与注册表一致（防止文档与代码漂移）
  const rows = doc.split(/\r?\n/).filter(l => /^\|\s*`[a-z_]+`\s*\|\s*2026\d{4}\s*\|/.test(l));
  ok(rows.length === policy.webExemptions().length,
    `豁免清单行数（${rows.length}）等于注册表联网任务数（${policy.webExemptions().length}）`);

  const missing = policy.webExemptions().filter(e => !doc.includes('`' + e.id + '`'));
  ok(missing.length === 0, '12 个联网任务都在文档里留痕' + (missing.length ? '（缺：' + missing.map(m => m.id).join(',') + '）' : ''));
}

/* ══════════════ 汇总 ══════════════ */
console.log('\n' + '='.repeat(52));
if (fails.length) {
  console.log(`model_policy: ${pass} 通过 / ${fails.length} 失败`);
  fails.forEach(f => console.log('  ✗ ' + f));
  process.exit(1);
}
console.log(`model_policy: ${pass} 通过 / 0 失败`);
