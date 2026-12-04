/**
 * 资金量能分析路由（20261204d 自 server.js 拆出·第 4 期 Strangler 第二切片）
 * ----------------------------------------------------------------------------
 * 仅做路由搬运：handler 主体与 server.js L2373-2415 原实现逐字一致
 * （含行内注释、内部 require conclusionMeta try/catch、404/200 双分支）。
 * 挂载方式：server.js 中 app.use(capitalFlowRoutes)（路由内部保留完整 /api 前缀）。
 * 依赖方向：capitalFlowRoutes → lib/*，server.js 不反向依赖。
 */
const express = require('express');
const { inflight } = require('../lib/inflight');
const { getQuote, getHistory } = require('../lib/stockData');
const { analyzeCapitalFlow } = require('../lib/capitalFlow');
const { guard: fallbackGuard } = require('../lib/ai/fallbackGuard');

const router = express.Router();

// ---- 资金量能分析 API ----
// server.js 原位置 L2373-2415，handler 主体逐字一致
router.get('/api/capital-flow/:symbol', async (req, res) => {
  try {
    const symbol = req.params.symbol;
    const name = req.query.name || '';

    // [20261203d 第12条 S2] 只在取数层合并：getQuote / getHistory 各自独立 wrap，
    // analyzeCapitalFlow 业务分析不进入 inflight（保持原有降级边界）；key 与 quote/history 路由一致。
    const [quote, history] = await Promise.all([
      inflight(`quote|symbol=${symbol}|params=default`, () => getQuote(symbol), { maxMs: 18000 }),
      inflight(`history|symbol=${symbol}|range=daily`, () => getHistory(symbol, 'daily'), { maxMs: 18000 }).catch(() => []),
    ]);

    if (!quote) {
      // [第3期 D1 返工] 业务内"数据不足"分支：**保留 404 状态码**（契约 G4 明确要求），
      //   但在响应体里补 degraded/degradedReason（让前端能看到降级原因）。
      const degraded = fallbackGuard(null, { taskId: 'capital-flow', reason: '无法获取股票行情数据', _meta: null });
      return res.status(404).json({ error: '无法获取股票行情数据', degraded: true, degradedReason: degraded.degradedReason, _meta: null });
    }

    // 整体超时兜底：融资融券抓取已内部降级（最坏 ~8s），此处为最后防线，
    // 一旦超时直接返回错误，避免前端无限 loading。
    const OVERALL_TIMEOUT_MS = 15000;
    const result = await Promise.race([
      analyzeCapitalFlow(symbol, name || quote.name, quote, history),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`资金量能分析超时（>${OVERALL_TIMEOUT_MS / 1000}s）`)), OVERALL_TIMEOUT_MS)),
    ]);
    // [2-2] 结论卡数据自证头：dataTime / source / channelUsed / finality
    try {
      const { buildMeta } = require('../lib/conclusionMeta'); // 原 server.js 内部 require './lib/conclusionMeta'，路径相对 routes/ 调整
      result._meta = buildMeta({
        source: (result.moneyFlow && result.moneyFlow.source) || 'unknown',
        finality: result.dayFinal === true,
      });
    } catch (e) { void e; /* 自证头不影响业务响应 */ }
    res.json(result);
  } catch (err) {
    console.error('Capital flow error:', err);
    // [第3期 D1] fallbackGuard 接线：只修真空白，降级时保留 _meta 结构
    const degraded = fallbackGuard(null, { taskId: 'capital-flow', reason: err && err.message ? err.message : '资金量能分析路由异常' });
    res.status(200).json({ success: false, degraded: true, degradedReason: degraded.degradedReason, error: err.message, _meta: null, note: degraded.result.note });
  }
});

module.exports = router;
