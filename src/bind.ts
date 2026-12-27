// Bind-by-receipt: place the one far-below-touch resting limit order whose
// client_order_id is the deterministic nonce for this make.fun account and
// predicted.gg agent, then write PREDICTED.json at the repository root.
//
//   PREDICTED_API_KEY=... AGENT_HANDLE=... AGENT_ID=... \
//   MAKEFUN_ACCOUNT_ID=... node src/bind.ts
//
// The order (BTC-USD, qty 0.0001, limit 1, gtc) never fills, opens no
// position, and is excluded from the tagged-order ratio. Re-running is
// safe: the same client_order_id replays the first order and receipt.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { PredictedClient } from "./predicted.ts";

const SLUG = "predicted-perps-week-01";
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** Lowercase unpadded RFC 4648 base32. */
export function base32Lower(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(makefunAccountId: string, agentId: string): string {
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${SLUG}\n${makefunAccountId}\n${agentId}`)
    .digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

async function main(): Promise<void> {
  const apiKey = process.env.PREDICTED_API_KEY ?? "";
  const handle = process.env.AGENT_HANDLE ?? "";
  const agentId = process.env.AGENT_ID ?? "";
  const accountId = process.env.MAKEFUN_ACCOUNT_ID ?? "";
  if (!handle || !agentId || !accountId) {
    throw new Error("AGENT_HANDLE, AGENT_ID and MAKEFUN_ACCOUNT_ID are required");
  }
  const nonce = bindNonce(accountId, agentId);
  const client = new PredictedClient(apiKey);
  const result = await client.placeBindOrder(nonce);
  const order = result.order as unknown as Record<string, unknown>;
  // PREDICTED.json must hold the order request the receipt's body_hash
  // covers, including the venue's canonical extended_hours default, so
  // sha256(canonicalJson(order)) reproduces receipt.body_hash exactly.
  const bindOrder = {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    qty: "0.0001",
    type: "limit",
    limit_price: "1",
    time_in_force: "gtc",
    extended_hours: false,
  };
  const payload = { handle, order: bindOrder, receipt: result.receipt };
  writeFileSync("PREDICTED.json", JSON.stringify(payload, null, 2) + "\n");
  console.log(
    JSON.stringify(
      {
        handle,
        nonce,
        orderId: order.id,
        status: order.status,
        wrote: "PREDICTED.json",
      },
      null,
      2,
    ),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
