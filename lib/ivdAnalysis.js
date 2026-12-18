'use strict';
/**
 * [第92条] 自选股 IVD（体外诊断）个股识别（纯同步、无 I/O、无网络、未知一律 false）
 * 口径：显式白名单（Q3=甲，当前仅圣湘生物 688289）；非白名单走原路径，不做模糊匹配、不猜。
 */
const IVD_CODES = { '688289': '圣湘生物' };

function isIvdCompany(symbol, name) {
  const s = String(symbol || '').trim();
  if (Object.prototype.hasOwnProperty.call(IVD_CODES, s)) return true;
  const n = String(name || '').trim();
  return !!n && Object.keys(IVD_CODES).some(k => IVD_CODES[k] === n);
}

module.exports = {
  IVD_CODES,
  isIvdCompany,
};