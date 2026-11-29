# 统一样式

默认统一蓝灰无框编辑风排版：正文与大标题沿用柔和阅读体，表格、指标卡、坐标轴与控件使用清晰无衬线体并开启等宽数字，代码与数据明细使用等宽体，浅/深色主题跟随宿主自动切换。不选业务模板，不提交自由 CSS/HTML/JS。

- `report_styles` 返回默认 tokens、组件和保存样式。
- **两档密度**：默认 `comfortable`（适合深度研究与长文）；决策简报/盘中交易方案可通过 `style.custom.tokens.density="compact"` 启用紧凑间距（默认 `section_gap: 32`、`chart_height: 240`）。
- **受控定制**：用户明确要求调整时，`style.custom:{reason,tokens}` 可设置 `accent`/`context`/`accent_dark`/`context_dark`、`heading`（`serif`/`sans`）、`density`（`comfortable`/`compact`）、`body_size`、`content_width`、`section_gap`、`chart_height`、`columns`。自定义 `accent` 会通过 `color-mix()` 自动联动热力图色阶与多序列配色。
- `report_style_save` 更新带 `expected_version`；引用用 `style:{saved_id,saved_version}` 精确版本，不把后来样式套到历史报告。
- **语义色隔离**：涨跌/盈亏使用明确 `tone`（`auto` 仅接受数值，格式化字符串需显式 `positive`/`negative`/`neutral`），始终锁定红绿；回撤、净值和一般比较保持蓝灰。
