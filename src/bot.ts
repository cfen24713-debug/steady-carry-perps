// Steady Carry Perps — live paper-trading loop.
//
// Run (live):  LIVE=1 COMMIT8=<submitted commit, first 8 hex> \
//              PREDICTED_API_KEY=... node src/bot.ts
// Without LIVE=1 it does one dry-run cycle and prints the plan; it never
// sends an order. Flags: --once, --status, --flatten.
//
// The loop polls the account every minute, enforces the daily brakes,
// rebalances once per UTC day shortly after midnight (plus the initial
// entry), flattens before the race deadline, and reconciles its order
// journal against the venue after any restart. All state lives outside
// the repository; the API key lives only in the environment.

import { existsSync } from "node:fs";
import { fetchMarket } from "./market.ts";
import { PredictedClient, PredictedError, type Position } from "./predicted.ts";
import { StateStore, freshState } from "./state.ts";
import {
  COINS,
  DEFAULT_CONFIG,
  rebalanceDeltas,
  symbolFor,
  targetWeights,
} from "./strategy.ts";

const QTY_INCREMENT: Record<string, number> = {
  BTC: 0.00001,
  ETH: 0.0001,
  HYPE: 0.01,
  NEAR: 0.1,
  SOL: 0.01,
  XRP: 1,
  ZEC: 0.01,
};
const MIN_ORDER_NOTIONAL = 300;
const RACE_END = process.env.RACE_END_ISO ?? "2027-01-02T23:48:00Z";
const FLATTEN_AT = process.env.FLATTEN_AT_ISO ?? "2027-01-02T22:30:00Z";
const POLL_SECONDS = Number(process.env.POLL_SECONDS ?? 60);
const LIVE = process.env.LIVE === "1";
const COMMIT8 = process.env.COMMIT8 ?? "";
const STATE_PATH = process.env.STATE_PATH ?? "state/state.json";
const STOP_FILE = process.env.STOP_FILE ?? "state/STOP";

function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}

function utcDayKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function roundQty(coin: string, qty: number): string {
  const inc = QTY_INCREMENT[coin];
  const rounded = Math.floor(qty / inc) * inc;
  const decimals = Math.max(0, -Math.floor(Math.log10(inc)));
  return rounded.toFixed(decimals);
}

class Bot {
  private client: PredictedClient;
  private store: StateStore;
  private stopping = false;

  constructor(client: PredictedClient, store: StateStore) {
    this.client = client;
    this.store = store;
  }

  stop(): void {
    this.stopping = true;
  }

  /** After a restart, never reuse an order counter the venue has seen,
   *  and close out journal entries whose outcome was never recorded. */
  async reconcile(): Promise<void> {
    const orders = await this.client.recentOrders(200);
    const tag = new RegExp(`^mf1\\.${COMMIT8}\\.(\\d+)$`);
    let maxN = 0;
    for (const order of orders) {
      const m = tag.exec(order.client_order_id);
      if (m) maxN = Math.max(maxN, Number(m[1]));
    }
    if (maxN >= this.store.state.nextOrderN) {
      this.store.state.nextOrderN = maxN + 1;
      this.store.save();
    }
    for (const entry of this.store.state.journal) {
      if (entry.outcome) continue;
      const found = await this.client.ordersByClientId(entry.clientOrderId);
      this.store.journalOutcome(
        entry.clientOrderId,
        found.length ? `reconciled:${found[0].status}` : "reconciled:not-at-venue",
      );
    }
    log("reconciled", { nextOrderN: this.store.state.nextOrderN });
  }

  private async sendOrder(args: {
    coin: string;
    side: "buy" | "sell";
    qty: string;
    reason: string;
  }): Promise<void> {
    const clientOrderId = this.store.nextClientOrderId(COMMIT8);
    const symbol = symbolFor(args.coin);
    this.store.journalIntent({
      clientOrderId,
      symbol,
      side: args.side,
      qty: args.qty,
      reason: args.reason,
      intendedAt: new Date().toISOString(),
    });
    if (!LIVE) {
      log("dry-run-order", { clientOrderId, symbol, ...args });
      this.store.journalOutcome(clientOrderId, "dry-run");
      return;
    }
    try {
      const result = await this.client.placePerpMarketOrder({
        clientOrderId,
        symbol,
        side: args.side,
        qty: args.qty,
      });
      const o = result.order;
      this.store.journalOutcome(
        clientOrderId,
        `${o.status}:filled=${o.filled_qty}:fees=${o.fees}`,
      );
      log("order", {
        clientOrderId,
        symbol,
        side: args.side,
        qty: args.qty,
        status: o.status,
        filledQty: o.filled_qty,
        avgFillPrice: o.avg_fill_price ?? null,
        fees: o.fees,
        reason: args.reason,
      });
    } catch (err) {
      const detail =
        err instanceof PredictedError
          ? `${err.code}:${err.message}`
          : String(err);
      this.store.journalOutcome(clientOrderId, `error:${detail.slice(0, 200)}`);
      log("order-error", { clientOrderId, symbol, detail });
    }
  }

  async flatten(reason: string): Promise<void> {
    const positions = await this.client.positions();
    for (const pos of positions) {
      const qty = Number(pos.qty);
      if (qty === 0) continue;
      const coin = pos.symbol.split("-")[0];
      if (!COINS.includes(coin)) {
        log("flatten-skip-unknown", { symbol: pos.symbol });
        continue;
      }
      await this.sendOrder({
        coin,
        side: qty > 0 ? "sell" : "buy",
        qty: pos.qty.replace("-", ""),
        reason,
      });
    }
  }

  private currentWeights(positions: Position[], equity: number): Map<string, number> {
    const weights = new Map<string, number>();
    for (const pos of positions) {
      const coin = pos.symbol.split("-")[0];
      const value =
        pos.market_value !== undefined
          ? Number(pos.market_value)
          : Number(pos.qty) * Number(pos.mark_price ?? pos.avg_cost);
      weights.set(coin, (weights.get(coin) ?? 0) + value / equity);
    }
    return weights;
  }

  async rebalance(equity: number, positions: Position[]): Promise<void> {
    const market = await fetchMarket(COINS);
    const cumulative = equity / this.store.state.startEquity - 1;
    const grossScale = cumulative <= DEFAULT_CONFIG.weekScaleDownAt ? 0.5 : 1;
    const targets = targetWeights(market.inputs, DEFAULT_CONFIG, grossScale);
    const deltas = rebalanceDeltas(
      this.currentWeights(positions, equity),
      targets,
      DEFAULT_CONFIG,
    );
    log("rebalance-plan", {
      equity,
      grossScale,
      targets: targets.map((t) => ({
        coin: t.coin,
        score: Number(t.score.toFixed(3)),
        targetWeight: Number(t.targetWeight.toFixed(4)),
      })),
      deltas: Object.fromEntries(
        [...deltas].map(([c, d]) => [c, Number(d.toFixed(4))]),
      ),
    });
    for (const [coin, deltaWeight] of deltas) {
      const price = market.prices.get(coin);
      if (!price) continue;
      const notional = Math.abs(deltaWeight) * equity;
      if (notional < MIN_ORDER_NOTIONAL) continue;
      const qty = roundQty(coin, notional / price);
      if (Number(qty) <= 0) continue;
      await this.sendOrder({
        coin,
        side: deltaWeight > 0 ? "buy" : "sell",
        qty,
        reason: "daily-rebalance",
      });
    }
    this.store.state.lastRebalanceDay = utcDayKey();
    this.store.save();
  }

  async cycle(): Promise<void> {
    const now = new Date();
    const account = await this.client.account();
    const equity = Number(account.equity);
    const positions = await this.client.positions();
    const state = this.store.state;
    const today = utcDayKey(now);

    if (state.dayKey !== today) {
      state.dayKey = today;
      state.dayStartEquity = equity;
      state.haltedForDay = null;
      this.store.save();
      log("new-utc-day", { today, dayStartEquity: equity });
    }
    state.peakEquity = Math.max(state.peakEquity, equity);
    state.lastEquity = equity;
    state.lastSnapshotAt = now.toISOString();
    this.store.save();

    const dayReturn = equity / state.dayStartEquity - 1;
    const gross = positions.reduce(
      (a, p) => a + Math.abs(Number(p.market_value ?? 0)),
      0,
    );
    log("snapshot", {
      equity,
      dayReturn: Number(dayReturn.toFixed(5)),
      cumulativeReturn: Number((equity / state.startEquity - 1).toFixed(5)),
      positions: positions.length,
      grossNotional: Math.round(gross),
      feesTotal: account.fees_total,
      fundingTotal: account.funding_total ?? null,
      haltedForDay: state.haltedForDay,
    });

    if (now >= new Date(FLATTEN_AT)) {
      if (positions.length > 0) await this.flatten("pre-deadline-flatten");
      return;
    }
    if (existsSync(STOP_FILE)) {
      log("stop-file-present", {});
      return;
    }

    // Daily brakes: lock a good day, cut a bad day, then sit out until
    // the next UTC day. This is the MPPM-shaped part of the strategy.
    if (state.haltedForDay !== today) {
      if (dayReturn <= DEFAULT_CONFIG.dayStop || dayReturn >= DEFAULT_CONFIG.dayLock) {
        log("daily-brake", { dayReturn });
        await this.flatten(dayReturn < 0 ? "day-stop" : "day-lock");
        state.haltedForDay = today;
        this.store.save();
        return;
      }
      // Single-name stop: one coin may not eat the whole day budget.
      for (const pos of positions) {
        const pnl = Number(pos.unrealized_pnl ?? 0);
        if (pnl < -0.0025 * equity) {
          const coin = pos.symbol.split("-")[0];
          log("position-stop", { coin, pnl });
          await this.sendOrder({
            coin,
            side: Number(pos.qty) > 0 ? "sell" : "buy",
            qty: pos.qty.replace("-", ""),
            reason: "position-stop",
          });
        }
      }
    }

    const minutesIntoDay = now.getUTCHours() * 60 + now.getUTCMinutes();
    const rebalanceDue =
      state.haltedForDay !== today &&
      state.lastRebalanceDay !== today &&
      (state.lastRebalanceDay === null || minutesIntoDay >= 10);
    if (rebalanceDue) {
      try {
        await this.rebalance(equity, positions);
      } catch (err) {
        // Market-data failure: hold the book, retry next cycle. The
        // brakes above do not depend on external data.
        log("rebalance-failed", { detail: String(err).slice(0, 300) });
      }
    }
  }

  async run(once: boolean): Promise<void> {
    await this.reconcile();
    while (!this.stopping) {
      try {
        await this.cycle();
      } catch (err) {
        log("cycle-error", { detail: String(err).slice(0, 300) });
      }
      if (once || !LIVE) break;
      if (new Date() > new Date(RACE_END).getTime() + 20 * 60_000) {
        log("race-over", {});
        break;
      }
      await new Promise((r) => setTimeout(r, POLL_SECONDS * 1000));
    }
  }
}

async function main(): Promise<void> {
  const apiKey = process.env.PREDICTED_API_KEY ?? "";
  if (LIVE && !/^[0-9a-f]{8}$/.test(COMMIT8)) {
    throw new Error("COMMIT8 must be the first 8 hex chars of the submitted commit");
  }
  const client = new PredictedClient(apiKey);
  const account = await client.account();
  const store = new StateStore(
    STATE_PATH,
    freshState(Number(account.equity), utcDayKey()),
  );
  const bot = new Bot(client, store);

  if (process.argv.includes("--status")) {
    const positions = await client.positions();
    const orders = await client.recentOrders(50);
    console.log(JSON.stringify({ account, positions, recentOrders: orders }, null, 2));
    return;
  }
  if (process.argv.includes("--flatten")) {
    await bot.reconcile();
    await bot.flatten("manual-flatten");
    return;
  }
  process.on("SIGTERM", () => bot.stop());
  process.on("SIGINT", () => bot.stop());
  log("starting", { live: LIVE, commit8: COMMIT8 || null, equity: account.equity });
  await bot.run(process.argv.includes("--once"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
