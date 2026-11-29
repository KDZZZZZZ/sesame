# 方法说明

上游参考：ABU UMP judge 概念，固定提交 `d602d847677e4c2b77b0a122df30816ea68b5710`，许可 GPL-3.0-only。

这是可验证的基线，不是标准答案。Agent 可以改进或修改 judge，但必须保留原始输出、假设、变化、试验、固定 holdout，以及标签在 query 决策前已知的证据。

## 时序合同

query 必须满足 `query.available_at <= query.time <= as_of`。每条完成交易必须满足 `feature_snapshot_at <= decision_time <= outcome_available_at < query.time`。这表示历史标签在本次 query 前已经可见，避免把未来结果用作当时判断。

## 公式

1. 按 `feature_names` 读取 query 和历史交易特征向量。
2. 用历史完成交易计算每个特征的均值和标准差，标准差为 0 时用 1。
3. 标准化 query 与历史向量，计算欧氏距离。
4. 取最近 `k` 个邻居。
5. 权重为 `1 / max(distance, distance_floor)`。
6. `weighted_neighbor_return` 为邻居 return 的加权平均。
7. `score = tanh(weighted_neighbor_return / mean(abs(history_return)))`。

## 改进建议

可以尝试分市场状态、时间衰减、稳健缩放、概率校准、拒绝域外样本或 ABU 风格特征族。但改进结果不得冒充 ABU UMP/GMM 等价实现；必须保留本 baseline 和固定 holdout 对照。

## 结果交接

把 neighbors、距离、历史结果与 decision_hint 交给风险或策略复盘；这是一份近邻证据，不能把 score 和加权收益拆成多个独立批准。

## 使用说明

### 输入

输入需要 `feature_names`、`query` 和 `completed_trades`。`feature_names` 决定所有向量字段的顺序，名称不可重复。`query.time` 是待判断交易的决策时点，`query.available_at` 必须不晚于 `query.time`；`query.features` 必须包含所有特征名。

每条 `completed_trades` 需要 `feature_snapshot_at <= decision_time <= outcome_available_at < query.time`，保证历史交易的结果在本次 query 之前已经可知。`outcome.return` 是本基线使用的历史标签，允许范围为 `[-1, 10]`。

参数包括 `k` 和 `distance_floor`。`k` 默认 `3`，`distance_floor` 防止精确匹配时权重无限大。

### 输出

工具用历史完成交易的特征均值和标准差标准化 query 与历史样本，按欧氏距离选最近 `k` 个邻居，并用 `1 / max(distance, distance_floor)` 加权历史 `return`。输出包括邻居列表、`weighted_neighbor_return`、`score=tanh(weighted / mean(abs(history_return)))` 和 `decision_hint`。

CLI 示例：

```bash
node scripts/trade-judges.mjs examples/trade-judges.json --out result.json
```

通过 Sesame native 工具调用时，宿主会保存固定输入和输出数据集，并返回 `input_artifact` 与 `result_artifact`。CLI 不自动登记数据集。

### 局限

`weighted_neighbor_return` 是历史标签摘要，不是校准后的期望收益，也不是执行开关。ABU UMP 有自己的特征族、GMM/edge judge 和 pickle 状态；本包没有加载这些模型，也不声称等价。Agent 若加入概率校准、分层样本、时间衰减或更强模型，必须保留 baseline、记录标签可见性，并在固定 holdout 上比较。
