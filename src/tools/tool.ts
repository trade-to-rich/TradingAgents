// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 「工具」在这个系统里的定义：模型读到的名字与描述、校验参数用的 schema、
 * 以及引擎在它设定的上下文里执行的那个函数。
 *
 * ── 四个字段各解决什么问题 ──
 * - name + description：模型决定「要不要调、调哪个」的唯一依据。写不好工具就没人用。
 * - input schema：模型给的参数不可信，必须校验。这是第一道防线。
 * - run：真正干活的部分。
 * - output schema：工具自己返回的东西也不可信（代码是人写的），这是第二道防线。
 *
 * 为什么两道校验都要：输入错是「模型理解错」，输出错是「我们自己写错」。
 * 两者的修法完全不同，不能合成一道。
 */
import { z } from "zod";
import type { Clock } from "../contracts/index.js";
import type { EvidenceScope } from "./evidence-store.js";
import type { PreviewSpec } from "./preview.js";
import { ID, NAME_CHARS, referenceTo } from "./references.js";

/**
 * 一次调用运行时的上下文。只有 signal 一定有，其余按需给：
 * - signal：取消开关。工具必须在长耗时操作中检查它，否则取消后还在跑。
 * - clock：运行的时钟。为什么不让工具自己 new Date()——评测和回放要能固定时间。
 * - evidence：这一轮的结果记录区，用来读取之前的结果、写入自己的。
 * - call：本次调用的 id，让工具启动的东西（比如子 agent 运行）能说出是谁启的。
 */
export type ToolContext = {
  signal: AbortSignal;
  clock?: Clock;
  evidence?: EvidenceScope;
  /** The id of the call being run, so what it starts (an agent's run) can say which call started it. */
  call?: string;
};

/**
 * 结果的出身：谁给的、之前谁失败了、读者必须知道什么、它描述的是哪一段。
 *
 * 这一整块是「可追溯」的载体。金融场景里一个数字没有来源和时点，
 * 就等于没有价值——没法复核，也没法判断它是否已经过期。
 */
export type Provenance = {
  /** 实际给出答案的数据源，按界面显示的名字（如「长桥」）。 */
  source: string;
  /** 在它之前失败、因而被跳过的源。留着是为了排查「为什么用了备用源」。 */
  after?: string[];
  /** 读者必须知道的提示，比如「这次用的是备用源」或「这是连续合约」。会直接进模型上下文。 */
  notes?: string[];
  /** 它描述的对象：一个标的、一个货币对、一条序列。 */
  subject?: string;
  /** 数据描述到哪一天。这是判断「新不新」的唯一依据，缺了模型就分不清今天和上周。 */
  as_of?: string;
  /**
   * 这份数据能否随会话同步到远端。
   *
   * 为什么要单独标：同步是把会话上传到 Tauric。只有 Tauric 自己的数据、
   * 或者从这类数据算出来的结果才允许跟着走；第三方源（长桥等）的数据留在本地。
   * 标错的后果是把不该外传的数据传出去了。
   */
  syncs?: true;
};

/**
 * 一个工具的类型。它的答案是数据（会按 output 校验、被记录成带编号的 evidence、
 * 由渲染器写成文本）；或者，对 control 型工具来说，是它自己措辞的一句话。
 *
 * ── kind 决定运行时行为，不只是分类标签 ──
 * - data：从数据源读。结果带 provenance，会被记录。
 * - compute：从给定值推导。参数里可以有引用（{"ref":"e7","path":"closes"}），
 *   引擎会在校验之前先把引用换成真实数据。结果来源记为「computed」。
 * - agent：子 agent 的报告。也是 evidence，来源写那个 agent。
 * - control：记账或流程控制（保存笔记、显示计划、问用户）。不记录、不加头。
 *
 * ── 三个可选的表达字段 ──
 * - output：数据要对齐的形状。只回一句话的工具不需要。
 * - table：payload 里那几个等长数组，横过来写成一张表，列顺序就是这个数组的顺序。
 *   为什么需要它：默认渲染只把「全是字符串的数组」认成列表，数字数组会写成 JSON，
 *   行情数据用默认渲染是一坨不可读的东西。
 * - render：工具自己措辞的正文行。必须把内容控制在 `room` 个字符内；
 *   要是写不下，得在结尾说明剩下的在哪（`ref:<id>.<field>`，或者告诉你用哪个参数翻页）。
 *   这个约束写在类型里，因为超了就会把上下文挤爆，不是「写得难看一点」的问题。
 */
export type Tool<Input extends z.ZodType = z.ZodType, Output extends z.ZodType = z.ZodType> =
  | (ToolShape<Input, Output> & {
      kind: "data" | "compute" | "agent";
      run(input: z.output<Input>, context: ToolContext): Promise<ToolAnswer<z.output<Output>>>;
    })
  | (ToolShape<Input, Output> & {
      kind: "control";
      /**
       * 触顶之后还允许跑。用于记账类工具（记录决策、显示计划）：
       * 研究停了，但把「已经查到什么」交付出去的动作不能停，否则用户什么都拿不到。
       */
      runsAtCap?: true;
      run(input: z.output<Input>, context: ToolContext): Promise<ToolAnswer<z.output<Output>> | ToolReply>;
    });

/** 每个工具都要声明的东西（kind 与 run 之外的共用部分）。 */
type ToolShape<Input extends z.ZodType, Output extends z.ZodType> = {
  name: string;
  description: string;
  input: Input;
  output?: Output;
  parallelSafe: boolean;
  table?: readonly string[];
  /**
   * 这条结果整份读取，不做字符截断。
   *
   * 为什么只给子 agent 的报告开这个口子：报告的价值在于论证的完整性，中间截一刀等于毁了它。
   * 而且它的长度本来就被 agent 自己的输出上限管住了，不会无限长。
   */
  whole?: true;
  /**
   * 参数没通过 schema 校验时附在错误后面的修正提示（一段正确写法的示例）。
   *
   * 为什么要这个字段：schema 校验发生在 run 之前，工具没法在 run 里补提示；
   * 而 zod 的错误只说「expected string, received object」，模型多半再猜一次还是错。
   * 把示例挂在工具上，校验失败的那条消息本身就告诉它下一步怎么改。
   */
  inputHint?: string;
  /**
   * 这次调用的「几个字说明」，给人看，如「NVDA 利润表，季度」。
   *
   * 两个细节：
   * - 引用在这里已经被换成它代表的标的（e7 → QQQ），因为人看的界面不该出现内部编号。
   * - 调用完成后才有 result，所以可以用返回值再优化标签（比如用文章标题代替它的 id）。
   * 不实现时退回「参数拼起来」。
   */
  label?(input: z.output<Input>, result?: z.output<Output>): string;
  render?(payload: z.output<Output>, at: { id?: string; room: number }): string[];
  /**
   * 给人看的预览表格（preview.ts）：一个 hint 列表，取第一个「payload 形状对得上」的。
   * 一个都没有时，退回「模型读到文本的前几行」。
   *
   * 为什么要单独定义而不复用 render：模型需要完整（能引用每个数字），
   * 人需要一眼看清（只放关键几列）。两者取舍不同，所以分两份。
   */
  preview?: readonly PreviewSpec[];
};

/** 工具交回的结构化答案：数据 + 出身 + 一行摘要，外加两个特殊用途的字段。 */
export type ToolAnswer<Payload> = {
  payload: Payload;
  provenance: Provenance;
  /** 给人看的一行摘要，不带编号；不设则取 payload 的第一行。 */
  summary?: string;
  /** 这条不是在展示自己的结果，而是在重新展示某个已记录的结果（evidence 工具用）；本身不记录。 */
  shows?: string;
  /** 当展示的是别的工具的结果时，按那个工具的写法写（表头、渲染函数、是否整份读）。 */
  as?: Pick<Tool, "table" | "render" | "whole">;
};

/**
 * control 工具用自己措辞的回复（「已保存。」、skill 的正文）。
 * 模型原样读 text，什么都不记录——所以它没有标题、没有编号、没有出身。
 */
type ToolReply = {
  text: string;
  /** 给人看的一行；不设则取 text 的第一行。 */
  summary?: string;
  /**
   * 这一步之后整次运行结束，用这句话作为收尾（比如向用户提问，接下来轮到用户说）。
   *
   * 注意「这一步的其他调用仍然会跑完」——不是立刻中断。
   * 为什么：模型一步里可能同时问用户一件事、又保存一条笔记，粗暴打断会丢掉那个保存。
   */
  ends?: string;
};

/** 声明一个工具。只是原样返回，作用是把泛型悄悄对齐到 run 的入参与返回值上。 */
export function defineTool<Input extends z.ZodType, Output extends z.ZodType>(
  tool: Tool<Input, Output>,
): Tool<Input, Output> {
  return tool;
}

const REFERENCE = z
  .object({
    ref: z.string().regex(ID).describe("The result's id"),
    path: z
      .string()
      .optional()
      .describe("A part of its data, such as closes or closes[-1]; all of it when left out"),
  })
  .strict()
  .describe(
    `a reference to an earlier result's data, such as ${referenceTo("e7", "closes")} or ${referenceTo("e7", "closes[-1]")}`,
  );

/** A value the model may give directly or as a reference to an earlier result. */
export function refable<T extends z.ZodType>(schema: T) {
  return z.union([schema, REFERENCE]);
}

/** 每个 wholeResult 声明过的「模型看到的属性」，按 schema 对象索引。 */
const WHOLE = new WeakMap<object, Record<string, unknown>>();

/**
 * 「把某条早先的结果整份传进来」这种参数的 schema。
 *
 * 几个要点：
 * - what 是一句说明，告诉模型该传哪类结果（如「一个 price_history 结果」），会写进参数描述。
 * - named=true 时额外允许一个 label，让模型给它起个名字，出现在输出里。
 * - 引用在校验参数之前就已经被替换成真实数据了，所以校验读到的是那条结果的记录，
 *   而模型看到的写法始终是 {"ref": "e7"}（不带 path）——见 inputSchema。
 */
export function wholeResult(what: string, { named = false }: { named?: boolean } = {}) {
  const schema = z
    .record(z.string(), z.unknown())
    .describe(
      named
        ? `${what}, referenced whole: ${referenceTo("e7")}, or with a name for it, {"ref":"e7","label":"NVDA"}`
        : `${what}, referenced whole: ${referenceTo("e7")}`,
    );
  WHOLE.set(schema, {
    ref: { type: "string", pattern: ID.source, description: "The result's id" },
    ...(named
      ? {
          label: {
            type: "string",
            minLength: 1,
            maxLength: NAME_CHARS,
            description: "A name for it, such as its symbol",
          },
        }
      : {}),
  });
  return schema;
}

/** The JSON Schema of a tool's arguments, as the model reads it. */
export function inputSchema(tool: Pick<Tool, "input">): Record<string, unknown> {
  return z.toJSONSchema(tool.input, {
    io: "input",
    override: ({ zodSchema, jsonSchema }) => {
      const properties = WHOLE.get(zodSchema);
      if (!properties) return;
      const { description } = jsonSchema;
      for (const key of Object.keys(jsonSchema)) delete (jsonSchema as Record<string, unknown>)[key];
      Object.assign(jsonSchema, {
        type: "object",
        properties,
        required: ["ref"],
        additionalProperties: false,
        description,
      });
    },
  });
}

/**
 * 工具「拒绝按要求回答」：比如拿一条价格序列去喂一个只吃数值的工具。
 *
 * 为什么要专门一个错误类型：这不是 bug，是用法错了。所以调用记为失败，
 * 但 message 要清楚地告诉模型「你该怎么做」，让它在下一步改对，而不是反复撞同一堵墙。
 */
export class ToolRefusalError extends Error {
  override readonly name = "ToolRefusalError";
}
