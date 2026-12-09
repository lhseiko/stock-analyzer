// scripts/test_layer2_macro.js — 层 2 接线 #1（宏观事件）行为断言：默认旧链路 / feed 模式整形状供料 / 无料回落 / 切回复原
process.env.SA_DB_PATH = 'tmp/r35-t8.db';
const fs = require('fs');
if (fs.existsSync(process.env.SA_DB_PATH)) fs.unlinkSync(process.env.SA_DB_PATH);

const feedFallback = require('../lib/feedFallback');
const feedIngest = require('../lib/feedIngest');
const macro = require('../lib/usMacroEvents');

let pass = 0, fail = 0;
function expect(name, cond, extra) { if (cond) pass += 1; else { fail += 1; console.log('FAIL', name, JSON.stringify(extra || '')); } }

// 1) 默认 internal_only：走旧链路（结果里不应有 feed_sourced）
const legacyList = macro.getUsMacroEvents();
expect('默认旧链路（无 feed_sourced）', legacyList.every((e) => !e.feed_sourced), legacyList.slice(0, 1));

// 2) feed 模式 + 空表 → 仍回落旧链路
feedFallback.setMode('feed');
const emptyList = macro.getUsMacroEvents();
expect('feed 模式空表回落旧链路', emptyList.every((e) => !e.feed_sourced), emptyList.slice(0, 1));

// 3) 单源清单就位（macro_event 五键在清单内 → single_source，可读）+ 五键供料
feedIngest.seedSingleSource();
const ASOF = '2026-12-08T02:00:00.000Z';
const D = '2026-12-05';
const put = (k, v) => feedIngest.ingestSync({ symbol: '', data_type: 'macro_event', key_path: 'macro_event.' + k, value_json: JSON.stringify(v), asof: ASOF });
['name', 'date', 'actual', 'forecast', 'previous'].forEach((k) => {
  put(k, { name: '美国 11 月 CPI', date: D, actual: 5.2, forecast: 5.0, previous: 4.9 }[k]);
});

const fedList = macro.getUsMacroEvents();
expect('feed 供料生效', fedList.length >= 1 && fedList.every((e) => e.feed_sourced), fedList.map((e) => e.id));
const e0 = fedList[0] || {};
expect('原料五键到位', e0.title === '美国 11 月 CPI' && e0.date === D && e0.actual === 5.2 && e0.forecast === 5.0 && e0.previous === 4.9, e0);
expect('判断字段不取外部值（unknown）', e0.impact === 'unknown' && e0.level === 'unknown' && e0.summary === '', { i: e0.impact, l: e0.level, s: e0.summary });
expect('三值齐 → released + daysSince', e0.status === 'released' && typeof e0.daysSince === 'number', { s: e0.status, d: e0.daysSince });

// 4) 切回旧链路立即复原
feedFallback.setMode('internal_only');
expect('切回后来源复原', macro.getUsMacroEvents().every((e) => !e.feed_sourced));

// 5) feed 模式下若供料被判 degraded（不在清单外的键也照此）→ 回落（用 quote 键验证 readRows 过滤）
feedFallback.setMode('feed');
feedIngest.ingestSync({ symbol: '600000', data_type: 'quote', key_path: 'quote.price', value_json: '10.5', asof: ASOF });
expect('单源未入清单的 quote 被判 degraded → readRows 返回 null', feedFallback.readRows({ symbol: '600000', dataType: 'quote' }) === null);
feedFallback.setMode('internal_only');

console.log(`[test_layer2_macro] ${pass}/${pass + fail} 通过，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
