#!/usr/bin/env node
// scripts/test_mainnet_gap_heal.js — 第45条 S3 启动缺口自愈（A6 三场景 + 退避/幂等）
//
// A6-1 账本止于 12-09、今日 12-10 已过 15:40 → 补跑触发，date=2026-12-10，退出码 0 → ran
// A6-2 再启一次（覆盖末日已 = 12-10）→ 不重复写（skip，且 spawn 一次都没调）
// A6-3 拿锁期间启动（子进程退出码 2）→ 跳过并记日志（locked，且不重试）
// 附加：首次失败第二次成功 → ran(attempt=2)；三次失败 → failed(attempt=3)；15:40 前 → due=上一交易日
//
// 零网络：spawn 全部注入假实现。
// @test-scope: local
'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const H = require(path.join(ROOT, 'lib', 'mainnetGapHeal'));

let pass = 0; let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};
const bj = (d, hh, mm) => new Date(`${d}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+08:00`);

(async () => {
  console.log('=== 第45条 S3 · 启动缺口自愈（A6） ===');

  // 应定稿日判据
  ok('应定稿日 12-10 16:00（交易日已过 15:40）→ 2026-12-10', H.recentlyDueDate(bj('2026-12-10', 16, 0)) === '2026-12-10', H.recentlyDueDate(bj('2026-12-10', 16, 0)));
  ok('应定稿日 12-10 14:00（未到定稿线）→ 上一交易日', H.recentlyDueDate(bj('2026-12-10', 14, 0)) === '2026-12-09', H.recentlyDueDate(bj('2026-12-10', 14, 0)));
  ok('应定稿日 12-06 周日 → 上一交易日 12-04', H.recentlyDueDate(bj('2026-12-06', 16, 0)) === '2026-12-04', H.recentlyDueDate(bj('2026-12-06', 16, 0)));

  // A6-1 补跑触发
  {
    const calls = [];
    const r = await H.healOnce({
      now: bj('2026-12-10', 16, 0),
      lastMainDate: '2026-12-09',
      spawn: async (date) => { calls.push(date); return { code: 0, stdout: 'ok', stderr: '' }; },
    });
    ok('A6-1 缺口日 → ran 且只跑 1 次', r.action === 'ran' && calls.length === 1, JSON.stringify(r));
    ok('A6-1 传入的 --date = 应定稿日 2026-12-10', calls[0] === '2026-12-10', calls[0]);
  }

  // A6-2 已补过 → 不重复写
  {
    let spawnCount = 0;
    const r = await H.healOnce({
      now: bj('2026-12-10', 20, 0),
      lastMainDate: '2026-12-10',
      spawn: async () => { spawnCount += 1; return { code: 0 }; },
    });
    ok('A6-2 末日已=应定稿日 → skip', r.action === 'skip', JSON.stringify(r));
    ok('A6-2 再启一次 spawn 零调用（不重复写）', spawnCount === 0);
  }

  // A6-3 锁被占 → 跳过不重试
  {
    let n = 0;
    const r = await H.healOnce({
      now: bj('2026-12-10', 16, 0),
      lastMainDate: '2026-12-09',
      spawn: async () => { n += 1; return { code: 2, stdout: '', stderr: '[LOCK] 已有实例在跑' }; },
    });
    ok('A6-3 拿不到 r39-mainnet 锁 → locked', r.action === 'locked', JSON.stringify(r));
    ok('A6-3 锁占用不重试（只调 1 次）', n === 1, String(n));
  }

  // 附加 1：首次失败、第二次成功
  {
    let n = 0;
    const r = await H.healOnce({
      now: bj('2026-12-10', 16, 0),
      lastMainDate: '2026-12-09',
      spawn: async () => { n += 1; return { code: n === 1 ? 1 : 0, stderr: 'HTTP 500' }; },
    });
    ok('附加 失败一次后重试成功 → ran(attempt=2)', r.action === 'ran' && r.attempt === 2, JSON.stringify(r));
  }

  // 附加 2：三次失败 → failed（1s+2s 退避，总耗时约 3s，仍在 10s 预算内）
  {
    let n = 0;
    const t0 = Date.now();
    const r = await H.healOnce({
      now: bj('2026-12-10', 16, 0),
      lastMainDate: '2026-12-09',
      spawn: async () => { n += 1; return { code: 1, stderr: 'ECONNRESET' }; },
    });
    const cost = Date.now() - t0;
    ok('附加 三次失败 → failed(attempt=3)', r.action === 'failed' && r.attempt === 3, JSON.stringify(r));
    ok('附加 退避 1s+2s 生效且不超总预算 10s', cost >= 2900 && cost <= 10000, `${cost}ms`);
  }

  // 附加 3：dry-run 不落库
  {
    let n = 0;
    const r = await H.healOnce({
      now: bj('2026-12-10', 16, 0), lastMainDate: '2026-12-09', dryRun: true,
      spawn: async () => { n += 1; return { code: 0 }; },
    });
    ok('附加 dry-run → would-run 且不 spawn', r.action === 'would-run' && n === 0, JSON.stringify(r));
  }

  console.log(`\n结果：${pass}/${pass + fail} 通过，${fail} 失败`);
  process.exitCode = fail ? 1 : 0;
})();
