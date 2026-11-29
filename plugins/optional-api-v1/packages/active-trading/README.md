# 主动交易

六个公开工具（`trade_bind`、`trade_account`、`trade_plan`、`trade_event`、`trade_status`、`trade_review`）连接已有的 MT5、QMT 或 Binance 账户。直接限价规则单与持续量化策略统一经 `trade_plan` 单轨执行，全局禁止市价单；所有增加风险的实盘/模拟开仓均受聊天输入框下方宿主自动交易开关约束。`trade_bind` 列出适配器在当前环境确认的账户与交易能力，`trade_account` 返回全账户快照、持仓、券商挂单、本地资金预留与当前开关状态。

经 `memory_manage` 和真实用户消息确认的各账户长期标准（IPS）可在记忆 content 中保存一份可执行 JSON，schema 为 `sesame.account-risk/1`，`currency` 为账户估值币种。可用字段包括 `max_order_notional`、`max_open_notional`、`max_symbol_quantity`、`allowed_symbols`、`allow_short` 和可选 `account_id`、`environment`。金额与数量使用十进制字符串。未解析或未确认的红线会阻止增加风险。投资委托书仅用于单次任务需求，不得与长期账户 IPS 混写。软件止损依赖本机在线并发送显式限价减仓单；券商返回精确持仓数量及止损止盈价后才能确认原生保护覆盖。

订单、成交、计划检查点与限价退出操作保存在插件的 SQLite WAL 中。关闭自动交易开关后立即阻止新开仓，但撤单、补挂保护与显式限价减仓退出（`trade_event(manual_exit)`）仍可执行。账户监控工作流按原操作 ID 恢复未决命令。`trade_review` 可按 `as_of` 冻结当时已见的成本、滑点、验证状态与可选基线对照；没有费用币种或逐笔成交证明时会如实返回缺口。
