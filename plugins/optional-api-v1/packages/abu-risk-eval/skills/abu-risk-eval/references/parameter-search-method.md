# 方法

来源参考：`bbfamily/abu` commit `d602d847677e4c2b77b0a122df30816ea68b5710` 中的网格搜索和交叉验证思路，许可证 GPL-3.0-only。本实现是可修改、可验证的基线，不是标准答案；Agent 可以按需求改进，但要保留原始输出、假设、变更、试验和固定 holdout 对照。

输入只接受有限 JSON 证据，不执行策略代码或任意表达式。网格值必须是有限的 number/string/boolean，参数名排序后展开；指标由 `objective_metric` 指定，方向为 `maximize` 或 `minimize`。

`phase: "development"`：

- 拒绝传入 `frozen_selection`，避免复用或伪造旧选择。
- 拒绝任何 holdout trial。
- 只用 `split: "development"` 的已可见 trial 排名。
- 选择排名第一的参数，`selected_at` 固定为本次输入的 `as_of`。
- 输出 `development_sha256`、`grid_sha256`、`objective_sha256`、`parameter_hash` 和 `selection_sha256`。

`phase: "holdout"`：

- 必须传入前一次 development 输出的完整 `frozen_selection`。
- 重新计算 development/grid/objective 哈希并逐项匹配。
- 要求 `development.available_at <= selected_at <= as_of`，并且 `selected_at < holdout.available_at`。
- holdout 证据只能包含已冻结参数，非选中参数的 holdout trial 会被拒绝。

这些哈希只能证明当前 JSON 记录内部声明一致，不能单独证明用户没有提前看过 holdout。用户或运行时必须把 development 产物作为外部冻结 artifact 保存。

## 结果交接

把 development_rank 和 frozen_selection 交回实验流程，留出核验传回同一完整 frozen_selection；该工具只比较已有试验指标，不负责取数、运行试验或提出新的调参方向。

## 使用说明

### 两阶段使用

输入包含 `schema_version: 1`、`source`、规范 UTC `as_of`、`grid` 和 `trials`。每条试验声明 `parameters`、`split`、`available_at` 及 `metrics`。在 `parameters` 中设置 `phase`、`objective_metric`、`direction`（`maximize` 或 `minimize`）和可选 `max_grid_points`。

1. `development`：只接受开发期指标，拒绝传入 `frozen_selection` 和留出指标。按指定目标排序，选择排名首位的参数，以 `as_of` 作为选择时点，输出新的 `observations.frozen_selection`。
2. 在对话之外冻结这份选择记录和开发证据。
3. `holdout`：传入相同开发试验、完整原始 `frozen_selection`，以及仅针对选中参数的留出指标。选择时点不得晚于当前 `as_of`，必须不早于开发证据可得时间，并严格早于留出证据可得时间。

```bash
node scripts/parameter-search.mjs examples/development.json --out development-result.json
node scripts/parameter-search.mjs examples/parameter-search.json --out holdout-result.json
```

这两个文件是配套的合成示例。真实使用须先运行开发阶段，再把实际返回的选择记录复制到留出输入，不沿用示例摘要。原生工具 `abu_parameter_search_analyze({input})` 自动保存输入及结果数据集，返回 `input_artifact` 与 `result_artifact`；CLI 不自动登记数据集，且拒绝覆盖已有输出文件。

### 范围和改进

摘要检验声明的网格、目标、开发证据和选择是否自洽，不能证明调用者从未看到留出数据。ABU 原框架有更完整的因子搜索；本包不执行策略或任意表达式，全部指标由固定 JSON 提供。Agent 可以改进搜索和选择方法，但应保留原基线、每次试验及同一固定样本外对照。
