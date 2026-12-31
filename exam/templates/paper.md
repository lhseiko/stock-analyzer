examId: {{examId}}
paperId: {{module}}-{{targetSlug}}-{{date}}
paperSha256: {{paperSha256}}
---
# 试卷 · {{module}} {{title}} · {{targetSlug}} · {{date}}

> 卷首三行（examId / paperId / paperSha256 三行）不参与哈希；首个单独成行 `---` 之后全部是正文、全部参与哈希。
> 改动正文任意一行（包括本判分表）→ paperSha256 变化 → examId 失配 → 拒收。
> 规范化：UTF-8 无 BOM → CRLF 转 LF → Unicode NFC → 去每行行尾空白 → 去首尾空行 → 末尾单个换行。
> paperId = {{module}}-{{targetSlug}}-{{date}}（targetSlug 只许 [A-Za-z0-9._-]）；examId = paperId + '-' + paperSha256 前 8 位。

## 一、题干（只许填空，不许改写键）

{{question}}

## 二、已知条件（工作台数据快照 · 字段白名单）

{{snapshot}}

口径说明：{{basis}}（多口径时以本行为准）。

隐私快照白名单：行情 / 财务数值 / 自选只到代码。**不得包含**持仓金额 / 成本、账户、Cookie、密钥 / Token、本机绝对路径、内部对话或文档原文。出卷器导出前跑脱敏审计，落 `exam/audit/<examId>-export.json`。

## 三、允许来源清单（机器只做 URL 规范 + 域名命中；内容正确性由阅卷老师复核）

{{allowedSources}}

## 四、时效窗口与答案 TTL（卷首声明；覆盖默认须写理由）

- 来源时效窗口：{{window}}
- 答案 TTL：{{ttl}}
- collectDate（收卷日，北京时间）：{{collectDate}}；validUntil：{{validUntil}}

## 五、作答模板（严格 JSON；字段名、类型、长度上限以 exam-schema 为准）

```json
{{answerTemplate}}
```

## 六、判分表

### 6.1 可自动判段（机器 · examIngest）

| 判项 | 规则 | 不通过处置 |
|---|---|---|
| examId 一致 | 答案 / feed / 卷子 examId 相同；答案路径 = exam/answers/{{module}}/<examId>.json | 拒收，不送阅 |
| 结构 | JSON 可解析、必填齐全、类型 / 长度符合 exam-schema | 拒收（partialPolicy={{partialPolicy}}） |
| 数值闭合 | 百分比 ±0.1pp；估值倍数 ±0.01；整数精确；其它按字段声明 | 冲突 → 本地赢，外部值只落参考层 |
| 来源 | 每个事实字段 ≥1 条 source{url,date}；`^https?://`、非私网、命中允许清单 | 拒收 |
| 日期 | source.date ≤ 收卷日 且 ≥ 窗口起点 | 拒收 |
| 注入文本 | 含指令性文本 / HTML 标签 → 按格式错拒收 | 拒收 |

### 6.2 不可自动判段（观点类 · 阅卷老师）

观点类字段只校结构 + 来源，不校「正确性」；终判交双阅（避嫌：阅卷老师平台须与考生平台错开）。

### 6.3 阅卷老师栏

| 项 | 内容 |
|---|---|
| 机器判项 | 上表 6.1 全部 |
| 阅卷老师判项 | 口径错 / 数据错 / 幻觉编造 / 跑题 / 来源不实（须实际打开来源并写明「已打开 / 不可达 / 对不上」） |
| 流转 | 机器（硬拒收 → 记错题集、不送阅）→ 双阅（一致通过 → 回填；一致不通过 → 错题集；不一致 → 争议卷交用户 / 第三人） |
| 阅卷产出 | `exam/reviews/{{module}}/<examId>-<teacherSlug>.md`（teacherSlug = [a-z0-9_-]{2,20}） |
| 额度 | 每位老师 ≤ config/exam-rules.json teachers.perDayMax 份/日 |

## 七、判分表（机读 · exam-schema）

```exam-schema
{{examSchema}}
```
