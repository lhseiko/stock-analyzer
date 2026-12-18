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
  "updatedAt": "2026-12-08T03:25:00Z",
  "runScope": "all" | "only:801053.SI,801081.SI" | "index-only",
  "source": "legulegu:sw-industry-overview(level=2) + index-composition",
  "industries": [
    {"code":"801053.SI","name":"贵金属","rawName":"贵金属(11)[有色金属]","count":11,
     "members":[{"code":"002716","name":"湖南白银"}],"rowCount":11,"match":true,
     "membersFetchedAt":"2026-12-08T03:25:00Z"},
    ...
  ],
  "failed": [{"code":"...","reason":"..."}],
  "failedAt": "2026-12-08T03:25:00Z",  # 仅 failed 非空时写
  "runError": {"at":"...","stage":"index|members|merge|uncaught","reason":"...","source":"python"}
  # ^ 第 89 条 C4（Q2=甲，代第 88 条 M2① 补做）：仅「脚本级失败」时由 write_run_error 尽力写入顶层；
  #   成功路径不写该键；Node 侧 run 失败后先读盘采纳它（不覆盖 source/reason）
}

`failed` 口径三条（第 88 条 S1，见 dialogue/88-申万重试成功后撤failed/07 v1.1 §四）：
  1. `failed` = **本次运行实际尝试过、且失败的行业**，不是历史总账。
     旧实现写 `(base.get("failed") or []) + failed`，成功后旧记录也不消失，已删。
  2. 出现在 `failed` 里**不代表该行业当前不可用**——成员可能是上一版旧值，
     新鲜度看该行业的 `membersFetchedAt`（index-only 跑过则为 null）。
  3. `failed` 为空**不代表未跑的行业没有失败**——本次跑了哪些范围看 `runScope`；
     index-only 不抓成员，自然不会产生成员级失败。

用法：
  python scripts/sw_constituents.py --out data/sw_constituents/2026-12-08.json
  python scripts/sw_constituents.py --out tmp/test.json --only 801053.SI,801081.SI
"""
import argparse
import io
import json
import os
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
SOURCE = "legulegu:sw-industry-overview(level=2) + index-composition"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    "X-Requested-With": "XMLHttpRequest",
    "Referer": "https://legulegu.com/stockdata/sw-industry-overview",
}

RUN_SCOPE_ALL = "all"
RUN_SCOPE_INDEX_ONLY = "index-only"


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


def _utc_now():
    """统一时点串：UTC 秒级 ISO（与第 86 条 / sync_facts 口径一致）。"""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def write_run_error(targets, stage, reason):
    """第 89 条 C4（Q2=甲，代第 88 条 M2① 补做）：脚本级失败尽力把顶层 runError 原子写进目标 JSON。

    runError = {at, stage, reason, source:'python'}，与 failed / runScope 同层（仅脚本级失败才写，成功路径不写该键）。
    写盘本身失败只 stderr 告警，绝不改变原 exit code；目标文件不存在时就地写最小骨架 {runError:...}。
    """
    rec = {"at": _utc_now(), "stage": stage, "reason": str(reason)[:300], "source": "python"}
    seen = set()
    for path in targets or []:
        if not path or path in seen:
            continue
        seen.add(path)
        try:
            base = {}
            if os.path.exists(path):
                with open(path, "r", encoding="utf-8") as f:
                    base = json.load(f) or {}
            if not isinstance(base, dict):
                base = {}
            base["runError"] = rec
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(base, f, ensure_ascii=False)
            os.replace(tmp, path)
        except Exception as e:  # noqa: BLE001 —— 尽力而为，不改 exit code
            print("write_run_error failed: %s: %s" % (type(e).__name__, str(e)[:120]), file=sys.stderr)


def merge_industry(item, old, run_scope, stamp):
    """按字段合并单个行业（第 88 条 S2 / 07 §三 M3·W3）。

    `members` 与 `membersFetchedAt` **同生同死**：
      - 本次抓到成员（run_scope != index-only）→ members/rowCount/match 以本次为准，
        membersFetchedAt = 本次时点；
      - 本次只抓清单（index-only）→ count/name/rawName 用本次（官方清单会更新），
        members 族继承旧值；旧值也没有则 members=[]、rowCount=0、match=None、
        membersFetchedAt=None（=未抓取，不是 0 家）。
    这样「缺文件先 index-only、再 members」的顺序里，index-only 那一跑
    不会把已有的成员时点抹成 null。
    """
    out = {
        "code": item.get("code"),
        "name": item.get("name"),
        "rawName": item.get("rawName"),
        "count": item.get("count"),
    }
    old = old or {}
    if run_scope == RUN_SCOPE_INDEX_ONLY:
        if old.get("members"):
            out["members"] = old.get("members")
            out["rowCount"] = old.get("rowCount", len(old.get("members") or []))
            out["match"] = old.get("match")
            out["membersFetchedAt"] = old.get("membersFetchedAt")
        else:
            out["members"] = []
            out["rowCount"] = 0
            out["match"] = None
            out["membersFetchedAt"] = None
    else:
        members = item.get("members") or []
        out["members"] = members
        out["rowCount"] = item.get("rowCount", len(members))
        out["match"] = item.get("match")
        out["membersFetchedAt"] = stamp
    return out


def build_payload(base, industries, failed, mode, t0):
    """组装落盘 payload（纯函数，第 88 条 S3 / 07 §三 W4）。

    不联网、不读盘，守卫可直接喂假数据调用：
      base       上一版 JSON（可为 None）
      industries 本次跑出来的行业条目（index-only 时 members 为空）
      failed     本次失败的行业列表（只装本次，累积逻辑已删）
      mode       本次运行范围：'all' / 'only:<逗号分隔代码>' / 'index-only'
      t0         time.time() 起点，用于 elapsedMs
    """
    base = base or {}
    stamp = _utc_now()

    by_code = {}
    for x in (base.get("industries") or []):
        code = x.get("code")
        if code:
            by_code[code] = x

    merged = {}
    for it in industries:
        code = it.get("code")
        if not code:
            continue
        merged[code] = merge_industry(it, by_code.get(code), mode, stamp)
    for code, old in by_code.items():
        if code not in merged:
            merged[code] = old        # 本次没跑到的行业：原样保留（含旧 members 与旧时点）

    out_industries = sorted(merged.values(), key=lambda x: x.get("code") or "")

    payload = {
        "fetchedAt": base.get("fetchedAt") or stamp,
        "updatedAt": stamp,
        "runScope": mode,
        "source": SOURCE,
        "industryCount": len(out_industries),
        "membersFilled": sum(1 for x in out_industries if x.get("members")),
        "industries": out_industries,
        "failed": list(failed or []),
        "elapsedMs": int((time.time() - t0) * 1000) if t0 else 0,
    }
    if payload["failed"]:
        payload["failedAt"] = stamp
    return payload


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
    try:
        _run(args)
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001 —— 未捕获异常（含 fetch_index 重试耗尽）→ 尽力落 runError，再按原样抛出（exit 1）
        write_run_error([args.out, args.merge_into], "uncaught", "%s: %s" % (type(e).__name__, str(e)[:200]))
        raise


def _run(args):
    t0 = time.time()
    try:
        index = fetch_index()
    except Exception as e:  # noqa: BLE001 —— 第 89 条 C4：脚本级失败落 runError 后按原 exit code（1）退出
        reason = "%s: %s" % (type(e).__name__, str(e)[:200])
        write_run_error([args.out, args.merge_into], "index", reason)
        print(json.dumps({"error": "INDEX_FETCH_FAILED", "detail": reason[:120]}), file=sys.stderr)
        sys.exit(1)
    only = [s.strip() for s in args.only.split(",") if s.strip()]
    if only:
        index = [x for x in index if x[0] in only]
    if not index:
        write_run_error([args.out, args.merge_into], "index", "INDEX_EMPTY: 二级行业清单为空（站点改版？）")
        print(json.dumps({"error": "INDEX_EMPTY", "detail": "二级行业清单为空（站点改版？）"}), file=sys.stderr)
        sys.exit(3)

    if args.index_only:
        run_scope = RUN_SCOPE_INDEX_ONLY
    elif only:
        run_scope = "only:" + ",".join(only)     # 本次实际尝试的范围，读文件的人据此判断 failed 覆盖面
    else:
        run_scope = RUN_SCOPE_ALL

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

    base = None
    if args.merge_into:
        try:
            with open(args.merge_into, "r", encoding="utf-8") as f:
                base = json.load(f)
        except Exception as e:
            write_run_error([args.out, args.merge_into], "merge", "MERGE_BASE_UNREADABLE: %s" % str(e)[:120])
            print(json.dumps({"error": "MERGE_BASE_UNREADABLE", "detail": str(e)[:120]}), file=sys.stderr)
            sys.exit(4)

    payload = build_payload(base, industries, failed, run_scope, t0)

    out = args.out
    tmp = out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    os.replace(tmp, out)

    mismatch = [x for x in payload["industries"] if x.get("match") is False]
    print(json.dumps({
        "ok": True, "out": out, "runScope": run_scope,
        "industryCount": payload["industryCount"], "failed": len(failed),
        "membersFilled": payload["membersFilled"], "indexOnly": bool(args.index_only),
        "mismatch": [{"code": x["code"], "name": x["name"], "count": x["count"], "rowCount": x["rowCount"]} for x in mismatch],
        "elapsedMs": payload["elapsedMs"],
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
