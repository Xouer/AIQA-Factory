# 用例编写规范（Phase 2）

本规范面向 TypeScript + 原生 `e2e`（`e2e` + `@e2e-dev/web`）端到端验收用例，参照仓库唯一基线用例 [examples/orders/ORD-001.e2e.ts](../examples/orders/ORD-001.e2e.ts) 制定。规范与新增脚本 CLI 命名解耦。

## 1. 基础配置与结构约束

- 使用 `@e2e-dev/web` 的 `test` 与 `e2e` 的 `expect`，不引入第三方断言库或自造 runner。
- 单条关键验收用例独立对应一个冻结验收版本标识（例如 `ORD-001/v1`），保持 `workers: 1`、`retries: 0`、`actionTimeout: 5000`、`assertionTimeout: 5000`（见 [e2e.config.ts](../e2e.config.ts)）。
- 依赖环境准备阶段注入的最小白名单变量（如 `AIQA_OUT`、`AIQA_READ`），不直接读取业务故障/修复开关或外部数据库环境变量。

## 2. 定位器优先级

按语义稳定性从高到低选择定位器：

1. **角色与可访问名称（首选交互元素）**：如按钮使用 `screen.getByRole('button', { name: '提交' })`、`screen.getByRole('button', { name: '重新打开' })`。
2. **稳定文本或语义标签**：适用于语义明确且受文案约束的静态元素。
3. **显式测试标识 `getByTestId`（首选状态/数据字段）**：如 `screen.getByTestId('loading')`、`id`、`state`、`toast`，避免文案排版变化造成误判。
4. **禁止使用脆弱定位器**：禁止依赖样式类名、DOM 层级位置（如 `nth-child`）、动态生成 ID 或无语义 XPath。

```ts
// 正例：交互元素按角色与名称，状态字段按稳定 testId
await screen.getByRole('button', { name: '提交' }).tap()
await expect(screen.getByTestId('toast')).toHaveText('保存成功')

// 反例：依赖样式或脆弱 DOM 层级
await screen.locator('.btn-primary:first-child').tap()
await expect(screen.locator('main > p > strong')).toHaveText('保存成功')
```

## 3. Listen-Before-Action（先监听，再操作）

所有由 UI 触发的关键 HTTP 请求，必须使用 `Promise.all` 在执行点击/提交**之前**挂载 `browser.waitForResponse` 监听，杜绝响应早于监听挂载引发的竞态漏捕或错配旧请求。

```ts
// 正例：先监听本次 GET 且等待完整 body 读取完成，再点击重新打开
const [response] = await Promise.all([
  browser.waitForResponse(
    async (r) => {
      if (r.request.method !== 'GET' || !r.url.endsWith(`/orders/${id}`)) return false
      await r.body()
      return true
    },
    { timeout: remaining() },
  ),
  screen.getByRole('button', { name: '重新打开' }).tap(),
])

// 反例：先点击再监听，可能错过响应或误捕其他请求
await screen.getByRole('button', { name: '重新打开' }).tap()
const response = await browser.waitForResponse({ url: `**/orders/${id}` })
```

> **审核提示**：当 `browser.waitForResponse` 使用 predicate 函数时，原生报告步骤标签会记录为 `predicate`。因此代码评审与独立审核必须同时核查脚本源码中的方法、路径、完整 `r.body()` 等待以及 `query.json` 证据，不能仅凭报告标签推断。

## 4. 5 秒统一超时预算

重开/刷新后的“请求完成 → 加载结束 → 主键匹配 → 读取页面状态”必须共享**同一个 5000ms 总预算**，而不是给每个子步骤各发一个独立的 5s（避免隐式膨胀为 15s~20s）。

```ts
// 正例：共享单调时钟预算，并在超时阶段显式落盘 timeout.json
const start = performance.now()
const remaining = () => {
  const ms = Math.floor(5000 - (performance.now() - start))
  if (ms <= 0) throw Error('reopen timeout')
  return ms
}

try {
  // ... waitForResponse({ timeout: remaining() })
  await expect(field('loading')).toHaveText('已加载', { timeout: remaining() })
  await expect(field('id')).toHaveText(id, { timeout: remaining() })
  const page = await field('state').textContent()
  remaining()
  save('page', { id, state: page, loaded: true, elapsedMs: Math.round(performance.now() - start) })
} catch (error) {
  if (performance.now() - start >= 4999 || /timeout|timed out/i.test(error.message)) {
    save('timeout', { stage: 'reopen', limitMs: 5000 })
  }
  throw error
}

// 反例：每个等待独立使用 5000ms，或人为放大超时预算/固定 sleep 掩盖慢查询
await expect(field('loading')).toHaveText('已加载', { timeout: 15000 })
await new Promise((r) => setTimeout(r, 8000))
```

## 5. 白名单 JSON 取证与独占写入

1. **最小白名单字段**：仅将验收必需的非敏感结构化字段写入 `process.env.AIQA_OUT`，严禁倾倒全量请求头、Cookie、环境变量、密码或无关响应字段。
2. **标准文件集合**（参考 `ORD-001.e2e.ts`）：
   - `initial.json`：`{ id, state }`
   - `post.json`：`{ method, http, id, message }`
   - `toast.json`：`{ text }`
   - `query.json`：`{ method, http, id, state }`
   - `page.json`：`{ id, state, loaded, elapsedMs }`
   - `db.json`：`[{ id, state, actor, readonly }]`
   - `timeout.json`（仅超时发生时）：`{ stage, limitMs }`
3. **独占写入（禁止覆盖）**：使用 `{ flag: 'wx' }` 创建文件，确保同一次运行内不静默覆写证据。
4. **关键节点截图**：在核心状态切换后调用 `app.screenshot('<label>')`（如 `saved`、`reopened`），让截图绑定原生步骤。

```ts
// 正例：独占创建且只落白名单字段
const save = (name: string, value: unknown) =>
  writeFileSync(`${process.env.AIQA_OUT}/${name}.json`, JSON.stringify(value, null, 2), { flag: 'wx' })
save('post', { method: post.request.method, http: post.status, id: written, message })

// 反例：直接覆盖写入且保存含凭证/请求头的完整对象
writeFileSync(`${process.env.AIQA_OUT}/post.json`, JSON.stringify(post))
```

## 6. `evidence` 只读数据库断言

1. **独立只读连接**：从 `process.env.AIQA_READ` 读取独立审计连接参数，断言目标固定为隔离回环库与只读角色（如 `host: '127.0.0.1'`、`database: 'aiqa_test'`、`user: 'evidence'`）。
2. **运行时自证只读**：查询语句同步返回 `current_user AS actor` 与 `current_setting('transaction_read_only') AS readonly`，并显式断言 `actor === 'evidence'` 且 `readonly === 'on'`。
3. **固定检查点三方联合断言**：将页面、本次查询、独立只读库三者与冻结预期常量一次性比对，确保原生 `ASSERTION_FAILED` 消息可直接追溯具体字段差异；并在 `finally` 中关闭连接。

```ts
// 正例：自证只读身份 + 常量预期三方断言 + 显式释放连接
const config = JSON.parse(process.env.AIQA_READ!)
expect([config.host, config.database, config.user]).toEqual(['127.0.0.1', 'aiqa_test', 'evidence'])
const db = new pg.Client(config)
await db.connect()
try {
  const { rows } = await db.query(
    `SELECT id, state, current_user AS actor, current_setting('transaction_read_only') AS readonly FROM orders WHERE id=$1`,
    [id],
  )
  save('db', rows)
  expect(rows.length).toBe(1)
  const row = rows[0]
  expect([row.id, row.actor, row.readonly]).toEqual([id, 'evidence', 'on'])
  expect({ checkpoint: 'ORD-001 persistence', page, query, database: row.state }).toEqual({
    checkpoint: 'ORD-001 persistence',
    page: 'SUBMITTED',
    query: 'SUBMITTED',
    database: 'SUBMITTED',
  })
} finally {
  await db.end()
}

// 反例：复用应用写账号、缺少只读核验、或用实际值自比造成恒真断言
const { rows } = await db.query('SELECT state FROM orders WHERE id=$1', [id])
expect({ page, query, database: rows[0].state }).toEqual({
  page,
  query,
  database: rows[0].state,
})
```

## 7. 明确禁止清单

| 禁止行为 | 反例特征 | 阻断原因 |
| --- | --- | --- |
| 跳过或聚焦单测 | `test.skip(...)`、`test.only(...)` | 掩盖未执行项或造成零例/漏测 |
| 开启自动重试 | `retries > 0` 或手写失败重跑循环 | 掩盖竞态、假成功与偶发事务回滚 |
| 弱化断言 | 将期望常量改为变量自比、删除 DB 或 API 校验、只验 toast | 丧失防假成功能力 |
| 绕过 UI 路径 | 直接 `fetch('/orders/QA-001', { method: 'POST' })` 或 SQL 造结果 | 未验证真实用户操作链路 |
| 读取业务开关 | 在用例内读取 `mode` / `commit` / `AIQA_FAULT` 等实现分支变量 | 破坏黑盒独立性与双版对照效力 |
| 吞掉异常或伪造通过 | `try { ... } catch {}` 忽略断言失败或手工修改 `report.json` | 破坏执行与证据可信度 |
| 放宽超时或硬编码等待 | 超过 5000ms 预算或使用固定 `sleep` 替代状态条件 | 掩盖性能退化与等待缺陷 |

```ts
// 反例汇总：以下任一写法均应在代码评审与独立审核中直接退回
test.skip('ORD-001/v1', async () => { /* 禁止跳过 */ })
test.only('ORD-001/v1', async () => { /* 禁止聚焦 */ })
const expected = process.env.APP_MODE === 'B' ? 'SUBMITTED' : 'DRAFT' // 禁止读业务开关
await fetch('/orders/QA-001', { method: 'POST' }) // 禁止绕过 UI
```

## 8. 变更与基线维护

基线用例受 SHA256 锁定（见 [开发规范](dev-conventions.md#5-基线哈希不变量)）。若因定位器失效或等待竞态确需按自愈边界调整用例，必须：
1. 保存改动前后完整 `diff`；
2. 保持 UI 路径、5s 总超时预算、三方断言与白名单取证完整不变；
3. 交非作者独立复核新基准后，重跑完整的 A/B 配对并更新审核材料。
