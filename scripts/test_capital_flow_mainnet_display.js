'use strict';
/**
 * 第 24 条 20261206b：资金日图主力净额柱 —— 展示与判定链断言（AC-1 ~ AC-6）
 *
 * 覆盖（编号与 07 v1 §二 AC 总表一一对应）：
 *   AC-1  日图双分支含主力系列；缺数日 data 为 null 非 0；legend 含主力且 SERIES_NAMES=6
 *   AC-1b chart3D.bar3D 支持 offsetY（并排不重叠）与 keepNull（缺数不产 0 高度柱）
 *   AC-2  summarizeMoneyFlow 的 recent5 每行含 mainNet 字段
 *   AC-3  5 日明细表渲染真实 mainNet，旧 title「主力见上方周期行」已删除
 *   AC-4  sameDayJudgment 主力兜底分支（全单缺→主力）+ 方向不依赖 direction + SCHEMA 升版
 *   AC-5  stockSentiment degrade 三态（覆盖内静默 / 覆盖外新文案 / 无回补旧文案）
 *   AC-6  评分依据表新文案含「外部回补」「不参与计分」，旧句「暂无替代」已删
 *
 * AC-4 的 buildJudgment 会打 15 路网络，零网络回归内只做结构断言；
 * 行为证据由施工报告记录的一次真实调用补齐（验收方可复核）。
 *
 * @test-scope: local
 */
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `sa_cf24_${process.pid}_${Date.now()}.db`);
process.env.SA_DB_PATH = TMP_DB;

const root = path.join(__dirname, '..');
const ledger = require(path.join(root, 'lib', 'capitalFlowLedger'));
const CF = require(path.join(root, 'lib', 'capitalFlow'));
const Sent = require(path.join(root, 'lib', 'stockSentiment'));

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.error(`  ✗ ${name}`); }
}
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }

const cc = read('public/js/capitalCharts.js');
const c3d = read('public/js/chart3D.js');
const app = read('public/js/app.js');
const sdj = read('lib/sameDayJudgment.js');
const sr = read('lib/stockReview.js');
const sent = read('lib/stockSentiment.js');

// ---------- AC-1 日图双分支 ----------
console.log('\n[24] AC-1 日图双分支含主力系列');
ok(/const SERIES_NAMES = \['主力净额（实心）'\]/.test(cc),
  'SERIES_NAMES 只含主力单系列（第 27 条形态：全单柱与四档线已裁）');
ok(/const mainNet = daily\.map\(d => toYi\(d\.mainNet\)\)/.test(cc), '主力数据取自 daily[].mainNet（免后端）');
// 3D 分支
ok(/name: SERIES_NAMES\[0\], data: mainNet, barSize: \[10, 10\], keepNull: true,\s*\n\s*color: function/.test(cc),
  '3D 分支为单主力柱：SERIES_NAMES[0]、keepNull:true、且无 offsetY（第 27 条）');
// 2D 分支
ok(/name: SERIES_NAMES\[0\], type: 'bar', data: mainNet, barMaxWidth: 18/.test(cc), '2D 分支为单主力柱（SERIES_NAMES[0]、barMaxWidth:18）');
ok(/color: function\(p\) \{ return p\.value >= 0 \? '#F6465D' : '#0ECB81'; \}/.test(cc),
  '主力柱为实心 #F6465D / #0ECB81（红涨绿跌，同色系靠明度区分，不引入第 6 色相）');
ok(/legend: \{ data: SERIES_NAMES/.test(cc), 'legend.data 用 SERIES_NAMES（自动含主力）');
// 缺数不填 0
ok(!/mainNet = daily\.map\(d => toYi\(d\.mainNet\) \|\| 0\)/.test(cc), '主力数据未被 `|| 0` 兜底成 0');
ok(/此后待下一次回补/.test(cc), '角落副标注文案含将来时「此后待下一次回补」');
ok(/主力为外部回补，覆盖 \$\{_meta\.firstDate\}~\$\{_meta\.lastDate\}（\$\{_meta\.days\} 个交易日）/.test(cc),
  '副标注按 mainNetMeta 动态实算（未写死 20 个交易日）');

// ---------- AC-1b chart3D ----------
console.log('\n[24] AC-1b 3D 画布支持并排柱与缺数不产柱');
ok(/offsetY/.test(c3d) && /var oy = \(typeof s\.offsetY === 'number'\) \? s\.offsetY : 0;/.test(c3d),
  'bar3D 支持 series[].offsetY（默认 0 = 原行为）');
ok(/if \(s\.keepNull && v == null\) return;/.test(c3d), 'bar3D 的 keepNull 缺数直接跳过（不产 0 高度柱）');
ok(/data\.push\(\[i, oy, v == null \? 0 : v\]\)/.test(c3d), '默认行为仍是 null→0（既有调用零影响）');
ok(/for \(var yi = 0; yi <= maxOY; yi\+\+\) yCat\.push\(''\)/.test(c3d), 'y 轴类别按 maxOffsetY 扩展，保证第二排柱有落点');
ok(/yAxis3D: \{ type: 'category', show: false, data: yCat \|\| undefined \}/.test(c3d),
  'yAxis3D 透传 yCat（maxOY=0 时不传，保持原布局）');

// ---------- AC-3 明细表 ----------
console.log('\n[24] AC-3 5 日明细主力列');
ok(/const hasMain = typeof d\.mainNet === 'number' && isFinite\(d\.mainNet\)/.test(cc), '明细表按 d.mainNet 判有值');
ok(/\$\{fmtYi\(d\.mainNet\)\}/.test(cc), '明细表渲染真实 mainNet');
ok(!/最近5日明细只列全单净额，主力见上方周期行/.test(cc), '旧 title「主力见上方周期行」已删除');

// ---------- AC-4 sameDayJudgment ----------
console.log('\n[24] AC-4 同日判定主力兜底');
ok(/else if \(mf5 && typeof mf5\.mainNet === 'number' && Number\.isFinite\(mf5\.mainNet\)\)/.test(sdj),
  '存在「全单缺 → 主力兜底」分支');
ok(/主力净额\(近5日\)·外部回补/.test(sdj), '子项名称写明「·外部回补」（不冒充全单净额）');
ok(/const dirTxt = mn > 0 \? '净流入' : '净流出';/.test(sdj), '方向由 mainNet 符号判定（不依赖 mf5.direction）');
ok(/rawShare: 0\.05/.test(sdj), '兜底子项权重仍是 0.05（归一化零改动）');
ok(/口径=外部回补（东方财富网页人工抄录，非新浪四档）/.test(sdj), 'detail 写明口径来源');
ok(/SCHEMA_VERSION = 'stock-review-20261208a'/.test(sr), 'SCHEMA_VERSION 已升 stock-review-20261208a（第28条 升版协同）');

// ---------- AC-5 degrade 三态 ----------
console.log('\n[24] AC-5 stockSentiment degrade 三态');
ok(/const mfMeta = \(capital && capital\.moneyFlow && capital\.moneyFlow\.mainNetMeta\) \|\| null;/.test(sent),
  '取 mainNetMeta 作为覆盖判据');
ok(/主力为外部回补，覆盖至 \$\{mfMeta\.lastDate/.test(sent), '态②文案含覆盖截止日');
ok(/主力资金口径不可用（东财 fflow 封锁）/.test(sent), '态③保留旧文案');

// 行为：三态实跑（构造入参，零网络）
function degradeOf(mf5, meta) {
  const r = Sent.buildStockSentiment({
    symbol: '601318',
    name: '中国平安',
    quote: { price: 55, prevClose: 55.4, circulationValue: 10000 },
    capital: {
      floatMarketCapYi: 10000,
      moneyFlow: { summary: { summary: { '5d': mf5 } }, mainNetMeta: meta },
    },
    discussionHeat: { ok: true },   // 让函数越过「无数据」早退
    stockDiscussion: { posts: [] },
  });
  return (r && r.degrade) || [];
}
const d1 = degradeOf({ mainNet: 1.64, netAmount: null }, { available: true, lastDate: '2026-12-04', days: 20 });
ok(!d1.some(x => /主力/.test(x)), `态① 覆盖内有主力值 → 主力相关 degrade 静默（实际 ${JSON.stringify(d1)}）`);
const d2 = degradeOf({ mainNet: null, netAmount: null }, { available: true, lastDate: '2026-12-04', days: 20 });
ok(d2.some(x => /外部回补/.test(x) && /2026-12-04/.test(x)), `态② 覆盖外 → 提示含覆盖截止日（实际 ${JSON.stringify(d2)}）`);
const d3 = degradeOf({ mainNet: null, netAmount: null }, null);
ok(d3.some(x => /东财 fflow 封锁/.test(x)), `态③ 无回补源 → 旧文案（实际 ${JSON.stringify(d3)}）`);

// ---------- AC-6 评分依据表 ----------
console.log('\n[24] AC-6 评分依据表文案');
ok(/主力净流入来自外部回补（\$\{covTxt\}），仅展示、不参与计分/.test(app), '新文案含「外部回补」与「不参与计分」');
ok(!/暂无替代，该口径不计分/.test(app), '旧句「暂无替代，该口径不计分」已删除');
ok(/const covTxt = \(mmeta && mmeta\.available && mmeta\.firstDate && mmeta\.lastDate\)/.test(app),
  '覆盖区间按 mainNetMeta 动态实算');

// ---------- AC-2 recent5 含 mainNet（行为） ----------
console.log('\n[24] AC-2 recent5.mainNet');
const DATES = ['2026-11-09','2026-11-10','2026-11-11','2026-11-12','2026-11-13'];
DATES.forEach((dt, i) => {
  ledger.upsertDay({
    symbol: 'T24A', tradeDate: dt, source: 'external-manual', caliber: 'em-main-4tier',
    superLargeNet: null, largeNet: null, mediumNet: null, smallNet: null,
    netAmount: null, mainNet: (i + 1) * 1e8,   // 1..5 亿
  });
});
const sum24 = CF.summarizeMoneyFlow(ledger.getDaysMerged('T24A', 60));
ok(!!sum24 && Array.isArray(sum24.recent5) && sum24.recent5.length === 5, `recent5 有 5 行（实际 ${sum24 && sum24.recent5 && sum24.recent5.length}）`);
ok(sum24.recent5.every(r => Object.prototype.hasOwnProperty.call(r, 'mainNet')), 'recent5 每行都带 mainNet 字段');
ok(sum24.recent5.every(r => typeof r.mainNet === 'number' && Number.isFinite(r.mainNet)), 'recent5.mainNet 为有限数（亿元口径）');
ok(Math.abs(sum24.recent5[4].mainNet - 5) < 1e-9, `末行 mainNet=5 亿（实际 ${sum24.recent5[4].mainNet}）`);
ok(sum24.recent5.every(r => r.netAmount === null), '四档缺时日 netAmount 仍为 null（未与主力混算）');
ok(sum24.summary['5d'].mainNet === 15, `5 日主力合计 15 亿（实际 ${sum24.summary['5d'].mainNet}）`);

// 清理
try { if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB); } catch (e) { /* 临时库清理失败不影响判定 */ }

console.log(`\n通过 ${pass} / 失败 ${fail}\n`);
process.exit(fail === 0 ? 0 : 1);
