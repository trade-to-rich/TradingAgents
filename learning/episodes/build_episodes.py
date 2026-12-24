#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""QQQ 回撤事件参照系 · P1/P2 建库脚本（纯标准库，可复跑）

口径（2026-12-24 修订 v2 · 腿级分段）：
  · 数据：qqq_drivers/data/QQQ_adj_long_day.csv（前复权日线，1999-03-10 起）
  · 事件（腿级 / swing leg）：
      从局部高点（running peak）回撤 ≥ 8% 起一段；
      自最低点收盘反弹 ≥ 8% 即确认该段结束（confirm_date）；
      之后从「自低点以来的最高收盘」重新跟踪局部高点。
      ——不再要求「收盘收复前高」才结束：那会把 2000–02、2008、2022 里的多段大跌
        合并成一个巨段（如 2000–2015 一段包住了 2008），严重少算。
  · 连续段合并（merge_consecutive）：
      相邻两段若满足「第 2 段创了新低、且中间没有创新高（峰值不高于前段峰值）、
      且第 2 段起点在前段确认后 ≤20 个交易日内」，合并成同一事件：
      峰值取前段的，谷底取更深的，确认日取后段的。
  · 窗口：peak→trough（最高点到最低点，不含修复/确认时间）≤ 120 个交易日 → main；
    > 120 → long。是否重回前高另记 full_recovery_date（可能为空）。
  · 字段角色：
      shape（结果，代码算）
      pre_*（事前状态，T-1）   —— 事件起点之前可得的读数，才能用于「当时 vs 现在」对比
      outcome（窗口内结果）    —— VIX 峰值、信用利差峰值：只描述，不作条件变量
      event_type / attribution —— P3 软标签，本脚本留空，由人/模型标注
      nature / nature_source  —— 因素（下跌性质）的参考标签，见下
  · 因素（nature）标签：为支持「先分析当前核心因素、再检索同类历史事件」，
    从 qqq_drivers 既有资料回填，全部是软标签，可人工改：
      1) qqq_drivers/data/kb/episodes_v2.jsonl 的 nature：与本段窗口有重叠的
         非 noise 事件；命中多个不同 nature → 记 mixed（合并段内多机制）；
      2) config/episodes.yaml 的 ref_category 映射（无 kb 命中时）；
      3) 年代规则（报告六类情形的「时期级」归类），仅用于前两步都没有的段。
    nature_source 记录来源（kb_nature / kb_multi / ref_yaml / era_rule / 空）。

用法：
  python3 learning/episodes/build_episodes.py
"""
from __future__ import annotations

import csv
import json
import re
from bisect import bisect_right
from pathlib import Path

ROOT = Path("/Users/aurelzhong/quant")
PRICE_CSV = ROOT / "qqq_drivers/data/QQQ_adj_long_day.csv"
FRED_DIR = ROOT / "qqq_drivers/data/fred"
REF_YAML = ROOT / "qqq_drivers/config/episodes.yaml"
KB_JSONL = ROOT / "qqq_drivers/data/kb/episodes_v2.jsonl"
OUT_DIR = Path(__file__).resolve().parent

# 因素（nature）分类：对齐 qqq_drivers/config/episode_taxonomy.yaml（一段一个主性质，
# 多机制叠加记 mixed；求分位数只在同一 nature 内做，不跨性质合并）。
NATURES = ["policy_tighten", "trade_policy", "exogenous_shock", "bubble_unwind",
           "earnings_reset", "credit_event", "liquidity_shock", "mixed", "other"]
# yaml ref_category 的粗类 → nature（只在没有 kb 命中时兜底）
CAT_TO_NATURE = {"rate": "policy_tighten", "inflation": "policy_tighten",
                 "earnings": "earnings_reset", "credit": "credit_event",
                 "vol": "liquidity_shock", "event": "exogenous_shock"}
# 年代规则：仅给 kb 与 yaml 都覆盖不到的 10 段兜底（报告第 6 节：2000–2002 归盈利证伪）
ERA_RULES = [
    ("2000-03-01", "2002-12-31", "bubble_unwind"),
    ("2007-11-01", "2009-06-30", "credit_event"),
    ("2011-08-01", "2011-11-30", "credit_event"),
    ("2022-01-01", "2022-12-31", "policy_tighten"),
]

ENTRY_DD = 0.08          # 入选阈值：peak-to-trough ≥ 8%
REBOUND = 0.08           # 确认阈值：自低点收盘反弹 ≥ 8% 算一段结束
MAIN_MAX_DAYS = 120      # main：peak→trough ≤ 120 个交易日
NEG_BAND = (0.05, 0.08)  # 负样本对照：5%–8%
MERGE_GAP = 20           # 连续段合并：后段起点距前段确认 ≤ 20 个交易日


# ------------------------------------------------------------------ load
def load_prices():
    dates, closes = [], []
    with open(PRICE_CSV, newline="", encoding="utf-8") as f:
        rd = csv.reader(f)
        header = next(rd)
        di = header.index("dt")
        ci = header.index("close")
        for row in rd:
            dates.append(row[di][:10])
            closes.append(float(row[ci]))
    return dates, closes


def load_fred(name):
    """返回 (sorted_dates, values)；缺失值 '.' 跳过。

    注意：FRED 下载文件的第二列名有时是 VALUE，有时是序列名本身（如 DEXJPUS / BAA10Y），
    所以按列位置读，不按列名读。
    """
    ds, vs = [], []
    with open(FRED_DIR / f"{name}.csv", newline="", encoding="utf-8") as f:
        rd = csv.reader(f)
        next(rd, None)
        for row in rd:
            if len(row) < 2:
                continue
            v = (row[1] or "").strip()
            if not v or v == ".":
                continue
            ds.append(row[0][:10])
            vs.append(float(v))
    return ds, vs


class Series:
    def __init__(self, name):
        self.name = name
        self.ds, self.vs = load_fred(name)

    def asof(self, d: str):
        i = bisect_right(self.ds, d) - 1
        return self.vs[i] if i >= 0 else None


def r(x, nd=1):
    return None if x is None else round(x + 0.0, nd)


# ------------------------------------------------------------------ detect
def detect_legs(closes, threshold, rebound):
    """腿级分段：回撤 ≥ threshold 起一段；自低点收盘反弹 ≥ rebound 确认结束。"""
    legs = []
    n = len(closes)
    peak = 0
    i = 1
    while i < n:
        if closes[i] > closes[peak]:
            peak = i
        if closes[i] / closes[peak] - 1.0 <= -threshold:
            p = peak
            t = i
            j = i + 1
            while j < n and closes[j] < closes[t] * (1.0 + rebound):
                if closes[j] < closes[t]:
                    t = j
                j += 1
            confirmed = j < n
            legs.append({
                "peak": p, "trough": t,
                "confirm": j if confirmed else None,
                "end": j if confirmed else n - 1,
            })
            peak = max(range(t, (j if confirmed else n - 1) + 1), key=lambda k: closes[k])
            i = (j + 1) if confirmed else n
        else:
            i += 1
    return legs


def merge_consecutive(legs, closes, gapmax):
    """连续段合并：创新低 + 中间没创新高 + 间隔 ≤ gapmax 个交易日 → 同一事件。"""
    out = []
    for lg in legs:
        if out:
            prev = out[-1]
            prev_end = prev["confirm"] if prev["confirm"] is not None else prev["end"]
            gap = lg["peak"] - prev_end
            if (closes[lg["trough"]] < closes[prev["trough"]]
                    and closes[lg["peak"]] <= closes[prev["peak"]]
                    and gap <= gapmax):
                out[-1] = {
                    "peak": prev["peak"],
                    "trough": lg["trough"],
                    "confirm": lg["confirm"],
                    "end": lg["end"],
                }
                continue
        out.append(dict(lg))
    return out


def build_row(ep, dates, closes, S, refs):
    p, t, cf, end = ep["peak"], ep["trough"], ep["confirm"], ep["end"]
    peak_date, trough_date = dates[p], dates[t]
    peak_px, trough_px = closes[p], closes[t]
    dd = trough_px / peak_px - 1.0
    n = len(closes)

    # --- 单日最大跌幅（peak→end 窗口内）
    worst, worst_d = 0.0, ""
    for k in range(p + 1, end + 1):
        ch = closes[k] / closes[k - 1] - 1.0
        if ch < worst:
            worst, worst_d = ch, dates[k]

    # --- 二次探底：见底后先反弹 ≥3%，随后收盘再创新低（确认前）
    bounced, second = False, False
    for k in range(t + 1, end + 1):
        if closes[k] / closes[t] - 1.0 >= 0.03:
            bounced = True
        if bounced and closes[k] < closes[t]:
            second = True
            break

    d_trough = t - p
    d_confirm = (cf - t) if cf is not None else None
    d_peak_confirm = (cf - p) if cf is not None else None
    dclass = "main" if d_trough <= MAIN_MAX_DAYS else "long"

    # --- 是否曾经收复该段前高（可能很久以后，或没有）
    full_rec = None
    for k in range(t + 1, n):
        if closes[k] >= closes[p]:
            full_rec = k
            break

    # --- 事前状态：peak 前一个交易日（T-1）
    pre = p - 1
    pre_date = dates[pre]

    def qqq_ret(nb):
        return (closes[pre] / closes[pre - nb] - 1.0) if pre - nb >= 0 else None

    ma200 = (sum(closes[pre - 199: pre + 1]) / 200) if pre >= 199 else None
    dist_ma200 = (closes[pre] / ma200 - 1.0) if ma200 else None

    def m(name):
        return S[name].asof(pre_date)

    def chg_bp(name, nb=60):
        cur = m(name)
        if cur is None or pre - nb < 0:
            return None
        old = S[name].asof(dates[pre - nb])
        return (cur - old) * 100 if old is not None else None

    def chg_pct(name, nb=20):
        cur = m(name)
        if cur is None or pre - nb < 0:
            return None
        old = S[name].asof(dates[pre - nb])
        return (cur / old - 1.0) * 100 if old else None

    dgs10, dgs2 = m("DGS10"), m("DGS2")
    term = (dgs10 - dgs2) * 100 if (dgs10 is not None and dgs2 is not None) else None

    # --- 窗口内结果（只描述，不进条件对比）
    vix_peak, vix_pd, baa_peak = None, "", None
    for k in range(p, end + 1):
        v = S["VIXCLS"].asof(dates[k])
        if v is not None and (vix_peak is None or v > vix_peak):
            vix_peak, vix_pd = v, dates[k]
        b = S["BAA10Y"].asof(dates[k])
        if b is not None and (baa_peak is None or b > baa_peak):
            baa_peak = b
    baa_pre = m("BAA10Y")
    baa_widen = (baa_peak - baa_pre) * 100 if (baa_peak is not None and baa_pre is not None) else None

    # --- 既有参考标注（qqq_drivers/config/episodes.yaml，仅作参考，不是最终 P3 标签）
    drivers, cats = [], []
    for t0, drv, cat in refs:
        if peak_date <= t0 <= trough_date and drv not in drivers:
            drivers.append(drv)
            cats.append(cat)

    return {
        "id": f"leg-{peak_date}",
        "duration_class": dclass,
        "peak_date": peak_date,
        "peak_price": r(peak_px, 2),
        "trough_date": trough_date,
        "trough_price": r(trough_px, 2),
        "confirm_date": dates[cf] if cf is not None else "",
        "full_recovery_date": dates[full_rec] if full_rec is not None else "",
        "max_drawdown_pct": r(dd * 100, 1),
        "max_single_day_drop_pct": r(worst * 100, 1),
        "max_single_day_drop_date": worst_d,
        "days_peak_to_trough": d_trough,
        "days_trough_to_confirm": d_confirm if d_confirm is not None else "",
        "days_peak_to_confirm": d_peak_confirm if d_peak_confirm is not None else "",
        "had_second_leg": second,
        # 事前状态（T-1）
        "pre_ret_20d_pct": r(qqq_ret(20) * 100 if qqq_ret(20) is not None else None, 1),
        "pre_ret_60d_pct": r(qqq_ret(60) * 100 if qqq_ret(60) is not None else None, 1),
        "pre_dist_ma200_pct": r(dist_ma200 * 100 if dist_ma200 is not None else None, 1),
        "policy_rate_level": r(m("DFF"), 2),
        "policy_rate_chg60bp": r(chg_bp("DFF"), 1),
        "dgs10_level": r(dgs10, 2),
        "dgs10_chg60bp": r(chg_bp("DGS10"), 1),
        "dgs2_level": r(dgs2, 2),
        "dgs2_chg60bp": r(chg_bp("DGS2"), 1),
        "term_spread_10y2y_bp": r(term, 1),
        "real10_level": r(m("DFII10"), 2),
        "real10_chg60bp": r(chg_bp("DFII10"), 1),
        "breakeven10_level": r(m("T10YIE"), 2),
        "credit_baa10y_level": r(baa_pre, 2),
        "credit_baa10y_chg60bp": r(chg_bp("BAA10Y"), 1),
        "vix_pre_level": r(m("VIXCLS"), 1),
        "usdjpy_level": r(m("DEXJPUS"), 1),
        "usdjpy_chg20_pct": r(chg_pct("DEXJPUS", 20), 1),
        # 窗口内结果（描述用）
        "vix_peak": r(vix_peak, 1),
        "vix_peak_date": vix_pd,
        "credit_baa10y_peak": r(baa_peak, 2),
        "credit_baa10y_widen_bp": r(baa_widen, 1),
        # P3 软标签（留空待标注）
        "event_type": "",
        "occurrence": "",
        "attribution": "",
        "attribution_author": "",
        "written": "",
        # 参考（既有 kb 标注）
        "ref_driver": " / ".join(drivers),
        "ref_category": " / ".join(cats),
    }


def parse_refs():
    if not REF_YAML.exists():
        return []
    txt = REF_YAML.read_text(encoding="utf-8")
    out, t0, drv, cat = [], None, None, None
    for line in txt.splitlines():
        m = re.match(r"\s*-?\s*t0:\s*(\d{4}-\d{2}-\d{2})", line)
        if m:
            if t0:
                out.append((t0, drv or "", cat or ""))
            t0, drv, cat = m.group(1), None, None
            continue
        m = re.match(r"\s*driver:\s*(.+)", line)
        if m and t0:
            drv = m.group(1).strip()
        m = re.match(r"\s*category:\s*(.+)", line)
        if m and t0:
            cat = m.group(1).strip()
    if t0:
        out.append((t0, drv or "", cat or ""))
    return out


def load_kb_nature():
    """旧事件库（episodes_v2.jsonl）里的非 noise nature 段，按时间重叠继承。"""
    if not KB_JSONL.exists():
        return []
    out = []
    for line in KB_JSONL.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        item = json.loads(line)
        nat = item.get("nature")
        if nat not in NATURES:
            continue
        if nat == "noise" or not item.get("t0") or not item.get("trough"):
            continue
        out.append({"t0": item["t0"], "trough": item["trough"], "nature": nat})
    return out


def classify_nature(peak_date, trough_date, ref_category, kb):
    """给一段回撤打因素标签：kb 重叠 → yaml 粗类 → 年代规则；都没有留空。"""
    hits = sorted({k["nature"] for k in kb
                   if not (trough_date < k["t0"] or k["trough"] < peak_date)})
    if len(hits) == 1:
        return hits[0], "kb_nature"
    if len(hits) > 1:
        # 合并段内同时命中不同性质 → 按分类纪律记 mixed，不硬选一个
        return "mixed", "kb_multi"
    mapped = CAT_TO_NATURE.get((ref_category or "").strip())
    if mapped:
        return mapped, "ref_yaml"
    for lo, hi, nat in ERA_RULES:
        if lo <= peak_date <= hi:
            return nat, "era_rule"
    return "", ""


FIELDS = [
    "id", "duration_class", "peak_date", "peak_price", "trough_date", "trough_price",
    "confirm_date", "full_recovery_date",
    "max_drawdown_pct", "max_single_day_drop_pct", "max_single_day_drop_date",
    "days_peak_to_trough", "days_trough_to_confirm", "days_peak_to_confirm", "had_second_leg",
    "pre_ret_20d_pct", "pre_ret_60d_pct", "pre_dist_ma200_pct",
    "policy_rate_level", "policy_rate_chg60bp",
    "dgs10_level", "dgs10_chg60bp", "dgs2_level", "dgs2_chg60bp", "term_spread_10y2y_bp",
    "real10_level", "real10_chg60bp", "breakeven10_level",
    "credit_baa10y_level", "credit_baa10y_chg60bp",
    "vix_pre_level", "usdjpy_level", "usdjpy_chg20_pct",
    "vix_peak", "vix_peak_date", "credit_baa10y_peak", "credit_baa10y_widen_bp",
    "event_type", "occurrence", "attribution", "attribution_author", "written",
    "ref_driver", "ref_category", "nature", "nature_source",
]

NEG_FIELDS = ["id", "duration_class", "peak_date", "trough_date", "confirm_date",
              "max_drawdown_pct", "days_peak_to_trough", "max_single_day_drop_pct"]


def main():
    dates, closes = load_prices()
    S = {n: Series(n) for n in
         ["DFF", "DGS10", "DGS2", "DFII10", "T10YIE", "BAA10Y", "VIXCLS", "DEXJPUS"]}
    refs = parse_refs()

    # 主表：≥8%（先切腿，再合并连续新低段）
    raw = detect_legs(closes, ENTRY_DD, REBOUND)
    eps = merge_consecutive(raw, closes, MERGE_GAP)
    rows = [build_row(ep, dates, closes, S, refs) for ep in eps]
    kb_nature = load_kb_nature()
    for row in rows:
        row["nature"], row["nature_source"] = classify_nature(
            row["peak_date"], row["trough_date"], row["ref_category"], kb_nature)
    with open(OUT_DIR / "qqq_drawdown_episodes.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS)
        w.writeheader()
        w.writerows(rows)
    with open(OUT_DIR / "qqq_drawdown_episodes.jsonl", "w", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    # 负样本对照：5%–8%
    raw5 = detect_legs(closes, NEG_BAND[0], REBOUND)
    eps5 = merge_consecutive(raw5, closes, MERGE_GAP)
    negs = []
    for ep in eps5:
        dd = closes[ep["trough"]] / closes[ep["peak"]] - 1.0
        if -NEG_BAND[1] < dd <= -NEG_BAND[0]:
            p, t, cf = ep["peak"], ep["trough"], ep["confirm"]
            worst = min(closes[k] / closes[k - 1] - 1.0 for k in range(p + 1, ep["end"] + 1))
            negs.append({
                "id": f"neg-{dates[p]}",
                "duration_class": "main" if (t - p) <= MAIN_MAX_DAYS else "long",
                "peak_date": dates[p],
                "trough_date": dates[t],
                "confirm_date": dates[cf] if cf is not None else "",
                "max_drawdown_pct": r(dd * 100, 1),
                "days_peak_to_trough": t - p,
                "max_single_day_drop_pct": r(worst * 100, 1),
            })
    with open(OUT_DIR / "qqq_negatives_5to8.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=NEG_FIELDS)
        w.writeheader()
        w.writerows(negs)

    # ---- 摘要
    from collections import Counter
    cls = Counter(x["duration_class"] for x in rows)
    yr = Counter(x["peak_date"][:4] for x in rows)
    print(f"legs(≥8%): raw {len(raw)} -> merged {len(rows)}  {dict(cls)}")
    print(f"negatives(5–8%): {len(negs)}")
    print("按年:", dict(sorted(yr.items())))
    print("深度分布:",
          sum(1 for x in rows if x["max_drawdown_pct"] > -10), "条 8–10% |",
          sum(1 for x in rows if -20 < x["max_drawdown_pct"] <= -10), "条 10–20% |",
          sum(1 for x in rows if -30 < x["max_drawdown_pct"] <= -20), "条 20–30% |",
          sum(1 for x in rows if x["max_drawdown_pct"] <= -30), "条 ≥30%")
    labelled = sum(1 for x in rows if x["nature"])
    print(f"因素标签: {labelled}/{len(rows)} 有值，未标注 {len(rows) - labelled}；"
          f"来源 {dict(Counter(x['nature_source'] for x in rows))}")
    print("\n≥20% 的段:")
    for x in rows:
        if x["max_drawdown_pct"] <= -20:
            print(f"  {x['peak_date']} → {x['trough_date']}  {x['max_drawdown_pct']:>6}%  "
                  f"{x['days_peak_to_trough']:>3}td  {x['duration_class']}  {x['ref_driver']}")


if __name__ == "__main__":
    main()
