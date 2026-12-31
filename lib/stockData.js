/**
 * Stock Data Fetcher
 * Supports Chinese A-shares, HK stocks, US stocks
 * Uses Tencent API for real-time quotes, Eastmoney API for history & fundamentals
 */
const axios = require('axios');
const iconv = require('iconv-lite');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { localDate, localCompact, localDateFromTs } = require('./localDate');
const { REPORTS, fetchReport } = require('./emDataCenter');
const { getKlineJson } = require('./tklineHost');            // 20261021g 腾讯K线主机族降级
const { isTradingDay } = require('./cnTradingCalendar');  // 20261009 开盘日实时性守门：判断今日是否交易日
const { KLINE_CHAINS, pickDailyBars } = require('./klineChain');
const { getUs10yYield } = require('./usTreasury');        // 20261021a 美债10年期收益率（美国指数行追加卡，日线）
const { markDegraded } = require('./requestLogger');      // [20261111f] P2-2 降级埋点：主源失败→备源接管时标记 degraded（无请求上下文时静默忽略）
const thsDailyCache = require('./thsDailyCache');         // 20261022f 同花顺日K原始响应本地缓存（避开 all.js 502 限流）
const execFileAsync = promisify(execFile);

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// ---- 申万行业层级解析（从名称后缀 Ⅰ/Ⅱ/Ⅲ 识别 + 常见无后缀名兜底）----
const SW_LEVEL_MAP = { 'Ⅰ': '一级', 'Ⅱ': '二级', 'Ⅲ': '三级' };
// 申万行业层级字典（行业名 → 一级/二级/三级）
// 数据来源：申万宏源 2021 版行业分类（乐咕乐股 legulegu 权威分类树，2026-09 抓取），
// 覆盖东财「行业板块」全部名称（含去 Ⅱ/Ⅲ 后缀的基础名兜底），共 553 条。
// 东财板块名先按 Ⅰ/Ⅱ/Ⅲ 后缀解析，再落到本字典兜底。
const SW_NAME_LEVEL = {
  // 申万一级（32）
  '交通运输': '一级', '传媒': '一级', '公用事业': '一级', '农林牧渔': '一级', '医药生物': '一级', '商贸零售': '一级', '国防军工': '一级', '基础化工': '一级',
  '家用电器': '一级', '建筑材料': '一级', '建筑装饰': '一级', '房地产': '一级', '有色金属': '一级', '机械设备': '一级', '汽车': '一级', '煤炭': '一级',
  '环保': '一级', '电力设备': '一级', '电子': '一级', '石油石化': '一级', '社会服务': '一级', '纺织服饰': '一级', '综合': '一级', '综合金融': '一级',
  '美容护理': '一级', '计算机': '一级', '轻工制造': '一级', '通信': '一级', '钢铁': '一级', '银行': '一级', '非银金融': '一级', '食品饮料': '一级',
  // 申万二级（172）
  'IT服务': '二级', 'IT服务Ⅱ': '二级', '一般零售': '二级', '专业工程': '二级', '专业服务': '二级', '专业连锁': '二级', '专业连锁Ⅱ': '二级', '专用设备': '二级',
  '个护用品': '二级', '中药': '二级', '中药Ⅱ': '二级', '乘用车': '二级', '互联网电商': '二级', '休闲食品': '二级', '体育': '二级', '体育Ⅱ': '二级',
  '保险': '二级', '保险Ⅱ': '二级', '元件': '二级', '光伏设备': '二级', '光学光电子': '二级', '其他家电': '二级', '其他家电Ⅱ': '二级', '其他电子': '二级',
  '其他电子Ⅱ': '二级', '其他电源设备': '二级', '其他电源设备Ⅱ': '二级', '养殖业': '二级', '军工电子': '二级', '军工电子Ⅱ': '二级', '农业综合': '二级', '农业综合Ⅱ': '二级',
  '农产品加工': '二级', '农化制品': '二级', '农商行': '二级', '农商行Ⅱ': '二级', '冶钢原料': '二级', '出版': '二级', '动物保健': '二级', '动物保健Ⅱ': '二级',
  '包装印刷': '二级', '化妆品': '二级', '化学制品': '二级', '化学制药': '二级', '化学原料': '二级', '化学纤维': '二级', '医疗器械': '二级', '医疗服务': '二级',
  '医疗美容': '二级', '医药商业': '二级', '半导体': '二级', '厨卫电器': '二级', '商用车': '二级', '国有大型银行': '二级', '国有大型银行Ⅱ': '二级', '地面兵装': '二级',
  '地面兵装Ⅱ': '二级', '城商行': '二级', '城商行Ⅱ': '二级', '基础建设': '二级', '塑料': '二级', '多元金融': '二级', '家居用品': '二级', '家电零部件': '二级',
  '家电零部件Ⅱ': '二级', '小家电': '二级', '小金属': '二级', '工业金属': '二级', '工程咨询服务': '二级', '工程咨询服务Ⅱ': '二级', '工程机械': '二级', '广告营销': '二级',
  '影视院线': '二级', '房地产开发': '二级', '房地产服务': '二级', '房屋建设': '二级', '房屋建设Ⅱ': '二级', '摩托车及其他': '二级', '教育': '二级', '数字媒体': '二级',
  '文娱用品': '二级', '旅游及景区': '二级', '旅游零售': '二级', '旅游零售Ⅱ': '二级', '普钢': '二级', '服装家纺': '二级', '林业': '二级', '林业Ⅱ': '二级',
  '橡胶': '二级', '水泥': '二级', '汽车服务': '二级', '汽车零部件': '二级', '油服工程': '二级', '油气开采': '二级', '油气开采Ⅱ': '二级', '消费电子': '二级',
  '渔业': '二级', '游戏': '二级', '游戏Ⅱ': '二级', '炼化及贸易': '二级', '焦炭': '二级', '焦炭Ⅱ': '二级', '煤炭开采': '二级', '照明设备': '二级',
  '照明设备Ⅱ': '二级', '燃气': '二级', '燃气Ⅱ': '二级', '物流': '二级', '特钢': '二级', '特钢Ⅱ': '二级', '环保设备': '二级', '环保设备Ⅱ': '二级',
  '环境治理': '二级', '玻璃玻纤': '二级', '生物制品': '二级', '电力': '二级', '电子化学品': '二级', '电子化学品Ⅱ': '二级', '电机': '二级', '电机Ⅱ': '二级',
  '电池': '二级', '电网设备': '二级', '电视广播': '二级', '电视广播Ⅱ': '二级', '白色家电': '二级', '白酒': '二级', '白酒Ⅱ': '二级', '种植业': '二级',
  '纺织制造': '二级', '综合Ⅱ': '二级', '股份制银行': '二级', '股份制银行Ⅱ': '二级', '能源金属': '二级', '自动化设备': '二级', '航天装备': '二级', '航天装备Ⅱ': '二级',
  '航海装备': '二级', '航海装备Ⅱ': '二级', '航空机场': '二级', '航空装备': '二级', '航空装备Ⅱ': '二级', '航运港口': '二级', '装修建材': '二级', '装修装饰': '二级',
  '装修装饰Ⅱ': '二级', '计算机设备': '二级', '证券': '二级', '证券Ⅱ': '二级', '调味发酵品': '二级', '调味发酵品Ⅱ': '二级', '贵金属': '二级', '贸易': '二级',
  '贸易Ⅱ': '二级', '轨交设备': '二级', '轨交设备Ⅱ': '二级', '软件开发': '二级', '通信服务': '二级', '通信设备': '二级', '通用设备': '二级', '造纸': '二级',
  '酒店餐饮': '二级', '金属新材料': '二级', '铁路公路': '二级', '非白酒': '二级', '非金属材料': '二级', '非金属材料Ⅱ': '二级', '风电设备': '二级', '食品加工': '二级',
  '饮料乳品': '二级', '饰品': '二级', '饲料': '二级', '黑色家电': '二级',
  // 申万三级（349）
  'IT服务Ⅲ': '三级', 'LED': '三级', '专业出版': '三级', '专业连锁Ⅲ': '三级', '个护小家电': '三级', '中药Ⅲ': '三级', '中间产品及消费品供应链服务': '三级', '乳制品': '三级',
  '乳品': '三级', '产业地产': '三级', '人力资源服务': '三级', '人工景区': '三级', '仓储物流': '三级', '仪器仪表': '三级', '会展服务': '三级', '住宅开发': '三级',
  '体外诊断': '三级', '体育Ⅲ': '三级', '保健品': '三级', '保险Ⅲ': '三级', '信托': '三级', '光伏主材': '三级', '光伏加工设备': '三级', '光伏发电': '三级',
  '光伏电池组件': '三级', '光伏辅材': '三级', '光学元件': '三级', '公交': '三级', '公路货运': '三级', '其他专业工程': '三级', '其他专业服务': '三级', '其他专用设备': '三级',
  '其他传媒': '三级', '其他养殖': '三级', '其他农产品加工': '三级', '其他化学制品': '三级', '其他化学原料': '三级', '其他化学纤维': '三级', '其他医疗服务': '三级', '其他塑料制品': '三级',
  '其他家居用品': '三级', '其他家电Ⅲ': '三级', '其他小金属': '三级', '其他建材': '三级', '其他数字媒体': '三级', '其他橡胶制品': '三级', '其他汽车零部件': '三级', '其他生物制品': '三级',
  '其他电子Ⅲ': '三级', '其他电源设备Ⅲ': '三级', '其他石化': '三级', '其他种植业': '三级', '其他纺织': '三级', '其他能源发电': '三级', '其他自动化设备': '三级', '其他计算机设备': '三级',
  '其他运输设备': '三级', '其他通信设备': '三级', '其他通用设备': '三级', '其他酒类': '三级', '其他金属新材料': '三级', '其他食品': '三级', '其他饰品': '三级', '其他黑色家电': '三级',
  '军工电子Ⅲ': '三级', '农业综合Ⅲ': '三级', '农商行Ⅲ': '三级', '农用机械': '三级', '农药': '三级', '冰洗': '三级', '冶钢辅料': '三级', '分立器件': '三级',
  '制冷空调设备': '三级', '动力煤': '三级', '动漫': '三级', '动物保健Ⅲ': '三级', '化妆品制造及其他': '三级', '化学制剂': '三级', '化学工程': '三级', '医疗研发外包': '三级',
  '医疗耗材': '三级', '医疗设备': '三级', '医美服务': '三级', '医美耗材': '三级', '医药流通': '三级', '医院': '三级', '半导体材料': '三级', '半导体设备': '三级',
  '卫浴制品': '三级', '卫浴电器': '三级', '印制电路板': '三级', '印刷': '三级', '印刷包装机械': '三级', '印染': '三级', '原料药': '三级', '原材料供应链服务': '三级',
  '厨房小家电': '三级', '厨房电器': '三级', '合成树脂': '三级', '品牌化妆品': '三级', '品牌消费电子': '三级', '商业地产': '三级', '商业物业经营': '三级', '商用载客车': '三级',
  '商用载货车': '三级', '啤酒': '三级', '园林工程': '三级', '固废治理': '三级', '国有大型银行Ⅲ': '三级', '国际工程': '三级', '图片媒体': '三级', '地面兵装Ⅲ': '三级',
  '垂直应用软件': '三级', '城商行Ⅲ': '三级', '培训教育': '三级', '基建市政工程': '三级', '基础软件': '三级', '塑料包装': '三级', '复合肥': '三级', '多业态零售': '三级',
  '大众出版': '三级', '大宗用纸': '三级', '大气治理': '三级', '娱乐用品': '三级', '学历教育': '三级', '安防设备': '三级', '定制家居': '三级', '宠物食品': '三级',
  '家电零部件Ⅲ': '三级', '家纺': '三级', '工控设备': '三级', '工程咨询服务Ⅲ': '三级', '工程机械器件': '三级', '工程机械整机': '三级', '广告媒体': '三级', '底盘与发动机系统': '三级',
  '彩电': '三级', '影视动漫制作': '三级', '快递': '三级', '成品家居': '三级', '房产租赁经纪': '三级', '房地产综合服务': '三级', '房屋建设Ⅲ': '三级', '摩托车': '三级',
  '改性塑料': '三级', '教育出版': '三级', '教育运营及其他': '三级', '数字芯片设计': '三级', '文化用品': '三级', '文字媒体': '三级', '旅游综合': '三级', '旅游零售Ⅲ': '三级',
  '无机盐': '三级', '有机硅': '三级', '期货': '三级', '机器人': '三级', '机场': '三级', '机床工具': '三级', '板材': '三级', '林业Ⅲ': '三级',
  '果蔬加工': '三级', '核力发电': '三级', '检测服务': '三级', '棉纺': '三级', '楼宇设备': '三级', '模拟芯片设计': '三级', '横向通用软件': '三级', '橡胶助剂': '三级',
  '民爆制品': '三级', '氟化工': '三级', '氨纶': '三级', '氮肥': '三级', '氯碱': '三级', '水产养殖': '三级', '水产饲料': '三级', '水力发电': '三级',
  '水务及水治理': '三级', '水泥制品': '三级', '水泥制造': '三级', '汽车电子电气系统': '三级', '汽车经销商': '三级', '汽车综合服务': '三级', '油品石化贸易': '三级', '油气及炼化工程': '三级',
  '油气开采Ⅲ': '三级', '油田服务': '三级', '洗护用品': '三级', '海洋捕捞': '三级', '涂料': '三级', '涂料油墨': '三级', '消费电子零部件及组装': '三级', '涤纶': '三级',
  '清洁小家电': '三级', '港口': '三级', '游戏Ⅲ': '三级', '激光设备': '三级', '火力发电': '三级', '火电设备': '三级', '炭黑': '三级', '炼油化工': '三级',
  '烘焙食品': '三级', '热力服务': '三级', '焦炭Ⅲ': '三级', '焦煤': '三级', '煤化工': '三级', '照明设备Ⅲ': '三级', '熟食': '三级', '燃料电池': '三级',
  '燃气Ⅲ': '三级', '物业管理': '三级', '特种纸': '三级', '环保设备Ⅲ': '三级', '玻璃制造': '三级', '玻纤制造': '三级', '瓷砖地板': '三级', '生活用纸': '三级',
  '生猪养殖': '三级', '电信运营商': '三级', '电动乘用车': '三级', '电商服务': '三级', '电子化学品Ⅲ': '三级', '电工仪器仪表': '三级', '电机Ⅲ': '三级', '电池化学品': '三级',
  '电网自动化设备': '三级', '电能综合服务': '三级', '电视广播Ⅲ': '三级', '畜养殖': '三级', '畜禽饲料': '三级', '疫苗': '三级', '白酒Ⅲ': '三级', '白银': '三级',
  '百货': '三级', '硅料硅片': '三级', '磁性材料': '三级', '磨具磨料': '三级', '磷肥及磷化工': '三级', '禽养殖': '三级', '种子': '三级', '租赁': '三级',
  '稀土': '三级', '空调': '三级', '端到端供应链服务': '三级', '管材': '三级', '粘胶': '三级', '粮油加工': '三级', '粮食种植': '三级', '纯碱': '三级',
  '纸包装': '三级', '纺织化学制品': '三级', '纺织服装设备': '三级', '纺织鞋类制造': '三级', '线下药店': '三级', '线缆部件及其他': '三级', '综合Ⅲ': '三级', '综合乘用车': '三级',
  '综合包装': '三级', '综合环境治理': '三级', '综合电力设备商': '三级', '综合电商': '三级', '网络优化运营': '三级', '网络规划建设运维': '三级', '耐火材料': '三级', '聚氨酯': '三级',
  '肉制品': '三级', '肉鸡养殖': '三级', '股份制银行Ⅲ': '三级', '胶黏剂及胶带': '三级', '能源及重型设备': '三级', '膜材料': '三级', '自然景区': '三级', '航天装备Ⅲ': '三级',
  '航海装备Ⅲ': '三级', '航空装备Ⅲ': '三级', '航空运输': '三级', '航运': '三级', '营销代理': '三级', '蓄电池及其他电池': '三级', '血液制品': '三级', '被动元件': '三级',
  '装修装饰Ⅲ': '三级', '视频媒体': '三级', '证券Ⅲ': '三级', '诊断服务': '三级', '调味发酵品Ⅲ': '三级', '贸易Ⅲ': '三级', '资产管理': '三级', '超市': '三级',
  '跨境物流': '三级', '跨境电商': '三级', '车身附件及饰件': '三级', '轨交设备Ⅲ': '三级', '轮胎轮毂': '三级', '软饮料': '三级', '辅料': '三级', '输变电设备': '三级',
  '运动服装': '三级', '逆变器': '三级', '通信工程及服务': '三级', '通信应用增值服务': '三级', '通信线缆及配套': '三级', '通信终端及配件': '三级', '通信网络设备及器件': '三级', '配电设备': '三级',
  '酒店': '三级', '金属制品': '三级', '金属包装': '三级', '金融信息服务': '三级', '金融控股': '三级', '金融租赁': '三级', '钛白粉': '三级', '钟表珠宝': '三级',
  '钢结构': '三级', '钢铁管材': '三级', '钨': '三级', '钴': '三级', '钼': '三级', '钾肥': '三级', '铁矿石': '三级', '铁路运输': '三级',
  '铅锌': '三级', '铜': '三级', '铝': '三级', '锂': '三级', '锂电专用设备': '三级', '锂电池': '三级', '锦纶': '三级', '镍': '三级',
  '长材': '三级', '门户网站': '三级', '防水材料': '三级', '院线': '三级', '集成电路制造': '三级', '集成电路封测': '三级', '零食': '三级', '非货币银行': '三级',
  '非运动服装': '三级', '非金属材料Ⅲ': '三级', '面板': '三级', '鞋帽及其他': '三级', '预加工食品': '三级', '风力发电': '三级', '风电整机': '三级', '风电零部件': '三级',
  '食品及饲料添加剂': '三级', '食用菌': '三级', '餐饮': '三级', '高速公路': '三级', '黄金': '三级',
};
// ---- 首页行业卡片统一分级口径（单一事实源）----
// 东财「行业板块」(fs=m:90+t:2) 是申万一/二/三级**混用池**（实测 448 个：一级 30 / 二级 92 / 三级 326）。
// 三档互相包含（半导体 ⊂ 电子、通信网络设备及器件 ⊂ 通信设备 ⊂ 通信），若混排会出现
// 「父行业与子行业同时上榜、同一笔资金被重复计入」，导致榜单不可比 —— 违反工作台「数据一致性」核心规则。
// 故首页全部行业榜单（涨跌幅前5 / 7日涨跌幅最大 / 主力·散户 资金净流入流出前五 / 近5日最大）
// 一律取此唯一层级口径。修改此常量即全局切换层级（联动 sectorCapitalFlow.js / sectorRankHistory.js）。
// 20260917：用户要求由「申万三级」改为「申万二级」（更聚合，如 元件/工业金属/半导体/光学光电子）。
const SW_LEVEL_UNIFIED = '二级';

function parseSwSectorName(rawName) {
  const full = String(rawName || '').trim();
  const m = full.match(/([ⅠⅡⅢ]+)$/);
  if (m) {
    const levelChar = m[1][0];
    return {
      name: full.replace(/[ⅠⅡⅢ]+$/, '').trim(),
      rawName: full,
      swLevel: SW_LEVEL_MAP[levelChar] || null,
    };
  }
  const mapped = SW_NAME_LEVEL[full] || null;
  return { name: full, rawName: full, swLevel: mapped };
}

// ---- 申万二级板块全名清单（20260921g）----
// 供给「实时大盘」通过东方财富妙想取数时的**实体枚举清单**（妙想必须给明确实体名，
// 不支持「排名前N」类问句，故榜单需本地排序）。
// 规则：取 SW_NAME_LEVEL 中层级=二级 的键，按基础名去重（去掉 Ⅱ/Ⅲ 后缀）；
// 若去后缀后的基础名本身属于其他层级（如「综合Ⅱ」→「综合」是一级），则保留带后缀原名，
// 避免把一级行业误当二级板块（否则会出现父子行业同榜、资金重复计入）。
let _sw2NamesCache = null;
function getSwSecondLevelNames() {
  if (_sw2NamesCache) return _sw2NamesCache.slice();
  const strip = (s) => String(s).replace(/[ⅠⅡⅢ]+$/g, '');
  // 冲突集＝「基础名本身」在字典里被登记为其他层级的那些名字（如「综合」是一级）。
  // 只认字典键本身，不能用「被别人 strip 后撞名」判断——否则三级名「IT服务Ⅲ」会误伤二级的「IT服务」，
  // 导致 IT服务 / IT服务Ⅱ 双双入选、清单出现成对重复。
  const conflict = new Set();
  for (const k of Object.keys(SW_NAME_LEVEL)) {
    if (SW_NAME_LEVEL[k] && SW_NAME_LEVEL[k] !== '二级') conflict.add(k);
  }
  const seen = new Set();
  const out = [];
  for (const k of Object.keys(SW_NAME_LEVEL)) {
    if (SW_NAME_LEVEL[k] !== '二级') continue;
    const base = strip(k);
    const name = conflict.has(base) ? k : base;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  _sw2NamesCache = out;
  return out.slice();
}

// ---- Get Eastmoney secid ----
function getEastmoneySecid(input) {
  const info = detectMarket(input);
  if (info.market === 'CN') {
    return info.exchange === 'SH' ? `1.${info.tencentCode.replace(/^(sh|sz)/, '')}` : `0.${info.tencentCode.replace(/^(sh|sz)/, '')}`;
  }
  if (info.market === 'HK') {
    return `116.${info.tencentCode.replace(/^hk/, '')}`;
  }
  // US stocks: try NASDAQ (105) first
  return `105.${input.toUpperCase()}`;
}

// ---- Eastmoney K-line history (works for ALL markets) ----
// period: 'day' | '60m' | 'week' | 'month'
//  - day    ：日K（klt=101，前复权 fqt=1）
//  - 60m    ：60分钟（klt=60，不复权 fqt=0，保证最后一根收盘价与实时价同口径，涨跌幅一致）
//  - week   ：周K（klt=102，前复权）
//  - month  ：月K（klt=103，前复权）
// [20261202a 主机轮询] 本机对 push2his 的 TLS 连接会被对端重置（axios/socket hang up，实测 8/8 只自选股
// 全失败），而同一 kline 接口在 push2 / 82.push2 / 16.push2 主机可正常返回（同 secid、同字段：f57 成交额、
// f61 换手率）。故日K取数改为按主机列表依次尝试，push2 优先、push2his 兜底；命中即返回，对上层调用完全透明。
// 影响面：换手率序列（资金量能「换手率变化」）、个股复盘「前一日成交额」、历史行情引言等全部依赖本函数的消费方。
const EM_KLINE_HOSTS = ['push2.eastmoney.com', '82.push2.eastmoney.com', '16.push2.eastmoney.com', 'push2his.eastmoney.com'];

// [20261203d 第12条 S3] 超时单主：调用方（channelGateway）下传 deadline，内层每主机超时 = min(8s, 剩余预算)，
// 不再由内层隐含「8s × 4 主机 = 32s」的固定预算；未传 deadline 时保持原默认值。
function _budgetTimeout(defaultMs, deadline, cappedMs) {
  // 无 deadline（既有调用方）→ 原默认超时不变；有 deadline（网关下传）→ min(cap, 剩余预算)
  if (!deadline) return defaultMs;
  const cap = cappedMs || defaultMs;
  return Math.max(500, Math.min(cap, deadline - Date.now()));
}

function _emKlineUrl(host, secid, klt, fqt, begDate, endDate, count) {
  return `https://${host}/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&klt=${klt}&fqt=${fqt}&beg=${begDate}&end=${endDate}&lmt=${count}`;
}

function _emKlinesToBars(klines, host) {
  // kline format: date,open,close,high,low,volume,amount,amplitude,changePct,change,turnover
  const bars = klines.map(k => {
    const parts = k.split(',');
    return {
      date: parts[0],
      open: parseFloat(parts[1]),
      close: parseFloat(parts[2]),
      high: parseFloat(parts[3]),
      low: parseFloat(parts[4]),
      volume: parseFloat(parts[5]) || 0,
      amount: parseFloat(parts[6]) || 0,
      turnover: parseFloat(parts[10]) || 0, // f61 换手率（%）
    };
  });
  // [20261111e 链路5] 数据源标注（同 fetchTencentHistory.meta）
  bars.meta = { source: '东财K线(' + host + ')', volumeUnit: '手' };
  return bars;
}

async function fetchEastmoneyHistory(input, count = 320, period = 'day', opts = {}) {
  const secid = getEastmoneySecid(input);
  const endDate = localCompact();
  const klt = period === '60m' ? 60 : period === 'week' ? 102 : period === 'month' ? 103 : 101;
  const fqt = period === '60m' ? 0 : 1;
  // 60分钟数据仅保留近端区间，beg 取最近 120 个自然日，避免起止区间过宽导致接口返回空
  let begDate = '20100101';
  if (period === '60m') {
    const d = new Date();
    d.setDate(d.getDate() - 120);
    begDate = localCompact(d);
  }
  const failLog = [];
  for (const host of EM_KLINE_HOSTS) {
    const url = _emKlineUrl(host, secid, klt, fqt, begDate, endDate, count);
    try {
      const resp = await axios.get(url, {
        headers: {
          'User-Agent': UA,
          'Referer': 'https://quote.eastmoney.com/',
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        timeout: _budgetTimeout(8000, opts.deadline), // [S3] 无 deadline 保持 8s；有则 min(8s, 剩余预算)
      });
      const klines = resp.data?.data?.klines || [];
      if (klines.length === 0) { failLog.push(host + ':empty'); continue; }
      return _emKlinesToBars(klines, host);
    } catch (e) {
      failLog.push(host + ':' + String((e && e.message) || e).slice(0, 60));
      // 主机不可达/无数据：继续下一主机
    }
  }
  console.error('Eastmoney history failed (all hosts):', failLog.join(' | '));
  return [];
}

// ---- Eastmoney K-line history with host fallback (20261017d, 纯新增) ----
// 与 fetchEastmoneyHistory 字段完全一致（{ date, open, close, high, low, volume, amount, turnover }），
// 仅日K（klt=101 前复权）。差异：按主机列表依次尝试——push2his 为默认主机，
// 部分网络环境（代理/特定运营商/GFW 级阻断）下 push2his 连接被切断，
// 而 push2 主机提供同一 kline 接口与同一字段（f57 成交额、f61 换手率均在内）。
// 既有 fetchEastmoneyHistory 调用方（主图/量价关系/换手率序列等）行为不变，本函数只服务于
// 需要成交额+换手率全字段的新消费方（如量能分析引擎 lib/volumeEngine.js）。
async function fetchEastmoneyHistoryMultiHost(input, count = 320, hosts = EM_KLINE_HOSTS, opts = {}) {
  const secid = getEastmoneySecid(input);
  const endDate = localCompact();
  for (const host of hosts) {
    const url = `https://${host}/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&klt=101&fqt=1&beg=20100101&end=${endDate}&lmt=${count}`;
    try {
      const resp = await axios.get(url, {
        headers: {
          'User-Agent': UA,
          'Referer': 'https://quote.eastmoney.com/',
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        // [S3] 无 deadline（既有调用方）保持原 15s；网关下传 deadline 时缩为 min(8s, 剩余预算)
        timeout: _budgetTimeout(15000, opts.deadline, 8000),
      });
      const klines = resp.data?.data?.klines || [];
      if (klines.length === 0) continue; // 该主机无数据，尝试下一主机
      const bars = klines.map(k => {
        const parts = k.split(',');
        return {
          date: parts[0],
          open: parseFloat(parts[1]),
          close: parseFloat(parts[2]),
          high: parseFloat(parts[3]),
          low: parseFloat(parts[4]),
          volume: parseFloat(parts[5]) || 0,
          amount: parseFloat(parts[6]) || 0,
          turnover: parseFloat(parts[10]) || 0, // f61 换手率（%）
        };
      });
      // [20261111e 链路5] 数据源标注（同 fetchTencentHistory.meta）
      bars.meta = { source: '东财K线(push2/push2his)', volumeUnit: '手' };
      return bars;
    } catch (e) {
      console.error(`Eastmoney history failed (${host}):`, e.message);
      // 主机不可达：继续尝试下一主机
    }
  }
  return [];
}

// ---- Tonghuashun (10jqka) daily K-line history (20261017e, 纯新增) ----
// 通道：d.10jqka.com.cn/v4/line/hs_<code>/01/{last,all}.js（同花顺网页K线底层接口，前复权）
//  - last.js：明文，近 140 根；字段顺序 date,open,high,low,close,volume(股),amount(元),turnover(%)，…
//    （turnover 已实证：隐含流通盘跨 140 根恒定，000902=11.43亿股/601318=106.60亿股/600519=12.50亿股）
//  - all.js：压缩格式——price/volumn/dates 三列 + sortYear(逐年根数) + priceFactor；
//    解码规则：每天 4 个 price 值 = (最低价, 开盘−最低, 最高−最低, 收盘−最低) × priceFactor，
//    volumn 单位为股，dates 为 MMDD 按 sortYear 逐年展开；仅 OHLCV，无成交额/换手率。
//  - 复权口径：前复权，与腾讯 qfq / 东财 fqt=1 同口径（实测 000902/601318 各 140 根 close 逐日一致）。
//  - 网络教训（scripts/ths_industry_index_history.py 20260911）：本机 d.10jqka 443 常被断、80 可达，
//    且系统代理会挂起同花顺请求 → http 优先 https 兜底 + proxy:false 强制直连。
// 合并策略：last.js 为近期 140 根权威（含 amount/turnover）；all.js 解码仅用于向过去延伸，
//   并以两者重叠段 close 逐日一致（±0.005）作为解码正确性闸门，任一不符即弃 all.js 只用 last.js。
// 返回字段与 fetchEastmoneyHistory 一致：{ date, open, close, high, low, volume, amount, turnover }；
//   amount/turnover 仅 last.js 覆盖的近期区间有值（更早的为 0，由消费方按 spec 降级标注）。
//
// 20261022f（用户方案 C）本地缓存：all.js 高频请求会触发 502 限流（实测确认是限流，非头部/代理问题）。
//   现在把两份 JSONP **原始文本**落盘到 data/cache/ths-daily/<6位>.json，按「交易日 + 时段」三段式复用：
//   交易日盘中 1 次、收盘后 1 次、非交易日全程复用 → 每只股票每天最多 2 次请求。
//   关键：读缓存后走的是**同一套** _decodeThsAll/_mergeThsBars 解码与 close 闸门，只在「文本从哪来」分叉，
//   因此缓存结果与实时拉取逐字节一致。缓存异常一律降级为联网，绝不阻塞行情分析。
async function fetchThsHistory(input, count = 320, opts = {}) {
  const info = detectMarket(input);
  if (!info || info.market !== 'CN') return []; // hs_ 前缀仅覆盖沪深，港美股不走本通道
  const pureCode = info.tencentCode.replace(/^(sh|sz)/, '');
  let pair;
  try {
    pair = await _thsGetRawPair(pureCode, opts); // [S4] drill 请求传 { noCache:true }，禁写 ths 业务缓存
  } catch (e) {
    console.warn('[ThsHistory] 取数失败:', e && e.message ? e.message : e);
    return [];
  }
  if (!pair || !pair.lastRaw) return [];
  const plain = _parseThsLast(_unwrapThsJsonp(pair.lastRaw));
  if (!plain || plain.length === 0) return []; // last.js 是权威源：拿不到则整体不用同花顺（不冒险采信未校验的解码）
  const decoded = _decodeThsAll(_unwrapThsJsonp(pair.allRaw));
  // 20261023f：历史段需要回填成交额时，用腾讯「不复权」收盘价作基准（前复权价会系统性低估约 2~3.5%）
  let rawCloseMap = null;
  if (decoded && decoded.length > plain.length) {
    try { rawCloseMap = await fetchTencentRawCloseMap(info.tencentCode, Math.max(400, count + 80)); } catch (e) { rawCloseMap = null; }
  }
  const bars = _mergeThsBars(plain, decoded, count, rawCloseMap).filter(_thsBarValid);
  return bars.length ? bars : [];
}

// ---- 同花顺原始响应获取（缓存优先 + 并发去重 + all.js 退避）----
// 进程内并发去重：同一次页面加载里多个模块同时要同一只股票 → 只发一轮请求
// 20261110g P1-1：收编为 lib/inflight.js 通用 singleflight（原 _thsRawInFlight Map 等价替换）
const { inflight: _sf } = require('./inflight');
// all.js 拉取失败退避（内存态，不落盘）：502 限流期间不再每次刷新都重打，2 分钟后自动再试。
// 取 2 分钟的理由：限流窗口通常是几十秒级，5 分钟会让「网络已恢复但用户仍在看 140 根」的空窗过长；
// 2 分钟既能压住反复刷新的请求量，又能较快自愈。已有完整缓存时压根不会走到这里（缓存优先）。
const _thsAllBackoff = new Map();
const THS_ALL_BACKOFF_MS = 2 * 60 * 1000;

/** 并发去重包装：同一代码的并发请求共享同一个 Promise */
function _thsGetRawPair(pureCode, opts = {}) {
  // [S4] noCache 走独立 key，避免演练请求与真实请求共用同一份在途结果
  const suffix = opts && opts.noCache ? ':nocache' : '';
  return _sf('thsRaw:' + pureCode + suffix, () => _thsGetRawPairUncached(pureCode, opts));
}

/**
 * 取 last.js / all.js 原始文本：先查本地缓存，未命中才联网。
 * @returns {Promise<{lastRaw:string|null, allRaw:string|null, source:'cache'|'network', why:string}>}
 */
async function _thsGetRawPairUncached(pureCode, opts = {}) {
  const noCache = !!(opts && opts.noCache); // [S4] 演练请求禁写业务缓存
  const slot = thsDailyCache.resolveSlot(new Date());
  let hit = null;
  if (!noCache) {
    hit = thsDailyCache.readCache(pureCode, slot, Date.now());
    if (hit.hit) {
      return { lastRaw: hit.rec.lastRaw, allRaw: hit.rec.allRaw, source: 'cache', why: hit.why };
    }
  }

  const thsCode = 'hs_' + pureCode;
  const base = `http://d.10jqka.com.cn/v4/line/${thsCode}/01`;
  const backoffUntil = _thsAllBackoff.get(pureCode) || 0;
  const tryAll = Date.now() >= backoffUntil;
  const [lastRaw, allRaw] = await Promise.all([
    _thsFetchRaw(`${base}/last.js`),
    tryAll ? _thsFetchRaw(`${base}/all.js`) : Promise.resolve(null),
  ]);

  if (lastRaw && allRaw && !noCache) {
    try {
      thsDailyCache.writeCache(pureCode, slot, lastRaw, allRaw, Date.now());
      _thsAllBackoff.delete(pureCode);
    } catch (e) {
      console.warn('[ThsHistory] 缓存写入失败（不影响本次返回）:', e && e.message ? e.message : e);
    }
  } else if (lastRaw && !allRaw && tryAll) {
    // all.js 未拿到 → 退避 5 分钟，只用 last.js 的 140 根（消费方会按 dataGaps 如实标注样本不足）
    _thsAllBackoff.set(pureCode, Date.now() + THS_ALL_BACKOFF_MS);
    console.warn('[ThsHistory] all.js 不可用，2 分钟内只取 last.js（140 根）:', pureCode);
  }
  return { lastRaw, allRaw, source: 'network', why: (hit && hit.why) || (noCache ? 'drill-nocache' : '') };
}

// 同花顺原始文本抓取：http(80) 优先、https(443) 兜底；proxy:false 强制直连（系统代理会挂起该域请求）。
// 20261022f 起只负责「拿到原始字符串」，JSONP 解析拆到 _unwrapThsJsonp（缓存读回来的文本要走同一段解析）。
async function _thsFetchRaw(url) {
  for (const u of [url, url.replace(/^http:/, 'https:')]) {
    try {
      const resp = await axios.get(u, {
        headers: { 'User-Agent': UA, 'Referer': 'https://www.10jqka.com.cn/', 'Accept': '*/*' },
        timeout: 15000,
        proxy: false,
        transformResponse: [(d) => d], // 保持原始字符串，避免 axios 按 JSON 解析 JSONP 失败
      });
      const text = typeof resp.data === 'string' ? resp.data : '';
      if (text) return text;
    } catch (e) {
      console.error(`THS line failed (${u}):`, e.message);
      // 当前 scheme 失败：继续尝试下一 scheme
    }
  }
  return null;
}

// JSONP 文本 → 对象（网络返回与本地缓存共用同一入口，保证两侧解析口径完全一致）
function _unwrapThsJsonp(text) {
  if (typeof text !== 'string' || !text) return null;
  const m = text.match(/^quotebridge[^(]*\((.*)\)\s*;?\s*$/s);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch (e) {
    console.warn('[ThsHistory] JSONP 解析失败:', e && e.message ? e.message : e);
    return null;
  }
}

// last.js 明文解析 → [{date,open,high,low,close,volume,amount,turnover}]（date 归一为 YYYY-MM-DD）
function _parseThsLast(json) {
  if (!json || typeof json.data !== 'string' || !json.data) return null;
  const out = [];
  for (const row of json.data.split(';')) {
    if (!row) continue;
    const p = row.split(',');
    if (p.length < 8 || !/^\d{8}$/.test(p[0])) continue;
    const mo = +p[0].slice(4, 6);
    const dy = +p[0].slice(6);
    if (mo < 1 || mo > 12 || dy < 1 || dy > 31) continue; // 日期越界（如 13 月 32 日）→ 跳过该行
    out.push({
      date: `${p[0].slice(0, 4)}-${p[0].slice(4, 6)}-${p[0].slice(6)}`,
      open: +p[1], high: +p[2], low: +p[3], close: +p[4],
      volume: +p[5] || 0, amount: +p[6] || 0,
      turnover: p[7] !== '' && isFinite(+p[7]) ? +p[7] : 0,
    });
  }
  return out.length ? out : null;
}

// all.js 压缩解码 → [{date,open,high,low,close,volume}]（全历史；结构不符返回 null，绝不返回半可信数据）
function _decodeThsAll(json) {
  if (!json || typeof json.price !== 'string' || !json.price) return null;
  const pf = json.priceFactor || 100;
  const pv = json.price.split(',').filter(s => s !== '');
  const vv = (typeof json.volumn === 'string' ? json.volumn : '').split(',').filter(s => s !== '');
  const dv = (typeof json.dates === 'string' ? json.dates : '').split(',').filter(s => s !== '');
  if (!Array.isArray(json.sortYear)) return null;
  // 结构闸门：每天 4 个 price 值，且 price/volumn/dates 三列严格等长
  if (pv.length !== vv.length * 4 || vv.length !== dv.length) return null;
  // 结构闸门：sortYear 各年计数之和应与 dates 数一致。
  // 20261022e（用户「样本一直 140 天」根因）：收盘前后 all.js 偶发 sortYear 比 dates 多 1~2 条
  // （当日条目已计入年度计数、尚未落入 dates/volumn）→ 旧的「必须恰好相等」闸门直接 return null，
  // 历史段永远拿不到，只剩 last.js 的 140 根。
  // 现改为：容忍「多计且 ≤2」，从最后一年扣掉；欠计或差更多仍拒绝（年份展开会错位）。
  // 年份映射是否正确的最终校验由 _mergeThsBars 的重叠段 close 闸门负责（不通则不采信）。
  let yearTotal = 0;
  const years = [];
  for (const pair of json.sortYear) {
    if (!Array.isArray(pair) || pair.length < 2) return null;
    if (!isFinite(pair[0]) || !isFinite(pair[1]) || pair[1] < 1 || pair[1] !== Math.floor(pair[1])) return null;
    yearTotal += pair[1];
    years.push([pair[0], pair[1]]);
  }
  const yearDiff = yearTotal - dv.length;
  if (yearDiff < 0 || yearDiff > 2) return null;
  if (yearDiff > 0) {
    const lastYear = years[years.length - 1];
    if (!lastYear || lastYear[1] <= yearDiff) return null;
    lastYear[1] -= yearDiff;
  }
  const bars = [];
  let idx = 0;
  for (const pair of years) {
    const year = pair[0];
    const cnt = pair[1];
    for (let i = 0; i < cnt && idx < dv.length; i++, idx++) {
      const mmdd = dv[idx];
      const mm = parseInt(mmdd.slice(0, 2), 10);
      const dd = parseInt(mmdd.slice(2), 10);
      if (!/^\d{4}$/.test(mmdd) || mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
      const low = parseInt(pv[idx * 4], 10);
      const dO = parseInt(pv[idx * 4 + 1], 10);
      const dH = parseInt(pv[idx * 4 + 2], 10);
      const dC = parseInt(pv[idx * 4 + 3], 10);
      if (!isFinite(low) || !isFinite(dO) || !isFinite(dH) || !isFinite(dC)) return null; // 非数字价格 → fail-closed
      bars.push({
        date: `${year}-${mmdd.slice(0, 2)}-${mmdd.slice(2)}`,
        open: (low + dO) / pf,
        high: (low + dH) / pf,
        low: low / pf,
        close: (low + dC) / pf,
        volume: parseInt(vv[idx], 10) || 0,
      });
    }
  }
  // sortYear 计数必须恰好覆盖全部 dates，否则年份展开错位 → 判定解码不可信
  if (idx !== dv.length || bars.length === 0) return null;
  return bars;
}

// 合并：last.js（近期权威，含 amount/turnover）+ all.js 解码（仅向过去延伸）。
// 闸门：重叠段 close 逐日比对（±0.005），全部一致才采信解码延伸；否则只用 last.js。
function _mergeThsBars(plain, decoded, count = 320, rawCloseMap = null) {
  let merged;
  if (!decoded || decoded.length <= plain.length) {
    merged = plain.slice(-count);
  } else {
    const pMap = new Map(plain.map(b => [b.date, b]));
    let overlap = 0;
    let match = 0;
    for (const d of decoded) {
      const p = pMap.get(d.date);
      if (!p) continue;
      overlap++;
      if (Math.abs(d.close - p.close) < 0.005) match++;
    }
    if (overlap < 30 || match !== overlap) {
      merged = plain.slice(-count); // 解码未过闸门 → 不采信
    } else {
      const earliest = plain[0].date;
      const hist = decoded.filter(b => b.date < earliest && _thsBarValid(b));
      merged = [...hist, ...plain].slice(-count);
    }
  }
  return _backfillThsFields(merged, plain, rawCloseMap);
}

/**
 * 历史段成交额/换手率回填（20261022e，用户「样本一直 140 天」报障）
 * ==========================================================
 * 背景：同花顺 last.js 固定只有近 140 根带 amount/turnover，all.js 的历史段只有 OHLCV。
 * 东财通道在本机不可达（163/东财均不通），250 日样本永远差 110 天。
 *
 * 实测（603288，2026-10-22）：
 *   - all.js 与 last.js 重叠 140 根**成交量逐根完全一致**（volume 为实际股数，非复权量）；
 *   - 用 last.js 反推流通盘 = volume ÷ (turnover/100)，中位数 55.59 亿股，跨 140 天离散仅 0.72%；
 *   - amount ÷ (volume×close) 偏差平均 1.09% → 用 volume×close 估算历史成交额是可靠的。
 *
 * 回填口径（fail-closed，绝不臆造）：
 *   - 流通盘取 last.js 隐含值的**中位数**；若跨期离散 > 3%（送转/增发导致股本变动）→ **不回填换手率**，保留 0。
 *   - 历史段 amount = volume × close（前复权收盘价；跨除权日可能有数%偏差，由引擎如实标注）。
 *   - 只为 amount/turnover 缺失（=0）的根回填；权威行（last.js）原值不动。
 *   - 打标 `amountEstimated` / `turnoverEstimated`，供引擎在 dataGaps 里如实披露「推算值」。
 *
 * @param {Array} bars  合并后的日K
 * @param {Array} plain last.js 解析结果（含权威 amount/turnover）
 * @returns {Array} 同数组（原地回填）
 */
function _backfillThsFields(bars, plain, rawCloseMap = null) {
  if (!Array.isArray(bars) || bars.length === 0) return bars;
  const authority = Array.isArray(plain) ? plain : [];
  const floats = authority
    .filter(b => b && b.turnover > 0 && b.volume > 0)
    .map(b => b.volume / (b.turnover / 100))
    .filter(v => isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  let med = 0;
  let turnoverOk = false;
  if (floats.length >= 20) {
    med = floats[Math.floor(floats.length / 2)];
    const spread = floats[floats.length - 1] / floats[0] - 1;
    turnoverOk = med > 0 && spread <= 0.03;   // 流通盘跨期稳定才回填换手率
  }
  for (const b of bars) {
    if (!b) continue;
    if (!isFinite(b.amount)) b.amount = 0;      // 历史段可能整个缺字段 → 归一为 0
    if (!isFinite(b.turnover)) b.turnover = 0;
    if (!(b.volume > 0) || !(b.close > 0)) continue;
    if (!(b.amount > 0)) {
      // 20261023f：优先用腾讯「不复权」收盘价还原成交额（与交易所同口径，实测偏差 <1%）；
      // 拿不到时退回前复权 close（会低估约 2~3.5%），并在 amountBasis 如实标注。
      const rc = (rawCloseMap && typeof rawCloseMap.get === 'function') ? rawCloseMap.get(b.date) : null;
      const useRaw = isFinite(rc) && rc > 0;
      b.amount = Math.round(b.volume * (useRaw ? rc : b.close));
      b.amountEstimated = true;
      b.amountBasis = useRaw ? 'raw_close' : 'qfq_close';
    }
    if (!(b.turnover > 0) && turnoverOk) {
      b.turnover = Math.round((b.volume / med) * 100 * 10000) / 10000; // %
      b.turnoverEstimated = true;
      b.turnoverBasis = 'float';
    }
  }
  return bars;
}

// 单根有效性（远古数据存在解码异常，过滤；近 320 根实测全部有效）
function _thsBarValid(b) {
  return b && b.low > 0 && b.high >= b.low
    && b.open >= b.low - 0.005 && b.open <= b.high + 0.005
    && b.close >= b.low - 0.005 && b.close <= b.high + 0.005
    && isFinite(b.volume) && b.volume >= 0;
}

// ---- Stock type detection ----

/**
 * Detect stock market by symbol/code
 * Returns { market, type, tencentCode, yahooCode }
 */
function detectMarket(input) {
  const code = String(input).trim().toUpperCase();

  // Chinese A-shares with SH/SZ prefix (e.g., SH601318, SZ000001)
  if (/^(SH|SZ)\d{6}$/.test(code)) {
    const exchange = code.startsWith('SH') ? 'SH' : 'SZ';
    const pureCode = code.replace(/^(SH|SZ)/, '');
    return { market: 'CN', exchange, tencentCode: exchange.toLowerCase() + pureCode, yahooCode: pureCode + (exchange === 'SH' ? '.SS' : '.SZ') };
  }

  // Chinese A-shares: 6xxxxx (SH), 0xxxxx/3xxxxx (SZ)
  if (/^\d{6}$/.test(code)) {
    if (code.startsWith('6') || code.startsWith('9')) {
      return { market: 'CN', exchange: 'SH', tencentCode: 'sh' + code, yahooCode: code + '.SS' };
    }
    return { market: 'CN', exchange: 'SZ', tencentCode: 'sz' + code, yahooCode: code + '.SZ' };
  }

  // HK stocks: 5 digits
  if (/^\d{5}$/.test(code)) {
    return { market: 'HK', exchange: 'HK', tencentCode: 'hk' + code.padStart(5, '0'), yahooCode: code.padStart(5, '0') + '.HK' };
  }

  // US stocks: letter-based symbols
  if (/^[A-Z]{1,6}$/.test(code)) {
    return { market: 'US', exchange: 'US', tencentCode: 'us' + code, yahooCode: code };
  }

  // Yahoo-style codes with suffix
  if (code.includes('.')) {
    if (code.endsWith('.SS') || code.endsWith('.SZ')) return { market: 'CN', exchange: code.endsWith('.SS') ? 'SH' : 'SZ', tencentCode: (code.endsWith('.SS') ? 'sh' : 'sz') + code.replace(/\.(SS|SZ)$/, ''), yahooCode: code };
    if (code.endsWith('.HK')) return { market: 'HK', exchange: 'HK', tencentCode: 'hk' + code.replace('.HK', ''), yahooCode: code };
    return { market: 'US', exchange: 'US', tencentCode: 'us' + code.replace(/\..*$/, ''), yahooCode: code };
  }

  return { market: 'US', exchange: 'US', tencentCode: 'us' + code, yahooCode: code };
}

// ---- Tencent API (Chinese A-shares & HK) ----

// 20261019b：腾讯行情全家桶「量」单位按板块自适应（新浪行情独立裁决，2026-10-19 实测三源交叉）：
// 主板/创业板/深市 —— qt 快照 fields[36] / 分时 cumVol / 日K volume 恒为「手」；
// 科创板（sh688/sh689）—— 腾讯三接口均直接返回「股」（688289 圣湘生物当日 2,612,565：
// 新浪 volume=2,612,565 股 / 成交额 41,366,868 元与量×均价自洽；按「手」理解将虚增 100 倍）。
// 本工具仅识别科创板；指数（sh000001 等）与北交所不匹配，行为不变。
// 统一契约：quote.volume 恒为「股」（既有口径）；分时 cumVol 恒为「手」（科创板已归一）。
// 日K volume 的单位**随通道不同**（20261021h 实测，用成交额反验）：
//   东财 kline f56 = 「手」、腾讯（fetchTencentHistory 归一后）= 「手」、同花顺 last.js = 「股」。
// 任何跨通道比较/覆写都必须过 lib/volUnit.js，禁止再按"是否 tencent"二分（历史上因此出过 ×100 假量）。
function tencentVolumeUnitIsShares(tencentCode) {
  return /^sh68/.test(String(tencentCode || ''));
}

async function fetchTencentQuote(tencentCode) {
  const url = `https://qt.gtimg.cn/q=${tencentCode}`;
  const resp = await axios.get(url, {
    headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
    timeout: 8000,
    responseType: 'arraybuffer'
  });
  // Tencent API returns GBK-encoded text, decode to UTF-8
  const text = iconv.decode(Buffer.from(resp.data), 'GBK');
  const match = text.match(/v_(\w+)\s*=\s*"([^"]+)"/);
  if (!match) return null;
  const fields = match[2].split('~');
  if (fields.length < 50) return null;

  const price = parseFloat(fields[3]) || 0;
  const prevClose = parseFloat(fields[4]) || 0;
  const change = parseFloat(fields[31]) || 0;
  const changePct = parseFloat(fields[32]) || 0;
  const volume = parseFloat(fields[36]) || 0; // 手
  const amount = parseFloat(fields[37]) || 0; // 万
  const turnover = parseFloat(fields[38]) || 0; // 换手率
  const pe = parseFloat(fields[39]) || 0;
  const amplitude = parseFloat(fields[43]) || 0;
  const circulationValue = parseFloat(fields[44]) || 0; // 流通市值(亿)
  const totalValue = parseFloat(fields[45]) || 0; // 总市值(亿)
  const pb = parseFloat(fields[46]) || 0;
  // 20261019c：量比（volume ratio）为腾讯行情直采字段 fields[49]，与东方财富 App 量比口径完全一致
  // （实测 8 只自选股逐一吻合：000902=0.99、688289=0.74 等）。工作台不再本地用「今日量÷5日均量」重算，
  // 直接取数据源现成量比。无效（未上市/未开盘/解析失败）置 null，由 volumeEngine 退回本地兜底。
  const volRatioRaw = parseFloat(fields[49]);
  const volumeRatio = (isFinite(volRatioRaw) && volRatioRaw > 0) ? volRatioRaw : null;

  // 解析行情时间（fields[30] 形如 "2026-08-03 15:00:02" 或 "20260803 15:00:02"）
  const dtRaw = fields[30] || '';
  let qtDate = '', qtTime = '';
  const dm = dtRaw.match(/(\d{4})[-/]?(\d{2})[-/]?(\d{2})/);
  if (dm) qtDate = `${dm[1]}-${dm[2]}-${dm[3]}`;
  const tm = dtRaw.match(/(\d{2}):(\d{2})/);
  if (tm) qtTime = `${tm[1]}:${tm[2]}`;
  // 20261016b（审计 S6）：行情时间解析失败时原为「静默兜底为本机日期」，下游无从分辨真实交易日。
  // 仅新增标志位 dateFallback，不改变原有 date/time 字段取值与类型，下游无需适配即可选择是否披露。
  let dateFallback = false;
  if (!qtDate) {
    const now = new Date();
    qtDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    dateFallback = true;
  }

  return {
    name: fields[1],
    code: fields[2],
    price,
    prevClose,
    date: qtDate,
    time: qtTime,
    dateFallback, // true = 服务器未返回可解析日期，date 为本机日期（非真实交易日）
    open: parseFloat(fields[5]) || 0,
    high: parseFloat(fields[33]) || 0,
    low: parseFloat(fields[34]) || 0,
    change,
    changePct,
    volume: tencentVolumeUnitIsShares(tencentCode) ? volume : volume * 100, // 统一转「股」（科创板源数据已是股，20261019b）
    amount: amount * 10000,
    turnover,
    volumeRatio, // 量比（腾讯行情 fields[49] 直采，20261019c）
    pe,
    pb,
    amplitude,
    circulationValue,
    totalValue,
    bid: parseFloat(fields[9]) || 0,
    ask: parseFloat(fields[19]) || 0,
    market: 'tencent'
  };
}

// ---- Market overview (real-time indices) ----
// Curated index lists grouped by category. Codes verified against Tencent qt.gtimg.cn.
const MARKET_INDEX_GROUPS = {
  cn: [
    { code: 'sh000001', name: '上证指数' },
    { code: 'sz399001', name: '深证成指' },
    { code: 'sz399006', name: '创业板指' },
    { code: 'sh000300', name: '沪深300' },
    { code: 'sh000016', name: '上证50' },
    { code: 'sh000905', name: '中证500' },
    { code: 'sh000688', name: '科创50' }
  ],
  us: [
    { code: 'usDJI', name: '道琼斯' },
    { code: 'usIXIC', name: '纳斯达克' },
    { code: 'usINX', name: '标普500' }
  ],
  // 顶栏大盘行情状态栏：按用户指定顺序展示的 8 个核心指数（上证/深证/创业板/科创50/日经指数/恒生/纳斯达克/道琼斯）
  topbar: [
    { code: 'sh000001', name: '上证指数' },
    { code: 'sz399001', name: '深证成指' },
    { code: 'sz399006', name: '创业板指' },
    { code: 'sh000688', name: '科创50' },
    { code: '100.N225', name: '日经指数', source: 'eastmoney' },
    { code: 'hkHSI', name: '恒生指数' },
    { code: 'usIXIC', name: '纳斯达克' },
    { code: 'usDJI', name: '道琼斯' }
  ],
  sectors: [
    { code: 'sz399997', name: '中证白酒' },
    { code: 'sz399986', name: '中证银行' },
    { code: 'sz399989', name: '中证医疗' },
    { code: 'sz399975', name: '证券公司' },
    { code: 'sz399967', name: '中证军工' },
    { code: 'sz399971', name: '中证传媒' },
    { code: 'sz399998', name: '中证煤炭' },
    { code: 'sh000922', name: '中证红利' },
    { code: 'sz399808', name: '中证新能' },
    { code: 'sz399932', name: '中证消费' },
    { code: 'sz980017', name: '国证芯片' },
    { code: 'sh000827', name: '中证环保' }
  ]
};

// 东方财富全球指数单只抓取（日经225 等腾讯/Sina 均不覆盖的指数专用）。
// 原实现单点请求 push2delay，遇网络重置即整条失败；这里改为：
//   - 依次尝试 push2delay / push2 两个 host（同属东财，常有一个未被限流）；
//   - 每个 host 失败后重试 1 次（300ms 退避），吸收瞬时重置；
//   - 补充 Referer + ut 令牌，降低被 403/重置的概率。
// 字段语义保持原样：f43/f60/f170 为整数（×100），调用方按 /100 还原。
const EM_INDEX_HOSTS = [
  'https://push2delay.eastmoney.com/api/qt/stock/get',
  'https://push2.eastmoney.com/api/qt/stock/get'
];
const EM_INDEX_UT = 'fa5fd1943c7b386f172d6893dbfba10b';
async function fetchEastmoneyIndex(secid) {
  const fields = 'f43,f57,f58,f60,f170';
  let lastErr = null;
  for (const host of EM_INDEX_HOSTS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const url = `${host}?secid=${encodeURIComponent(secid)}&fields=${fields}&ut=${EM_INDEX_UT}&invt=2`;
        const resp = await axios.get(url, {
          headers: { 'User-Agent': UA, Referer: 'https://quote.eastmoney.com/' },
          timeout: 7000
        });
        const d = resp.data && resp.data.data;
        if (d && d.f43 != null) {
          const price = (d.f43 || 0) / 100;
          const prevClose = (d.f60 || 0) / 100;
          return {
            code: d.f57 || secid,
            name: d.f58 || '',
            price,
            prevClose,
            change: price - prevClose,
            changePct: (d.f170 || 0) / 100
          };
        }
        lastErr = new Error('empty data');
      } catch (e) {
        lastErr = e;
      }
      if (attempt === 0) await new Promise(r => setTimeout(r, 300));
    }
  }
  throw lastErr || new Error('all hosts failed');
}

// [20261015b] 新浪 hq.sinajs.cn 实时指数行情——实时大盘的稳定备源/主源。
// 为什么需要：① 东财 push2 全家族在本机被对端 TLS 重置（2026-10-15 实测 ECONNRESET，全天 socket hang up），
// 顶栏日经225 原走东财单点常年失败；② 腾讯 qt.gtimg.cn 整批请求无兜底，一旦抖动整个「实时大盘」卡 500。
// 新浪实测（同日盘中）：A股 50ms / 恒生 44ms / 美股 47ms / 日经 38ms 全通，且上证 3694.8871 与腾讯 3694.89 逐位一致。
// 三种返回格式（均 GBK，必须带 Referer，否则 400）：
//   s_sh000001 简版:  名称,点位,涨跌点,涨跌%,成交量(手),成交额(万)          —— 无昨收，昨收=点位-涨跌点
//   rt_hkHSI 详细:    代码,名称,开,昨收,高,低,现价,涨跌点,涨跌%,...
//   gb_ixic 美股:     名称,现价,涨跌%,时间,涨跌点,昨收,...
//   int_nikkei 全球:  名称,点位,涨跌点,涨跌%                                —— 无昨收，昨收=点位-涨跌点
const SINA_HQ_URL = 'https://hq.sinajs.cn/list=';
const SINA_GLOBAL_INDEX_CODES = { '100.N225': 'int_nikkei' }; // 东财 secid → 新浪全球指数代码
function _parseSinaIndexRaw(code, body) {
  const m = body.match(new RegExp('hq_str_' + code + '\\s*=\\s*"([^"]*)"'));
  if (!m || !m[1]) return null;
  const f = m[1].split(',');
  let name, price, prevClose, change, changePct;
  if (code.startsWith('int_')) {
    // 全球指数：名称,点位,涨跌点,涨跌%
    if (f.length < 4) return null;
    name = f[0]; price = parseFloat(f[1]); change = parseFloat(f[2]); changePct = parseFloat(f[3]);
    if (!(price > 0)) return null;
    prevClose = price - change;
  } else if (code.startsWith('s_')) {
    // A股简版：名称,点位,涨跌点,涨跌%,量,额
    if (f.length < 4) return null;
    name = f[0]; price = parseFloat(f[1]); change = parseFloat(f[2]); changePct = parseFloat(f[3]);
    if (!(price > 0)) return null;
    prevClose = price - change;
  } else if (code.startsWith('rt_')) {
    // 港股详细：f3=昨收 f6=现价 f7=涨跌点 f8=涨跌%
    if (f.length < 9) return null;
    name = f[1]; prevClose = parseFloat(f[3]); price = parseFloat(f[6]); change = parseFloat(f[7]); changePct = parseFloat(f[8]);
    if (!(price > 0)) return null;
  } else if (code.startsWith('gb_')) {
    // 美股：f0=名称 f1=现价 f2=涨跌% f4=涨跌点 f5=昨收
    if (f.length < 6) return null;
    name = f[0]; price = parseFloat(f[1]); changePct = parseFloat(f[2]); change = parseFloat(f[4]); prevClose = parseFloat(f[5]);
    if (!(price > 0)) return null;
  } else {
    return null;
  }
  return {
    code: code.replace(/^(s_|rt_)/, ''),
    name: name || code,
    price,
    prevClose: prevClose > 0 ? prevClose : 0,
    change: isNaN(change) ? 0 : change,
    changePct: isNaN(changePct) ? 0 : changePct
  };
}

/**
 * [20261015b] 新浪 hq 批量指数行情。
 * @param {string[]} tencentLikeCodes 腾讯风格代码（sh000001/sz399001/hkHSI/usIXIC…），内部转新浪前缀
 * @param {string[]} sinaRawCodes 新浪原生代码（int_nikkei 等），原样请求
 * @returns {Promise<Map<string, object>>} key=腾讯风格代码（sh000001/hkHSI/usIXIC/100.N225）
 */
async function fetchSinaIndicesBatch(tencentLikeCodes = [], sinaRawCodes = []) {
  if (!tencentLikeCodes.length && !sinaRawCodes.length) return new Map();
  const toSina = (c) => {
    if (/^sh\d+/.test(c)) return 's_' + c;
    if (/^sz\d+/.test(c)) return 's_' + c;
    if (/^hk/.test(c)) return 'rt_' + c;
    if (/^us/.test(c)) return 'gb_' + c.slice(2).toLowerCase();
    return null; // 未知前缀不猜，宁可缺失也不伪造
  };
  const sinaToTencent = new Map(); // 新浪请求码 → 腾讯风格码
  const parts = [];
  for (const c of tencentLikeCodes) {
    const sc = toSina(c);
    if (sc) { parts.push(sc); sinaToTencent.set(sc, c); }
  }
  for (const c of sinaRawCodes) {
    if (!parts.includes(c)) { parts.push(c); sinaToTencent.set(c, c); }
  }
  if (!parts.length) return new Map();
  const resp = await axios.get(SINA_HQ_URL + parts.join(','), {
    headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn/' },
    timeout: 8000,
    responseType: 'arraybuffer'
  });
  const body = iconv.decode(Buffer.from(resp.data), 'GBK');
  const out = new Map();
  for (const [sc, tc] of sinaToTencent.entries()) {
    const d = _parseSinaIndexRaw(sc, body);
    if (d) out.set(tc, d);
  }
  return out;
}

async function getMarketOverview() {
  // 合并 cn / us / sectors / topbar 四组，按 code 去重
  const seen = new Set();
  const all = [...MARKET_INDEX_GROUPS.cn, ...MARKET_INDEX_GROUPS.us, ...MARKET_INDEX_GROUPS.sectors, ...MARKET_INDEX_GROUPS.topbar]
    .filter(i => (seen.has(i.code) ? false : (seen.add(i.code), true)));

  // 按数据源拆分：腾讯行情覆盖 A股/港股/美股指数；东方财富覆盖全球指数（如日经225）
  const tencentItems = all.filter(i => i.source !== 'eastmoney');
  const eastmoneyItems = all.filter(i => i.source === 'eastmoney');

  let text = '';
  if (tencentItems.length) {
    const url = `https://qt.gtimg.cn/q=${tencentItems.map(i => i.code).join(',')}`;
    try {
      const resp = await axios.get(url, {
        headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
        timeout: 10000,
        responseType: 'arraybuffer'
      });
      text = iconv.decode(Buffer.from(resp.data), 'GBK');
    } catch (e) {
      // [20261015b] 腾讯 qt 整批失败 → 新浪整批兜底（s_sh…/rt_hk…/gb_…），消除 qt.gtimg.cn 单点。
      // 新浪也失败才向上抛（维持原 500 行为，绝不伪造数据）。
      console.warn('[MarketOverview] 腾讯行情批量失败，切换新浪兜底:', e.message);
      try {
        const sinaMap = await fetchSinaIndicesBatch(tencentItems.map(i => i.code), []);
        if (sinaMap.size > 0) {
          markDegraded('sina'); // [20261111f] 降级埋点：腾讯批量行情失败→新浪整批兜底
          text = '__SINA_FALLBACK__' + JSON.stringify([...sinaMap.entries()]);
        } else {
          throw new Error('新浪兜底也无数据');
        }
      } catch (e2) {
        console.error('[MarketOverview] 新浪兜底也失败:', e2.message);
        throw e;
      }
    }
  }

  // 东方财富全球指数行情（腾讯 qt.gtimg.cn 不提供日经225等代码）。
  // [20261015b] 主源改为新浪 int_nikkei（38ms 实测稳定，字段含名称/点位/涨跌点/涨跌%）；
  // 东财 push2 双 host（fetchEastmoneyIndex）降为备胎——本机 push2 族常年被 TLS 重置（2026-10-15 全天
  // socket hang up 实测），但换网络环境可能恢复，故保留不删。优先级：新浪 → 东财。
  const eastmoneyMap = new Map();
  if (eastmoneyItems.length) {
    for (const item of eastmoneyItems) {
      const secid = item.secid || item.code;
      // 先走新浪全球指数（key 用原 code，与 parse() 的 eastmoneyMap 命中逻辑一致）
      const sinaCode = SINA_GLOBAL_INDEX_CODES[item.code];
      if (sinaCode) {
        try {
          const sm = await fetchSinaIndicesBatch([], [sinaCode]);
          const d = sm.get(sinaCode);
          if (d) {
            eastmoneyMap.set(item.code, {
              code: item.code,
              name: item.name || d.name,
              price: d.price,
              prevClose: d.prevClose,
              change: d.change,
              changePct: d.changePct
            });
            continue;
          }
        } catch (e) {
          console.warn('[MarketOverview] 新浪全球指数失败，转东财备胎:', item.code, e.message);
        }
      }
      try {
        const r = await fetchEastmoneyIndex(secid);
        eastmoneyMap.set(item.code, {
          code: r.code,
          name: item.name || r.name,
          price: r.price,
          prevClose: r.prevClose,
          change: r.change,
          changePct: r.changePct
        });
      } catch (e) {
        console.warn('[MarketOverview] 东方财富指数行情获取失败:', item.code, e.message);
      }
    }
  }

  // [20261015b] 新浪兜底数据的还原：腾讯整批失败时 text 是 '__SINA_FALLBACK__' + JSON(Map)。
  // 命中顺序：东财全球指数 → 新浪兜底 → 腾讯原始文本（正常路径下只有腾讯文本存在，行为不变）。
  let sinaFallbackMap = null;
  if (text.startsWith('__SINA_FALLBACK__')) {
    try {
      sinaFallbackMap = new Map(JSON.parse(text.slice('__SINA_FALLBACK__'.length)));
    } catch (e) { sinaFallbackMap = null; }
    if (!sinaFallbackMap) text = ''; // 兜底数据损坏时不许拿垃圾字符串去正则匹配
  }

  function parse(code) {
    if (eastmoneyMap.has(code)) return eastmoneyMap.get(code);
    if (sinaFallbackMap && sinaFallbackMap.has(code)) return sinaFallbackMap.get(code);
    const m = text.match(new RegExp('v_' + code + '\\s*=\\s*"([^"]+)"'));
    if (!m) return null;
    const f = m[1].split('~');
    if (f.length < 10) return null;
    return {
      code: f[2] || code,
      name: f[1] || '',
      price: parseFloat(f[3]) || 0,
      prevClose: parseFloat(f[4]) || 0,
      change: parseFloat(f[31]) || 0,
      changePct: parseFloat(f[32]) || 0
    };
  }

  function group(list) {
    return list.map(i => {
      const d = parse(i.code);
      if (d) return d;
      return { code: i.code, name: i.name, price: null, prevClose: null, change: 0, changePct: 0, unavailable: true };
    });
  }

  // 板块涨跌前5：优先用同花顺「行业板块」一览（本机网络稳定，与东方财富行情软件口径高度对应）；
  // 若同花顺失败，再尝试东方财富 push2（本机常被 TLS 重置/连接掐断，可用性低）；
  // 再回退到腾讯行情 54 个主要行业指数；最后才用 12 个固定样本。
  let sectorBlock = null;
  let thsSectorAll = null;   // 全量板块只采用同花顺单层级，东财多层级成交额重复计不适用于拥挤度
  let sectorError = null;
  try {
    sectorBlock = await getThsSectorRanking();
    thsSectorAll = sectorBlock && sectorBlock.allSectors ? sectorBlock.allSectors : null;
  } catch (e) {
    sectorError = e;
    console.warn('[MarketOverview] 同花顺行业板块获取失败:', e.message);
  }
  if (!sectorBlock) {
    try {
      sectorBlock = await getEastmoneySectorRanking();
    } catch (e) {
      sectorError = e;
      console.warn('[MarketOverview] 东方财富行业板块获取失败:', e.message);
    }
  }
  if (!sectorBlock) {
    try {
      sectorBlock = await getTencentSectorRanking();
    } catch (e) {
      sectorError = e;
      console.warn('[MarketOverview] 腾讯行业指数获取失败，回退到 12 指数样本:', e.message);
    }
  }
  if (!sectorBlock) {
    const sectorList = group(MARKET_INDEX_GROUPS.sectors);
    const availSectors = sectorList.filter(s => !s.unavailable);
    const upList = availSectors.filter(s => s.changePct > 0).sort((a, b) => b.changePct - a.changePct);
    const downList = availSectors.filter(s => s.changePct < 0).sort((a, b) => a.changePct - b.changePct);
    const flatList = availSectors.filter(s => s.changePct === 0);
    sectorBlock = {
      sectorsUp: upList.slice(0, 5),
      sectorsDown: downList.slice(0, 5),
      sectorSource: '腾讯行情·中证/国证指数(样本)',
      sectorIsEastmoney: false,
      sectorTotal: availSectors.length,
      sectorUpCount: upList.length,
      sectorDownCount: downList.length,
      sectorFlatCount: flatList.length,
      sectorDate: localDate(),
    };
  }
  // 20260911：面板「行业板块涨/跌幅前5 + 涨跌家数」以东方财富口径为准（申万细分行业，含地面兵装等细分板块，
  // 与用户在东财行情软件所见一致）；全量板块 sectorAll 仍沿用同花顺单层级源——东财为申万多层级，成交额跨层级重复计，
  // 仅适用榜单展示、不适用于行业拥挤度（拥挤度需单层级、不重复的成交额）。
  let panelBlock = null;
  // 当日最多涨停/跌停板块（20261015l）：与面板同一次获取，但属全市场事实、与榜单用哪个源渲染解耦
  // （盘中面板切同花顺时仍保留——池数据本身实时且自含信息，不与榜单分类口径混用）。
  let limitBoardTops = { topLimitUpBoard: null, topLimitDownBoard: null };
  try {
    panelBlock = await getEastmoneySectorRanking();
    limitBoardTops = {
      topLimitUpBoard: panelBlock.topLimitUpBoard || null,
      topLimitDownBoard: panelBlock.topLimitDownBoard || null,
    };
  } catch (e) {
    console.warn('[MarketOverview] 东方财富行业板块(面板口径)获取失败，沿用原源:', e.message);
  }
  // 20261009 开盘日实时性守门：东财「数据中心」通道是收盘口径报表（盘中 TRADE_DATE 停在上一交易日），
  // 而 push2 实时族在本机常被对端掐断（失败后还进 10 分钟静默期）→ 开盘日盘中面板会静默退化为「昨收数据」，
  // 违反「开盘日的数据口径必须是实时的」。规则：今日为交易日、已开盘（≥09:15）且数据中心数据日期早于今日时，
  // 面板改用同花顺实时源（同申万二级口径）；待东财收盘报表更新至今日、或非交易日/盘前，自动切回东财口径
  //（彼时它就是最新口径，且分类口径与东财行情软件完全同源）。
  let panelRealtimeSwitched = false;
  let emStaleDate = null;
  if (panelBlock && panelBlock.sectorChannel === 'datacenter') {
    emStaleDate = panelBlock.sectorDataDate || panelBlock.sectorDate || null;
    const _nowD = new Date();
    const hhmm = `${String(_nowD.getHours()).padStart(2, '0')}:${String(_nowD.getMinutes()).padStart(2, '0')}`;
    const staleIntraday = !!emStaleDate && emStaleDate < localDate()
      && isTradingDay(localDate()) && hhmm >= '09:15';
    if (staleIntraday) {
      try {
        const thsPanel = (sectorBlock && sectorBlock.sectorSource === '同花顺·行业板块')
          ? sectorBlock                       // 主链路已取到同花顺实时数据，直接复用（带 30s 缓存，无额外开销）
          : await getThsSectorRanking();      // 主链路同花顺偶发失败时重取一次
        if (thsPanel && Array.isArray(thsPanel.sectorsUp) && thsPanel.sectorsUp.length) {
          panelBlock = thsPanel;
          panelRealtimeSwitched = true;
        }
      } catch (e2) {
        // 同花顺实时源也不可用：保留东财收盘口径，前端仍如实标注「截至 X · 收盘口径」
        console.warn('[MarketOverview] 盘中实时守门：同花顺实时源不可用，保留东财收盘口径:', e2.message);
      }
    }
  }
  const panel = panelBlock || sectorBlock;
  const panelSource = panel.sectorSource;
  const panelIsEastmoney = panelBlock ? !!panelBlock.sectorIsEastmoney : !!sectorBlock.sectorIsEastmoney;

  // 面板口径提示：非东方财富口径时明确警示，避免用户拿不同分类口径去对比东财行情软件。
  let panelWarning = null, panelNote = null;
  if (panelIsEastmoney) {
    panelNote = panel.sectorChannel === 'datacenter'
      ? `东方财富·行业板块口径（东财数据中心报表，板块分类与东方财富行情软件「行业板块」同源），榜单按申万${SW_LEVEL_UNIFIED}口径统一分级；数据截至 ${panel.sectorDataDate || panel.sectorDate}`
      : '东方财富·行业板块口径（申万细分行业，含地面兵装等细分板块），与东方财富行情软件板块榜一致';
  } else if (panelSource === '同花顺·行业板块') {
    panelNote = panelRealtimeSwitched
      ? `开盘日盘中实时口径：东财实时推送接口本机不可达，面板已切换同花顺实时源（申万${SW_LEVEL_UNIFIED}口径统一分级）；东财数据中心收盘报表数据截至 ${emStaleDate || '—'}，其更新至今日（收盘后）将自动切回东财口径`
      : '东方财富接口本机不可达，暂用同花顺行业板块备用源；已按申万二级口径统一分级（与 7 日提醒卡一致），分类细节与东方财富「行业板块」可能略有差异';
  } else {
    panelWarning = '东方财富实时板块接口受限，已回退其他数据源；其分类口径与东方财富「行业板块」不同，请勿直接对比东方财富数据';
  }

  // 20260921g：中国指数 / 美国指数两行的**真实数据源**（供「实时大盘」逐行标注数据源）。
  // 这两行的成分指数目前全部由腾讯行情供给；只有配置了 source:'eastmoney' 的指数才会走东方财富
  // （如顶栏日经225）。东财 push2 主机族在本机被对端重置，故此处按实际情况如实标注，不做美化。
  const indexList = [...MARKET_INDEX_GROUPS.cn, ...MARKET_INDEX_GROUPS.us];
  const indexEmCount = indexList.filter(i => i.source === 'eastmoney').length;
  const indexSource = indexEmCount === 0
    ? '腾讯行情'
    : (indexEmCount === indexList.length ? '东方财富·行情' : '腾讯行情 + 东方财富（部分）');
  const indexIsEastmoney = indexEmCount === indexList.length;

  // 20261021a：🇺🇸 美国指数行末尾追加「美债 10 年期收益率」（用户 2026-10-21 要求）。
  // 注意三条口径纪律：
  //   ① 与三个美股指数同一行并列，但口径不同（收益率 vs 点位），条目带 kind:'yield' 由前端单独渲染
  //     （% + bp），不套 fmt()/fmtPct() 的点位口径，避免出现「5.15」被当成点位或「+1.18%」被当成涨跌幅。
  //   ② 行来源标签必须改成「腾讯行情 + 美国财政部（日线）」——它是日线数据，不许挂在「腾讯行情」名下，
  //     更不许让人以为和道指/纳指一样是实时报价。
  //   ③ 取不到就**不追加**（卡片缺失优于伪造），失败只 warn，不影响整行其余三个指数。
  const usList = group(MARKET_INDEX_GROUPS.us);
  let usSource = indexSource;
  try {
    const bond = await getUs10yYield();
    if (bond) {
      usList.push(bond);
      usSource = `${indexSource} + ${bond.sourceLabel}（日线）`;
    }
  } catch (e) {
    console.warn('[MarketOverview] 美债10年期收益率获取失败（该项不展示）:', e && e.message ? e.message : e);
  }

  return {
    cn: group(MARKET_INDEX_GROUPS.cn),
    us: usList,
    usSource,
    topbar: group(MARKET_INDEX_GROUPS.topbar),
    indexSource,
    indexIsEastmoney,
    sectorsUp: panel.sectorsUp,
    sectorsDown: panel.sectorsDown,
    topLimitUpBoard: limitBoardTops.topLimitUpBoard,    // 当日最多涨停板块 { name, count, leader, date } | null（20261015l）
    topLimitDownBoard: limitBoardTops.topLimitDownBoard,
    panelSource,                                   // 面板（涨跌幅前5）数据源
    panelIsEastmoney,
    sectorSource: sectorBlock.sectorSource,        // 全量板块(sectorAll)来源：供拥挤度/情绪模块标注，保持原语义
    sectorIsEastmoney: !!sectorBlock.sectorIsEastmoney,
    sectorWarning: panelWarning,
    sectorNote: panelNote,
    sectorTotal: panel.sectorTotal,
    sectorUpCount: panel.sectorUpCount,
    sectorDownCount: panel.sectorDownCount,
    sectorFlatCount: panel.sectorFlatCount,
    sectorDate: sectorBlock.sectorDate,
    sectorDataDate: panel.sectorDataDate || panel.sectorDate,  // 数据中心通道的数据日期（收盘口径），供面板如实标注是否盘中不更新
    sectorChannel: panel.sectorChannel,                        // 'push2'(实时 tick) | 'datacenter'(收盘口径) | 其他源
    sectorAll: thsSectorAll,   // 全量板块（含成交额），供行业拥挤度计算；固定使用同花顺单层级口径
    updatedAt: Date.now()
  };
}

// ---- 同花顺 行业板块 实时涨跌排名（本机网络最稳定）----
// 东方财富 push2 在本机常被 TLS 重置/连接掐断，返回的数据既不及时也不完整。
// 同花顺行业板块一览（90 个行业）与东方财富行情软件「行业板块」高度对应，且本机可稳定访问。
// 20260921f：层级改为按 parseSwSectorName 解析真实申万层级，榜单统一取二级（SW_LEVEL_UNIFIED）口径，
// 修正此前硬编码「一级」导致与东财口径 / 7日提醒卡分级不一致的问题。
let _thsSectorCache = { ts: 0, data: null };
async function getThsSectorRanking() {
  const now = Date.now();
  if (_thsSectorCache.data && now - _thsSectorCache.ts < 30000) {
    return _thsSectorCache.data;
  }
  const script = path.join(__dirname, '..', 'scripts', 'ths_sector_summary.py');
  const py = await findPythonForScript();
  if (!py) throw new Error('未找到 Python 解释器，无法调用同花顺板块接口');
  const out = await execFileAsync(py, [script], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: 25000,
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  const parsed = JSON.parse(out.stdout);
  if (parsed.error) throw new Error(parsed.error);
  const list = (parsed.sectors || []).map(s => ({
    code: s.code || '',
    name: s.name,
    swLevel: parseSwSectorName(s.name).swLevel,  // 真实申万层级（化学制药/半导体/电池…=二级，房地产/银行=一级）
    changePct: s.changePct || 0,
    amount: s.amount || 0,        // 板块当日总成交额（亿元）
    netInflow: s.netInflow || 0,  // 板块当日主力净流入（亿元），供板块资金流向备用源
    upCount: s.upCount || 0,
    downCount: s.downCount || 0,
    leader: s.leader || '',
    leaderKind: 'gainLead',
    unavailable: false,
  }));
  if (list.length < 30) throw new Error('同花顺板块数据不足: ' + list.length);
  // 统一分级（对齐 getEastmoneySectorRanking）：榜单只取 SW_LEVEL_UNIFIED（二级）层级，
  // 保证「板块涨跌幅前5」与东财口径、7日提醒卡分级一致，父子行业不混排。
  const lvList = list.filter(s => s.swLevel === SW_LEVEL_UNIFIED);
  const upList = lvList.filter(s => s.changePct > 0).sort((a, b) => b.changePct - a.changePct);
  const downList = lvList.filter(s => s.changePct < 0).sort((a, b) => a.changePct - b.changePct);
  const flatList = lvList.filter(s => s.changePct === 0);
  const result = {
    sectorsUp: upList.slice(0, 5),
    sectorsDown: downList.slice(0, 5),
    allSectors: list,             // 全量板块（含成交额，未过滤层级）→ 供行业拥挤度计算与资金流名称→层级映射；勿按层级过滤
    sectorSource: '同花顺·行业板块',
    sectorIsEastmoney: false,
    sectorTotal: lvList.length,
    sectorUpCount: upList.length,
    sectorDownCount: downList.length,
    sectorFlatCount: flatList.length,
    sectorDate: parsed.date || localDate(),
  };
  _thsSectorCache = { ts: now, data: result };
  return result;
}

// 探测 Python 解释器：结果记忆化，整个进程只探测一次；且改为异步，
// 不再用同步 execFileSync 阻塞事件循环（避免分析期间服务端冻结、其他请求排队）。
// [20261015a] 修复：失败不再永久缓存——受管 Python 是指向 WorkBuddy 应用资源目录的符号链接
// （versions/3.13.12 → .../resources/vendor/python），WorkBuddy 自更新重写该目录的几秒窗口内
// 探测会全部失败（实测 2026-10-15 11:01 服务器启动恰逢更新，"did not find executable"），
// 若失败被进程级永久缓存，之后 Python 恢复也无法自愈（表现为情绪模型 8 因子权重归零、
// 同花顺板块/融资余额/汇率等全部缺失，直到手动重启）。现改为：失败只冷却 60s，到期自动重探。
let _pyBinChecked = false;
let _pyBinCache = null;
let _pyBinFailUntil = 0;
const PY_BIN_FAIL_COOLDOWN_MS = 60 * 1000;
async function findPythonForScript() {
  if (_pyBinChecked) return _pyBinCache;
  if (Date.now() < _pyBinFailUntil) return null; // 冷却期内直接复用失败结论，不重复探测
  const candidates = [
    process.env.PYTHON_BIN,
    'C:/Users/16507/.workbuddy/binaries/python/envs/default/Scripts/python.exe',
    'C:/Users/16507/.workbuddy/binaries/python/versions/3.13.12/python.exe',
    'python3',
    'python',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      await execFileAsync(c, ['--version'], { timeout: 5000, windowsHide: true });
      _pyBinCache = c;
      _pyBinChecked = true;
      return c;
    } catch (e) {
      // try next
    }
  }
  _pyBinCache = null;
  _pyBinFailUntil = Date.now() + PY_BIN_FAIL_COOLDOWN_MS; // [20261015a] 失败仅冷却 60s，到期重探
  return null;
}

// ---- 东方财富 行业板块 实时涨跌排名（真正的"板块涨跌幅榜"）----
// 替代原先仅 12 个中证/国证指数的做法（样本太小、不具代表性，今日全样本下跌时
// 会错误地把"跌幅最小的板块"当成"涨幅前五"）
let _sectorRankingCache = { ts: 0, data: null };
// push2 族「行情推送」通道的静默期：本机对该族的请求常被对端在 TLS 握手后重置
// （HTTPS 与纯 HTTP(80) 一样），连续失败后短时间内不再重试（直接走数据中心报表通道），
// 避免每次刷新都白等数秒（20260921i 实测：静默期内 363ms vs 首轮 3637ms）。
let _emPush2DownUntil = 0;
const EM_PUSH2_COOLDOWN_MS = 10 * 60 * 1000;

/**
 * 通道 A：东财「行情推送」clist（push2 族镜像）—— 真·盘中实时，但本机常被对端掐断。
 * 东方财富「行业板块」实时排名：fs=m:90+t:2（BK 行业板块，与东方财富官网板块榜一致）。
 * 任一镜像可达即采用；全部失败则抛错，由 getEastmoneySectorRanking 改走通道 B。
 */
async function _fetchEmPush2SectorRows() {
  const hosts = [
    'https://push2.eastmoney.com',
    'https://push2delay.eastmoney.com',
    'https://82.push2.eastmoney.com',
    'https://16.push2.eastmoney.com',
  ];
  // 东财 clist 单页上限 100 条；需分页取全量（约 5 页，覆盖约 500 个细分板块），
  // 否则只拿到「按涨跌幅降序的前 100 条」，跌幅榜会误取"跌得最少"的板块（真正的重挫板块被截断）。
  const pagePath = (pn) => `/api/qt/clist/get?pn=${pn}&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3&fs=m:90+t:2&fields=f12,f14,f2,f3,f62,f6,f104,f105,f128`;
  async function fetchPage(host, pn) {
    const url = host + pagePath(pn);
    try {
      const resp = await axios.get(url, {
        headers: {
          'User-Agent': UA,
          'Referer': 'https://quote.eastmoney.com/',
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        timeout: 10000,
      });
      const dd = resp.data && resp.data.data;
      if (dd && Array.isArray(dd.diff)) return { rows: dd.diff, total: Number(dd.total) || dd.diff.length };
    } catch (e) {
      // Node 的 TLS 指纹被中间设备重置时，用系统 curl（schannel）二次尝试
      try {
        const out = await execFileAsync('curl', ['-s', '--max-time', '10', url], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
        const json = JSON.parse(out.stdout);
        const dd = json && json.data;
        if (dd && Array.isArray(dd.diff)) return { rows: dd.diff, total: Number(dd.total) || dd.diff.length };
      } catch (e2) { /* 忽略，返回 null 由上层处理 */ }
    }
    return null;
  }
  // 先用第 1 页探测可用镜像，再在该镜像上分页取全量
  let rows = [], total = 0, hostUsed = null, lastErr = null;
  for (const host of hosts) {
    const r = await fetchPage(host, 1);
    if (r && r.rows.length) { rows = r.rows; total = r.total; hostUsed = host; break; }
    lastErr = new Error('镜像不可达: ' + host);
  }
  if (!rows.length) {
    throw new Error('东方财富行业板块获取失败(全部镜像不可达): ' + (lastErr && lastErr.message));
  }
  const maxPages = Math.min(10, Math.ceil((total || rows.length) / 100));
  for (let pn = 2; pn <= maxPages; pn++) {
    // 东财镜像偶发抖动：单页失败重试一次，避免分页只取到第 1 页
    // （只取到第 1 页时全为上涨板块，跌幅榜会为空、涨跌家数失真，违反「数据一致性」）。
    let r = await fetchPage(hostUsed, pn);
    if (!r || !r.rows.length) r = await fetchPage(hostUsed, pn);
    if (!r || !r.rows.length) break;
    rows = rows.concat(r.rows);
    if (rows.length >= (total || Infinity)) break;
  }
  return rows.map(d => {
    const parsed = parseSwSectorName(d.f14);
    return {
      code: d.f12,
      name: parsed.name,
      rawName: parsed.rawName,
      swLevel: parsed.swLevel,
      price: parseFloat(d.f2) || 0,
      changePct: parseFloat(d.f3) || 0,
      mainFlow: parseFloat(d.f62) || 0,
      amount: (parseFloat(d.f6) || 0) / 1e8,   // 成交额：元 → 亿元
      upCount: parseInt(d.f104, 10) || 0,
      downCount: parseInt(d.f105, 10) || 0,
      leader: d.f128 || '',
      leaderKind: 'gainLead',
      unavailable: false,
    };
  });
}

/**
 * 通道 B：东财「数据中心」报表 RPT_INDUSTRY_FUNDFLOW —— datacenter-web 稳定可达。
 * 与通道 A **同为东财口径、同源板块分类**（BOARD_CODE 即东财行业板块代码），字段对应：
 *   BOARD_NAME↔f14 / CHANGE_RATE↔f3 / NET_INFLOW↔f62 / MAX_NETINFLOW_SEC↔f204
 * 该报表逐交易日一行，取「最新交易日」的全部板块即为当日板块榜（单次请求 1 页 ≈130ms）。
 */
async function _fetchEmDcSectorRows() {
  const all = await fetchReport(REPORTS.INDUSTRY_FUNDFLOW, {
    sortColumns: 'TRADE_DATE', sortTypes: -1, pageSize: 300, pageNumber: 1,
  });
  if (!all.length) throw new Error('东财数据中心行业资金流报表无数据');
  const d0 = String(all[0].TRADE_DATE).slice(0, 10);
  const today = all.filter(r => String(r.TRADE_DATE).slice(0, 10) === d0);
  if (!today.length) throw new Error('东财数据中心行业资金流报表当日无数据');
  return today.map(r => {
    const parsed = parseSwSectorName(r.BOARD_NAME);
    return {
      code: r.BOARD_CODE || '',
      name: parsed.name,
      rawName: parsed.rawName,
      swLevel: parsed.swLevel,
      price: 0,                                   // 该报表不提供指数点位
      changePct: Number(r.CHANGE_RATE) || 0,
      mainFlow: Number(r.NET_INFLOW) || 0,
      amount: 0,                                  // 该报表不含成交额（全量成交额见 RPT_FUNDFLOW_BOARD）
      upCount: 0,
      downCount: 0,
      leader: r.MAX_NETINFLOW_SEC ? String(r.MAX_NETINFLOW_SEC).trim() : '',
      leaderKind: 'inflowMax',
      unavailable: false,
      dataDate: d0,
    };
  });
}

// ---- 当日涨停/跌停家数最多的行业板块（20261015l，用户需求：板块榜单两组末尾各加一卡）----
// 数据源：东财涨停/跌停股池（push2ex getTopicZTPool / getTopicDTPool，与 20261015j 炸板池同族，
// 本机实测稳定可达：2026-10-16 涨停池 61 行、跌停池 10 行，与乐咕涨停 61 互相印证）。
// 口径：按股池 hybk（东财行业名，缩略形式如「汽车零部」，保持原样不美化）聚合家数取 top1；
// 与榜首榜单同一次面板刷新、同一交易日；任一池取数失败 → 对应字段 null，前端不渲染该卡（不伪造）。
const LIMIT_POOL_COMMON = { ut: '7eea3edcaed734bea9cbfc24409ed989', dpt: 'wz.ztzt', Pageindex: 0, pagesize: 10000 };
async function _fetchTopicPool(url, sort, dateStr) {
  const { data } = await axios.get(url, {
    params: { ...LIMIT_POOL_COMMON, sort, date: dateStr },
    timeout: 8000,
    headers: { 'User-Agent': UA },
  });
  return (data && data.data && Array.isArray(data.data.pool)) ? data.data.pool : [];
}
/**
 * 聚合纯函数（可单测）：股池 → 涨停/跌停家数最多的行业 { name, count, leader }。
 * leader = 该行业中池内排序第一的个股名（涨停池 sort=fbt:asc 即封板最早；跌停池为池内首只）。
 * 并列第一时取先出现者（pool 顺序即东财排序，确定性规则）；无有效行业返回 null。
 */
function aggregateTopIndustry(pool) {
  const cnt = new Map();
  for (const p of (pool || [])) {
    const name = String((p && p.hybk) || '').trim();
    if (!name) continue;
    cnt.set(name, (cnt.get(name) || 0) + 1);
  }
  let top = null;
  for (const [name, count] of cnt) {
    if (!top || count > top.count) top = { name, count, leader: '' };
  }
  if (top) {
    const first = (pool || []).find(p => String((p && p.hybk) || '').trim() === top.name);
    if (first) top.leader = String(first.n || '').trim();
  }
  return top;
}
async function fetchLimitBoardTops(dateYYYYmmDD) {
  const ds = dateYYYYmmDD || localDate();
  const out = { topLimitUpBoard: null, topLimitDownBoard: null };
  try {
    const t = aggregateTopIndustry(await _fetchTopicPool('https://push2ex.eastmoney.com/getTopicZTPool', 'fbt:asc', ds));
    if (t) out.topLimitUpBoard = { ...t, date: ds };
  } catch (e) { console.warn('[LimitBoardTop] 涨停池取数失败:', e.message); }
  try {
    const t = aggregateTopIndustry(await _fetchTopicPool('https://push2ex.eastmoney.com/getTopicDTPool', 'fund:asc', ds));
    if (t) out.topLimitDownBoard = { ...t, date: ds };
  } catch (e) { console.warn('[LimitBoardTop] 跌停池取数失败:', e.message); }
  return out;
}

async function getEastmoneySectorRanking() {
  const now = Date.now();
  if (_sectorRankingCache.data && now - _sectorRankingCache.ts < 30000) {
    return _sectorRankingCache.data;
  }
  // 东财双通道：A 行情推送族（实时 tick，本机常被对端重置）→ B 数据中心报表（同为东财口径，稳定可达）。
  // 两者都是东财口径，故无论走哪条，对外都标注为东方财富；仅「实时 tick / 报表快照」不同（sectorChannel）。
  let rawList = null, channel = null, lastErr = null;
  if (Date.now() >= _emPush2DownUntil) {
    try {
      rawList = await _fetchEmPush2SectorRows();
      channel = 'push2';
      _emPush2DownUntil = 0;
    } catch (e) {
      lastErr = e;
      _emPush2DownUntil = Date.now() + EM_PUSH2_COOLDOWN_MS;
      console.warn('[EastmoneySector] 行情推送族不可达，转东财数据中心报表通道:', e.message);
    }
  } else {
    lastErr = new Error('push2 族处于静默期（近期连续失败），本次直接走数据中心报表');
  }
  if (!rawList) {
    try {
      rawList = await _fetchEmDcSectorRows();
      channel = 'datacenter';
    } catch (e) {
      lastErr = new Error((lastErr ? lastErr.message + '；' : '') + e.message);
    }
  }
  if (!rawList || !rawList.length) {
    throw new Error('东方财富行业板块获取失败(行情族与数据中心报表均不可达): ' + (lastErr && lastErr.message));
  }
  // 统一分级（20260916）：先按 SW_LEVEL_UNIFIED 过滤掉其他层级，再做基础名去重 ——
  // 保证首页榜单只含同一申万层级，父子行业不再同时上榜、资金不再重复计入。
  const lvList = rawList.filter(s => s.swLevel === SW_LEVEL_UNIFIED);
  // 同一主题可能同时存在「XXⅡ / XXⅢ」两条（数值相同），按基础名去重（保留绝对值较大的那条，统一用基础名展示）。
  const seen = new Map();
  for (const s of lvList) {
    const base = String(s.name || '').trim();
    const ex = seen.get(base);
    if (!ex || Math.abs(s.changePct) > Math.abs(ex.changePct)) seen.set(base, s);
  }
  const list = [...seen.values()];
  // 涨幅前五：只从实际上涨的板块中取；跌幅前五：只从实际下跌的板块中取。
  // 普涨/普跌时，避免把“涨幅最小的板块”误标为跌幅前五，或反之。
  const upList = list.filter(s => s.changePct > 0).sort((a, b) => b.changePct - a.changePct);
  const downList = list.filter(s => s.changePct < 0).sort((a, b) => a.changePct - b.changePct);
  const flatList = list.filter(s => s.changePct === 0);
  const result = {
    sectorsUp: upList.slice(0, 5),
    sectorsDown: downList.slice(0, 5),
    allSectors: rawList,          // 全量（含各层级）：仅供板块资金流向做「名称→申万层级」兜底映射；榜单请用 sectorsUp/Down
    sectorSource: channel === 'push2' ? '东方财富·行业板块' : '东方财富·行业板块（数据中心）',
    sectorIsEastmoney: true,
    sectorChannel: channel,                                                          // 'push2'(实时 tick) | 'datacenter'(数据中心报表)
    sectorDataDate: (rawList.find(s => s.dataDate) || {}).dataDate || null,           // 数据中心通道的数据日期，供面板如实标注
    sectorTotal: list.length,
    sectorUpCount: upList.length,
    sectorDownCount: downList.length,
    sectorFlatCount: flatList.length,
    sectorDate: localDate(),
  };
  // 当日最多涨停/跌停板块（20261015l）：与榜单同源同日；双池各自容错，失败字段为 null（前端不渲染该卡，不伪造）
  try {
    const tops = await fetchLimitBoardTops(String(localDate()).replace(/-/g, ''));
    result.topLimitUpBoard = tops.topLimitUpBoard;
    result.topLimitDownBoard = tops.topLimitDownBoard;
  } catch (e) { console.warn('[LimitBoardTop] 聚合失败:', e.message); }
  _sectorRankingCache = { ts: now, data: result };
  return result;
}

// ---- 腾讯行情 行业指数 备选排名（东方财富 push2 被屏蔽时使用）----
// 覆盖 54 个主要中证/国证行业主题指数，远比原先 12 个样本有代表性。
const TENCENT_SECTOR_CODES = [
  { code: 'sz399997', name: '中证白酒' }, { code: 'sz399986', name: '中证银行' },
  { code: 'sz399989', name: '中证医疗' }, { code: 'sz399975', name: '证券公司' },
  { code: 'sz399967', name: '中证军工' }, { code: 'sz399971', name: '中证传媒' },
  { code: 'sz399998', name: '中证煤炭' }, { code: 'sh000922', name: '中证红利' },
  { code: 'sz399808', name: '中证新能' }, { code: 'sz399932', name: '中证消费' },
  { code: 'sz980017', name: '国证芯片' }, { code: 'sh000827', name: '中证环保' },
  { code: 'sh000928', name: '中证能源' }, { code: 'sh000929', name: '800材料' },
  { code: 'sh000930', name: '800工业' }, { code: 'sh000931', name: '800可选' },
  { code: 'sh000932', name: '中证消费' }, { code: 'sh000933', name: '中证医药' },
  { code: 'sh000934', name: '中证金融' }, { code: 'sh000935', name: '中证信息' },
  { code: 'sh000936', name: '800通信' }, { code: 'sh000937', name: '800公用' },
  { code: 'sh000941', name: '新能源' }, { code: 'sh000944', name: '内地资源' },
  { code: 'sh000945', name: '内地运输' }, { code: 'sh000949', name: '中证农业' },
  { code: 'sz399395', name: '国证有色' }, { code: 'sz399396', name: '国证食品' },
  { code: 'sz399397', name: '国证文化' }, { code: 'sz399398', name: '绩效指数' },
  { code: 'sz399399', name: '中经GDP' }, { code: 'sz399431', name: '国证银行' },
  { code: 'sz399432', name: '智能汽车' }, { code: 'sz399433', name: '国证交运' },
  { code: 'sz399434', name: '数字传媒' }, { code: 'sz399435', name: '国证农牧' },
  { code: 'sz399436', name: '绿色煤炭' }, { code: 'sz399437', name: '证券龙头' },
  { code: 'sz399438', name: '绿色电力' }, { code: 'sz399439', name: '国证油气' },
  { code: 'sz399440', name: '国证钢铁' }, { code: 'sz399803', name: '工业4.0' },
  { code: 'sz399804', name: '中证体育' }, { code: 'sz399805', name: '互联金融' },
  { code: 'sz399806', name: '环境治理' }, { code: 'sz399807', name: '高铁产业' },
  { code: 'sz399809', name: '保险主题' }, { code: 'sz399810', name: 'CSSW传媒' },
  { code: 'sz399811', name: 'CSSW电子' }, { code: 'sz399812', name: '养老产业' },
  { code: 'sz399813', name: '中证国安' }, { code: 'sz399814', name: '大农业' },
  { code: 'sz399815', name: '5G' }, { code: 'sz399816', name: '新材料' },
  { code: 'sz399817', name: '生物医药' }, { code: 'sz399818', name: '医疗器械' },
  { code: 'sz399959', name: '军工指数' }
];

let _tencentSectorCache = { ts: 0, data: null };
async function getTencentSectorRanking() {
  const now = Date.now();
  if (_tencentSectorCache.data && now - _tencentSectorCache.ts < 30000) {
    return _tencentSectorCache.data;
  }
  const codes = TENCENT_SECTOR_CODES.map(s => s.code).join(',');
  const url = `https://qt.gtimg.cn/q=${codes}`;
  const resp = await axios.get(url, {
    headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
    timeout: 12000,
    responseType: 'arraybuffer'
  });
  const text = iconv.decode(Buffer.from(resp.data), 'GBK');
  const list = [];
  const regex = /v_(\w+)\s*=\s*"([^"]+)"/g;
  let m;
  while ((m = regex.exec(text)) !== null) {
    const code = m[1];
    const fields = m[2].split('~');
    if (fields.length < 45) continue;
    const meta = TENCENT_SECTOR_CODES.find(s => s.code === code);
    if (!meta) continue;
    const price = parseFloat(fields[3]) || 0;
    const prevClose = parseFloat(fields[4]) || 0;
    const changePct = parseFloat(fields[32]) || 0;
    if (price <= 0 || prevClose <= 0) continue; // 过滤停牌/无数据指数
    list.push({
      code,
      name: meta.name,
      price,
      changePct,
      unavailable: false,
    });
  }
  if (list.length < 15) throw new Error('腾讯行业指数有效数据不足');
  const upList = list.filter(s => s.changePct > 0).sort((a, b) => b.changePct - a.changePct);
  const downList = list.filter(s => s.changePct < 0).sort((a, b) => a.changePct - b.changePct);
  const flatList = list.filter(s => s.changePct === 0);
  const result = {
    sectorsUp: upList.slice(0, 5),
    sectorsDown: downList.slice(0, 5),
    sectorSource: '腾讯行情·行业指数',
    sectorTotal: list.length,
    sectorUpCount: upList.length,
    sectorDownCount: downList.length,
    sectorFlatCount: flatList.length,
    sectorDate: localDate(),
  };
  _tencentSectorCache = { ts: now, data: result };
  return result;
}

async function fetchTencentHistory(tencentCode, count = 320) {
  // 20261021g：主机族降级（ifzq 整段 501 时自动切 web.ifzq，避免日K全线降级）
  const data = await getKlineJson(`/appstock/app/fqkline/get?param=${tencentCode},day,,,${count},qfq`, {
    headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
    timeout: 8000
  });
  let dayData = data?.data?.[tencentCode]?.qfqday || data?.data?.[tencentCode]?.day || [];
  if (!Array.isArray(dayData) || dayData.length === 0) return [];

  // 20261019b：腾讯日K volume 主板为「手」、科创板(688/689)为「股」——统一归一为「手」（既有契约）
  const volDiv = tencentVolumeUnitIsShares(tencentCode) ? 100 : 1;
  const bars = dayData.map(d => ({
    date: d[0],
    open: parseFloat(d[1]),
    close: parseFloat(d[2]),
    high: parseFloat(d[3]),
    low: parseFloat(d[4]),
    volume: (parseFloat(d[5]) || 0) / volDiv
  }));
  // [20261111e 链路5] 数据源标注：三级降级链（腾讯→东财→新浪）命中哪个源必须可追溯（数据诚实性铁律）。
  // meta 挂在数组上（先例：getHistoryPeriod 的 .meta），非数组元素，不影响任何既有遍历/序列化消费方。
  bars.meta = { source: '腾讯日K(ifzq.gtimg.cn)', volumeUnit: '手' };
  return bars;
}

/**
 * 腾讯「不复权」日K → { date: rawClose } 映射（20261023f）
 * 用途：同花顺 all.js 是**前复权**价，历史段用 volume×前复权close 估成交额会系统性偏低
 * （实测 603288 2025-12 约 −2.3%~−3.5%）；腾讯 day（不带 qfq）是不复权原始价，
 * 与交易所成交额同口径，用它作 amount 还原基准，实测偏差 <1%。
 * 失败返回空 Map（调用方回退前复权 close，并如实标注），绝不阻塞同花顺主链。
 */
async function fetchTencentRawCloseMap(tencentCode, count = 400) {
  const map = new Map();
  try {
    const data = await getKlineJson(`/appstock/app/fqkline/get?param=${tencentCode},day,,,${count},`, {
      headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
      timeout: 8000,
    });
    const rows = data?.data?.[tencentCode]?.day || [];
    if (!Array.isArray(rows)) return map;
    for (const r of rows) {
      if (!Array.isArray(r) || r.length < 3) continue;
      const d = String(r[0] || '');
      const c = parseFloat(r[2]);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && isFinite(c) && c > 0) map.set(d, c);
    }
  } catch (e) {
    // best-effort：腾讯不可用时回退前复权估算，不阻塞主链（但错误必须留痕，不静默吞掉）
    console.warn('[TencentRawClose] 不复权日K取数失败，回退前复权估算:', e && e.message ? e.message : e);
  }
  return map;
}

// 腾讯日K按结束日期分段（单段上限约800根，count>800 会返回空）
async function fetchTencentHistoryEndingAt(tencentCode, endDate, count = 800) {
  const data = await getKlineJson(`/appstock/app/fqkline/get?param=${tencentCode},day,,${endDate},${count},qfq`, {
    headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
    timeout: 10000
  });
  let dayData = data?.data?.[tencentCode]?.qfqday || data?.data?.[tencentCode]?.day || [];
  if (!Array.isArray(dayData) || dayData.length === 0) return [];
  // 20261019b：同 fetchTencentHistory——科创板(688/689) volume 为「股」，归一为「手」
  const volDivEnd = tencentVolumeUnitIsShares(tencentCode) ? 100 : 1;
  const barsEnd = dayData.map(d => ({
    date: d[0],
    open: parseFloat(d[1]),
    close: parseFloat(d[2]),
    high: parseFloat(d[3]),
    low: parseFloat(d[4]),
    volume: (parseFloat(d[5]) || 0) / volDivEnd
  }));
  // [20261111e 链路5] 数据源标注（同 fetchTencentHistory.meta）
  barsEnd.meta = { source: '腾讯日K(ifzq.gtimg.cn·按结束日期)', volumeUnit: '手' };
  return barsEnd;
}

// 新浪日K线兜底（腾讯 web.ifzq 偶发 501 / 东财 push2his 偶发 socket hang up 时启用；返回结构与腾讯日K一致）
async function fetchSinaHistory(tencentCode, count = 320) {
  const url = `https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketData.getKLineData?symbol=${tencentCode}&scale=240&ma=5&datalen=${count}`;
  try {
    const resp = await axios.get(url, {
      headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn/' },
      timeout: 10000,
    });
    const arr = resp.data;
    if (!Array.isArray(arr) || arr.length === 0) return [];
    // [20261111e 链路5 B2 修复·100 倍量纲错位] 新浪日K volume 实测单位为「股」
    // （2026-11-11 sh601318 末根 49,827,393，与腾讯 quote 49,827,400 股一致，为腾讯日K 498,274 手的 100 倍）。
    // 日K 既有契约 volume 恒为「手」（20261021h：东财 f56 / 腾讯归一后均手），原实现直接透传，
    // 腾讯+东财全挂、新浪兜底命中时量能分析被静默虚增 100 倍（量比/均量/放量缩量全错）。现除以 100 归一为「手」。
    const bars = arr
      .map(d => ({
        date: d.day,
        open: parseFloat(d.open),
        close: parseFloat(d.close),
        high: parseFloat(d.high),
        low: parseFloat(d.low),
        volume: (parseFloat(d.volume) || 0) / 100,
      }))
      .filter(b => b.close > 0);
    // 数据源标注（同 fetchTencentHistory.meta）：降级命中哪个源必须可追溯
    bars.meta = { source: '新浪日K(quotes.sina.cn)', volumeUnit: '手' };
    return bars;
  } catch (e) {
    console.error('Sina history failed:', e.message);
    return [];
  }
}

// 长历史日K（约10年，原腾讯 web.ifzq 端点已停用 501；现行 ifzq.gtimg.cn 不支持 start/end 参数且回看上限约 2.6 年）：
// 改用新浪日K（datalen 实测上限约 1500 根 ≈ 6 年）作为长历史最佳可用源（供价格行为趋势推演），腾讯近 2.6 年日K 兜底。
async function getHistoryDeep(input, totalBars = 2400) {
  const info = detectMarket(input);
  if (info.market !== 'CN' && info.market !== 'HK') {
    return getHistory(input, '5y'); // 美股/其他市场沿用原通道
  }
  const chain = KLINE_CHAINS.deep;
  const collected = [];
  let longest = { bars: [], source: null };
  const attachChoice = (bars, chosen) => {
    bars.source = chosen.source;
    bars.lastDate = chosen.lastDate;
    bars.meta = { ...(bars.meta || {}), dataSource: chosen.source, lastDate: chosen.lastDate };
    if (chosen.gap) bars.meta.dataGaps = chosen.dataGaps;
    return bars;
  };
  for (const source of chain) {
    try {
      const bars = source === 'sina'
        ? await fetchSinaHistory(info.tencentCode, Math.min(totalBars, 1500))
        : await fetchTencentHistory(info.tencentCode, Math.min(totalBars, 700));
      if (!Array.isArray(bars) || bars.length === 0) continue;
      collected.push({ source, bars });
      if (bars.length > longest.bars.length) longest = { bars, source };
      const chosen = pickDailyBars(collected, { count: totalBars, chain, minBars: 1 });
      if (chosen && !chosen.stale) {
        if (source === 'tencent') markDegraded('tencent'); // 新浪长历史未提供最新末根，腾讯接管
        return attachChoice(chosen.bars, chosen);
      }
    } catch (e) {
      console.error(`${source} deep history failed:`, e.message);
    }
  }
  const chosen = pickDailyBars(collected, { count: totalBars, chain, minBars: 1 });
  if (chosen) {
    if (chosen.source === 'tencent') markDegraded('tencent');
    return attachChoice(chosen.bars, chosen);
  }
  if (longest.bars.length) {
    const lastDate = longest.bars[longest.bars.length - 1].date;
    return attachChoice(longest.bars, { source: longest.source, lastDate, dataGaps: [] });
  }
  return [];
}

// 新浪 60分钟 K线（scale=60）
// 为什么需要：腾讯 m60 单次硬上限 800 根（>800 静默回退 320）且不接受起止日期，无法分页；
// 新浪 quotes_service scale=60 实测单次可取 4023 根（≈4 年），最新一根收盘价与腾讯 m60 逐位一致
// （601318: 新浪 51.230 / 腾讯 51.23），同属不复权口径，故可无缝作为长窗口数据源。
// 返回结构与日K一致：{ date:'YYYY-MM-DD HH:mm', open, close, high, low, volume(手), amount(元), turnover }
async function fetchSinaKline60m(symbol, count = 800) {
  const info = detectMarket(symbol);
  const code = info.tencentCode; // sh601318 / sz000001
  const n = Math.max(1, parseInt(count, 10) || 800);
  const url = 'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData';
  const resp = await axios.get(url, {
    params: { symbol: code, scale: 60, ma: 'no', datalen: n },
    headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn/' },
    timeout: 20000,
    responseType: 'text',
  });
  // 新浪返回的是非严格 JSON（键名无引号），但实测为标准 JSON 数组；容错处理两种形态。
  let arr = [];
  try {
    arr = typeof resp.data === 'string' ? JSON.parse(resp.data) : resp.data;
  } catch (_) {
    const s = String(resp.data || '');
    const m = s.match(/\[[\s\S]*\]/);
    if (m) { try { arr = JSON.parse(m[0]); } catch (e2) { arr = []; } }
  }
  if (!Array.isArray(arr) || arr.length === 0) return [];
  return arr.map(b => {
    const raw = String(b.day || '');
    // 新浪格式：'2026-10-14 15:00:00' → 归一为 'YYYY-MM-DD HH:mm'（与腾讯 m60 完全同构）
    const date = raw.length >= 16 ? `${raw.slice(0, 10)} ${raw.slice(11, 16)}` : raw;
    const close = parseFloat(b.close);
    const volume = parseFloat(b.volume) || 0; // 股（新浪为股数）→ 统一换算为手
    const volHand = volume > 0 ? volume / 100 : 0;
    return {
      date,
      open: parseFloat(b.open),
      close,
      high: parseFloat(b.high),
      low: parseFloat(b.low),
      volume: volHand,
      amount: close * volume, // 元（新浪无成交额字段，按 close×股数估算）
      turnover: 0,
    };
  }).filter(d => d.close > 0);
}

// 腾讯 60分钟 K线（东财 push2his 在本机被 TLS 阻断，腾讯 mkline 稳定可用）
// 返回结构与日K一致：{ date:'YYYY-MM-DD HH:mm', open, close, high, low, volume(手), amount(元), turnover }
// 窗口能力说明：
//   count ≤ 800 → 走腾讯 m60（默认路径，行为与历史版本逐位一致）
//   count > 800 → 腾讯硬上限截断，自动切换新浪 scale=60（实测上限 4023 根），并在返回数组上挂
//                 `.meta = { source, requested, truncation }` 供上层做来源标注（不改变数组本身）
async function fetchTencentKline60m(tencentCode, count = 320) {
  const want = Math.max(1, parseInt(count, 10) || 320);
  // 长窗口（>800）改走新浪；这是唯一能满足"更长 60m 窗口"的可用通道
  if (want > 800) {
    try {
      const bars = await fetchSinaKline60m(tencentCode, want);
      if (bars.length > 5) {
        bars.meta = {
          source: 'sina(m60)',
          requested: want,
          truncation: bars.length < want ? `新浪 scale=60 实测上限约 4023 根，已返回 ${bars.length} 根` : null,
          // 诚实标注：新浪与腾讯在 10:30 / 14:00 两个整点的 K 线切分口径不同
          // （实测重叠 800 根中 49 根收盘价相差 0.02~0.06 元 ≈0.03%，双向随机；其余 11 个整点逐位一致）
          // 幅度远低于技术指标有效精度，不影响回测结论，但如实记录以便报告标注。
          caution: '新浪与腾讯 60m 在 10:30/14:00 两处切片口径存在 ≤0.06 元差异（其余整点一致），长窗口默认使用本数据源',
        };
        return bars;
      }
    } catch (e) {
      console.error('Sina 60m history failed, fallback to tencent 800:', e.message);
    }
  }
  // 腾讯 m60 上限：count>800 会被对端忽略并静默回退到默认 320（实测 800 有效、810 起失效）。
  // 这里强制夹紧到 [1,800]，避免调用方传大数导致样本量不升反降。
  const n = Math.min(want, 800);
  const url = `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${tencentCode},m60,,${n}`;
  const resp = await axios.get(url, {
    headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
    timeout: 10000,
  });
  const data = resp.data?.data?.[tencentCode];
  const bars = data?.m60 || [];
  if (!Array.isArray(bars) || bars.length === 0) return [];
  const out = bars.map(b => {
    const raw = String(b[0]);
    const date = /^\d{12}$/.test(raw)
      ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)} ${raw.slice(8, 10)}:${raw.slice(10, 12)}`
      : raw;
    const close = parseFloat(b[2]);
    const volume = parseFloat(b[5]) || 0; // 手
    const amount = parseFloat(b[6]) || (close * volume * 100); // 元（b[6] 缺省时按收盘价×股数兜底）
    return {
      date,
      open: parseFloat(b[1]),
      close,
      high: parseFloat(b[3]),
      low: parseFloat(b[4]),
      volume,
      amount,
      turnover: 0,
    };
  }).filter(d => d.close > 0);
  return out;
}

// Tencent minute data
async function fetchTencentMinutes(tencentCode) {
  const url = `https://ifzq.gtimg.cn/appstock/app/minute/query?code=${tencentCode}`;
  try {
    const resp = await axios.get(url, {
      headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
      timeout: 8000
    });
    const data = resp.data?.data?.[tencentCode];
    if (!data) return { minutes: [], prevClose: 0, date: null };
    const entries = data.data?.data || [];
    // 20261017h：这份分时所属交易日（腾讯返回 YYYYMMDD，实测 000902/601318 均为 "20261019"）。
    // 必须带上：非交易时段/休市日接口返回的是**上一交易日**的分时，若不带日期，
    // 前端会把它当成「今日走势」显示、量能引擎也会拿旧分时配新日线，属静默误导。
    const rawDate = data.data?.date || null;
    const minuteDate = /^\d{8}$/.test(String(rawDate || ''))
      ? `${String(rawDate).slice(0, 4)}-${String(rawDate).slice(4, 6)}-${String(rawDate).slice(6, 8)}`
      : null;
    // 昨收：与 fetchTencentQuote 同一口径，腾讯 qt 数组 index[4] 为昨收
    let prevClose = 0;
    const qtArr = data.qt?.[tencentCode];
    if (Array.isArray(qtArr) && qtArr.length > 4) {
      const v = parseFloat(qtArr[4]);
      if (!isNaN(v) && v > 0) prevClose = v;
    }
    // 20261019b：科创板(688/689)分时 cumVol 为「股」→ 归一为「手」，维持「cumVol 恒为手」契约
    const volDivMin = tencentVolumeUnitIsShares(tencentCode) ? 100 : 1;
    const minutes = entries.map(e => {
      const parts = e.split(' ');
      const price = parseFloat(parts[1]);
      const cumVol = (parseFloat(parts[2]) || 0) / volDivMin; // 累计成交量（手；科创板已归一）
      const cumAmt = parseFloat(parts[3]) || 0; // 累计成交额（元）
      const avg = cumVol > 0 ? cumAmt / (cumVol * 100) : price; // 均价 = 累计成交额 / 累计成交股数
      // 20261017c：新增 cumVol（累计成交量）字段——量能引擎（lib/volumeEngine.js）
      // 「分时无量拉升」规则需要每分钟成交量（相邻累计量差分得出）。
      // 纯增量字段：既有消费方（/api/minute 透传、前端分时图读 time/price/avg）不受影响。
      return { time: parts[0], price, avg, cumVol };
    });
    return { minutes, prevClose, date: minuteDate };
  } catch {
    return { minutes: [], prevClose: 0, date: null };
  }
}

// ---- Yahoo Finance API (US/HK/international) ----

async function fetchYahooQuote(yahooCode) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooCode)}?range=1d&interval=1m`;
  const resp = await axios.get(url, {
    headers: { 'User-Agent': UA },
    timeout: 8000
  });
  const result = resp.data?.chart?.result?.[0];
  if (!result) return null;

  const meta = result.meta;
  const indicators = result.indicators?.quote?.[0];
  const timestamps = result.timestamp || [];
  const price = meta.regularMarketPrice;
  const prevClose = meta.chartPreviousClose || meta.previousClose || price;
  const change = price - prevClose;
  const changePct = prevClose ? (change / prevClose) * 100 : 0;

  const lastTs = (timestamps.length ? timestamps[timestamps.length - 1] : Math.floor(Date.now() / 1000)) * 1000;
  const dd = new Date(lastTs);
  const yDate = `${dd.getFullYear()}-${String(dd.getMonth() + 1).padStart(2, '0')}-${String(dd.getDate()).padStart(2, '0')}`;

  return {
    name: meta.shortName || meta.longName || yahooCode,
    code: yahooCode,
    price,
    prevClose,
    date: yDate,
    open: meta.regularMarketPrice ? meta.regularMarketPrice : 0,
    high: meta.regularMarketDayHigh || price,
    low: meta.regularMarketDayLow || price,
    change: parseFloat(change.toFixed(4)),
    changePct: parseFloat(changePct.toFixed(2)),
    volume: meta.regularMarketVolume || 0,
    amount: 0,
    currency: meta.currency || 'USD',
    market: 'yahoo'
  };
}

async function fetchYahooHistory(yahooCode, range = '1y') {
  const interval = '1d';
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooCode)}?range=${range}&interval=${interval}`;
  const resp = await axios.get(url, {
    headers: { 'User-Agent': UA },
    timeout: 8000
  });
  const result = resp.data?.chart?.result?.[0];
  if (!result) return [];

  const timestamps = result.timestamp || [];
  const q = result.indicators?.quote?.[0];
  if (!q) return [];

  return timestamps.map((ts, i) => {
    const d = new Date(ts * 1000);
    return {
      date: d.toISOString().slice(0, 10),
      open: q.open?.[i] ? parseFloat(q.open[i].toFixed(2)) : 0,
      close: q.close?.[i] ? parseFloat(q.close[i].toFixed(2)) : 0,
      high: q.high?.[i] ? parseFloat(q.high[i].toFixed(2)) : 0,
      low: q.low?.[i] ? parseFloat(q.low[i].toFixed(2)) : 0,
      volume: q.volume?.[i] ? Math.round(q.volume[i]) : 0
    };
  }).filter(d => d.close > 0);
}

// Yahoo quote summary (fundamentals)
async function fetchYahooSummary(yahooCode) {
  const modules = ['summaryDetail', 'financialData', 'defaultKeyStatistics', 'price', 'calendarEvents'];
  const url = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(yahooCode)}?modules=${modules.join(',')}`;
  try {
    const resp = await axios.get(url, {
      headers: { 'User-Agent': UA },
      timeout: 8000
    });
    const result = resp.data?.quoteSummary?.result?.[0];
    if (!result) return null;

    const sd = result.summaryDetail || {};
    const fd = result.financialData || {};
    const ks = result.defaultKeyStatistics || {};
    const price = result.price || {};

    return {
      name: price.shortName || price.longName || yahooCode,
      sector: price.sectorId || '',
      industry: price.industryId || '',
      marketCap: price.marketCap?.raw || sd.marketCap?.raw || 0,
      pe: sd.trailingPE?.raw || ks.trailingPE?.raw || 0,
      forwardPe: sd.forwardPE?.raw || 0,
      pb: sd.priceToBook?.raw || 0,
      ps: sd.priceToSalesTrailing12Months?.raw || 0,
      peg: sd.pegRatio?.raw || 0,
      evEbitda: sd.enterpriseToEbitda?.raw || ks.enterpriseToEbitda?.raw || 0,
      dividendYield: sd.dividendYield?.raw || 0,
      payoutRatio: sd.payoutRatio?.raw || 0,
      beta: sd.beta?.raw || 0,
      fiftyTwoWeekHigh: sd.fiftyTwoWeekHigh?.raw || 0,
      fiftyTwoWeekLow: sd.fiftyTwoWeekLow?.raw || 0,
      profitMargins: fd.profitMargins?.raw || 0,
      grossMargins: fd.grossMargins?.raw || 0,
      operatingMargins: fd.operatingMargins?.raw || 0,
      returnOnEquity: fd.returnOnEquity?.raw || 0,
      returnOnAssets: fd.returnOnAssets?.raw || 0,
      revenueGrowth: fd.revenueGrowth?.raw || 0,
      earningsGrowth: fd.earningsGrowth?.raw || 0,
      totalCash: fd.totalCash?.raw || 0,
      totalDebt: fd.totalDebt?.raw || 0,
      debtToEquity: fd.debtToEquity?.raw || 0,
      debtMetricPct: false, // 港股/美股：该值为带息债÷权益（无单位比值）
      currentRatio: fd.currentRatio?.raw || 0,
      quickRatio: fd.quickRatio?.raw || 0,
      revenuePerShare: fd.revenuePerShare?.raw || 0,
      earningsGrowthQuarterly: fd.earningsGrowth?.raw || 0,
      targetMeanPrice: ks.targetMeanPrice?.raw || 0,
      targetHighPrice: ks.targetHighPrice?.raw || 0,
      targetLowPrice: ks.targetLowPrice?.raw || 0,
      targetMedianPrice: ks.targetMedianPrice?.raw || 0,
      recommendationMean: ks.recommendationMean?.raw || 0,
      recommendationKey: ks.recommendationKey || '',
      numberOfAnalystOpinions: ks.numberOfAnalystOpinions?.raw || 0,
    };
  } catch (err) {
    return null;
  }
}

// ---- Eastmoney API for A-share fundamentals ----

// 将东方财富返回的财报日期规范为 YYYY-MM-DD（兼容 "2026/03/31"、"2026-03-31 00:00:00" 等）
function normalizeReportDate(raw) {
  if (!raw) return '';
  const s = String(raw).replace(/\//g, '-').trim();
  const m = s.match(/(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

// 根据财报日期生成易读报告期标签（如 2026年一季报 / 2026年年报）；东方财富自带 REPORT_DATE_NAME 时优先使用
function reportPeriodLabel(raw) {
  const d = normalizeReportDate(raw);
  if (!d) return '';
  const [y, m] = d.split('-');
  const map = { '03': '一季报', '06': '中报', '09': '三季报', '12': '年报' };
  const label = map[m];
  return label ? `${y}年${label}` : d;
}

// 生成最近 N 个报告期日期（季报），用于 xjllbAjaxNew 等接口
function getRecentReportDates(count = 4) {
  const dates = [];
  const now = new Date();
  let year = now.getFullYear();
  // 20261030n：对齐披露日历（与新洋丰估值模型 v2.1 补丁1 同源口径）——
  // Q1 截止 04-30、H1 截止 08-31、Q3 截止 10-31、年报次年 04-30；
  // 上市公司常在截止日前披露（如 10 月下旬三季报已出）→ 请求窗口比原逻辑提前一档。
  // 接口对未披露的报告期自动缺失 → sorted[0] 回落到最近可得一期，提前请求无害。
  // 原逻辑（10月→只请求到中报）导致「每股经营现金流」等 xjllb 系卡片在三季报披露后仍停在中报。
  const month = now.getMonth() + 1;
  let q;
  if (month >= 4 && month <= 7) q = 1;            // 4 月起请求 Q1（04-30 截止）
  else if (month >= 8 && month <= 9) q = 2;       // 8 月起请求 H1（08-31 截止）
  else if (month >= 10) q = 3;                    // 10 月起请求 Q3（10-31 截止，10 月下旬多已披露）
  else { q = 4; year -= 1; }                      // 1-3 月请求上年年报（次年 04-30 截止，未披露自动回落 Q3）
  const quarterEnds = ['03-31', '06-30', '09-30', '12-31'];
  for (let i = 0; i < count; i++) {
    const idx = q - 1 - i;
    const y = year + Math.floor(idx / 4);
    const qq = ((idx % 4) + 4) % 4;
    dates.push(`${y}-${quarterEnds[qq]}`);
  }
  return dates;
}

// 由总市值(亿)和股价反推总股本（股）
function computeTotalShares(quote) {
  if (!quote || !quote.price || !quote.totalValue) return 0;
  const marketCapYuan = quote.totalValue < 100 ? quote.totalValue * 1e12 : quote.totalValue * 1e8;
  return marketCapYuan / quote.price;
}

// 从东方财富估值分析接口取总股本、行业名称及历史估值序列（datacenter-web 可用，push2 被 TLS 封锁）
async function fetchStockValuationAnalysis(stockCode) {
  try {
    // [任务卡 #064] 估值历史扩到约 5 年（1250 交易日）；接口若只返回较短序列，valueTrap 会按真实窗口标注降级
    const url = `https://datacenter-web.eastmoney.com/api/data/v1/get?sortColumns=TRADE_DATE&sortTypes=-1&pageSize=1250&pageNumber=1&reportName=RPT_VALUEANALYSIS_DET&columns=ALL&source=WEB&client=WEB&filter=(SECURITY_CODE=%22${stockCode}%22)`;
    const resp = await axios.get(url, {
      headers: { 'User-Agent': UA, Referer: 'https://data.eastmoney.com/', Accept: 'application/json' },
      timeout: 10000
    });
    const data = resp.data?.result?.data || [];
    if (data.length === 0) return null;
    const latest = data[0];
    return {
      totalShares: parseFloat(latest.TOTAL_SHARES) || 0,
      boardName: latest.BOARD_NAME || '',
      boardCode: latest.BOARD_CODE || '',
      psTTM: parseFloat(latest.PS_TTM) || 0,
      history: data.map(d => ({
        date: normalizeReportDate(d.TRADE_DATE),
        pe: parseFloat(d.PE_TTM) || 0,
        pb: parseFloat(d.PB_MRQ) || 0,
        ps: parseFloat(d.PS_TTM) || 0,
      })).filter(d => d.pe || d.pb)
    };
  } catch (e) {
    console.error('[ValuationAnalysis] failed:', e.message);
    return null;
  }
}

// Fetch dividend info from Eastmoney datacenter (RPT_SHAREBONUS_DET, same source as deep analysis).
// PRETAX_BONUS_RMB is per 10 shares (e.g. 9.8 means 0.98 per share). Yield = perShare / price.
async function fetchDividendInfo(stockCode, price) {
  const url = `https://datacenter-web.eastmoney.com/api/data/v1/get?sortColumns=REPORT_DATE&sortTypes=-1&pageSize=30&pageNumber=1&reportName=RPT_SHAREBONUS_DET&columns=ALL&filter=(SECURITY_CODE=%22${stockCode}%22)`;
  const resp = await axios.get(url, {
    headers: { 'User-Agent': UA, 'Referer': 'https://data.eastmoney.com/' },
    timeout: 10000
  });
  const data = resp.data?.result?.data;
  if (!Array.isArray(data) || data.length === 0) return null;
  // Data sorted by REPORT_DATE desc — collect records with non-zero cash dividend (latest first)
  const paid = data.filter(d => parseFloat(d.PRETAX_BONUS_RMB) > 0);
  const latest = paid[0] || null;
  if (!latest) return null;
  const dividendPerShare = (parseFloat(latest.PRETAX_BONUS_RMB) || 0) / 10;
  const yieldPct = price > 0 ? Math.round(dividendPerShare / price * 10000) / 100 : 0;
  const years = new Set(data.map(d => (d.REPORT_DATE || '').slice(0, 4)).filter(y => y)).size;
  // 每股股息同比：最新一期 vs 上一期（用于股息率同比高低变化判断，同源：东财分红接口）
  let dividendPerSharePrev = 0, dividendYoyPct = null;
  if (paid.length >= 2) {
    dividendPerSharePrev = (parseFloat(paid[1].PRETAX_BONUS_RMB) || 0) / 10;
    if (dividendPerSharePrev > 0) dividendYoyPct = Math.round((dividendPerShare / dividendPerSharePrev - 1) * 10000) / 100;
  }
  return {
    dividendYield: yieldPct,
    dividendPerShare,
    dividendPerSharePrev,
    dividendYoyPct,
    dividendYears: years,
    latestPlan: latest.IMPL_PLAN_PROFILE || '',
    latestReportDate: latest.REPORT_DATE || '',
  };
}

async function fetchEastmoneyFundamentals(stockCode, exchange, quote) {
  const result = {};

  // 从估值分析接口取总股本与行业（优先于由总市值反推，更准确）
  const valuationInfo = await fetchStockValuationAnalysis(stockCode);
  if (valuationInfo) {
    result.totalShares = valuationInfo.totalShares;
    result.industryName = valuationInfo.boardName;
    result.valuationHistory = valuationInfo.history;
    // 直接用东财 PS_TTM（TTM 口径，正确），避免本地用单季营收算 PS 导致虚高
    if (valuationInfo.psTTM > 0) result.ps = valuationInfo.psTTM;
  }

  // Use the new financial analysis API (ZYZBAjaxNew)
  try {
    const code = `${exchange}${stockCode}`;
    const url = `https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZYZBAjaxNew?type=0&code=${code}`;
    const resp = await axios.get(url, {
      headers: { 'User-Agent': UA, Referer: 'https://emweb.securities.eastmoney.com/', Accept: 'application/json' },
      timeout: 15000
    });

    if (resp.data?.data && resp.data.data.length > 0) {
      const d = resp.data.data[0]; // Most recent quarter
      const d2 = resp.data.data[1] || {}; // Previous quarter for fallback
      result.roe = d.ROEJQ || d2.ROEJQ || 0;              // 净资产收益率
      result.grossMargin = d.XSMLL || d2.XSMLL || 0;       // 销售毛利率
      result.netMargin = d.XSJLL || d2.XSJLL || 0;          // 销售净利率
      // 20261102a（用户指令：增长指标优先最新单季口径）：东财主要指标累计响应自带单季同比字段
      // DJD_TOI_YOY（单季营收同比）/ DJD_DPNP_YOY（单季归母净利同比），单季缺失（老数据/接口变动）时
      // 回退累计口径 TZ 字段；下游信号/评分/左右两卡/历史百分位同源联动（铁律：缺数据如实回退，不编造）。
      result.revenueYoy = d.DJD_TOI_YOY || d.TOTALOPERATEREVETZ || d2.DJD_TOI_YOY || d2.TOTALOPERATEREVETZ || 0; // 营收同比（单季优先）
      result.profitYoy = d.DJD_DPNP_YOY || d.PARENTNETPROFITTZ || d2.DJD_DPNP_YOY || d2.PARENTNETPROFITTZ || 0;   // 归母净利同比（单季优先）
      result.eps = d.EPSJB || 0;                // 每股基本收益
      result.bps = d.BPS || 0;                  // 每股净资产
      result.debtToEquity = d.ZCFZL || 0;       // 资产负债率（百分比）
      result.debtMetricPct = true;              // A股：该值为资产负债率%，非债务/权益比
      result.currentRatio = d.LD || 0;          // 流动比率
      result.quickRatio = d.SD || 0;            // 速动比率
      result.totalAssets = d.JZC || 0;          // 净资产
      result.revenue = d.TOTALOPERATEREVE || 0; // 营业总收入
      result.netProfit = d.PARENTNETPROFIT || 0; // 归母净利润
      // 财报报告期：PE/PB 等估值指标所用的每股收益、每股净资产来自该披露期
      const repRaw = d.REPORT_DATE || d.REPORTDATE || d.BBDATE || '';
      result.reportDate = normalizeReportDate(repRaw);
      result.reportPeriod = d.REPORT_DATE_NAME || reportPeriodLabel(repRaw);
      // 保留原始多期数据，供历史百分位计算使用
      // 注：type=0 只回近 9 期（仅含 2 个年报）；多年报序列 zyzbAnnual 在下方与现金流/资产负债表并发取，
      // 单独存放、不改本字段覆盖期，避免影响既有历史分位/评分/信号口径（隔离修改）。
      result.zyzbHistory = resp.data.data;
      // 20260909j：统一 TTM 指标（单一权威源）——关键财务指标行 / 基本面评分 / 利好利空信号 / 历史百分位 /
      // 深度分析 ROE 走势图全部共用本处计算的字段，禁止各消费方自行对 ROEJQ/XSMLL/XSJLL 等比率跨期加减。
      const ttm = computeTtmMetrics(resp.data.data, result.totalShares);
      if (ttm) {
        result.roeTtm = ttm.roe;               // ROE(TTM) = TTM归母净利 ÷ 期末归母净资产（摊薄）
        result.roeTtmBasis = ttm.roeBasis;     // 计算口径说明（含窗口三期名称）
        result.roeTtmPrev = ttm.roePrev;       // 截至上年同期的同口径 TTM ROE（「去年同期」用）
        if (ttm.roeTtmPrevQ != null) result.roeTtmPrevQ = ttm.roeTtmPrevQ; // 20261104k：截至上一报告期的 TTM ROE（环比同口径）
        result.grossMarginTtm = ttm.grossMargin;
        result.netMarginTtm = ttm.netMargin;
        // 20261104k：TTM 同口径 prev（去年同期）/ prevQ（上一报告期）——右卡「指标分析」同比/环比维度与主值同口径
        if (ttm.grossMarginTtmPrev != null) result.grossMarginTtmPrev = ttm.grossMarginTtmPrev;
        if (ttm.netMarginTtmPrev != null) result.netMarginTtmPrev = ttm.netMarginTtmPrev;
        if (ttm.grossMarginTtmPrevQ != null) result.grossMarginTtmPrevQ = ttm.grossMarginTtmPrevQ;
        if (ttm.netMarginTtmPrevQ != null) result.netMarginTtmPrevQ = ttm.netMarginTtmPrevQ;
        result.ttmBasis = ttm.windowNote;
      }
    }
  } catch (e) {
    console.error('Eastmoney financial API failed:', e.message);
  }

  // ── 现金流量表 + 资产负债表 + 年报主要指标：并发取，避免串行拖慢个股首屏 ──
  // [任务卡 #064 修复]
  // ① 东财 xjllbAjaxNew 单次请求最多返回 5 行（实测 9 日期 → 只回最近 5 期）。原先把「近 4 期 + 近 5 年报」
  //    合并成一次长请求，年报被挤到只剩 2 期，净现比因此被迫降级 → 拆成两次独立请求再合并。
  // ② 主要指标 ZYZBAjaxNew?type=0 只回近 9 期（仅 2 个年报），type=1 才返回近 9 个年报 → 单独取 zyzbAnnual。
  // ③ 资产负债表一次补齐应收/存货/短借/现金/在建工程/固定资产，消除可补齐的缺失项。
  // 四组请求并发；每组内部按 通用4/银行2/保险3/券商1 依次回退。
  try {
    const code = `${exchange}${stockCode}`;
    const annualDates = [];
    const thisYear = new Date().getFullYear();
    for (let y = thisYear; y >= thisYear - 4; y--) annualDates.push(`${y}-12-31`);
    const bsDates = getRecentReportDates(2);
    const EM_HEADERS = { 'User-Agent': UA, Referer: 'https://emweb.securities.eastmoney.com/', Accept: 'application/json' };
    // 单次请求内按行业通道回退；同一只股票二次请求同一报表时复用命中的 companyType，避免重复探测。
    // [任务卡 #064-A 修复] 命中缓存必须**按报表接口分键**（hitTypes Map），不可跨接口共用：
    // companyType 的编号语义在各报表接口不一致。实测 600909 华安证券——现金流表只有 companyType=1
    // （券商通道）返回数据，若把该 1 复用给利润表，lrbAjaxNew 只回 185 字段且 **INTEREST_EXPENSE 不存在**，
    // 利息加回被迫为 null，EBIT 退化成「利润总额」，ROIC 由 4.75% 虚假降到 3.32%（分子系统性偏小）。
    const hitTypes = new Map();
    const tryStatement = async (path, dateList) => {
      const hitType = hitTypes.get(path) || null;
      const types = hitType ? [hitType] : [4, 2, 3, 1];
      for (const companyType of types) {
        try {
          const url = `https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/${path}?companyType=${companyType}&reportDateType=0&reportType=1&dates=${dateList.join(',')}&code=${code}`;
          const resp = await axios.get(url, { headers: EM_HEADERS, timeout: 10000 });
          const arr = resp.data?.data;
          if (Array.isArray(arr) && arr.length > 0) { hitTypes.set(path, companyType); return arr; }
        } catch (e2) {
          // try next companyType
        }
      }
      return [];
    };
    // 第一段：最新现金流（同时确定行业通道）；第二段与资产负债表、年报主要指标并发。
    // 不对 4 组全并发：东财同 IP 并发会排队，实测反而比串行慢。
    const recentRows = await tryStatement('xjllbAjaxNew', getRecentReportDates(4));
    const [annualRows, bsRows, annualZyzRows, lrRows] = await Promise.all([
      tryStatement('xjllbAjaxNew', annualDates),
      tryStatement('zcfzbAjaxNew', bsDates),
      axios.get(`https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZYZBAjaxNew?type=1&code=${code}`, { headers: EM_HEADERS, timeout: 15000 })
        .then(r => (Array.isArray(r.data?.data) ? r.data.data : []))
        .catch(() => []),
      // [任务卡 #064-A] 利润表：ROCE/ROIC 的分子来源。
      // 主要指标接口（ZYZBAjaxNew）141 个字段里**没有**利润总额与财务费用，ROIC/PER_EBIT 对
      // 券商/保险一律返回 null；利润表 lrbAjaxNew 才有 TOTAL_PROFIT / FE_INTEREST_EXPENSE /
      // INTEREST_EXPENSE / FAIRVALUE_CHANGE_INCOME。实测三行业 companyType=4 即可返回全部 203 字段。
      tryStatement('lrbAjaxNew', bsDates),
    ]);
    // 年报专用序列：只供 valueTrap 多年净现比合计，不并入 zyzbHistory
    if (Array.isArray(annualZyzRows) && annualZyzRows.length > 0) {
      result.zyzbAnnual = annualZyzRows.filter(r => r && /^\d{4}-12-31$/.test(normalizeReportDate(r.REPORT_DATE)));
    }
    // 资产负债表快照（取不到整体置空，下游按不可得处理，绝不补 0）
    if (Array.isArray(bsRows) && bsRows.length > 0) {      const b = [...bsRows].sort((a, b2) => new Date(b2.REPORT_DATE) - new Date(a.REPORT_DATE))[0];
      const bn = (v) => (v === null || v === undefined || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
      result.balanceSheet = {
        reportDate: normalizeReportDate(b.REPORT_DATE),
        accountsReceivable: bn(b.ACCOUNTS_RECE),
        inventory: bn(b.INVENTORY),
        shortLoan: bn(b.SHORT_LOAN),
        // [任务卡 #064 代理判据] 有息负债率的分子：长期借款、应付债券；现金覆盖率的短期债务含一年内到期非流动负债。
        // 资产负债表科目「无该项」返回 null，语义是 0 而非缺数据；整表未取到时 bs 为 null，下游据此区分。
        longLoan: bn(b.LONG_LOAN),
        bondPayable: bn(b.BOND_PAYABLE),
        // [任务卡 #064-B] 券商专属融资科目：这三项是券商有息负债的主体（实测 600909 占 63%），
        // 不接入会让投入资本分母系统性偏小、ROIC 虚高，进而漏判「资本回报低于资本成本」。
        // 非金融股这两个模板同样带这些字段且恒为 null（语义=无该项，按 0 处理），故对非金融股零影响。
        sellRepo: bn(b.SELL_REPO_FINASSET),        // 卖出回购金融资产款（券商短期融资主力，通常 7 天–1 年）
        shortFinPayable: bn(b.SHORT_FIN_PAYABLE),  // 应付短期融资款（收益凭证/短融，≤1 年）
        borrowFund: bn(b.BORROW_FUND),             // 拆入资金（同业拆借，短期）
        leaseLiab: bn(b.LEASE_LIAB),               // 租赁负债（有息，但券商占比<0.5%，仅透出不参与短债判定）
        currentLiab1Year: bn(b.NONCURRENT_LIAB_1YEAR),
        monetaryFunds: bn(b.MONETARYFUNDS),
        cip: bn(b.CIP),
        fixedAsset: bn(b.FIXED_ASSET),
        totalAssets: bn(b.TOTAL_ASSETS),
        totalLiabilities: bn(b.TOTAL_LIABILITIES),
        totalParentEquity: bn(b.TOTAL_PARENT_EQUITY),
        yoy: {
          accountsReceivable: bn(b.ACCOUNTS_RECE_YOY),
          inventory: bn(b.INVENTORY_YOY),
          shortLoan: bn(b.SHORT_LOAN_YOY),
          monetaryFunds: bn(b.MONETARYFUNDS_YOY),
          cip: bn(b.CIP_YOY),
          fixedAsset: bn(b.FIXED_ASSET_YOY),
        },
        source: '东方财富 F10 资产负债表（zcfzbAjaxNew）',
      };
    }
    // [任务卡 #064-A] 利润表快照：只取 ROCE/ROIC 判定所需字段，绝不补 0、绝不估算。
    // TOTAL_PROFIT 取不到时整体为 null，下游必须落 unavailable，禁止改用 PARENT_NETPROFIT 凑分子
    // （那会把 ROCE 偷换成 ROE 变体，判据语义完全改变）。
    if (Array.isArray(lrRows) && lrRows.length > 0) {
      const L = [...lrRows].sort((a, b) => new Date(b.REPORT_DATE) - new Date(a.REPORT_DATE))[0];
      const ln = (v) => (v === null || v === undefined || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
      result.incomeStatement = {
        reportDate: normalizeReportDate(L.REPORT_DATE),
        totalProfit: ln(L.TOTAL_PROFIT),             // 利润总额
        incomeTax: ln(L.INCOME_TAX),                 // 所得税费用
        operateProfit: ln(L.OPERATE_PROFIT),         // 营业利润
        financeExpense: ln(L.FINANCE_EXPENSE),       // 财务费用（非金融）
        feInterestExpense: ln(L.FE_INTEREST_EXPENSE), // 财务费用中的利息费用（非金融 EBIT 加回项）
        interestExpense: ln(L.INTEREST_EXPENSE),     // 利息支出（券商营业支出项）
        fairValueChange: ln(L.FAIRVALUE_CHANGE_INCOME), // 公允价值变动收益（券商口径剥离项）
        parentNetProfit: ln(L.PARENT_NETPROFIT),
        source: '东方财富 F10 利润表（lrbAjaxNew）',
      };
    }
    const byDate = new Map();
    for (const r of [...recentRows, ...annualRows]) {
      const d = normalizeReportDate(r.REPORT_DATE);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d)) byDate.set(d, r); // 同日期以年报请求结果为准（后写覆盖）
    }
    const list = [...byDate.values()];
    if (Array.isArray(list) && list.length > 0) {
      const sorted = [...list].sort((a, b) => new Date(b.REPORT_DATE) - new Date(a.REPORT_DATE));
      const latest = sorted[0];
      // [任务卡 #064] 透出多年现金流序列（同源同请求），供 valueTrap 做净现比 3–5 年合计
      result.cashflowHistory = sorted.map(r => ({
        reportDate: normalizeReportDate(r.REPORT_DATE),
        year: String(r.REPORT_DATE || '').slice(0, 4),
        operatingCashFlow: Number(r.NETCASH_OPERATE) || 0,
        cashFromSales: r.SALES_SERVICES != null ? Number(r.SALES_SERVICES) : null,
        dividends: r.ASSIGN_DIVIDEND_PORFIT != null ? Number(r.ASSIGN_DIVIDEND_PORFIT) : null,
        // [任务卡 #064] CAPEX 探针通过：CONSTRUCT_LONG_ASSET（购建长期资产支付的现金）与同比字段实测有值。
        // 折旧摊销仅有无形资产/长待摊摊销、无固定资产折旧；在建工程不在现金流表 → 这两项保持不可得，进 unavailable。
        capex: r.CONSTRUCT_LONG_ASSET != null ? Number(r.CONSTRUCT_LONG_ASSET) : null,
        capexYoyPct: r.CONSTRUCT_LONG_ASSET_YOY != null ? Number(r.CONSTRUCT_LONG_ASSET_YOY) : null,
      })).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x.reportDate));
      if (latest.SALES_SERVICES != null) {
        result.cashFromSales = Number(latest.SALES_SERVICES);
        result.cashFromSalesPeriod = normalizeReportDate(latest.REPORT_DATE);
        result.cashFromSalesSource = '东方财富现金流量表';
      }
      const ocf = parseFloat(latest.NETCASH_OPERATE) || 0;
      if (ocf) {
        result.operatingCashFlow = ocf;
        const repRaw = latest.REPORT_DATE || '';
        result.operatingCashFlowPeriod = normalizeReportDate(repRaw);
        result.operatingCashFlowPeriodName = reportPeriodLabel(repRaw);
        result.operatingCashFlowSource = '东方财富财报';
      }
    }

    // [03-指标体检 R2] 每股经营活动现金流：直接取东财「每股经营活动现金流量净额」（MGJYXJJE）多期序列。
    // ⚠️ 禁止任何位置用「净额 ÷ 当前股本」反推每股：历史各期股本不同（600909 2025 三季报约 46.79 亿股
    //    → 现 50.24 亿股），同一分母反推历史值必然偏——实测 50.9252 亿 ÷ 50.24 亿 = 1.0136，
    //    而东财该字段同期为 1.0885（本方案提案方已自证伪，勿再引入）。
    // 挂在 fundamental 上，供 metricAnalysis 算 yoy / qoq / singleQ / pct 四个维度。
    const zyRows = Array.isArray(result.zyzbHistory) ? result.zyzbHistory : [];
    const ocfpsRows = zyRows
      .map((r) => ({
        reportDate: normalizeReportDate(r.REPORT_DATE),
        ocfps: (r.MGJYXJJE === null || r.MGJYXJJE === undefined || r.MGJYXJJE === '')
          ? null
          : (Number.isFinite(Number(r.MGJYXJJE)) ? Number(r.MGJYXJJE) : null),
      }))
      .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.reportDate) && x.ocfps != null)
      .sort((a, b) => new Date(b.reportDate) - new Date(a.reportDate));
    if (ocfpsRows.length) {
      result.operatingCashFlowPerShare = ocfpsRows[0].ocfps;
      result.operatingCashFlowPerShareHistory = ocfpsRows;
      result.operatingCashFlowPerSharePeriod = ocfpsRows[0].reportDate;
      result.operatingCashFlowPerShareSource = '东方财富 F10 主要指标（MGJYXJJE 每股经营活动现金流量净额）';
    }
  } catch (e) {
    console.error('[OCF] fetch failed:', e.message);
  }

  // 股息率：复用东财 datacenter 分红接口(与深度分析同源,已实测可用)
  try {
    const divInfo = await fetchDividendInfo(stockCode, quote?.price);
    if (divInfo) {
      result.dividendYield = divInfo.dividendYield;        // 百分数，如 1.84
      result.dividendPerShare = divInfo.dividendPerShare;  // 元
      result.dividendPerSharePrev = divInfo.dividendPerSharePrev; // 元（上一期）
      result.dividendYoyPct = divInfo.dividendYoyPct;      // 每股股息同比 %
      result.dividendYears = divInfo.dividendYears;        // 有分红记录的年数
      result.dividendPlan = divInfo.latestPlan;            // 如「10派9.80元(含税)」
      result.dividendYieldSource = '东财分红数据';
      result.dividendYieldIsPct = true;                    // A股东财口径：dividendYield 已是百分数（避免 <1 时被误判为小数翻倍）
    }
  } catch (e) {
    console.error('[Dividend] fetch failed:', e.message);
  }

  return result;
}

// Compute price-to-sales from total market cap (Tencent quote) and revenue (Eastmoney financials)
// Tencent totalValue: <100 means 万亿，>=100 means 亿；Eastmoney revenue is in yuan.
function computePS(totalValue, revenue) {
  if (!totalValue || !revenue) return 0;
  const marketCapYuan = totalValue < 100 ? totalValue * 1e12 : totalValue * 1e8;
  return marketCapYuan / revenue;
}

// ---- 20260909j：统一 TTM 指标计算（单一权威源）----
// 背景：ROEJQ / XSMLL / XSJLL 是「比率」，各期分母（加权净资产/营收）不同，对比率跨期直接加减
//（最新期 + 上年报 − 上年同期）在数学上不成立。正确做法：可加分子（归母净利、毛利额、净利额）
// 与可加分母（营收、归母净资产）先各自滚动 12 个月，再相除。
// 口径定义：
//   ROE(TTM)    = TTM归母净利 ÷ 期末归母净资产（BPS × 总股本，摊薄口径）
//   毛利率(TTM)  = TTM毛利额（MLR，缺失时按 XSMLL×营收重构） ÷ TTM营收
//   净利率(TTM)  = TTM净利额（按 XSJLL×营收重构） ÷ TTM营收
//   roePrev      = 截至上年同期的同口径 TTM ROE（供「去年同期」同口径对比）
//   20261104k：grossMarginTtmPrev / netMarginTtmPrev = 截至上年同期的同口径 TTM 毛利率/净利率
//   （供右卡「指标分析」同比维度与主值同口径，修复用户报的「左卡 TTM 37.78% vs 右卡同比累计 41.47%」口径错配）；
//   grossMarginTtmPrevQ / netMarginTtmPrevQ / roeTtmPrevQ = 截至上一报告期的同口径 TTM 值（供环比维度同口径）。
// 锚点期本身为年报（12-31）时无需滚动，直接取年报值；窗口缺上一年报或上年同期时对应值返回 null。
function computeTtmMetrics(rows, totalShares) {
  const toN = (v) => { const n = parseFloat(v); return isNaN(n) ? null : n; };
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const shares = toN(totalShares);
  const rs = rows
    .map(d => ({
      date: String(d.REPORT_DATE || '').slice(0, 10),
      name: d.REPORT_DATE_NAME || '',
      np: toN(d.PARENTNETPROFIT),
      rev: toN(d.TOTALOPERATEREVE),
      mlr: toN(d.MLR),
      gm: toN(d.XSMLL),
      nm: toN(d.XSJLL),
      bps: toN(d.BPS),
    }))
    .filter(r => r.date && !isNaN(new Date(r.date).getTime()))
    .sort((a, b) => (a.date < b.date ? 1 : -1)); // 降序：最新在前
  if (!rs.length) return null;
  // 滚动12个月：窗口 = [锚点期, 上一年报(12-31), 上年同期]；list[0] 为锚点期
  const roll = (list, pick) => {
    const a0 = list[0];
    if (!a0) return null;
    if (a0.date.slice(5) === '12-31') {
      const v = pick(a0);
      return v == null ? null : { v, label: `${a0.name}（年报直取）` };
    }
    const py = String(Number(a0.date.slice(0, 4)) - 1);
    const fy = list.find(r => r.date.slice(0, 4) === py && r.date.slice(5) === '12-31');
    const sm = list.find(r => r.date.slice(0, 4) === py && r.date.slice(5) === a0.date.slice(5));
    if (!fy || !sm) return null;
    const v0 = pick(a0), v1 = pick(fy), v2 = pick(sm);
    if (v0 == null || v1 == null || v2 == null) return null;
    return { v: v0 + v1 - v2, label: `${a0.name}+${fy.name}−${sm.name}` };
  };
  const eqOf = (r) => {
    const eq = (r && r.bps != null && shares > 0) ? r.bps * shares : null;
    return (eq != null && eq > 0) ? eq : null;
  };
  const out = {
    windowNote: rs[0].date.slice(5) === '12-31'
      ? `${rs[0].name}（年报直取，无需滚动）`
      : `滚动12个月＝${rs[0].name}＋上一年报−上年同期`,
    roe: null, roeBasis: '', roePrev: null, roeTtmPrevQ: null,
    grossMargin: null, netMargin: null, grossMarginTtmPrev: null, netMarginTtmPrev: null,
    grossMarginTtmPrevQ: null, netMarginTtmPrevQ: null,
  };
  // ★ 20261104k：毛利率/净利率计算抽成 helper——当前 TTM / 去年同期 TTM / 上一报告期 TTM 三套窗口复用同一逻辑，
  //   保证「主值 vs 同比 vs 环比」严格同口径（分子可加毛利额/净利额 ÷ 分母可加营收，缺失时按比率×营收重构）。
  const marginsOf = (list) => {
    const revT = roll(list, r => r.rev);
    if (revT == null || !(revT.v > 0)) return null;
    const m = {};
    const mlrT = roll(list, r => r.mlr);
    if (mlrT != null) {
      m.grossMargin = mlrT.v / revT.v * 100;
    } else {
      const gmN = roll(list, r => (r.gm != null && r.rev != null ? r.gm / 100 * r.rev : null));
      if (gmN != null) m.grossMargin = gmN.v / revT.v * 100;
    }
    const nmN = roll(list, r => (r.nm != null && r.rev != null ? r.nm / 100 * r.rev : null));
    if (nmN != null) m.netMargin = nmN.v / revT.v * 100;
    return m;
  };
  const curM = marginsOf(rs);
  if (curM) {
    if (curM.grossMargin != null) out.grossMargin = curM.grossMargin;
    if (curM.netMargin != null) out.netMargin = curM.netMargin;
  }
  // ROE(TTM) 与「去年同期」同口径值
  const npT = roll(rs, r => r.np);
  const eqNow = eqOf(rs[0]);
  if (npT != null && eqNow) {
    out.roe = npT.v / eqNow * 100;
    out.roeBasis = `TTM归母净利（${npT.label}） ÷ 期末归母净资产（BPS ${rs[0].bps.toFixed(2)} × 总股本，摊薄）`;
  }
  const py = String(Number(rs[0].date.slice(0, 4)) - 1);
  const smAnchor = rs.find(r => r.date.slice(0, 4) === py && r.date.slice(5) === rs[0].date.slice(5));
  if (smAnchor) {
    const sub = rs.filter(r => r.date <= smAnchor.date);
    const npP = roll(sub, r => r.np);
    const eqP = eqOf(smAnchor);
    if (npP != null && eqP) out.roePrev = npP.v / eqP * 100;
    const pm = marginsOf(sub);
    if (pm) {
      if (pm.grossMargin != null) out.grossMarginTtmPrev = pm.grossMargin;
      if (pm.netMargin != null) out.netMarginTtmPrev = pm.netMargin;
    }
  }
  // 20261104k：上一报告期 TTM（环比维度同口径）——锚点 = 最近一个更早披露期的快照
  const qAnchor = rs.find(r => r.date < rs[0].date);
  if (qAnchor) {
    const subQ = rs.filter(r => r.date <= qAnchor.date);
    const npQ = roll(subQ, r => r.np);
    const eqQ = eqOf(qAnchor);
    if (npQ != null && eqQ) out.roeTtmPrevQ = npQ.v / eqQ * 100;
    const qm = marginsOf(subQ);
    if (qm) {
      if (qm.grossMargin != null) out.grossMarginTtmPrevQ = qm.grossMargin;
      if (qm.netMargin != null) out.netMarginTtmPrevQ = qm.netMargin;
    }
  }
  return out;
}

// ---- PEG 取数（任务卡 #061 · 20261129a）----
// 数据源：scripts/stock_value_em.py → akshare.stock_value_em（东财估值，日频）。
// 口径纪律：东财 PEG 配东财 PE(TTM)，不与腾讯 PE 拼凑；取数失败返回 null（上层显示 --，不编造）。
const _pegCache = {};
const PEG_CACHE_TTL = 60 * 1000; // 60s，与板块统计缓存同口径
async function fetchPeg(symbol) {
  const sym = String(symbol || '').replace(/\D/g, '').slice(0, 6);
  if (sym.length !== 6) return null;
  const hit = _pegCache[sym];
  if (hit && Date.now() - hit.ts < PEG_CACHE_TTL) return hit.data;
  try {
    const py = await findPythonForScript();
    if (!py) return null;
    const script = path.join(__dirname, '..', 'scripts', 'stock_value_em.py');
    const out = await execFileAsync(py, [script, '--symbol', sym], {
      encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 60000,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    const j = JSON.parse(out.stdout);
    const data = (j && j.ok && typeof j.peg === 'number' && j.peg > 0)
      ? { peg: j.peg, peTtm: j.peTtm != null ? j.peTtm : null, date: j.date || null, source: j.source || '东方财富估值' }
      : null;
    _pegCache[sym] = { ts: Date.now(), data };
    return data;
  } catch (e) {
    return null; // 失败静默降级：上层显示 --，不阻断主流程
  }
}

// ---- Unified API ----

async function getQuote(input) {
  const info = detectMarket(input);

  // Use Tencent API for ALL markets (CN, HK, US)
  try {
    const quote = await fetchTencentQuote(info.tencentCode);
    if (quote) {
      // Build fundamentals from Tencent quote data (available for all markets)
      quote.fundamentals = {
        pe: quote.pe || 0,
        pb: quote.pb || 0,
        totalValue: quote.totalValue || 0,
        circulationValue: quote.circulationValue || 0,
      };

      // Try to add more fundamentals from Eastmoney for CN stocks
      if (info.market === 'CN') {
        try {
          const fund = await fetchEastmoneyFundamentals(info.tencentCode.replace(/^(sh|sz)/, ''), info.exchange, quote);
          if (fund) {
            // Merge all fields from Eastmoney, overwriting Tencent defaults
            Object.assign(quote.fundamentals, fund);
            // Data provenance labels for the frontend
            quote.fundamentals.peSource = '腾讯行情';
            quote.fundamentals.pbSource = '腾讯行情';
            quote.fundamentals.roeSource = '东方财富财报';
            quote.fundamentals.reportSource = '东方财富财报';
            quote.fundamentals.psSource = fund.ps ? '东方财富估值(PS_TTM)' : '本地计算（总市值/营业收入）';
          }
        } catch {}
        // Compute PS if not present and revenue is available
        if (!quote.fundamentals.ps && quote.fundamentals.revenue) {
          quote.fundamentals.ps = computePS(quote.totalValue, quote.fundamentals.revenue);
        }
        // Tencent A-share PE is rolling TTM by convention
        quote.fundamentals.peType = 'TTM';
        // [任务卡 #061] 东财估值口径 PEG（独立于腾讯 PE，不拼凑）：取数失败则保持缺省（前端显示 --）。
        // 注意：这里 await 会稍增 A 股行情链路耗时，但 60s 缓存 + 60s 超时 + 失败静默，风险可控。
        const pegInfo = await fetchPeg(info.tencentCode.replace(/^(sh|sz)/, ''));
        if (pegInfo) {
          quote.fundamentals.peg = pegInfo.peg;
          quote.fundamentals.pegSource = pegInfo.source;
          quote.fundamentals.pegPeTtm = pegInfo.peTtm;   // 供前端悬停标注口径（不与 pe 混用）
          quote.fundamentals.pegDate = pegInfo.date;
        }
      } else {
        quote.fundamentals.peSource = quote.pe ? '行情数据' : '';
        quote.fundamentals.pbSource = quote.pb ? '行情数据' : '';
      }
      return { ...quote, marketType: info.market, exchange: info.exchange };
    }
  } catch (e) {
    console.error('Tencent quote failed:', e.message);
  }

  // Fallback to Yahoo (may be blocked in some regions)
  try {
    const quote = await fetchYahooQuote(info.yahooCode);
    if (quote) {
      markDegraded('yahoo'); // [20261111f] 降级埋点：腾讯行情失败→Yahoo 接管
      try {
        const summary = await fetchYahooSummary(info.yahooCode);
        if (summary) quote.fundamentals = summary;
      } catch {}
      return { ...quote, marketType: info.market, exchange: info.exchange };
    }
  } catch (e) {
    console.error('Yahoo quote failed:', e.message);
  }

  return null;
}

async function fetchEastmoneyHistoryRetry(input, count = 320, retries = 2, period = 'day', opts = {}) {
  for (let i = 0; i <= retries; i++) {
    try {
      const history = await fetchEastmoneyHistory(input, count, period, opts);
      if (history.length > 5) return history;
    } catch (e) {
      console.error(`Eastmoney history attempt ${i + 1} failed:`, e.message);
      if (i < retries) await new Promise(r => setTimeout(r, 1000));
    }
  }
  return [];
}

// 按周期（日/60分钟/周/月）取 K 线，主要供 60分钟周期切换使用
// 【60m 窗口能力】count ≤ 800 走腾讯 m60；count > 800 自动切换新浪 scale=60（实测上限 4023 根 ≈ 4 年）。
// 返回数组可能带 .meta = { source, requested, truncation } 供上游做数据源标注（非数组元素，不影响遍历）。
async function getHistoryPeriod(input, period = 'day', count = 320) {
  if (period === '60m') {
    const info = detectMarket(input);
    const chain = KLINE_CHAINS.intraday60m;
    const attempted = [];
    let lastAvailable = [];
    for (const source of chain) {
      attempted.push(source);
      try {
        let bars = [];
        if (source === 'tencent') bars = await fetchTencentKline60m(info.tencentCode, count);
        else if (source === 'eastmoney') bars = await fetchEastmoneyHistoryRetry(input, count, 2, period);
        else if (source === 'sina') {
          bars = await fetchSinaKline60m(info.tencentCode, count);
          // 实测原值为股；fetchSinaKline60m 既有出口已归一为手，本链尾不再做任何新增换算。
          if (Array.isArray(bars) && bars.length) {
            const dataGaps = [...((bars.meta && bars.meta.dataGaps) || [])];
            dataGaps.push('新浪60分钟原始成交量为股，与腾讯的手不同；沿用既有出口归一为手，本次链接入未新增换算');
            bars.meta = { ...(bars.meta || {}), source: '新浪60m(quotes_service)', volumeUnit: '手', dataGaps };
          }
        }
        if (Array.isArray(bars) && bars.length) lastAvailable = bars;
        if (Array.isArray(bars) && bars.length > 5) {
          bars.meta = { ...(bars.meta || {}), triedSources: attempted.slice() };
          // 单 owner：记录本次真实切换的失败源——腾讯→东财记腾讯，东财→新浪记东财。
          if (source !== 'tencent') markDegraded(chain[chain.indexOf(source) - 1]);
          return bars;
        }
      } catch (e) {
        console.error(`${source} 60m history failed:`, e.message);
      }
    }
    if (lastAvailable.length) lastAvailable.meta = { ...(lastAvailable.meta || {}), triedSources: attempted.slice() };
    return lastAvailable;
  }
  return fetchEastmoneyHistoryRetry(input, count, 2, period);
}

// 个股换手率序列（用于短期判断「换手率变化」信号）。
// 腾讯日K线不含换手率，故走「日K+换手率」统一取数链（见 getDailyBarsWithTurnover）。
async function getEastmoneyTurnover(symbol, count = 60) {
  const bars = await getDailyBarsWithTurnover(symbol, Math.max(count, 60));
  if (!Array.isArray(bars) || bars.length < 6) return [];
  return bars
    .map(h => ({ date: h.date, turnover: (typeof h.turnover === 'number' ? h.turnover : 0), close: h.close }))
    .filter(h => h.turnover > 0 && typeof h.close === 'number');
}

/**
 * [20261221 第95条复盘前日成交额缺口] 跨源字段补齐（纯函数，供单测）：
 * 选源按「末根日期最新者胜」时，腾讯/新浪的日K只有 OHLCV，amount/turnover 为 0；
 * 若另一个同日候选（通常为同花顺 last.js）带权威 amount/turnover，则按日期只补缺失字段。
 * 只补 0/无效值，绝不覆盖已选源已有的正值；不拷贝 volume（不同源单位可能不同）。
 * @returns {{amount:number, turnover:number}} 实际补齐的行数统计
 */
function _mergeDailyBarFields(chosenBars, candidates, chosenSource) {
  const donors = new Map();
  for (const c of (candidates || [])) {
    if (!c || c.source === chosenSource || !Array.isArray(c.bars)) continue;
    for (const b of c.bars) {
      if (!b || !b.date) continue;
      let d = donors.get(b.date);
      if (!d) { d = {}; donors.set(b.date, d); }
      if (!(Number(d.amount) > 0) && Number(b.amount) > 0) {
        d.amount = Number(b.amount);
        d.amountFrom = c.source;
      }
      if (!(Number(d.turnover) > 0) && Number(b.turnover) > 0) {
        d.turnover = Number(b.turnover);
        d.turnoverFrom = c.source;
      }
    }
  }
  const filled = { amount: 0, turnover: 0 };
  if (!Array.isArray(chosenBars)) return filled;
  for (const b of chosenBars) {
    if (!b || !b.date) continue;
    const d = donors.get(b.date);
    if (!d) continue;
    if (!(Number(b.amount) > 0) && Number(d.amount) > 0) {
      b.amount = d.amount;
      b.amountFrom = d.amountFrom;
      filled.amount += 1;
    }
    if (!(Number(b.turnover) > 0) && Number(d.turnover) > 0) {
      b.turnover = d.turnover;
      b.turnoverFrom = d.turnoverFrom;
      filled.turnover += 1;
    }
  }
  return filled;
}

/**
 * [20261203d 第 2 期 2-0] 「日K + 成交额 + 换手率」统一取数链，供换手率序列 / 个股复盘前日成交额共用。
 * 主链顺序：① 同花顺 → ② 腾讯 → ③ 东财（用户 19:20 定序；同花顺本机实测可用且字段齐全）。
 * 根数守卫（硬约束）：同花顺 last.js 固定仅 140 根；请求 count>140 且 all.js 不可用时仅返回 140 根，
 *   此时必须回落腾讯/东财，避免 250 日窗口静默缩成 140 日（同第 14 条静默误导形态）。
 * 返回结构与 fetchEastmoneyHistory 相同：{ date, open, close, high, low, volume, amount, turnover }。
 * 注意：同花顺当日 bar 可能是盘中快照，当日值须由调用方用实时 quote 覆写（量能引擎 _reconcileTodayBar 同口径）。
 */
async function getDailyBarsWithTurnover(symbol, count = 60, opts = {}) {
  const info = detectMarket(symbol);
  const chain = KLINE_CHAINS.turnover;
  const collected = [];
  const attempted = [];
  let firstAvailable = [];
  const attachChoice = chosen => {
    const bars = chosen.bars;
    const filled = _mergeDailyBarFields(bars, collected, chosen.source);
    bars.meta = { ...(bars.meta || {}), dataSource: chosen.source, lastDate: chosen.lastDate, triedSources: attempted.slice() };
    if (filled.amount > 0 || filled.turnover > 0) bars.meta.fieldBackfill = filled;
    if (chosen.gap) bars.meta.dataGaps = chosen.dataGaps;
    return bars;
  };

  for (const source of chain) {
    attempted.push(source);
    let bars = [];
    try {
      if (source === 'ths') {
        const ths = await fetchThsHistory(symbol, Math.max(count, 140));
        // 根数守卫：count>140 且实际返回 < count → 继续下一级，不静默缩窗。
        if (Array.isArray(ths) && ths.length >= 6 && (ths.length >= count || count <= 140)) {
          bars = ths.map(b => ({
            date: b.date, open: b.open, close: b.close, high: b.high, low: b.low,
            volume: b.volume || 0, amount: b.amount || 0, turnover: b.turnover || 0,
          }));
          bars.meta = { source: '同花顺日K(ths last.js)', volumeUnit: '股' };
        }
      } else if (source === 'tencent' && info && (info.market === 'CN' || info.market === 'HK')) {
        const tencent = await fetchTencentHistory(info.tencentCode, count);
        if (Array.isArray(tencent) && tencent.length >= 6) {
          bars = tencent.map(b => ({
            date: b.date, open: b.open, close: b.close, high: b.high, low: b.low,
            volume: b.volume || 0, amount: b.amount || 0, turnover: b.turnover || 0,
          }));
          bars.meta = tencent.meta || { source: '腾讯日K(ifzq.gtimg.cn)', volumeUnit: '手' };
        }
      } else if (source === 'sina') {
        // [第22条 20261205d] DAILY_CHAIN 摘东财后，turnover 链第三级为 sina。但新浪日K
        // （fetchSinaHistory）只返回 OHLCV，没有 amount / turnover —— 本链正是为换手率序列与
        // 前日成交额服务，缺这两个字段的源一旦被 pickDailyBars 选中，getEastmoneyTurnover
        // 会 filter 掉全部行后静默返回空数组（把「缺」伪装成「无换手率」）。
        // 故此处显式要求 turnover 为有限数，不满足即视为该级不可用、不交给选源。
        const sina = await fetchSinaHistory(info.tencentCode, count).catch(() => []);
        if (Array.isArray(sina) && sina.length >= 6
          && typeof sina[0].turnover === 'number' && Number.isFinite(sina[0].turnover)) {
          bars = sina;
        }
      }
    } catch (e) { void e; /* 单源不可达：按登记链继续 */ }
    if (!Array.isArray(bars) || bars.length === 0) continue;
    if (!firstAvailable.length) firstAvailable = bars;
    collected.push({ source, bars });
    const chosen = pickDailyBars(collected, { count, chain, minBars: 6 });
    if (chosen && !chosen.stale) return attachChoice(chosen);
  }
  const chosen = pickDailyBars(collected, { count, chain, minBars: 6 });
  if (chosen) return attachChoice(chosen);
  if (firstAvailable.length) firstAvailable.meta = { ...(firstAvailable.meta || {}), triedSources: attempted.slice() };
  return firstAvailable;
}

async function getHistory(input, range = '1y') {
  const info = detectMarket(input);
  const count = range === '10y' ? 2500 : range === '5y' ? 1200 : range === '3y' ? 720 : range === '2y' ? 480 : range === '6m' ? 130 : range === '3m' ? 65 : 320;

  // CN/HK 日K只按 klineChain 登记顺序取数；新鲜度与并列选源由 pickDailyBars 统一裁决。
  if (info.market === 'CN' || info.market === 'HK') {
    const chain = KLINE_CHAINS.history;
    const collected = [];
    let firstAvailable = [];
    const attachChoice = chosen => {
      const bars = chosen.bars;
      bars.meta = { ...(bars.meta || {}), dataSource: chosen.source, lastDate: chosen.lastDate };
      if (chosen.gap) bars.meta.dataGaps = chosen.dataGaps;
      if (chosen.source === 'eastmoney' || chosen.source === 'sina') markDegraded(chosen.source);
      return bars;
    };
    for (const source of chain) {
      let bars = [];
      try {
        if (source === 'ths') {
          const ths = await fetchThsHistory(input, count);
          if (Array.isArray(ths) && ths.length > 5 && (ths.length >= count || count <= 140)) {
            bars = ths;
            if (!bars.meta) bars.meta = { source: '同花顺日K(ths last.js)', volumeUnit: '股' };
          }
        } else if (source === 'tencent') {
          const history = await fetchTencentHistory(info.tencentCode, count);
          if (history.length > 5) bars = history;
        } else if (source === 'eastmoney') {
          bars = await fetchEastmoneyHistoryRetry(input, count);
        } else if (source === 'sina') {
          const history = await fetchSinaHistory(info.tencentCode, count);
          if (history.length > 5) bars = history;
        }
      } catch (e) {
        console.error(`${source} history failed:`, e.message);
      }
      if (!Array.isArray(bars) || bars.length === 0) continue;
      if (!firstAvailable.length) firstAvailable = bars;
      collected.push({ source, bars });
      const chosen = pickDailyBars(collected, { count, chain, minBars: 6 });
      if (chosen && !chosen.stale) return attachChoice(chosen);
    }
    const chosen = pickDailyBars(collected, { count, chain, minBars: 6 });
    if (chosen) return attachChoice(chosen);
    if (firstAvailable.length) return firstAvailable;
  }

  // For US stocks: try Eastmoney with retries first
  if (info.market === 'US') {
    const emHistory = await fetchEastmoneyHistoryRetry(input, count, 3);
    if (emHistory.length > 5) return emHistory;

    // Fallback to Tencent (may only have 1-2 bars)
    try {
      const history = await fetchTencentHistory(info.tencentCode, count);
      if (history.length > 0) { markDegraded('tencent'); return history; } // [20261111f] 降级埋点：美股东财失败→腾讯接管
    } catch (e) {
      console.error('Tencent US history failed:', e.message);
    }

    // Last resort: Yahoo
    try {
      const history = await fetchYahooHistory(info.yahooCode, range);
      if (history.length > 0) { markDegraded('yahoo'); return history; } // [20261111f] 降级埋点：美股东财+腾讯均失败→Yahoo 接管
    } catch (e) {
      console.error('Yahoo history failed:', e.message);
    }
  }

  return [];
}

// ---- Search stocks ----

// 解析腾讯 smartbox 返回的 v_hint 字符串：条目用 ^ 分隔，字段用 ~ 分隔（market~code~name~pinyin~type）
// 非 ASCII 字符（中文名）以 \uXXXX 转义返回，需还原。
function parseTencentSmartbox(body) {
  if (!body) return [];
  const m = /v_hint="([^"]*)"/.exec(String(body));
  if (!m || !m[1]) return [];
  const decode = (s) => String(s).replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return m[1].split('^').map(seg => {
    const p = seg.split('~');
    if (p.length < 4) return null;
    return { tag: p[0], code: p[1], name: decode(p[2] || ''), pinyin: p[3] || '', type: p[4] || '' };
  }).filter(Boolean);
}

// 将 smartbox 条目映射为统一搜索结构；仅保留个股/基金，剔除无效类型
function mapSmartboxItem(it) {
  const tag = (it.tag || '').toLowerCase();
  let market, exchange, symbol = it.code;
  if (tag === 'sh') { market = 'CN'; exchange = 'SH'; }
  else if (tag === 'sz') { market = 'CN'; exchange = 'SZ'; }
  else if (tag === 'hk') { market = 'HK'; exchange = 'HK'; }
  else if (tag === 'us') { market = 'US'; exchange = 'US'; symbol = (it.code || '').split('.')[0].toUpperCase(); }
  else return null;
  const okType = ['GP-A', 'GP', 'FJ', 'LOF', 'ETF', ''];
  if (!symbol || !okType.includes(it.type)) return null;
  return {
    code: it.code,
    name: it.name || it.code,
    symbol,
    market,
    exchange,
    pinyin: it.pinyin || '',
  };
}

async function searchStocks(keyword) {
  const kw = String(keyword || '').trim();
  if (!kw) return [];
  const results = [];
  const seen = new Set();
  const push = (r) => {
    if (r && r.symbol && !seen.has(r.symbol)) { seen.add(r.symbol); results.push(r); }
  };

  // 1) 腾讯 smartbox：代码 / 名称 / 拼音首字母 均可匹配，本机稳定可用
  try {
    const url = `https://smartbox.gtimg.cn/s3/?v=2&q=${encodeURIComponent(kw)}&t=all&c=1`;
    const resp = await axios.get(url, {
      headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
      timeout: 6000,
      responseType: 'text',
    });
    for (const it of parseTencentSmartbox(resp.data)) push(mapSmartboxItem(it));
  } catch (e) {
    console.error('Tencent smartbox failed:', e.message);
  }

  // 2) 东财搜索兜底（searchapi 在本机可能被 TLS 阻断）
  try {
    const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(kw)}&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=10`;
    const resp = await axios.get(url, {
      headers: { 'User-Agent': UA, Referer: 'https://www.eastmoney.com/' },
      timeout: 6000
    });
    for (const item of (resp.data?.QuotationCodeTable?.Data || [])) {
      const code = item.Code || '';
      const info = detectMarket(code);
      let market = info.market, exchange = info.exchange;
      if (item.MarketNum === 0) { market = 'CN'; exchange = 'SZ'; }
      else if (item.MarketNum === 1) { market = 'CN'; exchange = 'SH'; }
      else if (item.MarketNum === 116) { market = 'HK'; exchange = 'HK'; }
      push({ code, name: item.Name || '', symbol: market === 'HK' ? code.replace(/^hk/i, '') : code, market, exchange, pinyin: item.Pinyin || '' });
    }
  } catch (e) {
    console.error('Eastmoney search failed:', e.message);
  }

  // 3) 最后兜底：直接按代码识别
  if (results.length === 0) {
    const info = detectMarket(kw);
    push({ code: kw, name: kw, symbol: kw, market: info.market, exchange: info.exchange, pinyin: '' });
  }

  return results;
}

module.exports = { detectMarket, getQuote, getHistory, getHistoryPeriod, getHistoryDeep, getEastmoneyTurnover, getDailyBarsWithTurnover, searchStocks, fetchTencentMinutes, fetchSinaKline60m, fetchSinaHistory, fetchEastmoneyHistory, fetchEastmoneyHistoryMultiHost, fetchTencentHistory, fetchTencentQuote, fetchTencentRawCloseMap, fetchThsHistory, _decodeThsAll, _parseThsLast, _mergeThsBars, _mergeDailyBarFields, _backfillThsFields, getEastmoneySecid, getMarketOverview, getEastmoneySectorRanking, getThsSectorRanking, parseSwSectorName, getSwSecondLevelNames, findPythonForScript, fetchSinaIndicesBatch, aggregateTopIndustry, SW_LEVEL_UNIFIED, tencentVolumeUnitIsShares, computeTtmMetrics, EM_KLINE_HOSTS };
