# Sesame 最终交易功能预期模型（最终收束版）

> 收束日期：2026-11-27  
> 适用范围：Sesame 插件生态（`sesame` 仓库）与宿主/桌面前端（`mt5agent` 仓库）  
> 基准代码：`active-trading 1.0.0`、`news-stream 0.3.0`、`strategy-development 1.3.0`、`strategy-authoring 3.1.1`、`backtrader 2.2.0`、`mt5 2.3.0`、`qmt 2.2.0`、`binance 1.1.0`、`mt5agent` 宿主与前端  
> 说明：本文为最终收束后的**唯一预期基线**，已整合单轨策略交易、全局禁市价单、检验全可选、IPS 与委托书职责分离，以及“聊天框下方自动交易开关替代逐次授权弹窗”的全部定型决策。

---

## 一、六条最终定型铁律

1. **IPS 管账户长期标准，委托书管单次任务需求**
   - **IPS（按账户长期维护）**：定义每个账户的长期投资目标、允许品类、杠杆/做空规则与长期硬风控红线（单笔最大金额、在场最大敞口、单品种上限等），是所有交易不可逾越的长期标准。
   - **委托书（按单次任务编写）**：由主 Agent 在接到具体任务时用来定义**本次任务需求**——做什么标的、动用多少预算、期限多久、预期怎么运作，必须在对应账户的 IPS 长期标准之内。
2. **省略繁琐的逐次弹窗授权，改为聊天框下方“是否允许自动交易”开关**
   - 移除 `request_authorization → 弹系统确认框 → 轮询取 grant_ref → activate` 这套多步弹窗授权流程。
   - 改为在**聊天输入框下方工具条**提供一个克制、直观的**“允许自动交易”开关**（由前端直接操作、宿主服务端真实存储，Agent 只能读取、绝不能自己打开）。
   - **关闭（默认安全态）**：Agent 可正常查账户、做投研、写策略、可选回测、影子预演盯盘，但不能向券商发出真实委托；需要真实下单时提示用户开启开关。
   - **开启（自动交易态）**：只要满足该账户的 **IPS 硬红线 + 本次计划边界 + 券商原生校验**，Agent 即可直接激活策略计划并自动执行；用户随时在聊天框下方一键关闭，即刻停止所有新开仓与新挂单（已有持仓的止损止盈保护与撤单/平仓通道不受阻塞）。
3. **彻底单轨：规则单与量化策略合一，只保留唯一交易入口**
   - 不区分手动下单和量化策略，取消对外公开的 `trade_order`，下线旧 `portfolio-execution` 与 `trading-decision`。
   - 简单价格挂单（内置标准限价单模板，免手写复杂代码）与复杂条件/新闻/模型策略**100% 走同一条路（固定策略版本 → `trade_plan`）**。
4. **全局禁止市价单：所有主动发单必须填明确价格**
   - 策略引擎、风控层与券商适配层三层禁用 `market` 市价单，主动委托必须提供明确价格（`limit`，以及券商支持时的 `stop_limit`）。
   - 需要尽快成交或主动平仓退出时，统一使用**带滑点边界的可成交限价单**；券商侧附挂的原生止损（如 MT5 持仓原生 SL）属券商服务器保护兜底，正常保留。
5. **盘前检验全可选，单次与反复只靠参数区分**
   - 投研、因子、情景检查、回测、影子预演全由 Agent 按场景选用，**去掉“必须回测”和“必须绑 K 线”的硬门禁**，仅在计划信息中如实标明做过/没做过哪些检验。
   - “只下一单”与“反复下单”不拆工具，只用计划参数 `max_entries`（`1` vs `N`）+ 最大敞口 + 有效期控制；**撤单、挂/改保护腿和减仓限价平仓独立核算，绝不占用 `max_entries` 或被开仓额度卡死**。
6. **唯一消息适配器中心：所有渠道统一装进 `news-stream`**
   - 所有新增消息源以及旧 `rss-collect`、`financial-research` 中的消息/公告/宏观/社区渠道统一收编进 `news-stream`，投研、回测、单次模型裁判与实盘策略共享同一份带可见时间、修订链与独立收件箱的事件流。

---

## 二、最终极简架构图

```mermaid
flowchart TD
    IPS["长期标准: 各账户 IPS\n(目标 / 允许品类 / 长期硬红线)"]
    TASK["单次任务: 委托书\n(主 Agent 定义本次需求/预算/期限)"]
    TOGGLE["聊天框下方开关\n是否允许自动交易 (默认关 / 宿主持有)"]

    PREP["可选盘前准备\n投研 / 因子 / 写策略或套用标准限价模板 / 可选回测"]
    NEWS["唯一消息中心: news-stream\n(统一适配所有渠道 + 多任务收件箱)"]

    PLAN["唯一交易总管: active-trading (trade_plan)\n规则单与量化策略合一 / 强制限价 / 统一风控与资金预留"]
    LLM["临场裁判: strategy-authoring\n(按需单次调用 -> 输出预设选项 + 限流)"]
    BRK["券商通道 v2\nMT5 / QMT / Binance"]

    IPS --> TASK --> PREP --> PLAN
    IPS --> PLAN
    TOGGLE -->|"开: 允许真实执行\n关: 仅影子预演"| PLAN
    NEWS --> PREP
    NEWS --> PLAN

    PLAN <-->|"按需问一次"| LLM
    PLAN -->|"只发带价格的限价单 / 撤单 / 保护"| BRK
    BRK -->|"成交与持仓回报自动回流\n自动维护 SL/TP/OCO -> 退出复盘"| PLAN
```

---

## 三、聊天框下方“自动交易开关”交互与安全设计

### 1. 界面呈现（位于聊天输入区下方，克制且醒目）
- **位置**：嵌入现有输入区底部控制条（对应前端 `composer-status` / composer footer 区域），与模型/模式控制保持同一套极简胶囊风格，不弹原生系统弹窗、不打断对话节奏。
- **三种清晰视觉态**：
  1. **关闭（默认）**：低调中性灰胶囊，图标 + 文案 `自动交易：关`（悬停提示：“开启后，本会话可在账户 IPS 风险红线内直接执行限价策略计划”）。
  2. **开启 · 模拟/测试盘**：柔和主题色/青绿色轻光胶囊，显示 `自动交易：开 · FTMO-Demo`（或已绑定的测试网标签），一眼辨识是模拟环境。
  3. **开启 · 实盘**：暖琥珀色警示边框胶囊，显示 `自动交易：开 · Live`；首次切到实盘开启时做一次轻量行内二次确认，随后本会话顺滑执行，随时一键切回关闭。
- **一键急停语义**：用户随时把开关拨回“关”，宿主立即更新会话权限标记——所有运行中的计划**即刻停止新开仓与新挂单**，但**继续正常维护已有持仓的止损止盈保护**，且允许用户随时指示撤单或限价平仓。

### 2. 宿主侧安全边界（绝不因省略弹窗而降低安全性）
- **UI 独占写入**：只有前端用户点击开关调用宿主受保护接口才能切换该会话的 `autoTradingEnabled` 状态；任何插件或 Agent 工具都**无权修改**开关。
- **发单最后一跳双重校验**：券商 `execution-v2` 真正发单前，宿主同时核验：
  1. 所属主会话的 `autoTradingEnabled === true`（且匹配允许的账户/环境）；
  2. 订单满足账户 IPS 结构化硬红线、计划 `max_entries` / 最大敞口 / 有效期，且不是市价单；
  3. 仅减风险动作（撤单、挂/改保护腿、减仓限价平仓）不受 `max_entries` 阻挡。

---

## 四、模块职责与 6 个唯一交易工具

### 1. 生态模块分工（零重合）

| 模块 | 唯一职责 | 与旧模块的关系 |
| --- | --- | --- |
| `memory` | 保存各账户长期 **IPS**（含结构化硬红线）与长期策略认知 | 保留，补齐 IPS 硬红线结构化校验与引导 |
| `orchestration` | 主 Agent 编排与**单次任务委托书**方法 | 保留，移除旧执行入口引用 |
| `investment-research` / `auto-factor-mining` | 按需投研、证据综合、因子挖掘评价 | 保留，消息取材切齐 `news-stream` |
| `strategy-development` + `backtrader` | 固定策略构建、内置标准限价单模板、可选回测与在线单步常驻计算 | 保留并收纯（删掉残留旧 `online-*.js`） |
| `strategy-authoring` | SVL 可视化、单次受约束模型裁判与供应商限流 | 保留 |
| `news-stream` | **唯一消息适配器中心**（连接器注册表、删除墓碑、多任务收件箱） | 收编并退役 `rss-collect` 与 `financial-research` 消息源 |
| `active-trading` | **唯一交易总管**（规则单与量化策略合一、统一风控、限价执行、成交保护闭环、对账与复盘） | 彻底替代并退役 `portfolio-execution` 与 `trading-decision` |
| `mt5` / `qmt` / `binance` | 券商原生连接器与 `execution-adapter/2` | 保留，提示词全部收口指向 `active-trading` |
| `web-sources` / `web-extract` | 按需全网搜索与单页正文提取 | 保留，与持续消息频道正交 |

### 2. Agent 在 `active-trading` 里只认 6 个极简工具

去掉 `trade_order` 和逐次授权步骤后，Agent 面向交易的工具极其干净：

| 工具 | 职责 | 关键行为 |
| --- | --- | --- |
| `trade_bind` | 枚举并绑定精确券商账户、环境与能力修订 | 同账户已绑定可直接复用 |
| `trade_account` | 只读余额、全来源持仓、挂单、预留、报价与步长 | 纯只读，零副作用 |
| `trade_plan` | **唯一交易入口**：`create`、`validate`、`activate`、`pause`、`stop`（含撤未成交挂单）、`update`、`retry_event`、`list`、`get` | 接受自定义策略或内置标准限价单模板；检验全可选，如实展示；`activate` 直接读取宿主“自动交易开关”状态决定进入真实运行还是影子运行 |
| `trade_event` | 向运行中计划输入外部观察或人工限价退出指令 | 校验来源与可见时间 |
| `trade_status` | 查询计划状态、订单回执，或 `reconcile:true` 按原操作 ID 补查券商 | 未知状态永不换 ID 重发 |
| `trade_review` | 按指定截止时点冻结复盘（成交、滑点、手续费、保护状态与信号/模型归因） | 如实保留缺口，不混口径 |

---

## 五、基于当前已有代码的收口改造清单

当前本地源码已具备核心底座，对齐本最终收束版只需落地以下 **5 项精确改造**：

1. **聊天框下方“自动交易开关”替换弹窗授权（`mt5agent` 前端 + 宿主）**：
   - 前端在 `modules/frontend/src/features/conversation/`（紧贴 `composer-status` / 输入栏底部）新增美观的 `AutoTradingToggle` 胶囊开关，区分关闭 / 模拟盘开启 / 实盘开启（实盘首次行内确认）；
   - 宿主服务端维护会话级 `auto_trading_policy`（仅前端 HTTP/IPC 可改，插件只读），将 `modules/plugins/host-v2/trading-grants.js` 演进为基于开关 + IPS + 计划边界的实时准入与增/减风险分离计数器，移除 `electron/trading-confirmation.cjs` 逐次弹窗阻断路径。
2. **收口 `active-trading` 为单轨 + 禁市价单 + 检验全可选**：
   - 移除对外 `trade_order` 工具及 `trade_plan` 的 `request_authorization` 步骤；
   - 删掉 `lib/plan-runtime.js` 的 `BACKTEST_REQUIRED` 硬门禁（改为 `verification` 诚实字段）与 `lib/plan-inputs.js` 强绑 `bars` K 线的限制；
   - 在 `active-trading`、`backtrader/strategy_adapter.py` 与 `mt5agent/modules/plugins/execution-v2.js` 三层全局禁用 `market` 市价单，强制明确限价；
   - 提供**内置标准限价挂单策略模板**，让 Agent 挂简单价格单无需手写 Python 文件。
3. **修复跨模块真实联调断层**：
   - `backtrader/strategy_adapter.py`：`order_intent()` 完整透传 `stopLoss / takeProfit / positionId / reduceOnly`；
   - `active-trading/lib/order-service.js` ↔ `execution-v2.js`：区分本地整数 `order.version` 与券商原生字符串 `broker_order_version`，修复改单/撤单版本校验冲突；
   - `active-trading/lib/protection.js`：兼容无 `position_id` 的 Binance 现货余额保护模型；
   - `active-trading/lib/plan-driver.js`：接通券商 `subscribeQuotes` 推流（保留轮询降级）；
   - 补强 `active-trading` 的 `instructions.md` 与 `SKILL.md`（最小示例 + IPS 结构化红线缺失引导）。
4. **清退旧插件与修绿仓库检验**：
   - 修复 `sesame/memory` 的 `surface.lock.json` 失配，重建 `inventory.json` 与 `official-plugins.lock.json`，确保 `inventory --check` 与 `verify-cases.mjs` 全绿；
   - 清理 `strategy-development` 遗留的旧 `online-*.js`；
   - 统一更新 `mt5 / qmt / binance / orchestration / investment-research` 提示词指向 `active-trading` 与 `news-stream`，按步骤下线 `portfolio-execution`、`trading-decision`、`rss-collect` 并收窄 `financial-research`。
5. **真环境闭环验收与桌面交付**：
   - 在 **MT5（FTMO-Demo）** 上用真实宿主 + 聊天框“自动交易开关”跑通两条完整闭环：简单限价单（`max_entries=1`）与条件+新闻+模型策略（`max_entries>1`），涵盖成交回流、净仓位保护、关闭开关急停、崩溃重启恢复与复盘；
   - 横向验收 QMT 与 Binance Spot Testnet，随后打包安装至个人桌面工作区并接通 Claude Desktop MCP。
