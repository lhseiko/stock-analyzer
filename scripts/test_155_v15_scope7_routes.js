#!/usr/bin/env node
// @test-scope: local
'use strict';
/** 第155条 v17 R1 行为测试：7只范围 / 24模块25路由 / 4平台车道 / K=3..7（真实调用 lib/examV17.js，零模型） */
const H = require('./helpers/test155_v17');
const V = require('../lib/examV17');
const S = H.makeSuite('test_155_v15_scope7_routes');

S.ok(Array.isArray(V.WATCHLIST_7) && V.WATCHLIST_7.length === 7, 'WATCHLIST_7 固定 7 只');
const ok7 = V.validateWatchlist(V.WATCHLIST_7);
S.ok(ok7.ok === true && ok7.code === null, '7 只自选校验通过');
let r = V.validateWatchlist([...V.WATCHLIST_7, '000902']);
S.ok(!r.ok && r.code === 'POOL_STOCK_FORBIDDEN' && r.badRemoved.includes('000902'), '负向：8只含已删除000902 被 POOL_STOCK_FORBIDDEN 拒收');
r = V.validateWatchlist([...V.WATCHLIST_7, '002212']);
S.ok(!r.ok && r.code === 'POOL_STOCK_FORBIDDEN' && r.badPool.includes('002212'), '负向：把观察池002212并入自选被 POOL_STOCK_FORBIDDEN 拒收');
r = V.validateWatchlist(V.WATCHLIST_7.slice(0, 6));
S.ok(!r.ok && r.code === 'WATCHLIST_SCOPE_INVALID', '负向：缺一只的6只自选被 WATCHLIST_SCOPE_INVALID 拒收');

const sched = V.loadSchedule();
const vr = V.validateRoutes(sched);
S.ok(vr.ok === true && vr.count === 25 && vr.moduleCount === 24, '路由矩阵 25 路由 / 24 模块校验通过');
const routes = sched.routes;
const m112 = routes.find((x) => x.moduleId === 'M112');
S.ok(m112 && m112.countsT === false && m112.countsQuotaD === true && m112.countsGlobal102 === true, 'M112 不计 T、计入 quotaD/global102');
const m014 = routes.filter((x) => x.moduleId === 'M014');
S.ok(m014.length === 1 && Array.isArray(m014[0].slots) && m014[0].slots.length === 2 && m014[0].owner === 'workbench-feed-ingest', 'M014 单路由2时段且为工作台喂料');
S.ok(routes.filter((x) => x.moduleId === 'M010').length === 2, 'M010 双路由（09:35/15:30）');
for (const mid of ['M014', 'M016', 'M097']) {
  const fr = routes.filter((x) => x.moduleId === mid).every((x) => x.owner === 'workbench-feed-ingest' && x.countsT === false && x.countsGlobal102 === false && x.countsQuotaD === false);
  S.ok(fr, mid + ' 工作台喂料不占考生配额');
}

let mut = JSON.parse(JSON.stringify(sched)); mut.routes = mut.routes.filter((x) => x.routeId !== 'M010-0935');
r = V.validateRoutes(mut);
S.ok(!r.ok && r.errors.some((e) => e.code === 'ROUTE_UNRESOLVED' || e.code === 'ROUTE_CONFLICT'), '负向：删 M010 路由被拒收');
mut = JSON.parse(JSON.stringify(sched)); mut.routes.push(JSON.parse(JSON.stringify(mut.routes[0])));
r = V.validateRoutes(mut);
S.ok(!r.ok && r.errors.some((e) => e.code === 'ROUTE_CONFLICT'), '负向：重复 routeId 被 ROUTE_CONFLICT 拒收');
mut = JSON.parse(JSON.stringify(sched)); mut.routes.find((x) => x.moduleId === 'M112').countsT = true;
r = V.validateRoutes(mut);
S.ok(!r.ok && r.errors.some((e) => e.code === 'ROUTE_TARGET_INVALID'), '负向：M112 计入 T 被 ROUTE_TARGET_INVALID 拒收');
mut = JSON.parse(JSON.stringify(sched)); mut.routes.find((x) => x.moduleId === 'M016').countsT = true;
r = V.validateRoutes(mut);
S.ok(!r.ok && r.errors.some((e) => e.code === 'FEED_ROUTE_INVALID'), '负向：喂料路由 countsT=true 被 FEED_ROUTE_INVALID 拒收');
mut = JSON.parse(JSON.stringify(sched)); mut.routes.find((x) => x.moduleId === 'M004').assignedSymbols = ['002212'];
r = V.validateRoutes(mut);
S.ok(!r.ok && r.errors.some((e) => e.code === 'POOL_STOCK_FORBIDDEN'), '负向：路由含观察池股票被 POOL_STOCK_FORBIDDEN 拒收');

const limits = V.loadExamLimits();
const lanesCfg = JSON.parse(JSON.stringify(limits.lanes));
const vl = V.validateLanes({ lanes: lanesCfg });
S.ok(vl.ok === true && vl.K === 4 && vl.quotaSum === 102, '默认 4 平台车道校验通过且 Σquota=102');
let ml = JSON.parse(JSON.stringify(lanesCfg)); ml[1].platformKey = ml[0].platformKey;
r = V.validateLanes({ lanes: ml });
S.ok(!r.ok && r.errors.some((e) => e.code === 'LANE_PLATFORM_DUPLICATE'), '负向：重复 platformKey 被 LANE_PLATFORM_DUPLICATE 拒收');
ml = JSON.parse(JSON.stringify(lanesCfg)); ml[1].windows[0].windowId = ml[0].windows[0].windowId;
r = V.validateLanes({ lanes: ml });
S.ok(!r.ok && r.errors.some((e) => e.code === 'TAKER_IDENTITY_DUPLICATE'), '负向：重复窗口身份被 TAKER_IDENTITY_DUPLICATE 拒收');
ml = JSON.parse(JSON.stringify(lanesCfg)).filter((x) => x.laneId !== 'chatgpt-D');
r = V.validateLanes({ lanes: ml });
S.ok(!r.ok && r.errors.some((e) => e.code === 'CHATGPT_D_REQUIRED' || e.code === 'K_OUT_OF_RANGE'), '负向：缺 chatgpt-D 被拒收');
ml = JSON.parse(JSON.stringify(lanesCfg)); ml.find((x) => x.laneId === 'chatgpt-D').assignedSymbols = ['603288'];
r = V.validateLanes({ lanes: ml });
S.ok(!r.ok && r.errors.some((e) => e.code === 'LANE_SYMBOL_OVERLAP' || e.code === 'CHATGPT_D_MISSING_603014' || e.code === 'WATCHLIST_NOT_COVERED'), '负向：chatgpt-D 缺 603014 被拒收');
ml = JSON.parse(JSON.stringify(lanesCfg)).slice(0, 2);
r = V.validateLanes({ lanes: ml });
S.ok(!r.ok && r.errors.some((e) => e.code === 'K_OUT_OF_RANGE'), '负向：K=2 被 K_OUT_OF_RANGE 拒收');

for (const K of [3, 4, 5, 6, 7]) {
  const prof = V.deriveKProfile(K);
  const chk = V.validateLanes(prof);
  S.ok(prof.K === K && prof.lanes.length === K && chk.ok === true, 'K=' + K + ' 派生档案通过车道校验');
}
const k3 = V.deriveKProfile(3);
S.ok(JSON.stringify(k3.lanes.find((x) => x.laneId === 'deepseek-A').assignedSymbols) === JSON.stringify(['601318', '600909', '000783'])
  && k3.lanes.every((x) => x.quota === 34) && k3.lanes.some((x) => x.laneId === 'qwen-B') && k3.lanes.some((x) => x.laneId === 'chatgpt-D'),
  'K=3 固定平台组 3/2/2 分配、quota 34/34/34、qwen-B/chatgpt-D 保留');
let threw = false;
try { V.deriveKProfile(2); } catch (e) { threw = e.code === 'K_OUT_OF_RANGE'; }
S.ok(threw, '负向：deriveKProfile(2) 抛 K_OUT_OF_RANGE');

S.finish();