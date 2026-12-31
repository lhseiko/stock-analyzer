'use strict';

// 第145条：测试隔离双键防御。
// 只有 SA_NO_SERVER_MARKERS=1 且 SA_NO_MUSE_HELPER=1 同时存在时才跳过
// data/.server-port 与 data/.server-ready 写入；任一缺失/非 '1' 都照常写标记。
// 仅测试隔离使用；生产启动入口不得设置这两个开关。
function shouldWriteServerMarkers(env) {
  return !(env && env.SA_NO_SERVER_MARKERS === '1' && env.SA_NO_MUSE_HELPER === '1');
}

module.exports = { shouldWriteServerMarkers };