/**
 * test_market_context_snapshot.js — 第 29 条返工 S8 守卫
 * 依据 16-返工.md §9.2/§9.3：宽度与指数改读 data/reviews versions[].snapshot 结构化快照，
 * 正文正则只作旧记录兜底；正则失配不得进用户可见横幅（internalNote）。
 * 单测覆盖 12-07 两个版本（含无「平盘」的新版）各跑一次，breadth 必须都取到 1534/3555。
 */
const fs = require('fs');
const path = require('path');
const mc = require('../lib/marketContext');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; console.log('  ✓', msg); } else { fail++; console.log('  ✗', msg); } }

const REVIEW_FILE = path.join(__dirname, '..', 'data', 'reviews', '2026-12-07.json');
const doc = JSON.parse(fs.readFileSync(REVIEW_FILE, 'utf8'));
const versions = doc.versions || [];

console.log('\n[1] S8 核心：12-07 两个版本（含无「平盘」的新版）breadth 都必须取到 1534/3555');
{
  ok(versions.length >= 2, '12-07 reviews 存在两个版本（实际 ' + versions.length + ' 版）');
  const results = versions.map((v, i) => {
    const snap = v && v.snapshot;
    const b = mc.breadthFromSnapshot(snap);
    return { i, b, hasFlatWord: String((v && v.markdown) || '').indexOf('平盘') !== -1 };
  });
  for (const r of results) {
    ok(r.b && r.b.up === 1534 && r.b.down === 3555,
      'v' + r.i + '（正文' + (r.hasFlatWord ? '含' : '不含') + '「平盘」）→ breadth=' + (r.b ? r.b.up + '/' + r.b.down : 'null'));
  }
  const v1 = results.find(r => !r.hasFlatWord);
  ok(!!v1, '存在无「平盘」的新版（正文措辞漂移样本，旧正则对其必然失配）');
  if (v1) {
    const regexResult = mc.extractBreadth(String(versions[v1.i].markdown || ''));
    ok(regexResult === null, '旧正则 extractBreadth 对新版正文失配（修复动机复现：句式漂移即废）');
  }
}

console.log('\n[2] 结构化快照读取与字段');
{
  const snap = mc.readReviewSnapshot('2026-12-07');
  ok(snap && typeof snap === 'object', 'readReviewSnapshot(2026-12-07) 返回 snapshot 对象');
  ok(!!(snap && snap.breadth), 'snapshot.breadth 结构化字段存在（{up,down,flat,limitUp,limitDown}）');
  const b = snap ? mc.breadthFromSnapshot(snap) : null;
  ok(b && b.flat === 132, 'breadth.flat 结构化取值 132（旧正则三家齐全才返回，结构化允许 flat 缺省路径并存）');
  ok(mc.breadthFromSnapshot(null) === null && mc.breadthFromSnapshot({}) === null, 'breadthFromSnapshot 容错：null/空对象 → null');
  ok(mc.breadthFromSnapshot({ marketSnapshot: { breadthUp: 100, breadthDown: 200 } }).up === 100, 'marketSnapshot.breadthUp/Down 等价备用路径生效');
  ok(mc.mainNetYiFromSnapshot(snap) === null, 'mainNetYiFromSnapshot：当前快照无结构化主力净额字段 → null（走正文正则兜底）');
  ok(mc.mainNetYiFromSnapshot({ marketSnapshot: { mainNetYi: -384.23 } }) === -384.23, 'mainNetYiFromSnapshot：未来补入结构化字段时优先取用');
}

console.log('\n[3] S8 源码守卫：正则失配不得进用户可见横幅（reason），走 internalNote');
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'marketContext.js'), 'utf8');
  ok(!src.includes("reviews 宽度句式未匹配（模型措辞漂移，需更新 fixture）"),
    '旧 reason 文案「句式未匹配（模型措辞漂移）」已从 reason 通道删除（16-返工 §9.2 的横幅噪音根除）');
  ok(src.includes('internalNotes.push') && src.includes('out.internalNote'),
    '句式/快照失配降级走 internalNote（内部提示，不进 dataGaps → 横幅）');
  ok(src.includes('readReviewSnapshot') && src.includes('breadthFromSnapshot') && src.includes('mainNetYiFromSnapshot'),
    '主读路径为结构化快照三函数（breadth/index.changePct/mainNetYi 各有结构化入口）');
  ok(src.includes('out.index.changePct = snapPct'),
    'index.changePct 增补 snapshot.indexChangePct（不再只有 baseClose）');
  ok(src.includes('prevPct') && src.includes('changePctSource'),
    'market-tech 与 reviews 快照双源合并：② 段 changePct 不被 ③ 段整对象覆盖');
  // 注入式验证：internalNote 不会被 buildContext 当 reason 写进 gaps
  const srSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'stockReview.js'), 'utf8');
  ok(srSrc.includes("gaps.push('大盘共识层数据不足：' + (marketContext.reason || '未知'))"),
    'buildContext 仅透传 marketContext.reason 进 gaps（internalNote 不在 reason 字段 → 不进横幅）');
}

console.log('\n[4] S7 源码守卫：行业识别四级兜底（sectorPeerCompare）');
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sectorPeerCompare.js'), 'utf8');
  ok(!src.includes('sectorIdentity 未返回'), '降级文案不再出现内部模块名 sectorIdentity（16-返工 §9.1）');
  ok(src.includes('未能识别该股所属行业'), '判缺失文案改为用户视角「未能识别该股所属行业」');
  ok(src.includes('function resolveIndustryName') && src.includes('INDUSTRY_BY_CODE[code]'),
    '四级兜底链在位（①code-override → ②sector.boardName 反推 → ③MAP 关键词 → ④判缺失）');
  const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stockReviewUI.js'), 'utf8');
  ok(uiSrc.includes('force: true, date: targetDate'),
    '前端「生成今日复盘」force 恒为 true（治旧结构卡缓存挡新结构：用户点按钮=重新生成）');
  console.log('\n[5] 第二轮返工 Y2：行业归属不被上游粗粒度名绕过（18-验收 §三）');
  {
    const pc = require('../lib/sectorPeerCompare');
    const si = require('../lib/sectorIdentity');
    // 路径A：传入「农业」（normalize 抹平后的粗粒度名）→ 硬编码表值「农化制品」优先
    const pathA = pc.chooseIndustrySync('000902', '农业', '新洋丰', {});
    ok(pathA.industry === '农化制品' && /code-override/.test(pathA.source),
      '路径A：传入「农业」与硬编码表不同 → 用农化制品（industrySource 留痕）');
    // 路径B：传入空 → 四级兜底①硬编码表
    const pathB = pc.chooseIndustrySync('000902', '', '新洋丰', {});
    ok(pathB.industry === '农化制品' && /硬编码表/.test(pathB.source),
      '路径B：传入空 → 农化制品（硬编码表兜底）');
    // normalize 长键：农化制品不再被压成农业，且不误伤「农业」
    ok(si.normalizeIndustryName('农化制品') === '农化制品', 'INDUSTRY_NORM 长键：normalizeIndustryName(农化制品)=农化制品（不再抹平）');
    ok(si.normalizeIndustryName('农业') === '农业', 'INDUSTRY_NORM 长键不误伤：normalizeIndustryName(农业)=农业');
    // 同业映射：农化制品 5 只在位
    const mp = pc.mapIndustryPeers('农化制品');
    ok(mp && mp.peers.length === 5, 'mapIndustryPeers(农化制品) → 5 只同业代表股');
  }

  console.log('\n[6] 第二轮返工 Y3：末根定稿单向包含判定（18-验收 §四）');
  {
    const sr = require('../lib/stockReview');
    // 样本①：日K包住快照（快照漏采极值）→ 通过（旧逻辑误报未定稿的主因）
    const s1 = sr.assertBarFinalized(
      [{ date: '2026-12-07', high: 55.68, low: 54.82, turnover: 0.42 }],
      { snapshot: { available: true, dateMatches: true, high: 55.65, low: 54.89, segments: [{ name: '尾盘', to: '1500' }] }, realtimeTurnover: 0.42 });
    ok(s1.finalized === true, '样本①日K(55.68/54.82)包住快照(55.65/54.89) → finalized=true（快照漏采不属日K缺陷）');
    // 样本②：快照溢出日K区间（真矛盾）→ 未定稿
    const s2 = sr.assertBarFinalized(
      [{ date: '2026-12-07', high: 55.68, low: 54.82, turnover: 0.42 }],
      { snapshot: { available: true, dateMatches: true, high: 55.80, low: 54.70, segments: [{ name: '尾盘', to: '1500' }] }, realtimeTurnover: 0.42 });
    ok(s2.finalized === false && /溢出/.test(s2.reason || ''), '样本②快照(55.80/54.70)溢出日K(55.68/54.82) → finalized=false（真矛盾如实报）');
    // 样本③：数据完全一致 → 通过
    const s3 = sr.assertBarFinalized(
      [{ date: '2026-12-07', high: 55.68, low: 54.82, turnover: 0.42 }],
      { snapshot: { available: true, dateMatches: true, high: 55.68, low: 54.82, segments: [{ name: '尾盘', to: '1500' }] }, realtimeTurnover: 0.42 });
    ok(s3.finalized === true, '样本③快照与日K完全一致 → finalized=true');
    // 防线不松：溢出但幅度在舍入容差内（≤0.1%）→ 通过
    const s4 = sr.assertBarFinalized(
      [{ date: '2026-12-07', high: 55.68, low: 54.82, turnover: 0.42 }],
      { snapshot: { available: true, dateMatches: true, high: 55.685, low: 54.815, segments: [{ name: '尾盘', to: '1500' }] }, realtimeTurnover: 0.42 });
    ok(s4.finalized === true, '溢出幅度 ≤0.1% 舍入容差 → 通过（防线不松不紧）');
  }

  const srSrc2 = fs.readFileSync(path.join(__dirname, '..', 'lib', 'stockReview.js'), 'utf8');
  ok(srSrc2.includes('// [第29条 返工 S7] 行业四级兜底入参') && srSrc2.includes('sector,\n        name,'),
    'buildContext 调用 comparePeers 已传 sector/name（兜底②③入参）');
  const pc = require('../lib/sectorPeerCompare');
  // ① code-override：603288（零网络）
  const r1 = pc.resolveIndustryName('603288', '海天味业', {});
  ok(r1.industry === '食品饮料' && /code-override/.test(r1.source), '①603288 → 食品饮料（code-override 硬编码表，零网络）');
  // ② sector.boardName 反推
  const r2 = pc.resolveIndustryName('999999', '某股', { boardName: '食品加工制造' });
  ok(r2.industry === '食品加工制造' && /boardName/.test(r2.source), '②boardName 反推 → 食品加工制造');
  // ③ INDUSTRY_PEER_MAP 关键词（股票名/板块名）
  const r3 = pc.resolveIndustryName('999998', '某白酒企业', {});
  ok(r3.industry === '白酒' && /关键词/.test(r3.source), '③股票名关键词命中 → 白酒映射');
  // ④ 全部失败才判缺失
  const r4 = pc.resolveIndustryName('000902', '新洋丰', {});
  // [S7 补丁] 000902 已入 INDUSTRY_BY_CODE（东财板块口径「农化制品」，精确匹配资金表 BOARD_NAME；
  // 其 F10 广义行业「农业」粒度过粗，同业对照需二级板块名）
  ok(r4.industry === '农化制品' && /code-override/.test(r4.source), '④修正：000902 已入覆盖表 → 农化制品（第29条补丁：用户样例股 + 资金表口径吻合）');
  const r5 = pc.resolveIndustryName('999997', '某无名股', {});
  ok(r5.industry === null && r5.source === null, '④三路皆空（无覆盖无关键词）→ null，由调用方判缺失');
  ok(src.includes('resolveSectorIdentity(symbol, opts.name') && src.includes('sectorIdentity 重试'),
    'comparePeers 内置重试兜底（①：调用方行业为空时自调一次 sectorIdentity，force 跳坏缓存，落实 §9.3 台账）');
}

console.log('\n===== 结果：' + pass + ' 通过 / ' + fail + ' 失败 =====');
process.exit(fail ? 1 : 0);
