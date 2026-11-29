# 工作流计划与可调整阶段

当前可调整的实际入口：

| 工作流 | 可调整内容与边界 |
| --- | --- |
| Investment Research | workflow.stages 选择成员、角色、阶段顺序及并行组，可增 custom 角色；synthesis 指向最后阶段唯一综合成员。start 省略时执行明确问题、取证、分析、报告四阶段，analyze 默认八成员；研究交付需绑定报告，由 synthesis 发布，内部成员不各自制作报告。 |
| Auto Factor Mining | 没有内置总控工作流。factor_prepare、factor_search、factor_compute、factor_evaluate、factor_library 是各自独立的能力，由主 Agent 直接组织；步骤之间的产物依赖声明为工作流 `factor.development`，用流程导航开立计划并逐步上报（见 [流程导航参考](workflow-navigation.md)）。真实评价、候选选定后的独立留出验证仍需满足。 |
| Active Trading | 偏主观到偏量化共用 `sesame/active-trading#trade_plan` 限价执行。直接指定价格用内置 `limit_order` 规则，自定义判断或可重复运行的策略用固定 `strategy_ref`。影子模式演练。授权模式核验自动交易开关、IPS 红线与单次计划边界。 |

本次任务、风格与周期优先，其次结合上下文、长期偏好、持仓、活跃策略与 IPS 推断。仅在已有完整 IPS、笼统“要赚钱”且任务仍不明确时，将主观快线和量化长线编进同一计划。先用小额试点扫描和执行，后台同步研发，量化上线后在委托书复审时逐步接力。可直接参照[双轨计划示例](investment-mandate.md#完整-ips-下的默认双轨)安排依赖。

计划随受理的 Run 冻结，暂停/恢复沿用同一计划与已完成成果。改变计划需创建新一轮并明确复用哪些固定证据；不要改运行中身份、重放已完成外部动作，或用未声明的输入伪装成流程调整。因子与策略研究指南可用于设计其他流程，ICT 等专业知识只回答其中的具体问题。流程导航的计划只记录步骤与产物，不改变上述任何工作流的执行合同；把这些入口用作计划中某一步的执行方式时，仍按各自的公开参数启动。

## 自定义协作与业务工作流的选择

几个独立阶段由主 Agent 直接调用 `host_agent_run` 即可；如果希望一个独立协调者管理成员、收集结果并统一交付，可按下面示例创建带协作声明的 Agent Run。现成业务工作流已经有适合的控制逻辑时，优先使用后文列出的公开计划字段。

以下 JSON 是参数结构示例，`<...>` 要替换为真实输入。已有目标和输入可以直接组织执行，不要求用户先填写角色表。每个成员仍有独立 Run，协作关系不把所有成员变成一个 Run。

### 自定义协调者：host_capabilities_invoke

本例由协调 Agent 安排两个内部证据整理成员，取得结果后交给综合成员，再由协调 Agent 负责唯一的阶段报告。内部准备节点仅整理已提供材料；独立研究阶段仍应绑定报告。

```json
{
  "id": "host.agent.run",
  "input": {
    "title": "证据与替代解释协作",
    "objective": "围绕原问题核对已有证据与替代解释，交付一份综合研究报告。",
    "instructions": "你被明确分配为协调者，可以委派已声明成员。先并行安排 evidence 和 alternatives 整理给定材料；保存两个真实 Run 引用，等两者 completed 后把实际输出交给 review。成员调用使用对应 task.agentId；整理节点返回证据，不各建报告。取得综合结果后由你实际编写、发布并核验本任务报告。缺少业务能力时向所属主 Agent 报告具体需要，不给成员不存在或自己未获授予的工具。",
    "input": {"materials": "<真实固定材料及其来源>", "question": "<用户已经表达的问题>"},
    "allowedCalls": [
      {"pluginId": "host", "capabilityId": "agent.run"},
      {"pluginId": "host", "capabilityId": "capabilities.invoke"},
      {"pluginId": "sesame/plugin-manager", "capabilityId": "plugin_read"},
      {"pluginId": "sesame/reports", "capabilityId": "components_describe"},
      {"pluginId": "sesame/reports", "capabilityId": "components_show"},
      {"pluginId": "sesame/reports", "capabilityId": "report_check"},
      {"pluginId": "sesame/reports", "capabilityId": "report_read"},
      {"pluginId": "sesame/workspace", "capabilityId": "read"},
      {"pluginId": "sesame/workspace", "capabilityId": "write"},
      {"pluginId": "sesame/workspace", "capabilityId": "edit"}
    ],
    "output": {"type": "report", "space": "research", "path": "evidence-synthesis.html"}
  },
  "task": {
    "collaboration": {
      "agents": [
        {"id": "evidence", "title": "证据整理"},
        {"id": "alternatives", "title": "替代解释"},
        {"id": "review", "title": "综合复核"}
      ],
      "relationships": [
        {"from": "evidence", "to": "review"},
        {"from": "alternatives", "to": "review"}
      ]
    }
  }
}
```

`host#agent.run` 允许再次委派，`host#capabilities.invoke` 允许使用带 `task` 选项的包装调用；两个调用能力都需要授予。成员需要的方法知识和业务工具，也要先在协调者可用范围内，随后才可下传。根据实际任务添加数据、知识和计算能力；不要把这个只整理给定材料的示例当成完整数值研究的工具清单。

### 成员绑定：host_capabilities_invoke

由上面的协调 Agent 发起，不是主会话脱离该协调任务单独调用：

```json
{
  "id": "host.agent.run",
  "input": {
    "title": "证据整理",
    "objective": "整理给定材料中的来源、时点、支持证据和缺失项，返回给协调者。",
    "instructions": "这是综合报告的内部准备节点，只整理已给材料，不启动独立研究、不再次委派、不另建报告。返回实际摘取的事实和来源，不编造缺失信息。",
    "input": {"materials": "<从父任务传入的真实材料>"},
    "allowedCalls": [],
    "output": {"type": "none"}
  },
  "task": {"agentId": "evidence", "stage": "evidence", "iteration": 0}
}
```

其他成员采用其声明的稳定 ID；再次处理同一成员职责时复用该 ID，保留各次真实 Run。`task.agentId` 绑定最近的协作声明，`stage` 和 `iteration` 标识阶段与轮次。成员需要额外读取或计算时，显式授予协调者已经具有的相应工具。

**协作图不负责调度。** `task.collaboration.relationships` 只描述成员关系与可视化：不会创建成员、等待依赖或传递结果。协调者必须实际提交独立调用、等待前序 completed，并把真实输出传给后继。成员是承担任务的 Agent，不是工具调用、思考片段或一般处理步骤。给已有业务工作流换一张协作图，也不会改变其实际执行顺序。

如果改由某个成员发布共同报告，只有在其直接父 Run 已绑定报告时才可使用 `output:{type:"report",target:"parent"}`，并授予实际写作、发布和核验工具；指定唯一交付者，避免多个成员同时覆盖同一报告。主会话本身没有隐含父报告。

## 定制现成业务工作流

下面三个 JSON 都是完整启动参数中的局部计划片段，不包含模型、来源、账户、评估器等实例配置。先读取相应公开入口的实际 schema，用当前已配置且可用的真实引用补齐完整请求。

### Investment Research：workflow

公开入口：`sesame/investment-research#investment_research_analyze`。将下列对象放入启动参数的 `workflow`，把默认八人研究改为“数据与方法并行 → 综合”：

```json
{
  "stages": [
    [
      {"id": "facts", "role": "custom", "title": "数据核查", "instructions": "独立核对共享固定数据的来源、时间口径与缺失项，交回证据和影响判断的缺口。"},
      {"id": "method", "role": "custom", "title": "方法研究", "instructions": "独立使用共享固定输入与所选知识方法检验假设，交回支持、反证与待验证条件。"}
    ],
    [{"id": "editor", "role": "manager", "title": "研究综合"}]
  ],
  "synthesis": "editor"
}
```

- 同一阶段内并行，阶段之间串行。前提是 facts 与 method 都可独立使用共享固定输入；如果方法研究要等待数据核查取得数据，就把两者拆成连续阶段。
- 成员 ID 全计划唯一；自定义 ID 显式写 `role`，`role:"custom"` 必须写非空 `instructions`。最后阶段只包含 `synthesis` 指定的综合成员。
- 可选内置角色为 market、fundamentals、news、sentiment、bull、bear、risk、manager，也可自定义；不强制保留默认八人阵容。
- `research.plugins` 组合真实知识、方法和数据插件，`research.tools` 按合同限定可委派的读取能力。知识本身不增加工具；`research.tools:[]` 表示只提供知识。
- `model` / `agent_models` 使用实际模型目录返回的描述，成员模型可按自定义 ID 选择。报告放在宿主调用选项 `task.output`，不是 `workflow` 中，由指定综合成员交付。

### 因子研究：factor_compute

已有公式使用公开入口 `sesame/auto-factor-mining#factor_compute`。先完成 factor_environment 核验，用 factor_prepare 冻结实际数据；下面的 snapshotRef 仅演示形状，调用时替换为 prepare 的真实固定引用。

```json
{
  "requestId": "compute-example",
  "snapshotRef": {
    "id": "artifact_example",
    "revision": "revision_example",
    "digest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "kind": "resource",
    "schemaVersion": "1.0.0"
  },
  "partition": "development",
  "formulas": [
    {
      "id": "mean-2",
      "formula": {
        "dsl": "qlib-expr/1",
        "tree": {
          "call": "Mean",
          "args": [
            {
              "field": "close"
            },
            {
              "constant": 2
            }
          ]
        }
      },
      "hypothesis": "预先声明的因子假设",
      "origin": {
        "method": "seed",
        "parents": [],
        "parameters": {}
      }
    }
  ],
  "budget": {
    "maxSeconds": 120,
    "maxInputBytes": 8388608,
    "maxOutputBytes": 8388608
  }
}
```

- 新因子需求先查 factor_library，由 Agent 判断复用、补评或挖掘。factor_prepare 固定数据和目标，factor_search open 固定空间/profile/预算，propose 只生成一批。
- compute 返回原生 function Run，用宿主 Run read/wait 取得 valuesRef；factor_evaluate 只接收 valuesRef/profile/referenceValues/requestId/budget，不重新取数或代算参考。
- 单品种选择 time_series，多品种按问题选择 cross_section；alpha/risk/state 使用对应目标。required 不完整诊断不能通过。
- 因子入库不改变策略池；只有外部策略明确的 factor_pool decide 才能修改成员。策略回测由外部能力执行。
- Agent/Agent 工作流安排独立分支、下一批、留出选择和最终报告；本插件不含自动研究工作流。

### Active Trading：trade_plan

所有交易（直接限价规则单与持续量化策略）统一经 `sesame/active-trading` 的 6 个工具执行：

1. 先用 `trade_bind` 绑定目标账户并核对当前自动交易开关与券商能力，用 `trade_account` 查看持仓、挂单与账户状态，并读取 `sesame/memory` 中该账户的长期 IPS（`sesame.account-risk/1`）。
2. 偏主观（低预设）时，事件发生后由主 Agent 视情况选择限价，可直接传 `rule: {kind:"limit_order", ...}`。也可由固定策略中的 `ctx.model.choose` 在粗条件触发后选择。用轻量情景和风控核验、低 `scope.max_entries`、明确止损与短有效期控制试点。偏量化（高预设）时，预先固定触发、入场、仓位、风控、退出和失效条件。用 `strategy-development` 与 `backtrader` 做成本后统计及样本外检验，验证预设情形下能否稳定重复盈利，再提交同版 `strategy_ref`（可附 `result_ref`）。
3. 先 `trade_plan(create)` 再 `trade_plan(validate)` 核对原生单位、价格步长与能力；`mode:"shadow"` 在开关关闭时也可运行预检演练。
4. 实盘或模拟开仓前，先检查聊天输入框下方的宿主自动交易开关（`off` / `sim` / `live`）：开关未开启目标环境时请用户在输入框下方切换，不再存在逐单弹窗授权。开关就绪后调用 `trade_plan(activate, mode:"authorized")` 固定计划版本。
5. 运行中用 `trade_status` 核对原操作与不确定回执，用 `trade_event` 注入语义观察或发起显式限价减仓退出（`manual_exit`），用 `trade_plan(pause|stop)` 停止并按需撤单（开关关闭后仍可撤单、补挂保护与限价平仓），用 `trade_review` 做独立复盘。

## 何时实现新的工作流能力

临时拆分、并行、讨论与综合可以使用上述宿主 Agent 协作。需要发布一个可发现、可复用、具有固定输入输出合同的业务流程，或让程序负责确定性的依赖、分支、循环与检查点恢复时，再使用 `sesame/plugin-manager` 的开发指南新增或扩展工作流插件。

宿主具备已注册 graph 能力的执行器，但没有现成的 `host.graph`、`host.workflow.run` 或“提交任意图 JSON 即执行”的通用 Agent 工具。插件必须声明真实能力及其执行绑定；不要把测试样例注册的能力当作产品已有入口。原生控制器的 `execution.setCollaboration()` 也不是 Agent 工具。
