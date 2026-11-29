# Sesame 本体适配与全部插件协议迁移计划

2026-11-22 · 设计与实施计划 · 以三个本地开发工作树为基线

**Sesame 已能调用 MCP 工具。附件定义的插件包需要改造宿主才能直接安装。** 用本体 0.3.2 的实际入口 `inspectPackage` 逐个读取两份源码锁中的包，59/59 均通过静态解析。把仅有 `plugin.yaml` 和 `instructions.md` 的探针交给同一入口，返回「缺少 plugin.json」。这项检查只验证包识别。[包检查入口](../../../mt5agent/modules/agent/plugin-system/package.js#L69) · [参考设计](2026-11-21-plugin-optimization-loop.md)

又用本体的 `PluginMCP` 在临时目录启动 `quantskills-catalog` 的真实 stdio 服务。客户端选择 `2026-07-28`，列出 5 个工具，`catalog_list_categories` 返回的 10 个分类与包内预期逐项相符。该服务的 `server/discover` 响应还缺少规范要求的 `supportedVersions`。工具成功返回和报文符合所选协议要分别验收。[宿主 MCP 客户端](../../../mt5agent/modules/agent/plugin-system/mcp-client.js#L99) · [试点 server](../../plugins/optional-api-v1/packages/quantskills-catalog/server.py#L103) · [MCP DiscoverResult](https://modelcontextprotocol.io/specification/2026-07-28/schema#discoverresult)

按本次要求，本体、插件开发工具和 59 个正式包**一次切换到单一新协议**。开发可分批，发布使用同一个候选集。现行接口用作业务行为和访问边界的基线。第一项可交付成果是一台从干净工作区启动的 Sesame，能发现并使用一个纯知识包、一个原生工具包和一个 MCP 服务包。

## 1. 基线与覆盖范围

| 核对对象 | 工作树中的事实 | 对迁移的影响 |
| --- | --- | --- |
| 宿主与源码 | `mt5agent` 的 `dev@75bf631`，应用 0.3.2。插件仓 `sesame` 的 `dev@e652bed`。当前工作树另有导航、因子和策略改动。观测集成来自 `phoenix@d838f12` 及本地步骤轨迹改动。 | 开工时冻结这三个输入的提交和未提交差异摘要。导航原型按工作树实测，发布证据另取候选产物。 |
| 全部正式插件 | 开发 inventory、两份 bundle profile、两份源码锁与磁盘 manifest 的 ID/版本逐项相符。核心 12、可选 47。58 个按原生格式登记，其中包含 10 个零能力知识包，另 1 个使用 MCP 执行。 | `sesame/quantskills-catalog` 是现成的 MCP 对照。开发期的 `web-extract`、`rss-collect`、`market-data-parser` 均按原生包处理。[开发清单](../../plugins/api-v1/inventory.json) · [核心 profile](../../plugins/api-v1/bundle-profile.json) · [可选 profile](../../plugins/optional-api-v1/bundle-profile.json) |
| 能力与宿主贡献 | 421 项能力中，293 项含 Agent 消费者，128 项仅供宿主调用。358 项立即返回，63 项使用 Run。另有 15 个数据源、8 个服务、32 个 hook、19 个状态集合和 57 个产物 schema。 | 逐项对照源声明，验证调用者身份、模型可见性、运行方式和持久化行为。外部 MCP 导出须按现有五个包的 `mcp_export` 白名单逐工具验证。[能力契约](../../../mt5agent/modules/plugins/capability-contract.js#L118) · [对外导出筛选](../../../mt5agent/modules/agent/plugin-system/mcp-server.js#L44) |
| 分发边界 | 旧公开目录 `plugins/packages` 是 0.1.4 快照。宿主装配锁、R2 固定发布清单、网站清单各有自己的版本。宿主的 `examples/plugins/volatility` 是作者示例。 | 59 个指本仓当前维护的正式包。重写现行示例、脚手架和发布读取器，提供给私有作者复用。历史归档、外层残片、测试副本与未知私有源码不计入分母。[目录沿革](../../plugins/README.md) · [R2 固定发布样例](../../.github/plugin-r2-api2/dev.11.json) · [宿主装配锁](../../../mt5agent/official-plugins.lock.json) |

## 2. 附件要求的六项宿主职责

| 职责 | 已有实现 | 待做与验收 |
| --- | --- | --- |
| ① 声明加载、工具、指引、技能、资源 | `inspectPackage` 读两份 JSON。MCP 客户端有 stdio、Streamable HTTP、`server/discover`、工具分页与调用。固定插件目前可能把全部技能正文放进提示词。[包加载](../../../mt5agent/modules/agent/plugin-system/package.js#L95) · [MCP 客户端](../../../mt5agent/modules/agent/plugin-system/mcp-client.js#L99) · [技能装配](../../../mt5agent/modules/agent/plugin-context.js#L158) | 安装、启动、按需加载、导出与脚手架使用同一新声明。验证技能的发现、激活、附件按需读取三种状态，以及 resources 的 list/read。 |
| ② 每次模型请求的实际上下文集 | 注册器按角色、语言及插件状态生成文字。宿主会给 Run 工具增加 `_task`，并转换模型用的 schema。现有日志主要存提示摘要。[注册器](../../../mt5agent/modules/agent/plugin-registry.js#L794) · [工具投影](../../../mt5agent/modules/plugins/tool-contract.js#L7) · [模型日志](../../../mt5agent/modules/agent/activity-journal.js#L132) | 在请求最终投影后记录有序元素、版本、来源、截取区段及渲染摘要。用 fixture provider 收到的载荷逐项对照。静态包锁不能替代这项证据。 |
| ③ span 与 trace 传递 | 已有本机 SQLite 的回复、模型、工具事件和 Phoenix 导入。MCP 请求目前自行构造 `_meta`，运行错误可能收敛成 `mcp_tool_error`。[MCP 调用](../../../mt5agent/modules/agent/plugin-system/manager.js#L332) · [Phoenix 导入](../../../phoenix/integrations/sesame/journal_source.py) | 在本机生成 `invoke_agent`、`chat`、`execute_tool` 记录，写入元素、步骤、调用 ID、用量及错误码。向 MCP 合并 trace 上下文，向原生处理器传只读执行上下文。Phoenix 关闭时业务照常完成，恢复后幂等补采。 |
| ④ 导航与委派 | 工作树中 `orchestration` 已有计划、就绪计算、偏离、重做。目录每包只识别一个 `knowledge.id=workflow`。解析器仅接受现行字段。Run 通过拼接的 `task.stage` 加迭代号对账。[目录](../../plugins/api-v1/packages/orchestration/src/catalog.js#L45) · [语法](../../plugins/api-v1/packages/orchestration/src/workflow-yaml.js#L21) · [Run 核对](../../plugins/api-v1/packages/orchestration/src/runtime.js#L48) | 从 `workflows/*.yaml` 枚举多份定义，支持 `artifacts/outcomes`、`imports` 和元素绑定。步骤账本与就绪计算移入本体，`orchestration` 保留导航的接口面，见第 4 节。本体记录委派的开始与结束，主 Agent 上报产物与结论。将结构化 plan/workflow/step/iteration 传给委派、恢复与日志。验证跨包产物、偏离与重做。 |
| ⑤ 用户反馈 | 已有报告渲染反馈路由，关联对象是报告及修订。[现有路由](../../../mt5agent/modules/agent/server.js#L451) | 在回复上提供「有问题」和可选说明，写入回复/trace/span、来源 `user` 的待分诊 finding。重试复用同一反馈 ID。一次提交只产生一条记录。 |
| ⑥ 指定接口面版本的隔离案例 | `plugin_test` 对原生包检查清单、schema 和 JS 语法，对本机 MCP 可运行声明断言。Phoenix 已有固定工具与参考答案的配对实验。[宿主测试入口](../../../mt5agent/modules/agent/plugin-system/manager.js#L179) · [现有实验](../../../phoenix/integrations/sesame/experiments.py) | 增加按整包摘要和 surface 摘要选版的 case runner。配对运行使用独立目录、数据库和相同输入，在能力边界拦截外部副作用。安装静态通过、行为通过、实验通过分别出具证据。 |

## 3. 新插件的唯一契约

**作者只维护一套声明。** 建议把包格式固定为 `formatVersion: 1`，公共 schema、规范化器和 MCP 投影归插件仓的 `plugins/protocol/`（拟新增），本体构建锁定同一份实现。新包安装时直接读 `plugin.yaml`，发布工具也从该入口构建。已解析的描述符可按包摘要缓存。开发迁移工具可以离线读取原源码，两份旧 JSON 退出运行、装配和创作路径。

| 新包内容 | 迁移规则 |
| --- | --- |
| `plugin.yaml` | 定义 `id`、SemVer、描述、入口、依赖、协议版本、引擎要求。Sesame 专属字段集中于 `x-sesame`，承载默认挂载状态、角色、消费者、绑定、权限、服务、hook、数据源、视图、配置、状态集合、产物 schema 和导出许可。允许引用包内分文件。完整能力 ID 继续用 `publisher/name#localId`。 |
| `instructions.md`、`tools/*.yaml`、`skills/*/SKILL.md`、`resources/` | 常驻指引按稳定章节 ID 枚举。每个 Agent 工具声明 `name/title/description/inputSchema/outputSchema/annotations/errors`，用途、参数、恢复提示和本地化文案有唯一源。现有 `usage` 的前置条件与限制一并迁入。宿主专用能力在 `x-sesame` 登记，只有 Agent 可见项进入工具投影。区分作者写的指引与业务数据，如行情、用户原话、报告正文。 |
| `server/` 与运行绑定 | 通用框架由声明生成 MCP 发现、工具和资料端点，按名称连接处理器。现有纯 MCP 服务实现可接 stdio/HTTP。依赖 Sesame 的功能保留原生处理器、八个宿主端口、Run、订阅、状态与生命周期，使用同一套声明和调用分发。纯知识包无工具、无自有服务进程。跨宿主运行原生包需要相应宿主能力。[宿主端口](../../plugins/api-v1/packages/plugin-manager/references/host-api.md) |
| `workflows/*.yaml`、`requirements.yaml` | 包内产物用本地名，跨包引用用完整包 ID 和显式 import。依赖与 `uses` 决定导航建议。硬性前置由处理器校验。每包为实际交付物写验收条件，工作流只给确有流程的包声明。 |
| `surface.lock.json`、`evals/cases/`、`evals/rubrics/`、`changes/` | 全 ID 如 `sesame/auto-factor-mining:tool/factor_evaluate.output`。结构化内容用确定性 JSON、文本统一 UTF-8/LF 并保留有意义的顺序与空白，按元素 ID 排序生成整面摘要。存完整 SHA-256，短摘要供显示。整包树摘要另覆盖实现、权限和依赖。只改实现也要生成新包身份。案例与真实修改随包进 git，轨迹、反馈和实验留在本机。 |

**MCP 的边界落在调用处。** 面向 Agent 的 293 项能力都用共享的新契约分发，在隔离环境可经真实 MCP 客户端按相应角色枚举和调用。本体内为当前会话建立已鉴权的调用上下文，两种执行绑定都经过同一个分发器。校验用 MCP 客户端在同一身份下接入。生产 `/api/v1/mcp` 对插件工具另按身份、状态和 `mcp_export` 筛选。SesameBot 自带工具单独记为宿主元素。实现端复用宿主的 caller/consumer 鉴权，`readOnlyHint` 等注解不授予权限。Run 型工具在 MCP 调用时返回稳定的 Run 引用，其 `outputSchema` 描述本次调用的回执。最终产物沿用 Run 的结果 schema，并在声明中分别列出。现有订阅能力由宿主专用消费者读流并负责关闭，外部工具清单不列订阅。真实协议测试分别验证允许的 Run 回执和宿主内部流生命周期。有副作用的调用使用调用方身份范围内的稳定逻辑操作键，单次 JSON-RPC 请求 ID 仅用于收发配对。宿主将操作键、目标版本和参数摘要一同持久化，同键异参报冲突。超时后即使用了新请求 ID 也先查原回执，结果未知且缺少稳定操作键时停止重放。取消、检查点和恢复均关联原 Run。[运行契约](../../../mt5agent/modules/plugins/capability-contract.js#L129) · [依调用者授权](../../../mt5agent/modules/plugins/plugin-authority.js#L75)

首版选定 MCP `2026-07-28` 与 JSON Schema 2020-12。`server/discover` 返回支持版本、能力和适用的 `instructions`。`tools/list`、`tools/call`、`resources/list`、`resources/read` 由同一描述符投影。校验 `resultType`、分页、`ttlMs/cacheScope` 与授权隔离。仅对明确支持的交互能力处理 `input_required`。声明的业务失败输出 `isError`、错误码、参数和恢复文案，RPC 层故障走协议错误，结果未知单列。未声明的实现异常映射到受控的内部错误，保留本机诊断与实现类发现。`_meta` 同时携带版本、客户端能力与允许传播的 trace 字段。Agent Skills 使用名称/描述、激活正文、按需附件三级加载。OTel GenAI 字段集中在记录器，建议固定独立上游 `v0.1.0` 的提交 `d0e74ba` 并固定样例。[MCP 版本](https://modelcontextprotocol.io/docs/2026-07-28/learn/versioning) · [MCP schema](https://modelcontextprotocol.io/specification/2026-07-28/schema) · [Agent Skills](https://agentskills.io/specification) · [JSON Schema](https://json-schema.org/draft/2020-12) · [OTel 工具 span](https://github.com/open-telemetry/semantic-conventions-genai/blob/d0e74ba6c48bcc4ded473b1828a8212f06b23753/docs/gen-ai/execute-tool.md)

**试点中的实际例子。** `factor_evaluate` 是一个 Run，会写插件状态并发布资源。迁移它时，声明应反映这两个副作用。附件示例中的 `readOnlyHint: true` 不能直接照搬。把当前合约生成脚本中的用法和限制移入 `tools/factor_evaluate.yaml`，处理器继续完成归档。用同一个已冻结因子输入证明成功返回可追踪的 Run 及评价证据，失败返回声明过的错误。任意重试均不能重复归档。[因子能力生成源](../../plugins/optional-api-v1/packages/auto-factor-mining/scripts/generate-contracts.mjs#L84)

## 4. 导航并入本体

**步骤账本、就绪计算和对 Run 的观察移入本体，`orchestration` 保留面向 Agent 的导航接口面。** 本节取代 [2026-11-20 导航计划](2026-11-20-workflow-navigator.md)。原型已按那份计划在三个工作树中写出，尚未提交。其中继续有效的约定：工作流只给主 Agent，子 Agent 只拿单步短任务；同一步骤同一时间一个执行者；依赖与绑定只推荐、不拦截；不加生命周期钩子，不改消息装配；`ultra` 不动。

### 为什么要移

| 原型的做法 | 带来的问题 |
| --- | --- |
| 面板路由以宿主身份调用插件能力 `workflow_board`，调用前先确认插件已就绪、已启用并对该会话可用。[面板读取](../../../mt5agent/modules/agent/workflow-plan.js#L6) | 本体的界面依赖一个插件的内部视图。 |
| Phoenix 直接读插件私有状态 `plugin:sesame/orchestration:v2-state/plans`。[计划读取](../../../phoenix/integrations/sesame/plan_source.py#L9) | 第 5 节 P5 规定其他插件的私有状态由宿主管理，优化器读不到。隔离案例、反馈定位和日志打戳也都要用这份账本。 |
| 每次返回流程提示都分页列出最多约 2000 个 Run，按 `task.stage` 的字符串前缀找出已结束而未上报的。[Run 核对](../../plugins/api-v1/packages/orchestration/src/runtime.js#L23) | 插件看不到派发与结束，只能轮询。标签用拼接字符串，是因为任务选项里没有步骤字段。[任务选项](../../../mt5agent/modules/agent/report-output.js#L31) |
| 每次导航调用都经端口读一遍全部插件的清单。定义有误要到开立计划时才发现。[目录](../../plugins/api-v1/packages/orchestration/src/catalog.js#L29) | 作者得不到安装期校验。 |
| 流程提示的文字在代码里拼出。[消息表](../../plugins/api-v1/packages/orchestration/src/messages.js) | 文字不是可枚举的元素，改一句话要改实现。 |

账本和 Run 是同一类平台记录。原型尚未发布，现在移不需要迁移用户数据。

面向 Agent 的文字留在插件里。导航是否被遵循取决于这些文字，它们要能按元素定位和修改。写进本体就成了宿主元素，只能随应用发版，也不进入修改记录。

### 分工

| 归属 | 内容 | 来自原型 |
| --- | --- | --- |
| `plugins/protocol/workflow/` | 工作流 schema、解析与校验。就绪、过期、偏离、回退的纯函数。场景表与性质测试。 | `workflow-yaml.js`、`resolver.js`、`orchestration-navigator.test.mjs` |
| 本体 | 工作流目录，安装时校验并按包摘要缓存。计划与事件账本。观察委派的开始与结束。结构化步骤标签。日志打戳。面板读取。`host.workflows` 端口。账本的只读导出。 | `catalog.js`、`runtime.js`、`state.js`，以及 `view.js` 的看板部分 |
| `orchestration` 包 | 三个工具的声明、`messages.yaml`、`instructions.md`、技能与参考。三个薄处理器把输入交给端口，再从结构化视图中决定展示哪些内容。 | `view.js` 面向 Agent 的部分、`messages.js` |

工作流语义与账本属于内核，优化器不能修改。`orchestration` 的接口面是普通元素，照常进入优化循环。

### 谁记录什么

**本体记录看得见的事实，主 Agent 上报需要判断的结论。**

| 事实 | 记录者 | 方式 |
| --- | --- | --- |
| 计划的开立、修订、关闭 | 主 Agent | `workflow_plan` |
| 委派开始 | 本体 | Run 型调用带 `_task: {"step": "compute"}`。本体补全计划、工作流和迭代，把步骤记为进行中并关联这个 Run。 |
| 委派结束 | 本体 | Run 进入终态时记下状态和是否带错误。 |
| 产物、结果取值、失败原因、放弃 | 主 Agent | `workflow_step` |
| 主 Agent 自己完成的步骤的起止 | 主 Agent | `workflow_step` 的 `started` 与 `done` |
| 一次工具调用属于哪一步 | 本体 | 日志打戳 |

- **标签。** Run 上保存结构化的 `task.step = {plan, workflow, step, iteration}`，子 Run 沿父 Run 继承。`task.stage` 不再借用，`workflow_runs.py` 对它的原有用法不受影响。步骤名不存在按参数错误返回并给出最接近的名称，做法与现有 `_task` 校验一致。步骤未就绪照常派发，记为偏离。[任务选项校验](../../../mt5agent/modules/plugins/tool-contract.js#L19) · [Run 受理](../../../mt5agent/modules/agent/run-service.js#L105)
- **打戳。** 委派的回复在 `turn.start` 写入所属 Run 的步骤，其下的模型与工具记录继承。主会话中，导航调用和带标签的派发各自戳所指步骤，其余工具调用只在恰有一个由主 Agent 自己进行的步骤时戳它。能确定的记 `evidence: declared`。其余留空，导出时沿用原型按模型请求边界的推断并记 `inferred`。[日志记录](../../../mt5agent/modules/agent/activity-journal.js#L92)
- **账本。** 记录类型为 `workflow_plan` 和只增的 `workflow_event`。事件含序号、时间、来源 `agent` 或 `host`、调用 ID 或 Run ID、步骤、迭代、状态、产物、是否偏离，以及变化后的就绪集合。开立时按摘要冻结工作流定义。同一调用 ID 的重复请求返回原结果。
- **端口。** `host.workflows` 是第九个端口，提供 `catalog`、`view`、`open`、`revise`、`close`、`report`。写操作要求来自主会话的 Agent 工具调用，并声明 `workflows.navigate`。端口只返回结构（代码与参数），不返回文字。[端口装配](../../../mt5agent/modules/plugins/host-v2/context.js#L79)

### 对第 3 节契约的补充

| 项 | 规则 |
| --- | --- |
| `messages.yaml` | 包级运行时提示表，元素标识为 `message/<码>`。处理器返回 `{code, vars}`，分发器按声明渲染，并把实际展示的条目记入上下文集。 |
| 步骤的 `title`、`hint` | 面向 Agent 的步骤文字写成显式字段，属于 `workflow/<id>.step/<步骤>` 元素。原型从 YAML 注释取提示，标准解析器会丢掉注释。字段保持不变；2026-11-23 起这些步骤作为主 Agent 编排待办时的参考，见[待办方案](2026-11-23-workflow-step-meaning.md)。[注释取提示](../../plugins/api-v1/packages/orchestration/src/workflow-yaml.js#L121) |
| `uses`、`uses_any` | 直接写元素标识。包内写 `tool/factor_compute`，跨包写 `sesame/data-access:tool/data_snapshot`。抽象标签和 `bindings` 表取消。没有对应能力的标签（`agent.propose`）删除。 |
| `artifacts`、`imports` | 顶层 `outcomes` 并入 `artifacts.<名>.outcomes`。来自其他包的产物在 `imports` 声明，`factor.development` 需引入 `sesame/strategy-development` 的 `StrategyFactorGap`。 |
| `fallback` | 跨包写全名，`factors` 步骤改为 `sesame/auto-factor-mining:factor.development`。 |
| 不变 | `requires`、`requires_any`、`requires_if_valid`、`when`、`produces`、`goal` 的写法与语义，以及各类名称的规则。 |

两份现有定义从 `references/workflow.yaml` 移到 `workflows/factor.development.yaml` 和 `workflows/strategy.development.yaml`。

### 导航工具、面板与导出

| 对象 | 变化 |
| --- | --- |
| `workflow_status`、`workflow_plan` | 参数与返回结构不变。`workflow` 可写本地名，重名时写全名。 |
| `workflow_step` | 委派的步骤不必再报 `started`。`runs` 只用于补挂没带标签的 Run。其余不变。 |
| 流程提示 | `ready[].task` 缩为 `{"step": "…"}`。`ready[].uses` 列元素标识及其可用状态。 |
| `orchestration` 包内容 | 去掉 `workflow_board`、三个状态集合、解析器与就绪计算。 |
| 面板 | 路由与前端组件保留。读取改为直接读账本，可用条件只剩主会话。刷新改听 `workflow.updated`，不再筛 `host.state.committed`。[事件分支](../../../mt5agent/modules/frontend/src/app/event-stream.tsx#L196) |
| 轨迹导出 | `plan_source.py` 改读两类宿主记录，去掉解析 `task.stage` 的正则。`journal_source.py` 与 `step_trajectory.py` 先用日志里的步骤戳，再做推断。 |

### 在 P2 内的落地顺序

1. **协议库。** 移入解析与就绪计算，加入新字段，转换两份定义。证据是原有场景表与性质测试在转换后的定义上通过。
2. **本体。** 实现账本、端口、步骤标签和对 Run 的观察。证据是带标签的派发自动进入进行中，Run 结束后账本有记录，同一调用 ID 重放返回原结果。
3. **`orchestration`。** 改为声明加薄处理器。守卫测试改为断言恰好三个即时能力且没有状态集合。证据是流程提示的每段文字都能对上一个 `message` 元素。
4. **面板与导出。** 证据是现有面板测试改读账本后通过，试点任务的每条工具记录都带步骤戳，或标明是推断、无步骤。

### 代价

- 本体多一个端口和两类记录，`orchestration` 的 `engines.sesame` 随之收紧。
- 工作流语义的改动要随应用发版。语义属于协议，本来就应由人评审。
- 主 Agent 自己完成且没报 `started` 的步骤，归属仍靠推断。

## 5. 实施顺序与退出条件

| 阶段 | 交付与实施位置 | 进入下一阶段的证据 |
| --- | --- | --- |
| P0 冻结业务基线 | 导出 59 个 ID、421 项能力和宿主贡献，记录 Agent/host/外部可见性、effects、Run、配置、锁定的包依赖与生成源。给 `factor.development` 选一条脱敏轨迹或可重复的 fixture，人工填写需求、上下文、发现、案例、修改与配对结果样本。 | 盘点差集为空。能从一个失败步骤定位到具体元素或实现，并说明案例如何区分修改前后。 |
| P1 打通从包到调用 | 完成 `plugins/protocol/`、新包检查入口、工具与资源分发、新包生成器及 `surface ls/show/diff/lock`。同步桌面启动预检、官方包装配、目录及脚手架读取器。先把 `plugin-manager` 的安装、加载、读取链路随新宿主装配，计入其所属批次。用 `user-guide`、`abu-breakout`、`quantskills-catalog` 打通三条业务路径。[启动预检](../../../mt5agent/modules/agent/startup-plugins.js#L21) · [装配器](../../../mt5agent/scripts/assemble-official-plugins.mjs#L93) · [官方包校验](../../../mt5agent/modules/plugins/official-packages.js#L53) | 从干净工作区安装这三包，重启后从正常入口读到技能、调用原生数值工具和 stdio MCP 工具。通用客户端读到的声明、成功/错误响应和本体所用声明一致。相同源码在两次独立构建中产生相同锁。篡改声明或实现字节均检出。 |
| P2 导航与实见上下文 | 将 `orchestration`、`auto-factor-mining`、`strategy-development` 联合迁移。按第 4 节把现有 resolver 与语法移入 `plugins/protocol/`，账本、对 Run 的观察和面板读取移入本体，`orchestration` 保留导航接口面。将 imports、声明的产物结果、多工作流发现、元素绑定接入。宿主在模型请求实际序列化/发出前记录投影，覆盖主会话、子 Run、压缩、插件直接推理。工具调用与子任务继承结构化步骤与 trace。无工作流采用 `_adhoc`。[模型传输](../../../mt5agent/modules/agent/model-transport.js#L36) · [直接推理](../../../mt5agent/modules/plugins/inference.js#L59) · [现有步骤汇总](../../../phoenix/integrations/sesame/step_trajectory.py) | 策略发出因子缺口，因子流程产出后回到原步骤。委派只带步骤名即可在面板显示为进行中，结束后账本有记录。带未知步骤名的派发返回声明过的错误，且没有创建 Run。验证一次合法越序、重复开始、重做导致下游过期，以及两个并行步骤。每个案例的每次模型请求能对上实收元素顺序、摘要、截断及宿主生成部分。每个工具 span 可查步骤、迭代和实际元素版本。 |
| P3 反馈、归因与隔离验证 | 将回复反馈接入本机账本，生成按步骤和计划聚合的耗时、token、错误、重做与偏离指标。程序/Agent/人工/用户发现先引用证据，再按需求→宿主→实现→元素→模型分诊，每条入队发现有一个归因对象。实现 `case run`、`eval run --compare`、`change verify/adopt/rollback` 和隔离 runner。 | 在一个业务试点完成「发现→固定失败案例→候选修改→同题配对→人工采纳」。运行器确实装载指定包和 surface 摘要。新旧实验组均使用新协议。目标案例改善，现有回归案例无退步，保留原始计数与实验 ID。 |
| P4 铺开全部包 | 按下一节分组转换。逐包移出硬编码的模型指引、错误、工作流提示和生成器中的文案，加入需求与至少一个隔离行为案例。原生绑定与服务按现有行为实现。如需改变业务语义，另附有依据的变更记录。把 `plugin-manager` 的开发指引、脚手架和宿主示例一并改为新包。[作者脚手架](../../plugins/api-v1/packages/plugin-manager/scripts/create-plugin.mjs) | 每包都有可复核的源码、锁、实际发现面、行为案例和权限对照。CI 按 ID 做集合差，要求 59/59、零遗漏、零重复、零未解释的行为或可见性差异。 |
| P5 交付普通优化器 | 在新协议下增加独立优化器包。CLI 与插件调用共用实现。补齐 `init`、接口面增删改查、工作流检查、轨迹查询、finding 分诊及 case/change 管理。把需求澄清、评分、归因、提案写成技能，提供 `plugin.build`、`plugin.optimize`。优化器使用普通、可授权的宿主能力读取允许的记录和请求实验，只写被授权插件的源码草稿。其他插件的私有状态、安装包与内核由宿主管理。只有人工确认过的 verified 摘要才可成为采用版本。新增包单列，不计入 59 个迁移名额。 | 对业务插件完成一轮优化。用已知缺陷与人工标注报告定位、类别、归因三项一致率和种植缺陷检出/归因命中率。再在同一套规则下完成一次优化器自我修改，验证裁判独立和人工采纳。 |
| P6 一次发布 | 在同一候选清单固定本体、核心/可选包清单和归档、优化器及其分发归属、整包与 surface 摘要。R2、桌面安装包、插件目录及网站的当前入口从同一候选构建。干净安装验证默认装配、按需发现、启用/禁用、运行、重启。 | 逐一装载候选集中全部受维护包，目录、磁盘和运行时的 ID/版本/摘要一致。核心与可选仍按产品配置分发。任一包失败则留在候选阶段，修复并重建。人工确认后提升这一整套产物。[发行构建入口](../../.github/scripts/plugin-r2.mjs) |

**上下文与留存。** 每次 `chat` 保存有序的 `element@version` 及渲染区段。语言选择、模板插值、工具 schema 投影、宿主提示及分页结果需有来源，分别记录「已加载的具体片段」和「省略原因」。L0 默认只留结构、身份、用量与状态。L1 加参数/结果摘要。L2 仅在启用的本机环境留经脱敏的正文，配置访问范围、期限及清理。公开静态元素从固定版本重建。动态私有正文超出留存范围时标记不可重建，主观评价转为证据不足。用 fixture provider 比较受测请求的实际载荷，可在不留存用户原文的环境验证记录器。[真实请求测试用 provider](../../../mt5agent/tests/fixture-provider.js) · [现有日志边界](../../../phoenix/integrations/sesame/README.md)

**配对实验与内核。** 同一案例、模型配置、数据快照和工具结果下交替运行两个新协议版本。replay 在分发前返回录制回执。sandbox 模式在独立低权限宿主进程及受限系统环境中运行原生代码或 stdio 子进程，只挂载临时目录与专用数据库，移除真实凭据并限制外连。纯计算可用固定输入真跑，交易、发布、用户文件写入接入模拟服务或隔离目标。用一次尝试访问宿主文件或非测试网络的探针验证边界。候选若调用未预期外部服务，实验失败。变更记录关联发现、案例、元素 from/to、实验和人工决定。阈值、重复次数和容许波动在实验前登记。低样本标明不确定。记录格式、匹配器、变异算子、采纳规则由人维护。候选 C 由在用版本 S 与固定匹配器裁决，晋升后重判，结论翻转转人工。同一修改不能同时改被测元素及其题目或评分规则。可回退到上一个已采纳的**同协议**接口面。[参考设计第 10、13 节](2026-11-21-plugin-optimization-loop.md) · [OTel 评分事件](https://github.com/open-telemetry/semantic-conventions-genai/blob/d0e74ba6c48bcc4ded473b1828a8212f06b23753/docs/gen-ai/gen-ai-events.md)

## 6. 逐包迁移清单

表中每个短名都有 `sesame/` 前缀。同一包只归一组。在 P1/P2 完成的试点直接计入相应组。实际工程顺序按包依赖图先提供方后消费方，安装依赖成环在构建时报告。跨包工作流放在同一个测试工作区验收。P3 通过后，P4 的包转换与 P5 的优化器可以并行，P6 同时验收两者。

| 组 | 数量 | 插件 ID 短名 | 每组额外验收 |
| --- | ---: | --- | --- |
| 知识与指引 | 10 | `user-guide`、`behavioral-finance`、`deep-reasoning`、`dow-theory`、`elliott-wave`、`ict`、`institutional-analysis`、`narrative-analysis`、`price-action`、`wyckoff` | 零工具包能发现、按需激活技能、读引用。只打开一项技能时，实发请求中仅出现该项正文。 |
| 解析、历史证据与数值计算 | 21 | `web-extract`、`rss-collect`、`market-data-parser`、`historical-evidence`、`abu-breakout`、`abu-exit-rules`、`abu-indicators`、`abu-ml-features`、`abu-model-lab`、`abu-moving-average`、`abu-parameter-search`、`abu-position-sizing`、`abu-price-structure`、`abu-seasonality`、`abu-similarity`、`abu-stock-screening`、`abu-trade-judges`、`abu-trade-metrics`、`abu-trend`、`abu-trend-pullback`、`abu-volatility` | 离线页面、feed、表格或数值 fixture 校验有效输出、坏输入的错误码和已声明产物，保留包内许可与来源。 |
| 已有 MCP 服务 | 1 | `quantskills-catalog` | 由真实 stdio 客户端做发现、分页、调用与结构化成功/错误响应测试。对带资源声明的包再验列举与读取。 |
| 跨包业务与编排 | 9 | `orchestration`、`auto-factor-mining`、`strategy-development`、`investment-research`、`trading-decision`、`research`、`ultra`、`judgment-evolution`、`kurumi-replay` | 逐包检查各自的工作流、状态或 Run 合约。联合测试覆盖产物进口、委派、取消/恢复、报告引用和越序记录。 |
| 核心宿主服务与呈现 | 8 | `canvas-control`、`configuration`、`data-access`、`memory`、`plugin-manager`、`reports`、`strategy-authoring`、`workspace` | 验证冷启动、主/子调用可见性、数据/资源引用、版本冲突、服务重启与宿主专用消费。 |
| 外部数据、运行引擎与执行 | 10 | `akshare`、`backtrader`、`binance`、`ccxt`、`financial-research`、`mt5`、`portfolio-execution`、`qmt`、`vnpy`、`web-sources` | 用隔离账户替身、冻结数据和受控进程验证分页、订阅、授权、结果未知、重试及清理。核对同一逻辑操作至多执行一次。 |

## 7. 验证与发布决策

本次已通过两份源码锁和开发 inventory 的只读校验，并完成 59 包的宿主静态解析、YAML 包识别探针和一例真实 MCP 调用。下表是实施时的验收任务。

| 层次 | 执行入口与判定 |
| --- | --- |
| 声明与覆盖率 | 现有 `node plugins/api-v1/scripts/inventory.mjs --check`、两目录的 `npm run check` 给出迁移前基线。重写这些入口读取新协议，校验全部 ID、能力、权限和贡献。新加确定性锁、元素差异、SemVer（删除/不兼容输入或输出、增量、纯文案分别分级）、无效 schema、重名、资源路径越界及文案溯源测试。 |
| 宿主集成 | 改造 `tests/plugin-authoring-host.test.mjs`，从插件仓执行时将 `SESAME_HOST_ROOT` 设为配套 `mt5agent` 路径，确认用例真正运行。宿主以 `node --test` 运行包加载、MCP、权限、Run、上下文及 activity journal 套件。对 421 项声明做全量绑定和消费方断言，对 293 项 Agent 能力验证工具清单及受控调用契约，对 128 项 host-only 验证 Agent 无法列出或调用。[宿主创作测试](../../plugins/api-v1/tests/plugin-authoring-host.test.mjs#L12) · [宿主验收](../../../mt5agent/tests/host-v2-plugin-acceptance.test.js) |
| 端到端与可观测性 | 打包后的桌面从空 profile 启动，走正常入口完成发现→加载→调用→查产物/错误→反馈。跑因子与策略跨包案例、带状态的中断/恢复及无工作流问答。检查实际 provider 载荷、step 与 spans。在 `phoenix/integrations/sesame` 运行 `python -m unittest discover -s .`，验证断线补采、去重及正文过期。[Run 测试](../../../mt5agent/tests/plugin-agent-tasks.test.js) · [日志测试](../../../mt5agent/tests/activity-journal.test.js) |
| 产物与采纳 | 从同一冻结源码独立构建两次，比较档案清单、包树、surface 和安装后的摘要。发布清单列出每个包及其验收证据。业务案例、优化器自举、全部正式包和实际发布装配分别签收。 |

三项最容易漏过的失败场景决定是否放行。

- **工具能列出，权限却放宽。** 比较主 Agent、受限子 Agent、宿主调用者和外部 MCP 客户端四份实际可见清单。对未授权主体直接调用也必须失败。交易、文件写入等探针使用隔离目标，并核验没有副作用。
- **Run 或工具超时后被执行两次。** 在分发后、写回执前注入中断，分别从宿主内和获准的外部 MCP 入口使用新请求 ID、同一逻辑操作键查询或重试，并追加一次同键异参的冲突测试。要求最多一次业务副作用，返回已有回执或明确的未知结果，恢复同一 Run。
- **静态锁正确，归因仍指错元素。** 在 fixture 中切换语言、触发预算裁剪、只激活一个技能，并从子任务直接调用模型。对照实际请求检查元素、片段与版本。本机 L2 过期后检查正文清除及证据不足标记。

**架构决策。** 影响选择的三点是全部插件能使用同一作者协议、业务与权限有可验证的边界、用户能还原模型实际看见的声明。采用唯一声明与共享 MCP 投影，保留受控的原生执行绑定。另一条可行路线是每包独立启动 MCP 服务，再通过进程间网关访问 Sesame。它便于独立部署，却要求先重新实现 Run 恢复、长订阅、宿主服务和权限传递。当前仅一个正式包已用 MCP 进程，另有 63 项 Run，因此独立服务作为包的执行选择即可。完成标准取决于新协议的真实发现、调用、追踪与验证，绑定位置由这些行为要求决定。
