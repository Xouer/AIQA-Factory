---
name: run
description: 依据已授权计划在隔离环境执行预检、演示运行、回归编排与证据封存，并按退出码处置异常。
---

# Run Skill（对应角色：测试工程师 AI）

参考角色定义：[roles/qa-engineer.md](../../roles/qa-engineer.md)；架构契约：[docs/architecture.md](../../docs/architecture.md)；用例规范：[docs/test-authoring-guide.md](../../docs/test-authoring-guide.md)。

## 1. 前置检查与隔离准备

在 PowerShell 5.1 启用 UTF-8 输出，并**逐行执行**（不用 `&&`）：

```powershell
chcp 65001
[Console]::OutputEncoding = [Text.Encoding]::UTF8
npm run doctor
npm run db:audit
```

- 核对计划与授权范围：不接受正式验收请求、真实数据或外部数据库环境变量（`PG*`、`DATABASE_URL`、`DB_URL`）。
- 需并行开发或隔离修改时，先用安全 Worktree 隔离（默认根目录 `<repo-root>/.local/worktrees/`，不触发 `demo:clean` 误删）：
  ```powershell
  npm run worktree -- create <name>
  npm run worktree -- status <name>
  ```
- 如接入自定义种子，执行 `npm run db:admin -- list-seeds` 与 `npm run db:admin -- verify-seed <seedId>` 确认最小权限与 `42501` 探针合规。
- 若 `doctor` 提示依赖不全，先执行 `npm ci --registry=https://registry.npmjs.org --no-audit --no-fund`；若 `db:audit` 发现遗留 `active_or_orphan_live` / `orphan_stopped`，核实归属后再按建议命令定向停止与清理，**禁止全局杀进程**。

## 2. 执行流程

### 阶段 A：首次复现与取证（使用全新 `<delivery>`）
```powershell
npm run demo:broken -- <delivery> [delayMs]
$LASTEXITCODE
```
- 记录真实退出码、`runId`、`native/report.json`、两张截图（`saved`、`reopened`）、`initial/post/toast/query/page/db.json`、`manifest.json` 与 `lifecycle.json`。
- 立即交 [triage](../triage/SKILL.md) 执行确定性分类（`npm run triage -- artifacts/<delivery>/<runId>`），确认命中 `BUSINESS_PERSISTENCE_DEFECT` 后才允许生成缺陷单交编码 Agent。

### 阶段 B：收到修复说明后的回归与闭环
**方式 1（推荐，编排流水线）**：当 `artifacts/<delivery>/` 下恰好存在 1 个已清理且分类为 `BUSINESS_PERSISTENCE_DEFECT` 的首败 A 时，运行：
```powershell
npm run regress -- <delivery>
$LASTEXITCODE
```
该命令以与 A 相同的 `delayMs` 依次执行：前置核验 A → `env.ts B` → `compare.ts` → `negative.ts`（23 项）→ `triage B` → `review-check.ts`（输出 `artifacts/<delivery>/review-<ts>.md`，人工栏留空）→ `history.ts`（刷新 `artifacts/history.{json,md}`）。

**方式 2（手动分步）**：
```powershell
npm run demo:fixed -- <delivery> [delayMs]
$LASTEXITCODE
npm run demo:report -- <delivery>
npm run demo:negative -- <delivery>
npm run history
```

### 阶段 C：受控清理
```powershell
npm run demo:clean
```
`demo:clean` 仅清理 `.local/run-<uuid>` 中带停止标记且无 `postmaster.pid` 的目录，不删除 `artifacts/` 与 `.local/worktrees/`。

## 3. 退出码 `0 / 1 / 2 / 3` 处置表

| 命令组 | `0` | `1` | `2` | `3` |
| --- | --- | --- | --- | --- |
| `demo:broken` (A) | 意外通过，**阻断并交 `triage` 核查**（未复现故障） | 预期候选，**必须**再经 `triage` 核实为 `BUSINESS_PERSISTENCE_DEFECT`（非超时/环境/脚本错误）；若参数/授权前置校验抛错也会非零退出 `1` | —（原生 `NO_TESTS`/`2` 会被 `scripts/env.ts` 包装为 `3`） | 环境/清理失败、故障注入（`AIQA_FAULT`），或原生 `e2e` 返回非 `0`/`1`（含 `NO_TESTS`/`2`）：保留现场、查 `lifecycle.json` 与 `db:audit`，**不可交付** |
| `demo:fixed` (B) | 预期通过，继续 `compare` / `negative` / `review:check` | 失败：交 `triage` 判因（可能是回归未修好、超时或脚本问题），保留现场；参数/授权前置校验抛错也会退 `1` | —（原生 `NO_TESTS`/`2` 会被 `scripts/env.ts` 包装为 `3`） | 环境/清理失败、故障注入，或原生 `e2e` 返回非 `0`/`1`（含 `NO_TESTS`/`2`）：停下排查，不得重试覆盖 |
| `demo:report` | 对照通过（待独立审核） | — | **阻断**：缺证、零例、跳过、摘要漂移、延迟不符或超时，定位具体阻断项 | — |
| `demo:negative` | 23 项内存负例全部 `BLOCK` | 非预期，立即停审 | — | — |
| `doctor` | 全部通过（`--strict` 下无 `warn`） | 存在 `fail`（或 `--strict` 下 `warn`），按 `remediation` 修复后重检 | 参数错误 | — |
| `worktree` | 成功 | 安全策略拒绝（脏树、活跃 PG、受保护分支、路径越界） | 参数错误 | Git 命令失败 |
| `db:audit` / `db:admin` | 无孤儿/异常或种子校验通过 | 发现孤儿/异常目录或种子权限校验失败 | 参数错误或未知种子 | 外部 DB 变量违规或 IO 错误 |
| `regress` | 全流水线通过且 `READY_FOR_INDEPENDENT_REVIEW` | 回归业务失败或门禁阻断，查各步骤 JSON / `review-*.md` | 参数错误或前置 A 不满足（缺 A 或已有 `>= 2` 个 run） | 运行环境或清理基础设施失败 |

> 说明：`scripts/env.ts`（第 58、61、83 行）会将所有非 `0`/`1` 的原生 `e2e` 退出码（包括 `NO_TESTS` / `2`）判定为基础设施失败并包装为退出码 `3`；因此退出码 `2` 仅用于 `demo:report` 阻断或独立 CLI 的参数/前置条件错误。

## 4. 禁止项

- 禁止在未确认计划/正式授权的情况下执行正式验收或接入外部真实库。
- 禁止修改业务代码、弱化用例、改写/覆盖任何首次失败 `artifacts/<delivery>/<runId>/**` 或并发写同一 `<delivery>`。
- 禁止把任意非零退出码等同于“已复现业务缺陷”。
- 禁止担任自身产出交付的独立审核员或代填审核/签收栏。
- 禁止将 `AIQA_FAULT` 注入运行用于交付；演练后须立即 `Remove-Item Env:AIQA_FAULT`。
