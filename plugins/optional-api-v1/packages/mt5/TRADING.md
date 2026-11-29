# MT5 trading interface

Use `sesame/active-trading` for all account writes. Submit both direct limit rules (`rule: limit_order`) and recurring strategies (`strategy_ref`) through `trade_plan`, submit explicit manual limit exits through `trade_event`, and reconcile uncertain outcomes with `trade_status` and the original operation ID. Market orders are forbidden; risk-increasing entries require the conversation auto-trading toggle. The broker service declares `sesame.execution-adapter/2`. It verifies the terminal, account binding, instrument constraints, native order version and host plan authorization before dispatch.

Read account, quote, order and fill evidence through the native read capabilities. `order_check` is a preview. Historical command receipts remain available through `mt5_command`, `mt5_trading_command` and the read-only execution command capability. A native return code can establish acceptance only within its documented scope. Reconcile fills and positions independently.

Existing managed EAs can be inspected or stopped through `mt5_deployment`. New strategies can be compiled and tested with MetaEditor and Strategy Tester.
