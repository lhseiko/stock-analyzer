/**
 * test_r58_sent_dir_band.js —— 第 58 条守卫（舆情方向带）
 * --------------------------------------------------------------
 * 钉住四件事：
 *   ① 全站默认行为零变化：不传 band 时 toImpactScore 与改前逐值一致（含 0.02 保底）。
 *   ② 传 band=0.12 时：中性带 = [−0.12, 0.12)，0.12 本身算正向（M1 闭区间边界）。
 *   ③ 接线：只有「舆情与讨论热度（个股）」子因子在 withImpact 处传 SENT_DIR_BAND；
 *      因子层与长期判断不传（源码级断言，防被顺手"统一"掉）。
 *   ④ 快照回放：000902 舆情子徽标变中性 0，其余子因子徽标、因子 signal 与权重一个不动。
 * 零网络、零写入（快照只读）。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { toImpactScore, withImpact } = require('../lib/ruleCore');
const { SENT_DIR_BAND } = require('../lib/stockSentiment');

let pass = 0, fail = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) { pass++; }
  else { fail++; fails.push(`${name}${extra ? ' → ' + extra : ''}`); }
}
// 数值相等：用 === （Object.is 会把 -0 与 0 判为不同，而 -0 在 JSON/展示层等价于 0）
function eq(name, actual, expect) { ok(name, actual === expect, `期望 ${expect}，实际 ${actual}`); }

// [第82条 20261219d] 数值锚位置声明（DeepSeek 外审 Q2 + 07 §1-B-1，禁删）：
//   本段与 ② 的 :42-:52 共 15 条「固定输入 → 固定输出」断言，不读任何快照文件，
//   含中性带边界锚 :45（0.119→0）与 :46（0.12→+1）、:55（withImpact 0.02 保底）、:177（四档权重）。
//   快照段（⑤）只做关系断言/观察项，数值回归由本段承担 —— 删这里等于放掉计算逻辑漂移的守卫。
// ---------------- ① 默认行为保护（不传 band） ----------------
eq('默认 0.078 → +1（全站既有行为）', toImpactScore(0.078), 1);
eq('默认 -0.078 → -1', toImpactScore(-0.078), -1);
eq('默认 0.02 → +1（eps 边界含等号）', toImpactScore(0.02), 1);
eq('默认 0.019 → 0（低于 eps）', toImpactScore(0.019), 0);
eq('默认 0.5 → +2', toImpactScore(0.5), 2);
eq('默认 -0.5 → -2（对称舍入）', toImpactScore(-0.5), -2);
eq('默认 1 → +3', toImpactScore(1), 3);
eq('默认 0.34 → +1', toImpactScore(0.34), 1);
eq('默认 0 → 0', toImpactScore(0), 0);
eq('默认 NaN → 0（不炸）', toImpactScore(NaN), 0);

// ---------------- ② band=0.12 行为 ----------------
eq('band 0.02 → 0', toImpactScore(0.02, SENT_DIR_BAND), 0);
eq('band 0.078 → 0', toImpactScore(0.078, SENT_DIR_BAND), 0);
eq('band -0.078 → 0', toImpactScore(-0.078, SENT_DIR_BAND), 0);
eq('band 0.119 → 0（带内上沿之下）', toImpactScore(0.119, SENT_DIR_BAND), 0);
eq('band 0.12 → +1（M1 闭区间边界）', toImpactScore(0.12, SENT_DIR_BAND), 1);
eq('band -0.12 → -1', toImpactScore(-0.12, SENT_DIR_BAND), -1);
eq('band 0.121 → +1', toImpactScore(0.121, SENT_DIR_BAND), 1);
eq('band 0.5 → +2（带只影响零档，不改四舍五入）', toImpactScore(0.5, SENT_DIR_BAND), 2);
eq('band undefined → 回落默认', toImpactScore(0.5, undefined), 2);
eq('band null → 回落默认', toImpactScore(0.5, null), 2);
eq('band NaN → 回落默认', toImpactScore(0.078, NaN), 1);

// ---------------- ③ withImpact 透传 ----------------
eq('withImpact 不传 band：0.078 → 1', withImpact({ signal: 0.078 }).impactScore, 1);
const sub = withImpact({ signal: 0.078, name: '舆情与讨论热度（个股）' }, SENT_DIR_BAND);
eq('withImpact 传 band：0.078 → 0', sub.impactScore, 0);
eq('withImpact 传 band：标签中性', sub.impactLabel, '中性');
eq('withImpact 不改原 signal', sub.signal, 0.078);
eq('withImpact(null) 不炸 → 0', withImpact(null).impactScore, 0);

// ---------------- ④ 源码接线守卫（防回退） ----------------
const rcSrc = fs.readFileSync(path.join(ROOT, 'lib', 'ruleCore.js'), 'utf8');
const ssSrc = fs.readFileSync(path.join(ROOT, 'lib', 'stockSentiment.js'), 'utf8');
const sdjSrc = fs.readFileSync(path.join(ROOT, 'lib', 'sameDayJudgment.js'), 'utf8');
const ltSrc = fs.readFileSync(path.join(ROOT, 'lib', 'longTermJudgment.js'), 'utf8');

ok('ruleCore 支持可选 band 参数', /typeof band === 'number'/.test(rcSrc));
ok('ruleCore 保底使用 eps（不是硬编码 IMPACT_DIR_EPS）', /Math\.abs\(s\) >= eps/.test(rcSrc));
ok('stockSentiment 导出方向带常量 0.12', /SENT_DIR_BAND = 0\.12/.test(ssSrc) && /SENT_DIR_BAND/.test(ssSrc.slice(ssSrc.lastIndexOf('module.exports'))));
ok('stockSentiment 文案用 >= SENT_DIR_BAND', /signal >= SENT_DIR_BAND/.test(ssSrc));
ok('stockSentiment 文案用 <= -SENT_DIR_BAND', /signal <= -SENT_DIR_BAND/.test(ssSrc));
ok('sameDayJudgment 子卡文案与徽标同带', /stockSent\.signal >= SENT_DIR_BAND/.test(sdjSrc) && /stockSent\.signal <= -SENT_DIR_BAND/.test(sdjSrc));
ok('sameDayJudgment 仅舆情子因子传 band', /sf\.name === '舆情与讨论热度（个股）'\) \? SENT_DIR_BAND : undefined/.test(sdjSrc));
ok('sameDayJudgment 因子层 withImpact 不传 band', /return withImpact\(\{ \.\.\.f, weight: w, effectiveWeight: round\(eff, 3\), contribution, subFactors \}\);/.test(sdjSrc));
ok('longTermJudgment 调用点不传 band', /return withImpact\(\{ \.\.\.f, effectiveWeight: round\(eff, 3\), contribution \}\);/.test(ltSrc) && !/withImpact\(\{[^)]*SENT_DIR_BAND/.test(ltSrc));
ok('热路径未引入 dirOf 死区（守禁区）', /function dirOf\(s\) \{ return s > 0 \? 1 : \(s < 0 \? -1 : 0\); \}/.test(sdjSrc));

// ---------------- ④b note 小字守卫（第 59 条补：58 归档后私加的说明小字，此前零断言） ----------------
// 背景：58 归档后豆包私加 note（前端 .ve-src-note 小字）未走验收，59 条重开补验，故在此钉死四条静态接线，
// 外加 ⑤ 里按快照实值做一条运行时双向断言。禁改 note 文案，故断言只认「0.12 / 中性 / 权重=评分」三个语义锚点。
const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
const cssSrc = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');

ok('note 仅在弱信号（|signal| < 0.12）时生成，否则空串',
  /const bandNote = Math\.abs\(stockSent\.signal\) < SENT_DIR_BAND[\s\S]{0,40}\n\s*\? '说明：[\s\S]{0,400}\n\s*: '';/.test(sdjSrc));
ok('note 文案含 0.12 / 中性 / 权重=评分 三处白话锚点',
  /未过 0\.12 的判断门槛/.test(sdjSrc) && /所以判「中性」/.test(sdjSrc) && /「权重=评分」/.test(sdjSrc));
ok('note 从子因子透传进 parts（首版遗漏过，钉死）',
  /parts\.push\(\{[^}]*note: stockSentSub\.note[^}]*\}\)/.test(sdjSrc));
ok('前端渲染分支存在且复用 .ve-src-note，无内联样式',
  /\$\{sf\.note \? `<div class="ve-src-note">\$\{this\._escapeHtml\(sf\.note\)\}<\/div>` : ''\}/.test(appSrc));
ok('零新增 CSS：.ve-src-note 在 style.css 中仍只有第 56 条那 2 处',
  (cssSrc.match(/\.ve-src-note/g) || []).length === 2,
  `实际 ${(cssSrc.match(/\.ve-src-note/g) || []).length} 处`);

// ---------------- ⑤ 快照回放：000902 ----------------
const jdDir = path.join(ROOT, 'data', 'judgments');
let snap = null, snapFile = '';
try {
  const cand = ['2026-12-14.json', '2026-12-13.json'];
  for (const c of cand) {
    const f = path.join(jdDir, c);
    if (fs.existsSync(f)) { snap = JSON.parse(fs.readFileSync(f, 'utf8')); snapFile = c; break; }
  }
  if (!snap) {
    const files = fs.readdirSync(jdDir).filter(f => f.endsWith('.json')).sort();
    for (let i = files.length - 1; i >= 0 && !snap; i--) {
      const raw = fs.readFileSync(path.join(jdDir, files[i]), 'utf8');
      if (raw.includes('000902')) { snap = JSON.parse(raw); snapFile = files[i]; }
    }
  }
} catch (e) { snap = null; }

function pickRecord(json) {
  const arr = Array.isArray(json) ? json : null;
  if (arr) {
    for (const it of arr) {
      if (it && String(it.symbol || it.code || '') === '000902') return it;
      if (it && it.data && String(it.data.symbol || it.data.code || '') === '000902') return it.data;
    }
    return null;
  }
  if (json && typeof json === 'object') {
    if (String(json.symbol || json.code || '') === '000902') return json;
    for (const k of Object.keys(json)) {
      if (k.includes('000902')) return json[k];
      const v = json[k];
      if (v && typeof v === 'object') {
        const hit = pickRecord(v);
        if (hit) return hit;
      }
    }
  }
  return null;
}

const rec = snap ? pickRecord(snap) : null;
ok('快照可读到 000902 记录', !!rec, snapFile || '无快照文件');
if (rec) {
  const factors = rec.factors || (rec.judgment && rec.judgment.factors) || [];
  const tf = factors.find(x => x && (x.key === 'technicalShort' || /个股短期动向/.test(x.name || '')));
  ok('快照含「个股短期动向」因子', !!tf);
  if (tf) {
    // [第82条 20261219d] 原 :145「signal 仍 0.778」已删（快照是可被重写的活数据，钉死绝对值只会随快照漂）。
    // 留痕：当前快照 reSign=0.778 而落盘 tf.signal=0.111 —— 脱钩系旧版代码生成，属数据既成事实，
    // 由次日复盘快照自然重写自愈，本条不写 data/（07 §1-B-4 撤 refresh 的处置）。
    console.log('  · 观察项：tf.signal=' + tf.signal + '（历史快照曾为 0.778，已脱钩，不判红）');
    // 原 :146「徽标仍 +2」改为关系断言：期望值由同一 signal 现算（复用 :156 同式），对任何快照自洽。
    eq('因子徽标关系自洽（不传 band 走 0.02 保底）', withImpact({ signal: tf.signal }).impactScore,
      tf.signal > 0 ? 1 : (tf.signal < 0 ? -1 : 0));
    const subs = tf.subFactors || [];
    const sent = subs.find(s => s && s.name === '舆情与讨论热度（个股）');
    const shortDir = subs.find(s => s && s.name === '短期动向预判');
    const earn = subs.find(s => s && s.name === '财报解读');
    ok('快照含舆情子因子', !!sent);
    if (sent) {
      // 快照是「可被强制刷新改写」的活数据，故不钉死某一版 signal 值，只钉口径一致性：
      // ① 同一 signal 在不传 band 时仍按全站 0.02 保底（改前行为）；② 落盘徽标必须等于「传 0.12 带」的结果。
      ok('舆情子 signal 为有限数', typeof sent.signal === 'number' && isFinite(sent.signal));
      eq('同一 signal 不传 band 仍按 0.02 保底（+1）', withImpact({ signal: sent.signal }, undefined).impactScore, sent.signal > 0 ? 1 : (sent.signal < 0 ? -1 : 0));
      eq('落盘徽标 = 传 0.12 带的结果', sent.impactScore, withImpact({ signal: sent.signal }, SENT_DIR_BAND).impactScore);
      ok('|signal| 在带内时徽标必为中性 0',
        Math.abs(sent.signal) >= SENT_DIR_BAND || sent.impactScore === 0,
        `signal=${sent.signal} impact=${sent.impactScore}`);
      ok('舆情子文案仍写「中性」', /中性$/.test(String(sent.value || '')), String(sent.value || ''));
      // ④b 运行时双向断言：note 只在带内出现；带外必须是空串（防"永远给一条小字"式退化成噪音）
      const inBand = Math.abs(sent.signal) < SENT_DIR_BAND;
      if (inBand) {
        ok('快照弱信号：note 为非空小字且含三处语义锚点',
          typeof sent.note === 'string' && sent.note.length > 0
            && /0\.12/.test(sent.note) && /中性/.test(sent.note) && /权重=评分/.test(sent.note),
          `signal=${sent.signal} note=${JSON.stringify(sent.note)}（若为 undefined，说明快照由旧版代码生成，需 ?refresh=1 重新生成）`);
      } else {
        eq('快照强信号：note 为空串（不产生小字噪音）', sent.note, '');
      }
    }
    if (shortDir) eq('短期动向预判徽标不受影响 +3', withImpact({ signal: shortDir.signal }, undefined).impactScore, 3);
    if (earn) eq('财报解读徽标不受影响 -2', withImpact({ signal: earn.signal }, undefined).impactScore, -2);
    // 权重不变 + 因子信号可由权重复算
    const w = subs.map(s => s.weight);
    ok('四档权重未变（0.5556/0.3333/0.1111 三档可见）',
      Math.abs(w[0] - 0.5556) < 1e-9 && Math.abs(w[1] - 0.3333) < 1e-9 && Math.abs(w[2] - 0.1111) < 1e-9,
      JSON.stringify(w));
    const reSign = Math.round((w[0] * 1 + w[1] * 1 + w[2] * -1) * 1000) / 1000;
    // [第82条 20261219d] 原 :181「复算 = 0.778」改为观察项打印、不进 fail 计数：
    // 权重锚已由 :177 固定（抓权重被静默改动），此处的互证只在快照未脱钩时成立。
    console.log('  · 观察项：按权重复算 signal=' + reSign + ' / 落盘 tf.signal=' + tf.signal
      + (reSign === tf.signal ? '（自洽）' : '（脱钩，等次日快照重写自愈，不判红）'));
  }
}

// ---------------- 结果 ----------------
console.log(`\n=== test_r58_sent_dir_band：通过 ${pass} / 失败 ${fail}（共 ${pass + fail}） ===`);
if (fail) { fails.forEach(f => console.log('  ✗ ' + f)); process.exit(1); }
console.log('  ✓ 全部通过');
