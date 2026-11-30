#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
A 股 PEG 取数（任务卡 #061 · 20261129a）
--------------------------------------------------------------
数据源：akshare.stock_value_em(symbol) —— 东方财富个股历史估值（日频）。
取返回列 `PEG值` 的**最近一日有效值**，同时带回同一行的 `PE(TTM)` 作为口径标注。

口径纪律（重要，防数据自相矛盾）：
  - 东财 PEG 是按东财自己的 PE(TTM) 与增长率算的；本脚本把该行 PE(TTM) 一并回传，
    供前端在悬停提示里标注「东财估值口径 PE(TTM)=X」，**不**与工作台腾讯 PE(10.11) 拼凑。
  - PEG <= 0 或缺失 → 视为无有效值（peg=null），上层显示「--」，绝不编造。
  - 任何失败只降级（ok=false），不崩溃、不阻塞主流程。

输出 JSON：{ ok, symbol, peg, peTtm, date, source, note }
"""
import json
import sys
import io
import argparse
import traceback

try:
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
    sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8')
except Exception:
    pass

SOURCE = '东方财富估值(stock_value_em)'


def _num(v):
    """转正数；NaN/None/非数/<=0 一律返回 None（PEG 无有效值）。"""
    try:
        f = float(v)
        if f != f:  # NaN
            return None
        return round(f, 4) if f > 0 else None
    except (TypeError, ValueError):
        return None


def fetch_peg(symbol):
    """返回 (peg, peTtm, date)；失败抛异常由 main 捕获降级。"""
    from akshare import stock_value_em
    df = stock_value_em(symbol=symbol)
    if df is None or len(df) == 0:
        return None, None, None
    cols = set(str(c) for c in df.columns)
    if 'PEG值' not in cols or '数据日期' not in cols:
        raise ValueError('stock_value_em 返回列缺少 PEG值/数据日期: ' + str(list(df.columns)))

    # 从最近一日往前找第一个 PEG 有效值（东财日频，末行即最新交易日）
    peg = pe = d = None
    for _, row in df.iloc[::-1].iterrows():
        p = _num(row.get('PEG值'))
        if p is None:
            continue  # 该日 PEG 无效（如亏损/无增速），继续往前找
        peg = p
        pe = _num(row.get('PE(TTM)'))
        d = str(row.get('数据日期'))[:10]
        break
    return peg, pe, d


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--symbol', default='')
    args = parser.parse_args()
    symbol = ''.join(ch for ch in str(args.symbol or '') if ch.isdigit())[:6]

    result = {
        'ok': False, 'symbol': symbol or None,
        'peg': None, 'peTtm': None, 'date': None,
        'source': SOURCE, 'note': '',
    }
    if len(symbol) != 6:
        result['note'] = '未提供有效 6 位 A 股代码'
        print(json.dumps(result, ensure_ascii=False))
        return

    try:
        peg, pe, d = fetch_peg(symbol)
        if peg is None:
            result['note'] = '东财估值历史中无有效 PEG（可能为亏损或无增速个股）'
        else:
            result['ok'] = True
            result['peg'] = peg
            result['peTtm'] = pe
            result['date'] = d
            result['note'] = ('东财估值口径：PEG=%.4f（该日 PE(TTM)=%s）' %
                              (peg, ('%.2f' % pe) if pe else '不可得'))
    except Exception as e:
        result['note'] = 'PEG 取数失败：' + str(e).replace('\n', ' ')[:160]

    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        print(json.dumps({'ok': False, 'error': str(e), 'trace': traceback.format_exc()}, ensure_ascii=False))
        sys.exit(1)
