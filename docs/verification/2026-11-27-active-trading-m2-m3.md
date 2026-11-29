# M2 and M3 trading implementation and verification

The nine dedicated integration cases passed in the working tree. They exercise the real host grants, broker execution wrapper, Backtrader Python step and local broker transports. The working tree’s wider module suites still encounter package-install failures from existing prompt hashes. A disposable copy with six regenerated prompt locks ran all 989 eligible module cases successfully.

## Final test results

Each results column gives passed / failed / skipped. The isolated copy used the same implementation and host and resolved the six package surface hashes listed below. Test counts can increase after a package installs because Node then discovers the tests in that suite.

| Suite | Working tree | Isolated copy |
| --- | ---: | ---: |
| Active trading | 27 / 0 / 1 | 27 / 0 / 1 |
| MT5 and strategy-authoring core tests | 323 / 28 / 9 | 351 / 0 / 9 |
| MT5, QMT, Binance and private execution adapter | 165 / 23 / 1 | 275 / 0 / 1 |
| Backtrader, strategy development and the installed end-to-end workflow | 85 / 6 / 1 | 91 / 0 / 1 |
| News streams and strategy news | 140 / 0 / 1 | 140 / 0 / 1 |
| Python across Backtrader, MT5 and QMT | 105 / 0 / 0 | 105 / 0 / 0 |
| **Module suite total** | **845 / 57 / 13** | **989 / 0 / 13** |

The sibling host’s execution, grants and capability service suites passed **31 / 31**. The dedicated **9 / 9** suite is included in the active-trading row. The 13 skipped cases require optional network access, model configuration or native broker workstations. Broker writes in these tests went to local simulated transports.

The supplementary compiler, macOS, core-host, backend-setup and execution-workflow batch ran 15 cases in each tree, with 13 passes, one failure and one platform skip. The general core-host smoke test stops at the existing memory lock in the working tree. In the isolated tree it reaches the separate report fixture whose input is missing the required `lead` field. The earlier broad discovery also exercised the legacy portfolio adapter v1 tests and a report UI test. The five legacy v1 expectations fail against v2 and the report UI test times out. The command ledger includes those diagnostic results.

## End-to-end evidence

| Guarantee | Observed behavior |
| --- | --- |
| Switch and direct rules | An explicit limit rule ran without a Python file, bars or a backtest. Disabled demo activation and disallowed live activation returned their respective switch errors and recovery guidance. Shadow ran its preflight with the switch off. |
| Order lifecycle | A partial fill created native protection. A quantity-reducing amendment used the current native version string with entry capacity exhausted and the switch off. The test invoked the private amendment engine through the real execution wrapper. The six-tool surface handled the explicit manual limit exit, final cancellation and review. One entry was charged. |
| Recovery and ownership | After a venue accepted a submit and its acknowledgement was lost, `trade_status(reconcile:true)` recovered the ticket. Pausing the plan and switching trading off still allowed its original order to be cancelled. The other plan retained its own order. A separate host regression requires both the original host consumption and broker ticket. |
| Strategy callbacks and orders | The real Python step ran timer and semantic callbacks without bars, preserving limit price, protective prices, TIF, position ID and reduce-only intent. Python, controller and execution wrapper rejected market orders before a venue write. |
| Quotes | The declared execution service delivered fresh two-sided quotes to a barless strategy. Stale pushes were discarded and bounded polling resumed after disconnection. |
| Spot protection | The real Binance adapter operated against a local exchange transport. The test covered a fee in the base asset, an observed balance shortfall, locked funds and other holdings. The software exit submitted precisely the plan-attributed 0.00099 BTC at a tick-rounded, slippage-bounded price. |
| News | A frozen news window exceeding the compact evidence budget failed with `MODEL_INPUT_BUDGET`, including observed/materialized counts and omitted revision references. |
| Reviews and expiry | Separate review checks cover cutoff-visible verification and attribution, missing baseline evidence, and actual versus baseline orders with fills. The plan tests also cover immutable rule updates, resume policy and natural expiry revocation. |

## Host repairs

The host initially provided no plugin-to-plugin subscription entry point. The new capability path uses the host’s existing subscription machinery, checks the declared host-consumed service and plugin revision, and supports cancellation. A second failure occurred when pause revoked a plan before stop could cancel an existing working order. The grants port now checks the consuming host authorization, exact broker binding, original operation, native ticket and plan scope. The execution wrapper persists confirmed native ticket recovery with versioned journal writes, so a lost submit acknowledgement also supports owner-specific cancellation.

## Package locks

The active-trading generator passed in verification mode. SHA-256 matched the 21 pre-work hashes for the specified contracts, prompts, six tool schemas, active-trading lock and global inventory. The source checkout retained its package locks and M4 files.

The existing active-trading README still describes seven public tools and authorization requests. The verified manifest and implementation expose the architect’s six tools.

The six differing generated locks in the disposable copy were MT5, QMT, Binance and strategy-development (instruction preambles), memory (instruction preamble and personal trading memory skill body), and orchestration (two instruction headings and the investment mandate reference). The authorized active-trading generator only rebuilds its own package. In the working-tree matrix, 56 cases report package surface mismatches directly. Binance MCP’s remaining failure reports empty discovery after the rejected install. Those 57 module failures all clear in the isolated check.

## Exact file inventory

Paths below are relative to the named repository. “Created” and “modified” describe this pass against the supplied working tree, which already contained uncommitted and untracked work.

**Created in sesame**

- `plugins/optional-api-v1/tests/active-trading-single-track.test.mjs`
- `docs/verification/2026-11-27-active-trading-m2-m3.md`

**Modified in sesame**

- `plugins/api-v1/packages/strategy-authoring/lib/program-choices.js`
- `plugins/api-v1/tests/mt5-account-import.test.js`
- `plugins/api-v1/tests/mt5-host.js`
- `plugins/api-v1/tests/mt5-run-references.test.js`
- `plugins/api-v1/tests/strategy-pipeline-host.test.mjs`
- `plugins/optional-api-v1/packages/active-trading/index.js`
- `plugins/optional-api-v1/packages/active-trading/lib/bindings.js`
- `plugins/optional-api-v1/packages/active-trading/lib/order-service.js`
- `plugins/optional-api-v1/packages/active-trading/lib/plan-driver.js`
- `plugins/optional-api-v1/packages/active-trading/lib/plan-inputs.js`
- `plugins/optional-api-v1/packages/active-trading/lib/plan-review.js`
- `plugins/optional-api-v1/packages/active-trading/lib/plan-runtime.js`
- `plugins/optional-api-v1/packages/active-trading/lib/protection.js`
- `plugins/optional-api-v1/packages/active-trading/lib/reconcile.js`
- `plugins/optional-api-v1/packages/active-trading/lib/review.js`
- `plugins/optional-api-v1/packages/active-trading/lib/service.js`
- `plugins/optional-api-v1/packages/active-trading/lib/sizing-risk.js`
- `plugins/optional-api-v1/packages/backtrader/program-inputs.js`
- `plugins/optional-api-v1/packages/backtrader/program-step.js`
- `plugins/optional-api-v1/packages/backtrader/program_step.py`
- `plugins/optional-api-v1/packages/backtrader/strategy_adapter.py`
- `plugins/optional-api-v1/packages/backtrader/strategy_context.py`
- `plugins/optional-api-v1/packages/backtrader/tests/program-step-host.test.mjs`
- `plugins/optional-api-v1/packages/backtrader/tests/program_step_test.py`
- `plugins/optional-api-v1/packages/backtrader/tests/strategy_program_test.py`
- `plugins/optional-api-v1/packages/binance/plugin.yaml`
- `plugins/optional-api-v1/packages/binance/src/execution-v2.js`
- `plugins/optional-api-v1/packages/mt5/backend/execution-adapter.js`
- `plugins/optional-api-v1/packages/mt5/backend/execution-v2.js`
- `plugins/optional-api-v1/packages/mt5/backend/execution_guard.py`
- `plugins/optional-api-v1/packages/mt5/plugin.yaml`
- `plugins/optional-api-v1/packages/qmt/execution-v2.js`
- `plugins/optional-api-v1/packages/qmt/execution_guard.py`
- `plugins/optional-api-v1/packages/qmt/plugin.yaml`
- `plugins/optional-api-v1/packages/strategy-development/program.js`
- `plugins/optional-api-v1/packages/strategy-development/tests/program-native.test.mjs`
- `plugins/optional-api-v1/tests/active-trading-account.test.mjs`
- `plugins/optional-api-v1/tests/active-trading-host.test.mjs`
- `plugins/optional-api-v1/tests/active-trading-mcp-fixture.mjs`
- `plugins/optional-api-v1/tests/active-trading-plan-runtime.test.mjs`
- `plugins/optional-api-v1/tests/binance-mcp.test.mjs`
- `plugins/optional-api-v1/tests/execution-adapter-v2.test.mjs`
- `plugins/optional-api-v1/tests/execution_guard_test.py`
- `plugins/optional-api-v1/tests/native-operation-receipts.test.mjs`
- `plugins/optional-api-v1/tests/source-adapter-integration.test.mjs`
- `plugins/optional-api-v1/tests/strategy-news-window.test.mjs`
- `plugins/optional-api-v1/tests/strategy-program-mt5.test.mjs`
- `plugins/protocol/execution-adapter-v2.mjs`

**Modified in mt5agent**

- `modules/plugins/execution-v2.js`
- `modules/plugins/host-v2/context.js`
- `modules/plugins/host-v2/trading-grants.js`
- `tests/capability-service.test.js`
- `tests/execution-v2.test.js`

## Test commands and counts

The working repository was `E:/brief2great/sesame/sesame`, the host was `E:/brief2great/sesame/mt5agent`, and the disposable repository was `C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/checkout/sesame`. The literal paths in the commands identify the log and file-list outputs of this run. The host tests used its own working directory. Node was v24.18.0, the Python runtime was 3.12.3 and native Backtrader was 1.9.78.123.

Broad suite commands used this environment unless shown otherwise.

```powershell
$env:SESAME_HOST_ROOT='E:/brief2great/sesame/mt5agent'
$env:SESAME_PLUGIN_SDK_LOADER='file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js'
$env:SESAME_QUANT_PYTHON='D:/Anaconda/python.exe'
$env:PYTHON='D:/Anaconda/python.exe'
$env:PYTHONUTF8='1'
$env:PYTHONDONTWRITEBYTECODE='1'
```

### Broad, diagnostic and final runs

Each entry preserves the PowerShell selection and invocation. Full discovery normalized Windows path separators and included the package-local suite directories. Initial and final runs are listed independently. Replays and focused regressions in this ledger overlap the final matrix.

<details>
<summary>core · working tree</summary>

315 passed, 36 failed, 1 cancelled, 9 skipped.

```powershell
$files = rg --files plugins/api-v1/tests | Where-Object { $_ -match '(?:\\(?:mt5-|windows-mt5|strategy-|decision-bridge|core-v2-strategy|quant-functions|svl-comments-render)).*\.test\.(?:js|mjs)$' } | Sort-Object
$files | Set-Content -Encoding utf8 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/core.files'
node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-concurrency=3 --test-reporter=tap $files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/core.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>news · working tree</summary>

140 passed, 0 failed, 0 cancelled, 1 skipped.

```powershell
$files = rg --files plugins/optional-api-v1/tests | Where-Object { $_ -match '\\(?:news-|strategy-news-|strategy-online-model-queue).*\.test\.mjs$' } | Sort-Object
$files | Set-Content -Encoding utf8 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/news.files'
node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-concurrency=3 --test-reporter=tap $files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/news.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>brokers · working tree</summary>

81 passed, 21 failed, 0 cancelled, 1 skipped.

```powershell
$files = rg --files plugins/optional-api-v1/tests plugins/optional-api-v1/packages/mt5/tests | Where-Object { $_ -match '(?:packages\\mt5\\tests\\|\\(?:mt5-|qmt(?:-|(?=\.test))|binance-|broker-unified-entry|execution-adapter-v2|native-operation-receipts|portfolio-adapter-contract)).*\.test\.(?:js|mjs)$' } | Sort-Object
$files | Set-Content -Encoding utf8 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/brokers.files'
node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-concurrency=2 --test-reporter=tap $files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/brokers.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>programs · working tree</summary>

6 passed, 3 failed, 0 cancelled, 1 skipped.

```powershell
$files = rg --files plugins/optional-api-v1/tests plugins/optional-api-v1/packages/backtrader/tests plugins/optional-api-v1/packages/strategy-development/tests | Where-Object { $_ -match '(?:packages\\(?:backtrader|strategy-development)\\tests\\|\\(?:backtrader-|ccxt-backtrader-|strategy-development-|strategy-program-mt5)).*\.test\.(?:js|mjs)$' } | Sort-Object
$files | Set-Content -Encoding utf8 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/programs.files'
node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-concurrency=2 --test-reporter=tap $files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/programs.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>active · working tree</summary>

27 passed, 0 failed, 0 cancelled, 1 skipped.

```powershell
$files = rg --files plugins/optional-api-v1/tests | Where-Object { $_ -match '\\active-trading-.*\.test\.mjs$' } | Sort-Object
$files | Set-Content -Encoding utf8 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/active.files'
node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-concurrency=2 --test-reporter=tap $files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/active.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>python · working tree</summary>

96 passed across 12 scripts. 1 script collection failures.

```powershell
$files = rg --files plugins | Where-Object { $_ -match '(?:packages\\(?:backtrader|mt5)\\tests\\|\\tests\\(?:mt5[_-]|qmt[_-]|execution_guard)).*(?:\.test|_test)\.py$' } | Sort-Object
$files | Set-Content -Encoding utf8 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/python.files'
$failed=0
foreach($file in $files){ "FILE $file" >> 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/python.log'; & $env:PYTHON -B -I $file >> 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/python.log' 2>&1; if($LASTEXITCODE -ne 0){ $failed++ } }
exit $failed
```

</details>

<details>
<summary>staged-brokers · isolated copy</summary>

153 passed, 7 failed, 0 cancelled, 1 skipped.

```powershell
$files = rg --files plugins/optional-api-v1/tests plugins/optional-api-v1/packages/mt5/tests | Where-Object { $_ -match '(?:packages\\mt5\\tests\\|\\(?:mt5-|qmt(?:-|(?=\.test))|binance-|broker-unified-entry|execution-adapter-v2|native-operation-receipts|portfolio-adapter-contract)).*\.test\.(?:js|mjs)$' } | Sort-Object
node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-concurrency=2 --test-reporter=tap $files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/staged-brokers.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>staged-core · isolated copy</summary>

342 passed, 9 failed, 1 cancelled, 9 skipped.

```powershell
$files = rg --files plugins/api-v1/tests | Where-Object { $_ -match '(?:\\(?:mt5-|windows-mt5|strategy-|decision-bridge|core-v2-strategy|quant-functions|svl-comments-render)).*\.test\.(?:js|mjs)$' } | Sort-Object
node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-concurrency=2 --test-reporter=tap $files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/staged-core.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>staged-programs · isolated copy</summary>

9 passed, 0 failed, 0 cancelled, 1 skipped.

```powershell
$files = rg --files plugins/optional-api-v1/tests plugins/optional-api-v1/packages/backtrader/tests plugins/optional-api-v1/packages/strategy-development/tests | Where-Object { $_ -match '(?:packages\\(?:backtrader|strategy-development)\\tests\\|\\(?:backtrader-|ccxt-backtrader-|strategy-development-|strategy-program-mt5)).*\.test\.(?:js|mjs)$' } | Sort-Object
node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-concurrency=2 --test-reporter=tap $files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/staged-programs.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>final-workspace-core · working tree</summary>

323 passed, 28 failed, 0 cancelled, 9 skipped.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '^plugins/api-v1/tests/(?:mt5-|windows-mt5|strategy-|decision-bridge|core-v2-strategy|quant-functions).*\.test\.(?:js|mjs)$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-workspace-core.files'
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-concurrency=2 @files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-workspace-core.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>final-workspace-brokers · working tree</summary>

165 passed, 23 failed, 0 cancelled, 1 skipped.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '^plugins/optional-api-v1/(?:packages/(?:mt5|qmt|binance)/tests/.*|tests/(?:mt5-|qmt(?:-|(?=\.test))|binance-|broker-unified-entry|execution-adapter-v2|native-operation-receipts|source-adapter-integration).*)\.test\.(?:js|mjs)$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-workspace-brokers.files'
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-concurrency=2 @files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-workspace-brokers.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>final-isolated-programs · isolated copy</summary>

91 passed, 0 failed, 0 cancelled, 1 skipped.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '^plugins/optional-api-v1/(?:packages/(?:backtrader|strategy-development)/tests/.*|tests/(?:backtrader-|ccxt-backtrader-|strategy-development-|strategy-program-mt5).*)\.test\.(?:js|mjs)$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-isolated-programs.files'
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-concurrency=2 @files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-isolated-programs.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>final-workspace-python · working tree</summary>

105 passed across 12 scripts. 0 script collection failures.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '(?:packages/(?:backtrader|mt5)/tests/|/tests/(?:mt5[_-]|qmt[_-]|execution_guard)).*(?:\.test|_test)\.py$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-workspace-python.files'
$failed = 0
$(& { foreach ($f in $files) { Write-Output "FILE $f"; & 'D:/Anaconda/python.exe' -B -I $f; if ($LASTEXITCODE -ne 0) { $script:failed++ } } }) > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-workspace-python.log' 2>&1
if ($failed) { exit 1 }
```

</details>

<details>
<summary>final-workspace-news · working tree</summary>

140 passed, 0 failed, 0 cancelled, 1 skipped.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '^plugins/optional-api-v1/tests/(?:news-|strategy-news-|strategy-online-model-queue).*\.test\.mjs$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-workspace-news.files'
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-concurrency=2 @files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-workspace-news.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>contract-check · working tree</summary>

Generator exited 0.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js plugins/optional-api-v1/packages/active-trading/scripts/build-contracts.mjs
```

</details>

<details>
<summary>final-isolated-core · isolated copy</summary>

351 passed, 0 failed, 0 cancelled, 9 skipped.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '^plugins/api-v1/tests/(?:mt5-|windows-mt5|strategy-|decision-bridge|core-v2-strategy|quant-functions).*\.test\.(?:js|mjs)$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-isolated-core.files'
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-concurrency=2 @files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-isolated-core.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>final-isolated-brokers · isolated copy</summary>

274 passed, 1 failed, 0 cancelled, 1 skipped.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '^plugins/optional-api-v1/(?:packages/(?:mt5|qmt|binance)/tests/.*|tests/(?:mt5-|qmt(?:-|(?=\.test))|binance-|broker-unified-entry|execution-adapter-v2|native-operation-receipts|source-adapter-integration).*)\.test\.(?:js|mjs)$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-isolated-brokers.files'
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-concurrency=2 @files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-isolated-brokers.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>final-workspace-programs · working tree</summary>

85 passed, 6 failed, 0 cancelled, 1 skipped.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '^plugins/optional-api-v1/(?:packages/(?:backtrader|strategy-development)/tests/.*|tests/(?:backtrader-|ccxt-backtrader-|strategy-development-|strategy-program-mt5).*)\.test\.(?:js|mjs)$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-workspace-programs.files'
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-concurrency=2 @files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-workspace-programs.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>final-workspace-supporting · working tree</summary>

13 passed, 1 failed, 0 cancelled, 1 skipped.

```powershell
node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-concurrency=2 --test-reporter=tap plugins/api-v1/tests/compiler-adapter.test.js plugins/api-v1/tests/macos.test.js plugins/api-v1/tests/core-host.test.mjs plugins/optional-api-v1/tests/backend-setup.test.mjs plugins/optional-api-v1/tests/execution-workflow-snapshot.test.mjs > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-workspace-supporting.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>final-isolated-supporting · isolated copy</summary>

13 passed, 1 failed, 0 cancelled, 1 skipped.

```powershell
node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-concurrency=2 --test-reporter=tap plugins/api-v1/tests/compiler-adapter.test.js plugins/api-v1/tests/macos.test.js plugins/api-v1/tests/core-host.test.mjs plugins/optional-api-v1/tests/backend-setup.test.mjs plugins/optional-api-v1/tests/execution-workflow-snapshot.test.mjs > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-isolated-supporting.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>verified-isolated-brokers · isolated copy</summary>

275 passed, 0 failed, 0 cancelled, 1 skipped.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '^plugins/optional-api-v1/(?:packages/(?:mt5|qmt|binance)/tests/.*|tests/(?:mt5-|qmt(?:-|(?=\.test))|binance-|broker-unified-entry|execution-adapter-v2|native-operation-receipts|source-adapter-integration).*)\.test\.(?:js|mjs)$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/verified-isolated-brokers.files'
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-concurrency=2 @files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/verified-isolated-brokers.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>final-workspace-active · working tree</summary>

27 passed, 0 failed, 0 cancelled, 1 skipped.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '^plugins/optional-api-v1/tests/active-trading-.*\.test\.mjs$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-workspace-active.files'
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-concurrency=2 @files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-workspace-active.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>final-host · host</summary>

31 passed, 0 failed, 0 cancelled, 0 skipped.

```powershell
node --test --test-reporter=tap tests/execution-v2.test.js tests/trading-grants.test.js tests/capability-service.test.js > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-host.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>verified-workspace-active · working tree</summary>

27 passed, 0 failed, 0 cancelled, 1 skipped.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '^plugins/optional-api-v1/tests/active-trading-.*\.test\.mjs$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/verified-workspace-active.files'
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-concurrency=2 @files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/verified-workspace-active.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>verified-host · host</summary>

31 passed, 0 failed, 0 cancelled, 0 skipped.

```powershell
node --test --test-reporter=tap tests/execution-v2.test.js tests/trading-grants.test.js tests/capability-service.test.js > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/verified-host.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>dedicated-host-integration · working tree</summary>

9 passed, 0 failed, 0 cancelled, 0 skipped.

```powershell
node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-reporter=tap plugins/optional-api-v1/tests/active-trading-single-track.test.mjs > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/dedicated-host-integration.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>final-isolated-active · isolated copy</summary>

27 passed, 0 failed, 0 cancelled, 1 skipped.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '^plugins/optional-api-v1/tests/active-trading-.*\.test\.mjs$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-isolated-active.files'
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-concurrency=2 @files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-isolated-active.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>final-isolated-news · isolated copy</summary>

140 passed, 0 failed, 0 cancelled, 1 skipped.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '^plugins/optional-api-v1/tests/(?:news-|strategy-news-|strategy-online-model-queue).*\.test\.mjs$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-isolated-news.files'
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-concurrency=2 @files > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-isolated-news.log' 2>&1
exit $LASTEXITCODE
```

</details>

<details>
<summary>final-isolated-python · isolated copy</summary>

105 passed across 12 scripts. 0 script collection failures.

```powershell
$paths = rg --files plugins | ForEach-Object { $_.Replace('\','/') }
$files = $paths | Where-Object { $_ -match '(?:packages/(?:backtrader|mt5)/tests/|/tests/(?:mt5[_-]|qmt[_-]|execution_guard)).*(?:\.test|_test)\.py$' } | Sort-Object
$files | Set-Content -LiteralPath 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-isolated-python.files'
$failed = 0
$(& { foreach ($f in $files) { Write-Output "FILE $f"; & 'D:/Anaconda/python.exe' -B -I $f; if ($LASTEXITCODE -ne 0) { $script:failed++ } } }) > 'C:/Users/ADMINI~1/AppData/Local/Temp/sesame-m2-m3-verify-Ilmmyv/final-isolated-python.log' 2>&1
if ($failed) { exit 1 }
```

</details>

### Focused implementation and regression runs

The paths and commands below expand the common Node loader and test-directory prefixes. Repeated runs of a command share one entry and retain the counts from development. The Python discovery pattern was also passed in double quotes with the same PowerShell argument.

<details>
<summary>Host capability subscriptions</summary>

Host. 12 passed and 1 failed on the first fixture run. The corrected run passed 13.

```powershell
node --test tests/capability-service.test.js
```

</details>

<details>
<summary>Host execution recovery</summary>

Host. 18 passed.

```powershell
node --test tests/execution-v2.test.js tests/trading-grants.test.js
```

</details>

<details>
<summary>Private broker envelopes</summary>

Workspace. 3 passed and 1 failed during the initial package surface check.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/optional-api-v1/tests/execution-adapter-v2.test.mjs
```

</details>

<details>
<summary>Native brokers</summary>

Workspace. 3 passed.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-name-pattern 'Binance|MiniQMT|MT5' plugins/optional-api-v1/tests/execution-adapter-v2.test.mjs
```

</details>

<details>
<summary>Native brokers and stop-limit</summary>

Workspace. 4 passed.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-name-pattern 'Binance|MiniQMT|MT5|stop-limit' plugins/optional-api-v1/tests/execution-adapter-v2.test.mjs
```

</details>

<details>
<summary>Internal account/order engine</summary>

Workspace. 10 passed and 1 failed initially. The rerun passed 11.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/optional-api-v1/tests/active-trading-account.test.mjs
```

</details>

<details>
<summary>Native operation receipts</summary>

Workspace. 2 passed.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/optional-api-v1/tests/native-operation-receipts.test.mjs
```

</details>

<details>
<summary>Internal order and native regression selection</summary>

Workspace. 17 selected cases passed. The separate broad package runs also exercised the declaration test.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-skip-pattern 'all three native packages' plugins/optional-api-v1/tests/execution-adapter-v2.test.mjs plugins/optional-api-v1/tests/active-trading-account.test.mjs plugins/optional-api-v1/tests/native-operation-receipts.test.mjs
```

</details>

<details>
<summary>Binance MCP discovery</summary>

Isolated copy. 2 passed.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/optional-api-v1/tests/binance-mcp.test.mjs
```

</details>

<details>
<summary>Native execution guards</summary>

Workspace. 34, 36 and 37 passed in successive runs as regressions were added.

```powershell
python plugins/optional-api-v1/tests/execution_guard_test.py
```

</details>

<details>
<summary>MT5 amendment guards</summary>

Workspace. 4 passed.

```powershell
python plugins/optional-api-v1/tests/mt5_amendment_guard_test.py
```

</details>

<details>
<summary>QMT position guards</summary>

Workspace. 3 passed.

```powershell
python plugins/optional-api-v1/tests/qmt_positions_guard_test.py
```

</details>

<details>
<summary>Frozen news projection</summary>

Workspace. 4 passed.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/optional-api-v1/tests/strategy-news-window.test.mjs
```

</details>

<details>
<summary>News and native program choices</summary>

Workspace. 5 passed and 1 opt-in case skipped.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/optional-api-v1/tests/strategy-news-window.test.mjs plugins/optional-api-v1/packages/strategy-development/tests/program-native.test.mjs
```

</details>

<details>
<summary>Installed barless programs</summary>

Workspace. 1 passed and 2 package installs failed on surface locks.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/optional-api-v1/packages/backtrader/tests/program-step-host.test.mjs plugins/optional-api-v1/packages/strategy-development/tests/program-native.test.mjs
```

</details>

<details>
<summary>MT5 input origin and native deployment receipts</summary>

Workspace. 11 passed and 2 failed on MT5 installation. Isolated copy. 13 passed.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/api-v1/tests/mt5-account-import.test.js plugins/api-v1/tests/mt5-run-references.test.js
```

</details>

<details>
<summary>Python Backtrader discovery</summary>

Workspace. The integration pass went from 14 passed and 1 failed to 15 passed, then 16 passed as coverage grew. The program implementation pass independently obtained 15 passed, then 16 passed, and repeated 16 passed after instrument normalization.

```powershell
python -B -m unittest discover -s plugins/optional-api-v1/packages/backtrader/tests -p '*_test.py'
```

</details>

<details>
<summary>Python step in isolated mode</summary>

Workspace. 8 passed.

```powershell
python -B -I plugins/optional-api-v1/packages/backtrader/tests/program_step_test.py
```

</details>

<details>
<summary>Account, plans and both host integrations</summary>

Workspace. 10 of 20 passed on the first run. A later run passed 26 of 27 while the post-pause cancellation bug was under repair.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/optional-api-v1/tests/active-trading-account.test.mjs plugins/optional-api-v1/tests/active-trading-plan-runtime.test.mjs plugins/optional-api-v1/tests/active-trading-host.test.mjs plugins/optional-api-v1/tests/active-trading-single-track.test.mjs
```

</details>

<details>
<summary>Dedicated real-wrapper integration</summary>

Workspace. Early runs passed 6 of 7, then 8 of 9 during expiry-fixture debugging. All 9 passed on subsequent full reruns, including the run after the recovered-ticket fix.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/optional-api-v1/tests/active-trading-single-track.test.mjs
```

</details>

<details>
<summary>Account, plan, installation and Backtrader host</summary>

Workspace. 16 passed and 3 failed on the initial run.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/optional-api-v1/tests/active-trading-account.test.mjs plugins/optional-api-v1/tests/active-trading-plan-runtime.test.mjs plugins/optional-api-v1/tests/active-trading-host.test.mjs plugins/optional-api-v1/packages/backtrader/tests/program-step-host.test.mjs
```

</details>

<details>
<summary>Single track with news windows</summary>

Workspace. 11 passed at this stage.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/optional-api-v1/tests/active-trading-single-track.test.mjs plugins/optional-api-v1/tests/strategy-news-window.test.mjs
```

</details>

<details>
<summary>Strategy pipeline installation</summary>

Workspace. Initial result 0 passed and 1 failed. Rerun after updating the host fixture passed 1.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/api-v1/tests/strategy-pipeline-host.test.mjs
```

</details>

<details>
<summary>Combined integration selection</summary>

Workspace. 32 passed and 1 failed on the strategy-development lock.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test plugins/optional-api-v1/tests/active-trading-account.test.mjs plugins/optional-api-v1/tests/active-trading-plan-runtime.test.mjs plugins/optional-api-v1/tests/active-trading-host.test.mjs plugins/optional-api-v1/tests/active-trading-single-track.test.mjs plugins/optional-api-v1/tests/strategy-news-window.test.mjs plugins/optional-api-v1/packages/backtrader/tests/program-step-host.test.mjs plugins/api-v1/tests/strategy-pipeline-host.test.mjs
```

</details>

<details>
<summary>Spot balance shortfall and fees</summary>

Workspace. 1 passed.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-name-pattern 'Binance Spot' plugins/optional-api-v1/tests/active-trading-single-track.test.mjs
```

</details>

<details>
<summary>Natural expiry lease timing</summary>

Workspace. First run 0 passed and 1 failed. Corrected timing passed 1.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-name-pattern 'natural expiry' plugins/optional-api-v1/tests/active-trading-single-track.test.mjs
```

</details>

<details>
<summary>Switch recovery guidance</summary>

Workspace. 1 passed.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-name-pattern 'conversation switch' plugins/optional-api-v1/tests/active-trading-single-track.test.mjs
```

</details>

<details>
<summary>Post-pause recovered ticket</summary>

Workspace. 1 passed.

```powershell
node --import file:///e:/brief2great/sesame/mt5agent/modules/plugins/sdk-loader.js --test --test-name-pattern 'own recovered venue ticket' plugins/optional-api-v1/tests/active-trading-single-track.test.mjs
```

</details>

## Additional verification

- `node --check` passed on all 43 edited JavaScript modules and test files. Python AST parsing passed on all eight Python files.
- The recorded SHA-256 comparison verified 21 protected files. A source search found zero occurrences of the retired interface names in the controller implementation.
- The scoped host diff whitespace check passed. In sesame, Git’s default check flagged CRLF on seven newly added lines in a fixture whose checked-in contents use CRLF. The same check with `core.whitespace=trailing-space,space-before-tab,cr-at-eol` passed, preserving that fixture’s existing line endings.
