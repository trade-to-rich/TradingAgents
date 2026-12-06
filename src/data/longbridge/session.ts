// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Longbridge sessions, created once and shared. The quote context holds a websocket, so it is a
 * singleton: it is created on first use and reused for the life of the process.
 *
 * Credentials come from the environment, in the SDK's own names:
 * `LONGBRIDGE_APP_KEY` / `LONGBRIDGE_APP_SECRET` / `LONGBRIDGE_ACCESS_TOKEN`.
 * `LONGBRIDGE_REGION=cn` points the SDK at the mainland endpoints.
 */
import { DataError } from "../errors.js";
import type { LongbridgeContentContext, LongbridgeContexts, LongbridgeQuoteContext } from "./provider.js";

/** The variables the SDK reads, checked so a missing one reads as a configuration problem. */
const NEEDED = ["LONGBRIDGE_APP_KEY", "LONGBRIDGE_APP_SECRET", "LONGBRIDGE_ACCESS_TOKEN"] as const;

export function longbridgeConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return NEEDED.every((name) => (env[name] ?? "").trim() !== "");
}

/** The first missing variable's name, for the message that says what to set. */
export function missingCredential(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return NEEDED.find((name) => (env[name] ?? "").trim() === "");
}

let contexts: LongbridgeContexts | undefined;

/** The Longbridge contexts, created on first use. */
export function longbridgeContexts(): LongbridgeContexts {
  if (contexts) return contexts;
  const missing = missingCredential();
  if (missing) {
    throw new DataError("invalid", `长桥未配置：请设置环境变量 ${missing}`, { source: "长桥" });
  }
  contexts = {
    quote: memo(async () => {
      const { Config, QuoteContext } = await sdk();
      return build(QuoteContext, Config.fromApikeyEnv());
    }),
    content: memo(async () => {
      const { Config, ContentContext } = await sdk();
      return build(ContentContext, Config.fromApikeyEnv());
    }),
    enums: memo(async () => {
      const { Period, AdjustType, NaiveDate, TradeSessions } = await sdk();
      return { Period, AdjustType, NaiveDate, TradeSessions } as never;
    }),
  };
  return contexts;
}

/** Run `make` once and hand its promise to every later caller. */
function memo<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => (made ??= make());
}

/** The SDK's shapes as this module uses them: contexts are built by a static `new(config)`. */
/** A context's static factory: `X.new(config)`, exposed as a plain method rather than a constructor. */
type LongbridgeContextFactory<T> = { new (config: unknown): Promise<T> };

/**
 * Build a context through the SDK's static `new(config)`. The SDK exposes it as a method on the
 * class object, which TypeScript reads as a constructor signature, so it is looked up as a key.
 */
function build<T>(factory: LongbridgeContextFactory<T>, config: unknown): Promise<T> {
  const make = (factory as unknown as Record<string, (config: unknown) => Promise<T>>).new;
  if (typeof make !== "function")
    throw new DataError("invalid", "长桥 SDK 的接口与预期不符", { source: "长桥" });
  return make(config);
}

type Sdk = {
  Config: { fromApikeyEnv(): unknown };
  /** The SDK builds contexts through a static `new(config)` method, which is not a constructor. */
  QuoteContext: LongbridgeContextFactory<LongbridgeQuoteContext>;
  ContentContext: LongbridgeContextFactory<LongbridgeContentContext>;
  Period: unknown;
  AdjustType: unknown;
  NaiveDate: new (year: number, month: number, day: number) => unknown;
  TradeSessions: { All: number };
};

let sdkCache: Promise<Sdk> | undefined;
function sdk(): Promise<Sdk> {
  sdkCache ??= import("longbridge").then((mod) => mod as unknown as Sdk);
  return sdkCache;
}
