# M4 locks, retirement and working-tree verification

All eight command-line gates passed. The named Sesame module suites, the core-host smoke test and all 23 Python test modules recorded **1,216 passed, 14 skipped, 0 failed and 0 cancelled**. The host recorded **242 passed, 2 skipped, 0 failed and 0 cancelled** across the four batches below. The broader Kurumi diagnostic still has 131 failures on its existing runtime and fixtures.

The runs used Node 24.18.0 and Python 3.12.3 in `E:\brief2great\sesame\sesame` and `E:\brief2great\sesame\mt5agent`. The evidence archive contains the commands, file selections, complete TAP and Python output, generated archive receipts, protected-file hashes and working-tree status. [Download the verification evidence](2026-11-27-m4-locks-and-cleanup-evidence.zip)

## Retirement and lock rebuild

The optional discovery profile continues to exclude `portfolio-execution`, `rss-collect`, `trading-decision`. The immutable boundary snapshot contains 10 portfolio-execution capabilities and 16 trading-decision capabilities. Its package-removal rule accepts capability-free knowledge packages. The historical protocol check also requires all three source directories, including rss-collect. Their compatibility tests can still run against local fixtures. QMT’s README still points to a passing broker-guard test.

The MT5 write error now names `trade_plan` and `trade_event`. MT5 and QMT direct account-context reads to `trade_account`. Binance’s five native execution tools direct Spot execution through the private v2 service. Retained integration tests exercise the legacy controller against historical declarations and check the current brokers’ v2 restrictions.

Both current optional distributions built from source contain **active-trading 1.0.0, news-stream 0.4.1, financial-research 2.2.0**. The three retired identities are absent from the two Sesame locks, inventory, tar archives and assembled host development bundles. The host’s release fixtures pin independent historical bytes. All 277 core files across 11 packages and all 918 optional files across 45 packages matched their pinned Git commits, package versions and digests. Its historical optional fixture names the retired packages at `e601157a`.

The active-trading contract generator ran with `--write` and exited silently. `node scripts/plugin.mjs sync` then reported `{"packages":59,"changed":14}`. A second sync updated the optional archive lock after correcting the parser sample receipts. The final sync reported `{"packages":59,"changed":0}`. Three core and nine optional surfaces changed. The active-trading surface contains the current README hash. Strategy-authoring, backtrader, financial-research and news-stream already matched. All 62 retained source surfaces matched the protocol generator byte for byte. The inventory policy’s financial-research description now matches its narrowed catalog. Parser sample receipts record the installed market-data-parser version 3.0.3. Requirements are parsed during validation, discovery cases run in the evaluator, and the official locks hash their exact bytes.

The host synced 11 canonical protocol files, with two content changes, then assembled the working-tree packages using `node scripts/assemble-test-plugins.mjs --source ../sesame`. Package IDs, versions and tree digests matched all 12 core and 47 optional entries. The assembled bundle now honors profile exclusions during discovery. OpenAPI source parity covered 49 host methods.

## Required commands

Each command below ran in the Sesame root and exited 0 with empty stderr.

| Command | Standard output |
| --- | --- |
| `node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js plugins/optional-api-v1/packages/active-trading/scripts/build-contracts.mjs` | Empty |
| `node plugins/api-v1/scripts/plugin-lock.mjs --check --source plugins/api-v1` | `Validated 12 API 2 packages; lock sha256:5772460125490aaa9f0c3d11c317cf4e8808c4ee0b8078e4aed00a2bd3fb2c50` |
| `node plugins/api-v1/scripts/plugin-lock.mjs --check --source plugins/optional-api-v1` | `Validated 47 API 2 packages; lock sha256:a943a1f66d42046e6ede68bfa80b4c78312ce31b10b7ce92e3e4365468455391` |
| `node plugins/api-v1/scripts/inventory.mjs --check` | `Validated descriptive inventory: 12 core + 47 optional; no install authority` |
| `node plugins/protocol/evaluation/verify-cases.mjs` | `{"packages":59,"cases":60,"assertions":236,"sandboxCallsDeferred":0}` |
| `node plugins/api-v1/scripts/verify-analysis-retirements.mjs` | `{"retired":["sesame/abu-backtest-lab"]}` |
| `node plugins/api-v1/scripts/verify-protocol-migration.mjs` | `{"baseline":"e652bed561a83deb7649ba1be8fb165bbfec686c","migrated":{"packages":59,"publicTools":293,"hostOnly":127},"retained":{"packages":62,"publicTools":316,"hostOnly":168},"distributed":{"packages":59,"publicTools":293,"hostOnly":162}}` |
| `node plugins/api-v1/scripts/verify-plugin-boundaries.mjs` | `{"packages":22,"declarations":44,"capabilities":256}` |

The migration check reconstructs the November 22 YAML contracts from the frozen Git baseline, pins the original candidate digest and checks later deltas against the real working tree. Boundary review retained 156 exact entries, revised 39, added 68 and dropped six obsolete approvals. The historical boundary baseline, configuration extensions and retirement fixture kept their original bytes. The analysis-retirement command now executes the verifier when invoked directly.

## Test results

The first seven Sesame rows are disjoint. The supplementary rows include targeted reruns and overlap the main counts. The host batches are disjoint. The evidence archive records the exact file arguments for each batch.

| Repository and suite | Passed | Skipped | Failed / cancelled |
| --- | ---: | ---: | ---: |
| Sesame · Active trading | 27 | 1 | 0 / 0 |
| Sesame · Core MT5, strategy-authoring, compiler and platform checks | 370 | 10 | 0 / 0 |
| Sesame · MT5, QMT, Binance, execution-v2 and retained broker guards | 320 | 1 | 0 / 0 |
| Sesame · Backtrader and strategy development | 91 | 1 | 0 / 0 |
| Sesame · News-stream, strategy news and financial research | 165 | 1 | 0 / 0 |
| Sesame · Installed core-host smoke | 1 | 0 | 0 / 0 |
| Sesame · All Python tests across 23 files | 242 | 0 | 0 / 0 |
| Sesame supplementary · Memory, orchestration and guide | 95 | 0 | 0 / 0 |
| Sesame supplementary · Locks, profiles, boundary and eval regression tests | 67 | 2 | 0 / 0 |
| Sesame supplementary · Protocol migration drift regression | 1 | 0 | 0 / 0 |
| Sesame supplementary · Fixture repairs and parser transport | 18 | 0 | 0 / 0 |
| Sesame supplementary · Research, web, ABU, methods and Kurumi recorder integration | 83 | 0 | 0 / 0 |
| Sesame supplementary · Archived portfolio and decision contract fixtures | 179 | 0 | 0 / 0 |
| Sesame supplementary · Remaining archived portfolio and decision integrations | 118 | 0 | 0 / 0 |
| Host · Eight named host suites | 64 | 2 | 0 / 0 |
| Host · All ten host-v2 suites and plugin packaging | 96 | 0 | 0 / 0 |
| Host · Authored plugin, research, ownership and workflow fixtures | 18 | 0 | 0 / 0 |
| Host · Bundle, updates, packaging, memory and plugin contracts | 64 | 0 | 0 / 0 |

The 14 Sesame skips in the main matrix cover native workstations or platform-specific tools, a configured model, and opt-in network tests. The host skips cover a POSIX-only file check and a separately published catalog. Real Qlib and vn.py tests used their package-pinned environments. The installed core smoke passed with its original 90-second limit and explicit report leads and highlights.

## Supplemental Kurumi diagnostic

The extended optional batch first recorded 252 passed, 132 failed and 18 skipped. The missing report fixture fields were corrected and the 16-file supporting group then passed 83/83. The other 131 failures belong to Kurumi, including its enclosing host test. Among them, 98 reported a missing `host.context.storageRoot`. Others involve a removed fixture export, an indicator lookback above the allowed limit, a Windows import path or unavailable native inputs. Three files reproduced 12 failures independently. All 98 audited runtime and test files matched HEAD. The package documents its fixture and native-input requirements. [Kurumi validation notes](../../plugins/optional-api-v1/packages/kurumi-replay/VALIDATION.md)

## Files changed during M4

The list compares file bytes at the start and end of M4, including initially untracked files. The evidence archive also lists the full Git working-tree status for both repositories, including changes inherited from earlier milestones. The source search found no import or caller of `program-interfaces.js` or its export `testProgramOrder` in either repository. Neither the file nor its package appears in the frozen boundary path list. The 36 existing protected Sesame files and the host prompt retained their starting SHA-256 hashes. Binance had no `TRADING.md` in either snapshot.

### Sesame

| Directory | Files |
| --- | --- |
| `docs/verification` | `2026-11-27-m4-locks-and-cleanup-evidence.zip` (added), `2026-11-27-m4-locks-and-cleanup.md` (added) |
| `plugins/api-v1` | `inventory-policy.json`, `inventory.json`, `official-plugins.lock.json` |
| `plugins/api-v1/packages` | `memory/surface.lock.json`, `orchestration/surface.lock.json`, `user-guide/surface.lock.json` |
| `plugins/api-v1/scripts` | `verify-analysis-retirements.mjs`, `verify-protocol-migration.mjs` |
| `plugins/api-v1/tests` | `core-host.test.mjs`, `inventory-taxonomy.test.mjs`, `memory-task-release-host.test.mjs`, `orchestration-guidance-examples.test.mjs`, `profiles.test.mjs`, `protocol-migration.test.mjs` (added) |
| `plugins/api-v1/tests/fixtures` | `plugin-boundaries-reviewed-changes.json`, `protocol-migration-reviewed-changes.json` (added) |
| `plugins/optional-api-v1` | `official-plugins.lock.json` |
| `plugins/optional-api-v1/packages` | `abu-trade-metrics/surface.lock.json`, `active-trading/surface.lock.json`, `binance/surface.lock.json`, `investment-research/surface.lock.json`, `kurumi-replay/surface.lock.json`, `mt5/surface.lock.json`, `qmt/surface.lock.json`, `strategy-development/surface.lock.json`, `web-sources/surface.lock.json` |
| `plugins/optional-api-v1/packages/binance` | `tools/binance_execution_command.yaml`, `tools/binance_execution_identity.yaml`, `tools/binance_execution_prepare.yaml`, `tools/binance_execution_recover.yaml`, `tools/binance_execution_snapshot.yaml` |
| `plugins/optional-api-v1/packages/market-data-parser` | `samples.json` |
| `plugins/optional-api-v1/packages/mt5` | `backend/plugin-runtime.js`, `plugin.yaml`, `tools/mt5_execution_snapshot.yaml`, `tools/mt5_trading_prepare.yaml` |
| `plugins/optional-api-v1/packages/qmt` | `plugin.yaml`, `tools/qmt_execution_snapshot.yaml` |
| `plugins/optional-api-v1/packages/rss-collect` | `samples.json` |
| `plugins/optional-api-v1/packages/strategy-development` | `program-interfaces.js` (deleted) |
| `plugins/optional-api-v1/packages/web-extract` | `samples.json` |
| `plugins/optional-api-v1/tests` | `method-host.test.mjs`, `portfolio-adapter-contract.test.mjs`, `portfolio-adapter-fixture.mjs`, `qmt-configuration-host.test.mjs`, `trading-decision-agent-host.test.mjs`, `trading-decision-backends.test.mjs`, `trading-decision-host.test.mjs`, `trading-decision-memory.test.mjs`, `trading-decision-snapshot-host.test.mjs`, `trading-decision.test.mjs` |

### mt5agent

| Directory | Files |
| --- | --- |
| `docs/plugin-api-v2` | `interfaces.md` |
| `modules/plugins/package-protocol` | `package.mjs`, `source.lock.json` |
| `modules/plugins/package-protocol/workflow` | `todos.mjs` |
| `scripts` | `assemble-official-plugins.mjs` |
| `tests` | `builtin-research-plugins.test.js`, `capability-ownership.test.js`, `host-v2-plugin-acceptance.test.js`, `official-plugins.test.js`, `openapi-source-parity.test.js`, `optional-official-plugins.test.js`, `plugin-fixture.js`, `plugin-v1-authored.test.js`, `ultra-desktop-bundle.test.js`, `workflow-capability-schema.test.js` |
