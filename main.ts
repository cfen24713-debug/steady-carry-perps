// Sandbox entrypoint (Node 22, no network, no secrets).
//
// The live bot runs on the entrant's own infrastructure (src/bot.ts) and
// trades paper perpetuals on predicted.gg during the race window. This
// entrypoint only hands the grader the bind-by-receipt file: it copies
// PREDICTED.json from beside this file to the output directory, byte for
// byte, and writes a small deterministic strategy summary next to it.

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
mkdirSync(outputDir, { recursive: true });

const bindPath = join(here, "PREDICTED.json");
const bind = JSON.parse(readFileSync(bindPath, "utf8"));
if (!bind.handle || !bind.order?.client_order_id || !bind.receipt?.signature) {
  throw new Error("PREDICTED.json is missing handle, order or signed receipt");
}
copyFileSync(bindPath, join(outputDir, "PREDICTED.json"));

const plan = {
  strategy: "Steady Carry Perps",
  venue: "predicted.gg paper trading (no real money)",
  instruments: [
    "BTC-PERP.HYPERLIQUID",
    "ETH-PERP.HYPERLIQUID",
    "HYPE-PERP.HYPERLIQUID",
    "NEAR-PERP.HYPERLIQUID",
    "SOL-PERP.HYPERLIQUID",
    "XRP-PERP.HYPERLIQUID",
    "ZEC-PERP.HYPERLIQUID",
  ],
  grossExposureTarget: 0.3,
  perNameCap: 0.13,
  rebalance: "once per UTC day, half-way to target weights",
  signals: [
    "24h relative reversal",
    "pairs fade versus BTC (7-day log-ratio)",
    "mean reversion to the 7-day moving average",
    "72h relative momentum tilt",
    "funding carry tilt",
  ],
  dailyBrakes: { stop: -0.0035, lock: 0.0045 },
  orderTagging: "mf1.<commit8>.<n> on every race order",
  scoring: "annualized MPPM gamma=10 over eight UTC day splits; paid places need > 0",
};
writeFileSync(join(outputDir, "strategy-plan.json"), JSON.stringify(plan, null, 2) + "\n");
console.log(`copied PREDICTED.json for ${bind.handle} to ${outputDir}`);
