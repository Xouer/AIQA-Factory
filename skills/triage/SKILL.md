---
name: triage
description: 使用确定性分类器区分假成功、环境故障、超时、证据损坏与脚本问题，约束自愈范围并生成缺陷交接单。
---

# Triage Skill（对应角色：测试工程师 AI）

参考角色定义：[roles/qa-engineer.md](../../roles/qa-engineer.md)；交接规范：[docs/coding-agent-handoff.md](../../docs/coding-agent-handoff.md)；模块契约：[docs/architecture.md](../../docs/architecture.md) §5.4–§5.5、§5.7。

## 1. 调用入口

```powershell
npm run triage -- artifacts/<delivery>/<runId> --json
```

如需在自动校验中锁定预期分类，追加 `--expect <CATEGORY>`（匹配退出 `0`，不匹配退出 `1`，参数或路径错误退出 `2`）。

## 2. 9 类确定性分类处置矩阵（按严格判定优先级）

| 优先级 | 分类枚举 | 允许自愈 | 允许交缺陷单 | 处置动作 |
| :---: | --- | :---: | :---: | --- |
| 1 | `EVIDENCE_MISSING_OR_TAMPERED` | 否 | 否 | 保留现场并阻断；排查缺文件、哈希不符、非 `live`、基线/标准漂移，不得手改清单 |
| 2 | `ENV_FAILURE` | 否 | 否 | 先跑 `npm run doctor`，修复依赖/端口/浏览器/外部 DB 变量污染或移除 `AIQA_FAULT` 后以**新 `delivery`** 重跑 |
| 3 | `CLEANUP_FAILURE` | 否 | 否 | 运行 `npm run db:audit` 核查进程归属与 `lifecycle.json`，定向停库清理后在新 `delivery` 重跑 |
| 4 | `TIMEOUT` | 否 | 否 | 保留 `timeout.json` 与已完成部分；**严禁放大 5000ms 预算**，排查服务延迟或升级人工评估 |
| 5 | `NO_TESTS_OR_SKIPPED` | 否 | 否 | 核查用例发现/选择配置与 `e2e.config.ts`，禁用 `.skip` / `.only` 后重跑 |
| 6 | `BUSINESS_PERSISTENCE_DEFECT` | 否 | **是** | 唯一可交接给编码 Agent 的业务缺陷分类：执行 `npm run defect -- artifacts/<delivery>/<runId>` 生成交接单 |
| 7 | `PASSED` | 否 | 否 | 记录通过结果（仍需配对校验、负例验证、独立只读审核与人类签收） |
| 8 | `SCRIPT_OR_LOCATOR_ERROR` | **受限允许**（仅定位器/条件等待） | 否 | 见第 3 节 `heal:check` 约束；保存 diff、经独立复核新基准后重跑完整 A/B |
| 9 | `UNKNOWN` | 否 | 否 | 保留原件与日志，禁止猜测业务结论，升级给测试主管 AI 或人类负责人 |

## 3. 自愈约束与 `heal:check` 守卫

仅当 `triage` 判定为 `SCRIPT_OR_LOCATOR_ERROR` 且确认属于**定位器失效或条件等待竞态**时，才允许提出候选自愈脚本，并**必须**通过 Diff 守卫：

```powershell
npm run heal:check -- examples/orders/ORD-001.e2e.ts <candidateFile> --diff
```

（可选 `--json` 输出结构化结果；退出 `0` 放行，`1` 拦截，`2` 参数或文件错误。）

`heal:check` 强制执行 6 条拦截规则：
1. `NO_SKIP_OR_ONLY`：拦截 `.skip(`、`.only(`、`test.fixme(`、`test.todo(` 或放宽 `retries`。
2. `NO_TIMEOUT_RELAXATION`：拦截任何 `> 5000` 超时、`sleep`/`setTimeout` 替代等待，要求保留 `5000ms` 预算与 `remaining()`。
3. `NO_ASSERTION_WEAKENING_OR_DELETION`：`expect(...)` 与 `save(...)` 检查点不得减少，核心三方常量断言（`ORD-001 persistence`）不得弱化或改为自比。
4. `NO_UI_BYPASS`：必须保留 `app.open('/')`、UI 提交/重开操作与 `saved`/`reopened` 截图；禁止新增直调写接口或写库绕过 UI。
5. `NO_AIQA_READ_TAMPERING`：必须原样保留 `AIQA_READ` 校验、`actor='evidence'` 与 `readonly='on'` 查询及断言。
6. `OUT_OF_SCOPE_CHANGE`：仅允许定位器或条件等待行级变更；只要哈希与基线不同，必须标记 `requiresBaselineReview: true`，**经独立复核新基准后重跑完整 A/B**。

## 4. 缺陷交接单生成（`defect`）

```powershell
npm run defect -- artifacts/<delivery>/<runId>
```

- **硬门禁**：仅当 `category === 'BUSINESS_PERSISTENCE_DEFECT'` 时写入 `artifacts/<delivery>/defect-<runId>.md`（`wx` 独占创建，拒绝覆盖已有文件）；其他 8 类一律拒绝写入并返回退出码 `1`。
- 缺陷单内截图与 JSON 使用相对 `artifacts/<delivery>/` 的路径，确保离线整体分发可打开；末尾保留编码 Agent `修复说明：________` 填写栏。
- 交给编码 Agent 时明确要求：**仅修复授权业务代码，严禁改验收标准、基线用例、配置、依赖或首次失败证据**；交回变更说明后移交 [run](../run/SKILL.md) 执行复验。

## 5. 禁止项

- 禁止将超时、环境异常、清理失败、缺证、零例/跳过或非目标断言失败判为业务缺陷。
- 禁止修改断言预期、放宽 `5000ms`、添加重试、读取业务开关或手工编辑 `report.json` / `manifest.json` / `lifecycle.json`。
- 禁止跳过 `heal:check` 直接覆盖基线用例 `examples/orders/ORD-001.e2e.ts`。
- 禁止篡改或覆盖既有 `defect-<runId>.md` 及首败证据目录。
