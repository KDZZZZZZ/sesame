# ABU 研究基线插件

ABU 的 18 个研究工具按行情、信号、风险评估和机器学习分为四个按需加载的域包。
每包提供一个 Skill 和一份运行时。每项计算都有等价的 Node.js CLI、合成示例、方法说明和数值回归用例。
完整工具 ID、示例路径、模块与上游目录可在[工具清单](abu-plugins.json)中查阅。

**代码是可修改、可验证的基线，不是标准答案。Agent 可以根据需求改进算法、参数、
特征及验证方法；默认实现和默认参数均不代表最优。**

## 分类与使用场景

| 域包 ID（前缀为 `sesame/`） | 工具 ID | 基线范围 |
| --- | --- | --- |
| `abu-market` | `abu_indicators_analyze` | SMA/EMA、MACD、RSI、布林带、ATR 的窗口与初始化口径 |
| `abu-market` | `abu_trend_analyze` | 回归趋势、通道、路径效率与尺度敏感性 |
| `abu-market` | `abu_price_structure_analyze` | 延迟确认摆动、支撑阻力、黄金分割及拐点确认时刻 |
| `abu-market` | `abu_volatility_analyze` | 滚动收益波动、跳空、ATR、成交量加权均价 |
| `abu-market` | `abu_similarity_analyze` | 收益起止时点精确匹配的 Pearson、Spearman 与方向一致率 |
| `abu-signals` | `abu_stock_screening_analyze` | 显式股票池的价格、动量、趋势和路径效率筛选 |
| `abu-signals` | `abu_breakout_analyze` | 历史窗口突破与收盘信号最早可行动时间 |
| `abu-signals` | `abu_moving_average_analyze` | 快慢均线交叉、窗口敏感性及震荡中的反复触发 |
| `abu-signals` | `abu_trend_pullback_analyze` | 长趋势与短期回撤或反弹的组合条件 |
| `abu-signals` | `abu_seasonality_analyze` | 在指定日历和时区计算已完成历史的星期效应 |
| `abu-risk-eval` | `abu_position_sizing_analyze` | ATR 风险预算、分数凯利、价格分位仓位及数量单位 |
| `abu-risk-eval` | `abu_exit_rules_analyze` | ATR 止损止盈、入场后峰值回撤和持有期退出 |
| `abu-risk-eval` | `abu_trade_metrics_analyze` | 权益绩效、风险与已平仓交易归因 |
| `abu-risk-eval` | `abu_trade_results_audit` | 逐笔订单、成交时序、限价、数量及成本审计 |
| `abu-risk-eval` | `abu_parameter_search_analyze` | 对已提供的开发指标排名，冻结参数选择并校验所选留出结果 |
| `abu-ml` | `abu_ml_features_analyze` | 按可得时点计算回归、分位、波动、ATR、跳空特征 |
| `abu-ml` | `abu_model_lab_analyze` | 在训练段拟合轻量可解释模型，在后续区间评估 |
| `abu-ml` | `abu_trade_judges_analyze` | 用相似的历史已结束交易提供评分与拒绝依据 |

正常调用所需的输入、输出、默认参数、依赖和限制直接来自每个能力的 Schema 与 usage，
由宿主提供给 Agent，无需自行寻找用法。具体公式、差异及研究方法以各包 `README.md` 与
`skills/<域包>/references/<主题>-method.md` 为准。交易裁判不声称与原 UMP/GMM 等价，
回测审计不代替 MT5/vn.py/Backtrader 撮合，轻量模型不冒充完整 sklearn/XGBoost/HMM。

## Agent 使用与改进

公开入口主要为 `abu_<主题>_analyze({input:…})`，逐笔审计为 `abu_trade_results_audit({input:…})`。输入声明 `schema_version:1`、
`source:{id,kind}`、UTC `as_of`、参数与主题数据。时间格式含毫秒；K 线的 `time`
表示收盘时点，`available_at` 表示可被使用的时点。本能力不获取行情，缺失数据应作为
证据缺口保留；不能补造行情或改变来源以满足输入条件。

Native 调用立即返回实际计算结果及 `input_artifact`、`result_artifact` 两个完整 DataRef。
这些不可变引用保留 id、revision、digest、kind、schemaVersion，不能只截取 id 当作
登记数据集 ID。`data_read({ref})` 可把对应固定内容复制到研究目录；输入工件保存
`[{input}]`，结果工件保存不带自引用的计算结果。有效参数、输入/实现摘要、限制和
可得时点与结果一起保存；摘要核对字节身份，不独立证明供应商历史。

各包的 Skill 和合成示例用于需要时核对公式与格式，不是每次调用前的固定步骤。
正常使用已注册能力不需要翻实现源码。需要主动改进算法时，可在研究工作区保存原版和
修改版，以同一固定数据、成本和成交约束比较，并保留假设、参数、成功与失败试验。
训练拟合与参数选择只使用开发证据，固定选型后才使用留出结果验证，避免反过来优化留出集。

在域包根目录执行 `node scripts/<主题>.mjs input.json --out result.json` 可创建新的结果文件，已有路径会报错。
例如在 `abu-risk-eval` 下执行 `node scripts/audit.mjs examples/audit.json --out result.json` 即可复核逐笔审计。
算法变更的发布保留出处、GPL 声明、版本和验证结果。

## 研究与交易组合

`investment-research` 的成员按研究问题调用选定的 ABU 能力，保留完整
`input_artifact` / `result_artifact` 及其参数口径，交接为固定研究成果 `result_ref`。
主 Agent 可将这些结果用于 `sesame/active-trading#trade_plan` 的判断。新增真实风险前要核验
自动交易开关、IPS 硬红线和单次计划边界。

## 来源与维护

ABU 来源固定至 [bbfamily/abu 的 d602d84](https://github.com/bbfamily/abu/tree/d602d847677e4c2b77b0a122df30816ea68b5710)。每包记录主题路径、作者、
差异与 GPL v3 全文，以 GPL-3.0-only 提供源码。公共数学方法用新的 Node 实现，
无旧 Python/NumPy/pandas/sklearn 运行时依赖。未搬入旧行情爬虫、Notebook 控件、
Caffe 演示、书本数据、私有模型或 abuquant.com 当前在线平台。

共享边界由 `scripts/abu-runtime.mjs` 维护，复制入每包保证独立安装；
`node scripts/sync-abu-runtime.mjs --check` 校验一致性，`--write` 同步改动。
行为测试验证数值、边界、时间可见性和训练隔离；真实宿主测试使用临时状态验证安装、
独立加载、资源读取、计算、证据冻结和重启。合成数据测试不证明投资业绩。

源码合入 dev 不等于发布安装归档。已发布目录、归档和标签不可变；安装版本以单独
发布流程后的统一目录为准。实际验证结果见 [验收记录](ABU-VALIDATION.md)。

2026-10-29，逐笔审计从 `abu-backtest-lab` 迁入 `abu-trade-metrics` 并定名为 `abu_trade_results_audit`。
2026-11-28 起，该工具随 `abu-risk-eval` 发布，17 个旧包目录保留历史来源与数值审计证据。[历史退役审查](../api-v1/tests/fixtures/analysis-plugin-retirements.json)
