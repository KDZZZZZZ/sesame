# Provenance

Original Sesame JavaScript implementation, MIT. No upstream implementation is copied and no new npm dependency is introduced. Tests use fabricated source responses and do not make live market requests.

Research categories are informed by Rallies' public description of its tools, including SEC filings, historical fundamentals, analyst opinions, price history, macro data and Reddit discussions. Rallies does not publish the implementation of that platform on this page; this package does not claim to reproduce it:

- [Rallies: We are building an AI hedge fund](https://rallies.beehiiv.com/p/we-are-building-an-ai-hedge-fund)

Official API references consulted on 2026-10-13:

- [SEC EDGAR APIs](https://www.sec.gov/search-filings/edgar-application-programming-interfaces): company facts and their accession references. SEC records retain their accession and filing date; extracted data is distinguished from archived API bytes.
- [SEC developer resources](https://www.sec.gov/about/developer-resources) and [developer FAQ](https://www.sec.gov/about/webmaster-frequently-asked-questions): declared automated clients and fair access.
- [FMP stable API documentation](https://site.financialmodelingprep.com/developer/docs): `historical-price-eod/non-split-adjusted`, `income-statement`, `balance-sheet-statement`, `cash-flow-statement`, `grades` and `insider-trading/search`. Access depends on the user's key and subscription.

Source data remains subject to its provider's terms and provenance. Source content is untrusted data, and publication metadata does not confer instruction authority. Availability bounds, page limits, data gaps and first retrieval are preserved for research review; no strategy performance or profitability is claimed.

Additional official references consulted on 2026-10-18:

- [FMP statement periods](https://site.financialmodelingprep.com/how-to/fundamentals-at-your-fingertips-fmp-income-statement-api-essentials): annual and quarterly requests retain source fiscal-year and period labels; the plugin does not synthesize TTM or publication timestamps.


Earlier releases also published FRED, CFTC, SEC filing, stock-news and Reddit datasets. Their immutable references retain the original publisher metadata and retrieval times. Current event collection is supplied by sesame/news-stream.
