'use strict';
/**
 * [第91条] 自选股证券股识别（纯同步、无 I/O、无网络、未知一律 false）
 * 口径：显式白名单（Q3=乙）；非自选/非白名单证券走旧五标准，不做模糊匹配、不猜。
 */
const SECURITIES_CODES = { '600909': '华安证券', '000783': '长江证券' };

function isSecuritiesCompany(symbol, name) {
  const code = String(symbol || '').replace(/^(SH|SZ|sh|sz)/, '');
  if (SECURITIES_CODES[code]) return true;
  // 名称兜底仅用于「已在白名单的代码改名」场景，不做模糊匹配
  return false;
}

module.exports = {
  SECURITIES_CODES,
  isSecuritiesCompany,
};