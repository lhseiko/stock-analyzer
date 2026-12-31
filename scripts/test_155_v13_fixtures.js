#!/usr/bin/env node
// @test-scope: local
'use strict';
/** 第155条 R4 回归夹具（原 v13 范围/路由/平台）：按 v17 口径 7只自选/4平台/K默认4 更新并保留旧边界负向回归 */
const H = require('./helpers/test155_v17');
const V = require('../lib/examV17');
const S = H.makeSuite('test_155_v13_fixtures');

// 旧 v13 夹具：8 只自选 + 含观察池/删除股
const oldV13Watchlist = ['601318', '600909', '000783', '600460', '688289', '603288', '603014', '000902'];
const oldV13 = V.validateWatchlist(oldV13Watchlist);
S.ok(oldV13.ok === false && oldV13.code === 'POOL_STOCK_FORBIDDEN', '回归：旧 v13 的 8 只含 000902 夹具仍被拒收（不漂白）');
const oldObs = V.validateWatchlist([...V.WATCHLIST_7, '002212']);
S.ok(oldObs.ok === false && oldObs.code === 'POOL_STOCK_FORBIDDEN', '回归：旧 v13 观察池并入夹具仍被拒收');
const newV17Watchlist = V.WATCHLIST_7.slice();
S.ok(V.validateWatchlist(newV17Watchlist).ok === true, 'v17 更新夹具：7 只自选校验通过');
const oldV13Routes = V.validateRoutes(V.loadSchedule());
S.ok(oldV13Routes.ok === true && oldV13Routes.count === 25 && oldV13Routes.moduleCount === 24, 'v17 更新夹具：24 模块/25 路由通过');
S.ok(V.validateLanes({ lanes: V.loadExamLimits().lanes }).ok === true, 'v17 更新夹具：4 平台车道通过');
S.ok(V.validateLanes({ lanes: V.deriveKProfile(3).lanes }).ok === true && V.deriveKProfile(4).K === 4, 'v17 更新夹具：K=4 默认、K=3 紧急档均通过车道校验');
let code = null; try { V.deriveKProfile(2); } catch (e) { code = e.code; }
S.ok(code === 'K_OUT_OF_RANGE', '回归：旧 v13 的 K=2 夹具被 K_OUT_OF_RANGE 拒收');
const badPlatform = JSON.parse(JSON.stringify(V.loadExamLimits().lanes)); badPlatform[0].platformKey = badPlatform[1].platformKey;
S.ok(V.validateLanes({ lanes: badPlatform }).errors.some((e) => e.code === 'LANE_PLATFORM_DUPLICATE'), '回归：旧 v13 同平台重复车道被 LANE_PLATFORM_DUPLICATE 拒收');

S.finish();