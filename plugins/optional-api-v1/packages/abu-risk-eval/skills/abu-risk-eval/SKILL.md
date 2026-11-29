---
name: abu-risk-eval
description: 计算仓位与退出规则，评估权益绩效、订单与成交质量，以及开发选型和留出期表现。
license: GPL-3.0-only
---

# ABU 风险与评估

选择与现有证据匹配的工具。每项方法说明列出输入口径、公式、已知局限和结果交接方式。

- `abu_position_sizing_analyze` 在明确权益、币种和标的单位假设下计算 ATR 风险预算、分数 Kelly 与价格排名仓位基线。 [仓位计算基线](references/position-sizing-method.md)
- `abu_exit_rules_analyze` 针对一个已声明的假设持仓计算 ATR 止损、止盈、追踪回撤与最长持有期退出观察。 [退出规则基线](references/exit-rules-method.md)
- `abu_trade_metrics_analyze` 从固定权益曲线和已平仓交易计算回撤、收益风险与交易归因，保留成本口径。 [交易绩效](references/trade-metrics-method.md)
- `abu_trade_results_audit` 交易结果诊断：审计已提供订单和成交的时序、限价、数量、标的一致性和显式成本；bars可省略，不要求权益曲线，不执行回测。 [逐笔订单与成交审计](references/audit-method.md)
- `abu_parameter_search_analyze` 对已完成实验的有限网格指标排序，冻结开发期选型，再核对该固定选型的留出期证据；不运行策略。 [参数实验基线](references/parameter-search-method.md)

仓位计算和退出规则以首根 high-low 初始化 TR。数量须结合账户币种和合约单位核对。绩效读取扣除外部现金流的权益，逐笔审计独立读取订单和成交。参数先用开发试验冻结，再验证固定组合的留出样本。

先核对来源、时间、单位及已有工件，再选择计算或复用。保留真实缺值与预热状态。合成样本始终标为演示。同源派生量合并解释。

改进或修改基线时记录输入、参数、原始结果、修改假设和失败试验，用同一固定样本外数据比较。保留输入与结果的完整工件引用，供后续研究复核。
