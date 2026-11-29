# Sesame 插件精简收口与默认双轨编排架构方案

> 制定日期：2026-11-28  
> 适用仓库：`E:\brief2great\sesame\sesame`（插件生态）与 `E:\brief2great\sesame\mt5agent`（宿主提示与集成测试）  
> 目标结果：正式发布插件从 **59 个收束至 43 个**（核心 12 个 + 可选 31 个），`sesame/workspace` 常驻工具从 **13 个精简至 6 个**，并建立“笼统赚钱目标 + IPS”的默认双轨任务编排与主观/量化统一语义。

---

## 一、总体架构收口清单

| 领域 | 改动前 | 改动后 | 净变化 |
| --- | --- | --- | --- |
| 按需搜索、解析与特殊信息渠道 | 4 包：`web-sources`、`web-extract`、`financial-research`、`market-data-parser` | **1 包：`sesame/web-sources` (`4.0.0`)**（内置按需渠道注册表 + 纯 Node HTML/FX 提取 + SEC/FMP + 历史快照只读兼容） | **-3 包** |
| ABU 量化原子计算库 | 17 包、18 工具（17 份重复 `runtime.mjs`） | **4 个域包：`abu-market`、`abu-signals`、`abu-risk-eval`、`abu-ml`**（保留 18 个工具 ID 不变，共享 4 份 `runtime.mjs`） | **-13 包** |
| 核心文件与执行插件 | `sesame/workspace`：13 个常驻工具 | **`sesame/workspace` (`4.0.0`)：6 个常驻工具**（保留工作区 4 工具安全隔离 + 2 个主会话外部文件聚合工具） | **-7 个常驻工具** |
| 任务编排与统一交易语义 | 缺少“要赚钱 + IPS”默认任务安排与主观/量化连续谱语义 | 统一补齐 `orchestration`、`active-trading`、`strategy-development`、`ultra`、`mt5agent/modules/agent/host-prompt.js` | 行为收口 |

---

## 二、M1：`sesame/web-sources` 统一按需搜索、提取与特殊信息渠道中心

### 1. 与 `news-stream` / `data-access` 的严格边界
- **`sesame/news-stream`（不变）**：唯一有状态持续事件流与订阅中心（新闻、公告、宏观日历/FRED、CFTC、Reddit、RSS、SQLite 日志、修订链与多任务收件箱）。
- **`sesame/web-sources`（升级至 `4.0.0`）**：唯一**按需查询、全网搜索、单页抓取提取与特殊结构化信息渠道中心**（无后台订阅，按需查询一次并冻结为不可变 `DataRef`）。
- **`sesame/data-access` + 券商/行情适配器（不变）**：可交易/回测行情 K 线与盘口（`mt5`、`qmt`、`binance`、`akshare`、`ccxt`）。

### 2. `web-sources` 内部可扩展架构
在 `plugins/optional-api-v1/packages/web-sources/` 建立仿 `news-stream` 的按需渠道扩展结构：
- `source-options.yaml`：声明所有搜索源与特殊信息渠道的 ID、类型、费率、凭据环境变量名（兼容 `SESAME_FINANCIAL_SEC_USER_AGENT` / `SEC_USER_AGENT`、`SESAME_FINANCIAL_FMP_API_KEY` / `FMP_API_KEY`）与说明。
- `channels/registry.js`：统一注册表接口（`describe()`, `status()`, `query(args, context)`），内置：
  - `duckduckgo_lite`（免 Key 网页搜索）
  - `http`（通用公开 URL 抓取）
  - `sec`（SEC XBRL `companyfacts`，完整保留原 `financial-research/sources.js` 的 CIK 校验、`as_of` 历史安全限制、`filing_day_upper_bound`、归属链接与警告）
  - `fmp`（FMP `prices`、`fundamentals`（income/balance/cashflow）、`analyst`、`insiders`，完整保留原参数校验、时间口径与警告）
- `extract.js`：**纯 Node 零 Python 依赖**实现，移除 `process.execute` 权限依赖：
  - HTML 正文提取：严格保留原 `web-extract` 行为（`title`、`text`、`text_preview`、`text_length`、`links` 去重最多 50 个绝对 HTTP(S) 链接、`meta_description`、`word_count`、`link_count`；跳过 `script/style/nav/footer/noscript`、`hidden`/`ix:hidden`/行内 `display:none`/`visibility:hidden`）；
  - 可选汇率文档解析：`format: "fx_json"`（exchangerate-api）与 `format: "fx_xml"`（TCMB XML），保留原字段与限制说明；
  - 超过 24 KiB 自动冻结为 durable `result_ref`（含 `rows.json` 及 HTML 的 `text.txt`），保留完整 `source_ref` 和 `source_provenance`。
- `evidence-store.js`：
  - 冻结并持久化 `sources_query` 返回的特殊渠道数据集，同时**只读兼容历史 `financial-research` 已冻结数据集**（按 `dataset_id` 查找本包存储及旧 `../financial-research` 同级插件存储目录或宿主已有资源引用），确保历史报告与 `judgment-evolution` 100% 无损复读。

### 3. `web-sources` 公开工具与宿主贡献
- **Agent 工具（5 个）**：
  1. `sources_channels`（`effects: ["state.read"]`，无 `configurationRequirements`）：列出内置搜索源、特殊信息渠道、配置状态、凭据绑定及使用边界。
  2. `sources_search`：全网关键词检索（保持向后兼容入参 `query`, `site?`, `time_range?`, `limit?`，增加可选 `provider?`）。
  3. `sources_fetch`：抓取公开 URL 并冻结原文与行数据；新增可选布尔参数 `extract`（默认 `false`），为 `true` 且内容为 HTML 时同轮执行正文提取并返回 `extracted`（含 `title`, `text`/`text_preview`, `links`, `result_ref?`）。
  4. `sources_extract`：离线从冻结 `source_ref`、内联文本（`html_content`/`json_content`/`xml_content`/`content`）或包内样本提取正文/结构化字段，支持 `format?: "html" | "fx_json" | "fx_xml"`（默认 `"html"`）及 `codes?`（FX 币种筛选）。
  5. `sources_query`：支持 `action: "query"`（查 `sec` / `fmp` 等注册特殊信息渠道并冻结）与 `action: "read"`（按 `dataset_id` 分页只读复读当前及历史 `financial-research` 冻结证据）。
- **宿主数据源（2 个）**：
  - `http`（`sesame.rows/1` → `http_query`，保持兼容）
  - `evidence`（`sesame.rows/1` → `sources_evidence_query`，按 `dataset_id` 读取已冻结证据，不重新联网）
- **宿主配置字段（`contributions.configuration`）**：
  - `fmp_api_key`（binding: `{type: "environment", name: "SESAME_FINANCIAL_FMP_API_KEY"}`）
  - `sec_user_agent`（binding: `{type: "environment", name: "SESAME_FINANCIAL_SEC_USER_AGENT"}`）
- **旧包退场**：
  - 在 `plugins/optional-api-v1/bundle-profile.json` 的 `exclude` 新增 `"web-extract"`、`"market-data-parser"`、`"financial-research"`（保留旧源码目录以保持历史边界基线不破，与昨日 `portfolio-execution`/`trading-decision`/`rss-collect` 退役机制一致）。
  - 更新所有引用旧工具的文档、提示词与代码：`mt5agent/modules/agent/host-prompt.js`、`orchestration`、`ultra`（含 `src/planning.js`）、`investment-research`、`judgment-evolution`、`configuration`、`user-guide`、`plugin-manager`、`news-stream`、`inventory-policy.json`、`inventory-taxonomy.test.mjs`、`sync-boundary-helpers.mjs`。

---

## 三、M2：`sesame/workspace` 文件工具精简（13 → 6，严守隔离边界）

### 1. 安全不变量（不可破坏）
- `write` / `edit` / `bash` 继续**严格锁定在 `workspaceRoot` 内**，拒绝路径穿越与逃逸符号链接；子 Agent 仅获授 `read`/`write`/`edit` 时绝对无法写入宿主工作区外路径。
- 外部绝对路径变更与执行由 `host_files_manage` 承担，且将其列入 `main_tool_names`（默认仅主 Agent 持有），完整保留 `FileAccess` 的 `filePolicy`、`overwrite`、`expected_sha256`、普通文件/硬链接检查及非空目录删除保护。

### 2. 收口后的 6 个工具（版本 `4.0.0`）
1. **`read`**：合并原 `read` + `host_files_read`。支持相对工作区路径与绝对只读路径；默认文本按行分页（`offset`/`limit`）及图片 base64，新增可选 `mode: "bytes"`（配合 `byte_offset`、`byte_limit`、`encoding: "utf8"|"base64"` 返回 `content`/`chunk_sha256`/`bytes_returned`/`next_offset`/`read_only: true`）。
2. **`write`**：工作区相对路径原子写入（保持原语义）。
3. **`edit`**：工作区精确唯一替换，保留 BOM/换行与摘要校验（保持原语义）。
4. **`bash`**：工作区受管进程 Run；支持 `command` 字符串或无 shell 安全 `argv` 数组（二选一），`cwd` 严格限制在工作区内。
5. **`host_files_browse`**：合并原 `host_files_list`、`host_files_search`、`host_files_import`。通过 `action: "list" | "search" | "import"` 分发；`path` 支持绝对路径（过 `filePolicy`）及工作区相对路径便捷解析。
6. **`host_files_manage`**（加入 `main_tool_names`）：合并原 `host_files_write`、`host_files_mkdir`、`host_files_move`、`host_files_remove`、`host_files_run`。通过 `action: "write" | "mkdir" | "move" | "remove" | "run"` 分发，严格要求显式绝对路径并通过 `filePolicy` 与进程 Run 校验。

### 3. 联动更新
- 移除 9 个旧 `tools/host_files_*.yaml`，新增 `tools/host_files_browse.yaml`、`tools/host_files_manage.yaml`，更新 `tools/read.yaml`、`tools/bash.yaml`、`plugin.yaml`、`requirements.yaml`、`instructions.md`、`skills/prepare-environment/SKILL.md`；
- 更新 `mt5/skills/dependencies/SKILL.md`、`optional-api-v1/docs/method-packages.md` 以及 `sesame` / `mt5agent` 相关测试；
- 更新 `plugins/api-v1/tests/fixtures/plugin-boundaries-reviewed-changes.json` 显式审查记录。

---

## 四、M3：ABU 收束（17 → 4 域包）+ “要赚钱 + IPS”默认双轨编排

### 1. ABU 4 域包结构（保留全部 18 个工具 ID 不变）
全部位于 `plugins/optional-api-v1/packages/`，`license: "GPL-3.0-only"`，完整保留上游 `bbfamily/abu` 出处、`LICENSE`、`PROVENANCE.md`、各算法源码（字节等价逻辑）、合成示例与 `references/*-method.md`，每个域包仅含 1 份 `scripts/runtime.mjs`：

| 域包 ID | 目录 | 收编原包 | 工具 ID（完整保留） |
| --- | --- | --- | --- |
| `sesame/abu-market` | `abu-market` | `abu-indicators`、`abu-trend`、`abu-price-structure`、`abu-volatility`、`abu-similarity` | `abu_indicators_analyze`、`abu_trend_analyze`、`abu_price_structure_analyze`、`abu_volatility_analyze`、`abu_similarity_analyze` |
| `sesame/abu-signals` | `abu-signals` | `abu-stock-screening`、`abu-breakout`、`abu-moving-average`、`abu-trend-pullback`、`abu-seasonality` | `abu_stock_screening_analyze`、`abu_breakout_analyze`、`abu_moving_average_analyze`、`abu_trend_pullback_analyze`、`abu_seasonality_analyze` |
| `sesame/abu-risk-eval` | `abu-risk-eval` | `abu-position-sizing`、`abu-exit-rules`、`abu-trade-metrics`、`abu-parameter-search` | `abu_position_sizing_analyze`、`abu_exit_rules_analyze`、`abu_trade_metrics_analyze`、`abu_trade_results_audit`、`abu_parameter_search_analyze` |
| `sesame/abu-ml` | `abu-ml` | `abu-ml-features`、`abu-model-lab`、`abu-trade-judges` | `abu_ml_features_analyze`、`abu_model_lab_analyze`、`abu_trade_judges_analyze` |

- **旧 17 个 `abu-*` 目录处理**：加入 `plugins/optional-api-v1/bundle-profile.json` 的 `exclude`（保留原目录，确保 `analysis-plugin-retirements.test.mjs` 历史审计基线不破）；更新 `abu-plugins.json`、`sync-abu-runtime.mjs`、`ABU-BASELINES.md`、`inventory-policy.json`、`inventory-taxonomy.test.mjs`、`abu-packages.test.mjs`、`abu-capability-contracts.test.mjs`、`abu-host.test.mjs`、`protocol/evaluation/pilot.mjs`、`protocol/evaluation/evaluation.test.mjs`；
- 更新跨包引用：`memory/skills/personal-trading-memory/SKILL.md`、`price-action/skills/price-action/SKILL.md`、`wyckoff/skills/wyckoff/SKILL.md`、`quantskills-catalog`（`plugin.yaml`、`workflows.json`）。

### 2. “要赚钱 + IPS”默认双轨任务编排与主观/量化统一语义
同步写入 `orchestration`（`instructions.md`、`references/investment-mandate.md`、`references/workflow-plans.md`、`skills/coordinate-research/SKILL.md`）、`active-trading`（`instructions.md`、`SKILL.md`）、`strategy-development`（`instructions.md`）、`ultra`（`instructions.md`）以及 `mt5agent/modules/agent/host-prompt.js`：
1. **统一模型里的偏主观 ↔ 偏量化连续谱**：
   - **偏向主观（低预设）**：事先预设情形少，核心是在某些情况发生后**视情况做选择**（研发周期短、轻量检验即可在 IPS 红线内落地：`trade_plan(rule: limit_order)` 或粗条件触发 + `ctx.model.choose` / 主 Agent 临场择机，低 `max_entries`、明确止损与有效期）。
   - **偏向量化（高预设）**：事先把触发、入场、仓位、风控、退出与失效条件完整收口并经样本/样本外检验，**只要发生预设情形就能稳定重复盈利**（研发周期较长：`strategy-development` + `backtrader` → 固定可反复运行的 `strategy_ref`）。
2. **三级任务选择优先级**：
   - ① 本次明确要求优先；
   - ② 上下文、长期记忆（`trading/style`、`user/workflow`、`trading/strategy-knowledge`）、已有持仓/策略及 IPS 隐含硬约束次之；
   - ③ **默认双轨（仅表达“要赚钱” + 有 IPS 且无法推断具体任务时）**：同时启动**主观快线（前期主力，小额试单预算尽快落地首批合规限价交易并持续复盘）**与**量化长线（后台同步系统研发，通过验证后在委托书复审时接力承担主力额度，且主观有效模式反哺固化为量化规则）**。
3. **已有完整 IPS 时不阻塞无副作用研究**：拟定默认双轨委托书草案的同时，立即并行启动非下单类的机会扫描与量化数据/假设准备，仅在真实新增风险前核验自动交易开关、IPS 硬红线与单次计划边界。

---

## 五、M4：总验收门禁

1. `node scripts/plugin.mjs sync` 与 `node scripts/plugin.mjs check` 零报错（产出：`core: 12`, `optional: 31`, `inventory: 43`，全部 replay evaluation cases 通过）。
2. `node plugins/optional-api-v1/scripts/sync-abu-runtime.mjs --check` 与 `node plugins/optional-api-v1/scripts/sync-boundary-helpers.mjs --check` 通过。
3. `plugins/api-v1/tests/plugin-boundaries.test.mjs`、`analysis-plugin-retirements.test.mjs`、`inventory-taxonomy.test.mjs`、`core-v2-workspace.test.mjs`、`orchestration-guidance-examples.test.mjs` 全绿。
4. `plugins/optional-api-v1/tests/` 下 `web-search`、`web-sources-host`、`source-adapter-integration`、`source-parser-transport`、`abu-packages`、`abu-capability-contracts`、`abu-host`、`quantskills-routing`、`active-trading-*` 等测试全绿。
5. `mt5agent` 宿主关联测试全绿。
