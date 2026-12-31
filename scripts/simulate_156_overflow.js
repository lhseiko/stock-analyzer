#!/usr/bin/env node
'use strict';
/** 第156条 WB接溢出：确定性事件模拟（零模型、零网络、可重复）
 * 用法: node scripts/simulate_156_overflow.js --out outbox/evidence/156-event-simulation.json
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const V = require(path.join(ROOT, 'lib', 'examV17'));

function main() {
  const args = process.argv.slice(2);
  const i = args.indexOf('--out');
  const outRel = i >= 0 && args[i + 1] ? args[i + 1] : 'outbox/evidence/156-event-simulation.json';
  const outAbs = path.isAbsolute(outRel) ? outRel : path.join(ROOT, outRel);
  const data = V.simulate156Overflow(V.computeBaselines());
  data.generatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  fs.writeFileSync(outAbs, JSON.stringify(data, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ ok: true, out: outAbs, schema: data.schema, modelCalls: 0, k4: data.k4.scenarios.length, k3: data.k3.scenarios.length }));
}
if (require.main === module) main();
module.exports = { main };