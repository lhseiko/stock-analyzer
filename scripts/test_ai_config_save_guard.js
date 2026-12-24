#!/usr/bin/env node
/**
 * test_ai_config_save_guard.js — 第130条 S4 配置保存隔离/原子写/审计守卫
 * 覆盖：provider=qwen 不改 volcModel 且返回 warning；provider=volc 保留原联动；
 * 非 volc 入参 volcModel 被忽略并保留原值；缺字段保持缺失；
 * 原子写失败原文件不变且无临时残留；审计 jsonl 仅字段名/sha/时间且无密钥；
 * 路由顶层 warnings 合并；真实 data/ai_config.json 前后 sha256 相同。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '..');
const cfgMod = require(path.join(ROOT, 'lib', 'ai', 'config.js'));

function sha(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function seed(extra) {
  return Object.assign({
    provider: 'qwen',
    profiles: {
      qwen: { apiKey: 'sk-secret-qwen-12345', modelWeb: 'qwen-old', modelLocal: '', modelBackup: '' },
      volc: { apiKey: '', modelWeb: 'volc-web-model', modelLocal: '', modelBackup: '' },
    },
    apiKey: 'sk-secret-qwen-12345', modelWeb: 'qwen-old', modelLocal: '', modelBackup: '',
    volcApiKey: 'sk-secret-volc-67890', volcModel: 'dormant-volc-model',
    searchMode: 'builtin', useCustomProtocol: true,
  }, extra || {});
}
function mkEnv(raw, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `r130-s4-${name}-`));
  const configPath = path.join(dir, 'ai_config.json');
  const logsDir = path.join(dir, 'logs');
  fs.writeFileSync(configPath, JSON.stringify(raw, null, 2), 'utf8');
  return { dir, configPath, logsDir };
}
function auditRecords(logsDir) {
  const files = fs.existsSync(logsDir) ? fs.readdirSync(logsDir).filter((f) => /^ai-config-audit-\d{8}\.jsonl$/.test(f)) : [];
  assert.ok(files.length >= 1, '应写审计 jsonl');
  return fs.readFileSync(path.join(logsDir, files[0]), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

let pass = 0;
function ok(name) { pass++; console.log('PASS  ' + name); }

// 0) 真实 data/ai_config.json 前后 sha256 相同（只读校验）
const realCfg = path.join(ROOT, 'data', 'ai_config.json');
const realBefore = fs.existsSync(realCfg) ? sha(realCfg) : null;
ok('real data/ai_config.json baseline recorded' + (realBefore ? '' : '（文件不存在则跳过）'));

// 1) provider=qwen：不改休眠 volcModel；入参 volcModel 被忽略并保留原值；warning 顶层码
{
  const env = mkEnv(seed(), 'qwen');
  const before = JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
  const res = cfgMod.saveConfig({ provider: 'qwen', modelWeb: 'qwen-new', volcModel: 'should-be-ignored' }, { configPath: env.configPath, logsDir: env.logsDir, now: Date.UTC(2026, 11, 23, 15, 0, 0) });
  const saved = JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
  assert.strictEqual(saved.provider, 'qwen');
  assert.strictEqual(saved.volcModel, before.volcModel, 'qwen 保存不得改 volcModel');
  assert.strictEqual(saved.profiles.qwen.modelWeb, 'qwen-new', 'qwen 模型正常更新');
  assert.ok(Array.isArray(res.warnings) && res.warnings.some((w) => /volc_model_ignored_for_non_volc/.test(w)), JSON.stringify(res.warnings));
  assert.ok(res.warning_codes.includes('volc_model_ignored_for_non_volc'));
  assert.ok(res.config && res.config.volcModel === before.volcModel);
  const routeSrc = fs.readFileSync(path.join(ROOT, 'routes', 'aiRoutes.js'), 'utf8');
  assert.ok(/warnings\.push\(\.\.\.saved\.warnings\)/.test(routeSrc), '路由需合并 saved.warnings');
  assert.ok(/res\.json\(\{\s*success:\s*true,\s*config:\s*cfg,\s*warnings\s*\}\)/.test(routeSrc), '响应顶层需含 warnings');
  ok('provider=qwen：volcModel 原值保留、入参忽略、warning 暴露且路由顶层合并');
  // 审计检查：仅固定字段、sha、无密钥/模型原文
  const recs = auditRecords(env.logsDir);
  const r = recs[0];
  assert.deepStrictEqual(Object.keys(r).sort(), ['after_sha256', 'before_sha256', 'changedFields', 'provider', 'ts', 'warning_codes']);
  const logRaw = fs.readFileSync(path.join(env.logsDir, fs.readdirSync(env.logsDir)[0]), 'utf8');
  assert.ok(!/sk-secret/.test(logRaw), '审计不得含密钥');
  assert.ok(!/dormant-volc-model|qwen-new|should-be-ignored/.test(logRaw), '审计不得含配置原文');
  assert.ok(/^[0-9a-f]{64}$/.test(r.before_sha256) && /^[0-9a-f]{64}$/.test(r.after_sha256));
  ok('审计 jsonl 仅字段名/sha/时间/warning_codes，无密钥');
}

// 2) provider=volc 保留原联动：显式入参优先；否则 profiles.volc.modelWeb > cur.volcModel
{
  const env = mkEnv(seed(), 'volc');
  cfgMod.saveConfig({ provider: 'volc', volcModel: 'explicit-volc' }, { configPath: env.configPath, logsDir: env.logsDir });
  let saved = JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
  assert.strictEqual(saved.volcModel, 'explicit-volc', 'volc 显式入参优先');
  cfgMod.saveConfig({ provider: 'volc', modelWeb: 'volc-web-new', volcApiKey: '' }, { configPath: env.configPath, logsDir: env.logsDir });
  saved = JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
  assert.strictEqual(saved.volcModel, 'volc-web-new', 'volc 未传 volcModel 时走 modelWeb 联动');
  cfgMod.saveConfig({ provider: 'volc', volcModel: '' }, { configPath: env.configPath, logsDir: env.logsDir });
  saved = JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
  assert.strictEqual(saved.volcModel, 'volc-web-new', 'volc 传空保持联动值');
  ok('provider=volc：原联动保留（显式入参 > profiles.volc.modelWeb > 当前值）');
}

// 3) 缺字段保持缺失：seed 无 volcModel（即使 profiles.volc.modelWeb 有值）保存后仍无 volcModel
{
  const raw = seed();
  delete raw.volcModel;
  const env = mkEnv(raw, 'missing');
  const res = cfgMod.saveConfig({ provider: 'qwen', modelWeb: 'qwen-2', volcModel: 'injected' }, { configPath: env.configPath, logsDir: env.logsDir });
  const saved = JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
  assert.ok(!Object.prototype.hasOwnProperty.call(saved, 'volcModel'), '原缺字段保存后仍缺，不得补默认/旧值');
  assert.ok(res.warnings.some((w) => /volc_model_ignored_for_non_volc/.test(w)));
  ok('缺 volcModel 字段夹具保存后仍缺失（不补默认/modelWeb/旧值）');
}

// 4) 原子写失败：renameSync 抛错 → 原文件字节不变、无临时文件残留
{
  const env = mkEnv(seed(), 'atomic');
  const before = fs.readFileSync(env.configPath);
  let threw = false;
  try {
    cfgMod.saveConfig({ provider: 'qwen', modelWeb: 'qwen-fail' }, {
      configPath: env.configPath, logsDir: env.logsDir,
      renameSync: () => { throw new Error('simulated rename fail'); },
    });
  } catch (e) { threw = true; assert.ok(/simulated rename fail/.test(e.message)); }
  assert.ok(threw, 'rename 失败应抛出');
  const after = fs.readFileSync(env.configPath);
  assert.ok(before.equals(after), '原子写失败原文件必须逐字节不变');
  const leftovers = fs.readdirSync(env.dir).filter((f) => f.includes('.tmp-'));
  assert.deepStrictEqual(leftovers, [], '失败应清理临时文件');
  ok('原子写失败：原文件不变、无临时文件残留');
}

// 5) 真实配置未改动
const realAfter = fs.existsSync(realCfg) ? sha(realCfg) : null;
assert.strictEqual(realAfter, realBefore, '真实 data/ai_config.json 不得被测试改动');
ok('真实 data/ai_config.json 前后 sha256 相同');
console.log(`ALL PASSED (${pass} checks)`);