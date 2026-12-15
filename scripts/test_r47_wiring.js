// scripts/test_r47_wiring.js — 第 47 条接线守卫（只读静态断言，零网络、零副作用）
// 覆盖：S1 副标题已删 / S2 6 接口 + 快照优先链路 + 三条路由 / S3 G2 三处展示位 + 景气度路由 ok:null 200
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const results = [];
function ok(cond, name) { results.push({ name, pass: !!cond }); if (!cond) console.log('  ✗ ' + name); }

const nsd = read('public/js/newStockDecision.js');
const g2 = read('public/js/stockDecisionG2.js');
const srv = read('server.js');
const idx = read('public/index.html');
const g1 = read('public/js/stockDecisionRules.js');
const ds = read('lib/decisionSnapshot.js');

// 只断言代码行，注释里的考古说明不算
const nsdCode = nsd.split('\n').filter(l => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n');

console.log('\n[S1 删头部副标题]');
ok(!/不含仓位\/止损等操作指令/.test(nsdCode), '旧副标题文案已从代码移除');
ok(!/class="sd-sub">全部个股通用视图/.test(nsdCode), '不再渲染「全部个股通用视图」副标题 div');
ok(/\.sd-sub\{/.test(nsd), '.sd-sub 样式保留（骨架小字仍在用，不做无谓样式删改）');

console.log('\n[S2 六接口 + 快照优先]');
const apiBlock = nsd.slice(nsd.indexOf('var APIS = ['), nsd.indexOf('];', nsd.indexOf('var APIS = [')));
ok((apiBlock.match(/key: '/g) || []).length === 6, 'APIS 共 6 项（实测 ' + (apiBlock.match(/key: '/g) || []).length + '）');
ok(apiBlock.includes("'/api/long-term-judgment/'"), '第 6 项 = /api/long-term-judgment/');
ok(/function loadSnapshot\(/.test(nsd) && /function loadFull\(/.test(nsd), '快照读 + 实拉两条路径都在');
// [第70条 D2 偏离披露] 原断言取字面量 'loadFull(symbol, onSettle, force)' 的位置；第70条 B1/B4 给
//   loadFull 加了第 4 参 feedIn（签名变 loadFull(symbol, onSettle, force, feedIn)），该字面量不再匹配。
//   改取调用点 'return loadFull(symbol, onSettle, force' —— 仍是「快照先读、miss 才实拉」的顺序断言，强度不变。
ok(nsd.indexOf('loadSnapshot(symbol)') < nsd.indexOf('return loadFull(symbol, onSettle, force'), '快照先读、miss 才实拉（顺序正确）');
ok(/function saveSnapshot\(/.test(nsd) && /postJson\(snapshotPath\(symbol\)/.test(nsd), '实拉后可回写快照');
ok(/if \(j\.stale \|\| !res \|\| res\.length !== APIS\.length\)/.test(nsd), '陈旧/残缺快照不采用（服务端判 stale，前端不猜）');
ok(/res\.length !== APIS\.length/.test(nsd), '快照 res 长度必须等于 6，否则当 miss');
ok(/function sessionSlotOf\(/.test(nsd) && /盘前/.test(nsd) && /收盘后/.test(nsd), '前端档位口径与服务端同名三档');
ok(/var force = !!loadAllForce;/.test(nsd), '强制重算标记（不动 loadAll 原签名）');
ok(/function postJson\(/.test(nsd) && /'\/api\/decision-snapshot\/'/.test(nsd), '快照端点拼接存在');
ok(/sdProgCount/.test(nsd) && /APIS\.length/.test(nsd), '骨架计数随 APIS.length 走（不再写死 /5）');
ok(!/已就绪 0\/5|n \+ '\/5'/.test(nsdCode), '代码里已无写死 /5');
ok(/function regenerate\(/.test(nsd) && /window\.__sdRegen = regenerate/.test(nsd), '手动重算入口存在（唯一重算触发点）');

console.log('\n[S2 补丁：数据来源态上屏（stale 三态）+ 按钮幂等]');
ok(/function snapTextOf\(/.test(nsd) && /sd-snap/.test(nsd), '来源态文案函数 + 样式类存在');
ok(/本地快照 · /.test(nsd), '态① 命中快照：显示生成时间');
ok(/快照已过期/.test(nsd) && /STALE_REASON_TEXT/.test(nsd), '态② 快照过期：带原因映射');
ok(/首次生成：本次实拉 6 源/.test(nsd), '态③ 无快照：首次生成');
ok(/snapState === 'unknown'|st === 'unknown'/.test(nsd), '态④ 端点不可用（旧服务端）也如实标注');
ok(/id="sdRegenLink"/.test(nsd), '重新生成入口带 id（置忙用）');
ok(/var regenBusy = false/.test(nsd) && /function setRegenBusy/.test(nsd), '按钮置忙逻辑存在');
ok(/if \(regenBusy\) return false/.test(nsd), '连点直接吞掉（前端幂等）');
ok(/function grantManual/.test(ds) && /MANUAL_WINDOW_MS = 3000/.test(ds), '服务端手动去重窗口 3s');
ok(/grantManual\(req\.params\.symbol\)/.test(srv), 'regenerate 路由已接去重');
ok(/deduped: true/.test(srv), '重复点击回 accepted:false / deduped:true');

console.log('\n[S3 G2 三处展示位]');
ok(/window\.StockDecisionG2/.test(nsd), '主判定读 window.StockDecisionG2');
ok(/g2Api\.buildVerdictBlock\(/.test(nsd), '展示位①：主判定改 G2 判定块');
ok(/g2Api\.buildChecklistHtml\(/.test(nsd), '展示位②：五标准逐条核对表');
// [第53条 S3-4] 计分制：高估前置否决删除 → 段③ 提示条件只剩「结论未达可买档（tone ≠ yes）」
ok(/var warnNeeded = g2 \? \(g2\.judged > 0 && g2\.tone !== 'yes'\) : \(verdictText === '不建议'\);/.test(nsd), '展示位③：段③ 提示条件 = 结论未达可买档（tone ≠ yes），不再含 gate');
ok(!/gate === '前置否决'/.test(nsdCode) && !/g2\.gate/.test(nsdCode), '段③ 不再引用 gate / 前置否决（第53条 16:33:46）');
ok(!/samedayVerdict/.test(nsdCode), '前端不再向 G2 传 samedayVerdict（④ 只看技术面长期）');
ok(/SCORE_TABLE/.test(g2) && !/VERDICT_TABLE/.test(g2), 'G2 用三档 SCORE_TABLE，旧六档表已删');
ok(/正面 \+1 分/.test(nsdCode), '口径长行含计分制文案');
ok(/window\.StockDecisionRules/.test(nsd) && /\.decide\(/.test(nsd), 'G1 仍在（G2 未加载时的降级展示）');
ok(/const SAFETY_MARGIN|SAFETY_MARGIN/.test(g1) && !/SAFETY_MARGIN\s*=/.test(g2), 'SAFETY_MARGIN 仍只在 G1（未迁移到 G2）');
ok(/prosperityTone/.test(nsd) && /NO_SW2_SECTOR/.test(g2), '景气度接进 G2，NO_SW2_SECTOR 记不可判');

console.log('\n[S3 后端路由]');
ok(/app\.get\('\/api\/decision-snapshot\/:symbol'/.test(srv), 'GET /api/decision-snapshot/:symbol 存在');
ok(/app\.post\('\/api\/decision-snapshot\/:symbol'/.test(srv), 'POST /api/decision-snapshot/:symbol 存在');
ok(/app\.post\('\/api\/decision-snapshot\/:symbol\/regenerate'/.test(srv), 'POST .../regenerate 存在');
ok(/res\.status\(202\)\.json\(\{[\s\S]{0,80}accepted: true/.test(srv), 'regenerate 返回 202 受理');
ok(/app\.get\('\/api\/industry-prosperity\/:symbol'/.test(srv), 'GET /api/industry-prosperity/:symbol 存在');
ok(/ok: null/.test(srv), '景气度不可判返回 ok:null');
ok(/res\.status\(200\)\.json\(\{\s*\{?/.test(srv) || /status\(200\)\.json\(\{\s*ok: null/.test(srv), '不可判走 HTTP 200（非 5xx）');
ok(!/app\.get\('\/api\/industry-prosperity\/:symbol'[\s\S]{0,1200}status\(5\d\d\)/.test(srv), '景气度路由段内无 5xx 返回');
ok(/require\('\.\/lib\/industryProsperity'\)/.test(srv), '复用既有 industryProsperity 模块，不自造算法');
ok(/require\('\.\/lib\/decisionSnapshot'\)/.test(srv), 'server.js 已接 lib/decisionSnapshot');

console.log('\n[S2 快照模块与脚本挂载]');
ok(/DECISION_SCHEMA_VERSION = 'v1'/.test(ds), 'decisionSchemaVersion = v1');
ok(/sha256/.test(ds) && /slice\(0, 16\)/.test(ds), '指纹 = SHA-256 前 16 位');
ok(/renameSync/.test(ds), '原子写（tmp → rename）');
ok(/data', 'decision_snapshots/.test(ds), '介质 = data/decision_snapshots/ 单文件');
ok(!/sqlite|CREATE TABLE/.test(ds), '不写库、不建表（N9 介质约束）');
ok(idx.includes('js/stockDecisionG2.js?v='), 'index.html 已挂 stockDecisionG2.js');
ok(idx.indexOf('js/stockDecisionG2.js') > idx.indexOf('js/stockDecisionRules.js'), 'G2 挂在 G1 之后');
ok(idx.indexOf('js/newStockDecision.js') > idx.indexOf('js/stockDecisionG2.js'), 'G2 挂在 newStockDecision.js 之前');

console.log('\n[版本同步]');
const ver = (srv.match(/const APP_VERSION = '(\d{8}[a-z])'/) || [])[1];
const healthVer = (read('routes/healthRoutes.js').match(/const APP_VERSION = '(\d{8}[a-z])'/) || [])[1];
ok(!!ver, 'server.js APP_VERSION 可解析 = ' + ver);
ok(healthVer === ver, 'healthRoutes.js 与 server.js 同版本');
ok(idx.includes('newStockDecision.js?v=' + ver), 'index.html newStockDecision.js 版本戳 = ' + ver);
ok(idx.includes('stockDecisionG2.js?v=' + ver), 'index.html stockDecisionG2.js 版本戳 = ' + ver);

const bad = results.filter(r => !r.pass);
console.log('\n结果：' + (results.length - bad.length) + '/' + results.length + ' 通过');
process.exit(bad.length ? 1 : 0);
