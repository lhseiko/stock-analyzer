#!/usr/bin/env node
'use strict';
/**
 * 第161条 A12 真实样卷准备器（只生成本地应急包，不发题、不联网、不调用模型）。
 *
 * 用法：
 *   node scripts/exam_emergency_prepare.js \
 *     --date 2027-01-04 --module M023 --symbol 601318 \
 *     --target-name 中国平安 --slot 15:30 \
 *     --event evt_161_a12_20270104 --package pkg_161_a12_m023_601318_20270104
 *
 * 同 slot 多股整组（按每文件最多 4 题自动分文件）：
 *   node scripts/exam_emergency_prepare.js \
 *     --date 2027-01-04 --module M023 --slot 15:30 --all-slot \
 *     --event evt_161_a17_full_20270104 --package pkg_161_a17_m023_full_20270104
 */
const fs = require('fs');
const path = require('path');
const E = require('../lib/examEmergency');
const Plan = require('../lib/examRunnerPlan');

function argValue(args, name, fallback = null) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}

function anchorOf(text) {
  const chars = Array.from(String(text || ''));
  return {
    first10: chars.slice(0, 10).join(''),
    last10: chars.slice(-10).join(''),
    count: chars.length,
  };
}

function main(argv = process.argv.slice(2)) {
  const date = argValue(argv, '--date');
  const moduleId = argValue(argv, '--module', 'M023');
  const allSlot = argv.includes('--all-slot');
  const symbolsArg = argValue(argv, '--symbols');
  const symbols = symbolsArg ? String(symbolsArg).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const symbol = argValue(argv, '--symbol', symbols ? symbols[0] : '601318');
  const targetName = argValue(argv, '--target-name', symbols || allSlot ? null : symbol);
  const slot = argValue(argv, '--slot', '15:30');
  const profile = argValue(argv, '--profile', 'normal');
  const root = argValue(argv, '--root') || process.env.SA_EXAM_RUNNER_TEST_ROOT || path.resolve(__dirname, '..');
  const scopeTag = allSlot ? `${slot.replace(':', '')}-all` : (symbols ? symbols.join('-') : symbol);
  const eventId = argValue(argv, '--event', `evt_161_prepare_${date.replace(/-/g, '')}_${scopeTag}`);
  const packageId = argValue(argv, '--package', `pkg_161_prepare_${moduleId.toLowerCase()}_${scopeTag}_${date.replace(/-/g, '')}`);
  const userQuote = argValue(argv, '--user-quote', '');

  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    console.error('USAGE: --date YYYY-MM-DD [--module M023 --symbol 601318 | --symbols 601318,600909 | --all-slot] [--slot 15:30]');
    return 2;
  }

  const plan = Plan.planDay({ operatingDate: date, allowAnyDate: true, profile });
  const stockNames = new Map();
  try {
    const watchlistFile = path.resolve(__dirname, '..', 'data', 'watchlist.json');
    for (const item of JSON.parse(fs.readFileSync(watchlistFile, 'utf8'))) {
      if (item && item.symbol && item.name) stockNames.set(String(item.symbol), String(item.name).replace(/\s+/g, ''));
    }
  } catch (_) { /* 名称仅用于考生可见模板；缺失时回退代码。 */ }
  for (const t of plan.aiTasks || []) {
    const code = t.targetSlug || String(t.examId || '').match(/(\d{6})/)?.[1];
    if (code && !t.targetName && stockNames.has(code)) t.targetName = stockNames.get(code);
  }
  const matches = (plan.aiTasks || []).filter((t) => {
    const id = String(t.examId || t.taskId || '');
    const sameModuleSlot = String(t.moduleId || '') === moduleId && (!slot || String(t.slot || '') === slot);
    if (!sameModuleSlot) return false;
    if (allSlot) return true;
    const wanted = symbols || [symbol];
    return wanted.some((code) => String(t.targetSlug || '') === code || id.includes(code));
  });

  if (!matches.length) {
    console.error(JSON.stringify({ ok: false, code: 'TARGET_TASK_NOT_FOUND', date, moduleId, symbol, symbols, allSlot, slot }, null, 2));
    return 3;
  }
  if (!allSlot && !symbols && matches.length > 1) {
    console.error(JSON.stringify({
      ok: false,
      code: 'MULTIPLE_TARGET_TASKS_USE_SLOT_OR_EXAM',
      matches: matches.map((t) => ({ examId: t.examId, slot: t.slot, answerMode: t.answerMode || t.schemaId })),
    }, null, 2));
    return 4;
  }

  const built = E.buildTransportFiles(matches, {});
  if (!built.files.length) {
    console.error(JSON.stringify({
      ok: false,
      code: 'TASK_NOT_EXPORTABLE',
      excluded: built.excluded,
      oversize: built.oversize,
    }, null, 2));
    return 5;
  }

  const anchor = userQuote ? anchorOf(userQuote) : null;
  const store = new E.EmergencyStore({ root });
  const packageExistedBefore = fs.existsSync(store.packageFile(packageId));
  const event = store.createEvent({
    eventId,
    userQuote: userQuote || null,
    anchor,
  });
  const singleMode = !allSlot && !symbols;
  const created = store.createPackage({
    eventId,
    packageId,
    operatingDate: date,
    profile,
    materialPolicy: 'external_self_search',
    targetName,
    targetCode: singleMode ? symbol : null,
    plannedFiles: built.files,
  });

  const packageDir = store.packageDir(packageId);
  const files = created.pkg.files.map((file) => ({
    fileNo: file.fileNo,
    answerMode: file.answerMode,
    slot: file.slot,
    questionCount: file.questions.length,
    examIds: file.questions.map((q) => q.examId),
    targetCodes: file.questions.map((q) => q.targetSlug),
    targetNames: file.questions.map((q) => q.targetName),
    paperSha256: file.paperSha256,
    questionPath: path.join(packageDir, file.renderedPath),
    inboxPattern: path.join(packageDir, 'inbox', `${String(file.fileNo).padStart(3, '0')}-*-answer.md`),
  }));
  const first = files[0];
  const result = {
    ok: true,
    root,
    eventId,
    packageId,
    operatingDate: date,
    moduleId,
    slot,
    selection: allSlot ? 'all_same_slot' : (symbols ? 'symbols' : 'single'),
    examId: singleMode ? first.examIds[0] : null,
    symbol: singleMode ? symbol : null,
    targetName,
    answerMode: first.answerMode,
    platformKey: created.pkg.files[0].questions[0].platformKey,
    targetLane: created.pkg.files[0].questions[0].targetLane,
    paperSha256: first.paperSha256,
    fileCount: files.length,
    examCount: files.reduce((n, f) => n + f.examIds.length, 0),
    files,
    packageDir,
    questionPath: first.questionPath,
    inboxDir: path.join(packageDir, 'inbox'),
    manifestPath: path.join(packageDir, 'manifest.json'),
    packageJsonPath: path.join(packageDir, 'package.json'),
    alreadyExisted: packageExistedBefore,
    note: '应急包只证明本地出题/打包完成；桌面技能是否自动写盘或 POST 需以真实 inbox/HTTP 证据为准。',
  };
  console.log(JSON.stringify(result, null, 2));
  return 0;
}

if (require.main === module) process.exit(main());
module.exports = { main, anchorOf };
