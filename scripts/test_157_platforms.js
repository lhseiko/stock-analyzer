'use strict';
const T = require('./test_157_helpers');
const EP = require('../lib/examPlatforms');
const F = require('../lib/feedIngest');
const I = require('../lib/examIngest');

T.test('platforms', async () => {
  const cfg = EP.loadRunnerConfig();
  const list = EP.listPlatforms({ config: cfg });
  T.eq(list.map((p) => p.id), ['chatgpt', 'deepseek', 'doubao_emergency', 'glm', 'manual_external', 'manual_transport', 'qwen'], 'merged platforms');
  for (const id of ['deepseek', 'qwen', 'glm', 'chatgpt', 'manual_external', 'manual_transport', 'doubao_emergency']) T.ok(EP.isKnownTaker(id), 'known ' + id);
  T.ok(!EP.isKnownTaker('unknown-ai'), 'unknown rejected');
  T.eq(EP.suffixFor('deepseek'), '');
  T.eq(EP.suffixFor('qwen'), '-qwen');
  T.eq(EP.suffixFor('glm'), '-glm');
  T.eq(EP.suffixFor('chatgpt'), '-chatgpt');
  T.eq(EP.suffixFor('manual_external'), '-manual');
  T.eq(EP.suffixFor('manual_transport'), '-mt');
  T.eq(EP.suffixFor('doubao_emergency'), '-doubao-emergency');
  T.eq(EP.suffixFor('nope'), null);
  const examId = 'M037-601318-20261231-1530';
  T.eq(F.feedIdFor(examId, 'deepseek'), examId);
  T.eq(F.feedIdFor(examId, 'qwen'), examId + '-qwen');
  T.eq(F.feedIdFor(examId, 'glm'), examId + '-glm');
  T.eq(F.feedIdFor(examId, 'chatgpt'), examId + '-chatgpt');
  let e = null; try { F.feedIdFor(examId, 'nope'); } catch (err) { e = err; }
  T.ok(e && e.code === 'BAD_TAKER_PLATFORM', 'feedIdFor unknown rejects');
  // 旧答案兼容：deepseek 无 platform 可通过平台身份分支，qwen 必须 qwen
  const paper = { examId, module: 'M037', schema: { fields: [{ name: 'answer', type: 'string' }], allowedDomains: [], window: { kind: 'none' }, ttl: { kind: 'market' }, sources: 'optional' } };
  const badQwen = { examId, fields: { answer: 'x' } };
  const r = I.checkAnswer(badQwen, { paper, takerPlatform: 'qwen', collectDate: '2026-12-31', now: new Date('2026-12-31T10:00:00+08:00') });
  T.ok(r.ok === false && r.code === 'PLATFORM_MISMATCH', 'qwen requires platform');
  const r2 = I.checkAnswer({ examId, platform: { id: 'glm' }, fields: { answer: 'x' } }, { paper, takerPlatform: 'glm', collectDate: '2026-12-31', now: new Date('2026-12-31T10:00:00+08:00') });
  T.ok(!(r2.ok === false && r2.code === 'PLATFORM_MISMATCH'), 'glm accepted when platform matches');
});
