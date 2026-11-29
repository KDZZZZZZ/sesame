# 插件改造与路由监督

以需求和固定案例为依据。使用 `optimizer_routing_rules` 查看场景→专属插件与工作流工具映射，用 `optimizer_routing_audit` 审计会话/轨迹是否在对应场景下调用了设计使用的插件并可选直接登记发现（`record_findings:true`），随后按 `plugin.optimize` 完成归因、冻结案例与配对验证；核验接口变更时保留候选包摘要、原始配对结果与可复核的证据，采用由用户确认。
