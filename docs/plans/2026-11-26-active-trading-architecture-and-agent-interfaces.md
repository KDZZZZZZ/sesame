# Sesame 策略开发、回测与即时交易接口

**交易计划就是策略。** 买卖条件、模型如何判断、仓位怎样计算、何时退出，都由同一份策略实现表达。先让 Agent 能编写、检查并回测这份策略；需要持续监测或交易时，再把已经验证的策略修订绑定到账户。绑定只保存策略引用、账户、授权和运行状态。单笔明确委托仍可直接处理。

截至 2026-11-26，同一个固定 Python 构建可在 Backtrader 回放事件，也可通过 `strategy_development_live` 在指定窗口接收定时、MT5 报价、收盘柱、语义数据和模型答复。程序在条件成立时生成订单意图，运行器保存状态，每个窗口最多触发一次 MT5 预检或获授权的模拟单。此前单独的收盘事件验收在 FTMO-Demo 读取 30 根 EURUSD M5，完成 Backtrader 模拟成交与原生预检，并在 13:55 UTC 后提交和撤销一笔已获授权的 0.01 手买入限价单，成交为零。后文的统一消息频道、多券商执行和组合保护仍属设计。[策略条件单示例](../../plugins/optional-api-v1/packages/strategy-development/references/design-and-build.md) · [工作站验收](../../plugins/optional-api-v1/tests/strategy-program-mt5-workstation.test.mjs)

条件单工作站验收复用了 Sesame 已配置的 FTMO-Demo 账户。纽约时间 09:47:07.137 的定时任务在 09:47:08.161 收到事件，两根 M5 K 线之间的 EURUSD 买卖报价为 1.09788 / 1.09789。程序生成 0.01 手、限价 1.09239 的买单，MT5 原生预检返回 0。另一个时间窗口因条件未满足而到期，派单数为零。此次验收的券商订单发送次数为零。[工作站预检用例](../../plugins/optional-api-v1/tests/strategy-program-mt5-workstation.test.mjs)

可直接查阅[策略插件优化设计](#策略插件优化设计)、[策略程序的输入接口](#策略程序如何取数读取语义和调用模型)、[Agent 怎样开发和验证策略](#agent-怎样开发和验证策略)、[消息渠道](#消息渠道与完整事件窗口)、[券商能力矩阵](#券商适配器与能力协商)、[下游交易工具](#七个工具的调用合同)和[两次原始会话](#用户需求原文)。

## 从用户委托走到一笔可核对的成交

1. **先定边界。** 主 Agent 读取账户 IPS、风险红线和可用资金，沿用或写出涵盖本次任务的短期投资委托书。委托书记录标的范围、预算、损失上限、周期和复审条件。交易权限由宿主在对应的单笔意图或计划激活时核验。
2. **决定是否需要写策略。** 用户给定单笔意图、容许的决策延迟较大，且订单条件完整时，可以直接处理。需要持续观察、预挂或按规则定仓时，编写或复用一个策略版本。统计规律、事件窗口和两者的组合都可写进同一个策略。
3. **盘前固定判断。** 策略程序计算价格规则、指标与目标。需要综合判断时，只在策略指定的触发点调用一次模型，结果限定在预设选项内。模型也可以只看 K 线和指标。价格和数量边界已知时，由获授权的执行端按券商能力预挂订单。
4. **盘中只有一条执行链。** 所有目标均经过组合构建、硬风控、账户及订单核对。部分成交、撤单与成交竞态、保护单状态和账户变化继续驱动同一计划。已受理、已报券商、已成交各有独立状态。
5. **盘后回到账本。** 用真实委托、成交和当时可见的输入，分别衡量信号质量、模型节点的增量以及执行成本。修订产生新版本，原计划与原回执仍可复核。

```mermaid
flowchart TD
    I["账户 IPS 与资金"] --> M["短期投资委托书"]
    M --> D{"需要预挂、持续监测或低延迟决策？"}
    D -->|单笔明确| O["trade_order"]
    D -->|需要| S["按需研究、因子、策略开发"]
    S --> P["冻结可执行策略修订，记录图与回测证据"]
    P --> R["按修订启动策略实例"]
    N["消息、行情、账户、成交、时钟"] --> R
    R --> J["策略模块计算 / 按需单次模型判定"]
    J --> Q["目标仓位、缓冲、硬风控"]
    O --> B["绑定与最终一跳校验"]
    Q --> B
    B --> X["券商执行与恢复"]
    X -->|实际回报| R
    X --> T["复盘与下一版研究"]
```

## 仓库现状与组件间的交付物

路径以 Sesame 插件仓库根为准。`plugins/api-v1/packages/` 为默认包，`plugins/optional-api-v1/packages/` 为可选包。两类包使用同一套插件协议 `2026-07-28`。每个公开工具在 `tools/<工具名>.yaml` 声明参数、输出、消费者、用途、副作用和执行方式；`plugin.yaml` 装配能力与权限，`requirements.yaml` 和 `surface.lock.json` 跟随接口变更。提示词给出的名称、参数、调用者身份和错误恢复方式必须能在这些文件及原生处理函数中找到。[包协议](../../plugins/protocol/README.md) · [插件贡献规则](../../plugins/CONTRIBUTING.md)

| 组件 | 已有职责 | 交给下游的对象与变化 |
| --- | --- | --- |
| `memory`、`orchestration` | `memory_trading_context` 读取风险规则；`workflow_plan/status/step` 管理主 Agent 的待办；已有短期委托书方法 | 绑定账户范围与委托书修订，交给研发或交易。增加选择执行方式的提示词。 |
| `investment-research`、`auto-factor-mining`、`data-access` | 提供证据、因子及固定数据 | 提供带可获知时间的固定引用。按问题选用，纯价格规则可直接编写。 |
| `strategy-development`、`strategy-authoring`、`backtrader` | 构建并冻结可执行策略、读取逐事件输入、采集模型结果、原生回测。SVL 提供图和局部参考求值。 | 构建返回项目修订和程序摘要。回测返回模块轨迹与意图表，下游按意图 ID 预检或提交。 |
| 新增 `news-stream` | 现有 `financial-research`、`rss-collect`、`web-sources`、`web-extract` 已能支持研究取材 | 新增可恢复的实时流、修订和完整时间窗。将同一帧供实盘和回放消费。 |
| `mt5`、`qmt`、`binance` | 已声明 `sesame.execution-adapter/1`，各自持有账户、订单和原生交易能力 | 升级到拟议的 `/2`，声明实际可用的订单、保护和观察能力；返回回执和对账证据。 |
| 新增 `active-trading` | 现有 `portfolio-execution` 提供手工单与目标执行，`trading-decision` 提供计划和调度 | 接管新的单笔与计划交易入口；复用账本、权限校验和恢复语义。研究工具与 SVL 求值器都不持有券商下单权。 |
| `trade_review`、`judgment-evolution`、`memory` | 已有交易决策复盘、判断演进及记忆提议能力 | 新运行时生成只读证据包，由研发比较、复盘及记忆提议消费；修订须重新固定。 |

跨包传递不可变产物时使用完整 `ArtifactRef {id, revision, digest, kind, schemaVersion}`。账户绑定另外记录连接、账户、环境和配置版本，不能仅凭品种代码或账户昵称关联。各包通过宿主已声明和获准的能力、服务或数据源通信。新包不能跨目录导入另一个已安装插件的私有文件。[现有策略流水线数据约定](../../plugins/api-v1/packages/strategy-authoring/references/pipeline.md)

## 策略插件优化设计

Agent 应能把一句“每根 K 线收盘后检查趋势，遇到公告再重新判断风险”写成一份有版本的策略，看到哪些模块已有实现，随后用历史数据运行它，查看每次判断、模拟委托和成交。进入模拟盘或以后接入实盘时，选择同一个策略版本。改变信号公式、模型提示词或退出规则，都回到策略开发产生新修订。

### 运行一份策略并核对 MT5 委托

1. 用 `strategy_development_plan` 建项目，把清单和 Python 文件交给 `strategy_development_build`。保存返回的 `projectRef` 与 `implementation.program.digest`，后面都引用同一次构建。
2. 从 `data_sources` 获取带版本的 MT5 行情源，用 `market_read` 读取指定账户服务器、品种和周期的已收盘行情。把行情引用交给 `strategy_development_verify` 的 `program_fixture.data`，在 `program_inputs` 中绑定额外数值或公告数据。
3. 需要模型时，先运行策略收集请求窗口，用 `strategy_decision(action="capture_choices")` 固定回答及可用时间，再把返回的引用作为 `model_timeline` 重放。通过 `traceRef` 检查当时看见的输入，从 `intentsRef` 选中一笔具体意图。
4. 用 `mt5_execution_identity` 取得账户绑定，调用 `strategy_development_order`，传入项目修订、单次运行的 `result_ref` 和 `intent_id`。默认调用券商 `order_check`。明确授权的模拟单还需选择 `demo_submit` 并指定价格边界，交易程序会再次核验原生账户类型、行情时效、手数及价格。
5. 挂单回执给出原操作 ID 和 MT5 订单票号。`manual_trade_cancel` 接收原操作 ID；随后用 `manual_trade_status(refresh=true)` 读取历史订单，以票号核对撤销状态、剩余挂单和成交。券商接受撤单请求后，仍须读回最终状态。[订单接口](../../plugins/optional-api-v1/packages/strategy-development/tools/strategy_development_order.yaml) · [MT5 接口](../../plugins/optional-api-v1/packages/mt5/INTERFACES.md)

### 当前实际能做什么

| 入口 | 当前代码确实执行的工作 | 需要补齐的能力 |
| --- | --- | --- |
| SVL 图与账户挂载 | `strategy_graph` 从验证过的 SVL 源生成图。宿主的 `strategy_mounts_configure` 把固定的 `strategy.source` 引用关联到指定账户；界面据此展示逻辑。 | 图要能定位到本次运行的实际模块及结果。账户挂载自身不会启动计算或实盘执行。[图与参考求值入口](../../plugins/api-v1/packages/strategy-authoring/index.js) · [宿主挂载工具](../../../mt5agent/modules/agent/account-strategy-tools.js) |
| SVL 参考计算 | `strategy_replay` 会在给定事件上计算受支持的指标、更新状态并产生订单意图，输出注明 `nativeEngineExecuted:false`。组合流水线也有确定性的仓位、风险和订单程序。 | 可以用它检查一条公式或一次状态转移；盈亏、手续费、部分成交和资金曲线需要撮合引擎产出。[SVL 求值实现](../../../mt5agent/modules/plugins/svl-v12.js) · [策略流水线](../../plugins/api-v1/packages/strategy-authoring/references/pipeline.md) |
| 策略开发与回测 | 构建固定模块文件、入口、模型提示词和运行适配器。各模块按声明顺序接收 `on_event(ctx,event)`。同一修订可做单次验证、参数搜索和留出验证。 | 当前通用程序由 Backtrader 执行。MT5 的原生 Tester 和 vn.py 的 CTA 分别使用自己的执行接口。[构建](../../plugins/optional-api-v1/packages/strategy-development/program.js) · [原生回测接口](../../plugins/optional-api-v1/packages/backtrader/INTERFACES.md) |
| 模型、语义和数值数据 | 策略通过 `ctx.data.window` 和 `ctx.semantic.window` 读取决策时点可见的数据，通过 `ctx.model.choose` 请求清单内的选项。显式采集调用宿主模型，回放读取固定时间线。 | 语义源须提供可见时间，模型节点须声明选项、超时、有效期与回退。运行结果列出输入引用、请求窗口和决策轨迹。[模型采集接口](../../plugins/api-v1/packages/strategy-authoring/references/agent-inputs.md) · [逐事件测试](../../plugins/optional-api-v1/packages/strategy-development/tests/program-native.test.mjs) |

回归用例用 30 根合成行情在 Backtrader 1.9.78.123 上执行了 200 组参数和留出确认。独立的策略程序用例检验了迟到公告的可见时间、一次模型采集、多次固定回放，以及订单在后续行情上的模拟成交。[参数搜索用例](../../plugins/optional-api-v1/packages/strategy-development/tests/experiments-native.test.mjs) · [策略程序用例](../../plugins/optional-api-v1/packages/strategy-development/tests/program-native.test.mjs)

### 一份策略版本包含什么

成功构建返回不可变的 `projectRef`，其中的 `implementation.program` 固定模块清单、可执行入口和摘要。MT5 订单工具的 `strategy_ref` 取这次构建返回的完整 `projectRef`。研究记录和报告可以继续修订并引用当时的构建。账户、单笔授权、订单回执与策略版本分别保存。

| 策略修订中的内容（拟议） | 用途 |
| --- | --- |
| `strategyId, implementation.program{entry,ref,digest,runtimeVersion,adapterDigest}` | 新增的 program 固定完整程序包、入口与适配器。保留现有 `implementation.sourceRef`（SVL）和 `implementation.nativeSourceRef`（独立 Python 源）的原义。首期采用可复用现有 Backtrader 环境的 Python 入口。 |
| `modules, parameters, inputs, triggers, modelNodes` | 固定各模块的实现、参数单位与边界、订阅、依赖、周期、判断触发及可选模型的提示词和输出映射。简单策略可只有必要模块。 |
| `stateSchema, validity, riskLimits, failurePolicy` | 描述状态初始化/恢复、适用期限、证伪或退出条件、数据缺口与模型失败时的行为。 |
| `behaviorDigest, evidenceRefs, viewRef?` | 行为摘要覆盖代码、参数、数据约定、模型配置和运行协议。研究证据、图形布局、回测报告单独挂接，供阅读者定位对应版本。 |

已有 `strategy.source` 按宿主 schema 保存 SVL。能无损表示为 SVL 的局部规则可以继续用它可视化和参考求值。通用代码模块在图上显示声明的输入、输出、文件/函数定位和实际运行轨迹；不透明的原生代码就显示为一个有来源的节点。历史上用独立 Python 或 MQL5 实现的策略保留各自的执行范围，只有经验证的适配器才能标注对应后端可运行。[项目修订保存](../../plugins/optional-api-v1/packages/strategy-development/project.js) · [宿主产物校验](../../../mt5agent/modules/plugins/artifact-schema.js)

装载 `strategy_ref` 时先核对 `kind:resource`、`content.type:strategy-development.project`，再读取项目记录，验证已构建的 `implementation.program`、全部固定文件摘要和目标模式。普通研究草案只有 `projectRef` 也不能启动。程序包包含作者代码、清单、提示词文件、所需本地模块和运行库的固定内容或不可变依赖。一次回测另外固定其数据、语义事件、模型时间线、费用及模拟参数，保留与构建的依赖关系。

拟议清单只声明入口、来源和可调用节点。以下节选配合后面的 Python 例子，买卖条件只写在策略实现里。构建时必须把例中的来源别名和模型别名解析为固定版本；不满足则列出 `gaps`。有图形来源的旧策略可继续用现有 `strategy_publish` 发布 SVL。

```json
{
  "strategyId": "demo.range_event",
  "implementation": {"program": {"entry": "rules.py:on_event"}},
  "inputs": {
    "bars_15m": {"kind": "bars", "binding": "demo_bars", "timeframe": "15m", "closedOnly": true},
    "issuer_disclosures": {"kind": "semantic_events", "binding": "demo_disclosures"}
  },
  "triggers": ["bar_closed", "model_result"],
  "modelNodes": {
    "entry_gate": {
      "modelBinding": "demo_classifier", "promptFile": "entry_gate.md",
      "feedback": "market", "role": "filter", "choices": ["pass", "wait"],
      "fallbackChoice": "wait", "timeoutMs": 3000, "ttlMs": 15000
    }
  }
}
```

### 策略模块怎样承担计算

模块必须在构建时绑定到可执行函数、版本化的已有方法，或可读取且可验证的冻结输出。模块声明有名称但缺少实现、输入或目标后端能力时，在构建结果的 `gaps` 中指明模块和原因。运行时按声明的事件依赖分派，遇到一条新闻无需重算无关的完整历史序列。

| 模块 | 输入 → 输出 | 后端要实现的行为 |
| --- | --- | --- |
| 品种池与特征 | 某时点可交易的候选、行情、因子 → 当期标的与带单位特征 | 支持动态成分、多周期对齐、预热、复权及交易时段。预热不足返回 `not_ready`，保留各值首次可用的时间。 |
| 信号与状态机 | 特征、语义事实、模型选项、前序状态 → 带期限的信号或状态变化 | 用同一 `on_event(ctx,event)` 执行。状态机可处理持续条件、撤回和失效。单事件的状态提交与动作意图一同持久化，重复投递幂等。 |
| 组合构建与定仓 | 有效信号、波动率或止损距离、实际账户 → 带原生单位的目标持仓 | 复用已实现的等权、置信度、逆波动率等方法，支持受版本控制的自定义函数。汇率、步长、乘数或已持有/在途量缺失时明确返回缺口。 |
| 风险 | 目标、资金、风险预算、已使用额度和可选模型结果 → 收紧后的目标及理由 | 实现最大暴露、损失阈值、可卖量、缓冲和退出。模型只能在冻结的映射范围内影响这一层。 |
| 执行意图 | 风险后的目标、可成交报价、未决委托 → 带关联键的限价/撤单/保护等意图 | 由策略定义达到目标的方式。回测由模拟券商处理，实时端再核验能力和授权。成交、拒绝、部分成交回流到策略状态。 |

每个模块可声明 `on_start/on_event/on_finish` 中实际需要的回调。引擎提供时钟、去重和检查点；程序声明的可恢复状态限定为有 schema 的数据。策略既可由五个阶段组成，也可用一个状态机覆盖多个阶段并声明它产出的对象。Agent 应能逐模块问“这个数是谁算的、当时读到了哪些输入、这一步为什么没有产生目标”。

例如组合模块将预测按固定尺度标准化、限幅，再按波动预算或止损距离定仓。对线性工具，止损距定仓以“预算金额 ÷ 每原生单位在止损距离上的账户币种损失”为基础，再计入汇率、合约乘数、最小步长及待成交量。目标 8 股、实持 4 股、同侧挂单 3 股，尚有 1 股差量；若它仍在策略声明的缓冲带内，则本轮保持原状。风险模块和最终券商检查各自用自己时点的账户事实检验该意图。

### 策略程序如何取数、读取语义和调用模型

下面是**拟新增的策略代码接口**。名称位于策略运行上下文 `ctx`，作用域与主 Agent 的插件工具不同。每个运行实例由引擎指定 `as_of`。`ctx` 只开放构建时声明的数据源、频道和模型节点，其返回值附来源及覆盖，并截断截止时刻后的信息。当前原生 Python 以宿主用户权限运行。首期对可信作者程序中经过 `ctx` 的读取提供时点证据；直接读文件、系统时钟或网络的旧代码沿用独立原生验证范围。若需对任意程序证明全程无前视，执行环境还需隔离文件与联网权限，并按事件只交付当时可见的切片。[Backtrader 原生执行边界](../../plugins/optional-api-v1/packages/backtrader/INTERFACES.md)

两个窗口接口都返回 `{rows, complete, coverage, ref}`。`coverage` 记录请求和实际区间、应有/实有行数、缺口与时区；`ref` 固定实际送入的切片。数值窗口请求 21 根已收盘 bar 时，历史不足 21 根返回 `complete:false`。语义窗口则允许有证据的完整空集合。多源事件以引擎当时可见的 `availableAt` 和入账序号排序；同一时间戳的先后也持久记录。回放沿用原水位和序号，修订追加新事件，不能改写已经作出的决定。

| 接口 | 输入与返回 | 适配与约束 |
| --- | --- | --- |
| `ctx.data.window(name, *, count=None, since=None)` | 从已绑定来源读 K 线、报价、基本面、指标或因子。按行返回数值、单位、事件时间、可用时间，以及 `coverage/ref`。 | 回测从固定数据和版本化特征读取；在线从同口径数据源读取或计算。复权、时段、币种、已收盘与形成中柱随来源绑定；不足窗口明确给出原因。 |
| `ctx.semantic.window(name, *, since, topics=None)` | 返回文章/公告、经济日历、研究标签或结构化事件，含来源、修订、原文引用、字段可用时间和 `complete/ref`。 | 窗口按截至 `as_of` 已可见的版本重建。标题先到、正文晚到时，历史时点只能读当时已开放的字段。确认无事件返回完整空窗；断档返回不完整。首期可用已冻结研究证据，不依赖新建实时新闻服务。 |
| `ctx.model.choose(node, *, inputs, decision_id)` | 给出已声明的模型节点、冻结输入与稳定决策编号，返回 `pending/ready/failed`；成功只含声明的 `choice` 与证据引用。 | 节点固定提示词、模型配置、闭合选项、超时、TTL、反馈口径和保守选项。复用 `strategy_decision` 的固定输入、取消、代次和时间线；实现可扩展该服务的响应 schema，原 signal/risk 调用保持兼容。每次触发最多一次模型请求。 |
| `ctx.account.snapshot()`、`ctx.state`、`ctx.clock.as_of` | 读取本运行的账户快照、状态和策略时钟。 | 历史由模拟券商提供账户；模拟盘/实盘由该实例的绑定提供。引用持仓或盈亏的模型节点用 `account` 反馈并绑定运行、状态及参数摘要。外生行情或新闻节点可用 `market` 反馈。 |

**三个接口可以独立使用。** 价格阈值由程序直接算；日历数字可以直接进风险规则；多周期指标冲突可以单独交给模型。涉及消息时，输入可同时包含整个语义窗口和指标快照。输入超出模型预算时，只能用能追溯到每条事件的紧凑表示；仍无法覆盖完整窗口，则执行该节点的保守选择。节点可以担当方向预测、条件过滤、规模缩放或风险覆写；返回值通过策略中固定的表解释。

策略传入的 `decision_id` 只在本事件内命名。引擎用行为摘要、反馈范围、节点、原事件 ID 和 epoch 合成服务请求键，在该键上核对输入、提示词和模型摘要。同键同内容返回原任务，异内容报冲突。账户反馈范围包含运行、账户与状态路径；市场反馈可引用同一份外生证据，每个运行分别登记投递。模型尚未完成时返回 `pending`，事件循环继续处理行情和保护。完成或命中记录时，在记录的可用时刻只投递一次 `model_result`。修订/epoch 已变化、结果已过期或超出枚举时，执行冻结的失效规则。历史回测默认只读冻结决策时间线，缺记录时返回缺口或执行显式的保守回退。若要在历史切片上首次生成模型结果，另开明确的采集实验，冻结响应及模拟可用时间；报告注明这是事后生成的模型证据。

下面的 Python 是接口草案。它演示同一条策略先算突破条件，再按需结合公告过滤入场。所有数据和选择均为模拟示例。信号模块返回的 `signal` 还要经过定仓、硬风控和模拟撮合，才能观察到成交。

```python
from datetime import timedelta


def on_event(ctx, event):
    if event.kind == "model_result":
        if event.node != "entry_gate" or not event.usable:
            return []
        return [{"kind": "signal", "direction": "long"}] if event.choice == "pass" else []
    if event.kind != "bar_closed":
        return []
    bars = ctx.data.window("bars_15m", count=21)
    if not bars.complete or len(bars.rows) < 21:
        return []
    if bars.rows[-1].close <= max(row.high for row in bars.rows[:-1]):
        return []
    news = ctx.semantic.window("issuer_disclosures", since=ctx.clock.as_of - timedelta(hours=2))
    if not news.complete:
        return []
    # 请求只登记一次。缓存命中与异步完成均由引擎投递同一种结果事件。
    ctx.model.choose("entry_gate", inputs=[bars.ref, news.ref], decision_id=event.id)
    return []
```

`entry_gate` 只允许 `pass/wait`，失败映射为 `wait`。以历史截止点 10:00 为例，09:58 发布而 10:02 才入库的公告不会出现在此次窗口；10:03 才可用的模型结果也不能成交在 10:00 那根 K 线的收盘价。普通纯指标版本可把突破映射为信号，省去消息读取和模型请求。

### Agent 怎样开发和验证策略

主 Agent 继续调用现有研发工具。下面的扩展字段是设计约定，可由 `plugin_read` 读取工具说明后使用。运行实例持有 `ctx`，Agent 负责写代码、声明依赖、调用构建与读回证据。

| 工具与建议变更 | Agent 提供什么 | 后端必须返回什么 |
| --- | --- | --- |
| `strategy_development_plan`（扩展结构） | 委托、策略假设、决策时限；按需声明模块、输入和约束。工作流步骤可裁剪。 | 现有 `projectRef` 加逐模块的 `gaps`，指出是缺公式、可见时间、数据绑定、模型配置还是目标引擎能力。 |
| `strategy_development_build`（扩展） | 固定 `project_ref`、`operation_id`，以及拟议的 `program_path` 和 `manifest_path`。原有 `source_path/native_source_path` 入口继续服务旧资产。 | 构建修订 `projectRef`、行为摘要、模块清单、可运行的模式和逐项缺口。可选 SVL 图引用。每个自定义模块须有可加载实现。 |
| `strategy_development_verify`（扩展） | 构建修订和模拟事件夹具。可选重点模块、截止时刻、模型时间线、账户状态和预热窗口。 | 按事件返回读到的行/事件/版本、选择、状态、目标与意图、跳过原因和实际覆盖的模块。保留原有单路已收盘 SVL 验证。 |
| `strategy_development_backtest`（扩展 Backtrader 路径） | 同一构建修订、固定数据引用、成本/滑点、开发或留出区间。依赖模型时同时固定时间线及其覆盖。 | 原生后端真实生成的成交、订单、权益、回撤、成本和结果引用，附实际代码/输入摘要、决策轨迹与未覆盖项。环境不可运行时给出具体原因。 |
| `strategy_development_read/compare`（扩展回读） | 读取一个固定修订，或比较基线及候选；比较模型作用时固定其余条件。 | 展示模块的实现/验证状态、行为摘要、图、原生结果和证据差异。将“做了参考计算”“跑过真实模拟撮合”“验证过某目标后端”分别显示。 |

**给 Agent 的提示词草案。** “需要持续判断时就开发一个策略。先用 plan 明确假设、期限和需要的信息，再把每个会改变仓位的规则写成可执行模块。简单公式直接计算，信息依赖声明成数据或语义来源，需综合判断才声明模型选项。build 后用同一构建修订做逐事件 verify，再用 backtest 看真实模拟成交和成本。向用户解释一个行为时引用对应的模块、输入时点与回执。要上线时只提交已选修订和账户授权。”

委托时复用 `orchestration/references/investment-mandate.md`、`memory_trading_context` 和已有 IPS。价格规则无需引入因子插件；已用因子先查 `factor_library` 的版本、可用时点与开发分区。样本充分的长期假设可做基线、成本后对照和留出确认；样本少、期限短时，用反例、情景重放和时点核验说明证据边界，并记录失效或复审条件。两者可在同一策略出现，验证深度由问题与证据决定。[短期投资委托书](../../plugins/api-v1/packages/orchestration/references/investment-mandate.md)

### 第一阶段的文件与完成条件

| 负责的包 | 现有接点 → 拟改或新增的文件 | 可检验的产出 |
| --- | --- | --- |
| `strategy-development` | 扩展 `structure.js`、`implementation.js`、`project.js`、`workflow.js`、`experiments.js` 及对应 `tools/strategy_development_*.yaml`。新增 `schemas/strategy-program.schema.json`、`runtime/context.py`、`runtime/dispatch.py`。 | 固定可运行的整套程序包。开发搜索、留出确认与复验均从同一份构建还原文件，并分别固定开发/留出数据、账户参数和侧输入。旧实验继续按原单文件路径回读。 |
| `strategy-authoring` | 复用 `index.js`、`lib/pipeline.js` 和 `lib/decision-service.js`，拟扩展 `lib/agent-decisions.js` 的受约束 choice 模式及时间线输出。更新 `references/agent-inputs.md`。 | 继续校验/展示既有 SVL、验证其支持的计算；通用策略提供模块图与证据定位。账户反馈不能跨模拟路径复用。 |
| `data-access`、`financial-research` | 复用 `data-access/tools/data_snapshot.yaml` 和 `financial-research/sources.js`。在研发端增 `inputs/numeric-window.js`、`inputs/semantic-window.js` 与固定数据适配。 | 引擎可按模拟时钟读取多周期数值与语义窗口；每个版本能追到原数据、首次可用时间及完整性，后续可接 `news-stream`。 |
| `backtrader` | 扩展 `fixed-input.js`、`backtest.js`、`execution.js`、`runner.py` 和 `tools/backtrader_backtest.yaml`、`tools/backtrader_optimize.yaml`；拟增 `strategy_adapter.py`。 | 适配器将行情、语义事件、模型完成及模拟成交送入同一策略入口。单次、参数搜索与留出都验程序包/适配器摘要；不同侧输入、费用或账户反馈路径隔离结果缓存。策略作者只写一份入口。 |
| 图形与下游部署 | 宿主策略项目视图继续读现有 SVL；研发报告可呈现自定义模块的来源/轨迹。后续 `active-trading` 装载相同构建修订，实现实时上下文与券商适配。 | 图引用具体实现与运行结果，未验证的原生路径标记未覆盖。第一阶段验收在本地模拟环境完成。 |

第一阶段走通一条短链：**单品种已收盘行情 → 数值计算 → 模拟撮合 → 真实引擎回执**。然后在同一策略加入一条发布与入库时间不同的公告、一条有可用时间的冻结模型选择，再比较启用和关闭模型时的结果。在 Backtrader 中，事件按可见时间进入策略；首期若执行时钟仅支持 bar，可在两根 bar 之间接收信息并排队到下一次可执行时刻，报告延迟和粒度，不把收盘后到达的信息回填到之前的成交。要求更低延迟或 tick 级成交的策略，构建时须标明目标后端支持情况。

当前在线实例从已完成的单次回测锁定程序、适配器和参数，按窗口监听并最多预检或提交一笔订单。状态、待处理模型请求和订单操作号可在重启后恢复。当前的券商执行范围是 MT5 原生模拟账户。多笔交易的持仓生命周期、组合保护和实盘授权留待后续验收。

验收以行为为准。① 在手算可复核的 21 根行情上得到预期特征、信号和原生意图，重复投递不增加动作。② 历史标题与后来补取的正文各按自己的可见时间进入窗口；断档与无事件得到不同的覆盖状态。③ 同一模型决策最多提交一次；历史重放的提供商调用数为零；迟到结果不复活旧仓位。④ 改滑点或手续费时原生收益随成交改变，固定信号序列保持可解释。⑤ 同一构建在参考回放与模拟适配器上，对齐输入后能定位首个信号、状态或意图差异。⑥ 旧 SVL 可继续看图与重放，旧 Backtrader Python 仍走原入口；未经适配的原生代码明确标出可执行范围。

## 消息渠道与完整事件窗口

同一指标公布初值、被多家媒体转载、随后由发布机构修订，是一条有先后关系的证据链。研究人员需要回看当时看到了什么，交易计划需要在修订到达时重新判断。新闻组件负责把同一批可追溯事实交给两者。计划决定何时唤醒模型，以及这些事实能否改变信号或风险预算。

### 现有渠道与拟新增文件

现有 `financial_research_query`、`financial_research_read` 能获取和复用固定证据，`sesame/financial-research#evidence` 提供已冻结证据的分页查询。`web-sources` 可搜索和抓取网页，`rss-collect/parse_feed` 与 `web-extract/extract_webpage` 解析传入内容。一次查询成功只能证明那次取证成功。拟建 `sesame/news-stream` 专门维护长期订阅、可见时序和断线恢复。已有研究工具继续读取原文和追查出处。[已有金融证据源](../../plugins/optional-api-v1/packages/financial-research/plugin.yaml) · [RSS 解析契约](../../plugins/optional-api-v1/packages/rss-collect/tools/parse_feed.yaml)

以下均为拟新增文件，相对 `plugins/optional-api-v1/packages/news-stream/`。

| 文件 | 后端职责 |
|---|---|
| `plugin.yaml`、`index.js` | 声明两个公开工具和宿主数据源 `feed`、所需权限与生命周期。注册查询和订阅处理器，退出时释放连接。 |
| `tools/news_channels.yaml`、`tools/news_query.yaml` | 定义输入、返回、失败原因和恢复线索。配套 `instructions.md` 写调用情境，`references/news-feed.md` 写帧与时间语义。 |
| `channels/catalog.js`、`channels/connectors.js` | 维护来源标识、官方主页、覆盖、许可用途及传输方式。按上游速率与授权连接推送或调整轮询，同一授权范围内复用连接。 |
| `feed/normalize.js`、`feed/journal.js` | 归一时间、单位和修订。在一处持久提交原文摘要值、事件版本与消费游标，支持崩溃后幂等重放。 |
| `feed/source.js`、`feed/window.js` | 实现宿主快照与增量订阅、缺口补查、按截止时间重建资料窗，并封存窗口引用。 |
| `tests/news-feed.test.mjs`、`evals/cases/window.yaml` | 分别检验乱序、修订、断线、权限隔离和 Agent 如何报告覆盖缺口。 |

### Agent 可以问什么

| 拟新增公开能力 | 何时调用、输入与可依赖的结果 |
|---|---|
| `news_channels` | 选择消息源时传 `topics?`、`tiers?`、`requiredUse?`。返回每个频道的 `channelId`、出处、分级、许可用途、推送或轮询方式、最近成功时间、可核实的延迟和覆盖。没有历史样本时，延迟记为未知。 |
| `news_query` | 复查事件或冻结计划输入时传 `channelIds`、`from`、`dataCutoffAt`，可选 `topics`、`cursor`、`freeze`。返回有序事件、各自来源、修订链、总数、覆盖及缺口。下一页沿用同一截止点。冻结成功返回完整窗口的 `windowRef`，受许可限制的材料仅保存允许保留的字段。 |

**可放入提示词的指引**　“先查频道的来源、授权和最近交付情况。委托书要求及时接收某类公告时，选满足该条件的频道，把频道及窗口长度写入计划。引用某条消息时给出发布者、原始链接、当时可见的版本和窗口引用。频道未配置、延迟超限或窗口覆盖不全时，向用户说明具体缺口。”两项公开工具都不产生订单。订阅由实盘运行时持有，关闭聊天后能否继续监测取决于已授权的宿主后台服务是否在线。宿主休眠或退出产生覆盖缺口。

### 宿主订阅与时序

拟定 `sesame.news/1` 的宿主操作为 `query` 和 `watch`。运行时分页读取 `host.data.sources({contract:"sesame.news/1"})` 的 `items`，筛选 `available:true`、目标 `item.ref.providerId` 为 `sesame/news-stream#feed` 且声明了 `watch` 的条目。用该条目的 `item.ref`（含修订，必要时附经验证的绑定）调用 `host.data.watch({source:item.ref,operation:"watch",input:{channelIds,topics}},{signal})`。提供者返回非空 `id`、异步可迭代的 `events` 和 `close()`。首帧 `type:"snapshot"` 给出水位、覆盖区间、窗口和最后序号。后续帧的 `type` 可为 `news.published`、`news.updated`、`calendar.released` 或 `stream.gap`。每个逻辑订阅只有一个消费者，最后一个订阅释放后才能关闭共享上游。[宿主数据端口](../../plugins/api-v1/packages/plugin-manager/references/host-api.md)

每条事件记录 `eventId`、`revision`、渠道与原始记录编号、证据引用、发布时间 `publishedAt`、首次接收时间 `firstSeenAt` 和本版本可用时间 `availableAt`。保留原始时区、归一后的 UTC 时间及结构化数值的单位、统计期和预期值出处。相同上游编号与版本重复送达只记一次。跨源转载保留全部出处与共同原文关系。独立报道对同一事实意见相左时并列保留。修订或撤回追加版本，保留原值及修订关系。

例如，虚构频道 `demo-official` 于 10:00 公布初值 7，系统在 10:02 收到。10:03 收到两次转载。10:12 才收到修订值 5。截止 10:01 的回放见不到初值，截止 10:05 的回放能见到初值和出处，截止 10:15 的回放能看见修订过程。读取固定时段内所有匹配且当时可见的记录，并携带可追溯的时间线。合批只控制重评频率。

### 覆盖、授权与失败结果

优先选择可核验的发布机构原文，其次是取得授权的专业实时渠道。社区线索可用于研究。能否唤醒实盘，由计划选择的来源、实测延迟、使用许可与重要度共同决定。许可不允许转交模型时，仅提供许可范围内的结构字段，或返回受限原因。一次额外授权、密钥和全文转载权不能从“已订阅”推断出来。

来源断线、序号断档或补页过期时返回受影响频道和缺失区间，按持久游标补查，重新对齐快照水位。补入的旧闻只修复时间线。恢复后按计划的新鲜度条件接收新触发。窗口按 `availableAt` 冻结。来源时钟、覆盖或完整性仍不可证时，返回 `complete:false` 及原因。超过输入预算时，优先用可追溯的去重和逐条精简表示保留全部匹配事件。若仍放不下，保留完整引用、报告总量与实际送达条数，触发约定的保守选项并暂停该节点新增风险，已有保护照常管理。验收时同时核对源记录数、去重关系、窗口内版本及实际送给模型的事件清单。

空窗口也需要证据。若订阅从头到尾连通且频道覆盖已核实，可以报告“本时段没有匹配事件”。若频道午间曾中断且原站不提供补查，应报告“这段时间无法证实”，列明起止时间。下游用这两个用例检查无新闻和缺数据是否得到不同的计划状态。

## 券商适配器与能力协商

`trade_bind` 应回答三个问题：当前绑定的确切账户是哪一个，这个账户和品种能执行哪些动作，每个回执由谁核实。以下为仓库当前的能力。版本取自三个包的 `plugin.yaml`，安装时还要检查实际加载的版本和声明。

| 已有适配器 | 账户、数量与委托 | 已有数据与缺口 |
| --- | --- | --- |
| `sesame/mt5` 2.2.6 | 对应交易服务器的账户；用原生手数与步长。标准接口支持市价、限价和按持仓票号平仓。可随单提交 SL/TP，最后一跳仍须检查该标的的最小距离、权限、最新报价及持仓。 | `market` 提供历史 K 线和 K 线订阅；`account` 可查持仓、订单、成交并订阅账户。标准 `market` 尚未声明 `subscribeQuotes`。下单前的一次 tick 读取不能充当报价订阅。 |
| `sesame/qmt` 2.1.2 | 绑定 MiniQMT 的 STOCK 账户和连接，单位为股。标准委托只接受正整股限价单。可卖量取自账户，对适用标的核验 T+1、整手和价格约束；不支持按 ticket 平仓或随单 SL/TP。 | 现有 `market` 可订阅报价，K 线只支持 `1d`，采用轮询。标准 `account` 提供快照/持仓，尚无订单、成交分页和账户订阅。原生 `qmt_read` 能查询当日订单和成交，超过其覆盖范围应返回缺口。 |
| `sesame/binance` 1.0.5 | 现货余额模型；生产和 Spot Testnet 是不同身份。标准接口按标的校验市价、限价、数量步长和价格过滤器。现有 `binance_amend` 只可减少数量并保留优先级。无附加止损、期货或杠杆仓位语义。 | `market` 有 K 线和报价流；`account` 有快照、订单及成交流水查询，尚无标准账户订阅。当前 `portfolio-execution` 的绑定只接受 MT5/QMT；Binance 的直接交易、改单和撤单受主会话授权边界约束。 |

### 从已安装服务选择操作

三个包均声明 `sesame.execution-adapter/1`。它们登记的 `identity({})` 读身份，`snapshot` 按各自 schema 读账户及可选品种，`prepare({symbol,account,commandId,userAuthorized:true})` 返回准备与观察，`submit({observation,intent})` 返回提交回执，`command({record})` 读原指令，`cancel({record,operationId})` 请求撤单，`recover({record,expectedCurrent?})` 重查原单。MT5 准备可能调整已授权的本机交易开关；QMT 准备只读取现有连接。交易回执中的“券商已接收”与“已成交”要分别持久化。

拟新增的 `/2` 保留上述操作，把升级集中在三个位置。

| 操作 | 拟议输入和输出 | 调用约束 |
| --- | --- | --- |
| `identity` | 传已选连接，返回 `{account, revision, accountModel, capabilities, limits}`。`capabilities` 列出 `supportedOrderTypes`、`supportedTif`、`modifyFields`、附加保护、原生 OCO、`reduceOnly`、可做空和结算限制，以及报价流/账户流。 | 把包摘要、契约版本、账户环境和矩阵修订固定在 binding 上。提交前再以当时的品种规则校验。未知能力按不可用处理。 |
| `submit` | 输入固定账户/观察引用、稳定 `operationId`、委托意图；以十进制字符串传数量及价格。可选 `stop`、`stop_limit`、`tif`、`reduceOnly`、SL/TP、OCO，仅在对应字段获支持时传入。输出含原生命令/订单引用、回执时间、状态及原始证据。 | 例如 `SIM-QMT-01` 在本设计中只允许限价；要求原生止损的计划必须在绑定或校验时说明缺口。仅当计划明确接受 `software_managed` 及本机离线风险，才可采用本地触发。 |
| `modify` | 输入 `{bindingRef,orderRef,expectedVersion,operationId,patch}`；输出旧/新订单关系、已变更字段与回执。 | 只允许 `modifyFields` 中的字段。撤旧挂新属于两个独立、有回执的动作；先查询旧单终态和累计成交，再以剩余量创建新单。 |

`active-trading` 先枚举已加载包。源码在 `plugin.yaml` 的 `x-sesame.contributions.services` 声明服务，运行时通过 `host.plugins.read(pluginId,{part:"manifest"})` 返回的 `services` 查契约及 `operations` 映射。核对输入/输出、调用者和副作用后，以完整能力 ID 调用 `host.capabilities.check` 和 `host.capabilities.invoke`。保留原宿主调用身份与授权链。后台提交或撤单需要由宿主检验的授权路由，将计划修订、账户、动作、时效和限额绑定到本次调用。后台不能借用主会话的 `manual_trade_*` 或仅凭 `userAuthorized:true` 发单；在授权或契约未满足时只开放获准的读取能力。[现有执行适配器校验](../../plugins/optional-api-v1/packages/portfolio-execution/adapter-contract.js)

### 委托账本、数据流与补齐文件

发送前事务写入 WAL，保留绑定、意图、请求指纹和稳定操作 ID。同 ID 同输入返回原状态，异输入报冲突。超时、进程重启或回执丢失时冻结受影响订单及资金预留，沿原账户和原命令 ID 调 `recover`。按原生成交 ID 去重，逐笔更新累计成交、待成交量和已平仓量；保护腿覆盖已成交且尚未平掉的净数量。撤单过程中到达的真实成交同样入账。仅在完整证据核清后释放预留或提交替代单。`submission_attempted=false/true/null` 分别表示发送前停止、已尝试、无法确认。

行情或账户流先接快照，再接增量。按绑定和流代次校验源序号；遇缺号、重连或账户变更则重建快照，冻结依赖旧事实的新风险。没有原生序号应记录为未知；本机递增计数仅供去重，不能证明券商无缺包。缺订阅时采用有界轮询，公开来源时间、抓取时间、覆盖区间和超时；若采样频率不足以执行该计划，保持暂停。

| 包内现有文件 | 拟改造位置与验收 |
| --- | --- |
| `mt5/backend/execution-adapter.js`、`backend/execution-evidence.js`、`backend/execution_guard.py` | 在 `plugin.yaml` 并列登记 `/2`，补标准报价订阅和经验证的订单类型、保护/修改字段。测试服务器时间归一、部分成交及重连。 |
| `qmt/market.js`、`account.js`、`execution-adapter.js` | 补分钟历史或带覆盖标记的报价聚柱、标准订单/成交查询和账户更新。测试 T+1 可卖量、非当日查询缺口及断线重复回报。 |
| `binance/src/market.js`、`src/account.js`、`src/execution.js` | 补账户事件与补查、明确原生 OCO 的实测范围。测试 Testnet/生产隔离、仅减量改单、撤成交竞争和权限链。 |
| `portfolio-execution/adapter-contract.js`、`adapters.js`、`records.js` | 保留旧调用语义。新消费端独立验证 `/2` 与最低能力集；各适配包在 `tools/`、`plugin.yaml`、`evals/cases/` 同步声明和验收，再重建接口锁。 |

## 实盘运行时与 Agent 能力接口

这是策略开发之后的部署接口。拟建包 `plugins/optional-api-v1/packages/active-trading/` 对主 Agent 暴露七个工具。`trade_plan` 是前一轮提出的用户入口名称，在这里管理一个固定策略的运行实例。下表沿用的 `plan_id` 标识实例，`expected_revision` 校验实例的并发版本。策略逻辑只从 `strategy_ref` 所指的构建产物装载。实例可另行暂停、恢复、变更授权或切换到另一个经过验证的策略版本。

### 文件怎样对应到执行职责

| 拟新增文件或目录 | 实现责任与依赖 |
| --- | --- |
| `plugin.yaml`、`requirements.yaml`、`surface.lock.json`、`index.js` | 注册七项工具和 host-only 的 `activate/dispose`。从已声明的能力和端口取数据，核对权限；按生命周期只为本绑定恢复一次。 |
| `instructions.md`、`skills/active-trading/SKILL.md`、`references/agent-tools.md`、`references/plan-and-receipts.md` | 常驻提示词只放选工具的原则。技能写单笔、计划、未知状态的最短操作。字段、状态和真实可调用样例留给接口页与工具声明。 |
| `tools/trade_bind.yaml`、`tools/trade_account.yaml` → `lib/bindings.js` | 发现且固定账户/环境/能力版本，给出新鲜快照、缺口和资金预留。比较现有 `portfolio-execution/bindings.js` 与 `adapters.js` 的身份约束。 |
| `tools/trade_plan.yaml`、`tools/trade_event.yaml` → `lib/plans.js`、`lib/event-loop.js` | 保存实例的策略引用、绑定、活动 epoch、授权范围和订阅游标。按实例提交状态变化；模型等待期间继续消费保护与成交队列。 |
| `lib/input-window.js`、`lib/evaluate.js` | 实现策略上下文的实时适配，转交输入、模型完成及成交事件，装载同版本的策略入口。指标公式、模型选项和组合规则均由策略版本提供。 |
| `tools/trade_order.yaml` → `lib/order-service.js`、`lib/sizing-risk.js`、`lib/protection.js` | 将单笔意图或策略输出的目标转换为原生委托。针对最新持仓、未决量及宿主硬限额做最终复核，登记父子单、部分成交及保护数量。策略自己的定仓与风险算法可在回测中逐项观测。 |
| `tools/trade_status.yaml` → `lib/ledger.js`、`lib/reconcile.js` | 在插件私有 SQLite 内先记意图和持久化操作键，读原生委托与成交；以事务推进事实、保留旧回执与恢复游标。 |
| `tools/trade_review.yaml` → `lib/review.js` | 冻结条件、输入、模型选择、目标、委托、成交和费用的对应关系，输出可供研究复用的只读复盘。 |
| `evals/cases/agent-routing.yaml`、`tests/restart.test.js`、`tests/order-lifecycle.test.js` | 固定正常、越权、过期、部分成交、OCO 竞态及发送后掉线的输入轨迹。检查 Agent 的用词和真实券商副作用次数。 |

### 七个工具的调用合同

下表及示例定义拟发布的公开字段。外部工具沿用仓库常见的 `snake_case`，内部适配器在边界显式转换为各协议的字段。绑定、计划变更、人工事件和交易命令都接收稳定的 `operation_id`。纯校验以计划修订及能力快照为键，对账按原生回执和成交 ID 去重，冻结复盘按绑定、对象、截止点与输入摘要幂等。公开的 `binding_id`、`plan_id`、`receipt_id` 从可信返回取得；真实授权由宿主验证。

| Agent 工具 | 何时调用与必需输入 | 后端行为、返回与下一步 |
| --- | --- | --- |
| `trade_bind` · immediate | 需要确认执行账户时。枚举用 `action:list`；绑定用 `action:bind, connection_id, account_id, environment, operation_id`。 | 枚举返回可选择的 `connection_id, account_id, environment`。绑定核实身份后返回 `binding_id, binding_revision, account_model, capabilities, gaps`。环境或账户版本变化时重新绑定并检查授权范围。 |
| `trade_account` · immediate | 核查当前账户，传 `binding_id`，可选 `symbols, max_age_ms`。 | 只读余额、可用额、全来源持仓、券商挂单、本地在途与预留、行情时间及覆盖；返回 `snapshot_ref, observed_at, complete, gaps`。状态未知时直接转 `trade_status`。 |
| `trade_plan` · immediate | `list` 按 `binding_id` 列出，`get` 读取 `plan_id`；`create` 传 `binding_id, binding_revision, strategy_ref, operation_id`。实例命令传 `plan_id, expected_revision, operation_id`，激活或恢复附 `grant_ref`。切换策略时 `update` 传新 `strategy_ref`。 | `create` 返回待激活实例。`validate` 给出能力、预算及降级；`request_authorization` 返回授权请求编号。`activate` 返回 `plan_id, revision, strategy_ref, state, epoch`。更换构建前核对旧意图、真实账户和新授权。 |
| `trade_order` · run | 单笔明确意图，或明确修改/撤销已有单。提交传 `action:submit, binding_id, binding_revision, operation_id, grant_ref, intent`。修改或撤单传 `action:modify/cancel, order_ref, expected_version` 和同一组绑定、授权及操作字段，修改另带 `patch`。单笔授权预检使用 `action:preview`。 | 检验原生数量、价格边界、保护条件及最新观察。返回 Run 句柄，业务回执含 `receipt_id, operation_id, state, submission_attempted, order_ref, order_version, broker_order_ref, filled_qty, remaining_qty` 和证据时间。预检只返回授权摘要。 |
| `trade_event` · immediate | 显式输入外部观察或要求重评。传 `plan_id, expected_revision, event_id, source_ref, occurred_at, payload, operation_id`。 | 后端以持久接收时刻赋 `available_at`；只有可核验的原始冻结记录可沿用自己的历史可见时间。返回 `accepted/duplicate/stale`、有效时间、游标及是否重评。相同 ID 异内容拒绝；券商回报只接受可信适配器。 |
| `trade_status` · immediate | 传 `binding_id` 及 `plan_id/operation_id/receipt_id/order_ref/authorization_request_id` 中的定位键，可选 `reconcile:true` 查询原单。 | 返回账本、陈旧度与来源。订单记录提供 `order_ref, order_version, broker_order_ref`。修改时将 `order_version` 作为 `expected_version` 传回，原生编号用于券商对账。补查返回 `state, submission_attempted, evidence_refs, next_action`；证据不足则保留 `unknown`。授权请求返回当前决定。 |
| `trade_review` · immediate | 单笔或区间复盘。传 `binding_id`、`plan_id` 或 `receipt_id`、截止时间 `as_of`，可选已冻结的对照时间线。 | 返回 `review_ref, coverage, fills, costs, attribution, unresolved`。按信号、模型选择和执行损耗分开归因；模拟的模型关闭对照标为反事实。缺成交可报告“尚无证据”。 |

执行接口沿用“宿主受理 → 业务结果 → 券商证据”的三层语义。`immediate` 表示本次校验、读取或状态变更能够直接返回；计划激活、任务完成与券商成交可发生在不同时间。校验报告列出所有需协商项。宿主分配的 caller 身份、scope、授权到期时间与计划摘要在绑定、接单及最终发送前都要核对。

**授权如何回到 Agent。** 这是新增的宿主接口约定。已有与当前意图完全匹配的授权可直接引用。需要新授权时，计划侧在 `trade_plan(action:validate)` 得到输入摘要后，以 `trade_plan(action:request_authorization, plan_id, expected_revision, operation_id)` 请求展示；单笔侧用 `trade_order(action:preview, binding_id, binding_revision, intent, operation_id)` 展示同一意图的摘要。二者都由宿主在所属主会话展示账户、环境、数量/预算、期限和保护方式，返回 `authorization_request_id`。用户决定后，主 Agent 用 `trade_status(binding_id, authorization_request_id)` 取得 `granted + grant_ref`、`denied` 或 `expired`。只有宿主可以签发这个不透明引用；消费时重新核对意图摘要、修订、权限范围和有效期。预检与提交各有独立操作键；已有直接授权的单笔无需多一次模型往返。

| 统一结果码（拟议） | Agent 应采取的动作 |
| --- | --- |
| `PREREQUISITE_REQUIRED / UNSUPPORTED_CAPABILITY` | 报出哪种订单、保护或数据源缺失，列出后端声明的可选处理。只有授权覆盖该处理时才能激活。 |
| `STALE_DATA / WINDOW_INCOMPLETE` | 返回缺失的频道、时段或快照及最后可信时间。继续管理在途和保护，等待补齐后重新求值。 |
| `AUTHORIZATION_REQUIRED / BINDING_CHANGED` | 停在校验或激活边界，重新绑定或取得与新修订相符的真实授权。 |
| `REVISION_CONFLICT / IDEMPOTENCY_CONFLICT` | 读取原修订或原回执，展示冲突的意图；禁止通过更换操作 ID 规避冲突。 |
| `MODEL_TIMEOUT / INVALID_CHOICE` | 使用冻结的保守选择并留存判定轨迹。在本轮到期或新 epoch 到来后，旧模型回复仅可归档。 |
| `ORDER_UNKNOWN` | 保留资金和数量预留，用同一 `operation_id` 查 `trade_status` 并核对券商证据。只有原单终态已证实，才可能依照新的明确意图提交另一笔。 |

### 主 Agent 提示词与后端的对应实例

**可放入 `instructions.md` 的短版**　“先确定用户要查账户、发一笔已明确的单，还是持续运行已有策略。查账户用 `trade_account`。已明确的单笔意图按原生单位调用 `trade_order`。持续运行时拿研发构建返回的固定策略引用，用 `trade_plan` 创建并校验实例，再凭相符的授权激活。订单状态未知时沿原操作编号查询。向用户区分已受理、已挂单、部分成交和已成交。”

一次只使用行情和指标的模拟策略可以按下表验收。表中的 `B/P/G/H` 分别代指已返回的账户绑定 ID、运行实例 ID、宿主授权引用和研发构建的完整策略修订引用。示例的 `structure_gate` 是这个策略自己声明的模型过滤器。

| 顺序 | Agent 输入或后端事件 | 必须能观察到的结果 |
| --- | --- | --- |
| 1 | `trade_plan({action:"create",binding_id:B,binding_revision:3,strategy_ref:H,operation_id:"sim-plan-01"})` | 返回绑定到 H 的实例 P，版本 1。模拟适配器收到的下单次数为 0。 |
| 2 | `trade_plan({action:"validate",plan_id:P,expected_revision:1})` | 列出可用行情、单位、退出保护、预算和能力缺口。达不到计划要求时，状态仍为草案或待处理。 |
| 3 | `trade_plan({action:"activate",plan_id:P,expected_revision:1,grant_ref:G,operation_id:"sim-activate-01"})` | 后端检查 G 对应的账户、动作、上限、时段和修订。返回激活确认；若有预设原生挂单，另给操作 ID 和券商回执。 |
| 4 | 15 分钟 K 线收盘，`structure_gate` 收到固定的 K 线和指标，选择 `pass` | 一次模型调用；查表、定仓与风控得到带单位目标。若账户和未决单已满足目标，本轮提交数仍为 0。 |
| 5 | 另一事件产生委托，模拟券商在接受后断线；Agent 调 `trade_status({binding_id:B,operation_id:"sim-order-02",reconcile:true})` | 按原 ID 补查。两次请求返回同一原单引用；收到部分成交时按真实累计量更新。没有证据时继续显示 `unknown`。 |
| 6 | `trade_review({binding_id:B,plan_id:P,as_of:"2026-11-26T12:00:00Z"})` | 固定所见成交与费用，列未决项。分别展示信号、枚举选择和实际成交滑点，附数据时点。 |

单笔路径只需要现有绑定、一次已获授权的明确意图，以及返回业务回执。例如这笔模拟限价单的 `quantity` 为 2 股。后端须在绑定的同一 SIM 账户、原生单位与当前报价下校验。如果授权只涵盖另一账户，结果为授权缺口。

```json
{
  "action": "submit",
  "binding_id": "SIM-01",
  "binding_revision": 3,
  "operation_id": "sim-direct-001",
  "grant_ref": "sim-grant-single-001",
  "intent": {
    "symbol": "DEMO",
    "side": "buy",
    "order_type": "limit",
    "quantity": {"value": "2", "unit": "share"},
    "limit_price": {"value": "10.00", "currency": "USD"}
  }
}
```

### 状态、保护和崩溃恢复

运行实例的生命周期为 `draft → validated → active → paused/expired/cancelled`。`validated` 对应当前策略修订和最新绑定快照的有效校验结果，可按键复用；激活由独立命令推进。缺少授权时保持待激活。暂停、换版或账户漂移时增加 epoch，停止新开风险；已成交数量、未决单及保护单一直保留在账本。取消实例时只撤销其拥有且获准撤销的订单。已有仓位按策略的到期规则处理，未授权平仓的部分保留并报告。

订单分别记录 `prepared → submitting → working → partially_filled → filled`，以及 `rejected/cancelled/unknown`。撤单受理后仍可能发生部分或全部成交。每笔成交以券商成交 ID 去重，并记录费用、来源时间和累计量。对一组 bracket/OCO，保护数量按净已成交量计算。优先使用已声明的原生保护；若明确批准软件托管，记录本机离线将失去的触发能力。任何一腿未知或原生约束变更时，冻结新增风险并核对两腿及净持仓。跨越保护预算的反向成交必须在恢复报告中可见。

账本至少包含 `instances/instance_revisions`、`grants/bindings`、`events/cursors`、`model_decisions`、`operations/orders/fills` 和 `protection_links`。实例修订保存当时绑定的 `strategy_ref`。事件唯一键含来源、版本和账户范围；操作一行固定输入摘要，保护腿和补查引用原操作。授权、预留、意图和待发送记录在同一本地事务落盘后才允许原生提交。提交返回前进程退出，宿主激活时先恢复未知单、仓位与保护，再回放游标、恢复调度；关闭连接时写最后水位，原生挂单的状态以券商快照为准。

同一账户上有多份计划时，按绑定和资金池原子检查风险预算并登记预留，品种限额同时计入人工挂单与其他计划。适配器接收稳定的原生命令 ID，恢复只能查原命令。无法以原生证据判断是否发送的绑定保持冻结；即使换进程或另一份计划启动，也不能对同一业务意图再报一单。收到累计成交 4 股时，已成交的 4 股需要保护；余下 6 股是待成交量，只进入剩余委托及预留。

采集源发生时间、首次可用、窗口冻结、模型开始与结束、风控完成、券商受理及成交时间。分别跟踪数据延迟、每组件耗时、最大队列深度、窗口覆盖率、未知回执滞留和未获保护的已成交量。延迟上限来自本次计划及渠道能力；预挂免去了触发时再等模型的时间，成交时点仍由实际报价、流动性和券商回报决定。

## 迁移、验收与复盘

在线策略将一次模型决策拆成提交、排队、远端调用和消费回执四个时点。按供应商共享滚动分钟额度，触及本地上限时降低有效 RPM，收到 429 时进一步降频并等待供应商冷却。到期仍排队的决策留下超时记录。积压恢复后，各请求继续沿用原 ID 并错开发送。每份计划可另设 `max_model_requests`，用来控制整个观察窗口的调用次数。

已接收的在线事件带有持久 ID。状态型程序某一步计算失败时，用原事件和检查点进行有限重试；持续故障会阻断这份计划的后续交易判断。通过 `strategy_development_live` 的 `event_status` 可查看逐条记录，问题解决后用 `retry_event` 恢复仍在有效期内的同一事件。券商发送结果不明时按原操作对账。轮询间隔内未观测到的瞬时变化，以及窗口结束前未能及时处理的信号，都可能使交易机会错过。

**迁移决策。** 先完成策略程序、数值/语义/模型输入和 Backtrader 适配，验收同一构建可以逐事件验证并取得真实模拟回执。再冻结实时消息和券商执行的扩展契约 `sesame.news/1`、`sesame.execution-adapter/2`，用模拟端与在线端的同一事件夹具比较行为。运行时锁定策略构建及上下文版本，预挂优先使用券商原生保护。

**下游交接顺序。** 策略插件完成第一阶段后，先让旧 `/1` 账户通过只读发现和能力探测。消息与适配器分别在录制数据和模拟账户上验收，然后影子运行并比对意图、账户事实与回执。切换唯一写入者前核清遗留挂单、成交、资金预留和授权归属。回退时停止新意图和模型请求，重建券商快照，逐笔交接在途单及保护，再恢复原入口。

| 固定验收场景 | 输入与可判定的通过条件 |
| --- | --- |
| 工具发现与提示词 | 分别给“查账户”“已授权单笔”“需要监控三小时”“查询未知单”。主 Agent 选择对应的工具，传入 schema 声明的字段；缺账户授权时后端原生写入次数为 0。 |
| 混合策略与证据边界 | 同一计划同时读技术指标、因素或事件；只有指标的节点同样能触发。原生回测、情景回放和 SVL 语法校验各自输出证据范围。 |
| 事件完整性与防前视 | 重复转载、晚到原文、后续修订、断线补帧和超预算各跑一次。历史只见截止点前的版本；缺窗与空窗可区分；每次结果能定位到完整输入清单。 |
| 模型失败与非阻塞保护 | 构造超时、非法枚举、过期响应、旧 epoch、模型等待中新增成交。仅消费有效选项；保守回退不增加风险；成交与保护仍及时入账。 |
| 账户语义与定仓 | 同一逻辑分别绑定模拟 lot、share、spot 账户。单位/外汇/价格步长缺失时停止；仓位、挂单预留、可卖量、损失预算与缓冲的边界可逐项复算。 |
| 幂等与真实回执 | 在写 WAL 前、写后未发、券商已接受未回执三个点分别中断。可证未发才允许原授权恢复；其余以原 ID 对账。同 ID 异输入报冲突，各路径原生写入最多一次。 |
| 保护及降级 | 分批成交中途撤单、改单与成交相撞、OCO 另一腿状态不明、只有软件保护、缺账户流。保护覆盖净已成交量；重连前锁预留；降级超出授权时不会新增风险。 |
| 发布与切换 | 旧工具照常消费旧回执；同一绑定仅一个写入者；绑定指纹或授权范围改变即阻止新提交。协议清单、锁文件和行为夹具同时通过。 |
| 盘后归因 | 审计包包含 `plan_id/strategy_ref`（运行实例与固定策略修订）、窗口、水位、模型输入与选择、风险拒绝、原生回执和成交。滑点比较固定决策时的可成交基准，填明手续费、部分成交和缺数；只在有证据时报告模型增量。 |

协议检验沿用仓库命令 `node plugins/api-v1/scripts/inventory.mjs --check`、`node plugins/protocol/evaluation/verify-cases.mjs` 和适用的 `node --test` 用例。新增的拟议接口和交易语义由这里列出的夹具验收；本文本身不代表任何实盘能力已上线。

## 用户需求原文

以下 11 条为两次 agy 会话中的用户发言，按纽约当地时间排列。第一条保留原始流程图，第二次会话对路径选择的重述也保留。上文采用了随后明确的两处修正：路径可以组合，模型可以读取指标与数据。

### 会话一　Sesame 智能挂单交易插件架构设计

会话 ID　`9e2e19a8-097f-46d3-8b29-ee85cce37fb8`。以下时间均为 2026 年 11 月 25 日。

**A1　09:20:29**

> 现在的sesame存在不能够及时完成交易的问题，我要在他的手动交易插件基础上增加挂单功能，也就是提前做研究，并对于需要快速临场判断的情况，进行程序或者agent识别，并决定仓位等，可以说是策略开发+svl+手动交易插件的合体版做成一个新的交易插件代替原有的手动交易插件，也可以说是量化交易+agent版，你给我一个大致的构建框架和功能设计
>
> 注意需要统一的插件架构规范
>
> 流程差不多是下面的
>
> ```mermaid
> flowchart TD
>     R["研究成果与投资委托书"] --> P["交易计划"]
>     P --> M["持续监测市场、事件与账户"]
>     M --> C["程序 / SVL 条件判断"]
>     C -->|"条件已明确"| Q["仓位计算与账户约束"]
>     C -->|"需要临场解释"| A["Agent 判断"]
>     A --> Q
>     Q --> E["统一订单执行"]
>     E --> H["挂单与持仓管理"]
>     H -->|"成交、账户变化、退出事件"| M
> ```
>
> 你还需要给我插件能力和agent的精简指导

**A2　10:26:55**

> L2和L1为啥要分开，我觉得agent输出的应该是预设的选项例如多空这种，然后我们会让新闻事件也像K线事件一样被处理，所以我们要确定trading plan的能力，并且优化现在的新闻消息渠道插件让高质量的重要消息能够被及时订阅到

**A3　10:56:26**

> 我觉得trading plan也可以参考现在的策略架构也就是lean的架构，还要注意的一点是新闻事件可能有积累效应，每次判断都要看给定时段内所有的事件，agent改成单次模型调用会更快

**A4　10:57:24**

> 我觉得trading plan要尽可能学专业的量化策略，无非就是加了一点语义分析

**A5　11:09:14**

> 所以我的需求归根结底还是让agent在需要即时决策的时候使用更强大灵活的量化策略，那可以把现有的svl插件、手动交易插件和量化策略插件甚至因子插件的配合逻辑重新整理一下，首先根据IPS来写短期投资委托书这个已有，然后根据周期和决策延迟需要来决定是否构建量化策略，可以构建传统的统计学套利等鲁棒性强的，也可以构建具有时效性和市场局限性假设的策略

**A6　21:41:44**

> 路径2 3其实没必要硬选择其一，都可以通用的，也不用硬规定谁的校验等必须有哪些区别，在提示词里说清楚原则就行了

### 会话二　通用策略路径与组件设计

会话 ID　`f0cb7e98-7fb0-421f-9f8d-988f04e03420`。以下时间均为 2026 年 11 月 25 日。

**B1　21:44:04**

> 看会话9e2e19a8-097f-46d3-8b29-ee85cce37fb8，路径2 3其实没必要硬选择其一，都可以通用的，也不用硬规定谁的校验等必须有哪些区别，在提示词里说清楚原则就行了

**B2　21:47:46**

> 还有就是模型判断的不止可以是语义，也可以是指标、数据等，不要硬绑定

**B3　21:53:32**

> 我觉得我们需要做的组件有消息渠道插件优化、确保实际下单的有券商能力的插件统一接口、统一 和优化目前的svl和策略开发等让他具有我们想要的能力
>
> 你可以说一下这几个组件的预期目标和交互关系是什么样

**B4　23:18:04**

> 你把我之前所有要求的原文和每个组件的详细文件架构和能力设计写一个文档

**B5　23:47:04**

> 继续，注意确定给agent看的能力接口设计，这是提示词和后端逻辑实现的接口
