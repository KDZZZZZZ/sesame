# `references/workflow-plans.md` 的两处修改

目标文件：`plugins/api-v1/packages/orchestration/references/workflow-plans.md`。其余内容保持原样；`###` 标题和各段 JSON 示例受 `tests/orchestration-guidance-examples.test.mjs` 约束，不要改动。

修改原因：auto-factor-mining 3.x 已经没有总控工作流和 `config.workflow`，原表述会让主 Agent 去找一个不存在的入口。

## 1. 开头表格的 Auto Factor Mining 行（第 8 行）

原文：

```markdown
| Auto Factor Mining | config.workflow 指定假设、实现、评审、反思和选择的成员，同一人可兼任；plan/review/reflection 可显式设 null 跳过，省略字段则沿用默认角色。真实 evaluator、候选资格、固定选择和独立留出验证仍需满足。 |
```

改为：

```markdown
| Auto Factor Mining | 没有内置总控工作流。factor_prepare、factor_search、factor_compute、factor_evaluate、factor_library 是各自独立的能力，由主 Agent 直接组织；步骤之间的产物依赖声明为工作流 `factor.development`，用流程导航开立计划并逐步上报（见 [流程导航参考](workflow-navigation.md)）。真实评价、候选选定后的独立留出验证仍需满足。 |
```

## 2. 表格之后的说明段（第 11 行）末尾追加一句

在“因子与策略研究指南可用于设计其他流程，ICT 等专业知识只回答其中的具体问题。”之后追加：

```markdown
流程导航的计划只记录步骤与产物，不改变上述任何工作流的执行合同；把这些入口用作计划中某一步的执行方式时，仍按各自的公开参数启动。
```
