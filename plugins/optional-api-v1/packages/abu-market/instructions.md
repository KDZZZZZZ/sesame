# ABU 行情分析

从固定行情计算指标、趋势、价格结构、波动和同期收益相似性。 按研究问题选择工具，传入其 schema 声明的固定 JSON。

- `abu_indicators_analyze` 在固定 OHLCV 上计算 SMA、EMA、MACD、RSI、布林带与 ATR，提供可复核的指标基线。
- `abu_trend_analyze` 在固定 OHLCV 上计算滚动收盘价回归斜率、趋势通道和路径效率。
- `abu_price_structure_analyze` 寻找已确认的摆动高低点、聚类支撑阻力与黄金分割参考水平，保留确认时间避免未来信息泄露。
- `abu_volatility_analyze` 计算滚动收盘收益波动、简单 ATR、输入区间量价均价及开盘跳空。
- `abu_similarity_analyze` 比较已提供标的在相同相邻时间区间的收益相关、秩相关和方向相似性。

ATR 要核对窗口和预热口径。指标与波动工具以首根 TR 为 null，取得 N 个有效 TR 需要 N+1 根 K 线。价格拐点按 confirmed_at 使用，相似性须对齐收益区间的两个端点。

复用前核对 source、as_of、参数和 implementation_sha256。保留 input_artifact、result_artifact 与 limitations，改进基线时用同一固定输入和样本外数据比较原结果与修改结果。
