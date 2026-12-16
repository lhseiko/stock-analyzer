// scripts/test_r85_index_rebuild.js — 第 85 条守卫：行业索引重建链 7 条（注入假 _get，不联网）
// 口径来源：dialogue/85-行业索引重建链/07-最终方案.md v1.1 §四 S4（会签三签齐）+ 11-拍板三项全 A
// ①失败节点进 nodeFailures 且 partial=true ②失败节点成员不入 symbolToNode ③5638→4893 拒落盘且旧文件不动
// ④跌 0.5% 正常落盘 ⑤无上一版跳过相对闸、4000 硬闸仍在 ⑥空节点不算失败 partial=false ⑦老索引无 partial 键读出 false
const fs = require('fs');
const path = require('path');
const idxLib = require('../lib/sinaIndustryIndex');

const DIR = path.join(__dirname, '..', 'tmp', 'r85-guard');
const DIR_OLD = path.join(__dirname, '..', 'tmp', 'r85-guard-old');
const DATE = '2026-12-16';

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; } else { fail += 1; console.log('FAIL', name, extra == null ? '' : JSON.stringify(extra).slice(0, 400)); }
}
function resetDir(d) {
  if (fs.existsSync(d)) for (const f of fs.readdirSync(d)) fs.unlinkSync(path.join(d, f));
  fs.mkdirSync(d, { recursive: true });
}
function rows(prefix, n, startAt) {
  const s = startAt || 0;
  return Array.from({ length: n }, (_, i) => ({
    code: prefix + String(s + i).padStart(4, '0'), name: 'N' + (s + i), changepercent: '1.0',
  }));
}
function nodesRaw(list) { return JSON.stringify(list.map((x) => [x.name, '', x.node])); }
/** 假 get：节点树直接回 JSON；成分页由 pageOf(node,page) 决定（返回数组 / 抛错） */
function mkGet(list, pageOf, counter) {
  return async (url) => {
    if (url.indexOf('getHQNodes') >= 0) return nodesRaw(list);
    const node = decodeURIComponent(/node=([^&]+)/.exec(url)[1]);
    const page = Number(/page=(\d+)/.exec(url)[1]);
    if (counter) counter[node + ':' + page] = (counter[node + ':' + page] || 0) + 1;
    const r = pageOf(node, page);
    if (r instanceof Error) throw r;
    return JSON.stringify(r);
  };
}
const FAST = { pageGapMs: 0, nodeGapMs: 0, retryDelays: [0, 0] };

(async () => {
  // ===== ①②⑥ 同一轮：ZA01 正常 / ZA02 第 2 页恒 502 / ZB99 合法空节点 =====
  resetDir(DIR);
  const cnt = {};
  const list1 = [{ node: 'hangye_ZA01', name: '正常节点' }, { node: 'hangye_ZA02', name: '坏节点' }, { node: 'hangye_ZB99', name: '空节点' }];
  const get1 = mkGet(list1, (node, page) => {
    if (node === 'hangye_ZA01') return page === 1 ? rows('6000', 100) : (page === 2 ? rows('6000', 1, 100) : []);
    if (node === 'hangye_ZA02') return page === 1 ? rows('3000', 100) : new Error('502 Bad Gateway');
    return []; // ZB99：合法空节点（无异常）
  }, cnt);
  const r1 = await idxLib.buildIndex(DATE, Object.assign({ get: get1, dir: DIR, force: true }, FAST)); // force：绕过 4000 硬闸，只为看落盘后的结构
  ok('① 失败节点进 nodeFailures', r1.nodeFailures && r1.nodeFailures.length === 1 && r1.nodeFailures[0].node === 'hangye_ZA02', r1.nodeFailures);
  ok('① partial=true 且带 caught 留痕', r1.partial === true && r1.nodeFailures[0].caught === 100, r1.nodeFailures && r1.nodeFailures[0]);
  ok('① 单页重试确实发生（page2 调用 ≥3 次）', (cnt['hangye_ZA02:2'] || 0) >= 3, cnt['hangye_ZA02:2']);
  const disk1 = JSON.parse(fs.readFileSync(path.join(DIR, 'index-latest.json'), 'utf8'));
  const za02In = Object.values(disk1.symbolToNode).filter((v) => v === 'hangye_ZA02');
  ok('② 失败节点成员不入 symbolToNode', za02In.length === 0, za02In.length);
  ok('② 且失败节点不入 nodeMembers', disk1.nodeMembers.hangye_ZA02 === undefined, Object.keys(disk1.nodeMembers));
  ok('② 正常节点仍在册（101 只）', Object.values(disk1.symbolToNode).filter((v) => v === 'hangye_ZA01').length === 101, disk1.stockCount);
  const st99 = (disk1.nodeStats || []).find((s) => s.node === 'hangye_ZB99');
  ok('⑥ 空节点记 ok:true / members:0', !!st99 && st99.ok === true && st99.members === 0, st99);
  ok('⑥ 空节点不进 nodeFailures', !(disk1.nodeFailures || []).some((f) => f.node === 'hangye_ZB99'), disk1.nodeFailures);

  // ===== ⑥ 单独一轮：只有正常 + 空节点 → partial 必须为 false =====
  resetDir(DIR);
  const list2 = [{ node: 'hangye_ZA01', name: '正常节点' }, { node: 'hangye_ZB98', name: '空节点2' }];
  const get2 = mkGet(list2, (node, page) => (node === 'hangye_ZA01' ? (page === 1 ? rows('6000', 100) : []) : []));
  const r2 = await idxLib.buildIndex(DATE, Object.assign({ get: get2, dir: DIR, force: true }, FAST));
  ok('⑥ 无真失败 → partial=false', r2.partial === false && r2.nodeFailures.length === 0, { partial: r2.partial, n: r2.nodeFailures.length });

  // ===== ③ 上版 5638 → 本次 4893（-13.2%）拒落盘，旧文件一字不动 =====
  resetDir(DIR);
  fs.writeFileSync(path.join(DIR, 'index-latest.json'), JSON.stringify({
    date: '2026-12-15', stockCount: 5638, partial: false, symbolToNode: {}, nodeMembers: {},
  }));
  const beforeMd5 = require('crypto').createHash('md5').update(fs.readFileSync(path.join(DIR, 'index-latest.json'))).digest('hex');
  const beforeMtime = fs.statSync(path.join(DIR, 'index-latest.json')).mtimeMs;
  const bigList = [{ node: 'hangye_ZC99', name: '大节点' }];
  const bigPage = (node, page) => (page <= 48 ? rows('0000', 100, (page - 1) * 100) : (page === 49 ? rows('0000', 93, 4800) : []));
  const r3 = await idxLib.buildIndex(DATE, Object.assign({ get: mkGet(bigList, bigPage), dir: DIR }, FAST));
  ok('③ 5638→4893 拒落盘且 reason 带两数',
    r3.ok === false && r3.stockCount === 4893 && /5638→4893/.test(r3.reason) && /1%/.test(r3.reason), r3.reason);
  const afterMd5 = require('crypto').createHash('md5').update(fs.readFileSync(path.join(DIR, 'index-latest.json'))).digest('hex');
  ok('③ 旧 index-latest.json MD5/mtime 不变', afterMd5 === beforeMd5
    && fs.statSync(path.join(DIR, 'index-latest.json')).mtimeMs === beforeMtime, { afterMd5, beforeMd5 });
  const failFile = JSON.parse(fs.readFileSync(path.join(DIR, 'last-failure.json'), 'utf8'));
  ok('③ 拒落盘落 last-failure.json（上版数/本次数/失败节点数）',
    failFile.stockCount === 4893 && failFile.prevStockCount === 5638 && failFile.failedNodes === 0, failFile);

  // ===== ④ 上版 4918 → 本次 4893（-0.51%）正常落盘 =====
  resetDir(DIR);
  fs.writeFileSync(path.join(DIR, 'index-latest.json'), JSON.stringify({
    date: '2026-12-15', stockCount: 4918, partial: false, symbolToNode: {}, nodeMembers: {},
  }));
  const r4 = await idxLib.buildIndex(DATE, Object.assign({ get: mkGet(bigList, bigPage), dir: DIR }, FAST));
  const disk4 = JSON.parse(fs.readFileSync(path.join(DIR, 'index-latest.json'), 'utf8'));
  ok('④ 跌 0.5% 正常落盘', r4.ok === true && r4.stockCount === 4893 && r4.gate === 'relative-1%', { ok: r4.ok, gate: r4.gate });
  ok('④ 落盘内容含 nodeStats/nodeFailures/partial', Array.isArray(disk4.nodeStats) && Array.isArray(disk4.nodeFailures) && disk4.partial === false, Object.keys(disk4));

  // ===== ⑤ 无上一版 → 相对闸跳过（4893 不再被拒）；4000 硬闸仍在（3000 被拒）=====
  resetDir(DIR);
  const r5a = await idxLib.buildIndex(DATE, Object.assign({ get: mkGet(bigList, bigPage), dir: DIR }, FAST));
  ok('⑤ 无上一版 → 相对闸跳过（4893 落盘）',
    r5a.ok === true && /4000/.test(r5a.gate) && r5a.stockCount === 4893, { ok: r5a.ok, gate: r5a.gate });
  resetDir(DIR);
  const smallPage = (node, page) => (page <= 30 ? rows('1000', 100, (page - 1) * 100) : []);
  const r5b = await idxLib.buildIndex(DATE, Object.assign({ get: mkGet(bigList, smallPage), dir: DIR }, FAST));
  ok('⑤ 无上一版但 <4000 → 4000 硬闸仍拒', r5b.ok === false && r5b.stockCount === 3000 && /4000/.test(r5b.reason), r5b.reason);

  // ===== ⑦ 老索引（无 partial 键）→ getIndex 读 partial=false、不抛错、nodeName/indexDate 逐字不变 =====
  resetDir(DIR_OLD);
  fs.writeFileSync(path.join(DIR_OLD, 'index-latest.json'), JSON.stringify({
    date: '2026-12-16', fetchedAt: '2026-12-16T07:00:00.000Z', source: '新浪行业节点',
    nodeCount: 109, stockCount: 5638,
    symbolToNode: { 300760: 'hangye_ZC35' },
    nodeMembers: { hangye_ZC35: { name: '医疗器械', count: 1, members: [{ symbol: '300760', name: '迈瑞医疗', changePct: 1.2 }] } },
  }));
  let g7 = null, threw = null;
  try { g7 = idxLib.getIndex('300760', { dir: DIR_OLD }); } catch (e) { threw = String(e && e.message); }
  ok('⑦ 老索引不抛错且 partial===false', !threw && !!g7 && g7.partial === false && g7.failedNodes === 0, { threw, g7 });
  ok('⑦ nodeName/indexDate 与改前逐字一致',
    !!g7 && g7.nodeName === '医疗器械' && g7.indexDate === '2026-12-16' && g7.node === 'hangye_ZC35', g7);

  console.log(`[test_r85_index_rebuild] ${pass}/${pass + fail} 通过，失败 ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
})();
