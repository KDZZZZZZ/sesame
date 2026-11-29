---
name: report-delivery
description: 发布、修订、检查和按需导出一个已组成的报告。
---

1. 用户指定位置时实际发布报告到该位置；只登记数据或在回复贴引用不算生成报告。单文件不另包同名文件夹。
   - **空间与目录**：`strategy` 专用于**可交易的策略报告**（可执行规则/SVL、回测与参数优化）；`research` 用于市场/宏观/事件研判、账户 IPS/委托书、探索性研究与交易复盘。路径按 `<项目或账户>/<主题>.html` 组织，禁止再建 `reports/` 套娃目录。
2. 先按 `visual-compose` 完成图文编辑，再一次 `components_show` 提交 `title`、`lead`、`highlights` 和有内容的正文。长输入先在任务工作区写 UTF-8 JSON，用 `report_prepare` 返回固定输入，不要散落裸 `.json` 到报告目录；`lead` 和 `highlights` 位于宿主发布请求的 `input` 内。
   - **首屏可读预算**：提交前把桌面端初次打开时整页可见文字控制在约 1500 单位，上限 3000（滚动后可见正文和表格均计入）。保留结论、关键数字和影响判断的条件；明细放进默认收起的 `details` 块（常规 ≤ 1–2 个，禁止把未编辑草稿塞进多个折叠框凑数），长表用 `page_size` 分页。超限时按 `report_check` 给出的目标缩减量一次精简调整。
3. **优先修订**：同主题/同日滚动更新沿用原 `artifact_id`、当前 `expected_revision` 与新 `operation_id`，保留固定数据和附件身份，不反复新建同名平铺文件。
4. **渲染与质量核对**：对返回的完整 `ref` 调用 `report_check`，核对当前修订的渲染状态、诊断及 `advisories` 质量提示（过度折叠、超长 `highlights`、过短 K 线等）；有实质问题时修订后复检。需导出时另执行宿主导出并确认实际文件。

完成时分别以实际回执为准（已发布、当前修订 `report_check` 通过、请求文件已导出），三者不可替代。历史固定 HTML 包可直接读取、检查、导出；重生成或改版时按当前规范统一编辑。细则见 `references/delivery.md`，具体报错修复见 `references/repair.md`。
