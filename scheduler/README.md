# WAKE 调度器（scheduler/）

本目录是第 97 条按 `07-最终方案.md` v1 落地的**宿主侧独立调度器**。它不属于 Stock Analyzer 业务链，不修改 `server.js`、`lib/`、`routes/`、`public/`、`dialogue/PROTOCOL.md`、`dialogue/agents.json`，也不调用业务 LLM、不联网、不读写业务数据库。

## 当前交付边界（P0.5 + P1 核心 + P2 施工中）

- **已交付**：只读盘点 `--report`、临时副本 `--dry-run`、WAKE 解析/字节级读改写、`WAKE.lock` 短临界区、单实例 `scheduler.lock`、认领/回收/心跳续租、幂等、配额/熔断/STOP、日志脱敏、outbox 异常通知、E9 非 CLI 降级接力卡、假适配器与本地守卫；P2 已新建豆包专用适配器与 `p2OnlyKey` 行级白名单（见下文）。
- **P2 当前状态（2026-12-19）**：S2 离线/夹具测试与真 CLI 探针已执行；**`always_allow`/`ask_risky` 隔离越界探针均能从 `-C` 工作目录外写文件，未证明 `-C` 的访问边界，按 17 任务卡 B4 停在 S3 之前，未动真 WAKE**。`config.json` 仍 `enabledAfter=null`、`p2OnlyKey=null`；真实自动互唤未成立、未验证；P3/P4 未执行。不要拿假适配器或 S2 离线结果当作真实唤醒通过。
- **P0（用户本人）**：用户已在本机安装并登录豆包 CLI 2.41.1；Trae CLI、dsh CLI 已安装但未接（P3 待评估）；WorkBuddy 暂无 CLI。AI 不代登录、不保存凭据。

## 目录文件

| 文件 | 作用 |
|---|---|
| `wake_scheduler.js` | 单次运行入口；`--report` / `--dry-run` / `--watchdog` / 正常单次运行 / `--help`；`--maintenance`（E10 台账自净）本轮未实现，传入会拒绝退出 |
| `wake-store.js` | WAKE 行解析、未转义 `\|` 切列、字节级单行改写、锁、认领/续租/回收 |
| `cli-adapters/index.js` | 适配器接口、`createFakeAdapter`（测试用）、`createWhitelistedCliAdapter`（通用安全工厂，prompt 仅 stdin、`spawn` `shell:false`、固定 argv、固定 env allowlist、Windows `taskkill /T /F` 终止进程树） |
| `cli-adapters/doubao.js` | P2 豆包专用适配器：固定 `D:\nodejs\node.exe` + `@bytedance/doubao-cli/scripts/run.cjs`、版本 2.41.1 预检、固定 argv（`-C <项目根> --permission-mode <mode> --json -p -`）、env=六项基础+`LOCALAPPDATA`+`DOUBAO_CLI_NO_UPDATE_CHECK=1`；默认 `ask_risky`，不自动下发 `always_allow` |
| `config.json` | 默认配置（无 secret）；各值见下 |
| `state.json`（运行期生成） | 北京时间自然日计数、熔断/恢复计数、心跳时间；原子写 |
| `logs/YYYY-MM-DD.jsonl`（运行期生成） | 仅元数据日志，不记原话/备注全文/凭据/prompt/stdout 原文 |
| `outbox/`（运行期生成） | 用户可见通知与 E9 可复制接力卡；只提示不代答、不改其它 WAKE 行 |

## 默认配置（`config.json`）

| 配置 | 默认值 | 含义 |
|---|---|---|
| `owner` | `wake-scheduler` | 写入 `派发中 <owner> <北京时间>` 的持有者名；只回收自己 owner 的 `派发中` |
| `enabledAfter` | `null` | **默认未启用，不派发任何行**。启用时填北京时间启用时刻 `YYYY-MM-DD HH:MM:SS`，仅处理时间 >= 该时刻的新行；不得默认扫全部历史 |
| `p2OnlyKey` | `null` | P2 一次性行级白名单（幂等键 `任务|事由|目标原文`）。非空时仅匹配该 key 的行参与回收/候选/通知，其它行零副作用；`null` 时回到 P1 原行为。S3 前必须 `enabledAfter`+`p2OnlyKey` 同时生效且预检恰一条，S3 后立即恢复 `null` |
| `perAgentDailyLimit` | `30` | 每个目标每个北京时间自然日尝试上限（含失败/超时；未调用成功的 E9 降级不计） |
| `globalDailyLimit` | `80` | 全局每个北京时间自然日尝试上限 |
| `consecutiveFailureLimit` | `5` | 同一目标连续失败达到阈值→熔断；需人工复位 |
| `maxConcurrentDispatch` | `1` | P1 仅支持 1（全局同时最多一个适配器调用；每轮最多处理一条待接） |
| `pollIntervalSec` | `60` | 预期轮询周期（用于外部看门狗判断心跳） |
| `WAKE_DISPATCH_TIMEOUT_MIN` | `10` | 单次派发握手/可取消调用上限（分钟）；**不是目标 AI 工作截止**，不得据此标已接 |
| `WAKE_CLAIM_TTL_MIN` | `30` | 无心跳/无回执的 `派发中` 认领回收窗（分钟），与 10 分钟分开 |
| `schedulerLockStaleSec` | `300` | `scheduler.lock` 陈旧阈值；还需原 PID 不是活进程才可接管 |
| `wakeLockStaleSec` | `60` | `WAKE.lock` 陈旧阈值（协议 60 秒），陈旧接管前重读全文件 |
| `heartbeatMissedPeriods` | `3` | 外部看门狗连续 3 个周期无心跳→outbox 通知 |
| `agents` | 豆包 → `adapter: "doubao"`；Trae/WorkBuddy/dsh → `adapter: null` | 可派发成员表；名字必须与 `dialogue/agents.json` 一致。`adapter: null` 表示走 E9 降级，不伪造 CLI；P2 只接豆包单家 |
| `adapters` | `{ "doubao": { "kind": "doubao-cli", "version": "2.41.1" } }` | 受控白名单注册项；只接受 `kind`/`version` 字段，不得写命令/路径/env/凭据。硬编码注册表按名字构造，不动态 require 任意路径 |

## 如何运行（在项目根目录）

```powershell
# 1) P0.5 首启只读盘点：不改 WAKE、不写 state/logs/outbox、不调 CLI
node scheduler/wake_scheduler.js --report

# 2) 只对临时副本模拟，不碰真 WAKE（临时目录在系统 tmp，跑完清理）
node scheduler/wake_scheduler.js --dry-run

# 3) 外部心跳看门狗基础入口：只读 state；连续 3 周期无心跳写 outbox 通知
node scheduler/wake_scheduler.js --watchdog

# 4) 正常单次运行（默认 enabledAfter=null 时只记心跳/日志，不派发、不改 WAKE）
node scheduler/wake_scheduler.js

# 帮助
node scheduler/wake_scheduler.js --help
```

## 启用步骤（用户操作）

1. **先只读报告**：运行 `node scheduler/wake_scheduler.js --report`，核对待接存量、非 7 列、非法目标、`enabledAfter` 与配额。历史待接（大量 >24h）不自动清理、不判过期、不删旧行；由用户或授权维护者按协议 L1/L2 另行一次性治理并留 audit。
2. **确认 P0 CLI 与 P2 边界**：豆包 CLI 已在用户本机安装并登录，`scheduler/cli-adapters/doubao.js` 已按固定绝对路径和版本预检接入；但 P2 S2 的隔离越界探针失败（`-C` 只设工作目录，不阻止写目录外文件），**当前停在 S3 之前**，不得把 `enabledAfter` 直接设成普通值就当作 P2 通过。待 dsh/用户裁决边界门后再按 17-P2任务卡推进 S3。
3. **设置 `enabledAfter`**：把 `scheduler/config.json` 的 `enabledAfter` 改为你确认启用的北京时间（`YYYY-MM-DD HH:MM:SS`），只影响此后写入的新行。改配置前先停计划任务或确认不在运行。
4. **注册 Windows 系统计划任务（用户本人操作，AI 不代点）**：
   - 打开“任务计划程序”→“创建任务”（不是“基本任务”）；
   - 触发器：每天，高级设置里“重复任务间隔”选 1 分钟，持续时间“无限期”；
   - 操作：启动程序 `C:\Program Files\nodejs\node.exe`（按本机实际绝对路径），参数 `scheduler\wake_scheduler.js`，起始于 `<项目根绝对路径>`（例如 `D:\stock analyzer\stock-analyzer`）；
   - 常规：选择“只在用户登录时运行”（适配器依赖用户登录态；无桌面会话时需自行验证），勾选“不管用户是否登录都要运行”前先做 P0 验证；
   - 设置：勾选“如果任务失败，按以下频率重新启动”（可选）。
   - 若计划任务环境权限/登录态无法满足，保留手动执行入口，不要误称已自动。
5. **启用后观察**：
   - `scheduler/logs/YYYY-MM-DD.jsonl`：只含元数据（phase/target/task/reason/attempt/exitCode/errorType 等）；
   - `scheduler/state.json`：`lastHeartbeatAt` 每轮更新；外部看门狗可用 `--watchdog` 作为独立计划任务（建议每 1–5 分钟检查）；
   - `scheduler/outbox/`：异常通知（缺 CLI、失败、熔断、配额、STOP、回收≥2、心跳超时）与 E9 接力卡。**P1 阶段 outbox 只是本地文件（“可查”不是“叫醒”），用户需主动查看；P4 的宿主小时提醒尚未上线。**

## P2 豆包单家冒烟注意（当前未完成 S3）

- 固定入口：`D:\nodejs\node.exe` + `D:\nodejs\node_modules\@bytedance\doubao-cli\scripts\run.cjs`（CLI 2.41.1；不使用 `.cmd`/`.ps1`）。
- 固定 argv：`run.cjs -C <项目根绝对路径> --permission-mode ask_risky --json -p -`（实测顺序可运行；prompt 只经 stdin；代码永不加入 `--dangerously-bypass-approvals-and-sandbox`）。
- 最小 env：`PATH, SystemRoot, WINDIR, TEMP, TMP, LANG` + `LOCALAPPDATA` + 固定 `DOUBAO_CLI_NO_UPDATE_CHECK=1`；不继承 USERPROFILE/APPDATA/全 env/凭据。真 CLI 在六项缺 `LOCALAPPDATA` 时 `auth status --verify` 不能通过，已实测放行 `LOCALAPPDATA` 后登录验证成功。
- 权限：默认 `ask_risky`；S2 实测 ask_risky 无 TTY 可完成工作区内写文件（约 20s）。`always_allow` 仅用于隔离探针并在 17 卡授权范围；S2 越界探针显示 `ask_risky` 与 `always_allow` 均可用 PowerShell 写 `-C` 目录之外的文件，**未证明边界，已停 S3 回 dsh**。`always_allow` 未写入默认配置、未用于真 WAKE。
- S3 若获批必须：由用户或授权非施工方写一条唯一任务名 `P2-SMOKE` 的受控行；`enabledAfter`+`p2OnlyKey` 同时设且 `--report` 的 `P2 预检` 显示「合法可派集合恰为受控行 1 条」；只手动跑一次；任务 ≤10 分钟；完成后/失败立即恢复 `enabledAfter=null`、`p2OnlyKey=null`，保留 `state/logs/outbox` 证据。
- 已知缺口：本轮未实现适配器调用期 `ctx.heartbeat()`（B5），仅接受 ≤10 分钟真实受控任务；超时取消使用 Windows `taskkill.exe /PID <本次child pid> /T /F`，S2 夹具验证 node 父子树均退出且无晚写回，不误杀其它任何进程。

## STOP 全停

在项目 `dialogue/WAKE.STOP` 创建任意内容文件即全停：调度器每轮/每次调用前检查，存在即零派发、零回收、不改 WAKE，并写 `outbox/needs-user-stop.md`。调度器**不会自动删除** STOP；恢复由用户手动删除该文件。

## 人工复位熔断

连续失败达到 `consecutiveFailureLimit` 后，该目标 `circuitOpen=true`；后续行保持待接、不再调用，需人工复位：

1. 停止计划任务并确认无 `node scheduler/wake_scheduler.js` 进程；
2. 备份后编辑 `scheduler/state.json`，把 `agents.<目标>.circuitOpen` 改 `false`、`consecutiveFailures` 改 `0`（`circuitSince` 可留作审计）；
3. 确认故障原因已处理后，再恢复计划任务；调度器不会跨日自动复位 circuit。

## 状态与安全语义

- 只动作字段 5 为精确 `待接` 或本调度器自管的 `派发中 wake-scheduler <北京时间>`；其它 owner 的 `派发中`、自由文本状态、终态（`已接/过期/失败/额度暂停`）不改不转。
- 目标只认 `具体名字` / `角色词(名字)`（括号内必须单个已配置名字）/ `用户`（只提示不派）。集合（如 `评审方(WorkBuddy,Trae)`）、裸角色词、未知名字：原样保留、计数、写 `outbox/needs-user-invalid-targets.md`，不拆集合、不猜人。
- 认领：`WAKE.lock` 独占 → 锁内读全文件 → 只替换目标行字段 5 为 `派发中 wake-scheduler <北京时间>` → 同目录 tmp → rename → 删锁 → 重读确认；不持锁调用适配器；不使用 mtime CAS；写失败保旧档，下轮可重试。
- 回收：仅本调度器 owner 的 `派发中` 超 `WAKE_CLAIM_TTL_MIN` → 改回 `待接` 并在备注追加 `派发超时回收（第N次）`；本轮不再重派；同键回收 ≥2 → 该行 `待用户` + outbox 通知（ASK）。
- 适配器调用：认领成功后、调用前把尝试次数写入 `state.json`；10 分钟握手超时若适配器确认终止 → 该行 `失败`（终态）并 outbox；若无法确认取消/进程状态 → 保留 `派发中` 并 outbox，不盲目回收造成双跑。
- **完成判据**：`exit 0` / stdout “已完成” 不等于成功；只有目标 AI 自己把 WAKE 行写回 `已接`（或可核回执）才承认成功，否则保持 `派发中` 等待回执/租约回收。适配器非 0/启动失败/确认超时 → 该行 `失败` 终态，不自动改回待接；重试需用户明确授权/新行。
- 失败/超时/收到 `STOPPED_BEFORE_CALL` 等结果写回前会重读目标行；若目标 AI 已改动该行（尤其已写 `已接`）则不覆盖。
- E9 非 CLI 降级：无适配器/CLI 缺失/检查失败 → 不认领、不写 `派发中`、不计尝试、不标已接，生成 `outbox/relay-card-*.md` 可复制接力卡 + `outbox/needs-user-missing-cli-*.md`，原行保持 `待接`。接力卡内容取自 WAKE 原行的目标/任务/事由/依据/备注，备注为空时明确要求回读 `00-原话.md`，不伪造原文。
- 日志只记元数据；不写 prompt/原话/备注全文/凭据/stdout 原文；stderr 摘要经路径与敏感词清洗后截断。

## 已知限制（如实）

1. **P2 未完成 S3**：`ask_risky`/`always_allow` 都未能用 `-C` 阻止越界写文件，S2 边界门失败停手；真实自动互唤、P3/P4 均未验证。已接豆包适配器默认 `ask_risky`，配置 `enabledAfter=null`、`p2OnlyKey=null`，不会自动派发。
2. P1 阶段异常通知只在 `scheduler/outbox/` 文件中，不主动弹窗/发消息/叫醒用户；P4 宿主小时提醒未上线。
3. 看门狗入口 `--watchdog` 需要用户另行注册外部计划任务才生效；它不依赖调度器进程自报。
4. 实时同步型 CLI 若单次任务可能超过 30 分钟，需在 P0 实测后为该适配器实现心跳续租或调高 `WAKE_CLAIM_TTL_MIN`；本轮的假适配器与通用 CLI 工厂只提供心跳回调接口，不承诺任何 vendor 行为。
5. 调度器不做 D1/D7 互等/环等自动转换、不判 L2 过期、不删旧行、不做 E10 主循环压缩/维护；旧待接由用户/授权维护者治理。
6. 同一轮只处理一条候选（全局并发 1）；其余合法待接留待后续轮次。同键非终态不重发（旧行在 `enabledAfter` 之前的不参与阻塞判断）。
7. 不自动 commit/push，不重启 3005；配置和状态文件中不存任何凭据。

## 回滚 / 停用

- 停用：创建 `dialogue/WAKE.STOP` 或暂停/删除用户注册的计划任务。
- 回滚：确认无进程运行后，备份并删除 `scheduler/state.json`、`scheduler/logs/`、`scheduler/outbox/`（运行期数据先审计再处理），再删除 `scheduler/` 与 `scripts/test_wake_scheduler.js`。若真实 WAKE 有调度器写入，按协议逐行审计恢复，**不得盲目覆盖**其它 AI 的行；不要 `git reset/checkout` 覆盖其它条未提交改动。