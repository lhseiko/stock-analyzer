#!/usr/bin/env node
/**
 * 1-2 契约测试引导（测试脚手架 · 非测试文件）
 * 在 require server 之前替换 require 缓存中的取数/分析实现，使四组路由
 * （search/quote/history/history60、analysis、deep-analysis、capital-flow）
 * 全部走确定性零网络桩；同时吞掉 app.listen 回调（不跑启动副作用）。
 */
'use strict';
const http = require('http');

const origListen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  for (let i = 0; i < args.length; i++) {
    if (typeof args[i] === 'function') args[i] = function e2eSwallowedStartCb() { /* 测试不跑启动副作用 */ };
  }
  return origListen.apply(this, args);
};

const END_DATE = '2026-12-03';
const BARS = 320;
function bars() {
  const out = [];
  for (let i = BARS - 1; i >= 0; i--) {
    const step = BARS - 1 - i;
    const close = +(10 * (1 + 0.0005 * step) * (1 + 0.01 * Math.sin(step))).toFixed(2);
    const day = new Date(Date.parse(END_DATE + 'T00:00:00Z') - i * 86400000).toISOString().slice(0, 10);
    out.push({ date: day, open: +(close * 0.995).toFixed(2), close, high: +(close * 1.01).toFixed(2), low: +(close * 0.99).toFixed(2), volume: 100000 + step * 500 });
  }
  return out;
}
function quote(symbol) {
  const b = bars();
  const last = b[b.length - 1].close;
  return {
    name: '契约测试股', code: symbol, price: last, prevClose: +(last * 0.99).toFixed(2),
    date: END_DATE, time: '', dateFallback: false,
    open: +(last * 0.995).toFixed(2), high: +(last * 1.01).toFixed(2), low: +(last * 0.99).toFixed(2),
    change: +(last * 0.01).toFixed(2), changePct: 1.0,
    volume: 40808900, amount: 2171550000, turnover: 0.38, volumeRatio: 0.83,
    pe: 9.8, pb: 0.92, amplitude: 2.0, circulationValue: 1000, totalValue: 1200,
    bid: last, ask: last, market: 'tencent',
    fundamentals: { pe: 9.8, pb: 0.92, roe: 11.5, roeTtm: 11.5, grossMargin: 30, grossMarginTtm: 30, netMargin: 12, netMarginTtm: 12, revenueYoy: 5, totalValue: 1200, circulationValue: 1000, totalShares: 10000000000, industryName: '', valuationHistory: [], reportDate: '' },
  };
}

const stockData = require('../lib/stockData');
stockData.getQuote = async (symbol) => {
  if (symbol === 'UNKNOWN') return null;
  return quote(symbol);
};
stockData.getHistory = async () => bars();
stockData.getHistoryPeriod = async () => bars().slice(-120);
stockData.searchStocks = async (q) => [{ code: '601001', name: '契约测试股', market: 'CN', q: String(q || '') }];

const shareholderData = require('../lib/shareholderData');
shareholderData.getCompanyProfile = async () => ({ companyName: '契约测试股份有限公司', ownership: '民营（桩）', industry: '测试行业', mainBusiness: '零网络桩数据' });

// 资金量能结论：固定形状，覆盖前端实际消费字段
const capitalFlow = require('../lib/capitalFlow');
capitalFlow.analyzeCapitalFlow = async (symbol, name) => ({
  symbol,
  name: name || '契约测试股',
  moneyFlow: { daily: [], summary: {}, source: 'eastmoney' },
  marginTrading: null,
  volumeIndicators: { volumeState: { ratio20: 1.12 }, series: {} },
  conclusion: { signal: 'neutral', score: 55, label: '中性', bullScore: 30, bearScore: 25, reasons: [], grade: 'B', scoreBreakdown: {}, gateApplied: false, gateNote: null, flowSourceLabel: '东方财富资金流向' },
  floatMarketCapYi: 12.3,
  volumeEngine: {},
  rules: [],
  dataChannel: { usedChannel: 'eastmoney', fallbacks: [] },
});

// 深度分析底层：永不 resolve 的桩 → 任务保持 running，不写业务缓存/不触网络
const deepAnalysisMod = require('../lib/deepAnalysis');
deepAnalysisMod.deepAnalysis = () => new Promise(() => { /* 保持 running，测试结束由父进程 kill */ });

require('../server');
