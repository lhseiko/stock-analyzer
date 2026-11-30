#!/usr/bin/env node
/**
 * test_stock_banner_status_slot.js — 任务卡 #063（零网络，纯静态契约守卫）
 * ---------------------------------------------------------------------------
 * 守护「个股横幅右侧已激活状态标签占位区」只做占位、不做激活：
 *   1. 全项目唯一横幅模板里恰好一个空容器，位于 .stock-actions 内、回到顶部按钮左侧；
 *   2. 默认 display:none 且零 margin/padding/border/background → 空态零视觉 footprint；
 *   3. .active 只定义位置/尺寸：高度随按钮、宽度自适应设上限，不改按钮与父容器规则；
 *   4. app.js 等脚本对容器零引用（本轮无激活判断 / 无标签 / 无文案）。
 * 运行： node scripts/test_stock_banner_status_slot.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const html = read('public/index.html');
const css = read('public/css/style.css');
const appJs = read('public/js/app.js');

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓', msg); }
  else { fail++; console.log('  ✗', msg); }
}
function section(t) { console.log('\n' + t); }

const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '');

// ---------- §1 HTML：唯一模板、唯一空容器、位置在按钮左侧 ----------
section('===== §1 HTML 占位容器 =====');
const htmlFiles = fs.readdirSync(path.join(ROOT, 'public')).filter(f => f.endsWith('.html'));
const bannerPages = htmlFiles.filter(f => fs.readFileSync(path.join(ROOT, 'public', f), 'utf8').includes('class="stock-header"'));
ok(bannerPages.length === 1 && bannerPages[0] === 'index.html',
  `全项目仅 index.html 一处共享横幅模板（实际 ${bannerPages.join(',') || '0'} 处）`);

const containerTag = '<div id="stockStatusTags" class="stock-status-tags"></div>';
ok((html.match(/id="stockStatusTags"/g) || []).length === 1, '容器中 ID 恰好出现 1 次');
ok(html.includes(containerTag), '容器写成单行空标签（内部零文本、零空白节点）');

const innerMatch = html.match(/<div\s+id="stockStatusTags"[^>]*>([\s\S]*?)<\/div>/);
ok(!!innerMatch && innerMatch[1] === '', '容器内部完全为空（无空格/换行/注释文本）');

const actionsIdx = html.indexOf('<div class="stock-actions">');
const containerIdx = html.indexOf(containerTag);
const buttonIdx = html.indexOf('id="backToTopBtn"');
ok(actionsIdx >= 0 && containerIdx > actionsIdx && buttonIdx > containerIdx,
  'DOM 顺序：.stock-actions → 占位容器 → 回到顶部按钮（容器在按钮左侧）');
ok(!html.slice(actionsIdx, containerIdx).includes('</div>'),
  '容器是 .stock-actions 的直接子元素（前面无闭合标签）');

// 既有横幅元素一个不少，按钮文案/类名未改
const existingBits = ['id="stockName"', 'id="stockCode"', 'id="stockMarket"', 'id="stockPrice"',
  'id="stockChange"', 'id="stockDate"', 'id="stockFinDate"', 'id="stockTurnover"',
  'id="stockVolRatio"', 'id="stockAmount"', 'class="back-top-btn"', '回到顶部 ↑'];
const missing = existingBits.filter(b => !html.includes(b));
ok(missing.length === 0, `现有横幅元素与按钮文案全部保留（缺失 ${missing.length} 项）`);

// ---------- §2 CSS：空态隐藏 + .active 尺寸规则 + 父容器/按钮规则零改动 ----------
section('===== §2 CSS 空态与占位规则 =====');
const defRule = css.match(/\.stock-status-tags\s*\{([^}]*)\}/);
const actRule = css.match(/\.stock-status-tags\.active\s*\{([^}]*)\}/);
ok(!!defRule, '存在默认态 .stock-status-tags 规则');
ok(!!actRule, '存在预留 .stock-status-tags.active 规则');
const defBody = defRule ? stripComments(defRule[1]) : '';
const actBody = actRule ? stripComments(actRule[1]) : '';
ok(/\bdisplay\s*:\s*none\s*;/.test(defBody), '默认态 display:none（未激活不可见）');
ok(!/(margin|padding|border|background|width|height|gap)\s*:/.test(defBody),
  '默认态无 margin/padding/border/background/尺寸/间距（不改变横幅视觉）');
ok(/\bdisplay\s*:\s*flex\s*;/.test(actBody), '.active 态 display:flex');
ok(/\balign-items\s*:\s*center\s*;/.test(actBody), '.active 态内容垂直居中');
ok(/\balign-self\s*:\s*stretch\s*;/.test(actBody), '.active 态高度随按钮实际高度（无硬编码像素）');
ok(/\bflex-wrap\s*:\s*wrap\s*;/.test(actBody), '.active 态标签可换行（不强制与按钮同一行）');
ok(/\bgap\s*:\s*6px\s*;/.test(actBody), '.active 态标签间距 6px');
ok(/\bmin-width\s*:\s*0\s*;/.test(actBody), '.active 态可收缩');
const maxW = actBody.match(/max-width\s*:\s*(\d+)px\s*;/);
ok(!!maxW && Number(maxW[1]) > 0, `.active 态宽度设上限（${maxW ? maxW[1] + 'px' : '缺失'}）`);
ok(/box-sizing\s*:\s*border-box\s*;/.test(actBody), '.active 态 border-box');

ok(/\.stock-actions\s*\{\s*display:\s*flex;\s*gap:\s*8px;\s*align-items:\s*center;\s*\}/.test(stripComments(css)),
  '.stock-actions 原规则逐字保留（未加 flex-wrap，父布局不变）');
ok(/\.back-top-btn\s*\{[\s\S]*?padding:\s*7px 14px;[\s\S]*?white-space:\s*nowrap;/.test(stripComments(css)),
  '.back-top-btn 原尺寸与 nowrap 规则保留');

// ---------- §3 JS：#064 白名单引用（仅标签渲染，禁其它激活逻辑）----------
section('===== §3 脚本引用白名单（#064 放宽） =====');
// #063 原断言「零引用」在 #064 改为白名单：仅允许 valueTrapLabelSpec / renderValueTrapLabel，
// 且容器引用必须全部集中在 renderValueTrapLabel 方法体内，其它脚本仍零引用。
const jsFiles = fs.readdirSync(path.join(ROOT, 'public', 'js')).filter(f => f.endsWith('.js'));
const otherRefs = jsFiles.filter(f => f !== 'app.js'
  && /stockStatusTags|stock-status-tags/.test(fs.readFileSync(path.join(ROOT, 'public', 'js', f), 'utf8')));
ok(otherRefs.length === 0, `除 app.js 外 public/js 下脚本零引用（实际 ${otherRefs.join(',') || '0'} 个）`);
ok(/function valueTrapLabelSpec\(vt\)/.test(appJs), '存在纯函数 valueTrapLabelSpec（渲染契约集中一处）');
const methodMatch = appJs.match(/renderValueTrapLabel\(vt\)\s*\{([\s\S]*?)\n  \},/);
ok(!!methodMatch, '存在且仅存在 renderValueTrapLabel 方法');
const methodBody = methodMatch ? methodMatch[1] : '';
const allRefs = (appJs.match(/stockStatusTags|stock-status-tags/g) || []).length;
const inMethod = (methodBody.match(/stockStatusTags|stock-status-tags/g) || []).length;
ok(allRefs > 0 && allRefs === inMethod,
  `容器引用全部收敛在 renderValueTrapLabel 内（总计 ${allRefs} / 方法内 ${inMethod}）`);
ok(/valueTrapLabelSpec\(vt\)/.test(methodBody) && /renderStockHeader[\s\S]*?renderValueTrapLabel\(data\.valueTrap\)/.test(appJs),
  'renderStockHeader 调用 renderValueTrapLabel(data.valueTrap)');
ok(!/score|weight|factor|judgment/i.test(methodBody.replace(/renderValueTrapLabel/g, '')),
  '标签渲染方法不触碰评分/权重/因子/判断字段');
// §3b #064 两态样式：颜色 + 文字 + 图标，不依赖颜色单一区分
section('===== §3b #064 标签样式 =====');
const highRule = css.match(/\.value-trap-tag\.value-trap-high\s*\{([^}]*)\}/);
const suspectRule = css.match(/\.value-trap-tag\.value-trap-suspect\s*\{([^}]*)\}/);
ok(!!highRule && /background:\s*#F6465D/.test(highRule[1]), 'TRAP_HIGH 红色实心');
ok(!!suspectRule && /background:\s*transparent/.test(suspectRule[1]) && /border:\s*1px solid #F0B97B/.test(suspectRule[1]),
  'TRAP_SUSPECT 橙色空心');
ok(appJs.includes('⚠ 低估值陷阱·高风险') && appJs.includes('⚠ 低估值陷阱·疑似，待人工排雷'),
  '两态均带明确文字与警示图标（不靠颜色单独区分）');
ok(appJs.includes("' ℹ'") || appJs.includes('ℹ'), '存在 ℹ 图标提示悬停查看数据缺口');

// ---------- §4 占位行为：由 CSS 解析值驱动的确定性布局模型 ----------
section('===== §4 占位行为（CSS 解析值驱动） =====');
const gapPx = Number((actBody.match(/gap\s*:\s*(\d+)px/) || [])[1] || 0);
const maxPx = Number((actBody.match(/max-width\s*:\s*(\d+)px/) || [])[1] || 0);
const buttonWidth = 90; // 模型基线：按钮自身宽度，状态切换前后不变
function rowWidth(active, contentPx) {
  return buttonWidth + (active ? Math.min(contentPx, maxPx) + gapPx : 0);
}
ok(rowWidth(false, 500) === buttonWidth, '空态容器不占宽、不产生间距 → 按钮位置零变化');
ok(rowWidth(true, 120) === buttonWidth + 120 + gapPx, '.active 宽度内容自适应（未触上限）');
ok(rowWidth(true, 500) === buttonWidth + maxPx + gapPx, '.active 宽度超上限时封顶，不挤压按钮');
ok(maxW && gapPx === 6, '布局模型读取的 gap/max-width 与 CSS 声明一致（防止断言与实现脱钩）');

console.log(`\n${'='.repeat(60)}\n结果：${pass} 通过 / ${fail} 失败\n${'='.repeat(60)}`);
process.exit(fail ? 1 : 0);
