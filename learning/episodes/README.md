# QQQ 回撤事件参照系 · 数据集（P1/P2）

对应设计草案：`learning/事件参照系设计.md`（8.2 的 P1 候选集、P2 同期状态）。
本目录是**离线静态数据集**；P3 软标签里的 `event_type` / `occurrence` / `attribution` 仍留空待标注，**`nature`（因素/下跌性质）已回填初稿 60/61 条**（软标签，来源见下）。运行时只读检索已由 TradingAgents 的 `recall_episodes` 工具挂载（`src/tools/episodes.ts`），**先给当前核心因素、再按因素检索同类历史段**，说明见文末「运行时工具」。

## 文件

| 文件 | 内容 |
| --- | --- |
| `build_episodes.py` | 建库脚本，纯标准库，可复跑 |
| `qqq_drawdown_episodes.csv` | 主表：≥8% 回撤段，**61 条**（main 58 / long 3；原始腿 85 段合并后） |
| `qqq_drawdown_episodes.jsonl` | 同主表，JSONL 便于后续工具读 |
| `qqq_negatives_5to8.csv` | 负样本对照：5%–8% 回撤段，**34 条** |

数据来源（只读，不改源文件）：
- 价格：`qqq_drivers/data/QQQ_adj_long_day.csv`（前复权日线，1999-03-10 → 2026-11-25，6973 根）
- 宏观：`qqq_drivers/data/fred/*.csv`（DFF、DGS2、DGS10、DFII10、T10YIE、BAA10Y、VIXCLS、DEXJPUS）
- 参考标注（非最终标签）：`qqq_drivers/config/episodes.yaml` → `ref_driver` / `ref_category`
- 因素标签来源：`qqq_drivers/data/kb/episodes_v2.jsonl` 的 `nature`（旧事件库，按时间重叠）、`episodes.yaml` 的 `ref_category` 映射、年代规则（报告第 6 节的「时期级」归类）

## 口径（v2 · 腿级分段）

- **事件（腿 / swing leg）**：收盘价从局部高点（running peak）回撤 **≥ 8%** 起一段；
  自最低点收盘**反弹 ≥ 8%** 即确认结束（`confirm_date`）；之后从「自低点以来的最高收盘」重新跟踪局部高点。
- 为什么不用「收盘收复前高」当结束条件：那会把 2000–02、2008、2022 里的十几段大跌合并成少数巨段
  （2000-03 到 2015-02 一巨段包住整个 2008），只剩 23 段，严重少算。
- **连续段合并**：相邻两段若满足 ① 第 2 段创了新低（谷底低于前段谷底）、② 中间没有创新高（峰值不高于前段峰值）、
  ③ 第 2 段起点在前段确认后 ≤ 20 个交易日（`MERGE_GAP`），合并成同一事件：峰值取前段的、谷底取更深的、确认日取后段的。
  原始腿 85 段 → 合并后 **61 条**。
- **时间窗（交易日）**：`peak→trough`（最高点到最低点，**不含反弹/修复时间**）`≤ 120` → `main`；`> 120` → `long`。
- `full_recovery_date`：该段之后首次收复本段前高的日期（可能为空；不是分段依据）。
- **事前状态**（`pre_*`）：取 `peak_date` 前 1 个交易日（T-1）的值；60 日变化 = T-1 与 60 个交易日前之差（收益率类为 bp）。
- 可调常量（脚本顶部）：`ENTRY_DD=0.08`、`REBOUND=0.08`、`MAIN_MAX_DAYS=120`、`MERGE_GAP=20`。

## 字段（按时间角色分组）

### 身份 / 形状（硬字段，代码算）

`id`（`leg-<peak_date>`）、`duration_class`、`peak_date`、`peak_price`、`trough_date`、`trough_price`、
`confirm_date`、`full_recovery_date`、`max_drawdown_pct`、`max_single_day_drop_pct`、`max_single_day_drop_date`、
`days_peak_to_trough`、`days_trough_to_confirm`、`days_peak_to_confirm`、`had_second_leg`

### 事前状态（可作「当时 vs 现在」的条件变量）

| 字段 | 含义 |
| --- | --- |
| `pre_ret_20d_pct` / `pre_ret_60d_pct` | QQQ 在 T-1 往前 20 / 60 个交易日收益（%） |
| `pre_dist_ma200_pct` | T-1 收盘相对 200 日均线偏离（%） |
| `policy_rate_level` / `policy_rate_chg60bp` | 有效联邦基金利率 DFF 水平与 60 日变化（bp） |
| `dgs10_level` / `dgs10_chg60bp` | 10Y 美债收益率与 60 日变化（bp） |
| `dgs2_level` / `dgs2_chg60bp` | 2Y 美债收益率与 60 日变化（bp） |
| `term_spread_10y2y_bp` | 10Y−2Y 期限利差（bp，负值 = 倒挂） |
| `real10_level` / `real10_chg60bp` | 10Y 实际利率 DFII10（2003 起；之前为空） |
| `breakeven10_level` | 10Y 盈亏平衡通胀 T10YIE（2003 起） |
| `credit_baa10y_level` / `credit_baa10y_chg60bp` | BAA10Y 信用利差水平与 60 日变化（bp） |
| `vix_pre_level` | T-1 的 VIX 收盘 |
| `usdjpy_level` / `usdjpy_chg20_pct` | 美元兑日元水平与 20 日变化（%） |

### 窗口内结果（只描述，不进条件对比）

`vix_peak` / `vix_peak_date`、`credit_baa10y_peak` / `credit_baa10y_widen_bp`

### 因素标签（`nature` / `nature_source`，软标签初稿）

对齐 `qqq_drivers/config/episode_taxonomy.yaml` 的 9 类：`policy_tighten`、`trade_policy`、`exogenous_shock`、
`bubble_unwind`、`earnings_reset`、`credit_event`、`liquidity_shock`、`mixed`、`other`。

- **一段一个 nature**；合并段内同时命中多个不同 nature 记 `mixed`（不硬选一个）。
- `nature_source` 记录来源：`kb_nature`（旧库重叠，48）、`kb_multi`（重叠多性质→mixed，1）、
  `ref_yaml`（yaml 粗类映射，2）、`era_rule`（年代规则兜底，9）、空（1，`leg-2020-10-12`）。
- **都是软标签，不是 point-in-time 核验过的因果**；按分类纪律，分位数只在同一 nature 内算、不跨性质合并，
  并发只来自 `mixed` 实例、不由单因相加。
- 分布：`policy_tighten` 17、`bubble_unwind` 14、`credit_event` 12、`exogenous_shock` 8、
  `earnings_reset` 4、`trade_policy` 3、`liquidity_shock` 1、`mixed` 1、未标注 1。

### 其余 P3 软标签（留空待标注）

`event_type`、`occurrence`、`attribution`、`attribution_author`、`written`

### 参考列

`ref_driver` / `ref_category`：来自 `qqq_drivers/config/episodes.yaml` 的既有标注（按 t0 落在 [peak, trough] 内匹配），
**仅作参考，不是最终 P3 标签**；匹配不到的留空。

## 结果概况

- 61 段（原始腿 85 段合并后）：按年 1999(4) 2000(8) 2001(7) 2002(2) 2004(4) 2006(1) 2007(2) 2008(2)
  2009(2) 2010(2) 2011(5) 2012(2) 2014(1) 2015(2) 2018(3) 2019(1) 2020(3) 2021(2) 2022(2) 2023(1)
  2024(1) 2025(2) 2026(2)
- 深度分布：8–10% 15 条、10–20% 32 条、20–30% 7 条、≥30% 7 条；最深 2001-12-06 → 2002-10-09（-53.3%）
- `long` 3 条：2001-12-06（-53.3%，211td）、2006-01-11（-17.3%，132td）、2021-11-19（-32.7%，143td）
- 未确认（`confirm_date` 为空）1 条：2026-10-06 起的一段（数据截至 2026-11-25）

## 已知缺口 / 数据限制

- **信用利差用 BAA10Y**：本地 `BAMLH0A0HYM2` 只有 2023-11 起，无法覆盖 20 年，所以主表用 BAA10Y（1986 起）。
- **`real10` / `breakeven10` 自 2003 起**：之前留空（「不可得」不填 0）；1999 年初的 60 日变化为空。
- **反弹阈值 8% 与合并间隔 20 日是口径选择**：`REBOUND` 改 6% / 10% 原始腿为 102 / 70 段；改大 `MERGE_GAP` 会更少（≥60 仅少 1 段）。
- 事件之间的先后关系（`occurrence`）需要 P3 标注；本表不自动填。
- **因素标签是软标签且有覆盖缺口**：60/61 有值（`leg-2020-10-12` 未标注）；其中 9 条来自年代规则兜底（`era_rule`），
  属「时期级」归类，粒度比逐段归因粗；旧库与 yaml 冲突时以旧库 `nature` 为准。
- **`had_second_leg` 恒为 `False`（待重新定义）**：计算窗口在确认日截止，而谷底 `t` 本来就是该窗口的最低点，`closes[k] < closes[t]` 不可能成立；所以 `recall_episodes` 不输出该字段。要恢复它需另定口径（例如确认后 N 个交易日内是否再创新低）。

## 重跑

```bash
python3 learning/episodes/build_episodes.py
```

## 运行时工具

- **工具**：`src/tools/episodes.ts` → `recall_episodes`（`kind: "compute"`，注册在 `src/tools/catalog.ts` 的 `computeTools()`，主 agent 与子 agent 都在 core 里拿到）。
  - 输入：**`factors`（先识别的当前核心因素，1–4 个 nature；未传会被拒绝，避免只按跌幅检索）**、`drawdown_pct`（当前自高点回撤，正数百分比）、可选 `days_since_peak`、`window_class`（all/main/long）、`episode_id`（展开单条）、`limit`（默认 8）。
  - 输出：① 同因参照：每个因素的历史被标注段数 N、其中达到当前深度的段数（历史占比，非概率）、该因素全历史的形状分布与就近个案；② 多因素时只从 `mixed` 段给并发参照，不把单因中位数相加；③ 全部因素的形状参照（仅作背景，不是同因）；④ 事前状态中位数与覆盖数；⑤ 因素标签覆盖（60/61）与不可得项；低于 8% 时附 5–8% 负样本计数。
  - 数据路径：默认读本目录 CSV（`src/tools` 与 `dist/tools` 都向上一级到仓库根）；可用 `TRADINGAGENTS_EPISODES_CSV` 覆盖。本地静态数据，provenance 不设 `syncs`。
  - 硬约束写在代码里：N 必须随分布出现、N<5 写小样本提示、不可得写 not available 并给 coverage、P3 缺失与「不推算并发」固定说明、不输出预测。
- **Skill**：`specs/skills/drawdown-reference/SKILL.md`（改名或新增后跑 `npx bun scripts/build-agents.ts` 重新生成 `src/agents/builtin.generated.ts`）。
- **测试**：`tests/tools/episodes.test.ts`。
