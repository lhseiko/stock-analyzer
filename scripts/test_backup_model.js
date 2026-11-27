#!/usr/bin/env node
/**
 * scripts/test_backup_model.js —— 备用模型（modelBackup）兜底链路守卫（20261127f / 任务卡 #057）
 * ----------------------------------------------------------------
 * 覆盖：
 *   ① 配置层：备用模型随 provider 分桶、保存、回显；三模型一起切换；
 *   ② 界面层：输入框放在联网模型下方、回填与提交同源；
 *   ③ 调用层：模型白名单放行备用模型、兜底链按「本地→联网→备用」；
 *   ④ 失败分类：classifyModelFailure 对超时/权限/模型/额度/其他给出稳定枚举。
 * 纯静态 + 纯函数检查，不联网、不写任何文件。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const count = (s, sub) => s.split(sub).length - 1;

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); return; }
  fail++;
  console.error('  ✗ ' + name + (extra ? ' ｜ ' + extra : ''));
}
function eq(name, actual, expected) {
  ok(actual === expected, name, '实际=' + JSON.stringify(actual) + ' 期望=' + JSON.stringify(expected));
}

const CFG_SRC = read('lib/ai/config.js');
const LLM_SRC = read('lib/ai/llm.js');
const ROUTES_SRC = read('routes/aiRoutes.js');
const HTML = read('public/index.html');
const APP = read('public/js/app.js');

console.log('\n[1] 配置层：备用模型按服务商分桶，三模型同步切换');
ok(CFG_SRC.includes("modelBackup: p.modelBackup || ''"), 'profiles 摘要带 modelBackup');
ok(CFG_SRC.includes('modelBackup: keep(cfg.modelBackup, curProf.modelBackup)'), 'saveConfig 按当前桶保存备用模型（留空保留原值）');
ok(CFG_SRC.includes('modelBackup: c.modelBackup ||'), '旧格式迁移保留 modelBackup');
ok(CFG_SRC.includes('lastBackupFallback: runtime.lastBackupFallback'), 'publicConfig 回显最近兜底分类');

// 纯函数实测切桶：三个模型必须一起变，不能只有备用留在旧桶
const config = require(path.join(ROOT, 'lib/ai/config'));
const n1 = config.migrateLegacyConfig({
  provider: 'volc',
  profiles: {
    volc: { apiKey: 'ARK', modelWeb: 'WEB-V', modelLocal: 'LOC-V', modelBackup: 'BAK-V' },
    qwen: { apiKey: 'ALI', modelWeb: 'WEB-Q', modelLocal: 'LOC-Q', modelBackup: 'BAK-Q' },
  },
  searchMode: 'volc',
});
ok(n1.profiles.volc.modelBackup === 'BAK-V', '火山桶备用模型原样保留');
ok(n1.profiles.qwen.modelBackup === 'BAK-Q', '阿里桶备用模型原样保留');
const v1 = config.flattenProfile(n1);
const q1 = config.flattenProfile({ ...n1, provider: 'qwen' });
ok(v1.modelWeb === 'WEB-V' && v1.modelLocal === 'LOC-V' && v1.modelBackup === 'BAK-V', '切到火山：三个模型同时来自火山桶');
ok(q1.modelWeb === 'WEB-Q' && q1.modelLocal === 'LOC-Q' && q1.modelBackup === 'BAK-Q', '切到阿里：三个模型同时来自阿里桶');

console.log('\n[2] 界面与提交：备用框回填、提交同源');
eq('id="aiModelBackup" 全页恰好 1 处', count(HTML, 'id="aiModelBackup"'), 1);
ok(HTML.indexOf('id="aiModelBackup"') > HTML.indexOf('id="aiModelWeb"'), '备用框位于联网模型框下方');
ok(HTML.includes('🛟 备用模型（modelBackup｜同服务商）'), '备用框 label 文案已就位');
eq('app.js 中 getElementById(aiModelBackup) 恰好 2 处（回填 + 保存）', count(APP, "getElementById('aiModelBackup')"), 2);
ok(APP.includes('if (backupEl) backupEl.value = p ? (p.modelBackup || \'\') : \'\';'), '切换服务商时备用框随桶回填');
ok(/body: JSON\.stringify\(\{[\s\S]{0,220}modelBackup/.test(APP), 'POST body 携带 modelBackup');
ok(ROUTES_SRC.includes('modelBackup,') && ROUTES_SRC.includes('      modelBackup,'), 'aiRoutes 接收并转发 modelBackup');

console.log('\n[3] 调用层：白名单放行 + 兜底链顺序');
ok(LLM_SRC.includes('if (cfg.modelBackup) known.add(String(cfg.modelBackup));'), 'assertKnownModel 放行备用模型');
ok(LLM_SRC.includes("opts && opts.webSearch === false && cfg.modelWeb"), '本地类任务先回退联网模型');
ok(LLM_SRC.includes('if (backup && !chain.includes(backup)) chain.push(backup);'), '备用模型是兜底链最后一环');
ok(LLM_SRC.includes('[模型兜底]'), '兜底切换有明确日志');
ok(LLM_SRC.includes('config.runtime.lastBackupFallback = {'), '兜底时记录失败分类供界面提示');

console.log('\n[4] 失败分类：稳定枚举 + 中文提示');
const { classifyModelFailure } = require(path.join(ROOT, 'lib/ai/llm'));
function kind(e, expected, label) {
  const r = classifyModelFailure(e);
  ok(r.kind === expected && !!r.label, label, `实际=${JSON.stringify(r)}`);
}
kind({ timeout: true, message: 'ETIMEDOUT' }, 'TIMEOUT', '超时 → TIMEOUT');
kind({ budgetExhausted: true, message: '预算用尽' }, 'TIMEOUT', '总预算耗尽 → TIMEOUT');
kind({ response: { status: 401 }, message: 'InvalidApiKey' }, 'NO_PERMISSION', '401 → NO_PERMISSION');
kind({ response: { status: 403 }, message: 'no permission' }, 'NO_PERMISSION', '403 → NO_PERMISSION');
kind({ response: { status: 404 }, message: 'InvalidEndpointOrModel.NotFound' }, 'MODEL_UNAVAILABLE', '404 → MODEL_UNAVAILABLE');
kind({ message: 'ModelNotOpen' }, 'MODEL_UNAVAILABLE', '模型未开通 → MODEL_UNAVAILABLE');
kind({ response: { status: 429 }, message: 'quota exceeded' }, 'QUOTA_EXHAUSTED', '429 → QUOTA_EXHAUSTED');
kind({ message: '账户余额不足' }, 'QUOTA_EXHAUSTED', '余额不足 → QUOTA_EXHAUSTED');
kind({ message: 'some other failure' }, 'OTHER', '未知错误 → OTHER');

console.log('\n[5] 真实配置：接口公开字段齐全（不读取 Key 明文）');
const pub = config.publicConfig(config.loadConfig());
ok(Object.prototype.hasOwnProperty.call(pub, 'modelBackup'), 'GET /api/ai/config 返回 modelBackup 字段');
ok(Object.prototype.hasOwnProperty.call(pub, 'lastBackupFallback'), 'GET /api/ai/config 返回 lastBackupFallback 字段');
ok(!!(pub.profiles && pub.profiles.volc && Object.prototype.hasOwnProperty.call(pub.profiles.volc, 'modelBackup')), 'profiles.volc 摘要含 modelBackup');

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
