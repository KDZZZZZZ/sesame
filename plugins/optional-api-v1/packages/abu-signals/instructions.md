# ABU 筛选与信号

在给定股票池或历史 K 线上计算筛选得分、突破、均线、趋势回撤和日历信号。 按研究问题选择工具，传入其 schema 声明的固定 JSON。

- `abu_stock_screening_analyze` 在给定股票池内按动量、趋势、价格位置与路径效率生成透明的横截面排名。
- `abu_breakout_analyze` 用当前收盘价与此前 lookback 根 K 线的高低点比较，计算向上/向下突破研究信号。
- `abu_moving_average_analyze` 计算快慢简单均线及交叉方向，比较固定数据上的趋势信号。
- `abu_trend_pullback_analyze` 组合长趋势、短回撤及反弹条件，输出趋势中回撤的研究观察。
- `abu_seasonality_analyze` 使用每个决策时点之前已结束的收益对，统计 UTC 星期效应。

横截面排名使用同一截止时点的股票池。突破窗口排除当前 K 线，日历分组只计入当时已完成的收益。解读信号时保留最早可知时间与预热缺值。

复用前核对 source、as_of、参数和 implementation_sha256。保留 input_artifact、result_artifact 与 limitations，改进基线时用同一固定输入和样本外数据比较原结果与修改结果。
