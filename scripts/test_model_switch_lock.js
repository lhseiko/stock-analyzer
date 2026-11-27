#!/usr/bin/env node
/**
 * scripts/test_model_switch_lock.js —— 「切换服务商/模型后，被替换的模型不能继续使用」回归（20261127b）
 * ----------------------------------------------------------------
 * 用户需求：AI 模型设置切换后，旧服务商/旧模型必须立刻不可用。
 * 覆盖：① 服务商白名单 + 与当前生效服务商一致性（PROVIDER_MISMATCH）；
 *      ② 模型名必须是当前服务商的已知模型（MODEL_MISMATCH）；
 *      ③ 未知服务商不再静默回退阿里端点（原 `|| PROVIDERS.qwen` 兜底已删）。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const llm = require(path.join(ROOT, 'lib/ai/llm'));
const config = require(path.join(ROOT, 'lib/ai/config'));
const { PROVIDERS } = config;
const cfg = config.loadConfig();

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.error('  ✗ ' + name + ' → ' + e.message); }
}
function expectThrow(fn, code) {
  let thrown = null;
  try { fn(); } catch (e) { thrown = e; }
  assert.ok(thrown, `应抛错 ${code}，实际未抛`);
  assert.strictEqual(thrown.code, code, `应抛 ${code}，实得 ${thrown.code}：${thrown.message}`);
}

console.log('\n[1] 静态：无静默回退阿里端点');
const src = fs.readFileSync(path.join(ROOT, 'lib/ai/llm.js'), 'utf8');
t('llm.js 不再有 `PROVIDERS[provider] || PROVIDERS.qwen`', () => assert.ok(!/PROVIDERS\[provider\] \|\| PROVIDERS\.qwen/.test(src)));
t('callLLM 入口校验服务商', () => assert.ok(/assertActiveProvider\(provider\)/.test(src)));
t('callLLM 入口校验模型', () => assert.ok(/assertKnownModel\(provider, model\)/.test(src)));
t('buildRequestBody 未知服务商抛错', () => assert.ok(/PROVIDER_NOT_SUPPORTED/.test(src)));

console.log(`\n[2] 服务商级拦截（当前生效：${config.runtime.provider}）`);
t('当前服务商放行', () => assert.ok(llm.assertActiveProvider(config.runtime.provider)));
t('被替换的服务商被拒（PROVIDER_MISMATCH）', () => {
  const other = Object.keys(PROVIDERS).find((k) => k !== config.runtime.provider);
  expectThrow(() => llm.assertActiveProvider(other), 'PROVIDER_MISMATCH');
});
t('非法服务商被拒（PROVIDER_NOT_SUPPORTED）', () => expectThrow(() => llm.assertActiveProvider('no-such-provider'), 'PROVIDER_NOT_SUPPORTED'));

console.log('\n[3] 模型级拦截');
t('当前联网模型放行', () => { if (cfg.modelWeb) assert.ok(llm.assertKnownModel(cfg.provider, cfg.modelWeb)); });
t('当前本地模型放行', () => { if (cfg.modelLocal) assert.ok(llm.assertKnownModel(cfg.provider, cfg.modelLocal)); });
t('空模型名放行（由该服务商默认模型兜底）', () => assert.ok(llm.assertKnownModel(cfg.provider, '')));
t('旧阿里模型被拒（qwen4-max）', () => expectThrow(() => llm.assertKnownModel('volc', 'qwen4-max'), 'MODEL_MISMATCH'));
t('旧阿里模型被拒（qwen-plus）', () => expectThrow(() => llm.assertKnownModel('volc', 'qwen-plus'), 'MODEL_MISMATCH'));
t('跨服务商模型被拒（glm-4-plus → volc）', () => expectThrow(() => llm.assertKnownModel('volc', 'glm-4-plus'), 'MODEL_MISMATCH'));

console.log('\n[4] 请求构造层拦截');
t('buildRequestBody 未知服务商抛 PROVIDER_NOT_SUPPORTED', () => expectThrow(() => llm.buildRequestBody('no-such-provider', 'k', 'm', []), 'PROVIDER_NOT_SUPPORTED'));

console.log('\n[5] 配置侧：界面单框后 volcModel 与联网模型同值（后端字段语义保留）');
const cfgSrc = fs.readFileSync(path.join(ROOT, 'lib/ai/config.js'), 'utf8');
t('saveConfig 未显式传 volcModel 时默认跟随 profiles.volc.modelWeb', () => assert.ok(/provider === 'volc' \? \(\(profiles\.volc && profiles\.volc\.modelWeb\)/.test(cfgSrc)));
t('备用模型在白名单内（兜底不会被 MODEL_MISMATCH 拒绝）', () => assert.ok(/cfg\.modelBackup\) known\.add/.test(src)));
t('合并后 volcModel 非空且与 volc 桶 modelWeb 同值', () => {
  if (cfg.provider !== 'volc') return;
  const web = String((cfg.profiles && cfg.profiles.volc && cfg.profiles.volc.modelWeb) || cfg.modelWeb || '').trim();
  const search = String(cfg.volcModel || '').trim();
  assert.ok(search, 'volcModel 不应为空（空值会回退 volcSearch 默认模型）');
  assert.strictEqual(search, web, `volcModel(${search}) 应等于联网模型(${web})`);
});

console.log('\n[6] 切换后旧服务商立刻不可用（内存模拟，不写盘）');
t('runtime 临时切到 glm → volc 被拒，glm 放行', () => {
  const old = config.runtime.provider;
  try {
    config.runtime.provider = 'glm';
    expectThrow(() => llm.assertActiveProvider('volc'), 'PROVIDER_MISMATCH');
    assert.ok(llm.assertActiveProvider('glm'), 'glm 应放行');
  } finally {
    config.runtime.provider = old;
  }
});
t('恢复后原服务商重新放行', () => assert.ok(llm.assertActiveProvider(config.runtime.provider)));

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
