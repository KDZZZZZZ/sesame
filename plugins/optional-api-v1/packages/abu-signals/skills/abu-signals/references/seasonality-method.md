# Method: UTC Weekday Conditional Return

基线将每个 bar 归入 `time` 的 UTC weekday，并统计同 weekday 的历史 close-to-next-close return。

关键约束：

- 对当前 `t`，只允许 `j + 1 < t` 的样本。
- 不使用当前 bar 之后的 return。
- 不做 full-month 聚合。
- 日历假设固定为 UTC bar close，不代表交易所当地时区。

限制：

- 小样本 weekday edge 极易过拟合。
- 不考虑节假日、半日市和夜盘。
- 上游参考 ABU commit `d602d847677e4c2b77b0a122df30816ea68b5710`，本实现是独立 GPL baseline。

## 结果交接

把每个 UTC 星期的历史样本数和当时可得统计交给实验假设；交易所日历与未来事件需要独立信息来源，不把历史星期效应当作未来事件日历。

## 使用说明

### 输入与参数

输入为 UTC close bars。参数：

通过 Sesame 原生工具调用时，运行时登记固定输入和输出，返回完整 `input_artifact` 与 `result_artifact`；直接运行 CLI 只把结果写到 stdout 或 `--out` 文件，不自动发布固定成果。

- `min_samples`：生成方向标签所需最小历史样本数。

### 公式

对当前 bar 的 UTC weekday，只使用更早的、已完成的 close-to-next-close return：

`return[j] = (close[j+1] - close[j]) / close[j]`

样本条件：`weekday(time[j]) == weekday(time[t])` 且 `j + 1 < t`。

因此当前 bar 到未来下一 bar 的收益不会进入自身统计，也不计算完整月份未来聚合。

### 上游差异

参考 ABU commit `d602d847677e4c2b77b0a122df30816ea68b5710` 的 weekday 统计思想。本实现只保留最小可审计 UTC weekday 条件收益，不复制 ABU 代码，不声称适配交易所节假日日历。

### 改进纪律

若改成交易所日历、月内效应或 session 分桶，必须显式写出日历来源、缺失日处理、样本外切分和成本假设。
