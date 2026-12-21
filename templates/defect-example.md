# ORD-001/v1 · QA-001 假成功 · P0 · 本地演示试填

**实际交接**：宿主协调者将独立初审核实的已有缺陷交给本次编码角色核实修复（Orca 任务 task_f0c9ce83b331），要求不改原用例、等待和首次证据。这里没有新发现生产问题，也没有新增生产修复。

**最小复现与影响**：隔离库种子 orders/v1，QA-001 初始 DRAFT。点提交，POST 200、页面提示“保存成功”；点重新打开，等本次 GET 返回、已加载且订单号匹配。页面、GET、独立只读 PostgreSQL 仍为 DRAFT，用户会误以为提交已持久化。三者预期均为 SUBMITTED，重开时限 5000ms。

**原件索引**（工作区 artifacts 下）：首次业务失败 `first/08a729f1-6d2a-4677-b29b-557741df027f/`，初审同期 A `ord001/802ed336-25cc-4f57-89df-0ce3b07cabb4/`。核对 `native/report.json` 的 ASSERTION_FAILED、截图 `native/results/*/attempt-1/screenshots/`、`post.json`、`query.json`、`page.json`、`db.json`。首败清单当时为追补索引，仅作历史，不参与本次配对。

**编码角色复核**：原快照中 `examples/orders/app.ts` 已有 `await client.query(commit?'COMMIT':'ROLLBACK')`。`scripts/env.ts` 只将 `mode==='B'` 传给应用，原生用例不接收开关。A 与 B 都先 BEGIN、UPDATE，然后返回同一成功响应；有效事务差异仅为以下一行（行为对照，不是本次 git 补丁）：

```diff
- await client.query('ROLLBACK')
+ await client.query('COMMIT')
```

本次保留两种行为、应用和原用例字节不变，另修环境与证据检查。新 `recheck` 交付 A/B 皆延迟 1200ms，重新打开各耗时 1267ms。A 原生退出 1，持久化断言三处 DRAFT；B 原生退出 0，三处 SUBMITTED。运行 ID 见审核试填单。交独立只读会话复核，不代表签收。
