# 组件与编排

`components_list` 按表达关系查目录，`components_describe` 返回精确 schema 与最小示例；38 种图表和 15 种内容块均可用，`report.highlights` 是首屏关键结果入口。

```js
components_show({ title: "范围内的位置", lead: "演示：观测值位于区间中部偏上。", highlights: [{ label: "观测值", value: 6 }], target: "report", provenance_kind: "demo", components: [
  { type: "range", label: "观测值", min: 2, max: 8, value: 6 }
] })
```

完整报告使用 `title`、`lead`、`highlights`（1–6 项）和至少一个有内容的 `content.sections`；`target=answer` 独立组件无需报告骨架。`group` 与 `details` 最多嵌套 5 层。

## 两类常见版型

- **决策简报 / 交易方案（Brief）**：可选 `style:{custom:{reason:"紧凑展示交易方案",tokens:{density:"compact"}}}`。结构为：`lead` → 2–4 个极短 `highlights`（值 ≤ 10 字）→ 首屏紧凑**核心参数表**（标的、方向、触发/入场区、止损、止盈、风险额、失效时间）→ “核心逻辑与关键位（配足量上下文图）” → “主要反例与放弃项（紧凑表）” → 最多 1 个折叠证据框。
- **深度研究 / 策略报告（Article）**：默认 `comfortable` 密度。按问题拆 `H2` 章节，节内用 Markdown `###`（`H3`）和列表拆清支撑、机制与反证；避免整篇平铺大段文字。

## 组件分工与信息量门槛

- **先选合适载体，不为凑图画图**：
  - 1–3 个数字或简单条件 → 直接写正文、列表或紧凑表格；
  - `highlights[].value` → 只放短数字或极短状态（≤ 10 个中文字），把限定语放进 `label` 或正文；
  - `candlestick` → 原则上 ≥ 12 根 K 线（最好 20–40 根以呈现结构与支撑阻力）；若只有 3–5 根 K 线，改用价格区间表或 `range`；
  - `bar` / `hbar` → 少于 3 项优先正文/表格；若确需绘制，渲染器会按行数自适应高度，不强行设 300px；
  - `details` → 常规 ≤ 1–2 个，只放数据源与样本明细，不把未精简正文塞进 4–5 个折叠框。
- **建立清晰层次**：`section.title` 为 `H2`，节内不同任务用 `{type:"markdown",text:"### ...\n\n..."}`（不与紧邻 `chart.title` 同名重复）。`group`（`stack` / `columns`）用于并排对比或联动 `controls`。

## 图型选择速查

| 数据关系 | 优先表达 | 使用要点 |
| --- | --- | --- |
| 上下界、基准与关注值 | `range` / `spectrum` | 同尺度展示区间与当前位置；多道中间关口时用 `candlestick` 叠加 `overlays` 常数参考线 |
| 时间或有序序列变化 | `line` / `area` / `candlestick` | 同单位序列合图；`candlestick.overlays` 用 `style:"dashed"` 标给定参考价，不伪造动态指标 |
| 前后两状态差距 | `dumbbell` | 保留两端实际位置与变化差值 |
| 类别大小或排名 | `bar` / `hbar` | 同口径共用零基线；长标签用 `hbar` |
| 起点到终点的增减拆解 | `waterfall` | 仅用于可加的分项对账，不把独立情景伪装为可加贡献 |
| 两连续变量关联 | `scatter` | 每点保留一条观测，不拆成两张柱图 |
| 二维交叉高低值 | `heatmap` / `matrix` | 缺失格显式写 `null`，不为填格补造数据 |
| 分布或构成 | 分布图 / 组成图 | 分布须有真实分箱或观测，组成须有真实总量 |
| 逐层递进分支 | `decision-tree` | 条件放分支、结果放叶子，保留精确阈值与且/或关系；少量平行情景用紧凑表格或列表 |

## 标注与准确边界

- 图题点明有依据的重点，单位、时期和编码由轴、图例与标签交代；相邻正文解释图为何重要，不逐点复述数字，也不堆砌独立长图注。
- 只用组件已声明的字段，不发明 `options`；`judgment` 突出单句核心判断，`judgments` 展示并列判断，`logic` 画通用节点/边，`formula` 用 LaTeX。数值差值/比例/单位换算核对后可用于表达，新统计或归因交回研究。
