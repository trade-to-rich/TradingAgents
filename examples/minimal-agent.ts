#!/usr/bin/env bun
/**
 * agent 最小循环：把白板上的伪代码写成能跑的代码。
 *
 * 运行：./node_modules/.bin/bun examples/minimal-agent.ts
 *
 * 这个文件故意不用框架、不引项目里的任何模块，只依赖 fetch。
 * 目的是把「一个 agent 到底在循环什么」讲到最干净：
 *
 *   消息历史 + 工具 → 模型 → 有 tool_calls 就执行、把结果加回历史、再来一次
 *                                    → 没有 tool_calls 就把它当答案，结束
 *
 * 到这里就结束了，一个 agent 的全部骨架就这些。
 * 生产环境在每一处加的东西（预算、裁剪、重试、并发、落盘）都是围绕这个骨架上补的。
 */

// ─────────────────────────────────────────────────────────────
// 1. 类型：只有三样东西
// ─────────────────────────────────────────────────────────────

/** 一条消息。生产里还有 system、tool 分开的类型，这里合并成 role + content 够用。 */
type Message = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** 只有 assistant 要调工具时才有 */
  tool_calls?: ToolCall[];
  /** 只有 tool 消息才有：回应哪一次调用 */
  tool_call_id?: string;
};

type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string }; // arguments 是 JSON 字符串
};

/** 一个工具的声明：名字、给模型看的说明、参数 schema。 */
type ToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
  /** 真正执行的函数 */
  run: (args: Record<string, unknown>) => Promise<string>;
};

// ─────────────────────────────────────────────────────────────
// 2. 工具：注册表就是一个 Map
// ─────────────────────────────────────────────────────────────

const TOOLS: ToolSpec[] = [
  {
    name: "get_price",
    description: "查一只 ETF 最新价格。参数 symbol 是代码，比如 QQQ。",
    parameters: {
      type: "object",
      properties: { symbol: { type: "string", description: "ETF 代码" } },
      required: ["symbol"],
    },
    // 假数据，真实环境这里换成 HTTP 请求
    run: async ({ symbol }) => {
      const table: Record<string, number> = { QQQ: 644.16, SPY: 612.3, TLT: 80.63 };
      const price = table[String(symbol).toUpperCase()];
      return price === undefined
        ? JSON.stringify({ error: `没有 ${symbol} 的数据` })
        : JSON.stringify({ symbol, price, as_of: "2026-12-07" });
    },
  },
  {
    name: "multiply",
    description: "算两个数的乘积，用于避免模型自己心算。",
    parameters: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    },
    run: async ({ a, b }) => JSON.stringify({ result: Number(a) * Number(b) }),
  },
];

const byName = new Map(TOOLS.map((t) => [t.name, t]));

// ─────────────────────────────────────────────────────────────
// 3. 模型调用：一次请求，返回消息（可能带 tool_calls）
// ─────────────────────────────────────────────────────────────

const MODEL = process.env.AGENT_MODEL ?? "deepseek-chat";
const BASE_URL = process.env.AGENT_BASE_URL ?? "https://api.deepseek.com";
const API_KEY = process.env.DEEPSEEK_API_KEY ?? "";

async function callModel(messages: Message[]): Promise<Message> {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model: MODEL,
      messages,
      tools: TOOLS.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
      // 上限：生产里这个值同时决定「估算窗口」和「截断判定」
      max_tokens: 2048,
    }),
  });

  if (!res.ok) throw new Error(`模型请求失败 ${res.status}: ${await res.text()}`);

  const json = (await res.json()) as {
    choices: { message: Message; finish_reason: string }[];
  };
  const choice = json.choices[0];
  if (!choice) throw new Error("模型没有返回任何 choice");

  // finish_reason 是 agent 必须读的字段：
  //   "stop"       正常说完
  //   "tool_calls" 要调工具
  //   "length"     被 max_tokens 截断 ← 生产里要处理，这里只提示
  if (choice.finish_reason === "length") {
    console.warn("⚠️  输出被 max_tokens 截断");
  }
  return choice.message;
}

// ─────────────────────────────────────────────────────────────
// 4. 最小循环：整个 agent 的核心，只有这十几行
// ─────────────────────────────────────────────────────────────

const MAX_STEPS = 8; // 没有这个上限，模型可能无限调工具

async function runAgent(question: string): Promise<string> {
  const messages: Message[] = [
    { role: "system", content: "你是一个简洁的助手。需要数据时调用工具，不要自己编数字。" },
    { role: "user", content: question },
  ];

  for (let step = 1; step <= MAX_STEPS; step++) {
    // ① 调模型
    const reply = await callModel(messages);

    // ② 把模型的回复加进历史（无论它要调工具还是给答案）
    messages.push(reply);

    // ③ 没有工具调用 → 这就是最终答案，退出循环
    if (!reply.tool_calls?.length) {
      return reply.content;
    }

    // ④ 有工具调用 → 逐个执行，结果作为 tool 消息加回历史
    for (const call of reply.tool_calls) {
      const tool = byName.get(call.function.name);
      let output: string;

      if (!tool) {
        // 工具不存在也要回一条，否则历史里 tool_call 没有对应结果，下一轮请求会 400
        output = JSON.stringify({ error: `没有名为 ${call.function.name} 的工具` });
      } else {
        try {
          const args = JSON.parse(call.function.arguments) as Record<string, unknown>;
          output = await tool.run(args);
        } catch (error) {
          // 错误也要回灌给模型，让它自己纠正，而不是让程序崩掉
          output = JSON.stringify({ error: String(error) });
        }
      }

      messages.push({
        role: "tool",
        tool_call_id: call.id, // ← 必须和调用的 id 对上，这是配对的唯一凭据
        content: output,
      });
    }

    // ⑤ 回到 ①，带着工具结果再问一次
  }

  // 步数用完还没给答案：生产里这里应该强制收尾（WRAP_UP），而不是返回空
  return "已达到最大步数，未得出结论。";
}

// ─────────────────────────────────────────────────────────────
// 5. 跑起来
// ─────────────────────────────────────────────────────────────

if (!API_KEY) {
  console.error("请先设置 DEEPSEEK_API_KEY，例如：");
  console.error("  set -a; source .env; set +a");
  console.error("  ./node_modules/.bin/bun examples/minimal-agent.ts");
  process.exit(1);
}

const answer = await runAgent("QQQ 现在多少钱？如果买 3 股要花多少？");
console.log("\n结论：", answer);
