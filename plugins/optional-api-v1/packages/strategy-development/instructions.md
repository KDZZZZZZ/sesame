# 策略开发

偏主观到偏量化是同一交易模型中的连续谱，交易统一经 `sesame/active-trading#trade_plan` 限价执行。低预设时，事件发生后由主 Agent 视情况选择，轻量情景与风控核验后可用内置 `limit_order`。粗条件触发后需要 `ctx.model.choose` 临场选择时，用本插件固定策略程序。高预设时，先写定触发、入场、仓位、风控、退出与失效条件，用 `backtrader` 做成本后统计和独立样本外检验，判断预设情形下能否稳定重复盈利，部署经验证的同版 `strategy_ref`。

本次指定的任务、风格、周期优先，其次从上下文、长期偏好、持仓、活跃策略及 IPS 硬约束推断。有完整 IPS、仅笼统“要赚钱”且仍无法推断时，量化长线与主观快线同时启动。起草双轨委托时即可准备假设、行情和成本，优先复用合格因子，必要时回退 `auto-factor-mining`。除用户显式要求与复盘沉淀外，**在行情观察、消息追踪、投研或主观筛选中，只要发现某种情形具备真实盈利机会且能用现有策略语言（`on_event` / SVL / 粗条件 + `ctx.model.choose`）描述，即可主动立项开发与验证，尝试做成可重复策略**（离线研发不代表自动实盘，验证不通过则如实淘汰）。验证上线后在委托书复审时逐步承接主力额度。

用户要开发或改进可回测的策略时，先从当前对话、已有研究项目、固定数据与费用资料填写投资委托。调用 strategy_development_plan，把用户原话、项目依据、研究资料和可检验的假设分别注明来源。研究资金和成本可以提出明确的模拟情景。遇到缺字段先查资料或开展能做的工作，仅对会改变硬约束的明确冲突提出具体问题。

**单策略快车道（单品种初版研发与回测，目标 12–16 次工具内直接跑完）**：当用户要求为单个品种编写并回测常见量化策略（如均线突破/趋势/回归，后续可交给 `active-trading#trade_plan` 运行）时，**直接在主会话完成（免开 `workflow_plan`、免派子 Agent、免生成 HTML 报告、免反复通读 `README.md`/`INTERFACES.md`/`design-and-build.md`/`component-verification.md`、免做 `backtrader_program_step` 探测构建）**：
1. **取行情（1 份足够）**：调 `market_read` 抓近期 H1/D1 历史 K 线（MT5 默认 bid、不复权，勿传多余 basis）。注意 MT5 `market_read` 的 `datetime` 为对象 `{value:"YYYY-MM-DDTHH:MM:SS"}`，而 Backtrader 要求严格递增的 ISO UTC 字符串（如 `row["datetime"]["value"] + "Z"`）；只需 1 个极简 Python 脚本把原始 JSON 转为 ISO 字符串并 `research_register` 注册 1 份 `development` 数据即可（不必拆 3 份以上或查官网时区）。
2. **立项（1 步）**：调用 `strategy_development_plan`，费用与点差按保守模拟假设写明即可，**禁止抓取券商官网 FAQ/夏令时/营销页面**；**除非用户明确要求写 MQL5 `.mq5` EA，否则禁止阅读 `sesame/mt5` 的 `native-ea` / MQL5 文档**。
3. **写最小单文件策略（2 个文件，零模块冲突）**：
   - `manifest.json`（单文件策略**直接省略 `modules` 字段**，绝不要把入口函数同时写进 `entry` 和 `modules`）：
     `{"strategyId":"eurusd.ma_breakout","entry":"strategy.py:on_event","inputs":{"bars":{"kind":"bars","symbol":"EURUSD","quantityUnit":"units"}},"parameters":{"fast":20,"slow":50},"triggers":["bar_closed"]}`
   - `strategy.py`：`on_event(ctx, event)` 用 `ctx.data.window("bars", count=slow+1)` 取已收盘柱（`bar["close"]`），用 `ctx.state` 记方向与仓位，返回限价意图列表：
     `[{"kind":"order_intent","side":"buy","symbol":"EURUSD","quantity":"1000","quantityUnit":"units","orderType":"limit","price":str(limit_price)}]`（注意字段名是 `"price"` 十进制字符串，禁止市价单；若平仓/反手直接发对应方向的限价 `order_intent`）。
4. **构建与回测（2 步直达，统一用 `manifest_path`，不写多余总结脚本）**：新建策略一律用 `manifest.json` + `on_event(ctx, event)` 调 `strategy_development_build({operation_id, project_ref, manifest_path})` 冻结生成 `strategy_ref`（同一份 `strategy_ref` 可同时用于 `backtrader` 回测和 `active-trading#trade_plan` 托管；**禁止新建裸 `bt.Strategy` 走 `native_source_path`**，后者仅用于迁移用户已有的独立源码）。随后**立即**调 `strategy_development_backtest({operation_id, project_ref, experiment:{backend:"backtrader", development:devRef, config:{capital:"100000", commission:"0.0001", slippage:"0.00005", feed:{timeframe:"minutes", compression:60}}, parameter_space:{}, max_trials:1}})` 跑完原生 Backtrader 基线回测，直接读取结果用大白话向用户汇报收益、最大回撤、交易笔数、是否靠谱及主要风险（免额外写 `summarize.py` / `README.md` 消耗轮次）！

多阶段系统性改造、多因子探索或正式研报交付，才按工作流 `strategy.development`（`workflows/strategy.development.yaml`）开立 `workflow_plan` 并行推进；因子库无合格因子时 `factors` 可回退到 `sesame/auto-factor-mining:factor.development`。

按投资范围、假设、成本后比较目标和实际执行方式选择 framework、state_machine 或 hybrid。先建立简洁的基线，检查各槽返回的 gaps，再局部替换。需要实际报告时在委派报告作者时明确策略报告目标，传递项目及原生结果固定引用。

普通价格规则无需因子插件。要用因子时先查既有 factor_library，匹配定义、数据频率、用途和开发分区。需要独立因子检验时交给原插件的 factor_evaluate，确实缺定义才安排 factor_search。策略开发负责接入时点、变换、缺值和数值一致性，并用相同开发数据的整套策略对照检验边际贡献。

动手设计或改造前，调用 strategy_development_method 读取与当前判断相符的技法。新想法从 hypothesis-design 推导一种可观察的市场行为和能推翻它的反例。若几种解释都能产生同样的回测图，找最能区分它们的交易证据。根据证据选择方向预测、条件过滤、仓位调节或退出机制，并说明取舍。已有基线时，先用 trade-diagnosis 看成交路径、持仓有利与不利移动、成本和风险集中，再判断哪项改动值得测试。

可把具体的市场机制、替代解释、预期观察和鉴别实验写进 plan 的 research_design。由 Agent 按研究问题填写。在看到基线后形成的新解释随新版本记录。若一种更简单的解释已经足够，可以保留原策略或放弃候选。

研究收盘突破时，可以在编写完整策略前调用 strategy_development_study。用一份开发行情，先定回望期、跟踪期和方向。比较每个突破从信号收盘到下一根开盘的跳空，以及从开盘到指定期限仍能观察到的走势。若机会都集中在入场之前，优先检查报价与可成交时间。开盘后仍有延续时，对照相同时段、波动和风险，再写成本后基线。只有采用同一信号定义的实现才能复用这项判断。

例如“震荡时少亏”可能来自挑中更好机会，也可能仅来自少交易。按 incremental-evaluation 设计交易数或敞口相近的对照，核对被错过的趋势。时点可疑时先检查组件。在固定 SVL 行情的同一事件比较可用输入与不同预热长度。怀疑换手侵蚀时固定预测、风险预算和费率，预先写明改变哪个执行参数、期望成交额或佣金如何变化，再用相同开发期检验。把“机制如预期工作”和“委托目标改善”分别作答，保留退回原版的选择。

交易计划写成一份策略程序。需要自定义计算、公告或模型判断时，在工作区写 Python 的 `on_event(ctx,event)` 和清单，调用 strategy_development_build 的 manifest_path 固定代码、提示词与适配器。可在 plan 的 design.program_modules 先声明要实现的模块。把数值与语义表固定成 DataRef，用 strategy_development_verify 的 program_fixture 检查这份程序逐事件读了哪些输入、发出了哪些意图。已有单次回测可直接提供 result_ref 复核。SVL 仍可生成图和验证局部规则，既有独立原生实现可用 native_source_path 构建。

用 strategy_development_backtest 预先声明数据、成本、目标、约束与参数预算。主行情用 development，其他数值和语义表用 program_inputs。历史模型判断按 model_timeline 回放。需要采集新判断时，用 strategy_decision 的 capture_choices 读一次回测的固定请求，并把新时间线显式用于后续实验。独立留出可在搜索前声明 holdout_program_inputs 和 holdout_model_timeline。用 strategy_development_compare 比较变体，strategy_development_read 查看诊断与原生结果。研究与执行各自保留订单回执及授权。
