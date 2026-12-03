#!/usr/bin/env node
/**
 * scripts/fix_share_date_20261130.js — 第06条 4b 一次性白名单重标
 *
 * 事故：20261130.json 的 shareDate 被旧规则 _prevTd(采集日) 标成 20261127，
 *       与 20261127.json 撞车 → overlap 守卫把真实的 −19.737 亿份净赎回判成假 0，
 *       页面整列「—」多日。腾讯 2026-12-01 10:17 实测 field72=field73=55,663,687,700
 *       与快照逐位一致，证明份额为真；07 v2 §1 裁定该份额归属 20261130（置信 0.88）。
 *
 * 本脚本只做一件事：把 data/etf-flow/20261130.json 的 shareDate 从 20261127 改成 20261130。
 * 硬白名单：目标文件名、原值、新值全部写死；任何其它快照入参一律拒绝。
 * 幂等：已是 20261130 则打印「已重标，跳过」，不重复写、不覆盖 .bak。
 * 备份：写前另存 20261130.json.bak（若 bak 已存在则不覆盖，保留最初原始态）。
 * 台账不手工回填：由 computeFromSnapshots 自然入账（lastDate=20261127≠20261130 → 入账一次；
 * 再跑因 already=true 幂等），手工改 lastDate 反而会吃掉这次补记。
 *
 * 回滚：copy data\etf-flow\20261130.json.bak data\etf-flow\20261130.json
 * 用法：node scripts/fix_share_date_20261130.js [--dry-run]
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');

// ── 硬白名单：写死，不接受任何命令行入参 ──────────────────────────────
const TARGET_FILE = '20261130.json';
const OLD_SHARE_DATE = '20261127';
const NEW_SHARE_DATE = '20261130';
// ───────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
if (args.some(a => !a.startsWith('--'))) {
  console.error('拒绝执行：本脚本不接受任何位置参数（硬白名单，防顺手全量重标）。');
  process.exit(2);
}
const DRY = args.includes('--dry-run');

const SRC = path.join(__dirname, '..', 'data', 'etf-flow');
let DIR = SRC;
if (DRY) {
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sa_etf_fix_date_'));
  for (const f of fs.readdirSync(SRC)) {
    const s = path.join(SRC, f);
    if (fs.statSync(s).isFile()) fs.copyFileSync(s, path.join(DIR, f));
  }
  console.log(`[dry-run] 隔离目录：${DIR}`);
}

const target = path.join(DIR, TARGET_FILE);
const backup = target + '.bak';

function main() {
  if (!fs.existsSync(target)) {
    console.error(`拒绝执行：目标快照不存在 ${TARGET_FILE}`);
    process.exit(2);
  }
  const raw = fs.readFileSync(target, 'utf8');
  const snap = JSON.parse(raw);
  const cur = String(snap.shareDate || '');

  if (cur === NEW_SHARE_DATE) {
    console.log(`已重标，跳过：${TARGET_FILE} shareDate=${cur}（幂等，不覆盖 .bak）`);
    process.exit(0);
  }
  if (cur !== OLD_SHARE_DATE) {
    console.error(`拒绝执行：${TARGET_FILE} shareDate=${cur}，白名单只允许 ${OLD_SHARE_DATE} → ${NEW_SHARE_DATE}`);
    process.exit(2);
  }

  if (!fs.existsSync(backup)) {
    fs.copyFileSync(target, backup);
    console.log(`已备份：${path.basename(backup)}`);
  } else {
    console.log(`备份已存在，保留原始态不覆盖：${path.basename(backup)}`);
  }

  snap.shareDate = NEW_SHARE_DATE;
  snap.restored = Object.assign({}, snap.restored || {}, {
    action: 'fix_share_date_20261130',
    from: OLD_SHARE_DATE,
    to: NEW_SHARE_DATE,
    at: new Date().toISOString(),
    basis: '07-最终方案 v2 §1 裁定；腾讯 field72 逐位实证 + 非交易日份额不变算术排除',
  });
  // 保持字段顺序稳定：JSON.stringify 按插入序，shareDate 原位置不变（只改值）
  fs.writeFileSync(target, JSON.stringify(snap) + '\n', 'utf8');
  const verify = JSON.parse(fs.readFileSync(target, 'utf8'));
  if (verify.shareDate !== NEW_SHARE_DATE) {
    console.error('写入后校验失败：shareDate 未生效');
    process.exit(3);
  }
  console.log(`已重标：${TARGET_FILE} shareDate ${OLD_SHARE_DATE} → ${NEW_SHARE_DATE}`);
  console.log(`提示：内存 memo 3 分钟，调用 GET /api/etf-flow?refresh=1 清缓存后生效（无需重启服务）。`);
}

main();
