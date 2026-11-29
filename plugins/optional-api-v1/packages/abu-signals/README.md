# ABU 筛选与信号

`sesame/abu-signals` 在给定股票池或历史 K 线上计算筛选得分、突破、均线、趋势回撤和日历信号。 每个工具可独立调用。

| 工具 | 方法 | 合成输入 | 离线模块 |
| --- | --- | --- | --- |
| `abu_stock_screening_analyze` | [股票筛选基线](skills/abu-signals/references/stock-screening-method.md) | [stock-screening.json](examples/stock-screening.json) | [stock-screening.mjs](scripts/stock-screening.mjs) |
| `abu_breakout_analyze` | [突破信号基线](skills/abu-signals/references/breakout-method.md) | [breakout.json](examples/breakout.json) | [breakout.mjs](scripts/breakout.mjs) |
| `abu_moving_average_analyze` | [均线信号基线](skills/abu-signals/references/moving-average-method.md) | [moving-average.json](examples/moving-average.json) | [moving-average.mjs](scripts/moving-average.mjs) |
| `abu_trend_pullback_analyze` | [趋势回撤基线](skills/abu-signals/references/trend-pullback-method.md) | [trend-pullback.json](examples/trend-pullback.json) | [trend-pullback.mjs](scripts/trend-pullback.mjs) |
| `abu_seasonality_analyze` | [日历效应基线](skills/abu-signals/references/seasonality-method.md) | [seasonality.json](examples/seasonality.json) | [seasonality.mjs](scripts/seasonality.mjs) |

工具契约中保留的通用示例文件名对应上表中各工具的合成输入。

在包目录中运行示例，或把示例文件替换为自己的固定输入。省略 `--out` 时结果写入标准输出。指定输出文件时采用独占创建，已有文件会触发 `EEXIST`。

```sh
node scripts/stock-screening.mjs examples/stock-screening.json --out result.json
```

宿主调用传入 `{ input }`，输入包含真实的 `source`、`as_of` 和方法所需证据。`input_artifact` 与 `result_artifact` 分别冻结输入和结果，可用 `data_read({ref})` 复读。CLI 只读写 JSON。

各方法共用包内 `scripts/runtime.mjs`。计算摘要 `implementation_sha256` 覆盖实际算法与 runtime 字节。修改公式时保留原基线、假设、试验记录与固定样本外对照。

数值回归见 `tests/baseline.test.mjs`。研究基线以及修改以 GPL-3.0-only 发布。[上游源码与改造说明](PROVENANCE.md) · [许可证](LICENSE)
