# 贡献规范

感谢关注 AIQA-Factory。在提交修改前，请阅读本规范以及 [技术架构](docs/architecture.md)、[开发规范](docs/dev-conventions.md) 与 [安全说明](SECURITY.md)。

## 1. 本地环境搭建

- 操作系统：Windows x64（普通用户），PowerShell 5.1。
- 运行时：Node.js `>= 24.12`、npm `9.8.1`、系统安装 Google Chrome 稳定版（标准路径 `C:/Program Files/Google/Chrome/Application/chrome.exe`）。
- 克隆后在 `<repo-root>` 逐行执行（避免在 PowerShell 5.1 中使用 `&&`）：

```powershell
chcp 65001
[Console]::OutputEncoding = [Text.Encoding]::UTF8
npm ci --registry=https://registry.npmjs.org --no-audit --no-fund
npm run doctor
npm test
```

## 2. 开发约定

- **零新增 npm 依赖**：`package.json` 的 `dependencies` 与 `package-lock.json` 处于冻结状态。优先使用 Node 内置模块（统一 `node:` 前缀）与现有上游能力；确需变更依赖须事先说明原因、安全与离线影响，并由仓库所有者批准。
- **原生可擦除 TypeScript（ESM）**：
  - 仅使用可擦除语法（`interface`、`type`、`import type`、类型注解、`as`）；禁止 `enum`、`namespace`、构造函数参数属性与装饰器。
  - 相对导入必须显式带 `.ts` 扩展名（如 `import { inspect } from './evidence.ts'`）。
  - 仓库未安装 `@types/node`，避免使用全局 `NodeJS.*` 命名空间。
  - CLI 脚本以 `pathToFileURL(process.argv[1]).href === import.meta.url` 守卫主入口，导出纯函数供复用与 `node:test` 单测。
- **编码与换行**：全仓库 UTF-8（无 BOM）+ 纯 LF（`\n`），与 `.gitattributes` 保持一致。
- **跨平台与无注入**：使用 `node:path`、`node:fs`、`execFileSync`/`spawnSync`，避免 shell 拼接注入或 bash 专用语法；兼容 Windows `.cmd`/`.exe` 并在非 Windows 平台明确提示边界。
- **隐私与脱敏**：文档、示例与测试夹具中严禁出现真实密钥、私人邮箱、内网 IP、本机用户绝对路径（如用户目录路径，请改用 `<repo-root>` 等占位符）、虚构人名/日期或已签收标记。单测中的脱敏检测样本通过字符串拼接构造，避免触发自身误报。

## 3. 基线不可变原则

以下 9 个 v0.1 基线文件被 `scripts/evidence.ts` 的 `sources()` 实时计算 SHA256（其中前两项同时被常量硬编码锁定），**常规 PR 严禁修改**：

- `examples/orders/ORD-001.e2e.ts`（`baseline` 锁定）
- `spec/acceptance.md`（`acceptance` 锁定）
- `examples/orders/app.ts`
- `e2e.config.ts`
- `package-lock.json`
- `scripts/database.ts`
- `scripts/env.ts`
- `scripts/chrome.ts`
- `scripts/evidence.ts`

同时保持 `scripts/compare.ts` 与 `scripts/negative.ts` 的现有 CLI 行为和退出码不变，绝不修改任何已归档的 `artifacts/<delivery>/<runId>/**` 历史原件。若业务或标准确需演进，须保留旧稿、另起新版本、经独立审核与仓库所有者确认后再调整基线。

## 4. 提交流程与 Worktree 隔离

1. 建议使用隔离分支或安全 Worktree 开发：
   ```powershell
   npm run worktree -- create <worktree-name>
   ```
   默认安全根目录为 `<repo-root>/.local/worktrees/<worktree-name>`，受保护分支（`main`、`master`、`HEAD`）将被拒绝直接改动。
2. 保持原子提交：规范/文档、脚本功能、单元测试与业务修复分别提交，避免把无关格式化或运行产物混入 PR。
3. 提交前确认 `git status` 不包含 `node_modules/`、`artifacts/`、`.local/`、`.e2e/`、`.env` 或临时日志文件。
4. 禁止提交伪造的审核通过记录、预填的人工签收栏或虚构的日期/姓名。

## 5. PR 前必过门禁

在发起合并或评审前，请在 `<repo-root>` 逐行运行以下门禁并附真实退出码（全部要求退出码 `0`，其中 `demo:broken` 预期业务复现退出码 `1`）：

```powershell
npm test
npm run doctor
npm run sanitize:check
npm run demo:broken -- prcheck
$LASTEXITCODE  # 预期 1，且原生 ASSERTION_FAILED 命中 ORD-001 persistence 三处 DRAFT
npm run demo:fixed -- prcheck
$LASTEXITCODE  # 预期 0
npm run demo:report -- prcheck
npm run demo:negative -- prcheck
npm run demo:clean
```

说明：
- 涉及正式开源发布清点时，使用 `npm run sanitize:check -- --strict` 将 `warn` 一并作为阻断项复核（`templates/defect-example.md` 中的历史内部任务标识已按仓库所有者确认完成脱敏）。
- 每轮 v0.1 基线回归使用**全新的 `delivery` 名称**（如 `prcheck` 已被占用则换新名），不要覆盖既有交付目录。
- `tests/*.test.ts` 仅允许使用 `os.tmpdir()` 创建临时夹具并及时清理，禁止污染 `.local/` 或 `artifacts/`。

## 6. 许可证声明

本仓库已采用 [MIT License](LICENSE)（`Copyright (c) 2026 Xouer`）。向本仓库提交的贡献（PR / 补丁等）默认按 MIT 协议授权与贡献。
