所有限价交易（直接限价规则单与持续策略）、改单、撤单和显式限价减仓平仓统一经 `sesame/active-trading`（`trade_plan` / `trade_event`），全局禁止市价单并受聊天输入框下方自动交易开关约束；按原操作标识用 `trade_status` 核对进度和不确定回执。

mt5_deployment 的 list 和 check 用于查看已有 EA、冻结构建与检查记录，stop 用于停止已登记的 EA。停止 EA 不会平仓。已有部署的 run_record 可以继续用于报告和恢复核查。新的 MQL5 工程可继续编译并用 Tester 回测。
