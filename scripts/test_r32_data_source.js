/**
 * [第32条] 数据源替换施工守卫（对应 13-任务卡 B2 / B3 / B4 的离线部分）
 * 覆盖：
 *  S1  公告正文端点常量 np-cnotice-stock（静态断言，不再回落 0 字接口）
 *  S5  volume 日K链 = 同花顺 → 腾讯 → 新浪，无东财；stockReview 历史通道无东财
 *  B2  注入「同花顺抛错 + 腾讯抛错」→ _fetchDailyBars 落到新浪且单位折算为「手」
 *  B3  pickProductRows：MAINOP_TYPE 字符串 '2' / 数字 2 双形态 + B 计划 + 占比较底
 *  B4  申万二级行数对齐官方（读本地落盘，四行业硬数字）+ BK 码零请求计数
 * 全程零网络、零外网请求；@test-scope: local
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');
const ROOT = path.join(__dirname, '..');

let pass = 0, fail = 0;
const failures = [];
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; failures.push(msg); console.log('  ✗ ' + msg); }
}
function readLib(name) { return fs.readFileSync(path.join(ROOT, 'lib', name), 'utf8'); }

(async () => {
  console.log('===== 第32条 S1/S5 静态守卫 =====');
  {
    const news = readLib('newsSearch.js');
    ok(/np-cnotice-stock\.eastmoney\.com\/api\/content\/ann/.test(news), 'S1 公告正文常量指向 np-cnotice-stock（正文接口）');
    ok(/url:\s*`\$\{ANN_TEXT_URL\}/.test(news), 'S1 正文请求引用常量，不再内联旧端点');
    ok(!/np-cnotice\.eastmoney\.com\/api\/content\/ann/.test(news), 'S1 源码中已无 np-cnotice 旧端点（该接口正文恒 0 字）');

    const { KLINE_CHAINS } = require(path.join(ROOT, 'lib', 'klineChain'));
    const vol = KLINE_CHAINS.volume;
    ok(Array.isArray(vol) && vol.join(',') === 'ths,tencent,sina', `S5 volume 日K链 = ths,tencent,sina（实测 ${vol.join(',')}）`);
    ok(!vol.includes('eastmoney'), 'S5 volume 链不含 eastmoney（白耗请求已清）');

    const review = readLib('stockReview.js');
    ok(/const histChannels = \['fetchThsHistory', 'fetchTencentHistory'\]/.test(review), 'S5 stockReview 历史通道 = 同花顺/腾讯（东财已摘）');
    ok(/histFailures\.push/.test(review) && /历史行情全部通道失败/.test(review), 'S5 stockReview 逐通道计数 + 全失败警告（缺口可观测，不静默）');

    const ve = readLib('volumeEngine.js');
    ok(!/else if \(source === 'eastmoney'\)/.test(ve), 'S5 volumeEngine 东财死分支已删');
  }

  console.log('===== B2 日K降级链兜底（同花顺/腾讯抛错 → 新浪）=====');
  {
    const { previousTradingDay } = require(path.join(ROOT, 'lib', 'cnTradingCalendar'));
    const _p = (n) => String(n).padStart(2, '0');
    const now = new Date();
    let cursor = `${now.getFullYear()}-${_p(now.getMonth() + 1)}-${_p(now.getDate())}`;
    const dates = [];
    for (let i = 0; i < 12; i++) { cursor = previousTradingDay(cursor); dates.unshift(cursor); }
    const fakeBars = dates.map((d, i) => ({
      date: d, open: 10 + i * 0.1, high: 10.5 + i * 0.1, low: 9.8 + i * 0.1,
      close: 10.2 + i * 0.1, volume: 1000 + i * 10, amount: 1e6,
    }));

    const calls = [];
    const origLoad = Module._load;
    const stubStockData = {
      fetchThsHistory: async () => { calls.push('ths'); throw new Error('ths down (r32 test)'); },
      fetchTencentHistory: async () => { calls.push('tencent'); throw new Error('tencent down (r32 test)'); },
      fetchSinaHistory: async (_code, n) => { calls.push('sina'); return fakeBars.slice(-n); },
    };
    Module._load = function (request, parent, isMain) {
      if (request === './stockData' && parent && /volumeEngine\.js$/.test(String(parent.filename || ''))) {
        return stubStockData;
      }
      return origLoad.call(this, request, parent, isMain);
    };
    let vsrc;
    let res; let noCode;
    try {
      vsrc = require(path.join(ROOT, 'lib', 'volumeEngine'));
      res = await vsrc._fetchDailyBars('600519', { tencentCode: 'sh600519' }, 320);
      noCode = await vsrc._fetchDailyBars('600519', {}, 320);
    } finally {
      Module._load = origLoad;
    }
    ok(typeof vsrc._fetchDailyBars === 'function', 'B2 volumeEngine 导出 _fetchDailyBars（测试钩子）');

    ok(Array.isArray(res.bars) && res.bars.length >= 10, `B2 兜底返回 bars（${res.bars ? res.bars.length : 0} 根）`);
    ok(res.source === 'sina', `B2 命中来源 = sina（实测 ${res.source}）`);
    ok(res.volumeUnit === '手', `B2 新浪量单位归一为「手」（实测 ${res.volumeUnit}）`);
    ok(calls.slice(0, 3).join(',') === 'ths,tencent,sina', `B2 通道尝试顺序 ths→tencent→sina（实测 ${calls.slice(0, 3).join(',')}）`);

    ok(noCode && (!noCode.bars || !noCode.bars.length), 'B2 缺 info.tencentCode 时新浪分支不触发（前置条件已锁）');
  }

  console.log('===== B3 主营构成产品行（双形态 + B计划 + 占比较底）=====');
  {
    const sd = require(path.join(ROOT, 'lib', 'shareholderData'));
    const pick = sd._pickProductRows;
    ok(typeof pick === 'function', 'B3 导出 _pickProductRows 纯函数');

    const rowsStr = [
      { ITEM_NAME: '酱油', MAINOP_TYPE: '2' },
      { ITEM_NAME: '蚝油', MAINOP_TYPE: '2' },
      { ITEM_NAME: '华东地区', MAINOP_TYPE: '2' },
    ];
    const r1 = pick(rowsStr);
    ok(r1.rows.length === 3 && r1.rows[0].ITEM_NAME === '酱油', 'B3 字符串 MAINOP_TYPE="2" 命中产品行（3 行原样，地区行由上游展示层标注）');

    const rowsNum = [
      { ITEM_NAME: '产品A', MAINOP_TYPE: 2 },
      { ITEM_NAME: '产品B', MAINOP_TYPE: 2 },
    ];
    const r2 = pick(rowsNum);
    ok(r2.rows.length === 2 && r2.viaRatio === false, 'B3 数字 MAINOP_TYPE=2 与字符串同判（双形态）');

    const rowsB = [
      { ITEM_NAME: '产品A', MAINOP_TYPE: '2' },
      { ITEM_NAME: '境内', MAINOP_TYPE: '' },
      { ITEM_NAME: '境外', MAINOP_TYPE: '' },
      { ITEM_NAME: '预制菜', MAINOP_TYPE: '' },
    ];
    const r3 = pick(rowsB);
    ok(r3.rows.length === 2 && r3.rows.some(r => r.ITEM_NAME === '预制菜') && !r3.rows.some(r => r.ITEM_NAME === '境内'),
      'B3 B计划：类型码为空且名称非地区/行业类纳入，凑满 2 行');

    const rowsRatio = [
      { ITEM_NAME: '产品A', MAINOP_TYPE: '2' },
      { ITEM_NAME: '境内', MAINOP_TYPE: '1', MBI_RATIO: 0.38 },
    ];
    const r4 = pick(rowsRatio);
    ok(r4.rows.length === 1 && r4.viaRatio === false, 'B3 名称含「境内（地区类）」即使带占比也不纳入');

    const rowsRatio2 = [
      { ITEM_NAME: '产品A', MAINOP_TYPE: '2' },
      { ITEM_NAME: '精细化学品', MAINOP_TYPE: '1', MBI_RATIO: 0.15 },
    ];
    const r5 = pick(rowsRatio2);
    ok(r5.viaRatio === true && r5.rows.length === 2, 'B3 占比较底：类型码非空且名称无线索时用占比字段补足并标记 viaRatio');

    const r6 = pick([]);
    ok(r6.rows.length === 0 && r6.viaRatio === false, 'B3 空输入安全返回（不抛）');
  }

  console.log('===== B4 申万二级行数对齐 + BK 码零请求 =====');
  {
    const sw = require(path.join(ROOT, 'lib', 'swConstituents'));
    ok(sw.normalizeIndustryName('白酒Ⅱ') === '白酒', 'S4 名称规范化：白酒Ⅱ → 白酒');
    ok(sw.normalizeIndustryName('银行') === '银行', 'S4 名称规范化：无后缀原名保留');
    ok(sw.normalizeIndustryName('保险Ⅲ') === '保险', 'S4 名称规范化：保险Ⅲ → 保险');
    ok(sw.normalizeIndustryName('贵金属(11)') === '贵金属', 'S4 名称规范化：剥离括号注记');

    // 读最近一份本地落盘（当日文件可能尚未生成，按最新文件核对；无文件则明确失败，不假绿）
    const dir = sw.DATA_DIR;
    let latest = null;
    try {
      const files = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
      if (files.length) latest = files[files.length - 1];
    } catch (_) { /* 目录不存在 */ }
    ok(!!latest, `B4 存在申万二级落盘文件（${latest || '无'}）`);
    if (latest) {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, latest), 'utf8'));
      const byCode = new Map((raw.industries || []).map(it => [String(it.code), it]));
      const expect = { '801053.SI': 11, '801081.SI': 182, '801125.SI': 19, '801153.SI': 129 };
      for (const [code, n] of Object.entries(expect)) {
        const it = byCode.get(code);
        if (!it) { ok(false, `B4 ${code} 在落盘里缺失`); continue; }
        ok(it.members.length === n && it.count === n && it.match === true,
          `B4 ${code} ${it.name} 行数 ${it.members.length} = 官方 ${n}`);
      }
    }

    const ia = require(path.join(ROOT, 'lib', 'industryAnalysis'));
    ia._resetIndustryReportStats();
    const r = await ia._fetchIndustryReports('BK0475');
    const st = ia._industryReportStats;
    ok(Array.isArray(r) && r.length === 0, 'B4 BK 码返回空数组');
    ok(st.requested === 0 && st.skippedNonNumeric === 1, `B4 BK 码零请求（requested=${st.requested} skipped=${st.skippedNonNumeric}）`);
    ia._resetIndustryReportStats();
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exit(1); }
  process.exit(0);
})().catch((e) => {
  console.error('测试脚本异常：', e && e.stack || e);
  process.exit(1);
});
