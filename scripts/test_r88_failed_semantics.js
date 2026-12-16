// scripts/test_r88_failed_semantics.js — 第 88 条守卫：failed[] 语义修正（S1）+ 成员时点（S2）+ pruneFailed 叠加（W6）
// 口径来源：dialogue/88-申万重试成功后撤failed/07-最终方案.md v1.1 §四 S4、§三 M4/W5/W6
// 结构：
//   ①纯函数 4 条 —— 用假数据调 python 侧 build_payload（零网络、不读生产数据文件）
//   ②行为断言 2 条 —— 替代「源码不得出现 base.get("failed")」这类锁字面（M4/W5）
//   ③pruneFailed 叠加桩 —— 沙箱副本改 DATA_DIR 指向 tmp，绝不碰生产 data/sw_constituents/
//   ④可选网络 1 条 —— R88_NET=1 才真抓，默认 skip
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(__dirname, 'sw_constituents.py');
const TMP = path.join(ROOT, 'tmp', 'r88-guard');

let pass = 0, fail = 0, skip = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; } else { fail += 1; console.log('FAIL', name, extra == null ? '' : JSON.stringify(extra).slice(0, 500)); }
}
function ensureDir(p) { if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true }); }

/** 生产环境用的是 .workbuddy 里的带依赖解释器（lib/stockData.js findPythonForScript 同款候选序） */
function pyBin() {
  const c = [
    process.env.PYTHON_BIN,
    'C:/Users/16507/.workbuddy/binaries/python/envs/default/Scripts/python.exe',
    'C:/Users/16507/.workbuddy/binaries/python/versions/3.13.12/python.exe',
    'python3',
    'python',
  ].filter(Boolean);
  for (const p of c) {
    if (p.includes('/') || p.includes('\\')) { if (fs.existsSync(p)) return p; continue; }
    try { execFileSync(p, ['--version'], { stdio: 'ignore', timeout: 5000 }); return p; } catch (e) { /* next */ }
  }
  return null;
}

const PY_HARNESS = `# -*- coding: utf-8 -*-
# 第 88 条守卫的 python 侧执行器（临时文件，跑完不保留逻辑）；只调纯函数，不联网、不写生产文件
import importlib.util, json, sys, re

script, cases_path = sys.argv[1], sys.argv[2]
spec = importlib.util.spec_from_file_location("sw88", script)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
cases = json.load(open(cases_path, "r", encoding="utf-8"))
ISO = re.compile(r"^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$")
out = []

def ind(code, name, count, members, match, fetched_at=None):
    d = {"code": code, "name": name, "rawName": name + "(" + str(count) + ")", "count": count,
         "members": members, "rowCount": len(members), "match": match}
    if fetched_at is not None:
        d["membersFetchedAt"] = fetched_at
    return d

MEM = [{"code": "002716", "name": "湖南白银"}]
OLD_TS = "2026-12-01T00:00:00Z"

def case(name, fn):
    try:
        ok, detail = fn()
    except Exception as e:
        ok, detail = False, type(e).__name__ + ": " + str(e)[:200]
    out.append({"name": name, "ok": bool(ok), "detail": detail})

# ① 累积消失：base 有旧 failed，本次 0 条 → 落盘 failed=[] 且不写 failedAt
def c1():
    base = {"failed": [{"code": "801999.SI", "reason": "old"}]}
    p = m.build_payload(base, [ind("801053.SI", "贵金属", 11, MEM, True)], [], "all", 0)
    return (p["failed"] == [] and "failedAt" not in p and p["runScope"] == "all"), {
        "failed": p["failed"], "hasFailedAt": "failedAt" in p, "runScope": p.get("runScope")}
case("① 累积消失（base 旧 failed 不继承）", c1)

# ② 只留本次：base 旧 failed 被本次替换，本次非空 → 写 failedAt
def c2():
    base = {"failed": [{"code": "801999.SI", "reason": "old"}]}
    now = [{"code": "801081.SI", "name": "半导体", "reason": "Timeout: 20s"}]
    p = m.build_payload(base, [], now, "only:801081.SI", 0)
    codes = [x.get("code") for x in p["failed"]]
    return (codes == ["801081.SI"] and ISO.match(str(p.get("failedAt", ""))) is not None
            and p["runScope"] == "only:801081.SI"), {"failed": p["failed"], "failedAt": p.get("failedAt")}
case("② 只留本次（旧记录被替换、非空写 failedAt）", c2)

# ③ 未抓继承旧时点（M3/W3 核心）：index-only 整文件重写不得抹已有成员与成员时点
def c3():
    base = {"industries": [ind("801053.SI", "贵金属", 11, MEM, True, OLD_TS)]}
    run = [{"code": "801053.SI", "name": "贵金属", "rawName": "贵金属(12)", "count": 12,
            "members": [], "rowCount": 0, "match": None}]
    p = m.build_payload(base, run, [], "index-only", 0)
    x = p["industries"][0]
    return (len(x["members"]) == 1 and x["membersFetchedAt"] == OLD_TS and x["count"] == 12
            and x["match"] is True), {"members": len(x["members"]), "membersFetchedAt": x.get("membersFetchedAt"),
                                      "count": x["count"], "match": x["match"]}
case("③ 未抓继承旧时点（index-only 不抹成员与时点）", c3)

# ④ 抓到更新时点：本次抓到成员 → 成员与 rowCount 以本次为准，时点刷新
def c4():
    base = {"industries": [ind("801053.SI", "贵金属", 11, MEM, True, OLD_TS)]}
    two = MEM + [{"code": "600547", "name": "山东黄金"}]
    run = [ind("801053.SI", "贵金属", 12, two, False)]
    p = m.build_payload(base, run, [], "only:801053.SI", 0)
    x = p["industries"][0]
    return (len(x["members"]) == 2 and x["rowCount"] == 2 and x["match"] is False
            and x["membersFetchedAt"] != OLD_TS and ISO.match(str(x["membersFetchedAt"])) is not None), {
        "members": len(x["members"]), "rowCount": x["rowCount"], "match": x["match"],
        "membersFetchedAt": x.get("membersFetchedAt")}
case("④ 抓到更新时点（members 与 membersFetchedAt 同生同死）", c4)

# ⑤ 行为断言：连跑两轮（第一轮有失败、第二轮成功）→ 第二轮落盘 failed 为空（真实调用路径上的累积已断）
def c5():
    base = {"failed": [{"code": "801999.SI", "reason": "old"}]}
    p1 = m.build_payload(base, [ind("801053.SI", "贵金属", 11, MEM, True)], [], "all", 0)
    p2 = m.build_payload(p1, [ind("801053.SI", "贵金属", 11, MEM, True)], [], "all", 0)
    return (p1["failed"] == [] and p2["failed"] == [] and "failedAt" not in p2), {
        "run1": p1["failed"], "run2": p2["failed"]}
case("⑤ 行为断言：连跑两轮 failed 不累积", c5)

# ⑥ 字段名锁（不是锁字面）：落盘键必须是 failed / failedAt / membersFetchedAt，未被改名
def c6():
    p = m.build_payload(None, [ind("801053.SI", "贵金属", 11, MEM, True)], [], "all", 0)
    bad = [k for k in ("failures", "failedList", "memberFetchedAt") if k in p]
    return (isinstance(p.get("failed"), list) and "membersFetchedAt" in p["industries"][0] and not bad), {
        "keys": sorted(p.keys()), "industryKeys": sorted(p["industries"][0].keys()), "改名残留": bad}
case("⑥ 字段名锁（failed / membersFetchedAt 不得改名，否则 86 条 pruneFailed 静默失效）", c6)

print(json.dumps(out, ensure_ascii=False))
`;

function runPyCases() {
  ensureDir(TMP);
  const py = pyBin();
  if (!py) { ok('python 解释器可定位', false, '未找到可用 python'); return; }
  const harness = path.join(TMP, 'r88_cases.py');
  fs.writeFileSync(harness, PY_HARNESS, 'utf8');
  const casesPath = path.join(TMP, 'r88_cases.json');
  fs.writeFileSync(casesPath, '[]', 'utf8');
  let raw = '';
  try {
    raw = execFileSync(py, [harness, SCRIPT, casesPath], {
      encoding: 'utf8', timeout: 180000, windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
  } catch (e) {
    ok('python 侧执行器跑通', false, String((e && (e.stderr || e.message)) || e).slice(0, 400));
    return;
  }
  let cases = [];
  try { cases = JSON.parse(String(raw).trim().split('\n').pop()); } catch (e) {
    ok('python 侧输出可解析', false, String(raw).slice(0, 300)); return;
  }
  ok('python 侧用例数 = 6', cases.length === 6, cases.map(c => c.name));
  for (const c of cases) ok(c.name, c.ok === true, c.detail);
}

/** ③ pruneFailed 叠加桩：把 DATA_DIR 换成 tmp 沙箱，绝不碰生产 data/sw_constituents/ */
function runPruneStub() {
  ensureDir(TMP);
  const srcPath = path.join(ROOT, 'lib', 'swConstituents.js');
  const src = fs.readFileSync(srcPath, 'utf8');
  const from = "const DATA_DIR = path.join(ROOT, 'data', 'sw_constituents');";
  if (!src.includes(from)) {
    ok('沙箱副本：lib DATA_DIR 行可替换', false, '未找到原文 ' + from);
    return;
  }
  const sandboxDir = path.join(TMP, 'data');
  ensureDir(sandboxDir);
  const sandboxJs = path.join(TMP, 'swConstituents.sandbox.js');
  fs.writeFileSync(sandboxJs, src.replace(from, 'const DATA_DIR = process.env.R88_DATA_DIR;'), 'utf8');
  process.env.R88_DATA_DIR = sandboxDir;
  let sw = null;
  try { sw = require(sandboxJs); } catch (e) { ok('沙箱副本可加载', false, String(e && e.message)); return; }
  ok('沙箱副本可加载且 DATA_DIR 已改指 tmp', path.resolve(sw.DATA_DIR) === path.resolve(sandboxDir),
    { got: sw.DATA_DIR, want: sandboxDir });

  const DATE = '2026-01-01';
  const file = path.join(sandboxDir, DATE + '.json');

  // ⑦ failed 为空 → 早退不写盘
  fs.writeFileSync(file, JSON.stringify({ industries: [], failed: [], source: 'stub' }), 'utf8');
  const before = fs.readFileSync(file, 'utf8');
  const n1 = sw.pruneFailed(DATE, ['801194.SI']);
  const after = fs.readFileSync(file, 'utf8');
  ok('⑦ failed 为空 → pruneFailed 早退（返回 0 且文件一字未改）', n1 === 0 && before === after, { n1, changed: before !== after });

  // ⑧ 清存量假失败：只删点名的码，其它记录保留（不粉饰）
  fs.writeFileSync(file, JSON.stringify({
    industries: [], source: 'stub',
    failed: [{ code: '801193.SI', reason: 'old-a' }, { code: '801194.SI', reason: 'ValueError: No tables found' }],
  }), 'utf8');
  const n2 = sw.pruneFailed(DATE, ['801194.SI']);
  const raw2 = JSON.parse(fs.readFileSync(file, 'utf8'));
  const codes2 = (raw2.failed || []).map(x => x.code);
  ok('⑧ 清存量假失败（801194 被删、801193 保留、字段仍叫 failed）',
    n2 === 1 && codes2.length === 1 && codes2[0] === '801193.SI' && Array.isArray(raw2.failed), { n2, codes2 });

  // ⑨ 新语义叠加：python 侧整轮成功后文件里 failed=[]，pruneFailed 无事可做（返回 0）
  fs.writeFileSync(file, JSON.stringify({ industries: [], source: 'stub', failed: [] }), 'utf8');
  const n3 = sw.pruneFailed(DATE, ['801053.SI', '801081.SI']);
  ok('⑨ 新语义叠加：failed=[] 时 pruneFailed 空转返回 0', n3 === 0, { n3 });
}

/** ④ 可选网络 1 条：默认 skip，避免守卫依赖外网 */
function runNetworkOptional() {
  if (process.env.R88_NET !== '1') {
    skip += 1;
    console.log('SKIP ⑩ 真实抓取（可选网络）：未设 R88_NET=1，按设计跳过');
    return;
  }
  const py = pyBin();
  ensureDir(TMP);
  const out = path.join(TMP, 'net-check.json');
  try {
    execFileSync(py, [SCRIPT, '--out', out, '--only', '801053.SI', '--workers', '1'],
      { encoding: 'utf8', timeout: 180000, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  } catch (e) {
    ok('⑩ 真实抓取跑通', false, String((e && (e.stderr || e.message)) || e).slice(0, 300)); return;
  }
  const j = JSON.parse(fs.readFileSync(out, 'utf8'));
  const x = (j.industries || []).find(i => i.code === '801053.SI') || {};
  ok('⑩ 真实抓取：runScope=only:801053.SI 且 membersFetchedAt 有值',
    j.runScope === 'only:801053.SI' && !!x.membersFetchedAt && !!j.failed, {
      runScope: j.runScope, membersFetchedAt: x.membersFetchedAt, failed: j.failed });
}

runPruneStub();
runPyCases();
runNetworkOptional();

console.log('[test_r88_failed_semantics] ' + pass + '/' + (pass + fail) + ' 通过，失败 ' + fail + (skip ? '，跳过 ' + skip : ''));
process.exit(fail === 0 ? 0 : 1);
