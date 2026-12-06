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
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
function analyze(question: string, limit?: string): Promise<Report> {
  return new Promise((resolvePromise, reject) => {
    const args = ["src/cli/main.tsx", "-p", question];
    if (limit) args.push("--limit", limit);
    const child = spawn(resolve(ROOT, "node_modules/.bin/bun"), args, {
      cwd: ROOT,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (data: Buffer) => {
      out += data.toString();
    });
    child.stderr.on("data", (data: Buffer) => {
      err += data.toString();
    });
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`agent 退出码 ${code}${err ? `：${err.trim().slice(0, 400)}` : ""}`));
        return;
      }
      // 用量行（"3s, 27.4k tokens in, 248 out"）走的是 stderr，不在 stdout 里
      const usage = err.trim().split("\n").at(-1)?.trim() ?? "";
      const match = /^(\d+(?:\.\d+)?)s,.*tokens in/.exec(usage);
      // 长桥 SDK 把行情权限表打印到 stdout，是开头一段连续的表格；从第一行非表格内容开始才是回答
      const lines = out.trimEnd().split("\n");
      const isTable = (line: string) => /^\s*[+|]/.test(line);
      let start = 0;
      while (start < lines.length && (isTable(lines[start] as string) || lines[start]?.trim() === "")) {
        start += 1;
      }
      resolvePromise({
        question,
        answer: lines.slice(start).join("\n").trim(),
        seconds: match ? Number(match[1]) : 0,
      });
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
  const questionParts: string[] = [];
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at] as string;
    if (arg === "--limit") {
      limit = argv[at + 1];
      at += 1;
    } else {
      questionParts.push(arg);
    }
  }
  const question = questionParts.join(" ").trim() || "分析一下 QQQ 今天的走势";

  console.log(`提问：${question}`);
  const report = await analyze(question, limit);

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
