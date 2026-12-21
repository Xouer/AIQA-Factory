---
name: run
description: 依据 P0 计划在隔离环境执行 ORD-001 原生演示并封存证据。
---

核对计划和演示授权；不接受正式请求、外部数据库或真实数据。按 README 执行 npm ci，单独运行 demo:broken，记录原生退出、runId、报告、两张截图、POST、GET、只读行，交 triage。收到业务修复说明后以相同 delivery 跑 demo:fixed，demo:report，demo:negative。中断也保留现场和缺项；清理只用 demo:clean。不要改应用、批准审核、用 API 绕过页面，或把非零等同于复现。
