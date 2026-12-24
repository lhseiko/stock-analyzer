/**
 * lib/ai/config.js —— aiAugment 领域子模块：常量、配置读写与全部模块级状态的唯一持有者
 * ----------------------------------------------------------------
 * 由 lib/aiAugment.js 拆分而来（202609 拆分重构）：
 *   - 目录层级 +1：DATA_DIR/PROMPTS_DIR 的 path.join 相对层级同步改为 ('..','..')，
 *     最终字符串与拆分前逐字节一致（data/ai_config.json、data/ai_cache 等路径不变）。
 *   - 原模块级可变状态 gSearchMode/gVolcKey/gVolcModel/gBaiduKey 收拢为 runtime 对象
 *     （唯一一份进程内生效状态，引用语义不变）；消费方必须在调用时实时读取
 *     config.runtime.xxx，禁止模块顶层解构值快照。
 *   - _promptCache（提示词文件 mtime 缓存）本文件唯一持有，不导出。
 *
 * 配置字段（data/ai_config.json）：
 *   provider           服务商（volc/qwen/glm/openai；空配置默认 qwen/阿里百炼）
 *   apiKey             API Key（仅本机；随 provider 分桶，volc 桶空时复用 volcApiKey）
 *   modelWeb           联网模型 — 用于需外部检索的 AI 任务（联网由 searchMode 通道负责）
 *   modelLocal         本地模型（不联网）— 用于分析本地数据库/财报文本/已抓取数据等纯推理任务
 *   modelBackup        备用模型（同服务商）— 联网/本地模型都不可用时自动兜底重试；留空表示不使用（保留原值）
 *                      随 provider 分桶，切换服务商时与另两个模型一起切换（20261127f）
 *   useCustomProtocol  必须 true；让 WorkBuddy 直连当前服务商 API（现为阿里百炼 DashScope），不消耗 WorkBuddy 积分
 *   searchMode         联网搜索方式（默认 builtin，留作回退）：
 *                        'builtin' 模型内置 enable_search — 无免费额度；仅对支持该参数的服务商生效，火山下不联网
 *                        'mcp'     阿里百炼联网搜索 MCP — 前 2000 次调用免费（一次性总额度、不重置），超出 ≈0.029 元/次
 *                        'volc'    火山引擎豆包搜索 — 每月 500 次免费（每月 1 日重置），超出 0.020 元/次
 *                        'baidu'   百度千帆 AI 搜索 MCP — 每日 100 次免费（每日重置，≈3000 次/月），超出 ≈0.008 元/次
 *                      volc/baidu 属「周期性重置」额度，本工作台当前用量（≈400 次/月）下可长期免费，优先使用。
 *   volcApiKey         火山方舟 Ark API Key（searchMode='volc' 时使用；留空则回退 builtin）
 *   volcModel          火山豆包模型 ID（默认 doubao-seed-2-1-pro-260915）。
 *                      注意：必须填带版本后缀的模型 ID，控制台展示名 Doubao-Seed-2.1-pro 在 API 侧不存在（实测 NotFound）。
 *   baiduApiKey        百度千帆 API Key（searchMode='baidu' 时使用；留空则回退 builtin）
 *
 * API Key 仅保存在本机 data/ai_config.json，不会上传。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getAliMcpQuotaState } = require('../webSearchMcp'); // 阿里百炼(一次性2000次,本地计数保险)，publicConfig 展示额度

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'ai_config.json');
// [第73条 M5] 缓存目录支持环境变量覆盖（SA_AI_CACHE_DIR）：
//   守卫/夹具全部指向 os.tmpdir()，保证施工与测试对真实 data/ai_cache 零写入；
//   未设该环境变量时路径与拆分前逐字节一致（默认行为零变化）。
//   只覆盖 CACHE_DIR，不覆盖 DATA_DIR/CONFIG_PATH——避免测试误读到别的配置文件。
const _CACHE_DIR_ENV = process.env.SA_AI_CACHE_DIR && String(process.env.SA_AI_CACHE_DIR).trim();
const CACHE_DIR = _CACHE_DIR_ENV ? path.resolve(_CACHE_DIR_ENV) : path.join(DATA_DIR, 'ai_cache');
const IMG_DIR = path.join(CACHE_DIR, 'img');
// 补全结果磁盘缓存：默认 7 天，省额度；超过后点「一键补全/重新搜索」会重新联网；
// 前端打开个股页时会通过只读接口直接读取已存缓存（不限 TTL），实现「一次搜索、长期留存」。
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// 半静态内容 TTL 30 天（20260903f 降费）：研报/公告/公司介绍/供应链这类总结时效性弱，
// 30 天内直接复用；本地事实模式下另有「事实锚点」保鲜——事实没变就永不重推。
const SEMI_STATIC_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// 估值大模型：系统提示词从项目内 prompts/ 目录读取（改提示词无需动代码）
const PROMPTS_DIR = path.join(__dirname, '..', '..', 'prompts');
const _promptCache = {};
function loadPromptFile(name) {
  const fp = path.join(PROMPTS_DIR, name);
  let entry = _promptCache[name];
  try {
    const st = fs.statSync(fp);
    if (!entry || entry.mtime !== st.mtimeMs) {
      entry = { mtime: st.mtimeMs, content: fs.readFileSync(fp, 'utf8') };
      _promptCache[name] = entry;
    }
  } catch (e) {
    if (!entry) entry = { mtime: 0, content: '你是专注 A 股上市公司的估值分析师，给出内在价值区间、当前贵贱判断与安全边际，并标注数据来源与日期。' };
    _promptCache[name] = entry;
  }
  return entry.content;
}

const PROVIDERS = {
  qwen: {
    label: '通义千问',
    url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    defModel: 'qwen-plus',  // 20261012：未配置时的兜底默认。原 qwen-max 在本账号实测 403（无权限），qwen-plus 实测 200 可用
    search: 'enable_search',
  },
  glm: {
    label: '智谱 GLM',
    url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    defModel: 'glm-4-plus',
    search: 'tool',
  },
  openai: {
    label: 'OpenAI',
    url: 'https://api.openai.com/v1/chat/completions',
    defModel: 'gpt-4o-mini',
    search: 'none',
  },
  // 20261126b：火山方舟（豆包）作为对话服务商。
  // 联网由外部检索通道（searchMode=volc/mcp/baidu）负责「先搜后注入」，模型侧不附加联网参数，
  // 故 search='none'；请与 searchMode='volc' 搭配，否则联网类任务会退化为纯推理。
  // 模型 ID 必须带版本后缀：控制台展示名 Doubao-Seed-2.1-pro 在 API 侧不存在（实测 NotFound）。
  volc: {
    label: '火山方舟豆包',
    url: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
    defModel: 'doubao-seed-2-1-pro-260915',
    search: 'none',
  },
};

function ensureDirs() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
    if (!fs.existsSync(IMG_DIR)) fs.mkdirSync(IMG_DIR, { recursive: true });
  } catch {}
}

// 联网搜索方式白名单（默认 builtin 留作回退）
const SEARCH_MODES = ['builtin', 'mcp', 'volc', 'baidu'];
function normSearchMode(mode) {
  return SEARCH_MODES.includes(mode) ? mode : 'builtin';
}

// 20261223 第129条：用户要求保持阿里百炼，空配置默认改为 qwen（取代 20261127c 的火山默认口径）。
// 注意：这只影响「无配置」的兜底，已有配置里的 provider 字段优先。
const EMPTY_CONFIG = {
  provider: 'qwen', apiKey: '', modelWeb: '', modelLocal: '', modelBackup: '',
  searchMode: 'builtin', volcApiKey: '', volcModel: '', baiduApiKey: '',
  useCustomProtocol: true,
};

// 20261126b：按服务商分桶（profiles[provider] = { apiKey, modelWeb, modelLocal }）。
// 目的：切服务商只改 provider 一个字段，各家 Key 与模型名各自保留 → 切换服务商是一步操作。
// 兼容旧格式：顶层 apiKey/modelWeb/modelLocal 自动归入当时的 provider 桶。
// 纯函数（不读写盘），供 saveConfig 与单测复用。
function migrateLegacyConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  // 20261223 第129条：缺省/非法 provider 回落阿里百炼 qwen（取代 20261127c 的 volc 回落口径）
  let provider = c.provider || 'qwen';
  if (!PROVIDERS[provider]) provider = 'qwen';
  const src = (c.profiles && typeof c.profiles === 'object') ? c.profiles : null;
  const profiles = {};
  for (const k of Object.keys(PROVIDERS)) {
    const p = (src && src[k]) || {};
    profiles[k] = {
      apiKey: p.apiKey || '',
      modelWeb: p.modelWeb || '',
      modelLocal: p.modelLocal || '',
      modelBackup: p.modelBackup || '',
    };
  }
  if (!src) {
    // 旧格式迁移：把顶层四字段归入当时使用的 provider 桶（其余桶留空，切过去时用户自行填一次）
    profiles[provider] = {
      apiKey: c.apiKey || '',
      modelWeb: c.modelWeb || c.model || '',
      modelLocal: c.modelLocal || '',
      modelBackup: c.modelBackup || '',
    };
  }
  return {
    provider,
    profiles,
    searchMode: normSearchMode(c.searchMode),
    volcApiKey: c.volcApiKey || '',
    volcModel: c.volcModel || '',
    baiduApiKey: c.baiduApiKey || '',
    useCustomProtocol: true,
  };
}

function flattenProfile(norm) {
  const provider = norm.provider;
  const p = norm.profiles[provider] || { apiKey: '', modelWeb: '', modelLocal: '', modelBackup: '' };
  return {
    provider,
    // 火山：对话与联网搜索是同一把 Ark Key，桶里没存时复用 volcApiKey，避免让用户填两遍
    apiKey: p.apiKey || (provider === 'volc' ? norm.volcApiKey : ''),
    modelWeb: p.modelWeb || '',
    modelLocal: p.modelLocal || '',
    modelBackup: p.modelBackup || '',
    searchMode: norm.searchMode,
    volcApiKey: norm.volcApiKey,
    volcModel: norm.volcModel,
    baiduApiKey: norm.baiduApiKey,
    useCustomProtocol: true,
    profiles: norm.profiles,
  };
}

function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) return flattenProfile(migrateLegacyConfig({}));
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return flattenProfile(migrateLegacyConfig(raw));
  } catch {
    return flattenProfile(migrateLegacyConfig({}));
  }
}

// 进程内生效的搜索方式与各厂商凭据（避免每次 callLLM 都读盘）。
// 唯一一份可变状态（原 gSearchMode/gVolcKey/gVolcModel/gBaiduKey 四个 let 收拢为一个对象，引用语义不变）。
// 20261126b：新增 provider —— 供搜索通道判断「主 Key 是哪家的」。
// 阿里 MCP 只认百炼 Key，跨服务商复用主 Key 会 401 并静默降级，故需要暴露当前 provider。
const runtime = { provider: '', searchMode: 'builtin', volcKey: '', volcModel: '', baiduKey: '' };
function setSearchMode(mode) {
  runtime.searchMode = normSearchMode(mode);
}
function setSearchCreds(c) {
  runtime.volcKey = (c && c.volcApiKey) || '';
  runtime.volcModel = (c && c.volcModel) || '';
  runtime.baiduKey = (c && c.baiduApiKey) || '';
}

function _sha256Text(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }
function _localYmd(d) {
  const p = (n) => String(n).padStart(2, '0');
  return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate());
}
function saveConfig(cfg, opts) {
  const o = opts || {};
  ensureDirs();
  const configPath = o.configPath ? path.resolve(o.configPath) : CONFIG_PATH;
  const logsDir = o.logsDir ? path.resolve(o.logsDir) : path.join(__dirname, '..', '..', 'logs');
  const beforeText = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  let raw = {};
  try { if (beforeText) raw = JSON.parse(beforeText); } catch { raw = {}; }
  const hadVolcModel = Object.prototype.hasOwnProperty.call(raw || {}, 'volcModel');
  const cur = migrateLegacyConfig(raw);
  const provider = (cfg && cfg.provider && PROVIDERS[cfg.provider]) ? cfg.provider : cur.provider;
  // Key/模型类字段：传空表示「不修改该桶的旧值」（前端只回显 hasKey，不回显明文）
  const keep = (v, old) => (v && String(v).trim() ? String(v).trim() : (old || ''));
  const curProf = cur.profiles[provider] || { apiKey: '', modelWeb: '', modelLocal: '', modelBackup: '' };
  const profiles = {
    ...cur.profiles,
    [provider]: {
      apiKey: keep(cfg.apiKey, curProf.apiKey),
      modelWeb: keep(cfg.modelWeb, curProf.modelWeb),
      modelLocal: keep(cfg.modelLocal, curProf.modelLocal),
      modelBackup: keep(cfg.modelBackup, curProf.modelBackup),
    },
  };
  const warnings = [];
  const warningCodes = [];
  const pushWarn = (code, msg) => { warningCodes.push(code); warnings.push(msg + '（' + code + '）'); };
  let nextVolcModel;
  if (provider === 'volc') {
    nextVolcModel = (cfg.volcModel && String(cfg.volcModel).trim())
      ? String(cfg.volcModel).trim()
      : ((profiles.volc && profiles.volc.modelWeb) || cur.volcModel);
  } else {
    // 第130条 S4：非 volc 保存忽略入参 volcModel，保留休眠值；字段缺失保持缺失，不用默认/modelWeb 补写
    if (cfg && Object.prototype.hasOwnProperty.call(cfg, 'volcModel')) {
      const inVal = cfg.volcModel == null ? '' : String(cfg.volcModel).trim();
      if (inVal && inVal !== String(cur.volcModel || '').trim()) {
        pushWarn('volc_model_ignored_for_non_volc', 'volcModel 已忽略：当前服务商非 volc，保留休眠火山模型原值');
      }
    }
    if (hadVolcModel) nextVolcModel = cur.volcModel;
  }
  const next = {
    provider,
    profiles,
    searchMode: normSearchMode(cfg.searchMode !== undefined ? cfg.searchMode : cur.searchMode),
    volcApiKey: keep(cfg.volcApiKey, cur.volcApiKey),
    baiduApiKey: keep(cfg.baiduApiKey, cur.baiduApiKey),
    useCustomProtocol: true,
  };
  if (provider === 'volc' || hadVolcModel) next.volcModel = nextVolcModel;
  const text = JSON.stringify(next, null, 2);
  // 第130条 S4：临时文件 + rename 原子写；失败清理临时文件且原文件不变
  const tmpPath = configPath + '.tmp-' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
  try {
    fs.writeFileSync(tmpPath, text, 'utf8');
    const renameFn = typeof o.renameSync === 'function' ? o.renameSync : fs.renameSync;
    renameFn(tmpPath, configPath);
  } catch (e) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
    throw e;
  }
  if (!o.configPath || path.resolve(configPath) === path.resolve(CONFIG_PATH)) {
    setSearchMode(next.searchMode); // 立即让在跑的进程生效
    setSearchCreds(next);
    runtime.provider = provider; // 切换服务商后同步，供搜索通道判断主 Key 归属
  }
  // 审计 jsonl：仅字段名/sha/时间/warning 码，绝不写 Key/token/密码/config 原文
  try {
    fs.mkdirSync(logsDir, { recursive: true });
    const changedFields = [];
    const keys = new Set([...Object.keys(raw || {}), ...Object.keys(next)]);
    for (const k of keys) {
      if (JSON.stringify(raw ? raw[k] : undefined) !== JSON.stringify(next[k])) changedFields.push(k);
    }
    const nowD = o.now ? new Date(o.now) : new Date();
    const rec = {
      ts: nowD.toISOString(), provider, changedFields,
      before_sha256: _sha256Text(beforeText), after_sha256: _sha256Text(text),
      warning_codes: warningCodes.slice()
    };
    const auditFile = path.join(logsDir, 'ai-config-audit-' + _localYmd(nowD) + '.jsonl');
    fs.appendFileSync(auditFile, JSON.stringify(rec) + '\n', 'utf8');
  } catch (e) {
    pushWarn('audit_write_failed', '配置已保存，但审计日志写入失败：' + (e && e.message ? e.message : String(e)));
  }
  return { config: publicConfig(flattenProfile(migrateLegacyConfig(next))), warnings, warning_codes: warningCodes };
}

function publicConfig(c) {
  // 20261126b：给前端返回各服务商的「是否已存 Key + 模型名」摘要，
  // 供切换服务商时自动带出该家的配置（不回传任何 Key 明文）。
  const profiles = {};
  for (const k of Object.keys(PROVIDERS)) {
    const p = (c.profiles && c.profiles[k]) || { apiKey: '', modelWeb: '', modelLocal: '', modelBackup: '' };
    profiles[k] = {
      label: PROVIDERS[k].label,
      defModel: PROVIDERS[k].defModel,
      hasKey: !!p.apiKey,
      modelWeb: p.modelWeb || '',
      modelLocal: p.modelLocal || '',
      modelBackup: p.modelBackup || '',
    };
  }
  return {
    provider: c.provider || 'qwen',
    hasKey: !!c.apiKey,
    modelWeb: c.modelWeb || '',
    modelLocal: c.modelLocal || '',
    modelBackup: c.modelBackup || '',
    // 最近一次备用兜底的分类提示（内存态，重启清空），供 AI 设置弹窗展示
    lastBackupFallback: runtime.lastBackupFallback || null,
    searchMode: normSearchMode(c.searchMode),
    hasVolcKey: !!c.volcApiKey,
    volcModel: c.volcModel || '',
    hasBaiduKey: !!c.baiduApiKey,
    // 20260903r：阿里 MCP 免费额度本地计数（前端设置弹窗展示「已用 X/2000」）
    mcpQuota: getAliMcpQuotaState(),
    useCustomProtocol: true,
    profiles,
  };
}

// 模块加载时从已存配置初始化搜索方式与凭据（服务重启后保持一致）
try {
  const _c = loadConfig();
  setSearchMode(_c.searchMode);
  setSearchCreds(_c);
  runtime.provider = _c.provider || '';
} catch (_) {}

module.exports = {
  UA,
  DATA_DIR,
  CONFIG_PATH,
  CACHE_DIR,
  IMG_DIR,
  CACHE_TTL_MS,
  SEMI_STATIC_TTL_MS,
  PROMPTS_DIR,
  loadPromptFile,
  PROVIDERS,
  ensureDirs,
  SEARCH_MODES,
  normSearchMode,
  EMPTY_CONFIG,
  loadConfig,
  migrateLegacyConfig,
  flattenProfile,
  runtime,
  setSearchMode,
  setSearchCreds,
  saveConfig,
  publicConfig,
};
