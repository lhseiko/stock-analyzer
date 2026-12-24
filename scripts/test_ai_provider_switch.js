#!/usr/bin/env node
/**
 * scripts/test_ai_provider_switch.js — 服务商分桶 / 一键切回 守卫（零网络、零副作用）
 * 任务卡 #055：provider 切到火山，同时保留阿里配置，切回只需改 provider 一个字段。
 * 只测纯函数与只读文件，不写 data/ai_config.json。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const M = require('../lib/ai/config');
const { PROVIDERS, migrateLegacyConfig, flattenProfile, publicConfig, loadConfig } = M;

let pass = 0;
let fail = 0;
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
};
const section = (t) => console.log('\n== ' + t + ' ==');

// ── §1 PROVIDERS 新增火山 ─────────────────────────────
section('§1 PROVIDERS 含火山条目');
const P = PROVIDERS.volc || {};
ok(!!PROVIDERS.volc, 'PROVIDERS.volc 存在');
ok(P.url === 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', 'volc 端点为 Ark Chat Completions', P.url);
ok(P.defModel === 'doubao-seed-2-1-pro-260915', 'volc 默认模型为带版本后缀的豆包 ID', P.defModel);
ok(P.search === 'none', 'volc 不附加模型侧联网参数（联网走外部检索通道）', String(P.search));
ok(PROVIDERS.qwen && PROVIDERS.qwen.url.indexOf('dashscope') > -1, 'qwen 原有条目未被改动');

// ── §2 旧格式迁移 ─────────────────────────────────────
section('§2 旧格式（顶层 apiKey/modelWeb）迁移到当前 provider 桶');
const legacy = {
  provider: 'qwen', apiKey: 'LEGACY-QWEN-KEY-123456', modelWeb: 'qwen4-max', modelLocal: 'qwen4-max',
  searchMode: 'volc', volcApiKey: 'ARK-KEY-123456', volcModel: 'doubao-seed-2-1-pro-260915',
};
const n1 = migrateLegacyConfig(legacy);
ok(n1.provider === 'qwen', 'provider 保持 qwen');
ok(n1.profiles.qwen.apiKey === legacy.apiKey, '旧 apiKey 落入 qwen 桶');
ok(n1.profiles.qwen.modelWeb === 'qwen4-max', '旧 modelWeb 落入 qwen 桶');
ok(n1.profiles.volc.apiKey === '', 'volc 桶初始为空（等待用户填一次）');
ok(n1.searchMode === 'volc', 'searchMode 原样保留');

const legacyModelField = migrateLegacyConfig({ provider: 'qwen', model: 'qwen-plus-2025-07-28' });
ok(legacyModelField.profiles.qwen.modelWeb === 'qwen-plus-2025-07-28', '更旧的单字段 model 也被兼容');

// ── §3 已分桶结构不被破坏 ─────────────────────────────
section('§3 已分桶的配置读取不丢数据');
const bucketed = {
  provider: 'volc',
  profiles: {
    qwen: { apiKey: 'ALI-KEY-abcdef', modelWeb: 'qwen4-max', modelLocal: 'qwen4-max' },
    volc: { apiKey: 'ARK-KEY-abcdef', modelWeb: 'doubao-seed-2-1-pro-260915', modelLocal: 'doubao-seed-2-1-pro-260915' },
  },
  searchMode: 'volc', volcApiKey: 'ARK-KEY-abcdef', volcModel: '',
};
const n2 = migrateLegacyConfig(bucketed);
ok(n2.provider === 'volc', 'provider=volc');
ok(n2.profiles.qwen.apiKey === 'ALI-KEY-abcdef', '阿里 Key 原样保留');
ok(n2.profiles.qwen.modelWeb === 'qwen4-max', '阿里模型名原样保留');
ok(n2.profiles.volc.modelLocal === 'doubao-seed-2-1-pro-260915', '火山本地模型原样保留');

// ── §4 摊平与一键切换 ────────────────────────────────
section('§4 flattenProfile：改 provider 一个字段即切换');
const flatQwen = flattenProfile({ ...n2, provider: 'qwen' });
ok(flatQwen.apiKey === 'ALI-KEY-abcdef', '切到 qwen 时 apiKey 自动是阿里 Key');
ok(flatQwen.modelWeb === 'qwen4-max', '切到 qwen 时 modelWeb 自动是阿里模型');
const flatVolc = flattenProfile({ ...n2, provider: 'volc' });
ok(flatVolc.apiKey === 'ARK-KEY-abcdef', '切到 volc 时 apiKey 自动是火山 Key');
ok(flatVolc.modelWeb === 'doubao-seed-2-1-pro-260915', '切到 volc 时 modelWeb 自动是豆包');

// 火山桶空但 volcApiKey 已存 → 自动复用，用户不必填两遍
const volcKeyOnly = migrateLegacyConfig({ provider: 'volc', searchMode: 'volc', volcApiKey: 'ARK-ONLY-KEY', profiles: { volc: { apiKey: '', modelWeb: '', modelLocal: '' } } });
const flatKeyOnly = flattenProfile(volcKeyOnly);
ok(flatKeyOnly.apiKey === 'ARK-ONLY-KEY', '火山桶无 Key 时复用 volcApiKey');

// 第129条（2026-12-23）：缺省/非法 provider 回落 qwen（阿里百炼），取代旧火山兜底口径
const defaulted = migrateLegacyConfig({});
ok(defaulted.provider === 'qwen', '缺省 provider 回落 qwen');
const bad = migrateLegacyConfig({ provider: 'not-exist', profiles: {} });
ok(bad.provider === 'qwen', '非法 provider 回退 qwen');
const pubEmpty = publicConfig({ provider: '', profiles: {} });
ok(pubEmpty.provider === 'qwen', 'publicConfig 空 provider 兜底 qwen');

// ── §5 publicConfig 不泄露明文 Key ─────────────────────
section('§5 publicConfig 只回传 hasKey 摘要，不回传明文');
const pub = publicConfig(flattenProfile(n2));
ok(pub.profiles && pub.profiles.qwen, '返回 profiles 摘要');
ok(pub.profiles.qwen.hasKey === true, 'qwen hasKey=true');
ok(pub.profiles.volc.hasKey === true, 'volc hasKey=true');
const pubStr = JSON.stringify(pub);
ok(!pubStr.includes('ALI-KEY-abcdef') && !pubStr.includes('ARK-KEY-abcdef'), '摘要中不含任何 Key 明文');
ok(pub.profiles.qwen.label === PROVIDERS.qwen.label, '摘要带服务商展示名');
ok(pub.provider === 'volc', 'provider 反映当前选择');

// ── §6 真实配置可读（只读，不写盘）─────────────────────
section('§6 真实 data/ai_config.json 可被新逻辑读取');
const real = loadConfig();
ok(Object.keys(PROVIDERS).includes(real.provider), '真实配置 provider 合法：' + real.provider);
ok(typeof real.apiKey === 'string' && real.apiKey.length > 0, '真实配置摊平后 apiKey 非空（长度 ' + (real.apiKey || '').length + '）');
ok(Array.isArray(Object.keys(real.profiles)) || typeof real.profiles === 'object', '真实配置返回 profiles 结构');
const cfgPath = path.join(__dirname, '..', 'data', 'ai_config.json');
ok(fs.existsSync(cfgPath), '配置文件存在');

// ── §7 静态守卫：跨服务商的阿里 MCP 必须拿不到主 Key ──
// 主 Key 随服务商变化；provider != qwen 时主 Key 是别家的，硬拿去打阿里 MCP 会 401
// 后静默降级（用户看不到报错）。这条守卫保证它判空、走显式降级路径。
{
  const llmSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ai', 'llm.js'), 'utf8');
  ok(/getKey:\s*\(mainKey\)\s*=>\s*\(config\.runtime\.provider === 'qwen'/.test(llmSrc),
    'mcp 通道：只有 provider=qwen 才复用主 Key（跨家判空）');
  const cfgSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ai', 'config.js'), 'utf8');
  ok(/runtime\s*=\s*\{[^}]*provider:/.test(cfgSrc), 'config.runtime 暴露当前 provider');
  ok(/runtime\.provider\s*=\s*_c\.provider/.test(cfgSrc), '启动时按已存配置初始化 runtime.provider');
  ok(/runtime\.provider\s*=\s*provider/.test(cfgSrc), '保存后同步 runtime.provider');
  const routesSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'aiRoutes.js'), 'utf8');
  ok(/searchMode === 'mcp'\s*&&\s*cfg\.provider !== 'qwen'/.test(routesSrc),
    '保存接口对「非阿里模型 + 阿里 MCP」返回警告');
}

// ── §8 静态守卫：切服务商不得动历史记录与缓存 ──
// 用户裁决（2026-11-26）：AI 联网设置只改配置本身，不修改历史复盘、不清理/重建任何缓存。
{
  const cfgSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ai', 'config.js'), 'utf8');
  ok(!/\bclearCache\b|\brimraf\b|unlinkSync|rmSync/.test(cfgSrc),
    'config.js 不含任何缓存清理/文件删除调用');
  const writes = (cfgSrc.match(/fs\.writeFileSync/g) || []).length;
  ok(writes === 1, `config.js 只写一个文件（ai_config.json），实际 ${writes} 处 writeFileSync`);
  ok(/writeFileSync\(CONFIG_PATH/.test(cfgSrc), '唯一的写入目标是 CONFIG_PATH');
  const routesSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'aiRoutes.js'), 'utf8');
  ok(!/\bclearCache\b|\brimraf\b|unlinkSync|rmSync/.test(routesSrc),
    'aiRoutes 保存路径不含缓存清理/删除调用');
  // 精确到保存接口本身那一段（整个文件里的 data/ai_cache/img 是产品图片目录，与 AI 缓存无关）
  const saveStart = routesSrc.indexOf("router.post('/api/ai/config'");
  const saveEnd = routesSrc.indexOf('router.', saveStart + 10);
  const saveSeg = routesSrc.slice(saveStart, saveEnd > 0 ? saveEnd : routesSrc.length);
  ok(saveStart > 0 && !/reviews|ai_cache/.test(saveSeg), '保存接口自身不触碰历史复盘/缓存目录');
  ok(!/unlink|rmSync|clearCache/.test(saveSeg), '保存接口自身无删除/清缓存动作');
}

// ── 汇总 ─────────────────────────────────────────────
console.log('\n' + '='.repeat(52));
console.log(`ai_provider_switch: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
