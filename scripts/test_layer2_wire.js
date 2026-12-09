// scripts/test_layer2_wire.js — 层 2 函数调用点接线静态断言（2-a 裁定：原料函数接 feed、判断函数不动）
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function expect(name, cond, extra) { if (cond) pass += 1; else { fail += 1; console.log('FAIL', name, JSON.stringify(extra || '')); } }
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const sameDay = read('lib/sameDayJudgment.js');
const stockReview = read('lib/stockReview.js');
const reviewService = read('lib/reviewService.js');
const longTerm = read('lib/longTermJudgment.js');
const usMacro = read('lib/usMacroEvents.js');

// 原料函数（getNews / getHotNews）四处接点：均经适配层，且保留旧链路作 fallback 入参
expect('① sameDayJudgment:1470 getNews 经适配层', /feedFallback\.readOrFetchNews\(symbol, \(\) => getNews\(symbol/.test(sameDay));
expect('② stockReview getNewsData 经适配层', /feedFallback\.readOrFetchNews\(symbol, \(\) => getNews\(symbol/.test(stockReview));
expect('③ longTermJudgment getNews 经适配层', /feedFallback\.readOrFetchNews\(symbol, \(\) => getNews\(symbol/.test(longTerm));
expect('④ reviewService 市场级 hot news 经适配层（仅在无料时调原函数）',
  /feedFallback\.readNews\(''\)/.test(reviewService) && /fedList \? .* : await ns\.getHotNews\(false\)/.test(reviewService));

// 判断函数不得被 feed 改写：原文调用仍在
expect('⑤ getSectorNewsSentiment（判断）仍走原链路', sameDay.includes('getSectorNewsSentiment(symbol') || sameDay.includes('getSectorNewsSentiment('));
expect('⑥ getGlobalSentiment（判断）在 marketSentimentIndex/hotTopics 未被 feed 替换',
  !read('lib/marketSentimentIndex.js').includes('feedFallback') && !read('lib/hotTopics.js').includes('feedFallback'));

// 消费方不得出现裸表名（S10 同一口径）
['lib/sameDayJudgment.js', 'lib/stockReview.js', 'lib/reviewService.js', 'lib/longTermJudgment.js', 'lib/usMacroEvents.js']
  .forEach((p) => expect(`⑦ ${p} 无裸表名`, !/\bfeed_data\b/.test(read(p))));

expect('⑧ usMacroEvents 经适配层 readRows', /feed\.readRows\(/.test(usMacro));

console.log(`[test_layer2_wire] ${pass}/${pass + fail} 通过，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
