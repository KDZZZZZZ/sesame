# 计划二：新轨统一交易运行时（替代旧手动交易/决策）与成交后持仓保护闭环计划

> 制定日期：2026-11-27  
> 基准源码：`sesame/strategy-development`（`1.2.0`）、`sesame/strategy-authoring`（`3.1.0`）、`sesame/backtrader`（`2.1.1`，待升版）、`sesame/portfolio-execution`（`2.1.4`）、`sesame/trading-decision`（`3.4.5`）、`sesame/mt5`（`2.2.7`）、`sesame/qmt`（`2.1.2`）、`sesame/binance`（`1.0.5`）  
> 关联文档：[2026-11-27 `news-stream` 统一消息适配器计划](2026-11-27-news-stream-adapter-consolidation-plan.md) · [2026-11-26 架构与接口基线](2026-11-26-active-trading-architecture-and-agent-interfaces.md)

---

## 一、目标与核心定位

用**唯一的新轨交易运行时插件 `sesame/active-trading`**，彻底替代原有的手动交易（`manual_trade_*`）、目标仓位执行（`sesame/portfolio-execution`）和旧版慢速多角色决策（`sesame/trading-decision`），并打通**成交后的持续持仓管理、保护单联动与退出复盘闭环**。

收口后的各插件职责**彻底零重合**：

| 插件 / 层 | 收口后的唯一职责 | 变化说明 |
| --- | --- | --- |
| `memory` / `orchestration` | 账户 IPS、已确认风险红线、短期投资委托书 | 职责不变；提示词改为指向唯一交易入口 `active-trading` |
| `investment-research` / `auto-factor-mining` | 投研证据、因子挖掘与评价 | 职责不变（消息取材切到 `news-stream`） |
| `strategy-development` + `strategy-authoring` + `backtrader` | 策略开发、SVL 图、固定 Python 构建、离线回测与单次受约束模型判定 | **卸掉实盘在线运行包袱**：把 `strategy_development_live` 迁入 `active-trading`，专注做好“盘前研发 + 盘中单次模型限流服务” |
| **`news-stream`** | 唯一消息与事件流适配器中心 | 见计划一 |
| **`active-trading`（新建统一交易入口）** | **接管一切实盘/模拟盘执行**：单笔明确下单 + 固定策略持续运行 + 统一风控/资金预留 + 成交后保护/退出 + 账本对账与复盘 | **彻底替代 `portfolio-execution` 和 `trading-decision`** |
| `mt5` / `qmt` / `binance` | 各券商原生连接器与能力声明（升级 `execution-adapter/2`） | 只负责对接券商与报告真实能力，不承载跨计划风控或策略逻辑 |

### 替换后的极简交互图

```mermaid
flowchart TD
    MA["主 Agent\n读 IPS / 写短期委托书 / 协调"]
    DEV["盘前研发与回测\nstrategy-dev / SVL / backtrader"]
    NEWS["统一消息中心\nnews-stream"]

    subgraph AT["active-trading (唯一交易入口, 完全替代旧手动交易与旧决策)"]
        ENTRY["统一入口\n单笔下单 (trade_order) + 策略运行 (trade_plan)"]
        RISK["统一风控与资金池\n账户硬红线 / 跨计划资金预留 / 唯一写入锁"]
        LIFE["挂单与持仓生命周期\n成交回流 -> 净持仓更新 -> SL/TP/OCO 保护 -> 退出"]
        LEDGER["WAL 幂等账本 / 异常对账 / 交易复盘"]
    end

    LLM["单次模型选择\nstrategy-authoring (枚举选项 + 限流)"]
    BRK["券商适配器 v2\nMT5 / QMT / Binance"]

    MA -->|"直接下明确单笔"| ENTRY
    MA -->|"先研发再上线"| DEV
    DEV -->|"冻结策略版本"| ENTRY
    NEWS --> ENTRY

    ENTRY <-->|"按需问一次"| LLM
    ENTRY --> RISK --> BRK
    BRK -->|"成交 / 撤单 / 拒单回报"| LIFE
    LIFE -->|"驱动原策略重新判断"| ENTRY
    LIFE --> LEDGER
```

---

## 二、当前已落地成果与必须补齐的缺口

本轮工作区已跑通“写策略 → Backtrader 回测 → 限时窗口等条件 → 单次模型判断 + 限流 → MT5 模拟预检/单笔挂撤”，**不需要推翻重来**，而是直接吸收现有模块并补齐以下 5 个关键缺口：

1. **入口分裂**：单笔单在 `portfolio-execution`、组合调仓在 `trading-decision`、策略条件窗在 `strategy-development`，三者各有账本，跨计划会竞争同一账户资金额度。
2. **每窗最多 1 笔单、无成交后闭环**：当前 `online-scheduler` 和 `online-orders` 都是“一单即止（one-shot）”，成交后不会回流驱动策略计算净持仓、挂/改止损止盈（SL/TP/OCO）或执行退出。
3. **在线执行性能与版本卫生**：
   - `backtrader` 改了 26 个文件但版本号仍停在 `2.1.1`；
   - 在线每来一个事件都临时 `mkdtemp` 拉起一次 Python 子进程，高频报价下延迟和 IO 开销偏高。
4. **券商适配器能力不统一**：当前仍是 `sesame.execution-adapter/1`，缺乏统一的能力矩阵协商（谁支持原生 SL/TP、谁支持原生 OCO、谁支持改单、谁有报价/账户流）；QMT 与 Binance 尚未接入同一条策略链。
5. **桌面交付与外部入口断层**：个人工作区安装的还是旧版插件，尚未接入最新构建与 Claude Desktop MCP 任务接口。

---

## 三、分阶段实施计划

### 阶段 1：搭建 `sesame/active-trading` 底座与统一单笔/风控层（先接管“手脚”）

**目标**：建立统一的 7 个 Agent 工具骨架、WAL 账本、账户唯一写入锁和跨计划资金预留池，使单笔手动交易（`trade_order`）完整覆盖并优于旧 `manual_trade_*`。

1. **新建包 `plugins/optional-api-v1/packages/active-trading/`**：
   - 公开 7 个精简工具（合同对齐 [2026-11-26 设计文档](2026-11-26-active-trading-architecture-and-agent-interfaces.md)）：
     - `trade_bind`（枚举/绑定精确账户、环境与能力矩阵修订）
     - `trade_account`（只读账户余额、全来源持仓、挂单、预留与覆盖）
     - `trade_plan`（创建、校验、请求宿主授权、激活、暂停、恢复、换版策略实例）
     - `trade_event`（显式输入外部事件或手动触发重评）
     - `trade_order`（单笔明确下单/改单/撤单/预检，**直接替代全部 `manual_trade_*`**）
     - `trade_status`（查计划、订单、授权决定，以及 `reconcile:true` 按原操作 ID 补查券商）
     - `trade_review`（按计划或回执冻结归因复盘，区分信号、模型选择与滑点/费用）
   - 精简提示词：`instructions.md` 只保留路由原则与红线，`skills/active-trading/SKILL.md` 只放“单笔 / 策略计划 / 未知状态补查”3 条最短操作路径。
2. **统一账户硬风控、资金预留与唯一写入锁（`lib/sizing-risk.js`、`lib/ledger.js`）**：
   - 单笔单（`trade_order`）与策略单（`trade_plan`）全部经过同一套风控检查：读取 `memory` 中已确认的账户硬红线、核算账户全部持仓与在途挂单、按账户绑定加原子写入锁与资金预留；
   - **两份并发计划竞争同一账户额度时原子校验**，严禁超用风险预算；
   - 发送前事务写 WAL（`operations / orders / fills / reservations`），发送后若进程中断或回执不明，状态置为 `unknown`、锁住对应预留并阻止重复发单，只能沿原 `operation_id` 调 `reconcile` 查清原单。
3. **落地宿主统一授权回流约定（配合 `mt5agent` 宿主）**：
   - 计划侧通过 `trade_plan(validate → request_authorization)`、单笔侧通过 `trade_order(preview)` 在主会话展示账户、标的、数量/预算、期限与保护方式；
   - 宿主签发不可伪造的 `grant_ref`（绑定计划/意图摘要、账户修订、上限与到期时间），消费时由后端与宿主双重核验，彻底杜绝后台借用 `userAuthorized:true` 绕权。

---

### 阶段 2：迁入在线策略引擎并打通“成交后持仓保护与退出闭环”（核心突破）

**目标**：把当前暂放在 `strategy-development` 的在线运行模块迁入 `active-trading`，从“每窗最多 1 笔单”升级为“**多笔全生命周期 + 净持仓驱动保护 + 崩溃恢复**”。

```mermaid
flowchart LR
    F1["订单提交 / 挂单"] --> F2["分批成交或完全成交"]
    F2 --> F3["按券商成交 ID 去重\n更新净持仓与剩余挂单"]
    F3 --> F4["自动核对保护腿\n按净已成交量挂/改 SL/TP/OCO"]
    F4 --> F5["回报回流策略 on_event\n决定继续持有 / 加减仓 / 退出"]
    F5 -->|"有新动作"| F1
    F5 -->|"平仓或窗口到期"| F6["全量对平账户\n生成 trade_review 复盘"]
```

1. **迁移并升级在线运行时模块**：
   - 将 `strategy-development/online-{runtime,scheduler,driver,inputs,news,orders,state}.js` 吸收改造为 `active-trading/lib/{plans,event-loop,input-window,evaluate,order-service,protection,reconcile}.js`；
   - `strategy-development` 回归纯粹的研发工具（`plan / build / verify / backtest / compare / read`），不再承担后台常驻实盘调度；
   - 与 `news-stream` 对齐（计划一阶段 3），改为使用统一消费者收件箱 + `ack`，并保留 `strategy-authoring` 的单次模型选择与供应商级 RPM/429 限流。
2. **实现多笔订单状态机与成交回报回流**：
   - 订单状态独立跟踪：`prepared → submitting → working → partially_filled → filled / cancelled / rejected / unknown`；
   - 每笔券商成交按原生 `fill_id` 去重入账，实时计算 `filled_qty`、`remaining_qty` 和账户净持仓；
   - 将 `fill`、`order_update`、`position_update` 作为标准事件投递回原策略的 `on_event(ctx, event)`，触发策略重新判断是否加减仓、移动止损或平仓退出；
   - 进程等待模型答复期间，**绝不阻塞**成交回报入账与已有持仓的保护单管理。
3. **实现持仓保护与异常恢复（`lib/protection.js`、`lib/reconcile.js`）**：
   - **按净已成交量动态匹配保护**：例如挂单 10 股先成交 4 股，立即为已成交的 4 股挂/调整保护，剩余 6 股只占挂单预留；
   - **撤单与成交竞态**：发出撤单后若仍收到成交回报，正常入账并补挂对应保护；
   - **OCO / 保护腿异常处置**：当止损或止盈任一腿状态不明（`unknown`）或断线重连时，**立即冻结新增风险**，先向券商核清两腿终态和真实净持仓，再决定补挂或撤除多余保护腿；
   - **原生保护 vs 软件托管**：优先使用券商原生 SL/TP/OCO；若券商不支持，仅当策略与用户授权明确接受 `software_managed`（并知晓本机离线风险）时才允许本地触发保护；
   - **跨交易日重启恢复**：宿主重启后，同一账户绑定只允许唯一执行端，先恢复未知单、净持仓与保护腿，再按游标恢复行情/新闻订阅和调度器。
4. **优化在线策略步骤执行开销**：
   - 在 `backtrader`（同步升版为 `2.2.0`）中保留 `backtrader_program_step` 契约，但增加可选的**按实例隔离的长驻轻量 Python worker**（带超时强杀与内存上限回收），把单事件评估延迟从每次冷启子进程（数百毫秒）降至毫秒级，同时继续保留每次事件的持久化 `checkpoint`。

---

### 阶段 3：券商适配器升级至 `sesame.execution-adapter/2`（先 MT5 全闭环，再扩 QMT / Binance）

**目标**：让 `active-trading` 用同一套代码透明驱动三大券商，遇到不支持的能力在绑定/校验阶段就清晰暴露，不在盘中踩坑。

1. **定义并落地 `sesame.execution-adapter/2`**：
   - 在 `identity` 返回标准能力矩阵：`accountModel`（手数/股数/现货多资产）、`supportedOrderTypes`、`supportedTif`、`modifyFields`、是否支持随单 SL/TP、原生 OCO、`reduceOnly`、做空、报价流与账户流；
   - `submit` / `modify` / `cancel` / `recover` 统一采用十进制字符串传数量和价格，严格区分 `submission_attempted: false / true / null` 与 `broker_accepted / filled`。
2. **按优先级分批接入**：
   - **第一批：`sesame/mt5`（`2.2.7 → 2.3.0`）**：
     - 并列注册 `execution-adapter/2`，补齐标准报价订阅（`subscribeQuotes`）、改单与保护单/持仓票号联动、账户流重连快照重建；
     - 在 **FTMO-Demo** 上完成**第一条完整模拟账户闭环记录**（真实输入 + 真实单次模型选择 + 影子预检 + 授权模拟成交 + 净仓位保护 + 退出平仓 + 逐笔费用/滑点对账复盘）。
   - **第二批：`sesame/qmt`（`2.1.2 → 2.2.0`）**：
     - 注册 `/2`，声明“仅正整股限价单、T+1 可卖量约束、无原生随单 SL/TP”，补齐标准订单/成交查询与有界轮询覆盖标记；
     - 用同一策略验收“能力缺口提示 + 股票股数定仓 + 授权降级”。
   - **第三批：`sesame/binance`（`1.0.5 → 1.1.0`）**：
     - 注册 `/2`，接入现货多资产余额模型、生产/Spot Testnet 严格身份隔离、仅减量改单与账户流补查；
     - 用同一策略验收现货交易对过滤器、撤单与成交竞态及费用核算。

---

### 阶段 4：平滑替换并正式下线 `portfolio-execution` 与 `trading-decision` + 桌面交付

**目标**：安全完成新旧切换，消除双轨维护成本，并把最新宿主与插件交付到个人桌面工作区和 Claude Desktop。

1. **唯一写入者切换与旧插件退役步骤**：
   - **Step A（影子验证）**：`active-trading` 以只读/预检模式并行核对账户与意图，不写实盘；
   - **Step B（结清旧单）**：核清 `portfolio-execution` 与 `trading-decision` 下的遗留活动挂单、未决 Run 和资金预留，确认无悬而未决的 `unknown` 操作；
   - **Step C（切换入口）**：将 `orchestration`、`memory`、`user-guide`、`plugin-manager` 中的交易引导全部切向 `active-trading`，停用 `portfolio-execution` 和 `trading-decision` 的新写入入口；
   - **Step D（只读归档与下线）**：为历史 `portfolio-execution` 回执与 `trading-decision` 日报保留一次性只读导出/查看工具或归档文档，随后在官方插件清单与 `inventory-policy.json` 中正式退役这两个旧包（以及将 `backtrader` 版本号同步更新并重建 `official-plugins.lock.json`）。
2. **个人桌面与外部入口交付**：
   - 使用构建脚本打包本轮匹配的宿主与全部新版插件（含 `news-stream`、`strategy-authoring 3.1.0+`、`strategy-development`、`backtrader 2.2.0+`、`mt5 2.3.0+`、`active-trading 1.0.0`），安装到个人工作区替代旧版（1.1.0 / 2.1.2 / 2.2.5）；
   - 将 SesameBot MCP 任务接口登记到本机 Claude Desktop 配置，验收“从 Claude 提交有期限委托 → 研发回测 → 影子运行 → 授权模拟运行 → 查回执 → 跨日重启恢复 → 复盘报告”的端到端路径。

---

## 四、核心验收标准（必须可观测、可复现）

- [x] **单笔与策略统一风控**：同一账户同时跑 2 份策略计划 + 1 笔 `trade_order`，并发竞争同一风险额度时绝不超限；旧 `manual_trade_*` 场景可 100% 由 `trade_order` 完成。
- [x] **幂等与掉线恢复**：在“写 WAL 前、写 WAL 后发送前、券商已收单未回执”三个断点分别中断进程；只有可证未发送才允许恢复重发，其余一律沿原 `operation_id` 调 `trade_status(reconcile=true)` 补查，原生重复下单次数恒为 0。
- [x] **持仓保护与竞态闭环**：在模拟测试中覆盖“分批成交（4/10 先成交挂 4 股保护）、撤单与成交同时到达、OCO 一腿状态不明冻结新增风险、断线重连后对平净持仓与剩余挂单”。
- [x] **模型非阻塞与限流**：模拟 429、超时、非法选项、旧 epoch 迟到回复——验证模型阻塞期间成交与保护照常处理，过期/异常回复触发保守回退且不增加风险。
- [x] **第一条完整 MT5 模拟账本记录**：在 FTMO-Demo 上跑通一次从策略修订、真实输入与模型选择、影子预检、到授权成交（或明确验收到期零成交分支）、保护、退出与 `trade_review` 逐笔对账的完整运行。
- [x] **跨券商与旧包退场**：QMT 与 Binance 均通过 `/2` 能力协商与单位校验用例；旧 `portfolio-execution` 和 `trading-decision` 退场后仓库 `inventory --check`、`verify-cases.mjs` 与宿主集成测试全绿。

## 实施验收（2026 年 11 月 27 日）

`active-trading` 1.0.0 现为交易入口。研发固定策略和回测后，单笔与策略统一执行账户授权、风险预算和资金预留。旧交易命令、运行和预留已完成核销，归档可只读打开。个人桌面已核对 16 个交付相关插件，包含 `strategy-development` 1.3.1、`financial-research` 2.2.0 与 `investment-research` 4.1.0。Claude Desktop 已完成接入握手。[桌面插件清单](../../../outputs/active-trading-20261127-desktop-plugins.json)[交付文档](../../../outputs/Sesame消息与主动交易交付验收-20261127.md) · [旧账本归档](../../../outputs/旧交易只读归档-20261127.json)

FTMO-Demo 的最终影子窗口读取 30 根 EURUSD 五分钟 K 线。真实模型选择 `inspect`，窗口处理 104 个事件，原生预检返回码 0。窗口到期，发单 0 次、成交 0 笔。重启后按同一截止时刻得到相同复盘。分批成交、保护调量、授权退出和跨日恢复通过可控券商验证。QMT 和 Binance 的能力及单位检查已有回归覆盖，实盘成交仍需相应账户验收。[FTMO 回执](../../../outputs/active-trading-FTMO-shadow-20261127.json) · [跨交易日用例](../../plugins/optional-api-v1/tests/active-trading-account.test.mjs)

Claude Desktop 拉起了注册代理。通过相同配置的标准 MCP 客户端提交限时任务，已取回最终答复。桌面委托、FTMO 原生预检、隔离账户授权成交和跨日恢复分别有记录，依用户要求，Claude 图形界面仅查看空白输入框，未提交消息。[桌面委托回执](../../../outputs/active-trading-20261127-claude.json)

隔离宿主的同一条 SesameBot MCP 委托已经串通研发、原生 Backtrader 回测、影子预检、独立宿主授权、受控 MT5 模拟成交与复盘。Backtrader 2.2.2 将常驻 Python 的工作目录归还给拥有进程的插件，解决 Windows 上任务收尾时的 `RUN_RELEASE_FAILED`。修复后的任务完成了 15 次 Agent 工具调用。可控时钟跨日并重开宿主后，原号仍可读到相同复盘，运行和授权消费数量相同。MCP 的截止文字说明委托时限，交易计划的 `expires_at` 由引擎强制执行。[修复前回执](../../../outputs/active-trading-委托复盘-20261127-修复前.json) · [完整委托回执](../../../outputs/active-trading-委托复盘-20261127.json)
