# 聊天、报告引用与命令

## 输入与历史

用自然语言说目的即可，无需记工具名。Enter 发送，Shift+Enter 换行；输入法选字时不会意外发送。短输入保持椭圆，内容换行时按需长高，过长时在输入框内滚动。

生成中仍可输入：Enter 或发送按钮把后续要求加入队列，当前回复完成后按顺序处理。输入框旁的安全点接入按钮或 ⌘/Ctrl+Enter 会让补充要求在下一安全点接入，不会为了插入消息立即中断正在执行的工具。输入框上方可查看队列、取消未开始的消息，或将某条移到下一安全点。忙碌且没有文本或附件时显示停止按钮；停止才会中止当前回复。停止不会撤销已经完成的操作，也不会自动停止其他 subagent；结束整个子任务时，其下级任务及其队列也会停止。

聊天向上滚动会按需加载更早记录。输入框左下角“＋ → 添加图片和文件”可选择多个附件，也支持把文件拖入输入框或粘贴图片、文件；同次粘贴的文本会保留。每条消息最多 10 个附件，每个不超过 20 MiB，上传完成后才能发送；失败可重试或移除，也可以只发送附件。图片可点击预览，理解图片需要当前模型支持图片。普通文件由相应文件或解析能力读取，不承诺所有格式自动解析。

分析本机数据也可提供普通文件的绝对路径或公开数据网址。没有内容时显示 Open Sesame；输入框提示“发送消息，@ 引用报告，/ 使用命令…”。

输入框下方提供**自动交易开关**，用于控制当前会话是否允许通过 `sesame/active-trading` 自动下达增加风险的限价开仓单，共有三档：**自动交易：关**（默认）、**自动交易：开 · 模拟**（仅允许模拟/测试网账户）和**自动交易：开 · 含实盘**（切至含实盘需在弹出浮层中二次确认）。该开关仅由用户在界面操作，Agent 和插件只能读取、不能代开；关闭或调低档位后立即阻止新的开仓，但不妨碍影子预检、撤单、补挂止损止盈或显式限价减仓平仓。

## 思考、用时与最终回答

当前轮底部显示进度和本轮用时。有模型实际返回的思考内容时，在这里流式展示并可滚动；思考结束后显示最近的摘要标题，没有标题则取首段首句。尚未收到思考内容时，按当前活动显示“正在思考”或“正在使用工具”，不会凭空补写思考。回复结束后计时停止。

有最终回答的已完成轮次将中间文字和工具操作默认收进“查看过程”，可按需展开；最终回答和用户插入的消息保留。展开某项操作只查看该项细节。

回答下方的复制按钮在生成中复制当前已输出正文，完成后优先复制最终回答；不带思考、工具标签或报告按钮，成功后短暂显示“已复制”。输入框的模型选择只列出已配置项，新增配置从“模型与运行状态”进入。

## @ 引用的是什么

`@` 打开 **Research / Strategy 报告选择器**，输入报告名称片段筛选；不是 @某个 Agent、@品种 或通用 @文件 命令。

1. 输入 `@`，切换 Research / Strategy 分类，选择需要的报告。
2. 用 ↑/↓ 选候选，Enter 或 Tab 插入，Esc 关闭列表。列表打开时，Alt+←/→ 切换分类；也可鼠标点选。
3. 在引用后写具体问题，如“`@欧元研究 把结论中的支撑区画到当前行情图，并解释依据`”。可在一条消息里引用多份报告进行比较。

发送时会附带报告 ID 和当时的最新版本，Agent 可准确读取证据。正在生成的报告有状态标记，完整结果以发布后的版本为准；先等完成通常更合适。列表为空时，检查分类或先让 Agent 生成报告。输入一个不存在的名称不会创建报告或绑定真实引用。

## / 命令

在消息开头输入 `/` 会打开命令菜单，可选 `/clear`、`/plugin`、`/ultra`。用 ↑/↓ 选择、Enter 或 Tab 确认、Esc 关闭；网址或普通文件路径中的斜杠不触发菜单。命令填写完整后再发送。

| 写法 | 实际效果 | 条件 |
| --- | --- | --- |
| `/clear` | 清空本会话用户可见的聊天投影，回到 Open Sesame；不删除实际聊天记录、模型上下文、长期记忆、报告或图表。 | 单独一条消息（前后空格可省略）；生成、排队或停止处理中不可用。它不发送给模型，也不停止任务。 |
| `/plugin 发布者/插件名 任务` | 在当前会话加载并指定使用所选插件，仍可组合其他能力。 | 不绕过停用、加载失败或任务范围；无正文时沿用已有目标，没有目标时只确认选择。 |
| `/ultra` 或 `/ultra 任务` | 围绕当前目标开启持续并行探索；`/ultra resume` 续接已有目标。 | 主 Agent 读取需求并真正启动后生效；插件默认挂载不等于模式已经开启。 |
| `/ultra status` | 查看持久任务状态。 | 即时控制，无须等待模型回复。 |
| `/ultra off` 或 `/ultra close` | 关闭 Ultra 的强制持续探索，保留已启动的工作。 | 即时控制；开启时的状态栏也可点击关闭。普通模式仍可按需使用 subagent 与工作流。 |
| `/ultra stop` | 停止 Ultra 登记的工作。 | 即时控制，取消不会回滚已经发生的外部操作。 |
| `/skill:名称 你的要求` | 把当前已加载 skill 的说明带给 Agent，让它按这个流程处理要求。 | 名称必须与本会话已加载 Skills 一致；不是执行系统命令，不自动启用被禁用的插件。 |

Ultra 由默认插件 `sesame/ultra` 提供，用持久状态记录是否开启，生命周期独立于一次模型回复。主会话输入框上方的流光徽章只在实际开启时显示；发送 `/ultra` 不代表 Agent 已完成启动。点击徽章的关闭按钮或发送 `/ultra off`，成功后徽章消失，已启动的研究继续；后续不再强制最大化并行，但仍可按需使用 subagent 和工作流。状态同步失败时可点“刷新状态”。未安装或不可使用时，先解决插件状态，不能仅凭聊天文字声称已开启。

`/clear 请忘记之前的内容` **不是** `/clear` 命令。想让 Agent 忘记一条长期记忆，请明确告诉 Sesame 要忘记哪条，由它读取并修改对应记忆；清屏不能代替遗忘。清屏后更早记录仍保存在数据中，但不再由当前可见历史继续翻出。

可直接使用：

```text
/skill:sesame-user-guide 带我用三步上手，并告诉我怎么拖动图表
/skill:analyze-data 比较这两份已有研究的结论与数据质量
/skill:configure-application 检查当前模型与偏好配置
```

`/skill:` 仍可直接输入，但不是当前斜杠菜单中的一项。没有产品内置 `/help`、`/new`、`/model`、`/reset`。未知命令会作为普通文本交给 Agent，不应声称已执行特殊操作。用户可以直接问“现在可用的 /skill 命令有哪些”。

## 官方 skill 名称参考

下面列出官方默认与可选插件中的 skill 名称，不代表全部已安装或加载。回答“现在可用什么”前必须检查当前插件状态与本会话加载情况，不能把本表整张当成可执行清单。默认挂载通常可直接调用；可发现插件需要先让 Agent 按需加载；不可使用的不列为可用命令。

| 插件 / skill 名称 | 用户用途 |
| --- | --- |
| sesame/user-guide / `sesame-user-guide` | 产品上手与操作说明。 |
| sesame/orchestration / `coordinate-research` | 组织研究阶段、工作流与并行子 Agent，接续并核验成果。 |
| sesame/plugin-manager / `manage-plugins`、`develop-plugins` | 发现与管理已有插件，或开发、测试和维护新插件。 |
| sesame/workspace / `prepare-environment` | 检查并复用本机环境，按任务准备依赖和工作文件。 |
| sesame/configuration / `configure-application` | 读取模型与通用偏好设置，核对版本后修改。具体后端连接由相应插件管理。 |
| sesame/canvas-control / `market-chart` | 按目标布置工作台、添加行情图并叠加曲线。 |
| sesame/memory / `manage-memory` | 整理长期偏好、研究结论和纠错经验。 |
| sesame/data-access / `market-discovery`、`analyze-data` | 寻找合适的数据来源、取得可复用输入并完成分析。 |
| sesame/reports / `report-writing`、`report-design`、`interactive-report` | 把研究写成可阅读、可交互的报告。 |
| sesame/mt5 / `mt5-official` | 按当前终端支持情况使用 MT5。 |
| sesame/strategy-authoring / `strategy-authoring` | 编写 SVL 源、检查图与固定输入演算，再交给目标插件翻译和验证。 |
| sesame/mt5 / `native-ea`、`visual-state-machines` | 管理原生 MQL5 和既有可视化工程；真实身份保持可追溯。 |
| sesame/quantskills-catalog / `quantskills-catalog` | 查找量化方法和已有技能目录。 |
| sesame/active-trading / `active-trading` | 绑定账户、按统一限价计划执行规则单或策略、核对回执与复盘。 |
| sesame/news-stream | 统一采集、解析与订阅新闻、公告、宏观、持仓及 RSS/Atom 消息流。 |
| sesame/web-sources | 按需搜索和抓取网页，离线提取 HTML 正文、解析汇率文档，或查询 SEC/FMP 并复读冻结证据。 |

外部插件还可能增加 skill。不是每个插件都有 skill；例如 `sesame/ultra` 提供 `/ultra` 命令，没有同名 `/skill:`。内部工具名也不是 `/命令`。配置助手只对主 Agent 开放；本指南由独立的 `sesame/user-guide` 提供。subagent 的实际可用列表仍以其已加载插件和作用域为准。

维护依据：前端 `features/conversation` 的 `composer.tsx`、`auto-trading-toggle.tsx`、`composer-add-menu.tsx`、`mention-editor.tsx`、`slash-commands.ts`、`turn-progress.tsx`、`transcript-intent.mjs`、`transcript-grouping.mjs`、`reply-copy-button.tsx`、`ultra-status.tsx`，以及 `lib/mentions.ts`、宿主 `message-queue.js`、`message-history.js`、`conversation-commands.js`、`message-attachments.js`；`runtime.js` 将用户文本交给 Pi 的 `session.prompt`，已安装 Pi SDK 的 skill 展开使用 `/skill:`，`PluginRegistry.loader` 仅提供本会话活动的 Skills，不加载 CLI 内置命令或模板。

账户绑定与所有限价交易计划（直接限价规则单及持续策略）统一通过 `sesame/active-trading`，受输入框下方自动交易开关约束；新闻、公告、宏观与 RSS 消息流统一通过 `sesame/news-stream`。
