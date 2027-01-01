#!/usr/bin/env node
'use strict';
const assert = require('assert');
const P = require('../lib/examRunnerPass');

const cfg = {
  platforms: [
    { id: 'deepseek', enabled: true },
    { id: 'glm', enabled: true },
    { id: 'qwen', enabled: true },
    { id: 'chatgpt', enabled: false },
  ],
};

// 显式指定优先
assert.strictEqual(P.pickPlatform({ examId: 'M083-1', meta: { takerPlatform: 'glm' } }, cfg, {}), 'glm');
// 已存在会话线程必须沿用原平台，不能因多考生分流改投
assert.strictEqual(P.pickPlatform({ examId: 'M083-2', meta: {} }, cfg, { conversationUrl: 'https://chat.deepseek.com/a/chat/s/1' }), 'deepseek');
assert.strictEqual(P.pickPlatform({ examId: 'M083-3', meta: {} }, cfg, { receipt: { conversationUrl: 'https://chatglm.cn/main/alltoolsdetail?x=1' } }), 'glm');
// 已进入发送态但没留下 URL 的存量任务，保持原首平台
assert.strictEqual(P.pickPlatform({ examId: 'M083-4', meta: {} }, cfg, { sendStatus: 'unknown_after_send' }), 'deepseek');
// 新任务按 examId 稳定分流，且至少能把不同任务分到不同启用平台
const picks = [];
for (let i = 0; i < 60; i++) {
  const ex = { examId: 'M083-600' + i, meta: {} };
  const a = P.pickPlatform(ex, cfg, {});
  const b = P.pickPlatform(ex, cfg, {});
  assert.strictEqual(a, b, 'stable assignment');
  picks.push(a);
}
assert.ok(picks.includes('deepseek') && picks.includes('glm') && picks.includes('qwen'), 'fresh tasks split across enabled platforms: ' + picks.join(','));
// 未启用的平台不参与分流
assert.ok(!picks.includes('chatgpt'), 'disabled platform excluded');
console.log('PASS test_157_multi_platform');
