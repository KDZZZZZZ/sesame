# 计划一：`news-stream` 统一消息适配器中心与旧消息插件收编计划

> 制定日期：2026-11-27  
> 基准源码：`sesame/news-stream`（当前工作区 `0.3.0`）、`sesame/rss-collect`（`3.0.3`）、`sesame/financial-research`（`2.1.2`）、`sesame/web-sources`、`sesame/web-extract`  
> 关联文档：[2026-11-27 新轨统一交易运行时替换计划](2026-11-27-active-trading-replacement-and-lifecycle-plan.md) · [2026-11-26 架构与接口基线](2026-11-26-active-trading-architecture-and-agent-interfaces.md)

---

## 一、目标与核心原则

把 `sesame/news-stream` 打造成 Sesame 生态里**唯一的消息与事件流适配器中心**，彻底解决消息渠道分散在不同插件、无法复用同一套存储与时间线的问题：

1. **渠道只在一个地方扩展**：所有新消息渠道（免费源、官方 API、付费实时源、社区/交易所公告、自定义 RSS）全部按统一适配器规范装进 `news-stream`，不再为某个来源单建新插件。
2. **所有消费者共用同一份事实**：投研（`investment-research`）、回测（`strategy-development`）、单次模型判断（`strategy-authoring`）和实盘交易运行时（`active-trading`）全部只对接 `news-stream`，共用同一份带可见时间（`availableAt`）、修订链和权限标记的本地事件日志。
3. **收编旧消息插件、清理重叠职责**：
   - `rss-collect` 直接并入 `news-stream` 并退役；
   - `financial-research` 中的消息/公告/宏观/社区渠道收编为 `news-stream` 连接器，旧数据保留只读兼容后逐步退场；
   - `web-sources` / `web-extract` 保持“按需全网搜索与单页正文提取”的独立职责，不与持续频道流混淆。

### 收口后的极简结构

```mermaid
flowchart LR
    subgraph Sources["所有消息渠道 (统一写成连接器)"]
        S1["央行/监管与交易所公告\nFed / SEC / 巨潮 / 上交所 / OKX / Binance"]
        S2["财经快讯与聚合 RSS\n金十 / 见闻 / 东财 / 自定义 RSS"]
        S3["宏观与情绪来源\nFRED / BLS / CFTC / Finnhub / Reddit"]
    end

    subgraph Hub["news-stream (唯一消息适配器中心)"]
        REG["统一连接器注册表 + source-options.yaml"]
        CORE["统一采集 / 去重 / 修订链 / 权限控制 / SQLite 日志"]
        INBOX["统一分发层: 冻结时间窗 + 多消费者独立收件箱"]
    end

    subgraph Consumers["下游消费者 (全部只认一个入口)"]
        C1["投资研究 (investment-research)"]
        C2["策略研发与回测 (strategy-development)"]
        C3["单次模型判断 (strategy-authoring)"]
        C4["新轨实盘交易 (active-trading)"]
    end

    S1 --> REG
    S2 --> REG
    S3 --> REG
    REG --> CORE --> INBOX
    INBOX --> C1
    INBOX --> C2
    INBOX --> C3
    INBOX --> C4
```

---

## 二、现状盘点（基于 2026-11-27 本地工作区）

当前 `news-stream` 已演进至 **`0.3.0`**，底层已经具备良好的适配器中心雏形，不需要推倒重写：

- **已有底座**：
  - 统一连接器注册表 `src/connectors/registry.js`（约束 `describe / poll / openStream / backfillPage`、字段级权限 `collect / readStored / freeze / useInModel`、凭据禁止进入 selector）；
  - 声明式配置清单 `source-options.yaml`（统一描述环境变量、费用、认证 profile 与接入状态）；
  - 外部模块加载口 `SESAME_NEWS_CONNECTOR_MODULES`；
  - 已内置 **20+ 个连接器**：`rss`（16 个官方/财经预设）、`jin10-public`、`wscn-public`、`eastmoney-public`、`okx-announcements`、`bybit-announcements`、`binance-announcements`（WebSocket 推送）、`sec-edgar`、`sec-market-index`、`cftc-cot`、`bls-series`、`domestic-filings`（巨潮/上交所）、`yahoo-finance`、`gdelt-doc`、`blockbeats-pro`、`telegram-posts`、`finnhub-news`、`fred-releases`、`cryptopanic`。
- **当前主要缺口**：
  1. **旧插件尚未收编**：`rss-collect` 和 `financial-research` 仍独立存在，`investment-research`、`web-sources`、`judgment-evolution` 仍在引用旧工具，同一类数据（如 SEC、CFTC、FRED、RSS）存在两套入口与两套格式。
  2. **缺少通用按需解析与用户自定义 RSS**：`news-stream` 的 `rss` 目前只允许固定预设枚举，尚未覆盖 `rss-collect` 对任意合法 RSS/Atom XML 的解析需求。
  3. **缺少合规删除/撤回传播机制**：`news-stream` 当前是纯追加不可变日志，无法满足 Reddit 等平台的删除同步要求（这也是 `source-options.yaml` 中 `reddit-posts` 仍卡在 `check_entitlement` 的原因）。
  4. **缺少“多任务独立收件箱”与任务级确认消费**：当前消费者（如 `strategy-development/online-news.js`）要自己维护 `cursor.newsTriggers` 和去重逻辑，缺少“双任务独立收件、同任务重合订阅自动去重、按优先级调度、确认消费后推进游标”的统一能力。
  5. **超预算处理与回放覆盖仍需收严**：当模型输入预算装不下完整新闻窗时，不能静默丢弃大记录，必须明确触发阻断或缩小窗口重评。

---

## 三、旧消息插件的逐项收编边界

| 现有插件 | 内部能力 / 来源 | 去向与处理方式 | 对既有调用方的影响与过渡 |
| --- | --- | --- | --- |
| **`sesame/rss-collect`** (`3.0.3`) | `parse_feed`（调 Python 解析任意 RSS/Atom XML） | **完整并入 `news-stream` 后下线**。复用 `news-stream/src/connectors/rss-xml.js`（纯 Node、零 Python 依赖），在 `news-stream` 增加自定义 RSS 频道和受控 XML 解析入口。 | 更新 `investment-research`、`web-sources`、`user-guide`、`plugin-manager` 的提示词与调用；保留一个版本过渡别名或同步切齐后移除 `rss-collect`。 |
| **`sesame/financial-research`** (`2.1.2`) | **SEC filings**（公司申报） | **已重合 → 统一归 `news-stream`**（现有 `sec-edgar` / `sec-market-index` 补齐 CIK 映射查询与历史分页上限提示）。 | `investment-research` 改为优先查 `news_query` / `sesame.news/1`。 |
| **`sesame/financial-research`** | **CFTC COT**（持仓报告） | **已重合 → 统一归 `news-stream`**（现有 `cftc-cot` 免费+Token 版已覆盖 `72hh-3qpy`）。 | 同上，彻底消除两份 CFTC 实现。 |
| **`sesame/financial-research`** | **FRED**（宏观序列 + 历史 vintage） | **收编进 `news-stream`**。现有 `fred-releases` 负责发布日期，补建 `fred-observations` 连接器支持指定 `series_id` 观测值与 `realtime_start/end` 历史 vintage。 | 投研与宏观策略共用 FRED 发布日历与数值序列。 |
| **`sesame/financial-research`** | **Reddit**（社区讨论） | **收编进 `news-stream`**。补齐日志合规删除墓碑（tombstone）后，将 `reddit-posts` 从 `check_entitlement` 升级为 `adapter`。 | 不再通过 `financial_research_query` 单独抓 Reddit。 |
| **`sesame/financial-research`** | **SEC companyfacts / FMP 财报三表、评级、内部人、历史日价** | **分流清晰，不混作新闻**：FMP 股票新闻收编为 `news-stream` 的 `fmp-stock-news` 连接器；纯**公司基本面/财报快照**明确归类为“基本面数据查询”（可作为 `news-stream` 外独立的精简基本面数据能力，或按需保留在精简后的 `financial-fundamentals` 定位，**彻底剥离新闻/公告/宏观事件/社区职责**）。 | 历史已冻结的 `financial-research` artifact 通过只读兼容层继续供旧报告和 `judgment-evolution` 读取，不破坏旧记录。 |
| **`sesame/web-sources` & `web-extract`** | 关键词搜全网、抓指定 URL、抽取 HTML 正文 | **保留为独立“按需网页搜证”插件**，不并入频道流。抽出共享的 HTML 正文提取契约，供 `news-stream` 需要原文补全的连接器按需复用。 | 职责彻底正交：持续频道找 `news-stream`，临时搜网页找 `web-sources`。 |

---

## 四、分阶段实施计划

### 阶段 1：硬化 `news-stream` 适配器扩展底座（1 处开发、全员复用）

**目标**：让新增任意渠道只需写 1 个连接器文件 + 1 段配置声明，无需改动采集器、存储或下游消费者代码。

1. **固化标准连接器开发契约（Connector SDK Contract）**：
   - 在 `plugins/optional-api-v1/packages/news-stream/src/connectors/registry.js` 与 `references/connector-authoring.md` 中正式定义 4 类标准能力声明：
     - `poll`（轮询列表/游标分页）
     - `push`（WebSocket / SSE 长连接推送，支持重连缺口标记 `stream.gap`）
     - `backfillPage`（按时间窗有界历史补拉）
     - `onDemandFetch`（可选，按显式查询参数如 `cik` / `seriesId` 触发一次拉取并入库，统一替代旧的“一次一查”工具）
   - 统一接入校验脚本：新增 `scripts/verify-connector.mjs`，自动检验连接器的 `describe()` Schema、凭据隔离（禁止泄漏到 selector/URL/日志）、限流配置、时间基准与权限矩阵。
2. **新增合规删除与撤回传播（Tombstone）机制**：
   - 新增 SQLite 迁移 `migrations/002_tombstones_and_subscriptions.sql`：
     - 支持事件级 `changeKind: "retracted"` 与内容擦除墓碑（保留事件 ID、撤回时间与审计摘要，清除受版权/平台条款限制的正文与原始字节，满足 Reddit 等来源合规要求）；
     - 查询已撤回事件时返回结构化墓碑，已冻结历史窗口标注修订/撤回提示。
3. **统一凭据配置入口**：
   - 确保 `source-options.yaml` 中的所有配置项自动映射到 Sesame 宿主统一配置界面（`configuration` 字段），并与 `financial-research` 原有环境变量名（`FRED_API_KEY`、`SEC_USER_AGENT`、`FMP_API_KEY`、`REDDIT_ACCESS_TOKEN`、`REDDIT_USER_AGENT`）100% 兼容，用户无需重复填写密钥。

---

### 阶段 2：补齐缺失连接器并收编 `rss-collect` 与 `financial-research`

**目标**：所有消息/公告/宏观/社区来源全部可在 `news-stream` 内完成发现、采集与查询。

1. **覆盖并替代 `rss-collect`**：
   - 扩展 `src/connectors/rss.js`：除内置预设外，新增受控的 `rss.custom_url` selector（校验 HTTPS、禁止内网/凭据 URL、保留源站域名与权限默认 `useInModel: unknown`）；
   - 如确需对 `web-sources` 已抓回的固定 XML artifact 做一次性解析，在 `news-stream` 提供纯 Node 辅助模式（复用 `rss-xml.js`，移除对 Python 子进程的依赖）；
   - 更新 `investment-research`、`web-sources`、`user-guide`、`plugin-manager` 中的文档与工具引用，将 `rss-collect` 标记废弃并按发布节奏下线。
2. **收编 `financial-research` 的事件/消息/宏观/社区来源**：
   - 在 `news-stream/src/connectors/` 新增/补齐：
     - `fred-observations.js`：按 `seriesId` 采集宏观观测值与历史 `realtime` vintage，与 `fred-releases` 联动；
     - `fmp-stock-news.js`：将 `source-options.yaml` 中已登记的 `fmp-stock-news` 升级为可执行 `adapter`；
     - `reddit-posts.js`：基于阶段 1 的 tombstone 机制正式启用 `reddit-posts` 连接器；
     - 增强 `sec-edgar.js`：补齐 ticker→CIK 辅助查询警告与更多申报元数据字段，确保覆盖原 `financial-research` 的 `filings` 场景。
   - **明确 `financial-research` 退役/瘦身方案**：
     - 若业务仍需“按标的查 FMP 财务三表 / SEC XBRL companyfacts”，将其收缩为纯只读结构化基本面查询工具（剥离新闻、宏观日历、CFTC、Reddit），或迁移进 `data-access` 侧；
     - 保留对历史 `financial-research` 已发布数据的只读回放能力，避免旧投研报告和 `judgment-evolution` 复盘失效。

---

### 阶段 3：消费者统一收件箱、去重、优先级与超预算硬边界

**目标**：让多个下游消费者（投研、多条策略计划、主 Agent 订阅任务）可以干净、低延迟、无重复地消费 `news-stream`。

1. **新增消费者订阅与收件箱机制（`src/subscriptions.js`）**：
   - 支持**多任务独立收件**：每个任务/计划以独立 `consumerId + subscriptionId` 订阅，各自保存消费游标，互不干扰；
   - **同任务重合订阅自动去重**：同一任务订阅多个频道或重叠筛选条件时，按 `(sourceId, eventId, revision)` 合并去重，只投递一次并附命中的全部频道标签；
   - **优先级与合并调度**：按事件类型/频道优先级（如：交易所/央行官方公告 > 宏观数据发布 > 快讯 > 普通媒体）和 `coalesceMs` 排程，保证高优突发事件不被低优媒体刷屏阻塞；
   - **确认消费（Ack）与断线恢复**：消费者保存处理结果后显式确认游标，进程崩溃重启后从未确认位置补发，并清晰区分“已处理 / 已过期 / 待补拉 / 采集缺口”。
2. **补齐自然语言友好发现与频道推荐**：
   - 增强 `news_channels` 返回频道的语义标签（市场、语言、资产类别、实测延迟、是否允许送模型 `useInModel`），让主 Agent 能根据用户的自然语言需求（如“盯住今晚美联储和黄金相关快讯”）直接匹配频道并自动建采集器，无需手工背 selector。
3. **收严模型输入预算与防截断规则**：
   - 在 `news_query(action="freeze")` 与 `strategy-authoring/lib/program-choices.js` 中对齐规则：
     - 预算充足时交付完整冻结窗；
     - 超出 `modelInputBudget` 时先做可追溯去重与结构化精简（每条保留事件 ID/来源/修订）；
     - 仍装不下时**绝不静默跳过大记录**，而是返回明确的 `MODEL_INPUT_BUDGET` 及完整统计（`observedEligibleCount`、`materializedCount`、`omittedRefs`），由上游按策略规则阻断本次交易判断或缩小时间窗重新评估。
4. **切齐所有下游消费者**：
   - `investment-research`：将研究取材技能与引用切到 `news_channels / news_collect / news_query`；
   - `strategy-development` / `active-trading`：从手写轮询游标切换到 `news-stream` 统一订阅收件箱 + `ack`；
   - `strategy-authoring`：继续通过 `news_query` 核验 `useInModel` 字段级权限，禁止绕过权限将受限正文送入模型。

---

## 五、改动清单与验收标准

### 主要涉及文件

- `plugins/optional-api-v1/packages/news-stream/`：
  - `migrations/002_tombstones_and_subscriptions.sql`（墓碑删除 + 消费者收件箱表）
  - `src/subscriptions.js`（多任务独立收件、去重、优先级、ack 游标）
  - `src/connectors/rss.js`（补自定义 URL 与受控解析）、`fred-observations.js`、`fmp-stock-news.js`、`reddit-posts.js`、`sec-edgar.js`
  - `scripts/verify-connector.mjs`、`references/connector-authoring.md`、`source-options.yaml`、`plugin.yaml`、`surface.lock.json`
- 下游联动改造：
  - `plugins/optional-api-v1/packages/investment-research/`（切换消息取材入口）
  - `plugins/api-v1/packages/strategy-authoring/lib/program-choices.js`（超预算不静默跳大记录）
  - `plugins/optional-api-v1/packages/rss-collect/`（标记废弃 → 下线）
  - `plugins/optional-api-v1/packages/financial-research/`（剥离已收编渠道，保留历史只读/纯基本面边界）

### 验收清单（必须逐项过关）

- [x] **扩展性验收**：新增一个测试连接器仅需 1 个文件 + 1 条配置，运行 `verify-connector.mjs` 通过，无需修改存储、调度或消费者代码即可被 `news_query` 与策略订阅消费。
- [x] **旧插件收编验收**：
  - `rss-collect` 原有 RSS/Atom 解析用例全部由 `news-stream` 纯 Node 实现等价通过；
  - SEC 申报、CFTC COT、FRED 发布与观测值、FMP 股票新闻、Reddit（含撤回/删除墓碑传播）均可通过 `news-stream` 统一采集与冻结查询；
  - 历史 `financial-research` 冻结引用仍可只读打开，不破坏旧报告。
- [x] **多消费者与去重验收**：同时创建 2 份订阅任务，验证各自独立收件互不干扰；同任务绑定 2 个重合频道收到同一事件修订时只投递 1 次；重启宿主后从最后 `ack` 位置恢复，能准确报告已处理、已过期和采集缺口区间。
- [x] **权限与超预算验收**：受限正文不会被送入模型；超预算大记录触发明确阻断或缩窗重评，不静默丢弃；空窗口（全程连通无新闻）与缺口窗口（曾断线）明确区分。
- [x] **协议与锁校验**：`node plugins/api-v1/scripts/inventory.mjs --check`、`verify-cases.mjs` 及 `news-stream` 全套测试全部通过。

## 实施验收（2026 年 11 月 27 日）

`news-stream` 0.4.1 提供 25 个可执行连接器，统一配置在 `source-options.yaml`。旧 `rss-collect` 已退役。升级后的个人工作区经正式接口抽读了 22 份金融数据集，9 份投研历史产物也均能复读。[历史复读回执](../../../outputs/active-trading-20261127-research-history.json)任务收件箱持久化订阅、确认、过期和采集断档，模型预算阻断会列出未能纳入的修订。[交付文档](../../../outputs/Sesame消息与主动交易交付验收-20261127.md) · [连接器配置](../../plugins/optional-api-v1/packages/news-stream/source-options.yaml)

`news_query(action=backtest)` 返回语义 `dataRef` 和原冻结 `windowRef`。原生 Python Backtrader 回放已验证本地可见时间、同毫秒修订顺序、失去原标签后的更正与撤回。若早期时点缺少当时的连续采集证据，回测会报告覆盖未确认。[回放用例](../../plugins/optional-api-v1/tests/news-store-window.test.mjs) · [收件箱用例](../../plugins/optional-api-v1/tests/news-subscriptions.test.mjs)

常规消息套件共 113 项，112 项通过，另 1 项外网用例主动开启后在第二次完整验收通过。两次各尝试 29 个免注册频道，分别得到 785 条、756 条，分组复核后共有 19 个不同频道至少返回一次。其余 10 个本轮没有取得可查条目。14 个未配置的选装连接器均在预检停下。59 包、60 场景与 236 项断言的协议及清单检查通过。[第二轮联网回执](../../../outputs/news-stream-0.4.1-联网验收-20261127-复核.json) · [逐项补测](../../../outputs/news-stream-0.4.1-分组复测-20261127.json)
