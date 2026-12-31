#!/usr/bin/env node
'use strict';
/**
 * 第149条：外包开关唯一受控写入口（只写 start.vbs / start.bat 两个启停标记）
 * 不自动重启、不 kill 进程、不改数据库/配置 JSON。
 *
 * 用法：
 *   node scripts/apply_outsource_switch.js --mode on \
 *     --confirm-production-switch \
 *     --user-authorization "用户原话" \
 *     --authorization-anchor "文件/消息/时间锚点" \
 *     [--accept-empty-feed]
 *   node scripts/apply_outsource_switch.js --mode off
 * 可选：--root <启动器目录>（仅用于临时副本测试）、--evidence-dir <证据目录>
 */
const fs = require('fs');
const path = require('path');
const PROJECT_ROOT = path.resolve(__dirname, '..');
const { evaluate } = require('./check_outsource_readiness');

const VBS_SWITCH_RE = /^WshShell\.Environment\("PROCESS"\)\("EXAM_OUTSOURCE"\)\s*=\s*"(on|off)"\s*$/m;
const VBS_M008_RE = /^WshShell\.Environment\("PROCESS"\)\("EXAM_M008_LOCAL_CARD"\)\s*=\s*"(on|off)"\s*$/m;
const BAT_SWITCH_RE = /^set "EXAM_OUTSOURCE=(on|off)"\s*$/m;
const BAT_M008_RE = /^set "EXAM_M008_LOCAL_CARD=(on|off)"\s*$/m;

function argValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : '';
}

function stamp(d) {
  const p = n => String(n).padStart(2, '0');
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function writeEvidence(evidenceDir, kind, payload) {
  try {
    fs.mkdirSync(evidenceDir, { recursive: true });
    const name = kind + '-' + stamp(new Date()) + '-' + Math.random().toString(36).slice(2, 8) + '.json';
    const file = path.join(evidenceDir, name);
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
    return file;
  } catch (e) { return null; }
}

function isAscii(s) { return /^[\x00-\x7F]*$/.test(s); }

function main() {
  const args = process.argv.slice(2);
  const mode = argValue(args, '--mode');
  const confirm = args.includes('--confirm-production-switch');
  const acceptEmpty = args.includes('--accept-empty-feed');
  const authText = argValue(args, '--user-authorization').trim();
  const anchor = argValue(args, '--authorization-anchor').trim();
  const templateRoot = argValue(args, '--root') ? path.resolve(argValue(args, '--root')) : PROJECT_ROOT;
  const evidenceDir = argValue(args, '--evidence-dir') ? path.resolve(argValue(args, '--evidence-dir')) : path.join(PROJECT_ROOT, 'outbox', 'evidence');
  const vbsPath = path.join(templateRoot, 'start.vbs');
  const batPath = path.join(templateRoot, 'start.bat');
  const base = { taskId: 149, script: 'scripts/apply_outsource_switch.js', mode: mode || null, templateRoot, vbsPath, batPath, now: new Date().toISOString() };

  const refuse = (code, message, extra) => {
    const payload = Object.assign({}, base, { applied: false, code, message }, extra || {});
    const ev = writeEvidence(evidenceDir, 'outsource-switch-refused', payload);
    console.log(JSON.stringify(Object.assign({}, payload, { evidenceFile: ev }), null, 2));
    process.exit(2);
  };

  if (mode !== 'on' && mode !== 'off') refuse('BAD_MODE', '必须显式传 --mode on 或 --mode off');
  if (mode === 'off') {
    // 回退永远允许（不需要生产确认），但两个模板必须同时可写
  } else {
    const readiness = evaluate({ root: PROJECT_ROOT });
    if (!readiness.coverageReady) {
      refuse('COVERAGE_NOT_READY', 'coverageReady=false，拒绝写任何启动器文件', { coverage: readiness.coverage });
    }
    if (!confirm) refuse('MISSING_CONFIRM_PRODUCTION_SWITCH', '缺少 --confirm-production-switch', { coverageReady: readiness.coverageReady, feedReady: readiness.feedReady });
    if (!authText) refuse('MISSING_USER_AUTHORIZATION', '缺少 --user-authorization 用户原话', { coverageReady: readiness.coverageReady, feedReady: readiness.feedReady });
    if (!anchor) refuse('MISSING_AUTHORIZATION_ANCHOR', '缺少 --authorization-anchor 授权锚点', { coverageReady: readiness.coverageReady, feedReady: readiness.feedReady });
    if (!readiness.feedReady && !acceptEmpty) {
      refuse('EMPTY_FEED_NOT_ACCEPTED', 'feedReady=false 且未传 --accept-empty-feed，拒绝写', { coverageReady: readiness.coverageReady, feedReady: readiness.feedReady, missingValidModules: readiness.feed.missingValidModules });
    }
    base.readiness = { coverageReady: readiness.coverageReady, feedReady: readiness.feedReady, missingValidModules: readiness.feed.missingValidModules };
    base.userAuthorization = authText;
    base.authorizationAnchor = anchor;
    base.confirmProductionSwitch = true;
    base.acceptEmptyFeed = acceptEmpty;
  }

  if (!fs.existsSync(vbsPath) || !fs.existsSync(batPath)) {
    refuse('TEMPLATE_MISSING', 'start.vbs 或 start.bat 缺失，两者都不写', { vbsExists: fs.existsSync(vbsPath), batExists: fs.existsSync(batPath) });
  }
  let vbs = fs.readFileSync(vbsPath, 'utf8');
  let bat = fs.readFileSync(batPath, 'utf8');
  const batBom = bat.charCodeAt(0) === 0xFEFF;
  if (!VBS_SWITCH_RE.test(vbs) || !VBS_M008_RE.test(vbs)) {
    refuse('VBS_MARKER_MISSING', 'start.vbs 缺少 EXAM_OUTSOURCE / EXAM_M008_LOCAL_CARD 标记，两者都不写', {});
  }
  if (!BAT_SWITCH_RE.test(bat) || !BAT_M008_RE.test(bat)) {
    refuse('BAT_MARKER_MISSING', 'start.bat 缺少 EXAM_OUTSOURCE / EXAM_M008_LOCAL_CARD 标记，两者都不写', {});
  }

  // on：外包开；off：外包关。M008 本地卡默认保持 on（受 M008 双开关约束：on 时外包强制屏蔽）
  const nextVbs = vbs
    .replace(VBS_SWITCH_RE, 'WshShell.Environment("PROCESS")("EXAM_OUTSOURCE") = "' + mode + '"')
    .replace(VBS_M008_RE, 'WshShell.Environment("PROCESS")("EXAM_M008_LOCAL_CARD") = "on"');
  const nextBatBody = (batBom ? bat.slice(1) : bat)
    .replace(BAT_SWITCH_RE, 'set "EXAM_OUTSOURCE=' + mode + '"')
    .replace(BAT_M008_RE, 'set "EXAM_M008_LOCAL_CARD=on"');
  const nextBat = (batBom ? '\ufeff' : '') + nextBatBody;

  if (!isAscii(nextVbs)) {
    refuse('VBS_NOT_ASCII', 'start.vbs 内容不是纯 ASCII，拒绝写入', {});
  }

  // 先验证再写；写入前保留原内容以便第二个失败时回滚
  const vbsTmp = vbsPath + '.tmp-' + process.pid;
  const batTmp = batPath + '.tmp-' + process.pid;
  try {
    fs.writeFileSync(vbsTmp, nextVbs, { encoding: 'ascii' });
    fs.writeFileSync(batTmp, nextBatBody, { encoding: 'utf8' });
    fs.renameSync(vbsTmp, vbsPath);
    try {
      fs.renameSync(batTmp, batPath);
    } catch (e2) {
      try { fs.writeFileSync(vbsPath, vbs, { encoding: 'ascii' }); } catch (e3) { /* ignore */ }
      throw e2;
    }
  } catch (e) {
    try { if (fs.existsSync(vbsTmp)) fs.unlinkSync(vbsTmp); } catch (e1) { /* ignore */ }
    try { if (fs.existsSync(batTmp)) fs.unlinkSync(batTmp); } catch (e1) { /* ignore */ }
    refuse('WRITE_FAILED', '写入启动器失败：' + String(e && e.message || e), {});
  }

  const payload = Object.assign({}, base, {
    applied: true,
    wroteOnly: ['start.vbs', 'start.bat'],
    restartPerformed: false,
    killedProcess: false,
    m008LocalCard: 'on',
    vbsAscii: true,
    note: '只改启动器开关标记，未重启、未 kill 任何进程；重启由用户/验收方按授权另行执行。',
  });
  const ev = writeEvidence(evidenceDir, 'outsource-switch-applied', payload);
  console.log(JSON.stringify(Object.assign({}, payload, { evidenceFile: ev }), null, 2));
  process.exit(0);
}

if (require.main === module) main();
module.exports = { VBS_SWITCH_RE, VBS_M008_RE, BAT_SWITCH_RE, BAT_M008_RE };