# backtrader 公开能力契约
此文依据当前实现。示例中的ID/路径/Ref必须用对应公开入口的实际返回值；它们展示参数形状，不是默认任务步骤。宿主能力不会直接暴露为普通Agent工具。

## backtrader_environment
调用者：agent、host。核验并选择现有依赖；仅显式 prepare 可能安装私有依赖。

输入：{action:"inspect",python_path?} 检查给定/已选/私有/宿主/PATH Python；{action:"prepare",python_path?} 在无兼容环境时创建私有 venv。最小例 {action:"inspect"}。

输出与状态：ready:true 返回 python、实际 Python/库版本、reused、origin、downloads/audit；inspect 成功会保存私有 selection，随即可用。ready:false 返回 required 和 failures[{python,code}]。

依赖入口：本机64位 Python>=3.11；库固定 backtrader 1.9.78.123。已有路径可直接传 python_path，不必先扫描磁盘。

副作用：process、plugin.state.write、private-filesystem、network-on-prepare

边界与恢复：inspect 不下载；prepare 从官方 PyPI 安装到插件私有目录，不安装解释器、不改共享环境。失败根据缺失解释器、导入版本或具体网络错误选择现有路径/准备；重复同一失败不产生新证据。

## backtrader_backtest
调用者：agent、host。运行固定输入的Backtrader Cerebro原生回测并冻结证据。

输入：{operation_id,title,data,strategy_path,class_name,config,parameters?,columns?,timeout?}。data 为 data_snapshot 等公开数据工具返回的固定 {id,revision,digest,kind:"data",schemaVersion:"1.0.0"}，内容为 json-rows；禁止猜引用/用可变datasetId代替。 strategy_path 是工作区真实单文件（≤512KiB），class_name 为已编写的backtrader.Strategy类名；输入2–100000行、≤16MiB，列默认datetime/open/high/low/close/volume，columns可改名，未知量不填0。config最小例 {capital:"100000",commission:"0.001",slippage:"0",feed:{timeframe:"days",compression:1}}；费率/滑点是比例，小时柱用minutes/60；时间必须明确UTC/offset或UTC SourceTime，严格递增。

输出与状态：{ref:<固定strategy.result>,status:"completed"|"failed",data:[{id:"equity"|"trades"|"orders",ref}],statistics,diagnostics,executionRunId,nativeSource,environment}；failed没有成功表；中断保留unknown/运行操作记录，不自动重放。

冻结程序使用 `program_ref` 选择 `strategy_development_build` 固定的完整 Python 程序包。传入其 `adapter_digest` 可核对执行时的实现版本。主数据仍传 `data`，每个其他数值或语义来源在 `program_inputs` 按清单中的输入名给出固定 json-rows DataRef。可选 `model_timeline` 同样是固定 DataRef。市场快照的 `end_time` 控制收盘事件；若来源只有明确时区的 `datetime`，程序模式将其用作已收盘柱时间。账户权益和费用按 Backtrader 单品种现金模型计算。

程序入口为 `path.py:on_event(ctx,event)`。它能读 `ctx.data.window(name,count=21)`、`ctx.semantic.window(name,since=...)`、`ctx.account.snapshot()`、`ctx.parameters`、`ctx.state` 与 `ctx.clock.as_of`。窗口返回 `rows,coverage,complete,ref`。带截止点的语义窗口需要数据清单提供已验证的完整区间。模型节点通过 `ctx.model.choose(node,inputs=[window.ref],decision_id=event.id)` 请求固定选项；回放按照时间线投递 `model_result`。缺记录、超时、过期和更换 epoch 都可在轨迹核对。程序可以声明 `bar_closed/semantic_event/data_update/model_result/order_update`。可选多个模块按清单顺序读取先前阶段的 `event.outputs`。

执行模块可返回 `{"kind":"order_intent","side":"buy","symbol":"SIM","quantity":"1","orderType":"market"}`。`limit` 和 `stop` 需要 `price`。数量是本次增减的原生单位，买卖方向单独声明。撤单用 `{"kind":"cancel_intent","intentId":"…"}`。普通 `signal` 输出可在下一模块处理。Backtrader 在接收意图后的下一可用柱处理订单，收盘间到达的事件在下一柱回调处理。生成的 `intents` 表带有稳定标识、程序摘要、品种、数量单位与本次模拟订单号。`program_trace` 表保存逐事件计算、窗口引用、模型请求的实际输入和完成事件。两张表均随原生结果发布。完整的程序、数据、模型时间线及适配器固定在结果及其依赖中。

## backtrader_program_runtime

调用者为构建工具或 Agent。输入空对象，直接返回 `runtimeVersion` 和 `adapterDigest`。读取已安装适配器文件即可取得摘要；原生运行环境仍通过 `backtrader_environment` 检查。

依赖入口：backtrader_environment inspect/prepare ready:true；固定数据和工作区代码来自本任务。公开 skill 给出原生接口/单位，无须阅读安装源码。

副作用：process、private-filesystem、resources.publish、plugin.state.write

边界与恢复：执行当前用户权限的真实Python，宿主可取消但不是OS沙箱；引擎本身只使用固定数据，不连接实盘broker。 operation_id绑定代码、数据、参数和撮合配置；相同输入重试读原结果，改变输入须新研究意图。失败读diagnostics；未知不声称完成。 demo来源保持demo；completed只表示引擎完成，不证明盈利、SVL等价或实盘有效。原生浮点不具decimal34等价。

## backtrader_result
调用者：agent、host。读取固定原生回测成果与其可追溯证据。

输入：{ref:<backtest返回的完整strategy.result引用>}；不传operation_id或工作区文件路径。

输出与状态：{ref,manifest}；manifest.content 含 status,title,engine,environment,assumptions,inputs,nativeSource,rawResult,data,statistics,limitations,provenance；表中ref可交data_read。

依赖入口：已有固定strategy.result；此读取不需要Python/终端。

副作用：只读，无外部写入。

边界与恢复：读取不重跑回测；统计与输入范围、成本和demo标签一同解释。

## backtrader_optimize

逐事件程序可传 `event_stream` 固定 DataRef。每行给出 `{id,kind,asOf,payload}`，其中 `kind` 为 `timer` 或 `quote`，`asOf` 是该事件对策略可见的 UTC 时间。回放将它们与行情收盘、语义发布、模型回复一起按时间交给同一份 Python 程序。报价行使用 `payload.symbol/bid/ask`，还可保留来源时间 `sourceTimeMs` 和观测时间 `observedAt`。定时事件也可以携带当时已取得的 `payload.quote`。原生撮合沿用提供的完整 K 线，时间或报价事件只触发判断。事件表会记录在运行依赖中。

`ctx.semantic.covered_through(name)` 返回来源证实的覆盖区间终点，最晚到当前事件时间；来源未提供可校验区间时返回 `None`。当来源按间隔抓取时，策略可检查该时点距当前事件多久，再用 `ctx.semantic.window(name,since=start,until=end)` 查询指定区间。`complete` 检查区间与来源缺口；正文、修订和新行按 `until` 当时已经可见的版本读取。`data_snapshot` 的范围证明取自每一页的固定供应商收据。

调用者：agent、host。在固定开发数据上实际调用原生 `Cerebro.optstrategy`，不实现另一套优化算法。

输入沿用 backtrader_backtest，另必需 `parameter_space:{参数名:[实际候选值]}`；最多 12 个参数、64 个组合、总计 200000 pass-bars。固定 parameters 被同名搜索向量覆盖。必须使用开发数据，holdout 单独用固定参数调用 backtrader_backtest。环境和代码要求不变。

输出：固定 strategy.result、rawResult、passes DataRef、optimizer 声明及各组 parameters/statistics/status。completed 只代表搜索计划完成；策略异常时 status=failed，已完成组保留，其余 not-completed，没有伪造收益。原生单进程运行，maxcpus=1，所有成本/浮点/无broker/非OS沙箱边界不变。选参目标、并列规则和独立验证由工作流先冻结。

## backtrader_operation

调用者：agent、host。`{operation_id}` 只读原生操作记录，返回原 status/result 或 not-found，不启动进程。恢复 unknown/running 先读此原收据；not-found 不证明一个不确定 dispatch 没有执行，不能自动换 ID 重发。

## backtrader_program_step

宿主用 `{instance_id,program_ref,adapter_digest,event,checkpoint?}` 对固定策略求值一次。事件含 `id,kind,asOf,payload?`，支持 timer、quote、bar_closed、semantic_event、data_update、model_result、order_update。指定运行环境后可用 `data` 和 `program_inputs` 传入新的固定行情或语义快照，后续事件沿用检查点里的引用。计算只读取当前时点可见的行、字段和数据修订。

策略在 `ctx.state` 保存跨事件状态。独立时钟触发时可用 `ctx.quote` 读取最近已观察的 bid、ask、asOf，也可把 `ctx.quote.ref` 交给模型。报价从 `sourceTimeMs` 起有效 5 秒；固定行情未提供来源时间时从 `observedAt` 起算。过期后 `ctx.quote` 为 `None`，旧报价通知不会触发回调。账户通过 `account` 传入并带有真实观测时间 `asOf`，`ctx.account.snapshot().complete` 说明是否有观察结果。外部模型请求会出现在 `modelRequests`，宿主按请求键记录调用，用 `{kind:"model_result",payload:{requestKey,choice,availableAt}}` 投递回答。失败、超时、过期和预算耗尽的回调可读取回退选项与原因，`usable` 为 `false`，引擎会阻止该回调发出交易意图。

该工具返回下一检查点、轨迹和意图。宿主按实例序列化输入，把检查点、事件 ID 与待处理意图在同一事务保存，然后处理券商回执。回放和在线模式都接受同一清单与模块函数。在线运行使用可信作者的 Python，模块全局变量不会写入检查点。

## backtrader_dispose
调用者：host。关闭插件自有资源。

输入：宿主生命周期输入 {}。

输出与状态：{closed:true}。

依赖入口：仅宿主卸载/关闭时调用。

副作用：plugin.session.close

边界与恢复：释放插件存储和自有会话/订阅；不删除已发布证据，不结束用户交易终端。
