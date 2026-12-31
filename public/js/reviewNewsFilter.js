/* public/js/reviewNewsFilter.js — 第149条：每日复盘消息面同口径筛选（纯函数，无依赖）
 * Node: const F = require('../public/js/reviewNewsFilter'); Browser: window.ReviewNewsFilter
 * 只保留 A股/市场相关宏观、政策、行业、公司、资金面；过滤无关快讯及「含A股关键词但实质海外事件」。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ReviewNewsFilter = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  // 明显海外事件标记（命中即判定为海外主导，除非同时具备国内强动作关键词）
  var FOREIGN = ['美股', '纳斯达克', '道指', '道琼斯', '标普', '欧股', '欧洲股市', '日经', '日元', '日本央行', '韩国', '印度', '俄罗斯', '乌克兰', '以色列', '伊朗', '中东', '特朗普', '白宫', '美联储', '华盛顿', '纽约', '伦敦', '东京', '布伦特', '国际油价', '欧洲央行', '欧央行', '欧盟', '英国', '德国', '法国', '加拿大', '澳大利亚', '土耳其', '阿根廷', '巴西', '墨西哥', '南非', '沙特', '委内瑞拉', '朝鲜'];
  // 国内 A股/市场强动作（可豁免普通海外联想，但需与 A股 相关词同时命中）
  var DOMESTIC_ACTION = ['证监会', '上交所', '深交所', '北交所', '国常会', '国务院', '中国人民银行', '央行', '发改委', '工信部', '商务部', '财政部', '国家统计局', '沪深两市', '沪指', '深成指', '创业板指', '科创50', '科创板', '北向资金', '主力资金', '涨停', '跌停', 'A股三大指数', '三大指数', 'A股收评', 'A股午评', 'A股开盘', 'A股收盘'];
  // A股/市场/宏观/政策/行业/公司相关词
  var RELEVANT = ['A股', '沪指', '上证', '深成指', '深证', '创业板', '科创板', '科创50', '沪深', '北向', '南向', '港股', '恒生', '证监会', '上交所', '深交所', '北交所', '央行', '中国人民银行', '国常会', '国务院', '发改委', '工信部', '商务部', '财政部', '统计局', '监管', '交易所', '退市', 'IPO', '再融资', '并购', '重组', '回购', '增持', '减持', '分红', '业绩', '财报', '预增', '预减', '亏损', '盈利', '涨停', '跌停', '主力资金', '成交额', '板块', '行业', '产业链', '基金', '险资', '社保', '汇金', 'LPR', 'MLF', '逆回购', '降准', '降息', '专项债', '化债', 'PMI', 'CPI', 'PPI', '社融', 'M2', '人民币', '汇率', '海关', '关税', '出口', '进口', '消费', '医药', '创新药', '半导体', '芯片', '新能源', '光伏', '锂电', '储能', '汽车', '房地产', '银行', '保险', '券商', '军工', '白酒', '食品', '旅游', '农业', '有色', '煤炭', '钢铁', '化工', '机械', '电力', '电网', '通信', '5G', '算力', '人工智能', '计算机', '传媒', '游戏', '电子', '家电', '建筑', '基建', '交运', '物流', '港口', '航运', '航空', '养殖', '种业', '稀土', '黄金'];
  function hasAny(s, arr) { for (var i = 0; i < arr.length; i++) if (s.indexOf(arr[i]) >= 0) return true; return false; }
  function isRelevantNews(n) {
    var title = typeof n === 'string' ? n : String((n && (n.title || n.content || n.text)) || '');
    title = title.trim();
    if (!title) return false;
    if (hasAny(title, FOREIGN)) {
      // 海外主导：先从标题剔除海外词，避免「欧洲央行」里的「央行」误当国内强动作；
      // 剔除后仍同时命中「国内强动作」与 A股/市场相关词才保留。
      var cleaned = title;
      for (var f = 0; f < FOREIGN.length; f++) cleaned = cleaned.split(FOREIGN[f]).join('');
      if (!hasAny(cleaned, DOMESTIC_ACTION) || !hasAny(cleaned, RELEVANT)) return false;
      return true;
    }
    if (!hasAny(title, RELEVANT)) return false;
    return true;
  }
  function filterReviewNews(items, limit) {
    var arr = Array.isArray(items) ? items : [];
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      if (!isRelevantNews(arr[i])) continue;
      out.push(arr[i]);
      if (limit && out.length >= limit) break;
    }
    return out;
  }
  return { isRelevantNews: isRelevantNews, filterReviewNews: filterReviewNews, FOREIGN: FOREIGN, DOMESTIC_ACTION: DOMESTIC_ACTION, RELEVANT: RELEVANT };
});