---
name: abu-signals
description: 在给定股票池或历史 K 线上计算筛选得分、突破、均线、趋势回撤和日历信号。
license: GPL-3.0-only
---

# ABU 筛选与信号

选择与现有证据匹配的工具。每项方法说明列出输入口径、公式、已知局限和结果交接方式。

- `abu_stock_screening_analyze` 在给定股票池内按动量、趋势、价格位置与路径效率生成透明的横截面排名。 [股票筛选基线](references/stock-screening-method.md)
- `abu_breakout_analyze` 用当前收盘价与此前 lookback 根 K 线的高低点比较，计算向上/向下突破研究信号。 [突破信号基线](references/breakout-method.md)
- `abu_moving_average_analyze` 计算快慢简单均线及交叉方向，比较固定数据上的趋势信号。 [均线信号基线](references/moving-average-method.md)
- `abu_trend_pullback_analyze` 组合长趋势、短回撤及反弹条件，输出趋势中回撤的研究观察。 [趋势回撤基线](references/trend-pullback-method.md)
- `abu_seasonality_analyze` 使用每个决策时点之前已结束的收益对，统计 UTC 星期效应。 [日历效应基线](references/seasonality-method.md)

横截面排名使用同一截止时点的股票池。突破窗口排除当前 K 线，日历分组只计入当时已完成的收益。解读信号时保留最早可知时间与预热缺值。

先核对来源、时间、单位及已有工件，再选择计算或复用。保留真实缺值与预热状态。合成样本始终标为演示。同源派生量合并解释。

改进或修改基线时记录输入、参数、原始结果、修改假设和失败试验，用同一固定样本外数据比较。保留输入与结果的完整工件引用，供后续研究复核。
