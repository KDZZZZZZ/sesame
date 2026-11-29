# Method: Trend Pullback Rebound

基线只看已可见历史 bars：

- 长窗口收益确认上行趋势。
- 短窗口高点到当前 close 的距离确认回撤。
- 当前 close 高于上一 close 作为最小反弹确认。
- 可选记录当前 close 是否接近长窗口区间的 0.382 回撤。

它不使用未来 swing high/low，不在信号后读取后验确认。

限制：

- 黄金分割只是标签，不是有效性证明。
- 没有交易成本、成交量、板块、波动 regime 或订单薄过滤。
- 参考 ABU commit `d602d847677e4c2b77b0a122df30816ea68b5710`，本实现是独立重写 baseline。

## 结果交接

把趋势、回撤、反弹分项条件及 latest/series 交给价格行为解释；这是一个组合形态判据，三个条件不等于三份独立市场证据。

## 使用说明

### 输入与参数

输入为 UTC 可见 bars。默认参数：

通过 Sesame 原生工具调用时，运行时登记固定输入和输出，返回完整 `input_artifact` 与 `result_artifact`；直接运行 CLI 只把结果写到 stdout 或 `--out` 文件，不自动发布固定成果。

- `trend_window`：长趋势窗口。
- `pullback_window`：短回撤窗口。
- `min_trend_return`：长窗口最小涨幅。
- `min_pullback` / `max_pullback`：短窗口高点到当前 close 的回撤范围。
- `golden_tolerance`：当前 close 距趋势区间 0.382 回撤的容差。

### 公式

`trend_return = (close[t] - close[t-trend_window]) / close[t-trend_window]`

`pullback = (recent_high - close[t]) / recent_high`

`golden_ratio = (trend_high - close[t]) / (trend_high - trend_low)`

若趋势收益达标、短回撤在区间内、当前 close 反弹高于上一 close，则输出候选信号；若同时接近 0.382，则标注 `near_382`。

### 上游差异

参考 ABU commit `d602d847677e4c2b77b0a122df30816ea68b5710` 的趋势回撤与黄金分割示例。本实现只提供一个透明 baseline，不复制 ABU 源码，不声称重现 ABU 完整因子。

### 改进纪律

调阈值、加形态、加量能或接入 Agent 判断时，必须留存原基线输出，并用固定样本外数据验证是否真的改善。
