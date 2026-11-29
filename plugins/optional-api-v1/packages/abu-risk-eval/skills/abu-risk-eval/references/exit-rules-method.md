# Method: ATR Exit Rules

`position.entry_time` 必须对齐输入中的一根 bar close。基线从 entry 后一根 bar 开始评估持仓后的 high/low extrema，避免 entry bar 内入场前价格影响 trailing stop。ATR 可以使用已可见的入场前历史完成 warmup；固定持有期退出不依赖 ATR。

True range:

`max(high-low, abs(high-prev_close), abs(low-prev_close))`

有前收盘价时使用上述公式；首根输入没有前收盘价，本基线用 `high-low` 初始化 TR。ATR 为最近
`atr_window` 个 TR 的简单平均，累计 N 根输入即可得首个 N 期 ATR；不足时为 null。
abu_indicators_analyze / abu_volatility_analyze 的首根 TR 为 null，需 N+1 根输入，不能把这两种初始窗口口径混用。
long 和 short 的 stop loss / stop win / trailing stop 按方向反转。

限制：

- 输出不是订单，也不代表一定能成交。
- 没有最小跳动、保证金、滑点、交易时段、涨跌停或部分仓位处理。
- 上游参考 ABU commit `d602d847677e4c2b77b0a122df30816ea68b5710`，本实现是独立 baseline。

## 结果交接

把 latest/series、first_exit 和假设持仓一起交给风险研究；触发点只是规则观察，是否执行平仓由执行能力依据实际账户另行处理。

## 使用说明

### 输入与参数

除 `bars` 外，需要：

通过 Sesame 原生工具调用时，运行时登记固定输入和输出，返回完整 `input_artifact` 与 `result_artifact`；直接运行 CLI 只把结果写到 stdout 或 `--out` 文件，不自动发布固定成果。

```json
{ "position": { "side": "long", "entry_time": "...Z", "entry_price": 100 } }
```

参数：

- `atr_window`
- `stop_loss_atr`
- `stop_win_atr`
- `trailing_atr`
- `max_holding_bars`

### 公式

`position.entry_time` 必须对齐输入中的一根 bar close。因为输入没有 bar open 时间，entry bar 的 high/low 可能发生在入场前，所以持仓内 extrema 从 entry 后一根 bar 开始计算；ATR 可以使用已经可见的入场前历史完成 warmup。固定持有期退出不依赖 ATR，ATR 还在 warmup 时也会生效。long:

- `close <= entry_price - stop_loss_atr * ATR`
- `close >= entry_price + stop_win_atr * ATR`
- `best_high_since_entry - close >= trailing_atr * ATR`
- `holding_bars >= max_holding_bars`

short 方向反向。

### 上游差异

参考 ABU commit `d602d847677e4c2b77b0a122df30816ea68b5710` 中 ATR stop 与 N-day exit 思想。本实现是独立重写的观察器，不复制 ABU 代码，不发单、不平仓。

### 改进纪律

Agent 可以接入真实持仓、bar open timestamp、成本和执行策略来改进这个保守假设，但必须把研究观察与实际订单分开，并保留原基线和样本外对照。
