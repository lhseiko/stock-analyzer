// scripts/p135_patch_dom3.js — 第 135 条 P0：#srCard 加 data-module-id="M099"（复盘卡内的动态 h3 归 M099，不触发未登记告警）
'use strict';
const fs = require('fs');
const file = 'D:/stock analyzer/stock-analyzer/public/js/stockReviewUI.js';
let s = fs.readFileSync(file, 'utf8');
const from = `'<div id="srCard" class="sr-card">`;
const n = s.split(from).length - 1;
if (n < 1) throw new Error('原串命中 0 次');
s = s.split(from).join(`'<div id="srCard" class="sr-card" data-module-id="M099">`);
fs.writeFileSync(file, s, 'utf8');
console.log('patched #srCard x' + n);
