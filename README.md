# AIQA-Factory

面向本地可复现、强证据约束、人机分工明确的 AI QA 工程脚手架。内置演示基线 `ORD-001/v1` 复现“前端提示保存成功且返回 HTTP 200，但订单状态仍是草稿”的假成功缺陷，并用**同一个未修改的原生 `e2e` 用例**在隔离 PostgreSQL + 无头 Chrome 环境中完成修复复验、23 项负例阻断、审核预检与交付索引闭环。

> **边界声明**：当前 `ORD-001/v1` 仅做本地合成演示，**正式入口禁用，未代签业务预期或验收结论**。自动测试退出码 `0` 与 AI 只读审核结果均不等于人工签收。预期基线见 [spec/acceptance.md](spec/acceptance.md)。

## 五阶段能力地图

完整模块契约与不变量见 [docs/architecture.md](docs/architecture.md)。

| 阶段 | 目标 | 核心资产 |
| --- | --- | --- |
| **Phase 1：基础建设** | 固化不可变 v0.1 基线、规范文档、架构契约与零构建类型/单测底座 | `spec/acceptance.md`、`examples/orders/*`、`e2e.config.ts`、`scripts/{env,database,chrome,evidence,compare,negative}.ts`、`tsconfig.json`、`tests/*.test.ts`、`roles/`、`docs/{architecture,dev-conventions,acceptance-spec}.md` |
| **Phase 2：测试执行能力** | 执行前环境自检、Git Worktree 安全隔离、种子注册与 `.local/run-*` 孤儿只读巡检、用例编写规范 | `scripts/doctor.ts`、`scripts/worktree.ts`、`scripts/db-admin.ts`、`docs/test-authoring-guide.md` |
| **Phase 3：证据与质量控制** | 9 类确定性失败分诊、自愈脚本 Diff 守卫、独立只读审核预检 | `scripts/triage.ts`、`scripts/heal-guard.ts`、`scripts/review-check.ts` |
| **Phase 4：交付闭环** | 缺陷交接单生成、修复后自动回归编排、全局历史只读索引、交接与人工验收规范 | `scripts/defect.ts`、`scripts/regress.ts`、`scripts/history.ts`、`templates/*`、`docs/{coding-agent-handoff,human-acceptance}.md` |
| **Phase 5：开源准备** | 脱敏扫描、新项目接入指南、Skills 说明、贡献与安全规范 | `scripts/sanitize-check.ts`、`README.md`、`CONTRIBUTING.md`、`SECURITY.md`、`skills/README.md`、`docs/onboarding-guide.md`、[LICENSE](LICENSE)（MIT） |

## 环境要求

- **操作系统**：Windows x64（普通用户权限），主实测环境为 Windows PowerShell 5.1。
  - `scripts/database.ts` 调用 `@embedded-postgres/windows-x64`（PostgreSQL 17.12）。
  - `scripts/chrome.ts` 调用系统标准安装路径 `C:/Program Files/Google/Chrome/Application/chrome.exe`（实测 Chrome 159 稳定版）。
  - 非 Windows 平台在 `doctor` 预检中会输出平台限制 `warn`，不会静默假绿。
- **运行时**：Node.js `>= 24.12`（实测 `24.22.1`），npm `9.8.1`，`"type": "module"` 原生直接执行可擦除 TypeScript，**零新增构建步骤、零新增 npm 依赖**。
- **安装路径**：使用短路径、可写本地目录（`<repo-root>`），保留 LF 换行（`.gitattributes` 已配置 `* text=auto eol=lf`）。
- **网络与外部依赖**：仅首次 `npm ci` 需访问公共 npm 源；运行演示无需 Docker、外部数据库、模型账号或密钥。不要加载业务 `.env` 或继承 `PG*` / `DATABASE_URL` / `DB_URL`（见 `.env.example`）。

## 快速入门（无需 Agent 的手动复跑）

打开 PowerShell 5.1，切换到 `<repo-root>`，先启用 UTF-8 控制台编码避免中文乱码，然后**逐行执行**（PowerShell 5.1 不支持 `&&` 串行语法，也不要跳过退出码核对）：

```powershell
chcp 65001
[Console]::OutputEncoding = [Text.Encoding]::UTF8
npm ci --registry=https://registry.npmjs.org --no-audit --no-fund
npm run doctor
npm run demo:broken -- sample
$LASTEXITCODE
npm run triage -- artifacts/sample/<runId-A>
npm run demo:fixed -- sample
$LASTEXITCODE
npm run demo:report -- sample
npm run demo:negative -- sample
npm run review:check -- sample
npm run history
npm run demo:clean
```

> 说明：
> - 上述命令中的 `doctor`、`triage`、`review:check`、`history` 等 Phase 2–5 新增脚本按 [docs/architecture.md](docs/architecture.md) §6 契约接入 `package.json`（仅在 v0.1 基线 5 个脚本之外增量追加）。
> - 若首次复现 `A` 后希望直接由回归编排器驱动 `B → compare → negative → triage B → review:check → history`，可用 `npm run regress -- sample` 替代手动分步执行 `demo:fixed` 之后的链路。

### 关键预期与核对方式

1. **`demo:broken -- sample` 退出码须为 `1`**：先确认原生报告出现 `ASSERTION_FAILED: expected ... ORD-001 persistence`，且页面、本次 GET、独立只读 PostgreSQL（`evidence`、`readonly = 'on'`）三方均为 `DRAFT`（预期均为 `SUBMITTED`）。非 `1` 或非此断言，**停止业务判断**。
2. **`demo:fixed -- sample` 退出码须为 `0`**：同一原生用例一例一次通过，三方均为 `SUBMITTED`。两轮均初始 `QA-001 / DRAFT`、UI 提交提示“保存成功” / HTTP 200、UI 重开并在 5000ms 总预算内等待本次 GET 完整响应、加载结束和同单匹配。`examples/orders/app.ts` 同一事务 A 回滚、B 提交，测试脚本不接收业务开关。
3. **离线对照报告**：双击终端打印的 `artifacts/sample/compare-*.html`（无需联网），核对各项状态、两轮截图（`saved`、`reopened`）、原生 `native/report.json` 与接口/库 JSON。分发时保持整个 `artifacts/<delivery>/` 目录结构。
4. **证据配对与防伪边界**：`manifest.json` 记录版本、源码/锁文件与证据 SHA256、时间戳、退出码及相对路径；每次运行生成新 UUID，绝不覆盖首败。省略 `sample` 默认 `local`；**每对 A/B 使用新名称**（匹配 `/^[a-z][a-z0-9_-]{0,30}$/`）。一个 delivery 仅允许一对同延迟的 `live` 运行，B 启动时绑定已完成的 A 清单与清理回执摘要；多轮混用、回填、等待缺失或乱序、异常清理都会阻断。不同目录可并发，不要并发写入同一 delivery。
5. **负例与阻断**：`demo:negative` 只改内存副本，23 项 `BLOCK` 后退出 `0`。`demo:report` 在缺证、零例、跳过、脚本摘要变化、版本不一致或超时时退出 `2`。SHA256 并非防篡改签名，审核须对照独立源码快照。

### 延迟与超时验证

```powershell
npm run demo:broken -- lag 1200
npm run demo:fixed -- lag 1200
npm run demo:report -- lag
npm run demo:fixed -- slow 7000
npm run demo:report -- slow
```

最后两条预期退出码分别为 `1`（超时，保留已完成部分与 `timeout.json`）与 `2`（阻断），**不可判定为业务缺陷**。

## 全套脚本速查表

完整参数、JSON 输出 Schema 与模块边界见 [docs/architecture.md](docs/architecture.md) §5–§6。传参时在 PowerShell 中使用 `--` 分隔符。

| npm script | 底层命令 | 阶段 | 核心用途 | 常见退出码 |
| --- | --- | --- | --- | --- |
| `demo:broken` | `node scripts/env.ts A` | v0.1 | 执行故障版 A：`<delivery> [delayMs]` | `1`（预期复现）/ `3`（环境或清理失败） |
| `demo:fixed` | `node scripts/env.ts B` | v0.1 | 执行修复版 B：`<delivery> [delayMs]` | `0`（预期通过）/ `3`（环境或清理失败） |
| `demo:report` | `node scripts/compare.ts` | v0.1 | 生成离线 `artifacts/<delivery>/compare-*.html` | `0`（待独立审核）/ `2`（阻断） |
| `demo:negative` | `node scripts/negative.ts` | v0.1 | 内存中执行 23 项防退化负例阻断验证 | `0`（23 项全部 `BLOCK`） |
| `demo:clean` | `node scripts/env.ts clean` | v0.1 | 清理带停止标记且无 PID 的 `.local/run-*` 临时目录 | `0` |
| `doctor` | `node scripts/doctor.ts` | Phase 2 | 环境自检：`[--json] [--strict]` | `0` / `1` / `2` |
| `worktree` | `node scripts/worktree.ts` | Phase 2 | 安全隔离 Worktree（根 `.local/worktrees/`）：`list \| create \| status \| remove` | `0` / `1` / `2` / `3` |
| `db:admin` | `node scripts/db-admin.ts` | Phase 2 | 种子注册与巡检入口：`list-seeds \| verify-seed \| audit` | `0` / `1` / `2` / `3` |
| `db:audit` | `node scripts/db-admin.ts audit` | Phase 2 | 只读巡检 `.local/run-*` 孤儿与进程状态 | `0` / `1` / `2` / `3` |
| `triage` | `node scripts/triage.ts` | Phase 3 | 单轮 9 类确定性分诊：`<runDir> [--json] [--expect <CATEGORY>]` | `0` / `1` / `2` |
| `heal:check` | `node scripts/heal-guard.ts` | Phase 3 | 自愈 Diff 守卫：`<baselineFile> <candidateFile> [--json] [--diff]` | `0` / `1` / `2` |
| `review:check` | `node scripts/review-check.ts` | Phase 3 | 独立只读审核预检：`<delivery> [--json] [--candidate <e2eFile>] [--skip-negative] [--out <filePath>]` | `0` / `1` / `2` |
| `defect` | `node scripts/defect.ts` | Phase 4 | 生成编码交接单（仅 `BUSINESS_PERSISTENCE_DEFECT`）：`<runDir> [--out <filePath>] [--json]` | `0` / `1` / `2` |
| `regress` | `node scripts/regress.ts` | Phase 4 | 修复后回归编排：`<delivery> [--json] [--no-history]` | `0` / `1` / `2` / `3` |
| `history` | `node scripts/history.ts` | Phase 4 | 生成全局只读索引 `artifacts/history.{json,md}`：`[--artifacts-dir] [--json] [--stdout-only]` | `0` / `2` / `3` |
| `sanitize:check` | `node scripts/sanitize-check.ts` | Phase 5 | 仓库敏感信息脱敏扫描：`[--json] [--strict]` | `0` / `1` / `2` |
| `test` | `node --test tests/*.test.ts` | Phase 1–5 | 运行全部 Node 内置单元测试 | `0` / 非 `0` |

## v0.1 原生能力与边界

- 上游 [e2e-inc/e2e](https://github.com/e2e-inc/e2e/tree/26eb3231f29b0015bdc1725f648b30086868677d) 的 `e2e@0.26.1` 与 `@e2e-dev/web@0.17.2` 指向同一提交；精确版本与完整性见 `package-lock.json`，未修改上游代码。
- `scripts/env.ts` 仅准备隔离环境、调用本地 `e2e run --output ... --no-cache` 并归档；`examples/orders/ORD-001.e2e.ts` 为唯一基线用例。使用原生 `web.connect` CDP 连接临时无头 Chrome，并设置 `E2E_TELEMETRY_DISABLED=1`，无需额外下载 Playwright 浏览器。
- 数据库以独立回环随机端口启动，每次新数据目录与临时 SCRAM 密码：`seed` 建库造数，`app` 仅读写状态（`DELETE` 拒 `42501`），`evidence` 默认只读且无写权限（每次启用前实测 `UPDATE` 拒 `42501`）。
- 原生探针结论：回环页点击触发 GET 后，`browser.waitForResponse` 与 `json()` 可读取完整响应，`app.screenshot` 保存 PNG；成功退出 `0`，断言失败得 `ASSERTION_FAILED / 1` 并产出额外失败图与 `trace.md`；空选择曾返回 `NO_TESTS / 2` 且无报告，故不可凭退出码判断通过。原生报告不替代业务字段、只读数据库行与跨轮索引，因此只额外采集白名单 JSON 与离线对照，未另写测试 runner。
- `lifecycle.json` 记录环境、清理、退出码与清单摘要；启动前即登记停库动作，校验自有数据目录、端口、随机集群名与 PID 后才停止，归属不明时保留现场。强杀或断电无法保证生成回执。

## 故障排查

- **依赖缺失 / 版本不符 / 浏览器不可用**：先运行 `npm run doctor -- --json` 定位具体检查项；依赖不全时重新执行 `npm ci --registry=https://registry.npmjs.org --no-audit --no-fund`。
- **外部数据库环境变量报错**：移除当前会话中的 `PG*`、`DATABASE_URL`、`DB_URL` 变量，严禁把外部数据库连接参数传入演示脚本。
- **中文输出乱码**：确认当前 PowerShell 已执行 `chcp 65001` 与 `[Console]::OutputEncoding = [Text.Encoding]::UTF8`。
- **端口冲突或运行中断**：先查 `native/report.json`、`lifecycle.json` 与控制台输出；重跑请使用**全新的 `delivery` 名称**，不要覆盖或混用首败目录。
- **强制中断遗留 `.local/run-<uuid>`**：先运行 `npm run db:audit`（只读巡检，不杀进程不删目录）。核实归属后，仅针对该目录执行：
  ```powershell
  node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe -D .local/run-<uuid>/data -m fast -w stop
  ```
  确认无进程占用后再手工移除该临时目录，**切勿全局杀 `postgres` 进程或删除 `artifacts/`**。`demo:clean` 仅处理带停止标记且无 `postmaster.pid` 的 `.local/run-*`，不会触碰 `.local/worktrees/` 与 `artifacts/`。
- **异常路径演练（仅限本地诊断，严禁交付）**：在独立 PowerShell 中设 `$env:AIQA_FAULT='start'` 后跑 `demo:broken -- failstart`，或设 `$env:AIQA_FAULT='cleanup'` 后跑 `demo:fixed -- failclean`，均预期退出 `3`；完成后立即执行 `Remove-Item Env:AIQA_FAULT` 与 `npm run demo:clean`。

## 文档导航

| 主题 | 文档 |
| --- | --- |
| 架构与模块契约 | [docs/architecture.md](docs/architecture.md) |
| 开发规范（Phase 1） | [docs/dev-conventions.md](docs/dev-conventions.md) |
| 通用验收规范（Phase 1） | [docs/acceptance-spec.md](docs/acceptance-spec.md) |
| 用例编写规范（Phase 2） | [docs/test-authoring-guide.md](docs/test-authoring-guide.md) |
| 新项目接入指南（Phase 5） | [docs/onboarding-guide.md](docs/onboarding-guide.md) |
| 编码 Agent 交接规范（Phase 4） | [docs/coding-agent-handoff.md](docs/coding-agent-handoff.md) |
| 人工验收机制（Phase 4） | [docs/human-acceptance.md](docs/human-acceptance.md) |
| 角色职责与权限矩阵 | [roles/README.md](roles/README.md)（[qa-lead](roles/qa-lead.md) / [qa-engineer](roles/qa-engineer.md) / [reviewer](roles/reviewer.md)） |
| 宿主 Skills 总览 | [skills/README.md](skills/README.md) |
| 交付模板与示例 | [plan](templates/plan.md) / [defect](templates/defect.md) / [review](templates/review.md) / [acceptance-signoff](templates/acceptance-signoff.md) / [defect-example](templates/defect-example.md) / [review-example](templates/review-example.md) |
| 贡献规范与安全说明 | [CONTRIBUTING.md](CONTRIBUTING.md) / [SECURITY.md](SECURITY.md) |

## 许可证

本仓库经仓库所有者确认采用 **MIT** 许可证，完整条款见根目录 [LICENSE](LICENSE)（`Copyright (c) 2026 Xouer`）。
