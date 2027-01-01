'use strict';
/**
 * 第161条 P4：账号熔断只读状态与用户明确恢复 CLI。
 *
 * 用法：
 *   node scripts/exam_emergency_breaker.js status [--platform wb-desktop] [--account acct-a] [--json]
 *   node scripts/exam_emergency_breaker.js resume --platform wb-desktop --account acct-a \
 *     --quote "我已完成验证，恢复自动派发" --anchor "用户在原会话确认/时间/工单号"
 *   node scripts/exam_emergency_breaker.js probe-success --platform wb-desktop --account acct-a \
 *     --quote "开闸后用户授权只做一次低风险试探" --anchor "会话/时间/工单号" [--json]
 *
 * 退出码：0 正常；1 存在 open 熔断（status）；2 参数/状态错误。
 * 本 CLI 不访问网络、不尝试登录或验证码，只读写本机 breaker-state.json。
 */
const path = require('path');
const { BreakerStore } = require('../lib/examEmergencyBreaker');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) { args._.push(token); continue; }
    const eq = token.indexOf('=');
    if (eq >= 0) {
      args[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next == null || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function targetView(store, platform, account) {
  const key = store.key(platform, account);
  const cur = store.get(platform, account);
  return {
    key,
    platformKey: platform || null,
    accountKey: account || null,
    open: cur.open === true,
    consecutiveRisk: Number(cur.consecutiveRisk || 0),
    dispatchMode: cur.dispatchMode || (cur.open ? 'manual_or_emergency_only' : 'auto_allowed'),
    lastRiskSignal: cur.lastRiskSignal || null,
    lastRiskAt: cur.lastRiskAt || null,
    openedAt: cur.openedAt || null,
    openReason: cur.openReason || null,
    resumedAt: cur.resumedAt || null,
    lastProbeSuccessAt: cur.lastProbeSuccessAt || cur.lastSuccessAt || null,
    resumeAnchor: cur.resumeAnchor || null,
    recentEvents: Array.isArray(cur.events) ? cur.events.slice(-5) : [],
  };
}

function printHuman(views) {
  if (!views.length) {
    console.log('暂无熔断记录：所有账号均未达到连续 2 次明确风控阈值。');
    return;
  }
  for (const v of views) {
    console.log([
      `${v.open ? '【已熔断】' : '【未熔断】'} ${v.key}`,
      `连续风控=${v.consecutiveRisk}`,
      `模式=${v.dispatchMode}`,
      v.lastRiskSignal ? `最近信号=${v.lastRiskSignal} @ ${v.lastRiskAt || '时间未知'}` : null,
      v.openedAt ? `开闸时间=${v.openedAt} 原因=${v.openReason || '未知'}` : null,
      v.resumedAt ? `恢复时间=${v.resumedAt} 锚点=${v.resumeAnchor || '未记录'}` : null,
    ].filter(Boolean).join('\n  '));
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || 'status';
  const root = path.resolve(args.root || process.env.SA_EXAM_RUNNER_ROOT || path.join(__dirname, '..'));
  const store = new BreakerStore({ root });
  const platform = args.platform ? String(args.platform) : null;
  const account = args.account ? String(args.account) : null;
  const asJson = args.json === true || args.json === 'true';

  if (command === 'status') {
    let views;
    if (platform || account) {
      views = [targetView(store, platform, account)];
    } else {
      const keys = Object.keys(store.state.targets || {});
      views = keys.map((key) => {
        const [p, a] = key.split('::');
        return targetView(store, p === 'unknown' ? null : p, a === 'default' ? null : a);
      });
    }
    const anyOpen = views.some((v) => v.open);
    if (asJson) console.log(JSON.stringify({ ok: true, anyOpen, targets: views }, null, 2));
    else printHuman(views);
    process.exitCode = anyOpen ? 1 : 0;
    return;
  }

  if (command === 'resume') {
    if (!platform || !account) throw Object.assign(new Error('resume 需要 --platform 和 --account'), { code: 'ARG_REQUIRED' });
    if (!args.quote || args.quote === true) throw Object.assign(new Error('resume 需要 --quote 用户恢复原话'), { code: 'USER_RESUME_QUOTE_REQUIRED' });
    if (!args.anchor || args.anchor === true) throw Object.assign(new Error('resume 需要 --anchor 恢复锚点（会话/时间/工单号）'), { code: 'USER_RESUME_ANCHOR_REQUIRED' });
    const result = store.userResume({
      platformKey: platform,
      accountKey: account,
      userQuote: String(args.quote),
      anchor: String(args.anchor),
      mode: args.mode ? String(args.mode) : 'user_confirmed',
    });
    const view = targetView(store, platform, account);
    if (asJson) console.log(JSON.stringify({ ok: true, resumed: true, result: view, quoteLength: String(args.quote).length }, null, 2));
    else console.log(`已恢复 ${view.key}：后续新任务可重新进入自动派发；已发送/unknown_after_send 任务不会自动重发。`);
    process.exitCode = 0;
    return;
  }

  if (command === 'probe-success') {
    if (!platform || !account) throw Object.assign(new Error('probe-success 需要 --platform 和 --account'), { code: 'ARG_REQUIRED' });
    if (!args.anchor || args.anchor === true) {
      throw Object.assign(new Error('probe-success 恢复开闸账号需要 --anchor 授权锚点'), { code: 'USER_RESUME_ANCHOR_REQUIRED' });
    }
    const result = store.lowRiskProbeSuccess({
      platformKey: platform,
      accountKey: account,
      userQuote: args.quote && args.quote !== true ? String(args.quote) : null,
      anchor: String(args.anchor),
      at: args.at ? String(args.at) : undefined,
    });
    const view = targetView(store, platform, account);
    if (asJson) console.log(JSON.stringify({ ok: true, probeSuccess: true, result: view }, null, 2));
    else console.log(`已记录低风险试探成功并恢复 ${view.key}。`);
    process.exitCode = 0;
    return;
  }

  throw Object.assign(new Error(`未知命令：${command}（支持 status/resume/probe-success）`), { code: 'UNKNOWN_COMMAND' });
}

try {
  main();
} catch (e) {
  const code = e && e.code || 'BREAKER_CLI_FAILED';
  console.error(`${code}: ${e && e.message || e}`);
  process.exitCode = code === 'ARG_REQUIRED' || String(code).startsWith('USER_RESUME') || code === 'UNKNOWN_COMMAND' ? 2 : 1;
}
