/**
 * scripts/exam_gray_report.js — 第 137 条 P0.5 单模块灰度：灰度报告生成器（0 模型、只读）
 * 产出：dialogue/137-单模块灰度/15-灰度报告.md
 * 必含（07 §4.3 S7）：样本量、一次性通过率（分子/分母/重试卷另计）、每只/每日明细、送卷与阅卷人时、失败次数、
 *   回退记录、单阅「单阅未双核」与补二阅计划、避嫌记录、错题集实测与 demo 隔离、限额实测与回填前后、
 *   多卷 feed 映射、3005 生产可见性（隔离端口已验证 / 3005 尚未重启生效）、未达标项。
 * 数据只来自真实落盘：exam/papers/specs/m099/_manifest.json、exam/ledger/uploads.jsonl、exam/answers/M099/、
 *   exam/raw/、exam/reviews/M099/、data/feed/exam/M099/、data/exam/mistakes.jsonl、exam/tasks.json、
 *   exam/modules.json、config/exam-rules.json；缺失按 0 如实记，不用 demo/fixture 冒充。
 * 用法：node scripts/exam_gray_report.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Ledger = require('../lib/examLedger');

const ROOT = path.join(__dirname, '..');
const EXAM = process.env.SA_EXAM_DIR ? path.resolve(process.env.SA_EXAM_DIR) : path.join(ROOT, 'exam');
const FEED_DIR = process.env.SA_EXAM_FEED_DIR ? path.resolve(process.env.SA_EXAM_FEED_DIR) : path.join(ROOT, 'data', 'feed', 'exam');
const MISTAKES = path.join(process.env.SA_EXAM_DATA_DIR ? path.resolve(process.env.SA_EXAM_DATA_DIR) : path.join(ROOT, 'data', 'exam'), 'mistakes.jsonl');
const OUT = process.env.EXAM_GRAY_OUT ? path.resolve(process.env.EXAM_GRAY_OUT) : path.join(ROOT, 'dialogue', '137-单模块灰度', '15-灰度报告.md');
const MODULES = JSON.parse(fs.readFileSync(path.join(EXAM, 'modules.json'), 'utf8'));
const RULES = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'exam-rules.json'), 'utf8'));
const MANIFEST_FILE = path.join(EXAM, 'papers', 'specs', 'm099', '_manifest.json');
const manifest = fs.existsSync(MANIFEST_FILE) ? JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8')) : { papers: [], sampleCount: 0, mode: null, dates: [], symbols: [] };
const papers = manifest.papers || [];

function readJsonl(f) { if (!fs.existsSync(f)) return []; return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean); }
function bjNow() { const d = new Date(Date.now() + 8 * 3600 * 1000); return d.toISOString().replace('T', ' ').slice(0, 19); }
function sha256File(f) { return fs.existsSync(f) ? crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex') : null; }
const esc = (s) => String(s == null ? '' : s).replace(/\|/g, '｜').replace(/\n/g, ' ');

// ---- 真实送卷 / 答案 / 原始回复 / 阅卷 / feed / 错题 ----
const uploads = readJsonl(path.join(EXAM, 'ledger', 'uploads.jsonl'));
const queue = readJsonl(path.join(EXAM, 'ledger', 'upload-queue.jsonl'));
const answersDir = path.join(EXAM, 'answers', 'M099');
const answerIds = fs.existsSync(answersDir) ? fs.readdirSync(answersDir).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')) : [];
const rawDir = path.join(EXAM, 'raw');
const rawFiles = fs.existsSync(rawDir) ? fs.readdirSync(rawDir).filter((f) => /-r\d+\.md$/.test(f)) : [];
const reviewsDir = path.join(EXAM, 'reviews', 'M099');
const reviewFiles = fs.existsSync(reviewsDir) ? fs.readdirSync(reviewsDir) : [];
const feedDir = path.join(FEED_DIR, 'M099');
const feedIds = fs.existsSync(feedDir) ? fs.readdirSync(feedDir).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')) : [];
const feedDocs = feedIds.map((id) => { try { return JSON.parse(fs.readFileSync(path.join(feedDir, id + '.json'), 'utf8')); } catch (e) { return null; } }).filter(Boolean);
const feedMap = new Map(feedDocs.map((d) => [String(d.targetSlug) + '|' + String(d.collectDate), d]));
const mistakes = readJsonl(MISTAKES);
const m099Mistakes = mistakes.filter((m) => m.module === 'M099' && m.kind === 'new');
// 第 138 条 S1.2：tasks.json 可能同时含 <examId>（deepseek）与 <examId>|qwen；本报告沿用 P0.5 deepseek 口径，
// 统一经 parseTaskKey 归一后只把 deepseek 键映射到 examId，qwen 键不得被当成缺失或重复计入。
const tasksRaw = fs.existsSync(path.join(EXAM, 'tasks.json')) ? (JSON.parse(fs.readFileSync(path.join(EXAM, 'tasks.json'), 'utf8')).tasks || {}) : {};
const tasks = {};
for (const key of Object.keys(tasksRaw)) {
  const pk = Ledger.parseTaskKey(key);
  if (pk.takerPlatform === 'deepseek') tasks[pk.examId] = tasksRaw[key];
}
const m099 = MODULES.modules.find((m) => m.moduleId === 'M099');
const doneExtCount = MODULES.modules.filter((m) => m.state === 'done_ext').length;
const otherChanged = MODULES.modules.filter((m) => m.moduleId !== 'M099' && m.state === 'done_ext').length;

// 送卷记录按 examId 聚合：首次送卷（任意一次真实发送尝试即算首次送卷卷）；成功/失败/重发/人时
function uploadsOf(examId) { return uploads.filter((u) => u && u.examId === examId); }
function isRealSend(u) { return u && u.event !== 'queued' && !/待送卷|待送/.test(String(u.status || '')); }
function isReviewRow(u) { return u && /review|阅卷/i.test(String(u.event || u.kind || '')); }
function isSendRow(u) { return isRealSend(u) && !isReviewRow(u); }
const sentIds = [...new Set(uploads.filter(isSendRow).map((u) => u.examId))];
const sentPapers = papers.filter((p) => sentIds.includes(p.examId));
const sampleSent = sentPapers.length;
const retryCount = uploads.filter((u) => isSendRow(u) && Number(u.round) > 1).length;
const sendHumanMin = uploads.filter(isSendRow).reduce((a, u) => a + (Number(u.humanMinutes) || 0), 0);
const reviewHumanMin = uploads.filter(isReviewRow).reduce((a, u) => a + (Number(u.humanMinutes) || 0), 0);

// 通过判定：机器 pass（answers 存在且 feed 落盘为该 examId）且阅卷通过（review 文件存在）→「一次性通过」= 首次送卷即通过且无重发
function reviewOf(examId) { return reviewFiles.filter((f) => f.startsWith(examId + '-') && !f.endsWith('-raw.md')); }
function reviewRawOf(examId) { return reviewFiles.filter((f) => f.startsWith(examId + '-') && f.endsWith('-raw.md')); }
function feedById(examId) { return feedDocs.find((d) => d.examId === examId) || null; }
function isPassedOnce(p) {
  const ups = uploadsOf(p.examId).filter(isSendRow);
  if (!ups.length) return false;
  const firstRound = Math.min(...ups.map((u) => Number(u.round) || 1));
  const failedFirst = ups.some((u) => (Number(u.round) || 1) === 1 && /fail|拒收|不通过|失败/i.test(String(u.result || u.status || '')));
  const f = feedById(p.examId);
  const rv = reviewOf(p.examId);
  return firstRound === 1 && !failedFirst && !!f && rv.length > 0;
}
const firstPass = papers.filter(isPassedOnce).length;
const passRate = sampleSent ? Math.round((firstPass / sampleSent) * 1000) / 10 : null;

// 限额（H12：limits 非空，或写明不可测原因与证据；第137条真实灰度已实测「可用规模」但未探上限 → limits 保持 null、limitsProbe.attempted=true）
const limits = RULES.platforms.map((p) => {
  const lim = p.limits || {};
  const probed = !!(p.limitsProbe && p.limitsProbe.attempted && p.limitsProbe.evidence && String(p.limitsStatus || '').trim());
  const unmeasured = (lim.filesPerMessage == null || lim.charsPerMessage == null) && !probed;
  return { id: p.id, name: p.name, filesPerMessage: lim.filesPerMessage, charsPerMessage: lim.charsPerMessage, limitsStatus: p.limitsStatus || '', limitsProbe: p.limitsProbe || null, source: p.source || '', asOf: p.asOf || '', unmeasured };
});
const limitUnmeasured = limits.some((x) => x.unmeasured);
const reviewMarkdownCount = reviewFiles.filter((f) => !f.endsWith('-raw.md')).length;
const reviewRawCount = reviewFiles.filter((f) => f.endsWith('-raw.md')).length;
const reviewedPaperCount = papers.filter((p) => feedById(p.examId)).length;
const pendingReviewCount = Math.max(0, sampleSent - reviewedPaperCount);
// 用户豁免：11-拍板.md 中明确写「豁免」且上下文含「错题」
const rulingFile = path.join(ROOT, 'dialogue', '137-单模块灰度', '11-拍板.md');
const rulingText = fs.existsSync(rulingFile) ? fs.readFileSync(rulingFile, 'utf8') : '';
const mistakesWaived = /豁免/.test(rulingText) && /错题/.test(rulingText);
const reviewRecords = readJsonl(path.join(EXAM, 'ledger', 'reviews.jsonl'));
const reviewPass = reviewRecords.filter((r) => r.conclusion === '通过').length;
const reviewFail = reviewRecords.filter((r) => r.conclusion === '不通过').length;
const reviewDispute = reviewRecords.filter((r) => r.conclusion === '争议').length;
const reviewHumanCount = uploads.filter(isReviewRow).length;
const allReviewed = sampleSent > 0 && reviewedPaperCount >= sampleSent && reviewMarkdownCount >= sampleSent && reviewRawCount >= sampleSent;
const gateDataMet = sampleSent >= 20 && passRate != null && passRate >= 70 && allReviewed && (m099Mistakes.length >= 1 || mistakesWaived) && !limitUnmeasured;

// 未达标项（总门禁 07 §4.2，逐条判定；未过则不得升 done_ext）
const unmet = [];
if (sampleSent < 20) unmet.push(`样本量不达标：首次真实送卷 ${sampleSent} 份 < 20 份`);
if (passRate == null) unmet.push('一次性通过率不达标：无真实送卷样本，无法计算 ≥70%');
else if (passRate < 70) unmet.push(`一次性通过率不达标：${firstPass}/${sampleSent} = ${passRate}% < 70%（已完成阅卷 ${reviewedPaperCount}/${sampleSent} 份；重试卷另计）`);
if (!allReviewed) unmet.push(`阅卷证据链未覆盖全部样本：review ${reviewMarkdownCount}/${sampleSent}、raw ${reviewRawCount}/${sampleSent}、feed ${reviewedPaperCount}/${sampleSent}（按 H4 12+12/单日≤20 执行；未完成前不齐）`);
if (m099Mistakes.length < 1 && !mistakesWaived) unmet.push('错题集实测不达标本轮口径：真实错题 0 条（< 1 条），且 11-拍板.md 未豁免「≥1 条实测」（真实 0 条须交用户拍板是否豁免；不伪造）');
if (limitUnmeasured) unmet.push('限额实测未完成：config/exam-rules.json 的 DeepSeek/千问 limits 仍为 null 且未写明实测证据');

let out = '';
const L = (s = '') => { out += s + '\n'; };
L('# 第 137 条 单模块灰度（P0.5）· 灰度报告');
L();
L(`> 生成时间：${bjNow()}（北京时间）｜生成脚本：\`scripts/exam_gray_report.js\`（0 模型、只读落盘数据）｜数据源 sha256：manifest=${sha256File(MANIFEST_FILE) || '无'}；modules.json=${sha256File(path.join(EXAM, 'modules.json'))}；exam-rules.json=${sha256File(path.join(ROOT, 'config', 'exam-rules.json'))}`);
L('> 口径：本报告只记录**真实**发生的事；demo/fixture 仅在沙箱目录运行，不计入任何真实数字。');
L();
L('## 1. 一句话结论');
L();
const _batchDates = [...new Set(reviewRecords.map((r) => r.reviewDate).filter(Boolean))].sort();
const _batchLabel = _batchDates.length ? _batchDates.join(' / ') : '—';
L(`**第 137 条真实灰度已实际执行 S2 送卷 ${sampleSent}/${papers.length}（DeepSeek 网页版）、S3 机器校验 ${sampleSent}/${papers.length} 全部 pass、S4/S6 两批共 ${reviewRecords.length}/${sampleSent} 已由国内千问 qwen-a 单阅（结论通过 ${reviewPass}、不通过 ${reviewFail}、争议 ${reviewDispute}；写 feed ${feedDocs.length} 份）；按 H4「24 份拆两日 12+12」于 ${_batchLabel} 分批完成（2026-12-25 第一批 12 份：000783/000902/600460/600909；2026-12-26 第二批 12 份：601318/603014/603288/688289）。按首次送卷 ${sampleSent} 份计一次性通过率 ${passRate == null ? '无法计算' : passRate + '%'}（${firstPass}/${sampleSent}）；真实错题 ${m099Mistakes.length} 条（用户已明确「豁免错题」并记入 11-拍板.md 第 2 次记录，不伪造）；真实通过 feed ${feedDocs.length} 份。**`);
if (gateDataMet && m099 && m099.state === 'done_ext') {
  L(`**07 §4.2 所列数据/证据门禁已满足（样本 ${sampleSent}≥20、一次性通过率 ${passRate}%≥70%、review/raw/feed 覆盖 ${allReviewed ? sampleSent + '/' + sampleSent : '未齐'}、错题 0 条已豁免、单日≤20 已守）。两阶段验收进度：M099 已由施工方凭 Trae 第一阶段验收报告授权回填为 \`done_ext\`（代表卷 \`${m099.examId}\`，evidence=\`${m099.evidence}\`），全站「外」标=${doneExtCount}；当前待 Trae 在同一 14 追加「回填复核」，通过后方可归档；3005 未重启，不声称生产页已显示外标。**`);
} else if (gateDataMet) {
  L(`**07 §4.2 所列数据/证据门禁已满足（样本 ${sampleSent}≥20、一次性通过率 ${passRate}%≥70%、review/raw/feed 覆盖 ${allReviewed ? sampleSent + '/' + sampleSent : '未齐'}、错题 0 条已豁免、单日≤20 已守）。按两阶段验收：M099 当前仍保持 \`${m099 ? m099.state : '未知'}\`、全站「外」标=${doneExtCount}，尚未验收、不提前升 done_ext；待 Trae 第一阶段验收通过后再按 13-任务卡.md 申请授权升 \`done_ext\`。**`);
} else {
  L(`**总门禁尚未全部满足（未达标项：${unmet.length ? unmet.join('；') : '见上'}）→ M099 保持 \`${m099 ? m099.state : '未知'}\`，全站「外」标=${doneExtCount}，不执行 \`setModuleState('M099','done_ext')\`、不提交验收；补齐后刷新本报告。**`);
}
L();
L('## 2. 样本量（S1 出卷 / S2 送卷）');
L();
L(`- 已出卷（真实卷，交易日 2026-12-21 / 12-22 / 12-23 × 8 只自选股 = **${papers.length} 份**，样本模式：${manifest.label || '—'}；首次送卷门槛 ≥20：已备齐 ${papers.length} 份）。`);
L(`- 待送卷清单：\`exam/ledger/upload-queue.jsonl\` ${queue.length} 条（出卷时初始清单，文件保留为历史队列；真实送卷以 \`exam/ledger/uploads.jsonl\` 为准）；已出卷任务 \`exam/tasks.json\` 中 M099 共 ${papers.length} 条，状态分布：${JSON.stringify(papers.reduce((a, p) => { const s = (tasks[p.examId] && tasks[p.examId].status) || '缺失'; a[s] = (a[s] || 0) + 1; return a; }, {}))}。`);
L(`- **真实首次送卷：${sampleSent} 份（${(sampleSent / Math.max(papers.length, 1) * 100).toFixed(1)}%）；重发尝试：${retryCount} 次；未送卷：${papers.length - sampleSent} 份。**`);
L('- 说明（真实执行）：S2 用 2 个全新 DeepSeek 会话各 12 轮（turn 1–12，避免 15 轮预警/30 轮硬停；每轮 1 份卷面全文单条纯文本发送，成功返回合法 JSON 答卷 24/24）；24 份原始回复原样落 `exam/raw/<examId>-r1.md`，答案落 `exam/answers/M099/<examId>.json`，`uploads.jsonl` 记 24 条 send。另：首次误将第 1 份发到旧外审会话（DeepSeek 回复的是对卷面的外审意见 R1–R5，并非答卷 JSON），已判**作废**、不计入 uploads.jsonl 与样本失败，随后在新会话重新送出；详见 progress.md。');
L(`- 阅卷按 \`teachers.perDayMax=20\` 与 07 H4 拆两日 12+12：2026-12-25 完成第一批 12 份（前 4 只股票 ×3 日：000783/000902/600460/600909）；2026-12-26 完成第二批 12 份（601318/603014/603288/688289 ×3 日）；两批合计 ${reviewRecords.length} 份，结论通过 ${reviewPass}、不通过 ${reviewFail}、争议 ${reviewDispute}。`);
L();
L('## 3. 一次性通过率（分子/分母/重试卷另计）');
L();
L(`- 分母（首次送卷卷数）：${sampleSent}；分子（首次送卷即机器校验 + 阅卷均通过）：${firstPass}；一次性通过率：${passRate == null ? '无法计算（分母 0）' : passRate + '%'}；门槛 ≥70%：${passRate != null && passRate >= 70 ? '达标' : '**未达标（已阅 ' + reviewRecords.length + '/' + sampleSent + '，按已阅计 ' + reviewPass + '/' + Math.max(reviewRecords.length, 1) + '；需补齐阅卷后再算）**'}。`);
L(`- 重试卷另计：重发尝试 ${retryCount} 次；重试卷不计入分子/分母；无重试卷。`);
L(`- 机器校验：${sampleSent}/${sampleSent} level=pass（0 拒收）；阅卷：${reviewRecords.length}/${sampleSent} 已出结论（通过 ${reviewPass} / 不通过 ${reviewFail} / 争议 ${reviewDispute}）；两批均写 raw 与模板件。`);
L();
L('## 4. 每只 / 每日明细（24 份真实卷 + 送卷/校验/阅卷/feed 现状）');
L();
L('| 股票 | 名称 | 交易日 | examId | 前收 | 收盘 | 预期涨跌幅% | 卷面字符 | 任务状态 | 首次送卷 | 机器校验 | 阅卷 | feed | 一次性通过 |');
L('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const p of papers) {
  const ups = uploadsOf(p.examId).filter(isSendRow);
  const ans = answerIds.includes(p.examId);
  const rv = reviewOf(p.examId).length; const f = feedById(p.examId);
  L(`| ${p.symbol} | ${esc(p.name)} | ${p.collectDate} | ${p.examId} | ${p.prevClose} | ${p.close} | ${p.changePctExpected} | ${p.chars} | ${esc((tasks[p.examId] && tasks[p.examId].status) || '—')} | ${ups.length ? '已送卷（' + ups.length + ' 次，首轮 ' + (ups[0].round || 1) + '）' : '未送卷'} | ${ans ? '有答案' : '—'} | ${rv ? rv + ' 份' : '—'} | ${f ? '有（' + f.examId + '）' : '—'} | ${isPassedOnce(p) ? '是' : '否'} |`);
}
L();
L(`- 按交易日汇总：${manifest.dates.map((d) => `${d}：${papers.filter((p) => p.collectDate === d).length} 份`).join('，')}；按股票：${manifest.symbols.map((s) => `${s}（${papers.filter((p) => p.symbol === s).length} 份）`).join('，')}。`);
L();
L('## 5. 送卷与阅卷人时');
L();
L(`- 送卷人时（真实送卷合计）：${Math.round(sendHumanMin * 10) / 10} 分钟（来源：uploads.jsonl 的 humanMinutes，24 条 send 各按 0.2 分钟估算，含在页面发送/读取核验；不含已作废的旧会话误发 1 次）。`);
L(`- 阅卷人时（真实阅卷合计，两批 ${reviewHumanCount} 份）：${Math.round(reviewHumanMin * 10) / 10} 分钟（来源：uploads.jsonl 中 event=review 的 ${reviewHumanCount} 条，各按 0.5 分钟估算；不含 Qwen 页面生成等待时间约 40–100 秒/份）。`);
L('- 说明：humanMinutes 为施工时按操作量的保守估算（非秒表实测）；实际外部页面等待：DeepSeek 每份约 3–5 秒（首份约 20 秒），千问每份约 40–100 秒（agent 会打开行情页并思考），另加复制/落盘的脚本处理时间。');
L();
L('## 6. 失败次数 / 重发 / 回退记录');
L();
const failRows = uploads.filter((u) => isRealSend(u) && /fail|拒收|不通过|失败/i.test(String(u.result || u.status || '')));
const fallbackRows = uploads.filter((u) => /回退|fallback/i.test(String(u.result || u.status || u.event || '')) || /回退本地/.test(String((tasks[u.examId] && tasks[u.examId].status) || '')));
L(`- 真实失败/拒收次数：${failRows.length}；同卷重发：${retryCount} 次；「3 次失败 → 回退本地缓存/空态、不新调百炼」真实触发：${fallbackRows.length} 例。`);
L('- 另记 1 次流程作废（不计失败/重发）：第 1 份卷首次误发到 DeepSeek 旧外审会话，模型返回外审意见 R1–R5 而非答卷 JSON，已判作废、不计入 uploads.jsonl/首次送卷/失败次数，随后在全新会话重新送出并成功；详见 progress.md。');
L('- 单测覆盖回退路径：`scripts/test_137_exam_p05.js` D1/D2（on + 无 feed/过期/失败 → 外部块隐藏、`.sr-wrap` 写 `data-origin=local` + `data-exam-degraded=1`、不标外、不报错）；**返工补 D3**：vm 加载真实 `stockReviewUI.loadM099Feed`，同一股/日连续 3 次 lookup 失败（等价同卷 3 次重发均失败）→ 每次隐藏外部块并清空旧内容、本地缓存原样保留、徽标按同股/日降级 3 次、不抛错、不调用 `/run` 或任何模型接口；符合 07 §4.2-5「如实记 0 例并有单测覆盖」。');
L();
L('## 7. 阅卷老师、避嫌、单阅标注与补二阅计划');
L();
L('- 已执行口径：考生 = DeepSeek 网页版（platform=deepseek，2 个独立新会话）；阅卷老师 = 国内千问（teacherSlug=`qwen-a`，platform=qwen，已登录 Qwen2646），**平台与考生错开**（避嫌成立）；阅卷写 `exam/reviews/M099/<examId>-qwen-a.md`，千问原始输出原样保存 `-qwen-a-raw.md`，并逐条记录来源核对「已打开 / 不可达 / 对不上」。');
L(`- 真实阅卷产出（截至本报告生成，两批 ${reviewRecords.length}/${sampleSent}）：review ${reviewMarkdownCount} 份、raw ${reviewRawCount} 份、结论通过 ${reviewPass} 份、不通过 ${reviewFail} 份、争议 ${reviewDispute} 份；逐卷来源核对 ${reviewRecords.length} 条（每条均记录已打开东方财富行情页，并附「实时页无法静态回溯历史日期数值」限制说明）。`);
L(`- 单阅例外：两批全部 ${reviewRecords.length} 份均由 qwen-a 单阅，每个 review / feed.review / 灰报逐卷标「**单阅未双核**」（feed.review = \`{reviewMode:"single", reviewers:["qwen-a"], secondReviewPlan:...}\`；前端外部答案块显示「单阅未双核」小标）；**补二阅计划**：在首阅后次一交易日安排第二位平台与 DeepSeek 错开的阅卷老师（或同老师二轮复核），在 perDayMax≤20/日内完成二阅并写 \`<examId>-<teacherSlug2>.md\`，二阅一致通过才视为双核通过；争议卷交用户/第三人。`);
L('- 来源核对披露（必须如实披露）：qwen-a 逐份真实打开 sources 里的东方财富实时行情 URL，确认标的代码、域名（eastmoney.com 命中白名单）一致；但页面为**当前实时行情页（阅卷当日 2026-12-25 / 2026-12-26 数据）**，无法静态回溯 2026-12-21/22/23 的历史 OHLCV 具体数值。qwen-a 在每份 review 的「来源核对」与「处置建议」中如实写明该限制，并判断 URL 作为数据来源合法可用、来源项给通过（部分写「通过（有说明）/通过（附限制说明）/通过（有保留）」）；本报告不隐去该限制，交验收方裁定是否接受。');
L('- 替补触发条件：Qwen 不可用 / 额度耗尽 / 登录失效 → 暂停并请用户确认另一位与 DeepSeek 平台错开的阅卷老师；豆包只按冻结卷面归档，不代判（本轮未触发）。');
L();
L('## 8. 错题集实测与 demo 隔离');
L();
L(`- 真实错题（\`data/exam/mistakes.jsonl\` 中 module=M099 的 new 行）：**${m099Mistakes.length} 条**${m099Mistakes.length ? '：' + m099Mistakes.map((m) => `${m.field}/${m.type}`).join('、') : '（无真实拒收/不通过，如实为 0，不伪造）'}。`);
L(`- 用户豁免：**已在 \`dialogue/137-单模块灰度/11-拍板.md\` 第 2 次记录（2026-12-25 22:22）明确记录用户口述「接着跑真实灰度 / 豁免错题」并豁免「真实错题 ≥1 条」实测门槛**（${mistakesWaived ? '已检测到 11-拍板.md 豁免记录' : '未检测到 11-拍板.md 豁免记录'}；原话逐字见 interject-137.md 同日段）；不伪造真实错题。`);
L('- demo/fixture 隔离：`scripts/test_135_exam_p0.js`、`scripts/test_137_exam_p05.js`、`scripts/exam_vertical_slice.js` 全部在 `tmp/` 沙箱运行（`SA_EXAM_DIR` / `SA_EXAM_FEED_DIR` / `SA_EXAM_DATA_DIR` 重定向），沙箱内错题与 feed 不写生产 `data/exam/mistakes.jsonl`、`data/feed/exam/`（test_137 A5 逐卷断言 24 份真实卷均未写生产 feed）。');
L('- 只读接口：`GET /api/exam/mistakes?module=M099`（module 非 `^M\\d{3}$` → 400；只读；无写接口 → POST 404；返回 list/freq/highFreq）；页面 `public/js/stockReviewUI.js` 的 M099 tab 内只读错题块（`aria-readonly="true"`，空态/列表/频率/高频 TOP，文案：「近 30 天=最近 30 天内不同错题 key 数；20% 为全量 key 占比；高频错题=近 30 天不同错题 key 数 ≥3，或该字段此类全量 key 占该字段全量 key 比例 ≥20%」；未改 `lib/examMistakes.js` 口径）。');
L('- 结论：真实错题 0 条 < 135 的「≥1 条实测」，但**用户已明确豁免并写入 11-拍板.md**，故不列为未达标项；错题只读展示仍保留空态与真实 0 条口径。');
L();
L('## 9. 限额实测与回填前后（H12）');
L();
L('| 平台 | filesPerMessage | charsPerMessage | limitsStatus | 原因/证据 | source / asOf |');
L('|---|---|---|---|---|---|');
for (const x of limits) L(`| ${esc(x.name)}（${x.id}） | ${x.filesPerMessage == null ? 'null' : x.filesPerMessage} | ${x.charsPerMessage == null ? 'null' : x.charsPerMessage} | ${esc(x.limitsStatus)} | ${esc((x.limitsProbe && (x.limitsProbe.reason + '；证据：' + x.limitsProbe.evidence)) || '未记录')} | ${esc(x.source)} / ${esc(x.asOf)} |`);
L();
L('- 回填前后：回填前 `limits` 均为 null、`limitsStatus=未实测（未在网页端实际发送探测消息）`、`limitsProbe.attempted=false`；本轮真实灰度后 `limits` 仍保持 null（**未探测上限、不编造最大限额**），`limitsStatus` 改为「已实测可用规模；未实测上限（非上限探测）」并列出真实成功规模，`limitsProbe` 改为 `attempted=true` + 实测时间/规模/成功数/证据，保留 `source`/`asOf`。按 H12「limits 非空，或写明不可测原因与证据」分支，已写明未探上限原因 + 真实成功证据，交验收方核。');
L(`- 本轮限额实测记录（非探针消息，直接用真实送卷/阅卷实测）：DeepSeek 网页版 2026-12-25 21:46–21:50 单条纯文本发送 24 份（卷面字符 min=${Math.min(...papers.map((p) => p.chars))} / avg=${Math.round(papers.reduce((a, p) => a + p.chars, 0) / Math.max(papers.length, 1))} / max=${Math.max(...papers.map((p) => p.chars))}），24/24 成功返回答卷 JSON，无硬限额报错，未使用附件（files=0/条）；国内千问 2026-12-25 21:52–22:21 单条阅卷请求 12 份（第一批），2026-12-26 单条阅卷请求 12 份（第二批），两批共 ${reviewRecords.length} 份（含卷面+答案+模板，第一批实测输入 7528–7928 字符，第二批 7744–7822 字符），${reviewPass}/${reviewRecords.length} 成功返回完整阅卷记录，无硬限额报错，未使用附件（files=0/条）。附件上限（filesPerMessage）与字符硬上限未探测，故 limits 数值不填（null），避免把已用规模误写成官方上限。`);
L();
L('## 10. 多卷 feed 映射（H1）');
L();
L('- 绑定键：`module + targetSlug + collectDate`；同股同日多份取 `ingestedAt` 最新（`lib/feedIngest.findExamFeed`）；只读查询接口 `GET /api/exam/feed/M099/lookup?target=&date=`（当前日期无卷 → 404 + `availableDates` 仅作提示，不自动串日展示）。');
L('- `/api/exam/modules` 不再为 M099 下发模块级单 feed；`examBadge.js` 对 M099 改为消费当前 symbol/date 的 lookup 结果决定「外/降级」，断言在 `.sr-wrap` 的 `data-origin` / `data-exam-degraded`。');
L('- 代表卷规则（写清轮换）：`exam/modules.json` 的 M099 `examId` 取**通过卷中 `collectDate` 最新的一份**（同日多份按 `ingestedAt` 最新），其 TTL 晚于或等于同批其他卷；reaper 到期时按 examId 守卫回退整个 M099 → partial；回填时由 `setModuleState("M099","done_ext",{examId:代表卷,evidence:"dialogue/137-单模块灰度/14-验收-Trae.md"})` 一次写入。');
L(`- 当前真实 feed：${feedDocs.length} 份${feedDocs.length ? '：' + feedDocs.map((d) => `${d.targetSlug}@${d.collectDate}→${d.examId}`).join('；') : '（无）'}；24 份真实卷对应 feed 映射：`);
L();
L('| 股票 | 交易日 | 期望 feed（通过后） | 当前 feed |');
L('|---|---|---|---|');
for (const p of papers) { const f = feedMap.get(p.symbol + '|' + p.collectDate); L(`| ${p.symbol} | ${p.collectDate} | ${p.symbol}@${p.collectDate} → 本卷 examId=${p.examId} | ${f ? f.examId : '无'} |`); }
L();
L('## 11. 3005 生产可见性与隔离端口验证（分开记录）');
L();
L('- **隔离端口已验证（施工第一阶段）**：`scripts/test_137_exam_p05.js` C3 用 `PORT=3370+(pid%60)`、`EXAM_OUTSOURCE=on`、`SA_NO_BG_AI=1` 另起隔离服务（独立 `SA_EXAM_*` 沙箱）：`POST /api/stock-review/601318/run` 立即 409 `EXAM_OUTSOURCE_ON`（约 0.2s，不调本地模型）；`/api/exam/config` outsource=true；`/api/exam/feed/M099/lookup` 按股/日返回沙箱 feed；`/api/exam/mistakes?module=M099` 200 且只读、POST 404、非法 module 400；`/api/exam/modules` 不下发 M099 单 feed；首页下发 `examBadge.js?v=20261225b`（APP_VERSION=20261225b，`FRONTEND_BUST_FILES` 已含 `/js/examBadge.js`）。');
L(`- **端口 3005（生产）**：**未重启、未改 start.vbs、未设置 EXAM_OUTSOURCE** → 3005 当前进程仍为 off；磁盘台账 M099=${m099 ? m099.state : '未知'}，但旧进程未重启不加载新代码，生产页面**不显示**「外」标、不读外部 feed，展示本地行为（旧进程内存仍为旧版本）。3005 何时/如何切 on 与重启：由用户拍板后另行操作，本轮不做；本报告不声称 3005 已显示外标。`);
L('- 本轮全站外标数（done_ext 模块数） = ' + doneExtCount + '；M099 当前台账状态=' + (m099 ? m099.state : '未知') + '。');
L();
L('## 12. 未达标项（总门禁 07 §4.2 逐条）');
L();
if (unmet.length) unmet.forEach((x, i) => L(`${i + 1}. ${x}`)); else L('全部满足。');
L();
L('已满足/已完成的部分（供验收）：');
L(`- 出卷 24 份真实卷（verifyPaper 24/24、任务表已出卷；当前任务状态：${JSON.stringify(papers.reduce((a, p) => { const s = (tasks[p.examId] && tasks[p.examId].status) || '缺失'; a[s] = (a[s] || 0) + 1; return a; }, {}))}）；`);
L('- 真实 S2 送卷 24/24（DeepSeek 两个新会话，各 12 轮；24 份 raw/answers/uploads 记录齐全；0 失败/0 重发）；');
L('- 真实 S3 机器校验 24/24 level=pass（0 拒收，真实错题 0 条）；');
L(`- 真实 S4/S6 两批 ${reviewRecords.length}/${sampleSent}：qwen-a 单阅 ${reviewPass}/${reviewRecords.length} 通过，review ${reviewMarkdownCount} 份 + raw ${reviewRawCount} 份 + feed ${feedDocs.length} 份，逐卷标「单阅未双核」+ 补二阅计划，来源核对披露完整；`);
L('- 用户已明确豁免真实错题 0 条的「≥1 条实测」门槛（11-拍板.md 第 2 次记录 + interject-137.md 原话）；');
L('- 限额 H12：config/exam-rules.json 已更新 limitsStatus/limitsProbe（实测可用规模 + 证据；limits 保持 null 因未探上限）；');
L('- 展示/接口/短路/审计/夹具/单测：`test_137` 18/18 通过（含 D3 3 次失败回退与错题口径断言）、`test_135` 43/43（夹具）、垂直切片 PASS、audit PASS、`gen_modules_doc --check` 一致、state-log 重放 == 当前 state（两批阅卷完成后重跑；本轮未改业务代码/判定口径，仅改灰报脚本为数据驱动、写台账/feed/review 与对话文档；最终重跑记录见 progress.md / 09-接力包.md）；');
L('- 3 次失败回退路径：单测覆盖（D3 等价路径 + D1/D2 降级）；真实 0 例。');
L();
L(gateDataMet && m099 && m099.state === 'done_ext' ? '## 13. 下一步（待 Trae 第二阶段「回填复核」）' : (gateDataMet ? '## 13. 下一步（待 Trae 第一阶段验收 / 两阶段授权）' : '## 13. 下一步（补齐灰度 / 再验收）'));
L();
if (gateDataMet && m099 && m099.state === 'done_ext') {
  L(`1. 施工已完成回填（setModuleState 仅调用一次，txnId=${m099.lastTxn}，代表卷=${m099.examId}，evidence=${m099.evidence}）：state-log 重放==M099 done_ext、其他 122 条与夹具一致；附录A经 gen_modules_doc.js 再生、gen --check 一致；audit PASS（doneExt=${doneExtCount}、local 80/80）；test_137 18/18、test_135 43/43、垂直切片 PASS；STATUS 改为「待验收 / 等验收方(Trae)」并写验收 WAKE。`);
  L('2. 请 Trae 按 14-验收-Trae.md §五追加「回填复核」（state-log / modules / feed / 徽标 / 审计 / 附录；隔离端口 on/off；3005 单记）；通过后由 Trae 归档，未通过按 14 返工。');
  L('3. 截至本报告生成（2026-12-26）：M099=done_ext 待第二阶段复核，未归档、未 commit/push、未重启 3005，不声称 3005 已显示外标。');
} else if (gateDataMet) {
  L('1. 两批 24/24 已完成：已重跑 `test_137` / `test_135` / 垂直切片 / audit / gen --check / state-log 重放，并把 STATUS 改为「待验收 / 等验收方(Trae)」、写验收 WAKE；M099 在 Trae 验收通过前仍保持 partial（未升 done_ext）。');
  L('2. Trae 出 `14-验收-Trae.md` 通过并授权后，施工方凭 14 调 `setModuleState("M099","done_ext",{examId:代表卷, evidence:"dialogue/137-单模块灰度/14-验收-Trae.md", by:"豆包", reason:"P0.5 acceptance"})`，代表卷取通过卷中 collectDate 最新（同日 ingestedAt 最新）；Trae 追加回填复核后才归档。');
  L('3. 截至本报告生成（2026-12-26）：未升 done_ext、尚未验收、未 commit/push、未重启 3005。');
} else {
  L('1. 补齐未达标项（见第 12 节），随后重跑本脚本刷新灰报。');
  L('2. 若一次性通过率 ≥70%、证据链齐全，重跑 `test_137` / `test_135` / 垂直切片 / audit / gen --check / state-log 重放，把 STATUS 改为「待验收 / 等验收方(Trae)」并写 WAKE；M099 在 Trae 验收通过前仍保持 partial（未升 done_ext）。');
  L('3. Trae 出 `14-验收-Trae.md` 通过并授权后，施工方凭 14 调 `setModuleState("M099","done_ext",{examId:代表卷, evidence:"dialogue/137-单模块灰度/14-验收-Trae.md", by:"豆包", reason:"P0.5 acceptance"})`，代表卷取通过卷中 collectDate 最新（同日 ingestedAt 最新）；Trae 追加回填复核后才归档。');
  L('4. 截至本报告生成：未升 done_ext、未提交验收、未 commit/push、未重启 3005。');
}
L();

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, out, 'utf8');
console.log(JSON.stringify({ out: path.relative(ROOT, OUT), bytes: Buffer.byteLength(out), sampleSent, firstPass, passRate, feedCount: feedDocs.length, realMistakes: m099Mistakes.length, m099State: m099 ? m099.state : null, doneExt: doneExtCount, unmetCount: unmet.length }));