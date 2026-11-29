# Method: Dual Moving Average Cross

基线用简单移动平均和当前已可见 close。

公式：

- `fast_sma = mean(last fast_window closes)`
- `slow_sma = mean(last slow_window closes)`
- bullish cross: previous `fast <= slow` and current `fast > slow`
- bearish cross: previous `fast >= slow` and current `fast < slow`

可见性与限制：

- 输出只在 slow window 完成后有效。
- 不使用未来价格确认交叉。
- 不包含成本、滑点、成交量过滤或市场状态过滤。
- 上游参考 ABU commit `d602d847677e4c2b77b0a122df30816ea68b5710`，本实现是独立 GPL 基线。

## 结果交接

把 fast_sma、slow_sma、signal 和证据可得时间交给趋势解释或策略研究；若已有相同窗口的均线序列可复用，交叉为同一价格序列的派生观察。

## 使用说明

### 输入与参数

`bars` 必须是已按 UTC close time 递增且在 `as_of` 前可见的数据。

通过 Sesame 原生工具调用时，运行时登记固定输入和输出，返回完整 `input_artifact` 与 `result_artifact`；直接运行 CLI 只把结果写到 stdout 或 `--out` 文件，不自动发布固定成果。

- `fast_window`：短均线窗口，默认 5。
- `slow_window`：长均线窗口，默认 20，必须大于短窗口。

### 公式

`fast_sma[t] = mean(close[t-fast_window+1..t])`

`slow_sma[t] = mean(close[t-slow_window+1..t])`

当上一根 `fast <= slow` 且当前 `fast > slow`，输出 `fast_crossed_above_slow`。反向则输出 `fast_crossed_below_slow`。warmup 阶段输出 `null`。

### 上游差异

参考 ABU commit `d602d847677e4c2b77b0a122df30816ea68b5710` 的 `AbuDoubleMaBuy` / `AbuDoubleMaSell` 思路。本插件只实现 close-based 交叉观察，不复制 ABU 代码，也不接入其回测撮合。

### 改进纪律

任何优化窗口、过滤器或退出组合都要记录原基线、假设、变更和固定样本外结果。不要在同一段历史上同时找窗口和宣称效果。
