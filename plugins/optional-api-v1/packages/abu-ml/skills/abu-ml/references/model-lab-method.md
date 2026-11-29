# 方法说明

上游参考：ABU ML demo 概念，固定提交 `d602d847677e4c2b77b0a122df30816ea68b5710`，许可 GPL-3.0-only。

这是可验证的基线，不是标准答案。Agent 可以改进或修改模型，但必须保留原始 baseline、训练/评估分离、假设、变化、试验和固定 holdout 证据。

## 数据合同

`feature_names` 定义向量顺序，名称不可重复。每行 `features` 必须包含所有特征。当前实现要求：

- `time <= available_at <= label_available_at <= as_of`
- `available_at <= time`，即特征在该行决策点前已可见
- eval 行必须全部晚于 train 行
- 所有 train 标签必须早于第一条 eval 决策时间可见

这套约束防止训练标签或评估特征泄漏到历史决策中。

## 训练公式

训练集计算每个特征的均值和标准差，标准差为 0 时用 1。特征缩放后加截距项。`regression` 使用线性预测；`logistic` 使用 `sigmoid(dot(w, x))`，并裁剪 sigmoid 输入到 `[-40, 40]`。优化为固定次数梯度下降，非截距权重加 `l2` 正则。

输出的 `scaler`、`coefficients` 和 `chronological_eval` 都来自同一固定输入。评估阶段不重新缩放、不重新训练、不洗牌。

## 改进建议

可以加入稳健缩放、类别特征、正则选择、概率校准、更多指标或外部模型。任何改进都应复制并保留 baseline 输出，声明模型和参数变化，并在相同固定 eval/holdout 上报告结果；不要把默认线性结果称为最优模型。

## 结果交接

把 scaler、coefficients、train_rows/eval_rows 和 chronological_eval 交给实验流程比较误差；特征生产、标签设计、参数选择和部署仍由调用者统筹，不能由本次评估结果倒选训练特征。

## 使用说明

### 输入

输入需要 `feature_names` 和 `rows`。每行必须包含 `time`、`available_at`、`label_available_at`、`split`、`features` 和 `label`。`split` 只能是 `train` 或 `eval`。特征必须在 `time` 决策点前可见，当前实现要求 `available_at <= time`；标签必须满足 `time <= available_at <= label_available_at <= as_of`。

`task` 可以是 `regression` 或 `logistic`。logistic 标签只能是 `0` 或 `1`。参数包括 `learning_rate`、`iterations` 和 `l2`。训练预算限制为 `train_rows * (feature_count + 1) * iterations <= 5,000,000`。

### 输出

工具只用 train 行拟合均值、标准差和线性权重。所有 eval 行必须在所有 train 行之后，且所有训练标签必须在第一条 eval 决策前可见。输出包括训练/评估行数、训练集 scaler、线性系数，以及 eval 行的 prediction、actual、MSE；logistic 额外输出按 `0.5` 阈值计算的 accuracy。

CLI 示例：

```bash
node scripts/model-lab.mjs examples/model-lab.json --out result.json
```

通过 Sesame native 工具调用时，宿主会保存固定输入和输出数据集，并返回 `input_artifact` 与 `result_artifact`。CLI 只生成 JSON，不自动登记数据集。

### 局限

本包不是生产模型框架，不做交叉验证、调参搜索、特征选择或隐藏 refit。ABU 旧 demo 包含更广的 sklearn 包装和随机 fold；本包刻意保留一个小而可复核的 chronological baseline。不要把 eval 描述为样本外，除非输入 split 确实代表未来未见数据。Agent 若替换模型，必须保留 train-only scaler、固定 eval/holdout 和 baseline 对照。
