// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Self-contained call-chain HTML for one session: buildTrace() output is embedded as JSON so the
 * file can be opened directly in a browser or preview panel, with no local server.
 */
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SESSIONS_DIR } from "../config/index.js";
import { type EventEnvelope, parseEnvelope } from "../contracts/index.js";
import { buildTrace, type TraceTree } from "./trace.js";

type CallDetail = { args?: unknown; summary?: string; chars?: number; evidence?: string; error?: string };

/** Parse the `kind:"event"` lines of a session log, ignoring torn or unknown lines. */
export function parseEventLines(chunk: string): EventEnvelope[] {
  const out: EventEnvelope[] = [];
  for (const line of chunk.split("\n")) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof raw !== "object" || raw === null || (raw as { kind?: string }).kind !== "event") continue;
    const parsed = parseEnvelope((raw as { envelope?: unknown }).envelope);
    if (parsed.ok && parsed.value) out.push(parsed.value);
  }
  return out;
}

function callDetails(envelopes: readonly EventEnvelope[]): Record<string, CallDetail> {
  const out: Record<string, CallDetail> = {};
  for (const { event } of envelopes) {
    if (event.type === "tool.called") {
      out[event.call] = { args: event.args };
    } else if (event.type === "tool.completed") {
      const item: CallDetail = out[event.call] ?? {};
      item.summary = event.summary;
      if (event.chars !== undefined) item.chars = event.chars;
      if (event.evidence) item.evidence = event.evidence;
      out[event.call] = item;
    } else if (event.type === "tool.failed") {
      const item: CallDetail = out[event.call] ?? {};
      item.error = event.error?.message;
      out[event.call] = item;
    }
  }
  return out;
}

export function tracePayload(
  session: string,
  trees: TraceTree[],
  envelopes: readonly EventEnvelope[],
): string {
  return JSON.stringify({ session, trees, calls: callDetails(envelopes) });
}

export function tracePage(embedded = ""): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TradingAgents · 调用链</title><style>
:root{--fg:#1f2328;--muted:#59636e;--bd:#d0d7de;--bg:#f6f8fa;--card:#fff;--blue:#0969da;--green:#1a7f37;--red:#cf222e;--amber:#9a6700}
@media(prefers-color-scheme:dark){:root{--fg:#e6edf3;--muted:#9198a1;--bd:#30363d;--bg:#0d1117;--card:#161b22;--blue:#79c0ff;--green:#3fb950;--red:#f85149;--amber:#d29922}}
*{box-sizing:border-box}body{margin:0;padding:20px;background:var(--bg);color:var(--fg);font:13px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
header{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:14px}h1{font-size:16px;margin:0;font-weight:600}
select,button{font:inherit;color:var(--fg);background:var(--card);border:1px solid var(--bd);border-radius:6px;padding:5px 9px}
button{cursor:pointer}.dot{width:8px;height:8px;border-radius:50%;background:var(--muted)}.dot.live{background:var(--green)}
#summary{color:var(--muted);font-size:12px;margin-bottom:14px}
.turn{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:12px 14px;margin-bottom:14px}
.q{font-weight:600;font-size:14px;margin-bottom:6px}.meta{color:var(--muted);font-size:12px}
details{margin:6px 0}summary{cursor:pointer;padding:3px 0;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.badge{font-size:11px;border:1px solid var(--bd);border-radius:9px;padding:0 6px;color:var(--muted)}
.badge.completed,.badge.ok{color:var(--green);border-color:var(--green)}
.badge.failed,.badge.capped{color:var(--red);border-color:var(--red)}
.badge.open,.badge.cancelled{color:var(--amber);border-color:var(--amber)}
.node-run{border-left:2px solid var(--blue);padding-left:10px}.node-step{border-left:2px solid var(--bd);padding-left:10px}
.call{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;padding:3px 0 3px 18px;border-left:2px solid var(--bd);margin-left:4px;font-size:12px}
.call .name{font-family:ui-monospace,Menlo,monospace;color:var(--blue)}.call .detail{margin-left:18px;color:var(--muted);font:11px/1.5 ui-monospace,Menlo,monospace;white-space:pre-wrap;background:var(--bg);border:1px solid var(--bd);border-radius:6px;padding:6px 8px;max-width:900px;overflow-x:auto}
.num{font-family:ui-monospace,Menlo,monospace;color:var(--muted);font-size:11px}
</style></head><body>
<header><h1>调用链</h1><select id="session"></select><button id="follow">跟随最新会话</button><span id="live" class="dot"></span><span id="hint" class="meta"></span></header>
<div id="summary" class="meta"></div><main id="app"></main>
<script id="trace-data" type="application/json">${embedded}</script>
<script>
const $=(s)=>document.querySelector(s);const esc=(v)=>String(v??"").replace(/[&<>"]/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const fmtMs=(v)=>v===undefined?"":(v>=1000?(v/1000).toFixed(1)+"s":Math.round(v)+"ms");
const closed=new Set(),opened=new Set();let current="",source=null,calls={},trees=[];
function badge(status,text){return status?'<span class="badge '+esc(status)+'">'+esc(text||status)+'</span>':'';}
function nodeHtml(n){
  const key=n.id;const isOpen=!closed.has(key);
  const kind=n.kind==="run"?"run":n.kind==="step"?"step":"turn";
  const usage=n.usage?((n.usage.inputTokens+n.usage.outputTokens)+" tok"):"";
  const head='<summary>'+badge(n.status)+'<b>'+esc(n.label||n.id)+'</b>'+
    '<span class="num">'+[fmtMs(n.durationMs),usage].filter(Boolean).join(" · ")+'</span></summary>';
  const children=n.children.map(nodeHtml).join("");
  const cs=n.calls.map((c)=>{
    const d=calls[c.call]||{};const info=[fmtMs(c.durationMs),c.chars!==undefined?c.chars+" chars":"",c.evidence?"["+c.evidence+"]":"",c.spawned?"→ "+c.spawned:""].filter(Boolean).join(" · ");
    const detail=opened.has("call:"+c.call)?'<div class="detail">'+esc(JSON.stringify({args:d.args,summary:d.summary,evidence:d.evidence,error:d.error},null,2))+'</div>':'';
    return '<div class="call">'+badge(c.status)+'<span class="name">'+esc(c.name)+'</span><span>'+esc(c.label||"")+'</span><span class="num">'+esc(info)+'</span>'+
      '<button data-call="'+esc(c.call)+'" class="toggle-detail">'+(detail?"收起":"详情")+'</button></div>'+detail;
  }).join("");
  return '<details class="node-'+kind+'" data-id="'+esc(key)+'"'+(isOpen?" open":"")+'>'+head+children+cs+'</details>';
}
function render(){
  const runs=trees.reduce((s,t)=>s+t.totals.runs,0),steps=trees.reduce((s,t)=>s+t.totals.steps,0),tools=trees.reduce((s,t)=>s+t.totals.tools,0);
  $("#summary").textContent=trees.length+" 轮 · "+runs+" 个 run · "+steps+" 步 · "+tools+" 次工具调用";
  $("#app").innerHTML=trees.map((t)=>'<section class="turn"><div class="q">'+esc(t.turn)+' · '+esc(t.question)+'</div>'+
    '<div class="meta">'+esc(t.totals.durationMs!==undefined?fmtMs(t.totals.durationMs)+" · ":"")+t.totals.steps+" 步 · "+t.totals.tools+" 工具"+
    (t.totals.usage?" · "+(t.totals.usage.inputTokens+t.totals.usage.outputTokens)+" tok":"")+
    (t.incomplete.length?" · "+esc(t.incomplete.join("；")):"")+'</div>'+nodeHtml(t.root)+'</section>').join("");
  document.querySelectorAll("details[data-id]").forEach((d)=>d.addEventListener("toggle",()=>{
    const id=d.dataset.id;if(d.open)closed.delete(id);else closed.add(id);
  }));
  document.querySelectorAll(".toggle-detail").forEach((b)=>b.addEventListener("click",()=>{
    const key="call:"+b.dataset.call;if(opened.has(key))opened.delete(key);else opened.add(key);render();
  }));
}
function connect(id){
  if(source)source.close();current=id;trees=[];calls={};render();
  source=new EventSource("/api/stream?session="+encodeURIComponent(id));
  source.onopen=()=>{$("#live").classList.add("live");$("#hint").textContent="实时跟随 "+id.slice(0,8);};
  source.onmessage=(e)=>{try{const d=JSON.parse(e.data);trees=d.trees;calls=d.calls;render();}catch{}};
  source.onerror=()=>{$("#live").classList.remove("live");$("#hint").textContent="断线，重试中";};
}
async function boot(){
  const embedded=document.getElementById("trace-data");
  if(embedded&&embedded.textContent.trim()){
    const d=JSON.parse(embedded.textContent);
    current=d.session||"";trees=d.trees;calls=d.calls;render();
    $("#session").innerHTML='<option value="'+esc(current)+'">'+esc(current.slice(0,8))+'</option>';
    $("#session").disabled=true;$("#follow").disabled=true;
    $("#hint").textContent="静态快照 · "+current.slice(0,8);
    return;
  }
  const list=await(await fetch("/api/sessions")).json();
  $("#session").innerHTML=list.map((s)=>'<option value="'+esc(s.id)+'">'+esc(s.id.slice(0,8))+' · '+new Date(s.mtime).toLocaleString("zh-CN")+'</option>').join("");
  const wanted=new URLSearchParams(location.search).get("session");
  const chosen=wanted&&list.some((s)=>s.id===wanted)?wanted:(list[0]?.id||"");
  if(chosen){$("#session").value=chosen;connect(chosen);}
  $("#session").onchange=(e)=>connect(e.target.value);
  $("#follow").onclick=()=>{const s=list[0]?.id;if(s){$("#session").value=s;connect(s);}};
}
boot();
</script></body></html>`;
}

/** Write a self-contained HTML for `sessionId` into `outPath` and return the path. */
export async function writeStandaloneHtml(home: string, sessionId: string, outPath: string): Promise<string> {
  const path = join(home, SESSIONS_DIR, `${sessionId}.jsonl`);
  const envelopes = parseEventLines(await readFile(path, "utf8"));
  const data = tracePayload(sessionId, buildTrace(envelopes, sessionId), envelopes).replace(/</g, "\\u003c");
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, tracePage(data), "utf8");
  return outPath;
}

/** Best-effort open in the local browser; never throws back into the agent. */
export function openHtml(path: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", path] : [path];
  spawn(cmd, args, { stdio: "ignore" }).on("error", () => undefined);
}
