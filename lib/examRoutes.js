/**
 * lib/examRoutes.js — 第 135 条 试卷化 P0：只读接口（挂载于 /api/exam）
 *   GET /api/exam/config            → { outsource: boolean, badge:{done_ext:'外', local:'本', other:'不标'}, asOf }
 *   GET /api/exam/modules           → modules.json（前端徽标组件唯一数据源；前端只读不写）
 *   GET /api/exam/feed/:module/:id  → 已通过的 exam feed（带 expired 标记；展示层据此只读降级）
 *   POST /api/exam/unregistered     → 前端发现未登记可见模块 → 记审计告警（exam/ledger/unregistered.jsonl），不改 state
 * —— 第 137 条 P0.5 新增（全部只读、无写接口）——
 *   GET /api/exam/mistakes?module=M099              → 错题集按模块过滤（module 必须 ^M\d{3}$，非法 400）；不改统计口径
 *   GET /api/exam/feed/:module/lookup?target=&date= → 按 module+targetSlug+collectDate 查当前可展示 feed（多卷绑定 H1）
 * 第 155 条 v17 试卷模式：工作台只做考题仓库；本地生成入口已停用，无外部答案时展示空态，不本地代答。
 */
'use strict';
const express = require('express');
const fs = require('fs');
const L = require('./examLedger');
const F = require('./feedIngest');
const U = require('./examUtil');
const M = require('./examMistakes');
const G = require('./examGate');
const RP = require('./examRulePack');

const { doubleOk } = require('./examReviewGate');

const router = express.Router();

function outsourceOn() { return G.outsourceOn(); }
function takerPlatformOf(f) {
  return (f && (f.takerPlatform || (f.review && f.review.takerPlatform))) || 'deepseek';
}
function nonDoubleFeedView(f, expired) {
  return {
    examId: f.examId, module: f.module, targetSlug: f.targetSlug, collectDate: f.collectDate,
    validUntil: f.validUntil, expired: !!expired, takerPlatform: takerPlatformOf(f),
    reviewMode: f.review ? f.review.reviewMode : null, result: f.review ? f.review.result : null,
    doublePass: false, fields: null,
    notice: expired ? 'TTL 到期：只读降级，不展示字段（过期只读）；状态由后端 reaper 写回' : '未完成双阅核验：不进入展示层',
  };
}

function validYmd(s) {
  const v = String(s == null ? '' : s);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [ys, ms, ds] = v.split('-').map(Number);
  const t = new Date(Date.UTC(ys, ms - 1, ds));
  if (isNaN(t.getTime())) return false;
  return t.getUTCFullYear() === ys && t.getUTCMonth() + 1 === ms && t.getUTCDate() === ds;
}

router.get('/config', (req, res) => {
  const rules = U.loadRules();
  const V = require('./examV17');
  res.json({
    outsource: outsourceOn(), examMode: 'paper_only_v17', badge: { done_ext: '外', local: '本', other: '不标' },
    taskStates: V.TASK_STATES, noLocalFallback: true, panelOrder: V.PANEL_ORDER, reviewPassServerDerived: true,
    asOf: rules.asOf, reviewCycle: rules.reviewCycle,
  });
});

function p2CardReady(doc, moduleId, examId) {
  const rule = RP.getQuestionByModule(moduleId);
  if (!rule || rule.mode !== 'card_ext') return false;
  for (const mid of rule.moduleIds) {
    const mm = doc.modules.find((x) => x.moduleId === mid);
    if (!mm || mm.state !== 'done_ext' || mm.examId !== examId) return false;
  }
  return true;
}

router.get('/modules', (req, res) => {
  try {
    const doc = L.readModules();
    const feed = {};
    if (outsourceOn()) {
      // 第 137 条 P0.5（H1）：M099 仍由 /feed/M099/lookup 按当前股/日查询。
      // 第 141 条 P2：非 M099 的 done_ext feed 仅在未过期且双阅 pass 时下发字段；字段级不在此接口泄露 extRead。
      for (const m of doc.modules) if (m.moduleId !== 'M099' && m.state === 'done_ext' && m.examId) {
        const rule = RP.getQuestionByModule(m.moduleId);
        if (rule && rule.mode === 'field_ext_read') continue;
        const fm = RP.resolveFeedModule(m.moduleId);
        const f = F.readExamFeed(fm, m.examId);
        const base = f ? { examId: f.examId, validUntil: f.validUntil, expired: !!f.expired } : { examId: m.examId, validUntil: null, expired: false };
        if (rule) {
          const gateOk = !f ? false : (!f.expired && doubleOk(f.review) && p2CardReady(doc, m.moduleId, m.examId));
          let own = null;
          if (gateOk) { own = {}; for (const rf of rule.fields || []) if (f.fields && f.fields[rf.name] != null) own[rf.name] = f.fields[rf.name]; }
          feed[m.moduleId] = Object.assign(base, gateOk ? { fields: own } : { fields: null, display: false });
        } else {
          feed[m.moduleId] = f ? { examId: f.examId, validUntil: f.validUntil, expired: !!f.expired, fields: f.fields } : null;
        }
      }
    }
    res.json({ outsource: outsourceOn(), examMode: 'paper_only_v17', _meta: doc._meta, modules: doc.modules, feed });
  } catch (e) { res.status(500).json({ error: 'modules unreadable', message: e.message }); }
});

// 第 137 条 P0.5：M099 错题集只读查询（只读聚合 data/exam/mistakes.jsonl；口径由 lib/examMistakes.js 定义，不在本路由改写）
router.get('/mistakes', (req, res) => {
  try {
    const raw = req.query.module;
    const module = raw == null ? '' : String(raw);
    if (!/^M\d{3}$/.test(module)) return res.status(400).json({ error: 'bad module', hint: 'module 须匹配 ^M\\d{3}$，如 M099' });
    const agg = M.readMistakes(new Date());
    const list = agg.list.filter((m) => m.module === module).sort((a, b) => (a.lastTs < b.lastTs ? 1 : -1));
    const freq = agg.freq.filter((x) => x.module === module).sort((a, b) => b.last30d - a.last30d || b.total - a.total);
    const highFreq = agg.highFreq.filter((x) => x.module === module);
    res.json({
      ok: true, module, readonly: true, count: list.length, list, freq, highFreq,
      caliber: {
        last30d: '近 30 天=最近 30 天内不同错题 key 数',
        percent: '20% 为全量 key 占比；高频错题=近 30 天不同错题 key 数 ≥3，或该字段此类全量 key 占该字段全量 key 比例 ≥20%',
        source: 'lib/examMistakes.js（口径未改）',
      },
    });
  } catch (e) { res.status(500).json({ error: 'mistakes unreadable', message: e.message }); }
});

// 第 137 条 P0.5：多卷绑定查询（必须先于 /feed/:module/:examId 定义，否则 "lookup" 会被当成 examId）
router.get('/feed/:module/lookup', (req, res) => {
  try {
    const module = String(req.params.module || '');
    const target = String(req.query.target || '');
    const date = String(req.query.date || '');
    if (!/^M\d{3}$/.test(module)) return res.status(400).json({ ok: false, error: 'BAD_PARAM' });
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(target) || /^\.+$/.test(target) || target.includes('..')) return res.status(400).json({ ok: false, error: 'BAD_PARAM' });
    if (!validYmd(date)) return res.status(400).json({ ok: false, error: 'BAD_PARAM' });
    const rule = RP.getQuestionByModule(module);
    if (rule) {
      if (!RP.validateTarget(rule.targetKind, target)) return res.status(400).json({ ok: false, error: 'BAD_PARAM' });
      const fm = RP.resolveFeedModule(module);
      if (!outsourceOn()) {
        return res.json({ ok: true, module, target, date, approved: false, expired: false, display: false, reason: 'outsource_off', examId: null, validUntil: null, extRead: null, feed: null });
      }
      if (rule.mode === 'field_ext_read') {
        const m = L.getModuleState(module);
        const rec = m && m.fieldApprovals && m.fieldApprovals.extRead;
        const f = F.selectExamFeed(module, target, date, new Date());
        const approved = !!(rec && rec.status === 'approved' && f && rec.examId === f.examId);
        const expired = !!(rec && (rec.status === 'expired' || (f && f.expired)));
        const fieldsOk = !!f && Object.keys(f.fields || {}).length === 1 && typeof (f.fields || {}).extRead === 'string';
        const display = !!(outsourceOn() && approved && f && !f.expired && String(f.targetSlug) === target && String(f.collectDate) === date
          && doubleOk(f.review) && fieldsOk);
        return res.json({
          ok: true, module, target, date, approved, expired, display,
          examId: rec ? rec.examId : (f ? f.examId : null), validUntil: rec ? rec.validUntil : (f ? f.validUntil : null),
          extRead: display ? f.fields.extRead : null,
        });
      }
      // 三卡同题展示门禁：所有卡都 done_ext 且 examId 一致
      const doc = L.readModules();
      const p2Ready = p2CardReady(doc, module, (F.selectExamFeed(fm, target, date, new Date()) || {}).examId);
      const f = F.selectExamFeed(fm, target, date, new Date());
      if (!f) return res.status(404).json({ ok: false, error: 'no feed', module, target, date, availableDates: F.listExamFeedDates(fm, target) });
      if (f.expired) return res.json({ ok: true, expired: true, display: false, feed: nonDoubleFeedView(f, true) });
      if (!p2Ready || !doubleOk(f.review)) return res.json({ ok: true, expired: false, display: false, reason: !doubleOk(f.review) ? 'review_not_double_pass' : 'card_group_not_ready', feed: nonDoubleFeedView(f, false) });
      return res.json({ ok: true, expired: false, display: true, feed: f });
    }
    const f = F.selectExamFeed(module, target, date, new Date());
    if (!f) return res.status(404).json({ ok: false, error: 'no feed', module, target, date, availableDates: F.listExamFeedDates(module, target) });
    if (f.expired) return res.json({ ok: true, expired: true, feed: nonDoubleFeedView(f, true) });
    if (!doubleOk(f.review)) return res.json({ ok: true, expired: false, display: false, reason: 'review_not_double_pass', feed: nonDoubleFeedView(f, false) });
    res.json({ ok: true, expired: false, feed: f });
  } catch (e) { res.status(500).json({ error: 'feed lookup failed', message: e.message }); }
});

router.get('/feed/:module/:examId', (req, res) => {
  try {
    const module = String(req.params.module || '');
    const rawParam = String(req.params.examId || '');
    const qTaker = String(req.query.takerPlatform == null ? '' : req.query.takerPlatform);
    if (!/^M\d{3}$/.test(module) || !/^[A-Za-z0-9._-]{8,120}$/.test(rawParam) || rawParam.includes('..')) return res.status(400).json({ ok: false, error: 'BAD_PARAM' });
    if (qTaker && !['deepseek', 'qwen'].includes(qTaker)) return res.status(400).json({ ok: false, error: 'BAD_PARAM' });
    let feedId = rawParam; let canonical = rawParam;
    if (rawParam.endsWith('-qwen')) {
      if (qTaker === 'deepseek') return res.status(400).json({ ok: false, error: 'BAD_PARAM' });
      canonical = rawParam.slice(0, -5);
    } else if (qTaker === 'qwen') {
      feedId = rawParam + '-qwen';
    }
    if (!/^[A-Za-z0-9._-]{8,120}$/.test(canonical)) return res.status(400).json({ ok: false, error: 'BAD_PARAM' });
    const f = F.readExamFeed(module, feedId);
    if (!f || f.examId !== canonical) return res.status(404).json({ ok: false, error: 'FEED_NOT_FOUND' });
    if (f.expired) return res.json({ ok: true, expired: true, display: false, feed: nonDoubleFeedView(f, true) });
    if (!doubleOk(f.review)) return res.json({ ok: true, expired: false, display: false, reason: 'review_not_double_pass', feed: nonDoubleFeedView(f, false) });
    res.json({ ok: true, expired: false, display: true, feed: f });
  } catch (e) { res.status(500).json({ error: 'feed unreadable', message: e.message }); }
});

router.post('/unregistered', (req, res) => {
  const b = req.body || {};
  if (!b || typeof b.selector !== 'string' || !b.selector || b.selector.length > 200) return res.status(400).json({ error: 'need selector' });
  L.appendAudit('unregistered', { selector: b.selector.slice(0, 200), text: String(b.text || '').slice(0, 120), page: String(b.page || '').slice(0, 60), ua: String(req.get('user-agent') || '').slice(0, 120) });
  res.json({ ok: true, policy: '默认不标并告警' });
});

module.exports = router;
module.exports.outsourceOn = outsourceOn;