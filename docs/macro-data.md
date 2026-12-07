# 宏观数据与子 agent 配置

## 研究标的是 ETF，这决定了一切

QQQ 是纳斯达克 100 指数 ETF，**本身没有财报、没有管理层、没有内部人交易**。所以：

```text
对指数 ETF 无意义的数据         对指数 ETF 真正重要的数据
─────────────────────────       ─────────────────────────
statements（三表）              利率与收益率曲线
filings（10-K/10-Q）            Fed 政策路径
estimates（分析师预期）          通胀与就业硬数据
comps（可比公司）               波动率（VIX）
ownership（内部人/机构）         市场宽度与板块联动
screen（板块排名）              价格与技术面
```

## 四个数据源

| 来源 | 内容 | 密钥 |
|---|---|---|
| **长桥** | 报价、日线/分钟线、新闻 | 需 app key（已有） |
| **FRED** | 利率、通胀、就业、货币、VIX | **不需要** |
| **美国财政部** | 完整收益率曲线（1M–30Y） | **不需要** |
| **CNN** | 恐惧与贪婪指数（含 7 个分项） | **不需要，但非官方接口** |

FRED 的密钥坑：文档里的 `api.stlouisfed.org` 要注册 API key，但 **`fredgraph.csv` 导出不要**。

```bash
# 这样就能拿数据，不用注册
curl "https://fred.stlouisfed.org/graph/fredgraph.csv?id=VIXCLS"
```

## 恐惧与贪婪指数 ≠ VIX

| | CNN 恐惧贪婪 | VIX |
|---|---|---|
| 是什么 | 7 项加权的 0-100 合成情绪分 | 标普 500 未来 30 天隐含波动率 |
| 分项 | 股价动能、股价强度、市场宽度、看跌看涨比、VIX、垃圾债需求、避险需求 | 无 |
| 回答什么 | 钱往哪跑、人心偏哪边 | 预期波动多大 |
| 时效 | **实时**（当日有值） | FRED 滞后 1-2 天 |

**两者的背离本身就是结论。** 例（2026-12-07）：

```text
综合 39.5（恐惧）
  极度恐惧  股价动能 8.8、垃圾债需求 24.4   ← 趋势和信用在报警
  贪婪      市场宽度 58、避险需求 55.2       ← 但个股在涨、钱没跑去避险
```

指数害怕、个股不害怕 —— 单看 VIX 看不出来。

### 接口注意事项

```text
URL   production.dataviz.cnn.io/index/fearandgreed/graphdata
必须  完整浏览器头（UA + Accept + Referer + Origin），少一个回 "I'm a teapot"
必须  用 curl 而不是 fetch：bun 的 TLS 栈对该 CDN 随机 ECONNRESET
失败  明确报错，不静默降级、不用 VIX 顶替
```

**这是 CNN 页面自己调的接口，不是公开 API，随时可能变。** 代码里做成失败即报错，
回答里会明确写"本次没有拿到该指标"。

## 可读的序列

```text
利率      DGS2  DGS10  DGS30  （2/10/30 年期收益率）
曲线      T10Y2Y  T10Y3M      （期限利差，负值=倒挂）
政策利率  DFEDTARU  DFEDTARL  DFF
通胀      CPIAUCSL  CPILFESL  PCEPILFE
就业      PAYEMS  UNRATE
波动率    VIXCLS
情绪      FEAR_GREED（CNN 恐惧贪婪，含 7 分项）
货币      M2SL
```

**别名**（不必记序列代码）：

```text
VIX、恐慌指数、波动率指数  → VIXCLS
10Y、10年期、十年期        → DGS10
2Y、2年期、两年期          → DGS2
利差、期限利差             → T10Y2Y
非农、非农就业             → PAYEMS
失业率                     → UNRATE
CPI、通胀                  → CPIAUCSL
核心CPI / 核心PCE          → CPILFESL / PCEPILFE
联邦基金利率、政策利率、加息 → DFEDTARU
M2                         → M2SL
恐惧贪婪、情绪、fear greed   → FEAR_GREED
```

## 数据时效（必须知道）

| 序列 | 滞后 |
|---|---|
| 联邦基金利率 | **当日**（12-07 当天就有） |
| 国债收益率、VIX | 约 1–2 个交易日 |
| 非农、CPI、失业率 | 月末后数日，且**会被修订** |

**所以 VIX 有两个来源，各管一件事：**

```text
FRED VIXCLS  → 精确水平（18.46 就是 VIX 本体）
               但滞后 1-2 天
长桥 VIXY    → 当日方向（和 QQQ 同一时点可比）
               但是期货 ETF，有衰减，数值不能直接读
```

判断"恐慌处于什么水平"用前者，判断"今天恐慌在升还是在降"用后者。

## 三个子 agent

| Agent | 负责 | 工具 |
|---|---|---|
| **Macro Strategy** | 大环境：利率、通胀、就业、波动率怎么压在 QQQ 上 | macro_series, quote, price_history, news, article |
| **Quant Research** | 测量：多窗口收益、波动率、回撤、相关性、beta、技术指标 | quote, price_history, news + 本地计算工具 |
| **Risk Analysis** | 什么会让持仓亏：尾部风险、VaR、beta、集中度、事件风险 | quote, price_history, news + 本地计算工具 |

**Equity Research 已删除**：13 个工具里 12 个对 ETF 无意义。

## 改 agent 的流程

spec 是源头，generated 是编译产物，**改 spec 必须重新生成**：

```bash
vim specs/agents/macro.md      # 改提示词或工具表
npm run build:agents           # 重新生成 src/agents/builtin.generated.ts
```

**加载规则**：agent 声明的工具必须全部有数据源，缺一个就整个不加载。
这是有意设计——带残缺装备的 agent 产出比不产出更危险。

查看当前能加载哪些：

```bash
bun -e '
const { route } = await import("./src/data/router.ts");
// ... 见 docs 末尾的检查脚本
'
```

## 已知缺口

```text
✗ 分析师一致预期（EPS/营收预测）
✗ 期权隐含波动率曲面与偏斜
✗ MOVE 指数（债市波动率）
✗ CME FedWatch 加息概率
✗ ETF 资金流向
✗ 市场宽度（涨跌家数、新高新低）—— 仅能从 FEAR_GREED 的分项间接读
```

这些都会让判断更精确。其中 FedWatch 概率可以由联邦基金期货推算，但目前没有期货数据源。
