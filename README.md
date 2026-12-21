# AIQA-Factory · ORD-001/v1

复现“保存成功但订单仍是草稿”，然后用同一个原生用例复验事务修复。**只做本地演示，正式入口禁用，未代签预期或验收。** 预期来自交接，见 [验收版本](spec/acceptance.md)、[单页计划](templates/plan.md)。

## 无需 Agent 的手动复跑

Windows x64，普通用户，Node 24.22.1 / npm 9.8.1，系统安装 Google Chrome 稳定版（实测 159，标准 Program Files 位置）。用短路径、可写本地目录，保留 LF。需访问公共 npm 安装依赖；不需要 Docker、已有数据库、模型、账号或密钥。不要加载业务环境；见 `.env.example`。根目录 PowerShell 逐行执行，不要用 `&&` 串 A/B：

```powershell
npm ci --registry=https://registry.npmjs.org --no-audit --no-fund
npm run demo:broken -- sample
$LASTEXITCODE  # 1，仅下述具体断言算复现
npm run demo:fixed -- sample
$LASTEXITCODE  # 0
npm run demo:report -- sample
npm run demo:negative -- sample
npm run demo:clean
```

A 先查原生 `ASSERTION_FAILED: expected ... ORD-001 persistence`，页面、查询、库都为 DRAFT，预期均 SUBMITTED；若不是，停止业务判断。B 原用例一例通过。两轮初始 QA-001 / DRAFT，UI 提交，提示保存成功 / HTTP 200，UI 重新打开，5 秒内等本次 GET 完整响应、加载结束和同单，再核对状态。`examples/orders/app.ts` 同一事务 A 回滚、B 提交，脚本不接收开关。独立 PostgreSQL 17.12 由 npm 的 Windows 二进制启动，回环随机端口、每次独立数据目录、SCRAM 临时密码。seed 建库造数，app 只读和更新状态，evidence 独立连接默认只读且无写权限。每次启用前实测越权被拒 42501。

双击终端打印的 `artifacts/sample/compare-*.html`，无需联网；核对各项、两轮截图、原生 `native/report.json` 和接口/库 JSON。分发时保持整个 delivery 目录结构。`manifest.json` 记录版本、源码/锁文件和证据 SHA256、时间、退出码与相对路径。每次新 UUID，不覆盖首败。省略 `sample` 默认 `local`；**每对使用新名称**（小写字母开头，最多 31 位，允许数字、下划线和短横线），重跑请换名依次重做 A/B。一个 delivery 仅允许一对同延迟的 live 运行，B 启动时绑定已完成的 A 清单与清理回执摘要；多轮混用、回填、等待缺失或乱序、异常清理都会阻断。不同目录可并发，不要并发写同一 delivery。负例只改内存副本，23 项 BLOCK 后退出 0。报告缺证、零例、跳过、脚本摘要变化、版本不一致或超时退出 2；并非防篡改签名，需对照独立快照。测试改动需保留差异、重新审查基准和重跑两版。

```powershell
npm run demo:broken -- lag 1200
npm run demo:fixed -- lag 1200
npm run demo:report -- lag
npm run demo:fixed -- slow 7000
npm run demo:report -- slow
```

最后两条预期 1（超时，保留已完成部分）、2（阻断），不可当业务缺陷。中断或环境异常先查 `native/report.json` 和控制台；若依赖不全重新 `npm ci`，端口冲突换新轮。不要传外部数据库参数。运行结束先归档再停服务、自动删除临时库和 Chrome profile；`demo:clean` 只处理有停止标记且无 PID 的本项目临时目录，不删除证据。强制中断可能留下 `.local/run-<UUID>`；核实对应进程及目录归属后仅对该目录执行 `node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe -D .local/run-<UUID>/data -m fast -w stop`，确认无占用再人工移除该临时目录，不要全局杀进程。仅在可信工作区使用。

每轮另查 `lifecycle.json`（环境、清理、退出码和清单摘要）。启动前登记停库动作，校验自有数据目录、端口、随机集群名和 PID 后才停；归属不明时保留现场。运行环境或清理失败退出 3；回执缺失不可放行。测试异常路径可在单独 PowerShell 中设 `$env:AIQA_FAULT='start'` 再 `npm run demo:broken -- failstart`（真实库启动后抛错），或设 `$env:AIQA_FAULT='cleanup'` 再 `npm run demo:fixed -- failclean`（停库后模拟删除失败）；两者均不得用于交付，之后 `Remove-Item Env:AIQA_FAULT` 并 `npm run demo:clean`。强杀或机器断电无法保证生成回执。

## 原生能力与边界

上游 [e2e-inc/e2e](https://github.com/e2e-inc/e2e/tree/26eb3231f29b0015bdc1725f648b30086868677d) 两个发布标签 `e2e@0.26.1` 和 `@e2e-dev/web@0.17.2` 指向同一提交；npm 精确版本和完整性见 `package-lock.json`。未改上游。`scripts/env.ts` 仅准备隔离环境、调用本地 `e2e run --output ... --no-cache` 并归档；`examples/orders/ORD-001.e2e.ts` 为唯一执行用例。内置浏览器下载在本机缓慢，改用原生 web.connect CDP 连接临时无头 Chrome，关闭 e2e 遥测。无需直接安装 Playwright 浏览器。

T01 最小探针：回环页点击按钮触发 GET，`browser.waitForResponse` 和 `json()` 可直接读响应，`app.screenshot` 保存 PNG；断言真值成功退出 0，故意改为期望 false 得 ASSERTION_FAILED / 1，额外失败图和 trace.md；两者均有 `<output>/report.json` 与 `results/.../attempt-1/screenshots/`。空选择曾返回 NO_TESTS / 2 无报告；跳过不能靠零退出放行。原生报告不替代业务字段、独立只读行和跨轮索引，故只另存白名单 JSON 和离线对照，未另写 runner。

## 宿主交接

按 [角色](roles/README.md) 使用 `skills/{plan,run,triage,review}/SKILL.md`，从计划到 [缺陷单](templates/defect.md) 到 [只读审核单](templates/review.md)。演示与正式验收分离；必须由独立会话审核、非作者复跑、人决定签收，不发布。产物、依赖与临时数据不入库。见 [本地演示缺陷与修复交接](templates/defect-example.md)、[待审示例](templates/review-example.md)。
