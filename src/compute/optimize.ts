// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 从历史日收益算出只做多的组合权重（供分析用）：最小方差、最大夏普、风险平价，
 * 以及有效前沿上的若干点。
 *
 * ── 约束 ──
 * 权重加起来为 1，不允许负权重（不做空），且每个不超过给定上限。
 * 风险平价的权重由「风险贡献相等」唯一决定，不受这个上限影响。
 *
 * ── 两个统计处理 ──
 * 1. 协方差做 Ledoit-Wolf 收缩（见下方 ledoitWolf）。
 *    为什么必须收缩：资产数一多，样本协方差就接近奇异，最小方差会给出极端权重
 *    （把 99% 押在一只票上），那是数值假象，不是投资结论。
 * 2. 预期收益直接用日均收益。
 *    所以只有「最大夏普」和「前沿」依赖它——最小方差和风险平价完全不用预期收益，
 *    这也是它们更稳的原因：预期收益是最不可靠的输入。
 *
 * ── 年化 ──
 * 均值乘年交易日数，协方差乘年交易日数。
 */
import { setImmediate } from "node:timers/promises";
import { OPTIMIZER } from "../contracts/limits.js";
import { covariance, sharedReturns, times, varianceShares } from "./portfolio.js";
import type { PriceSeries } from "./risk.js";
import { round } from "./series.js";

type Method = "min_variance" | "max_sharpe" | "risk_parity";

/** 优化器给出的一个组合：权重，以及在这些估计下它能得到什么（收益、波动、夏普）。 */
type Allocation = {
  weights: number[];
  /** 年化值，且是「样本内」的——用同一段历史估参数又在这段历史上评价，天然偏乐观。 */
  return: number;
  volatility: number;
  sharpe: number | null;
  /** 每个权重在「收缩后协方差」下占的风险比重。 */
  riskShares: number[];
};

/**
 * Ledoit-Wolf 收缩：把样本协方差朝「单位阵的某个倍数」拉一把，得到一个条件数更好的估计。
 * 出处：Ledoit 与 Wolf,《A well-conditioned estimator for large-dimensional covariance matrices》,
 * Journal of Multivariate Analysis, 2004。这里按论文给出的闭式解实现。
 *
 * 记号与公式：S 是中心化观测 x_k 的协方差（除以 n），m = tr(S)/p，
 * d² = ‖S − mI‖²/p，b² = min(d², Σ_k‖x_k x_k' − S‖²/(n²p))（都是 Frobenius 范数），
 * 最终估计 = (b²/d²)·mI + (1 − b²/d²)·S。
 *
 * 直觉：b²/d² 就是「往单位阵拉多少」。样本噪声大时这个比例大，估计更偏离原样本；
 * 样本充分时比例小，几乎等于原样本协方差。
 *
 * 这里的实现与 scikit-learn 的 ledoit_wolf 一致，便于对照验证。
 */
export function ledoitWolf(columns: readonly (readonly number[])[]): {
  sigma: number[][];
  shrinkage: number;
} {
  const p = columns.length;
  const n = columns[0]?.length ?? 0;
  const centred = columns.map((column) => {
    const mean = column.reduce((a, b) => a + b, 0) / n;
    return column.map((x) => x - mean);
  });
  const s = covariance(centred).map((row) => row.map((value) => (value * (n - 1)) / n));
  const m = s.reduce((sum, row, i) => sum + (row[i] as number), 0) / p;
  let d2 = 0;
  s.forEach((row, i) => {
    row.forEach((value, j) => {
      d2 += (value - (i === j ? m : 0)) ** 2;
    });
  });
  d2 /= p;
  let b2 = 0;
  for (let k = 0; k < n; k++) {
    for (let i = 0; i < p; i++) {
      for (let j = 0; j < p; j++) {
        const outer = (centred[i]?.[k] as number) * (centred[j]?.[k] as number);
        b2 += (outer - (s[i]?.[j] as number)) ** 2;
      }
    }
  }
  b2 = Math.min(d2, b2 / (n * n * p));
  const shrinkage = d2 === 0 ? 0 : b2 / d2;
  return {
    sigma: s.map((row, i) => row.map((value, j) => (1 - shrinkage) * value + (i === j ? shrinkage * m : 0))),
    shrinkage,
  };
}

/**
 * 把向量 v 投影到「带上限的单纯形」{w : Σw = 1, 0 ≤ w_i ≤ cap} 上（Wang 与 Lu，2015）。
 *
 * 做法：w_i = min(cap, max(0, v_i − τ))，其中 τ 取「使权重之和恰好为 1」的那个值。
 * 这个和随 τ 分段线性下降，折点落在 v_i 与 v_i − cap 处，所以在「跨过 1 的那两个折点之间」
 * 可以精确解出 τ，不必迭代逼近。
 *
 * 为什么用投影：优化过程会先算出一个「无约束或只有部分约束」的方向，
 * 投影负责把它拉回到合法权重上（非负、总和为 1、不超过上限），且落在合法集合里最接近原方向的位置。
 */
export function projectCapped(v: readonly number[], cap: number): number[] {
  const at = (tau: number) => v.map((x) => Math.min(cap, Math.max(0, x - tau)));
  const total = (tau: number) => at(tau).reduce((a, b) => a + b, 0);
  const breaks = [...new Set(v.flatMap((x) => [x, x - cap]))].sort((a, b) => a - b);
  for (let k = 1; k < breaks.length; k++) {
    const low = breaks[k - 1] as number;
    const high = breaks[k] as number;
    const above = total(low);
    const below = total(high);
    if (above >= 1 && below <= 1) {
      return at(above === below ? low : low + ((above - 1) / (above - below)) * (high - low));
    }
  }
  // 只有 cap 恰好等于 1/n 时，合法集合退化成一个点（所有资产等权），
  // 这时每个折点给出的和都一样，说明「上限把其他可能全排除了」。
  return v.map(() => cap);
}

/**
 * 在带上限的单纯形上精确最小化 w'Σw/2 − λ·μ'w，用原始积极集法
 * （Nocedal 与 Wright,《Numerical Optimization》第 2 版, 2006, 算法 16.3）。
 *
 * ── 思路 ──
 * 每个权重只有三种状态：自由、被顶在 0、被顶在上限。
 * 固定住被顶住的那些，对自由的那些解一个线性方程组就得到最优点；
 * 从当前点朝那个最优点走，走到第一个撞上的边界就停。
 * 此时检查被顶住那些的拉格朗日乘子：符号不对（说明它其实想离开边界）就放开它，
 * 一个都不需要放开时即为最优解。
 *
 * ── 为什么至少留一个自由权重 ──
 * 权重之和必须等于 1，这条约束需要一个变量来吸收。全部顶住的话，约束和边界就冲突了。
 *
 * ── start 参数 ──
 * 可以传一组可行权重（比如邻近 λ 的解），决定初始哪些被顶住。
 * 这在扫描有效前沿时非常有用：相邻 λ 的解很接近，热启动能省大量迭代。
 *
 * λ = 0 时退化为最小方差组合——因为不再关心收益。
 */
export function meanVariance(
  sigma: readonly (readonly number[])[],
  mu: readonly number[],
  lambda: number,
  cap: number,
  start?: readonly number[],
): number[] {
  const w = [
    ...(start ??
      projectCapped(
        sigma.map(() => 1 / sigma.length),
        cap,
      )),
  ];
  const held: Held[] = w.map((value) => (value <= 0 ? "low" : value >= cap ? "high" : "free"));
  if (!held.includes("free")) held[w.indexOf(Math.max(...w))] = "free";
  held.forEach((state, i) => {
    if (state !== "free") w[i] = state === "low" ? 0 : cap;
  });
  const scale = Math.max(...sigma.map((row, i) => row[i] as number), lambda * Math.max(...mu.map(Math.abs)));
  for (let iteration = 0; iteration < OPTIMIZER.activeSetIterations; iteration++) {
    const free = held.flatMap((state, i) => (state === "free" ? [i] : []));
    // 自由权重的无约束最优解：解 Σ_FF · x = b + ν·1。
    // b 由 λ·μ 和被顶住的权重贡献而来；ν 是为了让自由权重之和等于「1 减去被顶住的那些」。
    const left = 1 - w.reduce((sum, value, i) => (held[i] === "free" ? sum : sum + value), 0);
    const b = free.map(
      (i) =>
        lambda * (mu[i] as number) -
        (sigma[i] as number[]).reduce(
          (sum, value, j) => (held[j] === "free" ? sum : sum + value * (w[j] as number)),
          0,
        ),
    );
    const [ones, base] = solveSymmetric(
      free.map((i) => free.map((j) => (sigma[i] as number[])[j] as number)),
      [free.map(() => 1), b],
    ) as [number[], number[]];
    const nu = (left - base.reduce((a, c) => a + c, 0)) / ones.reduce((a, c) => a + c, 0);
    const target = base.map((value, k) => value + nu * (ones[k] as number));
    let step = 1;
    let blocking = -1;
    let rising = false;
    // 只剩一个自由权重时，它的值由「总和为 1」直接定死，不存在被边界挡住的问题。
    if (free.length > 1) {
      free.forEach((i, k) => {
        const move = (target[k] as number) - (w[i] as number);
        const room =
          move < 0 ? (w[i] as number) / -move : move > 0 ? (cap - (w[i] as number)) / move : Infinity;
        if (room < step) {
          step = room;
          blocking = i;
          rising = move > 0;
        }
      });
    }
    free.forEach((i, k) => {
      w[i] = (w[i] as number) + step * ((target[k] as number) - (w[i] as number));
    });
    if (blocking >= 0) {
      held[blocking] = rising ? "high" : "low";
      w[blocking] = rising ? cap : 0;
      continue;
    }
    // 在最优点处比较梯度：被顶住的权重在 ν 方向上的梯度，与自由权重共同的 ν 相比。
    // 若某个顶在 0 的权重「涨一点能降低目标函数」，或某个顶在上限的权重「跌一点能降低目标函数」，
    // 说明它本不该被顶住，放它自由。
    const gradient = times(sigma, w).map((g, i) => g - lambda * (mu[i] as number));
    let worst = -1;
    let most = OPTIMIZER.tolerance * scale;
    held.forEach((state, i) => {
      const pull =
        state === "low" ? nu - (gradient[i] as number) : state === "high" ? (gradient[i] as number) - nu : 0;
      if (pull > most) {
        most = pull;
        worst = i;
      }
    });
    if (worst < 0) return w;
    held[worst] = "free";
  }
  return w;
}

/** Whether a weight is free or held at a bound in the active-set method. */
type Held = "free" | "low" | "high";

/**
 * 对每个右端项分别解 A·x = b，A 对称半正定，用 Cholesky 分解。
 *
 * ── 零主元怎么办 ──
 * 当某些持仓的组合完全无方差时，A 会奇异，Cholesky 会碰到 0 附近的主元。
 * 处理办法：把它抬到「最大对角元的一个极小倍数」。
 * 这样解出来的不是唯一解，而是同样好的若干个解里的一个——不追求唯一，只求数值稳定。
 * 如果不抬，整个求解会直接失败；抬得太多又会扭曲结果，所以只抬极小的一点。
 */
function solveSymmetric(a: readonly (readonly number[])[], rhs: readonly (readonly number[])[]): number[][] {
  const n = a.length;
  const floor = OPTIMIZER.tolerance * Math.max(...a.map((row, i) => row[i] as number));
  const l = a.map(() => new Array<number>(n).fill(0));
  for (let j = 0; j < n; j++) {
    const lj = l[j] as number[];
    let pivot = (a[j] as number[])[j] as number;
    for (let k = 0; k < j; k++) pivot -= (lj[k] as number) ** 2;
    lj[j] = Math.sqrt(Math.max(pivot, floor));
    for (let i = j + 1; i < n; i++) {
      const li = l[i] as number[];
      let value = (a[i] as number[])[j] as number;
      for (let k = 0; k < j; k++) value -= (li[k] as number) * (lj[k] as number);
      li[j] = value / (lj[j] as number);
    }
  }
  return rhs.map((b) => {
    const y = new Array<number>(n).fill(0);
    for (let i = 0; i < n; i++) {
      let value = b[i] as number;
      for (let k = 0; k < i; k++) value -= ((l[i] as number[])[k] as number) * (y[k] as number);
      y[i] = value / ((l[i] as number[])[i] as number);
    }
    for (let i = n - 1; i >= 0; i--) {
      let value = y[i] as number;
      for (let k = i + 1; k < n; k++) value -= ((l[k] as number[])[i] as number) * (y[k] as number);
      y[i] = value / ((l[i] as number[])[i] as number);
    }
    return y;
  });
}

/** Whether two solutions hold the same weights at the same bounds, so the solutions between them are on one line. */
function sameHolding(a: readonly number[], b: readonly number[], cap: number): boolean {
  const state = (value: number) => (value <= 0 ? 0 : value >= cap ? 2 : 1);
  return a.every((value, i) => state(value) === state(b[i] as number));
}

/** The highest return under the cap: the largest means filled to the cap in turn. */
function maxReturn(mu: readonly number[], cap: number): number {
  let left = 1;
  let total = 0;
  for (const value of [...mu].sort((a, b) => b - a)) {
    const take = Math.min(cap, left);
    total += take * value;
    left -= take;
  }
  return total;
}

/** A solution of the mean-variance problem: its lambda, weights and return. */
type Solved = { lambda: number; weights: number[]; return: number };

/**
 * 带上限约束下的有效前沿，从最小方差组合（first，λ=0）到「上限允许的最高收益下的最小方差组合」（last）。
 *
 * 两个性质让它可以高效算出来：
 * 1. 解随 λ 分段线性变化。
 * 2. 收益随 λ 单调上升。
 * 所以末端位置可以用「每次翻倍 λ」的方式快速找到，不必先估一个范围。
 */
type Frontier = { first: Solved; last: Solved; solve(lambda: number, near: Solved): Solved };

async function frontierOf(
  sigma: readonly (readonly number[])[],
  mu: readonly number[],
  cap: number,
  signal?: AbortSignal,
): Promise<Frontier> {
  const solve = (lambda: number, near?: Solved): Solved => {
    const weights = meanVariance(sigma, mu, lambda, cap, near?.weights);
    return { lambda, weights, return: dot(weights, mu) };
  };
  const first = solve(0);
  const top = maxReturn(mu, cap);
  const spread = Math.max(...mu) - Math.min(...mu);
  let last = solve(spread > 0 ? 1 / spread : 1, first);
  for (let k = 0; k < OPTIMIZER.searchSteps && last.return < top - OPTIMIZER.endTolerance * spread; k++) {
    await pause(signal);
    last = solve(last.lambda * 2, last);
  }
  return { first, last, solve };
}

/** Whether the return rises from one solution to the next by more than rounding. */
function rises(a: Solved, b: Solved): boolean {
  return b.return - a.return > OPTIMIZER.endTolerance * (Math.abs(a.return) + Math.abs(b.return));
}

/** The point between two solutions on one line: weights and return at the fraction `t` from `a` to `b`. */
function between(a: Solved, b: Solved, t: number): Solved {
  return {
    lambda: a.lambda + t * (b.lambda - a.lambda),
    weights: a.weights.map((value, i) => value + t * ((b.weights[i] as number) - value)),
    return: a.return + t * (b.return - a.return),
  };
}

/**
 * 在前沿两端之间，求某个目标收益下的最小方差权重。
 *
 * 做法：对 λ 二分，直到「夹住目标的两个解在边界上顶住的权重完全相同」。
 * 此时这两个解之间的所有解都落在连接它们的直线上，于是目标点的权重可以在这条直线上精确求出，
 * 不必继续二分逼近。
 */
async function atReturn(
  line: Frontier,
  target: number,
  cap: number,
  signal?: AbortSignal,
): Promise<number[]> {
  let low = line.first;
  let high = line.last;
  for (let k = 0; k < OPTIMIZER.searchSteps && !sameHolding(low.weights, high.weights, cap); k++) {
    await pause(signal);
    const mid = line.solve((low.lambda + high.lambda) / 2, low);
    if (mid.return < target) low = mid;
    else high = mid;
  }
  return high.return > low.return
    ? between(low, high, (target - low.return) / (high.return - low.return)).weights
    : high.weights;
}

/**
 * 带上限约束下的最大夏普权重，也就是切点组合：前沿上使 (μ'w − rf) / √(w'Σw) 最大的那个点。
 * 前提是前沿确实有一段收益高于无风险利率。
 *
 * ── 怎么找 ──
 * 沿前沿这个比值只有一个峰，所以先用黄金分割搜索（Kiefer, Proc. AMS 1953）把 λ 收窄。
 * 当夹住峰值的两个解在边界上顶住的权重相同时，两点连线上的比值峰值可以用导数等于零直接求出闭式解；
 * 若闭式解确实落在那条线上，就用它。
 *
 * ── 什么时候返回 null ──
 * 当没有任何权重组合的收益高于无风险利率时：此时比值全为负，
 * 而「比值更高」在这个区域意味着波动更大，不代表更好——继续优化会得出荒谬结论，所以干脆不给。
 */
export async function maxSharpe(
  sigma: readonly (readonly number[])[],
  mu: readonly number[],
  riskFree: number,
  cap: number,
  signal?: AbortSignal,
): Promise<number[] | null> {
  const line = await frontierOf(sigma, mu, cap, signal);
  if (line.last.return <= riskFree) return null;
  const sharpe = (point: Solved) => (point.return - riskFree) / Math.sqrt(quadratic(sigma, point.weights));
  const ratio = (Math.sqrt(5) - 1) / 2;
  let low = 0;
  let high = line.last.lambda;
  let left = line.solve(high - ratio * (high - low), line.first);
  let right = line.solve(low + ratio * (high - low), left);
  const candidates = [line.first, line.last];
  for (let k = 0; k < OPTIMIZER.searchSteps && high - low > OPTIMIZER.tolerance * line.last.lambda; k++) {
    await pause(signal);
    if (right.lambda > left.lambda && sameHolding(left.weights, right.weights, cap)) {
      const peak = linePeak(sigma, left, right, riskFree);
      if (peak !== null && peak.lambda > low && peak.lambda < high) {
        const solved = line.solve(peak.lambda, left);
        if (
          sameHolding(solved.weights, left.weights, cap) &&
          sharpe(solved) >= Math.max(sharpe(left), sharpe(right))
        ) {
          candidates.push(solved);
          break;
        }
      }
    }
    // 越过前沿的高收益端之后，权重不再变化（上限锁死了），所以那里的并列要往峰值方向收窄，
    // 否则会停在一个「看起来一样、其实已经超出」的点上。
    if (rises(left, right) && sharpe(left) < sharpe(right)) {
      low = left.lambda;
      left = right;
      right = line.solve(low + ratio * (high - low), left);
    } else {
      high = right.lambda;
      right = left;
      left = line.solve(high - ratio * (high - low), right);
    }
  }
  candidates.push(left, right);
  return candidates.reduce((best, one) => (sharpe(one) > sharpe(best) ? one : best)).weights;
}

/**
 * 两个解之间的直线上，夏普比率在哪里取到峰值。
 *
 * 令 w(t) = a + t(b − a)，比值形如 (c0 + c1·t) / √(q0 + 2q1·t + q2·t²)，
 * 其导数零点可以直接解出闭式 t。收益沿这条线不上升时返回 null（没有峰值可言）。
 */
function linePeak(
  sigma: readonly (readonly number[])[],
  a: Solved,
  b: Solved,
  riskFree: number,
): Solved | null {
  const d = b.weights.map((value, i) => value - (a.weights[i] as number));
  const c0 = a.return - riskFree;
  const c1 = b.return - a.return;
  const q0 = quadratic(sigma, a.weights);
  const q1 = dot(a.weights, times(sigma, d));
  const q2 = quadratic(sigma, d);
  // 收益沿这条线不再变化时（前沿的末端就是这种情形），线上每一点的导数都是零，没有唯一峰值，
  // 所以不给结论。eak.
  if (!rises(a, b)) return null;
  const denominator = c1 * q1 - c0 * q2;
  return denominator === 0 ? null : between(a, b, (c0 * q1 - c1 * q0) / denominator);
}

/**
 * 沿前沿均匀取若干个目标收益，各求最小方差权重，两端都算在内。
 *
 * 如果前沿退化成一个点（或者两端收益相同，其实就是同一个点），就只给最小方差组合这一个。
 */
export async function frontier(
  sigma: readonly (readonly number[])[],
  mu: readonly number[],
  cap: number,
  points: number,
  signal?: AbortSignal,
): Promise<number[][]> {
  const line = await frontierOf(sigma, mu, cap, signal);
  const { first, last } = line;
  if (points < 2 || last.return - first.return <= OPTIMIZER.tolerance) return [first.weights];
  const inner: number[][] = [];
  for (let k = 1; k < points - 1; k++) {
    inner.push(
      await atReturn(line, first.return + (k / (points - 1)) * (last.return - first.return), cap, signal),
    );
  }
  return [first.weights, ...inner, last.weights];
}

/** Lets the event loop run between bounded steps of a solve, and stops the solve once `signal` aborts. */
function pause(signal?: AbortSignal): Promise<void> {
  return setImmediate(undefined, signal ? { signal } : {});
}

/**
 * 风险平价：让每个持仓的风险贡献 w_i(Σw)_i 都相等，只做多
 * （Maillard、Roncalli、Teiletche, J. Portfolio Management 2010）。
 *
 * 用循环坐标下降求解（Griveau-Billion、Richard、Roncalli, 2013）：
 * 依次对每个 y_i 解一元二次方程 Σ_ii·y_i² + c_i·y_i − 1/n = 0，
 * 其中 c_i 是 Σ 第 i 行与 y 的内积；最后把 y 归一化成权重。
 *
 * ── 为什么用坐标下降而不是通用优化器 ──
 * 这个问题有解析的单变量解，逐个坐标更新比通用求解器快一个量级，
 * 而且不需要调步长、不需要判断收敛阈值。
 *
 * ── 什么时候返回 null ──
 * 收敛之后的权重若不能让所有持仓的风险占比相等（方差还大于 0），就返回 null。
 * 典型情形：某些持仓的组合几乎没有方差，下降过程卡住了。
 * 这时给一组「看起来平等、其实不平等」的权重比不给更糟。
 */
export function riskParity(sigma: readonly (readonly number[])[]): number[] | null {
  const n = sigma.length;
  const y = sigma.map((row, i) => 1 / Math.sqrt(row[i] as number));
  for (let sweep = 0; sweep < OPTIMIZER.riskParitySweeps; sweep++) {
    let moved = 0;
    for (let i = 0; i < n; i++) {
      const row = sigma[i] as number[];
      const own = row[i] as number;
      const c = row.reduce((sum, value, j) => (j === i ? sum : sum + value * (y[j] as number)), 0);
      const next = (-c + Math.sqrt(c * c + (4 * own) / n)) / (2 * own);
      moved = Math.max(moved, Math.abs(next - (y[i] as number)) / next);
      y[i] = next;
    }
    if (moved <= OPTIMIZER.tolerance) break;
  }
  const total = y.reduce((a, b) => a + b, 0);
  const weights = y.map((value) => value / total);
  const shares = varianceShares(sigma, weights);
  const equal =
    shares.length > 0 && shares.every((share) => Math.abs(share - 1 / n) <= OPTIMIZER.shareTolerance);
  return equal ? weights : null;
}

/** What the weights give under the estimates, annualized by `perYear`. */
function allocation(
  weights: readonly number[],
  sigma: readonly (readonly number[])[],
  mu: readonly number[],
  riskFree: number,
  perYear: number,
): Allocation {
  const annualReturn = dot(weights, mu) * perYear;
  const volatility = Math.sqrt(quadratic(sigma, weights) * perYear);
  return {
    weights: [...weights],
    return: annualReturn,
    volatility,
    sharpe: volatility > 0 ? (annualReturn - riskFree * perYear) / volatility : null,
    riskShares: varianceShares(sigma, weights),
  };
}

/** A portfolio as a result states it: weights by holding, and annualized figures in percent. */
export type Point = {
  /** Weights as solved, unrounded; a share of risk is null when the portfolio has no variance. */
  weights: { label: string; weight: number; risk_share_pct: number | null }[];
  return_pct: number;
  volatility_pct: number;
  sharpe: number | null;
};

export type Optimization = {
  method: Method;
  from: string;
  to: string;
  /** Daily returns the estimates come from. */
  returns: number;
  sessions_per_year: number;
  /** The Ledoit-Wolf shrinkage intensity, from 0 (the sample covariance) to 1 (a multiple of the identity). */
  shrinkage: number;
  max_weight: number | null;
  portfolio: Point;
  /**
   * 从最小方差组合到上限允许的最高收益（退化时只有一个点：最小方差组合本身）。
   * 只有均值-方差类方法有这个字段（风险平价没有前沿概念）。
   */
  frontier: Point[];
  notes: string[];
};

/**
 * 按指定方法给出一组序列的权重，并附前沿上的若干点；只用它们共同拥有的那些日期。
 *
 * 为什么计算过程要主动让出事件循环：这里的迭代可能跑几秒，
 * 不让出的话终端会像卡死一样（连 Ctrl+C 都反应不过来）。
 * 每一步之后让一次，signal 一取消就停。
 */
export async function optimizeOf(
  series: readonly PriceSeries[],
  options: {
    method: Method;
    maxWeight?: number;
    riskFreePct?: number;
    frontierPoints?: number;
    signal?: AbortSignal;
  },
): Promise<Optimization | { error: string }> {
  const n = series.length;
  const cap = options.maxWeight ?? 1;
  if (options.method !== "risk_parity" && cap * n < 1 - OPTIMIZER.tolerance) {
    return {
      error: `a max_weight of ${cap} across ${n} holdings cannot reach a total of 1; the smallest cap for ${n} holdings is ${round(1 / n, 4)}`,
    };
  }
  const returns = sharedReturns(series);
  if ("error" in returns) return returns;
  const { columns, dates, perYear, labels } = returns;
  const still = columns.findIndex((column) => column.every((r) => r === column[0]));
  if (still >= 0)
    return { error: `${labels[still]} does not move over these dates, so its risk is not defined` };
  const { sigma, shrinkage } = ledoitWolf(columns);
  const mu = columns.map((column) => column.reduce((a, b) => a + b, 0) / column.length);
  const riskFree = (options.riskFreePct ?? 0) / 100 / perYear;
  const notes: string[] = [];
  if (options.maxWeight !== undefined && options.method === "risk_parity") {
    notes.push(
      "risk parity's weights follow from the risk contributions alone; max_weight does not apply to them",
    );
  }

  let weights: number[];
  if (options.method === "min_variance") weights = meanVariance(sigma, mu, 0, cap);
  else if (options.method === "risk_parity") {
    const parity = riskParity(sigma);
    if (!parity) {
      return {
        error:
          "risk parity did not reach equal shares of risk over these dates: a mix of the holdings has little or no variance; min_variance gives that mix",
      };
    }
    weights = parity;
  } else {
    const best = await maxSharpe(sigma, mu, riskFree, cap, options.signal);
    if (!best) {
      return {
        error:
          "no long-only weights earn more than the risk-free rate over these dates; max_sharpe ranks only weights that do (below it, a higher Sharpe ratio favours more volatility). min_variance and risk_parity need no return estimate",
      };
    }
    weights = best;
  }
  const point = (w: readonly number[]): Point => {
    const figures = allocation(w, sigma, mu, riskFree, perYear);
    return {
      weights: labels.map((label, i) => ({
        label,
        weight: w[i] as number,
        risk_share_pct: figures.riskShares.length ? round((figures.riskShares[i] as number) * 100) : null,
      })),
      return_pct: round(figures.return * 100),
      volatility_pct: round(figures.volatility * 100),
      sharpe: figures.sharpe === null ? null : round(figures.sharpe, 3),
    };
  };
  const points = options.method === "risk_parity" ? 0 : (options.frontierPoints ?? 0);
  if (options.method !== "risk_parity") {
    notes.push(
      "expected returns are the mean daily returns of this window, which are noisy estimates: max_sharpe and the frontier move with them, while min_variance and risk_parity use no return estimate",
    );
  }
  return {
    method: options.method,
    from: dates[0] as string,
    to: dates.at(-1) as string,
    returns: dates.length - 1,
    sessions_per_year: perYear,
    shrinkage: round(shrinkage, 4),
    max_weight: options.maxWeight ?? null,
    portfolio: point(weights),
    frontier: points >= 1 ? (await frontier(sigma, mu, cap, points, options.signal)).map(point) : [],
    notes,
  };
}

function dot(a: readonly number[], b: readonly number[]): number {
  return a.reduce((sum, value, i) => sum + value * (b[i] as number), 0);
}

function quadratic(sigma: readonly (readonly number[])[], w: readonly number[]): number {
  return dot(w, times(sigma, w));
}
