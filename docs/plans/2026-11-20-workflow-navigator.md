# 流程导航（orch 插件）+ 原生步骤面板（宿主）+ 步骤轨迹（Phoenix）

> **2026-11-22：本计划已被取代。** 现行设计见 [协议迁移计划第 4 节](2026-11-22-sesame-plugin-protocol-migration.md)。步骤账本、就绪计算和对 Run 的观察移入本体，`orchestration` 只保留面向 Agent 的导航接口面。下文留作原型的设计记录。
>
> 随之要改的文案有三处，`2026-11-20-workflow-navigator-prompts/` 里的草稿尚未同步：
>
> 1. 流程提示里的 `task` 和所有 `_task` 示例，由 `{"stage": "<计划> <工作流> <步骤>", "iteration": n}` 改为 `{"step": "<步骤>"}`。
> 2. `workflow_step` 的用法说明改为：委派 Run 时带上流程提示里的 `task`，这一步会自动显示为进行中并关联该 Run，不必另报 `started`；自己动手做的步骤，开始时报 `started`。
> 3. `runs` 参数的说明改为：只在派发时没带 `task` 的情况下，用来把 Run 补挂到这一步。

## Context

`auto-factor-mining` 与 `strategy-development` 各新增了一份产物依赖工作流 `references/workflow.yaml`（每步 `requires / uses / produces`，前置齐全即可执行，无固定顺序）。目前它们只登记为知识参考，**没有任何代码解析**；主 Agent 在跨多个插件的流程里靠散文提示自己记位置，容易迷失。Phoenix 侧（`phoenix/integrations/sesame`）只能按"回复"和"插件 workflow 阶段"计时，没有计划/步骤/产物的概念，时间、token、工具调用无法归因到工作步骤。

本次把工作流白盒化，三件事：

1. **运行时导航**：实质任务开始时主 Agent 开立计划；每完成一步，导航器按依赖关系立即返回新的流程提示。
2. **宿主原生步骤面板**：前端实时显示计划各步骤状态。
3. **步骤轨迹导出与分析**：Phoenix 集成按步骤导出轨迹，量化效率、归因、对比修改前后。

## 已确认的决策

| 问题 | 结论 |
| --- | --- |
| 实现方式 | orch 获得真实能力（计划台账 + 就绪计算），不再是纯知识插件 |
| 规划范围 | 仅实质任务（多步骤、需委派或匹配某个 workflow.yaml）；日常问答与单步请求不建计划 |
| 唤醒时的提示 | 只靠工具返回值与提示词；不加生命周期钩子，不改宿主消息路径 |
| 前端可视化 | 宿主原生面板（mt5agent 新增路由 + React 组件） |
| Phoenix 呈现 | 并入现有 `Sesame` 项目；同一计划用 Session 归组 |
| Ultra | 不动 |
| 工作流可见性 | 只给主 Agent：导航工具仅主 Agent 可用；子 Agent 只拿单步短任务，不接触工作流与计划、不自行推进后续步骤；同一步骤同一时刻只允许一个执行者，避免多个子 Agent 争抢 |
| 防漏看 | orch 的 prompt.md 用宿主已有的 `{{discoverable_plugins}}` 占位符把全部可发现插件常驻主 Agent 系统提示；带工作流的插件在描述里写明工作流 id；导航器另外返回精确的工作流目录（所属插件、是否已加载） |
| 能力映射 | 在两份 workflow.yaml 增加"标签 → 插件#能力"映射；流程提示里每个就绪步骤列出真实能力和所属插件，并标出未加载或未安装的 |

## 总体结构

```
workflow.yaml（各业务插件，knowledge id=workflow）
      │ host.plugins.read
      ▼
orch 导航器 ──写──► 插件状态 plans / plan_events / owners（app.sqlite entities）
  ▲   │ 返回流程提示（就绪步骤 + 每步可照抄的 task 标签）   │                │
  │   ▼                                                    │ 宿主路由        │ 只读 SQLite
主 Agent ──带 _task:{stage,iteration} 派发 Run──► 宿主 Run 记录 + 活动日志   ▼                ▼
                                                    原生步骤面板      Phoenix 步骤轨迹
```

**步骤身份**有两路显式证据，不靠名称或时间猜测：

- 计划事件：每次 `workflow_plan` / `workflow_step` 调用（含被拒绝的）落一条记录，带模型工具调用 id（与活动日志 `tool.call_id` 相同）。只读的 `workflow_status` 不写事件，分析时按工具名识别。
- Run 标签：`task.stage = "<计划id> <工作流id> <步骤>"`（空格分隔，三段）、`task.iteration`。计划 id 是导航器生成的短标识。标签必须自带计划 id，因为 Phoenix 的 span 写入后不可改，导入子任务回复时就要知道它属于哪个计划；用空格而非 `/` 是因为现有 `workflow_runs.py` 的阶段正则不接受 `/`。

---

## Part A — sesame 仓库：orch 导航器

目录 `sesame/plugins/api-v1/packages/orchestration`，写法照搬 `packages/ultra`（`index.js` + `src/*`，`createCapabilities(host)`，`host.state` 带版本 CAS）。

### A1 工作流定义：发现、解析、校验

- **发现**（`src/catalog.js`）：`host.plugins.search()` → `host.plugins.read(id,{part:'manifest'})` 找 `knowledge` 里 `id:"workflow"` 的条目 → `read(id,{part:'resource',path})` 读正文（分页读完）。按插件 revision 缓存。不需要特权 scope。
- **解析**（`src/workflow-yaml.js`）：手写严格 YAML 子集解析器（仓库禁止未声明依赖）。支持注释、顶层 `workflow / goal / steps / outcomes`、步骤键 `requires / requires_any / requires_if_valid / uses / uses_any / produces / fallback / when`、行内数组、带引号字符串。未知键、制表符、重复步骤一律报错并给出行号。
- **校验**：每个产物至多一个生产步骤；依赖无环；没有生产步骤的产物视为外部输入；`fallback` 指向的工作流不能成环。
- **新增可选声明 `outcomes`**：如 `outcomes: {SanityResult: [pass, fail], FactorDecision: [accept, revise, reject]}`。有它才能拒绝写错的结果（如 `passed`），否则一个笔误就会让下游永久等待。在两份现有 YAML 里补上（内容即文件中已有注释所述）。
- **新增可选声明 `bindings`**：`uses` 标签 → 一个或多个真实能力 id（`插件#能力` 或 `host.*`）。解析时核对所指插件是否已安装、是否已加载、能力是否存在。两份 YAML 里有把握的先填，没有明确对应的标签（如 `lean.*`）保持未映射并在交付时列给你确认。
- **目录**：除 YAML 工作流外，目录还列出各插件声明的 workflow 型能力入口，统一给出所属插件、状态（已挂载 / 已加载 / 仅可发现）。`workflow_status` 在没有活动计划时返回目录；开立临时计划时若存在已声明工作流，返回里会提醒。

### A2 状态与解析语义

状态集合（document 模式，private）：

- `plans`：键 = 计划 id。整份计划：来源插件及 revision、YAML 内容 sha256、条件、各步骤状态与迭代、产物及版本、目标、父计划链接。
- `plan_events`：键 = `<计划id>:<工具调用id>`（天然幂等）。每次 `workflow_plan` / `workflow_step` 调用一条小记录：序号、时间、会话、步骤、迭代、上报产物、关联 Run 及核对结果、是否被拒绝或违规、转移后的 `ready` 集合。
- `owners`：键 = 主会话 id → 活动计划栈。

计划、事件、指针在同一次 `host.state.commit` 中原子写入；并发调用按版本冲突重试（同 `ultra/src/state.js` 的 `patch`）。备注与引用限长，单份计划远小于 256 KiB。

解析器 `src/resolver.js`（纯函数；每次调用现算，不存中间结论）：

- **产物可用**：开立时声明（`have`）或由已上报步骤产出，且未过期。限定要求 `Name:outcome` 只有上报结果相同才满足；被任何步骤限定的产物，上报时必须带结果。
- **步骤就绪**：`requires` 全满足；`requires_any` 至少一项；`when` 条件为真；且步骤在通往目标的反向路径上（目标 = `goal` + 条件为真的 `when` 步骤的产物；`requires_if_valid` 也算路径上的边）。
- **`requires_if_valid`**：仅当本步骤 `requires` 中的产物都"有效"时才生效。有效 = 其当前（未过期）结果不违背工作流里任何对它的限定要求，例如 `SanityResult=fail` 违背 `SanityResult:pass`，此时 `decide` 立即就绪。生效后，若某项的生产步骤已被明确放弃（`skipped`），该项放行。
- **失败与放弃**：`failed` 的步骤仍可重试，下游继续等待，提示里写明"重试或放弃"；`skipped`（必须附说明）表示本计划不再执行它。
- **重做与过期**：对已完成步骤上报 `started` 即开启新迭代。步骤首次上报时快照它消费的产物版本；产物换新版本后，凡消费过旧版本的下游产物逐级过期，相应步骤回到待办。
- **目标暂不可达**（如 `FactorDecision=revise / reject`）：提示给出专门状态，说明被哪个限定阻断、哪些上游步骤可重做，以及可关闭计划。不自动推进。
- **回退 `fallback`**：步骤上报 `failed` 且指明 `fallback:"<工作流id>"` 时，导航器开一个子计划压入计划栈，把缺口产物（`gap`，须是子工作流的外部输入，如 `StrategyFactorGap`）作为其已有输入。子计划完成或关闭后出栈，父步骤以新迭代重新就绪。栈深有上限，同一工作流不重复入栈。
- **只推荐，不拦截**（2026-11-21 修订）：依赖的作用是每完成一步就推荐依赖已齐的下一批步骤。对未就绪步骤上报 `started` 或 `done` 都照常记录，标记为偏离（字段可沿用 `violation`），并在 `attention` 里列出缺什么；其产物照常可用。只有无法记账的上报才报错（未知步骤或产物、未声明的结果取值、不属于本会话或尚未结束的 Run）。不能缺的前置由能力自身校验。
- **一步一个执行者**：对进行中的步骤再次上报 `started` 不新开一轮，`attention` 提示它已在进行并给出已关联的 Run；并行只发生在不同步骤之间，而每个产物只有一个生产步骤，所以并行步骤不会写同一产物。一个步骤可以拆成多个短任务（多个 Run 共用同一标签），由主 Agent 汇总后上报一次 `done`。
- **完成不是终态**：目标产物齐全时计划标为完成，但 `revise`（如用户随后要求报告，条件变化）可以重新打开。条件键必须是工作流里出现过的 `when` 标志。

### A3 工具

`plugin.json` 用 `main_tool_names` 把三个 Agent 工具限定为主 Agent；`permissions` 为空（只用 `host.state / host.plugins / host.runs` 端口）。产物一律用与 YAML 相同的写法：`"FactorSpec"`、`"SanityResult:pass"`。

| 工具 | 输入要点 |
| --- | --- |
| `workflow_plan` | `action: open / revise / close`；`workflow`（已声明的工作流 id）**或** 临时计划 `steps:[{step,title,after?}]`（平铺列表，最多 20 步，拒绝成环）；`title`；`have`（已有输入与可复用产物，复用须附 `refs` 或说明）；`conditions`；已有活动计划时须 `supersede:true`（旧计划记为放弃） |
| `workflow_step` | `step`；`status: started / done / failed / skipped`；`produced`；`refs`；`runs`（Run id）；`fallback` + `gap`；`note`（失败与放弃必填）。`started` 可省略，但委派 Run 前建议先报，以便提前关联 |
| `workflow_status` | 默认只返回就绪/进行中/需注意；`full:true` 返回全部。会用 `host.runs.list` 核对本会话里带该计划标签、已结束但尚未上报的 Run |
| `workflow_board`（仅宿主可调） | 给前端的完整看板：全部步骤、状态、依赖层级、迭代、等待原因、关联 Run 及状态 |

**流程提示**（每次调用都返回，保持紧凑）：计划概况与进度；`ready`（每步的 requires / uses / produces、所属插件、可照抄的 `task:{stage, iteration}`）；`running`；`waiting`（缺什么、被谁阻断）；`attention`；一句 `next`。**出错时也返回同一份提示**，另加 `error:{code,message,fix}`（如 `unknown_step` 附最接近的名称、`outcome_required` 附允许值、`run_unsettled`、`plan_active`）。

**Run 核对**：`done` 带 `runs` 时用 `host.runs.read` 逐个读取。不属于本会话的拒绝；`interrupted` 或仍在运行的拒绝并提示等待/恢复；已结束的（`completed / cancelled / unknown`）记录状态、是否带错误、标签是否匹配；未打标签的接受但标记。

### A4 知识更新

- `prompt.md`：去掉"纯知识插件"的表述；新增流程导航原则——实质任务先看目录再 `workflow_plan`；每完成一步立即 `workflow_step`；被唤醒、上下文被压缩或不确定位置时先 `workflow_status`；用 Run 执行步骤时把提示里的 `task` 作为 `_task` 传入；计划不增加授权；轻量任务不建计划。
- `prompt.md` 明确分工：流程导航只属于主 Agent。委派时只给子 Agent 本步骤的短任务（目标、输入及引用、完成判据、所需能力），不传 workflow.yaml 和计划，不让它推进后续步骤；子 Agent 交回结果后由主 Agent 上报。
- `prompt.md` 末尾加"可发现插件"一节，正文用宿主占位符 `{{discoverable_plugins}}`（`mt5agent/modules/agent/plugin-registry.js:796` 会替换为当前全部可发现插件的 `id: 描述`）。
- `auto-factor-mining` 与 `strategy-development` 的 `plugin.json` 描述和 `prompt.md` 各加一句，写明所提供的工作流 id 及"用 `workflow_plan` 开立"。
- `skills/coordinate-research/SKILL.md`：加"实质任务先建立流程计划"一节（仍只有这一个 skill）。
- 新增 `references/workflow-navigation.md`：定义契约与语义、三个工具的调用示例、`_task` 在 `host_agent_run` / 直接 run 型工具 / `host_capabilities_invoke` 上的写法、重做与回退、临时计划、业务插件如何提供 workflow.yaml。在 `plugin.json` resources 与 `capabilities.json` knowledge 中登记。
- 修正过期表述：`references/workflow-plans.md:8` 与 `SKILL.md:57` 提到的 Auto Factor Mining `config.workflow` 已不存在。
- 保留现有测试要求的 `###` 标题、JSON 示例和宿主名称字符串；新文本不出现已移除的 `agent_*` 别名。

### A5 守卫测试与发布物

orch 目前被测试钉为纯知识插件，按新职责改写（保留"Agent 执行与 Run 控制属于宿主"的原意：只允许导航函数）：

- `tests/orchestration-host-only.test.mjs`：改为断言"恰好这四个 immediate 函数、effects 仅 state/read、无 hooks/sources/services/views/artifactSchemas、三个状态集合、entry 为 `index.js`"。
- `tests/default-guide-boundaries.test.mjs`：把 orchestration 从与 user-guide 共用的循环里拆出来。
- `tests/canvas-memory-contracts-host.test.mjs:262-280`、`tests/inventory-taxonomy.test.mjs:69`：同步预期。
- `inventory-policy.json`：orch 的 `implementationKinds` 改为 `["function"]`，更新中英文摘要与依赖说明；`plugin.json` 的 description 同步。
- 新增 `tests/orchestration-navigator.test.mjs`：解析两份真实 YAML；表驱动的解析器场景（正常路径、`SanityResult:fail`、`revise` 后重做、`reject`、策略 `factors` 回退到因子开发、`report` 有无条件、完成后因条件变化重开、开立时复用、失败/放弃）；随机事件序列的性质测试——任何状态下每个未完成的必要步骤都恰好落在 就绪 / 进行中 / 有原因的等待 / 有原因的不可达 之一；处理器用假 host（仿 `ultra/tests/fixture.js`），含并发与幂等。
- 重新生成：`node scripts/inventory.mjs --write`、`npm run lock`（两份 YAML 改动后 optional 侧同样重新生成）。
- 边界复核 `tests/fixtures/plugin-boundaries-reviewed-changes.json`：orch 现有两条已批准条目（`plugin.json`、`capabilities.json/knowledge`）的摘要会失效，需更新；另为每个 `capability:*` 和 `capabilities.json/stateCollections` 新增条目。用 `node scripts/verify-plugin-boundaries.mjs --review <新文件>` 生成，理由注明"2026-11-20 用户明确要求 orch 提供运行时流程导航"。基线文件不动。
- 版本 3.3.0 → 4.0.0（`plugin.json` 与 `package.json` 一致）；`engines.sesame` 按原生入口实际需要核定（参考 ultra）；同步 `plugins/api-v1` 文档中称 orch 为纯知识的说法。

---

## Part B — mt5agent：原生步骤面板

照搬 Ultra 状态条的整条链路（插件状态 → 宿主路由 → React Query → 组件）。

- **读取与路由**：新增 `modules/agent/workflow-plan.js`，仿 `conversation-commands.js` 的 `readUltraState`，沿用它的五项可用性检查（主会话、插件就绪、未禁用、对该会话可用、会话未单独停用），以 `consumer:'host'` 调 `sesame/orchestration#workflow_board`，只投影白名单字段（不含备注等自由文本）。在 `modules/agent/server.js:247` 旁加 `GET /conversations/{id}/workflow-plan` → `{available, plan|null}`。
- **前端**：
  - `modules/frontend/src/lib/api/workflow-plan.ts`：类型、query key、`useWorkflowPlan`（仿 `lib/api/ultra.ts`，保留轮询兜底）。
  - `modules/frontend/src/features/conversation/workflow-plan.tsx` + `.css`：挂在 `composer-status.tsx`。紧凑条显示"流程 5/11 · 就绪 2"，点开为步骤面板：按 就绪 / 进行中 / 等待 / 完成 / 需注意 分组，显示依赖层级、迭代次数、等待原因；点击关联 Run 用工作区 store 的 `openRun` 打开现有 Run 标签页。
  - `modules/frontend/src/app/event-stream.tsx`：新增 `host.state.committed` 分支（`pluginId === 'sesame/orchestration'` 时去抖失效该查询，其他插件保持原默认行为）；在 `run.updated` 处与 `refreshUltra()` 并列刷新。
  - 文案沿用内联 `t({'zh-CN':…, en:…})`。
- **契约与测试**：`docs/openapi.yaml` 增加路径与 schema，过 `tests/openapi-source-parity.test.js` 与 `npm run check:api`；读取器测试仿 `tests/conversation-commands.test.js:194-221`（可用、子会话、不存在、已禁用）；Playwright 脚本 `tests/workflow-plan-ui.cjs` 仿 `tests/ultra-status-ui.cjs`，加 `package.json` 的 `pretest:/test:` 条目；面板只在 `ComposerStatus` 内渲染（`composer.tsx:183`，就绪后才挂载），并把新路由加入 `tests/progressive-startup-ui.cjs:57` 的启动期 503 模拟名单。

---

## Part C — phoenix/integrations/sesame：步骤轨迹

保持现有约束：只用标准库、只读打开 `app.sqlite`、确定性 span id、只写结构化标识（不写标题、备注、对话或工具参数正文）。

### C1 读取与归因（离线，纯函数）

- **`plan_source.py`（新）**：从 `entities` 读 `plugin:sesame/orchestration:v2-state/plans` 与 `…/plan_events`（事件按主键前缀范围读，同 `workflow_runs._HISTORY` 的做法），字段严格校验，畸形记录计数后跳过。
- **`step_trajectory.py`（新）**：把计划事件、Run 记录、活动日志拼成"步骤执行" = （计划, 步骤, 迭代）。
  - **Run 模式**：事件 `runs` 列出的 Run 与标签匹配的 Run，连同后代 Run（`parentRunId`）和它们的子任务回复（日志 `run_id`）。同一 Run 多次尝试合并，尝试次数作为指标。
  - **内联模式**（主 Agent 自己完成的步骤）：按模型调用划分，不按时间——从发出上一次导航调用的那次模型请求之后，到发出本步骤 `workflow_step(done|failed)` 的那次模型请求为止，连同这些请求发出的工具调用；可跨同一计划的多条主回复。导航调用通过工具调用 id 与事件精确对接。
  - **归因标记**：`run`、`inline`、`merged`（同一次模型请求里上报了两个步骤，不拆分成本）、`unattributed_tail`（计划放弃时的尾段）。其余主回复内容记为"协调"，其中 `workflow_*` 调用单列为导航开销。
  - **主回复归属计划**：含该计划的导航调用，或由该计划某个 Run 的完成通知触发（`run_notification.responseId`，按 responseId 去重）。
  - **指标**：墙钟/排队/运行/暂停时长、回复数、模型调用与 token（输入/输出/缓存）、工具调用数/时长/错误（按工具）、子 Run、状态、迭代、调度延迟（派发时刻 − 步骤首次进入 `ready` 的时刻）。计划级：协调占比、导航开销、实际并行度与可并行度、违规与被拒次数、未打标签 Run、归因覆盖率。宿主重启截断的活动打标并排除出耗时中位数（与现有 `summarize` 对 `last_observed` 的处理一致）。
  - **能力映射只作观察指标**：每次步骤执行记录"声明的能力是否被调用"和"声明外的工具调用数"，不作为违规判定。`bindings` 只列核心能力，声明外的调用多数是正常的辅助调用（读输入、读方法、写报告）。导航器同样不据 `bindings` 拦截任何调用；流程提示里的 `uses` 对主 Agent 是建议，`allowedCalls` 仍由主 Agent 按任务实际需要决定。
- **命令**：`sesame_analysis.py` 新增 `steps export`（JSONL，`sesame.step-trajectory/1`，每次步骤执行一条含有序事件时间线，另每个计划一条）与 `steps summary`（按工作流定义摘要、指令指纹、模型分组的每步中位耗时 / token / 错误率 / 重做率与占比，用于修改前后对比；`merged` 的执行不参与对比）。

### C2 并入 Phoenix `Sesame` 项目

- 改 `journal_source.py` 的导入：子任务回复若其 Run（或最近的祖先）带计划标签，就发布到 `step:<run_id>` trace，挂在步骤 CHAIN 根节点下；此时子 span 的键加活动 id 前缀（同一 trace 里多条回复的 `model:1` 否则会互相覆盖）。
- 游标锚点改为取该活动实际发布的根 span（否则最后一条活动被并入步骤 trace 后锚点查不到，每个周期都会从头重放）。
- 步骤根节点由独立的 `sync_steps` 发布（沿用 `sync_workflows` 的"每周期重算 + 已发布 id 缓存 + 每小时核对"模式），只在 Run 进入不可恢复的终态后发布。
- 主回复仍各自成 trace，加 `session.id = <计划id>`；内联片段插入 CHAIN"步骤片段"节点并收纳其中的模型请求。
- 属性：`sesame.plan.id`、`sesame.workflow.id`、`sesame.step.id`、`sesame.step.iteration`、`sesame.step.mode`、`sesame.step.evidence`。
- 没有计划的活动与今天的输出逐字节相同。
- `sesame_analysis.summarize()` 改为沿 `parent_id` 归到所属 AGENT 节点再统计工具调用（步骤 trace 内可有多条回复，按 trace 计数会重复）。

### C3 第二批（核心跑通后再做）

计划概览 trace（根 + 每次步骤执行一个子节点，键含关闭序号）、`steps report` HTML 页（计划甘特 + 步骤表，随采集周期刷新）、步骤节点的 `step_quality` 评分字段。

### 复用与测试

- 复用：`sesame_source._span/_millis/_put_id/_tool/_usage/_put_model/_database/journal_info`，`workflow_runs._record/_history`，`workflow_monitor._interval/_run_attrs/_status`，`sesame_analysis.digest/native_span/publish_records`。
- 测试（unittest，临时 SQLite 夹具，仿 `test_journal_source.py`）：`test_plan_source.py`；`test_step_trajectory.py`（Run 模式、内联模式、merged、跨回复、放弃尾段的黄金 JSONL）；扩充 `test_journal_source.py`（并入步骤 trace 后游标不重置、键不冲突、无计划活动输出不变）和 `test_sesame_analysis.py`（summarize 不重复计数）。更新 `README.md`。

---

## 实施顺序与关口

1. **解析器与解析语义**（纯逻辑）。关口：两份真实 YAML 解析通过；全部场景与性质测试通过。
2. **插件接入**：入口、状态、四个能力、目录发现、幂等提交；同一次提交内改完守卫测试、清单、锁、边界复核。关口：`npm test`、`npm run test:sdk`、`npm run check`、边界与清单检查全绿。
3. **知识文本** + 开发宿主冒烟。关口：真实模型跑通因子开发的正常路径与 `SanityResult:fail` 分支，Run 记录带上标签。
4. **宿主面板**（Part B）。关口：读取器测试、OpenAPI 对照、Playwright 脚本；用第 3 步的任务看面板实时变化。
5. **Phoenix 离线**（C1）。关口：夹具黄金输出；对第 3 步产生的真实数据导出并人工核对一个计划。
6. **Phoenix 发布**（C2）。关口：游标与键冲突的回归测试；旧数据不变。
7. **第二批**（C3）。

## 验证

- **插件仓库**（`sesame/plugins/api-v1`）：`npm test`；设 `SESAME_HOST_ROOT=E:\brief2great\sesame\mt5agent`、`SESAME_PLUGIN_SDK_LOADER=…\mt5agent\modules\plugins\sdk-loader.js` 后 `npm run test:sdk`；`npm run check`；`node scripts/verify-plugin-boundaries.mjs --check`；`node scripts/inventory.mjs --check`。
- **宿主**（`mt5agent`）：`npm test`、`npm run check:api`、`npm run build:frontend`、新增的 `test:workflow-plan-ui`。
- **端到端**：用 `scripts/assemble-official-plugins.mjs --source <sesame 仓库的核心插件目录>` 装配后启动宿主；发起一次因子开发任务，检查计划开立、每步完成后提示更新、失败与重做分支、面板实时刷新、`entities` 里的计划与事件、Run 记录里的 `task.stage`。
- **Phoenix 集成**（`phoenix/integrations/sesame`）：`python -m unittest discover -s . -p "test_*.py"`；`python sesame_analysis.py steps export --output <文件>` 对真实工作区只读导出；`.\local.ps1 start` 后在 Sesame 项目查看步骤 trace 与 Sessions，确认 `summary` 数字不重复计数。

## 约定与需要你留意的点

- **`requires_if_valid` 的解释**见 A2，是我对 YAML 的理解；若本意不同请指出，只影响解析器一处规则。
- **两份 workflow.yaml 会加一段 `outcomes:`**（把现有注释里的取值写成声明）。其余内容不动。
- **`uses` 是抽象标签**：导航器只把它作为提示展示，不映射到真实能力。`strategy.development` 里的 `lean.*` 在策略插件中没有对应能力（现为 SVL/Backtrader），建议之后在 YAML 里补真实能力映射。
- **导航靠 Agent 主动调用**：不加钩子的前提下，它是强提示而非强制。缓解手段是 `done` 可不带 `started`、`workflow_status` 自动核对已结束的 Run、计划可显式放弃；这三项的实际遵循率会在分析里体现（违规、被拒、未打标签、覆盖率）。
- **导航有开销**：每步多一次 `workflow_step` 调用和一轮模型往返，分析里单列。
- **内联步骤的精度**：主 Agent 自己完成的步骤按模型请求划分；想要更细，就把该步骤交给 Run 执行。
- **Ultra 派发的分支**不带步骤标签，在分析里计为未打标签的 Run。
- **发布**：宿主安装包固定插件归档版本。本计划覆盖源码与开发环境验证，不含插件归档发布和应用版本更新。
- Windows 下插件仓库需保持 LF 字节（`core.autocrlf=false`），否则锁文件摘要会变。
