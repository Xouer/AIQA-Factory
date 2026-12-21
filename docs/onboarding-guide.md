# 新项目接入指南（Phase 5）

本指南面向首次接触 AIQA-Factory 的开发者，说明如何将这套“隔离环境 + 最小权限 DB + 原生 `e2e` + 强证据闭环 + 人工签收”脚手架适配到你自己的 **Web 应用 + PostgreSQL** 项目。

> **重要前提**：先保留并跑通内置 `ORD-001/v1` 演示基线，再在独立分支或 Worktree（`npm run worktree -- create adopt-<app>`）中按本指南接入新项目。**不要直接在未备份基线的情况下覆盖 `spec/acceptance.md` 或 `examples/orders/*`。**

## 1. 环境准备与基线冒烟验证

在 `<repo-root>` 的 PowerShell 5.1 中逐行执行（避免使用 `&&`）：

```powershell
chcp 65001
[Console]::OutputEncoding = [Text.Encoding]::UTF8
npm ci --registry=https://registry.npmjs.org --no-audit --no-fund
npm run doctor
npm run demo:broken -- baselinecheck
$LASTEXITCODE  # 预期 1（命中 ORD-001 persistence 三处 DRAFT）
npm run demo:fixed -- baselinecheck
$LASTEXITCODE  # 预期 0
npm run demo:report -- baselinecheck
npm run demo:negative -- baselinecheck
npm run demo:clean
```

确认以下能力在当前机器工作正常：
- Node `>= 24.12` 原生执行 `.ts` 与 `node:test`。
- 嵌入式 PostgreSQL 17.12（`@embedded-postgres/windows-x64`）与无头 Chrome CDP（`C:/Program Files/Google/Chrome/Application/chrome.exe`）可独立启停。
- `evidence` 只读账号 `UPDATE` 与 `app` 账号 `DELETE` 均被 `42501` 拒绝。

> 非 Windows 平台当前需自行适配 `scripts/database.ts`（PG 二进制来源）与 `scripts/chrome.ts`（Chrome 路径）；`npm run doctor` 会显式输出平台限制 `warn`。

## 2. 替换被测服务（SUT）

参照 [examples/orders/app.ts](../examples/orders/app.ts)，将你的 Web 服务（或最小可测子应用）封装为可按回环随机端口启动的本地实例：

1. **只绑定 `127.0.0.1:0`**：由系统分配随机端口，启动后通过 `http://127.0.0.1:<port>` 暴露给 `e2e.config.ts`。
2. **禁止继承外部数据库环境变量**：服务只能接收隔离启动器注入的 `app` 连接客户端（最小读写权限），不得读取宿主机 `.env`、`PG*`、`DATABASE_URL`、`DB_URL`。
3. **关闭响应缓存与校验来源**：返回 `Cache-Control: no-store`，写接口校验回环 `Origin`。
4. **不内置测试开关到测试用例**：如需构造“缺陷版 A / 修复版 B”对照，使用两个真实代码提交（或隔离启动参数），测试脚本自身绝不接收业务分支开关。
5. **优雅关闭**：向 `cleanup` 钩子注册 `server.close()` 与 `server.closeAllConnections()`，避免端口泄漏。

## 3. 配置种子与只读数据库角色（验证 `42501`）

在不破坏 v0.1 `scripts/database.ts` 的前提下，复用 [docs/architecture.md](architecture.md) §5.3 定义的 `SeedDefinition` 接口，通过 `scripts/db-admin.ts` 注册并静态校验新项目种子：

```ts
import type { SeedDefinition } from './db-admin.ts'

export const myProjectSeed: SeedDefinition = {
  id: 'my-domain/v1',
  description: 'Synthetic fixture for <MY_ACCEPTANCE_ID>',
  databaseName: 'aiqa_test',
  ddl: [
    'CREATE TABLE items (id text PRIMARY KEY, state text NOT NULL)',
  ],
  fixtures: [
    "INSERT INTO items VALUES ('SYN-001', 'DRAFT')",
  ],
  grants: [
    'GRANT SELECT ON items TO evidence, app',
    'GRANT UPDATE(state) ON items TO app',
  ],
  privilegeChecks: [
    { role: 'evidence', sql: 'UPDATE items SET state=state WHERE false', expectedCode: '42501', inReadWriteTx: true },
    { role: 'app', sql: 'DELETE FROM items WHERE false', expectedCode: '42501' },
  ],
}
```

接入校验要点：
1. **角色分离**：`seed` 仅建库/建表/造数；`app` 仅获业务必需的最小写权限（如 `UPDATE(state)`）；`evidence` 必须设置 `default_transaction_read_only=on` 且仅授 `SELECT`。
2. **双角色 `42501` 探针**：`privilegeChecks` 必须同时覆盖 `evidence`（在 `BEGIN READ WRITE` 事务内尝试写操作被拒 `42501`）与 `app`（越权 `DELETE` 或非授权列修改被拒 `42501`）。
3. **静态校验**：通过 `npm run db:admin -- list-seeds` 与 `npm run db:admin -- verify-seed <seedId>` 验证定义安全合规（退出码 `0`）。
4. **合成数据红线**：种子仅允许合成标识（如 `SYN-001`），严禁导出或脱敏不全的真实生产数据。

## 4. 编写新项目原生 `e2e` 用例

遵循 [docs/test-authoring-guide.md](test-authoring-guide.md) 编写 `<domain>/<ACCEPTANCE_ID>.e2e.ts`：

1. **导入规范**：`import { test } from '@e2e-dev/web'`、`import { expect } from 'e2e'`、`import { writeFileSync } from 'node:fs'`、`import pg from 'pg'`；禁止第三方断言库与自造 runner。
2. **定位器优先级**：交互按钮用 `getByRole`，状态/字段用 `getByTestId`，禁止脆弱 CSS/XPath。
3. **Listen-Before-Action**：所有由 UI 触发的写入与重开查询请求，必须用 `Promise.all` 在点击前挂载 `browser.waitForResponse`；重开 GET 须等待完整 `await r.body()`。
4. **共享单一总超时预算**：重开响应、加载完成、主键匹配与页面读取共享同一个 `5000ms` 单调时钟预算（`performance.now()` + `remaining()`），超时写入 `timeout.json` 并抛出异常。
5. **白名单 JSON 独占写入**：用 `{ flag: 'wx' }` 仅记录必要非敏感字段（`initial.json`、`post.json`、`toast.json`、`query.json`、`page.json`、`db.json`），并调用 `app.screenshot('saved')` / `app.screenshot('reopened')`。
6. **`evidence` 只读 DB 与三方常量断言**：连接 `JSON.parse(process.env.AIQA_READ)`，校验 `host` / `database` / `user === 'evidence'`，查询并返回 `current_user AS actor, current_setting('transaction_read_only') AS readonly`，再把 `page`、`query`、`database` 一次性与冻结预期常量比对。
7. **禁止项**：禁用 `.skip` / `.only`、`retries > 0`、绕过 UI 直调接口、读取业务开关或自比恒真断言。

若后续只因定位器/等待竞态需要调整用例，先通过自愈守卫验证：
```powershell
npm run heal:check -- <baseline.e2e.ts> <candidate.e2e.ts> --diff
```

## 5. 更新验收标准与哈希基线

接入新项目时，请按版本隔离方式建立你自己的验收标准与基线校验（不要原地篡改 `ORD-001/v1`）：

1. **编写并确认新验收标准**：基于 [templates/plan.md](../templates/plan.md) 与 [docs/acceptance-spec.md](acceptance-spec.md) 新增标准文件（例如 `spec/<ACCEPTANCE_ID>-v1.md`），写清种子版本、初始态、UI 动作、提示与 HTTP、超时预算与三方预期。
2. **人工预期确认与冻结**：正式验收前必须由人类负责人在 [templates/acceptance-signoff.md](../templates/acceptance-signoff.md) 完成预期确认并冻结版本；未确认前保持“正式执行禁用”。
3. **更新运行与校验基线**：在新项目分支/适配层中同步：
   - `e2e.config.ts` 的 `tests` 指向新用例（保留 `workers: 1`、`retries: 0`、`actionTimeout: 5000`、`assertionTimeout: 5000`）；
   - `scripts/evidence.ts`（或项目等价校验层）中的 `script`、`baseline`（新用例 SHA256）、`acceptance`（新标准 SHA256）、`sources()` 监控文件集合以及 `verifySteps()` 的预期步骤序列与检查点名称；
   - `scripts/negative.ts`（或项目等价负例套件）中的弱化/乱序/缺证篡改规则，确保仍能阻断全部负例；
   - 同步适配 `scripts/triage.ts`、`scripts/heal-guard.ts` 与 `scripts/compare.ts` 中绑定 `ORD-001/v1` / `QA-001` 的检查点常量。
4. **保持 UTF-8 + LF**：任何换行符变更（LF → CRLF）都会改变 SHA256，提交前务必核对 `.gitattributes`。

## 6. 跑通首轮 A/B、负例校验与人工审阅

完成上述适配后，按标准闭环验证新项目：

```powershell
# 1. 环境与脱敏自检
npm run doctor -- --strict
npm run db:audit
npm run sanitize:check

# 2. 首轮故障复现 A（确认预期缺陷可被稳定抓到）
npm run demo:broken -- firstpair
$LASTEXITCODE  # 预期 1
npm run triage -- artifacts/firstpair/<runId-A> --json
# 仅当分类为业务持久化缺陷时生成交接单：
npm run defect -- artifacts/firstpair/<runId-A>

# 3. 修复后回归 B、对照、23 项负例、审核预检与全局索引
npm run regress -- firstpair
$LASTEXITCODE  # 预期 0（READY_FOR_INDEPENDENT_REVIEW）

# 4. 清理临时目录并确认无孤儿 PG
npm run demo:clean
npm run db:audit
```

最后一步（不可省略）：
1. 开启**非作者独立只读会话**，按 [skills/review/SKILL.md](../skills/review/SKILL.md) 执行 `npm run review:check -- firstpair --json`，逐项交叉核查源码 diff、截图、步骤时序、`query.json`、`db.json` 与 `lifecycle.json`。
2. 审核无阻塞项后，将离线对照报告 `artifacts/firstpair/compare-*.html` 与审核单提交人类负责人，由人类在 [templates/acceptance-signoff.md](../templates/acceptance-signoff.md) 中决定签收或退回。
