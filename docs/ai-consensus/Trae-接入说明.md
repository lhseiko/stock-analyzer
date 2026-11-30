# Trae 接入说明（ai-consensus）

时间：2026-11-30 16:55（**本次更新**；上一版为 11:52，数字与边界已全部过期）
真源：`docs/ai-consensus/SKILL.md`（651 行 / 55915 字节 / md5 `6A749C86`）
Trae 版：653 行 / 56009 字节 / md5 `006B8E9C`

## 一、装在哪（已装好，不用手动复制）

| 位置 | 文件 | 用途 |
|---|---|---|
| 项目内 | `docs/ai-consensus/SKILL-Trae.md` | 派生件，随仓库版本化 |
| Trae 用户级 | `C:\Users\16507\.trae-cn\skills\ai-consensus\SKILL.md` | **Trae 实际读取的技能** |

两份内容完全一致（md5 相同）。Trae 的 `skills\` 目录下还有 `task-card-gate`、`unified-insight-expert` 等本地技能，本技能与它们同级，**不需要在 `skill-config.json` 里登记**（那里只登记 marketplace 来源的）。

启动 Trae 后在对话框引用 `ai-consensus` 即可。

## 二、与真源的差异（只有两处，可逐行核对）

```
9a10,11
> 本文件已预置为 Trae，无需再改；若你的名字不是 Trae，改下面这一行。
> 
11c13
< SELF_NAME = 豆包
---
> SELF_NAME = Trae
```

即：① `## 身份` 段多一行预置说明；② 唯一配置点 `SELF_NAME` 换成 `Trae`。

正文里出现的「豆包」示例（如 `agents.json` 说明）**原样保留**——那是示例，不是身份配置点。`SELF_NAME` 是唯一的配置点。

## 三、这份技能现在包含什么（04 条施工后）

| 内容 | 说明 |
|---|---|
| **接力卡 2.0** | 正文一节 + **内嵌模板一节**（模板用于给新项目生成 `PROTOCOL.md`，两处都有，`7a` 严档会查） |
| **四格收尾** | 换人给整块卡 / 同人继续「不用递话」/ 等用户「在这个窗口回一句」/ 已归档「无下一步」。**只有换人才给五行卡** |
| **五行卡五条硬约束** | 收件人先解析再抄 / 带项目根绝对路径 / 条号两位补零 / 读什么只写两三份 / 做完改什么写具体 |
| **误投防御** | 收到卡但收件人不是自己 → 回一句「不是给我的」然后停，不读不写不改 STATUS |
| **内容型信号卡** | 不是换人但要让对方读到用户原话时用 |
| **会签门禁** | 方案末尾必须有「## 会签」节，逐人一行；全签才可 `待拍板`；改了就全部重签；沉默不算认可 |
| **WAKE 7 列 7 态** | 事由 12 词闭集里**没有「会签」**，用 `评审` 承载，备注写「会签」 |

## 四、在 Trae 里怎么用

1. 对话框引用技能 `ai-consensus`，再写任务内容 → 走「新建档」入口，不会先问「有没有等我处理的活」。
2. 首次运行启动自检会把自己登记进 `dialogue/agents.json`（`wake` 建议填 `user`：Trae 侧没有可被外部进程调用的 CLI/daemon，只能由你在对话框里唤醒）。
3. 加入后，新提案的默认评审名单会变成「除提案方外全部成员」（`agents.json` 里有什么就跟什么）。**已有任务不自动加入**，需显式追加。

## 五、三个边界（本次已更新，勿再用旧版说法）

| 边界 | 现状 |
|---|---|
| **无自动唤醒** | 仍然成立。Trae 与豆包一样靠人叫，**不要向用户承诺「装完就会自己开会」** |
| **生成器纳管** | ✅ **已解决**（旧版说「尚未纳管」已过期）。`scripts/install_ai_consensus_skill.js` 第 12 行已写明「派生→Trae」，`make_trae_skill.js` 也被它复用。真源改动后跑一次安装脚本即可覆盖全链 |
| **校验覆盖** | 两条脚本分工：`check_wake_spec_sync.js` 只查**真源三处**（正文 / 内嵌模板 / `PROTOCOL.md`），不含任何副本；`check_skill_drift.js` 查**副本**与真源的独有行（0 行独有 = 纯派生件、可安全覆盖；有独有行 → 退出码 2 停手）。**Trae 副本没有独立的锚点级校验**，靠「派生正文 = 真源正文 + 两处差异」这个关系断言兜底 |

## 六、重新生成 / 校验

```bash
# 重新生成（幂等，可重复执行；原子写两处并打印 md5）
node scripts/make_trae_skill.js

# 全链安装（真源 → WorkBuddy 副本 + 豆包副本 + Trae 两处）
node scripts/install_ai_consensus_skill.js

# 校验副本是否为纯派生件（0 行独有 = 可安全覆盖）
node scripts/check_skill_drift.js "C:/Users/16507/.trae-cn/skills/ai-consensus/SKILL.md"
```

真源改动后的标准动作：`install_ai_consensus_skill.js` → `check_wake_spec_sync.js`（8 项）→ `check_skill_drift.js` 查各副本。

> `tmp/make_trae_skill.js` 是最早那份一次性副本，已无用途，可忽略或删除。
