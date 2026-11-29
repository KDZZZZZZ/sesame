---
name: abu-market
description: 从固定行情计算指标、趋势、价格结构、波动和同期收益相似性。
license: GPL-3.0-only
---

# ABU 行情分析

选择与现有证据匹配的工具。每项方法说明列出输入口径、公式、已知局限和结果交接方式。

- `abu_indicators_analyze` 在固定 OHLCV 上计算 SMA、EMA、MACD、RSI、布林带与 ATR，提供可复核的指标基线。 [技术指标基线](references/indicators-method.md)
- `abu_trend_analyze` 在固定 OHLCV 上计算滚动收盘价回归斜率、趋势通道和路径效率。 [趋势分析基线](references/trend-method.md)
- `abu_price_structure_analyze` 寻找已确认的摆动高低点、聚类支撑阻力与黄金分割参考水平，保留确认时间避免未来信息泄露。 [价格结构基线](references/price-structure-method.md)
- `abu_volatility_analyze` 计算滚动收盘收益波动、简单 ATR、输入区间量价均价及开盘跳空。 [波动与跳空基线](references/volatility-method.md)
- `abu_similarity_analyze` 比较已提供标的在相同相邻时间区间的收益相关、秩相关和方向相似性。 [同期收益相似性基线](references/similarity-method.md)

ATR 要核对窗口和预热口径。指标与波动工具以首根 TR 为 null，取得 N 个有效 TR 需要 N+1 根 K 线。价格拐点按 confirmed_at 使用，相似性须对齐收益区间的两个端点。

先核对来源、时间、单位及已有工件，再选择计算或复用。保留真实缺值与预热状态。合成样本始终标为演示。同源派生量合并解释。

改进或修改基线时记录输入、参数、原始结果、修改假设和失败试验，用同一固定样本外数据比较。保留输入与结果的完整工件引用，供后续研究复核。
