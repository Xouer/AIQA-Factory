# AIQA-Factory 技术架构与模块契约

> 定位：面向本地可复现、强证据约束、人机分工明确的 AI QA 工程脚手架。
> 架构原则：**v0.1 基线零破坏、零新增 npm 依赖、Node >= 24.12 原生执行可擦除 TypeScript（ESM）、脚本职责单一、严格读写分离与人工签收边界。**

---

## 1. 整体架构与数据流

```mermaid
flowchart TD
  subgraph P1["Phase 1: 不可变 v0.1 基线与规则"]
    SPEC["spec/acceptance.md (SHA256 锁定)"]
    CASE["examples/orders/ORD-001.e2e.ts (baseline 锁定)"]
    APP["examples/orders/app.ts"]
    CFG["e2e.config.ts + package-lock.json"]
    CORE["scripts/{env,database,chrome,evidence,compare,negative}.ts"]
  end

  subgraph P2["Phase 2: 执行与隔离能力"]
    DOC["scripts/doctor.ts (环境预检)"]
    WT["scripts/worktree.ts (Worktree 隔离)"]
    DBA["scripts/db-admin.ts (种子注册 + .local 巡检)"]
  end

  subgraph ART["不可变证据与衍生索引"]
    RUNA["artifacts/<delivery>/<runA>/ (manifest + lifecycle + native + JSON)"]
    RUNB["artifacts/<delivery>/<runB>/ (绑定 A 摘要)"]
    CMP["artifacts/<delivery>/compare-*.html"]
    DEF["artifacts/<delivery>/defect-<runA>.md"]
    REV["artifacts/<delivery>/review-*.md"]
    HIST["artifacts/history.json & history.md"]
  end

  subgraph P3["Phase 3: 证据分析与质量守卫"]
    TRI["scripts/triage.ts (确定性分类器)"]
    HG["scripts/heal-guard.ts (自愈 Diff 守卫)"]
    RC["scripts/review-check.ts (独立只读审核预检)"]
  end

  subgraph P4["Phase 4: 交付闭环"]
    DF["scripts/defect.ts (缺陷交接生成)"]
    REG["scripts/regress.ts (修复后回归编排)"]
    HI["scripts/history.ts (历史只读索引)"]
  end

  subgraph P5["Phase 5: 开源准备"]
    SAN["scripts/sanitize-check.ts (脱敏扫描)"]
    OSS["开源文档 & LICENSE (MIT)"]
  end

  DOC --> CORE
  WT --> CORE
  DBA -.复用 isolated & 42501 模型.-> CORE
  SPEC --> CORE
  CASE --> CORE
  APP --> CORE
  CFG --> CORE

  CORE --> RUNA
  CORE --> RUNB
  CORE --> CMP

  RUNA --> TRI
  RUNB --> TRI
  CASE --> HG
  TRI --> DF --> DEF
  RUNA --> RC
  RUNB --> RC
  TRI --> RC
  HG -.可选候选脚本.-> RC
  CORE -.negative.ts 23 项负例.-> RC
  RC --> REV

  RUNA --> REG
  REG --> CORE
  REG --> TRI
  REG --> RC
  REG --> HI

  RUNA --> HI
  RUNB --> HI
  HI --> HIST
```

### 核心数据流与隔离边界

1. **运行与归档流（不可变原件）**：
   - `scripts/env.ts` 在 `.local/run-<uuid>/` 启动隔离 PostgreSQL 17.12 与无头 Chrome，运行 `e2e run --no-cache`，产物写入 `artifacts/<delivery>/<runId>/`，先归档 `manifest.json` 再停止资源与清理 `.local/run-<uuid>/`，最终写出 `lifecycle.json`。
   - **硬不变量**：任何新增脚本严禁写入、修改或删除已存在的 `artifacts/<delivery>/<runId>/**` 文件。
2. **分析与缺陷交接流**：
   - `triage.ts` 只读解析 `artifacts/<delivery>/<runId>`，按确定性优先级输出 9 类分类之一。
   - `defect.ts` 仅在分类为 `BUSINESS_PERSISTENCE_DEFECT` 时生成 `artifacts/<delivery>/defect-<runId>.md`（`wx` 独占写入，不覆盖已有文件）；其他分类一律拒绝。
3. **回归与独立审核流**：
   - `regress.ts` 校验 `artifacts/<delivery>/` 下恰好存在 1 个已完成且分类为 `BUSINESS_PERSISTENCE_DEFECT` 的首次失败 `A`，以相同 `delayMs` 调用 `scripts/env.ts B <delivery> <delayMs>`，依次串联 `compare.ts` → `negative.ts` → `triage.ts` → `review-check.ts` → `history.ts`。
   - `review-check.ts` 只读校验 A/B 配对、原生步骤、23 项负例与可选 `heal-guard.ts` 结果，输出审核报告，**严格保留人工审核员、正式预期确认人与签收/退回字段为空白（`________` / `null`）**。
4. **全局索引流**：
   - `history.ts` 只读扫描 `artifacts/<delivery>/<runId>` 与同级衍生报告，生成顶层 `artifacts/history.json` 与 `artifacts/history.md`。

---

## 2. 不可变基线不变量（v0.1 100% 兼容）

### 2.1 严禁修改的基线文件与锁定常量

以下 9 个文件被 `scripts/evidence.ts` 的 `sources()` 实时计算 SHA256 并写入 `manifest.json`，其中 2 个同时被常量锁定，**任何阶段均严禁修改**：

| 文件路径 | 锁定机制 | 说明 |
|---|---|---|
| `examples/orders/ORD-001.e2e.ts` | `evidence.ts` 常量 `baseline` (`c2eb7d54945cd6da1718f22462ab2bd0774cf43d760f9db0adbcd7a2861ad5ff`) + `sources().caseHash` | 唯一基准 E2E 用例 |
| `spec/acceptance.md` | `evidence.ts` 常量 `acceptance` (`8c9bc2d0329e21ae75e6ef9fc0cefd95d6bf949dbdd32f18f8e2fbf5ea2bf914`) + `sources().specHash` | 验收版本（未正式确认，正式执行禁用） |
| `examples/orders/app.ts` | `sources().appHash` | 演示应用（A 回滚 / B 提交） |
| `e2e.config.ts` | `sources().configHash` | `e2e` 配置（workers=1, retries=0, 5000ms） |
| `package-lock.json` | `sources().lockHash` | 精确依赖锁文件（零新增 npm 依赖） |
| `scripts/database.ts` | `sources().seedHash` | 嵌入式 PG 启动、`isolated()`、`42501` 越权校验 |
| `scripts/env.ts` | `sources().envHash` | A/B 执行、生命周期封存与清理 |
| `scripts/chrome.ts` | `sources().browserHash` | 隔离无头 Chrome CDP 启动 |
| `scripts/evidence.ts` | `sources().evidenceHash` | `archive`/`inspect`/`validate`/`verifyPair` |

同时保持 `scripts/compare.ts` 与 `scripts/negative.ts` 的现有 CLI 行为和退出码完全不变。

> 注：`package.json` 不在 `sources()` 哈希集合内；仅允许向 `package.json` 的 `"scripts"` 字段增量追加新命令，严禁改动 `"dependencies"` 或执行 `npm install` 修改 `package-lock.json`。

### 2.2 技术栈、TypeScript 与平台边界

- **运行时**：Node `>= 24.12`（实测 `v24.22.1`），`"type": "module"`，原生直接运行 `.ts`。
- **零新增 npm 依赖**：现有依赖固定为 `e2e@0.26.1`、`@e2e-dev/web@0.17.2`、`pg@8.23.1`、`@embedded-postgres/windows-x64@17.12.0-beta.19`；不新增 `dependencies` 或 `devDependencies`。
- **可擦除 TypeScript 规范（Node 24 强制）**：
  - 所有新增 `.ts` 必须严格使用可擦除语法（`interface`、`type`、`import type`、类型注解、`as`），**禁止使用 `enum`、`namespace`、构造函数参数属性（`constructor(public x)`）和装饰器**。
  - 所有相对导入必须保留 `.ts` 扩展名（如 `import { inspect } from './evidence.ts'`）。
  - 仓库未安装 `@types/node`，类型标注中避免依赖全局 `NodeJS.*` 命名空间（环境变量类型使用 `Record<string, string | undefined>`）。
  - 所有 CLI 脚本必须通过 `pathToFileURL(process.argv[1]).href === import.meta.url` 守卫主入口，同时导出纯函数供上层脚本复用与 `node:test` 单测调用。
- **平台边界**：
  - 当前以 **Windows x64 + PowerShell 5.1** 为主实测环境（`scripts/database.ts` 固定调用 `@embedded-postgres/windows-x64`，`scripts/chrome.ts` 固定调用 `C:/Program Files/Google/Chrome/Application/chrome.exe`）。
  - 新增脚本统一使用 `node:path`、`node:fs`、`execFileSync`/`spawnSync`（避免 shell 注入与 bash 语法假设），在 `process.platform === 'win32'` 下兼容 `npm.cmd` / `.exe`，并在非 Windows 平台明确输出平台限制告警而非静默失败。
  - 文件行尾统一 LF（遵守 `.gitattributes`）。
- **命名与安全约束**：
  - `deliveryId` 正则：`/^[a-z][a-z0-9_-]{0,30}$/`
  - `runId` 正则：`/^[a-f0-9-]{36}$/`
  - `delayMs`：整数 `0..30000`
  - 禁止接受外部数据库环境变量（复用 `database.ts` 的 `isolated()` 检查 `PG*` / `DATABASE_URL` / `DB_URL`）。
  - **开源许可证边界**：开源许可证经仓库所有者确认采用 MIT（见根 `LICENSE`）。

---

## 3. 五阶段能力映射表

| 阶段 | 目标 | 现有基线资产 | 新增 / 配套交付 | 验收要点 |
|---|---|---|---|---|
| **Phase 1：基础建设** | 固化不可变基线、补齐架构契约与零构建类型/单测底座 | `e2e.config.ts`、`spec/acceptance.md`、`examples/orders/*`、`scripts/{env,database,chrome,evidence,compare,negative}.ts`、`roles/`、`skills/`、`templates/` | `docs/architecture.md`、`tsconfig.json`、`tests/*.test.ts`（`node:test` + `node:assert/strict`） | 基线 9 文件 SHA256 不变；`npm test` 零新增依赖全通过 |
| **Phase 2：测试执行能力** | 执行前环境自检、Worktree 安全隔离、PG 种子扩展接口与孤儿实例只读巡检 | `scripts/env.ts`、`scripts/database.ts`、`scripts/chrome.ts` | `scripts/doctor.ts`、`scripts/worktree.ts`、`scripts/db-admin.ts` | 预检支持 `--json`；worktree 拒绝脏树与受保护分支；`db-admin audit` 只读不杀进程 |
| **Phase 3：证据与质量控制** | 确定性失败分诊、自愈 diff 守卫、独立只读审核预检 | `scripts/evidence.ts`、`scripts/compare.ts`、`scripts/negative.ts`、`skills/{triage,review}/SKILL.md` | `scripts/triage.ts`、`scripts/heal-guard.ts`、`scripts/review-check.ts` | 9 类分诊精确；自愈守卫拦截弱化断言/放宽超时/绕过 UI/改 `AIQA_READ`；审核单人工字段保持空白 |
| **Phase 4：交付闭环** | 自动化缺陷交接单、修复后回归编排、跨交付历史索引 | `templates/defect.md`、`templates/review.md` | `scripts/defect.ts`、`scripts/regress.ts`、`scripts/history.ts` | 仅 `BUSINESS_PERSISTENCE_DEFECT` 可生缺陷单；回归不覆盖 A 且串联 23 项负例；`history` 绝不改动历史目录 |
| **Phase 5：开源准备** | 仓库敏感信息扫描与开源发布清点 | `.gitignore`、`.env.example`、`README.md` | `scripts/sanitize-check.ts`、开源文档清单、根目录 `LICENSE`（已确认采用 MIT 许可证） | 扫描识别密钥/绝对路径/私人邮箱/内部任务 ID（`templates/defect-example.md` 中的历史内部任务标识已脱敏） |

---

## 4. 目录结构与产物布局

```text
AIQA-Factory/
├── docs/
│   └── architecture.md              # 本文档：架构、不变量、模块契约与并行分工
├── examples/orders/                 # [不可变 v0.1] app.ts, ORD-001.e2e.ts
├── roles/                           # 角色边界定义
├── skills/{plan,run,triage,review}/ # 宿主 Agent 技能说明
├── spec/acceptance.md               # [不可变 v0.1] 冻结验收规格（待人确认）
├── templates/                       # 计划/缺陷/审核模板与试填示例
├── scripts/
│   ├── env.ts                       # [不可变 v0.1] 隔离执行与生命周期封存
│   ├── database.ts                  # [不可变 v0.1] 嵌入式 PG + 42501 模型
│   ├── chrome.ts                    # [不可变 v0.1] 无头 Chrome CDP
│   ├── evidence.ts                  # [不可变 v0.1] 归档/校验/配对
│   ├── compare.ts                   # [不可变 v0.1] 离线 HTML 对照
│   ├── negative.ts                  # [不可变 v0.1] 23 项内存负例验证
│   ├── doctor.ts                    # [新增 P2] 环境自动检测
│   ├── worktree.ts                  # [新增 P2] Git Worktree 安全隔离
│   ├── db-admin.ts                  # [新增 P2] 种子注册接口与 .local 只读巡检
│   ├── triage.ts                    # [新增 P3] 确定性失败分类器
│   ├── heal-guard.ts                # [新增 P3] 自愈脚本 Diff 守卫
│   ├── review-check.ts              # [新增 P3] 独立只读审核预检
│   ├── defect.ts                    # [新增 P4] 编码 Agent 缺陷报告生成
│   ├── regress.ts                   # [新增 P4] 修复后自动回归编排
│   ├── history.ts                   # [新增 P4] 全局历史只读索引
│   └── sanitize-check.ts            # [新增 P5] 开源脱敏扫描器
├── tests/                           # [新增 P1-P5] Node 内置 node:test 单元测试
│   ├── doctor.test.ts
│   ├── worktree.test.ts
│   ├── db-admin.test.ts
│   ├── triage.test.ts
│   ├── heal-guard.test.ts
│   ├── review-check.test.ts
│   ├── defect.test.ts
│   ├── regress.test.ts
│   ├── history.test.ts
│   └── sanitize-check.test.ts
├── tsconfig.json                    # [新增 P1] 仅编辑器/可选 tsc --noEmit，无构建步骤
├── e2e.config.ts                    # [不可变 v0.1]
├── package.json                     # 仅增量追加 scripts，dependencies 冻结
├── package-lock.json                # [不可变 v0.1]
├── .local/                          # [gitignored]
│   ├── run-<uuid>/                  # 运行期临时 PG 数据与 Chrome profile（用后销毁）
│   └── worktrees/<name>/            # worktree.ts 默认安全隔离目录（不受 demo:clean 影响）
└── artifacts/                       # [gitignored]
    ├── history.json                 # history.ts 生成的结构化索引
    ├── history.md                   # history.ts 生成的 Markdown 索引
    └── <delivery>/
        ├── <runId-A>/               # [不可变原件] manifest.json, lifecycle.json, native/, *.json
        ├── <runId-B>/               # [不可变原件] parent 绑定 A 的 manifest + lifecycle 摘要
        ├── compare-<ts>.html        # compare.ts 生成
        ├── defect-<runId-A>.md      # defect.ts 生成（仅 BUSINESS_PERSISTENCE_DEFECT）
        └── review-<ts>.md           # review-check.ts / regress.ts 生成（人工字段空白）
```

> 说明：`scripts/env.ts` 的 `demo:clean` 仅匹配 `.local/` 下的 `/^run-[a-f0-9-]{36}$/`，因此将 `worktree.ts` 的默认安全根目录放在 `.local/worktrees/` 下既天然被 `.gitignore` 忽略、路径较短（适配 Windows），又绝不会被 `demo:clean` 误删。

---

## 5. 新增模块技术契约

### 通用约定

- **标准退出码语义**（各模块细节见下表）：
  - `0`：通过 / 干净 / 门禁满足
  - `1`：业务检查未通过 / 门禁阻断 / 发现违规项 / 安全策略拒绝
  - `2`：CLI 参数错误 / 路径或前置条件不满足 / 目标缺失
  - `3`：运行时或外部工具基础设施错误（与 `scripts/env.ts` 退出码 `3` 对齐）
- **JSON 输出**：凡支持 `--json` 的脚本，在 `--json` 模式下 `stdout` 仅输出合法 UTF-8 JSON（包含 `"schemaVersion": "1.0"`），不混杂额外装饰日志。

---

### 5.1 `scripts/doctor.ts`（Phase 2：环境自动检测）

- **职责**：只读诊断本地运行环境是否满足 v0.1 基线与扩展模块要求，零副作用。
- **CLI**：`node scripts/doctor.ts [--json] [--strict]`
  - `--json`：输出 `DoctorReport` JSON。
  - `--strict`：将 `warn` 视为失败（退出码 `1`）。
- **检查项（按序执行）**：
  1. `node_version`：`process.versions.node >= 24.12.0`。
  2. `npm_cli`：调用 `npm --version`（Windows 下兼容 `npm.cmd`）。
  3. `chrome_binary`：检查 `C:/Program Files/Google/Chrome/Application/chrome.exe`（与不可变 `scripts/chrome.ts` 一致；非 `win32` 平台输出 `warn` 并标注平台边界）。
  4. `pg_env_isolation`：调用 `isolated()`（导入自 `./database.ts`）检测 `PG*` / `DATABASE_URL` / `DB_URL`（仅输出变量名，不输出值）；额外对 `AIQA_FORMAL`、`AIQA_FAULT` 给出 `warn`。
  5. `node_modules_deps`：校验 `e2e@0.26.1`、`@e2e-dev/web@0.17.2`、`pg@8.23.1` 安装与版本一致。
  6. `embedded_pg_binary`：校验 `node_modules/@embedded-postgres/windows-x64/native/bin/{initdb,pg_ctl,postgres}.exe`（非 `win32` 输出 `warn`）。
  7. `e2e_cli_compat`：验证 `node_modules/e2e/dist/cli/bin.js` 存在且在 `E2E_TELEMETRY_DISABLED=1` 下可响应 `--version` 或 `--help`。
  8. `git_available`：检查 `git --version` 与当前是否在 Git 仓库内。
  9. `baseline_integrity`：调用 `sources()`（导入自 `./evidence.ts`），确认 `caseHash === baseline` 且 `specHash === acceptance`。
- **导出 API**：`runDoctor(options?: { strict?: boolean; cwd?: string; env?: Record<string, string | undefined> }): DoctorReport`、`formatDoctorText(report: DoctorReport): string`
- **输出 Schema（`DoctorReport`）**：
  ```json
  {
    "schemaVersion": "1.0",
    "timestamp": "2026-12-21T14:50:00.000Z",
    "platform": "win32",
    "arch": "x64",
    "ok": true,
    "summary": { "pass": 9, "warn": 0, "fail": 0 },
    "checks": [
      {
        "id": "node_version",
        "status": "pass",
        "message": "Node v24.22.1 satisfies >=24.12.0",
        "details": { "version": "24.22.1", "required": ">=24.12.0" },
        "remediation": null
      }
    ]
  }
  ```
- **退出码**：`0` 全部通过（且 `--strict` 下无 `warn`）；`1` 存在 `fail`（或 `--strict` 下存在 `warn`）；`2` 非法参数。

---

### 5.2 `scripts/worktree.ts`（Phase 2：Worktree 环境隔离辅助）

- **职责**：提供安全的 Git worktree 创建、查看与清理辅助，严格隔离路径与分支保护。
- **CLI**：
  - `node scripts/worktree.ts list [--json]`
  - `node scripts/worktree.ts create <name> [--branch <branch>] [--from <ref>] [--json]`
  - `node scripts/worktree.ts status <name> [--json]`
  - `node scripts/worktree.ts remove <name> [--json]`
- **安全不变量**：
  - `<name>` 必须匹配 `/^[a-z0-9][a-z0-9._-]{0,47}$/`，拒绝 `..`、路径分隔符与符号链接逃逸。
  - 安全根目录固定为 `<repoRoot>/.local/worktrees`，所有 `create`/`status`/`remove` 目标路径必须经规范化校验落在该目录内且自身及父目录非 symlink。
  - 拒绝操作受保护分支（`main`、`master`、`HEAD`）；默认创建分支名 `worktree/<name>`。
  - `remove` 前强制检查目标 worktree：`git status --porcelain` 必须为空（**拒绝破坏脏 worktree，不提供跳过脏检查的 `--force`**），且 worktree 内不存在活跃 `.local/run-*/data/postmaster.pid`。
  - 严禁执行 `git push`、删除 `main`/`master` 或操作主工作区。
- **导出 API**：`validateWorktreeName(name: string): void`、`resolveSafeWorktreePath(repoRoot: string, name: string): string`、`listWorktrees(cwd?: string)`、`createWorktree(name: string, options?)`、`getWorktreeStatus(name: string, cwd?: string)`、`removeWorktree(name: string, cwd?: string)`
- **输出 Schema（`WorktreeResult`）**：
  ```json
  {
    "schemaVersion": "1.0",
    "action": "status",
    "ok": true,
    "safeRoot": "<repoRoot>/.local/worktrees",
    "worktree": {
      "name": "feat-triage",
      "path": "<repoRoot>/.local/worktrees/feat-triage",
      "branch": "worktree/feat-triage",
      "head": "0123456789abcdef...",
      "dirty": false,
      "changedFiles": [],
      "activeRuns": []
    },
    "error": null
  }
  ```
  （`list` 返回 `worktrees: WorktreeInfo[]` 代替 `worktree`。）
- **退出码**：`0` 成功；`1` 安全策略拒绝（脏树、活跃 PG、受保护分支、路径越界、已存在/不存在）；`2` CLI 参数错误；`3` Git 命令失败。

---

### 5.3 `scripts/db-admin.ts`（Phase 2：PostgreSQL 种子注册与 `.local/run-*` 巡检）

- **职责**：不修改 `scripts/database.ts`，复用其 `isolated()` 与 `seed`/`app`/`evidence` 最小权限 + `42501` 越权验证模型，提供可复用的种子/表结构注册接口与 `.local/run-*` 只读巡检。
- **CLI**：
  - `node scripts/db-admin.ts list-seeds [--json]`：列出已注册种子（内置 `orders/v1`）。
  - `node scripts/db-admin.ts verify-seed <seedId> [--json]`：静态校验种子定义安全性（`evidence` 无写权限、`42501` 越权探针同时覆盖 `evidence` 与 `app`、库名与表名合法）。
  - `node scripts/db-admin.ts audit [--local-dir .local] [--artifacts-dir artifacts] [--json]`：**只读**巡检 `.local/run-<uuid>`：
    - 校验环境隔离 `isolated()`。
    - 检测 symlink 风险、`stopped` 标记内容是否严格等于 `.local/run-<uuid>`、`data/postmaster.pid` 与 `postmaster.opts` 中的 PID / 端口 / `cluster_name`，通过 `process.kill(pid, 0)` 只读探测进程存活（**绝不杀进程、绝不删除目录**）。
    - 分类每个目录为：`cleanable`（可交 `demo:clean`）、`orphan_stopped`（残留无存活进程）、`active_or_orphan_live`（存活进程，输出定向 `pg_ctl.exe -D .local/run-<uuid>/data -m fast -w stop` 建议命令）、`suspicious_symlink`（符号链接异常）。
- **可复用种子接口（TypeScript 契约）**：
  ```ts
  export interface SeedPrivilegeCheck {
    role: 'evidence' | 'app'
    sql: string
    expectedCode: '42501'
    inReadWriteTx?: boolean
  }
  export interface SeedDefinition {
    id: string
    description: string
    databaseName: string
    ddl: string[]
    fixtures: string[]
    grants: string[]
    privilegeChecks: SeedPrivilegeCheck[]
  }
  ```
- **导出 API**：`registerSeed(def: SeedDefinition)`、`getSeed(id: string)`、`listSeeds()`、`validateSeedDefinition(def: SeedDefinition)`、`applySeed(seedClient, auditClient, appClient, def: SeedDefinition)`、`auditLocalRuns(options?: { localDir?: string; artifactsDir?: string })`
- **输出 Schema（`DbAuditReport`）**：
  ```json
  {
    "schemaVersion": "1.0",
    "command": "audit",
    "isolatedEnv": true,
    "localDir": ".local",
    "summary": { "total": 1, "cleanable": 0, "orphanStopped": 1, "activeLive": 0, "suspicious": 0 },
    "runs": [
      {
        "name": "run-00000000-0000-0000-0000-000000000000",
        "runId": "00000000-0000-0000-0000-000000000000",
        "status": "orphan_stopped",
        "hasStoppedMarker": false,
        "hasPidFile": true,
        "pid": 12345,
        "pidAlive": false,
        "port": 54321,
        "clusterName": "...",
        "symlinkRisk": false,
        "lifecycleStatus": null,
        "recommendedAction": "Inspect pg.log and remove manually after verifying ownership"
      }
    ]
  }
  ```
- **退出码**：`0` 巡检无孤儿/异常或种子校验通过；`1` 存在孤儿/异常项或种子校验失败；`2` 非法参数或未知种子 ID；`3` 外部 DB 环境变量违规或 IO 错误。

---

### 5.4 `scripts/triage.ts`（Phase 3：确定性失败原因分类器）

- **职责**：只读分析单个运行目录 `artifacts/<delivery>/<runId>`，按固定优先级输出确定性分类、证据依据、是否允许自愈及下一步动作。
- **CLI**：`node scripts/triage.ts <runDir> [--json] [--expect <CATEGORY>]`
  - `<runDir>` 支持 `artifacts/<delivery>/<runId>` 或 `<delivery>/<runId>`（相对路径按 `artifacts/` 解析）。
- **9 类枚举值与严格判定优先级**：
  1. `EVIDENCE_MISSING_OR_TAMPERED`：`manifest.json` 缺失/损坏、`inspect(dir).problems.length > 0`、`origin !== 'live'`、`specHash !== acceptance`、`caseHash !== baseline`、或环境就绪但缺失 `native/report.json`。
  2. `ENV_FAILURE`：`lifecycle.environment !== 'ready'`、`lifecycle.injected === true`、`lifecycle.errors` 含 `postgres`/`server`/`chrome`/`runner`/`pair`、`native` `run.errors.length > 0` 或退出码非 `0`/`1`/`2`。
  3. `CLEANUP_FAILURE`：`lifecycle.cleanup !== 'complete'`、`lifecycle.database !== 'stopped'`、`lifecycle.errors` 含 `resource-stop`/`scratch-removal`/`archive`，或原生 attempt `cleanup !== 'complete'`。
  4. `TIMEOUT`：存在 `timeout.json`、`page.json.elapsedMs > 5000`，或原生错误匹配 `/timeout|timed out|reopen timeout/i`。
  5. `NO_TESTS_OR_SKIPPED`：`run.summary.executed === 0`、`skipped > 0`、`results.length === 0`、任意结果/尝试为 `skipped`/`interrupted` 或 `run.exitCode === 2`。
  6. `BUSINESS_PERSISTENCE_DEFECT`：仅当全部正证成立——`exitCode === 1`、`ASSERTION_FAILED` 且错误消息精确匹配 `ORD-001 persistence` 三方 `DRAFT !== SUBMITTED`、`initial=DRAFT`、`post HTTP 200 & 保存成功`、`toast=保存成功`、`query=DRAFT`、`page.loaded=true & state=DRAFT & elapsedMs<=5000`、`db=[{id:'QA-001',state:'DRAFT',actor:'evidence',readonly:'on'}]`、两张截图完整且绑定原生步骤。
  7. `PASSED`：`exitCode === 0`、`status === 'passed'`、`passed===1 && failed===0`、步骤与截图完整、三方（`page`/`query`/`db`）均为 `SUBMITTED` 且 `elapsedMs <= 5000`、`actor === 'evidence'`、`readonly === 'on'`。
  8. `SCRIPT_OR_LOCATOR_ERROR`：执行失败但非上述类别，错误来自定位器/元素未找到/条件等待/脚本断言或运行错误；仅当属于定位器或条件等待错误时标注 `selfHealable: true`，并指引走 `scripts/heal-guard.ts` + 人工复核 + 重跑 A/B。
  9. `UNKNOWN`：兜底分类，`selfHealable: false`、`handoffEligible: false`。
- **导出 API**：`TRIAGE_CATEGORIES`、`triageRun(runDir: string): TriageResult`、`formatTriageText(result: TriageResult): string`
- **输出 Schema（`TriageResult`）**：
  ```json
  {
    "schemaVersion": "1.0",
    "runDir": "artifacts/sample/<runId>",
    "deliveryId": "sample",
    "runId": "<uuid>",
    "appVersion": "A",
    "category": "BUSINESS_PERSISTENCE_DEFECT",
    "selfHealable": false,
    "handoffEligible": true,
    "reasons": [
      "Native ASSERTION_FAILED matched ORD-001 persistence triple (page=DRAFT, query=DRAFT, database=DRAFT)"
    ],
    "evidence": {
      "manifestValid": true,
      "lifecycleValid": true,
      "exitCode": 1,
      "elapsedMs": 120,
      "checkpoints": {
        "initial": "DRAFT",
        "postHttp": 200,
        "toast": "保存成功",
        "page": "DRAFT",
        "query": "DRAFT",
        "database": "DRAFT"
      },
      "screenshots": [
        "native/results/.../saved.png",
        "native/results/.../reopened.png"
      ]
    },
    "nextAction": "Run `node scripts/defect.ts artifacts/sample/<runId>` to generate coding-agent defect handoff."
  }
  ```
- **退出码**：`0` 分类成功（且若传入 `--expect` 则匹配）；`1` 与 `--expect` 不匹配；`2` CLI 参数错误或目标目录不存在。

---

### 5.5 `scripts/heal-guard.ts`（Phase 3：脚本自愈约束守卫）

- **职责**：对比基准 `.e2e.ts` 与自愈候选 `.e2e.ts`，只允许定位器与条件等待变更，拦截任何测试弱化或绕过。
- **CLI**：`node scripts/heal-guard.ts <baselineFile> <candidateFile> [--json] [--diff]`
- **强制拦截规则**：
  1. `NO_SKIP_OR_ONLY`：禁止出现 `.skip(`、`.only(`、`test.fixme(`、`test.todo(` 或 `retries` 放宽配置。
  2. `NO_TIMEOUT_RELAXATION`：禁止任何超时常量 `> 5000`（`timeout:`、`limitMs:`、`setTimeout`、`sleep`、倒计时基准值），并要求保留 `5000` 重开预算逻辑与 `remaining()` 检查。
  3. `NO_ASSERTION_WEAKENING_OR_DELETION`：`expect(...)` 数量不得减少；所有 `save(...)` 检查点（`initial`/`post`/`toast`/`query`/`page`/`timeout`/`db`）不得删减；核心三方持久化断言（`checkpoint:'ORD-001 persistence'` 且预期三方为 `'SUBMITTED'`）必须等价保留；拦截同义反复断言（如 `database: row.state` 对 `row.state`）。
  4. `NO_UI_BYPASS`：必须保留 `app.open('/')`、提交/重开 UI 点击、以及 `app.screenshot('saved')` 与 `app.screenshot('reopened')`；禁止新增直接 `fetch(` / `http.request(` 或数据库写操作（`UPDATE`/`INSERT`/`DELETE`）绕过 UI。
  5. `NO_AIQA_READ_TAMPERING`：必须原样保留 `process.env.AIQA_READ` 解析、`['127.0.0.1','aiqa_test','evidence']` 校验、`current_user AS actor` / `current_setting('transaction_read_only') AS readonly` 查询与 `[id,'evidence','on']` 断言。
  6. `OUT_OF_SCOPE_CHANGE`：基于行级 LCS Diff 逐行审查非空白差异，所有变更行必须仅涉及定位器（`getByTestId`/`getByRole`/`getByLabel`/`getByText`/`locator`/`screen.`/`field(`）或条件等待（`waitForResponse`/`waitFor`/`toBeVisible`/`toBeEnabled`/`toHaveText` 且超时 `<= 5000`）。只要 `candidate.sha256 !== baseline.sha256`，结果中固定标记 `requiresBaselineReview: true`（须人工独立复审并重跑 A/B）。
- **导出 API**：`checkHealGuard(baselineSource: string, candidateSource: string, meta?: { baselinePath?: string; candidatePath?: string }): HealGuardResult`、`checkHealGuardFiles(baselinePath: string, candidatePath: string): HealGuardResult`
- **输出 Schema（`HealGuardResult`）**：
  ```json
  {
    "schemaVersion": "1.0",
    "allowed": true,
    "unchanged": false,
    "requiresBaselineReview": true,
    "baseline": { "path": "examples/orders/ORD-001.e2e.ts", "sha256": "..." },
    "candidate": { "path": "tmp/healed.e2e.ts", "sha256": "..." },
    "violations": [],
    "allowedChanges": [
      { "line": 16, "kind": "locator", "before": "...", "after": "..." }
    ],
    "diff": "--- baseline\n+++ candidate\n..."
  }
  ```
- **退出码**：`0` 放行（`allowed === true`）；`1` 拦截（`violations.length > 0`）；`2` CLI 参数错误或文件不可读。

---

### 5.6 `scripts/review-check.ts`（Phase 3：独立只读审核预检）

- **职责**：面向独立只读审核会话的自动化预检器，整合 `evidence.ts`、`triage.ts`、可选 `heal-guard.ts` 与 `negative.ts`（23 项拒绝样本），输出结构化 Markdown 或 JSON 审核单，**绝不修改历史原件、绝不代签**。
- **CLI**：`node scripts/review-check.ts <delivery> [--json] [--candidate <e2eFile>] [--skip-negative] [--out <filePath>]`
  - `<delivery>` 默认 `local`；`--out` 若指定，拒绝写入任何 `artifacts/<delivery>/<runId>/**` 路径。
  - 若传入 `--skip-negative`，报告中标记 `negativeSuite.executed = false` 且强制 `verdict = "BLOCKED"`（防止跳过负例门禁）。
- **核验流程**：
  1. 扫描并 `inspect()` `artifacts/<delivery>/` 下全部 UUID 运行目录。
  2. 调用 `verifyPair(rounds)`、`validate(A, 'A')`、`validate(B, 'B')`。
  3. 调用 `triageRun(A)`（必须为 `BUSINESS_PERSISTENCE_DEFECT`）与 `triageRun(B)`（必须为 `PASSED`）。
  4. 若提供 `--candidate`，调用 `checkHealGuardFiles('examples/orders/ORD-001.e2e.ts', candidate)`（必须 `allowed === true`）。
  5. 以子进程只读执行 `node scripts/negative.ts <delivery>`，校验退出码 `0` 且输出 23 条 `BLOCK`。
  6. 输出报告：`verdict` 仅限 `"READY_FOR_INDEPENDENT_REVIEW"` 或 `"BLOCKED"`（**无自动签收状态**）；Markdown 末尾强制保留空白人工字段：
     - `独立会话 / 审核员：________`
     - `意见与阻塞项：________`
     - `人类正式预期确认：________`
     - `仅人填写：签收/退回 ________ 姓名及日期 ________`
- **导出 API**：`runReviewCheck(delivery: string, options?: ReviewCheckOptions): ReviewCheckReport`、`formatReviewMarkdown(report: ReviewCheckReport): string`
- **输出 Schema（`ReviewCheckReport`）**：
  ```json
  {
    "schemaVersion": "1.0",
    "deliveryId": "sample",
    "generatedAt": "2026-12-21T14:55:00.000Z",
    "verdict": "READY_FOR_INDEPENDENT_REVIEW",
    "blockingIssues": [],
    "runs": {
      "A": { "runId": "...", "triage": "BUSINESS_PERSISTENCE_DEFECT", "validateOk": true, "elapsedMs": 120 },
      "B": { "runId": "...", "triage": "PASSED", "validateOk": true, "elapsedMs": 115 }
    },
    "pairCheck": { "ok": true, "delayMs": 0, "error": null },
    "healGuard": null,
    "negativeSuite": { "executed": true, "ok": true, "blockedCount": 23, "exitCode": 0 },
    "sourceHashes": { "caseHash": "...", "specHash": "...", "matchesBaseline": true },
    "formalAcceptanceConfirmed": false,
    "humanSignOff": {
      "reviewer": null,
      "decision": null,
      "formalExpectedConfirmer": null,
      "signedAt": null
    }
  }
  ```
- **退出码**：`0` `verdict === 'READY_FOR_INDEPENDENT_REVIEW'`；`1` `verdict === 'BLOCKED'`；`2` CLI 参数错误或 delivery 目录不存在。

---

### 5.7 `scripts/defect.ts`（Phase 4：缺陷报告自动生成）

- **职责**：基于 `triage.ts` 与运行原件生成面向编码 Agent 的 Markdown 缺陷交接单到 `artifacts/<delivery>/defect-<runId>.md`。
- **CLI**：`node scripts/defect.ts <runDir> [--out <filePath>] [--json]`
- **严格门禁**：
  - 调用 `triageRun(runDir)`，**仅当 `category === 'BUSINESS_PERSISTENCE_DEFECT'` 时允许生成业务缺陷单**。
  - 其他任何分类（`TIMEOUT`、`ENV_FAILURE`、`CLEANUP_FAILURE`、`NO_TESTS_OR_SKIPPED`、`SCRIPT_OR_LOCATOR_ERROR`、`EVIDENCE_MISSING_OR_TAMPERED`、`PASSED`、`UNKNOWN`）一律拒绝写入文件并返回退出码 `1`，说明不可交接为业务缺陷的原因与替代处置动作。
  - 写入使用 `flag: 'wx'`，拒绝覆盖已存在的 `defect-<runId>.md`；截图和 JSON 链接均使用相对于 `artifacts/<delivery>/` 的路径（如 `<runId>/native/results/.../saved.png`），确保目录整体分发后链接可离线打开。
  - 报告末尾保留编码 Agent 填写栏：`修复说明：________`，并显式声明：不得修改测试脚本、验收标准或首次失败证据。
- **导出 API**：`generateDefectReport(runDir: string, options?: { outPath?: string }): DefectResult`、`renderDefectMarkdown(triage: TriageResult, inspected: ReturnType<typeof inspect>): string`
- **输出 Schema（`DefectResult`）**：
  ```json
  {
    "schemaVersion": "1.0",
    "ok": true,
    "created": true,
    "category": "BUSINESS_PERSISTENCE_DEFECT",
    "runDir": "artifacts/sample/<runId>",
    "outputPath": "artifacts/sample/defect-<runId>.md",
    "refusalReason": null,
    "reverifyCommand": "npm run demo:fixed -- sample 0"
  }
  ```
- **退出码**：`0` 缺陷单生成成功；`1` 拒绝生成（非 `BUSINESS_PERSISTENCE_DEFECT` 或输出文件已存在）；`2` CLI 参数错误或运行目录不存在。

---

### 5.8 `scripts/regress.ts`（Phase 4：修复后自动回归编排器）

- **职责**：在已有首次失败 A 的 delivery 上执行修复后 B 回归并串联全套校验与索引，绝不覆盖首次失败 A。
- **CLI**：`node scripts/regress.ts <delivery> [--json] [--no-history]`
  - 要求显式传入合法 `<delivery>`（不隐式默认 `local`，防止误混交付轮次）。
- **编排流水线**：
  1. **前置核验 A**：确认 `artifacts/<delivery>/` 下恰好存在 1 个 UUID 目录，调用 `inspect`/`validate(A, 'A')`/`triageRun(A)`，确认 `appVersion === 'A'`、`lifecycle.cleanup === 'complete'`、`category === 'BUSINESS_PERSISTENCE_DEFECT'`，读取 `delayMs = A.manifest.delayMs`。若不存在 A 或已有 >= 2 个 run，直接以退出码 `2` 拒绝。
  2. **执行 B**：调用 `node scripts/env.ts B <delivery> <delayMs>`，捕获退出码与新生成的 `runId-B`（若退出码为 `3` 则立即以 `3` 终止并输出状态）。
  3. **生成对照**：调用 `node scripts/compare.ts <delivery>`，捕获 `compare-*.html` 路径与退出码。
  4. **23 项负例验证**：调用 `node scripts/negative.ts <delivery>`（当 B 与 compare 通过时执行；若 B 失败仍执行 `triageB` 便于定位原因）。
  5. **分诊核验**：对 B 调用 `triageRun(B)`（预期 `PASSED`）。
  6. **只读审核预检**：调用 `runReviewCheck(delivery)` 并写出 `artifacts/<delivery>/review-<ts>.md`（人工签收字段空白）。
  7. **更新历史索引**：除非 `--no-history`，调用 `writeHistoryFiles()` 刷新 `artifacts/history.json` 与 `artifacts/history.md`。
- **导出 API**：`runRegression(delivery: string, options?: RegressOptions): Promise<RegressResult>`（支持注入命令执行器以便 `regress.test.ts` 离线单测）
- **输出 Schema（`RegressResult`）**：
  ```json
  {
    "schemaVersion": "1.0",
    "deliveryId": "sample",
    "delayMs": 0,
    "ok": true,
    "steps": {
      "precheckA": { "ok": true, "runId": "...", "category": "BUSINESS_PERSISTENCE_DEFECT" },
      "runB": { "ok": true, "runId": "...", "exitCode": 0 },
      "compare": { "ok": true, "exitCode": 0, "reportPath": "artifacts/sample/compare-....html" },
      "negative": { "ok": true, "exitCode": 0, "blockedCount": 23 },
      "triageB": { "ok": true, "category": "PASSED" },
      "reviewCheck": { "ok": true, "verdict": "READY_FOR_INDEPENDENT_REVIEW", "reportPath": "artifacts/sample/review-....md" },
      "history": { "ok": true, "jsonPath": "artifacts/history.json", "mdPath": "artifacts/history.md" }
    }
  }
  ```
- **退出码**：`0` 全流水线通过且 `reviewCheck === READY_FOR_INDEPENDENT_REVIEW`；`1` 回归业务失败或门禁阻断；`2` CLI 参数或前置条件 A 不满足；`3` 运行环境/清理基础设施故障（`env.ts` 退出 `3`）。

---

### 5.9 `scripts/history.ts`（Phase 4：历史证据只读索引器）

- **职责**：只读扫描 `artifacts/` 下全部 delivery 与 run，生成全局结构化索引 `artifacts/history.json` 与可读报表 `artifacts/history.md`，**绝不修改任何历史 run 目录**。
- **CLI**：`node scripts/history.ts [--artifacts-dir artifacts] [--json] [--stdout-only]`
  - `--stdout-only`：仅打印不落盘。
- **扫描规则**：
  - 若 `artifacts/` 不存在，返回空索引（0 delivery、0 run）且正常退出 `0`。
  - 仅扫描符合 `deliveryId` 命名规范的子目录及其下符合 UUID 规范的 run 目录；损坏或半成品目录容错记录为 `EVIDENCE_MISSING_OR_TAMPERED`，不中断扫描。
  - 配对状态 `pairStatus`：`VALID_PAIR`（经 `verifyPair` + `validate` A/B 通过）、`A_ONLY`（仅含 1 个有效 A）、`INVALID_OR_INCOMPLETE`。
  - 同步索引同目录下的 `compare-*.html`、`defect-*.md`、`review-*.md` 相对路径。
- **导出 API**：`buildHistoryIndex(artifactsDir?: string): HistoryIndex`、`renderHistoryMarkdown(index: HistoryIndex): string`、`writeHistoryFiles(artifactsDir?: string): { index: HistoryIndex; jsonPath: string; mdPath: string }`
- **输出 Schema（`artifacts/history.json`）**：
  ```json
  {
    "schemaVersion": "1.0",
    "generatedAt": "2026-12-21T15:00:00.000Z",
    "artifactsDir": "artifacts",
    "summary": {
      "deliveries": 1,
      "totalRuns": 2,
      "pairedDeliveries": 1,
      "byCategory": { "BUSINESS_PERSISTENCE_DEFECT": 1, "PASSED": 1 }
    },
    "deliveries": [
      {
        "deliveryId": "sample",
        "pairStatus": "VALID_PAIR",
        "delayMs": 0,
        "compareReports": ["sample/compare-1797702132402.html"],
        "defectReports": ["sample/defect-....md"],
        "reviewReports": ["sample/review-....md"],
        "runs": [
          {
            "runId": "...",
            "appVersion": "A",
            "startedAt": "...",
            "finishedAt": "...",
            "delayMs": 0,
            "exitCode": 1,
            "cleanup": "complete",
            "category": "BUSINESS_PERSISTENCE_DEFECT",
            "caseHash": "...",
            "elapsedMs": 120
          }
        ]
      }
    ]
  }
  ```
- **退出码**：`0` 成功；`2` 非法参数；`3` 写入索引文件 IO 失败。

---

### 5.10 `scripts/sanitize-check.ts`（Phase 5：开源脱敏扫描器）

- **职责**：扫描仓库 Git 跟踪文件（`git ls-files`，非 Git 环境回退为安全遍历排除 `node_modules`/`.git`/`artifacts`/`.local`），检测敏感凭证、私人信息、本机用户路径和内部任务 ID。
- **CLI**：`node scripts/sanitize-check.ts [--json] [--strict]`
- **检测规则**：
  1. `SECRET_TOKEN`（`error`）：GitHub PAT（`ghp_`/`gho_`/`github_pat_`）、AWS Key（`AKIA...`）、API Key（`sk-...`/`AIza...`/`xox[baprs]-`）、私钥 PEM 头、非回环带凭据的 PostgreSQL 连接串（`<scheme>://<user>:<pass>@<host>`，排除回环地址）。
  2. `LOCAL_ABSOLUTE_PATH`（`error`）：本机用户绝对路径（`C:\Users\<name>\`、`C:/Users/<name>/`、`/Users/<name>/`、`/home/<name>/`），白名单放行文档占位符（`<user>`）与系统固定浏览器路径 `C:/Program Files/Google/Chrome/Application/chrome.exe`。
  3. `PERSONAL_EMAIL`（`warn`，`--strict` 升级为阻断）：真实邮箱（排除 `example.com`/`example.org`/`users.noreply.github.com`/`localhost`）。
  4. `INTERNAL_TASK_OR_HOST_ID`（`warn`，`--strict` 升级为阻断）：内部编排任务 ID（如 `task_[a-f0-9]{8,}`）、RFC1918 内网 IP（排除 `127.0.0.1`）。
  5. `SENSITIVE_TRACKED_FILE`（`error`）：被错误跟踪的 `.env`（排除 `.env.example`）、`*.pem`、`*.key`、`artifacts/*`、`.local/*`。
  - **输出脱敏**：报告中的 `excerpt` 必须对命中敏感串做中段掩码，绝不打印完整密钥。
  - **自检洁净**：规则正则与单测样本须通过拼接构造，避免扫描器自身或单测文件触发误报。
  - **历史脱敏记录**：`templates/defect-example.md` 第 3 行原内部任务标识已按所有者确认完成脱敏。
- **导出 API**：`scanContent(filePath: string, content: string): SanitizeFinding[]`、`runSanitizeCheck(options?: { cwd?: string; strict?: boolean }): SanitizeReport`
- **输出 Schema（`SanitizeReport`）**：
  ```json
  {
    "schemaVersion": "1.0",
    "ok": true,
    "scannedFiles": 28,
    "summary": { "errors": 0, "warnings": 1 },
    "findings": [
      {
        "file": "templates/defect-example.md",
        "line": 3,
        "rule": "INTERNAL_TASK_OR_HOST_ID",
        "severity": "warn",
        "excerpt": "task_demo****000",
        "message": "Potential internal task identifier found; review before public release."
      }
    ]
  }
  ```
- **退出码**：`0` 无 `error`（且 `--strict` 下无 `warn`）；`1` 发现 `error`（或 `--strict` 下发现 `warn`）；`2` 非法参数。

---

### 5.11 `tsconfig.json` 与 `tests/*.test.ts`

- **`tsconfig.json`**：仅用于编辑器提示与可选类型校验（`"noEmit": true`），不引入任何构建流程，不改变 Node 24 原生运行 `.ts`：
  ```json
  {
    "compilerOptions": {
      "target": "ES2024",
      "module": "NodeNext",
      "moduleResolution": "NodeNext",
      "noEmit": true,
      "allowImportingTsExtensions": true,
      "erasableSyntaxOnly": true,
      "skipLibCheck": true,
      "strict": false,
      "noImplicitAny": false,
      "resolveJsonModule": true
    },
    "include": ["scripts/**/*.ts", "tests/**/*.ts", "examples/**/*.ts", "e2e.config.ts"],
    "exclude": ["node_modules", "artifacts", ".local"]
  }
  ```
  > 注：因零新增依赖原则未安装 `@types/node`，`tsconfig.json` 刻意不写 `"types": ["node"]`，并将 `"noImplicitAny": false` 以兼容不可变的 v0.1 脚本；新增脚本内部建议显式标注所有公开函数与接口类型。
- **`tests/*.test.ts`**：
  - 使用 Node 内置 `node:test` 与 `node:assert/strict`，运行命令：`node --test tests/*.test.ts`。
  - 测试临时夹具一律创建在 `os.tmpdir()` 下并在 `after`/`finally` 中清理，严禁写入 `.local/` 或 `artifacts/`，严禁依赖外部网络、全局 Chrome 或实时 Postgres。

---

## 6. `package.json` Scripts 命名清单

保留全部 5 个 v0.1 脚本不变，增量追加 12 个脚本：

| Script 名称 | 命令 | 阶段 | 说明 |
|---|---|---|---|
| `demo:broken` | `node scripts/env.ts A` | v0.1 基线 | 不可变 |
| `demo:fixed` | `node scripts/env.ts B` | v0.1 基线 | 不可变 |
| `demo:report` | `node scripts/compare.ts` | v0.1 基线 | 不可变 |
| `demo:clean` | `node scripts/env.ts clean` | v0.1 基线 | 不可变 |
| `demo:negative` | `node scripts/negative.ts` | v0.1 基线 | 不可变 |
| `doctor` | `node scripts/doctor.ts` | Phase 2 | 环境预检 |
| `worktree` | `node scripts/worktree.ts` | Phase 2 | Worktree 隔离管理 |
| `db:admin` | `node scripts/db-admin.ts` | Phase 2 | 种子管理与巡检入口 |
| `db:audit` | `node scripts/db-admin.ts audit` | Phase 2 | `.local/run-*` 孤儿只读巡检快捷方式 |
| `triage` | `node scripts/triage.ts` | Phase 3 | 单轮失败确定性分类 |
| `heal:check` | `node scripts/heal-guard.ts` | Phase 3 | 自愈脚本 Diff 守卫 |
| `review:check` | `node scripts/review-check.ts` | Phase 3 | 独立只读审核预检 |
| `defect` | `node scripts/defect.ts` | Phase 4 | 生成编码 Agent 缺陷单 |
| `regress` | `node scripts/regress.ts` | Phase 4 | 修复后自动回归编排 |
| `history` | `node scripts/history.ts` | Phase 4 | 生成全局 `history.{json,md}` |
| `sanitize:check` | `node scripts/sanitize-check.ts` | Phase 5 | 开源脱敏扫描 |
| `test` | `node --test tests/*.test.ts` | Phase 1-5 | 运行全部内置单元测试 |

---

## 7. 并行开发互斥文件拆分（零重叠）

以下拆分使 Mason #1 与 Mason #2 完全无文件重叠、无跨轨代码依赖，可并发实现与各自单测：

- **Track A（Mason #1 · 基建 / 执行隔离 / 开源脱敏）**：
  - `tsconfig.json`
  - `scripts/doctor.ts`、`tests/doctor.test.ts`
  - `scripts/worktree.ts`、`tests/worktree.test.ts`
  - `scripts/db-admin.ts`、`tests/db-admin.test.ts`
  - `scripts/sanitize-check.ts`、`tests/sanitize-check.test.ts`
  - 轨道验证命令：`node --test tests/doctor.test.ts tests/worktree.test.ts tests/db-admin.test.ts tests/sanitize-check.test.ts`

- **Track B（Mason #2 · 证据分析 / 质量守卫 / 交付闭环）**：
  - `scripts/triage.ts`、`tests/triage.test.ts`
  - `scripts/heal-guard.ts`、`tests/heal-guard.test.ts`
  - `scripts/review-check.ts`、`tests/review-check.test.ts`
  - `scripts/defect.ts`、`tests/defect.test.ts`
  - `scripts/history.ts`、`tests/history.test.ts`
  - `scripts/regress.ts`、`tests/regress.test.ts`
  - 轨道验证命令：`node --test tests/triage.test.ts tests/heal-guard.test.ts tests/review-check.test.ts tests/defect.test.ts tests/history.test.ts tests/regress.test.ts`

- **串行集成阶段（双轨合入后单一负责人收口）**：
  - 仅更新 `package.json` 的 `"scripts"` 字段（不动 `dependencies` 与 `package-lock.json`）。
  - 执行全量 `npm test`、`npm run doctor`、`npm run sanitize:check`，以及完整 v0.1 基线回归验证（`demo:broken` → `demo:fixed` → `demo:report` → `demo:negative` → `demo:clean`），确认 `sources()` SHA256 与 23 项负例 100% 通过。
  - **开源许可已确认**：根目录已按仓库所有者决策添加 MIT `LICENSE`。
