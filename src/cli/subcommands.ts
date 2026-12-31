// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The commands besides a question: login, logout, sync, sessions (and deleting one), key and update.
 * Each returns its exit code.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { BUILTIN_SKILLS } from "../agents/builtin.generated.js";
import {
  CREDENTIAL_NAMES,
  type CredentialName,
  ENV,
  KEY_VARS,
  loadSettings,
  MEMORY_DIR,
  type Paths,
  SESSIONS_DIR,
  saveCredential,
  saveModel,
  saveSync,
} from "../config/index.js";
import { APP_NAME, dayOf, errorText, type HostedProvider, message, VERSION } from "../contracts/index.js";
import { allSessions, chatgptAuth, deleteSession, SessionError, tauricSessions } from "../engine/index.js";
import {
  approveSkill,
  CANDIDATES_DIR,
  listCandidates,
  rejectSkill,
  suggestSkills,
} from "../engine/skill-candidates.js";
import {
  deriveHabits,
  eventLine,
  habitLine,
  PROFILE_FIELD_NAMES,
  UserMemoryStore,
} from "../engine/user-memory.js";
import { EXIT } from "../headless/run.js";
import { assessSession, renderQuality } from "../observe/quality.js";
import { buildTrace, readSource, renderHtml, renderTree } from "../observe/trace.js";
import { EXIT_USAGE, USAGE } from "./args.js";
import { homePath, print, toErr, toOut } from "./output.js";
import { hiddenLines, InputCancelledError, readHidden, readPiped } from "./secret.js";
import { selfUpdate, updateReport } from "./self-update.js";
import { releaseLookup } from "./updates.js";

/** Sign in with ChatGPT, then use the plan's model (the one named, or the plan's first). */
export async function loginChatGPT(wanted: string | undefined, paths: Paths): Promise<number> {
  const auth = chatgptAuth(paths.chatgptAuth);
  // A pasted address is read without being shown (it holds the sign-in's code); Ctrl+C stops the sign-in.
  const stop = new AbortController();
  const reader = process.stdin.isTTY
    ? hiddenLines("", process.stdin, process.stdout, () => stop.abort())
    : undefined;
  try {
    const email = await auth.signIn({
      say: (text) => toOut(`${text}\n`),
      signal: stop.signal,
      ...(reader ? { pasted: reader.lines } : {}),
    });
    const models = await auth.models();
    const chosen = wanted ? models.find((m) => m.id === wanted) : models[0];
    if (!chosen) {
      toErr(
        `${message("chatgpt.noModel", { email, ...(wanted ? { wanted } : {}), models: models.map((m) => m.id) })}\n`,
      );
      return 1;
    }
    const path = await saveModel({ provider: "chatgpt", model: chosen.id }, paths);
    return print(
      message("chatgpt.using", {
        email,
        name: chosen.name,
        id: chosen.id,
        path,
        models: models.map((m) => m.id),
        app: APP_NAME,
      }),
    );
  } catch (error) {
    toErr(`${errorText(error)}\n`);
    return stop.signal.aborted ? EXIT.cancelled : 1;
  } finally {
    reader?.close();
    process.stdin.pause();
  }
}

export async function logoutChatGPT(paths: Paths): Promise<number> {
  const result = await chatgptAuth(paths.chatgptAuth).signOut();
  if (result === undefined) return print(message("chatgpt.notSignedIn"));
  return print(message(result === "revoked" ? "chatgpt.signedOut" : "chatgpt.signedOutUnconfirmed"));
}

export async function sync(choice: string | undefined, paths: Paths): Promise<number> {
  if (choice === "on" || choice === "off") {
    const path = await saveSync(choice === "on", paths);
    const effective = (await loadSettings(process.env, { paths })).sync ? "on" : "off";
    if (effective !== choice) {
      return print(message("sync.setButOverridden", { choice, path, variable: ENV.sync, effective }));
    }
    return print(
      choice === "on"
        ? `${message("sync.isOn", { path })}\n\n${message("sync.sends")}`
        : message("sync.isOff", { path }),
    );
  }
  if (choice === "status" || choice === undefined) {
    const settings = await loadSettings(process.env, { paths });
    const state = !settings.syncAsked
      ? "unset"
      : settings.sync
        ? settings.tauricKey
          ? "on"
          : "onWithoutKey"
        : "off";
    return print(
      `${message("sync.status", { state })}\n\n${message("sync.sends")}\n\n${message("sync.turnItWith", { app: APP_NAME, to: settings.sync ? "off" : "on" })}`,
    );
  }
  toErr(`${message("sync.sayWhich", { app: APP_NAME })}\n\n${USAGE}\n`);
  return EXIT_USAGE;
}

/** Delete session `id`, here and (when sync is on) from the account; asks first at a terminal unless `yes`. */
export async function deleteCommand(id: string | undefined, yes: boolean, paths: Paths): Promise<number> {
  if (!id) {
    toErr(`${message("cli.nameTheSession", { app: APP_NAME })}\n`);
    return EXIT_USAGE;
  }
  const settings = await loadSettings(process.env, { paths });
  const remote = settings.sync && settings.tauricKey ? tauricSessions(settings.tauricKey) : undefined;
  if (!yes) {
    if (!process.stdin.isTTY) {
      toErr(`${message("cli.deleteNeedsYes")}\n`);
      return EXIT_USAGE;
    }
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const asked = message(remote ? "cli.deleteEverywhere" : "cli.deleteHere", { id });
      const answer = await new Promise<string>((resolve) => input.question(`${asked} [y/N] `, resolve));
      if (!/^y(es)?$/i.test(answer.trim())) return print(message("cli.nothingDeleted"));
    } finally {
      input.close();
    }
  }
  try {
    const where = await deleteSession(paths.home, id, remote);
    return print(message(`app.deleted.${where}` as const));
  } catch (error) {
    if (!(error instanceof SessionError)) throw error;
    toErr(`${error.message}\n`);
    return 1;
  }
}

export async function sessions(extra: string | undefined, paths: Paths): Promise<number> {
  if (extra !== undefined) {
    toErr(`${message("cli.unexpectedArgument", { argument: extra })}\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const settings = await loadSettings(process.env, { paths });
  const remote = settings.sync && settings.tauricKey ? tauricSessions(settings.tauricKey) : undefined;
  const { sessions: listed, problem } = await allSessions(paths.home, remote);
  if (problem) toErr(`${message("cli.warning", { problem })}\n`);
  if (!listed.length) return print(message("cli.noSessions"));
  const lines = listed.map((s) => {
    const when = s.updated.toISOString().slice(0, 16).replace("T", " ");
    // One line, however the question was written.
    const words = [...s.title.replace(/\s+/g, " ").trim()];
    const title =
      words.length > 70
        ? `${words.slice(0, 69).join("")}…`
        : words.join("") || message(s.where === "account" ? "cli.untitledAccount" : "cli.untitledSession");
    return `${s.id}  ${when}  ${title}${s.where === "account" ? `  ${message("cli.inAccount")}` : ""}`;
  });
  return print(`${lines.join("\n")}\n\n${message("cli.continueOne", { app: APP_NAME })}`);
}

/**
 * One task's trace. `source` is a session id, a .jsonl path, or absent (then read stdin, as
 * `headless --jsonl` emits). `format` is tree (default), json or html.
 */
export async function trace(
  source: string | undefined,
  format: string | undefined,
  paths: Paths,
): Promise<number> {
  if (format !== undefined && format !== "tree" && format !== "json" && format !== "html") {
    toErr(`unknown trace format: ${format} (use tree, json or html)\n`);
    return EXIT_USAGE;
  }
  if (source === undefined && process.stdin.isTTY) {
    toErr(`name a session, a .jsonl file, or pipe headless --jsonl output\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  try {
    const envelopes = await readSource(source, paths.home);
    if (!envelopes.length) return print("(no events)");
    const trees = buildTrace(envelopes);
    const out =
      format === "json"
        ? JSON.stringify(trees, null, 2)
        : format === "html"
          ? renderHtml(trees)
          : renderTree(trees);
    return print(out);
  } catch (error) {
    toErr(`${message("cli.failed", { reason: errorText(error) })}\n`);
    return 1;
  }
}

export async function quality(id: string | undefined, paths: Paths): Promise<number> {
  try {
    if (id !== undefined) return print(renderQuality(await assessSession(id, paths.home)));
    const names = (await readdir(join(paths.home, SESSIONS_DIR)).catch(() => [] as string[])).filter((name) =>
      name.endsWith(".jsonl"),
    );
    if (!names.length) return print("(no sessions)");
    for (const name of names.sort()) {
      const session = name.slice(0, -".jsonl".length);
      print(`== ${session}\n${renderQuality(await assessSession(session, paths.home))}\n`);
    }
    return 0;
  } catch (error) {
    toErr(`${message("cli.failed", { reason: errorText(error) })}\n`);
    return 1;
  }
}

export async function storeKey(name: string | undefined, paths: Paths): Promise<number> {
  if (!(CREDENTIAL_NAMES as readonly (string | undefined)[]).includes(name)) {
    toErr(`${message("cli.nameTheKey", { app: APP_NAME, names: CREDENTIAL_NAMES.join(", ") })}\n`);
    return EXIT_USAGE;
  }
  let value: string;
  try {
    value = process.stdin.isTTY
      ? await readHidden(
          message("cli.keyPrompt", { name: name as CredentialName }),
          process.stdin,
          process.stdout,
        )
      : await readPiped(process.stdin);
  } catch (error) {
    toErr(`${message("cli.nothingStored")}\n`);
    return error instanceof InputCancelledError ? EXIT.cancelled : 1;
  }
  try {
    const path = await saveCredential(name as CredentialName, value, paths);
    print(message("cli.keyStored", { name: name as CredentialName, path: homePath(path) }));
    // A key in the environment comes first: storing one does not change what is used while it is set.
    const variables = name === "model" ? [ENV.modelKey] : KEY_VARS[name as HostedProvider];
    const variable = variables.find((candidate) => process.env[candidate]?.trim());
    return variable ? print(message("cli.envKeyWins", { variable })) : 0;
  } catch (error) {
    toErr(`${message("cli.nothingStoredBecause", { reason: errorText(error) })}\n`);
    return 1;
  }
}

/** Replace this executable with the newest release (see self-update.ts). */
export async function update(paths: Paths): Promise<number> {
  const report = await updateReport(() =>
    selfUpdate({
      execPath: process.execPath,
      current: VERSION,
      lookup: releaseLookup(),
      lockPath: paths.updateLock,
    }),
  );
  if (!report.failed) return print(report.text);
  toErr(`${report.text}\n`);
  return 1;
}

/**
 * `memory`：看、确认、撤回关于用户本人的记忆。画像只有在这里 accept 才会改——
 * 模型手里没有改画像的工具，这是「画像写入必须人确认」的落点。
 */
export async function memoryCommand(
  action: string | undefined,
  id: string | undefined,
  paths: Paths,
): Promise<number> {
  const store = new UserMemoryStore(join(paths.home, MEMORY_DIR));
  const today = dayOf(new Date());
  if (action === undefined) {
    const [{ profile, pending }, events] = await Promise.all([store.profile(today), store.events(today)]);
    const habits = deriveHabits(events);
    const lines = ["Profile (confirmed by you):"];
    for (const field of PROFILE_FIELD_NAMES)
      lines.push(
        `  ${field}: ${profile[field] ? `${profile[field]?.value} (since ${profile[field]?.since})` : "not set"}`,
      );
    lines.push("", pending.length ? "Proposals waiting for you:" : "No proposals waiting.");
    for (const p of pending)
      lines.push(`  ${p.id}  ${p.field} → ${p.value}  (${p.reason}; you said: "${p.quote}")`);
    lines.push(
      "",
      habits.length
        ? "Habits (counted from your recorded events):"
        : "No habits yet (a situation needs 3 events).",
    );
    for (const h of habits) lines.push(`  ${habitLine(h).slice(2)}`);
    lines.push("", events.length ? "Recent events:" : "No events recorded.");
    for (const e of events.slice(-10).reverse()) lines.push(eventLine(e));
    lines.push("", `Files: ${homePath(join(paths.home, MEMORY_DIR))} (USER.md, MEMORY.md, journal/)`);
    return print(lines.join("\n"));
  }
  if ((action === "accept" || action === "reject") && id) {
    const proposal = await store.decide(id, action === "accept", today);
    if (!proposal) {
      toErr(`No pending proposal ${id}. Run \`${APP_NAME} memory\` to see them.\n`);
      return 1;
    }
    return print(
      action === "accept"
        ? `Accepted: ${proposal.field} is now "${proposal.value}".`
        : `Rejected: ${proposal.field} stays as it was.`,
    );
  }
  if (action === "forget" && id) {
    const event = await store.retract(id, today);
    if (!event) {
      toErr(`No recorded event ${id}.\n`);
      return 1;
    }
    return print(`Retracted ${id}: it is no longer recalled or counted.`);
  }
  toErr(`Usage: ${APP_NAME} memory [accept|reject <proposal id> | forget <event id>]\n`);
  return EXIT_USAGE;
}

/**
 * `skills`：从答完的会话里挖候选流程，审批后才进 skills/。自动生成、人工放行，
 * 不让模型挖出来的东西直接改变之后每次回答的做法。
 */
export async function skillsCommand(
  action: string | undefined,
  name: string | undefined,
  paths: Paths,
): Promise<number> {
  const builtin = BUILTIN_SKILLS.map((skill) => skill.name);
  const now = new Date();
  if (action === "suggest") {
    const { written, seen, skipped } = await suggestSkills({
      home: paths.home,
      sessionsDir: join(paths.home, SESSIONS_DIR),
      skillsDir: paths.skills,
      builtin,
      app: APP_NAME,
      now,
    });
    const lines = [
      `Repeated flows found: ${seen} (${skipped} already suggested, approved or rejected before).`,
    ];
    if (!written.length) lines.push("No new candidates.");
    for (const { name: candidate, pattern } of written)
      lines.push(`  ${candidate}  ${pattern.support} turns  ${pattern.tools.join(" → ")}`);
    if (written.length)
      lines.push(
        "",
        `Edit each SKILL.md under ${homePath(join(paths.home, CANDIDATES_DIR))}, rewriting the TODO(review) lines, then run \`${APP_NAME} skills approve <name>\`.`,
      );
    return print(lines.join("\n"));
  }
  if (action === "approve" && name) {
    const result = await approveSkill({ home: paths.home, skillsDir: paths.skills, name, builtin, now });
    if (!result.ok) {
      toErr(`Not approved:\n${result.problems.map((p) => `  - ${p}`).join("\n")}\n`);
      return 1;
    }
    return print(`Approved: ${homePath(result.path)}. It is offered from the next session.`);
  }
  if (action === "reject" && name) {
    if (!(await rejectSkill(paths.home, name, now))) {
      toErr(`No candidate named ${name}.\n`);
      return 1;
    }
    return print(`Rejected ${name}; the same flow is not suggested again.`);
  }
  if (action === undefined) {
    const candidates = await listCandidates(paths.home);
    if (!candidates.length)
      return print(`No candidates. Run \`${APP_NAME} skills suggest\` to mine finished sessions.`);
    return print(
      [
        "Candidates waiting for review:",
        ...candidates.map((c) => `  ${c.name}${c.support ? `  ${c.support} turns  ${c.flow}` : ""}`),
      ].join("\n"),
    );
  }
  toErr(`Usage: ${APP_NAME} skills [suggest | approve <name> | reject <name>]\n`);
  return EXIT_USAGE;
}
