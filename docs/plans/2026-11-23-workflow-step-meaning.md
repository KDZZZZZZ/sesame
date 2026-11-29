# 流程计划：Agent 写待办，预设步骤作参考

日期：2026-11-23。接续[迁移计划第 4 节](2026-11-22-sesame-plugin-protocol-migration.md)。本文给出规则、接口和文字，实现由他人完成。文字草稿在 [2026-11-23-workflow-step-meaning-prompts](2026-11-23-workflow-step-meaning-prompts/)。

本文取代同一文件的上一版。上一版要求预设步骤必填说明，产物和结果取值也要带文字。按用户 2026-11-23 的意见撤回：预设步骤的字段和逻辑不改，每一步的自然语言含义由 Agent 写的待办承担。上一版的四份工作流定义草稿已删除。

## 1. 模型

计划由主 Agent 写的待办组成。待办是这次要完成的事，每条有标题和说明。插件预设的工作流只作编排时的参考：Agent 把预设步骤编进待办，一条待办可以包含几个预设步骤，也可以一个都不包含。预设步骤的依赖用来推荐接下来做哪条待办，不拦截。

| | 待办 | 预设步骤 |
| --- | --- | --- |
| 谁写 | 主 Agent，开立和调整计划时 | 插件作者，写在 `workflows/<id>.yaml` |
| 字段 | 名称、标题、说明、包含的预设步骤、`after` | 不变：`title`、`hint`、`requires`、`uses`、`produces` 等 |
| 作用 | 计划本身：面板显示、上报、Run 标签和轨迹都以待办为单位 | 参考：算出哪条待办可以开始，指出还没安排的预设步骤 |

规则：

1. 计划可以参考一个已声明的工作流，也可以不参考。不参考时，待办之间只靠 `after` 排先后。
2. 一个预设步骤同时只能在一条未结束的待办里。已完成的待办保留它包含过的预设步骤。
3. 没有安排的预设步骤不算错误。流程提示会列出它们，并单独指出依赖已齐的，由 Agent 决定加不加进待办。
4. 预设步骤的进度随待办上报记录。待办完成时，它包含的预设步骤按依赖顺序记为完成。就绪计算、结果、重做与过期、回退都沿用现有逻辑。

因子开发的一种编排：11 个预设步骤编成 8 条待办，“登记合格因子”暂不安排。

| 待办 | 标题 | 包含的预设步骤 |
| --- | --- | --- |
| `goal` | 明确研究目标 | `research_spec` |
| `prep` | 准备数据和搜索范围 | `data`、`search_space` |
| `make` | 提出并计算候选因子 | `propose`、`compute` |
| `check` | 检查合理性 | `sanity_check` |
| `evaluate` | 评价有效性和稳健性 | `effectiveness`、`robustness` |
| `redund` | 评价冗余度 | `redundancy` |
| `decide` | 决定是否采用 | `decide` |
| `tell` | 向用户汇报结论 | 无；`after: [decide]` |

## 2. 现状

| # | 现状 | 证据 |
| --- | --- | --- |
| 1 | 计划的步骤就是预设步骤。用工作流开立时整份照搬，Agent 不能合并、拆分，也不能补充自己的步骤。临时计划和工作流只能二选一，同时传会报错。 | [开立](../../../mt5agent/modules/agent/workflow-ledger.js#L156)、[参数](../../plugins/api-v1/packages/orchestration/tools/workflow_plan.yaml#L23) |
| 2 | 临时计划的步骤只有 `title`，上限 120 字，同时充当名称和说明。 | [参数](../../plugins/api-v1/packages/orchestration/tools/workflow_plan.yaml#L36)、[转换](../../plugins/protocol/workflow/resolver.mjs#L734) |
| 3 | 给 Agent 的流程提示里，只有 `ready` 的条目带标题。`next`、`attention`、`waiting` 的句子只有标识。 | [返回结构](../../../mt5agent/modules/agent/workflow-view.js#L140)、[句子模板](../../plugins/api-v1/packages/orchestration/messages.yaml) |
| 4 | 面板的等待原因是产物标识拼接起来的，例如“FactorDecision:accept、EffectivenessEvidence、RobustnessEvidence”。步骤按依赖层级排序。 | [拼接](../../../mt5agent/modules/agent/workflow-view.js#L204)、[排序](../../../mt5agent/modules/frontend/src/features/conversation/workflow-plan.tsx#L51) |
| 5 | 已经不在通往目标路径上的步骤一直显示“等待”，没有原因。已运行：因子被决定放弃后，“冗余度评价”一直停在等待。 | [状态判定](../../../mt5agent/modules/agent/workflow-view.js#L196) |
| 6 | 接口契约里的步骤对象没有 `title`，又不允许额外字段，而路由实际返回了 `title`。 | [契约](../../../mt5agent/docs/openapi.yaml#L7573)、[投影](../../../mt5agent/modules/agent/workflow-plan.js#L18) |

收起条、单一列表和浮层已在工作区按上一版改好，本版沿用。

## 3. 计划与待办

### 3.1 待办

| 字段 | 规则 |
| --- | --- |
| `step` | 待办名：小写字母、数字、下划线，在计划内唯一。上报和 Run 标签都用它。 |
| `title` | 必填，不超过 40 字，用动宾短语。显示在面板上。 |
| `description` | 必填，不超过 200 字：这条待办做什么、做到什么算完成。 |
| `presets` | 可选：包含的预设步骤名。只有参考了工作流时才能写。 |
| `after` | 可选：必须先完成的待办。 |

一个计划最多 20 条待办。

### 3.2 开立、调整与关闭（`workflow_plan`）

| 操作 | 规则 |
| --- | --- |
| `open` | `title` 必填。`workflow`（参考的工作流）和 `steps`（待办）至少传一个。只传 `workflow` 时，计划先没有待办，返回里附预设参考，Agent 再用 `revise` 写待办。`have`、`refs`、`conditions` 只在参考了工作流时可用，含义不变。 |
| `revise` | `steps` 按待办名新增或替换：新名字追加到末尾，已有名字整条替换，只能替换还没开始的或失败的待办。`remove` 移除还没开始的待办。`have`、`refs`、`conditions` 含义不变。已完成的计划因此又有可做的事时，回到进行中。 |
| `close` | 待办都已完成、放弃或不需要时，才能以 `completed` 关闭；否则只能以 `abandoned` 关闭，`note` 必填。 |

出错时计划不变，流程提示照常返回。以下情况报错：

- `presets` 里的名字不是参考工作流的步骤；`when` 条件为假的步骤（报错时指出条件名）；本计划已经放弃的步骤。
- 同一个预设步骤出现在两条未结束的待办里。报错时指出它已在哪条待办。
- 没有参考工作流，却写了 `presets`、`have` 或 `conditions`。
- `after` 引用了本计划以外的待办，或者成环；要移除的待办还在别的待办的 `after` 里。

### 3.3 上报（`workflow_step`）

`step` 是待办名。新增可选参数 `presets`，写这次实际完成了这条待办里的哪些预设步骤。

| 上报 | 待办 | 预设步骤 |
| --- | --- | --- |
| `started` | 进行中。已完成或失败的待办进入下一轮 | 不变 |
| `done` | 完成 | `presets` 省略时为全部。按依赖顺序逐个记为完成；记录时已是完成状态的，先记开始再记完成，即重做。没列出的移出这条待办，回到未安排 |
| `failed` | 失败，可以重试 | `presets` 省略时为都没完成。列出的记为完成。带 `fallback` 时，声明它的那个预设步骤按现有规则进入回退。其余不变，仍属于这条待办 |
| `skipped` | 放弃 | 其中还没完成的记为放弃，说明同 `note` |

- `produced` 写这次完成的预设步骤里要带结果的产物，规则不变：声明了结果取值的产物必须带结果。
- `note`：`done` 时可以写一句结果，`failed`、`skipped` 时必须写原因。会显示在面板上。
- 偏离：待办还不能开始时就上报 `started` 或 `done`，照常记录并标为偏离，`attention` 说明缺什么。逐个记录预设步骤时，现有逻辑判出的偏离也算在这条待办上。

### 3.4 推荐

待办的状态按下表从上往下判断，取第一个成立的：

| 状态 | 条件 |
| --- | --- |
| `running`、`done`、`failed`、`skipped` | 上报过的状态 |
| `waiting` | `after` 里还有待办没完成 |
| `not_needed` | 包含预设步骤，其中还没完成的都已不在通往目标的路径上（全部完成也算） |
| `ready` | 假设它包含的未完成预设步骤按依赖顺序逐个完成，现有就绪计算判定其中没有一步偏离。带结果的产物，取同一待办里下游步骤需要的值 |
| `waiting` | 其余情况。原因取自第一个会偏离的预设步骤缺的产物 |

“通往目标的路径”就是现有就绪计算里的必要步骤。

等待原因：

| 所缺产物的情况 | 原因 |
| --- | --- |
| 生产步骤在一条未结束的待办里 | 等那条待办 |
| 生产步骤不在任何未结束的待办里 | 需要未安排的预设步骤 |
| 没有生产步骤 | 外部输入 |
| 产物已有，结果不符 | 结果不符，指出给出结果的待办 |
| 生产步骤已放弃 | 放弃 |
| 待办里的预设步骤在等回退计划 | 回退 |

预设参考列出参考工作流里还没安排的预设步骤：还没完成、不在任何未结束的待办里、并且在通往目标的路径上。现有就绪计算判为可做的，标为依赖已齐。

计划状态同样从上往下判断：

| # | 条件 | 状态 |
| --- | --- | --- |
| 1 | 有待办可以开始、正在进行或失败待重试 | `active` |
| 2 | 参考了工作流，并且还没有待办，或有依赖已齐但未安排的预设步骤 | `active` |
| 3 | 有待办在等外部输入，或预设流程缺外部输入 | `needs_input` |
| 4 | 有待办被结果不符或放弃挡住，或预设流程的目标暂时达不到 | `blocked` |
| 5 | 待办都已完成、放弃或不需要，并且没有参考工作流，或参考工作流的目标已经达成 | `completed` |
| 6 | 其余 | `active` |

只做工作流的一部分时，待办做完后计划会停在第 2 或第 6 行，由 Agent 用 `close` 以 `completed` 结束。

### 3.5 重做、过期、复用与回退

这些都沿用现有逻辑，只补上与待办的对应：

- **重做**：对已完成的待办上报 `started`，待办进入下一轮；完成时，它的预设步骤按 3.3 重做。
- **过期**：上游产物更新会让预设步骤回到待办。这时包含该步骤的已完成待办也回到待办，进入下一轮，`attention` 列出这些待办。
- **复用**：`have` 让预设步骤记为已完成（现有逻辑），只包含这些步骤的待办变成“不需要”。
- **回退**：待办上报 `failed` 并带 `fallback`、`gap` 时，开立回退计划。它参考回退工作流，`have` 是缺口产物，开立时没有待办，由 Agent 来写。回退计划完成或关闭后回到原计划，原来的待办和声明回退的那个预设步骤进入下一轮。

### 3.6 Run 标签、事件与存储

- Run 标签里的 `step` 是待办名，轮次是待办的轮次。子 Run 继承父 Run 的标签；同一条待办同一时间只能有一条未结束的 Run，沿用现有校验。
- 事件 `workflow_event` 增加 `presets`：这次上报记为完成、放弃或进入回退的预设步骤。
- 计划记录增加有序的 `todos`，内容是 3.1 的字段，加上状态、轮次、Run、说明、偏离和起止时间。`steps`、`artifacts` 仍记录预设步骤，没有参考工作流时为空。
- 待办的计算写成纯函数，放在协议库新文件 `workflow/todos.mjs`。它只调用就绪计算已经导出的函数（`reportStep`、`resolve`、`layersOf`、`requirementAvailable`、`resumeAfterChild`、`createPlanState`、`revisePlan`），不修改这些函数。临时计划用的 `adhocDefinition` 删除。

## 4. 给主 Agent 的流程提示

`make` 完成后的返回：

```json
{
  "accepted": true,
  "plan": {"id": "p4k7m2x9qa", "title": "BTC 4h 动量因子开发", "workflow": "factor.development", "goal": "QualifiedFactor", "status": "active", "progress": {"done": 3, "total": 8}},
  "ready": [
    {
      "step": "check", "title": "检查合理性", "description": "检查因子值的缺失、未来数据和计算异常，给出通过或未通过。",
      "iteration": 0, "task": {"step": "check"},
      "presets": [
        {"step": "sanity_check", "title": "合理性检查", "hint": "检查缺失值、未来函数与计算异常。",
         "inputs": ["FactorExpression", "FactorValues", "ResearchData"], "refs": {"FactorValues": "run_7b1e…:valuesRef"},
         "produces": ["SanityResult"], "outcomes": {"SanityResult": ["pass", "fail"]}}
      ]
    },
    {
      "step": "redund", "title": "评价冗余度", "description": "和因子库里已有的因子比较相关性，判断是否重复。",
      "iteration": 0, "task": {"step": "redund"},
      "presets": [
        {"step": "redundancy", "title": "冗余度评价", "inputs": ["FactorValues"],
         "uses": [{"id": "sesame/auto-factor-mining:tool/factor_library", "available": true, "loaded": true}], "produces": ["RedundancyEvidence"]}
      ]
    }
  ],
  "running": [],
  "waiting": [
    {"step": "evaluate", "title": "评价有效性和稳健性", "missing": ["SanityResult:pass"], "reason": "等待 检查合理性（check）"},
    {"step": "decide", "title": "决定是否采用", "missing": ["SanityResult"], "reason": "等待 检查合理性（check）"},
    {"step": "tell", "title": "向用户汇报结论", "reason": "等待 决定是否采用（decide）"}
  ],
  "reference": {
    "workflow": {"id": "factor.development", "title": "因子开发"},
    "unarranged": [
      {"step": "register", "title": "登记合格因子", "ready": false,
       "inputs": ["FactorDecision:accept", "FactorExpression", "EffectivenessEvidence", "RobustnessEvidence"], "produces": ["QualifiedFactor"]}
    ]
  },
  "attention": [],
  "next": "检查合理性（check）、评价冗余度（redund）互不依赖，可以并行，完成后分别上报。"
}
```

| 位置 | 内容 |
| --- | --- |
| `ready` | 现在可以做的待办，各带标题、说明和可以照抄的 `task`。包含预设步骤的，`presets` 列出每个预设步骤的输入与引用、对应的真实能力、产物和结果取值，写法和现在的 `ready` 条目相同。 |
| `running`、`waiting`、`failed` | 待办，各条带 `title`。 |
| `reference` | 参考的工作流，以及其中还没安排的预设步骤，条目写法同上，另加 `ready` 表示依赖是否已齐。没有参考工作流时省略。 |
| `full: true` | 另外返回已完成、已放弃、不需要的待办，以及全部产物。 |

句子里的待办和预设步骤写成“标题（标识）”，产物和结果取值仍写标识。`error` 只写标识。

`next` 的判断顺序与现在相同，“步骤”改为“待办”。新增两种情况：开立后还没有待办时，提示参照 `reference` 写待办；没有可做的待办、但有依赖已齐的未安排预设步骤时，提示加进待办，或者关闭计划。

`attention` 新增两种：

- `unarranged`：依赖已齐的未安排预设步骤。每次返回都会提示，直到被安排或计划结束。
- `released`：只完成一部分时，被移出待办的预设步骤。

## 5. 给用户的面板

### 5.1 接口

`GET /conversations/{id}/workflow-plan` 返回的 `plan`：

```ts
interface WorkflowPlan {
  id: string
  title: string                                    // 任务标题
  workflow: { id: string; title: string } | null   // 参考的工作流
  status: 'active' | 'needs_input' | 'blocked' | 'completed'
  progress: { done: number; total: number }        // 已完成的待办数 / 待办总数（不含已放弃和不需要的）
  parent?: { title: string; step: string }         // 回退计划：父计划的任务标题、父待办的标题
  updatedAt: number
  steps: Todo[]                                    // 待办，按 Agent 写的顺序
  unarranged: string[]                             // 预设参考里还没安排的步骤的标题
}

interface Todo {
  step: string                                     // 待办名，只作 key
  title: string
  description: string
  state: 'ready' | 'running' | 'waiting' | 'done' | 'failed' | 'skipped' | 'not_needed'
  iteration: number
  note?: string                                    // 最近一次上报的说明
  reason?: Reason                                  // waiting 时
  presets: string[]                                // 包含的预设步骤的标题
  runs: { id: string; status: string; title?: string }[]   // title 取 Run 的任务标题
  startedAt?: number
  endedAt?: number
}

interface Reason {
  kind: 'wait' | 'external' | 'outcome' | 'skipped' | 'fallback'
  steps?: string[]                                 // wait、outcome、skipped：相关待办的标题
  presets?: string[]                               // wait：需要的未安排预设步骤的标题
  workflow?: string                                // fallback：回退工作流的标题
}
```

- 去掉 `goal`、`layer`、`requires`、`produces` 和字符串形式的 `waiting`。
- `note` 进入接口。上一版不让自由文本进面板，但现在待办的标题和说明本身就是 Agent 写的文字，上报说明也属同一类，所以放开。[账本测试](../../../mt5agent/tests/workflow-plan.test.js#L41)里“备注不出现”的断言要相应改为“备注出现在这条待办上”。
- 契约 [openapi.yaml](../../../mt5agent/docs/openapi.yaml#L7537) 同步改写。

### 5.2 显示

效果图在 [panel/](2026-11-23-workflow-step-meaning-prompts/panel/)：`panel-light.png`、`panel-dark.png` 是默认展开的样子，`panel-expanded-light.png` 展开了已完成组和一条等待中的待办，`before-light.png` 是改版前。`panel-mock.js` 是生成效果图的原型，它把下面的结构和样式注入运行中的应用，用的是应用自己的颜色变量。它只作视觉参考，不进代码。

**收起条。** 文字仍是“任务标题 · 位置 · 完成数/总数”，位置按现有顺序判断，另加一种情况：参考了工作流，且还没有待办，或没有可做的待办而有依赖已齐的未安排预设步骤，显示“待安排” / “Needs planning”。

- 原来的列表图标换成 16px 的进度环，按完成数/总数画弧，弧用 `--success`。计划完成时换成 `CircleCheck`；目标暂不可达或等待输入时换成 `CircleAlert`，颜色用 `--warning`。
- 任务标题加粗；位置用 `--muted`，其中的状态词（“进行中”“可开始”）用 `--brand-primary`；计数用等宽数字。
- 浮层打开时，收起条加 `--border-strong` 边框，背景改为 `--overlay`，看上去和浮层连成一体。

**浮层。** 宽 `min(400px, 100vw - 24px)`，高不超过 `min(62dvh, 480px)`。圆角 `--radius-card`，背景 `--overlay`，边框 `--border-strong`，阴影 `--overlay-shadow`。

- **标题区**：第一行是任务标题（14px，600，单行省略），收起按钮在同一行垂直居中（28px，图标 16px，平时 `--muted`，悬停变深）。第二行是 12px 的弱化说明，依次拼接“参考：{工作流标题}”、回退计划的“为「{父计划}」的「{父待办}」补齐”、“已完成 {done}/{total}”，中间用“ · ”隔开，没有的项省略。第三行是分段进度条：每条待办一段，高 4px、间距 3px、圆角 2px。颜色：完成 `--success`，进行中 `--brand-primary`，可开始用 35% 的 `--brand-primary`，失败 `--danger`，放弃和不需要用斜纹，其余用 10% 的前景色。进度条 `aria-hidden`，数字由第二行给出。
- **列表**：标题区下方一条 `--separator`，下面只有一个列表，按 Agent 写的顺序排列。去掉三行摘要、“计划详情”折叠和浏览器自带的 ▶ 三角。
  - 连续两条及以上已完成的待办合成一行“已完成 {n} 项 · 最近：{最近完成的标题}”，用完成图标；点开后在原位置逐条列出。只有一条已完成时不合并。
  - 每条待办一行，整行是一个按钮（`aria-expanded`、`aria-controls`），最小高度 34px，圆角 8px，悬停时铺 5% 的前景色。从左到右：状态图标（16px）、标题（单行省略）、右侧状态文字（12px），重做过的在状态文字前加“第 N 轮”小标签，最右是 14px 的展开箭头，展开时转 180°。
  - 状态图标用 lucide：完成 `CircleCheck`（`--success`）；进行中 `LoaderCircle`（`--brand-primary`，匀速旋转，`prefers-reduced-motion` 时停转）；可开始 `CircleDot`（`--brand-primary`）；等待 `CircleDashed`（`--subtle`）；失败 `CircleAlert`（`--danger`）；放弃和不需要 `CircleMinus`（`--subtle`）。
  - 文字层次：进行中、可开始、失败的标题用 600；完成和不需要的标题用 `--muted`；放弃的标题另加删除线。状态文字平时用 `--muted`，进行中和可开始用 `--brand-primary`，失败用 `--danger`。
  - 进行中和失败的待办默认展开，并铺 6% 的 `--brand-primary` 作为“当前”底色；其余默认收起。展开动画沿用 `index.css` 里的 `.t-acc` 手风琴。
  - 展开后的内容与标题左对齐（左缩进 36px），间距 6px，字号 12.5px，依次是：
    1. 说明，用 78% 的前景色。
    2. 上报说明 `note`，左侧 2px `--border-strong` 竖线。
    3. 等待原因，用 `--muted`。
    4. 包含的预设步骤，每个是一枚小胶囊（11.5px，1px `--border` 边框，全圆角）。
    5. 子任务，每个是一张小卡片：状态圆点、“{任务标题}”（没有时写“子任务 N”）、右侧状态文字、`ArrowUpRight` 图标。卡片带 1px `--border` 边框，圆角 8px，悬停时边框加深。点击打开 Run，与现在相同。
- **底部**：有未安排的预设步骤时，列表末尾加一条虚线分隔，下面是 12px 弱化文字“预设流程还有 {n} 步未安排：{标题}”，不配图标，以免被当成按钮。

保留类名 `.workflow-plan-bar`、`.workflow-plan-steps`（滚动区）、`.workflow-plan-close`，界面测试靠它们定位。[界面测试](../../../mt5agent/tests/workflow-plan-ui.cjs)里依赖旧结构的断言要改：

- 去掉对 `dl`、`li summary` 和“计划详情”的断言，改为按待办标题取行按钮，点开后断言能看到说明和上报说明。
- 20 条待办的计划在完成第 1 条后，不点任何东西就能看到第 2 条和“可开始”。
- 再完成第 2 条，断言出现“已完成 2 项”，点开后能看到两条完成的待办。
- 进行中的待办默认展开，子任务卡片可以点开 Run。
- 面板文字里不出现待办名、产物标识和 Run 编号；收起按钮在滚动后仍可点击；Escape 收起后焦点回到收起条。

| 状态 | 中文 | English |
| --- | --- | --- |
| `ready` | 可开始 | Ready |
| `running` | 进行中 | Running |
| `waiting` | 等待 | Waiting |
| `done` | 完成 | Done |
| `failed` | 失败，可重试 | Failed, can retry |
| `skipped` | 已放弃 | Skipped |
| `not_needed` | 不需要 | Not needed |

| 原因 | 中文 | English |
| --- | --- | --- |
| `wait`，有待办 | 等待「{待办}」完成 | Waiting for "{steps}" |
| `wait`，有预设步骤 | 需要先安排：{预设步骤} | Needs planning first: {presets} |
| `external` | 需要外部输入 | Needs input |
| `outcome` | 「{待办}」的结果不满足这一步的要求；没有待办时写“已有结果不满足这一步的要求” | The result of "{steps}" does not meet this step's requirement |
| `skipped` | 「{待办}」已放弃，这一步无法进行 | "{steps}" was skipped; this step cannot run |
| `fallback` | 正在通过「{工作流}」补齐 | Being completed through "{workflow}" |

`wait` 同时有待办和预设步骤时，两句用分号连接。

长计划从聊天输入框上方的摘要按钮打开浮层。摘要和输入框保持原位，只有列表滚动。浮层标题栏始终有可见、可点击的收起按钮；按 Escape 收起后，键盘焦点回到摘要按钮。收起和重新打开只改变显示状态。

## 6. 轨迹

[Phoenix 集成](../../../phoenix/integrations/sesame/)按步骤组织执行记录。步骤现在指待办：

- [plan_source.py](../../../phoenix/integrations/sesame/plan_source.py) 读取计划的 `todos`。一条待办的能力标签，取它包含的预设步骤的 `uses` 合在一起。
- [step_trajectory.py](../../../phoenix/integrations/sesame/step_trajectory.py) 仍按（计划，待办，轮次）组织执行记录，每条记录带上 `presets`。按预设步骤比较的摘要只用恰好包含一个预设步骤的执行；包含多个的标为 `grouped`，和 `merged` 一样不参加比较。
- 不参考工作流的计划，工作流 id 仍记为 `adhoc`。

## 7. 文字草稿

在 [2026-11-23-workflow-step-meaning-prompts](2026-11-23-workflow-step-meaning-prompts/)：

- [orchestration-texts.md](2026-11-23-workflow-step-meaning-prompts/orchestration-texts.md)：三个工具的说明、`plugin.yaml` 描述、指引、技能和句子模板要改的段落。
- [workflow-navigation.md](2026-11-23-workflow-step-meaning-prompts/workflow-navigation.md)：参考页全文，整页替换。

四份工作流定义不改。

## 8. 落地顺序与证据

1. **协议库。** 新增 `workflow/todos.mjs` 及测试，同步到宿主副本；删除 `adhocDefinition`。证据：用因子开发和第 1 节的编排跑通下列场景，并且原有的场景测试和性质测试照常通过：
   - 开立后只有 `goal` 可开始；`goal` 完成后 `prep` 可开始，`make` 等 `prep`。
   - `make` 可开始时，它的两个预设步骤依次完成，不判偏离。
   - `check` 上报 `SanityResult:fail`：`evaluate` 等待，原因是 `check` 的结果不符；`decide` 可开始。
   - 接着 `decide` 上报 `FactorDecision:reject`：`redund` 变为不需要；剩下的待办做完后计划为 `blocked`。
   - 另一路：`check` 通过后，`evaluate` 只完成 `effectiveness`。`robustness` 回到未安排，`attention` 有 `unarranged`，`decide` 的原因含这个预设步骤。
   - 重做 `make`：用过旧公式的已完成待办回到待办，进入下一轮。
   - `decide` 上报 `accept`：`register` 依赖已齐、未安排，计划为 `active`，`next` 提示安排。
   - 不参考工作流、只用 `after` 的计划。
   - 3.2 列出的每种错误。
   - 性质测试：任何时刻，每个必要且未完成的预设步骤，要么在一条未结束的待办里，要么出现在预设参考里。
2. **宿主账本与流程提示。** 改 [workflow-ledger.js](../../../mt5agent/modules/agent/workflow-ledger.js)（开立、调整、上报、Run 标签、事件）和 [workflow-view.js](../../../mt5agent/modules/agent/workflow-view.js)。证据：[账本测试](../../../mt5agent/tests/workflow-plan.test.js)改为参考工作流开立、写待办、上报、给 Run 打待办标签；事件带 `presets`；句子里的待办和预设步骤写成“标题（标识）”。
3. **面板接口。** 改看板函数、[投影](../../../mt5agent/modules/agent/workflow-plan.js)和契约。证据：契约对照测试通过；在第 1 步“合理性未通过、决定放弃”的情形下，接口返回 `blocked`，`redund` 为 `not_needed`，`check` 带上报说明，`unarranged` 为“登记合格因子”。
4. **前端。** 改 [workflow-plan.tsx](../../../mt5agent/modules/frontend/src/features/conversation/workflow-plan.tsx)、样式和类型。证据：[界面测试](../../../mt5agent/tests/workflow-plan-ui.cjs)照常通过，现有的 20 条待办计划给每条补上 `description`；另开一个参考工作流的计划，断言面板显示“包含：…”和未安排那一行，且面板文字里没有待办名、产物标识和 Run 编号。
5. **轨迹。** 按第 6 节改两个文件。证据：现有测试通过；新增一条包含两个预设步骤的待办，生成的记录标为 `grouped`。
6. **文字、锁与清单。** 按第 7 节替换文字，重新生成 `orchestration` 的接口锁、清单和官方锁，按版本规则升版本。

## 9. 未纳入

- **拼错的产物名会变成外部输入。** 上一版第 4 条，已运行确认。它属于预设定义的校验逻辑，按“预设逻辑不改”留在本方案之外。
- **产物和结果取值的文字。** 面板改用待办的说明和上报说明，不再需要。
- **一个计划参考多个工作流。** 跨工作流仍然通过回退计划。
- **工作流的 `description`。** 仍然没有地方读取，现有两份写的是复用提醒。
- **多语言和工具标题。** 待办文字使用 Agent 写的语言；三个导航工具的 `title` 仍等于工具名。
