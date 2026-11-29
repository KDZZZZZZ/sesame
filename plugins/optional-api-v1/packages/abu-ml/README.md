# ABU 特征与机器学习

`sesame/abu-ml` 按决策时点提取交易特征，训练与评估轻量模型，用已结束的历史交易做近邻比较。 每个工具可独立调用。

| 工具 | 方法 | 合成输入 | 离线模块 |
| --- | --- | --- | --- |
| `abu_ml_features_analyze` | [交易特征基线](skills/abu-ml/references/ml-features-method.md) | [ml-features.json](examples/ml-features.json) | [ml-features.mjs](scripts/ml-features.mjs) |
| `abu_model_lab_analyze` | [轻量模型基线](skills/abu-ml/references/model-lab-method.md) | [model-lab.json](examples/model-lab.json) | [model-lab.mjs](scripts/model-lab.mjs) |
| `abu_trade_judges_analyze` | [历史交易裁判基线](skills/abu-ml/references/trade-judges-method.md) | [trade-judges.json](examples/trade-judges.json) | [trade-judges.mjs](scripts/trade-judges.mjs) |

工具契约中保留的通用示例文件名对应上表中各工具的合成输入。

在包目录中运行示例，或把示例文件替换为自己的固定输入。省略 `--out` 时结果写入标准输出。指定输出文件时采用独占创建，已有文件会触发 `EEXIST`。

```sh
node scripts/ml-features.mjs examples/ml-features.json --out result.json
```

宿主调用传入 `{ input }`，输入包含真实的 `source`、`as_of` 和方法所需证据。`input_artifact` 与 `result_artifact` 分别冻结输入和结果，可用 `data_read({ref})` 复读。CLI 只读写 JSON。

各方法共用包内 `scripts/runtime.mjs`。计算摘要 `implementation_sha256` 覆盖实际算法与 runtime 字节。修改公式时保留原基线、假设、试验记录与固定样本外对照。

数值回归见 `tests/baseline.test.mjs`。研究基线以及修改以 GPL-3.0-only 发布。[上游源码与改造说明](PROVENANCE.md) · [许可证](LICENSE)
