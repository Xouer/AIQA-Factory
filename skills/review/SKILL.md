---
name: review
description: 在非作者独立只读会话中核验首败、回归、23 项负例、脱敏状态与审核预检报告，严禁改文件与代签。
---

# Review Skill（对应角色：独立审核员 AI）

参考角色定义：[roles/reviewer.md](../../roles/reviewer.md)；人工验收机制：[docs/human-acceptance.md](../../docs/human-acceptance.md)；审核单模板：[templates/review.md](../../templates/review.md)。

## 1. 会话隔离前提

- 必须由不同于测试主管、测试工程师与编码 Agent 的**独立新只读会话**执行。
- 全程严格只读：不得编辑代码、脚本、文档、模板或任何 `artifacts/<delivery>/<runId>/**` 原件；若指定 `--out`，禁止写入任何 run 原件目录。

## 2. 核验步骤

### 步骤 1：运行自动化只读审核预检
```powershell
npm run review:check -- <delivery> --json
```
- 若本轮涉及自愈候选脚本，必须追加 `--candidate <e2eFile>` 联动执行 `heal-guard.ts` 校验。
- **严禁使用 `--skip-negative` 作为放行依据**：传入该参数时报告会强制标记 `verdict = "BLOCKED"`（退出码 `1`）。
- 退出码 `0` 仅表示 `READY_FOR_INDEPENDENT_REVIEW`（无预检阻塞项），**绝不代表已签收**；退出码 `1` 为 `BLOCKED`；退出码 `2` 为参数错误或目录不存在。

### 步骤 2：交叉核验原始证据与源码快照
仅依赖预检 JSON 或退出码不足以通过审核，必须对照冻结计划、独立源码快照与原件逐项核查：
1. **基线与差异**：核对 `sources()` 中 9 个基线文件摘要无未审批漂移，确认 A/B 应用差异**仅限**缺陷单授权的最小业务修复，测试脚本未读取业务开关。
2. **执行与配对完整性**：A/B 均为 `live`、各一例一次（`skipped=0`、`interrupted=0`、`flaky=0`、`retries=0`）、同一 `<delivery>` 与相同 `delayMs`、不同 `runId` 与原生运行 ID、B 的 `parent` 精确绑定本次 A 的 `manifest.json` 与 `lifecycle.json` 摘要、且 A 清理完成后才启动 B。
3. **步骤时序与 `predicate` 核查**：核对提交与重开均为先监听再点击、后续断言在两者都完成后执行；重开监听在原生报告中可能标作 `predicate`，须回查脚本源码确认 GET 方法、路径、完整 `r.body()` 等待以及 `query.json`，不得仅凭报告标签推断。
4. **三方与原件**：核查首败 A 的原生 `ASSERTION_FAILED` 消息精确命中 `ORD-001 persistence` 三方 `DRAFT !== SUBMITTED`，核查 B 通过；人工打开两张截图（`saved`、`reopened`）对照 `initial/post/toast/query/page/db.json` 与只读连接（`evidence`、`readonly = 'on'`）。
5. **负例与生命周期**：核查 `review:check` 内置运行的 `negative.ts`（23 项全部 `BLOCK`，退出 `0`，仅改内存副本）与 A/B 两轮 `lifecycle.json`（`environment='ready'`、`database='stopped'`、`cleanup='complete'`、`errors=[]`、`injected=false`）。必要时可独立只读查看全局索引：`npm run history -- --stdout-only`。

### 步骤 3：核查开源/分发脱敏状态（公开发布或外发前）
```powershell
npm run sanitize:check -- --json
```
公开发布清点时追加 `--strict` 复核全部 `warn` 项（含历史试填文件 `templates/defect-example.md` 中的内部任务标识待仓库所有者复核处理）。

### 步骤 4：输出审核意见（保持人工栏空白）
对照 [templates/review.md](../../templates/review.md) 输出审核结论（仅限“无阻塞项，建议提交人类审阅签收”或“退回整改并附阻塞项清单”），给出具体证据路径与不符项。**严格保留以下字段为空白**：
- `独立会话 / 审核员：________`
- `意见与阻塞项：________`（仅可记录客观核查结论，不代签决策）
- `人类正式预期确认：________`
- `仅人填写：签收/退回 ________ 姓名及日期 ________`

## 3. 退回红线（命中任一即退回）

- 缺证、SHA256 不符、路径越界、`lifecycle.json` 缺失或 `cleanup !== 'complete'`。
- 零例、多例、跳过（`skipped > 0`）、重试、抖动（`flaky > 0`）、中断或超时（存在 `timeout.json` 或 `elapsedMs > 5000`）。
- 存在 `injected: true` 故障注入运行、非 `live` 回填产物、跨轮混用、延迟不一致、A 未清理即启动 B、或覆盖首败。
- 基线/标准/种子/配置/依赖发生未经审批的漂移，或应用补丁超出缺陷单授权范围。
- 脚本弱化：删减断言、放宽 5000ms、绕过 UI、读取业务开关、或破坏 `AIQA_READ` 只读自证。
- 负例未执行（`--skip-negative`）或任一负例未被阻断。
- 非作者复跑缺失或未记录。
- 正式预期未经人类确认却申请正式放行。

## 4. 严禁代签与禁止项

- **严禁代填**人类签收/退回结论、正式预期确认人、姓名或日期；禁止输出“已验收通过 / 可直接发布”。
- **严禁**修改任何源代码、测试脚本、配置、验收标准、模板或原始证据。
- **严禁**仅看哈希一致即免核原件（SHA256 不证明来源可信），也禁止凭口头说明豁免退回项。
