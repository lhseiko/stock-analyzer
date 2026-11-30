#!/usr/bin/env node
/**
 * check_wake_spec_sync.js
 * ----------------------------------------------------------------
 * 校验「SKILL.md 正文」「SKILL.md 尾部内嵌的协议模板」「dialogue/PROTOCOL.md」
 * 三处在 WAKE 规格的四个关键段上是否一致：
 *   1. 状态词集合（7 态）
 *   2. 事由闭集（12 词）
 *   3. WAKE_DISPATCH_TIMEOUT_MIN 的默认值
 *   4. WAKE_CLAIM_TTL_MIN 的默认值
 *   5. 目标三种写法的关键词
 *   6. 模板自包含锚点：模板节必须含 12 行表、认领、回收、幂等、归档、D1–D7
 *
 * 为什么只比这几项、不做全文逐字比对：
 *   PROTOCOL 是消费方的完整版（含 12 行表、D1–D7、归档压缩），内嵌模板是摘要版；
 *   两者本来就该有体量差。但这四项一旦漂移，两个 AI 对同一行 WAKE 的解析就会不同——
 *   状态词少一个 → 行被判非法；事由不在闭集 → 写入方自造新词；TTL 不同 → 一边回收一边还在等。
 *   所以只锁这四项，全文同步交给 install_ai_consensus_skill.js 的派生链保证。
 *
 * 用法：node scripts/check_wake_spec_sync.js
 * 退出码：0 = 四个关键段三处一致；2 = 不一致（打印差异）；1 = 抽取失败（文件结构变了）
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SKILL = path.join(ROOT, 'docs', 'ai-consensus', 'SKILL.md');
const PROTOCOL = path.join(ROOT, 'dialogue', 'PROTOCOL.md');

/** 把 SKILL.md 拆成「模板块之前」与「模板正文」 */
function splitTemplate(master) {
  const start = master.indexOf('````markdown');
  if (start < 0) return null;
  const bodyStart = master.indexOf('\n', start);
  if (bodyStart < 0) return null;
  const end = master.lastIndexOf('````');
  if (end <= bodyStart) return null;
  return { before: master.slice(0, start), tpl: master.slice(bodyStart + 1, end) };
}

const RE_STATE = /待接\s*\/\s*派发中[^\n`]*/;
const RE_REASON = /评审\s*\/\s*汇总\s*\/\s*拍板[^\n`]*/;
const RE_TTL1 = /WAKE_DISPATCH_TIMEOUT_MIN[^0-9]{0,30}(\d+)/;
const RE_TTL2 = /WAKE_CLAIM_TTL_MIN[^0-9]{0,30}(\d+)/;
const WAY = ['具体名字', '角色词(名字)', '裸角色词判非法'];

for (const f of [SKILL, PROTOCOL]) {
  if (!fs.existsSync(f)) {
    console.error('[失败] 文件不存在：' + f);
    process.exit(1);
  }
}
const master = fs.readFileSync(SKILL, 'utf8');
const proto = fs.readFileSync(PROTOCOL, 'utf8');
const parts = splitTemplate(master);
if (!parts) {
  console.error('[失败] SKILL.md 里找不到内嵌协议模板块（````markdown ... ````）');
  process.exit(1);
}

const sides = [
  ['SKILL 正文', parts.before],
  ['SKILL 模板', parts.tpl],
  ['PROTOCOL', proto],
];

let fail = 0;

function check(label, pick) {
  const vals = sides.map(([name, text]) => [name, pick(text)]);
  const missing = vals.filter(([, v]) => v === null || v === '');
  if (missing.length) {
    console.error('[失败] ' + label + '：' + missing.map(([n]) => n).join(' / ') + ' 抽不到');
    fail++;
    return;
  }
  const uniq = Array.from(new Set(vals.map(([, v]) => v)));
  if (uniq.length > 1) {
    console.error('[失败] ' + label + ' 三处不一致：');
    vals.forEach(([n, v]) => console.error('   ' + n + ' → ' + v));
    fail++;
    return;
  }
  console.log('[通过] ' + label + '：' + uniq[0]);
}

check('状态词集合', (t) => {
  const m = t.match(RE_STATE);
  return m ? m[0].trim() : null;
});
check('事由闭集', (t) => {
  const m = t.match(RE_REASON);
  return m ? m[0].trim() : null;
});
check('WAKE_DISPATCH_TIMEOUT_MIN 默认值', (t) => {
  const m = t.match(RE_TTL1);
  return m ? m[1] : null;
});
check('WAKE_CLAIM_TTL_MIN 默认值', (t) => {
  const m = t.match(RE_TTL2);
  return m ? m[1] : null;
});
check('目标三种写法关键词', (t) => (WAY.every((w) => t.includes(w)) ? WAY.join(' / ') : null));

// 第 6 项只查模板，不参与上面的三处比对。
// 它问的是「用模板生成 PROTOCOL 后，SKILL 正文那句『写入时机查 PROTOCOL 12 行表』有没有落点」——
// 模板缺了就是断链，另两处再全也救不了。第一轮验收漏掉 R1 正是因为没有这项。
const ANCHORS = ['写入时机', '认领', '回收', '幂等', '归档', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7'];
const missingAnchors = ANCHORS.filter((a) => !parts.tpl.includes(a));
if (missingAnchors.length) {
  console.error('[失败] 模板自包含锚点：缺失 ' + missingAnchors.join('、'));
  fail++;
} else {
  console.log('[通过] 模板自包含锚点：12 行表 / 认领 / 回收 / 幂等 / 归档 / D1–D7 全在');
}

// ---- 第 7 项：接力卡锚点（7a 严 / 7b 松）----
// 7a 必须按「行首正则」定位节，禁止 indexOf 子串匹配：模板里那句「与正文 `## 接力卡` 冲突时」
// 本身就含这几个字，用子串会让检查被自己的文案喂饱、永久绿。探针 D 专门守这一条。
const RE_HEAD_RELAY = /^## 接力卡/m;

function sectionByHeading(text, re) {
  const m = re.exec(text);
  if (!m) return null;
  const head = m[0];
  const rest = text.slice(m.index + head.length);
  const next = rest.search(/\n## /);
  return next < 0 ? text.slice(m.index) : text.slice(m.index, m.index + head.length + next);
}

const A7 = [
  ['卡头', '把下面整段复制发给'],
  ['同人继续格', '不用递话'],
  ['等用户格', '窗口回一句'],
  ['已归档格', '无下一步'],
  ['五行-读什么', '读什么'],
  ['五行-做完改什么', '做完改什么'],
  ['误投防御', '不是给我的'],
];

const miss7a = [];
[
  ['SKILL 正文接力卡节', parts.before],
  ['内嵌模板接力卡节', parts.tpl],
].forEach(([name, text]) => {
  const sec = sectionByHeading(text, RE_HEAD_RELAY);
  if (!sec) {
    miss7a.push(name + '：整节缺失（未找到行首「## 接力卡」）');
    return;
  }
  A7.forEach(([label, word]) => {
    if (!sec.includes(word)) miss7a.push(name + '：缺「' + word + '」（' + label + '）');
  });
});
if (miss7a.length) {
  console.error('[失败] 第 7 项 7a（SKILL 严档）：');
  miss7a.forEach((x) => console.error('   ' + x));
  fail++;
} else {
  console.log('[通过] 第 7 项 7a（SKILL 严档）：正文与模板两处接力卡节、七锚点齐全');
}

const sec7b = sectionByHeading(proto, RE_HEAD_RELAY);
if (!sec7b) {
  console.error('[失败] 第 7 项 7b（PROTOCOL 松档）：缺行首「## 接力卡」节');
  fail++;
} else if (!sec7b.includes('把下面整段复制发给')) {
  console.error('[失败] 第 7 项 7b（PROTOCOL 松档）：接力卡节内缺卡头文案「把下面整段复制发给」');
  fail++;
} else {
  console.log('[通过] 第 7 项 7b（PROTOCOL 松档）：节存在且含卡头文案');
}

// ---- 第 8 项：会签门禁（锚点 × 位置矩阵；内嵌模板整列不查）----
// 模板整列「不查」的理由：`待会签` 是 STATUS 阶段值、不在 WAKE 7 态闭集内，
// 写进模板会连带重算第 6 项「状态词集合三处一致」。标题类锚点一律行首正则。
const RE_HEAD_COUNTER = /^## 会签/m;
const A8 = ['待会签', '不算认可', '跳过会签'];

const miss8 = [];
if (!RE_HEAD_COUNTER.test(parts.before)) miss8.push('SKILL 正文：缺行首「## 会签」节');
A8.forEach((w) => {
  if (!parts.before.includes(w)) miss8.push('SKILL 正文：缺「' + w + '」');
});
if (!RE_HEAD_COUNTER.test(proto)) miss8.push('PROTOCOL：缺行首「## 会签」节');
A8.forEach((w) => {
  if (!proto.includes(w)) miss8.push('PROTOCOL：缺「' + w + '」');
});
if (miss8.length) {
  console.error('[失败] 第 8 项 会签门禁：');
  miss8.forEach((x) => console.error('   ' + x));
  fail++;
} else {
  console.log('[通过] 第 8 项 会签门禁：SKILL 正文与 PROTOCOL 各有行首「## 会签」节，待会签 / 不算认可 / 跳过会签 齐全（模板不查）');
}
if (fail) {
  console.error('');
  console.error('[需处理] ' + fail + ' 项不一致。以 PROTOCOL.md 的「WAKE 消费纪律」为准，');
  console.error('          同步改 SKILL.md 正文与尾部内嵌模板，再重跑本脚本与 install 脚本。');
  process.exit(2);
}
console.log('WAKE 规格关键段三处一致，模板自包含锚点齐全。');
