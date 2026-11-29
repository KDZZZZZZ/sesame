---
name: active-trading
description: Operate any bound broker account (MT5, QMT, Binance) through the single-track limit-only trade_plan runtime, including direct price orders, multi-entry strategies, manual limit exits, reconciliation and reviews.
---

# 主动交易操作指南

偏主观到偏量化共用 `sesame/active-trading#trade_plan`。偏主观（低预设）时，主 Agent 在事件发生后视情况挂限价单，也可让固定策略在粗条件触发后用 `ctx.model.choose` 择机。轻量核验后设置低 `max_entries`、严格止损和短有效期。偏量化（高预设）时，事先明确触发、入场、仓位、风控、退出与失效条件，由 `strategy-development` 和 `backtrader` 检验扣除成本后能否在样本外稳定重复盈利，再挂载同版 `strategy_ref`。

已明确或能推断的任务优先。只有完整 IPS、笼统“要赚钱”且推断不出具体任务时，默认先给主观快线小额试点预算，同时开展量化长线研究。开关关闭时交付可执行方案或影子预演。用 `trade_review` 复盘试单，将反复有效的模式纳入长线研发，委托书复审时逐步把主力额度交给已验证上线的策略。

## 一、标准 4 步最短路径

1. **绑定并读账户**：`trade_bind({action:"list"})` → 若未绑定则 `trade_bind({action:"bind", ...})` → `trade_account({binding_id, symbols:[...]})` 取得原生单位（`lot` / `share` / `base_asset`）、报价币种、最小步长、最新盘口以及当前 `auto_trading` 开关状态。
2. **确认账户 IPS 硬红线**：调 `memory_trading_context({})`。若缺少 `schema: "sesame.account-risk/1"` 的可执行红线，按当前账户余额和合约规格拟出明确上限请用户确认；保存时直接取 `memory_trading_context` 返回的 `recent_user_messages` 中的真实消息 ID 填 `confirmation_source` 与 `sources`（绝不查 `host#messages`），`content` 必须为纯 JSON 且仅含标准字段（`schema, account_id, environment, currency, max_order_notional, max_open_notional, max_symbol_quantity, allowed_symbols, allow_short`；不限具体品种白名单时省略 `allowed_symbols`，修改既有铁律务必 `update` 原条目，例：`{"schema":"sesame.account-risk/1","account_id":"...","environment":"demo","currency":"USD","max_order_notional":"5000","max_open_notional":"10000","max_symbol_quantity":{"EURUSD":"0.05"},"allowed_symbols":["EURUSD","XAUUSD"],"allow_short":true}`）。
3. **创建并校验 `trade_plan`**：简单限价单传 `rule`；自定义策略传 `strategy_ref`（`result_ref` 回测引用与 `source` K 线均为**可选**）。接着调 `trade_plan({action:"validate", plan_id, expected_revision})` 核对能力缺口、检验摘要和开关状态。
4. **激活运行**：向用户简明汇报检验状态与边界后调 `trade_plan({action:"activate", plan_id, expected_revision, operation_id})`。若遇 `AUTO_TRADING_DISABLED`，提醒用户打开聊天框下方的“自动交易”开关（关/开）后再重试激活（或先用 `mode:"shadow"` 预演）。

---

## 二、三种高频场景的最小 JSON 模板

### 场景 1：直接挂一笔限价单（内置模板，免写代码、免回测）

```json
{
  "action": "create",
  "binding_id": "<trade_bind 返回>",
  "binding_revision": 1,
  "operation_id": "plan-eurusd-limit-01",
  "mode": "authorized",
  "expires_at": "2026-11-27T18:00:00Z",
  "rule": {
    "kind": "limit_order",
    "symbol": "EURUSD",
    "side": "buy",
    "quantity": { "value": "0.01", "unit": "lot" },
    "limit_price": { "value": "1.09200", "currency": "USD" },
    "stop_loss": { "value": "1.08800", "currency": "USD" },
    "take_profit": { "value": "1.10000", "currency": "USD" }
  },
  "scope": {
    "max_entries": 1,
    "max_quantity": "0.01",
    "max_notional": "1200",
    "currency": "USD",
    "protection": "native"
  }
}
```

### 场景 2：上线自定义策略（可带新闻与单次模型，可反复开仓）

```json
{
  "action": "create",
  "binding_id": "<trade_bind 返回>",
  "binding_revision": 1,
  "operation_id": "plan-xau-news-01",
  "mode": "authorized",
  "strategy_ref": { "id": "...", "revision": "...", "digest": "sha256:...", "kind": "resource", "schemaVersion": "1.0.0" },
  "expires_at": "2026-12-04T21:00:00Z",
  "scope": {
    "symbols": ["XAUUSD"],
    "sides": ["buy", "sell"],
    "actions": ["submit", "modify", "cancel", "protect"],
    "max_entries": 5,
    "max_quantity": "0.05",
    "max_notional": "15000",
    "max_cumulative_notional": "60000",
    "currency": "USD",
    "protection": "native"
  }
}
```
> 提示：若该策略做过回测，可附带 `result_ref`；未做回测或不需要 K 线时直接省略。若券商不支持原生保护（如 QMT、Binance 现货）且需要自动止损，确认用户知晓本地离线风险后再把 `protection` 设为 `"software_managed"` 并设 `max_slippage_bps`。

### 场景 3：盘中人工限价退出、停机撤单与异常对账

- **按明确限价平仓退出**（不消耗 `max_entries`，开关关闭后也可用）：
```json
{
  "plan_id": "<plan_id>",
  "expected_revision": 2,
  "operation_id": "exit-01",
  "event_id": "manual-exit-01",
  "kind": "manual_exit",
  "limit_price": { "value": "1.09500", "currency": "USD" }
}
```
- **停止计划并撤销未成交挂单**：`trade_plan({action:"stop", plan_id, expected_revision, operation_id, cancel_open_orders:true})`
- **原单结果不明时补查**：`trade_status({binding_id, operation_id:"<原 operation_id>", reconcile:true})`
- **复盘归因**：`trade_review({binding_id, plan_id, as_of:"2026-11-27T20:00:00Z"})`
