# 方法说明

上游参考：ABU `MetricsBu` 与交易结果汇总，固定提交 `d602d847677e4c2b77b0a122df30816ea68b5710`，许可 GPL-3.0-only。

这是可验证的基线，不是标准答案。Agent 可以改进或修改公式，但必须保留原始 baseline、输入摘要、有效参数、假设、差异、所有试验和固定样本外对照。

## 字段与时序

`portfolio.currency` 只作为币种标签；`portfolio.basis` 记录 equity 曲线含义；`portfolio.no_external_flows: true` 是收益指标前提。若存在出入金，应先在外部重建调整后 equity，再输入本工具。

`equity_curve[].time` 是 equity 观察时间，`available_at` 是该点被研究流程知道的时间。闭合交易必须满足 `entry_time <= exit_time <= available_at <= as_of`。闭合交易的 `cost` 必须和 `gross_pnl - net_pnl` 对齐，避免把费用口径藏进净值。

## 公式

- `total_return = ending_equity / starting_equity - 1`
- `calendar_years = (last_time - first_time) / 365.25 days`
- `CAGR = (ending / starting) ** (1 / calendar_years) - 1`，异常年化值输出 `null`
- `max_drawdown` 使用运行峰值到后续 trough 的相对跌幅
- `periodic_sharpe = (mean(period_returns) * periods_per_year - risk_free_rate) / (std(period_returns) * sqrt(periods_per_year))`
- `win_rate = winning_closed_trades / all_closed_trades`
- `profit_factor = gross_profit / abs(gross_loss)`，没有亏损交易时为 `null`

## 改进建议

可以加入现金流调整、样本标准差、下行风险、时间加权收益、资金占用、滑点拆分或策略层级归因。每个改进都应保留本基线结果，并在相同固定输入与 holdout 上比较，不自动替换 `active-trading` 计划或任何挂载策略。

## 结果交接

把 equity 回撤/收益统计及 closed_trades 归因交回策略或账户复盘；保留币种、资金流和年化口径，不另行重建交易或把同一权益曲线的多个比率当独立盈利证明。

## 使用说明

### 输入

输入必须是 `schema_version: 1`，并提供 `source.id`、`source.kind`、规范 UTC `as_of`。`portfolio.currency` 是展示币种；`portfolio.basis` 只能是 `adjusted_equity` 或 `closed_trade_equity`；`portfolio.no_external_flows` 必须为 `true`，否则本工具不会计算收益率。

`equity_curve` 至少两行，每行需要 `time`、`available_at` 和正数 `equity`，时间严格递增，`available_at <= as_of`。`closed_trades` 可为空；每笔闭合交易需要 `entry_time <= exit_time <= available_at <= as_of`，并提供 `gross_pnl`、`net_pnl`、`cost`，且 `gross_pnl - net_pnl` 必须等于 `cost` 的容差范围内结果。`strategy` 省略时归为 `unclassified`。

### 输出

工具输出总收益、CAGR、最大回撤、声明周期 Sharpe、闭合交易胜率、净盈亏、gross profit/loss、profit factor、总成本和按策略归因。`periods_per_year` 默认 `252`，`risk_free_rate` 默认 `0`。CAGR 使用首尾 equity 的日历时间跨度；跨度过短或年化值异常时会输出 `null` 并在 `warnings` 中说明。

### 局限

本包不重建券商流水、不核对真实成交、不处理出入金，也不证明实盘业绩。ABU 原框架包含更完整的组合、因子和回测指标；本包只提供一个可审计、无依赖、可替换的窄基线。Agent 若改进 Sharpe、现金流、分母、风险暴露或归因口径，必须保留 baseline 与固定 holdout 对照。
