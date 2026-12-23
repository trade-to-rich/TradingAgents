// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Local call-chain viewer for one TradingAgents session.
 *
 * Default: write a self-contained HTML (data embedded, opens directly).
 * --live: serve the same view over 127.0.0.1 with SSE tailing of the session log.
 *
 * Usage:
 *   bun scripts/trace-ui.ts [session-id-or-prefix] [--out path.html] [--no-open]
 *   bun scripts/trace-ui.ts [session-id-or-prefix] --live [--port 8787] [--no-open]
 */
import { spawn } from "node:child_process";
import { open as openFile, readdir, readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { homeDir, SESSIONS_DIR } from "../src/config/index.js";
import type { EventEnvelope } from "../src/contracts/index.js";
import { buildTrace } from "../src/observe/trace.js";
import {
  openHtml,
  parseEventLines,
  tracePage,
  tracePayload,
  writeStandaloneHtml,
} from "../src/observe/trace-html.js";

const HOME = homeDir();
const SESSIONS = join(HOME, SESSIONS_DIR);
const POLL_MS = 400;

type SessionItem = { id: string; size: number; mtime: number };

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

function json(res: ServerResponse, value: unknown): void {
  send(res, 200, "application/json; charset=utf-8", JSON.stringify(value));
}

async function sessions(): Promise<SessionItem[]> {
  const names = await readdir(SESSIONS).catch(() => [] as string[]);
  const files = names.filter((name) => name.endsWith(".jsonl"));
  const items = await Promise.all(
    files.map(async (name) => {
      const info = await stat(join(SESSIONS, name)).catch(() => undefined);
      return { id: name.slice(0, -6), size: info?.size ?? 0, mtime: info?.mtimeMs ?? 0 };
    }),
  );
  return items.sort((a, b) => b.mtime - a.mtime);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let port = 0;
  let open = true;
  let live = false;
  let out = "";
  let wanted = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--port") port = Number(argv[++i] ?? 0);
    else if (arg === "--out") out = argv[++i] ?? "";
    else if (arg === "--live") live = true;
    else if (arg === "--no-open") open = false;
    else if (!arg.startsWith("--")) wanted = arg;
  }
  const list = await sessions();
  const match = wanted ? list.find((s) => s.id === wanted || s.id.startsWith(wanted)) : list[0];
  if (!match) {
    console.error(wanted ? `会话未找到：${wanted}` : `没有会话文件：${SESSIONS}`);
    process.exit(1);
  }

  if (!live) {
    const target = out || join(process.cwd(), "logs", `trace-${match.id.slice(0, 8)}.html`);
    await writeStandaloneHtml(HOME, match.id, target);
    console.log(`调用链 HTML：${target}`);
    if (open) openHtml(target);
    return;
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/sessions") return json(res, await sessions());
    const id = url.searchParams.get("session") ?? match.id;
    const path = join(SESSIONS, `${id}.jsonl`);
    if (url.pathname === "/") return send(res, 200, "text/html; charset=utf-8", tracePage());
    if (url.pathname === "/api/tree") {
      const envelopes = parseEventLines(await readFile(path, "utf8").catch(() => ""));
      return send(
        res,
        200,
        "application/json; charset=utf-8",
        tracePayload(id, buildTrace(envelopes, id), envelopes),
      );
    }
    if (url.pathname === "/api/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      let offset = 0;
      let tailBuf = Buffer.alloc(0);
      const envelopes: EventEnvelope[] = [];
      let timer: ReturnType<typeof setInterval> | undefined;
      const tick = async () => {
        if (res.destroyed) return;
        try {
          const info = await stat(path);
          if (info.size < offset) {
            offset = 0;
            tailBuf = Buffer.alloc(0);
            envelopes.length = 0;
          }
          if (info.size === offset) return;
          const fh = await openFile(path, "r");
          const buf = Buffer.alloc(info.size - offset);
          await fh.read(buf, 0, buf.length, offset);
          await fh.close();
          const chunk = Buffer.concat([tailBuf, buf]);
          const cut = chunk.lastIndexOf(0x0a);
          if (cut < 0) {
            tailBuf = chunk;
            return;
          }
          tailBuf = chunk.subarray(cut + 1);
          offset += cut + 1;
          const fresh = parseEventLines(chunk.subarray(0, cut + 1).toString("utf8"));
          if (!fresh.length) return;
          envelopes.push(...fresh);
          res.write(`data: ${tracePayload(id, buildTrace(envelopes, id), envelopes)}\n\n`);
        } catch {
          // 文件还没出现或被轮转，下一轮再读
        }
      };
      await tick();
      timer = setInterval(tick, POLL_MS);
      res.on("close", () => clearInterval(timer));
      return;
    }
    return send(res, 404, "text/plain; charset=utf-8", "not found");
  });

  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    const actual = typeof address === "object" && address ? address.port : port;
    const url = `http://127.0.0.1:${actual}/?session=${encodeURIComponent(match.id)}`;
    console.log(`调用链 UI：${url}`);
    if (open) spawn("open", [url], { stdio: "ignore" }).on("error", () => undefined);
  });
}

await main();
