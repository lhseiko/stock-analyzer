// scripts/test_platform_purity.js — 验收 12：采集链路不调任何模型、不发外网请求（平台中立）
const fs = require('fs');
const path = require('path');

const FILES = ['lib/feedIngest.js', 'lib/feedFallback.js', 'scripts/sync_facts.js'];
const MODEL = /openai|dashscope|deepseek|anthropic|moonshot|bigmodel|azure|gemini|claude|bailian|百炼|火山|doubao|ark\.cn/i;
const NET = /require\('axios'\)|require\('node-fetch'\)|https?:\/\/[A-Za-z0-9.-]+/;

let pass = 0, fail = 0;
function expect(name, cond, extra) { if (cond) pass += 1; else { fail += 1; console.log('FAIL', name, JSON.stringify(extra || '')); } }

for (const f of FILES) {
  const p = path.join(__dirname, '..', f);
  expect('文件存在 ' + f, fs.existsSync(p));
  const src = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => !l.trim().startsWith('//'));
  const modelHits = src.filter((l) => MODEL.test(l));
  const netHits = src.filter((l) => NET.test(l));
  expect('无模型调用 ' + f, modelHits.length === 0, modelHits.slice(0, 3));
  expect('无外网请求 ' + f, netHits.length === 0, netHits.slice(0, 3));
}

// 采集服务不得依赖任何 LLM 模块
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const deps = Object.keys(pkg.dependencies || {});
expect('无 LLM SDK 依赖', !deps.some((d) => MODEL.test(d)), deps);

console.log(`[test_platform_purity] ${pass}/${pass + fail} 通过，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
