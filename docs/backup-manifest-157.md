# 第 157 条备份清单（设计冻结 vs 运行态/可重建）

依据：02-提案 v5 §3.9.5 N-S6。G4 r5 manifest 不包含下列任何 157 新增/运行态文件；本轮不生成 G4 新标签、不改 `exam/g4-manifest.json` / `config/g4-trust.json`。

## 一、设计冻结文件（版本管理，需随代码备份）

- `lib/examRunner*.js`（`examRunnerAuth.js`、`examRunnerJournal.js`、`examRunnerMetrics.js`、`examRunnerPlan.js`、`examRunnerRoutes.js`、`examRunnerState.js`、`examV17Ops.js`、`examV17IngestBridge.js`、`examPlatforms.js`、`examPaperSpecV17.js`、`examPaperRenderV17.js`、`examLocalMaterials.js`、`graderBridge.js`、`transport/*`）
- `config/exam-runner.json`
- `scripts/exam_runner*.js`
- `scripts/test_157_*.js`
- `server.js` 中非 G4 mount/定时器接线 diff（施工时单独留证，需 3005 重启授权后生效）
- `progress.md`、`outbox/evidence/**`、`09-接力包.md`、`STATUS.md`、`test-gate.json`

## 二、运行态/可重建文件（普通备份纳入，不提交设计冻结、不入 G4）

- `exam/run/**`（plans、papers 生成副本、attempts journal、leases、grader outbox/inbox、preflight）
- `exam/ledger/runner-events.jsonl`
- `exam/ledger/runner-metrics.jsonl`
- `exam/ledger/runner-billing.jsonl`
- `exam/ledger/v17-ops-state/**`
- `exam/ledger/v17-ops-idempotency/**`
- `exam/ledger/v17-preopen/**`
- `exam/ledger/v17-modules-projection.json`
- `exam/ledger/v17-paper-meta/**`（3005 服务端权威建卷元数据，含 inputSnapshots/validUntil，需备份的运行账）
- `exam/run/papers/**`（卷面渲染副本，可由 PaperStore/spec 重建）
- `data/feed/exam/**`（runner 生成的 feed 运行产物，属业务数据但需与设计冻结区分备份）

## 三、清理与保留

- 临时文件（`.tmp-*`、超过 24h 的 fileBridge 临时件）可清理；
- 审计/计费记录、v17-paper-meta 必需行不得随清理删除；
- `exam/limits.json` 的 `status=design_baseline_not_measured` 在首轮真实样本并获用户确认前保持不变。
