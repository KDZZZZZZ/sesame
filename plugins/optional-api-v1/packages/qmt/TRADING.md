# QMT trading interface

Orders, amendments, cancellations, limit position exits and strategy execution all use `sesame/active-trading`: `trade_plan` (for both direct limit rules and recurring strategies), `trade_event` (for explicit manual limit exits), and `trade_status` (to reconcile the original operation). Market orders are forbidden; risk-increasing entries require the conversation auto-trading toggle. QMT exposes `sesame.execution-adapter/2` for mainland cash-equity limit orders in integer shares and DAY time in force. Size and tick restrictions, T+1 sellable quantity and available cash are checked against native observations.

Use `qmt_trading_context` and `qmt_read` for account, positions, orders and fills. `qmt_command` and `qmt_trading_command` preserve previous command receipts. A returned native order identifier establishes submission. Fills require native execution evidence. Reconcile an uncertain operation before issuing a new instruction.
