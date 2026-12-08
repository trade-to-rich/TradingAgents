// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 把每次请求压进模型的上下文窗口。
 *
 * ── 为什么是「估算」而不是「精确计算」──
 * 真正的 token 数只有服务商的 tokenizer 知道，本地没有。所以走一条折中路线：
 * 以上一次模型实际报的用量为基准，只估算「之后增删的那部分」。
 * 每轮都重新从头算是浪费，而只算增量误差小得多。
 *
 * ── 为什么新增部分按 2 字符/token 估（偏保守）──
 * 普通英文约 4 字符/token，但这个系统塞进上下文的是行情表、财报数字。
 * 数字和表格在 tokenizer 里切得很碎，一个数字可能占一个 token，
 * 所以按 2 字符/token 估，宁可高估也别低估——低估的后果是被服务商拒绝。
 *
 * ── 为什么删掉的部分按 4 字符/token 算（不那么激进）──
 * 腾地方时如果按 2 算，会以为省下很多空间，实际没省这么多，于是过度裁剪。
 * 按 4 算等于假设「原来那段是普通文本」，省的更少、更保险。
 * 一增一减两个方向都往保守走，这是刻意的不对称。
 *
 * ── 腾地方的原则 ──
 * 从最老的数据结果开始，把内容切成一个指向它 id 的指针。指针仍然可以用：
 * evidence 工具能取回全文，计算工具的 {"ref":"e7"} 也照样认得。
 * 但三类东西永远不动：子 agent 的报告（是别的 agent 的产出，重取代价大）、
 * 已加载的 skill（重新加载要再花一次调用）、模型还没看到的最新结果（切了等于没给）。
 *
 * ── 为什么是「改写内容」而不是「删消息」──
 * 工具调用与结果靠 callId 成对。删掉整条消息，配对就断了，服务商会直接 400。
 * 只替换 output 字段，结构不动，对话始终合法。
 */

import { AGENT_TOOL, type Message, type ToolSpec, withoutReplay } from "../contracts/index.js";
import { CONTEXT } from "../contracts/limits.js";

export type Measured = { inputTokens: number; chars: number };

/** 一次请求发出的字符数，作为 token 的替代度量（本地拿不到真 token 数）。 */
export function requestChars(
  system: string,
  messages: readonly Message[],
  tools: readonly ToolSpec[],
): number {
  return system.length + JSON.stringify(messages).length + JSON.stringify(tools).length;
}

/**
 * 预估一次请求要花多少 token（含它要写的输出）。
 *
 * 有基准测量时只算增量：新增字符按 charsPerToken 折算，被腾掉的字符按 savedCharsPerToken 折算。
 * 两个折算方向都取保守值，保证结果既不低估总量、也不高估省下的量。
 * 另外固定加 marginTokens——给估算误差留的缓冲，不留这个就可能卡在窗口边缘被拒。
 */
export function estimateTokens(chars: number, maxOutputTokens: number, last?: Measured): number {
  const change = last ? chars - last.chars : 0;
  const input = last
    ? last.inputTokens +
      (change >= 0
        ? Math.ceil(change / CONTEXT.charsPerToken)
        : -Math.floor(-change / CONTEXT.savedCharsPerToken))
    : Math.ceil(chars / CONTEXT.charsPerToken);
  return input + maxOutputTokens + CONTEXT.marginTokens;
}

// 替换后留下的那句话。写清两件事：怎么取回（evidence + id），以及引用仍然有效——
// 后者很关键，否则模型会以为 e7 已经不能用了，重新去查一遍，白花一次调用。
const CUT = "[cut to fit the context: evidence shows it again by its id, and references to it still work]";

type Result = Extract<Message, { role: "tool" }>["results"][number];

/**
 * 这条结果能不能被腾掉。四条判据缺一不可：
 *
 * 1. 有 evidence 编号——没编号就取不回来，切了就是永久丢失。
 * 2. 不是子 agent 的报告——它是另一个 agent 跑了一整轮才产出的，
 *    重新派一次代价远高于重取一条数据。
 * 3. 还没被腾过——避免对同一个位置反复操作。
 * 4. 长度够 minElidedChars（400 字符）——太短的结果切了省不了空间，
 *    反而多出一句占位的废话，净亏。
 */
function elidable(result: Result): boolean {
  return (
    Boolean(result.evidence) &&
    result.name !== AGENT_TOOL &&
    !result.elided &&
    result.output.length >= CONTEXT.minElidedChars
  );
}

/**
 * 把一条结果换成指针，长这样：
 *
 *   [e7] price_history QQQ
 *   [cut to fit the context: evidence shows it again by its id, and references to it still work]
 *
 * 为什么保留首行：首行是「id + 工具名 + 标的 + 日期」，模型据此知道这条被切掉的是什么，
 * 需要时才知道该不该去取回。全删成一行纯 id 就失去线索了。
 */
function setAside(result: Result): Result {
  const head = result.output.split("\n", 1)[0] ?? "";
  return {
    ...result,
    output: `${head.startsWith(`[${result.evidence}]`) ? head : `[${result.evidence}] ${result.name}`}\n${CUT}`,
    elided: true,
  };
}

/**
 * 找最老的一条可腾结果，原地换掉。返回省下的字符数；没得腾时返回 0。
 *
 * ── 为什么跳过最后一条 tool 消息 ──
 * 那是模型「还没看到」的结果（本轮刚取回来的）。把它切了，模型这一轮就白跑了一次调用，
 * 下一轮还得再调一次。省的空间不如浪费的调用贵。
 *
 * ── 为什么连带清掉后面 assistant 消息里的 replay 与推理 ──
 * 这是最不显眼但最必要的一步。推理签名（尤其 OpenAI 系列）是服务商对「它看到的那段历史」
 * 签的名。前面内容一改，签名就对不上了，原样发回去会被拒。
 * 所以腾地方之后，它后面所有轮次的签名和推理都要丢掉——那些推理本来就是为旧内容写的。
 *
 * 注意这里用返回值判断「有没有腾成功」：0 既是「没得腾」，也是循环的退出条件。
 */
export function elideOldest(messages: Message[], { keepReasoning = false } = {}): number {
  const lastTool = messages.findLastIndex((message) => message.role === "tool");
  for (const [index, message] of messages.entries()) {
    if (message.role !== "tool" || index === lastTool) continue;
    const at = message.results.findIndex(elidable);
    if (at < 0) continue;
    const result = message.results[at] as Result;
    const kept = setAside(result);
    const note = kept.output;
    const results = [...message.results];
    results[at] = kept;
    messages[index] = { role: "tool", results };
    for (let later = index + 1; later < messages.length; later++) {
      messages[later] = withoutReplay(messages[later] as Message, { keepReasoning });
    }
    return JSON.stringify(result.output).length - JSON.stringify(note).length;
  }
  return 0;
}

/**
 * 一直腾到请求装进 window 为止，返回腾了几条；腾到没得腾还装不下时返回 undefined。
 *
 * 返回 undefined 是明确信号：调用方（loop.ts）据此判定「上下文实在太大」，
 * 直接以 context 错误结束，而不是反复重试同一个注定失败的请求。
 *
 * 关于「腾完还能不能用上次的测量值」：能。estimateTokens 已经把腾掉的字符按
 * savedCharsPerToken 折算进去了，所以 last 仍然有效，不需要重新测。
 */
export function fitToWindow(
  window: number,
  system: string,
  messages: Message[],
  tools: readonly ToolSpec[],
  maxOutputTokens: number,
  last?: Measured,
  options: { keepReasoning?: boolean } = {},
): number | undefined {
  let elided = 0;
  while (estimateTokens(requestChars(system, messages, tools), maxOutputTokens, last) > window) {
    if (elideOldest(messages, options) === 0) return undefined;
    elided++;
  }
  return elided;
}
