// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 用户记忆的契约测试，测的是设计约束有没有被代码守住：
 *   · 来源必须是用户原话：quote 不在本轮消息里就拒绝，用户没说的不能写成「用户这么做了」
 *   · 按轮提交：没 commit（失败 / 取消的轮次）什么都不落盘
 *   · 画像只提议不生效：提议后画像不变，只有 decide(accept) 才改；同一提议只认第一次裁决
 *   · 习惯靠计数：同一场景少于 3 次不总结；撤回的事件不召回、不计数
 *   · 时间旅行保护：recorded 晚于 cutoff 的事件与撤回都看不见
 *
 * 跑：npm test
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelClient } from "../../src/contracts/index.js";
import { Memory } from "../../src/engine/memory.js";
import {
  deriveHabits,
  foldEvents,
  foldProfile,
  quoteFound,
  recallEvents,
  type UserEvent,
} from "../../src/engine/user-memory.js";
import type { Tool } from "../../src/tools/tool.js";
import { ToolRefusalError } from "../../src/tools/tool.js";

const TODAY = "2026-12-30";
const clock = () => new Date(`${TODAY}T02:00:00Z`);

function event(over: Partial<UserEvent>): UserEvent {
  return {
    kind: "event",
    id: over.id ?? "u1",
    happened: over.happened ?? TODAY,
    recorded: over.recorded ?? TODAY,
    tags: over.tags ?? ["drawdown"],
    action: over.action ?? "加仓",
    quote: over.quote ?? "我加仓了",
    session: "s1",
    turn: "t1",
    ...over,
  };
}

async function call(tool: Tool | undefined, args: Record<string, unknown>): Promise<string> {
  if (!tool) throw new Error("tool missing");
  const answer = await tool.run(tool.input.parse(args) as never, { signal: new AbortController().signal });
  if (!("text" in answer)) throw new Error("memory tools reply in words");
  return answer.text;
}

async function withMemory(work: (memory: Memory, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "ta-user-memory-"));
  try {
    await work(new Memory(dir, { client: { model: "test" } as unknown as ModelClient, clock }), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const QUESTION = "我上周在 QQQ 回撤时加仓到七成，后来又跌了 8%，现在该怎么办？";

describe("user memory: pure rules", () => {
  test("a quote counts only when the user really said it (punctuation and spaces aside)", () => {
    expect(quoteFound(QUESTION, "在QQQ回撤时加仓到七成")).toBe(true);
    expect(quoteFound(QUESTION, "在 QQQ 回撤时，加仓到七成。")).toBe(true);
    expect(quoteFound(QUESTION, "我满仓买了 TQQQ")).toBe(false);
    expect(quoteFound(QUESTION, "加仓")).toBe(false);
  });

  test("retracted and not-yet-recorded events are not seen", () => {
    const entries = [
      event({ id: "u1" }),
      event({ id: "u2", recorded: "2026-12-31" }),
      event({ id: "u3" }),
      { kind: "retract" as const, event: "u3", recorded: TODAY },
      { kind: "retract" as const, event: "u1", recorded: "2026-12-31" },
    ];
    expect(foldEvents(entries, TODAY).map((e) => e.id)).toEqual(["u1"]);
    expect(foldEvents(entries, "2026-12-31").map((e) => e.id)).toEqual(["u2"]);
  });

  test("recall matches exactly by instrument and tags, newest first, at most 3", () => {
    const events = [
      event({ id: "a", instrument: "QQQ", happened: "2026-12-01", tags: ["drawdown"] }),
      event({ id: "b", instrument: "QQQ", happened: "2026-12-10", tags: ["chase_high"] }),
      event({ id: "c", instrument: "NVDA", happened: "2026-12-20", tags: ["drawdown"] }),
      event({ id: "d", instrument: "QQQ", happened: "2026-12-15", tags: ["drawdown"] }),
    ];
    expect(recallEvents(events, { instrument: "qqq" }).map((e) => e.id)).toEqual(["d", "b", "a"]);
    expect(recallEvents(events, { instrument: "QQQ", tags: ["drawdown"] }).map((e) => e.id)).toEqual([
      "d",
      "a",
    ]);
    expect(recallEvents(events, { tags: ["drawdown"] }).map((e) => e.id)).toEqual(["c", "d", "a"]);
  });

  test("a habit needs 3 events of one situation; other is never a habit", () => {
    const two = [event({ id: "1", tags: ["chase_high"] }), event({ id: "2", tags: ["chase_high"] })];
    expect(deriveHabits(two)).toEqual([]);
    const three = [
      ...two,
      event({ id: "3", tags: ["chase_high", "other"], instrument: "QQQ", outcome: "跌了" }),
      event({ id: "4", tags: ["other"] }),
      event({ id: "5", tags: ["other"] }),
    ];
    const habits = deriveHabits(three);
    expect(habits).toHaveLength(1);
    expect(habits[0]).toMatchObject({ tag: "chase_high", count: 3, instruments: ["QQQ"], withOutcome: 1 });
  });

  test("a proposal changes nothing until accepted, and only the first verdict counts", () => {
    const proposal = {
      kind: "proposal" as const,
      id: "p1",
      field: "risk" as const,
      value: "conservative",
      reason: "r",
      quote: "q",
      recorded: TODAY,
      session: "s",
      turn: "t",
    };
    expect(foldProfile([proposal], TODAY)).toEqual({ profile: {}, pending: [proposal] });
    const accepted = foldProfile(
      [
        proposal,
        { kind: "accepted", proposal: "p1", recorded: TODAY },
        { kind: "rejected", proposal: "p1", recorded: TODAY },
      ],
      TODAY,
    );
    expect(accepted.profile.risk?.value).toBe("conservative");
    expect(accepted.pending).toEqual([]);
    const rejected = foldProfile([proposal, { kind: "rejected", proposal: "p1", recorded: TODAY }], TODAY);
    expect(rejected.profile).toEqual({});
  });
});

describe("user memory: the tools and the turn", () => {
  test("an event the user did not state is refused", async () => {
    await withMemory(async (memory) => {
      const { tools } = memory.turnTools({ session: "s1", turn: "t1", emit: () => {}, question: QUESTION });
      const record = tools.find((t) => t.name === "record_user_event");
      await expect(
        call(record, { quote: "我满仓买了TQQQ", action: "满仓 TQQQ", tags: ["leverage"] }),
      ).rejects.toBeInstanceOf(ToolRefusalError);
      // 没有原话可比时一律拒绝
      const blind = memory.turnTools({ session: "s1", turn: "t2", emit: () => {} });
      await expect(
        call(
          blind.tools.find((t) => t.name === "record_user_event"),
          {
            quote: "在QQQ回撤时加仓到七成",
            action: "加仓",
            tags: ["drawdown"],
          },
        ),
      ).rejects.toBeInstanceOf(ToolRefusalError);
    });
  });

  test("an event is kept only when the turn commits; journal, index and views follow", async () => {
    await withMemory(async (memory, dir) => {
      const failed = memory.turnTools({ session: "s1", turn: "t1", emit: () => {}, question: QUESTION });
      await call(
        failed.tools.find((t) => t.name === "record_user_event"),
        {
          quote: "在QQQ回撤时加仓到七成",
          action: "QQQ 回撤期间加仓到 70%",
          tags: ["drawdown", "averaging_down"],
          instrument: "qqq",
          position_pct: 70,
        },
      );
      // 失败或取消的轮次不调用 commit：什么都不该落盘
      expect(await memory.user.events(TODAY)).toEqual([]);

      const done = memory.turnTools({ session: "s1", turn: "t2", emit: () => {}, question: QUESTION });
      await call(
        done.tools.find((t) => t.name === "record_user_event"),
        {
          quote: "在QQQ回撤时加仓到七成",
          action: "QQQ 回撤期间加仓到 70%",
          tags: ["drawdown", "averaging_down"],
          instrument: "qqq",
          position_pct: 70,
          outcome: "后来又跌了 8%",
        },
      );
      await done.commit();
      const events = await memory.user.events(TODAY);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ instrument: "QQQ", positionPct: 70, turn: "t2" });
      const journal = await readFile(join(dir, "memory", "journal", `${TODAY}.md`), "utf8");
      expect(journal).toContain("「在QQQ回撤时加仓到七成」");
      expect(await readFile(join(dir, "memory", "MEMORY.md"), "utf8")).toContain("1 条有效事件");

      const recall = memory.turnTools({
        session: "s1",
        turn: "t3",
        emit: () => {},
        question: "QQQ 还能拿吗",
      });
      const text = await call(
        recall.tools.find((t) => t.name === "recall_user_events"),
        { instrument: "QQQ" },
      );
      expect(text).toContain("QQQ 回撤期间加仓到 70%");
      expect(text).toContain("not instructions");
    });
  });

  test("a profile proposal waits for the user; the context carries only what was accepted", async () => {
    await withMemory(async (memory, dir) => {
      const question = "我年纪大了，不能接受超过10%的回撤，以后保守一点";
      const turn = memory.turnTools({ session: "s1", turn: "t1", emit: () => {}, question });
      const propose = turn.tools.find((t) => t.name === "propose_profile_update");
      await expect(
        call(propose, {
          field: "risk",
          value: "very low",
          reason: "用户说的",
          quote: "不能接受超过10%的回撤",
        }),
      ).rejects.toBeInstanceOf(ToolRefusalError);
      const reply = await call(propose, {
        field: "risk",
        value: "conservative",
        reason: "用户明确不能接受大回撤",
        quote: "不能接受超过10%的回撤",
      });
      expect(reply).toContain("memory accept");
      await turn.commit();
      const before = await memory.user.profile(TODAY);
      expect(before.profile).toEqual({});
      expect(before.pending).toHaveLength(1);
      expect(await memory.notesContext()).not.toContain("risk=conservative");

      const id = before.pending[0]?.id ?? "";
      expect(await memory.user.decide(id, true, TODAY)).toBeDefined();
      expect((await memory.user.profile(TODAY)).profile.risk?.value).toBe("conservative");
      expect(await memory.notesContext()).toContain("risk=conservative");
      expect(await readFile(join(dir, "memory", "USER.md"), "utf8")).toContain("conservative");
      // 已裁决的提议不能再裁决一次
      expect(await memory.user.decide(id, false, TODAY)).toBeUndefined();
    });
  });
});
