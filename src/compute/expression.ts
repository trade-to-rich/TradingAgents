// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 对数字与序列做算术，让模型「算」而不是「心算」。
 *
 * 只有一个小型的递归下降求值器，支持的语法就这些：
 * 数字、具名值、+ - * / ^、一元负号、括号、列表（`[a/b, c/d]` 一次算多个）、
 * 下标（`closes[-1]` 从末尾数）、切片（`closes[-20:]`，与 Python 一致）、以及一组固定函数。
 *
 * ── 「什么都不执行」是核心性质 ──
 * 表达式只能组合它拿到的值，没有变量赋值、没有循环、不能调外部东西。
 * 所以它虽然是「代码」，但没有副作用，也不构成注入面。
 * 这条性质如果被破坏（比如加了赋值或函数定义），整个安全模型就不成立了。
 *
 * ── 为什么让模型用它而不是心算 ──
 * 模型算 250 个数的平均值会错，而且错得很自信。工具算就是精确的，
 * 而且结果会被记账、可引用、可复核。
 */

/** A number, or a series whose missing values (null) functions leave out and indexing reports. */
export type Value = number | readonly (number | null)[];

type Token =
  | { kind: "number"; value: number }
  | { kind: "name"; value: string }
  | { kind: "op"; value: string };

class ExpressionError extends Error {}

/** The names series were given under, for messages about them. */
const named = new WeakMap<readonly (number | null)[], string>();

const FUNCTIONS: Record<string, (args: Value[]) => Value> = {
  abs: one(Math.abs),
  sqrt: one(Math.sqrt),
  ln: one(Math.log),
  log: one(Math.log10),
  exp: one(Math.exp),
  round: (args) => {
    const [x, digits = 0] = scalars("round", args, 1, 2) as [number, number?];
    const scale = 10 ** digits;
    return Math.round(x * scale) / scale;
  },
  pct_change: (args) => {
    // 两种写法：pct_change(from, to) 给一个百分数；pct_change(series) 给整条序列的逐期变化。
    // 后者是模型很自然地会写的（pandas 习惯），也是算波动率等指标的常用前置。
    const only = args[0];
    if (args.length === 1 && only !== undefined && typeof only !== "number") {
      const out: (number | null)[] = [];
      for (let i = 1; i < only.length; i++) {
        const from = only[i - 1];
        const to = only[i];
        out.push(
          from === null || to === null || from === undefined || to === undefined || from === 0
            ? null
            : (to / from - 1) * 100,
        );
      }
      if (!out.length) throw new ExpressionError("pct_change needs a series of at least 2 values");
      return out;
    }
    const [from, to] = scalars("pct_change", args, 2, 2) as [number, number];
    if (from === 0) throw new ExpressionError("pct_change: division by zero (the first value is 0)");
    return (to / from - 1) * 100;
  },
  argmax: (args) => indexOfExtreme("argmax", args, 1),
  argmin: (args) => indexOfExtreme("argmin", args, -1),
  min: (args) => Math.min(...flat("min", args)),
  max: (args) => Math.max(...flat("max", args)),
  sum: (args) => flat("sum", args).reduce((a, b) => a + b, 0),
  mean: (args) => {
    const xs = flat("mean", args);
    return xs.reduce((a, b) => a + b, 0) / xs.length;
  },
  stdev: (args) => {
    const xs = flat("stdev", args);
    if (xs.length < 2) throw new ExpressionError("stdev needs at least 2 values");
    return Math.sqrt(sampleVariance(xs));
  },
  var: (args) => {
    const xs = flat("var", args);
    if (xs.length < 2) throw new ExpressionError("var needs at least 2 values");
    return sampleVariance(xs);
  },
  median: (args) => quantile(flat("median", args), 0.5),
  percentile: (args) => {
    const p = args.at(-1);
    if (args.length < 2 || typeof p !== "number")
      throw new ExpressionError("percentile takes the values and then p, such as percentile(closes, 90)");
    if (p < 0 || p > 100) throw new ExpressionError(`percentile: p is from 0 to 100, not ${p}`);
    return quantile(flat("percentile", args.slice(0, -1)), p / 100);
  },
  skew: (args) => {
    const xs = flat("skew", args);
    const n = xs.length;
    if (n < 3) throw new ExpressionError("skew needs at least 3 values");
    return (n / ((n - 1) * (n - 2))) * standardizedSum(xs, 3);
  },
  kurt: (args) => {
    const xs = flat("kurt", args);
    const n = xs.length;
    if (n < 4) throw new ExpressionError("kurt needs at least 4 values");
    return (
      ((n * (n + 1)) / ((n - 1) * (n - 2) * (n - 3))) * standardizedSum(xs, 4) -
      (3 * (n - 1) ** 2) / ((n - 2) * (n - 3))
    );
  },
  count: (args) => flat("count", args).length,
  first: (args) => series("first", args)[0] as number,
  last: (args) => series("last", args).at(-1) as number,
};

/**
 * 在 `values` 上求 `expression` 的值；算不出来就返回错在哪。
 * 返回值可能是一个数，也可能是一组数（表达式写成列表，或输入本身是序列）。
 *
 * 绝不抛异常：表达式写错是最常见的情况，要拿到「错在哪」的信息交给模型，
 * 而不是让一次工具调用崩掉。
 */
export function evaluate(
  expression: string,
  values: Readonly<Record<string, Value>>,
): { value: Value } | { error: string } {
  try {
    const parser = new Parser(tokenize(expression), values);
    const value = parser.expression();
    parser.end();
    return { value: typeof value === "number" ? finite(value) : value };
  } catch (error) {
    if (error instanceof ExpressionError) return { error: error.message };
    throw error;
  }
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const pattern =
    /\s*(?:(\d+(?:\.\d*)?(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|(\S))/y;
  for (;;) {
    const at = pattern.lastIndex;
    const match = pattern.exec(text);
    if (!match) {
      if (text.slice(at).trim()) throw new ExpressionError(`cannot read "${text.slice(at).trim()}"`);
      return tokens;
    }
    const [, number, name, op] = match;
    if (number !== undefined) tokens.push({ kind: "number", value: Number(number) });
    else if (name !== undefined) tokens.push({ kind: "name", value: name });
    else if (op !== undefined) {
      if (!"+-*/^()[],:".includes(op)) throw new ExpressionError(`unexpected "${op}"`);
      tokens.push({ kind: "op", value: op });
    }
  }
}

class Parser {
  private at = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly values: Readonly<Record<string, Value>>,
  ) {}

  end(): void {
    const token = this.tokens[this.at];
    if (token) throw new ExpressionError(`unexpected "${token.value}"`);
  }

  expression(): Value {
    let left = this.term();
    while (this.peek("+") || this.peek("-")) {
      const op = this.next().value;
      const right = this.term();
      left = op === "+" ? scalar(left, "+") + scalar(right, "+") : scalar(left, "-") - scalar(right, "-");
    }
    return left;
  }

  private term(): Value {
    let left = this.unary();
    while (this.peek("*") || this.peek("/")) {
      const op = this.next().value;
      const right = this.unary();
      if (op === "*") left = scalar(left, "*") * scalar(right, "*");
      else {
        const divisor = scalar(right, "/");
        if (divisor === 0) throw new ExpressionError("division by zero");
        left = scalar(left, "/") / divisor;
      }
    }
    return left;
  }

  private unary(): Value {
    if (this.peek("-")) {
      this.next();
      return -scalar(this.unary(), "-");
    }
    if (this.peek("+")) {
      this.next();
      return scalar(this.unary(), "+");
    }
    return this.power();
  }

  private power(): Value {
    const base = this.postfix();
    if (!this.peek("^")) return base;
    this.next();
    return finite(scalar(base, "^") ** scalar(this.unary(), "^"));
  }

  private postfix(): Value {
    let value = this.primary();
    while (this.peek("[")) {
      this.next();
      // 下标（[-1]）或切片（[-20:]、[:5]、[2:10]），语义与 Python 一致：右端不含。
      // 沿用 Python 语义的理由：模型见过大量这种写法，用别的语义反而要额外解释。
      const start = this.peek(":") ? undefined : scalar(this.expression(), "[]");
      if (!this.peek(":")) {
        this.expect("]");
        value = indexed(value, start as number);
        continue;
      }
      this.next();
      const end = this.peek("]") || this.peek(":") ? undefined : scalar(this.expression(), "[]");
      if (this.peek(":"))
        throw new ExpressionError(
          "a slice takes a start and an end only, such as closes[-20:]; a step is not supported",
        );
      this.expect("]");
      value = sliced(value, start, end);
    }
    return value;
  }

  private primary(): Value {
    const token = this.next();
    if (token.kind === "number") return token.value;
    if (token.kind === "name") {
      if (this.peek("(")) {
        this.next();
        const args: Value[] = [];
        if (!this.peek(")")) {
          do args.push(this.expression());
          while (this.peek(",") && this.next());
        }
        this.expect(")");
        const fn = FUNCTIONS[token.value];
        if (!fn) {
          throw new ExpressionError(
            `there is no function named ${token.value}; there are ${Object.keys(FUNCTIONS).join(", ")}`,
          );
        }
        const result = fn(args);
        // 多数函数给一个数，少数（如 pct_change(series)）给一条序列。
        return typeof result === "number" ? finite(result) : result;
      }
      const value = this.values[token.value];
      if (value === undefined) {
        const names = Object.keys(this.values);
        throw new ExpressionError(
          `there is no value named ${token.value}${names.length ? `; the values are ${names.join(", ")}` : ""}`,
        );
      }
      if (typeof value !== "number") named.set(value, token.value);
      return value;
    }
    if (token.value === "(") {
      const value = this.expression();
      this.expect(")");
      return value;
    }
    // 一列算式，每个都算出一个数：[a / b * 100, c / d * 100]。
    // 用途是「一次算多个指标」，避免模型为每个指标单独调一次工具。
    if (token.value === "[") {
      const items: number[] = [];
      if (!this.peek("]")) {
        do {
          const item = this.expression();
          if (typeof item !== "number")
            throw new ExpressionError(
              "a list's items are single numbers, such as [a / b, c / d]; for a series inside one, use sum, mean, last or an index",
            );
          items.push(finite(item));
        } while (this.peek(",") && this.next());
      }
      this.expect("]");
      return items;
    }
    throw new ExpressionError(`unexpected "${token.value}"`);
  }

  private peek(op: string): boolean {
    const token = this.tokens[this.at];
    return token?.kind === "op" && token.value === op;
  }

  private next(): Token {
    const token = this.tokens[this.at++];
    if (!token) throw new ExpressionError("the end of the expression came too soon");
    return token;
  }

  private expect(op: string): void {
    const token = this.next();
    if (token.kind !== "op" || token.value !== op)
      throw new ExpressionError(`expected "${op}", found "${token.value}"`);
  }
}

function scalar(value: Value, op: string): number {
  if (typeof value === "number") return value;
  throw new ExpressionError(
    `${named.get(value) ?? "a value"} is a series of ${value.length} values and cannot take "${op}": use sum, mean, last or an index such as [0]`,
  );
}

function indexed(value: Value, index: number): number {
  if (typeof value === "number") throw new ExpressionError(`${value} is one number, not a series to index`);
  const name = named.get(value) ?? "the series";
  const at = index < 0 ? value.length + index : index;
  if (!Number.isInteger(index) || at < 0 || at >= value.length) {
    throw new ExpressionError(`index ${index} is outside ${name} (${value.length} values)`);
  }
  const item = value[at];
  if (item === null || item === undefined) throw new ExpressionError(`${name}[${index}] has no value`);
  return item;
}

/** The values from `start` up to `end` (left out), counting from the end when negative, as in Python. */
function sliced(value: Value, start: number | undefined, end: number | undefined): Value {
  if (typeof value === "number") throw new ExpressionError(`${value} is one number, not a series to slice`);
  for (const bound of [start, end]) {
    if (bound !== undefined && !Number.isInteger(bound))
      throw new ExpressionError(`a slice's bounds are whole numbers, not ${bound}`);
  }
  const part = value.slice(start, end);
  if (!part.length) {
    throw new ExpressionError(
      `the slice [${start ?? ""}:${end ?? ""}] of ${named.get(value) ?? "the series"} (${value.length} values) is empty`,
    );
  }
  named.set(part, `${named.get(value) ?? "the series"}[${start ?? ""}:${end ?? ""}]`);
  return part;
}

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new ExpressionError("the result is not a finite number");
  return value;
}

function one(fn: (x: number) => number): (args: Value[]) => number {
  return (args) => fn(...(scalars("function", args, 1, 1) as [number]));
}

function scalars(name: string, args: Value[], least: number, most: number): number[] {
  if (args.length < least || args.length > most) {
    throw new ExpressionError(`${name} takes ${least === most ? least : `${least} to ${most}`} values`);
  }
  return args.map((arg) => scalar(arg, name));
}

function flat(name: string, args: Value[]): number[] {
  const xs = args.flatMap((arg) =>
    typeof arg === "number" ? [arg] : arg.filter((x): x is number => x !== null),
  );
  if (!xs.length) throw new ExpressionError(`${name} needs at least one value`);
  return xs;
}

function series(name: string, args: Value[]): readonly number[] {
  const [only] = args;
  const present = typeof only === "object" ? only.filter((x): x is number => x !== null) : [];
  if (args.length !== 1 || !present.length) throw new ExpressionError(`${name} takes one series with values`);
  return present;
}

/** argmax / argmin：一条序列里最大（sign=1）或最小（sign=-1）值所在的下标，跳过缺失值。 */
function indexOfExtreme(name: string, args: Value[], sign: 1 | -1): number {
  const [only] = args;
  if (args.length !== 1 || only === undefined || typeof only === "number")
    throw new ExpressionError(`${name} takes one series, such as ${name}(closes)`);
  let at = -1;
  let best = 0;
  only.forEach((x, i) => {
    if (x === null) return;
    if (at < 0 || (sign > 0 ? x > best : x < best)) {
      at = i;
      best = x;
    }
  });
  if (at < 0) throw new ExpressionError(`${name} needs a series with values`);
  return at;
}

/** The sample variance: squared deviations from the mean over n - 1; exactly 0 when every value is the same. */
function sampleVariance(xs: readonly number[]): number {
  // 所有值都相同时，方差必须严格是 0。
  // 不能直接走公式：小数重复相加再除以 n 会引入舍入误差，算出一个「极小但不为零」的方差，
  // 再开根号就得到一个假的标准差（比如 1e-17），让人以为数据有波动。
  if (xs.every((x) => x === xs[0])) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1);
}

/**
 * 计算 q 分位数（q 从 0 到 1），在排序后的值之间做线性插值：位置是 q × (n − 1)，从 0 数起。
 *
 * 这个口径等于 numpy 的默认行为，也等于表格软件的 PERCENTILE.INC。
 * 之所以明确写成这个口径：分位数有好几种算法（是否插值、插值位置不同），
 * 不同工具算出来能差一两个数位。写明口径，结果才能和别处对上。
 */
function quantile(xs: readonly number[], q: number): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const at = q * (sorted.length - 1);
  const below = Math.floor(at);
  const low = sorted[below] as number;
  const high = sorted[Math.min(below + 1, sorted.length - 1)] as number;
  return low + (high - low) * (at - below);
}

/**
 * 把每个值「偏离均值的量 ÷ 样本标准差」的 power 次方求和。
 * 这是样本调整后的偏度（power=3）与超额峰度（power=4）的共同核心，
 * 结果与表格软件的 SKEW、KURT 一致。
 *
 * 用样本标准差而不是总体标准差，是为了和表格软件对齐——否则同一批数据算出的偏度会差一点。
 */
function standardizedSum(xs: readonly number[], power: number): number {
  const sd = Math.sqrt(sampleVariance(xs));
  if (sd === 0) throw new ExpressionError("the values do not vary, so their shape is not defined");
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return xs.reduce((a, b) => a + ((b - mean) / sd) ** power, 0);
}
