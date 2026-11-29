# 方法说明

上游参考：ABU 交易特征与 ML feature 示例，固定提交 `d602d847677e4c2b77b0a122df30816ea68b5710`，许可 GPL-3.0-only。

这是可验证的基线，不是标准答案。Agent 可以改进或修改特征，但必须保留原始 baseline、假设、变化、试验记录和固定 holdout 对照。

## 可见性合同

对每个 `decision_time`，只有 `bar.available_at <= decision_time` 的 bar 能进入计算。当前 bar 只有在它自己的 `available_at` 已到达后才可用；否则最新来源就是上一根已可见 bar。输出中的 `source_until` 是所有实际使用 bar 的最大 `available_at`，用于审计特征是否在决策时已知。

每个决策时点需至少 `max(window,atr_window,rank_window)+1` 根可见 K 线，额外一根提供
收益率与 TR 的前收盘价。任一时点不足会拒绝整个调用，不返回部分特征或填零的预热结果。

## 公式

- 回归斜率：对最近 `window` 个 close，以 `x=0..window-1` 做最小二乘斜率
- close rank：`<= latest_close` 的 close 数量除以 `rank_window`
- realized volatility：最近 `window` 个 close-to-close simple return 的标准差
- ATR：最近 `atr_window` 个 true range 的简单均值，`TR=max(high-low, abs(high-prev_close), abs(low-prev_close))`
- gap：最新可见 bar 的 `open / previous_visible_close - 1`

## 改进建议

可以加入对数收益、Wilder ATR、成交量特征、复权口径、跨品种标准化或标签生成流程。改进时必须明确每个字段的可见时间，保留原版输出，并在固定 holdout 上比较，不能把默认特征当成最优答案。

## 结果交接

把 observations 中 decision_time、available_by 和特征列交给模型或交易近邻计算；标签、训练/评估切分由调用者提供，斜率/ATR 等与已有同口径计算重合时复用，不能把特征再当独立佐证。

## 使用说明

### 输入

输入需要 `schema_version: 1`、`source`、规范 UTC `as_of`、`bars` 和可选 `decision_times`。每根 bar 必须有 `time`、`available_at`、正数 OHLC 和非负 `volume`。`time` 是收盘时间，`available_at` 是该 bar 可被研究流程看到的时间。

参数包括 `window`、`atr_window`、`rank_window`，默认都以 `window=5` 为中心。每个 `decision_time` 必须不晚于 `as_of`。工具只使用 `available_at <= decision_time` 的 bar；如果可见 bar 数不足以覆盖最大窗口加上一根前值，会拒绝输入。

### 输出

每个决策时点输出：

- `close_regression_slope`：最近 `window` 个可见 close 的线性回归斜率
- `close_rank_percentile`：最新 close 在最近 `rank_window` 个可见 close 中的百分位
- `realized_volatility`：最近 `window` 个 close-to-close 收益的标准差
- `atr`：最近 `atr_window` 个 true range 的简单均值
- `gap_from_previous_close`：最新可见 bar 的 open 相对上一可见 close 的比例
- `source_until`：本次特征实际使用数据中的最大 `available_at`

CLI 示例：

```bash
node scripts/ml-features.mjs examples/ml-features.json --out result.json
```

通过 Sesame native 工具调用时，宿主会保存固定输入和输出数据集，并返回 `input_artifact` 与 `result_artifact`。CLI 只生成 JSON，不自动登记数据集。

### 局限

本包不生成标签、不预测、不下单，也不声称复刻 ABU 全量特征族。它只提供可见性严格的少量价格特征。Agent 可以加入成交量、行业、基本面、横截面标准化或更多窗口，但必须保留 baseline、说明变化，并用固定 holdout 检查是否泄漏未来。
