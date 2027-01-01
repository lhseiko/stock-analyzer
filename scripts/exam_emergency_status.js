#!/usr/bin/env node
'use strict';

/**
 * 第 161 条：应急桥只读诊断命令。
 *
 * 只访问本机 loopback 状态接口并读取 watcher 状态文件；不触发扫描、不重启进程、
 * 不核销 grant、不改 review/候选/正式 feed。用于把“黑窗口没反应/JSON 看不懂”
 * 转成中文原因和人工补救动作。
 *
 * 用法：
 *   node scripts/exam_emergency_status.js
 *   node scripts/exam_emergency_status.js --json
 *   node scripts/exam_emergency_status.js --base-url http://127.0.0.1:3005
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_BASE_URL = 'http://127.0.0.1:3005';
const DEFAULT_STALE_MS = 150_000;

const STATUS_FILES = Object.freeze({
  inbox: 'exam/manual-transport/inbox-watcher.status.json',
  review: 'exam/manual-transport/review-watcher.status.json',
});

const START_HINT = [
  '在你自己的 PowerShell 窗口执行：',
  "Set-Location -LiteralPath 'D:\\stock analyzer\\stock-analyzer'",
  "$env:SA_EMERGENCY_INBOX_WATCHER = 'on'",
  "$env:SA_EMERGENCY_REVIEW_WATCHER = 'on'",
  "& 'D:\\nodejs\\node.exe' server.js",
].join('\n');

const CODE_ADVICE = Object.freeze({
  SERVER_DOWN: {
    severity: 'error',
    title: '3005 工作台服务未响应',
    action: `检查启动 3005 的黑窗口是否已关闭；需要自动桥时重新启动。\n${START_HINT}`,
  },
  WATCHER_NOT_ATTACHED: {
    severity: 'warn',
    title: '当前 3005 未挂载该 watcher',
    action: '确认运行的是包含第 161 条应急桥代码的 server.js；如为有意停用，可忽略。否则按上面的启动命令重启 3005。',
  },
  WATCHER_DISABLED: {
    severity: 'warn',
    title: 'watcher 被环境变量关闭或尚未启动',
    action: '需要自动导入/自动提交时，将对应 SA_EMERGENCY_*_WATCHER 设为 on 后重启 3005；停机期间文件不会丢，启动后会补扫。',
  },
  WATCHER_STALE: {
    severity: 'error',
    title: 'watcher 心跳或最近扫描时间过旧',
    action: '黑窗口可能卡住或进程已异常。先看窗口报错；确认可停止后关闭旧进程，再用启动命令重启。重启会补扫，不会重复写已幂等的候选。',
  },
  SCAN_ERROR: {
    severity: 'error',
    title: '最近一轮扫描抛错',
    action: '保留错误信息和对应包目录；常见原因是状态文件/答卷 JSON 被占用、权限或磁盘异常。修复后可手动扫描，必要时重启 3005。',
  },
  CONTENT_INJECTION: {
    severity: 'error',
    title: '答案被提交前安全校验拦截（CONTENT_INJECTION）',
    action: '不要强行提交旧文件。保留原件和 .import.json；新增不含 HTML/尖括号自动链接的答案版本，让 inbox 重新导入后再走阅卷。该拦截发生在 grant 核销前，不应扣 WB 授权次数。',
  },
  PRIVACY_VIOLATION: {
    severity: 'error',
    title: '答案疑似包含不应转运的隐私信息（PRIVACY_VIOLATION）',
    action: '停止自动转运，按人工应急流程脱敏并保留原件；不要把密钥、Cookie、Token 或无关个人信息发给外部 AI。',
  },
  NO_NORMALIZED_ANSWER: {
    severity: 'error',
    title: '导入记录里没有可提交的归一化答案',
    action: '检查该 import 的 .import.json/issues；需要修复答案格式并生成新导入，不能手工伪造 normalizedAnswer。',
  },
  IMPORT_HAS_BLOCKING_ISSUES: {
    severity: 'error',
    title: '答案仍有阻断性解析问题',
    action: '按 issues 修正为新答案版本或走既有 reparse 流程；阻断未消除前不要提交 WB pass。',
  },
  VALIDATION_FAILED: {
    severity: 'error',
    title: 'WB 结论对应的服务端复验未通过',
    action: '查看服务端 review JSON 的 validation.errors；保留 WB 原文，不代改结论。修正答案/数据后另走新版本和新授权。',
  },
  REVIEW_JSON_INVALID: {
    severity: 'error',
    title: 'WB 阅卷文件不是合法 JSON',
    action: '不要手工替 WB 写结论。保留损坏文件，请 WorkBuddy 重新写到指定 wb-review*.json；修复前 watcher 会退避重试。',
  },
  REVIEW_FIELDS_MISSING: {
    severity: 'error',
    title: 'WB 阅卷 JSON 缺少必填字段',
    action: '保留原文件，请 WorkBuddy 按阅卷卡补齐 packageId/importId/grantId/reviewer/decision/reviewedAt 等字段后另存或修正；豆包不代填 decision。',
  },
  PACKAGE_SCOPE_MISMATCH: {
    severity: 'error',
    title: '阅卷文件与所在 package/exam 范围不一致',
    action: '确认 WB 写对了包目录和 importId；不要跨包复用 review。由 WB 生成对应包的新 review 文件。',
  },
  IMPORT_NOT_FOUND: {
    severity: 'error',
    title: 'review 指向的 import 不存在',
    action: '先确认答案已被 inbox 导入且 importId 正确；未导入时修复答案并等待/手动扫描 inbox，不能手工编造 import 记录。',
  },
  EMERGENCY_GRANT_MISSING: {
    severity: 'error',
    title: '缺少匹配的应急 grant',
    action: '自动提交必须有用户授权的最小 grant。不要改本地 used 或复用别的包/考试 grant；需要新授权时由用户明确确认后创建。',
  },
  EMERGENCY_GRANT_EXPIRED: {
    severity: 'error',
    title: 'grant 已过期',
    action: '不要延长旧 grant 的 used 记录；如用户继续授权，创建新的短 TTL、限定 event/package/exam 和日限额 grant。',
  },
  EMERGENCY_GRANT_SCOPE_MISMATCH: {
    severity: 'error',
    title: 'grant 范围不匹配',
    action: '核对 event/package/exam/reviewer/source/transport 范围；不能用其他股票、包或通道的 grant 顶替。',
  },
  EMERGENCY_GRANT_QUOTA_EXCEEDED: {
    severity: 'error',
    title: 'grant 日限额或总次数已用完',
    action: '这是预期限流，不是程序崩溃。不要删除/改写 used；等待额度重置，或在用户明确授权后为新返工轮次创建新的最小 grant。',
  },
  EMERGENCY_REVIEWER_NOT_ALLOWED: {
    severity: 'error',
    title: '阅卷方不在授权 reviewer 池',
    action: '使用授权的 WorkBuddy 阅卷，或由用户明确调整授权范围；豆包不能自阅或把自己加入 reviewer 池。',
  },
  AUTO_REVIEWER_NOT_ALLOWED: {
    severity: 'error',
    title: '自动提交 reviewer 不在 autoSubmit 允许池',
    action: '确认 grant.autoSubmitReviewerPool 与实际 WB reviewer；不要为图省事把任意 reviewer 加进自动池。',
  },
  AUTO_REVIEW_SUBMIT_DISABLED: {
    severity: 'warn',
    title: '服务端未开启自动提交能力',
    action: '当前版本要求显式 autoSubmit grant；如只是人工 CLI 提交，可按授权运行 exam_emergency_submit_review.js。',
  },
  AUTO_SUBMIT_NOT_ENABLED: {
    severity: 'info',
    title: '该 grant 未开启自动提交（跳过，不扣次数）',
    action: '这是安全跳过，不是失败。需要自动提交时，由用户授权新的 autoSubmit grant；旧 grant 不自动升级。',
  },
  SELF_REVIEW_FORBIDDEN: {
    severity: 'error',
    title: '考生与阅卷方相同，触发自阅禁止',
    action: '保留结论并改由独立阅卷方处理；豆包应急生成的答案不能由豆包/WB 同一身份自阅。',
  },
  CANDIDATE_WRITE_FAILED: {
    severity: 'error',
    title: '候选 feed 写入失败',
    action: '检查 data/feed/exam-candidates 权限、磁盘空间和候选冲突；服务端未确认写入前不要重复核销或手工覆盖候选。',
  },
  CANDIDATE_CONFLICT: {
    severity: 'error',
    title: '候选写入发生冲突',
    action: '保留现有候选和服务端错误，不覆盖旧合格值；核对 feedId/attemptId 后再决定是否走新版本。',
  },
  REVIEW_REJECTED: {
    severity: 'warn',
    title: 'WB 已独立判 reject（业务拒绝，不是 watcher 故障）',
    action: '读取 WB comment；修正答案后作为新版本导入，并在用户授权新 grant 后重新阅卷。旧 reject、review 和 grant 使用记录保留。',
  },
  ALREADY_SUBMITTED: {
    severity: 'ok',
    title: '该 review 已提交，重扫幂等跳过',
    action: '无需处理；grant 不会重复核销，候选不会重复写入。',
  },
  IDEMPOTENT_REPLAY: {
    severity: 'ok',
    title: '重复回放已被幂等识别',
    action: '无需处理。',
  },
});

const DEFAULT_ADVICE = {
  error: {
    title: '存在需要人工处理的阻断码',
    action: '保留对应包目录、状态 JSON 和错误码；按 51 号回退卡处理，不要手工改 grant.used、WB 原文或候选文件。',
  },
  warn: {
    title: '存在等待/重试或非阻断注意项',
    action: '查看 message 与 nextRetryAt；若持续不恢复，按 51 号回退卡重启或转人工路径。',
  },
  info: {
    title: '当前为安全跳过/幂等状态',
    action: '无需处理。',
  },
  ok: {
    title: '正常',
    action: '无需处理。',
  },
};

function adviceForCode(code, context = {}) {
  const known = CODE_ADVICE[code];
  if (known) return { code, ...known };
  const status = String(context.lastStatus || '').toLowerCase();
  const severity = status === 'retry' || status.startsWith('waiting') ? 'warn' : 'error';
  return { code: code || 'UNKNOWN_ERROR', ...DEFAULT_ADVICE[severity] };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq >= 0) {
      args[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else { args[key] = next; i += 1; }
  }
  return args;
}

function readJsonSafe(file) {
  try {
    return { exists: true, json: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    return { exists: fs.existsSync(file), error: error.message, json: null };
  }
}

function isoTime(value) {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function ageMs(value, now = Date.now()) {
  const t = Date.parse(value || '');
  return Number.isFinite(t) ? Math.max(0, now - t) : null;
}

function formatAge(ms) {
  if (ms === null || ms === undefined) return '未知';
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒前`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟前`;
  return `${(ms / 3_600_000).toFixed(1)} 小时前`;
}

function dedupeActions(actions) {
  const seen = new Set();
  const out = [];
  for (const action of actions) {
    const key = [action.severity, action.code, action.packageId, action.file, action.detail].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(action);
  }
  return out;
}

function evaluateWatcher(kind, input = {}, now = Date.now()) {
  const label = kind === 'review' ? 'WB 阅卷自动提交桥' : 'inbox 答案导入桥';
  const actions = [];
  const http = input.http || {};
  const file = input.file || null;
  const fileReadError = input.fileReadError || null;

  if (http.reachable === false) {
    const lastAt = file && (file.lastPersistedAt || file.lastSuccessAt || file.lastScanAt);
    actions.push({
      ...adviceForCode('SERVER_DOWN'),
      component: kind,
      detail: http.error || 'fetch failed',
      packageId: null,
      file: null,
    });
    return {
      kind,
      label,
      severity: 'error',
      active: false,
      reachable: false,
      lastAt,
      ageMs: ageMs(lastAt, now),
      totals: file && file.totals || null,
      actions,
    };
  }

  const watcher = http.watcher || {};
  const active = watcher.active === true;
  const lastAt = watcher.lastSuccessAt || watcher.lastScanAt || watcher.startedAt
    || (file && (file.lastSuccessAt || file.lastScanAt || file.lastPersistedAt));
  const staleMs = Number(input.staleMs || DEFAULT_STALE_MS);
  const lastAge = ageMs(lastAt, now);

  if (watcher.mode === 'not_attached' || (!active && watcher.mode === 'not_attached')) {
    actions.push({ ...adviceForCode('WATCHER_NOT_ATTACHED'), component: kind, detail: watcher.message || null });
  } else if (!active) {
    actions.push({ ...adviceForCode('WATCHER_DISABLED'), component: kind, detail: watcher.stoppedAt ? `stoppedAt=${watcher.stoppedAt}` : (watcher.message || null) });
  } else {
    if (watcher.lastError || (watcher.consecutiveErrors || 0) > 0) {
      const code = (watcher.lastError && watcher.lastError.code) || 'SCAN_ERROR';
      actions.push({
        ...adviceForCode(code),
        component: kind,
        detail: (watcher.lastError && (watcher.lastError.message || watcher.lastError.at)) || `consecutiveErrors=${watcher.consecutiveErrors}`,
      });
    }

    if (lastAge !== null && lastAge > staleMs) {
      actions.push({
        ...adviceForCode('WATCHER_STALE'),
        component: kind,
        detail: `最近扫描/成功时间为 ${isoTime(lastAt) || '无效时间'}，已超过 ${Math.round(staleMs / 1000)} 秒`,
      });
    }
  }

  if (kind === 'review') {
    const files = watcher.files || {};
    for (const item of Object.values(files)) {
      if (!item || !['blocked', 'retry', 'waiting_retry'].includes(item.lastStatus)) continue;
      const code = item.lastErrorCode || (item.lastStatus === 'blocked' ? 'REVIEW_BLOCKED' : 'REVIEW_RETRY');
      const advice = adviceForCode(code, { lastStatus: item.lastStatus });
      actions.push({
        ...advice,
        component: kind,
        packageId: item.packageId || null,
        file: item.file || null,
        detail: [item.lastMessage, item.nextRetryAt ? `nextRetryAt=${item.nextRetryAt}` : null].filter(Boolean).join('；') || null,
      });
    }
  } else {
    const fresh = watcher.lastSummary && Array.isArray(watcher.lastSummary.fresh) ? watcher.lastSummary.fresh : [];
    for (const item of fresh.filter((x) => x.ok === false)) {
      const codes = Array.isArray(item.issueCodes) && item.issueCodes.length ? item.issueCodes : ['IMPORT_HAS_BLOCKING_ISSUES'];
      for (const code of codes) {
        actions.push({
          ...adviceForCode(code),
          component: kind,
          packageId: item.packageId || null,
          file: item.file || null,
          detail: `state=${item.state || 'FAILED'}`,
        });
      }
    }
  }

  if (fileReadError) {
    actions.push({
      ...adviceForCode('SCAN_ERROR'),
      component: kind,
      detail: `状态文件读取失败：${fileReadError}`,
    });
  }

  const severity = actions.some((a) => a.severity === 'error')
    ? 'error'
    : actions.some((a) => a.severity === 'warn') ? 'warn' : 'ok';

  return {
    kind,
    label,
    severity,
    reachable: true,
    active,
    mode: watcher.mode || null,
    lastAt: isoTime(lastAt),
    ageMs: lastAge,
    consecutiveErrors: watcher.consecutiveErrors || 0,
    totals: watcher.totals || null,
    actions: dedupeActions(actions),
  };
}

function evaluateHealth(input = {}, now = Date.now()) {
  const inbox = evaluateWatcher('inbox', input.inbox || {}, now);
  const review = evaluateWatcher('review', input.review || {}, now);
  const actions = dedupeActions([...inbox.actions, ...review.actions]);
  const severity = actions.some((a) => a.severity === 'error')
    ? 'error'
    : actions.some((a) => a.severity === 'warn') ? 'warn' : 'ok';
  const summary = severity === 'error'
    ? '有阻断或服务未运行，需要按下面动作处理。'
    : severity === 'warn'
      ? '桥在运行，但有停用、重试或业务拒绝等注意项。'
      : '两个应急桥当前正常，未发现需要人工处理的错误。';
  return {
    schemaVersion: 'r161-emergency-status-v1',
    checkedAt: new Date(now).toISOString(),
    baseUrl: input.baseUrl || DEFAULT_BASE_URL,
    severity,
    ok: severity !== 'error',
    summary,
    components: { inbox, review },
    actions,
  };
}

function fetchJsonOnce(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.get({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      protocol: target.protocol,
      // 诊断 CLI 是一次性进程：禁用 keep-alive 并让服务端关连接，避免 Windows 下
      // process.exit 与正在关闭的 socket 句柄竞争（Trae 52 号 B1：exit=127/libuv 断言）。
      agent: false,
      headers: { Connection: 'close' },
      timeout: timeoutMs,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode || 0, json });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('REQUEST_TIMEOUT'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
  });
}

async function fetchWatcher(baseUrl, kind, timeoutMs = 2500) {
  const url = `${baseUrl}/api/exam/emergency/${kind}-watcher`;
  try {
    const res = await fetchJsonOnce(url, timeoutMs);
    const json = res.json;
    if (res.status < 200 || res.status >= 300 || !json || json.ok === false) {
      return { reachable: true, httpStatus: res.status, watcher: null, error: (json && (json.error || json.message)) || `HTTP_${res.status}` };
    }
    return { reachable: true, httpStatus: res.status, watcher: json.watcher || null };
  } catch (error) {
    const detail = error.code
      || error.message
      || error.name
      || 'FETCH_FAILED';
    return { reachable: false, error: detail };
  }
}

function collectFile(root, kind) {
  const file = path.join(root, STATUS_FILES[kind]);
  const read = readJsonSafe(file);
  return { file, fileStatus: read.json, fileReadError: read.exists && !read.json ? read.error : null };
}

function formatText(health) {
  const icon = { error: '【异常】', warn: '【注意】', ok: '【正常】' };
  const lines = [];
  lines.push(`第 161 条应急桥诊断：${icon[health.severity]}${health.summary}`);
  lines.push(`检查时间：${new Date(health.checkedAt).toLocaleString('zh-CN', { hour12: false })}`);
  lines.push('');
  for (const c of [health.components.inbox, health.components.review]) {
    const state = !c.reachable ? '3005 无响应' : c.active ? `运行中（${c.mode || 'unknown'}）` : '未运行/未挂载';
    lines.push(`${icon[c.severity]} ${c.label}：${state}；最近成功/扫描：${c.lastAt ? formatAge(c.ageMs) : '无记录'}`);
    if (c.totals) {
      const t = c.totals;
      if (c.kind === 'review') {
        lines.push(`  累计计数：扫描 ${t.scans ?? 0}，自动提交跃迁 ${t.submitted ?? 0}，幂等 ${t.idempotent ?? 0}，跳过 ${t.skipped ?? 0}，重试 ${t.retry ?? 0}，阻断 ${t.blocked ?? 0}，错误 ${t.errors ?? 0}`);
      } else {
        lines.push(`  累计计数：扫描 ${t.scans ?? 0}，新文件 ${t.freshFiles ?? 0}，需修复 ${t.needsRepairFiles ?? 0}，noop ${t.noopFiles ?? 0}，错误 ${t.errors ?? 0}`);
      }
    }
  }
  if (health.actions.length) {
    lines.push('');
    lines.push('处理建议：');
    health.actions.slice(0, 20).forEach((a, i) => {
      lines.push(`${i + 1}. [${a.code}] ${a.title}`);
      const where = [a.component, a.packageId, a.file].filter(Boolean).join(' / ');
      if (where) lines.push(`   位置：${where}`);
      if (a.detail) lines.push(`   详情：${a.detail}`);
      lines.push(`   动作：${a.action}`);
    });
    if (health.actions.length > 20) lines.push(`……另有 ${health.actions.length - 20} 项，使用 --json 查看完整列表。`);
  }
  lines.push('');
  lines.push('说明：本命令只读；不会自动重启、扫描、重放 grant 或修改 WB 结论。完整回退见 51-应急桥失败提示与回退卡.md。');
  return lines.join('\n');
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help || args.h) {
    console.log('用法: node scripts/exam_emergency_status.js [--json] [--base-url http://127.0.0.1:3005] [--root <repo>]');
    return 0;
  }
  const root = path.resolve(args.root || ROOT);
  const baseUrl = String(args['base-url'] || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const [inboxHttp, reviewHttp] = await Promise.all([
    fetchWatcher(baseUrl, 'inbox'),
    fetchWatcher(baseUrl, 'review'),
  ]);
  const inboxFile = collectFile(root, 'inbox');
  const reviewFile = collectFile(root, 'review');
  const health = evaluateHealth({
    baseUrl,
    inbox: { http: inboxHttp, file: inboxFile.fileStatus, fileReadError: inboxFile.fileReadError },
    review: { http: reviewHttp, file: reviewFile.fileStatus, fileReadError: reviewFile.fileReadError },
  });
  if (args.json) console.log(JSON.stringify(health, null, 2));
  else console.log(formatText(health));
  return health.ok ? 0 : 1;
}

if (require.main === module) {
  // 不主动 process.exit：等待 Connection: close 的 socket 自然收尾，避免 libuv 退出断言。
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error('EMERGENCY_STATUS_FAILED:', error && error.stack || error);
    process.exitCode = 2;
  });
}

module.exports = {
  CODE_ADVICE,
  adviceForCode,
  ageMs,
  evaluateHealth,
  evaluateWatcher,
  formatAge,
  formatText,
  parseArgs,
};
