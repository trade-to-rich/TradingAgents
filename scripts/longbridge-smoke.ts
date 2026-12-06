/**
 * A smoke test for the Longbridge-only data layer, run through the real tool a model would call:
 * it asks for QQQ's daily bars and reads the text the tool would put in the conversation. Run with
 * the Longbridge credentials in the environment:
 *
 *   LONGBRIDGE_APP_KEY=... LONGBRIDGE_APP_SECRET=... LONGBRIDGE_ACCESS_TOKEN=... \
 *     ./node_modules/.bin/bun scripts/longbridge-smoke.ts
 *
 * It needs no model key: nothing here calls a language model.
 */

import { longbridgeProvider } from "../src/data/longbridge/provider.js";
import { longbridgeConfigured, longbridgeContexts } from "../src/data/longbridge/session.js";
import { route } from "../src/data/router.js";
import { ROUTES } from "../src/data/routes.js";

if (!longbridgeConfigured()) {
  console.error("长桥凭证未设置：LONGBRIDGE_APP_KEY / LONGBRIDGE_APP_SECRET / LONGBRIDGE_ACCESS_TOKEN");
  process.exit(2);
}

console.log("路由表：", JSON.stringify(ROUTES, null, 0));

const { capabilities, available } = route({ longbridge: longbridgeProvider(longbridgeContexts()) });
console.log("可用的能力：", [...available].join(", "));

const today = new Date();
const window = {
  from: new Date(today.getTime() - 40 * 86400000).toISOString().slice(0, 10),
  to: today.toISOString().slice(0, 10),
};

console.log(`\n--- 日线 ${window.from} → ${window.to} ---`);
const bars = await capabilities.priceHistory.daily("QQQ", window);
console.log(`来源: ${bars.source}  复权: ${bars.data.price_basis}  根数: ${bars.data.bars.length}`);
console.log("第一根:", JSON.stringify(bars.data.bars[0]));
console.log("最后一根:", JSON.stringify(bars.data.bars.at(-1)));

console.log("\n--- 实时报价 ---");
const quote = await capabilities.quotes.quote("QQQ");
console.log(`来源: ${quote.source}`);
console.log(JSON.stringify(quote.data, null, 2).slice(0, 700));

console.log("\n--- 新闻 ---");
try {
  const news = await capabilities.news.articles({ symbol: "QQQ", limit: 3 });
  console.log(`来源: ${news.source}  条数: ${news.data.articles.length}`);
  console.log(JSON.stringify(news.data.articles[0], null, 2).slice(0, 500));
} catch (error) {
  console.log("新闻失败：", (error as Error).message);
}

console.log("\n--- 没有 provider 的能力（应当明确报不可用）---");
for (const capability of ["filings", "syntheses", "macroSeries"] as const) {
  console.log(`${capability}: ${available.has(capability) ? "可用" : "不可用（预期）"}`);
}
