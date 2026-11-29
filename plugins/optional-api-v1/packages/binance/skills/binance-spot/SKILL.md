---
name: binance-spot
description: 使用币安现货与 Spot Testnet 的公开行情、账户余额和订单工具。
---

1. 读 `binance_catalog`，区分 production 与 testnet。公开行情不需要密钥，按准确来源 ref 使用 data-access 和 canvas。
2. 私有能力缺配置时，通过统一 integration 入口配置 environment、api_key、api_secret；存在配置后直接用 `binance_account` 验证实际连接，不扫描无关密钥。
3. 所有限价交易（直接限价规则单与持续策略）、改单、撤单和显式限价减仓平仓统一经 `sesame/active-trading`（`trade_plan` / `trade_event`），禁止市价单并受聊天输入框下方自动交易开关约束。未知回执携原操作标识用 `trade_status` 核实。
4. 用 `binance_order_status` 观察执行事实；未知结果保持原单身份。改单当前支持减量保留优先级，撤单以真实订单状态为准。
5. 研究时把行情冻结交给方法/工作流；产出通过报告插件统一展示。不要把本后端当作交易策略或研究结论。

现货参数约束和只读能力见 INTERFACES.md。
