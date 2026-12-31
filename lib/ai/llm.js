/**
 * lib/ai/llm.js —— aiAugment 领域子模块：LLM 调用 / 模型选择 / 搜索通道 / 上下文预算 / JSON 解析
 * ----------------------------------------------------------------
 * 由 lib/aiAugment.js 拆分而来（202609 拆分重构）。
 * guardCtxBudget（原研报块）与 extractJson（原 augmentStock 块）因被 ≥6 个分析器跨块使用，上移至本模块。
 * 可变状态（搜索方式/凭据）唯一持有于 ai/config 的 runtime，本模块在调用时实时读取，禁止顶层解构值快照。
 */
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { mcpWebSearch, MCP_ENDPOINT, BAIDU_ENDPOINT } = require('../webSearchMcp'); // 阿里百炼(一次性2000次,本地计数保险) / 百度千帆(每日100次)
const { volcWebSearch, DEFAULT_VOLC_MODEL } = require('../volcSearch'); // 20260903n：火山豆包搜索（每月500次免费、每月重置）
const { searchNewsToText } = require('../miaoxiang'); // 20260904a：东方财富妙想资讯检索（东财公告/研报/财经新闻事实源）
const config = require('./config'); // 状态唯一持有者：调用时实时读取 config.runtime.*
const { PROVIDERS } = config;
const aiLog = require('../aiUsageLog'); // 第07条 S0：真实模型调用的输入/输出字符持久化观测（写入失败吞掉，不影响主流程）
const searchCache = require('../searchCache'); // 第07条 S3′：白名单搜索结果缓存（命中短路在额度记账之前）

// 第07条 S3′ 步骤6：asOf 注入格式（本地时区，形如「2026-12-02 14:10」）
function fmtAsOf(ts) {
  const d = new Date(Number(ts) || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function buildRequestBody(provider, model, messages, opts) {
  // 20261127b：取消 `|| PROVIDERS.qwen` 静默回退——未知服务商直接报错，
  // 绝不允许「配置切到别家后，某条旧路径又把请求发到阿里端点」。
  const p = PROVIDERS[provider];
  if (!p) {
    const err = new Error(`AI 服务商非法（${provider || '空'}），已拒绝构造请求`);
    err.code = 'PROVIDER_NOT_SUPPORTED';
    throw err;
  }
  const m = model || p.defModel;
  const body = { model: m, messages, stream: false };
  // [2-4] 思考开关白名单：off/on/auto，由 modelPolicy 任务注册表决定。
  //   off  → body.thinking = { type: 'disabled' }（绝不带思考参数以外的思考形态）
  //   on   → body.thinking = { type: 'enabled' }
  //   auto → 在 token 预算内才开（opts.tokenBudget 为剩余预算字符数，>0 才开）
  // 仅火山方舟 Ark 支持 thinking 参数；其他 provider 透传会被忽略或 400，故仅 volc 设置。
  const thinking = (opts && opts.thinking) || 'off';
  if (provider === 'volc') {
    if (thinking === 'off') {
      body.thinking = { type: 'disabled' };
    } else if (thinking === 'on') {
      body.thinking = { type: 'enabled' };
    } else if (thinking === 'auto') {
      const budget = opts && typeof opts.tokenBudget === 'number' ? opts.tokenBudget : 0;
      body.thinking = budget > 0 ? { type: 'enabled' } : { type: 'disabled' };
    }
  }
  // 兼容旧调用：opts.noThinking=true 强制关（财报解读等历史路径）
  if (opts && opts.noThinking && provider === 'volc') {
    body.thinking = { type: 'disabled' };
  }
  // 20261104c（用户报障：AI 解读生成失败——kimi-k3 不支持 temperature 参数）：
  // 阿里百炼（DashScope）上的 Kimi 系模型（kimi-k2/k3 等）不接受采样温度参数，传 temperature 直接 400
  //（InternalError.Algo.InvalidParameter: Parameter 'temperature'=0.3 is not supported for kimi-k3 model）。
  // 预判剔除（省一次必然失败的请求）；其他模型若也有此限制，由 postLLM 能力自学习兜底（首见记忆+重发）。
  if (!isNoTemperatureModel(m)) body.temperature = 0.3;
  const webSearch = !opts || opts.webSearch !== false; // 默认 true（联网类），显式 false 则禁用
  // webSearch=false：纯本地推理，绝不附加联网参数（用于分析已上传财报等本地数据）
  if (!webSearch) return body;
  // qwen 部分模型（如数学/代码系列）不支持 enable_search，需按模型名过滤，避免 400
  if (p.search === 'enable_search' && !isNoSearchModel(m)) {
    body.enable_search = true;
  }
  if (p.search === 'tool') {
    body.tools = [{ type: 'web_search', web_search: { search_result: true, search_query: true } }];
  }
  return body;
}

// 已知不支持 temperature（采样温度）参数的模型名（阿里百炼 Kimi 系实测 kimi-k3 拒收并 400）
function isNoTemperatureModel(modelName) {
  if (!modelName) return false;
  const name = String(modelName).toLowerCase();
  return name.startsWith('kimi-');
}

// 已知不支持联网搜索的模型名（qwen 生态）
function isNoSearchModel(modelName) {
  if (!modelName) return false;
  const name = String(modelName).toLowerCase();
  return name.includes('math') || name.includes('coder') || name.includes('vl') || name.includes('audio');
}

function extractSources(text) {
  const urls = (text.match(/https?:\/\/[^\s）)，。、]+/g) || [])
    .map((u) => u.replace(/[。，、）)]+$/, ''));
  return [...new Set(urls)].slice(0, 8);
}

/**
 * 调用大模型。
 * @param {string} provider   服务商（volc/qwen/glm/openai）
 * @param {string} apiKey
 * @param {string} model      模型名
 * @param {Array}  messages
 * @param {Object} [opts]
 * @param {boolean} [opts.webSearch=true]  true=联网类（附加 enable_search/tools），false=本地类（绝不开联网）
 * @param {number}  [opts.timeoutMs]      单次 postLLM 的硬超时（不传默认 180000）
 * @param {number}  [opts.overallBudgetMs] 整条链路（含多次串行重试）的总耗时预算。
 *                                        20260917l 新增，**可选**：不传则行为与历史版本完全一致；
 *                                        传入后每次 postLLM 只用 min(timeoutMs, 剩余预算)，
 *                                        预算耗尽即秒级抛错（err.budgetExhausted=true），
 *                                        避免「串行多次 240s 超时 → 用户长时间拿不到结果」。
 */
// 从 messages 中提取最后一条用户消息文本，作为联网搜索词
function extractUserQuery(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') {
      if (typeof m.content === 'string') return m.content.trim().slice(0, 200);
      if (Array.isArray(m.content)) {
        return m.content.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ').trim().slice(0, 200);
      }
    }
  }
  return '';
}

// ─────────────────────────────────────────────────────────────
// 2026-11-30 第 05 条（S1-1）：搜索词兜底 extractUserQueryFallback
// ----------------------------------------------------------------
// 背景：「上网呆板」的第一个真机制 —— 本模块 :431 原取「最后一条 user 消息前 200 字」。
// 工作台多数任务的 user 消息开头就是模板句（「以下是工作台代码采集并计算好的当日原始数据，
// JSON 是唯一事实来源」），于是检索词本身就是模板句：搜出去的是废话，回来的自然也是废话。
// 本函数只做三件事：①剥掉代码块（```json``` 与成对的大段裸 JSON）②取首个非模板句
// ③把 6 位股票代码补回去。**不改 extractUserQuery 的对外行为**，两者并存。
// ─────────────────────────────────────────────────────────────
const TEMPLATE_SENTENCE_MARKERS = [
  '以下是工作台代码采集',
  '以下是工作台',
  '以下是采集',
  '下面是工作台',
  'JSON 是唯一事实来源',
];
const FALLBACK_QUERY_MAX_CHARS = 120;

function _stripCodeBlocks(text) {
  let s = String(text || '');
  s = s.replace(/```json[\s\S]*?```/gi, ' ');
  s = s.replace(/```[\s\S]*?```/g, ' ');
  // 裸 JSON 大块：只剥「成对的、长度 ≥ 40」的花括号块，避免误伤正常句子里的小占位
  s = s.replace(/\{[\s\S]*?\}/g, (m) => (m.length >= 40 ? ' ' : m));
  return s;
}

function extractUserQueryFallback(messages) {
  if (!Array.isArray(messages)) return '';
  let raw = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    if (typeof m.content === 'string') raw = m.content;
    else if (Array.isArray(m.content)) raw = m.content.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ');
    if (raw && String(raw).trim()) break;
    raw = '';
  }
  if (!raw) return '';

  const codes = Array.from(new Set((String(raw).match(/(?<!\d)\d{6}(?!\d)/g) || []))).slice(0, 3);
  const cleaned = _stripCodeBlocks(raw).replace(/[#*>`]/g, ' ').replace(/\s+/g, ' ').trim();
  const sentences = cleaned.split(/[。；;！!？?\n]/).map((s) => s.trim()).filter((s) => s.length >= 4);

  let pick = sentences.find((s) => !TEMPLATE_SENTENCE_MARKERS.some((t) => s.includes(t)));
  if (!pick) {
    // 整段都是模板句：逐句剥掉模板前缀，取最长残句（通常剩下日期/标的等真实信息）
    const residual = sentences
      .map((s) => {
        let r = s;
        for (const t of TEMPLATE_SENTENCE_MARKERS) r = r.split(t).join(' ');
        return r.replace(/\s+/g, ' ').trim();
      })
      .filter((s) => s.length >= 4);
    pick = residual.sort((a, b) => b.length - a.length)[0] || '';
  }
  if (!pick) return codes.length ? codes.join(' ') : '';

  let q = pick.slice(0, FALLBACK_QUERY_MAX_CHARS);
  const lacking = codes.filter((c) => !q.includes(c));
  if (lacking.length) q = (q + ' ' + lacking.join(' ')).trim();
  return q;
}

// ─────────────────────────────────────────────────────────────
// 2026-11-30 第 05 条（S1-4）：检索额度护栏（零 API 成本，必须真拦截）
// ----------------------------------------------------------------
// 账本：data/search-usage.json，按自然月分桶。
// **全项目唯一计数写入点 = 本文件 channel.run 之前那一处**（验收第 10 条）。
// 两档，不新增第三档：
//   ≥软上限（默认 450/月）：二轮检索全部关闭（含 4 类任务），各任务转单轮 + console.warn
//   ≥硬上限（默认 500/月）：任何火山检索请求都不发起，全部纯推理并标注「本月检索额度已用尽」
// T3＝①：妙想 searchNewsToText 不计入该额度、仍可发，守卫只管火山（searchMode 通道）。
// 账本路径可注入（opts.usagePath 或环境变量 SEARCH_USAGE_PATH），便于离线单测做数据隔离（T1）。
// ─────────────────────────────────────────────────────────────
const USAGE_FILE_DEFAULT = path.join(__dirname, '..', '..', 'data', 'search-usage.json');
const QUOTA_DEFAULTS = { soft: 450, hard: 500 };
const SEARCH_WEAK_MIN_CHARS = 1200;   // S1-3 首轮「偏弱」判据：正文长度下限（随 S1-2b 实测调整）
const SEARCH_MIN_CITATIONS = 5;       // S1-3 首轮「偏弱」判据：引用条数下限

function currentMonthKey(d) {
  const dt = d || new Date();
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
}

function resolveUsagePath(opts) {
  return (opts && opts.usagePath) || process.env.SEARCH_USAGE_PATH || USAGE_FILE_DEFAULT;
}

function readUsageDb(file) {
  try {
    const db = JSON.parse(fs.readFileSync(file, 'utf8'));
    return db && typeof db === 'object' ? db : {};
  } catch (e) {
    // ENOENT = 本月第一次检索，正常；其他错误要说出来，不许静默吞（历史踩坑：空 catch）
    if (e && e.code !== 'ENOENT') console.warn('[search-quota] 账本读取失败，按 0 计：', e.message);
    return {};
  }
}

function getUsageCount(file, d) {
  const db = readUsageDb(file);
  const bucket = db[currentMonthKey(d)];
  if (!bucket) return 0;
  return Number(typeof bucket === 'number' ? bucket : bucket.count) || 0;
}

function bumpUsageCount(file, d) {
  const key = currentMonthKey(d);
  const db = readUsageDb(file);
  const prev = Number(typeof db[key] === 'number' ? db[key] : (db[key] && db[key].count)) || 0;
  const next = prev + 1;
  db[key] = { count: next, updatedAt: new Date().toISOString() };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(db, null, 2) + '\n', 'utf8');
  } catch (e) {
    console.warn('[search-quota] 账本写入失败（本次计数丢失，护栏按旧值判）：', e.message);
  }
  return next;
}

function quotaLimits() {
  const rt = (config && config.runtime) || {};
  const envSoft = Number(process.env.SEARCH_QUOTA_SOFT);
  const envHard = Number(process.env.SEARCH_QUOTA_HARD);
  const soft = Number.isFinite(envSoft) && envSoft > 0 ? envSoft : Number(rt.searchQuotaSoft);
  const hard = Number.isFinite(envHard) && envHard > 0 ? envHard : Number(rt.searchQuotaHard);
  return {
    soft: Number.isFinite(soft) && soft > 0 ? soft : QUOTA_DEFAULTS.soft,
    hard: Number.isFinite(hard) && hard > 0 ? hard : QUOTA_DEFAULTS.hard,
  };
}

// 「本月检索额度已用尽」标注：并入最后一条 user 消息，不新增 system（避免双 system 触发模型异常）
const QUOTA_EXHAUSTED_NOTE = '【本月检索额度已用尽】本次未发起任何检索请求，以下结论全部基于工作台已有数据与模型自身知识，不得声称已联网检索、不得引用外部链接。';

function _markQuotaExhausted(messages, used, hard) {
  const note = `${QUOTA_EXHAUSTED_NOTE}（本月已用 ${used}/${hard} 次）`;
  const arr = Array.isArray(messages) ? messages.slice() : [];
  const idx = arr.map((m) => (m && m.role) || '').lastIndexOf('user');
  if (idx >= 0) {
    arr[idx] = Object.assign({}, arr[idx], { content: String(arr[idx].content || '') + '\n\n' + note });
    return arr;
  }
  return arr.concat([{ role: 'user', content: note }]);
}

function countSearchCitations(text) {
  return (String(text || '').match(/https?:\/\//g) || []).length;
}

function searchResultWeak(text) {
  const s = String(text || '');
  return s.trim().length < SEARCH_WEAK_MIN_CHARS || countSearchCitations(s) < SEARCH_MIN_CITATIONS;
}

function gapQuery(base, gapWords) {
  const gap = String(gapWords || '最新 公告 财报 数据 变化').trim();
  return `${String(base || '').trim()} ${gap}`.trim().slice(0, 200);
}

// 将联网检索结果作为 system 上下文注入，模型据此纯推理（不再依赖内置 enable_search）
function injectSearchResults(messages, results, sourceLabel, opts) {
  const src = sourceLabel || '外部联网搜索';
  // 第07条 S3′ 步骤6：asOf 写进事实块首行（命中缓存时为原始检索时间，不是当前时间）
  const asOfLine = (opts && opts.asOf) ? `检索时间：${opts.asOf}\n` : '';
  const block = asOfLine + `以下是联网检索到的实时资料（来源：${src}，免费额度内获取）。请基于这些资料回答用户问题，引用时注明来源标题与链接：\n\n` + results;
  // 20261126d：默认维持历史行为（注入为一条独立 system）。
  // 但实测豆包 doubao-seed-2-1-pro 在「双 system + 超长注入 + 长输出」下会吐
  // <|FunctionCallBegin|>[{"name":"functions.analysis"}]<|FunctionCallEnd|> 或直接超时；
  // 同内容并入 user 消息（单 system）则正常。故对需要的调用方提供 mergeIntoUser 开关（隔离修改，默认关闭）。
  if (opts && opts.mergeIntoUser) {
    const arr = Array.isArray(messages) ? messages.slice() : [];
    const idx = arr.map(m => (m && m.role) || '').lastIndexOf('user');
    if (idx >= 0) {
      arr[idx] = { ...arr[idx], content: block + '\n\n————\n\n' + String(arr[idx].content || '') };
      return arr;
    }
    return [...arr, { role: 'user', content: block }];
  }
  const sys = { role: 'system', content: block };
  return [sys, ...messages];
}

/**
 * 外部搜索通道定义（searchMode → 具体实现）。
 * 全部为「先取搜索结果文本 → 注入 prompt → 模型纯推理（不开 enable_search）」的解耦模式，
 * 任一通道失败都回退到模型内置 enable_search，保证功能不中断。
 */
const SEARCH_CHANNELS = {
  mcp: {
    label: '阿里云百炼「联网搜索 MCP」',
    quota: '前 2000 次调用免费（一次性总额度）',
    // 复用主 Key（百炼通用 Key，与模型调用同一把）。
    // 20261126b 加固：主 Key 现随服务商变化，只有 provider=qwen 时它才是百炼 Key。
    // 跨服务商（如火山模型 + 阿里 MCP）硬拿主 Key 会 401 后静默降级成纯推理，
    // 这里直接判空 → 走既有的「未配置该通道 Key」显式降级路径，日志可读、不打无谓请求。
    getKey: (mainKey) => (config.runtime.provider === 'qwen' ? mainKey : ''),
    run: (key, query) => mcpWebSearch(key, query, { endpoint: MCP_ENDPOINT, label: '阿里百炼联网搜索 MCP' }),
  },
  volc: {
    label: '火山引擎「豆包联网搜索」',
    quota: '每月 500 次免费、每月 1 日重置',
    getKey: () => config.runtime.volcKey, // 调用时实时读取（状态唯一持有于 ai/config）
    run: (key, query) => volcWebSearch(key, query, { model: config.runtime.volcModel || DEFAULT_VOLC_MODEL, timeout: 120000 }),
    // 20261126d：60s 对长查询偏紧。实测同一通道 34 字查询 33.5s、88 字查询 84.7s，
    // 估值这类复合查询必然 >60s → 每次都降级成纯推理（拿不到实时行情）。放到 120s。
  },
  baidu: {
    label: '百度千帆「AI 搜索 MCP」',
    quota: '每日 100 次免费、每日重置',
    getKey: () => config.runtime.baiduKey, // 调用时实时读取（状态唯一持有于 ai/config）
    run: (key, query) => mcpWebSearch(key, query, { endpoint: BAIDU_ENDPOINT, label: '百度千帆 AI 搜索 MCP' }),
  },
};

/**
 * 「总耗时预算」工具（20260917l 新增；纯计算、无副作用、可单测）。
 *
 * 背景：callLLM 内部最多会**串行**发起 4 次 postLLM（① 妙想事实纯推理 → ② 外部搜索通道纯推理 →
 * ③ 外部通道失败后的纯推理 → ④ 内置 enable_search），每次都用同一个 timeoutMs 做硬超时。
 * 单股最坏可累积到 4×240s ≈ 16 分钟，用户侧表现就是「亮点/雷点长时间无法获取」（本次投诉场景）。
 *
 * 给整条链路设一个总预算（opts.overallBudgetMs）后：每次 postLLM 只允许使用
 * min(调用方 timeoutMs, 剩余预算)；剩余预算不足 MIN_MS 时不再发起新请求，直接快速失败。
 *
 * ⚠️ 未传 overallBudgetMs 时 enabled=false、leftMs()=Infinity、expired()=false、
 *    timeoutFor() 原样返回调用方 timeoutMs —— 与历史版本**完全一致**，
 *    因此 companyDeep / valuation / earnings / research / announcements 等既有调用方行为不变。
 */
function createBudget(overallBudgetMs, opts) {
  const budget = Number(overallBudgetMs) > 0 ? Number(overallBudgetMs) : 0;
  const perCall = (opts && Number(opts.timeoutMs)) || 0;
  const startedAt = Date.now();
  const MIN_MS = 5000; // 剩余不足 5s：再试一轮也几乎必定超时，直接失败，避免用户白等
  return {
    enabled: budget > 0,
    minMs: MIN_MS,
    elapsedMs: () => Date.now() - startedAt,
    leftMs: () => (budget > 0 ? budget - (Date.now() - startedAt) : Infinity),
    expired: function () { return budget > 0 && this.leftMs() <= MIN_MS; },
    timeoutFor: function () {
      if (budget <= 0) return perCall || undefined;
      const left = this.leftMs();
      return perCall > 0 ? Math.min(perCall, left) : left;
    },
  };
}

// ── [20261110g P1-1 裁决①] LLM 在途合并（singleflight）──
// 口径（用户裁决，勿改）：
//   1. 非 force 且同 model+messages+语义 opts 哈希相同 → 在途共享同一次调用（等待者拿同一结果/同一异常）；
//   2. force=true → bypass：不查表、不进表、直接执行（复盘 force 重跑必重生成）；
//   3. 流式模型（STREAM_ONLY_MODELS）不做 inflight；
//   4. 哈希含 provider/model/messages/webSearch/mxQuery/mxInject（影响输出语义的都在 key 里；
//      timeoutMs/overallBudgetMs 只影响等待时长不影响结果语义，不进 key）。
const { inflight: _sfLLM, get: _sfLLMGet } = require('../inflight');
const _cryptoLLM = require('crypto');
const LLM_MERGE_MAX_MS = 6 * 60 * 1000; // 软超时：6 分钟未 settle 则释放 key（新调用重新发起；原 promise 继续存活）

function _llmMergeKey(provider, model, messages, opts) {
  try {
    const sig = JSON.stringify([
      provider, model, messages,
      { ws: opts ? opts.webSearch !== false : true, mxq: (opts && opts.mxQuery) || '', mxi: !!(opts && opts.mxInject) },
    ]);
    return 'llm:' + _cryptoLLM.createHash('sha1').update(sig, 'utf8').digest('hex').slice(0, 16);
  } catch (e) { return null; } // 序列化失败（循环引用等）→ 不合并，保守直发
}

// [② 健康指标] 调用点识别：取调用栈中第一个非本文件的帧（零侵入调用方，不逐文件传 caller）
function _callerFile() {
  try {
    const prev = Error.stackTraceLimit; Error.stackTraceLimit = 10;
    const o = {}; Error.captureStackTrace(o, _callerFile);
    Error.stackTraceLimit = prev;
    for (const ln of (o.stack || '').split('\n')) {
      if (!/\bat\s/.test(ln)) continue;
      const m = ln.match(/\(([^()]+):[0-9]+:[0-9]+\)/);
      if (!m) continue;
      const f = m[1].replace(/\\/g, '/');
      if (f.endsWith('lib/ai/llm.js')) continue;
      const idx = f.indexOf('stock-analyzer/');
      return idx >= 0 ? f.slice(idx + 'stock-analyzer/'.length) : f;
    }
  } catch (e) { /* 调用点识别失败归 unknown，不影响调用 */ }
  return 'unknown';
}

// [第07条 S0] 调用方文件 → 稳定任务枚举（输入字符基线按此分组）；opts.taskTag 可覆盖。
const TASK_BY_CALLER = {
  'lib/ai/earnings.js': 'earnings',
  'lib/ai/valuation.js': 'valuation',
  'lib/ai/companyDeep.js': 'companyDeep',
  'lib/ai/research.js': 'research',
    'lib/ai/augmentStock.js': 'stockReview',
  'lib/reviewLlm.js': 'dailyReview',   // 第149条：M104 每日复盘独立桶（原与 M099 混在 stockReview）
  'lib/ai/market.js': 'marketReview',
  'lib/hotTopics.js': 'hotTopics',     // [P2-2] 同上，实际路径 lib/hotTopics.js
  'lib/eventEngine.js': 'eventEngine',
  'lib/changeAnalysis.js': 'changeAnalysis',
  'lib/dedicatedFactor.js': 'dedicatedFactor',
  'lib/stockReview.js': 'stockReview',
};
function taskOf(caller, opts) {
  if (opts && opts.taskTag) return String(opts.taskTag);
  return TASK_BY_CALLER[caller] || (caller && caller.replace(/^.*[\\/]/, '').replace(/\.js$/, '')) || 'unknown';
}
function _promptChars(body) {
  try {
    let n = 0;
    const msgs = (body && body.messages) || [];
    for (const m of msgs) {
      const c = m && m.content;
      if (typeof c === 'string') n += c.length;
      else if (Array.isArray(c)) { for (const x of c) { if (x && typeof x.text === 'string') n += x.text.length; } }
    }
    return n;
  } catch (e) { return 0; }
}
function _bodyChars(body) { try { return JSON.stringify(body).length; } catch (e) { return 0; } }

const healthMetrics = require('../healthMetrics'); // [② 健康指标] LLM 四类计数（仅内存）

/**
 * 20261127b（用户需求）：「AI 模型设置切换服务商或模型后，被替换的模型不能继续使用」的硬拦截。
 * ① assertActiveProvider：服务商必须在白名单，且必须等于当前生效服务商（config.runtime.provider，保存配置即刷新）。
 * ② assertKnownModel：模型名必须是当前服务商的已知模型（当前 modelWeb / modelLocal / 该商默认模型 / 火山搜索模型）。
 *    空模型名放行——由 buildRequestBody 用当前服务商 defModel 兜底，不是旧模型。
 * 旧服务商的 Key 与模型名仍保存在 profiles 桶里（仅供 UI 切回时回填），但已无法被任何调用路径使用。
 */
function _cfgSnapshot() {
  try { return config.loadConfig(); } catch (e) { return null; }
}

function assertActiveProvider(provider) {
  const name = String(provider || '');
  if (!PROVIDERS[name]) {
    const err = new Error(`AI 服务商非法（${name || '空'}），已拒绝调用。可选：${Object.keys(PROVIDERS).join(' / ')}`);
    err.code = 'PROVIDER_NOT_SUPPORTED';
    throw err;
  }
  const active = config.runtime.provider;
  if (active && name !== active) {
    const err = new Error(`AI 服务商已切换为「${(PROVIDERS[active] || {}).label || active}」，被替换的「${PROVIDERS[name].label}」不可继续使用（本次调用已拒绝）`);
    err.code = 'PROVIDER_MISMATCH';
    throw err;
  }
  return true;
}

function assertKnownModel(provider, model) {
  const m = String(model || '').trim();
  if (!m) return true;
  const cfg = _cfgSnapshot() || {};
  const known = new Set();
  if (cfg.modelWeb) known.add(String(cfg.modelWeb));
  if (cfg.modelLocal) known.add(String(cfg.modelLocal));
  // 20261127f：备用模型与另两个模型同属当前服务商，必须放行，否则兜底永远被 MODEL_MISMATCH 拒绝
  if (cfg.modelBackup) known.add(String(cfg.modelBackup));
  const p = PROVIDERS[provider];
  if (p && p.defModel) known.add(p.defModel);
  if (provider === 'volc' && config.runtime.volcModel) known.add(String(config.runtime.volcModel));
  if (cfg.volcModel) known.add(String(cfg.volcModel));
  if (!known.has(m)) {
    const err = new Error(`模型「${m}」不是当前生效模型（当前：联网 ${cfg.modelWeb || '未设置'} / 本地 ${cfg.modelLocal || '未设置'} / 备用 ${cfg.modelBackup || '未设置'}），被替换的模型不可继续使用`);
    err.code = 'MODEL_MISMATCH';
    throw err;
  }
  return true;
}

/**
 * 20261127f：模型失败原因分类（纯函数，供兜底提示与守卫测试复用）。
 * 分类顺序有意为之：超时优先（预算耗尽常伴随网络错误），再按权限/模型/额度区分。
 * @returns {{kind:string,label:string}} kind 为稳定枚举，label 为中文提示
 */
function classifyModelFailure(e) {
  const status = e && e.response && e.response.status;
  const msg = String((e && e.message) || '');
  const compact = msg.replace(/\s+/g, '');
  if ((e && (e.timeout || e.budgetExhausted)) || /timeout|timedout|超时|ETIMEDOUT|abort/i.test(msg)) {
    return { kind: 'TIMEOUT', label: '调用超时' };
  }
  if (status === 401 || status === 403 || /nopermission|notauthorized|unauthorized|forbidden|invalidapikey|accessdenied|无权限|密钥无效/i.test(compact)) {
    return { kind: 'NO_PERMISSION', label: '模型无权限或 Key 失效' };
  }
  if (status === 404 || /notfound|invalidendpointormodel|modelnotopen|toolnotopen|doesnotexist|不存在|未开通/i.test(compact)) {
    return { kind: 'MODEL_UNAVAILABLE', label: '模型不存在或未开通' };
  }
  if (status === 429 || /quota|ratelimit|insufficientbalance|额度|余额不足|欠费/i.test(compact)) {
    return { kind: 'QUOTA_EXHAUSTED', label: '额度耗尽或限流' };
  }
  return { kind: 'OTHER', label: '其他调用失败' };
}

const llmAttemptMetaByKey = new Map();
async function callLLM(provider, apiKey, model, messages, opts) {
  // 20261127b（用户需求）：切换服务商/模型后，被替换的一方必须立刻不可用。
  assertActiveProvider(provider);
  assertKnownModel(provider, model);
  const caller = _callerFile();
  const bypass = !!(opts && opts.force) || STREAM_ONLY_MODELS.has(String(model || ''));
  const mKey = bypass ? null : _llmMergeKey(provider, model, messages, opts);
  if (mKey) {
    const existing = _sfLLMGet(mKey);
    if (existing) {
      // 第149条：单飞合并等待者也要拿到真实尝试模型序列（不能只给首个发起者）
      try {
        const merged = await existing;
        const meta = llmAttemptMetaByKey.get(mKey) || { ok: true, attempted: [model], modelAttempted: [model], finalModel: model };
        emitAttemptMeta(Object.assign({ merged: true }, meta));
        return merged;
      } catch (mergedErr) {
        const meta = llmAttemptMetaByKey.get(mKey);
        if (meta) emitAttemptMeta(Object.assign({ merged: true }, meta), mergedErr);
        throw mergedErr;
      }
    }
  }
  // [② 健康指标] mctx：随本次调用传递，_callLLMInner 在「走非首选通道」时置 fallback=true → 计 degraded
  const mctx = { fallback: false };
  const innerOpts = Object.assign({}, opts || {}, { __mctx: mctx, __caller: caller });
  // 20261127f 兜底链：本地类任务（webSearch=false）先试联网模型，最后试备用模型；
  // 联网类任务直接试备用模型。备用模型与当前服务商同桶，不换 Key / 不换端点。
  const cfg = _cfgSnapshot() || {};
  const chain = [model];
  if (opts && opts.webSearch === false && cfg.modelWeb && String(cfg.modelWeb).trim() !== model) {
    chain.push(String(cfg.modelWeb).trim());
  }
  const backup = String(cfg.modelBackup || '').trim();
  if (backup && !chain.includes(backup)) chain.push(backup);
  let outcome = null;
  let lastErr = null;
  const attempted = [];
  function emitAttemptMeta(meta, err) {
    if (meta && meta.ok) {
      try {
        llmAttemptMetaByKey.set(mKey || ('__nokey_' + Date.now()), meta);
        if (llmAttemptMetaByKey.size > 100) {
          const first = llmAttemptMetaByKey.keys().next().value;
          if (first !== undefined) llmAttemptMetaByKey.delete(first);
        }
      } catch (e) { /* ignore */ }
    } else if (meta) {
      try { llmAttemptMetaByKey.set(mKey || ('__nokey_' + Date.now()), meta); } catch (e) { /* ignore */ }
    }
    if (err && typeof err === 'object') {
      try { err.modelAttempted = meta.modelAttempted.slice(); err.lastModel = meta.finalModel; err.modelChain = meta.attempted.slice(); } catch (e) { /* ignore */ }
    }
    if (opts && typeof opts === 'object') {
      try { opts.__modelAttempted = meta.modelAttempted.slice(); opts.__lastModel = meta.finalModel; opts.__attemptOk = !!meta.ok; } catch (e) { /* ignore */ }
      try {
        if (typeof opts.onModelAttempt === 'function') opts.onModelAttempt(meta);
        if (typeof opts.onAttempt === 'function') opts.onAttempt(meta);
      } catch (e) { /* 回调失败不影响业务 */ }
    }
  };
  try {
    for (let i = 0; i < chain.length; i++) {
      const m = chain[i];
      attempted.push(m);
      if (i > 0) {
        assertKnownModel(provider, m);
        const info = classifyModelFailure(lastErr);
        mctx.fallback = true;
        console.warn(`[模型兜底] ${chain[i - 1]} 不可用（${info.kind}：${info.label}）→ 切换 ${m} 重试`);
        try {
          config.runtime.lastBackupFallback = {
            from: chain[i - 1], to: m, kind: info.kind, label: info.label, at: Date.now(),
          };
        } catch (e) { /* 分类记录失败不影响调用 */ }
      }
      const exec = () => _callLLMInner(provider, apiKey, m, messages, innerOpts);
      try {
        // 仅第一次走 singleflight；重试直接执行，避免合并到主模型的在途键上
        const r = (mKey && i === 0) ? await _sfLLM(mKey, exec, { maxMs: LLM_MERGE_MAX_MS }) : await exec();
        outcome = mctx.fallback ? 'degraded' : 'ok';
        // [第3期 3-2] 影子校验：callLLM 返回前用 factSourceCheck 记录 issues（不拦截）
        if (opts && (opts.__factPack || opts.__taskId)) {
          try {
            const { checkOutput } = require('./factSourceCheck');
            const taskId = opts.__taskId || 'unknown';
            const factPack = opts.__factPack || null;
            const shadow = checkOutput(taskId, r, factPack);
            if (shadow.issues.length > 0) {
              console.warn(`[影子校验] task=${taskId} issues=${shadow.issues.length}`, shadow.issues.map(i => `${i.code}:${i.msg.slice(0, 50)}`).join(' | '));
            }
          } catch (_) { void _; /* 影子校验失败不影响业务返回 */ }
        }
        emitAttemptMeta({ ok: true, attempted: attempted.slice(), modelAttempted: attempted.slice(), finalModel: m });
        return r;
      } catch (e) {
        lastErr = e;
        if (i === chain.length - 1) {
          outcome = (e && (e.timeout || e.budgetExhausted)) ? 'timeout' : 'fail';
          emitAttemptMeta({ ok: false, attempted: attempted.slice(), modelAttempted: attempted.slice(), finalModel: m }, e);
          throw e;
        }
      }
    }
  } finally {
    try { if (outcome) healthMetrics.recordLlm(caller, outcome); } catch (e) { /* 计数失败不影响调用 */ }
  }
}

async function _callLLMInner(provider, apiKey, model, messages, opts) {
  // 20261127b：同 buildRequestBody——未知服务商硬失败，不再静默回退阿里端点
  const p = PROVIDERS[provider];
  if (!p) {
    const err = new Error(`AI 服务商非法（${provider || '空'}），已拒绝调用`);
    err.code = 'PROVIDER_NOT_SUPPORTED';
    throw err;
  }
  const task = taskOf(opts && opts.__caller, opts); // 第07条 S0：稳定任务枚举（输入字符基线按此分组）
  const webSearch = !opts || opts.webSearch !== false;
  // 20260917l：整条链路的总耗时预算（**仅当调用方传入 opts.overallBudgetMs 时生效**；
  // 不传则与历史行为完全一致，其他分析器零影响 —— 符合「隔离修改」铁律）。
  const budget = createBudget(opts && opts.overallBudgetMs, opts);
  // 受预算约束的 postLLM：预算已耗尽 → 立刻抛错（不再发起任何新请求，秒级返回）；
  // 否则用「min(单次超时, 剩余预算)」发起，保证整条链路不会超出总预算。
  const callBudgeted = (body) => {
    if (budget.expired()) {
      const err = new Error('AI 总耗时预算已用尽（已等待约 ' + Math.round(budget.elapsedMs() / 1000) + 's），为避免长时间无响应已中止');
      err.timeout = true;
      err.budgetExhausted = true;
      return Promise.reject(err);
    }
    // 第07条 S0：唯一真实上游出口。合并等待（singleflight）与预算短路都走不到这里，天然不计入。
    const t0 = Date.now();
    const promptChars = _promptChars(body);
    const inputChars = _bodyChars(body);
    const promise = postLLM(p.url, apiKey, body, budget.timeoutFor());
    promise.then(
      (out) => { try { aiLog.logAiUsage({ task, model, promptChars, inputChars, outputChars: String(out || '').length, ms: Date.now() - t0, ok: true }); } catch (e) { /* 观测不影响业务 */ } },
      () => { try { aiLog.logAiUsage({ task, model, promptChars, inputChars, outputChars: 0, ms: Date.now() - t0, ok: false }); } catch (e) { /* 观测不影响业务 */ } },
    );
    return promise;
  };

  // ── 东方财富妙想事实源优先（20260904a）──
  // opts.mxQuery（替换模式）：资讯类任务用。妙想返回足够内容 → 注入并纯推理（关闭 enable_search，省费且事实源为东财公告/研报/财经新闻）；
  //                           妙想无 Key/失败/内容不足 → 自动落回下方通用搜索通道/内置 enable_search，功能不中断。
  // opts.mxInject（增强模式）：妙想内容注入，但仍保留原联网搜索（如行业指数仍需联网识别代表指数代码与点位）。
  const wantMxQuery = !!(opts && opts.mxQuery && String(opts.mxQuery).trim());
  const wantMxInject = !!(opts && opts.mxInject); // 可与 mxQuery 同用：注入妙想事实块但保留通用搜索
  if ((wantMxQuery || wantMxInject) && webSearch) {
    const q = (opts && String(opts.mxQuery || '').trim()) || extractUserQuery(messages);
    if (q) {
      let mxInjected = false;
      try {
        const mxr = await searchNewsToText(q.slice(0, 200), { maxItems: 8, maxChars: 6000 });
        if (mxr && mxr.ok && mxr.text && mxr.text.length >= 120) {
          messages = injectSearchResults(messages, mxr.text, '东方财富妙想AI（东财公告/研报/财经新闻）');
          mxInjected = true;
        }
      } catch (mxErr) {
        console.warn(`[mx-first] 妙想资讯获取失败（${wantMxQuery ? 'mxQuery' : 'mxInject'}），回退通用搜索：`, mxErr && mxErr.message);
      }
      // 妙想「抓取」与大模型「推理」是两个独立环节，必须分别捕获，
      // 否则 LLM 超时会被外层 mxErr 误报成「妙想资讯获取失败」，误导排查。
      if (mxInjected && wantMxQuery) {
        try {
          // 替换模式：妙想事实已注入 → 纯推理，不再走 enable_search
          const mxBody = buildRequestBody(provider, model, messages, { webSearch: false, noThinking: opts && opts.noThinking });
          return await callBudgeted(mxBody);
        } catch (llmErr) {
          console.warn(`[mx-first] 妙想资讯已注入，但大模型推理超时/失败，回退通用搜索：`, llmErr && llmErr.message);
          if (opts.__mctx) opts.__mctx.fallback = true; // [② 健康指标] 走了非首选通道 → degraded
          // 保留已注入的妙想事实，继续走下方通用搜索补全（不重复注入妙想）
        }
      }
      // 增强模式（wantMxInject）或 mxQuery 推理失败时，消息已带妙想事实块，继续走下方通用搜索补全
    }
  }

  // 外部搜索通道（mcp/volc/baidu）：先拿搜索结果，注入 prompt，模型纯推理（不带 enable_search）
  const searchMode = config.runtime.searchMode; // 调用时实时读取（状态唯一持有于 ai/config，禁止顶层解构快照）
  const channel = SEARCH_CHANNELS[searchMode];
  // 20260916c：外部通道集合。命中其中之一时，「搜索失败/无 Key」一律降级为纯推理，
  // 绝不静默升级到 LLM 内置 enable_search（即不绕过免费 MCP 额度自行上网，杜绝阿里云静默扣费）。
  const EXTERNAL_SEARCH_MODES = ['mcp', 'volc', 'baidu'];
  let externalSearchFailed = false;
  if (channel && webSearch && apiKey) {
    const searchKey = channel.getKey(apiKey);
    const usesExternal = EXTERNAL_SEARCH_MODES.includes(searchMode);
    if (!searchKey) {
      if (usesExternal) {
        console.warn(`[search:${searchMode}] 未配置该通道的 API Key，本次仅做纯推理（不开启联网搜索，避免绕过 MCP 自行上网）`);
        externalSearchFailed = true;
      } else {
        console.warn(`[search:${searchMode}] 未配置该通道的 API Key，本次回退内置 enable_search`);
      }
    } else {
      // 2026-11-30 第 05 条：S1-1（显式 searchQuery 优先，没给走兜底）+ S1-4（额度真拦截，与计数同一出口）+ S1-3（二轮）
      const usagePath = resolveUsagePath(opts);
      const limits = quotaLimits();
      try {
        const query = ((opts && opts.searchQuery) ? String(opts.searchQuery).trim() : '') || extractUserQueryFallback(messages);
        if (query) {
          const used = getUsageCount(usagePath);
          if (used >= limits.hard) {
            // 硬上限：一次检索都不发（500 是用户拍板的硬上限、不购超额，再发一次即 0.020 元/次实扣）。
            // 走既有的「外部通道失败 → 纯推理」出口（不新增出口，保持 callLLM 内 5 条预算约束出口不变）。
            console.warn(`[search-quota] 本月已用 ${used}/${limits.hard}（硬上限），本次不发起任何检索请求，降级纯推理（task=${(opts && opts.taskTag) || '-'}）`);
            if (opts && opts.__mctx) opts.__mctx.searchQuota = 'hard';
            messages = _markQuotaExhausted(messages, used, limits.hard);
            externalSearchFailed = true;
          } else {
            // ── 第07条 S3′ 步骤4：缓存命中短路（必须在 getUsageCount 之后、bumpUsageCount 之前）──
            // 命中时：不 bump 额度、不调 channel.run、不写 outbound，只写 logs/cache-YYYYMMDD.jsonl。
            // 白名单端点登记在 lib/searchCache.js；未登记（mcp/baidu）返回 null → 直通。
            const cacheSpec = searchCache.specForSearch(searchMode, {
              model: config.runtime.volcModel || DEFAULT_VOLC_MODEL,
              maxResults: 8,   // volcSearch 默认值，见 volcSearch.js:80
              maxChars: 8000,  // volcSearch 默认值，见 volcSearch.js:80
              query,
            });
            const allowRead = !!(cacheSpec
              && !(opts && opts.forceSearch)          // 步骤6：强刷开关
              && !searchCache.isBackoffOpen(cacheSpec.endpoint)); // 步骤7：退避窗口内直通
            let results = null;
            let cacheHit = false;
            let resultAsOf = 0;
            if (allowRead) {
              const h = searchCache.lookup(cacheSpec);
              if (h) {
                results = h.value;
                cacheHit = true;
                resultAsOf = h.ts;
                searchCache.logHit(cacheSpec.endpoint, cacheSpec.key, h.ageMs);
                console.log(`[search-cache] 命中 ${cacheSpec.endpoint}（age=${Math.round(h.ageMs / 1000)}s），不计额度、不发请求`);
              }
            }
            if (!cacheHit) {
              // 计数写入点（全项目唯一）：发请求之前就记账 —— 发了就算额度，失败也一样
              bumpUsageCount(usagePath);
              try {
                results = await channel.run(searchKey, query);
                if (cacheSpec) searchCache.noteSuccess(cacheSpec.endpoint);
              } catch (cacheErr) {
                if (cacheSpec) searchCache.noteFailure(cacheSpec.endpoint);
                throw cacheErr;
              }
            }
            // S1-3 二轮：仅当调用方声明 twoRound（估值/财报解读/异动归因/公司深度 4 类），且首轮偏弱、额度仍在软上限内
            // 命中缓存时不再补二轮：缓存里存的是上一次「首轮+二轮合并」后的完整结果。
            if (!cacheHit && opts && opts.twoRound && results && searchResultWeak(results)) {
              const usedAfterFirst = getUsageCount(usagePath);
              if (usedAfterFirst < limits.soft) {
                const gapQ = gapQuery(query, opts.twoRoundGap);
                console.log(`[search:2nd] 首轮偏弱（${String(results).length} 字 / ${countSearchCitations(results)} 条引用），补搜第 2 轮：${gapQ}`);
                try {
                  bumpUsageCount(usagePath);
                  const r2 = await channel.run(searchKey, gapQ);
                  if (r2 && String(r2).trim()) results = String(results) + '\n\n【第二轮补充检索】\n' + r2;
                } catch (e2) {
                  console.warn('[search:2nd] 第二轮检索失败，沿用首轮结果：', e2 && e2.message);
                }
              } else {
                console.warn(`[search:2nd] 二轮取消：本月已用 ${usedAfterFirst}/${limits.hard} ≥ 软上限 ${limits.soft}，本任务转单轮`);
                if (opts.__mctx) opts.__mctx.searchQuota = 'soft';
              }
            }
            // 缓存写入放在二轮合并之后：保证「首取」与「命中」返回同一份结果（golden 同构）
            if (!cacheHit && cacheSpec && results) searchCache.store(cacheSpec, results);
            if (results && results.trim()) {
              const augmented = injectSearchResults(messages, results, `${channel.label}（${channel.quota}）`,
                Object.assign({}, opts, { asOf: fmtAsOf(resultAsOf || Date.now()) }));
              const body = buildRequestBody(provider, model, augmented, { webSearch: false, noThinking: opts && opts.noThinking });
              return await callBudgeted(body);
            }
          }
        }
        // 要搜但没拿到结果：外部通道 → 降级纯推理；其余 → 保持原内置路径
        if (usesExternal) externalSearchFailed = true;
      } catch (searchErr) {
        console.warn(`[search:${searchMode}] 调用失败，本次仅做纯推理（不回退内置 enable_search，避免绕过 MCP 自行上网）：`, searchErr && searchErr.message);
        if (usesExternal) externalSearchFailed = true;
      }
    }
  }

  // 20260916c：外部通道失败/无 Key → 直接纯推理，绝不带 enable_search 自行上网
  if (externalSearchFailed) {
    if (opts.__mctx) opts.__mctx.fallback = true; // [② 健康指标] 外部搜索失败纯推理 → degraded
    const body = buildRequestBody(provider, model, messages, { webSearch: false, noThinking: opts && opts.noThinking });
    return await callBudgeted(body);
  }

  const body = buildRequestBody(provider, model, messages, { webSearch, noThinking: opts && opts.noThinking });
  try {
    return await callBudgeted(body);
  } catch (e) {
    // 部分模型（如 qwen3.7-plus 等多模态/新版模型）不支持联网搜索参数，
    // 400 时自动去掉 enable_search/tools 重试一次，避免「AI 归因失败: 400」。
    // 注意：仅对原本就要联网的调用做此回退；本地类（webSearch=false）不会触发 enable_search，跳过此逻辑
    if (!webSearch) throw e;
    const hasSearchParam = body.enable_search !== undefined || Array.isArray(body.tools);
    if (hasSearchParam && e.response && e.response.status === 400) {
      const retryBody = { ...body };
      delete retryBody.enable_search;
      delete retryBody.tools;
      if (opts.__mctx) opts.__mctx.fallback = true; // [② 健康指标] 400 去参重试 → degraded
      return await callBudgeted(retryBody);
    }
    throw e;
  }
}

// 按当前任务类型获取模型与联网开关：联网类用 modelWeb（启用 enable_search），本地类用 modelLocal（禁用）
// webSearch=false 时若未配置 modelLocal，自动降级到 modelWeb（保持功能可用，但会回退到联网）
function pickModelFor(cfg, kind) {
  if (kind === 'local') {
    return {
      model: cfg.modelLocal || cfg.modelWeb || '',
      webSearch: false,
      isLocal: !!cfg.modelLocal,
    };
  }
  // 默认/联网类
  return {
    model: cfg.modelWeb || '',
    webSearch: true,
    isLocal: false,
  };
}

// 本地文本摘要模型（20260903g，20261012 改跟随设置）：研报/公告/公司介绍/供应链这四类「文本总结」任务专用。
// qwen-math-turbo 等数学特化模型做中文摘要质量极差（复读同一句、中英混杂），
// 检测到 math 特化模型时自动改用「AI 模型设置」里的联网模型（通用模型，摘要质量合格）做纯推理，
// 不再写死具体型号（写死的模型一旦下线/无权限即全链路报错，20261011 qwen3-max-preview 事件教训）。
// 财报解读/股东户数等数字推理任务继续用 modelLocal（数学模型的本职）。
function pickLocalSummaryModel(cfg) {
  const base = pickModelFor(cfg, 'local');
  if (/math/i.test(base.model || '')) {
    return { model: cfg.modelWeb || base.model, webSearch: false, isLocal: true };
  }
  return base;
}

/**
 * 模型能力自学习（20260918b）
 * ----------------------------------------------------------------
 * 根因（2026-09-18 用户反馈「海天味业最大亮点/雷点无法获取数据」）：
 * 阿里百炼（DashScope 兼容模式）上部分模型与「非流式 + enable_search」不兼容，会让联网类 AI 功能瞬间失败：
 *   ① 仅支持流式：非流式请求直接 HTTP 400，message 形如
 *      "This model only support stream mode, please enable the stream parameter to access the model."
 *      （glm-4.5-air 实测；用户当日把「联网模型」改成该模型后即触发）；
 *   ② 不支持联网参数：带 enable_search 时以 SSE error 事件返回（HTTP 仍 200），message 形如
 *      "The parameters `enable_search` is not supported"；非流式下同样是 400。
 * 二者叠加时用户侧表现为「点 AI 生成亮点/雷点 → 5 秒内失败 → 概览卡片一直『尚未生成』」。
 * 兼容层策略：首见即记忆（进程内 Set）+ 当次立刻按正确姿势重发；下次调用一次成功，不再浪费请求。
 * 记忆仅存内存、不落盘（避免新增状态文件），重启后最多多花 1~2 次失败请求。
 * 隔离性：默认路径（非 stream-only 模型）请求体与历史完全一致，其他分析器零影响。
 */
const STREAM_ONLY_MODELS = new Set();     // 只接受 stream:true 的模型
const NO_SEARCH_PARAM_MODELS = new Set(); // 不接受 enable_search / tools 的模型
const NO_TEMPERATURE_MODELS = new Set();  // 20261104c：不接受 temperature（采样温度）参数的模型（kimi-k3 实测）

// 去掉 temperature（用于「模型不支持采样温度」的降级重发）
function _stripTemperature(body) {
  const b = Object.assign({}, body);
  delete b.temperature;
  return b;
}

// 去掉联网参数（用于「模型不支持 enable_search」的降级重发）
function _stripSearchParams(body) {
  const b = Object.assign({}, body);
  delete b.enable_search;
  delete b.tools;
  return b;
}

// 取「可读的响应体文本」，用于识别模型能力类错误
function _errText(e) {
  const d = e && e.response && e.response.data;
  if (d == null) return String((e && e.message) || '');
  if (typeof d === 'string') return d;
  try { return JSON.stringify(d); } catch (err) { return String((e && e.message) || ''); }
}

// 把 SSE 里的 error 归一化成「带 response(status=400) 的错误」，
// 让上游既有的「400 → 去掉 enable_search 重试」兜底逻辑可直接复用。
function _sseError(errorObj) {
  const msg = (errorObj && (errorObj.message || errorObj.code)) || '模型返回错误';
  const err = new Error(msg);
  err.isSseError = true;
  err.response = { status: 400, data: { error: errorObj } };
  return err;
}

// 解析 SSE（text/event-stream）响应体，按 OpenAI 兼容格式把 delta.content 拼回完整文本。
// ⚠️ 流式下模型的报错也走 SSE（HTTP 200 + data:{"error":{...}}），必须识别并抛错，
//    否则会被当成「正常但空」的回复而静默丢结果（比 400 更难排查）。
function _parseSseContent(raw) {
  const text = String(raw == null ? '' : raw);
  if (!/^\s*data:/m.test(text)) {
    // 个别网关即使 stream:true 仍返回整段 JSON：按非流式结构解析
    let j = null;
    try { j = JSON.parse(text.trim()); } catch (err) { /* 非 JSON，交由下方返回空串 */ }
    if (j && j.error) throw _sseError(j.error);
    const ch = j && j.choices && j.choices[0];
    const d = ch && (ch.message || ch.delta);
    return (d && d.content) || '';
  }
  let out = '';
  let errObj = null;
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith('data:')) continue;
    const payload = s.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let j = null;
    try { j = JSON.parse(payload); } catch (err) { continue; }
    if (j && j.error) { errObj = j.error; continue; }
    const ch = j && j.choices && j.choices[0];
    const d = ch && (ch.delta || ch.message);
    if (d && typeof d.content === 'string') out += d.content;
  }
  if (!out && errObj) throw _sseError(errObj);
  return out;
}

// 单次请求（内部使用）：useStream=true 时以流式发送并解析 SSE。
async function _postOnce(url, apiKey, body, effTimeout, useStream) {
  // 全局 fetch 是 axios 多填的 polyfill（follow-redirects），其内部 60s 默认超时忽略 AbortSignal / signal，
  // 且 axios 对 https:// 链接会自动选用 fetch 适配器从而丢弃 timeout 选项 → 请求会挂到 polyfill 的 60s 内部超时，
  // 且错误常被外层 try/catch 误判。因此：① 强制 adapter:'http'（http 适配器原生尊重 timeout）；
  // ② 再叠加一个真·Node 计时器兜底，无论适配器内部如何，到 effTimeout 必 reject，保证大模型慢/不通时快速失败。
  const reqBody = useStream ? Object.assign({}, body, { stream: true }) : body;
  let hardTimer = null;
  const hardTimeout = new Promise((_, reject) => {
    hardTimer = setTimeout(() => {
      const err = new Error('大模型请求超时（' + effTimeout + 'ms 无响应），请稍后重试');
      err.timeout = true;
      reject(err);
    }, effTimeout);
  });
  try {
    const resp = await Promise.race([
      axios.post(url, reqBody, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: effTimeout,
        adapter: 'http',
        // 流式必须显式 responseType:'text'：默认 'json' 会对 SSE 文本做 JSON.parse 失败而报错
        ...(useStream ? { responseType: 'text' } : {}),
      }),
      hardTimeout,
    ]);
    if (useStream) return _parseSseContent(resp.data);
    const msg = resp.data && resp.data.choices && resp.data.choices[0] && resp.data.choices[0].message;
    let content = msg && msg.content ? msg.content : '';
    if (!content && msg && msg.tool_calls) {
      content = msg.tool_calls.map((t) => JSON.stringify(t)).join('\n');
    }
    if (!content) content = JSON.stringify(resp.data).slice(0, 2000);
    return content;
  } catch (e) {
    if (e && e.timeout) throw e; // 我方硬超时（已含明确语义），原样抛出
    if (e && e.isSseError) throw e; // 流式错误已带 response(status 400)，原样抛出供能力学习识别
    const err = new Error('大模型请求失败（' + (e && e.message || 'unknown') + '）');
    err.timeout = (e && e.timeout) || (/timeout/i.test(String(e && e.message || '')));
    // 20260918b：保留响应体/状态码 —— 上游「400 → 去掉 enable_search 重试」的兜底依赖 e.response.status，
    // 此前被此处包装丢弃（response 未透传），导致该兜底形同虚设；同时让 UI 能展示服务端返回的真实原因
    //（而非只有一句「status code 400」）。
    err.response = (e && e.response) || undefined;
    err.status = (e && e.response && e.response.status) || undefined;
    err.cause = e;
    throw err;
  } finally {
    if (hardTimer) clearTimeout(hardTimer);
  }
}

/**
 * 调用大模型（能力自学习包装层）。对外契约不变：返回模型输出的纯文本。
 * 默认超时由 60000 放宽至 180000：本环境联网推理实测单股约 90s（偶发更慢），
 * 60s 会误杀正常请求（用户反馈的「个别股亮点/雷点长时间无法获取」即此因）。
 * @param {string} url
 * @param {string} apiKey
 * @param {Object} body      已由 buildRequestBody 组装好的请求体
 * @param {number} timeoutMs 单次请求硬超时（不传默认 180000）
 */
async function postLLM(url, apiKey, body, timeoutMs) {
  let effTimeout = timeoutMs || 180000;
  // [2-4] 思考开启时请求可能很慢，硬上限 30s，超时即取消（避免思考态长时间挂起）
  if (body && body.thinking && body.thinking.type === 'enabled') {
    effTimeout = Math.min(effTimeout, 30000);
  }
  const model = String((body && body.model) || '');
  let curBody = body;
  let useStream = STREAM_ONLY_MODELS.has(model);
  // 已记忆「不支持联网参数」的模型：先去掉 enable_search/tools，省掉一次必然失败的 400
  if (NO_SEARCH_PARAM_MODELS.has(model) && curBody && (curBody.enable_search !== undefined || curBody.tools)) {
    curBody = _stripSearchParams(curBody);
  }
  // 20261104c：已记忆「不支持采样温度」的模型：先去掉 temperature（kimi-k3 等传该参数直接 400）
  if (NO_TEMPERATURE_MODELS.has(model) && curBody && curBody.temperature !== undefined) {
    curBody = _stripTemperature(curBody);
  }
  // 最多 4 次尝试，每次「学到一个能力缺陷」就修正姿势后重试一次；无缺陷可学则立即抛出。
  // 用计数上限而非无限循环：即使服务端反复变更报错文案，也绝不会死循环/反复烧额度。
  let guard = 0;
  while (guard++ < 4) {
    try {
      return await _postOnce(url, apiKey, curBody, effTimeout, useStream);
    } catch (e) {
      const status = e && e.response && e.response.status;
      const text = _errText(e);
      // ① 仅支持流式（非流式 → 400）：记忆并改用流式重发
      if (!useStream && status === 400 && /only support stream mode/i.test(text)) {
        STREAM_ONLY_MODELS.add(model);
        console.warn(`[llm] 模型 ${model} 仅支持流式响应，已自动切换为 stream 模式（本次已重发，后续直接走流式）`);
        useStream = true;
        continue;
      }
      // ② 不支持 enable_search/tools（流式下以 SSE error 归一化为 400）：记忆并去掉联网参数重发
      if (curBody && (curBody.enable_search !== undefined || curBody.tools) && status === 400 && /enable_search|not support/i.test(text)) {
        NO_SEARCH_PARAM_MODELS.add(model);
        console.warn(`[llm] 模型 ${model} 不支持联网搜索参数，已自动降级为「纯推理 + 外部资讯注入」（本次已重发，后续直接降级）`);
        curBody = _stripSearchParams(curBody);
        continue;
      }
      // ③ 20261104c（用户报障：AI 解读生成失败——kimi-k3 不支持 temperature）：不支持采样温度参数
      //    （InternalError.Algo.InvalidParameter: Parameter 'temperature'=0.3 is not supported）：记忆并去掉 temperature 重发
      if (curBody && curBody.temperature !== undefined && status === 400 && /temperature/i.test(text) && /not supported|invalidparameter/i.test(text)) {
        NO_TEMPERATURE_MODELS.add(model);
        console.warn(`[llm] 模型 ${model} 不支持 temperature 采样参数，已自动剔除后重发（本次已重发，后续请求直接不带该参数）`);
        curBody = _stripTemperature(curBody);
        continue;
      }
      throw e;
    }
  }
  throw new Error(`模型 ${model} 的能力兼容重试次数超限（已尝试 4 次）`);
}

function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

// 本地上下文长度预算（字符）：qwen-math-turbo 输入上限仅 3072 tokens（约 3000 汉字），
// 装不下「system prompt + 近8期结构化表 + 同期 PDF 节选」；超预算时升级为 modelWeb（不开联网）。
const LOCAL_CTX_CHAR_BUDGET = { 'qwen-math-turbo': 3000, 'qwen-math-plus': 3000 };
const DEFAULT_LOCAL_CTX_CHAR_BUDGET = 6000;

// 小上下文防御（与财报解读同规则）：本地上下文超出 modelLocal 输入预算时，
// 升级为 modelWeb（仍不开联网，属于本地数据推理）；无 modelWeb 可升级则原样继续。
function guardCtxBudget(cfg, modelPick, ctxLen, tag, symbol) {
  const budget = LOCAL_CTX_CHAR_BUDGET[String(modelPick.model || '').toLowerCase()] || DEFAULT_LOCAL_CTX_CHAR_BUDGET;
  if (ctxLen <= budget) return modelPick;
  if (cfg.modelWeb && cfg.modelWeb !== modelPick.model) {
    console.log(`[${tag}] ${symbol} 本地上下文约 ${ctxLen} 字超出 ${budget} 预算，升级为 modelWeb（不联网）：${cfg.modelWeb}`);
    return { model: cfg.modelWeb, webSearch: false, isLocal: false };
  }
  console.warn(`[${tag}] ${symbol} 本地上下文约 ${ctxLen} 字超预算且无 modelWeb 可升级，仍用本地模型继续`);
  return modelPick;
}

module.exports = {
  buildRequestBody,
  isNoSearchModel,
  extractSources,
  extractUserQuery,
  extractUserQueryFallback,
  injectSearchResults,
  SEARCH_CHANNELS,
  callLLM,
  assertActiveProvider,
  assertKnownModel,
  classifyModelFailure,
  pickModelFor,
  pickLocalSummaryModel,
  postLLM,
  createBudget,
  extractJson,
  guardCtxBudget,
  LOCAL_CTX_CHAR_BUDGET,
  DEFAULT_LOCAL_CTX_CHAR_BUDGET,
  // 2026-11-30 第 05 条：额度护栏 / 兜底函数（供离线单测，T1 靠 opts.usagePath 做数据隔离）
  extractUserQueryFallback,
  USAGE_FILE_DEFAULT,
  QUOTA_DEFAULTS,
  currentMonthKey,
  resolveUsagePath,
  readUsageDb,
  getUsageCount,
  bumpUsageCount,
  quotaLimits,
  searchResultWeak,
  gapQuery,
};
