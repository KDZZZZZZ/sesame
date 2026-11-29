# M3 验收记录 · ABU 域包与默认双轨编排

2026-11-28 在 Windows 上完成两仓本地验收。正式发行配置由 56 个包收束为 **43 个（核心 12、可选 31）**。全库 45 个 replay 用例的 **238/238 项断言通过**。指定的 15 个插件测试文件共 **186/186 通过**，宿主的 6 个关联测试文件共 **25/25 通过**，失败、取消、跳过均为 0。[架构规格](../plans/2026-11-28-plugin-consolidation-and-default-orchestration.md) · [当前发行清单](../../plugins/api-v1/inventory.json)

## ABU 迁移与宿主实测

| 新域包（均为 1.0.0） | 保留的工具 ID | 包内回归 | 发现断言 |
| --- | --- | ---: | ---: |
| `sesame/abu-market` | `abu_indicators_analyze`、`abu_trend_analyze`、`abu_price_structure_analyze`、`abu_volatility_analyze`、`abu_similarity_analyze` | 17/17 | 12/12 |
| `sesame/abu-signals` | `abu_stock_screening_analyze`、`abu_breakout_analyze`、`abu_moving_average_analyze`、`abu_trend_pullback_analyze`、`abu_seasonality_analyze` | 22/22 | 12/12 |
| `sesame/abu-risk-eval` | `abu_position_sizing_analyze`、`abu_exit_rules_analyze`、`abu_trade_metrics_analyze`、`abu_trade_results_audit`、`abu_parameter_search_analyze` | 32/32 | 12/12 |
| `sesame/abu-ml` | `abu_ml_features_analyze`、`abu_model_lab_analyze`、`abu_trade_judges_analyze` | 14/14 | 8/8 |

- 17 个旧目录均在可选发行配置的 `exclude` 中，源码保留。迁移前的 19 个测试文件与迁移后的 4 个 `baseline.test.mjs` 各通过 85 个用例，测试名称及出现次数逐项相同。历史逐笔审计的 7 个黄金样本、参数搜索的额外开发期示例及审计出处文件也已核对。[域包与方法索引](../../plugins/optional-api-v1/abu-plugins.json)
- 18 个算法模块、18 份工具 YAML、18 份主示例及 GPL 许可证均与各自原件逐字节相同。18 个 CLI 的完整输出与旧算法一致，包含相同的 `implementation_sha256`。再次使用已有 `--out` 路径时，18 次均返回 `EEXIST`，原文件字节一致。工具契约保留了历史示例名称，各域包 README 列出了实际路径。[ABU 基线说明](../../plugins/optional-api-v1/ABU-BASELINES.md)
- 匹配宿主实际安装四包，验证每个会话仅挂载所选域的 Skill 和工具。经 `plugin_read` 按续读标记读完整资源，经原生入口执行全部 18 个工具，核对输入、结果和依赖引用。重启后按原引用逐项读回 18 份结果。模型、行情商、券商调用均为 0。测试使用 UUID 作为安装幂等键，覆盖短包名 `abu-ml` 和需要分页的完整 GPL 文本。[宿主集成测试](../../plugins/optional-api-v1/tests/abu-host.test.mjs)
- 从本轮源码在临时目录组装宿主开发包，逐项核对 12 个核心包和 31 个可选包的 ID、版本及 `treeDigest`，全部与两个发行锁一致。远端发布状态未在本次本地验收中变更。

## 编排与真实风险边界

主 Agent 先采用本次明确指定的任务、风格和周期，再依据上下文、长期记忆、持仓、活跃策略与 IPS 硬约束推断。只有完整 IPS、目标仅为“要赚钱”且仍无法推断任务时，才采用默认双轨。

低预设侧在事件发生后择机，用小额预算、严格止损、短有效期和低 `max_entries` 寻找首批合规限价机会。高预设侧同步研发假设、成本与规则，经 `backtrader` 验证成本后及样本外表现，冻结可重复运行的 `strategy_ref`。两侧统一使用 `sesame/active-trading#trade_plan`。新增风险前核验账户、自动交易开关、IPS 硬红线和单次计划边界。开关关闭时交付可执行方案或影子预演。委托书复审时逐步向已验证上线的策略转移额度，把 `trade_review` 中反复有效的模式带入量化验证。

| 实测入口 | 验收证据 |
| --- | --- |
| `workflow_plan` | 文档示例通过发布的输入 schema 和真实 `strategy.development` 解析器。初始同时就绪的是 `mandate`、`scan`、`quant_prep`。满足先决条件后，`first_limit` 与挂载 `market`、`factors` 的 `quant_inputs` 同时就绪。研究可在委托草案确认前开始。 |
| Ultra | 28/28 通过。实际规划员收到高时效候选、独占执行槽和后台量化研发的分工，样本外验证进入长线任务。 |
| 宿主提示与交易单轨 | 宿主 loader 的 3 个提示用例和主动交易的 9 个单轨用例通过。主 Agent 收到三级优先级与风控约束，受限子 Agent 保持原有分工。 |

示例和依赖断言见[委托书](../../plugins/api-v1/packages/orchestration/references/investment-mandate.md)及[编排示例测试](../../plugins/api-v1/tests/orchestration-guidance-examples.test.mjs)。

## 仓库门禁

| 命令 | 实测结果 |
| --- | --- |
| `node scripts/plugin.mjs check --fix`，随后 `node scripts/plugin.mjs check` | 两次退出码均为 0。core 12、optional 31、inventory 43、45 个用例、238 项断言、延迟执行 0。 |
| `node plugins/optional-api-v1/scripts/sync-abu-runtime.mjs --check` | 4 份发行副本与统一源文件一致。同步目标同时与发行配置核对。 |
| `node plugins/optional-api-v1/scripts/sync-boundary-helpers.mjs --check` | 11 份边界辅助文件一致。 |
| `node plugins/api-v1/scripts/verify-plugin-boundaries.mjs --check` | 22 个历史基线包、44 份声明、256 项能力通过。 |

286 条既有边界审查条目中，本轮只更新了 `sesame/quantskills-catalog` 的一条 manifest 审批。逐字段比较定位到三个示例的 `primary_plugins[0]`，交易结果与参数证据指向 `abu-risk-eval`，同期相似性指向 `abu-market`。不可变 `plugin-boundaries-baseline.json` 的前后 SHA-256 均为 `d81b8b0e33ae5c1cbac9e255131d6f139a094f01d146cf96dc90e6d19d29a04c`。[精确审批记录](../../plugins/api-v1/tests/fixtures/plugin-boundaries-reviewed-changes.json)

## 指定测试逐项结果

使用 Node.js 24.18.0。插件仓库工作树基于 `b14ac61`，宿主工作树基于 `75bf631`。测试使用已配置的 `SESAME_HOST_ROOT`、`SESAME_PLUGIN_SDK_LOADER` 和 `node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-concurrency=1`。主动交易使用 `SESAME_QUANT_PYTHON=D:/Anaconda/python.exe`（Python 3.12.3、Backtrader 1.9.78.123）。为实跑协议评估的两个隔离用例，测试进程设置了 `SESAME_SANDBOX_DISTRO=MT5Agent`。工作区 `bash` 继续使用本机进程。

| 仓库内目录 | 测试文件 | 通过 |
| --- | --- | ---: |
| `plugins/api-v1/tests/` | `inventory-taxonomy.test.mjs` | 10/10 |
| 同上 | `plugin-boundaries.test.mjs` | 10/10 |
| 同上 | `analysis-plugin-retirements.test.mjs` | 3/3 |
| 同上 | `orchestration-guidance-examples.test.mjs` | 7/7 |
| 同上 | `trading-memory.test.mjs` | 21/21 |
| `plugins/optional-api-v1/tests/` | `abu-packages.test.mjs` | 22/22 |
| 同上 | `abu-capability-contracts.test.mjs` | 6/6 |
| 同上 | `abu-host.test.mjs` | 1/1 |
| 同上 | `quantskills-routing.test.mjs` | 8/8 |
| 同上 | `active-trading-single-track.test.mjs` | 9/9 |
| `plugins/optional-api-v1/packages/` | 四个新域包的 `tests/baseline.test.mjs`，分项见首表 | 85/85 |
| `plugins/protocol/evaluation/` | `evaluation.test.mjs` | 4/4 |
| **插件指定门禁合计** | **15 个文件，串行运行** | **186/186** |
| `mt5agent/tests/` | `host-prompt.test.js`、`host-v2-plugin-acceptance.test.js`、`workflow-plan.test.js`、`auto-trading-policy.test.js`、`external-files.test.js`、`plugin-host-execution.test.js` | **3+4+1+7+7+3 = 25/25** |

## M1、M2.5 与补充回归

| 范围 | 实测结果 |
| --- | --- |
| `web-sources@4.0.0` | 搜索 6、宿主 1、渠道契约 7、渠道宿主 1、渠道 16、提取 6、来源适配 1、解析传输 8，共 46/46 通过。该包 surface lock 的前后 SHA-256 均为 `5890726c4b81a932124f6d7dc1c1c5715c4fae4555f38c669431d94c281a043f`。 |
| `workspace@4.0.0` | `core-v2-workspace`、`host-files`、`workspace-command-errors`、`workspace-process-abort`、`profiles` 共 24/24 通过。六个工具及 `host_files_manage` 的主 Agent 限制通过核对。指定三份文件已按本机受管进程修订，其中能力清单含概览与工具条目两处。 |
| ABU 与 QuantSkills | 方法组合 5/5、固定日线输入 9/9、Python 路由示例 2/2。协议 pilot 对 `abu-signals` 和 `plugin-optimizer` 各完成 4 次配对验证。 |
| 历史 ABU 归档 | 17/17 个旧包各自通过完整声明、归档、解包、独立加载与注册校验。原 `abu-backtest-lab → abu-trade-metrics` 历史审批文件的前后 SHA-256 均为 `4ec4987f3ef06d9d79ca7d88fd48a090d0cc6caf84e653aa137a9793109ca74b`。 |

额外运行全量 `analysis-plugin-architecture.test.js` 为 **31/34**。三个既有失败与 M1 验收记录一致，分别涉及历史分类中的 `factor-evaluator` 与当前 `auto-factor-mining` 的差异、缺失的旧 `factor-evaluator` 目录，以及 `strategy-authoring` 的历史 manifest 摘要。这三项未获得本轮基线审批。[M1 的同项记录](2026-11-28-web-sources-m1.md)
