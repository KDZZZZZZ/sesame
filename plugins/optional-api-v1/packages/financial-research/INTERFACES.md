# financial-research 公开能力契约

本插件提供 SEC companyfacts、FMP 收入表、资产负债表、现金流量表、研究价格、分析师评级与内幕交易查询。用 financial_research_query 固定结果。历史报告保存的 dataset_id 继续用 financial_research_read 或已登记的只读数据接口打开。

公告、股票新闻、FRED 观测、CFTC COT 和 Reddit 消息统一通过 sesame/news-stream。用 news_channels 筛选渠道，news_fetch 获取已授权的固定频道，news_query 查询或冻结。消息渠道的密钥与访问条件由 news-stream 的 source-options.yaml 声明。
