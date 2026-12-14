/**
 * [20261212f 第 56 条 S5] MFI 着色同源守卫（零网络、零 DOM、零业务 AI）。
 *
 * 钉住三件事：
 *  ① mfiTone(signal) 的 5 档映射：超买→bear(绿)、超卖→bull(红)、流入→bull、流出→bear、中性→neutral；
 *  ② mfiSignalClass 与 mfiTone 一一对应（bull=cap-pos / bear=cap-neg / neutral=''），即指标网格卡与结论卡同源；
 *  ③ buildConclusionParts 的 MFI 行 tone 必须等于 mfiTone，中性不渲染该行，超买/超卖带方向后缀。
 * 另含静态断言：源码里结论行与指标卡都调同一函数，禁止出现第二份 MFI 判断；小字落在 ve-src-note 兄弟块。
 */
const fs = require('fs');
const path = require('path');
const { CapitalCharts, mfiTone, mfiSignalClass } = require('../public/js/capitalCharts.js');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function section(t) { console.log('\n=== ' + t + ' ==='); }

const ccSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'capitalCharts.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

// 后端唯一真值源的五档（lib/capitalFlow.js:652-657）
const SIGNALS = ['超买', '资金流入', '中性', '资金流出', '超卖'];
const EXPECT_TONE = { '超买': 'bear', '资金流入': 'bull', '中性': 'neutral', '资金流出': 'bear', '超卖': 'bull' };
const EXPECT_CLASS = { bull: 'cap-pos', bear: 'cap-neg', neutral: '' };

section('§1 mfiTone 五档反转语义');
for (const s of SIGNALS) {
  ok(mfiTone(s) === EXPECT_TONE[s], `${s} → ${EXPECT_TONE[s]}（实际 ${mfiTone(s)}）`);
}
ok(mfiTone(null) === 'neutral' && mfiTone(undefined) === 'neutral' && mfiTone('') === 'neutral', '空/缺值降级为 neutral');
ok(mfiTone('未知档位') === 'neutral', '未知档位降级为 neutral，不臆造方向');
ok(mfiSignalClass('超买') === 'cap-neg', '超买 → cap-neg（绿）');
ok(mfiSignalClass('超卖') === 'cap-pos', '超卖 → cap-pos（红）');
ok(mfiSignalClass('资金流入') === 'cap-pos' && mfiSignalClass('资金流出') === 'cap-neg', '流入/流出沿用原口径（红/绿）');
ok(mfiSignalClass('中性') === '', '中性 → 不着色');

section('§2 指标卡 signalClass ↔ 结论行 tone 一一对应（同源）');
for (const s of SIGNALS) {
  ok(EXPECT_CLASS[mfiTone(s)] === mfiSignalClass(s), `${s}：mfiTone 与 mfiSignalClass 映射一致`);
}
ok(['bull', 'bear', 'neutral'].every(t => EXPECT_CLASS[mfiTone(SIGNALS.find(s => EXPECT_TONE[s] === t))] === mfiSignalClass(SIGNALS.find(s => EXPECT_TONE[s] === t))), 'tone→class 三档全覆盖');

section('§3 buildConclusionParts 实跑：5 档 + 中性不渲染 + 方向后缀');
function mkData(signal) {
  return {
    volumeIndicators: {
      volumePrice: { signal: '量价平衡', description: '夹具' },
      indicators: { obvTrend: '中性', vrSignal: '中性', mfiSignal: signal, mfi: 55.5 },
    },
    moneyFlow: {}, marginTrading: {}, conclusion: null,
  };
}
for (const s of SIGNALS) {
  let parts = null, err = null;
  try { parts = CapitalCharts.buildConclusionParts(mkData(s)); } catch (e) { err = e; }
  ok(err === null, `${s}：buildConclusionParts 不抛错${err ? '（' + err.message + '）' : ''}`);
  const row = (parts && parts.rows || []).find(r => r.label === 'MFI信号');
  if (s === '中性') {
    ok(!row, '中性：不渲染 MFI 行（与 :991 的 if (mfiSignal !== ' + "'中性'" + ') 一致）');
    continue;
  }
  ok(!!row, `${s}：渲染 MFI 行`);
  if (!row) continue;
  ok(row.tone === mfiTone(s), `${s}：行 tone=${row.tone}，与 mfiTone 一致`);
  ok(row.tone === (mfiSignalClass(s) === 'cap-pos' ? 'bull' : mfiSignalClass(s) === 'cap-neg' ? 'bear' : 'neutral'), `${s}：行 tone 与指标卡 signalClass 同向`);
  if (s === '超买') ok(String(row.text).includes('· 短线见顶风险'), '超买行带「· 短线见顶风险」后缀');
  if (s === '超卖') ok(String(row.text).includes('· 留意见底机会'), '超卖行带「· 留意见底机会」后缀');
  if (s === '资金流入' || s === '资金流出') ok(!String(row.text).includes('风险') && !String(row.text).includes('机会'), `${s}：不加方向后缀（保持原样）`);
}

section('§4 静态同源：两处都调同一函数，无第二份 MFI 判断');
ok(/signalClass:\s*mfiSignalClass\(ind\.mfiSignal\)/.test(ccSrc), '指标网格卡调 mfiSignalClass(ind.mfiSignal)');
ok(/tone:\s*mfiTone\(ind\.mfiSignal\)/.test(ccSrc), '结论行 tone 调 mfiTone(ind.mfiSignal)');
ok(!/mfiSignal\.includes\('流入'\)/.test(ccSrc), '已无「mfiSignal.includes(流入)」旧判断');
ok(!/mfiSignal === '超买' \? 'cap-neg'/.test(ccSrc), '已无指标卡内联三元旧判断');
ok((ccSrc.match(/function mfiTone\(/g) || []).length === 1, 'mfiTone 只有一处定义（防分叉）');
ok((ccSrc.match(/function mfiSignalClass\(/g) || []).length === 1, 'mfiSignalClass 只有一处定义');

section('§5 小字落点：ve-src-note 兄弟块，不进 ve-verdict flex，不拼 flowSourceLabel');
const NOTE1 = 'MFI 不纳入打分：与 OBV、VR 同属量价资金族，是震荡指标、带反转属性——MFI>80 是超买，往往意味着短线见顶（该扣分而不是加分）；MFI<20 是超卖，可能是见底（该加分）。';
const NOTE2 = '注：「该扣分/该加分」说的是反转属性的应然方向，本卡不据此实际加减分。颜色：MFI 在 50-80 为「资金流入」档显红，按 A 股涨红跌绿标示资金流入方向，不代表判定为利好；只有超买（>80）按反转语义判绿、超卖（<20）判红。';
// [第63条 S4 20261214d] 用户原话「MFI 两段长文直接做成 mfi 卡片的悬停提醒就好」：
// 这两句从结论卡底部（.ve-src-note）整体迁到 MFI 瓦片的 title，**文本零改写**，只换承载位置。
// 故断言改为：文本仍在且逐字一致（在 capitalCharts.MFI_HINT），结论卡内已不再出现。
ok(ccSrc.includes(NOTE1), '定稿小字第 1 句逐字存在（已迁至 capitalCharts.MFI_HINT，与 11-拍板 一致）');
ok(ccSrc.includes(NOTE2), '反转说明第 2 句逐字存在（已迁至 capitalCharts.MFI_HINT，与 11-拍板 一致）');
ok(!appSrc.includes(NOTE1) && !appSrc.includes(NOTE2), '结论卡内已不含这两句长文（避免灰字淹没结论）');
ok(/hint: MFI_HINT/.test(ccSrc) && /title="\$\{i\.hint/.test(ccSrc), 'MFI_HINT 已挂到 MFI 瓦片 title（悬停提醒生效）');
ok(!/ve-mfi|mfi-note/.test(appSrc), '未新增自定义 class');
ok(!/flowSourceLabel[^;]{0,40}\+[^;]{0,40}MFI/.test(appSrc), '未把 MFI 说明拼进 flowSourceLabel');

console.log(`\n结果：${pass}/${pass + fail} 通过${fail ? '，失败 ' + fail + ' 项' : ''}`);
process.exit(fail ? 1 : 0);
