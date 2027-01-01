#!/usr/bin/env node
'use strict';
/**
 * 第161条 P0 可复现探针：只做本地临时写、loopback 临时端口 HTTP 探测、只读代码/计划统计。
 * 不访问外网、不调用付费模型、不写业务 feed/试卷/授权数据。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

const ROOT = path.resolve(__dirname, '..');
const EP = require(path.join(ROOT, 'lib', 'examPlatforms'));
const Gate = require(path.join(ROOT, 'lib', 'examReviewGate'));
const Bridge = require(path.join(ROOT, 'lib', 'examV17IngestBridge'));
const Plan = require(path.join(ROOT, 'lib', 'examRunnerPlan'));

function redact(p) {
  return String(p || '').replace(ROOT, '<project-root>').replace(os.homedir(), '<home>');
}
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
function request(port, urlPath, body) {
  return new Promise((resolve) => {
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1', port, path: urlPath, method: payload ? 'POST' : 'GET',
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, remoteAddress: res.socket && res.socket.remoteAddress, bytes: Buffer.concat(chunks).length }));
    });
    req.on('error', (e) => resolve({ error: e.code || e.message }));
    if (payload) req.write(payload);
    req.end();
  });
}
async function probeParserOrder() {
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  const runner = express.Router();
  runner.use(express.json({ limit: '1mb' }));
  runner.post('/echo', (req, res) => res.json({ ok: true, remote: req.socket.remoteAddress, bytes: JSON.stringify(req.body).length }));
  app.use('/api/exam/runner', runner);
  app.use((err, req, res, next) => res.status(err.status || 500).json({ code: err.type || err.code || 'ERROR' }));
  const server = http.createServer(app);
  const port = await listen(server);
  try {
    const small = await request(port, '/api/exam/runner/echo', { ok: true });
    const b2 = 'x'.repeat(2 * 1024 * 1024);
    const r2 = await request(port, '/api/exam/runner/__p0_missing__', JSON.stringify({ x: b2 }));
    const b51 = 'x'.repeat(51 * 1024 * 1024);
    const r51 = await request(port, '/api/exam/runner/__p0_missing__', JSON.stringify({ x: b51 }));
    return {
      framework: `express ${require('express/package.json').version}`,
      echo: small,
      missingRoute2mb: r2,
      overGlobal50mb: r51,
      interpretation: '全局50mb parser先挂载时，子路由1mb不会重新限制；超过全局50mb才由全局parser返回413。',
    };
  } finally {
    await new Promise((r) => server.close(r));
  }
}
async function probeExisting3005() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetch('http://127.0.0.1:3005/api/exam/config', { signal: ctrl.signal });
    clearTimeout(t);
    const json = await res.json();
    return { reachable: true, status: res.status, examMode: json.examMode, reviewPassServerDerived: json.reviewPassServerDerived };
  } catch (e) {
    return { reachable: false, reason: e.name === 'AbortError' ? 'timeout' : (e.code || e.message) };
  }
}
function modeOf(t) {
  return t.answerMode || (t.route && (t.route.answerMode || t.route.mode)) || t.schemaId || 'default';
}
function groupPlan(profile) {
  const p = Plan.planDay({ operatingDate: '2027-01-04', allowAnyDate: true, profile });
  const ai = p.aiTasks;
  const bySlot = new Map();
  const byModeSlot = new Map();
  for (const t of ai) {
    const k1 = [t.operatingDate, t.moduleId, t.slot].join('|');
    const k2 = [t.operatingDate, t.moduleId, modeOf(t), t.slot].join('|');
    bySlot.set(k1, (bySlot.get(k1) || 0) + 1);
    byModeSlot.set(k2, (byModeSlot.get(k2) || 0) + 1);
  }
  const m010 = ai.filter((t) => t.moduleId === 'M010').map((t) => ({ examId: t.examId, slot: t.slot, mode: modeOf(t), platformKey: t.platformKey, targetLane: t.targetLane }));
  return { counts: p.counts, groupsWithoutMode: bySlot.size, groupsWithModeSlot: byModeSlot.size, m010 };
}
function main() {
  const tmpDir = path.join(ROOT, 'tmp', 'r161-p0');
  fs.mkdirSync(tmpDir, { recursive: true });
  const writeFile = path.join(tmpDir, 'write-probe.txt');
  fs.writeFileSync(writeFile, `p0 write ok ${new Date().toISOString()}\n`, 'utf8');
  const write = { ok: fs.existsSync(writeFile), file: redact(writeFile), bytes: fs.statSync(writeFile).size };

  const identity = {
    doubaoKnown: EP.isKnownTaker('doubao_emergency'),
    suffixDoubaoEmergency: EP.suffixFor('doubao_emergency'),
    manualKnown: EP.isKnownTaker('manual_transport'),
    suffixManual: EP.suffixFor('manual_transport'),
  };
  const reviewBaseline = {
    directInternalPass: Gate.deriveReviewPass({ mode: 'direct_internal_review', decision: 'pass', reviewPass: true }),
    v17StylePassWithoutDouble: Gate.deriveReviewPass({ decision: 'pass' }),
    bridgeAttestations: ['webCdp_session', 'fileBridge_envelope', 'fake_fixture'],
    bridgeAcceptsManual: false,
  };
  try {
    // 不真正调用；仅确认当前 attestation 闭集不包含 161 新来源。
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'examV17IngestBridge.js'), 'utf8');
    reviewBaseline.bridgeAcceptsManual = /manual_transport|doubao_emergency_file/.test(src);
  } catch (_) {}
  const dirs = ['exam/manual-transport', 'exam/review-emergency-grants', 'data/feed/exam-candidates'].map((d) => ({ dir: d, exists: fs.existsSync(path.join(ROOT, d)) }));
  return Promise.all([probeParserOrder(), probeExisting3005()]).then(([http, existing]) => ({
    ok: true,
    at: new Date().toISOString(),
    node: process.version,
    scope: 'local-only; target desktop finance skill autonomous answer/write is NOT proven by this script',
    write,
    loopbackHttp: http,
    existing3005: existing,
    identity,
    reviewBaseline,
    plan20270104: { normal: groupPlan('normal'), heaviest: groupPlan('heaviest') },
    dirs,
  }));
}
if (require.main === module) {
  main().then((r) => { console.log(JSON.stringify(r, null, 2)); }).catch((e) => { console.error(JSON.stringify({ ok: false, code: e.code, message: e.message, stack: e.stack }, null, 2)); process.exit(1); });
}
module.exports = { main, modeOf };
