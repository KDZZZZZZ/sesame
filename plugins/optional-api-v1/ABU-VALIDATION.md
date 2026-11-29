# ABU 插件验收记录

## 四个域包（2026-11-28）

`abu-market`、`abu-signals`、`abu-risk-eval` 和 `abu-ml` 各含一份运行时，共提供 18 个既有工具。契约校验逐项比对新旧工具 YAML。宿主测试覆盖安装、按会话加载、全部示例计算、固定工件及重启复读。发布清单、测试计数和执行环境见 [M3 验收记录](../../docs/verification/2026-11-28-m3-abu-and-orchestration.md)。

从插件仓库根目录运行下列命令。环境变量 `SESAME_HOST_ROOT` 指向匹配宿主，`SESAME_PLUGIN_SDK_LOADER` 指向其 SDK loader 文件 URL。

```powershell
$root = 'plugins/optional-api-v1'
$domains = Get-Content -Raw -Encoding utf8 "$root/abu-plugins.json" | ConvertFrom-Json
$tests = @($domains | ForEach-Object { "$root/packages/$($_.directory)/tests/baseline.test.mjs" })
$tests += "$root/tests/abu-packages.test.mjs", "$root/tests/abu-capability-contracts.test.mjs", "$root/tests/abu-host.test.mjs"
node "$root/scripts/sync-abu-runtime.mjs" --check
node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-concurrency=1 @tests
```

## 前次收束记录（2026-10-29）

当时归并为 17 个 ABU 包、18 项实际能力。逐笔审计原算法、GPL 和独有算例已迁入 `abu-trade-metrics` 2.1.0。历史回执记录 118 项数值、边界、工厂、CLI 与工作流检查通过，API 2 宿主安装 17 包、执行 18 项能力并重读固定结果。模型、行情商、券商调用均为 0。`abu-parameter-search` 2.0.4 和 `abu-similarity` 2.0.2 保留计算并澄清边界。[退役证明](../api-v1/tests/fixtures/analysis-plugin-retirements.json)

## 早期 1.0.0 验收记录（历史）

本次交付 18 个 `sesame/abu-*` 1.0.0 独立研究基线，以及
`manual-trading` 2.1.0 的按计划选择研究插件能力。分类见
[ABU-BASELINES.md](ABU-BASELINES.md)。所有数字来自本次实际执行；合成样例的
通过结果不是收益证明，也不表示这些算法已获得实盘验证。

## 环境与范围

- Windows、Node.js 24.18.0，无新增第三方依赖。
- 使用匹配的本地 Sesame 宿主工作区，HEAD 为
  `c9414782532d9b33cbf276ae71302a5c181772c2`；该工作区含其他本地改动，
  因而此记录不代表任何已发布宿主版本的兼容认证。
- 真实宿主测试使用临时账户状态、独立插件安装目录与合成数据。
  18 包测试禁止网络，不调用模型、行情商或券商；手工交易测试使用本地测试模型
  和模拟交易回执，不访问真实交易账户。
- Linux/macOS 的运行时未在本次本地验收中验证。PR CI 的静态检查与运行时测试
  是不同证据，不能互相替代。

## 行为验证

| 验证层 | 结果与覆盖 |
| --- | --- |
| 算法与插件契约 | 102 项通过：数值、窗口暖机、无效输入、有限数值、时间可见性、单位、训练隔离；native/CLI 一致、资源与工具 schema、固定输入/输出、取消、拒绝覆盖文件、修改摘要 |
| 真实宿主：18 个包 | 全部经过 `plugin_test`、`plugin_install`、按会话独立加载 Skill、读取全部声明资源、调用 native 工具；保存并冻结 18 份输入和结果，重启后读取同一结果 |
| 真实宿主：手工交易 | 本地模型实际调用 `plugin_read` 与指标工具；数据集进入决策和日报；执行/日报角色不获得研究工具；兼顾已有不交易、事件去重、量化仓位平仓、极端风险停止策略测试 |
| 相关回归 | 120 项通过：手工交易非宿主测试、financial-research、research-methods |
| 仓库验证器 | 65 项通过：贡献规则、目录、发布计划、语义审查记录与锁/归档验证器 |
| 代码静态检查 | 修改范围 oxlint、83 个 JS/MJS 文件语法检查通过；18 份独立 runtime 副本一致 |
| 源码锁 | 干净索引快照的 43 个可选包校验通过；新增 18 个 ABU 包，原有包仅 manual-trading 变动；9 个核心包的锁不变 |

## 审查中修正的实质问题

- RSI 使用窗口内变化所需的前一根收盘；相似性对齐收益的两个端点；筛选并列值
  使用平均名次，历史不足与时间不齐显式处理。
- K 线衍生结果记录实际依赖的可得时点；退出逻辑排除入场前极值，持有期退出
  不受 ATR 暖机阻塞。
- 零或极小 ATR 不产生无穷仓位；区分数学风险敞口和有明确合约单位的数量；
  分数凯利系数参与计算，常量权益假设明确标记。
- 开发期参数选择与留出验证分阶段，保存参数、网格、目标及开发证据摘要。
  留出阶段不允许非选中参数的结果。摘要只校验自洽，仍需外部冻结开发记录来证明
  时间顺序，不能证明调用者从未看到留出数据。
- 历史交易评分使用可比较的收益口径；模型缩放只拟合训练数据，标签在评估前可得，
  并限制计算预算。
- 成交审计按品种分别给出总成交量、买入量、卖出量和净量，不跨品种相加。
- 共享封装保留 `baseline` 和证据字段的所有权；算法不能覆盖它们，且修改算法输入
  不会污染已记录的原始输入。

不同实现人员交叉审查了行情、信号、评估/学习及共享接口；发现的问题已由对应
实现修正并增加针对性回归。这里没有把自检记录伪装成外部认证。

## 合入与发布

本地存在与此工作无关的未跟踪文件，打包锁从仅含本次提交文件的干净索引快照生成，
这些文件不进入归档，也不被删除。除新增 18 包与 `manual-trading` 版本更新外，
既有包的锁记录应保持一致。

源码经 PR 合入 `dev`；已发布目录、归档、固定标签未修改。需要独立发布流程后，
这些版本才会出现在公开可安装目录中。
