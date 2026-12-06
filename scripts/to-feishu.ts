#!/usr/bin/env node
// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 把一次 agent 的分析结果推送到飞书群机器人。
 *
 * 用法：
 *   ./scripts/to-feishu.ts "分析一下 QQQ 最近走势"
 *   ./scripts/to-feishu.ts --tickers QQQ,SPY "各自最近走势如何"
 *
 * 需要的环境变量（写进 .env 即可，start.sh 会读）：
 *   FEISHU_WEBHOOK       群机器人 Webhook 地址
 *   FEISHU_SECRET        可选。机器人开了"签名校验"时填，没开就不填
 *
 * 设计取舍：不在 agent 里做成工具，而是外部脚本跑完再发。
 * 理由见 docs/longbridge-setup.md —— 定时报告就该是定时任务，不该让模型决定发不发。
 */
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

/** 一条要发出去的分析。 */
type Report = { title: string; question: string; answer: string; seconds: number };

/** 飞书的签名：以 `timestamp\nsecret` 为密钥做 HMAC-SHA256，再 base64。 */
function sign(timestamp: number, secret: string): string {
  return createHmac("sha256", `${timestamp}\n${secret}`).update("").digest("base64");
}

/** 把长文本切成飞书能接受的多条消息（单条上限约 20KB，这里按 30000 字符切）。 */
function chunks(text: string, size = 30000): string[] {
  if (text.length <= size) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > size) {
    // 尽量在换行处切，别把一句话劈开
    const cut = rest.lastIndexOf("\n", size);
    const at = cut > size * 0.6 ? cut : size;
    out.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  if (rest) out.push(rest);
  return out;
}

/** 发一条消息，失败时抛出带飞书错误码的异常。 */
async function send(webhook: string, secret: string | undefined, text: string): Promise<void> {
  const body: Record<string, unknown> = {
    msg_type: "text",
    content: { text },
  };
  if (secret) {
    const timestamp = Math.floor(Date.now() / 1000);
    body.timestamp = String(timestamp);
    body.sign = sign(timestamp, secret);
  }
  const response = await fetch(webhook, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = (await response.json()) as { code?: number; msg?: string; StatusCode?: number };
  const code = answer.code ?? answer.StatusCode ?? -1;
  if (!response.ok || code !== 0) {
    throw new Error(`飞书返回失败：HTTP ${response.status} code=${code} ${answer.msg ?? ""}`);
  }
}

/** 跑一次 agent，返回它的完整回答和用量。 */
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
      const lines = out.trimEnd().split("\n");
      // 用量行（"3s, 27.4k tokens in, 248 out"）走的是 stderr，不在 stdout 里
      const match = /^(\d+(?:\.\d+)?)s,.*tokens in/.exec(err.trim().split("\n").at(-1)?.trim() ?? "");
      const body = lines;
      // 长桥的 SDK 会把自己的行情权限表打印到 stdout，是开头一段连续的表格；从第一行
      // 非表格内容开始，才是真正的回答。
      const isTable = (line: string) => /^\s*[+|]/.test(line);
      let start = 0;
      while (start < body.length && (isTable(body[start] as string) || body[start]?.trim() === "")) {
        start += 1;
      }
      const answer = body.slice(start).join("\n").trim();
      resolvePromise({
        title: "TradingAgents 分析",
        question,
        answer,
        seconds: match ? Number(match[1]) : 0,
      });
    });
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const webhook = process.env.FEISHU_WEBHOOK?.trim();
  const secret = process.env.FEISHU_SECRET?.trim();

  if (!webhook) {
    console.error("未设置 FEISHU_WEBHOOK：请在 .env 里填入飞书群机器人的 Webhook 地址");
    process.exit(2);
  }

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
  console.log(`完成：${report.seconds}s，回答 ${report.answer.length} 字`);

  if (!report.answer) {
    console.error("agent 没有给出回答，不发送");
    process.exit(1);
  }

  const header = `【${report.title}】\n${report.question}\n\n`;
  const footer = `\n\n—— 耗时 ${report.seconds}s`;
  const whole = `${header}${report.answer}${footer}`;

  const parts = chunks(whole);
  for (const [at, part] of parts.entries()) {
    const text = parts.length > 1 ? `(${at + 1}/${parts.length})\n${part}` : part;
    await send(webhook, secret, text);
  }
  console.log(`已发送到飞书（${parts.length} 条）`);
}

await main();
