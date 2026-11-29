# orchestration 的文字改动

对应[方案](../2026-11-23-workflow-step-meaning.md)第 3、4 节。路径相对于 `plugins/api-v1/packages/orchestration/`。`references/workflow-navigation.md` 整页替换为[同目录的草稿](workflow-navigation.md)。没有列出的文字不动。

## plugin.yaml

```yaml
description: 为主 Agent 记录流程计划并推荐下一步：计划由 Agent 写的待办组成，可以参考插件声明的工作流。同时说明如何组织研究阶段、传递证据并用宿主 Run 验收成果。导航不执行步骤，也不增加权限。
```

`resource.5` 的 `description`：

```yaml
        description: 流程导航的待办、预设参考和步骤标签
```

## tools/workflow_plan.yaml

`description` 与 `x-sesame.usage.purpose`：

```text
为当前实质任务开立、调整或关闭流程计划。计划由你写的待办组成，可以参考一个已声明的工作流，把它的预设步骤编进待办。返回现在可以做的待办。只记录和提示，不执行，不授予权限。
```

`inputSchema.properties` 中 `action`、`workflow`、`steps` 整段替换，`steps` 后加 `remove`：

```yaml
    action:
      type: string
      enum:
        - open
        - revise
        - close
      description: open 开立；revise 增改待办、补充已有输入或改变条件；close 关闭。
    workflow:
      type: string
      minLength: 1
      maxLength: 196
      description: 开立时参考的已声明工作流 id，如 factor.development，重名时传所属包和本地名。
    steps:
      type: array
      minItems: 1
      maxItems: 20
      description: 待办。open 时按顺序写入；revise 时按 step 新增或替换，只能替换还没开始的或失败的待办。一个计划最多 20 条。
      items:
        type: object
        properties:
          step:
            type: string
            pattern: ^[a-z][a-z0-9_]{0,47}$
            description: 待办名：小写字母、数字、下划线。上报和 Run 标签都用它。
          title:
            type: string
            minLength: 1
            maxLength: 40
            description: 动宾短语，如“检查合理性”。显示在用户的流程面板上。
          description:
            type: string
            minLength: 1
            maxLength: 200
            description: 这条待办做什么、做到什么算完成。显示在用户的流程面板上，不写内部标识。
          presets:
            type: array
            maxItems: 20
            uniqueItems: true
            items:
              type: string
              pattern: ^[a-z][a-z0-9_]{0,47}$
            description: 包含的预设步骤名，来自参考的工作流。一个预设步骤只能放进一条未结束的待办。
          after:
            type: array
            maxItems: 19
            items:
              type: string
            description: 必须先完成的待办名。
        required:
          - step
          - title
          - description
        additionalProperties: false
    remove:
      type: array
      maxItems: 20
      uniqueItems: true
      items:
        type: string
        pattern: ^[a-z][a-z0-9_]{0,47}$
      description: revise 时移除的待办名。只能移除还没开始的待办。
```

`have`、`conditions` 的 `description` 末尾各加一句：

```text
只在参考了工作流时可用。
```

`outcome` 的 `description`：

```text
close 时的结局。还有待办没有完成、放弃或判为不需要时，只能是 abandoned。
```

`x-sesame.usage.inputs`：

```text
action=open：title 必填；workflow 和 steps 至少传一个。目标与已声明工作流相符时传 workflow 作参考（先用 workflow_status 看目录），steps 写待办 [{step,title,description,presets?,after?}]，presets 写这条待办包含的预设步骤。只传 workflow 时计划先没有待办，返回里的 reference 列出预设步骤，再用 revise 写待办。have 列出已具备的输入和核对后可复用的产物，写法与工作流定义相同，如 "ResearchRequest"、"SanityResult:pass"；工作流的外部输入必须在此声明。refs 给出产物的固定引用，conditions 打开条件步骤，如 {"user_requests_report": true}。已有活动计划时须 supersede=true。action=revise：steps 按待办名新增或替换，remove 移除还没开始的待办；也可以补充 have、refs 或改变 conditions，已完成的计划也可以这样重新打开。action=close：outcome 为 completed 或 abandoned，放弃时 note 必填。
```

`x-sesame.usage.limitations` 中的一条：

```text
原：- 目标产物齐全时计划自动完成，不需要再调用 close。
改：- 待办都已完成，并且参考工作流的目标已经达成（没有参考工作流时不看目标），计划自动完成。只做工作流的一部分时，做完后用 close 以 completed 结束。
```

另加一条：

```text
- 预设步骤是参考，不是必须照搬的清单。合并、拆分、不安排都可以；没有安排但已经可以做的，流程提示会一直列出。
```

## tools/workflow_step.yaml

`description` 与 `x-sesame.usage.purpose`：

```text
上报流程计划中一条待办的进展（开始、完成、失败或放弃），并立即取得新的流程提示。每完成一条待办就调用一次；后续该做什么以返回值为准。
```

`inputSchema.properties` 中改动的字段，`step` 后加 `presets`：

```yaml
    step:
      type: string
      pattern: ^[a-z][a-z0-9_]{0,47}$
      description: 当前计划里的待办名。
    presets:
      type: array
      maxItems: 20
      uniqueItems: true
      items:
        type: string
        pattern: ^[a-z][a-z0-9_]{0,47}$
      description: 这次实际完成了这条待办里的哪些预设步骤。done 时省略表示全部，failed 时省略表示都没完成。
    produced:
      type: array
      maxItems: 32
      items:
        type: string
        pattern: ^[A-Z][A-Za-z0-9]{0,63}(:[a-z][a-z0-9_]{0,31})?$
      description: 要带结果的产物："Name:outcome"。必须是这次完成的预设步骤声明的产物。
    runs:
      type: array
      maxItems: 16
      uniqueItems: true
      items:
        type: string
        minLength: 1
        maxLength: 190
      description: 执行这条待办的 Run id。
    fallback:
      type: string
      minLength: 1
      maxLength: 196
      description: 与 failed 一起使用：这条待办里某个预设步骤声明的回退工作流 id。
    note:
      type: string
      minLength: 1
      maxLength: 500
      description: 说明，显示在用户的流程面板上。done 时可以写一句结果；failed、skipped 必填，写原因。
```

`x-sesame.usage.inputs`：

```text
step 是当前计划里的待办名，status 为 started、done、failed 或 skipped。done 默认这条待办里的预设步骤全部完成；只完成了一部分时用 presets 列出完成的，没列出的回到预设参考。produced 只需列出要带结果的产物，如 ["SanityResult:fail"]，声明了结果取值的产物必须带结果。refs 登记产物的固定引用，供后续待办和短任务使用。runs 仅用于补挂未带标签的 Run。failed、skipped 必须写 note。待办里的预设步骤声明了回退工作流而自身无法完成时，用 status=failed 加 fallback（回退工作流 id）和 gap（交给回退工作流的缺口产物）。
```

`x-sesame.usage.limitations` 中的三条：

```text
原：- started 可以省略；委派 Run 之前先报 started，这一步会立刻显示为进行中，避免重复派发。对进行中的步骤再次上报 started 不会新开一轮，attention 会提示它已在进行。
改：- started 可以省略；委派 Run 之前先报 started，这条待办会立刻显示为进行中，避免重复派发。对进行中的待办再次上报 started 不会新开一轮，attention 会提示它已在进行。

原：- 依赖只用于推荐下一步，不拦截。对还没被推荐的步骤上报 started 或 done 会照常记录并标记为偏离，attention 列出缺什么；确有理由时在 note 里说明。
改：- 依赖只用于推荐下一步，不拦截。对还没被推荐的待办上报 started 或 done 会照常记录并标记为偏离，attention 列出缺什么；确有理由时在 note 里说明。

原：- 对已完成的步骤上报 started 即开启重做；其产物更新后，用过旧版本的下游产物自动失效。
改：- 对已完成的待办上报 started 即开启重做；它的产物更新后，用过旧版本的下游产物失效，相应的已完成待办回到待办。
```

## tools/workflow_status.yaml

`description` 与 `x-sesame.usage.purpose`：

```text
查看流程导航的当前位置：有活动计划时返回可以做、进行中、等待的待办，参考工作流里还没安排的预设步骤，以及下一步提示；没有活动计划时返回已安装插件声明的工作流目录。只读，不改变计划。
```

`full` 的 `description` 与 `x-sesame.usage.inputs` 中的同一句：

```text
为 true 时另外返回已完成、已放弃、不需要的待办和全部产物。
```

`x-sesame.usage.outputs`：

```text
流程提示：plan（id、标题、参考的工作流、目标、状态、进度）、ready（现在可以做的待办，各含标题、说明、可照抄的 task 标签，以及包含的预设步骤的输入及引用、对应的真实能力和产物）、running、waiting（缺什么、为什么）、reference（参考工作流里还没安排的预设步骤，标出依赖是否已齐）、attention、next。句子里的待办和预设步骤写成“标题（标识）”。没有活动计划时 plan 为 null，catalog 列出可参考的工作流（id、目标、所属插件、是否已加载）和各插件的工作流型能力入口。
```

## instructions.md

第一段的一句：

```text
原：并为主 Agent 提供流程导航工具：按各插件声明的产物依赖工作流记录计划，算出哪些步骤已经就绪，在每一步完成后给出新的流程提示。
改：并为主 Agent 提供流程导航工具：记录主 Agent 写的待办，可以参考各插件声明的产物依赖工作流，在每条待办完成后推荐接下来做什么。
```

“流程导航（仅主 Agent）”一节从首段到列表结束整段替换：

```text
实质任务先建立流程计划再动手：需要多个步骤、需要委派，或目标与某个已声明工作流相符（例如开发因子、开发策略）。日常问答和单步轻量请求直接完成，不建计划。

- 计划由你写的待办组成。每条待办有标题和说明，写这次要完成的事。插件声明的工作流是参考：它的预设步骤给出做法、输入、能力和依赖，你把它们编进待办，一条待办可以包含几个预设步骤；与这次任务无关的可以不安排。
- 开始前用 `workflow_status` 查看工作流目录。它列出已安装插件声明的工作流、所属插件以及该插件是否已加载。对照下方“可发现插件”清单，确认没有漏掉适用的插件或工作流，再用 `workflow_plan` 开立计划：目标与某个工作流相符时传 `workflow` 作参考，同时写待办；都不适用时只写待办。
- 流程提示里的 `ready` 是现在可以做的待办，互不依赖的可以并行。`waiting` 说明其余待办在等什么。`reference` 列出还没安排的预设步骤；依赖已齐的会在 `attention` 里提示，需要就加进待办。
- 每完成一条待办，立即用 `workflow_step` 上报产物、结果和成果引用，再按返回的新流程提示继续。检查类产物如实上报结果（如 `SanityResult:fail`），后续待办由它决定。
- 被完成通知唤醒、上下文经过压缩或不确定当前位置时，先调用 `workflow_status`，不凭记忆推进。
- 用 Run 执行某条待办时，把流程提示里它的 `task` 原样作为 `_task` 传入；经 `host_capabilities_invoke` 调用时放进 `task`。它只用来识别待办，不改变任务内容。
- 向用户说明进度时用待办的标题和说明，不念待办名、产物标识和 Run 编号。
- 计划是工作记录，不是授权。它不增加工具、数据或交易权限，也不能代替真实的 Run 结果、评价证据和报告交付。
```

其后一段中的“步骤”改为“待办”：

```text
工作流只由主 Agent 掌握。委派时把待办拆成短任务交给子 Agent：写明这条待办的目标、已有输入及其固定引用、完成判据和所需能力；不转交工作流定义或计划，不要求它判断或推进后续待办。同一条待办同一时间只交给一个执行者；需要并行时，拆成不同的待办，或拆成同一条待办下互不重叠的短任务，由主 Agent 汇总后上报一次。子 Agent 交回结果后，由主 Agent 核对并上报。
```

## skills/coordinate-research/SKILL.md

第 2 节从首段到第 6 条，以及其后的委派段落替换：

```text
流程导航只由主 Agent 使用。多步骤、需要委派或目标与某个已声明工作流相符的任务，按下面的顺序推进；日常问答和单步轻量请求跳过本节。

1. **看目录**：调用 `workflow_status`。没有活动计划时它返回工作流目录：各插件声明的产物依赖工作流（id、目标、所属插件、是否已加载）和工作流型能力入口。所属插件未加载的，先用 plugin_read 读它的提示与方法，再用 plugin_load 加载。
2. **写待办并开立计划**：`workflow_plan({action:"open", …})`。待办写这次要完成的事，每条给出标题和说明。目标与已声明工作流相符时传 `workflow` 作参考，把它的预设步骤按这次的需要编进待办：关系紧密的可以合在一条，用不到的不安排，工作流没有覆盖的事（如向用户汇报）用 `after` 接在后面。不确定怎么编时可以只传 `workflow` 开立，看返回的 `reference` 再用 `revise` 写待办。`have` 列出已经具备的输入和核对后可复用的产物，`refs` 给出它们的固定引用，`conditions` 写明用户是否要求了条件步骤（如报告）。
3. **做可以开始的待办**：流程提示的 `ready` 列出现在可以做的待办，以及其中每个预设步骤需要的输入及引用、建议使用的真实能力和产出。互不依赖的待办并行安排。自己完成或委派均可；用 Run 执行时把该待办的 `task` 作为 `_task` 传入，本体会记录 Run 起止；仅在补挂未带标签的 Run 时传 runs。
4. **上报并取得下一步**：每完成一条待办立即 `workflow_step({step, status:"done", produced, refs})`，只完成了其中一部分预设步骤时用 `presets` 列出。返回值就是新的流程提示，按它继续，不凭记忆排后续顺序。`attention` 提示有依赖已齐但没安排的预设步骤时，判断这次是否需要，需要就加进待办。
5. **处理分支**：检查未通过、决定为修订或拒绝、待办失败时，流程提示会说明被什么阻断、哪些待办可以重做或需要重试。重做先上报 `started`；确定不做的待办上报 `skipped` 并说明原因；预设步骤声明了回退工作流而本身无法完成时，用 `fallback` 进入回退计划，写好它的待办，完成后自动回到原计划。
6. **收束**：待办全部完成、参考工作流的目标也已达成时，计划自动完成；只做工作流的一部分时，做完后用 `workflow_plan({action:"close", outcome:"completed"})` 结束。按第 6 节核对成果与报告再向用户汇报。中途改变目标或放弃时用 `close` 如实关闭。

委派待办时只给子 Agent 这条待办的短任务：目标、输入及固定引用、完成判据、所需能力和报告绑定。不转交工作流定义或计划，不让它决定后续待办；同一条待办不同时交给两个执行者。一条待办工作量大时，拆成互不重叠的几个短任务，共用同一个 `_task`，全部交回后由主 Agent 汇总上报一次。
```

## messages.yaml

改动和新增的模板如下，其余不动。变量 `{step}`、`{steps}`、`{ready}`、`{running}`、`{failed}`、`{rework}` 现在指待办，`{presets}` 指预设步骤，都按“标题（标识）”填入。以 Run 开头、步骤放在括号里的三条会出现括号嵌套，一并改写。

```yaml
attention.adhoc-workflows: 已安装的插件声明了工作流 {workflows}。目标与其中之一相符时，参考它重新开立（supersede），已写的待办可以照搬。
attention.released: '{step} 完成时没有包含 {presets}，它们已回到预设参考。'
attention.run-error: '{step} 的 Run {run} 以 {status} 结束并带有错误。读取 run.error 后决定重试或上报 failed。'
attention.run-unreported: '{step} 的 Run {run} 已结束（{status}），这条待办还没上报。'
attention.unarranged: 预设步骤 {presets} 的依赖已齐，还没有安排进待办。需要就用 workflow_plan 的 revise 加进待办；这次用不到可以不安排。
error.close_incomplete.fix: 完成或放弃这些待办，或以 abandoned 关闭并说明原因。
error.close_incomplete.message: 还有待办没有结束：{steps}。
error.fallback_undeclared.fix: 这条待办里的预设步骤声明的回退：{declared}。没有声明时上报 failed 并说明原因。
error.invalid_definition.fix: 这是插件内容的问题，无法通过调整调用解决；不参考这个工作流，只写待办开立计划，并向用户说明该工作流定义有误。
error.invalid_plan.fix: 待办名不能重复；after 只能引用本计划里的待办，不能成环；被 after 引用的待办不能移除；一个计划最多 20 条待办。
error.invalid_plan.message: 计划无效：{detail}。
error.no_reference.fix: 只用 after 安排先后；需要预设流程时参考工作流重新开立（supersede）。
error.no_reference.message: 这个计划没有参考工作流，不能使用 {field}。
error.open_requires_one.fix: 目标与已声明工作流相符时传 workflow 作参考，可以同时写待办；都不适用时只传 steps。
error.open_requires_one.message: 开立计划需要 workflow 或 steps，至少一个。
error.preset_inactive.fix: 用户要求时先在 conditions 里打开 {condition}。
error.preset_inactive.message: 预设步骤 {preset} 的条件 {condition} 没有打开。
error.preset_taken.fix: 一个预设步骤只放进一条未结束的待办。先从那条待办里去掉它，或者把两条待办合并。
error.preset_taken.message: 预设步骤 {preset} 已在待办 {step} 里。
error.todo_locked.fix: 要再做一次就对它上报 started；要做别的事就另写一条待办。
error.todo_locked.message: 待办 {step} 已开始或已完成，不能替换或移除。
error.unknown_preset.fix: 最接近的是 {suggestion}。可用的预设步骤：{presets}。
error.unknown_preset.message: '{preset} 不是 {scope} 的预设步骤。'
error.unknown_step.fix: 最接近的是 {suggestion}。本计划的待办：{steps}。
error.unknown_step.message: 当前计划没有待办 {step}。
error.unknown_workflow.fix: 可用的工作流：{workflows}。都不适用时不传 workflow，只写待办。
next.arrange: 没有可以做的待办。预设步骤 {presets} 的依赖已齐：需要就用 workflow_plan 的 revise 加进待办；不需要时用 close 结束计划。
next.catalog: 目标与上列某个工作流相符时，开立时传 workflow 参考它；都不适用时只写待办。
next.catalog-empty: 没有活动计划，也没有插件声明工作流。用 workflow_plan 的 steps 写待办开立计划。
next.completed: 计划已完成。核对成果与报告后向用户汇报。
next.fallback: 已为 {step} 开立回退计划，参考 {workflow}。参照 reference 写它的待办；它完成后回到原计划。
next.opened: 计划已开立。现在可执行 {ready}。每完成一条待办用 workflow_step 上报。
next.opened-empty: 计划已开立，参考 {workflow}，还没有待办。参照 reference 里的预设步骤用 workflow_plan 的 revise 写待办，一条待办可以包含几个预设步骤。
next.unreported: '{step} 的 Run {run} 已结束。读取它的输出后用 workflow_step 上报这条待办。'
waiting.unarranged: 需要先安排预设步骤 {presets}
```

`next.blocked` 中“检查可重做步骤 {rework}”改为“检查可重做的待办 {rework}”。
