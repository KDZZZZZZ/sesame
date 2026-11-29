# ABU 行情分析

`sesame/abu-market` 从固定行情计算指标、趋势、价格结构、波动和同期收益相似性。 每个工具可独立调用。

| 工具 | 方法 | 合成输入 | 离线模块 |
| --- | --- | --- | --- |
| `abu_indicators_analyze` | [技术指标基线](skills/abu-market/references/indicators-method.md) | [indicators.json](examples/indicators.json) | [indicators.mjs](scripts/indicators.mjs) |
| `abu_trend_analyze` | [趋势分析基线](skills/abu-market/references/trend-method.md) | [trend.json](examples/trend.json) | [trend.mjs](scripts/trend.mjs) |
| `abu_price_structure_analyze` | [价格结构基线](skills/abu-market/references/price-structure-method.md) | [price-structure.json](examples/price-structure.json) | [price-structure.mjs](scripts/price-structure.mjs) |
| `abu_volatility_analyze` | [波动与跳空基线](skills/abu-market/references/volatility-method.md) | [volatility.json](examples/volatility.json) | [volatility.mjs](scripts/volatility.mjs) |
| `abu_similarity_analyze` | [同期收益相似性基线](skills/abu-market/references/similarity-method.md) | [similarity.json](examples/similarity.json) | [similarity.mjs](scripts/similarity.mjs) |

工具契约中保留的通用示例文件名对应上表中各工具的合成输入。

在包目录中运行示例，或把示例文件替换为自己的固定输入。省略 `--out` 时结果写入标准输出。指定输出文件时采用独占创建，已有文件会触发 `EEXIST`。

```sh
node scripts/indicators.mjs examples/indicators.json --out result.json
```

宿主调用传入 `{ input }`，输入包含真实的 `source`、`as_of` 和方法所需证据。`input_artifact` 与 `result_artifact` 分别冻结输入和结果，可用 `data_read({ref})` 复读。CLI 只读写 JSON。

各方法共用包内 `scripts/runtime.mjs`。计算摘要 `implementation_sha256` 覆盖实际算法与 runtime 字节。修改公式时保留原基线、假设、试验记录与固定样本外对照。

数值回归见 `tests/baseline.test.mjs`。研究基线以及修改以 GPL-3.0-only 发布。[上游源码与改造说明](PROVENANCE.md) · [许可证](LICENSE)
