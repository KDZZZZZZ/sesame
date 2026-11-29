# Binance Spot 后端

本包负责币安现货的公开行情、账户余额和订单执行，是资源接入插件。与工作流、技术知识和报告插件配合，不负责决定投资目标或生成研究结论。

尚不清楚环境或配置状态时调用 `binance_catalog`；已明确 environment 且状态可用时直接取数，不每次重复查目录。生产现货与 Spot Testnet 是两套身份：`binance:production:spot` / `binance:testnet:spot`。不把测试网行情、余额或成交称为生产结果。公开行情不需要密钥，可直接在 `sesame/binance#market` 的 binding.configuration 指定 environment。Agent 经 data_providers/market_instruments/market_read 或 canvas_binding 使用标准行情；不要直接持有内部 bindingId。

账户和交易的环境、API key、HMAC secret 统一由配置插件的 integration 入口保存，字段是 environment、api_key、api_secret。不要把密钥写进工作区、报告或请求参数。缺配置只影响依赖它的私有能力，继续使用公开行情、知识和研究工具。




账户页面通过标准 account snapshot 取得 `assets` 和 `valuation`。估值按当前所选环境的最新成交价折成 USDT，不把测试网价格当成实盘价格；有币种缺少价格时，`pricedValue` 仅指已估值部分，必须同时保留 `unpricedAssets`。持币数量不是某个交易对的仓位；赠币、转入资产缺少买入成本时，不把成本设为零或把余额变化当成交易盈亏。成交查询需要明确交易对和最多 24 小时范围；分段查询更早记录，建议交易对不代表所有历史交易。

所有挂单、策略下单、改单、撤单和平仓统一经 `sesame/active-trading` 的 `trade_plan`（强制限价，禁止市价单；由聊天框“自动交易”开关与账户 IPS 红线把关），不绕开它直接调用 `binance_order` 等底层下单工具；按原操作标识用 `trade_status` 核对进度和不确定回执。原生 `binance_order_test` 仅用于只读参数/签名诊断，`binance_order_status` 用于诊断读取。币安 Spot 用基础资产数量和报价资产计价，绑定时严格区分 `production` 与 `testnet`。
