// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 按路由表把「能力」装配成「可调用的函数」，并在多个源之间做回退。
 *
 * ── 回退规则的核心：区分「源的问题」和「市场的问题」──
 * 只有源的问题才往下试（不覆盖、连不上、忙、没配额、凭据被拒）。
 * 一旦某个源给出答案——哪怕是空答案或部分答案——就原样返回，不再继续。
 *
 * 为什么这条线要划在这里：如果某个源明确说「这只票没有数据」，那是关于市场的事实，
 * 换个源问一遍也是白问；更糟的是，不同源对「有没有数据」的判断可能不一致，
 * 回退会让同一个问题两次得到不同答案。反过来，源自己挂了跟标的无关，
 * 当然该换个源再试。
 *
 * 所以 no_data 和 invalid 直接终止整条链，其余六种错误继续往下。
 *
 * ── 每个答案都带两样东西 ──
 * 1. 谁给的（source）。
 * 2. 在它之前谁失败了（after + notes），作为一句提示进模型上下文。
 *    为什么要留这个痕迹：用户看到「数据来自 Yahoo」，而实际上 Tauric 先失败过，
 *    这件事在排查问题和评估数据质量时很重要，不能悄悄吞掉。
 */
import { errorText, message, NOTICE } from "../contracts/index.js";
import {
  type Capabilities,
  type Capability,
  type DataProvider,
  METHODS,
  type QuoteBatch,
  type Sourced,
} from "./capabilities.js";
import { DataError, type DataErrorKind, LISTING_STATE_CODES } from "./errors.js";
import { type ProviderName, ROUTES } from "./routes.js";

/**
 * 这六类错误表示「问题出在源这一侧」，可以换下一个源再试。
 * 故意不含 no_data 和 invalid：那两个是关于市场或请求本身的事实，换源也没用。
 */
const NEXT: ReadonlySet<DataErrorKind> = new Set([
  "unsupported",
  "unavailable",
  "rate_limited",
  "quota",
  "rejected",
  "not_configured",
]);

/**
 * 批量方法（现在只有 quotes.many）：一次问多个标的，可能部分成功。
 * 那些因为「源的问题」没答上来的标的，会单独挑出来去问后面的源。
 * 为什么单独处理：整批回退会把已成功的那部分也重查一遍，浪费配额。
 */
const BATCHES: ReadonlySet<string> = new Set(["quotes.many"]);

/** 各能力的中文/英文显示名，用在「数据源未配置」「需要密钥」这类提示里。 */
export const CAPABILITY_LABELS: { readonly [Name in Capability]: string } = {
  quotes: "Quotes",
  priceHistory: "Price history",
  statements: "Financial statements",
  filings: "SEC filings",
  news: "News",
  profiles: "Company profiles",
  ownership: "Insider and institutional ownership",
  corporateActions: "Corporate actions",
  syntheses: "Tauric AI's research",
  crossSections: "Sector screens",
  // 名字要和 indicators 工具区分开：那个从 K 线自算，始终可用；这个是从数据源直接取现成指标。
  technicals: "Pre-computed technical indicator feeds",
  macroSeries: "Macro series",
  instruments: "Instrument search",
  markets: "Market overviews",
  predictionMarkets: "Prediction markets",
};

type Routed = {
  capabilities: Capabilities;
  /** The capabilities some configured provider serves. */
  available: ReadonlySet<Capability>;
};

type Method = (...args: unknown[]) => Promise<unknown>;
type Link = { source: string; implementation: Partial<Record<string, Method>>; syncs?: true };

/** The providers a setup has, by name. */
export type Providers = { readonly [Name in ProviderName]?: DataProvider };

/**
 * What adds a capability no source here serves: a Tauric key, for the capabilities named, run as
 * `app key tauric`. Without it (or for another capability) the answer only says it is not available.
 */
export type KeyFix = { app: string; capabilities: ReadonlySet<Capability> };

export function route(providers: Providers, { keyFix }: { keyFix?: KeyFix } = {}): Routed {
  const available = new Set<Capability>();
  const capabilities: Partial<Record<Capability, unknown>> = {};
  for (const capability of Object.keys(ROUTES) as Capability[]) {
    const chain: Link[] = ROUTES[capability].flatMap((name) => {
      const provider = providers[name];
      const implementation = provider?.capabilities[capability];
      return provider && implementation
        ? [
            {
              source: provider.name,
              implementation: implementation as unknown as Partial<Record<string, Method>>,
              ...(provider.syncs ? { syncs: true as const } : {}),
            },
          ]
        : [];
    });
    if (chain.length) available.add(capability);
    capabilities[capability] = chained(capability, chain, keyFix);
  }
  return { capabilities: capabilities as Capabilities, available };
}

/** 把一个能力的每个方法都包成「沿链尝试」的版本，调用方拿到的是普通函数。 */
function chained(capability: Capability, chain: readonly Link[], keyFix: KeyFix | undefined): unknown {
  return Object.fromEntries(
    (METHODS[capability] as readonly string[]).map((method) => [
      method,
      (...args: unknown[]) => call(capability, chain, method, args, keyFix),
    ]),
  );
}

async function call(
  capability: Capability,
  chain: readonly Link[],
  method: string,
  args: unknown[],
  keyFix: KeyFix | undefined,
): Promise<Sourced<unknown>> {
  // 先筛出「实现过这个方法」的源。一个源可能只实现了某个能力的部分方法
  // （比如能取日报价但不能取分钟线），不筛的话会在调用时崩在没定义的函数上。
  const serving = chain.filter((link) => link.implementation[method]);
  if (!serving.length) {
    throw new DataError(
      "not_configured",
      keyFix?.capabilities.has(capability)
        ? message("data.needsKey", { capability: CAPABILITY_LABELS[capability], app: keyFix.app })
        : message("data.notAvailable", { capability: CAPABILITY_LABELS[capability] }),
      {
        source: CAPABILITY_LABELS[capability],
        code: NOTICE.capabilityUnavailable,
      },
    );
  }
  // 取消信号从参数里取（约定是最后一个参数）。
  // 为什么从这里抠而不是单独传：为了让能力方法的签名保持普通函数形状，
  // 上层调用时不用关心「链」这回事。
  const signal = (args.at(-1) as { signal?: AbortSignal } | undefined)?.signal;
  const failed: { source: string; error: DataError }[] = [];
  for (const [index, { source, implementation, syncs }] of serving.entries()) {
    const fn = implementation[method] as Method;
    let data: unknown;
    try {
      data = await fn.apply(implementation, args);
    } catch (error) {
      // 三种情况不往下试：
      // 1. 不是 DataError（说明是代码 bug，不该被回退掩盖）。
      // 2. 错误类型不在「源的问题」这六类里（比如 no_data，换源也没用）。
      // 3. 已经取消了（用户不想等了，再去试下一个源纯属浪费）。
      // 抛出去时把前面失败的记录拼进去，保证信息不丢。
      if (!(error instanceof DataError) || !NEXT.has(error.kind) || signal?.aborted) {
        throw failed.length && error instanceof DataError ? after(failed, error) : error;
      }
      failed.push({ source, error });
      continue;
    }
    const answer: Sourced<unknown> = {
      data,
      source,
      notes: failed.length ? [fellBack(failed, source)] : [],
      after: failed.map((f) => f.source),
      ...(syncs ? { syncs } : {}),
    };
    return BATCHES.has(`${capability}.${method}`)
      ? await completed(
          answer as Sourced<QuoteBatch>,
          (rest) => call(capability, serving.slice(index + 1), method, [rest, ...args.slice(1)], keyFix),
          signal,
        )
      : answer;
  }
  // 全都失败了：把所有原因连起来说，错误类型以最后一个为准。
  // 为什么取最后一个：链是按优先级排的，最后一个常常是「最通用」的那个源，
  // 它的失败原因更能代表整体状况（前面的可能只是没配置或没覆盖）。
  const last = failed.at(-1) as { source: string; error: DataError };
  if (failed.length === 1) throw last.error;
  throw new DataError(last.error.kind, failed.map(attempt).join("; "), {
    ...last.error.details,
    source: failed.map((f) => f.source).join(" and "),
    code: "every_source_failed",
  });
}

/**
 * 批量答案的补问：把第一批源没答上来的标的，拿去问后面的源。
 *
 * 补上来的结果会标上它自己的来源（同一次调用里可能出现「一半来自长桥、一半来自雅虎」）。
 * 都补不上的那些，保留两个源各自的原因，让人看得见失败是怎么一路下来的。
 */
async function completed(
  answer: Sourced<QuoteBatch>,
  later: (instruments: string[]) => Promise<Sourced<unknown>>,
  signal: AbortSignal | undefined,
): Promise<Sourced<QuoteBatch>> {
  const passed = answer.data.errors.filter((error) => error.kind && NEXT.has(error.kind));
  // A cancelled call goes no further down the chain.
  if (!passed.length || signal?.aborted) return answer;
  const first = new Map(passed.map((error) => [error.instrument, error]));
  const reasons = (said: string) => (error: QuoteBatch["errors"][number]) => ({
    ...error,
    message: `${answer.source}: ${first.get(error.instrument)?.message}; ${said}`,
  });
  let next: Sourced<QuoteBatch>;
  try {
    next = (await later([...first.keys()])) as Sourced<QuoteBatch>;
  } catch (error) {
    if (signal?.aborted) throw error;
    // No later source answered for any of them: each keeps its own reason and theirs, the last one's kind.
    const kind = error instanceof DataError ? { kind: error.kind } : {};
    const kept = answer.data.errors.filter((one) => !first.has(one.instrument));
    return {
      ...answer,
      data: {
        quotes: answer.data.quotes,
        errors: [...kept, ...passed.map((one) => ({ ...reasons(errorText(error))(one), ...kind }))],
      },
    };
  }
  const found = next.data.quotes.map((one) => ({ ...one, source: one.source ?? next.source }));
  const errors = [
    ...answer.data.errors.filter((one) => !first.has(one.instrument)),
    ...next.data.errors.map((one) => reasons(`${next.source}: ${one.message}`)(one)),
  ];
  if (!found.length) return { ...answer, data: { quotes: answer.data.quotes, errors } };
  const own = answer.data.quotes;
  // The sources that gave a quote, and only those, are named; the first source's are named too, once mixed.
  const sources = [...new Set([...(own.length ? [answer.source] : []), ...found.map((one) => one.source)])];
  return {
    data: {
      quotes: [...own.map((one) => ({ ...one, source: one.source ?? answer.source })), ...found],
      errors,
    },
    source: sources.join(" and "),
    notes: [
      ...answer.notes,
      message("data.batchFellBack", {
        instruments: found.map((one) => one.instrument).join(", "),
        source: next.source,
        failed: answer.source,
      }),
    ],
    after: answer.after,
    // The complete data is copied only when every source that gave a quote allows it.
    ...((!own.length || answer.syncs) && next.syncs ? { syncs: true as const } : {}),
  };
}

/**
 * One failed attempt, said in a note or a combined failure. A source's words about the state of a
 * listing now are left out: the note may reach a question about an earlier date.
 */
function attempt({ source, error }: { source: string; error: DataError }): string {
  const detail = LISTING_STATE_CODES.has(error.details.code ?? "")
    ? message("data.listingNotServed")
    : error.message;
  return message("data.attempt", { source, outcome: error.kind, detail });
}

function fellBack(failed: readonly { source: string; error: DataError }[], source: string): string {
  return message("data.fellBack", { failed: failed.map(attempt).join("; "), source });
}

/** A final answer from a later provider (no data, an invalid request) after earlier ones failed. */
function after(failed: readonly { source: string; error: DataError }[], error: DataError): DataError {
  return new DataError(error.kind, `${failed.map(attempt).join("; ")}; ${error.message}`, error.details);
}
