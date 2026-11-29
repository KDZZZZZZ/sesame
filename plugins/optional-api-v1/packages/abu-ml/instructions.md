# ABU 特征与机器学习

按决策时点提取交易特征，训练与评估轻量模型，用已结束的历史交易做近邻比较。 按研究问题选择工具，传入其 schema 声明的固定 JSON。

- `abu_ml_features_analyze` 在明确的决策时间点提取当时已经可见的趋势、价格排名、波动、ATR 与跳空特征。
- `abu_model_lab_analyze` 使用明确分离的训练/评估数据拟合小型线性回归或逻辑回归，并输出可解释的参数和时间顺序评估。
- `abu_trade_judges_analyze` 从查询时点前已结束的历史交易中寻找特征近邻，给出可解释的相似样本评分。

以每个决策时点实际可见的 K 线制作特征。缩放与拟合只用训练集，评估保留独立样本。近邻参照只取查询前已结束且结果已知的交易，记录数量、距离与覆盖。

复用前核对 source、as_of、参数和 implementation_sha256。保留 input_artifact、result_artifact 与 limitations，改进基线时用同一固定输入和样本外数据比较原结果与修改结果。
