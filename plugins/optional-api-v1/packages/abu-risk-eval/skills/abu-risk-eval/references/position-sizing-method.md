# Method: ATR Risk Budget, Kelly and Price Rank

基线将三类仓位观察并列输出：

- ATR risk budget：账户权益乘以风险比例，再除以 ATR stop price distance；若 ATR 风险为 0 或过小，输出 null 和 `undefined_price_risk`。
- Fractional Kelly：使用外部给定胜率和平均盈亏比，负值截为 0，先用 cap 限制，再乘以 `kelly_fraction_multiplier`。
- Price rank：当前 close 在最近窗口中的百分位位置。

ATR 使用最近 `atr_window` 个 TR 的简单平均；有前收盘价时
`TR=max(high-low,abs(high-prev_close),abs(low-prev_close))`，首根输入则用 `high-low`。
累计 N 根输入可得首个 N 期 ATR；不足时 atr=null。完整仓位结果还须满足 `price_rank_window`，
任一窗口不足均返回 `status:"warmup"`。abu_indicators_analyze / abu_volatility_analyze 使用首根 TR=null、
N+1 根输入的初始化口径，初始窗口的 ATR 不能直接互换。

关键约束：

- `kelly_win_probability` 必须在 `[0, 1]`。
- `kelly_avg_win_loss_ratio` 必须为正数。
- 必须声明 `account.currency` 和 `instrument.price_currency`。
- 未声明 `instrument.point_value` 与 `instrument.quantity_unit` 时，输出是 cash-per-price-point，不是 broker lot，也不是实际下单数量。
- 历史序列使用同一个账户权益，是 constant-equity hypothetical，不是历史账户轨迹。

限制：

- 不知道合约乘数、最小交易单位、保证金、相关性和组合层风险。
- Kelly 输入若来自同一评估样本，会造成过拟合。
- 上游参考 ABU commit `d602d847677e4c2b77b0a122df30816ea68b5710`，本实现是独立 GPL baseline。

## 结果交接

把账户/单位假设和 latest/series 的风险预算、数量交给风险审查；实际券商手数、保证金和可成交性须用账户后端核验，观察值不直接转成订单。

## 使用说明

### 输入与参数

需要 `account.equity`、`account.currency`、`instrument.price_currency` 与 UTC 可见 `bars`。如果提供 `instrument.quantity_unit`，也必须同时提供 `instrument.point_value`；否则输出会明确标记为数学上的 cash-per-price-point，而不是 broker 数量。

通过 Sesame 原生工具调用时，运行时登记固定输入和输出，返回完整 `input_artifact` 与 `result_artifact`；直接运行 CLI 只把结果写到 stdout 或 `--out` 文件，不自动发布固定成果。

参数：

- `atr_window`
- `atr_stop_multiple`
- `risk_fraction`
- `kelly_win_probability`
- `kelly_avg_win_loss_ratio`
- `kelly_fraction_cap`
- `kelly_fraction_multiplier`
- `price_rank_window`

### 公式

`risk_amount = equity * risk_fraction`

`price_risk = ATR * atr_stop_multiple`

若 `price_risk` 为 0 或过小，输出 `status: undefined_price_risk`，仓位估计为 `null`，不会输出 Infinity。

`cash_per_price_point_estimate = risk_amount / price_risk`

如果声明了 `instrument.point_value` 和 `instrument.quantity_unit`：

`quantity_estimate = cash_per_price_point_estimate / point_value`

`raw_kelly_fraction = p - (1-p) / avg_win_loss_ratio`

`capped_kelly_fraction = clamp(raw_kelly_fraction, 0, kelly_fraction_cap)`

`effective_kelly_fraction = capped_kelly_fraction * kelly_fraction_multiplier`

`price_rank` 为当前 close 在最近窗口 close 中的百分位排名。

历史序列使用同一个 `account.equity` 对每一行做常量权益假设，即 constant-equity hypothetical scenario，不代表账户净值随历史交易变化。

### 上游差异

参考 ABU commit `d602d847677e4c2b77b0a122df30816ea68b5710` 中 ATR/Kelly/价格分位仓位思想。本实现不复制 ABU 代码；只有在输入声明 point value 和 quantity unit 时才输出数量估计，否则只输出 cash-per-price-point。

### 改进纪律

Agent 可加入合约乘数、最小交易单位、组合风险预算、货币换算和相关性约束，但必须显式验证单位，并保留原基线和样本外对照。
