// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 轮与轮之间的压缩：历史加本次问题超过窗口一半时，把较老的轮次换成一段由模型写的纪要，
 * 最新一轮如果能装进窗口的四分之一就原样保留。
 *
 * ── 和 budget.ts 的轮内裁剪是两件事 ──
 * 这里改的是「下一轮的起点」，损失是真实的：纪要写不进细节，原文就没了。
 * budget.ts 改的是「这一次请求」，把结果换成指针，内容还能按编号取回。
 * 所以压缩更保守：只在超过窗口一半时才动，且尽量保留最新一轮的完整性。
 *
 * ── 会话文件不受影响 ──
 * 压缩只改变「下一轮从哪开始」，磁盘上的会话文件仍是完整原文。
 * 回看历史时看到的是真相，不是纪要。
 */

import { elideOldest } from "../agents/budget.js";
import {
  COMPACTION_INSTRUCTIONS,
  COMPACTION_SYSTEM,
  compactionPrompt,
  SUMMARY_LABEL,
} from "../agents/prompts.js";
import { complete } from "../agents/recovery.js";
import {
  type ErrorInfo,
  type Message,
  type ModelClient,
  type Sampling,
  type Usage,
  withoutReplay,
} from "../contracts/index.js";
import { CONTEXT } from "../contracts/limits.js";

const tokens = (value: unknown) => Math.ceil(JSON.stringify(value).length / CONTEXT.charsPerToken);

/**
 * 把历史切成一轮一轮，每条 user 消息开一轮。
 *
 * 为什么以 user 消息为界：一轮问答从用户提问开始，之后是模型的若干步和工具结果。
 * 只有按这个边界切，压缩才不会把「问题」和「回答」拆到两个不同的纪要里。
 */
export function turnsOf(history: readonly Message[]): Message[][] {
  const turns: Message[][] = [];
  for (const message of history) {
    if (message.role === "user" || !turns.length) turns.push([message]);
    else turns.at(-1)?.push(message);
  }
  return turns;
}

/**
 * 判断要不要压缩，要压的话压哪几轮、留哪几轮；返回 undefined 表示不用压。
 *
 * measured 是模型上一次实际数出来的历史大小。有它就优先用——
 * 服务商的 tokenizer 比本地估算准得多，只有拿不到时才退回估算。
 */
export function compactionPlan(
  history: readonly Message[],
  question: string,
  window: number,
  measured?: number,
): { summarize: Message[]; keep: Message[] } | undefined {
  if (!history.length || (measured ?? tokens(history)) + tokens(question) <= window / 2) return undefined;
  const turns = turnsOf(history);
  const last = turns.at(-1) ?? [];
  const keepLast = turns.length > 1 && tokens(last) <= window / 4;
  return {
    summarize: (keepLast ? turns.slice(0, -1) : turns).flat(),
    keep: keepLast ? last : [],
  };
}

/**
 * 纪要最多能占多少输出：不超过窗口的四分之一。
 *
 * 为什么设上限：纪要本身也要发出去、也要占窗口。
 * 一份占掉半窗的纪要比它替代的原文还贵，不如不压。
 */
function summaryTokens(window: number): number {
  return Math.min(CONTEXT.summaryTokens, Math.floor(window / 4));
}

/**
 * 把对话写成一段文本，作为「请压缩这段历史」这次请求的输入。
 *
 * ── 三步降级，顺序不能换 ──
 * 1. 先腾最老的数据结果（换成指针）——信息损失最小，因为还能按编号取回。
 * 2. 再把最长的文本从中间截短，保留首尾——保住每一轮的开头和结尾，
 *    模型据此仍能看出「这轮在问什么、结论是什么」。
 * 3. 还超才掐整段对话的中间——最后的兜底，正常路径不该走到这里。
 *
 * 为什么第 2 步掐中间而不掐尾部：结尾通常是最新的、也是最重要的判断；
 * 开头交代了问题是什么。中间的过程细节对写纪要帮助最小。
 */
export function transcriptFor(messages: readonly Message[], window: number): string {
  const copy = structuredClone(messages) as Message[];
  const budget = Math.max(
    0,
    (window - summaryTokens(window) - CONTEXT.marginTokens) * CONTEXT.charsPerToken -
      COMPACTION_INSTRUCTIONS.length -
      COMPACTION_SYSTEM.length -
      CONTEXT.transcriptSlackChars,
  );
  let text = render(copy);
  while (text.length > budget && elideOldest(copy) > 0) text = render(copy);
  while (text.length > budget && shortenLongest(copy, text.length - budget)) text = render(copy);
  if (text.length <= budget) return text;
  const marker = "\n[… part of the conversation left out to fit …]\n";
  const half = Math.max(0, Math.floor((budget - marker.length) / 2));
  return `${text.slice(0, half)}${marker}${text.slice(text.length - half)}`;
}

/**
 * 把最长的那段文本截掉大约 excess 个字符（最多截掉一半）。
 * 返回 false 表示没有值得截的——所有文本都已经很短，再截也省不出空间。
 *
 * 为什么「最多一半」：一段文字被砍掉超过一半，剩下的往往已说不成话，
 * 截出来反而误导。
 */
function shortenLongest(messages: Message[], excess: number): boolean {
  let longest: { get: () => string; set: (text: string) => void } | undefined;
  let size = 0;
  for (const message of messages) {
    const texts =
      message.role === "user"
        ? [{ get: () => message.text, set: (text: string) => Object.assign(message, { text }) }]
        : message.role === "tool"
          ? message.results.map((result) => ({
              get: () => result.output,
              set: (text: string) => Object.assign(result, { output: text }),
            }))
          : message.parts.flatMap((part) =>
              part.type === "text"
                ? [{ get: () => part.text, set: (text: string) => Object.assign(part, { text }) }]
                : [],
            );
    for (const text of texts) {
      if (text.get().length > size) {
        size = text.get().length;
        longest = text;
      }
    }
  }
  if (!longest || size < CONTEXT.minElidedChars) return false;
  const cut = Math.min(Math.ceil(size / 2), excess + CONTEXT.shortenSlackChars);
  const keep = size - cut;
  const value = longest.get();
  longest.set(
    `${value.slice(0, Math.ceil(keep / 2))} […] ${value.slice(value.length - Math.floor(keep / 2))}`,
  );
  return true;
}

type Line = { role: string; text?: string; tool?: string; args?: string };

/**
 * 每个消息片段写成一行 JSON。
 *
 * 为什么用 JSON 而不直接拼文本：这样内容里出现「user:」这类字样时，
 * 它只会是某个字段的值，无法伪装成另一条消息的角色。这是防注入——数据不能冒充指令。
 */
function render(messages: readonly Message[]): string {
  return messages
    .flatMap((message): Line[] => {
      if (message.role === "user") return [{ role: "user", text: message.text }];
      if (message.role === "tool")
        return message.results.map((r) => ({ role: "tool result", tool: r.name, text: r.output }));
      return message.parts.flatMap((part): Line[] => {
        if (part.type === "text") return [{ role: "assistant", text: part.text }];
        if (part.type !== "tool-call") return [];
        const args = JSON.stringify(part.args);
        return [
          {
            role: "assistant tool call",
            tool: part.name,
            args: args.length > CONTEXT.argumentChars ? `${args.slice(0, CONTEXT.argumentChars - 1)}…` : args,
          },
        ];
      });
    })
    .map((line) => JSON.stringify(line))
    .join("\n");
}

/**
 * 写纪要，返回替换旧历史的新历史；写不成则返回原因（历史保持原样）。
 *
 * 纪要挂在哪很讲究：插在「第一个被保留的 user 消息」之前。
 * 如果所有轮次都被压掉了，就以 prefix 的形式交给下一次提问，
 * 保证 user 与 assistant 消息仍然交替出现——顺序一乱，服务商会拒收整个请求。
 */
export async function compact(
  plan: { summarize: Message[]; keep: Message[] },
  window: number,
  client: ModelClient,
  sampling: Sampling | undefined,
  cancel: AbortSignal,
): Promise<{ history: Message[]; prefix?: string; usage: Usage } | { error: ErrorInfo; usage: Usage }> {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(CONTEXT.summaryMs)]);
  const prompt = compactionPrompt(transcriptFor(plan.summarize, window));
  const { text, finish, usage, error } = await complete(
    client,
    {
      system: COMPACTION_SYSTEM,
      messages: [{ role: "user", text: prompt }],
      tools: [],
      maxOutputTokens: summaryTokens(window),
      ...(sampling ? { sampling } : {}),
    },
    signal,
  );
  if (error) return { error: { kind: error.kind, message: error.message }, usage };
  if (finish !== "stop")
    return { error: { kind: "failed", message: `the summary was cut off (${finish ?? "other"})` }, usage };
  if (!text.trim()) return { error: { kind: "failed", message: "the summary came back empty" }, usage };
  const summary = `${SUMMARY_LABEL}\n${text.trim()}`;
  const [first, ...rest] = plan.keep;
  if (first?.role !== "user") return { history: [], prefix: summary, usage };
  // 重写问题之后的那部分，服务商的签名是对「改动前的历史」签的，已经对不上了，
  // 所以后续消息里的 replay 数据必须清掉，否则整段请求会被拒。
  return {
    history: [
      { role: "user", text: `${summary}\n\n---\n\n${first.text}` },
      ...rest.map((message) =>
        withoutReplay(message, { keepReasoning: client.keepsReasoning === "conversation" }),
      ),
    ],
    usage,
  };
}
