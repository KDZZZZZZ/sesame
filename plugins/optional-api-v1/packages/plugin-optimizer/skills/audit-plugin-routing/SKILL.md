---
name: audit-plugin-routing
description: 用 optimizer_routing_rules 和 optimizer_routing_audit 监督 Agent 是否在对应场景下调用设计使用的插件与工作流工具，并将违规闭环写入发现台账。
---

# audit-plugin-routing

监督插件路由与工作流合规的标准闭环：

1. **查看路由契约与工作流映射**：调用 `optimizer_routing_rules`（可传 `scenario` 或 `draft`），核对每个场景的唯一归属插件、禁绕行规则及 `workflows/*.yaml` 声明的 `uses`/`uses_any` 工具映射。
2. **执行轨迹合规审计**：调用 `optimizer_routing_audit`：
   - 审计当前会话：`{"source":"session","scenario":"live_autonomous","record_findings":true}`（自动读取当前会话无损 Pi `.jsonl` 并交叉核对 `host#traces`）；
   - 审计显式调用序列或工作流草稿：`{"source":"calls","scenario":"quant_strategy_dev","calls":[...],"draft":"my-draft","record_findings":true}`；
   - 审计工作区内评估报告或 `.jsonl`：`{"source":"eval_report","path":"..."}` 或 `{"source":"jsonl","path":"...","scenario":"live_autonomous"}`。
3. **转入优化验证闭环**：对 `record_findings:true` 自动登记的发现，按 `plugin.optimize` 工作流依次执行 `optimizer_findings_triage`（精确归因到单个插件的 `instructions` / `tool` / `workflow` 元素）→ `optimizer_case_new`（冻结复现案例）→ `optimizer_change_new` → `optimizer_change_verify`（配对验证改善且零回归），最后交由用户确认采用。
