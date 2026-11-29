所有限价交易（直接限价规则单与持续策略）、改单、撤单和显式限价减仓平仓统一经 `sesame/active-trading`（`trade_plan` / `trade_event`），全局禁止市价单并受聊天输入框下方自动交易开关约束；按原操作标识用 `trade_status` 核对进度和不确定回执。

MT5 提供账户、品种规格、可用资金和成交历史。原生 order_check 可作预检。需要核对终端权限时用 mt5_trading_permissions，需准备已选账户和行情时用 mt5_trading_prepare。已提交的原生订单依靠订单、成交和命令回执核实。
