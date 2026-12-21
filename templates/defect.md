# 缺陷交接 · ORD-001/v1 · P0

工程师 → 编码 Agent。运行 demo:broken，QA-001 从 DRAFT 经页面提交、保存成功/200，重开加载完成仍 DRAFT，GET 和只读库一致。预期三处 SUBMITTED。首次证据：________（delivery/run、原生断言、截图及 JSON）。请仅修复写事务；不得覆盖首次失败。修复说明：________。复验：原用例、相同种子、新库运行 demo:fixed，三处 SUBMITTED 且原生零退出；再由独立会话核证。
