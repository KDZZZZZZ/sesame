# M5 Verification Report: Live FTMO-Demo Dual-Scenario Execution, Desktop Upgrade & MCP Self-Test

- **Date**: 2026-11-27
- **Target Repositories**:
  - `e:\brief2great\sesame\mt5agent` (Desktop Host + Frontend + Packaging)
  - `e:\brief2great\sesame\sesame` (API 2 Core & Optional Plugins)
- **Broker Safety Boundary**: Strictly `FTMO-Demo` (`login: 1515376009`, `trade_mode: 0` DEMO only), `EURUSD`, `0.01` lot, verified `0` open positions and `0` working orders before and after verification.

---

## 1. Real-Broker Bugs Caught & Fixed During Live FTMO-Demo Verification

Live end-to-end execution against FTMO-Demo (`MetaTrader 5 x64 build 6230`, `MetaTrader5` Python SDK) caught **two real-broker defects** that unit mocks did not surface:

1. **`mt5/backend/python-tools.js` (`executionGuard` schema)**:
   - *Symptom*: Live `mt5_execution_v2_submit` rejected with `submission_attempted: false` before reaching `python-worker.py`.
   - *Root Cause*: `execution-v2.js` attaches `execution_guard.limit_order = true` and `execution_guard.expected_orders = [...]` (added in M3), while `python-tools.js`'s `order_send` `executionGuard` schema had `additionalProperties: false` without declaring those two properties.
   - *Fix*: Added `limit_order` and `expected_orders` to `executionGuard` in `plugins/optional-api-v1/packages/mt5/backend/python-tools.js` and added a regression test in `plugins/optional-api-v1/packages/mt5/tests/v2-boundary.test.js` (4/4 pass).

2. **`mt5/backend/execution-v2.js` (`recover` order/deal selectors)**:
   - *Symptom*: After placing real live ticket `594144760` on FTMO-Demo, `recover()` returned `state: "unknown"`.
   - *Root Cause*: Real MT5 Python SDK returns `None` (`-2, Terminal: Invalid params`) when calling `history_orders_get(ticket=...)` on a still-working order and when calling `history_deals_get(ticket=...)` on any unfilled (working or cancelled) order.
   - *Fix*: Updated `recover()` in `plugins/optional-api-v1/packages/mt5/backend/execution-v2.js` to check `orders_get` first and skip `history_orders_get(ticket)` while the order is active, skip `history_deals_get` when `filled_quantity === '0'` and state is not filled/partially filled, and fall back to `history_deals_get(position=...)` / `range` on `-2`. Added regression coverage in `plugins/optional-api-v1/tests/execution-adapter-v2.test.mjs` (6/6 pass).

After both fixes, `node scripts/plugin.mjs sync` and all repository gates (`plugin.mjs check`, `plugin-lock.mjs --check` for 12 core + 47 optional, `inventory.mjs --check`, `verify-analysis-retirements.mjs`, `verify-protocol-migration.mjs`, `verify-plugin-boundaries.mjs`) exited `0`.

---

## 2. Live FTMO-Demo Verification Results (`1515376009`, `trade_mode: 0`)

### Scene A: Direct Built-In Limit Rule (`rule: { kind: "limit_order" }`, 0 Backtest, 0 Bars)
- **IPS Rule Persisted**: Confirmed raw-JSON `sesame.account-risk/1` saved in `sesame/memory` (`trading/risk-rules`, `mem_3d7cfb46-49c9-4a69-b3f8-a81730d6f2d2`).
- **Switch OFF Gate**: `trade_plan(activate)` for `mode: "authorized"` rejected cleanly with `AUTO_TRADING_DISABLED`; `verification.backtested === false` surfaced honestly.
- **Shadow Mode**: Real FTMO-Demo native `order_check` passed (`native_check_retcode: 0`, `notional: 1094.86 USD`, `required_margin: 10.85 USD`, `0` broker orders placed).
- **Resting Live Limit + Switch-OFF Cancellation**:
  - Switch ON (`enabled: true, allow_live: false`) placed real working BUY LIMIT ticket **`594151564`** (`EURUSD` `0.01` lot @ `1.08479`, native SL `1.07479`, TP `1.10479`, `broker_order_version: sha256:af606ab50aea5dd245348b32bd8bdb2e4ec1ed3bf56ec11a37b4d7fa4e8fdd69`).
  - Flipped switch **OFF** -> `trade_plan(stop, cancel_open_orders: true)` cancelled real broker ticket **`594151564`** (`state: "cancelled"`).
- **Near-Touch Live Fill + Native SL/TP + Switch-OFF Manual Limit Exit**:
  - Near-touch BUY LIMIT filled on FTMO-Demo: ticket **`594151628`** (`0.01` lot @ `1.09477`), native protection confirmed on position ticket **`594151628`** (`mode: "native"`, `strategy: "position_ticket"`, `state: "confirmed"`, `SL: 1.09077`, `TP: 1.09877`).
  - Flipped switch **OFF** -> `trade_event(kind: "manual_exit")` submitted real `SELL LIMIT` exit (`order_ref: order-49fe68e9...`, `state: "working"`, `limit_price: 1.09479`) without re-enabling auto-trading; `trade_review` recorded `1` fill and `2` orders. Leftover demo position `594151628` was closed cleanly (`retcode: 10009`) prior to Scene B.

### Scene B: Barless Custom Python Strategy + `news-stream` + Kill-Switch + True Host Restart Recovery
- **News & Strategy Build**:
  - `sesame/news-stream#news_parse_feed` parsed `10` entries.
  - `sesame/strategy-development#strategy_development_plan` + `strategy_development_build` built barless Python strategy (`m5.live.news_limit`, `artifact_04b3074f-e778-422c-847f-7757f9a98c53`), validated with `max_entries: 3`, `0` backtest (`verification.backtested: false`), `0` bars.
- **Entry #1 & Kill-Switch**:
  - Live EURUSD quote warmed the strategy -> `trade_event(semantic_event #1)` placed real working BUY LIMIT ticket **`594156726`** (`broker_order_version: sha256:790b09fc91c8cc253d76f08dd6ca135edd9615390074220645dbc9d820c17adc`).
  - Flipped auto-trading switch **OFF** -> `trade_event(semantic_event #2)` blocked from opening a second entry (`working_orders_after_kill_switch: 1`).
- **True Host Restart & Switch-OFF Cancel**:
  - Closed `Runtime` and `Store` completely, rebooted on the same SQLite directory.
  - Recovered `auto_trading.enabled === false`, active plan `plan-a65ff234...`, and live broker ticket **`594156726`** (`state: "working"`).
  - Executed `trade_plan(stop, cancel_open_orders: true)` with switch still **OFF** -> ticket **`594156726`** transitioned to `state: "cancelled"`.
- **Final Account Cleanliness Proof**:
  - Direct MT5 Python IPC check confirmed `1515376009 FTMO-Demo (trade_mode=0): positions=0, orders=0`.

---

## 3. Windows Desktop Packaging, Upgrade & Workspace Plugin Sync

- **Built Artifacts**:
  - Core plugins bundle (12 packages): `e:\brief2great\sesame\mt5agent\release\final-trading-20261127\core-plugins`
  - Signed NSIS Installer: `e:\brief2great\sesame\mt5agent\release\final-trading-20261127\win32-x64\Sesame-0.3.2-win-x64.exe`
  - Unpacked verification (`scripts/verify-packaged-plugins.mjs`): Cold + restart **PASSED** (12 core + `sesame/active-trading`).
- **Desktop Upgrade (`D:\sesame`)**:
  - Installed silently to `D:\sesame`; verified `D:\sesame\resources\official-plugins\official-plugins.lock.json` SHA-256 (`50862B712B69F3021D361C8C717381D94EC814ED6DAEB74C377C3E7FC7BA9CA5`) matches the newly built core bundle byte-for-byte.
  - Upgraded the two pre-existing workspace overrides (`sesame/reports` `8.0.9 -> 8.0.10`, `sesame/research` `1.0.7 -> 1.0.8`) to match the bundled core versions.
- **Workspace Optional Plugins Sync (`C:\Users\Administrator\AppData\Roaming\Sesame\workspace`)**:
  - Synced and verified `runtime_status: "ready"` (0 errors) for all 14 updated optional plugins:
    `web-sources (3.1.2)`, `web-extract (3.0.3)`, `market-data-parser (3.0.3)`, `mt5 (2.3.2)`, `qmt (2.2.2)`, `binance (1.1.2)`, `backtrader (2.2.3)`, `news-stream (0.4.1)`, `financial-research (2.2.0)`, `investment-research (4.1.0)`, `abu-trade-metrics (2.1.1)`, `kurumi-replay (0.1.3-dev.3.10)`, `strategy-development (1.3.1)`, `active-trading (1.0.0)`.
  - Confirmed zero retired legacy plugins (`portfolio-execution`, `trading-decision`, `rss-collect`) installed.

---

## 4. Desktop MCP Configuration & Direct Stdio Self-Test (No Claude Quota Used)

- **Config Written**: `C:\Users\Administrator\AppData\Roaming\Claude\claude_desktop_config.json` (`mcpServers.sesamebot` → `D:/nodejs/node.exe --use-env-proxy D:/sesame/resources/app/scripts/sesamebot-mcp.mjs`, `MT5AGENT_DESKTOP_MCP_FILE=C:/Users/Administrator/AppData/Roaming/Sesame/desktop-mcp.json`).
- **Live App Endpoint**: Relaunched upgraded `D:\sesame\Sesame.exe` (`SessionId=1`), which freshly published `desktop-mcp.json` (`pid=50200`, `http://127.0.0.1:11055/api/v1/mcp`).
- **Direct Stdio JSON-RPC Self-Test**:
  - `initialize` → `serverInfo: { name: "sesame", version: "0.3.2" }`, `protocolVersion: "2025-03-26"` ✅
  - `tools/list` → `["sesamebot_cancel", "sesamebot_list", "sesamebot_result", "sesamebot_status", "sesamebot_submit"]` ✅
  - `tools/call(sesamebot_list)` → `ok: true` ✅
