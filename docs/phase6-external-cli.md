# AIQA-Factory Phase 6 技术架构与模块契约：外部项目零侵入交付（形态 3）

> 定位：面向任意外部项目目录的独立 `aiqa` CLI 引擎 + 可安装 Agent Skills 包。
> 核心承诺：**终端用户无需克隆、分叉或修改 AIQA-Factory 源码，也无需在目标项目中安装 `e2e` 等测试依赖；所有配置、动态基线、测试用例、运行证据与可选 Skills 均隔离落在目标项目的 `aiqa.config.json` 与 `.aiqa/` 目录内。**
> 兼容性底线：**v0.1 不可变基线 9 文件、现有 152 条单元测试、`scripts/{compare,negative}.ts`、`demo:*` 脚本与 `package-lock.json` 保持 100% 零修改零破坏；零新增 npm 依赖；Node `>= 24.12` 原生执行可擦除 TypeScript（ESM）。**

---

## 1. 目标、非目标与“为什么数据库是可选的”设计原则

### 1.1 背景与用户痛点回应

AIQA-Factory v0.1 演示（`ORD-001/v1`）针对“前端提示保存成功且返回 HTTP 200，但事务回滚导致落库失败”的假成功缺陷，采用了嵌入式 PostgreSQL 作为独立只读真源。但在真实外部项目中（例如**一个 Android App 代码库，同时包含后台控制台程序和前端**），强绑定数据库类型存在三类现实冲突：

1. **后端架构异构或无直连 DB 权限**：后台服务可能使用云托管数据库、MySQL/SQLite/Redis/MongoDB、BaaS 或微服务内部存储，测试侧无权也不应直连业务库。
2. **后台控制台与前端已具备独立权威回读链路**：针对“保存后未真正持久化”的核心风险，通过真实 UI 写入后，使用**独立新会话 / 无缓存 GET 回查接口 + 整页重开（reload）**即可验证状态是否真正落盘到服务端，无需强求数据库驱动。
3. **直连数据库反而放大安全面**：要求用户在测试配置中提供数据库类型与连接参数，容易诱发生产凭据泄露或误连非测试环境。

**因此，Phase 6 确立以下第一性原则**：

- **数据库完全可选（Database-Optional by Design）**：`aiqa` 默认以 `verify.mode: "api-only"` 运行，零数据库配置、零数据库驱动前置要求、零凭据暴露风险。
- **独立回查而非单点轻信**：无论是否直连数据库，均坚持“写入动作经真实 UI 触发 → 独立回查通道核验持久化 → 在单一共享超时预算内校验多方一致性”的强证据模型。
- **诚实分层，不画大饼**：MVP 优先以成熟稳定的 `@e2e-dev/web` + Chrome CDP 与内置 HTTP `fetch` 立即覆盖用户的**后台控制台与 Web 前端**；移动端 `android` 在配置 Schema 与适配器接口上预留外部命令插槽，明确标注 MVP 不内置 ADB/Appium/Maestro，保证配置向后兼容。

### 1.2 四种核验模式（`verify.mode`）

| 模式 | 默认 | 是否需要数据库 | 核验机制 | 适用场景 |
| --- | :---: | :---: | --- | --- |
| `api-only` | **是** | **否** | UI 写入 + 响应断言 + 独立只读回查接口（无缓存 `GET` / 新上下文重开页面），校验页面展示与独立回查接口一致性 | **默认推荐**：后台控制台 + Web 前端、微服务/SaaS/云存储后端、无 DB 直连权限项目 |
| `reload` | 否 | **否** | 纯 UI 交互 + 强刷/新标签重开页面回读，在共享预算内校验重新加载后的 UI 状态 | 纯前端、BFF 静态/本地持久化、暂不暴露独立只读查询接口的控制台 |
| `postgres` | 否 | 是（只读可选） | 通过**环境变量名引用**连接外部只读测试库或本地测试库，强制开启只读事务并校验 `current_setting('transaction_read_only') = 'on'` | 拥有本地/测试 PostgreSQL 且需要三方（UI + API + 只读 DB）核验的项目 |
| `command` | 否 | 由外部适配器决定 | 执行用户显式声明的外部只读核验命令（argv 数组，无 shell 拼接），解析其标准 JSON 输出写入 `verify.json` | 未来用户自行接入 MySQL/SQLite/Redis/gRPC/CLI 或定制后端核验 |

### 1.3 平台/端适配器（`targets[].type`）

| 端类型 | Phase 6 MVP 状态 | 实现与边界说明 |
| --- | --- | --- |
| `web` | **MVP 完整落地** | 复用引擎内置 `@e2e-dev/web` + 独立受控 Chrome CDP（`scripts/ext-browser.ts`），直接测试用户后台控制台与前端 |
| `api` | **MVP 完整落地** | 基于 Node `>= 24.12` 原生 `fetch`，支持独立接口核验或与 `web` 组合执行 `api-only` 回查 |
| `android` | **Schema 预留（外部命令插槽）** | **MVP 明确不内置 ADB / Appium / Maestro**；在 `targets[]` 中预留 `type: "android"` 与 `command` 适配器契约，允许用户接入既有 Gradle/ADB/Maestro 命令并归档到同一 `.aiqa/artifacts/` 证据链 |

### 1.4 Phase 6 MVP 与 Phase 6.x 边界

- **Phase 6 MVP 目标**：
  1. 独立 `aiqa` CLI（`bin/aiqa.ts`）与 `npm pack` / 全局安装 / `npx` 零克隆分发。
  2. 对任意 `--project <dir>` 零侵入运行（配置、动态基线、用例、证据全部落在 `<user-project>/aiqa.config.json` 与 `.aiqa/`）。
  3. 完整支持 `web` + `api` 端与 `api-only` / `reload` / `postgres`（可选只读 envVar）/ `command` 四种核验模式；预留 `android` 外部命令插槽。
  4. 动态基线锁定、不可变证据归档、9 类确定性分诊、配置驱动自愈守卫、缺陷单、A/B 回归编排、外部 HTML 对照报告、独立只读审核预检（含内存负向自检套件）、历史索引与 `aiqa skills install`。
- **Phase 6 MVP 非目标（留待 Phase 6.x）**：
  - 不内置 Android ADB 设备发现、Appium/Maestro 驱动或 iOS 模拟器编排。
  - 不内置 MySQL/SQLite/Redis 驱动（不新增 npm 依赖；通过 `verify.mode: "command"` 扩展）。
  - 不提供云端 SaaS 看板、远程多机分布式调度或自动合并/自动签收功能。
  - 不修改 v0.1 基线 9 个锁定文件、`scripts/{compare,negative}.ts`、现有 152 条测试或 `package-lock.json`。

### 1.5 仓库现状只读核查与复用边界

经核查仓库源码，明确现有脚本的**可复用导出**与**不可直接复用的硬编码点**：

| 现有脚本 | 可安全复用的导出 | 外部项目不可直接复用的硬编码风险 |
| --- | --- | --- |
| `scripts/evidence.ts`（v0.1 冻结） | `digest`, `hash`, `json` | `sources()` 固定 9 个仓库文件；`archive()`/`validate()` 锁定 `ORD-001/v1`、`QA-001`、`orders/v1`、`baseline`/`acceptance` 常量、12 步固定步骤、`5000ms`、`DRAFT`/`SUBMITTED` 与 `db.json` |
| `scripts/triage.ts` | `TRIAGE_CATEGORIES`, `deliveryPattern`, `runPattern`, `slash`, `UnsafeEvidencePath`, `assertSafeDirectory`, `guardOutput`, `cliError`, `runIds` | `inspectSafe`/`triageRun` 绑定 `artifacts/` 根目录、`baseline`/`acceptance` 常量、冻结 `validate()` 与 `ORD-001` 检查点 |
| `scripts/heal-guard.ts` | `redactSecrets`（注意：其末尾规则会替换任意 24+ 位字符，结构化 UUID/SHA256 字段不可直接整体传入） | `checkHealGuard` 锁定 `ORD-001 persistence`、`SUBMITTED`、`5000`、`AIQA_READ`、`save('initial'..'db')` 与 `lockedHash` |
| `scripts/sanitize-check.ts` | `scanContent`, `runSanitizeCheck` | 无外部硬编码，可直接复用于配置明文凭据拒收与报告脱敏自检 |
| `scripts/chrome.ts`（v0.1 冻结） | 仅 v0.1 使用 | 写死 Windows 固定 Chrome 路径及 `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`（无法放行 `localhost` 或显式授权的测试域名） |
| `scripts/database.ts`（v0.1 冻结） | `isolated`（仅 v0.1 隔离模式） | 强制嵌入式 Windows PG + 拒收全部 `PG*`/`DATABASE_URL`/`DB_URL` |
| `scripts/doctor.ts` | 报告 Schema 结构参考 | 硬编码 `sources()`、`embedded_pg_binary` 与 v0.1 `node_modules` 版本校验 |
| `scripts/{review-check,defect,regress,history,compare,negative}.ts` | 模式与门禁语义参考 | 全部耦合 `artifacts/`、`ORD-001/v1`、`scripts/env.ts`、`scripts/negative.ts`（23 项 ORD-001 样本） |

**结论**：保持所有已有文件零改动，外部项目引擎全部采用独立的 `scripts/ext-*.ts` 与 `bin/aiqa.ts`，只复用上述安全基础函数（`digest`/`hash`/`assertSafeDirectory`/`guardOutput`/`scanContent` 等），彻底消除硬编码泄漏。

---

## 2. 分发与安装方案（零源码克隆）

### 2.1 可执行入口 `bin/aiqa.ts`

- 文件首行声明 `#!/usr/bin/env node`，严格遵守 Node `>= 24.12` 可擦除 TypeScript 语法（ESM、相对导入带 `.ts`、无 `enum`/`namespace`/参数属性/装饰器、无构建步骤）。
- Windows 下 `npm install -g` 或 `npx` 自动生成 `aiqa.cmd` 与 `aiqa.ps1` shim，直接经 `node` 执行 `bin/aiqa.ts`，无需预编译，不引入 `tsx`/`ts-node`/`esbuild` 等任何依赖。
- 入口文件在最前面检测运行时版本（`node >= 24.12`）；若不满足，输出可读错误（`--json` 下输出 `{ "schemaVersion": "1.0", "ok": false, "error": "..." }`）并以退出码 `2` 退出。

### 2.2 `package.json` 最小改动计划（集成收口阶段统一变更）

> 重要约束：`package.json` 不在 `scripts/evidence.ts` 的 `sources()` 哈希范围内，但 `package-lock.json` 在 `lockHash` 内。因此只修改 `package.json`，**严禁改动 `"dependencies"`，严禁新增 `"devDependencies"`，严禁执行 `npm install` 修改 `package-lock.json`**。

集成收口阶段仅向 `package.json` 增量加入以下字段（保留现有 17 条 `"scripts"` 与 `"dependencies"` 原封不动）：

```json
{
  "version": "0.2.0",
  "private": true,
  "bin": {
    "aiqa": "bin/aiqa.ts"
  },
  "files": [
    "bin/",
    "scripts/ext-*.ts",
    "scripts/evidence.ts",
    "scripts/triage.ts",
    "scripts/heal-guard.ts",
    "scripts/sanitize-check.ts",
    "skills/",
    "roles/",
    "templates/",
    "LICENSE",
    "README.md"
  ],
  "scripts": {
    "aiqa": "node bin/aiqa.ts",
    "test:ext": "node --test tests/ext-*.test.ts"
  }
}
```

- **关于 `"private": true` 与包名**：Phase 6 开发及本地 `npm pack` 离线分发期间继续保留 `"private": true`（`npm pack` 不受 `private` 限制，而 `npm publish` 会被自动拦截防误发）。待仓库所有者正式决定发布到 npm registry 时，由所有者显式确认最终公开发布包名（如确认沿用或更名）及何时移除 `"private": true`。
- **关于 `"files"` 白名单**：只打包 CLI 引擎运行时、被复用的基础模块、`skills/`、`roles/`、`templates/`、`LICENSE` 与 `README.md`；不打包 `artifacts/`、`.local/`、`tests/`、`examples/`，保证 tarball 精简干净。

### 2.3 外部项目无 `node_modules` 的 ESM 解析机制（`scripts/ext-resolve-hook.ts`）

外部项目（如 Android Gradle + Go/Java 后端 + 前端）可能完全没有 `node_modules`，更不会安装 `e2e` 或 `@e2e-dev/web`。若直接在外部项目 `.aiqa/cases/*.e2e.ts` 中写 `import { test } from '@e2e-dev/web'`，默认 Node ESM 解析会向上查找失败。

Phase 6 利用 Node `>= 24.12` 原生 `node:module` 的 `registerHooks`（零依赖）解决此问题：

1. `scripts/ext-runner.ts` 计算引擎根目录 `ENGINE_ROOT`（基于 `import.meta.url` 反推，不依赖 `process.cwd()`）。
2. 启动 `e2e` CLI 子进程时，通过环境变量注入：
   - `AIQA_ENGINE_ROOT=<ENGINE_ROOT>`
   - `NODE_OPTIONS=--import=<file:///.../scripts/ext-resolve-hook.ts>`（`pathToFileURL` 自动对路径空格做 `%20` 编码，兼容 Windows 含空格安装路径，并自动透传至 `e2e` 内部派生的 worker/子进程）。
3. `ext-resolve-hook.ts` 仅对白名单裸模块名（`e2e`、`@e2e-dev/web`、`pg`、`aiqa/runtime`）重定向到 `ENGINE_ROOT` 对应路径：
   - `aiqa/runtime` → `<ENGINE_ROOT>/scripts/ext-runtime.ts`
   - `e2e` / `@e2e-dev/web` / `pg` → 从 `<ENGINE_ROOT>/package.json` 为基准调用 `nextResolve` 解析。
4. 任何其他包名不做劫持，避免污染外部项目自身依赖。

### 2.4 安装与验证路径（Windows PowerShell 5.1，无 `&&`/`||`）

#### 方式 1：本地打包与全局安装（Phase 6 首选验证路径）

```powershell
# 在引擎仓库执行打包（只读，不修改 package-lock.json）
npm pack
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 全局安装到本地用户环境（将 <tgz> 替换为实际生成文件名）
npm install -g .\<tgz>
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 切换到任意外部项目目录运行（无需克隆引擎仓库）
aiqa --version
aiqa doctor --project <user-project>
```

#### 方式 2：临时运行（`npx` 本地包或发布后远程包）

```powershell
npx --yes --package .\<tgz> aiqa doctor --project <user-project>
```

#### 方式 3：Agent Skills 包分发（`aiqa skills install`）

引擎打包内置 `skills/{plan,run,triage,review}/SKILL.md`、`skills/README.md`、`roles/*.md` 与 `templates/*.md`，并提供外挂 CLI 适配说明文件（`skills/EXTERNAL-CLI.md` 随安装自动生成，将命令映射为 `aiqa <subcommand> --project <dir>`）：

- 默认安装到目标项目私有目录：`<user-project>/.aiqa/skills/`（完全零侵入目标项目源码与 IDE 配置）。
- 可选通过 `--agent <claude|codex|cursor|generic>` 或 `--dest <path>` 安装到宿主 Agent 约定的目录（如 `.claude/skills/aiqa/`、`.agents/skills/aiqa/`），写入 `install-manifest.json` 记录文件 SHA256，再次安装时检测到用户手工修改的文件默认拒绝覆盖（除非显式 `--force`）。

---

## 3. 外部项目目录布局与零侵入承诺

```text
<user-project>/                         # 用户自己的代码库（如 Android + 后台控制台 + 前端）
├── aiqa.config.json                    # [建议提交 Git] 声明式验收配置（schemaVersion: "1.0"，零明文凭据）
├── .aiqa/
│   ├── spec/
│   │   └── acceptance.md               # [建议提交 Git] 本项目验收标准（人工正式确认栏初始留空）
│   ├── cases/
│   │   └── *.e2e.ts                    # [建议提交 Git] 外部项目 E2E / API 验收用例
│   ├── baseline.json                   # [建议提交 Git] 当前生效动态基线（锁定 config + spec + cases SHA256）
│   ├── baselines/
│   │   └── <acceptanceId>-<ver>-<short>.json  # [建议提交 Git] 历史冻结版本不可变归档（升级另起新文件）
│   ├── skills/                         # [可选提交] `aiqa skills install` 默认安装目录
│   │   ├── install-manifest.json
│   │   ├── EXTERNAL-CLI.md
│   │   ├── skills/
│   │   ├── roles/
│   │   └── templates/
│   ├── local/                          # [建议 .gitignore] 运行期临时目录（run-<uuid>/profile, e2e.config.mjs），完结后自动清除
│   └── artifacts/                      # [建议 .gitignore] 证据与交付产物
│       ├── history.json                # 只读扫描生成的全局索引
│       ├── history.md
│       └── <delivery>/
│           ├── <runId-A>/              # [不可变原件] manifest.json, lifecycle.json, native/, page.json, api.json, verify.json, screenshots/
│           ├── <runId-B>/              # [不可变原件] parent 绑定 A 的 manifest + lifecycle SHA256
│           ├── compare-<ts>.html       # 离线 CSP 硬化对照报告（single 模式为 report-<ts>.html）
│           ├── defect-<runId-A>.md     # 仅 BUSINESS_PERSISTENCE_DEFECT 生成的缺陷交接单
│           └── review-<ts>.md          # 独立只读审核预检报告（人工签收栏强制留空）
└── ...                                 # 用户自有代码（Android/Backend/Frontend）零改动
```

### 零侵入承诺

1. **绝不修改用户业务源码、构建配置或依赖锁文件**（不改 `package.json`、`build.gradle`、`pom.xml`、`go.mod`、`requirements.txt`、`node_modules/`）。
2. **绝不静默修改 `.gitignore`**；`aiqa init` 仅在终端输出建议追加的两行规则（`.aiqa/artifacts/` 与 `.aiqa/local/`）。
3. **绝不修改已封存运行目录** `<user-project>/.aiqa/artifacts/<delivery>/<runId>/**` 内的任何文件。
4. **绝不要求克隆 AIQA-Factory**；引擎只读自身安装目录，所有读写限定在经过路径规范化校验的 `<user-project>` 内。

---

## 4. `aiqa.config.json` 完整 Schema 契约（`schemaVersion: "1.0"`）

### 4.1 顶层结构与校验规则

所有路径字段均相对于 `<user-project>` 解析并拒绝逃逸出项目根（含 symlink/junction 检测）。校验失败时 CLI 返回退出码 `2` 并给出精确字段路径与修复建议。

| 顶层字段 | 必填 | 类型 | 核心约束与语义 |
| --- | :---: | --- | --- |
| `schemaVersion` | 是 | `"1.0"` | 固定字面量 `"1.0"`；不匹配即拒收 |
| `project` | 是 | `ProjectConfig` | `{ name, acceptanceId, acceptanceVersion, specPath, formalAcceptanceConfirmed }`；`acceptanceId` 匹配 `/^[A-Z][A-Z0-9_-]{1,31}$/`，`acceptanceVersion` 匹配 `/^v[1-9]\d*$/`，`specPath` 默认 `".aiqa/spec/acceptance.md"`，`formalAcceptanceConfirmed` 必须为 `boolean`（初始化默认 `false`，AI 工具严禁自动改为 `true`） |
| `targets` | 是 | `TargetConfig[]` | 非空数组，每项含唯一 `id`（`/^[a-z][a-z0-9_-]{0,30}$/`）、`type`（`"web" \| "api" \| "android"`）、`enabled`（`boolean`）；至少存在 1 个 `enabled: true` 目标 |
| `server` | 否 | `ServerConfig` | 可选被测服务生命周期托管：`{ enabled, startCommand?: string[], cwd?: string, baseUrl: string, healthCheck?: { url, expectedStatus?: number, intervalMs?: number, timeoutMs?: number }, stopTimeoutMs?: number, envAllowlist?: string[] }`。`startCommand` 必须是 `string[]`（禁止 shell 字符串拼接） |
| `verify` | 是 | `VerifyConfig` | `{ mode: "api-only" \| "reload" \| "postgres" \| "command", ... }`；各模式详见 §4.2 |
| `budgets` | 是 | `BudgetConfig` | `{ actionTimeoutMs, assertionTimeoutMs, reopenTimeoutMs, runTimeoutMs }`；**全部必须为有限正整数（`> 0`）**，严格禁止 `<= 0`、`NaN`、`Infinity` 或浮点数；默认 `5000 / 5000 / 5000 / 120000` |
| `cases` | 是 | `CasesConfig` | `{ dir: string, include: string[], workers: 1, retries: 0 }`；默认 `dir: ".aiqa/cases"`，`include: ["**/*.e2e.ts"]`；严格交付模式强制 `workers === 1` 且 `retries === 0` |
| `security` | 是 | `SecurityConfig` | `{ allowNonLoopback: boolean, allowedHosts: string[], blockedHostPatterns?: string[], requireCleanGit?: boolean }`；默认 `allowNonLoopback: false`、`allowedHosts: ["127.0.0.1", "localhost", "::1"]` |
| `checkpoints` | 是 | `CheckpointSpec` | 动态替代硬编码 `ORD-001` / `QA-001`：`{ persistenceId: string, requiredScreenshots: string[], assertions: CheckpointAssertion[] }`；详见 §4.3 |

### 4.2 `targets` 与 `verify` 详细契约

#### `targets[]` 字段定义

- `type: "web"`：
  - `baseUrl`: 合法 `http:` / `https:` URL（受 `security` 回环与白名单约束）。
  - `chromePath`（可选）：显式浏览器路径；未设置时按 `AIQA_CHROME_PATH` → Windows 标准 Chrome/Edge 路径探测。
  - `headless`（可选，默认 `true`）。
- `type: "api"`：
  - `baseUrl`: 合法 `http:` / `https:` URL。
  - `headersEnvVars`（可选）：`Record<string, string>`，键为 HTTP 头名，值为**环境变量名**（如 `{ "Authorization": "AIQA_API_AUTH_HEADER" }`），严禁直接写明文令牌。
- `type: "android"`（**MVP 预留外部命令插槽**）：
  - `enabled`: 推荐 MVP 阶段为 `false`；若用户显式启用，必须提供 `command`。
  - `command`: `{ executable: string, args: string[], cwd?: string, timeoutMs: number, evidenceFile: string }`（`timeoutMs > 0`，`evidenceFile` 指向位于 run 输出目录下的 JSON 文件，由外部脚本写出并经 `ext-evidence` 校验哈希）。
  - MVP 引擎明确输出提示：`android target runs via external command adapter only; no built-in ADB/Appium/Maestro runtime`。

#### `verify` 四模式契约

1. `mode: "api-only"`（默认，零数据库）：
   ```ts
   apiOnly: {
     method: 'GET' | 'HEAD'         // 强制只读方法，禁止 POST/PUT/DELETE/PATCH
     url: string                    // 绝对 URL 或相对 api target baseUrl 的路径
     headersEnvVars?: Record<string, string>
     expectedStatus: number         // 默认 200
     extractPath: string            // 点分字段路径，如 "data.status"
     freshContext?: boolean         // 默认 true，附带 Cache-Control: no-store
   }
   ```
2. `mode: "reload"`（纯 UI 刷新回读，零数据库）：
   ```ts
   reload: {
     strategy: 'reopen' | 'hard-reload'
     readySelector?: string         // 可选等待就绪标识
   }
   ```
3. `mode: "postgres"`（可选只读 PostgreSQL，零明文密码）：
   ```ts
   postgres: {
     connectionEnvVar: string       // 仅环境变量名，匹配 /^[A-Z][A-Z0-9_]{1,63}$/
     query: string                  // 必须为单条只读 SELECT 语句（禁止 ; / -- / /* / 写关键字）
     params?: (string | number | boolean)[]
     expectedColumn: string         // 校验列名，如 "state"
     requireReadOnlySession: true   // 固定为 true，运行时强制 BEGIN TRANSACTION READ ONLY + current_setting 核验
   }
   ```
   - **严禁**在 `aiqa.config.json` 中出现 `password`、`connectionString`、`url` 等明文凭据键名或 `<scheme>://<user>:<pass>@<host>` 字面量，加载器直接拒绝（退出码 `2`）。
4. `mode: "command"`（预留外部只读核验命令适配器）：
   ```ts
   command: {
     executable: string             // 可执行文件（禁止 cmd /c 或 sh -c 任意拼接）
     args: string[]                 // 参数数组
     cwd?: string                   // 相对项目根
     timeoutMs: number              // > 0
     outputSchemaVersion: '1.0'     // 命令 stdout 须输出合法 JSON：{ schemaVersion: "1.0", ok: boolean, observed: unknown, meta?: object }
   }
   ```

### 4.3 `checkpoints` 动态契约（替代硬编码 `ORD-001`）

```ts
export interface CheckpointAssertion {
  id: string                        // 唯一检查点标识，如 "initial_state"、"save_toast"、"reopen_page"、"verify_readback"
  label: string                     // 报告展示名称
  source: 'page' | 'api' | 'verify' // 对应原件 page.json / api.json / verify.json
  jsonPath: string                  // 点分路径，如 "afterReopen.state"、"write.httpStatus"、"observed"
  expected: string | number | boolean
  phaseAExpected?: string | number | boolean  // 可选：仅当 A 阶段复现已知偏离值时用于对照高亮与精确判因
  persistenceCritical: boolean      // true 表示纳入核心持久化联合断言，不可在自愈中删减或弱化
}
```

- `checkpoints.persistenceId`（例如 `"CONSOLE-SETTINGS-001"`）替代原先写死的 `"ORD-001 persistence"`，作为原生断言标识与 `triage` / `heal-guard` / `report` 的唯一锚点。
- `checkpoints.requiredScreenshots`（例如 `["saved", "reopened"]`）动态驱动 `ext-evidence`、`ext-heal-guard` 与 `ext-report` 的截图存在性及原生步骤绑定核查。

### 4.4 完整示例 JSON

#### 示例 A：无数据库、后台控制台 + 前端（`verify.mode: "api-only"`）

```json
{
  "schemaVersion": "1.0",
  "project": {
    "name": "mobile-suite-admin-console",
    "acceptanceId": "CONSOLE-CFG-001",
    "acceptanceVersion": "v1",
    "specPath": ".aiqa/spec/acceptance.md",
    "formalAcceptanceConfirmed": false
  },
  "targets": [
    {
      "id": "admin-web",
      "type": "web",
      "enabled": true,
      "baseUrl": "http://127.0.0.1:4173",
      "headless": true
    },
    {
      "id": "admin-api",
      "type": "api",
      "enabled": true,
      "baseUrl": "http://127.0.0.1:4173"
    },
    {
      "id": "android-client",
      "type": "android",
      "enabled": false,
      "command": {
        "executable": "gradlew.bat",
        "args": [":app:connectedDebugAndroidTest"],
        "timeoutMs": 180000,
        "evidenceFile": "verify.json"
      }
    }
  ],
  "server": {
    "enabled": true,
    "startCommand": ["node", "admin-server/server.mjs"],
    "cwd": ".",
    "baseUrl": "http://127.0.0.1:4173",
    "healthCheck": {
      "url": "http://127.0.0.1:4173/health",
      "expectedStatus": 200,
      "intervalMs": 200,
      "timeoutMs": 10000
    },
    "stopTimeoutMs": 5000,
    "envAllowlist": ["PORT", "NODE_ENV"]
  },
  "verify": {
    "mode": "api-only",
    "apiOnly": {
      "method": "GET",
      "url": "http://127.0.0.1:4173/api/flags/maintenance",
      "expectedStatus": 200,
      "extractPath": "status",
      "freshContext": true
    }
  },
  "budgets": {
    "actionTimeoutMs": 5000,
    "assertionTimeoutMs": 5000,
    "reopenTimeoutMs": 5000,
    "runTimeoutMs": 120000
  },
  "cases": {
    "dir": ".aiqa/cases",
    "include": ["**/*.e2e.ts"],
    "workers": 1,
    "retries": 0
  },
  "security": {
    "allowNonLoopback": false,
    "allowedHosts": ["127.0.0.1", "localhost", "::1"],
    "blockedHostPatterns": ["(^|\\.)prod(\\.|-|$)", "(^|\\.)production(\\.|-|$)", "(^|\\.)live(\\.|-|$)"]
  },
  "checkpoints": {
    "persistenceId": "CONSOLE-CFG-001 persistence",
    "requiredScreenshots": ["saved", "reopened"],
    "assertions": [
      {
        "id": "initial_status",
        "label": "初始开关状态",
        "source": "page",
        "jsonPath": "initial.status",
        "expected": "DISABLED",
        "persistenceCritical": false
      },
      {
        "id": "write_http",
        "label": "保存接口 HTTP",
        "source": "api",
        "jsonPath": "write.httpStatus",
        "expected": 200,
        "persistenceCritical": false
      },
      {
        "id": "save_toast",
        "label": "保存成功提示",
        "source": "page",
        "jsonPath": "toast.text",
        "expected": "保存成功",
        "persistenceCritical": false
      },
      {
        "id": "reopen_page_status",
        "label": "重开后页面状态",
        "source": "page",
        "jsonPath": "reopened.status",
        "expected": "ENABLED",
        "phaseAExpected": "DISABLED",
        "persistenceCritical": true
      },
      {
        "id": "readback_api_status",
        "label": "独立回查 API 状态",
        "source": "verify",
        "jsonPath": "observed",
        "expected": "ENABLED",
        "phaseAExpected": "DISABLED",
        "persistenceCritical": true
      }
    ]
  }
}
```

#### 示例 B：可选只读 PostgreSQL（`verify.mode: "postgres"`，仅环境变量引用）

```json
{
  "schemaVersion": "1.0",
  "project": {
    "name": "admin-console-with-readonly-pg",
    "acceptanceId": "ADMIN-RULE-001",
    "acceptanceVersion": "v1",
    "specPath": ".aiqa/spec/acceptance.md",
    "formalAcceptanceConfirmed": false
  },
  "targets": [
    {
      "id": "admin-web",
      "type": "web",
      "enabled": true,
      "baseUrl": "http://127.0.0.1:8080",
      "headless": true
    }
  ],
  "server": {
    "enabled": false,
    "baseUrl": "http://127.0.0.1:8080"
  },
  "verify": {
    "mode": "postgres",
    "postgres": {
      "connectionEnvVar": "AIQA_VERIFY_PG_URL",
      "query": "SELECT id, status FROM feature_rules WHERE id = $1",
      "params": ["RULE-001"],
      "expectedColumn": "status",
      "requireReadOnlySession": true
    }
  },
  "budgets": {
    "actionTimeoutMs": 5000,
    "assertionTimeoutMs": 5000,
    "reopenTimeoutMs": 5000,
    "runTimeoutMs": 120000
  },
  "cases": {
    "dir": ".aiqa/cases",
    "include": ["**/*.e2e.ts"],
    "workers": 1,
    "retries": 0
  },
  "security": {
    "allowNonLoopback": false,
    "allowedHosts": ["127.0.0.1", "localhost", "::1"]
  },
  "checkpoints": {
    "persistenceId": "ADMIN-RULE-001 persistence",
    "requiredScreenshots": ["saved", "reopened"],
    "assertions": [
      {
        "id": "reopen_page_status",
        "label": "重开后页面状态",
        "source": "page",
        "jsonPath": "reopened.status",
        "expected": "ACTIVE",
        "phaseAExpected": "DRAFT",
        "persistenceCritical": true
      },
      {
        "id": "readonly_pg_status",
        "label": "只读 PostgreSQL 状态",
        "source": "verify",
        "jsonPath": "observed",
        "expected": "ACTIVE",
        "phaseAExpected": "DRAFT",
        "persistenceCritical": true
      }
    ]
  }
}
```

> 运行示例 B 前，用户在本地会话通过环境变量提供只读测试库连接串（例如 `$env:AIQA_VERIFY_PG_URL = "<scheme>://<user>:<pass>@127.0.0.1:5432/<test_db>"`），配置文件与产物中严禁落盘明文凭据；连接非回环地址须额外经过双锁授权。

---

## 5. 动态基线与证据格式

### 5.1 动态基线：`.aiqa/baseline.json` 与 `.aiqa/baselines/`

替代 v0.1 硬编码的 `baseline` / `acceptance` 常量与 `sources()` 9 文件列表，改为项目级动态哈希锁定：

```json
{
  "schemaVersion": "1.0",
  "acceptanceId": "CONSOLE-CFG-001",
  "acceptanceVersion": "v1",
  "frozenAt": "<ISO-8601-UTC>",
  "formalAcceptanceConfirmed": false,
  "configHash": "<sha256>",
  "specHash": "<sha256>",
  "cases": {
    ".aiqa/cases/console-cfg-001.e2e.ts": "<sha256>"
  },
  "bundleHash": "<sha256-of-canonical-sorted-entries>"
}
```

- **`aiqa baseline freeze`**：
  1. 逐级 `lstatSync` + `realpathSync.native` 校验 `aiqa.config.json`、`specPath` 与所有匹配的 `cases` 文件（拒绝 symlink 与路径逃逸）。
  2. 计算各文件 SHA256 与规范化排序后的 `bundleHash`。
  3. 先以 `flag: 'wx'` 写入不可变版本快照 `.aiqa/baselines/<acceptanceId>-<acceptanceVersion>-<bundleHash前8位>.json`（若该版本号已存在不同哈希，拒绝覆盖并提示升版，遵守“另起新版本，保留旧稿”原则）。
  4. 原子更新当前生效指针 `.aiqa/baseline.json`（先写 `.tmp` 再 `renameSync`）。
- **`aiqa baseline verify`**：只读比对当前工作区文件与 `.aiqa/baseline.json`，报告 `added` / `removed` / `modified` 列表与精确退出码（`0` 一致 / `1` 漂移 / `2` 缺失或非法）。

### 5.2 不可变运行原件：`<user-project>/.aiqa/artifacts/<delivery>/<runId>/`

每次 `aiqa run` 生成全新 UUID `runId`，归档后所有文件均受不可变守卫保护：

| 文件 / 目录 | 必填 | 格式与职责 |
| --- | :---: | --- |
| `manifest.json` | 是 | 运行元数据、配置摘要、`baselineHash`、`phase`（`A`/`B`/`single`）、`parent`（B 阶段绑定 A 的 `{ runId, manifest, lifecycle }`）、`verifyMode`、`origin: "live"`、`startedAt`/`endedAt`、`exitCode` 与全部原件的相对路径 SHA256 映射（`wx` 独占创建） |
| `lifecycle.json` | 是 | 生命周期封存回执：`runId`、`environment`（`ready`/`failed`）、`server`（`not-managed`/`stopped`/`failed`）、`browser`（`not-started`/`stopped`/`failed`）、`verifier`（`ready`/`skipped`/`failed`）、`cleanup`（`complete`/`failed`）、`errors`、`injected`、`manifest`（绑定 `manifest.json` SHA256）、`exitCode`、`finishedAt`（`wx` 独占创建） |
| `native/` | 是（web 目标） | `e2e` 原生输出：`native/report.json`、`native/timings.json`、`native/results/**` |
| `page.json` | 是（web 目标） | 由 `aiqa/runtime` 写出的标准化页面检查点（如 `initial`、`toast`、`reopened`、`loaded`、`elapsedMs`） |
| `api.json` | 按需 | 写入接口与查询接口响应摘要（HTTP 状态、方法、脱敏后的路径与体字段，**严禁保存 `Authorization`/`Cookie`/`Set-Cookie`**） |
| `verify.json` | 是 | 统一核验器产物：`{ schemaVersion: "1.0", mode, ok, observed, elapsedMs, readOnlyVerified, meta }`（`api-only` 记录只读 GET 状态与回读值；`reload` 记录重开加载耗时；`postgres` 记录 `actor`、`readonly: "on"` 与行值；`command` 记录命令退出码与回读 JSON） |
| `screenshots/` | 是（web 目标） | 统一截图索引文件 `screenshots/index.json`（记录 `name -> { nativePath, sha256, stepId }`，截图原图保留在 `native/results/**` 中避免重复拷贝，同时保证 `manifest.files` 校验覆盖） |
| `timeout.json` | 仅超时 | 超时阶段、已耗时与配置预算（`limitMs`） |

### 5.3 与 v0.1 `artifacts/` 的兼容与差异

| 维度 | v0.1 内部演示（`artifacts/`） | Phase 6 外部交付（`<user-project>/.aiqa/artifacts/`） |
| --- | --- | --- |
| 锁定方式 | `scripts/evidence.ts` 硬编码 9 文件 `sources()` + `baseline`/`acceptance` 常量 | 动态 `.aiqa/baseline.json`（锁定外部 `config` + `spec` + `cases`） |
| 模式支持 | 仅 `A` / `B` 双版对照 | 支持 `A`、`B` 双版回归与 `single` 单轮证据采集 |
| 核验通道 | 强制嵌入式 PostgreSQL（`db.json`） | 多模式统一 `verify.json`（默认 `api-only`，DB 完全可选） |
| 检查点 | 硬编码 `ORD-001` / `QA-001` / `DRAFT` / `SUBMITTED` | 由 `aiqa.config.json` 的 `checkpoints` 声明驱动 |
| 不可变与防篡改 | `manifest.json` + `lifecycle.json` + `parent` 绑定 + `wx` 写入 + 23 项负例 | 保持同等不可变契约与 `parent` 绑定 + 外部 16 项内存负向自检套件 |
| 相互隔离 | 仓库内置 `demo:*` 行为 100% 不变 | 与 v0.1 完全独立，零耦合 |

---

## 6. 完整 CLI 子命令契约

### 6.1 全局约定

- **全局选项**：
  - `--project <dir>`：外部项目根目录（默认当前工作目录 `.`）。
  - `--config <path>`：配置文件路径（默认 `<project>/aiqa.config.json`）。
  - `--json`：`stdout` 仅输出合法 UTF-8 JSON（顶层必须含 `"schemaVersion": "1.0"`），不混入额外文本。
  - `--help` / `--version`：打印帮助或引擎版本并退出 `0`。
- **统一退出码语义**：
  - `0`：执行成功 / 门禁通过 / 分类匹配期望。
  - `1`：业务检查失败 / 门禁阻断 / 漂移或违规 / 安全策略拒绝。
  - `2`：CLI 参数错误 / 配置文件 Schema 非法 / 前置条件不满足 / 目标缺失。
  - `3`：运行时基础设施故障（浏览器启动失败、被测服务启动或健康检查失败、资源清理失败、IO 异常）。

### 6.2 子命令总览矩阵

| 子命令 | 核心参数 / 选项 | 退出码 `0 / 1 / 2 / 3` | `--json` 核心字段 | 是否写文件（及落盘位置） |
| --- | --- | --- | --- | --- |
| `aiqa init` | `[--verify-mode api-only\|reload\|postgres\|command] [--name <name>] [--force]` | `0` 成功 / `1` 已存在拒覆盖 / `2` 参数错 / `3` IO 错 | `ok, projectDir, createdFiles, skippedFiles, gitignoreAdvice` | **是**：创建 `aiqa.config.json`、`.aiqa/spec/acceptance.md`、示例 `.aiqa/cases/sample.e2e.ts`（`wx` 防覆盖） |
| `aiqa doctor` | `[--strict]` | `0` 全通过 / `1` 存在 `fail`（`--strict` 含 `warn`）/ `2` 参数或配置错 / `3` 探测异常 | `ok, platform, verifyMode, summary, checks[]` | **否**（纯只读） |
| `aiqa baseline freeze` | `[--note <text>]` | `0` 冻结成功 / `1` 版本冲突或安全拒绝 / `2` 配置或用例缺失 / `3` IO 错 | `ok, acceptanceId, acceptanceVersion, bundleHash, archivePath, activePath` | **是**：写 `.aiqa/baselines/<ver>-<hash>.json`（`wx`）与更新 `.aiqa/baseline.json` |
| `aiqa baseline verify` | 无额外必选参数 | `0` 完全一致 / `1` 存在漂移 / `2` 基线缺失或非法 / `3` IO 错 | `ok, bundleHash, expectedBundleHash, added[], removed[], modified[]` | **否**（纯只读） |
| `aiqa run` | `--delivery <id> [--phase A\|B\|single] [--target <id>] [--case <glob>] [--allow-non-loopback]` | `0` 用例通过且清理完成 / `1` 用例失败或安全/基线策略拒绝 / `2` 参数/配置/配对前置错 / `3` 服务/浏览器/核验器/清理故障 | `ok, deliveryId, runId, phase, verifyMode, exitCode, runDir, lifecycle` | **是**：创建 `.aiqa/artifacts/<delivery>/<runId>/**` 与临时 `.aiqa/local/run-<uuid>/`（结束后清除） |
| `aiqa triage` | `<runDir> [--expect <CATEGORY>]` | `0` 分类成功且匹配 `--expect` / `1` 与 `--expect` 不符 / `2` 参数或目录错 / `3` IO 错 | `runDir, deliveryId, runId, phase, category, selfHealable, handoffEligible, reasons[], evidence, nextAction` | **否**（纯只读） |
| `aiqa heal-check` | `<baselineCase> <candidateCase> [--diff]` | `0` 放行 / `1` 拦截违规 / `2` 参数或文件错 / `3` IO 错 | `allowed, unchanged, requiresBaselineReview, baseline, candidate, violations[], allowedChanges[], diff` | **否**（纯只读） |
| `aiqa defect` | `<runDir> [--out <path>]` | `0` 生成成功 / `1` 非 `BUSINESS_PERSISTENCE_DEFECT` 或已存在 / `2` 参数或目录错 / `3` IO 错 | `ok, created, category, runDir, outputPath, refusalReason, reverifyCommand` | **是**：`wx` 写入 `<deliveryDir>/defect-<runId>.md`（拒绝写入任何 `<runId>/**`） |
| `aiqa regress` | `--delivery <id> [--no-history] [--allow-non-loopback]` | `0` 全流水线通过且 `READY_FOR_INDEPENDENT_REVIEW` / `1` 回归失败或门禁阻断 / `2` 前置 A 不满足 / `3` 运行或清理故障 | `deliveryId, ok, exitCode, steps{precheckA, runB, report, negative, triageB, review, history}` | **是**：创建 B 运行目录、`compare-*.html`、`review-*.md`、刷新 `history.{json,md}`（绝不修改 A） |
| `aiqa review` | `--delivery <id> [--candidate <file>] [--skip-negative] [--out <path>]` | `0` `READY_FOR_INDEPENDENT_REVIEW` / `1` `BLOCKED` / `2` 参数或目录错 / `3` IO 错 | `deliveryId, verdict, blockingIssues[], runs, pairCheck, healGuard, negativeSuite, baselineCheck, formalAcceptanceConfirmed, humanSignOff` | **否**（默认纯只读；仅显式 `--out` 时 `wx` 写审核单且禁止写入 `<runId>/**`） |
| `aiqa report` | `--delivery <id> [--out <path>]` | `0` 生成且校验无阻断 / `1` 存在阻断项（仍可生成带阻断标注报告或按策略返回 `1`）/ `2` 参数或目录错 / `3` IO 错 | `ok, deliveryId, mode, outputPath, issues[], checkpoints[]` | **是**：`wx` 写入 `<deliveryDir>/compare-<ts>.html`（A/B）或 `report-<ts>.html`（single） |
| `aiqa history` | `[--stdout-only]` | `0` 成功 / `2` 参数错 / `3` IO 错 | `generatedAt, artifactsDir, summary, deliveries[]` | 默认**是**（原子写 `.aiqa/artifacts/history.{json,md}`）；`--stdout-only` 时**否** |
| `aiqa skills list` | 无必选参数 | `0` 成功 / `2` 参数错 | `engineVersion, items[{kind, name, relativePath, sha256}]` | **否**（纯只读） |
| `aiqa skills install` | `[--agent claude\|codex\|cursor\|generic] [--dest <path>] [--force]` | `0` 安装成功 / `1` 目标存在未授权改动拒绝覆盖 / `2` 参数或路径越界 / `3` IO 错 | `ok, destination, agent, installed[], skipped[], manifestPath` | **是**：复制 `skills/` + `roles/` + `templates/` + `EXTERNAL-CLI.md` + `install-manifest.json` |

### 6.3 关键子命令行为细则

1. **`aiqa doctor` 按配置按需检查**：
   - 始终检查：Node `>= 24.12`、引擎依赖（`e2e` / `@e2e-dev/web`）、`aiqa.config.json` 合法性、安全策略、基线是否存在。
   - 仅当 `targets` 启用 `web` 时检查 Chrome 可执行文件与 CDP 可用性。
   - **仅当 `verify.mode === "postgres"` 时**检查 `pg` 模块与 `connectionEnvVar` 环境变量是否已设置（仅打印变量名，绝不回显值）；当 `verify.mode` 为 `api-only` / `reload` 时，**完全跳过数据库检查**并输出 `db_check: skipped (verify.mode=api-only)`。
   - 当 `targets` 存在 `android` 且 `enabled: true` 时检查 `command.executable` 是否可定位。
2. **`aiqa run` 的 `--phase A|B|single` 语义**：
   - `A`：要求该 `<delivery>` 尚无任何既有运行目录；执行前先通过 `baseline verify`（基线漂移直接退出 `1`）。
   - `B`：要求该 `<delivery>` 恰好存在 1 个已封存且 `cleanup === "complete"` 的 `A` 运行，自动在 `manifest.parent` 中绑定 A 的 `runId`、`manifest` SHA256 与 `lifecycle` SHA256；绝不覆盖 A。
   - `single`：适用于单次回归巡检或无 A/B 对比场景（如验收前冒烟或 `android` 外部命令采样），同样受动态基线与不可变原件约束。
3. **`aiqa review` 与人工签收红线**：
   - 若传入 `--skip-negative`，强制 `verdict = "BLOCKED"`、退出码 `1`，防止跳过负向自检套件。
   - 输出 JSON 固定包含 `"formalAcceptanceConfirmed": false` 与 `"humanSignOff": { "reviewer": null, "decision": null, "formalExpectedConfirmer": null, "signedAt": null }`；Markdown 末尾固定保留四行 `________` 人工填写栏。

---

## 7. 模块拆分与并行实施白名单（Track A / Track B / Track C）

### 7.1 架构分层总览

```mermaid
flowchart TD
  CLI["bin/aiqa.ts (Track C)"]

  subgraph TA["Track A · 配置 / 安全 / 基线 / 预检 / Skills (Mason #1)"]
    SAF["scripts/ext-safety.ts"]
    CFG["scripts/ext-config.ts"]
    BAS["scripts/ext-baseline.ts"]
    DOC["scripts/ext-doctor.ts"]
    SKL["scripts/ext-skills.ts"]
  end

  subgraph TB["Track B · 运行时 / 浏览器 / 多模式核验 / 证据与负例 (Mason #2)"]
    HOOK["scripts/ext-resolve-hook.ts"]
    RT["scripts/ext-runtime.ts"]
    BRW["scripts/ext-browser.ts"]
    VER["scripts/ext-verifier.ts"]
    EVD["scripts/ext-evidence.ts"]
    RUN["scripts/ext-runner.ts"]
  end

  subgraph TC["Track C · 分诊 / 守卫 / 交付闭环 / 报告 / CLI (Donut)"]
    TRI["scripts/ext-triage.ts"]
    HG["scripts/ext-heal-guard.ts"]
    DEF["scripts/ext-defect.ts"]
    RPT["scripts/ext-report.ts"]
    REV["scripts/ext-review.ts"]
    HIS["scripts/ext-history.ts"]
    REG["scripts/ext-regress.ts"]
  end

  CLI --> TA
  CLI --> TB
  CLI --> TC
  TB --> SAF
  TB --> CFG
  TB --> BAS
  TC --> SAF
  TC --> CFG
  TC --> BAS
  TC --> EVD
  TC --> RUN
```

### 7.2 互斥文件白名单与核心导出契约

三个轨道之间**零文件重叠**，各轨道独立编写并运行自己的 `tests/ext-*.test.ts`。为保障并行期零阻塞，所有跨轨调用的最小导出签名锁定如下：

#### Track A（`Mason #1` · 安全护栏 / 配置契约 / 动态基线 / 预检 / Skills）

| 新增文件 | 职责 | 锁定核心导出 | 对应单元测试 |
| --- | --- | --- | --- |
| `scripts/ext-safety.ts` | 路径防穿越与逐级 `lstatSync`+`realpathSync.native`、Windows 保留名拦截、非回环与疑似生产 URL 双锁检查、子进程白名单环境变量构造、凭据脱敏、安全 `wx`/原子写 | `assertSafeSubpath(root, target)`, `assertNoSymlinkChain(target)`, `validateTargetUrl(url, security, allowNonLoopbackFlag)`, `buildIsolatedEnv(env, allowlist)`, `redactText(text)`, `assertNoPlaintextSecrets(obj)`, `writeExclusive(file, content)`, `writeAtomic(file, content)` | `tests/ext-safety.test.ts` |
| `scripts/ext-config.ts` | `aiqa.config.json` 加载、Schema v1.0 校验（预算 `> 0`、4 种 `verify.mode`、明文凭据拒收）、项目脚手架 `init` | `CONFIG_SCHEMA_VERSION`, `loadExternalConfig(projectDir, configPath?)`, `validateExternalConfig(raw)`, `initExternalProject(projectDir, options?)` | `tests/ext-config.test.ts` |
| `scripts/ext-baseline.ts` | `.aiqa/baseline.json` 与 `.aiqa/baselines/` 动态基线冻结与只读校验 | `computeBaseline(projectDir, config)`, `freezeBaseline(projectDir, config, options?)`, `verifyBaseline(projectDir, config)` | `tests/ext-baseline.test.ts` |
| `scripts/ext-doctor.ts` | 外部项目按需环境预检（`api-only`/`reload` 跳过 DB，仅 `postgres` 检查 `connectionEnvVar`） | `runExternalDoctor(projectDir, options?)`, `formatExternalDoctorText(report)` | `tests/ext-doctor.test.ts` |
| `scripts/ext-skills.ts` | 打包内置 `skills/`+`roles/`+`templates/` 的列出、安装、SHA256 防覆盖清单 | `listPackagedSkills(engineRoot?)`, `installProjectSkills(projectDir, options?)` | `tests/ext-skills.test.ts` |

- Track A 独立验证命令：`node --test tests/ext-safety.test.ts tests/ext-config.test.ts tests/ext-baseline.test.ts tests/ext-doctor.test.ts tests/ext-skills.test.ts`

#### Track B（`Mason #2` · 外部运行时 / 浏览器 / 多模式核验器 / 证据与负向自检 / 运行编排）

| 新增文件 | 职责 | 锁定核心导出 | 对应单元测试 |
| --- | --- | --- | --- |
| `scripts/ext-resolve-hook.ts` | Node 24 `module.registerHooks` ESM 钩子，将 `e2e`/`@e2e-dev/web`/`pg`/`aiqa/runtime` 重定向到 `AIQA_ENGINE_ROOT` | 注册副作用钩子（通过 `--import` 加载）及纯函数 `resolveEngineSpecifier(specifier, engineRoot)` | `tests/ext-resolve-hook.test.ts` |
| `scripts/ext-runtime.ts` | 暴露给外部 `.aiqa/cases/*.e2e.ts` 的轻量运行时辅助：安全落盘 `page.json`/`api.json`/`timeout.json`、共享预算 `createBudget(ms)`、脱敏 HTTP 响应记录 | `savePageEvidence(data)`, `saveApiEvidence(data)`, `saveTimeoutEvidence(stage, limitMs)`, `createBudget(limitMs)`, `readExternalContext()` | `tests/ext-resolve-hook.test.ts` |
| `scripts/ext-browser.ts` | 受控无头 Chrome CDP 启动与优雅停机；按 `security.allowedHosts` 动态生成 `--host-resolver-rules`；支持 `chromePath` / `AIQA_CHROME_PATH` / Windows 常见路径探测 | `discoverChromeBinary(configuredPath?, env?)`, `buildHostResolverRules(allowedHosts)`, `launchExternalBrowser(scratchDir, options)` | `tests/ext-runner.test.ts` |
| `scripts/ext-verifier.ts` | 4 模式核验器（`api-only` / `reload` / `postgres` 只读事务+`readonly='on'` / `command` 外部命令）及 `android` 预留命令适配器 | `runVerifier(config, options)`, `runAndroidCommandAdapter(target, runDir, options)`, `assertReadOnlySelectSql(sql)` | `tests/ext-verifier.test.ts` |
| `scripts/ext-evidence.ts` | 外部证据归档、防 symlink 安全巡检、动态 `checkpoints` 校验、A/B 配对校验，以及内存 16 项负向防退化自检套件 | `archiveExternalRun(params)`, `inspectExternalRun(runDir)`, `validateExternalRun(round, config, phase)`, `verifyExternalPair(rounds, config)`, `runExternalNegativeSuite(rounds, config)` | `tests/ext-evidence.test.ts` |
| `scripts/ext-runner.ts` | `aiqa run` 核心编排：基线预检 → 可选 `server.startCommand`+健康检查 → `ext-browser` → 生成临时 `e2e.config.mjs` → 运行 `e2e` CLI → `ext-verifier` → `archiveExternalRun` → 释放资源与清临时目录 → 写 `lifecycle.json` | `runExternalDelivery(projectDir, options)`（支持注入 `spawn`/`browser`/`verifier` 便于离线单测） | `tests/ext-runner.test.ts` |

- Track B 独立验证命令：`node --test tests/ext-resolve-hook.test.ts tests/ext-verifier.test.ts tests/ext-evidence.test.ts tests/ext-runner.test.ts`

#### Track C（`Donut` · 分诊 / 自愈守卫 / 交付闭环 / 外部报告 / 统一 CLI）

| 新增文件 | 职责 | 锁定核心导出 | 对应单元测试 |
| --- | --- | --- | --- |
| `scripts/ext-triage.ts` | 基于动态 `checkpoints` 与 `budgets` 的 9 类确定性失败分类器（支持 `api-only`/`reload`/`postgres`/`command`） | `triageExternalRun(projectDir, runDir, config?)`, `formatExternalTriageText(result)` | `tests/ext-triage.test.ts` |
| `scripts/ext-heal-guard.ts` | 配置驱动 Diff 守卫：禁止 `.skip`/`.only`/`retries`、禁止放宽 `budgets` 超时、禁止删减 `persistenceCritical` 断言与 `requiredScreenshots`、禁止绕过 UI 或篡改 `verify` 通道 | `checkExternalHealGuard(baselineSrc, candidateSrc, config, meta?)`, `checkExternalHealGuardFiles(baselinePath, candidatePath, config)` | `tests/ext-heal-guard.test.ts` |
| `scripts/ext-defect.ts` | 外部缺陷交接单生成（仅 `BUSINESS_PERSISTENCE_DEFECT` 放行，`wx` 写 `<delivery>/defect-<runId>.md`，相对离线证据链接） | `generateExternalDefect(projectDir, runDir, options?)`, `renderExternalDefectMarkdown(triage, inspected, config, outPath?)` | `tests/ext-delivery.test.ts` |
| `scripts/ext-report.ts` | CSP 硬化离线 HTML 报告生成器（A/B 对照 `compare-<ts>.html` 与 `single` 报告 `report-<ts>.html`，动态渲染 `checkpoints` 与截图） | `generateExternalReport(projectDir, delivery, options?)`, `renderExternalReportHtml(model)` | `tests/ext-delivery.test.ts` |
| `scripts/ext-review.ts` | 外部独立只读审核预检：整合 `inspectExternalRun` + `verifyExternalPair` + `triageExternalRun` + 可选 `ext-heal-guard` + `runExternalNegativeSuite`；人工签收字段强制空白/`null` | `runExternalReview(projectDir, delivery, options?)`, `formatExternalReviewMarkdown(report)` | `tests/ext-delivery.test.ts` |
| `scripts/ext-history.ts` | 扫描 `<user-project>/.aiqa/artifacts/` 生成 `history.json` 与 `history.md`（纯只读扫源，原子写索引） | `buildExternalHistoryIndex(projectDir)`, `renderExternalHistoryMarkdown(index)`, `writeExternalHistoryFiles(projectDir)` | `tests/ext-delivery.test.ts` |
| `scripts/ext-regress.ts` | 外部修复后回归编排：核验 A → `runExternalDelivery(phase='B')` → `ext-report` → 负向自检 → `triage B` → `ext-review` → `ext-history` | `runExternalRegression(projectDir, delivery, options?)` | `tests/ext-delivery.test.ts` |
| `bin/aiqa.ts` | 统一 CLI 分发器（14 条子命令、全局 `--project`/`--config`/`--json`、Node 版本守卫、退出码 `0/1/2/3`） | `runCli(argv, io?)`（导出纯调度函数方便单测） | `tests/ext-cli.test.ts` |

- Track C 独立验证命令：`node --test tests/ext-triage.test.ts tests/ext-heal-guard.test.ts tests/ext-delivery.test.ts tests/ext-cli.test.ts`

### 7.3 串行集成收口（三轨合入后单一负责人执行）

1. 按 §2.2 最小化更新 `package.json`（仅增 `"version"`, `"bin"`, `"files"` 与 `aiqa`/`test:ext` 脚本，保留 `"private": true`，**不动 `dependencies` 与 `package-lock.json`**）。
2. 更新 `tsconfig.json` 的 `"include"` 追加 `"bin/**/*.ts"`。
3. 运行全量回归检查：
   - `npm test`（确认既有 152 条单元测试全部通过）
   - `npm run test:ext`（确认 Phase 6 全部新增单元测试通过）
   - `npm run sanitize:check -- --strict`（确认零脱敏错误与警告）
   - 核验 v0.1 不可变 9 文件 SHA256 与 `git diff package-lock.json` 为空
   - 执行 §9 外部临时项目端到端验收测试。

---

## 8. 安全与质量门禁设计

### 8.1 路径防穿越与 Windows Symlink/Junction 链防御

- 所有读取与写入（配置、基线、用例、证据、Skills 安装、报告输出）均经过 `ext-safety.ts`：
  1. 校验标识符白名单（`deliveryId`: `/^[a-z][a-z0-9_-]{0,30}$/`，`runId`: `/^[a-f0-9-]{36}$/`），拒绝 `..`、盘符跳跃与 Windows 保留设备名（`CON`/`PRN`/`AUX`/`NUL`/`COM1..9`/`LPT1..9`）。
  2. 复用并扩展 `scripts/triage.ts` 的逐级 `lstatSync` + `realpathSync.native` 校验，沿途任意目录或文件为符号链接/Junction 一律拒收。
  3. 输出守卫（`guardOutput`）：拒绝任何命令向已存在的 `<runId>/**` 原件目录写入，所有不可变原件与衍生报告采用 `flag: 'wx'` 独占创建，避免覆盖首败或跟链写入。

### 8.2 非回环与疑似生产环境双锁保护

- **默认拒绝非回环 URL**：仅 `127.0.0.1`、`localhost`、`[::1]` 默认放行（包括 `targets[].baseUrl`、`server.baseUrl`、`verify.apiOnly.url` 及 `verify.postgres` 解析出的数据库主机）。
- **双锁放行**：访问非回环测试环境必须同时满足：
  1. `aiqa.config.json` 中显式设置 `security.allowNonLoopback: true` 且目标主机位于 `security.allowedHosts` 精确白名单内；
  2. 运行时 CLI 显式传入 `--allow-non-loopback`。
- **疑似生产域名二次阻断**：匹配 `security.blockedHostPatterns`（默认拦截 `prod`/`production`/`live` 段）时直接以退出码 `1` 拒绝执行。
- **浏览器出网隔离**：`ext-browser.ts` 动态构造 `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE <authorizedHosts>`，阻止被测页面在自动化运行期间向未授权外网发请求。

### 8.3 进程环境隔离与凭据脱敏

- **子进程环境白名单**：启动被测服务（`server.startCommand`）、`e2e` 执行器或 `verify.mode: "command"` 时，仅透传系统运行最小必需变量（`PATH`/`SYSTEMROOT`/`TEMP`/`TMP`/`COMSPEC`/`WINDIR` 等）与 `server.envAllowlist` 中显式声明的变量；**严禁透传 `verify.postgres.connectionEnvVar`、`PG*`、`DATABASE_URL`、`DB_URL`、`GIT_DIR`、`GIT_WORK_TREE`**。
- **明文凭据零落盘**：
  - `ext-config.ts` 调用 `scripts/sanitize-check.ts` 的 `scanContent` 检查配置原始内容，发现连接串凭据、Token、私钥或本机用户绝对路径直接拒收（退出码 `2`）。
  - `api.json` 归档时自动剥离 `authorization`、`cookie`、`set-cookie`、`x-api-key` 等敏感请求/响应头。
  - 所有异常日志、CLI 报错、自愈 diff、缺陷单与 HTML 报告均经 `redactText()` 脱敏（保留结构化 `runId`/SHA256，遮蔽 URL userinfo、Bearer/Basic、Token 与密码键值）。
  - HTML 报告强制内嵌 CSP：`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' file:">` 并对全部动态文本做 HTML 实体转义。

### 8.4 外部内存负向自检套件（`runExternalNegativeSuite`）

`aiqa review` 与 `aiqa regress` 内置只读内存负向自检套件（仅修改深拷贝 `structuredClone` 对象，**绝不改写磁盘原件**），至少验证以下 16 类退化样本全部被 `validateExternalRun` / `verifyExternalPair` 阻断（`BLOCK`）：

1. 缺失 `verify.json`（缺核心核验原件）
2. 缺失 `page.json`（web 目标缺页面原件）
3. `manifest.files` 文件哈希篡改
4. `manifest.files` 注入 `..` 路径逃逸
5. `origin` 改为非 `live`（回填产物）
6. `baselineHash` 与当前 `.aiqa/baseline.json` 不一致（未审批基线漂移）
7. 原生用例 `skipped > 0`
8. 原生用例零执行（`results = []`）
9. 缺失 `checkpoints.requiredScreenshots` 指定截图或步骤绑定断裂
10. 存在 `timeout.json` 或 `page.elapsedMs > budgets.reopenTimeoutMs`
11. `lifecycle.cleanup !== "complete"`
12. `lifecycle.environment !== "ready"` 或 `lifecycle.injected === true`
13. `verify.mode === "postgres"` 时 `verify.json.readOnlyVerified !== true`（仅 PG 模式激活；非 PG 模式替换为校验 `verify.json.mode !== config.verify.mode` 篡改阻断）
14. A/B 跨轮配对（`B.manifest.parent.runId !== A.manifest.runId`）
15. A 尚未清理完成即启动 B（`A.lifecycle.finishedAt > B.manifest.startedAt`）
16. 重复原生运行 ID（`A.native.run.id === B.native.run.id`）或多余轮次（`rounds.length !== 2`）

### 8.5 独立只读审核与人工签收边界

- `aiqa review` 必须在非作者独立只读会话中执行；输出 `verdict` 仅限 `READY_FOR_INDEPENDENT_REVIEW` 或 `BLOCKED`。
- `formalAcceptanceConfirmed` 由人工流程掌控；所有机器生成的计划、审核单与 JSON 报告中，人工签收/确认字段强制保持 `null` 或 `________`，严禁 AI 代填姓名、日期或签收结论。

---

## 9. 端到端验收测试方案（仓库外临时项目目录）

验收目标：证明终端用户**不克隆 AIQA-Factory、不配置任何数据库、不在目标项目执行 `npm install`**，即可使用独立安装的 `aiqa` CLI 对一个模拟“后台控制台 + 前端”的外部项目完成完整 A/B 缺陷复现、缺陷交接、修复回归、负向自检与只读审核闭环。

### 9.1 外部模拟项目构造（位于仓库外 `<temp-root>/admin-console-e2e/`）

创建完全独立于 `AIQA-Factory` 的临时目录 `<temp-root>/admin-console-e2e/`，仅含 1 个零依赖 Node HTTP 服务 `server.mjs`（同时提供后台控制台 HTML 前端与 REST API，**零数据库**，使用内存状态模拟配置开关）：

- `GET /`：渲染最小后台控制台页面（含 `data-testid="status"`、按钮“开启维护模式”、提示 `data-testid="toast"`、按钮“刷新校验”）。
- `POST /api/flags/maintenance`：
  - **版本 A（故障态）**：返回 HTTP `200` 与 `{ "ok": true, "message": "保存成功" }`，前端弹出“保存成功”，但服务端故意丢弃状态更新（内存中仍为 `DISABLED`）。
  - **版本 B（修复态）**：正确将状态更新为 `ENABLED` 并返回 HTTP `200` 与 `{ "ok": true, "message": "保存成功" }`。
- `GET /api/flags/maintenance`：独立只读回查接口，返回 `{ "status": currentStatus }`（A 为 `DISABLED`，B 为 `ENABLED`）。
- `GET /health`：返回 HTTP `200`。

### 9.2 可执行验收步骤与预期退出码（Windows PowerShell 5.1）

> 约定：以下命令逐行执行，每次检查 `$LASTEXITCODE`，不使用 `&&`/`||`。

| 步骤 | 执行命令（PowerShell 5.1） | 预期退出码 | 关键验证点 |
| :---: | --- | :---: | --- |
| 1 | `npm pack`（在引擎仓库根） | `0` | 生成 `.tgz`；`git diff package-lock.json` 为空 |
| 2 | `npm install -g .\<tgz>` | `0` | 全局 `aiqa --version` 输出 `0.2.0` |
| 3 | `aiqa init --project <extDir> --verify-mode api-only --name admin-console-e2e` | `0` | 生成 `<extDir>/aiqa.config.json`、`.aiqa/spec/acceptance.md`、示例用例；零数据库字段 |
| 4 | `aiqa skills install --project <extDir>` | `0` | 安装到 `<extDir>/.aiqa/skills/` 并生成 `install-manifest.json` |
| 5 | 写入 `server.mjs` 与 `.aiqa/cases/maintenance.e2e.ts`（配置 `verify.mode: "api-only"`）并执行 `aiqa doctor --project <extDir> --json` | `0` | `ok: true`；`verifyMode: "api-only"`；明确跳过数据库检查 |
| 6 | `aiqa baseline freeze --project <extDir> --json` 后执行 `aiqa baseline verify --project <extDir> --json` | `0` / `0` | 生成 `.aiqa/baseline.json` 与 `.aiqa/baselines/*.json`；校验一致 |
| 7 | **Phase A（故障服务）**：`aiqa run --project <extDir> --delivery rel1 --phase A --json` | `1` | 原生断言精准失败（UI 提示保存成功且 POST 200，但重开页面与独立回查 API 均为 `DISABLED`）；`lifecycle.cleanup === "complete"`；临时 `.aiqa/local/run-*` 已清理 |
| 8 | `aiqa triage --project <extDir> <runDirA> --expect BUSINESS_PERSISTENCE_DEFECT --json` | `0` | `category: "BUSINESS_PERSISTENCE_DEFECT"`、`handoffEligible: true` |
| 9 | `aiqa defect --project <extDir> <runDirA> --json` | `0` | 生成 `<extDir>/.aiqa/artifacts/rel1/defect-<runIdA>.md`；再次执行同类命令返回 `1`（拒绝覆盖） |
| 10 | **最小修复后端**（仅修改 `server.mjs` 使 `POST` 持久化为 `ENABLED`，不触碰 `.aiqa/` 与 `runDirA`） | — | `aiqa baseline verify --project <extDir>` 仍退出 `0` |
| 11 | **Phase B 自动回归**：`aiqa regress --project <extDir> --delivery rel1 --json` | `0` | 生成 B 运行目录（绑定 A `parent`）、`compare-*.html`、`review-*.md`、`history.{json,md}`；内存 16 项负例全 `BLOCK`；A 目录字节哈希零变化 |
| 12 | **独立只读审核预检**：`aiqa review --project <extDir> --delivery rel1 --json` | `0` | `verdict: "READY_FOR_INDEPENDENT_REVIEW"`、`formalAcceptanceConfirmed: false`、`humanSignOff` 四字段全为 `null` |
| 13 | **安全与门禁负向验证**（4 项）：<br>a) 非回环 URL 未加双锁运行 `aiqa run`<br>b) 配置写入明文凭据运行 `aiqa doctor`<br>c) 弱化断言候选用例运行 `aiqa heal-check`<br>d) `aiqa review --delivery rel1 --skip-negative` | `1`<br>`2`<br>`1`<br>`1` | 全部按门禁阻断，且错误信息经脱敏不泄露敏感值 |
| 14 | **引擎基线零破坏回验**（在引擎仓库）：<br>`npm test`<br>`npm run test:ext`<br>`npm run sanitize:check -- --strict` | `0`<br>`0`<br>`0` | 现有 152 条 + Phase 6 新增全绿；脱敏零错误零警告；v0.1 9 个锁定文件 SHA256 零变动 |

---

## 10. 风险与待协调项

1. **包发布边界**：集成收口默认保持 `"private": true` 与现有包名，待仓库所有者确认公开发布时机与最终 npm 包名后再解除 `private` 执行 `npm publish`。
2. **Android 端后续演进**：Phase 6 MVP 已在 Schema 与 `ext-verifier.ts` 中预留 `type: "android"` 外部命令适配器接口；若用户后续需要内置 ADB/Maestro 截图与日志采集，可在 Phase 6.x 独立增量扩展而不破坏现有 `aiqa.config.json` v1.0 契约。
3. **跨平台 Chrome 路径**：Windows x64 自动探测标准 Chrome/Edge 路径并支持 `chromePath` / `AIQA_CHROME_PATH`；非 Windows 平台由 `aiqa doctor` 明确提示配置 `AIQA_CHROME_PATH`，不静默失败。
