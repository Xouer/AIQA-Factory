# Skills 总览

本目录为宿主 Agent 提供 4 个阶段化操作技能（Skill），与 [roles/](../roles/README.md) 中的角色边界、以及 [docs/architecture.md](../docs/architecture.md) 中的脚本契约严格对应。

## 阶段矩阵：调用时机、输入/输出、门禁与对应脚本

| Skill | 对应角色 | 调用时机 | 核心输入 | 核心输出 | 硬门禁 / 红线 | 对应 npm 脚本 |
| --- | --- | --- | --- | --- | --- | --- |
| [plan](plan/SKILL.md) | [qa-lead](../roles/qa-lead.md) | 收到新需求、验收范围变更或准备启动新版本验收时 | 需求/交接文档、冻结标准 [spec/acceptance.md](../spec/acceptance.md)、[templates/plan.md](../templates/plan.md)、历史退回意见 | P0 验收计划草稿、待确认问题清单、版本号建议 | 预期不明或正式确认栏留空时**禁止正式执行**、禁止 AI 代签 | 无执行脚本（规划阶段；可先运行 `npm run doctor` 只读核查环境） |
| [run](run/SKILL.md) | [qa-engineer](../roles/qa-engineer.md) | 计划授权清晰后，执行隔离演示、首败复现或修复后回归时 | 已批准计划与授权边界、全新 `delivery` 名称、可选延迟参数、修复说明（B 阶段） | `artifacts/<delivery>/<runId>/` 不可变证据、`compare-*.html`、`review-*.md`、`history.{json,md}` | 拒绝外部 DB 变量；不覆盖首败；非 `0`/`1` 退出码或 `3` 故障必须阻断 | `doctor`、`worktree`、`db:audit`、`db:admin`、`demo:broken`、`demo:fixed`、`demo:report`、`demo:negative`、`demo:clean`、`regress`、`history` |
| [triage](triage/SKILL.md) | [qa-engineer](../roles/qa-engineer.md) | 单轮运行结束（尤其非 `0` 退出或异常）需分类判因、评估自愈或准备缺陷交接时 | `artifacts/<delivery>/<runId>`、可选候选自愈脚本、基线 `examples/orders/ORD-001.e2e.ts` | 9 类确定性分诊结果、自愈 Diff 守卫结论、结构化 `defect-<runId>.md` | 仅 `BUSINESS_PERSISTENCE_DEFECT` 可生成缺陷交接单；禁止弱化断言/放宽超时/绕过 UI | `triage`、`heal:check`、`defect` |
| [review](review/SKILL.md) | [reviewer](../roles/reviewer.md) | A/B 配对、对照、负例与清理完成后，提交人类签收前的**独立只读会话** | 冻结计划、独立源码快照、`artifacts/<delivery>/`、`defect-<runId>.md`、可选自愈候选脚本 | 只读审核报告（`READY_FOR_INDEPENDENT_REVIEW` 或 `BLOCKED`）、阻塞项清单 | **非作者独立只读会话**；禁止改文件/跳负例/代签人类签收栏 | `review:check`、`demo:negative`、`sanitize:check`、`triage`、`history`（`--stdout-only`） |

## 推荐调用顺序

```text
plan (测试主管 AI)
  └─[演示授权 / 人类确认冻结]─▶ run (测试工程师 AI：doctor -> demo:broken -> triage)
                                  ├─ 非业务失败/超时/缺证/环境问题 ─▶ 修正环境或 heal:check 后重跑新 delivery
                                  └─ BUSINESS_PERSISTENCE_DEFECT ─▶ defect 交编码 Agent 修复
                                                                      └─ 收到修复说明 ─▶ run (regress / demo:fixed -> compare -> negative -> history)
                                                                                          └─▶ review (非作者独立只读会话：review:check -> sanitize:check -> 人工核原件)
                                                                                                ├─ 任一不符 ─▶ 退回对应阶段
                                                                                                └─ 无阻塞项 ─▶ 人类审阅并决定签收或退回
```

## 通用纪律

1. **PowerShell 5.1 兼容性**：传参时使用 `npm run <script> -- <args>`，逐行执行并检查 `$LASTEXITCODE`，避免使用 `&&`。
2. **禁止角色混串**：执行/编撰作者与编码修复者均不得担任同一交付的 [review](review/SKILL.md) 独立审核员。
3. **禁止破坏原件**：任何 Skill 调用都不得写入、覆盖或删除已有的 `artifacts/<delivery>/<runId>/**` 与 v0.1 基线锁定文件。
4. **最终签收归属人类**：四个 Skill 的输出均服务于取证与决策辅助，签收与退回仅能由人类在 [templates/review.md](../templates/review.md) 与 [templates/acceptance-signoff.md](../templates/acceptance-signoff.md) 中填写。
