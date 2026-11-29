# Method: Prior-Window Breakout

基线只使用当前 bar 已经 `available_at` 的 close，以及此前 `lookback` 根 bar 的 high/low。

公式：

- `lookback_high = max(high[t-lookback..t-1])`
- `lookback_low = min(low[t-lookback..t-1])`
- `long = close[t] > lookback_high`
- `short = close[t] < lookback_low`

可见性：

- `time <= available_at <= as_of`
- 每根 bar 严格按 `time` 递增
- `decision_available_at` 是参与当前输出的最大 `available_at`

限制：

- close-based breakout 不处理 intrabar 突破后回落。
- 不估计成交价、盘口、滑点、涨跌停或市场会话。
- ABU 上游 GPL-3.0-only，参考 commit `d602d847677e4c2b77b0a122df30816ea68b5710`；本实现是独立基线。

## 结果交接

把区间边界、latest/series 和 decision_available_at 交给价格行为或策略假设；已有相同 lookback 的突破计算可复用，是否适合交易由上层结合其他证据决定。

## 使用说明

### 输入

读取 `schema_version: 1`、`source`、`as_of`、`parameters` 和 `bars`。每根 bar 使用 UTC `time` 与 `available_at`，并且必须满足 `time <= available_at <= as_of`。示例见 `examples/breakout.json`。

通过 Sesame 原生工具调用时，运行时登记固定输入和输出，返回完整 `input_artifact` 与 `result_artifact`；直接运行 CLI 只把结果写到 stdout 或 `--out` 文件，不自动发布固定成果。

参数：

- `lookback`： prior window 长度，默认 20。
- `direction`：`both`、`long` 或 `short`。

### 公式

对第 `i` 根 bar，若 `i < lookback`，输出 warmup。否则只看 `[i-lookback, i-1]` 的最高 high 和最低 low：

- `close[i] > max(high[i-lookback..i-1])`：prior high close breakout。
- `close[i] < min(low[i-lookback..i-1])`：prior low close breakdown。

信号的最早动作时间是信号 bar 的 `available_at` 之后的下一时段，插件不模拟成交价、滑点或订单。

### 上游差异

参考 ABU commit `d602d847677e4c2b77b0a122df30816ea68b5710` 中 FactorBuyBreak / FactorSellBreak 的思想家族。本实现是独立重写的最小闭合版本，没有复制 ABU 代码，也不声称等价于 ABU 的完整撮合、风控或当前商业平台。

### 改进纪律

改进 Agent 必须保存 baseline 结果，写明 `hypothesis`、`change`、`trial`、固定数据、成本假设和 holdout。不能用未来 bar 调参后覆盖原始基线，不能把研究观察直接升级成挂单。
