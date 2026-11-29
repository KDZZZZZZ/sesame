# Sesame 插件协议迁移验收

2026-11-22，本地 Windows x64 候选。现行插件使用 `plugin.yaml`、独立工具声明、需求与 `surface.lock.json`。宿主、可选归档和网站预览指向同一组候选源码。发布以候选清单中记录的字节与摘要为准。[本地候选清单](../../output/protocol-candidate/candidate.json)

## 覆盖范围

| 项目 | 结果 |
| --- | --- |
| 原有插件 | 59 个 ID 全部迁移，12 核心、47 可选。 |
| 原有能力 | 421 → 420。Agent 工具 293 → 293，Run 能力 63 → 63，宿主专用能力 128 → 127。`workflow_board` 已并入本体。 |
| 新增插件 | `sesame/plugin-optimizer` 为第 48 个可选包，提供 22 个主 Agent 工具。 |
| 桌面与目录 | 60 个候选包。网站按已有展示规则列出 59 个，`sesame/kurumi-replay` 在可选包归档内。 |

开工前的工作树已包含编排插件的未提交实现。工作树差异报告用这份实际输入统计。持续集成另对固定 Git 基线核验，检查逐包身份、权限、绑定、工作流贡献和技能文件。[工作树差异](../../output/protocol-optimization-pilot/migration-diff.json) · [固定基线校验器](../../plugins/api-v1/scripts/verify-protocol-migration.mjs)

## 运行路径

- 宿主拥有计划、事件、Run 步骤关联和面板。工作流定义随插件安装，主 Agent 通过编排插件的三个工具开立、查看和更新计划。用实际父子 Run 验证了跨插件产物、回退、调用去重和恢复。
- 候选验证器从两个独立构建的归档解出插件，使用宿主加载器、原生绑定检查器和注册器核对源码、安装结果和角色投影。[候选构建器](../../.github/scripts/build-local-plugin-candidate.mjs)
- 60 个包的回放案例共 232 条断言，验证发现、工具 schema、资源读取及已录制回执。宿主测试另外覆盖原生工具、Python stdio、MCP 分页、127 项宿主专用能力的可见性和 293 项工具的无效入参。隔离测试在 Linux 和 Windows 经 WSL2 两个入口运行，验证了低权限 UID、隔离网络和宿主文件边界。
- 真实 fixture 模型服务收到的主会话和委派请求与本地记录的摘要逐一相符。反馈回归覆盖提交重试、冲突和按会话隔离读取。Phoenix 测试覆盖账本读取、步骤归因和断线补采。
- Kurumi 通过真实宿主安装和离线业务回环。执行固定记录命令后关闭应用、检查 SQLite 中唯一回执，再启动并重放同一命令，结果和私有记录都保持一致。
- 交易决策遇到单独暂停的子 Run 时，父工作流会先保存自己的检查点。恢复测试验证同一经理 Run 继续执行，已经完成的复核及其证据仍可用。

公共错误路径的证据覆盖入参拒绝、接口锁篡改和消费者隔离。部分业务工具仍只声明通用执行错误；现有测试没有穷举各个第三方服务的失败与恢复，也没有使用真实券商账户或下单。

## 桌面候选与重建

Windows x64 安装包版本为 0.3.2，大小为 239028838 字节，SHA-256 为 `01e921a48b7e7d511c65e3b43c5e90741ccf9970f2de119b813a2aa307f6052f`。在临时用户目录启动实际打包的 Electron，首次读到 12 个核心包。安装、启用、停用 `abu-breakout` 后重启，13 个已安装包、停用状态和摘要都与退出前一致。[桌面验证记录](../../../mt5agent/release/protocol-candidate/win32-x64/plugin-smoke.json)

在配套宿主仓运行以下命令重建本地桌面候选。默认的远程发行 pin 由正式发布流程维护。

```powershell
npm run package:desktop -- win32 x64 --plugins-source ../sesame/plugins/api-v1/packages --output release/protocol-candidate/win32-x64
```

宿主反馈、模型传输、压缩和 OpenAPI 关联套件 37 项通过，Phoenix 58 项通过。包含交易恢复、模型不可用、只读账户、数据来源和适配器的七个业务测试文件，配套宿主下共 49 项通过。账户与交易测试使用 fixture。[业务回归记录](../../.omx/context/migration-business-checks.log)

## 全库回归边界

同一台 Windows 机器以相同 Node 版本、并发和 SDK 选项对原基线与迁移工作树做过一轮宽范围比较。该轮核心测试有 19 项失败，基线有 23 项；可选测试有 160 项失败，基线有 166 项。按文件与测试名比较，两组新增失败列表均为空。单独重跑过的修复项以专项记录为准。这一轮全库结果仍未全绿。[全库对照和分组证据](../../output/protocol-optimization-pilot/broad-suite-comparison.json)

## 优化试点

对 `sesame/abu-breakout` 与优化器自身分别冻结两份新协议草稿。每组有一个目标案例和一个既有回归案例，按正反顺序比较两轮。两组目标断言均从 0/1 提升到 1/1，原有回归断言分别保持 4/4 和 2/2。原始输出摘要、实验 ID、案例摘要和待确认的采用状态附在试点结果中。[原始配对记录](../../output/protocol-optimization-pilot/pilot-results.json) · [运行命令](../../plugins/protocol/README.md)

这些样本衡量工具描述是否交付预定信息。模型完成业务任务的改善幅度、与人类评审的归因一致率均需另有独立样本。人工采用、R2 提升和正式网站发布留待维护者决定。
