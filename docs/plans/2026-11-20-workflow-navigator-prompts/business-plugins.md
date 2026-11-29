# 两个业务插件的文字与 YAML 补充

## 1. 描述与提示词各加一句

让主 Agent 在常驻的可发现插件清单里就能看到工作流 id。

**`optional-api-v1/packages/auto-factor-mining/plugin.json` 的 `description`** 末尾追加：

> 提供产物依赖工作流 factor.development。

**`auto-factor-mining/prompt.md`** 第一段之后加一段：

> 从研究需求到合格因子入库的步骤与产物依赖声明为工作流 `factor.development`（`references/workflow.yaml`）。主 Agent 开展完整的因子开发时，用 `workflow_plan` 以该工作流开立计划，按流程提示逐步执行并用 `workflow_step` 上报；只做其中一两步（如给已有公式补评）时不必建计划。

**`optional-api-v1/packages/strategy-development/plugin.json` 的 `description`** 末尾追加：

> 提供产物依赖工作流 strategy.development。

**`strategy-development/prompt.md`** 第一段之后加一段：

> 从投资委托到通过验证的策略，步骤与产物依赖声明为工作流 `strategy.development`（`references/workflow.yaml`）。主 Agent 开发或系统性改进一个策略时，用 `workflow_plan` 以该工作流开立计划并逐步上报；因子库没有合适的合格因子时，`factors` 步骤可回退到 `factor.development`。局部诊断或单次对照实验不必建计划。

两处 `description` 改动会改变 `plugin.json`，需同步锁文件与边界复核条目。

## 2. `factor.development` 的 YAML 补充

加在 `goal:` 之后、`steps:` 之前，其余不动。

```yaml
outcomes:
  SanityResult: [pass, fail]
  FactorDecision: [accept, revise, reject]
bindings:
  data.snapshot: sesame/auto-factor-mining#factor_prepare
  data.split: sesame/auto-factor-mining#factor_prepare
  factor.operators: sesame/auto-factor-mining#factor_search
  symbolic_search: sesame/auto-factor-mining#factor_search
  qlib.compute: sesame/auto-factor-mining#factor_compute
  factor.metrics: sesame/auto-factor-mining#factor_evaluate
  factor.robustness: sesame/auto-factor-mining#factor_evaluate
  factor.library: sesame/auto-factor-mining#factor_library
  factor.library.write: sesame/auto-factor-mining#factor_library
```

未映射：`agent.propose`（由 Agent 自己提出公式，没有对应能力）。

## 3. `strategy.development` 的 YAML 补充

```yaml
outcomes:
  CodeCheck: [pass, fail]
  StrategyValidation: [pass, fail]
bindings:
  core.mandate: sesame/strategy-development#strategy_development_plan
  factor.library: sesame/auto-factor-mining#factor_library
  report.generate: sesame/reports#components_show
```

**需要你确认后再填**（我没有把握的对应关系，括号里是猜测）：

| 标签 | 可能的对应 |
| --- | --- |
| `data.snapshot` | `sesame/data-access#data_snapshot` 或 `market_read` |
| `market.rules`、`cost.model` | 没找到独立能力；可能属于 `strategy_development_plan` 的委托内容 |
| `lean.build` | `strategy_development_build`（现为 SVL + Backtrader，不是 LEAN） |
| `lean.compile`、`lean.test` | `strategy_development_verify`？ |
| `lean.backtest` | `strategy_development_backtest` |
| `risk.evaluate`、`robustness.evaluate` | `strategy_development_compare` / `strategy_development_read`？ |

未映射的标签在流程提示里只显示标签名，不影响导航运行。
