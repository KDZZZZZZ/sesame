# 长期记忆

长期记忆默认随附，保存可复用的短结论、用户偏好、账户 IPS 与风险红线。记忆是带来源和适用范围的资料，不是额外交易/文件/插件权限；更换后端或账户须重新核实。

- **账户 IPS（长期账户标准）**：每个账户的长期硬红线保存为 `trading/risk-rules`，其 `content` 必须是可直接被执行层 `JSON.parse` 解析的纯 JSON 字符串（含 `"schema":"sesame.account-risk/1"`、`currency`、`account_id`、`environment` 与限额字段，禁止套 Markdown 代码块）。保存/更新时所需的 `confirmation_source` 真实用户消息 ID **直接取自 `memory_trading_context({})` 返回的 `recent_user_messages`**，**严禁调用 `data_query(host#messages)` 或反复查 `host_capabilities_list`**；若 `recent_user_messages` 为空（例如当前请求来自外部 MCP/自动化渠道），说明本次无法直接签发正式风险红线，直接整理好结构化草案并请用户在 Sesame 桌面主对话中确认即可生效。IPS 已写明的条款不再重复向用户提问。
- **用户偏好与流程**：明确长期流程偏好存 `user/workflow`；按“当前任务明确要求 → 适用有效偏好 → 插件默认”执行，并传入工作流真实字段。
- **个人交易记忆**：分 `trading/style`（偏好：如用户明确偏向主观/量化或长短周期时即时记录，未记录且仅提出宽泛盈利目标时按宿主默认“主观先行、量化并行”双轨安排，不靠反复追问卡住任务）、`trading/risk-rules`（已确认风险红线，常驻不自动过期）、`trading/strategy-knowledge`（条件认知）。涉及新增实盘风险时，用 `memory_trading_context({})` 读取适用红线；若有 `unread_risk_rule_ids`，优先直接调用 `memory_read({id})`（省略 `offset`/`length` 一次返回完整正文）并**在同轮并行读齐**；仅遇截断（`_tool_output_truncated`）或超长正文时按 `memory_read({id,offset:0,length:4000})` 及 `next_offset` 分段续读。
- **硬红线与效率平衡**：严格遵守用户已确认的风险红线与硬约束；次要费率或非核心口径存在轻微歧义且最坏影响 <10% 时，按保守上界计入预算并注明假设，不阻断授权内执行。已授权的减仓或平仓不因缺少新规则而被禁止。
- **读写规范**：用户说“记住”时即时保存并引用真实用户消息；新报告或策略来源完整保留 `{type:"artifact", ...ref}` 原字段；长文本、原始日志、实时快照和密钥不入长期记忆。候选审核（`memory_propose` / `memory_manage`）、归档与冲突重试细则按需读 `manage-memory` / `personal-trading-memory` skill。
