# Sesame 按需来源收口 M1 验收记录

`sesame/web-sources 4.0.0` 接管按需检索、单页抓取、离线解析和结构化渠道取证。发行清单排除 `web-extract`、`market-data-parser`、`financial-research`，三个源码目录保留供历史审计。`news-stream` 继续管理事件流、订阅、修订和收件箱。本轮只为其证据使用权检查补充新生产者身份。

## 交付接口

| 接口 | 行为 |
| --- | --- |
| `sources_channels` | 无需凭据即可列出四个渠道、配置状态和环境变量名。 |
| `sources_search` | 保留关键词、站点、时段和条数参数，可用 `provider` 选择搜索渠道。 |
| `sources_fetch` | 冻结抓取的原始字节和行。`extract: true` 在同次调用中从该快照提取 HTML。 |
| `sources_extract` | 纯 Node 解析 HTML、exchangerate-api JSON 和 TCMB XML。三种输入为冻结来源、内联内容或包内文件。超过 24 KiB 发布 `rows.json`，HTML 同时发布 `text.txt`。 |
| `sources_query` | `query` 查询 SEC/FMP 并冻结原始及规范化数据。`read` 按原 `dataset_id` 分页复读新旧数据集。 |
| 宿主 `http`、`evidence` | 均为 `sesame.rows/1`。`http_query` 执行按需抓取，`sources_evidence_query` 只读已冻结数据。`lifecycle.dispose` 关闭本包 SQLite 连接。 |

SEC 保留 CIK 校验、历史身份约束、申报日上界、归属链接和警告。FMP 支持价格、财务三表、评级和内幕交易。宿主配置沿用 `SESAME_FINANCIAL_SEC_USER_AGENT` 和 `SESAME_FINANCIAL_FMP_API_KEY`，兼容 `SEC_USER_AGENT` 和 `FMP_API_KEY`。临时测试包通过新增一个渠道模块和一段 `source-options.yaml` 配置，完成发现、查询、冻结和分页复读。

## 发行、边界与宿主验证

| 检查 | 实测结果 |
| --- | --- |
| `node scripts/plugin.mjs check --fix` | 核心 12，可选 44，库存 56。56 个包、58 个 eval、242 条断言全部通过，待执行的沙箱调用 0。 |
| `node plugins/optional-api-v1/scripts/sync-boundary-helpers.mjs --check` | 11 个包内副本通过。 |
| `node plugins/api-v1/scripts/verify-plugin-boundaries.mjs --check` | 22 个包、44 项声明、256 个能力。相对开工前的审批记录，本次只更新 `sesame/web-sources` 的 11 项契约差异。 |
| `plugin-boundaries-baseline.json` | 开工和验收时文件 SHA-256 均为 `d81b8b0e33ae5c1cbac9e255131d6f139a094f01d146cf96dc90e6d19d29a04c`。 |
| JS 语法及 JSON | 插件仓库 41 个 JS 文件和 19 个 JSON 文件、宿主仓库 10 个 JS 文件通过检查。 |

Node 测试使用 `SESAME_HOST_ROOT` 和 `SESAME_PLUGIN_SDK_LOADER`。宿主通过 `node scripts/assemble-test-plugins.mjs --source ../sesame` 从本轮工作树组装测试包。此步骤将本机旧测试目录中的 3.1.2 替换为 4.0.0。

### 逐文件测试结果

32 个 Node 测试文件共 202/202 通过，跳过 0 项。其中插件仓库 183/183，宿主 19/19。另有两个 Playwright 场景通过。

| 仓库和目录 | 测试文件 | 通过 / 总数 |
| --- | --- | --- |
| `sesame/plugins/api-v1/tests/` | `analysis-plugin-retirements.test.mjs` | 3/3 |
|  | `catalog-engine-compat.test.mjs` | 6/6 |
|  | `configuration-integrations.test.js` | 2/2 |
|  | `inventory-taxonomy.test.mjs` | 10/10 |
|  | `mcp-package-paths.test.mjs` | 1/1 |
|  | `orchestration-guidance-examples.test.mjs` | 6/6 |
|  | `plugin-boundaries.test.mjs` | 10/10 |
|  | `plugin-r2-host.test.mjs` | 1/1 |
|  | `profiles.test.mjs` | 5/5 |
| `sesame/plugins/optional-api-v1/tests/` | `boundary-helper-sync.test.mjs` | 3/3 |
|  | `boundary-helpers.test.mjs` | 11/11 |
|  | `investment-research.test.mjs` | 39/39 |
|  | `judgment-legacy-evidence.test.mjs` | 3/3 |
|  | `news-adapter-consolidation.test.mjs` | 6/6 |
|  | `news-feed.test.mjs` | 5/5 |
|  | `news-stream-host.test.mjs` | 1/1 |
|  | `news-stream-registration.test.mjs` | 1/1 |
|  | `news-subscriptions.test.mjs` | 2/2 |
|  | `source-adapter-integration.test.mjs` | 1/1 |
|  | `source-parser-transport.test.mjs` | 8/8 |
|  | `trading-decision-memory.test.mjs` | 19/19 |
|  | `web-search.test.mjs` | 6/6 |
|  | `web-sources-channels-contracts.test.mjs` | 7/7 |
|  | `web-sources-channels-host.test.mjs` | 1/1 |
|  | `web-sources-channels.test.mjs` | 16/16 |
|  | `web-sources-extract.test.mjs` | 6/6 |
|  | `web-sources-host.test.mjs` | 1/1 |
| `sesame/plugins/optional-api-v1/packages/judgment-evolution/tests/` | `ports.test.js` | 3/3 |
| `mt5agent/tests/` | `builtin-research-plugins.test.js` | 5/5 |
|  | `host-prompt.test.js` | 3/3 |
|  | `host-v2-plugin-acceptance.test.js` | 4/4 |
|  | `plugin-v1-authored.test.js` | 7/7 |
| `mt5agent/tests/` | `integration-settings-ui.cjs` | 1/1 场景 |
| `mt5agent/tests/` | `startup-plugin-notice-ui.cjs` | 1/1 场景 |

宿主验证覆盖了从安装旧插件并写入 SQLite、卸载旧插件、安装新插件直至重启后的分页复读。核对项包含原始 `DataRef`、生产者 ID、来源时间、数值精度和数据库字节。抓取测试用本地 HTTP 服务计数，同次抓取和提取只发出一次请求。长中文正文从持久化结果读回后逐字核对。

## 验证边界

- SEC/FMP 使用固定响应和本地测试服务。真实供应商授权、实时可用性和远端发布状态未实测。
- 合并包沿用原结构化查询所需的宿主版本范围 `>=0.3.0-dev.1 <0.4.0`。
- 额外运行的 `analysis-plugin-architecture.test.js` 为 31/34。使用开工前经过 SHA-256 核对的输入隔离复现了相同三项失败。其中两项来自 `factor-evaluator` 历史分类及缺失目录，一项来自 `strategy-authoring` 历史 manifest 摘要。三个归档解析与研究包的 M1 退场不涉及这三项历史审批。

## 两仓改动文件

以下清单以开工前两仓工作树的 SHA-256 为参照，按目录列出本次新增、修改或删除的文件。已有工作区改动单独保留。三个旧渠道测试在新包名下迁移并扩充。

### sesame

本次涉及 98 个文件，新增 30 个、修改 64 个、删除 4 个。

| 相对目录 | 新增 | 修改 | 删除 |
| --- | --- | --- | --- |
| `docs/` | — | `analysis-plugin-responsibilities.md`、`plugin-capabilities-by-responsibility.md`、`plugin-functional-architecture.md`、`plugin-responsibilities.md` | — |
| `docs/verification/` | `2026-11-28-web-sources-m1.md` | — | — |
| `plugins/api-v1/` | — | `inventory-policy.json`、`inventory.json`、`official-plugins.lock.json` | — |
| `plugins/api-v1/packages/configuration/` | — | `README.md`、`instructions.md`、`surface.lock.json` | — |
| `plugins/api-v1/packages/configuration/skills/configure-application/` | — | `SKILL.md` | — |
| `plugins/api-v1/packages/orchestration/` | — | `instructions.md`、`surface.lock.json` | — |
| `plugins/api-v1/packages/orchestration/references/` | — | `agent-runs.md` | — |
| `plugins/api-v1/packages/plugin-manager/` | — | `README.md`、`surface.lock.json` | — |
| `plugins/api-v1/packages/plugin-manager/references/` | — | `authoring.md` | — |
| `plugins/api-v1/packages/ultra/` | — | `instructions.md`、`surface.lock.json` | — |
| `plugins/api-v1/packages/ultra/src/` | — | `planning.js` | — |
| `plugins/api-v1/packages/user-guide/` | — | `surface.lock.json` | — |
| `plugins/api-v1/packages/user-guide/references/` | — | `chat-and-commands.md` | — |
| `plugins/api-v1/tests/` | — | `analysis-plugin-architecture.test.js`、`catalog-engine-compat.test.mjs`、`configuration-integrations.test.js`、`inventory-taxonomy.test.mjs`、`mcp-package-paths.test.mjs`、`orchestration-guidance-examples.test.mjs`、`plugin-r2-host.test.mjs`、`profiles.test.mjs` | — |
| `plugins/api-v1/tests/fixtures/` | — | `plugin-boundaries-reviewed-changes.json` | — |
| `plugins/optional-api-v1/` | — | `README.md`、`bundle-profile.json`、`official-plugins.lock.json` | — |
| `plugins/optional-api-v1/packages/investment-research/` | — | `README.md`、`instructions.md`、`surface.lock.json` | — |
| `plugins/optional-api-v1/packages/investment-research/src/` | — | `composition.js` | — |
| `plugins/optional-api-v1/packages/judgment-evolution/` | — | `dataset-snapshot.js`、`instructions.md`、`surface.lock.json` | — |
| `plugins/optional-api-v1/packages/judgment-evolution/skills/judgment-review/` | — | `SKILL.md` | — |
| `plugins/optional-api-v1/packages/news-stream/src/` | — | `feed.js` | — |
| `plugins/optional-api-v1/packages/trading-decision/` | — | `dataset-snapshot.js` | — |
| `plugins/optional-api-v1/packages/web-sources/` | `configuration.js`、`evidence-store.js`、`extract-fx.js`、`extract-html.js`、`extract.js`、`html-entities.json`、`records.js`、`sample.html`、`sample_fx.json`、`sample_fx.xml`、`samples.json`、`source-options.yaml`、`transport.js` | `INTERFACES.md`、`SEARCH.md`、`fetch.js`、`index.js`、`instructions.md`、`package.json`、`plugin.yaml`、`requirements.yaml`、`surface.lock.json` | — |
| `plugins/optional-api-v1/packages/web-sources/channels/` | `common.js`、`duckduckgo_lite.js`、`fmp.js`、`http.js`、`registry.js`、`sec.js` | — | — |
| `plugins/optional-api-v1/packages/web-sources/evals/cases/` | `offline-calls.json`、`offline.yaml` | `discovery.yaml` | — |
| `plugins/optional-api-v1/packages/web-sources/tools/` | `sources_channels.yaml`、`sources_extract.yaml`、`sources_query.yaml` | `sources_fetch.yaml`、`sources_search.yaml` | — |
| `plugins/optional-api-v1/scripts/` | — | `sync-boundary-helpers.mjs` | — |
| `plugins/optional-api-v1/scripts/shared/` | — | `dataset-snapshot.js` | `parser.js` |
| `plugins/optional-api-v1/tests/` | `judgment-legacy-evidence.test.mjs`、`web-sources-channels-contracts.test.mjs`、`web-sources-channels-host.test.mjs`、`web-sources-channels.test.mjs`、`web-sources-extract.test.mjs` | `boundary-helper-sync.test.mjs`、`investment-research.test.mjs`、`news-feed.test.mjs`、`source-parser-transport.test.mjs`、`trading-decision-memory.test.mjs`、`web-sources-host.test.mjs` | `financial-research-host.test.mjs`、`financial-research-source-contracts.test.mjs`、`financial-research.test.mjs` |

### mt5agent

本次涉及 10 个文件，新增 0 个、修改 10 个、删除 0 个。

| 相对目录 | 新增 | 修改 | 删除 |
| --- | --- | --- | --- |
| `modules/agent/` | — | `host-prompt.js` | — |
| `scripts/` | — | `audit-real-research.mjs`、`verify-real-research.mjs` | — |
| `tests/` | — | `builtin-research-plugins.test.js`、`host-prompt.test.js`、`host-v2-plugin-acceptance.test.js`、`integration-settings-ui.cjs`、`plugin-fixture.js`、`plugin-v1-authored.test.js`、`startup-plugin-notice-ui.cjs` | — |
