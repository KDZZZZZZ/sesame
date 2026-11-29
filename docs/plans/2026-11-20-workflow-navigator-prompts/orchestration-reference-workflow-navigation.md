# 流程导航参考

本页说明主 Agent 怎样用 `workflow_status`、`workflow_plan`、`workflow_step` 跟踪一次实质任务，以及业务插件怎样声明产物依赖工作流。三个工具只属于主 Agent。导航器记录计划、算出就绪步骤并给出下一步提示；它不执行步骤，不授予权限，不代替业务插件自己的输入输出合同。

## 何时建立计划

| 情况 | 做法 |
| --- | --- |
| 目标与某个已声明工作流相符（如开发因子、开发策略） | 用该工作流开立计划 |
| 需要多个步骤或需要委派，但没有适用的已声明工作流 | 用 `steps` 建临时计划 |
| 日常问答、单步轻量请求 | 不建计划，直接完成 |

一个主会话同一时间只有一个活动计划。计划属于主 Agent：子 Agent 不调用这些工具，也不需要知道计划的存在。

## 三个工具

### workflow_status

读取当前位置，不改变计划。

| 参数 | 说明 |
| --- | --- |
| `full` | 可选。`true` 时另外返回已完成、已放弃的步骤和全部产物；默认只返回就绪、进行中、等待和需要注意的内容。 |

没有活动计划时返回工作流目录：

```json
{
  "plan": null,
  "catalog": {
    "workflows": [
      {"id": "factor.development", "goal": "QualifiedFactor", "steps": 11, "plugin": "sesame/auto-factor-mining", "plugin_state": "discoverable", "loaded": false},
      {"id": "strategy.development", "goal": "ValidatedStrategy", "steps": 10, "plugin": "sesame/strategy-development", "plugin_state": "discoverable", "loaded": false, "fallbacks": ["factor.development"]}
    ],
    "entries": [
      {"capability": "sesame/investment-research#investment_research_analyze", "plugin": "sesame/investment-research", "plugin_state": "discoverable", "loaded": false}
    ]
  },
  "next": "没有活动计划。目标与上面某个工作流相符时用 workflow_plan 的 workflow 开立；都不适用时用 steps 建临时计划。所属插件未加载的先 plugin_read、plugin_load。"
}
```

`workflows` 是各插件声明的产物依赖工作流，可以直接用于开立计划。`entries` 是各插件的工作流型能力入口（由插件自己的控制器执行），列出来是为了不漏看；需要时可以作为计划中某一步的执行方式。

有活动计划时返回流程提示（见下文）。如果发现带本计划标签的 Run 已经结束但对应步骤还没上报，会在 `attention` 里指出。

### workflow_plan

开立、调整或关闭计划。

| 参数 | 用于 | 说明 |
| --- | --- | --- |
| `action` | 全部 | `open`、`revise`、`close`。 |
| `title` | open | 任务标题，1–120 字。 |
| `workflow` | open | 已声明工作流的 id。与 `steps` 二选一。 |
| `steps` | open | 临时计划：`[{step, title, after?}]`，2–20 步。与 `workflow` 二选一。 |
| `have` | open、revise | 已经具备的输入和核对后可复用的产物，写法与工作流定义相同：`"InvestmentMandate"`、`"SanityResult:pass"`。 |
| `refs` | open、revise | 产物名 → 固定引用（Run id、成果引用、数据集 id、报告路径等，每项不超过 500 字符）。只放定位信息，不放正文。 |
| `conditions` | open、revise | 条件步骤的开关，如 `{"user_requests_report": true}`。键必须是工作流里出现过的条件。 |
| `supersede` | open | 已有活动计划时必须为 `true`，旧计划记为放弃。 |
| `outcome` | close | `completed` 或 `abandoned`。目标产物未齐全时只能是 `abandoned`。 |
| `note` | close、revise | 放弃时必填，说明原因。 |

工作流的外部输入（没有任何步骤产出的产物，如 `UserRequest`、`ResearchRequest`）要在 `have` 里声明。漏了不会报错，流程提示会指出缺哪一项。

### workflow_step

上报一个步骤的进展，返回新的流程提示。

| 参数 | 说明 |
| --- | --- |
| `step` | 当前计划里的步骤名。 |
| `status` | `started`、`done`、`failed`、`skipped`。 |
| `produced` | 产出的产物及结果，如 `["SanityResult:fail"]`。只需列出要带结果的；`done` 默认该步骤声明的产物全部产出。工作流为某个产物声明了结果取值时，必须带上结果。 |
| `refs` | 产物名 → 固定引用。后续步骤和短任务靠它拿到确切输入。 |
| `runs` | 执行这一步的 Run id。 |
| `fallback` | 与 `failed` 一起使用：该步骤声明的回退工作流 id。 |
| `gap` | 与 `fallback` 一起使用：交给回退工作流的缺口产物，必须是回退工作流的外部输入。 |
| `note` | `failed`、`skipped` 时必填。 |

`started` 可以省略：直接上报 `done` 也会被接受。委派 Run 之前先报 `started` 的好处是这一步立刻显示为进行中，别的回合不会重复派发。

## 流程提示怎么读

三个工具返回同一种结构：

```json
{
  "accepted": true,
  "plan": {"id": "p4k7m2x9qa", "title": "BTC 4h 动量因子开发", "workflow": "factor.development", "goal": "QualifiedFactor", "status": "active", "progress": {"done": 4, "total": 11}},
  "ready": [
    {
      "step": "compute",
      "iteration": 0,
      "task": {"stage": "p4k7m2x9qa factor.development compute", "iteration": 0},
      "inputs": ["FactorExpression", "ResearchData"],
      "refs": {"ResearchData": "run_3f2a…:snapshotRef"},
      "uses": [{"label": "qlib.compute", "capabilities": ["sesame/auto-factor-mining#factor_compute"]}],
      "produces": ["FactorValues"]
    }
  ],
  "running": [],
  "waiting": [
    {"step": "sanity_check", "missing": ["FactorValues"], "reason": "等待 compute"}
  ],
  "attention": [],
  "next": "已记录 propose。现在可执行 compute。"
}
```

| 字段 | 含义 |
| --- | --- |
| `accepted` | 本次调用是否改变了计划。`false` 时同时有 `error`。 |
| `plan.status` | `active` 进行中；`needs_input` 缺外部输入；`blocked` 目标暂不可达；`completed` 目标产物齐全；`abandoned` 已放弃。 |
| `plan.parent` | 仅回退计划有：它是为哪个计划的哪一步开立的。 |
| `ready` | 现在可以执行的步骤。同时出现的步骤互不依赖，可以并行。 |
| `ready[].task` | 用 Run 执行这一步时原样传入的标签。 |
| `ready[].inputs` / `refs` | 这一步需要的产物和已登记的引用，写任务说明时直接使用。 |
| `ready[].uses` | 工作流声明的能力标签，以及它对应的真实能力。这是建议：它指出这一步的核心能力和所在插件，导航器不据此限制任何调用。没有 `capabilities` 的标签由主 Agent 按所属插件的方法自行落实。 |
| `ready[].produces` | 这一步完成时产出的产物。 |
| `ready[].outcomes` | 仅当产物声明了结果取值时出现，如 `{"SanityResult": ["pass", "fail"]}`；上报时必须从中选一个。 |
| `ready[].hint` | 工作流作者对这一步的说明。 |
| `running` | 已上报开始、尚未上报结束的步骤及其 Run。 |
| `waiting` | 还不能执行的步骤、缺的产物和原因。 |
| `failed` | 失败后可重试的步骤。 |
| `attention` | 需要处理的情况：缺外部输入、插件未加载、Run 已结束未上报、目标被阻断及可重做的步骤等。 |
| `next` | 一句话的下一步。 |
| `error` | `{code, message, fix}`。出错时流程提示照常返回，按 `fix` 处理后继续。 |

`iteration` 从 0 开始，同一步骤每重做或重试一次加 1。

## 一次完整过程

以因子开发为例。先看目录，再开立：

```json
workflow_plan({"action": "open", "title": "BTC 4h 动量因子开发", "workflow": "factor.development", "have": ["ResearchRequest"]})
```

返回的 `ready` 只有 `research_spec`。完成后上报：

```json
workflow_step({"step": "research_spec", "status": "done", "refs": {"FactorSpec": "factor-mining/btc-momentum/spec.md", "EvaluationProtocol": "factor-mining/btc-momentum/protocol.md"}})
```

新的流程提示里 `data` 与 `search_space` 同时就绪，可以并行。之后依次是 `propose`、`compute`，再到同时就绪的 `sanity_check` 与 `redundancy`。检查未通过时如实上报：

```json
workflow_step({"step": "sanity_check", "status": "done", "produced": ["SanityResult:fail"], "runs": ["run_8c1d…"]})
```

此时 `effectiveness` 需要 `SanityResult:pass`，不会就绪；`decide` 直接就绪。上报 `FactorDecision:revise` 后，`plan.status` 变为 `blocked`，`attention` 说明 `register` 需要 `FactorDecision:accept`，并列出可重做的上游步骤。决定换一个公式时：

```json
workflow_step({"step": "propose", "status": "started"})
```

`propose` 进入第 1 次迭代。它产出新的 `FactorExpression` 后，依赖旧公式的 `FactorValues`、`SanityResult`、各项证据和 `FactorDecision` 自动失效，相应步骤重新排入待办。

## 用 Run 执行步骤：传入 task 标签

步骤通过 Run 执行时，把 `ready[].task` 原样带上。宿主把它记在 Run 上，之后才能把这次执行的耗时、模型用量和工具调用准确归到这一步。

委派子 Agent：

```json
{
  "title": "计算候选因子",
  "objective": "在 development 分区计算给定的 3 个公式，返回 valuesRef。",
  "instructions": "只完成这一项计算并返回结果引用。不评价因子，不开展其他工作。",
  "input": {"snapshotRef": "<ResearchData 的固定引用>", "formulas": "<FactorExpression 的固定引用>"},
  "plugins": ["sesame/auto-factor-mining"],
  "allowedCalls": [{"pluginId": "sesame/auto-factor-mining", "capabilityId": "factor_compute"}],
  "output": {"type": "none"},
  "_task": {"stage": "p4k7m2x9qa factor.development compute", "iteration": 0}
}
```

直接调用会返回 Run 的业务能力：在该能力自己的参数之外加 `_task`。

```json
{"<该能力自己的参数>": "…", "_task": {"stage": "p4k7m2x9qa factor.development compute", "iteration": 0}}
```

经 `host_capabilities_invoke` 调用：放在外层的 `task` 里。

```json
{"id": "sesame/auto-factor-mining#factor_compute", "input": {"<该能力自己的参数>": "…"}, "task": {"stage": "p4k7m2x9qa factor.development compute", "iteration": 0}}
```

- `stage` 是 `计划id 工作流id 步骤名`，用空格分隔。照抄，不改写。
- 需要报告输出时与 `output` 合用：`_task: {"stage": "…", "iteration": 0, "output": {"type": "report", "space": "research", "path": "factor-review.html"}}`。
- 只有会产生 Run 的调用接受 `_task`（工具说明里写明返回 Run）。即时返回结果的能力和主 Agent 自己完成的步骤不需要标签，照常上报即可。

## 把步骤交给子 Agent：短任务

子 Agent 拿到的是一件边界清楚的事，不是工作流：

- 写明这一步的目标、可核验的完成判据、输入及其固定引用（来自 `ready[].refs`）、允许调用的能力、是否交付报告。
- `allowedCalls` 按这一步实际要做的事来定。`ready[].uses` 里的能力是其中的核心部分，不是完整清单：读取输入、读取方法资料、写作和发布报告等所需的能力要另外授予，少给会让子 Agent 中途卡住。
- 不转交工作流定义、计划或流程提示，不要求它判断下一步做什么。
- 同一步骤同一时间只交给一个执行者。对进行中的步骤再次上报 `started` 不会新开一轮，`attention` 会提示它已在进行以及关联的 Run。
- 一步的工作量大时，拆成互不重叠的几个短任务，全部带同一个 `task`。都交回后汇总，上报一次 `done`，`runs` 列出全部 Run。
- 子 Agent 交回后，主 Agent 读取同一 Run 的真实输出，核对后再上报。上报的结果和引用必须来自实际输出。

## 结果、失败、放弃与重做

- **结果**：工作流为某个产物声明了取值（如 `SanityResult` 为 `pass` / `fail`）时，上报必须带结果。下游步骤只在结果符合其要求时就绪。
- **失败**：`failed` 表示这次执行没有得到产物。步骤留在 `failed` 里，下游继续等待。重试时再次上报 `started` 或直接上报 `done`。
- **放弃**：`skipped` 表示本计划不再执行这一步。只把它当作可选依赖的步骤可以继续；硬性依赖它的步骤和目标会变为不可达，`attention` 会说明。
- **重做**：对已完成的步骤上报 `started` 开启新一轮。它的产物更新后，用过旧版本的下游产物自动失效。
- **目标暂不可达**：`plan.status` 为 `blocked` 时，`attention` 给出阻断原因和可重做的步骤。重做上游，或用 `workflow_plan` 的 `close` 如实结束。

依赖是推荐，不是闸门：每完成一步，流程提示会推荐依赖已齐的下一批步骤。对还没被推荐的步骤上报 `started` 或 `done` 也会照常记录，`attention` 列出缺什么，并把这一步标记为偏离。先看缺的是什么：确实需要就先补上；确有理由不需要（例如产物已从别处取得）就在 `note` 里写明后继续。

## 回退工作流

步骤声明了 `fallback` 而自身无法完成时，进入回退计划。例如策略开发的 `factors` 找不到合格因子：

```json
workflow_step({"step": "factors", "status": "failed", "fallback": "factor.development", "gap": "StrategyFactorGap", "note": "因子库没有适用于 4h 周期的动量类合格因子", "refs": {"StrategyFactorGap": "strategy/btc-trend/factor-gap.md"}})
```

返回的是回退计划的流程提示（`plan.parent` 指向原计划的 `factors`）。在回退计划完成或关闭之前，三个工具都作用于它。它完成后自动回到原计划，`factors` 以新的迭代重新就绪。

## 条件步骤与复用

- 带条件的步骤（如 `report`，条件 `user_requests_report`）只有在 `conditions` 里设为 `true` 时才计入计划。用户中途提出要求时用 `workflow_plan({"action": "revise", "conditions": {"user_requests_report": true}})`；已完成的计划也可以这样重新打开。
- 复用已有产物时，先核对品种、周期、数据版本和评价证据是否仍然适用，再在 `have` 中声明并给出 `refs`。被复用产物的生产步骤不再需要执行。

## 临时计划

没有适用的已声明工作流时，用几步平铺的列表：

```json
workflow_plan({"action": "open", "title": "黄金周度复盘", "steps": [
  {"step": "collect", "title": "取行情与事件"},
  {"step": "structure", "title": "价格结构分析", "after": ["collect"]},
  {"step": "events", "title": "事件影响分析", "after": ["collect"]},
  {"step": "report", "title": "综合并发布报告", "after": ["structure", "events"]}
]})
```

步骤名用小写字母、数字和下划线。`after` 里的步骤完成后本步骤才就绪。临时计划的标签中工作流 id 为 `adhoc`。

## 关闭与取代

- 目标产物齐全时计划自动完成，不需要再调用 `close`。
- 中途改变目标或放弃：`workflow_plan({"action": "close", "outcome": "abandoned", "note": "…"})`。
- 已有活动计划时开立新计划，需要 `supersede: true`；旧计划记为放弃。

## 出错时

出错的调用不改变计划，流程提示照常返回。

| `error.code` | 含义与处理 |
| --- | --- |
| `no_active_plan` | 还没有计划。先 `workflow_status` 看目录，再 `workflow_plan` 开立。 |
| `plan_active` | 已有活动计划。继续它，或带 `supersede: true` 开立新计划。 |
| `unknown_workflow` | 没有这个工作流 id。返回里附目录。 |
| `plugin_unavailable` | 工作流所属插件被禁用或加载失败。 |
| `invalid_plan` | 临时计划的步骤重名、成环或超过上限。 |
| `unknown_step` | 当前计划没有这个步骤。`fix` 给出最接近的名称。 |
| `already_done` | 步骤已完成。要重做先上报 `started`。 |
| `unknown_artifact` | 产物名不属于这个步骤或工作流。 |
| `outcome_required` / `invalid_outcome` | 这个产物必须带结果，或结果不在声明的取值内。`fix` 列出允许值。 |
| `note_required` | `failed`、`skipped`、放弃计划时需要说明原因。 |
| `run_not_found` / `run_foreign` | Run id 不存在，或不属于本会话。 |
| `run_unsettled` | Run 还在运行或处于中断。等它结束或先恢复，再上报。 |
| `fallback_undeclared` / `gap_invalid` | 步骤没有声明这个回退工作流，或缺口不是回退工作流的外部输入。 |
| `unknown_condition` | 条件名不在工作流声明里。 |
| `not_main_agent` | 只有主 Agent 可以使用流程导航。 |

## 业务插件如何声明工作流

在插件包里放一份 `references/workflow.yaml`，并在 `capabilities.json` 的 `knowledge` 中登记为 `{"id": "workflow", "kind": "reference", "path": "references/workflow.yaml"}`。导航器按这个 id 发现它。

```yaml
workflow: factor.development        # 工作流 id
goal: QualifiedFactor               # 目标产物
outcomes:                           # 可选：带结果的产物及其取值
  SanityResult: [pass, fail]
  FactorDecision: [accept, revise, reject]
bindings:                           # 可选：能力标签 → 真实能力
  qlib.compute: sesame/auto-factor-mining#factor_compute
steps:
  compute:
    requires: [FactorExpression, ResearchData]
    uses: [qlib.compute]
    produces: [FactorValues]
  effectiveness:
    requires: [FactorValues, "SanityResult:pass"]
    produces: [EffectivenessEvidence]
```

| 键 | 含义 |
| --- | --- |
| `requires` | 全部满足才就绪。`"Name:outcome"` 要求该产物的结果为指定值。 |
| `requires_any` | 至少满足一项。 |
| `requires_if_valid` | 仅当本步骤 `requires` 里的产物都有效时才要求（有效指其结果没有违背工作流里对它的任何限定要求）。生产步骤已被放弃的条目不再要求。 |
| `uses` / `uses_any` | 这一步用到的能力标签；`uses_any` 表示任选其一。 |
| `produces` | 这一步的产物。每个产物只能有一个生产步骤。 |
| `fallback` | 这一步无法完成时可以转入的工作流 id。 |
| `when` | 条件名。只有开立或调整计划时把它设为真，这一步才计入计划。 |

- 没有步骤产出的产物是外部输入，由主 Agent 在 `have` 中声明。
- 依赖关系不能成环；回退关系也不能成环。
- 步骤块内的注释会作为该步骤的提示展示给主 Agent；文件开头的注释作为整个工作流的说明。
- 只写真实的依赖，不写固定顺序：前置产物齐全即可执行，能并行的步骤自然会同时就绪。
- 在插件的描述和 `prompt.md` 里写明工作流 id，方便主 Agent 在插件清单里看到。

## 导航器不做的事

- 不执行任何步骤，不启动 Agent、Run 或业务工作流。
- 不授予工具、数据或交易权限。
- 不校验产物内容，只记录主 Agent 上报的结果和引用；结果的真实性由主 Agent 依据实际 Run 输出负责。
- 不代替业务插件的参数合同、评价标准和报告交付要求。
