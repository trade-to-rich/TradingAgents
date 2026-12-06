#!/usr/bin/env node
// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 把一次 agent 的分析结果推送到飞书。
 *
 * 走企业自建应用（不是群机器人 Webhook）：应用凭证换 tenant_access_token，再往群里发消息。
 * 差别在于应用能做的事更多（私聊、@人、读文档），代价是多一步换 token。
 *
 * 用法：
 *   ./feishu.sh "分析一下 QQQ 最近走势"
 *
 * 需要的环境变量（写在 .env 里）：
 *   FEISHU_APP_ID       应用凭证的 App ID（cli_ 开头）
 *   FEISHU_APP_SECRET   应用凭证的 App Secret
 *   FEISHU_CHAT_ID      目标群的 chat_id（oc_ 开头）
 *
 * 设计取舍：不在 agent 里做成工具，而是外部脚本跑完再发。定时报告就该是定时任务，
 * 不该让模型决定发不发。理由见 docs/feishu-notify.md。
 */
import { spawn } from "node:child_process";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTrace, fileName, render } from "./trace-log.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const BASE = "https://open.feishu.cn/open-apis";

/** 一条要发出去的分析。 */
type Report = { question: string; answer: string; seconds: number };

/** 飞书机器人能发的一条纯文本消息的上限（字符）。超过就切。 */
const CHUNK = 30000;

/** 应用凭证换来的访问令牌，两小时有效；一次进程内复用。 */
let cached: { token: string; until: number } | undefined;

async function tenantToken(appId: string, appSecret: string): Promise<string> {
  if (cached && cached.until > Date.now()) return cached.token;
  const response = await fetch(`${BASE}/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const answer = (await response.json()) as {
    code?: number;
    msg?: string;
    tenant_access_token?: string;
    expire?: number;
  };
  if (!response.ok || answer.code !== 0 || !answer.tenant_access_token) {
    throw new Error(
      `换 tenant_access_token 失败：HTTP ${response.status} code=${answer.code} ${answer.msg ?? ""}`,
    );
  }
  // 提前一分钟过期，避免边界上刚好失效
  cached = {
    token: answer.tenant_access_token,
    until: Date.now() + (answer.expire ?? 7200) * 1000 - 60_000,
  };
  return cached.token;
}

/** 往群里发一条纯文本。 */
async function sendText(token: string, chatId: string, text: string): Promise<void> {
  const response = await fetch(`${BASE}/im/v1/messages?receive_id_type=chat_id`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      receive_id: chatId,
      msg_type: "text",
      content: JSON.stringify({ text }),
    }),
  });
  const answer = (await response.json()) as { code?: number; msg?: string };
  if (!response.ok || answer.code !== 0) {
    throw new Error(`发消息失败：HTTP ${response.status} code=${answer.code} ${answer.msg ?? ""}`);
  }
}

/** 按字符数切分，尽量在换行处断开。 */
function chunks(text: string, size = CHUNK): string[] {
  if (text.length <= size) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > size) {
    const cut = rest.lastIndexOf("\n", size);
    const at = cut > size * 0.6 ? cut : size;
    out.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  if (rest) out.push(rest);
  return out;
}

/** 跑一次 agent，返回它的回答和耗时。 */
/**
 * 跑一次 agent，同时留下执行轨迹。
 *
 * 用 `--json` 读事件流：答案从 `model.text.delta` 拼出来，轨迹交给 trace-log 的渲染器。
 * 这样一次运行既有答案、又有日志，不用跑两遍。
 */
function analyze(question: string, limit?: string, logDir?: string): Promise<Report> {
  return new Promise((resolvePromise, reject) => {
    const args = ["src/cli/main.tsx", "-p", question, "--json"];
    if (limit) args.push("--limit", limit);
    const child = spawn(resolve(ROOT, "node_modules/.bin/bun"), args, {
      cwd: ROOT,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const startedAt = Date.now();
    const envelopes: string[] = [];
    // 最后一条 agent.completed 的报告就是答案；没有就用拼起来的正文
    let finalReport = "";
    // 模型写在答案前的说明性文字，兜底用
    const narrations: string[] = [];
    let current = "";
    let err = "";
    let buffer = "";

    child.stdout.on("data", (data: Buffer) => {
      buffer += data.toString();
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      for (const line of parts) {
        const text = line.trim();
        if (!text.startsWith("{")) continue;
        envelopes.push(text);
        let event: { type: string } & Record<string, unknown>;
        try {
          event = (JSON.parse(text) as { event: { type: string } & Record<string, unknown> }).event;
        } catch {
          continue;
        }
        if (event.type === "model.text.delta" && typeof event.text === "string") {
          current += event.text;
        } else if (event.type === "agent.completed") {
          if (typeof event.report === "string" && event.report.trim()) finalReport = event.report;
          if (current.trim()) narrations.push(current.trim());
          current = "";
        } else if (event.type === "agent.started") {
          current = "";
        }
      }
    });
    child.stderr.on("data", (data: Buffer) => {
      err += data.toString();
    });

    child.on("close", (code) => {
      if (buffer.trim().startsWith("{")) envelopes.push(buffer.trim());
      if (code !== 0) {
        reject(new Error(`agent 退出码 ${code}${err ? `：${err.trim().slice(0, 400)}` : ""}`));
        return;
      }
      // --json 模式不打印用量行，耗时自己算，比解析输出可靠
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      const answer = finalReport.trim() || narrations.at(-1) || current.trim();

      // 轨迹是副产物：解析或落盘失败都不该让推送失败
      void (async () => {
        if (!logDir) return;
        try {
          const trace = buildTrace(envelopes);
          if (!trace) return;
          await mkdir(logDir, { recursive: true });
          const name = fileName(trace);
          await writeFile(join(logDir, name), render(trace), "utf8");
          const calls = trace.runs.reduce((sum, run) => sum + run.calls.length, 0) + trace.mainCalls.length;
          await appendFile(
            join(logDir, "index.md"),
            `- ${new Date(trace.startedAt).toLocaleString("zh-CN")} · [${trace.question}](${encodeURI(name)})` +
              ` · ${trace.runs.length} agent / ${calls} 工具\n`,
            "utf8",
          );
          console.log(`轨迹已写入：logs/${name}`);
        } catch (problem) {
          console.error(`轨迹写入失败（不影响推送）：${(problem as Error).message}`);
        }
      })();

      resolvePromise({ question, answer, seconds });
    });
  });
}

async function main(): Promise<void> {
  const appId = process.env.FEISHU_APP_ID?.trim();
  const appSecret = process.env.FEISHU_APP_SECRET?.trim();
  const chatId = process.env.FEISHU_CHAT_ID?.trim();

  const missing = [
    ["FEISHU_APP_ID", appId],
    ["FEISHU_APP_SECRET", appSecret],
    ["FEISHU_CHAT_ID", chatId],
  ].filter(([, value]) => !value);
  if (missing.length > 0) {
    console.error(`未设置：${missing.map(([name]) => name).join(", ")}（请在 .env 里填入）`);
    process.exit(2);
  }

  const argv = process.argv.slice(2);
  let limit: string | undefined;
  let logDir: string | undefined = join(ROOT, "logs");
  const questionParts: string[] = [];
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at] as string;
    if (arg === "--limit") {
      limit = argv[at + 1];
      at += 1;
    } else if (arg === "--no-log") {
      logDir = undefined;
    } else {
      questionParts.push(arg);
    }
  }
  const question = questionParts.join(" ").trim() || "分析一下 QQQ 今天的走势";

  console.log(`提问：${question}`);
  const report = await analyze(question, limit, logDir);

  // 先把回答打到终端：从 start.sh 调用时，这是用户唯一能看到内容的地方。
  console.log("");
  console.log(report.answer);
  console.log("");
  console.log(`完成：${report.seconds}s，回答 ${report.answer.length} 字`);

  if (!report.answer) {
    console.error("agent 没有给出回答，不发送");
    process.exit(1);
  }

  const header = `【QQQ 日报】\n${report.question}\n\n`;
  const footer = `\n\n—— 耗时 ${report.seconds}s`;
  const whole = `${header}${report.answer}${footer}`;
  const parts = chunks(whole);

  const token = await tenantToken(appId as string, appSecret as string);
  for (const [at, part] of parts.entries()) {
    const text = parts.length > 1 ? `(${at + 1}/${parts.length})\n${part}` : part;
    await sendText(token, chatId as string, text);
  }
  console.log(`已发送到飞书（${parts.length} 条）`);
}

await main();
