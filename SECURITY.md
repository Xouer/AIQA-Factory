# 安全说明

AIQA-Factory 设计为本地隔离运行的 AI QA 工程脚手架，聚焦合成测试数据、最小权限验证与强证据审计。使用、二次开发或公开发布前，请遵守以下安全边界。

## 1. 本地隔离边界

- **回环网络隔离**：演示服务与嵌入式 PostgreSQL 17.12 均仅监听 `127.0.0.1` 随机端口；无头 Chrome 启动时启用 `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1` 并禁用同步、扩展与后台联网。
- **独立临时目录**：每次运行在 `<repo-root>/.local/run-<uuid>/` 下创建独立数据目录与浏览器 profile，运行前校验非符号链接；归档完成后停库并清理。
- **Worktree 路径守卫**：`scripts/worktree.ts` 强制限定目录在 `<repo-root>/.local/worktrees/` 内，校验名称正则、拒绝符号链接逃逸与受保护分支（`main`、`master`、`HEAD`），拒绝删除脏树或存在活跃 `postmaster.pid` 的工作树。
- **遥测关闭**：调用原生 `e2e` 时强制注入 `E2E_TELEMETRY_DISABLED=1`，不向外部发送运行遥测。
- **进程归属校验**：停库前核对 `.local/run-<uuid>` 路径、非符号链接、`postmaster.pid`、`postmaster.opts` 中的 `cluster_name` 随机令牌、端口与 PID。归属不明时保留现场，严禁全局杀进程。`scripts/db-admin.ts` 的 `audit` 仅做只读巡检。
- **演示与正式分离**：检测到 `AIQA_FORMAL` 环境变量时，本地演示入口立即拒绝执行；切勿将本演示应用或默认配置用于生产环境或真实用户数据。
- **故障注入禁用交付**：`AIQA_FAULT`（`start` / `cleanup`）仅用于本地验证异常处理链路，任何带 `injected: true` 的运行都会被审核与分诊流程阻断。

## 2. 凭证与环境变量拒继承原则

- `scripts/database.ts` 的 `isolated()` 在启动前拒绝继承任何外部数据库环境变量：`PG*`、`DATABASE_URL`、`DB_URL`。发现即报错终止（诊断输出仅打印变量名，不打印变量值）。
- 每次运行动态生成 3 个独立的随机 SCRAM 临时密码（`seed` / `app` / `evidence`），初始化文件 `pw` 在 `initdb` 完成后于 `finally` 中立即删除，不写入日志或白名单证据。
- 子进程执行原生 `e2e` 时仅透传最小系统白名单变量与本次临时连接参数，不加载外部 `.env`。`.gitignore` 已屏蔽 `.env`、`artifacts/`、`.local/`、`.e2e/` 与 `node_modules/`。

## 3. 最小权限与 `42501` 只读约束

- **`seed` 角色**：仅在初始化阶段建库、建表、造数与授权，不交由被测服务或测试用例使用。
- **`app` 角色**：仅授予 `SELECT` 与 `UPDATE(state)`；每次运行启动前实测 `DELETE` 被数据库以 SQLSTATE `42501` 拒绝。
- **`evidence` 角色**：配置 `default_transaction_read_only=on`，仅授予 `SELECT`；每次运行启动前在 `BEGIN READ WRITE` 事务内实测 `UPDATE` 被数据库以 SQLSTATE `42501` 拒绝。
- 测试用例运行时自证 `current_user === 'evidence'` 与 `current_setting('transaction_read_only') === 'on'`，确保只读校验不可被悄悄降级为应用写账号。
- 接入自定义种子时（见 [docs/onboarding-guide.md](docs/onboarding-guide.md)），`db:admin` 的 `verify-seed` 会静态校验权限探针是否同时覆盖 `evidence` 与 `app` 的 `42501` 拒绝检查。

## 4. 脱敏检查流程

公开发布或提交 PR 前，执行仓库脱敏扫描：

```powershell
npm run sanitize:check
npm run sanitize:check -- --strict
```

扫描覆盖 `git ls-files` 跟踪文件（非 Git 环境回退为安全遍历），检查以下 5 类规则，且输出 `excerpt` 自动对敏感值中段掩码：

| 规则 ID | 级别 | 检查内容 |
| --- | --- | --- |
| `SECRET_TOKEN` | `error` | 访问令牌、API Key、PEM 私钥头、非回环带凭据连接串 |
| `LOCAL_ABSOLUTE_PATH` | `error` | 本机用户绝对路径（允许文档占位符及系统 Chrome 固定路径） |
| `SENSITIVE_TRACKED_FILE` | `error` | 被误跟踪的 `.env`（排除 `.env.example`）、`*.pem`、`*.key`、`artifacts/*`、`.local/*` |
| `PERSONAL_EMAIL` | `warn`（`--strict` 阻断） | 私人邮箱（排除示例与 noreply 占位域） |
| `INTERNAL_TASK_OR_HOST_ID` | `warn`（`--strict` 阻断） | 内部编排任务 ID 与 RFC1918 内网 IP（排除 `127.0.0.1`） |

> **已脱敏记录**：`templates/defect-example.md` 中的历史内部任务标识已按仓库所有者确认完成脱敏。

## 5. 证据与哈希安全边界

- 任何自动脚本不得改写已封存的 `artifacts/<delivery>/<runId>/**` 原件；缺陷单、审核单与脱敏报告均不得泄露连接密码或完整令牌。
- **SHA256 并非防篡改数字签名**：清单摘要仅证明文件字节与归档时一致。高信任场景须结合只读仓库快照、独立非作者会话核查与人类正式签收。
- 在分发离线证据目录（`artifacts/<delivery>/`）前，请人工确认截图、原生报告与白名单 JSON 中不包含真实隐私数据或未脱敏敏感字段。

## 6. 漏洞反馈

> **占位说明**：本仓库尚未公开正式安全联系邮箱，请勿向公开 Issue 或 PR 提交敏感漏洞详情、真实凭证或未脱敏日志。

仓库公开发布前，请由仓库所有者补充以下安全报告渠道之一：
- **推荐**：启用 GitHub Repository Security Advisories（私密漏洞通报通道）；
- **备选**：指定仓库所有者审核通过的专用安全联系地址 `<security-contact>` 与预期响应时限 `<response-sla>`。

报告漏洞时建议附带：受影响的模块/提交、最小复现步骤、潜在影响与（可选）修复建议；请先移除任何个人路径、密钥或真实数据。
