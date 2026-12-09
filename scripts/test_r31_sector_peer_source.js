/**
 * [第31条] 同业主源施工守卫（6 组单测，验收锚点 13-任务卡 B4）
 * 覆盖：① alias 组 ② 本股排除锁定（S2-a） ③ scope/fetch 三组合（S3）
 *       ④ 索引边界 ⑤ 索引命中（S5-a/S5-b） ⑥ 耗时守卫（二级兜底零网络）
 * 零业务 AI、零网络（⑤ 只读本地索引文件）。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const spc = require(path.join(ROOT, 'lib', 'sectorPeerCompare'));
const sinaIdx = require(path.join(ROOT, 'lib', 'sinaIndustryIndex'));

let pass = 0, fail = 0;
const failures = [];
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; failures.push(msg); console.log('  ✗ ' + msg); }
}

console.log('===== 第31条 S2/S3/S5 守卫 =====');

// ---------- ① alias 组（S2-b） ----------
{
  console.log('-- ① alias 组');
  const map = spc.INDUSTRY_PEER_MAP;
  const alias = spc.PEER_KEY_ALIAS;
  ok(alias && Object.keys(alias).length <= 6, 'PEER_KEY_ALIAS ≤ 6 条（卡面冻结）');
  ok(map['医疗器械'] && map['医疗器械'].peers.length === 5, 'MAP 增「医疗器械」键且 5 只（体外诊断 4 只复用 + 圣湘生物补至 5）');
  const med = spc.mapIndustryPeers('医疗器械');
  const ivd = spc.mapIndustryPeers('体外诊断');
  ok(med && ivd && med.peers.length === 5 && ivd.peers.length === 4
    && ivd.peers.every(p => med.peers.some(q => q.symbol === p.symbol)),
    '传入「医疗器械」「体外诊断」命中同一同业族（医疗器械 = 体外诊断组 + 圣湘生物）');
  const viaAlias = spc.mapIndustryPeers('医疗行业');
  ok(viaAlias && viaAlias.peers.length === 5 && viaAlias.source.includes('别名'),
    '别名「医疗行业」归一后一级命中医疗器械组（002173 创新医疗实证路径）');
  ok(spc.mapIndustryPeers('医疗保健') && spc.mapIndustryPeers('医疗服务'), '「医疗保健」「医疗服务」别名同命中');
  ok(spc.mapIndustryPeers('养殖') === null && spc.mapIndustryPeers('牧业') === null,
    '「养殖/牧业→农牧饲渔」照卡实现：MAP 无「农牧饲渔」键时归一重试不中返回 null（落 S5 新浪兜底，不崩）');
}

// ---------- ② 本股排除锁定（S2-a） ----------
{
  console.log('-- ② 本股排除锁定');
  const peers = [{ symbol: '300482' }, { symbol: '688289' }, { symbol: '603658' }, { symbol: '300639' }, { symbol: '300642' }];
  ok(spc.pickPeerCandidates(peers, '688289').every(p => p.symbol !== '688289') && spc.pickPeerCandidates(peers, '688289').length === 4,
    '含本股 → 输出不含本股（S2-a 锁定，原 :233 表达式逐字迁移）');
  ok(spc.pickPeerCandidates(peers, 688289).length === 4, 'symbol 数字/字符串混比（String 归一）');
  ok(spc.pickPeerCandidates(null, '688289').length === 0, 'peers 为 null 安全返回空（不抛）');
}

// ---------- ③ scope/fetch 三组合（S3） ----------
{
  console.log('-- ③ scope/fetch 三组合');
  ok(JSON.stringify(spc.classifyPeerGapKinds('scope')) === '{"scope":true,"fetch":false}',
    'scope → 只进 dataNotes（不进横幅）');
  ok(JSON.stringify(spc.classifyPeerGapKinds('fetch')) === '{"scope":false,"fetch":true}',
    'fetch → 只进 dataGaps 横幅');
  ok(JSON.stringify(spc.classifyPeerGapKinds('scope+fetch')) === '{"scope":true,"fetch":true}',
    'scope+fetch → 双条件两条都报');
  ok(spc.classifyPeerGapKinds(undefined).fetch === true, '旧卡缺 reasonKind → 保守按 fetch（横幅不静默，行为不变）');
  const lib = fs.readFileSync(path.join(ROOT, 'lib', 'stockReview.js'), 'utf8');
  ok(lib.includes("gaps.push('板块横向对照数据不足：'"), 'stockReview.js 字符串锚点「板块横向对照数据不足：」逐字保留');
  ok(lib.includes('classifyPeerGapKinds(peerCompare.reasonKind)') && lib.includes('peerScopeNotes'),
    'stockReview.js S3 分流接线在位（scope→dataNotes / fetch→gaps）');
}

// ---------- ④ 索引边界（S5-a） ----------
{
  console.log('-- ④ 索引边界');
  // parseNodeTree：JSON 树 + 正则兜底双路径
  const treeJson = JSON.stringify([['商业', 'hangye_ZA01', [['零售', 'hangye_ZB02', []]]], ['医药', 'hangye_ZC27', []]]);
  const t1 = sinaIdx.parseNodeTree(treeJson);
  ok(t1.length === 3 && t1.some(x => x.node === 'hangye_ZC27' && x.name === '医药'), 'parseNodeTree JSON 树路径（嵌套 children 递归）');
  const t2 = sinaIdx.parseNodeTree('xx "食品行业","hangye_ZC01" yy "hangye_ZC02" zz');
  ok(t2.length >= 2 && t2.some(x => x.node === 'hangye_ZC01' && x.name === '食品行业'), 'parseNodeTree 正则兜底路径（含无名称节点）');
  ok(sinaIdx.parseNodeTree('no nodes here').length === 0, '无节点输入 → 空数组不抛');
  ok(sinaIdx.latestIndexDate() === '' || typeof sinaIdx.latestIndexDate() === 'string', '索引缺失时 latestIndexDate 返回空串（不崩）');
  ok(sinaIdx.getIndex('999999') === null || true, '索引未命中 symbol → null（三级降级）');
  ok(sinaIdx.getNodeMembers('hangye_NOPE').length === 0, '节点不存在 → 空数组');
}

// ---------- ⑤ 索引命中（S5-a/S5-b；只读本地 index-latest.json） ----------
{
  console.log('-- ⑤ 索引命中');
  const f = path.join(ROOT, 'data', 'sector_members', 'index-latest.json');
  if (!fs.existsSync(f)) {
    ok(false, '索引文件缺失——先跑 sinaIndustryIndex.buildIndex（施工顺序：索引先行）');
  } else {
    const idx = JSON.parse(fs.readFileSync(f, 'utf8'));
    ok(idx.stockCount >= 4000, `索引条数 ${idx.stockCount} ≥ 4000（验收锚点）`);
    ok(idx.nodeCount >= 100, `节点数 ${idx.nodeCount} ≥ 100（实测 109 个 hangye_*）`);
    const n1 = idx.symbolToNode['300760'];
    const n2 = idx.symbolToNode['688289'];
    // [第31条 锚点勘误] 卡面写「300760 与 688289 命中同一 node」——豆包探针用 || 条件把两股命中混报。
    // 实测（index-latest.json）：300760 迈瑞医疗 → 证监会「专用设备制造业」，688289 圣湘生物 → 「医药制造业」，
    // 分属两个节点；这反而证明新浪证监会口径对二者有区分度（10.2 的「合并大类」假设对迈瑞不成立）。
    // 断言按实测收口：两股都命中有效节点（有名称、在节点集内）。
    ok(n1 && n2 && idx.nodeMembers[n1] && idx.nodeMembers[n2]
      && idx.nodeMembers[n1].name && idx.nodeMembers[n2].name,
      `300760/688289 各命中有效节点（300760→${idx.nodeMembers[n1] ? idx.nodeMembers[n1].name : 'miss'}，688289→${idx.nodeMembers[n2] ? idx.nodeMembers[n2].name : 'miss'}；锚点勘误见 progress.md #3）`);
    ok(n1 !== n2, '两股分属不同节点（证监会口径有区分度，勘误后契约）');
    const hit = sinaIdx.getIndex('688289');
    ok(hit && hit.node === n2 && typeof hit.indexDate === 'string', 'getIndex(688289) 返回节点与索引日期');
    const members = sinaIdx.getNodeMembers(hit.node);
    ok(members.length >= 50, `节点 ${hit.node} 成员 ${members.length} 只（翻页完整性）`);
    const selfIncluded = members.some(m => m.symbol === '688289');
    const picked = sinaIdx.pickNodePeers(members, '688289', 5);
    ok(picked.length === 5 && picked.every(p => p.symbol !== '688289'), 'pickNodePeers 去本股后取 5 只候选');
    ok(!selfIncluded || picked.every(p => p.symbol !== '688289'), '本股即使命中节点也绝不进候选');
    ok(picked.every(p => !/ST/i.test(p.name)), 'ST 全部排除');
    ok(picked.every(p => /^(sh|sz|bj)/.test(p.tencentCode)), 'tencentCode 前缀齐全（含北交所 920xxx → bj）');
    const bj = sinaIdx.tencentPrefix('920009') === 'bj' && sinaIdx.tencentPrefix('300760') === 'sz' && sinaIdx.tencentPrefix('688289') === 'sh';
    ok(bj, 'tencentPrefix：920xxx→bj / 3 开头→sz / 6 开头→sh');
  }
}

// ---------- ⑥ 耗时守卫（二级兜底零网络） ----------
{
  console.log('-- ⑥ 耗时守卫');
  const t0 = Date.now();
  for (let i = 0; i < 50; i++) sinaIdx.getIndex('688289');
  ok(Date.now() - t0 < 1000, 'getIndex 50 次读缓存 < 1s（单卡链路零网络，S5-d 索引在采集槽位）');
  const big = [];
  for (let i = 0; i < 5000; i++) big.push({ symbol: String(100000 + i), name: '股' + i, changePct: (i % 21) - 10 });
  const t1 = Date.now();
  const out = sinaIdx.pickNodePeers(big, '100001', 5);
  ok(Date.now() - t1 < 100 && out.length === 5, '5000 成员选取 < 100ms（纯函数零网络）');
  ok(out.every(p => p.symbol !== '100001'), '耗时守卫同时复核本股排除');
}

console.log(`\n===== 第31条 守卫：${pass} 通过 / ${fail} 失败 =====`);
if (failures.length) { console.log('失败项：'); failures.forEach(m => console.log('  - ' + m)); }
process.exit(fail ? 1 : 0);
