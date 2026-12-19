/**
 * 健康检查与数据面板路由（20261204d 自 server.js 拆出·第 4 期 Strangler）
 * ----------------------------------------------------------------------------
 * 仅做路由搬运：两个 handler 主体与 server.js L253-278 原实现逐字一致
 * （含行内注释与字段顺序），输出格式零变化。
 * 挂载方式：server.js 中 app.use(healthRoutes)（路由内部保留完整 /api 前缀）。
 * 依赖方向：healthRoutes → lib/*，server.js 不反向依赖 healthRoutes。
 */
const express = require('express');
const path = require('path');

// 依赖：从 lib/ 读（与 server.js 原 require 同一模块，避免循环）
const requestLogger = require('../lib/requestLogger');
const healthMetrics = require('../lib/healthMetrics');
const channelHealth = require('../lib/channelHealth');
const channelDrill = require('../lib/channelDrill');
// [第62条 S3] 数据到位对账：health 直接算库，不读落盘 json（07 §二 S3 / Trae 补丁 2）
const dataArrival = require('../lib/dataArrival');
// [第104条] 运行健康汇聚层：只读告警台账查询 + 独立查询页
const healthAlerts = require('../lib/healthAlerts');

const router = express.Router();

// 常量（与 server.js APP_VERSION 同值；4-2 升 b 串，两处同步改）
const APP_VERSION = '20261219r';
const { VALUATION_MODEL_HASH } = require('../lib/valuationModelHash');

// ---- 轻量健康检查 ----
// server.js 原位置 L253-266，handler 主体逐字一致
router.get('/api/health', (req, res) => {
  // [第62条 S3] arrivals：当日该入库的到位情况。snapshot() 自带 try/catch，
  // 但这里再包一层，保证任何异常都不会把探活端点打成 500（07 §二 S3 硬约束）。
  let arrivals = null;
  try {
    arrivals = dataArrival.snapshot();
  } catch (e) {
    arrivals = { stale: true, reason: String((e && e.message) || e) };
  }
  res.json({
    status: 'ok',
    version: APP_VERSION,
    // 20261016b（审计 G5）：估值模型哈希，深度分析缓存门控键之一；变化即触发旧缓存失效重算
    valuationModelHash: VALUATION_MODEL_HASH,
    uptime: Math.round(process.uptime()),
    mem: Math.round(process.memoryUsage().rss / 1024 / 1024),
    logWriteFailures: requestLogger.getWriteFailures(), // [20261111f 收口小补] 请求日志写失败累计（可观测）
    metrics: healthMetrics.snapshot(), // [② 健康指标] 缓存命中率（分子分母同暴露）+ LLM 四类计数
    dataChannels: channelHealth.snapshot(), // [20261203d 第12条 S1] 4 条上游通道探针状态（与 metrics 同级）
    channelDrill: channelDrill.readSwitch(), // [S4] 演练开关状态（active/expiresAt），前端据此区分「演练中」与「通道异常」
    arrivals, // [第62条 S3] {stale, dueDate, finalized, dailyBars, capitalFlow, alert, totalMissing}
  });
});

// ---- 数据健康面板 ----
// server.js 原位置 L271-278，handler 主体逐字一致
// [20261111f] P2-2 数据健康面板：聚合近 7 天 requests-*.jsonl
// （总调用数 / 异常率 status>=400 / 平均耗时 / 各数据源降级次数）。
// 结构化日志自 2026-11-11 起生效，更早日志为纯文本未纳入统计（effectiveFrom 如实下发）。
router.get('/api/health/dashboard', (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || requestLogger.DASHBOARD_DAYS, 1), 30);
    res.json({ ok: true, version: APP_VERSION, metrics: healthMetrics.snapshot(), dataChannels: channelHealth.snapshot(), channelDrill: channelDrill.readSwitch(), ...requestLogger.aggregateDashboard(days) });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ---- [第104条] 运行健康汇聚层：统一告警台账（只读 GET，不触发采集、不写盘） ----
router.get('/api/health/alerts', (req, res) => {
  try {
    const out = healthAlerts.getAlertsForApi({ query: req.query });
    res.set('Cache-Control', 'no-store');
    res.status(out.status).json(out.body);
  } catch (e) {
    // 任何异常都返回 JSON，绝不落入 SPA catch-all 变成 200 HTML
    res.status(500).json({ ok: false, error: 'LEDGER_READ_FAILED' });
  }
});

// ---- [第104条] 独立只读查询页（显式路由，真实 HTML + no-store，不落 catch-all 首页） ----
router.get('/health-alerts', (req, res) => {
  try {
    const file = path.join(__dirname, '..', 'public', 'health-alerts.html');
    res.set('Cache-Control', 'no-store');
    res.sendFile(file, (err) => {
      if (err && !res.headersSent) {
        res.status(500).type('text/plain').send('health-alerts unavailable');
      }
    });
  } catch (e) {
    res.status(500).type('text/plain').send('health-alerts unavailable');
  }
});

module.exports = router;
