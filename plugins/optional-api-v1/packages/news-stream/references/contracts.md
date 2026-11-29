# 固定频道、事件和窗口

通过 `news_channels` 的 connectors 视图发现适配器和动态 Schema，sources 与 channels 视图返回业务定义。来源和频道的 `{id,revision}` 固定业务范围；宿主发现入口返回的 `{providerId,revision}` 固定插件版本。新增频道时保存工具返回的版本，消费时将这些版本放入 SourceRef 的 `binding.channelRefs`，用 `requiredLookbackMs` 说明所需留存时间。

`news_collect` 是有限 Run。可以用 `setup` 一次登记来源、频道及采集目标，或用 `source_put`、`channel_put` 和 `create` 分步完成。`read` 读取目标、运行状态和活跃补拉任务，`set_state` 控制目标状态。`backfill` 的输入包括频道版本、历史窗口及最大页数、字节和耗时。续传使用原始范围、上次令牌和新的操作 ID。运行成功后以实际已写入和重复数量核对结果。

`news_query` 即时返回。首次 `query` 传 `request`，续页用 `cursor`。首次查询固定可得时间、日志位置和过滤范围。`freeze` 使用稳定操作 ID 固定原始请求，并发布 `news.window`。文件 `window.json` 保存清单及事件，`rows.json` 提供实际物化内容。普通查询默认选择截至截止时间仍有效的最新版本；研究修订过程可显式使用 `all_revisions`。

原生订阅先提供连续的 `snapshot_chunk`。处理完最后一片后保存其恢复令牌；之后仅在完成该条增量的业务处理后提交新令牌。心跳可反映连接状态。交付序号与 journal 序号各有自己的序列域，不能混用。
