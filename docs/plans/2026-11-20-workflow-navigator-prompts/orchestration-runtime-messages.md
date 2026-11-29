# 导航器运行时返回给模型的文字

这些句子由导航器代码生成，放在流程提示的 `next`、`attention`、`waiting[].reason` 和 `error` 里。它们是主 Agent 每一步实际读到的提示，措辞要稳定。`{…}` 是代码填入的变量；多个步骤名用顿号连接。实现时集中放在一个模块里（建议 `src/messages.js`），不要散落在逻辑中。

写法约定：

- 一句话说清现在该做什么，先说事实再说动作。
- 只引用真实存在的工具名、步骤名和产物名。
- 不重复流程提示里已经结构化给出的内容（输入、引用、能力清单）。
- 不用“必须”“务必”这类强调词，直接陈述。

## `next`：一句话的下一步

按下表从上到下取第一条适用的。出错时 `next` 仍按计划当前状态生成，改正办法放在 `error.fix`。

| 情况 | 文字 |
| --- | --- |
| 没有活动计划（目录非空） | 没有活动计划。目标与上面某个工作流相符时用 workflow_plan 的 workflow 开立；都不适用时用 steps 建临时计划。所属插件未加载的先 plugin_read、plugin_load。 |
| 没有活动计划（目录为空） | 没有活动计划，也没有插件声明工作流。实质任务用 workflow_plan 的 steps 建临时计划。 |
| 计划刚开立，有就绪步骤 | 计划已开立。现在可执行 {ready}。每完成一步用 workflow_step 上报。 |
| 计划完成 | 目标产物 {goal} 已齐全，计划完成。核对成果与报告后向用户汇报。 |
| 回退计划完成，回到父计划 | 回退计划 {child_workflow} 已完成，回到「{title}」。重新执行 {step}。 |
| 计划已放弃 | 计划已关闭（放弃）。 |
| 目标暂不可达 | 目标 {goal} 暂不可达：{reason}。可重做 {rework}（先上报 started），或用 workflow_plan 的 close 结束计划。 |
| 目标暂不可达，且没有可重做的步骤 | 目标 {goal} 暂不可达：{reason}。用 workflow_plan 的 close 如实结束，或开立新计划。 |
| 缺外部输入，且没有其他可做的步骤 | 缺少外部输入 {inputs}。已经具备的用 workflow_plan 的 revise 在 have 中声明；没有的先取得。 |
| 有已结束但未上报的 Run | Run {run}（{step}）已结束。读取它的输出后用 workflow_step 上报这一步。 |
| 有就绪步骤，一个 | 已记录 {reported}。现在可执行 {ready}。 |
| 有就绪步骤，多个 | 已记录 {reported}。{ready} 互不依赖，可并行执行；各自完成后分别上报。 |
| 没有就绪步骤，有进行中的 | 已记录 {reported}。{running} 仍在进行，等它结束后上报。 |
| 只剩失败的步骤 | {failed} 失败。重试（上报 started）或放弃（上报 skipped 并说明原因）。 |
| 进入回退计划 | 已为 {step} 开立回退计划 {child_workflow}。先完成它；现在可执行 {ready}。 |

- `{reported}` 是本次调用上报的步骤；`workflow_status` 调用时省略“已记录 …。”这半句。
- `{reason}` 取自下面“目标阻断原因”。

## `attention`：需要处理的情况

每条一句，按出现顺序排列，没有则为空数组。

| 情况 | 文字 |
| --- | --- |
| 所属插件未加载 | 工作流 {workflow} 属于 {plugin}，本会话尚未加载。先 plugin_read 读它的方法，再 plugin_load。 |
| 步骤用到的能力所在插件未加载 | {step} 用到 {plugin} 的能力，本会话尚未加载。 |
| 步骤用到的能力所在插件未安装或已禁用 | {step} 声明的能力 {capability} 当前不可用（{plugin} 未安装或已禁用）。 |
| 回退工作流不可用 | {step} 声明的回退工作流 {workflow} 当前不可用（没有已启用的插件提供它）。 |
| 缺外部输入 | {step} 需要外部输入 {inputs}（任一 / 全部）。已具备的在 workflow_plan 的 revise 里用 have 声明。 |
| Run 已结束未上报 | Run {run}（{step}，{status}）已结束但这一步还没上报。 |
| Run 结束但带错误 | Run {run}（{step}）以 {status} 结束并带有错误。读取 run.error 后决定重试或上报 failed。 |
| 步骤失败可重试 | {step} 第 {iteration} 次执行失败：{note}。可重试或放弃。 |
| 步骤被放弃导致下游不可达 | {step} 已放弃，{dependents} 因此无法执行。 |
| 结果不满足下游要求 | {artifact} 为 {actual}，{step} 需要 {required}。 |
| 条件依赖被放行 | {artifact} 为 {actual}，{step} 不再等待 {waived}。 |
| 产物失效 | {artifact} 已更新，{stale} 随之失效，{steps} 需要重新执行。 |
| 偏离推荐 | {step} 在 {missing} 齐备前已开始或完成，已照常记录。需要这些前置就先补上；不需要时在 note 里说明原因。 |
| 步骤已在进行 | {step} 已在进行中（Run：{runs}），本次上报没有新开一轮。等它结束后上报 done 或 failed。 |
| 开立临时计划时存在已声明工作流 | 已安装的插件声明了工作流 {workflows}。目标与其中之一相符时，改用它重新开立（supersede）。 |
| 开立时复用了产物 | 已按复用登记 {artifacts}；{steps} 不再需要执行。 |
| 有可选的工作流型入口 | {plugin} 提供工作流入口 {capability}，可作为 {step} 的执行方式。（仅当 bindings 指向它时出现） |

## `waiting[].reason`：为什么还不能执行

| 情况 | 文字 |
| --- | --- |
| 等上游步骤 | 等待 {steps} |
| 上游正在进行 | 等待 {steps}（进行中） |
| 上游失败 | {step} 失败，重试后才能继续 |
| 缺外部输入 | 需要外部输入 {inputs} |
| 结果不符 | {artifact} 为 {actual}，需要 {required} |
| 上游已放弃 | {step} 已放弃 |
| 等回退计划 | 等待回退计划 {workflow} |

## 目标阻断原因（填入 `{reason}`）

| 情况 | 文字 |
| --- | --- |
| 限定要求不满足 | {step} 需要 {artifact}:{required}，现为 {actual} |
| 生产步骤已放弃 | {artifact} 的生产步骤 {step} 已放弃 |
| 缺外部输入 | 缺少外部输入 {inputs} |

## `error`：`message` 与 `fix`

`message` 说明发生了什么，`fix` 说明怎么改。两句都要给。

| code | message | fix |
| --- | --- | --- |
| `not_main_agent` | 流程导航只由主 Agent 使用。 | 完成被分配的任务并交回结果，由主 Agent 上报。 |
| `no_active_plan` | 当前会话没有活动计划。 | 先 workflow_status 查看工作流目录，再用 workflow_plan 开立。 |
| `plan_active` | 已有活动计划「{title}」（{plan}）。 | 继续这个计划；确实要换目标时带 supersede: true 开立，旧计划记为放弃。 |
| `unknown_workflow` | 没有名为 {workflow} 的已声明工作流。 | 可用的工作流：{workflows}。都不适用时改用 steps 建临时计划。 |
| `plugin_unavailable` | 工作流 {workflow} 所属插件 {plugin} 已禁用或加载失败。 | 启用或修复该插件后再开立，或改用其他方式完成任务。 |
| `invalid_definition` | {plugin} 的工作流定义无法解析：第 {line} 行 {detail}。 | 这是插件内容的问题，无法通过调整调用解决；改用 steps 建临时计划，并向用户说明该工作流定义有误。 |
| `invalid_plan` | 临时计划无效：{detail}。 | 步骤名不能重复，after 只能引用本计划里的步骤且不能成环，最多 20 步。 |
| `open_requires_one` | 开立计划需要 workflow 或 steps 其中之一。 | 目标与已声明工作流相符时传 workflow，否则传 steps。 |
| `unknown_step` | 当前计划没有步骤 {step}。 | 最接近的是 {suggestion}。本计划的步骤：{steps}。 |
| `already_done` | {step} 已完成（第 {iteration} 次）。 | 需要重做时先上报 started。 |
| `unknown_artifact` | {artifact} 不是 {scope} 的产物。 | 最接近的是 {suggestion}。可用的产物：{artifacts}。 |
| `outcome_required` | {artifact} 需要带结果上报。 | 在 produced 里写成 "{artifact}:<结果>"，可选值：{outcomes}。 |
| `invalid_outcome` | {artifact} 的结果 {outcome} 不在声明的取值内。 | 可选值：{outcomes}。 |
| `note_required` | 上报 {status} 需要说明原因。 | 在 note 里写明原因。 |
| `run_not_found` | 找不到 Run {run}。 | 使用派发时返回的 run.id。 |
| `run_foreign` | Run {run} 不属于本会话。 | 只上报本会话为这一步派发的 Run。 |
| `run_unsettled` | Run {run} 还没有结束（{status}）。 | 用 host_runs_wait 等它结束；处于中断的先处理阻碍并恢复，再上报。 |
| `fallback_undeclared` | {step} 没有声明回退工作流 {workflow}。 | 这一步声明的回退：{declared}。没有声明时上报 failed 并说明原因。 |
| `gap_invalid` | {gap} 不是 {workflow} 的外部输入。 | 可选的缺口产物：{roots}。 |
| `fallback_depth` | 回退计划层数已达上限，或 {workflow} 已在回退链上。 | 在当前计划内解决，或关闭当前计划后重新规划。 |
| `unknown_condition` | 工作流 {workflow} 没有条件 {condition}。 | 可用的条件：{conditions}。 |
| `close_incomplete` | 目标产物 {goal} 尚未齐全，不能以 completed 关闭。 | 继续完成，或以 abandoned 关闭并说明原因。 |
| `state_conflict` | 计划同时被另一次调用修改，本次未生效。 | 重新调用一次。 |

## 示例

`workflow_step({"step":"sanity_check","status":"done","produced":["SanityResult:fail"]})` 之后：

```json
{
  "accepted": true,
  "plan": {"id": "p4k7m2x9qa", "title": "BTC 4h 动量因子开发", "workflow": "factor.development", "goal": "QualifiedFactor", "status": "active", "progress": {"done": 6, "total": 11}},
  "ready": [{"step": "decide", "iteration": 0, "task": {"stage": "p4k7m2x9qa factor.development decide", "iteration": 0}, "inputs": ["SanityResult"], "produces": ["FactorDecision"], "outcomes": {"FactorDecision": ["accept", "revise", "reject"]}, "hint": "accept / revise / reject"}],
  "running": [{"step": "redundancy", "iteration": 0, "runs": ["run_51b0…"]}],
  "waiting": [
    {"step": "effectiveness", "missing": ["SanityResult:pass"], "reason": "SanityResult 为 fail，需要 pass"},
    {"step": "register", "missing": ["FactorDecision:accept", "EffectivenessEvidence", "RobustnessEvidence"], "reason": "等待 decide"}
  ],
  "attention": ["SanityResult 为 fail，effectiveness 需要 pass。", "SanityResult 为 fail，decide 不再等待 EffectivenessEvidence、RedundancyEvidence、RobustnessEvidence。"],
  "next": "已记录 sanity_check。现在可执行 decide。"
}
```

对还没被推荐的步骤上报 `started`（照常记录，并提示缺什么）：

```json
{
  "accepted": true,
  "plan": {"id": "p9d3c6t2vb", "title": "BTC 趋势策略", "workflow": "strategy.development", "goal": "ValidatedStrategy", "status": "active", "progress": {"done": 5, "total": 9}},
  "ready": [{"step": "code_check", "iteration": 0, "task": {"stage": "p9d3c6t2vb strategy.development code_check", "iteration": 0}, "inputs": ["StrategyCode"], "produces": ["CodeCheck"], "outcomes": {"CodeCheck": ["pass", "fail"]}}],
  "running": [{"step": "backtest", "iteration": 0, "runs": []}],
  "waiting": [],
  "attention": ["backtest 在 CodeCheck:pass 齐备前已开始，已照常记录。需要这些前置就先补上；不需要时在 note 里说明原因。"],
  "next": "已记录 backtest 开始。推荐先完成 code_check。"
}
```
