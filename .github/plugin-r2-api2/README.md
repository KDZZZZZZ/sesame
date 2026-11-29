# API 2 publication plans

Each `dev.N.json` pins a public source commit, the exact package selection,
reproducible archive/lock digests, and its publishing dev-to-main pull request.
Only JSON plans authorize publication; this directory alone does not publish.

The first publication after the history reset is `dev.5`: nine core and 45
optional plugins for Sesame 0.2.3, excluding Kurumi. Its source is
`635b367105b4b824fcb92e176c14818ac6976e0b`; package bytes and versions match
the previously verified API 2 payloads.

`dev.7` selects eleven core and 45 optional plugins for Sesame 0.3.0 from
`e601157a9f55bd453c597856b776d62ef6e343d9`, excluding Kurumi. Its fixed package
selection and archive/lock digests also supply the host's bundled plugin pins.
The `dev.N` sequence identifies plugin publication; it does not select the
application's stable or preview update channel.

`dev.8` keeps the same eleven core / 45 optional selection for Sesame 0.3.0,
excluding Kurumi. It pins `6c9cbd446e63261b945ed4d3d3c21a39d900bdeb` and
updates Binance to 1.0.2 and configuration to 3.1.4; all other package bytes
remain unchanged. Publication is bound to dev-to-main PR #104.

See [publication and independent review requirements](../../plugins/api-v1/PUBLISHING.md).

`dev.9` retains that selection and publishes only the changed Binance 1.0.3
package, with valid account read observation windows and real-host account
presentation regression coverage. It pins
`9b42dd3237168f613811ec879b29c71b6b303a25` for dev-to-main PR #107;
all other package bytes remain unchanged, and Kurumi remains excluded.

`dev.10` retains the same selection and excludes Kurumi. It publishes Reports
5.0.23 and investment-research 3.5.6 with historical-outcome research and chart
guidance, and direct-tool report binding integration coverage. Source
`26ada857e53a4d8d97a41ebf816799096cf5caf9` is pinned for PR #110.

`dev.11` retains the same selection and excludes Kurumi. It publishes Binance
1.0.4 with per-asset holdings, same-environment USDT valuation and history-query
suggestions, including explicit incomplete pricing. Source
`62d6a730cb8cecf60d9b9365de4403e7d4abe1df` is pinned for PR #113.

`dev.12` selects twelve core and 30 optional plugins for Sesame 0.4.0,
excluding Kurumi. It adds `sesame/research` to core and consolidates optional
plugins (`active-trading`, `news-stream`, `strategy-development`,
`plugin-optimizer`, `deep-reasoning`, and the four `abu-*` packages) while
updating execution guards, rejection diagnostics, and YAML plugin definitions.
Source `1d22510ae9997b2017e5a87cec652fadce803b47` is pinned for PR #136.

`dev.13` retains the twelve core and 30 optional selection (excluding Kurumi)
and updates `engines.sesame` across all active API 2 YAML packages to
`>=0.4.0 <0.5.0` with bumped patch versions so Sesame `0.4.0` loads every
package cleanly while older `0.3.x` hosts skip YAML-format packages. Source
`005cdd51dd03b71179f31c03737e882caa755eb7` is pinned for PR #139.
