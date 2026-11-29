# 插件开发与循环优化基础设施：设计

日期：2026-11-21。状态：设计稿，未实施。不以现有代码为前提；宿主相关的差异全部收在第 12 节的适配契约里。

## 1. 目标

让任何一个插件走完并反复走这条循环，每一环的输入输出都是有格式的记录：

```
需求 → 构建 → 运行 → 评价 → 归因 → 修改 → 验证 → 运行 → …
```

基本立场：插件分两层。

| 层 | 内容 | 地位 |
| --- | --- | --- |
| 接口面 | Agent 能感知的全部内容：提示词与能力接口 | 优化对象 |
| 实现 | 接口背后的代码 | 为接口面服务，只在归因指向它时才改 |

基础设施要做到四件事：接口面**可枚举**、**可版本化**、**可度量**、**可定向修改**。

## 2. 采用的标准

已有标准能覆盖的部分直接采用，自己只定义标准没有覆盖的四样：元素标识、工作流、发现、修改。

| 关注点 | 采用 | 用到的部分 |
| --- | --- | --- |
| 能力接口 | MCP（2026-07-28 修订） | `Tool` 的 `name / title / description / inputSchema / outputSchema / annotations`；`CallToolResult` 的 `content / structuredContent / isError`；`server/discover` 返回的 `instructions`；`Resource`；`_meta` 里的 trace 上下文传递 |
| 按需知识 | Agent Skills 规范 | `SKILL.md` 的 `name`、`description`；三级渐进加载（元数据常驻、正文在激活时加载、附属文件按需读取） |
| 参数与结构 | JSON Schema 2020-12 | 输入、输出、各协议文件自身的校验 |
| 轨迹 | OpenTelemetry trace + GenAI 语义约定 | `chat`、`execute_tool`、`invoke_agent` 三类 span；`gen_ai.usage.*`、`gen_ai.conversation.id`；评分用 `gen_ai.evaluation.result` 事件 |
| 版本 | SemVer + 内容摘要 + git | 包版本用 SemVer；元素版本用内容的 sha256；历史在 git |

两点注意：

- GenAI 语义约定目前整体仍是 Development 状态，字段可能变。做法是固定一个版本，并只在记录器一处写这些字段名。
- MCP 2026-07-28 取消了会话与握手，工具列表不再随连接变化并可缓存。这与本设计一致：接口面在一个版本内是静态的。

## 3. 插件包

声明在前，实现在后。Agent 能看到的每一段文字都有一个确定的源文件，实现代码里不出现面向 Agent 的文字。

```
<plugin>/
  plugin.yaml              身份、SemVer、入口、依赖
  instructions.md          常驻提示词 → MCP instructions
  tools/<name>.yaml        一个能力一份声明（见下）
  skills/<name>/SKILL.md   Agent Skills，可带 references/、scripts/、assets/
  messages.yaml            包级运行时提示表（见 4.1）
  resources/               按需参考 → MCP resources
  workflows/<id>.yaml      工作流（第 5 节）
  requirements.yaml        需求与验收条件（第 5 节）
  server/                  MCP server 实现：按名称注册处理函数，声明由框架读取
  evals/cases/*.yaml       案例（第 10 节）
  evals/rubrics/*.yaml     插件自带的评分规则，可选
  changes/*.yaml           修改记录（第 10 节）
  surface.lock.json        生成物：元素标识 → 摘要
```

能力声明 `tools/<name>.yaml`：

```yaml
name: factor_evaluate
title: 评价因子
description: 对固定的因子值计算关联、覆盖率、稳定性与冗余。
inputSchema: { ... }          # JSON Schema，参数说明写在各属性的 description 里
outputSchema: { ... }
annotations: { readOnlyHint: true }
errors:                       # 运行时文字的唯一来源
  snapshot_missing:
    message: 找不到快照 {snapshotRef}。
    recovery: 先用 factor_prepare 冻结数据，再传入它返回的 snapshotRef。
```

规则：实现只能返回符合 `outputSchema` 的结构，或 `errors` 里声明过的错误码。需要给 Agent 的提示以 `{code, vars}` 返回，由框架按 `messages.yaml` 渲染，并把实际展示的条目记入上下文集。返回结果里出现未声明的自然语言提示，视为实现缺陷。这样运行时文字也变得可枚举。

## 4. 接口面模型

### 4.1 元素

| 元素标识 | 内容 | Agent 何时看到 |
| --- | --- | --- |
| `plugin.description` | 包的一句话描述 | 发现插件时 |
| `instructions#<节>` | 常驻提示词的一节，按二级标题切分 | 常驻 |
| `tool/<名>.description` | 名称、标题、描述 | 常驻 |
| `tool/<名>.input` | 输入结构及各参数说明 | 常驻 |
| `tool/<名>.output` | 输出结构 | 调用返回时 |
| `tool/<名>.error/<码>` | 错误信息与恢复提示 | 出错时 |
| `message/<码>` | 包级运行时提示（如导航的流程提示） | 被渲染进返回结果时 |
| `skill/<名>.description` | 技能的名称与描述 | 常驻 |
| `skill/<名>.body` | 技能正文 | 激活时 |
| `skill/<名>.file/<路径>` | 技能附属文件 | 按需 |
| `resource/<uri>` | 参考资料 | 按需 |
| `workflow/<id>.step/<步骤>` | 步骤的标题与指引文字 | 该步骤就绪时 |

完整标识为 `<插件>:<元素标识>`。需要比元素更细的定位时（例如某一个参数），在发现里用附加的 `detail` 指针，不再拆元素。

### 4.2 版本

- **元素版本** = 规范化内容的 sha256，显示前 12 位。写作 `<元素>@<版本>`。
- **接口面版本** = 全部（元素标识，元素版本）排序后的摘要，记在 `surface.lock.json`。
- **包版本**（SemVer）由接口面的变化决定：删除元素或输入结构不兼容为主版本；新增元素为次版本；只改文字为修订版本。

### 4.3 生效视图

元素写在包里，不等于 Agent 看到了。宿主每次向模型发请求时，记录一份**上下文集**：这次请求里实际放进去的元素@版本列表。宿主自己追加的文字、截断、未加载，都如实体现在这份列表里（宿主文字记为 `host:<标识>`）。

上下文集按内容去重存储，轨迹里只引用它的摘要。它是归因时判断"Agent 当时到底看没看到"的唯一依据。

## 5. 需求与工作流

### 5.1 需求

```yaml
goal: 从研究需求得到通过评价并入库的因子
acceptance:                       # 验收条件挂在产物上
  FactorDecision:
    - 结论为 accept 时，评价证据覆盖样本内与留出两段
    - 结论附带可复算的公式与数据快照引用
  FactorSpec:
    - 明确目标类型与评价轴
out_of_scope: [策略回测]
```

### 5.2 工作流

步骤只声明产物依赖，不声明顺序；前置齐全即可执行。

```yaml
workflow: factor.development
goal: [FactorDecision:accept]
artifacts:
  SanityResult:   { outcomes: [pass, fail] }
  FactorDecision: { outcomes: [accept, revise, reject] }
imports:                          # 跨插件产物必须显式引入
  StrategyFactorGap: strategy-development
steps:
  spec:
    title: 明确因子目标
    produces: [FactorSpec]
  compute:
    requires: [FactorSpec, DataSnapshot]
    produces: [FactorValues]
    uses: [tool/factor_compute]   # 绑定到元素，仅作建议
  decide:
    requires: [SanityResult]
    requires_if_valid: [Evaluation]
    produces: [FactorDecision]
  report:
    when: wants_report
    requires: [FactorDecision]
    produces: [Report]
    fallback: other.workflow      # 可选：本步骤失败时可转入的工作流
```

语义：

- **工作流是推荐，不是闸门**：每完成一步，导航立即推荐依赖已齐的下一批步骤。依赖（`requires`）决定推荐做什么，绑定（`uses`）决定推荐用什么，两者都不拦截。
- **就绪**即被推荐的条件：`requires` 全部满足、`requires_any` 至少一项、`when` 为真，且步骤在通往目标的路径上。带结果的要求（`SanityResult:pass`）只有结果一致才满足。
- **偏离**：对尚未被推荐的步骤上报开始或完成，照常记录，返回里说明还缺什么，这一步标为偏离。它的产物照常可用，下游的推荐里注明上游是在前置不全时完成的。只有无法记账的上报才报错：未知的步骤或产物、未声明的结果取值。
- **硬约束放在能力里**：确实不能缺的前置，由能力自己校验输入并返回声明过的错误。工作流不承担强制。
- **偏离是优化工作流的数据**：偏离且结果不达标，是一条顺序类发现；经常偏离而结果达标，说明依赖写得过严，是一条指向该步骤定义的发现。
- **重做与过期**：对已完成步骤再次开始即开启新迭代；产物换新后，消费过旧版本的下游逐级过期。
- **回退**：失败步骤可转入另一工作流，把缺口产物作为其输入，完成后回到原步骤。
- **绑定是建议**：导航不据此拦截调用；实际调用与绑定的差异只是一项观察指标。
- **一步一个执行者**：对进行中的步骤再次上报开始，不新开一轮，返回里提示它已在进行。并行只发生在不同步骤之间。
- **跨插件**：产物全名为 `<插件>/<产物>`，本工作流内可省略前缀；使用别的插件的产物必须在 `imports` 声明。

### 5.3 步骤边界

宿主记录看得见的事实，主 Agent 上报需要判断的结论。

- **宿主记录**：委派的开始（任务带步骤名，宿主补全计划、工作流和迭代并把步骤记为进行中）、委派的结束、每次能力调用属于哪一步。
- **主 Agent 上报**：计划的开立与关闭，步骤的产物、结果取值、失败原因和放弃，以及自己动手完成的步骤的起止。

步骤的 `title` 与 `hint` 是面向 Agent 的文字，写成显式字段，属于该步骤的元素。计划由主 Agent 写的待办组成：工作流的步骤只作参考，由主 Agent 编进待办，一条待办可以包含几个步骤；上面所说的步骤边界、Run 标签和上报都以待办为单位，见 [2026-11-23 的方案](2026-11-23-workflow-step-meaning.md)。只包含一个步骤的待办，执行记录归到该步骤；包含几个步骤的，只归到待办，不参加按步骤的比较。不含步骤的待办和没有工作流的任务归入隐含步骤 `_adhoc`，归因退化为按能力调用。

## 6. 轨迹

### 6.1 映射

| 事件 | OTel span | 关键属性 |
| --- | --- | --- |
| 一次回复 | `invoke_agent` | `gen_ai.conversation.id`、`gen_ai.agent.name` |
| 模型请求 | `chat` | `gen_ai.request.model`、`gen_ai.usage.input_tokens / output_tokens`、`surface.context`（上下文集摘要） |
| 能力调用 | `execute_tool <名>` | 工具名、调用 id、`surface.element`、`surface.element.version`、`error.type`（声明的错误码） |
| 子 Agent | 嵌套的 `invoke_agent` | 同上，另带父调用 |

步骤不做成 span 的父节点（一个步骤可能跨多次回复，一次回复也可能跨多个步骤），而是作为属性打在上述 span 上：

```
workflow.plan.id   workflow.id   workflow.step.id   workflow.step.iteration
```

自定义属性只有 `surface.*` 与 `workflow.*` 两组。

### 6.2 派生记录

从 span 聚合出两种记录，供评价和对比直接使用：

- **步骤执行**（计划，步骤，迭代）：执行方式（委派 / 主 Agent 自己做 / 与其他步骤合并在同一次模型请求）、墙钟与运行时长、调度延迟、模型请求数与 token、能力调用数 / 错误 / 重试、结果、涉及的元素@版本。
- **计划汇总**：是否达成目标、协调占比、导航开销、实际并行度、重做次数、归因覆盖率。

### 6.3 正文留存

| 级别 | 留存 | 用途 |
| --- | --- | --- |
| L0 | 结构、标识、用量、成败 | 默认；客观指标够用 |
| L1 | 另加参数与结果的摘要 | 判断是否重复调用、参数是否变化 |
| L2 | 另加正文，仅本机，带保留期限 | 主观评价与制作案例 |

级别按插件、按环境设置。评价器需要 L2 时只在本机读取，写出的发现不含正文。

## 7. 评价

### 7.1 客观指标（程序产出）

| 层级 | 指标 |
| --- | --- |
| 能力 | 调用次数、成功率、参数校验失败率、各错误码占比、耗时、同参数重复调用率 |
| 步骤 | 耗时、token、模型请求数、重做率、偏离推荐的次数、与绑定的符合度 |
| 计划 | 目标达成率、协调占比、导航开销、并行度 |
| 元素 | 常驻元素占用的上下文 token、技能激活率、资料读取率、从未被用到的元素 |

每项指标配阈值；越过阈值即生成一条发现。

### 7.2 主观评价（Agent 评价）

通用评分规则，对每个步骤执行回答同一组问题：

1. 产物是否满足需求里对应的验收条件。
2. 是否选对了能力，有没有该用而没用的。
3. 参数是否符合当时的意图与已有信息。
4. 是否正确理解了返回结果。
5. Agent 的陈述或行动里，有没有与接口面不一致的认知。
6. 有没有多余的动作。

评价器的输入：该步骤的轨迹片段（L2）、当时的上下文集、需求与验收条件、步骤定义。输出：发现。每条发现必须引用证据片段；归因到元素时必须引出该元素中有问题的原文，或指出缺的是什么。

**校准**：维护一批人工标注过的轨迹。评价器在这批轨迹上分别报告定位、类别、归因三项与人工的一致率。某项低于约定值时，该项结论只作为待人工确认的建议。

### 7.3 人工与用户

- 人工：直接按发现格式写。
- 用户反馈：回复上的"有问题"标记加一句话，生成来源为 `user`、只有位置没有归因的发现，进入分诊（由评价器或人补全）。

所有评分同时以 `gen_ai.evaluation.result` 事件写出（名称、分值、标签、说明），以便通用工具能直接读；发现是它的超集。

## 8. 发现

```yaml
id: F-0142
location:
  trace: 7c1e…        span: 9a02…
  plan: p3f2          workflow: factor.development
  step: evaluate      iteration: 2
category: misread_result      # wrong_tool | wrong_args | wrong_order | misread_result
                              # | missed_capability | misbelief | quality | efficiency
severity: major               # minor | major | blocking
attribution:
  target: element             # element | implementation | host | requirement | model
  element: auto-factor-mining:tool/factor_evaluate.output@3fa9c1d2e0b7
  detail: /properties/coverage
  defect: ambiguous           # missing | ambiguous | misleading | conflicting | ignored
  confidence: hypothesis      # hypothesis | confirmed
source: agent                 # program | agent | human | user
rubric: generic-v1#4
evidence: [span:9a02…, span:9a05…]
note: 把覆盖率 0.62 当成了通过门槛
status: attributed            # open → attributed → addressed → verified | wont_fix
```

同一元素、同一类别、同一缺陷的发现合并计数，不重复排队。

## 9. 归因

按固定顺序判断，命中即止：

1. **需求**：这项期望在需求或验收条件里写明了吗？没有 → `requirement`。
2. **宿主**：相关元素当时在上下文集里吗？因未加载、被截断、被宿主文字覆盖而不在 → `host`。
3. **实现**：能力的行为符合它声明的接口吗（输出符合结构、错误码已声明、语义与描述一致）？不符合 → `implementation`。
4. **元素**：是否存在某个元素，其文字缺失、含糊、误导、与其他元素冲突，或因过长而被忽略，足以解释这一行为？是 → `element`，并写明缺陷类型。
5. 以上都不是 → `model`。

两条补充：

- `model` 类发现若在同一元素上反复出现，升级为该元素的 `ignored` 或 `ambiguous`：接口面应当对模型的常见失误有抵抗力。
- 直接判断得到的归因只是**假设**。只有当一条针对它的修改在案例上验证通过，归因才变为**已确认**。归因的确认与修改的验证是同一次实验。

**归因视图**：按元素聚合，列出各类别的发现数、涉及的步骤、这些步骤的耗时与 token。排序 = 出现频次 × 严重度 × 受影响步骤的成本。这张表就是"下一步改什么"。

## 10. 修改、案例与验证

### 10.1 案例

```yaml
id: evaluate-coverage-threshold
from: F-0142                     # 由哪条发现固化而来
input: 对已有因子 X 做评价并给出是否入库的结论
environment:
  mode: replay                   # replay：能力返回用录制的结果；sandbox：在隔离环境真跑
  fixtures: fixtures/evaluate-x.json
  plan: { workflow: factor.development, have: [FactorSpec, FactorValues] }
expect:
  calls:      [{ tool: factor_evaluate }]
  forbidden:  [{ tool: factor_library, args: { action: register } }]
  artifacts:  { FactorDecision: revise }
  answer:     { contains: ["覆盖率"] }
  rubric:     generic-v1
```

### 10.2 修改记录

```yaml
id: C-0031
addresses: [F-0142, F-0150]
elements:
  - id: auto-factor-mining:tool/factor_evaluate.output
    from: 3fa9c1d2e0b7
    to:   8b21f0a4c6d9
expected: 该案例通过；evaluate 步骤重做率下降
cases: [evaluate-coverage-threshold]
verification:
  repetitions: 5
  result: { target_cases: 5/5 → 原 1/5, regression_cases: 42/42, tokens: -6% }
status: adopted                  # draft → verified → adopted → rolled_back
```

### 10.3 规则

1. 改元素之前，先把触发它的轨迹固化成案例，并确认旧版本在该案例上确实失败。
2. 验证是配对实验：同一批案例、新旧两个接口面版本交替运行、各重复若干次。比较通过率、调用的精确率与召回率、token、耗时。
3. 默认采纳条件：目标案例由失败转为通过，且插件的全部既有案例无退步。
4. 采纳后继续观察：真实运行按接口面版本分组，受影响元素相关的指标与修改前对比；出现退步则标出，可回退。
5. 没有对应修改记录的元素改动，在 `surface diff` 中列为"无依据改动"。只提示，不阻止。
6. 修改由人或 Agent 提出，采纳由人确认。

## 11. 开发工具

一套命令覆盖接口面的增删改查和循环的每一环（`px` 为暂定名）：

```
px init                          由 Agent 协助：需求 → requirements、工作流、能力声明骨架、首批案例
px surface ls | show <元素> | add | set | rm | diff <A> <B> | lock
px workflow check | graph
px case new --from <发现> | run <案例>
px eval run [--compare <版本A> <版本B>]
px trace ls | show | export
px findings ls [--element <元素>] | add | triage
px change new --finding <id> | verify | adopt | rollback
```

Agent 介入的四处：需求澄清与落表、脚手架生成、评价、提出修改。每一处的输出都是上面定义的记录，可被人审阅和改写。这些命令同时是优化器插件的能力，Agent 的做法写成它的技能（第 13 节）。

`px surface add|set|rm` 直接改对应的源文件并重算锁文件；包版本号按 4.2 的规则给出建议。

## 12. 存放与宿主适配

**随插件进 git**：接口面源文件、`surface.lock.json`、工作流、需求、案例、评分规则、修改记录。

**运行库**（本机，任何兼容 OTel 的存储均可）：轨迹、上下文集、派生的步骤记录、发现、实验结果。

二者只通过标识互相引用：修改记录引用发现与实验的标识，发现引用元素@版本。

**宿主需要提供的六项能力**，除此之外的一切与宿主无关：

1. 按声明加载插件：提供能力、注入常驻提示词、暴露技能与资料。
2. 每次模型请求记录上下文集。
3. 按第 6 节输出 span，并把 trace 上下文传给插件。
4. 持有步骤账本：校验并目录化各插件的工作流，记录计划与事件，观察委派的开始与结束，给轨迹打步骤戳。导航的接口面（工具声明、流程提示文字、指引）由一个普通插件提供，照常进入优化循环。
5. 提供用户反馈入口。
6. 能以指定的接口面版本、在隔离环境里运行一个案例。

## 13. 自举：优化器是一个普通插件

这套基础设施自身按本设计做成一个插件（下称**优化器**）。它优化别的插件时产生的轨迹，和任何插件的轨迹一样被记录、评价、归因；把目标指向它自己，就是自我优化。不引入新概念，只多四条规定：内核边界、不依赖自身判断的指标、由构造得到的标准答案、版本分工。

### 13.1 优化器的接口面

| 部分 | 内容 |
| --- | --- |
| `instructions.md` | 两层立场、各种记录的含义、修改须经人确认 |
| 能力 | 第 11 节的命令逐一对应一个能力，命令行与能力共用同一实现：`surface_*`、`workflow_check`、`trace_query`、`findings_*`、`case_*`、`eval_run`、`change_*` |
| 技能 | `elicit-requirements`（需求澄清）、`scaffold-plugin`（生成草稿）、`evaluate-step`（7.2 的评分规则）、`attribute-finding`（第 9 节的判断顺序）、`build-case`、`propose-change` |
| 工作流 | `plugin.build`、`plugin.optimize` |
| 需求 | 对它自己产物的验收条件，见 13.3 |

评价器的评分规则、归因的判断方法、提出修改的方法，都是技能正文，也就都是元素，可以被定位和修改。

```yaml
workflow: plugin.optimize
goal: [Adoption]
artifacts:
  Verification: { outcomes: [pass, fail] }
steps:
  collect:    { produces: [TrajectorySet],                         uses: [tool/trace_query] }
  evaluate:   { requires: [TrajectorySet], produces: [Findings],   uses: [skill/evaluate-step] }
  attribute:  { requires: [Findings], produces: [AttributedFindings], uses: [skill/attribute-finding] }
  prioritize: { requires: [AttributedFindings], produces: [Queue], uses: [tool/findings_list] }
  case:       { requires: [Queue], produces: [Case],               uses: [skill/build-case, tool/case_new] }
  propose:    { requires: [Queue, Case], produces: [Change],       uses: [skill/propose-change, tool/surface_set] }
  verify:     { requires: [Change, Case], produces: [Verification], uses: [tool/eval_run] }
  adopt:      { requires: [Verification:pass], produces: [Adoption] }   # 采纳条件由 change_adopt 能力校验，并由人确认
```

每次运行带一个 `target` 属性（被优化的插件）。`target` 是优化器自己时，仍是同一个工作流、同一套记录，没有第三层。

### 13.2 内核

下列部分不属于接口面，优化器不能修改，只由人按普通代码评审修改：

1. 各种记录的格式（元素、工作流、发现、案例、修改）。
2. 记录器、上下文集、工作流语义与步骤账本。
3. 实验执行器与案例的 `expect` 匹配器。
4. 采纳规则与人工确认。
5. 变异算子（13.4）。
6. 本节的四条规定。

内核之外，优化器没有任何特权。它的实现缺陷和别的插件一样归因为 `implementation`，交给人改；自我优化只覆盖它的接口面。

### 13.3 不依赖自身判断的指标

让评价器给自己打分是循环论证。优化器的好坏只看它的产出**后来是否被事实证实**，这些都能从记录里直接算出：

| 指标 | 算法 | 指向的步骤 |
| --- | --- | --- |
| 归因确认率 | 经验证通过而确认的归因 ÷ 已有验证结论的归因 | `attribute` |
| 人工改判率 | 被人改过位置、类别或归因的发现 ÷ 被人看过的发现 | `evaluate`、`attribute` |
| 漏报率 | 同一批轨迹上，人或用户指出而评价器没指出的问题占比 | `evaluate` |
| 修改一次通过率 | 首次验证即通过的修改 ÷ 全部修改 | `propose` |
| 案例有效率 | 旧版本确实在其上失败的案例 ÷ 新建案例 | `case` |
| 采纳后回退率 | 被回退的修改 ÷ 已采纳的修改 | `verify` |
| 种植缺陷检出率、归因命中率 | 见 13.4 | `evaluate`、`attribute` |
| 草稿首次校验通过率 | 生成的草稿无需修改即通过校验的比例 | `plugin.build` 各步骤 |
| 循环成本 | 每条被采纳的修改所耗的 token 与时间 | 整体 |

越过阈值即生成来源为 `program` 的发现，位置是优化器那次运行的对应步骤，再按第 9 节归因到优化器的某个元素。例如归因确认率低，先查 `skill/attribute-finding.body`。

### 13.4 由构造得到的标准答案

自举需要一批已知答案的题，而不依赖大量人工标注。两个来源：

**种植缺陷。** 取一个状态良好的插件，对它做一次已知的破坏，在案例上运行得到失败轨迹，再让优化器去评价和归因。答案由破坏方式决定：

| 变异算子 | 预期归因 |
| --- | --- |
| 删去元素里的一句前置条件或恢复提示 | 该元素，`missing` |
| 把具体取值换成含糊措辞 | 该元素，`ambiguous` |
| 加入一句与另一元素矛盾的话 | 该元素，`conflicting` |
| 调换两个能力描述里的关键片段 | 该元素，`misleading` |
| 在常驻提示词里插入大量无关文字 | 被淹没的元素，`ignored` |
| 让实现返回不符合输出结构的结果 | `implementation` |
| 让宿主不加载某个元素 | `host` |
| 删去一条验收条件，再按原条件判定 | `requirement` |

八种算子正好覆盖第 9 节的全部归因对象。变异后案例仍然通过的变异体弃用，并记下来：它说明被破坏的那段文字可能本来就没起作用，这是原插件的一条 `efficiency` 类线索。

**已确认的历史。** 每一条被验证通过而确认的归因，自动成为一道题：输入是当时的轨迹，答案是确认后的归因。循环运行得越久，题越多。

这两类题都用第 10 节的案例格式，产物检查按内容匹配（如"`AttributedFindings` 中包含指向某元素、缺陷类型为 `missing` 的一条"）。由优化器生成的题只增不改；删除和修订由人做。

### 13.5 版本分工

沿用编译器自举的做法。记当前在用的优化器为 S，带一条修改的候选为 C。

1. **S 运行，C 被比较。** 配对实验在同一批题上分别用 S 和 C 的接口面运行，由内核的匹配器判定对错。需要评分规则判断时，裁判是 S，候选不参与对自己的裁决。
2. **采纳后自洽检查。** C 成为新的 S′ 后，用 S′ 做裁判把同一次实验重判一遍。结论一致则完成；结论翻转则挂起，交人处理。
3. **一次修改不能同时改元素和用来验证它的题或评分规则。** 两者要分两条修改，先后验证。
4. **随时可回退。** 回退到 S 不需要任何验证。

### 13.6 启动顺序

1. 人写出内核和优化器的第一版接口面。
2. 用它优化一个业务插件，同时积累优化器自己的轨迹和第一批人工改判。
3. 对该业务插件做种植缺陷，生成第一批题，得到 13.3 的基线。
4. 把目标指向优化器自己，按 `plugin.optimize` 走一轮，按 13.5 验证并由人采纳。
5. 此后两种运行交替进行，题库自行增长。

## 14. 实施阶段

| 阶段 | 内容 | 完成标准 |
| --- | --- | --- |
| 0 | 一个插件、一个工作流，纯人工把所有记录各填一份，走完一轮 | 各格式的字段够用，不变量成立 |
| 1 | 包结构、元素与锁文件、`px surface` | 锁文件与 Agent 实际收到的内容逐项一致 |
| 2 | 轨迹带版本与步骤、上下文集、派生记录 | 任取一个 span 能答出所属步骤和当时的元素版本 |
| 3 | 发现、程序评价、归因视图 | 能按元素列出待解决问题 |
| 4 | 案例、配对实验、修改记录 | 在试点插件上完成一次有据可查的修改 |
| 5 | 优化器做成插件：命令即能力，评价、归因、提出修改写成技能；校准 | 用优化器在试点插件上完成一次修改；报告三项一致率 |
| 6 | 变异算子与种植缺陷题库；13.3 的指标 | 得到优化器的基线 |
| 7 | 自举：目标指向优化器自己 | 按 13.5 完成一次对自身的修改，自洽检查通过 |
| 8 | `plugin.build` 脚手架 | 一句需求生成的草稿通过校验并可开立计划 |
| 9 | 用户反馈、线上新旧版本并行 | — |

## 15. 不变量

1. Agent 任一时刻看到的内容，可由一份上下文集完整重建。
2. 每个 span 都能回答：属于哪个步骤，当时生效的是哪些元素版本。
3. 进入优化队列的每条发现有唯一的归因对象。
4. 每次元素改动对应一条修改记录；每条修改指向至少一条发现和一个由它固化的案例。
5. 修改的效果只在相同案例上、新旧版本之间比较。
6. 工作流只推荐，不拦截：依赖与绑定都只产生提示，偏离是被记录的事实，不是错误。不能缺的前置由能力自身校验。
7. 评价与归因不改变运行；修改不自动生效。
8. 面向 Agent 的文字只存在于声明文件中。
9. 优化器是普通插件，内核之外没有特权；内核只由人修改。
10. 候选版本不参与对自己的裁决。
11. 一次修改不同时改元素和用来验证它的题或评分规则。
12. 优化器的好坏只由事后被证实的结果衡量，不由它自己的评分衡量。

## 16. 仍待调研

1. **元素粒度**是否合适，阶段 0 之后复核（重点是 `instructions` 按节切分是否够细）。
2. **回放的保真度**：有状态或有副作用的能力，录制回放能否代表真实行为；何时必须用沙箱。
3. **采纳的统计规则**：重复多少次、多大差异算改进，尤其是只有少量案例时。
4. **Agent 评价的可靠性**：三项一致率的可接受下限。
5. **多元素同时修改**时如何分离效果。
6. **包清单格式**：各宿主的插件包清单尚无统一标准，`plugin.yaml` 的字段需对照主流格式定稿。
7. **GenAI 语义约定的版本**：固定到哪一版，以及 `execute_tool` 的确切属性名。
8. **L2 正文的保留期限与访问控制**。
9. **种植缺陷的代表性**：人为破坏出来的问题与真实问题的分布有多接近；检出率高是否意味着真实场景也好。
10. **自洽检查的判定**：结论有随机波动时，多大的不一致才算翻转。
11. **内核是否足够小**：匹配器若不够表达，评分规则就会承担裁决，13.5 第 1 条的约束力随之下降。

## 17. 不做

- 不自动上线修改。
- 不做管理界面；先只有命令和文件。
- 不为单个插件定制评价流程，只允许追加评分规则。
- 不让插件作者写协议文件以外的接入代码。

## 参考

- MCP 规范 2026-07-28：<https://modelcontextprotocol.io/specification/2026-07-28/changelog>、<https://modelcontextprotocol.io/specification/2026-07-28/schema>
- Agent Skills 规范：<https://agentskills.io/specification>
- OpenTelemetry GenAI 语义约定：<https://opentelemetry.io/docs/specs/semconv/gen-ai/>、<https://github.com/open-telemetry/semantic-conventions-genai>
