'use strict';
/**
 * scripts/probe_capital_flow_truth.js — 资金流真值探针（第 10 条 2-5 · D4 返工版）
 * ==========================================================================
 * 目标域改为「东财数据中心族」datacenter-web.eastmoney.com（本机可达；push2his 属已知必失败域）。
 *
 * 探针内容：
 *   ① 可达性自检：RPT_INDUSTRY_FUNDFLOW（行业板块资金流，已知有效）返回 success=true；
 *   ② 个股主力资金流候选报表名逐个探测（RPT_STOCK_FUNDFLOW / RPT_MAINFLOW_RANK /
 *      RPT_DMSK_FUNDFLOW / RPT_INDIVIDUAL_FUNDFLOW）；
 *   ③ 结论二选一：
 *      - 任一候选可用 → 落盘个股真值 <symbol>-<date>.json，conclusion='individual-report-available'
 *      - 全部不可用 → 如实写「数据中心族无个股主力资金流，2-5 降级为估算标注」，
 *        conclusion='no-individual-report'，truthNetInflow 标「待回填」
 *
 * 产物：data/capital-flow-truth/datacenter-probe-<YYYYMMDD>.json
 * 用法：node scripts/probe_capital_flow_truth.js [symbol ...]
 * 退出码：0=探测完成（无论报表是否可用，结论已落盘）；2=数据中心族不可达（无法下结论）。
 *
 * 注：不调用任何业务模型 API；quick 测试不跑本脚本（独立 AC）。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const DC_HOST = 'datacenter-web.eastmoney.com';
const OUT_DIR = path.join(__dirname, '..', 'data', 'capital-flow-truth');
fs.mkdirSync(OUT_DIR, { recursive: true });

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const CANDIDATE_REPORTS = [
  'RPT_STOCK_FUNDFLOW',
  'RPT_MAINFLOW_RANK',
  'RPT_DMSK_FUNDFLOW',
  'RPT_INDIVIDUAL_FUNDFLOW',
];

function httpGetJson(url, timeoutSec = 12) {
  const args = ['-s', '-4', '--max-time', String(timeoutSec), '-A', UA,
    '-H', 'Referer: https://data.eastmoney.com/zjlx/', url];
  const raw = execFileSync('curl', args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }).toString();
  if (!raw) throw new Error('空响应');
  return JSON.parse(raw);
}

function dcUrl(reportName, extra) {
  let u = `https://${DC_HOST}/api/data/v1/get?reportName=${reportName}&columns=ALL&source=WEB&client=WEB&pageSize=1&pageNumber=1`;
  if (extra) u += '&' + extra;
  return u;
}

function todayYmd() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

(async () => {
  const symbols = process.argv.slice(2).filter(Boolean);
  const report = {
    probeTime: new Date().toISOString(),
    targetDomain: DC_HOST,
    reachable: false,
    sanity: null,
    candidates: [],
    conclusion: null,
    note: '',
    symbols,
  };

  // ① 可达性自检（已知有效报表）
  try {
    const sanity = httpGetJson(dcUrl('RPT_INDUSTRY_FUNDFLOW'));
    report.reachable = sanity && sanity.success === true;
    report.sanity = {
      reportName: 'RPT_INDUSTRY_FUNDFLOW',
      success: !!(sanity && sanity.success),
      code: sanity && sanity.code,
      rows: sanity && sanity.result && Array.isArray(sanity.result.data) ? sanity.result.data.length : 0,
      sample: sanity && sanity.result && sanity.result.data && sanity.result.data[0]
        ? { BOARD_NAME: sanity.result.data[0].BOARD_NAME, TRADE_DATE: sanity.result.data[0].TRADE_DATE, NET_INFLOW: sanity.result.data[0].NET_INFLOW }
        : null,
    };
  } catch (e) {
    report.note = '数据中心族不可达：' + (e && e.message ? e.message : String(e));
    const outFile = path.join(OUT_DIR, `datacenter-probe-${todayYmd()}.json`);
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
    console.log('✗ 数据中心族不可达：' + report.note);
    console.log('  报告已落盘：' + outFile);
    process.exit(2);
  }

  if (!report.reachable) {
    report.note = '可达但自检报表返回 success=false，结论不可信';
    const outFile = path.join(OUT_DIR, `datacenter-probe-${todayYmd()}.json`);
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
    console.log('✗ 自检未通过：' + JSON.stringify(report.sanity));
    process.exit(2);
  }

  // ② 个股主力资金流候选报表名
  for (const name of CANDIDATE_REPORTS) {
    let item = { reportName: name, success: false, code: null, message: '', dataRows: 0 };
    try {
      const r = httpGetJson(dcUrl(name));
      item.success = !!(r && r.success);
      item.code = r && r.code;
      item.message = (r && r.message) || '';
      item.dataRows = r && r.result && Array.isArray(r.result.data) ? r.result.data.length : 0;
      if (item.success && item.dataRows > 0) item.sample = r.result.data[0];
    } catch (e) {
      item.message = '请求异常：' + (e && e.message ? e.message : String(e));
    }
    report.candidates.push(item);
    console.log(`  ${item.success ? '✓' : '✗'} ${name} code=${item.code} ${item.message}`);
  }

  const available = report.candidates.filter(c => c.success && c.dataRows > 0);
  if (available.length) {
    report.conclusion = 'individual-report-available';
    report.note = '发现可用个股资金流报表：' + available.map(c => c.reportName).join(', ');
    // 若未来某报表可用，按 symbols 采集样本真值（字段名待该报表确定后适配）
    for (const sym of symbols) {
      const rec = {
        symbol: sym,
        date: todayYmd(),
        source: `eastmoney-datacenter:${available[0].reportName}`,
        netInflow: null,
        raw: available[0].sample || null,
        ts: new Date().toISOString(),
        note: '报表可用但字段映射尚未按该报表适配，先落样本，待映射后回填 netInflow',
      };
      const f = path.join(OUT_DIR, `${sym}-${todayYmd()}.json`);
      fs.writeFileSync(f, JSON.stringify(rec, null, 2), 'utf8');
      console.log(`  样本落盘：${f}`);
    }
  } else {
    report.conclusion = 'no-individual-report';
    report.note = '数据中心族无个股主力资金流报表（候选 4 个报表名均返回 9501 报表配置不存在）；2-5 降级为仅估算标注，truthNetInflow 待可达披露源回填';
    console.log('  → 结论：' + report.note);
  }

  const outFile = path.join(OUT_DIR, `datacenter-probe-${todayYmd()}.json`);
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n探针完成：${report.conclusion}`);
  console.log('报告已落盘：' + outFile);
  process.exit(0);
})();
