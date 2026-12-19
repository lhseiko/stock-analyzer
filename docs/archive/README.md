# docs 归档索引（2026-12-19）

> 归档日期：2026-12-19（第 102 条 · 工作台治理六期）
> 性质：只移动、不物理删除、不改归档文件内容/EOL；六期只做归档分层，**不减量**（docs 递归 .md 计数不减反增 2），不得把本归档表述为「清理完成」；物理删除或移出 git 另立条。
> 恢复方式：从 `docs/archive/2026-12-19/<相对 docs 的原路径>` 移回 `docs/<相对 docs 的原路径>`；施工前镜像与逐文件 sha256 在 `tmp/r102-before/mirror/` 与 `tmp/r102-before/mirror-sha256.txt`。回滚前须核对目录集合恰为 51 文件且 sha256 一致；**不得 git checkout/reset**。

## 总账

- 归档文件：**51 个**，合计 **29208591 B（约 27.86 MiB）**（与拍板/07 v1 的 51 文件 / 29,208,591 B 精确一致）。
- 归档根目录：`docs/archive/2026-12-19/`（保持原相对 docs 的路径层级）；本索引是本目录唯一 README（不在 2026-12-19/ 下另建 README）。
- 活跃 docs 未修改、未移动；`docs/governance-baseline.json`（untracked）未移动；`docs/swallow-catch-baseline.json` / `swallow-catch-manifest.md` 未改动。
- 待归档文件全部移出后，已移除源端空目录 `docs/code-review/`、`docs/reports/` 与 `docs/ai-consensus/.bak-*`（仅空目录，不含任何文件）；活跃 docs/ai-consensus 5 文件不动。

## 分类清单

### code-review 旧快照（19 文件）

- 数量 / 体量：19 文件 / 26113171 B
- 原路径 → 新路径：`docs/<相对路径>` → `docs/archive/2026-12-19/<相对路径>`
- 归档原因：2026-11-10 生成的完整代码审查快照与报告；无运行时/测试读取（仅 scripts/archive/gen_code_review.js 输出路径指向；生成器本次不改，重跑仍会重建 docs/code-review，残留另立条披露）。
- 活跃替代入口：现行代码、dialogue/ 下各条评审记录；后续代码审查按新流程产出。

### ai-consensus 旧备份（12 文件 / 3 组 .bak-*）

- 数量 / 体量：12 文件 / 707038 B
- 原路径 → 新路径：`docs/<相对路径>` → `docs/archive/2026-12-19/<相对路径>`
- 归档原因：2026-12-02 / 12-08 的旧技能备份；无代码或测试引用。
- 活跃替代入口：docs/ai-consensus/SKILL.md（真源）、SKILL-Trae.md、SKILL-WorkBuddy.md、安装说明.md、Trae-接入说明.md。

### reports 旧预览/旧基线快照（15 文件）

- 数量 / 体量：15 文件 / 2299154 B
- 原路径 → 新路径：`docs/<相对路径>` → `docs/archive/2026-12-19/<相对路径>`
- 归档原因：2026-10-22/23 预览 HTML 快照与 baseline-20261201.md；无代码/测试引用。
- 活跃替代入口：实时工作台页面与现行 docs/口径登记.md、docs/governance-baseline.json。

### staleCandidates 过期文档（4 文件）

- 数量 / 体量：4 文件 / 76924 B
- 原路径 → 新路径：`docs/<相对路径>` → `docs/archive/2026-12-19/<相对路径>`
- 归档原因：由 scripts/governance_audit.js 登记的过期候选：test-inventory.md（自述 2026-10-07/43 个测试，已过期）、system_design.md、class-diagram.mermaid、sequence-diagram.mermaid；仅被 audit 硬编码列名引用，无运行时/测试读取。
- 活跃替代入口：现行代码与 scripts/test_*.js（实测 284 个测试脚本）、docs/logic/ 模块逻辑文档、tmp/test-report.md（测试 runner 现行输出）。

### 旧 test-report.md（1 文件）

- 数量 / 体量：1 文件 / 12304 B
- 原路径 → 新路径：`docs/<相对路径>` → `docs/archive/2026-12-19/<相对路径>`
- 归档原因：2026-12-17 人工同步旧快照；scripts/run_all_tests.js 自 N4 起改为写 tmp/test-report.md，原路径无代码引用。
- 活跃替代入口：运行 node scripts/run_all_tests.js 后生成的 tmp/test-report.md。

## 活跃文档旧引用映射（C10）

- `docs/整改方案-20261110.md:5` 文本仍引用 `docs/code-review/`（非代码依赖）；本次按 07 v1 / 13-任务卡 §0 取「不改 active docs，仅由本 README 映射」分支。旧 `docs/code-review/` 现位于 `docs/archive/2026-12-19/code-review/`，逐文件映射见下表。
- `scripts/archive/gen_code_review.js` 的 `OUT_DIR` 仍指向 `docs/code-review`（本次不改生成器）；归档后若重跑该脚本会在原路径重建 `docs/code-review/`，属已知残留，另立条处理。

## 逐文件 old → new 映射（51 文件，sha256 与施工前一致）

| 原路径 | 新路径 | 字节 | sha256 |
|---|---|---:|---|
| `docs/ai-consensus/.bak-20261202/1-SKILL-WorkBuddy.md` | `docs/archive/2026-12-19/ai-consensus/.bak-20261202/1-SKILL-WorkBuddy.md` | 56024 | `2193980d50ec287028e2266fc6d07d913803166c2b3da3d777c485ef1e67a3bd` |
| `docs/ai-consensus/.bak-20261202/2-SKILL.md` | `docs/archive/2026-12-19/ai-consensus/.bak-20261202/2-SKILL.md` | 56088 | `29a92457d25f1f76d7a048371ff84cf3da026b75e63cdc0c937e9e1c3ee1148c` |
| `docs/ai-consensus/.bak-20261202/3-SKILL-Trae.md` | `docs/archive/2026-12-19/ai-consensus/.bak-20261202/3-SKILL-Trae.md` | 56009 | `4f4010250e73734f146b29e140bf34e58a382b5473d9bd72a1d08acf55298597` |
| `docs/ai-consensus/.bak-20261202/4-SKILL.md` | `docs/archive/2026-12-19/ai-consensus/.bak-20261202/4-SKILL.md` | 56009 | `4f4010250e73734f146b29e140bf34e58a382b5473d9bd72a1d08acf55298597` |
| `docs/ai-consensus/.bak-20261202b/doubao/SKILL.md` | `docs/archive/2026-12-19/ai-consensus/.bak-20261202b/doubao/SKILL.md` | 58563 | `323844a1a3ac7e578e78d6f93f9788db5ca1ee50fef1eda0615ed674eb8b2634` |
| `docs/ai-consensus/.bak-20261202b/SKILL-Trae.md` | `docs/archive/2026-12-19/ai-consensus/.bak-20261202b/SKILL-Trae.md` | 58657 | `0705fad611d100ae9758bf237a6dd2d48ebc40d3df3b3cb2494407fb57e1a182` |
| `docs/ai-consensus/.bak-20261202b/SKILL-WorkBuddy.md` | `docs/archive/2026-12-19/ai-consensus/.bak-20261202b/SKILL-WorkBuddy.md` | 58672 | `4d273ec0a7785c3b52bc93a559c76a4f28be0f3cd8027330c80af1b6a2b76b47` |
| `docs/ai-consensus/.bak-20261202b/SKILL.md` | `docs/archive/2026-12-19/ai-consensus/.bak-20261202b/SKILL.md` | 58736 | `63011d8d990a82eca801b657fed0d211da5ecad3c72b7f0f4cb3ead8c738dd48` |
| `docs/ai-consensus/.bak-20261208/doubao/SKILL.md` | `docs/archive/2026-12-19/ai-consensus/.bak-20261208/doubao/SKILL.md` | 67467 | `9347a2464b02b76add012c70afc8069becb87745fd358aea276baf74e82fb6bc` |
| `docs/ai-consensus/.bak-20261208/SKILL-Trae.md` | `docs/archive/2026-12-19/ai-consensus/.bak-20261208/SKILL-Trae.md` | 60266 | `429d760b307aafc1209b50494e00d2961fdeda805aab6aef3d6ef2637794e26e` |
| `docs/ai-consensus/.bak-20261208/SKILL-Trae.md.stale` | `docs/archive/2026-12-19/ai-consensus/.bak-20261208/SKILL-Trae.md.stale` | 60266 | `429d760b307aafc1209b50494e00d2961fdeda805aab6aef3d6ef2637794e26e` |
| `docs/ai-consensus/.bak-20261208/SKILL-WorkBuddy.md` | `docs/archive/2026-12-19/ai-consensus/.bak-20261208/SKILL-WorkBuddy.md` | 60281 | `957c357a0a99b6c055d92d9128f78729c4fced2cf4aa82f5d674948903971f6c` |
| `docs/class-diagram.mermaid` | `docs/archive/2026-12-19/class-diagram.mermaid` | 8925 | `3269c5cae177796611346d8a7bf510f4933aff821ff18346bcf7071f33826aca` |
| `docs/code-review/AI-REVIEW-PART-01.md` | `docs/archive/2026-12-19/code-review/AI-REVIEW-PART-01.md` | 3819866 | `47a4f27c322833c91190090697fe4ac17b5e95d8b8e2b1a16eab38177ba48b3c` |
| `docs/code-review/AI-REVIEW-PART-02.md` | `docs/archive/2026-12-19/code-review/AI-REVIEW-PART-02.md` | 3369478 | `5afc268f032456ca457c3c778b8804ef168a145df1fbcc15168bf10be3516873` |
| `docs/code-review/AI-REVIEW-PART-03.md` | `docs/archive/2026-12-19/code-review/AI-REVIEW-PART-03.md` | 3863042 | `8592bf4979e718b48251994e867d2bd7826a0c731d005f80aab9c5d49ec79a74` |
| `docs/code-review/AI-REVIEW-PART-04.md` | `docs/archive/2026-12-19/code-review/AI-REVIEW-PART-04.md` | 1994354 | `74f072fa2d63ca11bf76eb7e1849f8b9c80b27336525e44e88a22e5f32c43176` |
| `docs/code-review/code-docs-1.md` | `docs/archive/2026-12-19/code-review/code-docs-1.md` | 1057379 | `afa45824d84ee5c9e79cb7bb2b25f3647432797e8634f5c5d1150fa1287afdea` |
| `docs/code-review/code-docs-2.md` | `docs/archive/2026-12-19/code-review/code-docs-2.md` | 916784 | `0acd7028d35ced26dbd89e1ca5d376078a1e9039c0ac19a9baf2da546033b9d9` |
| `docs/code-review/code-docs-3.md` | `docs/archive/2026-12-19/code-review/code-docs-3.md` | 747773 | `c36000fda02ba930913f0aa82ffc176b64e26feb331227402bdfe2dc38e9e39c` |
| `docs/code-review/code-docs-4.md` | `docs/archive/2026-12-19/code-review/code-docs-4.md` | 372458 | `6d71a1f46fa2d819444822fa4b86124005cb809317977b650876efb13f2f664d` |
| `docs/code-review/code-entry-1.md` | `docs/archive/2026-12-19/code-review/code-entry-1.md` | 729095 | `5c12de5b82153d7f3de4450bfc3087cdd872f6151e2284a2d1d88a60ffd8929f` |
| `docs/code-review/code-lib-1.md` | `docs/archive/2026-12-19/code-review/code-lib-1.md` | 943748 | `1d04ab29836d9ca1451eccbb553cca913b497bc56ebb84f38bfcc239396b6ba2` |
| `docs/code-review/code-lib-2.md` | `docs/archive/2026-12-19/code-review/code-lib-2.md` | 915035 | `9a279fed8837bebe5ed6c408babfcc1cf6d5b972c4a38588fd8f7cf9b9fab8b5` |
| `docs/code-review/code-lib-3.md` | `docs/archive/2026-12-19/code-review/code-lib-3.md` | 1092926 | `2082529678b54b4fedd4f4bec5f4697542ce903f3239791ef46fab8c50315030` |
| `docs/code-review/code-lib-4.md` | `docs/archive/2026-12-19/code-review/code-lib-4.md` | 498622 | `2c5675e8fa8597ac818b37741e5365efad00fb9e02e0f1fdffe4ff8aadf43125` |
| `docs/code-review/code-misc-1.md` | `docs/archive/2026-12-19/code-review/code-misc-1.md` | 429894 | `9b25ec1aafa2ecf229856e6a74a73f39f3da1df595aa8725f640b49cc3ec9e62` |
| `docs/code-review/code-public-1.md` | `docs/archive/2026-12-19/code-review/code-public-1.md` | 1032027 | `b0881e5f138ff316bdc7a2764f0a6695221bd766d11818e01700d64d8876ad64` |
| `docs/code-review/code-public-2.md` | `docs/archive/2026-12-19/code-review/code-public-2.md` | 2376351 | `884aea97da18335e09e2e0b220420470ffc8ac682d4505f2db47688cc898f214` |
| `docs/code-review/code-scripts-1.md` | `docs/archive/2026-12-19/code-review/code-scripts-1.md` | 1160766 | `19f26b172cc6f3ac8a56e8939a9d2e826f5370cd1e124972930b9d0b8b55e247` |
| `docs/code-review/code-scripts-2.md` | `docs/archive/2026-12-19/code-review/code-scripts-2.md` | 772878 | `6e7f40ef0bee405c1a44ae5fb673f23699e369c83baaa43ff5f4212a16316918` |
| `docs/code-review/README.md` | `docs/archive/2026-12-19/code-review/README.md` | 20695 | `9d0200a7317a5e65a57641e9f4df4a4b74f7fba151bbf66b7745f19b5cd3aeee` |
| `docs/reports/accuracy-pending-list-preview-20261023.html` | `docs/archive/2026-12-19/reports/accuracy-pending-list-preview-20261023.html` | 2153 | `1c5aa9b7df6c853f62cc7d188451f14bc6fe30c997f02a33b45dd5fe94862d8f` |
| `docs/reports/baseline-20261201.md` | `docs/archive/2026-12-19/reports/baseline-20261201.md` | 20523 | `e3b3aa4d5ff77dd455465b35e31a623e94e8fa5322ceba009bcd76069e4ec31d` |
| `docs/reports/buyback-to-event-preview-20261023.html` | `docs/archive/2026-12-19/reports/buyback-to-event-preview-20261023.html` | 4168 | `e8aa337b0428d6ae43b123cb75ac6d9e6d3dc10b1979d4ac7091eefeedae6953` |
| `docs/reports/data-consistency-fix-preview-20261023.html` | `docs/archive/2026-12-19/reports/data-consistency-fix-preview-20261023.html` | 309784 | `bef618dbede5ff23a4de1d3f8c9ef4bd908c64a0908fdfb559822f723116b906` |
| `docs/reports/data-date-lag-fix-preview-20261023.html` | `docs/archive/2026-12-19/reports/data-date-lag-fix-preview-20261023.html` | 309941 | `1ed6261e9b9415e0b38834b8a28cfde42a3cddc61b24ea31b4a7afa5ed58f4da` |
| `docs/reports/date-labeling-fix-preview-20261023.html` | `docs/archive/2026-12-19/reports/date-labeling-fix-preview-20261023.html` | 292732 | `c146f60c68c8acc821ede760237982edd4813fdab7485d42d438208ce9a29ee6` |
| `docs/reports/earnings-period-fix-preview-20261023.html` | `docs/archive/2026-12-19/reports/earnings-period-fix-preview-20261023.html` | 4365 | `7ba8db2d15865a594efdc41872c34027b6aa20ccfe7b0fe316605f105a184644` |
| `docs/reports/etf-card-layout-fixed-20261023.html` | `docs/archive/2026-12-19/reports/etf-card-layout-fixed-20261023.html` | 309301 | `3ef1f5762ca68cf46239cfa64bbf8209375e2288426e455208732b687eb5da5a` |
| `docs/reports/etf-flow-tab-preview.html` | `docs/archive/2026-12-19/reports/etf-flow-tab-preview.html` | 300085 | `83c04dcdd7ba07acab5ea5f576b33473eb57de12c565c672052013ca8d775f0f` |
| `docs/reports/etf-pcf-csi300-20261022.html` | `docs/archive/2026-12-19/reports/etf-pcf-csi300-20261022.html` | 153995 | `356f3622040b6484eb52ccafb1d82fc2656cda802823dbd9efb9c9e2ec55a189` |
| `docs/reports/volume-gap-label-fix-20261023.html` | `docs/archive/2026-12-19/reports/volume-gap-label-fix-20261023.html` | 3206 | `e50dbcccdfc6e44445d819cd153725200c961f483ba8114929f693a9e666ed0a` |
| `docs/reports/volume-low-huge-not-down-fix-20261023.html` | `docs/archive/2026-12-19/reports/volume-low-huge-not-down-fix-20261023.html` | 5249 | `a27a77896dd59ec1fa7699cec1d7c34d043aa7992dc52ff4c0ec3a1bf1e685ff` |
| `docs/reports/volume-price-dual-market-preview-20261023.html` | `docs/archive/2026-12-19/reports/volume-price-dual-market-preview-20261023.html` | 284721 | `b3a2c44da5d215014128e0ed20ba4d481fa00b4350f0416a94d1860420596fa2` |
| `docs/reports/volume-price-window-preview-20261023.html` | `docs/archive/2026-12-19/reports/volume-price-window-preview-20261023.html` | 292875 | `0a1b6b17fc27257c9f7b5b548391e7a5da32e4c684608fd6d2dd7f7e08c359c0` |
| `docs/reports/volume-ten-rules-preview-20261023.html` | `docs/archive/2026-12-19/reports/volume-ten-rules-preview-20261023.html` | 6056 | `a6c81126cc915f3befdb8a0fa4b43113a587e7a162f79367e0164f14f96ca7b4` |
| `docs/sequence-diagram.mermaid` | `docs/archive/2026-12-19/sequence-diagram.mermaid` | 2831 | `717f61a36204c5a846c3764d9ca2b428f824988ba77e90fe5ef94a3def7238c5` |
| `docs/system_design.md` | `docs/archive/2026-12-19/system_design.md` | 52054 | `5420dec9aa0b9051eef356a637c8d4b92aab262fe75a80aa5cd5be182a065178` |
| `docs/test-inventory.md` | `docs/archive/2026-12-19/test-inventory.md` | 13114 | `3858b8e0712a8796d25193efa9fc949bcb333179a3b18825d32da327cf8ed2ef` |
| `docs/test-report.md` | `docs/archive/2026-12-19/test-report.md` | 12304 | `dd1c58279f63b4090cad3ecf1d69355ecc22071091e2168a1b25440bdf04fe18` |

## 备注

- 拍板披露：docs 只归档不减量（不物理删除）；fallback 存量只做只读审计、不删任何代码（报告见 `docs/governance-fallback-audit-20261219.md`）。
- `docs/test-report.md` 已归档，现行测试报告由 `scripts/run_all_tests.js` 写到 `tmp/test-report.md`。
- 本 README 由第 102 条施工方豆包在 2026-12-19 写入；若需恢复，见上方恢复方式与 `tmp/r102-before/`。
