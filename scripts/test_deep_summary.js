/**
 * scripts/test_deep_summary.js —— 第 144 条 P3 清理节点 B：M036 全卡片总结退役/只读缓存合同
 *   node scripts/test_deep_summary.js
 * 覆盖：本地生成模块已删除、deep_summary 不再登记、只读缓存版本/新鲜度原样、GET 保留/POST 与按钮/触发删除、
 * 缺文件/坏 JSON/空代码返回 null 且不写不删旧缓存；零 LLM、零网络。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const P = require(path.join(ROOT, 'lib', 'ai', 'p3SummaryCache'));
const { DEEP_SUMMARY_VERSION } = require(path.join(ROOT, 'lib', 'ai', 'cache'));

let pass = 0;
const fail = [];
function check(name, fn) {
  try { fn(); pass++; } catch (e) { fail.push(`✗ ${name}\n    ${e.message}`); }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

const SYM = '999999';
const file = path.join(ROOT, 'data', 'ai_cache', `${SYM}_deep_summary.json`);
const rec = {
  symbol: SYM, stockName: '测试股', summary: '总览：测试总结', date: new Date().toISOString(),
  model: 'test-model', promptVersion: DEEP_SUMMARY_VERSION, digestHash: 'h-test',
};

(async () => {
  // ---------------- 退役：模块删除 / 登记移除 ----------------
  check('lib/ai/deepSummary.js 已物理删除', () => assert(!fs.existsSync(path.join(ROOT, 'lib', 'ai', 'deepSummary.js')), '旧模块仍存在'));
  let modErr = null; try { require(path.join(ROOT, 'lib', 'ai', 'deepSummary')); } catch (e) { modErr = e; }
  check('旧模块不可 require', () => assert(modErr && /MODULE_NOT_FOUND|Cannot find module/.test(String(modErr.code || modErr.message)), '仍可加载或错误类型不符'));
  const policy = require(path.join(ROOT, 'lib', 'ai', 'modelPolicy'));
  check('modelPolicy 不再登记 deep_summary', () => assert(!Object.prototype.hasOwnProperty.call(policy.TASKS, 'deep_summary'), 'deep_summary 仍在登记表'));
  check('modelPolicy 登记数 19 / 本地 7 / 联网 12', () => {
    const a = policy.auditRegistry();
    assert(a.total === 19 && a.localCount === 7 && a.webCount === 12 && a.ok === true, JSON.stringify(a));
  });

  // ---------------- 只读缓存版本/新鲜度原样 ----------------
  check('版本常量原值 20261118a 且单一来源 cache.js', () => {
    assert(DEEP_SUMMARY_VERSION === '20261118a' && P.DEEP_SUMMARY_VERSION === DEEP_SUMMARY_VERSION, `版本不符：${P.DEEP_SUMMARY_VERSION}`);
  });
  check('缺代码/空代码返回 null', () => {
    assert(P.readDeepSummaryCache('') === null && P.readDeepSummaryCache(null) === null, '空代码应返回 null');
  });
  const beforeExists = fs.existsSync(file);
  const backup = beforeExists ? fs.readFileSync(file) : null;
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    check('缺失文件返回 null 且不创建目录/文件', () => {
      const r = P.readDeepSummaryCache(SYM);
      assert(r === null && !fs.existsSync(file), '缺文件应返回 null 且不写盘');
    });
    fs.writeFileSync(file, JSON.stringify(rec, null, 2), 'utf8');
    const shaBefore = require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    check('只读命中：版本一致 + 未过期 → stale=false/expired=false', () => {
      const c = P.readDeepSummaryCache(SYM);
      assert(c && c.summary === '总览：测试总结' && c.stale === false && c.expired === false, JSON.stringify(c));
    });
    check('读接口不改写文件（sha 前后一致）', () => {
      const shaAfter = require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      assert(shaAfter === shaBefore, '只读函数改写了缓存文件');
    });
    check('提示词版本过期 → stale', () => {
      const c = JSON.parse(fs.readFileSync(file, 'utf8')); c.promptVersion = 'old'; fs.writeFileSync(file, JSON.stringify(c), 'utf8');
      const r = P.readDeepSummaryCache(SYM); assert(r.stale === true, 'stale 未置位');
    });
    check('超过 7 天 → expired', () => {
      const c = JSON.parse(fs.readFileSync(file, 'utf8')); c.promptVersion = DEEP_SUMMARY_VERSION; c.date = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString(); fs.writeFileSync(file, JSON.stringify(c), 'utf8');
      const r = P.readDeepSummaryCache(SYM); assert(r.expired === true, 'expired 未置位');
    });
    fs.writeFileSync(file, '{bad json', 'utf8');
    check('坏 JSON 返回 null 且不删除文件', () => {
      const r = P.readDeepSummaryCache(SYM);
      assert(r === null && fs.existsSync(file), '坏 JSON 应返回 null 并保留文件');
    });
  } finally {
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (_) {}
    if (backup) fs.writeFileSync(file, backup);
  }
  check('测试夹具已清理（恢复原状）', () => assert(fs.existsSync(file) === beforeExists, '夹具恢复失败'));

  // ---------------- 接线：仅 GET 只读 ----------------
  const routes = fs.readFileSync(path.join(ROOT, 'routes', 'aiRoutes.js'), 'utf8');
  check('GET 只读路由保留', () => assert(routes.includes("router.get('/api/ai/deep-summary/:symbol'"), 'GET 缺失'));
  check('POST 本地生成路由已删除', () => assert(!routes.includes("router.post('/api/ai/deep-summary'"), 'POST 仍存在'));
  check('路由改走 p3SummaryCache 只读层', () => assert(routes.includes("require('../lib/ai/p3SummaryCache')") && routes.includes('readDeepSummaryCache'), '未接只读层'));
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  check('页面容器保留且位于估值结论之前', () => assert(html.includes('id="deepSummary"') && html.indexOf('id="deepSummary"') < html.indexOf('id="deepConclusion"'), '容器缺失或顺序变化'));
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'deepCharts.js'), 'utf8');
  check('前端仅 GET 只读缓存', () => assert(js.includes("fetch('/api/ai/deep-summary/'") && !/"fetch\('\/api\/ai\/deep-summary'/.test(js) && !js.includes("fetch('/api/ai/deep-summary',"), '前端仍含 POST 或缺少 GET'));
  check('前端生成按钮/绑定/触发函数已删除', () => assert(!js.includes('deepSummaryBtn') && !js.includes('_bindDeepSummaryBtn') && !js.includes('_triggerDeepSummary'), '仍残留生成入口'));
  check('空态只读文案（本地旧缓存只读，非外部答案）', () => assert(js.includes('暂无本地旧缓存（只读，非外部答案）'), '空态文案未改只读'));
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  check('总结卡仍登记在深度分组', () => {
    assert(appJs.includes("id: 'group-summary'") && appJs.includes("cardOf('deepSummary')"), 'app.js 分组中缺少总结卡');
    const gi = appJs.indexOf("id: 'group-summary'"); const go = appJs.indexOf("id: 'group-overview'");
    assert(gi > -1 && go > -1 && gi < go, '总结分组应位于综合估值之前');
  });

  console.log(`\n共 ${pass + fail.length} 项：通过 ${pass}，失败 ${fail.length}`);
  if (fail.length) { fail.forEach(f => console.log(f)); process.exitCode = 1; } else { console.log('全部通过'); }
})().catch(e => { console.error('测试执行异常:', e); process.exitCode = 1; });
