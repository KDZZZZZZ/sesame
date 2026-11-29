# Optional plugins / Plugin API 2

The current development profile contains **31 optional packages** including the separately added `sesame/plugin-optimizer`.
`sesame/ultra` (1.0.5, Sesame >=0.3.0-dev.1 <0.4.0) ships in the default bundle
with the built-in `/ultra` command. Ultra coordinates persistent
parallel goals through existing workflows and domain plugins; it does not replace
their research methods or execution backends. See its [controls and lifecycle](../api-v1/packages/ultra/README.md).
The published catalog described below is a separate release snapshot.

**Installable entries are identified by the published catalog.** The
optional packages declare their own compatible host ranges in `engines.sesame`.
Current source packages use Plugin API 2; use each exact manifest for its host range. The earlier published release described here selected 45 optional plugins and excluded Kurumi. Source, published archives and the install catalog may select different
versions; use the manifest for the version being installed. Their reviewed
archive identities remain fixed; application installers are listed on the
[release page](https://github.com/KDZZZZZZ/sesame/releases/latest). They do not
enter the current twelve-package core lock or the
historical 0.1.4 catalog. Installation/inspection does not silently download a
terminal or a large Python environment.

The optional source set contains independently selected backends and methods, Research and Strategy workflows, reusable factor/historical evaluators, trading decisions, judgment evolution, and separate search/source tools. Strategy Development can consume existing factor evidence. Each method is its own installable package; selecting ICT does not
load Price Action, Elliott Wave, Wyckoff or Dow Theory.
The development sources additionally contain [four ABU domain packages with 18 computation tools](ABU-BASELINES.md)
with native analysis tools, reproducible CLIs and a domain Skill linking each method. Every
implementation is explicitly an editable baseline, not a standard answer. These
GPL-3.0-only packages reuse existing data/report/execution capabilities; they add no
Python framework or automatic market downloads. Investment research selects explicitly declared sources and methods; trading decisions consume its fixed research artifacts. Execution and factor
evaluation are separate selected capabilities. Source membership does not imply catalog publication.
`bundle-profile.json` and the lock enforce this set. The three source moves into
core are described in the [package review](../api-v1/REORGANIZATION.md).
MT5 and judgment start with private plugin storage; neither asks the host for
legacy collection/directory grants. MT5 imports existing native connection
settings only through an explicit action. Frozen historical ArtifactRefs remain
host-readable without granting access to old mutable application collections.

| Exact name | Actual role | Prerequisites and tested scope |
| --- | --- | --- |
| `sesame/akshare` | Research search/history and polled quote/daily-bar subscriptions | Reuses compatible Python; explicit private setup. Real Tencent observations/history, host SSE and downstream vn.py backtest passed. Quotes have unknown freshness and at least 60-second polling; no exchange tick or trading claim. Other endpoints failed explicitly. |
| `sesame/vnpy` | Actual CTA backtesting of authored Python against fixed DataRefs | Reuses native VeighNa 4.5.0 / CTA 1.4.1. Real macOS engine, simulated matching, errors, warmup and frozen artifacts verified. Not a broker bridge or SVL equivalence claim. |
| `sesame/qmt` | MiniQMT daily market/account adapter and explicit stock order/cancel tools | Requires existing broker-authorized Windows MiniQMT and compatible Python/XtQuant. Contract/host fixtures are separate from native Windows broker acceptance, which has not occurred. Readiness never grants trading authorization. |
| `sesame/mt5` | Native terminal, account, compiler, Tester and target workflows | Existing compatible terminal and explicit connection/configuration. No terminal distribution is embedded. |
| `sesame/investment-research` | Research: four-stage scope, evidence, analysis and report workflow with independent stage permissions | Explicit model, evidence, source and method capabilities; host Runs/checkpoints. No trading authorization or execution binding. |
| `sesame/trading-decision` | Portfolio decision and authorized scheduled/event-driven execution plan | Fixed research references, current account, personal risk rules and explicit execution binding. No embedded analyst team. |
| `sesame/portfolio-execution` | Independent target-portfolio execution and native order receipt recovery | Explicit MT5 >=2.1.0 or QMT >=1.4.0 account binding in this implementation. Same-account writes serialize; other accounts and research can proceed. No model-supplied execution authority. |
| `sesame/judgment-evolution` | Private prediction/outcome ledger | Local SQLite; no default legacy-data import. |
| `sesame/web-sources` | On-demand search, fetch, HTML/FX extraction, SEC/FMP queries and frozen evidence reads | HTML and FX parsing run offline in Node. Remote queries use the selected channel and its declared credentials. |
| `sesame/news-stream` | Persistent events, subscriptions, revisions and inboxes | RSS/Atom, news, filings and macro channels use the journal and their declared access settings. |
| `sesame/quantskills-catalog` | Curated skill reference index | Existing Python 3; guidance, not an execution engine. |
| `sesame/ccxt` | Public spot market data from an explicit Kraken, Coinbase or OKX source | Reuses or explicitly prepares native CCXT 4.5.85. Polls one second after each completed request, subject to network latency and exchange rate limits; no private accounts or trading tools. |
| `sesame/backtrader` | Real Cerebro with an authored native Strategy and fixed DataRef | Reuses or explicitly prepares Backtrader 1.9.78.123. Explicit feed timeframe/compression; stocklike cash simulation, no broker connection or SVL equivalence. Optional wrapper and engine are GPL-3.0-or-later. |
| `sesame/ict`, `sesame/price-action`, `sesame/elliott-wave`, `sesame/wyckoff`, `sesame/dow-theory` | Five independently selected technical methods | Each retains its own sources, evidence rules and counterexamples. Only ICT/Price Action include bounded observation helpers; no performance claim. |
| `sesame/behavioral-finance`, `sesame/institutional-analysis`, `sesame/narrative-analysis` | Three independently selected social and interpretive methods | Dated primary evidence, competing explanations and explicit limits; no automatic inference of motives or causation. |
| `sesame/strategy-development` | Context-filled mandate, testable design hypotheses, breakout opportunity studies, modular SVL, native parameter sweeps and controlled revisions | Uses fixed development data for design studies and an authored Backtrader strategy for execution tests. [Source](packages/strategy-development/README.md). |
| `sesame/auto-factor-mining` | Standalone factor definition library, Qlib computation, conditional search and independent factor evaluation | Optional for strategy development. A strategy can bind an existing evaluation directly. [Source](packages/auto-factor-mining/README.md). |
| `sesame/factor-evaluator` | Independent AST calculation, task-selected diagnostics, multiple-trial analysis, conditional selection and reproducibility artifacts | Frozen data and explicit test choices. Agent thresholds are advisory; user-required constraints are binding. Other implementations can follow the [tool protocol](packages/factor-evaluator/PROTOCOL.md). |
| `sesame/historical-evidence` | Historical scenario matching and calibration; typed historical replay stays exploratory | Fixed timestamped features, matured outcomes and code/data evidence. Actual and virtual clocks stay distinct; historical replay yields no current calibrated probability. No network or broker dependency. |
| `sesame/abu-market`, `sesame/abu-signals`, `sesame/abu-risk-eval`, `sesame/abu-ml` | Market structure and indicators, signal baselines, sizing and trade evaluation, and machine learning | Each tool runs on supplied inputs. Trade performance and order/fill audit have distinct inputs and tools in `abu-risk-eval`. |

## Install through a compatible API 2 host

The plugin manager reads `https://dl.sesame.bot/plugins/api-v1/catalog.json`,
with schemaVersion 2 and apiVersion 2. The earlier published snapshot selected nine default and 45 optional plugins; this does not describe current source membership. Each entry fixes source, files, package tree and publication review.
Repository-local API 1 catalogs are retired historical records. Check the
application release page for installers; old API 1 hosts must upgrade first.

For a released entry, give the Agent an exact name, inspect its metadata and
`catalog_digest`, then call `plugin_install_catalog`. It downloads only fixed source
files, verifies every byte/tree, calls formal `plugin_test`, installs the tested digest,
checks activation and refreshes the current session. Updates explicitly supply the
current `expected_digest`; identical version/bytes return already-installed. Native
tests are manifest/schema/JavaScript checks, not behavioral or environment approval.

The directory requires Plugin API 2 and checks each package's declared engines range. A previously installed different version requires an explicit update with its expected digest; catalog installation does not silently replace it or enable a disabled plugin. Publishing a newer catalog does not change the plugins inside an already published application installer.

Dependencies, configuration and platform adapters live in each plugin. Check existing installations and saved configuration, reuse them where compatible, prepare only missing dependencies for the requested task, then verify actual calls. Native code uses the current system user's permissions with task process cleanup; it is not an OS sandbox. Trading permissions are not inferred from a successful import or read-only query.

## Reproduce and review

Use Node 24 and set `SESAME_PLUGIN_SDK_LOADER` to the matching public SDK loader, then `npm test`. `npm run test:python` runs controlled Python adapter checks; set `SESAME_VNPY_PYTHON` to an actual compatible environment to also run real engine tests. QMT has a separate explicit Windows native opt-in test; it never runs automatically against a brokerage account. The code and fixtures copy no private application implementation.

`npm run lock` / `npm run check` use the shared data-only API 2 package validator. The separate optional archive uses the same deterministic lock/files structure as the core archive, but is never automatically assembled into the eleven-package core set. Each package retains its declared license and dependency/source notices; Backtrader is GPL-3.0-or-later, the ABU baseline family is GPL-3.0-only, and the other current wrappers are MIT. This does not relicense third-party runtimes or the private application. See [ecosystem organization](ECOSYSTEM.md) and each package's provenance for the reviewed scope.

## Historical release evidence

The following records describe earlier three-package bundles, not the current
optional set. See package VALIDATION files and the package
review for current source-specific results and limitations.

The earlier Python checks comprised six real vn.py engine tests and seven QMT
controlled fixtures. Actual application checks covered catalog/current-session
loading and frozen results. AKShare 1.0.1 added real Tencent quote/history,
HTTP/SSE and downstream CTA evidence. No human security approval is fabricated.

The optional bundle 2 source suite passed 25 JavaScript checks with one explicit
Windows native QMT gate (26 total). All three packages in that bundle also passed actual
host static-test/install/activation and environment/result calls; the vn.py case
ran the real engine and reopened frozen successful and failed results. Bundle 1's
three exact names were independently installed from the live public catalog and
immediately called in the same Pi session. Publication evidence is recorded in the
[official bundle validation](../api-v1/VALIDATION.md).

AKShare 1.0.2 corrects the Tencent history venue for Beijing's 920-series codes
and adds request-level coverage for Shanghai, Shenzhen, and both Beijing code
ranges (11 AKShare checks). The actual `bj920002` probe returned no usable
upstream daily payload; the adapter surfaces that error and does not fabricate
history or switch providers. QMT 1.0.0 and vn.py 1.0.0 are unchanged. New release
publication requires the [pre-merge semantic review gate](../api-v1/PUBLISHING.md),
with exact-head identity and actual reviewer/timestamp evidence.

The optional bundle 4 updates only vn.py to 1.0.1. Explicit preparation retains
its private environment, audited wheel partials and pip cache across bounded
requests. Range/body boundaries and full archive hashes are verified, partial
growth survives failed reads, and three unchanged failures stop automatic retry
advice. Seven JavaScript and eight Python targeted checks passed. Actual official
network tests observed retained ranges and complete small engine wheels, plus
private-environment progress and reuse of the existing real CTA engine; this did
not repeat a complete 300+MB Qt installation or Windows/Linux native setup. See
[the preparation evidence](packages/vnpy/PREPARATION-VALIDATION.md) for its limits.
