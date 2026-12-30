"""最小 Agent 循环（Python）：把 TradingAgents 的八个关键机制写在一个文件里。
只依赖标准库：python3 minimal_agent_loop.py
这不是生产代码，是「能跑通的架构说明书」：每个部件都能在白板上讲清为什么存在。
"""
from __future__ import annotations

import asyncio
import json
import re
from dataclasses import dataclass, field

# ---------------------------------------------------------------- 契约与配置
@dataclass
class Call:
    id: str
    name: str
    args: dict

@dataclass
class Turn:
    status: str = "running"
    answer: str = ""
    trace: list = field(default_factory=list)
    evidence: dict = field(default_factory=dict)

BUDGET = {"result_chars": 8_000, "context_chars": 12_000, "steps": 30, "tool_timeout": 3.0}
CHAR_PER_TOKEN_NEW, CHAR_PER_TOKEN_ELIDE = 2, 4  # 项目里「新增按 2 字符/token、腾出按 4」的保守估算口径

class ToolError(Exception):
    pass

# ---------------------------------------------------------------- ① 上下文组装
SYSTEM_STABLE = "You are a read-only investment research agent. Cite [eN] for every figure."
SYSTEM_TOOLS = {"quote": "Latest price of a symbol", "price_history": "Daily OHLCV of a symbol"}

def estimate(messages) -> int:
    return sum(len(m.get("content", "")) for m in messages) // CHAR_PER_TOKEN_NEW

def assembly(messages, tools, final, today="2026-12-30"):
    """system 稳定段在前、变动段在后命中前缀缓存；tools 独立字段，不进 system。"""
    return {
        "system": SYSTEM_STABLE + f"\nToday is {today}.",
        "messages": messages,
        "tools": [] if final else [{"name": n, "description": d} for n, d in tools.items()],
        "tool_choice": "none" if final else "auto",
    }

def fit_budget(req):
    """② 上下文裁剪：只裁不压，从最老的工具结果开始，保留首行、id 与未读结果。"""
    msgs = req["messages"]
    while estimate(msgs) > BUDGET["context_chars"] // CHAR_PER_TOKEN_ELIDE:
        at = next((i for i, m in enumerate(msgs)
                   if m["role"] == "tool" and not m.get("pinned") and not m.get("elided")), None)
        if at is None:
            break
        head = msgs[at]["content"].splitlines()[0]
        msgs[at] = {**msgs[at], "content": f"{head} [cut: full text at {msgs[at]['id']}]", "elided": True}
    req["messages"] = msgs
    return req

# ---------------------------------------------------------------- ③ 证据与引用
def register(turn: Turn, result: str, call: Call) -> str:
    eid = f"e{len(turn.evidence) + 1}"
    turn.evidence[eid] = {"tool": call.name, "text": result}
    return eid

def check_citations(answer: str, evidence: dict) -> list[str]:
    return [c for c in re.findall(r"\[(e\d+)\]", answer) if c not in evidence]

# ---------------------------------------------------------------- ④ 工具契约与白名单
SCHEMA = {"quote": {"symbol": str}, "price_history": {"symbol": str, "period": str}}
HINT = {"quote": 'Example: {"symbol":"QQQ"}'}

def execute(call: Call, tools: dict, whitelist: set) -> str:
    """绝不抛异常：所有失败都变成模型能读的一句话。"""
    if call.name not in whitelist or call.name not in tools:
        return f"No tool named {call.name}. Use one of: {', '.join(sorted(whitelist))}."
    schema = SCHEMA.get(call.name, {})
    for key, typ in schema.items():
        if key not in call.args or not isinstance(call.args[key], typ):
            return f"Arguments do not fit {call.name}. {HINT.get(call.name, '')}"
    try:
        return tools[call.name](call.args)
    except ToolError as exc:
        return f"{call.name} failed: {exc}"

async def run_tools(calls, tools, whitelist, turn: Turn):
    """⑤ 并发 + 超时/取消；每个结果登记成证据，编号写回文本。"""
    async def one(call):
        text = await asyncio.to_thread(execute, call, tools, whitelist)
        eid = register(turn, text, call)
        turn.trace.append({"span": "tool", "name": call.name, "id": eid})
        return {"role": "tool", "id": call.id, "content": f"[{eid}] {text}", "pinned": True}
    try:
        return await asyncio.wait_for(
            asyncio.gather(*(one(c) for c in calls)), timeout=BUDGET["tool_timeout"]
        )
    except asyncio.TimeoutError:
        return [{"role": "tool", "id": c.id, "content": "tool timed out; do not claim a figure"} for c in calls]

# ---------------------------------------------------------------- ⑥ 按轮提交
def commit(turn: Turn, status: str, answer: str) -> str:
    """只在 completed / capped 且答案非空时落盘；失败/取消什么都不留。"""
    turn.status, turn.answer = status, answer
    if status in ("completed", "capped") and answer.strip():
        turn.trace.append({"span": "commit", "status": status, "answer": answer})
    return answer

# ---------------------------------------------------------------- ⑦ ReAct 主循环
async def loop(ask, tools, whitelist, question, max_steps=None):
    max_steps = max_steps or BUDGET["steps"]
    turn = Turn()
    msgs = [{"role": "user", "content": question}]
    for step in range(1, max_steps + 1):
        final = step == max_steps  # ⑧ 触顶强制收束，不是空返回
        req = fit_budget(assembly(msgs, SYSTEM_TOOLS, final))
        text, calls = await ask(req)
        turn.trace.append({"span": "step", "step": step, "final": final})
        if not calls or final:
            missing = check_citations(text, turn.evidence)
            if missing:
                msgs.append({"role": "user", "content": f"Missing citations {missing}; rewrite with valid [eN]."})
                continue
            return commit(turn, "completed" if not final else "capped", text), turn
        msgs.append({"role": "assistant", "content": text})
        results = await run_tools(calls, tools, whitelist, turn)
        msgs.extend(results)
    return commit(turn, "capped", text), turn

# ---------------------------------------------------------------- 脚本模型（只为跑通）
async def script_model(req):
    script_model.step = getattr(script_model, "step", 0) + 1
    if script_model.step == 1 and req["tool_choice"] != "none":
        return "先取报价与历史。", [Call("c1", "quote", {"symbol": "QQQ"}),
                                  Call("c2", "price_history", {"symbol": "QQQ", "period": "1y"})]
    if "Missing citations" in req["messages"][-1]["content"]:
        return "结论：QQQ 当前 620.10，近一年最大回撤 12%（[e1][e2]）", []
    return "结论：QQQ 上涨（[e99]）", []  # 故意引用不存在的编号，触发引用校验回写

async def main():
    tools = {
        "quote": lambda a: f"{a['symbol']} 最新价 620.10",
        "price_history": lambda a: f"{a['symbol']} 近一年日线，最大回撤 12%",
    }
    answer, turn = await loop(script_model, tools, set(tools), "QQQ 现在什么情况？", 8)
    print("=== 最终答案 ===")
    print(answer)
    print("=== 提交状态 ===", turn.status)
    print("=== 证据 ===", json.dumps(turn.evidence, ensure_ascii=False))
    print("=== 轨迹 ===")
    for t in turn.trace:
        print(" ", t)

if __name__ == "__main__":
    asyncio.run(main())
