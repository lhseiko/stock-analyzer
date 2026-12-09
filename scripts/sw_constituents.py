#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
申万二级行业「成分股名单」抓取（第32条 S4 的新取数出口）

为什么不用 akshare 的现成函数：`sw_index_second_info()` 抓的是静态 HTML，而站点早已改成
异步加载（页面里写着 data-items-url="/stockdata/sw-industry-overview/items?level=2"），
所以那个函数恒返 0 行——是函数失效，不是数据取不到。本脚本直接打该异步接口取「行业清单」，
再用 akshare 的 `sw_index_third_cons`（打 index-composition?industryCode=，pandas 解析表格）
逐行业取成分股。

输出 JSON（写 --out 指定的文件，同时把摘要打到 stdout）：
{
  "fetchedAt": "2026-12-08T03:25:00Z",
  "source": "legulegu:sw-industry-overview(level=2) + index-composition",
  "industries": [
    {"code":"801053.SI","name":"贵金属","rawName":"贵金属(11)[有色金属]","count":11,
     "members":[{"code":"002716","name":"湖南白银"}],"rowCount":11,"match":true},
    ...
  ],
  "failed": [{"code":"...","reason":"..."}]
}

用法：
  python scripts/sw_constituents.py --out data/sw_constituents/2026-12-08.json
  python scripts/sw_constituents.py --out tmp/test.json --only 801053.SI,801081.SI
"""
import argparse
import io
import json
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone

try:
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
    sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8")
except Exception:
    pass

import requests
from bs4 import BeautifulSoup

try:
    import akshare as ak
except ImportError:
    print(json.dumps({"error": "akshare not installed"}), file=sys.stderr)
    sys.exit(2)

INDEX_URL = "https://legulegu.com/stockdata/sw-industry-overview/items?level=2"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    "X-Requested-With": "XMLHttpRequest",
    "Referer": "https://legulegu.com/stockdata/sw-industry-overview",
}


def fetch_index(retries=3):
    """二级行业清单：[(code, name, count, raw)]。站点对突发请求会返 5xx/限流，故带退避重试。"""
    last = None
    for i in range(retries + 1):
        try:
            r = requests.get(INDEX_URL, headers=HEADERS, timeout=25)
            r.raise_for_status()
            soup = BeautifulSoup(r.text, "lxml")
            items = []
            for div in soup.find_all("div", class_="lg-industries-item"):
                code = (div.get("id") or "").strip()
                node = div.find("div", class_="lg-industries-item-number")
                if not code or not node:
                    continue
                raw = node.get_text().strip()                       # 例：贵金属(11)[有色金属]
                m = re.match(r"([^\(]+)\((\d+)\)", raw)
                name = (m.group(1).strip() if m else raw)
                count = int(m.group(2)) if m else None
                items.append((code, name, count, raw))
            if items:
                return items
            last = ValueError("INDEX_EMPTY_HTML")
        except Exception as e:
            last = e
        time.sleep(1.5 * (i + 1))
    raise last if last else ValueError("UNKNOWN_INDEX")


def fetch_members(code, retries=2):
    """取某二级行业成分股。站点对并发敏感（并发高时页面返空表 → pandas 抛 No tables found），
    故失败退避重试；仍失败由调用方记入 failed，明确不留假数据。"""
    last = None
    for i in range(retries + 1):
        try:
            df = ak.sw_index_third_cons(code)
            rows = []
            for _, row in df.iterrows():
                sc = str(row.get("股票代码") or "").strip()
                if not sc or sc.lower() == "nan":
                    continue
                rows.append({"code": sc.split(".")[0], "name": str(row.get("股票简称") or "").strip()})
            if rows:
                return rows
            last = ValueError("EMPTY_TABLE")
        except Exception as e:
            last = e
        time.sleep(0.4 * (i + 1))
    raise last if last else ValueError("UNKNOWN")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--only", default="", help="只取指定行业代码（逗号分隔），调试/按需抓取用")
    ap.add_argument("--workers", type=int, default=3)   # 并发 >3 时站点易返空表，实测 8 线程有 3/5 失败
    ap.add_argument("--index-only", action="store_true",
                    help="只抓二级行业清单（1 个请求），成分股留空待按需抓，供每日收盘后快速刷新")
    ap.add_argument("--merge-into", default="",
                    help="把本次抓到的行业合并进已有 JSON（其余行业原样保留），用于按需补齐单行业成分")
    args = ap.parse_args()

    t0 = time.time()
    index = fetch_index()
    only = [s.strip() for s in args.only.split(",") if s.strip()]
    if only:
        index = [x for x in index if x[0] in only]
    if not index:
        print(json.dumps({"error": "INDEX_EMPTY", "detail": "二级行业清单为空（站点改版？）"}), file=sys.stderr)
        sys.exit(3)

    failed = []
    industries = []

    if args.index_only:
        # 只清单：count 来自「贵金属(11)」括号里的官方成份个数，members 留空（=未抓取，不是 0 家）
        industries = [{
            "code": code, "name": name, "rawName": raw, "count": count,
            "members": [], "rowCount": 0, "match": None,
        } for (code, name, count, raw) in index]
    else:
        def work(item):
            code, name, count, raw = item
            members = fetch_members(code)
            return {
                "code": code, "name": name, "rawName": raw, "count": count,
                "members": members, "rowCount": len(members),
                "match": (count is None) or (len(members) == count),
            }

        with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
            futs = {pool.submit(work, it): it for it in index}
            for fut in as_completed(futs):
                it = futs[fut]
                try:
                    industries.append(fut.result())
                except Exception as e:
                    failed.append({"code": it[0], "name": it[1], "reason": f"{type(e).__name__}: {str(e)[:120]}"})

    industries.sort(key=lambda x: x["code"])

    base = None
    if args.merge_into:
        try:
            with open(args.merge_into, "r", encoding="utf-8") as f:
                base = json.load(f)
        except Exception as e:
            print(json.dumps({"error": "MERGE_BASE_UNREADABLE", "detail": str(e)[:120]}), file=sys.stderr)
            sys.exit(4)
        by_code = {x.get("code"): x for x in (base.get("industries") or []) if x.get("code")}
        for it in industries:
            by_code[it["code"]] = it
        industries = sorted(by_code.values(), key=lambda x: x.get("code") or "")

    payload = {
        "fetchedAt": (base.get("fetchedAt") if base else None) or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "updatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "legulegu:sw-industry-overview(level=2) + index-composition",
        "industryCount": len(industries),
        "membersFilled": sum(1 for x in industries if x.get("members")),
        "industries": industries,
        "failed": (base.get("failed") if base else []) + failed,
        "elapsedMs": int((time.time() - t0) * 1000),
    }

    out = args.out
    tmp = out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    import os
    os.replace(tmp, out)

    mismatch = [x for x in industries if x.get("match") is False]
    print(json.dumps({
        "ok": True, "out": out, "industryCount": len(industries), "failed": len(failed),
        "membersFilled": payload["membersFilled"], "indexOnly": bool(args.index_only),
        "mismatch": [{"code": x["code"], "name": x["name"], "count": x["count"], "rowCount": x["rowCount"]} for x in mismatch],
        "elapsedMs": payload["elapsedMs"],
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
