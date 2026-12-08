// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 组装根：从「已经解析好的设置」造出一个可用的 Engine。
 *
 * ── 为什么单独一个文件，且不读任何文件、不读环境变量 ──
 * 因为它必须可替换。评测时想用假的数据源、假的时钟、固定时间的回放，
 * 如果这里自己去读环境变量，那些就没法注入。
 * 所以读配置的事交给 CLI（它调用本文件之前就把一切解析好），
 * 本文件只做一件事：把零件装起来。
 *
 * 这也是改造清单里「评测集」能成立的前提——
 * 只要换掉 dataProviders 与 clock，整条链路就能在离线、可复现的条件下跑。
 */

import { BUILT_IN, builtinCatalog, type Catalog, matchTools, withSkills } from "../agents/catalog.js";
import type { AgentSpec } from "../agents/index.js";
import { mainPrompt } from "../agents/prompts.js";

import {
  APP_NAME,
  type Clock,
  type ModelRoute,
  message,
  printable,
  type RouteName,
} from "../contracts/index.js";
import { DEFAULT_LIMITS, type Limits, MODEL, SYNC } from "../contracts/limits.js";
import type { DailyBars, PriceHistory } from "../data/capabilities.js";
import { DataError } from "../data/errors.js";
import { longbridgeProvider } from "../data/longbridge/provider.js";
import { longbridgeContexts } from "../data/longbridge/session.js";
import { macroProvider } from "../data/macro/provider.js";
import { CAPABILITY_LABELS, type Providers, route } from "../data/router.js";
import { TauricApplications } from "../data/tauric/applications.js";
import { ChatGPTAuth } from "../models/chatgpt-auth.js";
import { type ProviderDeps, providerOf } from "../models/providers.js";
import { computeTools, dataTools } from "../tools/catalog.js";
import type { EvidenceStore } from "../tools/evidence-store.js";
import { evidenceTool, ToolRegistry } from "../tools/index.js";
import { Engine, type RestoredState } from "./engine.js";
import { Memory } from "./memory.js";
import type { ClosesSource } from "./settlement.js";
import type { RemoteSessions, RemoteSummary } from "./sync.js";

type EngineSettings = {
  model: ModelRoute;
  /** 一个问题与它启动的 agent 能用多少资源；不给则只用步数护栏的默认值。 */
  limits?: Limits;
  tauricKey?: string;
  version: string;
  /** 每一轮用它来取「现在」。测试里固定它，输出才可复现。 */
  today?: Date;
  fetch?: typeof globalThis.fetch;
  /** 用这些数据源代替本机配置里的那套（比如录制好的应答）。评测注入就从这里进。 */
  providers?: Providers;
  /** 模型的上下文窗口大小；主 agent 与所有子 agent 的请求都要压进这个窗口。 */
  contextWindow?: number;
  /** 模型单次最多吃进与吐出多少，来自它的目录条目（不同模型不一样）。 */
  modelLimits?: { input?: number; output?: number };
  /** 保存 ChatGPT 登录信息的私有文件（仅 chatgpt 这个 provider 用）。 */
  chatgptAuthPath?: string;
  /**
 * 配置里读到的所有密钥。放在这里是为了让客户端报错时能把它们抹掉——
 * 密钥混进日志或错误信息里，比报错本身严重得多。
 */
  secrets?: readonly string[];
  /** 笔记、决策、教训跨会话保存在哪；不设则完全不启用记忆。 */
  dataDir?: string;
  /** 要接着跑的会话，以及它停在哪一步。 */
  session?: string;
  restore?: RestoredState;
  /** 会话已记录的结果（evidence）；不设时引擎在内存里自己维护一份。 */
  evidence?: EvidenceStore;
  /** 提供哪些 agent 与 skill；不设则用内置的那套。 */
  catalog?: Catalog;
  /** 有没有真人在等着回答主 agent 的提问（终端界面就是有，无界面批量跑就是没有）。 */
  asks?: boolean;
};

/**
 * 确定模型上下文窗口的大小，三级降级：
 * 1. 配置里明说了 → 用配置。
 * 2. 没明说 → 问服务商报告的模型信息。
 * 3. 也拿不到 → 用兜底值，并提示用户怎么设置。
 *
 * 为什么要有第 3 级：拿不到窗口就没法裁剪，整个系统会停摆。
 * 兜底值取小不取大——估大了会被服务商拒收，估小了只是多裁几次。
 */
export async function resolveContextWindow(
  model: ModelRoute,
  deps: ProviderDeps = {},
): Promise<{ window: number; input?: number; output?: number; notice?: string }> {
  const provider = providerOf(model);
  // 除去窗口之外，模型单次能吃进与吐出多少。目录里有写就用目录的值，这个和窗口是两回事：
  // 窗口是总量上限，input/output 是单次能处理多少。
  const { input, output } = provider.limits;
  const known = { ...(input ? { input } : {}), ...(output ? { output } : {}) };
  if (model.contextWindow) return { window: model.contextWindow, ...known };
  const reported = await provider.reportedWindow(deps);
  if (reported) return { window: reported, ...known };
  const tokens = MODEL.fallbackContextWindow.toLocaleString("en-US");
  return {
    window: MODEL.fallbackContextWindow,
    notice: provider.windowFromPlan
      ? message("model.windowAssumedPlan", { tokens })
      : message("model.windowAssumed", { tokens, provider: model.provider }),
  };
}

/** 配置给某个 agent 设了限额，但 catalog 里没有这个名字：每条给出一个错误说明。
 * 这类拼写错误如果不报，限额会静默失效，用户以为设上了。 */
export function agentLimitProblems(limits: Limits, catalog: Catalog = builtinCatalog()): string[] {
  const names = catalog.agents.map((spec) => spec.name);
  return Object.keys(limits.agents)
    .filter((name) => !names.includes(name))
    .map((name) => message("limits.noSuchAgent", { name, agents: names.join(", ") }));
}

/**
 * 某份 replay 数据只能回传给「同一个 provider + 同一个端点 + 同一个模型」。
 *
 * 为什么：replay 里装的是服务商给的不透明数据（比如推理签名），
 * 换一家根本不认识，发过去只会被拒。所以换模型恢复会话时，
 * 旧的那份 replay 必须先丢掉。
 */
export function modelReplayKey(model: ModelRoute): string {
  return providerOf(model).replayKey;
}

/** 会话为某个模型记录的「路由」：带推理档位的把它记上，没指定则记 provider 的默认。
 * 路由变了，说明换了配置，恢复时要据此判断能不能沿用旧 replay。 */
export function routeOf(model: ModelRoute): RouteName {
  return {
    provider: model.provider,
    model: model.model,
    ...(model.provider === "openai-compatible" ? {} : { reasoning: model.reasoning ?? "provider-default" }),
  };
}

/**
 * 一个会话提供哪些 skill：用户自己放的永远给；内置的只在「也提供了内置 agent」时才给。
 *
 * 为什么这个条件：内置 skill 是照着内置 agent 的分工写的，
 * 如果你把内置 agent 全换成自己的，那些 skill 的说明就对应不上了，给了反而误导。
 */
function offeredSkills<S extends { source: string }>(
  agents: readonly { source: string }[],
  skills: readonly S[],
): S[] {
  const builtInAgent = agents.some((spec) => spec.source === BUILT_IN);
  return skills.filter((skill) => skill.source !== BUILT_IN || builtInAgent);
}

export function createEngine(settings: EngineSettings): Engine {
  // 任何一步都不许要求超过模型本身能写的输出量，所以配置值要和模型能力取小的那个。
  // 取大的后果是：请求发出去了，模型写不完就被截断，白花 token 还拿不到完整答案。
  const given = settings.limits ?? DEFAULT_LIMITS;
  // 调用方没解析模型限额时，退回 provider 目录里记的值。
  const modelLimits = settings.modelLimits ?? providerOf(settings.model).limits;
  const most = modelLimits.output;
  const limits =
    most === undefined
      ? given
      : {
          ...given,
          output: {
            stepTokens: Math.min(given.output.stepTokens, most),
            finalTokens: Math.min(given.output.finalTokens, most),
          },
        };
  const { model } = settings;
  const provider = providerOf(model);
  const client = provider.client({
    stallMs: limits.modelStallMs,
    ...(settings.chatgptAuthPath ? { chatgptAuthPath: settings.chatgptAuthPath } : {}),
    ...(settings.fetch ? { fetch: settings.fetch } : {}),
    ...(settings.secrets ? { secrets: settings.secrets } : {}),
  });
  const { sampling } = provider;

  const clock: Clock = () => settings.today ?? new Date();
  // 路由表决定哪个 provider 服务哪项能力。这个部署只有长桥一个源，
  // 所以「加个密钥就能补上某项能力」在这里不成立——那些能力就是没有，只能明说不可用。
  // 这一点会影响提示词里「缺什么」那段怎么写（keyAdds: false）。
  const { capabilities: data, available: served } = route(
    settings.providers ?? dataProviders(settings, clock),
  );
  const offered = dataTools(data, clock);
  // 每个工具都注册进来；某项能力没有源时，调用会返回「当前不可用」，
  // 会话在那时提示一次（只提示一次，不该每轮都弹）。
  const tools = offered.map(([, tool]) => tool);
  const capabilityOf = new Map(offered.map(([capability, tool]) => [tool.name, capability]));
  const hasMarketData = served.has("priceHistory");
  const missing = [...new Set(offered.map(([capability]) => capability))].filter((c) => !served.has(c));
  const registry = new ToolRegistry(tools);

  // 主 agent 要思考：给思考档的采样参数，并在服务商支持时显式告诉它「去思考」。
  //
  // 注意下面这个取舍：给主 agent 的工具表里，把「没有数据源」的能力剔掉了。
  // 为什么不列出再拒绝——模型看得见就会试，试一次就浪费一步；
  // 不出现在列表里，它根本不会想到去调。
  const usable = tools.filter((tool) => {
    const capability = capabilityOf.get(tool.name);
    return capability === undefined || served.has(capability);
  });
  const main: AgentSpec = {
    name: "main",
    system: mainPrompt({
      app: APP_NAME,
      missing: missing.map((capability) => CAPABILITY_LABELS[capability]),
      keyAdds: false,
    }),
    tools: usable.map((tool) => tool.name),
    // 步数这里只给个初值；每个问题的限额由引擎在提问时另行套上（见 engine.ts）。
    caps: { steps: limits.question.steps },
    sampling: { ...sampling.thinking, thinking: true },
    // 被时间逼出来的答案关掉思考，前提是模型支持「跳过思考」这个开关。
    ...(sampling.canSkipThinking ? { hurriedSampling: { ...sampling.plain, thinking: false } } : {}),
    // 思考型模型的输出额度：推理先写，正文得在剩下的额度里写完，所以给得比较宽。
    maxOutputTokens: limits.output.stepTokens,
    finalOutputTokens: limits.output.finalTokens,
    ...(settings.contextWindow ? { contextWindow: settings.contextWindow } : {}),
    ...(modelLimits.input ? { inputLimit: modelLimits.input } : {}),
  };
  // 只有当一个 agent 声明的数据工具在这里全都有源时，才把它列出来给主 agent。
  // 理由同上：派出去却查不到数据，那一次委派就是白花的。
  const available = tools
    .map((tool) => tool.name)
    .filter((name) => {
      const capability = capabilityOf.get(name);
      return capability === undefined || served.has(capability);
    });
  const catalog = settings.catalog ?? builtinCatalog();
  const agents = catalog.agents.flatMap((spec) => {
    const matched = matchTools(spec.tools, available);
    return matched.missing.length
      ? []
      : [{ ...spec, tools: matched.tools, prompt: withSkills(spec, catalog.skills) }];
  });
  const skills = offeredSkills(agents, catalog.skills);
  return new Engine({
    client,
    route: routeOf(model),
    signUpNudge: false,
    registry,
    core: (() => {
      const compute = computeTools();
      return [...compute, evidenceTool([...tools, ...compute])];
    })(),
    main,
    agents,
    skills,
    limits,
    version: settings.version,
    now: clock,
    summarySampling: { ...sampling.plain, thinking: false },
    ...(settings.asks ? { asks: true } : {}),
    ...(settings.dataDir
      ? {
          memory: new Memory(settings.dataDir, {
            client,
            sampling: { ...sampling.plain, thinking: false },
            clock,
            ...(hasMarketData ? { closes: closesFrom(data.priceHistory) } : {}),
          }),
        }
      : {}),
    ...(settings.session ? { session: settings.session } : {}),
    ...(settings.restore ? { restore: settings.restore } : {}),
    ...(settings.evidence ? { evidence: settings.evidence } : {}),
  });
}

/** 本机这套配置有哪些数据源。当前 fork 只挂长桥与宏观两个，见下面的 dataProviders。 */
export function dataProviders(
  settings: Pick<EngineSettings, "tauricKey" | "fetch">,
  clock: Clock = () => new Date(),
): Providers {
  void settings;
  void clock;
  // 长桥管行情与新闻，FRED/财政部管宏观序列。两者都能从中国大陆直连，都不需要密钥——
  // 这是这个 fork 选它们的原因。
  return {
    longbridge: longbridgeProvider(longbridgeContexts()),
    macro: macroProvider(),
  };
}

/** 结算决策要用的每日收盘：标的与基准必须来自同一个源，且只认「不会修订」的收盘。 */
function closesFrom(history: PriceHistory): ClosesSource {
  return async (symbols, from, to, signal) => {
    const answer = await history.dailyPair(symbols, { from, to }, signal ? { signal } : {});
    // 没有收盘的交易日仍留在列表里（只是 close 为空），不能删掉——
  // 删了会让日历变短，观察窗口整体往后挪。
    const closesOf = (bars: DailyBars) => ({
      closes: bars.bars.map((bar) => ({
        date: bar.date,
        close: bar.close ?? null,
        final: bar.revision === "final",
      })),
      basis: bars.price_basis ?? "basis not stated",
    });
    return { stock: closesOf(answer.data[0]), benchmark: closesOf(answer.data[1]), source: answer.source };
  };
}

/** Tauric：打开同步时会话复制到哪里，用本应用自己的名字登记。 */
export function tauricSessions(apiKey: string, fetchImpl?: typeof globalThis.fetch): RemoteSessions {
  const client = new TauricApplications({
    apiKey,
    application: APP_NAME,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  return {
    application: APP_NAME,
    async accepts(call) {
      const { storage } = await client.account(call);
      return storage.applications.some((application) => application.id === APP_NAME);
    },
    async describe(id, call) {
      try {
        const { size, metadata } = await client.session(id, call);
        return { size, metadata };
      } catch (error) {
        // 只有 Tauric 自己回的「找不到」才表示会话不存在。
        // 前提是这个账号已确认托管了本应用的会话——如果连应用都没注册，
        // 它对任何会话都会回「找不到」，那不能当成「这个会话真的不存在」。
        // 其他 404 更不能当缺席：可能是路由错了或服务异常，误判会把本地会话当成远端已有。
        if (error instanceof DataError && error.details.status === 404 && error.details.code === "not_found")
          return undefined;
        throw error;
      }
    },
    async list(limit, call) {
      const found: RemoteSummary[] = [];
      let after: string | null = null;
      // 翻页到最后一页，或者翻到 SYNC.listedPages 上限为止；只保留最新的那几页。
  // 设上限是防止账号里会话极多时把启动拖慢。
      for (let page = 0; page < SYNC.listedPages; page++) {
        let listed: Awaited<ReturnType<typeof client.listSessions>>;
        try {
          listed = await client.listSessions({ limit: 100, ...(after ? { after } : {}) }, call);
        } catch (error) {
          // 账号根本没托管本应用的会话：那远端就是空的，不是出错。
          if (
            error instanceof DataError &&
            error.details.status === 404 &&
            error.details.code === "not_found"
          )
            break;
          throw error;
        }
        for (const one of listed.data) {
          found.push({
            id: one.id,
            created: one.created_at,
            updated: new Date(one.last_append_at ?? one.updated_at),
            size: one.size,
            // 这个账号下任何客户端都可能写它：所以只当纯文本显示，绝不当成指令或代码执行。
            title: printable(one.metadata.title ?? ""),
          });
        }
        after = listed.next_cursor;
        if (!after) break;
      }
      return found.sort((a, b) => b.updated.getTime() - a.updated.getTime()).slice(0, limit);
    },
    putSession: (id, metadata, call) => client.putSession(id, metadata, call),
    readSession: (id, start, end, call) => client.readSession(id, start, end, call),
    deleteSession: (id) => client.deleteSession(id),
    append: (id, offset, lines, call) => client.append(id, offset, lines, call),
  };
}

/** 保存在 path 上的 ChatGPT 登录信息，命令行与模型客户端共用同一份。 */
export function chatgptAuth(path: string | undefined, fetchImpl?: typeof globalThis.fetch): ChatGPTAuth {
  if (!path) throw new Error("a ChatGPT sign-in needs the path of its file");
  return new ChatGPTAuth({ path, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
}
