# 来源、许可与改造范围

上游由 bbfamily / 阿布及贡献者维护。各研究主题以 2026-10-13 核对的固定提交 `d602d847677e4c2b77b0a122df30816ea68b5710` 为依据。[bbfamily/abu](https://github.com/bbfamily/abu/tree/d602d847677e4c2b77b0a122df30816ea68b5710) · [上游 GPL v3](https://github.com/bbfamily/abu/blob/d602d847677e4c2b77b0a122df30816ea68b5710/LICENSE)

| 本包实现 | 上游主题源码 | 方法与差异 |
| --- | --- | --- |
| `scripts/ml-features.mjs` | [abupy/TradeBu](https://github.com/bbfamily/abu/tree/d602d847677e4c2b77b0a122df30816ea68b5710/abupy/TradeBu) | [交易特征基线](skills/abu-ml/references/ml-features-method.md) |
| `scripts/model-lab.mjs` | [abupy/MLBu](https://github.com/bbfamily/abu/tree/d602d847677e4c2b77b0a122df30816ea68b5710/abupy/MLBu) | [轻量模型基线](skills/abu-ml/references/model-lab-method.md) |
| `scripts/trade-judges.mjs` | [abupy/UmpBu](https://github.com/bbfamily/abu/tree/d602d847677e4c2b77b0a122df30816ea68b5710/abupy/UmpBu) | [历史交易裁判基线](skills/abu-ml/references/trade-judges-method.md) |

Sesame contributors 将这些主题独立实现为无额外依赖的 Node.js 研究基线。本包收编原 Sesame 算法、合成算例与回归用例，保留全部上游归属。具体公式、替换与适用边界见表中各方法说明。原 ABU 框架与 abuquant.com 的产品由各自维护者提供。

原生工具只计算本次给定的证据并登记输入与结果。CLI 以当前用户权限读取指定文件，独占创建输出。随包样本均为人工合成。安装和计算无需网络、账户或模型服务。

本包源代码及修改以 GPL-3.0-only 发布，保留上游署名及贡献者许可声明。上游作者未为本包背书。独立应用与回测引擎适用各自的许可。[GPL v3 全文](LICENSE)
