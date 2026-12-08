// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 模型调用失败之后该怎么办：一套策略，供引擎的每一次模型调用共用
 * （agent 的步、历史压缩、教训生成，全走这里）。
 *
 * ── 为什么策略要统一，而不是每处各写一套 ──
 * 「重试」这件事看起来简单，真写起来有五个容易错的地方：哪些错该重试、
 * 重试几次、中间等多久、重试时上一次花了多少 token 怎么算、重试时要不要改参数。
 * 分散到三处写，必然出现三种不一致的行为，而且调参时得改三个地方。
 * 收在一个函数里，改一处全局生效。
 *
 * ── 五种结局，每种只允许一次 ──
 * 1. 可能自己好的失败（网络抖、流被掐断）→ 等一会儿重试，有次数上限（MODEL.retryMs 两档）。
 * 2. 上下文装不下 → 交给调用方腾一次地方（compact）。为什么是「交给调用方」：
 *    这里拿不到 messages，只有它知道能腾什么。
 * 3. 回来是空白（没写正文也没调工具）→ 重新生成一次。
 * 4. 被输出上限截断，且整段读不到（流式场景）→ 重新生成，并把上限翻倍。
 * 5. 被取消 → 立刻结束，不重试。
 *
 * 「每种只允许一次」是为了避免把预算烧在无限重试上：一个坏请求重试十次，
 * 十次的花费都记在账上，但结果还是一样坏。
 */
import { setTimeout as delay } from "node:timers/promises";
import {
  addUsage,
  type FinishReason,
  type ModelChunk,
  type ModelClient,
  type ModelRequest,
  type Usage,
} from "../contracts/index.js";
import { MODEL } from "../contracts/limits.js";

export type Attempt = {
  error?: Extract<ModelChunk, { type: "error" }>["error"];
  finish?: FinishReason;
  text: string;
  calls: number;
};

/** 这次调用到目前为止经历过什么：退避了几次、重新生成过没有、腾过地方没有。 */
type Tried = { backoffs: number; regenerated: boolean; compacted: boolean };

/**
 * 调用方能做什么（策略的输入条件）：
 * - compact：能不能腾地方（流式主循环可以，摘要调用不行）。
 * - unseen：回复是整段读完的、没有边流边显示——
 *   所以被截断的那段可以整个丢掉重来；如果已经显示给用户看过了，就不能装作没发生。
 * - outputTokens / outputCeiling：当前要多少输出、最多允许翻到多少（重试时在这里面翻倍）。
 */
type Allowed = { compact: boolean; unseen?: boolean; outputTokens?: number; outputCeiling?: number };

/**
 * 策略给出的五种动作。注意区分 done 和 fatal：
 * done 是「这次调用就这样，可以用了」；fatal 是「没救了，别再试」。
 * 两者的区别只在语义，处理方式都是把结果交回调用方，由它决定是失败还是继续。
 */
type Recovery =
  | { action: "done" }
  | { action: "backoff"; delayMs: number }
  | { action: "compact" }
  | { action: "regenerate"; maxOutputTokens?: number }
  | { action: "fatal" };

/**
 * 策略本体：拿「这次尝试的结果」和「之前试过什么」判断下一步。
 *
 * 判定顺序是有讲究的，不能调换：
 * 取消优先（用户点了停止，其他错误可能都是取消引起的副作用）→
 * 可重试的错（且还有退避档位）→ 上下文超长（且允许腾且没腾过）→ 其余一律 fatal。
 *
 * 为什么上下文超长排在可重试之后：它不是「服务商临时抽风」，重试同样的请求必然再失败，
 * 必须先把地方腾出来才有意义。
 */
export function recover(attempt: Attempt, tried: Tried, allowed: Allowed): Recovery {
  const { error } = attempt;
  if (error) {
    if (error.kind === "aborted") return { action: "fatal" };
    const delayMs = MODEL.retryMs[tried.backoffs];
    if (error.retryable && delayMs !== undefined) return { action: "backoff", delayMs };
    if (error.kind === "context" && allowed.compact && !tried.compacted) return { action: "compact" };
    return { action: "fatal" };
  }
  // 两种「空回复」要分开判断：
  // blank —— 一个字没写、也没调工具。这是模型抽风，可能是暂时的。
  // cut   —— 被输出上限截断，而且什么都没产出（没正文也没工具调用）。
  //          意思是「额度全被思考吃掉了」，正文根本没轮到。
  // 后者只在 unseen 时才算问题：如果回复是一边流一边显示的，用户已经看过半截了，重来会更困惑。
  const blank = !attempt.text.trim() && attempt.calls === 0;
  const cut = attempt.finish === "length" && attempt.calls === 0 && (blank || allowed.unseen === true);
  // 已经有内容、或者已经重新生成过一次：不论哪种都收手，不再重试。
  if ((!blank && !cut) || tried.regenerated) return { action: "done" };
  if (cut) {
    const { outputTokens, outputCeiling } = allowed;
    // 输出上限翻倍，但不能超过 ceiling。
    // ceiling 通常是「窗口的四分之一」——单步输出超过这个数会把上下文挤爆，
    // 所以宁可让模型少写点，也不能为了它写完而牺牲整个对话。
    if (outputTokens === undefined || outputCeiling === undefined || outputTokens >= outputCeiling) {
      return { action: "done" };
    }
    return { action: "regenerate", maxOutputTokens: Math.min(outputTokens * 2, outputCeiling) };
  }
  if (attempt.finish === "stop" || attempt.finish === "other") return { action: "regenerate" };
  return { action: "done" };
}

/** A pause that ends early, rejecting, when `signal` aborts. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal });
}

/**
 * 在策略之下跑一次模型调用。
 *
 * 三个参数各管一件事：
 * - attempt：真正发请求（参数是本次允许的输出上限，重试时可能翻倍）。
 * - view：把「调用结果」翻译成「策略能判断的 Attempt」。
 *   拆出这一层是因为不同调用方拿到的结果形状不一样（主循环是流式的 Step，摘要是整段 text），
 *   而策略只关心三个问题：有没有错、写了什么、调了几个工具。
 * - onRetry：每次要等待时通知一下，让界面能显示「正在重试（第 1 次，共 2 次）」。
 *
 * 返回值里的 setAside 是被放弃的那些尝试花掉的 token。
 * 为什么必须带出来：这些 token 服务商已经计费了，不漏算进总账，成本就会少报。
 */
export async function underPolicy<A extends { usage?: Usage }>(
  attempt: (maxOutputTokens: number | undefined) => Promise<A>,
  view: (attempt: A) => Attempt,
  { outputTokens, outputCeiling, compact, compacted = false, unseen }: Allowed & { compacted?: boolean },
  signal: AbortSignal,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  onRetry: (attempt: A, retry: { attempt: number; of: number }) => void = () => {},
): Promise<{ last: A; setAside?: Usage; compact?: true; cancelled?: true }> {
  const tried: Tried = { backoffs: 0, regenerated: false, compacted };
  let limit = outputTokens;
  let setAside: Usage | undefined;
  for (;;) {
    const last = await attempt(limit);
    // 只带「之前被放弃的尝试」的用量；本次尝试的用量由调用方自己算——
    // 因为失败的那次它也要算，成功的这次它也要算，放在这里会和调用方重复计账。
    const set = setAside ? { setAside } : {};
    const decision = recover(view(last), tried, {
      compact,
      ...(unseen ? { unseen } : {}),
      ...(limit !== undefined ? { outputTokens: limit } : {}),
      ...(outputCeiling !== undefined ? { outputCeiling } : {}),
    });
    if (signal.aborted || decision.action === "done" || decision.action === "fatal") return { last, ...set };
    if (decision.action === "compact") return { last, ...set, compact: true };
    // 决定要重试了，把刚才这一次的用量收进 setAside——它虽然被放弃，钱已经花了。
    setAside = { ...(setAside ?? { inputTokens: 0, outputTokens: 0 }) };
    addUsage(setAside, last.usage);
    if (decision.action === "regenerate") {
      tried.regenerated = true;
      if (decision.maxOutputTokens !== undefined) limit = decision.maxOutputTokens;
      continue;
    }
    tried.backoffs++;
    onRetry(last, { attempt: tried.backoffs, of: MODEL.retryMs.length });
    // 等待期间被取消：返回一个 cancelled 标记，由调用方转成「已取消」而不是「失败」。
    // 这在语义上有区别——用户主动停的，不该报成错误。
    try {
      await sleep(decision.delayMs, signal);
    } catch {
      return { last, ...set, cancelled: true };
    }
  }
}

/**
 * 一次「整段读完」的模型调用（历史压缩、教训生成这类后台任务），同样走恢复策略。
 *
 * 与主循环的区别在两点：
 * 1. compact 传 false——摘要调用没有对话历史可腾，装不下就是装不下。
 * 2. unseen 传 true——回复不展示给用户，所以截断了可以整个重来，不会让人看到半截又变了。
 *
 * ceiling 给到 limit * 2：这类任务的输出本来就不长，翻倍也还在安全范围内。
 */
export async function complete(
  client: ModelClient,
  request: ModelRequest,
  signal: AbortSignal,
  sleep: (ms: number, signal: AbortSignal) => Promise<void> = abortableSleep,
): Promise<{ text: string; finish?: FinishReason; usage: Usage; error?: Attempt["error"] }> {
  const limit = request.maxOutputTokens;
  const { last, setAside } = await underPolicy(
    async (maxOutputTokens) => {
      const attempt: Attempt & { usage: Usage } = {
        text: "",
        calls: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
      };
      for await (const chunk of client.stream(
        { ...request, ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}) },
        signal,
      )) {
        if (chunk.type === "text") attempt.text += chunk.text;
        if (chunk.type === "tool-call") attempt.calls++;
        if (chunk.type === "finish") {
          attempt.finish = chunk.reason;
          addUsage(attempt.usage, chunk.usage);
        }
        if (chunk.type === "error") attempt.error = chunk.error;
      }
      return attempt;
    },
    (attempt) => attempt,
    {
      compact: false,
      unseen: true,
      ...(limit !== undefined ? { outputTokens: limit, outputCeiling: limit * 2 } : {}),
    },
    signal,
    sleep,
  );
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  addUsage(usage, setAside);
  addUsage(usage, last.usage);
  return {
    text: last.text,
    ...(last.finish ? { finish: last.finish } : {}),
    usage,
    ...(last.error ? { error: last.error } : {}),
  };
}
