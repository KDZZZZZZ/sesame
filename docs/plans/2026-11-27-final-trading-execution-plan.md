# Sesame 最终交易体系实施计划（架构收口与落地路线）

> 制定日期：2026-11-27  
> 对应目标模型：[2026-11-27 最终交易功能预期模型（最终收束版）](2026-11-27-final-trading-target-model.md)  
> 涉及仓库：`e:\brief2great\sesame\mt5agent`（宿主与桌面前端）、`e:\brief2great\sesame\sesame`（插件生态）

---

## 一、实施总览（5 个里程碑，自底向上逐层收口）

遵循**“先定底层控制面 → 再收口唯一交易层 → 再打通跨模块断层 → 再清理旧包与锁 → 最后真机验收交付”**的顺序，保证每一层边界干净、不引入临时补丁、每完成一个里程碑即可独立验证。

```mermaid
flowchart LR
    M1["M1. 宿主与前端控制面\n聊天框自动交易开关\n替代弹窗 + 全局禁市价"] --> M2["M2. 唯一交易层单轨化\n去 trade_order / 检验全可选\n内置标准限价单模板"]
    M2 --> M3["M3. 跨模块断层修复\n策略意图透传 / 版本号对齐\n报价推流 / 现货保护"]
    M3 --> M4["M4. 清旧与全仓收口\n退场 4 个旧包 / 统一提示词\ninventory 与锁全绿"]
    M4 --> M5["M5. 真环境验收与交付\nFTMO-Demo 双场景闭环\nQMT/Binance + 桌面/MCP"]
```

---

## 二、分层架构映射（每一层只改自己该管的事）

| 架构层 | 仓库与核心位置 | 本轮只负责解决的问题 |
| --- | --- | --- |
| **交互控制层** | `mt5agent/modules/frontend/src/features/conversation/` | 聊天框下方“允许自动交易”开关（关闭 / 模拟盘 / 实盘三态，美观克制） |
| **宿主安全与协议层** | `mt5agent/modules/agent/`、`modules/plugins/` | 独占持有开关状态、拆分增/减风险计数、协议层全局禁市价单、移除弹窗链路 |
| **策略研发与计算层** | `sesame/.../strategy-development/`、`backtrader/`、`strategy-authoring/` | 内置标准限价单模板、意图字段完整透传、清理旧在线死代码、新闻超预算硬边界 |
| **唯一交易运行时层** | `sesame/.../active-trading/` | 单轨 6 工具、去掉回测/K 线硬门槛、原生版本号对齐、报价推流、多模型保护适配 |
| **生态与券商边界层** | `mt5/`、`qmt/`、`binance/`、`memory/`、`orchestration/`、`news-stream/` 及旧包 | 提示词统一指向 `active-trading` 与 `news-stream`，正式清退旧包并重建锁与清单 |

---

## 三、分里程碑详细任务

### 里程碑 M1：宿主与前端控制面收口（`mt5agent` 仓库）

**目标**：把交易开关控制权牢牢收归前端 UI + 宿主服务端，移除逐次弹窗授权，并在最底层协议锁死“禁止市价单”。

1. **聊天框下方“允许自动交易”开关（前端）**
   - 位置：`modules/frontend/src/features/conversation/composer.tsx`、`composer-status.tsx`，新增独立组件 `auto-trading-toggle.tsx` 与样式文件；
   - 呈现规范：
     - **关闭（默认）**：中性灰胶囊 `自动交易：关`；
     - **开启 · 模拟/测试盘**：青绿/主题色轻光胶囊 `自动交易：开 · Demo`（展示已绑定环境）；
     - **开启 · 实盘**：暖琥珀警示边框胶囊 `自动交易：开 · Live`（首次开启实盘做一次轻量行内二次确认）；
     - 随时一键拨回关闭，即刻停止新开仓与新挂单。
   - 数据接口：在 `modules/frontend/src/lib/api/conversations.ts` 对接宿主受保护的会话策略接口。
2. **宿主会话策略与移除弹窗链路（后端）**
   - 位置：`modules/agent/server.js`、`modules/agent/store.js`；
   - 新增会话级 `auto_trading_policy` 持久化字段（仅前端路由可改，任何插件/Agent 能力只读不可写）；
   - 移除 `modules/agent/trading-confirmation.js`、`modules/frontend/electron/trading-confirmation.cjs` 及 `server.js` 中的桌面弹窗回调挂载。
3. **宿主发单准入重塑与全局禁市价单（插件宿主层）**
   - 改造 `modules/plugins/host-v2/trading-grants.js`：
     - 从“签发/轮询一次性 `grant_ref`”演进为“实时核验所属会话 `auto_trading_policy.enabled === true` + 精确绑定 + 计划边界”；
     - 将限额计数拆分为**增风险配额**（`usedEntries / max_entries`、`usedNotional`）与**减风险通道**（`cancel`、`protect`、`reduce_only` 限价平仓不扣开仓次数和开仓额度）；
   - 改造 `modules/plugins/execution-v2.js`：
     - `validateIntent` 彻底移除并拒绝 `order_type === 'market'`，强制所有主动委托携带明确正十进制 `limit_price`。

**M1 验收标准**：
- 前端开关三态切换流畅、刷新后保持状态，一键关闭立即阻断新开仓但不影响撤单和保护腿；
- 宿主单测验证：开关关闭时发单必拒、Agent 无法修改开关、`max_entries=1` 用完后 `protect/cancel/reduce_only` 仍正常放行、`market` 单必拒。

---

### 里程碑 M2：唯一交易层 `active-trading` 单轨化（`sesame` 仓库）

**目标**：让 `active-trading` 真正成为规则单与量化策略合一的唯一交易入口，干净、轻量、无冗余步骤。

1. **工具面收口为 6 个**
   - 从 `active-trading/plugin.yaml` 移除对外工具 `trade_order`（删除 `tools/trade_order.yaml`，保留内部 `lib/order-service.js` 供运行时与保护腿调用）；
   - 更新 `tools/trade_plan.yaml` 与 `lib/plan-runtime.js`：移除 `request_authorization` 动作和 `grant_ref` 入参，`activate` 直接读取宿主“自动交易开关”状态决定是否启用真实执行（未开开关时明确提示用户开启或允许以 `shadow` 模式预演）。
2. **拆掉多余硬门禁（检验全可选）**
   - `lib/plan-runtime.js`：移除 `BACKTEST_REQUIRED` 阻断，改为在 `validate` 结果中诚实输出 `verification: { syntax_checked, scenario_verified, backtested, shadow_checked }`；
   - `lib/plan-inputs.js`：移除强要求必须绑定 `bars` 主 K 线的校验，允许策略只绑定报价、`news-stream` 消息、定时或任意组合。
3. **内置标准限价单模板（让简单挂单一步到位）**
   - 在 `strategy-development`（或 `active-trading` 预置受版本控制的内置策略包）中提供标准 `limit_order` 模板；
   - Agent 只需提供 `{ symbol, side, quantity, limit_price, stop_loss?, take_profit?, expires_at }` 即可生成固定策略版本并直接进 `trade_plan(create → activate)`（默认 `max_entries: 1`），无需手写 Python 代码。
4. **全局禁市价单与减风险识别**
   - `lib/sizing-risk.js`、`lib/order-service.js`：禁用 `market`，`isClose` 同时识别 `reduce_only === true`；
   - `lib/protection.js`：软件托管退出统一按“最新可执行报价 ± 计划允许滑点”生成限价平仓单。

**M2 验收标准**：
- 模拟测试同时跑通两条完全同轨的路径：内置限价模板单（`max_entries=1`，0 回测、0 K 线）与自定义策略计划（`max_entries=3`）；
- `active-trading` 对外工具严格为 6 个（`trade_bind / trade_account / trade_plan / trade_event / trade_status / trade_review`）。

---

### 里程碑 M3：打通跨模块真联调断层（消除 mock 盲区）

**目标**：把前期代码审计发现的 4 处真实联调断点一次性修齐，让策略引擎、运行时与三大券商 `execution-v2` 无缝接通。

1. **打通策略意图字段透传（`backtrader`）**
   - 修改 `backtrader/strategy_adapter.py` 与 `program_step.py`：
     - `order_intent()` 禁止 `market`，保留 `limit` / `stop_limit`；
     - 完整校验并透传 `stopLoss`、`takeProfit`、`positionId`、`reduceOnly`，确保策略发出的带保护挂单与平仓意图原样进入 `active-trading`。
2. **修复改单/撤单原生版本号冲突（`active-trading` ↔ `execution-v2`）**
   - 修改 `active-trading/lib/order-service.js`、`lib/reconcile.js`：
     - 本地账本版本保留为整数 `version`，券商快照与回执中的原生订单版本单独存为字符串 `broker_order_version`；
     - 调用券商 `modify` / `cancel` 时传 `expectedVersion: target.broker_order_version`，彻底消除 `INVALID_ARGUMENT` 与 `ORDER_VERSION_CHANGED`。
3. **接入报价推流与兼容现货无票号保护（`active-trading`）**
   - `lib/plan-driver.js`：优先订阅券商 `execution-v2` 的 `subscribeQuotes` 推流，断流或券商不支持时平滑回退到有界轮询；
   - `lib/protection.js`：拆出清晰的两种保护策略适配器——`position_ticket`（MT5 按持仓票号维护原生 SL/TP）与 `asset_balance`（Binance 现货 / QMT 按计划归属成交量与可用余额维护软件托管限价保护腿）。
4. **补齐 IPS 红线引导与新闻预算硬边界**
   - 完善 `active-trading/instructions.md`、`skills/active-trading/SKILL.md`：补全最小调用模板、IPS 与委托书衔接说明，以及缺少结构化 `sesame.account-risk/1` 红线时引导用户确认并写入账户 IPS 的标准动作；
   - 复核 `strategy-authoring/lib/program-choices.js`：确保新闻窗超出模型预算时绝不静默跳过大记录，而是明确返回 `MODEL_INPUT_BUDGET` 按策略 `failurePolicy` 阻断或缩窗重评。

**M3 验收标准**：
- 新增**真实 `executionV2Capabilities` 联调集成测试**（不再 mock 券商协议包装层），验证策略输出带止损限价单 → 部分成交 → 改单 → 撤单竞态 → 挂/改保护腿 → 限价平仓 → `trade_review` 全流程通过；
- 分别覆盖 MT5（持仓票号保护）与 Binance 现货（余额模型保护）两条路径。

---

### 里程碑 M4：清退旧插件、收口提示词与全仓锁全绿

**目标**：让仓库和 Agent 视野彻底干净——只剩 1 个消息中心、1 个交易入口、0 冲突提示、0 校验红灯。

1. **清理遗留死代码与冲突引导**
   - 删除 `strategy-development` 目录下废弃的 `online-*.js` 文件；
   - 更新 `mt5 / qmt / binance` 的 `instructions.md`：明确声明所有交易执行统一通过 `active-trading`，底层交易工具仅供排障或适配器内部调用；
   - 更新 `orchestration`（IPS 管账户长期标准、委托书管单次任务需求）与 `investment-research`（消息取材全面收口至 `news-stream`）。
2. **正式退场 4 个被替代旧插件**
   - 按仓库边界规范归档并下线：`portfolio-execution`、`trading-decision`、`rss-collect`；
   - 收窄/归档 `financial-research`（已进入 `news-stream` 的消息/公告/宏观/社区源彻底撤除，保留历史冻结 artifact 的只读兼容读取）。
3. **修绿表面锁、清单与发布锁**
   - 修复 `sesame/memory` 的 `surface.lock.json` 失配；
   - 同步重建 `plugins/api-v1/inventory.json`、`plugins/api-v1/official-plugins.lock.json`、`plugins/optional-api-v1/official-plugins.lock.json`（纳入 `active-trading 1.0.0`、`news-stream 0.3.0` 及全部新版包）；
   - 跑通仓库全部静态与协议校验：`node plugins/api-v1/scripts/inventory.mjs --check`、`node plugins/protocol/evaluation/verify-cases.mjs` 及相关 `node --test` 用例。

**M4 验收标准**：
- `inventory --check` 与 `verify-cases.mjs` 退出码均为 0；
- Agent 路由 eval 测试验证：无论问“查账户”“挂限价单”“盯新闻做策略”“查未知单”，主 Agent 100% 路由到 `active-trading` + `news-stream`，不再误调任何旧工具。

---

### 里程碑 M5：真环境闭环验收与桌面/MCP 交付

**目标**：在真实宿主与真实模拟账户上跑通完整闭环，再把全套成果安装到日常工作区。

1. **MT5（FTMO-Demo）双场景真机闭环验收**
   - **场景 A（简单限价单，`max_entries=1`）**：打开聊天框“自动交易”开关 → 套用标准限价模板挂单 → 成交 → 自动核验原生 SL/TP → 限价平仓退出 → 产出 `trade_review` 逐笔对账记录；
   - **场景 B（量化策略，`max_entries=3`）**：接入 `news-stream` 真实频道 + 真实单次模型选择 → 触发限价开仓 → 成交回报回流 → 中途演练“拨回开关急停新开仓”与“强杀重启宿主恢复挂单/保护” → 最终对平并核对滑点、手续费与归因（补齐反事实对照输出及 `reports` 复盘报告）。
2. **QMT 与 Binance Spot Testnet 横向验收**
   - 在同一套 `active-trading` 上分别跑通 QMT（整数股限价单 / T+1 可卖量校验）与 Binance Spot Testnet（多资产余额 / 减量改单 / 撤单与成交竞态 / 软件限价保护）。
3. **个人桌面工作区安装与 Claude Desktop 接通**
   - 打包匹配版本的宿主与全部新版插件安装至个人日常工作区，替换旧版本；
   - 配置本机 `%APPDATA%\Claude\claude_desktop_config.json` 接入 SesameBot MCP，验收从外部会话发起委托、查看状态及跨日重启恢复。

---

## 四、建议立即启动顺序

推荐按 **M1 → M2 → M3 → M4 → M5** 顺序推进，**每个里程碑结束跑一次聚焦验证，不攒大炸弹**：
- **第一步（M1 + M2）**就能立刻在界面上看到聊天框下方的“自动交易”开关，并且 Agent 挂单彻底收口成单轨限价模式；
- **第二步（M3 + M4）**把所有跨模块暗坑、旧插件残留和仓库红灯一次清零；
- **第三步（M5）**直接拿干净的新系统去 FTMO-Demo 跑出第一条真实全闭环记录并装到你的日常桌面。
