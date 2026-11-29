# ABU 风险与评估

`sesame/abu-risk-eval` 计算仓位与退出规则，评估权益绩效、订单与成交质量，以及开发选型和留出期表现。 每个工具可独立调用。

| 工具 | 方法 | 合成输入 | 离线模块 |
| --- | --- | --- | --- |
| `abu_position_sizing_analyze` | [仓位计算基线](skills/abu-risk-eval/references/position-sizing-method.md) | [position-sizing.json](examples/position-sizing.json) | [position-sizing.mjs](scripts/position-sizing.mjs) |
| `abu_exit_rules_analyze` | [退出规则基线](skills/abu-risk-eval/references/exit-rules-method.md) | [exit-rules.json](examples/exit-rules.json) | [exit-rules.mjs](scripts/exit-rules.mjs) |
| `abu_trade_metrics_analyze` | [交易绩效](skills/abu-risk-eval/references/trade-metrics-method.md) | [trade-metrics.json](examples/trade-metrics.json) | [trade-metrics.mjs](scripts/trade-metrics.mjs) |
| `abu_trade_results_audit` | [逐笔订单与成交审计](skills/abu-risk-eval/references/audit-method.md) | [audit.json](examples/audit.json) | [audit.mjs](scripts/audit.mjs) |
| `abu_parameter_search_analyze` | [参数实验基线](skills/abu-risk-eval/references/parameter-search-method.md) | [parameter-search.json](examples/parameter-search.json) | [parameter-search.mjs](scripts/parameter-search.mjs) |

工具契约中保留的通用示例文件名对应上表中各工具的合成输入。参数选型另有[开发阶段输入](examples/development.json)，与表中的留出阶段输入配合使用。

在包目录中运行示例，或把示例文件替换为自己的固定输入。省略 `--out` 时结果写入标准输出。指定输出文件时采用独占创建，已有文件会触发 `EEXIST`。

```sh
node scripts/position-sizing.mjs examples/position-sizing.json --out result.json
```

宿主调用传入 `{ input }`，输入包含真实的 `source`、`as_of` 和方法所需证据。`input_artifact` 与 `result_artifact` 分别冻结输入和结果，可用 `data_read({ref})` 复读。CLI 只读写 JSON。

各方法共用包内 `scripts/runtime.mjs`。计算摘要 `implementation_sha256` 覆盖实际算法与 runtime 字节。修改公式时保留原基线、假设、试验记录与固定样本外对照。

数值回归见 `tests/baseline.test.mjs`。研究基线以及修改以 GPL-3.0-only 发布。[上游源码与改造说明](PROVENANCE.md) · [许可证](LICENSE)
