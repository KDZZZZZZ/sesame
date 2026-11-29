# Sesame 消息流

启用插件后，调用 `news_channels` 并传入 `{"view":"connectors","access_profile":"anonymous_no_fee","include_schemas":true}` 可查看免注册连接器、上次验证时间和 selector。创建采集器后，Agent 可用 `news_query` 查询本机已收到的消息。策略插件也可以通过 `host.data.sources({contract:'sesame.news/1'})` 发现同一数据源。

| 连接器 | selector 示例 | 公开内容 |
| --- | --- | --- |
| `jin10-public` | `{"kind":"jin10.public_flash"}` | 金十滚动快讯。已有书面许可并配置本地引用后可采集获准内容。[金十使用条件](https://flash.jin10.com/agreement) |
| `wscn-public` | `{"kind":"wscn.live"}` | 华尔街见闻全球快讯，可按发布时间有限翻页 |
| `eastmoney-public` | `{"kind":"eastmoney.flash"}` | 东方财富 7×24 公开列表，保存列表提供的摘要 |
| `okx-announcements` | `{"kind":"okx.announcements","locale":"zh-CN"}` | 公告标题、链接和日期 |
| `bybit-announcements` | `{"kind":"bybit.announcements","locale":"zh-TW"}` | 公告标题、链接、日期和可选描述 |
| `rss` | `{"kind":"rss.feed","feed":"fed.monetary"}` | 固定 RSS/Atom 预设，公开条目随发布者滚动 |

RSS 可选 `wscn.articles`（华尔街见闻文章）、`fed.press_all` 和 `fed.monetary`（美联储全部公告和货币政策）、`ecb.press`（欧洲央行）、`boe.news`（英格兰银行）及 `sec.press`（美国证监会新闻稿）。每个预设可单独建立采集器。多个 RSS 预设或交易所栏目共用采集器时，各栏目分别保留检查点、错误和最后读取时间，继续共享连接器的请求配额。文章 RSS 与 7×24 快讯各自使用独立频道。交易所可用语言和公告分类见对应的 selector Schema。

**免注册来源**还包括以下栏目。工具参数的完整示例见插件提示词。每个 RSS 栏目使用一个 `rss.feed` selector。[可选渠道与示例](instructions.md)

| 来源 | 采集内容 | 使用边界 |
| --- | --- | --- |
| investingLive、CoinDesk、CNBC | 全球新闻、技术分析、加密市场和财经头条 | 个人阅读的标题和原链，保留上游提供的署名与分类 |
| Seeking Alpha、PANews | 新闻与作者文章、快讯与文章，可分开订阅 | 保留两个栏目各自的事件，不把分析标为事实 |
| Newsquawk、BLS RSS | 约延迟 20 分钟的盘中标题、美国劳工统计局最新发布 | 发布时间、本机可得时间和采集频率分别记录 |
| Yahoo Finance | 每个股票代码单独订阅，例如 AAPL、MSFT | 保留 RSS 提供的预览。Yahoo 分发与原始出版方分别记录 |
| 巨潮、上交所 | 沪深发行人公告、上交所上市公司及交易所一般公告 | 保存标题、公司代码、原始文件或公告链接。上游仅提供日期时保留日精度 |
| BLS、CFTC | 依序列查询就业或物价统计，依合约市场查询持仓报告 | 已发布的官方统计字段可供策略模型使用。观察期单列，查询支持修订 |
| GDELT | 按关键词查询新闻索引 | `seendate` 表示索引观察时间。上游限流、跨窗或暂时拒绝会体现在运行状态 |
| SEC EDGAR | 按 CIK 读公司提交清单，或按指定日读全市场申报索引 | SEC 要求真实应用名和联系邮箱，使用 `sec_identity`，免费且免账号 |

**带凭据的来源**统一由包根目录的 `source-options.yaml` 声明。它记录来源、配置 ID、字段对应的环境变量、费用条件、官网与实现状态。把实际值填在 Sesame 设置中对应的消息源字段，或在启动宿主前设置对应环境变量。插件从同一份 YAML 生成宿主的写入专用设置和目录里的配置要求。填写后用 `news_channels` 的 `any` 目录查看 `configurationProfiles[].configured`，用 `news_collect` 的 `read` 查最近一次真实读取。[统一 YAML](source-options.yaml)

| 使用场景 | 配置与 selector 示例 |
| --- | --- |
| 经济数据发布日期 | FRED 的 `fred` 配置配合 `{"kind":"fred.release_dates"}`。日期未附发布时间时按天表示 |
| FRED 观测和 vintage | `fred-observations` 使用 `fred.observations`、`seriesId` 以及可选 `realtime_start`、`realtime_end`。查询可传 `offset`、`limit` 逐页读取，入库时间为本地首次观测时间。 |
| FMP 个股新闻 | `fmp-stock-news` 配置 `FMP_API_KEY` 并持有对应套餐，可用 `{ "kind":"fmp.stock_news", "symbol":"AAPL" }`。只保留索引字段。 [FMP 文档](https://site.financialmodelingprep.com/developer/docs/stable/search-stock-news) |
| Reddit 经批准的社区新帖 | `reddit-posts` 使用 `REDDIT_ACCESS_TOKEN` 与 `REDDIT_USER_AGENT`。`reddit.new` 加 `subreddit`。每次轮换复核保留的帖子，确认删除、失去可见性或超出复核期限会擦除全部本地历史修订。封闭插件期间将在下次打开时清理，禁止将可撤回条目冻结或交给模型。 [Reddit 数据规则](https://support.reddithelp.com/hc/en-us/articles/16160319875092-Reddit-Data-API-Wiki) |
| 一般市场、外汇、加密或并购新闻 | Finnhub 的 `finnhub` 配置配合 `{"kind":"finnhub.market_news","category":"forex"}` |
| 加密新闻 | CryptoPanic 的 `cryptopanic_developer` 配合 `{"kind":"cryptopanic.posts"}`。BlockBeats 的 `blockbeats` 配合 `{"kind":"blockbeats.rss","feed":"newsflash"}`，文章用 `article`。免费 Key 有额度 |
| 美国政府统计增强额度 | BLS 注册版配合 `{"kind":"bls.series","seriesId":"CUUR0000SA0"}`，CFTC 令牌版配合 `{"kind":"cftc.disaggregated_futures","marketCode":"088691"}` |
| 已获授权的 Telegram 频道 | 专用机器人的 `telegram_bot` 配合 `{"kind":"telegram.channel_posts"}`。每个配置只建一个采集器，消费该机器人的更新队列。保留帖子标识、链接及时间等元数据，已有 webhook 或其它轮询客户端会报告冲突 |
| Binance 英文公告推送 | `binance_news` 配合 `{"kind":"binance.cms.en"}`、`mode:"push"`。使用独立的公告凭据。已有 Python 3 与 websocket-client 的环境可运行，用 `SESAME_NEWS_BINANCE_PYTHON` 选择解释器。重连后保留可见的中断区段 |

### 已尝试、尚未开放自动订阅的入口

| 来源 | 试接结果和条件 |
| --- | --- |
| FinancialJuice、财新、格隆汇 | FinancialJuice RSS 收到 100 条。财新公开列表收到 17 条，格隆汇快讯与研究分别收到 15、12 条。这些站点的使用条件要求相应用途授权。 [FinancialJuice](https://www.financialjuice.com/tos.aspx) · [财新](https://corp.caixin.com/item/) · [格隆汇](https://www.gelonghui.com/terms/relief) |
| 财联社、新浪、富途、同花顺 | 财联社无签名请求返回业务错误 10012。新浪、富途、同花顺公开列表分别读到 20、50、20 条，产品接入或复制有使用限制。 [新浪](https://finance.sina.cn/app/SFAuser.shtml) · [富途](https://www.futunn.com/about/services?lang=zh-cn) · [同花顺](https://news.10jqka.com.cn/clientinfo/protocol.html) |
| 雪球、韭研公社 | 雪球有自动采集限制，韭研公社未找到可验证的公开订阅入口。 |
| Alpha Vantage 新闻情绪、Benzinga、Trading Economics、LSEG/Reuters | 对应产品需要套餐、正式凭据或授权。Alpha Vantage 演示请求能返回样本，通用免费 Key 的额度与 NEWS_SENTIMENT 产品权益分开。Benzinga、Trading Economics 和 LSEG 的正式新闻或日历接口无凭据试读均返回 401。 [Alpha Vantage](https://www.alphavantage.co/documentation/#news-sentiment) · [Trading Economics](https://docs.tradingeconomics.com/get_started/authentication/) |
| 金十正式 MCP、Choice、Newsquawk 实时 API、X、机构信披产品 | 各家正式产品有独立认证或收费。金十公开快讯、Newsquawk 延迟 RSS 以及巨潮和上交所公开公告均另有可运行入口。 [金十 MCP](https://mcp.jin10.com/) · [上证所信息产品价格](https://www.sseinfo.com/services/cpfwjg/) |
| NewsNow、RSSHub 等桥接工具 | NewsNow 公开实例及 RSSHub 见闻路由本次均返回 403。AKShare/AKTools、RSS Bridge、China Finance RSS Bridge、TrendRadar 和 WorldMonitor 可提供接入方法或聚合视图；部署实例与内容授权另计。 [NewsNow](https://github.com/newsnext/newsnow) · [RSSHub](https://github.com/DIYgod/RSSHub) · [WorldMonitor MCP](https://github.com/koala73/worldmonitor/blob/main/public/mcp-server.md) |

例如，用 `news_collect` 创建免注册的见闻快讯采集器并开始轮询。

```json
{
  "action": "setup",
  "operation_id": "setup-wscn-public-v1",
  "source_id": "wscn",
  "source_spec": {"connectorId": "wscn-public", "label": "华尔街见闻", "configurationProfileId": null},
  "channel_id": "wscn-flash",
  "channel_spec": {"label": "见闻公开快讯", "selector": {"kind": "wscn.live"}, "state": "active"},
  "collector_id": "wscn-flash-poll"
}
```

用 `news_collect` 传入 `{"action":"read","collector_id":"wscn-flash-poll"}` 查看首次成功时间和 `runtime.lastPageEvidence`。用 setup 回执的 `channel.ref` 填入 `news_query` 的 `request.channelRefs`，按本机接收时间选窗时使用默认的 `availableAt`。接入证据上的时间只对应那一次验证。当地网络、缓存、栏目更新频率和供应商留存都会影响实际读到的数据。

本地 SQLite 保存在插件的 storageRoot，已接收事件、不可变修订、恢复位置和控制回执随应用重启保留。采集工作由 Sesame 生命周期管理，桌面关闭期间依赖已安装连接器的历史恢复能力。窗口冻结后可追溯至具体截止时间、日志位置、映射版本和内容摘要。

安装适配器时，将受信任的本机 ES 模块绝对路径写入宿主进程的 `SESAME_NEWS_CONNECTOR_MODULES` 环境变量（JSON 字符串数组），再重新启用插件。模块导出 `connector` 或默认适配器对象；同进程集成也可使用包导出的 `./connectors` 注册入口。适配器声明动态 selector Schema、已实现的传输及历史能力和四项内容权限。Agent 只能选择已注册的 ID，目录读取不会触发上游鉴权或网络请求。

## 运行记录与恢复

`news_collect` 的 `read` 返回请求数、限流、写入和重复数。最近一页的证据包含上游条数、上游报告的总数（如有）、观察到的发布时间范围及滚动缺口。连续两个非空首屏找不到共同事件时，健康记录会标明覆盖未知。有界补拉遇到供应商历史上限会保存已取得的记录并返回 `HISTORY_UNAVAILABLE`。时间戳使用 UTC 毫秒。使用同一 `operation_id` 重试丢失回执的操作。操作员可在本地 `news_page_observations` 核对各次已提交的页面，在 `news_window_observations` 核对查询和冻结。

频道目录的 `access.useInModel` 说明该频道可供模型使用的范围，逐条字段权限会进一步限制返回内容。美联储和 SEC 三个新闻稿预设可向策略提供符合条件的发布方自有标题和链接。BLS 和 CFTC 公开的官方统计允许按来源引用指标、数值和链接。未核实模型用途的频道会返回 `PERMISSION_DENIED`。[BLS 发布政策](https://www.bls.gov/opub/copyright-information.htm) · [CFTC 网站政策](https://www.cftc.gov/WebPolicy/index.htm)

### 查询订阅处理进度

每个订阅的 `through` 是已经扫描的日志位置，`settledThrough` 是连续处理完毕的位置，可能在最早尚待处理的交付之前。调用 `news_inbox({"action":"status","consumer_id":"任务标识","after_seq":"0","limit":50})`，在 `data.history` 查看每条交付的 `outstanding`、`acknowledged` 或 `expired` 状态。确认记录带有 `resultId`。将返回的 `nextAfterSeq` 原样传给下一页的 `after_seq`，直到返回 null。

运行中可用 SQLite Online Backup 或 `VACUUM INTO` 制作一致的数据库副本。备份时同时保存 Sesame 的不可变资源库。恢复时先停宿主、核验 `PRAGMA integrity_check`，再打开原数据根目录，采集器会读取目标状态与检查点。

## 回测消息输入

调用 `news_query` 并将 `action` 设为 `backtest`。传入稳定的 `operation_id`、固定频道修订、时间窗口和 `dataCutoffAt`。返回的 `dataRef` 可直接放入 `strategy_development_verify.program_fixture.program_inputs` 或 `backtrader_backtest.program_inputs` 中，别名必须在策略清单声明为 `semantic_events`。结果同时保留 `windowRef`。引擎按每条修订的本地可见时间回放，更正与撤回沿用原事件标识。只有完整取得模型使用许可的字段会进入策略。覆盖未知或曾断线会体现在窗口的完整性检查中。
