// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 工具参数里的引用，形如 {"ref": "e7", "path": "closes"}：取结果 e7 在那个路径上的值。
 *
 * ── 为什么要在校验参数之前替换 ──
 * 引用只是「指向数据」的写法，不是数据本身。先把真实值填进去，
 * 后面的 schema 校验才有东西可校验；否则校验器只会看到一坨 {}。
 *
 * ── 路径的三段语法 ──
 * - 字段：closes、periods[0].lines
 * - [N] 下标：closes[0] 是第一条
 * - [a:b] 切片：closes[-20:] 是最后 20 条（负数从末尾数）
 * 不带 path 就是整条结果。
 *
 * ── label 是「起名」不是「取数」 ──
 * {"ref":"e7","label":"NVDA"} 只是让工具在输出里管它叫 NVDA，不改变任何数据。
 *
 * ── 找不到时怎么办 ──
 * 说明「那里实际有什么」，但绝不抛异常。为什么：模型写错路径很常见，
 * 抛异常会让整个调用失败；告诉它实际结构，它下一步就能改对。
 */

/** 已记录结果的编号：e7。 */
export const ID = /^e[1-9]\d*$/;
const STEP = String.raw`\[-?\d+\]|\[(?:-?\d+)?:(?:-?\d+)?\]`;
/** 结果内部的路径：字段、[N] 下标、[a:b] 切片，如 closes[-20:] 或 periods[0].lines。 */
export const PATH = new RegExp(
  String.raw`^(?:[A-Za-z_][A-Za-z0-9_]*|${STEP})(?:\.[A-Za-z_][A-Za-z0-9_]*|${STEP})*$`,
);
/** 给序列或整条引用起名时，名字最多多少字符（太长会挤占模型上下文）。 */
export const NAME_CHARS = 40;

/**
 * 引用从哪里读数据。
 *
 * 两种情况：完整 payload 还在；或者它太大、只留了预览（localOnly），
 * 这种情况下引用仍要能报出「数据在但取不到」而不是假装没有。
 * 同时带上它是由哪个 run 的哪一步产生的——用来拒绝「引用同一步里的结果」。
 */
export type ReferenceSource = {
  /** 某个还没发布的编号，是否仍可能出自本步的调用（用于提前给出更准确的报错）。 */
  pending?(id: string): boolean;
  payload(
    id: string,
  ): (({ payload: unknown } | { localOnly: true }) & { run: string; step: number }) | undefined;
};

/**
 * 把「指向 e7 的 closes」写成模型能读的字符串。
 *
 * 为什么集中在一个函数：这个语法同时出现在工具描述（告诉模型怎么写）和实际解析里，
 * 两处各写一遍必然漂移。放这里，改语法只改一处。
 */
export function referenceTo(id: string, path?: string): string {
  return JSON.stringify(path ? { ref: id, path } : { ref: id });
}

/** 参数里的一个引用：带 path 的 ref，或整条结果的 ref 加一个 label。 */
type Reference = { ref: string; path?: string; label?: string };

function asReference(value: unknown): Reference | undefined {
  if (!meantAsReference(value)) return undefined;
  const { ref, path, label } = value as { ref: string; path?: unknown; label?: unknown };
  if (!Object.keys(value).every((key) => key === "ref" || key === "path" || key === "label"))
    return undefined;
  if (path !== undefined && (typeof path !== "string" || label !== undefined)) return undefined;
  if (label !== undefined && (typeof label !== "string" || !label.trim() || label.length > NAME_CHARS))
    return undefined;
  return path !== undefined ? { ref, path } : label !== undefined ? { ref, label } : { ref };
}

/** An object with a result id as its `ref`: a reference, or one written with more in it than ref and path. */
function meantAsReference(value: unknown): value is { ref: string; path?: unknown } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const { ref } = value as { ref?: unknown };
  return typeof ref === "string" && ID.test(ref);
}

/** Why `value`, meant as a reference, is not one, and the reference to write instead. */
function misreference(value: { ref: string; path?: unknown; label?: unknown }): string {
  const extra = Object.keys(value).filter((key) => !["ref", "path", "label"].includes(key));
  const path = typeof value.path === "string" ? value.path : undefined;
  const instead = referenceTo(value.ref, path);
  if (extra.length) {
    return `${JSON.stringify(value)}: a reference holds ref and a path or a label, so ${extra.join(", ")} cannot go in it; write ${instead}, which brings the result's own data`;
  }
  if (path !== undefined && value.label !== undefined) {
    return `${JSON.stringify(value)}: a label names a whole result, not part of one; write ${instead}`;
  }
  return typeof value.path !== "string" && value.path !== undefined
    ? `${JSON.stringify(value)}: a reference's path is text, such as ${REFERENCE_EXAMPLES.column}; write ${referenceTo(value.ref)} for the whole result`
    : `${JSON.stringify(value)}: a label is a name of 1 to ${NAME_CHARS} characters, such as {"ref":"${value.ref}","label":"NVDA"}`;
}

/** References as the agents' instructions show them: a column, and one value of it. */
export const REFERENCE_EXAMPLES = {
  column: referenceTo("e7", "closes"),
  value: referenceTo("e7", "closes[-1]"),
};

type Resolved = { ok: true; value: unknown; inputs: string[] } | { ok: false; error: string };

const PART = /(?:^|\.)([A-Za-z_][A-Za-z0-9_]*)|\[(-?\d+)\]|\[((?:-?\d+)?):((?:-?\d+)?)\]/g;

/**
 * 把 `args` 里所有引用都换成真实数据。
 *
 * ── 为什么拒绝「同一步里的结果」 ──
 * 一步里模型可能同时发出「取数据」和「算数据」两个调用。它们并行执行，
 * 算的那个根本看不到取的那个的结果——模型是在「还没看到结果时」写的这个引用。
 * 允许它通过就等于让模型引用一个它从没见过的东西，结果必然是错的。
 * 所以要拒绝，并提示它「下一步再引用」。
 */
export function resolveReferences(
  args: unknown,
  source: ReferenceSource,
  at: { run: string; step: number },
): Resolved {
  const inputs = new Set<string>();
  const walk = (value: unknown): { value: unknown } | { error: string } => {
    const reference = asReference(value);
    if (reference) return lookUp(reference, source, at, inputs);
    if (meantAsReference(value)) return { error: misreference(value) };
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) {
        const resolved = walk(item);
        if ("error" in resolved) return resolved;
        out.push(resolved.value);
      }
      return { value: out };
    }
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        const resolved = walk(item);
        if ("error" in resolved) return resolved;
        out[key] = resolved.value;
      }
      return { value: out };
    }
    return { value };
  };
  const resolved = walk(args);
  return "error" in resolved
    ? { ok: false, error: resolved.error }
    : { ok: true, value: resolved.value, inputs: [...inputs] };
}

/** Whether `args` hold a reference anywhere (or an object meant as one). */
export function holdsReference(args: unknown): boolean {
  if (meantAsReference(args)) return true;
  if (Array.isArray(args)) return args.some(holdsReference);
  if (args !== null && typeof args === "object") return Object.values(args).some(holdsReference);
  return false;
}

function lookUp(
  reference: Reference,
  source: ReferenceSource,
  at: { run: string; step: number },
  inputs: Set<string>,
): { value: unknown } | { error: string } {
  const fail = (why: string) => ({ error: `${JSON.stringify(reference)}: ${why}` });
  const id = reference.ref;
  // 以点开头的路径（.closes）按不带点处理——模型偶尔会多打一个点，不该因此失败。
  const path = (reference.path ?? "").replace(/^\./, "");
  if (!ID.test(id) || (path && !PATH.test(path))) {
    return fail(
      `a reference is {"ref": "eN"} with an optional path of fields, [N] indexes and [a:b] slices, such as ${REFERENCE_EXAMPLES.column}, ${REFERENCE_EXAMPLES.value} or ${referenceTo("e7", "closes[-20:]")}`,
    );
  }
  const found = source.payload(id);
  if ((!found && source.pending?.(id)) || (found && found.run === at.run && found.step === at.step)) {
    return fail(
      `${id} comes from a call in this same step, so it was not there yet when the calls were made. A result's id is given when the result comes back and cannot be known before: make this call in the next step, with the id the result came back with.`,
    );
  }
  if (!found) return fail(`there is no result ${id}`);
  if ("localOnly" in found) {
    return fail(
      `${id}'s data is not available here, only its preview (it was too large to keep with the session, or it stays on the computer that fetched it). Fetch it again to use it.`,
    );
  }
  let value: unknown = found.payload;
  let walked = "";
  const where = () => (walked ? `${walked} in ${id}` : id);
  for (const [, field, index, from, to] of path.matchAll(PART)) {
    if (from !== undefined && to !== undefined) {
      // 切片语义跟着类型走：列表按元素切，文本按字符切。
      if (!Array.isArray(value) && typeof value !== "string")
        return fail(`${where()} is not a list or a text to slice`);
      const part = value.slice(from === "" ? undefined : Number(from), to === "" ? undefined : Number(to));
      if (!part.length) {
        const size = typeof value === "string" ? `${value.length} characters` : `${value.length} values`;
        return fail(`the slice [${from}:${to}] of ${where()} (${size}) is empty`);
      }
      value = part;
      walked += `[${from}:${to}]`;
      continue;
    }
    if (field !== undefined) {
      if (Array.isArray(value))
        return fail(`${where()} is a list, not a record with fields; use an index such as [0]`);
      if (value === null || typeof value !== "object")
        return fail(`${where()} is a single value, with no fields`);
      if (!Object.hasOwn(value, field)) {
        return fail(`${where()} has no field ${field}; its fields are ${Object.keys(value).join(", ")}`);
      }
      value = (value as Record<string, unknown>)[field];
      walked += walked ? `.${field}` : field;
    } else {
      const n = Number(index);
      if (!Array.isArray(value)) return fail(`${where()} is not a list to index`);
      const position = n < 0 ? value.length + n : n;
      if (position < 0 || position >= value.length)
        return fail(`index ${n} is outside ${where()} (${value.length} values)`);
      value = value[position];
      walked += `[${n}]`;
    }
  }
  if (reference.label !== undefined) {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      return fail(`${id} is not a record a label can name; write ${referenceTo(id)}`);
    value = { ...value, label: reference.label };
  }
  inputs.add(id);
  return { value };
}
