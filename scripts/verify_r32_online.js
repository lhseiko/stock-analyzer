/**
 * [第32条] 实网验证脚本（B1 / B3），非 quick 组，手动/验收时跑：
 *   node scripts/verify_r32_online.js
 * B1：600519 近 10 条公告，正文 ≥500 字者 ≥4；找一条减持类公告能抽出「比例」字段
 * B3：getCompanyProfile('600519') / ('688289') 产品各 ≥2 行；顺带打印 source/dataGaps
 */
const path = require('path');
const ROOT = path.join(__dirname, '..');
const axios = require('axios');

const ANN_LIST = 'https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=10&page_index=1&ann_type=A&client_source=web&stock_list=600519&f_node=0&s_node=0';
const ANN_TEXT = 'https://np-cnotice-stock.eastmoney.com/api/content/ann';

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

  console.log('===== B1 公告正文（600519）=====');
  let list = [];
  try {
    const r = await axios.get(ANN_LIST, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://data.eastmoney.com/' }, timeout: 12000 });
    list = (r.data && r.data.data && r.data.data.list) || [];
  } catch (e) { console.log('  列表请求失败：' + e.message); }
  ok(list.length >= 5, `公告列表条数 ${list.length} ≥ 5`);

  const rows = [];
  for (const it of list.slice(0, 10)) {
    try {
      const r = await axios.get(`${ANN_TEXT}?art_code=${it.art_code}&client_source=web&page_index=1`, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://data.eastmoney.com/' }, timeout: 12000,
      });
      const t = (r.data && r.data.data && (r.data.data.text || r.data.data.notice_content)) || '';
      rows.push({ title: it.title, art_code: it.art_code, len: String(t).length, text: String(t) });
    } catch (e) { rows.push({ title: it.title, art_code: it.art_code, len: 0, text: '' }); }
  }
  const longOnes = rows.filter(r => r.len >= 500);
  ok(longOnes.length >= 4, `正文 ≥500 字者 ${longOnes.length} 条 ≥ 4`);
  rows.forEach(r => console.log(`    - ${r.len.toString().padStart(5)} 字  ${r.title.slice(0, 40)}  [${r.art_code}]`));

  const cut = rows.find(r => /减持/.test(r.title));
  if (cut) {
    const m = String(cut.text).match(/减持(?:股份)?(?:计划)?(?:数量)?(?:不超过)?[^。%]{0,40}?(\d+(?:\.\d+)?)\s*%/);
    ok(!!m, `减持类公告可抽出比例字段（${m ? m[1] + '%' : '未匹配'}）`);
    if (!m) console.log('    正文片段：' + String(cut.text).slice(0, 200));
  } else {
    console.log('  ! 最近 10 条里没有「减持」类公告，比例字段改由 announcementEvents 的规则覆盖（本条不计入判定）');
  }

  console.log('===== B3 公司概况主营产品（实网）=====');
  const sd = require(path.join(ROOT, 'lib', 'shareholderData'));
  for (const code of ['600519', '688289']) {
    const t0 = Date.now();
    const p = await sd.getCompanyProfile(code).catch(e => ({ error: e.message }));
    const ms = Date.now() - t0;
    const n = p && Array.isArray(p.mainProducts) ? p.mainProducts.length : 0;
    ok(n >= 2, `${code} 主营产品 ${n} 行 ≥ 2（${ms}ms，来源 ${p && (p.mainProductsSource || 'n/a')}）`);
    if (p && p.mainProducts) console.log('    产品：' + p.mainProducts.slice(0, 5).map(x => (typeof x === 'string' ? x : (x.name || x.ITEM_NAME || ''))).join(' / '));
    if (p && p.dataGaps && p.dataGaps.length) console.log('    缺口：' + p.dataGaps.join('；'));
  }

  console.log('\n===== S6 无效 key 三模块 available:false =====');
  {
    const mx = require(path.join(ROOT, 'lib', 'miaoxiang'));
    const macro = require(path.join(ROOT, 'lib', 'miaoxiangMacro'));
    const search = require(path.join(ROOT, 'lib', 'miaoxiangSearch'));
    const old = process.env.EM_API_KEY;
    process.env.EM_API_KEY = 'obviously-invalid-test-key-0000';
    mx._invalidateProbe();
    const p = await mx.probeAvailability(true).catch(e => ({ available: true, reason: 'probe throw ' + e.message }));
    ok(p && p.available === false, `无效 key → 妙想 available=false（reason: ${p && p.reason}）`);
    const sa = await search.getAvailability().catch(e => ({ available: true, reason: e.message }));
    ok(sa && sa.available === false, `search 模块同步 available=false（reason: ${sa && sa.reason}）`);
    if (typeof macro.getStatus === 'function') {
      let ms; try { ms = await macro.getStatus(); } catch (e) { ms = { available: true, reason: e.message }; }
      console.log('  macro status:', JSON.stringify(ms));
    }
    if (old !== undefined) process.env.EM_API_KEY = old; else delete process.env.EM_API_KEY;
    mx._invalidateProbe();
  }

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
