# 导航工具的模型可见文本（写入 `capabilities.json`）

目标文件：`plugins/api-v1/packages/orchestration/capabilities.json` 的 `capabilities`。宿主把 `description` 与 `usage` 各字段拼成工具说明给模型看，所以这里的文字就是提示词的一部分。结构仿 `packages/ultra/capabilities.json` 的 `ultra_status`。

四个能力的共同字段：`kind: "function"`、`execution: "immediate"`、`binding: {type: "native", name: <同 id>}`、`outputSchema: {"type": "object", "additionalProperties": true}`。前三个 `consumers: ["agent"]`，并在 `plugin.json` 的 `main_tool_names` 中列出；`workflow_board` 的 `consumers: ["host"]`。

---

## workflow_status

- `effects`: `["state.read", "read"]`
- `description`：

  > 查看流程导航的当前位置：有活动计划时返回就绪、进行中、等待的步骤和下一步提示；没有活动计划时返回已安装插件声明的工作流目录。只读，不改变计划。

- `usage.purpose`：同 `description`。
- `usage.inputs`：

  > 不需要参数。full 为 true 时另外返回已完成、已放弃的步骤和全部产物。

- `usage.outputs`：

  > 流程提示：plan（id、标题、工作流、目标、状态、进度）、ready（现在可执行的步骤，各含输入及引用、对应的真实能力、产物和可照抄的 task 标签）、running、waiting（缺什么、为什么）、attention、next。没有活动计划时 plan 为 null，catalog 列出可开立的工作流（id、目标、所属插件、是否已加载）和各插件的工作流型能力入口。

- `usage.prerequisites`：

  > - 仅主 Agent 可用。

- `usage.limitations`：

  > - 被完成通知唤醒、上下文经过压缩或不确定做到哪一步时先调用它，不凭记忆推进。
  > - attention 会指出带本计划标签、已经结束但还没上报的 Run；它不会替你上报，读取该 Run 的真实输出后用 workflow_step 上报。
  > - 目录只列已安装且未禁用的插件；所属插件未加载时先 plugin_read、plugin_load。

- `inputSchema`：

  ```json
  {
    "type": "object",
    "properties": {
      "full": { "type": "boolean", "description": "为 true 时另外返回已完成、已放弃的步骤和全部产物。" }
    },
    "required": [],
    "additionalProperties": false
  }
  ```

---

## workflow_plan

- `effects`: `["state.read", "state.write", "read"]`
- `description`：

  > 为当前实质任务开立、调整或关闭流程计划。按已声明的产物依赖工作流（或几步平铺的临时计划）记录目标、已有输入和条件，返回现在可以执行的步骤。只记录和提示，不执行步骤，不授予权限。

- `usage.purpose`：同 `description`。
- `usage.inputs`：

  > action=open：title 必填；workflow 传已声明工作流的 id（先用 workflow_status 看目录），没有适用的工作流时改传 steps（[{step,title,after?}]，2–20 步）。have 列出已具备的输入和核对后可复用的产物，写法与工作流定义相同，如 "ResearchRequest"、"SanityResult:pass"；工作流的外部输入必须在此声明。refs 给出产物的固定引用，conditions 打开条件步骤，如 {"user_requests_report": true}。已有活动计划时须 supersede=true。action=revise：补充 have、refs 或改变 conditions，已完成的计划也可以这样重新打开。action=close：outcome 为 completed 或 abandoned，放弃时 note 必填。

- `usage.outputs`：

  > 与 workflow_status 相同的流程提示，另有 accepted 表示本次调用是否生效。出错时 accepted 为 false，error 给出 code、message 和 fix，流程提示照常返回。

- `usage.prerequisites`：

  > - 仅主 Agent 可用。
  > - 多步骤、需要委派或目标与某个已声明工作流相符的任务才建立计划；日常问答和单步轻量请求不建。

- `usage.limitations`：

  > - 一个主会话同时只有一个活动计划。
  > - 复用旧产物前先核对品种、周期、数据版本和评价证据是否仍然适用；have 中声明的内容由你负责属实。
  > - 目标产物齐全时计划自动完成，不需要再调用 close。
  > - 计划不增加工具、数据或交易权限，不代替真实的 Run 结果、评价证据和报告交付。

- `inputSchema`：

  ```json
  {
    "type": "object",
    "properties": {
      "action": { "type": "string", "enum": ["open", "revise", "close"], "description": "open 开立；revise 补充已有输入、引用或改变条件；close 关闭。" },
      "title": { "type": "string", "minLength": 1, "maxLength": 120, "description": "任务标题。open 必填。" },
      "workflow": { "type": "string", "minLength": 1, "maxLength": 64, "description": "已声明工作流的 id，如 factor.development。与 steps 二选一。" },
      "steps": {
        "type": "array", "minItems": 2, "maxItems": 20,
        "description": "没有适用的已声明工作流时的临时计划。after 里的步骤完成后本步骤才就绪。与 workflow 二选一。",
        "items": {
          "type": "object",
          "properties": {
            "step": { "type": "string", "pattern": "^[a-z][a-z0-9_]{0,47}$", "description": "步骤名：小写字母、数字、下划线。" },
            "title": { "type": "string", "minLength": 1, "maxLength": 120, "description": "这一步要完成什么。" },
            "after": { "type": "array", "maxItems": 19, "items": { "type": "string" }, "description": "必须先完成的步骤名。" }
          },
          "required": ["step", "title"],
          "additionalProperties": false
        }
      },
      "have": {
        "type": "array", "maxItems": 64,
        "items": { "type": "string", "pattern": "^[A-Z][A-Za-z0-9]{0,63}(:[a-z][a-z0-9_]{0,31})?$" },
        "description": "已经具备的输入和核对后可复用的产物：\"Name\" 或 \"Name:outcome\"。"
      },
      "refs": {
        "type": "object", "maxProperties": 64,
        "additionalProperties": { "type": "string", "minLength": 1, "maxLength": 500 },
        "description": "产物名 → 固定引用（Run id、成果引用、数据集 id、报告路径等）。只放定位信息，不放正文。"
      },
      "conditions": {
        "type": "object", "maxProperties": 16,
        "additionalProperties": { "type": "boolean" },
        "description": "条件步骤的开关，键是工作流里声明的条件名。"
      },
      "supersede": { "type": "boolean", "description": "已有活动计划时开立新计划必须为 true；旧计划记为放弃。" },
      "outcome": { "type": "string", "enum": ["completed", "abandoned"], "description": "close 时的结局。目标产物未齐全时只能是 abandoned。" },
      "note": { "type": "string", "minLength": 1, "maxLength": 500, "description": "说明。放弃计划时必填。" }
    },
    "required": ["action"],
    "additionalProperties": false
  }
  ```

---

## workflow_step

- `effects`: `["state.read", "state.write", "read"]`
- `description`：

  > 上报流程计划中一个步骤的进展（开始、完成、失败或放弃），并立即取得新的流程提示。每完成一步就调用一次；后续该做什么以返回值为准。

- `usage.purpose`：同 `description`。
- `usage.inputs`：

  > step 是当前计划里的步骤名，status 为 started、done、failed 或 skipped。done 默认该步骤声明的产物全部产出；produced 只需列出要带结果的产物，如 ["SanityResult:fail"]，声明了结果取值的产物必须带结果。refs 登记产物的固定引用，供后续步骤和短任务使用。runs 列出执行这一步的 Run id。failed、skipped 必须写 note。步骤声明了回退工作流而自身无法完成时，用 status=failed 加 fallback（回退工作流 id）和 gap（交给回退工作流的缺口产物）。

- `usage.outputs`：

  > 新的流程提示（与 workflow_status 相同），另有 accepted。出错时 accepted 为 false，error 给出 code、message 和 fix，流程提示照常返回。

- `usage.prerequisites`：

  > - 仅主 Agent 可用，且已有活动计划。
  > - 上报的结果和引用必须来自实际的 Run 输出或成果，不能凭预期填写。

- `usage.limitations`：

  > - started 可以省略；委派 Run 之前先报 started，这一步会立刻显示为进行中，避免重复派发。对进行中的步骤再次上报 started 不会新开一轮，attention 会提示它已在进行。
  > - 依赖只用于推荐下一步，不拦截。对还没被推荐的步骤上报 started 或 done 会照常记录并标记为偏离，attention 列出缺什么；确有理由时在 note 里说明。
  > - 对已完成的步骤上报 started 即开启重做；其产物更新后，用过旧版本的下游产物自动失效。
  > - runs 中的 Run 必须属于本会话且已经结束；仍在运行或处于中断的会被拒绝。
  > - 同一步骤同一时间只交给一个执行者。拆成多个短任务时全部带同一个 task 标签，汇总后上报一次 done。

- `inputSchema`：

  ```json
  {
    "type": "object",
    "properties": {
      "step": { "type": "string", "pattern": "^[a-z][a-z0-9_]{0,47}$", "description": "当前计划里的步骤名。" },
      "status": { "type": "string", "enum": ["started", "done", "failed", "skipped"], "description": "started 开始（已完成的步骤表示重做）；done 完成；failed 这次没有得到产物，可重试；skipped 本计划不再执行。" },
      "produced": {
        "type": "array", "maxItems": 32,
        "items": { "type": "string", "pattern": "^[A-Z][A-Za-z0-9]{0,63}(:[a-z][a-z0-9_]{0,31})?$" },
        "description": "要带结果的产物：\"Name:outcome\"。必须是该步骤声明的产物。"
      },
      "refs": {
        "type": "object", "maxProperties": 32,
        "additionalProperties": { "type": "string", "minLength": 1, "maxLength": 500 },
        "description": "产物名 → 固定引用。"
      },
      "runs": {
        "type": "array", "maxItems": 16, "uniqueItems": true,
        "items": { "type": "string", "minLength": 1, "maxLength": 190 },
        "description": "执行这一步的 Run id。"
      },
      "fallback": { "type": "string", "minLength": 1, "maxLength": 64, "description": "与 failed 一起使用：该步骤声明的回退工作流 id。" },
      "gap": { "type": "string", "pattern": "^[A-Z][A-Za-z0-9]{0,63}$", "description": "与 fallback 一起使用：交给回退工作流的缺口产物，必须是它的外部输入。" },
      "note": { "type": "string", "minLength": 1, "maxLength": 500, "description": "说明。failed、skipped 必填。" }
    },
    "required": ["step", "status"],
    "additionalProperties": false
  }
  ```

---

## workflow_board（仅宿主）

- `consumers`: `["host"]`；`effects`: `["state.read", "read"]`
- `description`：

  > Read the complete step board of this conversation's active workflow plan for the native progress panel. Read-only; never changes the plan and is not offered to Agents.

- `usage.purpose`：同 `description`。
- `usage.inputs`：`No input. The plan is selected by the calling main conversation.`
- `usage.outputs`：

  > `{plan: null}` when there is no active plan; otherwise `{plan: {id, title, workflow, goal, status, progress, parent?, updatedAt, steps: [{step, state, iteration, layer, requires, produces, waiting, runs: [{id, status}], startedAt, endedAt}]}}`. Structural identifiers and timestamps only; free-text notes are omitted.

- `usage.prerequisites`：`["Host consumer in a main conversation."]`
- `usage.limitations`：`["Presentation data only. It carries no model guidance and grants no authority."]`
- `inputSchema`：`{"type": "object", "properties": {}, "required": [], "additionalProperties": false}`
