# 从委托书建立可检验的基线

### 按时间、点差和公告触发一笔订单

例如，只在纽约时间 09:32 到 09:33 观察 EURUSD。窗口由 `sesame/active-trading#trade_plan` 的 `create` 操作保存，以具体交易日期和 UTC 偏移指定 `start_at`、`expires_at`。2026 年 11 月 26 日的起点是 `2026-11-26T09:32:00-05:00`。策略在窗口起点收到 `timer`，也可以用 `timer_interval_ms` 安排窗口内的重复检查。新报价、收盘柱、侧输入及模型答复分别触发回调。策略需要在清单的 `triggers` 中声明使用的事件。

以下是一个模块的核心逻辑。`filings` 是清单中声明的语义输入，`gate` 是带冻结提示词的模型节点，选择值为 `allow` 或 `wait`。这段示例在一个窗口内对最新公告请求一次模型判断。模型返回时重新检查点差和公告的身份，避免使用已被新公告取代的判断。

```python
from datetime import datetime, timedelta
from decimal import Decimal

def on_event(ctx, event):
    if ctx.state.get("sent"):
        return []
    if event.kind == "model_result" and event.node == "gate":
        if event.usable and event.reason == "recorded" and event.choice == "allow":
            ctx.state["allow_until"] = event.expiresAt
        else:
            ctx.state.pop("allow_until", None)
    q = ctx.quote
    if not q or Decimal(q.ask) - Decimal(q.bid) > Decimal("0.00015"):
        return []
    end = ctx.semantic.covered_through("filings")
    if end is None or ctx.clock.as_of - end > timedelta(seconds=10):
        return []
    news = ctx.semantic.window("filings", since=end - timedelta(minutes=20), until=end)
    if not news.complete or not news.rows:
        return []
    latest = dict(news.rows[-1])
    until = ctx.state.get("allow_until")
    if until and ctx.clock.as_of < datetime.fromisoformat(until) and latest == ctx.state.get("reviewed"):
        ctx.state["sent"] = True
        return [dict(kind="order_intent", symbol="EURUSD", side="buy",
                     quantity="0.01", quantityUnit="lots", orderType="limit", limitPrice=q.ask)]
    if not ctx.state.get("reviewed"):
        ctx.state["reviewed"] = latest
        ctx.model.choose("gate", inputs=[news.ref, q.ref], decision_id=event.id)
    return []
```

验证时把历史定时和报价作为单独的 `event_stream` DataRef 送入原生回测（回测与验证均按需可选，实盘或模拟交易计划不强制要求提供 `result_ref` 或 `bars`）。在线创建时传入同一策略的 `strategy_ref`（可选附带 `result_ref`）、账户、标的与所需输入，`program_inputs.filings` 指向初始公告表，`max_model_requests: 1` 限定此窗口的选择请求总数。持续更新可绑定已注册的 `feeds.filings`。消息输入通过 `news-stream` 绑定频道修订。主会话也可以用 `trade_event` 提交带冻结引用和稳定事件 ID 的观察，或在需要时发起显式限价减仓退出（`manual_exit`）。输入字段按实际可用时间开放。

### 查询和恢复事件

`trade_plan(get)` 返回当前修订、执行代次、处理计数及最近一次错误。处理事件时，运行时在同一个 SQLite 事务中保存检查点、订单意图和事件结果，随后按已持久化的结果 ID 确认消息。暂时失败会重试。重试用尽后，已失败的事件会阻止本代次继续扩大风险。主对话可以用 `trade_plan(retry_event)` 提交计划编号、当前修订、原事件 ID 和稳定操作号。

`strategy_decision(limits)` 显示供应商 60 秒请求额度和冷却期。排队期间，行情、成交核对与持仓保护继续运行。电脑休眠或断线期间的覆盖缺口应和实际观测一同复盘。

以 `mode: shadow` 激活计划后，符合条件的意图仅进入券商预检（即使自动交易开关关闭也可运行）。授权模式使用 `mode: authorized`，要求用户已在聊天输入框下方开启宿主**自动交易开关（仅关 / 开两态，模拟或实盘由所绑账户决定，不再使用弹窗授权）**；允许范围由账户 IPS 硬红线与单次计划边界共同限定，具体限价可成交性、动态复评与对账复盘规则统一遵循 `sesame/active-trading`。

### 编写可执行的策略模块

在任务工作区准备 JSON 清单和 UTF-8 Python 文件。清单举例：

~~~json
{
  "strategyId": "research.breakout",
  "entry": "signal.py:on_event",
  "modules": [{"id": "execution", "entry": "orders.py:execute"}],
  "inputs": {"bars": {"kind": "bars", "symbol": "SIM", "quantityUnit": "units"}, "filings": {"kind": "semantic_events"}},
  "triggers": ["bar_closed"],
  "files": ["features.py"]
}
~~~

构建输入为 `{project_ref, operation_id, manifest_path}`。清单、主入口、模块、额外文件和各模型节点的 promptFile 放在同一目录树。编译器检查所有 Python 文件和声明的回调。每个模块都接收同一个 ctx 和事件，依次读取 event.outputs 中已发出的信号与目标。终端执行模块才发出 `{kind:"order_intent", symbol, side, quantity, quantityUnit}`。固定的 program.ref、program.digest 和 adapterDigest 随项目修订返回。代码按可信作者程序执行，包外依赖用 distributions 声明精确版本。

`ctx.data.window("bars", count=21)` 返回当时已收盘的数值，`ctx.semantic.window("filings", since=...)` 按首次可见时间返回历史事件及其当时已开放的字段。检查完整性与预热长度后再计算。模型节点在清单里声明固定的 model、promptFile、choices、fallbackChoice、feedback、timeoutMs 和 ttlMs。回调通过 `ctx.model.choose(node, inputs=[window.ref], decision_id=event.id)` 提交判断；在 model_result 事件中检查 event.usable 及 event.choice 再生成后续信号。

用 `strategy_development_verify` 的 program_fixture 指定单次验证的 data、program_inputs、config 和可选 model_timeline，或用 result_ref 复查已有单次运行。返回的 traceRef、intentsRef 对应完整事件和意图表。开发集参数搜索使用同一个构建；搜索前可单独指定留出区间的语义表和决策时间线。改变主程序、依赖、提示词、模块顺序或适配器，都需要按新的构建身份重新核验。

新建策略时，先从会话、已有项目及数据说明里填出研究目标、可交易范围、硬约束和执行条件。用一句话写下假设，包括可观察的条件、预期发生的价格或交易行为、时间尺度，以及什么结果会使这项假设失去支持。明确用户条款的出处，把 Agent 选择的比较基准和模拟条件标为研究假设。

| 已有条件 | 适合的方法 | 首份产物 |
| --- | --- | --- |
| 有可解释的市场机制 | 明确信号发生时间、预期方向及一种替代解释 | 中心假设和反例 |
| 数据充足而机制尚不清楚 | 预先固定搜索空间、预算、目标和开发窗口 | 可重现的搜索协议 |
| 新策略缺少基线 | 先组合入场、退出、仓位、必要风险规则与执行逻辑 | 一份能产生完整交易行为的策略 |
| 已有约束、组件或既有策略 | 从硬约束反推可选组件，或只替换有证据表明存在问题的一项规则 | 模块职责和版本差异 |

组合型策略把判断传给持仓目标，由风险模块调整，再交给执行模块。入场、退出及挂单需要共同状态时，使用事件状态机记录已发单、已成交、部分成交、撤单和恢复。混合结构可以保留组合层和特殊订单状态机。用同一组固定事件检查改动影响哪些输入和输出。[LEAN 框架](https://www.quantconnect.com/docs/v2/writing-algorithms/algorithm-framework/overview) · [LEAN 混合结构](https://www.quantconnect.com/docs/v2/writing-algorithms/algorithm-framework/hybrid-algorithms)

需要组合多个预测时，先说明尺度、期限和方向，再规定组合如何转成风险预算下的数量。把每个预测、过滤条件和交易规则分别写成可测试的行为。使用同一基线回测观察新组件改变了哪些决策。[Peterson 的策略研发方法](https://github.com/braverock/quantstrat/blob/master/sandbox/backtest_musings/strat_dev_process.Rmd) · [pysystemtrade 的系统阶段](https://github.com/pst-group/pysystemtrade/blob/develop/docs/backtesting.md)

**选择信息应该改变的动作。** 一个指标可以产生截然不同的策略。趋势强度从弱到强且条件收益随之递增，适合把标准化强度连续映射到目标仓位。若只有一个能在决策时识别的状态下，突破后的条件收益才反转，优先比较一个开关式过滤。若预测方向稳定而波动上升，优先调整单位风险持仓。三者分别改变交易数量、风险预算和持有路径，用同一输入构建单项对照才能分辨。

**按机会寿命设计退出。** 一条短寿命的反转信号可先用固定持有期检验衰减。对依赖少数长趋势的策略，过紧的止盈可能截掉主要收益来源。比较同一组入场的退出时刻、交易净盈亏和持有期，再检查盈利是否集中于少数持仓。风险上限来自委托，预测退出来自信号寿命，两者有各自的触发依据。

**从预测落到可成交头寸。** 快慢均线差以价格单位计，可先按价格变动的波动尺度换成无量纲强度，限定极值，再用单日风险预算计算可持股数。波动估计只能看已完成样本。多预测组合先在开发数据比较各自在现有预测之外的增量，合成后再施加风险和资金约束。挂单尚未成交时，新目标需要考虑在途数量，风险清仓要能打断普通再平衡。模板的逐步公式、订单处理和可修改参数见[趋势仓位与缓冲示例](forecast-buffer.md)。
